import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {runWatch} from '../src/watch-runner.mjs';
import {sendWatchMessage, sendWatchMailReminder, sendWatchNudge, createWatchSenders, assertNoChoiceDialog} from '../src/commands/watch.mjs';
import {NotifyHoldTracker} from '../src/watch-notify-hold.mjs';
import {isNotificationHold} from '../src/notification-guard.mjs';
import {terminal429, RateLimitRetry} from '../src/watch-rate-limit.mjs';
import {QueueResume, queuedInputBanner, QUEUE_BANNER} from '../src/watch-queue-resume.mjs';
import {judgeScreen} from '../src/claude-refresh.mjs';
import {runNudge} from '../src/claude-nudge.mjs';
import {sendTmuxAccountKey, sendTmuxTrustKey} from '../src/floor-tmux.mjs';
import * as S from './fixtures/choice-dialog-screens.mjs';

// 선택 창으로 판정된 화면에는 감시기의 어떤 길도 글·키를 넣지 않는다는 것을 고정한다(계정 창 자동 선택의 전용 키만 예외).
const DIALOGS = {'계정 창 A': S.ACCOUNT_A, '계정 창 B': S.ACCOUNT_B, '복사 확인 창': S.copyConfirm(), '일반 선택 창': S.genericDialog()};
const NORMAL = '⏺ 결과를 기다립니다.\n\n────────\n❯ \n────────';
const fakeFloor = screen => ({name: 'fake', read: () => screen, alive: () => true, pid: () => 7});
const START = {panePid: 7, roleProfile: 'worker'};

test('감시기 전송(경보·우편 재알림·놀고 있음 알림): 받는 창이 선택 창이면 보내지 않고 보류한다', () => {
  for (const [name, screen] of Object.entries({'계정 창 A': S.ACCOUNT_A, '계정 창 B': S.ACCOUNT_B, '일반 선택 창': S.genericDialog()})) {
    const sends = [];
    const options = {selectedFloor: fakeFloor(screen), readStart: () => START, send: args => { sends.push(args); return {}; }, tracker: new NotifyHoldTracker()};
    for (const [path, call] of Object.entries({
      경보: () => sendWatchMessage('r', '경보', options),
      우편재알림: () => sendWatchMailReminder('r', 'inbox 확인', 7, options),
      넛지: () => sendWatchNudge('r', '놀고 있음', options)})) {
      assert.throws(call, error => error.code === 'KADAN_CHOICE_DIALOG' && error.delivery === 'not-sent' && isNotificationHold(error), `${name} ${path}`);
    }
    assert.deepEqual(sends, [], name);
    // 입력 보호와 같은 보류로 센다(다음 순회에 다시 시도한다).
    assert.equal(options.tracker.isHeld('r'), true, name);
  }
  // 선택 창이 아니면 지금처럼 보낸다. 화면 읽기 함수가 없는 바닥(확인할 방법 없음)도 보낸다.
  // 읽기 실패는 보내지 않는다(실패 닫힘) — tests/choice-dialog-hardening.test.mjs가 고정한다.
  for (const floor of [fakeFloor(NORMAL), fakeFloor(S.QUOTED_IN_WORKER), {name: 'fake'}]) {
    const sends = [];
    sendWatchMessage('r', '경보', {selectedFloor: floor, readStart: () => START, send: args => { sends.push(args); return {}; }});
    assert.equal(sends.length, 1);
  }
  // 한도 선택 메뉴·폴더 신뢰 창은 이 검사의 대상이 아니다(각자의 보호가 맡는다).
  for (const screen of [S.LIMIT_MENU, S.TRUST_PROMPT]) assert.doesNotThrow(() => assertNoChoiceDialog(fakeFloor(screen), 'kadan-r'));
});

