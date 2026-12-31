import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {setImmediate} from 'node:timers/promises';
import {runWatch} from '../src/watch-runner.mjs';
import {assessRoles} from '../src/watch.mjs';
import {collectRoles, changeDigest} from '../src/watch-roles.mjs';
import {assessSupervisorIdle} from '../src/watch-supervisor.mjs';
import {capturePane, tmux, tmuxFloor} from '../src/floor-tmux.mjs';
import {WAITING_CAP_MS} from '../src/watch-waiting-stop.mjs';

// 살아 있는 작업자의 화면을 tmux가 못 읽은 순회(capture-pane 종료 코드가 0이 아님)를 '화면이 바뀌었다'로 읽지 않는다(2026-12-27).
// 격리 tmux에 진짜 세션을 띄우고, PATH 앞에 둔 가짜 tmux가 작업자의 capture-pane만 실패시킨다(나머지 명령은 진짜 tmux로 넘긴다).
// 시계·전송기는 가짜다. 감시기는 실제 바닥(tmuxFloor)과 capturePane을 그대로 쓰고, 세션 목록만 띄운 두 세션으로 고정한다.
// 목록을 순회마다 실제로 읽으면 부하로 한 번만 실패해도 감시기가 그 순회를 통째로 쉬어 기대 순회가 밀린다(KDN-TODO-1137).
// 목록 읽기 실패 때의 동작은 watch-session-list-failure.test.mjs가 본다.
delete process.env.TMUX;
delete process.env.TMUX_PANE;
// 실행기가 준 소켓은 모든 시험 파일이 함께 쓴다. 다른 파일이 거기에 kill-server를 치면 이 시험의 세션이 도중에 죽어
// '모름' 대신 '죽음'이 나온다(2026-12-31 main CI 52798596315). 이 파일만의 소켓을 쓴다.
process.env.KADAN_SOCKET = `krf${process.pid}`;
const realTmux = spawnSync('/bin/sh', ['-c', 'command -v tmux'], {encoding: 'utf8'}).stdout.trim();
const skip = !realTmux;

const WORKER = 'qa-worker', BOSS = 'qa-감독', SESSION = `kadan-${WORKER}`, BOSS_SESSION = `kadan-${BOSS}`;
const KEY = 'qa/qa-task';
const epoch = Date.parse('2026-12-20T00:00:00Z');
const MINUTE = 60_000;
const stamp = ms => new Date(epoch + ms).toISOString();

// failRole: 화면 읽기를 실패시킬 역할(기본은 작업자).
function fixture(t, {blankWorker = false, worker = WORKER, boss = BOSS, failRole = worker} = {}) {
  const session = `kadan-${worker}`, bossSession = `kadan-${boss}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-read-fail-'));
  const failFlag = path.join(dir, 'fail'), textFile = path.join(dir, 'screen.txt');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'tmux'), `#!/bin/sh
if [ -e '${failFlag}' ]; then
  case " $* " in *" capture-pane "*"=kadan-${failRole}:"*) echo 'fake capture failure' >&2; exit 1;; esac
fi
exec '${realTmux}' "$@"
`, {mode: 0o755});
  const script = path.join(dir, 'screen.mjs');
  // 글자 파일이 바뀌면 화면을 지우고 새로 쓴다.
  fs.writeFileSync(script, `import fs from 'node:fs';
