// 같은 검수자가 같은 커밋에 pass를 낸 뒤 exception(검수 중단)을 내면 앞의 pass를 세지 않는다(TODO-067).
// 커밋을 적지 않은 exception은 어느 커밋을 본 것인지 모르므로 앞서 낸 pass를 커밋과 상관없이 모두 세지 않는다(KDN-TODO-1184).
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
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {buildCardCenter} from '../src/card-center.mjs';
import {judgeHead, mergeLineInfo, reviewsOfWork} from '../src/dashboard/autopilot-view.mjs';
import {setRepoPolicy} from '../src/autopilot-repo-policy.mjs';
import {formatMergeCheck, judgeReviews, latestPassReview, mergeCheck, reviewRoster} from '../src/merge-check.mjs';
import {mergeGate} from '../src/merge-gate.mjs';
import {appendDismissal, judgeDismissal, roleGenerations} from '../src/review-dismissal.mjs';

const X = 'app-검수자', Y = 'app-다른검수자', Z = 'app-셋째검수자', SUP = 'app-감독';
const WORK = 'app/work-1', GH = 'acme/app';
const H = 'a'.repeat(40), OLD = 'b'.repeat(40), NONE = null;
const FINDINGS = '# 검수\n\n## 지적\n- 1 | 중요 | src/x.mjs:10 | 내용 | 재현: 없음\n';

// 사건마다 1분씩 흐르는 가짜 시계. 역할 셋은 처음부터 떠 있다.
function rig(t) {
  let now = Date.parse('2026-12-01T00:00:00.000Z');
  t.mock.timers.enable({apis: ['Date'], now});
  const tick = () => { now += 60_000; t.mock.timers.setTime(now); return new Date(now).toISOString(); };
  const temp = name => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), name)));
  const home = temp('kadan-withdrawn-'), repo = temp('kadan-withdrawn-repo-');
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
    open(role) {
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
    hand: (from, to, ...keys) => appendLedger({kind: 'handover', phase: 'transferred',
      handoverId: `${from}-${to}-${count}`, from, to, taskIds: keys, t: tick()}, home),
    // 기각 요건을 채운 장면: 같은 커밋에 changes를 두 번 내고 마지막 것에 기각 기록이 있다.
    dismissed(role) {
      r.review(role, 'changes');
      const key = r.review(role, 'changes');
      appendDismissal(home, {kind: 'review-dismiss', work: WORK, execution: key, role, sha: H,
        by: SUP, note: '', id: 'raw00001', table: {path: '/tmp/t.md', sha256: 'a'.repeat(64)},
        findings: [{id: '1', at: 'src/x.mjs:10'}], at: tick()});
    },
    check: () => mergeCheck(WORK, {head: H}, {home}),
    latest: () => latestPassReview(home, works.get(WORK)),
    // 대시보드의 머지 요청 줄: [기각을 보기 전 판정, 줄에 보이는 판정].
    screen() {
      const entries = readLedger(home);
      const center = buildCardCenter({cards: new CardStore(home).list(), entries, tree: [], runtimeKnown: false});
      const line = mergeLineInfo({center, entries, ledgerLines: entries.length, decisions: [], home,
        registeredWorks: works.list()}, {id: 'd', work: WORK, question: `PR head: ${H}`, at: new Date(now).toISOString()});
      return [judgeHead(reviewsOfWork(center, works.get(WORK)), H), line.match];
    },
    judge: () => [r.check().result,
      mergeGate(WORK, input, {home, by: '슈퍼', deps: {origin: () => GH}}).verdict],
  };
  return r;
}

const SAME = ['같음', 'pass'], NO_PASS = ['검수 pass 없음', 'reject'], OTHER = ['다름', 'reject'];
const CHANGES = ['같은 커밋 검수 changes', 'reject'], NO_SHA = ['검수 SHA 없음', 'reject'];
const DISMISSED = ['같음(기각 있음)', 'pass'];

