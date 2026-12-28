import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {appendLedger} from '../src/ledger.mjs';
import {appendRow, createDatabase, writeStorageMarker, transaction} from '../src/storage.mjs';
import {ledgerStreams} from '../src/ledger-domains.mjs';
import {CHECKPOINT_EVERY, readLedgerViewPage} from '../src/ledger-view.mjs';
import {ledgerViewPath} from '../src/ledger-view-store.mjs';
import {createDashboardSummaryReader} from '../src/dashboard-summary-reader.mjs';

// 2026-12-18(A+): 조회 캐시 v2는 영역마다 CHECKPOINT_EVERY 순번마다 누적 지문을 남긴다. 새 프로세스의 첫 조회는
// 체크포인트 경계·행 수·최대 rowid·마지막 체크포인트 뒤만 대조하고, 보호 트리거·스키마가 달라졌으면 전체 대조로 떨어진다.
// 재생하는 경우 SHA 수 = 대조 몫 + 재생 몫(약 ROWS). 빠른 길로 잡으면 ROWS + CHECKPOINT_EVERY 미만, 전체 대조면 2×ROWS 이상이다.
const root = path.resolve(import.meta.dirname, '..');
const SYSTEM = ledgerStreams.system;
const ROWS = CHECKPOINT_EVERY * 2 + 500;
const UPDATE_TRIGGER = 'CREATE TRIGGER events_no_update BEFORE UPDATE ON events '
  + "BEGIN SELECT RAISE(ABORT,'이력 수정 금지'); END";

function filledHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-view-checkpoint-'));
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  transaction(home, () => {
    for (let i = 0; i < ROWS; i++) appendLedger({t:'2026-01-01T00:00:00Z', kind:'watch-cycle', by:'watch', n:i}, home);
  });
  return home;
}

// 새 프로세스의 첫 조회. 그 프로세스가 만든 SHA-256 계산 수도 센다(전체 대조면 원장 행 수 이상).
function firstOpen(home) {
  const script = `import crypto from 'node:crypto';
    import {syncBuiltinESMExports} from 'node:module';
    const create = crypto.createHash;let hashes = 0;
    crypto.createHash = (...args) => {hashes++;return create(...args);};
    syncBuiltinESMExports();
    const {readLedgerViewPage} = await import('./src/ledger-view.mjs');
    const page = readLedgerViewPage(process.argv[1], {domain:'system', limit:200});
    console.log(JSON.stringify({rebuilt:page.rebuilt, generation:page.generation, applied:page.applied,
      items:page.items.map(item => item.n), hashes}));`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, home], {cwd:root, encoding:'utf8'});
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

function rewrite(home, seq, n, {restore = true} = {}) {
  transaction(home, db => {
    db.exec('DROP TRIGGER events_no_update');
    db.prepare("UPDATE events SET payload=json_set(payload,'$.n',?) WHERE stream=? AND seq=?").run(n, SYSTEM, seq);
    if (restore) db.exec(UPDATE_TRIGGER);
  });
}

// 보호 트리거와 원본 schema_version을 그대로 둔 채 같은 키 행을 바꾼다(INSERT OR REPLACE는 UPDATE·DELETE 트리거를 거치지 않는다).
function replace(home, seq, n) {
  transaction(home, db => {
    const schema = () => db.prepare('PRAGMA schema_version').get().schema_version, before = schema();
    const result = db.prepare("INSERT OR REPLACE INTO events(stream,seq,payload) SELECT stream,seq,"
      + "json_set(payload,'$.n',?) FROM events WHERE stream=? AND seq=?").run(n, SYSTEM, seq);
    assert.equal(result.changes, 1);
    assert.equal(schema(), before);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='trigger' AND tbl_name='events'")
      .get().n, 2);
  });
}

function checkpoints(home) {
  const db = new DatabaseSync(ledgerViewPath(home), {readOnly:true});
  try {return db.prepare('SELECT stream,seq FROM prefix_checkpoints ORDER BY stream,seq').all();} finally {db.close();}
}

