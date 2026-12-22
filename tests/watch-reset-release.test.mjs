import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';

async function checkRelease() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'watch-reset-'));
  createDatabase(home); writeStorageMarker(home,'sqlite');
  appendLedger({kind:'alert',id:'fixture'},home);
  const cards = [], reader = createWatchMailReader(home,null,{readCards:()=>cards});
  const take = () => {
    const raw = reader.readEntries(), projected = reader.project(raw,cards);
    return [new WeakRef(raw), new WeakRef(projected)];
  };
  const refs = take();
  reader.resetIncremental();
  await new Promise(resolve => setImmediate(resolve));
  global.gc();
  assert.ok(refs.every(ref => ref.deref() === undefined));
  assert.equal(reader.readEntries().length,1);
  // 리셋 전 수집을 뒤늦게 투영해도 현재 판독기의 메모가 옛 배열을 붙잡지 않는다.
  const stale = () => {
    const raw = reader.readEntries();
    reader.resetIncremental();
    return [new WeakRef(raw),new WeakRef(reader.project(raw,cards))];
  };
  const old = stale();
  await new Promise(resolve => setImmediate(resolve));
  global.gc();
  assert.ok(old.every(ref=>ref.deref()===undefined));
}
if (process.argv.includes('--check-release')) await checkRelease();
else test('리셋 직후 판독기를 살려 둬도 원문과 투영 배열을 GC가 회수한다', () => {
  const p = spawnSync(process.execPath,['--expose-gc',import.meta.filename,'--check-release'],{encoding:'utf8'});
  assert.equal(p.status,0,p.stderr);
});
