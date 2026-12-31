// Why: 오늘 패널의 "지금 발령의 완료·판정"(executionFacts)을 사례 표 하나로 고정한다(판정 루프 10라운드).
// 줄마다 격리 원장에 사건을 그 순서·그 시각으로 저장하고, 오늘 창구 값과 기존 계산 값(운영 흐름의 실행 요약
// reportState·quality, 카드 표시 상태)을 같은 자료에서 뽑아 견준다.
// 표의 값은 출처 우선순위로 정했다: (1) docs/today-panel-api.md 360-372행 (2) 구현 메모 §2 (3) 기존 계산.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {CardStore} from '../src/card-store.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {buildCardCenter} from '../src/card-center.mjs';
import {operationsFlowDetail} from '../src/operations-flow.mjs';
import {createDashboardTodayReader} from '../src/dashboard-today.mjs';
import {executionFacts} from '../src/today-stage.mjs';
import {changedSinceReport} from '../src/handover-state.mjs';
import {plantReassign} from './helpers/old-reassign.mjs';

const A = 'app-검수자', B = 'app-검수자-2', WORKER = 'app-작업자', SUP = 'app-감독';
const ms = clock => Date.parse(`2026-12-01T${clock.length === 5 ? `${clock}:00.000` : clock}Z`);
const iso = clock => new Date(ms(clock)).toISOString();

