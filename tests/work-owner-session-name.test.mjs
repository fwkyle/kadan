// 업무 책임 감독을 세션 이름(kadan-<역할>)으로 적어도 역할 이름으로 저장되는지(KDN-TODO-021).
// 진짜 역할 이름이 `kadan-`으로 시작하는 경우가 흔하므로, 그 이름은 그대로 두는지도 함께 본다. 격리 홈만 쓴다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {sessionName} from '../src/cli-basics.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {WorkStore} from '../src/work-store.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const NOTICE = /책임 감독 이름을 세션 이름\(kadan-판-감독\)에서 역할 이름\(판-감독\)으로 바꿔 저장했습니다\./;

function fixture(started, table = null) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-owner-name-'));
  for (const role of started) appendLedger({kind: 'start', role, session: sessionName(role), panePid: 1, by: '시험'}, home);
  if (table) {
    const file = path.join(home, 'parents.json');
    fs.writeFileSync(file, JSON.stringify(table));
    appendLedger({kind: 'hierarchy-loaded', path: file, by: 'watch'}, home);
  }
  const env = {...process.env, KADAN_HOME: home, KADAN_ROLE: '시험-슈퍼감독', KADAN_NOTIFY: 'off'};
  const run = (args, extra = {}) => spawnSync(process.execPath, [cli, 'work', ...args],
    {env: {...env, ...extra}, cwd: os.tmpdir(), encoding: 'utf8'});
  const create = (id, owner) => run(['create', `r/${id}`, '--title', 't', '--goal', 'g', '--scope', 's',
    '--acceptance', 'a', '--owner', owner, '--repo-path', home]);
  return {home, run, create, get: id => new WorkStore(home).get(`r/${id}`)};
}

test('세션 이름으로 적은 책임 감독은 역할 이름으로 저장하고 한 줄로 알린다(만들기·고치기)', () => {
  const f = fixture(['판-감독', '다른-감독']);
  const made = f.create('one', 'kadan-판-감독');
  assert.equal(made.status, 0, made.stderr);
  assert.equal(JSON.parse(made.stdout).owner, '판-감독');
  assert.equal(made.stderr.match(new RegExp(NOTICE, 'g'))?.length, 1, made.stderr);
  assert.equal(f.get('one').owner, '판-감독');

  assert.equal(f.create('two', '다른-감독').status, 0);
  const changed = f.run(['update', 'r/two', '--revision', '1', '--owner', 'kadan-판-감독', '--note', '교체']);
  assert.equal(changed.status, 0, changed.stderr);
  assert.match(changed.stderr, NOTICE);
  assert.equal(f.get('two').owner, '판-감독');
  // 저장이 거절되면 바꿨다고 알리지 않는다.
  const stale = f.run(['update', 'r/two', '--revision', '1', '--owner', 'kadan-판-감독', '--note', '옛 판']);
  assert.notEqual(stale.status, 0);
  assert.doesNotMatch(stale.stderr, NOTICE);
});

test('관계표에만 있는 역할도 있는 역할로 본다', () => {
  const f = fixture([], {'판-감독': '@user'});
  const made = f.create('one', 'kadan-판-감독');
  assert.match(made.stderr, NOTICE);
  assert.equal(f.get('one').owner, '판-감독');
});

test('kadan-으로 시작하는 역할이 있거나 둘 다 없으면 적은 그대로 둔다', () => {
  for (const [label, started, owner] of [
    ['적은 이름의 역할만 있음', ['kadan-판-감독'], 'kadan-판-감독'],
    ['둘 다 있음', ['kadan-판-감독', '판-감독'], 'kadan-판-감독'],
    ['둘 다 없음', ['다른-감독'], 'kadan-판-감독'],
    ['앞을 떼면 빈 이름', ['판-감독'], 'kadan-'],
    ['앞을 떼면 이름이 될 글자가 없음', ['판-감독'], 'kadan---'],
  ]) {
    const f = fixture(started);
    const made = f.create('one', owner);
    assert.equal(made.status, 0, `${label}: ${made.stderr}`);
    assert.equal(f.get('one').owner, owner, label);
    assert.doesNotMatch(made.stderr, /역할 이름/, label);
    const again = f.run(['update', 'r/one', '--revision', '1', '--owner', owner, '--note', '그대로']);
    assert.equal(again.status, 0, `${label}: ${again.stderr}`);
    assert.equal(f.get('one').owner, owner, label);
  }
});

test('옛 업무에 남은 세션 이름은 고쳐 쓰지 않는다', () => {
  const f = fixture(['다른-감독']);
  assert.equal(f.create('old', 'kadan-판-감독').status, 0);
  appendLedger({kind: 'start', role: '판-감독', session: 'kadan-판-감독', panePid: 2, by: '시험'}, f.home);
  const noted = f.run(['update', 'r/old', '--revision', '1', '--progress', '진행', '--note', '책임은 안 건드림']);
  assert.equal(noted.status, 0, noted.stderr);
  assert.equal(f.get('old').owner, 'kadan-판-감독');
});

test('역할 이름과 글자까지 같지 않으면 바꾸지 않는다(세션 이름만 겹치는 다른 이름·@user)', () => {
  for (const [label, started, owner, table] of [
    ['점이 든 역할의 세션 이름', ['real.name'], 'kadan-real-name'],
    ['빈칸이 섞임', ['a-b'], 'kadan-a b'],
    ['붙임표가 하나 더 있음', ['a-b'], 'kadan--a-b'],
    ['점이 섞임', ['a-b'], 'kadan-a.b'],
    ['관계표의 역할과 빈칸만 다름', [], 'kadan-a b', {'a-b': '@user'}],
    ['사용자를 가리키는 예약 이름', [], 'kadan-@user', {boss: '@user'}],
  ]) {
    const f = fixture(started, table);
    const made = f.create('one', owner);
    assert.equal(made.status, 0, `${label}: ${made.stderr}`);
    assert.equal(f.get('one').owner, owner, label);
    const again = f.run(['update', 'r/one', '--revision', '1', '--owner', owner, '--note', '그대로']);
    assert.equal(again.status, 0, `${label}: ${again.stderr}`);
    assert.equal(f.get('one').owner, owner, label);
    assert.doesNotMatch(made.stderr + again.stderr, /역할 이름/, label);
  }
});

test('바꿔 저장한 업무는 그 역할이 직접 마감할 수 있다', () => {
  const f = fixture(['plain']);
  assert.equal(f.create('one', 'kadan-plain').status, 0);
  assert.equal(f.get('one').owner, 'plain');
  const closed = f.run(['complete', 'r/one', '--revision', '1', '--result', '확인함', '--note', '마감'], {KADAN_ROLE: 'plain'});
  assert.equal(closed.status, 0, closed.stderr);
  assert.equal(f.get('one').status, 'done');
});
