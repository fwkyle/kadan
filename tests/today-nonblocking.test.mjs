// Why: 오늘 패널이 tmux 세션 목록과 감시기 프로세스 목록(ps)을 동기로 읽어, 둘 중 하나가 늦으면 같은 대시보드 서버의
// 다른 요청까지 멈췄다. ps에는 시간 제한도 없었다. 요청을 시작한 뒤 막 쓰인 감시 주기 기록은 앞날로 걸러져 감시기가
// '시작 중'·'모름'으로 깜빡였다. 실제 판독기·서버에 가짜 tmux·ps만 끼워 본다(운영 홈·소켓·포트는 쓰지 않는다).
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {dashboardFixture} from './helpers/dashboard-fixture.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {createDashboardTodayReader} from '../src/dashboard-today.mjs';
import {createDashboardReaders, runAsync} from '../src/commands/tree-wall.mjs';
import * as overview from '../src/watch-overview.mjs';
import {watchProcessName} from '../src/watch-system.mjs';
import {createWallServer} from '../src/wall.mjs';

const {readWatchProcesses} = overview;
const isolatedSocket = process.env.KADAN_SOCKET && process.env.KADAN_SOCKET !== 'kadan';
const needsSocket = {skip: isolatedSocket ? false : '격리 KADAN_SOCKET 없음(node tests/run.mjs로 실행)'};
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const tmp = name => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `kadan-today-nb-${name}-`)));
const TODAY = '/api/dashboard/today?scope=all', WORK = '/api/dashboard/today-work?work=demo%2Fdashboard';
const OTHER = '/api/dashboard/decisions';
const urlOf = route => new URL(`http://localhost${route}`);
const HOUR = 3_600_000, WATCH = 'kadan-watch:fixture-0123456789abcdef';
const PS_LINE = `4321 Thu Jan  1 00:00:00 2026 ${WATCH}`;

function makeHome() {
  const home = tmp('home');
  createDatabase(home);
  writeStorageMarker(home, 'sqlite');
  return home;
}
const cycle = (home, t, pid = 4321) =>
  appendLedger({kind: 'watch-cycle', by: 'watch', pid, ok: true, t: new Date(t).toISOString()}, home);

