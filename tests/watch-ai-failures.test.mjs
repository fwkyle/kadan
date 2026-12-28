import test from 'node:test';
import assert from 'node:assert/strict';
import {aiFailureRuns, targetFailureDue, allFailureDue, aiTargetKey,
  TARGET_FAILS, TARGET_SPAN_MS, ALL_FAILS, ALL_TARGETS, ALL_SPAN_MS, LOOKBACK_MS} from '../src/watch-ai-failures.mjs';

// 원장의 점검 호출 기록에서 연속 실패를 세는 순수 함수. 역할 이름은 가짜다.
const epoch = Date.parse('2026-09-09T00:00:00Z'), MIN = 60_000;
const at = minute => new Date(epoch + minute * MIN).toISOString();
let seq = 0;
const call = (minute, role, reason, over = {}) => ({kind: 'watch-ai-call', source: 'supervisor-health', role, taskId: null, reason,
  requestId: `r${++seq}`, t: at(minute), ...over});
const key = role => aiTargetKey({source: 'supervisor-health', role, taskId: null});

test('같은 대상의 끝에서부터 연속 실패만 센다: 성공이 끼면 다시 센다', () => {
  const entries = [call(0, 'a', 'timeout'), call(60, 'a', 'reported'), call(120, 'a', 'report-missing'), call(180, 'a', 'call-failed')];
  const run = aiFailureRuns(entries, epoch + 180 * MIN).target(key('a'));
  assert.deepEqual(run, {count: 2, since: epoch + 120 * MIN});
  assert.equal(aiFailureRuns([...entries, call(240, 'a', 'reported')], epoch + 240 * MIN).target(key('a')).count, 0);
  assert.deepEqual(aiFailureRuns(entries, epoch + 180 * MIN).target(key('없는 대상')), {count: 0, since: null});
});

test('대체 후보 시도는 점검 한 번으로 센다: 앞 시도는 세지 않고 마지막 시도의 결과가 점검의 결과다', () => {
  const first = call(0, 'a', 'timeout'), second = call(5, 'a', 'timeout', {previousRequestId: first.requestId});
  const third = call(10, 'a', 'call-failed', {previousRequestId: second.requestId});
  assert.equal(aiFailureRuns([first, second, third], epoch + 10 * MIN).target(key('a')).count, 1);
  // 마지막 시도가 성공이면 그 점검은 성공이다.
  const ok = call(10, 'a', 'reported', {previousRequestId: second.requestId});
  assert.equal(aiFailureRuns([first, second, ok], epoch + 10 * MIN).target(key('a')).count, 0);
});

test('취소·잠자기·인터넷 없음은 실패로도 성공으로도 세지 않는다', () => {
  const entries = [call(0, 'a', 'timeout'), call(10, 'a', 'cancelled'), call(20, 'a', 'slept'), call(30, 'a', 'network'), call(60, 'a', 'report-missing')];
  const runs = aiFailureRuns(entries, epoch + 60 * MIN);
  assert.deepEqual(runs.target(key('a')), {count: 2, since: epoch});
  assert.equal(runs.all.count, 2);
});

test('대상 무관 연속 실패: 어느 대상이든 성공이 끼면 끊긴다', () => {
  const entries = [call(0, 'a', 'timeout'), call(1, 'b', 'reported'), call(2, 'b', 'timeout'), call(3, 'c', 'report-missing'), call(20, 'a', 'timeout')];
  const {all, target} = aiFailureRuns(entries, epoch + 20 * MIN);
  assert.equal(all.count, 3); assert.equal(all.targets.size, 3); assert.equal(all.since, epoch + 2 * MIN);
  // 대상 a는 다른 대상의 성공과 상관없이 자기 기록만 본다.
  assert.deepEqual(target(key('a')), {count: 2, since: epoch});
});

