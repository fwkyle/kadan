import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {dashboardFixture} from './helpers/dashboard-fixture.mjs';
import {createDashboardSummaryReader} from '../src/dashboard-summary-reader.mjs';
import {summaryFacts, touchesSecretary} from '../src/ledger-view-summary.mjs';
import {ledgerViewPath} from '../src/ledger-view-store.mjs';
import {dashboardData} from '../src/dashboard-api.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {appendRow, appendStream, storagePath, transaction} from '../src/storage.mjs';
import {buildTree} from '../src/cli-tree.mjs';
import {incrementalInfo, resetIncremental} from '../src/ledger-incremental.mjs';
import {readLedgerViewPage} from '../src/ledger-view.mjs';
import {cmdWall, prewarmDashboard, prewarmReadiness, waitPrewarmReady} from '../src/commands/tree-wall.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {createLedgerArraySweep} from '../src/watch-sweep.mjs';

// 2026-12-18(kadan/work-dashboard-summary-memory 최소안 A·A+): 요약은 원장 전체를 올리지 않는다. 마지막 autopilot
// 사건과 비서 판정 예외 세션은 조회 캐시가 행을 적용할 때 meta에 적어 둔 값을 읽는다.
// 결과는 전체 화면 수집(dashboardData summary)과 같아야 한다.
const url = new URL('http://localhost/api/dashboard/summary');
const withoutTime = ({collectedAt, ...v}) => v;
const iso = (offset = 0) => new Date(Date.now() + offset).toISOString();

function expectedFor(f, live) {
  const snapshot = f.snapshot();
  snapshot.resourceError = null;
  const alive = Object.fromEntries(live.filter(s => s.alive !== false).map(s => [s.session, s]));
  snapshot.center.roles = buildTree(snapshot.entries, alive, snapshot.center.cards).flatMap(b => b.roles);
  return withoutTime(dashboardData(snapshot, url));
}

function replaceDatabase(home, copy) {
  // 쓰기 연결로 WAL을 비운 뒤 파일을 통째로 바꾼다(새 식별값, 끝 순번 감소).
  const file = storagePath(home), db = new DatabaseSync(file);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.close();
  fs.renameSync(file, path.join(home, `replaced-${Date.now()}.sqlite`));
  fs.copyFileSync(copy, file);
}
const readLedgerViewOnly = home => readLedgerViewPage(home, {domain: 'system', limit: 1});
function cachedFacts(home) {
  const db = new DatabaseSync(ledgerViewPath(home), {readOnly: true});
  try { return summaryFacts(db); } finally { db.close(); }
}
function snapshotDatabase(home, name) {
  const file = storagePath(home), db = new DatabaseSync(file);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.close();
  const copy = path.join(home, name);
  fs.copyFileSync(file, copy);
  return copy;
}

test('요약은 원장 증분 상태(원장 전체 배열)를 만들지 않는다', () => {
  const f = dashboardFixture({count: 2});
  resetIncremental();
  const read = createDashboardSummaryReader(f.home, {listSessions: () => [{session: 'kadan-비서', pid: 3}]});
  const value = read();
  assert.equal(value.secretary, true);
  assert.equal(incrementalInfo(f.home), null, '요약 호출이 readLedgerIncremental 상태를 만들었다');
  appendLedger({kind: 'watch-cycle', timing: {totalMs: 1}}, f.home);
  read();
  assert.equal(incrementalInfo(f.home), null);
});

test('autopilot 기록: 시스템·옛 원문·추가 사건·DB 교체 뒤에도 전체 수집과 같다', () => {
  const f = dashboardFixture({count: 2});
  const live = [];
  const read = createDashboardSummaryReader(f.home, {listSessions: () => live});
  const check = label => assert.deepEqual(withoutTime(read()), expectedFor(f, live), label);
  check('처음');
  // 옛 원문(ledger.jsonl)에만 autopilot이 있으면 그것이 마지막이다.
  appendStream(f.home, 'ledger.jsonl', {kind: 'autopilot', phase: 'on', by: '사람', text: 'legacy', level: 'autopilot',
    until: iso(3600_000), t: iso()});
  check('옛 원문 autopilot');
  assert.equal(read().autopilot.on, true);
  const before = snapshotDatabase(f.home, 'before-off.sqlite');
  // 새 영역 사건은 옛 원문보다 뒤다.
  appendLedger({kind: 'autopilot', phase: 'off', startedAt: iso(), endedAt: iso(), t: iso()}, f.home);
  check('시스템 autopilot이 옛 원문을 이긴다');
  assert.equal(read().autopilot.on, false);
  appendStream(f.home, 'ledger.jsonl', {kind: 'autopilot', phase: 'on', by: '사람', text: 'late legacy',
    level: 'autopilot', until: iso(3600_000), t: iso()});
  check('나중에 붙은 옛 원문도 새 영역 사건 앞이다');
  appendLedger({kind: 'autopilot', phase: 'on', by: '사람', text: 'x', level: 'full',
    until: iso(3600_000), t: iso()}, f.home);
  check('새 autopilot 즉시 반영');
  assert.equal(read().autopilot.level, 'full');
  const cached = cachedFacts(f.home);
  assert.equal(cached.autopilot.level, 'full');
  assert.equal('_ledgerOrder' in cached.autopilot, false, '도메인 사건은 원장 읽기처럼 순번을 뺀다');
  // DB 파일 교체(식별값 변경·끝 순번 감소): 조회 캐시가 새 세대로 재생하고 기록도 다시 만든다.
  replaceDatabase(f.home, before);
  check('DB 교체 뒤');
  assert.equal(read().autopilot.on, true, '교체한 사본에는 옛 원문 켜짐만 있다');
  assert.equal(cachedFacts(f.home).autopilot.text, 'legacy');
});

