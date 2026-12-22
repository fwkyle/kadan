import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {taskIdentity, taskConnectionError} from '../src/task-identity.mjs';
import {listOf} from './helpers/watch-entries.mjs';

const at = '2026-01-01T00:00:00Z';
const old = (entries, cards) => taskIdentity(cards).project(entries).filter(e => !taskConnectionError(e));

// 사건이 하나씩 이어 붙을 때마다 증분 해석이 처음부터 다시 해석한 결과와 같아야 한다.
test('증분 해석은 모든 prefix에서 전체 재해석과 같다(별칭 뒤 최초 완료·카드 주소 변화·연결 오류 포함)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-watch-projection-memo-'));
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  let cards = [{key:'a/t1', id:'t1', role:'w', status:'assigned', revision:1, at}];
  const reader = createWatchMailReader(home, null, {readCards:() => cards, readRoles:() => ['w']});
  const events = [
    {kind:'start', role:'w', session:'kadan-w', panePid:1, t:at},
    {kind:'send', role:'w', by:'lead', mailId:'m1', taskId:'t1', t:at},
    {kind:'done', role:'w', taskId:'t1', result:'ok', t:at},
    {kind:'done', role:'w', taskId:'a/t1', executionKey:'a/t1', result:'failed', t:at}, // 같은 카드 별칭 중복 완료
    {kind:'send', role:'w', by:'lead', mailId:'m2', taskId:'t9', t:at}, // 미등록
    {kind:'send', role:'w', by:'lead', mailId:'m3', taskId:'t1', executionKey:'zz/none', t:at}, // 연결 오류
    {kind:'done', role:'w', taskId:'t2', result:'ok', t:at},
  ];
  for (const [index, event] of events.entries()) {
    appendLedger(event, home);
    const raw = reader.readEntries();
    assert.deepEqual(listOf(reader.project(raw, cards)), old(listOf(raw), cards), `prefix ${index + 1}`);
    if (index === 3) cards = [...cards, {key:'a/t2', id:'t2', role:'w', status:'assigned', revision:1, at}];
  }
  // 새 카드 주소로 앞 해석이 바뀌어도(미등록 → 등록) 같다.
  const raw = reader.readEntries();
  assert.deepEqual(listOf(reader.project(raw, cards)), old(listOf(raw), cards));
  // 같은 수집은 같은 손잡이를 주고, 평범한 배열을 넣으면 판독기에 남지 않는 새 배열을 준다.
  const first = reader.project(raw, cards);
  assert.equal(reader.project(raw, cards), first);
  const plain = reader.project(listOf(raw), cards);
  assert.equal(Array.isArray(plain), true);
  assert.notStrictEqual(reader.project(listOf(raw), cards), plain);
  assert.deepEqual(plain, listOf(first));
});

test('같은 배열·같은 길이에서 카드 주소가 바뀌면 reader도 옛 연결을 남기지 않는다(독립검수 F6)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-watch-projection-memo-'));
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  const cards = [{key: 'r/c', id: 'c', role: 'w', status: 'assigned', revision: 1, at}];
  const reader = createWatchMailReader(home, null, {readCards: () => cards, readRoles: () => ['w']});
  appendLedger({kind: 'send', role: 'w', by: 'lead', mailId: 'm1', taskId: 'c', executionKey: 'r/c', t: at}, home);
  let raw = reader.readEntries();
  assert.equal(reader.project(raw, cards).count, 1);             // r/c로 연결됨
  cards[0] = {...cards[0], key: 's/c'};                           // 같은 배열·같은 길이, 주소만 바뀜
  appendLedger({kind: 'send', role: 'w', by: 'lead', mailId: 'm2', taskId: 'c', executionKey: 's/c', t: at}, home);
  raw = reader.readEntries();
  const independent = taskIdentity(cards.map(card => ({...card}))).project(listOf(raw))
    .filter(e => !taskConnectionError(e));
  assert.deepEqual(listOf(reader.project(raw, cards)), independent);     // 독립 해석(새 배열)과 같다: r/c의 옛 send는 연결 오류로 빠진다
  assert.deepEqual(independent.map(e => e.mailId), ['m2']);
});
