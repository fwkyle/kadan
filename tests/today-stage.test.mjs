import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {stageOf, baseRound, executionFacts, compareText} from '../src/today-stage.mjs';
import {buildCardCenter} from '../src/card-center.mjs';

const t = hm => `2026-12-01T${hm}:00.000Z`;
let n = 0;
// 기본값은 "끝난 실행": 완료 표시 ok, 구현·수정은 implemented, 검수는 pass.
const step = (phase, round, o = {}) => ({
  executionKey: `app/exec-${String(++n).padStart(8, '0')}-0000-4000-8000-000000000000`,
  phase, round, status: 'done', result: 'ok', outcome: phase === 'review' ? 'pass' : 'implemented',
  role: phase === 'review' ? 'app-검수자' : 'app-작업자', registeredAt: null, resultAt: null, ...o});
const impl = (round, o) => step('implementation', round, o);
const fix = (round, o) => step('fix', round, o);
const review = (round, o) => step('review', round, o);
const going = {status: 'assigned', result: null, outcome: null};
const verdict = steps => {
  const {round, stage, showNotes} = stageOf(steps);
  return [round, stage?.verdict ?? null, stage?.label ?? null, showNotes];
};

test('today §6-7 사례 표: 검수 여러 장은 모두 끝나야 판정이 나고 changes가 하나라도 있으면 changes', () => {
  const two = (a, b) => [impl(1), review(1, a), review(1, {role: 'app-검수자-2', ...b})];
  assert.deepEqual(verdict(two({}, going)), [1, 'pending', '검수 중', false]);
  assert.deepEqual(verdict(two({}, {outcome: 'changes'})), [1, 'changes', '수정 필요', false]);
  assert.deepEqual(verdict(two({}, {})), [1, 'pass', '최종 검수 통과', false]);
  assert.deepEqual(verdict(two({outcome: 'ok'}, {outcome: 'ok'})), [1, 'pending', '검수 판정 미기록', false]);
  assert.deepEqual(verdict(two({}, {outcome: null})), [1, 'pending', '검수 판정 미기록', false]);
});

test('today §6-7 사례 표: 구현·수정이 여러 장이면 하나라도 안 끝났을 때 진행 중', () => {
  assert.deepEqual(verdict([impl(1), impl(1, going)]), [1, 'pending', '구현 진행 중', false]);
  assert.deepEqual(verdict([impl(2), fix(2, going), impl(2, going)]), [2, 'pending', '수정 진행 중', false]);
  assert.deepEqual(verdict([impl(1)]), [1, 'pending', '검수 대기', false]);
});

test('today §6-7 사례 표: 완료 표시 없는 검수에 pass만 등록하면 검수 중', () => {
  const steps = [impl(1), review(1, {status: 'running', result: null, outcome: 'pass', resultAt: t('02:00')})];
  assert.deepEqual(verdict(steps), [1, 'pending', '검수 중', false]);
});

test('today §6-7 사례 표: 검수 pass 뒤 같은 라운드에 수정이 연결되어 끝나면 검수 대기', () => {
  const timed = [impl(1, {registeredAt: t('01:00')}),
    review(1, {registeredAt: t('01:30'), resultAt: t('02:00')}), fix(1, {registeredAt: t('03:00')})];
  assert.deepEqual(verdict(timed), [1, 'pending', '검수 대기', false]);
  // 시각을 모르면 업무에 연결된 순서로 비교한다.
  assert.deepEqual(verdict([impl(1), review(1), fix(1)]), [1, 'pending', '검수 대기', false]);
  // 검수 결과 등록보다 먼저 연결된 수정은 검수를 무효로 하지 않는다(연결 기준).
  const before = [impl(1, {registeredAt: t('01:00')}), fix(1, {registeredAt: t('01:40')}),
    review(1, {registeredAt: t('01:30'), resultAt: t('02:00')})];
  assert.deepEqual(verdict(before), [1, 'pass', '최종 검수 통과', false]);
  // 결과를 아직 등록하지 않은 검수는 연결 시각으로 비교한다.
  const noResult = [impl(1, {registeredAt: t('01:00')}), review(1, {...going, registeredAt: t('01:30')}),
    fix(1, {registeredAt: t('01:40')})];
  assert.deepEqual(verdict(noResult), [1, 'pending', '검수 대기', false]);
});

