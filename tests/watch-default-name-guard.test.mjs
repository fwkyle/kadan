// 감시기 기본 이름 보호(2026-12-04 사고: 시험 밖 탐침이 운영 감시기와 같은 프로세스 이름 'kadan-watch'로 남아, restart watch가
// 그것을 살아 있는 운영 감시기로 보고 새로 띄우지 않았다).
// - X1: 감시기 본체(runWatch)는 home 없이 불리면 프로세스 이름을 바꾸기 전에 거절한다.
// - X2·X3: restart watch의 생존 판정은 이름만이 아니라 kadan-watch tmux 세션 소속(pane 프로세스와 그 자손)까지 본다.
// 이 파일은 실제 tmux·실제 프로세스 목록·실제 신호를 쓰지 않는다: 세션 유무·pane PID·프로세스 목록·부모 표·끄기·띄우기는 모두 넣어 준
// 가짜다. 프로세스 이름도 바꾸지 않는다(본체를 부르는 단언은 "이름을 바꾸기 전에 거절"을 소스에서 먼저 확인한 뒤에만 돈다).
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {restartInfra} from '../src/infra-restart.mjs';
import {infraDeps, watchSessionPids} from '../src/commands/infra-restart.mjs';

const newHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-watch-guard-'));
const STRANGER = 72090;

// 가짜 세계: kadan-watch 세션(pane PID 500) 안에서 운영 감시기(PID 501)가 돌고, 세션 밖에 같은 이름의 낯선 프로세스가 있을 수 있다.
// oldDies: 세션을 끄면 옛 감시기가 바로 사라지는가. newStarts: 새 세션을 띄우면 그 안에서 새 감시기(PID 601)가 뜨는가.
function world({strangers = [STRANGER], oldDies = true, newStarts = true} = {}) {
  const home = newHome();
  const state = {sessionAlive: true, panePid: 500, stops: 0, startCalls: [],
    processes: [{pid: 501, startedAt: null}, ...strangers.map(pid => ({pid, startedAt: null}))],
    parents: new Map([[500, 1], [501, 500], ...strangers.map(pid => [pid, 1])])};
  const options = {
    alive: () => state.sessionAlive, pid: () => state.panePid,
    watchProcesses: () => state.processes.map(item => ({...item})),
    parentMap: () => new Map(state.parents),
    stopSession: () => {
      state.stops++;
      state.sessionAlive = false;
      // 세션이 꺼지면 옛 감시기는 사라지거나, 아직 죽지 않았으면 부모가 1로 바뀐다(나중에는 세션 소속이었는지 가릴 수 없다).
      if (oldDies) { state.processes = state.processes.filter(item => item.pid !== 501); state.parents.delete(501); }
      else state.parents.set(501, 1);
      state.parents.delete(500);
    },
    startWatch: ({running, outsidePids} = {}) => {
      const seen = (running ? running() : state.processes).map(item => item.pid);
      state.startCalls.push({running: seen, outsidePids: outsidePids ?? null});
      if (seen.length) return 'reused';
      if (state.sessionAlive) return 'blocked';
      state.sessionAlive = true; state.panePid = 600; state.parents.set(600, 1);
      if (newStarts) { state.processes.push({pid: 601, startedAt: null}); state.parents.set(601, 600); }
      return 'started';
    },
  };
  const records = [], notices = [];
  const run = () => restartInfra({home, target: 'watch', stableMs: 0, waitMs: 0, deps: {...infraDeps(home, options),
    insideTarget: () => false, lock: () => () => {}, notify: message => notices.push(message), record: entry => records.push(entry)}});
  return {home, state, records, notices, run};
}

test('세션 소속 판정: pane 프로세스와 그 자손만 kadan-watch 세션의 것이다', () => {
  const parents = new Map([[500, 1], [501, 500], [502, 501], [72090, 1], [900, 72090]]);
  assert.deepEqual([...watchSessionPids({panePid: 500, parents})].sort((a, b) => a - b), [500, 501, 502]);
  assert.deepEqual([...watchSessionPids({panePid: null, parents})], [], 'pane PID를 모르면 아무것도 소속으로 보지 않는다');
  assert.deepEqual([...watchSessionPids({panePid: 777, parents})], [777]);
});

