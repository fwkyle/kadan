import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {appendLedger} from '../src/ledger.mjs';
import {createDatabase, writeStorageMarker, appendStream, storagePath, databaseIdentity} from '../src/storage.mjs';
import {readLedgerIncremental} from '../src/ledger-incremental.mjs';
import {createDashboardRolesReader} from '../src/dashboard-roles.mjs';
import {createWallServer} from '../src/wall.mjs';
import {createDashboardReaders, collectProcessesAsync, runAsync} from '../src/commands/tree-wall.mjs';
import {spawnSync} from 'node:child_process';
import {buildTree} from '../src/cli-tree.mjs';
import {liveSessions} from '../src/dashboard-band.mjs';
import {readLedger} from '../src/ledger.mjs';
import {reuseOfFor} from '../src/role-conversation.mjs';

function makeHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-roles-api-'));
}
// SQLite 저장소가 있는 격리 홈(제자리 복원·사건 번호 시험용).
function makeDbHome() {
  const home = fs.realpathSync.native(makeHome());
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  return home;
}

function get(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, path: reqPath, headers}, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body}));
    });
    req.on('error', reject);
    req.end();
  });
}

// 격리 홈의 대시보드 서버를 빈 포트(127.0.0.1:0)로 연다. 운영 포트 8790이면 시험을 멈춘다.
async function serve(home, options) {
  const server = createWallServer(() => { throw new Error('역할 창구가 화면 수집을 불렀음'); },
    {home, warmAfterMs: 0, ...options});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const {port} = server.address();
  assert.notEqual(port, 8790, '운영 대시보드 포트로 시험하지 않는다');
  return {server, port};
}

const startOf = (role, pid, extra = {}) => ({kind: 'start', role, session: `kadan-${role}`, panePid: pid,
  roleProfile: 'worker', harness: 'claude', model: 'claude-opus-5-5', effort: 'high', cwd: '/repo/app', ...extra});

