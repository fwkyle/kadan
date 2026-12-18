import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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
import {cmdWall, prewarmDashboard} from '../src/commands/tree-wall.mjs';

// 2026-12-18(kadan/work-dashboard-summary-memory 최소안 A·A+): 요약은 원장 전체를 올리지 않는다. 마지막 autopilot
// 사건과 비서 판정 예외는 조회 캐시가 행을 적용할 때 meta에 적어 둔 값을 읽는다.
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
  // 원장에 역할 비서가 별도 세션 이름으로 기록됐다: 그 세션이 살아 있으면 비서다(예외 → 옛 경로).
  assert.equal(cachedFacts(f.home).exception, false);
  appendLedger({kind: 'start', role: '비서', session: 'custom-secretary', t: iso()}, f.home);
  live = [{session: 'custom-secretary', pid: 5}];
  check('커스텀 세션의 비서', true);
  assert.equal(cachedFacts(f.home).exception, true, '예외 표시는 조회 캐시 meta에 남는다');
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

async function startWall(home, port) {
  const previous = process.env.KADAN_HOME;
  process.env.KADAN_HOME = home;
  const log = console.log, error = console.error, lines = [];
  console.log = (...a) => lines.push(a.join(' '));
  console.error = (...a) => lines.push(a.join(' '));
  try {
    const server = cmdWall([], {port: String(port)});
    await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
    return {server, lines};
  } finally {
    console.log = log; console.error = error;
    process.env.KADAN_HOME = previous;
  }
}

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

test('대시보드 서버는 listen 전에 예열하고, 격리 홈의 닫힌 포트에서 요약을 낸다', async () => {
  const f = dashboardFixture({count: 2});
  const port = closedPort(f.home);
  const {server, lines} = await startWall(f.home, port);
  try {
    assert.equal(server.address().port, port);
    assert.ok(lines.findIndex(l => /관제 화면 예열: \d+ms/.test(l)) >= 0, lines.join('\n'));
    const response = await fetch(`http://127.0.0.1:${port}/api/dashboard/summary`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.counts.executions, 2);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('예열이 실패해도 서버는 뜨고 첫 요청은 기존 오류 처리(503)를 탄다', async () => {
  const f = dashboardFixture({count: 2});
  appendStream(f.home, 'cards/demo/card-1/events.jsonl', {key: 'wrong', revision: 2});
  const port = closedPort(f.home);
  const {server, lines} = await startWall(f.home, port);
  try {
    assert.match(lines.join('\n'), /관제 화면 예열 실패.*이력 손상/);
    const response = await fetch(`http://127.0.0.1:${port}/api/dashboard/summary`);
    assert.equal(response.status, 503);
    assert.match(await response.text(), /이력 손상/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
