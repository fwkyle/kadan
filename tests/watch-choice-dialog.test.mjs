import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {runWatch} from '../src/watch-runner.mjs';
import {ChoiceDialogWatch, ACCOUNT_USER_ALERT_ID, ACCOUNT_COPY_SAMPLES, CHOICE_DIALOG_CYCLES, writeAccountCopySample}
  from '../src/watch-choice-dialog.mjs';
import {ACCOUNT_COPY_OFF} from '../src/account-copy.mjs';
import {formatAlertBody, itemizedAlert, seedAlertState} from '../src/watch-alert-body.mjs';
import {explainAlertRoute, dedupAlerts} from '../src/watch.mjs';
import * as S from './fixtures/choice-dialog-screens.mjs';

// 사람 선택 창 감시의 순회 단위 시험. 가짜 시계·가짜 바닥·가짜 전송기만 쓴다. 역할 이름은 운영 이름이 아닌 가짜다.
const epoch = Date.parse('2026-12-01T04:00:00Z');
const stamp = minute => new Date(epoch + minute * 60_000).toISOString();
const HOME = process.env.KADAN_HOME;
const W1 = 'qa-worker', W2 = 'qa-worker2', W3 = 'qa-worker3', BOSS = 'qa-boss', TOP = 'qa-top';
const parents = new Map([[W1, BOSS], [W2, BOSS], [W3, BOSS], [BOSS, TOP], [TOP, '@user']]);
const IDLE = '⏺ 결과를 기다립니다.\n\n────────\n❯ \n────────\n  ⏵⏵ bypass permissions on';
const start = (role, panePid, extra = {}) => ({kind: 'start', role, session: `kadan-${role}`, panePid, harness: 'claude', model: 'm', t: stamp(0), ...extra});
const card = (role, extra = {}) => ({id: `task-${role}`, key: `qa/task-${role}`, role, board: 'qa', status: 'assigned', workType: 'execution',
  activity: 'running', activityRole: role, activityAt: stamp(0), at: stamp(0), ...extra});
const dispatch = role => ({kind: 'send', role, session: `kadan-${role}`, taskId: `task-${role}`, executionKey: `qa/task-${role}`, by: BOSS, t: stamp(0)});

// screens: 역할 → (분 → 화면). workers: 발령받은 작업자. copy: 계정 창 키 전송 묶음(없으면 자동 선택 없음).
async function simulate({screens = {}, workers = [W1], cards = null, until = 3, seed = [], copy = null, holdAlerts = () => [], profiles = {}, startExtra = {}, judge = false} = {}) {
  let minute = 0;
  const roles = [...workers, BOSS, TOP];
  const starts = roles.map((role, i) => start(role, i + 1, {...(profiles[role] ? {roleProfile: profiles[role]} : {}), ...startExtra[role]}));
  const entries = [...starts, ...workers.map(dispatch), ...seed];
  const records = [], sent = [], keys = [], notices = [], aiCalls = [];
  const controller = new AbortController();
  await runWatch({signal: controller.signal, intervalMs: 60_000, stallN: 2, stallAfterMs: 300_000, idleMs: 15 * 60_000,
    parents, routes: new Map(), superRole: TOP, now: () => epoch + minute * 60_000, userNotify: true,
    floor: {name: 'fake', list: () => starts.map(s => ({session: s.session, pid: s.panePid})),
      read: session => (screens[session.slice(6)] ?? (() => IDLE))(minute), alive: () => true},
    readEntries: () => entries, readCards: () => cards ?? workers.map(role => card(role)), readWorks: () => [],
    resume429: (role, text) => keys.push(['resume429', role, text]),
    sendQueueEnter: role => keys.push(['queue-enter', role]),
    sendAlert: (role, message) => sent.push({role, message}),
    sendNudge: (role, message) => keys.push(['nudge', role, message]),
    accountCopy: copy,
    ...(judge ? {judgeCmd: 'fake', judgeCooldownMs: 60_000,
      ai: {reports: {retire: () => {}}, run: args => { aiCalls.push([args.source, args.role]); return {ok: true}; }}} : {}),
    holdTracker: {beginCycle() {}, endCycle() {}, isHeld: () => false, alerts: () => holdAlerts(minute)},
    record: e => { records.push({...e, minute}); entries.push({...e, t: stamp(minute)}); },
    spawn: (cmd, args) => { if (cmd === 'osascript') notices.push(args.join(' ')); return {status: 0, stdout: ''}; },
    print: () => {},
    sleep: async () => { if (++minute >= until) controller.abort(); }});
  const alerts = records.filter(e => e.kind === 'alert' && e.alertKind === '선택창' && !e.resolved);
  return {records, alerts, sent, keys, notices, entries, aiCalls,
    opened: id => alerts.filter(a => a.id.startsWith(id)),
    others: records.filter(e => e.kind === 'alert' && e.alertKind !== '선택창' && !e.resolved)};
}
const accountId = role => `choice-dialog:kadan-${role}:account:`;
const genericId = role => `choice-dialog:kadan-${role}:generic:`;

test('계정 창(실측 A·B): 처음 본 주기에 직속 감독 1통 + 사용자 묶음 1통, 그 뒤 같은 창은 다시 알리지 않고 키를 보내지 않는다', async () => {
  for (const screen of [S.ACCOUNT_A, S.ACCOUNT_B]) {
    const r = await simulate({screens: {[W1]: () => screen}, until: 8});
    const own = r.opened(accountId(W1));
    assert.equal(own.length, 1);
    assert.deepEqual([own[0].recipient, own[0].delivered, own[0].minute], [BOSS, true, 0]);
    const user = r.alerts.filter(a => a.id === ACCOUNT_USER_ALERT_ID);
    assert.equal(user.length, 1);
    assert.deepEqual([user[0].recipient, user[0].delivered, user[0].minute, user[0].dialogRoles], ['@user', true, 0, [W1]]);
    assert.equal(r.notices.length, 1);
    // 감시기가 그 창에 넣은 것이 없다: 재개·큐 Enter·넛지·그 역할로 가는 경보 모두 0.
    assert.deepEqual(r.keys, []);
    assert.deepEqual(r.sent.filter(m => m.role === W1), []);
    // 같은 화면을 정체·멈춤·감시AI 경로로 다시 알리지 않는다(8주기 = 멈춤 4분·정체 5분을 넘긴다).
    assert.deepEqual(r.others.filter(a => a.session === `kadan-${W1}`), []);
    // 알림에 계정 주소(자리표시자 포함)가 실리지 않는다.
    for (const text of [...r.sent.map(m => m.message), ...r.notices]) assert.doesNotMatch(text, /<계정|@[a-z]/u);
    assert.match(r.sent[0].message, /Claude 계정 창에서 멈춤 kadan-qa-worker/u);
    assert.match(r.sent[0].message, /우편·지시를 보내지 말 것/u);
    assert.doesNotMatch(r.sent[0].message, /refresh --nudge/u);
  }
});

