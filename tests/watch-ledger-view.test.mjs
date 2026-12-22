import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createDatabase, writeStorageMarker, appendStream, transaction} from '../src/storage.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {readLedgerIncremental} from '../src/ledger-incremental.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {createWatchStoreReaders} from '../src/watch-store-cache.mjs';
import {mailboxLetters} from '../src/mailbox-state.mjs';
import {waitingLetters} from '../src/mailbox-queries.mjs';
import {taskIdentity, taskConnectionError} from '../src/task-identity.mjs';
import {ledgerViewPath} from '../src/ledger-view-store.mjs';
import {listOf} from './helpers/watch-entries.mjs';

const homeOf = () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-watch-ledger-view-'));
  createDatabase(home);writeStorageMarker(home, 'sqlite');return home;
};
const at = '2026-01-01T00:00:00Z';
const role = 'fixture-ledger-worker', by = 'fixture-ledger-lead';
const card = {key:'fixture/task', id:'task', role, revision:1, status:'assigned', at};
const expected = home => readLedgerIncremental(home, {log:() => {}});
const project = (entries, cards) => taskIdentity(cards).project(entries).filter(e => !taskConnectionError(e));

// 판독기는 사건 배열 대신 수집 손잡이를 준다. 내용 비교는 그 손잡이로 전부 읽은 사건(listOf)으로 한다.
test('옛 원문·새 영역·최초 완료·큰 문맥 제외가 기존 통합 배열과 같고 이전 수집은 유지된다', () => {
  const home = homeOf(), reader = createWatchMailReader(home);
  const legacy = [
    {kind:'watch-ai-request', requestId:'old', parents:{kept:'old'}, routes:{kept:'old'}, t:at},
    {kind:'send', role, by, taskId:'task', mailId:'old-request', digest:'old-digest', t:at},
    {kind:'done', role, taskId:'task', result:'ok', t:at},
    {kind:'done', role, taskId:'task', result:'failed', t:at},
  ];
  for (const event of legacy) appendStream(home, 'ledger.jsonl', event);
  const first = reader.readEntries();assert.deepEqual(listOf(first), expected(home));
  assert.strictEqual(reader.readEntries(), first);assert.equal(first.count, 3);
  assert.equal(Array.isArray(first), false);
  for (const event of [
    {kind:'start', role, session:`kadan-${role}`, panePid:1, t:at},
    {kind:'send', role, by, taskId:'new-task', executionKey:'fixture/new-task', mailId:'new-request',
      expectReply:true, digest:'new-digest', t:at},
    {kind:'watch-ai-request', requestId:'new', parents:{omitted:'new'}, routes:{omitted:'new'}, t:at},
    {kind:'done', role, taskId:'new-task', executionKey:'fixture/new-task', result:'ok', t:at},
  ]) {
    appendLedger(event, home);const entries = reader.readEntries();
    assert.deepEqual(listOf(entries), expected(home));
    assert.deepEqual(waitingLetters(entries), mailboxLetters(listOf(entries), undefined, {view:'waiting'}));
  }
  const current = reader.readEntries(), list = listOf(current);
  assert.equal(list.find(e => e.requestId === 'new').parents, undefined);
  assert.deepEqual(list.find(e => e.requestId === 'old').parents, {kept:'old'});
  assert.equal(list.some(e => e.kind === 'dispatch'), false);
  assert.equal(list.filter(e => e.systemGenerated === 'task-completion').length, 1);
  // 앞 수집의 손잡이는 뒤 사건이 붙어도 자기 위치까지만 읽는다.
  assert.equal(first.count, 3);assert.equal(listOf(first).length, 3);assert.equal(listOf(first).at(-1).result, 'ok');
  // legacy가 나중에 늘어나는 복원은 이어 붙이지 않고 전체 순서를 다시 얻는다.
  appendStream(home, 'ledger.jsonl', {kind:'plan', taskId:'restored-old-plan', t:at});
  const rebuilt = reader.readEntries();assert.deepEqual(listOf(rebuilt), expected(home));
  assert.equal(listOf(rebuilt)[3].taskId, 'restored-old-plan');assert.notStrictEqual(rebuilt, current);
  assert.equal(rebuilt.from, null, '이어 붙이지 않고 처음부터 읽었다');
});

