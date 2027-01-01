import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {createRequire} from 'node:module';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createDatabase, storageVersion, writeStorageMarker} from '../src/storage.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {CardStore} from '../src/card-store.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {workCommand} from '../src/work-command.mjs';
import {runDoctor} from '../src/doctor.mjs';
import {readOperationsFlowInputs} from '../src/operations-flow.mjs';
import {staleOpenWorks} from '../src/stale-open-works.mjs';

// Why: 실행이 모두 끝났는데 닫지 않은 업무가 몇 주씩 남아도 아무 데도 보이지 않았다(KDN-TODO-216).
// 업무·카드의 시각은 저장소가 지금으로 적는다. 시험은 '지금'을 뒤로 옮긴 가짜 시계(now)를 판정에 넘긴다.
const DAY = 24 * 60 * 60_000, BOSS = '시험감독';

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-stale-open-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  const store = new WorkStore(home), cards = new CardStore(home);
  const change = (key, action, fields) => store.change(key, action, fields,
    {revision: store.get(key).revision, by: BOSS, note: '확인'});
  const work = (id, results = ['ok']) => {
    const key = `repo/${id}`;
    store.create({key, title: '업무', goal: '결과', scope: '범위', acceptance: '조건', owner: BOSS, repoPath: home, board: '시험판'});
    return {key, runs: results.map(result => execution(key, result))};
  };
  const execution = (key, result) => {
    const known = new Set(store.get(key).executions.map(x => x.key));
    change(key, 'execute', {title: '실행', body: '본문', phase: 'implementation', round: '1'});
    const card = store.get(key).executions.find(x => !known.has(x.key)).key;
    cards.update(card, {status: 'assigned', scope: '범위', board: '시험판', role: 'A', rallyId: 'r', rallyTitle: '묶음',
      rallyRound: '1', rallyStep: 'implementation'}, {revision: 1, by: BOSS, note: '배정'});
    const address = {role: 'A', taskId: card.split('/')[1], executionKey: card};
    appendLedger({kind: 'send', by: BOSS, digest: `d-${address.taskId}`, ...address}, home);
    if (result) appendLedger({kind: 'done', by: 'A', result, ...address}, home);
    return card;
  };
  const close = (card, status) => cards.update(card, {status, ...(status === 'superseded' ? {replacedByText: '후속'} : {})},
    {revision: cards.get(card).revision, by: BOSS, note: '정리'});
  return {home, store, cards, change, work, execution, close};
}

function captureStderr(run) {
  const original = process.stderr.write, lines = [];
  process.stderr.write = text => { lines.push(String(text)); return true; };
  try { return {value: run(), err: lines.join('')}; } finally { process.stderr.write = original; }
}
const listAt = (f, now, flags = {}) => captureStderr(() => workCommand(['list'], flags, {home: f.home, by: BOSS, now}));
const doctorAt = (f, now) => {
  const repoRoot = path.join(f.home, 'no-repo');
  return runDoctor({home: f.home, repoRoot, userHome: repoRoot, cli: path.join(repoRoot, 'cli.mjs'), platform: 'linux',
    env: {KADAN_HOME: f.home, KADAN_SOCKET: 'kadan-stale-test', KADAN_WINDOW: 'none'}, nodeVersion: '24.1.0', floorName: 'tmux',
    run: () => ({status: 0, stdout: 'tmux 3.4\n'}), now,
    probes: {alive: () => true, watchProfile: () => false, bridgeStatus: () => 'no-secret'}})
    .checks.find(c => c.id === 'stale-open-works');
};

test('실행이 모두 끝난 지 3일 넘은 열린 업무를 work list의 표준 오류와 doctor에 한 줄로 보인다', () => {
  const f = fixture(), {key} = f.work('old', ['ok', 'failed']);
  const before = storageVersion(f.home), now = Date.now() + 5 * DAY;
  const {value, err} = listAt(f, now);
  assert.equal(err, `주의: 실행이 모두 끝난 지 3일 넘은 열린 업무 1건 — ${key}(${BOSS}, 5일째)\n`);
  assert.deepEqual(value.map(w => w.key), [key]);
  assert.deepEqual(value, listAt(f, Date.now()).value.map((w, i) => ({...w, timing: value[i].timing})), '목록 JSON은 그대로다');
  const row = doctorAt(f, now);
  assert.equal(row?.state, 'warn');
  assert.match(row.reason, new RegExp(`열린 업무 1건 — ${key}\\(${BOSS}, 5일째\\)`));
  assert.equal(storageVersion(f.home), before, '우편·경보·업무 상태를 쓰지 않는다');
  assert.equal(f.store.get(key).status, 'open');
});

