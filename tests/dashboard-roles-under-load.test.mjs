// Why: 다른 프로세스가 조회 캐시를 잠그거나 tmux·ps가 느릴 때도 역할 창구가 1초 안에 답하고(또는 모름이라고 말하고),
// 같은 서버의 다른 창구를 멈추지 않는지 본다. 부하는 잠금 하나·지연 주입으로만 만든다(기기 전체 부하 없음).
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {appendLedger} from '../src/ledger.mjs';
import {createDatabase, writeStorageMarker, appendStream, storagePath, storageSnapshot} from '../src/storage.mjs';
import {createDashboardRolesReader} from '../src/dashboard-roles.mjs';
import {createDashboardSleepingReader} from '../src/dashboard-sleeping.mjs';
import {createDashboardReaders, createAsyncProcessCache, runAsync} from '../src/commands/tree-wall.mjs';
import {openLedgerView} from '../src/ledger-view-store.mjs';
import {isBusy, readSourceTail, sourceAnchor, retryWhileBusy, TAIL_LIMIT} from '../src/source-tail.mjs';
import {createWallServer} from '../src/wall.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const isolatedSocket = process.env.KADAN_SOCKET && process.env.KADAN_SOCKET !== 'kadan';
const needsSocket = {skip: isolatedSocket ? false : '격리 KADAN_SOCKET 없음(node tests/run.mjs로 실행)'};

function makeHome(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-roles-load-')));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  createDatabase(home);
  writeStorageMarker(home, 'sqlite');
  return home;
}
const startOf = (role, pid, extra = {}) => ({kind: 'start', role, session: `kadan-${role}`, panePid: pid,
  roleProfile: 'worker', cmd: 'claude --model opus-x', cwd: '/repo/app', ...extra});
const sleepOf = role => ({kind: 'stop', role, session: `kadan-${role}`, by: '사람', sleep: true});
const session = (role, pid) => ({session: `kadan-${role}`, alive: true, pid});

// 조회 캐시 쓰기 잠금을 쥔다. 판독기는 요청마다 새로 여니 같은 프로세스의 다른 연결이어도 똑같이 막힌다.
function lockCache(t, home) {
  const db = new DatabaseSync(path.join(home, '.cache', 'ledger-view-v2.sqlite'));
  db.exec('PRAGMA busy_timeout=2000; BEGIN IMMEDIATE');
  let open = true;
  const release = () => { if (open) { open = false;db.exec('ROLLBACK');db.close(); } };
  t.after(release);
  return release;
}
// 바깥 읽기를 고정한 잠재움 판독기.
const sleepingReader = (home, listSessions = () => []) => createDashboardSleepingReader(home, {listSessions,
  settings: () => ({}), modelChoices: () => new Map([['opus-x', []]]), statCwd: () => ({ok: true}),
  exists: () => true, findPaths: () => []});
const rolesReader = (home, options = {}) => createDashboardRolesReader(home,
  {readProcesses: () => ({ok: true, count: 0, rssMb: 0, sessions: []}), ...options});

function request(port, url, headers = {}) {
  return new Promise((resolve, reject) => {
    const from = performance.now();
    http.get({host: '127.0.0.1', port, path: url, headers, agent: false}, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body, ms: performance.now() - from}));
    }).on('error', reject);
  });
}
async function serve(t, home, options) {
  const server = createWallServer(() => { throw new Error('화면 수집을 불렀음'); }, {home, warmAfterMs: 0, ...options});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close();server.closeAllConnections(); });
  assert.notEqual(server.address().port, 8790);
  return server.address().port;
}
// 자식 프로세스를 띄워 첫 출력 줄을 기다린다.
async function child(t, script, args, env = {}) {
  const proc = spawn(process.execPath, ['--input-type=module', '-e', script, ...args],
    {cwd: ROOT, env: {...process.env, ...env}, stdio: ['ignore', 'pipe', 'inherit']});
  t.after(() => { proc.kill('SIGKILL'); });
  const line = await new Promise((resolve, reject) => {
    proc.stdout.once('data', data => resolve(String(data).trim()));
    proc.once('exit', code => reject(new Error(`자식이 먼저 끝남: ${code}`)));
  });
  return {proc, line};
}