test('429 재개 우편과 큐 Enter도 선택 창 화면에는 나가지 않는다(전송 쪽 검사)', () => {
  for (const [name, screen] of Object.entries(DIALOGS)) {
    const sends = [], enters = [];
    const floor = {...fakeFloor(screen), sendEnter: session => { enters.push(session); return {}; }};
    const senders = createWatchSenders(() => [{kind: 'start', role: 'r', session: 'kadan-r', panePid: 7, t: '2026-12-01T00:00:00Z'}],
      {selectedFloor: floor, send: args => { sends.push(args); return {}; }});
    assert.throws(() => senders.resume429('r', '재개', 7), {code: 'KADAN_CHOICE_DIALOG'}, name);
    assert.throws(() => senders.sendQueueEnter('r', 7), {code: 'KADAN_CHOICE_DIALOG'}, name);
    assert.deepEqual([sends, enters], [[], []], name);
    assert.equal(senders.accountCopy, null, 'tmux가 아닌 바닥은 자동 선택 키 묶음이 없다');
  }
});

test('판정 쪽에서도 막힌다: 선택 창 화면은 429 재개 대상이 아니고, 큐 배너는 안전하지 않음이고, 깨움(refresh --nudge) 대상이 아니다', () => {
  const codex429 = '■ Exceeded retry limit, last status: 429 Too Many Requests\n\n';
  for (const [name, screen] of Object.entries(DIALOGS)) {
    assert.equal(terminal429(`${codex429}${screen}`, 0), null, `${name}: 빈 입력창이 없다`);
    const banner = queuedInputBanner(`이전 출력\n\n  ${QUEUE_BANNER}\n\n${screen}`);
    assert.ok(banner?.unsafe, `${name}: ${banner?.unsafe}`);
    for (const select of ['limit', 'all']) assert.notEqual(judgeScreen(screen, select).verdict, 'target', `${name} ${select}`);
  }
});

test('깨움 명령은 계정 창 화면에 우편도 Escape도 보내지 않는다', () => {
  for (const screen of [S.ACCOUNT_A, S.ACCOUNT_B]) {
    const entries = [{kind: 'start', session: 'kadan-nudge-test', role: 'nudge-test', panePid: '101', cmd: 'claude --model claude-haiku-5-5', roleProfile: 'worker'}];
    const keys = [], sends = [];
    const floor = {name: 'tmux', list: () => [{session: 'kadan-nudge-test', alive: true}], alive: () => true, pid: () => '101', read: () => screen,
      send: (...args) => { sends.push(args); return {}; }};
    const results = runNudge({entriesOf: () => entries, floor, self: 'test-sender', pendingCards: () => [], sleep: () => {}, now: () => 0,
      pressKey: (session, key) => keys.push(key), send: args => sends.push(args)});
    assert.equal(results[0].outcome, 'skipped');
    assert.deepEqual([keys, sends], [[], []]);
  }
});

test('순회 안에서: 429 재개가 예약된 작업자 화면이 선택 창으로 바뀌면 재개를 보내지 않고 예약을 취소한다', async () => {
  const records = [], resumed = [];
  const retry = new RateLimitRetry({record: e => records.push(e), resume: (...args) => resumed.push(args)});
  const error = '■ Exceeded retry limit, last status: 429 Too Many Requests\n\n› \n';
  const seen = screen => new Map([['kadan-w', {role: 'w', alive: true, pid: 1, expectedPid: 1, startedAt: 's', screen}]]);
  const tasks = [{role: 'w', taskId: 't'}];
  retry.tick({observations: seen(error), tasks, entries: records, now: 0, fresh: () => true});
  assert.deepEqual(records.map(e => e.action), ['scheduled']);
  // 감시 순회는 선택 창이 보인 세션을 재개 판정에 넘기지 않는다(observations에서 뺀다) → 예약이 취소되고 재개는 0회다.
  retry.tick({observations: new Map(), tasks, entries: records, now: 120_000, fresh: () => true});
  assert.deepEqual(records.map(e => e.action), ['scheduled', 'cancelled']);
  assert.deepEqual(resumed, []);
});

