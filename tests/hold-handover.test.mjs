// 인계받은 일시정지(hold) 카드만 맡은 후임(발견 F23): 자동 계속 재개 문구를 보내지 않고, 계속 일하면 '일시정지중작업' 경보를 낸다.
// 막는 쪽은 저장된 담당과 지금 담당을 함께 본다. 그래서 이 수정으로 전보다 재개 문구를 더 보내는 경우는 없다.
// 가짜 시계·가짜 바닥·가짜 전송 묶음만 쓴다. 실제 swap은 tests/swap-hold-watch-tmux.test.mjs가 본다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate} from 'node:timers/promises';
import {runWatch} from '../src/watch-runner.mjs';
import * as A from './fixtures/auto-continue-screens.mjs';

const epoch = Date.parse('2026-12-07T05:00:00Z');
const stamp = minute => new Date(epoch + minute * 60_000).toISOString();
const OLD = 'hh-worker', NEW = 'hh-worker-2', BOSS = 'hh-boss', TOP = 'hh-top';
const parents = new Map([[OLD, BOSS], [NEW, BOSS], [BOSS, TOP], [TOP, '@user']]);
const roles = [OLD, NEW, BOSS, TOP];
const starts = roles.map((role, i) => ({kind: 'start', role, session: `kadan-${role}`, panePid: i + 1, harness: 'claude', model: 'm',
  roleProfile: role === BOSS ? 'conductor' : role === TOP ? 'super' : 'worker', t: stamp(-30)}));
const IDLE = '작업을 마쳤습니다.\n❯ \n';
const moving = minute => `✢ Grooving… (${minute + 1}m 05s · ↓ 1.7k tokens)\n❯ \n`;
const card = (id, role, status) => ({id, key: `qa/${id}`, role, board: 'qa', status, workType: 'execution', at: stamp(-20),
  listFacts: {lastHoldEntry: status === 'hold' ? {at: stamp(-20)} : null}});
const swap = (from, to, ids, minute = -10, phase = 'transferred') => ({kind: 'handover', phase, handoverId: `${from}-${to}`, from, to, taskIds: ids, by: BOSS, t: stamp(minute)});

async function simulate({cards, ledger = [], screens, alive = roles, until = 6}) {
  let minute = 0;
  const entries = [...starts, ...ledger], sends = [], alerts = [], controller = new AbortController();
  await runWatch({signal: controller.signal, intervalMs: 60_000, stallN: 2, stallAfterMs: 300_000, idleMs: 15 * 60_000,
    parents, routes: new Map(), superRole: TOP, now: () => epoch + minute * 60_000,
    floor: {name: 'fake', list: () => starts.filter(s => alive.includes(s.role)).map(s => ({session: s.session, pid: s.panePid})),
      read: session => (screens[session.slice(6)] ?? (() => IDLE))(minute), alive: () => true},
    readEntries: () => entries, readCards: typeof cards === 'function' ? () => cards(minute) : () => cards, readWorks: () => [], readDecisions: () => [],
    sendAlert: () => {},
    autoContinueResume: {hold: () => null, send: role => { sends.push([minute, role]); }},
    holdTracker: {beginCycle() {}, endCycle() {}, isHeld: () => false, alerts: () => []},
    record: e => { entries.push({...e, t: stamp(minute)}); if (e.kind === 'alert' && e.alertKind === '일시정지중작업') alerts.push([minute, e.session.slice(6), e.recipient, Boolean(e.resolved)]); },
    spawn: () => ({status: 0, stdout: ''}), print: () => {},
    sleep: async () => { await setImmediate(); if (++minute >= until) controller.abort(); }});
  return {sends, alerts};
}
const stopped = role => ({[role]: () => A.WORKER_STOP});
const working = role => ({[role]: moving});
const only = (...absent) => roles.filter(role => !absent.includes(role));

