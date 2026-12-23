// Why: 완료·트리·대기·후속 판정이 명령마다 어긋나던 네 가지(발견 목록 묶음 2의 2~5번)를 한 파일에서 고정한다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {buildTree} from '../src/cli-tree.mjs';
import {openTaskIds} from '../src/handover-state.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {appendSpool} from '../src/stop-hook-spool.mjs';
import {CardStore} from '../src/card-store.mjs';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {workFollowup} from '../src/work-followup.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const at = n => new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString();
const role = 'p-worker', session = `kadan-${role}`;
const row = (kind, n, extra = {}) => ({kind, role, session, taskId: 'c', t: at(n), ...extra});

// ── 3번: 재발령된 과거 기록은 트리에서도 미완료다 ─────────────────────────────
const treeCard = entries => buildTree([{kind: 'start', role, session, panePid: 11, t: at(0)}, ...entries],
  {[session]: {alive: true, pid: 11}})[0].roles[0].cards[0];

test('트리: 완료 뒤 다시 발령된 과거 기록은 옛 완료가 아니라 보냄으로 보인다', () => {
  const again = [row('send', 1), row('done', 2, {result: 'ok'}), row('send', 3)];
  assert.deepEqual(openTaskIds(again, role), ['c'], '다른 조회는 미완료로 본다');
  const card = treeCard(again);
  assert.equal(card.state, 'sent');
  assert.equal(card.at, at(3));
  assert.equal(card.result, undefined);
});

test('트리: 정상 완료와 발령 없는 완료는 그대로 완료다', () => {
  assert.deepEqual([treeCard([row('send', 1), row('done', 2, {result: 'ok'})])].map(c => [c.state, c.result, c.at]),
    [['done', 'ok', at(2)]]);
  assert.equal(treeCard([row('done', 2, {result: 'failed'})]).result, 'failed');
});

// ── 4번: kadan wait의 기준은 마지막 카드 발령이다 ───────────────────────────
// 화면에 screen을 찍고 멈춘 역할 하나를 격리 tmux에 띄우고, 원장 줄을 직접 넣은 뒤 실제 wait 명령을 돌린다.
function waitCase(screen, rows, {spool = []} = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-wait-base-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  const socket = `wait-base-${process.pid}-${path.basename(home).slice(-6)}`;
  const env = {...process.env, KADAN_HOME: home, KADAN_SOCKET: socket, KADAN_FLOOR: 'tmux', KADAN_WINDOW: 'none', KADAN_ROLE: ''};
  delete env.TMUX; delete env.TMUX_PANE;
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], {env, cwd: os.tmpdir(), encoding: 'utf8', timeout: 20_000});
  const file = path.join(home, 'screen.sh');
  fs.writeFileSync(file, `#!/bin/sh\nprintf '${screen}'\nexec sleep 60\n`, {mode: 0o755});
  try {
    const started = run('start', role, '--hidden', '--cmd', file);
    assert.equal(started.status, 0, started.stderr);
    spawnSync('sleep', ['0.5']);
    for (const entry of rows) appendLedger({role, session, by: 'p-감독', ...entry}, home);
    for (const entry of spool) appendSpool(home, {role, harness: 'claude', sessionId: 's', ...entry});
    const result = run('wait', role, '--timeout', '4', '--quiet', '1', '--interval', '1');
    return {...result, done: readLedger(home).filter(e => e.kind === 'done')};
  } finally {
    spawnSync('tmux', ['-L', socket, 'kill-server'], {env});
  }
}
const tmux = {skip: spawnSync('tmux', ['-V']).status !== 0};
const marker = {taskId: 'c', result: 'ok'};

test('wait: 완료 표시 뒤에 온 일반 우편은 발령 때의 화면 기준선을 가리지 않는다', tmux, () => {
  const r = waitCase('일 끝\\nKADAN:DONE c ok\\n', [
    {kind: 'send', taskId: 'c', baselineMarkers: [], t: at(1)},
    {kind: 'send', baselineMarkers: [marker], t: at(3)},
  ]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /완료 마커: taskId=c 결과=ok/);
  assert.deepEqual(r.done.map(e => [e.taskId, e.result, e.via]), [['c', 'ok', 'screen']]);
});

