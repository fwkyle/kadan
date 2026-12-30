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
    open(role, step = 'review') {
      const id = `exec-${String(++count).padStart(8, '0')}`;
      tick();
      const {key} = cards.create({repo: 'app', id, repoPath: REPO, title: id, by: '사람',
        body: `# 검수\n\n## 읽고 시작할 것\n- ${home}/AGENTS.md — 규칙\n`});
      change(key, {status: 'assigned', scope: '범위', board: 'board', role, rallyId: `rally-${id}`,
        rallyTitle: '묶음', rallyRound: '1', rallyStep: step});
      works.change(WORK, 'link', {execution: key, phase: 'review', round: 1},
        {revision: works.get(WORK).revision, by: SUP, note: '연결'});
      send(key, role);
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
    reassign: (key, role) => change(key, {role}),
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
  assert.deepEqual(look('changes', 'review', {displayState: 'cancelled'}), [null, false, false]);
  for (const step of ['implementation', 'fix']) assert.deepEqual(look('changes', step), ['changes', false, true], step);
  for (const [outcome, step] of [['pass', 'review'], ['implemented', 'implementation'], ['implemented', 'fix']]) {
    assert.deepEqual(look(outcome, step), [null, true, false], `${outcome} ${step}`);
  }
});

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

// 고치기 전 판정: 담당이 바뀐 결과를 확실히 낡은 것(범위 변경)으로 바꿔 같은 판정 함수에 넣는다.
function judgeBefore(r) {
  const entries = readLedger(r.home), work = new WorkStore(r.home).get(r.work), cards = new CardStore(r.home);
  const center = buildCardCenter({cards: work.executions.map(link => cards.get(link.key)), entries, tree: [], runtimeKnown: false});
  let dropped = 0;
  center.cards = center.cards.map(card => {
    if (!card.result || !staleBefore(card)) return card;
    if (card.result.outcome === 'changes') dropped++;
    return {...card, scope: `${card.scope} (낡음)`};
  });
  const {result} = judgeWork({home: r.home, workKey: r.work, headSha: H, work, center, generationRows: () => entries});
  return {before: [result, ['같음', '같음(기각 있음)'].includes(result) ? 'pass' : 'reject'], dropped};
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

// 검수 카드 4장·역할 3개·커밋 2개. 절반은 기각 조건이 서기 쉬운 장면(한 역할의 changes 두 번)에서 시작한다.
function play(r, seed) {
  const next = random(seed), pick = list => list[Math.floor(next() * list.length)], roles = [A, X, Z], log = [];
  const cards = [], outcomeOf = () => (next() < 0.5 ? 'pass' : 'changes'), shaOf = () => (next() < 0.7 ? H : OLD);
  const add = (role, outcome, sha) => { cards.push({key: r.review(role, outcome, sha), role, outcome, sha}); };
  if (seed % 2) {
    const [target, other, third] = pick([[A, X, Z], [X, Z, A], [Z, A, X]]);
    const rest = [() => add(other, 'pass', H), () => add(third, outcomeOf(), shaOf()),
      () => { add(target, 'changes', H);add(target, 'changes', H);r.plant(cards.at(-1).key, target); }];
    while (rest.length) rest.splice(Math.floor(next() * rest.length), 1)[0]();
  } else for (let i = 0; i < 4; i++) add(pick(roles), outcomeOf(), shaOf());
  for (let left = 2 + Math.floor(next() * 3); left > 0; left--) {
    const card = pick(cards), to = pick(roles.filter(role => role !== card.role)), roll = next();
    if (card.ended) continue;
    if (roll < 0.5) { r.reassign(card.key, to);card.role = to;log.push('재배정'); }
    else if (roll < 0.62) { r.send(card.key, card.role);log.push('재발령'); }
    else if (roll < 0.76) { r.hand(card.role, to, card.key);card.role = to;log.push('인계'); }
    else if (roll < 0.88) { r.plant(card.key, card.role);log.push('기각'); }
    else { r.change(card.key, {status: 'cancelled'});card.ended = true;log.push('종료'); }
  }
  return log;
}

test('시드 대조: 거절→통과 0건, 통과→거절은 재배정한 changes가 있을 때뿐이다', t => {
  const tally = {}, all = [], SEEDS = 400;
  let r;
  for (let seed = 1; seed <= SEEDS; seed++) {
    // 열 개마다 새 홈을 쓴다: 한 홈에 쌓으면 판정마다 읽는 원장이 계속 길어진다.
    if (seed % 10 === 1) { t.mock.timers.reset();r = rig(t); }
    // 시드 하나를 한 번에 저장한다(사건마다 저장하면 대부분의 시간이 디스크 대기다).
    const [log, {before, dropped}, now] = storageTransaction(r.home, () =>
      [play(r.begin(`seed-${seed}`), seed), judgeBefore(r), r.judge()]);
    all.push(before);
    const where = `시드 ${seed} [${log}] ${before} → ${now}`;
    assert.ok(!(before[1] === 'reject' && now[1] === 'pass'), where);
    if (!dropped) assert.deepEqual(now, before, where);
    const kind = before.join() === now.join() ? `그대로 ${now[1]}` : `${before[0]} → ${now[0]}`;
    tally[kind] = (tally[kind] ?? 0) + 1;
  }
  t.diagnostic(`시드 ${SEEDS}개 ${JSON.stringify(tally)}`);
  t.diagnostic(`고치기 전 판정 지문 ${createHash('sha256').update(JSON.stringify(all)).digest('hex')}`);
  assert.ok(all.some(([result]) => result === '같음(기각 있음)') && all.some(([result]) => result === '같음'));
});
