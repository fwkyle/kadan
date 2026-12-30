import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {createWallServer} from '../src/wall.mjs';
import {dashboardData} from '../src/dashboard-api.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {createDatabase, writeStorageMarker, appendStream} from '../src/storage.mjs';
import {initSettings, setRole} from '../src/runner-settings.mjs';
import {DecisionStore} from '../src/decisions.mjs';
import {createRunnerSettingsHistory} from '../src/runner-settings-history.mjs';
import {wallCache} from '../src/wall-snapshot-cache.mjs';
import {TEAM, AUD, EMAIL, HOST, makeKey, sign} from './helpers/access-jwt-fixture.mjs';

// PR-A: runners·create·decisions는 공유 수집 없이 답하고, 수집을 쓰지 않는 조회는 미리 수집을 걸지 않는다.
const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-nosnap-cache-'));
process.env.KADAN_CODEX_MODELS_CACHE = path.join(cacheDir, 'models_cache.json');
fs.writeFileSync(process.env.KADAN_CODEX_MODELS_CACHE, JSON.stringify({models: [
  {slug: 'gpt-6-sol', supported_reasoning_levels: ['low', 'medium', 'high'].map(effort => ({effort}))},
  {slug: 'gpt-6-astra', supported_reasoning_levels: ['low', 'medium'].map(effort => ({effort}))}]}));

const emptySnapshot = () => ({center: null, centerError: null, collectedAt: new Date().toISOString(), entries: [], ledgerLines: 0, error: null, resources: null, tree: []});
const start = async server => { await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); return 'http://127.0.0.1:' + server.address().port; };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const sqliteHome = () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-nosnap-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite'); process.env.KADAN_HOME = home; wallCache.clear();
  fs.writeFileSync(path.join(home, 'agent-runners.json'), JSON.stringify({runners: [{id: 'codex', spawn: 'codex -p lite --model {model} -c model_reasoning_effort="{effort}"'}]}));
  return home;
};
const record = home => entry => appendLedger(entry, home);
// 설정을 만들고 runner-settings 사건을 count건(init 포함) 쌓는다.
function seedSettings(home, count) {
  initSettings(home, {by: 'kyle', reason: '시작', record: record(home)});
  for (let revision = 1; revision < count; revision++) {
    setRole(home, {role: 'worker', runner: 'codex', model: revision % 2 ? 'gpt-6-sol' : 'gpt-6-astra', effort: 'low', revision, by: 'kyle', reason: '변경 ' + revision, record: record(home)});
  }
}
// 이전 방식(공유 수집에서 거른 entries)으로 같은 화면을 만든다. 수집 시각만 다르다.
const oldWay = (home, url, extra = {}) => dashboardData({home, collectedAt: 'T', runtime: null, entries: readLedger(home), error: null, centerError: null, ...extra}, new URL('http://x' + url));
const same = value => JSON.parse(JSON.stringify(value, (key, v) => key === 'collectedAt' ? undefined : v));
const getJson = async (base, url) => { const r = await fetch(base + url); return {status: r.status, headers: r.headers, body: JSON.parse(await r.text())}; };
const never = counter => () => { counter.n++; throw new Error('공유 수집을 부르면 안 된다'); };