const shows = (f, now, flags) => {
  const {err} = listAt(f, now, flags), row = doctorAt(f, now);
  assert.equal(Boolean(err), row.state === 'warn', '두 자리의 판정이 같다');
  return row.state === 'warn';
};

test('3일이 막 지나기 전에는 보이지 않고, 가장 늦게 끝난 실행부터 센다', () => {
  const f = fixture(), before = Date.now();
  f.work('w', ['ok', 'ok']);
  assert.equal(shows(f, before + 3 * DAY), false);
  assert.equal(doctorAt(f, before).state, 'ok');
  assert.equal(shows(f, Date.now() + 3 * DAY + 1), true);
});

test('미완료 실행·초안·실행 없음·보류·닫힌 업무는 보이지 않는다', () => {
  const now = Date.now() + 10 * DAY;
  for (const [name, prepare] of [
    ['미완료 실행', f => f.work('w', ['ok', null])],
    ['초안 실행', f => f.change(f.work('w').key, 'execute', {title: '초안', body: '본문', phase: 'review', round: '1'})],
    ['실행 없음', f => f.work('w', [])],
    ['보류', f => f.change(f.work('w').key, 'update', {status: 'hold'})],
    ['완료', f => f.change(f.work('w').key, 'complete', {result: '끝'})],
    ['취소', f => f.change(f.work('w').key, 'cancel', {result: '취소'})],
  ]) {
    const f = fixture();
    prepare(f);
    assert.equal(shows(f, now), false, name);
  }
});

test('기다림 기한이 남은 업무는 빼고, 기한이 지나면 보인다', () => {
  const f = fixture(), {key} = f.work('w');
  const until = Date.now() + 12 * 60 * 60_000;
  f.change(key, 'update', {waitUntil: new Date(until).toISOString()});
  // 저장소는 24시간까지만 받는다. 판정이 기한을 보는지는 실행이 끝난 시각을 그보다 앞으로 둔 자료로 따로 본다.
  assert.equal(shows(f, until + 3 * DAY), true);
  const inputs = readOperationsFlowInputs(f.home, f.store.listMatching(() => true), {narrowLedger: true});
  const now = Date.now() + 4 * DAY;
  const at = ms => ({...inputs, works: inputs.works.map(w => ({...w, waitUntil: new Date(ms).toISOString()}))});
  assert.deepEqual(staleOpenWorks(at(now + 1), now), []);
  assert.deepEqual(staleOpenWorks(at(now), now).map(r => r.key), [key]);
});

test('취소·대체로 닫은 실행도 끝난 것이고, 완료 뒤 상태를 되돌린 실행은 끝난 것이 아니다', () => {
  const now = Date.now() + 5 * DAY;
  for (const status of ['cancelled', 'superseded']) {
    const f = fixture(), {runs} = f.work('w', ['ok', null]);
    f.close(runs[1], status);
    assert.equal(shows(f, now), true, status);
  }
  const f = fixture(), {runs} = f.work('w');
  f.cards.update(runs[0], {status: 'assigned', role: 'B'}, {revision: f.cards.get(runs[0]).revision, by: BOSS, note: '다시'});
  assert.equal(shows(f, now), false);
});

test('근거를 읽지 못하면 끝났다고 하지 않는다: 카드 이력 오류는 빼고, 원장 오류는 모름이다', () => {
  const f = fixture(), {key, runs} = f.work('w'), now = Date.now() + 5 * DAY;
  const inputs = readOperationsFlowInputs(f.home, f.store.listMatching(() => true), {narrowLedger: true});
  assert.deepEqual(staleOpenWorks(inputs, now).map(r => r.key), [key]);
  assert.deepEqual(staleOpenWorks({...inputs, histories: new Map([[runs[0], new Error('손상')]])}, now), []);
  assert.deepEqual(staleOpenWorks({...inputs, sources: {...inputs.sources, cards: []}}, now), []);
  assert.equal(staleOpenWorks({...inputs, sources: {...inputs.sources, ledgerRows: null}}, now), null);
  const {DatabaseSync} = createRequire(import.meta.url)('node:sqlite');
  const db = new DatabaseSync(path.join(f.home, 'kadan.sqlite'));
  try { db.exec("INSERT INTO events(stream,seq,payload) VALUES('system/events.jsonl',99,'{}')"); } finally { db.close(); }
  assert.equal(doctorAt(f, now).state, 'unknown');
  assert.equal(listAt(f, now).err, '');
});

