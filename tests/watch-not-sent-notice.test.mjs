import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createDatabase, writeStorageMarker, openDatabase} from '../src/storage.mjs';
import {CardStore} from '../src/card-store.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {
  planNotSentNotices, runNotSentNotices, notSentNoticedKeys, NOT_SENT_NOTICE_KIND, NOT_SENT_MS, assignedSince,
  notSentState,
} from '../src/watch-not-sent-notice.mjs';
import {watchLedgerHandle} from '../src/watch-ledger-handle.mjs';
import {watchLedgerQueryStats} from '../src/watch-ledger-query.mjs';
import {watchScopeFacts, watchSentTasks} from '../src/watch-scope-facts.mjs';
import {listOf} from './helpers/watch-entries.mjs';

const T0 = Date.parse('2026-12-08T00:00:00Z');
const iso = ms => new Date(ms).toISOString();
const min = n => n * 60_000;

// 카드 요약은 감시기가 읽는 모양(열린 카드는 history 포함)을 흉내 낸다. 시각은 history의 at으로 제어한다.
function card(id, {status = 'assigned', role = '검수자-시험', assignedAt = T0, revision = 3} = {}) {
  const key = `repo/${id}`;
  return {key, id, repo: 'repo', status, role, revision, at: iso(assignedAt),
    history: [{status: 'draft', role: null, at: iso(assignedAt - 3000)}, {status, role, at: iso(assignedAt)}]};
}
const work = (key, owner, ids, status = 'open') =>
  ({key: `repo/${key}`, owner, status, executions: ids.map(id => ({key: `repo/${id}`}))});
const W1 = () => [work('w1', '감독-A', ['e1'])];
const send = (id, extra = {}) =>
  ({kind: 'send', taskId: id, executionKey: `repo/${id}`, role: '검수자-시험', t: iso(T0 + 1000), ...extra});

test('N1: 열린 업무·assigned·send 없음·5분 초과 → 책임 감독에게 1통', () => {
  const plans = planNotSentNotices({cards: [card('e1')], entries: [], works: W1(), now: T0 + min(5) + 1});
  assert.equal(plans.length, 1);
  assert.equal(plans[0].recipient, '감독-A');
  assert.deepEqual(plans[0].keys, ['repo/e1']);
  assert.match(plans[0].message, /배정만 되고 전달 안 됨: repo\/e1 → 검수자-시험/);
  assert.match(plans[0].message, /send 없음/);
  assert.ok(plans[0].message.includes(
    "\n  전달: kadan dispatch '검수자-시험' --task 'repo/e1' --work 'repo/w1' '<지시>'\n"), plans[0].message);
  assert.match(plans[0].message, /\n  정리: kadan card update repo\/e1 --revision 3 --status cancelled/);
  assert.ok(!/KADAN:DONE\s+\S+\s+(ok|failed)/.test(plans[0].message), '완성된 DONE 마커 금지');
});

test('N2: 4분이면 알리지 않고, 5분 정각도 넘긴 것이 아니다', () => {
  const args = {cards: [card('e1')], entries: [], works: [work('w1', '감독-A', ['e1'])]};
  assert.equal(NOT_SENT_MS, min(5));
  assert.deepEqual(planNotSentNotices({...args, now: T0 + min(4)}), []);
  assert.deepEqual(planNotSentNotices({...args, now: T0 + NOT_SENT_MS}), []);
  assert.equal(planNotSentNotices({...args, now: T0 + NOT_SENT_MS + 1}).length, 1);
});

test('N3: assigned 뒤 send가 있으면 알리지 않는다(실행키·짧은 taskId 어느 쪽 기록이든)', () => {
  const args = {cards: [card('e1')], works: [work('w1', '감독-A', ['e1'])], now: T0 + min(90)};
  assert.deepEqual(planNotSentNotices({...args, entries: [send('e1')]}), []);
  assert.deepEqual(planNotSentNotices({...args, entries: [send('e1', {executionKey: undefined})]}), []);
  assert.deepEqual(planNotSentNotices({...args, entries: [{...send('e1'), kind: 'dispatch'}]}), []);
  // 다른 실행의 send는 가려 주지 않는다
  assert.equal(planNotSentNotices({...args, entries: [send('e9')]}).length, 1);
});

test('N4: draft·미배정(역할 없음) 카드는 대상이 아니다', () => {
  const works = [work('w1', '감독-A', ['d1', 'r1', 'n1'])];
  const cards = [card('d1', {status: 'draft'}), card('r1', {status: 'ready'}), card('n1', {role: null})];
  assert.deepEqual(planNotSentNotices({cards, entries: [], works, now: T0 + min(90)}), []);
});

test('N5: 업무가 done·cancelled·hold면 알리지 않는다', () => {
  for (const status of ['done', 'cancelled', 'hold']) {
    const works = [work('w1', '감독-A', ['e1'], status)];
    const plans = planNotSentNotices({cards: [card('e1')], entries: [], works, now: T0 + min(90)});
    assert.deepEqual(plans, [], status);
  }
  // 업무에 연결되지 않은 카드는 책임 감독을 알 수 없어 대상이 아니다
  assert.deepEqual(planNotSentNotices({cards: [card('e1')], entries: [], works: [], now: T0 + min(90)}), []);
});

test('N6: 카드가 done·cancelled 등 assigned가 아니면 알리지 않는다', () => {
  for (const status of ['done', 'cancelled', 'superseded', 'waiting']) {
    const cards = [card('e1', {status})];
    const plans = planNotSentNotices({cards, entries: [], works: W1(), now: T0 + min(90)});
    assert.deepEqual(plans, [], status);
  }
});

function ledger() {
  const entries = [];
  return {entries, record: e => { entries.push(e); }};
}

test('N7: 알린 뒤 감시기를 다시 켜도(원장 복원) 다시 보내지 않는다', () => {
  const l = ledger();
  const sent = [];
  const args = {cards: [card('e1')], works: W1(), record: l.record, send: (role, text) => sent.push([role, text])};
  const first = runNotSentNotices({...args, entries: l.entries, now: T0 + min(31)});
  assert.equal(first.sent, 1);
  assert.equal(sent.length, 1);
  assert.ok(l.entries.some(e =>
    e.alertKind === NOT_SENT_NOTICE_KIND && e.delivered === true && e.executionKeys.includes('repo/e1')));
  // 재시작: 새 실행 상태(pendingHeld 새 배열)에서 원장 사건만으로 복원한다
  const again = runNotSentNotices({...args, entries: [...l.entries], now: T0 + min(120), pendingHeld: []});
  assert.equal(again.sent, 0);
  assert.equal(sent.length, 1);
});