// ── 1. 별도 프로세스 잠금 + 별도 서버 프로세스 ──
test('다른 프로세스가 조회 캐시를 쥔 동안 roles는 1초 안에 200이고, 같은 서버의 다른 창구도 1초 안에 답한다',
  needsSocket, async t => {
    const home = makeHome(t);
    appendLedger(startOf('app-작업자', 1), home);
    appendLedger(startOf('app-잠든역할', 2), home);
    appendLedger(sleepOf('app-잠든역할'), home);
    const {line} = await child(t, `
      import {createWallServer} from './src/wall.mjs';
      import {createDashboardReaders} from './src/commands/tree-wall.mjs';
      const home = process.env.KADAN_HOME;
      const server = createWallServer(() => { throw new Error('no snapshot'); },
        {home, warmAfterMs: 0, ...createDashboardReaders(home)});
      server.listen(0, '127.0.0.1', () => console.log(server.address().port));`, [],
    // 시험 파일끼리 같이 쓰는 소켓 대신 이 시험만의 소켓(서버 없음)을 본다.
    {KADAN_HOME: home, KADAN_SOCKET: `krl${process.pid}`, KADAN_LITE_SOCKET: `krl${process.pid}`});
    const port = Number(line);
    assert.ok(port > 0 && port !== 8790);
    // 예열: 앞 값과 presets의 상태표 재료를 만든다.
    for (const name of ['roles', 'sleeping', 'presets', 'how-to']) {
      assert.equal((await request(port, `/api/dashboard/${name}`)).status, 200, name);
    }
    // 시험은 짧게 끝내려고 다 재면 바로 푼다. 15초를 다 쥔 실측은 카드 결과에 있다.
    const holder = await child(t, `
      import {DatabaseSync} from 'node:sqlite';
      const db = new DatabaseSync(process.argv[1]);
      db.exec('PRAGMA busy_timeout=2000; BEGIN IMMEDIATE');
      console.log('locked');
      setTimeout(() => { db.exec('ROLLBACK');db.close(); }, 15000);`,
    [path.join(home, '.cache', 'ledger-view-v2.sqlite')]);
    assert.equal(holder.line, 'locked');
    for (let round = 0; round < 3; round++) {
      const names = ['roles', 'sleeping', 'presets', 'how-to'];
      const got = await Promise.all(names.map(name => request(port, `/api/dashboard/${name}?fresh`)));
      for (const [i, res] of got.entries()) {
        assert.ok(res.ms <= 1000, `${names[i]} ${Math.round(res.ms)}ms`);
        if (names[i] !== 'presets') assert.equal(res.status, 200, `${names[i]}: ${res.body.slice(0, 120)}`);
      }
      const body = JSON.parse(got[0].body);
      assert.equal(body.sleeping[0].role, 'app-잠든역할');
      assert.equal(Object.hasOwn(body, 'sleepingStale'), false);
    }
    assert.equal(holder.proc.exitCode, null, '재는 내내 잠금을 쥐고 있었다');
  });

// ── 2. 잠긴 동안의 원본 꼬리 ──
test('잠긴 동안 새 start·관계표 등록을 반영하고 발령 줄은 손상으로 읽지 않는다. 풀리면 상태표와 같다', t => {
  const home = makeHome(t);
  const table = path.join(home, 'hierarchy.json');
  fs.writeFileSync(table, JSON.stringify({'app-감독': '@user', 'app-작업자': 'app-감독'}));
  appendLedger(startOf('app-작업자', 1), home);
  const read = rolesReader(home, {listSessions: () => [session('app-작업자', 2), session('app-새역할', 3)]});
  assert.deepEqual(read().live.map(r => [r.role, r.pidState, r.parent]),
    [['app-새역할', 'unknown', null], ['app-작업자', 'mismatch', null]]);
  const release = lockCache(t, home);
  appendLedger(startOf('app-작업자', 2), home);
  appendLedger(startOf('app-새역할', 3), home);
  appendLedger({kind: 'hierarchy-loaded', path: table}, home);
  appendLedger({kind: 'send', role: 'app-작업자', by: 'app-감독', taskId: 't-1', mailId: 'm-1', dispatchId: 'm-1',
    text: '발령'}, home);
  const kinds = storageSnapshot(home, db => db.prepare('SELECT payload FROM events').all()
    .map(row => JSON.parse(row.payload).kind));
  assert.ok(kinds.includes('dispatch'), '원본에 dispatch 줄이 있다');
  const locked = read();
  const expected = [['app-새역할', 'match', null], ['app-작업자', 'match', 'app-감독']];
  assert.deepEqual(locked.live.map(r => [r.role, r.pidState, r.parent]), expected);
  assert.equal(read.stats.tails, 1);
  release();
  const {collectedAt: _a, ...after} = read();
  const {collectedAt: _b, ...before} = locked;
  assert.deepEqual(after, before);
  assert.equal(read.stats.dashStarts, 2, '풀린 뒤 상태표에서 한 번 다시 읽는다');
});

test('잠긴 동안 붙은 손상 줄(broken·kind 없음·깨진 JSON)은 503이고, 다시 물어도 503이다', async t => {
  // 저장소는 깨진 JSON을 SQL로는 받지 않는다(제약·식 색인). 파일이 밖에서 망가진 경우를 바이트로 만든다.
  const breakJson = home => {
    appendLedger({kind: 'watch-cycle', by: 'broken-later'}, home);
    const db = new DatabaseSync(storagePath(home));db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const {payload} = db.prepare('SELECT payload FROM events ORDER BY rowid DESC LIMIT 1').get();
    db.close();
    const bytes = fs.readFileSync(storagePath(home));
    let hits = 0;
    for (let at = bytes.indexOf(payload); at >= 0; at = bytes.indexOf(payload, at + 1)) { bytes[at] = 0x78;hits++; }
    assert.ok(hits >= 1);
    fs.writeFileSync(storagePath(home), bytes);
  };
  for (const add of [home => appendStream(home, 'ledger.jsonl', {broken: true}),
    home => appendStream(home, 'ledger.jsonl', {by: 'watch'}), breakJson]) {
    const home = makeHome(t);
    appendLedger(startOf('app-작업자', 1), home);
    appendLedger(startOf('app-잠든역할', 2), home);
    appendLedger(sleepOf('app-잠든역할'), home);
    const loadRoles = rolesReader(home, {listSessions: () => [session('app-작업자', 1)]});
    const loadSleeping = sleepingReader(home);
    const port = await serve(t, home, {loadRoles, loadSleeping});
    assert.equal((await request(port, '/api/dashboard/roles')).status, 200);
    assert.equal((await request(port, '/api/dashboard/sleeping')).status, 200);
    lockCache(t, home);
    add(home);
    for (const [i, name] of ['roles', 'sleeping', 'roles', 'sleeping'].entries()) {
      const res = await request(port, `/api/dashboard/${name}?fresh`);
      assert.equal(res.status, 503, `${name} ${add}`);
      // 잠금 때문이 아니라 꼬리에서 손상을 보고 낸 503이다.
      if (i < 2) assert.match(res.body, /원장 손상/, `${name} ${add}`);
      assert.ok(res.ms <= 1000, `${name} ${Math.round(res.ms)}ms`);
    }
  }
});

