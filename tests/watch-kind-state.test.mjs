import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createDatabase, writeStorageMarker, appendStream} from '../src/storage.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {withLedgerView} from '../src/ledger-view.mjs';
import {openLedgerView} from '../src/ledger-view-store.mjs';
import {buildWatchKindState, applyWatchKindState, watchKindCounts} from '../src/watch-kind-state.mjs';

const newHome = () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'watch-index-'));
  createDatabase(home); writeStorageMarker(home,'sqlite');
  return home;
};

test('분할 커밋 중단 뒤 옛 조회기가 같은 캐시를 열고 다음 조각부터 재개한다', () => {
  const home = newHome();
  for (const kind of ['start','watch-cycle','stop','alert','autopilot']) appendLedger({kind}, home);
  const one = withLedgerView(home, (db,info,source) => applyWatchKindState(db,source,info,{limit:2}));
  assert.equal(one.done,false);
  const db = openLedgerView(home);
  try { assert.equal(watchKindCounts(db).meta,1); db.exec('COMMIT'); } finally { db.close(); }
  const chunks = [];
  buildWatchKindState(home,{holdRows:2,pause:()=>{},onChunk:r=>chunks.push(r.applied)});
  assert.deepEqual(chunks,[2,1]);
  assert.equal(withLedgerView(home, db => watchKindCounts(db)).rows,4);
  withLedgerView(home, db => db.exec("UPDATE watch_kind_meta SET value=json_set(value,'$.version',0)"));
  const purge = withLedgerView(home,(db,info,source)=>applyWatchKindState(db,source,info,{limit:2}));
  assert.equal(purge.done,false);
  assert.equal(purge.removed,2);
  assert.equal(withLedgerView(home,db=>watchKindCounts(db)),null);
  buildWatchKindState(home,{holdRows:2,pause:()=>{}});
  assert.equal(withLedgerView(home,db=>watchKindCounts(db)).rows,4);
});

test('손상된 원문은 종류 색인을 정상으로 발행하지 않는다', () => {
  const home = newHome();
  appendStream(home,'mail/events.jsonl',{kind:'send',mailId:'bad'});
  assert.throws(()=>buildWatchKindState(home));
});
