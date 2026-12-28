import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {runWatch} from '../src/watch-runner.mjs';
import {ChoiceDialogWatch, ACCOUNT_USER_ALERT_ID} from '../src/watch-choice-dialog.mjs';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {formatAlertBody, itemizedAlert} from '../src/watch-alert-body.mjs';
import * as S from './fixtures/choice-dialog-screens.mjs';

// 선택 창 경보가 열린 채 화면만 잠깐 못 읽으면 경보가 '해결됨'으로 닫혔다가 같은 경보가 다시 울리던 문제(12-25 F11)의 재현 시험.
// 가짜 시계·가짜 바닥·가짜 알림만 쓴다. 역할 이름은 가짜다.
const epoch = Date.parse('2026-12-25T04:00:00Z');
const stamp = minute => new Date(epoch + minute * 60_000).toISOString();
const W1 = 'qa-worker', BOSS = 'qa-boss', TOP = 'qa-top', SESSION = `kadan-${W1}`;
const parents = new Map([[W1, BOSS], [BOSS, TOP], [TOP, '@user']]);
const IDLE = '⏺ 결과를 기다립니다.\n\n────────\n❯ \n────────\n  ⏵⏵ bypass permissions on';

// screen(분) → 화면('' = 바닥이 못 읽음, 던지면 읽기 오류). live(분) → 작업자 세션의 pid(null이면 세션 없음).
// before·from: 앞 감시기가 남긴 원장과 새 감시기가 시작하는 분(감시기 재시작). sqlite: 운영과 같은 수집 손잡이로 읽는다.
// blocked: 받는 창이 입력 보호로 막혀 경보가 보류된다.
async function simulate({screen, live = () => 1, until, before = null, from = 0, sqlite = false, blocked = false}) {
  let minute = from;
  const starts = [W1, BOSS, TOP].map((role, i) => ({kind: 'start', role, session: `kadan-${role}`, panePid: i + 1,
    harness: 'claude', model: 'm', t: stamp(0)}));
  const card = {id: 'task', key: 'qa/task', role: W1, board: 'qa', status: 'assigned', workType: 'execution',
    activity: 'running', activityRole: W1, activityAt: stamp(0), at: stamp(0)};
  const entries = before ? [...before] : [...starts, {kind: 'send', role: W1, session: SESSION, taskId: 'task', executionKey: 'qa/task', by: BOSS, t: stamp(0)}];
  const records = [], sent = [], notices = [], controller = new AbortController();
  const home = sqlite ? fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-dialog-restart-')) : null;
  if (home) {
    createDatabase(home); writeStorageMarker(home, 'sqlite');
    for (const entry of entries) appendLedger(entry, home);
  }
  const reader = home ? createWatchMailReader(home, null, {readCards: () => [card], readWorks: () => []}) : null;
  await runWatch({signal: controller.signal, intervalMs: 60_000, stallN: 2, stallAfterMs: 300_000, idleMs: 60 * 60_000,
    parents, routes: new Map(), superRole: TOP, now: () => epoch + minute * 60_000, userNotify: true,
    floor: {name: 'fake', alive: () => true,
      list: () => starts.map(s => ({session: s.session, pid: s.session === SESSION ? live(minute) : s.panePid})).filter(s => s.pid != null),
      read: session => (session === SESSION ? screen(minute) : IDLE)},
    readEntries: reader ? reader.readEntries : () => entries, ...(reader ? {projectEntries: reader.project} : {}), readCards: () => [card], readWorks: () => [],
    sendAlert: (role, message) => {
      if (blocked && role !== '@user') throw Object.assign(new Error('입력 보호'), {code: 'KADAN_HUMAN_ACTIVE', delivery: 'not-sent'});
      sent.push({role, message, minute});
    }, sendNudge: () => {},
    record: e => {
      records.push({...e, minute}); entries.push({...e, t: stamp(minute)});
      if (home) appendLedger({...e, t: stamp(minute)}, home);
    },
    spawn: (cmd, args) => { if (cmd === 'osascript') notices.push(args.join(' ')); return {status: 0, stdout: ''}; },
    print: () => {}, sleep: async () => { if (++minute >= until) controller.abort(); }});
  const dialog = records.filter(e => e.kind === 'alert' && e.alertKind === '선택창');
  return {entries, notices, sent: sent.filter(m => /선택 창|계정 창/u.test(m.message)),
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

// KDN-TODO-1001: 경보가 열린 채 감시기를 다시 켰는데 첫 순회 화면을 못 읽는 경우.
const DIALOGS = {'일반 선택 창': S.genericDialog(), '계정 창': S.ACCOUNT_A};
for (const [name, unread] of Object.entries(UNREAD)) for (const [kind, dialog] of Object.entries(DIALOGS)) {
  test(`감시기를 다시 켠 첫 순회들에 화면을 못 읽어도 열린 선택 창 경보는 닫히지도 다시 울리지도 않는다: ${kind}, ${name}`, async () => {
    const first = await simulate({screen: () => dialog, until: 3});
    assert.equal(first.opened.length, kind === '계정 창' ? 2 : 1);
    for (const sqlite of [false, true]) {
      const r = await simulate({screen: minute => (minute < 5 ? unread() : dialog), before: first.entries, from: 3, until: 8, sqlite});
      assert.deepEqual([r.opened, r.closed, r.sent, r.notices], [[], [], [], []], `sqlite=${sqlite}`);
    }
    // 읽힌 순회에 창이 없으면 그때 닫는다.
    const gone = await simulate({screen: minute => (minute < 5 ? unread() : IDLE), before: first.entries, from: 3, until: 8});
    assert.deepEqual([gone.opened, [...new Set(gone.closed.map(e => e.minute))], gone.closed.length],
      [[], [5], first.opened.length]);
  });
}

test('감시기를 다시 켠 사이 세션이 사라졌거나 PID·세대가 바뀌었으면 첫 순회에 바로 닫는다', async () => {
  for (const dialog of Object.values(DIALOGS)) {
    const first = await simulate({screen: () => dialog, until: 3});
    for (const pid of [null, 99]) {
      const r = await simulate({screen: () => '', live: () => pid, before: first.entries, from: 3, until: 5});
      assert.deepEqual([r.closed.length, r.closed[0].minute], [first.opened.length, 3], `pid=${pid}`);
    }
    const reborn = {kind: 'start', role: W1, session: SESSION, panePid: 99, harness: 'claude', model: 'm', cmd: 'claude --model m', t: stamp(2.5)};
    const r = await simulate({screen: () => '', live: () => 99, before: [...first.entries, reborn], from: 3, until: 5});
    assert.deepEqual([r.closed.length, r.closed[0].minute], [first.opened.length, 3], '새 세대');
  }
});

test('순회 단위: 재시작 뒤 이어받은 사용자 묶음은 못 읽은 순회에도 같은 역할·사유로 남고, 첫 순회에 안 보인 세션은 이어받지 않는다', async () => {
  const bundle = {id: ACCOUNT_USER_ALERT_ID, kind: '선택창', level: 'AMBER', dialog: 'account-user', dialogRoles: [W1], dialogReasons: {[W1]: 'switch-off'}};
  const row = {kind: 'alert', id: ACCOUNT_USER_ALERT_ID, t: stamp(1)};
  const watch = new ChoiceDialogWatch();
  watch.seed([bundle], [row]);
  const kept = await watch.tick({observations: seen(''), excluded: () => true});
  assert.deepEqual(kept.alerts, [bundle]);
  assert.deepEqual((await watch.tick({observations: seen('')})).alerts, [bundle], '이어지는 못 읽음도 같다');
  const late = new ChoiceDialogWatch();
  late.seed([bundle], [row]);
  await late.tick({observations: new Map()});
  assert.deepEqual((await late.tick({observations: seen('')})).alerts, []);
});

// R1 검수 지적(28c99bab-1·2): 보류된 채 감시기를 다시 켜고, 첫 순회에 화면을 못 읽는 동안 재전송이 성공하는 경우.
for (const [kind, dialog] of Object.entries(DIALOGS)) for (const sqlite of [false, true]) {
  test(`보류된 선택 창 경보는 재시작 뒤 한 번만 가고, 또 재시작해도 다시 가지 않는다: ${kind}, sqlite=${sqlite}`, async () => {
    const toBoss = r => r.sent.filter(m => m.role === BOSS);
    const last = r => r.entries.findLast(e => e.kind === 'alert' && e.alertKind === '선택창' && e.recipient === BOSS);
    const first = await simulate({screen: () => dialog, until: 3, blocked: true, sqlite});
    assert.deepEqual([toBoss(first).length, last(first).held], [0, true]);
    const second = await simulate({screen: () => '', before: first.entries, from: 3, until: 5, sqlite});
    assert.equal(toBoss(second).length, 1);
    assert.doesNotMatch(toBoss(second)[0].message, /: ?\)/u, '빈 콜론');
    assert.deepEqual([last(second).delivered, last(second).held], [true, undefined]);
    for (const screen of ['', dialog]) {
      const third = await simulate({screen: () => screen, before: second.entries, from: 5, until: 8, sqlite});
      assert.deepEqual([third.sent, third.opened, third.closed], [[], [], []], screen ? '창이 읽힘' : '화면 못 읽음');
    }
  });
}

test('일반 선택 창 경보의 근거 줄: 창 문구가 없으면 콜론도 없고, 있으면 그대로다', () => {
  const alert = {id: `choice-dialog:${SESSION}:generic:abc`, kind: '선택창', level: 'AMBER', role: W1, session: SESSION, dialog: 'generic'};
  for (const body of [a => formatAlertBody(a, epoch), a => itemizedAlert(a, '04:00', {now: epoch})]) {
    for (const line of [undefined, '']) {
      assert.ok(body({...alert, line}).includes('같은 선택 창 2주기째'));
      assert.doesNotMatch(body({...alert, line}), /주기째:/u);
    }
    assert.ok(body({...alert, line: '❯ 1. Yes', cycles: 3}).includes('같은 선택 창 3주기째: ❯ 1. Yes'));
  }
});

test('이어받기는 보류 표시를 버리고, 사용자 묶음의 시각은 역할 수와 무관하게 많아야 한 번 찾는다', async () => {
  const roles = ['qa-a', 'qa-b', 'qa-c'];
  const bundle = {id: ACCOUNT_USER_ALERT_ID, kind: '선택창', dialogRoles: roles, dialogReasons: {'qa-b': 'switch-off'}};
  const accounts = roles.map(role => ({id: `choice-dialog:kadan-${role}:account:abc`, held: true, kind: '선택창', role, session: `kadan-${role}`}));
  for (const [own, lookups] of [[0, 1], [1, 1], [3, 0]]) {
    const alerts = [...accounts.slice(0, own), bundle];
    const rows = alerts.map((alert, i) => ({kind: 'alert', id: alert.id, t: stamp(i + 1)}));
    let scans = 0;
    rows.findLast = function (...args) { scans++; return Array.prototype.findLast.apply(this, args); };
    const watch = new ChoiceDialogWatch();
    watch.seed(alerts, rows);
    assert.equal(scans - own, lookups, `자기 경보가 있는 역할 ${own}개`);
    const restored = roles.map(role => watch.restored.get(`kadan-${role}`));
    assert.deepEqual(restored.map(r => [r.at, r.stuck]),
      roles.map((role, i) => [epoch + (i < own ? i + 1 : own + 1) * 60_000, role === 'qa-b' ? 'switch-off' : null]));
    assert.ok(restored.every(r => r.alert === null || !('held' in r.alert)));
  }
});