test('일반 선택 창: 1주기만 보이면 경보 없음, 같은 지문이 2주기면 직속 감독에게만 1통', async () => {
  const brief = await simulate({screens: {[W1]: minute => (minute === 0 ? S.genericDialog() : IDLE)}});
  assert.deepEqual(brief.alerts, []);
  const moved = await simulate({screens: {[W1]: minute => S.genericDialog({marked: minute % 3})}});
  assert.deepEqual(moved.alerts, [], '❯가 주기마다 움직이면(사람이 고르는 중) 같은 창이 아니다');
  const stuck = await simulate({screens: {[W1]: () => S.genericDialog()}, until: 8});
  assert.equal(stuck.alerts.length, 1);
  assert.deepEqual([stuck.alerts[0].recipient, stuck.alerts[0].minute, stuck.alerts[0].id.startsWith(genericId(W1))], [BOSS, 1, true]);
  assert.deepEqual(stuck.notices, [], '일반 선택 창은 사용자에게 알리지 않는다');
  assert.deepEqual(stuck.keys, []);
  assert.deepEqual(stuck.others.filter(a => a.session === `kadan-${W1}`), []);
  assert.match(stuck.sent[0].message, /선택 창에서 멈춤 kadan-qa-worker \(같은 선택 창 2주기째/u);
});

test('이중 경보 금지: 선택 창으로 잡힌 역할은 감시AI(정체·진행 점검)를 부르지 않는다', async () => {
  // 대조: 같은 길이로 멈춘 보통 화면(입력창에 글이 남아 멈춤 판정이 아닌 화면)은 감시AI가 본다.
  const STUCK = '⏺ 도구 결과를 기다립니다.\n\n────────\n❯ 쓰다 만 글\n────────';
  const plain = await simulate({screens: {[W1]: () => STUCK}, until: 12, judge: true});
  assert.ok(plain.aiCalls.some(([, role]) => role === W1), '대조 화면은 감시AI가 불린다');
  for (const screen of [S.ACCOUNT_A, S.genericDialog()]) {
    const r = await simulate({screens: {[W1]: () => screen}, until: 12, judge: true});
    assert.deepEqual(r.aiCalls.filter(([, role]) => role === W1), []);
    assert.deepEqual(r.others.filter(a => a.session === `kadan-${W1}`), []);
  }
});

test('오탐 없음: 인용한 작업자·감독 화면, 일하는 중, 코드 인용, 고른 뒤 입력창이 다시 나온 화면', async () => {
  const worker = {작업자인용: S.QUOTED_IN_WORKER, 일하는중: S.WORKING, 코드인용: S.FENCED, 고른뒤: S.ACCOUNT_THEN_COMPOSER, 한도메뉴: S.LIMIT_MENU, 신뢰창: S.TRUST_PROMPT};
  for (const [name, screen] of Object.entries(worker)) {
    const r = await simulate({screens: {[W1]: () => screen}});
    assert.deepEqual(r.alerts, [], name);
    assert.deepEqual(r.records.filter(e => e.kind === 'account-copy'), [], name);
  }
  const boss = await simulate({screens: {[BOSS]: () => S.QUOTED_IN_SUPERVISOR}});
  assert.deepEqual(boss.alerts, []);
});

test('동시 다발: 같은 주기에 여러 역할이 계정 창이면 사용자 알림은 1통이고 역할별 경보는 감독에게 간다', async () => {
  const dialog = () => S.ACCOUNT_A;
  const r = await simulate({workers: [W1, W2, W3], screens: {[W1]: dialog, [W2]: dialog, [W3]: dialog}, until: 5});
  const user = r.alerts.filter(a => a.id === ACCOUNT_USER_ALERT_ID);
  assert.equal(user.length, 1);
  assert.deepEqual(user[0].dialogRoles, [W1, W2, W3]);
  assert.equal(r.notices.length, 1);
  assert.match(r.notices[0], /Claude 계정 창에서 멈춘 역할 3개: qa-worker, qa-worker2, qa-worker3/u);
  for (const role of [W1, W2, W3]) assert.deepEqual(r.opened(accountId(role)).map(a => a.recipient), [BOSS], role);
});

test('사용자 묶음은 멈춘 역할이 새로 늘 때만 다시 알린다(줄어든 것은 알리지 않는다)', () => {
  const bundle = roles => ({id: ACCOUNT_USER_ALERT_ID, kind: '선택창', level: 'AMBER', dialog: 'account-user', dialogRoles: roles});
  assert.equal(dedupAlerts([bundle([W1])], [bundle([W1, W2])]).notify.length, 1);
  assert.equal(dedupAlerts([bundle([W1, W2])], [bundle([W1])]).notify.length, 0);
  assert.equal(dedupAlerts([bundle([W1, W2])], [bundle([W2, W1])]).notify.length, 0);
  assert.equal(explainAlertRoute(bundle([W1]), new Map(), [`kadan-${TOP}`], TOP, parents).recipient, '@user');
});

test('경보를 받을 감독이 선택 창에 걸려 있으면 그 창에 넣지 않고 다음 상위로, 끝까지 없으면 사용자 묶음에 담는다', async () => {
  const dialog = () => S.ACCOUNT_A;
  const boss = await simulate({screens: {[W1]: dialog, [BOSS]: dialog}});
  assert.deepEqual(boss.opened(accountId(W1)).map(a => a.recipient), [TOP]);
  assert.deepEqual(boss.opened(accountId(BOSS)).map(a => a.recipient), [TOP]);
  assert.deepEqual(boss.sent.filter(m => m.role === BOSS), []);
  assert.deepEqual(boss.alerts.find(a => a.id === ACCOUNT_USER_ALERT_ID).dialogRoles, [BOSS, W1]);
  // 최상위(슈퍼감독)까지 계정 창이면: 그 창에도 넣지 않는다. 슈퍼감독은 역할별 경보 없이 묶음에만 담기고, 받을 창이 없는
  // 다른 역할별 경보도 따로 보내지 않아 묶음 1통뿐이다.
  const all = await simulate({screens: {[W1]: dialog, [BOSS]: dialog, [TOP]: dialog}});
  assert.deepEqual(all.sent, []);
  assert.equal(all.notices.length, 1);
  assert.deepEqual(all.opened(accountId(TOP)), [], '슈퍼감독은 역할별 경보가 없다');
  assert.deepEqual(all.alerts.find(a => a.id === ACCOUNT_USER_ALERT_ID).dialogRoles, [BOSS, TOP, W1]);
  assert.deepEqual(all.opened(accountId(W1)).map(a => [a.recipient, a.delivered, a.route.basis]), [[null, false, 'account-user-bundle']]);
});

// 슈퍼감독·비서(2026-12-03): 계정 창만 다룬다. 세 꼴 — 프로필 슈퍼감독, 프로필 기록 없는 최상위(위치), 프로필 비서(claude 실행기).
const EXCLUDED = [
  ['프로필 슈퍼감독', BOSS, {[BOSS]: 'super'}],
  ['최상위 슈퍼감독', TOP, {}],
  ['비서', BOSS, {[BOSS]: 'secretary'}],
  // 자유 세션(solo, 2026-12-23): 사람이 직접 쓰는 창이라 일반 선택 창 경보만 빠진다. 계정 창 자동 선택과 사용자 묶음은 같다.
  ['자유 세션(solo)', BOSS, {[BOSS]: 'solo'}],
];

test('슈퍼감독·비서의 일반 선택 창은 판정 대상이 아니다: 주기가 이어져도 경보·키 없음', async () => {
  for (const [name, role, profiles] of EXCLUDED) {
    const claude = fakeClaude([role]);
    const r = await simulate({screens: {[role]: () => S.genericDialog()}, profiles, copy: claude.copy, until: CHOICE_DIALOG_CYCLES + 4});
    assert.deepEqual(r.alerts, [], name);
    assert.deepEqual(claude.panes.get(role).keys, [], name);
    assert.deepEqual(r.keys, [], name);
    assert.deepEqual(r.records.filter(e => e.kind === 'account-copy'), [], name);
    assert.deepEqual(r.sent.filter(m => /선택 창/u.test(m.message)), [], name);
  }
});

test('슈퍼감독·비서의 계정 창도 자동 선택한다: 같은 키 순서, 시도 줄 + accepted, 알림 없음', async () => {
  for (const [name, role, profiles] of EXCLUDED) {
    const claude = fakeClaude([role]);
    const r = await simulate({screens: {[role]: claude.screens[role]}, profiles, copy: claude.copy});
    assert.deepEqual(claude.panes.get(role).keys, ['Down', 'Down', 'Enter', 'Up', 'Enter'], name);
    assert.deepEqual(claude.panes.get(role).entered, [COPY, 'Continue'], name);
    const rows = r.records.filter(e => e.kind === 'account-copy');
    assert.deepEqual(rows.map(e => [e.role, e.session, e.phase ?? e.result]),
      [[role, `kadan-${role}`, 'attempt'], [role, `kadan-${role}`, 'accepted']], name);
    assert.deepEqual([r.alerts, r.sent, r.notices], [[], [], []], name);
  }
});

test('슈퍼감독·비서의 계정 창 자동 선택이 안 되면(꺼짐·실패) 사용자 묶음 1통뿐: 역할별 경보·재발송·퇴역 없음', async t => {
  const off = path.join(HOME, ACCOUNT_COPY_OFF);
  t.after(() => fs.rmSync(off, {force: true}));
  for (const outcome of ['skipped:switch-off', 'failed:enter-ignored']) {
    for (const [kind, role, profiles] of EXCLUDED) {
      const name = `${kind} ${outcome}`;
      const claude = fakeClaude([role]);
      if (outcome === 'skipped:switch-off') fs.writeFileSync(off, '');
      else {
        fs.rmSync(off, {force: true});
        const key = claude.copy.key;
        claude.copy.key = (r, keyName, pid, verify) => {
          if (keyName === 'Enter') { verify(); claude.panes.get(r).keys.push(keyName); return; }
          key(r, keyName, pid, verify);
        };
      }
      // 20주기: 정체 5분·놀고 있음 15분을 넘겨도 그 역할의 같은 화면을 다른 길로 알리지 않는다(발령받은 작업자의 경보는 따로다).
      const r = await simulate({screens: {[role]: claude.screens[role]}, profiles, copy: claude.copy, until: 20});
      assert.deepEqual(r.records.filter(e => e.kind === 'account-copy' && e.result).map(e => `${e.result}:${e.reason}`), [outcome], name);
      assert.deepEqual(r.alerts.map(a => [a.id, a.recipient, a.delivered, a.minute, a.dialogRoles]),
        [[ACCOUNT_USER_ALERT_ID, '@user', true, 0, [role]]], name);
      assert.equal(r.notices.length, 1, name);
      assert.deepEqual(r.sent.filter(m => m.role === role || m.message.includes(`kadan-${role} `)), [], name);
      assert.deepEqual(r.sent.filter(m => /계정 창|선택 창/u.test(m.message)), [], name);
      assert.deepEqual(r.keys.filter(k => k[1] === role), [], name);
      assert.deepEqual(r.records.filter(e => e.kind === 'alert' && e.id.startsWith('choice-dialog:') && e.resolved), [], name);
      assert.deepEqual(r.records.filter(e => e.kind === 'alert' && e.alertKind === '감시제외'), [], name);
      assert.deepEqual(r.others.filter(a => a.session === `kadan-${role}`), [], name);
    }
  }
});

test('슈퍼감독·비서의 계정 창: 자동 행동 보류 중이면 누르지 않고 묶음만, 보류가 풀리면 누른다', async () => {
  const claude = fakeClaude([BOSS]);
  const watch = new ChoiceDialogWatch({copy: claude.copy, home: HOME, sleep: async () => {}});
  const observations = () => new Map([[`kadan-${BOSS}`, {role: BOSS, alive: true, pid: 1, expectedPid: 1, harness: 'claude',
    screen: claude.screens[BOSS](0), startedAt: stamp(0)}]]);
  let previous = [], notified = [];
  for (let cycle = 0; cycle < 4; cycle++) {
    const out = await watch.tick({observations: observations(), autoAllowed: false, excluded: () => true});
    assert.deepEqual(out.alerts.map(a => [a.id, a.session, a.dialogRoles]), [[ACCOUNT_USER_ALERT_ID, undefined, [BOSS]]]);
    assert.deepEqual([...out.handled], [`kadan-${BOSS}`]);
    notified = notified.concat(dedupAlerts(previous, out.alerts).notify);
    previous = out.alerts;
  }
  assert.equal(notified.length, 1);
  assert.deepEqual(claude.panes.get(BOSS).keys, []);
  const resumed = await watch.tick({observations: observations(), excluded: () => true});
  assert.deepEqual(resumed.alerts, []);
  assert.equal(claude.panes.get(BOSS).keys.length, 5);
});

test('대기 표시로 감시 범위에서 빠진 작업자의 계정 창도 본다: 3주기 동안 경보는 한 번뿐이다', async () => {
  const waiting = card(W1, {activity: 'waiting', activityAt: stamp(0), noteKind: 'progress', note: '결과 대기', by: W1});
  const r = await simulate({screens: {[W1]: () => S.ACCOUNT_A}, cards: [waiting], until: 4});
  assert.deepEqual(r.opened(accountId(W1)).map(a => [a.recipient, a.minute]), [[BOSS, 0]]);
  assert.deepEqual(r.records.filter(e => e.kind === 'alert' && e.alertKind === '감시제외'), []);
  // 발령이 없는(감시 범위 밖) 역할의 일반 선택 창도 같다.
  const idle = await simulate({workers: [], screens: {[BOSS]: () => S.genericDialog()}, until: 4});
  assert.deepEqual(idle.opened(genericId(BOSS)).map(a => [a.recipient, a.minute]), [[TOP, 1]]);
});

test('감시기 재시작: 열려 있던 선택 창 경보(일반·계정·사용자 묶음)를 다시 알리지 않는다', async () => {
  const first = await simulate({workers: [W1, W2], screens: {[W1]: () => S.genericDialog(), [W2]: () => S.ACCOUNT_A}});
  assert.equal(first.alerts.length, 3);
  const seed = first.records.filter(e => e.kind === 'alert').map(e => ({...e, t: stamp(0)}));
  assert.deepEqual(seedAlertState(seed).active.find(a => a.id === ACCOUNT_USER_ALERT_ID).dialogRoles, [W2]);
  const again = await simulate({workers: [W1, W2], screens: {[W1]: () => S.genericDialog(), [W2]: () => S.ACCOUNT_A}, seed});
  assert.deepEqual(again.alerts, []);
  assert.deepEqual(again.records.filter(e => e.kind === 'alert' && e.resolved), []);
  assert.deepEqual(again.sent, []);
});

test('선택 창 경보가 열린 역할의 알림밀림은 겹쳐 알리지 않고, 경보가 없는 역할의 밀림은 그대로 사용자에게 간다', async () => {
  const held = role => ({id: `notify-held:${role}`, kind: '알림밀림', level: 'AMBER', role, holdCount: 3, holdCode: 'KADAN_CHOICE_DIALOG', heldSince: stamp(0)});
  const r = await simulate({screens: {[W1]: () => S.ACCOUNT_A}, holdAlerts: () => [held(W1), held(TOP)]});
  const pushed = r.records.filter(e => e.kind === 'alert' && e.alertKind === '알림밀림');
  assert.deepEqual(pushed.map(e => [e.role, e.recipient]), [[TOP, '@user']]);
  assert.match(formatAlertBody(held(TOP)), /사람 선택 창에 멈춰 있어 닫힐 때까지 넣지 않음/u);
  assert.match(formatAlertBody({...held(TOP), holdCode: 'KADAN_HUMAN_ACTIVE'}), /입력 보호 없이 넣음/u);
});

// ---- 계정 창 자동 선택 ----
const COPY = `Copy to ${S.NOW} and continue`;
// 역할별 가짜 Claude 화면(계정 창 → 확인 창 → 일하는 화면). floor.read와 copy.read가 같은 상태를 본다.
function fakeClaude(roles, {reopenAt = null, reopenPlan = null, confirmScreen = null, doneScreen = null, started = S.STARTED, now = S.NOW} = {}) {
  const panes = new Map(roles.map(role => [role, {stage: 'account', marked: 0, confirmMarked: 1, started, now, keys: [], entered: []}]));
  const screenOf = role => {
    const p = panes.get(role);
    if (p.stage === 'account') return S.accountDialog({marked: p.marked, started: p.started, now: p.now});
    if (p.stage === 'confirm') return confirmScreen ?? S.copyConfirm({marked: p.confirmMarked, account: p.now});
    return doneScreen ?? IDLE;
  };
  const copy = {
    sleep: async () => {}, read: role => screenOf(role), paneLive: () => true,
    key: (role, name, pid, verify) => {
      const p = panes.get(role);
      verify();
      p.keys.push(name);
      const list = p.stage === 'account' ? ['Exit Claude Code', 'Change login', `Copy to ${p.now} and continue`] : p.stage === 'confirm' ? ['Continue', 'Go Back'] : null;
      if (!list) return;
      const at = p.stage === 'account' ? 'marked' : 'confirmMarked';
      if (name === 'Down') p[at] = Math.min(list.length - 1, p[at] + 1);
      else if (name === 'Up') p[at] = Math.max(0, p[at] - 1);
      else { p.entered.push(list[p[at]]); p.stage = p.stage === 'account' ? 'confirm' : 'done'; }
    },
  };
  const screens = Object.fromEntries(roles.map(role => [role, minute => {
    const p = panes.get(role);
    const planned = reopenPlan?.find(step => step.at === minute);
    if (planned && (p.stage === 'done' || planned.force)) {
      Object.assign(p, {stage: 'account', marked: 0, confirmMarked: 1, started: planned.started, now: planned.now});
    } else if (reopenAt != null && minute === reopenAt && p.stage === 'done') {
      Object.assign(p, {stage: 'account', marked: 0, confirmMarked: 1});
    }
    return screenOf(role);
  }]));
  return {panes, copy, screens};
}

test('자동 선택 성공: 키는 Down·Down·Enter·Up·Enter, 알림은 없고 원장에 시도 줄과 결과 줄만 남는다', async () => {
  const claude = fakeClaude([W1, W2]);
  const r = await simulate({workers: [W1, W2], screens: claude.screens, copy: claude.copy});
  assert.deepEqual(r.alerts, []);
  assert.deepEqual(r.sent, []);
  assert.deepEqual(r.notices, []);
  for (const role of [W1, W2]) {
    assert.deepEqual(claude.panes.get(role).keys, ['Down', 'Down', 'Enter', 'Up', 'Enter'], role);
    assert.deepEqual(claude.panes.get(role).entered, [COPY, 'Continue'], role);
    const rows = r.records.filter(e => e.kind === 'account-copy' && e.role === role);
    assert.deepEqual(rows.map(e => e.phase ?? e.result), ['attempt', 'accepted']);
    const done = rows[1];
    assert.deepEqual([done.by, done.session, done.reason, done.keys.length, done.from, done.to, done.startedAt], ['watch', `kadan-${role}`, 'copy-continue', 5, S.STARTED, S.NOW, stamp(0)]);
    // 화면 표본은 원장 홈의 진단 폴더에만 남고, 원장에는 경로만 있다.
    assert.ok(done.screenLog.startsWith(path.join(HOME, 'diagnostics', 'account-copy')));
    assert.match(fs.readFileSync(done.screenLog, 'utf8'), /===== account[\s\S]*===== confirm[\s\S]*Copy this session to/u);
  }
});

test('세대당 1회: 같은 세대에 계정 창이 다시 뜨면 누르지 않고 알린다', async () => {
  const claude = fakeClaude([W1], {reopenAt: 2});
  const r = await simulate({screens: claude.screens, copy: claude.copy, until: 5});
  assert.equal(claude.panes.get(W1).keys.length, 5, '첫 번째 창에서 누른 5개뿐이다');
  assert.equal(r.records.filter(e => e.kind === 'account-copy').length, 2);
  const own = r.opened(accountId(W1));
  assert.deepEqual(own.map(a => [a.recipient, a.minute, a.copyReason]), [[BOSS, 2, 'already-attempted']]);
  assert.match(r.sent[0].message, /자동 선택 안 함: 이 세션에서 이미 한 번 자동 선택함/u);
});

test('세대당 1회는 감시기 메모리가 지킨다: 원장 기록을 못 남겼어도(기록 실패) 같은 세대는 다시 누르지 않는다', async () => {
  const claude = fakeClaude([W1]);
  let records = 0;
  const watch = new ChoiceDialogWatch({copy: claude.copy, home: HOME, sleep: async () => {},
    record: e => { records += 1; if (e.result) throw new Error('database is locked'); }});
  const seen = () => new Map([[`kadan-${W1}`, {role: W1, alive: true, pid: 1, expectedPid: 1, harness: 'claude', screen: claude.screens[W1](0), startedAt: stamp(0)}]]);
  assert.deepEqual((await watch.tick({observations: seen(), entries: []})).alerts, []);
  assert.equal(claude.panes.get(W1).keys.length, 5);
  // 같은 세대에 창이 다시 떴다. 원장(entries)에는 결과 줄이 없지만 메모리가 그 1회를 기억한다.
  Object.assign(claude.panes.get(W1), {stage: 'account', marked: 0, confirmMarked: 1});
  const again = await watch.tick({observations: seen(), entries: []});
  assert.equal(claude.panes.get(W1).keys.length, 5);
  assert.deepEqual(again.alerts.map(a => a.copy?.reason), ['already-attempted', undefined]);
  // 세대가 바뀌면(다시 띄운 세션) 새로 1회다.
  const next = new Map([[`kadan-${W1}`, {...seen().get(`kadan-${W1}`), pid: 9, expectedPid: 9, startedAt: stamp(5)}]]);
  await watch.tick({observations: next, entries: []});
  assert.equal(claude.panes.get(W1).keys.length, 10);
  assert.ok(records >= 4);
});

test('세대당 1회는 감시기 재시작을 넘어 지켜진다: 원장에 그 세대의 기록이 있으면 누르지 않는다', async () => {
  const base = {kind: 'account-copy', by: 'watch', role: W1, session: `kadan-${W1}`, pid: 1, startedAt: stamp(0), t: stamp(0)};
  for (const [seed, reason] of [[[{...base, phase: 'attempt'}, {...base, result: 'accepted', reason: 'copy-continue', keys: []}], 'already-attempted'],
    [[{...base, phase: 'attempt'}], 'interrupted'], [[{...base, result: 'skipped', reason: 'human-active', keys: []}], 'human-active']]) {
    const claude = fakeClaude([W1]);
    const r = await simulate({screens: claude.screens, copy: claude.copy, seed});
    assert.deepEqual(claude.panes.get(W1).keys, [], reason);
    assert.deepEqual(r.records.filter(e => e.kind === 'account-copy'), [], reason);
    assert.deepEqual(r.opened(accountId(W1)).map(a => a.copyReason), [reason]);
  }
  // 다른 세대(다시 띄운 세션)의 기록은 이 세대의 1회를 쓰지 않는다.
  const claude = fakeClaude([W1]);
  await simulate({screens: claude.screens, copy: claude.copy, seed: [{...base, startedAt: stamp(-60), result: 'accepted', reason: 'copy-continue', keys: []}]});
  assert.equal(claude.panes.get(W1).keys.length, 5);
});

test('끄기 파일: 누르지 않고 카드 원래 설계대로 직속 감독 + 사용자에게 알린다. 여러 역할·여러 주기에도 기록·알림은 한 번씩이다', async t => {
  const off = path.join(HOME, ACCOUNT_COPY_OFF);
  fs.writeFileSync(off, '');
  t.after(() => fs.rmSync(off, {force: true}));
  const claude = fakeClaude([W1, W2, W3]);
  const r = await simulate({workers: [W1, W2, W3], screens: claude.screens, copy: claude.copy, until: 5});
  for (const role of [W1, W2, W3]) {
    assert.deepEqual(claude.panes.get(role).keys, [], role);
    assert.deepEqual(r.records.filter(e => e.kind === 'account-copy' && e.role === role).map(e => [e.result, e.reason]), [['skipped', 'switch-off']], role);
    assert.deepEqual(r.opened(accountId(role)).map(a => [a.recipient, a.copyReason]), [[BOSS, 'switch-off']], role);
  }
  assert.equal(r.notices.length, 1);
  assert.match(r.sent[0].message, /자동 선택 꺼짐\(account-copy\.off\)/u);
});

test('자동 선택을 하지 않는 경우: claude가 아닌 실행기, 키 묶음 없음(tmux 아님), 자동 행동 보류 중 — 세대를 쓰지 않고 알림만 한다', async () => {
  const watch = (copy) => new ChoiceDialogWatch({copy, home: HOME, record: () => assert.fail('기록 없음'), sleep: async () => {}});
  const seen = harness => new Map([[`kadan-${W1}`, {role: W1, alive: true, pid: 1, expectedPid: 1, harness, screen: S.ACCOUNT_A, startedAt: stamp(0)}]]);
  const claude = fakeClaude([W1]);
  for (const [name, w, harness, autoAllowed] of [['codex', watch(claude.copy), 'codex', true], ['묶음 없음', watch(null), 'claude', true], ['보류', watch(claude.copy), 'claude', false]]) {
    const out = await w.tick({observations: seen(harness), autoAllowed});
    assert.deepEqual(claude.panes.get(W1).keys, [], name);
    assert.deepEqual(out.alerts.map(a => [a.dialog, a.copy]), [['account', undefined], ['account-user', undefined]], name);
    assert.match(formatAlertBody(out.alerts[0]), /자동 선택 안 함\)/u, name);
    assert.equal(w.attempts.size, 0, name);
  }
});