let last = null;
setInterval(() => {
  const text = fs.readFileSync(${JSON.stringify(textFile)}, 'utf8');
  if (text !== last) { last = text; process.stdout.write('\\x1b[2J\\x1b[H' + text); }
}, 20);
`);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  fs.writeFileSync(textFile, 'first screen\r\n');
  const open = (name, argv) => {
    const made = tmux(['new-session', '-d', '-s', name, '-x', '80', '-y', '12', ...argv]);
    assert.equal(made.status, 0, made.stderr);
  };
  open(session, blankWorker ? ['cat'] : [process.execPath, script]);
  open(bossSession, [process.execPath, script]); // 빈 화면이면 감독 점검이 못 읽음으로 센다
  t.after(() => {
    for (const name of [session, bossSession]) tmux(['kill-session', '-t', `=${name}`]);
    process.env.PATH = oldPath;
  });
  const waitFor = (text, name = session) => {
    const deadline = Date.now() + 5_000;
    while (!(capturePane(name) ?? '').includes(text)) {
      if (Date.now() > deadline) throw new Error(`화면이 그려지지 않음: ${text}`);
      spawnSync('sleep', ['0.02']);
    }
  };
  if (!blankWorker) waitFor('first screen');
  waitFor('first screen', bossSession);
  const live = [session, bossSession].map(name =>
    ({session: name, alive: true, pid: tmuxFloor.pid(name), attached: '0', created: epoch / 1000}));
  for (const {session: name, pid} of live) assert.ok(pid, `${name}: 세션 PID를 읽었다`);
  const start = (role, panePid) => ({kind: 'start', role, session: `kadan-${role}`, panePid, harness: 'codex', model: 'm', t: stamp(0)});
  return {
    worker, boss, failSession: `kadan-${failRole}`,
    floor: {...tmuxFloor, list: () => live},
    starts: [start(worker, live[0].pid), start(boss, live[1].pid)],
    fail: on => { if (on) fs.writeFileSync(failFlag, ''); else if (fs.existsSync(failFlag)) fs.renameSync(failFlag, `${failFlag}.off`); },
    show: text => {
      const lines = text.split('\n');
      fs.writeFileSync(textFile, `${lines.join('\r\n')}\r\n`);
      for (const line of lines) waitFor(line);
    },
  };
}

// failing(cycle): 그 순회에 failRole의 화면 읽기를 실패시키는가. alerts는 그 역할의 경보만이다. show: {순회: 새 화면 글}.
async function simulate(f, {cycles, intervalMs = MINUTE, activity = 'running', failing = () => false, show = {},
  stallN = 3} = {}) {
  const {worker, boss} = f, session = `kadan-${worker}`;
  let cycle = 0;
  const before = () => { if (show[cycle]) f.show(show[cycle]); f.fail(failing(cycle)); };
  const card = {id: 'qa-task', key: KEY, role: worker, board: 'qa', status: 'assigned', workType: 'execution',
    activity, activityRole: worker, activityAt: stamp(0), at: stamp(0), noteKind: 'progress', note: '대기', by: worker};
  const entries = [...f.starts, {kind: 'send', role: worker, session, taskId: 'qa-task', executionKey: KEY, by: boss, t: stamp(0)}];
  const sent = [], rows = [];
  const controller = new AbortController();
  before();
  await runWatch({signal: controller.signal, intervalMs, stallN, stallAfterMs: stallN * intervalMs, idleMs: 1_000 * MINUTE,
    parents: new Map([[worker, boss], [boss, '@user']]), routes: new Map(), superRole: null, now: () => epoch + cycle * intervalMs, floor: f.floor,
    readEntries: () => entries, readCards: () => [card], readWorks: () => [], readDecisions: () => [],
    sendAlert: (role, message) => sent.push({cycle, role, message}), sendNudge: () => {},
    record: e => { entries.push({...e, t: stamp(cycle * intervalMs)}); rows.push({...e, cycle}); },
    spawn: () => ({status: 0, stdout: ''}), print: () => {},
    sleep: async () => { await setImmediate(); if (++cycle >= cycles) controller.abort(); else before(); }});
  f.fail(false);
  const alerts = rows.filter(e => e.kind === 'alert' && e.session === f.failSession);
  const of = (kind, resolved) => alerts.filter(e => e.alertKind === kind && Boolean(e.resolved) === resolved).map(e => e.cycle);
  return {alerts, sent, opened: kind => of(kind, false), closed: kind => of(kind, true)};
}

test('F13: 화면 읽기가 계속 실패하면 거짓 정체가 아니라 화면 읽기 실패로 알린다', {skip}, async t => {
  const run = await simulate(fixture(t), {cycles: 9, failing: () => true});
  assert.deepEqual(run.opened('정체'), []);
  assert.deepEqual(run.opened('모름'), [0]);
  assert.ok(run.alerts.some(e => e.id === `screen-read:${SESSION}`));
  assert.ok(run.sent.some(m => m.role === BOSS && m.message.includes('화면 읽기 실패')));
});

test('F13: 열린 정체 경보는 한 번 못 읽어도 닫혔다 다시 울리지 않고, 화면이 바뀌면 해소된다', {skip}, async t => {
  const run = await simulate(fixture(t), {cycles: 12, failing: cycle => cycle === 5, show: {9: 'second screen'}});
  assert.deepEqual([run.opened('정체'), run.closed('정체')], [[3], [9]]);
  assert.deepEqual([run.opened('모름'), run.closed('모름')], [[5], [6]]);
});

test('F13: 정체가 열리기 전에 한 번 못 읽으면 그 순회만 빼고 이어 센다', {skip}, async t => {
  const run = await simulate(fixture(t), {cycles: 8, failing: cycle => cycle === 2});
  assert.deepEqual([run.opened('정체'), run.closed('정체')], [[4], []], '실패가 없으면 3, 한 순회 늦어진 4');
});

// 운영 기본처럼 정체 기준(5분)이 멈춤(4분)보다 길다. 화면은 codex의 빈 입력창이다.
const idleScreen = head => `${head}\n› Ask Codex to do anything\n  gpt-6-astra medium · 63% used`;

test('12-28 F03: 열린 멈춤은 한 번 못 읽어도 닫히거나 정체·멈춤으로 다시 울리지 않고, 화면이 바뀌면 해소된다', {skip}, async t => {
  const run = await simulate(fixture(t), {cycles: 17, stallN: 5, failing: cycle => cycle === 8,
    show: {0: idleScreen('answer one'), 15: idleScreen('answer two')}});
  assert.deepEqual([run.opened('멈춤'), run.closed('멈춤')], [[4], [15]]);
  assert.deepEqual(run.opened('정체'), []);
  assert.deepEqual([run.opened('모름'), run.closed('모름')], [[8], [9]]);
});

test('12-28 F03: 멈춤이 열리기 전에 한 번 못 읽으면 그 순회만 빼고 이어 세고, 정체가 앞질러 울리지 않는다', {skip}, async t => {
  const run = await simulate(fixture(t), {cycles: 10, stallN: 5, failing: cycle => cycle === 4,
    show: {0: idleScreen('answer one')}});
  assert.deepEqual([run.opened('멈춤'), run.closed('멈춤'), run.opened('정체')], [[5], [], []]);
});

const CAP_STEP = 5 * MINUTE, CAP_CYCLES = WAITING_CAP_MS / CAP_STEP;

test('F14: 대기중장기정지는 한 번 못 읽어도 0부터 다시 세지 않는다', {skip}, async t => {
  const run = await simulate(fixture(t), {cycles: CAP_CYCLES + 4, intervalMs: CAP_STEP, activity: 'waiting', failing: cycle => cycle === 9});
  assert.deepEqual([run.opened('대기중장기정지'), run.closed('대기중장기정지')], [[CAP_CYCLES + 1], []],
    '못 읽은 순회 하나만큼만 늦다');
});

test('F14: 열린 대기중장기정지는 한 번 못 읽어도 해소로 닫히거나 다시 가지 않는다', {skip}, async t => {
  const run = await simulate(fixture(t), {cycles: CAP_CYCLES * 2 + 6, intervalMs: CAP_STEP, activity: 'waiting',
    failing: cycle => cycle === CAP_CYCLES + 2});
  assert.deepEqual([run.opened('대기중장기정지'), run.closed('대기중장기정지')], [[CAP_CYCLES], []]);
});

test('막 띄운 세션의 정상 빈 화면은 화면 읽기 실패가 아니다', {skip}, async t => {
  const f = fixture(t, {blankWorker: true});
  const screen = capturePane(SESSION);
  assert.equal(typeof screen, 'string');
  assert.equal(screen.trim(), '');
  const run = await simulate(f, {cycles: 3});
  assert.deepEqual(run.opened('모름'), []);
});

// 감독은 이름이 아니라 관계표로 가린다: kadan take·refresh가 만드는 `-2` 감독도, 이름에 감독이 없는 감독도 같은 유예를 받는다.
for (const boss of [BOSS, 'qa-감독-2', 'qa-슈퍼감독-2', 'qa-boss']) {
  test(`감독 ${boss}: 화면을 두 순회까지 못 읽어도 모름으로 알리지 않고, 세 번째에 알린다`, {skip}, async t => {
    const f = fixture(t, {boss, failRole: boss});
    const brief = await simulate(f, {cycles: 6, failing: cycle => cycle === 2 || cycle === 3});
    assert.deepEqual([brief.opened('모름'), brief.closed('모름'), brief.opened('죽음')], [[], [], []]);
    const long = await simulate(f, {cycles: 7, failing: cycle => cycle >= 2 && cycle <= 4});
    assert.deepEqual([long.opened('모름'), long.closed('모름'), long.opened('죽음')], [[4], [5], []]);
  });
}

test('이름이 감독으로 끝나도 하위가 없는 작업자면 작업자 규칙을 쓴다(F13·F14)', {skip}, async t => {
  const f = fixture(t, {worker: 'qa-점검-감독', boss: 'qa-boss'});
  const stall = await simulate(f, {cycles: 8, failing: cycle => cycle === 5});
  assert.deepEqual([stall.opened('정체'), stall.closed('정체')], [[3], []]);
  assert.deepEqual([stall.opened('모름'), stall.closed('모름')], [[5], [6]]);
  const cap = await simulate(f, {cycles: CAP_CYCLES + 4, intervalMs: CAP_STEP, activity: 'waiting', failing: cycle => cycle === 9});
  assert.deepEqual([cap.opened('대기중장기정지'), cap.closed('대기중장기정지')], [[CAP_CYCLES + 1], []]);
});

test('감독 목록 없이 부르면 이름으로 가린다: 번호 붙은 감독은 감독, 감독보조는 작업자다', () => {
  const observe = (role, options) => {
    const session = `kadan-${role}`;
    const floor = {list: () => [{session, pid: 1}], read: () => null};
    const roles = collectRoles(floor, [{kind: 'start', role, session, panePid: 1, t: stamp(0)}], null, null, options);
    return [roles.observations.get(session).screen, roles.screenAlerts.length];
  };
  for (const role of ['감독', 'qa-감독', 'qa-감독-2', 'qa-슈퍼감독-2']) assert.deepEqual(observe(role), ['', 0], role);
  for (const role of [WORKER, 'qa-작업자-감독보조', 'qa-boss']) assert.deepEqual(observe(role), [null, 1], role);
  assert.deepEqual(observe('qa-boss', {supervisorSessions: new Set(['kadan-qa-boss'])}), ['', 0]);
  assert.deepEqual(observe('qa-감독', {supervisorSessions: new Set()}), [null, 1], '목록이 있으면 이름은 보지 않는다');
});

// --- 판정 함수 단독 ---
const TEXT = '• 같은 화면\n';
const seen = (screen, more = {}) => new Map([[SESSION, {role: WORKER, alive: true, pid: 1, expectedPid: 1, harness: 'codex', screen,
  digest: screen == null ? null : changeDigest(screen), screenError: screen == null ? '빈 응답' : null, doneMarker: null, ...more}]]);
const step = (states, screen, {elapsedMs = MINUTE, open, more} = {}) =>
  assessRoles(states, seen(screen, more), elapsedMs, MINUTE, 3, elapsedMs > 3 * MINUTE, open);
const after = (count, screen = TEXT) => {
  let result = {states: new Map(), alerts: []};
  for (let i = 0; i < count; i++) result = step(result.states, screen);
  return result;
};
const counts = result => { const s = result.states.get(SESSION); return [s.stallCount, s.unchangedMs]; };

test('못 읽은 순회는 정체 횟수·시간을 얼리고, 다시 읽혀 같으면 잇고 다르면 0부터 센다', () => {
  const open = after(4);
  assert.deepEqual([counts(open), open.alerts.map(a => a.id)], [[3, 3 * MINUTE], [`stall:${SESSION}`]]);
  let blind = open;
  for (let i = 0; i < 3; i++) blind = step(blind.states, null);
  assert.deepEqual([counts(blind), blind.alerts.map(a => a.id)], [[3, 3 * MINUTE], [`stall:${SESSION}`]]);
  assert.equal(blind.states.get(SESSION).digest, null, '감독 점검이 보는 지문은 비워 둔다');
  assert.deepEqual(counts(step(blind.states, TEXT)), [4, 4 * MINUTE]);
  const changed = step(blind.states, '• 새 화면\n');
  assert.deepEqual([counts(changed), changed.alerts], [[0, 0], []]);
});

test('못 읽은 순회에 잠든 공백·죽음·PID 교체가 끼면 예전처럼 0부터 센다', () => {
  const open = after(4).states;
  assert.deepEqual(counts(step(open, null, {elapsedMs: 60 * MINUTE})), [0, 0]);
  assert.deepEqual(counts(step(open, null, {more: {alive: false}})), [0, 0]);
  assert.deepEqual(counts(step(open, null, {more: {pid: 2, expectedPid: 2}})), [0, 0]);
});

test('못 읽은 순회는 가려져 있던 정체를 새로 열지 않는다', () => {
  const open = after(4).states;
  assert.deepEqual(step(open, null, {open: new Set()}).alerts, []);
  assert.equal(step(open, null, {open: new Set([`stall:${SESSION}`])}).alerts.length, 1);
});

test('일하는 화면을 한 번 못 읽어도 다음 순회를 멈춘 화면으로 세지 않는다', () => {
  const working = clock => `• Working (${clock} • esc to interrupt)\n\n› Ask Codex to do anything\n`;
  const first = step(new Map(), working('1m 00s')), second = step(first.states, working('2m 00s'));
  const back = step(step(second.states, null).states, working('4m 00s'));
  assert.deepEqual(counts(back), [0, 0]);
});

test('완료로 잡아 둔 화면은 한 번 못 읽어도 정체로 넘어가지 않는다', () => {
  const marker = {doneMarker: {taskId: 'qa-task', result: 'ok'}};
  const held = step(after(1).states, TEXT, {more: marker});
  let result = step(step(held.states, TEXT).states, null);
  for (let i = 0; i < 5; i++) result = step(result.states, TEXT);
  assert.equal(result.states.get(SESSION).stallCount, 0);
});

test('일하는 하위 작업자의 화면을 못 읽은 순회에 감독을 놀고 있다고 알리지 않는다', () => {
  const dispatch = {kind: 'send', role: WORKER, session: SESSION, taskId: 'qa-task', executionKey: KEY, by: BOSS, t: stamp(0)};
  const boss = {role: BOSS, alive: true, digest: 'same', unchangedMs: 60 * MINUTE};
  const alertsWith = worker => assessSupervisorIdle([dispatch], new Map([[BOSS_SESSION, boss], [SESSION, worker]]),
    epoch + 60 * MINUTE, 15 * MINUTE, false, new Map([[WORKER, BOSS], [BOSS, 'qa-top'], ['qa-top', '@user']]))
    .filter(a => a.kind === '놀고 있음');
  const states = [step(after(1).states, '• 새 화면\n').states, null];
  states[1] = step(states[0], null).states;
  assert.deepEqual(states.map(s => alertsWith(s.get(SESSION))), [[], []]);
});
