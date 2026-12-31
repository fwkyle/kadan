// Why: 업무 목록(kanban)·현황(status)·카드 상세(detail)·/api/cards가 tmux 세션 목록을(현황 수집은 ps도) 동기로 읽어,
// tmux·ps가 늦는 동안 같은 대시보드 서버의 모든 요청이 멈췄다(KDN-TODO-1121). `kadan dashboard`가 쓰는 실제 연결(cmdWall)에
// 가짜 tmux·ps만 끼워 본다(운영 홈·소켓·포트는 쓰지 않는다). 오늘 패널 쪽 같은 시험은 today-nonblocking.test.mjs다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {dashboardFixture} from './helpers/dashboard-fixture.mjs';
import {cmdWall, createDashboardReaders, createWallSnapshotLoader} from '../src/commands/tree-wall.mjs';
import {createWallServer} from '../src/wall.mjs';
import {dashboardData} from '../src/dashboard-api.mjs';
import {centerSummary} from '../src/center-summary.mjs';
import {watchProcessName} from '../src/watch-system.mjs';

const isolatedSocket = process.env.KADAN_SOCKET && process.env.KADAN_SOCKET !== 'kadan';
const needsSocket = {skip: isolatedSocket ? false : '격리 KADAN_SOCKET 없음(node tests/run.mjs로 실행)'};
const realTimeout = setTimeout; // 가짜 시계를 켠 시험에서도 실제로 기다린다
const pause = ms => new Promise(resolve => realTimeout(resolve, ms));
const tmp = name => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `kadan-dash-nb-${name}-`)));
const STATUS = '/api/dashboard/status', KANBAN = '/api/dashboard/kanban', CARDS = '/api/cards';
const DETAIL = '/api/dashboard/detail?card=demo%2Fcard-1', OTHER = '/api/dashboard/session';
const ROUTES = [STATUS, KANBAN, DETAIL, CARDS];
// 늦은 답은 1초 뒤에 온다. 세션 목록 대기 한도(1.5초)보다 짧아 값까지 확인할 수 있다.
const SLOW_MS = 1000;

// 답을 파일로 바꾸는 가짜 tmux·ps. 부른 횟수는 기록 파일로 센다. 새 실행 파일의 첫 실행이 느릴 수 있어 한 벌만 만든다.
const BIN = tmp('bin'), LOG = path.join(BIN, 'calls.log');
const modeOf = name => path.join(BIN, `${name}.mode`);
const SESSIONS = "printf 'kadan-비서\\t0\\t1700000000\\t4242\\n'";
fs.writeFileSync(path.join(BIN, 'tmux'), `#!/bin/sh
case "$*" in
  *list-panes*) echo '4000 kadan-비서 4242'; exit 0;;
  *list-sessions*) ;;
  *) exit 1;;
esac
echo tmux >> '${LOG}'
case "$(cat '${modeOf('tmux')}')" in
  ok) ${SESSIONS}; exit 0;;
  slow) sleep 1; echo tmux-end >> '${LOG}'; ${SESSIONS}; exit 0;;
  late) sleep 3; ${SESSIONS}; exit 0;;
  missing) echo 'no server running on /tmp/fake-socket' >&2; exit 1;;
  *) echo 'server exited unexpectedly' >&2; exit 1;;
esac
`, {mode: 0o755});
fs.writeFileSync(path.join(BIN, 'ps'), `#!/bin/sh
echo ps >> '${LOG}'
case "$(cat '${modeOf('ps')}')" in
  ok) ;;
  slow) sleep 1;;
  *) exit 1;;
esac
case "$*" in
  *rss=*) printf '4000 1 1024 01:00 tmux\\n4242 4000 2048 01:00 node\\n';;
  *) cat '${path.join(BIN, 'watch.line')}';;
esac
`, {mode: 0o755});

