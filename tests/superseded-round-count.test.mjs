import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {buildRallies, renderRallies} from '../src/rallies.mjs';
import {buildReviewFlows} from '../src/review-flow.mjs';
import {buildCardFlows, renderRallyFlow} from '../src/dashboard-flow.mjs';
import {dashboardData} from '../src/dashboard-api.mjs';
import {cardCommand} from '../src/card-command.mjs';
import {appendStream, createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {CardStore} from '../src/card-store.mjs';
import {mergeCheck} from '../src/merge-check.mjs';
import {mergeGate} from '../src/merge-gate.mjs';
import {setRepoPolicy} from '../src/autopilot-repo-policy.mjs';
import {dashboardFixture} from './helpers/dashboard-fixture.mjs';

// Why: 같은 라운드의 카드를 새 카드로 다시 발령하고 옛 카드를 대체·취소로 닫으면, 새 카드가 끝나도 옛 카드까지 세어
// '연결 확인 필요'·'흐름 확인 필요'로 남았다(12-27 F02). 살아 있는 카드가 있을 때만 닫은 옛 카드를 집계·판정에서 뺀다.
const outcomeAt = {impl: '2026-01-01T00:00:00Z', old: '2026-01-02T00:00:00Z', next: '2026-01-03T00:00:00Z'};
const card = (id, round, step, displayState = 'done', outcome = null, at = outcomeAt.next) => ({
  key: `demo/${id}`, id, repo: 'demo', board: '판', title: id, role: `${id}-담당`, workType: 'execution',
  rallyId: 'photos', rallyTitle: '사진', rallyRound: String(round), rallyStep: step, status: displayState, displayState,
  history: [], runs: [], ...(outcome ? {result: {outcome, at, by: '담당'}} : {}),
});
const impl = (id = 'impl', round = 1) => card(id, round, 'implementation', 'done', 'implemented', outcomeAt.impl);
const closed = (id, step, state = 'superseded', outcome = null, round = 1) => card(id, round, step, state, outcome, outcomeAt.old);
// 세 집계를 한 번에 본다. 카드 순서에 기대지 않는지 보려고 뒤집은 순서도 같은 값인지 확인한다.
function look(cards) {
  const once = list => {
    const [rally] = buildRallies(list), [flow] = buildReviewFlows(list);
    const phase = buildCardFlows(list).get(list[0].key).phase;
    return {done: rally.done, closed: rally.closed, state: rally.state, rallyWarnings: rally.warnings,
      verdict: flow.verdict, label: flow.label, flowWarnings: flow.warnings, phase,
      counts: [flow.reviewCount, flow.fixCount]};
  };
  const seen = once(cards);
  assert.deepEqual(once([...cards].reverse()), seen, '카드 순서가 바뀌어도 같은 판정');
  return seen;
}
const FINISHED = {done: true, closed: true, state: 'done', rallyWarnings: [], verdict: 'pass', label: '최종 검수 통과',
  flowWarnings: [], phase: '구현·검수 완료 기록'};

for (const state of ['superseded', 'cancelled']) {
  test(`재현: 옛 검수를 ${state}로 닫고 새 검수가 pass면 완료로 센다(옛 changes가 새 pass를 가리지 않는다)`, () => {
    for (const old of [null, 'changes', 'pass']) {
      const {counts, ...seen} = look([impl(), closed('old', 'review', state, old), card('next', 1, 'review', 'done', 'pass')]);
      assert.deepEqual(seen, FINISHED, `옛 검수 결과 ${old}`);
      // 검수 횟수는 등록된 결과 수(docs/review-flow.md)라 닫은 옛 카드의 판정도 계속 센다.
      assert.deepEqual(counts, [old ? 2 : 1, 0]);
    }
  });

  test(`재현: 옛 구현을 ${state}로 닫고 새 구현·검수가 끝나면 완료로 센다`, () => {
    for (const old of [null, 'implemented']) {
      const cards = [closed('old', 'implementation', state, old), impl('next-impl'), card('review', 1, 'review', 'done', 'pass')];
      const {counts, ...seen} = look(cards);
      assert.deepEqual(seen, FINISHED, `옛 구현 결과 ${old}`);
      assert.deepEqual(counts, [1, 0]);
    }
  });
}

test('재현: 새 검수가 진행 중이면 닫은 옛 검수의 pass로 통과가 뜨지 않고, 새 검수의 상태를 보인다', () => {
  for (const [state, label, phase] of [['running', '검수 중', '독립검수 · 작업중'], ['assigned', '검수 대기', null]]) {
    const seen = look([impl(), closed('old', 'review', 'superseded', 'pass'), card('next', 1, 'review', state)]);
    assert.deepEqual([seen.done, seen.verdict, seen.label, seen.rallyWarnings, seen.flowWarnings],
      [false, 'pending', label, [], []], state);
    if (phase) assert.equal(seen.phase, phase);
    assert.match(seen.phase, /^독립검수 · /);
  }
});

test('재현: 새 검수가 changes면 닫은 옛 검수의 pass가 아니라 수정 필요로 보인다', () => {
  const seen = look([impl(), closed('old', 'review', 'superseded', 'pass'), card('next', 1, 'review', 'done', 'changes')]);
  assert.deepEqual([seen.verdict, seen.label], ['changes', '수정 필요']);
});

test('재현: 이전 라운드에서 닫은 옛 카드도 중복으로 세지 않는다', () => {
  const cards = [
    closed('old-impl', 'implementation', 'cancelled'), impl(),
    closed('old', 'review', 'superseded', 'changes'), card('review', 1, 'review', 'done', 'changes', outcomeAt.old),
    closed('old-fix', 'fix', 'superseded', 'implemented', 2), card('fix', 2, 'fix', 'done', 'implemented', outcomeAt.old),
    card('review2', 2, 'review', 'done', 'pass'),
  ];
  const {counts, ...seen} = look(cards);
  assert.deepEqual(seen, FINISHED);
  assert.deepEqual(counts, [3, 2], '횟수는 등록된 결과 수 그대로다');
});

test('재현: 닫은 옛 카드도 라운드 표·타임라인·카드 목록에는 그대로 남는다', () => {
  const cards = [impl(), closed('old', 'review', 'superseded', 'changes'), card('next', 1, 'review', 'done', 'pass')];
  const [rally] = buildRallies(cards), [flow] = buildReviewFlows(cards);
  assert.deepEqual(rally.cards.map(c => c.key), ['demo/impl', 'demo/old', 'demo/next']);
  assert.deepEqual(flow.cardKeys, ['demo/impl', 'demo/old', 'demo/next']);
  assert.deepEqual(flow.rounds[0].review.map(r => [r.key, r.state, r.recordedOutcome]),
    [['demo/old', 'superseded', 'changes'], ['demo/next', 'done', 'pass']]);
  const list = renderRallies(cards), table = renderRallyFlow(cards[0], buildCardFlows(cards).get('demo/impl'));
  for (const html of [list, table]) for (const id of ['old', 'next']) assert.ok(html.includes(encodeURIComponent(`demo/${id}`)));
  assert.match(list, /관련 카드 3장/);
  assert.match(list, /완료 1\/1묶음/);
});

// 검수 흐름(review-flow)은 검수자·작업 카드가 여럿인 라운드를 정상으로 읽는다(KDN-TODO-056). 묶음·카드 흐름의 중복 경고는 그대로다.
test('유지: 살아 있는 카드가 두 장이면 닫은 카드가 섞여도 묶음·카드 흐름의 중복 경고가 난다', () => {
  for (const extra of [[], [closed('old', 'review')]]) {
    const seen = look([impl(), ...extra, card('a', 1, 'review', 'done', 'pass'), card('b', 1, 'review', 'done', 'pass')]);
    assert.deepEqual([seen.done, seen.state, seen.verdict, seen.phase], [false, 'check', 'pass', '흐름 확인 필요']);
    assert.deepEqual([seen.rallyWarnings, seen.flowWarnings], [['동일 라운드 카드 중복 확인'], []]);
  }
  const works = look([impl('a'), impl('b'), card('review', 1, 'review', 'done', 'pass')]);
  assert.deepEqual([works.done, works.verdict], [false, 'pass']);
});

test('유지: 살아 있는 카드가 없는 단계는 예전 그대로다(묶음 종료·취소된 검수는 통과가 아님)', () => {
  const retired = look([closed('w', 'implementation'), closed('r', 'review', 'cancelled', 'pass')]);
  assert.deepEqual([retired.done, retired.closed, retired.state, retired.phase], [false, true, 'closed', '묶음 종료']);
  assert.notEqual(retired.verdict, 'pass');
  const noReview = look([impl(), closed('r', 'review', 'superseded', 'pass')]);
  assert.deepEqual([noReview.done, noReview.closed, noReview.label], [false, false, '검수 대기']);
  // 닫은 검수만 두 장이면 묶음 경고는 남고, 검수 흐름은 아직 검수가 없는 것으로 본다.
  const closedOnly = look([impl(), closed('a', 'review'), closed('b', 'review')]);
  assert.deepEqual([closedOnly.rallyWarnings, closedOnly.flowWarnings, closedOnly.label],
    [['동일 라운드 카드 중복 확인'], [], '검수 대기']);
});

// 세 집계의 경고만 본다: 묶음(rallies), 검수 흐름(review-flow), 대시보드 카드 흐름(dashboard-flow).
const warningsOf = cards => {
  const once = list => [buildRallies(list)[0].warnings, buildReviewFlows(list)[0].warnings,
    buildCardFlows(list).get(list[0].key).warnings];
  const seen = once(cards);
  assert.deepEqual(once([...cards].reverse()), seen, '카드 순서가 바뀌어도 같은 경고');
  return seen;
};
const kept = (id, step, outcome = null, round = 1) => card(id, round, step, 'archived', outcome);
const passed = (id = 'review', round = 1) => card(id, round, 'review', 'done', 'pass');
const RALLY_DUPLICATE = '동일 라운드 카드 중복 확인';

for (const state of ['superseded', 'cancelled']) {
  test(`재현: ${state}로 닫은 옛 카드와 보류(archived) 카드만 남은 단계는 중복으로 경고하지 않는다`, () => {
    const cases = {
      검수: [impl(), closed('old', 'review', state, 'changes'), kept('kept', 'review')],
      구현: [closed('old', 'implementation', state, 'implemented'), kept('kept', 'implementation'), passed()],
      수정: [impl(), card('review', 1, 'review', 'done', 'changes'), closed('old', 'fix', state, null, 2),
        kept('kept', 'fix', null, 2), passed('review2', 2)],
      '이전 라운드': [impl(), closed('old', 'review', state), kept('kept', 'review'),
        card('fix', 2, 'fix', 'done', 'implemented'), passed('review2', 2)],
    };
    const failed = Object.entries(cases).map(([name, cards]) => [name, warningsOf(cards)])
      .filter(([, seen]) => seen.flat().length);
    assert.deepEqual(failed, [], '경고가 남은 경우');
  });
}

test('유지: 보류 2장, 보류와 살아 있는 카드, 닫은 카드만 2장은 묶음·카드 흐름에 계속 중복 경고가 난다', () => {
  const stages = {
    '보류 2장': [kept('a', 'review'), kept('b', 'review')],
    '보류 2장과 닫은 카드': [kept('a', 'review'), kept('b', 'review'), closed('old', 'review')],
    '보류와 완료': [kept('a', 'review'), passed()],
    '보류와 작업중': [kept('a', 'review'), card('b', 1, 'review', 'running')],
    '보류와 완료와 닫은 카드': [kept('a', 'review'), passed(), closed('old', 'review', 'cancelled')],
    '닫은 카드만 2장': [closed('a', 'review'), closed('b', 'review', 'cancelled')],
  };
  for (const [name, cards] of Object.entries(stages))
    assert.deepEqual(warningsOf([impl(), ...cards]), [[RALLY_DUPLICATE], [], [RALLY_DUPLICATE]], name);
});

test('유지: 전부 닫거나 보류한 묶음은 종료로 보고, 완료로 세지 않는다', () => {
  for (const cards of [
    [closed('w', 'implementation'), closed('r', 'review', 'cancelled')],
    [kept('w', 'implementation'), closed('r', 'review')],
    [kept('w', 'implementation'), kept('r', 'review'), closed('s', 'research', 'superseded', null, 0)],
  ]) {
    const seen = look(cards);
    assert.deepEqual([seen.done, seen.closed, seen.state, seen.phase], [false, true, 'closed', '묶음 종료']);
  }
});

test('재현: 닫은 옛 카드가 섞여도 보류 카드만 있을 때와 같은 판정이고, 완료로 세지는 않는다', () => {
  for (const outcome of [null, 'pass', 'changes']) {
    const {counts: _, ...alone} = look([impl(), kept('kept', 'review', outcome)]);
    const {counts: __, ...mixed} = look([impl(), closed('old', 'review', 'superseded', 'pass'), kept('kept', 'review', outcome)]);
    assert.deepEqual(mixed, alone, `보류 검수 결과 ${outcome}`);
    assert.equal(mixed.done, false);
  }
});

test('유지: 보류 카드와 함께 닫은 옛 카드도 표·목록·횟수 기록에는 그대로 남는다', () => {
  const cards = [impl(), closed('old', 'review', 'superseded', 'changes'), kept('kept', 'review')];
  const [rally] = buildRallies(cards), [flow] = buildReviewFlows(cards);
  assert.deepEqual(rally.cards.map(c => c.key), ['demo/impl', 'demo/old', 'demo/kept']);
  assert.deepEqual(flow.rounds[0].review.map(r => [r.key, r.state, r.recordedOutcome]),
    [['demo/old', 'superseded', 'changes'], ['demo/kept', 'archived', null]]);
  assert.equal(flow.reviewCount, 1);
  const table = renderRallyFlow(cards[0], buildCardFlows(cards).get('demo/impl'));
  for (const html of [renderRallies(cards), table])
    for (const id of ['old', 'kept']) assert.ok(html.includes(encodeURIComponent(`demo/${id}`)), id);
});

for (const state of ['superseded', 'cancelled']) {
  test(`재현: ${state}로 닫은 관련 조사는 구현·검수가 끝난 묶음의 완료를 막지 않는다`, () => {
    const cards = [impl(), passed(), closed('study', 'research', state, null, 0)];
    const {counts, ...seen} = look(cards);
    assert.deepEqual(seen, FINISHED);
    assert.deepEqual(counts, [1, 0]);
    // 닫은 조사도 카드 목록·이력·흐름 표에는 남는다.
    assert.deepEqual(buildRallies(cards)[0].cards.map(c => c.key), ['demo/impl', 'demo/review', 'demo/study']);
    const list = renderRallies(cards), table = renderRallyFlow(cards[0], buildCardFlows(cards).get('demo/impl'));
    for (const html of [list, table]) assert.ok(html.includes(encodeURIComponent('demo/study')));
    assert.match(list, /관련 카드 3장/);
    assert.match(list, /완료 1\/1묶음/);
    assert.match(table, /관련 조사 · 라운드 횟수에서 제외/);
  });
}

test('유지: 남아 있는 조사(보류 포함)가 있으면 닫은 조사가 섞여도 관련 조사 남음이다', () => {
  for (const state of ['running', 'assigned', 'hold', 'failed', 'archived']) {
    const seen = look([impl(), passed(), closed('old-study', 'research', 'cancelled', null, 0),
      card('study', 0, 'research', state)]);
    assert.deepEqual([seen.done, seen.closed, seen.phase], [false, false, '구현·검수 끝 · 관련 조사 남음'], state);
  }
  assert.equal(look([impl(), passed(), card('study', 0, 'research')]).done, true, '끝난 조사');
  // 조사만 닫혔다고 구현·검수가 끝난 것으로 보지 않는다.
  assert.equal(look([impl(), closed('study', 'research', 'superseded', null, 0)]).done, false);
});

test('재현: 실제 카드 명령(create --supersedes)으로 검수를 다시 발령한 묶음이 대시보드 응답에서 완료로 보인다', () => {
  const f = dashboardFixture({count: 2});
  try {
    const run = (args, flags) => cardCommand(args, flags, {home: f.home, by: '사람'});
    const rev = key => f.cards.get(key).revision;
    const link = (key, step, extra) => run(['update', key], {revision: rev(key),
      'rally-round': '1', 'rally-step': step, note: '연결', ...extra});
    const report = (key, outcome) => {
      fs.writeFileSync(f.cards.get(key).resultPath, `# 결과\n${outcome}`);
      run(['report', key], {revision: rev(key), outcome});
    };
    link('demo/card-1', 'implementation', {'rally-id': 'photos', 'rally-title': '사진', board: 'board'});
    report('demo/card-1', 'implemented');
    link('demo/card-2', 'review', {'rally-from': 'demo/card-1'});
    report('demo/card-2', 'changes');
    const body = path.join(f.home, 'card-2b.md');
    fs.writeFileSync(body, '# 다시 발령한 검수\n');
    const made = run(['create', 'demo/card-2b'], {'repo-path': f.home, 'body-file': body, supersedes: 'demo/card-2'});
    assert.equal(made.superseded.status, 'superseded');
    link('demo/card-2b', 'review', {'rally-from': 'demo/card-1'});
    report('demo/card-2b', 'pass');
    for (const key of ['demo/card-1', 'demo/card-2b']) run(['update', key], {revision: rev(key), status: 'done', note: '완료'});
    const get = route => dashboardData(f.snapshot(), new URL(`http://localhost/api/dashboard/${route}`));
    const {reviewFlow} = get('detail?card=demo/card-1');
    assert.equal(reviewFlow.summary, '검수 2회 · 수정 0회 · 최종 검수 통과');
    assert.deepEqual(reviewFlow.rounds[0].review.map(r => r.key).sort(), ['demo/card-2', 'demo/card-2b']);
    assert.equal(get('status').flow.unconfirmedCount, 0);
    const row = get('workspace?collection=executions&state=all').rows.find(r => r.key === 'demo/card-2b');
    assert.match(row.reviewLabel, /최종 검수 통과/);
    assert.match(JSON.stringify(row), /구현·검수 완료 기록/);
  } finally {
    f.server?.close?.();
  }
});

// 머지 판정은 이 집계를 쓰지 않는다. 고치기 전 코드에서도 같은 값으로 통과해야 하는 불변 시험이다.
const HEAD = 'a'.repeat(40), GH = 'acme/app';
function mergeFixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-superseded-merge-'));
  const repoDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-superseded-repo-')));
  assert.equal(spawnSync('git', ['-C', repoDir, 'init', '--quiet'], {encoding: 'utf8'}).status, 0);
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  setRepoPolicy(home, {repo: GH, deployBranch: '없음', nightMerge: '허용', mergeGate: 'strict', by: 'test', record: () => {}});
  const works = new WorkStore(home), cards = new CardStore(home);
  works.create({key: 'repo/w', title: '업무', goal: '결과', scope: '범위', acceptance: '조건', owner: '감독', repoPath: repoDir});
  const add = (phase, role, outcome) => {
    const round = phase === 'research' ? '0' : '1';
    works.change('repo/w', 'execute', {title: role, body: `# 실행\n\n## 읽고 시작할 것\n- ${home}/AGENTS.md — 규칙\n`, phase, round: '1'},
      {revision: works.get('repo/w').revision, by: '감독', note: '등록'});
    const key = works.get('repo/w').executions.at(-1).key;
    cards.update(key, {status: 'assigned', scope: '범위', board: 'b', role, rallyId: 'w', rallyTitle: '업무', rallyRound: round, rallyStep: phase},
      {revision: cards.get(key).revision, by: '감독', note: '발령', manual: true});
    if (outcome) {
      fs.writeFileSync(cards.get(key).resultPath, `결과 ${role}`);
      const sha = phase === 'review' ? {sha: HEAD} : {};
      cardCommand(['report', key], {revision: cards.get(key).revision, outcome, ...sha}, {home, by: role});
    }
    return key;
  };
  const replace = (key, by) => cards.update(key, {status: 'superseded', replacedBy: by},
    {revision: cards.get(key).revision, by: '감독', note: '새 카드로 대체'});
  // superseded는 대체한 카드가 있어야 저장된다.
  const close = (key, status, by) => (status === 'superseded' ? replace(key, by) : cards.update(key, {status},
    {revision: cards.get(key).revision, by: '감독', note: '정리'}));
  // 결과를 등록한 뒤 보류로 저장된 옛 카드(2026-12-29 전). 지금은 저장소가 거절하므로 이력에 직접 적는다.
  const oldArchive = key => {
    const {history, body, path: file, resultPath, evidenceDir, ...last} = cards.get(key);
    appendStream(home, `cards/${key}/events.jsonl`, {...last, status: 'archived', revision: last.revision + 1,
      at: new Date().toISOString(), note: '옛 보류'});
  };
  const input = JSON.stringify({
    pr: {url: `https://github.com/${GH}/pull/7`, number: 7, state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN', headRefOid: HEAD, baseRefName: 'main', changedFiles: 1},
    files: [{filename: 'src/a.mjs', status: 'modified'}], requiredChecks: [{name: 'ci', state: 'SUCCESS', bucket: 'pass'}],
    repo: {mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: true},
  });
  const judge = () => {
    const check = mergeCheck('repo/w', {head: HEAD}, {home});
    const gate = mergeGate('repo/w', input, {home, by: '슈퍼', deps: {origin: () => GH}});
    return {check: check.result, by: check.review?.key ?? null, gate: gate.verdict, gateReview: gate.reviewResult};
  };
  return {add, replace, close, oldArchive, judge};
}

for (const [oldOutcome, newOutcome, check, gate] of [
  ['changes', 'pass', '같음', 'pass'],
  ['pass', 'pass', '같음', 'pass'],
  ['changes', 'changes', '검수 pass 없음', 'reject'],
  ['pass', 'changes', '검수 pass 없음', 'reject'],
  ['pass', null, '검수 pass 없음', 'reject'],
]) {
  test(`불변: 옛 검수 ${oldOutcome}를 대체하고 새 검수가 ${newOutcome ?? '진행 중'}이면 merge-check·merge-gate 판정은 ${check}·${gate}`, () => {
    const f = mergeFixture();
    f.add('implementation', 'maker', 'implemented');
    const old = f.add('review', 'rv-old', oldOutcome), next = f.add('review', 'rv-new', newOutcome);
    f.replace(old, next);
    assert.deepEqual(f.judge(), {check, by: check === '같음' ? next : null, gate, gateReview: check});
  });
}

test('불변: 구현 카드를 대체해도 merge-check·merge-gate 판정은 검수 결과만 본다', () => {
  const f = mergeFixture();
  const old = f.add('implementation', 'maker-old', 'implemented'), next = f.add('implementation', 'maker-new', 'implemented');
  const review = f.add('review', 'rv', 'pass');
  f.replace(old, next);
  assert.deepEqual(f.judge(), {check: '같음', by: review, gate: 'pass', gateReview: '같음'});
});

// 보류(archived)와 닫은 카드가 섞인 묶음: 표시 집계는 바뀌지만 머지 판정은 고치기 전과 같은 값이어야 한다.
for (const state of ['superseded', 'cancelled']) {
  for (const [oldOutcome, keptOutcome, check, gate] of [
    ['changes', 'pass', '같음', 'pass'],
    ['pass', 'changes', '검수 pass 없음', 'reject'],
    ['pass', null, '검수 pass 없음', 'reject'],
  ]) {
    test(`불변: ${state} 검수(${oldOutcome})와 보류 검수(${keptOutcome ?? '결과 없음'})의 머지 판정은 ${check}·${gate}`, () => {
      const f = mergeFixture();
      f.add('implementation', 'maker', 'implemented');
      const old = f.add('review', 'rv-old', oldOutcome), held = f.add('review', 'rv-kept', keptOutcome);
      f.close(old, state, held);
      if (keptOutcome) f.oldArchive(held); else f.close(held, 'archived');
      assert.deepEqual(f.judge(), {check, by: check === '같음' ? held : null, gate, gateReview: check});
    });
  }

  test(`불변: 관련 조사를 ${state}로 닫아도 머지 판정은 검수 결과만 본다`, () => {
    for (const [outcome, check, gate] of [['pass', '같음', 'pass'], ['changes', '검수 pass 없음', 'reject']]) {
      const f = mergeFixture();
      f.add('implementation', 'maker', 'implemented');
      const study = f.add('research', 'study', null), review = f.add('review', 'rv', outcome);
      const before = f.judge();
      f.close(study, state, review);
      assert.deepEqual(f.judge(), before);
      assert.deepEqual(before, {check, by: check === '같음' ? review : null, gate, gateReview: check});
    }
  });
}
