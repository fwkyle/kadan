// Why: 보류된 감시AI 보고를 다시 보내기 직전의 확인이 원본 원장의 쓰기 잠금을 쥔 채 조회 캐시를 읽었다. 캐시가 잠겨 있으면
// 그 대기(최대 15초)만큼 다른 프로세스의 원장 쓰기도 멈췄다(TODO:KDN-TODO-867). 읽기는 잠금 밖에서 하고, 읽은 뒤 예약하기 전에
// 무엇이 끼어들어도 같은 경보를 두 번 보내거나 놓치지 않아야 한다. 운영과 같은 수집 손잡이로 돌린다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createDatabase, writeStorageMarker, storagePath} from '../src/storage.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {WatchReports} from '../src/watch-report.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {watchLedgerHandle} from '../src/watch-ledger-handle.mjs';

const ROLES = ['b', 'b2', 'b3'];
const parents = new Map([['a', '@user'], ...ROLES.map(role => [role, '@user'])]);
const HOLD = {code: 'KADAN_PANE_INPUT_PENDING', delivery: 'not-sent'};

// 지금 누가 원본 원장의 쓰기 잠금을 쥐고 있는가. 기다리지 않는 다른 연결로 실제로 잡아 본다.
function writeLocked(home) {
  const db = new DatabaseSync(storagePath(home), {timeout: 0});
  try { db.exec('BEGIN IMMEDIATE; ROLLBACK'); return false; }
  catch (error) { assert.equal(error.errcode, 5);return true; }
  finally { db.close(); }
}

function fixture({roles = ['b'], alertHold = null} = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-held-lock-'));
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  roles.forEach((role, i) => {
    appendLedger({kind: 'start', role, session: `kadan-${role}`, panePid: i + 1}, home);
    appendLedger({kind: 'send', role, by: 'a', mailId: `q-${role}`, expectReply: true, transport: 'mailbox'}, home);
  });
  const cards = [], works = [];
  const reader = createWatchMailReader(home, null, {readCards: () => cards, readWorks: () => works});
  const f = {home, held: true, sent: [], reads: [], entryReads: 0, checks: 0, afterRead: null,
    rows: () => readLedger(home)};
  const floor = {list: () => roles.map((role, i) => ({session: `kadan-${role}`, pid: i + 1}))};
  const send = (role, message) => {
    if (f.held) throw Object.assign(new Error('입력 중'), HOLD);
    f.sent.push(message);
  };
  // 읽기마다 그 순간 쓰기 잠금이 잡혀 있는지 적는다.
  const watched = (name, read) => (...args) => {
    f.reads.push([name, writeLocked(home)]);
    const value = read(...args);
    if (name === 'entries') { f.entryReads++;f.afterRead?.(f.entryReads); }
    return value;
  };
  f.reports = new WatchReports({home, floor, send, alertHold, projectEntries: reader.project,
    readEntries: watched('entries', reader.readEntries), readCards: watched('cards', () => cards),
    readWorks: watched('works', () => works)});
  const heldState = f.reports.heldState.bind(f.reports);
  f.reports.heldState = (...args) => { f.checks++;return heldState(...args); };
  // 다른 프로세스 역할: 점검AI의 보고 명령이나 또 다른 감시기.
  f.other = new WatchReports({home, floor, send, readCards: () => cards, readWorks: () => works});
  f.submit = (verdict, reason, role = 'b') =>
    f.other.submit(f.other.request({source: 'supervisor-health', role, parents}).requestId, verdict, reason);
  f.deliveries = report => f.rows().filter(e => e.kind === 'watch-ai-delivery' && e.requestId === report.requestId)
    .map(e => (e.held ? 'held' : e.delivery));
  // 순회 한 번. 첫 수집(retryHeld에 넘기는 손잡이)은 재확인 읽기로 세지 않는다.
  f.cycle = options => {
    const entries = reader.readEntries();
    assert.ok(watchLedgerHandle(entries), '수집 손잡이 길');
    f.reads = [];f.entryReads = 0;f.checks = 0;
    f.reports.retryHeld(entries, parents, options);
  };
  // 재확인이 원장을 읽은 바로 뒤(예약하기 전) 한 번만 끼어든다.
  f.interleave = action => { f.afterRead = nth => { if (nth === 1) action(); }; };
  return f;
}
const insideLock = f => f.reads.filter(([, locked]) => locked).map(([name]) => name);

test('보류 재확인은 원장 쓰기 잠금 안에서 원장·카드·업무를 읽지 않는다(여러 건 연속·취소·한도 억제도 같다)', () => {
  const f = fixture({roles: ROLES});
  const reports = ROLES.map(role => f.submit('정체', `보고 ${role}`, role));
  f.held = false;f.cycle();
  assert.deepEqual(insideLock(f), []);
  assert.equal(f.checks, ROLES.length, '끼어든 일이 없으면 보고마다 한 번만 확인한다');
  assert.ok(f.entryReads >= ROLES.length, '실제로 읽었다');
  assert.equal(f.sent.length, ROLES.length);
  for (const report of reports) assert.deepEqual(f.deliveries(report), ['held', 'unknown', 'sent']);
  f.cycle();
  assert.equal(f.sent.length, ROLES.length);
  const cancelled = fixture(), old = cancelled.submit('정체', '끝난 질문');
  appendLedger({kind: 'mail-cancel', by: 'a', role: 'b', mailId: 'q-b'}, cancelled.home);
  cancelled.cycle();
  assert.deepEqual([insideLock(cancelled), cancelled.deliveries(old)], [[], ['held', 'cancelled']]);
  const limited = fixture(), before = limited.submit('응답장애', '한도 전 보고');
  limited.cycle({suppressedSupervisorSessions: new Set(['kadan-b'])});
  assert.deepEqual([insideLock(limited), limited.deliveries(before)], [[], ['held', 'cancelled']]);
  assert.equal(limited.rows().filter(e => e.kind === 'watch-ai-retired').length, 1);
});

