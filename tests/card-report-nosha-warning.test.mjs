// Why: 커밋 SHA 없는 changes는 업무의 모든 PR 머지 판정을 막는데, 등록할 때 아무 말이 없어 검수자가 몰랐다(TODO:KDN-TODO-1024).
// 등록은 그대로 받고(반대 의견이 기록에서 빠지면 안 된다) stderr에만 알린다. 실제 CLI 프로세스로 stdout·stderr·종료 코드를 본다.
// 문구는 2026-12-29에 정한 글자 그대로라 상수를 가져오지 않고 여기 다시 적는다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {CardStore} from '../src/card-store.mjs';

const WARNING = "경고: 커밋 SHA 없이 changes를 등록했다 — 이 업무의 모든 PR 머지 판정이 '검수 SHA 없음'으로 막힌다. "
  + '코드 검수라면 --sha <40자리 커밋>을 붙여 다시 등록하라\n';
const badSha = text => `경고: --sha는 7~40자리 16진 커밋이어야 해서 기록하지 않았습니다 (${text})\n`;
const SHA = 'a'.repeat(40), CLI = new URL('../src/cli.mjs', import.meta.url).pathname;

function fixture() {
  const temp = name => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), name)));
  const home = temp('kadan-nosha-warn-'), repoPath = temp('kadan-nosha-warn-repo-');
  assert.equal(spawnSync('git', ['-C', repoPath, 'init', '--quiet']).status, 0);
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  const cards = new CardStore(home);
  const create = (id, body = '검수 결과') => {
    const card = cards.create({repo: 'repo', id, repoPath, body: '# ' + id, by: '감독'});
    if (body) fs.writeFileSync(card.resultPath, body);
    return card.key;
  };
  const lease = (id, sha) => {
    const dir = path.join(home, 'review-slots', 'repo-12345678');
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(path.join(dir, 'repo.json'), JSON.stringify({repo: repoPath}));
    fs.writeFileSync(path.join(dir, 'slot-1.lease.json'),
      JSON.stringify({for: id, sha, at: new Date().toISOString(), slot: 'slot-1'}));
  };
  const report = (key, outcome, ...extra) => {
    const run = spawnSync(process.execPath, [CLI, 'card', 'report', key, '--revision', String(cards.get(key).revision),
      '--outcome', outcome, ...extra], {env: {...process.env, KADAN_HOME: home, KADAN_ROLE: '검수자'},
      cwd: os.tmpdir(), encoding: 'utf8', timeout: 20_000, input: ''});
    return {status: run.status, stderr: run.stderr, stdout: run.stdout};
  };
  return {cards, create, lease, report};
}

test('SHA 없는 changes: 등록은 그대로 되고 stdout은 JSON, stderr에 정한 경고 한 줄이 나온다', () => {
  const f = fixture(), key = f.create('plain');
  const run = f.report(key, 'changes');
  assert.deepEqual([run.status, run.stderr], [0, WARNING]);
  const shown = JSON.parse(run.stdout), saved = f.cards.get(key);
  assert.deepEqual([shown.key, shown.result.outcome, shown.result.reviewedSha], [key, 'changes', null]);
  assert.deepEqual(shown.result, saved.result);
  assert.equal(saved.revision, 2);
});

test('형식이 틀린 --sha로 낸 changes는 기존 형식 경고 뒤에 이 경고도 나온다', () => {
  const f = fixture(), key = f.create('bad-sha');
  const run = f.report(key, 'changes', '--sha', 'xyz');
  assert.deepEqual([run.status, run.stderr], [0, badSha('xyz') + WARNING]);
  assert.equal(JSON.parse(run.stdout).result.reviewedSha, null);
});

test('커밋이 정해진 changes(준 값·검수 자리)와 다른 판정에는 경고가 없다', () => {
  const f = fixture();
  const given = f.report(f.create('given'), 'changes', '--sha', SHA);
  assert.deepEqual([given.status, given.stderr, JSON.parse(given.stdout).result.reviewedShaSource], [0, '', 'given']);
  const slot = f.create('slot');
  f.lease('slot', SHA);
  const leased = f.report(slot, 'changes');
  assert.deepEqual([leased.status, leased.stderr, JSON.parse(leased.stdout).result.reviewedShaSource], [0, '', 'slot']);
  for (const outcome of ['pass', 'implemented', 'exception', 'ok', 'failed']) {
    const run = f.report(f.create('other-' + outcome), outcome);
    assert.deepEqual([run.status, run.stderr, JSON.parse(run.stdout).result.reviewedSha], [0, '', null], outcome);
  }
});

test('등록이 실패하면 등록했다는 경고를 내지 않는다', () => {
  const f = fixture(), key = f.create('no-file', null);
  const run = f.report(key, 'changes');
  assert.notEqual(run.status, 0);
  assert.ok(!run.stderr.includes('커밋 SHA 없이 changes를 등록했다'), run.stderr);
  assert.equal(f.cards.get(key).result, undefined);
});