test('여섯 건이면 오래된 다섯 건과 나머지 수를 보이고, 거른 목록에는 그 목록의 업무만 센다', () => {
  const f = fixture();
  for (let i = 1; i <= 6; i++) f.work(`w${i}`);
  const now = Date.now() + 4 * DAY, {err} = listAt(f, now, {open: true});
  assert.equal(err.split('\n').length, 2, '한 줄이다');
  assert.match(err, /열린 업무 6건 — repo\/w1\(.*repo\/w5\(시험감독, 4일째\) 외 1건\n$/);
  assert.equal(listAt(f, now, {status: 'done'}).err, '');
  assert.equal(listAt(f, now, {repo: 'other'}).err, '');
  assert.match(listAt(f, now, {status: 'open'}).err, /6건/);
});

test('명령으로 불러도 표준 출력은 JSON이고 안내는 표준 오류에만 나온다', () => {
  const f = fixture(), {key} = f.work('w');
  const clock = path.join(f.home, 'clock.mjs');
  fs.writeFileSync(clock, `const real = Date.now; Date.now = () => real() + ${5 * DAY};\n`);
  const env = {...process.env, KADAN_HOME: f.home};
  delete env.KADAN_ROLE;
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const run = spawnSync(process.execPath, ['--import', clock, cli, 'work', 'list'], {env, encoding: 'utf8', timeout: 30_000});
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout).map(w => w.key), [key]);
  assert.match(run.stderr, /^주의: 실행이 모두 끝난 지 3일 넘은 열린 업무 1건/m);
});

test('책임 감독이 인계됐으면 후임 이름으로 보인다', () => {
  const f = fixture(), {key} = f.work('w'), now = Date.now() + 5 * DAY;
  appendLedger({kind: 'handover', phase: 'transferred', handoverId: 'h-1', from: BOSS, to: '시험후임', taskIds: [], by: BOSS,
    t: new Date(Date.now() + 1000).toISOString()}, f.home);
  const {value, err} = listAt(f, now);
  assert.equal(value[0].effectiveOwner, '시험후임');
  assert.match(err, new RegExp(`${key}\\(시험후임, 5일째\\)`));
  assert.match(doctorAt(f, now).reason, /\(시험후임, 5일째\)/);
});

test('doctor와 work list는 후보 업무가 있어도 홈의 파일을 바꾸지 않는다', () => {
  const f = fixture(), now = Date.now() + 5 * DAY;
  f.work('w');
  const files = () => fs.readdirSync(f.home, {recursive: true}).filter(name => !/-(wal|shm)$/.test(name)).sort()
    .map(name => [name, fs.statSync(path.join(f.home, name))])
    .map(([name, stat]) => [name, stat.isFile()
      ? crypto.createHash('sha256').update(fs.readFileSync(path.join(f.home, name))).digest('hex') : 'dir']);
  const before = files();
  assert.equal(doctorAt(f, now).state, 'warn');
  assert.notEqual(listAt(f, now).err, '');
  assert.deepEqual(files(), before);
});

test('카드 이력이 깨져도 work list는 목록을 내고 그 업무를 끝났다고 하지 않는다', () => {
  const f = fixture(), {key, runs} = f.work('w'), now = Date.now() + 5 * DAY;
  const {DatabaseSync} = createRequire(import.meta.url)('node:sqlite');
  const db = new DatabaseSync(path.join(f.home, 'kadan.sqlite'));
  try { db.prepare("INSERT INTO events(stream,seq,payload) VALUES(?,99,'{}')").run(`cards/${runs[0]}/events.jsonl`); } finally { db.close(); }
  const {value, err} = listAt(f, now);
  assert.deepEqual(value.map(w => w.key), [key]);
  assert.equal(err, '');
  assert.notEqual(doctorAt(f, now).state, 'warn');
});

// 저장 시각까지 고정한 시계에서 카드를 다시 맡기고 손으로 닫는다.
const T0 = Date.parse('2026-12-20T00:00:00Z');
const frozen = t => { t.mock.timers.enable({apis: ['Date'], now: T0}); return fixture(); };
const edit = (f, card, fields) => f.cards.update(card, fields, {revision: f.cards.get(card).revision, by: BOSS, note: '변경'});