test('roles 판독기: 살아 있는 역할·계층·메모리·잠든 역할을 조립하고 증분 스캔을 유지한다', () => {
  const home = makeHome();
  try {
    const hierPath = path.join(home, 'hierarchy.json');
    fs.writeFileSync(hierPath, JSON.stringify({
      'app-슈퍼감독': '@user',
      'app-감독': 'app-슈퍼감독',
      'app-작업자': 'app-감독',
    }));
    appendLedger({t: '2026-12-09T01:00:00.000Z', kind: 'hierarchy-loaded', path: hierPath}, home);
    appendLedger({
      t: '2026-12-09T01:01:00.000Z', kind: 'start', role: 'app-슈퍼감독', session: 'kadan-app-슈퍼감독',
      panePid: 1001, roleProfile: 'super', harness: 'claude', model: 'claude-opus-5-5', effort: 'medium', cwd: '/repo/app',
    }, home);
    appendLedger({
      t: '2026-12-09T01:02:00.000Z', kind: 'start', role: 'app-작업자', session: 'kadan-app-작업자',
      panePid: 1002, roleProfile: 'worker', harness: 'claude', model: 'claude-sonnet-5-5', effort: 'high', cwd: '/repo/app',
    }, home);

    let clock = Date.parse('2026-12-09T02:00:00.000Z');
    // 옛 원장 배열 경로(주입)의 증분 계수를 본다. 대시보드 서버 기본 경로(상태표)는 dashboard-state-store.test.mjs.
    const reader = createDashboardRolesReader(home, {
      readEntries: () => readLedgerIncremental(home),
      now: () => clock,
      listSessions: () => [
        {session: 'kadan-app-슈퍼감독', alive: true, pid: 1001},
        {session: 'kadan-app-작업자', alive: true, pid: 1002},
      ],
      readProcesses: () => ({
        ok: true, count: 5, rssMb: 410,
        sessions: [
          {session: 'kadan-app-슈퍼감독', count: 2, rssMb: 190},
          {session: 'kadan-app-작업자', count: 3, rssMb: 220},
        ],
      }),
      loadSleeping: () => ({
        sleeping: [{
          role: 'app-잠든감독', session: 'kadan-app-잠든감독', profile: 'conductor',
          parent: 'app-슈퍼감독', sleptAt: '2026-12-09T00:30:00.000Z', runner: 'claude',
          model: 'claude-opus-5-5', wakeable: true, wakeBlock: null, waitingQuestions: 1,
        }],
      }),
    });

    const first = reader();
    assert.equal(typeof first.then, 'undefined', '로더가 모두 동기면 동기 객체를 돌려준다');
    assert.equal(first.sessionsOk, true);
    assert.equal(first.processesOk, true);
    assert.deepEqual(first.totals, {live: 2, sleeping: 1, rssMb: 410, processCount: 5});
    assert.equal(first.live.length, 2);
    const worker = first.live.find(r => r.role === 'app-작업자');
    assert.equal(worker.parent, 'app-감독');
    assert.equal(worker.pidState, 'match');
    assert.equal(worker.rssMb, 220);
    assert.equal(first.sleeping.length, 1);
    assert.equal(first.sleeping[0].role, 'app-잠든감독');
    assert.equal(first.sleeping[0].waitingQuestions, 1);

    const scannedBefore = reader.stats.scanned;
    // 변경 없는 재조회 → 0줄 추가 스캔
    clock += 1000;
    reader();
    assert.equal(reader.stats.scanned, scannedBefore);

    // 감시 주기 1줄 추가 → 정확히 1줄만 증분 스캔
    appendLedger({t: '2026-12-09T02:01:00.000Z', kind: 'watch-cycle', by: 'watch'}, home);
    clock += 1000;
    reader();
    assert.equal(reader.stats.scanned, scannedBefore + 1);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// 실행 모델 설정 화면의 '값의 출처'가 현황(status) 대신 이 창구를 읽는다. 두 값이 다르면 화면 글이 달라진다.
test('roles 판독기: live의 launch는 현황(status.live)의 launch와 같다', () => {
  const home = makeDbHome();
  const LOG = '/out/2026-12-09T01-00-00-000Z-00000000-0000-4000-8000-000000000001/manifest.json';
  const launched = (role, pid, extra = {}) => startOf(role, pid, {cmd: 'claude --model opus', outputLog: LOG, ...extra});
  // 살아 있는 세션에 다시 친 start: 명령·출처 칸이 없고, 쓰는 쪽과 같은 함수로 reuseOf를 적는다.
  const retyped = (role, pid) => {
    const reuseOf = reuseOfFor(readLedger(home), `kadan-${role}`, pid);
    return {kind: 'start', role, session: `kadan-${role}`, panePid: pid, roleProfile: 'worker', ...(reuseOf ? {reuseOf} : {})};
  };
  const steps = [
    () => launched('설정', 11, {launchSource: 'settings'}),
    () => launched('대체', 12, {launchSource: 'fallback', fallbackIndex: 2}),
    () => launched('검수', 13, {roleProfile: 'reviewer', launchSource: 'review-for', fallbackIndex: 1}),
    () => launched('검수첫째', 14, {roleProfile: 'reviewer', launchSource: 'review-for'}),
    () => launched('덮어씀', 15, {launchSource: 'override'}),
    () => launched('직접지정', 16, {launchSource: 'override', overrideKind: 'as'}),
    () => launched('다시띄움', 17, {restartOf: 'x', launchSource: 'settings'}),
    () => launched('다시열기', 18, {reopenOf: 'x'}),
    () => launched('어려운일', 19, {launchSource: 'settings', difficulty: 'hard'}),
    () => launched('출처없음', 20),
    () => launched('다른PID', 21, {launchSource: 'settings'}),
    () => startOf('명령없음', 22),
    // 재사용: 원래 세대의 출처가 남는다. 두 번 다시 쳐도 같다.
    () => retyped('대체', 12), () => retyped('대체', 12), () => retyped('어려운일', 19),
    // 끈 뒤 새 세대, 새 세대를 다시 침.
    () => ({kind: 'stop', role: '덮어씀', session: 'kadan-덮어씀'}),
    () => launched('덮어씀', 25, {launchSource: 'fallback', fallbackIndex: 1}), () => retyped('덮어씀', 25),
    // 끈 적 없이 PID가 바뀐 명령 없는 새 세대: 앞 세대의 출처를 빌리지 않는다.
    () => startOf('설정', 31),
  ];
  const pids = new Map();
  const sessions = () => [...pids].map(([session, pid]) => ({session, alive: true, pid}));
  const readers = {상태표: createDashboardRolesReader(home, {listSessions: sessions}),
    배열: createDashboardRolesReader(home, {listSessions: sessions, readEntries: () => readLedger(home)})};
  const pick = live => Object.fromEntries(live.map(s => [s.role, [s.launch, s.profile, s.pidState === 'match']]));
  let last;
  for (const [index, step] of steps.entries()) {
    const entry = step();
    appendLedger({t: new Date(Date.UTC(2026, 11, 9, 1, index)).toISOString(), ...entry}, home);
    if (entry.kind === 'start') pids.set(entry.session, entry.role === '다른PID' ? 99 : entry.panePid);
    else pids.delete(entry.session);
    const alive = Object.fromEntries(sessions().map(item => [item.session, item]));
    const roles = buildTree(readLedger(home), alive).flatMap(board => board.roles);
    last = pick(liveSessions({runtimeKnown: true, models: {}, roles}));
    for (const [name, reader] of Object.entries(readers)) {
      assert.deepEqual(pick(reader().live), last, `${name}: ${index + 1}번째 기록 뒤`);
    }
  }
  const launch = Object.fromEntries(Object.entries(last).map(([role, [value]]) => [role, value]));
  assert.ok(readLedger(home).filter(e => e.reuseOf).length === 4, '재사용 기록이 실제 모양이다');
  assert.deepEqual(launch, {
    설정: {source: 'unknown'}, 대체: {source: 'fallback', fallbackIndex: 2},
    검수: {source: 'review-for', fallbackIndex: 1}, 검수첫째: {source: 'review-for'},
    덮어씀: {source: 'fallback', fallbackIndex: 1}, 직접지정: {source: 'override', as: true},
    다시띄움: {source: 'resume'}, 다시열기: {source: 'resume'}, 어려운일: {source: 'settings', hard: true},
    출처없음: {source: 'unknown'}, 다른PID: {source: 'settings'}, 명령없음: {source: 'unknown'},
  });
  // 시작 기록이 없는 세션도 칸은 있다(null). 칸 자체가 없으면 화면이 옛 서버로 읽는다.
  pids.set('kadan-기록없음', 77);
  for (const reader of Object.values(readers)) {
    assert.equal(reader().live.find(s => s.role === '기록없음').launch, null);
  }
});

test('roles 판독기: 세션 조회 실패는 0명으로 위장하지 않고 live=null을 낸다', () => {
  const home = makeHome();
  try {
    const reader = createDashboardRolesReader(home, {
      listSessions: () => { throw new Error('tmux down'); },
    });
    const out = reader();
    assert.equal(out.sessionsOk, false);
    assert.equal(out.live, null);
    assert.equal(out.totals.live, null);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// 회귀 1: 원장은 관계표 등록을 'hierarchy-loaded'로만 남긴다. 옛 이름 'hierarchy'는 무시한다.
test('roles 판독기: hierarchy-loaded로 parent를 채우고, 관계표 원자 교체는 갱신·깨진 파일은 미캐시 null', () => {
  const home = makeHome();
  try {
    const fake = path.join(home, 'fake.json'), real = path.join(home, 'hierarchy.json');
    // 관계표는 상위가 @user까지 이어져야 해석된다(hierarchy.mjs parseHierarchy).
    const table = boss => JSON.stringify({[boss]: '@user', 'app-작업자': boss});
    fs.writeFileSync(fake, table('app-가짜감독'));
    fs.writeFileSync(real, table('app-감독A'));
    appendLedger({kind: 'hierarchy-loaded', path: real}, home);
    appendLedger({kind: 'hierarchy', path: fake}, home);
    appendLedger(startOf('app-작업자', 1), home);
    const reader = createDashboardRolesReader(home, {
      listSessions: () => [{session: 'kadan-app-작업자', alive: true, pid: 1}]});
    const parent = () => reader().live[0].parent;
    assert.equal(parent(), 'app-감독A', '가짜 hierarchy 사건은 무시하고 마지막 hierarchy-loaded를 쓴다');

    // 같은 크기·같은 수정 시각의 새 파일로 renameSync 원자 교체: inode·변경 시각으로 잡는다.
    const before = fs.statSync(real);
    const tmp = path.join(home, 'hierarchy.json.tmp');
    fs.writeFileSync(tmp, table('app-감독B'));
    fs.utimesSync(tmp, before.atime, before.mtime);
    fs.renameSync(tmp, real);
    assert.equal(fs.statSync(real).size, before.size);
    assert.equal(parent(), 'app-감독B');

    // 깨진 파일: parent는 null이고 실패를 기억하지 않는다(고치면 다음 요청이 바로 읽는다).
    fs.writeFileSync(real, '{깨짐');
    assert.equal(parent(), null);
    fs.writeFileSync(real, table('app-감독C'));
    assert.equal(parent(), 'app-감독C');
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// 같은 파일에 같은 끝 사건 번호인 채 다른 내용을 덮어쓴다(sqlite3 .restore와 같은 제자리 복원). 파일 식별값은 그대로다.
function restoreInPlace(home, from) {
  for (const dir of [home, from]) {
    const db = new DatabaseSync(storagePath(dir));db.exec('PRAGMA wal_checkpoint(TRUNCATE)');db.close();
  }
  const state = () => {
    const db = new DatabaseSync(storagePath(home), {readOnly: true});
    try { return [databaseIdentity(home), db.prepare('SELECT max(rowid) AS v FROM events').get().v]; }
    finally { db.close(); }
  };
  const before = state();
  fs.writeFileSync(storagePath(home), fs.readFileSync(storagePath(from)));
  assert.deepEqual(state(), before, '파일 식별값·끝 사건 번호가 같은 제자리 복원이다');
}

// 회귀 2: 무변경 0줄, 10분·하루 뒤에도 다시 훑지 않음, 제자리 복원은 바로 전체 다시 읽기·손상이면 503.
test('roles 판독기: 무변경·10분 경과는 0줄 재스캔이고, 제자리 복원은 바로 다시 읽으며 손상이면 HTTP 503', async () => {
  const home = makeDbHome();
  const copies = [];
  const copy = fill => { const dir = makeDbHome();copies.push(dir);fill(dir);return dir; };
  let clock = Date.parse('2026-12-11T01:00:00.000Z');
  appendLedger(startOf('app-작업자', 1), home);
  appendLedger(startOf('app-검수자', 2), home);
  // 옛 원장 배열 경로(주입)의 재스캔 계수를 본다. 상태표 경로의 제자리 복원·손상은 dashboard-state-store.test.mjs.
  const reader = createDashboardRolesReader(home, {now: () => clock, readEntries: () => readLedgerIncremental(home),
    listSessions: () => [{session: 'kadan-app-작업자', alive: true, pid: 1},
      {session: 'kadan-app-새역할', alive: true, pid: 3}]});
  const {server, port} = await serve(home, {loadRoles: reader});
  try {
    assert.equal(reader().live.find(r => r.role === 'app-작업자').pidState, 'match');
    const mark = () => [reader.stats.full, reader.stats.scanned];
    const quiet = mark();
    reader();
    assert.deepEqual(mark(), quiet, '바뀐 것이 없으면 0줄');
    clock += 10 * 60_000;
    reader();
    clock += 24 * 3_600_000;
    reader();
    assert.deepEqual(mark(), quiet, '10분·하루가 지나도 전체 재스캔 없음');

    // 정상 내용으로 바뀐 제자리 복원: 시계를 넘기지 않아도 바로 새 값이다.
    restoreInPlace(home, copy(dir => {
      appendLedger(startOf('app-새역할', 3), dir);
      appendLedger(startOf('app-다른역할', 4), dir);
    }));
    const swapped = reader();
    assert.equal(reader.stats.full, quiet[0] + 1);
    assert.deepEqual(swapped.live.map(r => [r.role, r.pidState]),
      [['app-새역할', 'match'], ['app-작업자', 'unknown']]);

    // 끝 줄이 손상된 사본으로 제자리 복원: 판독기는 503을 던지고 창구도 503이다.
    restoreInPlace(home, copy(dir => {
      appendLedger(startOf('app-새역할', 3), dir);
      appendStream(dir, 'ledger.jsonl', {broken: true});
    }));
    assert.throws(() => reader(), error => error.status === 503);
    const broken = await get(port, '/api/dashboard/roles?fresh');
    assert.equal(broken.status, 503);
    assert.match(broken.body, /원장 손상/);
  } finally {
    server.close();
    for (const dir of [home, ...copies]) fs.rmSync(dir, {recursive: true, force: true});
  }
});

// 회귀 3: 새로 붙은 손상 줄(broken·kind 없음)은 그 줄만 훑어 잡고, 변화 없는 재조회도 계속 503이다.
test('roles 판독기: 증분으로 붙은 손상 줄(broken·kind 없음)은 HTTP 503이고 붙은 줄만 훑는다', async () => {
  for (const bad of [{broken: true, line: 9}, {t: '2026-12-11T00:00:00.000Z', by: 'watch'}]) {
    const home = makeDbHome();
    appendLedger(startOf('app-작업자', 1), home);
    let extra = [];
    const reader = createDashboardRolesReader(home, {
      // 같은 사건 객체를 이어 붙인 배열을 준다(증분 판독기와 같은 모양).
      readEntries: () => [...readLedgerIncremental(home), ...extra],
      listSessions: () => [{session: 'kadan-app-작업자', alive: true, pid: 1}]});
    const {server, port} = await serve(home, {loadRoles: reader});
    try {
      assert.equal((await get(port, '/api/dashboard/roles')).status, 200);
      const scanned = reader.stats.scanned;
      extra = [bad];
      appendLedger({kind: 'watch-cycle', by: 'watch'}, home);
      const res = await get(port, '/api/dashboard/roles?fresh');
      assert.equal(res.status, 503, JSON.stringify(bad));
      assert.equal(reader.stats.full, 1, '전체 다시 읽기 없이 증분으로 잡는다');
      assert.equal(reader.stats.scanned, scanned + 2, '붙은 줄(감시 주기 1 + 손상 1)만 훑는다');
      assert.equal((await get(port, '/api/dashboard/roles?fresh')).status, 503, '변화 없는 재조회도 503');
      assert.equal(reader.stats.scanned, scanned + 2);
    } finally {
      server.close();
      fs.rmSync(home, {recursive: true, force: true});
    }
  }
});

// 손으로 여는 문: 시험이 release()를 부를 때까지 Promise가 끝나지 않는다.
function gate(value) {
  let release;
  const promise = new Promise(resolve => { release = () => resolve(value); });
  return {promise, release};
}

// 회귀 4: 비동기 OS 조회는 병렬로 시작하고, 기다리는 동안 같은 서버의 잠재움 목록은 막히지 않는다.
test('roles 판독기: 비동기 세션·프로세스 조회를 병렬로 시작하고, 그동안 /sleeping은 바로 200이다', async () => {
  const home = makeHome();
  const started = [];
  let sessions = null, procs = null;
  const reader = createDashboardRolesReader(home, {
    listSessions: () => {
      started.push('sessions');
      sessions = gate([{session: 'kadan-app-작업자', alive: true, pid: 7}]);
      return sessions.promise;
    },
    readProcesses: () => {
      started.push('procs');
      procs = gate({ok: true, count: 1, rssMb: 90, sessions: [{session: 'kadan-app-작업자', count: 1, rssMb: 90}]});
      return procs.promise;
    },
    loadSleeping: () => ({sleeping: []}),
  });
  const {server, port} = await serve(home, {loadRoles: reader, loadSleeping: () => ({sleeping: []})});
  try {
    const pending = get(port, '/api/dashboard/roles');
    // 두 조회가 시작되기를 길어야 2초만 기다린다(실패하면 매달리지 않고 바로 실패).
    for (const until = Date.now() + 2000; started.length < 2 && Date.now() < until;) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.deepEqual(started, ['sessions', 'procs'], '둘 다 어느 쪽도 끝나기 전에 시작했다');
    const sleeping = await get(port, '/api/dashboard/sleeping');
    assert.equal(sleeping.status, 200, '역할 창구가 기다리는 동안 잠재움 목록이 막히지 않는다');
    procs.release();
    sessions.release();
    const roles = await pending;
    assert.equal(roles.status, 200);
    const body = JSON.parse(roles.body);
    assert.deepEqual([body.sessionsOk, body.processesOk, body.totals.live, body.totals.rssMb], [true, true, 1, 90]);
    assert.equal(body.live[0].rssMb, 90);
  } finally {
    // 단언이 먼저 실패해도 보류한 조회를 풀어 열린 요청이 시험 파일을 매달지 않게 한다.
    procs?.release();
    sessions?.release();
    server.close();
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('roles 판독기: 비동기 조회가 거절되면 기존과 같이 실패 닫힘 값을 낸다', async () => {
  const home = makeHome();
  try {
    const reader = createDashboardRolesReader(home, {
      listSessions: () => Promise.reject(new Error('tmux down')),
      readProcesses: () => Promise.reject(new Error('ps down')),
      loadSleeping: () => Promise.reject(new Error('sleep down')),
    });
    const out = await reader();
    assert.deepEqual([out.sessionsOk, out.live, out.processesOk, out.totals.rssMb, out.sleeping],
      [false, null, false, null, null]);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// 실제 배선: 기본 세션 조회면 격리 tmux 소켓을 비동기(execFile)로 읽는다. tests/run.mjs가 만든 격리 소켓에서만 돈다.
const isolatedSocket = process.env.KADAN_SOCKET && process.env.KADAN_SOCKET !== 'kadan'
  ? process.env.KADAN_SOCKET : null;
// 시험마다 전용 tmux 소켓을 쓴다. tests/run.mjs의 KADAN_SOCKET은 병렬로 도는 시험 파일 전체가 같이 써서
// 남의 세션이 목록에 섞였다(579파일 npm test, kadan-ctl-* 세션). 이름은 짧게 둔다(유닉스 소켓 경로 약 104자 한도).
// 끝나면 이 전용 소켓의 서버만 끄고 환경 변수를 되돌린다(운영 소켓 kadan은 쓰지 않는다).
async function withPrivateSocket(suffix, fn) {
  const socket = `kr${process.pid}${suffix}`;
  assert.notEqual(socket, 'kadan');
  const saved = {socket: process.env.KADAN_SOCKET, lite: process.env.KADAN_LITE_SOCKET};
  process.env.KADAN_SOCKET = socket;
  process.env.KADAN_LITE_SOCKET = socket;
  try {
    return await fn(socket);
  } finally {
    spawnSync('tmux', ['-L', socket, 'kill-server']);
    if (saved.socket === undefined) delete process.env.KADAN_SOCKET;
    else process.env.KADAN_SOCKET = saved.socket;
    if (saved.lite === undefined) delete process.env.KADAN_LITE_SOCKET;
    else process.env.KADAN_LITE_SOCKET = saved.lite;
  }
}
test('createDashboardReaders 역할 창구: 격리 tmux 세션 목록을 비동기로 읽고, 서버 없음은 빈 목록이다',
  {skip: isolatedSocket ? false : '격리 KADAN_SOCKET 없음(node tests/run.mjs로 실행)'}, () => withPrivateSocket('a',
    async socket => {
      const home = makeDbHome();
      const session = 'kadan-app-격리역할';
      try {
        const {loadRoles} = createDashboardReaders(home);
        const pending = loadRoles();
        assert.equal(typeof pending.then, 'function', '실제 OS 조회는 Promise로 기다린다');
        const none = await pending;
        assert.deepEqual([none.sessionsOk, none.live], [true, []], 'tmux 서버 없음은 세션 없음으로 확인된 것이다');
        const made = spawnSync('tmux', ['-L', socket, 'new-session', '-d', '-s', session, 'sleep 30']);
        assert.equal(made.status, 0, String(made.stderr));
        const out = await loadRoles();
        assert.equal(out.sessionsOk, true);
        assert.deepEqual(out.live.map(r => r.session), [session]);
      } finally {
        spawnSync('tmux', ['-L', socket, 'kill-session', '-t', `=${session}`]);
        fs.rmSync(home, {recursive: true, force: true});
      }
    }));

// 1라운드 검수 2584bffe-3: 앞 요청이 비동기 세션 조회를 기다리는 동안 다음 요청이 같은 세션의 새 start를 반영해도
// 앞 요청은 자기가 붙잡은 시작 기록으로 조립한다(PID 불일치 오판 금지).
test('roles 판독기: 비동기 대기 중 다음 요청이 start를 반영해도 앞 요청은 붙잡은 시작 기록으로 조립한다', async () => {
  const home = makeHome();
  try {
    appendLedger(startOf('app-작업자', 1), home);
    const gates = [];
    const reader = createDashboardRolesReader(home, {
      listSessions: () => {
        const pid = gates.length + 1;
        const door = gate([{session: 'kadan-app-작업자', alive: true, pid}]);
        gates.push(door);
        return door.promise;
      },
    });
    const pidOf = out => {
      const row = out.live[0];
      return [row.pid, row.livePid, row.pidState];
    };
    const first = reader();
    appendLedger(startOf('app-작업자', 2), home);
    const second = reader();
    gates[1].release();
    assert.deepEqual(pidOf(await second), ['2', '2', 'match']);
    gates[0].release();
    assert.deepEqual(pidOf(await first), ['1', '1', 'match'], '앞 요청의 시작 기록이 뒤 요청에 덮이지 않는다');
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// 1라운드 검수 2584bffe-1(판독기 쪽): 잠든 역할 조립이 세션 결과를 받는 함수면 세션 조회가 끝난 뒤 그 결과를 넘긴다.
test('roles 판독기: loadSleeping(sessionsResult)는 비동기 세션 결과를 받고, 그동안 /sleeping은 바로 200이다', async () => {
  const home = makeHome();
  const door = gate([{session: 'kadan-app-작업자', alive: true, pid: 1}]);
  const received = [];
  const reader = createDashboardRolesReader(home, {
    listSessions: () => door.promise,
    loadSleeping: sessionsResult => {
      received.push(sessionsResult);
      return {sleeping: []};
    },
  });
  const {server, port} = await serve(home, {loadRoles: reader, loadSleeping: () => ({sleeping: []})});
  try {
    const pending = get(port, '/api/dashboard/roles');
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(received.length, 0, '세션 결과가 오기 전에는 잠든 역할 조립을 부르지 않는다');
    assert.equal((await get(port, '/api/dashboard/sleeping')).status, 200);
    door.release();
    assert.equal((await pending).status, 200);
    assert.deepEqual(received, [{ok: true, value: [{session: 'kadan-app-작업자', alive: true, pid: 1}]}]);
    // 세션 조회 실패는 원래 오류와 함께 넘긴다(잠재움 판독기가 그대로 던져 live=null 실패 닫힘을 유지한다).
    const failing = createDashboardRolesReader(home, {
      listSessions: () => Promise.reject(new Error('tmux down')),
      loadSleeping: sessionsResult => { received.push(sessionsResult);return {sleeping: []}; },
    });
    await failing();
    assert.deepEqual([received[1].ok, received[1].error?.message], [false, 'tmux down']);
  } finally {
    door.release();
    server.close();
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// 실제 배선(2584bffe-1): PATH 앞에 tmux 기록용 대리 실행 파일을 두고 tmux 호출을 센다. 첫 list-sessions만 350ms 늦춘다.
// 늦추기 시작할 때 표지 파일 delayed를 먼저 만든다(시험이 고정 대기 대신 이 표지를 기다린다).
function tmuxShim() {
  const real = spawnSync('sh', ['-c', 'command -v tmux'], {encoding: 'utf8'}).stdout.trim();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-roles-shim-'));
  const log = path.join(dir, 'calls.log'), delayed = path.join(dir, 'delayed');
  fs.writeFileSync(path.join(dir, 'tmux'), [
    '#!/bin/sh',
    `echo "$*" >> '${log}'`,
    `case "$*" in *list-sessions*) if [ ! -e '${delayed}' ]; then : > '${delayed}'; sleep 0.35; fi;; esac`,
    `exec '${real}' "$@"`, ''].join('\n'), {mode: 0o755});
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []);
  return {dir, real, calls};
}

test('createDashboardReaders 역할 창구: 잠든 역할이 있어도 동기 세션 조회 없이 비동기 결과를 쓰고, 겹친 요청은 1회 공유',
  {skip: isolatedSocket ? false : '격리 KADAN_SOCKET 없음(node tests/run.mjs로 실행)'},
  () => withPrivateSocket('b', async () => {
    const home = makeDbHome();
    const shim = tmuxShim();
    const oldPath = process.env.PATH;
    assert.ok(shim.real, 'tmux 실행 파일');
    try {
      appendLedger(startOf('app-잠든역할', 9), home);
      appendLedger({kind: 'stop', role: 'app-잠든역할', session: 'kadan-app-잠든역할', by: '사람', sleep: true}, home);
      process.env.PATH = `${shim.dir}:${oldPath}`;
      // 대기 한도를 보는 시험이 아니다: 가짜 tmux가 처음 뜨는 데만 1초 안팎이 걸려 기본 한도(1.5초)를 넘길 수 있다.
      const {loadRoles, loadSleeping} = createDashboardReaders(home, {sessionWaitMs: 10_000});
      const {server, port} = await serve(home, {loadRoles, loadSleeping});
      try {
        // 겹친 역할 요청 2건: 진행 중인 세션 조회 1번을 같이 기다린다.
        const [a, b] = await Promise.all([loadRoles(), loadRoles()]);
        assert.deepEqual([a.sleeping.map(i => i.role), b.sleeping.map(i => i.role)], [['app-잠든역할'], ['app-잠든역할']]);
        const sessionsCalls = () => shim.calls().filter(line => line.includes('list-sessions')).length;
        assert.equal(sessionsCalls(), 1, '잠든 역할 조립이 동기 strictSessions를 다시 부르지 않고, 겹친 요청은 1회 공유');
        // 역할 요청의 비동기 세션 조회를 350ms 늦춘 동안 같은 서버의 다른 창구는 막히지 않는다.
        // 잠재움 목록도 비동기라 진행 중인 같은 세션 조회를 같이 기다린다(tmux를 다시 부르지 않는다).
        const delayed = path.join(shim.dir, 'delayed');
        fs.rmSync(delayed);
        let rolesDone = false;
        const roles = get(port, '/api/dashboard/roles?fresh').then(res => { rolesDone = true;return res; });
        // 고정 대기 대신 역할 요청의 list-sessions가 늦추기에 들어간 표지를 기다린다(10ms 간격, 2초 상한).
        for (let waited = 0; !fs.existsSync(delayed) && waited < 2000; waited += 10) {
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.ok(fs.existsSync(delayed), '역할 요청의 세션 조회가 늦추기에 들어갔다');
        const sleeping = get(port, '/api/dashboard/sleeping?fresh');
        assert.equal((await get(port, '/api/dashboard/how-to')).status, 200);
        assert.equal(rolesDone, false, '역할·잠재움 요청이 기다리는 동안 다른 창구가 먼저 끝난다');
        assert.equal((await sleeping).status, 200);
        assert.equal((await roles).status, 200);
        assert.equal(sessionsCalls(), 2, '첫 묶음 1회 + 역할·잠재움이 같이 쓴 1회');
      } finally {
        server.close();
      }
    } finally {
      process.env.PATH = oldPath;
      fs.rmSync(shim.dir, {recursive: true, force: true});
      fs.rmSync(home, {recursive: true, force: true});
    }
  }));

// 1라운드 검수 628de87e-1: 프로세스 조회의 tmux도 운영 바닥 보호를 거친다(격리 홈 + 기본 소켓이면 거절).
test('collectProcessesAsync: 격리 홈에서 소켓이 기본값이면 운영 tmux를 읽지 않고 KADAN_LIVE_FLOOR_DENIED로 막힌다', async () => {
  const saved = {socket: process.env.KADAN_SOCKET, lite: process.env.KADAN_LITE_SOCKET};
  try {
    delete process.env.KADAN_SOCKET;
    delete process.env.KADAN_LITE_SOCKET;
    await assert.rejects(collectProcessesAsync(), error => error.code === 'KADAN_LIVE_FLOOR_DENIED');
  } finally {
    if (saved.socket === undefined) delete process.env.KADAN_SOCKET;
    else process.env.KADAN_SOCKET = saved.socket;
    if (saved.lite !== undefined) process.env.KADAN_LITE_SOCKET = saved.lite;
  }
});

// 1라운드 검수 628de87e-2: 시간 초과 SIGTERM을 가로채 숫자 코드로 끝난 자식도 시간 초과(status null)다.
test('runAsync: 시간 초과 신호를 가로채 코드 1로 끝난 자식은 status null(모름)이다', async () => {
  const script = "process.on('SIGTERM', () => process.exit(1)); setInterval(() => {}, 1000);";
  const result = await runAsync(process.execPath, ['-e', script], {timeout: 200});
  assert.equal(result.status, null);
  const plain = await runAsync(process.execPath, ['-e', 'process.exit(3)']);
  assert.equal(plain.status, 3, '시간 초과가 아닌 숫자 종료 코드는 그대로');
});

test('wall /api/dashboard/roles: loadSnapshot 미호출, ETag 304, cross-site 403', async () => {
  const home = makeHome();
  let snapshotCalls = 0;
  const loadRoles = createDashboardRolesReader(home, {
    listSessions: () => [{session: 'kadan-비서', alive: true, pid: 555}],
    readProcesses: () => ({ok: true, count: 1, rssMb: 120, sessions: [{session: 'kadan-비서', count: 1, rssMb: 120}]}),
    loadSleeping: () => ({sleeping: []}),
  });
  const server = createWallServer(() => { snapshotCalls++; return {}; }, {home, loadRoles});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const {port} = server.address();
  assert.notEqual(port, 8790, '운영 대시보드 포트로 시험하지 않는다');
  try {
    const r1 = await get(port, '/api/dashboard/roles');
    assert.equal(r1.status, 200);
    assert.equal(snapshotCalls, 0);
    const body = JSON.parse(r1.body);
    assert.equal(body.totals.live, 1);
    assert.ok(r1.headers.etag);

    const r2 = await get(port, '/api/dashboard/roles', {'if-none-match': r1.headers.etag});
    assert.equal(r2.status, 304);
    assert.equal(snapshotCalls, 0);

    const r3 = await get(port, '/api/dashboard/roles', {'sec-fetch-site': 'cross-site'});
    assert.equal(r3.status, 403);
  } finally {
    server.close();
    fs.rmSync(home, {recursive: true, force: true});
  }
});
