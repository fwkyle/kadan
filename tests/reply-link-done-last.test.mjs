import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createDatabase, writeStorageMarker, openDatabase} from '../src/storage.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {CardStore} from '../src/card-store.mjs';
import {Mailbox} from '../src/mailbox.mjs';
import {resolveWorkMail} from '../src/work-mail.mjs';
import {appendLedger, readLedger, readMailLedger, saveMailBody} from '../src/ledger.mjs';
import {guardedSend} from '../src/cli-guarded-send.mjs';
import {composeRoleInstructions} from '../src/role-instructions.mjs';
import {runWaitLoop, screenDoneResult} from '../src/cli-wait-done.mjs';

// --- V9: 질문을 보낸 뒤 그 실행을 업무에 연결해도 최종 답장이 거절되지 않는다 ---
function mailFixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-reply-link-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  const works = new WorkStore(home), cards = new CardStore(home);
  const work = works.create({key: 'repo/w', title: '업무', goal: '결과', scope: '전체', acceptance: '확인', owner: '감독', repoPath: home});
  const exec = cards.create({repo: 'repo', id: 'exec-1', repoPath: home, body: '# 지시'});
  const link = () => works.change(work.key, 'link', {execution: exec.key, phase: 'implementation', round: 1},
    {revision: works.get(work.key).revision, by: '감독', note: '연결'});
  return {home, work, exec, link};
}

test('V9: 질문 뒤 실행을 업무에 연결해도 최종 답장은 원본 연결(실행만)을 이어받는다', () => {
  const {home, work, exec, link} = mailFixture();
  const q = new Mailbox(home, '감독').send({by: '작업자', message: '질문', executionKey: exec.key, expectReply: true});
  assert.equal(q.workKey, undefined);
  link();
  const context = resolveWorkMail(home, {replyTo: q.mailId, role: '작업자', by: '감독', replyFinal: true});
  assert.equal(context.executionKey, exec.key);
  assert.equal(context.workKey, undefined);
  const reply = new Mailbox(home, '작업자').send({by: '감독', message: '답', replyTo: q.mailId, replyFinal: true});
  const stored = new Mailbox(home, '감독').read(reply.mailId);
  assert.equal(stored.replyTo, q.mailId);
  assert.equal(stored.executionKey, exec.key);
  // 새 우편은 연결된 업무를 그대로 추론한다.
  assert.equal(resolveWorkMail(home, {executionKey: exec.key}).workKey, work.key);
});

test('V9: 다른 실행을 붙인 답장은 여전히 거절하고, 원본에 없던 업무를 --work로 붙이면 쓰는 법을 알려 준다', () => {
  const {home, work, exec, link} = mailFixture();
  const q = new Mailbox(home, '감독').send({by: '작업자', message: '질문', executionKey: exec.key, expectReply: true});
  link();
  assert.throws(() => resolveWorkMail(home, {replyTo: q.mailId, executionKey: 'repo/other', role: '작업자', by: '감독', replyFinal: true}), /다릅니다/);
  assert.throws(() => resolveWorkMail(home, {replyTo: q.mailId, workKey: work.key, role: '작업자', by: '감독', replyFinal: true}),
    /원본 질문에는 업무가 없|--work를 빼/);
});

// 질문(업무+실행)을 보낸 뒤 실행의 연결이 바뀌어도 답장은 질문 시점의 연결을 잇는다. 막으면 답 대기가 영영 남는다.
function linkedQuestion() {
  const f = mailFixture(), works = new WorkStore(f.home);
  f.link();
  const change = (key, action, fields) => works.change(key, action, fields, {revision: works.get(key).revision, by: '감독', note: '연결 변경'});
  const unlink = () => change(f.work.key, 'unlink', {execution: f.exec.key});
  const move = () => {
    unlink();
    const other = works.create({key: 'repo/w2', title: '다른 업무', goal: '결과', scope: '전체', acceptance: '확인', owner: '감독', repoPath: f.home});
    change(other.key, 'link', {execution: f.exec.key, phase: 'implementation', round: 1});
    return other;
  };
  const q = new Mailbox(f.home, '감독').send({by: '작업자', message: '질문', workKey: f.work.key, executionKey: f.exec.key, expectReply: true});
  return {...f, q, unlink, move};
}