test('today §6-7 사례 표: 초안·취소·대체된 실행은 라운드와 단계에 세지 않는다', () => {
  const base = () => [impl(3), review(3, {outcome: 'changes'})];
  for (const status of ['draft', 'ready']) {
    assert.deepEqual(verdict([...base(), fix(4, {...going, status})]), [3, 'changes', '수정 필요', false], status);
  }
  for (const status of ['cancelled', 'superseded']) {
    assert.deepEqual(verdict([...base(), fix(4, {...going, status})]), [3, 'changes', '수정 필요', false], status);
    // 검수 뒤에 연결했다가 취소·대체한 수정은 검수를 무효로 하지 않는다.
    assert.deepEqual(verdict([impl(1), review(1), fix(1, {...going, status})]), [1, 'pass', '최종 검수 통과', false]);
    // 실패한 뒤 대체된 수정은 실패로 세지 않는다.
    assert.deepEqual(verdict([fix(2, {status, result: 'failed', outcome: null}), fix(2), review(2)]),
      [2, 'pass', '최종 검수 통과', false]);
  }
  // 진행 중에 취소된 검수는 기다리지 않는다.
  assert.deepEqual(verdict([impl(1), review(1), review(1, {...going, status: 'cancelled', role: 'app-검수자-2'})]),
    [1, 'pass', '최종 검수 통과', false]);
  assert.deepEqual(verdict([impl(1, {...going, status: 'draft'})]), [null, null, null, false]);
});

test('today §6-7 판정 대상은 저장된 카드 상태로 가른다: 미뤄 둔 실행·상태만 완료인 실행은 안 끝남', () => {
  // 시작 전에 미뤄 둔(archived) 실행은 판정 대상이고 안 끝난 것이다.
  assert.deepEqual(verdict([impl(1), review(1), fix(2, {...going, status: 'archived'})]),
    [2, 'pending', '수정 진행 중', false]);
  assert.deepEqual(verdict([impl(1, {...going, status: 'hold'})]), [1, 'pending', '구현 진행 중', false]);
  // 완료 표시 없이 상태만 완료로 닫은 검수가 있으면 검수 중에 머문다.
  assert.deepEqual(verdict([impl(1), review(1, {status: 'done', result: null, outcome: null})]),
    [1, 'pending', '검수 중', false]);
});

test('today §6-7 사례 표: 같은 역할의 검수 두 장은 뒤 것만, 실패한 앞 검수도 쓰지 않는다', () => {
  const pair = (first, second) => [impl(1, {registeredAt: t('01:00')}),
    review(1, {registeredAt: t('02:00'), resultAt: t('02:20'), ...first}),
    review(1, {registeredAt: t('02:30'), resultAt: t('02:50'), ...second})];
  assert.deepEqual(verdict(pair({outcome: 'changes'}, {})), [1, 'pass', '최종 검수 통과', false]);
  assert.deepEqual(verdict(pair({}, {outcome: 'changes'})), [1, 'changes', '수정 필요', false]);
  assert.deepEqual(verdict(pair({result: 'failed', outcome: null}, {})), [1, 'pass', '최종 검수 통과', false]);
  // 연결 시각이 같으면 실행 키가 뒤인 것이 유효하다.
  const tie = [impl(1), review(1, {registeredAt: t('02:00'), outcome: 'changes'}),
    review(1, {registeredAt: t('02:00')})];
  assert.deepEqual(verdict(tie), [1, 'pass', '최종 검수 통과', false]);
  assert.deepEqual(verdict([tie[0], tie[2], tie[1]]), [1, 'pass', '최종 검수 통과', false]);
  // 역할이 없는 검수는 저마다 따로 센다.
  assert.deepEqual(verdict([impl(1), review(1, {role: null, outcome: 'changes'}), review(1, {role: null})]),
    [1, 'changes', '수정 필요', false]);
});

test('today §6-7 사례 표: 중간 라운드가 비어도 지금 라운드만 보고, 검수 뒤 수정이 돌면 수정 진행 중', () => {
  assert.deepEqual(verdict([impl(1), review(1), fix(4, going)]), [4, 'pending', '수정 진행 중', true]);
  assert.deepEqual(verdict([impl(2), review(2, {outcome: 'changes'}), fix(2, going)]),
    [2, 'pending', '수정 진행 중', false]);
});

