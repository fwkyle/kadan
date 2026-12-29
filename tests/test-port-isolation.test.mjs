// 시험 실행 중(tests/run.mjs가 넣는 KADAN_TEST_RUN=1)에 대시보드에 요청을 보내는 코드가 포트를 풀 때, 플래그도 홈 설정
// (quickstart.json)도 없으면 기본 포트 8790으로 가지 않고 요청 전에 멈춘다. 8790은 운영 대시보드가 쓰는 포트다(2026-12-04: 격리 홈의
// 시험이 운영 대시보드에 읽기 요청을 보냈다). 운영(KADAN_TEST_RUN 없음)의 기본 포트는 그대로 8790이다.
// 이 파일은 실제 연결을 하지 않는다: 연결 함수는 주소를 기록하는 가짜이고, 세션 유무도 넣어 준 값이다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DEFAULT_PORT, configPath, dashboardCommand, dashboardRequestPort} from '../src/quickstart.mjs';
import {httpJson} from '../src/board-data.mjs';
import {boardPort} from '../src/commands/board.mjs';
import {infraDeps, runRestartInfra} from '../src/commands/infra-restart.mjs';

const TEST = {KADAN_TEST_RUN: '1'}, OPS = {};
const UNSET = /시험 중 대시보드 포트 미지정 — 격리 홈 quickstart\.json에 포트를 적으세요/;
const emptyHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-test-port-'));
const homeWithPort = port => { const home = emptyHome(); fs.writeFileSync(configPath(home), JSON.stringify({port})); return home; };
// 주소만 기록하는 가짜 연결 함수.
const recorder = () => {
  const urls = [];
  return {urls, fetchFn: async url => { urls.push(String(url)); return {ok: true, status: 200, json: async () => ({pid: 4242})}; }};
};

test('T1 시험 실행 중 포트를 정하지 않은 격리 홈: 대시보드에 요청하는 쪽의 포트 풀기가 요청 전에 멈춘다(기본 포트로 가지 않는다)', async () => {
  const home = emptyHome();
  assert.equal(DEFAULT_PORT, '8790');
  // 포트를 푸는 함수.
  assert.throws(() => dashboardRequestPort({home, env: TEST}), UNSET);
  assert.throws(() => dashboardRequestPort({home, flags: {}, env: TEST}), error => UNSET.test(error.message) && error.message.includes('8790'));
  // 포트 칸이 비어 있는 설정 파일도 같다.
  fs.writeFileSync(configPath(home), JSON.stringify({runner: 'codex', port: null}));
  assert.throws(() => dashboardRequestPort({home, env: TEST}), UNSET);
  // kadan board: 포트를 풀다 멈추므로 연결 함수는 한 번도 불리지 않는다.
  const board = recorder();
  assert.throws(() => httpJson(boardPort({}, home, TEST), board.fetchFn), UNSET);
  assert.deepEqual(board.urls, []);
  // kadan restart 대시보드: 시작 전에 거절할 문제로 잡히고(세션을 끄거나 띄우기 전), 살아 있는 세션을 확인하는 요청도 보내지 않는다.
  const stops = [];
  const refused = await runRestartInfra('대시보드', {home, env: TEST, deps: () => ({stop: () => stops.push('stop'), start: () => stops.push('start')})});
  assert.deepEqual([refused.ok, refused.code, refused.result], [false, 1, 'port-unset']);
  assert.match(refused.message, UNSET);
  assert.deepEqual(stops, [], '세션을 끄거나 띄우기 전에 거절한다');
  const restart = recorder();
  const deps = infraDeps(home, {env: TEST, fetchFn: restart.fetchFn, alive: () => true, pid: () => 4242});
  await assert.rejects(deps.verify('대시보드'), UNSET);
  assert.deepEqual(restart.urls, [], '실제 연결 시도 0회');
});

test('T2 시험 실행 중에도 격리 홈 quickstart.json의 포트나 --port가 있으면 그 포트로 풀린다', async () => {
  const home = homeWithPort(4567);
  assert.equal(dashboardRequestPort({home, env: TEST}), '4567');
  assert.equal(dashboardRequestPort({home, flags: {port: '5678'}, env: TEST}), '5678', '--port가 설정보다 앞선다');
  assert.equal(dashboardRequestPort({home: emptyHome(), flags: {port: '5678'}, env: TEST}), '5678');
  assert.throws(() => dashboardRequestPort({home, flags: {port: 'abc'}, env: TEST}), /--port는 0부터 65535까지의 정수여야 한다/);
  assert.equal(boardPort({}, home, TEST), '4567');
  assert.equal(boardPort({port: '5678'}, emptyHome(), TEST), '5678');
  const restart = recorder();
  const deps = infraDeps(home, {env: TEST, fetchFn: restart.fetchFn, alive: () => true, pid: () => 4242});
  assert.equal(await deps.verify('대시보드'), '4242');
  assert.deepEqual(restart.urls, ['http://127.0.0.1:4567/api/dashboard/storage', 'http://127.0.0.1:4567/']);
});

