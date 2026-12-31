import './helpers/isolated-home.mjs';
import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {setImmediate} from 'node:timers/promises';
import {runWatch} from '../src/watch-runner.mjs';
import {restartRole} from '../src/restart.mjs';
import {stopRole} from '../src/role-stop.mjs';
import {Handover} from '../src/handover.mjs';
import {recoveryLockPath} from '../src/secretary-resume.mjs';
import {launchStart, startDigest} from '../src/lifecycle-tail.mjs';
import {currentUsageLimit} from '../src/watch-stop-phrases.mjs';
import {assessHierarchyIdle} from '../src/watch-supervisor.mjs';
import {formatAlertBody} from '../src/watch-alert-body.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {readReviveState} from '../src/revive.mjs';
import {settingsWith} from './helpers/runner-table.mjs';

// 계속 돌던 감시기가 (1) 감독의 `kadan restart` 틈, (2) `kadan stop`·교대 선임 종료의 '끈 직후, 기록 전' 틈에 걸릴 때(KDN-TODO-1100·1101).
// 틈의 모양은 지어내지 않는다: 실제 restartRole·stopRole·Handover.finish를 가짜 바닥으로 돌려 그 순간의 원장·세션·복원 잠금을 떠 온다.
// 바닥·시계·전달·맥 알림은 모두 가짜이고 홈은 시험용 임시 폴더다. 1주기 = 1분. 작업자의 재시작 틈은 watch-restart-gap.test.mjs가 본다.
const W = 'qa-worker', BOSS = 'qa-감독', TOP = 'qa-top';
const T0 = Date.parse('2026-12-28T00:00:00Z'), MIN = 60_000, AT = 3;
const stamp = minute => new Date(T0 + minute * MIN).toISOString();
const parents = new Map([[W, BOSS], [BOSS, TOP], [TOP, '@user']]);
const HOME = process.env.KADAN_HOME, CONVERSATION = '0197aaaa-1111-4222-8333-444455556666';
const sessionOf = role => `kadan-${role}`, lockOf = role => recoveryLockPath(HOME, sessionOf(role));
const isLocked = role => fs.existsSync(lockOf(role));
const lock = (role, on) => { if (on) fs.mkdirSync(lockOf(role), {recursive: true}); else if (isLocked(role)) fs.rmdirSync(lockOf(role)); };
afterEach(() => { for (const role of [W, BOSS]) lock(role, false); });

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-stop-gap-cwd-'));
const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-stop-gap-user-'));
const CMD = 'claude --model claude-haiku-5-5 --effort low --dangerously-skip-permissions';
const PID = {[W]: '1', [BOSS]: '2', [TOP]: '3'}, PROFILE = {[W]: 'worker', [BOSS]: 'conductor', [TOP]: 'super'};
const base = () => [
  ...[W, BOSS, TOP].map(role => ({kind: 'start', floor: 'tmux', role, session: sessionOf(role), panePid: PID[role], cwd,
    roleProfile: PROFILE[role], by: parents.get(role), cmd: CMD, t: stamp(0)})),
  {kind: 'send', role: W, session: sessionOf(W), taskId: 't1', executionKey: 'qa/t1', by: BOSS, t: stamp(0)},
  {kind: 'send', role: BOSS, session: sessionOf(BOSS), taskId: 't2', executionKey: 'qa/t2', by: TOP, t: stamp(0)}];