// 격리 홈 하나에 업무 하나를 만든다. 모든 저장은 가짜 시계가 가리키는 시각으로 찍힌다.
function rig(t) {
  t.mock.timers.enable({apis: ['Date'], now: ms('00:00')});
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-facts-')));
  const repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-facts-repo-')));
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  const works = new WorkStore(home), cards = new CardStore(home);
  const at = clock => t.mock.timers.setTime(ms(clock));
  const work = works.create({key: 'app/work-1', title: '업무', goal: '목표', scope: '범위', acceptance: '조건',
    owner: SUP, repoPath: repo}).key;
  const change = (key, patch) => cards.update(key, patch, {revision: cards.get(key).revision, by: SUP, note: '시험'});
  const api = {
    home, work,
    // 실행을 만들어 업무에 연결하고 역할에 배정한다(발령은 따로).
    execution(clock, id, phase, role) {
      at(clock);
      const card = cards.create({repo: 'app', id, repoPath: repo, title: id, body: '# 실행\n\n## 목표\n시험', by: '사람'});
      change(card.key, {status: 'assigned', scope: '범위', board: 'board', role, rallyId: `rally-${id}`,
        rallyTitle: '묶음', rallyRound: '1', rallyStep: phase});
      works.change(work, 'link', {execution: card.key, phase, round: 1},
        {revision: works.get(work).revision, by: SUP, note: '연결'});
      return card.key;
    },
    send: (clock, key, role) => appendLedger({kind: 'send', role, by: SUP, taskId: key, t: iso(clock)}, home),
    done: (clock, key, role, result = 'ok') =>
      appendLedger({kind: 'done', role, by: role, taskId: key, result, t: iso(clock)}, home),
    report(clock, key, role, outcome) {
      at(clock);
      const card = cards.get(key);
      fs.writeFileSync(card.resultPath, '결과');
      cards.report(key, {revision: card.revision, outcome, by: role});
    },
    // 담당을 적은 줄과 reassign으로 범위를 바꾸는 줄은
    // 저장소가 막기 전의 옛 카드다(담당 KDN-TODO-1145, 결과 뒤 재개·범위 KDN-TODO-1147).
    status(clock, key, status, role) {
      if (role) return api.reassign(clock, key, {status, role});
      at(clock);change(key, {status});
    },
    role: (clock, key, role) => api.reassign(clock, key, {role}),
    reassign(clock, key, patch) { at(clock);plantReassign(home, key, patch, {by: SUP}); },
    note(clock, key) { at(clock);change(key, {}); },
    handover: (clock, key, from, to, phase = 'transferred') => appendLedger({kind: 'handover', phase,
      handoverId: `${from}-${to}`, from, to, taskIds: [key], t: iso(clock)}, home),
    // 끝난 구현 실행 하나(검수 줄이 단계 문구를 정하게 하는 바탕).
    implemented() {
      const key = api.execution('00:10', 'exec-impl', 'implementation', WORKER);
      api.send('00:11', key, WORKER);api.report('00:20', key, WORKER, 'implemented');api.done('00:21', key, WORKER);
      return key;
    },
    // 같은 자료에서 오늘 창구 값과 기존 계산 값을 뽑는다.
    observe(clock, key) {
      at(clock);
      const center = buildCardCenter({cards: cards.list(), entries: readLedger(home), tree: [], runtimeKnown: false,
        now: ms(clock)});
      const card = center.cards.find(item => item.key === key);
      const facts = executionFacts(card);
      const flow = operationsFlowDetail(home, work).executions.find(item => item.key === key);
      const url = new URL('http://localhost/api/dashboard/today');
      url.searchParams.append('project', repo);
      const list = createDashboardTodayReader(home, {listSessions: () => [], now: () => ms(clock)})(url);
      return {
        today: [facts.result, facts.outcome, facts.resultAt === null ? null : facts.resultAt.slice(11, 16)],
        label: list.open.items[0].stage?.label ?? null,
        stuck: list.attention.stuck.count,
        // 기존 계산: 운영 흐름의 실행 요약과 카드 표시 상태.
        flow: [flow.reportState, flow.quality],
        display: card.displayState,
      };
    },
  };
  return api;
}
// 기존 계산의 실행 요약을 오늘 창구의 [result, outcome]로 옮긴 값. 일부 완료·미보고·모름은 null이다.
const fromFlow = ([reportState, quality]) => [['ok', 'failed'].includes(reportState) ? reportState : null, quality];
// 한 관찰의 기대값. differs: 오늘 창구 값이 기존 계산과 다른 줄이면 그 이유(문서·메모가 다르게 정한 것).
function check(t, name, seen, {today, label, flow, display, stuck = null, differs = null}) {
  t.diagnostic(`${name} | 오늘 ${JSON.stringify(seen.today)} ${seen.label}`
    + ` | 기존 ${JSON.stringify(seen.flow)} 표시 ${seen.display} | 막힌 것 ${seen.stuck}`
    + `${differs ? ` | 기존 계산과 다름: ${differs}` : ''}`);
  assert.deepEqual({today: seen.today, label: seen.label}, {today, label}, `${name}: 오늘 창구 값`);
  assert.deepEqual({flow: seen.flow, display: seen.display}, {flow, display}, `${name}: 기존 계산 값(원문)`);
  if (stuck !== null) assert.equal(seen.stuck, stuck, `${name}: 막힌 것 수`);
  // 차이 대조: 이유를 적지 않은 줄은 기존 계산과 같아야 한다. 이유를 적은 줄은 실제로 달라야 한다.
  const same = JSON.stringify(seen.today.slice(0, 2)) === JSON.stringify(fromFlow(seen.flow));
  assert.equal(same, differs === null, `${name}: 기존 계산과 ${differs === null ? '같아야' : '달라야'} 한다`);
}
const DOC = '문서 364-365행: 끝난 실행을 다시 발령하면 새 완료 표시가 올 때까지 null(옛 담당의 완료 표시는 지금 발령의 것이 아니다)';
const MEMO = '메모 §2: 발령·완료 연결을 모르면 null(발령 기록 없이 온 완료 줄)';

test('today 사례 표 f0455ac9-1a 같은 역할 재배정: 새 발령 전·같은 역할 새 발령 뒤 모두 완료 표시·판정 없음', t => {
  const r = rig(t);r.implemented();
  const key = r.execution('01:00', 'exec-review', 'review', A);
  r.send('01:05', key, A);r.report('02:00', key, A, 'pass');r.done('02:01', key, A);
  check(t, '대조: 끝난 검수', r.observe('02:10', key),
    {today: ['ok', 'pass', '02:00'], label: '최종 검수 통과', flow: ['ok', 'pass'], display: 'done'});
  r.status('02:30', key, 'done');r.status('03:00', key, 'assigned', A);
  check(t, 'done → assigned(새 발령 없음)', r.observe('03:05', key),
    {today: [null, null, null], label: '검수 중', flow: ['unreported', null], display: 'assigned'});
  r.send('03:10', key, A);
  check(t, '대조: 같은 역할 새 발령까지', r.observe('03:15', key),
    {today: [null, null, null], label: '검수 중', flow: ['unreported', null], display: 'unconfirmed'});
});