// [장면, 고치기 전, 지금, 하는 일]
const CLOSED = [
  ['표 1행: 단독 검수자 pass 뒤 exception', SAME, NO_PASS, r => { r.review(X, 'pass'); r.review(X, 'exception'); }],
  ['표 2행: 옛 커밋 pass만 남는다', SAME, OTHER, r => {
    r.review(X, 'pass', OLD); r.review(X, 'pass'); r.review(X, 'exception'); }],
  ['표 6행: 무효가 된 pass가 앞 changes를 더 가리지 못한다', SAME, CHANGES, r => {
    r.review(X, 'changes'); r.review(X, 'pass'); r.review(X, 'exception'); r.review(Y, 'pass'); }],
  ['표 8행 변형: 먼저 연결된 실행이 더 늦게 exception을 낸다', DISMISSED, CHANGES, r => {
    const early = r.open(X); r.review(X, 'pass'); r.dismissed(Y); r.report(early, X, 'exception'); }],
  ['앞서 낸 pass가 여럿이면 모두 무효', SAME, NO_PASS, r => {
    r.review(X, 'pass'); r.review(X, 'pass'); r.review(X, 'exception'); }],
  ['짧은 커밋으로 적은 exception', SAME, NO_PASS, r => {
    r.review(X, 'pass'); r.review(X, 'exception', H.slice(0, 12)); }],
  ['무효가 된 pass가 가리던 자기 changes는 앞선 기각 기록으로 풀리지 않는다', SAME, CHANGES, r => {
    const early = r.open(X), later = r.open(X);
    r.review(Y, 'pass'); r.dismissed(X); r.report(early, X, 'pass'); r.report(later, X, 'exception'); }],
  ['pass와 exception 카드가 함께 넘어감', SAME, NO_PASS, r => {
    const a = r.review(X, 'pass'), b = r.review(X, 'exception'); r.hand(X, Y, a, b); }],
  // 아래는 커밋을 적지 않은 exception이다.
  ['커밋 없는 exception: 단독 검수자', SAME, NO_PASS, r => { r.review(X, 'pass'); r.review(X, 'exception', NONE); }],
  ['커밋 없는 exception: 옛 커밋 pass도 남지 않는다', SAME, NO_PASS, r => {
    r.review(X, 'pass', OLD); r.review(X, 'pass'); r.review(X, 'exception', NONE); }],
  ['커밋 없는 exception: 다른 검수자에게는 옛 커밋 pass만 있다', SAME, OTHER, r => {
    r.review(Y, 'pass', OLD); r.review(X, 'pass'); r.review(X, 'exception', NONE); }],
  ['커밋 없는 exception: 무효가 된 pass가 앞 changes를 더 가리지 못한다', SAME, CHANGES, r => {
    r.review(X, 'changes'); r.review(X, 'pass'); r.review(X, 'exception', NONE); r.review(Y, 'pass'); }],
  ['커밋 없는 exception: 기각에 필요한 다른 검수자의 pass가 무효', DISMISSED, CHANGES, r => {
    const early = r.open(X); r.review(X, 'pass'); r.dismissed(Y); r.report(early, X, 'exception', NONE); }],
  ['커밋 없는 exception: pass와 함께 넘어감', SAME, NO_PASS, r => {
    const a = r.review(X, 'pass'), b = r.review(X, 'exception', NONE); r.hand(X, Y, a, b); }],
];
for (const [name, before, now, act] of CLOSED) {
  test(`통과→거절 ${name} | 고치기 전 ${before[0]}`, t => {
    const r = rig(t); act(r);
    assert.deepEqual(r.judge(), now);
  });
}

