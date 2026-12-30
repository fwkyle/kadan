import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {assertTestHome,underTest} from '../src/test-home-guard.mjs';

const src = fileURLToPath(new URL('../src/', import.meta.url));
const CLI = '/home/u/Dev/kadan/src/cli.mjs'; // 운영 주 스크립트(process.argv[1]) 모양

// 저장 관문을 지나는 쓰기 5가지를 해 보고 이름별 결과를 한 줄 JSON으로 찍는 스크립트.
const writes = (home, repo) => `
    import {ledgerHome,appendLedger,saveMailBody} from '${src}ledger.mjs';
    import {CardStore} from '${src}card-store.mjs';
    import {openLedgerView} from '${src}ledger-view-store.mjs';
    const home = ${home}, out = {};
    const tries = {
      ledgerHome: () => ledgerHome(),
      ledger: () => appendLedger({kind:'plan',board:'guard',taskId:'guard-1',by:'시험'}, home),
      body: () => saveMailBody('guarddigest', '본문', home),
      card: () => new CardStore(home).create({repo:'guard',id:'guard-1',repoPath:'${repo}',sourcePath:'${repo}/card.md',title:'가드',body:'본문'}),
      view: () => openLedgerView(home).close(),
    };
    for (const [name, fn] of Object.entries(tries)) { try { fn(); out[name] = 'ok'; } catch (e) { out[name] = e.message; } }
    console.log(JSON.stringify(out));`;
const NAMES = ['ledgerHome', 'ledger', 'body', 'card', 'view'];
const ALL_OK = Object.fromEntries(NAMES.map(name => [name, 'ok']));

test('시험 가드: 시험 중 원장 위치가 없거나 실사용 경로(링크 포함)면 실패하고 격리 경로는 통과', () => {
  const user = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-guard-user-'));
  const live = path.join(user, '.kadan');
  fs.mkdirSync(live);
  const link = path.join(user, 'link');
  fs.symlinkSync(live, link);
  const inTest = {env:{NODE_TEST_CONTEXT:'child-v8'},execArgv:[],main:CLI,userHome:user};
  assert.equal(underTest(), true);
  assert.throws(() => assertTestHome(undefined, inTest), /원장 위치 없음/);
  assert.throws(() => assertTestHome(live, inTest), /실사용 원장 사용 금지/);
  assert.throws(() => assertTestHome(link, inTest), /실사용 원장 사용 금지/);
  assert.throws(() => assertTestHome(live, {env:{},execArgv:['--test'],main:CLI,userHome:user}), /실사용 원장 사용 금지/);
  // 시험 파일을 `node tests/x.test.mjs`로 직접 돌리면 표시가 하나도 없고 주 스크립트만 시험 파일이다.
  const direct = {env:{},execArgv:[],main:'/repo/tests/x.test.mjs',userHome:user};
  assert.throws(() => assertTestHome(undefined, direct), /원장 위치 없음/);
  assert.throws(() => assertTestHome(live, direct), /실사용 원장 사용 금지/);
  assert.doesNotThrow(() => assertTestHome(path.join(user, 'isolated'), direct));
  assert.doesNotThrow(() => assertTestHome(path.join(user, 'isolated'), inTest));
  // 시험 밖(운영)에서는 실사용 경로도 그대로 쓴다.
  assert.doesNotThrow(() => assertTestHome(live, {env:{},execArgv:[],main:CLI,userHome:user}));
  assert.doesNotThrow(() => assertTestHome(undefined, {env:{},execArgv:[],main:CLI,userHome:user}));
});

// 임시 폴더가 놓인 볼륨이 대소문자를 구분하지 않는가. 운영체제 이름으로 가르지 않는다(맥에도 구분하는 볼륨이 있다).
const foldsCase = dir => {
  fs.writeFileSync(path.join(dir, 'case-probe'), '');
  return fs.existsSync(path.join(dir, 'CASE-PROBE'));
};
const ALIASES = ['.KADAN', '.Kadan', '.kadaN'], NEAR = ['.kadan2', '.KADAN2', '.kadan-x', 'kadan', '.kada'];