test('여러 체크포인트가 있으면 새 프로세스 첫 조회는 마지막 체크포인트 뒤만 이어서 대조한다', () => {
  const home = filledHome();
  const built = readLedgerViewPage(home, {domain:'system'});
  assert.deepEqual(checkpoints(home).map(row => [row.stream, row.seq]),
    [[SYSTEM, CHECKPOINT_EVERY], [SYSTEM, CHECKPOINT_EVERY * 2]]);
  appendLedger({t:'2026-01-01T00:00:00Z', kind:'watch-cycle', by:'watch', n:'new'}, home);
  const first = firstOpen(home);
  assert.equal(first.rebuilt, false);
  assert.equal(first.generation, built.generation);
  assert.equal(first.applied, 1);
  assert.equal(first.items[0], 'new');
  // 꼬리 500행 + 경계 2행 + 새 1행 정도. 전체 대조라면 원장 행 수(2,501) 이상이다.
  assert.ok(first.hashes < CHECKPOINT_EVERY, `SHA 계산 ${first.hashes}회`);
  assert.equal(checkpoints(home).length, 2);
});

test('같은 키 교체(트리거·스키마 그대로)는 꼬리·경계는 빠른 길이, 체크포인트 앞은 구간 rowid 합이 잡아 재생한다', () => {
  // 꼬리: 마지막 체크포인트 뒤 대조가 잡는다. 빠른 길 그대로다.
  const tail = filledHome();
  const one = readLedgerViewPage(tail, {domain:'system'});
  replace(tail, ROWS - 10, 'tail-changed');
  const afterTail = firstOpen(tail);
  assert.equal(afterTail.rebuilt, true);
  assert.notEqual(afterTail.generation, one.generation);
  assert.ok(afterTail.items.includes('tail-changed'));
  assert.ok(afterTail.hashes < ROWS + CHECKPOINT_EVERY, `빠른 길 ${afterTail.hashes}회`);

  // 경계 행: 경계 지문이 바로 잡는다(최대 rowid 확인·전체 대조까지 가지 않는다).
  const boundary = filledHome();
  const two = readLedgerViewPage(boundary, {domain:'system'});
  replace(boundary, CHECKPOINT_EVERY, 'boundary-changed');
  const afterBoundary = firstOpen(boundary);
  assert.equal(afterBoundary.rebuilt, true);
  assert.notEqual(afterBoundary.generation, two.generation);
  assert.ok(afterBoundary.hashes < ROWS + CHECKPOINT_EVERY, `빠른 길 ${afterBoundary.hashes}회`);

  // 체크포인트 앞 가운데 행: 경계·행 수는 같지만 새 rowid로 그 구간의 rowid 합이 달라 그 영역을 전체 대조해 잡는다.
  const middle = filledHome();
  const three = readLedgerViewPage(middle, {domain:'system'});
  replace(middle, 500, 'middle-replaced');
  const afterMiddle = firstOpen(middle);
  assert.equal(afterMiddle.rebuilt, true);
  assert.notEqual(afterMiddle.generation, three.generation);
  assert.ok(afterMiddle.hashes >= ROWS * 2, `전체 대조 ${afterMiddle.hashes}회`);
});

// 2026-12-18 3라운드(검수 exec-a5218b5c 반례): 1,998행에서 autopilot 사건을 같은 키로 바꾼 뒤, 이미 떠 있는 프로세스가
// 새 사건 2건을 적용하며 2,000번째 경계를 넘긴다. 다음 새 프로세스의 첫 조회가 잡아 재생하고 요약이 바뀐 값을 낸다.
function autopilotHome(at) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-view-warm-replace-'));
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  transaction(home, db => {
    for (let i = 1; i <= CHECKPOINT_EVERY * 2 - 2; i++) {
      const row = i === at ? {kind:'autopilot', phase:'off'} : {kind:'watch-cycle'};
      appendRow(db, SYSTEM, {...row, _ledgerOrder:i});
    }
  });
  return home;
}

