import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {buildReviewFlows, stage} from '../src/review-flow.mjs';
import {judgeReviews, reviewsFromCenter} from '../src/merge-check.mjs';
import {emptyListFacts, listFactsFromHistory} from '../src/card-list-facts.mjs';
import {buildCardCenter} from '../src/card-center.mjs';
import {createDashboardStoreReader} from '../src/dashboard-store-reader.mjs';
import {readLedger} from '../src/ledger.mjs';
import {dismissedReviewHome} from './helpers/dismissed-review.mjs';

// Why: 검수자가 둘 이상이거나 구현과 수정이 한 라운드에 있으면 업무 줄이 단계 대신 `연결 확인 필요`만 보였다(TODO:KDN-TODO-056).
// 정상인 여러 장은 검수자마다 가장 나중 카드로 단계를 정하고, 실제로 연결이 빠진 묶음만 계속 경고한다.
const at = minute => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
const SHA = 'a'.repeat(40);
// minute: 결과 등록 시각(결과가 없으면 발령 시각). 발령은 결과보다 1분 앞이다.
const card = (key, step, role, state, outcome, minute, extra = {}) => ({
  key: `demo/${key}`, id: key, repo: 'demo', board: '판', title: key, role, workType: 'execution', scope: '범위',
  rallyId: 'r', rallyTitle: '묶음', rallyRound: '1', rallyStep: step, displayState: state, history: [],
  runs: minute === null ? [] : [{role, sentAt: at(outcome ? minute - 1 : minute)}],
  ...(outcome ? {result: {outcome, at: at(minute), by: role, reviewedSha: SHA}} : {}), ...extra,
});
const impl = (extra = {}) => card('impl', 'implementation', '작업자', 'done', 'implemented', 5, extra);
const rv = (key, role, state, outcome, minute, extra) => card(key, 'review', role, state, outcome, minute, extra);
const A = '검수자', B = '검수자-2';
// 카드 순서를 뒤집어도 같은 판정이어야 한다.
function look(cards) {
  const once = list => { const [flow] = buildReviewFlows(list);return [flow.verdict, flow.label, flow.warnings]; };
  const seen = once(cards);
  assert.deepEqual(once([...cards].reverse()), seen, '카드 순서가 바뀌어도 같은 판정');
  return seen;
}
const is = (cards, verdict, label, name) => assert.deepEqual(look(cards), [verdict, label, []], name);

test('재현: 검수자 둘의 판정을 모두 보고 수정 필요 > 검수 중단 > 통과 > 진행 순으로 정한다', () => {
  const pass = rv('a', A, 'done', 'pass', 10);
  for (const [name, second, verdict, label] of [
    ['pass', rv('b', B, 'done', 'pass', 12), 'pass', '최종 검수 통과'],
    ['changes', rv('b', B, 'done', 'changes', 12), 'changes', '수정 필요'],
    ['exception', rv('b', B, 'done', 'exception', 12), 'exception', '검수 중단'],
    ['failed', rv('b', B, 'failed', null, 12), 'exception', '검수 중단'],
    ['running', rv('b', B, 'running', null, 12), 'pending', '검수 중'],
    ['assigned', rv('b', B, 'assigned', null, 12), 'pending', '검수 대기'],
    ['ok', rv('b', B, 'done', 'ok', 12), 'pending', '검수 판정 미기록'],
    ['done', rv('b', B, 'done', null, 12), 'pending', '검수 판정 미기록'],
  ]) is([impl(), pass, second], verdict, label, name);
  const third = rv('c', '검수자-3', 'done', 'exception', 13);
  is([impl(), pass, rv('b', B, 'done', 'changes', 12), third], 'changes', '수정 필요', 'changes가 중단보다 먼저');
  is([impl(), pass, rv('b', B, 'running', null, 12), third], 'exception', '검수 중단', '중단이 진행보다 먼저');
  is([impl(), pass, rv('b', B, 'assigned', null, 12), rv('c', '검수자-3', 'running', null, 13)], 'pending', '검수 중');
  is([impl(), pass, rv('b', B, 'done', null, 12), rv('c', '검수자-3', 'assigned', null, 13)], 'pending', '검수 대기');
});

