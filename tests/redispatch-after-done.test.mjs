// Why: 완료 확정한 카드를 같은 역할에 다시 발령하면 두 번째 완료를 확정할 길이 없다(발견 목록 묶음 2의 2번).
// 그래서 발령 검사가 완료 확정(confirmDone)과 같은 기준으로 미리 거절하고 새 실행 ID를 안내한다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {AutomaticReview} from '../src/automatic-review.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {CardStore} from '../src/card-store.mjs';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger, readLedger, saveMailBody} from '../src/ledger.mjs';
import {guardedSend, confirmDone} from '../src/cli.mjs';
import {inferDispatchTask, startReportBefore} from '../src/work-mail.mjs';
import {assessMissingStartReports} from '../src/watch-start-report.mjs';
import {createSendSnapshot} from '../src/send-snapshot.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {watchScopeFacts} from '../src/watch-scope-facts.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const boss = 'test-super', worker = 'test-worker';
function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-redispatch-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  const pids = {[worker]: '10001', 'test-reviewer': '10002', [boss]: '10003'}, sent = [];
  const floor = {name: 'tmux', alive: n => Boolean(pids[n.slice(6)]), pid: n => pids[n.slice(6)], read: () => '',
    send: (name, message) => { sent.push({name, message}); return {}; }};
  for (const [role, pid] of Object.entries(pids)) {
    appendLedger({kind: 'start', role, session: `kadan-${role}`, floor: 'tmux', panePid: pid, cmd: 'codex --model test-model'}, home);
  }
  const cards = new CardStore(home), works = new WorkStore(home);
  const send = ({role = worker, taskId, message = '지시', mailContext = {}, transmit = fn => fn(), roleProfile = 'worker', raw = false, startReportAt, snapshot}) =>
    guardedSend({floor: {...floor, send: (n, m) => transmit(() => floor.send(n, m))}, role, session: `kadan-${role}`, message, taskId, startReportAt, snapshot,
      raw, roleProfile, recordedPid: pids[role], env: {KADAN_HOME: home, KADAN_ROLE: boss}, readEntries: () => readLedger(home),
      record: e => appendLedger(e, home), saveBody: (d, b) => saveMailBody(d, b, home), mailContext});
  const done = (taskId, result = 'ok', role = worker) => confirmDone({entries: readLedger(home), role, taskId, result,
    env: {KADAN_HOME: home, KADAN_ROLE: boss}, record: e => appendLedger(e, home)});
  const assign = (id, role = worker) => {
    const card = cards.create({repo: 'test', id, repoPath: home, body: '# 지시'});
    return cards.update(card.key, {status: 'assigned', role, board: 'test', scope: '시험', rallyId: 'w', rallyTitle: '시험',
      rallyRound: '1', rallyStep: 'implementation'}, {revision: 1, note: '배정'});
  };
  return {home, floor, sent, cards, works, send, done, assign};
}

const refused = /새 실행 ID로 발령하라/;

test('완료 확정한 카드는 같은 역할에 다시 발령하지 못한다 — 등록 카드·미등록 짧은 ID·정식 주소·raw 모두', () => {
  const f = fixture(); f.assign('c');
  for (const [taskId, result] of [['c', 'ok'], ['legacy', 'failed']]) {
    f.send({taskId}); f.done(taskId, result);
    const before = [f.sent.length, readLedger(f.home).length];
    assert.throws(() => f.send({taskId}), refused);
    assert.deepEqual([f.sent.length, readLedger(f.home).length], before, '전송도 기록도 없다');
    assert.throws(() => f.done(taskId), /이미 완료 확정됨/, '완료 확정과 같은 기준이다');
  }
  assert.throws(() => f.send({taskId: 'test/c'}), refused);
  assert.throws(() => f.send({taskId: 'c', raw: true}), refused);
});