test('N8: 알린 뒤 send가 생기면 더 알리지 않고, 다시 열리지도 않는다', () => {
  const l = ledger();
  const sent = [];
  const args = {cards: [card('e1')], works: W1(), record: l.record, send: (r, t) => sent.push(t)};
  runNotSentNotices({...args, entries: l.entries, now: T0 + min(31)});
  const withSend = [...l.entries, send('e1')];
  runNotSentNotices({...args, entries: withSend, now: T0 + min(60)});
  // 그 뒤 카드가 다시 assigned로 돌아와 send가 없는 모양이 되어도 같은 실행에는 평생 1회라 다시 보내지 않는다
  runNotSentNotices({...args, entries: l.entries, now: T0 + min(600)});
  assert.equal(sent.length, 1);
});

test('N9: 같은 업무의 실행 둘이 모두 미전달이면 한 감독에게 한 통에 둘 다 싣고, 실행마다 평생 1회로 센다', () => {
  const l = ledger();
  const sent = [];
  const cards = [card('e1'), card('e2', {assignedAt: T0 + min(1)})];
  const args = {cards, works: [work('w1', '감독-A', ['e1', 'e2'])], record: l.record, send: (r, t) => sent.push([r, t])};
  const out = runNotSentNotices({...args, entries: l.entries, now: T0 + min(40)});
  assert.equal(out.sent, 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0][1], /repo\/e1/);
  assert.match(sent[0][1], /repo\/e2/);
  assert.deepEqual(l.entries.find(e => e.delivered === true).executionKeys.sort(), ['repo/e1', 'repo/e2']);
  // 늦게 문턱을 넘은 실행만 따로 한 번 더 알리고, 이미 알린 실행은 빼고 센다
  const later = [card('e1'), card('e2', {assignedAt: T0 + min(1)}), card('e3', {assignedAt: T0 + min(50)})];
  const works3 = [work('w1', '감독-A', ['e1', 'e2', 'e3'])];
  const out2 = runNotSentNotices({...args, cards: later, works: works3, entries: l.entries, now: T0 + min(90)});
  assert.equal(out2.sent, 1);
  assert.deepEqual(l.entries.filter(e => e.delivered === true).at(-1).executionKeys, ['repo/e3']);
});

test('같은 배정 구간이 이어진 시각을 시작으로 본다(진행 기록이 늘어도 시계가 리셋되지 않는다, 역할이 바뀌면 새로 센다)', () => {
  const c = {key: 'repo/e1', id: 'e1', role: 'B', at: iso(T0 + min(50)), history: [
    {status: 'assigned', role: 'A', at: iso(T0)}, {status: 'assigned', role: 'B', at: iso(T0 + min(10))},
    {status: 'assigned', role: 'B', at: iso(T0 + min(50))}]};
  assert.equal(assignedSince(c), T0 + min(10));
  assert.equal(assignedSince({key: 'x', id: 'x', role: 'B', at: iso(T0 + min(7))}), T0 + min(7), '이력이 없으면 마지막 수정 시각');
});

test('받는 쪽(owner)을 모르면 보내지 않고 기록만 남기며, 사람 입력 보류는 시도를 거둬 다시 보낸다', () => {
  const l = ledger();
  const noOwner = {cards: [card('e1')], works: [work('w1', '', ['e1'])], entries: l.entries, record: l.record};
  const none = runNotSentNotices({...noOwner, send: () => assert.fail('보내면 안 됨'), now: T0 + min(40)});
  assert.equal(none.unknownRecipient, 1);
  const l2 = ledger();
  let attempts = 0;
  const hold = () => {
    attempts++;
    if (attempts === 1) throw Object.assign(new Error('사람 입력 중'), {code: 'KADAN_PANE_IN_MODE', delivery: 'not-sent'});
  };
  const args = {cards: [card('e1')], works: W1(), record: l2.record, send: hold, pendingHeld: []};
  const first = runNotSentNotices({...args, entries: l2.entries, now: T0 + min(40)});
  assert.deepEqual([first.held, first.sent], [1, 0]);
  const second = runNotSentNotices({...args, entries: [...l2.entries], now: T0 + min(46)});
  assert.deepEqual([second.held, second.sent], [0, 1]);
  const third = runNotSentNotices({...args, entries: [...l2.entries], now: T0 + min(52)});
  assert.equal(third.sent, 0);
  assert.equal(attempts, 2);
});

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const hasTmux = spawnSync('tmux', ['-V']).status === 0;

test('N10: 발령(--dispatch) 전달이 거절되면 종료 코드 1과 거른 출력에도 걸리는 `오류: 발령 전달 실패` 줄', {skip: !hasTmux}, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-not-sent-'));
  createDatabase(home);
  writeStorageMarker(home, 'sqlite');
  const env = {...process.env, KADAN_HOME: home, KADAN_SOCKET: path.basename(home), KADAN_WINDOW: 'none',
    KADAN_FLOOR: 'tmux', KADAN_ROLE: '감독-시험', KADAN_NOTIFY: 'off'};
  delete env.TMUX; delete env.TMUX_PANE;
  const work1 = new WorkStore(home).create({key: 'repo/w1', title: '시험 업무', goal: '목표', scope: '범위', acceptance: '기준',
    owner: '감독-시험', repoPath: home, board: '시험판', by: '감독-시험'});
  const body = path.join(home, 'body.md');
  fs.writeFileSync(body, '# 지시\n\n## 읽고 시작할 것\n- /abs/AGENTS.md — 규칙\n');
  const argv = [cli, 'work', 'execute', work1.key, '--revision', String(work1.revision), '--phase', 'review',
    '--round', '1', '--title', '검수', '--body-file', body, '--note', '시험', '--assign', '검수자-없음', '--dispatch', '검수하라'];
  const run = spawnSync(process.execPath, argv, {env, cwd: os.tmpdir(), encoding: 'utf8', input: '', timeout: 15000});
  assert.notEqual(run.status, 0, run.stdout);
  assert.match(run.stderr, /오류: 발령 전달 실패/);
  const filtered = run.stderr.split('\n').filter(line => /error|오류|preview/.test(line));
  assert.ok(filtered.some(line => line.includes('발령 전달 실패')), '감독이 쓰는 거름(rg error|오류|preview)에 걸려야 한다');
  assert.match(run.stderr, /send 없음/);
  const last = run.stderr.trimEnd().split('\n').at(-1);
  assert.match(last, /^오류: 전달 안 됨 — 카드 repo\/\S+는 assigned로 남음\(검수자-없음 일을 받지 못함\)\. 다시 보내기: /);
  assert.doesNotMatch(last, /--allow-old-runner/, '실행기 검사 거절이 아니면 예외 옵션을 권하지 않는다');
  const left = new CardStore(home).list().find(c => c.status === 'assigned');
  assert.ok(left, '카드는 assigned로 남는다(이 모양이 감시 경보 대상이 된다)');
});

