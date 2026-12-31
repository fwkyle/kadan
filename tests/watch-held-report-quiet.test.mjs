import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {WatchReports} from '../src/watch-report.mjs';
import {createWatchSenders} from '../src/commands/watch.mjs';
import {makeHerdrFloor} from '../src/floor-herdr.mjs';
import {notificationHold, sendTmux} from '../src/floor-tmux.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {createWatchLedgerHandle} from '../src/watch-ledger-handle.mjs';
import {NotifyHoldTracker, NOTIFY_FORCE_AT, NOTIFY_WARN_AT} from '../src/watch-notify-hold.mjs';
import {formatAlertBody} from '../src/watch-alert-body.mjs';
import {dedupAlerts} from '../src/watch.mjs';
import * as S from './fixtures/choice-dialog-screens.mjs';
import * as Q from './fixtures/question-dialog-screens.mjs';

// 보류된 감시AI 보고를 순회마다 다시 시도하면서 같은 사유로 또 밀릴 때 원장에 3줄씩 쌓이던 문제(4번)의 재현 시험.
// 보내기 묶음은 운영과 같은 createWatchSenders이고, 창 붙여넣기만 가짜다.
// 작업자 w의 감독 b를 점검한 보고가 상위 boss에게 밀려 있다.
const parents = new Map([['w', 'b'], ['b', 'boss'], ['boss', 'top'], ['top', '@user'],
  ['w2', 'b2'], ['b2', 'boss']]);
const ROLES = ['w', 'b', 'boss', 'top', 'w2', 'b2'];
const DONE = '⏺ 끝\n\n❯ \n';

function fixture({makeFloor = null} = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-held-quiet-'));
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  ROLES.forEach((role, i) => appendLedger({kind: 'start', role, session: `kadan-${role}`, panePid: i + 1}, home));
  appendLedger({kind: 'send', role: 'w', by: 'b', taskId: 'c', executionKey: 'r/c'}, home);
  const card = {id: 'c', key: 'r/c', role: 'w', status: 'assigned', workType: 'execution'};
  const cards = [card];
  const f = {home, card, cards, hold: 'KADAN_HUMAN_ACTIVE', dialogs: [], pasted: [], lists: 0, probes: [],
    tracker: new NotifyHoldTracker(), rows: () => readLedger(home)};
  const floor = {
    list: () => (f.lists++, ROLES).map((role, i) => ({session: `kadan-${role}`, pid: i + 1, alive: true})),
    read: session => (f.dialogs.includes(session.slice(6)) ? S.accountDialog() : DONE), alive: () => true,
    notificationHold: (session, guard) => (f.hold && !guard.force ? {code: f.hold, message: '미룸'} : null),
  };
  const real = makeFloor?.(f);
  if (real) Object.assign(floor, {name: real.name, notificationHold: real.notificationHold});
  const paste = real ? ({session, role, message, notificationGuard}) => {
    const receipt = real.send(session, message, {notificationGuard});
    f.pasted.push({role, message});
    return receipt;
  } : ({role, message, notificationGuard}) => {
    if (f.hold && !notificationGuard?.force) throw Object.assign(new Error('미룸'), {code: f.hold, delivery: 'not-sent'});
    if (f.fail) throw f.fail;
    f.pasted.push({role, message});
    return {};
  };
  f.start = () => {
    const senders = createWatchSenders(f.rows, {selectedFloor: floor, tracker: f.tracker, send: paste,
      readTrust: () => f.trustScreen ?? DONE});
    f.reports = new WatchReports({home, floor, readCards: () => cards, readWorks: () => [],
      send: senders.sendAlert,
      alertHold: role => { f.probes.push(role);return senders.alertHold(role); }});
  };
  f.start();
  f.submit = (verdict, reason, role = 'b') =>
    f.reports.submit(f.reports.request({source: 'supervisor-health', role, parents}).requestId, verdict, reason);
  // 감시 순회 한 번: 재시도하고 이번 순회에 원장에 늘어난 줄을 돌려준다.
  f.cycle = options => {
    const before = f.rows().length;
    f.tracker.beginCycle();
    f.reports.retryHeld(f.rows(), parents, options);
    f.tracker.endCycle(Date.now());
    return f.rows().slice(before);
  };
  f.delivery = report => f.reports.receipt(report.requestId).delivery;
  return f;
}