test('진행 점검 성공은 같은 역할의 정체 점검 연속 실패도 끊는다. 다른 역할·다른 점검·진행 점검 실패는 끊지 않는다', () => {
  const stall = (minute, role) => call(minute, role, 'timeout', {source: 'stall'});
  const progress = (minute, role, reason) => call(minute, role, reason, {source: 'progress', taskId: 't'});
  const run = entries => aiFailureRuns(entries, epoch + 90 * MIN).target('stall:a:');
  assert.deepEqual(run([stall(0, 'a'), stall(30, 'a'), progress(60, 'a', 'reported'), stall(90, 'a')]), {count: 1, since: epoch + 90 * MIN});
  for (const other of [progress(60, 'b', 'reported'), progress(60, 'a', 'timeout'), call(60, 'a', 'reported')])
    assert.deepEqual(run([stall(0, 'a'), stall(30, 'a'), other, stall(90, 'a')]), {count: 3, since: epoch});
  // 정체 점검 성공은 진행 점검의 연속 실패를 끊지 않는다.
  const kept = [progress(0, 'a', 'timeout'), call(30, 'a', 'reported', {source: 'stall'}), progress(60, 'a', 'timeout')];
  assert.equal(aiFailureRuns(kept, epoch + 90 * MIN).target('progress:a:t').count, 2);
});

test('KDN-TODO-1033: 카드가 완료되면 그 카드의 진행 점검 연속 실패를 끊는다. 다른 카드·다른 점검·전체 연속 실패는 그대로다', () => {
  const fail = (minute, taskId, over = {}) => call(minute, 'a', 'timeout', {source: 'progress', taskId, ...over});
  const done = (minute, taskId, over = {}) => ({kind: 'done', role: 'a', taskId, executionKey: `r/${taskId}`, result: 'failed', t: at(minute), ...over});
  const runs = entries => aiFailureRuns(entries, epoch + 90 * MIN);
  const cut = {count: 1, since: epoch + 90 * MIN}, kept = {count: 3, since: epoch};
  const around = (row, id = 't') => [fail(0, id), fail(30, id), row, fail(90, id)];
  assert.deepEqual(runs(around(done(60, 't'))).target('progress:a:t'), cut);
  assert.deepEqual(runs(around(done(60, 't', {result: 'ok'}))).target('progress:a:t'), cut);
  // 재배정받은 다른 역할이 완료한 뒤 이 역할에게 다시 발령된 카드도 같다.
  assert.deepEqual(runs(around(done(60, 't', {role: 'b'}))).target('progress:a:t'), cut);
  // 정식 주소로 부른 점검도 완료 줄의 실행 키로 맞춘다.
  assert.deepEqual(runs(around(done(60, 't'), 'r/t')).target('progress:a:r/t'), cut);
  assert.deepEqual(runs(around(done(60, 'u'))).target('progress:a:t'), kept);
  assert.deepEqual(runs([fail(0, 't'), fail(30, 't'), fail(90, 't')]).target('progress:a:t'), kept);
  const stall = minute => call(minute, 'a', 'timeout', {source: 'stall'});
  assert.equal(runs([stall(0), done(60, 't'), stall(90)]).target('stall:a:').count, 2);
  assert.equal(runs(around(done(60, 't'))).all.count, 3);
  // 완료 줄의 시각은 하루 구간을 끊지 않는다.
  assert.equal(runs([stall(0), done(-9999, 't'), stall(90)]).target('stall:a:').count, 2);
});

test('KDN-TODO-1108: 같은 실행은 표기(taskId)가 달라도 대상 하나로, 다른 실행은 짧은 ID가 같아도 따로 센다', () => {
  const fail = (minute, taskId, executionKey) => call(minute, 'a', 'timeout', {source: 'progress', taskId, ...(executionKey ? {executionKey} : {})});
  const runs = entries => aiFailureRuns(entries, epoch + 90 * MIN), twice = {count: 2, since: epoch};
  // 겹치기 전 `t`와 겹친 뒤 `r/t`는 같은 실행이다. 어느 표기로 물어도 같은 답이고 전체 집계에서도 대상 하나다.
  const same = runs([fail(0, 't', 'r/t'), fail(60, 'r/t', 'r/t')]);
  assert.deepEqual([same.target('progress:a:t'), same.target('progress:a:r/t'), same.all.targets.size], [twice, twice, 1]);
  const twins = runs([fail(0, 't', 'r/t'), fail(30, 'r/t', 'r/t'), fail(60, 'r2/t', 'r2/t')]);
  assert.deepEqual([twins.target('progress:a:r/t').count, twins.target('progress:a:r2/t').count, twins.all.targets.size], [2, 1, 2]);
  // 주소 칸이 없는 옛 줄: 뒤에 같은 표기로 남은 새 줄의 실행으로 잇는다. 새 줄이 없으면 지금처럼 표기로 센다.
  const mixed = runs([fail(0, 't'), fail(60, 't', 'r/t')]);
  assert.deepEqual([mixed.target('progress:a:t'), mixed.all.targets.size], [twice, 1]);
  assert.deepEqual(runs([fail(0, 't'), fail(60, 't')]).target('progress:a:t'), twice);
});

