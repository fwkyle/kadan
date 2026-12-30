// kadan card list: 실행 완료(kadan done)만 기록되고 카드를 닫지 않은 카드를 밖에서도 알아보게 한다(KDN-TODO-279).
// 저장된 상태(status)는 그대로 두고 계산한 상태(effectiveStatus)와 완료 시각(doneAt)을 더한다.
// 판정은 대시보드의 '실행 끝·카드 열림'(card-center doneButOpen)과 같아야 한다. 카드 저장소와 원장은 진짜다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {CardStore} from '../src/card-store.mjs';
import {buildCardCenter} from '../src/card-center.mjs';
import {cardCommand} from '../src/card-command.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {runCardChecks} from '../src/completion-checks.mjs';
import {ledgerStreams} from '../src/ledger-domains.mjs';
import {createWatchStoreReaders} from '../src/watch-store-cache.mjs';
import {appendRow, transaction} from '../src/storage.mjs';
import {storageObservation} from '../src/storage-observation.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const A = 'cl-worker', B = 'cl-worker-2', C = 'cl-worker-3';
const rally = {rallyId: 'r1', rallyTitle: '묶음', rallyRound: '1', rallyStep: 'implementation'};

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-list-done-')), store = new CardStore(home);
  const add = (id = 'card-a', {repo = 'repo', role = A, checks = ''} = {}) => {
    const body = `# 카드\n\n## 읽고 시작할 것\n- /tmp/x\n${checks}`;
    const made = store.create({repo, id, repoPath: home, body, by: '감독'});
    store.update(made.key, {status: 'assigned', scope: '로컬', board: 'b', role, ...rally},
      {revision: made.revision, note: '배정', manual: true});
    return made.key;
  };
  // 사건마다 시각이 겹치지 않게 조금 띄운다.
  const log = async entry => { await delay(3); const row = appendLedger(entry, home); await delay(3); return row; };
  const task = key => ({taskId: key.split('/')[1], executionKey: key});
  const update = async (key, patch) => {
    await delay(3);
    store.update(key, patch, {revision: store.get(key).revision, note: '바꿈', manual: true});
    await delay(3);
  };
  const watch = createWatchStoreReaders(home); // 감시기처럼 판독기 하나로 이어 읽는다(새 줄만 사실에 더한다)
  const run = (args, flags = {}) => cardCommand(args, flags, {home, by: '감독'});
  return {home, store, add, log, update, run,
    send: (key, role = A) => log({kind: 'send', role, session: `kadan-${role}`, by: '감독', ...task(key)}),
    done: (key, role = A, result = 'ok') => log({kind: 'done', role, session: `kadan-${role}`, by: '감독', result, ...task(key)}),
    handover: (key, from = A, to = B) => log(
      {kind: 'handover', phase: 'transferred', handoverId: 'h1', from, to, by: '감독', taskIds: [key]}),
    row: key => run(['list']).find(card => card.key === key),
    doneAt: () => readLedger(home).findLast(entry => entry.kind === 'done').t,
    // 같은 원장·카드로 대시보드가 모으는 '실행 끝·카드 열림'
    center: () => buildCardCenter({cards: store.list(), entries: readLedger(home), tree: [],
      runtimeKnown: false}).doneButOpen,
    // 감시기처럼 이력 없이 요약(watchHistorySummary)만 든 카드로 모은 것
    watchCenter: () => buildCardCenter({cards: watch.cards.read().map(card => {
      assert.ok(card.watchHistorySummary && !card.history);
      return card;
    }), entries: readLedger(home), tree: [], runtimeKnown: false}).doneButOpen};
}
const memo = async (f, key, note = '메모') => {
  await delay(3);
  cardCommand(['note', key], {revision: f.store.get(key).revision, kind: 'progress', note}, {home: f.home, by: '감독'});
  await delay(3);
};
// 목록·이력으로 만든 대시보드·요약으로 만든 감시기가 모두 같은 답인지 본다.
function assertDone(f, key, at, role, name) {
  assert.deepEqual([...shown(f.row(key)), f.row(key).role], ['assigned', 'done', at, role], name);
  for (const rows of [f.center(), f.watchCenter()]) {
    assert.deepEqual(rows.map(c => [c.key, c.doneAt]), [[key, at]], name);
  }
}
function assertOpen(f, key, status, role, name) {
  assert.deepEqual([...shown(f.row(key)), f.row(key).role], [status, status, undefined, role], name);
  for (const rows of [f.center(), f.watchCenter()]) assert.deepEqual(rows, [], name);
}

// 카드가 끝난 것으로 보이는지와 시각을 함께 본다. 저장 상태는 늘 그대로여야 한다.
const shown = row => [row.status, row.effectiveStatus, row.doneAt];

