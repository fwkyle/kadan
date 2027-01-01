// Why: 커밋 SHA 없는 changes는 업무의 PR 머지 판정을 막을 수 있는데, 등록할 때 아무 말이 없어 검수자가 몰랐다(TODO:KDN-TODO-1024).
// 등록은 그대로 받고(반대 의견이 기록에서 빠지면 안 된다) stderr에만 알린다. 실제 CLI 프로세스로 stdout·stderr·종료 코드를 본다.
// 커밋 SHA 없는 exception도 같은 검수자의 앞 pass를 무효로 만들므로 같은 방식으로 알린다(KDN-TODO-1184).
// 문구는 2026-12-29에 정한 글자 그대로라 상수를 가져오지 않고 여기 다시 적는다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {CardStore} from '../src/card-store.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {formatMergeCheck, mergeCheck} from '../src/merge-check.mjs';

const WARNING = "경고: 커밋 SHA 없이 changes를 등록했다 — 이 업무의 PR 머지 판정이 '검수 SHA 없음'으로 막힐 수 있다. "
  + '이 등록에는 SHA를 덧붙일 수 없다: 같은 검수자가 새 검수 실행에서 --sha <40자리 커밋>을 붙인 pass를 등록해야 풀린다\n';
const STOPPED = '경고: 커밋 SHA 없이 exception을 등록했다 — 같은 검수자가 앞서 낸 pass가 있으면 커밋과 상관없이 모두 세지 않아 '
  + '이 업무의 PR 머지 판정이 막힐 수 있다. 이 등록에는 SHA를 덧붙일 수 없다: 그 pass를 다시 세려면 '
  + '같은 검수자가 새 검수 실행에서 --sha <40자리 커밋>을 붙인 pass를 등록해야 한다\n';
const badSha = text => `경고: --sha는 7~40자리 16진 커밋이어야 해서 기록하지 않았습니다 (${text})\n`;
const SHA = 'a'.repeat(40), CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));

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
  // 업무에 연결한 검수 실행 하나를 그 담당에게 배정한다.
  const works = new WorkStore(home), WORK = 'repo/w';
  works.create({key: WORK, title: '업무', goal: '목표', scope: '범위', acceptance: '조건', owner: '감독', repoPath});
  const review = (id, role) => {
    const key = create(id);
    cards.update(key, {status: 'assigned', scope: '범위', board: 'b', role, rallyId: 'r-' + id, rallyTitle: '묶음',
      rallyRound: '1', rallyStep: 'review'}, {revision: cards.get(key).revision, by: '감독', note: '배정'});
    works.change(WORK, 'link', {execution: key, phase: 'review', round: 1},
      {revision: works.get(WORK).revision, by: '감독', note: '연결'});
    return key;
  };
  const judge = head => mergeCheck(WORK, {head}, {home}).result;
  const show = head => formatMergeCheck(mergeCheck(WORK, {head}, {home}));
  return {cards, create, lease, report, review, judge, show};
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

test('SHA 없는 exception: 등록은 그대로 되고 stdout은 JSON, stderr에 경고 한 줄. 커밋이 정해지면 경고가 없다', () => {
  const f = fixture(), key = f.create('stop-plain');
  const run = f.report(key, 'exception');
  assert.deepEqual([run.status, run.stderr], [0, STOPPED]);
  assert.deepEqual([JSON.parse(run.stdout).result.outcome, f.cards.get(key).result.reviewedSha], ['exception', null]);
  const wrong = f.report(f.create('stop-bad'), 'exception', '--sha', 'xyz');
  assert.deepEqual([wrong.status, wrong.stderr], [0, badSha('xyz') + STOPPED]);
  const given = f.report(f.create('stop-given'), 'exception', '--sha', SHA);
  assert.deepEqual([given.status, given.stderr, JSON.parse(given.stdout).result.reviewedShaSource], [0, '', 'given']);
  f.lease('stop-slot', SHA);
  const leased = f.report(f.create('stop-slot'), 'exception');
  assert.deepEqual([leased.status, leased.stderr, JSON.parse(leased.stdout).result.reviewedShaSource], [0, '', 'slot']);
});

test('커밋이 정해진 changes(준 값·검수 자리)와 다른 판정에는 경고가 없다', () => {
  const f = fixture();
  const given = f.report(f.create('given'), 'changes', '--sha', SHA);
  assert.deepEqual([given.status, given.stderr, JSON.parse(given.stdout).result.reviewedShaSource], [0, '', 'given']);
  const slot = f.create('slot');
  f.lease('slot', SHA);
  const leased = f.report(slot, 'changes');
  assert.deepEqual([leased.status, leased.stderr, JSON.parse(leased.stdout).result.reviewedShaSource], [0, '', 'slot']);
  for (const outcome of ['pass', 'implemented', 'ok', 'failed']) {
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

test('경고가 말하는 해소 경로: 같은 등록에는 SHA가 덧붙지 않고, 같은 검수자가 새 실행에서 --sha를 붙인 pass를 내야 풀린다', () => {
  const f = fixture(), withSha = ['--sha', SHA];
  assert.equal(f.report(f.review('x-1', '검수자-X'), 'pass', ...withSha).stderr, '');
  assert.equal(f.judge(SHA), '같음');

  const blocked = f.review('x-2', '검수자-X');
  assert.deepEqual([f.report(blocked, 'changes').stderr, f.judge(SHA)], [WARNING, '검수 SHA 없음']);
  const again = f.report(blocked, 'changes', ...withSha);
  assert.deepEqual([again.status, again.stderr, f.cards.get(blocked).result.reviewedSha], [0, WARNING, null]);
  assert.equal(f.judge(SHA), '검수 SHA 없음', '같은 실행에 다시 등록해도 그대로 막힌다');

  assert.equal(f.report(f.review('y-1', '검수자-Y'), 'pass', ...withSha).stderr, '');
  assert.equal(f.judge(SHA), '검수 SHA 없음', '다른 검수자의 pass로는 풀리지 않는다');

  const solved = f.report(f.review('x-3', '검수자-X'), 'pass', ...withSha);
  assert.deepEqual([solved.status, solved.stderr, f.judge(SHA)], [0, '', '같음']);
});

test('exception 경고가 말하는 해소 경로: 같은 검수자가 새 실행에서 --sha를 붙인 pass를 내면 앞 pass 대신 센다', () => {
  const f = fixture(), withSha = ['--sha', SHA];
  const passed = f.review('x-1', '검수자-X');
  f.report(passed, 'pass', ...withSha);
  const stopped = f.review('x-2', '검수자-X');
  assert.deepEqual([f.report(stopped, 'exception').stderr, f.judge(SHA)], [STOPPED, '검수 pass 없음']);
  assert.ok(f.show(SHA).split('\n').includes(`세지 않은 pass: ${passed} — 같은 검수자가 그 뒤에 exception(검수 중단)을 등록했습니다. `
    + '다시 세려면 같은 검수자가 새 검수 실행에서 --sha <40자리 커밋>을 붙인 pass를 등록하세요'), f.show(SHA));
  const again = f.report(stopped, 'exception', ...withSha);
  assert.deepEqual([again.status, again.stderr, f.cards.get(stopped).result.reviewedSha], [0, STOPPED, null]);
  const solved = f.report(f.review('x-3', '검수자-X'), 'pass', ...withSha);
  assert.deepEqual([solved.status, solved.stderr, f.judge(SHA)], [0, '', '같음']);
  assert.ok(!f.show(SHA).includes('세지 않은 pass'), '통과하면 안내하지 않는다');
});