test('미완료 재발령·다른 역할 배정·새 실행 ID·일반 우편은 그대로 간다', () => {
  const f = fixture(); f.assign('c');
  f.send({taskId: 'c'}); f.send({taskId: 'c'});
  assert.equal(f.done('c').result, 'ok');
  f.send({mailContext: {executionKey: 'test/c'}});
  assert.equal(readLedger(f.home).at(-1).taskId, undefined);
  f.cards.update('test/c', {role: 'test-reviewer'}, {revision: f.cards.get('test/c').revision, note: '다른 담당'});
  f.send({role: 'test-reviewer', taskId: 'c', roleProfile: 'reviewer'});
  assert.equal(f.done('c', 'ok', 'test-reviewer').role, 'test-reviewer');
  f.assign('c2'); f.send({taskId: 'c2'});
  assert.equal(f.done('c2').result, 'ok');
  // 다른 역할이 미등록 ID로 남긴 완료는 이 역할의 발령을 막지 않는다.
  f.send({taskId: 'free'}); f.done('free');
  f.send({role: 'test-reviewer', taskId: 'free', roleProfile: 'reviewer'});
});

test('인계로 넘겨받은 완료도 같은 기준이고, 연결이 깨진 완료는 막지 않는다', () => {
  const f = fixture(); f.assign('c'); f.send({taskId: 'c'});
  appendLedger({kind: 'done', role: worker, taskId: 'c', executionKey: 'none/c', result: 'ok'}, f.home);
  f.send({taskId: 'c'});
  f.done('c');
  appendLedger({kind: 'handover', phase: 'transferred', handoverId: 'h', from: worker, to: 'test-reviewer', taskIds: ['c']}, f.home);
  assert.throws(() => f.send({role: 'test-reviewer', taskId: 'c', roleProfile: 'reviewer'}), refused);
});

function automatic(observeDone) {
  const f = fixture(), key = 'test/auto';
  f.works.create({key, title: '자동', goal: '검수', scope: '시험', acceptance: '시험', owner: boss, board: 'test', repoPath: f.home});
  for (const id of ['implementation', 'review']) {
    const card = f.cards.create({repo: 'test', id, repoPath: f.home, body: `# ${id}`});
    f.cards.update(card.key, {status: 'ready', scope: '시험'}, {revision: 1, note: '승인'});
  }
  const auto = new AutomaticReview({home: f.home, by: boss, floor: f.floor, observeDone,
    send: ({role, message, taskId, workKey, executionKey, roleProfile, transmit}) =>
      f.send({role, message, taskId, roleProfile, transmit, mailContext: {workKey, executionKey}})});
  auto.configure(key, {revision: f.works.get(key).revision, implementation: 'test/implementation', review: 'test/review',
    worker, reviewer: 'test-reviewer', notify: boss});
  auto.step(key);
  return {...f, key, auto, execution: auto.get(key).current.key};
}

test('자동 전달이 failed로 멈춘 실행은 재발령을 거절하고 새 실행으로 끝까지 간다', () => {
  const f = automatic(() => 'failed'), {key, auto, execution} = f;
  assert.equal(auto.step(key).status, 'exception');
  assert.equal(f.cards.get(execution).status, 'assigned');
  assert.equal(readLedger(f.home).filter(e => e.kind === 'done').length, 1);
  // docs/automatic-review.md '예외 뒤 수동 재발령': 이미 완료가 적힌 실행은 새 실행으로 잇는다.
  assert.throws(() => f.send({taskId: execution}), refused);
  const next = f.works.change(key, 'execute', {title: '수동 재실행', body: '# 지시', phase: 'fix', round: 2},
    {revision: f.works.get(key).revision, by: boss, note: '새 실행'}).executions.at(-1).key;
  f.cards.update(next, {status: 'assigned', role: worker, board: 'test', scope: '시험', rallyId: 'auto', rallyTitle: '시험',
    rallyRound: '2', rallyStep: 'fix'}, {revision: 1, note: '배정'});
  f.send({taskId: next});
  assert.equal(f.done(next).result, 'ok');
});

