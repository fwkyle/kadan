// 감시기 기본 이름 보호(2026-12-04 사고: 시험 밖 탐침이 운영 감시기와 같은 프로세스 이름 'kadan-watch'로 남아, restart watch가
// 그것을 살아 있는 운영 감시기로 보고 새로 띄우지 않았다).
// - X1(CC3): 감시기 본체(runWatch)는 home 없이 불리면 프로세스 이름을 바꾸기 전에 거절한다. 탐침이 운영 이름을 차지하지 못한다.
// - CC1·CC2·CC4: restart watch는 같은 이름 프로세스가 하나라도 남아 있으면 새 감시기를 띄우지 않고, 남은 PID와 "확인 뒤 끄고 다시"를
//   알리며 실패한다. 세션 소속을 가리지 않는다 — 감시기 둘은 하나 비는 것보다 나쁘고, 가르는 장치가 둘 뜨는 길을 만들었다.
// 이 파일은 실제 tmux·실제 프로세스 목록·실제 신호를 쓰지 않는다: 세션 유무·프로세스 목록·끄기·띄우기는 모두 넣어 준 가짜다.
// 프로세스 이름도 바꾸지 않는다(본체를 부르는 단언은 "이름을 바꾸기 전에 거절"을 소스에서 먼저 확인한 뒤에만 돈다).
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {restartInfra} from '../src/infra-restart.mjs';
import {infraDeps} from '../src/commands/infra-restart.mjs';
import {ensureWatch} from '../src/quickstart.mjs';

const newHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-watch-guard-'));
const STRANGER = 72090;
// 같은 이름 프로세스가 남아 실패할 때의 글과 알림 꼬리. 그 밖의 실패는 지금 글·지금 꼬리 그대로다.
const leftText = (...pids) => `이전 감시기 프로세스가 아직 남아 있음: PID ${pids.join(', ')} — 운영 감시기인지 확인 뒤 끄고 다시 kadan restart watch`;
const AUTO_TAIL = '다음 자동 되살리기 주기(약 1분)가 살립니다. 안 살아나면 kadan up.';
const LEFT_TAIL = '남아 있는 동안은 자동 되살리기도 kadan up도 감시기를 띄우지 않습니다.';

// 가짜 세계: kadan-watch 세션 안에서 운영 감시기(PID 501)가 돌고, 세션 밖에 같은 이름의 낯선 프로세스가 있을 수 있다.
// 프로세스 목록은 "같은 이름으로 보이는 것 전부"다 — 재시작은 세션 소속을 가리지 않는다.
// oldDies: 세션을 끄면 옛 감시기가 바로 사라지는가. newStarts: 새 세션을 띄우면 그 안에서 새 감시기(PID 601)가 뜨는가.
// 띄우기는 실제 판단 함수(ensureWatch)를 그대로 쓴다: 같은 이름이 하나라도 보이면 'reused'(띄우지 않음).
// signals: 프로세스에 보낸 신호 기록 — 이 묶음에는 신호를 보내는 길이 없어 늘 비어 있어야 한다.
function world({strangers = [], oldDies = true, newStarts = true, sessionAlive = true, override = () => ({})} = {}) {
  const home = newHome();
  const state = {sessionAlive, stops: 0, creates: 0, signals: [],
    processes: [{pid: 501, startedAt: null}, ...strangers.map(pid => ({pid, startedAt: null}))]};
  const options = {
    alive: () => state.sessionAlive, pid: () => 500,
    watchProcesses: () => state.processes.map(item => ({...item})),
    stopSession: () => {
      state.stops++;
      state.sessionAlive = false;
      if (oldDies) state.processes = state.processes.filter(item => item.pid !== 501);
    },
    startWatch: () => ensureWatch({
      profileExists: () => true,
      running: () => options.watchProcesses(),
      alive: () => state.sessionAlive,
      create: () => {
        state.creates++;
        state.sessionAlive = true;
        if (newStarts) state.processes.push({pid: 601, startedAt: null});
      },
    }),
  };
  Object.assign(options, override(state, options));
  const records = [], notices = [];
  const run = () => restartInfra({home, target: 'watch', stableMs: 0, waitMs: 0, deps: {...infraDeps(home, options),
    insideTarget: () => false, lock: () => () => {}, notify: message => notices.push(message), record: entry => records.push(entry)}});
  return {home, state, records, notices, run};
}
// 남은 PID 때문에 실패했는가: 결과 글·알림·원장 기록에 PID 전부와 "확인 뒤 끄고 다시", 알림에 "살립니다" 없음, 새로 띄우지 않음, 신호 없음.
function assertLeftFailure(w, result, pids, label) {
  const text = leftText(...pids);
  assert.deepEqual([result.ok, result.result, result.code], [false, 'failed', 1], `${label}: ${result.message}`);
  assert.equal(result.message, `감시기 재시작 실패: ${text}`, label);
  assert.equal(w.notices.at(-1), `감시기 재시작이 실패했습니다(${text}). ${LEFT_TAIL}`, label);
  assert.equal(w.notices.at(-1).includes('살립니다'), false, label);
  assert.equal(w.records.at(-1).result, 'failed', label);
  assert.equal(w.records.at(-1).message, text, label);
  assert.ok(text.length <= 200, '원장 기록의 글은 200자에서 잘린다: PID가 그 안에 들어간다');
  assert.equal(w.state.creates, 0, `${label}: 새 감시기 세션을 만들지 않았다`);
  assert.equal(w.state.processes.some(item => item.pid === 601), false, `${label}: 새 감시기가 없다`);
  assert.deepEqual(w.state.signals, [], `${label}: 프로세스에 신호를 보내지 않았다`);
}

