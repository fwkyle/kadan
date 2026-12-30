// 우편 한 통의 기록: 단계별 소요 시간(KDN-TODO-396)·보관 원인(430)·실패 기록자(312)·전송 직전 연결 재검사(1152)·완료 안내 계산(105).
// 가짜 바닥과 임시 홈만 쓴다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {CardStore} from '../src/card-store.mjs';
import {Mailbox} from '../src/mailbox.mjs';
import {resolveWorkMail} from '../src/work-mail.mjs';
import {appendLedger, readLedger, readMailLedger, readTaskLedger, ledgerBy} from '../src/ledger.mjs';
import {filterLedgerRows, isIncident} from '../src/ledger-table.mjs';
import {taskIdentity} from '../src/task-identity.mjs';
import {openTaskIds} from '../src/handover-state.mjs';
import {pendingCardsFor} from '../src/cli-start-support.mjs';
import {guardedSend} from '../src/cli-guarded-send.mjs';
import {cmdMail} from '../src/commands/send.mjs';
import {floor} from '../src/floor.mjs';

const STAGES = ['prepare', 'instructions', 'alive', 'push', 'total'];
const start = (role, extra = {}) => ({kind: 'start', role, session: `kadan-${role}`, floor: 'fake', panePid: '11', roleProfile: 'worker', ...extra});
const sendsOf = home => readMailLedger(home).filter(e => e.kind === 'send');

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-send-record-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  appendLedger(start('receiver'), home);
  return home;
}
function linked() {
  const home = fixture(), works = new WorkStore(home);
  const work = works.create({key: 'repo/w', title: '업무', goal: '결과', scope: '전체', acceptance: '확인', owner: 'sender', repoPath: home});
  const exec = new CardStore(home).create({repo: 'repo', id: 'exec-1', repoPath: home, body: '# 지시'});
  const change = (key, action, fields) => works.change(key, action, fields, {revision: works.get(key).revision, by: 'sender', note: '연결'});
  change(work.key, 'link', {execution: exec.key, phase: 'implementation', round: 1});
  const unlink = () => change(work.key, 'unlink', {execution: exec.key});
  const move = () => {
    unlink();
    works.create({key: 'repo/w2', title: '다른 업무', goal: '결과', scope: '전체', acceptance: '확인', owner: 'sender', repoPath: home});
    change('repo/w2', 'link', {execution: exec.key, phase: 'implementation', round: 1});
  };
  const context = resolveWorkMail(home, {workKey: work.key, executionKey: exec.key, role: 'receiver', by: 'sender'});
  return {home, work, exec, unlink, move, context};
}
// 가짜 화면으로 한 통 보낸다. onPid는 지침 조립 뒤 PID 확인 순간에, onSend는 밀어넣을 때 부른다.
function push(home, {onAlive = () => {}, onPid = () => {}, onSend = () => ({}), ...options} = {}) {
  let sent = 0, error = null, entry = null;
  const fake = {name: 'fake', alive: () => { onAlive(); return true; }, pid: () => { onPid(); return '11'; },
    send: () => { const receipt = onSend(); sent++; return receipt; }};
  const before = sendsOf(home).length;
  try {
    entry = guardedSend({floor: fake, session: 'kadan-receiver', role: 'receiver', message: '본문', recordedPid: '11',
      home, env: {KADAN_HOME: home, KADAN_ROLE: 'sender'}, ...options});
  } catch (caught) { error = caught; }
  return {sent, stored: sendsOf(home).length - before, error, entry};
}

test('396: send 줄에 단계별 소요 ms가 고정 다섯 칸으로 남는다(가짜 시계)', () => {
  const home = fixture();
  let clock = 1_000;
  const wait = ms => () => { clock += ms; };
  const {sent, entry} = push(home, {now: () => clock, startedAt: 700, onAlive: wait(40), onPid: wait(5),
    onSend: () => { clock += 4_000; return {}; }});
  assert.equal(sent, 1);
  assert.deepEqual(entry.sendMs, {prepare: 300, instructions: 0, alive: 45, push: 4_000, total: 4_345});
  assert.deepEqual(sendsOf(home).at(-1).sendMs, entry.sendMs);
});

test('396: 원장이 길어도 한 줄에 붙는 크기는 같고, 시작 시각을 안 준 전송(감시 알림 등)에는 칸이 없다', () => {
  const home = fixture();
  const size = () => {
    const {entry} = push(home, {now: () => 5, startedAt: 5});
    assert.deepEqual(Object.keys(entry.sendMs), STAGES);
    assert.ok(Object.values(entry.sendMs).every(Number.isInteger));
    return JSON.stringify(entry.sendMs).length;
  };
  const small = size();
  for (let i = 0; i < 200; i++) appendLedger({kind: 'send', role: 'receiver', by: 'sender', mailId: `old-${i}`, digest: `d${i}`, bytes: 1}, home);
  assert.equal(size(), small);
  assert.equal(Object.hasOwn(push(home).entry, 'sendMs'), false);
});