const KEPT = [
  ['표 3행: exception 뒤 다시 낸 pass', SAME, r => {
    r.review(X, 'pass'); r.review(X, 'exception'); r.review(X, 'pass'); }],
  ['표 4행: 다른 검수자의 pass', SAME, r => {
    r.review(Y, 'pass'); r.review(X, 'pass'); r.review(X, 'exception'); }],
  ['표 5행: changes는 exception으로 지워지지 않는다', CHANGES, r => {
    r.review(X, 'changes'); r.review(X, 'exception'); r.review(Y, 'pass'); }],
  ['표 7행: 다른 커밋의 exception', SAME, r => { r.review(X, 'pass'); r.review(X, 'exception', OLD); }],
  ['표 8행: 기각에 필요한 다른 검수자의 pass가 무효', CHANGES, r => {
    r.review(X, 'pass'); r.dismissed(Y); r.review(X, 'exception'); }],
  ['다른 검수자의 exception', SAME, r => { r.review(X, 'pass'); r.review(Y, 'exception'); }],
  ['담당 없는 카드끼리는 묶지 않는다', SAME, r => { r.review(null, 'pass'); r.review(null, 'exception'); }],
  ['넘겨받은 pass는 후임 자신의 exception과 묶지 않는다', SAME, r => {
    r.hand(X, Y, r.review(X, 'pass')); r.review(Y, 'exception'); }],
  ['취소된 exception', SAME, r => { r.review(X, 'pass'); r.change(r.review(X, 'exception'), {status: 'cancelled'}); }],
  ['정상 기각', DISMISSED, r => { r.review(X, 'pass'); r.dismissed(Y); }],
  ['정상 기각: exception 뒤 다시 낸 pass', DISMISSED, r => {
    r.review(X, 'pass'); r.review(X, 'exception'); r.review(X, 'pass'); r.dismissed(Y); }],
  ['커밋 없는 exception 뒤 다시 낸 pass', SAME, r => {
    r.review(X, 'pass'); r.review(X, 'exception', NONE); r.review(X, 'pass'); }],
  ['커밋 없는 exception: 다른 검수자의 pass', SAME, r => {
    r.review(Y, 'pass'); r.review(X, 'pass'); r.review(X, 'exception', NONE); }],
  ['커밋 없는 exception: changes는 지워지지 않는다', CHANGES, r => {
    r.review(X, 'changes'); r.review(X, 'exception', NONE); r.review(Y, 'pass'); }],
  ['커밋 없는 exception: 담당 없는 카드끼리는 묶지 않는다', SAME, r => {
    r.review(null, 'pass'); r.review(null, 'exception', NONE); }],
  ['커밋 없는 exception: 넘겨받은 pass는 후임 자신의 exception과 묶지 않는다', SAME, r => {
    r.hand(X, Y, r.review(X, 'pass')); r.review(Y, 'exception', NONE); }],
  ['커밋 없는 exception이 취소됨', SAME, r => {
    r.review(X, 'pass'); r.change(r.review(X, 'exception', NONE), {status: 'cancelled'}); }],
  // 무효가 된 pass를 목록에서 빼기만 하면 아래 둘은 거절에서 통과로 바뀐다.
  ['커밋 없는 changes: 뒤집힌 pass가 exception으로 무효여도 막는다', NO_SHA, r => {
    r.review(X, 'pass'); r.review(X, 'exception'); r.review(X, 'changes', NONE); r.review(Y, 'pass'); }],
  ['기각: 다른 검수자의 최신 판정이 옛 커밋이면 그 pass가 무효여도 앞 pass로 돌아가지 않는다', CHANGES, r => {
    const early = r.open(X), later = r.open(X);
    r.review(X, 'pass'); r.report(early, X, 'pass', OLD); r.report(later, X, 'exception', OLD); r.dismissed(Y); }],
];
for (const [name, both, act] of KEPT) {
  test(`전과 같은 판정 ${name}`, t => { const r = rig(t); act(r); assert.deepEqual(r.judge(), both); });
}

test('표 9행: latestPassReview는 무효가 된 pass를 돌려주지 않고, 다시 낸 pass는 돌려준다', t => {
  const r = rig(t);
  const pass = r.review(X, 'pass');
  assert.equal(r.latest().key, pass);
  r.review(X, 'exception');
  assert.equal(r.latest(), null);
  const again = r.review(X, 'pass');
  assert.equal(r.latest().key, again);
  r.review(X, 'exception', NONE);
  assert.equal(r.latest(), null, '커밋 없는 exception');
});

