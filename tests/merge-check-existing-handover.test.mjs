// 다른 검수자에게 인계(`kadan swap X --to Y --existing`)해도 서로의 판정을 덮지 못한다(TODO-065, PR 2 결과의 5번).
// 줄마다 실제 merge-check·merge-gate로 판정한다. 실제 swap 명령은 swap-turn-verdict-tmux.test.mjs에 있다.
// 불변식: 고치기 전에 거절이던 것이 통과로 바뀌는 경우는 0건이다(맨 아래 전수 대조).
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
import {setRepoPolicy} from '../src/autopilot-repo-policy.mjs';
import {judgeReviews, mergeCheck, reviewRoster} from '../src/merge-check.mjs';
import {mergeGate} from '../src/merge-gate.mjs';
import {appendDismissal, judgeDismissal, roleGenerations} from '../src/review-dismissal.mjs';
import {recordDismissal} from '../src/review-dismiss-command.mjs';

const X = 'app-검수자', Y = 'app-다른검수자', Z = 'app-셋째검수자', SUP = 'app-감독';
const H = 'a'.repeat(40), OLD = 'b'.repeat(40), GH = 'acme/app', WORK = 'app/work-1';
const FINDINGS = '# 검수\n\n## 지적\n- 1 | 중요 | src/x.mjs:10 | 내용 | 재현: 없음\n';