test('자동 선택 실패: 누른 뒤 창이 남으면 더 누르지 않고 직속 감독 + 사용자에게 알린다', async () => {
  const claude = fakeClaude([W1]);
  const key = claude.copy.key;
  // 첫 Enter가 먹지 않는 창: 계정 창이 그대로 남는다.
  claude.copy.key = (role, name, pid, verify) => { if (name === 'Enter') { verify(); claude.panes.get(role).keys.push(name); return; } key(role, name, pid, verify); };
  const r = await simulate({screens: claude.screens, copy: claude.copy, until: 4});
  assert.deepEqual(claude.panes.get(W1).keys, ['Down', 'Down', 'Enter']);
  assert.deepEqual(r.records.filter(e => e.kind === 'account-copy').map(e => e.phase ?? `${e.result}:${e.reason}`), ['attempt', 'failed:enter-ignored']);
  assert.deepEqual(r.opened(accountId(W1)).map(a => [a.recipient, a.copyResult, a.copyReason]), [[BOSS, 'failed', 'enter-ignored']]);
  assert.equal(r.notices.length, 1);
  assert.match(r.sent[0].message, /자동 선택 실패: Enter 뒤에도 계정 창이 그대로임 — 더 누르지 않음/u);
});

test('2단계 확인 창이 모르는 모양이면: 더 누르지 않고 직속 감독 + 사용자에게 알리며 그 화면을 표본으로 남긴다', async () => {
  const UNKNOWN = '  Share this conversation with the new account?\n\n  ❯ Not now\n    Yes, share\n\n  Enter to confirm · Esc to cancel';
  const claude = fakeClaude([W1], {confirmScreen: UNKNOWN});
  const r = await simulate({screens: claude.screens, copy: claude.copy});
  assert.deepEqual(claude.panes.get(W1).keys, ['Down', 'Down', 'Enter']);
  const done = r.records.find(e => e.kind === 'account-copy' && e.result);
  assert.deepEqual([done.result, done.reason], ['failed', 'confirm-unrecognized']);
  // 못 알아본 화면은 글자를 지운 모양으로만 남는다(아는 문구인 바닥 줄은 그대로).
  const sample = fs.readFileSync(done.screenLog, 'utf8');
  assert.match(sample, /===== confirm\n {2}xxxxx xxxx [x ]+\?\n\n {2}❯ xxx xxx\n {4}xxx, xxxxx\n\n {2}Enter to confirm · Esc to cancel/u);
  assert.doesNotMatch(sample, /Share|conversation/u);
  // 계정 창은 사라졌지만(모르는 창이 남음) 실패는 그 주기에 알린다: 직속 감독 1통 + 사용자 묶음 1통.
  assert.deepEqual(r.opened(accountId(W1)).map(a => [a.recipient, a.copyReason, a.minute]), [[BOSS, 'confirm-unrecognized', 0]]);
  assert.equal(r.notices.length, 1);
  assert.match(r.sent[0].message, /자동 선택 실패: 선택지를 고른 뒤 확인 창을 알아보지 못함 — 더 누르지 않음/u);
});