// ---- 틈의 상태 떠 오기: {entries, pid, locked} ----
function restartMoments(role, {fail = false} = {}) {
  const session = sessionOf(role), entries = base(), moments = {};
  let pid = PID[role];
  const shot = name => { moments[name] = {entries: [...entries], pid, locked: isLocked(role)}; };
  const sessions = path.join(homeDir, '.claude/sessions'), projects = path.join(homeDir, '.claude/projects/-x');
  for (const dir of [sessions, projects]) fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(sessions, '150.json'), JSON.stringify({sessionId: CONVERSATION, tmux: `${session}:@3.%3`}));
  fs.writeFileSync(path.join(projects, `${CONVERSATION}.jsonl`), '{}');
  const floor = {name: 'tmux', alive: () => pid !== null, pid: () => pid,
    stop: () => { pid = null; shot('끈 직후, 멈춤 기록 전'); },
    create: () => {
      shot('멈춤 기록 뒤, 새 세션 전');
      if (fail) throw new Error('새 세션 실패(시험)');
      pid = '200';
      return {panePid: pid};
    }};
  const deps = {read: () => entries, record: e => entries.push({t: stamp(AT), ...e}), pendingCards: () => [], closeWindow: () => ({}),
    openWindow: () => { shot('새 세션 뒤, 시작 기록 전'); return {method: 'manual'}; }, beforeStop: () => {},
    paneInfo: () => ({panePid: PID[role], location: `${session}:@3.%3`}),
    processTree: () => [{pid: PID[role], ppid: '0', args: '-zsh'}, {pid: '150', ppid: PID[role], args: CMD}],
    openFiles: () => [], processStartedAt: () => 1000, readJson: file => JSON.parse(fs.readFileSync(file, 'utf8')), homeDir};
  const run = () => restartRole({home: HOME, role, session, flags: {}, floor, settings: settingsWith(), deps});
  if (fail) assert.throws(run, /새 세션을 만들지 못했다/); else run();
  shot('끝');
  return moments;
}
// 진짜 끄기 본체·진짜 원장. extra: selfStop·beforeStop처럼 부르는 쪽마다 다른 인자(함수면 시작 기록을 적은 뒤에 부른다).
function stopMoments(role, extra = {}) {
  const session = sessionOf(role), moments = {};
  for (const entry of base()) appendLedger(entry, HOME);
  let pid = PID[role];
  const shot = name => { moments[name] = {entries: readLedger(HOME), pid, locked: isLocked(role)}; };
  const floor = {name: 'tmux', alive: () => pid !== null, pid: () => pid, list: () => [],
    stop: () => { pid = null; shot('끈 직후, 기록 전'); }};
  const result = stopRole({role, session, home: HOME, floor, lookup: () => ({conversationMissing: 'timeout'}), readWorks: () => [],
    log() {}, warn() {}, ...(typeof extra === 'function' ? extra(session) : extra)});
  assert.equal(result.ok, true, JSON.stringify(result));
  shot('끝');
  return moments;
}
// 진짜 인계 마무리(kadan swap·refresh). 원장은 배열이고 후임·전달은 가짜다.
let handovers = 0;
function handoverRig(role, {onStop = () => {}, closeWindow = () => ({})} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-stop-gap-handover-'));
  const hierarchy = path.join(dir, 'parents.json'), context = path.join(dir, 'context.md'), receipt = path.join(dir, 'receipt.json');
  fs.writeFileSync(hierarchy, JSON.stringify(Object.fromEntries(parents)));
  fs.writeFileSync(context, '승인된 범위');
  const rows = base(), to = `${role}-${++handovers + 1}`, env = {KADAN_ROLE: TOP};
  const live = new Map([W, BOSS, TOP].map(name => [sessionOf(name), PID[name]]));
  const h = new Handover({readTable: () => new Map([[process.pid, {ppid: 1}]]), home: HOME, env, readEntries: () => rows, record: e => rows.push({t: stamp(AT), ...e}), sleep() {}, watchAlive: () => true,
    floor: {name: 'tmux', alive: s => live.has(s), pid: s => live.get(s), stop: s => { live.delete(s); onStop({rows, live}); }},
    start: name => { live.set(sessionOf(name), '300'); rows.push({kind: 'start', role: name, session: sessionOf(name), panePid: '300', cmd: CMD, cwd, t: stamp(AT)}); },
    send() {}, closeWindow, readWorks: () => []});
  const s = h.begin(role, {to, hierarchy, context, atBoundary: true});
  env.KADAN_ROLE = to;
  fs.writeFileSync(receipt, JSON.stringify({taskIds: s.taskIds, evidencePaths: [context], nextAction: '이어간다'}));
  h.accept(s.id, receipt);
  env.KADAN_ROLE = TOP;
  assert.equal(h.finish(s.id, {timeout: 0}).phase, 'routes-pending');
  rows.push({kind: 'hierarchy-loaded', path: hierarchy, pid: 1, t: stamp(AT),
    hash: createHash('sha256').update(fs.readFileSync(hierarchy)).digest('hex')});
  return {h, id: s.id, rows, live, finish: () => h.finish(s.id, {timeout: 0})};
}
function handoverMoments(role) {
  const moments = {};
  const shot = (name, {rows, live}) => { moments[name] = {entries: [...rows], pid: live.get(sessionOf(role)) ?? null, locked: isLocked(role)}; };
  const rig = handoverRig(role, {onStop: state => shot('끈 직후, 기록 전', state)});
  assert.equal(rig.finish().phase, 'complete');
  shot('끝', rig);
  return moments;
}

// ---- 감시 주기 ----
// states(분) → {entries, pid, locked, first?, screen?, created?, pidNow?}(뒤의 둘은 watch-restart-gap.test.mjs와 같은 뜻). role의 세션만 이 상태를 따르고 나머지는 늘 살아 있다.
// first: 그 순회의 첫 원장 읽기에만 보이는 옛 원장. work: 감독이 owner인 열린 업무.
// leaf: 하위 없이 실행을 직접 맡고 비서의 질문도 받은 감독. 작업자 감시와 감독 점검 두 범위에 모두 든다.
const QUESTION = {kind: 'send', mailId: 'q1', by: '비서', role: BOSS, t: stamp(0), expectReply: true, transport: 'mailbox'};
async function watch(role, states, {cycles = 9, seeded = [], leaf = false, work = false, onRead = () => {}} = {}) {
  let minute = 0, reads = 0, now;
  const rows = [], sent = [], popups = [], controller = new AbortController();
  const enter = () => { now = states(minute); reads = 0; lock(role, now.locked === true); };
  const card = (id, owner) => ({id, key: `qa/${id}`, role: owner, board: 'qa', status: 'assigned', workType: 'execution', activity: 'running',
    activityRole: owner, activityAt: stamp(0), at: stamp(0), by: owner});
  const cards = [card('t1', W), ...(leaf ? [card('t2', BOSS)] : [])];
  const table = leaf ? new Map([...parents, [W, TOP]]) : parents, extra = [...(leaf ? [QUESTION] : []), ...seeded];
  const works = work ? [{key: 'qa/work', owner: BOSS, turnOwner: BOSS, turnAt: stamp(0), at: stamp(0), status: 'open', board: 'qa', revision: 1,
    history: [{action: 'create', at: stamp(0)}], executions: [{key: 'qa/t1'}]}] : [];
  enter();
  await runWatch({signal: controller.signal, intervalMs: MIN, stallN: 100, stallAfterMs: 1e9, idleMs: 1e9, parents: table, routes: new Map(),
    superRole: null, now: () => T0 + minute * MIN, readCards: () => cards, readWorks: () => works, readDecisions: () => [],
    readEntries: () => {
      onRead(minute, ++reads);
      return [...(reads === 1 && now.first ? now.first : now.entries), ...extra, ...rows];
    },
    floor: {name: 'fake', read: session => {
      const screen = session === sessionOf(role) ? now.screen : undefined;
      if (screen instanceof Error) throw screen;
      return screen === undefined ? `${session} 화면 ${'abcdefghij'[minute % 10]}` : screen;
    }, list: () => [W, BOSS, TOP].flatMap(name => {
      const pid = name === role ? now.pid : PID[name];
      return pid == null ? [] : [{session: sessionOf(name), pid, ...(name === role && now.created ? {created: now.created} : {})}];
    }), pid: session => (session === sessionOf(role) ? now.pidNow ?? now.pid : '1')},
    sendAlert: (to, message) => sent.push(`${minute}분 ${to} ${message.split('\n')[0]}`), sendNudge: () => {}, print: () => {},
    userNotify: true, record: e => rows.push({...e, t: stamp(minute), minute}),
    spawn: (bin, args = []) => { if (/osascript/.test(bin)) popups.push(args.join(' ')); return {status: 0, stdout: ''}; },
    sleep: async () => { await setImmediate(); if (++minute >= cycles) controller.abort(); else enter(); }});
  // 경보 행을 거르지 않는다: 어떤 이름으로든 새면(idle:*:screen 등) 여기에 보인다.
  const alerts = rows.filter(e => e.kind === 'alert').map(e => `${e.minute}분 ${e.id} ${e.alertKind}${e.resolved ? ' 해소' : ''}`);
  return {alerts, sent, popups: popups.length};
}
const quiet = {alerts: [], sent: [], popups: 0};
const HEALTH = `supervisor-health:${sessionOf(BOSS)}`, DEATH = `death:${sessionOf(W)}`, LIMIT = `supervisor-limit:${sessionOf(BOSS)}`;
const alive = {entries: base(), locked: false};
const live = role => ({...alive, pid: PID[role]}), gone = {...alive, pid: null};
const upTo = (role, gap, end = gap) => minute => (minute < AT ? live(role) : minute === AT ? gap : end);
// 감독 경보가 정확히 그 순회에 한 번 열리고 상위(TOP)에게 한 번 간다.
const opensAt = (out, minute, kind, name, id = HEALTH) => {
  assert.deepEqual(out.alerts, [`${minute}분 ${id} ${kind}`], name);
  assert.equal(out.sent.length, 1, name);
  assert.ok(out.sent[0].startsWith(`${minute}분 ${id === HEALTH ? TOP : BOSS} `), `${name}: ${out.sent[0]}`);
};
const GAPS = ['끈 직후, 멈춤 기록 전', '멈춤 기록 뒤, 새 세션 전', '새 세션 뒤, 시작 기록 전'];
const SCOPES = [['하위만 있는 감독', {}], ['열린 업무의 owner인 감독', {work: true}], ['실행과 질문을 직접 받은 감독', {leaf: true}]];

