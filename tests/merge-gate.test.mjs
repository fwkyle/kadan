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
import {mergeGate, mergeGateCommand, forbiddenGroup} from '../src/merge-gate.mjs';
import {summarizeAutopilot} from '../src/autopilot-summary.mjs';

// Why: Autopilot 중 PR을 밤에 머지해도 되는지 코드가 판정한다. 하나라도 애매하면 거절(아침으로 보류)이어야 한다.
const H = 'a'.repeat(40), OTHER = 'b'.repeat(40), GH = 'acme/app';

// 기본 정책은 엄격(strict)이다: 완화(relaxed)가 생기기 전의 시험이 그대로 엄격 저장소의 기대값이 된다.
function fixture({policy = {deployBranch: '없음', nightMerge: '허용', mergeGate: 'strict'}, autopilot = null} = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-merge-gate-'));
  const repoDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-mg-repo-')));
  assert.equal(spawnSync('git', ['-C', repoDir, 'init', '--quiet'], {encoding: 'utf8'}).status, 0);
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  const store = new WorkStore(home), cards = new CardStore(home);
  store.create({key: 'repo/w', title: '업무', goal: '결과', scope: '범위', acceptance: '조건', owner: '감독', repoPath: repoDir});
  if (policy) setRepoPolicy(home, {repo: GH, ...policy, by: 'test', record: () => {}});
  if (autopilot) appendLedger({kind: 'autopilot', phase: 'on', by: '사람', text: '자자', viaChat: false, until: new Date(Date.now() + 3_600_000).toISOString(), to: [], delivered: [], t: new Date().toISOString(), ...autopilot}, home);
  let round = 0;
  const review = (outcome, sha, role = 'rv-test') => {
    round++;
    store.change('repo/w', 'execute', {title: `검수${round}`, body: `# 검수\n\n## 읽고 시작할 것\n- ${home}/AGENTS.md — 규칙\n`, phase: 'review', round: String(round)}, {revision: store.get('repo/w').revision, by: '감독', note: '검수 등록'});
    const key = store.get('repo/w').executions.at(-1).key;
    cards.update(key, {status: 'assigned', scope: '범위', board: 'b', role, rallyId: 'w', rallyTitle: '업무', rallyRound: String(round), rallyStep: 'review'},
      {revision: cards.get(key).revision, by: '감독', note: '발령', manual: true});
    const card = cards.get(key);
    fs.writeFileSync(card.resultPath, `검수 결과 ${key}`);
    cardCommand(['report', key], {revision: card.revision, outcome, sha}, {home, by: role});
  };
  const pr = (over = {}) => ({url: `https://github.com/${GH}/pull/7`, number: 7, state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', headRefOid: H, baseRefName: 'main',
    changedFiles: 1, ...over});
  const PASS = [{name: 'ci', state: 'SUCCESS', bucket: 'pass'}];
  const F = (...names) => names.map(filename => ({filename, status: 'modified'}));
  const REPO = {mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: true};
  const input = (o = {}) => JSON.stringify({pr: o.pr ?? pr(), repo: Object.hasOwn(o, 'repo') ? o.repo : REPO, files: Object.hasOwn(o, 'files') ? o.files : F('src/a.mjs'), ...(Object.hasOwn(o, 'requiredChecks') ? (o.requiredChecks === undefined ? {} : {requiredChecks: o.requiredChecks}) : {requiredChecks: PASS}), ...(Object.hasOwn(o, 'checkRuns') ? {checkRuns: o.checkRuns} : {})});
  const gate = (raw = input(), deps = {}) => mergeGate('repo/w', raw, {home, by: '슈퍼', deps: {origin: () => GH, ...deps}});
  const notes = () => readLedger(home).filter(e => e.kind === 'autopilot-note');
  return {home, store, review, pr, input, gate, notes, F};
}

const good = f => { f.review('pass', H); return f; };

test('1. 모든 조건이 맞으면 통과하고, Autopilot이 켜져 있으면 gate pass를 남긴다', () => {
  const f = good(fixture({autopilot: {}}));
  const r = f.gate();
  assert.equal(r.verdict, 'pass'); assert.deepEqual(r.reasons, []);
  assert.equal(r.pr, `${GH}#7`);
  const [n] = f.notes();
  assert.equal(f.notes().length, 1);
  assert.equal(n.noteKind, 'gate'); assert.equal(n.verdict, 'pass'); assert.equal(n.pr, `${GH}#7`); assert.equal(n.sha, H); assert.equal(n.work, 'repo/w');
});

test('1. Autopilot이 꺼져 있으면 판정만 하고 기록하지 않는다', () => {
  const f = good(fixture());
  const r = f.gate();
  assert.equal(r.verdict, 'pass'); assert.equal(r.recorded, false);
  assert.equal(f.notes().length, 0);
  const out = mergeGateCommand(['repo/w'], {}, {home: f.home, by: '슈퍼', stdin: () => f.input(), deps: {origin: () => GH}});
  assert.match(out.text, /기록 없음\(Autopilot 꺼짐\)/);
});

test('1. 거절도 Autopilot이 켜져 있으면 gate reject를 한 줄 남긴다', () => {
  const f = good(fixture({autopilot: {}}));
  const r = f.gate(f.input({pr: f.pr({isDraft: true})}));
  assert.equal(r.verdict, 'reject');
  assert.equal(f.notes()[0].verdict, 'reject');
});

test('2. 검수 SHA가 앞 7자리만 같으면 거절한다 (sameCommit 너그러움 차단)', () => {
  const f = fixture(); f.review('pass', H.slice(0, 7));
  const r = f.gate();
  assert.equal(r.verdict, 'reject');
  assert.ok(r.reasons.some(x => x.includes('40자리')));
});

test('2. PR head가 40자리가 아니면 거절한다', () => {
  const f = good(fixture());
  const r = f.gate(f.input({pr: f.pr({headRefOid: H.slice(0, 12)})}));
  assert.equal(r.verdict, 'reject');
  assert.ok(r.reasons.some(x => x.includes('40자리')));
});

test('3. 다른 커밋의 PASS만 있으면 거절한다', () => {
  const f = fixture(); f.review('pass', OTHER);
  const r = f.gate();
  assert.equal(r.verdict, 'reject'); assert.equal(r.reviewResult, '다름');
});

test('3. 같은 커밋 검수가 changes이면 거절한다', () => {
  const f = fixture(); f.review('pass', H); f.review('changes', H);
  const r = f.gate();
  assert.equal(r.verdict, 'reject'); assert.equal(r.reviewResult, '같은 커밋 검수 changes');
});

test('3. 검수가 없으면 거절한다', () => {
  const f = fixture();
  assert.equal(f.gate().verdict, 'reject');
});

test('4. requiredChecks가 없거나 비었으면 거절한다', () => {
  const f = good(fixture());
  for (const requiredChecks of [undefined, null, []]) {
    const r = f.gate(f.input({requiredChecks}));
    assert.equal(r.verdict, 'reject'); assert.ok(r.reasons.some(x => x.includes('필수 검사 없음')));
  }
});

test('4. 필수 검사에 skipping·fail이 하나라도 있으면 거절한다', () => {
  const f = good(fixture());
  for (const bucket of ['skipping', 'fail', 'pending']) {
    const r = f.gate(f.input({requiredChecks: [{name: 'a', state: 'SUCCESS', bucket: 'pass'}, {name: 'b', state: 'X', bucket}]}));
    assert.equal(r.verdict, 'reject', bucket);
  }
});

