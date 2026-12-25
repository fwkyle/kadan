import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {createLedgerArraySweep} from '../src/watch-sweep.mjs';
import {createSweepPolicy, createSweepDiagnostics} from '../src/watch-sweep-policy.mjs';
import {createSweepRunner} from '../src/watch-sweep-run.mjs';
import {listOf} from './helpers/watch-entries.mjs';

const at = '2026-01-01T00:00:00Z';
const homeOf = () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-watch-sweep-'));
  createDatabase(home);writeStorageMarker(home, 'sqlite');return home;
};
const events = n => Array.from({length: n}, (_, i) => {
  if (i % 7 === 0) return {kind: 'watch-cycle', by: 'watch', pid: 1, t: at};
  if (i % 5 === 0) return {kind: 'done', role: 'w', taskId: 't1', result: i % 2 ? 'ok' : 'failed', t: at}; // 첫 완료만 인정
  if (i % 3 === 0) return {kind: 'start', role: 'w', session: 'kadan-w', panePid: 1 + (i % 4), t: at};
  return {kind: 'send', mailId: `m${i}`, role: 'w', by: 'lead', taskId: 't1', roleInstructions: {status: 'x'}, t: at};
});
const sweepOf = (reader, over = {}) => createLedgerArraySweep({access: {...reader.sweepAccess, ...over}, chunkRows: 7});

// 감시기는 원장 배열을 들지 않는다. 직전 대조 뒤로 받은 구간 (P0, P]의 누적 지문을 고정 snapshot에서 다시 읽은 지문과 비교한다.
test('증분으로 받은 구간은 모든 시점에서 다시 읽은 지문과 같고, 일치하면 구간 시작이 그 위치로 옮겨진다', async () => {
  const home = homeOf(), reader = createWatchMailReader(home);
  let confirmed = 0, counted = 0;
  for (const [index, event] of events(60).entries()) {
    appendLedger(event, home);
    const handle = reader.readEntries();
    if (index % 6 === 0) {
      const result = await sweepOf(reader).full();
      assert.equal(result.status, 'match', `이벤트 ${index + 1}: ${JSON.stringify(result)}`);
      assert.deepEqual(sweepOf(reader).light().mismatches, []);
      // 이번 대조는 앞 대조가 확인한 위치 뒤의 사건만 다시 읽었다.
      assert.equal(result.segmentFrom, confirmed);
      // 받은 건수는 손잡이 누적 건수의 증가분이다(중복 완료처럼 조회에서 빠지는 사건은 세지 않는다).
      assert.equal(result.arrayCount, handle.count - counted);
      assert.equal(result.sourceCount, handle.count - counted);
      confirmed = result.position;counted = handle.count;
    }
  }
  assert.ok(confirmed > 0);
});

test('받은 구간의 지문이 원본과 달라지면 차이로 잡고, 교체(초기화) 뒤에는 다시 일치한다', async () => {
  const home = homeOf(), reader = createWatchMailReader(home);
  for (const event of events(30)) appendLedger(event, home);
  const entries = reader.readEntries(), before = listOf(entries);
  // 받은 사건 하나가 어긋난 것처럼 보이게 한다(구간 지문이 다르다).
  const sweep = sweepOf(reader, {segment: () => ({...reader.sweepAccess.segment(), digest: 'tampered'})});
  const found = await sweep.full();
  assert.equal(found.status, 'diff');
  assert.equal(found.diffs[0].key, 'ledger-array');
  assert.match(found.diffs[0].detail, /구간 \(0, \d+\] 받은 \d+건 \/ 다시 읽은 \d+건/u);
  assert.equal(found.arrayCount, entries.count);assert.equal(found.sourceCount, entries.count);
  // 어긋난 구간은 확정하지 않는다: 다음 대조도 같은 시작에서 본다.
  assert.equal(reader.sweepAccess.segment().from, 0);
  reader.resetIncremental();
  const rebuilt = reader.readEntries();
  assert.notStrictEqual(rebuilt, entries);
  assert.deepEqual(listOf(rebuilt), before);                // 같은 내용으로 다시 읽는다
  const again = await sweepOf(reader).full();
  assert.equal(again.status, 'match');assert.equal(again.segmentFrom, 0);
  assert.equal(again.arrayCount, rebuilt.count);
});