// ======== KDN-TODO-1100: 감독 재시작 틈 ========
test('대조: 아무 일이 없으면 어떤 경보도 없다', async () => {
  for (const [name, options] of SCOPES) assert.deepEqual(await watch(BOSS, () => live(BOSS), options), quiet, name);
});

for (const [name, options] of SCOPES) for (const gap of GAPS) {
  test(`감독 kadan restart 틈에 걸려도 어떤 경보·우편·알림도 없다: ${gap} (${name})`, async () => {
    const moments = restartMoments(BOSS);
    assert.deepEqual(await watch(BOSS, upTo(BOSS, moments[gap], moments.끝), options), quiet);
  });
}

test('순회가 원장을 읽은 뒤에 감독 재시작이 끝까지 끝나도 헛 모름이 없다', async () => {
  const end = restartMoments(BOSS).끝;
  for (const [name, options] of SCOPES)
    assert.deepEqual(await watch(BOSS, upTo(BOSS, {...end, first: alive.entries}, end), options), quiet, name);
});

test('감독 재시작이 실패했거나 잠금만 남았거나 시작 기록이 끝내 없으면 바로 다음 순회에 열린다', async () => {
  const failed = restartMoments(BOSS, {fail: true}).끝, moments = restartMoments(BOSS);
  assert.equal(failed.locked, false);
  opensAt(await watch(BOSS, upTo(BOSS, failed)), AT + 1, '죽음', '재시작 실패');
  assert.equal(moments[GAPS[0]].locked, true);
  opensAt(await watch(BOSS, upTo(BOSS, moments[GAPS[0]])), AT + 1, '죽음', '잠금 잔류');
  opensAt(await watch(BOSS, upTo(BOSS, moments[GAPS[2]])), AT + 1, '모름', '시작 기록 누락');
});

test('두 감시 범위에 모두 든 감독도 돌아오지 않으면 다음 순회에, 근거가 없으면 바로 열린다', async () => {
  const both = minute => [`${minute}분 ${HEALTH} 죽음`, `${minute}분 death:${sessionOf(BOSS)} 죽음`].sort();
  const failed = restartMoments(BOSS, {fail: true}).끝;
  assert.deepEqual((await watch(BOSS, upTo(BOSS, failed), {leaf: true})).alerts.sort(), both(AT + 1));
  assert.deepEqual((await watch(BOSS, upTo(BOSS, gone), {leaf: true})).alerts.sort(), both(AT));
});

test('직접 맡은 실행이 도중에 끝나 작업자 감시 범위에서 빠져도 유예가 되풀이되지 않는다(잠금이 남아 있어도)', async () => {
  const stuck = restartMoments(BOSS)[GAPS[0]];
  assert.equal(stuck.locked, true);
  const done = {kind: 'done', role: BOSS, session: sessionOf(BOSS), taskId: 't2', outcome: 'ok', by: TOP, t: stamp(AT)};
  const finished = state => ({...state, entries: [...state.entries, done]});
  for (const [name, from] of [['사라지기 전 순회', AT - 1], ['사라진 순회', AT], ['다음 순회', AT + 1]]) {
    const out = await watch(BOSS, minute => {
      const state = minute < AT ? live(BOSS) : stuck;
      return minute >= from ? finished(state) : state;
    }, {leaf: true});
    const health = out.alerts.filter(a => a.includes(HEALTH));
    assert.equal(health.length, 1, `${name}: ${out.alerts.join(' | ')}`);
    assert.ok([AT, AT + 1].some(minute => health[0] === `${minute}분 ${HEALTH} 죽음`), `${name}: ${health[0]}`);
  }
});