// 진짜 저장소 길: 가짜 모양이 아니라 CardStore.listWatch·WorkStore·진짜 원장·러너가 쓰는 taskIdentity 투영으로 판정한다.
async function realFixture() {
  const {appendLedger, readLedger} = await import('../src/ledger.mjs');
  const {taskIdentity} = await import('../src/task-identity.mjs');
  const {workCommand} = await import('../src/work-command.mjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-not-sent-real-'));
  createDatabase(home);
  writeStorageMarker(home, 'sqlite');
  const works = new WorkStore(home), cards = new CardStore(home);
  const w = works.create({key: 'repo/real', title: '실물 업무', goal: '목표', scope: '범위', acceptance: '기준',
    owner: '감독-시험', repoPath: home, board: '시험판', by: '감독-시험'});
  const body = path.join(home, 'body.md');
  fs.writeFileSync(body, '# 지시\n\n## 읽고 시작할 것\n- /abs/AGENTS.md — 규칙\n');
  const out = workCommand(['execute', w.key], {revision: w.revision, phase: 'implementation', round: '1', title: '구현',
    'body-file': body, note: '시험', assign: '작업자-시험'}, {home, by: '감독-시험'});
  // 운영 감시기(commands/watch.mjs)와 같은 읽기 함수를 쓴다. CardStore.listWatch와 달리 카드에 history가 없다.
  const {createWatchStoreReaders} = await import('../src/watch-store-cache.mjs');
  const {createWatchMailReader} = await import('../src/watch-mail-reader.mjs');
  const view = () => {
    const stores = createWatchStoreReaders(home);
    const reader = createWatchMailReader(home, null,
      {readCards: stores.cards.read, readWorks: stores.works.read, readRoles: () => []});
    const watchCards = stores.cards.read();
    const entries = reader.project(reader.readEntries(), watchCards);
    return {cards: watchCards, entries, works: stores.works.read()};
  };
  return {home, out, view, appendLedger, readLedger, taskIdentity, workCommand, works, cards};
}

test('실물 저장소 길: 진짜 카드 이력·업무·원장으로 5분 뒤 1통, 진짜 send가 있으면 없음, 재시작 뒤 중복 없음', async () => {
  const f = await realFixture();
  const {cards, entries, works} = f.view();
  const card1 = cards.find(c => c.key === f.out.card.key);
  assert.equal(card1.status, 'assigned');
  assert.equal(card1.history, undefined, '운영 감시기의 카드에는 이력이 없다');
  assert.ok(card1.watchHistorySummary?.changedAt > 0, '대신 마지막 상태·담당 변경 시각이 있다');
  const t0 = assignedSince(card1);
  // 운영 판독기는 배열 대신 수집 손잡이를 준다. 판정 함수에는 손잡이를 그대로 넘기고, 모양 확인만 전부 읽어 본다.
  assert.equal(Array.isArray(entries), false);
  assert.deepEqual(listOf(entries).map(e => e.kind).filter(kind => kind === 'plan' || kind === 'send'), ['plan'],
    'plan만 있고 send는 없는 모양(12-04 사고 모양)');
  assert.deepEqual(planNotSentNotices({cards, entries, works, now: t0 + min(5)}), []);
  const plans = planNotSentNotices({cards, entries, works, now: t0 + min(5) + 1});
  assert.equal(plans.length, 1);
  assert.equal(plans[0].recipient, '감독-시험');
  // 진짜 원장 기록으로 알림을 남기고(원장이 alert 행을 받아들여야 한다) 재시작처럼 다시 읽어 확인한다
  const sent = [];
  const first = runNotSentNotices({cards, entries, works, now: t0 + min(31), record: e => f.appendLedger(e, f.home),
    send: (role, text) => sent.push([role, text])});
  assert.deepEqual([first.sent, first.failed], [1, 0]);
  assert.equal(sent.length, 1);
  const restarted = f.view();
  const second = runNotSentNotices({...restarted, now: t0 + min(120), record: e => f.appendLedger(e, f.home),
    send: () => assert.fail('재시작 뒤 중복 안내 금지')});
  assert.equal(second.sent, 0);
  // 진짜 발령 send(taskId·executionKey가 든 행)가 있으면 알림 대상이 아니다(새 업무로 따로 확인)
  const g = await realFixture();
  const gv = g.view();
  const taskId = g.taskIdentity(gv.cards).taskIdFor(gv.cards.find(c => c.key === g.out.card.key));
  g.appendLedger({kind: 'send', role: '작업자-시험', taskId, executionKey: g.out.card.key, by: '감독-시험', bytes: 1,
    digest: 'd', session: 'kadan-작업자-시험'}, g.home);
  const gAfter = g.view();
  assert.ok(listOf(gAfter.entries).some(e => e.kind === 'send' && e.executionKey === g.out.card.key));
  assert.deepEqual(planNotSentNotices({...gAfter, now: t0 + min(300)}), []);
});