test('같은 사유로 계속 밀리는 동안 원장은 늘지 않고 횟수는 메모리에만 센다. 풀리면 한 번 전달한다', () => {
  const f = fixture(), report = f.submit('정체', '보류될 보고');
  assert.equal(f.delivery(report).held, true);
  // 강제 차례(5번 연속) 전까지: 순회마다 0줄.
  for (let n = 0; n < NOTIFY_FORCE_AT; n++) assert.deepEqual(f.cycle(), [], `순회 ${n + 1}`);
  assert.equal(f.reports.heldRetries.get(report.requestId).count, NOTIFY_FORCE_AT);
  assert.equal(f.delivery(report).held, true, '원장에는 여전히 보류로 남아 재시작해도 이어진다');
  f.tracker = new NotifyHoldTracker();f.start();
  assert.deepEqual(f.cycle(), [], '재시작 뒤에도 같다');
  f.hold = null;
  const sent = f.cycle().filter(e => e.kind === 'watch-ai-delivery');
  assert.deepEqual(sent.map(e => [e.delivery, Boolean(e.held)]), [['unknown', false], ['sent', false]], '전송 전 예약 → 전달');
  assert.deepEqual(f.pasted.map(p => p.role), ['boss']);
  assert.equal(f.reports.heldRetries.size, 0);
  assert.deepEqual(f.cycle(), []);
  assert.equal(f.pasted.length, 1);
});

test('조용한 재시도도 밀림 횟수에 들어가 3번이면 알림밀림, 5번 뒤에는 강제로 전달한다', () => {
  const f = fixture(), report = f.submit('정체', '보류될 보고');
  f.tracker = new NotifyHoldTracker();f.start();
  for (let n = 1; n <= NOTIFY_FORCE_AT; n++) {
    assert.deepEqual(f.cycle(), []);
    assert.equal(f.tracker.alerts().length, n >= NOTIFY_WARN_AT ? 1 : 0, `순회 ${n}`);
  }
  f.cycle();
  assert.deepEqual(f.pasted.map(p => p.role), ['boss']);
  assert.equal(f.delivery(report).delivery, 'sent');
});

test('밀린 사유가 바뀐 순회에만 기록하고, 새 사유가 이어지면 다시 조용하다', () => {
  const f = fixture(), report = f.submit('정체', '보류될 보고');
  assert.deepEqual(f.cycle(), []);
  f.hold = 'KADAN_PANE_IN_MODE';
  const changed = f.cycle().filter(e => e.kind === 'watch-ai-delivery');
  assert.deepEqual(changed.map(e => Boolean(e.held)), [false, true]);
  assert.deepEqual(f.cycle(), []);
  assert.deepEqual(f.cycle(), []);
  assert.equal(f.delivery(report).held, true);
  assert.deepEqual(f.pasted, []);
});

test('밀려 있는 동안에도 취소·한도 억제는 그대로 한 번 기록한다', () => {
  const cancel = fixture(), old = cancel.submit('정체', '끝난 일');
  assert.deepEqual(cancel.cycle(), []);
  cancel.card.status = 'done';
  assert.deepEqual(cancel.cycle().map(e => [e.kind, e.delivery]), [['watch-ai-delivery', 'cancelled']]);
  assert.deepEqual(cancel.cycle(), []);
  assert.equal(cancel.reports.heldRetries.has(old.requestId), false);
  const limited = fixture(), report = limited.submit('응답장애', '한도 전 보고');
  assert.deepEqual(limited.cycle(), []);
  const suppressedSupervisorSessions = new Set(['kadan-b']);
  assert.deepEqual(limited.cycle({suppressedSupervisorSessions}).map(e => e.kind),
    ['watch-ai-delivery', 'watch-ai-retired', 'alert']);
  assert.deepEqual(limited.cycle({suppressedSupervisorSessions}), []);
  assert.equal(limited.delivery(report).delivery, 'cancelled');
});