test('원장 순번 빈틈은 원장 전체를 올리지 않아도 요약을 실패시킨다(우편 조회 캐시의 새 행 검증)', () => {
  const f = dashboardFixture({count: 2});
  const read = createDashboardSummaryReader(f.home, {listSessions: () => []});
  read();
  transaction(f.home, db => appendRow(db, 'system/events.jsonl', {kind: 'note', note: 'gap', _ledgerOrder: 999999}));
  assert.throws(read, /도메인 원장 순번 누락/);
  assert.equal(incrementalInfo(f.home), null);
});

test('비서 판정: 세션 이름·커스텀 세션·어긋난 역할·빈 목록·실패가 buildTree와 같다', () => {
  const f = dashboardFixture({count: 2});
  resetIncremental();
  let live = [{session: 'kadan-비서', pid: 1}];
  let fail = false;
  const read = createDashboardSummaryReader(f.home, {listSessions: () => {
    if (fail) throw new Error('세션 조회 실패');
    return live;
  }});
  const check = (label, secretary) => {
    const value = read();
    assert.deepEqual(withoutTime(value), expectedFor(f, live), label);
    assert.equal(value.secretary, secretary, label);
  };
  check('기본 세션', true);
  live = [{session: 'kadan-비서', pid: 1, alive: false}, {session: 'kadan-관리', pid: 2}];
  check('alive:false는 죽음', false);
  live = [];
  check('빈 목록', false);
  // 원장에 역할 비서가 별도 세션 이름으로 기록됐다: 그 세션이 살아 있으면 비서다(그때만 원장을 한 번 읽는다).
  assert.deepEqual(cachedFacts(f.home).secretarySessions, []);
  appendLedger({kind: 'start', role: '비서', session: 'custom-secretary', t: iso()}, f.home);
  live = [];
  check('예외 세션이 살아 있지 않음', false);
  assert.deepEqual(cachedFacts(f.home).secretarySessions, ['custom-secretary'], '예외 세션은 조회 캐시 meta에 남는다');
  live = [{session: 'custom-secretary', pid: 5}];
  check('커스텀 세션의 비서', true);
  live = [{session: 'kadan-관리', pid: 6}];
  check('예외와 무관한 세션만 살아 있음', false);
  assert.equal(incrementalInfo(f.home), null, '비서 예외 경로도 원장 증분 상태(전역 상주)를 만들지 않는다');
  fail = true;
  assert.equal(read().secretary, null);
  assert.match(read().errors.join(' '), /생존 못 읽음.*세션 조회 실패/);
});

test('비서 판정: kadan-비서 세션 칸을 다른 역할이 먼저 차지하면 비서가 아니다(buildTree와 같다)', () => {
  const f = dashboardFixture({count: 2});
  appendLedger({kind: 'start', role: '관리', session: 'kadan-비서', t: iso()}, f.home);
  const live = [{session: 'kadan-비서', pid: 9}];
  const read = createDashboardSummaryReader(f.home, {listSessions: () => live});
  const value = read();
  assert.deepEqual(withoutTime(value), expectedFor(f, live));
  assert.equal(value.secretary, false);
});