test('5. 파일 수가 changedFiles와 다르면(3,000개 초과로 잘린 경우 포함) 거절한다', () => {
  const f = good(fixture());
  const r = f.gate(f.input({pr: f.pr({changedFiles: 3000})}));
  assert.equal(r.verdict, 'reject'); assert.ok(r.reasons.some(x => x.includes('개수가 맞지 않음')));
});

test('6. 금지 경로는 무리마다 거절하고, src/cli.mjs만 바뀐 PR은 막지 않는다', () => {
  const f = good(fixture());
  for (const p of ['.github/workflows/x.yml', 'package.json', 'sub/CLAUDE.md', 'src/autopilot-guard.mjs', 'src/merge-gate.mjs', '.env.local', 'bun.lockb', 'a/AGENTS.md', 'x.pem']) {
    const r = f.gate(f.input({pr: f.pr({changedFiles: 2}), files: f.F('src/a.mjs', p)}));
    assert.equal(r.verdict, 'reject', p); assert.ok(r.reasons.some(x => x.includes('금지 경로')), p);
  }
  assert.equal(forbiddenGroup('src/cli.mjs'), null);
  const ok = f.gate(f.input({files: f.F('src/cli.mjs')}));
  assert.equal(ok.verdict, 'pass');
});

test('7. draft·CONFLICTING·UNKNOWN·MERGED는 거절한다', () => {
  const f = good(fixture());
  for (const over of [{isDraft: true}, {mergeable: 'CONFLICTING'}, {mergeStateStatus: 'UNKNOWN'}, {mergeStateStatus: 'BLOCKED'}, {state: 'MERGED'}]) {
    assert.equal(f.gate(f.input({pr: f.pr(over)})).verdict, 'reject', JSON.stringify(over));
  }
  assert.equal(f.gate(f.input({pr: f.pr({mergeStateStatus: 'HAS_HOOKS'})})).verdict, 'pass');
});

test('8. PR 저장소와 업무 origin이 다르면 거절하고, 업무가 열려 있지 않아도 거절한다', () => {
  const f = good(fixture());
  assert.equal(f.gate(f.input(), {origin: () => 'other/repo'}).verdict, 'reject');
  assert.equal(f.gate(f.input(), {origin: () => null}).verdict, 'reject');
  f.store.change('repo/w', 'update', {status: 'hold'}, {revision: f.store.get('repo/w').revision, by: '감독', note: '보류'});
  const r = f.gate();
  assert.equal(r.verdict, 'reject'); assert.ok(r.reasons.some(x => x.includes('업무가 열려 있지 않음')));
});

test('9. 정책 night-merge-forbidden·deploy-branch는 --allow가 없으면 거절하고, 그 키에 allow가 있으면 통과한다', () => {
  for (const [policy, why] of [[{deployBranch: '없음', nightMerge: '금지'}, 'night-merge-forbidden'], [{deployBranch: 'main', nightMerge: '허용'}, 'deploy-branch']]) {
    const none = good(fixture({policy}));
    const r0 = none.gate();
    assert.equal(r0.verdict, 'reject', why); assert.ok(r0.reasons.some(x => x.includes(why)));
    const allowed = good(fixture({policy, autopilot: {allow: [GH]}}));
    const r1 = allowed.gate();
    assert.equal(r1.verdict, 'pass', why); assert.equal(r1.allowApplied, why);
    assert.match(mergeGateCommand(['repo/w'], {}, {home: allowed.home, by: '슈퍼', stdin: () => allowed.input(), deps: {origin: () => GH}}).text, /kyle 허용\(--allow\)/);
    const wrongKey = good(fixture({policy, autopilot: {allow: ['other/repo']}}));
    assert.equal(wrongKey.gate().verdict, 'reject', `${why} 다른 키`);
  }
});

test('9. allow가 있어도 Autopilot이 꺼져 있으면 허용은 없다', () => {
  const f = good(fixture({policy: {deployBranch: '없음', nightMerge: '금지'}, autopilot: {allow: [GH], until: new Date(Date.now() - 1000).toISOString(), t: new Date(Date.now() - 7_200_000).toISOString()}}));
  assert.equal(f.gate().verdict, 'reject');
});

test('9. allow는 다른 조건(검수·검사)을 풀지 않는다', () => {
  const f = fixture({policy: {deployBranch: 'main', nightMerge: '허용'}, autopilot: {allow: [GH]}});
  assert.equal(f.gate().verdict, 'reject');
});

test('10. 정책 파일 손상(setup-needed)은 allow가 있어도 거절한다. 값 없음은 setup-needed가 아니라 기본 허용(배포 설정이 없을 때)', () => {
  const unset = good(fixture({policy: null, autopilot: {allow: [GH]}}));
  const r = unset.gate();
  assert.equal(r.verdict, 'pass'); assert.equal(r.policy.action, 'merge');
  const broken = good(fixture({autopilot: {allow: [GH]}}));
  fs.writeFileSync(path.join(broken.home, 'autopilot-repo-policy.json'), '{손상');
  const r2 = broken.gate();
  assert.equal(r2.verdict, 'reject'); assert.ok(r2.reasons.some(x => x.includes('setup-needed')));
});

test('입력이 JSON이 아니거나 칸이 틀리면 사용 오류(종료 코드 2)다', () => {
  const f = good(fixture());
  for (const raw of ['not json', '{}', JSON.stringify({pr: {url: 1}}), JSON.stringify({pr: f.pr({isDraft: 'no'})}), JSON.stringify({pr: f.pr(), requiredChecks: 'x'})]) {
    assert.throws(() => f.gate(raw), e => e.exitCode === 2, raw);
  }
  assert.throws(() => mergeGate('없는키', f.input(), {home: f.home}), e => e.exitCode === 2);
});

test('14. 옛 문구 "밤 저장소 정책"이 src/와 gui/src/에 남아 있지 않다', () => {
  const root = path.resolve(path.dirname(fileURLToPath(new URL(import.meta.url))), '..');
  const walk = dir => fs.existsSync(dir) ? fs.readdirSync(dir, {withFileTypes: true}).flatMap(e => e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]) : [];
  const hits = [...walk(path.join(root, 'src')), ...walk(path.join(root, 'gui', 'src'))].filter(f => fs.readFileSync(f, 'utf8').includes('밤 저장소 정책'));
  assert.deepEqual(hits, []);
});

// ---- 검수 changes 반영 (F1~F4, F7) ----
test('F1. 빈 filename·문자열 원소·이름/상태 없는 검사는 사용 오류(종료 코드 2)다', () => {
  const f = good(fixture());
  const bad = [
    f.input({files: [{filename: '', status: 'modified'}]}),
    f.input({files: ['src/a.mjs']}),
    f.input({files: [{status: 'modified'}]}),
    f.input({requiredChecks: [{state: 'SUCCESS', bucket: 'pass'}]}),
    f.input({requiredChecks: [{name: 'ci', bucket: 'pass'}]}),
    f.input({requiredChecks: [{name: 'ci', state: 'SUCCESS', bucket: ''}]}),
    f.input({requiredChecks: ['ci']}),
  ];
  for (const raw of bad) assert.throws(() => f.gate(raw), e => e.exitCode === 2, raw.slice(0, 120));
});

test('F2. 대문자 head·앞뒤 공백 head는 맞춰 주지 않고 거절한다', () => {
  const f = good(fixture());
  for (const head of [H.toUpperCase(), ` ${H}`, `${H}\n`]) {
    const r = f.gate(f.input({pr: f.pr({headRefOid: head})}));
    assert.equal(r.verdict, 'reject', JSON.stringify(head));
    assert.ok(r.reasons.some(x => x.includes('소문자 40자리')), JSON.stringify(head));
  }
});

