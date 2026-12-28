import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {runWatch} from '../src/watch-runner.mjs';
import {ChoiceDialogWatch, ACCOUNT_USER_ALERT_ID} from '../src/watch-choice-dialog.mjs';
import * as S from './fixtures/choice-dialog-screens.mjs';

// 선택 창 경보가 열린 채 화면만 잠깐 못 읽으면 경보가 '해결됨'으로 닫혔다가 같은 경보가 다시 울리던 문제(12-25 F11)의 재현 시험.
// 가짜 시계·가짜 바닥·가짜 알림만 쓴다. 역할 이름은 가짜다.
const epoch = Date.parse('2026-12-25T04:00:00Z');
const stamp = minute => new Date(epoch + minute * 60_000).toISOString();
const W1 = 'qa-worker', BOSS = 'qa-boss', TOP = 'qa-top', SESSION = `kadan-${W1}`;
const parents = new Map([[W1, BOSS], [BOSS, TOP], [TOP, '@user']]);
const IDLE = '⏺ 결과를 기다립니다.\n\n────────\n❯ \n────────\n  ⏵⏵ bypass permissions on';

// screen(분) → 화면('' = 바닥이 못 읽음, 던지면 읽기 오류). live(분) → 작업자 세션의 pid(null이면 세션 없음).
async function simulate({screen, live = () => 1, until}) {
  let minute = 0;
  const starts = [W1, BOSS, TOP].map((role, i) => ({kind: 'start', role, session: `kadan-${role}`, panePid: i + 1,
    harness: 'claude', model: 'm', t: stamp(0)}));
  const card = {id: 'task', key: 'qa/task', role: W1, board: 'qa', status: 'assigned', workType: 'execution',
    activity: 'running', activityRole: W1, activityAt: stamp(0), at: stamp(0)};
  const entries = [...starts, {kind: 'send', role: W1, session: SESSION, taskId: 'task', executionKey: 'qa/task', by: BOSS, t: stamp(0)}];
  const records = [], sent = [], notices = [], controller = new AbortController();
  await runWatch({signal: controller.signal, intervalMs: 60_000, stallN: 2, stallAfterMs: 300_000, idleMs: 60 * 60_000,
    parents, routes: new Map(), superRole: TOP, now: () => epoch + minute * 60_000, userNotify: true,
    floor: {name: 'fake', alive: () => true,
      list: () => starts.map(s => ({session: s.session, pid: s.session === SESSION ? live(minute) : s.panePid})).filter(s => s.pid != null),
      read: session => (session === SESSION ? screen(minute) : IDLE)},
    readEntries: () => entries, readCards: () => [card], readWorks: () => [],
    sendAlert: (role, message) => sent.push({role, message, minute}), sendNudge: () => {},
    record: e => { records.push({...e, minute}); entries.push({...e, t: stamp(minute)}); },
    spawn: (cmd, args) => { if (cmd === 'osascript') notices.push(args.join(' ')); return {status: 0, stdout: ''}; },
    print: () => {}, sleep: async () => { if (++minute >= until) controller.abort(); }});
  const dialog = records.filter(e => e.kind === 'alert' && e.alertKind === '선택창');
  return {notices, sent: sent.filter(m => /선택 창|계정 창/u.test(m.message)),
    opened: dialog.filter(e => !e.resolved), closed: dialog.filter(e => e.resolved)};
}

const UNREAD = {'빈 화면': () => '', '읽기 오류': () => { throw new Error('synthetic capture failure'); }};
for (const [name, unread] of Object.entries(UNREAD)) {
  test(`살아 있는 같은 PID의 화면을 한 번 못 읽어도 선택 창 경보는 닫히지도 다시 울리지도 않는다: ${name}`, async () => {
    const r = await simulate({screen: minute => (minute === 3 ? unread() : S.genericDialog()), until: 7});
    assert.deepEqual(r.opened.map(e => [e.recipient, e.minute]), [[BOSS, 1]]);
    assert.deepEqual(r.closed, []);
    assert.equal(r.sent.length, 1);
  });

  test(`계정 창도 같다: 감독 경보 1통, 사용자 알림 1통뿐이다: ${name}`, async () => {
    const r = await simulate({screen: minute => ([2, 3].includes(minute) ? unread() : S.ACCOUNT_A), until: 7});
    assert.deepEqual(r.opened.map(e => [e.recipient, e.minute]).sort(), [['@user', 0], [BOSS, 0]]);
    assert.deepEqual(r.closed, []);
    assert.equal(r.notices.length, 1);
    assert.equal(r.sent.length, 1);
  });
}

