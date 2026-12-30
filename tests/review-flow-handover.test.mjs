// 12-25 F17(옛 KDN-TODO-065): 결과를 등록한 검수자를 인계(swap)해도 머지 판정이 그 결과를 잃지 않는다.
// 줄마다 같은 장면을 두 번 만든다: (1) 그 검수가 유일한 pass, (2) 그 검수가 changes이고 다른 검수자는 pass.
// 판정은 stage()가 아니라 실제 merge-check·merge-gate로 본다. 실제 `kadan swap`은 swap-turn-verdict-tmux.test.mjs에 있다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {CardStore} from '../src/card-store.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {setRepoPolicy} from '../src/autopilot-repo-policy.mjs';
import {mergeCheck} from '../src/merge-check.mjs';
import {mergeGate} from '../src/merge-gate.mjs';
import {buildReviewFlows, stage} from '../src/review-flow.mjs';
import {plantReassign} from './helpers/old-reassign.mjs';

const A = 'app-검수자', B = 'app-검수자-2', C = 'app-검수자-3', D = 'app-검수자-4', OTHER = 'app-다른검수자', SUP = 'app-감독';
const H = 'a'.repeat(40), GH = 'acme/app', WORK = 'app/work-1';
const ms = clock => Date.parse(`2026-12-01T${clock}:00.000Z`), iso = clock => new Date(ms(clock)).toISOString();

