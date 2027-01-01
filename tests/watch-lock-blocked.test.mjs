// 주인이 살아 있지 않은 역할 잠금이 남으면 그 창으로 가는 감시 알림이 순회마다 막히는데 아무도 몰랐다(exec-3f56c5b3).
// 3순회 연속이면 직속 상위에게 한 번 알린다. 입력 보호 횟수(5번이면 강제로 넣기)와 섞지 않고, 사용자에게는 알리지 않는다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {NotifyHoldTracker, LOCK_WARN_AT, NOTIFY_FORCE_AT} from '../src/watch-notify-hold.mjs';
import {guardedSend} from '../src/cli-guarded-send.mjs';
import {createWatchSenders} from '../src/commands/watch.mjs';
import {runWatch} from '../src/watch-runner.mjs';
import {explainAlertRoute} from '../src/watch.mjs';
import {formatAlertBody} from '../src/watch-alert-body.mjs';
import {acquireRecoveryLock, recoveryLockPath} from '../src/secretary-resume.mjs';

const LOCK = '/어딘가/recovery/role-x.lock';
const busy = () => Object.assign(new Error('전송 보류'), {code: 'KADAN_ROLE_LOCK_BUSY', delivery: 'not-sent', lockPath: LOCK});
const human = () => Object.assign(new Error('알림 미룸'), {code: 'KADAN_HUMAN_ACTIVE', delivery: 'not-sent'});
const cycle = (tracker, {failed = [], sent = []} = {}) => {
  tracker.beginCycle();
  for (const error of failed) tracker.sendFailed('w', error);
  for (const role of sent) tracker.delivered(role);
  tracker.endCycle(0);
};

test('끝난·모름·지난 부팅 잠금에 3순회 연속 막히면 경보가 열리고, 산 주인의 잠금은 몇 번이든 세지 않는다', () => {
  assert.equal(LOCK_WARN_AT, 3);
  for (const state of ['ended', 'unknown', 'past-boot', 'alive', null]) {
    const tracker = new NotifyHoldTracker({lockState: () => state});
    for (let n = 1; n <= NOTIFY_FORCE_AT + 2; n++) {
      cycle(tracker, {failed: [busy(), busy()]}); // 한 순회의 여러 실패는 한 번이다
      const open = state && state !== 'alive' && n >= 3 ? [['lock-blocked:w', '잠금막힘', 'AMBER', 'w', n, LOCK]] : [];
      assert.deepEqual(tracker.lockAlerts().map(a => [a.id, a.kind, a.level, a.role, a.holdCount, a.lockPath]), open, `${state} ${n}`);
      // 입력 보호 횟수에는 들어가지 않는다: 사용자 경보도 강제로 넣기도 없다.
      assert.deepEqual([tracker.alerts(), tracker.forced('w'), tracker.isHeld('w')], [[], false, false]);
    }
  }
});

test('전달되거나 산 주인이 쥐거나 막힘이 끊기면 처음부터 세고, 알린 뒤에는 같은 잠금이 남아 있는 동안 열린 채로 둔다', () => {
  let state = 'unknown';
  const tracker = new NotifyHoldTracker({lockState: () => state});
  const block = times => { for (let i = 0; i < times; i++) cycle(tracker, {failed: [busy()]}); return tracker.lockAlerts().length; };
  const resets = {
    '보낼 것 없음': () => cycle(tracker),
    '입력 보호': () => cycle(tracker, {failed: [human()]}),
    '전달': () => cycle(tracker, {failed: [busy()], sent: ['w']}),
    '산 주인': () => { state = 'alive'; block(1); state = 'unknown'; },
  };
  for (const [name, reset] of Object.entries(resets)) {
    assert.equal(block(2), 0, name);
    reset();
    assert.equal(block(2), 0, `${name} 뒤에는 다시 1부터`);
    cycle(tracker, {sent: ['w']});
  }
  assert.equal(block(3), 1);
  cycle(tracker);
  assert.deepEqual(tracker.lockAlerts().map(a => a.holdCount), [3], '보낼 것이 없어도 잠금이 남아 있으면 닫았다 다시 울리지 않는다');
  state = null;
  cycle(tracker);
  assert.deepEqual(tracker.lockAlerts(), [], '잠금이 사라지면 닫는다');
  state = 'unknown';
  assert.equal(block(2), 0);
  assert.equal(block(1), 1);
  cycle(tracker, {sent: ['w']});
  assert.deepEqual(tracker.lockAlerts(), [], '전달되면 닫는다');
});

