// Why: 카단을 공백·한글이 든 폴더에 두면 new URL(..., import.meta.url).pathname이 %20·%EA… 그대로라
// CLI·자식 모듈·gui/dist·스킬 폴더를 못 찾는다. 실제로 그런 폴더에 복사해 돌려 보고, 같은 꼴이 src·tests에 다시 들어오지 않게 막는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC = path.join(ROOT, 'src');
const TESTS = path.join(ROOT, 'tests');
const ENCODED_PATH = /import\.meta\.url\s*,?\s*\)\s*\??\.\s*pathname\b/g;
// tests에서 검사하지 않는 파일과 이유
const TESTS_OK = {
  'import-meta-path.test.mjs': '이 파일이다. 막으려는 꼴을 설명 주석과 검사식 표본 글자로만 적고 경로로 쓰지 않는다',
};

// 링크가 아니라 복사한다: node가 링크를 실제 경로로 풀면 import.meta.url에 공백·한글이 남지 않는다.
function copyRepo(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-path-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const repo = path.join(base, '공백 경로 테스트');
  const home = path.join(base, 'home'), user = path.join(base, 'user');
  for (const dir of [repo, home, user]) fs.mkdirSync(dir);
  fs.cpSync(SRC, path.join(repo, 'src'), {recursive: true});
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(repo, 'package.json'));
  const load = file => import(pathToFileURL(path.join(repo, 'src', file)).href);
  return {repo, home, user, load};
}

test('공백·한글 폴더: 업무 글 보관이 자식 모듈을 찾아 실행한다', async t => {
  const {home, load} = copyRepo(t);
  const {setArchivedSync} = await load('thread-archive.mjs');
  // 봇 설정이 없으면 자식이 요청 없이 skip으로 답한다. 자식을 못 찾으면 '자식 프로세스 오류'가 된다.
  const result = setArchivedSync({home, env: {}, threadId: '1', archived: true});
  assert.equal(result.skip, true, JSON.stringify(result));
  assert.equal(result.outcome, 'failed');
});

test('공백·한글 폴더: 대시보드가 부르는 CLI 경로가 실제 파일이다', async t => {
  const {repo, load} = copyRepo(t);
  const {startSecretaryDefault, restartRoleDefault, askDefault} = await load('center-wall.mjs');
  const called = [];
  const run = async (_node, args) => { called.push(args[0]); return {stdout: ''}; };
  await startSecretaryDefault({env: {}, run});
  await restartRoleDefault({role: '시험', reason: '시험', expectPid: 1, env: {}, run});
  await askDefault({to: '시험', message: '시험', env: {}, run}).catch(() => {}); // 빈 출력 해석은 이 시험의 관심이 아니다
  const cli = fs.realpathSync(path.join(repo, 'src', 'cli.mjs'));
  assert.deepEqual(called.map(file => fs.existsSync(file) ? fs.realpathSync(file) : `없는 파일: ${file}`), [cli, cli, cli]);
});

test('공백·한글 폴더: kadan doctor가 gui/dist를 찾는다', t => {
  const {repo, home, user} = copyRepo(t);
  fs.mkdirSync(path.join(repo, 'gui', 'dist'), {recursive: true});
  fs.writeFileSync(path.join(repo, 'gui', 'dist', 'index.html'), '<!doctype html>');
  const env = {...process.env, HOME: user, KADAN_HOME: home, KADAN_FLOOR: 'tmux'};
  const run = spawnSync(process.execPath, [path.join(repo, 'src', 'cli.mjs'), 'doctor', '--json'],
    {env, encoding: 'utf8', timeout: 30000});
  const check = JSON.parse(run.stdout).checks.find(row => row.id === 'dashboard-build');
  assert.equal(check?.state, 'ok', JSON.stringify(check));
});

test('src에는 import.meta.url 주소의 pathname을 파일 경로로 쓰는 곳이 없다', () => {
  for (const sample of ["new URL('./a.mjs', import.meta.url).pathname",
    'new URL(\n  "../a.mjs",\n  import.meta.url,\n)\n  .pathname']) {
    assert.equal(sample.match(ENCODED_PATH)?.length, 1, `검사식이 놓침: ${sample}`);
  }
  assert.equal("fileURLToPath(new URL('./a.mjs', import.meta.url))".match(ENCODED_PATH), null);

  const files = fs.readdirSync(SRC, {recursive: true}).filter(file => /\.(mjs|js|cjs)$/.test(file));
  assert.ok(files.includes('cli.mjs'), 'src 파일 목록을 읽지 못했다');
  const found = files.flatMap(file => {
    const text = fs.readFileSync(path.join(SRC, file), 'utf8');
    return [...text.matchAll(ENCODED_PATH)].map(m => `src/${file}:${text.slice(0, m.index).split('\n').length}`);
  });
  assert.deepEqual(found, [], 'fileURLToPath(new URL(..., import.meta.url))을 쓴다');
});

test('tests에도(하위 폴더 포함) import.meta.url 주소의 pathname을 파일 경로로 쓰는 곳이 없다', () => {
  const files = fs.readdirSync(TESTS, {recursive: true}).filter(file => /\.(mjs|js|cjs)$/.test(file));
  assert.ok(files.includes('run.mjs') && files.includes(path.join('helpers', 'swap-rig.mjs')), 'tests 파일 목록을 읽지 못했다');
  const found = files.filter(file => !Object.hasOwn(TESTS_OK, file)).flatMap(file => {
    const text = fs.readFileSync(path.join(TESTS, file), 'utf8');
    return [...text.matchAll(ENCODED_PATH)].map(m => `tests/${file}:${text.slice(0, m.index).split('\n').length}`);
  });
  assert.deepEqual(found, [], 'fileURLToPath(new URL(..., import.meta.url))을 쓴다');
});