function reopenSummary(home) {
  const script = `import {withLedgerView} from './src/ledger-view.mjs';
    import {createDashboardSummaryReader} from './src/dashboard-summary-reader.mjs';
    const home = process.argv[1], info = withLedgerView(home, (_, info) => info);
    const value = createDashboardSummaryReader(home, {listSessions:() => []})();
    console.log(JSON.stringify({rebuilt:info.rebuilt, on:value.autopilot.on}));`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, home], {cwd:root, encoding:'utf8'});
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

for (const [label, at] of [['앞 구간 500번', 500], ['꼬리 1,500번', CHECKPOINT_EVERY + 500]]) {
  test(`떠 있는 프로세스가 2,000번째 경계를 넘기 전에 ${label} 행이 같은 키로 바뀌면 다음 첫 조회가 잡는다`, () => {
    const home = autopilotHome(at);
    const read = createDashboardSummaryReader(home, {listSessions:() => []});
    assert.equal(read().autopilot.on, false);
    transaction(home, db => {
      const result = db.prepare("INSERT OR REPLACE INTO events(stream,seq,payload) SELECT stream,seq,"
        + "json_set(payload,'$.phase','on','$.until','2099-01-01T00:00:00Z') FROM events WHERE stream=? AND seq=?")
        .run(SYSTEM, at);
      assert.equal(result.changes, 1);
      for (let i = CHECKPOINT_EVERY * 2 - 1; i <= CHECKPOINT_EVERY * 2; i++) {
        appendRow(db, SYSTEM, {kind:'watch-cycle', _ledgerOrder:i});
      }
    });
    const warm = readLedgerViewPage(home, {domain:'system', limit:1});
    assert.equal(warm.rebuilt, false, '떠 있는 프로세스는 새 사건만 적용한다');
    assert.equal(warm.applied, 2);
    assert.equal(checkpoints(home).length, 2, '떠 있는 프로세스가 2,000번째 체크포인트를 남겼다');
    assert.deepEqual(reopenSummary(home), {rebuilt:true, on:true});
  });
}

test('체크포인트 표·보호 트리거를 거친 과거 행 변경은 모두 잡아 재생한다', () => {
  // 체크포인트 표 변조: 첫 조회가 표를 다시 이어 만든 지문이 meta checkpointsDigest와 맞지 않는다.
  const table = filledHome();
  const two = readLedgerViewPage(table, {domain:'system'});
  const cache = new DatabaseSync(ledgerViewPath(table));
  try {
    cache.prepare("UPDATE prefix_checkpoints SET prefix_hash='0' WHERE stream=? AND seq=?")
      .run(SYSTEM, CHECKPOINT_EVERY);
  } finally {cache.close();}
  const afterTable = firstOpen(table);
  assert.equal(afterTable.rebuilt, true);
  assert.notEqual(afterTable.generation, two.generation);

  // 보호 트리거를 지운 채 체크포인트 앞(경계 아님) 행을 바꿈: 전체 대조로 떨어져 잡는다.
  const dropped = filledHome();
  const three = readLedgerViewPage(dropped, {domain:'system'});
  rewrite(dropped, 500, 'old-changed', {restore:false});
  const afterDrop = firstOpen(dropped);
  assert.equal(afterDrop.rebuilt, true);
  assert.notEqual(afterDrop.generation, three.generation);
  assert.ok(afterDrop.hashes >= ROWS * 2, `전체 대조 ${afterDrop.hashes}회`);

  // 트리거를 지웠다가 똑같이 다시 만든 뒤 체크포인트 사이 행을 바꿈: 원본 schema_version이 달라 전체 대조로 잡는다.
  const restored = filledHome();
  const four = readLedgerViewPage(restored, {domain:'system'});
  rewrite(restored, CHECKPOINT_EVERY + 500, 'middle-changed');
  const afterRestore = firstOpen(restored);
  assert.equal(afterRestore.rebuilt, true);
  assert.notEqual(afterRestore.generation, four.generation);

  // 같은 변경 뒤 이미 떠 있는(첫 조회를 마친) 프로세스가 먼저 읽고 새 사건까지 적용해도 스키마 확인값을 새로 적지 않는다.
  // 그래서 다음 새 프로세스의 첫 조회가 여전히 전체 대조로 잡는다(떠 있는 동안의 변경은 기존처럼 정기 전체 대조 몫이다).
  const warm = filledHome();
  const five = readLedgerViewPage(warm, {domain:'system'});
  rewrite(warm, CHECKPOINT_EVERY + 500, 'middle-changed');
  appendLedger({t:'2026-01-01T00:00:00Z', kind:'watch-cycle', by:'watch', n:'after-change'}, warm);
  const warmRead = readLedgerViewPage(warm, {domain:'system', limit:200});
  assert.equal(warmRead.rebuilt, false, '떠 있는 프로세스는 v1처럼 새 사건만 적용한다');
  assert.equal(warmRead.applied, 1);
  const afterWarm = firstOpen(warm);
  assert.equal(afterWarm.rebuilt, true);
  assert.notEqual(afterWarm.generation, five.generation);
  assert.ok(afterWarm.hashes >= ROWS * 2, `전체 대조 ${afterWarm.hashes}회`);
});