test('재현: 같은 검수자의 여러 카드는 가장 나중 결과 하나만 센다', () => {
  for (const [before, after, verdict, label] of [
    ['changes', 'pass', 'pass', '최종 검수 통과'],
    ['ok', 'pass', 'pass', '최종 검수 통과'],
    ['exception', 'pass', 'pass', '최종 검수 통과'],
    ['pass', 'changes', 'changes', '수정 필요'],
  ]) {
    is([impl(), rv('old', A, 'done', before, 10), rv('new', ` ${A} `, 'done', after, 20)],
      verdict, label, `${before}→${after}`);
  }
  is([impl(), rv('old', A, 'done', 'changes', 10), rv('new', A, 'running', null, 20)],
    'pending', '검수 중', '다시 발령한 검수가 돈다');
  is([impl(), rv('old', A, 'done', 'changes', 10), rv('new', A, 'done', 'pass', 20), rv('b', B, 'done', 'changes', 12)],
    'changes', '수정 필요', '다른 검수자의 changes는 덮이지 않는다');
});

test('뒤늦은 카드 메모로 at만 올라간 옛 changes는 새 pass를 덮지 않는다', () => {
  const old = rv('old', A, 'done', 'changes', 10), base = {...old, at: at(10)};
  const noted = {...old, at: at(50), history: [base, {...base, at: at(50), note: '덧붙인 메모', noteKind: 'progress'}]};
  is([impl(), noted, rv('new', A, 'done', 'pass', 20)], 'pass', '최종 검수 통과');
});

test('발령·결과 시각이 모두 없으면 처음 기록 시각, 그것도 같으면 키 순으로 가른다(이력 없이 사실만 든 대시보드 카드 포함)', () => {
  const bare = (key, state, minute) => rv(key, A, state, null, null,
    {at: at(90), history: [{status: 'assigned', at: at(minute)}]});
  is([impl(), bare('z-old', 'running', 10), bare('a-new', 'assigned', 20)], 'pending', '검수 대기', '처음 기록이 나중인 카드');
  is([impl(), bare('a', 'running', 10), bare('b', 'assigned', 10)], 'pending', '검수 대기', '동점이면 키가 뒤인 카드');
  const facts = item => { const {history, ...rest} = item;return {...rest, listFacts: listFactsFromHistory(history)}; };
  is([impl(), facts(bare('z-old', 'running', 10)), facts(bare('a-new', 'assigned', 20))],
    'pending', '검수 대기', '사실만 든 카드');
  const none = (key, state) => {
    const {history, ...rest} = bare(key, state, 1);
    return {...rest, listFacts: emptyListFacts()};
  };
  is([impl(), none('a', 'running'), none('b', 'assigned')], 'pending', '검수 대기', '시각을 전혀 모르는 카드');
});

