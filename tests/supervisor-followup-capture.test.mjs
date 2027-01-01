import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {WorkStore} from '../src/work-store.mjs';
import {CardStore} from '../src/card-store.mjs';
import {createDatabase, writeStorageMarker, appendStream} from '../src/storage.mjs';
import {StatementSync} from 'node:sqlite';
import {readSnapshotData} from '../src/wall.mjs';
import {createWallSnapshotLoader} from '../src/commands/tree-wall.mjs';
import {operationsFlowDetail, operationsFlowIndex, operationsFlowSummaries} from '../src/operations-flow.mjs';
import {createDashboardStoreReader} from '../src/dashboard-store-reader.mjs';
import {workCommand} from '../src/work-command.mjs';

// 자동 왕복 종결 뒤 담당 감독의 첫 갱신 시각은 종결 시각·현재 담당에 따라 달라 사실로 들 수 없다.
// 이력을 든 업무(상세·work show·work list)에서만 재고, 사실만 든 대시보드 요약은 재지 않는다(KDN-TODO-1183). 나머지 값은 같다.
test('종결 뒤 첫 갱신 시간은 이력을 든 업무에서만 재고, 사실만 든 업무의 나머지 값은 같다', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-supervisor-followup-'));
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  const works = new WorkStore(home), cards = new CardStore(home), key = 'test/work';
  works.create({key, title: '후속', goal: '목표', scope: '범위', acceptance: '조건', owner: '감독', repoPath: home});
  works.change(key, 'execute', {title: 'review', body: '본문', phase: 'review', round: 1},
    {revision: works.get(key).revision, by: '감독', note: '실행'});
  const link = works.get(key).executions.at(-1);
  cards.update(link.key, {status: 'assigned', role: 'review', scope: '시험', board: 'test', rallyId: 'work', rallyTitle: '시험', rallyRound: '1', rallyStep: 'review'}, {revision: cards.get(link.key).revision, by: '감독', note: '배정'});
  const terminal = new Date(Date.now() - 60_000).toISOString();
  appendStream(home, `automatic-review/${key}/events.jsonl`,
    {key, revision: 1, links: works.get(key).executions, current: {key: link.key}, status: 'exception', at: terminal, notification: {status: 'sent'}});
  // 종결 전 갱신(후보 아님), 다른 사람의 갱신(후보 아님), 종결 뒤 담당 감독의 갱신(정답)
  const change = (by, note) => works.change(key, 'update', {progress: note}, {revision: works.get(key).revision, by, note});
  change('감독', '종결 전');
  const before = works.get(key).history.length;
  change('다른사람', '종결 뒤 남의 갱신');
  change('감독', '종결 뒤 감독 갱신');
  assert.ok(works.get(key).history.length > before);

  const withHistory = operationsFlowSummaries(home, [works.get(key)]).get(key).timing;
  const lean = createDashboardStoreReader(home, 'works', {facts: true}).read();
  assert.equal(lean[0].history, undefined);
  const leanTiming = operationsFlowSummaries(home, lean).get(key).timing;
  // elapsedMs는 호출 시각에 따라 달라 비교에서 뺀다.
  assert.deepEqual({...leanTiming, elapsedMs: 0}, {...withHistory, elapsedMs: 0, supervisorFollowupMs: null});
  // 이 시험이 의미가 있으려면 값이 실제로 계산돼야 한다(종결 시각 → 감독의 종결 뒤 첫 갱신)
  assert.ok(withHistory.supervisorFollowupMs > 0 && withHistory.supervisorFollowupMs < 120_000, String(withHistory.supervisorFollowupMs));
});