test('F3. rename의 옛 경로가 금지 경로면 거절하고, 옛 경로가 없는 rename도 거절한다', () => {
  const f = good(fixture());
  for (const old of ['.github/workflows/x.yml', 'package.json', 'src/autopilot-guard.mjs']) {
    const r = f.gate(f.input({files: [{filename: 'docs/moved.txt', status: 'renamed', previous_filename: old}]}));
    assert.equal(r.verdict, 'reject', old); assert.ok(r.reasons.some(x => x.includes('금지 경로')), old);
  }
  const noOld = f.gate(f.input({files: [{filename: 'docs/moved.txt', status: 'renamed'}]}));
  assert.equal(noOld.verdict, 'reject'); assert.ok(noOld.reasons.some(x => x.includes('옛 경로')));
  const fine = f.gate(f.input({files: [{filename: 'docs/b.txt', status: 'renamed', previous_filename: 'docs/a.txt'}]}));
  assert.equal(fine.verdict, 'pass');
});

test('F3. 여러 페이지로 나뉜 REST 응답을 펼쳐 개수를 맞춘다', () => {
  const f = good(fixture());
  const pages = [f.F('a.txt', 'b.txt'), f.F('c.txt')];
  assert.equal(f.gate(f.input({pr: f.pr({changedFiles: 3}), files: pages})).verdict, 'pass');
  const r = f.gate(f.input({pr: f.pr({changedFiles: 4}), files: pages}));
  assert.equal(r.verdict, 'reject'); assert.ok(r.reasons.some(x => x.includes('개수가 맞지 않음')));
  const hidden = f.gate(f.input({pr: f.pr({changedFiles: 3}), files: [f.F('a.txt'), f.F('package.json', 'c.txt')]}));
  assert.equal(hidden.verdict, 'reject', '둘째 페이지의 금지 경로도 잡힌다');
});

test('F3. 맨 위 files가 없으면 사용 오류(종료 코드 2)다', () => {
  const f = good(fixture());
  assert.throws(() => f.gate(JSON.stringify({pr: f.pr(), requiredChecks: [{name: 'ci', state: 'SUCCESS', bucket: 'pass'}]})), e => e.exitCode === 2);
  assert.throws(() => f.gate(f.input({files: 'x'})), e => e.exitCode === 2);
});

test('F4. 관문 기록의 PR 키는 소문자로 정규화되어 대소문자 다른 머지 기록과 짝지어진다', () => {
  const f = good(fixture({autopilot: {}}));
  f.gate(f.input({pr: f.pr({url: `https://github.com/ACME/App/pull/7`})}));
  assert.equal(f.notes()[0].pr, 'acme/app#7');
});

test('F7. PR 주소의 번호와 pr.number가 다르면 거절한다', () => {
  const f = good(fixture());
  const r = f.gate(f.input({pr: f.pr({number: 8})}));
  assert.equal(r.verdict, 'reject'); assert.ok(r.reasons.some(x => x.includes('pr.number')));
});

// ---- 재검수 changes 반영 (R1~R3) ----
test('R1. 파일 상태 없음·빈 상태·모르는 상태는 사용 오류(종료 코드 2)다', () => {
  const f = good(fixture());
  for (const file of [{filename: 'a.txt'}, {filename: 'a.txt', status: ''}, {filename: 'a.txt', status: '  '}, {filename: 'a.txt', status: 'weird'}, {filename: 'a.txt', status: 5}]) {
    assert.throws(() => f.gate(f.input({files: [file]})), e => e.exitCode === 2, JSON.stringify(file));
  }
  for (const status of ['added', 'removed', 'modified', 'renamed', 'copied', 'changed', 'unchanged']) {
    const file = {filename: 'a.txt', status, ...(['renamed', 'copied'].includes(status) ? {previous_filename: 'b.txt'} : {})};
    assert.equal(f.gate(f.input({files: [file]})).verdict, 'pass', status);
  }
});

test('R1. copied인데 옛 경로가 없으면 거절하고, 옛 경로가 금지 경로인 copied도 거절한다', () => {
  const f = good(fixture());
  const noOld = f.gate(f.input({files: [{filename: 'a.txt', status: 'copied'}]}));
  assert.equal(noOld.verdict, 'reject'); assert.ok(noOld.reasons.some(x => x.includes('옛 경로')));
  const bad = f.gate(f.input({files: [{filename: 'a.txt', status: 'copied', previous_filename: '.github/workflows/x.yml'}]}));
  assert.equal(bad.verdict, 'reject'); assert.ok(bad.reasons.some(x => x.includes('금지 경로')));
});

test('R1. 다른 상태에 previous_filename이 붙어도 그 경로를 금지 경로로 검사한다', () => {
  const f = good(fixture());
  const r = f.gate(f.input({files: [{filename: 'a.txt', status: 'modified', previous_filename: 'package.json'}]}));
  assert.equal(r.verdict, 'reject'); assert.ok(r.reasons.some(x => x.includes('금지 경로')));
});

test('R2. 중복 filename은 changedFiles를 맞춰도 사용 오류(종료 코드 2)로 멈춘다', () => {
  const f = good(fixture());
  assert.throws(() => f.gate(f.input({pr: f.pr({changedFiles: 1}), files: f.F('a.txt', 'a.txt')})), e => e.exitCode === 2 && /겹칩니다/.test(e.message));
  assert.throws(() => f.gate(f.input({pr: f.pr({changedFiles: 1}), files: [f.F('a.txt'), f.F('a.txt')]})), e => e.exitCode === 2);
});