test('카드만 바뀌어도 원문 사건은 유지하고 우편 주소를 다시 해석한다', () => {
  const home = homeOf();appendStream(home, 'cards/fixture/task/events.jsonl', card);
  appendLedger({kind:'send', role, by, taskId:'task', mailId:'q', expectReply:true, t:at}, home);
  const stores = createWatchStoreReaders(home);
  const reader = createWatchMailReader(home, null, {readCards:stores.cards.read});
  const raw = reader.readEntries(), original = reader.project(raw, stores.cards.read());
  assert.deepEqual(listOf(original), project(expected(home), stores.cards.read()));
  appendStream(home, 'cards/other/task/events.jsonl', {...card, key:'other/task'});
  const next = reader.readEntries();assert.deepEqual(listOf(next), expected(home));
  assert.equal(reader.project(next, stores.cards.read()).count, 0);
  assert.deepEqual(listOf(reader.project(next, stores.cards.read())), []);
  assert.equal(waitingLetters(original).length, 1);
});

test('캐시 commit 실패 뒤 검증된 원본 prefix로 재개하며 실패한 수집을 내주지 않는다', () => {
  const home = homeOf(), reader = createWatchMailReader(home);
  appendLedger({kind:'start', role, session:`kadan-${role}`, panePid:1, t:at}, home);
  const old = reader.readEntries();
  appendLedger({kind:'send', role, by, mailId:'q', expectReply:true, t:at}, home);
  const exec = DatabaseSync.prototype.exec;let failed = false;
  DatabaseSync.prototype.exec = function(sql) {
    if (!failed && sql === 'COMMIT' &&
        this.prepare('PRAGMA application_id').get().application_id === 1262767154) {
      failed = true;throw Error('fixture cache commit failure');
    }
    return exec.call(this, sql);
  };
  try {assert.throws(() => reader.readEntries(), /fixture cache commit failure/);}
  finally {DatabaseSync.prototype.exec = exec;}
  assert.equal(failed, true);
  const next = reader.readEntries();assert.deepEqual(listOf(next), expected(home));
  assert.equal(waitingLetters(next).length, 1);assert.equal(waitingLetters(old).length, 0);
});

test('새 사건 조회 위치가 빠지면 빈 성공 대신 개수 불일치로 멈춘다', () => {
  const home = homeOf(), reader = createWatchMailReader(home);
  appendLedger({kind:'start', role, session:`kadan-${role}`, panePid:1, t:at}, home);
  const old = reader.readEntries();
  appendLedger({kind:'send', role, by, mailId:'q', t:at}, home);
  // 별도 소비자가 새 prefix를 정상 적용한 뒤 조회 위치 하나만 유실된 경우를 만든다.
  createWatchMailReader(home).readEntries();
  const db = new DatabaseSync(ledgerViewPath(home));
  try {db.exec("DELETE FROM views WHERE domain='' AND position=(SELECT max(position) FROM views WHERE domain='')");}
  finally {db.close();}
  assert.throws(() => reader.readEntries(), /조회 개수 불일치/);
  assert.equal(old.count, 1);
});

test('저장소 없는 읽기는 폴더를 만들지 않고 빈 수집을 재사용한다', () => {
  const home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-no-ledger-view-')), 'absent');
  const reader = createWatchMailReader(home), entries = reader.readEntries();
  assert.equal(entries.count, 0);assert.deepEqual(listOf(entries), []);
  assert.strictEqual(reader.readEntries(), entries);
  assert.equal(fs.existsSync(home), false);
});