// 2라운드 관문은 감독이 답할 때까지 열린 채 머문다. 그동안 대시보드가 수집할 때마다 업무 이력을 통째로 읽으면 이력 길이만큼
// 비용이 붙으므로, 상태는 보이되 이력은 상세에서만 읽는다(KDN-TODO-534 검수 94f24efd-1). 자동 전달이 멈춘 다른 상태도 같다(KDN-TODO-1183).
for (const status of ['gate', 'pass', 'exception', 'boundary', 'limit'])
test(`자동 전달이 멈춘 업무(${status})는 요약을 수집할 때 업무 이력을 더 읽지 않고, 상세는 감독 처리 시간을 그대로 잰다`, t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-gate-summary-')), before = process.env.KADAN_HOME;
  process.env.KADAN_HOME = home;t.after(() => { process.env.KADAN_HOME = before; });
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  const works = new WorkStore(home), cards = new CardStore(home), key = 'test/work', stream = `works/${key}/events.jsonl`;
  works.create({key, title: '관문', goal: '목표', scope: '범위', acceptance: '조건', owner: '감독', repoPath: home});
  works.change(key, 'execute', {title: 'review', body: '본문', phase: 'review', round: 2},
    {revision: works.get(key).revision, by: '감독', note: '실행'});
  const link = works.get(key).executions.at(-1);
  cards.update(link.key, {status: 'assigned', role: 'review', scope: '시험', board: 'test', rallyId: 'work', rallyTitle: '시험',
    rallyRound: '2', rallyStep: 'review'}, {revision: cards.get(link.key).revision, by: '감독', note: '배정'});
  const automatic = (revision, status) => appendStream(home, `automatic-review/${key}/events.jsonl`, {key, revision, round: 2,
    links: works.get(key).executions, current: {key: link.key}, status, at: new Date(Date.now() - 60_000).toISOString(),
    notification: status === 'waiting' ? null : {status: 'sent'}});
  let reads = 0;
  const {iterate} = StatementSync.prototype;
  t.mock.method(StatementSync.prototype, 'iterate', function (...args) {
    if (args.length === 1 && args[0] === stream) reads++;
    return iterate.apply(this, args);
  });
  const counted = fn => { reads = 0;const value = fn();return [reads, value]; };
  const loader = createWallSnapshotLoader(null, {summaryBodies: true, listOnly: true});
  const wall = () => {
    const input = readSnapshotData(loader, home);
    assert.ok(input.ledger && input.operationsInputs, input.operationsInputsError);
    assert.equal(input.registeredWorks[0].history, undefined);
    return operationsFlowSummaries(home, input.registeredWorks, {inputs: input.operationsInputs}).get(key);
  };
  const collect = when => {
    const [count, summary] = counted(wall);
    assert.equal(count, 0, `대시보드 수집: ${when}`);
    return summary.followup.label;
  };
  automatic(1, 'waiting');
  collect('멈추기 전');
  const [indexBase] = counted(() => operationsFlowIndex(home)); // 멈추지 않았을 때 목록이 원래 하던 읽기
  automatic(2, status);
  const label = collect('멈춘 직후');
  if (status === 'gate') assert.equal(label, '2라운드 관문 확인 대기');
  collect('변경 없이 다시');
  works.change(key, 'update', {progress: '확인'}, {revision: works.get(key).revision, by: '감독', note: '갱신'});
  assert.equal(collect('감독이 업무를 갱신한 직후'), label);
  const [indexReads, index] = counted(() => operationsFlowIndex(home));
  assert.equal(indexReads, indexBase, '업무 목록');
  assert.equal(index.works[0].followup.label, label);
  const {followup, timing} = operationsFlowDetail(home, key);
  assert.equal(followup.label, label);
  assert.ok(timing.supervisorFollowupMs > 0 && timing.supervisorFollowupMs < 120_000, String(timing.supervisorFollowupMs));
  assert.equal(operationsFlowSummaries(home, [works.get(key)]).get(key).timing.supervisorFollowupMs, timing.supervisorFollowupMs);
  const context = {home, by: '감독'}, ms = timing.supervisorFollowupMs;
  assert.equal(workCommand(['show', key], {}, context).timing.supervisorFollowupMs, ms, 'work show');
  assert.equal(workCommand(['list'], {}, context)[0].timing.supervisorFollowupMs, ms, 'work list');
});