test('앞 담당이 끝낸 뒤 다시 맡기고 손으로 닫은 카드는 닫은 시각부터 센다', t => {
  for (const sent of [true, false]) {
    const f = frozen(t), {key, runs: [card]} = f.work('w');
    t.mock.timers.setTime(T0 + 5 * DAY);
    edit(f, card, {role: 'B'});
    if (sent) appendLedger({kind: 'send', by: BOSS, digest: 'd-B', role: 'B', taskId: card.split('/')[1], executionKey: card}, f.home);
    assert.equal(shows(f, T0 + 5 * DAY + 1), false);
    t.mock.timers.setTime(T0 + 6 * DAY);
    edit(f, card, {status: 'done'});
    assert.equal(shows(f, T0 + 6 * DAY + 1), false, '방금 닫았다');
    assert.equal(shows(f, T0 + 9 * DAY), false, '닫은 지 정확히 3일');
    assert.match(listAt(f, T0 + 9 * DAY + 1).err, new RegExp(`${key}\\(${BOSS}, 3일째\\)`));
    t.mock.timers.reset();
  }
});

test('같은 담당으로 다시 열었다가 손으로 닫은 카드도 닫은 시각부터 센다', t => {
  const f = frozen(t), {runs: [card]} = f.work('w');
  edit(f, card, {status: 'done'});
  t.mock.timers.setTime(T0 + 5 * DAY);
  edit(f, card, {status: 'assigned'});
  t.mock.timers.setTime(T0 + 6 * DAY);
  edit(f, card, {status: 'done'});
  assert.equal(shows(f, T0 + 9 * DAY), false);
  assert.equal(shows(f, T0 + 9 * DAY + 1), true);
});

test('끝낸 실행을 나중에 완료로 닫기만 했으면 실행이 끝난 시각부터 센다', t => {
  const f = frozen(t), {runs: [card]} = f.work('w');
  t.mock.timers.setTime(T0 + 2 * DAY);
  edit(f, card, {status: 'done'});
  assert.equal(shows(f, T0 + 3 * DAY + 1), true);
});

test('취소한 카드는 취소한 시각과 끝난 시각 중 늦은 쪽부터 센다', t => {
  const f = frozen(t), {runs: [card]} = f.work('w');
  t.mock.timers.setTime(T0 + 2 * DAY);
  edit(f, card, {status: 'cancelled'});
  assert.equal(shows(f, T0 + 5 * DAY), false);
  assert.equal(shows(f, T0 + 5 * DAY + 1), true);
});

test('카드 현재값과 이력 끝이 어긋나면 그 업무를 세지 않는다', () => {
  const f = fixture(), {key} = f.work('w'), now = Date.now() + 5 * DAY;
  const inputs = readOperationsFlowInputs(f.home, f.store.listMatching(() => true), {narrowLedger: true});
  const shifted = by => ({...inputs, sources: {...inputs.sources,
    cards: inputs.sources.cards.map(card => ({...card, revision: card.revision + by}))}});
  assert.deepEqual([-1, 0, 1].map(by => staleOpenWorks(shifted(by), now).map(r => r.key)), [[], [key], []]);
});

test('책임자 이름에 줄바꿈이 있어도 work list의 안내는 한 줄이다', () => {
  const f = fixture(), {key} = f.work('w'), now = Date.now() + 5 * DAY;
  f.change(key, 'update', {owner: '시험\n  감독\r\n둘\u2028셋'});
  const {err} = listAt(f, now);
  assert.equal(err, `주의: 실행이 모두 끝난 지 3일 넘은 열린 업무 1건 — ${key}(시험 감독 둘 셋, 5일째)\n`);
  assert.match(doctorAt(f, now).reason, /\(시험 감독 둘 셋, 5일째\)$/);
});

test('후보와 무관한 닫힌 업무의 기록은 카드 계산에 넘기지 않고, 짧은 주소로 적힌 기록은 그대로 쓴다', () => {
  const f = fixture(), {key, runs: [card]} = f.work('w', [null]), now = Date.now() + 5 * DAY;
  const closed = f.work('closed');
  f.change(closed.key, 'complete', {result: '끝'});
  appendLedger({kind: 'done', by: 'A', role: 'A', taskId: card.split('/')[1], result: 'ok'}, f.home);
  const inputs = readOperationsFlowInputs(f.home, f.store.listMatching(() => true), {narrowLedger: true});
  const mine = entry => entry.executionKey !== closed.runs[0];
  const trap = entry => Object.defineProperty({...entry}, 'role', {enumerable: true, get: () => assert.fail('무관한 기록을 읽었다')});
  const ledgerRows = inputs.sources.ledgerRows.flatMap(entry => (mine(entry) ? [entry]
    : [trap(entry), trap({...entry, kind: 'watch-ai-call'})]));
  assert.ok(ledgerRows.length > inputs.sources.ledgerRows.filter(mine).length, '닫힌 업무의 기록이 들어 있다');
  assert.deepEqual(staleOpenWorks({...inputs, sources: {...inputs.sources, ledgerRows}}, now).map(r => r.key), [key]);
});
