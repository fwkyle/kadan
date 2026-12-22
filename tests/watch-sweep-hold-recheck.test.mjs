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
import {createSweepDiagnostics, createSweepPolicy, FULL_COOLDOWN_MS} from '../src/watch-sweep-policy.mjs';
import {createSweepRunner, DEFAULT_FULL_INTERVAL_MS} from '../src/watch-sweep-run.mjs';

// 보류가 걸린 뒤 다음 전체 대조가 6시간 주기까지 밀려 자동 행동이 그동안 멈추던 문제(1번)와,
// 한 검사에서 확정된 차이가 다른 검사의 moved 때문에 버려지던 문제(2번)의 재현 시험이다.
const dirOf = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-sweep-recheck-'));
const DIFF = {status: 'diff', diffs: [{key: 'ledger-array', fingerprint: 'f', detail: 'd'}]};
const MATCH = {status: 'match', diffs: []};

function setup({results = [], light = () => [], diagnostics = createSweepDiagnostics(dirOf())} = {}) {
  let clock = 0, fulls = 0;
  const resets = [];
  const policy = createSweepPolicy({diagnostics, now: () => clock});
  const engine = {
    light: () => ({items: [], mismatches: light(clock)}),
    full: async () => { fulls++;return results.shift() ?? MATCH; },
  };
  const runner = createSweepRunner({engine, policy, reset: keys => resets.push(keys), now: () => clock, lightEvery: 1});
  const at = async value => { clock = value;const state = runner.tick();await runner.idle();return state; };
  return {at, policy, resets, fulls: () => fulls};
}

const entries = {
  'diff': {results: [DIFF]},
  'error': {results: [{status: 'error', error: '원본 조회 실패', errorKey: 'ledger-source', diffs: []}]},
  // 시작 대조는 일치했고, 1초 뒤 한 번 어긋났다가 사라진다.
  'light-mismatch': {light: clock => (clock === 1000 ? [{name: '커서', incremental: 1, sql: 2}] : [])},
};
for (const [name, options] of Object.entries(entries)) {
  test(`1번 ${name} 보류: 쿨다운 전에는 다시 돌지 않고, 10분이 지나면 전체 대조를 다시 돌려 일치하면 푼다`, async () => {
    const s = setup(options);
    await s.at(0);await s.at(1000);
    assert.equal(s.policy.holding(), true);
    assert.equal(s.fulls(), 1);
    await s.at(FULL_COOLDOWN_MS - 1);
    assert.equal(s.fulls(), 1, '쿨다운 전');
    assert.equal(s.policy.holding(), true);
    await s.at(FULL_COOLDOWN_MS);
    assert.equal(s.fulls(), 2, '쿨다운이 지나면 다시 대조한다');
    assert.equal(s.policy.holding(), false);
    // 풀린 뒤에는 다시 6시간 주기다.
    await s.at(FULL_COOLDOWN_MS * 3);
    await s.at(FULL_COOLDOWN_MS + DEFAULT_FULL_INTERVAL_MS - 1);
    assert.equal(s.fulls(), 2);
    await s.at(FULL_COOLDOWN_MS + DEFAULT_FULL_INTERVAL_MS);
    assert.equal(s.fulls(), 3);
  });
}

test('1번 진단 쓰기 실패 보류: 기록이 복구되면 10분 뒤 대조에서 풀린다', async () => {
  let failing = true;
  const rows = [];
  const append = row => { if (failing) throw new Error('EACCES');rows.push(row); };
  const s = setup({diagnostics: {rows: () => [], append}});
  await s.at(0);
  assert.equal(s.policy.holding(), true);
  failing = false;
  await s.at(FULL_COOLDOWN_MS - 1);
  assert.equal(s.fulls(), 1);
  await s.at(FULL_COOLDOWN_MS);
  assert.equal(s.fulls(), 2);
  assert.equal(s.policy.holding(), false);
});

test('1번 보류가 이어지면 10분에 한 번씩만 다시 돌고, 보류가 없으면 6시간 주기 그대로다', async () => {
  const held = setup({results: Array.from({length: 20}, () => DIFF)});
  for (let minute = 0; minute <= 60; minute++) await held.at(minute * 60_000);
  assert.equal(held.fulls(), 7);
  assert.equal(held.policy.holding(), true);
  const calm = setup();
  for (let minute = 0; minute < 360; minute++) await calm.at(minute * 60_000);
  assert.equal(calm.fulls(), 1);
});

