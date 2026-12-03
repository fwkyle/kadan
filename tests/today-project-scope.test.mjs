import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
    // commondir가 없는 `.git` 파일(서브모듈 등)은 그 폴더가 뿌리다.
    const sub = path.join(base, 'sub');
    fs.mkdirSync(sub);fs.writeFileSync(path.join(sub, '.git'), 'gitdir: ../Main/.git/modules/sub\n');
    assert.equal(repoRootOf(sub), sub);
    assert.throws(() => repoRootOf(path.join(base, '없는-폴더')));
  } finally { process.env.PATH = savedPath; }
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

test('today §6-3 경로 기억: 같은 경로는 파일 시스템을 다시 보지 않고, 기한이 지나면 다시 확인해 달라진 것만 세대를 올린다', () => {
  const {base, main, tree, plain} = fixture();
  let time = 1_000_000;
  const scope = createProjectScope({now: () => time, maxAgeMs: 600_000, maxEntries: 3});
  assert.equal(scope.request(tree), main);
  assert.equal(scope.record(path.join(main, 'src')), main);
  assert.equal(scope.request(path.join(base, '없는-폴더')), null, '보낸 경로를 못 풀면 아무것도 맞추지 않는다');
  assert.equal(scope.info().checks, 3);
  for (let i = 0; i < 5; i++) { scope.refresh();scope.request(tree);scope.record(path.join(main, 'src')); }
  assert.equal(scope.info().checks, 3, '기억한 경로는 다시 확인하지 않는다');
  assert.equal(scope.epoch(), 0);
  // 기록 쪽 폴더가 사라지면 적힌 글자 그대로가 기준이다.
  assert.equal(scope.record('/없는/저장소'), '/없는/저장소');
  assert.equal(scope.info().known, 3, '기억은 상한을 넘지 않는다');
  // 기한 뒤: worktree 폴더를 옮겨 없앴다 → 다시 확인하고 세대가 오른다.
  fs.renameSync(tree, path.join(base, 'moved'));
  time += 599_999;
  assert.equal(scope.refresh(), 0, '기한 전에는 다시 보지 않는다');
  assert.equal(scope.request(path.join(main, 'src')), main);
  time += 600_000;
  const before = scope.info().checks;
  scope.refresh();
  assert.ok(scope.info().checks > before);
  assert.equal(scope.record(plain), plain);
});

test('today 경로 기억: 기한 뒤 풀이가 달라지면 세대가 오른다', () => {
  const {base, main, tree} = fixture();
  let time = 0;
  const scope = createProjectScope({now: () => time, maxAgeMs: 1000});
  assert.equal(scope.request(tree), main);
  fs.renameSync(tree, path.join(base, 'moved'));
  time = 999;
  assert.equal(scope.refresh(), 0);
  assert.equal(scope.request(tree), main, '기한 전에는 기억한 값');
  time = 1000;
  assert.equal(scope.refresh(), 1);
  assert.equal(scope.request(tree), null);
  time = 2500;
  assert.equal(scope.refresh(), 1, '달라진 것이 없으면 세대는 그대로');
});
