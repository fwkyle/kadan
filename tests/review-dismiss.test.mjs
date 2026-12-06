import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {CardStore} from '../src/card-store.mjs';
import {cardCommand} from '../src/card-command.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {setRepoPolicy} from '../src/autopilot-repo-policy.mjs';
import {mergeCheck, formatMergeCheck} from '../src/merge-check.mjs';
import {mergeGate, formatMergeGate, forbiddenGroup} from '../src/merge-gate.mjs';
import {DISMISSED_RESULT, appendDismissal, parseFindings, readDismissals} from '../src/review-dismissal.mjs';
import {recordDismissal, reviewDismissCommand} from '../src/review-dismiss-command.mjs';

// Why: 검수자 한 명만 changes이고 그 지적을 근거와 함께 기각한 경우에만 머지 판정이 통과해야 한다. 조건이 하나라도 빠지면 지금처럼 거절이다.
const H = 'a'.repeat(40), H2 = 'c'.repeat(40), GH = 'acme/app', OWNER = '감독', WORK = 'repo/w';
const FINDING = '- 1 | 중요 | src/x.mjs:10 | 호출 경로 없음 | 재현: 없음';
const body = (...lines) => `# 검수\n\n## 지적\n${lines.join('\n')}\n\n## 후속 후보\n- 없음\n`;

function fixture({autopilot = false} = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-review-dismiss-'));
  const repoDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-rd-repo-')));
  assert.equal(spawnSync('git', ['-C', repoDir, 'init', '--quiet'], {encoding: 'utf8'}).status, 0);
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  const store = new WorkStore(home), cards = new CardStore(home);
  store.create({key: WORK, title: '업무', goal: '결과', scope: '범위', acceptance: '조건', owner: OWNER, repoPath: repoDir});
  setRepoPolicy(home, {repo: GH, deployBranch: '없음', nightMerge: '허용', by: 'test', record: () => {}});
  if (autopilot) {
    const until = new Date(Date.now() + 3_600_000).toISOString();
    appendLedger({kind: 'autopilot', phase: 'on', by: '사람', text: '자자', viaChat: false, until,
      to: [], delivered: [], t: new Date().toISOString()}, home);
  }
  let round = 0;
  // 검수 실행 하나를 만들어 결과를 등록하고 실행 키를 돌려준다.
  const review = (role, outcome, sha, text = body(FINDING)) => {
    round++;
    const reviewBody = `# 검수\n\n## 읽고 시작할 것\n- ${home}/AGENTS.md — 규칙\n`;
    store.change(WORK, 'execute', {title: `검수${round}`, body: reviewBody, phase: 'review', round: String(round)},
      {revision: store.get(WORK).revision, by: OWNER, note: '검수 등록'});
    const key = store.get(WORK).executions.at(-1).key;
    cards.update(key, {status: 'assigned', scope: '범위', board: 'b', role, rallyId: 'w', rallyTitle: '업무',
      rallyRound: String(round), rallyStep: 'review'},
      {revision: cards.get(key).revision, by: OWNER, note: '발령', manual: true});
    const card = cards.get(key);
    fs.writeFileSync(card.resultPath, text);
    cardCommand(['report', key], {revision: card.revision, outcome, sha}, {home, by: role});
    return key;
  };
  const dismiss = (execution, {by = OWNER, sha = H, finding = '1=src/x.mjs:10', note} = {}) =>
    recordDismissal(WORK, {execution, sha, finding, ...(note ? {note} : {})}, {home, by});
  const check = head => mergeCheck(WORK, {head}, {home});
  // 검증 없이 기록 줄을 직접 쓴다: 판정이 기록만 믿지 않는지 보려는 시험용이다.
  const raw = (execution, sha) => appendDismissal(home, {
    kind: 'review-dismiss', work: WORK, execution, role: 'rv-b', sha, by: OWNER, note: '',
    findings: [{id: '1', at: 'src/x.mjs:10'}], at: new Date().toISOString(),
  });
  const rows = () => readDismissals(home, WORK);
  // 기각 조건을 채운 기본 장면(M1): A pass@H, B changes@H 두 번(반박 재판정), 기각 기록.
  const m1 = () => {
    review('rv-a', 'pass', H);
    review('rv-b', 'changes', H);
    const last = review('rv-b', 'changes', H);
    return {last, ...dismiss(last)};
  };
  const pr = () => ({url: `https://github.com/${GH}/pull/7`, number: 7, state: 'OPEN', isDraft: false,
    mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
    headRefOid: H, baseRefName: 'main', changedFiles: 1});
  const input = () => JSON.stringify({pr: pr(), files: [{filename: 'src/a.mjs', status: 'modified'}],
    requiredChecks: [{name: 'ci', state: 'SUCCESS', bucket: 'pass'}],
    repo: {mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: true}});
  const gate = () => mergeGate(WORK, input(), {home, by: '슈퍼', deps: {origin: () => GH}});
  return {home, store, cards, review, dismiss, check, raw, rows, m1, gate};
}

