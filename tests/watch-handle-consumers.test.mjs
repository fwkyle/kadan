// Why: 드물게 도는 감시 판정(완료 확정·한도 교대 안내·감시AI 실패 집계·재안내 등)은 단위 시험이 평범한 배열만 넣어
// 왔다. 감시기는 수집 손잡이를 넣으므로, 같은 원장에서 손잡이 입력과 배열 입력의 결과가 같은지 함께 본다.
// 조용히 틀리는 꼴(종류 색인 열쇠가 어긋나 빈 목록이 오는 것)을 잡는다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {filterConfirmedCompletions} from '../src/watch.mjs';
import {aiFailureRuns, aiTargetKey} from '../src/watch-ai-failures.mjs';
import {generationStart} from '../src/ocx-refresh.mjs';
import {activeReviewerModels} from '../src/reviewer-launch.mjs';
import {latestWatchReports, waitingWithoutAsking} from '../src/watch-report.mjs';
import {noticedKeys, planStaleNotices, STALE_NOTICE_KIND} from '../src/watch-stale-notice.mjs';
import {notSentNoticedKeys, NOT_SENT_NOTICE_KIND} from '../src/watch-not-sent-notice.mjs';
import {alertedStartReports} from '../src/watch-start-report.mjs';
import {limitFallbackLine} from '../src/watch-limit-fallback.mjs';
import {observationContext} from '../src/watch-supervisor-health.mjs';
import {seedAlertState} from '../src/watch-alert-body.mjs';
import {listOf} from './helpers/watch-entries.mjs';

const at = n => new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString();
const worker = 'fixture-worker', reviewer = 'fixture-검수자', lead = 'fixture-lead';
const sessionOf = role => 'kadan-' + role;
const RUNNERS = {claude: {spawn: 'claude --model {model} --effort {effort}'},
  codex: {spawn: 'codex --model {model} -c model_reasoning_effort="{effort}"', models: [{model: 'gpt-6-astra', efforts: ['high']}]}};
const settings = {version: 1, revision: 1, activePreset: 'main', runners: RUNNERS, presets: {main: {
  roles: {worker: {runner: 'claude', model: 'claude-sonnet-5-5', effort: 'high'},
    reviewer: {runner: 'claude', model: 'claude-opus-5-5', effort: 'high'}},
  fallback: {worker: [{runner: 'codex', model: 'gpt-6-astra', effort: 'high'}]}}}};
const cards = [
  {key: 'fixture/task', id: 'task', role: worker, status: 'assigned', activity: 'running', at: at(0)},
  {key: 'fixture/old', id: 'old', role: worker, status: 'assigned', activity: 'running', at: at(0)},
];
const works = [{key: 'fixture/work', owner: lead, status: 'open', executions: [{key: 'fixture/task'}], at: at(0)}];
const history = [
  {kind: 'start', role: worker, session: sessionOf(worker), panePid: 1, roleProfile: 'worker',
    cmd: 'claude --model claude-sonnet-5-5 --effort high'},
  {kind: 'start', role: reviewer, session: sessionOf(reviewer), panePid: 2, roleProfile: 'reviewer',
    cmd: 'claude --model claude-opus-5-5 --effort high', reviewFor: {role: worker}},
  {kind: 'send', role: worker, by: lead, taskId: 'old', executionKey: 'fixture/old'},
  {kind: 'done', role: worker, taskId: 'old', executionKey: 'fixture/old', result: 'ok'},
  {kind: 'send', role: worker, by: lead, taskId: 'task', executionKey: 'fixture/task'},
  {kind: 'send', role: lead, by: worker, mailId: 'question', transport: 'mailbox', mailRule: 1, expectReply: true,
    taskId: 'task', executionKey: 'fixture/task'},
  {kind: 'watch-ai-request', role: worker, session: sessionOf(worker), requestId: 'r1', source: 'progress',
    taskId: 'task', evidenceDigest: 'd1'},
  {kind: 'watch-ai-call', role: worker, session: sessionOf(worker), requestId: 'r1', source: 'progress',
    taskId: 'task', reason: 'timeout'},
  {kind: 'watch-ai-call', role: worker, session: sessionOf(worker), requestId: 'r2', source: 'progress',
    taskId: 'task', reason: 'timeout'},
  {kind: 'watch-ai-report', role: worker, session: sessionOf(worker), requestId: 'r1', key: 'k1', accepted: true},
  {kind: 'watch-ai-report', role: worker, session: sessionOf(worker), requestId: 'r3', key: 'k2', accepted: true},
  {kind: 'watch-ai-retired', key: 'k2'},
  {kind: 'watch-ai-delivery', requestId: 'r1', delivery: 'sent'},
  {kind: 'alert', id: 'start-report:fixture/task', alertKind: '착수보고', resolved: false},
  {kind: 'alert', id: 'stale:1', alertKind: STALE_NOTICE_KIND, executionKeys: ['fixture/old', 'fixture/gone']},
  {kind: 'alert', id: 'stale:2', alertKind: STALE_NOTICE_KIND, executionKeys: ['fixture/gone'], held: true},
  {kind: 'alert', id: 'stale:3', alertKind: STALE_NOTICE_KIND, executionKeys: ['fixture/missed'], attempt: true},
  {kind: 'alert', id: 'stale:4', alertKind: STALE_NOTICE_KIND, executionKeys: ['fixture/missed'], notSent: true},
  {kind: 'alert', id: 'death:held', alertKind: '죽음', recipient: lead, held: true, heldCode: 'KADAN_QUESTION_DIALOG'},
  {kind: 'alert', id: 'not-sent:1', alertKind: NOT_SENT_NOTICE_KIND, executionKeys: ['fixture/task']},
  {kind: 'account-copy', session: sessionOf(worker), action: 'copied'},
  {kind: 'ocx-refresh', outcome: 'ok'},
  {kind: 'handover', phase: 'transferred', from: lead, to: 'fixture-next-lead', taskIds: [], handoverId: 'h1'},
  {kind: 'done', role: worker, taskId: 'task', executionKey: 'fixture/task', result: 'ok'},
  {kind: 'stop', role: reviewer, session: sessionOf(reviewer)},
  {kind: 'start', role: reviewer, session: sessionOf(reviewer), panePid: 3, roleProfile: 'reviewer',
    cmd: 'claude --model claude-opus-5-5 --effort high', reviewFor: {role: worker}},
];
// 함수가 든 결과도 비교할 수 있게 평범한 값으로 편다.
const plainOf = value => JSON.parse(JSON.stringify(value, (key, item) =>
  item instanceof Map ? [...item] : item instanceof Set ? [...item] : item));

