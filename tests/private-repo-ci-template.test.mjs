// 비공개 저장소용 기본 CI 틀(docs/templates/private-repo-ci.yml)과 기본 검사 이름 `test` 안내를 검사한다.
// 틀은 YAML 해석기 없이(의존성 제로) 줄 단위로 본다. 등록·관문 판정은 격리 홈에서 실제 CLI·관문 함수로 확인한다.
// GitHub·운영 홈·tmux에는 닿지 않는다. 저장소 이름은 시험용(owner/repo)이다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {readPolicy} from '../src/autopilot-repo-policy.mjs';
import {mergeGate, forbiddenGroup} from '../src/merge-gate.mjs';

const CLI = new URL('../src/cli.mjs', import.meta.url).pathname;
const read = rel => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const TEMPLATE_PATH = 'docs/templates/private-repo-ci.yml';
const TEMPLATE = read(TEMPLATE_PATH);
const CARDS = read('docs/autopilot-repo-cards.md');
const SUPER = read('skills/kadan-super/SKILL.md');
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
  assert.doesNotMatch(code.join('\n'), /:\s*write\b/, '쓰기 권한이 없다');
  assert.ok(topBlock('concurrency').some(line => line.trim() === 'cancel-in-progress: true'));
  assert.match(code.join('\n'), /^ {4}timeout-minutes: \d+$/m);
});

test('틀: 작업은 test 하나이고 이름도 test, matrix가 없어 Check Run 이름이 정확히 test다', () => {
  const jobs = topBlock('jobs');
  const jobIds = jobs.filter(line => /^ {2}\S/.test(line)).map(line => line.trim());
  assert.deepEqual(jobIds, ['test:']);
  assert.deepEqual(jobs.filter(line => /^ {4}name:/.test(line)).map(line => line.trim()), ['name: test']);
  assert.doesNotMatch(code.join('\n'), /\b(matrix|strategy)\b/);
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
  assert.match(section, /`\.github\/workflows\/ci\.yml`로 그대로 복사/);
  assert.match(section, /`kadan autopilot repo <소유자\/이름> --required-checks test`/);
  assert.match(section, /--quote "<kyle 원문>"/);
  assert.match(section, /`test`라는 Check Run이 실제로 생기는지 먼저 본다/);
  assert.match(section, /사용자 승인 머지/);
});

test('kadan-super 지침: 검사 이름이 없으면 test, PR의 test Check Run 선확인, 없으면 틀부터', () => {
  const line = SUPER.split('\n').find(l => l.includes('기본 이름 `test`로 등록한다'));
  assert.ok(line, '안내 줄이 있다');
  assert.match(line, /검사 이름을 따로 말하지 않고/);
  assert.match(line, /--required-checks test --quote "<kyle 원문>"/);
  assert.match(line, /`test` Check Run이 실제로 있는지 먼저/);
  assert.match(line, /\]\(\.\.\/\.\.\/docs\/templates\/private-repo-ci\.yml\)/);
  assert.match(line, /틀을 넣는 일\(사용자 결정·승인 머지\)부터/);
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