test('못 읽은 뒤 처음 읽힌 순회에 창이 닫혀 있으면 그 순회에 바로 해결된다', async () => {
  for (const screen of [S.genericDialog(), S.ACCOUNT_A]) {
    const r = await simulate({screen: minute => (minute < 3 ? screen : minute === 3 ? '' : IDLE), until: 7});
    assert.ok(r.closed.length > 0);
    assert.deepEqual([...new Set(r.closed.map(e => e.minute))], [4]);
    assert.equal(r.closed.length, r.opened.length);
  }
});

test('세션이 사라지거나 PID가 바뀌면 화면을 못 읽었어도 지금처럼 바로 닫는다', async () => {
  for (const pid of [null, 99]) {
    const r = await simulate({screen: minute => (minute < 3 ? S.ACCOUNT_A : ''), live: minute => (minute < 3 ? 1 : pid), until: 5});
    assert.ok(r.closed.some(e => e.id === ACCOUNT_USER_ALERT_ID && e.minute === 3), `pid=${pid}`);
    assert.equal(r.opened.length, 2, `pid=${pid}`);
  }
});

const seen = (screen, extra = {}) => new Map([[SESSION, {role: W1, harness: 'claude', alive: true, pid: 1, expectedPid: 1,
  startedAt: stamp(0), screen, ...extra}]]);

test('순회 단위: 못 읽은 순회는 세션·처리 표시·경보를 그대로 넘기고 이어진 주기 수를 세지 않는다', async () => {
  const watch = new ChoiceDialogWatch();
  await watch.tick({observations: seen(S.genericDialog())});
  // 아직 경보 전(1주기): 창은 있던 것으로 두되 못 읽은 순회를 두 번째 주기로 세지 않는다.
  const blind = await watch.tick({observations: seen('')});
  assert.deepEqual([[...blind.sessions], [...blind.handled], blind.alerts], [[SESSION], [], []]);
  const open = await watch.tick({observations: seen(S.genericDialog())});
  assert.equal(open.alerts[0].cycles, 2);
  for (let n = 0; n < 3; n++) assert.deepEqual(await watch.tick({observations: seen(null)}), open);
  // 새 세대(같은 PID, 다른 시작 시각)는 앞 상태를 이어받지 않는다.
  const reborn = await watch.tick({observations: seen('', {startedAt: stamp(9)})});
  assert.deepEqual([reborn.alerts, reborn.sessions.size], [[], 0]);
});

test('순회 단위: 자동 선택 이력 조회가 실패해 순회를 건너뛰어도 열린 계정 창 상태는 남아, 다음에 화면을 못 읽어도 닫지 않는다', async () => {
  const watch = new ChoiceDialogWatch();
  const open = await watch.tick({observations: seen(S.ACCOUNT_A)});
  assert.equal(open.alerts.length, 2);
  watch.copyOnce = async () => { throw Object.assign(new Error('database is locked'), {code: 'SQLITE_BUSY'}); };
  await assert.rejects(() => watch.tick({observations: seen(S.ACCOUNT_A)}), /database is locked/);
  delete watch.copyOnce;
  assert.deepEqual(await watch.tick({observations: seen('')}), open);
  assert.deepEqual((await watch.tick({observations: seen(IDLE)})).alerts, [], '읽혔고 창이 없으면 바로 닫는다');
});

test('순회 단위: 슈퍼감독처럼 묶음에만 드는 역할도 못 읽은 순회에 묶음에 남고, 자동 선택이 성공한 창은 넘기지 않는다', async () => {
  const watch = new ChoiceDialogWatch();
  const first = await watch.tick({observations: seen(S.ACCOUNT_A), excluded: () => true});
  assert.deepEqual(first.alerts.map(a => [a.id, a.dialogRoles]), [[ACCOUNT_USER_ALERT_ID, [W1]]]);
  assert.deepEqual(await watch.tick({observations: seen(''), excluded: () => true}), first);
  const accepted = new ChoiceDialogWatch();
  accepted.copyOnce = async () => ({result: 'accepted', reason: 'ok'});
  assert.equal((await accepted.tick({observations: seen(S.ACCOUNT_A)})).handled.size, 1);
  const after = await accepted.tick({observations: seen('')});
  assert.deepEqual([after.alerts, after.sessions.size, after.handled.size], [[], 0, 0]);
});