test('today 사례 표 f0455ac9-1b 발령 없이 implemented 등록 + 단독 완료 줄: 완료 표시·판정 없음(기존 계산은 ok로 본다)', t => {
  const r = rig(t);
  // f0455ac9-1b: 발령 없이 implemented 등록 + 단독 완료 줄(구현)
  const impl = r.execution('01:00', 'exec-impl', 'implementation', WORKER);
  r.report('02:00', impl, WORKER, 'implemented');r.done('02:01', impl, WORKER);
  check(t, 'f0455ac9-1b 구현', r.observe('02:10', impl),
    {today: [null, null, null], label: '구현 진행 중', flow: ['ok', null], display: 'done', differs: MEMO});
});

test('today 사례 표 5767797f-1 send 없이 done만 있는 검수(pass 등록): 완료 표시·판정 없음, 발령 시각 손상도 같다', t => {
  const r = rig(t);r.implemented();
  const review = r.execution('01:00', 'exec-review', 'review', A);
  r.report('02:00', review, A, 'pass');r.done('02:01', review, A);
  check(t, '5767797f-1 검수', r.observe('02:10', review),
    {today: [null, null, null], label: '검수 중', flow: ['ok', null], display: 'done', differs: MEMO});
  // 발령 시각이 손상된 실행(원장에 넣을 수 없는 값이라 계산 함수에 직접 준다)
  const broken = {status: 'assigned', role: A, result: {outcome: 'pass', at: iso('02:00')},
    runs: [{role: A, state: 'done', sentAt: '시각 아님', at: iso('02:01')}]};
  assert.deepEqual(executionFacts(broken), {status: 'assigned', role: A, result: null, outcome: null, resultAt: null});
});

test('today 사례 표 5767797f-2 A가 pass·완료한 뒤 B로 배정(새 발령 전)', t => {
  const r = rig(t);r.implemented();
  // (i) 카드를 done으로 닫았다가 B로 다시 배정
  const closed = r.execution('01:00', 'exec-review', 'review', A);
  r.send('01:05', closed, A);r.report('02:00', closed, A, 'pass');r.done('02:01', closed, A);
  r.status('02:30', closed, 'done');r.status('03:00', closed, 'assigned', B);
  check(t, '(i) done → B로 assigned', r.observe('03:05', closed),
    {today: [null, null, null], label: '검수 중', flow: ['unreported', null], display: 'assigned'});
});

test('today 사례 표 5767797f-2 (ii) 배정 상태 그대로 담당만 B로 바꿈: 완료 표시는 남고 판정은 새 담당 것이 아니다', t => {
  const r = rig(t);r.implemented();
  const key = r.execution('01:00', 'exec-review', 'review', A);
  r.send('01:05', key, A);r.report('02:00', key, A, 'pass');r.done('02:01', key, A);
  r.role('03:00', key, B);
  check(t, '(ii) 담당만 B로', r.observe('03:05', key),
    {today: ['ok', null, null], label: '검수 판정 미기록', flow: ['ok', null], display: 'assigned'});
});

