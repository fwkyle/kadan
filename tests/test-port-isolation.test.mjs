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
import {infraDeps, infraPortProblem} from '../src/commands/infra-restart.mjs';

const TEST = {KADAN_TEST_RUN: '1'}, OPS = {};
const UNSET = /시험 중 대시보드 포트 미지정 — 격리 홈 quickstart\.json에 포트를 적으세요/;
const emptyHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-test-port-'));
const homeWithPort = port => { const home = emptyHome(); fs.writeFileSync(configPath(home), JSON.stringify({port})); return home; };
// 주소만 기록하는 가짜 연결 함수.
const recorder = () => {
  const urls = [];
  return {urls, fetchFn: async url => { urls.push(String(url)); return {ok: true, status: 200, json: async () => ({})}; }};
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
  assert.match(infraPortProblem('대시보드', home, TEST) ?? '', UNSET);
  assert.equal(infraPortProblem('watch', home, TEST), null, '감시기 재시작은 대시보드 포트를 쓰지 않는다');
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
  assert.equal(infraPortProblem('대시보드', home, TEST), null);
  const restart = recorder();
  const deps = infraDeps(home, {env: TEST, fetchFn: restart.fetchFn, alive: () => true, pid: () => 4242});
  assert.equal(await deps.verify('대시보드'), '4242');
  assert.deepEqual(restart.urls, ['http://127.0.0.1:4567/api/dashboard/status', 'http://127.0.0.1:4567/']);
});

test('T3 운영(KADAN_TEST_RUN 없음)에서는 포트 설정이 없으면 지금처럼 8790이다', async () => {
  const home = emptyHome();
  assert.equal(dashboardRequestPort({home, env: OPS}), '8790');
  assert.equal(dashboardRequestPort({home, env: {KADAN_TEST_RUN: '0'}}), '8790', '표시는 값 1일 때만이다');
  assert.equal(boardPort({}, home, OPS), '8790');
  assert.equal(infraPortProblem('대시보드', home, OPS), null);
  // 연결 함수는 가짜다(주소만 기록한다): 운영에서는 기본 포트로 확인 요청을 보낸다.
  const restart = recorder();
  const deps = infraDeps(home, {env: OPS, fetchFn: restart.fetchFn, alive: () => true, pid: () => 4242});
  assert.equal(await deps.verify('대시보드'), '4242');
  assert.deepEqual(restart.urls, ['http://127.0.0.1:8790/api/dashboard/status', 'http://127.0.0.1:8790/']);
  // 대시보드를 띄우는 명령의 포트(서버가 자기 포트를 고르는 길)는 시험 실행 중에도 그대로다 — 요청이 아니다.
  assert.equal(dashboardCommand({home, cliPath: '/x/cli.mjs'}).port, '8790');
});
