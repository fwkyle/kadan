// tests/run.mjs로 격리한 부모 시험이 만든 SQLite 홈에서 실행한다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {setImmediate} from 'node:timers/promises';
import {loadWallSnapshot} from '../../src/commands/tree-wall.mjs';
import {dashboardData} from '../../src/dashboard-api.mjs';
import {appendLedger} from '../../src/ledger.mjs';

const home = process.env.KADAN_HOME;
assert.ok(path.basename(home).startsWith('kadan-wall-ledger-'));
const cache = path.join(home, '.cache');
const status = () => {
  const snapshot = loadWallSnapshot(null, {summaryBodies: true});
  snapshot.home = home;
  dashboardData(snapshot, new URL('http://localhost/api/dashboard/status'));
  return snapshot;
};
assert.ok(status().ledger);
const event = () => appendLedger({kind: 'ping', role: 'demo-gc'}, home);
event();
fs.chmodSync(cache, 0o500);
function readFallback() {
  const snap = status();
  assert.ok(!snap.ledger && Array.isArray(snap.entries));
  return [new WeakRef(snap.entries), new WeakRef(snap.ledgerState)];
}
let refs;
try {
  refs = readFallback();
} finally {
  fs.chmodSync(cache, 0o700);
}
event();
assert.ok(status().ledger);
await setImmediate();
global.gc();
assert.deepEqual(refs.map(ref => Boolean(ref.deref())), [false, false]);