test('today 사례 표 30dda702-1가 옛 담당 실패 → B로 재배정 → B 발령 → B pass → B 완료(단계마다)', t => {
  const r = rig(t);r.implemented();
  const key = r.execution('01:00', 'exec-review', 'review', A);
  r.send('01:05', key, A);r.done('01:40', key, A, 'failed');
  check(t, '대조: A 실패', r.observe('01:50', key),
    {today: ['failed', null, null], label: '검수 중단', flow: ['failed', null], display: 'failed', stuck: 1});
  r.status('02:00', key, 'done');r.status('03:00', key, 'assigned', B);
  check(t, 'B로 assigned(새 발령 전)', r.observe('03:05', key),
    {today: [null, null, null], label: '검수 중', flow: ['unreported', null], display: 'assigned', stuck: 1});
  r.send('03:10', key, B);
  check(t, 'B 발령 뒤', r.observe('03:15', key),
    {today: [null, null, null], label: '검수 중', flow: ['failed', null], display: 'unconfirmed', stuck: 1, differs: DOC});
  r.report('03:30', key, B, 'pass');
  check(t, 'B pass 등록 뒤(완료 표시 전)', r.observe('03:35', key),
    {today: [null, 'pass', '03:30'], label: '검수 중', flow: ['failed', 'pass'], display: 'unconfirmed', stuck: 1,
      differs: DOC});
  r.done('03:40', key, B);
  check(t, 'B 완료 뒤', r.observe('03:45', key),
  // 카드 표시 상태와 막힌 것 수도 지금 담당 기준이다(KDN-TODO-516). 운영 흐름의 실행 요약만 옛 담당의 실패를 센다.
  // 위 단계들의 1건은 실패가 아니라 새 담당의 발령 기록이 없거나(발령 전) 세션을 확인할 수 없어서다(발령 뒤).
    {today: ['ok', 'pass', '03:30'], label: '최종 검수 통과', flow: ['failed', 'pass'], display: 'done', stuck: 0,
      differs: DOC});
});

test('today 사례 표 30dda702-1나 A 발령 → hold → B로 재배정 → A의 늦은 ok, B 발령 없음', t => {
  const r = rig(t);r.implemented();
  const key = r.execution('01:00', 'exec-review', 'review', A);
  r.send('01:05', key, A);r.status('02:00', key, 'hold');r.status('03:00', key, 'assigned', B);
  check(t, '재배정 직후(A 완료 전)', r.observe('03:05', key),
    {today: [null, null, null], label: '검수 중', flow: ['unreported', null], display: 'assigned'});
  r.done('03:20', key, A);
  check(t, 'A의 늦은 ok 뒤', r.observe('03:25', key),
    {today: ['ok', null, null], label: '검수 판정 미기록', flow: ['ok', null], display: 'assigned'});
});

test('today 사례 표 c5a05c54-1 원장 인계 A→B 뒤 인계받은 담당이 pass·DONE: ok/pass·최종 검수 통과(기준 줄)', t => {
  const r = rig(t);r.implemented();
  const key = r.execution('01:00', 'exec-review', 'review', A);
  r.send('01:05', key, A);r.handover('01:30', key, A, B);
  check(t, '인계 직후', r.observe('01:35', key),
    {today: [null, null, null], label: '검수 중', flow: ['unreported', null], display: 'unconfirmed'});
  r.report('02:00', key, B, 'pass');r.done('02:01', key, B);
  check(t, '인계받은 B가 pass·DONE', r.observe('02:10', key),
    {today: ['ok', 'pass', '02:00'], label: '최종 검수 통과', flow: ['ok', 'pass'], display: 'done'});
});

test('today 사례 표 c5a05c54-1 대조: 인계 없이 B가 직접 발령받아 pass·DONE', t => {
  const r = rig(t);r.implemented();
  const key = r.execution('01:00', 'exec-review', 'review', B);
  r.send('01:05', key, B);r.report('02:00', key, B, 'pass');r.done('02:01', key, B);
  check(t, 'B 직접 발령', r.observe('02:10', key),
    {today: ['ok', 'pass', '02:00'], label: '최종 검수 통과', flow: ['ok', 'pass'], display: 'done'});
});

