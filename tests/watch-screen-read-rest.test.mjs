import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {setImmediate} from 'node:timers/promises';
import {runWatch} from '../src/watch-runner.mjs';
import {assessRoles, assessQueuedInput} from '../src/watch.mjs';
import {assessMissingStartReports} from '../src/watch-start-report.mjs';
import {absorbDeliveredScreens, changeDigest, collectRoles} from '../src/watch-roles.mjs';
import * as actors from '../src/actors.mjs';

// 화면을 한 번 못 읽은 순회(tmux capturePane의 null)에 흔들리던 나머지 경보와 감독 판별(KDN-TODO-1056~1059, 2026-12-28).
// 바닥·시계·전송기는 모두 가짜다. 실제 tmux·알림은 쓰지 않는다.
const WORKER = 'qa-worker', BOSS = 'qa-boss', SESSION = `kadan-${WORKER}`, BOSS_SESSION = `kadan-${BOSS}`;
const KEY = 'qa/qa-task', MINUTE = 60_000;
const epoch = Date.parse('2026-12-20T00:00:00Z');
const stamp = cycle => new Date(epoch + cycle * MINUTE).toISOString();
const samples = new URL('./fixtures/security-filter-screens.json', import.meta.url);
const FILTER = JSON.parse(fs.readFileSync(samples, 'utf8'))['A-test-output-then-notice'];
const DONE = '• 끝\n\nKADAN:DONE qa-task ok\n';
const QUEUED = '작업 출력\n\n❭ Press Enter to send queued messages now\n';

// screen(role, cycle, nth): 그 순회에 nth번째(1부터)로 읽은 화면. null이면 못 읽음이다. tick(cycle, entries, cards): 순회 전에 자료를 바꾼다.
// sentAt: 발령 시각(순회 번호). worker: 작업자 역할 이름.
async function simulate({cycles, screen, tick = () => {}, cards, sentAt = 0, worker = WORKER, options = {}}) {
  let cycle = 0;
  const reads = new Map(), rows = [], controller = new AbortController();
  const roles = [[worker, 1], [BOSS, 2]];
  const list = cards ?? [{id: 'qa-task', key: KEY, role: worker, board: 'qa', status: 'assigned', workType: 'execution',
    activity: 'running', activityRole: worker, activityAt: stamp(0), at: stamp(0), by: worker}];
  const entries = [...roles.map(([role, panePid]) => ({
    kind: 'start', role, session: `kadan-${role}`, panePid, harness: 'codex', model: 'm', t: stamp(0)})),
    ...list.map(card => ({
    kind: 'send', role: card.role, session: `kadan-${card.role}`,
    taskId: card.id, executionKey: card.key, by: BOSS, t: stamp(sentAt)}))];
  tick(0, entries, list);
  await runWatch({signal: controller.signal, intervalMs: MINUTE, stallN: 1_000,
    stallAfterMs: 1_000 * MINUTE, idleStopAfterMs: 1_000 * MINUTE,
    idleMs: 1_000 * MINUTE, parents: new Map([[worker, BOSS], [BOSS, '@user']]), routes: new Map(), superRole: null,
    now: () => epoch + cycle * MINUTE,
    floor: {list: () => roles.map(([role, pid]) => ({session: `kadan-${role}`, pid})), alive: () => true,
      read: session => {
        const nth = (reads.get(session) ?? 0) + 1;
        reads.set(session, nth);
        return screen(session.slice(6), cycle, nth);
      }},
    readEntries: () => entries, readCards: () => list, readWorks: () => [], readDecisions: () => [],
    sendAlert: () => {}, sendNudge: () => {}, print: () => {}, spawn: () => ({status: 0, stdout: ''}),
    record: e => { entries.push({...e, t: stamp(cycle)}); rows.push({...e, cycle}); },
    sleep: async () => {
      await setImmediate();
      reads.clear();
      if (++cycle >= cycles) controller.abort(); else tick(cycle, entries, list);
    },
    ...options});
  const alerts = rows.filter(e => e.kind === 'alert');
  const of = (kind, resolved) => alerts
    .filter(e => e.alertKind === kind && Boolean(e.resolved) === resolved).map(e => e.cycle);
  return {alerts, span: kind => [of(kind, false), of(kind, true)]};
}
// 작업자만 그 순회들에 못 읽고, changeAt부터는 다른 화면이다.
const worker = (text, {fail = [], changeAt = Infinity} = {}) => (role, cycle) =>
  role !== WORKER ? '감독 화면' : fail.includes(cycle) ? null : cycle >= changeAt ? '새 화면' : text;