// 2026-11-20 운영 실측: 크롬이 화면을 열 때마다 찾는 /favicon.ico가 전체 수집 + 17MB 옛 화면 그리기로 떨어져 다른 요청을 6.6~24.7초 세웠다.
test('화면 빌드를 서빙할 때 파일 이름 꼴의 없는 주소(/favicon.ico 등)는 수집·옛 화면 그리기 없이 404로 끝나고 미리 수집도 걸지 않는다', async () => {
  const home = sqliteHome(); const loads = {n: 0};
  const server = createWallServer(never(loads), {home, cacheSec: 10, warmAfterMs: 20, gui: true});
  const base = await start(server);
  try {
    for (const url of ['/favicon.ico', '/runners.json', '/apple-touch-icon.png', '/robots.txt', '/.well-known/appspecific/com.chrome.devtools.json']) {
      const r = await fetch(base + url);
      assert.equal(r.status, 404, url);
      assert.equal(r.headers.get('content-type'), 'text/plain; charset=utf-8');
      assert.ok((await r.text()).length < 100, '옛 화면 HTML을 싣지 않는다');
    }
    assert.equal((await fetch(base + '/favicon.ico', {method: 'HEAD'})).status, 404);
    // 원래 있던 조회 주소는 그대로 답한다.
    assert.equal((await fetch(base + '/api/dashboard/runners')).status, 200);
    assert.equal((await fetch(base + '/runners/compare')).status, 200);
    await wait(150);
    assert.equal(loads.n, 0, '없는 주소는 공유 수집을 부르지 않는다');
  } finally { server.close(); }
});

test('재현: 화면 빌드를 서빙하지 않는 서버(옛 화면)는 같은 주소에 지금처럼 화면을 그린다 — 바뀐 것은 화면 빌드 서버뿐이다', async () => {
  const home = sqliteHome(); const loads = {n: 0};
  const server = createWallServer(() => { loads.n++; return emptySnapshot(); }, {home, cacheSec: 0});
  const base = await start(server);
  try {
    const r = await fetch(base + '/favicon.ico');
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/html/);
    assert.equal(loads.n, 1, '옛 화면은 수집 한 번을 한다(고치기 전 화면 빌드 서버도 이 길로 떨어졌다)');
  } finally { server.close(); }
});

test('runners·create·decisions는 공유 수집을 부르지 않고 1초 안에 200으로 답한다', async () => {
  const home = sqliteHome(); const loads = {n: 0};
  const server = createWallServer(never(loads), {home, cacheSec: 10, warmAfterMs: 20, gui: true});
  const base = await start(server);
  try {
    for (const url of ['/api/dashboard/runners', '/api/dashboard/create?kind=work', '/api/dashboard/decisions', '/api/dashboard/decisions?past=1&page=1', '/api/dashboard/decisions?id=none']) {
      const t0 = Date.now(); const r = await getJson(base, url);
      assert.equal(r.status, 200, url); assert.ok(Date.now() - t0 < 1000, url);
      assert.equal(r.headers.get('cache-control'), 'no-store'); assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    }
    await wait(150);
    assert.equal(loads.n, 0, '세 주소는 공유 수집을 한 번도 부르지 않고 미리 수집도 걸지 않는다');
  } finally { server.close(); }
});

test('전후 본문이 같다: 설정 없음·설정 있음(변경 이력 10건 초과)·결정 목록·한 건·지난 결정', async () => {
  for (const events of [0, 14]) {
    const home = sqliteHome(); if (events) seedSettings(home, events);
    const decisions = new DecisionStore(home).list();
    const server = createWallServer(never({n: 0}), {home, cacheSec: 10, gui: true});
    const base = await start(server);
    try {
      for (const url of ['/api/dashboard/runners', '/api/dashboard/create?kind=work', '/api/dashboard/create?kind=card', '/api/dashboard/decisions', '/api/dashboard/decisions?past=1&page=1', '/api/dashboard/decisions?id=none']) {
        const r = await getJson(base, url);
        const extra = url.includes('decisions') ? {decisions, decisionError: null} : {};
        assert.deepEqual(same(r.body), same(oldWay(home, url, extra)), `${events}건 ${url}`);
      }
      if (events) {
        const body = (await getJson(base, '/api/dashboard/runners')).body;
        assert.equal(body.history.length, 10, '변경 이력은 최근 10건');
        assert.ok(body.history.every(e => e.kind === 'runner-settings' && !('_ledgerOrder' in e)));
        assert.ok(body.history[0].revision > body.history.at(-1).revision, '최근 것이 앞');
      }
    } finally { server.close(); }
  }
});

