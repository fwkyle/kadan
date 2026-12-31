// Why: 결정 기록 한 줄이 깨지면 잠재우기와 쉬는 역할 정리가 통째로 멈추고, 업무 목록은 못 읽은 결정이 있어도 "미지정"으로 보였다(KDN-TODO-726).
// 깨진 줄이 어느 역할·업무의 것인지 읽히면 그것만, 읽히지 않으면 전체를 "모름"으로 닫는지 본다. 줄을 건너뛰는 규칙은 decision-partial-read.test.mjs에 있다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sleepRoles, sleepDeps} from '../src/commands/sleep.mjs';
import {loadWallSnapshot} from '../src/commands/tree-wall.mjs';
import {DecisionStore} from '../src/decisions.mjs';
import {defaultDeps, formatReport, runIdleRoles} from '../src/idle-roles.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {operationsFlowDetail, operationsFlowIndex, operationsFlowSummaries} from '../src/operations-flow.mjs';
import {startDigest} from '../src/secretary-resume.mjs';
import {appendStream, createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {dashboardFixture} from './helpers/dashboard-fixture.mjs';
import {settingsWith} from './helpers/runner-table.mjs';

delete process.env.KADAN_ROLE;
const HOUR = 60 * 60 * 1000, SECRET = '비밀본문-XYZ', ID = '0197aaaa-1111-4222-8333-444455556666';
const CODEX = 'codex -p lite --model gpt-6-sol -c model_reasoning_effort="low"';
const good = {id: 'ok-1', revision: 1, card: null, chat: true, work: '', to: '@user', requestedBy: '슈퍼', requestedProfile: 'super',
  question: '첫째?', options: ['예', '아니오'], recommendation: '예', reason: '이유', status: 'open', at: '2026-12-31T00:00:00.000Z'};
// 역할이 읽히는 깨진 줄: 모르는 요청자 꼴이지만 이름은 있다.
const brokenBy = role => ({...good, id: `bad-${role}`, requestedBy: role, requestedProfile: 'boss', question: SECRET});
// 역할이 읽히지 않는 깨진 줄들.
const NAMELESS = {'요청자 칸이 글자가 아님': {...good, id: 'bad-x', requestedBy: 7, question: SECRET},
  '요청자 이름이 깨짐': {...good, id: 'bad-y', requestedBy: '작업\uFFFD =', requestedProfile: 'boss', question: SECRET},
  '객체가 아닌 줄': SECRET};

function world() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-skip-scope-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  const live = new Map(), stopped = [];
  for (const [i, [role, profile]] of [['슈퍼', 'super'], ['감독', 'conductor'], ['작업A', 'worker'], ['검수B', 'reviewer']].entries()) {
    live.set(`kadan-${role}`, String(100 + i));
    appendLedger({kind: 'start', floor: 'tmux', role, session: `kadan-${role}`, cmd: CODEX, cwd: home, panePid: String(100 + i),
      roleProfile: profile, by: '감독'}, home);
  }
  const floor = {name: 'tmux', alive: s => live.has(s), pid: s => live.get(s), read: () => '\n출력\n❯ \n', assertHumanIdle() {},
    list: () => [...live].map(([session, pid]) => ({session, pid, alive: true, created: 1})),
    stop: s => { stopped.push(s); live.delete(s); }};
  const append = row => appendStream(home, 'decisions/events.jsonl', row);
  append(good);
  const idle = () => {
    const mails = [], deps = {...defaultDeps(home, floor), hours: () => 12, settings: () => null,
      hierarchy: () => ({'슈퍼': '@user', '감독': '슈퍼', '작업A': '감독', '검수B': '감독'}),
      lookup: () => ({conversation: ID}), sendMail: (to, message) => { mails.push(message); return {ok: true}; }};
    runIdleRoles({home, floor, deps, now: Date.now() - 13 * HOUR});
    const report = runIdleRoles({home, floor, deps, now: Date.now()});
    return {report, mails, candidates: report.candidates.map(c => c.role).sort(),
      why: role => report.skipped.find(item => item.role === role)?.reason};
  };
  const sleep = (roles, force = false) => {
    const out = [];
    const deps = {...sleepDeps(home, floor), settings: () => settingsWith(), modelChoices: () => new Map([['gpt-6-sol', ['low']]]),
      stored: () => true, hierarchy: () => null, confirmIdle() {}, repoRoot: () => undefined, selfStop: {isSelf: () => false},
      lookup: ({session}) => ({conversation: ID,
        conversationStart: startDigest(readLedger(home).findLast(e => e.kind === 'start' && e.session === session))})};
    const {results, exitCode} = sleepRoles({home, roles, floor, force, env: {}, deps, out: l => out.push(l), err: l => out.push(l)});
    return {exitCode, out: out.join('\n'), of: role => results.find(item => item.role === role)};
  };
  return {home, append, idle, sleep, stopped};
}

test('726 idle-roles: 깨진 줄의 역할이 읽히면 그 역할만 건너뛰고 다른 역할은 그대로 알린다', () => {
  const w = world();
  w.append(brokenBy('작업A'));
  const run = w.idle();
  assert.deepEqual(run.candidates, ['검수B']);
  assert.match(run.why('작업A'), /결정 기록 2번째 줄을 읽지 못함/);
  assert.equal(run.mails.length, 1);
  assert.doesNotMatch(run.mails[0] + formatReport(run.report).join('\n'), new RegExp(SECRET));
});