function stage(t) {
  const {home} = dashboardFixture({count: 2});
  const old = {PATH: process.env.PATH, KADAN_HOME: process.env.KADAN_HOME};
  Object.assign(process.env, {PATH: `${BIN}${path.delimiter}${old.PATH}`, KADAN_HOME: home});
  t.after(() => Object.assign(process.env, old));
  const set = modes => { for (const [bin, mode] of Object.entries(modes)) fs.writeFileSync(modeOf(bin), mode); };
  const reset = () => fs.writeFileSync(LOG, '');
  fs.writeFileSync(path.join(BIN, 'watch.line'), ` 4321 Thu Jan  1 00:00:00 2026 ${watchProcessName(home)}\n`);
  // 격리 홈의 설정에도 운영 포트(8790)가 아닌 값을 적고 단언한다.
  fs.writeFileSync(path.join(home, 'quickstart.json'), JSON.stringify({port: 1}));
  assert.notEqual(JSON.parse(fs.readFileSync(path.join(home, 'quickstart.json'), 'utf8')).port, 8790);
  set({tmux: 'ok', ps: 'ok'});reset();
  return {home, set, reset,
    count: bin => fs.readFileSync(LOG, 'utf8').split('\n').filter(item => item === bin).length};
}
async function opened(t, server) {
  t.after(() => { server.close();server.closeAllConnections(); });
  if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
  const {address, port} = server.address();
  assert.equal(address, '127.0.0.1');
  assert.notEqual(port, 8790);
  return port;
}
// `kadan dashboard`와 같은 연결. 응답 재사용은 꺼서(0초) 요청마다 새로 수집하게 한다.
const serve = t => opened(t, cmdWall([], {port: '0', 'cache-sec': '0'}));
function request(port, route) {
  return new Promise((resolve, reject) => {
    http.get({host: '127.0.0.1', port, path: route, agent: false}, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({status: res.statusCode, body, at: performance.now()}));
    }).on('error', reject);
  });
}
// 느린 요청을 먼저 보내고 0.1초 뒤 가벼운 요청을 보낸다. 앞의 것이 이벤트 루프를 막으면 뒤의 것도 늦는다.
// 서버가 같은 프로세스라 막히면 이 0.1초도 늘어난다. 그래서 두 시간 모두 느린 요청을 보낸 때부터 잰다.
async function race(t, port, route) {
  const from = performance.now(), slow = request(port, route);
  await pause(100);
  const other = await request(port, OTHER), done = await slow;
  assert.deepEqual([other.status, done.status], [200, 200], done.body.slice(0, 200));
  const [otherMs, slowMs] = [other.at - from, done.at - from].map(Math.round);
  t.diagnostic(`${route}: 가벼운 요청 ${otherMs}ms, 느린 요청 ${slowMs}ms`);
  return {body: JSON.parse(done.body), otherMs, slowMs};
}

// 현황을 맨 앞에 둔다: 프로세스 목록은 15초 재사용이라 처음 한 번만 ps가 늦는다. 첫 수집 비용은 카드 상세로 미리 치른다.
test('1121 tmux·ps가 늦는 동안 네 경로가 같은 서버의 다른 요청을 막지 않는다', needsSocket, async t => {
  const bins = stage(t), port = await serve(t);
  await request(port, DETAIL);await request(port, OTHER);
  const results = [];
  for (const route of ROUTES) {
    bins.set({tmux: 'slow', ps: 'slow'});bins.reset();
    const {body, otherMs, slowMs} = await race(t, port, route);
    results.push({route, body, otherMs, slowMs, tmux: bins.count('tmux'), ps: bins.count('ps')});
  }
  // 모두 잰 뒤에 단언한다: 고치기 전 코드에서도 네 경로의 숫자가 다 남는다.
  for (const {route, otherMs, slowMs, tmux} of results) {
    assert.ok(otherMs < SLOW_MS / 2, `${route}: 가벼운 요청이 막히지 않는다: ${otherMs}ms`);
    assert.ok(slowMs >= SLOW_MS * 0.9, `${route}: 늦은 tmux를 기다렸다: ${slowMs}ms`);
    assert.equal(tmux, 1, `${route}: 세션 목록은 한 번`);
  }
  assert.ok(results[0].ps >= 1, '현황은 ps도 읽었다');
  assert.equal(results[2].ps, 0, '카드 상세는 ps를 부르지 않는다');
  assert.ok(Array.isArray(results[0].body.live), '늦어도 한도 안이면 생존을 안다');
});

test('1121 세션 목록 실패·대기 한도 초과는 세션 0개가 아니라 모름이고, 서버 없음은 0개로 확인된 것이다',
  needsSocket, async t => {
    const bins = stage(t), port = await serve(t);
    await request(port, DETAIL);
    const status = async () => JSON.parse((await request(port, STATUS)).body);
    for (const [mode, known] of [['ok', true], ['missing', true], ['broken', false], ['late', false], ['ok', true]]) {
      bins.set({tmux: mode});bins.reset();
      const from = performance.now(), {live, stopped} = await status(), took = performance.now() - from;
      assert.deepEqual([Array.isArray(live), stopped === null], [known, !known], mode);
      assert.equal(bins.count('tmux'), 1, `${mode}: 실패해도 동기 조회를 덧붙이지 않는다`);
      if (mode === 'late') {
        assert.ok(took < 2800, `tmux가 끝날 때까지(3초) 기다리지 않는다: ${Math.round(took)}ms`);
        await pause(2000); // 진행 중인 조회가 다음 단계에 섞이지 않게 끝나기를 기다린다.
      }
    }
  });