test('done만 기록한 카드: status는 assigned 그대로이고 계산한 상태는 done, 완료 시각이 함께 나온다', async () => {
  const f = fixture(), key = f.add();
  await f.send(key);
  assert.deepEqual(shown(f.row(key)), ['assigned', 'assigned', undefined], '아직 안 끝났다');
  const before = f.store.get(key);
  await f.done(key);
  assert.deepEqual(shown(f.row(key)), ['assigned', 'done', f.doneAt()]);
  assert.deepEqual(f.store.get(key), before, '조회는 카드 기록을 쓰지 않는다');
  assert.deepEqual(f.center().map(card => card.key), [key]);
});

test('기존 칸의 이름·값·순서는 그대로이고 새 칸은 뒤에 붙는다', async () => {
  const f = fixture(), key = f.add();
  await f.send(key); await f.done(key);
  const row = f.row(key), stored = f.store.get(key);
  assert.deepEqual(Object.entries(row).slice(0, 7), Object.entries({key, title: stored.title, status: 'assigned', board: 'b',
    role: A, workType: 'execution', revision: stored.revision}));
  assert.deepEqual(Object.keys(row).slice(7), ['at', 'effectiveStatus', 'doneAt']);
  assert.equal(row.at, stored.at);
});

test('시작 보고가 있으면 그 시각(activityAt)도 나온다', async () => {
  const f = fixture(), key = f.add();
  await f.send(key);
  cardCommand(['progress', key], {activity: 'running', revision: f.store.get(key).revision, note: '시작'}, {home: f.home, by: A});
  assert.equal(f.row(key).activityAt, f.store.get(key).activityAt);
  assert.ok(f.row(key).activityAt);
});

test('--status는 저장 상태로 거른다: 실행이 끝난 카드도 assigned에 나오고 done에는 없다', async () => {
  const f = fixture(), key = f.add();
  await f.send(key); await f.done(key);
  assert.deepEqual(f.run(['list'], {status: 'assigned'}).map(card => card.key), [key]);
  assert.deepEqual(f.run(['list'], {status: 'done'}), []);
});

test('끝난 것으로 보이면 안 되는 카드: 실패·재발령·완료 뒤 다시 엶·완료 뒤 담당 변경', async () => {
  const cases = {
    실패: async (f, key) => { await f.done(key, A, 'failed'); },
    재발령: async (f, key) => { await f.done(key); await f.send(key, B); },
    '다시 엶': async (f, key) => { await f.done(key); await f.update(key, {status: 'hold'}); await f.update(key, {status: 'assigned'}); },
    '담당 변경': async (f, key) => { await f.done(key); await f.update(key, {role: B}); },
  };
  for (const [name, act] of Object.entries(cases)) {
    const f = fixture(), key = f.add();
    await f.send(key); await act(f, key);
    assert.deepEqual(shown(f.row(key)), ['assigned', 'assigned', undefined], name);
    assert.deepEqual(f.center(), [], `${name}: 대시보드와 같은 답`);
  }
});

test('완료 뒤 메모만 붙은 카드는 그대로 끝난 카드다', async () => {
  const f = fixture(), key = f.add();
  await f.send(key); await f.done(key);
  const at = f.doneAt();
  cardCommand(['note', key], {revision: f.store.get(key).revision, kind: 'progress', note: '완료 검사: 통과 1'}, {home: f.home, by: '감독'});
  assert.deepEqual(shown(f.row(key)), ['assigned', 'done', at]);
});

test('발령받은 선임이 넘기고 후임이 끝낸 카드도 끝난 카드이고 담당은 후임이다', async () => {
  const f = fixture(), key = f.add();
  await f.send(key); await f.handover(key); await f.done(key, B);
  assert.deepEqual([...shown(f.row(key)), f.row(key).role], ['assigned', 'done', f.doneAt(), B]);
  assert.deepEqual(f.center().map(card => card.key), [key]);
});

// 저장은 늘 지금 담당을 함께 적어, 인계 뒤 첫 메모가 담당이 바뀐 줄이 된다. 그 줄은 새 배정이 아니다.
test('후임이 끝낸 뒤 붙은 메모는 다시 연 것이 아니다: 일반 메모·완료 검사 자동 메모·연쇄 인계', async () => {
  const cases = {
    '일반 메모': {to: B, act: (f, key) => memo(f, key)},
    '메모 두 번': {to: B, act: async (f, key) => { await memo(f, key); await memo(f, key, '또'); }},
    '자동 메모': {to: B, act: async (f, key) => {
      assert.equal((await runCardChecks(f.home, key, {by: '감독'})).recorded, 'recorded');
    }},
    '연쇄 인계': {to: C, pass: (f, key) => f.handover(key, B, C), act: (f, key) => memo(f, key)},
    '연쇄 인계 사이의 메모': {to: C, pass: async (f, key) => { await memo(f, key); await f.handover(key, B, C); },
      act: (f, key) => memo(f, key)},
  };
  for (const [name, {to, pass, act}] of Object.entries(cases)) {
    const f = fixture(), key = f.add('card-a', {checks: '\n## 완료 검사\n- file ok.txt exists\n'});
    fs.writeFileSync(path.join(f.home, 'ok.txt'), 'ok');
    await f.send(key); await f.handover(key); await pass?.(f, key); await f.done(key, to);
    const at = f.doneAt();
    assertDone(f, key, at, to, `${name}: 메모 전`);
    await act(f, key);
    assert.equal(f.store.get(key).role, to, `${name}: 메모가 후임 이름을 적었다`);
    assertDone(f, key, at, to, name);
  }
});