test('today §6-7 사례 표: 실패는 실행 중단·검수 중단, 카드를 못 찾은 연결은 연결 확인 필요가 먼저', () => {
  // 구현 담당 둘 중 하나만 failed 완료 표시여도 실행 중단이다.
  assert.deepEqual(verdict([impl(1, {status: 'assigned', result: 'failed', outcome: null})]),
    [1, 'exception', '실행 중단', false]);
  assert.deepEqual(verdict([impl(1, {outcome: 'exception'})]), [1, 'exception', '실행 중단', false]);
  assert.deepEqual(verdict([impl(1), review(1, {result: 'failed', outcome: null})]), [1, 'exception', '검수 중단', false]);
  assert.deepEqual(verdict([impl(1), review(1, {outcome: 'failed'}), fix(1, {status: 'unknown'})]),
    [1, 'unconfirmed', '연결 확인 필요', false]);
});

test('today §6-7 지금 라운드: 번호표(100 이상) 업무와 다른 단계만 있는 업무는 없음', () => {
  assert.equal(baseRound([impl(1), impl(101)]), null);
  assert.equal(baseRound([step('research', 3), step('deploy', 5)]), null);
  assert.equal(baseRound([impl(2), step('deploy', 7)]), 2);
  assert.deepEqual(stageOf([]), {round: null, stage: null, showNotes: false});
  // '왜'는 지금 라운드가 4 이상일 때만 보인다. 끝난 업무도 같은 계산이다.
  assert.equal(stageOf([impl(3)]).showNotes, false);
  assert.equal(stageOf([impl(4), review(4)]).showNotes, true);
});

test('today §6-7 실행 카드에서 뽑는 사실: 완료 표시는 지금 발령의 모든 담당, 판정은 지금 발령 뒤 등록분만', () => {
  const run = (state, sentAt = t('01:00')) => ({role: 'r', state, sentAt});
  const card = (runs, result) => ({status: 'assigned', role: 'app-작업자', runs, result});
  assert.deepEqual(executionFacts(null), {status: 'unknown', role: null, result: null, outcome: null, resultAt: null});
  assert.equal(executionFacts(card([run('done'), run('done')])).result, 'ok');
  assert.equal(executionFacts(card([run('done'), run('unconfirmed')])).result, null);
  assert.equal(executionFacts(card([run('failed'), run('unconfirmed')])).result, 'failed');
  assert.equal(executionFacts(card([])).result, null);
  const pass = {outcome: 'pass', at: t('02:00')};
  assert.deepEqual(executionFacts(card([run('done')], pass)),
    {status: 'assigned', role: 'app-작업자', result: 'ok', outcome: 'pass', resultAt: t('02:00')});
  // 다시 발령하면 새 결과 등록이 올 때까지 판정이 없다. 발령 기록이 없는 실행의 판정도 세지 않는다.
  assert.equal(executionFacts(card([run('unconfirmed', t('03:00'))], pass)).outcome, null);
  assert.equal(executionFacts(card([], pass)).outcome, null);
});

test('today §6-7 저장 상태가 ready인 실행은 발령 기록이 있어도 세지 않는다(표시 상태가 아니라 저장된 상태)', () => {
  // 준비(ready)로 되돌린 카드에 옛 발령 기록이 남아 있으면 화면 표시는 미확인이지만, 판정은 저장된 상태를 본다.
  const stored = executionFacts({status: 'ready', role: null, displayState: 'unconfirmed',
    runs: [{role: 'app-작업자', state: 'unconfirmed', sentAt: t('01:00')}], result: null});
  assert.equal(stored.status, 'ready');
  assert.deepEqual(verdict([impl(3), review(3, {outcome: 'changes'}), fix(4, stored)]), [3, 'changes', '수정 필요', false]);
  assert.deepEqual(verdict([impl(3), review(3, {outcome: 'changes'}), fix(4, {...stored, status: 'assigned'})]),
    [4, 'pending', '수정 진행 중', true]);
});

test('today §6-13 글자 비교는 코드 포인트 순이다', () => {
  // UTF-16 단위 순이면 보충 평면 글자(𠀀)가 U+FFxx 글자보다 앞에 온다.
  assert.ok(compareText('\u{FF21}', '\u{20000}') < 0);
  assert.ok(['b', 'a', '가', 'A'].sort(compareText).join('') === 'Aab가');
});

