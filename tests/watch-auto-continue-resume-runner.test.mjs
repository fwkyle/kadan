// 자동 계속 멈춤 1회 자동 재개의 감시 순회(runWatch) 단위 시험: 보낸 주기에는 같은 경보가 없고, 다음 주기에도 같은 멈춤이면
// 지금과 같은 경보가 나며, 감시기를 다시 켜도 다시 보내지 않는다. 가짜 시계·가짜 바닥·가짜 전송 묶음·격리 홈만 쓴다.
// 화면은 합성이고 역할 이름은 운영 이름이 아닌 가짜다(tests/fixtures/auto-continue-screens.mjs).
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {runWatch} from '../src/watch-runner.mjs';
import {AUTO_CONTINUE_RESUME_KIND, AUTO_CONTINUE_RESUME_OFF, autoContinueStop} from '../src/watch-auto-continue-resume.mjs';
import {NUDGE_MESSAGE} from '../src/claude-nudge.mjs';
import {cycleReads} from '../src/watch-reads.mjs';
import * as S from './fixtures/choice-dialog-screens.mjs';
import * as A from './fixtures/auto-continue-screens.mjs';

const epoch = Date.parse('2026-12-07T05:00:00Z');
const stamp = minute => new Date(epoch + minute * 60_000).toISOString();
const HOME = process.env.KADAN_HOME;
const W1 = 'qa-worker', BOSS = 'qa-boss', TOP = 'qa-top';
const parents = new Map([[W1, BOSS], [BOSS, TOP], [TOP, '@user']]);
const IDLE = '⏺ 결과를 기다립니다.\n\n────────\n❯ \n────────\n  ⏵⏵ bypass permissions on';
const PROFILES = {[W1]: 'worker', [BOSS]: 'conductor', [TOP]: 'super'};
const starts = [W1, BOSS, TOP].map((role, i) => ({kind: 'start', role, session: `kadan-${role}`, panePid: i + 1,
  harness: 'claude', model: 'm', roleProfile: PROFILES[role], t: stamp(0)}));
const card = (extra = {}) => ({id: `task-${W1}`, key: `qa/task-${W1}`, role: W1, board: 'qa', status: 'assigned', workType: 'execution',
  activity: 'running', activityRole: W1, activityAt: stamp(0), at: stamp(0), ...extra});
const dispatch = {kind: 'send', role: W1, session: `kadan-${W1}`, taskId: `task-${W1}`, executionKey: `qa/task-${W1}`, by: BOSS, t: stamp(0)};

// screens: 역할 → (분, 보낸 횟수) → 화면. resume: 'on'이면 가짜 전송 묶음을 준다(보낸 것은 sends에 쌓인다).
// entries를 넘기면 그 원장을 이어 쓴다(감시기 재시작 흉내).
async function simulate({screens = {}, until = 4, resume = 'on', entries = null, cards = null, hold = () => null, fromMinute = 0, judge = false,
  readFails = () => false, send = () => {}} = {}) {
  let minute = fromMinute;
  const ledger = entries ?? [...starts, dispatch];
  const records = [], sent = [], sends = [], keys = [], aiCalls = [];
  const sentCount = role => sends.filter(s => s.role === role).length;
  const controller = new AbortController();
  await runWatch({signal: controller.signal, intervalMs: 60_000, stallN: 2, stallAfterMs: 300_000, idleMs: 15 * 60_000,
    parents, routes: new Map(), superRole: TOP, now: () => epoch + minute * 60_000, userNotify: true,
    floor: {name: 'fake', list: () => starts.map(s => ({session: s.session, pid: s.panePid})),
      read: session => (screens[session.slice(6)] ?? (() => IDLE))(minute, sentCount(session.slice(6))), alive: () => true},
    readEntries: () => { if (readFails(minute)) throw new Error('원장 읽기 실패'); return ledger; },
    readCards: typeof cards === 'function' ? cards : () => cards ?? [card()], readWorks: () => [],
    resume429: (role, text) => keys.push(['resume429', role, text]),
    sendQueueEnter: role => keys.push(['queue-enter', role]),
    sendAlert: (role, message) => sent.push({minute, role, message}),
    sendNudge: (role, message) => keys.push(['nudge', role, message]),
    autoContinueResume: resume === 'on' ? {
      hold: (role, pid) => hold({role, pid, minute}),
      send: (role, message, pid) => { sends.push({minute, role, message, pid: String(pid)}); return send(); },
    } : null,
    ...(judge ? {judgeCmd: 'fake', judgeCooldownMs: 60_000,
      ai: {reports: {retire: () => {}}, run: args => { aiCalls.push([minute, args.source, args.role]); return {ok: true}; }}} : {}),
    holdTracker: {beginCycle() {}, endCycle() {}, isHeld: () => false, alerts: () => []},
    record: e => { records.push({...e, minute}); ledger.push({...e, t: stamp(minute)}); },
    spawn: () => ({status: 0, stdout: ''}),
    print: () => {},
    sleep: async () => { if (++minute >= until) controller.abort(); }});
  const alerts = records.filter(e => e.kind === 'alert');
  return {records, alerts, sent, sends, keys, aiCalls, entries: ledger,
    resumes: records.filter(e => e.kind === AUTO_CONTINUE_RESUME_KIND),
    opened: role => alerts.filter(a => !a.resolved && a.session === `kadan-${role}`),
    resolved: role => alerts.filter(a => a.resolved && a.session === `kadan-${role}`)};
}
// 경보 본문에서 주기마다 달라지는 시각만 지운다.
const body = message => message.replace(/\d{1,2}:\d{2}(?::\d{2})?/gu, '#');