// 답을 파일로 바꾸는 가짜 tmux·ps. 부른 횟수는 기록 파일로 센다. 느린 답은 2초 뒤에 온다.
function fakeBins(t, home) {
  const dir = tmp('bin'), log = path.join(dir, 'calls.log'), old = process.env.PATH;
  const modeOf = name => path.join(dir, `${name}.mode`);
  const session = "printf 'kadan-비서\\t0\\t1700000000\\t4242\\n'";
  fs.writeFileSync(path.join(dir, 'tmux'), `#!/bin/sh
case "$*" in *list-sessions*) ;; *) exit 1;; esac
echo tmux >> '${log}'
case "$(cat '${modeOf('tmux')}')" in
  ok) ${session}; exit 0;;
  slow) sleep 2; ${session}; exit 0;;
  missing) echo 'no server running on /tmp/fake-socket' >&2; exit 1;;
  *) echo 'server exited unexpectedly' >&2; exit 1;;
esac
`, {mode: 0o755});
  const line = `echo ' 4321 Thu Jan  1 00:00:00 2026 ${watchProcessName(home)}'`;
  fs.writeFileSync(path.join(dir, 'ps'), `#!/bin/sh
echo ps >> '${log}'
case "$(cat '${modeOf('ps')}')" in
  ok) ${line}; exit 0;;
  slow) sleep 2; ${line}; exit 0;;
  hang) exec sleep 30;;
  *) exit 1;;
esac
`, {mode: 0o755});
  process.env.PATH = `${dir}${path.delimiter}${old}`;
  t.after(() => { process.env.PATH = old; });
  const set = modes => { for (const [name, mode] of Object.entries(modes)) fs.writeFileSync(modeOf(name), mode); };
  const reset = () => fs.writeFileSync(log, '');
  set({tmux: 'ok', ps: 'ok'});reset();
  return {set, reset,
    count: name => fs.readFileSync(log, 'utf8').split('\n').filter(item => item === name).length};
}
function request(port, route) {
  return new Promise((resolve, reject) => {
    http.get({host: '127.0.0.1', port, path: route, agent: false}, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({status: res.statusCode, body, at: performance.now()}));
    }).on('error', reject);
  });
}
// 격리 홈의 quickstart.json에는 열었다 닫은 빈 포트를 적는다. 두 포트 모두 운영 대시보드(8790)가 아님을 단언한다.
async function serve(t, home, readers) {
  const closed = await new Promise(resolve => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const {port} = probe.address();
      probe.close(() => resolve(port));
    });
  });
  fs.writeFileSync(path.join(home, 'quickstart.json'), JSON.stringify({port: closed}));
  assert.notEqual(JSON.parse(fs.readFileSync(path.join(home, 'quickstart.json'), 'utf8')).port, 8790);
  const server = createWallServer(() => { throw new Error('화면 수집을 불렀음'); },
    {home, warmAfterMs: 0, gui: true, ...readers});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close();server.closeAllConnections(); });
  const {address, port} = server.address();
  assert.equal(address, '127.0.0.1');
  assert.notEqual(port, 8790);
  return port;
}
// 느린 요청을 먼저 보내고 0.1초 뒤 다른 요청을 보낸다. 앞의 것이 이벤트 루프를 막으면 뒤의 것도 늦는다.
async function race(t, port, route) {
  const from = performance.now(), slow = request(port, route);
  await pause(100);
  const other = await request(port, OTHER), done = await slow;
  assert.deepEqual([other.status, done.status], [200, 200], done.body.slice(0, 200));
  const [otherMs, slowMs] = [other.at - from, done.at - from].map(Math.round);
  t.diagnostic(`${route}: 결정 목록 ${otherMs}ms, 느린 요청 ${slowMs}ms`);
  assert.ok(otherMs < 1500, `결정 목록이 막히지 않는다: ${otherMs}ms`);
  return {body: JSON.parse(done.body), slowMs};
}

// ── 955 ──
test('955 요청을 시작한 뒤 원장을 읽기 전에 쓰인 감시 주기 기록도 정상으로 읽는다', () => {
  for (const [startedAgo, label] of [[60_000, '방금 띄운 감시기'], [HOUR, '한 시간 전에 띄운 감시기']]) {
    const home = makeHome();
    let clock = Date.now(), appended = false;
    // 첫 시각 조회 직후에 감시기가 기록을 남기고, 그 뒤의 시각은 기록보다 늦다.
    const now = () => {
      const value = clock;
      if (!appended) { appended = true;cycle(home, clock + 5);clock += 10; }
      return value;
    };
    const processes = [{pid: 4321, startedAt: new Date(clock - startedAgo).toISOString()}];
    const read = createDashboardTodayReader(home, {now, listSessions: () => [], readWatchProcesses: () => processes});
    assert.equal(read(urlOf(TODAY)).system.watch.state, 'ok', label);
  }
});

test('955 시각이 정말 앞날인 주기 기록은 지금처럼 쓰지 않는다', () => {
  const home = makeHome(), time = Date.now();
  cycle(home, time + 60_000);
  const read = createDashboardTodayReader(home, {now: () => time, listSessions: () => [],
    readWatchProcesses: () => [{pid: 4321, startedAt: new Date(time - HOUR).toISOString()}]});
  assert.equal(read(urlOf(TODAY)).system.watch.state, 'unknown');
});