test('직속이 선택 창에 멈추면 밀린 보고는 다음 상위로 넘어가고, 갈 곳이 모두 밀리면 조용히 기다린다', () => {
  const f = fixture();
  f.submit('정체', '보류될 보고');
  f.dialogs = ['boss'];
  // 다음 상위도 입력 보호 중: 받을 사람이 바뀐 순회에만 기록하고 그 뒤로는 조용하다.
  f.cycle();
  assert.deepEqual(f.cycle(), []);
  assert.deepEqual(f.pasted, []);
  f.hold = null;
  f.cycle();
  assert.deepEqual(f.pasted.map(p => p.role), ['top'], '선택 창에 멈춘 감독은 건너뛴다');
});

test('미리 확인은 통과했지만 전달 결과가 불명확하면 다시 보내지 않는다', () => {
  const f = fixture(), report = f.submit('정체', '보류될 보고');
  assert.deepEqual(f.cycle(), []);
  f.hold = null;f.fail = Object.assign(new Error('불명확'), {delivery: 'unknown'});
  f.cycle();
  assert.equal(f.delivery(report).delivery, 'unknown');
  f.fail = null;
  assert.deepEqual(f.cycle(), []);
  assert.deepEqual(f.pasted, []);
});

// 이 두 창은 바닥이 붙여넣기 직전에만 거절한다(floor-tmux checkTrustPrompt). 사람이 답할 때까지 오래 이어진다.
for (const [code, screen] of [['KADAN_TRUST_PROMPT', S.TRUST_PROMPT], ['KADAN_QUESTION_DIALOG', Q.MULTI_CHOICE]]) {
  test(`폴더 신뢰 창·선택 질문 창에 멈춘 수신자도 원장에 쌓이지 않고, 강제 차례에도 그대로 기다린다: ${code}`, () => {
    const f = fixture();
    f.hold = null;f.trustScreen = screen;
    f.fail = Object.assign(new Error('전송 보류'), {code, delivery: 'not-sent'});
    const report = f.submit('정체', '보류될 보고');
    assert.equal(f.delivery(report).held, true);
    for (let n = 1; n <= NOTIFY_FORCE_AT + 2; n++) assert.deepEqual(f.cycle(), [], `순회 ${n}`);
    assert.equal(f.tracker.alerts().length, 1, '알림밀림은 그대로 난다');
    f.trustScreen = null;f.fail = null;
    f.cycle();
    assert.deepEqual(f.pasted.map(p => p.role), ['boss']);
  });
}

test('사유가 바뀔 때마다 한 번씩 기록한다: 사람 입력 → 복사 모드 → 사람 입력', () => {
  const f = fixture();
  f.submit('정체', '보류될 보고');
  const added = ['KADAN_HUMAN_ACTIVE', 'KADAN_PANE_IN_MODE', 'KADAN_HUMAN_ACTIVE', 'KADAN_HUMAN_ACTIVE'].map(code => {
    f.hold = code;
    return f.cycle().length;
  });
  assert.deepEqual(added, [0, 3, 3, 0]);
});