for (const how of ['unlink', 'move']) {
  test(`연결 바뀐 질문(${how}): 답장은 원본의 업무·실행을 이어받고 답 대기를 닫는다`, () => {
    const f = linkedQuestion();
    f[how]();
    const expected = {workKey: f.work.key, executionKey: f.exec.key};
    const reply = {replyTo: f.q.mailId, role: '작업자', by: '감독'};
    assert.deepEqual(resolveWorkMail(f.home, reply), {...expected, replyTo: f.q.mailId, currentRecipient: '작업자'});
    assert.equal(resolveWorkMail(f.home, {...reply, ...expected, replyFinal: true}).workKey, f.work.key);
    const sent = new Mailbox(f.home, '작업자').send({by: '감독', message: '답', replyTo: f.q.mailId, replyFinal: true});
    const stored = new Mailbox(f.home, '작업자').read(sent.mailId);
    assert.deepEqual([stored.workKey, stored.executionKey], [f.work.key, f.exec.key]);
    assert.equal(new Mailbox(f.home, '감독').read(f.q.mailId).replyStatus, 'answered');
  });
}

for (const how of ['unlink', 'move']) {
  test(`연결 바뀐 질문(${how}): 받은 쪽이 질문을 읽을 수 있다`, () => {
    const f = linkedQuestion();
    f[how]();
    const letter = new Mailbox(f.home, '감독').read(f.q.mailId);
    assert.deepEqual([letter.workKey, letter.executionKey], [f.work.key, f.exec.key]);
  });
  test(`연결 바뀐 질문(${how}): 답장의 지침 조립은 통과하고 발령의 연결 불일치는 거절한다`, () => {
    const f = linkedQuestion();
    f[how]();
    const compose = extra => composeRoleInstructions({home: f.home, role: '작업자', message: '답', profile: 'worker',
      entries: readLedger(f.home), ...extra});
    const mailContext = {workKey: f.work.key, executionKey: f.exec.key};
    assert.throws(() => compose({mailContext, taskId: f.exec.id}), /업무와 실행 연결 불일치/);
    assert.throws(() => compose({mailContext: {...mailContext, replyTo: f.q.mailId}, taskId: f.exec.id}), /업무와 실행 연결 불일치/);
    const reply = resolveWorkMail(f.home, {replyTo: f.q.mailId, role: '작업자', by: '감독', replyFinal: true});
    assert.match(compose({mailContext: reply}).message, new RegExp(`연결 실행: ${f.exec.key}`));
  });
}

// 주소를 확인한 뒤 화면에 넣기 전에 연결이 바뀌는 순서를 고정 입력으로 만든다(가짜 화면). 던지면 오류 글, 아니면 null을 준다.
// onPid: 지침 조립이 끝나고 받는 세대의 PID를 확인하는 순간에 부른다.
function sendToScreen(f, {role, by, mailContext, raw = false, onPid = () => {}}) {
  const session = `kadan-${role}`, before = readMailLedger(f.home).filter(e => e.kind === 'send').length;
  appendLedger({kind: 'start', role, session, floor: 'fake', panePid: '4321', roleProfile: 'worker'}, f.home);
  let sends = 0, failure = null, screen = null;
  const floor = {name: 'fake', alive: () => true, pid: () => { onPid(); return '4321'; }, send: (_session, message) => { sends++; screen = message; return {}; }};
  try {
    guardedSend({role, session, mailContext, raw, message: '본문', floor, recordedPid: '4321', env: {KADAN_HOME: f.home, KADAN_ROLE: by},
      readEntries: () => readLedger(f.home), record: e => appendLedger(e, f.home), saveBody: (d, b) => saveMailBody(d, b, f.home)});
  } catch (error) { failure = error.message; }
  const rows = readMailLedger(f.home).filter(e => e.kind === 'send');
  return {sends, stored: rows.length - before, failure, screen, last: rows.at(-1)};
}

test('KDN-TODO-766 --raw 새 우편: 연결이 그대로면 원문 그대로 전송·저장된다', () => {
  const f = linkedQuestion();
  const mailContext = resolveWorkMail(f.home, {workKey: f.work.key, executionKey: f.exec.key, role: '작업자', by: '감독'});
  const {sends, stored, failure, screen, last} = sendToScreen(f, {role: '작업자', by: '감독', mailContext, raw: true});
  assert.deepEqual({sends, stored, failure, screen}, {sends: 1, stored: 1, failure: null, screen: '본문'});
  assert.deepEqual([last.workKey, last.executionKey, last.roleInstructions.reason], [f.work.key, f.exec.key, 'explicit-raw']);
});