// ── CC1: 같은 이름 프로세스가 정지 뒤에도 하나라도 남으면(세션 소속이든 아니든) 띄우지 않고 실패한다.
test('CC1 restart watch: 같은 이름 프로세스가 정지 뒤에도 남으면 새로 띄우지 않고, 남은 PID 전부와 "확인 뒤 끄고 다시"를 알리며 실패한다', async () => {
  // 끄기 전에 둘 이상 보이면 아예 끄지 않는다(아래 KDN-TODO-099 시험). 여기는 끄기 전에 하나만 보인 경우다.
  // 끈 세션의 감시기가 아직 살아 있음.
  const slow = world({oldDies: false});
  assertLeftFailure(slow, await slow.run(), [501], '기존 감시기가 남음');
  // 끄는 사이에 둘이 더 나타남: 가리지 않고 전부 싣는다.
  const both = world({oldDies: false, override: state => ({stopSession: () => {
    state.stops++; state.sessionAlive = false; state.processes.push({pid: STRANGER, startedAt: null}, {pid: 81, startedAt: null});
  }})});
  assertLeftFailure(both, await both.run(), [501, STRANGER, 81], '기존 감시기와 세션 밖 프로세스가 남음');
  // 세션이 처음부터 없는데 같은 이름 프로세스가 있음(끌 것이 없다): 마찬가지로 띄우지 않는다.
  const noSession = world({sessionAlive: false, oldDies: false});
  assertLeftFailure(noSession, await noSession.run(), [501], '세션 없이 같은 이름만 있음');
  assert.equal(noSession.state.stops, 0);
});

// ── CC2: 같은 이름 프로세스가 없으면 지금처럼 띄운다. 남은 프로세스가 없는 실패는 꼬리 포함 지금 글 그대로다.
test('CC2 같은 이름 프로세스가 없으면 지금처럼 새로 띄우고 started다(경고·기록 덧붙임 없음)', async () => {
  const w = world();
  const result = await w.run();
  assert.deepEqual([result.ok, result.result, result.code], [true, 'started', 0], result.message);
  assert.equal(result.message, '감시기 다시 띄움');
  assert.deepEqual([w.state.stops, w.state.creates], [1, 1]);
  assert.deepEqual(w.state.processes.map(item => item.pid), [601]);
  assert.deepEqual(w.notices, []);
  assert.deepEqual(Object.keys(w.records.at(-1)).sort(), ['by', 'kind', 'reason', 'result', 't', 'target']);
  assert.equal(w.records.at(-1).result, 'started');
});