test('1056 보안필터: 열린 경보는 한 번 못 읽어도 닫혔다 다시 울리지 않고, 화면이 바뀌면 해소된다', async () => {
  const run = await simulate({cycles: 9, screen: worker(FILTER, {fail: [3], changeAt: 6})});
  assert.deepEqual(run.span('보안필터'), [[0], [6]]);
  const moved = await simulate({cycles: 6, screen: worker(FILTER, {fail: [3], changeAt: 3})});
  assert.deepEqual(moved.span('보안필터'), [[0], [4]], '못 읽은 사이 바뀐 화면은 다음에 읽힐 때 닫는다');
});

test('1056 완료후보: 화면 표시로 연 경보는 한 번 못 읽어도 닫혔다 다시 울리지 않고, 화면이 바뀌면 해소된다', async () => {
  const run = await simulate({cycles: 12, screen: worker(DONE, {fail: [4], changeAt: 8}),
    options: {completionGraceMs: 2 * MINUTE}});
  assert.deepEqual(run.span('완료후보'), [[2], [8]]);
});

test('1056 완료후보: 못 읽은 순회에는 새로 열지 않고 다음에 읽힌 순회에 연다', async () => {
  const run = await simulate({cycles: 7, screen: worker(DONE, {fail: [2]}), options: {completionGraceMs: 2 * MINUTE}});
  assert.deepEqual(run.span('완료후보'), [[3], []]);
});

test('1056 완료후보: 못 읽은 순회라도 완료 확정·재발령이면 닫고 옛 마커로 다시 열지 않는다', async () => {
  const at = (when, more) => (cycle, entries) => {
    if (cycle === when) entries.push({role: WORKER, taskId: 'qa-task', executionKey: KEY, t: stamp(cycle), ...more});
  };
  const run = tick => simulate({cycles: 12, tick, screen: worker(DONE, {fail: [4, 5]}),
    options: {completionGraceMs: 2 * MINUTE}});
  // 완료가 확정된 실행은 감시 범위에서 빠져 닫힘 종류가 '감시제외'일 수 있어 경보 id로 본다.
  const rows = r => r.alerts.filter(a => a.id.startsWith('complete-candidate:'))
    .map(a => [a.cycle, Boolean(a.resolved)]);
  assert.deepEqual(rows(await run(at(4, {kind: 'done', result: 'ok'}))), [[2, false], [4, true]]);
  const again = {kind: 'send', session: SESSION, by: BOSS, baselineMarkers: [{taskId: 'qa-task', result: 'ok'}]};
  assert.deepEqual(rows(await run(at(4, again))), [[2, false], [4, true]]);
});

test('1056 완료후보: 답 대기로 가려져 열린 적 없는 경보는 답이 닫힌 순회에 화면을 못 읽어도 새로 열지 않는다', async () => {
  // 결과를 등록하고 확정을 기다리는 실행이다. 순회 0~3에는 사용자 결정이 열려 있어 유예(2분)가 지나도 경보를 가린다.
  const settled = () => [{id: 'qa-task', key: KEY, role: WORKER, board: 'qa', status: 'assigned',
    workType: 'execution', activity: 'waiting', activityRole: WORKER, activityAt: stamp(0), at: stamp(0), by: WORKER,
    result: {by: WORKER, at: stamp(0), outcome: 'implemented'}}];
  const run = async more => {
    let now = 0;
    const result = await simulate({cycles: 8, cards: settled(), screen: worker(DONE, more),
      tick: cycle => { now = cycle; }, options: {completionGraceMs: 2 * MINUTE, readDecisions: () => (now > 3 ? []
        : [{id: 'd1', status: 'open', card: KEY, work: '', requestedBy: BOSS, question: '?', at: stamp(0)}])}});
    return result.span('완료후보');
  };
  const seen = {읽힘: await run({}), 못읽음: await run({fail: [4]}), 못읽고바뀜: await run({fail: [4], changeAt: 5})};
  // 읽히면 답이 닫힌 순회에, 못 읽으면 다음에 읽힌 순회에 연다. 그 사이 화면이 바뀌었으면 열지 않고 버린다.
  assert.deepEqual(seen, {읽힘: [[4], []], 못읽음: [[5], []], 못읽고바뀜: [[], []]});
});