function rig(t) {
  t.mock.timers.enable({apis: ['Date'], now: ms('00:00')});
  const temp = name => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), name)));
  const home = temp('kadan-flow-handover-'), repo = temp('kadan-flow-repo-');
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  const works = new WorkStore(home), cards = new CardStore(home);
  const at = clock => t.mock.timers.setTime(ms(clock));
  works.create({key: WORK, title: '업무', goal: '목표', scope: '범위', acceptance: '조건', owner: SUP, repoPath: repo});
  setRepoPolicy(home, {repo: GH, deployBranch: '없음', nightMerge: '허용', by: 'test', record: () => {}});
  const change = (clock, key, patch) => {
    at(clock);
    cards.update(key, patch, {revision: cards.get(key).revision, by: SUP, note: '시험', manual: true});
  };
  const input = JSON.stringify({files: [{filename: 'src/a.mjs', status: 'modified'}],
    requiredChecks: [{name: 'ci', state: 'SUCCESS', bucket: 'pass'}],
    repo: {mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: true},
    pr: {url: `https://github.com/${GH}/pull/7`, number: 7, state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN', headRefOid: H, baseRefName: 'main', changedFiles: 1}});
  const r = {
    home, cards, change,
    // 저장소가 막기 전에 담당(KDN-TODO-1145)이나 범위·상태(KDN-TODO-1147)를 바꾼 옛 카드.
    reassign: (clock, key, patch) => { at(clock);plantReassign(home, key, patch, {by: SUP}); },
    review(clock, id, role) {
      at(clock);
      const {key} = cards.create({repo: 'app', id, repoPath: repo, title: id, by: '사람',
        body: `# 검수\n\n## 읽고 시작할 것\n- ${home}/AGENTS.md — 규칙\n`});
      change(clock, key, {status: 'assigned', scope: '범위', board: 'board', role, rallyId: `rally-${id}`,
        rallyTitle: '묶음', rallyRound: '1', rallyStep: 'review'});
      works.change(WORK, 'link', {execution: key, phase: 'review', round: 1},
        {revision: works.get(WORK).revision, by: SUP, note: '연결'});
      return key;
    },
    send: (clock, key, role) => appendLedger({kind: 'send', role, by: SUP, taskId: key, t: iso(clock)}, home),
    done: (clock, key, role) =>
      appendLedger({kind: 'done', role, by: role, taskId: key, result: 'ok', t: iso(clock)}, home),
    report(clock, key, role, outcome) {
      at(clock);
      const card = cards.get(key);
      fs.writeFileSync(card.resultPath, `결과 ${key}`);
      cards.report(key, {revision: card.revision, outcome, sha: H, by: role});
    },
    handover: (clock, key, from, to, phase = 'transferred') => appendLedger({kind: 'handover', phase,
      handoverId: `${from}-${to}`, from, to, taskIds: [key], t: iso(clock)}, home),
    judge() {
      at('09:00');
      const check = mergeCheck(WORK, {head: H}, {home}).result;
      return [check, mergeGate(WORK, input, {home, by: '슈퍼', deps: {origin: () => GH}}).verdict];
    },
  };
  return r;
}

// 등록한 결과가 살아 있을 때와 낡았을 때의 [merge-check, merge-gate].
const EXPECT = {
  pass: {유효: ['같음', 'pass'], 낡음: ['검수 pass 없음', 'reject']},
  changes: {유효: ['같은 커밋 검수 changes', 'reject'], 낡음: ['같음', 'pass']},
};
// 발령·확정 인계 없이 담당만 바뀐 행의 지금 값: pass는 빠지고 changes는 계속 막는다(TODO:KDN-TODO-1124).
const 재배정 = {pass: '낡음', changes: '유효'};
// [장면, 고치기 전, 지금(문자열이면 pass·changes 공통), 등록한 역할(null이면 장면이 직접 등록), 등록(02:00) 뒤에 일어난 일].
// 발령은 01:05에 A에게 했다.
const close = (r, k) => r.change('04:00', k, {status: 'done'}), note = (r, k) => r.change('04:00', k, {});
const ROWS = [
  ['인계 없음', '유효', '유효', A, () => {}],
  ['인계 전 등록: 인계 직후(닫힘 전)', '낡음', '유효', A, (r, k) => r.handover('03:00', k, A, B)],
  ['인계 전 등록: 후임 완료(닫힘 전)', '낡음', '유효', A, (r, k) => {
    r.handover('03:00', k, A, B);r.done('03:10', k, B); }],
  ['인계 전 등록: 카드 닫힘', '낡음', '유효', A, (r, k) => { r.handover('03:00', k, A, B);r.done('03:10', k, B);close(r, k); }],
  ['인계 전 등록: 메모', '낡음', '유효', A, (r, k) => { r.handover('03:00', k, A, B);r.done('03:10', k, B);note(r, k); }],
  ['인계 뒤 등록: 닫힘 전', '유효', '유효', null, (r, k, o) => { r.handover('01:30', k, A, B);r.report('02:00', k, B, o); }],
  ['인계 뒤 등록: 카드 닫힘', '유효', '유효', null, (r, k, o) => {
    r.handover('01:30', k, A, B);r.report('02:00', k, B, o);r.done('03:10', k, B);close(r, k); }],
  ['인계 뒤 등록: 메모', '유효', '유효', null, (r, k, o) => {
    r.handover('01:30', k, A, B);r.report('02:00', k, B, o);note(r, k); }],
  ['연쇄 A→B→C, A 등록: 닫힘 전', '낡음', '유효', A, (r, k) => { r.handover('03:00', k, A, B);r.handover('03:10', k, B, C); }],
  ['연쇄 A→B→C, A 등록: 카드 닫힘', '낡음', '유효', A, (r, k) => {
    r.handover('03:00', k, A, B);r.handover('03:10', k, B, C);r.done('03:20', k, C);close(r, k); }],
  ['연쇄 A→B→C, A 등록, 사이에 메모', '낡음', '유효', A, (r, k) => {
    r.handover('03:00', k, A, B);r.change('03:05', k, {});r.handover('03:10', k, B, C); }],
  ['연쇄 A→B→C, 중간 B 등록: 닫힘 전', '낡음', '유효', null, (r, k, o) => {
    r.handover('01:30', k, A, B);r.report('02:00', k, B, o);r.handover('03:10', k, B, C); }],
  ['연쇄 A→B→C, 중간 B 등록: 카드 닫힘', '낡음', '유효', null, (r, k, o) => {
    r.handover('01:30', k, A, B);r.report('02:00', k, B, o);r.handover('03:10', k, B, C);
    r.done('03:20', k, C);close(r, k); }],
  ...['preparing', 'prepared', 'accepted', 'routes-pending', 'aborted'].flatMap(phase => [
    [`미확정·중단 인계(${phase}): 선임 그대로`, '유효', '유효', A, (r, k) => { r.handover('03:00', k, A, B, phase);note(r, k); }],
    [`미확정·중단 인계(${phase}) 뒤 후임 이름으로 변경`, '낡음', 재배정, A, (r, k) => {
      r.handover('03:00', k, A, B, phase);r.reassign('04:00', k, {role: B}); }],
  ]),
  ['재배정: 새 발령 전', '낡음', 재배정, A, (r, k) => r.reassign('03:00', k, {role: B})],
  ['재배정: 새 발령 뒤', '낡음', '낡음', A, (r, k) => { r.reassign('03:00', k, {role: B});r.send('03:05', k, B); }],
  ['재배정 + 범위 변경', '낡음', '낡음', A, (r, k) => r.reassign('03:00', k, {role: B, scope: '다른 범위'})],
  ['재배정 + 카드 닫힘 뒤 재오픈', '낡음', '낡음', A, (r, k) => {
    r.reassign('03:00', k, {role: B});r.done('03:10', k, A);close(r, k);r.reassign('04:30', k, {status: 'assigned'}); }],
  ['인계 뒤 제3 역할로 재배정', '낡음', 재배정, A, (r, k) => { r.handover('03:00', k, A, B);r.reassign('04:00', k, {role: D}); }],
  ['A→B→C 인계 뒤 지나간 B로 재배정', '낡음', 재배정, A, (r, k) => {
    r.handover('03:00', k, A, B);r.handover('03:10', k, B, C);r.reassign('04:00', k, {role: B}); }],
  ['인계 뒤 D로 재배정했다가 후임 B로 되돌림(새 발령 없음)', '낡음', '유효', A, (r, k) => {
    r.handover('03:00', k, A, B);r.reassign('04:00', k, {role: D});r.reassign('04:10', k, {role: B}); }],
  ['B로 재배정(새 발령 없음)한 뒤 A→B 인계가 확정됨', '낡음', '유효', A, (r, k) => {
    r.reassign('03:00', k, {role: B});r.handover('03:10', k, A, B); }],
  ['A→B 인계, C로 재배정, 그 뒤 B→C 인계가 확정됨', '낡음', '유효', A, (r, k) => {
    r.handover('03:00', k, A, B);r.reassign('03:10', k, {role: C});r.handover('03:20', k, B, C); }],
  ['재배정 뒤 새 담당이 인계', '낡음', 재배정, A, (r, k) => { r.reassign('03:00', k, {role: C});r.handover('03:10', k, C, D); }],
  ['재배정 뒤 새 담당이 인계: 카드 닫힘', '낡음', 재배정, A, (r, k) => {
    r.reassign('03:00', k, {role: C});r.handover('03:10', k, C, D);close(r, k); }],
  ['등록 전에 끝난 옛 인계 A→B 뒤, 등록하고 B로 재배정', '낡음', 재배정, null, (r, k, o) => {
    r.handover('01:10', k, A, B);r.reassign('01:20', k, {role: A});r.send('01:30', k, A);r.report('02:00', k, A, o);
    r.reassign('03:00', k, {role: B}); }],
  ['인계 + 범위 변경', '낡음', '낡음', A, (r, k) => {
    r.handover('03:00', k, A, B);r.reassign('04:00', k, {role: B, scope: '다른 범위'}); }],
  ['인계 뒤 재발령', '낡음', '낡음', A, (r, k) => { r.handover('03:00', k, A, B);r.send('03:30', k, B); }],
  ['인계·카드 닫힘 뒤 재오픈', '낡음', '낡음', A, (r, k) => {
    r.handover('03:00', k, A, B);r.done('03:10', k, B);close(r, k);r.reassign('04:30', k, {status: 'assigned'}); }],
  ['인계 + 카드 취소', '낡음', '낡음', A, (r, k) => {
    r.handover('03:00', k, A, B);r.change('04:00', k, {status: 'cancelled'}); }],
  ['인계 + 카드 대체', '낡음', '낡음', A, (r, k) => { r.handover('03:00', k, A, B);r.supersede(k); }],
];

for (const [name, before, after, reporter, act] of ROWS) for (const outcome of ['pass', 'changes']) {
  const now = after[outcome] ?? after;
  test(`12-25 F17 표 ${name} | ${outcome} | 고치기 전 ${before} → 지금 ${now}`, t => {
    const r = rig(t), key = r.review('01:00', 'exec-review', A);
    r.supersede = target => {
      const next = r.review('04:00', 'exec-next', D);
      r.change('04:10', target, {status: 'superseded', replacedBy: next});
    };
    r.send('01:05', key, A);
    // changes가 사라지면 다른 검수자의 pass만 남아 통과로 보인다.
    if (outcome === 'changes') {
      const other = r.review('01:00', 'exec-other', OTHER);
      r.send('01:05', other, OTHER);r.report('02:30', other, OTHER, 'pass');r.done('02:31', other, OTHER);
    }
    if (reporter) r.report('02:00', key, reporter, outcome);
    act(r, key, outcome);
    assert.deepEqual(r.judge(), EXPECT[outcome][now]);
  });
}

test('12-25 F17 발령 기록이 없는 실행의 결과는 인계 줄이 있어도 이어 주지 않는다', t => {
  const r = rig(t), key = r.review('01:00', 'exec-review', A);
  r.report('02:00', key, A, 'pass');r.handover('03:00', key, A, B);
  assert.deepEqual(r.judge(), EXPECT.pass.낡음);
});

test('12-25 F17 이력과 지금 담당이 다른데 인계 근거가 없는 카드는 낡은 결과다(저장된 담당이 같아도)', () => {
  const at = iso('02:00'), history = [{role: A, scope: '범위', repoPath: '/r', result: {outcome: 'pass', at}, at}];
  const card = {key: 'app/x', role: B, scope: '범위', repoPath: '/r', result: {outcome: 'pass', at}, history};
  const run = {role: B, sentAt: iso('01:05')};
  for (const runs of [undefined, [], [run], [{...run, handovers: []}]]) {
    assert.deepEqual([stage({...card, runs}).stale, stage({...card, runs}).outcome], [true, null]);
  }
});

// 저장소 경로는 `card update`로 바꿀 수 없어(잘못된 수정 항목) 판정 함수에 직접 준다.
test('12-25 F17 인계로 이어져도 저장소·범위가 달라지면 낡은 결과다', () => {
  const at = iso('02:00'), history = [{role: A, scope: '범위', repoPath: '/r', result: {outcome: 'pass', at}, at}];
  const card = {key: 'app/x', role: B, scope: '범위', repoPath: '/r', result: {outcome: 'pass', at}, history,
    runs: [{role: B, sentAt: iso('01:05'), handovers: [{from: A, to: B, at: iso('03:00')}]}]};
  assert.equal(stage(card).outcome, 'pass');
  assert.equal(stage({...card, repoPath: '/다른'}).outcome, null);
  assert.equal(stage({...card, scope: '다른 범위'}).outcome, null);
});

test('12-25 F17 티키타카 화면: 구현을 등록한 작업자가 인계돼도 최종 검수 통과를 재검수 필요로 바꾸지 않는다', () => {
  const card = (key, step, role, outcome, at, extra) => ({key: `app/${key}`, repo: 'app', board: 'board', title: key,
    role, workType: 'execution', rallyId: 'x', rallyTitle: '묶음', rallyRound: '1', rallyStep: step,
    displayState: 'done', runs: [],
    history: [{role: 'app-작업자', at}, {role: 'app-작업자', result: {outcome, at}, at}].map(row => ({...row,
      role: step === 'review' ? A : row.role})), result: {outcome, at}, ...extra});
  const flow = runs => buildReviewFlows([
    card('impl', 'implementation', 'app-작업자-2', 'implemented', iso('01:00'), {runs}),
    card('review', 'review', A, 'pass', iso('02:00'))])[0].label;
  const run = {role: 'app-작업자-2', sentAt: iso('00:30')};
  assert.equal(flow([{...run, handovers: [{from: 'app-작업자', to: 'app-작업자-2', at: iso('03:00')}]}]), '최종 검수 통과');
  assert.equal(flow([run]), '구현 변경 뒤 재검수 필요', '재배정은 전과 같다');
});
