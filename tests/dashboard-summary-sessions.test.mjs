// Why: 대시보드 요약이 tmux 세션 목록 조회 실패를 '세션 없음'으로 읽어, 비서가 살아 있어도 '꺼져 있습니다'와 켜기 버튼을
// 보였다. 그 조회가 도는 동안 같은 서버의 다른 요청도 멈췄다. 실제 판독기·서버에 가짜 tmux만 끼워 본다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {dashboardFixture} from './helpers/dashboard-fixture.mjs';
import {createDashboardReaders, prewarmDashboard} from '../src/commands/tree-wall.mjs';
import {createDashboardSummaryReader} from '../src/dashboard-summary-reader.mjs';
import {createWallServer} from '../src/wall.mjs';

const isolatedSocket = process.env.KADAN_SOCKET && process.env.KADAN_SOCKET !== 'kadan';
const needsSocket = {skip: isolatedSocket ? false : '격리 KADAN_SOCKET 없음(node tests/run.mjs로 실행)'};
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

// list-sessions의 답을 파일로 바꾸는 가짜 tmux. 실제 tmux는 부르지 않는다.
function fakeTmux(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-summary-tmux-'));
  const modeFile = path.join(dir, 'mode'), old = process.env.PATH;
  fs.writeFileSync(path.join(dir, 'tmux'), `#!/bin/sh
case "$*" in *list-sessions*) ;; *) exit 1;; esac
case "$(cat '${modeFile}')" in
  alive) printf 'kadan-비서\\t0\\t1700000000\\t4242\\n'; exit 0;;
  slow) sleep 2; printf 'kadan-비서\\t0\\t1700000000\\t4242\\n'; exit 0;;
  other) printf 'kadan-작업자\\t0\\t1700000000\\t4243\\n'; exit 0;;
  no-server) echo 'no server running on /tmp/fake-socket' >&2; exit 1;;
  no-socket) echo 'error connecting to /tmp/fake-socket (No such file or directory)' >&2; exit 1;;
  denied) echo 'error connecting to /tmp/fake-socket (Permission denied)' >&2; exit 1;;
  refused) echo 'error connecting to /tmp/fake-socket (Connection refused)' >&2; exit 1;;
  *) echo 'server exited unexpectedly' >&2; exit 1;;
esac
`, {mode: 0o755});
  process.env.PATH = `${dir}${path.delimiter}${old}`;
  t.after(() => { process.env.PATH = old; });
  return mode => fs.writeFileSync(modeFile, mode);
}
function request(port, url) {
  return new Promise((resolve, reject) => {
    http.get({host: '127.0.0.1', port, path: url, agent: false}, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({status: res.statusCode, body, at: performance.now()}));
    }).on('error', reject);
  });
}
async function serve(t, home, options) {
  const server = createWallServer(() => { throw new Error('화면 수집을 불렀음'); },
    {home, warmAfterMs: 0, gui: true, ...options});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close();server.closeAllConnections(); });
  assert.notEqual(server.address().port, 8790);
  return server.address().port;
}

test('요약의 비서 칸: 살아 있으면 true, tmux가 부재를 확정하면 false, 그 밖의 조회 실패는 모름(null)과 오류다',
  needsSocket, async t => {
    const f = dashboardFixture({count: 2}), mode = fakeTmux(t);
    mode('alive');
    const port = await serve(t, f.home, createDashboardReaders(f.home, {sessionWaitMs: 10_000}));
    for (const [name, secretary] of [['alive', true], ['other', false], ['no-server', false], ['no-socket', false],
      ['denied', null], ['refused', null], ['broken', null], ['alive', true]]) {
      mode(name);
      const res = await request(port, '/api/dashboard/summary');
      assert.equal(res.status, 200, name);
      const body = JSON.parse(res.body);
      assert.equal(body.secretary, secretary, name);
      assert.equal(body.errors.some(line => /생존 못 읽음/.test(line)), secretary === null, `${name}: ${body.errors}`);
      assert.equal(body.counts.executions, 2, `${name}: 다른 숫자는 그대로 나온다`);
    }
  });