test('1121 응답은 동기로 읽던 때와 같고, ps 실패는 감시기 없음이 아니라 조회 실패다', needsSocket, async t => {
  const bins = stage(t), {home} = bins;
  const {readWallOs} = createDashboardReaders(home);
  const loader = createWallSnapshotLoader(null, {summaryBodies: true});
  const data = loader.read();
  const collect = os => Object.assign(loader.build(data, os), {home});
  // 네 경로의 응답 본문. 같은 원장 자료로 만들고, 확인 시각 칸(checkedAt)만 뺀다.
  const bodies = snapshot => JSON.parse(JSON.stringify([STATUS, KANBAN, DETAIL]
    .map(route => dashboardData(snapshot, new URL(`http://local${route}`))).concat(centerSummary(snapshot.center)),
  (key, value) => (key === 'checkedAt' ? undefined : value)));
  t.mock.timers.enable({apis: ['Date'], now: Date.now()});
  const plain = collect(null), later = collect(await readWallOs());
  assert.deepEqual([plain.processes.ok, plain.center.monitoring.process.state, plain.error], [true, 'running', null]);
  assert.deepEqual([later.processes, later.error], [plain.processes, plain.error]);
  later.resources = plain.resources; // 맥 메모리·부하는 부를 때마다 바뀌는 측정값이다(이 조회와 무관)
  assert.deepEqual(bodies(later), bodies(plain), '비동기로 읽은 값으로 만든 네 응답 = 동기로 읽은 응답');
  bins.set({ps: 'fail'});
  const failed = await createDashboardReaders(home).readWallOs();
  assert.throws(() => failed.watchProcesses(), /프로세스 목록 조회 실패/);
  assert.equal(collect(failed).center.monitoring.process.state, 'unknown');
  const list = await createDashboardReaders(home).readWallOs({listOnly: true});
  assert.deepEqual([list.sessions().length, list.processes], [1, null], '목록 수집은 세션만 읽는다');
  // 다른 판독기와 같이, 넘겨받은 세션 조회가 있으면 그것을 쓴다.
  bins.reset();
  const given = [{session: 'kadan-넘겨받음', alive: true, pid: 7}];
  const injected = await createDashboardReaders(home, {listSessions: () => given}).readWallOs();
  assert.deepEqual([injected.sessions(), bins.count('tmux')], [given, 0], 'tmux 세션 목록을 따로 부르지 않는다');
});

test('1121 재사용한 자료의 본문이 바뀌어 다시 수집할 때도 OS 조회를 먼저 비동기로 읽어 넘긴다', needsSocket, async t => {
  const bins = stage(t), {home} = bins, {readWallOs} = createDashboardReaders(home);
  let reads = 0;
  const given = [], real = createWallSnapshotLoader(null, {listOnly: true, summaryBodies: true,
    readOs: options => { reads++;return readWallOs(options); }});
  const loader = {...real, build: (data, os) => { given.push(Boolean(os));return real.build(data, os); }};
  const port = await opened(t, createWallServer(loader, {home, loadListSnapshot: loader, warmAfterMs: 3_600_000})
    .listen(0, '127.0.0.1'));
  assert.equal((await request(port, '/api/dashboard/workspace?collection=executions')).status, 200);
  assert.deepEqual([reads, given], [1, [true]]);
  // 자료를 재사용하는 요청은 OS 조회 없이 시작하고, 카드 본문이 달라진 것을 보고 한 번 새로 수집한다.
  const body = '# 새 원문\n## Why\n현재 목적';
  fs.writeFileSync(path.join(home, 'cards', 'demo', 'card-1', 'card.md'), body);
  const detail = await request(port, DETAIL);
  assert.deepEqual([detail.status, JSON.parse(detail.body).instructions.body], [200, body]);
  assert.deepEqual([reads, given], [2, [true, true]], '다시 수집도 비동기로 읽은 값을 받는다(동기 조회 없음)');
});

test('1121 요청 뒤의 미리 수집도 늦은 tmux를 기다리는 동안 다른 요청을 막지 않는다', needsSocket, async t => {
  const bins = stage(t), {home} = bins, {readWallOs} = createDashboardReaders(home);
  // 미리 수집의 예약만 가짜 시계에 둔다. 실제 시계면 첫 요청의 답과 아래 reset 사이가 warmAfterMs를 넘을 때
  // 미리 수집이 reset 전에 지나가 세지 못했다(2026-12-31 main CI). tmux와 서버는 실제로 돈다.
  t.mock.timers.enable({apis: ['setTimeout']});
  const loader = createWallSnapshotLoader(null, {summaryBodies: true, readOs: readWallOs});
  const port = await opened(t, createWallServer(loader, {home, cacheSec: 10, warmAfterMs: 300, gui: true})
    .listen(0, '127.0.0.1'));
  await request(port, STATUS);
  bins.set({tmux: 'slow'});bins.reset();
  t.mock.timers.tick(300);
  // 시계 대신 순서로 본다: 가벼운 요청의 답이 왔을 때 미리 수집의 tmux가 아직 돌고 있어야 한다. 막히면 tmux가 끝난 뒤에야 온다.
  for (let i = 0; i < 200 && !bins.count('tmux'); i++) await pause(20);
  assert.equal(bins.count('tmux'), 1, '미리 수집이 시작됐다');
  await request(port, OTHER);
  assert.equal(bins.count('tmux-end'), 0, '늦은 tmux가 끝나기 전에 가벼운 요청이 답했다');
  await pause(SLOW_MS + 300);
  await request(port, STATUS);
  assert.equal(bins.count('tmux'), 1, '다음 요청은 미리 수집한 자료를 쓴다');
});