// ── 8라운드 판정표: 유효한 지금 발령만 쓴다 ──
const reviewCard = (history, result = {outcome: 'pass', at: t('02:00')}) => {
  const last = history.at(-1);
  return {...last, result, history};
};
const row = (revision, hm, fields) => ({key: 'app/exec-2', repo: 'app', id: 'exec-2', repoPath: '/repo/app',
  scope: '범위', workType: 'execution', board: 'board', revision, at: t(hm), ...fields});
const centerOf = (card, entries) => buildCardCenter({cards: [card], entries, tree: [], runtimeKnown: false,
  now: Date.parse(t('05:00'))}).cards[0];
const sent = (role, hm) => ({kind: 'send', role, by: 'app-감독', taskId: 'app/exec-2', t: t(hm)});
const finished = (role, hm, result = 'ok') => ({kind: 'done', role, by: role, taskId: 'app/exec-2', result, t: t(hm)});

test('today f0455ac9-1 5767797f-2 다시 배정한 검수는 새 발령 전까지 완료 표시·판정이 없다(옛 pass를 쓰지 않는다)', () => {
  const history = [
    row(1, '01:00', {status: 'assigned', role: 'app-검수자'}),
    row(2, '02:00', {status: 'assigned', role: 'app-검수자', result: {outcome: 'pass', at: t('02:00')}}),
    row(3, '02:30', {status: 'done', role: 'app-검수자', result: {outcome: 'pass', at: t('02:00')}}),
  ];
  const entries = [sent('app-검수자', '01:05'), finished('app-검수자', '02:01')];
  // 대조군: 다시 배정하기 전에는 끝난 검수의 pass다.
  assert.deepEqual(executionFacts(centerOf(reviewCard(history), entries)),
    {status: 'done', role: 'app-검수자', result: 'ok', outcome: 'pass', resultAt: t('02:00')});
  // 03:00에 새 역할로 다시 배정(새 발령 전): 표시 상태는 assigned이고 옛 완료 표시·판정은 지금 발령의 것이 아니다.
  const reassigned = reviewCard([...history,
    row(4, '03:00', {status: 'assigned', role: 'app-검수자-2', result: {outcome: 'pass', at: t('02:00')}})]);
  const card = centerOf(reassigned, entries);
  assert.equal(card.displayState, 'assigned');
  assert.deepEqual(executionFacts(card),
    {status: 'assigned', role: 'app-검수자-2', result: null, outcome: null, resultAt: null});
  assert.deepEqual(verdict([impl(1), review(1, {...executionFacts(card), registeredAt: t('01:00')})]),
    [1, 'pending', '검수 중', false]);
  // 새 역할에 발령까지 한 대조군도 옛 판정을 쓰지 않는다. 새 담당이 끝내도 판정은 새로 등록해야 한다.
  const resent = [...entries, sent('app-검수자-2', '03:10')];
  assert.deepEqual(executionFacts(centerOf(reassigned, resent)),
    {status: 'assigned', role: 'app-검수자-2', result: null, outcome: null, resultAt: null});
  const done = executionFacts(centerOf(reassigned, [...resent, finished('app-검수자-2', '03:20')]));
  assert.deepEqual([done.result, done.outcome, done.resultAt], ['ok', null, null]);
  // 상태는 그대로 두고 역할만 바꿔도(판정 등록 뒤) 옛 판정은 새 역할의 것이 아니다.
  const roleOnly = reviewCard([...history.slice(0, 2),
    row(3, '02:10', {status: 'assigned', role: 'app-검수자-2', result: {outcome: 'pass', at: t('02:00')}})]);
  assert.equal(executionFacts(centerOf(roleOnly, entries)).outcome, null);
  // 판정 등록 뒤 멈췄다가 다시 연 실행은 완료 표시가 와도 옛 판정을 세지 않는다.
  const resumed = reviewCard([...history.slice(0, 2),
    row(3, '02:10', {status: 'hold', role: 'app-검수자', result: {outcome: 'pass', at: t('02:00')}}),
    row(4, '02:20', {status: 'assigned', role: 'app-검수자', result: {outcome: 'pass', at: t('02:00')}})]);
  assert.deepEqual(executionFacts(centerOf(resumed, [sent('app-검수자', '01:05')])),
    {status: 'assigned', role: 'app-검수자', result: null, outcome: null, resultAt: null});
  // 30dda702-1: 다시 열기 전에 받은 발령의 완료가 뒤늦게 와도 지금 발령의 것이 아니다. 다시 발령해야 센다.
  const late = executionFacts(centerOf(resumed, [sent('app-검수자', '01:05'), finished('app-검수자', '02:40')]));
  assert.deepEqual([late.result, late.outcome], [null, null]);
  const again = executionFacts(centerOf(resumed,
    [sent('app-검수자', '01:05'), sent('app-검수자', '02:30'), finished('app-검수자', '02:40')]));
  assert.deepEqual([again.result, again.outcome], ['ok', null], '다시 발령한 뒤의 완료는 센다(옛 판정은 여전히 세지 않는다)');
});