test('요약의 세션 조회가 대기 한도를 넘으면 꺼짐이 아니라 모름이고 한도 안에 답한다', needsSocket, async t => {
  const f = dashboardFixture({count: 2}), mode = fakeTmux(t);
  const {loadSummary} = createDashboardReaders(f.home, {sessionWaitMs: 200});
  // 진행 중인 세션 조회는 판독기끼리 같이 쓴다. 한도가 긴 판독기로 끝까지 기다려, 앞 조회의 늦은 답이 다음 조회나
  // 다음 시험에 섞이지 않게 한다. 가짜 tmux가 뜨는 데만 200ms를 넘길 수 있어 준비 조회도 이것으로 한다.
  const {loadSummary: settle} = createDashboardReaders(f.home, {sessionWaitMs: 10_000});
  mode('alive');
  await settle();
  mode('slow');
  const from = performance.now();
  const out = await loadSummary(), took = performance.now() - from;
  const late = await settle(), waited = performance.now() - from;
  mode('no-server');
  const next = await settle();
  assert.equal(out.secretary, null);
  assert.match(out.errors.join('\n'), /생존 못 읽음.*시간 초과/);
  assert.ok(took < 1800, 'tmux가 끝날 때까지(2초) 기다리지 않는다');
  assert.equal(late.secretary, true, '한도를 넘긴 그 조회에 합류해 늦은 답을 받는다');
  assert.ok(waited >= 1900, `늦은 조회가 끝난 뒤에 다음으로 간다: ${Math.round(waited)}ms`);
  assert.equal(next.secretary, false, '앞 조회의 늦은 답이 섞이지 않는다');
});

test('tmux가 늦는 동안에도 같은 서버의 다른 요청이 요약보다 먼저 답한다', needsSocket, async t => {
  const f = dashboardFixture({count: 2}), mode = fakeTmux(t);
  mode('alive');
  const port = await serve(t, f.home, createDashboardReaders(f.home, {sessionWaitMs: 10_000}));
  // 첫 조회 비용(조회 캐시 만들기)을 먼저 치러 지연이 tmux에서만 나오게 한다.
  await request(port, '/api/dashboard/summary');
  await request(port, '/api/dashboard/decisions');
  mode('slow');
  const from = performance.now();
  const summary = request(port, '/api/dashboard/summary');
  await pause(100);
  const other = await request(port, '/api/dashboard/decisions');
  const done = await summary;
  assert.deepEqual([other.status, done.status], [200, 200]);
  assert.equal(JSON.parse(done.body).secretary, true);
  t.diagnostic(`결정 목록 ${Math.round(other.at - from)}ms, 요약 ${Math.round(done.at - from)}ms (tmux 지연 2000ms)`);
  assert.ok(done.at - from >= 1900, '요약은 늦은 tmux를 기다렸다');
  assert.ok(other.at - from < 1500, `결정 목록이 막히지 않는다: ${Math.round(other.at - from)}ms`);
});

test('요약 판독기: 세션 목록이 Promise면 Promise, 배열이면 바로 값을 주고 두 값은 같다', async () => {
  const f = dashboardFixture({count: 2}), list = [{session: 'kadan-비서', alive: true, pid: 3}], now = () => 1;
  const plain = createDashboardSummaryReader(f.home, {listSessions: () => list, now})();
  assert.equal(plain.secretary, true);
  const pending = createDashboardSummaryReader(f.home, {listSessions: async () => list, now})();
  assert.equal(typeof pending.then, 'function');
  assert.deepEqual(await pending, plain);
  const failed = await createDashboardSummaryReader(f.home,
    {listSessions: async () => { throw new Error('조회 실패'); }, now})();
  assert.equal(failed.secretary, null);
  assert.match(failed.errors.join('\n'), /생존 못 읽음.*조회 실패/);
});

test('겹친 요약 요청: 앞 요청이 세션을 기다리는 동안 자료가 바뀌어도 각 요청은 자기가 읽은 숫자로 답한다', async () => {
  const f = dashboardFixture({count: 2}), gates = [];
  let cards = [{key: 'demo/a'}];
  const read = createDashboardSummaryReader(f.home, {readCards: () => cards, readWorks: () => [],
    listSessions: () => new Promise(resolve => gates.push(resolve))});
  const first = read();
  cards = [{key: 'demo/a'}, {key: 'demo/b'}];
  const second = read();
  gates[1]([]);gates[0]([]);
  assert.deepEqual([(await first).counts.executions, (await second).counts.executions], [1, 2]);
});

test('시작 예열: 비동기 요약도 끝난 뒤의 시간을 재고, 실패는 기록만 하고 거절을 흘리지 않는다', async () => {
  let now = 100;
  const ok = await prewarmDashboard(async () => { await pause(1);now += 42; },
    {clock: () => now, log: () => assert.fail('로그 없음')});
  assert.deepEqual(ok, {ok: true, ms: 42});
  const logs = [];
  const bad = await prewarmDashboard(async () => { throw new Error('이력 손상'); }, {log: m => logs.push(m)});
  assert.deepEqual([bad.ok, bad.error], [false, '이력 손상']);
  assert.match(logs.join('\n'), /예열 실패.*이력 손상/);
});