test('CC2 남은 프로세스가 없는 재시작 실패는 꼬리 포함 지금 글 그대로다(시작 실패·확인 시간 초과·blocked·남은 PID를 알려 주지 않는 reused)', async () => {
  // 띄우기가 던짐.
  const thrown = world({override: () => ({startWatch: () => { throw new Error('tmux new-session 실패'); }})});
  const thrownResult = await thrown.run();
  assert.equal(thrownResult.message, '감시기 재시작 실패: 시작 실패: tmux new-session 실패');
  assert.equal(thrown.notices.at(-1), `감시기 재시작이 실패했습니다(시작 실패: tmux new-session 실패). ${AUTO_TAIL}`);
  // 새 세션은 떴는데 감시기가 안 떴다(확인 시간 초과).
  const silent = world({newStarts: false});
  const silentResult = await silent.run();
  assert.equal(silentResult.result, 'unverified');
  assert.equal(silent.notices.at(-1), `감시기 재시작이 살아났는지 확인하지 못했습니다(0초 안에 살아난 것을 보지 못함). ${AUTO_TAIL}`);
  // 세션이 남아 있어 띄우지 못함(blocked): 같은 이름 프로세스는 없다.
  const blocked = world({override: () => ({stopSession: () => {}, watchProcesses: () => []})});
  const blockedResult = await blocked.run();
  assert.equal(blockedResult.message, '감시기 재시작 실패: 이전 프로세스가 아직 남아 있거나 시작하지 못함(blocked)');
  assert.equal(blocked.notices.at(-1), `감시기 재시작이 실패했습니다(이전 프로세스가 아직 남아 있거나 시작하지 못함(blocked)). ${AUTO_TAIL}`);
  // reused인데 다시 보니 남은 것이 없다(그 사이에 죽었다): 자동 되살리기가 띄울 수 있으므로 지금 글·지금 꼬리 그대로.
  const gone = world({override: () => ({startWatch: () => 'reused', watchProcesses: () => []})});
  const goneResult = await gone.run();
  assert.equal(goneResult.message, '감시기 재시작 실패: 이전 프로세스가 아직 남아 있거나 시작하지 못함(reused)');
  assert.equal(gone.notices.at(-1), `감시기 재시작이 실패했습니다(이전 프로세스가 아직 남아 있거나 시작하지 못함(reused)). ${AUTO_TAIL}`);
  // 남은 PID를 알려 주지 않는 묶음(대시보드·옛 묶음)의 reused: 지금 글 그대로.
  const notices = [];
  const plain = await restartInfra({home: newHome(), target: 'watch', stableMs: 0, waitMs: 0, deps: {stop: () => {}, start: () => 'reused', verify: async () => null,
    insideTarget: () => false, lock: () => () => {}, notify: message => notices.push(message), record: () => {}}});
  assert.equal(plain.message, '감시기 재시작 실패: 이전 프로세스가 아직 남아 있거나 시작하지 못함(reused)');
  assert.equal(notices.at(-1), `감시기 재시작이 실패했습니다(이전 프로세스가 아직 남아 있거나 시작하지 못함(reused)). ${AUTO_TAIL}`);
});

// ── CC4: 감시기가 둘 뜨는 길이 없다. 앞 검수들이 재현한 네 가지가 모두 "띄우지 않고 실패"다. 공통 이유: 재시작은 같은 이름
// 프로세스를 하나라도 보면 새 감시기를 띄우지 않고, 어떤 PID도 중복 확인에서 빼 주지 않는다.
test('CC4 pane PID 조회가 실패해도(1라운드 검수의 재현) 남아 있는 기존 감시기를 세고 띄우지 않는다', async () => {
  for (const [label, pid] of [['null', () => null], ['빈 글', () => ''], ['던짐', () => { throw new Error('tmux 조회 실패'); }]]) {
    const w = world({oldDies: false, override: () => ({pid})});
    assertLeftFailure(w, await w.run(), [501], `pane PID ${label}`);
  }
});