// 두 검사(받은 구간 지문·역할 상태표) 중 하나는 차이, 다른 하나는 비교 중 바뀜(moved)이 되게 한다.
function mixedSweep(order) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-sweep-mixed-'));
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  const reader = createWatchMailReader(home);
  for (let i = 0; i < 8; i++) {
    appendLedger({kind: 'send', mailId: `m${i}`, role: 'w', by: 'lead', taskId: 't1', t: '2026-01-01T00:00:00Z'}, home);
  }
  reader.readEntries();
  const real = reader.sweepAccess;
  const live = generation => ({position: 77, generation, cards: [], cardsKey: 'k', digest: 'live'});
  let reads = 0;
  const access = order === 'diff,moved'
    ? {segment: () => ({...real.segment(), digest: 'tampered'}),
      roleState: {live: () => live(`g${++reads}`), replay: async () => ({digest: 'live'})}}
    : {info: () => ({...real.info(), generation: 'changed'}),
      roleState: {live: () => live('g'), replay: async () => ({digest: 'replayed'})}};
  return createLedgerArraySweep({access: {...real, states: null, ...access}, chunkRows: 3});
}
const mixed = {'diff,moved': ['ledger-array', 'role-state'], 'moved,diff': ['role-state', 'ledger-array']};

for (const [order, [diffKey, movedKey]] of Object.entries(mixed)) {
  test(`2번 [${order}] 병합: 확정된 차이를 버리지 않고 기록·보류하며 그 키만 교체한다`, async () => {
    const result = await mixedSweep(order).full();
    assert.deepEqual(result.diffs.map(diff => diff.key), [diffKey]);
    assert.equal(result.status, 'diff');
    const dir = dirOf(), resets = [];
    const policy = createSweepPolicy({diagnostics: createSweepDiagnostics(dir), now: () => 0});
    const runner = createSweepRunner({engine: {light: () => ({mismatches: []}), full: async () => result}, policy,
      reset: keys => resets.push(keys), now: () => 0});
    runner.tick();await runner.idle();
    assert.deepEqual(resets, [[diffKey]]);
    assert.deepEqual(policy.holds().map(hold => hold.key), [diffKey]);
    const pass = createSweepDiagnostics(dir).rows().find(row => row.kind === 'pass');
    assert.equal(pass.status, 'diff');
    assert.deepEqual(pass.diffs.map(diff => diff.key), [diffKey]);
    // 확정된 쪽 근거의 위치를 남긴다(비교하지 못한 쪽 위치로 덮지 않는다).
    if (order === 'diff,moved') assert.notEqual(pass.position, 77);
  });

  test(`2번 [${order}] moved가 섞인 대조는 일치가 아니다: 다른 보류를 풀지 않고 비교 못 한 키의 연속 횟수도 지우지 않는다`, async () => {
    const mix = await mixedSweep(order).full(), dir = dirOf();
    const policyOf = () => createSweepPolicy({diagnostics: createSweepDiagnostics(dir), now: () => 0});
    const movedDiff = {status: 'diff', diffs: [{key: movedKey, fingerprint: 'same', detail: 'd'}]};
    const live = policyOf();
    live.record(movedDiff);live.record(movedDiff);
    live.record(mix);
    assert.deepEqual(live.holds().map(hold => hold.key).sort(), [diffKey, movedKey].sort());
    // 재시작해도 같은 연속 횟수로 이어진다: 다음 같은 차이가 세 번째다.
    const restored = policyOf();
    assert.deepEqual(restored.alerts().map(alert => alert.id), live.alerts().map(alert => alert.id));
    assert.deepEqual(restored.record(movedDiff).escalate, [movedKey]);
    assert.deepEqual(live.record(movedDiff).escalate, [movedKey]);
  });
}

test('2번 moved 없이 차이만 나온 대조는 지금처럼 이번에 안 나온 키의 연속 횟수를 지운다', () => {
  const policy = createSweepPolicy({diagnostics: createSweepDiagnostics(dirOf()), now: () => 0});
  const other = {status: 'diff', diffs: [{key: 'role-state', fingerprint: 'r', detail: 'd'}]};
  policy.record(DIFF);policy.record(DIFF);policy.record(other);
  assert.deepEqual(policy.record(DIFF).escalate, []);
});