test('X2 restart watch: 같은 이름 프로세스가 kadan-watch 세션 밖에 있으면 운영 감시기로 보지 않고 새 감시기를 띄운다(신호 없이 경고만)', async () => {
  const w = world();
  const result = await w.run();
  assert.deepEqual([result.ok, result.result], [true, 'started'], result.message);
  // 세션을 한 번 끄고, 띄울 때는 세션 소속만 센 목록(빈 목록)과 세션 밖 PID를 넘긴다.
  assert.equal(w.state.stops, 1);
  assert.deepEqual(w.state.startCalls, [{running: [], outsidePids: [STRANGER]}]);
  // 낯선 프로세스는 그대로 있다(신호를 보내지 않는다). 결과 글과 기록에 경고가 남는다.
  assert.deepEqual(w.state.processes.map(item => item.pid).sort((a, b) => a - b), [601, STRANGER]);
  assert.match(result.message, new RegExp(`세션 밖 같은 이름 프로세스 PID ${STRANGER}`));
  assert.deepEqual(w.records.map(entry => [entry.result, entry.outsiders]), [['started', [STRANGER]]]);
});

test('X2 살아났는지 확인도 세션 소속만 센다: 낯선 프로세스만 남고 새 감시기가 안 떴으면 확인하지 못한 것이다', async () => {
  const w = world({newStarts: false});
  const result = await w.run();
  assert.deepEqual([result.ok, result.result], [false, 'unverified'], result.message);
  assert.deepEqual(w.state.processes.map(item => item.pid), [STRANGER]);
});

test('X3 같은 이름 프로세스가 kadan-watch 세션 소속이면(운영 감시기가 아직 안 꺼짐) 지금처럼 "이전 프로세스가 아직 남아 있음"이다', async () => {
  // 세션을 끄면 옛 감시기의 부모가 1로 바뀐다: 끄기 전에 찍어 둔 소속으로 가린다.
  for (const strangers of [[], [STRANGER]]) {
    const w = world({strangers, oldDies: false});
    const result = await w.run();
    assert.deepEqual([result.ok, result.result], [false, 'failed'], result.message);
    assert.match(result.message, /이전 프로세스가 아직 남아 있거나 시작하지 못함\(reused\)/);
    assert.deepEqual(w.state.startCalls.map(call => call.running), [[501]], '세션 소속인 옛 감시기만 센다');
    assert.equal(w.state.sessionAlive, false, '새 세션을 띄우지 않았다');
  }
});

test('X3 낯선 프로세스가 없으면 지금과 같다: 경고 없이 다시 띄움', async () => {
  const w = world({strangers: []});
  const result = await w.run();
  assert.deepEqual([result.ok, result.result], [true, 'started'], result.message);
  assert.doesNotMatch(result.message, /세션 밖/);
  assert.deepEqual(w.state.startCalls, [{running: [], outsidePids: []}]);
  assert.deepEqual(w.records.map(entry => [entry.result, Object.hasOwn(entry, 'outsiders')]), [['started', false]]);
});

// ── X1: 감시기 본체가 쓸 프로세스 이름. home(인자, 없으면 환경의 KADAN_HOME → KADAN_LITE_HOME)이 있어야 그 홈의 이름을 쓴다.
// 없으면: 시험 실행 중(tests/run.mjs의 KADAN_TEST_RUN=1)에는 운영 이름이 아닌 시험용 이름, 그 밖에는 이름을 바꾸기 전에 거절한다.
const OPS_NAME = 'kadan-watch';
const TEST = {KADAN_TEST_RUN: '1'};