test('작업자 화면: 본 주기에 재개 문구 1통 + 원장 줄, 그 주기에는 같은 경보가 없고, 다음 주기에도 같은 멈춤이면 지금과 같은 경보가 난다', async () => {
  const screens = {[W1]: () => A.WORKER_STOP};
  const before = await simulate({screens, resume: 'off', until: 6});
  const after = await simulate({screens, until: 6});
  // 지금(전송 묶음 없음): 첫 주기에 끊김 경보가 직속 감독에게 간다.
  const base = before.opened(W1);
  assert.deepEqual(base.map(a => [a.alertKind, a.recipient, a.minute]), [['끊김', BOSS, 0]]);
  assert.deepEqual(before.resumes, []);
  // 재개: 첫 주기에 1통, 시도 줄과 결과 줄.
  assert.deepEqual(after.sends, [{minute: 0, role: W1, message: NUDGE_MESSAGE, pid: '1'}]);
  assert.deepEqual(after.resumes.map(r => [r.minute, r.phase ?? r.result, r.role, r.session, r.pid, r.by]),
    [[0, 'attempt', W1, `kadan-${W1}`, '1', 'watch'], [0, 'sent', W1, `kadan-${W1}`, '1', 'watch']]);
  assert.equal(after.resumes[0].fingerprint, autoContinueStop(A.WORKER_STOP).fingerprint);
  // 보낸 주기에는 그 역할의 경보가 없다. 다음 주기에 같은 경보(종류·수신자·본문)가 1통 난다. 해소 알림은 없다.
  assert.deepEqual(after.alerts.filter(a => a.minute === 0), []);
  assert.deepEqual(after.sent.filter(m => m.minute === 0), []);
  const opened = after.opened(W1);
  assert.deepEqual(opened.map(a => [a.alertKind, a.recipient, a.minute]), [['끊김', BOSS, 1]]);
  assert.deepEqual(opened.map(a => a.id), base.map(a => a.id));
  assert.deepEqual(after.sent.map(m => [m.role, body(m.message)]), before.sent.map(m => [m.role, body(m.message)]));
  assert.deepEqual(after.resolved(W1), []);
  assert.deepEqual(after.keys, []);
});

test('자유 세션(solo) 화면: 자동 계속 멈춤 재개는 작업자와 똑같이 1통 보낸다', async () => {
  const screens = {[W1]: () => A.WORKER_STOP};
  const soloLedger = () => [...starts.map(s => (s.role === W1 ? {...s, roleProfile: 'solo'} : s)), dispatch];
  const worker = await simulate({screens, until: 3});
  const solo = await simulate({screens, until: 3, entries: soloLedger()});
  assert.deepEqual(solo.sends, [{minute: 0, role: W1, message: NUDGE_MESSAGE, pid: '1'}]);
  assert.deepEqual(solo.sends, worker.sends);
  assert.deepEqual(solo.resumes.map(r => [r.minute, r.phase ?? r.result, r.role]), worker.resumes.map(r => [r.minute, r.phase ?? r.result, r.role]));
});