test('잠금막힘은 살아 있는 가장 가까운 상위에게 가고, 사용자나 막힌 역할 자신에게는 가지 않는다', () => {
  const parents = new Map([['w', 'boss'], ['boss', 'top'], ['top', '@user']]);
  const to = (role, live, superRole = 'top', table = parents) => explainAlertRoute({id: `lock-blocked:${role}`, kind: '잠금막힘', level: 'AMBER', role},
    new Map(), live?.map(name => `kadan-${name}`) ?? null, superRole, table).recipient;
  assert.equal(to('w', ['w', 'boss', 'top']), 'boss');
  assert.equal(to('w', ['w', 'top']), 'top');
  assert.equal(to('w', ['w']), null);
  assert.equal(to('top', ['top']), null);
  assert.equal(to('밖', ['밖', 'top']), 'top');
  assert.equal(to('밖', ['밖']), null, '슈퍼 세션이 없어도 사용자에게 올리지 않는다');
  assert.equal(to('top', ['top'], 'top', new Map()), null, '자기 자신');
});

test('본문에 잠금 경로·주인 상태·kadan doctor가 있다', () => {
  for (const [lockState, words] of [['ended', '이미 끝남'], ['unknown', '확인할 수 없음'], ['past-boot', '다시 켜기 전']]) {
    const body = formatAlertBody({kind: '잠금막힘', role: 'w', holdCount: 3, heldSince: 'T', lockPath: LOCK, lockState});
    for (const text of ['w 창', '3번 연속', words, LOCK, 'kadan doctor']) assert.ok(body.includes(text), `${text}: ${body}`);
  }
});