test('인계를 거친 카드도 완료 뒤 진짜로 다시 배정하거나 상태를 바꾸면 끝난 카드가 아니다', async () => {
  const cases = {
    '메모 뒤 재배정': [async (f, key) => { await memo(f, key); await f.update(key, {role: C}); }, 'assigned', C],
    '메모 없이 재배정': [(f, key) => f.update(key, {role: C}), 'assigned', C],
    '메모 뒤 왕복': [async (f, key) => {
      await memo(f, key); await f.update(key, {role: C}); await f.update(key, {role: B});
    }, 'assigned', B],
    '메모 없이 왕복': [async (f, key) => { await f.update(key, {role: C}); await f.update(key, {role: B}); }, 'assigned', B],
    '메모 뒤 상태 변경': [async (f, key) => { await memo(f, key); await f.update(key, {status: 'ready'}); }, 'ready', null],
    '첫 저장이 상태 변경': [(f, key) => f.update(key, {status: 'ready'}), 'ready', null],
    '상태 변경 뒤 메모': [async (f, key) => { await f.update(key, {status: 'ready'}); await memo(f, key); }, 'ready', null],
    '상태를 되돌려 같은 후임에게': [async (f, key) => {
      await f.update(key, {status: 'ready'}); await f.update(key, {status: 'assigned', role: B, board: 'b'});
    }, 'assigned', B],
  };
  for (const [name, [act, status, role]] of Object.entries(cases)) {
    const f = fixture(), key = f.add();
    await f.send(key); await f.handover(key); await f.done(key, B);
    assertDone(f, key, f.doneAt(), B, `${name}: 바꾸기 전`);
    await act(f, key);
    assertOpen(f, key, status, role, name);
  }
});

test('인계 없이 완료 뒤 담당만 바꾼 카드는 메모가 붙어도 끝난 카드가 아니다', async () => {
  const f = fixture(), key = f.add();
  await f.send(key); await f.done(key); await f.update(key, {role: B}); await memo(f, key);
  assertOpen(f, key, 'assigned', B);
});

test('같은 짧은 ID를 가진 다른 저장소의 카드는 남의 완료를 따라가지 않는다', async () => {
  const f = fixture(), key = f.add(), other = f.add('card-a', {repo: 'other'});
  await f.send(key); await f.done(key);
  assert.equal(f.row(key).effectiveStatus, 'done');
  assert.deepEqual(shown(f.row(other)), ['assigned', 'assigned', undefined]);
  // --repo로 한쪽만 볼 때도 주소는 전체 카드로 해석한다.
  assert.equal(f.run(['list'], {repo: 'other'})[0].effectiveStatus, 'assigned');
});

test('완료 뒤에 온 우편함 우편은 작업 ID가 달려 있어도 새 발령이 아니다', async () => {
  const f = fixture(), key = f.add();
  await f.send(key); await f.done(key);
  const at = f.doneAt();
  await f.log({kind: 'send', transport: 'mailbox', mailId: 'm-1', role: A, session: `kadan-${A}`, by: '감독', taskId: 'card-a', executionKey: key});
  assert.deepEqual(shown(f.row(key)), ['assigned', 'done', at]);
});

test('옛 원장 영역에만 있는 발령·완료도 센다', () => {
  const f = fixture(), key = f.add(), t = new Date(Date.now() + 1000).toISOString();
  transaction(f.home, db => {
    appendRow(db, 'ledger.jsonl', {t, kind: 'send', role: A, taskId: 'card-a', by: '감독'});
    appendRow(db, 'ledger.jsonl', {t, kind: 'done', role: A, taskId: 'card-a', result: 'ok', by: '감독'});
  });
  assert.deepEqual(shown(f.row(key)), ['assigned', 'done', t]);
});