test('작업자 화면: 재개 문구로 화면이 풀리면 경보도 해소 알림도 없다', async () => {
  const r = await simulate({screens: {[W1]: (minute, sentCount) => (sentCount ? IDLE : A.WORKER_STOP)}, until: 4});
  assert.equal(r.sends.length, 1);
  assert.deepEqual(r.alerts, []);
  assert.deepEqual(r.sent, []);
});

test('감독·슈퍼감독 화면(2026-12-07 실측 꼴): 각 1통 + 원장 줄, 보낸 주기에 경보 없음, 그 뒤 주기는 지금과 같다(다시 보내지 않는다)', async () => {
  for (const role of [BOSS, TOP]) {
    const screens = {[role]: () => A.SUPERVISOR_STOP};
    const before = await simulate({screens, resume: 'off', until: 6});
    const after = await simulate({screens, until: 6});
    assert.deepEqual(after.sends, [{minute: 0, role, message: NUDGE_MESSAGE, pid: String(starts.find(s => s.role === role).panePid)}], role);
    assert.deepEqual(after.resumes.map(r => [r.minute, r.phase ?? r.result, r.role]), [[0, 'attempt', role], [0, 'sent', role]], role);
    assert.deepEqual(after.alerts.filter(a => a.minute === 0), [], role);
    // 지금 감독·슈퍼감독 화면의 이 줄에는 결정식 경보가 없다(감독 관찰AI만 본다). 재개를 넣어도 그 뒤 경보·알림은 지금과 같다.
    assert.deepEqual(after.alerts.map(a => [a.id, a.alertKind, a.recipient]), before.alerts.map(a => [a.id, a.alertKind, a.recipient]), role);
    assert.deepEqual(after.sent.map(m => [m.role, body(m.message)]), before.sent.map(m => [m.role, body(m.message)]), role);
    assert.deepEqual(after.keys, [], role);
  }
});

test('감시기를 다시 켜도(새 순회, 같은 원장) 같은 멈춤에는 다시 보내지 않고, 경보는 지금처럼 난다', async () => {
  const screens = {[W1]: () => A.WORKER_STOP, [BOSS]: () => A.SUPERVISOR_STOP};
  const first = await simulate({screens, until: 1});
  assert.deepEqual(first.sends.map(s => s.role).sort(), [BOSS, W1].sort());
  const second = await simulate({screens, until: 4, fromMinute: 1, entries: first.entries});
  assert.deepEqual(second.sends, []);
  assert.deepEqual(second.resumes, []);
  assert.deepEqual(second.opened(W1).map(a => [a.alertKind, a.recipient, a.minute]), [['끊김', BOSS, 1]]);
});

test('재시작 직후 원장을 못 읽은 주기에는 판정하지 않고(빈 원장으로 중복 막기를 채우지 않는다), 읽힌 뒤에도 같은 멈춤에 다시 보내지 않는다', async () => {
  const screens = {[W1]: () => A.WORKER_STOP};
  const first = await simulate({screens, until: 1});
  assert.equal(first.sends.length, 1);
  const second = await simulate({screens, until: 5, fromMinute: 1, entries: first.entries, readFails: minute => minute < 3});
  assert.deepEqual(second.sends, []);
  assert.deepEqual(second.resumes, []);
});