for (const [name, closing] of [['다시 hold', 'hold'], ['상태만 done', 'done']]) {
  test(`today 사례 표 c5a05c54-2 끝난 검수를 같은 A로 다시 배정(새 발령 없음) 뒤 ${name}: 기존 계산과 같이 옛 완료·판정이 보인다`, t => {
    const r = rig(t);r.implemented();
    const key = r.execution('01:00', 'exec-review', 'review', A);
    r.send('01:05', key, A);r.report('02:00', key, A, 'pass');r.done('02:01', key, A);
    r.status('02:30', key, 'done');r.status('03:00', key, 'assigned', A);
    check(t, '같은 A로 assigned 직후', r.observe('03:05', key),
      {today: [null, null, null], label: '검수 중', flow: ['unreported', null], display: 'assigned'});
    r.status('03:30', key, closing);
    check(t, name, r.observe('03:35', key),
      {today: ['ok', 'pass', '02:00'], label: '최종 검수 통과', flow: ['ok', 'pass'], display: closing});
  });
}

test('today 사례 표 c5a05c54-3 같은 밀리초: 옛 발령 → hold → 같은 A로 assigned, 1초 뒤 옛 발령의 DONE', t => {
  const r = rig(t);r.implemented();
  const key = r.execution('01:00', 'exec-review', 'review', A);
  r.send('02:00', key, A);r.status('02:00', key, 'hold');r.status('02:00', key, 'assigned');
  r.done('02:00:01.000', key, A);
  check(t, '옛 발령의 DONE', r.observe('02:05', key),
    {today: ['ok', null, null], label: '검수 판정 미기록', flow: ['ok', null], display: 'done'});
});

test('today 사례 표 c5a05c54-3 대조: assigned를 먼저 저장하고 같은 밀리초에 새 발령, 1초 뒤 DONE', t => {
  const r = rig(t);r.implemented();
  const key = r.execution('01:00', 'exec-review', 'review', A);
  r.status('01:30', key, 'hold');r.status('02:00', key, 'assigned');r.send('02:00', key, A);
  r.done('02:00:01.000', key, A);
  check(t, '새 발령의 DONE', r.observe('02:05', key),
    {today: ['ok', null, null], label: '검수 판정 미기록', flow: ['ok', null], display: 'done'});
});

test('today 사례 표 같은 담당 재개(hold → assigned) 뒤 늦은 완료: 단계 값과 막힌 것 수가 같은 쪽을 본다', t => {
  const r = rig(t);r.implemented();
  const key = r.execution('01:00', 'exec-review', 'review', A);
  r.send('01:05', key, A);r.status('02:00', key, 'hold');r.status('03:00', key, 'assigned');
  const waiting = r.observe('03:05', key);
  check(t, '재개 직후', waiting,
    {today: [null, null, null], label: '검수 중', flow: ['unreported', null], display: 'unconfirmed'});
  assert.equal(waiting.stuck, 1, '끝나지 않은 실행으로 센다');
  r.done('03:20', key, A);
  const finished = r.observe('03:25', key);
  check(t, '늦은 완료 뒤', finished,
    {today: ['ok', null, null], label: '검수 판정 미기록', flow: ['ok', null], display: 'done'});
  assert.equal(finished.stuck, 0, '카드 표시 상태가 완료라 막힌 것에서 빠지고, 단계도 끝난 검수로 본다');
});

// ── 11라운드: 지금 발령은 실행 자신의 발령 시각으로 가른다 ──
test('today 사례 표 b0aed4b3-1 새 발령 뒤에 늦게 저장된 옛 담당의 실패는 지금 발령의 것이 아니다', t => {
  const r = rig(t);r.implemented();
  const key = r.execution('01:00', 'exec-review', 'review', A);
  r.send('01:05', key, A);r.status('02:00', key, 'done');r.status('03:00', key, 'assigned', B);
  r.send('03:10', key, B);r.done('03:20', key, A, 'failed');
  check(t, 'B 발령 뒤 A의 늦은 failed', r.observe('03:25', key),
    {today: [null, null, null], label: '검수 중', flow: ['failed', null], display: 'unconfirmed', differs: DOC});
  r.report('03:30', key, B, 'pass');r.done('03:40', key, B);
  check(t, 'B pass 등록 → B DONE', r.observe('03:45', key),
    {today: ['ok', 'pass', '03:30'], label: '최종 검수 통과', flow: ['failed', 'pass'], display: 'done', differs: DOC});
});