test('변경 이력은 새로 덧붙인 사건을 다음 호출에 이어 읽고, 처음 10건과 이어 읽은 결과가 전체 읽기와 같다 (같은 프로세스에서 덧붙임)', () => {
  const home = sqliteHome(); seedSettings(home, 12);
  const read = createRunnerSettingsHistory(home);
  const expected = () => readLedger(home).filter(e => e.kind === 'runner-settings').slice(-10);
  assert.deepEqual(read(), expected());
  assert.deepEqual(read(), expected(), '바뀐 게 없을 때 같은 결과');
  setRole(home, {role: 'worker', runner: 'codex', model: 'gpt-6-sol', effort: 'high', revision: 12, by: 'kyle', reason: '새 사건', record: record(home)});
  appendLedger({kind: 'alert', alertKind: 'x', level: 'info', by: 'watch'}, home); // 종류가 다른 사건은 섞이지 않는다
  assert.deepEqual(read(), expected());
  assert.equal(read().at(-1).reason, '새 사건');
  assert.deepEqual(createRunnerSettingsHistory(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-nosnap-none-')))(), [], '저장소가 없는 홈은 빈 목록');
});

test('decisions 읽기 오류는 지금과 같은 decisionError 모양으로 돌려준다', async () => {
  const home = sqliteHome();
  const original = DecisionStore.prototype.readList;
  DecisionStore.prototype.readList = function () { throw new Error('결정 기록 손상 시험'); };
  const server = createWallServer(never({n: 0}), {home, cacheSec: 10, gui: true});
  const base = await start(server);
  try {
    // 이전 방식: 수집 쪽이 decisionError를 싣고 decisionsData가 그 메시지로 던지면 서버 바깥 catch가 503 글로 돌려줬다. 지금도 같은 상태코드·글·헤더다.
    assert.throws(() => oldWay(home, '/api/dashboard/decisions', {decisions: [], decisionError: '결정 기록 손상 시험'}), /결정 기록 손상 시험/);
    const r = await fetch(base + '/api/dashboard/decisions');
    assert.equal(r.status, 503);
    assert.equal(await r.text(), '저장소 확인 불가: 결정 기록 손상 시험');
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal(r.headers.get('content-type'), 'text/plain; charset=utf-8');
  } finally { DecisionStore.prototype.readList = original; server.close(); }
});

// 서버의 미리 수집 예약만 지연값(WARM_MS)으로 가려 붙잡고, 시험이 fire할 때 울린다. 다른 타이머(fetch가 쓰는 것 등)는 그대로다.
// 실제 40ms 타이머는 바쁜 기기에서 단언보다 먼저 울렸다(KDN-TODO-518). "걸지 않는다"는 시간을 기다려 보지 않고,
// 응답이 끝날 때마다 잡힌 예약이 0개인 것으로 본다(예약은 응답보다 먼저 걸린다).
const WARM_MS = 7_654_321;
function holdWarm(t) {
  const booked = new Set(), set = globalThis.setTimeout, clear = globalThis.clearTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms !== WARM_MS) return set(fn, ms, ...args);
    const timer = {fn};booked.add(timer);return timer;
  });
  t.mock.method(globalThis, 'clearTimeout', timer => { if (!booked.delete(timer)) clear(timer); });
  return {timers: () => [...booked], fire: async () => {
    assert.equal(booked.size, 1);
    const [timer] = booked;booked.delete(timer);await timer.fn();
  }};
}
test('수집을 쓰지 않는 조회는 미리 수집을 걸지 않고, 공유 수집으로 답하는 조회는 적중이어도 건다', async t => {
  const warm = holdWarm(t);
  const home = sqliteHome(); let loads = 0;
  const server = createWallServer(() => { loads++; return emptySnapshot(); }, {home, cacheSec: 10, warmAfterMs: WARM_MS, gui: true});
  const base = await start(server);
  try {
    for (const url of ['/runners/compare', '/runners/compare-report', '/api/autopilot/repos', '/api/operations-flow', '/api/dashboard/runners', '/api/dashboard/create', '/api/dashboard/decisions']) {
      await (await fetch(base + url)).text();
      assert.equal(warm.timers().length, 0, url + '는 미리 수집을 걸지 않는다');
    }
    assert.equal(loads, 0, '수집을 쓰지 않는 조회는 미리 수집을 걸지 않는다');
    await (await fetch(base + '/api/cards')).text(); assert.equal(loads, 1);
    await warm.fire();
    assert.equal(loads, 2, '공유 수집으로 답하는 조회는 미리 수집을 건다');
  } finally { server.close(); }
});