test('X1 이름 정하기: home이 없으면 시험 표시 없는 실행은 거절하고, 시험 실행은 운영 이름이 아닌 시험용 이름을 쓴다', async () => {
  const {watchProcessName} = await import('../src/watch-system.mjs');
  const {watchRunName} = await import('../src/watch-run-name.mjs');
  const defaultHome = path.join(os.homedir(), '.kadan');
  assert.equal(watchProcessName(defaultHome), OPS_NAME);
  // home이 명시되면 지금과 같다: 기본 홈은 운영 이름, 다른 홈은 그 홈의 이름.
  assert.equal(watchRunName({home: defaultHome, env: {}}), OPS_NAME);
  // 운영 이름은 home 인자를 받은 호출만 쓴다. 환경만으로 기본 홈이 풀리는 것은 명시가 아니다 — 역할 세션의 셸에는
  // KADAN_HOME=운영 홈이 들어 있어, 거기서 home 없이 본체를 부른 탐침이 운영 이름을 쓰게 된다(2026-12-04 사고의 꼴).
  for (const env of [{KADAN_HOME: defaultHome}, {KADAN_LITE_HOME: defaultHome}, {KADAN_HOME: `${defaultHome}/`}]) {
    assert.throws(() => watchRunName({env}), /home을 명시/, JSON.stringify(env));
    assert.equal(watchRunName({env: {...env, ...TEST}, pid: 7}), 'kadan-watch:test-7', '시험 실행이면 시험용 이름');
    assert.equal(watchRunName({home: defaultHome, env}), OPS_NAME, 'home 인자를 받으면 운영 이름(운영 진입점)');
  }
  const other = newHome();
  assert.equal(watchRunName({home: other, env: {}}), watchProcessName(other));
  assert.equal(watchRunName({env: {KADAN_LITE_HOME: other}}), watchProcessName(other));
  assert.equal(watchRunName({env: {KADAN_HOME: other, KADAN_LITE_HOME: defaultHome}}), watchProcessName(other), 'KADAN_HOME이 앞선다(지금 순서)');
  // home 없음(인자 없음·null·빈 글) + 시험 표시 없음 → 거절. 오류가 home을 명시하라고 알린다.
  for (const input of [{env: {}}, {home: null, env: {}}, {home: '', env: {}}, {home: '', env: {KADAN_HOME: other}}, {home: null, env: {KADAN_TEST_RUN: '0'}}])
    assert.throws(() => watchRunName(input), /home을 명시/, JSON.stringify(input));
  // home 없음 + 시험 실행 → 시험용 이름. 운영 이름과 절대 같지 않고, 운영 이름으로 프로세스를 찾는 쪽에도 걸리지 않는다.
  for (const pid of [1, 87226, process.pid]) {
    const name = watchRunName({env: TEST, pid});
    assert.equal(name, `kadan-watch:test-${pid}`);
    assert.notEqual(name, OPS_NAME);
  }
  assert.match(watchRunName({home: null, env: TEST}), /^kadan-watch:test-\d+$/);
  const {readWatchProcesses} = await import('../src/watch-overview.mjs');
  const ps = () => ({status: 0, stdout: ` 4242 Mon Sep  7 00:00:00 2026 ${watchRunName({env: TEST, pid: 4242})}\n`});
  assert.deepEqual(readWatchProcesses(ps, OPS_NAME), [], '시험용 이름의 프로세스는 운영 감시기로 세지 않는다');
});