// 실제 감시 순회·실제 전송(guardedSend)·실제 잠금 폴더를 잇는다. blocked의 창으로 갈 미확인 우편이 매 순회 다시 시도된다.
async function watchRun({blocked = 'w', cycles = 9, hold = 'unknown', freeAt = Infinity, bossFails = false}) {
  const home = fs.mkdtempSync(path.join(process.env.KADAN_HOME, 'lockwatch-')), at = new Date(0).toISOString();
  const parents = new Map([['w', 'boss'], ['boss', '@user']]), roles = ['w', 'boss'];
  const entries = roles.map((role, i) => ({kind: 'start', role, session: `kadan-${role}`, panePid: i + 1, t: at}));
  entries.push({kind: 'send', mailId: 'q', role: blocked, by: '@user', t: at, expectReply: true});
  const lock = recoveryLockPath(home, `kadan-${blocked}`);
  const release = hold === 'alive' ? acquireRecoveryLock(home, `kadan-${blocked}`, {waitMs: 0}) : (fs.mkdirSync(lock), () => fs.rmdirSync(lock));
  const records = [], pastes = [], userNotices = [], controller = new AbortController();
  const tracker = new NotifyHoldTracker({record: e => records.push(e)});
  let n = 0;
  const floor = {name: 'fake', list: () => roles.map((role, i) => ({session: `kadan-${role}`, alive: true, pid: i + 1})), read: () => '›',
    alive: () => true, pid: session => String(roles.indexOf(session.slice(6)) + 1), notificationHold: () => null,
    send: (session, text, options) => {
      if (bossFails && session === 'kadan-boss') throw Object.assign(new Error('세션 없음'), {code: 'KADAN_SESSION_MISSING', delivery: 'not-sent'});
      pastes.push({n, session, text, force: options.notificationGuard?.force === true});
      return {keyDelivery: 'sent'};
    }};
  // 이 프로세스가 쥔 잠금은 전송이 그냥 지나가므로, 산 주인도 남의 것처럼 겹쳐 잡지 못하는 잠금으로 보낸다.
  const senders = createWatchSenders(() => entries, {selectedFloor: floor, tracker, home, readTrust: null,
    send: options => guardedSend({...options, env: {KADAN_HOME: home}, saveBody: () => {}, record: () => {},
      acquireLock: (where, session, given) => acquireRecoveryLock(where, session, {...given, purpose: 'send'})})});
  await runWatch({home, floor, parents, superRole: 'boss', routes: new Map(), holdTracker: tracker, mailUnreadGraceMs: 300_000,
    readEntries: () => [...entries, ...records], readCards: () => [], readWorks: () => [], record: e => records.push(e),
    sendAlert: senders.sendAlert, sendNudge: () => {}, sendMailReminder: senders.sendMailReminder, mailHold: senders.mailHold, alertHold: senders.alertHold,
    intervalMs: 1000, stallN: 100, idleAfterMs: Infinity, now: () => 300_000 + n * 1000,
    spawn: (command, args) => { if (command === 'osascript') userNotices.push(args.join(' ')); return {status: 0, stdout: ''}; },
    signal: controller.signal, print: () => {},
    sleep: async () => { if (++n === freeAt) release(); if (n >= cycles) controller.abort(); }});
  const rows = records.filter(e => e.kind === 'alert' && e.alertKind === '잠금막힘');
  return {lock, pastes, userNotices, records, opened: rows.filter(e => !e.resolved), closed: rows.filter(e => e.resolved)};
}
test('runWatch: 남은 잠금에 막힌 창은 직속 상위에게 한 번만 알리고, 잠금이 풀리면 전달되고 닫힌다', async () => {
  const r = await watchRun({cycles: 10, freeAt: 7});
  const toBoss = r.pastes.filter(p => p.session === 'kadan-boss');
  assert.equal(toBoss.length, 1, JSON.stringify(toBoss));
  assert.equal(toBoss[0].n, LOCK_WARN_AT, '3순회 연속 막힌 바로 다음 순회');
  for (const text of [r.lock, 'kadan doctor', 'w 창']) assert.ok(toBoss[0].text.includes(text), toBoss[0].text);
  assert.deepEqual(r.opened.map(e => [e.role, e.recipient, e.delivered, e.holdCode]), [['w', 'boss', true, 'KADAN_ROLE_LOCK_BUSY']]);
  const delivered = r.pastes.filter(p => p.session === 'kadan-w');
  assert.deepEqual(delivered.map(p => [p.n, p.force]), [[7, false]], '5번을 넘겨 막혔어도 입력 보호를 건너뛰지 않는다');
  assert.equal(r.closed.length, 1);
  assert.deepEqual(r.userNotices, []);
  assert.equal(r.records.some(e => e.alertKind === '알림밀림' || e.kind === 'watch-notify-forced'), false);
});

test('runWatch: 산 주인이 쥔 잠금은 오래 막혀도 알리지 않는다', async () => {
  const r = await watchRun({hold: 'alive'});
  assert.deepEqual([r.opened, r.userNotices, r.pastes], [[], [], []]);
});

test('runWatch: 상위가 사용자뿐이거나 상위 전달이 실패해도 사용자에게 알리지 않고 기록만 남긴다', async () => {
  const top = await watchRun({blocked: 'boss'});
  assert.deepEqual(top.opened.map(e => [e.role, e.recipient, e.delivered]), [['boss', null, false]]);
  assert.deepEqual([top.userNotices, top.pastes], [[], []]);
  assert.deepEqual([top.opened[0].lockPath, top.opened[0].lockState], [top.lock, 'unknown'], '보낼 곳이 없어도 기록에서 잠금을 찾는다');
  const failed = await watchRun({bossFails: true});
  assert.deepEqual(failed.opened.map(e => [e.recipient, e.delivered]), [['boss', false]]);
  assert.deepEqual(failed.userNotices, []);
  assert.equal(failed.records.some(e => e.recipient === '@user'), false);
});