const refused = (fn, pattern) => assert.throws(fn, error => pattern.test(error.message));

test('M1. 다른 검수자 pass, 한 명 changes 두 번(반박), 기각 기록, 치명 없음이면 머지 가능 + 근거를 보인다', () => {
  const f = fixture({autopilot: true}), {last} = f.m1();
  const r = f.check(H);
  assert.equal(r.result, DISMISSED_RESULT);
  assert.equal(r.reviewSha, H);
  assert.equal(r.dismissed.length, 1);
  assert.equal(r.dismissed[0].execution, last);
  assert.equal(r.dismissed[0].by, OWNER);
  assert.deepEqual(r.dismissed[0].findings, [{id: '1', severity: '중요', at: 'src/x.mjs:10'}]);
  const text = formatMergeCheck(r);
  assert.match(text, /결과: 같음\(기각 있음\)/);
  assert.ok(text.includes(last) && text.includes('src/x.mjs:10') && text.includes(OWNER));
  assert.doesNotMatch(text, /!!/);
  const g = f.gate();
  assert.equal(g.verdict, 'pass'); assert.deepEqual(g.reasons, []);
  assert.equal(g.reviewResult, DISMISSED_RESULT);
  assert.equal(g.dismissed[0].execution, last);
  assert.match(formatMergeGate(g), /검수 기각 근거: .*src\/x\.mjs:10/s);
  const [note] = readLedger(f.home).filter(e => e.kind === 'autopilot-note');
  assert.equal(note.verdict, 'pass');
  for (const part of ['src/x.mjs:10', last, OWNER]) assert.ok(note.reason.includes(part), note.reason);
  assert.match(note.text, /검수 기각 1건/);
});