test('응답 캐시 적중도 미리 수집을 다시 건다(공유 수집으로 나온 응답)', async t => {
  const warm = holdWarm(t);
  const home = sqliteHome(); let loads = 0;
  const server = createWallServer(() => { loads++; return emptySnapshot(); }, {home, cacheSec: 10, now: () => 0, warmAfterMs: WARM_MS, gui: true});
  const base = await start(server);
  try {
    await (await fetch(base + '/api/cards')).text(); assert.equal(loads, 1);
    const [first] = warm.timers(); assert.ok(first, '첫 요청이 예약을 건다');
    const hit = await fetch(base + '/api/cards'); await hit.text(); assert.equal(hit.headers.get('x-kadan-cache'), 'hit');
    assert.equal(warm.timers().length, 1, '앞 예약을 거두고 하나만 남긴다');
    assert.notEqual(warm.timers()[0], first, '적중이 예약을 다시 걸었다');
    assert.equal(loads, 1, '적중은 수집하지 않는다');
    await warm.fire();
    assert.equal(loads, 2);
  } finally { server.close(); }
});

test('?fresh=1은 세 주소에서도 응답 캐시와 공유 수집을 비우고, fresh 없는 조회는 비우지 않는다', async () => {
  const home = sqliteHome(); let loads = 0;
  const server = createWallServer(() => { loads++; return emptySnapshot(); }, {home, cacheSec: 30, warmAfterMs: 3_600_000, gui: true});
  const base = await start(server);
  try {
    await (await fetch(base + '/api/cards')).text(); assert.equal(loads, 1);
    await (await fetch(base + '/api/dashboard/runners')).text();
    await (await fetch(base + '/api/cards')).text(); assert.equal(loads, 1, 'fresh 없는 runners는 수집을 비우지 않는다');
    for (const url of ['/api/dashboard/runners?fresh=1', '/api/dashboard/create?fresh=1', '/api/dashboard/decisions?fresh=1']) {
      await (await fetch(base + '/api/cards')).text();
      const before = loads;
      await (await fetch(base + url)).text();
      await (await fetch(base + '/api/cards')).text();
      assert.equal(loads, before + 1, url + ' 뒤 다음 수집 조회는 새로 읽는다');
    }
  } finally { server.close(); }
});

test('원격·교차 출처 판정은 세 주소에서 그대로다(POST 405, 교차 사이트 403, 원격 설정 꺼짐이면 외부 Host 403)', async () => {
  const home = sqliteHome();
  const server = createWallServer(never({n: 0}), {home, cacheSec: 0, gui: true});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const call = (method, url, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, method, path: url, headers: {host: `127.0.0.1:${port}`, ...headers}}, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject); req.end();
  });
  try {
    for (const url of ['/api/dashboard/runners', '/api/dashboard/create', '/api/dashboard/decisions']) {
      assert.equal(await call('POST', url), 405, url + ' POST');
      assert.equal(await call('GET', url, {'sec-fetch-site': 'cross-site'}), 403, url + ' 교차 사이트');
      assert.equal(await call('GET', url, {origin: 'https://evil.example'}), 403, url + ' 다른 출처');
      assert.equal(await call('GET', url, {host: HOST}), 403, url + ' 외부 Host(원격 꺼짐)');
      assert.equal(await call('GET', url), 200, url);
    }
  } finally { server.close(); }
});