// 실제 tmux 바닥의 확인·전송 함수에 가짜 tmux 응답만 준다. mode: pane_in_mode 응답, typed: 마지막 사람 입력이 몇 초 전인가.
const tmuxFloor = f => {
  const run = args => {
    if (args[0] === 'capture-pane') return DONE;
    if (args.includes('cancel')) {
      f.cancels++;
      if (f.cancelFails) throw new Error('not in a mode');
      f.mode = '0';return '';
    }
    if (args.at(-1) === '#{pane_in_mode}') {
      if (f.modeFailsOnce) { f.modeFailsOnce = false;return ''; }
      return f.mode;
    }
    if (args.at(-1) === '#{pane_pid}|#{pane_dead}') return f.panes ?? '3|0';
    if (args.includes('paste-buffer')) f.pastes++;
    if (args[0] === 'list-clients') return `1 ${Math.floor(Date.now() / 1000) - f.typed}`;
    return '';
  };
  Object.assign(f, {mode: '0', typed: 3600, cancels: 0, pastes: 0});
  return {name: 'tmux', notificationHold: (session, guard) => notificationHold(session, guard, {run}),
    send: (session, text, {notificationGuard}) =>
      sendTmux(session, text, {run, spawn: () => ({}), expectedPid: 3, notificationGuard})};
};
// 실제 herdr 바닥에 가짜 RPC 응답만 준다. status: AI 상태, scroll: 기록 보기 위치.
const herdrFloor = f => {
  const env = {KADAN_HOME: f.home, KADAN_HERDR_SOCKET: path.join(f.home, 'fake.sock')};
  const start = {kind: 'start', role: 'boss', session: 'kadan-boss', panePid: 3, harness: 'codex', model: 'm',
    floor: 'herdr', herdrSocket: env.KADAN_HERDR_SOCKET, herdrTerminalId: 'term', herdrWorkspaceId: 'ws'};
  Object.assign(f, {status: 'idle', scroll: 0});
  const answers = {
    'session.snapshot': () => ({snapshot: {panes: [{pane_id: 'p', workspace_id: 'ws', terminal_id: 'term',
      scroll: {offset_from_bottom: f.scroll}}]}}),
    'pane.process_info': () => ({process_info: {shell_pid: 3,
      foreground_processes: [{pid: 3, argv: ['codex', '--model', 'm']}]}}),
    'agent.get': () => ({agent: {agent_status: f.status, terminal_id: 'term'}}),
    'pane.read': () => ({read: {text: '› Ask Codex', revision: 2, truncated: false}}),
    'agent.prompt': () => ({}),
  };
  return makeHerdrFloor({env, rpc: (_, method) => answers[method](), entries: () => [start], argsForPid: () => ''});
};

const stuck = {
  'tmux 복사 모드 조회 실패': [tmuxFloor, {mode: ''}, 'KADAN_PANE_MODE_UNKNOWN'],
  'herdr 기록 보기 중': [herdrFloor, {scroll: 4}, 'KADAN_HERDR_SCROLLED'],
  'herdr 승인 대기': [herdrFloor, {status: 'blocked'}, 'KADAN_HERDR_BLOCKED'],
};
for (const [name, [makeFloor, state, code]] of Object.entries(stuck)) {
  test(`강제 차례에도 풀 수 없는 사유는 6번째부터도 원장에 쌓이지 않고 알림밀림을 유지한다: ${name}`, () => {
    const f = fixture({makeFloor});
    Object.assign(f, state);
    const report = f.submit('정체', '보류될 보고');
    assert.equal(f.delivery(report).held, true);
    for (let n = 1; n <= NOTIFY_FORCE_AT + 3; n++) {
      assert.deepEqual(f.cycle(), [], `순회 ${n}`);
      assert.deepEqual([f.tracker.streaks.get('boss').code, f.tracker.streaks.get('boss').count], [code, n]);
    }
    assert.equal(f.tracker.alerts().length, 1);
    Object.assign(f, {mode: '0', scroll: 0, status: 'idle'});
    f.cycle();
    assert.equal(f.delivery(report).delivery, 'sent', '풀리면 전달한다');
  });
}

test('herdr 승인 대기와 일하는 중이 번갈아 나와도 횟수는 이어지고 알림은 한 번이며, 승인 대기에는 넣지 않는다', () => {
  const f = fixture({makeFloor: herdrFloor});
  f.status = 'working';
  const report = f.submit('정체', '보류될 보고'), added = [], notified = [];
  let previous = [], rows = [];
  for (const status of ['working', 'blocked', 'working', 'blocked', 'working', 'blocked', 'blocked', 'working']) {
    f.status = status;
    const before = f.pasted.length;
    const cycle = f.cycle();
    added.push(cycle.length);
    if (added.length === 2) rows = cycle;
    if (status === 'blocked') assert.equal(f.pasted.length, before, '승인 대기에는 넣지 않는다');
    const alerts = f.tracker.alerts();
    notified.push(...dedupAlerts(previous, alerts).notify);
    previous = alerts;
    if (added.length < 8) assert.equal(f.tracker.streaks.get('boss').count, added.length, '사유가 바뀌어도 횟수를 잇는다');
  }
  assert.equal(notified.length, 1);
  assert.deepEqual(f.pasted.map(p => p.role), ['boss'], '일하는 중으로 돌아온 강제 차례에 한 번 넣는다');
  assert.equal(f.delivery(report).delivery, 'sent');
  // 사유가 바뀐 순회에만 3줄(예약·보류·아직 전달 못 한 보고)이 남고, 같은 사유가 이어지면 0줄이다. 상위·사용자에게는 보내지 않는다.
  assert.deepEqual(rows.map(e => [e.kind, e.delivery ?? e.delivered, e.recipient, e.escalation ?? null, e.userNotification ?? null]), [
    ['watch-ai-delivery', 'unknown', 'boss', null, null], ['watch-ai-delivery', 'not-sent', 'boss', null, null],
    ['alert', false, 'boss', null, null]]);
  assert.deepEqual(added.slice(0, 7), [0, 3, 3, 3, 3, 3, 0]);
});