test('읽은 뒤 예약하기 전에 끼어든 사건은 다시 읽어 반영한다: 두 번 보내지도, 놓치지도 않는다', () => {
  const steps = {
    // [끼어드는 일, 보낸 글, 옛 보고의 전달 기록]
    '무관한 사건': [f => appendLedger({kind: 'watch-cycle', by: 'watch', ok: true}, f.home), [/옛 보고/],
      ['held', 'unknown', 'sent']],
    '같은 문제 재확인': [f => f.submit('정체', '아직 그대로'), [/옛 보고/], ['held', 'unknown', 'sent']],
    '회복 보고': [f => f.submit('진행중', '정상 회복'), [], ['held', 'cancelled']],
    '회복 뒤 대체 보고': [f => { f.submit('진행중', '정상 회복');f.submit('정체', '새 보고'); }, [/새 보고/], ['held', 'cancelled']],
    '질문 최종 답': [f => appendLedger({kind: 'send', by: 'b', role: 'a', mailId: 'answer', replyTo: 'q-b',
      replyFinal: true}, f.home),
      [], ['held', 'cancelled']],
    '질문 취소': [f => appendLedger({kind: 'mail-cancel', by: 'a', role: 'b', mailId: 'q-b'}, f.home), [],
      ['held', 'cancelled']],
    '다른 감시기가 먼저 전달': [f => f.other.retryHeld(f.rows(), parents), [/옛 보고/], ['held', 'unknown', 'sent']],
    '다른 감시기가 예약만 하고 멈춤': [f => appendLedger({...f.rows().findLast(e => e.kind === 'watch-ai-delivery'),
      by: 'watch', held: false, delivery: 'unknown'}, f.home), [], ['held', 'unknown']],
  };
  for (const [name, [action, sent, deliveries]] of Object.entries(steps)) {
    const f = fixture(), old = f.submit('정체', '옛 보고');
    f.held = false;
    f.interleave(() => action(f));
    f.cycle();
    assert.equal(f.checks, 2, `${name}: 끼어들어 한 번 더 확인했다`);
    f.afterRead = null;f.cycle();
    assert.equal(f.sent.length, sent.length, `${name}: ${JSON.stringify(f.sent)}`);
    sent.forEach((pattern, i) => assert.match(f.sent[i], pattern, name));
    assert.deepEqual(f.deliveries(old), deliveries, name);
    assert.deepEqual(insideLock(f), [], name);
  }
});

test('읽을 때마다 원장이 바뀌면 정한 횟수만 다시 보고 쓰지 않은 채 보류로 두며, 다음 순회에 한 번 보낸다', () => {
  const f = fixture({roles: ROLES}), reports = ROLES.map(role => f.submit('정체', `보고 ${role}`, role));
  f.held = false;
  const noise = () => appendLedger({kind: 'watch-cycle', by: 'watch', ok: true}, f.home);
  f.afterRead = noise;f.cycle();
  assert.equal(f.checks, 3 * ROLES.length);
  assert.deepEqual([f.sent, insideLock(f)], [[], []]);
  for (const report of reports) assert.deepEqual(f.deliveries(report), ['held'], '예약도 취소도 쓰지 않았다');
  // 첫 보고만 끝까지 밀려도 나머지는 같은 순회에 나간다.
  f.afterRead = nth => { if (nth <= 3) noise(); };f.cycle();
  assert.deepEqual(reports.map(report => f.deliveries(report).at(-1)), ['held', 'sent', 'sent']);
  f.afterRead = null;f.cycle();f.cycle();
  assert.equal(f.sent.length, ROLES.length);
  assert.deepEqual(f.deliveries(reports[0]), ['held', 'unknown', 'sent']);
});

test('밀린 횟수의 기억은 맡지 못한 순회에 지워지지 않고, 맡아 보낸 뒤에만 지운다', () => {
  const hold = {code: HOLD.code}, f = fixture({alertHold: () => (f.held ? hold : null)});
  const {requestId} = f.submit('정체', '보류될 보고');
  f.reports.heldRetries.set(requestId, {recipient: 'a', code: 'KADAN_HUMAN_ACTIVE', count: 4});
  f.held = false;
  f.afterRead = () => appendLedger({kind: 'watch-cycle', by: 'watch', ok: true}, f.home);f.cycle();
  assert.equal(f.reports.heldRetries.get(requestId)?.count, 4);
  f.afterRead = null;f.cycle();
  assert.deepEqual([f.sent.length, f.reports.heldRetries.size], [1, 0]);
});

test('읽은 뒤 저장 파일이 통째로 바뀌면 사건 번호가 같아도 다시 읽는다', () => {
  const f = fixture();
  f.submit('정체', '보류될 보고');
  f.held = false;
  f.interleave(() => {
    const file = storagePath(f.home), db = new DatabaseSync(file);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');db.close();
    fs.copyFileSync(file, `${file}.copy`);
    fs.renameSync(`${file}.copy`, file);
  });
  f.cycle();
  assert.deepEqual([f.checks, f.sent.length], [2, 1]);
});