// 러너 연결: 진짜 runWatch를 가짜 시계(1분 회차)로 돌려, 연결 블록이 던지지 않고 알림이 실제 send 길에 닿으며
// 매 회차 훑어도 같은 실행에 1회뿐이고 재시작(새 runWatch, 같은 원장) 뒤에도 다시 안 보내는지 본다.
test('러너 연결: 5분을 넘긴 첫 회차에 책임 감독에게 1통이 가고, 같은 원장으로 다시 켜도 더 가지 않는다', async () => {
  const {runWatch} = await import('./helpers/watch-runner.mjs');
  const {appendLedger, readLedger} = await import('../src/ledger.mjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-not-sent-runner-'));
  createDatabase(home);
  writeStorageMarker(home, 'sqlite');
  const epoch = Date.parse('2026-12-08T00:00:00Z');
  const at = n => new Date(epoch + n * 60_000).toISOString();
  const role = '검수자-시험', owner = '감독-시험';
  appendLedger({kind: 'plan', board: '시험판', taskId: 'e1', executionKey: 'repo/e1', by: owner, t: at(0)}, home);
  const cards = () => [{key: 'repo/e1', id: 'e1', repo: 'repo', role, status: 'assigned', workType: 'execution',
    revision: 2, at: at(0), watchHistorySummary: {changedAt: Date.parse(at(0))}}];
  const works = () => [{key: 'repo/w1', status: 'open', owner, executions: [{key: 'repo/e1'}]}];
  const messages = [], printed = [];
  const load = os.loadavg;
  os.loadavg = () => [0, 0, 0];
  const cycleRun = async (from, to) => {
    let cycle = from;
    const stop = new Error('끝');
    await assert.rejects(() => runWatch({
      floor: {list: () => [], read: () => ''},
      readEntries: () => readLedger(home),
      readCards: cards, readWorks: works,
      record: entry => { appendLedger(entry, home); },
      sendAlert: (to2, message) => messages.push({to: to2, message, cycle}),
      intervalMs: 60_000, stallN: 100, routes: new Map(), superRole: owner, liveRecipients: [owner],
      now: () => epoch + cycle * 60_000, print: line => printed.push(line),
      spawn: cmd => {
        if (cmd === 'sleep') { cycle++; if (cycle >= to) throw stop; }
        if (cmd === 'memory_pressure') return {status: 0, stdout: 'System-wide memory free percentage: 80%'};
        if (cmd === 'sysctl') return {status: 0, stdout: 'used = 0M'};
        return {status: 0, stdout: ''};
      },
    }), e => e === stop);
  };
  try {
    await cycleRun(0, 40);
    const hits = messages.filter(m => m.message.includes('배정만 되고 전달 안 됨'));
    assert.equal(hits.length, 1, printed.filter(l => l.includes('배정미전달')).join('\n'));
    assert.equal(hits[0].to, owner);
    assert.equal(hits[0].cycle, 6, '5분 정각(회차 5)은 아니고 바로 다음 1분 회차에 간다');
    assert.ok(!printed.some(l => l.includes('배정미전달 재안내 실패')), '연결 블록이 던지지 않는다');
    await cycleRun(40, 80);
    assert.equal(messages.filter(m => m.message.includes('배정만 되고 전달 안 됨')).length, 1, '재시작 뒤 중복 없음');
  } finally { os.loadavg = load; }
});

test('운영 읽기 길: 배정 뒤 카드 메모가 늘어도 시계는 배정 시각부터 센다', async t => {
  t.mock.timers.enable({apis: ['Date'], now: T0});
  const f = await realFixture();
  t.mock.timers.setTime(T0 + min(4));
  const before = f.cards.get(f.out.card.key);
  f.cards.update(before.key, {}, {revision: before.revision, by: '감독-시험', note: '배정 뒤 메모'});
  const view = f.view();
  const noted = view.cards.find(c => c.key === before.key);
  assert.equal(noted.at, iso(T0 + min(4)), '카드의 마지막 수정 시각은 메모 때다');
  assert.equal(assignedSince(noted), T0);
  assert.equal(planNotSentNotices({...view, now: T0 + min(6)}).length, 1);
});

test('받는 감독의 세션이 꺼져 있으면 1회를 쓰지 않고, 켜진 뒤 훑기에 보낸다', () => {
  const l = ledger();
  const sent = [];
  const args = {cards: [card('e1')], works: W1(), record: l.record, send: (r, text) => sent.push([r, text])};
  const off = runNotSentNotices({...args, entries: l.entries, now: T0 + min(31), liveSessions: new Set()});
  assert.deepEqual([off.offline, off.sent, l.entries.length], [1, 0, 0]);
  const on = runNotSentNotices({...args, entries: l.entries, now: T0 + min(36),
    liveSessions: new Set(['kadan-감독-A'])});
  assert.deepEqual([on.offline, on.sent, sent.length], [0, 1, 1]);
});

test('N11: 실행을 참조만 하는 일반 우편(taskId 없음)은 발령이 아니라 경보를 가리지 않는다', async t => {
  t.mock.timers.enable({apis: ['Date'], now: T0});
  const {Mailbox} = await import('../src/mailbox.mjs');
  const f = await realFixture();
  const receipt = new Mailbox(f.home, '감독-시험').send({by: '동료-시험', message: '참고 우편', executionKey: f.out.card.key});
  const view = f.view();
  const mail = listOf(view.entries).find(e => e.mailId === receipt.mailId);
  assert.deepEqual([mail.kind, mail.executionKey, mail.taskId], ['send', f.out.card.key, undefined]);
  assert.equal(planNotSentNotices({...view, now: T0 + min(31)}).length, 1);
  // 완료 통지·시스템 우편처럼 taskId가 있어도 발령이 아닌 send는 가리지 않고, 진짜 dispatch 행은 가린다
  const args = {cards: [card('e1')], works: W1(), now: T0 + min(31)};
  assert.equal(planNotSentNotices({...args, entries: [send('e1', {transport: 'mailbox'})]}).length, 1);
  assert.equal(planNotSentNotices({...args, entries: [send('e1', {completion: true})]}).length, 1);
  assert.equal(planNotSentNotices({...args, entries: [{kind: 'dispatch', executionKey: 'repo/e1'}]}).length, 1);
  assert.equal(planNotSentNotices({...args, entries: [{kind: 'dispatch', taskId: 'e1'}]}).length, 0);
});