test('CC4 실패한 재시작 뒤의 두 번째 재시작도(작업자가 찾은 재현) 남아 있는 동안은 같은 실패다. 죽으면 뜬다. 상태 파일에 PID 기록을 남기지 않는다', async () => {
  const {readReviveState} = await import('../src/revive.mjs');
  const w = world({oldDies: false});
  assertLeftFailure(w, await w.run(), [501], '1차');
  // 2차: 세션은 이미 없다. 이름으로 보므로 501이 그대로 보인다.
  assertLeftFailure(w, await w.run(), [501], '2차');
  assert.equal(w.state.stops, 1, '2차에는 끌 세션이 없다');
  assert.equal(readReviveState(w.home).restartLeftover, undefined, '끈 세션의 감시기 PID 기록은 없다');
  // 그 프로세스가 죽으면 다음 재시작이 뜬다.
  w.state.processes = [];
  const third = await w.run();
  assert.deepEqual([third.ok, third.result], [true, 'started'], third.message);
  assert.deepEqual(w.state.processes.map(item => item.pid), [601]);
});

test('CC4 목록을 읽는 사이에 나타난 같은 이름 프로세스도(최종 검수의 재현) 띄우기 직전 목록에 보이면 띄우지 않는다', async () => {
  // 정지 직전에는 목록에 없던 감시기 자식(67801)이 정지 뒤에 보이고 계속 살아 있다. 앞선 방식은 서로 다른 시점의 두 목록(부모 표·이름
  // 목록)을 맞대다가 이것을 세션 밖으로 분류해 새 감시기를 띄웠다. 지금은 띄우기 직전의 이름 목록 하나만 본다.
  const w = world({override: state => ({stopSession: () => {
    state.stops++;
    state.sessionAlive = false;
    state.processes = [{pid: 67801, startedAt: null}];
  }})});
  assertLeftFailure(w, await w.run(), [67801], '정지 뒤에 보인 자식');
});

