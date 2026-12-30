import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {CardStore} from '../src/card-store.mjs';
import {cardCommand} from '../src/card-command.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {setRepoPolicy} from '../src/autopilot-repo-policy.mjs';
import {mergeCheck, formatMergeCheck} from '../src/merge-check.mjs';
import {mergeGate, formatMergeGate, forbiddenGroup} from '../src/merge-gate.mjs';
import {
  DISMISSED_RESULT, appendDismissal, execPrefix, lineRange, parseFindings, readDismissals, roleGenerations,
} from '../src/review-dismissal.mjs';
import {recordDismissal, reviewDismissCommand} from '../src/review-dismiss-command.mjs';

// Why: 검수자 한 명만 changes이고 그 지적을 근거와 함께 기각한 경우에만 머지 판정이 통과해야 한다. 조건이 하나라도 빠지면 지금처럼 거절이다.
const GH = 'acme/app', OWNER = '감독', WORK = 'repo/w';
const FINDING = '- 1 | 중요 | src/x.mjs:10 | 호출 경로 없음 | 재현: 없음';
const body = (...lines) => `# 검수\n\n## 지적\n${lines.join('\n')}\n\n## 후속 후보\n- 없음\n`;

// 근거 파일:줄을 대상 커밋에서 확인하므로 진짜 커밋 둘이 있는 저장소를 한 번 만든다(읽기만 쓴다).
function makeRepo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-rd-repo-')));
  const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];
  const git = (...args) => {
    const done = spawnSync('git', ['-C', dir, ...identity, ...args], {encoding: 'utf8'});
    assert.equal(done.status, 0, done.stderr);
    return done.stdout.trim();
  };
  git('init', '--quiet');
  fs.mkdirSync(path.join(dir, 'src'));
  const lines = count => `${Array.from({length: count}, (_, i) => `line ${i + 1}`).join('\n')}\n`;
  fs.writeFileSync(path.join(dir, 'src/x.mjs'), lines(30));
  fs.writeFileSync(path.join(dir, 'src/y.mjs'), lines(20));
  fs.writeFileSync(path.join(dir, 'src/empty.mjs'), '');
  fs.writeFileSync(path.join(dir, 'src/nonl.mjs'), 'only line');
  git('add', '.'); git('commit', '--quiet', '-m', 'c1');
  const first = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'src/z.mjs'), lines(5));
  git('add', '.'); git('commit', '--quiet', '-m', 'c2');
  return {dir, H: first, H2: git('rev-parse', 'HEAD')};
}
const {dir: REPO, H, H2} = makeRepo();
const tick = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4);