test('근거 없이 사라졌거나 PID가 바뀐 감독은 그 순회에 바로 열린다(앞서 재시작을 끝낸 세대도)', async () => {
  opensAt(await watch(BOSS, upTo(BOSS, gone)), AT, '죽음', '사라짐');
  opensAt(await watch(BOSS, upTo(BOSS, {...alive, pid: '999'})), AT, '모름', 'PID 다름');
  const end = restartMoments(BOSS).끝;
  opensAt(await watch(BOSS, minute => (minute < AT ? end : {...end, pid: null})), AT, '죽음', '재시작 끝난 세대');
});

test('사라진 감독의 원장을 다시 읽지 못하면 가리지 않고 바로 연다', async () => {
  const stopped = restartMoments(BOSS)[GAPS[1]].entries;
  opensAt(await watch(BOSS, upTo(BOSS, {entries: stopped, pid: null, locked: false}), {onRead: (minute, nth) => {
    if (minute === AT && nth > 1) throw new Error('원장 읽기 실패(시험)');
  }}), AT, '죽음', '원장 재읽기 실패');
});

test('감시기 첫 순회부터 죽어 있는 감독은 재시작 근거가 있어도 바로 열린다', async () => {
  const moments = restartMoments(BOSS);
  for (const [gap, kind] of [[GAPS[0], '죽음'], [GAPS[1], '죽음'], [GAPS[2], '모름']])
    opensAt(await watch(BOSS, () => moments[gap]), 0, kind, gap);
});

test('이미 열린 감독 죽음·모름은 재시작 근거가 생겨도 닫히거나 다시 울리지 않고, 새 시작이 기록된 뒤에 닫힌다', async () => {
  const moments = restartMoments(BOSS), gap = {...moments[GAPS[1]], locked: true};
  const dead = await watch(BOSS, minute => (minute < AT ? live(BOSS) : minute === AT ? gone : minute < 6 ? gap : moments.끝));
  assert.deepEqual([dead.alerts, dead.sent.length], [[`${AT}분 ${HEALTH} 죽음`, `6분 ${HEALTH} 죽음 해소`], 1]);
  // 살아 있지만 화면을 못 읽어 열린 모름: 그 상태에서 재시작 틈에 들어가도 닫지 않고 죽음으로 이어진다.
  const blind = {...live(BOSS), screen: new Error('화면 읽기 실패(시험)')};
  const unknown = await watch(BOSS, minute => (minute < AT ? live(BOSS) : minute === AT ? blind : minute < 6 ? gap : moments.끝));
  assert.equal(unknown.alerts[0], `${AT}분 ${HEALTH} 모름`);
  assert.deepEqual(unknown.alerts.filter(line => line.includes('해소')).map(line => line.split(' ')[0]), ['6분'], unknown.alerts.join(' | '));
  // 감시기를 다시 켜 원장에서 이어받은 죽음도 같다.
  const open = {kind: 'alert', id: HEALTH, alertKind: '죽음', level: 'RED', role: BOSS, session: sessionOf(BOSS), recipient: TOP, delivered: true, by: 'watch', t: stamp(0)};
  assert.deepEqual(await watch(BOSS, () => gap, {seeded: [open]}), quiet);
});

// ---- 감독의 기존 유예와 겹치는 자리 ----
const RULE = '─'.repeat(60);
const LIMIT_SCREEN = ["  ⎿ \u00a0You've hit your 5-hour limit · resets 3:10pm (Asia/Seoul)", '',
  '⏺ Usage limit reached · set to continue automatically at 3:10pm', '', RULE, '❯\u00a0', RULE,
  '  ⚠ Usage limit reached · limit resets 3:10pm',
  '    Continuing automatically at 3:10pm · Esc to cancel · /usage-credits to continue now',
  '  ~/Dev/demo[main]', '  Opus 5.5 | effort:medium | ctx:19%', '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n');
const limited = {...live(BOSS), screen: LIMIT_SCREEN}, other = {...alive, pid: '999'};
const healthOnly = out => out.alerts.filter(line => line.includes(HEALTH));

test('겹침 (i): 한도 이월 2순회(PID 불일치) 뒤에는 잠금이 남아 있어도 3순회째 바로 모름이다(2+1 누적 없음)', async () => {
  assert.ok(currentUsageLimit(LIMIT_SCREEN), '한도 표본');
  const out = await watch(BOSS, minute => (minute < AT ? limited : {...other, locked: true}));
  assert.deepEqual(healthOnly(out), [`${AT + 2}분 ${HEALTH} 모름`], out.alerts.join(' | '));
});

for (const [name, screen] of [['빈 화면', '  \n '], ['못 읽은 화면(screenMissed)', null]]) {
  const blank = {...live(BOSS), screen};
  test(`겹침 (ii)~(iv): ${name} 1~2순회 뒤의 계속·진짜 죽음·재시작`, async () => {
    const moments = restartMoments(BOSS), failed = restartMoments(BOSS, {fail: true}).끝;
    const after = tail => minute => (minute < AT ? live(BOSS) : minute < AT + 2 ? blank : tail(minute));
    opensAt(await watch(BOSS, after(() => ({...blank, locked: true}))), AT + 2, '모름', '(ii) 계속 빈 화면은 잠금이 있어도 바로');
    opensAt(await watch(BOSS, after(() => gone)), AT + 2, '죽음', '(iii) 근거 없는 죽음은 바로');
    opensAt(await watch(BOSS, after(() => failed)), AT + 3, '죽음', '(iv) 재시작 실패는 죽은 때부터 1순회');
    for (const gap of GAPS)
      assert.deepEqual(await watch(BOSS, after(minute => (minute === AT + 2 ? moments[gap] : moments.끝))), quiet, `재시작 성공: ${gap}`);
  });
}