test('1056 큐대기: 열린 경보는 한 번 못 읽어도 닫혔다 다시 울리지 않고, 큐가 비면 해소된다', async () => {
  const run = await simulate({cycles: 12, screen: worker(QUEUED, {fail: [4], changeAt: 8}),
    options: {queuedAfterMs: 2 * MINUTE}});
  assert.deepEqual(run.span('큐대기'), [[2], [8]]);
});

test('1056 큐대기: 열리기 전에 한 번 못 읽으면 그 순회만 빼고 이어 세고, 못 읽은 순회에 열지 않는다', async () => {
  const run = await simulate({cycles: 8, screen: worker(QUEUED, {fail: [2]}), options: {queuedAfterMs: 2 * MINUTE}});
  assert.deepEqual(run.span('큐대기'), [[3], []]);
});

test('1056 큐대기: 감독 화면을 한 번 못 읽어도(빈 글자로 둔 화면) 닫지 않는다', async () => {
  const run = await simulate({cycles: 9, options: {queuedAfterMs: 2 * MINUTE},
    screen: (role, cycle) => (role !== BOSS ? '작업' : cycle === 4 ? null : cycle >= 7 ? '새 화면' : QUEUED)});
  assert.deepEqual(run.span('큐대기'), [[2], [7]]);
});

const unreported = () => [{id: 'qa-task', key: KEY, role: WORKER, board: 'qa', status: 'assigned',
  workType: 'execution', at: stamp(0), by: BOSS}];
test('1056 시작보고누락: 열린 경보는 한 번 못 읽어도 닫히지 않고, 착수 보고가 오면 해소된다', async () => {
  const report = (cycle, entries, cards) => {
    if (cycle === 8) Object.assign(cards[0], {activity: 'running', activityRole: WORKER, activityAt: stamp(8)});
  };
  const run = await simulate({cycles: 11, cards: unreported(), tick: report, screen: worker('같은 화면', {fail: [5]}),
    options: {startReportGraceMs: 3 * MINUTE}});
  assert.deepEqual(run.span('시작보고누락'), [[3], [8]]);
});

test('1056 시작보고누락: 못 읽은 순회에는 새로 열지 않는다', async () => {
  const run = await simulate({cycles: 7, cards: unreported(), screen: worker('같은 화면', {fail: [3]}),
    options: {startReportGraceMs: 3 * MINUTE}});
  assert.deepEqual(run.span('시작보고누락'), [[4], []]);
});

// 작업자도 감독도 화면이 그대로라, 맡긴 실행이 감독 본인 차례로 남는다. 감독 화면만 못 읽는다.
const boss = fail => (role, cycle) => (role === BOSS && fail.includes(cycle) ? null : `${role} 화면`);
const idle = (cycles, fail, more = {}) =>
  simulate({cycles, screen: boss(fail), options: {idleMs: 4 * MINUTE}, ...more});

test('1057 놀고 있음: 감독 화면을 두 순회까지 못 읽어도 0부터 다시 세지 않고, 모름도 알리지 않는다', async () => {
  const before = await idle(7, [2]);
  assert.deepEqual([before.span('놀고 있음'), before.span('모름')], [[[5], []], [[], []]], '못 읽은 순회 하나만큼만 늦다');
  const open = await idle(8, [5, 6]);
  assert.deepEqual([open.span('놀고 있음'), open.span('모름')], [[[4], []], [[], []]], '열린 경보가 닫혔다 다시 울리지 않는다');
});

test('1057 놀고 있음: 세 번째 순회까지 못 읽으면 지금처럼 모름으로 바뀐다', async () => {
  const run = await idle(9, [5, 6, 7]);
  assert.deepEqual(run.span('모름'), [[7], [8]]);
  // 모름이 놀고 있음을 대신하는 것은 기존 규칙이다. 화면이 돌아오면 이어 센 시간으로 다시 연다.
  assert.deepEqual(run.span('놀고 있음'), [[4, 8], [7]]);
});