// ── 잠긴 동안의 사건 간 연결(2라운드, 16db873f-1) ──
const TASKS = 'tasks/events.jsonl', MAIL = 'mail/events.jsonl', SYSTEM = 'system/events.jsonl';
const lastOrder = home => storageSnapshot(home, db => Math.max(0, ...db.prepare('SELECT payload FROM events').all()
  .map(row => JSON.parse(row.payload)._ledgerOrder ?? 0)));
const letter = (mailId, extra = {}) => ({kind: 'send', role: 'app-작업자', by: 'app-감독', transport: 'mailbox', mailId,
  ...extra});
const task = (mailId, extra = {}) => ({role: 'app-작업자', by: 'app-감독', taskId: 't-1', mailId, dispatchId: mailId,
  ...extra});
// 순번을 직접 적어 넣는다(appendLedger는 어긋난 줄을 만들지 않는다). rows: [흐름, 순번 차이, 사건].
const put = (home, ...rows) => {
  const last = lastOrder(home);
  for (const [stream, step, value] of rows) appendStream(home, stream, {...value, _ledgerOrder: last + step});
};
async function linkedHome(t) {
  const home = makeHome(t);
  appendLedger(startOf('app-작업자', 1), home);
  appendLedger(startOf('app-잠든역할', 2), home);
  appendLedger(sleepOf('app-잠든역할'), home);
  appendLedger(letter('m-옛우편'), home);
  appendLedger({kind: 'send', ...task('m-옛발령'), expectReply: true}, home);
  const port = await serve(t, home, {loadRoles: rolesReader(home, {listSessions: () => [session('app-작업자', 1)]}),
    loadSleeping: sleepingReader(home)});
  const both = () => Promise.all(['roles', 'sleeping'].map(name => request(port, `/api/dashboard/${name}?fresh`)));
  assert.deepEqual((await both()).map(res => res.status), [200, 200]);
  return {home, both};
}

for (const [name, add] of Object.entries({
  '짝 없는 dispatch': home => put(home, [TASKS, 1, {kind: 'dispatch', ...task('m-1')}]),
  '짝 없는 작업 send': home => put(home, [MAIL, 1, {kind: 'send', ...task('m-1')}]),
  'send와 다른 dispatch': home => put(home, [MAIL, 1, {kind: 'send', ...task('m-1')}],
    [TASKS, 1, {kind: 'dispatch', ...task('m-1', {taskId: 't-2'})}]),
  '전체 순번 누락': home => put(home, [SYSTEM, 2, startOf('app-작업자', 99)]),
  '전체 순번 중복': home => put(home, [SYSTEM, 1, startOf('app-작업자', 99)], [MAIL, 1, letter('m-1')]),
  '흐름 안 순번 되돌아감': home => put(home, [SYSTEM, 2, startOf('app-작업자', 99)], [SYSTEM, 1, {kind: 'watch-cycle'}]),
  '꼬리 안 우편 중복': home => put(home, [MAIL, 1, letter('m-1')], [MAIL, 2, letter('m-1')]),
  '잠금 전 우편과 중복': home => put(home, [MAIL, 1, letter('m-옛우편')]),
})) {
  test(`잠긴 동안 사건 간 손상은 503이고 풀려도 503이다: ${name}`, async t => {
    const {home, both} = await linkedHome(t), release = lockCache(t, home);
    add(home);
    for (const res of await both()) {
      assert.equal(res.status, 503);
      assert.match(res.body, /원장 손상/);
    }
    release();
    assert.deepEqual((await both()).map(res => res.status), [503, 503], '정상 조회와 같은 판정');
  });
}

test('잠긴 동안 앞 꼬리에서 본 우편이 다음 꼬리에 또 붙으면 503이다', async t => {
  const {home, both} = await linkedHome(t);
  lockCache(t, home);
  put(home, [MAIL, 1, letter('m-1')]);
  assert.deepEqual((await both()).map(res => res.status), [200, 200]);
  put(home, [MAIL, 1, letter('m-1')]);
  for (const res of await both()) assert.match(`${res.status} ${res.body}`, /^503 .*원장 손상/);
});

test('잠긴 동안 정상 발령과, 잠금 전 발령을 가리키는 완료·완료 우편은 200이다', async t => {
  const {home, both} = await linkedHome(t), release = lockCache(t, home);
  appendLedger({kind: 'send', ...task('m-새발령', {taskId: 't-2'})}, home);
  put(home, [TASKS, 1, {kind: 'done', role: 'app-작업자', taskId: 't-1', result: 'ok', completionMailId: 'm-완료'}],
    [MAIL, 2, {kind: 'send', role: 'app-감독', by: 'app-작업자', mailId: 'm-완료', transport: 'mailbox',
      systemGenerated: 'task-completion', completion: true, replyFinal: true, replyTo: 'm-옛발령',
      completionTaskId: 't-1', result: 'ok'}]);
  const locked = await both();
  assert.deepEqual(locked.map(res => res.status), [200, 200], locked.map(res => res.body).join());
  release();
  const free = await both();
  assert.deepEqual(free.map(res => res.status), [200, 200], free.map(res => res.body).join());
});

test('다른 프로세스가 새 우편을 캐시에 적용한 뒤 다시 잠가도 그 우편을 중복으로 읽지 않는다', async t => {
  const {home, both} = await linkedHome(t);
  appendLedger(letter('m-1'), home);
  rolesReader(home, {listSessions: () => []})(); // 다른 판독기가 캐시를 앞까지 적용한다
  lockCache(t, home);
  assert.deepEqual((await both()).map(res => res.status), [200, 200]);
  put(home, [MAIL, 1, letter('m-1')]);
  for (const res of await both()) assert.match(`${res.status} ${res.body}`, /^503 .*원장 손상/, '진짜 중복은 잡는다');
});