test('396: 칸이 없는 옛 줄과 있는 새 줄이 섞여도 우편함·작업·통합 조회가 모두 읽는다', () => {
  const {home, work, exec} = linked();
  appendLedger({kind: 'send', role: 'receiver', by: 'sender', mailId: 'old-mail', digest: 'od', bytes: 1}, home);
  appendLedger({kind: 'send', role: 'receiver', by: 'sender', taskId: exec.key, executionKey: exec.key, workKey: work.key, digest: 'dd', bytes: 1,
    sendMs: {prepare: 1, instructions: 1, alive: 1, push: 1, total: 4}}, home);
  const {error} = push(home, {startedAt: 0});
  assert.equal(error, null);
  assert.equal(readLedger(home).filter(e => e.kind === 'send').length, 3);
  assert.equal(readTaskLedger(home).filter(e => e.kind === 'dispatch').length, 1);
  assert.equal(readTaskLedger(home).find(e => e.kind === 'dispatch').sendMs, undefined);
  assert.equal(new Mailbox(home, 'receiver').list({all: true}).length, 3);
});

// cmdMail을 이 프로세스에서 부른다(보관은 정상 반환이라 process.exit에 닿지 않는다).
function mailInProcess(home, patch) {
  const kept = {KADAN_HOME: process.env.KADAN_HOME, KADAN_ROLE: process.env.KADAN_ROLE};
  const original = {alive: floor.alive, pid: floor.pid, send: floor.send, list: floor.list}, {log, error} = console;
  Object.assign(process.env, {KADAN_HOME: home, KADAN_ROLE: 'sender'});
  Object.assign(floor, {alive: () => true, pid: () => '11'}, patch);
  console.log = console.error = () => {};
  try { cmdMail(['receiver', '완료 통지: 결과 경로'], {}); }
  finally {
    Object.assign(floor, original); console.log = log; console.error = error;
    for (const [name, value] of Object.entries(kept)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  return sendsOf(home).at(-1);
}
const refuseInput = () => { throw Object.assign(new Error('사람이 입력 중'), {code: 'KADAN_HUMAN_ACTIVE', delivery: 'not-sent'}); };

test('430: 보관된 우편 줄에서 입력 거절과 세션 없음이 갈린다', () => {
  const refused = mailInProcess(fixture(), {send: refuseInput});
  const missing = mailInProcess(fixture(), {alive: () => false});
  assert.deepEqual([refused.transport, missing.transport], ['mailbox', 'mailbox']);
  assert.deepEqual([refused.heldReason, missing.heldReason], ['KADAN_HUMAN_ACTIVE', 'KADAN_SESSION_MISSING']);
  // 오류 문장은 넣지 않는다. 걸린 시간은 합계만 남긴다.
  assert.ok(!JSON.stringify(refused).includes('사람이 입력 중'));
  assert.deepEqual(Object.keys(refused.sendMs), ['total']);
});

test('430: 시작 PID가 없어 보관된 우편도 이유가 남고, 바로 저장하는 우편에는 칸이 없다', () => {
  const home = fixture();
  appendLedger(start('receiver', {panePid: undefined}), home);
  assert.equal(mailInProcess(home, {}).heldReason, 'KADAN_PID_MISSING');
  const direct = new Mailbox(home, '비서').send({by: 'sender', message: '보고'});
  const row = sendsOf(home).find(e => e.mailId === direct.mailId);
  assert.deepEqual([Object.hasOwn(row, 'heldReason'), Object.hasOwn(row, 'sendMs')], [false, false]);
});

// 첫 확인 뒤에 인계가 확정되는 자리 셋: PID 확인 중(바로 넣기 직전), 생존 확인 중(보관 앞), 보관 준비의 세션 목록 확인 중.
test('538: 보내는 사이 인계가 확정되면 옛 이름으로 넣지도 보관하지도 않는다', () => {
  for (const at of ['pid', 'alive', 'list']) {
    const home = fixture();
    let pushes = 0;
    const transfer = result => () => {
      appendLedger({kind: 'handover', phase: 'transferred', from: 'receiver', to: 'heir', taskIds: [], handoverId: 'h1'}, home);
      return result;
    };
    const patch = {send: () => { pushes++; return {keyDelivery: 'sent'}; }, ...{
      pid: {pid: transfer('11')},
      alive: {alive: transfer(false)},
      list: {alive: () => false, list: transfer([])},
    }[at]};
    assert.throws(() => mailInProcess(home, patch), /지금 담당은 heir/, at);
    assert.deepEqual([pushes, sendsOf(home).length], [0, 0], at);
  }
});

test('312: send-failed에 보낸 사람이 남아 기록 화면과 역할 거르기에 보인다', () => {
  const home = fixture();
  const {error} = push(home, {onSend: refuseInput});
  assert.equal(error.code, 'KADAN_HUMAN_ACTIVE');
  const row = readLedger(home).find(e => e.kind === 'send-failed');
  assert.equal(ledgerBy(row), 'sender');
  assert.equal(filterLedgerRows([row], {role: 'sender'}).length, 1);
  assert.equal(isIncident(row), true);
});

for (const how of ['unlink', 'move']) {
  test(`1152: 일반 새 우편 — PID 확인 중 연결이 바뀌면(${how}) 전송 0·저장 0`, () => {
    const f = linked();
    const {sent, stored, error} = push(f.home, {mailContext: f.context, onPid: () => f[how]()});
    assert.deepEqual([sent, stored, error?.message, error?.delivery], [0, 0, '업무와 실행 연결 불일치', 'not-sent']);
  });
}
test('1152: 일반 새 우편 — 전송 직전 연결을 읽지 못하면 전송 0·저장 0', t => {
  const f = linked();
  const {sent, stored, error} = push(f.home, {mailContext: f.context,
    onPid: () => t.mock.method(WorkStore.prototype, 'get', () => { throw new Error('읽기 실패'); })});
  assert.deepEqual([sent, stored, error?.message], [0, 0, '업무와 실행 연결 확인 불가: 읽기 실패']);
});
test('1152: 연결이 그대로인 새 우편과 연결이 바뀐 뒤의 답장은 지금처럼 1건 나간다', () => {
  const f = linked();
  assert.deepEqual((({sent, stored, error}) => [sent, stored, error])(push(f.home, {mailContext: f.context})), [1, 1, null]);
  const question = new Mailbox(f.home, 'sender').send({by: 'receiver', message: '질문', workKey: f.work.key, executionKey: f.exec.key, expectReply: true});
  const reply = resolveWorkMail(f.home, {replyTo: question.mailId, role: 'receiver', by: 'sender', replyFinal: true});
  const {sent, stored, error} = push(f.home, {mailContext: reply, onPid: () => { if (new WorkStore(f.home).get(f.work.key).executions.length) f.unlink(); }});
  assert.deepEqual([sent, stored, error], [1, 1, null]);
});

test('105: 열린 카드 계산이 전체 투영과 같은 답을 내고, 무관한 줄은 건드리지 않는다', () => {
  const cards = [{key: 'a/one', id: 'one'}, {key: 'a/dup', id: 'dup'}, {key: 'b/dup', id: 'dup'}, {key: 'a/two', id: 'two'}];
  const send = (role, taskId, executionKey) => ({kind: 'send', role, taskId, ...(executionKey ? {executionKey} : {})});
  const done = (role, taskId, executionKey) => ({kind: 'done', role, taskId, result: 'ok', ...(executionKey ? {executionKey} : {})});
  const move = (from, to, taskIds, id) => ({kind: 'handover', phase: 'transferred', from, to, taskIds, handoverId: id});
  const pool = [send('w', 'one'), send('w', 'a/one', 'a/one'), send('w', 'dup'), send('w', 'a/dup', 'a/dup'), send('w', 'b/dup'), send('v', 'two'),
    send('w', 'free'), done('w', 'one'), done('w', 'a/one', 'a/one'), done('w', 'dup'), done('w', 'a/dup'), done('v', 'two', 'a/two'), done('w', 'free'),
    move('w', 'v', ['a/one'], 'h1'), move('v', 'w', ['two'], 'h2'), move('w', 'v', ['one', 'dup'], 'h3'), {kind: 'watch-cycle'}, {kind: 'send', role: 'w'}];
  let seed = 7;
  const next = n => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  let open = 0;
  for (let round = 0; round < 400; round++) {
    const entries = Array.from({length: 1 + next(14)}, () => ({...pool[next(pool.length)]}));
    for (const role of ['w', 'v']) {
      const expected = openTaskIds(taskIdentity(cards).project(entries), role);
      assert.deepEqual(pendingCardsFor(entries, role, cards), expected, JSON.stringify(entries));
      open += expected.length;
    }
  }
  assert.ok(open > 100, '빈 답만 견준 것이 아니다');
  // 무관한 줄은 읽히지 않는다: 카드 주소를 읽으면 던지는 우편 줄을 섞는다.
  const noise = Array.from({length: 50}, () => Object.defineProperty({kind: 'watch-cycle'}, 'taskId', {enumerable: true, get() { throw new Error('전체 투영'); }}));
  assert.deepEqual(pendingCardsFor([...noise, send('w', 'one')], 'w', cards), ['one']);
  // 전송 길(send.mjs)은 이 계산을 쓰고, 원장 전체를 카드 주소로 다시 바꾸지 않는다.
  const source = fs.readFileSync(new URL('../src/commands/send.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\.project\(/);
  assert.match(source, /pendingCardsFor\(entries, ?sender, ?snapshot\.cards\)/);
});