test('대시보드와 관문이 같은 판정: pass → 커밋 없는 exception → --sha를 적은 pass', t => {
  const r = rig(t), all = () => [...r.judge(), ...r.screen()];
  r.review(X, 'pass');
  assert.deepEqual(all(), [...SAME, '같음', '같음']);
  r.review(X, 'exception', NONE);
  assert.deepEqual(all(), [...NO_PASS, '검수 pass 없음', '검수 pass 없음']);
  r.review(X, 'pass');
  assert.deepEqual(all(), [...SAME, '같음', '같음']);
});

test('대시보드와 관문이 같은 판정: 커밋 없는 exception이 기각 길을 닫고, --sha를 적은 pass가 다시 연다', t => {
  const r = rig(t), all = () => [...r.judge(), ...r.screen()], RAW = '같은 커밋 검수 changes';
  const early = r.open(X);
  r.review(X, 'pass'); r.dismissed(Y);
  assert.deepEqual(all(), [...DISMISSED, RAW, '같음(기각 있음)']);
  r.report(early, X, 'exception', NONE);
  assert.deepEqual(all(), [...CHANGES, RAW, RAW]);
  r.review(X, 'pass');
  assert.deepEqual(all(), [...DISMISSED, RAW, '같음(기각 있음)']);
});

test('안내 줄: 이 head의 pass가 빠져 막혔을 때만 그 카드와 푸는 방법을 보인다', t => {
  const r = rig(t), hint = () => formatMergeCheck(r.check()).split('\n').filter(line => line.startsWith('세지 않은 pass:'));
  const first = r.review(X, 'pass');
  assert.deepEqual(hint(), []);
  r.review(X, 'exception', NONE);
  assert.deepEqual(hint(), [`세지 않은 pass: ${first} — 같은 검수자가 그 뒤에 exception(검수 중단)을 등록했습니다. `
    + '다시 세려면 같은 검수자가 새 검수 실행에서 --sha <40자리 커밋>을 붙인 pass를 등록하세요']);
  r.review(X, 'pass'); r.review(Y, 'changes');
  assert.equal(r.check().result, CHANGES[0]);
  assert.deepEqual(hint(), [], '이미 다시 pass를 냈고 다른 이유로 막혔다');
});

test('다름 경고: 이 head의 pass가 빠진 경우에는 본 검수가 없다고 하지 않는다', t => {
  const r = rig(t), lines = () => formatMergeCheck(r.check()).split('\n');
  const hints = () => lines().filter(line => line.startsWith('세지 않은 pass:')).length;
  r.review(Y, 'pass', OLD);
  assert.equal(lines()[0], '!! 다름 — 이 PR head를 본 검수가 없습니다(다른 커밋의 pass만 있음)');
  assert.equal(hints(), 0);
  for (const sha of [NONE, H]) {
    r.review(X, 'pass'); r.review(X, 'exception', sha);
    assert.equal(r.check().result, OTHER[0]);
    assert.equal(lines()[0], '!! 다름 — 이 PR head에 유효한 검수 pass가 없습니다(다른 커밋의 pass만 남음)');
    assert.equal(hints(), 1);
  }
});

// ── 전수 대조: 고치기 전 판정은 exception을 아예 세지 않았으므로, 그 줄을 뺀 입력의 판정과 같다 ──
const PEOPLE = [{role: null}, {role: X}, {role: Y}, {role: Y, reportedRole: X}];
const who = review => JSON.stringify([review.reportedRole ?? null, review.role]);
// 카드의 규칙을 구현과 따로 적은 것. 목록은 최근 것부터다.
// 2027-01-01에 기준을 바꿨다(KDN-TODO-1184): 전에는 커밋이 같은 exception만 pass를 무효로 했다. 그래서 커밋 없는 exception 뒤에도
// 앞 pass가 살아 통과했다. 지금은 커밋 없는 exception이 pass의 커밋 유무·값과 상관없이 무효로 한다. 커밋이 있는 exception은 전과 같다.
// 기준이 엄격해지기만 했는지는 아래에서 바꾸기 직전 판정(prior)과도 견줘 본다.
const withdrawn = (reviews, at) => reviews[at].outcome === 'pass' && reviews[at].role !== null
  && reviews.slice(0, at).some(r => r.outcome === 'exception' && who(r) === who(reviews[at])
    && (r.sha === NONE || r.sha === reviews[at].sha));