test('비교 도중 원본이 바뀌면 차이로 세지 않고 moved로 돌려준다, 원본 읽기 실패는 error다', async () => {
  const home = homeOf(), reader = createWatchMailReader(home);
  for (const event of events(20)) appendLedger(event, home);
  reader.readEntries();
  let calls = 0;
  const moving = sweepOf(reader, {info: () => {
    const real = reader.sweepAccess.info();
    return ++calls > 2 ? {...real, generation: 'changed'} : real;
  }});
  assert.equal((await moving.full()).status, 'moved');
  const broken = sweepOf(reader, {openSnapshot: () => ({readChunk: () => { throw new Error('원본 검증 실패'); }, close() {}})});
  const failed = await broken.full();
  assert.equal(failed.status, 'error');
  assert.match(failed.error, /원본 검증 실패/u);
});

test('가벼운 대조는 원본 총건수·커서와 어긋난 값만 불일치로 알린다', () => {
  const home = homeOf(), reader = createWatchMailReader(home);
  for (const event of events(12)) appendLedger(event, home);
  reader.readEntries();
  const sweep = sweepOf(reader);
  const light = sweep.light();
  assert.ok(light.items.length >= 2);
  assert.deepEqual(light.mismatches, []);
  const skewed = sweepOf(reader, {positionAndTotal: () => (
    {...reader.sweepAccess.positionAndTotal(), total: 999})});
  assert.equal(skewed.light().mismatches[0].name, '배열 건수 대 원본 총건수');
  // 감시기 쪽 값은 들고 있는 배열 길이가 아니라 손잡이가 누적한 건수다.
  assert.equal(light.items[0].incremental, 12);assert.equal(light.items[0].sql, 12);
});

// 12-25 F07: 위치와 총건수를 따로 읽으면 그 사이 다른 명령이 쓴 한 줄이 '1건 어긋남'이 됐다.
// 원본을 읽는 접근 하나가 끝날 때마다 한 줄을 끼워 넣는다. 어느 읽기 사이에 끼어도 멀쩡한 원장은 일치다.
test('F07 가벼운 대조의 읽기 사이마다 다른 명령이 한 줄을 써도 거짓 불일치가 없다', () => {
  // 고치기 전 이름(info·total)도 함께 둔다. 없는 이름은 건너뛴다.
  const names = ['peek', 'info', 'total', 'positionAndTotal', 'streamCursors', 'kindCounts'];
  for (const name of names) {
    const home = homeOf(), reader = createWatchMailReader(home);
    for (const event of events(12)) appendLedger(event, home);
    reader.readEntries();
    const real = reader.sweepAccess[name];
    if (!real) continue;
    const sweep = sweepOf(reader, {[name]: () => {
      const value = real();
      appendLedger({kind: 'start', role: 'w', session: 'kadan-w', panePid: 9, t: at}, home);
      return value;
    }});
    assert.deepEqual(sweep.light().mismatches, [], `${name} 뒤에 한 줄이 붙음`);
  }
});

test('F07 총건수가 정말 어긋나거나 대조 읽기가 손상으로 실패하면 여전히 모름 경보로 알린다', async () => {
  const run = async over => {
    const home = homeOf(), reader = createWatchMailReader(home);
    for (const event of events(12)) appendLedger(event, home);
    reader.readEntries();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-sweep-f07-'));
    const runner = createSweepRunner({engine: sweepOf(reader, over(reader)), lightEvery: 1, intervalMs: 10 ** 12, reset() {},
      policy: createSweepPolicy({diagnostics: createSweepDiagnostics(dir)})});
    let seen = runner.tick();await runner.idle();
    seen = runner.tick();await runner.idle();
    return seen;
  };
  const skewed = await run(reader => ({positionAndTotal: () => (
    {...reader.sweepAccess.positionAndTotal(), total: 999})}));
  assert.equal(skewed.holding, true);
  assert.deepEqual(skewed.alerts.filter(a => a.id === 'sweep-hold:light:배열 건수 대 원본 총건수').map(a => a.kind), ['모름']);
  const broken = await run(() => ({positionAndTotal: () => { throw new Error('손상(시험)'); }}));
  assert.equal(broken.holding, true);
  assert.ok(broken.alerts.length > 0 && broken.alerts.every(a => a.kind === '모름'));
  const clean = await run(() => ({}));
  assert.deepEqual([clean.holding, clean.alerts], [false, []]);
});

