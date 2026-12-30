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
import {BRIEF_RECORD_RETRIES, briefStartedRole} from '../src/start-brief.mjs';

const role = 'lock-worker', session = `kadan-${role}`;

// 잠금 대기를 짧게 줄여 실제 SQLite 잠금 오류를 만든다. 잠금은 화면에 붙이는 순간 다른 연결이 쥐고, failures번 실패한 뒤 놓는다.
function world({failures, error: injected = null}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-send-lock-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  appendLedger({kind: 'start', role, session, panePid: '42', cmd: 'claude', roleProfile: 'worker'}, home);
  const screens = [], warns = [], logs = [];
  let holder = null, waits = 0;
  const release = () => { if (holder) { holder.exec('ROLLBACK'); holder.close(); holder = null; } };
  const floor = {name: 'tmux', alive: () => true, pid: () => '42', read: () => 'ready',
    send: (_session, message) => {
      screens.push(message);
      if (!injected) { holder = openDatabase(home); holder.exec('BEGIN IMMEDIATE'); }
      return {keyDelivery: 'sent', inputAcceptance: 'unconfirmed'};
    }};
  let records = 0;
  const send = ({message, roleProfile}) => guardedSend({floor, session, role, message, roleProfile, recordedPid: '42', home,
    env: {KADAN_HOME: home, KADAN_ROLE: 'lock-boss'}, readEntries: () => readLedger(home),
    record: entry => { records++; if (injected) throw injected; appendLedger(entry, home); },
    saveBody: (digest, body) => saveMailBody(digest, body, home),
    recordRetries: BRIEF_RECORD_RETRIES, recordRetrySleep: () => { if (++waits >= failures) release(); }});
  const brief = () => {
    const before = process.env.KADAN_BUSY_TIMEOUT_MS;
    process.env.KADAN_BUSY_TIMEOUT_MS = '20';
    try {
      return briefStartedRole({role, session, roleProfile: 'worker', cmd: 'claude', reusing: false, floor, sleep: () => {}, send,
        log: line => logs.push(line), warn: line => warns.push(line)});
    } finally {
      release();
      if (before === undefined) delete process.env.KADAN_BUSY_TIMEOUT_MS; else process.env.KADAN_BUSY_TIMEOUT_MS = before;
    }
  };
  const mailIdOnScreen = () => /inbox ack '([^']+)'/.exec(screens.at(-1))[1];
  return {home, screens, warns, logs, brief, mailIdOnScreen, records: () => records,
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