test('원격이 켜진 서버에서 세 주소는 Access 토큰 없는 외부 Host를 거부한다', async () => {
  const key = makeKey();
  const certs = http.createServer((request, response) => { response.writeHead(200, {'content-type': 'application/json'}); response.end(JSON.stringify({keys: [key.jwk]})); });
  await new Promise(resolve => certs.listen(0, '127.0.0.1', resolve));
  const home = sqliteHome();
  const server = createWallServer(never({n: 0}), {home, cacheSec: 0, gui: true, remote: {host: HOST, team: TEAM, aud: AUD, email: EMAIL},
    remoteOptions: {certsUrl: `http://127.0.0.1:${certs.address().port}/cdn-cgi/access/certs`}});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const call = (url, headers) => new Promise((resolve, reject) => {
    http.get({host: '127.0.0.1', port, path: url, headers}, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', reject);
  });
  try {
    for (const url of ['/api/dashboard/runners', '/api/dashboard/create', '/api/dashboard/decisions']) {
      assert.notEqual(await call(url, {host: HOST}), 200, url + ' 토큰 없는 외부 Host');
      assert.equal(await call(url, {host: HOST, 'cf-access-jwt-assertion': sign(key)}), 200, url + ' 유효한 토큰');
    }
  } finally { server.close(); certs.close(); }
});

// ── 변경 이력 읽기: DB 파일 교체 경계(검수 exec-d2605ed2) ──
const histFixture = (name, reason) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-hist-' + name + '-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  appendLedger({kind: 'runner-settings', action: 'set', revision: 1, reason}, home);
  return home;
};
const reasons = list => list.map(e => e.reason);
// fs.statSync가 DB 파일을 볼 때마다 부른다(시험 안에서만 바꾸고 끝나면 되돌린다).
const watchDbStat = (file, onStat) => {
  const real = fs.statSync; let n = 0;
  fs.statSync = function (target, ...args) { if (target === file) onStat(++n); return real.call(this, target, ...args); };
  return {count: () => n, stop: () => { fs.statSync = real; }};
};
const swapIn = (home, replacementHome, graveyard) => {
  const file = path.join(home, 'kadan.sqlite');
  fs.renameSync(file, path.join(graveyard, 'old-' + Date.now() + '-' + Math.random().toString(16).slice(2) + '.sqlite'));
  fs.renameSync(path.join(replacementHome, 'kadan.sqlite'), file);
};

test('최근 변경 읽기: 연결을 연 뒤·식별값을 재기 전에 DB 파일이 바뀌어도 옛 이력이 남지 않는다', () => {
  // 읽기 한 번에 DB 파일 stat이 몇 번인지 센다(교체 없이). 마지막 stat이 읽은 뒤의 식별값 대조다.
  const calibHome = histFixture('calib', 'x');
  const calib = watchDbStat(path.join(calibHome, 'kadan.sqlite'), () => {});
  try { createRunnerSettingsHistory(calibHome)(); } finally { calib.stop(); }
  const stats = calib.count();
  assert.ok(stats >= 2, '읽기 전·후 식별값 대조가 있다');
  const a = histFixture('a', 'old-A'), b = histFixture('b', 'replacement-B');
  const grave = path.join(a, '.old'); fs.mkdirSync(grave);
  const read = createRunnerSettingsHistory(a);
  const w = watchDbStat(path.join(a, 'kadan.sqlite'), n => { if (n === stats) swapIn(a, b, grave); });
  let first;
  try { first = read(); } finally { w.stop(); }
  assert.deepEqual(reasons(first), ['replacement-B'], '교체가 확인되면 버리고 새 DB에서 다시 읽는다');
  for (let i = 0; i < 3; i++) assert.deepEqual(reasons(read()), ['replacement-B'], '그 뒤 요청에도 옛 이력이 남지 않는다');
  assert.deepEqual(reasons(readLedger(a).filter(e => e.kind === 'runner-settings')), ['replacement-B']);
});

