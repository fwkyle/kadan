// Why: 첫 안내가 화면에는 붙었는데 원장 저장이 잠금(database is locked)으로 실패하면, 안내가 시킨 읽음 확인이
// '우편 없음'으로 실패했다(KDN-TODO-785). 저장만 다시 하고 화면에는 한 번만 붙이는지 본다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createDatabase, openDatabase, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger, readLedger, saveMailBody} from '../src/ledger.mjs';
import {guardedSend} from '../src/cli-guarded-send.mjs';
import {Mailbox} from '../src/mailbox.mjs';
import {BRIEF_RECORD_RETRIES, briefStartedRole, promoteBriefSender} from '../src/start-brief.mjs';

const role = 'lock-worker', session = `kadan-${role}`;

// 잠금 대기를 짧게 줄여 실제 SQLite 잠금 오류를 만든다. 잠금은 화면에 붙이는 순간(lockedFirst면 보내기 전부터) 다른 연결이 쥐고,
// failures번 실패한 뒤 놓는다. afterRelease: 잠금이 풀린 직후, 저장을 다시 하기 전에 부른다.
function world({failures, error: injected = null, lockedFirst = false, afterRelease = () => {}}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-send-lock-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  appendLedger({kind: 'start', role, session, panePid: '42', cmd: 'claude', roleProfile: 'worker'}, home);
  const screens = [], warns = [], logs = [];
  let holder = null, waits = 0;
  const hold = () => { holder = openDatabase(home); holder.exec('BEGIN IMMEDIATE'); };
  const release = () => { if (holder) { holder.exec('ROLLBACK'); holder.close(); holder = null; } };
  const floor = {name: 'tmux', alive: () => true, pid: () => '42', read: () => 'ready',
    send: (_session, message) => {
      screens.push(message);
      if (!injected && !lockedFirst) hold();
      return {keyDelivery: 'sent', inputAcceptance: 'unconfirmed'};
    }};
  let records = 0;
  const send = ({message, roleProfile}) => guardedSend({floor, session, role, message, roleProfile, recordedPid: '42', home,
    env: {KADAN_HOME: home, KADAN_ROLE: 'lock-boss'}, readEntries: () => readLedger(home),
    record: entry => { records++; if (injected) throw injected; appendLedger(entry, home); },
    saveBody: (digest, body) => saveMailBody(digest, body, home),
    recordRetries: BRIEF_RECORD_RETRIES, recordRetrySleep: () => { if (++waits >= failures && holder) { release(); afterRelease(); } }});
  const start = () => briefStartedRole({role, session, roleProfile: 'worker', cmd: 'claude', reusing: false, floor, sleep: () => {}, send,
    log: line => logs.push(line), warn: line => warns.push(line)});
  const take = () => promoteBriefSender({floor, sendGuarded: send, log: line => logs.push(line), warn: line => warns.push(line),
    lastStart: () => ({kind: 'start', role, session, panePid: '42'})}).send({role, session, message: '인수', roleProfile: 'worker'});
  const brief = (run = start) => {
    const before = process.env.KADAN_BUSY_TIMEOUT_MS;
    process.env.KADAN_BUSY_TIMEOUT_MS = '20';
    if (lockedFirst) hold();
    try { return run(); } finally {
      release();
      if (before === undefined) delete process.env.KADAN_BUSY_TIMEOUT_MS; else process.env.KADAN_BUSY_TIMEOUT_MS = before;
    }
  };
  const mailIdOnScreen = () => /inbox ack '([^']+)'/.exec(screens.at(-1))[1];
  return {home, screens, warns, logs, brief, take, mailIdOnScreen, records: () => records,
    sends: () => readLedger(home).filter(entry => entry.kind === 'send')};
}

test('785: 화면 전달 뒤 원장 저장이 잠금으로 한 번 실패해도 저장만 다시 해, 화면의 우편 ID로 읽음 확인이 된다', () => {
  const w = world({failures: 1});
  assert.equal(w.brief(), 'sent', w.warns.join('\n'));
  assert.equal(w.screens.length, 1, '화면에는 한 번만 붙인다');
  const id = w.mailIdOnScreen();
  assert.deepEqual(w.sends().map(entry => entry.mailId), [id], '기록은 한 줄이고 우편 ID가 화면과 같다');
  assert.deepEqual(new Mailbox(w.home, role).acknowledge(id, role), {mailId: id, read: true});
});