// B 조율 질문: 트리거를 끄고 과거 events 한 줄만 고친 손상을 전체 대조가 잡는가.
async function tamperOldEvent(home, field = 'role') {
  const {DatabaseSync} = await import('node:sqlite');
  const {storagePath} = await import('../src/storage.mjs');
  const db = new DatabaseSync(storagePath(home));
  try {
    db.exec('DROP TRIGGER IF EXISTS events_no_update');
    const changed = db.prepare(`UPDATE events SET payload=json_set(payload,'$.${field}','tampered')
      WHERE rowid=(SELECT min(rowid) FROM events WHERE json_extract(payload,'$.kind')='send')`).run().changes;
    assert.equal(changed, 1);
  } finally { db.close(); }
}

test('받은 뒤 아직 대조하지 않은 구간의 events를 트리거 없이 고치면 구간 지문 대조가 diff로 잡는다', async () => {
  const home = homeOf(), reader = createWatchMailReader(home);
  for (const event of events(20)) appendLedger(event, home);
  reader.readEntries();
  await tamperOldEvent(home);
  const result = await sweepOf(reader).full();
  assert.notEqual(result.status, 'match', JSON.stringify(result));
  assert.equal(result.status, 'diff');
  assert.equal(result.diffs[0].key, 'ledger-array');
});

test('이미 대조를 마친 구간이 뒤늦게 고쳐지면: 판정에 쓰는 값은 상태 대조가 잡고, 안 쓰는 값은 대조 대상이 아니다', async () => {
  const home = homeOf(), cards = [{key: 'a/t1', id: 't1', role: 'w', status: 'assigned', revision: 1, at}];
  const reader = createWatchMailReader(home, null, {readCards: () => cards, readRoles: () => ['w']});
  for (const event of events(20)) appendLedger(event, home);
  reader.project(reader.readEntries(), cards);
  assert.equal((await sweepOf(reader).full()).status, 'match');
  // 한계를 시험으로 고정한다: 확인을 마친 구간의 사건은 감시기 RAM에 없다(접힌 상태·상태표만 남는다).
  await tamperOldEvent(home, 'preview');
  const quiet = await sweepOf(reader).full();
  assert.equal(quiet.status, 'match', JSON.stringify(quiet));
  assert.equal(quiet.arrayCount, 0);
  // 판정에 쓰는 값(받는 역할)이 바뀌면 원본을 독립 재생한 상태와 저장 상태가 달라진다.
  await tamperOldEvent(home, 'role');
  const result = await sweepOf(reader).full();
  assert.equal(result.status, 'diff', JSON.stringify(result));
  assert.ok(result.diffs.length > 0 && result.diffs.every(d => d.key !== 'ledger-array'));
});

test('시작(첫 적재) 전에 고쳐진 과거 events는 증분 상태와 원본이 같은 값을 읽어 전체 대조만으로는 알 수 없다', async () => {
  const home = homeOf();
  for (const event of events(20)) appendLedger(event, home);
  await tamperOldEvent(home, 'preview'); // 스키마 검증을 통과하는 값 변경(검증에 걸리는 변경은 조회 계층이 적재 때 던진다)
  const reader = createWatchMailReader(home);
  reader.readEntries();
  const result = await sweepOf(reader).full();
  // 한계를 시험으로 고정한다: 이 경우를 잡으려면 불변 체크섬(별도 검증)이 필요하다.
  assert.equal(result.status, 'match');
});