test('T3 운영(KADAN_TEST_RUN 없음)에서는 포트 설정이 없으면 지금처럼 8790이다', async () => {
  const home = emptyHome();
  assert.equal(dashboardRequestPort({home, env: OPS}), '8790');
  assert.equal(dashboardRequestPort({home, env: {KADAN_TEST_RUN: '0'}}), '8790', '표시는 값 1일 때만이다');
  assert.equal(boardPort({}, home, OPS), '8790');
  // 연결 함수는 가짜다(주소만 기록한다): 운영에서는 기본 포트로 확인 요청을 보낸다.
  const restart = recorder();
  const deps = infraDeps(home, {env: OPS, fetchFn: restart.fetchFn, alive: () => true, pid: () => 4242});
  assert.equal(await deps.verify('대시보드'), '4242');
  assert.deepEqual(restart.urls, ['http://127.0.0.1:8790/api/dashboard/storage', 'http://127.0.0.1:8790/']);
  // 대시보드를 띄우는 명령의 포트(서버가 자기 포트를 고르는 길)는 시험 실행 중에도 그대로다 — 요청이 아니다.
  assert.equal(dashboardCommand({home, cliPath: '/x/cli.mjs'}).port, '8790');
});

// PR #535 1라운드 수정(U1): 재시작 한 번 안에서는 처음 푼 포트(시작에 쓴 포트)로 모든 확인 요청을 보낸다. 확인 도중에 설정의 포트가
// 바뀌어도, 이미 정상 응답한 대시보드를 다른 포트로 다시 확인해 "확인하지 못함"으로 적지 않는다.
test('U1 대시보드 재시작 한 번 안에서 첫 확인 뒤 quickstart.json의 포트가 바뀌어도 처음 푼 포트로 끝까지 확인한다', async () => {
  const {restartInfra} = await import('../src/infra-restart.mjs');
  for (const env of [OPS, TEST]) {
    const home = homeWithPort(24680);
    const calls = [], recorded = [];
    let startedPort = null, servingPid;
    // 가짜 연결: 시작한 포트에서만 답한다. 첫 확인(저장소·페이지 두 요청)이 끝나는 순간 설정의 포트가 바뀐다.
    const fetchFn = async url => {
      const {port, pathname} = new URL(url);
      calls.push(port);
      if (port !== startedPort) throw new Error('가짜 연결 거부: 그 포트에는 새 세션이 없다');
      if (pathname === '/' && calls.length === 2) fs.writeFileSync(configPath(home), JSON.stringify({port: 24681}));
      return {ok: true, status: 200, json: async () => ({pid: servingPid})};
    };
    const result = await restartInfra({home, target: '대시보드', stableMs: 0, waitMs: 0, deps: {
      ...infraDeps(home, {env, fetchFn, alive: () => servingPid !== undefined, pid: () => servingPid}),
      insideTarget: () => false, lock: () => () => {}, stop: () => {},
      // 시작의 효과만 넣는다(실제 세션을 띄우지 않는다): 그때의 설정 포트로 새 세션이 떴다.
      start: () => { startedPort = dashboardCommand({home, cliPath: 'cli.mjs'}).port; servingPid = 4242; return 'started'; },
      notify: () => {}, record: entry => recorded.push(entry.result),
    }});
    assert.equal(startedPort, '24680');
    assert.equal(dashboardCommand({home, cliPath: 'cli.mjs'}).port, '24681', '설정의 포트는 도중에 바뀌었다');
    assert.deepEqual(calls, ['24680', '24680', '24680', '24680'], '모든 확인 요청이 처음 푼 포트로 간다');
    assert.equal(result.result, 'started');
    assert.deepEqual(recorded, ['started']);
  }
});