test('보내지 않는 화면: 입력창 글자·일하는 중·선택 창·한도 메뉴·인용·도구 출력·우편 미리보기·로그인 시간 초과 — 재개 0통, 원장 줄 0개, 경보는 지금과 같다', async () => {
  const typed = A.screen(A.TOOL, A.BANNER, '', A.DONE, '', A.STOP_AUTO, '', A.composer(' 사람이 치는 중'));
  const worker = {...A.NOT_TARGETS, '입력창에 사람 글자': typed, 계정창: A.screen(A.TOOL, A.STOP_AUTO, '', S.ACCOUNT_A),
    한도메뉴: A.screen(A.TOOL, A.STOP_AUTO, '', S.LIMIT_MENU), 일반선택창: A.screen(A.TOOL, A.STOP_AUTO, '', S.genericDialog())};
  for (const [name, text] of Object.entries(worker)) {
    const screens = {[W1]: () => text};
    const before = await simulate({screens, resume: 'off'});
    const after = await simulate({screens});
    assert.deepEqual(after.sends, [], name);
    assert.deepEqual(after.resumes, [], name);
    assert.deepEqual(after.alerts.map(a => [a.id, a.minute, a.recipient]), before.alerts.map(a => [a.id, a.minute, a.recipient]), name);
  }
  // 로그인 시간 초과는 지금처럼 경보만 난다.
  const login = await simulate({screens: {[W1]: () => A.NOT_TARGETS['로그인 시간 초과(/login 필요)']}});
  assert.deepEqual(login.opened(W1).map(a => [a.alertKind, a.recipient, a.minute]), [['끊김', BOSS, 0]]);
  // 감독 화면의 우편 미리보기 꼴 두 가지도 보내지 않는다.
  for (const name of ['우편 미리보기(감독 화면)', '우편 미리보기가 입력창 바로 위']) {
    const boss = await simulate({screens: {[BOSS]: () => A.NOT_TARGETS[name]}});
    assert.deepEqual([boss.sends, boss.resumes], [[], []], name);
  }
});

test('끔 파일: 보내지 않고 경보는 지금과 같으며, 건너뜀 줄은 멈춤당 1개다', async t => {
  const off = path.join(HOME, AUTO_CONTINUE_RESUME_OFF);
  fs.writeFileSync(off, '');
  t.after(() => fs.rmSync(off, {force: true}));
  const screens = {[W1]: () => A.WORKER_STOP};
  const before = await simulate({screens, resume: 'off', until: 5});
  const after = await simulate({screens, until: 5});
  assert.deepEqual(after.sends, []);
  assert.deepEqual(after.resumes.map(r => [r.minute, r.result, r.reason]), [[0, 'skipped', 'switch-off']]);
  assert.deepEqual(after.alerts.map(a => [a.id, a.minute, a.recipient]), before.alerts.map(a => [a.id, a.minute, a.recipient]));
  assert.deepEqual(after.opened(W1).map(a => [a.alertKind, a.minute]), [['끊김', 0]]);
});

test('사람이 입력 중이라 보류한 주기에는 보내지 않고 경보가 지금처럼 나며, 보류가 풀리면 1통 보내되 열린 경보는 해소로 뒤집지 않는다', async () => {
  const screens = {[W1]: () => A.WORKER_STOP};
  const r = await simulate({screens, until: 6, hold: ({minute}) => (minute < 2 ? 'KADAN_HUMAN_ACTIVE' : null)});
  assert.deepEqual(r.opened(W1).map(a => [a.alertKind, a.recipient, a.minute]), [['끊김', BOSS, 0]]);
  assert.deepEqual(r.sends.map(s => [s.minute, s.role]), [[2, W1]]);
  assert.deepEqual(r.resumes.map(e => [e.minute, e.phase ?? e.result]), [[2, 'attempt'], [2, 'sent']]);
  assert.deepEqual(r.resolved(W1), []);
});

test('대기 표시(waiting) 실행의 멈춤 화면도 1통 보내고, 보낸 주기에는 대기 중 정지 경보를 새로 내지 않는다', async () => {
  const waiting = card({activity: 'waiting', activityAt: stamp(0), noteKind: 'progress', note: '한도 풀리기 대기', by: W1});
  const screens = {[W1]: () => A.WORKER_STOP};
  const before = await simulate({screens, resume: 'off', cards: [waiting], until: 5});
  const after = await simulate({screens, cards: [waiting], until: 5});
  assert.deepEqual(after.sends.map(s => [s.minute, s.role]), [[0, W1]]);
  assert.deepEqual(after.alerts.filter(a => a.minute === 0), []);
  const kinds = list => list.filter(a => !a.resolved).map(a => [a.id, a.alertKind, a.recipient]);
  assert.deepEqual(kinds(after.alerts), kinds(before.alerts));
  assert.ok(kinds(before.alerts).length > 0, '지금도 경보가 있는 화면이어야 비교가 뜻이 있다');
  assert.deepEqual(after.alerts.filter(a => !a.resolved).map(a => a.minute), before.alerts.filter(a => !a.resolved).map(a => a.minute + 1));
});

