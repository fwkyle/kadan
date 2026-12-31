import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {CardStore} from '../src/card-store.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {openDatabase} from '../src/storage.mjs';

// KDN-TODO-371: 카드 폴더를 제자리로 옮긴 뒤 이력 저장이 실패하면, 이력 없는 폴더가 남아 같은 ID로 다시 만들 수 없었다.
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-card-restore-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const cards = new CardStore(home), run = sql => { const db = openDatabase(home); try { db.exec(sql); } finally { db.close(); } };
  cards.create({repo: 'repo', id: 'first', repoPath: home, body: '# 첫 카드'});
  return {home, cards, target: path.join(home, 'cards', 'repo', 'next'),
    make: () => cards.create({repo: 'repo', id: 'next', repoPath: home, body: '# 다음 카드'}),
    creating: () => fs.readdirSync(path.join(home, 'cards')).filter(name => name.startsWith('.creating-')),
    fail: () => run(`CREATE TRIGGER fail_card BEFORE INSERT ON events WHEN NEW.stream LIKE 'cards/%'
      BEGIN SELECT RAISE(ABORT, '가짜 이력 실패'); END`),
    heal: () => run('DROP TRIGGER fail_card')};
}

test('이력 저장이 실패하면 방금 만든 폴더를 임시 이름으로 되돌리고, 같은 ID로 다시 만들 수 있다', t => {
  const f = fixture(t);
  f.fail();
  assert.throws(f.make, error => error.message === '가짜 이력 실패');
  assert.equal(fs.existsSync(f.target), false, '이력 없는 카드 폴더가 제자리에 남지 않는다');
  const [left] = f.creating();
  assert.equal(fs.readFileSync(path.join(f.home, 'cards', left, 'card.md'), 'utf8'), '# 다음 카드', '내용은 지우지 않는다');
  f.heal();
  assert.equal(f.make().revision, 1);
  assert.deepEqual(f.cards.list().map(c => c.key).sort(), ['repo/first', 'repo/next']);
});

test('업무에서 실행을 등록하다 실패해도 이미 있던 카드 폴더는 그대로다', t => {
  const f = fixture(t), works = new WorkStore(f.home), root = path.join(f.home, 'cards', 'repo');
  works.create({key: 'repo/w', title: '업무', goal: 'g', scope: 's', acceptance: 'a', owner: '감독', repoPath: f.home, board: 'b'});
  const before = fs.readdirSync(root);
  f.fail();
  assert.throws(() => works.change('repo/w', 'execute', {title: '실행', body: '본문', phase: 'implementation', round: '1'},
    {revision: 1, by: '감독', note: '등록'}), /가짜 이력 실패/);
  assert.deepEqual(fs.readdirSync(root), before);
  assert.equal(works.get('repo/w').executions.length, 0);
  assert.throws(() => f.cards.create({repo: 'repo', id: 'first', repoPath: f.home, body: '# 겹침'}), /카드가 이미 있음/);
  assert.equal(fs.readFileSync(path.join(root, 'first', 'card.md'), 'utf8'), '# 첫 카드');
});

test('되돌리기도 실패하면 처음 오류와 남은 폴더 경로를 함께 알린다', t => {
  const f = fixture(t), {renameSync} = fs;
  f.fail();
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === f.target) throw new Error('가짜 되돌리기 실패');
    return renameSync(from, to);
  });
  assert.throws(f.make, error => /가짜 이력 실패/.test(error.message) && /가짜 되돌리기 실패/.test(error.message)
    && error.message.includes(f.target));
  assert.equal(fs.existsSync(path.join(f.target, 'card.md')), true);
});

test('이력은 들어가고 현재값만 실패해도, 거래 전체가 되돌려졌으면 폴더도 되돌린다', t => {
  const f = fixture(t), db = openDatabase(f.home);
  db.exec(`CREATE TRIGGER fail_head BEFORE INSERT ON heads WHEN NEW.stream LIKE 'cards/%'
    BEGIN SELECT RAISE(ABORT, '가짜 현재값 실패'); END`);
  assert.throws(f.make, /^Error: 가짜 현재값 실패$/);
  assert.equal(fs.existsSync(f.target), false);
  assert.equal(f.creating().length, 1);
  db.exec('DROP TRIGGER fail_head'); db.close();
  assert.equal(f.make().revision, 1);
});

// 자동 전달은 쓰기 잠금 안에서 오류를 받아 멈춘 사실을 저장한다. 그때 이력이 이미 남은 카드의 폴더를 옮기면 이력만 남는다.
test('이력이 저장된 뒤의 실패에는 폴더를 옮기지 않는다', t => {
  const f = fixture(t);
  f.cards.locked(() => {
    const {get} = f.cards;
    f.cards.get = () => { throw new Error('가짜 읽기 실패'); };
    assert.throws(f.make, /가짜 읽기 실패/);
    f.cards.get = get;
  });
  assert.equal(f.cards.get('repo/next').body, '# 다음 카드');
});