// 원본 DB 파일의 내용만 바꾼다(같은 파일). from의 내용으로 덮어쓴다.
function overwrite(home, from) {
  for (const dir of [home, from]) {
    const db = new DatabaseSync(storagePath(dir));db.exec('PRAGMA wal_checkpoint(TRUNCATE)');db.close();
  }
  fs.writeFileSync(storagePath(home), fs.readFileSync(storagePath(from)));
}
test('원본 꼬리: 이어 붙은 줄만 주고, 파일 교체·제자리 복원·복원 뒤 덧붙임·상한 초과는 이어 가지 않는다(null)', t => {
  const seed = (...roles) => {
    const home = makeHome(t);
    roles.forEach((role, i) => appendLedger(startOf(role, i + 1), home));
    return home;
  };
  const anchorOf = home => storageSnapshot(home, db => sourceAnchor(home, db));
  const home = seed('가', '나'), anchor = anchorOf(home);
  assert.deepEqual(readSourceTail(home, anchor).entries, []);
  appendLedger({kind: 'watch-cycle', by: 'watch'}, home);
  appendLedger(startOf('다', 3), home);
  const tail = readSourceTail(home, anchor);
  assert.deepEqual([tail.entries.map(e => e.kind), tail.corrupt], [['watch-cycle', 'start'], false]);
  assert.deepEqual(readSourceTail(home, tail.next).entries, [], '기준점을 옮기면 같은 줄을 다시 읽지 않는다');
  assert.equal(readSourceTail(home, anchor, {limit: 1}), null, '상한 초과');
  assert.ok(readSourceTail(home, anchor, {limit: 2}), '상한과 같으면 이어 간다');
  assert.equal(TAIL_LIMIT, 5000);

  const same = seed('가', '나'), sameAnchor = anchorOf(same);
  overwrite(same, seed('가', '라'));
  assert.equal(readSourceTail(same, sameAnchor), null, '끝 번호가 같은 제자리 복원');
  const grown = seed('가', '나'), grownAnchor = anchorOf(grown);
  overwrite(grown, seed('가', '라', '마'));
  assert.equal(readSourceTail(grown, grownAnchor), null, '덮어쓴 뒤 줄이 더 붙은 복원');
  const shrunk = seed('가', '나'), shrunkAnchor = anchorOf(shrunk);
  overwrite(shrunk, seed('가'));
  assert.equal(readSourceTail(shrunk, shrunkAnchor), null, '번호 감소');
  const moved = seed('가', '나'), movedAnchor = anchorOf(moved);
  overwrite(moved, moved);
  const copy = `${storagePath(moved)}.new`;
  fs.copyFileSync(storagePath(moved), copy);
  fs.renameSync(copy, storagePath(moved));
  assert.equal(readSourceTail(moved, movedAnchor), null, '같은 내용의 다른 파일로 교체');
});

test('잠긴 동안 제자리 복원이면 앞 값을 쓰지 않고 roles·sleeping 모두 503이다', async t => {
  const fill = (home, last) => {
    appendLedger(startOf('app-잠든역할', 1), home);
    appendLedger(sleepOf('app-잠든역할'), home);
    appendLedger(startOf(last, 2), home);
    return home;
  };
  const home = fill(makeHome(t), 'app-작업자');
  const port = await serve(t, home, {loadRoles: rolesReader(home, {listSessions: () => []}),
    loadSleeping: sleepingReader(home)});
  for (const name of ['roles', 'sleeping']) assert.equal((await request(port, `/api/dashboard/${name}`)).status, 200);
  lockCache(t, home);
  overwrite(home, fill(makeHome(t), 'app-다른역할'));
  for (const name of ['roles', 'sleeping']) {
    const res = await request(port, `/api/dashboard/${name}?fresh`);
    assert.equal(res.status, 503, name);
    assert.ok(res.ms <= 1000, `${name} ${Math.round(res.ms)}ms`);
  }
});

