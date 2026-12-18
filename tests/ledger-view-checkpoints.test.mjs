import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {appendLedger} from '../src/ledger.mjs';
import {createDatabase, writeStorageMarker, transaction} from '../src/storage.mjs';
import {ledgerStreams} from '../src/ledger-domains.mjs';
import {CHECKPOINT_EVERY, readLedgerViewPage} from '../src/ledger-view.mjs';
import {ledgerViewPath} from '../src/ledger-view-store.mjs';

// 2026-12-18(A+): 조회 캐시 v2는 영역마다 CHECKPOINT_EVERY 순번마다 누적 지문을 남긴다. 새 프로세스의 첫 조회는
// 체크포인트 경계·행 수·마지막 체크포인트 뒤만 대조하고, 보호 트리거·스키마가 달라졌으면 전체 대조로 떨어진다.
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

test('체크포인트 뒤 행이 바뀌면 첫 조회가 잡아 새 세대로 재생한다', () => {
  const home = filledHome();
  const built = readLedgerViewPage(home, {domain:'system'});
  rewrite(home, ROWS - 10, 'tail-changed');
  const first = firstOpen(home);
  assert.equal(first.rebuilt, true);
  assert.notEqual(first.generation, built.generation);
  assert.ok(first.items.includes('tail-changed'));
});

test('경계 행·체크포인트 표·보호 트리거를 거친 과거 행 변경은 모두 잡아 재생한다', () => {
  // 경계 행 변경: 트리거를 다시 만들어도 경계 지문이 다르다.
  const boundary = filledHome();
  const one = readLedgerViewPage(boundary, {domain:'system'});
  rewrite(boundary, CHECKPOINT_EVERY * 2, 'boundary-changed');
  const afterBoundary = firstOpen(boundary);
  assert.equal(afterBoundary.rebuilt, true);
  assert.notEqual(afterBoundary.generation, one.generation);

  // 체크포인트 표 변조: 조회 캐시 signature가 맞지 않는다.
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
  assert.ok(afterDrop.hashes >= ROWS, `전체 대조 ${afterDrop.hashes}회`);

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
  assert.ok(afterWarm.hashes >= ROWS, `전체 대조 ${afterWarm.hashes}회`);
});

test('트리거가 없어도 원본이 그대로면 전체 대조 뒤 재생하지 않고, 스키마 확인값을 새로 적는다', () => {
  const home = filledHome();
  const built = readLedgerViewPage(home, {domain:'system'});
  transaction(home, db => {db.exec('DROP TRIGGER events_no_update');db.exec(UPDATE_TRIGGER);});
  const full = firstOpen(home);
  assert.equal(full.rebuilt, false);
  assert.equal(full.generation, built.generation);
  assert.ok(full.hashes >= ROWS, `전체 대조 ${full.hashes}회`);
  const next = firstOpen(home);
  assert.equal(next.rebuilt, false);
  assert.ok(next.hashes < CHECKPOINT_EVERY, `다음 첫 조회는 다시 꼬리만: ${next.hashes}회`);
});

test('옛 v1 조회 파일은 건드리지 않고 v2 파일을 새로 만들며, v2의 모르는 버전은 거절한다', () => {
  const home = filledHome();
  const v1 = path.join(home, '.cache', 'ledger-view-v1.sqlite');
  fs.mkdirSync(path.dirname(v1), {recursive:true});
  const old = new DatabaseSync(v1);
  old.exec('PRAGMA application_id=1262767154; PRAGMA user_version=1; CREATE TABLE meta(key TEXT, value TEXT)');
  old.close();
  const before = fs.readFileSync(v1), stat = fs.statSync(v1);
  readLedgerViewPage(home);
  assert.equal(ledgerViewPath(home), path.join(home, '.cache', 'ledger-view-v2.sqlite'));
  assert.deepEqual(fs.readFileSync(v1), before);
  assert.equal(fs.statSync(v1).mtimeMs, stat.mtimeMs);
  const v2 = new DatabaseSync(ledgerViewPath(home));
  try {
    assert.equal(v2.prepare('PRAGMA user_version').get().user_version, 2);
    v2.exec('PRAGMA user_version=3');
  } finally {v2.close();}
  assert.throws(() => firstOpen(home), /버전/);
});