test('herdr 기록 보기 중이면 강제 차례에도 넣지 않고 알림밀림 문구도 그렇게 말하며, 기록 보기가 끝나면 한 번 전달한다', () => {
  const f = fixture({makeFloor: herdrFloor});
  f.scroll = 4;
  const report = f.submit('정체', '보류될 보고');
  for (let n = 1; n <= NOTIFY_FORCE_AT + 1; n++) f.cycle();
  assert.deepEqual(f.pasted, [], '6번째 강제 차례에도 전송 0회');
  const [alert] = f.tracker.alerts();
  assert.equal(alert.holdCode, 'KADAN_HERDR_SCROLLED');
  const body = formatAlertBody(alert);
  assert.match(body, /그 창이 과거 기록을 보는 중이라 기록 보기가 끝날 때까지 넣지 않음\)$/u);
  assert.doesNotMatch(body, /입력 보호 없이 넣음/u);
  f.scroll = 0;
  f.cycle();
  assert.deepEqual(f.pasted.map(p => p.role), ['boss'], '풀린 뒤 다음 차례에 전달');
  f.cycle();
  assert.equal(f.pasted.length, 1, '한 번만');
  assert.equal(f.delivery(report).delivery, 'sent');
});

const freed = {
  'tmux 사람 입력': [tmuxFloor, {typed: 1}],
  'tmux 복사 모드': [tmuxFloor, {mode: '1'}],
  'herdr 화면 안정 확인 중': [herdrFloor, {}],
  'herdr 일하는 중': [herdrFloor, {status: 'working'}],
};
for (const [name, [makeFloor, state]] of Object.entries(freed)) {
  test(`강제로 넣을 수 있는 사유는 지금처럼 5번 밀린 다음 순회에 전달한다: ${name}`, () => {
    const f = fixture({makeFloor});
    Object.assign(f, state);
    const report = f.submit('정체', '보류될 보고');
    for (let n = 1; n <= NOTIFY_FORCE_AT; n++) assert.deepEqual(f.cycle(), [], `순회 ${n}`);
    f.cycle();
    assert.deepEqual(f.pasted.map(p => p.role), ['boss']);
    assert.equal(f.delivery(report).delivery, 'sent');
  });
}

// KDN-TODO-794: 강제 차례에 실제 전송에서만 드러나던 두 보류. bossPid: 가짜 tmux 창의 PID가 시작 기록과 같아야 해제를 시도한다.
const bossStart = (f, extra = {}) =>
  appendLedger({kind: 'start', role: 'boss', session: 'kadan-boss', panePid: 3, ...extra}, f.home);