// 사건마다 1분씩 흐르는 가짜 시계. 역할 셋은 처음부터 떠 있다(--existing 후임의 세대가 앞 판정보다 먼저 시작한다).
function rig(t) {
  let now = Date.parse('2026-12-01T00:00:00.000Z');
  t.mock.timers.enable({apis: ['Date'], now});
  const tick = () => { now += 60_000;t.mock.timers.setTime(now);return new Date(now).toISOString(); };
  const temp = name => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), name)));
  const home = temp('kadan-existing-'), repo = temp('kadan-existing-repo-');
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  const works = new WorkStore(home), cards = new CardStore(home);
  works.create({key: WORK, title: '업무', goal: '목표', scope: '범위', acceptance: '조건', owner: SUP, repoPath: repo});
  setRepoPolicy(home, {repo: GH, deployBranch: '없음', nightMerge: '허용', by: 'test', record: () => {}});
  let pid = 100;
  const start = role =>
    appendLedger({kind: 'start', role, session: `kadan-${role}`, panePid: ++pid, by: '사람', t: tick()}, home);
  [X, Y, Z].forEach(start);
  const change = (key, patch) => {
    tick();
    cards.update(key, patch, {revision: cards.get(key).revision, by: SUP, note: '시험', manual: true});
  };
  const input = JSON.stringify({files: [{filename: 'src/a.mjs', status: 'modified'}],
    requiredChecks: [{name: 'ci', state: 'SUCCESS', bucket: 'pass'}],
    repo: {mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: true},
    pr: {url: `https://github.com/${GH}/pull/7`, number: 7, state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN', headRefOid: H, baseRefName: 'main', changedFiles: 1}});
  let count = 0;
  const r = {
    home, change, start,
    open(role) {
      const id = `exec-${++count}`;
      tick();
      const {key} = cards.create({repo: 'app', id, repoPath: repo, title: id, by: '사람',
        body: `# 검수\n\n## 읽고 시작할 것\n- ${home}/AGENTS.md — 규칙\n`});
      change(key, {status: 'assigned', scope: '범위', board: 'board', role, rallyId: `rally-${id}`,
        rallyTitle: '묶음', rallyRound: '1', rallyStep: 'review'});
      works.change(WORK, 'link', {execution: key, phase: 'review', round: 1},
        {revision: works.get(WORK).revision, by: SUP, note: '연결'});
      appendLedger({kind: 'send', role, by: SUP, taskId: key, t: tick()}, home);
      return key;
    },
    report(key, role, outcome, sha = H) {
      tick();
      const card = cards.get(key);
      fs.writeFileSync(card.resultPath, FINDINGS);
      cards.report(key, {revision: card.revision, outcome, sha, by: role});
      return key;
    },
    review: (role, outcome, sha) => r.report(r.open(role), role, outcome, sha),
    done: (key, role) => appendLedger({kind: 'done', role, by: role, taskId: key, result: 'ok', t: tick()}, home),
    hand: (from, to, ...keys) => appendLedger({kind: 'handover', phase: 'transferred',
      handoverId: `${from}-${to}-${count}`, from, to, taskIds: keys, t: tick()}, home),
    // 검증 없이 기각 기록을 심는다: 관문이 기록만 믿지 않는지 본다.
    dismissal: (key, role) => appendDismissal(home, {kind: 'review-dismiss', work: WORK, execution: key, role, sha: H,
      by: SUP, note: '', id: 'raw00001', table: {path: '/tmp/t.md', sha256: 'a'.repeat(64)},
      findings: [{id: '1', at: 'src/x.mjs:10'}], at: tick()}),
    record(key) {
      const table = path.join(home, 'table.md');
      fs.writeFileSync(table, '# 누적 판정표\n\n## 판정표\n');
      return recordDismissal(WORK, {execution: key, sha: H, finding: '1=src/x.mjs:10', table}, {home, by: SUP});
    },
    judge() {
      tick();
      const check = mergeCheck(WORK, {head: H}, {home}).result;
      return [check, mergeGate(WORK, input, {home, by: '슈퍼', deps: {origin: () => GH}}).verdict];
    },
  };
  return r;
}

const SAME = ['같음', 'pass'], CHANGES = ['같은 커밋 검수 changes', 'reject'], DISMISSED = ['같음(기각 있음)', 'pass'];
// 기각 요건을 채운 장면: role이 같은 커밋에 changes를 두 번(반박 재판정) 내고 마지막 것에 기각 기록이 있다.
const rebutted = (r, role) => {
  r.review(role, 'changes');
  const last = r.review(role, 'changes');
  r.dismissal(last, role);
  return last;
};
// [장면, 고치기 전, 지금, 하는 일]
const BLOCKED = [
  ['Y changes 뒤 X pass, X를 Y로 인계', SAME, CHANGES, r => {
    r.review(Y, 'changes');const x = r.review(X, 'pass');r.hand(X, Y, x); }],
  ['X changes 뒤 Y pass, X를 Y로 인계', SAME, CHANGES, r => {
    const x = r.review(X, 'changes');r.review(Y, 'pass');r.hand(X, Y, x); }],
  ['위와 같고 X의 카드까지 완료·닫힘', SAME, CHANGES, r => {
    const x = r.review(X, 'changes');r.review(Y, 'pass');r.hand(X, Y, x);r.done(x, Y);r.change(x, {status: 'done'}); }],
  ['X·Z를 모두 Y로 인계(Z changes 뒤 X pass)', SAME, CHANGES, r => {
    const z = r.review(Z, 'changes'), x = r.review(X, 'pass');r.hand(Z, Y, z);r.hand(X, Y, x); }],
  ['X changes가 Y에게 갔다가 Y의 pass 카드와 함께 X로 돌아옴', SAME, CHANGES, r => {
    r.review(X, 'changes');const c = r.open(X);r.hand(X, Y, c);r.report(c, Y, 'pass');r.hand(Y, X, c); }],
  ['보통 인계: 선임 changes가 완료 전에 넘어간 뒤 후임이 새 카드로 pass', SAME, CHANGES, r => {
    const x = r.review(X, 'changes');r.hand(X, 'app-검수자-2', x);r.review('app-검수자-2', 'pass'); }],
  ['기각: X changes가 먼저 뜬 Y로 인계되고 Y changes에 기각 기록', DISMISSED, CHANGES, r => {
    r.review(Z, 'pass');const x = r.review(X, 'changes');r.hand(X, Y, x);r.dismissal(r.review(Y, 'changes'), Y); }],
  ['기각: Z를 기각했지만 Y의 미해결 changes를 넘겨받은 X pass가 가림', DISMISSED, CHANGES, r => {
    r.review(Y, 'changes');const x = r.review(X, 'pass');rebutted(r, Z);r.hand(X, Y, x); }],
  ['기각: pass를 낸 선임의 보통 인계 뒤, 후임이 changes 두 번(기각 기록), 다른 검수자 pass', DISMISSED, CHANGES, r => {
    const x = r.review(X, 'pass'), heir = 'app-검수자-2';
    r.review(Z, 'pass');r.start(heir);r.hand(X, heir, x);rebutted(r, heir); }],
  ['기각: pass를 낸 X를 Y로 인계, Y가 changes 두 번(기각 기록), 다른 검수자 pass', DISMISSED, CHANGES, r => {
    const x = r.review(X, 'pass');r.review(Z, 'pass');r.hand(X, Y, x);rebutted(r, Y); }],
  ['기각: 커밋 기록 없는 X changes가 넘어간 Y가 pass, 제3자 정상 기각', DISMISSED, CHANGES, r => {
    const x = r.review(X, 'changes', null);r.hand(X, Y, x);r.review(Y, 'pass');rebutted(r, Z); }],
  ['기각: Y pass 뒤 X changes 두 번과 기각 기록이 함께 Y로 넘어감, 다른 검수자 pass', DISMISSED, CHANGES, r => {
    r.review(Z, 'pass');r.review(Y, 'pass');
    const a = r.review(X, 'changes'), b = r.review(X, 'changes');r.dismissal(b, X);r.hand(X, Y, a, b); }],
];
const KEPT_REJECT = [
  ['특별 점검 1: X changes 완료 뒤 새 카드 pass, 보통 인계', CHANGES, r => {
    r.done(r.review(X, 'changes'), X);const x = r.review(X, 'pass');r.hand(X, 'app-검수자-2', x); }],
  ['특별 점검 2: 넘겨받은 X pass를 빼면 Y 혼자 changes(기각 기록)', CHANGES, r => {
    const x = r.review(X, 'pass');r.hand(X, Y, x);rebutted(r, Y); }],
  ['특별 점검 2 변형: 인계가 기각 기록 뒤', CHANGES, r => {
    const x = r.review(X, 'pass');rebutted(r, Y);r.hand(X, Y, x); }],
  ['넘겨받은 changes에 기각 기록', CHANGES, r => {
    r.review(Z, 'pass');const x = rebutted(r, X);r.hand(X, Y, x); }],
  ['Y pass 뒤 X changes, X를 Y로 인계', CHANGES, r => {
    r.review(Y, 'pass');const x = r.review(X, 'changes');r.hand(X, Y, x); }],
];
const KEPT_PASS = [
  ['같은 검수자가 새 카드로 changes 뒤 pass', SAME, r => { r.review(X, 'changes');r.review(X, 'pass'); }],
  ['재검수 라운드: 옛 커밋 changes 뒤 지금 커밋 pass', SAME, r => { r.review(X, 'changes', OLD);r.review(X, 'pass'); }],
  ['재검수 라운드: 옛 커밋 changes가 보통 인계된 뒤 후임이 지금 커밋 pass', SAME, r => {
    const x = r.review(X, 'changes', OLD);r.hand(X, 'app-검수자-2', x);r.review('app-검수자-2', 'pass'); }],
  ['검수자 셋 전원 pass', SAME, r => { for (const role of [X, Y, Z]) r.review(role, 'pass'); }],
  ['검수자 셋 전원 pass, X를 Y로 인계', SAME, r => {
    const x = r.review(X, 'pass');r.review(Y, 'pass');r.review(Z, 'pass');r.hand(X, Y, x); }],
  ['유일한 pass 검수자의 보통 인계', SAME, r => { const x = r.review(X, 'pass');r.hand(X, 'app-검수자-2', x); }],
  ['X의 changes·pass 카드가 함께 넘어감', SAME, r => {
    const a = r.review(X, 'changes'), b = r.review(X, 'pass');r.hand(X, Y, a, b); }],
  ['Y changes 뒤, 넘겨받은 빈 카드에 Y가 직접 pass 등록', SAME, r => {
    r.review(Y, 'changes');const x = r.open(X);r.hand(X, Y, x);r.report(x, Y, 'pass'); }],
  ['넘겨받은 changes를 대체(superseded)한 뒤 Y pass', SAME, r => {
    const x = r.review(X, 'changes'), y = r.review(Y, 'pass');r.hand(X, Y, x);
    r.change(x, {status: 'superseded', replacedBy: y}); }],
  ['정상 기각', DISMISSED, r => { r.review(X, 'pass');rebutted(r, Z); }],
  ['정상 기각 + pass 검수자의 보통 인계', DISMISSED, r => {
    const x = r.review(X, 'pass');rebutted(r, Z);r.hand(X, 'app-검수자-2', x); }],
  ['정상 기각 + pass 검수자를 다른 pass 검수자에게 인계', DISMISSED, r => {
    const x = r.review(X, 'pass');r.review(Y, 'pass');rebutted(r, Z);r.hand(X, Y, x); }],
  ['정상 기각 + 옛 커밋 changes가 넘어간 후임이 지금 커밋 pass', DISMISSED, r => {
    const x = r.review(X, 'changes', OLD);r.hand(X, Y, x);r.review(Y, 'pass');rebutted(r, Z); }],
];
for (const [name, before, now, act] of BLOCKED) {
  test(`통과→거절 ${name} | 고치기 전 ${before[0]}`, t => { const r = rig(t);act(r);assert.deepEqual(r.judge(), now); });
}
for (const [kind, rows] of [['거절 유지', KEPT_REJECT], ['통과 유지', KEPT_PASS]]) for (const [name, both, act] of rows) {
  test(`${kind} ${name}`, t => { const r = rig(t);act(r);assert.deepEqual(r.judge(), both); });
}

test('기각 기록 명령도 넘겨받은 changes를 후임의 앞 판정으로 세지 않고, 기록을 남기지 않는다', t => {
  const r = rig(t);
  r.review(Z, 'pass');const x = r.review(X, 'changes');r.hand(X, Y, x);
  const last = r.review(Y, 'changes');
  assert.throws(() => r.record(last), /담당 역할이 없는 검수 카드가 있음/);
});

// ── 전수 대조: 고치기 전 판정은 새 칸(reportedRole)을 지운 입력의 판정과 같다 ──
test('거절→통과 0건: 판정 1~4장의 담당·등록 담당·판정·커밋 조합 전부에서 새 통과면 옛 통과다', () => {
  const kinds = [];
  for (const role of [X, Y]) for (const reportedRole of [X, Y, Z]) {
    for (const outcome of ['pass', 'changes']) for (const sha of [H, OLD]) {
      kinds.push({role, outcome, sha, ...(reportedRole === role ? {} : {reportedRole})});
    }
  }
  const plain = ({reportedRole, ...review}) => review;
  let total = 0, closed = 0;
  const walk = picked => {
    if (picked.length) {
      const reviews = picked.map((kind, i) => ({...kind, key: `app/c${i}`}));
      const now = judgeReviews(reviews, H).result, before = judgeReviews(reviews.map(plain), H).result;
      total++;
      if (now !== before) { closed++;assert.deepEqual([before, now], ['같음', '같은 커밋 검수 changes']); }
    }
    if (picked.length < 4) for (const kind of kinds) walk([...picked, kind]);
  };
  walk([]);
  assert.equal(total, 24 + 24 ** 2 + 24 ** 3 + 24 ** 4);
  assert.ok(closed > 0);
});

test('거절→통과 0건: 기각 명단은 고치기 전과 같거나, 다르면 반드시 거절된다(검수 2~3장 조합)', () => {
  const at = i => new Date(Date.parse('2026-12-01T01:00:00.000Z') + i * 60_000).toISOString();
  // 발령은 직전 결과 뒤, 등록은 그 뒤다. 반박 증명이 가장 쉽게 서는 시각이다.
  const card = ({role, reporter, outcome, sha}, i) => ({key: `app/c${i}`, role, rallyStep: 'review',
    displayState: 'done', scope: '범위', repoPath: '/r', result: {outcome, at: at(i * 10 + 5), reviewedSha: sha},
    history: [{role: reporter, scope: '범위', repoPath: '/r', result: {outcome, at: at(i * 10 + 5)}, at: at(i * 10 + 5)}],
    runs: [{role, executionKey: `app/c${i}`, taskConnection: {state: 'resolved'},
      sentAt: at(i * 10), firstSentAt: at(i * 10),
      ...(reporter === role ? {} : {inheritedFrom: reporter, handovers: [{from: reporter, to: role, at: at(900)}]})}]});
  const generations = roleGenerations([X, Y, Z].map((role, i) =>
    ({kind: 'start', role, session: `kadan-${role}`, panePid: 100 + i, t: at(-10)})));
  const kinds = [];
  for (const [role, reporter] of [[X, X], [Y, Y], [Y, X], [Y, Z], [Z, Z]]) for (const outcome of ['pass', 'changes']) {
    for (const sha of [H, OLD, null]) kinds.push({role, reporter, outcome, sha});
  }
  let total = 0, changed = 0, accepted = 0;
  const walk = picked => {
    if (picked.length > 1) {
      const cards = picked.map(card), byKey = new Map(cards.map(c => [c.key, c]));
      const roster = reviewRoster({executions: cards.map(c => ({key: c.key, phase: 'review'}))}, byKey);
      // 고치기 전 명단: 담당은 지금 담당, 판정은 등록한 그대로.
      const before = cards.map((c, index) => ({key: c.key, role: c.role, outcome: c.result.outcome,
        sha: c.result.reviewedSha, at: c.result.at, sentAt: c.runs[0].firstSentAt, index}));
      const bare = roster.map(({reportedRole, ...entry}) => entry);
      const records = cards.map(c => ({execution: c.key, sha: H, by: SUP, at: at(999),
        findings: [{id: '1', at: 'src/x.mjs:10'}], table: {path: '/tmp/t.md', sha256: 'a'.repeat(64)}}));
      const ok = judgeDismissal({roster, head: H, records, readBody: () => FINDINGS, generations}).ok;
      total++;
      if (ok) accepted++;
      if (JSON.stringify(bare) !== JSON.stringify(before)) {
        changed++;
        assert.equal(ok, false, JSON.stringify(picked));
      }
    }
    if (picked.length < 3) for (const kind of kinds) walk([...picked, kind]);
  };
  walk([]);
  assert.ok(total === 30 ** 2 + 30 ** 3 && changed > 0 && accepted > 0, `${total} ${changed} ${accepted}`);
});