test('재현: 먼저 만든 초안을 changes 뒤에 배정만 해도 전체 이력과 대시보드 요약 읽기 모두 수정 필요다(0e3e529c-1)', () => {
  const draft = rv('draft', A, 'assigned', null, null, {at: at(30),
    history: [{status: 'draft', at: at(10)}, {status: 'assigned', at: at(30)}]});
  const brief = {...draft, history: [], listFacts: listFactsFromHistory(draft.history)};
  const changes = rv('changes', A, 'done', 'changes', 20);
  is([impl(), draft, changes], 'changes', '수정 필요', '전체 이력');
  is([impl(), brief, changes], 'changes', '수정 필요', '요약 사실');

  // 실제 저장소와 대시보드가 쓰는 요약 판독기
  const f = dismissedReviewHome(), work = f.addWork('w');
  f.run(work, 'implementation', 'maker', 'implemented');
  const body = `# 실행\n\n## 읽고 시작할 것\n- ${f.home}/AGENTS.md — 규칙\n`;
  f.works.change(work, 'execute', {title: '먼저 만든 초안', body, phase: 'review', round: '1'},
    {revision: f.works.get(work).revision, by: '감독', note: '등록'});
  const early = f.works.get(work).executions.at(-1).key;
  f.run(work, 'review', 'rv-b', 'changes', f.head);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); // 배정 시각이 changes 등록보다 뒤가 되게
  f.cards.update(early, {status: 'assigned', scope: '범위', board: 'b', role: 'rv-b', rallyId: 'w',
    rallyTitle: f.works.get(work).title, rallyRound: '1', rallyStep: 'review'},
  {revision: f.cards.get(early).revision, by: '감독', note: '배정', manual: true});
  const labels = cards => {
    const center = buildCardCenter({cards, entries: readLedger(f.home), tree: [], runtimeKnown: false}).cards;
    return look(center)[1];
  };
  assert.equal(labels(f.cards.list()), '수정 필요', '전체 이력');
  const summary = createDashboardStoreReader(f.home, 'cards', {facts: true, summaryBodies: true}).read();
  assert.ok(summary.every(item => !item.history?.length && item.listFacts), '이력 없이 사실만 든 카드');
  assert.equal(labels(summary), '수정 필요', '대시보드 요약 읽기');
});

test('담당이 비었거나 인계 없이 재배정된 changes는 합치지 않고 카드마다 센다', () => {
  is([impl(), rv('a', '', 'done', 'changes', 10), rv('b', null, 'done', 'pass', 20)], 'changes', '수정 필요', '담당 없음');
  const base = rv('moved', A, 'done', 'changes', 10);
  const moved = {...base, role: B, history: [{...base, at: at(10)}]};
  assert.equal(stage(moved).reassigned, true);
  is([impl(), moved, rv('b', B, 'done', 'pass', 20)], 'changes', '수정 필요', '재배정된 changes');
});

test('재현: 구현과 수정이 한 라운드에 있어도 단계를 보인다', () => {
  const fix = (state, outcome, minute) => card('fix', 'fix', '작업자', state, outcome, minute);
  is([impl(), fix('running', null, 8)], 'pending', '수정 진행 중');
  is([impl(), fix('done', 'implemented', 8)], 'pending', '검수 대기');
  is([impl(), fix('done', 'implemented', 8), rv('a', A, 'running', null, 9)], 'pending', '검수 중');
  is([impl(), fix('done', 'implemented', 8), rv('a', A, 'done', 'pass', 10)], 'pass', '최종 검수 통과');
  is([impl(), card('impl2', 'implementation', '작업자-2', 'running', null, 8)], 'pending', '구현 진행 중');
});

test('유지: 검수를 미리 발령했어도 구현·수정 결과가 아직 없으면 검수 대기가 아니라 진행 중이다', () => {
  const waiting = [rv('a', A, 'assigned', null, 6), rv('b', B, 'assigned', null, 6)];
  is([card('impl', 'implementation', '작업자', 'running', null, 5), waiting[0]], 'pending', '구현 진행 중', '검수자 한 명');
  is([card('impl', 'implementation', '작업자', 'running', null, 5), ...waiting], 'pending', '구현 진행 중', '검수자 두 명');
  is([impl(), ...waiting], 'pending', '검수 대기');
});

test('통과 뒤 구현이 바뀌었으면 통과로 보이지 않는다', () => {
  const late = card('fix', 'fix', '작업자', 'done', 'implemented', 11);
  const both = [rv('a', A, 'done', 'pass', 10), rv('b', B, 'done', 'pass', 12)];
  is([impl(), late, ...both], 'pending', '구현 변경 뒤 재검수 필요', '한 검수자의 pass보다 나중에 등록한 수정');
  is([impl(), late, both[1], rv('a2', A, 'done', 'pass', 13), both[0]], 'pass', '최종 검수 통과', '그 검수자가 다시 통과');
  is([impl({runs: [{role: '작업자', sentAt: at(30)}]}), ...both], 'pending', '구현 변경 뒤 재검수 필요', '구현 재발령');
});

