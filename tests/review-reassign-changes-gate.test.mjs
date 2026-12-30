// Why: 새 발령·확정 인계 없이 담당만 바꿔도 미해결 changes가 머지 판정에서 빠지지 않는다(TODO:KDN-TODO-1124).
// 2026-12-29 슈퍼감독 결정: 재배정만으로 반대 의견이 사라지면 관문이 우회된다. pass는 지금처럼 빠진다.
// 불변식: 고치기 전에 거절이던 것이 통과로 바뀌는 경우는 0건이다(맨 아래 시드 대조).
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {Readable} from 'node:stream';
import {createDatabase, storageTransaction, writeStorageMarker} from '../src/storage.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {CardStore} from '../src/card-store.mjs';
import {buildCardCenter} from '../src/card-center.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {setRepoPolicy} from '../src/autopilot-repo-policy.mjs';
import {judgeWork, mergeCheck} from '../src/merge-check.mjs';
import {mergeGate} from '../src/merge-gate.mjs';
import {appendDismissal, execPrefix} from '../src/review-dismissal.mjs';
import {recordDismissal} from '../src/review-dismiss-command.mjs';
import {buildReviewFlows, stage} from '../src/review-flow.mjs';
import {createCenterHandler} from '../src/center-wall.mjs';
import {plantReassign} from './helpers/old-reassign.mjs';

const A = 'app-검수자', X = 'app-다른검수자', Z = 'app-셋째검수자', SUP = 'app-감독', GH = 'acme/app';
const PLACE = 'src/x.mjs:10', OLD = 'b'.repeat(40);
const FINDINGS = `# 검수\n\n## 지적\n- 1 | 중요 | ${PLACE} | 내용 | 재현: 없음\n`;
const temp = name => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), name)));

// 정식 기각 명령은 근거 파일:줄을 그 커밋에서 확인하므로 진짜 커밋이 있는 저장소를 한 번 만든다(읽기만 쓴다).
const REPO = temp('kadan-reassign-gate-repo-');
const git = (...args) => {
  const done = spawnSync('git', ['-C', REPO, '-c', 'user.name=t', '-c', 'user.email=t@example.com',
    '-c', 'commit.gpgsign=false', ...args], {encoding: 'utf8'});
  assert.equal(done.status, 0, done.stderr);
  return done.stdout.trim();
};
git('init', '--quiet');
fs.mkdirSync(path.join(REPO, 'src'));
fs.writeFileSync(path.join(REPO, 'src/x.mjs'), 'line\n'.repeat(30));
git('add', 'src/x.mjs');git('commit', '--quiet', '-m', 'c1');
const H = git('rev-parse', 'HEAD');