test('잠긴 동안 5,000줄 넘게 붙으면 읽지 않고 roles·sleeping 모두 503이고, 풀리면 200이다', async t => {
  const home = makeHome(t);
  appendLedger(startOf('app-작업자', 1), home);
  const port = await serve(t, home, {loadRoles: rolesReader(home, {listSessions: () => []}),
    loadSleeping: sleepingReader(home)});
  for (const name of ['roles', 'sleeping']) assert.equal((await request(port, `/api/dashboard/${name}`)).status, 200);
  const release = lockCache(t, home);
  const db = new DatabaseSync(storagePath(home));
  db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?)
    INSERT INTO events(stream,seq,payload) SELECT 'test/bulk.jsonl',i,'{}' FROM n`).run(TAIL_LIMIT + 1);
  db.close();
  for (const name of ['roles', 'sleeping']) {
    const res = await request(port, `/api/dashboard/${name}?fresh`);
    assert.equal(res.status, 503, name);
    assert.ok(res.ms <= 1000, `${name} ${Math.round(res.ms)}ms`);
  }
  release();
  for (const name of ['roles', 'sleeping']) {
    assert.equal((await request(port, `/api/dashboard/${name}?fresh`)).status, 200, name);
  }
});

// ── 앞 값이 없는 첫 요청 ──
test('앞 값 없이 잠겨 있으면: 곧 풀리면 200, 계속 잠겨 있으면 1초 안에 503이고 그동안 다른 요청은 막히지 않는다', async t => {
  const home = makeHome(t);
  appendLedger(startOf('app-작업자', 1), home);
  // 캐시 파일만 만들어 둔다(판독기의 앞 값은 없다).
  rolesReader(home, {listSessions: () => []})();
  const cold = () => rolesReader(home, {listSessions: () => [session('app-작업자', 1)]});
  let release = lockCache(t, home);
  const port = await serve(t, home, {loadRoles: cold(), loadSleeping: sleepingReader(home)});
  const pending = request(port, '/api/dashboard/roles');
  await pause(100);
  assert.ok((await request(port, '/api/dashboard/how-to')).ms < 500, '기다리는 동안 이벤트 루프가 비어 있다');
  release();
  const res = await pending;
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).totals.live, 1);

  release = lockCache(t, home);
  const longPort = await serve(t, home, {loadRoles: cold(), loadSleeping: sleepingReader(home)});
  let done = 0;
  const slow = ['roles', 'sleeping'].map(name => request(longPort, `/api/dashboard/${name}`)
    .then(got => { done++;return got; }));
  await pause(100);
  assert.ok((await request(longPort, '/api/dashboard/how-to')).ms < 500);
  assert.equal(done, 0, '첫 요청은 아직 다시 해 보는 중');
  for (const got of await Promise.all(slow)) {
    assert.equal(got.status, 503);
    assert.ok(got.ms <= 1000, `${Math.round(got.ms)}ms`);
    assert.match(got.body, /다른 프로세스가 쓰는 중/);
  }
  release();
  assert.equal((await request(longPort, '/api/dashboard/roles?fresh')).status, 200, '풀리면 다음 요청은 정상');
});

test('retryWhileBusy·isBusy: 잠금만 다시 해 보고 손상·입출력 오류는 바로 던진다', async () => {
  const busy = Object.assign(new Error('database is locked'), {errcode: 5});
  assert.equal(isBusy(busy), true);
  assert.equal(isBusy({errcode: 517, message: 'x'}), true, 'SQLITE_BUSY_SNAPSHOT');
  assert.equal(isBusy(new Error('SQLITE_BUSY: 대기')), true);
  for (const [errcode, message] of [[11, 'database disk image is malformed'], [10, 'disk I/O error'],
    [6, 'database table is locked'], [26, 'file is not a database']]) {
    assert.equal(isBusy(Object.assign(new Error(message), {errcode})), false, message);
  }
  assert.equal(isBusy(null), false);
  let tries = 0;
  assert.equal(await retryWhileBusy(() => { if (++tries < 3) throw busy;return 'ok'; }, {everyMs: 1}), 'ok');
  const broken = new Error('손상');
  tries = 0;
  await assert.rejects(retryWhileBusy(() => { tries++;throw broken; }, {everyMs: 1}), broken);
  assert.equal(tries, 1);
  await assert.rejects(retryWhileBusy(() => { throw busy; }, {everyMs: 1, totalMs: 5}),
    error => error.status === 503 && error.cause === busy);
});

test('openLedgerView busyMs: 기본은 15초, 0은 0, 음수·소수·글자·무한대는 거절한다', t => {
  const home = makeHome(t);
  appendLedger(startOf('app-작업자', 1), home);
  const timeoutOf = options => {
    const seen = [], {exec} = DatabaseSync.prototype;
    DatabaseSync.prototype.exec = function (sql) { seen.push(sql);return exec.call(this, sql); };
    try { openLedgerView(home, options).close(); } finally { DatabaseSync.prototype.exec = exec; }
    return seen.map(sql => /busy_timeout=(\d+)/.exec(sql)?.[1]).filter(Boolean).map(Number)[0];
  };
  assert.deepEqual([timeoutOf(), timeoutOf({busyMs: 0}), timeoutOf({busyMs: undefined})], [15000, 0, 15000]);
  for (const busyMs of [-1, 1.5, '0', Infinity, NaN, null]) {
    assert.throws(() => openLedgerView(home, {busyMs}), RangeError, String(busyMs));
  }
});

// ── 두 번째 잠금: 역할 목록을 읽은 뒤 세션 조회를 기다리는 동안 잠긴다 ──
test('세션 조회 대기 중 잠기면: 우편과 무관한 줄뿐이면 표식 없음, 우편·수명 줄이면 stale, 풀리면 사라진다', async t => {
  const home = makeHome(t);
  appendLedger(startOf('app-잠든역할', 1), home);
  appendLedger(sleepOf('app-잠든역할'), home);
  appendLedger(startOf('app-다른역할', 2), home);
  const loadSleeping = sleepingReader(home);
  let during = () => {};
  const read = rolesReader(home, {listSessions: async () => { await pause(1);during();return []; },
    loadSleeping: result => loadSleeping.withSessions(result)});
  const plain = await read();
  assert.deepEqual([plain.sleeping.length, Object.hasOwn(plain, 'sleepingStale')], [1, false]);

  let release;
  during = () => {
    release = lockCache(t, home);
    appendLedger({kind: 'watch-cycle', by: 'watch'}, home);
    appendLedger({kind: 'plan', by: '사람'}, home);
  };
  const neutral = await read();
  assert.deepEqual([neutral.sleeping.length, Object.hasOwn(neutral, 'sleepingStale')], [1, false]);
  during = () => {};
  assert.equal(Object.hasOwn(loadSleeping(), 'stale'), false);

  appendLedger({kind: 'send', role: 'app-잠든역할', by: 'app-감독', transport: 'mailbox', mailId: 'm-1',
    text: '안녕'}, home);
  const stale = await read();
  assert.equal(stale.sleepingStale, true);
  const kept = loadSleeping();
  assert.deepEqual([kept.stale, kept.sleeping[0].unreadMail], [true, 0]);
  appendLedger({kind: 'watch-cycle', by: 'watch'}, home);
  assert.equal(loadSleeping().stale, true, '뒤에 무관한 줄이 붙어도 표식은 남는다');
  appendLedger(sleepOf('app-다른역할'), home);
  assert.equal((await read()).sleeping.length, 1, '잠긴 동안은 앞 목록');

  release();
  const after = await read();
  assert.equal(Object.hasOwn(after, 'sleepingStale'), false);
  const {collectedAt: _a, ...body} = loadSleeping();
  const {collectedAt: _b, ...fresh} = sleepingReader(home)();
  assert.deepEqual(body, fresh, '새 판독기가 상태표에서 읽은 본문과 같다');
  assert.deepEqual(after.sleeping.map(item => item.role), fresh.sleeping.map(item => item.role));
  assert.deepEqual(fresh.sleeping.map(item => [item.role, item.unreadMail]).sort(),
    [['app-다른역할', 0], ['app-잠든역할', 1]]);
});

// 2라운드 16db873f-2: 기다리는 동안 생긴 손상을 잠재움 판독기가 먼저 본다.
test('세션 조회 대기 중 원장이 손상되면 진행 중 요청과 합류한 요청 모두 503이다', needsSocket, async t => {
  const home = makeHome(t);
  appendLedger(startOf('app-작업자', 1), home);
  const calls = slowTmux(t, 0.3);
  // 바쁜 기계에서 가짜 tmux가 늦게 떠도 세션 대기 한도에 걸리지 않게 넉넉히 둔다(이 시험은 시간을 보지 않는다).
  const port = await serve(t, home, createDashboardReaders(home, {sessionWaitMs: 10_000}));
  const roles = () => request(port, '/api/dashboard/roles?fresh');
  assert.equal((await roles()).status, 200);
  const pending = roles();
  for (const until = Date.now() + 5000; calls() < 2 && Date.now() < until;) await pause(5);
  assert.equal(calls(), 2, '두 번째 세션 조회가 시작됐다');
  lockCache(t, home);
  appendStream(home, 'ledger.jsonl', {broken: true});
  for (const res of await Promise.all([pending, roles()])) assert.match(`${res.status} ${res.body}`, /^503 .*원장 손상/);
  assert.equal(calls(), 2, '합류한 요청은 같은 조립을 기다렸다');
  assert.equal((await roles()).status, 503);
});

function bulk(home) {
  const db = new DatabaseSync(storagePath(home));
  db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?)
    INSERT INTO events(stream,seq,payload) SELECT 'test/bulk.jsonl',i,'{}' FROM n`).run(TAIL_LIMIT + 1);
  db.close();
}
// 3라운드 ccddedbe-1: 잠재움 판독기에 앞 값이 없어 손상을 못 보고 잠금 오류만 내는 경우.
for (const [name, {warm = false, direct = false, add, status}] of Object.entries({
  '첫 요청, 순번 누락': {add: home => put(home, [SYSTEM, 2, startOf('app-작업자', 99)]), status: 503},
  '예열 뒤 직접 sleeping이 먼저 503, 순번 누락': {warm: true, direct: true, status: 503,
    add: home => put(home, [SYSTEM, 2, startOf('app-작업자', 99)])},
  '예열 뒤 직접 sleeping이 먼저 503, 상한 초과': {warm: true, direct: true, add: bulk, status: 503},
  '첫 요청, 정상 감시 주기 줄(대조군)': {add: home => appendLedger({kind: 'watch-cycle', by: 'watch'}, home), status: 200},
})) {
  test(`세션 조회 대기 중 잠기고 잠재움 앞 값이 없을 때 roles는 ${status}: ${name}`, needsSocket, async t => {
    const home = makeHome(t);
    appendLedger(startOf('app-작업자', 1), home);
    slowTmux(t, 0.4);
    const port = await serve(t, home, createDashboardReaders(home, status === 503 ? {sessionWaitMs: 10_000} : {}));
    const get = path => request(port, `/api/dashboard/${path}?fresh`);
    if (warm) for (const path of ['roles', 'sleeping']) assert.equal((await get(path)).status, 200);
    const pending = get('roles');
    await get('how-to'); // 뒤에 보낸 요청이 끝났으면 roles는 원장을 읽고 세션을 기다리는 중이다
    lockCache(t, home);
    add(home);
    if (direct) assert.equal((await get('sleeping')).status, 503);
    for (const res of await Promise.all([pending, get('roles')])) {
      assert.equal(res.status, status, res.body);
      if (status === 503) continue;
      assert.equal(JSON.parse(res.body).sleeping, null);
      assert.ok(res.ms < 2000, `${Math.round(res.ms)}ms`);
    }
  });
}