test('726 idle-roles: 요청자 칸이 깨졌어도 같은 결정의 앞줄에 역할이 있으면 그 역할만 건너뛴다', () => {
  const w = world(), first = {...good, id: 'd2', requestedBy: '작업A'};
  w.append(first);
  w.append({...first, revision: 2, status: 'cancelled', requestedBy: undefined, requestedProfile: undefined});
  const run = w.idle();
  assert.deepEqual(run.candidates, ['검수B']);
  assert.match(run.why('작업A'), /결정 기록 3번째 줄을 읽지 못함/);
});

for (const [name, row] of Object.entries(NAMELESS)) {
  test(`726 역할이 읽히지 않는 깨진 줄(${name}): 쉬는 역할 정리는 멈추고, 잠재우기는 거절하며 몇 번째 줄인지 알린다`, () => {
    const w = world();
    w.append(row);
    const run = w.idle();
    assert.deepEqual([run.candidates, run.mails.length], [[], 0]);
    for (const role of ['작업A', '검수B']) assert.match(run.why(role), /^확인 불가: 결정 기록 2번째 줄을 읽지 못함.*어느 역할의 결정인지 모름/);
    const slept = w.sleep(['작업A', '검수B']);
    assert.equal(slept.exitCode, 2);
    for (const role of ['작업A', '검수B']) {
      const item = slept.of(role);
      assert.deepEqual([item.result, item.code, item.details.lines], ['refused', 'decision-unreadable', [2]]);
      assert.match(item.message, /결정 기록 2번째 줄을 읽지 못함.*어느 역할의 결정인지 모름/);
    }
    assert.deepEqual(w.stopped, []);
    assert.doesNotMatch(slept.out, new RegExp(SECRET));
  });
}

test('726 kadan sleep: 깨진 줄의 역할만 거절하고 다른 역할은 재운다', () => {
  const w = world();
  w.append(brokenBy('작업A'));
  const run = w.sleep(['작업A', '검수B']);
  assert.equal(run.exitCode, 2);
  const item = run.of('작업A');
  assert.deepEqual([item.result, item.code, item.forceable, item.details.lines], ['refused', 'decision-unreadable', true, [2]]);
  assert.match(item.message, /결정 기록 2번째 줄을 읽지 못함/);
  assert.equal(run.of('검수B').result, 'slept');
  assert.deepEqual(w.stopped, ['kadan-검수B']);
  assert.equal(w.sleep(['작업A'], true).of('작업A').result, 'slept', '--force면 확인 못 한 채 재운다');
});

test('726 업무 목록: 못 읽은 결정이 걸린 업무는 미지정 대신 모름이고, 상관없는 업무는 그대로다', () => {
  const f = dashboardFixture({count: 3}), works = new WorkStore(f.home);
  const make = id => works.create({key: `demo/${id}`, title: id, goal: '목표', scope: '격리', acceptance: '확인', owner: '감독',
    repoPath: f.home}).key;
  const hit = make('hit'), other = make('other');
  const look = key => {
    const followup = [operationsFlowIndex(f.home).works.find(w => w.key === key).followup,
      operationsFlowSummaries(f.home, [works.get(key)]).get(key).followup, operationsFlowDetail(f.home, key).followup];
    return followup.map(item => item.state);
  };
  const row = f.decisions.list()[0];
  assert.deepEqual(look(hit), Array(3).fill('unspecified'));
  appendStream(f.home, 'decisions/events.jsonl', {...row, id: 'bad-link', card: null, chat: true, work: hit, requestedProfile: 'boss',
    question: SECRET});
  assert.deepEqual(look(hit), Array(3).fill('unknown'));
  assert.deepEqual(look(other), Array(3).fill('unspecified'));
  const shown = operationsFlowIndex(f.home).works.find(w => w.key === hit).followup;
  assert.equal(shown.label, '후속 근거 확인 필요');
  assert.match(shown.next, /결정 기록 1줄을 읽지 못해/);
  assert.doesNotMatch(JSON.stringify(shown), new RegExp(SECRET));
  // 다음 행동을 적어 둔 업무는 그 글이 그대로 보인다.
  works.change(hit, 'update', {nextAction: '검수 맡기기'}, {revision: works.get(hit).revision, by: '감독', note: '다음'});
  assert.deepEqual(look(hit), Array(3).fill('assigned'));
  // 어느 업무의 것인지 읽히지 않는 줄이면 미지정 업무 모두를 모름으로 둔다.
  appendStream(f.home, 'decisions/events.jsonl', SECRET);
  assert.deepEqual(look(other), Array(3).fill('unknown'));
});

test('726 전체 수집(tree-wall)이 결정 목록을 넘겨준 길에서도 같은 판정이다', t => {
  const f = dashboardFixture({count: 3}), before = process.env.KADAN_HOME;
  process.env.KADAN_HOME = f.home;
  t.after(() => { process.env.KADAN_HOME = before; });
  const works = new WorkStore(f.home), key = 'demo/hit';
  works.create({key, title: '업무', goal: '목표', scope: '격리', acceptance: '확인', owner: '감독', repoPath: f.home});
  const row = new DecisionStore(f.home).list()[0];
  appendStream(f.home, 'decisions/events.jsonl', {...row, id: 'bad-link', card: null, chat: true, work: key, requestedProfile: 'boss'});
  const snapshot = loadWallSnapshot();
  const summary = operationsFlowSummaries(f.home, [works.get(key)], {inputs: snapshot.operationsInputs}).get(key);
  assert.equal(summary.followup.state, 'unknown');
});