test('F23 인계받은 hold 카드만 맡은 후임에게는 자동 계속 재개 문구를 보내지 않는다', async () => {
  const r = await simulate({cards: [card('c1', OLD, 'hold')], ledger: [swap(OLD, NEW, ['c1'])], screens: stopped(NEW), alive: only(OLD)});
  assert.deepEqual(r.sends, []);
});
test('F23 인계받은 hold 중에 후임이 계속 일하면 경보가 한 번 난다', async () => {
  const r = await simulate({cards: [card('c1', OLD, 'hold')], ledger: [swap(OLD, NEW, ['c1'])], screens: working(NEW), alive: only(OLD)});
  assert.deepEqual(r.alerts.map(([, ...rest]) => rest), [[NEW, BOSS, false]]);
});
test('F23 hold가 풀리면 후임에게 한 번 보낸다', async () => {
  const cards = minute => [card('c1', OLD, minute < 3 ? 'hold' : 'assigned')];
  const r = await simulate({cards, ledger: [swap(OLD, NEW, ['c1'])], screens: stopped(NEW), alive: only(OLD)});
  assert.deepEqual(r.sends, [[3, NEW]]);
});
test('F23 관찰 뒤 전송 직전에 걸린 hold도 후임 기준으로 막는다', async () => {
  let reads = 0;
  const cards = () => [card('c1', OLD, ++reads === 1 ? 'assigned' : 'hold')];
  const r = await simulate({cards, ledger: [swap(OLD, NEW, ['c1'])], screens: stopped(NEW), alive: only(OLD), until: 1});
  assert.ok(reads > 1, '전송 직전에 카드를 다시 읽었다'); assert.deepEqual(r.sends, []);
});
for (const phase of ['prepared', 'accepted', 'aborted']) test(`F23 확정 전 인계(${phase})에서는 선임이 일시정지 담당이다`, async () => {
  const ledger = [swap(OLD, NEW, ['c1'], -10, phase)], cards = [card('c1', OLD, 'hold')];
  const stop = await simulate({cards, ledger, screens: {...stopped(OLD), ...stopped(NEW)}});
  assert.deepEqual(stop.sends, [[0, NEW]], '선임은 막히고, 아직 카드를 받지 않은 후임은 전과 같다');
  const work = await simulate({cards, ledger, screens: {...working(OLD), ...working(NEW)}});
  assert.deepEqual(work.alerts.map(a => a[1]), [OLD]);
});

// ---- 덜 보내는 방향만: 전에 막히던 창은 그대로 막힌다 ----
test('F23 자기 hold 카드와 인계받은 진행 카드를 함께 맡은 후임은 전처럼 막힌다', async () => {
  const cards = [card('own', NEW, 'hold'), card('c1', OLD, 'assigned')];
  const r = await simulate({cards, ledger: [swap(OLD, NEW, ['c1'])], screens: stopped(NEW), alive: only(OLD)});
  assert.deepEqual(r.sends, []);
  const work = await simulate({cards, ledger: [swap(OLD, NEW, ['c1'])], screens: working(NEW), alive: only(OLD)});
  assert.deepEqual(work.alerts, [], '진행 카드가 있으니 일하는 것이 맞다');
});
test('F23 인계 뒤에도 살아 있는 선임은 전처럼 막히고, 경보는 지금 담당인 후임에게만 난다', async () => {
  const cards = [card('c1', OLD, 'hold')], ledger = [swap(OLD, NEW, ['c1'])];
  assert.deepEqual((await simulate({cards, ledger, screens: {...stopped(OLD), ...stopped(NEW)}})).sends, []);
  assert.deepEqual((await simulate({cards, ledger, screens: {...working(OLD), ...working(NEW)}})).alerts.map(a => a[1]), [NEW]);
});
test('F23 자기 진행 카드와 인계받은 hold 카드를 함께 맡은 후임에게는 전처럼 한 번 보낸다', async () => {
  const r = await simulate({cards: [card('own', NEW, 'assigned'), card('c1', OLD, 'hold')], ledger: [swap(OLD, NEW, ['c1'])], screens: stopped(NEW), alive: only(OLD)});
  assert.deepEqual(r.sends, [[0, NEW]]);
});