test('전원 통과여도 끝나지 않은 작업 카드가 있으면 진행 중이다. 결과 없이 완료했거나 닫은 작업 카드는 통과를 막지 않는다', () => {
  const both = [rv('a', A, 'done', 'pass', 10), rv('b', B, 'done', 'pass', 12)];
  const work = (step, state) => card('extra', step, '작업자-2', state, null, 15);
  is([impl(), work('fix', 'running'), ...both], 'pending', '수정 진행 중');
  is([impl(), work('fix', 'assigned'), ...both], 'pending', '수정 진행 중');
  is([impl(), work('implementation', 'running'), ...both], 'pending', '구현 진행 중');
  is([impl(), work('fix', 'done'), ...both], 'pass', '최종 검수 통과');
  for (const state of ['done', 'archived', 'superseded', 'cancelled']) {
    is([card('impl', 'implementation', '작업자', state, null, 5), ...both], 'pass', '최종 검수 통과', state);
  }
});

test('유지: 라운드 누락·구현 카드 없음·이전 라운드 검수 없음·묶음 제목 다름은 연결 확인 필요다', () => {
  const both = [rv('a', A, 'done', 'pass', 10), rv('b', B, 'done', 'pass', 12)];
  const round = (item, number) => ({...item, rallyRound: String(number)});
  for (const [name, cards, warning] of [
    ['라운드 누락', [impl(), ...both, round(card('fix', 'fix', '작업자', 'running', null, 20), 3)], '중간 라운드 연결이 빠져 있습니다.'],
    ['구현 없음', both, '1라운드의 구현·수정 카드가 연결되지 않았습니다.'],
    ['이전 라운드 검수 없음', [impl(), round(card('fix', 'fix', '작업자', 'done', 'implemented', 20), 2)],
      '1라운드의 검수 카드가 연결되지 않았습니다.'],
    ['제목 다름', [impl({rallyTitle: '다른 묶음'}), ...both], '같은 묶음의 제목이 서로 다릅니다.'],
  ]) {
    const [verdict, label, warnings] = look(cards);
    assert.deepEqual([verdict, label, warnings], ['unconfirmed', '연결 확인 필요', [warning]], name);
  }
});

// 고치기 전 코드(origin/main 166afbff)에서 뽑은 값이다. stage()와 머지 판정은 화면 단계 규칙과 무관하게 그대로여야 한다.
test('불변: stage() 출력과 머지 판정은 바뀌지 않는다', () => {
  assert.deepEqual(stage(rv('a', A, 'done', 'pass', 10)), {
    key: 'demo/a', title: 'a', role: A, step: 'review', state: 'done', stateLabel: '완료', recordedOutcome: 'pass',
    outcome: 'pass', outcomeLabel: '통과', resultAt: at(10), resultBy: A, hasResult: true, stale: false,
    reassigned: false,
  });
  assert.deepEqual(stage(rv('a', A, 'running', 'pass', 10, {runs: [{role: A, sentAt: at(11)}]})), {
    key: 'demo/a', title: 'a', role: A, step: 'review', state: 'running', stateLabel: '작업중', recordedOutcome: 'pass',
    outcome: null, outcomeLabel: '이전 판정 · 통과', resultAt: at(10), resultBy: A, hasResult: true,
    stale: true, reassigned: false,
  });
  const judge = cards => judgeReviews(reviewsFromCenter({cards},
    {executions: cards.map(item => ({key: item.key, phase: item.rallyStep}))}), SHA).result;
  const pass = rv('a', A, 'done', 'pass', 10);
  for (const [cards, result] of [
    [[pass, rv('b', B, 'done', 'pass', 12)], '같음'],
    [[pass, rv('b', B, 'done', 'changes', 12)], '같은 커밋 검수 changes'],
    [[rv('b', A, 'done', 'changes', 8), pass], '같음'],
    [[pass, rv('b', B, 'done', 'exception', 12)], '같음'],
    [[pass, rv('b', B, 'running', null, 12)], '같음'],
    [[rv('b', B, 'running', null, 12)], '검수 pass 없음'],
  ]) assert.equal(judge([impl(), ...cards]), result);
});