test('1057 놀고 있음: 못 읽은 순회에는 1단도 2단도 새로 열지 않고, 열린 1단을 닫지 않는다', async () => {
  // 발령이 화면이 멈춘 뒤라, 화면은 이미 오래 멈췄고 할 일의 나이가 못 읽은 순회에 기준을 넘는다.
  const run = fail => idle(14, fail, {sentAt: 3});
  const ids = r => r.alerts.filter(a => a.alertKind === '놀고 있음').map(a => [a.id, a.cycle, Boolean(a.resolved)]);
  const base = `idle:hierarchy:${BOSS}`;
  assert.deepEqual(ids(await run([])), [[base, 7, false], [`${base}:상위`, 11, false], [base, 11, true]]);
  assert.deepEqual(ids(await run([7, 11])), [[base, 8, false], [`${base}:상위`, 12, false], [base, 12, true]]);
});

test('1057 놀고 있음: 다시 읽힌 감독 화면이 다르면 0부터 다시 센다', async () => {
  const run = await simulate({cycles: 8, options: {idleMs: 4 * MINUTE},
    screen: (role, cycle) => (role !== BOSS ? '작업' : cycle === 5 ? null : cycle > 5 ? '새 감독 화면' : '감독 화면')});
  assert.deepEqual(run.span('놀고 있음'), [[4], [6]]);
});

test('1058: 감시기는 알림 직후 재읽기도 관계표로 감독을 가린다 — 이름만 감독인 작업자의 실패를 묻지 않는다', async () => {
  // 작업자에게 읽지 않은 질문 우편의 재알림이 들어간 순회의 재읽기만 실패한다. 재읽기 실패는 다음 순회에 해소 줄로 남는다.
  const outcome = async (worker, screenOf) => {
    const id = `screen-read:kadan-${worker}`;
    const unread = {kind: 'send', mailId: 'q1', role: worker, by: BOSS, expectReply: true, t: stamp(-10)};
    let failed = 0;
    const run = await simulate({cycles: 3, worker, tick: (cycle, entries) => { if (cycle === 0) entries.push(unread); },
      options: {sendMailReminder: () => {}},
      screen: (role, cycle, nth) => {
        if (role !== screenOf(worker) || cycle !== 0 || nth === 1) return `${role} 화면`;
        failed++;
        return null;
      }});
    return [failed > 0, run.alerts.filter(a => a.id === id).length];
  };
  assert.deepEqual(await outcome('qa-점검-감독', worker => worker), [true, 1]);
  assert.deepEqual(await outcome(WORKER, worker => worker), [true, 1]);
});

test('1058: 재읽기 실패의 감독 판별은 관계표 목록이 있으면 목록으로, 없으면 이름으로 한다', () => {
  const absorb = (role, supervisors) => absorbDeliveredScreens({read: () => null},
    new Map([[`kadan-${role}`, {role, alive: true, digest: 'd'}]]), new Set([role]), supervisors).screenAlerts.length;
  assert.equal(absorb(BOSS, new Set([BOSS_SESSION])), 0);
  assert.equal(absorb(WORKER, new Set([BOSS_SESSION])), 1);
  assert.equal(absorb('qa-점검-감독', new Set([BOSS_SESSION])), 1, '목록이 있으면 이름은 보지 않는다');
  assert.deepEqual([absorb(BOSS), absorb('qa-감독-2')], [1, 0]);
});