test('자동 전달의 다른 예외: 담당이 exception으로 보고하면 카드가 닫혀 있고, 완료 기록 없이 멈추면 같은 실행으로 끝까지 간다', () => {
  const reported = automatic(() => 'ok');
  const by = new AutomaticReview({home: reported.home, by: worker, floor: reported.floor, send: () => {}});
  fs.writeFileSync(reported.cards.get(reported.execution).resultPath, '결과');
  by.report(reported.key, {execution: reported.execution, outcome: 'exception'});
  assert.equal(reported.auto.step(reported.key).status, 'exception');
  assert.equal(reported.cards.get(reported.execution).status, 'done');
  assert.throws(() => reported.send({taskId: reported.execution}), /중앙 카드 발령 불가/);
  const silent = automatic(() => { throw new Error('화면 읽기 실패'); });
  assert.equal(silent.auto.step(silent.key).status, 'exception');
  assert.equal(readLedger(silent.home).filter(e => e.kind === 'done').length, 0);
  silent.send({taskId: silent.execution});
  assert.equal(silent.done(silent.execution).result, 'ok');
});

test('완료 확정 뒤 --execution만 붙인 우편은 발령으로 추론하지 않는다', () => {
  const f = fixture(); f.assign('c');
  f.send({taskId: 'c'});
  assert.equal(inferDispatchTask(f.home, {executionKey: 'test/c', role: worker}), 'c', '완료 전에는 지금처럼 추론한다');
  f.done('c');
  assert.equal(f.cards.get('test/c').status, 'assigned', 'kadan done은 카드를 닫지 않는다');
  assert.equal(inferDispatchTask(f.home, {executionKey: 'test/c', role: worker}), null);
});

test('짧은 ID로 인계된 미완료 카드는 후임에게 --execution만으로도 발령된다', () => {
  const f = fixture(), next = 'test-reviewer'; f.assign('c'); f.send({taskId: 'c'});
  appendLedger({kind: 'handover', phase: 'transferred', handoverId: 'h', from: worker, to: next, taskIds: ['c'], t: new Date().toISOString()}, f.home);
  assert.equal(inferDispatchTask(f.home, {executionKey: 'test/c', role: worker}), null, '선임은 더는 담당이 아니다');
  const taskId = inferDispatchTask(f.home, {executionKey: 'test/c', role: next});
  assert.equal(taskId, 'c');
  assert.equal(f.cards.checkSend(taskId, next).key, 'test/c');
});

test('동명 카드가 있으면 --execution의 정식 주소로 추론해 발령 검사를 통과한다', () => {
  const f = fixture(); f.assign('c');
  f.cards.create({repo: 'other', id: 'c', repoPath: f.home, body: '# 같은 ID'});
  const taskId = inferDispatchTask(f.home, {executionKey: 'test/c', role: worker});
  assert.equal(taskId, 'test/c');
  assert.equal(f.cards.checkSend(taskId, worker).key, 'test/c');
  f.send({taskId, mailContext: {executionKey: 'test/c'}});
  assert.equal(readLedger(f.home).at(-1).taskId, 'test/c');
});

// KDN-TODO-319: 이미 착수한 실행에 보낸 보충 우편이 발령 시각을 뒤로 밀면 감시기가 앞선 착수 보고를 무시해 '시작보고누락'을 냈다.
// kadan send --execution과 같은 순서(추론 → 전송)로 보내고, 유예가 지난 뒤의 시작 보고 경보를 센다.
function supplement(f, role = worker) {
  const taskId = inferDispatchTask(f.home, {executionKey: 'test/c', role}) ?? undefined;
  const startReportAt = startReportBefore(f.home, {executionKey: 'test/c', role, taskId});
  f.send({role, taskId, startReportAt, message: '보충', mailContext: {executionKey: 'test/c'}});
  return startReportAt;
}
const GRACE = 5 * 60_000;
function startAlerts(f, entries = readLedger(f.home), role = worker) {
  const seen = new Map([[`kadan-${role}`, {alive: true, pid: '1', expectedPid: '1', digest: 'x', screen: '멈춘 화면'}]]);
  return assessMissingStartReports(f.cards.list(), entries, seen, Date.now() + GRACE + 60_000, GRACE).length;
}
const report = (f, activity = 'running', role = worker) => f.cards.update('test/c', {activity},
  {revision: f.cards.get('test/c').revision, note: '진행', noteKind: 'progress', by: role});