test('감시 수집은 읽는 곳이 없는 종류·필드만 작게 줄이고 개수·순서·나머지는 전체 원장 배열과 모든 prefix에서 같다', () => {
  const home = homeOf(), reader = createWatchMailReader(home);
  const stubKinds = new Set(['watch-cycle', 'watch-scope']);
  const same = () => {
    const handle = reader.readEntries(), entries = listOf(handle), full = expected(home);
    const wanted = full.map(e => {
      if (stubKinds.has(e.kind)) return {kind:e.kind, by:e.by, t:e.t, ...(Object.hasOwn(e, '_ledgerOrder') ? {_ledgerOrder:e._ledgerOrder} : {})};
      if (e.kind !== 'send') return e;
      const {roleInstructions, ...rest} = e;return rest;
    });
    assert.equal(handle.count, full.length);            // 개수·순서는 원문 그대로(F3)
    assert.deepEqual(entries, wanted);
    return {handle, entries};
  };
  for (const event of [
    {kind:'start', role, session:`kadan-${role}`, panePid:1, t:at},
    {kind:'watch-cycle', by:'watch', pid:1, runtime:{big:'x'.repeat(500)}, t:at},
    {kind:'send', role, by, taskId:'task', mailId:'ri-1', roleInstructions:{status:'applied', text:'x'.repeat(600)}, preview:'p', t:at},
    {kind:'watch-scope', by:'watch', pid:1, sessions:['a'], t:at},
    {kind:'alert', id:'a1', alertKind:'x', level:'AMBER', role, t:at},
    {kind:'send', role, by, taskId:'task', mailId:'ri-2', t:at},
    {kind:'watch-cycle', by:'watch', pid:1, t:at},
  ]) {
    appendLedger(event, home);same();
  }
  const {handle, entries} = same();
  const stub = entries.find(e => e.kind === 'watch-cycle');
  assert.ok(Object.keys(stub).every(key => ['_ledgerOrder', 'by', 'kind', 't'].includes(key)));   // 나머지 필드는 없다
  assert.equal(entries.some(e => Object.hasOwn(e, 'roleInstructions')), false);
  assert.equal(entries.find(e => e.mailId === 'ri-1').preview, 'p');
  assert.strictEqual(reader.readEntries(), handle); // 바뀐 게 없으면 같은 손잡이
});

test('개수 창(최근 5000개)을 쓰는 소비자의 후보가 종류 축소로 바뀌지 않는다(독립검수 F3 5001건 반례)', () => {
  const home = homeOf(), cards = [card], reader = createWatchMailReader(home, null, {readCards:() => cards});
  appendLedger({kind:'send', role, by, taskId:'task', executionKey:'fixture/task', mailId:'window-send', t:'2026-01-01T00:00:02Z'}, home);
  transaction(home, () => { for (let n = 0; n < 5000; n++) appendLedger({kind:'watch-cycle', by:'watch', pid:1, t:at}, home); });
  const raw = reader.readEntries(), entries = reader.project(raw, cards), full = project(expected(home), cards);
  const candidates = list => list.filter(e => e.executionKey && ['send', 'done'].includes(e.kind)).map(e => e.executionKey);
  assert.equal(full.length, 5001);assert.equal(entries.count, 5001);
  // 주소 해석 뒤 손잡이의 꼬리 창은 개수·순서가 원문 그대로인 마지막 5,000건이다(원문 손잡이는 창을 들지 않는다).
  assert.equal(entries.window.length, 5000);assert.equal(raw.window.length, 0);
  assert.deepEqual(entries.window, listOf(entries).slice(-5000));
  assert.deepEqual(candidates(entries.window), candidates(full.slice(-5000))); // 원문 기준: 창에 send가 들어오지 않아 후보 없음
  assert.deepEqual(candidates(entries.window), []);
  assert.deepEqual(candidates(listOf(entries)), ['fixture/task']);
});
