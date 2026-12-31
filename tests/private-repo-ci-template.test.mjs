// 비공개 저장소용 기본 CI 틀(docs/templates/private-repo-ci.yml)과 기본 검사 이름 `test` 안내를 검사한다.
// 틀은 YAML 해석기 없이(의존성 제로) 줄 단위로 본다. 등록·관문 판정은 격리 홈에서 실제 CLI·관문 함수로 확인한다.
// GitHub·운영 홈·tmux에는 닿지 않는다. 저장소 이름은 시험용(owner/repo)이다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {readPolicy} from '../src/autopilot-repo-policy.mjs';
import {mergeGate, forbiddenGroup} from '../src/merge-gate.mjs';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const read = rel => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const TEMPLATE_PATH = 'docs/templates/private-repo-ci.yml';
const TEMPLATE = read(TEMPLATE_PATH);
const CARDS = read('docs/autopilot-repo-cards.md');
const SUPER = read('skills/kadan-super/SKILL.md');
// 등록 검사 절 1단계의 선확인 셸 블록(목록 안이라 세 칸 들여쓴 ```bash 블록). 들여쓰기를 걷어 낸 본문.
const PRECHECK = (/\n {3}```bash\n([\s\S]*?)\n {3}```\n/.exec(CARDS)?.[1] ?? '').replace(/^ {3}/gm, '');
// 같은 절의 관문 입력 셸 블록(들여쓰기 없는 ```bash 블록, 끝에서 kadan merge-gate를 부른다).
const GATE_INPUT = /\n```bash\n(repo=[\s\S]*?kadan merge-gate "\$work"[^\n]*)\n```\n/.exec(CARDS)?.[1] ?? '';
const lines = TEMPLATE.split('\n');
const code = lines.filter(line => !/^\s*#/.test(line)); // 주석 줄을 뺀 실제 설정
const comments = lines.filter(line => /^\s*#/.test(line)).join('\n');

// 맨 왼쪽(들여쓰기 0) 칸 key의 몸통 줄(다음 최상위 칸 전까지).
function topBlock(key) {
  const start = code.findIndex(line => line === `${key}:`);
  assert.notEqual(start, -1, `${key}: 칸이 있다`);
  const end = code.findIndex((line, i) => i > start && /^\S/.test(line));
  return code.slice(start + 1, end === -1 ? undefined : end);
}

test('틀: PR에서 돌고, 권한은 contents: read뿐이며, 중복 실행 취소와 시간 상한이 있다', () => {
  assert.deepEqual(topBlock('on').filter(line => line.trim()), ['  pull_request:']);
  assert.deepEqual(topBlock('permissions').filter(line => line.trim()), ['  contents: read']);
  // 작업별 권한 재정의(jobs.<id>.permissions)를 막는다: 권한 선언은 최상위 한 곳뿐이다.
  assert.deepEqual(code.filter(line => /^\s*permissions\s*:/.test(line)), ['permissions:']);
  assert.doesNotMatch(code.join('\n'), /:\s*['"]?write['"]?\s*$/m, '따옴표 여부와 상관없이 쓰기 권한이 없다');
  assert.ok(topBlock('concurrency').some(line => line.trim() === 'cancel-in-progress: true'));
  assert.match(code.join('\n'), /^ {4}timeout-minutes: \d+$/m);
});

test('틀: 작업은 test 하나이고 이름도 test, matrix가 없어 Check Run 이름이 정확히 test다', () => {
  const jobs = topBlock('jobs');
  const jobIds = jobs.filter(line => /^ {2}\S/.test(line)).map(line => line.trim());
  assert.deepEqual(jobIds, ['test:']);
  assert.deepEqual(jobs.filter(line => /^ {4}name:/.test(line)).map(line => line.trim()), ['name: test']);
  assert.doesNotMatch(code.join('\n'), /\b(matrix|strategy)\b/);
  // test 작업 본문(다음 작업 전까지)에 비어 있지 않은 실행 환경이 있어야 실제로 돈다.
  const start = jobs.indexOf('  test:');
  const end = jobs.findIndex((line, i) => i > start && /^ {2}\S/.test(line));
  const body = jobs.slice(start + 1, end === -1 ? undefined : end);
  assert.deepEqual(body.filter(line => /^ {4}runs-on:/.test(line)).map(line => line.trim()), ['runs-on: ubuntu-latest']);
});

test('틀: 기본은 Node(checkout 자격 증명 안 남김·setup-node·npm ci·npm test)이고 복사 위치·다른 언어 안내 주석이 있다', () => {
  const body = code.join('\n');
  assert.match(body, /uses: actions\/checkout@v4\n\s+with:\n\s+persist-credentials: false/);
  assert.match(body, /uses: actions\/setup-node@v4/);
  assert.match(body, /- run: npm ci\n/);
  assert.match(body, /- run: npm test\n/);
  assert.match(comments, /\.github\/workflows\/ci\.yml/);
  assert.match(comments, /Python/);
  assert.match(comments, /Go/);
  assert.match(comments, /Rust/);
  assert.match(comments, /`test`는 그대로/);
  assert.match(comments, /matrix/);
});

test('틀 파일 자체는 관문 금지 경로가 아니고, 대상 저장소에 복사한 자리는 금지 경로다', () => {
  assert.equal(forbiddenGroup(TEMPLATE_PATH), null);
  assert.equal(forbiddenGroup('.github/workflows/ci.yml'), 'CI·비밀');
});

test('docs/autopilot-repo-cards.md 등록 검사 절 한곳에 기본 이름·틀 링크·복사 위치·등록 명령·선확인이 있다', () => {
  const start = CARDS.indexOf('## 등록 검사 (브랜치 보호를 켤 수 없는 저장소)');
  assert.notEqual(start, -1);
  const next = CARDS.indexOf('\n## ', start + 1);
  const section = CARDS.slice(start, next === -1 ? undefined : next);
  assert.match(section, /기본 검사 이름은 `test`다/);
  assert.match(section, /\]\(templates\/private-repo-ci\.yml\)/);
  assert.ok(fs.existsSync(new URL('../docs/templates/private-repo-ci.yml', import.meta.url)), '링크 대상이 있다');
  // 새 파일 복사는 그 경로가 없을 때만, 기존 CI는 덮어쓰지 않는다.
  assert.match(section, /`\.github\/workflows\/ci\.yml`이 없을 때만 그 경로로 그대로 복사/);
  assert.match(section, /이미 있으면\(이름이 다른 기존 CI\) 덮어쓰지 않는다/);
  assert.match(section, /`kadan autopilot repo <소유자\/이름> --required-checks test`/);
  assert.match(section, /--quote "<kyle 원문>"/);
  // 선확인은 관문과 같은 check-runs 목록으로 하고, gh pr checks(옛 커밋 상태 섞임)는 쓰지 않으며 조회 실패를 따로 본다.
  assert.match(section, /head 커밋에 `test`라는 Check Run이 실제로 있는지 먼저 본다/);
  assert.match(section, /`gh pr checks`는 옛 커밋 상태\(Commit Status\)도 같은 이름으로 보여/);
  assert.ok(PRECHECK.includes(`gh api --paginate "repos/$repo/commits/$head/check-runs" --jq '.check_runs[].name'`),
    PRECHECK);
  assert.doesNotMatch(PRECHECK, /gh pr checks/);
  assert.match(PRECHECK, /조회 실패/);
  // 금지 경로뿐인 거절은 확인 다섯이 맞으면 슈퍼감독이 직접 머지하고, 다른 거절이 섞이면 결정 요청이다(2026-12-23 kyle).
  assert.match(section, /거절 이유가 그것뿐이고 \[확인 다섯\]\(autopilot-levels\.md#거절-이유가-금지-경로뿐일-때\)이 맞으면 .*슈퍼감독이 직접 머지한다/);
  assert.match(section, /`필수 검사 없음`이 함께 나오는 등 .*결정 요청으로 올린다/);
  assert.doesNotMatch(section, /사용자 승인 머지/);
});

test('등록 검사 절의 선확인 블록을 가짜 gh로 그대로 돌리면 있음·없음(비슷한 이름)·조회 실패를 가른다', () => {
  assert.ok(PRECHECK.startsWith('repo="소유자/이름"; n="PR 번호"\n'), PRECHECK);
  const bin = fs.mkdtempSync(path.join(process.env.KADAN_HOME, 'fake-gh-'));
  // 가짜 gh: pr view는 head를, api는 GH_NAMES 줄을 낸다. GH_FAIL=1이면 api가 종료 1(권한·네트워크 오류 흉내).
  fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/bash\nif [ "$1" = pr ]; then echo cccc; exit 0; fi\n'
    + '[ "$GH_FAIL" = 1 ] && { echo "HTTP 404" >&2; exit 1; }\nprintf "%s" "$GH_NAMES"\n', {mode: 0o755});
  const script = PRECHECK.replace(/^.*\n/, 'repo="owner/repo"; n="7"\n');
  const run = env => spawnSync('bash', ['-c', script],
    {env: {...process.env, PATH: `${bin}:${process.env.PATH}`, ...env}, encoding: 'utf8', timeout: 10_000}).stdout.trim();
  assert.equal(run({GH_NAMES: 'lint\ntest\n'}), 'test 있음: 3으로');
  assert.equal(run({GH_NAMES: 'lint\ntest (ubuntu-latest, 22)\n'}), 'test 없음: 2로');
  assert.equal(run({GH_NAMES: ''}), 'test 없음: 2로');
  assert.equal(run({GH_FAIL: '1'}), '조회 실패(권한·네트워크): 없음으로 보지 말고 다시 확인');
});

test('관문 입력 블록을 가짜 gh로 그대로 돌리면 필수 검사 없음만 빈 목록으로 넘기고, 조회 오류·깨진 출력이면 관문을 한 번도 부르지 않는다', {
  skip: spawnSync('jq', ['--version']).status === 0 ? false : 'jq가 없다(예시가 jq를 쓴다)'}, () => {
  assert.ok(GATE_INPUT.startsWith('repo="소유자/이름"; n="PR 번호"; work="저장소/업무ID"\n'), GATE_INPUT);
  const bin = fs.mkdtempSync(path.join(process.env.KADAN_HOME, 'fake-gate-'));
  const calls = path.join(bin, 'gate-calls'), seen = path.join(bin, 'gate-input.json');
  // 가짜 gh: pr checks는 CHECKS_OUT·CHECKS_ERR·CHECKS_CODE를, pr view는 PR_VIEW를 따르고 나머지 조회는 늘 성공한다.
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/bash
case "$1 $2" in
  "pr checks") printf "%s" "$CHECKS_OUT"; printf "%s" "$CHECKS_ERR" >&2; exit "$CHECKS_CODE" ;;
  "pr view") printf "%s" "$PR_VIEW" ;;
  "repo view") echo '{"mergeCommitAllowed":true}' ;;
  *) echo '[]' ;;
esac
`, {mode: 0o755});
  // 가짜 kadan: 빈 입력으로 불려도 드러나게 부른 횟수를 입력과 따로 남긴다.
  fs.writeFileSync(path.join(bin, 'kadan'), '#!/bin/bash\necho "$*" >> "$GATE_CALLS"\ncat > "$GATE_SEEN"\n', {mode: 0o755});
  const script = GATE_INPUT.replace(/^.*\n/, 'repo="owner/repo"; n="7"; work="repo/w"\n');
  const run = (code, out, err, prView = '{"headRefOid":"cccc"}') => {
    fs.writeFileSync(calls, ''); fs.writeFileSync(seen, '');
    const r = spawnSync('bash', ['-c', script], {encoding: 'utf8', timeout: 10_000, env: {...process.env,
      PATH: `${bin}:${process.env.PATH}`, GATE_CALLS: calls, GATE_SEEN: seen, PR_VIEW: prView,
      CHECKS_CODE: String(code), CHECKS_OUT: out, CHECKS_ERR: err}});
    return {status: r.status, stderr: r.stderr, input: fs.readFileSync(seen, 'utf8'),
      calls: fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean)};
  };
  const checks = JSON.stringify([{name: 'ci', state: 'FAILURE', bucket: 'fail'}]);
  // "없음" 문구는 gh 2.83.2에서 읽기 조회로 받은 그대로다(브랜치 이름만 시험용).
  const none = "no required checks reported on the 'feat/x' branch";
  const noChecks = "no checks reported on the 'feat/x' branch";
  for (const [label, code, out, err, required] of [
    ['필수 검사 있음', 0, `${checks}\n`, '', checks],
    ['정상 목록 + stderr 진단(GH_DEBUG 등)', 0, `${checks}\n`, '* Request at 2026-12-31\n* Request took 300ms\n', checks],
    ['필수 검사 없음', 1, '', `${none}\n`, '[]'],
    ['검사 자체가 없음', 1, '', `${noChecks}\n`, '[]'],
  ]) {
    const r = run(code, out, err);
    assert.deepEqual([r.status, r.calls], [0, ['merge-gate repo/w']], `${label}: ${r.stderr}`);
    assert.deepEqual(JSON.parse(r.input), {pr: {headRefOid: 'cccc'}, files: [], requiredChecks: JSON.parse(required),
      checkRuns: [], repo: {mergeCommitAllowed: true}}, label);
  }
  for (const [label, code, out, err] of [
    ['네트워크 오류', 1, '', 'Post "https://api.github.com/graphql": proxyconnect tcp: connect: connection refused\n'],
    ['인증 오류', 1, '', 'HTTP 401: Bad credentials (https://api.github.com/graphql)\nTry authenticating with:  gh auth login\n'],
    ['로그인 없음', 4, '', 'To get started with GitHub CLI, please run:  gh auth login\n'],
    ['문구 없는 실패', 1, '', ''],
    ['종료 4 + 없음 문구', 4, '', none],
    ['종료 8 + 없음 문구', 8, '', none],
    ['없음 문구가 stdout에만', 1, none, ''],
    ['stdout이 차 있는데 없음 문구', 1, checks, none],
    ['없음 문구 뒤 401', 1, '', `${none}\nHTTP 401`],
    ['두 문구 사이 401', 1, '', `${none}\nHTTP 401\n${none}`],
    ['성공인데 빈 출력', 0, '', ''],
    ['성공인데 공백', 0, '   ', ''],
    ['성공인데 깨진 JSON', 0, '[{"name":', ''],
    ['성공인데 null', 0, 'null', ''],
    ['성공인데 객체', 0, '{}', ''],
    ['성공인데 배열 둘', 0, '[] []', ''],
  ]) {
    const r = run(code, out, err);
    assert.deepEqual(r.calls, [], `${label}: 관문을 부르지 않는다`);
    assert.notEqual(r.status, 0, label);
    assert.notEqual(r.stderr.trim(), '', `${label}: 이유가 보인다`);
    if (code) assert.ok(r.stderr.includes(`필수 검사 조회 실패(관문을 부르지 않음, 종료 ${code}): ${out ? '' : err.trimEnd()}`), r.stderr);
  }
  // 필수 검사 말고 다른 조회가 비어도 전체 입력을 만들지 못했으니 부르지 않는다.
  const broken = run(0, checks, '', '');
  assert.deepEqual([broken.calls, broken.status === 0], [[], false]);
});

test('필수 검사가 있는 저장소의 한 줄 예시: 실패 목록은 그대로 넘기고, 없음·조회 오류는 빈 목록이 되지 않아 관문이 거절한다', {
  skip: spawnSync('jq', ['--version']).status === 0 ? false : 'jq가 없다(예시가 jq를 쓴다)'}, () => {
  const line = CARDS.split('\n').find(l => l.startsWith('`jq -n --argjson pr ') && l.endsWith('| kadan merge-gate <업무>`'));
  assert.ok(line, '한 줄 예시가 있다');
  const script = line.slice(1, -1).replaceAll('<소유자/이름>', 'owner/repo').replaceAll('<소유자>/<이름>', 'owner/repo').replace('<업무>', 'repo/w');
  assert.doesNotMatch(script, /<|\|\|/);
  const bin = fs.mkdtempSync(path.join(process.env.KADAN_HOME, 'fake-line-')), seen = path.join(bin, 'gate-input');
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/bash
case "$1 $2" in
  "pr checks") printf "%s" "$CHECKS_OUT"; printf "%s" "$CHECKS_ERR" >&2; exit "$CHECKS_CODE" ;;
  "api --paginate") echo '[]' ;;
  *) echo '{}' ;;
esac
`, {mode: 0o755});
  fs.writeFileSync(path.join(bin, 'kadan'), '#!/bin/bash\ncat > "$GATE_SEEN"\n', {mode: 0o755});
  const run = (code, out, err) => {
    fs.writeFileSync(seen, '(부르지 않음)');
    spawnSync('bash', ['-c', script], {encoding: 'utf8', timeout: 10_000, env: {...process.env,
      PATH: `${bin}:${process.env.PATH}`, GATE_SEEN: seen, CHECKS_CODE: String(code), CHECKS_OUT: out, CHECKS_ERR: err}});
    return fs.readFileSync(seen, 'utf8');
  };
  const checks = [{name: 'ci', state: 'FAILURE', bucket: 'fail'}];
  assert.deepEqual(JSON.parse(run(0, JSON.stringify(checks), '')).requiredChecks, checks);
  for (const [label, code, err] of [['필수 검사 없음', 1, "no required checks reported on the 'feat/x' branch"],
    ['네트워크', 1, 'connect: connection refused'], ['인증', 1, 'HTTP 401: Bad credentials'], ['권한', 1, 'HTTP 403: Forbidden']]) {
    assert.equal(run(code, '', err), '', `${label}: 관문 입력이 빈다`);
  }
  // 빈 입력은 실제 관문이 입력 오류(종료 2)로 거절한다.
  const home = fs.mkdtempSync(path.join(process.env.KADAN_HOME, 'line-home-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  const gate = spawnSync(process.execPath, [CLI, 'merge-gate', 'repo/w'], {input: '', encoding: 'utf8', timeout: 20_000,
    env: {...process.env, KADAN_HOME: home, KADAN_WINDOW: 'none', KADAN_ROLE: ''}});
  assert.equal(gate.status, 2, gate.stderr);
  assert.match(gate.stderr, /stdin이 JSON이 아닙니다/);
  assert.equal(gate.stdout, '');
});