test('최근 변경 읽기: 읽는 도중 또 바뀌면 오류로 끝나고, 다음 요청은 새 DB를 읽는다 / 이어 읽기 길도 같은 보호를 받는다', () => {
  const calibHome = histFixture('calib2', 'x');
  const calib = watchDbStat(path.join(calibHome, 'kadan.sqlite'), () => {});
  try { createRunnerSettingsHistory(calibHome)(); } finally { calib.stop(); }
  const stats = calib.count();
  const a = histFixture('a2', 'old-A'), b = histFixture('b2', 'B'), c = histFixture('c2', 'C');
  const grave = path.join(a, '.old'); fs.mkdirSync(grave);
  const read = createRunnerSettingsHistory(a);
  // 읽기 두 번(처음·재시도)의 대조 stat마다 교체한다.
  const w = watchDbStat(path.join(a, 'kadan.sqlite'), n => { if (n === stats) swapIn(a, b, grave); else if (n === stats * 2) swapIn(a, c, grave); });
  try { assert.throws(() => read(), /읽는 도중 바뀜/); } finally { w.stop(); }
  assert.deepEqual(reasons(read()), ['C'], '실패 뒤 다음 요청은 지금 DB를 읽는다');
  // 이어 읽기 길: A 상태를 기억한 뒤 새 사건이 들어온 DB 파일이 읽는 도중 교체돼도 옛 이력과 새 사건을 섞지 않는다.
  const a2 = histFixture('a3', 'old'), b2 = histFixture('b3', 'new-B');
  const grave2 = path.join(a2, '.old'); fs.mkdirSync(grave2);
  const read2 = createRunnerSettingsHistory(a2);
  assert.deepEqual(reasons(read2()), ['old']);
  appendLedger({kind: 'runner-settings', action: 'set', revision: 2, reason: 'old-2'}, a2);
  const w2 = watchDbStat(path.join(a2, 'kadan.sqlite'), n => { if (n === stats) swapIn(a2, b2, grave2); });
  let got;
  try { got = read2(); } finally { w2.stop(); }
  assert.deepEqual(reasons(got), ['new-B']);
  assert.deepEqual(reasons(read2()), ['new-B']);
});

test('최근 변경 읽기 대조: 요청 사이 교체(끝 순번 감소)·옛 흐름+새 흐름 순서·읽기 실패 뒤 다음 요청', () => {
  const a = histFixture('a4', 'A1'), b = histFixture('b4', 'B-only');
  const grave = path.join(a, '.old'); fs.mkdirSync(grave);
  appendLedger({kind: 'runner-settings', action: 'set', revision: 2, reason: 'A2'}, a);
  const read = createRunnerSettingsHistory(a);
  assert.deepEqual(reasons(read()), ['A1', 'A2']);
  swapIn(a, b, grave); // 요청 사이 교체: 끝 순번이 줄어든다
  assert.deepEqual(reasons(read()), ['B-only']);
  // 옛 흐름(ledger.jsonl)의 사건은 system 흐름 사건보다 앞에 온다
  const c = histFixture('c4', 'sys-1');
  appendStream(c, 'ledger.jsonl', {kind: 'runner-settings', action: 'set', revision: 0, reason: 'legacy-1'});
  const readC = createRunnerSettingsHistory(c);
  assert.deepEqual(reasons(readC()), ['legacy-1', 'sys-1']);
  assert.deepEqual(reasons(readC()), reasons(readLedger(c).filter(e => e.kind === 'runner-settings')));
  // 읽기 실패 뒤 다음 요청: DB 파일이 잠깐 없으면 오류, 돌아오면 정상
  const file = path.join(c, 'kadan.sqlite'), hidden = path.join(grave, 'hidden.sqlite');
  fs.renameSync(file, hidden);
  assert.throws(() => readC());
  fs.renameSync(hidden, file);
  assert.deepEqual(reasons(readC()), ['legacy-1', 'sys-1']);
});