test('겹침 (v): 한도 화면이던 감독의 재시작 틈은 헛 죽음·모름이 없고, 실패하면 다음 순회에 죽음이다', async () => {
  const moments = restartMoments(BOSS), failed = restartMoments(BOSS, {fail: true}).끝;
  for (const gap of GAPS) {
    const out = await watch(BOSS, minute => (minute < AT ? limited : minute === AT ? moments[gap] : moments.끝));
    assert.deepEqual(healthOnly(out), [], `${gap}: ${out.alerts.join(' | ')}`);
    assert.ok(out.alerts.every(line => line.includes(LIMIT)), out.alerts.join(' | '));
  }
  const out = await watch(BOSS, minute => (minute < AT ? limited : failed));
  assert.deepEqual(healthOnly(out), [`${AT + 1}분 ${HEALTH} 죽음`], out.alerts.join(' | '));
});

test('겹침: 재시작 직후 새 세션의 화면이 1~2순회 비어 있어도 모름이 없고, 3순회째면 연다', async () => {
  const moments = restartMoments(BOSS);
  for (const gap of GAPS) {
    const blankAfter = count => minute => (minute < AT ? live(BOSS) : minute === AT ? moments[gap]
      : {...moments.끝, ...(minute <= AT + count ? {screen: ''} : {})});
    assert.deepEqual(await watch(BOSS, blankAfter(2)), quiet, gap);
    assert.equal((await watch(BOSS, blankAfter(3))).alerts[0], `${AT + 3}분 ${HEALTH} 모름`, gap);
  }
});

// ======== KDN-TODO-1101: kadan stop·교대 선임 종료의 '끈 직후, 기록 전' ========
const handed = {isSelf: () => false, handoff: () => assert.fail('넘기지 않는다')};
const STOPS = [['kadan stop', {selfStop: handed, recordGone: true}], ['자기 세션 종료의 분리된 꼬리', {selfStop: null, beforeStop: () => {}}],
  ['업무 마감·자유 세션 승격의 끄기', {beforeStop: () => {}}]];
for (const role of [W, BOSS]) {
  const id = role === W ? DEATH : HEALTH;
  for (const [name, extra] of STOPS) test(`${name}: 세션을 끈 직후 기록하기 전에 걸려도 헛 죽음이 없다(${PROFILE[role]})`, async () => {
    const moments = stopMoments(role, extra), gap = moments['끈 직후, 기록 전'];
    assert.deepEqual(await watch(role, upTo(role, gap, moments.끝)), quiet);
    assert.deepEqual([gap.locked, moments.끝.locked], [true, false], '끄는 동안만 잠금을 쥔다');
    opensAt(await watch(role, upTo(role, gap)), AT + 1, '죽음', '기록하지 못하고 멈추면 다음 순회', id);
  });
  test(`교대(swap·refresh)의 선임 종료가 끈 직후 기록하기 전에 걸려도 헛 죽음이 없다(${PROFILE[role]})`, async () => {
    const moments = handoverMoments(role), gap = moments['끈 직후, 기록 전'];
    assert.equal(gap.entries.at(-1).phase, 'transferred');
    // 순회가 책임 이전을 적기 전의 원장을 읽었으면 선임이 아직 감시 범위에 있다.
    const seen = {...gap, first: alive.entries};
    assert.deepEqual(await watch(role, upTo(role, seen, moments.끝)), quiet);
    assert.deepEqual([gap.locked, moments.끝.locked], [true, false], '끄는 동안만 잠금을 쥔다');
    opensAt(await watch(role, upTo(role, {...gap, entries: alive.entries})), AT + 1, '죽음', '기록하지 못하고 멈추면 다음 순회', id);
  });
  test(`일부러 끈 기록이 남은 뒤에는 그대로 죽음이 없고, 잠금이 없는 사라짐은 바로 죽음이다(${PROFILE[role]})`, async () => {
    const {끝} = stopMoments(role);
    assert.deepEqual(await watch(role, upTo(role, 끝)), quiet);
    opensAt(await watch(role, upTo(role, gone)), AT, '죽음', '근거 없음', id);
  });
}

// ======== KDN-TODO-1104: 순회가 원장을 읽은 뒤, 세션 목록을 보기 전에 끄기가 기록·잠금 해제까지 끝난 틈 ========
const sleeping = session => ({sleep: {conversation: {conversation: CONVERSATION,
  conversationStart: startDigest(launchStart(readLedger(HOME).filter(e => e.session === session)))}}});
