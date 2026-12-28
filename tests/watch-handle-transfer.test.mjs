import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {withEffectiveOwner} from '../src/handover-state.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {listOf} from './helpers/watch-entries.mjs';

test('카드가 없는 확정 인계도 업무 책임을 바꾸며 리셋 뒤 같은 순서를 따른다', () => {
  const work = {owner:'first', at:'2026-01-01'};
  const entries = [
    {kind:'handover', phase:'transferred', from:'first', to:'second', taskIds:[], t:'2026-02-01'},
    {kind:'handover', phase:'planned', from:'second', to:'wrong', taskIds:[], t:'2026-03-01'},
    {kind:'handover', phase:'transferred', from:'second', to:'third', taskIds:[], t:'2026-04-01'},
  ];
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-transfer-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  const cards = [], reader = createWatchMailReader(home, null, {readCards:() => cards});
  for (let length = 0; length <= entries.length; length++) {
    if (length) appendLedger(entries[length - 1], home);
    if (length === 2) reader.resetIncremental();
    const raw = reader.readEntries(), projected = reader.project(raw, cards);
    // 판독기는 배열 대신 수집 손잡이를 준다. 기준은 그 손잡이로 전부 읽은 평범한 배열이다.
    const expected = withEffectiveOwner(work, listOf(raw));
    assert.equal(raw.count, length);
    assert.equal(expected.owner, ['first', 'second', 'second', 'third'][length]);
    assert.deepEqual(withEffectiveOwner(work, raw), expected);
    assert.deepEqual(withEffectiveOwner(work, projected), expected);
  }
});