// 사건 시각은 밀리초다. 앞뒤가 같은 시각이 되지 않게 띄운다.
const tick = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);

for (const activity of ['running', 'waiting']) {
  test(`319: 착수(${activity})한 실행의 보충 우편은 발령 기록을 남기되 시작보고누락을 내지 않는다`, () => {
    const f = fixture(); f.assign('c'); f.send({taskId: 'c'}); tick();
    report(f, activity); tick();
    const {activityAt} = f.cards.get('test/c');
    assert.equal(startAlerts(f), 0, '보충 전');
    for (const nth of ['첫 보충', '두 번째 보충']) {
      const kept = supplement(f), last = readLedger(f.home).at(-1); tick();
      assert.equal(startAlerts(f), 0, `${nth} 뒤 시작보고누락`);
      assert.deepEqual([kept, last.startReportAt, last.taskId, last.executionKey], [activityAt, activityAt, 'c', 'test/c'], nth);
    }
    assert.equal(f.done('c').result, 'ok');
  });
}

test('319: 착수 전 --execution, 명시 --task 재발령 뒤에는 지금처럼 새 기준으로 시작 보고를 본다', () => {
  const f = fixture(); f.assign('c');
  assert.equal(supplement(f), null, '첫 발령'); tick();
  assert.equal(supplement(f), null, '착수 보고가 없다');
  assert.equal(startAlerts(f), 1);
  tick(); report(f); tick();
  assert.equal(startAlerts(f), 0);
  f.send({taskId: 'c'}); tick();
  assert.equal(readLedger(f.home).at(-1).startReportAt, undefined);
  assert.equal(startAlerts(f), 1, '명시 재발령은 새 기준이다');
  assert.equal(supplement(f), null, '재발령 뒤 아직 착수하지 않았다');
  assert.equal(startAlerts(f), 1);
});

test('319: 착수 뒤 새 세대로 다시 뜬 역할, 다시 배정·새 라운드가 된 카드에는 --execution도 새 기준이다', () => {
  const restarted = fixture(); restarted.assign('c'); restarted.send({taskId: 'c'}); tick();
  report(restarted); tick();
  appendLedger({kind: 'stop', role: worker, session: `kadan-${worker}`}, restarted.home); tick();
  appendLedger({kind: 'start', role: worker, session: `kadan-${worker}`, floor: 'tmux', panePid: '10001', cmd: 'codex --model test-model'}, restarted.home); tick();
  assert.equal(supplement(restarted), null, '새 세대');
  assert.equal(startAlerts(restarted), 1);
  for (const [name, patches] of [['새 라운드', [{rallyRound: '2'}]], ['다시 배정', [{status: 'hold'}, {status: 'assigned'}]]]) {
    const f = fixture(); f.assign('c'); f.send({taskId: 'c'}); tick();
    report(f); tick();
    for (const patch of patches) f.cards.update('test/c', patch, {revision: f.cards.get('test/c').revision, note: name});
    tick();
    assert.equal(supplement(f), null, name);
    assert.equal(startAlerts(f), 1, name);
  }
});