test('KDN-TODO-1108: 완료는 정식 실행 주소로 맞춘다. 짧은 ID만 같은 다른 저장소 카드의 완료는 끊지 않는다', () => {
  const fail = (minute, taskId, over = {executionKey: 'r/t'}) => call(minute, 'a', 'timeout', {source: 'progress', taskId, ...over});
  const done = (taskId, over = {}) => ({kind: 'done', role: 'a', taskId, result: 'ok', t: at(60), ...over});
  const count = (row, id, over) => aiFailureRuns([fail(0, 't', over), fail(30, 't', over), row, fail(90, id, over)], epoch + 90 * MIN)
    .target(`progress:a:${id}`).count;
  assert.equal(count(done('t', {executionKey: 'r2/t'}), 't'), 3, '다른 저장소 카드의 완료');
  assert.equal(count(done('r/t', {executionKey: 'r/t'}), 'r/t'), 1, '겹친 뒤 정식 주소로 남은 완료가 겹치기 전 실패도 끊는다');
  assert.equal(count(done('t', {executionKey: 'r/t'}), 't'), 1);
  assert.equal(count(done('t'), 't'), 1, '주소 칸이 없는 옛 완료는 지금처럼 짧은 ID로 맞춘다');
  assert.equal(count(done('t', {executionKey: 'r/t'}), 't', {}), 1, '주소 칸이 없는 옛 호출도 지금처럼 맞춘다');
});

test('아직 원장 배열에 없는 이번 호출 기록을 맨 뒤에 붙여 센다', () => {
  const entries = [call(0, 'a', 'timeout')];
  const extra = [{kind: 'watch-ai-call', source: 'supervisor-health', role: 'a', taskId: null, reason: 'report-error', requestId: null, t: at(60)}];
  assert.deepEqual(aiFailureRuns(entries, epoch + 60 * MIN, extra).target(key('a')), {count: 2, since: epoch});
});

test('하루보다 오래된 호출 기록은 보지 않는다. 다른 사건의 옛 시각은 구간을 끊지 않는다', () => {
  const old = call(0, 'a', 'timeout'), now = epoch + LOOKBACK_MS + 10 * MIN;
  const recent = call((LOOKBACK_MS + 10 * MIN) / MIN, 'a', 'timeout');
  assert.equal(aiFailureRuns([old, {kind: 'watch-cycle', t: at(1)}, recent], now).target(key('a')).count, 1);
  // 뒤쪽에 옛 시각을 단 다른 사건이 섞여 있어도 그 앞의 최근 호출 기록까지 센다.
  const first = call(60, 'b', 'timeout'), second = call(120, 'b', 'timeout');
  const stale = {kind: 'start', role: 'b', t: '2000-01-01T00:00:00.000Z'};
  assert.equal(aiFailureRuns([first, stale, second, stale], epoch + 120 * MIN).target(key('b')).count, 2);
});

test('올릴 기준: 같은 대상은 연속 2번이면서 30분, 전체는 연속 3번·대상 2개·15분', () => {
  assert.deepEqual([TARGET_FAILS, TARGET_SPAN_MS, ALL_FAILS, ALL_TARGETS, ALL_SPAN_MS], [2, 30 * MIN, 3, 2, 15 * MIN]);
  const now = epoch + 60 * MIN;
  assert.equal(targetFailureDue({count: 1, since: epoch}, now), false, '한 번은 올리지 않는다');
  assert.equal(targetFailureDue({count: 2, since: now - 29 * MIN}, now), false, '짧은 시간 안의 두 번은 올리지 않는다');
  assert.equal(targetFailureDue({count: 2, since: now - 30 * MIN}, now), true);
  assert.equal(targetFailureDue({count: 5, since: null}, now), false, '시각을 모르면 시간 조건을 채우지 못한 것이다');
  const all = (count, targets, minutes) => ({count, targets: new Set(Array.from({length: targets}, (_, i) => i)), since: now - minutes * MIN});
  assert.equal(allFailureDue(all(3, 1, 60), now), false, '한 대상만 실패하면 전체 장애가 아니다');
  assert.equal(allFailureDue(all(2, 2, 60), now), false);
  assert.equal(allFailureDue(all(3, 2, 14), now), false);
  assert.equal(allFailureDue(all(3, 2, 15), now), true);
});