test('today 사례 표 b0aed4b3-1 대조: 새로 발령받은 B가 스스로 실패하면 검수 중단이다', t => {
  const r = rig(t);r.implemented();
  const key = r.execution('01:00', 'exec-review', 'review', A);
  r.send('01:05', key, A);r.status('02:00', key, 'done');r.status('03:00', key, 'assigned', B);
  r.send('03:10', key, B);r.done('03:20', key, B, 'failed');
  check(t, 'B 스스로 실패', r.observe('03:25', key),
    {today: ['failed', null, null], label: '검수 중단', flow: ['failed', null], display: 'failed'});
});

test('today 1a5bfbe2-1 완료 시각이 발령 시각보다 앞선 실패(시계 역전)를 ok로 돌려주지 않는다', () => {
  const card = {status: 'done', role: 'app-작업자', result: null,
    runs: [{role: 'app-작업자', state: 'failed', sentAt: iso('02:00'), at: iso('01:59:59.000')}]};
  assert.equal(executionFacts(card).result, 'failed');
});

// ── 12-25 F14: 결과 등록 뒤 담당만 달라졌을 때, 등록 뒤 확정된 인계면 같은 실행의 판정이고 재배정이면 낡은 결과다 ──
// 다만 새 발령 없이 담당만 바꾼 동안 changes는 남고 pass만 낡는다(2026-12-29 결정, TODO:KDN-TODO-1124).
const C = 'app-검수자-3', D = 'app-검수자-4';
const reviewed = (t, reporter = A, outcome = 'changes') => {
  const r = rig(t);r.implemented();
  const key = r.execution('01:00', 'exec-review', 'review', A);
  r.send('01:05', key, A);
  if (reporter) r.report('02:00', key, reporter, outcome);
  return {r, key};
};
const KEPT = {today: ['ok', 'changes', '02:00'], label: '수정 필요', flow: ['ok', 'changes'], display: 'done'};
const LOST = {today: ['ok', null, null], label: '검수 판정 미기록', flow: ['ok', null], display: 'done'};

for (const [name, close] of [['카드 닫기', (r, key) => r.status('02:30', key, 'done')], ['메모', (r, key) => r.note('02:30', key)]]) {
  test(`12-25 F14 유지 (a) 등록 → 인계 → 후임 완료 → ${name}`, t => {
    const {r, key} = reviewed(t);
    r.handover('02:10', key, A, B);r.done('02:20', key, B);
    check(t, `${name} 전`, r.observe('02:25', key), KEPT);
    close(r, key);
    check(t, `${name} 뒤`, r.observe('02:35', key), KEPT);
  });
  test(`12-25 F14 유지 (b) 인계 → 후임 등록·완료 → ${name}`, t => {
    const {r, key} = reviewed(t, null);
    r.handover('01:30', key, A, B);r.report('02:00', key, B, 'changes');r.done('02:20', key, B);close(r, key);
    check(t, name, r.observe('02:35', key), KEPT);
  });
  test(`12-25 F14 유지 (c) 연쇄 인계 A→B→C: 처음 담당이 등록·중간 담당이 등록 → ${name}`, t => {
    const {r, key} = reviewed(t);
    r.handover('02:10', key, A, B);r.handover('02:15', key, B, C);r.done('02:20', key, C);close(r, key);
    check(t, 'A 등록', r.observe('02:35', key), KEPT);
  });
  test(`12-25 F14 유지 (c) 연쇄 인계의 중간 담당 B가 등록 → ${name}`, t => {
    const {r, key} = reviewed(t, null);
    r.handover('01:30', key, A, B);r.report('02:00', key, B, 'changes');
    r.handover('02:15', key, B, C);r.done('02:20', key, C);close(r, key);
    check(t, 'B 등록', r.observe('02:35', key), KEPT);
  });
}