test('N12: 목록에는 살아 있으나 전송 순간 세션이 없으면 1회를 쓰지 않고, 살아난 다음 훑기에 1건', async t => {
  t.mock.timers.enable({apis: ['Date'], now: T0});
  const {createWatchSenders} = await import('../src/commands/watch.mjs');
  const {guardedSend} = await import('../src/cli-guarded-send.mjs');
  const f = await realFixture();
  const owner = '감독-시험', session = `kadan-${owner}`;
  f.appendLedger({kind: 'start', role: owner, session, panePid: 42, floor: 'probe'}, f.home);
  let alive = false, pastes = 0;
  // 실제 전송 함수(createWatchSenders → guardedSend)에 가짜 바닥을 붙인다
  const selectedFloor = {name: 'probe', alive: () => alive, read: () => alive ? '시험 화면' : '', pid: () => 42,
    send: () => { pastes++; return {keyDelivery: 'sent'}; }};
  // 원장은 전송 묶음이 넘긴 읽기 함수를 그대로 쓴다(운영처럼 수집 손잡이를 전송 순간의 원장 배열로 읽는다).
  const send1 = options => {
    assert.equal(Array.isArray(options.readEntries()), true, '보호 전송은 평범한 원장 배열을 받는다');
    return guardedSend({...options, env: {...process.env, KADAN_HOME: f.home},
      record: e => f.appendLedger(e, f.home), saveBody: () => {}});
  };
  const nudge = createWatchSenders(() => f.view().entries, {selectedFloor, send: send1}).sendNudge;
  const sweep = at => runNotSentNotices({...f.view(), now: T0 + min(at), send: nudge,
    liveSessions: new Set([session]), record: e => f.appendLedger(e, f.home)});
  const gone = sweep(31);
  assert.deepEqual([gone.sent, gone.held, gone.failed, pastes], [0, 1, 0, 0]);
  const counted = () => notSentNoticedKeys(f.view().entries).size;
  assert.equal(counted(), 0, '안내한 것으로 남지 않는다');
  alive = true;
  const back = sweep(36);
  assert.deepEqual([back.sent, pastes, counted()], [1, 1, 1]);
  assert.equal(sweep(41).sent, 0);
  assert.equal(pastes, 1);
});

test('N13: 전달 불명확·전송 뒤 기록 실패는 1회로 치고 다시 보내지 않는다', () => {
  for (const [delivery, expected] of [['unknown', [0, 1]], [undefined, [0, 1]], ['sent', [1, 0]]]) {
    const l = ledger();
    let calls = 0;
    const fail = () => { calls++; throw Object.assign(new Error('가짜 실패'), delivery ? {delivery} : {}); };
    const args = {cards: [card('e1')], works: W1(), record: l.record, send: fail};
    const first = runNotSentNotices({...args, entries: l.entries, now: T0 + min(31)});
    assert.deepEqual([first.sent, first.failed], expected, String(delivery));
    runNotSentNotices({...args, entries: [...l.entries], now: T0 + min(36)});
    assert.equal(calls, 1, String(delivery));
    assert.equal(l.entries.at(-1).delivered, delivery === 'sent');
  }
});

async function dispatchError(delivery) {
  const {workCommand} = await import('../src/work-command.mjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-not-sent-msg-'));
  createDatabase(home);
  writeStorageMarker(home, 'sqlite');
  const w = new WorkStore(home).create({key: 'repo/msg', title: '문구', goal: '목표', scope: '범위', acceptance: '기준',
    owner: '감독-시험', repoPath: home, board: '시험판', by: '감독-시험'});
  const body = path.join(home, 'body.md');
  fs.writeFileSync(body, '# 지시\n\n## 읽고 시작할 것\n- /abs/AGENTS.md — 규칙\n');
  const flags = {revision: w.revision, phase: 'review', round: '1', title: '검수', 'body-file': body, note: '시험',
    assign: '검수자-시험', dispatch: '검수하라'};
  const fail = () => { throw Object.assign(new Error('가짜 실패'), delivery ? {delivery} : {}); };
  try { workCommand(['execute', w.key], flags, {home, by: '감독-시험', send: fail}); }
  catch (error) { return error; }
  return assert.fail('예외가 그대로 올라와야 한다(CLI가 `오류:` 줄과 0 아닌 종료 코드로 바꾼다)');
}

test('N14: 창에 들어간 뒤의 실패(sent·unknown)는 다시 보내라 하지 않고 kadan read를 안내한다', async () => {
  const sent = await dispatchError('sent');
  assert.match(sent.message, /^발령 기록 실패\(화면에는 검수자-시험에게 전달됐고 원장 기록만 실패\): 가짜 실패/);
  const unknown = await dispatchError('unknown');
  assert.match(unknown.message, /^발령 전달 불명확\(검수자-시험 화면에 들어갔는지 모름\)/);
  for (const error of [sent, unknown]) {
    assert.match(error.message, /kadan read 검수자-시험/);
    assert.doesNotMatch(error.message, /send --task|아직 일을 받지 못함|전달 안 됨|kadan dispatch/);
    assert.match(error.message, /같은 명령을 다시 치면 실행이 하나 더 생긴다/);
    assert.notEqual(error.exitCode, 0);
  }
});

test('N15: 보내기 전 거절(not-sent·표시 없음)은 "아직 일을 받지 못함"과 다시 보내기 안내', async () => {
  for (const delivery of ['not-sent', undefined]) {
    const error = await dispatchError(delivery);
    assert.match(error.message, /^발령 전달 실패\(카드는 assigned, send 없음 — 검수자-시험 아직 일을 받지 못함\): 가짜 실패/);
    assert.match(error.message, /card update\/send --task로 이어가거나/);
    assert.match(error.message.split('\n').at(-1), /^오류: 전달 안 됨 — .*다시 보내기: kadan dispatch '검수자-시험'/);
  }
});

// 격리 원장에 SQL 트리거를 걸어 특정 쓰기 하나만 실패시키고 실제 CLI로 발령한다. 전송 전에 실패하므로 세션은 필요 없다.
function failingWriteDispatch(when) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-not-sent-write-'));
  createDatabase(home);
  writeStorageMarker(home, 'sqlite');
  const env = {...process.env, KADAN_HOME: home, KADAN_SOCKET: path.basename(home), KADAN_WINDOW: 'none',
    KADAN_FLOOR: 'tmux', KADAN_ROLE: '감독-시험', KADAN_NOTIFY: 'off'};
  delete env.TMUX; delete env.TMUX_PANE;
  const w = new WorkStore(home).create({key: 'repo/write', title: '쓰기 실패', goal: '목표', scope: '범위',
    acceptance: '기준', owner: '감독-시험', repoPath: home, board: '시험판', by: '감독-시험'});
  const body = path.join(home, 'body.md');
  fs.writeFileSync(body, '# 지시\n\n## 읽고 시작할 것\n- /abs/AGENTS.md — 규칙\n');
  const db = openDatabase(home);
  db.exec(`CREATE TRIGGER fail_write BEFORE INSERT ON events WHEN ${when} BEGIN SELECT RAISE(ABORT, '가짜 쓰기 실패'); END`);
  db.close();
  const argv = [cli, 'work', 'execute', w.key, '--revision', String(w.revision), '--phase', 'review', '--round', '1',
    '--title', '검수', '--body-file', body, '--note', '시험', '--assign', '검수자-없음', '--dispatch', '검수하라'];
  const run = spawnSync(process.execPath, argv, {env, cwd: os.tmpdir(), encoding: 'utf8', input: '', timeout: 15000});
  const card = new CardStore(home).get(new WorkStore(home).get(w.key).executions.at(-1).key);
  return {home, env, run, card, last: run.stderr.trimEnd().split('\n').at(-1)};
}

