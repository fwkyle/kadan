// Why: 다른 프로세스가 조회 캐시를 여닫는 순간과 감시 손잡이 조회가 겹치면 잠금 대기 없이 곧바로
// 'database is locked'로 실패했고, 3주기 이어지면 감시기가 멈췄다(TODO:KDN-TODO-825). 짧은 겹침은 기다렸다 읽어야 한다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {ledgerViewPath} from '../src/ledger-view-store.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {watchLedgerQueryStats} from '../src/watch-ledger-query.mjs';
import {createLedgerArraySweep} from '../src/watch-sweep.mjs';

const helper = fileURLToPath(new URL('./helpers/view-cache-lock-child.mjs', import.meta.url));
const ROWS = 3, CHURN = 150, HOLD_MS = 400;

function newHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-query-busy-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  for (let n = 1; n <= ROWS; n++) {
    appendLedger({kind: 'start', role: 'fixture-worker', session: 'kadan-fixture-worker', panePid: n,
      t: new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString()}, home);
  }
  return home;
}
function fixture() {
  const home = newHome();
  return {home, handle: createWatchMailReader(home, null, {readCards: () => []}).readEntries()};
}

// 자식이 첫 줄(ready·locked)을 낸 뒤에 돌려준다. 그 전에 끝나면 stderr를 붙여 던진다.
async function startChild(...args) {
  const child = spawn(process.execPath, [helper, ...args.map(String)], {stdio: ['ignore', 'pipe', 'pipe']});
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  const exited = once(child, 'exit').then(([code]) => ({code, errors}));
  await Promise.race([once(child.stdout, 'data'), exited.then(() => { throw new Error('자식이 먼저 끝남: ' + errors); })]);
  return {child, exited};
}

test('다른 프로세스가 조회 캐시를 되풀이해 여닫아도 손잡이 조회가 실패하지 않는다', async t => {
  const {home, handle} = fixture();
  const {child, exited} = await startChild('churn', home, CHURN);
  let done = false, reads = 0;
  const failures = new Map(), opened = watchLedgerQueryStats.opens;
  exited.then(() => { done = true; });
  try {
    while (!done) {
      reads++;
      try { assert.equal(handle.kind(['start']).length, ROWS); }
      catch (error) {
        const why = `${error.errcode ?? error.code}: ${error.message}`;
        failures.set(why, (failures.get(why) ?? 0) + 1);
      }
      await new Promise(resolve => setImmediate(resolve));
    }
  } finally { child.kill('SIGKILL'); }
  const {code, errors} = await exited;
  t.diagnostic(`여닫기 ${CHURN}회 동안 조회 ${reads}회, 실패 ${JSON.stringify(Object.fromEntries(failures))}`);
  assert.equal(code, 0, errors);
  assert.ok(reads > 0);
  assert.equal(watchLedgerQueryStats.opens - opened, reads, '조회 한 번에 연결 한 번');
  assert.deepEqual(Object.fromEntries(failures), {});
});

test('조회 캐시가 잠깐 배타로 잠겨 있으면 풀릴 때까지 기다렸다 같은 답을 준다', async () => {
  const {home, handle} = fixture();
  await whileLocked(home, ({release}) => {
    release();
    assert.equal(handle.kind(['start']).length, ROWS);
  });
});

// 정기 대조(watch-sweep.mjs)의 조회 캐시 열기 두 자리(TODO:KDN-TODO-867).
function sweepFixture() {
  const home = newHome();
  const cards = [{key: 'fixture/one', id: 'one', role: 'fixture-worker', status: 'assigned'}];
  const reader = createWatchMailReader(home, null, {readCards: () => cards});
  reader.readEntries();
  return {home, reader, access: reader.sweepAccess};
}

// 잠금은 부모가 대조를 마치고 신호(release)한 뒤에만 풀리기 시작한다. 신호 바로 다음에 조회한다.
// 신호 뒤에 부모가 밀리면 잠금이 먼저 풀려, 기다리지 않는 조회도 답을 준다. 그래서 신호 뒤에 쓴 조회 캐시 연결마다
// 닫기 직전의 대기 설정이 잠금 유지 시간보다 긴지도 본다(시간을 재지 않아 어디서 밀려도 결과가 같다).
async function whileLocked(home, run) {
  const file = fs.realpathSync(ledgerViewPath(home)), {close} = DatabaseSync.prototype;
  let waits = null;
  const signal = path.join(home, 'fixture-release');
  const {child, exited} = await startChild('hold', home, HOLD_MS, signal);
  let busy = null;
  try {
    // 대조: 대기 없는 연결은 지금 실제로 잠금에 걸린다.
    const plain = new DatabaseSync(ledgerViewPath(home), {readOnly: true});
    try { plain.prepare('SELECT count(*) FROM meta').get(); } catch (error) { busy = error; } finally { plain.close(); }
    assert.equal(busy?.errcode, 5);
    await run({busy, release: () => {
      waits = [];
      DatabaseSync.prototype.close = function () {
        if (this.location() === file) waits.push(this.prepare('PRAGMA busy_timeout').get().timeout);
        return close.call(this);
      };
      fs.writeFileSync(signal, '');
    }});
    if (waits) {
      assert.ok(waits.length > 0 && waits.every(ms => ms > HOLD_MS), `조회 연결의 잠금 대기(ms): ${JSON.stringify(waits)}`);
    }
  } finally {
    DatabaseSync.prototype.close = close;
    fs.writeFileSync(signal, '');
    await exited;
    child.kill('SIGKILL');
  }
  assert.equal((await exited).code, 0);
}

test('정기 대조가 상태를 고정하려고 조회 캐시를 열 때 잠겨 있으면 풀릴 때까지 기다린다', async () => {
  const {home, access} = sweepFixture();
  await whileLocked(home, ({release}) => {
    release();
    const snapshot = access.states.open();
    try { assert.equal(snapshot.current(), true); } finally { snapshot.close(); }
  });
});

// 고정한 연결이 열려 있는 동안에는 다른 프로세스가 배타 잠금을 잡지 못한다. 그래서 연결을 닫은 뒤에 잠그고 이 자리만 따로 본다.
test('정기 대조 끝의 재확인도 조회 캐시가 잠겨 있으면 풀릴 때까지 기다린다', async () => {
  const {home, access} = sweepFixture(), snapshot = access.states.open();
  snapshot.close();
  await whileLocked(home, ({release}) => {
    release();
    assert.equal(snapshot.current(), true);
  });
});

test('정기 대조가 한도 안에 조회 캐시를 못 열면 차이가 아니라 오류로 보류하고, 풀린 다음 대조는 정상이다', async () => {
  const {home, reader, access} = sweepFixture();
  await whileLocked(home, async ({busy}) => {
    const states = {...access.states, open: () => { throw busy; }};
    const result = await createLedgerArraySweep({access: {...access, states, segment: () => null}}).full();
    assert.deepEqual([result.status, result.errorKey, result.diffs], ['error', 'watch-state', []]);
    assert.match(result.error, /database is locked/);
  });
  reader.readEntries(); // 다음 순회의 읽기: 잠금 도우미가 캐시에 쓴 값 때문에 조회 세대가 새로 만들어진다.
  const again = await createLedgerArraySweep({access}).full();
  assert.equal(again.status, 'match', JSON.stringify(again));
});
