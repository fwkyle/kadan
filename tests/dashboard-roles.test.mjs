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
import {createDashboardReaders} from '../src/commands/tree-wall.mjs';
import {spawnSync} from 'node:child_process';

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
    const reader = createDashboardRolesReader(home, {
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
  const reader = createDashboardRolesReader(home, {now: () => clock,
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
    while (started.length < 2) await new Promise(resolve => setTimeout(resolve, 5));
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
test('createDashboardReaders 역할 창구: 격리 tmux 세션 목록을 비동기로 읽고, 서버 없음은 빈 목록이다',
  {skip: isolatedSocket ? false : '격리 KADAN_SOCKET 없음(node tests/run.mjs로 실행)'}, async () => {
    const home = makeDbHome();
    const session = 'kadan-app-격리역할';
    try {
      const {loadRoles} = createDashboardReaders(home);
      const pending = loadRoles();
      assert.equal(typeof pending.then, 'function', '실제 OS 조회는 Promise로 기다린다');
      const none = await pending;
      assert.deepEqual([none.sessionsOk, none.live], [true, []], 'tmux 서버 없음은 세션 없음으로 확인된 것이다');
      const made = spawnSync('tmux', ['-L', isolatedSocket, 'new-session', '-d', '-s', session, 'sleep 30']);
      assert.equal(made.status, 0, String(made.stderr));
      const out = await loadRoles();
      assert.equal(out.sessionsOk, true);
      assert.deepEqual(out.live.map(r => r.session), [session]);
    } finally {
      spawnSync('tmux', ['-L', isolatedSocket, 'kill-session', '-t', `=${session}`]);
      fs.rmSync(home, {recursive: true, force: true});
    }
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