for (const how of ['unlink', 'move']) {
  test(`새 우편(${how}): 주소 확인 뒤 전송 전에 연결이 바뀌면 보내지도 저장하지도 않는다`, () => {
    const f = linkedQuestion();
    const mailContext = resolveWorkMail(f.home, {workKey: f.work.key, executionKey: f.exec.key, role: '작업자', by: '감독'});
    f[how]();
    const {sends, stored, failure} = sendToScreen(f, {role: '작업자', by: '감독', mailContext});
    assert.deepEqual({sends, stored, failure}, {sends: 0, stored: 0, failure: '역할 지침: 업무와 실행 연결 불일치'});
  });
  test(`KDN-TODO-766 --raw 새 우편(${how}): 주소 확인 뒤 연결이 바뀌면 보내지도 저장하지도 않는다`, () => {
    const f = linkedQuestion();
    const mailContext = resolveWorkMail(f.home, {workKey: f.work.key, executionKey: f.exec.key, role: '작업자', by: '감독'});
    f[how]();
    const {sends, stored, failure} = sendToScreen(f, {role: '작업자', by: '감독', mailContext, raw: true});
    assert.deepEqual({sends, stored, failure}, {sends: 0, stored: 0, failure: '업무와 실행 연결 불일치'});
  });
  test(`KDN-TODO-766 --raw 답장(${how}): 질문 시점의 연결로 원문 그대로 전송된다`, () => {
    const f = linkedQuestion();
    f[how]();
    const mailContext = resolveWorkMail(f.home, {replyTo: f.q.mailId, role: '작업자', by: '감독', replyFinal: true});
    const {sends, stored, failure, screen} = sendToScreen(f, {role: '작업자', by: '감독', mailContext, raw: true});
    assert.deepEqual({sends, stored, failure, screen}, {sends: 1, stored: 1, failure: null, screen: '본문'});
  });
  test(`연결 바뀐 질문(${how}): 화면 답장은 전송되고 원본 연결로 저장된다`, () => {
    const f = linkedQuestion();
    f[how]();
    const mailContext = resolveWorkMail(f.home, {replyTo: f.q.mailId, role: '작업자', by: '감독', replyFinal: true});
    const {sends, stored, failure, last} = sendToScreen(f, {role: '작업자', by: '감독', mailContext});
    assert.deepEqual({sends, stored, failure}, {sends: 1, stored: 1, failure: null});
    assert.deepEqual([last.replyTo, last.workKey, last.executionKey, last.taskId], [f.q.mailId, f.work.key, f.exec.key, undefined]);
  });
}

for (const [how, expected] of [['unlink', /^업무와 실행 연결 불일치$/], ['move', /^업무와 실행 연결 불일치$/],
  ['카드 읽기 실패', /연결 확인 불가: 시험용 읽기 실패/], ['업무 읽기 실패', /연결 확인 불가: 시험용 읽기 실패/]]) {
  test(`KDN-TODO-766 --raw 새 우편(PID 확인 중 ${how}): 보내지도 저장하지도 않는다`, t => {
    const f = linkedQuestion();
    const mailContext = resolveWorkMail(f.home, {workKey: f.work.key, executionKey: f.exec.key, role: '작업자', by: '감독'});
    const Store = {'카드 읽기 실패': CardStore, '업무 읽기 실패': WorkStore}[how];
    const onPid = Store ? () => t.mock.method(Store.prototype, 'get', () => { throw new Error('시험용 읽기 실패'); }) : f[how];
    const {sends, stored, failure} = sendToScreen(f, {role: '작업자', by: '감독', mailContext, raw: true, onPid});
    assert.deepEqual({sends, stored}, {sends: 0, stored: 0});
    assert.match(failure, expected);
  });
}