test('794 herdr 일하는 중 + 기록 보기는 강제 차례에도 전달 0회·원장 0줄이고, 기록 보기가 끝나면 바로 전달한다', () => {
  const f = fixture({makeFloor: herdrFloor});
  bossStart(f);
  Object.assign(f, {status: 'working', scroll: 4});
  const report = f.submit('정체', '보류될 보고');
  for (let n = 1; n <= NOTIFY_FORCE_AT + 4; n++) {
    assert.deepEqual(f.cycle(), [], `순회 ${n}`);
    const {code, count} = f.tracker.streaks.get('boss');
    assert.deepEqual([code, count], ['KADAN_HERDR_SCROLLED', n]);
  }
  assert.deepEqual(f.pasted, []);
  f.scroll = 0;
  f.cycle();
  assert.deepEqual(f.pasted.map(p => p.role), ['boss']);
  assert.equal(f.delivery(report).delivery, 'sent');
});
test('794 안 풀리는 tmux 복사 모드는 첫 강제 차례의 전송에서 한 번만 해제해 보고, 사람이 빠져나올 때까지 해제·원장 기록 없이 기다린다', () => {
  const f = fixture({makeFloor: tmuxFloor});
  bossStart(f);
  Object.assign(f, {mode: '1', cancelFails: true});
  const report = f.submit('정체', '보류될 보고'), added = [], cancels = [];
  for (let n = 1; n <= NOTIFY_FORCE_AT + 4; n++) {
    added.push(f.cycle().length);cancels.push(f.cancels);
    const {code, count} = f.tracker.streaks.get('boss');
    assert.deepEqual([code, count], ['KADAN_PANE_IN_MODE', n]);
  }
  // 6회차에 예약·보류·아직 전달 못 한 보고 3줄. 7~9회차는 0줄·해제 0회.
  assert.deepEqual(added, [0, 0, 0, 0, 0, 3, 0, 0, 0]);
  assert.deepEqual(cancels, [0, 0, 0, 0, 0, 1, 1, 1, 1]);
  // 모드를 못 읽은 순회는 빠져나온 것으로 보지 않는다.
  f.mode = '';f.cycle();
  f.mode = '1';f.cycle();
  assert.deepEqual([f.tracker.copyModeStuck('boss'), f.cancels, f.pastes], [true, 1, 0]);
  f.mode = '0';
  f.cycle();
  assert.deepEqual([f.cancels, f.pastes, f.pasted.map(p => p.role)], [1, 1, ['boss']]);
  assert.equal(f.delivery(report).delivery, 'sent');
  // 전달하면 기억도 지워진다: 다음 연속 밀림의 첫 강제 차례는 다시 한 번 해제해 보고 넣는다.
  Object.assign(f, {mode: '1', cancelFails: false});
  f.submit('응답장애', '다음 보고');
  for (let n = 1; n <= NOTIFY_FORCE_AT + 1; n++) f.cycle();
  assert.deepEqual([f.cancels, f.pastes], [2, 2]);
});
test('794 같은 창에 밀린 보고가 둘이어도 안 풀리는 복사 모드의 해제와 원장 기록은 첫 보고에서 한 번뿐이다', () => {
  const f = fixture({makeFloor: tmuxFloor});
  bossStart(f);
  f.cards.push({id: 'c2', key: 'r/c2', role: 'w2', status: 'assigned', workType: 'execution'});
  appendLedger({kind: 'send', role: 'w2', by: 'b2', taskId: 'c2', executionKey: 'r/c2'}, f.home);
  Object.assign(f, {mode: '1', cancelFails: true});
  const reports = [f.submit('정체', '첫 보고'), f.submit('정체', '둘째 보고', 'b2')];
  const added = Array.from({length: NOTIFY_FORCE_AT + 3}, () => f.cycle().length);
  assert.deepEqual([added, f.cancels, f.pastes], [[0, 0, 0, 0, 0, 3, 0, 0], 1, 0]);
  f.mode = '0';
  f.cycle();
  assert.deepEqual(reports.map(r => f.delivery(r).delivery), ['sent', 'sent']);
  assert.equal(f.cancels, 1);
});
test('794 창 확인 없이 바로 보내는 다른 경보도 안 풀린 복사 모드를 또 해제하지 않고, 빠져나오면 넣는다', () => {
  const f = fixture({makeFloor: tmuxFloor});
  bossStart(f);
  Object.assign(f, {mode: '1', cancelFails: true});
  f.submit('정체', '보류될 보고');
  for (let n = 1; n <= NOTIFY_FORCE_AT; n++) f.cycle();
  f.tracker.beginCycle();
  const held = e => e.code === 'KADAN_PANE_IN_MODE' && e.delivery === 'not-sent';
  for (let n = 0; n < 3; n++) assert.throws(() => f.reports.send('boss', '새 경보'), held);
  assert.deepEqual([f.cancels, f.pastes], [1, 0]);
  // 모드를 한 번 못 읽은 것도 풀린 것이 아니다: 바로 이어진 조회가 되더라도 해제하거나 넣지 않는다.
  Object.assign(f, {cancelFails: false, modeFailsOnce: true});
  assert.throws(() => f.reports.send('boss', '새 경보'), e => e.code === 'KADAN_PANE_MODE_UNKNOWN' && e.delivery === 'not-sent');
  assert.deepEqual([f.tracker.copyModeStuck('boss'), f.cancels, f.pastes], [true, 1, 0]);
  // 풀린 것을 봤으면 그 전송이 다른 이유로 실패해도 기억을 지운다.
  Object.assign(f, {mode: '0', panes: '9|0'});
  assert.throws(() => f.reports.send('boss', '새 경보'));
  assert.equal(f.tracker.copyModeStuck('boss'), false);
  f.panes = '3|0';
  f.reports.send('boss', '새 경보');
  assert.deepEqual([f.cancels, f.pastes], [1, 1]);
});
test('794 일하는 중 + 기록 보기에서 스크롤만 풀리면 일하는 중이어도 강제 차례 기준대로 넣는다(5번 전에는 넣지 않는다)', () => {
  const f = fixture({makeFloor: herdrFloor});
  Object.assign(f, {status: 'working', scroll: 4});
  f.submit('정체', '보류될 보고');
  f.cycle();
  f.scroll = 0;
  for (let n = 2; n <= NOTIFY_FORCE_AT; n++) { f.cycle();assert.deepEqual(f.pasted, [], `순회 ${n}`); }
  f.cycle();
  assert.deepEqual(f.pasted.map(p => p.role), ['boss']);
});
test('794 복사 모드를 해제하고 넣으면 해제 기록이 남고, 사람 입력·다른 세대의 창에서는 해제하지 않는다', () => {
  const run = (state, extra) => {
    const f = fixture({makeFloor: tmuxFloor}), forced = [];
    bossStart(f, extra);
    f.tracker = new NotifyHoldTracker({record: e => forced.push(e)});f.start();
    Object.assign(f, {mode: '1', ...state});
    f.submit('정체', '보류될 보고');
    for (let n = 1; n <= NOTIFY_FORCE_AT + 1; n++) f.cycle();
    return {f, forced};
  };
  const freed = run({});
  assert.deepEqual([freed.f.cancels, freed.f.pastes, freed.forced.map(e => e.copyModeReleased)], [1, 1, [true]]);
  const typing = run({typed: 1}, {roleProfile: 'super'});
  assert.deepEqual([typing.f.cancels, typing.f.pastes], [0, 0], '슈퍼감독 창에서 방금 친 사람');
  const other = run({panes: '9|0'});
  assert.deepEqual([other.f.cancels, other.f.pastes], [0, 0], '다른 세대의 창');
});