test('today f0455ac9-1 5767797f-1 발령 기록이 없거나 발령 시각이 손상된 실행은 완료 줄·판정이 있어도 쓰지 않는다', () => {
  const pass = {outcome: 'pass', at: t('02:00')};
  // 발령(send) 없이 완료 줄만 있는 실행: card-center는 sentAt 없는 run을 만든다.
  const noSend = {status: 'assigned', role: 'app-검수자', result: pass,
    runs: [{role: 'app-검수자', state: 'done', at: t('02:01')}]};
  assert.deepEqual(executionFacts(noSend),
    {status: 'assigned', role: 'app-검수자', result: null, outcome: null, resultAt: null});
  const broken = {...noSend, runs: [{role: 'app-검수자', state: 'done', sentAt: '시각 아님', at: t('02:01')}]};
  assert.deepEqual([executionFacts(broken).result, executionFacts(broken).outcome], [null, null]);
  // 담당 둘 중 하나만 발령 시각이 없어도 지금 발령으로 치지 않는다.
  const mixed = {...noSend, runs: [{role: 'a', state: 'done', sentAt: t('01:00'), at: t('01:30')}, ...noSend.runs]};
  assert.deepEqual([executionFacts(mixed).result, executionFacts(mixed).outcome], [null, null]);
  // 원장으로 같은 것을 만든다: 발령 없이 implemented를 등록하고 완료 줄만 남긴 구현은 '검수 대기'가 아니라 '구현 진행 중'이다.
  const card = centerOf(reviewCard([row(1, '01:00', {status: 'assigned', role: 'app-작업자'})],
    {outcome: 'implemented', at: t('02:00')}), [finished('app-작업자', '02:01')]);
  const facts = executionFacts(card);
  assert.deepEqual([facts.result, facts.outcome], [null, null]);
  assert.deepEqual(verdict([impl(1, facts)]), [1, 'pending', '구현 진행 중', false]);
});

test('today 5767797f-7 지금 라운드는 1~99의 정수만 센다(0·빈 값·소수는 없음)', () => {
  for (const round of [0, null, undefined, 1.5, NaN, '2', 100]) {
    assert.equal(baseRound([impl(round, going)]), null, String(round));
    assert.deepEqual(verdict([impl(1), impl(round, going)]), [null, null, null, false], String(round));
  }
  assert.equal(baseRound([impl(1), impl(99, going)]), 99);
});

// ── 9라운드 판정표: 재배정·재개 경계 뒤에 발령된 실행만 센다 ──
const factsOf = (card, entries) => {
  const {result, outcome} = executionFacts(centerOf(card, entries));
  return [result, outcome];
};

