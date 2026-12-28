// 검수 커밋(SHA) 없는 changes가 머지 판정에서 말없이 빠지지 않는다(발견 목록 12-26 F07, TODO-1020).
// 줄마다 실제 카드·업무 저장소에 등록하고 merge-check·merge-gate로 판정한다.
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
import {appendLedger} from '../src/ledger.mjs';
import {setRepoPolicy} from '../src/autopilot-repo-policy.mjs';
import {formatMergeCheck, judgeReviews, mergeCheck} from '../src/merge-check.mjs';
import {mergeGate} from '../src/merge-gate.mjs';
import {appendDismissal} from '../src/review-dismissal.mjs';

const X = 'app-검수자', Y = 'app-다른검수자', Z = 'app-셋째검수자', SUP = 'app-감독';
const WORK = 'app/work-1', GH = 'acme/app';
const H = 'a'.repeat(40), OLD = 'b'.repeat(40), OTHER = 'c'.repeat(40), NONE = null;
const FINDINGS = '# 검수\n\n## 지적\n- 1 | 중요 | src/x.mjs:10 | 내용 | 재현: 없음\n';

// 사건마다 1분씩 흐르는 가짜 시계. 역할 셋은 처음부터 떠 있다.
function rig(t) {
  let now = Date.parse('2026-12-01T00:00:00.000Z');
  t.mock.timers.enable({apis: ['Date'], now});
  const tick = () => { now += 60_000; t.mock.timers.setTime(now); return new Date(now).toISOString(); };
  const temp = name => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), name)));
  const home = temp('kadan-nosha-'), repo = temp('kadan-nosha-repo-');
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  const works = new WorkStore(home), cards = new CardStore(home);
  works.create({key: WORK, title: '업무', goal: '목표', scope: '범위', acceptance: '조건', owner: SUP, repoPath: repo});
  setRepoPolicy(home, {repo: GH, deployBranch: '없음', nightMerge: '허용', by: 'test', record: () => {}});
  [X, Y, Z].forEach((role, i) =>
    appendLedger({kind: 'start', role, session: `kadan-${role}`, panePid: 100 + i, by: '사람', t: tick()}, home));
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
    change,
    // role이 null이면 담당 없이 등록만 한 카드다.
    review(role, outcome, sha = H) {
      const id = `exec-${++count}`;
      tick();
      const {key} = cards.create({repo: 'app', id, repoPath: repo, title: id, by: '사람',
        body: `# 검수\n\n## 읽고 시작할 것\n- ${home}/AGENTS.md — 규칙\n`});
      if (role) {
        change(key, {status: 'assigned', scope: '범위', board: 'board', role, rallyId: `rally-${id}`,
          rallyTitle: '묶음', rallyRound: '1', rallyStep: 'review'});
      }
      works.change(WORK, 'link', {execution: key, phase: 'review', round: 1},
        {revision: works.get(WORK).revision, by: SUP, note: '연결'});
      if (role) appendLedger({kind: 'send', role, by: SUP, taskId: key, t: tick()}, home);
      tick();
      const card = cards.get(key);
      fs.writeFileSync(card.resultPath, FINDINGS);
      cards.report(key, {revision: card.revision, outcome, sha, by: role ?? '사람'});
      return key;
    },
    hand(from, to, key) {
      appendLedger({kind: 'handover', phase: 'transferred',
        handoverId: `${from}-${to}-${count}`, from, to, taskIds: [key], t: tick()}, home);
      return key;
    },
    // 기각 요건을 채운 장면: 같은 커밋에 changes를 두 번 내고 마지막 것에 기각 기록이 있다.
    dismissed(role) {
      r.review(role, 'changes');
      const key = r.review(role, 'changes');
      appendDismissal(home, {kind: 'review-dismiss', work: WORK, execution: key, role, sha: H,
        by: SUP, note: '', id: 'raw00001', table: {path: '/tmp/t.md', sha256: 'a'.repeat(64)},
        findings: [{id: '1', at: 'src/x.mjs:10'}], at: tick()});
    },
    check: () => mergeCheck(WORK, {head: H}, {home}),
    judge: () => [r.check().result,
      mergeGate(WORK, input, {home, by: '슈퍼', deps: {origin: () => GH}}).verdict],
  };
  return r;
}