const INPUT = JSON.stringify({files: [{filename: 'src/a.mjs', status: 'modified'}],
  requiredChecks: [{name: 'ci', state: 'SUCCESS', bucket: 'pass'}],
  repo: {mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: true},
  pr: {url: `https://github.com/${GH}/pull/7`, number: 7, state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN', headRefOid: H, baseRefName: 'main', changedFiles: 1}});

// 사건마다 1분씩 흐르는 가짜 시계. 역할 셋은 처음부터 떠 있다. 업무는 여러 개를 차례로 열 수 있다(시드 대조).
function rig(t) {
  let now = Date.parse('2026-12-01T00:00:00.000Z'), count = 0, WORK = null;
  t.mock.timers.enable({apis: ['Date'], now});
  const tick = () => { now += 60_000;t.mock.timers.setTime(now);return new Date(now).toISOString(); };
  const home = temp('kadan-reassign-gate-');
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  const works = new WorkStore(home), cards = new CardStore(home);
  setRepoPolicy(home, {repo: GH, deployBranch: '없음', nightMerge: '허용', by: 'test', record: () => {}});
  [A, X, Z].forEach((role, i) =>
    appendLedger({kind: 'start', role, session: `kadan-${role}`, panePid: 101 + i, by: '사람', t: tick()}, home));
  const change = (key, patch) => {
    tick();
    cards.update(key, patch, {revision: cards.get(key).revision, by: SUP, note: '시험', manual: true});
  };
  const send = (key, role) => appendLedger({kind: 'send', role, by: SUP, taskId: key, t: tick()}, home);
  const r = {
    home, change, send,
    get work() { return WORK; },
    card: key => cards.get(key),
    begin(id = 'work-1') {
      tick();WORK = `app/${id}`;
      works.create({key: WORK, title: '업무', goal: '목표', scope: '범위', acceptance: '조건', owner: SUP, repoPath: REPO});
      return r;
    },
    // rally: 같은 묶음(티키타카)에 넣을 카드의 키. phase: 업무 연결 단계. role이 null이면 담당 없이 사람이 만든 카드다.
    open(role, step = 'review', {phase = 'review', rally = null} = {}) {
      const id = `exec-${String(++count).padStart(8, '0')}`;
      tick();
      const {key} = cards.create({repo: 'app', id, repoPath: REPO, title: id, by: '사람',
        body: `# 검수\n\n## 읽고 시작할 것\n- ${home}/AGENTS.md — 규칙\n`});
      change(key, {...(role ? {status: 'assigned', role} : {}), scope: '범위', board: 'board',
        rallyId: rally ? cards.get(rally).rallyId : `rally-${id}`, rallyTitle: '묶음', rallyRound: '1', rallyStep: step});
      works.change(WORK, 'link', {execution: key, phase, round: 1},
        {revision: works.get(WORK).revision, by: SUP, note: '연결'});
      if (role) send(key, role);
      return key;
    },
    report(key, role, outcome, sha = H) {
      tick();
      const card = cards.get(key);
      fs.writeFileSync(card.resultPath, FINDINGS);
      cards.report(key, {revision: card.revision, outcome, sha, by: role ?? '사람'});
      return key;
    },
    review: (role, outcome, sha) => r.report(r.open(role), role, outcome, sha),
    done: (key, role) => appendLedger({kind: 'done', role, taskId: key, result: 'ok', t: tick()}, home),
    close: (key, status) => change(key, {status, ...(status === 'superseded' ? {replacedByText: '다른 업무가 이어받음'} : {})}),
    // 저장소가 막기 전에 담당만 바꾼 옛 카드(KDN-TODO-1145).
    reassign: (key, role) => { tick();plantReassign(home, key, {role}, {by: SUP}); },
    hand: (from, to, key) => appendLedger({kind: 'handover', phase: 'transferred',
      handoverId: `h-${now}`, from, to, taskIds: [key], t: tick()}, home),
    // 검증 없이 기각 기록을 심는다: 관문이 기록만 믿지 않는지 본다.
    plant: (key, role) => appendDismissal(home, {kind: 'review-dismiss', work: WORK, execution: key, role, sha: H,
      by: SUP, note: '', id: 'raw00001', table: {path: '/tmp/t.md', sha256: 'a'.repeat(64)},
      findings: [{id: '1', at: PLACE}], at: tick()}),
    // 정식 기각 명령(review-dismiss)이 쓰는 함수 그대로.
    dismiss(key) {
      tick();
      const table = path.join(home, 'table.md');
      fs.writeFileSync(table, `# 누적 판정표\n\n## 판정표\n- ${execPrefix(key)}-1 | 중요 | ${PLACE} | 기각 | ${PLACE}\n`);
      return recordDismissal(WORK, {execution: key, sha: H, finding: `1=${PLACE}`, table}, {home, by: SUP});
    },
    // 머지 관문 판정과 티키타카 화면 판정(묶음별)을 한 번에 본다.
    look() {
      tick();
      const gate = mergeGate(WORK, INPUT, {home, by: '슈퍼', deps: {origin: () => GH}});
      return {check: gate.reviewResult, gate: gate.verdict, flows: flowsOf(centerOf(r).center)};
    },
    judge() {
      tick();
      const check = mergeCheck(WORK, {head: H}, {home}).result;
      return [check, mergeGate(WORK, INPUT, {home, by: '슈퍼', deps: {origin: () => GH}}).verdict];
    },
  };
  return r;
}

const SAME = ['같음', 'pass'], CHANGES = ['같은 커밋 검수 changes', 'reject'], DISMISSED = ['같음(기각 있음)', 'pass'];

// 기각 반례의 공통 장면: X pass(H), A changes(OLD), Z changes(H) 두 번(반박 재판정). 연결 순서는 c1·c2·c3·c4다.
function rebuttalScene(t) {
  const r = rig(t).begin(), c1 = r.open(X), c2 = r.open(A);
  r.report(c2, A, 'changes', OLD);
  r.report(c1, X, 'pass');
  const c3 = r.review(Z, 'changes'), c4 = r.review(Z, 'changes');
  return {r, c1, c2, c3, c4};
}

for (const to of [X, Z]) {
  test(`기각 반례: A의 옛 커밋 changes를 ${to}로 재배정만 해도 거절이 통과로 바뀌지 않는다`, t => {
    const {r, c2, c4} = rebuttalScene(t);
    // A의 changes가 살아 있는 동안 정식 명령은 changes인 검수자가 둘이라 거절한다. 기록이 이미 있어도 막히는지 보려고 심는다.
    assert.throws(() => r.dismiss(c4), /changes인 검수자가 2명/);
    r.plant(c4, Z);
    assert.deepEqual(r.judge(), CHANGES, '재배정 전');
    r.reassign(c2, to);
    assert.deepEqual(r.judge(), CHANGES, '재배정한 동안');
    assert.throws(() => r.dismiss(c4), /담당 역할이 없는 검수 카드가 있음/, '정식 기각 명령도 거절');
    // 대조: 이 장면에서 막는 것은 c2뿐이다. 정식으로 취소하면 심어 둔 기록이 조건을 채워 통과한다.
    r.change(c2, {status: 'cancelled'});
    assert.deepEqual(r.judge(), DISMISSED, 'c2를 취소한 뒤');
  });
}

test('풀리는 길: 담당을 되돌리면 재배정 전과 같고, 원래 검수자의 재검수 pass와 정식 기각으로 통과한다', t => {
  const {r, c2, c4} = rebuttalScene(t);
  r.reassign(c2, X);r.reassign(c2, A);
  assert.deepEqual(r.judge(), CHANGES);
  assert.throws(() => r.dismiss(c4), /changes인 검수자가 2명/, '되돌리면 재배정 전과 같은 이유다');
  r.review(A, 'pass');
  r.dismiss(c4);
  assert.deepEqual(r.judge(), DISMISSED);
});

test('풀리는 길: 되돌린 뒤 원래 검수자의 재검수 pass만으로 풀린다', t => {
  const r = rig(t).begin(), key = r.review(A, 'changes');
  r.review(X, 'pass');r.reassign(key, Z);
  assert.deepEqual(r.judge(), CHANGES);
  r.reassign(key, A);r.review(A, 'pass');
  assert.deepEqual(r.judge(), SAME);
});

// 원래 검수자(A)가 없어진 경우: 담당을 되돌리지 않고 정상 절차만으로 푼다.
const RELEASES = {
  '새 발령': (r, key) => r.send(key, Z),
  '대체(superseded)': (r, key, next) => r.change(key, {status: 'superseded', replacedBy: next}),
  '취소(cancelled)': (r, key) => r.change(key, {status: 'cancelled'}),
};
for (const [name, release] of Object.entries(RELEASES)) {
  test(`풀리는 길: 원래 검수자가 없어도 ${name} 뒤 새 검수자의 pass로 풀린다`, t => {
    const r = rig(t).begin(), key = r.review(A, 'changes');
    r.review(X, 'pass');r.reassign(key, Z);
    const next = r.review(Z, 'pass');
    assert.deepEqual(r.judge(), CHANGES, '새 검수자의 pass만으로는 재배정한 changes를 덮지 못한다');
    release(r, key, next);
    assert.deepEqual(r.judge(), SAME);
  });
  test(`풀리는 길: 원래 검수자가 없어도 ${name} 뒤 정식 기각으로 풀린다`, t => {
    const r = rig(t).begin(), key = r.review(A, 'changes');
    r.review(X, 'pass');r.reassign(key, Z);
    const first = r.review(Z, 'changes'), last = r.review(Z, 'changes');
    assert.throws(() => r.dismiss(last), /담당 역할이 없는 검수 카드가 있음/);
    release(r, key, first);
    r.dismiss(last);
    assert.deepEqual(r.judge(), DISMISSED);
  });
}

for (const step of ['implementation', 'fix']) {
  test(`업무에는 검수로 연결됐지만 카드 단계가 ${step}인 changes도 재배정한 동안 계속 막는다`, t => {
    const r = rig(t).begin(), key = r.report(r.open(A, step), A, 'changes');
    r.review(X, 'pass');
    assert.deepEqual(r.judge(), CHANGES, '재배정 전');
    r.reassign(key, Z);
    assert.deepEqual(r.judge(), CHANGES, '재배정한 동안');
    r.change(key, {status: 'cancelled'});
    assert.deepEqual(r.judge(), SAME, '취소한 뒤');
  });
}

test('티키타카 화면: 구현 카드에 등록된 changes를 재배정해도 최종 검수 통과로 뒤집히지 않는다', () => {
  const card = (key, rallyStep, role, now, outcome, at) => {
    const base = {key: `app/${key}`, repo: 'app', board: 'board', title: key, workType: 'execution', rallyId: 'x',
      rallyTitle: '묶음', rallyRound: '1', rallyStep, scope: '범위', repoPath: '/r', role, result: {outcome, at}, at};
    return {...base, role: now, displayState: 'done', runs: [], history: [base]};
  };
  const review = card('review', 'review', X, X, 'pass', '2026-12-01T03:00:00.000Z');
  const label = (outcome, now) => buildReviewFlows([
    card('impl', 'implementation', A, now, outcome, '2026-12-01T02:00:00.000Z'), review])[0].label;
  assert.equal(label('changes', Z), '구현 변경 뒤 재검수 필요');
  assert.equal(label('implemented', Z), '구현 변경 뒤 재검수 필요', '정상 구현 결과의 재배정은 전과 같다');
  assert.equal(label('implemented', A), '최종 검수 통과', '재배정하지 않은 정상 흐름은 전과 같다');
});

test('stage: 재배정한 changes만 남고 pass와 구현 결과는 전과 같이 낡는다', () => {
  const at = '2026-12-01T02:00:00.000Z';
  const look = (outcome, rallyStep, extra = {}) => {
    const base = {role: A, scope: '범위', repoPath: '/r', rallyStep, result: {outcome, at}, at};
    const s = stage({key: 'app/x', runs: [], displayState: 'done', history: [base], ...base, role: X, ...extra});
    return [s.outcome, s.stale, s.reassigned];
  };
  assert.deepEqual(look('changes', 'review'), ['changes', false, true]);
  assert.deepEqual(look('changes', 'review', {role: A}), ['changes', false, false], '재배정하지 않음');
  assert.deepEqual(look('changes', 'review', {scope: '다른 범위'}), [null, true, false]);
  assert.deepEqual(look('changes', 'review', {displayState: 'cancelled'}), [null, false, true], '닫아도 재배정 표시는 남는다');
  for (const step of ['implementation', 'fix']) assert.deepEqual(look('changes', step), ['changes', false, true], step);
  for (const [outcome, step] of [['pass', 'review'], ['implemented', 'implementation'], ['implemented', 'fix']]) {
    assert.deepEqual(look(outcome, step), [null, true, false], `${outcome} ${step}`);
  }
});

// ── 다른 카드의 pass와 합쳐지는 자리(1라운드 검수 지적 a1863015-1) ──
// A의 changes 뒤에 A가 낸 새 pass만 Z로 확정 인계됐다. 앞 changes의 담당만 Z로 바꾸면 둘 다 "A가 등록, 지금 Z"가 된다.
function overlapScene(t) {
  const r = rig(t).begin(), key = r.review(A, 'changes');
  r.done(key, A);
  r.hand(A, Z, r.review(A, 'pass'));
  assert.deepEqual(r.judge(), CHANGES, '재배정 전');
  return {r, key};
}
// 담당 없이 등록된 changes 뒤에 X의 pass가 있다. changes의 담당을 X로 정하면 둘 다 X의 판정이 된다.
function unnamedScene(t) {
  const r = rig(t).begin(), key = r.review(null, 'changes');
  r.review(X, 'pass');
  assert.deepEqual(r.judge(), CHANGES, '재배정 전');
  return {r, key};
}

// 마지막 칸은 기각될 changes를 낼 검수자다. 인계받은 Z가 스스로 changes를 내면 이 수정과 상관없는 인계 규칙이 기각을 막는다.
for (const [name, scene, rejected] of [['인계가 겹친', overlapScene, X], ['담당 없이 등록된', unnamedScene, Z]]) {
  test(`${name} changes는 누구로 담당을 바꿔도 다른 카드의 pass에 가려지지 않는다`, t => {
    const {r, key} = scene(t);
    for (const to of [Z, X, Z]) {
      r.reassign(key, to);
      assert.deepEqual(r.judge(), CHANGES, to);
    }
  });
  test(`풀리는 길: ${name} changes도 새 발령 뒤 재검수 pass와 정식 기각으로 풀린다`, t => {
    const {r, key} = scene(t);
    r.reassign(key, X);
    r.review(X, 'pass');
    assert.deepEqual(r.judge(), CHANGES, '새 담당의 pass만으로는 덮지 못한다');
    r.send(key, X);
    assert.deepEqual(r.judge(), SAME, '새 발령 뒤');
    const last = [r.review(rejected, 'changes'), r.review(rejected, 'changes')].at(-1);
    assert.deepEqual(r.judge(), CHANGES);
    r.dismiss(last);
    assert.deepEqual(r.judge(), DISMISSED);
  });
}

test('풀리는 길: 인계가 겹친 changes를 원래 담당으로 되돌리면 그 담당의 재검수 pass로 풀린다', t => {
  const {r, key} = overlapScene(t);
  r.reassign(key, Z);r.reassign(key, A);
  assert.deepEqual(r.judge(), CHANGES);
  r.review(A, 'pass');
  assert.deepEqual(r.judge(), SAME);
});

test('풀리는 길: 담당 없이 등록된 changes는 담당을 다시 비우면 처음과 같고, 취소한 뒤 pass로 풀린다', t => {
  const {r, key} = unnamedScene(t);
  r.reassign(key, X);r.reassign(key, null);
  assert.deepEqual(r.judge(), CHANGES);
  r.close(key, 'cancelled');
  assert.deepEqual(r.judge(), SAME);
});

// 커밋을 적지 않은 changes는 등록한 담당이 직접 pass를 낸 적이 있는지로 가린다. 담당을 바꾸거나 비워도 등록한 담당을 잃지 않는다.
test('커밋 없는 changes도 담당을 바꾸거나 비운 동안 등록한 담당의 지적으로 남는다', t => {
  const NO_SHA = ['검수 SHA 없음', 'reject'], r = rig(t).begin();
  r.review(A, 'pass');
  const key = r.review(A, 'changes', null);
  r.review(X, 'pass');
  assert.deepEqual(r.judge(), NO_SHA, '재배정 전');
  for (const to of [X, Z]) { r.reassign(key, to);assert.deepEqual(r.judge(), NO_SHA, to); }
  r.change(key, {status: 'done'}); // 배정 상태는 담당을 비울 수 없다
  r.reassign(key, null);
  assert.deepEqual(r.judge(), NO_SHA, '담당을 비움');
  r.review(A, 'pass');
  assert.deepEqual(r.judge(), SAME, '등록한 담당의 재검수 pass로 풀린다');
});

// ── 닫은 구현·수정 카드(1라운드 검수 지적 a1863015-2) ──
for (const step of ['implementation', 'fix']) for (const status of ['cancelled', 'superseded']) {
  test(`티키타카 화면: 재배정한 ${step} changes를 ${status}로 닫아도 재검수 필요로 남는다`, t => {
    const r = rig(t).begin(), work = r.report(r.open(A, step), A, 'changes');
    const old = r.report(r.open(X, 'review', {rally: work}), X, 'pass');
    const verdict = () => Object.values(r.look().flows).join();
    r.reassign(work, Z);
    assert.equal(verdict(), 'pending');
    r.close(work, status);
    assert.equal(verdict(), 'pending');
    assert.deepEqual(r.judge(), SAME, '머지 판정은 닫은 카드를 세지 않는다(전과 같다)');
    // 풀리는 길: 같은 라운드에 새 수정 카드를 잇고, 옛 검수를 닫은 뒤 새 검수가 통과한다.
    r.report(r.open(A, 'fix', {phase: 'fix', rally: work}), A, 'implemented');
    assert.equal(verdict(), 'pending', '새 수정 결과가 옛 검수보다 나중이다');
    r.close(old, 'superseded');
    r.report(r.open(X, 'review', {rally: work}), X, 'pass');
    assert.equal(verdict(), 'pass');
  });
}

// ── 담당을 쓰는 길을 막은 자리(KDN-TODO-1145): pass나 결과 없는 카드의 담당 변경 ──
// 맡긴 검수의 담당 변경은 저장소가 거절해 판정이 그대로다. 막기 전에 바꾼 옛 카드의 판정은 전과 같다(읽는 쪽은 고치지 않았다).
const LOCKED = /^이미 맡겼거나 결과가 있는 검수라 담당을 바꿀 수 없다/;
test('KDN-TODO-1145: A의 pass 담당을 X로 바꿀 수 없어 A의 커밋 없는 changes가 풀리지 않는다', t => {
  const r = rig(t).begin(), key = r.review(A, 'pass'), before = ['검수 SHA 없음', 'reject'];
  r.review(A, 'changes', null);r.review(X, 'pass');
  assert.deepEqual(r.judge(), before);
  assert.throws(() => r.change(key, {role: X}), error => LOCKED.test(error.message));
  assert.deepEqual([r.card(key).role, r.judge()], [A, before]);
  r.reassign(key, X);
  assert.deepEqual(r.judge(), SAME, '막기 전에 바꾼 옛 카드');
});
const PENDING_REVIEWER = [
  ['옛 커밋 pass의 담당을 X로 바꿀', r => r.review(A, 'pass', OLD), X, /다른 검수자 전원이 같은 40자리 head의 pass가 아님/],
  ['결과 없는 카드의 담당을 X로 바꿀', r => r.open(A), X, /판정을 낸 적 없는 검수자가 있음/],
  ['결과 없는 카드의 담당을 비울', r => r.open(A), null, /판정을 낸 적 없는 검수자가 있음/],
];
for (const [name, open, to, refusal] of PENDING_REVIEWER) {
  test(`KDN-TODO-1145: ${name} 수 없어 Z의 changes를 정식으로 기각할 수 없다`, t => {
    const r = rig(t).begin(), key = open(r);
    r.review(X, 'pass');
    const last = [r.review(Z, 'changes'), r.review(Z, 'changes')].at(-1);
    if (to === null) r.change(key, {status: 'done'});
    assert.throws(() => r.dismiss(last), refusal);
    assert.deepEqual(r.judge(), CHANGES);
    assert.throws(() => r.change(key, {role: to}), error => LOCKED.test(error.message));
    assert.throws(() => r.dismiss(last), refusal);
    assert.deepEqual([r.card(key).role, r.judge()], [A, CHANGES]);
    r.reassign(key, to);
    r.dismiss(last);
    assert.deepEqual(r.judge(), DISMISSED, '막기 전에 바꾼 옛 카드');
  });
}

// 담당 없음은 null·빈 글자·공백으로 적힐 수 있다. 같은 담당 없음을 다른 표기로 다시 저장해도 등록 때 담당과 글자가 달라져
// pass가 낡으면 안 된다: 담당 없는 pass가 막고 있던 기각이 열린다(검수 지적 230212fc-1).
const CLI = path.resolve('src/cli.mjs');
const typedRole = role => (r, key) => {
  const args = ['card', 'update', key, '--revision', String(r.card(key).revision), '--role', role, '--note', '시험'];
  const out = spawnSync(process.execPath, [CLI, ...args],
    {env: {...process.env, KADAN_HOME: r.home, KADAN_ROLE: SUP}, encoding: 'utf8'});
  assert.equal(out.status, 0, out.stderr);
};
async function postedBlank(r, key) {
  const handler = createCenterHandler(r.home), {title, board, status, revision, scope} = r.card(key);
  const form = new URLSearchParams({key, title, board, status, revision: String(revision), scope, role: ' ',
    note: '화면 저장', token: handler.token});
  const req = Readable.from([Buffer.from(form.toString())]), out = {};
  req.method = 'POST';
  req.headers = {accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded'};
  await handler.handle(req, {writeHead(code) { out.status = code; }, end(text = '') { out.body = text; }},
    new URL('http://127.0.0.1/cards/update'));
  assert.equal(out.status, 200, out.body);
}
const BLANKS = [
  ['CLI --role ""', null, typedRole('')],
  ['CLI --role " "', null, typedRole(' ')],
  ['대시보드 공백', null, postedBlank],
  ['옛 빈 글자 카드에 null', '', (r, key) => r.change(key, {role: null})],
  ['옛 공백 카드에 빈 글자', ' ', typedRole('')],
];
for (const [name, stored, save] of BLANKS) {
  test(`KDN-TODO-1145: 담당 없는 pass에 담당 없음을 다시 저장해도 기각이 열리지 않는다 — ${name}`, async t => {
    const r = rig(t).begin(), key = r.open(null);
    if (stored !== null) r.reassign(key, stored);
    r.report(key, null, 'pass', OLD);
    r.review(X, 'pass');
    const last = [r.review(Z, 'changes'), r.review(Z, 'changes')].at(-1);
    const refusal = /담당 역할이 없는 검수 카드가 있음/;
    assert.throws(() => r.dismiss(last), refusal);
    assert.deepEqual(r.judge(), CHANGES);
    await save(r, key);
    assert.throws(() => r.dismiss(last), refusal);
    assert.deepEqual(r.judge(), CHANGES);
    assert.equal(r.card(key).role, stored, '저장된 글자 그대로');
  });
}

// ── 시드 대조: 고치기 전 판정과 지금 판정 ──
// 고치기 전 규칙(담당만 달라도 낡음)을 그대로 옮긴 사본. 구현이 돌려주는 표시(reassigned)를 쓰지 않고 따로 가린다.
function staleBefore(card) {
  const registered = card.history.find(row => row.result);
  if (!registered || registered.role === card.role) return false; // card.role은 인계를 반영한 지금 담당이다
  return !(card.runs ?? []).some(run => {
    let holder = registered.role, moved = false;
    for (const hop of run.handovers ?? []) {
      if (hop.from !== holder || Date.parse(hop.at) < Date.parse(card.result.at)) continue;
      holder = hop.to;moved = true;
    }
    return moved && holder === card.role;
  });
}

function centerOf(r) {
  const entries = readLedger(r.home), work = new WorkStore(r.home).get(r.work), cards = new CardStore(r.home);
  const center = buildCardCenter({cards: work.executions.map(link => cards.get(link.key)), entries, tree: [], runtimeKnown: false});
  return {entries, work, center};
}
const flowsOf = center => Object.fromEntries(buildReviewFlows(center.cards).map(flow => [flow.id, flow.verdict]));

// 고치기 전 판정: 담당이 바뀐 결과를 확실히 낡은 것(범위 변경)으로 바꿔 같은 판정 함수에 넣는다.
function lookBefore(r) {
  const {entries, work, center} = centerOf(r);
  let dropped = 0;
  center.cards = center.cards.map(card => {
    if (!card.result || !staleBefore(card)) return card;
    if (card.result.outcome === 'changes') dropped++;
    return {...card, scope: `${card.scope} (낡음)`};
  });
  const {result} = judgeWork({home: r.home, workKey: r.work, headSha: H, work, center, generationRows: () => entries});
  return {check: result, gate: result.startsWith('같음') ? 'pass' : 'reject', flows: flowsOf(center), dropped};
}

// 거절이던 것이 통과로 바뀐 자리: 머지 판정(check)·머지 관문(gate)·티키타카 화면(flow).
function opened(before, after) {
  const found = [];
  if (!before.check.startsWith('같음') && after.check.startsWith('같음')) found.push('check');
  if (before.gate !== 'pass' && after.gate === 'pass') found.push('gate');
  if (Object.keys(after.flows).some(id => before.flows[id] !== 'pass' && after.flows[id] === 'pass')) found.push('flow');
  return found;
}

// mulberry32: 시드가 같으면 늘 같은 순서다.
function random(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let n = Math.imul(a ^ (a >>> 15), 1 | a);
    n = (n + Math.imul(n ^ (n >>> 7), 61 | n)) ^ n;
    return ((n ^ (n >>> 14)) >>> 0) / 4294967296;
  };
}

// 시작 장면 7가지(시드 번호로 돌아가며)에 무작위 행동 3~5개를 잇는다. 담당만 바꾼 행동은 앞뒤 판정을 함께 남긴다.
// 카드의 reg는 결과를 등록한 담당, holder는 이 카드에 낸 확정 인계만 따라간 담당이다(구현의 표시를 쓰지 않는다).
function play(r, seed) {
  const next = random(seed), pick = list => list[Math.floor(next() * list.length)], roles = [A, X, Z];
  const cards = [], log = [], moves = [];
  const add = (role, outcome, sha = H, step = 'review', opts) => {
    const key = r.open(role, step, opts), card = {key, role, reg: role, holder: role, outcome, sha, step, moved: 0, hands: 0};
    if (outcome) r.report(key, role, outcome, sha);
    if (outcome && role && next() < 0.5) r.done(key, role);
    cards.push(card);
    return card;
  };
  const hand = (card, to) => {
    r.hand(card.role, to, card.key);
    if (card.holder === card.role) card.holder = to;
    card.role = to;card.hands++;log.push('인계');
  };
  const close = card => {
    card.ended = pick(['cancelled', 'superseded']);r.close(card.key, card.ended);log.push(card.ended);
  };
  const anyOutcome = () => (next() < 0.5 ? 'pass' : 'changes');
  const anySha = () => { const roll = next();return roll < 0.6 ? H : roll < 0.8 ? OLD : null; };
  const [p, q, s] = pick([[A, X, Z], [X, Z, A], [Z, A, X]]);
  const scene = ['무작위', '기각', '인계 중첩', '무담당', '커밋 없음', '기각과 미완 검수자', '닫은 작업'][seed % 7];
  if (scene === '무작위') for (let i = 0; i < 4; i++) add(pick(roles), anyOutcome(), anySha());
  if (scene === '인계 중첩') { add(p, 'changes');hand(add(p, 'pass'), q);if (next() < 0.4) hand(cards[0], pick([q, s])); }
  if (scene === '무담당') { add(null, 'changes', next() < 0.8 ? H : null);add(q, 'pass'); }
  if (scene === '커밋 없음') { add(p, 'pass');add(p, 'changes', null);add(q, 'pass'); }
  if (scene.startsWith('기각')) {
    const third = scene === '기각' ? () => add(s, anyOutcome(), anySha()) : () => (next() < 0.5 ? add(s, null) : add(s, 'pass', OLD));
    const rest = [() => add(q, 'pass'), third, () => { add(p, 'changes');r.plant(add(p, 'changes').key, p); }];
    while (rest.length) rest.splice(Math.floor(next() * rest.length), 1)[0]();
  }
  // 같은 묶음의 구현·수정 카드와 그 뒤의 검수. 구현·수정 카드도 업무에 검수로 연결되면 관문이 검수로 센다.
  if (scene === '닫은 작업') {
    const work = add(p, 'changes', H, pick(['implementation', 'fix']), {phase: 'fix'});
    add(q, 'pass', H, 'review', {rally: work.key});
    const steps = [() => { r.reassign(work.key, s);work.role = s;work.moved++;log.push('재배정'); }, () => close(work)];
    if (next() < 0.5) steps.reverse(); // 재배정한 뒤 닫기와 닫은 뒤 재배정
    for (const step of steps) step();
  } else if (next() < 0.5) {
    const step = pick(['implementation', 'fix']), phase = next() < 0.25 ? 'review' : step;
    const work = add(pick(roles), next() < 0.8 ? 'changes' : 'implemented', H, step, {phase});
    add(pick(roles), 'pass', H, 'review', {rally: work.key});
  }
  let seen = null; // 마지막 행동 뒤의 판정. 담당 변경이 이어지면 다시 쓴다.
  for (let left = 3 + Math.floor(next() * 3); left > 0; left--) {
    const blocking = cards.filter(card => card.outcome === 'changes'), roll = next();
    const card = pick(next() < 0.5 && blocking.length ? blocking : cards);
    if (roll < 0.62) {
      const to = pick([...roles, null].filter(role => role !== card.role && (role || (next() < 0.4 && !card.ended))));
      if (to === undefined) continue;
      if (to === null) { r.change(card.key, {status: 'done'});seen = null; } // 배정 상태는 담당을 비울 수 없다
      const before = seen ?? r.look();
      r.reassign(card.key, to);
      seen = r.look();
      const back = !!card.outcome && (to === card.reg || to === card.holder); // 원래 담당·확정 후임으로 되돌림
      const mixed = card.hands || cards.some(c => c !== card && c.reg === card.reg && c.hands);
      moves.push({before, after: seen, back, kind: card.outcome ?? '미등록', ended: !!card.ended,
        shape: card.reg === null ? '무담당' : mixed ? '인계 중첩' : '일반', to: to === null ? '비움' : '다른 담당',
        sha: card.sha === null ? '커밋 없음' : '커밋 있음', again: card.moved > 0, step: card.step});
      card.role = to;card.moved++;log.push(back ? '되돌림' : '재배정');
      continue;
    }
    if (card.ended) continue;
    if (roll < 0.68 && card.role) { r.send(card.key, card.role);log.push('재발령'); }
    else if (roll < 0.78 && card.role) hand(card, pick(roles.filter(role => role !== card.role)));
    else if (roll < 0.86 && card.role) { r.plant(card.key, card.role);log.push('기각'); }
    else close(card);
    seen = null;
  }
  return {scene, log, moves, cards};
}

test('시드 대조: 부모 대비, 그리고 담당만 바꾼 행동 하나의 앞뒤로 거절→통과가 없다', t => {
  const SEEDS = 420, tally = {}, moved = {}, shapes = {}, all = [], failures = [], others = {};
  const count = (table, name) => { table[name] = (table[name] ?? 0) + 1; };
  let r;
  for (let seed = 1; seed <= SEEDS; seed++) {
    // 다섯 개마다 새 홈을 쓴다: 한 홈에 쌓으면 판정마다 읽는 원장이 계속 길어진다.
    if (seed % 5 === 1) { t.mock.timers.reset();r = rig(t); }
    // 시드 하나를 한 번에 저장한다(사건마다 저장하면 대부분의 시간이 디스크 대기다).
    const {scene, log, moves, cards, before, now, check} = storageTransaction(r.home, () => {
      const played = play(r.begin(`seed-${seed}`), seed);
      return {...played, before: lookBefore(r), now: r.look(), check: r.judge()};
    });
    assert.deepEqual([now.check, now.gate], check, `시드 ${seed} merge-check와 merge-gate가 같은 검수 판정을 쓴다`);
    all.push([before.check, before.gate, Object.values(before.flows)]);
    const where = `시드 ${seed} ${scene} [${log}]`;
    // 기준 (1): 고치기 전(담당만 달라도 낡음) 대비.
    const parent = opened(before, now);
    if (parent.length) {
      const work = cards.find(card => card.step !== 'review');
      failures.push(`기준1 ${parent} ${where} ${before.check} → ${now.check} 구현·수정 카드 ${work?.step}/${work?.outcome}/${work?.ended}`);
    }
    if (!before.dropped) assert.deepEqual([now.check, now.gate, now.flows], [before.check, before.gate, before.flows], where);
    count(tally, before.check === now.check ? `그대로 ${now.gate}` : `${before.check} → ${now.check}`);
    for (const id of Object.keys(now.flows)) if (before.flows[id] !== now.flows[id]) count(tally, `화면 ${before.flows[id]} → ${now.flows[id]}`);
    // 기준 (2): 담당만 바꾼 행동 하나의 앞뒤. 되돌림은 뺀다.
    for (const move of moves) {
      const name = `${move.kind} ${move.shape} ${move.to}`;
      if (move.back) { count(shapes, '되돌림');continue; }
      if (move.before.gate === 'reject') count(moved, name);
      if (move.kind === 'changes' && move.shape !== '일반') count(shapes, move.shape);
      if (move.kind === 'changes' && move.step !== 'review') count(shapes, '구현·수정 changes');
      if (move.kind === 'changes' && move.sha === '커밋 없음') count(shapes, '커밋 없는 changes');
      if (move.again) count(shapes, '여러 번 재배정');
      if (move.ended) count(shapes, '닫은 뒤 재배정');
      const gap = opened(move.before, move.after);
      if (!gap.length) continue;
      if (move.kind === 'changes') {
        failures.push(`기준2 ${gap} ${where} ${name} ${move.sha}: ${move.before.check} → ${move.after.check}`);
      } else count(others, `${name}: ${move.before.check} → ${move.after.check}`);
    }
    for (const card of cards) if (card.ended) count(shapes, `${card.step} ${card.ended}`);
    if (cards.filter(card => card.hands).length > 1) count(shapes, '둘 다 인계');
  }
  t.diagnostic(`시드 ${SEEDS}개, 부모 대비 ${JSON.stringify(tally)}`);
  t.diagnostic(`거절 상태에서 담당만 바꾼 행동 ${JSON.stringify(moved)}`);
  t.diagnostic(`나온 장면 ${JSON.stringify(shapes)}`);
  t.diagnostic(`changes가 아닌 카드의 담당 변경으로 열린 것 ${JSON.stringify(others)}`);
  t.diagnostic(`고치기 전 판정 지문 ${createHash('sha256').update(JSON.stringify(all)).digest('hex')}`);
  for (const line of failures) t.diagnostic(line);
  // 생성기가 정한 장면을 실제로 만들었는지 먼저 본다(빈 대조를 막는다).
  for (const name of ['무담당', '인계 중첩', '둘 다 인계', '되돌림', '구현·수정 changes', '커밋 없는 changes', '여러 번 재배정',
    '닫은 뒤 재배정', 'review cancelled', 'review superseded', 'implementation cancelled', 'implementation superseded',
    'fix cancelled', 'fix superseded']) assert.ok(shapes[name] > 0, name);
  assert.ok(all.some(([result]) => result === '같음(기각 있음)') && all.some(([result]) => result === '같음'));
  assert.ok(all.some(([, , flows]) => flows.includes('pass')) && all.some(([, , flows]) => flows.includes('pending')));
  assert.equal(failures.length, 0, failures.slice(0, 5).join('\n'));
});