test('이력 조회가 잠금으로 실패한 주기는 확인한 것으로 남기지 않는다: 다음 주기에 다시 읽어 같은 세대를 다시 누르지 않는다', async () => {
  const {createWatchLedgerHandle} = await import('../src/watch-ledger-handle.mjs');
  const claude = fakeClaude([W1]);
  const session = `kadan-${W1}`;
  // 누르다 끊긴 기록(시도 줄만 있음)이 같은 PID·시작 시각에 남아 있다.
  const prior = {kind: 'account-copy', by: 'watch', role: W1, session, pid: 1, startedAt: stamp(0), t: stamp(0),
    phase: 'attempt'};
  let reads = 0;
  const handle = createWatchLedgerHandle({view: 'raw', generation: 1, position: 1, count: 1, states: new Map(), query: {
    kind: (names, range) => {
      reads += 1;
      assert.deepEqual([names, range.key], [['account-copy'], session]);
      if (reads === 1) throw Object.assign(new Error('database is locked'), {code: 'ERR_SQLITE_ERROR', errcode: 5});
      return [prior];
    }}});
  const recorded = [];
  const watch = new ChoiceDialogWatch({copy: claude.copy, home: HOME, sleep: async () => {},
    record: e => recorded.push(e)});
  const seen = () => new Map([[session, {role: W1, alive: true, pid: 1, expectedPid: 1, harness: 'claude',
    screen: claude.screens[W1](0), startedAt: stamp(0)}]]);
  await assert.rejects(watch.tick({observations: seen(), entries: handle, autoAllowed: true}), /database is locked/);
  const out = await watch.tick({observations: seen(), entries: handle, autoAllowed: true});
  assert.deepEqual(claude.panes.get(W1).keys, [], '과거 실패 기록이 있는 세대에 키를 보내지 않는다');
  assert.equal(reads, 2, '실패한 조회 다음 주기에 이력을 다시 읽는다');
  assert.deepEqual(recorded.filter(e => e.kind === 'account-copy'), []);
  assert.deepEqual(out.alerts.filter(a => a.copy).map(a => [a.role, a.copy]),
    [[W1, {result: 'failed', reason: 'interrupted'}]]);
  // 성공한 조회는 세대마다 한 번이다(없었다는 것도 기억한다).
  await watch.tick({observations: seen(), entries: handle, autoAllowed: true});
  assert.equal(reads, 2);
});