test('보낸 주기에는 그 역할을 감시AI로 다시 보지 않는다', async () => {
  const r = await simulate({screens: {[W1]: () => A.WORKER_STOP}, until: 1, judge: true});
  assert.equal(r.sends.length, 1);
  assert.deepEqual(r.aiCalls.filter(([minute, , role]) => minute === 0 && role === W1), []);
});

// --- 수정 2라운드(판정표) 재현 시험 ---
const DRAFT = A.screen(A.TOOL, A.BANNER, '', A.DONE, '', A.STOP_AUTO, '', A.composer(` ${NUDGE_MESSAGE}`));

test('입력창 잔류(18fe48ff-2 = b9d44758-4): 보낸 뒤 재개 문구가 입력창에 남으면 failed(draft-left)를 남기고 지금과 같은 경보를 열어 둔다', async () => {
  const before = await simulate({screens: {[W1]: () => A.WORKER_STOP}, resume: 'off', until: 6});
  const r = await simulate({screens: {[W1]: (minute, sentCount) => (sentCount ? DRAFT : A.WORKER_STOP)}, until: 6});
  assert.equal(r.sends.length, 1);
  assert.deepEqual(r.resumes.map(row => [row.minute, row.phase ?? row.result, row.reason ?? null]),
    [[0, 'attempt', null], [0, 'sent', null], [1, 'failed', 'draft-left']]);
  // 경보는 보낸 다음 주기에 1통 열리고(종류·수신자·id는 재개 없는 지금과 같다) 닫히지 않는다.
  assert.deepEqual(r.opened(W1).map(a => [a.alertKind, a.recipient, a.minute]), [['끊김', BOSS, 1]]);
  assert.deepEqual(r.opened(W1).map(a => a.id), before.opened(W1).map(a => a.id));
  assert.deepEqual(r.resolved(W1), []);
  assert.deepEqual(r.sent.map(m => [m.role, body(m.message)]), before.sent.map(m => [m.role, body(m.message)]));
});

test('입력창 잔류: Enter를 보류해 실패한 전송도 본문이 입력창에 남은 동안 그 주기에 연 경보가 닫히지 않는다', async () => {
  const r = await simulate({screens: {[W1]: (minute, sentCount) => (sentCount ? DRAFT : A.WORKER_STOP)}, until: 6,
    send: () => { throw Object.assign(new Error('본문은 붙었고 Enter는 보내지 않음'), {delivery: 'unknown', code: 'screen-changed-before-enter'}); }});
  assert.deepEqual(r.resumes.map(row => [row.minute, row.phase ?? row.result, row.reason ?? null]),
    [[0, 'attempt', null], [0, 'failed', 'screen-changed-before-enter']]);
  assert.deepEqual(r.opened(W1).map(a => [a.alertKind, a.recipient, a.minute]), [['끊김', BOSS, 0]]);
  assert.deepEqual(r.resolved(W1), []);
});

test('일시정지(b9d44758-1): 일시정지(hold) 카드만 맡은 역할에는 보내지 않고, 진행 중 카드가 섞여 있으면 보낸다', async () => {
  const screens = {[W1]: () => A.WORKER_STOP};
  const held = await simulate({screens, cards: [card({status: 'hold'})], until: 4});
  assert.deepEqual([held.sends, held.resumes], [[], []]);
  const mixed = await simulate({screens, cards: [card({status: 'hold'}), card({id: 'task-2', key: 'qa/task-2'})], until: 4});
  assert.deepEqual(mixed.sends.map(s => [s.minute, s.role]), [[0, W1]]);
  // 일시정지가 풀리면(카드가 다시 진행 중) 그때 1회 보낸다.
  let minute = -1;
  const cards = [card({status: 'hold'})];
  const resumed = await simulate({screens: {[W1]: now => { if (now !== minute) { minute = now; if (now >= 2) cards[0] = card(); } return A.WORKER_STOP; }},
    cards, until: 5});
  assert.deepEqual(resumed.sends.map(s => [s.minute, s.role]), [[2, W1]]);
});

