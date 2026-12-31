// '저장소 꼭대기 일치' 판정(KDN-TODO-337): 검수 자리(mainRepo)와 시니어 읽기 폴더(resolveRepoReadDir)가 한 함수를 쓴다.
// 아래 표는 합치기 전 두 함수의 결과를 그대로 적은 것이다. 한쪽만 바뀌면 여기서 걸린다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {mainRepo} from '../src/review-slots.mjs';
import {resolveRepoReadDir} from '../src/senior.mjs';

const env = {...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null'};
function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'user.name=Top fixture', '-c', 'user.email=top@example.test', ...args], {cwd, env, encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr);
}
const HINT = '저장소 절대경로나 카드의 저장소 이름을 주세요';
const notRepo = dir => ({error: `저장소 경로가 아닙니다: ${dir}. ${HINT}`});
const notTop = (dir, top) => ({error: `저장소 꼭대기가 아닙니다: ${dir} (꼭대기: ${top}). ${HINT}`});
const attempt = (fn, input) => { try { return {value: fn(input)}; } catch (error) { return {error: error.message}; } };

test('저장소 꼭대기 판정: 경계 입력마다 검수 자리와 시니어의 값·오류 문구가 합치기 전과 같다', () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-top-')));
  const at = (...parts) => path.join(base, ...parts);
  const init = (name, ...args) => { fs.mkdirSync(at(name)); git(at(name), 'init', '-q', ...args); };
  init('repo');
  fs.mkdirSync(at('repo', 'sub'));
  fs.writeFileSync(at('repo', 'sub', 'x'), '1');
  git(at('repo'), 'add', 'sub/x'); git(at('repo'), 'commit', '-q', '-m', 'x');
  git(at('repo'), 'worktree', 'add', '-q', '--detach', at('wt'));
  fs.symlinkSync(at('repo'), at('link')); fs.symlinkSync(at('repo', 'sub'), at('sublink'));
  fs.mkdirSync(at('plain')); init('bare.git', '--bare'); init('sp ace'); init('do$llar');
  init('moved'); git(at('moved'), 'config', 'core.worktree', at('plain'));
  fs.mkdirSync(at('sep')); git(base, 'init', '-q', `--separate-git-dir=${at('meta.git')}`, at('sep'));
  const repo = at('repo'), ok = value => ({value}), none = ok(null);
  // 이름: [입력, 검수 자리, 시니어 읽기 폴더]
  const table = {
    '일반 저장소': [repo, ok(repo), ok(repo)],
    'worktree 꼭대기': [at('wt'), ok(repo), ok(at('wt'))],
    '링크 저장소': [at('link'), ok(repo), ok(repo)],
    '하위 폴더': [at('repo', 'sub'), notTop(at('repo', 'sub'), repo), none],
    '링크 아래 하위 폴더': [at('link', 'sub'), notTop(at('link', 'sub'), repo), none],
    '하위 폴더를 가리키는 링크': [at('sublink'), notTop(at('sublink'), repo), none],
    '비git 폴더': [at('plain'), notRepo(at('plain')), none],
    '없는 경로': [at('missing'), notRepo(at('missing')), none],
    'bare 저장소': [at('bare.git'), notTop(at('bare.git'), '없음'), none],
    '.git 폴더': [at('repo', '.git'), notTop(at('repo', '.git'), '없음'), none],
    'git 폴더를 따로 둔 저장소': [at('sep'), {error: `일반 저장소만 지원(bare 저장소 아님): ${at('sep')}. 일반 저장소 경로를 주세요`}, ok(at('sep'))],
    '꼭대기를 다른 폴더로 돌린 저장소': [at('moved'), notTop(at('moved'), at('plain')), none],
    '읽기 폴더로 못 쓰는 글자(공백)': [at('sp ace'), ok(at('sp ace')), none],
    '읽기 폴더로 못 쓰는 글자($)': [at('do$llar'), ok(at('do$llar')), none],
    '루트': ['/', notRepo('/'), none],
  };
  for (const [name, [input, slot, senior]] of Object.entries(table)) {
    assert.deepEqual(attempt(mainRepo, input), slot, `검수 자리: ${name}`);
    assert.deepEqual(attempt(resolveRepoReadDir, input), senior, `시니어: ${name}`);
  }
  // 홈이 저장소여도 시니어는 받지 않는다(홈 전체를 읽기 폴더로 열지 않는다).
  const before = process.env.HOME;
  process.env.HOME = repo;
  try { assert.equal(resolveRepoReadDir(repo), null); assert.equal(mainRepo(repo), repo); }
  finally { if (before === undefined) delete process.env.HOME; else process.env.HOME = before; }
});

test('두 모듈은 꼭대기를 직접 묻지 않고 공용 함수를 쓴다', () => {
  for (const name of ['review-slots.mjs', 'senior.mjs']) {
    const source = fs.readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8');
    assert.ok(source.includes("import {repoToplevel} from './repo-toplevel.mjs'"), `${name}: 공용 함수를 쓰지 않음`);
    assert.ok(!source.includes('--show-toplevel'), `${name}: 꼭대기를 직접 물음`);
  }
});