test('M1. 지적이 여럿이면 번호마다 근거가 있어야 기록되고, 게이트 기록에 근거가 모두 남는다', () => {
  const f = fixture({autopilot: true});
  f.review('rv-a', 'pass', H);
  const text = body('- 1 | 중요 | src/a.mjs:1 | 가 | 재현: -', '- 2 | 사소 | src/b.mjs:2 | 나 | 재현: -');
  f.review('rv-b', 'changes', H, text);
  const last = f.review('rv-b', 'changes', H, text);
  refused(() => f.dismiss(last, {finding: '1=src/a.mjs:1'}), /덮지 못함/);
  assert.equal(f.rows().length, 0);
  f.dismiss(last, {finding: ['1=src/a.mjs:1', '2=src/b.mjs:2-4']});
  assert.equal(f.check(H).result, DISMISSED_RESULT);
  const g = f.gate();
  assert.equal(g.verdict, 'pass');
  const [note] = readLedger(f.home).filter(e => e.kind === 'autopilot-note');
  assert.ok(note.reason.includes('src/a.mjs:1') && note.reason.includes('src/b.mjs:2-4'), note.reason);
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

test('M4. 결과 파일을 읽을 수 없거나 지적 줄 모양이 틀리면 거절한다(실패 닫힘)', () => {
  const f = fixture();
  f.review('rv-a', 'pass', H);
  const bad = body('- 1 | 심각 | src/x.mjs:10 | 모양 틀림');
  f.review('rv-b', 'changes', H, bad);
  const last = f.review('rv-b', 'changes', H, bad);
  refused(() => f.dismiss(last), /지적 줄을 읽지 못함/);
  const g = fixture();
  g.review('rv-a', 'pass', H);
  g.review('rv-b', 'changes', H, '# 검수\n지적 절 없음\n');
  const last2 = g.review('rv-b', 'changes', H, '# 검수\n지적 절 없음\n');
  refused(() => g.dismiss(last2), /`## 지적` 절이 없음/);
  const h = fixture();
  h.review('rv-a', 'pass', H);
  h.review('rv-b', 'changes', H, body('- 없음'));
  const last3 = h.review('rv-b', 'changes', H, body('- 없음'));
  refused(() => h.dismiss(last3), /기각할 지적이 없음/);
});

test('M5. 반박 재판정이 없으면(changes 실행이 하나뿐) 거절이다', () => {
  const f = fixture();
  f.review('rv-a', 'pass', H);
  const only = f.review('rv-b', 'changes', H);
  refused(() => f.dismiss(only), /반박 재판정이 없음/);
  f.raw(only, H);
  assert.equal(f.check(H).result, '같은 커밋 검수 changes');
  assert.equal(f.gate().verdict, 'reject');
});

test('M5. 앞의 changes가 다른 head였으면 반박으로 세지 않는다', () => {
  const f = fixture();
  f.review('rv-a', 'pass', H);
  f.review('rv-b', 'changes', H2);
  const last = f.review('rv-b', 'changes', H);
  refused(() => f.dismiss(last), /반박 재판정이 없음/);
});

test('M6. 기록의 SHA가 head와 다르거나 다른 검수자의 pass가 다른 head면 거절이다', () => {
  const f = fixture();
  f.review('rv-a', 'pass', H);
  f.review('rv-b', 'changes', H);
  const last = f.review('rv-b', 'changes', H);
  refused(() => f.dismiss(last, {sha: H2}), /기각 기록이 없음|changes 검수가 이 head를 본 것이 아님|전원이 같은 40자리/);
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
  for (const bad of ['1=src/x.mjs', '1=x.mjs:abc', '1=', '1', '1=src/x.mjs:10 줄']) {
    refused(() => f.dismiss(last, {finding: bad}), /<지적번호>=<파일:줄>/);
  }
  refused(() => recordDismissal(WORK, {execution: last, sha: H}, {home: f.home, by: OWNER}), /--finding이 필요/);
  refused(() => f.dismiss(last, {finding: '9=src/x.mjs:10'}), /덮지 못함/);
  refused(() => f.dismiss(last, {finding: ['1=src/x.mjs:10', '9=src/y.mjs:1']}), /덮지 못함/);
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
  refused(() => f.dismiss(last), /전원이 같은 40자리 head의 pass가 아님/);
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
  f.review('rv-b', 'changes', H, body(FINDING, '- 2 | 중요 | src/z.mjs:5 | 새 지적 | 재현: -'));
  assert.equal(f.check(H).result, '같은 커밋 검수 changes');
  assert.equal(f.gate().verdict, 'reject');
});

test('짧은 head로는 기각 길이 열리지 않는다(40자리만)', () => {
  const f = fixture();
  f.m1();
  assert.equal(f.check(H.slice(0, 12)).result, '같은 커밋 검수 changes');
});

test('기각 기록이 있어도 기존 changes 거절 이유는 그대로 보인다(Autopilot 꺼짐이면 기록 없음)', () => {
  const f = fixture();
  f.review('rv-a', 'pass', H);
  f.review('rv-b', 'changes', H);
  const g = f.gate();
  assert.equal(g.verdict, 'reject');
  assert.ok(g.reasons.includes('검수 대조: 같은 커밋 검수 changes'));
  assert.deepEqual(g.dismissed, []);
});

test('parseFindings: 줄 모양과 심각도, 지적 없음, 번호 겹침', () => {
  assert.deepEqual(parseFindings(body('- a-1 | 사소 | f:1 | 내용 | 재현: x')).findings, [{id: 'a-1', severity: '사소'}]);
  assert.deepEqual(parseFindings(body('- 없음')), {ok: true, findings: []});
  assert.equal(parseFindings(body('- 1 | 중요 | f:1 | a', '- 1 | 중요 | f:2 | b')).ok, false);
  assert.equal(parseFindings(body('- 1 | 높음 | f:1 | a')).ok, false);
  assert.equal(parseFindings(body('설명 줄')).ok, false);
  assert.equal(parseFindings(null).ok, false);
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
  refused(() => f.dismiss(last, {finding: '1=src/x.mjs:10'}), /덮지 못함/);
  f.dismiss(last, {finding: '2=src/y.mjs:3'});
  assert.equal(f.check(H).result, DISMISSED_RESULT);
});

test('명령줄: --help는 사용법을 보이고, 책임이 없는 역할의 기록은 종료 코드 1로 거절되며 기록이 남지 않는다', () => {
  const f = fixture();
  f.review('rv-a', 'pass', H);
  f.review('rv-b', 'changes', H);
  const last = f.review('rv-b', 'changes', H);
  const cli = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'src', 'cli.mjs');
  const env = {...process.env, KADAN_HOME: f.home, KADAN_NOTIFY: 'off', KADAN_WINDOW: 'none'};
  const run = (args, role) => spawnSync(process.execPath, [cli, 'review-dismiss', ...args],
    {env: {...env, KADAN_ROLE: role}, encoding: 'utf8'});
  const help = run(['--help'], OWNER);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--finding <지적번호>=<파일:줄>/);
  const args = [WORK, '--execution', last, '--sha', H, '--finding', '1=src/x.mjs:10'];
  const denied = run(args, 'wk-test');
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /책임 감독·슈퍼감독·사용자만/);
  assert.equal(f.rows().length, 0);
  const ok = run(args, OWNER);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(f.rows().length, 1);
});

test('명령: --help는 사용법을 보이고, 기록하면 출력에 근거와 다음 확인을 적는다', () => {
  const f = fixture();
  assert.match(reviewDismissCommand([], {help: true}, {home: f.home, by: OWNER}), /kadan review-dismiss/);
  f.review('rv-a', 'pass', H);
  f.review('rv-b', 'changes', H);
  const last = f.review('rv-b', 'changes', H);
  const ask = {execution: last, sha: H, finding: '1=src/x.mjs:10'}, who = {home: f.home, by: OWNER};
  const text = reviewDismissCommand([WORK], {...ask, note: '호출 경로 없음'}, who);
  assert.ok(text.includes(last) && text.includes('src/x.mjs:10'));
  assert.match(text, /merge-check repo\/w --head a{40}/);
  assert.equal(f.rows()[0].note, '호출 경로 없음');
  refused(() => reviewDismissCommand([WORK], {...ask, note: '두\n줄'}, who), /한 줄/);
});