for (const made of [true, false]) {
  test(`시험 가드: 기본 홈이 ${made ? '있을' : '아직 없을'} 때 대소문자 별칭은 비구분 볼륨에서만 실사용 경로다`, () => {
    const user = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-guard-case-'));
    if (made) fs.mkdirSync(path.join(user, '.kadan'));
    const inTest = {env:{KADAN_TEST_RUN:'1'},execArgv:[],main:CLI,userHome:user}, folds = foldsCase(user);
    const check = (home, blocked) => (blocked ? assert.throws(() => assertTestHome(home, inTest), /실사용 원장 사용 금지/, home)
      : assert.doesNotThrow(() => assertTestHome(home, inTest), home));
    check(path.join(user, '.kadan'), true);
    for (const name of ALIASES) check(path.join(user, name), folds);
    // 홈 폴더 쪽 철자가 다른 경로와 링크를 거친 경로도 같은 폴더다.
    check(path.join(path.dirname(user), path.basename(user).toUpperCase(), '.kadan'), folds);
    fs.symlinkSync(user, path.join(user, 'self'));
    check(path.join(user, 'self', '.kadan'), true);
    for (const name of NEAR) check(path.join(user, name), false);
    check(path.join(user, '.KADAN', 'sub'), false);
    // 시험 밖(운영)에서는 별칭도 그대로 쓴다.
    for (const name of ['.kadan', ...ALIASES])
      assert.doesNotThrow(() => assertTestHome(path.join(user, name), {...inTest, env:{}}), name);
    assert.equal(fs.existsSync(path.join(user, '.kadan')), made, '판정은 아무것도 만들지 않는다');
  });

  test(`시험 가드: 대소문자를 구분하는 볼륨에서는 기본 홈이 ${made ? '있어도' : '없어도'} .KADAN이 별개 폴더다`, t => {
    // 맥에서도 구분하는 볼륨의 답을 보도록, 철자가 다른 이름은 없다고 답하는 stat으로 바꾼다.
    const user = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-guard-exact-')));
    if (made) fs.mkdirSync(path.join(user, '.kadan'));
    const real = fs.statSync;
    t.mock.method(fs, 'statSync', (file, ...rest) => {
      const exact = user === file || user.startsWith(file === '/' ? file : file + path.sep)
        || (path.dirname(file) === user && fs.readdirSync(user).includes(path.basename(file)));
      if (!exact) throw Object.assign(new Error('ENOENT'), {code:'ENOENT'});
      return real(file, ...rest);
    });
    const inTest = {env:{KADAN_TEST_RUN:'1'},execArgv:[],main:CLI,userHome:user};
    assert.throws(() => assertTestHome(path.join(user, '.kadan'), inTest), /실사용 원장 사용 금지/);
    for (const name of [...ALIASES, ...NEAR]) assert.doesNotThrow(() => assertTestHome(path.join(user, name), inTest), name);
  });
}

test('시험 가드: KADAN_HOME 미지정이면 원장·우편 본문·카드·조회 캐시 쓰기가 실패하고 아무것도 남지 않는다', () => {
  const user = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-guard-e2e-'));
  const live = path.join(user, '.kadan');
  const repo = path.join(user, 'repo');
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'card.md'), '# 가드\n');
  const script = writes('process.argv[1]', repo);
  const run = (env, home) => {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script, home],
      {env:{PATH:process.env.PATH, HOME:user, ...env}, encoding:'utf8', timeout:15000});
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout.trim().split('\n').at(-1));
  };
  const blocked = run({NODE_TEST_CONTEXT:'child-v8'}, live);
  for (const name of NAMES) assert.match(blocked[name], /시험 중/, name);
  assert.equal(fs.existsSync(live), false);
  // 시험이 띄운 자식은 NODE_TEST_CONTEXT 없이 KADAN_TEST_RUN만 물려받기도 한다(2026-12-24 유출).
  const child = run({KADAN_TEST_RUN:'1'}, live);
  for (const name of NAMES) assert.match(child[name], /시험 중/, name);
  assert.equal(fs.existsSync(live), false);
  // 대소문자 별칭으로 준 홈도 비구분 볼륨이면 기본 홈이다. 아직 없는 홈이라 이름으로만 알 수 있다.
  if (foldsCase(repo)) {
    const alias = path.join(user, '.KADAN'), aliased = run({KADAN_TEST_RUN:'1', KADAN_HOME:alias}, alias);
    for (const name of NAMES) assert.match(aliased[name], /시험 중/, name);
    assert.equal(fs.existsSync(live), false);
  }
  const isolated = path.join(user, 'iso');
  const ok = run({NODE_TEST_CONTEXT:'child-v8', KADAN_HOME:isolated}, isolated);
  assert.deepEqual(ok, ALL_OK);
  assert.deepEqual(run({KADAN_TEST_RUN:'1', KADAN_HOME:isolated}, path.join(user, 'iso2')),
    ALL_OK);
  assert.equal(fs.existsSync(live), false);
  // 운영 실행(시험 표시 없음)은 기본 홈에 그대로 쓴다. 여기서 기본 홈은 가짜 HOME의 .kadan이다.
  assert.notEqual(user, os.userInfo().homedir);
  for (const env of [{}, {KADAN_TEST_RUN:'0'}]) {
    fs.rmSync(live, {recursive:true, force:true});
    assert.deepEqual(run(env, live), ALL_OK);
    assert.equal(fs.existsSync(path.join(live, 'kadan.sqlite')), true);
  }
});