test('kadan-super 지침: 검사 이름이 없으면 test, PR의 test Check Run 선확인, 없으면 틀부터', () => {
  const line = SUPER.split('\n').find(l => l.includes('기본 이름 `test`로 등록한다'));
  assert.ok(line, '안내 줄이 있다');
  assert.match(line, /검사 이름을 따로 말하지 않고/);
  assert.match(line, /--required-checks test --quote "<kyle 원문>"/);
  assert.match(line, /`test` Check Run이 실제로 있는지 먼저/);
  assert.match(line, /\]\(\.\.\/\.\.\/docs\/templates\/private-repo-ci\.yml\)/);
  assert.match(line, /틀을 넣는 일\(CI 도입은 사용자 결정\)부터/);
  assert.match(line, /거절 이유가 금지 경로뿐이고 \[확인 다섯\]\([^)]+\)이 맞을 때만 슈퍼감독이 직접 머지하고, `필수 검사 없음` 등 다른 거절이 함께 나오면 결정 요청으로 올린다/);
});

test('격리 홈: 기본 이름으로 등록하면 requiredChecks가 [test]이고, PR head의 test 성공 Check Run으로 관문의 등록 검사 판정이 통과한다', () => {
  // 격리 홈 아래에 만들어 시험 프로세스가 끝날 때 함께 지워진다(helpers/isolated-home.mjs).
  const home = fs.mkdtempSync(path.join(process.env.KADAN_HOME, 'ci-template-'));
  const repoDir = fs.realpathSync(fs.mkdtempSync(path.join(process.env.KADAN_HOME, 'ci-template-repo-')));
  assert.equal(spawnSync('git', ['-C', repoDir, 'init', '--quiet'], {encoding: 'utf8'}).status, 0);
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  // 문서에 적힌 등록 명령 그대로(자리표시만 시험용 저장소로).
  const saved = spawnSync(process.execPath, [CLI, 'autopilot', 'repo', 'owner/repo', '--required-checks', 'test'], {
    env: {...process.env, KADAN_HOME: home, KADAN_WINDOW: 'none', KADAN_ROLE: ''}, encoding: 'utf8', timeout: 20_000});
  assert.equal(saved.status, 0, saved.stdout + saved.stderr);
  assert.deepEqual(readPolicy(home).repos['owner/repo'].requiredChecks, ['test']);

  // 관문에 넘기는 PR: 브랜치 보호가 없어 requiredChecks는 비고, head의 check-runs에 틀이 만든 `test`가 있다.
  const head = 'c'.repeat(40);
  new WorkStore(home).create({key: 'repo/w', title: '업무', goal: '결과', scope: '범위', acceptance: '조건',
    owner: '감독', repoPath: repoDir});
  const input = checkRuns => JSON.stringify({
    pr: {url: 'https://github.com/owner/repo/pull/7', number: 7, state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN', headRefOid: head, baseRefName: 'main', changedFiles: 1},
    files: [{filename: 'docs/a.md', status: 'modified'}],
    requiredChecks: [],
    repo: {mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: true},
    checkRuns});
  const gate = checkRuns => mergeGate('repo/w', input(checkRuns),
    {home, by: '슈퍼', deps: {origin: () => 'owner/repo'}});
  const runs = (id, name) => [{total_count: 1,
    check_runs: [{id, name, head_sha: head, status: 'completed', conclusion: 'success'}]}];
  const r = gate(runs(1, 'test'));
  assert.deepEqual([r.checkSource, r.registeredChecks], ['registered', ['test']]);
  assert.equal(r.reasons.some(reason => /필수 검사|등록 검사|checkRuns/.test(reason)), false, r.reasons.join('\n'));
  // 검수 PASS 기록이 없는 시험 업무라 전체 판정은 검수 이유로 거절된다. 여기서는 등록 검사 판정만 본다.
  assert.ok(r.reasons.length > 0 && r.reasons.every(reason => /검수/.test(reason)), r.reasons.join('\n'));
  // 대조: matrix로 이름이 바뀐 검사만 있으면 등록 검사 `test`가 없다고 거절한다.
  assert.ok(gate(runs(2, 'test (ubuntu-latest, 22)')).reasons.some(reason => /등록 검사 1건이 PR head에 없음/.test(reason)));
});
