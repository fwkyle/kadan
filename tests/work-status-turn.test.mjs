// 12-26 발견 F11: 디스코드 업무 상태 메시지가 이미 지난 차례·다음 행동을 그대로 보였다.
// 본문만 만들어 비교한다. 디스코드로 보내지 않는다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {WorkStore} from '../src/work-store.mjs';
import {CardStore} from '../src/card-store.mjs';
import {DecisionStore} from '../src/decisions.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {buildCardCenter} from '../src/card-center.mjs';
import {operationsFlowSummaries} from '../src/operations-flow.mjs';
import {workDashboardModel} from '../src/work-dashboard.mjs';
import {buildWorkStatus} from '../src/work-status-message.mjs';

const KEY = 'repo/w', OWNER = '감독', WORKER = '작업자', OLD_NEXT = '어느 색으로 할지 답해 주세요';
const later = ms => new Date(Date.now() + ms).toISOString();

function world(mode) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-status-turn-'));
  if (mode === 'sqlite') { createDatabase(home); writeStorageMarker(home, 'sqlite'); }
  const works = new WorkStore(home), cards = new CardStore(home);
  works.create({key: KEY, title: '업무', goal: '결과', scope: '범위', acceptance: '조건', owner: OWNER, repoPath: home});
  const change = (action, patch, by = OWNER) => works.change(KEY, action, patch,
    {revision: works.get(KEY).revision, by, note: '시험'});
  const execute = () => {
    change('execute', {title: '구현', body: '본문', phase: 'implementation', round: '1'});
    const key = works.get(KEY).executions.at(-1).key;
    cards.update(key, {status: 'ready', scope: '범위'}, {revision: cards.get(key).revision, by: OWNER, note: '시험'});
    return key;
  };
  const send = (key, ms) => appendLedger({kind: 'send', by: OWNER, role: WORKER, taskId: key.split('/')[1],
    executionKey: key, t: later(ms)}, home);
  const lines = () => {
    const status = buildWorkStatus(home, KEY);
    assert.ok(status, '상태 메시지를 만든다');
    const pick = name => status.content.split('\n').find(line => line.startsWith(name)).slice(name.length);
    return {turn: pick('현재 차례: '), next: pick('다음 행동: '), content: status.content};
  };
  // 같은 자료로 만든 대시보드 업무 행의 차례·다음 행동.
  const dashboard = () => {
    const list = works.list(), entries = readLedger(home);
    const center = buildCardCenter({cards: cards.list(), entries, tree: [], runtimeKnown: false});
    const flows = operationsFlowSummaries(home, list, {cards: center.cards});
    const row = workDashboardModel(list, center, entries, flows)[0];
    return {turn: row.turnLabel, next: row.next};
  };
  return {home, works, cards, change, execute, send, lines, dashboard};
}

// '빈 홈'은 DB를 미리 만들지 않은 시험 홈이다. 첫 기록 때 저장소가 스스로 DB를 만든다(JSONL만 쓰는 저장 방식은 없어졌다).
for (const mode of ['sqlite', '빈 홈']) {
  test(`[${mode}] 사용자 차례를 적은 뒤 작업자에게 발령하면 옛 차례 대신 대시보드와 같은 값을 보인다`, () => {
    const w = world(mode);
    const key = w.execute();
    w.change('update', {turnOwner: '사용자', nextAction: OLD_NEXT});
    const before = w.lines();
    assert.deepEqual([before.turn, before.next], ['사용자', OLD_NEXT], '아직 유효한 차례는 적은 그대로다');
    w.send(key, 2000);
    const after = w.lines(), board = w.dashboard();
    console.log(`F11 [${mode}] 발령 뒤: 차례=${after.turn} · 다음=${after.next} | 대시보드: ${board.turn} · ${board.next}`);
    assert.notEqual(after.turn, '사용자');
    assert.notEqual(after.next, OLD_NEXT);
    assert.deepEqual([after.turn, after.next], [board.turn, board.next]);
    // 줄 구성은 그대로다(값만 바뀐다). '- '로 시작하는 실행 줄의 상태는 발령으로 원래 바뀐다.
    const names = text => text.split('\n').filter(line => !line.startsWith('- ')).map(line => line.split(':')[0]);
    assert.deepEqual(names(after.content), names(before.content));
  });
}

test('작업자가 진행을 보고한 뒤에는 작업자 차례다', () => {
  const w = world('sqlite'), key = w.execute();
  w.cards.update(key, {status: 'assigned', role: WORKER, board: '판', rallyId: 'r', rallyTitle: '묶음',
    rallyRound: '1', rallyStep: 'implementation'}, {revision: w.cards.get(key).revision, by: OWNER, note: '배정'});
  w.change('update', {turnOwner: '사용자', nextAction: OLD_NEXT});
  w.send(key, -1000);
  w.cards.update(key, {activity: 'running'}, {revision: w.cards.get(key).revision, by: WORKER, note: '시작'});
  const {turn, next} = w.lines();
  assert.deepEqual([turn, next], [WORKER, '배정된 실행을 진행합니다.']);
});

test('사용자 결정이 열려 있으면 지난 차례 대신 사용자를 보인다(@user를 그대로 보이지 않는다)', () => {
  const w = world('sqlite'), key = w.execute();
  w.change('update', {turnOwner: WORKER, nextAction: '구현'});
  w.send(key, 2000);
  new DecisionStore(w.home, {notify: () => ({delivered: true})}).request(key, {question: '색을 정할까요?',
    options: ['파랑', '초록'], recommendation: '파랑', reason: '시험\n- 확인 경로 없음: 합성 자료'}, '슈퍼감독');
  const {turn, next} = w.lines();
  assert.equal(turn, '사용자');
  assert.match(next, /^색을 정할까요\?/);
});

test('차례를 적은 적 없으면 후속 판정을, 완료한 업무는 옛 차례 없이 보인다', () => {
  const w = world('sqlite');
  assert.deepEqual([w.lines().turn, w.lines().next], [OWNER, '다음 실행과 담당자를 기록하세요.']);
  const key = w.execute();
  w.change('update', {turnOwner: '사용자', nextAction: OLD_NEXT});
  w.send(key, 1000);
  appendLedger({kind: 'done', by: OWNER, role: WORKER, taskId: key.split('/')[1], executionKey: key,
    result: 'ok', t: later(2000)}, w.home);
  w.change('complete', {result: '끝'});
  const {turn, next, content} = w.lines();
  assert.match(content, /상태: 완료/);
  assert.deepEqual([turn, next], ['없음', '없음']);
});

test('감시 모듈을 먼저 읽는 프로세스도 시작하고, 지난 차례를 후속 판정으로 바꿔 보인다', () => {
  const w = world('sqlite'), key = w.execute();
  w.change('update', {turnOwner: '사용자', nextAction: OLD_NEXT});
  w.send(key, 2000);
  const script = `await import('./src/watch.mjs');
    const {buildWorkStatus} = await import('./src/work-status-message.mjs');
    console.log(buildWorkStatus(process.argv[1], '${KEY}').content);`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, w.home],
    {encoding: 'utf8', cwd: path.resolve(import.meta.dirname, '..')});
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /^현재 차례: 감독$/m);
});