test('N17: assigned 뒤 plan 기록이 실패해도 마지막 줄을 내고, plan부터 다시 남기는 명령을 안내한다', () => {
  const f = failingWriteDispatch(
    "NEW.stream='tasks/events.jsonl' AND json_extract(NEW.payload,'$.kind')='plan'");
  assert.notEqual(f.run.status, 0, f.run.stdout);
  assert.equal(f.card.status, 'assigned');
  const key = f.card.key;
  assert.equal(f.last, `오류: 전달 안 됨 — 카드 ${key}는 assigned로 남음(검수자-없음 일을 받지 못함). 다시 보내기: ` +
    `kadan plan '시험판' '${key}' && kadan dispatch '검수자-없음' --task '${key}' --work 'repo/write' '<지시>'`);
  assert.match(f.run.stderr, /^오류: 발령 전달 실패\(.*가짜 쓰기 실패/m);
});

test('N18: 배정(assigned 쓰기) 자체가 실패하면 카드는 draft이고 전달 안 됨 줄을 쓰지 않는다', () => {
  const f = failingWriteDispatch(
    "NEW.stream GLOB 'cards/*/events.jsonl' AND json_extract(NEW.payload,'$.status')='assigned'");
  assert.notEqual(f.run.status, 0, f.run.stdout);
  assert.equal(f.card.status, 'draft');
  assert.match(f.run.stderr, /가짜 쓰기 실패/);
  assert.doesNotMatch(f.run.stderr, /전달 안 됨|발령 전달 실패|다시 보내기:/);
  assert.match(f.run.stderr, /새 실행 .*는 이미 등록됐다\(상태 draft\)/);
  assert.ok(f.last.startsWith(`오류: 배정 안 됨 — 카드 ${f.card.key}는 초안(draft)으로 남음(검수자-없음 일을 받지 못함). ` +
    `이어가기: kadan card update '${f.card.key}' --revision 1 `), f.last);
});

test('N19: 대기 시각(waitUntil)이 살아 있으면 빼고, 끝난 뒤에는 끝난 시각부터 5분을 다시 센다', () => {
  const at = (waitUntil, waitUntilSetAt, now) => planNotSentNotices({cards: [card('e1')], entries: [], now,
    works: [{...W1()[0], waitUntil, waitUntilSetAt}]}).length;
  const set = iso(T0 + min(1)), until = iso(T0 + min(60));
  assert.equal(at(until, set, T0 + min(30)), 0, '대기 중');
  assert.equal(at(until, set, T0 + min(60)), 0, '끝난 직후');
  assert.equal(at(until, set, T0 + min(65)), 0, '끝나고 5분 정각');
  assert.equal(at(until, set, T0 + min(65) + 1), 1, '끝나고 5분 초과');
  // 배정 전에 이미 끝난 대기는 시계를 늦추지 않는다
  assert.equal(at(iso(T0 - min(1)), iso(T0 - min(30)), T0 + min(5) + 1), 1);
  // 모순(적은 시각이 대기 시각 뒤)·해석 불가·24시간 초과 기록은 대기가 아니다
  for (const [bad, badSet] of [[until, iso(T0 + min(61))], ['언젠가', set], [until, undefined],
    [iso(T0 + min(60 * 30)), set]]) assert.equal(at(bad, badSet, T0 + min(5) + 1), 1, String(bad));
});

test('N20: 진짜 업무의 --wait-until 값이 감시기 읽기 길로 와서 미전달 안내를 미룬다', async t => {
  t.mock.timers.enable({apis: ['Date'], now: T0});
  const f = await realFixture();
  const before = f.works.get('repo/real');
  f.works.change(before.key, 'update', {waitUntil: iso(T0 + min(60))},
    {revision: before.revision, by: '감독-시험', note: '대기'});
  const view = f.view();
  assert.equal(view.works.find(w => w.key === before.key).waitUntil, iso(T0 + min(60)));
  assert.deepEqual(planNotSentNotices({...view, now: T0 + min(30)}), []);
  assert.equal(planNotSentNotices({...view, now: T0 + min(65) + 1}).length, 1);
});

test('N21: 역할·키에 따옴표가 있어도 전달 명령이 한 인자로 남는다', () => {
  const plans = planNotSentNotices({cards: [card('e1', {role: "검수'자"})], entries: [], works: W1(), now: T0 + min(6)});
  assert.ok(plans[0].message.includes("kadan dispatch '검수'\\''자' --task 'repo/e1' --work 'repo/w1' '<지시>'"));
});

// 정상 순회 비용: 감시기의 실물 읽기 길(수집 손잡이 + 발령 사실)에서 훑기 자체가 여는 조회 연결과 원장 쓰기를 센다.
// 손잡이를 감싸면 객체 신원으로 찾는 발령 사실이 떨어져 나가므로 조회 묶음의 연결 횟수로 센다.
function sweeper(f, {send: deliver = () => {}, state, pendingHeld = [], record} = {}) {
  const sent = [];
  return {sent, sweep(view, at) {
    const opens = watchLedgerQueryStats.opens;
    let writes = 0;
    const out = runNotSentNotices({...view, now: T0 + at, state, pendingHeld,
      liveSessions: new Set(['kadan-감독-시험']), send: (role, text) => { deliver(role, text); sent.push([role, text]); },
      record: e => { writes++; (record ?? (row => f.appendLedger(row, f.home)))(e); }});
    return {out, opens: watchLedgerQueryStats.opens - opens, writes};
  }};
}
const realSend = f => {
  const view = f.view(), target = view.cards.find(c => c.key === f.out.card.key);
  f.appendLedger({kind: 'send', role: '작업자-시험', taskId: f.taskIdentity(view.cards).taskIdFor(target),
    executionKey: target.key, by: '감독-시험', bytes: 1, digest: 'd', session: 'kadan-작업자-시험'}, f.home);
};

test('N22: 배정 실행에 모두 send가 있는 순회는 원장 조회 0번·쓰기 0번(문턱을 한참 넘겨도)', async t => {
  t.mock.timers.enable({apis: ['Date'], now: T0});
  const f = await realFixture();
  realSend(f);
  const view = f.view();
  assert.equal(watchLedgerHandle(view.entries).facts.unusualDispatch, false, '보통 발령은 특이 발령이 아니다');
  assert.ok(watchSentTasks(view.works, watchScopeFacts(view.entries, view.cards))?.has(f.out.card.key),
    '메모리의 발령 사실을 실제로 쓰는 길이다');
  const s = sweeper(f, {state: notSentState()});
  for (const at of [min(6), min(60), min(600)]) {
    const {opens, writes} = s.sweep(view, at);
    assert.deepEqual([opens, writes], [0, 0]);
  }
  assert.equal(s.sent.length, 0);
});

test('N23: 이미 안내한 미전달 실행이 남아 있어도 조회 0번·쓰기 0번, 재시작·세대 변경은 한 번 복원하고 다시 안 보낸다', async t => {
  t.mock.timers.enable({apis: ['Date'], now: T0});
  const f = await realFixture(), state = notSentState(), s = sweeper(f, {state});
  const first = s.sweep(f.view(), min(6));
  assert.equal(first.out.sent, 1);
  assert.ok(first.opens >= 1, '처음 후보가 생기면 안내 기록을 읽는다(세는 방법이 살아 있다는 대조)');
  assert.equal(first.writes, 2, '시도와 결과');
  for (const at of [min(7), min(8), min(300)]) {
    const {opens, writes} = s.sweep(f.view(), at);
    assert.deepEqual([opens, writes], [0, 0]);
  }
  const fresh = sweeper(f, {state: notSentState()}).sweep(f.view(), min(301));
  assert.deepEqual([fresh.out.sent, fresh.writes], [0, 0], '재시작');
  assert.ok(fresh.opens >= 1);
  state.generation = '옛 세대'; state.keys.clear();
  const reseeded = s.sweep(f.view(), min(302));
  assert.deepEqual([reseeded.out.sent, reseeded.writes], [0, 0], '세대 변경');
  assert.ok(reseeded.opens >= 1);
  assert.equal(s.sweep(f.view(), min(303)).opens, 0);
  assert.equal(s.sent.length, 1);
});

test('N24: 전달 보류(not-sent)와 늦게 남긴 보류 기록 뒤에는 다시 보내고, 재시작해도 중복이 없다', async t => {
  t.mock.timers.enable({apis: ['Date'], now: T0});
  const f = await realFixture(), state = notSentState(), pendingHeld = [];
  let blocked = true, heldFails = 0;
  const s = sweeper(f, {state, pendingHeld,
    send: () => { if (blocked) throw Object.assign(new Error('입력 중'), {delivery: 'not-sent'}); },
    record: row => {
      if (row.held && heldFails > 0) { heldFails--; throw new Error('가짜 기록 실패'); }
      f.appendLedger(row, f.home);
    }});
  assert.equal(s.sweep(f.view(), min(6)).out.held, 1);
  assert.equal(state.keys.size, 0, '보류는 1회로 치지 않는다');
  heldFails = 2;
  assert.equal(s.sweep(f.view(), min(7)).out.failed, 1);
  assert.equal(pendingHeld.length, 1);
  blocked = false;
  assert.equal(s.sweep(f.view(), min(8)).out.sent, 0, '보류 기록을 아직 못 남겼으면 다시 보내지 않는다');
  assert.equal(pendingHeld.length, 1);
  assert.equal(s.sweep(f.view(), min(9)).out.sent, 1, '보류 기록이 남은 회차에 다시 보낸다');
  assert.equal(pendingHeld.length, 0);
  assert.deepEqual([s.sweep(f.view(), min(10)).writes, s.sent.length], [0, 1]);
  assert.equal(sweeper(f, {state: notSentState()}).sweep(f.view(), min(11)).out.sent, 0, '재시작');
});

test('N25: 받는 쪽을 모르는 실행은 한 번만 기록하고, 꺼진 감독은 기록도 조회도 늘리지 않는다', () => {
  const l = ledger(), state = notSentState();
  const args = {cards: [card('e1')], works: [work('w1', '', ['e1'])], entries: [], record: l.record, state,
    send: () => assert.fail('보내면 안 됨')};
  for (const n of [6, 7, 8]) runNotSentNotices({...args, now: T0 + min(n)});
  assert.equal(l.entries.length, 1, '원장을 다시 읽지 않아도 상태가 기억한다');
  const off = ledger(), offState = notSentState();
  for (const n of [6, 7]) {
    const out = runNotSentNotices({...args, works: W1(), record: off.record, state: offState, now: T0 + min(n),
      liveSessions: new Set()});
    assert.equal(out.offline, 1);
  }
  assert.deepEqual([off.entries.length, offState.keys.size], [0, 0]);
});

test('TODO-1000 책임 감독이 사용자 행위자인 업무는 처음부터 뺀다: 원장 읽기·기록·전송·꺼짐 셈이 모두 0이다', t => {
  const before = process.env.KADAN_USER_NAMES;
  process.env.KADAN_USER_NAMES = '시험사용자';
  t.after(() => { if (before === undefined) delete process.env.KADAN_USER_NAMES; else process.env.KADAN_USER_NAMES = before; });
  const none = {sent: 0, unknownRecipient: 0, failed: 0, held: 0, offline: 0};
  const untouchable = new Proxy([], {get() { throw new Error('원장을 읽으면 안 된다'); }});
  for (const owner of ['사람', '사용자', '@user', '시험사용자']) {
    const state = notSentState(), works = [work('w1', owner, ['e1'])];
    const args = {cards: [card('e1')], works, entries: untouchable, state};
    assert.deepEqual(planNotSentNotices({...args, now: T0 + min(31)}), [], owner);
    for (const liveSessions of [null, new Set(), new Set([`kadan-${owner}`])]) for (const n of [6, 7, 600]) {
      assert.deepEqual(runNotSentNotices({...args, now: T0 + min(n), liveSessions,
        record: () => assert.fail('기록하면 안 됨'), send: () => assert.fail('보내면 안 됨')}), none, owner);
    }
    assert.deepEqual([state.seeded, state.keys.size], [false, 0], owner);
  }
  // 같은 순회의 다른 업무는 그대로 안내하고, 책임 감독을 모르는 업무도 지금처럼 기록한다.
  const l = ledger(), sent = [];
  const out = runNotSentNotices({cards: [card('e1'), card('e2'), card('e3')], entries: [], record: l.record,
    works: [work('w1', '사람', ['e1']), work('w2', '감독-A', ['e2']), work('w3', '', ['e3'])],
    now: T0 + min(31), send: (role, text) => sent.push([role, text])});
  assert.deepEqual([out.sent, out.unknownRecipient, sent.map(([role]) => role)], [1, 1, ['감독-A']]);
  assert.ok(!sent[0][1].includes('repo/e1'));
  assert.ok(!l.entries.some(e => e.executionKeys.includes('repo/e1')));
});

test('N26: 특이 발령 기록이 있는 원장도 발령을 한 번 확인한 실행은 다음 순회에 다시 조회하지 않는다', async t => {
  t.mock.timers.enable({apis: ['Date'], now: T0});
  const f = await realFixture();
  realSend(f);
  const target = f.view().cards.find(c => c.key === f.out.card.key);
  f.appendLedger({kind: 'send', role: '감독-시험', taskId: target.id, executionKey: target.key, by: '작업자-시험',
    completion: true, bytes: 1, digest: 'd', session: 'kadan-감독-시험'}, f.home);
  assert.equal(watchLedgerHandle(f.view().entries).facts.unusualDispatch, true);
  const s = sweeper(f, {state: notSentState()});
  assert.ok(s.sweep(f.view(), min(6)).opens >= 1);
  assert.deepEqual([s.sweep(f.view(), min(7)).opens, s.sent.length], [0, 0]);
});

// 2026-12-22 retire_ooo/exec-370e3101 모양: 같은 업무의 앞 실행은 끝났고 새 실행이 assigned만 된 채 11분 34초 멈췄다.
test('러너 연결: 앞 실행 done 뒤 새 실행이 배정만 되면 11분 전에 1통, 이후 순회는 조회가 늘지 않고 재시작 뒤 중복 없음', async t => {
  t.mock.timers.enable({apis: ['Date'], now: T0 - min(30)});
  const {runWatch} = await import('./helpers/watch-runner.mjs');
  const {createWatchStoreReaders} = await import('../src/watch-store-cache.mjs');
  const {createWatchMailReader} = await import('../src/watch-mail-reader.mjs');
  const f = await realFixture(), owner = '감독-시험';
  f.appendLedger({kind: 'start', role: owner, session: `kadan-${owner}`, panePid: 1, floor: 'probe'}, f.home);
  realSend(f);
  const old = f.cards.get(f.out.card.key);
  f.appendLedger({kind: 'done', role: '작업자-시험', taskId: old.id, executionKey: old.key, result: 'ok',
    by: owner}, f.home);
  f.cards.update(old.key, {status: 'done'}, {revision: old.revision, by: owner, note: '끝'});
  t.mock.timers.setTime(T0);
  const next = f.workCommand(['execute', 'repo/real'], {revision: f.works.get('repo/real').revision, phase: 'fix',
    round: '2', title: '수정', 'body-file': path.join(f.home, 'body.md'), note: '시험', assign: '작업자-시험'},
  {home: f.home, by: owner}).card;
  assert.deepEqual([f.cards.get(old.key).status, f.cards.get(next.key).status], ['done', 'assigned']);
  const messages = [], printed = [], opens = new Map(), load = os.loadavg;
  os.loadavg = () => [0, 0, 0];
  const run = async (from, to) => {
    const stores = createWatchStoreReaders(f.home), stop = new Error('끝');
    const reader = createWatchMailReader(f.home, null,
      {readCards: stores.cards.read, readWorks: stores.works.read, readRoles: () => []});
    let cycle = from, mark = watchLedgerQueryStats.opens;
    await assert.rejects(() => runWatch({
      floor: {list: () => [{session: `kadan-${owner}`, pid: 1}], read: () => 'healthy'},
      readEntries: reader.readEntries, projectEntries: reader.project,
      readCards: stores.cards.read, readWorks: stores.works.read,
      record: entry => { f.appendLedger(entry, f.home); },
      sendAlert: (to2, message) => messages.push({to: to2, message, cycle}),
      intervalMs: 60_000, stallN: 100, routes: new Map(), superRole: owner,
      now: () => T0 + cycle * 60_000, print: line => printed.push(line),
      spawn: cmd => {
        if (cmd === 'sleep') {
          opens.set(cycle, watchLedgerQueryStats.opens - mark); mark = watchLedgerQueryStats.opens;
          if (++cycle >= to) throw stop;
        }
        if (cmd === 'memory_pressure') return {status: 0, stdout: 'System-wide memory free percentage: 80%'};
        if (cmd === 'sysctl') return {status: 0, stdout: 'used = 0M'};
        return {status: 0, stdout: ''};
      },
    }), e => e === stop);
  };
  const hits = () => messages.filter(m => m.message.includes('배정만 되고 전달 안 됨'));
  try {
    await run(0, 20);
    assert.deepEqual(hits().map(m => [m.to, m.cycle]), [[owner, 6]], printed.join('\n'));
    assert.ok(hits()[0].message.includes(`${next.key} → 작업자-시험`));
    assert.ok(!hits()[0].message.includes(old.key), '끝난 앞 실행은 싣지 않는다');
    const quiet = [7, 8, 9, 11, 12, 13].map(n => opens.get(n)), before = [2, 3, 4].map(n => opens.get(n));
    assert.equal(Math.max(...quiet), Math.max(...before), `안내 뒤 순회의 조회가 안내 전보다 늘지 않는다: ${[...opens]}`);
    await run(20, 40);
    assert.equal(hits().length, 1, '재시작 뒤 중복 없음');
    assert.ok(!printed.some(l => l.includes('배정미전달 재안내 실패')), printed.join('\n'));
  } finally { os.loadavg = load; }
});