// ── 956 동기 조회 ──
test('956 감시기 프로세스 조회: 시간 제한이 있고, 시간 초과·신호·오류·비0 종료는 빈 목록이 아니라 조회 실패다', () => {
  let options = null;
  assert.deepEqual(readWatchProcesses((_cmd, _args, given) => { options = given;return {status: 0, stdout: PS_LINE}; },
    WATCH).map(p => p.pid), [4321]);
  assert.ok(options.timeout > 0 && options.timeout <= 10_000, `시간 제한: ${options.timeout}`);
  const late = Object.assign(new Error('spawnSync ps ETIMEDOUT'), {code: 'ETIMEDOUT'});
  for (const [name, result] of Object.entries({
    '시간 초과': {status: null, signal: 'SIGKILL', stdout: '', error: late},
    '시간 초과를 가로채 0으로 끝남': {status: 0, signal: null, stdout: '', error: late},
    '신호로 끝남': {status: null, signal: 'SIGTERM', stdout: ''},
    '비0 종료': {status: 1, signal: null, stdout: ''},
    '실행 실패': {status: null, stdout: null, error: new Error('spawnSync ps ENOENT')},
  })) assert.throws(() => readWatchProcesses(() => result, WATCH), /프로세스 목록 조회 실패/, name);
});

test('956 멈춘 ps(종료 신호 무시)도 제한 시간에 끊고 조회 실패로 던진다', t => {
  const dir = tmp('ps'), old = process.env.PATH;
  fs.writeFileSync(path.join(dir, 'ps'), '#!/bin/sh\ntrap "" TERM\nsleep 3\n', {mode: 0o755});
  process.env.PATH = `${dir}${path.delimiter}${old}`;
  t.after(() => { process.env.PATH = old; });
  let limit = null;
  const quick = (cmd, args, options) => {
    limit = options.timeout;
    return spawnSync(cmd, args, {...options, ...(limit ? {timeout: 300} : {})});
  };
  const from = performance.now();
  let failure = null;
  try { readWatchProcesses(quick, WATCH); } catch (error) { failure = error; }
  const took = performance.now() - from;
  assert.ok(limit > 0, '제한 시간을 넘긴다');
  assert.match(failure?.message ?? '던지지 않음', /프로세스 목록 조회 실패/);
  assert.ok(took < 2000, `ps가 끝날 때까지(3초) 기다리지 않는다: ${Math.round(took)}ms`);
});

// ── 956 비동기 조회(오늘 패널 전용) ──
test('956 비동기 감시 프로세스 목록: 겹친 요청은 한 번을 같이 쓰고, 성공은 15초 재사용하고, 실패는 저장하지 않는다', async () => {
  let clock = 0, result = {status: 0, stdout: PS_LINE};
  const calls = [];
  const run = async (cmd, args, options) => { calls.push({cmd, args, options});return result; };
  const read = overview.createAsyncWatchProcesses({run, now: () => clock, ttlMs: 15_000});
  const [a, b] = await Promise.all([read(WATCH), read(WATCH)]);
  assert.deepEqual([a.map(p => p.pid), b.map(p => p.pid), calls.length], [[4321], [4321], 1]);
  assert.equal(calls[0].cmd, 'ps');
  assert.ok(calls[0].options.timeout > 0);
  assert.deepEqual([calls[0].options.maxBuffer, calls[0].options.env.TZ], [16 << 20, 'UTC']);
  clock = 14_999;await read(WATCH);
  assert.equal(calls.length, 1, '15초 안에는 다시 부르지 않는다');
  // 이름이 다른 감시기는 앞 값도, 진행 중인 조회도 같이 쓰지 않는다.
  const [other, mine] = await Promise.all([read('kadan-watch:other-0123456789abcdef'), read(WATCH)]);
  assert.deepEqual([other, mine.map(p => p.pid), calls.length], [[], [4321], 2]);
  clock = 60_000;
  for (const bad of [{status: null, signal: 'SIGKILL', stdout: ''}, {status: null, stdout: '', signal: null},
    {status: 1, stdout: ''}]) {
    result = bad;
    const before = calls.length;
    await assert.rejects(read(WATCH), /프로세스 목록 조회 실패/);
    assert.equal(calls.length, before + 1, '실패를 저장하지 않아 매번 다시 읽는다');
  }
  result = {status: 0, stdout: PS_LINE};
  assert.deepEqual((await read(WATCH)).map(p => p.pid), [4321]);
  const before = calls.length;
  clock = 50_000;await read(WATCH);
  assert.equal(calls.length, before + 1, '시계가 뒤로 가면 재사용하지 않는다');
});