test('wait: 완료 표시 뒤에 온 일반 우편은 Stop 훅 증거를 가리지 않는다', tmux, () => {
  const r = waitCase('화면에는 표시가 없다\\n', [
    {kind: 'send', taskId: 'c', baselineMarkers: [], t: at(1)},
    {kind: 'send', baselineMarkers: [], t: at(3)},
  ], {spool: [{...marker, at: at(2)}]});
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(r.done.map(e => [e.taskId, e.result, e.via]), [['c', 'ok', 'hook']]);
});

test('wait: 발령 기준선이 없으면 화면에 이미 있던 표시를 시작 전 마커로 알린다', tmux, () => {
  const none = waitCase('일 끝\\nKADAN:DONE c ok\\n', []);
  assert.equal(none.status, 2, none.stdout + none.stderr);
  assert.match(none.stdout, /시작 전부터 있던 마커: taskId=c 결과=ok/);
  assert.equal(none.done.length, 0, '알리기만 하고 완료로 기록하지 않는다');
  const mail = waitCase('일 끝\\nKADAN:DONE c ok\\n', [{kind: 'send', baselineMarkers: [marker], t: at(3)}]);
  assert.equal(mail.status, 2);
  assert.match(mail.stdout, /시작 전부터 있던 마커: taskId=c 결과=ok/);
});

test('wait: 이미 완료 확정한 발령 뒤의 카드 없는 일은 옛 완료로 바로 끝나지 않는다', tmux, () => {
  const r = waitCase('앞 일\\nKADAN:DONE c ok\\n새 일을 하는 중\\n', [
    {kind: 'send', taskId: 'c', baselineMarkers: [], t: at(1)},
    {kind: 'done', ...marker, t: at(2)},
    {kind: 'send', baselineMarkers: [marker], t: at(3)},
  ]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.equal(r.done.length, 1, '완료를 한 번 더 기록하지 않는다');
});

test('wait: 확정된 발령 뒤 카드 없는 일의 표시가 대기 시작 전에 나와도 지금처럼 완료로 읽는다', tmux, () => {
  const r = waitCase('KADAN:DONE c ok\\n새 일 끝\\nKADAN:DONE solo ok\\n', [
    {kind: 'send', taskId: 'c', baselineMarkers: [], t: at(1)},
    {kind: 'done', ...marker, t: at(2)},
    {kind: 'send', baselineMarkers: [marker], t: at(3)},
  ]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(r.done.map(e => e.taskId), ['c', 'solo']);
});

// ── 5번: 끝난 실행의 열린 결정도 업무의 현재 상태다 ─────────────────────────────
const work = {key: 'r/w', status: 'open', owner: '감독', at: at(0), history: [], executions: []};
const run = (id, extra = {}) => ({key: `r/${id}`, id, role: id, phase: 'implementation', round: 1, status: 'assigned', sentAt: at(1), ...extra});
const ask = {id: 'd', card: 'r/done', status: 'open', question: '범위를 넓힐까요?', at: at(5)};

for (const [name, finished] of [
  ['ok', {reportState: 'ok', completedAt: at(2)}],
  ['failed', {reportState: 'failed', completedAt: at(2)}],
  ['닫힌 카드', {status: 'cancelled'}],
]) {
  test(`후속: 끝난 실행(${name})의 열린 결정은 진행 중 실행이나 더 높은 라운드에 가려지지 않는다`, () => {
    const done = run('done', finished);
    const beside = workFollowup(work, [done, run('live', {running: true, activityAt: at(3)})], {decisions: [ask]});
    assert.equal(beside.executions.find(s => s.key === 'r/done').state, 'decision');
    assert.deepEqual([beside.state, beside.label, beside.owner], ['decision', '사용자 결정 대기', '@user']);
    const later = run('later', {round: 2, phase: 'review', reportState: 'ok', quality: 'pass', completedAt: at(4)});
    const above = workFollowup(work, [done, later], {decisions: [ask]});
    assert.deepEqual([above.state, above.label, above.owner], ['decision', '사용자 결정 대기', '@user']);
  });
}

test('후속: 진행 중 실행끼리의 병렬 표시와 답이 끝난 결정은 그대로다', () => {
  const live = [run('done', {running: true}), run('live', {running: true})];
  assert.equal(workFollowup(work, live, {decisions: [ask]}).state, 'parallel');
  const answered = {...ask, status: 'answered', answer: {at: at(1)}};
  const finished = [run('done', {reportState: 'ok', completedAt: at(2)}), run('live', {running: true, activityAt: at(3)})];
  assert.equal(workFollowup(work, finished, {decisions: [answered]}).state, 'running');
});