test('today 30dda702-1 (가) 옛 담당이 실패한 뒤 새 담당에게 다시 배정하면 옛 실패가 새 담당의 발령에 섞이지 않는다', () => {
  const A = 'app-검수자', B = 'app-검수자-2', pass = {outcome: 'pass', at: t('03:30')};
  // A 발령(01:05) → A failed(01:40) → 카드 done(02:00) → B로 assigned(03:00) → B 발령(03:10) → B pass 등록(03:30) → B 완료(03:40)
  const closed = [row(1, '01:00', {status: 'assigned', role: A}), row(2, '02:00', {status: 'done', role: A})];
  const reassigned = [...closed, row(3, '03:00', {status: 'assigned', role: B})];
  const reported = [...reassigned, row(4, '03:30', {status: 'assigned', role: B, result: pass})];
  const first = [sent(A, '01:05'), finished(A, '01:40', 'failed')];
  // 대조군: 다시 배정하기 전에는 A의 실패다.
  assert.deepEqual(factsOf(reviewCard(closed, null), first), ['failed', null]);
  assert.deepEqual(factsOf(reviewCard(reassigned, null), first), [null, null], '새 발령 전');
  const dispatched = [...first, sent(B, '03:10')];
  assert.deepEqual(factsOf(reviewCard(reassigned, null), dispatched), [null, null], '새 담당 발령 뒤');
  assert.deepEqual(factsOf(reviewCard(reported, pass), dispatched), [null, 'pass'], '판정 등록 뒤(완료 표시 전)');
  const done = [...dispatched, finished(B, '03:40')];
  const card = centerOf(reviewCard(reported, pass), done);
  assert.deepEqual(executionFacts(card),
    {status: 'assigned', role: B, result: 'ok', outcome: 'pass', resultAt: t('03:30')});
  assert.deepEqual(verdict([impl(1), review(1, {...executionFacts(card), registeredAt: t('01:00')})]),
    [1, 'pass', '최종 검수 통과', false]);
  // 그 뒤 카드 상태를 완료로 닫아도(경계 없음) 옛 담당의 실패는 세지 않는다.
  const shut = reviewCard([...reported, row(5, '04:00', {status: 'done', role: B, result: pass})], pass);
  assert.deepEqual(factsOf(shut, done), ['ok', 'pass']);
  // 옛 담당의 실패가 새 발령보다 늦게 도착해도 같다.
  assert.deepEqual(factsOf(reviewCard(reported, pass),
    [sent(A, '01:05'), sent(B, '03:10'), finished(A, '03:20', 'failed'), finished(B, '03:40')]), ['ok', 'pass']);
});

test('today 30dda702-1 (나) 재배정 전에 받은 발령의 완료가 재배정 뒤에 도착해도 쓰지 않는다(새 담당 발령 없음)', () => {
  const A = 'app-검수자', B = 'app-검수자-2';
  // A 발령(01:05) → hold(02:00) → B로 재배정(03:00) → A가 늦게 ok(03:20), B 발령 없음
  const history = [row(1, '01:00', {status: 'assigned', role: A}), row(2, '02:00', {status: 'hold', role: A}),
    row(3, '03:00', {status: 'assigned', role: B})];
  const entries = [sent(A, '01:05'), finished(A, '03:20')];
  const card = centerOf(reviewCard(history, null), entries);
  assert.deepEqual(executionFacts(card), {status: 'assigned', role: B, result: null, outcome: null, resultAt: null});
  assert.deepEqual(verdict([impl(1), review(1, {...executionFacts(card), registeredAt: t('01:00')})]),
    [1, 'pending', '검수 중', false]);
  // 같은 역할로 멈췄다 다시 연 경우도 같다: 다시 열기 전 발령의 늦은 완료는 쓰지 않는다.
  const same = [...history.slice(0, 2), row(3, '03:00', {status: 'assigned', role: A})];
  assert.deepEqual(factsOf(reviewCard(same, null), entries), [null, null]);
  // 대조군: 경계 없이(멈춘 적 없이) 늦게 온 완료는 지금 발령의 완료다.
  assert.deepEqual(factsOf(reviewCard(history.slice(0, 1), null), entries), ['ok', null]);
  // 역할이 바뀐 적 없는 카드에서 두 담당에게 발령한 경우는 지금처럼 모든 담당을 본다(하나라도 failed면 failed).
  assert.deepEqual(factsOf(reviewCard(history.slice(0, 1), null),
    [sent(A, '01:05'), sent(B, '01:06'), finished(A, '01:30'), finished(B, '01:40', 'failed')]), ['failed', null]);
});

test('today 30dda702-1 경계와 같은 시각에 발령된 실행은 센다(배정과 발령이 같은 밀리초여도 지금 발령이다)', () => {
  const A = 'app-검수자';
  const history = [row(1, '01:00', {status: 'draft', role: null}), row(2, '02:00', {status: 'assigned', role: A})];
  assert.deepEqual(factsOf(reviewCard(history, null), [sent(A, '02:00'), finished(A, '02:30')]), ['ok', null]);
  // 1분 앞의 발령은 경계 전이라 세지 않는다.
  assert.deepEqual(factsOf(reviewCard(history, null), [sent(A, '01:59'), finished(A, '02:30')]), [null, null]);
});