// 순회의 첫 원장 읽기에는 멈춤이 없고, 다시 읽으면 있다. 잠금은 이미 풀렸다.
const late = moments => {
  assert.equal(moments.끝.locked, false);
  assert.equal(moments.끝.pid, null);
  return {...moments.끝, first: alive.entries};
};
for (const role of [W, BOSS]) {
  const id = role === W ? DEATH : HEALTH;
  for (const [name, extra] of [...STOPS, ['kadan sleep', sleeping]])
    test(`순회가 원장을 읽은 뒤 ${name}이 끝까지 끝나도 헛 죽음이 없다(${PROFILE[role]})`, async () => {
      const moments = stopMoments(role, extra);
      assert.equal(moments.끝.entries.at(-1).sleep === true, extra === sleeping);
      assert.deepEqual(await watch(role, upTo(role, late(moments), moments.끝)), quiet);
    });
  test(`순회가 원장을 읽은 뒤 교대의 선임 종료가 끝까지 끝나도 헛 죽음이 없다(${PROFILE[role]})`, async () => {
    const moments = handoverMoments(role);
    assert.deepEqual(await watch(role, upTo(role, late(moments), moments.끝)), quiet);
  });
  test(`늦게 끝난 끄기: 원장을 다시 읽지 못하거나 멈춤 기록이 없으면 그 순회에 바로 죽음이다(${PROFILE[role]})`, async () => {
    const end = late(stopMoments(role));
    opensAt(await watch(role, upTo(role, end), {onRead: (minute, nth) => {
      if (minute === AT && nth > 1) throw new Error('원장 읽기 실패(시험)');
    }}), AT, '죽음', '재읽기 실패', id);
    opensAt(await watch(role, upTo(role, {...gone, first: alive.entries})), AT, '죽음', '기록 없음', id);
  });
}
test('늦게 끝난 끄기는 업무 owner인 감독에게도 조용하고, 두 감시 범위에 모두 든 감독은 틈 없이 껐을 때와 같다', async () => {
  const moments = stopMoments(BOSS);
  assert.deepEqual(await watch(BOSS, upTo(BOSS, late(moments), moments.끝), {work: true}), quiet);
  // 실행과 답할 질문을 남긴 채 꺼진 감독은 틈과 상관없이 놀고 있음 점검의 '모름'이 한 번 난다. 죽음은 없다.
  const kinds = out => out.alerts.map(line => line.replace(/^\d+분 /u, ''));
  const plain = await watch(BOSS, upTo(BOSS, moments.끝), {leaf: true});
  assert.deepEqual(kinds(plain), [`idle:hierarchy:screen:${BOSS} 모름`]);
  const out = await watch(BOSS, upTo(BOSS, late(moments), moments.끝), {leaf: true});
  assert.deepEqual([kinds(out), out.sent.length, out.popups], [kinds(plain), 1, 0]);
  // KDN-TODO-1105: 일부러 끈 것이므로 화면 고장이 아니라 남긴 일을 적는다. 횟수·id·받는 사람은 그대로다.
  for (const [name, run] of [['틈 없음', plain], ['늦게 끝남', out]]) {
    assert.equal(run.sent.length, 1, name);
    assert.match(run.sent[0], new RegExp(`분 ${TOP} .*상태 확인 필요 ${sessionOf(BOSS)} `
      + String.raw`\(맡은 일을 남기고 꺼짐: 실행 1건 · 답할 질문 1건\)$`, 'u'), name);
  }
});
// 일부러 끈 것이 확인되지 않으면 예전 글 그대로다. 근거는 그 세션의 마지막 수명 기록이다.
test('일부러 끈 감독만 새 사유를 쓴다: 갑작스러운 죽음·재시작 실패·읽기 실패는 그대로, 잠재움은 조용하다', async () => {
  const idle = `idle:hierarchy:screen:${BOSS} 모름`, screen = out => out.sent.filter(line => line.includes('상태 확인 필요'));
  const none = out => assert.ok(!out.sent.some(line => line.includes('맡은 일을 남기고 꺼짐')), out.sent.join(' / '));
  const stop = extra => ({...gone, entries: [...base(), {kind: 'stop', role: BOSS, session: sessionOf(BOSS), by: TOP, t: stamp(AT), ...extra}]});
  for (const [name, state] of [['갑작스러운 죽음', gone], ['restart: true stop 뒤 못 돌아옴', stop({restart: true})]]) {
    const out = await watch(BOSS, upTo(BOSS, state), {leaf: true});
    assert.ok(out.alerts.some(line => line.endsWith(' 죽음')), `${name}: ${out.alerts.join(' / ')}`);
    none(out);
  }
  const unread = await watch(BOSS, upTo(BOSS, {...live(BOSS), screen: new Error('화면 읽기 실패(시험)')}), {leaf: true});
  none(unread);
  assert.ok(screen(unread).length > 0, `읽기 실패는 여전히 알린다: ${unread.sent.join(' / ')}`);
  for (const line of screen(unread)) assert.match(line, /화면 읽기 실패/u);
  const slept = await watch(BOSS, upTo(BOSS, stop({sleep: true})), {leaf: true});
  assert.ok(!slept.alerts.some(line => line.includes(idle)), slept.alerts.join(' / '));
  none(slept);
});
test('화면 확인 경보의 글: 남은 건수는 0이 아닌 쪽만 적고, 일부러 끈 것이 아니면 예전 글이다', () => {
  const parents = new Map([['x', 'top'], ['top', '@user']]), send = {kind: 'send', role: 'x', t: stamp(0)};
  const body = (entries, {state, stopped = true} = {}) => {
    const excluded = Object.assign(() => false, {answers: () => false, questions: () => [], userWait: () => false});
    const alerts = assessHierarchyIdle(entries, new Map(state ? [['kadan-x', state]] : []), T0, MIN, parents, excluded, null, null,
      new Set(), () => stopped);
    assert.deepEqual(alerts.map(a => [a.id, a.kind, a.session]), [['idle:hierarchy:screen:x', '모름', 'kadan-x']]);
    return formatAlertBody(alerts[0]);
  };
  const run = id => ({...send, taskId: id}), ask = id => ({...send, taskId: `mail:${id}`, peerRequest: true, mailId: id, asker: 'top'});
  const left = tail => `상태 확인 필요 kadan-x (맡은 일을 남기고 꺼짐${tail})`;
  // peerRequest가 있어야 하위 없는 역할도 감독으로 친다. 실행만 남은 경우는 하위가 있는 감독으로 본다.
  parents.set('y', 'x');
  assert.equal(body([run('a'), run('b')]), left(': 실행 2건'));
  assert.equal(body([ask('q')]), left(': 답할 질문 1건'));
  assert.equal(body([run('a'), ask('q'), ask('r')]), left(': 실행 1건 · 답할 질문 2건'));
  assert.equal(body([run('work:qa/w')]), left(''), '업무만 남으면 실행이라고 세지 않는다');
  assert.equal(body([run('a')], {stopped: false}), '상태 확인 필요 kadan-x (화면 읽기 실패: 화면 없음)');
  assert.equal(body([run('a')], {stopped: false, state: {alive: true, digest: null, screenError: '읽기 오류'}}),
    '상태 확인 필요 kadan-x (화면 읽기 실패: 읽기 오류)');
});
test('다시 읽은 원장의 마지막이 멈춤이어도 살아 있는 다른 PID는 가리지 않고 바로 모름이다', async () => {
  opensAt(await watch(BOSS, upTo(BOSS, {...late(stopMoments(BOSS)), pid: '999'})), AT, '모름', 'PID 다름');
});

