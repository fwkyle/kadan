import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createProjectScope, repoRootOf} from '../src/today-project-scope.mjs';

// 진짜 git 저장소를 만들지 않는다. `.git` 폴더·`.git` 파일·`commondir`를 손으로 놓아, git 명령 없이 풀리는 것을 보인다
// (git 명령은 이 가짜 저장소를 저장소로 인정하지 않는다: HEAD·objects가 없다).
function fixture() {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-scope-')));
  const main = path.join(base, 'Main'), tree = path.join(base, 'trees', 'feature');
  const plain = path.join(base, 'plain', 'deep');
  const admin = path.join(main, '.git', 'worktrees', 'feature');
  for (const dir of [path.join(main, 'src'), admin, path.join(tree, 'src'), plain]) {
    fs.mkdirSync(dir, {recursive: true});
  }
  fs.writeFileSync(path.join(admin, 'commondir'), '../..\n');
  fs.writeFileSync(path.join(tree, '.git'), `gitdir: ${admin}\n`);
  return {base, main, tree, plain};
}

test('today §6-3 경로 정규화: 본 저장소·하위 폴더·worktree가 git 명령 없이 같은 뿌리로 풀린다', () => {
  const {base, main, tree, plain} = fixture();
  const source = fs.readFileSync(new URL('../src/today-project-scope.mjs', import.meta.url), 'utf8')
    + fs.readFileSync(new URL('../src/dashboard-today.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /child_process|spawn|execFile/, '두 모듈은 하위 프로세스를 띄우는 코드를 들지 않는다');
  const savedPath = process.env.PATH;
  process.env.PATH = '';
  try {
    assert.equal(repoRootOf(main), main);
    assert.equal(repoRootOf(path.join(main, 'src')), main);
    assert.equal(repoRootOf(tree), main, 'worktree는 공통 git 폴더가 있는 본 저장소');
    assert.equal(repoRootOf(path.join(tree, 'src')), main);
    assert.equal(repoRootOf(`${main}${path.sep}`), main, '끝의 /');
    // git 저장소가 아닌 폴더는 실제 경로 그 자체다(위 폴더로 넓히지 않는다).
    assert.equal(repoRootOf(plain), plain);
    assert.notEqual(repoRootOf(path.dirname(plain)), plain);
    // 링크를 거쳐 와도 같다.
    const link = path.join(base, 'link');
    fs.symlinkSync(path.join(tree, 'src'), link);
    assert.equal(repoRootOf(link), main);
    assert.throws(() => repoRootOf(path.join(base, '없는-폴더')));
  } finally { process.env.PATH = savedPath; }
});

// 메타데이터를 작업 폴더 밖에 둔 저장소(git init --separate-git-dir)의 파일 모양:
//   <본 작업 폴더>/.git            "gitdir: <메타데이터 폴더>"       (commondir 없음)
//   <worktree>/.git               "gitdir: <메타데이터 폴더>/worktrees/<이름>"
//   <메타데이터 폴더>/worktrees/<이름>/commondir   "../.."
function separateFixture() {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-scope-sep-')));
  const meta = path.join(base, 'metadata.git'), main = path.join(base, 'main'), linked = path.join(base, 'linked');
  const admin = path.join(meta, 'worktrees', 'linked');
  for (const dir of [admin, path.join(main, 'src'), path.join(linked, 'src')]) fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(main, '.git'), `gitdir: ${meta}\n`);
  fs.writeFileSync(path.join(linked, '.git'), `gitdir: ${admin}\n`);
  fs.writeFileSync(path.join(admin, 'commondir'), '../..\n');
  return {base, meta, main, linked};
}

test('today f0455ac9-2 메타데이터가 작업 폴더 밖인 저장소: 본 작업 폴더와 worktree가 같은 공통 폴더로 모인다', () => {
  const {base, meta, main, linked} = separateFixture();
  const savedPath = process.env.PATH;
  process.env.PATH = '';
  try {
    assert.equal(repoRootOf(main), meta);
    assert.equal(repoRootOf(linked), meta);
    assert.equal(repoRootOf(path.join(main, 'src')), repoRootOf(path.join(linked, 'src')));
    // 상대 경로로 적힌 gitdir(서브모듈 꼴)도 따라간다. 가리킨 폴더가 아직 없어도 글자 그대로를 기준으로 삼는다.
    const sub = path.join(base, 'sub');
    fs.mkdirSync(sub);fs.writeFileSync(path.join(sub, '.git'), 'gitdir: ../metadata.git/modules/sub\n');
    assert.equal(repoRootOf(sub), path.join(meta, 'modules', 'sub'));
  } finally { process.env.PATH = savedPath; }
});

test('today f0455ac9-2 재현 그대로: git init --separate-git-dir + git worktree add로 만든 두 폴더가 같은 기준이다', t => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-scope-git-')));
  const meta = path.join(base, 'metadata.git'), main = path.join(base, 'main'), linked = path.join(base, 'linked');
  const env = {...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null'};
  const identity = ['-c', 'user.name=tester', '-c', 'user.email=tester@example.com'];
  const git = (cwd, ...args) => spawnSync('git', [...identity, ...args], {cwd, env, encoding: 'utf8'});
  if (git(base, '--version').status !== 0) { t.skip('git 없음');return; }
  assert.equal(git(base, 'init', '-q', '--separate-git-dir', meta, main).status, 0);
  assert.equal(git(main, 'commit', '-q', '--allow-empty', '-m', 'init').status, 0);
  const added = git(main, 'worktree', 'add', '-q', '--detach', linked);
  assert.equal(added.status, 0, added.stderr);
  // git이 말하는 공통 폴더와 같은 값이다(시험에서만 git을 부른다. 제품 코드는 부르지 않는다).
  const reported = git(linked, 'rev-parse', '--git-common-dir').stdout.trim();
  const common = fs.realpathSync.native(path.resolve(linked, reported));
  assert.equal(repoRootOf(main), common);
  assert.equal(repoRootOf(linked), common);
  // 보통 저장소와 그 worktree는 지금처럼 본 저장소 뿌리다.
  const plain = path.join(base, 'plain'), tree = path.join(base, 'plain-tree');
  assert.equal(git(base, 'init', '-q', plain).status, 0);
  assert.equal(git(plain, 'commit', '-q', '--allow-empty', '-m', 'init').status, 0);
  assert.equal(git(plain, 'worktree', 'add', '-q', '--detach', tree).status, 0);
  assert.equal(repoRootOf(plain), plain);
  assert.equal(repoRootOf(tree), plain);
});

test('today 경로 정규화: 같은 폴더면 대소문자·한글 조합 방식이 달라도 같다(파일 시스템이 구분하지 않을 때)', t => {
  const {base, main} = fixture();
  const upper = path.join(base, 'MAIN', 'SRC');
  // 대소문자를 구분하는 파일 시스템에서는 다른 폴더라 약속의 대상이 아니다.
  if (fs.existsSync(upper)) assert.equal(repoRootOf(upper), main);
  else t.diagnostic('대소문자를 구분하는 파일 시스템: 대소문자 사례 건너뜀');
  const nfc = path.join(base, '한글'.normalize('NFC'));
  fs.mkdirSync(nfc);
  const nfd = path.join(base, '한글'.normalize('NFD'));
  if (fs.existsSync(nfd)) assert.equal(repoRootOf(nfd), repoRootOf(nfc));
  else t.diagnostic('조합 방식을 구분하는 파일 시스템: NFC/NFD 사례 건너뜀');
});

test('today §6-3 경로 기억: 같은 경로는 파일 시스템을 다시 보지 않고, 기한이 지나면 다시 확인한다', () => {
  const {base, main, tree, plain} = fixture();
  let time = 1_000_000;
  const scope = createProjectScope({now: () => time, maxAgeMs: 600_000, maxEntries: 2});
  assert.equal(scope.request(tree), main);
  assert.equal(scope.record(path.join(main, 'src')), main);
  assert.equal(scope.request(path.join(base, '없는-폴더')), null, '보낸 경로를 못 풀면 아무것도 맞추지 않는다');
  assert.equal(scope.info().checks, 3);
  for (let i = 0; i < 5; i++) { scope.refresh();scope.request(tree);scope.record(path.join(main, 'src')); }
  assert.equal(scope.info().checks, 3, '기억한 경로는 다시 확인하지 않는다');
  assert.equal(scope.epoch(), 0);
  // 기록 쪽 폴더가 사라지면 적힌 글자 그대로가 기준이다.
  assert.equal(scope.record('/없는/저장소'), '/없는/저장소');
  // 보낸 경로는 상한을 넘으면 먼저 넣은 것부터 버린다. 보낸 경로가 밀려나는 것은 세대를 올리지 않는다.
  scope.request(plain);
  assert.equal(scope.info().known, 4, '보낸 경로 2개 + 기록 경로 2개');
  assert.equal(scope.epoch(), 0);
  time += 599_999;
  assert.equal(scope.refresh(), 0, '기한 전에는 다시 보지 않는다');
  const before = scope.info().checks;
  time += 1;
  scope.refresh();
  assert.equal(scope.info().checks - before, 4, '기한이 지난 경로를 모두 다시 확인한다');
  assert.equal(scope.epoch(), 0, '달라진 것이 없으면 세대는 그대로');
});

test('today 경로 기억: 기한 뒤 풀이가 달라지면 세대가 오른다. 시계가 뒤로 가면 기한과 상관없이 다시 확인한다', () => {
  const {base, main, tree} = fixture();
  let time = 10_000;
  const scope = createProjectScope({now: () => time, maxAgeMs: 1000});
  assert.equal(scope.request(tree), main);
  fs.renameSync(tree, path.join(base, 'moved'));
  time = 10_999;
  assert.equal(scope.refresh(), 0);
  assert.equal(scope.request(tree), main, '기한 전에는 기억한 값');
  time = 11_000;
  assert.equal(scope.refresh(), 1);
  assert.equal(scope.request(tree), null);
  time = 12_500;
  assert.equal(scope.refresh(), 1, '달라진 것이 없으면 세대는 그대로');
  fs.renameSync(path.join(base, 'moved'), tree);
  time = 5000;
  assert.equal(scope.refresh(), 2, '시계가 기억한 시각보다 앞으로 돌아가면 다시 확인한다');
  assert.equal(scope.request(tree), main);
});

test('today f0455ac9-3 기억에서 밀려난 기록 경로는 다시 풀 때 달라질 수 있으므로 세대를 올린다', () => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-scope-evict-')));
  const [a, b, c] = ['a', 'b', 'c'].map(name => { const dir = path.join(base, name);fs.mkdirSync(dir);return dir; });
  const alias = path.join(base, 'alias');
  fs.symlinkSync(a, alias);
  const scope = createProjectScope({now: () => 0, maxEntries: 2});
  assert.equal(scope.record(alias), a);
  assert.equal(scope.record(b), b);
  assert.equal(scope.epoch(), 0);
  // 링크를 b로 돌린다. 기억한 동안에는 앞 값 그대로다(세대도 그대로).
  fs.renameSync(alias, path.join(base, 'alias-old'));
  fs.symlinkSync(b, alias);
  assert.equal(scope.record(alias), a);
  assert.equal(scope.epoch(), 0);
  // 세 번째 기록 경로가 alias를 밀어낸다: 세대가 올라, 앞 풀이로 만든 집계를 다시 만들게 한다.
  assert.equal(scope.record(c), c);
  assert.equal(scope.epoch(), 1);
  assert.equal(scope.record(alias), b, '다시 풀면 새 값');
  assert.equal(scope.epoch(), 2, 'alias가 들어오며 b가 밀려났다');
});

test('today 경로 기억: 같은 글자는 보낸 경로로 풀든 기록 경로로 풀든 같은 값이다', () => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-scope-share-')));
  const a = path.join(base, 'a'), b = path.join(base, 'b'), alias = path.join(base, 'alias');
  fs.mkdirSync(a);fs.mkdirSync(b);
  fs.symlinkSync(a, alias);
  const scope = createProjectScope({now: () => 0});
  assert.equal(scope.request(alias), a);
  fs.renameSync(alias, path.join(base, 'alias-old'));
  fs.symlinkSync(b, alias);
  // 링크가 바뀐 뒤 기록 경로로 처음 풀어도, 이미 기억한 보낸 경로의 풀이와 같다.
  assert.equal(scope.record(alias), a);
  assert.equal(scope.info().checks, 1);
});