test('원장 배열은 세대마다 한 번만 훑는다: 보류 중인 주기마다 다시 훑지 않고, 자동 선택 대상이 아닌 역할은 훑지 않는다', async () => {
  const claude = fakeClaude([W1]);
  let scans = 0;
  const entries = [];
  entries.findLast = (...args) => { scans += 1; return Array.prototype.findLast.apply(entries, args); };
  const seen = harness => new Map([[`kadan-${W1}`, {role: W1, alive: true, pid: 1, expectedPid: 1, harness, screen: S.ACCOUNT_A, startedAt: stamp(0)}]]);
  const held = new ChoiceDialogWatch({copy: claude.copy, home: HOME, sleep: async () => {}});
  for (let i = 0; i < 4; i++) await held.tick({observations: seen('claude'), entries, autoAllowed: false});
  assert.equal(scans, 1);
  const codex = new ChoiceDialogWatch({copy: claude.copy, home: HOME, sleep: async () => {}});
  const none = new ChoiceDialogWatch({copy: null, home: HOME, sleep: async () => {}});
  for (let i = 0; i < 3; i++) { await codex.tick({observations: seen('codex'), entries}); await none.tick({observations: seen('claude'), entries}); }
  assert.equal(scans, 1);
  assert.deepEqual(claude.panes.get(W1).keys, []);
});

test('화면 표본은 상한까지만 쓴다', () => {
  const dir = fs.mkdtempSync(path.join(HOME, 'sample-'));
  const outcome = {result: 'accepted', reason: 'copy-continue', keys: ['Enter'], screens: {account: 'a', confirm: 'b'}};
  const files = Array.from({length: ACCOUNT_COPY_SAMPLES + 2}, (_, i) => writeAccountCopySample(dir, {session: `kadan-r${i}`, at: epoch + i, outcome}));
  assert.equal(files.filter(Boolean).length, ACCOUNT_COPY_SAMPLES);
  assert.equal(fs.statSync(files[0]).mode & 0o777, 0o600);
});