test('입력창 잔류: 대기 표시(waiting) 실행도 재개 문구가 입력창에 남으면 지금과 같은 대기 중 정지 경보를 열어 둔다', async () => {
  const waiting = card({activity: 'waiting', activityAt: stamp(0), noteKind: 'progress', note: '한도 풀리기 대기', by: W1});
  const before = await simulate({screens: {[W1]: () => A.WORKER_STOP}, resume: 'off', cards: [waiting], until: 6});
  const r = await simulate({screens: {[W1]: (minute, sentCount) => (sentCount ? DRAFT : A.WORKER_STOP)}, cards: [waiting], until: 6});
  assert.deepEqual(r.resumes.map(row => [row.minute, row.phase ?? row.result, row.reason ?? null]),
    [[0, 'attempt', null], [0, 'sent', null], [1, 'failed', 'draft-left']]);
  const kinds = list => list.filter(a => !a.resolved).map(a => [a.id, a.alertKind, a.recipient]);
  assert.ok(kinds(before.alerts).some(([, kind]) => kind === '대기중정지'), '지금도 대기 중 정지 경보가 나는 화면');
  assert.deepEqual(kinds(r.alerts), kinds(before.alerts));
  assert.deepEqual(r.alerts.filter(a => !a.resolved).map(a => a.minute), before.alerts.filter(a => !a.resolved).map(a => a.minute + 1));
  assert.deepEqual(r.resolved(W1), []);
});

// --- 수정 3라운드(판정표) 재현 시험 ---
test('일시정지(db7fb573-3 가): 하위 역할을 둔 감독도 맡은 미완료 실행이 모두 hold면 보내지 않는다', async () => {
  const screens = {[BOSS]: () => A.SUPERVISOR_STOP};
  const bossCard = extra => card({id: 'task-boss', key: 'qa/task-boss', role: BOSS, activityRole: BOSS, ...extra});
  const held = await simulate({screens, cards: [card(), bossCard({status: 'hold'})], until: 4});
  assert.deepEqual([held.sends, held.resumes], [[], []]);
  // 대조: 같은 감독이 진행 중 실행을 맡았거나 맡은 실행 카드가 없으면 지금처럼 1통.
  const running = await simulate({screens, cards: [card(), bossCard()], until: 4});
  const none = await simulate({screens, cards: [card()], until: 4});
  assert.deepEqual([running.sends.map(s => [s.minute, s.role]), none.sends.map(s => [s.minute, s.role])], [[[0, BOSS]], [[0, BOSS]]]);
});

test('일시정지(db7fb573-3 나): 주기 앞 카드 읽기 뒤(화면 관찰 때) hold가 걸리면 전송 직전 재확인으로 보내지 않고, 풀리면 1회 보낸다', async () => {
  // 운영처럼 주기 읽기 묶음(cycleReads)을 끼운다: 카드가 바뀌면 원장 번호가 올라 재확인이 새로 읽는다.
  let version = 1, status = 'assigned', flipped = false;
  const reads = cycleReads({readEntries: () => [], readCards: () => [card({status})], version: () => version});
  const setStatus = next => { status = next; version += 1; };
  const r = await simulate({cards: reads.readCards, until: 6, screens: {[W1]: minute => {
    if (!flipped) { flipped = true; setStatus('hold'); }       // 첫 주기: 카드 읽기 뒤, 화면 관찰 시점에 hold
    if (minute === 3 && status === 'hold') setStatus('assigned');   // 3분 주기의 관찰 때 풀린다 → 그 주기 요약은 아직 hold
    return A.WORKER_STOP;
  }}});
  assert.deepEqual(r.sends.map(s => [s.minute, s.role]), [[4, W1]]);
  assert.deepEqual(r.resumes.map(row => [row.minute, row.phase ?? row.result]), [[4, 'attempt'], [4, 'sent']]);
  // 카드 요약을 못 읽으면 보내지 않는다(기록 없음).
  let calls = 0;
  const unreadable = await simulate({until: 1, screens: {[W1]: () => A.WORKER_STOP},
    cards: () => { calls += 1; if (calls > 1) throw new Error('카드 읽기 실패'); return [card()]; }});
  assert.deepEqual([unreadable.sends, unreadable.resumes], [[], []]);
});
