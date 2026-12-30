// 카단 역할 세션에서 시험 파일 없이 부르면 전체 시험을 돌리지 않는지 본다. 진짜 전체 목록은 절대 돌리지 않는다:
// 실행기는 자기 옆의 시험 목록을 읽으므로, 실행기와 도우미를 임시 폴더로 복사하고 가짜 시험 하나만 둔다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {WHOLE_RUN_REFUSAL, wholeRunRefusal} from './helpers/whole-run.mjs';

const here = fileURLToPath(new URL('./', import.meta.url));
const IN_ROLE = [{KADAN_ROLE: 'qa-작업자'}, {KADAN_PANE_SOCKET: 'kadan'}, {TMUX: '/private/tmp/tmux-501/kadan,1,0'}];
const OUTSIDE = [{}, {KADAN_ROLE: ''}, {CI: 'true'}, {TMUX: '/private/tmp/tmux-501/default,1,0'}];

test('판정: 역할 세션이고 파일도 --all도 없을 때만 거절한다', () => {
  for (const env of IN_ROLE) {
    assert.equal(wholeRunRefusal({env, files: [], all: false}), WHOLE_RUN_REFUSAL, JSON.stringify(env));
    assert.equal(wholeRunRefusal({env, files: ['tests/a.test.mjs'], all: false}), null);
    assert.equal(wholeRunRefusal({env, files: [], all: true}), null);
  }
  for (const env of OUTSIDE) assert.equal(wholeRunRefusal({env, files: [], all: false}), null, JSON.stringify(env));
  assert.doesNotMatch(WHOLE_RUN_REFUSAL, /\n/, '안내는 한 줄이다');
  assert.match(WHOLE_RUN_REFUSAL, /npm test -- --all/);
});

// 실행기 사본과 가짜 시험 하나(only.test.mjs)만 있는 폴더. run은 그 안에서 실행기를 부르고 가짜 시험이 돈 횟수를 센다.
function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'whole-run-')));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  fs.mkdirSync(path.join(root, 'tests'));
  fs.copyFileSync(path.join(here, 'run.mjs'), path.join(root, 'tests', 'run.mjs'));
  fs.cpSync(path.join(here, 'helpers'), path.join(root, 'tests', 'helpers'), {recursive: true});
  fs.symlinkSync(path.join(here, '..', 'src'), path.join(root, 'src'));
  const ran = path.join(root, 'ran.log');
  fs.writeFileSync(path.join(root, 'tests', 'only.test.mjs'), `import test from 'node:test';import fs from 'node:fs';
test('fake', () => fs.appendFileSync(${JSON.stringify(ran)}, 'x'));`);
  const run = (args, extra) => {
    const env = {...process.env};
    for (const key of ['NODE_TEST_CONTEXT', 'KADAN_ROLE', 'KADAN_PANE_SOCKET', 'TMUX', 'TMUX_PANE']) delete env[key];
    fs.writeFileSync(ran, '');
    const r = spawnSync(process.execPath, ['tests/run.mjs', ...args],
      {cwd: root, env: {...env, ...extra}, encoding: 'utf8'});
    return {status: r.status, stderr: r.stderr, stdout: r.stdout, count: fs.readFileSync(ran, 'utf8').length};
  };
  return {root, run};
}

test('실행기: 역할 세션의 빈 목록은 종료 2와 안내 한 줄, --all·사람·CI 조각은 목록을 돈다', t => {
  const {run} = sandbox(t);
  for (const args of [[], ['--shard=1/1'], ['--test-name-pattern', 'fake']]) {
    assert.deepEqual(run(args, IN_ROLE[0]),
      {status: 2, stderr: `${WHOLE_RUN_REFUSAL}\n`, stdout: '', count: 0}, args.join(' '));
  }
  assert.equal(run([], IN_ROLE[1]).status, 2);
  const passes = [[['--all'], IN_ROLE[0]], [['tests/only.test.mjs'], IN_ROLE[0]], [[], {}],
    [['--shard=1/1'], {CI: 'true'}]];
  for (const [args, env] of passes) {
    const r = run(args, env);
    assert.deepEqual([r.status, r.count], [0, 1], `${args.join(' ')} ${JSON.stringify(env)}\n${r.stderr}`);
  }
});

test('실행기: 역할 세션에서 돌린 시험이 실행기를 파일 없이 다시 불러도 거절되지 않는다', t => {
  const {root, run} = sandbox(t);
  // tests/ 밖에 두어 안쪽 실행기의 목록(only.test.mjs)에는 들어가지 않는다.
  fs.writeFileSync(path.join(root, 'nested.test.mjs'), `import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
test('nested', () => {
  const env = {...process.env}; delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ['tests/run.mjs'], {env, encoding: 'utf8'});
  assert.equal(r.status, 0, r.stderr);
});`);
  for (const env of IN_ROLE) {
    const r = run(['nested.test.mjs'], env);
    assert.deepEqual([r.status, r.count], [0, 1], `${JSON.stringify(env)}\n${r.stdout}${r.stderr}`);
  }
});