test('경보 본문: 역할 창에 넣는 글과 사용자 묶음', () => {
  const account = {id: 'choice-dialog:kadan-w:account:abc', kind: '선택창', level: 'AMBER', role: 'w', session: 'kadan-w', dialog: 'account',
    line: 'This session belongs to another account', copy: {result: 'skipped', reason: 'copy-account-mismatch'}};
  const items = itemizedAlert(account, '13:00');
  assert.match(items, /^\[감시sh 13:00\] Claude 계정 창에서 멈춤 kadan-w/u);
  assert.match(items, /상태: 선택 창에서 사람 선택 대기/u);
  assert.match(items, /근거: This session belongs to another account; 자동 선택 안 함: Copy 줄의 계정이 지금 로그인 계정과 다름/u);
  const many = {id: ACCOUNT_USER_ALERT_ID, kind: '선택창', dialog: 'account-user', dialogRoles: Array.from({length: 15}, (_, i) => `r${i}`)};
  assert.match(formatAlertBody(many), /역할 15개: r0, .*r11 외 3개/u);
});

test('문서: 흐름 지도·감시 안내·개입 표가 선택 창과 자동 선택의 공유 경고·끄기 파일을 담는다', () => {
  const read = p => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
  const overview = read('docs/watch-overview.md');
  assert.ok(overview.includes('## 사람 선택 창 (`선택창`, 2026-12-01)'));
  assert.ok(overview.includes('자동 선택은 대화 기록·Claude가 읽은 파일을 새 계정에 공유한다. 개인↔회사 계정 전환 때는 `$KADAN_HOME/account-copy.off`를 두어 끈다.'));
  const flows = read('docs/flows.md');
  const row = flows.split('\n').find(line => line.startsWith('| 계정 창 자동 선택 |'));
  for (const text of ['Copy to <지금 계정> and continue', 'Continue', '세대(start 기록)당 1회', 'account-copy.off', '`account-copy`'])
    assert.ok(row?.includes(text), `계정 창 자동 선택 행에 "${text}" 없음`);
  const alert = flows.split('\n').find(line => line.startsWith('| 사람 선택 창 (`선택창`)'));
  for (const text of ['2주기', '직속 감독', '묶어 한 통', 'AI를 부르지 않', 'KADAN_CHOICE_DIALOG'])
    assert.ok(alert?.includes(text), `선택창 행에 "${text}" 없음`);
  const table = read('skills/kadan-super/references/intervention.md');
  for (const id of ['claude-account-switch', 'choice-dialog']) assert.ok(table.includes('`' + id + '`'), id);
});

test('창 문구를 출력한 다른 실행기 화면은 선택 창으로 잡지 않는다: 선택창 경보 없음, 기존 멈춤·정체 감시는 그대로 돈다', async () => {
  const codex = ['• Ran kadan card show qa/exec-1', '  └ 변형 B — 발췌:', ...S.ACCOUNT_B.split('\n').map(line => `    ${line}`), '',
    '• 카드 내용을 확인했습니다.', '', '› Ask Codex to do anything', '', '  gpt-fixture high · ~/Dev/PROJ · main'].join('\n');
  const r = await simulate({screens: {[W1]: () => codex}, until: 8});
  assert.deepEqual(r.alerts, []);
  assert.deepEqual(r.records.filter(e => e.kind === 'account-copy'), []);
  assert.ok(r.others.some(a => a.session === `kadan-${W1}`), '빈 입력창으로 멈춘 화면이라 기존 경보(멈춤·정체)가 난다');
});

test('원칙 E: 계정 창 제목만 보이는 화면(덜 그려짐·확인 창)도 첫 주기에 직속 감독 + 사용자 묶음 1통이고, 주기가 이어져도 다시 보내지 않는다', async () => {
  const titleOnly = () => S.accountDialog().split('\n').slice(0, 2).join('\n');
  const confirmTitle = () => `────────────────\n  Copy this session to ${S.NOW}?`;
  const noOptions = () => S.accountDialog().split('\n').slice(0, 5).join('\n');
  const keys = [];
  // 누르는 쪽이 다시 읽어도 같은 화면이다(모양 모름): 키를 보내지 않고, 원장에 account-copy 줄도 남기지 않는다.
  const copy = {read: role => ({[W1]: titleOnly, [W2]: confirmTitle, [W3]: noOptions})[role](), key: (role, name) => keys.push([role, name]), paneLive: () => true};
  const r = await simulate({workers: [W1, W2, W3], screens: {[W1]: titleOnly, [W2]: confirmTitle, [W3]: noOptions}, until: 6, copy, judge: true});
  assert.deepEqual(keys, []);
  assert.deepEqual(r.keys, []);
  assert.deepEqual(r.records.filter(e => e.kind === 'account-copy'), []);
  const user = r.alerts.filter(a => a.id === ACCOUNT_USER_ALERT_ID);
  assert.deepEqual(user.map(a => [a.recipient, a.minute, a.dialogRoles]), [['@user', 0, [W1, W2, W3]]]);
  assert.equal(r.notices.length, 1);
  assert.doesNotMatch(r.notices[0], /@|<계정/u);
  for (const role of [W1, W2, W3]) {
    assert.deepEqual(r.opened(accountId(role)).map(a => [a.recipient, a.minute]), [[BOSS, 0]], role);
    assert.deepEqual(r.opened(genericId(role)), [], role);
  }
  assert.equal(r.sent.filter(m => /계정 창이 보이지만 모양을 확인하지 못함/u.test(m.message)).length, 3);
  // 같은 화면을 정체·멈춤·감시AI로 다시 알리지 않는다.
  assert.deepEqual(r.others, []);
  assert.deepEqual(r.aiCalls, []);
});

test('안 A 왕복 전환: 같은 세대에서 A→B accepted → B→A accepted → A→B accepted는 허용하고, 직전과 같은 A→B 재발생은 차단한다', async () => {
  const claude = fakeClaude([W1], {
    started: S.STARTED, now: S.NOW,
    reopenPlan: [
      {at: 2, started: S.NOW, now: S.STARTED},
      {at: 4, started: S.STARTED, now: S.NOW},
      {at: 6, started: S.STARTED, now: S.NOW},
    ],
  });
  const r = await simulate({screens: claude.screens, copy: claude.copy, until: 8});
  assert.equal(claude.panes.get(W1).keys.length, 15, 'A→B(5) + B→A(5) + A→B(5), 마지막 같은 A→B는 키 0개');
  assert.deepEqual(claude.panes.get(W1).entered, [
    `Copy to ${S.NOW} and continue`, 'Continue',
    `Copy to ${S.STARTED} and continue`, 'Continue',
    `Copy to ${S.NOW} and continue`, 'Continue',
  ]);
  const doneRows = r.records.filter(e => e.kind === 'account-copy' && e.result);
  assert.deepEqual(doneRows.map(e => [e.result, e.from, e.to]), [
    ['accepted', S.STARTED, S.NOW],
    ['accepted', S.NOW, S.STARTED],
    ['accepted', S.STARTED, S.NOW],
  ]);
  const own = r.opened(accountId(W1));
  assert.deepEqual(own.map(a => [a.recipient, a.minute, a.copyReason]), [[BOSS, 6, 'already-attempted']]);
  assert.equal(r.notices.length, 1);
  assert.match(r.sent[0].message, /자동 선택 안 함: 이 세션에서 이미 한 번 자동 선택함/u);
});

