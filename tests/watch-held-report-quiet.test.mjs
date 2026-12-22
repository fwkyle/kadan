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
import {NotifyHoldTracker, NOTIFY_FORCE_AT, NOTIFY_WARN_AT} from '../src/watch-notify-hold.mjs';
import * as S from './fixtures/choice-dialog-screens.mjs';
import * as Q from './fixtures/question-dialog-screens.mjs';

// 보류된 감시AI 보고를 순회마다 다시 시도하면서 같은 사유로 또 밀릴 때 원장에 3줄씩 쌓이던 문제(4번)의 재현 시험.
// 보내기 묶음은 운영과 같은 createWatchSenders이고, 창 붙여넣기만 가짜다.
// 작업자 w의 감독 b를 점검한 보고가 상위 boss에게 밀려 있다.
const parents = new Map([['w', 'b'], ['b', 'boss'], ['boss', 'top'], ['top', '@user']]);
const ROLES = ['w', 'b', 'boss', 'top'];
const DONE = '⏺ 끝\n\n❯ \n';

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-held-quiet-'));
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  ROLES.forEach((role, i) => appendLedger({kind: 'start', role, session: `kadan-${role}`, panePid: i + 1}, home));
  appendLedger({kind: 'send', role: 'w', by: 'b', taskId: 'c', executionKey: 'r/c'}, home);
  const card = {id: 'c', key: 'r/c', role: 'w', status: 'assigned', workType: 'execution'};
  const f = {home, card, hold: 'KADAN_HUMAN_ACTIVE', dialogs: [], pasted: [],
    tracker: new NotifyHoldTracker(), rows: () => readLedger(home)};
  const floor = {
    list: () => ROLES.map((role, i) => ({session: `kadan-${role}`, pid: i + 1, alive: true})),
    read: session => (f.dialogs.includes(session.slice(6)) ? S.accountDialog() : DONE), alive: () => true,
    notificationHold: (session, guard) => (f.hold && !guard.force ? {code: f.hold, message: '미룸'} : null),
  };
  const paste = ({role, message, notificationGuard}) => {
    if (f.hold && !notificationGuard?.force) throw Object.assign(new Error('미룸'), {code: f.hold, delivery: 'not-sent'});
    if (f.fail) throw f.fail;
    f.pasted.push({role, message});
    return {};
  };
  f.start = () => {
    const senders = createWatchSenders(f.rows, {selectedFloor: floor, tracker: f.tracker, send: paste,
      readTrust: () => f.trustScreen ?? DONE});
    f.reports = new WatchReports({home, floor, readCards: () => [card], readWorks: () => [],
      send: senders.sendAlert, alertHold: senders.alertHold});
  };
  f.start();
  f.submit = (verdict, reason) => f.reports.submit(f.reports.request({source: 'supervisor-health', role: 'b', parents}).requestId,
    verdict, reason);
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