test('956 비동기 조회도 멈춘 ps를 제한 시간에 끊고 조회 실패로 거절한다', async t => {
  const dir = tmp('ps-async'), old = process.env.PATH;
  fs.writeFileSync(path.join(dir, 'ps'), '#!/bin/sh\ntrap "" TERM\nsleep 3\n', {mode: 0o755});
  process.env.PATH = `${dir}${path.delimiter}${old}`;
  t.after(() => { process.env.PATH = old; });
  const read = overview.createAsyncWatchProcesses({
    run: (cmd, args, options) => runAsync(cmd, args, {...options, timeout: 300})});
  const from = performance.now();
  await assert.rejects(read(WATCH), /프로세스 목록 조회 실패/);
  const took = performance.now() - from;
  assert.ok(took < 2000, `ps가 끝날 때까지(3초) 기다리지 않는다: ${Math.round(took)}ms`);
});

// ── 956·957 격리 서버 실물 ──
function stage(t) {
  const {home} = dashboardFixture({count: 2}), bins = fakeBins(t, home);
  cycle(home, Date.now() - 1000);
  return {home, bins};
}
test('956 ps가 늦는 동안에도 같은 서버의 다른 요청이 먼저 답하고, 받은 목록은 15초 재사용한다', needsSocket, async t => {
  const {home, bins} = stage(t);
  // 첫 조회 비용(조회 캐시 만들기)을 먼저 치러 지연이 ps에서만 나오게 한다.
  bins.set({ps: 'fail'});
  const port = await serve(t, home, createDashboardReaders(home, {sessionWaitMs: 10_000}));
  await request(port, TODAY);await request(port, OTHER);
  bins.set({ps: 'slow'});bins.reset();
  const {body, slowMs} = await race(t, port, TODAY);
  assert.ok(slowMs >= 1900, `오늘 패널은 늦은 ps를 기다렸다: ${slowMs}ms`);
  assert.equal(body.system.watch.state, 'ok');
  assert.equal(bins.count('ps'), 1);
  const again = JSON.parse((await request(port, TODAY)).body);
  assert.deepEqual([again.system.watch.state, bins.count('ps')], ['ok', 1], '다음 조회는 ps를 다시 부르지 않는다');
});

test('956 ps가 실패하거나 제한 시간을 넘기면 감시기는 꺼짐이 아니라 모름이고, 다음 조회에서 다시 읽는다',
  needsSocket, async t => {
    const {home, bins} = stage(t);
    const port = await serve(t, home, createDashboardReaders(home, {sessionWaitMs: 10_000}));
    // 감시기 세션도 없다: ps를 못 읽은 것이 '넘기지 않음'으로 새면 세션 이름으로 '꺼짐'이 나온다.
    bins.set({ps: 'fail'});
    await request(port, OTHER);
    assert.equal(JSON.parse((await request(port, TODAY)).body).system.watch.state, 'unknown');
    bins.set({ps: 'hang'});
    const {body, slowMs} = await race(t, port, TODAY);
    assert.equal(body.system.watch.state, 'unknown');
    assert.ok(slowMs < 9000, `멈춘 ps를 제한 시간에 끊는다: ${slowMs}ms`);
    bins.set({ps: 'ok'});
    assert.equal(JSON.parse((await request(port, TODAY)).body).system.watch.state, 'ok');
  });

