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
// AA1: 같은 이름 프로세스가 남아 실패할 때의 글 — 남은 PID와 무엇을 하면 풀리는지를 싣는다.
const reusedWith = (...pids) => new RegExp(`감시기 재시작 실패: 이전 감시기 프로세스가 아직 남아 있음: PID ${pids.join(', ')} — 운영 감시기인지 확인 뒤 끄고 다시 kadan restart watch$`);
// BB1·BB2: 실패 알림의 꼬리. 같은 이름 프로세스가 남은 실패에는 "자동으로 살아난다"를 붙이지 않는다(자동 되살리기도 이름을 보고 띄우지 않는다).
const AUTO_TAIL = '다음 자동 되살리기 주기(약 1분)가 살립니다. 안 살아나면 kadan up.';
const LEFT_TAIL = '남아 있는 동안은 자동 되살리기도 kadan up도 감시기를 띄우지 않습니다.';

// 가짜 세계: kadan-watch 세션(pane PID 500) 안에서 운영 감시기(PID 501)가 돌고, 세션 밖에 같은 이름의 낯선 프로세스가 있을 수 있다.
// oldDies: 세션을 끄면 옛 감시기가 바로 사라지는가. newStarts: 새 세션을 띄우면 그 안에서 새 감시기(PID 601)가 뜨는가.
// sessionAlive: 처음에 세션이 있는가. override(state): 넣어 줄 가짜의 일부를 바꾼다(조회 실패를 흉내 낼 때).
function world({strangers = [STRANGER], oldDies = true, newStarts = true, sessionAlive = true, override = () => ({})} = {}) {
  const home = newHome();
  const state = {sessionAlive, panePid: 500, stops: 0, startCalls: [],
    processes: [{pid: 501, startedAt: null}, ...strangers.map(pid => ({pid, startedAt: null}))],
    parents: new Map([[500, 1], [501, 500], ...strangers.map(pid => [pid, 1])])};
  const startWatch = ({running, outsidePids} = {}) => {
    const seen = (running ? running() : state.processes).map(item => item.pid);
    state.startCalls.push({running: seen, outsidePids: outsidePids ?? null});
    if (seen.length) return 'reused';
    if (state.sessionAlive) return 'blocked';
    state.sessionAlive = true; state.panePid = 600; state.parents.set(600, 1);
    if (newStarts) { state.processes.push({pid: 601, startedAt: null}); state.parents.set(601, 600); }
    return 'started';
  };
  state.realStart = startWatch;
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
    startWatch,
  };
  Object.assign(options, override(state));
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
    assert.match(result.message, reusedWith(501));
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
// Y2(PR #536 1라운드 수정): 그 목록은 이번 재시작이 새 감시기 명령에 직접 붙이는 내부 인자(--outside-pids)로만 받는다. 셸·세션
// 환경은 상속되므로 환경 변수(KADAN_WATCH_OUTSIDE_PIDS)로는 받지 않고, 남아 있으면 지운다.
test('X2·Y2 중복 확인은 재시작이 직접 넘긴 세션 밖 PID만 건너뛴다: 넘긴 것이 없으면 지금처럼 거절', async () => {
  const {assertSingleWatch, watchProcessName} = await import('../src/watch-system.mjs');
  const {parseOutsidePids, takeOutsidePids} = await import('../src/watch-run-name.mjs');
  // 내부 인자의 값 읽기: 쉼표로 이은 양의 정수만. 값이 없거나 글이 아니면 빈 목록.
  for (const value of [undefined, null, '', true, ['72090']]) assert.deepEqual(parseOutsidePids(value), [], JSON.stringify(value));
  assert.deepEqual(parseOutsidePids('72090'), [72090]);
  assert.deepEqual(parseOutsidePids('72090, 81,abc,-3,0,4.5'), [72090, 81]);
  // kadan watch가 받은 옵션에서 그 내부 인자를 꺼내고 지운다(남은 옵션이 없어야 기본 감시 프로필이 지금처럼 자동 적용된다).
  const flags = {'outside-pids': '72090,81'};
  assert.deepEqual(takeOutsidePids(flags), [72090, 81]);
  assert.deepEqual(flags, {});
  const plain = {interval: '30'};
  assert.deepEqual(takeOutsidePids(plain), []);
  assert.deepEqual(plain, {interval: '30'});
  const watchSource = fs.readFileSync(new URL('../src/commands/watch.mjs', import.meta.url), 'utf8');
  assert.ok(watchSource.indexOf('takeOutsidePids(flags)') > 0 && watchSource.indexOf('takeOutsidePids(flags)') < watchSource.indexOf('Object.keys(flags).length === 0'),
    '내부 인자를 먼저 꺼낸 뒤에 "옵션이 하나도 없으면 기본 프로필"을 판단한다');
  // 왕복: 재시작이 새 감시기 명령에 붙인 글자를 kadan의 실제 옵션 해석이 읽고, kadan watch가 그 목록을 본체에 넘긴다.
  // (이 고리가 끊기면 새 감시기가 자기 중복 확인에서 끝나, 가짜로는 통과하는 X2가 실제 재시작에서 깨진다.)
  const {parseFlags} = await import('../src/cli-basics.mjs');
  const {watchSessionCommand} = await import('../src/commands/quickstart.mjs');
  const tail = watchSessionCommand({outsidePids: [72090, 81]}).match(/' watch (--outside-pids \S+)$/);
  assert.ok(tail, '명령 끝에 내부 인자가 붙는다');
  const parsed = parseFlags(tail[1].split(' '));
  assert.deepEqual(parsed.rest, []);
  assert.deepEqual(takeOutsidePids(parsed.flags), [72090, 81]);
  assert.deepEqual(parsed.flags, {});
  assert.match(watchSource, /return runWatch\(\{\n\s*home: ledgerHome\(\),\n\s*outsidePids,/);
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

test('X2·Y2 감시기 세션을 띄울 때: 세션 밖 PID는 재시작이 넘길 때만 새 감시기 명령의 내부 인자로 붙는다(환경에는 싣지 않고, kadan up은 넘기지 않는다)', async () => {
  const {watchSessionCommand, watchSessionEnv} = await import('../src/commands/quickstart.mjs');
  // 명령: 기본(kadan up)은 지금과 같은 글자, 재시작이 넘기면 내부 인자가 붙는다.
  const plain = watchSessionCommand();
  assert.match(plain, /^'[^']+' '[^']+cli\.mjs' watch$/);
  assert.equal(watchSessionCommand({outsidePids: []}), plain);
  assert.equal(watchSessionCommand({outsidePids: [72090, 81]}), `${plain} --outside-pids 72090,81`);
  // 환경: 어느 경우에도 세션 밖 PID를 싣지 않는다(환경은 상속된다).
  const home = newHome();
  const env = watchSessionEnv(home);
  assert.ok(env.includes(`KADAN_HOME=${home}`));
  assert.equal(env.some(arg => String(arg).includes('OUTSIDE_PIDS')), false);
  assert.deepEqual(watchSessionEnv(home, {outsidePids: [72090]}), env, '넘겨도 환경에는 싣지 않는다');
  // kadan up(되살리기 포함)이 감시기를 띄우는 줄은 넘기는 것이 없다.
  const source = fs.readFileSync(new URL('../src/commands/quickstart.mjs', import.meta.url), 'utf8');
  assert.match(source, /startWatch: \(\) => startWatchSession\(home\),/);
});

test('X2·Y2 본체 연결: 새 감시기는 인자로 받은 세션 밖 PID만 중복 확인에서 건너뛴다. 환경에 상속된 값으로는 아무 PID도 건너뛰지 않고, 그 값은 지운다', async () => {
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
    // 검수자 재현: 셸·세션 환경에 그 값이 상속돼 있어도(재시작이 넘긴 것이 아니다) 아무 PID도 건너뛰지 않는다. 남은 값은 지운다.
    const inherited = {KADAN_WATCH_OUTSIDE_PIDS: String(STRANGER)};
    await assert.rejects(runWatch({...base, env: inherited}), /watch가 이미 실행 중이다 \(PID 72090\)/);
    assert.equal(Object.hasOwn(inherited, 'KADAN_WATCH_OUTSIDE_PIDS'), false, '감시기 시작 때 남아 있던 값을 지운다');
    // 재시작이 넘긴 다른 PID: 여전히 거절.
    await assert.rejects(runWatch({...base, env: {}, outsidePids: [81]}), /PID 72090/);
    // 재시작이 그 PID를 넘겼다 → 중복으로 보지 않는다(끊긴 신호라 한 바퀴도 돌지 않고 끝난다).
    let passed = true;
    try { await runWatch({...base, env: {}, outsidePids: [STRANGER]}); }
    catch (error) { passed = !/이미 실행 중/.test(String(error?.message)); }
    assert.equal(passed, true, '넘겨받은 세션 밖 PID는 중복 확인에 걸리지 않는다');
  } finally { process.title = title; }
});

test('Y2 기반 세션 명령을 감싸는 환경 정리가 상속된 세션 밖 PID 값을 지운다(새 감시기의 환경에 닿지 않는다)', async () => {
  const {wrapInfraEnv} = await import('../src/floor-tmux.mjs');
  const {spawnSync} = await import('node:child_process');
  const out = path.join(newHome(), 'seen.txt');
  // 셸·tmux 세션 환경에 남아 있던 값을 자식 셸의 환경으로 흉내 낸다. 감싼 명령에서는 그 값이 보이지 않는다.
  const result = spawnSync('sh', ['-c', wrapInfraEnv(`printf '%s|%s' "$KADAN_WATCH_OUTSIDE_PIDS" "$KADAN_ROLE" > '${out}'`)],
    {encoding: 'utf8', env: {PATH: process.env.PATH, KADAN_WATCH_OUTSIDE_PIDS: '72090,81', KADAN_ROLE: 'x-부른역할'}});
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(out, 'utf8'), '|', '상속된 세션 밖 PID 값도, 부른 역할 값도 지워진다');
});

// ── Y1(PR #536 1라운드 수정): 세션은 있는데 소속을 확인하지 못하면(pane PID 조회 실패·부모 표 조회 실패) "모름"이다. 모르는
// 프로세스를 "세션 밖"으로 확정하지 않는다 — 남아 있는 기존 감시기를 새 감시기의 중복 확인에서 빼면 감시기가 둘이 된다.
test('Y1 pane PID 조회가 실패하면 소속은 모름이다: 같은 이름 프로세스를 세션 밖으로 분류하지 않고, 지금처럼 "이전 프로세스가 아직 남아 있음"으로 실패한다', async () => {
  const failures = [
    ['pane PID가 null', w => ({pid: () => null})],
    ['pane PID가 빈 글', w => ({pid: () => ''})],
    ['pane PID가 숫자가 아님', w => ({pid: () => 'not-a-pid'})],
    ['pane PID 조회가 던짐', w => ({pid: () => { throw new Error('tmux 조회 실패'); }})],
    ['부모 표 조회가 던짐', w => ({parentMap: () => { throw new Error('프로세스 목록 조회 실패'); }})],
  ];
  for (const [name, broken] of failures) for (const strangers of [[], [STRANGER]]) {
    // 검수자 재현: 기존 감시기(501)가 정지 뒤에도 잠시 살아 있다.
    const w = world({strangers, oldDies: false, override: broken});
    const result = await w.run();
    const label = `${name} / 낯선 프로세스 ${strangers.length}개`;
    assert.deepEqual([result.ok, result.result], [false, 'failed'], `${label}: ${result.message}`);
    assert.match(result.message, reusedWith(501, ...strangers), label);
    // 소속을 모르므로 같은 이름 프로세스를 모두 "이미 도는 감시기"로 세고, 제외 목록은 비운다.
    assert.deepEqual(w.state.startCalls, [{running: [501, ...strangers], outsidePids: []}], label);
    assert.equal(w.state.sessionAlive, false, `${label}: 새 감시기를 띄우지 않았다`);
    assert.equal(w.state.processes.some(item => item.pid === 601), false, label);
  }
});

test('Y1 대조: pane PID를 확실히 얻었거나 세션이 확실히 없을 때만 "세션 밖"으로 가른다', async () => {
  // pane PID를 얻은 경우: 기존 감시기가 남아 있으면 지금처럼 reused(X3), 낯선 프로세스만 세션 밖이다.
  const known = world({oldDies: false});
  const knownResult = await known.run();
  assert.equal(knownResult.result, 'failed');
  assert.deepEqual(known.state.startCalls, [{running: [501], outsidePids: [STRANGER]}]);
  // 세션이 처음부터 없는 경우(끌 것이 없다): 같은 이름 프로세스는 모두 세션 밖이다 — pane PID를 조회할 일도 없다.
  const absent = world({sessionAlive: false, override: state => ({pid: () => {
    assert.equal(state.sessionAlive, true, '세션이 없으면 pane PID를 조회하지 않는다');
    return state.panePid;
  }})});
  const absentResult = await absent.run();
  assert.deepEqual([absentResult.ok, absentResult.result], [true, 'started'], absentResult.message);
  assert.equal(absent.state.stops, 0);
  assert.deepEqual(absent.state.startCalls, [{running: [], outsidePids: [501, STRANGER]}]);
});

test('Y1 살아났는지 확인에서도 소속을 모르면 살아났다고 하지 않는다', async () => {
  // 새 세션을 띄운 뒤 pane PID 조회가 실패한다(끄기 전에는 됐다): 새 감시기가 떴어도 소속을 확인하지 못했으므로 확인 실패다.
  let started = false;
  const w = world({strangers: [], override: state => ({pid: () => started ? null : state.panePid,
    startWatch: options => { const result = state.realStart(options); started = true; return result; }})});
  const result = await w.run();
  assert.deepEqual([result.ok, result.result], [false, 'unverified'], result.message);
});

// ── Z1(PR #536 2라운드 수정): 실패한 재시작 뒤의 두 번째 재시작이 감시기를 둘로 만들지 않는다. 1차가 세션을 끈 뒤 기존 감시기가
// 아직 살아 있으면, 2차 때는 세션이 "확실히 없음"이라 그 감시기가 세션 밖으로 보인다. 그래서 세션을 끄기 직전에 그 세션의 감시기
// PID(와 시작 시각)를 재시작 상태 기록(revive-state.json의 restartLeftover.watch)에 적어 두고, 다음 재시작이 아직 살아 있는 기록을
// 세션 소속(기존 운영 감시기)으로 센다. 죽었거나 시작 시각이 다르면(같은 PID의 다른 프로세스) 기록을 버린다.
const leftover = async home => {
  const {readReviveState} = await import('../src/revive.mjs');
  const state = readReviveState(home);
  assert.notEqual(state.corrupt, true, '상태 파일을 깨뜨리지 않는다');
  return state.restartLeftover?.watch ?? null;
};
const REUSED = reusedWith(501);
const killOld = w => { w.state.processes = w.state.processes.filter(item => item.pid !== 501); w.state.parents.delete(501); };

test('Z1 실패한 재시작 뒤의 2차 재시작: 남아 있는 기존 감시기를 세션 소속으로 세어 새로 띄우지 않는다(pane PID를 얻은 경우·모름인 경우 둘 다)', async () => {
  const cases = [
    ['pane PID를 얻음', () => ({})],
    // 처음 세션(pane 500)의 pane PID 조회만 실패한다(Y1의 "모름"). 새 세션(pane 600)은 조회된다.
    ['소속 모름', state => ({pid: () => state.panePid === 500 ? null : state.panePid})],
  ];
  for (const [label, override] of cases) {
    // 직전 결과의 재현 그대로: 세션을 꺼도 기존 감시기(501)가 계속 살아 있다.
    const w = world({strangers: [], oldDies: false, override});
    const first = await w.run();
    assert.deepEqual([first.ok, first.result], [false, 'failed'], `${label} 1차: ${first.message}`);
    assert.match(first.message, REUSED, label);
    assert.deepEqual(await leftover(w.home), [{pid: 501, startedAt: null}], `${label}: 끈 세션의 감시기 PID를 기록에 남긴다`);
    // 2차: 세션은 이미 없다. 기록된 501이 아직 살아 있으므로 1차와 같은 실패다.
    const second = await w.run();
    assert.deepEqual([second.ok, second.result], [false, 'failed'], `${label} 2차: ${second.message}`);
    assert.match(second.message, REUSED, label);
    assert.deepEqual(w.state.startCalls, [{running: [501], outsidePids: []}, {running: [501], outsidePids: []}], label);
    assert.equal(w.state.stops, 1, `${label}: 2차에는 끌 세션이 없다`);
    assert.equal(w.state.sessionAlive, false, `${label}: 새 감시기를 띄우지 않았다`);
    assert.deepEqual(w.state.processes.map(item => item.pid), [501], label);
    assert.deepEqual(await leftover(w.home), [{pid: 501, startedAt: null}], label);
    // 3차: 그 PID가 죽었다 → 기록을 버리고 정상 진행. 성공한 재시작 뒤에는 기록이 없다.
    killOld(w);
    const third = await w.run();
    assert.deepEqual([third.ok, third.result], [true, 'started'], `${label} 3차: ${third.message}`);
    assert.doesNotMatch(third.message, /경고/, label);
    assert.deepEqual(w.state.startCalls.at(-1), {running: [], outsidePids: []}, label);
    assert.deepEqual(w.state.processes.map(item => item.pid), [601], label);
    assert.equal(await leftover(w.home), null, `${label}: 성공한 재시작 뒤에는 기록이 없다`);
  }
});

test('Z1 세션 밖 낯선 프로세스는 기록에 남기지 않는다: 재시도에서도 X2대로 세션 밖이고, 기존 감시기가 죽으면 새로 띄운다', async () => {
  const w = world({oldDies: false});
  const first = await w.run();
  assert.match(first.message, REUSED);
  assert.deepEqual(await leftover(w.home), [{pid: 501, startedAt: null}], '낯선 프로세스(72090)는 기록하지 않는다');
  const second = await w.run();
  assert.deepEqual([second.ok, second.result], [false, 'failed'], second.message);
  assert.deepEqual(w.state.startCalls, [{running: [501], outsidePids: [STRANGER]}, {running: [501], outsidePids: [STRANGER]}]);
  killOld(w);
  const third = await w.run();
  assert.deepEqual([third.ok, third.result], [true, 'started'], third.message);
  assert.match(third.message, /세션 밖 같은 이름 프로세스 PID 72090/);
  assert.deepEqual(w.state.startCalls.at(-1), {running: [], outsidePids: [STRANGER]});
  assert.deepEqual(w.state.processes.map(item => item.pid).sort(), [601, STRANGER]);
  assert.equal(await leftover(w.home), null);
});

test('Z1 같은 PID라도 시작 시각이 다르면 다른 프로세스다: 기록을 버리고 정상 진행한다(한쪽 시작 시각을 모르면 같은 프로세스로 본다)', async () => {
  const w = world({strangers: [], oldDies: false});
  const BORN = '2026-12-04T01:00:00.000Z', OTHER = '2026-12-04T02:30:00.000Z';
  const setStart = value => { w.state.processes.find(item => item.pid === 501).startedAt = value; };
  setStart(BORN);
  const first = await w.run();
  assert.match(first.message, REUSED);
  assert.deepEqual(await leftover(w.home), [{pid: 501, startedAt: BORN}]);
  // 지금 목록에서 시작 시각을 읽지 못했다: 모르는 것은 같은 프로세스로 본다(새로 띄우지 않는다).
  setStart(null);
  const unknownStart = await w.run();
  assert.deepEqual([unknownStart.ok, unknownStart.result], [false, 'failed'], unknownStart.message);
  assert.deepEqual(w.state.startCalls.at(-1), {running: [501], outsidePids: []});
  // 같은 PID·같은 이름인데 시작 시각이 다르다: 기존 감시기는 죽었고 다른 프로세스가 그 PID를 받았다 → 기록을 버리고 X2대로(세션 밖).
  setStart(OTHER);
  const reused = await w.run();
  assert.deepEqual([reused.ok, reused.result], [true, 'started'], reused.message);
  assert.deepEqual(w.state.startCalls.at(-1), {running: [], outsidePids: [501]});
  assert.match(reused.message, /세션 밖 같은 이름 프로세스 PID 501/);
  assert.equal(await leftover(w.home), null);
});

test('Z1 기록은 세션을 끄기 직전에 남긴다: 띄우기가 던져 끝난 재시작 뒤에도 2차가 기존 감시기를 세고, 상태 파일의 다른 값은 그대로다', async () => {
  const {readReviveState, writeReviveState} = await import('../src/revive.mjs');
  let boom = true;
  const w = world({strangers: [], oldDies: false, override: state => ({startWatch: options => {
    if (boom) { boom = false; throw new Error('프로세스 목록 조회 실패'); }
    return state.realStart(options);
  }})});
  const stopped = {state: 'stopped', at: '2026-12-04T00:00:00.000Z', by: '사람'};
  writeReviveState(w.home, {...readReviveState(w.home), targets: {디코: stopped}});
  const first = await w.run();
  assert.deepEqual([first.ok, first.result], [false, 'failed'], first.message);
  assert.match(first.message, /시작 실패: 프로세스 목록 조회 실패/);
  assert.deepEqual(await leftover(w.home), [{pid: 501, startedAt: null}], '실패 꼴과 무관하게 끄기 전에 적어 둔다');
  assert.deepEqual(readReviveState(w.home).targets, {디코: stopped}, '다른 값은 건드리지 않는다');
  const second = await w.run();
  assert.deepEqual([second.ok, second.result], [false, 'failed'], second.message);
  assert.match(second.message, REUSED);
  assert.deepEqual(w.state.startCalls, [{running: [501], outsidePids: []}]);
  assert.deepEqual(w.state.processes.map(item => item.pid), [501]);
  assert.deepEqual(readReviveState(w.home).targets, {디코: stopped});
});

test('Z1 기록을 남기지 못하면 세션을 끄지 않는다. 기록 칸이 이상한 모양이면 그 칸만 무시한다', async () => {
  const {readReviveState, writeReviveState} = await import('../src/revive.mjs');
  // 쓰기 실패: 끄지 못함으로 끝나고 세션은 그대로다(끈 뒤에 기록이 없는 상태를 만들지 않는다).
  const blocked = world({strangers: [], override: () => ({writeState: () => { throw new Error('디스크 가득'); }})});
  const refused = await blocked.run();
  assert.deepEqual([refused.ok, refused.result], [false, 'failed'], refused.message);
  assert.match(refused.message, /끄지 못함: .*디스크 가득/);
  assert.equal(blocked.state.stops, 0);
  assert.equal(blocked.state.sessionAlive, true);
  assert.deepEqual(blocked.state.startCalls, []);
  // 이상한 모양: 글, 배열이 아닌 값, 틀린 항목 — 파일 전체를 손상으로 보지 않고 그 칸만 무시한다.
  for (const bad of ['garbage', {watch: 'x'}, {watch: [null, 'x', {pid: 'abc'}, {pid: -3}]}]) {
    const w = world({strangers: []});
    writeReviveState(w.home, {...readReviveState(w.home), restartLeftover: bad});
    const result = await w.run();
    assert.deepEqual([result.ok, result.result], [true, 'started'], `${JSON.stringify(bad)}: ${result.message}`);
    assert.equal(await leftover(w.home), null, JSON.stringify(bad));
    assert.equal(readReviveState(w.home).restartLeftover, undefined, JSON.stringify(bad));
  }
});

// ── AA1(PR #536 작은 수정): 같은 이름 프로세스가 남아 재시작이 실패하면, 실패 글에 남은 PID를 싣는다. 막힘을 자동으로 풀지는 않고
// (감시기가 둘 뜨는 길을 다시 열지 않는다) 사람이 무엇을 확인·끄면 풀리는지 보이게 한다. 사람이 보는 출력·알림·원장 기록 모두.
test('AA1 같은 이름 프로세스가 남아 실패하면 실패 글·알림·원장 기록에 남은 PID가 실린다(세션 소속·기록된 PID·소속 모름), 새로 띄우지 않는 판단은 그대로', async () => {
  const paneFails = state => ({pid: () => state.panePid === 500 ? null : state.panePid});
  const check = (w, result, pids, label) => {
    const text = `PID ${pids.join(', ')} — 운영 감시기인지 확인 뒤 끄고 다시`;
    assert.deepEqual([result.ok, result.result], [false, 'failed'], `${label}: ${result.message}`);
    assert.match(result.message, reusedWith(...pids), label);
    assert.ok(w.notices.at(-1).includes(text), `${label} 알림: ${w.notices.at(-1)}`);
    // BB1: 이 경우의 알림은 "자동 되살리기가 살립니다"로 끝나지 않는다.
    assert.equal(w.notices.at(-1), `감시기 재시작이 실패했습니다(이전 감시기 프로세스가 아직 남아 있음: ${text} kadan restart watch). ${LEFT_TAIL}`, label);
    assert.equal(w.notices.at(-1).includes('살립니다'), false, label);
    assert.ok(w.records.at(-1).message.includes(text), `${label} 원장 기록: ${w.records.at(-1).message}`);
    assert.equal(w.records.at(-1).result, 'failed', label);
    assert.equal(w.state.processes.some(item => item.pid === 601), false, `${label}: 새 감시기를 띄우지 않았다`);
  };
  // 세션 소속: 끈 세션의 감시기가 아직 살아 있다. 세션 밖 낯선 프로세스(72090)는 남은 것으로 세지 않는다.
  const owned = world({oldDies: false});
  check(owned, await owned.run(), [501], '세션 소속');
  // 기록된 PID: 2차 재시작(세션은 이미 없다).
  check(owned, await owned.run(), [501], '기록된 PID');
  // 소속 모름: 같은 이름 전부가 남은 것이다(낯선 프로세스 포함) — 기존 감시기가 죽은 뒤에는 낯선 프로세스만 실린다.
  const unknown = world({oldDies: false, override: paneFails});
  check(unknown, await unknown.run(), [501, STRANGER], '소속 모름');
  killOld(unknown);
  check(unknown, await unknown.run(), [STRANGER], '소속 모름 뒤 낯선 프로세스만 남음');
  // 그 PID를 끄면 풀린다.
  unknown.state.processes = unknown.state.processes.filter(item => item.pid !== STRANGER);
  const cleared = await unknown.run();
  assert.deepEqual([cleared.ok, cleared.result], [true, 'started'], cleared.message);
  // 원장 기록의 글은 200자에서 잘린다: PID가 그 안에 들어간다.
  assert.ok(owned.records.at(-1).message.length <= 200);
});

// ── BB2(PR #536 작은 수정): 남은 같은 이름 프로세스가 없는 재시작 실패의 글과 알림 꼬리는 지금 그대로다.
test('BB2 남은 프로세스가 없는 재시작 실패는 꼬리 포함 지금 글 그대로다(시작 실패·확인 시간 초과·이유를 모르는 reused·blocked)', async () => {
  // 띄우기가 던짐.
  const thrown = world({strangers: [], override: () => ({startWatch: () => { throw new Error('tmux new-session 실패'); }})});
  const thrownResult = await thrown.run();
  assert.equal(thrownResult.message, '감시기 재시작 실패: 시작 실패: tmux new-session 실패');
  assert.equal(thrown.notices.at(-1), `감시기 재시작이 실패했습니다(시작 실패: tmux new-session 실패). ${AUTO_TAIL}`);
  // 새 세션은 떴는데 감시기가 안 떴다(확인 시간 초과).
  const silent = world({strangers: [], newStarts: false});
  const silentResult = await silent.run();
  assert.equal(silentResult.result, 'unverified');
  assert.equal(silent.notices.at(-1), `감시기 재시작이 살아났는지 확인하지 못했습니다(0초 안에 살아난 것을 보지 못함). ${AUTO_TAIL}`);
  // 세션이 남아 있어 띄우지 못함(blocked): 같은 이름 프로세스는 없다.
  const blocked = world({strangers: [], override: () => ({stopSession: () => {}, watchProcesses: () => []})});
  const blockedResult = await blocked.run();
  assert.equal(blockedResult.message, '감시기 재시작 실패: 이전 프로세스가 아직 남아 있거나 시작하지 못함(blocked)');
  assert.equal(blocked.notices.at(-1), `감시기 재시작이 실패했습니다(이전 프로세스가 아직 남아 있거나 시작하지 못함(blocked)). ${AUTO_TAIL}`);
  // 남은 PID를 알려 주지 않는 묶음(대시보드·옛 묶음)의 reused: 지금 글 그대로.
  const notices = [];
  const plain = await restartInfra({home: newHome(), target: 'watch', stableMs: 0, waitMs: 0, deps: {stop: () => {}, start: () => 'reused', verify: async () => null,
    insideTarget: () => false, lock: () => () => {}, notify: message => notices.push(message), record: () => {}}});
  assert.equal(plain.message, '감시기 재시작 실패: 이전 프로세스가 아직 남아 있거나 시작하지 못함(reused)');
  assert.equal(notices.at(-1), `감시기 재시작이 실패했습니다(이전 프로세스가 아직 남아 있거나 시작하지 못함(reused)). ${AUTO_TAIL}`);
});