test('원본 꼬리: 새 우편이 없으면 우편 ID 집합을 그대로 쓰고, 있을 때만 복제하며, 풀리면 비운다', t => {
  const home = makeHome(t), read = rolesReader(home, {listSessions: () => []});
  appendLedger(startOf('app-작업자', 1), home);
  read();
  const anchorOf = () => storageSnapshot(home, db => sourceAnchor(home, db));
  const anchor = anchorOf(), release = lockCache(t, home);
  assert.equal(readSourceTail(home, anchor).next.mails, anchor.mails, '빈 꼬리');
  appendLedger({kind: 'watch-cycle', by: 'watch'}, home);
  const quiet = readSourceTail(home, anchor).next;
  assert.equal(quiet.mails, anchor.mails, '우편이 아닌 줄');
  appendLedger(letter('m-1'), home);
  const grown = readSourceTail(home, quiet).next;
  assert.deepEqual([[...quiet.mails], [...grown.mails]], [[], ['m-1']], '앞 기준점의 집합은 그대로');
  assert.equal(readSourceTail(home, grown).next.mails, grown.mails);
  release();
  read();
  assert.equal(anchorOf().mails.size, 0);
});

test('세션 조회 대기 중: 잠기지 않은 손상·상한 초과도 503이고, 원장과 무관한 실패는 sleeping만 모름이다', async t => {
  for (const [during, message] of [
    [home => put(home, [SYSTEM, 2, startOf('app-작업자', 99)]), /순번 누락/],
    [home => { lockCache(t, home);bulk(home); }, /이어 읽지 못했습니다/]]) {
    const home = makeHome(t);
    appendLedger(startOf('app-작업자', 1), home);
    const loadSleeping = sleepingReader(home);
    let act = () => {};
    const read = rolesReader(home, {listSessions: async () => { await pause(1);act();return []; },
      loadSleeping: (sessions, budget) => loadSleeping.withSessions(sessions, budget)});
    await read();
    act = () => during(home);
    await assert.rejects(read(), error => error.status === 503 && message.test(error.message));
  }
  const home = makeHome(t);
  appendLedger(startOf('app-작업자', 1), home);
  const read = rolesReader(home, {listSessions: async () => [], loadSleeping: async sessions => {
    throw new Error(`sleep down ${sessions.ok}`);
  }});
  const body = await read();
  assert.deepEqual([body.live, body.sleeping], [[], null]);
});