const SAME = ['같음', 'pass'], NO_SHA = ['검수 SHA 없음', 'reject'];
const CHANGES = ['같은 커밋 검수 changes', 'reject'], DISMISSED = ['같음(기각 있음)', 'pass'];

// 고치기 전에는 모두 같음·pass였다. act는 원인인 SHA 없는 changes 카드의 키를 돌려준다.
const BLOCKED = [
  ['같은 검수자', r => { r.review(X, 'pass'); return r.review(X, 'changes', NONE); }],
  ['다른 검수자', r => { r.review(X, 'pass'); return r.review(Y, 'changes', NONE); }],
  ['담당 없는 카드', r => { r.review(X, 'pass'); return r.review(null, 'changes', NONE); }],
  ['인계받은 검수자', r => { r.review(X, 'pass'); return r.hand(X, Y, r.review(X, 'changes', NONE)); }],
  ['자기 pass를 뒤집은 뒤 다른 검수자가 pass', r => {
    r.review(X, 'pass'); const cause = r.review(X, 'changes', NONE); r.review(Y, 'pass'); return cause; }],
  ['위에서 뒤집은 changes가 Y로 인계돼도 등록한 담당으로 가른다', r => {
    r.review(X, 'pass'); const cause = r.review(X, 'changes', NONE);
    r.hand(X, Y, cause); r.review(Y, 'pass'); return cause; }],
  ['여러 PR: 앞 PR pass 뒤, 뒤 PR의 1라운드 changes', r => {
    r.review(X, 'changes', NONE); r.review(X, 'pass'); return r.review(Y, 'changes', NONE); }],
  ['여러 PR: 뒤 PR이 자기 head에 pass를 받은 뒤에도', r => {
    r.review(X, 'pass'); const cause = r.review(Y, 'changes', NONE); r.review(Y, 'pass', OTHER); return cause; }],
];
for (const [name, act] of BLOCKED) {
  test(`통과→거절, 원인 카드를 보인다 | pass 뒤 SHA 없는 changes: ${name}`, t => {
    const r = rig(t), cause = act(r);
    assert.deepEqual(r.judge(), NO_SHA);
    const shown = r.check();
    assert.equal(shown.review.key, cause);
    assert.ok(formatMergeCheck(shown).split('\n').includes(`검수 실행: ${cause} (SHA 출처: 없음)`));
  });
}

// [장면, 고치기 전과 지금이 같은 판정, 하는 일]
const KEPT = [
  ['단독 검수자: 1라운드 changes 뒤 새 head pass', SAME, r => {
    r.review(X, 'changes', NONE); r.review(X, 'pass'); }],
  ['검수자 둘: 1라운드 changes 뒤 새 head에 전원 pass', SAME, r => {
    r.review(X, 'changes', NONE); r.review(Y, 'changes', NONE); r.review(X, 'pass'); r.review(Y, 'pass'); }],
  ['늦게 온 다른 검수자의 changes 뒤 그 검수자가 새 head pass', SAME, r => {
    r.review(X, 'pass'); r.review(Y, 'changes', NONE); r.review(Y, 'pass'); }],
  ['교대한 새 검수자가 새 head에 pass', SAME, r => { r.review(X, 'changes', NONE); r.review(Y, 'pass'); }],
  ['인계 뒤 새 검수자가 새 head에 pass', SAME, r => {
    r.hand(X, Y, r.review(X, 'changes', NONE)); r.review(Y, 'pass'); }],
  ['superseded된 changes', SAME, r => {
    const pass = r.review(X, 'pass'), old = r.review(X, 'changes', NONE);
    r.change(old, {status: 'superseded', replacedBy: pass}); }],
  ['cancelled된 changes', SAME, r => {
    r.review(X, 'pass'); r.change(r.review(X, 'changes', NONE), {status: 'cancelled'}); }],
  ['여러 PR: 뒤 PR의 changes에 SHA가 있음', SAME, r => { r.review(X, 'pass'); r.review(Y, 'changes', OTHER); }],
  ['푸는 길: H에 pass가 없던 Y의 changes는 X의 새 pass로 풀림', SAME, r => {
    r.review(X, 'pass'); r.review(Y, 'changes', NONE); r.review(X, 'pass'); }],
  ['푸는 길: H에 pass가 없던 Y의 changes는 셋째 검수자의 pass로도 풀림', SAME, r => {
    r.review(X, 'pass'); r.review(Y, 'changes', NONE); r.review(Z, 'pass'); }],
  ['푸는 길: pass를 뒤집은 X의 changes는 X 본인의 새 pass로 풀림', SAME, r => {
    r.review(X, 'pass'); r.review(X, 'changes', NONE); r.review(Y, 'pass'); r.review(X, 'pass'); }],
  ['SHA 있는 changes는 전처럼 거절', CHANGES, r => { r.review(X, 'pass'); r.review(Y, 'changes'); }],
  ['SHA 있는 changes와 없는 changes가 함께면 전처럼 거절', CHANGES, r => {
    r.review(X, 'pass'); r.review(Y, 'changes'); r.review(X, 'changes', NONE); }],
  ['정상 기각', DISMISSED, r => { r.review(X, 'pass'); r.dismissed(Z); }],
  ['정상 기각: 1라운드 changes가 SHA 없음', DISMISSED, r => {
    r.review(X, 'changes', NONE); r.review(X, 'pass'); r.dismissed(Z); }],
  ...[[X, 'pass를 낸 검수자'], [Y, '새 검수자'], [Z, '기각된 검수자'], [null, '담당 없는 카드']].map(([role, who]) =>
    [`기각 뒤 SHA 없는 changes 추가: ${who}`, CHANGES, r => {
      r.review(X, 'pass'); r.dismissed(Z); r.review(role, 'changes', NONE); }]),
];
for (const [name, both, act] of KEPT) {
  test(`전과 같은 판정 | ${name}`, t => { const r = rig(t); act(r); assert.deepEqual(r.judge(), both); });
}