test('CC4 중복 확인에서 PID를 빼 주는 길이 없다(1라운드 검수의 재현): 상속된 환경 값·명령 인자·함수 인자 모두 먹지 않는다', async () => {
  const {assertSingleWatch, watchProcessName} = await import('../src/watch-system.mjs');
  const {runWatch} = await import('../src/watch-runner.mjs');
  // 다른 홈의 이름을 쓴다(시험 프로세스 이름이 운영 이름이 되지 않는다). 가짜 프로세스 목록에 같은 이름의 PID 72090이 있다.
  const home = newHome(), name = watchProcessName(home);
  assert.notEqual(name, 'kadan-watch');
  const ps = () => ({status: 0, stdout: `${STRANGER} ${name}\n`});
  const title = process.title;
  const base = {home, signal: AbortSignal.abort(), floor: {list: () => [], read: () => ''}, readEntries: () => [], sendAlert: () => {}, intervalMs: 1000,
    stallN: 1, routes: new Map(), superRole: 'top', print: () => {}, spawn: command => command === 'ps' ? ps() : {status: 0, stdout: ''}};
  try {
    // 중복 확인 함수: 건너뛸 PID를 받는 인자가 없다(넘겨도 무시).
    assert.throws(() => assertSingleWatch(ps, name), /watch가 이미 실행 중이다 \(PID 72090\)/);
    assert.throws(() => assertSingleWatch(ps, name, {ignorePids: [STRANGER]}), /PID 72090/);
    // 이름 없이 부르면 프로세스 이름을 바꾸기 전에 거절한다(기본 이름을 쓰지 않는다).
    process.title = title;
    assert.throws(() => assertSingleWatch(() => ({status: 0, stdout: ''})), /이름이 없다/);
    assert.equal(process.title, title);
    // 본체: 셸·세션 환경에 예전 값이 상속돼 있어도, 인자로 넘겨도 같은 이름이 있으면 거절한다.
    await assert.rejects(runWatch({...base, env: {}}), /watch가 이미 실행 중이다 \(PID 72090\)/);
    await assert.rejects(runWatch({...base, env: {KADAN_WATCH_OUTSIDE_PIDS: String(STRANGER)}}), /PID 72090/);
    await assert.rejects(runWatch({...base, env: {}, outsidePids: [STRANGER]}), /PID 72090/);
  } finally { process.title = title; }
  // kadan watch는 그 내부 인자를 모른다(다른 모르는 옵션처럼 거절된다). 감시기 세션을 띄우는 함수는 인자를 받지 않는다.
  const src = name => fs.readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8');
  for (const file of ['commands/watch.mjs', 'commands/quickstart.mjs', 'commands/infra-restart.mjs', 'watch-runner.mjs', 'watch-run-name.mjs', 'watch-system.mjs', 'infra-restart.mjs']) {
    assert.equal(/outside-pids|outsidePids|OUTSIDE_PIDS|ignorePids|restartLeftover|outsiders/.test(src(file)), false, `${file}: 제외 PID·세션 밖·기록 장치가 없다`);
  }
  assert.match(src('commands/quickstart.mjs'), /export function startWatchSession\(home\) \{/);
  assert.match(src('commands/quickstart.mjs'), /running: \(\) => readWatchProcesses\(spawnSync, watchProcessName\(home\)\),/, '띄우기는 같은 이름 전부를 본다');
  assert.match(src('commands/infra-restart.mjs'), /startWatch = \(\) => startWatchSession\(home\)/, '재시작은 kadan up과 같은 띄우기를 그대로 쓴다');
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
  assert.match(source, /const watchName = watchRunName\(\{ ?home, env ?\}\);\n\s*assertSingleWatch\(spawn, watchName\);/);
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

// ── KDN-TODO-099: 끄기 전에 같은 이름 감시기가 둘 이상이면 아무것도 끄지 않고 거절한다(자동으로 끄지 않는다).
test('KDN-TODO-099 restart watch: 같은 이름 감시기가 둘 이상이면 끄기 전에 PID를 알리며 거절하고, 하나이거나 없으면 지금과 같다', async () => {
  const two = world({strangers: [STRANGER]});
  const result = await two.run();
  assert.deepEqual([result.ok, result.result, result.code], [false, 'refused', 1], result.message);
  assert.match(result.message, new RegExp(`2개.*아무것도 끄지 않았습니다.*PID 501, ${STRANGER}.*kadan restart watch`));
  assert.deepEqual([two.state.stops, two.state.creates, two.state.signals.length], [0, 0, 0], '끄지도 띄우지도 신호를 보내지도 않는다');
  assert.deepEqual(two.state.processes.map(item => item.pid), [501, STRANGER]);
  assert.deepEqual([two.notices, two.records], [[], []], '거절은 알림·원장 기록이 없다(다른 거절과 같다)');
  assert.equal(fs.existsSync(path.join(two.home, 'revive-state.json')), false, '상태 파일(역할 재시작 횟수)도 건드리지 않는다');
  // 하나: 지금처럼 끄고 다시 띄운다. 없음: 지금처럼 띄운다.
  const one = world();
  assert.equal((await one.run()).result, 'started');
  const none = world({sessionAlive: false, override: state => { state.processes = []; return {}; }});
  assert.equal((await none.run()).result, 'started');
  // 목록을 못 읽으면 둘인지 알 수 없다(띄우기도 같은 목록을 읽어 실패한다): 끄기 전에 거절한다.
  const blind = world({override: () => ({watchProcesses: () => { throw new Error('프로세스 목록 조회 실패'); }})});
  const refused = await blind.run();
  assert.deepEqual([refused.result, blind.state.stops], ['refused', 0], refused.message);
});