test('비서 예외 판정은 어긋난 사건만 고른다', () => {
  assert.equal(touchesSecretary({role: '비서', session: 'kadan-비서'}), false);
  assert.equal(touchesSecretary({role: '비서'}), false);
  assert.equal(touchesSecretary({session: 'kadan-비서'}), false);
  assert.equal(touchesSecretary({role: '모두-am-', session: 'kadan-모두-am'}), false, '비서와 무관한 어긋남');
  assert.equal(touchesSecretary({role: '비서', session: 'custom'}), true);
  assert.equal(touchesSecretary({role: '관리', session: 'kadan-비서'}), true);
  assert.equal(touchesSecretary({role: '관리', session: '비서'}), true);
});

test('시작 예열: 성공은 걸린 시간, 실패는 기록만 하고 던지지 않는다', () => {
  let calls = 0, now = 100;
  const ok = prewarmDashboard(() => { calls++; now += 42; }, {clock: () => now, log: () => assert.fail('로그 없음')});
  assert.deepEqual(ok, {ok: true, ms: 42});
  const logs = [];
  const bad = prewarmDashboard(() => { throw new Error('이력 손상'); }, {log: m => logs.push(m)});
  assert.equal(bad.ok, false);
  assert.equal(bad.error, '이력 손상');
  assert.match(logs.join('\n'), /예열 실패.*이력 손상/);
  assert.equal(calls, 1);
});