// 보충 글을 준비한 뒤(착수 시각 계산 끝) 저장하기 전에 다시 맡기는 일이 끼는 순서. between은 화면에 붙이는 동안 돈다.
const INTERRUPTS = {
  '명시 재발령': f => f.send({taskId: 'c'}),
  '새 라운드': f => f.cards.update('test/c', {rallyRound: '2'}, {revision: f.cards.get('test/c').revision, note: '새 라운드'}),
  '다시 배정': f => { for (const status of ['hold', 'assigned']) f.cards.update('test/c', {status}, {revision: f.cards.get('test/c').revision, note: '다시 배정'}); },
};
for (const [name, interrupt] of [...Object.entries(INTERRUPTS), ['끼어든 일 없음', () => {}]]) {
  test(`319: 보충 글을 준비하는 사이 끼어든 일(${name})을 저장할 때 다시 확인한다 — 두 읽기 길`, () => {
    for (const withSnapshot of [true, false]) {
      const f = fixture(); f.assign('c'); f.send({taskId: 'c'}); tick();
      report(f); tick();
      const snapshot = withSnapshot ? createSendSnapshot(f.home) : undefined;
      const startReportAt = startReportBefore(f.home, {executionKey: 'test/c', role: worker, taskId: 'c', entries: snapshot?.entries, snapshot});
      assert.ok(startReportAt);
      f.send({taskId: 'c', startReportAt, snapshot, message: '보충', mailContext: {executionKey: 'test/c'},
        transmit: fn => { interrupt(f); tick(); return fn(); }});
      tick();
      const kept = name === '끼어든 일 없음', last = readLedger(f.home).at(-1), cards = f.cards.list();
      assert.equal(last.startReportAt, kept ? startReportAt : undefined, `${name} snapshot=${withSnapshot}`);
      const reader = createWatchMailReader(f.home, null, {readCards: () => cards, readWorks: () => [], readRoles: () => []});
      const facts = reader.project(reader.readEntries(), cards);
      assert.ok(watchScopeFacts(facts, cards), '저장된 사실로 읽는 길');
      assert.deepEqual([startAlerts(f, facts), startAlerts(f)], kept ? [0, 0] : [1, 1], name);
    }
  });
}

test('CLI: 완료 확정 뒤 send·dispatch --task는 거절되고, send --execution은 연결 우편으로 전달된다', {skip: spawnSync('tmux', ['-V']).status !== 0}, () => {
  const f = fixture(), role = 'cli-worker', socket = `redispatch-${process.pid}-${path.basename(f.home).slice(-6)}`;
  const env = {...process.env, KADAN_HOME: f.home, KADAN_SOCKET: socket, KADAN_FLOOR: 'tmux', KADAN_WINDOW: 'none', KADAN_ROLE: ''};
  delete env.TMUX; delete env.TMUX_PANE;
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], {env, cwd: os.tmpdir(), encoding: 'utf8', timeout: 20_000});
  const harness = path.join(f.home, 'codex'), receiver = path.join(f.home, 'codex.mjs');
  fs.writeFileSync(receiver, "const prompt = () => process.stdout.write('\\x1b[2J\\x1b[H› ');\nprompt();\nprocess.stdin.on('data', prompt);\n");
  fs.writeFileSync(harness, `#!/bin/sh\nexec '${process.execPath}' '${receiver}' "$@"\n`, {mode: 0o755});
  f.assign('c', role);
  try {
    const started = run('start', role, '--hidden', '--profile', 'worker', '--cmd', `'${harness}' --model test-model`);
    assert.equal(started.status, 0, started.stderr);
    spawnSync('sleep', ['1']);
    const first = run('send', role, '--task', 'c', '지시');
    assert.equal(first.status, 0, first.stderr);
    assert.equal(run('done', role, 'c', 'ok').status, 0);
    const sends = () => readLedger(f.home).filter(e => e.kind === 'send' && e.role === role && e.transport !== 'mailbox');
    const count = sends().length;
    for (const command of ['send', 'dispatch']) {
      const again = run(command, role, '--task', 'c', '다시');
      assert.equal(again.status, 1, again.stdout);
      assert.match(again.stderr, refused);
    }
    assert.equal(sends().length, count);
    const mail = run('send', role, '--execution', 'test/c', '수고했다');
    assert.equal(mail.status, 0, mail.stderr);
    assert.deepEqual([sends().at(-1).executionKey, sends().at(-1).taskId], ['test/c', undefined]);
  } finally {
    spawnSync('tmux', ['-L', socket, 'kill-server'], {env});
  }
});