test('12-25 F14 유지 (c) 인계 사이에 저장된 카드: 저장된 담당 B, 지금 담당 C', t => {
  const {r, key} = reviewed(t);
  r.handover('02:10', key, A, B);r.note('02:12', key);r.handover('02:15', key, B, C);r.done('02:20', key, C);
  check(t, '저장된 담당 B', r.observe('02:25', key), KEPT);
  r.note('02:30', key);
  check(t, '저장된 담당 C', r.observe('02:35', key), KEPT);
});

test('12-25 F14 유지: pass도 인계·카드 닫기 뒤에 남는다', t => {
  const {r, key} = reviewed(t, null);
  r.report('02:00', key, A, 'pass');r.handover('02:10', key, A, B);r.done('02:20', key, B);r.status('02:30', key, 'done');
  check(t, 'pass', r.observe('02:35', key),
    {today: ['ok', 'pass', '02:00'], label: '최종 검수 통과', flow: ['ok', 'pass'], display: 'done'});
});

// (d) 발령 전 재배정은 위 5767797f-2 (ii)가 고정한다.
const lost = {
  '(d) 재배정한 담당에게 새로 발령': (r, key) => {
    r.role('02:10', key, B);r.send('02:15', key, B);r.done('02:20', key, A);r.done('02:21', key, B);r.note('02:30', key); },
  '(g) 인계와 범위 변경': (r, key) => {
    r.handover('02:10', key, A, B);r.done('02:20', key, B);
    r.reassign('02:30', key, {role: B, scope: '다른 범위'}); },
};
const reassigned = {
  '(e) 인계 뒤 제3 역할로 재배정': (r, key) => {
    r.handover('02:10', key, A, B);r.done('02:20', key, B);r.role('02:30', key, D); },
  '(e) 인계 뒤 앞선 담당으로 재배정(A→B→C 뒤 B)': (r, key) => {
    r.handover('02:10', key, A, B);r.handover('02:15', key, B, C);r.done('02:20', key, C);r.role('02:30', key, B); },
  '(f) 재배정 뒤 새 담당이 인계(등록한 담당과 이어지지 않음)': (r, key) => {
    r.role('02:10', key, C);r.handover('02:15', key, C, D);r.done('02:20', key, A);r.note('02:30', key); },
};
const REASSIGNED = [['changes', KEPT], ['pass', LOST]];
for (const [name, act] of Object.entries(reassigned)) for (const [outcome, expected] of REASSIGNED) {
  test(`12-25 F14 재배정 ${name} | ${outcome}`, t => {
    const {r, key} = reviewed(t, A, outcome);act(r, key);
    check(t, name, r.observe('02:35', key), {...expected, display: 'assigned'});
  });
}
for (const [name, act] of Object.entries(lost)) {
  test(`12-25 F14 낡음 ${name}`, t => {
    const {r, key} = reviewed(t);act(r, key);
    check(t, name, r.observe('02:35', key), LOST);
  });
}

for (const [outcome, expected] of REASSIGNED) test(`12-25 F14 등록 전에 끝난 옛 인계는 등록 뒤 재배정을 덮지 않는다 | ${outcome}`, t => {
  const {r, key} = reviewed(t, null);
  r.handover('01:10', key, A, B);r.done('01:15', key, B);r.role('01:20', key, A);r.send('01:30', key, A);
  r.report('02:00', key, A, outcome);r.done('02:20', key, A);r.role('02:30', key, B);
  // B가 끝낸 것은 재배정 전에 맡았던 실행이라, 다시 발령하기 전에는 카드 표시 상태를 정하지 않는다(KDN-TODO-516).
  check(t, '옛 A→B 인계 뒤 A 등록 → B로 재배정', r.observe('02:35', key), {...expected, display: 'assigned'});
});

test('12-25 F14 낡음 (h) 인계 뒤 카드를 다시 열거나 다시 발령', t => {
  const {r, key} = reviewed(t);
  r.handover('02:10', key, A, B);r.done('02:20', key, B);r.status('02:30', key, 'done');
  r.status('02:40', key, 'assigned', B);
  const open = {today: [null, null, null], label: '검수 중', flow: ['unreported', null]};
  check(t, '재오픈', r.observe('02:45', key), {...open, display: 'assigned'});
  r.send('02:50', key, B);
  check(t, '재발령', r.observe('02:55', key), {...open, display: 'unconfirmed'});
});