// PR #535 2라운드 수정(V1): 대시보드 포트를 푸는 곳은 kadan restart 대시보드 명령의 시작 한 곳뿐이다. 그 값을 정지·시작·모든 확인이
// 받아 쓰고, 그 뒤에는 설정을 다시 읽지 않는다. 사전 확인 뒤 설정의 포트가 빠지거나 바뀌어도 기존 세션만 끄고 시작에 실패하지 않는다.
test('V1 재시작 명령은 포트를 시작에서 한 번만 풀어 정지·시작·확인에 넘긴다: 그 뒤 quickstart.json의 포트가 빠지거나 바뀌어도 started', async () => {
  const cases = [['포트가 빠짐', {}], ['포트가 바뀜', {port: 24681}]];
  for (const env of [TEST, OPS]) for (const [name, later] of cases) {
    const home = homeWithPort(24680);
    const steps = [], calls = [], recorded = [];
    let resolved = 0, configReads = 0, startedWith = null, launchCmd = null, servingPid;
    const resolvePort = options => { resolved++; return dashboardRequestPort(options); };
    // 설정 파일을 읽는 횟수를 센다(명령이 도는 동안만).
    const realRead = fs.readFileSync;
    fs.readFileSync = function (file, ...rest) {
      if (file === configPath(home)) configReads++;
      return Reflect.apply(realRead, this, [file, ...rest]);
    };
    let result;
    try {
      result = await runRestartInfra('대시보드', {home, env, stableMs: 0, waitMs: 0, resolvePort,
        // 가짜 연결: 처음 푼 포트에서만 답한다.
        fetchFn: async url => { const {port} = new URL(url); calls.push(port); if (port !== '24680') throw new Error('가짜 연결 거부'); return {ok: true, status: 200, json: async () => ({pid: servingPid})}; },
        alive: () => servingPid !== undefined, pid: () => servingPid,
        deps: base => ({
          lock: () => () => {},
          // 사전 확인 뒤·정지 전에 불리는 대상 세션 조회에서 설정의 포트가 빠지거나 바뀐다.
          insideTarget: () => { steps.push('config-changed-before-stop'); fs.writeFileSync(configPath(home), JSON.stringify(later)); return false; },
          stop: () => { steps.push('stop'); },
          // 시작의 효과만 넣는다(실제 세션을 띄우지 않는다). 시작이 받는 포트는 명령이 처음 푼 포트다. 실제 시작이 새 세션에
          // 넘기는 명령 글(base.launchCmd — 글자만 만든다)도 이 시점(설정이 바뀐 뒤)에 그 포트로 만들어져야 한다.
          start: () => { steps.push('start'); startedWith = base.port; launchCmd = base.launchCmd(); servingPid = 4242; return 'started'; },
          notify: () => {}, record: entry => recorded.push(entry.result),
        })});
    } finally { fs.readFileSync = realRead; }
    const label = `${name} / ${env === TEST ? '시험 표시' : '운영 표시'}`;
    assert.equal(resolved, 1, `${label}: 포트 풀기는 명령당 1회`);
    assert.equal(configReads, 1, `${label}: 설정 파일도 한 번만 읽는다(다시 읽기 0회)`);
    assert.deepEqual(steps, ['config-changed-before-stop', 'stop', 'start'], label);
    assert.equal(startedWith, '24680', `${label}: 시작이 받는 포트`);
    assert.match(launchCmd ?? '', / dashboard --port 24680$/, `${label}: 새 세션을 띄우는 명령의 포트(설정을 다시 읽지 않는다)`);
    assert.deepEqual(calls, ['24680', '24680', '24680', '24680'], `${label}: 모든 확인 요청의 포트`);
    assert.deepEqual([result.ok, result.result], [true, 'started'], label);
    assert.deepEqual(recorded, ['started'], label);
  }
  // 처음부터 못 풀면 정지 0회로 거절하고 홈에 아무것도 만들지 않는다(지금 동작).
  const empty = emptyHome(), touched = [];
  let resolved = 0;
  const refused = await runRestartInfra('대시보드', {home: empty, env: TEST, resolvePort: options => { resolved++; return dashboardRequestPort(options); },
    fetchFn: async () => { touched.push('fetch'); return {ok: true, status: 200}; }, alive: () => { touched.push('alive'); return true; },
    deps: () => ({insideTarget: () => { touched.push('inside'); return false; }, stop: () => touched.push('stop'), start: () => touched.push('start')})});
  assert.deepEqual([refused.ok, refused.code, refused.result, resolved], [false, 1, 'port-unset', 1]);
  assert.match(refused.message, UNSET);
  assert.deepEqual(touched, []);
  assert.deepEqual(fs.readdirSync(empty), []);
  // 감시기 재시작은 대시보드 포트를 풀지 않는다.
  let watchResolved = 0;
  const watch = await runRestartInfra('watch', {home: emptyHome(), env: TEST, stableMs: 0, waitMs: 0, resolvePort: () => { watchResolved++; return '1'; },
    deps: () => ({lock: () => () => {}, insideTarget: () => false, stop: () => {}, start: () => 'started', verify: async () => '77', notify: () => {}, record: () => {}})});
  assert.deepEqual([watch.result, watchResolved], ['started', 0]);
});