// ---- 잠금: 못 잡음·예외·순서·잔류 ----
// 5초 기다림을 실제로 기다리지 않는다: 시계를 부를 때마다 3초씩 나아가게 한다.
const fastClock = (t, onTick = () => {}) => {
  let now = T0;
  t.mock.method(Date, 'now', () => { onTick(); return (now += 3000); });
};
const reviveLock = path.join(HOME, 'revive.lock2');
const held = file => fs.lstatSync(file, {throwIfNoEntry: false}) !== undefined;
function stopRig(role, {pid = '10', onStop = () => {}, ...extra} = {}) {
  const session = sessionOf(role), stops = [];
  appendLedger({kind: 'start', floor: 'tmux', role, session, panePid: pid, cwd, cmd: CMD, by: TOP}, HOME);
  const state = {pid};
  const floor = {name: 'tmux', alive: () => state.pid !== null, pid: () => state.pid, list: () => [],
    stop: name => { stops.push(name); onStop(); state.pid = null; }};
  const run = more => stopRole({role, session, home: HOME, floor, lookup: () => ({conversationMissing: 'timeout'}), readWorks: () => [],
    log() {}, warn() {}, ...extra, ...more});
  const recorded = () => readLedger(HOME).filter(e => e.kind === 'stop' && e.session === session).length;
  return {session, stops, state, run, recorded, lock: recoveryLockPath(HOME, session)};
}

test('복원 잠금을 못 잡으면 던지지 않고 거절한다: 끄지 않고, 멈춤 표시·기록·revive 잠금을 남기지 않고, 남의 잠금은 그대로 둔다', t => {
  const rig = stopRig('대시보드');
  fs.mkdirSync(rig.lock, {recursive: true});
  fastClock(t);
  const result = rig.run();
  t.mock.restoreAll();
  assert.deepEqual([result.ok, result.code], [false, 1]);
  assert.ok(result.message.includes(rig.lock), result.message);
  assert.deepEqual([rig.stops, rig.recorded(), held(rig.lock), held(reviveLock)], [[], 0, true, false]);
  assert.equal(readReviveState(HOME).targets?.['대시보드'], undefined);
  fs.rmdirSync(rig.lock);
  assert.equal(rig.run().ok, true, '잠금이 풀리면 그대로 끈다');
});

test('기반 프로세스는 revive 잠금을 먼저 쥔 채 복원 잠금을 쥐고, 끝나면 둘 다 푼다', () => {
  let during;
  const rig = stopRig('watch', {onStop: () => { during = [held(reviveLock), held(rig.lock)]; }});
  assert.equal(rig.run().ok, true);
  assert.deepEqual([during, held(reviveLock), held(rig.lock)], [[true, true], false, false]);
});

test('끄기 직전 확인·끄기·기록 단계 어디서 예외가 나도 복원 잠금이 남지 않는다', () => {
  const boom = () => { throw new Error('시험 예외'); };
  const cases = {'끄기 직전 확인': [{}, {beforeStop: boom}], 끄기: [{onStop: boom}, {}], '끈 뒤': [{}, {log: boom}]};
  for (const [name, [options, more]] of Object.entries(cases)) {
    const rig = stopRig(`qa-예외-${name.replaceAll(' ', '-')}`, options), result = rig.run(more);
    assert.deepEqual([result.ok, result.stopped === true, held(rig.lock)], [false, name === '끈 뒤', false], name);
  }
});

test('재시작이 끝나기를 기다린 끄기는 새 세대를 끄지 않는다', t => {
  const rig = stopRig('qa-기다림');
  fs.mkdirSync(rig.lock, {recursive: true});
  let ticks = 0;
  fastClock(t, () => { if (++ticks === 2) { rig.state.pid = '11'; fs.rmdirSync(rig.lock); } });
  const result = rig.run();
  t.mock.restoreAll();
  assert.deepEqual([result.ok, rig.stops, rig.recorded(), held(rig.lock)], [false, [], 0, false]);
});

test('교대: 복원 잠금을 못 잡으면 선임을 살려 두고 transferred에 남아 다시 finish로 이어간다', t => {
  const rig = handoverRig(BOSS);
  lock(BOSS, true);
  fastClock(t);
  assert.throws(rig.finish, error => error.lockBusy === true);
  t.mock.restoreAll();
  assert.deepEqual([rig.h.status(rig.id).phase, rig.live.has(sessionOf(BOSS)), isLocked(BOSS)], ['transferred', true, true]);
  assert.ok(!fs.existsSync(path.join(HOME, 'handovers/.lock')));
  lock(BOSS, false);
  assert.equal(rig.finish().phase, 'complete');
  assert.deepEqual([rig.rows.filter(e => e.kind === 'stop').length, isLocked(BOSS)], [1, false]);
});

test('교대: 끈 뒤 창 정리에서 예외가 나도 잠금이 남지 않고 다시 finish로 기록을 마친다', () => {
  let failed = false;
  const rig = handoverRig(BOSS, {closeWindow: () => { if (!failed) { failed = true; throw new Error('시험 예외'); } return {}; }});
  assert.throws(rig.finish, /시험 예외/);
  assert.deepEqual([rig.h.status(rig.id).phase, isLocked(BOSS), fs.existsSync(path.join(HOME, 'handovers/.lock'))], ['transferred', false, false]);
  assert.equal(rig.finish().phase, 'complete');
  assert.equal(rig.rows.filter(e => e.kind === 'stop').length, 1);
});