// 표시(환경변수·실행 인자) 없이 `node <파일>`로 돌린 자식. 기본 홈은 가짜 HOME의 .kadan이고, 진짜 ~/.kadan은 보지 않는다.
function runFile(user, file, env = {}) {
  const r = spawnSync(process.execPath, [file], {env:{PATH:process.env.PATH, HOME:user, TMPDIR:user, ...env}, encoding:'utf8', timeout:15000});
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').at(-1));
}
function fakeRepo(name, file) {
  const user = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-guard-direct-')));
  assert.notEqual(user, os.userInfo().homedir);
  const live = path.join(user, '.kadan'), repo = path.join(user, name), script = path.join(repo, file);
  fs.mkdirSync(path.dirname(script), {recursive:true});
  fs.writeFileSync(path.join(repo, 'card.md'), '# 가드\n');
  return {user, live, repo, script};
}

test('시험 가드: 시험 파일을 node로 직접 돌려도 기본 홈 쓰기를 막고 0파일이며, 따로 준 홈에는 쓴다', () => {
  const {user, live, repo, script} = fakeRepo('repo', 'tests/direct.test.mjs');
  fs.writeFileSync(script, writes(`process.env.KADAN_HOME || ${JSON.stringify(live)}`, repo));
  for (const env of [{}, {KADAN_HOME:live}]) {
    const blocked = runFile(user, script, env);
    for (const name of NAMES) assert.match(blocked[name], /시험 중/, name);
    assert.equal(fs.existsSync(live), false, '기본 홈에 아무것도 생기지 않았다');
  }
  assert.deepEqual(runFile(user, script, {KADAN_HOME:path.join(user, 'iso')}), ALL_OK);
  assert.equal(fs.existsSync(live), false);
});

// 직접 돌린 시험 자신은 주 스크립트 이름으로 알아보지만, 그 시험이 띄운 src/cli.mjs는 이름으로 알 수 없다. 격리 홈 도우미가 표시를 물려준다.
test('시험 가드: 직접 돌린 시험이 KADAN_HOME 없이 띄운 src/cli.mjs도 기본 홈 쓰기를 막고 0파일이다', () => {
  const {user, live, script} = fakeRepo('repo', 'tests/direct-child.test.mjs');
  const helper = new URL('./helpers/isolated-home.mjs', import.meta.url).href;
  fs.writeFileSync(script, `
    import ${JSON.stringify(helper)};
    import {spawnSync} from 'node:child_process';
    const plan = env => {
      const r = spawnSync(process.execPath, [${JSON.stringify(`${src}cli.mjs`)}, 'plan', 'guard', 'guard-1'], {env, encoding:'utf8'});
      return {status:r.status, stderr:r.stderr};
    };
    const {KADAN_HOME, ...bare} = process.env;
    console.log(JSON.stringify({bare:plan(bare), isolated:plan(process.env)}));`);
  const seen = runFile(user, script);
  assert.equal(fs.existsSync(live), false, '기본 홈에 아무것도 생기지 않았다');
  assert.notEqual(seen.bare.status, 0);
  assert.match(seen.bare.stderr, /시험 중/);
  assert.equal(seen.isolated.status, 0, seen.isolated.stderr);
});

test('시험 가드: 이름에 test가 든 작업 폴더의 src/cli.mjs(운영 모양)는 기본 홈에 그대로 쓴다', () => {
  const {user, live, repo, script} = fakeRepo('tests/kadan-test-wt', 'src/cli.mjs');
  fs.writeFileSync(script, writes(JSON.stringify(live), repo));
  assert.deepEqual(runFile(user, script), ALL_OK);
  assert.equal(fs.existsSync(path.join(live, 'kadan.sqlite')), true);
});