function judgments(raw, entries, now) {
  const candidate = {kind: '완료후보', id: 'done:task', role: worker, session: sessionOf(worker), taskId: 'task',
    result: 'ok'};
  const failures = aiFailureRuns(raw, now);
  const limit = {kind: '한도', role: worker, session: sessionOf(worker),
    line: "■ You've hit your usage limit. Try again at 3:00 PM."};
  const seen = {alive: true, pid: 1, expectedPid: 1};
  return {
    confirmed: filterConfirmedCompletions([candidate, {kind: '정체', id: 'other'}], entries, cards),
    confirmedOld: filterConfirmedCompletions([{...candidate, taskId: 'old'}], entries, cards),
    failures: [failures.all.count, [...failures.all.targets], failures.all.since,
      failures.target(aiTargetKey({source: 'progress', role: worker, taskId: 'task'}))],
    generation: [generationStart(raw, worker), generationStart(raw, reviewer), generationStart(raw, 'fixture-none')],
    reviewers: [...activeReviewerModels({entries: raw, selfRole: 'fixture-검수자-2', board: 'fixture', workerRole: worker,
      identityOf: start => ({harness: 'claude', model: 'claude-opus-5-5', pid: start.panePid})})],
    reports: latestWatchReports(entries),
    waiting: [waitingWithoutAsking(entries, {role: worker, taskId: 'task'}, cards),
      waitingWithoutAsking(entries, {role: worker, taskId: 'old'}, cards)],
    stale: [...noticedKeys(entries)].sort(), notSent: [...notSentNoticedKeys(entries)].sort(),
    notices: planStaleNotices({cards, entries, works, now, liveSessions: new Set([sessionOf(worker)])}),
    startReports: alertedStartReports(raw),
    fallback: limitFallbackLine({alert: limit, entries: raw, settings, ocx: null}),
    observation: observationContext(worker, seen, raw, cards, [{role: worker, taskId: 'task'}]),
    seed: seedAlertState(raw),
  };
}

test('드문 감시 판정은 모든 prefix에서 손잡이 입력과 배열 입력의 결과가 같다(재시작 포함)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-handle-consumers-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  const make = () => createWatchMailReader(home, null, {readCards: () => cards, readWorks: () => works,
    readRoles: () => [worker]});
  let reader = make(), last = null;
  for (const [index, event] of history.entries()) {
    appendLedger({...event, t: at(index + 1)}, home);
    if (index === 12) reader = make();
    const raw = reader.readEntries(), entries = reader.project(raw, cards), now = Date.parse(at(index + 2));
    assert.equal(Array.isArray(raw), false);
    const handle = plainOf(judgments(raw, entries, now));
    assert.deepEqual(handle, plainOf(judgments(listOf(raw), listOf(entries), now)), `prefix ${index + 1}`);
    last = handle;
  }
  // 비교가 빈 결과끼리의 일치가 아님을 확인한다.
  assert.deepEqual(last.confirmed.map(alert => alert.id), ['other'], '완료 기록이 있는 후보는 빠진다');
  assert.equal(last.failures[0], 2);
  assert.equal(last.generation[0].panePid, 1);assert.equal(last.generation[1].panePid, 3);
  assert.equal(last.reviewers.length, 1);
  assert.deepEqual(last.reports.map(report => report.key), ['k1']);
  assert.deepEqual(last.stale, ['fixture/old']);assert.deepEqual(last.notSent, ['fixture/task']);
  const heldRow = make().readEntries().lastOf('alert', 'death:held');
  assert.deepEqual([heldRow.recipient, heldRow.heldCode], [lead, 'KADAN_QUESTION_DIALOG'], '재시작한 감시기가 보류 사유를 되읽는다');
  assert.match(last.fallback, /--fallback 1/u);
  assert.ok(last.observation.recentTaskEvents.length >= 1);
});