test('자기 세션을 끄는 명령은 복원 잠금을 쥐지 않은 채 넘기고, 분리된 꼬리가 잠금 안에서 끈다', () => {
  let atHandoff, atStop;
  const rig = stopRig('qa-자기종료', {onStop: () => { atStop = held(rig.lock); }});
  const handoff = () => { atHandoff = held(rig.lock); return {logPath: '/log/qa'}; };
  rig.run({selfStop: {isSelf: () => true, handoff}});
  assert.deepEqual([atHandoff, held(rig.lock), rig.stops, rig.recorded()], [false, false, [], 0]);
  assert.equal(rig.run({selfStop: null}).ok, true);
  assert.deepEqual([atStop, held(rig.lock), rig.recorded()], [true, false, 1]);
});

// ======== KDN-TODO-513: 감시기를 다시 켠 뒤의 감독 '모름'(빈 화면) ========
const openUnknown = {kind: 'alert', id: HEALTH, alertKind: '모름', level: 'AMBER', role: BOSS, session: sessionOf(BOSS),
  recipient: TOP, delivered: true, by: 'watch', t: stamp(0)};
test('513: 열린 모름을 이어받은 감시기는 감독 화면이 계속 비어 있으면 닫지도 다시 알리지도 않는다', async () => {
  for (const screen of ['', '  \n ']) {
    const blank = {...live(BOSS), screen};
    // 다시 켜기 전: 3순회째에 한 번 열린다.
    opensAt(await watch(BOSS, minute => (minute < AT ? live(BOSS) : blank)), AT + 2, '모름', '열림');
    assert.deepEqual(await watch(BOSS, () => blank, {seeded: [openUnknown]}), quiet);
  }
});

test('513: 다시 켠 뒤 화면이 돌아와 있으면 첫 순회에 닫고, 빈 화면 뒤에 돌아오면 그 순회에 닫는다', async () => {
  const closed = minute => ({alerts: [`${minute}분 ${HEALTH} 모름 해소`], sent: [], popups: 0});
  assert.deepEqual(await watch(BOSS, () => live(BOSS), {seeded: [openUnknown]}), closed(0));
  assert.deepEqual(await watch(BOSS, minute => ({...live(BOSS), ...(minute < 2 ? {screen: ''} : {})}), {seeded: [openUnknown]}), closed(2));
});

test('513: 닫힌 뒤의 빈 화면과, 열린 모름이 없던 재시작은 지금처럼 3순회째에 연다', async () => {
  const again = await watch(BOSS, minute => ({...live(BOSS), ...(minute >= 2 ? {screen: ''} : {})}), {seeded: [openUnknown]});
  assert.deepEqual(again.alerts, [`0분 ${HEALTH} 모름 해소`, `4분 ${HEALTH} 모름`]);
  opensAt(await watch(BOSS, () => ({...live(BOSS), screen: ''})), 2, '모름', '열린 모름 없음');
  opensAt(await watch(BOSS, () => ({...live(BOSS), screen: ''}), {seeded: [openUnknown, {...openUnknown, resolved: true}]}), 2, '모름', '이미 닫힘');
});

test('513: 읽기 실패·PID 불일치로 열린 모름도 닫혔다 다시 열리지 않고, 세션이 사라지면 그대로 이어진다', async () => {
  const blind = {...live(BOSS), screen: new Error('화면 읽기 실패(시험)')};
  for (const state of [blind, {...alive, pid: '999'}]) assert.deepEqual(await watch(BOSS, () => state, {seeded: [openUnknown]}), quiet);
  const mixed = await watch(BOSS, minute => (minute === 1 ? blind : {...live(BOSS), screen: ''}), {seeded: [openUnknown]});
  assert.deepEqual(mixed, quiet);
});

// ======== KDN-TODO-244: 재시작 근거가 없는 감독의 새 시작(`kadan stop` 뒤 `kadan start`) ========
const startedBoss = at => {
  const stopped = [...base(), {kind: 'stop', role: BOSS, session: sessionOf(BOSS), by: TOP, t: stamp(at - 0.1)}];
  const entries = [...stopped, {...base()[1], panePid: '200', t: stamp(at)}], first = alive.entries;
  return {
    end: {entries, pid: '200', locked: false},
    '목록에는 없고 그 직후 새로 떴음': {entries, first, pid: null, pidNow: '200', locked: false},
    '원장은 옛것, 목록은 새 PID': {entries, first, pid: '200', locked: false},
    '세션은 떴고 시작 기록은 아직': {entries: stopped, pid: '200', created: (T0 + at * MIN) / 1000, locked: false},
  };
};
for (const [name, options] of SCOPES) test(`244: 새로 시작한 지 1분 안의 살아 있는 감독은 죽음·모름이 아니다(${name})`, async () => {
  const at = startedBoss(AT - 0.2);
  for (const gap of Object.keys(at).slice(1)) assert.deepEqual(await watch(BOSS, upTo(BOSS, at[gap], at.end), options), quiet, gap);
});

test('244: 1분 안이라도 감독 프로세스가 없으면 바로 죽음이고, 1분이 지나도 어긋나 있으면 모름이다', async () => {
  const at = startedBoss(AT - 0.2);
  opensAt(await watch(BOSS, upTo(BOSS, {...at.end, first: alive.entries, pid: null})), AT, '죽음', '프로세스 없음');
  opensAt(await watch(BOSS, upTo(BOSS, at['세션은 떴고 시작 기록은 아직'])), AT + 1, '모름', '기록이 끝내 없음');
});

test('513: 이어받기는 원장을 더 읽지 않는다(열린 모름이 있든 없든 순회마다 읽기 횟수가 같다)', async () => {
  const readsWith = async seeded => {
    const reads = {};
    await watch(BOSS, () => ({...live(BOSS), screen: ''}), {seeded, onRead: minute => { reads[minute] = (reads[minute] ?? 0) + 1; }});
    return reads;
  };
  assert.deepEqual(await readsWith([openUnknown]), await readsWith([]));
});