test('R3. merge-gate --help와 JSON 오류 안내가 {pr, files, requiredChecks} 모양을 말한다', () => {
  const cli = path.resolve(path.dirname(fileURLToPath(new URL(import.meta.url))), '..', 'src', 'cli.mjs');
  const env = {...process.env, KADAN_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-mg-help-')), KADAN_NOTIFY: 'off', KADAN_WINDOW: 'none'};
  const help = spawnSync(process.execPath, [cli, 'merge-gate', '--help'], {env, encoding: 'utf8'});
  assert.equal(help.status, 0);
  assert.match(help.stdout, /"files":<gh api --paginate --slurp/);
  assert.match(help.stdout, /requiredChecks/);
  assert.match(help.stdout, /"checkRuns":<gh api --paginate --slurp repos\/<소유자>\/<이름>\/commits\/<head>\/check-runs/);
  const f = good(fixture());
  assert.throws(() => f.gate('not json'), e => e.exitCode === 2 && /"files":\[/.test(e.message));
});

test('M1. 머지 방식은 머지 커밋 → squash → rebase 순으로 허용된 첫 방식을 고르고 명령이 head·저장소를 담는다', () => {
  const f = good(fixture());
  const cases = [[[true, true, true], 'merge'], [[true, false, false], 'merge'], [[false, true, true], 'squash'], [[false, true, false], 'squash'], [[false, false, true], 'rebase']];
  for (const [[m, s, r], want] of cases) {
    const out = f.gate(f.input({repo: {mergeCommitAllowed: m, squashMergeAllowed: s, rebaseMergeAllowed: r}}));
    assert.equal(out.verdict, 'pass'); assert.equal(out.mergeMethod, want);
    assert.equal(out.mergeCommand, `gh pr merge 7 --${want} --match-head-commit ${H} -R ${GH}`);
    assert.match(mergeGateCommand(['repo/w'], {}, {home: f.home, by: '슈퍼', stdin: () => f.input({repo: {mergeCommitAllowed: m, squashMergeAllowed: s, rebaseMergeAllowed: r}}), deps: {origin: () => GH}}).text, new RegExp(`--${want} --match-head-commit ${H} -R ${GH}`));
  }
});

test('M2. 세 칸이 모두 false면 거절하고 명령을 내지 않는다', () => {
  const f = good(fixture());
  const r = f.gate(f.input({repo: {mergeCommitAllowed: false, squashMergeAllowed: false, rebaseMergeAllowed: false}}));
  assert.equal(r.verdict, 'reject'); assert.ok(r.reasons.some(x => x.includes('허용된 머지 방식 없음')));
  assert.equal(r.mergeCommand, null); assert.equal(r.mergeMethod, null);
  assert.doesNotMatch(mergeGateCommand(['repo/w'], {}, {home: f.home, by: '슈퍼', stdin: () => f.input({repo: {mergeCommitAllowed: false, squashMergeAllowed: false, rebaseMergeAllowed: false}}), deps: {origin: () => GH}}).text, /gh pr merge \d/);
});

test('M3. repo가 없거나 칸 타입이 틀리면 사용 오류(종료 코드 2)다', () => {
  const f = good(fixture());
  const bad = [undefined, null, 'x', [], {}, {mergeCommitAllowed: true, squashMergeAllowed: true}, {mergeCommitAllowed: 'true', squashMergeAllowed: true, rebaseMergeAllowed: true}, {mergeCommitAllowed: true, squashMergeAllowed: 1, rebaseMergeAllowed: true}];
  for (const repo of bad) assert.throws(() => f.gate(f.input({repo})), e => e.exitCode === 2, JSON.stringify(repo));
});

test('M4. src/·docs/·README.md에 --squash 고정 문구가 남지 않는다(고르는 방식 설명은 예외)', () => {
  const root = path.resolve(path.dirname(fileURLToPath(new URL(import.meta.url))), '..');
  const walk = d => fs.readdirSync(d, {withFileTypes: true}).flatMap(e => e.isDirectory() ? (e.name === 'daily' || e.name === 'node_modules' ? [] : walk(path.join(d, e.name))) : [path.join(d, e.name)]);
  const files = [...walk(path.join(root, 'src')), ...walk(path.join(root, 'docs')), path.join(root, 'README.md'), path.join(root, 'README.ko.md')].filter(p => fs.existsSync(p) && /\.(mjs|md)$/.test(p));
  const hits = files.flatMap(p => fs.readFileSync(p, 'utf8').split('\n').map((l, i) => [p, i + 1, l]).filter(([, , l]) => /gh pr merge[^`\n]*--squash/.test(l)));
  assert.deepEqual(hits.map(([p, i]) => `${p}:${i}`), []);
});

test('L1. Cruise(끝 시각 없음)에서도 관문이 같이 돈다: --allow 저장·반영, --allow 없는 정책 보류 저장소는 거절(가짜 저장소 이름)', () => {
  for (const policy of [{deployBranch: '없음', nightMerge: '금지'}, {deployBranch: 'main', nightMerge: '허용'}]) {
    const why = policy.nightMerge === '금지' ? 'night-merge-forbidden' : 'deploy-branch';
    const held = good(fixture({policy, autopilot: {level: 'cruise', until: undefined}}));
    const r0 = held.gate();
    assert.equal(r0.verdict, 'reject', why);
    assert.equal(r0.autopilotOn, true, '끝 시각 없는 Cruise도 켜짐');
    assert.ok(r0.reasons.some(x => x.includes(why)));
    const allowed = good(fixture({policy, autopilot: {level: 'cruise', until: undefined, allow: [GH]}}));
    const r1 = allowed.gate();
    assert.equal(r1.verdict, 'pass', why);
    assert.equal(r1.allowApplied, why);
    assert.equal(allowed.notes().at(-1).noteKind, 'gate'); // 켜진 모든 단계에서 gate 기록
  }
  // 정책이 허용하는 저장소는 allow 없이 Cruise에서도 통과
  const open = good(fixture({autopilot: {level: 'cruise', until: undefined}}));
  assert.equal(open.gate().verdict, 'pass');
});

// ---- 카드 `deploy: 자동` + 배포 브랜치 비어 있음 보호(2026-11-23): 정책 판정이 main만 보류하고 관문은 그대로 따른다 ----
const withAutoCard = (f, front = 'deploy: 자동') => {
  const onto = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-mg-onto-'));
  fs.writeFileSync(path.join(onto, 'app.md'), `---\ntype: project\nremote: ${GH}\n${front}\n---\n`);
  fs.mkdirSync(path.join(f.home, 'ontology'), {recursive: true});
  fs.symlinkSync(onto, path.join(f.home, 'ontology', 'notes'));
  return f;
};

test('15. 카드 deploy: 자동 + 배포 브랜치 없음: main으로 가는 PR만 deploy-unset으로 거절, 다른 브랜치는 통과', () => {
  const f = withAutoCard(good(fixture({policy: null})));
  const held = f.gate(f.input({pr: f.pr({baseRefName: 'main'})}));
  assert.equal(held.verdict, 'reject');
  assert.deepEqual([held.policy.action, held.policy.reason], ['hold', 'deploy-unset']);
  assert.ok(held.reasons.some(x => /\(deploy-unset\): 자동 배포·배포 브랜치 미설정/.test(x) && x.includes(`--allow ${GH}`)), held.reasons.join(' | '));
  assert.equal(f.gate(f.input({pr: f.pr({baseRefName: 'dev'})})).verdict, 'pass');
});

test('16. deploy: 수동이면 값 없음이어도 통과. --allow(kyle 원문)는 deploy-unset 보류를 푼다', () => {
  assert.equal(withAutoCard(good(fixture({policy: null})), 'deploy: 수동 (wrangler)').gate().verdict, 'pass');
  const allowed = withAutoCard(good(fixture({policy: null, autopilot: {allow: [GH]}})));
  const r = allowed.gate();
  assert.equal(r.verdict, 'pass'); assert.equal(r.allowApplied, 'deploy-unset');
  const denied = withAutoCard(good(fixture({policy: null, autopilot: {}})));
  assert.equal(denied.gate().verdict, 'reject');
});

test('17. PR-A 대입표 1행: 같은 커밋에 검수자 A changes + 검수자 B pass면 순서 무관하게 거절한다', () => {
  const ab = fixture();
  ab.review('changes', H, 'rv-a');
  ab.review('pass', H, 'rv-b');
  const r1 = ab.gate();
  assert.equal(r1.verdict, 'reject');
  assert.equal(r1.reviewResult, '같은 커밋 검수 changes');

  const ba = fixture();
  ba.review('pass', H, 'rv-b');
  ba.review('changes', H, 'rv-a');
  const r2 = ba.gate();
  assert.equal(r2.verdict, 'reject');
  assert.equal(r2.reviewResult, '같은 커밋 검수 changes');

  // A가 같은 커밋에 재판정 pass를 등록하면 통과한다
  ab.review('pass', H, 'rv-a');
  assert.equal(ab.gate().verdict, 'pass');
});

// ---- 등록 검사(2026-12-21): 브랜치 보호가 없는 저장소는 카단에 등록한 검사 이름을 PR head의 check-runs로 판정한다 ----
let runId = 1000;
const run = (name, over = {}) => ({id: ++runId, name, head_sha: H, status: 'completed', conclusion: 'success', ...over});
const page = (runs, total = runs.length) => ({total_count: total, check_runs: runs});
const registered = (names = ['test'], over = {}) => good(fixture({policy: {deployBranch: '없음', nightMerge: '허용', requiredChecks: names}, ...over}));
const gateRuns = (f, checkRuns, over = {}) => f.gate(f.input({requiredChecks: [], checkRuns, ...over}));

test('등록 검사 1. 등록한 이름이 모두 PR head에서 성공이면 통과하고, 근거가 결과·출력·관문 기록에 남는다', () => {
  const f = registered(['test', 'build (a, b)'], {autopilot: {}});
  const runs = () => [run('test'), run('build (a, b)'), run('무관한 검사', {conclusion: 'neutral'})];
  for (const requiredChecks of [[], null, undefined]) {
    const r = gateRuns(f, [page(runs())], {requiredChecks});
    assert.deepEqual([r.verdict, r.reasons, r.checkSource, r.registeredChecks], ['pass', [], 'registered', ['test', 'build (a, b)']]);
    assert.match(r.mergeCommand, new RegExp('--match-head-commit ' + H));
  }
  assert.match(f.notes()[0].reason, /registered-checks/);
  assert.equal(gateRuns(f, page(runs())).verdict, 'pass', '한 페이지 객체도 받는다');
  const [a, b, c] = runs();
  assert.equal(gateRuns(f, [page([a, b], 3), page([c], 3)]).verdict, 'pass', '여러 페이지');
  const text = mergeGateCommand(['repo/w'], {}, {home: f.home, by: '슈퍼', stdin: () => f.input({requiredChecks: [], checkRuns: [page(runs())]}), deps: {origin: () => GH}}).text;
  assert.match(text, /관문: 통과[\s\S]*등록 검사: test · build \(a, b\)/);
});

test('등록 검사 2. 누락·진행 중·실패·skipped·neutral·이름이 같은 여럿 중 하나 실패는 모두 거절한다', () => {
  const f = registered(['test', 'lint']);
  const cases = [
    [[run('test')], /PR head에 없음: lint/],
    [[], /등록 검사 2건이 PR head에 없음/],
    [[run('Test'), run('lint')], /PR head에 없음: test/],
    [[run('test', {status: 'in_progress', conclusion: null}), run('lint')], /test=in_progress\/null/],
    [[run('test', {status: 'in_progress'}), run('lint')], /test=in_progress\/success/],
    ...['failure', 'skipped', 'neutral', 'cancelled', 'timed_out'].map(c => [[run('test', {conclusion: c}), run('lint')], new RegExp('test=completed/' + c)]),
    [[run('test'), run('test', {conclusion: 'failure'}), run('lint')], /통과하지 않은 등록 검사 1건/],
  ];
  for (const [runs, why] of cases) {
    const r = gateRuns(f, [page(runs)]);
    assert.equal(r.verdict, 'reject', String(why));
    assert.ok(r.reasons.some(x => why.test(x)), r.reasons.join(' | '));
    assert.equal(r.mergeCommand, null);
  }
  const both = gateRuns(f, [page([run('test', {conclusion: 'failure'})])]);
  assert.equal(both.reasons.length, 2, '누락과 미통과를 모두 모아 보인다');
});

test('등록 검사 3. 다른 커밋·잘린 목록·겹친 id·입력 없음은 거절한다(PR head에 묶임)', () => {
  const f = registered();
  const dup = run('test');
  const cases = [
    [[page([run('test', {head_sha: OTHER})])], /head_sha가 PR head와 다름/],
    [[page([run('test'), run('무관', {head_sha: OTHER})])], /head_sha가 PR head와 다름/],
    [[page([run('test', {head_sha: H.toUpperCase()})])], /head_sha가 PR head와 다름/],
    [[page([run('test', {head_sha: H + ' '})])], /head_sha가 PR head와 다름/],
    [[page([run('test', {head_sha: H.slice(0, 7)})])], /head_sha가 PR head와 다름/],
    [[page([run('test')], 2)], /개수가 맞지 않음\(받은 1개, total_count 2개\)/],
    [[page([run('test')], 0)], /개수가 맞지 않음/],
    [[page([run('test')], 2), page([run('lint')], 3)], /total_count가 다름/],
    [[page([dup], 2), page([dup], 2)], /같은 id가 겹침/],
    [undefined, /checkRuns가 입력에 없음/],
    [null, /checkRuns가 입력에 없음/],
  ];
  for (const [checkRuns, why] of cases) {
    const r = gateRuns(f, checkRuns);
    assert.equal(r.verdict, 'reject', String(why));
    assert.ok(r.reasons.some(x => why.test(x)), r.reasons.join(' | '));
  }
  // head 자체가 40자리 소문자가 아니면 같은 글자의 head_sha여도 묶지 않는다.
  const short = H.slice(0, 12);
  const r = gateRuns(f, [page([run('test', {head_sha: short})])], {pr: f.pr({headRefOid: short})});
  assert.ok(r.reasons.some(x => /PR head에 묶을 수 없음/.test(x)), r.reasons.join(' | '));
});

test('등록 검사 3-1. 형식이 틀린 head_sha·status·conclusion 원문은 거절 이유·출력·관문 기록에 옮기지 않는다', () => {
  const f = registered(['test'], {autopilot: {}});
  const marker = '/mock/path/fixture-marker';
  for (const [over, why] of [
    [{head_sha: marker}, /head_sha가 PR head와 다름\(1개\)/],
    [{status: marker}, /test=\?\/success/],
    [{conclusion: marker}, /test=completed\/\?/],
    [{conclusion: 'x'.repeat(33)}, /test=completed\/\?/],
    [{status: 'in_progress', conclusion: null}, /test=in_progress\/null/]]) {
    const raw = f.input({requiredChecks: [], checkRuns: [page([run('test', over)])]});
    const {result, text} = mergeGateCommand(['repo/w'], {}, {home: f.home, by: '슈퍼', stdin: () => raw, deps: {origin: () => GH}});
    assert.equal(result.verdict, 'reject');
    assert.ok(result.reasons.some(x => why.test(x)), result.reasons.join(' | '));
    for (const shown of [text, JSON.stringify(result), JSON.stringify(f.notes())]) assert.ok(!shown.includes('fixture-marker') && !shown.includes('x'.repeat(33)), shown);
  }
  assert.equal(f.notes().length, 5);
});

test('등록 검사 4. checkRuns 모양이 틀리면 사용 오류(종료 코드 2)다', () => {
  const f = registered();
  const without = key => { const r = run('test'); delete r[key]; return [page([r])]; };
  const bad = [[], 'x', 3, true, [null], [[]], {}, [{check_runs: []}], [{total_count: -1, check_runs: []}], [{total_count: 1.5, check_runs: []}], [{total_count: '1', check_runs: []}],
    [{total_count: 0, check_runs: {}}], [page([null])], [page(['test'])],
    ...['id', 'name', 'head_sha', 'status', 'conclusion'].map(without),
    ...[{id: 0}, {id: '1'}, {name: ''}, {head_sha: ' '}, {status: null}, {conclusion: ''}, {conclusion: 1}].map(o => [page([run('test', o)])])];
  for (const checkRuns of bad) assert.throws(() => gateRuns(f, checkRuns), e => e.exitCode === 2, JSON.stringify(checkRuns));
});

test('등록 검사 5. checkRuns로 기존 판정이 느슨해지지 않는다: 미등록·브랜치 보호·정책 손상·다른 조건', () => {
  const green = [page([run('test')])];
  const none = gateRuns(good(fixture()), green);
  assert.deepEqual([none.verdict, none.checkSource, none.registeredChecks], ['reject', 'none', null]);
  assert.deepEqual(none.reasons, ['필수 검사 없음(브랜치 보호가 없는 저장소는 머지하지 않고 결정 요청으로 올림)']);
  const f = registered();
  const failing = gateRuns(f, green, {requiredChecks: [{name: 'ci', state: 'FAILURE', bucket: 'fail'}]});
  assert.deepEqual([failing.verdict, failing.checkSource, failing.registeredChecks], ['reject', 'required', null]);
  const red = [page([run('test', {conclusion: 'failure'})])];
  assert.equal(gateRuns(f, red, {requiredChecks: [{name: 'ci', state: 'SUCCESS', bucket: 'pass'}]}).verdict, 'pass', '브랜치 보호가 있으면 등록 검사는 보지 않는다');
  assert.equal(gateRuns(f, green, {files: f.F('package.json')}).verdict, 'reject', '금지 경로는 그대로');
  assert.equal(gateRuns(f, green, {pr: f.pr({mergeStateStatus: 'UNSTABLE'})}).verdict, 'reject');
  const unreviewed = fixture({policy: {requiredChecks: ['test']}});
  assert.equal(gateRuns(unreviewed, green).verdict, 'reject', '검수가 없으면 거절');
  const held = registered(['test'], {policy: {nightMerge: '금지', requiredChecks: ['test']}});
  assert.ok(gateRuns(held, green).reasons.some(x => x.includes('night-merge-forbidden')));
  fs.writeFileSync(path.join(f.home, 'autopilot-repo-policy.json'), '{손상');
  const broken = gateRuns(f, green);
  assert.equal(broken.verdict, 'reject');
  assert.ok(broken.reasons.some(x => x.includes('필수 검사 없음')) && broken.reasons.some(x => x.includes('setup-needed')));
});

// ---- 엄격 저장소(2026-12-23): mergeGate 칸이 생기기 전 관문과 판정·거절 이유가 1건도 다르지 않다 ----
// 이 표는 mergeGate를 모르는 코드(16f54e71)에서 먼저 통과시킨 뒤 구현했다. 기대값은 글자 그대로다.
const NO_CHECKS = '필수 검사 없음(브랜치 보호가 없는 저장소는 머지하지 않고 결정 요청으로 올림)';
const CMD = 'gh api --paginate --slurp repos/<소유자>/<이름>/commits/<head>/check-runs';
const REQ = {
  '필수 통과': [{name: 'ci', state: 'SUCCESS', bucket: 'pass'}],
  '필수 실패': [{name: 'ci', state: 'FAILURE', bucket: 'fail'}],
};
const corruptPolicy = f => { fs.writeFileSync(path.join(f.home, 'autopilot-repo-policy.json'), '{손상'); return f; };
const CORRUPT = '저장소 정책이 Autopilot 중 자동 머지를 안 함(setup-needed): Autopilot 저장소 정책 파일 손상: autopilot-repo-policy.json (JSON 구문 오류)';
// 정책 보류 다섯 갈래: [이름, 정책 칸, 온톨로지 문서를 붙이는 함수, 거절 문구(없으면 허용)]
const badCard = f => { fs.mkdirSync(path.join(f.home, 'ontology'), {recursive: true}); fs.writeFileSync(path.join(f.home, 'ontology', 'bad.md'), '---\ntype: project\n'); return f; };
const POLICIES = [
  ['허용', {deployBranch: '없음', nightMerge: '허용'}, f => f, null],
  ['night-merge-forbidden', {deployBranch: '없음', nightMerge: '금지'}, f => f, `저장소 정책이 Autopilot 중 자동 머지를 안 함(night-merge-forbidden) — autopilot on --allow ${GH}로 풀 수 있음`],
  ['deploy-branch', {deployBranch: 'main', nightMerge: '허용'}, f => f, `저장소 정책이 Autopilot 중 자동 머지를 안 함(deploy-branch) — autopilot on --allow ${GH}로 풀 수 있음`],
  ['deploy-unset', {nightMerge: '허용'}, f => withAutoCard(f), `저장소 정책이 Autopilot 중 자동 머지를 안 함(deploy-unset): 자동 배포·배포 브랜치 미설정(카드 deploy: 자동, main으로 가는 PR만 보류) — autopilot on --allow ${GH}로 풀 수 있음`],
  ['setup-needed(온톨로지)', {nightMerge: '허용'}, badCard, '저장소 정책이 Autopilot 중 자동 머지를 안 함(setup-needed): 온톨로지 문서 1건을 읽지 못함(bad.md)'],
];
// checkRuns 갈래: [이름, 만드는 함수, 등록 검사 `test`의 거절 이유]
const RUNS = [
  ['0건', () => [page([])], ['등록 검사 1건이 PR head에 없음: test']],
  ['전원 성공', () => [page([run('test'), run('lint')])], []],
  ['성공+skipped+neutral', () => [page([run('test'), run('a', {conclusion: 'skipped'}), run('b', {conclusion: 'neutral'})])], []],
  ['skipped·neutral만', () => [page([run('test', {conclusion: 'skipped'}), run('b', {conclusion: 'neutral'})])], ['통과하지 않은 등록 검사 1건: test=completed/skipped']],
  ...['failure', 'cancelled', 'timed_out'].map(c => [c, () => [page([run('test', {conclusion: c})])], [`통과하지 않은 등록 검사 1건: test=completed/${c}`]]),
  ...['in_progress', 'queued'].map(s => [s, () => [page([run('test', {status: s, conclusion: null})])], [`통과하지 않은 등록 검사 1건: test=${s}/null`]]),
  ['completed인데 null', () => [page([run('test', {conclusion: null})])], ['통과하지 않은 등록 검사 1건: test=completed/null']],
  ['누락', () => undefined, [`등록 검사 판정에 필요한 checkRuns가 입력에 없음 — ${CMD} 결과를 넘기세요`]],
  ['head_sha 불일치', () => [page([run('test', {head_sha: OTHER})])], ['checkRuns의 head_sha가 PR head와 다름(1개)']],
  ['total_count 불일치', () => [page([run('test')], 2)], ['checkRuns 개수가 맞지 않음(받은 1개, total_count 2개) — 모든 페이지를 다시 받으세요']],
  ['페이지 total 불일치', () => [page([run('test')], 2), page([run('lint')], 3)], ['checkRuns 페이지끼리 total_count가 다름(2, 3) — 다시 받으세요']],
  ['id 겹침', () => { const d = run('test'); return [page([d], 2), page([d], 2)]; }, ['checkRuns에 같은 id가 겹침 — 다시 받으세요']],
];

test('엄격 1. strict 저장소와 손상 정책: 필수·등록·checkRuns·정책 보류 모든 조합의 판정·거절 이유가 예전 그대로다', () => {
  for (const [policyName, policy, dress, held] of POLICIES) {
    const plain = dress(good(fixture({policy: {...policy, mergeGate: 'strict'}})));
    const names = dress(good(fixture({policy: {...policy, mergeGate: 'strict', requiredChecks: ['test']}})));
    const tail = held ? [held] : [];
    for (const [runsName, make, registeredReasons] of RUNS) {
      const at = `${policyName} / ${runsName}`;
      const check = (f, requiredChecks, source, reasons, label) => {
        const checkRuns = make(), over = {requiredChecks, ...(checkRuns ? {checkRuns} : {})};
        const r = f.gate(f.input(over));
        assert.deepEqual([r.checkSource, r.reasons, r.verdict], [source, [...reasons, ...tail], reasons.length || held ? 'reject' : 'pass'], `${label}: ${at}`);
      };
      for (const f of [plain, names]) {
        check(f, REQ['필수 통과'], 'required', [], '필수 통과');
        check(f, REQ['필수 실패'], 'required', ['통과하지 않은 필수 검사 1건: ci=fail'], '필수 실패');
      }
      for (const empty of [[], null, undefined]) check(plain, empty, 'none', [NO_CHECKS], '검사 없음');
      check(names, [], 'registered', registeredReasons, '등록 검사');
    }
  }
  const broken = corruptPolicy(good(fixture({policy: {mergeGate: 'strict', nightMerge: '허용', requiredChecks: ['test']}})));
  for (const [runsName, make] of RUNS) {
    const checkRuns = make(), over = checkRuns ? {checkRuns} : {};
    assert.deepEqual(broken.gate(broken.input({requiredChecks: [], ...over})).reasons, [NO_CHECKS, CORRUPT], `손상 / ${runsName}`);
    assert.deepEqual(broken.gate(broken.input({requiredChecks: REQ['필수 통과'], ...over})).reasons, [CORRUPT], `손상 / ${runsName}`);
  }
});

test('엄격 2. 40자리가 아닌 head와 PR 주소를 못 읽는 저장소의 거절 이유, 관문 기록 글도 예전 그대로다', () => {
  const short = H.slice(0, 12), headReason = `PR head가 소문자 40자리 커밋이 아님("${short}")`;
  const names = good(fixture({policy: {mergeGate: 'strict', nightMerge: '허용', requiredChecks: ['test']}, autopilot: {}}));
  const cut = names.gate(names.input({requiredChecks: [], checkRuns: [page([])], pr: names.pr({headRefOid: short})}));
  assert.deepEqual(cut.reasons, ['등록 검사를 PR head에 묶을 수 없음(head가 소문자 40자리 커밋이 아님)', headReason]);
  const url = 'https://example.com/pull/7';
  const lost = names.gate(names.input({requiredChecks: [], checkRuns: [page([run('test')])], pr: names.pr({url})}));
  assert.deepEqual(lost.reasons, [NO_CHECKS, `PR 주소에서 저장소를 읽지 못함(${url})`]);
  gateRuns(names, [page([run('test')])]);
  names.gate();
  const plain = good(fixture({policy: {mergeGate: 'strict', nightMerge: '허용'}, autopilot: {}}));
  gateRuns(plain, [page([])]);
  assert.deepEqual([...names.notes(), ...plain.notes()].slice(2).map(n => [n.verdict, n.text, n.reason]), [
    ['pass', '관문 통과', 'registered-checks'], ['pass', '관문 통과', '모든 조건 충족'], ['reject', `관문 거절: ${NO_CHECKS}`, NO_CHECKS]]);
});

// ---- 완화 저장소(2026-12-23, 기본값): 필수·등록 검사가 모두 없으면 PR head에 보이는 검사만 확인한다 ----
const relaxedMissing = `PR head 검사 확인에 필요한 checkRuns가 입력에 없음 — ${CMD} 결과를 넘기세요`;
// checkRuns 갈래별 [근거, 거절 이유]. 온전하지 않은 목록의 문구는 등록 검사와 같다.
const integrity = new Set(['head_sha 불일치', 'total_count 불일치', '페이지 total 불일치', 'id 겹침']);
const RELAXED = Object.fromEntries(RUNS.map(([name, , registeredReasons]) => {
  if (name === '0건' || name === 'skipped·neutral만') return [name, ['none', []]];
  if (name === '전원 성공' || name === '성공+skipped+neutral') return [name, ['check-runs', []]];
  if (name === '누락') return [name, ['none', [relaxedMissing]]];
  if (integrity.has(name)) return [name, ['none', registeredReasons]];
  return [name, ['check-runs', registeredReasons.map(x => x.replace('등록 검사', 'PR 검사'))]];
}));

test('완화 1. 판정표: 미설정과 relaxed는 같고, 필수·등록 검사가 있으면 엄격과 같고, 없으면 보이는 검사만 본다', () => {
  assert.equal(Object.values(RELAXED).filter(([source, why]) => source === 'check-runs' && why.length).length, 6);
  for (const [policyName, policy, dress, held] of POLICIES) {
    const tail = held ? [held] : [];
    const explicit = dress(good(fixture({policy: {...policy, mergeGate: 'relaxed'}})));
    const unset = dress(good(fixture({policy})));
    const names = dress(good(fixture({policy: {...policy, requiredChecks: ['test']}})));
    for (const [runsName, make, registeredReasons] of RUNS) {
      const check = (f, requiredChecks, source, reasons, label) => {
        const checkRuns = make(), over = {requiredChecks, ...(checkRuns ? {checkRuns} : {})};
        const r = f.gate(f.input(over));
        assert.deepEqual([r.checkSource, r.reasons, r.verdict, r.mergeGate], [source, [...reasons, ...tail], reasons.length || held ? 'reject' : 'pass', 'relaxed'],
          `${label}: ${policyName} / ${runsName}`);
        assert.equal(r.mergeCommand !== null, r.verdict === 'pass');
      };
      check(explicit, [], ...RELAXED[runsName], 'relaxed');
      check(unset, undefined, ...RELAXED[runsName], '미설정');
      check(unset, REQ['필수 통과'], 'required', [], '필수 통과');
      check(unset, REQ['필수 실패'], 'required', ['통과하지 않은 필수 검사 1건: ci=fail'], '필수 실패');
      check(names, [], 'registered', registeredReasons, '등록 검사');
    }
  }
});

test('완화 2. 정책 파일 손상·잘못된 mergeGate 값·저장소를 못 읽는 PR 주소는 엄격으로 닫힌다', () => {
  const f = good(fixture({policy: {nightMerge: '허용', mergeGate: 'relaxed'}}));
  const zero = () => gateRuns(f, [page([])]);
  assert.equal(zero().verdict, 'pass');
  const lost = gateRuns(f, [page([])], {pr: f.pr({url: 'https://example.com/pull/7'})});
  assert.deepEqual([lost.mergeGate, lost.reasons[0]], ['strict', NO_CHECKS]);
  for (const mergeGate of ['loose', '', true, 0, ['relaxed']]) {
    fs.writeFileSync(path.join(f.home, 'autopilot-repo-policy.json'), JSON.stringify({version: 2, repos: {[GH]: {mergeGate}}}));
    const r = zero();
    assert.deepEqual([r.verdict, r.mergeGate, r.reasons[0]], ['reject', 'strict', NO_CHECKS], JSON.stringify(mergeGate));
    assert.ok(r.reasons.some(x => x.includes('setup-needed')));
  }
  corruptPolicy(f);
  assert.deepEqual([zero().mergeGate, zero().reasons], ['strict', [NO_CHECKS, CORRUPT]]);
});

test('완화 2-1. 정책 파일이 깨진 심볼릭 링크면 검사 0건 PR을 엄격으로 거절하고, 정상 링크면 가리키는 정책대로다', () => {
  const f = good(fixture({policy: null}));
  const file = path.join(f.home, 'autopilot-repo-policy.json');
  const target = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-mg-policy-')), 'policy.json');
  const zero = () => { const r = gateRuns(f, [page([])]); return [r.verdict, r.mergeGate, r.reasons]; };
  assert.deepEqual(zero(), ['pass', 'relaxed', []]); // 파일이 아예 없음
  fs.symlinkSync(target, file);
  const [verdict, gate, reasons] = zero();
  assert.deepEqual([verdict, gate, reasons[0], reasons.length], ['reject', 'strict', NO_CHECKS, 2]);
  assert.match(reasons[1], /setup-needed/);
  assert.ok(!reasons[1].includes(f.home), reasons[1]);
  fs.writeFileSync(target, JSON.stringify({version: 2, repos: {[GH]: {mergeGate: 'strict'}}}));
  assert.deepEqual(zero(), ['reject', 'strict', [NO_CHECKS]]);
  fs.writeFileSync(target, JSON.stringify({version: 2, repos: {}}));
  assert.deepEqual(zero(), ['pass', 'relaxed', []]);
});

test('완화 3. 검사가 0건이어도 나머지 안전 조건은 모두 그대로 거절한다', () => {
  const f = good(fixture({policy: {nightMerge: '허용'}}));
  const none = {requiredChecks: [], checkRuns: [page([])]};
  assert.equal(f.gate(f.input(none)).verdict, 'pass');
  const NO_METHOD = {mergeCommitAllowed: false, squashMergeAllowed: false, rebaseMergeAllowed: false};
  for (const [over, why] of [
    [{pr: f.pr({isDraft: true})}, '초안(draft) PR'],
    [{pr: f.pr({state: 'MERGED'})}, 'PR 상태가 OPEN이 아님(MERGED)'],
    [{pr: f.pr({mergeStateStatus: 'UNSTABLE'})}, '머지 상태가 CLEAN이 아님(UNSTABLE)'],
    [{pr: f.pr({mergeStateStatus: 'BLOCKED'})}, '머지 상태가 CLEAN이 아님(BLOCKED)'],
    [{pr: f.pr({mergeable: 'CONFLICTING'})}, '합칠 수 있는 상태가 아님(mergeable CONFLICTING)'],
    [{pr: f.pr({changedFiles: 2})}, '파일 목록 개수가 맞지 않음(받은 1개, PR 2개; REST는 3,000개까지만 줌)'],
    [{files: f.F('package.json')}, '금지 경로 1개: package.json(의존성)'],
    [{repo: NO_METHOD}, '허용된 머지 방식 없음(mergeCommitAllowed·squashMergeAllowed·rebaseMergeAllowed 모두 false)'],
  ]) assert.deepEqual(f.gate(f.input({...none, ...over})).reasons, [why]);
  assert.match(f.gate(f.input(none), {origin: () => 'other/repo'}).reasons.join(), /^PR 저장소\(acme\/app\)가 업무 저장소\(other\/repo\)와 다름$/);
  const short = H.slice(0, 12);
  assert.deepEqual(f.gate(f.input({...none, pr: f.pr({headRefOid: short})})).reasons,
    ['검사를 PR head에 묶을 수 없음(head가 소문자 40자리 커밋이 아님)', `PR head가 소문자 40자리 커밋이 아님("${short}")`]);
  for (const [reviews, result] of [
    [[['pass', OTHER]], '다름'], [[['changes', H]], '검수 pass 없음'], [[['pass', H], ['changes', H]], '같은 커밋 검수 changes']]) {
    const g = fixture({policy: {nightMerge: '허용'}});
    for (const args of reviews) g.review(...args);
    const r = g.gate(g.input(none));
    assert.deepEqual([r.verdict, r.reviewResult], ['reject', result]);
  }
  const prefix = fixture({policy: {nightMerge: '허용'}}); prefix.review('pass', H.slice(0, 7));
  assert.match(prefix.gate(prefix.input(none)).reasons.join(), /40자리로 정확히 같지 않음/);
  assert.equal(fixture({policy: {nightMerge: '허용'}}).gate(f.input(none)).verdict, 'reject', '검수 없음');
  f.store.change('repo/w', 'update', {status: 'hold'}, {revision: f.store.get('repo/w').revision, by: '감독', note: '보류'});
  assert.deepEqual(f.gate(f.input(none)).reasons, ['업무가 열려 있지 않음(hold)']);
});

test('완화 4. 검사 없이 통과한 사실이 관문 기록·출력·끌 때 요약에 남고, 보이는 검사로 통과한 것과 구분된다', () => {
  const show = (f, checkRuns) => mergeGateCommand(['repo/w'], {}, {home: f.home, by: '슈퍼', stdin: () => f.input({requiredChecks: [], checkRuns}), deps: {origin: () => GH}}).text;
  for (const runs of [[], [run('a', {conclusion: 'skipped'}), run('b', {conclusion: 'neutral'})]]) {
    const f = good(fixture({policy: {nightMerge: '허용'}, autopilot: {}}));
    const text = show(f, [page(runs)]);
    assert.match(text, /관문: 통과[\s\S]*관문 기준: 완화\(relaxed\)\n검사: 없음\(비엄격 저장소 — 검사 없이 통과\)/);
    assert.deepEqual(f.notes().map(n => [n.verdict, n.text, n.reason]), [['pass', '관문 통과(검사 없이 통과)', 'no-checks']]);
    const entries = readLedger(f.home), start = entries.find(e => e.kind === 'autopilot');
    const summary = summarizeAutopilot({start, phase: 'off', endedAt: Date.now() + 1000, entries, decisionEvents: [], readBody: () => null});
    assert.match(summary.text, /통과: acme\/app#7 — 관문 통과\(검사 없이 통과\)/);
  }
  const seen = good(fixture({policy: {nightMerge: '허용'}, autopilot: {}}));
  assert.match(show(seen, [page([run('ci')])]), /관문 기준: 완화\(relaxed\)\nPR 검사: 통과\(보이는 검사 확인\)/);
  assert.deepEqual(seen.notes().map(n => [n.text, n.reason]), [['관문 통과', 'check-runs']]);
  const rejected = show(seen, [page([run('ci', {conclusion: 'failure'})])]);
  assert.match(rejected, /관문: 거절[\s\S]*관문 기준: 완화\(relaxed\)[\s\S]*!! 통과하지 않은 PR 검사 1건: ci=completed\/failure/);
  assert.doesNotMatch(rejected, /검사 없이 통과|PR 검사: 통과/);
  const strict = good(fixture());
  assert.match(show(strict, [page([])]), /관문: 거절[\s\S]*관문 기준: 엄격\(strict\)/);
  // --allow로 정책 보류를 푼 통과는 두 근거를 함께 남긴다.
  const allowed = good(fixture({policy: {nightMerge: '금지'}, autopilot: {allow: [GH]}}));
  gateRuns(allowed, [page([])]);
  assert.deepEqual(allowed.notes().map(n => [n.text, n.reason]),
    [['관문 통과(검사 없이 통과) (kyle 허용 --allow로 night-merge-forbidden 보류를 풂)', 'allow:night-merge-forbidden / no-checks']]);
});

test('완화 5. 거절 문구의 검사 이름은 공백을 접고 제어 문자를 지워 60자까지, 5건까지만 보인다. 이상한 상태 값은 옮기지 않는다', () => {
  const f = good(fixture({policy: {nightMerge: '허용'}}));
  const why = runs => gateRuns(f, [page(runs)]).reasons;
  const fail = name => run(name, {conclusion: 'failure'});
  assert.deepEqual(why([fail('a\n b\u001b[31m')]), ['통과하지 않은 PR 검사 1건: a b[31m=completed/failure']);
  assert.deepEqual(why([fail('가'.repeat(60))]), [`통과하지 않은 PR 검사 1건: ${'가'.repeat(60)}=completed/failure`]);
  assert.deepEqual(why([fail('가'.repeat(61))]), [`통과하지 않은 PR 검사 1건: ${'가'.repeat(59)}…=completed/failure`]);
  assert.deepEqual(why([fail('\u0000')]), ['통과하지 않은 PR 검사 1건: (이름 없음)=completed/failure']);
  assert.deepEqual(why([run('ci', {status: '/mock/path', conclusion: '/mock/path'})]), ['통과하지 않은 PR 검사 1건: ci=?/?']);
  const [many] = why(['a', 'b', 'c', 'd', 'e', 'f'].map(fail));
  assert.match(many, /^통과하지 않은 PR 검사 6건: a=.* e=completed\/failure$/);
});