test('1059: 감독 이름 규칙은 actors.mjs의 한 상수다', () => {
  assert.ok(actors.CONDUCTOR_NAME instanceof RegExp);
  assert.doesNotMatch(fs.readFileSync(new URL('../src/watch-roles.mjs', import.meta.url), 'utf8'), /감독\(\?:/u);
  for (const role of ['감독', 'qa-감독', 'qa-감독-2', 'qa-슈퍼감독-2', 'qa-감독보조', 'qa감독', BOSS]) {
    const session = `kadan-${role}`;
    const floor = {list: () => [{session, pid: 1}], read: () => null};
    const roles = collectRoles(floor, [{kind: 'start', role, session, panePid: 1, t: stamp(0)}]);
    assert.equal(roles.screenAlerts.length === 0, actors.isConductorActor(role), role);
  }
});

// --- 판정 함수 단독: 못 읽은 순회의 미열림·PID 교체 ---
const look = (screen, more = {}) => new Map([[SESSION, {
  role: WORKER, alive: true, pid: 1, expectedPid: 1, harness: 'codex', screen,
  digest: screen == null ? null : changeDigest(screen),
  screenError: screen == null ? '빈 응답' : null, doneMarker: null, ...more}]]);

test('1056 보안필터: 열린 경보만 잇고, PID가 바뀌면 닫는다', () => {
  const step = (states, seen, open) => assessRoles(states, seen, MINUTE, MINUTE, 3, false, open);
  const first = step(new Map(), look(FILTER), new Set());
  const id = first.alerts[0].id;
  assert.deepEqual(step(first.states, look(null), new Set([id])).alerts, first.alerts);
  assert.deepEqual(step(first.states, look(null), new Set()).alerts, [], '열려 있지 않으면 새로 열지 않는다');
  assert.deepEqual(step(first.states, look(null, {pid: 2, expectedPid: 2}), new Set([id])).alerts, []);
  const twice = step(step(first.states, look(null), new Set([id])).states, look(null), new Set([id]));
  assert.deepEqual(twice.alerts, first.alerts, '연속으로 못 읽어도 잇는다');
});

test('1057: 빈 화면이던 감독의 PID가 바뀐 순회에 화면을 못 읽으면 0부터 센다', () => {
  const step = (states, more) => assessRoles(states, look('', more), MINUTE, MINUTE, 3, false, new Set());
  const blank = step(step(new Map(), {}).states, {});
  assert.equal(blank.states.get(SESSION).unchangedMs, MINUTE);
  const missed = {screenMissed: true};
  assert.equal(step(blank.states, {...missed, pid: 2, expectedPid: 2}).states.get(SESSION).unchangedMs, 0);
  const same = step(blank.states, missed);
  assert.equal(same.states.get(SESSION).unchangedMs, MINUTE, '같은 PID면 그대로 둔다');
  assert.equal(same.states.get(SESSION).digest, changeDigest(''), '감독 점검 유예가 보는 지문은 비우지 않는다');
});

test('1056 큐대기: PID 칸이 없는 관찰도 못 읽은 순회에 상태를 잇는다', () => {
  const step = (states, screen, open) => assessQueuedInput(
    states, new Map([[SESSION, {role: WORKER, alive: true, screen}]]), MINUTE, MINUTE, MINUTE, undefined, false, open);
  const opened = step(step(new Map(), QUEUED, new Set()).states, QUEUED, new Set());
  assert.equal(opened.alerts.length, 1);
  const blind = step(opened.states, null, new Set([opened.alerts[0].id]));
  assert.deepEqual([blind.alerts, blind.states.get(SESSION).queuedMs], [opened.alerts, MINUTE]);
});

test('1056 큐대기: 열린 경보만 잇고, PID가 바뀌거나 세션이 사라지면 0부터 센다', () => {
  const step = (states, seen, open) => assessQueuedInput(states, seen, MINUTE, MINUTE, MINUTE, undefined, false, open);
  const id = `queued:${SESSION}`;
  const opened = step(step(new Map(), look(QUEUED), new Set()).states, look(QUEUED), new Set());
  assert.deepEqual(opened.alerts.map(a => a.id), [id]);
  const blind = step(opened.states, look(null), new Set([id]));
  assert.deepEqual(blind.alerts, opened.alerts);
  assert.deepEqual(step(opened.states, look(null), new Set()).alerts, []);
  assert.equal(step(blind.states, look(QUEUED), new Set([id])).alerts[0].queuedMs, 2 * MINUTE);
  for (const gone of [{pid: 2, expectedPid: 2}, {alive: false, pid: null}]) {
    assert.deepEqual(step(opened.states, look(null, gone), new Set([id])).alerts, []);
  }
  const replaced = step(blind.states, look(QUEUED, {pid: 2, expectedPid: 2}), new Set([id]));
  assert.deepEqual(replaced.alerts, [], '못 읽은 사이 PID가 바뀌면 0부터 센다');
});

test('1056 시작보고누락: 못 읽은 화면은 열린 경보만 잇고, 죽음·PID 교체는 잇지 않는다', () => {
  const [card] = unreported();
  const sent = {kind: 'send', role: WORKER, session: SESSION, taskId: 'qa-task', executionKey: KEY,
    by: BOSS, t: stamp(0)};
  const check = (seen, active) => assessMissingStartReports([card], [sent], seen, epoch + 10 * MINUTE, 3 * MINUTE,
    {states: new Map([[SESSION, {unchangedMs: 10 * MINUTE}]]), active}).map(a => a.id);
  const [id] = check(look('같은 화면'), new Set());
  assert.deepEqual(check(look(null), new Set([id])), [id]);
  assert.deepEqual(check(look(null), new Set()), []);
  for (const gone of [{alive: false}, {pid: 2}]) assert.deepEqual(check(look(null, gone), new Set([id])), []);
});