test('잠긴 동안에도 원장·조회 캐시에 쓰지 않는다', t => {
  const home = makeHome(t);
  appendLedger(startOf('app-작업자', 1), home);
  const read = rolesReader(home, {listSessions: () => []});
  read();
  const rows = () => storageSnapshot(home, db => db.prepare('SELECT count(*) AS n FROM events').get().n);
  const before = rows();
  lockCache(t, home);
  for (let i = 0; i < 5; i++) read();
  assert.equal(rows(), before);
  assert.equal(read.stats.dashStarts, 1);
});

// ── 3. 느린 tmux·ps, 겹친 요청 ──
// PATH 앞에 tmux 대리 실행 파일을 둔다: list-sessions는 기록하고 seconds만큼 늦춘 뒤 한 줄을 낸다. 실제 tmux는 부르지 않는다.
function slowTmux(t, seconds) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-roles-slow-'));
  const log = path.join(dir, 'calls.log'), old = process.env.PATH;
  fs.writeFileSync(log, '');
  fs.writeFileSync(path.join(dir, 'tmux'), `#!/bin/sh
case "$*" in *list-sessions*) echo x >> '${log}'; sleep ${seconds};; esac
exit 1
`, {mode: 0o755});
  process.env.PATH = `${dir}:${old}`;
  t.after(() => { process.env.PATH = old;fs.rmSync(dir, {recursive: true, force: true}); });
  return () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length;
}

test('겹친 roles 요청 8건은 조립 1번을 같이 쓰고, 끝나면 다음 요청은 새로 읽는다', needsSocket, async t => {
  const home = makeHome(t);
  appendLedger(startOf('app-작업자', 1), home);
  const calls = slowTmux(t, 0.2);
  const readers = createDashboardReaders(home);
  const port = await serve(t, home, readers);
  const eight = await Promise.all(Array.from({length: 8}, () => request(port, '/api/dashboard/roles')));
  assert.deepEqual([...new Set(eight.map(res => res.status))], [200]);
  assert.equal(new Set(eight.map(res => res.body)).size, 1, '만든 시각까지 같은 본문 = 조립 1번');
  assert.equal(calls(), 1);
  await pause(5);
  const next = await request(port, '/api/dashboard/roles');
  assert.notEqual(next.body, eight[0].body, '재사용 시간이 없다');
  assert.equal(calls(), 2);
  const shared = readers.loadRoles();
  assert.equal(readers.loadRoles(), shared, '진행 중이면 같은 Promise');
  await shared;
});

test('세션 조회가 대기 한도를 넘으면 0명이 아니라 모름(null)이고, 다른 창구는 막히지 않는다', needsSocket, async t => {
  const home = makeHome(t);
  appendLedger(startOf('app-잠든역할', 1), home);
  appendLedger(sleepOf('app-잠든역할'), home);
  // 하위 역할이 있어야 children.live가 세션 목록에 달린다.
  const table = path.join(home, 'hierarchy.json');
  fs.writeFileSync(table, JSON.stringify({'app-잠든역할': '@user', 'app-하위': 'app-잠든역할'}));
  appendLedger({kind: 'hierarchy-loaded', path: table}, home);
  slowTmux(t, 1.5);
  const port = await serve(t, home, createDashboardReaders(home, {sessionWaitMs: 200}));
  const roles = request(port, '/api/dashboard/roles'), sleeping = request(port, '/api/dashboard/sleeping');
  await pause(50);
  assert.ok((await request(port, '/api/dashboard/how-to')).ms < 500);
  const res = await roles, body = JSON.parse(res.body);
  assert.deepEqual([res.status, body.sessionsOk, body.live, body.totals.live], [200, false, null, null]);
  assert.ok(res.ms <= 1200, `${Math.round(res.ms)}ms`);
  const slept = await sleeping;
  assert.equal(slept.status, 200);
  assert.equal(JSON.parse(slept.body).sleeping[0].children.live, null);
});