test('안 A 금지 유지: 직전 결과가 failed·skipped이면 같은 세대에서 다른 (from, to) 전환이 떠도 더 누르지 않고 계정 주소도 경보에 싣지 않는다', async () => {
  // 1) 직전 failed(enter-ignored) 뒤 B→A 전환 차단
  const failedClaude = fakeClaude([W1], {reopenPlan: [{at: 2, started: S.NOW, now: S.STARTED, force: true}]});
  const origKey = failedClaude.copy.key;
  failedClaude.copy.key = (role, name, pid, verify) => {
    if (name === 'Enter') { verify(); failedClaude.panes.get(role).keys.push(name); return; }
    origKey(role, name, pid, verify);
  };
  const rFail = await simulate({screens: failedClaude.screens, copy: failedClaude.copy, until: 4});
  assert.deepEqual(failedClaude.panes.get(W1).keys, ['Down', 'Down', 'Enter'], 'B→A 전환에서 추가 키 0개');
  assert.equal(rFail.records.filter(e => e.kind === 'account-copy').length, 2, '첫 시도 attempt+failed만 기록');
  assert.deepEqual(
    rFail.opened(accountId(W1)).map(a => [a.minute, a.copyResult, a.copyReason]),
    [[0, 'failed', 'enter-ignored'], [2, 'failed', 'enter-ignored']],
    'A→B(minute 0)와 B→A(minute 2) 모두 직전 failed 사유로 경보되고 추가 키 없음',
  );
  for (const text of [...rFail.sent.map(m => m.message), ...rFail.notices]) assert.doesNotMatch(text, /<계정/u);

  // 2) 직전 skipped(not-account-login) 뒤 다른 (from, to) 전환 차단 + alert.copy에 from/to 미노출 확인
  const apiKeyScreen = S.accountDialog({started: S.STARTED, now: S.NOW, nowLine: `  Using API key ${S.NOW}`});
  let currentScreen = apiKeyScreen;
  const skippedKeys = [];
  const watch = new ChoiceDialogWatch({
    copy: {sleep: async () => {}, read: () => currentScreen, paneLive: () => true, key: (role, name) => skippedKeys.push(name)},
    home: HOME, sleep: async () => {},
  });
  const obs = screen => new Map([[`kadan-${W1}`, {role: W1, alive: true, pid: 1, expectedPid: 1, harness: 'claude', screen, startedAt: stamp(0)}]]);
  const first = await watch.tick({observations: obs(currentScreen), entries: []});
  assert.deepEqual(first.alerts[0].copy, {result: 'skipped', reason: 'not-account-login'});
  currentScreen = S.accountDialog({started: S.NOW, now: S.STARTED});
  const second = await watch.tick({observations: obs(currentScreen), entries: []});
  assert.deepEqual(skippedKeys, []);
  assert.deepEqual(second.alerts[0].copy, {result: 'skipped', reason: 'not-account-login'});
  assert.equal('from' in second.alerts[0].copy, false);
  assert.equal('to' in second.alerts[0].copy, false);
});

test('안 A 감시기 재시작 복원: 원장의 from·to를 함께 복원해 다른 전환은 허용하고, 같은 전환·from/to 누락 옛 기록·interrupted·result-unconfirmed 아닌 failed·skipped는 차단한다', async () => {
  const base = {kind: 'account-copy', by: 'watch', role: W1, session: `kadan-${W1}`, pid: 1, startedAt: stamp(0), t: stamp(0)};

  // 1) 원장 마지막 기록이 accepted(A→B)이고 재시작 뒤 B→A가 뜨면 허용
  const allowed = fakeClaude([W1], {started: S.NOW, now: S.STARTED});
  const rOk = await simulate({
    screens: allowed.screens, copy: allowed.copy,
    seed: [{...base, phase: 'attempt'}, {...base, result: 'accepted', reason: 'copy-continue', from: S.STARTED, to: S.NOW, keys: ['Enter']}],
  });
  assert.equal(allowed.panes.get(W1).keys.length, 5);
  assert.deepEqual(rOk.alerts, []);
  const added = rOk.records.filter(e => e.kind === 'account-copy' && e.result);
  assert.deepEqual(added.map(e => [e.result, e.from, e.to]), [['accepted', S.NOW, S.STARTED]]);

  // 2) 원장 마지막 기록이 accepted(A→B)이고 재시작 뒤 같은 A→B가 뜨면 차단(already-attempted)
  const samePair = fakeClaude([W1], {started: S.STARTED, now: S.NOW});
  const rSame = await simulate({
    screens: samePair.screens, copy: samePair.copy,
    seed: [{...base, phase: 'attempt'}, {...base, result: 'accepted', reason: 'copy-continue', from: S.STARTED, to: S.NOW, keys: ['Enter']}],
  });
  assert.deepEqual(samePair.panes.get(W1).keys, []);
  assert.deepEqual(rSame.opened(accountId(W1)).map(a => a.copyReason), ['already-attempted']);

  // 3) 옛 accepted 기록(from/to 없음)·interrupted(시도 줄만)·failed·skipped는 다른 B→A가 떠도 모두 차단
  const blockedSeeds = [
    [[{...base, result: 'accepted', reason: 'copy-continue', keys: []}], 'already-attempted'],
    [[{...base, result: 'accepted', reason: 'copy-continue', from: S.STARTED, to: S.NOW, keys: []}, {...base, phase: 'attempt'}], 'interrupted'],
    [[{...base, result: 'failed', reason: 'enter-ignored', from: S.STARTED, to: S.NOW, keys: ['Enter']}], 'enter-ignored'],
    [[{...base, result: 'failed', reason: 'prompt-remains', from: S.STARTED, to: S.NOW, keys: ['Enter']}], 'prompt-remains'],
    [[{...base, result: 'skipped', reason: 'switch-off', from: S.STARTED, to: S.NOW, keys: []}], 'switch-off'],
  ];
  for (const [seed, reason] of blockedSeeds) {
    const blocked = fakeClaude([W1], {started: S.NOW, now: S.STARTED});
    const r = await simulate({screens: blocked.screens, copy: blocked.copy, seed});
    assert.deepEqual(blocked.panes.get(W1).keys, [], reason);
    assert.deepEqual(r.records.filter(e => e.kind === 'account-copy'), [], reason);
    assert.deepEqual(r.opened(accountId(W1)).map(a => a.copyReason), [reason], reason);
  }
});

test('안 A 경계: 관찰 화면은 B→A였으나 누르기 직전 다시 읽은 화면이 직전 accepted와 같은 A→B면 키 없이 already-attempted이고 기존 accepted 상태를 유지한다', async () => {
  const claude = fakeClaude([W1], {started: S.STARTED, now: S.NOW});
  const recorded = [];
  const watch = new ChoiceDialogWatch({copy: claude.copy, home: HOME, sleep: async () => {}, record: e => recorded.push(e)});
  const obs = screen => new Map([[`kadan-${W1}`, {role: W1, alive: true, pid: 1, expectedPid: 1, harness: 'claude', screen, startedAt: stamp(0)}]]);

  // 1차 A→B 성공
  assert.deepEqual((await watch.tick({observations: obs(claude.screens[W1](0)), entries: []})).alerts, []);
  assert.equal(claude.panes.get(W1).keys.length, 5);

  // TOCTOU: 관찰은 B→A였지만 copy.read()는 아직 A→B를 돌려줌
  Object.assign(claude.panes.get(W1), {stage: 'account', marked: 0, confirmMarked: 1, started: S.STARTED, now: S.NOW});
  const race = await watch.tick({observations: obs(S.accountDialog({started: S.NOW, now: S.STARTED})), entries: []});
  assert.equal(claude.panes.get(W1).keys.length, 5, '키를 보내지 않는다');
  assert.equal(recorded.length, 2, '새 원장 줄을 쓰지 않는다');
  assert.deepEqual(race.alerts[0].copy, {result: 'skipped', reason: 'already-attempted'});

  // 보류(autoAllowed: false) 중 B→A가 떠도 직전 accepted 상태를 덮어쓰지 않는다
  Object.assign(claude.panes.get(W1), {stage: 'account', marked: 0, confirmMarked: 1, started: S.NOW, now: S.STARTED});
  const held = await watch.tick({observations: obs(claude.screens[W1](0)), entries: [], autoAllowed: false});
  assert.equal(claude.panes.get(W1).keys.length, 5);
  assert.equal(held.alerts[0].copy, undefined);

  // 보류가 풀린 뒤 실제 B→A는 정상 자동 선택된다
  const resumed = await watch.tick({observations: obs(claude.screens[W1](0)), entries: [], autoAllowed: true});
  assert.deepEqual(resumed.alerts, []);
  assert.equal(claude.panes.get(W1).keys.length, 10);
});

// ---- result-unconfirmed는 "모름"(2026-12-03): 다음 계정 전환(다른 from·to)에서 1회 다시 시도한다 ----
const UNCONFIRMED_AFTER = '⏺ 복사를 준비합니다.\n  계속되는 글';