function fixture({autopilot = false, repoPath = REPO} = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-review-dismiss-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  const store = new WorkStore(home), cards = new CardStore(home);
  store.create({key: WORK, title: '업무', goal: '결과', scope: '범위', acceptance: '조건', owner: OWNER, repoPath});
  setRepoPolicy(home, {repo: GH, deployBranch: '없음', nightMerge: '허용', by: 'test', record: () => {}});
  if (autopilot) {
    const until = new Date(Date.now() + 3_600_000).toISOString();
    appendLedger({kind: 'autopilot', phase: 'on', by: '사람', text: '자자', viaChat: false, until,
      to: [], delivered: [], t: new Date().toISOString()}, home);
  }
  const startRole = (role, t = new Date(Date.now() - 60_000).toISOString(), pid = 100) =>
    appendLedger({kind: 'start', role, session: `kadan-${role}`, panePid: pid, by: '사람', t}, home);
  for (const role of ['rv-a', 'rv-b', 'rv-c']) startRole(role);
  let round = 0;
  // 검수 카드 하나를 만들어 발령한다.
  // 실제 전달(원장 send)은 발령 직후에 한 번 남긴다. deliver:false면 배정만 하고 전달 기록이 없다.
  const open = (role, {deliver = true} = {}) => {
    tick(); round++;
    const reviewBody = `# 검수\n\n## 읽고 시작할 것\n- ${home}/AGENTS.md — 규칙\n`;
    store.change(WORK, 'execute', {title: `검수${round}`, body: reviewBody, phase: 'review', round: String(round)},
      {revision: store.get(WORK).revision, by: OWNER, note: '검수 등록'});
    const key = store.get(WORK).executions.at(-1).key;
    const fields = {status: 'assigned', scope: '범위', board: 'b', role, rallyId: 'w', rallyTitle: '업무',
      rallyRound: String(round), rallyStep: 'review'};
    cards.update(key, fields, {revision: cards.get(key).revision, by: OWNER, note: '발령', manual: true});
    if (deliver) {
      appendLedger({kind: 'send', role, taskId: key, executionKey: key, by: OWNER, t: new Date().toISOString()}, home);
    }
    return key;
  };
  // 발령한 카드의 결과를 등록한다.
  const report = (key, role, outcome, sha, text = body(FINDING)) => {
    tick();
    const card = cards.get(key);
    fs.writeFileSync(card.resultPath, text);
    cardCommand(['report', key], {revision: card.revision, outcome, sha}, {home, by: role});
    return key;
  };
  const review = (role, outcome, sha, text) => report(open(role), role, outcome, sha, text);
  const resultAt = key => cards.get(key).result.at;
  // 감독 판정표 파일: [실행 키, 지적 번호, 근거 위치, 판정(기본 기각)] 행들.
  const table = (rows, name = 'table.md') => {
    const file = path.join(home, name);
    const lines = rows.map(([key, id, at, verdict = '기각']) =>
      `- ${execPrefix(key)}-${id} | 중요 | ${at} | ${verdict} | ${at} | - | - | -`);
    fs.writeFileSync(file, `# 누적 판정표\n\n## 판정표\n${lines.join('\n')}\n`);
    return file;
  };
  const dismiss = (execution, {by = OWNER, sha = H, finding = '1=src/x.mjs:10', note, tableFile} = {}) => {
    const items = [finding].flat().filter(Boolean);
    const given = tableFile ?? table(items.map(item => [execution, ...item.split('=')]));
    return recordDismissal(WORK, {execution, sha, finding, table: given, ...(note ? {note} : {})}, {home, by});
  };
  const check = head => mergeCheck(WORK, {head}, {home});
  // 검증 없이 기록 줄을 직접 쓴다: 판정이 기록만 믿지 않는지 보려는 시험용이다.
  const raw = (execution, sha, over = {}) => appendDismissal(home, {
    kind: 'review-dismiss', work: WORK, execution, role: 'rv-b', sha, by: OWNER, note: '', id: 'raw00001',
    table: {path: '/tmp/t.md', sha256: 'a'.repeat(64)}, findings: [{id: '1', at: 'src/x.mjs:10'}],
    at: new Date().toISOString(), ...over,
  });
  const rows = () => readDismissals(home, WORK);
  // 기각 조건을 채운 기본 장면(M1): A pass@H, B changes@H 두 번(반박 재판정), 기각 기록.
  const m1 = () => {
    review('rv-a', 'pass', H);
    const first = review('rv-b', 'changes', H);
    const last = review('rv-b', 'changes', H);
    return {first, last, ...dismiss(last)};
  };
  const pr = () => ({url: `https://github.com/${GH}/pull/7`, number: 7, state: 'OPEN', isDraft: false,
    mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', headRefOid: H, baseRefName: 'main', changedFiles: 1});
  const input = () => JSON.stringify({pr: pr(), files: [{filename: 'src/a.mjs', status: 'modified'}],
    requiredChecks: [{name: 'ci', state: 'SUCCESS', bucket: 'pass'}],
    repo: {mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: true}});
  const gate = () => mergeGate(WORK, input(), {home, by: '슈퍼', deps: {origin: () => GH}});
  return {home, store, cards, open, report, review, resultAt, table, dismiss, check, raw, rows, m1, gate, startRole};
}

const refused = (fn, pattern) => assert.throws(fn, error => pattern.test(error.message));
const REBUTTAL = /반박 재판정을 증명하지 못함/;

test('M1. 다른 검수자 pass, 한 명 changes 두 번(반박), 판정표 연결 기각 기록, 치명 없음이면 머지 가능 + 근거를 보인다', () => {
  const f = fixture({autopilot: true}), {last} = f.m1();
  const r = f.check(H);
  assert.equal(r.result, DISMISSED_RESULT);
  assert.equal(r.reviewSha, H);
  assert.equal(r.dismissed.length, 1);
  assert.equal(r.dismissed[0].execution, last);
  assert.equal(r.dismissed[0].by, OWNER);
  assert.deepEqual(r.dismissed[0].findings, [{id: '1', severity: '중요', at: 'src/x.mjs:10'}]);
  assert.match(r.dismissed[0].table.sha256, /^[0-9a-f]{64}$/);
  const text = formatMergeCheck(r);
  assert.match(text, /결과: 같음\(기각 있음\)/);
  for (const part of [last, 'src/x.mjs:10', OWNER, r.dismissed[0].id]) assert.ok(text.includes(part), part);
  assert.doesNotMatch(text, /!!/);
  const g = f.gate();
  assert.equal(g.verdict, 'pass'); assert.deepEqual(g.reasons, []);
  assert.equal(g.reviewResult, DISMISSED_RESULT);
  assert.equal(g.dismissed[0].execution, last);
  assert.match(formatMergeGate(g), /검수 기각 근거: .*기록ID/s);
});

test('M1. 지적이 여럿이면 번호마다 근거와 판정표 행이 있어야 기록된다', () => {
  const f = fixture();
  f.review('rv-a', 'pass', H);
  const text = body('- 1 | 중요 | src/x.mjs:1 | 가 | 재현: -', '- 2 | 사소 | src/y.mjs:2 | 나 | 재현: -');
  f.review('rv-b', 'changes', H, text);
  const last = f.review('rv-b', 'changes', H, text);
  refused(() => f.dismiss(last, {finding: '1=src/x.mjs:1'}), /덮지 못함/);
  assert.equal(f.rows().length, 0);
  f.dismiss(last, {finding: ['1=src/x.mjs:1', '2=src/y.mjs:2-4']});
  assert.equal(f.check(H).result, DISMISSED_RESULT);
});

test('M2. 검수 역할이 changes 한 명뿐이면 기록도 거절되고 기록이 있어도 거절이다', () => {
  const f = fixture();
  f.review('rv-b', 'changes', H);
  const last = f.review('rv-b', 'changes', H);
  refused(() => f.dismiss(last), /다른 검수자가 없음/);
  assert.equal(f.rows().length, 0);
  f.raw(last, H);
  assert.equal(f.check(H).result, '검수 pass 없음', '기록이 있어도 지금 결과 그대로');
  assert.equal(f.gate().verdict, 'reject');
});

test('M3. 둘 다 changes면 기각 기록이 있어도 거절이다', () => {
  const f = fixture();
  f.review('rv-a', 'changes', H);
  f.review('rv-b', 'changes', H);
  const last = f.review('rv-b', 'changes', H);
  refused(() => f.dismiss(last), /changes인 검수자가 2명/);
  assert.equal(f.check(H).result, '검수 pass 없음');
});

test('M4. 지적에 치명이 있으면 기록이 거절되고, 직접 쓴 기록이 있어도 판정이 거절한다', () => {
  const f = fixture();
  f.review('rv-a', 'pass', H);
  const crit = body('- 1 | 치명 | src/x.mjs:10 | 데이터 손실 | 재현: -');
  f.review('rv-b', 'changes', H, crit);
  const last = f.review('rv-b', 'changes', H, crit);
  refused(() => f.dismiss(last), /치명 지적/);
  assert.equal(f.rows().length, 0);
  f.raw(last, H);
  assert.equal(f.check(H).result, '같은 커밋 검수 changes');
});

test('M5. 반박 재판정이 없으면(changes 실행이 하나뿐) 거절이다', () => {
  const f = fixture();
  f.review('rv-a', 'pass', H);
  const only = f.review('rv-b', 'changes', H);
  refused(() => f.dismiss(only), REBUTTAL);
  f.raw(only, H);
  assert.equal(f.check(H).result, '같은 커밋 검수 changes');
  assert.equal(f.gate().verdict, 'reject');
});

test('M5. 앞의 changes가 다른 head였으면 반박으로 세지 않는다', () => {
  const f = fixture();
  f.review('rv-a', 'pass', H);
  f.review('rv-b', 'changes', H2);
  const last = f.review('rv-b', 'changes', H);
  refused(() => f.dismiss(last), REBUTTAL);
});

test('M6. 기록의 SHA가 head와 다르거나 다른 검수자의 pass가 다른 head면 거절이다', () => {
  const f = fixture();
  f.review('rv-a', 'pass', H);
  f.review('rv-b', 'changes', H);
  const last = f.review('rv-b', 'changes', H);
  refused(() => f.dismiss(last, {sha: H2}), /changes 검수가 이 head를 본 것이 아님|전원이 같은 40자리/);
  f.raw(last, H2);
  assert.equal(f.check(H).result, '같은 커밋 검수 changes');
  const g = fixture();
  g.review('rv-a', 'pass', H2);
  g.review('rv-b', 'changes', H);
  const last2 = g.review('rv-b', 'changes', H);
  refused(() => g.dismiss(last2), /전원이 같은 40자리 head의 pass가 아님/);
  assert.equal(g.check(H).result, '같은 커밋 검수 changes');
});

test('M7. 근거에 파일:줄이 없거나 지적 번호가 안 맞으면 기록이 거절되고 아무것도 남지 않는다', () => {
  const f = fixture();
  f.review('rv-a', 'pass', H);
  f.review('rv-b', 'changes', H);
  const last = f.review('rv-b', 'changes', H);
  const file = f.table([[last, '1', 'src/x.mjs:10']]);
  for (const bad of ['1=src/x.mjs', '1=x.mjs:abc', '1=', '1', '1=src/x.mjs:10 줄']) {
    refused(() => f.dismiss(last, {finding: bad, tableFile: file}), /<지적번호>=<파일:줄>/);
  }
  const noFinding = {execution: last, sha: H, table: file};
  refused(() => recordDismissal(WORK, noFinding, {home: f.home, by: OWNER}), /--finding이 필요/);
  refused(() => f.dismiss(last, {finding: '9=src/x.mjs:10', tableFile: file}), /덮지 못함/);
  refused(() => f.dismiss(last, {finding: ['1=src/x.mjs:10', '9=src/y.mjs:1'], tableFile: file}), /덮지 못함/);
  assert.equal(f.rows().length, 0);
});

test('M7. 작업자·검수자·검수 본인·다른 감독이 기록하려 하면 거절되고 기록이 남지 않는다', () => {
  const f = fixture();
  f.review('rv-a', 'pass', H);
  f.review('rv-b', 'changes', H);
  const last = f.review('rv-b', 'changes', H);
  for (const by of ['wk-test', 'rv-a', 'rv-b', '다른-감독']) refused(() => f.dismiss(last, {by}), /책임 감독·슈퍼감독·사용자만/);
  assert.equal(f.rows().length, 0);
  f.dismiss(last, {by: '사람'});
  assert.equal(f.rows().length, 1, '사용자 행위자는 기록할 수 있다');
});

test('M7. 슈퍼 프로필로 시작한 역할은 책임 감독이 아니어도 기록할 수 있다', () => {
  const f = fixture();
  appendLedger({kind: 'start', role: 'sup-test', session: 'kadan-sup-test', roleProfile: 'super', by: '사람',
    t: new Date().toISOString()}, f.home);
  f.review('rv-a', 'pass', H);
  f.review('rv-b', 'changes', H);
  const last = f.review('rv-b', 'changes', H);
  f.dismiss(last, {by: 'sup-test'});
  assert.equal(f.rows()[0].by, 'sup-test');
});

test('M8. 전원 pass면 지금처럼 같음이고 기각 목록 칸이 없다', () => {
  const f = fixture();
  f.review('rv-a', 'pass', H);
  f.review('rv-b', 'pass', H);
  const r = f.check(H);
  assert.equal(r.result, '같음');
  assert.deepEqual(Object.keys(r).sort(), ['head', 'passShas', 'result', 'review', 'reviewSha', 'workKey']);
  assert.equal(f.gate().reviewResult, '같음');
});

test('M9. 검수 3명: 둘 pass·한 명 changes(기각 조건 충족)는 가능, 한 명 pass·둘 changes는 거절', () => {
  const f = fixture();
  f.review('rv-a', 'pass', H);
  f.review('rv-c', 'pass', H);
  f.review('rv-b', 'changes', H);
  const last = f.review('rv-b', 'changes', H);
  f.dismiss(last);
  assert.equal(f.check(H).result, DISMISSED_RESULT);
  assert.equal(f.gate().verdict, 'pass');
  const g = fixture();
  g.review('rv-a', 'pass', H);
  g.review('rv-c', 'changes', H);
  g.review('rv-b', 'changes', H);
  const last2 = g.review('rv-b', 'changes', H);
  refused(() => g.dismiss(last2), /changes인 검수자가 2명/);
  assert.equal(g.check(H).result, '같은 커밋 검수 changes');
});

test('M9. 아직 판정을 안 낸 검수자(중간 ok만 있음)가 있으면 전원 pass가 아니라서 거절이다', () => {
  const f = fixture();
  f.review('rv-a', 'pass', H);
  f.review('rv-c', 'ok', H);
  f.review('rv-b', 'changes', H);
  const last = f.review('rv-b', 'changes', H);
  refused(() => f.dismiss(last), /판정을 낸 적 없는 검수자/);
});

test('M10. 기각 기록 뒤 그 검수자가 같은 head에 pass로 바꾸면 지금처럼 같음이고 기각 목록이 없다', () => {
  const f = fixture();
  f.m1();
  assert.equal(f.check(H).result, DISMISSED_RESULT);
  f.review('rv-b', 'pass', H);
  const r = f.check(H);
  assert.equal(r.result, '같음');
  assert.equal(r.dismissed, undefined);
  assert.equal(f.gate().reviewResult, '같음');
});

test('M11. 기각 기록 뒤 새 커밋이 올라오면 기각이 이어지지 않는다', () => {
  const f = fixture();
  f.m1();
  assert.equal(f.check(H2).result, '다름');
  f.review('rv-a', 'pass', H2);
  f.review('rv-b', 'changes', H2);
  f.review('rv-b', 'changes', H2);
  assert.equal(f.check(H2).result, '같은 커밋 검수 changes', '옛 기록(SHA=H)은 H2를 덮지 못한다');
});

test('M12. 기록 뒤 같은 검수자가 같은 head에 새 changes(새 지적)를 내면 옛 기록은 덮지 못한다', () => {
  const f = fixture();
  f.m1();
  assert.equal(f.check(H).result, DISMISSED_RESULT);
  f.review('rv-b', 'changes', H, body(FINDING, '- 2 | 중요 | src/y.mjs:5 | 새 지적 | 재현: -'));
  assert.equal(f.check(H).result, '같은 커밋 검수 changes');
  assert.equal(f.gate().verdict, 'reject');
});

test('M13. 기각 기록 뒤 연결 순서는 앞이지만 결과 등록이 더 늦은 같은 역할 카드의 치명 changes가 기각을 덮는다', () => {
  const f = fixture();
  const early = f.open('rv-b');
  f.m1();
  assert.equal(f.check(H).result, DISMISSED_RESULT);
  f.report(early, 'rv-b', 'changes', H, body('- 1 | 치명 | src/x.mjs:10 | 데이터 손실 | 재현: -'));
  assert.equal(f.check(H).result, '같은 커밋 검수 changes');
  assert.equal(f.gate().verdict, 'reject');
});

test('M14. 첫 결과 등록 전에 같은 역할에 검수 카드 둘을 미리 배정하면 반박으로 세지 않는다', () => {
  const f = fixture();
  f.review('rv-a', 'pass', H);
  const one = f.open('rv-b'), two = f.open('rv-b');
  f.report(one, 'rv-b', 'changes', H);
  f.report(two, 'rv-b', 'changes', H);
  refused(() => f.dismiss(two), REBUTTAL);
  assert.equal(f.rows().length, 0);
  f.raw(two, H);
  assert.equal(f.check(H).result, '같은 커밋 검수 changes');
});

test('M15. 같은 역할 이름의 다른 세대(새로 시작한 세션)가 낸 둘째 changes는 반박으로 세지 않는다', () => {
  const f = fixture();
  f.review('rv-a', 'pass', H);
  const first = f.review('rv-b', 'changes', H);
  f.startRole('rv-b', new Date(Date.parse(f.resultAt(first)) + 1).toISOString(), 200);
  const second = f.review('rv-b', 'changes', H);
  refused(() => f.dismiss(second), REBUTTAL);
  f.raw(second, H);
  assert.equal(f.check(H).result, '같은 커밋 검수 changes');
});

test('M15. 세대 경계: 종료 뒤 같은 PID의 새 대화는 경계 1, 종료 없는 같은 프로세스 재사용은 경계 0, PID가 다른 새 대화는 경계 1', () => {
  const role = 'fixture-review', session = 'kadan-fixture-review';
  const start = (t, panePid, more = {}) =>
    ({kind: 'start', role, session, t, panePid, conversationMode: 'new', ...more});
  const at = ['2026-01-01T00:00:00.000Z', '2026-01-01T00:01:00.000Z', '2026-01-01T00:02:00.000Z'];
  const stop = {kind: 'stop', role, session, t: at[1]};
  const bounds = entries => roleGenerations(entries).get(role).boundaries;
  assert.deepEqual(bounds([start(at[0], 100), stop, start(at[2], 100)]), [Date.parse(at[2])]);
  assert.deepEqual(bounds([start(at[0], 100), start(at[2], 100, {reuseOf: at[0]})]), []);
  assert.deepEqual(bounds([start(at[0], 100), stop, start(at[2], 200)]), [Date.parse(at[2])]);
});

test('M15. 종료 기록 뒤 같은 PID로 다시 시작한 세션이 낸 둘째 changes도 반박으로 세지 않는다', () => {
  const f = fixture();
  f.review('rv-a', 'pass', H);
  const first = f.review('rv-b', 'changes', H);
  const done = Date.parse(f.resultAt(first));
  const stopAt = new Date(done + 1).toISOString();
  appendLedger({kind: 'stop', role: 'rv-b', session: 'kadan-rv-b', by: '사람', t: stopAt}, f.home);
  f.startRole('rv-b', new Date(done + 2).toISOString(), 100);
  const second = f.review('rv-b', 'changes', H);
  refused(() => f.dismiss(second), REBUTTAL);
  f.raw(second, H);
  assert.equal(f.check(H).result, '같은 커밋 검수 changes');
});

test('M15. 역할의 시작 기록이 없으면 같은 세대를 증명할 수 없어 거절한다', () => {
  const f = fixture();
  f.review('rv-a', 'pass', H);
  f.review('rv-d', 'changes', H);
  const last = f.review('rv-d', 'changes', H);
  refused(() => f.dismiss(last), REBUTTAL);
});

test('M16. 지적 절이 둘(뒤 절에 치명)·칸 빠진 줄·모르는 심각도는 기록과 판정이 모두 거절한다', () => {
  const cases = {
    '절 둘': `${body(FINDING)}\n## 지적\n- 2 | 치명 | src/y.mjs:3 | 뒤 절 | 재현: -\n`,
    '칸 빠짐': body('- 1 | 중요 | src/x.mjs:10 | 내용만'),
    '모르는 심각도': body('- 1 | 높음 | src/x.mjs:10 | 내용 | 재현: -'),
    '재현 칸 없음': body('- 1 | 중요 | src/x.mjs:10 | 내용 | 비고'),
  };
  for (const [name, text] of Object.entries(cases)) {
    const f = fixture();
    f.review('rv-a', 'pass', H);
    f.review('rv-b', 'changes', H, text);
    const last = f.review('rv-b', 'changes', H, text);
    refused(() => f.dismiss(last), /제목 중 `지적`이 든 줄이 2개|형식\(번호\|심각도\|파일:줄\|내용\|재현: 내용\)과 다름/);
    assert.equal(f.rows().length, 0, name);
    f.raw(last, H);
    assert.equal(f.check(H).result, '같은 커밋 검수 changes', name);
  }
});

test('M17. 판정표가 없거나 기각 행이 없거나 근거가 대상 커밋에 없으면 기록이 거절되고 행이 남지 않는다', () => {
  const f = fixture();
  f.review('rv-a', 'pass', H);
  f.review('rv-b', 'changes', H);
  const last = f.review('rv-b', 'changes', H);
  const bare = {execution: last, sha: H, finding: '1=src/x.mjs:10'};
  refused(() => recordDismissal(WORK, bare, {home: f.home, by: OWNER}), /--table/);
  refused(() => f.dismiss(last, {tableFile: '/no/such/table.md'}), /판정표를 읽지 못했습니다/);
  refused(() => f.dismiss(last, {tableFile: 'relative.md'}), /절대경로/);
  refused(() => f.dismiss(last, {tableFile: f.table([[last, '2', 'src/x.mjs:10']])}), /행이 없음/);
  refused(() => f.dismiss(last, {tableFile: f.table([[last, '1', 'src/x.mjs:10', '받아들임']])}), /기각이 아님/);
  refused(() => f.dismiss(last, {tableFile: f.table([[last, '1', 'src/y.mjs:10']])}), /근거에 src\/x\.mjs:10가 없음/);
  fs.writeFileSync(path.join(f.home, 'bare.md'), '# 표 없음\n');
  refused(() => f.dismiss(last, {tableFile: path.join(f.home, 'bare.md')}), /`## 판정표` 절/);
  const at = place => body(`- 1 | 중요 | ${place} | 내용 | 재현: -`);
  const g = fixture();
  g.review('rv-a', 'pass', H);
  g.review('rv-b', 'changes', H, at('src/gone.mjs:3'));
  const gone = g.review('rv-b', 'changes', H, at('src/gone.mjs:3'));
  refused(() => g.dismiss(gone, {finding: '1=src/gone.mjs:3'}), /그 파일이 없음/);
  const h = fixture();
  h.review('rv-a', 'pass', H);
  h.review('rv-b', 'changes', H, at('src/y.mjs:21'));
  const over = h.review('rv-b', 'changes', H, at('src/y.mjs:21'));
  refused(() => h.dismiss(over, {finding: '1=src/y.mjs:21'}), /파일 줄 수\(20\)를 넘음/);
  const k = fixture();
  k.review('rv-a', 'pass', H);
  k.review('rv-b', 'changes', H, at('src/z.mjs:3'));
  const later = k.review('rv-b', 'changes', H, at('src/z.mjs:3'));
  refused(() => k.dismiss(later, {finding: '1=src/z.mjs:3'}), /그 파일이 없음/);
  for (const x of [f, g, h, k]) assert.equal(x.rows().length, 0);
});

test('M17. 기록 줄에 판정표 경로·SHA-256이 없으면 직접 쓴 기록이어도 판정이 거절한다', () => {
  const f = fixture();
  f.review('rv-a', 'pass', H);
  f.review('rv-b', 'changes', H);
  const last = f.review('rv-b', 'changes', H);
  f.raw(last, H, {table: undefined});
  assert.equal(f.check(H).result, '같은 커밋 검수 changes');
});

test('M18. Autopilot 켜짐 + 기각 머지 통과면 gate 기록 이유에 기각 기록 ID와 건수가 있다', () => {
  const f = fixture({autopilot: true});
  f.m1();
  const g = f.gate();
  assert.equal(g.verdict, 'pass');
  const [note] = readLedger(f.home).filter(e => e.kind === 'autopilot-note');
  const [row] = f.rows();
  assert.match(row.id, /^[0-9a-f]{8}$/);
  assert.equal(note.verdict, 'pass');
  assert.ok(note.reason.includes(row.id) && note.reason.includes('1건'), note.reason);
  assert.ok(note.reason.includes(`works/${WORK}/dismissals.jsonl`), note.reason);
  assert.ok(note.reason.length <= 200, '이유 칸이 잘리지 않는다');
  assert.ok(note.text.includes(row.id), note.text);
});

test('M19. 반박 실행이 배정·결과만 있고 실제 전달 기록(원장 send)이 없으면 기록과 판정이 거절한다', () => {
  const f = fixture();
  f.review('rv-a', 'pass', H);
  f.review('rv-b', 'changes', H);
  const silent = f.open('rv-b', {deliver: false});
  f.report(silent, 'rv-b', 'changes', H);
  refused(() => f.dismiss(silent), REBUTTAL);
  assert.equal(f.rows().length, 0);
  f.raw(silent, H);
  assert.equal(f.check(H).result, '같은 커밋 검수 changes');
  assert.equal(f.gate().verdict, 'reject');
});

test('M19. 전달 기록이 앞 changes 결과 등록보다 앞서면(미리 보낸 뒤 결과만 늦게) 반박이 아니다', () => {
  const f = fixture();
  f.review('rv-a', 'pass', H);
  const one = f.open('rv-b'), two = f.open('rv-b');
  f.report(one, 'rv-b', 'changes', H);
  f.report(two, 'rv-b', 'changes', H);
  refused(() => f.dismiss(two), REBUTTAL);
});

test('M20. 세대 경계가 될 start 기록의 시각을 읽을 수 없으면 기록과 판정이 거절한다', () => {
  const f = fixture();
  f.review('rv-a', 'pass', H);
  f.review('rv-b', 'changes', H);
  const last = f.review('rv-b', 'changes', H);
  f.dismiss(last);
  assert.equal(f.check(H).result, DISMISSED_RESULT, '기준선: 정상 start면 통과');
  const g = fixture();
  g.review('rv-a', 'pass', H);
  g.review('rv-b', 'changes', H);
  const second = g.review('rv-b', 'changes', H);
  g.startRole('rv-b', '언제쯤', 300);
  refused(() => g.dismiss(second), REBUTTAL);
  g.raw(second, H);
  assert.equal(g.check(H).result, '같은 커밋 검수 changes');
  const h = fixture();
  h.review('rv-a', 'pass', H);
  h.review('rv-b', 'changes', H);
  const third = h.review('rv-b', 'changes', H);
  appendLedger({kind: 'start', by: '사람', t: new Date().toISOString()}, h.home);
  refused(() => h.dismiss(third), REBUTTAL);
});

test('M21. 지적 판독이 닫혀 있다: 제목 변형·위치·빈 재현·형식 밖 줄은 기록과 판정이 모두 거절한다', () => {
  const cases = {
    '닫는 # 붙은 둘째 제목': `${body(FINDING)}\n## 지적 ##\n- 2 | 치명 | src/y.mjs:3 | 뒤 절 | 재현: -\n`,
    '제목 변형': `# 검수\n\n## 지적 목록\n${FINDING}\n`,
    '위치가 파일:줄 아님': body('- 1 | 중요 | 어딘가 | 내용 | 재현: -'),
    '줄 0': body('- 1 | 중요 | src/x.mjs:0 | 내용 | 재현: -'),
    '거꾸로 된 범위': body('- 1 | 중요 | src/x.mjs:9-3 | 내용 | 재현: -'),
    '빈 재현 칸': body('- 1 | 중요 | src/x.mjs:10 | 내용 | 재현:'),
    '형식 밖 줄': body(FINDING, '설명 줄'),
    '부제목 뒤 숨은 지적': body(FINDING, '### 메모', '- 2 | 치명 | src/y.mjs:3 | 숨김 | 재현: -'),
    '여섯 칸': body('- 1 | 중요 | src/x.mjs:10 | 내용 | 재현: - | 덤'),
    '없음과 지적 섞임': body('- 없음', FINDING),
  };
  for (const [name, text] of Object.entries(cases)) {
    const f = fixture();
    f.review('rv-a', 'pass', H);
    f.review('rv-b', 'changes', H, text);
    const last = f.review('rv-b', 'changes', H, text);
    assert.throws(() => f.dismiss(last), /지적|형식/, name);
    assert.equal(f.rows().length, 0, name);
    f.raw(last, H);
    assert.equal(f.check(H).result, '같은 커밋 검수 changes', name);
  }
});

test('M21. 재검수 결과 형식의 `## 앞 지적 확인` 절은 지적 제목으로 세지 않는다', () => {
  const f = fixture();
  f.review('rv-a', 'pass', H);
  const text = `${body(FINDING)}\n## 앞 지적 확인\n- p-1 | 해결 | 근거: src/x.mjs:1\n`;
  f.review('rv-b', 'changes', H, text);
  const last = f.review('rv-b', 'changes', H, text);
  f.dismiss(last);
  assert.equal(f.check(H).result, DISMISSED_RESULT);
});

test('M22. 판정표 후보는 반박 증명에 쓴 두 실행뿐이고, 같은 실행·지적에 행이 둘이면 거절한다', () => {
  const f = fixture();
  f.review('rv-a', 'pass', H);
  const old = f.review('rv-b', 'changes', H);
  f.startRole('rv-b', new Date(Date.parse(f.resultAt(old)) + 1).toISOString(), 200);
  const prior = f.review('rv-b', 'changes', H);
  const last = f.review('rv-b', 'changes', H);
  refused(() => f.dismiss(last, {tableFile: f.table([[old, '1', 'src/x.mjs:10']])}), /행이 없음/);
  refused(() => f.dismiss(last, {tableFile: f.table([[last, '1', 'src/x.mjs:10'], [last, '1', 'src/x.mjs:10']])}),
    /행이 둘 이상/);
  const mixed = f.table([[prior, '1', 'src/x.mjs:10'], [last, '1', 'src/x.mjs:10', '받아들임']]);
  refused(() => f.dismiss(last, {tableFile: mixed}), /기각이 아님/);
  assert.equal(f.rows().length, 0);
  f.dismiss(last, {tableFile: f.table([[prior, '1', 'src/x.mjs:10'], [last, '1', 'src/x.mjs:10']])});
  assert.equal(f.check(H).result, DISMISSED_RESULT);
});

test('M23. 업무 repoPath가 저장소 하위 폴더면 근거를 확인할 수 없어 기록이 거절된다(실경로가 같은 링크는 통과)', () => {
  const f = fixture({repoPath: path.join(REPO, 'src')});
  f.review('rv-a', 'pass', H);
  f.review('rv-b', 'changes', H);
  const last = f.review('rv-b', 'changes', H);
  refused(() => f.dismiss(last), /최상위가 아님/);
  assert.equal(f.rows().length, 0);
  const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-rd-link-')), 'repo');
  fs.symlinkSync(REPO, link);
  const g = fixture({repoPath: link});
  g.review('rv-a', 'pass', H);
  g.review('rv-b', 'changes', H);
  g.dismiss(g.review('rv-b', 'changes', H));
  assert.equal(g.check(H).result, DISMISSED_RESULT);
});

test('M24. 0바이트 파일의 1번 줄 근거는 거절하고, 끝 줄바꿈 없는 한 줄 파일의 1번 줄은 받는다', () => {
  const at = place => body(`- 1 | 중요 | ${place} | 내용 | 재현: -`);
  const f = fixture();
  f.review('rv-a', 'pass', H);
  f.review('rv-b', 'changes', H, at('src/empty.mjs:1'));
  const last = f.review('rv-b', 'changes', H, at('src/empty.mjs:1'));
  refused(() => f.dismiss(last, {finding: '1=src/empty.mjs:1'}), /파일 줄 수\(0\)를 넘음/);
  assert.equal(f.rows().length, 0);
  const g = fixture();
  g.review('rv-a', 'pass', H);
  g.review('rv-b', 'changes', H, at('src/nonl.mjs:1'));
  g.dismiss(g.review('rv-b', 'changes', H, at('src/nonl.mjs:1')), {finding: '1=src/nonl.mjs:1'});
  assert.equal(g.check(H).result, DISMISSED_RESULT);
});

test('짧은 head로는 기각 길이 열리지 않는다(40자리만)', () => {
  const f = fixture();
  f.m1();
  assert.equal(f.check(H.slice(0, 12)).result, '같은 커밋 검수 changes');
});

test('기각 기록이 없으면 기존 changes 거절 이유가 그대로 보인다', () => {
  const f = fixture();
  f.review('rv-a', 'pass', H);
  f.review('rv-b', 'changes', H);
  const g = f.gate();
  assert.equal(g.verdict, 'reject');
  assert.ok(g.reasons.includes('검수 대조: 같은 커밋 검수 changes'));
  assert.deepEqual(g.dismissed, []);
});

test('parseFindings: 줄 모양과 심각도, 지적 없음, 번호 겹침, 절 둘', () => {
  assert.deepEqual(parseFindings(body('- a-1 | 사소 | f:1 | 내용 | 재현: x')).findings, [{id: 'a-1', severity: '사소'}]);
  assert.deepEqual(parseFindings(body('- 없음')), {ok: true, findings: []});
  assert.equal(parseFindings(body('- 1 | 중요 | f:1 | a | 재현: -', '- 1 | 중요 | f:2 | b | 재현: -')).ok, false);
  assert.equal(parseFindings(body('- 1 | 높음 | f:1 | a | 재현: -')).ok, false);
  assert.equal(parseFindings(body('- 1 | 중요 | f:1 | a')).ok, false);
  assert.equal(parseFindings(body('설명 줄')).ok, false);
  assert.equal(parseFindings(`${body('- 없음')}\n## 지적\n- 없음\n`).ok, false);
  assert.equal(parseFindings(null).ok, false);
  assert.equal(parseFindings(body('- a-1 | 사소 | f:1 | 내용 | 재현:')).ok, false);
  assert.equal(parseFindings(body('- 1 | 사소 | f:0 | 내용 | 재현: x')).ok, false);
  assert.deepEqual(lineRange('src/a.mjs:3-5'), {file: 'src/a.mjs', from: 3, to: 5});
  assert.equal(lineRange('src/a.mjs:5-3'), null);
});

test('관문 금지 경로 표에 새 판정 파일이 들어 있다', () => {
  assert.equal(forbiddenGroup('src/review-dismissal.mjs'), '관문 판정 재료');
  assert.equal(forbiddenGroup('src/review-dismiss-command.mjs'), '관문 판정 재료');
});

test('반박 재판정 결과가 앞 지적을 다시 적지 않으면 최신 파일의 지적만 기준이다(철회로 본다)', () => {
  const f = fixture();
  f.review('rv-a', 'pass', H);
  const first = body('- 1 | 치명 | src/x.mjs:10 | 데이터 손실 | 재현: -', '- 2 | 중요 | src/y.mjs:3 | 다른 지적 | 재현: -');
  f.review('rv-b', 'changes', H, first);
  const last = f.review('rv-b', 'changes', H, body('- 2 | 중요 | src/y.mjs:3 | 유지 | 재현: -'));
  refused(() => f.dismiss(last, {finding: '1=src/x.mjs:10'}), /덮지 못함|행이 없음/);
  f.dismiss(last, {finding: '2=src/y.mjs:3'});
  assert.equal(f.check(H).result, DISMISSED_RESULT);
});

test('명령줄: --help는 사용법을 보이고, 책임이 없는 역할의 기록은 종료 코드 1로 거절되며 기록이 남지 않는다', () => {
  const f = fixture();
  f.review('rv-a', 'pass', H);
  f.review('rv-b', 'changes', H);
  const last = f.review('rv-b', 'changes', H);
  const cli = path.resolve(path.dirname(fileURLToPath(new URL(import.meta.url))), '..', 'src', 'cli.mjs');
  const env = {...process.env, KADAN_HOME: f.home, KADAN_NOTIFY: 'off', KADAN_WINDOW: 'none'};
  const run = (args, role) => spawnSync(process.execPath, [cli, 'review-dismiss', ...args],
    {env: {...env, KADAN_ROLE: role}, encoding: 'utf8'});
  const help = run(['--help'], OWNER);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--table <판정표 절대경로>/);
  const file = f.table([[last, '1', 'src/x.mjs:10']]);
  const args = [WORK, '--execution', last, '--sha', H, '--table', file, '--finding', '1=src/x.mjs:10'];
  const denied = run(args, 'wk-test');
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /책임 감독·슈퍼감독·사용자만/);
  assert.equal(f.rows().length, 0);
  const ok = run(args, OWNER);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(f.rows().length, 1);
});

test('명령: 기록하면 출력에 근거·기록 ID·판정표를 적고 한 줄이 아닌 메모는 거절한다', () => {
  const f = fixture();
  f.review('rv-a', 'pass', H);
  f.review('rv-b', 'changes', H);
  const last = f.review('rv-b', 'changes', H);
  const table = f.table([[last, '1', 'src/x.mjs:10']]);
  const ask = {execution: last, sha: H, finding: '1=src/x.mjs:10', table}, who = {home: f.home, by: OWNER};
  const text = reviewDismissCommand([WORK], {...ask, note: '호출 경로 없음'}, who);
  for (const part of [last, 'src/x.mjs:10', table, f.rows()[0].id]) assert.ok(text.includes(part), part);
  assert.match(text, new RegExp(`merge-check repo/w --head ${H}`));
  assert.equal(f.rows()[0].note, '호출 경로 없음');
  assert.equal(f.rows()[0].table.path, table);
  refused(() => reviewDismissCommand([WORK], {...ask, note: '두\n줄'}, who), /한 줄/);
});