// 운영을 시험으로 잘못 보면 원장 쓰기가 거절돼 모든 역할이 멈춘다. 판정 조건마다 운영 모양에서 거짓임을 표로 고정한다.
const OPS_MAIN = {
  '감시기·launchd(src/cli.mjs)': CLI,
  'npm 전역 링크(bin/kadan)': '/home/u/.nvm/versions/node/v24/bin/kadan',
  '역할 pane이 부르는 절대경로': '/home/u/.nvm/versions/node/v24/lib/node_modules/kadan/src/cli.mjs',
  '대시보드(src/wall.mjs)': '/home/u/Dev/kadan/src/wall.mjs',
  '대시보드(src/dashboard.mjs)': '/home/u/Dev/kadan/src/dashboard.mjs',
  '복구 스크립트(scripts)': '/home/u/Dev/kadan/scripts/recover-sessions.mjs',
  '이름에 test가 든 worktree': '/home/u/Dev/_worktrees/kadan-fix-test-guard/src/cli.mjs',
  'tests 폴더 아래 worktree': '/home/u/tests/kadan/src/cli.mjs',
  '.test.mjs로 끝나는 폴더 이름': '/home/u/tests/a.test.mjs/src/cli.mjs',
  '임시 폴더 아래 실행': '/private/tmp/kadan-test-1/src/cli.mjs',
  '역할 CLI claude': '/home/u/.local/bin/claude',
  '역할 CLI codex': '/home/u/.nvm/versions/node/v24/bin/codex',
  '역할 CLI agy': '/home/u/.local/bin/agy',
  'node -e의 첫 인자(홈 경로)': '/home/u/.kadan',
  '주 스크립트 없음(REPL·-e)': undefined,
  '빈 문자열': '',
  '시험 실행기': '/home/u/Dev/kadan/tests/run.mjs',
  '시험 도우미': '/home/u/Dev/kadan/tests/helpers/notify-child.mjs',
  '다른 저장소의 src 안 시험': '/home/u/tests-app/src/a.test.mjs',
};
const OPS_ENV = {
  '빈 환경(launchd)': {},
  'KADAN_TEST_RUN=0': {KADAN_TEST_RUN:'0'},
  'KADAN_TEST_RUN 빈 값': {KADAN_TEST_RUN:''},
  'KADAN_TEST_RUN=true(1이 아님)': {KADAN_TEST_RUN:'true'},
  'NODE_TEST_CONTEXT 빈 값': {NODE_TEST_CONTEXT:''},
  '비슷한 이름의 변수': {NODE_ENV:'test', KADAN_TEST_NOTIFY_SINK:'/x', KADAN_TEST_OWNER_a:'1', npm_lifecycle_event:'test'},
  '역할 셸(이름·폴더에 test)': {KADAN_ROLE:'test-작업자', KADAN_HOME:'/home/u/.kadan', PWD:'/home/u/Dev/_worktrees/kadan-test/tests'},
};
const OPS_EXEC_ARGV = {
  '없음': [],
  '--env-file': ['--env-file=/home/u/test.env'],
  '-e': ['--input-type=module', '-e'],
  '--test로 시작만 하는 인자': ['--test-reporter=spec', '--test-concurrency=1'],
};

test('시험 판정 조건별 운영 거짓 표: 운영의 주 스크립트·환경·실행 인자 모든 조합이 시험이 아니다', () => {
  for (const [m, main] of Object.entries(OPS_MAIN))
    for (const [e, env] of Object.entries(OPS_ENV))
      for (const [x, execArgv] of Object.entries(OPS_EXEC_ARGV))
        // main:undefined는 기본값(이 시험 파일)으로 바뀌므로 null로 준다.
        assert.equal(underTest({env, execArgv, main: main ?? null}), false, `${m} / ${e} / ${x}`);
  // 네 조건은 각각 하나만 참이어도 시험이다(나머지는 운영 모양).
  const ops = {env:{}, execArgv:[], main:CLI};
  assert.equal(underTest(ops), false);
  assert.equal(underTest({...ops, env:{KADAN_TEST_RUN:'1'}}), true);
  assert.equal(underTest({...ops, env:{NODE_TEST_CONTEXT:'child-v8'}}), true);
  assert.equal(underTest({...ops, execArgv:['--test']}), true);
  for (const main of ['/home/u/Dev/kadan/tests/x.test.mjs', 'C:\\repo\\tests\\a.test.mjs']) assert.equal(underTest({...ops, main}), true, main);
});