// 슈퍼감독 창(사람 입력 보호 2분)은 강제 차례에도 30초 안정을 본다. 순회마다 1분씩 흐르는 가짜 시계로 돌린다.
function superCycles(makeFloor, state, count) {
  const f = fixture({makeFloor}), real = Date.now;
  appendLedger({kind: 'start', role: 'boss', session: 'kadan-boss', panePid: 3, roleProfile: 'super'}, f.home);
  Object.assign(f, state);
  let now = real();
  Date.now = () => now;
  try {
    const report = f.submit('정체', '보류될 보고');
    const added = Array.from({length: count}, () => { now += 60_000;return f.cycle().length; });
    return {f, report, added};
  } finally { Date.now = real; }
}

test('일하는 중인 herdr 슈퍼감독 창도 강제 차례에 화면이 30초 안정되면 전달한다', () => {
  const {f, report, added} = superCycles(herdrFloor, {status: 'working'}, NOTIFY_FORCE_AT + 4);
  assert.deepEqual(f.pasted.map(p => p.role), ['boss']);
  assert.equal(f.delivery(report).delivery, 'sent');
  // 5번 밀린 뒤 6회차는 화면 안정을 재기 시작하고(사유가 바뀌어 한 번 기록), 7회차에 전달한다. 그 뒤로는 늘지 않는다.
  assert.deepEqual(added.slice(0, NOTIFY_FORCE_AT), Array(NOTIFY_FORCE_AT).fill(0));
  assert.deepEqual(added.slice(NOTIFY_FORCE_AT + 2), [0, 0]);
});

