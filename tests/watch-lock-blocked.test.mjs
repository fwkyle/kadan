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
import {notificationHold, sendTmux} from '../src/floor-tmux.mjs';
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
// at: {순회 번호: 그 순회를 시작하기 전에 할 일}. cardsFail: 카드 읽기가 실패하는 순회들.
// copyMode: boss 창을 복사 모드로 둔다(실제 tmux 바닥의 보류 판정·전송에 가짜 tmux 응답만 준다).
// otherAt: boss에게 갈 일반 경보 하나가 열리는 순회. bossMail: boss에게도 미확인 우편이 있다. previous: 앞 감시기가 같은 홈에서 남긴 결과(재시작).
async function watchRun({blocked = 'w', cycles = 9, hold = 'unknown', freeAt = Infinity, at = {}, bossFails = false,
  copyMode = false, bossMail = false, otherAt = Infinity, cardsFail = [], previous = null} = {}) {
  const home = previous?.home ?? fs.mkdtempSync(path.join(process.env.KADAN_HOME, 'lockwatch-'));
  const parents = new Map([['w', 'boss'], ['boss', '@user']]), roles = ['w', 'boss'];
  const from = previous?.until ?? 300_000, time = () => new Date(from + n * 1000).toISOString();
  const entries = roles.map((role, i) => ({kind: 'start', role, session: `kadan-${role}`, panePid: i + 1, t: new Date(0).toISOString()}));
  const mail = role => entries.push({kind: 'send', mailId: `q-${role}`, role, by: '@user', expectReply: true,
    t: new Date(0).toISOString()});
  if (blocked) mail(blocked);
  if (bossMail) mail('boss');
  entries.push(...previous?.records ?? []);
  const lock = recoveryLockPath(home, `kadan-${blocked ?? 'w'}`);
  const free = () => fs.rmdirSync(lock);
  const occupy = () => acquireRecoveryLock(home, `kadan-${blocked}`, {waitMs: 0});
  if (!previous && blocked) { if (hold === 'alive') occupy(); else fs.mkdirSync(lock); }
  const records = [], pastes = [], userNotices = [], cancels = [], controller = new AbortController();
  const save = entry => records.push({...entry, t: time(), n});
  const tracker = new NotifyHoldTracker({record: save});
  let n = 0, copying = copyMode;
  const tmux = args => {
    if (args.includes('cancel')) { copying = false; cancels.push(n); }
    if (args.at(-1) === '#{pane_in_mode}') return copying ? '1' : '0';
    if (args.at(-1) === '#{pane_pid}|#{pane_dead}') return '2|0';
    return args[0] === 'capture-pane' ? '›' : '';
  };
  const isBoss = session => session === 'kadan-boss';
  const floor = {name: copyMode ? 'tmux' : 'fake', read: () => '›', alive: () => true,
    list: () => roles.map((role, i) => ({session: `kadan-${role}`, alive: true, pid: i + 1})),
    pid: session => String(roles.indexOf(session.slice(6)) + 1),
    notificationHold: (session, guard) => (copyMode && isBoss(session) ? notificationHold(session, guard, {run: tmux}) : null),
    send: (session, text, options) => {
      if (bossFails && isBoss(session)) throw Object.assign(new Error('세션 없음'), {code: 'KADAN_SESSION_MISSING', delivery: 'not-sent'});
      if (copyMode && isBoss(session)) sendTmux(session, text, {...options, run: tmux, spawn: () => ({status: 0})});
      pastes.push({n, session, text, force: options.notificationGuard?.force === true});
      return {keyDelivery: 'sent'};
    }};
  // 이 프로세스가 쥔 잠금은 전송이 그냥 지나가므로, 산 주인도 남의 것처럼 겹쳐 잡지 못하는 잠금으로 보낸다.
  const senders = createWatchSenders(() => entries, {selectedFloor: floor, tracker, home, readTrust: null,
    send: options => guardedSend({...options, env: {KADAN_HOME: home}, saveBody: () => {}, record: () => {},
      acquireLock: (where, session, given) => acquireRecoveryLock(where, session, {...given, purpose: 'send'})})});
  await runWatch({home, floor, parents, superRole: 'boss', routes: new Map(), holdTracker: tracker, mailUnreadGraceMs: 300_000,
    readEntries: () => [...entries, ...records], readWorks: () => [], record: save,
    sweepTick: () => ({holding: false, alerts: n < otherAt ? []
      : [{id: 'sweep-other:w', kind: '정체', level: 'AMBER', role: 'w', count: 3}]}),
    readCards: () => { if (cardsFail.includes(n)) throw new Error('카드 읽기 실패'); return []; },
    sendAlert: senders.sendAlert, sendNudge: () => {}, sendMailReminder: senders.sendMailReminder, mailHold: senders.mailHold, alertHold: senders.alertHold,
    intervalMs: 1000, stallN: 100, idleAfterMs: Infinity, now: () => from + n * 1000,
    spawn: (command, args) => { if (command === 'osascript') userNotices.push(args.join(' ')); return {status: 0, stdout: ''}; },
    signal: controller.signal, print: () => {},
    sleep: async () => { n++; if (n === freeAt) free(); at[n]?.({free, occupy}); if (n >= cycles) controller.abort(); }});
  const rows = records.filter(e => e.kind === 'alert' && e.alertKind === '잠금막힘');
  return {home, lock, tracker, pastes, userNotices, cancels, records, until: from + n * 1000,
    toBoss: pastes.filter(p => isBoss(p.session) && p.text.includes('남은 역할 잠금')),
    opened: rows.filter(e => !e.resolved), closed: rows.filter(e => e.resolved),
    inputHeld: records.filter(e => e.alertKind === '알림밀림' && !e.resolved), forced: records.filter(e => e.kind === 'watch-notify-forced')};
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

// 검수 exec-282d57d4 지적 1.
test('runWatch: 상위가 복사 모드면 잠금 경보는 풀릴 때까지 기다리기만 하고, 사용자 알림·강제 넣기로 이어지지 않는다', async () => {
  const r = await watchRun({copyMode: true, cycles: 10});
  assert.deepEqual([r.inputHeld, r.userNotices, r.forced, r.cancels, r.toBoss], [[], [], [], [], []]);
  assert.deepEqual(r.opened.map(e => [e.n, e.recipient, e.held, e.heldCode]), [[3, 'boss', true, 'KADAN_PANE_IN_MODE']], '보류는 처음 한 줄만 남긴다');
  const own = await watchRun({blocked: null, bossMail: true, copyMode: true, cycles: 10});
  const both = await watchRun({bossMail: true, copyMode: true, cycles: 10});
  for (const [name, run] of Object.entries({'일반 우편만': own, '일반 우편과 잠금 경보': both})) {
    // 입력 보호 규칙은 잠금 경보가 함께 있어도 같은 순회에 같은 횟수로 돈다.
    assert.deepEqual(run.inputHeld.map(e => [e.n, e.recipient, e.holdCount]), [[3, '@user', 3]], name);
    assert.equal(run.userNotices.length, 1, name);
    assert.deepEqual([run.forced.map(e => [e.n, e.role, e.count]), run.cancels], [[[5, 'boss', NOTIFY_FORCE_AT]], [5]], name);
  }
  assert.deepEqual(both.toBoss.map(p => [p.n, p.force]), [[6, false]], '강제 차례에는 끼지 않고, 일반 우편이 창을 푼 다음 순회에 간다');
  const first = await watchRun({copyMode: true, cycles: 4});
  assert.deepEqual([first.opened.length, first.tracker.isHeld('boss')], [1, false], '첫 전송이 막힌 것도 밀림으로 세지 않는다');
});

test('runWatch: 잠금 경보가 먼저 보류돼 있어도 같은 상위 창에 밀린 일반 경보는 매 순회 그대로 센다', async () => {
  const r = await watchRun({copyMode: true, cycles: 9, otherAt: 2});
  const other = r.records.filter(e => e.alertKind === '정체');
  assert.deepEqual(other.map(e => [e.n, e.recipient, e.held === true, e.delivered]),
    [[2, 'boss', true, false], [7, 'boss', false, false], [7, 'boss', false, true]], '5번 밀린 뒤 강제로 들어간다');
  assert.deepEqual(r.inputHeld.map(e => [e.n, e.holdCount]), [[5, 3]], '2·3·4번째 순회에 밀려 5번째에 알린다');
  assert.deepEqual([r.forced.map(e => e.n), r.toBoss.map(p => [p.n, p.force])], [[7], [[8, false]]], '잠금 경보는 그다음 순회에 간다');
});

// 검수 exec-282d57d4 지적 2.
test('runWatch: 경보를 내기 직전에 잠금이 비었거나 산 주인이 다시 잡았으면 보내지 않는다', async () => {
  const freed = await watchRun({cycles: 7, freeAt: 3});
  assert.deepEqual([freed.opened, freed.closed, freed.toBoss], [[], [], []]);
  assert.deepEqual(freed.pastes.map(p => [p.n, p.session]), [[3, 'kadan-w']]);
  const taken = await watchRun({cycles: 7, at: {3: ({free, occupy}) => { free(); occupy(); }}});
  assert.deepEqual([taken.opened, taken.closed, taken.pastes], [[], [], []]);
});

// 검수 exec-282d57d4 지적 3.
test('runWatch: 감시기를 다시 켜도 같은 잠금이 남아 있으면 열린 경보를 잇고, 풀렸으면 닫는다', async () => {
  const first = await watchRun({cycles: 6});
  assert.equal(first.toBoss.length, 1);
  const same = await watchRun({previous: first, cycles: 7});
  assert.deepEqual([same.opened, same.closed, same.pastes], [[], [], []], '닫지도 다시 보내지도 않는다');
  const later = await watchRun({previous: {...first, records: [...first.records, ...same.records]}, cycles: 5, freeAt: 2});
  assert.deepEqual([later.opened.length, later.closed.map(e => e.n), later.toBoss], [0, [2], []], '풀린 바로 그 순회에 닫는다');

  const other = await watchRun({cycles: 6});
  fs.rmdirSync(other.lock);
  const gone = await watchRun({previous: other, cycles: 3});
  assert.deepEqual([gone.opened.length, gone.closed.map(e => e.n), gone.toBoss], [0, [0], []]);
  const held = await watchRun({copyMode: true, cycles: 6});
  const resent = await watchRun({previous: held, cycles: 3});
  assert.deepEqual([resent.toBoss.map(p => p.n), resent.closed], [[0], []], '보류 중이던 경보는 재시작 뒤 창이 풀려 있으면 한 번 간다');
});

// 검수 exec-282d57d4 지적 4.
test('runWatch: 관찰 오류로 끊긴 막힘은 이어 세지 않고, 이미 연 경보는 오류 순회에도 그대로 둔다', async () => {
  const gap = await watchRun({cycles: 5, cardsFail: [2]});
  assert.deepEqual([gap.opened, gap.toBoss], [[], []], '2번 + 오류 + 2번은 연속 3번이 아니다');
  const again = await watchRun({cycles: 8, cardsFail: [2]});
  assert.deepEqual(again.toBoss.map(p => p.n), [6], '오류 뒤 3번 연속이면 알린다');
  const open = await watchRun({cycles: 9, cardsFail: [5, 6]});
  assert.deepEqual([open.toBoss.map(p => p.n), open.opened.length, open.closed], [[3], 1, []]);
});