test('트리거가 없어도 원본이 그대로면 전체 대조 뒤 재생하지 않고, 트리거를 되살리면 한 번 더 대조한 뒤 꼬리만 본다', () => {
  const home = filledHome();
  const built = readLedgerViewPage(home, {domain:'system'});
  // 트리거가 없는 동안의 첫 조회: 보호가 없으니 전체 대조(재생 없음).
  transaction(home, db => db.exec('DROP TRIGGER events_no_update'));
  const absent = firstOpen(home);
  assert.equal(absent.rebuilt, false);
  assert.equal(absent.generation, built.generation);
  assert.ok(absent.hashes >= ROWS, `전체 대조 ${absent.hashes}회`);
  const stillAbsent = firstOpen(home);
  assert.ok(stillAbsent.hashes >= ROWS, `트리거가 없으면 계속 전체 대조: ${stillAbsent.hashes}회`);
  // 트리거를 되살리면 스키마 번호가 바뀌어 한 번 더 전체 대조하고, 그 뒤 첫 조회는 다시 꼬리만 본다.
  transaction(home, db => db.exec(UPDATE_TRIGGER));
  const restored = firstOpen(home);
  assert.equal(restored.rebuilt, false);
  assert.ok(restored.hashes >= ROWS, `되살린 뒤 첫 대조 ${restored.hashes}회`);
  const next = firstOpen(home);
  assert.equal(next.rebuilt, false);
  assert.ok(next.hashes < CHECKPOINT_EVERY, `다음 첫 조회는 다시 꼬리만: ${next.hashes}회`);
});

test('옛 v1·v2 조회 파일은 건드리지 않고 v3 파일을 새로 만들며, v3의 모르는 버전은 거절한다', () => {
  const home = filledHome();
  const olds = [1, 2].map(version => {
    const file = path.join(home, '.cache', `ledger-view-v${version}.sqlite`);
    fs.mkdirSync(path.dirname(file), {recursive:true});
    const db = new DatabaseSync(file);
    db.exec(`PRAGMA application_id=1262767154; PRAGMA user_version=${version}; CREATE TABLE meta(key TEXT, value TEXT)`);
    db.close();
    return {file, bytes:fs.readFileSync(file), mtimeMs:fs.statSync(file).mtimeMs};
  });
  readLedgerViewPage(home);
  assert.equal(ledgerViewPath(home), path.join(home, '.cache', 'ledger-view-v3.sqlite'));
  for (const old of olds) {
    assert.deepEqual(fs.readFileSync(old.file), old.bytes);
    assert.equal(fs.statSync(old.file).mtimeMs, old.mtimeMs);
  }
  const v3 = new DatabaseSync(ledgerViewPath(home));
  try {
    assert.equal(v3.prepare('PRAGMA user_version').get().user_version, 3);
    v3.exec('PRAGMA user_version=4');
  } finally {v3.close();}
  assert.throws(() => firstOpen(home), /버전/);
});