test('957 tmux가 늦는 동안에도 목록·업무 창구가 같은 서버의 다른 요청을 막지 않는다', needsSocket, async t => {
  const {home, bins} = stage(t);
  const port = await serve(t, home, createDashboardReaders(home, {sessionWaitMs: 10_000}));
  for (const route of [TODAY, WORK, OTHER]) assert.equal((await request(port, route)).status, 200, route);
  bins.set({tmux: 'slow'});
  for (const route of [TODAY, WORK]) {
    bins.reset();
    const {body, slowMs} = await race(t, port, route);
    assert.ok(slowMs >= 1900, `${route}: 늦은 tmux를 기다렸다: ${slowMs}ms`);
    assert.equal(bins.count('tmux'), 1, `${route}: 세션 목록은 한 번`);
    if (route === TODAY) assert.equal(body.system.secretary.alive, true);
    else assert.equal(body.work.key, 'demo/dashboard');
  }
});

test('957 tmux 조회 실패·대기 한도 초과는 세션 0개가 아니라 모름이고, 서버 없음은 0개로 확인된 것이다',
  needsSocket, async t => {
    const {home, bins} = stage(t);
    const see = ({attention, system}) => [attention.stuck.count === null, system.secretary.alive];
    const {loadToday} = createDashboardReaders(home, {sessionWaitMs: 10_000});
    for (const [mode, expected] of [['ok', [false, true]], ['missing', [false, false]], ['broken', [true, null]],
      ['ok', [false, true]]]) {
      bins.set({tmux: mode});
      assert.deepEqual(see(await loadToday(urlOf(TODAY))), expected, mode);
    }
    bins.set({tmux: 'slow'});
    const from = performance.now();
    const late = await createDashboardReaders(home, {sessionWaitMs: 200}).loadToday(urlOf(TODAY));
    const took = performance.now() - from;
    assert.deepEqual(see(late), [true, null], '대기 한도 초과');
    assert.ok(took < 1800, `tmux가 끝날 때까지(2초) 기다리지 않는다: ${Math.round(took)}ms`);
    // 진행 중인 세션 조회를 끝까지 기다려 다음 시험에 섞이지 않게 한다.
    assert.deepEqual(see(await loadToday(urlOf(TODAY))), [false, true]);
  });

// ── 957 판독기 계약 ──
const bodyOf = ({collectedAt, ...rest}) => rest;
test('957 판독기: 동기로 넘기면 바로 값을, Promise로 넘기면 Promise를 주고 두 값은 같다', async t => {
  const {home} = dashboardFixture({count: 2}), time = Date.now() + 1000;
  cycle(home, time - 500);
  const sessions = [{session: 'kadan-비서', alive: true, pid: 3}];
  const processes = [{pid: 4321, startedAt: new Date(time - HOUR).toISOString()}];
  const reader = (listSessions, processList) => createDashboardTodayReader(home, {now: () => time, listSessions,
    readWatchProcesses: processList});
  const fail = () => { throw new Error('조회 실패'); };
  for (const [name, plain, pending] of [
    ['정상', reader(() => sessions, () => processes), reader(async () => sessions, async () => processes)],
    ['세션만 비동기', reader(() => sessions, () => processes), reader(async () => sessions, () => processes)],
    ['프로세스만 비동기', reader(() => sessions, () => processes), reader(() => sessions, async () => processes)],
    ['둘 다 실패', reader(fail, fail), reader(async () => fail(), async () => fail())],
  ]) {
    const value = plain(urlOf(TODAY)), later = pending(urlOf(TODAY));
    assert.equal(typeof value.then, 'undefined', name);
    assert.equal(typeof later.then, 'function', name);
    assert.deepEqual(await later, value, name);
    assert.equal(value.system.watch.state, name === '둘 다 실패' ? 'unknown' : 'ok', name);
    const work = plain.work(urlOf(WORK)), workLater = pending.work(urlOf(WORK));
    assert.equal(typeof work.then, 'undefined', name);
    assert.deepEqual(await workLater, work, name);
  }
  t.diagnostic('네 조합 × 두 창구');
});