test('순회 안에서: 선택 창이 보인 작업자에게는 재개·큐 Enter·넛지·경보가 하나도 가지 않는다(큐 배너가 같이 보여도)', async () => {
  const epoch = Date.parse('2026-12-01T04:00:00Z');
  const stamp = minute => new Date(epoch + minute * 60_000).toISOString();
  let minute = 0;
  const controller = new AbortController();
  const starts = [['qa-worker', 1], ['qa-boss', 2]].map(([role, panePid]) => ({kind: 'start', role, session: `kadan-${role}`, panePid, harness: 'claude', t: stamp(0)}));
  const entries = [...starts, {kind: 'send', role: 'qa-worker', session: 'kadan-qa-worker', taskId: 'qa-task', executionKey: 'qa/qa-task', by: 'qa-boss', t: stamp(0)}];
  const card = {id: 'qa-task', key: 'qa/qa-task', role: 'qa-worker', board: 'qa', status: 'assigned', workType: 'execution',
    activity: 'running', activityRole: 'qa-worker', activityAt: stamp(0), at: stamp(0)};
  const toWorker = [], records = [];
  const screen = `이전 출력\n\n  ${QUEUE_BANNER}\n\n${S.ACCOUNT_A}`;
  await runWatch({signal: controller.signal, intervalMs: 60_000, stallN: 2, stallAfterMs: 300_000, idleMs: 15 * 60_000,
    parents: new Map([['qa-worker', 'qa-boss'], ['qa-boss', '@user']]), routes: new Map(), superRole: 'qa-boss', now: () => epoch + minute * 60_000,
    floor: {list: () => starts.map(s => ({session: s.session, pid: s.panePid})), read: s => s === 'kadan-qa-worker' ? screen : NORMAL, alive: () => true},
    readEntries: () => entries, readCards: () => [card], readWorks: () => [],
    resume429: role => toWorker.push(['resume429', role]), sendQueueEnter: role => toWorker.push(['queue-enter', role]),
    sendAlert: role => { if (role === 'qa-worker') toWorker.push(['alert', role]); }, sendNudge: role => { if (role === 'qa-worker') toWorker.push(['nudge', role]); },
    record: e => { records.push(e); entries.push({...e, t: stamp(minute)}); }, spawn: () => ({status: 0, stdout: ''}), print: () => {},
    sleep: async () => { if (++minute >= 8) controller.abort(); }});
  assert.deepEqual(toWorker, []);
  assert.deepEqual(records.filter(e => e.kind === 'queue-resume'), []);
  // 같은 화면을 두고 입력큐·큐대기 경보를 겹쳐 올리지 않는다: 그 역할의 경보는 선택 창 하나다.
  assert.deepEqual([...new Set(records.filter(e => e.kind === 'alert' && e.session === 'kadan-qa-worker').map(e => e.alertKind))], ['선택창']);
});

test('전용 키: 계정 창 키는 Up·Down·Enter만, 신뢰 창 키는 Down·Enter만 받는다', () => {
  const calls = [];
  const run = args => { calls.push(args.join(' ')); return args[0] !== 'display-message' ? '' : args.at(-1) === '#{pane_in_mode}' ? '0' : '7|0'; };
  const beforeKey = () => {};
  for (const key of ['Up', 'Down', 'Enter']) assert.deepEqual(sendTmuxAccountKey('kadan-r', key, {expectedPid: 7, run, beforeKey}), {keyDelivery: 'sent'});
  assert.ok(calls.includes('send-keys -t =kadan-r: Up'));
  for (const key of ['Escape', 'y', '1', 'Tab']) assert.throws(() => sendTmuxAccountKey('kadan-r', key, {expectedPid: 7, run, beforeKey}), /계정 창 키는 카단 세션 이름과 Up·Down·Enter만 허용한다/u);
  assert.throws(() => sendTmuxAccountKey('other', 'Enter', {expectedPid: 7, run, beforeKey}), /계정 창 키는/u);
  assert.throws(() => sendTmuxAccountKey('kadan-r', 'Enter', {run, beforeKey}), /기록된 pane PID가 필요하다/u);
  assert.throws(() => sendTmuxAccountKey('kadan-r', 'Enter', {expectedPid: 8, run, beforeKey}), /pane PID 불일치 또는 죽은 화면/u);
  assert.throws(() => sendTmuxTrustKey('kadan-r', 'Up', {expectedPid: 7, run}), /신뢰 창 키는 카단 세션 이름과 Down·Enter만 허용한다/u);
});
