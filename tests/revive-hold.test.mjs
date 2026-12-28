// 자동 되살리기의 보류(held): 띄우기 직전 가드가 막은 대상은 멈춤 표시를 남기고 한 번만 알린 뒤, 사람이 kadan up을 칠 때까지 건너뛴다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {readReviveState, prepareRevive, finishRevive, clearForUp} from '../src/revive.mjs';
import {postPolicy} from '../src/notify-policy.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-revive-hold-'));
const T0 = Date.parse('2026-12-01T09:00:00Z');
const HOLD = {reason: 'agy-login-logged-out', message: 'agy 비서를 자동으로 다시 띄우지 않았습니다: 확인 뒤 kadan up.'};

function fakeOps(sessions) {
  const calls = {notices: [], records: []};
  return {calls, ops: {
    sessionOf: target => `kadan-${target}`, exists: session => session in sessions, paneState: () => 'live',
    capture: () => '', kill: () => {}, applicable: () => true, stuck: () => null,
    notify: (message, options) => { calls.notices.push({message, ...options}); return {via: 'discord'}; },
    record: entry => calls.records.push(entry),
  }};
}

test('보류: 멈춤 표시(held)·revive 사건·울리는 알림이 한 번씩 남고, 다음 주기부터는 대상에서 빠진다', () => {
  const home = tmp();
  const {ops, calls} = fakeOps({'kadan-대시보드': {}, 'kadan-디코': {}, 'kadan-watch': {}});
  const first = prepareRevive({home, auto: true, now: T0, ops});
  assert.deepEqual([...first.pending.keys()], ['비서']);
  const lines = finishRevive({home, pending: first.pending, ops, now: T0, holds: {비서: HOLD},
    results: {비서: 'blocked', 대시보드: 'reused', 디코: 'reused', watch: 'reused'}});
  assert.deepEqual(lines, ['비서: 자동 복원 보류(agy-login-logged-out) — 멈춤']);
  assert.deepEqual(readReviveState(home).targets.비서, {state: 'held', at: new Date(T0).toISOString(), by: 'autostart',
    reason: 'agy-login-logged-out'});
  assert.deepEqual(calls.records.map(e => [e.kind, e.target, e.result, e.detail, e.by]),
    [['revive', '비서', 'held', 'agy-login-logged-out', 'autostart']]);
  assert.deepEqual(calls.notices, [{message: HOLD.message, ring: true, key: 'revive-held:비서'}]);
  assert.equal(postPolicy({kind: 'revive', key: 'revive-held:비서'}).post, true, 'kyle 조치가 필요한 멈춤이라 디코 새 글 대상이다');

  // 다음 주기들: 건너뛴다(띄우기·가드·알림·기록 0). 횟수 상한에도 세지 않는다.
  for (let minute = 1; minute <= 3; minute++) {
    const next = prepareRevive({home, auto: true, now: T0 + minute * 60_000, ops});
    assert.ok(next.skip.has('비서'));
    assert.equal(next.pending.size, 0);
  }
  assert.equal(calls.notices.length, 1);
  assert.equal(calls.records.length, 1);
  assert.deepEqual(readReviveState(home).history, {});

  // 사람이 친 kadan up이 푼다.
  assert.equal(clearForUp(home), true);
  assert.deepEqual(readReviveState(home).targets, {});
  assert.deepEqual([...prepareRevive({home, auto: true, now: T0 + 600_000, ops}).pending.keys()], ['비서']);
});

test('보류 사유가 있어도 실제로 띄웠으면 보류하지 않는다. 보류 사유가 없는 막힘은 지금처럼 한 번 기록만 한다', () => {
  const home = tmp();
  const {ops, calls} = fakeOps({'kadan-대시보드': {}, 'kadan-디코': {}, 'kadan-watch': {}});
  const first = prepareRevive({home, auto: true, now: T0, ops});
  finishRevive({home, pending: first.pending, ops, now: T0, holds: {비서: HOLD},
    results: {비서: 'started', 대시보드: 'reused', 디코: 'reused', watch: 'reused'}});
  assert.equal(readReviveState(home).targets.비서, undefined);
  assert.equal(calls.records.at(-1).result, 'started');

  const other = tmp();
  const plain = fakeOps({'kadan-대시보드': {}, 'kadan-디코': {}, 'kadan-watch': {}});
  for (let minute = 0; minute < 2; minute++) {
    const prep = prepareRevive({home: other, auto: true, now: T0 + minute * 60_000, ops: plain.ops});
    finishRevive({home: other, pending: prep.pending, ops: plain.ops, now: T0 + minute * 60_000,
      results: {비서: 'blocked', 대시보드: 'reused', 디코: 'reused', watch: 'reused'}});
  }
  assert.deepEqual(plain.calls.records.map(e => e.result), ['blocked']);
  assert.equal(plain.calls.notices.length, 0);
  assert.equal(readReviveState(other).targets.비서, undefined);
});