// 바꾸기 직전에는 커밋 없는 exception이 아무 pass에도 닿지 않았으므로, 그 줄만 뺀 입력의 판정이 그때의 판정이다.
const noShaStop = r => r.outcome === 'exception' && r.sha === NONE;
for (const [shas, size] of [[[H, OLD, NONE], 3], [[H, NONE], 4]]) {
  test(`거절→통과 0건: 검수 1~${size}장, 담당·판정(pass·changes·exception)·커밋 ${shas.length}가지 전부`, () => {
    const kinds = PEOPLE.flatMap(person => ['pass', 'changes', 'exception'].flatMap(outcome =>
      shas.map(sha => ({...person, outcome, sha}))));
    let total = 0, closed = 0, opened = 0, closedNow = 0, openedNow = 0;
    const walk = picked => {
      if (picked.length) {
        const reviews = picked.map((kind, i) => ({...kind, key: `app/c${i}`}));
        const now = judgeReviews(reviews, H).result === '같음';
        const before = judgeReviews(reviews.filter(r => r.outcome !== 'exception'), H).result === '같음';
        // 무효가 된 pass를 뺀 목록이 통과이고 고치기 전에도 통과였을 때만 지금도 통과다.
        const valid = reviews.filter((r, at) => r.outcome !== 'exception' && !withdrawn(reviews, at));
        const expected = before && judgeReviews(valid, H).result === '같음';
        total++;
        if (now !== expected) assert.fail(`${JSON.stringify(picked)}: ${now}, 기대 ${expected}`);
        if (before && !now) closed++;
        if (!before && now) opened++;
        if (reviews.some(noShaStop)) {
          const prior = judgeReviews(reviews.filter(r => !noShaStop(r)), H).result === '같음';
          if (prior && !now) closedNow++;
          if (!prior && now) openedNow++;
        }
      }
      if (picked.length < size) for (const kind of kinds) walk([...picked, kind]);
    };
    walk([]);
    assert.equal(total, Array.from({length: size}, (_, i) => kinds.length ** (i + 1)).reduce((a, b) => a + b));
    assert.deepEqual([opened, openedNow], [0, 0]);
    assert.ok(closed > 0 && closedNow > 0, `${closed} ${closedNow}`);
  });
}

test('거절→통과 0건: 짧은 head에서 모호하던 것은 한쪽 pass가 무효여도 모호하다', () => {
  const one = `abc1234${'1'.repeat(33)}`, two = `abc1234${'2'.repeat(33)}`;
  const row = (outcome, sha, i) => ({key: `app/c${i}`, role: X, outcome, sha});
  const reviews = [row('exception', two, 0), row('pass', two, 1), row('pass', one, 2)];
  assert.equal(judgeReviews(reviews, 'abc1234').result, '모호');
  assert.equal(judgeReviews(reviews, one).result, '같음');
  assert.equal(judgeReviews(reviews, two).result, '다름');
});