test('result-unconfirmed 뒤 다른 (from, to) 전환은 1회 다시 시도하고, 같은 (from, to) 재발생은 차단한다', async () => {
  const claude = fakeClaude([W1], {
    started: S.STARTED, now: S.NOW, doneScreen: UNCONFIRMED_AFTER,
    reopenPlan: [
      {at: 2, started: S.NOW, now: S.STARTED},
      {at: 4, started: S.NOW, now: S.STARTED},
    ],
  });
  const r = await simulate({screens: claude.screens, copy: claude.copy, until: 6});
  assert.equal(claude.panes.get(W1).keys.length, 10, 'A→B(5) + B→A(5), 마지막 같은 B→A는 키 0개');
  const doneRows = r.records.filter(e => e.kind === 'account-copy' && e.result);
  assert.deepEqual(doneRows.map(e => [e.result, e.reason, e.from, e.to]), [
    ['failed', 'result-unconfirmed', S.STARTED, S.NOW],
    ['failed', 'result-unconfirmed', S.NOW, S.STARTED],
  ], '원장 모양은 그대로(failed/result-unconfirmed)');
  assert.deepEqual(r.opened(accountId(W1)).map(a => [a.minute, a.copyResult, a.copyReason]), [
    [0, 'failed', 'result-unconfirmed'], [2, 'failed', 'result-unconfirmed'], [4, 'failed', 'result-unconfirmed'],
  ], '남은 진짜 "모름"은 지금처럼 알린다(문구·행선지 그대로)');
  for (const text of [...r.sent.map(m => m.message), ...r.notices]) assert.doesNotMatch(text, /<계정/u);
});

test('result-unconfirmed 기록은 감시기 재시작(원장 복원) 뒤에도 같다: 다른 전환은 1회 시도, 같은 전환·다른 failed 이유는 차단', async () => {
  const base = {kind: 'account-copy', by: 'watch', role: W1, session: `kadan-${W1}`, pid: 1, startedAt: stamp(0), t: stamp(0)};
  const unconfirmed = {...base, result: 'failed', reason: 'result-unconfirmed', from: S.STARTED, to: S.NOW, keys: ['Enter']};

  // 새 전환(B→A): 원장에 이주 없이 그대로 읽혀 5키 시도
  const allowed = fakeClaude([W1], {started: S.NOW, now: S.STARTED});
  const rOk = await simulate({screens: allowed.screens, copy: allowed.copy, seed: [{...base, phase: 'attempt'}, unconfirmed]});
  assert.equal(allowed.panes.get(W1).keys.length, 5);
  assert.deepEqual(rOk.alerts, []);
  assert.deepEqual(rOk.records.filter(e => e.kind === 'account-copy' && e.result).map(e => [e.result, e.reason, e.from, e.to]),
    [['accepted', 'copy-continue', S.NOW, S.STARTED]]);

  // 같은 전환(A→B) 재발생: 누르지 않고 기록한 이유 그대로 알린다
  const same = fakeClaude([W1], {started: S.STARTED, now: S.NOW});
  const rSame = await simulate({screens: same.screens, copy: same.copy, seed: [{...base, phase: 'attempt'}, unconfirmed]});
  assert.deepEqual(same.panes.get(W1).keys, []);
  assert.deepEqual(rSame.opened(accountId(W1)).map(a => a.copyReason), ['result-unconfirmed']);

  // from/to 없는 옛 result-unconfirmed 줄은 비교할 쌍이 없어 그대로 차단한다
  const old = fakeClaude([W1], {started: S.NOW, now: S.STARTED});
  const rOld = await simulate({screens: old.screens, copy: old.copy,
    seed: [{...base, result: 'failed', reason: 'result-unconfirmed', keys: ['Enter']}]});
  assert.deepEqual(old.panes.get(W1).keys, []);
  assert.deepEqual(rOld.opened(accountId(W1)).map(a => a.copyReason), ['result-unconfirmed']);
});

test('result-unconfirmed 뒤 경계: 관찰 화면은 새 전환이었으나 누르기 직전 다시 읽은 화면이 같은 (from, to)면 키 없이 already-attempted다', async () => {
  const claude = fakeClaude([W1], {started: S.STARTED, now: S.NOW});
  const recorded = [];
  const watch = new ChoiceDialogWatch({copy: claude.copy, home: HOME, sleep: async () => {}, record: e => recorded.push(e)});
  const base = {kind: 'account-copy', by: 'watch', role: W1, session: `kadan-${W1}`, pid: 1, startedAt: stamp(0), t: stamp(0)};
  const entries = [{...base, phase: 'attempt'}, {...base, result: 'failed', reason: 'result-unconfirmed', from: S.STARTED, to: S.NOW, keys: ['Enter']}];
  const observed = new Map([[`kadan-${W1}`, {role: W1, alive: true, pid: 1, expectedPid: 1, harness: 'claude', startedAt: stamp(0),
    screen: S.accountDialog({started: S.NOW, now: S.STARTED})}]]);
  const race = await watch.tick({observations: observed, entries});
  assert.deepEqual(claude.panes.get(W1).keys, [], '키를 보내지 않는다');
  assert.deepEqual(recorded, [], '새 원장 줄을 쓰지 않는다');
  assert.deepEqual(race.alerts[0].copy, {result: 'skipped', reason: 'already-attempted'});
});

test('오래된 진행 줄 아래에 새 정지 문구가 있으면 성공으로 닫지 않는다: 원장 failed/result-unconfirmed, 직속 감독 + 사용자 경보가 그대로 간다', async () => {
  const stopped = '✻ Puzzling… (2s)\n\n⏺ Automatic continue stopped · your login changed or ended · send a prompt to continue';
  const claude = fakeClaude([W1], {started: S.STARTED, now: S.NOW, doneScreen: stopped});
  const r = await simulate({screens: claude.screens, copy: claude.copy, until: 2});
  assert.deepEqual(r.records.filter(e => e.kind === 'account-copy' && e.result).map(e => [e.result, e.reason]), [['failed', 'result-unconfirmed']]);
  assert.deepEqual(r.opened(accountId(W1)).map(a => [a.recipient, a.copyResult, a.copyReason]), [[BOSS, 'failed', 'result-unconfirmed']]);
  assert.deepEqual(r.alerts.filter(a => a.id === ACCOUNT_USER_ALERT_ID).map(a => a.recipient), ['@user']);
});

test('TODO-059: 따옴표 섞인 claude 시작 기록도 계정 창을 자동 선택하고, 셸로 감싸거나 결합한 명령에는 키를 넣지 않는다', async () => {
  const cases = [
    ["'/opt/bin/claude' --settings '/path/s.json' --model m", "claude'", true],
    ["'/opt/bin/kadan-claude' --model m", "kadan-claude'", true],
    ['claude --model m', 'claude', true],
    ["sh -c 'claude --model m'", 'sh', false],
    ["bash -lc 'claude --model m'", 'bash', false],
    ['claude --model m && echo x', 'claude', false],
    ["'/opt/bin/claude' --model m && echo x", "claude'", false],
    ["claude --model 'm", 'claude', false],
    // 2라운드(54347237-1·2): 대소문자가 다른 이름과, 표시 이름만 읽히는 셸 확장 명령에는 누르지 않는다.
    ["'/opt/bin/CLAUDE' --model m", "CLAUDE'", false],
    ["'/opt/bin/kadan-CLAUDE' --model m", "kadan-CLAUDE'", false],
    ['"/opt/my tools/claude" --settings "$HOME/s.json" --model opus', 'my', false],
    ['"/opt/my tools/claude" --settings "$HOME/s.json" --model opus', 'claude', false],
  ];
  for (const [cmd, harness, pressed] of cases) {
    const claude = fakeClaude([W1]);
    const r = await simulate({screens: claude.screens, copy: claude.copy, startExtra: {[W1]: {cmd, harness}}});
    assert.equal(claude.panes.get(W1).keys.length > 0, pressed, cmd);
    assert.equal(r.records.some(e => e.kind === 'account-copy' && e.result === 'accepted'), pressed, cmd);
  }
});