// 이벤트 루프가 자식의 시간 제한을 넘겨 막히면 execFile은 오류 없이 빈 출력을 준다. 입출력 콜백 안에서 막아야 재현된다.
test('runAsync: 이벤트 루프가 막힌 사이 끝난 자식은 성공이 아니라 status null이고, roles는 0명으로 읽지 않는다', async t => {
  const blocked = () => {
    const got = runAsync('/bin/sh', ['-c', 'sleep 0.1; echo one-session'], {timeout: 300});
    fs.readFile('/etc/hosts', () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700));
    return got;
  };
  const result = await blocked();
  assert.equal(result.status, null, JSON.stringify(result));
  const home = makeHome(t);
  const read = rolesReader(home, {listSessions: async () => {
    const got = await blocked();
    if (got.status !== 0) throw new Error('모름');
    return got.stdout.split('\n').filter(Boolean).map(name => ({session: name, alive: true}));
  }});
  const body = await read();
  assert.deepEqual([body.sessionsOk, body.live, body.totals.live], [false, null, null]);
});

test('프로세스 조회 기억: 15초 뒤엔 옛 값을 바로 주며 뒤에서 한 번만 새로 읽고, 60초를 넘으면 기다린다', async () => {
  let clock = 0, calls = 0, finish;
  const collect = () => { calls++;return new Promise((resolve, reject) => { finish = {resolve, reject}; }); };
  const read = createAsyncProcessCache(collect, {now: () => clock, waitMs: 30});
  const value = n => ({ok: true, count: n});
  const first = read(), joined = read();
  await pause(0);
  clock = 1000;
  finish.resolve(value(1));
  assert.deepEqual([await first, await joined, calls], [value(1), value(1), 1]);
  clock = 15_999;
  assert.deepEqual([read(), calls], [value(1), 1], '끝난 시각부터 15초까지 기억한 값');
  clock = 16_000;
  assert.deepEqual([read(), read()], [value(1), value(1)], '기다리지 않고 옛 값');
  await pause(0);
  assert.equal(calls, 2, '뒤에서 한 번만');
  finish.resolve(value(2));
  await pause(0);
  assert.deepEqual([read(), calls], [value(2), 2]);

  clock = 16_000 + 60_000;
  const old = read();
  assert.equal(typeof old.then, 'function', '60초를 넘은 값은 쓰지 않는다');
  assert.deepEqual(await old, {ok: false, reason: '시간 초과'});
  finish.resolve(value(3));
  await pause(0);
  assert.deepEqual([read(), calls], [value(3), 3], '늦게 끝난 결과는 다음 요청이 쓴다');

  clock += 20_000;
  read();
  await pause(0);
  finish.reject(new Error('ps down'));
  await pause(0);
  assert.deepEqual(read(), {ok: false, reason: 'ps down'}, '뒤에서 난 오류는 던지지 않고 모름이 된다');
});

test('프로세스 조회가 대기 한도를 넘으면 processesOk: false로 1초 안에 답한다', async t => {
  const home = makeHome(t);
  const readProcesses = createAsyncProcessCache(() => new Promise(() => {}), {waitMs: 150});
  const port = await serve(t, home, {loadRoles: rolesReader(home, {readProcesses,
    listSessions: () => [session('app-작업자', 1)]})});
  const res = await request(port, '/api/dashboard/roles'), body = JSON.parse(res.body);
  assert.deepEqual([res.status, body.processesOk, body.totals.live, body.totals.rssMb], [200, false, 1, null]);
  assert.ok(res.ms <= 1000, `${Math.round(res.ms)}ms`);
});

// 2라운드 16db873f-3. 세션 조회는 모듈이 하나를 같이 쓰므로(늦은 tmux가 뒤 시험에 남는다) 이 시험은 파일 맨 끝에 둔다.
test('앞 값 없는 첫 요청도 잠금 재시도와 세션 대기를 더해 2초 안에 답하고 다른 창구를 막지 않는다', needsSocket, async t => {
  const seed = () => {
    const home = makeHome(t);
    appendLedger(startOf('app-작업자', 1), home);
    appendLedger(startOf('app-잠든역할', 2), home);
    appendLedger(sleepOf('app-잠든역할'), home);
    rolesReader(home, {listSessions: () => []})(); // 캐시 파일만 만든다
    return home;
  };
  slowTmux(t, 4);
  const waiting = seed(), locked = seed();
  const waitingPort = await serve(t, waiting, createDashboardReaders(waiting));
  const lockedPort = await serve(t, locked, createDashboardReaders(locked));
  // (1) 세션을 기다리는 동안 잠긴다. (2) 처음부터 잠겨 있다가 0.45초 뒤 풀리고, 그다음 세션을 기다린다.
  const release = lockCache(t, locked);
  const first = request(waitingPort, '/api/dashboard/roles');
  const later = ['roles', 'sleeping'].map(name => request(lockedPort, `/api/dashboard/${name}`));
  setTimeout(release, 450);
  // 뒤에 보낸 요청이 답을 받았으면 앞의 roles는 이미 원장을 읽고 세션을 기다리는 중이다.
  assert.equal((await request(waitingPort, '/api/dashboard/how-to')).status, 200);
  lockCache(t, waiting);
  assert.ok((await request(waitingPort, '/api/dashboard/how-to')).ms < 500);
  const results = await Promise.all([first, ...later]);
  for (const [i, res] of results.entries()) {
    assert.equal(res.status, 200, `${i}: ${res.body}`);
    assert.ok(res.ms < 2000, `${i}: ${Math.round(res.ms)}ms`);
  }
  const [during, after, slept] = results.map(res => JSON.parse(res.body));
  assert.deepEqual([during.sessionsOk, during.live, during.sleeping], [false, null, null]);
  assert.deepEqual([after.sessionsOk, after.live, after.sleeping.length], [false, null, 1]);
  assert.equal(slept.sleeping.length, 1);
});