test('원장 읽기 횟수는 카드 수와 상관없다', async () => {
  const f = fixture();
  const reads = () => { const before = storageObservation(f.home).read.count; f.run(['list']); return storageObservation(f.home).read.count - before; };
  const first = f.add('card-0');
  await f.send(first); await f.done(first);
  const one = reads();
  for (let i = 1; i <= 12; i++) { const key = f.add(`card-${i}`); await f.send(key); if (i % 2) await f.done(key); }
  assert.equal(reads(), one);
  assert.equal(one, 2, '카드 목록 한 번, 원장 한 번');
  assert.equal(f.run(['list']).filter(card => card.effectiveStatus === 'done').length, 7);
});

test('원장을 읽지 못하면 목록은 나오고, 계산한 상태는 모름(null)이며 경고는 한 줄이다', async t => {
  const f = fixture(), key = f.add();
  await f.send(key); await f.done(key);
  const closed = f.add('card-b');
  await f.update(closed, {status: 'done'});
  const db = new DatabaseSync(path.join(f.home, 'kadan.sqlite'));
  try {
    db.exec('DROP INDEX IF EXISTS idx_events_system_kind');
    db.exec('PRAGMA ignore_check_constraints=1');
    const {seq} = db.prepare("SELECT COALESCE(MAX(seq),0) AS seq FROM events WHERE stream='system/events.jsonl'").get();
    db.prepare("INSERT INTO events(stream, seq, payload) VALUES ('system/events.jsonl', ?, ?)").run(seq + 1, '{"kind":"handover"');
  } finally { db.close(); }
  const warnings = [];
  t.mock.method(process.stderr, 'write', text => { warnings.push(String(text)); return true; });
  assert.deepEqual(shown(f.row(key)), ['assigned', null, undefined]);
  assert.equal(warnings.length, 1);
  assert.equal(f.row(closed).effectiveStatus, 'done', '저장된 상태로 이미 닫힌 카드는 원장과 상관없다');
  assert.match(warnings[0], /저장된 담당.*완료 여부는 모름/);
});

// 새 영역의 순번이 어긋나면 인계와 완료의 앞뒤를 알 수 없다. 전체 조회처럼 거절해 모름으로 닫는다.
// 순번 없는 과거 영역과, 읽지 않은 다른 종류 때문에 생긴 간격은 정상이다.
test('저장 순번이 빠지거나 겹치거나 거꾸로면 완료 여부는 모름(null)이고, 정상 간격은 그대로 읽는다', t => {
  const warnings = [];
  t.mock.method(process.stderr, 'write', text => { warnings.push(String(text)); return true; });
  const cases = {
    '정상': [[1], [2], true], '정상 간격': [[5], [9], true],
    '인계 순번 없음': [[undefined], [2]], '완료 순번 없음': [[1], [undefined]],
    '영': [[0], [2]], '음수': [[-1], [2]], '소수': [[1.5], [2]], '글자': [['1'], [2]], '너무 큰 수': [[1], [2 ** 53]],
    '두 영역이 겹침': [[1], [1]], '작업 영역 안에서 겹침': [[1], [2, 2]], '작업 영역 안에서 거꾸로': [[1], [3, 2]],
    '인계 영역 안에서 거꾸로': [[4, 3], [5]],
  };
  for (const [name, [handovers, dones, ok]] of Object.entries(cases)) {
    const f = fixture(), key = f.add(), at = n => new Date(Date.now() + n * 1000).toISOString();
    const put = (db, stream, entry, order) => appendRow(db, stream,
      {...entry, ...(order === undefined ? {} : {_ledgerOrder: order})});
    transaction(f.home, db => {
      appendRow(db, 'ledger.jsonl', {t: at(1), kind: 'send', role: A, taskId: 'card-a', by: '감독'});
      handovers.forEach((order, i) => put(db, ledgerStreams.system, {t: at(2), kind: 'handover', phase: 'transferred',
        handoverId: `h${i}`, from: i ? 'x' : A, to: i ? 'y' : B, by: '감독', taskIds: [key]}, order));
      dones.forEach(order => put(db, ledgerStreams.tasks,
        {t: at(3), kind: 'done', role: B, taskId: 'card-a', executionKey: key, result: 'ok', by: '감독'}, order));
    });
    warnings.length = 0;
    const row = f.row(key);
    assert.deepEqual([row.effectiveStatus, 'doneAt' in row, row.role, warnings.length],
      ok ? ['done', true, B, 0] : [null, false, A, 1], name);
  }
});

test('CLI로도 같은 칸이 나온다', async () => {
  const f = fixture(), key = f.add();
  await f.send(key); await f.done(key);
  const out = spawnSync(process.execPath, [cli, 'card', 'list'], {encoding: 'utf8', timeout: 30_000,
    env: {...process.env, KADAN_HOME: f.home, KADAN_LITE_HOME: '', KADAN_ROLE: ''}});
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(shown(JSON.parse(out.stdout)[0]), ['assigned', 'done', f.doneAt()]);
});