// ── 전수 대조: 고치기 전 판정은 SHA 없는 changes를 아예 세지 않았으므로, 그 줄을 뺀 입력의 판정과 같다 ──
const who = review => review.reportedRole ?? review.role;
// 감독이 정한 규칙을 구현과 따로 적은 것. 목록은 최근 것부터다.
const mustBlock = reviews => reviews.some((c, at) => {
  if (c.outcome !== 'changes' || c.sha) return false;
  const passes = reviews.map((r, i) => ({r, i})).filter(({r}) => r.outcome === 'pass' && r.sha === H);
  if (!passes.some(({i}) => i < at)) return true;
  const own = passes.filter(({r}) => who(c) && who(r) === who(c));
  return own.length > 0 && !own.some(({i}) => i < at);
});
const kindsOf = (people, shas) => people.flatMap(person => ['pass', 'changes'].flatMap(outcome =>
  shas.map(sha => ({...person, outcome, sha}))));
const PEOPLE = [{role: null}, ...[X, Y].flatMap(role => [X, Y, Z].map(reportedRole =>
  (reportedRole === role ? {role} : {role, reportedRole})))];
const CASES = [
  ['검수 1~3장, 담당·등록 담당·판정·커밋(H·OLD·없음) 전부', kindsOf(PEOPLE, [H, OLD, NONE]), 3],
  ['검수 1~4장, 담당 없음·X·Y·인계받은 Y와 커밋(H·없음)',
    kindsOf([{role: null}, {role: X}, {role: Y}, {role: Y, reportedRole: X}], [H, NONE]), 4],
];
for (const [name, kinds, size] of CASES) {
  test(`거절→통과 0건: ${name}`, () => {
    let total = 0, closed = 0, opened = 0;
    const walk = picked => {
      if (picked.length) {
        const reviews = picked.map((kind, i) => ({...kind, key: `app/c${i}`}));
        const now = judgeReviews(reviews, H).result;
        const before = judgeReviews(reviews.filter(r => r.outcome === 'pass' || r.sha), H).result;
        const expected = before === '같음' && mustBlock(reviews) ? '검수 SHA 없음' : before;
        total++;
        if (now !== expected) assert.fail(`${JSON.stringify(picked)}: ${now}, 기대 ${expected}`);
        if (before === '같음' && now !== '같음') closed++;
        if (before !== '같음' && now === '같음') opened++;
      }
      if (picked.length < size) for (const kind of kinds) walk([...picked, kind]);
    };
    walk([]);
    assert.equal(total, Array.from({length: size}, (_, i) => kinds.length ** (i + 1)).reduce((a, b) => a + b));
    assert.equal(opened, 0);
    assert.ok(closed > 0);
  });
}