test('X1 감시기 본체: home 없이 불리면(시험 표시 없는 실행) 프로세스 이름을 바꾸기 전에 거절한다', async () => {
  // 본체를 부르기 전에 소스에서 먼저 본다: 이름을 정하는 줄(못 정하면 던진다)이 이름을 바꾸는 줄보다 앞에 있어야 한다.
  // 이 확인이 통과한 뒤에만 본체를 부른다(통과하지 못하면 아래 호출이 시험 프로세스 이름을 운영 이름으로 바꿀 수 있다).
  const source = fs.readFileSync(new URL('../src/watch-runner.mjs', import.meta.url), 'utf8');
  assert.match(source, /const watchName = watchRunName\(\{ ?home, env ?\}\);\n\s*assertSingleWatch\(spawn, watchName, /);
  assert.equal(/watchProcessName\(process\.env/.test(source), false, '환경에서 바로 이름을 만드는 옛 줄이 없다');
  // 본체를 부르기 전에 이름 정하기가 먼저 거절하는지 본다(통과하지 못하면 아래 호출이 시험 프로세스 이름을 운영 이름으로 바꾼다).
  const {watchRunName} = await import('../src/watch-run-name.mjs');
  const opsHome = path.join(os.homedir(), '.kadan');
  assert.throws(() => watchRunName({env: {KADAN_HOME: opsHome}}), /home을 명시/);
  const {runWatch} = await import('../src/watch-runner.mjs');
  const title = process.title;
  const aborted = AbortSignal.abort();
  const calls = [];
  const base = {signal: aborted, floor: {list: () => [], read: () => ''}, readEntries: () => [], sendAlert: () => {}, intervalMs: 1000, stallN: 1,
    routes: new Map(), superRole: 'top', print: () => {}, spawn: (...args) => { calls.push(args[0]); return {status: 0, stdout: ''}; }};
  try {
    for (const extra of [{home: null, env: {}}, {home: '', env: {}}, {home: '', env: {KADAN_HOME: newHome()}}, {env: {KADAN_HOME: opsHome}}]) {
      await assert.rejects(runWatch({...base, ...extra}), /home을 명시/);
      assert.equal(process.title, title, '프로세스 이름은 그대로다');
    }
    assert.deepEqual(calls, [], '프로세스 목록도 보지 않았다');
  } finally { process.title = title; }
});

test('X1 운영 진입점은 home을 명시한다: kadan watch가 본체에 지금 홈을 넘긴다', () => {
  const source = fs.readFileSync(new URL('../src/commands/watch.mjs', import.meta.url), 'utf8');
  assert.match(source, /return runWatch\(\{\n\s*home: ?ledgerHome\(\),/);
});

// ── X2의 나머지: 새로 뜬 감시기는 재시작이 넘긴 "세션 밖" PID만 중복 확인에서 건너뛴다. kadan up과 손으로 친 kadan watch는
// 넘기는 것이 없어(빈 목록) 지금처럼 같은 이름의 프로세스가 있으면 거절한다.
test('X2 중복 확인은 재시작이 넘긴 세션 밖 PID만 건너뛴다: 넘긴 것이 없으면 지금처럼 거절', async () => {
  const {assertSingleWatch, watchProcessName} = await import('../src/watch-system.mjs');
  const {outsidePidsFrom} = await import('../src/watch-run-name.mjs');
  // 환경에서 읽는 목록: 없으면 빈 목록, 양의 정수만.
  assert.deepEqual(outsidePidsFrom({}), []);
  assert.deepEqual(outsidePidsFrom({KADAN_WATCH_OUTSIDE_PIDS: ''}), []);
  assert.deepEqual(outsidePidsFrom({KADAN_WATCH_OUTSIDE_PIDS: '72090'}), [72090]);
  assert.deepEqual(outsidePidsFrom({KADAN_WATCH_OUTSIDE_PIDS: '72090, 81,abc,-3,0,4.5'}), [72090, 81]);
  // 중복 확인(이 시험은 다른 홈의 이름을 쓴다 — 시험 프로세스 이름을 운영 이름으로 바꾸지 않는다).
  const name = watchProcessName(newHome());
  const ps = text => () => ({status: 0, stdout: text});
  const title = process.title;
  try {
    assert.throws(() => assertSingleWatch(ps(`72090 ${name}`), name), /watch가 이미 실행 중이다 \(PID 72090\)/);
    assert.throws(() => assertSingleWatch(ps(`72090 ${name}`), name, {ignorePids: []}), /PID 72090/);
    assert.doesNotThrow(() => assertSingleWatch(ps(`72090 ${name}`), name, {ignorePids: [72090]}));
    // 넘긴 PID가 아닌 같은 이름 프로세스는 여전히 중복이다.
    assert.throws(() => assertSingleWatch(ps(`72090 ${name}\n501 ${name}`), name, {ignorePids: [72090]}), /PID 501/);
    // 이름 없이 부르면 프로세스 이름을 바꾸기 전에 거절한다(기본 이름을 쓰지 않는다).
    process.title = title;
    assert.throws(() => assertSingleWatch(ps('')), /이름이 없다/);
    assert.equal(process.title, title);
  } finally { process.title = title; }
});

test('X2 감시기 세션을 띄울 때: 세션 밖 PID는 재시작이 넘길 때만 새 감시기의 환경에 실린다(kadan up은 넘기지 않는다)', async () => {
  const {watchSessionEnv} = await import('../src/commands/quickstart.mjs');
  const home = newHome();
  const plain = watchSessionEnv(home);
  assert.ok(plain.includes(`KADAN_HOME=${home}`));
  assert.equal(plain.some(arg => String(arg).startsWith('KADAN_WATCH_OUTSIDE_PIDS=')), false, '기본은 지금과 같다');
  assert.deepEqual(watchSessionEnv(home, {outsidePids: []}), plain);
  const passed = watchSessionEnv(home, {outsidePids: [72090, 81]});
  assert.deepEqual(passed.slice(0, plain.length), plain);
  assert.deepEqual(passed.slice(plain.length), ['-e', 'KADAN_WATCH_OUTSIDE_PIDS=72090,81']);
  // kadan up(되살리기 포함)이 감시기를 띄우는 줄은 넘기는 것이 없다.
  const source = fs.readFileSync(new URL('../src/commands/quickstart.mjs', import.meta.url), 'utf8');
  assert.match(source, /startWatch: \(\) => startWatchSession\(home\),/);
});

test('X2 본체 연결: 새 감시기는 환경으로 받은 세션 밖 PID만 중복 확인에서 건너뛴다(없으면 지금처럼 "이미 실행 중")', async () => {
  const {runWatch} = await import('../src/watch-runner.mjs');
  const {watchProcessName} = await import('../src/watch-system.mjs');
  // 다른 홈의 이름을 쓴다(시험 프로세스 이름이 운영 이름이 되지 않는다). 가짜 프로세스 목록에 같은 이름의 PID 72090이 있다.
  const home = newHome(), name = watchProcessName(home);
  assert.notEqual(name, OPS_NAME);
  const title = process.title;
  const spawn = command => ({status: 0, stdout: command === 'ps' ? `${STRANGER} ${name}\n` : ''});
  const base = {home, signal: AbortSignal.abort(), floor: {list: () => [], read: () => ''}, readEntries: () => [], sendAlert: () => {}, intervalMs: 1000,
    stallN: 1, routes: new Map(), superRole: 'top', print: () => {}, spawn};
  try {
    // kadan up·손으로 친 kadan watch: 넘겨받은 PID가 없다 → 같은 이름이 있으면 거절.
    await assert.rejects(runWatch({...base, env: {}}), /watch가 이미 실행 중이다 \(PID 72090\)/);
    // 재시작이 넘긴 다른 PID: 여전히 거절.
    await assert.rejects(runWatch({...base, env: {KADAN_WATCH_OUTSIDE_PIDS: '81'}}), /PID 72090/);
    // 재시작이 그 PID를 넘겼다 → 중복으로 보지 않는다(끊긴 신호라 한 바퀴도 돌지 않고 끝난다).
    let passed = true;
    try { await runWatch({...base, env: {KADAN_WATCH_OUTSIDE_PIDS: String(STRANGER)}}); }
    catch (error) { passed = !/이미 실행 중/.test(String(error?.message)); }
    assert.equal(passed, true, '넘겨받은 세션 밖 PID는 중복 확인에 걸리지 않는다');
  } finally { process.title = title; }
});

test('X2 세션 밖 PID는 감시기 세션의 환경으로 새 감시기까지 간다: 기반 세션 명령을 감싸는 환경 정리가 그 값을 지우지 않는다', async () => {
  const {wrapInfraEnv} = await import('../src/floor-tmux.mjs');
  const {spawnSync} = await import('node:child_process');
  const out = path.join(newHome(), 'seen.txt');
  // tmux가 세션 환경(-e)으로 넣는 값을 자식 셸의 환경으로 흉내 낸다. 감싼 명령이 그 값을 그대로 본다.
  const result = spawnSync('sh', ['-c', wrapInfraEnv(`printf '%s|%s' "$KADAN_WATCH_OUTSIDE_PIDS" "$KADAN_ROLE" > '${out}'`)],
    {encoding: 'utf8', env: {PATH: process.env.PATH, KADAN_WATCH_OUTSIDE_PIDS: '72090,81', KADAN_ROLE: 'x-부른역할'}});
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(out, 'utf8'), '72090,81|', '세션 밖 PID는 남고, 부른 역할 값은 지워진다');
});