// 커밋 없는 줄: 2~3장은 모든 판정에, 4장은 (시간을 줄이려고) exception에만 넣는다.
for (const [sizes, noSha] of [[[2, 3], ['pass', 'changes', 'exception']], [[4], ['exception']]]) {
  test(`거절→통과 0건: 기각 판정은 exception을 세지 않던 때보다 넓어지지 않는다(검수 ${sizes.join('·')}장, 등록 순서와 연결 순서 조합)`, () => {
    const at = i => new Date(Date.parse('2026-12-01T01:00:00.000Z') + i * 60_000).toISOString();
    // 발령은 직전 결과 뒤, 등록은 그 뒤다. 반박 증명이 가장 쉽게 서는 시각이다. slot은 등록 순서, i는 연결 순서다.
    const card = ({role, outcome, sha}, slot, i) => ({key: `app/c${i}`, role, rallyStep: 'review',
      displayState: 'done', scope: '범위', repoPath: '/r', result: {outcome, at: at(slot * 10 + 5), reviewedSha: sha},
      history: [{role, scope: '범위', repoPath: '/r', result: {outcome, at: at(slot * 10 + 5)}, at: at(slot * 10 + 5)}],
      runs: [{role, executionKey: `app/c${i}`, taskConnection: {state: 'resolved'},
        sentAt: at(slot * 10), firstSentAt: at(slot * 10)}]});
    const generations = roleGenerations([X, Y].map((role, i) =>
      ({kind: 'start', role, session: `kadan-${role}`, panePid: 100 + i, t: at(-10)})));
    const kinds = [];
    for (const role of [X, Y]) for (const outcome of ['pass', 'changes', 'exception']) {
      for (const sha of noSha.includes(outcome) ? [H, OLD, NONE] : [H, OLD]) kinds.push({role, outcome, sha});
    }
    const accepted = cards => {
      const byKey = new Map(cards.map(c => [c.key, c]));
      const roster = reviewRoster({executions: cards.map(c => ({key: c.key, phase: 'review'}))}, byKey);
      const records = cards.map(c => ({execution: c.key, sha: H, by: SUP, at: at(999),
        findings: [{id: '1', at: 'src/x.mjs:10'}], table: {path: '/tmp/t.md', sha256: 'a'.repeat(64)}}));
      return judgeDismissal({roster, head: H, records, readBody: () => FINDINGS, generations}).ok;
    };
    // 고치기 전 명단에서 exception은 판정이 없는 실행이었다. 판정으로 치지 않는 ok와 같다.
    const plain = c => (c.result.outcome === 'exception' ? {...c, result: {...c.result, outcome: 'ok'}} : c);
    // 바꾸기 직전(KDN-TODO-1184)에는 커밋 없는 exception만 그렇게 아무 pass에도 닿지 않았다.
    const plainNoSha = c => (c.result.reviewedSha ? c : plain(c));
    let total = 0, closed = 0, opened = 0, kept = 0, closedNow = 0, openedNow = 0;
    const walk = picked => {
      if (sizes.includes(picked.length)) {
        // 연결 순서 = 등록 순서, 거꾸로, 맨 끝 등록이 맨 앞 연결인 세 가지.
        const slots = picked.map((_, i) => i);
        for (const order of [slots, slots.toReversed(), [slots.at(-1), ...slots.slice(0, -1)]]) {
          const cards = order.map((slot, i) => card(picked[slot], slot, i));
          const now = accepted(cards), before = accepted(cards.map(plain));
          total++;
          if (before && !now) closed++;
          if (!before && now) opened++;
          if (before && now) kept++;
          if (picked.some(noShaStop)) {
            const prior = accepted(cards.map(plainNoSha));
            if (prior && !now) closedNow++;
            if (!prior && now) openedNow++;
          }
        }
      }
      if (picked.length < sizes.at(-1)) for (const kind of kinds) walk([...picked, kind]);
    };
    walk([]);
    assert.equal(total, 3 * sizes.reduce((sum, size) => sum + kinds.length ** size, 0));
    assert.deepEqual([opened, openedNow], [0, 0]);
    // 기각이 닫히는 장면은 changes 둘·다른 검수자의 pass·exception이 있어야 해서 4장부터 나온다.
    const closes = sizes.includes(4);
    assert.ok(kept > 0 && closed > 0 === closes && closedNow > 0 === closes, `${closed} ${kept} ${closedNow}`);
  });
}