// 출력은 예열이 끝날 때까지(listen 뒤 타이머) 모은다. seen은 그 줄이 나올 때까지 기다리고, settle은 기다린 뒤 모으기를 끝낸다.
async function startWall(home, port, onLine = () => {}) {
  const previous = process.env.KADAN_HOME;
  process.env.KADAN_HOME = home;
  const log = console.log, error = console.error, lines = [];
  console.log = console.error = (...a) => { lines.push(a.join(' '));onLine(lines.at(-1)); };
  const restore = () => { console.log = log; console.error = error; process.env.KADAN_HOME = previous; };
  const seen = async until => {
    for (let i = 0; i < 3000 && !lines.some(l => until.test(l)); i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return lines;
  };
  const settle = async (until = /관제 화면 예열/) => { await seen(until); restore(); return lines; };
  try {
    const server = cmdWall([], {port: String(port)});
    await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
    return {server, lines, seen, settle};
  } catch (error) { restore(); error.lines = lines; throw error; }
}

// 대시보드 요약을 한 번 읽어 조회 캐시 v2와 우편함 상태를 만든다(예열 조건이 갖춰진 홈).
const readyHome = f => createDashboardSummaryReader(f.home, {listSessions: () => []})();

function closedPort(home) {
  // 격리 홈 quickstart.json의 포트: 열었다 닫은 빈 포트. 운영 대시보드(8790)가 아님을 단언한다.
  const quick = spawnSync(process.execPath, ['-e', "const s=require('net').createServer();"
    + "s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>console.log(p));});"], {encoding: 'utf8'});
  const closed = Number(quick.stdout);
  assert.ok(closed > 0 && closed !== 8790, `닫힌 포트: ${closed}`);
  fs.writeFileSync(path.join(home, 'quickstart.json'), JSON.stringify({port: closed}));
  const port = JSON.parse(fs.readFileSync(path.join(home, 'quickstart.json'), 'utf8')).port;
  assert.notEqual(port, 8790);
  return port;
}

test('대시보드 서버는 listen 뒤 준비된 캐시에서만 예열하고, 격리 홈의 닫힌 포트에서 요약을 낸다', async () => {
  const f = dashboardFixture({count: 2});
  readyHome(f);
  const port = closedPort(f.home);
  const {server, lines, settle} = await startWall(f.home, port);
  try {
    assert.equal(server.address().port, port);
    const listened = lines.findIndex(l => /관제 화면: http/.test(l));
    await settle();
    const warmed = lines.findIndex(l => /관제 화면 예열: \d+ms/.test(l));
    assert.ok(listened >= 0 && warmed > listened, lines.join('\n'));
    const response = await fetch(`http://127.0.0.1:${port}/api/dashboard/summary`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.counts.executions, 2);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('예열이 실패해도 서버는 뜨고 첫 요청은 기존 오류 처리(503)를 탄다', async () => {
  const f = dashboardFixture({count: 2});
  readyHome(f);
  appendStream(f.home, 'cards/demo/card-1/events.jsonl', {key: 'wrong', revision: 2});
  const port = closedPort(f.home);
  const {server, settle} = await startWall(f.home, port);
  try {
    assert.match((await settle()).join('\n'), /관제 화면 예열 실패.*이력 손상/);
    const response = await fetch(`http://127.0.0.1:${port}/api/dashboard/summary`);
    assert.equal(response.status, 503);
    assert.match(await response.text(), /이력 손상/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('조회 캐시가 준비되지 않은 홈(배포 직후)은 예열을 건너뛰고 포트는 바로 응답한다', async () => {
  const f = dashboardFixture({count: 2});
  assert.equal(fs.existsSync(ledgerViewPath(f.home)), false);
  const port = closedPort(f.home);
  const {server, settle} = await startWall(f.home, port);
  try {
    const lines = await settle();
    assert.match(lines.join('\n'), /예열 건너뜀/);
    assert.equal(lines.some(l => /예열: \d+ms/.test(l)), false);
    assert.equal(fs.existsSync(ledgerViewPath(f.home)), false, '건너뛸 때 조회 캐시를 만들지 않는다');
    const response = await fetch(`http://127.0.0.1:${port}/favicon.ico`);
    assert.equal(response.status, 404);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('쓰는 중인 포트(EADDRINUSE)는 예열 없이 바로 실패한다', async () => {
  const f = dashboardFixture({count: 2});
  readyHome(f);
  const holder = net.createServer();
  await new Promise(resolve => holder.listen(0, '127.0.0.1', resolve));
  const port = holder.address().port;
  assert.notEqual(port, 8790);
  const exitCode = process.exitCode;
  try {
    let lines;
    await assert.rejects(startWall(f.home, port), error => { lines = error.lines; return /EADDRINUSE/.test(error); });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(process.exitCode, 1);
    assert.ok(Array.isArray(lines));
    assert.equal(lines.some(l => /예열/.test(l)), false, lines.join('\n'));
    assert.equal(prewarmReadiness(f.home), 'ready', '예열할 수 있는 홈이었다');
  } finally {
    process.exitCode = exitCode;
    await new Promise(resolve => holder.close(resolve));
  }
});

test('예열 조건: 파일·우편함 상태가 없으면 missing, 다른 프로세스가 쓰는 중이면 busy, 준비된 캐시만 ready', () => {
  const f = dashboardFixture({count: 2});
  assert.equal(prewarmReadiness(f.home), 'missing', '파일 없음');
  readLedgerViewOnly(f.home);
  assert.equal(prewarmReadiness(f.home), 'missing', '조회 캐시만 있고 대시보드 우편함 상태 없음');
  readyHome(f);
  assert.equal(prewarmReadiness(f.home), 'ready');
  const holder = new DatabaseSync(ledgerViewPath(f.home));
  try {
    holder.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
    const from = performance.now();
    assert.equal(prewarmReadiness(f.home), 'busy', '다른 프로세스가 쓰는 중');
    assert.ok(performance.now() - from < 1000, '잠겨 있으면 기다리지 않는다(기다리는 동안 서버가 멈춘다)');
  } finally { holder.exec('ROLLBACK'); holder.close(); }
  assert.equal(prewarmReadiness(f.home), 'ready');
  fs.writeFileSync(ledgerViewPath(f.home), 'SQLite 파일이 아니다'.repeat(100));
  assert.equal(prewarmReadiness(f.home), 'missing', '손상은 잠김으로 보지 않는다(기다리지 않는다)');
});

test('잠겨 있으면 풀릴 때까지만 다시 보고, 한도를 넘거나 서버가 닫히면 그만둔다', async () => {
  const run = async (states, options = {}) => {
    let looks = 0, notes = 0;
    const state = await waitPrewarmReady('/없는/홈', {everyMs: 1, limitMs: 5, onBusy: () => { notes++; },
      check: () => states[Math.min(looks++, states.length - 1)], ...options});
    return {state, looks, notes};
  };
  assert.deepEqual(await run(['ready']), {state: 'ready', looks: 1, notes: 0});
  assert.deepEqual(await run(['busy', 'busy', 'ready']), {state: 'ready', looks: 3, notes: 1}, '안내는 한 번만');
  assert.deepEqual(await run(['missing']), {state: 'missing', looks: 1, notes: 0}, '캐시가 없으면 기다리지 않는다');
  assert.deepEqual(await run(['busy', 'missing']), {state: 'missing', looks: 2, notes: 1});
  assert.deepEqual(await run(['busy']), {state: 'busy', looks: 6, notes: 1}, '한도(5ms)까지 1ms마다 보고 그만둔다');
  let open = 2;
  assert.deepEqual(await run(['busy'], {stop: () => --open === 0}), {state: 'busy', looks: 2, notes: 1},
    '서버가 닫히면 더 보지 않는다');
});

test('기다리는 동안에도 닫힌 서버의 프로세스를 붙잡지 않는다', () => {
  const src = name => JSON.stringify(new URL(`../src/${name}`, import.meta.url).href);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import {waitPrewarmReady} from ${src('commands/tree-wall.mjs')};
     import {prewarmChunks} from ${src('dashboard-state-store.mjs')};
     waitPrewarmReady('/없는/홈', {everyMs: 60000, check: () => 'busy'});
     prewarmChunks(() => { throw new Error('database is locked'); }, {retryMs: 60000});`],
  {encoding: 'utf8', timeout: 30_000});
  assert.equal(child.status, 0, `${child.signal} ${child.stderr}`);
});

test('감시기가 조회 캐시를 쥔 채 대시보드를 켜도, 그동안 다른 요청에 답하고 풀리면 예열한다', async () => {
  const f = dashboardFixture({count: 2});
  readyHome(f);
  const port = closedPort(f.home), holder = new DatabaseSync(ledgerViewPath(f.home));
  holder.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
  const {server, lines, seen, settle} = await startWall(f.home, port);
  try {
    await seen(/예열 미룸/);
    assert.equal((await fetch(`http://127.0.0.1:${port}/favicon.ico`)).status, 404);
    assert.equal(lines.some(l => /예열: \d+ms|예열 건너뜀/.test(l)), false, lines.join('\n'));
    holder.exec('ROLLBACK');
    await settle(/관제 화면 예열: \d+ms/);
    assert.ok(lines.some(l => /관제 화면 예열: \d+ms/.test(l)), lines.join('\n'));
    assert.equal(lines.filter(l => /예열 미룸/.test(l)).length, 1, lines.join('\n'));
  } finally {
    await settle(/./);
    if (holder.isTransaction) holder.exec('ROLLBACK');
    holder.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test('마지막 요약 예열도 다른 프로세스가 조회 캐시를 쥐고 있으면 풀린 때 시작한다', async () => {
  const f = dashboardFixture({count: 2});
  readyHome(f);
  const port = closedPort(f.home), holder = new DatabaseSync(ledgerViewPath(f.home));
  holder.exec('PRAGMA busy_timeout=0');
  // 앞 단계가 끝났다는 줄이 찍히는 순간 잠근다. 요약이 바로 시작하면 서버를 세운 채 기다려 아래 요청에 답하지 못한다.
  const {server, lines, seen, settle} = await startWall(f.home, port, line => {
    if (/화면 수집 사실 예열/.test(line) && !holder.isTransaction) holder.exec('BEGIN IMMEDIATE');
  });
  try {
    await seen(/업무 요약 예열 미룸/);
    assert.equal((await fetch(`http://127.0.0.1:${port}/favicon.ico`)).status, 404);
    assert.equal(lines.some(l => /관제 화면 예열/.test(l)), false, lines.join('\n'));
    holder.exec('ROLLBACK');
    await settle(/관제 화면 예열: \d+ms/);
    assert.ok(lines.some(l => /관제 화면 예열: \d+ms/.test(l)), lines.join('\n'));
  } finally {
    await settle(/./);
    if (holder.isTransaction) holder.exec('ROLLBACK');
    holder.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test('예열 조건은 지금 사용자 이름 묶음의 우편함 구획을 본다(F04)', () => {
  const saved = process.env.KADAN_USER_NAMES;
  try {
    process.env.KADAN_USER_NAMES = 'fixture-human';
    const f = dashboardFixture({count: 2});
    readyHome(f);
    assert.equal(prewarmReadiness(f.home), 'ready', '이름을 쓰는 기계도 준비된 캐시면 예열한다');
    process.env.KADAN_USER_NAMES = 'fixture-other';
    assert.equal(prewarmReadiness(f.home), 'missing', '처음 보는 이름 묶음은 새로 만들어야 하므로 예열하지 않는다');
  } finally {
    if (saved === undefined) delete process.env.KADAN_USER_NAMES;else process.env.KADAN_USER_NAMES = saved;
  }
});

test('변경 없는 요약·감시 전체 대조는 체크포인트 표를 읽지 않는다(첫 조회 뒤)', async () => {
  const f = dashboardFixture({count: 2});
  const reader = createWatchMailReader(f.home);
  reader.readEntries();
  const read = createDashboardSummaryReader(f.home, {listSessions: () => []});
  read();
  const prepare = DatabaseSync.prototype.prepare, seen = [];
  DatabaseSync.prototype.prepare = function (sql, ...rest) {
    if (/prefix_checkpoints/.test(sql)) seen.push(sql);
    return prepare.call(this, sql, ...rest);
  };
  try {
    read();
    read();
    const result = await createLedgerArraySweep({access: reader.sweepAccess}).full();
    assert.equal(result.status, 'match');
  } finally { DatabaseSync.prototype.prepare = prepare; }
  assert.deepEqual(seen, []);
});