test('785: 잠금이 끝까지 안 풀리면 다시 붙이지 않고, "못 보냄"이 아니라 기록만 실패했다고 알린다', () => {
  const w = world({failures: Infinity});
  const result = w.brief();
  assert.equal(w.screens.length, 1, '화면에는 한 번만 붙인다');
  assert.equal(w.sends().length, 0);
  assert.throws(() => new Mailbox(w.home, role).acknowledge(w.mailIdOnScreen(), role), /우편 없음/, '기록이 없으면 읽음 확인은 실패한다');
  assert.equal(result, 'sent-unrecorded');
  assert.equal(w.warns.length, 1);
  assert.doesNotMatch(w.warns[0], /못 보냄/);
  assert.match(w.warns[0], /화면에는 들어갔다.*기록 실패.*다시 보내지 않는다/);
});

test('785: 잠금이 아닌 저장 실패는 다시 하지 않는다', () => {
  const w = world({failures: 1, error: new Error('디스크 가득 참')});
  assert.equal(w.brief(), 'sent-unrecorded');
  assert.deepEqual([w.screens.length, w.records()], [1, 1]);
});

test('785: 보내기 전부터 원장이 잠겨 있으면 풀릴 때까지 화면에 붙이지 않고, 풀린 뒤 한 번 붙여 바로 읽음 확인이 된다', () => {
  const seen = [];
  const w = world({failures: 1, lockedFirst: true, afterRelease: () => seen.push(w.screens.length)});
  assert.equal(w.brief(), 'sent', w.warns.join('\n'));
  assert.deepEqual(seen, [0], '잠겨 있는 동안 화면에 붙이지 않는다');
  assert.deepEqual([w.screens.length, w.sends().length, w.records()], [1, 1, 1]);
  const id = w.mailIdOnScreen();
  assert.deepEqual(new Mailbox(w.home, role).acknowledge(id, role), {mailId: id, read: true});
});

test('785: 보내기 전부터 잠긴 원장이 끝까지 안 풀리면 화면에도 원장에도 남기지 않고 못 보냄으로 알린다', () => {
  const w = world({failures: Infinity, lockedFirst: true});
  assert.equal(w.brief(), 'failed');
  assert.deepEqual([w.screens.length, w.sends().length], [0, 0]);
  assert.match(w.warns.join('\n'), /못 보냄\(원장에 쓸 수 없어 보내지 않음/);
  const t = world({failures: Infinity, lockedFirst: true});
  assert.throws(() => t.brief(t.take), error => error.delivery === 'not-sent' && /원장에 쓸 수 없어 보내지 않음/.test(error.message));
  assert.deepEqual([t.screens.length, t.warns.length], [0, 0]);
});

// 남는 경계: 화면에 붙이는 동안에는 SQLite 잠금을 쥘 수 없고(느린 화면 입출력이 다른 쓰기를 막는다) 원장은 고칠 수 없어 먼저 적어 둘 수도 없다.
// 붙이는 그 사이 새 잠금이 끼고 수신자가 저장보다 먼저 확인하면 한 번은 실패한다. 우편은 안 읽음으로 남아 감시기가 다시 알리고, 그 확인은 된다.
test('785 경계: 붙이는 사이 새 잠금이 끼어 읽음 확인이 저장보다 빠르면 우편은 안 읽음으로 남고 다음 확인이 된다', () => {
  let early = null;
  const w = world({failures: 1, afterRelease: () => {
    try { early = new Mailbox(w.home, role).acknowledge(w.mailIdOnScreen(), role); } catch (error) { early = error.message; }
  }});
  assert.equal(w.brief(), 'sent');
  assert.match(early, /우편 없음/);
  const box = new Mailbox(w.home, role), id = w.mailIdOnScreen();
  assert.deepEqual(box.list({unread: true}).map(letter => letter.mailId), [id]);
  assert.deepEqual(box.acknowledge(id, role), {mailId: id, read: true});
});

test('785: take·promote도 화면에 들어간 뒤 기록에 실패하면 전달 사실과 재전송 금지를 경고와 오류 문구에 남긴다', () => {
  const w = world({failures: Infinity});
  assert.throws(() => w.brief(w.take), error => error.delivery === 'sent' && error.errcode === 5
    && /화면에는 들어감.*다시 보내지 않는다.*locked/.test(error.message));
  assert.deepEqual([w.screens.length, w.sends().length, w.warns.length], [1, 0, 1]);
  assert.match(w.warns[0], /화면에는 들어갔다.*기록 실패.*다시 보내지 않는다/);
});