for (const [name, makeFloor, state] of [['tmux 복사 모드 조회 실패', tmuxFloor, {mode: ''}],
  ['herdr 기록 보기 중', herdrFloor, {scroll: 4}]]) {
  test(`슈퍼감독 창도 강제로 풀 수 없는 사유면 원장에 쌓이지 않는다: ${name}`, () => {
    const {f, report, added} = superCycles(makeFloor, state, NOTIFY_FORCE_AT + 3);
    assert.deepEqual(added, Array(NOTIFY_FORCE_AT + 3).fill(0));
    assert.equal(f.delivery(report).held, true);
    assert.equal(f.tracker.streaks.get('boss').count, NOTIFY_FORCE_AT + 3);
  });
}

// 같은 수신자(boss)에게 밀린 보고 두 건: 감독 b와 b2를 점검한 보고.
function twoHeld() {
  const f = fixture();
  f.cards.push({id: 'c2', key: 'r/c2', role: 'w2', status: 'assigned', workType: 'execution'});
  appendLedger({kind: 'send', role: 'w2', by: 'b2', taskId: 'c2', executionKey: 'r/c2'}, f.home);
  const reports = [f.submit('정체', '첫 보고'), f.submit('정체', '둘째 보고', 'b2')];
  assert.deepEqual(reports.map(r => [f.delivery(r).held, f.delivery(r).recipient]), [[true, 'boss'], [true, 'boss']]);
  return {f, results: () => reports.map(r => f.delivery(r).delivery)};
}

test('같은 사람에게 밀린 보고가 여럿이어도 한 순회에 세션 목록과 창 확인은 한 번씩만 한다', () => {
  const {f} = twoHeld();
  f.lists = 0;f.probes = [];
  const before = f.rows().length;
  f.reports.retryHeld(f.rows(), parents);
  assert.equal(f.rows().length, before);
  assert.deepEqual([f.lists, f.probes], [1, ['boss']]);
  assert.deepEqual([...f.reports.heldRetries.values()].map(r => r.count), [1, 1]);
});

test('앞 보고를 실제로 보낸 뒤에는 옛 확인 결과를 쓰지 않고 창을 다시 본다', () => {
  const free = twoHeld();
  free.f.hold = null;
  assert.equal(free.f.cycle().length, 6);
  assert.deepEqual(free.results(), ['sent', 'sent']);
  // 첫 보고를 보내는 사이 사람이 치기 시작하면, 둘째는 새로 확인해 원장에 쓰지 않고 밀린 채 남는다.
  const {f, results} = twoHeld();
  const send = f.reports.send;
  f.hold = null;
  f.reports.send = (...args) => { send(...args);f.hold = 'KADAN_HUMAN_ACTIVE'; };
  assert.equal(f.cycle().length, 3);
  assert.deepEqual(results(), ['sent', 'not-sent']);
});

test('보류 재확인은 쓰지 않는 감시AI 기록 종류(호출·퇴역)를 읽지 않는다', () => {
  const f = fixture(), report = f.submit('정체', '보류될 보고');
  const reader = createWatchMailReader(f.home, null, {readCards: () => [f.card], readWorks: () => []});
  const real = reader.readEntries(), kinds = [];
  const handle = createWatchLedgerHandle({...real, states: {get: name => real.fold(name)},
    query: {...real, scan: list => { kinds.push(...(list ?? []));return real.scan(list); }}});
  f.reports.readEntries = () => handle;
  assert.equal(f.reports.heldState({requestId: report.requestId}, parents, null).report.requestId, report.requestId);
  assert.ok(kinds.includes('watch-ai-delivery'), '읽는 종류를 실제로 셌다');
  assert.deepEqual(kinds.filter(kind => ['watch-ai-call', 'watch-ai-retired'].includes(kind)), []);
});