test('957 세션 목록과 프로세스 목록은 함께 시작하고, 업무 창구는 프로세스 목록을 부르지 않는다', async () => {
  const {home} = dashboardFixture({count: 2}), started = [], gates = {};
  const gate = (name, value) => () => {
    started.push(name);
    return new Promise(resolve => { gates[name] = () => resolve(value); });
  };
  const read = createDashboardTodayReader(home, {listSessions: gate('세션', []), readWatchProcesses: gate('ps', [])});
  const list = read(urlOf(TODAY));
  assert.deepEqual(started.sort(), ['ps', '세션'], '한쪽을 기다리지 않고 둘 다 시작했다');
  gates.ps();gates['세션']();
  assert.equal((await list).system.watch.state, 'absent');
  started.length = 0;
  const work = read.work(urlOf(WORK));
  assert.deepEqual(started, ['세션']);
  gates['세션']();
  assert.equal((await work).work.key, 'demo/dashboard');
});

test('957 겹친 요청: 기다리는 동안 업무·원장·세션이 바뀌고 답이 뒤바뀌어 와도 각 응답은 한 시점의 자료다', async () => {
  const f = dashboardFixture({count: 2}), gates = [];
  const read = createDashboardTodayReader(f.home, {
    listSessions: () => new Promise((resolve, reject) => gates.push({resolve, reject}))});
  const fresh = sessions => createDashboardTodayReader(f.home, {listSessions: sessions});
  const alive = [{session: 'kadan-비서', alive: true, pid: 3}];
  const first = read(urlOf(TODAY)), firstWork = read.work(urlOf(WORK));
  const work = f.works.get('demo/dashboard');
  f.works.change(work.key, 'update', {progress: '첫 요청이 기다리는 동안 바뀐 기록'},
    {revision: work.revision, by: '감독', note: '시험'});
  appendLedger({kind: 'alert', id: 'nb-alert', role: '작업자', recipient: '감독', alertKind: 'stall',
    t: new Date().toISOString()}, f.home);
  const second = read(urlOf(TODAY)), broken = read(urlOf(TODAY));
  // 나중 요청이 먼저 끝난다. 그 사이의 실패한 조회도 다른 요청의 답을 흐리지 않는다.
  gates[3].reject(new Error('조회 실패'));gates[2].resolve(alive);
  const [late, unknown] = [await second, await broken];
  gates[0].resolve([]);gates[1].resolve([]);
  const [early, earlyWork] = [await first, await firstWork];
  assert.deepEqual(bodyOf(late), bodyOf(fresh(() => alive)(urlOf(TODAY))), '세션이 있는 답');
  assert.deepEqual(bodyOf(unknown), bodyOf(fresh(() => { throw new Error('모름'); })(urlOf(TODAY))), '조회 실패한 답');
  assert.deepEqual(bodyOf(early), bodyOf(fresh(() => [])(urlOf(TODAY))), '세션이 없는 답');
  assert.deepEqual(bodyOf(earlyWork), bodyOf(fresh(() => []).work(urlOf(WORK))), '업무 창구의 답');
  assert.deepEqual([late, unknown, early].map(body => body.system.secretary.alive), [true, null, false]);
});

test('957 저장소를 못 읽은 비동기 조회는 거절되고, 다음 조회는 처음부터 다시 읽어 답한다', async () => {
  const f = dashboardFixture({count: 2});
  let failing = true;
  const read = createDashboardTodayReader(f.home, {listSessions: async () => [],
    readWorks: () => { if (failing) throw new Error('업무 읽기 실패');return f.works.list(); }});
  await assert.rejects(read(urlOf(TODAY)), /업무 읽기 실패/);
  failing = false;
  assert.equal((await read(urlOf(TODAY))).system.secretary.alive, false);
  await assert.rejects(async () => read.work(urlOf('/api/dashboard/today-work?work=demo%2Fnone')),
    error => error.status === 404);
});