test('F5: 다시 읽기는 하나의 고정 snapshot에서 한다 — 도중에 원본이 바뀌어도 섞지 않는다', async () => {
  const home = homeOf(), reader = createWatchMailReader(home);
  for (const event of events(30)) appendLedger(event, home);
  const entries = reader.readEntries();
  let yields = 0, tampered = false;
  const sweep = createLedgerArraySweep({access: reader.sweepAccess, chunkRows: 4, yieldNow: async () => {
    // 원본 조각을 읽기 시작한 뒤(첫 양보)에 다른 연결이 과거 행을 고친다.
    if (++yields === 1 && !tampered) { tampered = true;await tamperOldEvent(home, 'preview'); }
  }});
  const during = await sweep.full();
  assert.ok(tampered);
  assert.equal(during.status, 'match', JSON.stringify(during));   // 고정 snapshot이라 도중 변경이 섞이지 않는다
  assert.equal(during.arrayDigest, during.sourceDigest);
  assert.equal(during.arrayCount, entries.count);assert.equal(typeof during.position, 'number');
});

test('F5: 대조에서 어긋난 구간은 확정되지 않아, 그 사이 새 사건이 붙어도 다음 대조가 같은 시작에서 다시 잡는다', async () => {
  const home = homeOf(), reader = createWatchMailReader(home);
  for (const event of events(30)) appendLedger(event, home);
  reader.readEntries();
  await tamperOldEvent(home, 'preview');
  const first = await sweepOf(reader).full();
  assert.equal(first.status, 'diff');
  assert.ok(first.arrayDigest && first.sourceDigest && first.arrayDigest !== first.sourceDigest);
  appendLedger({kind: 'send', mailId: 'after-diff', role: 'w', by: 'lead', taskId: 't1', t: at}, home);
  reader.readEntries();
  const next = await sweepOf(reader).full();
  assert.equal(next.status, 'diff');assert.equal(next.segmentFrom, 0);
  assert.equal(next.arrayCount, first.arrayCount + 1);
});

test('F5: 대조 도중 새 사건이 붙어도(실제 감시처럼 수집이 계속 새로 만들어져도) 어긋남은 moved가 아니라 diff로 잡힌다', async () => {
  const home = homeOf(), reader = createWatchMailReader(home);
  for (const event of events(24)) appendLedger(event, home);
  const held = reader.readEntries().count;
  let appended = 0;
  const access = {...reader.sweepAccess, segment: () => ({...reader.sweepAccess.segment(), digest: 'tampered'})};
  const sweep = createLedgerArraySweep({access, chunkRows: 5, yieldNow: async () => {
    if (appended++ < 2) { appendLedger({kind: 'send', mailId: `live-${appended}`, role: 'w', by: 'lead', taskId: 't1', t: at}, home);reader.readEntries(); }
  }});
  const result = await sweep.full();
  assert.equal(result.status, 'diff', JSON.stringify(result));
  assert.equal(result.arrayCount, held);
});

test('대조 도중 붙은 사건은 다음 구간으로 넘어가 빠지지 않는다', async () => {
  const home = homeOf(), reader = createWatchMailReader(home);
  for (const event of events(24)) appendLedger(event, home);
  const held = reader.readEntries().count;
  let appended = 0;
  const sweep = createLedgerArraySweep({access: reader.sweepAccess, chunkRows: 5, yieldNow: async () => {
    if (appended++ < 2) { appendLedger({kind: 'send', mailId: `live-${appended}`, role: 'w', by: 'lead', taskId: 't1', t: at}, home);reader.readEntries(); }
  }});
  const first = await sweep.full();
  assert.equal(first.status, 'match', JSON.stringify(first));
  assert.equal(first.arrayCount, held);
  const next = await sweepOf(reader).full();
  assert.equal(next.status, 'match', JSON.stringify(next));
  assert.equal(next.segmentFrom, first.position);assert.equal(next.arrayCount, 2);assert.equal(next.sourceCount, 2);
});