for (const phase of ['preparing', 'prepared', 'accepted', 'routes-pending', 'aborted']) {
  test(`12-25 F14 (i) 미확정·중단 인계(${phase})는 선임 기준: 선임의 판정은 남고 후임 이름으로 바꾸면 재배정이다`, t => {
    const {r, key} = reviewed(t);
    r.handover('02:10', key, A, B, phase);r.done('02:20', key, A);r.note('02:30', key);
    check(t, '선임 그대로', r.observe('02:35', key), KEPT);
    r.role('02:40', key, B);
    check(t, '후임 이름으로 변경', r.observe('02:45', key), {...KEPT, display: 'assigned'});
  });
  test(`12-25 F14 (i) 미확정·중단 인계(${phase}) 뒤 후임 이름으로 바꾸면 pass는 낡는다`, t => {
    const {r, key} = reviewed(t, A, 'pass');
    r.handover('02:10', key, A, B, phase);r.done('02:20', key, A);r.role('02:40', key, B);
    check(t, '후임 이름으로 변경', r.observe('02:45', key), {...LOST, display: 'assigned'});
  });
}

test('12-25 F17 선행: 카드 센터의 실행이 처음 담당과 인계 사슬을 싣고, 인계받지 않은 실행에는 없다', t => {
  const {r, key} = reviewed(t);
  const run = () => buildCardCenter({cards: new CardStore(r.home).list(), entries: readLedger(r.home), tree: [],
    runtimeKnown: false}).cards.find(card => card.key === key).runs[0];
  assert.deepEqual([Object.hasOwn(run(), 'inheritedFrom'), Object.hasOwn(run(), 'handovers')], [false, false]);
  r.handover('02:10', key, A, B);r.handover('02:15', key, B, C);
  const chain = [{from: A, to: B, at: iso('02:10')}, {from: B, to: C, at: iso('02:15')}];
  assert.deepEqual([run().role, run().inheritedFrom, run().handovers], [C, A, chain]);
  r.done('02:20', key, C);r.status('02:30', key, 'done');
  assert.deepEqual([run().state, run().inheritedFrom, run().handovers], ['done', A, chain], '완료·카드 닫기 뒤에도 남는다');
});

test('12-25 F17 선행: 공용 판정 changedSinceReport 표', () => {
  const at = {scope: '범위', repoPath: '/r', role: A}, chain = [{from: A, to: B, at: iso('02:10')}, {from: B, to: C, at: iso('02:15')}];
  const ask = (extra = {}) => changedSinceReport({registered: at, stored: at, role: A, runs: [{handovers: chain}],
    reportedAt: iso('02:00'), ...extra});
  const by = role => ({...at, role});
  for (const [name, expected, extra] of [
    ['결과 없음', false, {registered: null, stored: by(B)}],
    ['그대로', false, {}],
    ['인계됐지만 저장 전', false, {role: C}],
    ['인계 뒤 저장', false, {stored: by(C), role: C}],
    ['인계 사이에 저장', false, {stored: by(B), role: C}],
    ['중간 담당이 등록', false, {registered: by(B), stored: by(C), role: C}],
    ['인계 시각을 모름', false, {stored: by(B), role: B, runs: [{handovers: [{from: A, to: B, at: null}]}]}],
    ['인계 기록 없는 담당 변경', true, {stored: by(B), role: B, runs: [{}]}],
    ['실행 없음', true, {stored: by(B), role: B, runs: undefined}],
    ['제3 역할', true, {stored: by(D), role: D}],
    ['지나간 담당으로 재배정', true, {stored: by(B), role: B}],
    ['등록 전에 끝난 인계', true, {stored: by(C), role: C, reportedAt: iso('03:00')}],
    ['인계와 범위 변경', true, {stored: {...by(C), scope: '다른 범위'}, role: C}],
    ['인계와 저장소 변경', true, {stored: {...by(C), repoPath: '/다른'}, role: C}],
  ]) assert.equal(ask(extra), expected, name);
});