test('연결 바뀐 실행: 새 우편·원본과 다른 답장·없는 대상·발령은 그대로 거절한다', () => {
  const f = linkedQuestion(), linked = {workKey: f.work.key, executionKey: f.exec.key};
  const reply = {replyTo: f.q.mailId, role: '작업자', by: '감독'};
  f.unlink();
  assert.throws(() => resolveWorkMail(f.home, linked), /연결된 실행이 아닙니다/);
  const g = linkedQuestion(), other = g.move();
  assert.throws(() => resolveWorkMail(g.home, {workKey: g.work.key, executionKey: g.exec.key}), /연결된 실행이 아닙니다/);
  assert.equal(resolveWorkMail(g.home, {executionKey: g.exec.key}).workKey, other.key, '새 우편은 옮겨 간 업무를 추론한다');
  assert.throws(() => resolveWorkMail(g.home, {replyTo: g.q.mailId, role: '작업자', by: '감독', workKey: other.key}), /업무가 다릅니다/);
  assert.throws(() => resolveWorkMail(f.home, {...reply, executionKey: 'repo/other'}), /실행이 다릅니다/);
  assert.throws(() => resolveWorkMail(f.home, {executionKey: 'repo/none'}), /연결할 실행 없음/);
  assert.throws(() => resolveWorkMail(f.home, {workKey: 'repo/none'}), /연결할 업무 없음/);
  // 답장을 겸한 발령(--task)은 우편 연결이 아니라 실행이라 현재 연결을 계속 확인한다.
  assert.throws(() => resolveWorkMail(g.home, {replyTo: g.q.mailId, role: '작업자', by: '감독', taskId: g.exec.key}), /연결된 실행이 아닙니다/);
});

// --- V3: 같은 카드에 ok·failed 마커가 둘 있으면 wait와 from-screen이 같은 결과를 확정한다 ---
const session = 'kadan-w', role = 'w';
const cards = [{key: 'repo/a', id: 'a'}];
const dispatch = {kind: 'send', session, role, taskId: 'a', executionKey: 'repo/a', baselineMarkers: []};
function waitRecorded(text, baselineMarkers = []) {
  const recorded = [];
  const floor = {name: 'fake', read: () => ({text, cursor: 'c', incremental: false}), waitForChange() {}};
  const result = runWaitLoop({floor, session, role, intervalMs: 1, timeoutMs: 1000, quietMs: 500, baselineMarkers, cards, record: e => recorded.push(e)});
  return {result, recorded};
}
const fromScreen = (text, entries = [dispatch]) => screenDoneResult({text, entries, role, taskId: 'repo/a', cards}).result;

for (const [name, text, expected] of [
  ['앞 ok·뒤 failed', 'KADAN:DONE a ok\n작업 중\nKADAN:DONE a failed\n', 'failed'],
  ['앞 failed·뒤 ok', 'KADAN:DONE a failed\n작업 중\nKADAN:DONE a ok\n', 'ok'],
]) {
  test(`V3: ${name}이면 wait가 기록한 결과와 done --from-screen 결과가 같다`, () => {
    const {result, recorded} = waitRecorded(text);
    assert.equal(result.code, 0);
    assert.deepEqual(recorded.map(e => [e.taskId, e.result]), [['a', expected]]);
    assert.equal(fromScreen(text), expected);
  });
}

test('V3 대조군: 단일 마커·baseline 포함 화면·서로 다른 카드는 그대로다', () => {
  assert.deepEqual(waitRecorded('KADAN:DONE a ok').recorded.map(e => e.result), ['ok']);
  const baseline = [{taskId: 'a', result: 'ok'}];
  const withBaseline = waitRecorded('KADAN:DONE a ok\nKADAN:DONE a failed\n', baseline);
  assert.deepEqual(withBaseline.recorded.map(e => e.result), ['failed']);
  const two = waitRecorded('KADAN:DONE a ok\nKADAN:DONE b failed\nKADAN:DONE a failed\n');
  assert.deepEqual(two.recorded.map(e => [e.taskId, e.result]).sort(), [['a', 'failed'], ['b', 'failed']]);
});

// --- DOC-001: 문서의 busy_timeout 수치가 코드의 기본값과 맞는다 ---
test('DOC-001: sqlite-storage.md의 busy_timeout 초 수가 실제 기본값과 같다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-doc-busy-'));
  createDatabase(dir); writeStorageMarker(dir, 'sqlite');
  const saved = process.env.KADAN_BUSY_TIMEOUT_MS; delete process.env.KADAN_BUSY_TIMEOUT_MS;
  try {
    const db = openDatabase(dir, {readOnly: true});
    const ms = (() => { try { return db.prepare('PRAGMA busy_timeout').get().timeout; } finally { db.close(); } })();
    const doc = fs.readFileSync(new URL('../docs/sqlite-storage.md', import.meta.url), 'utf8');
    assert.match(doc, new RegExp(`${ms / 1000}초 busy_timeout`));
    assert.match(doc, new RegExp(`최대 ${ms / 1000}초`));
    assert.doesNotMatch(doc, /(?<![\d])5초 busy_timeout|최대 5초/);
  } finally { if (saved !== undefined) process.env.KADAN_BUSY_TIMEOUT_MS = saved; }
});
