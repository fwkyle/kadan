// 저장 영수증의 쉬운 말 note: wake: not-connected가 '받는 쪽 끊김'으로 읽히지 않고, 세션 없음은 따로 보인다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {Mailbox, mailboxLetters, storedNote} from '../src/mailbox.mjs';
import {sessionState} from '../src/commands/send.mjs';
import {tmuxFloor} from '../src/floor-tmux.mjs';
import {MailWatch} from '../src/watch-mail.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const hasTmux = spawnSync('tmux', ['-V']).status === 0;

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-stored-note-'));
  const socket = path.basename(home);
  const env = {...process.env, KADAN_HOME: home, KADAN_SOCKET: socket, KADAN_WINDOW: 'none',
    KADAN_FLOOR: 'tmux', KADAN_ROLE: 'boss', KADAN_NOTIFY: 'off'};
  delete env.TMUX;
  delete env.TMUX_PANE;
  const call = (args, extra = {}) => {
    const result = spawnSync(process.execPath, [cli, ...args],
      {env: {...env, ...extra}, cwd: os.tmpdir(), encoding: 'utf8', input: '', timeout: 10000});
    assert.equal(result.status, 0, result.stderr);
    return {receipt: JSON.parse(result.stdout), stderr: result.stderr};
  };
  const tmux = (...args) => spawnSync('tmux', ['-L', socket, ...args], {env, encoding: 'utf8'});
  return {home, env, call, tmux};
}

const LIVE = /우편함에 저장됨\. 감시기는 .*현재 세션.*확인되고.*받는 쪽이 끊겼다는 뜻이 아닙니다/;
const MISSING = /^받는 역할 세션 없음/;
const UNKNOWN = /^세션 상태 확인 못 함.*저장은 됨/;
// 조건 없이 안내를 약속하는 꼴. 어떤 note에도 나오면 안 된다.
const PROMISE = /창에는 감시기가|다음에 켜지면 감시기가|감시기가 알리/;

// 같은 원장·세션 목록으로 감시기를 한 번 돌려 안내 호출 수를 센다.
function noticeCount(entries, live) {
  const sent = [];
  const watch = new MailWatch({record: () => {}, send: (...args) => sent.push(args)});
  try {
    watch.tick({entries, cards: [], works: [], now: Date.now() + 360_000, floor: {list: () => live},
      readEntries: () => entries, readCards: () => [], readWorks: () => []});
  } finally {
    watch.close();
  }
  return sent.length;
}

test('살아 있는 비서: 결과 note와 사람 출력이 저장·감시기 안내이고 끊김이 아니라고 말한다', {skip: !hasTmux}, () => {
  const f = fixture();
  try {
    assert.equal(f.tmux('new-session', '-d', '-s', 'kadan-비서', 'sleep 60').status, 0);
    for (const command of ['mail', 'send']) {
      const {receipt, stderr} = f.call([command, '비서', `${command} 보고`]);
      assert.equal(receipt.status, 'stored');
      assert.equal(receipt.wake, 'not-connected');
      assert.match(receipt.note, LIVE);
      assert.doesNotMatch(receipt.note, /세션 없음/);
      assert.ok(stderr.includes(receipt.note), stderr);
    }
    assert.ok(readLedger(f.home).every(e => e.note === undefined), 'note는 원장에 쓰지 않는다');
  } finally {
    f.tmux('kill-session', '-t', 'kadan-비서');
  }
});

test('비서 세션이 없으면 세션 없음을 따로 말하고, 어느 목록에 보이는지 알린다', {skip: !hasTmux}, () => {
  const f = fixture();
  const {receipt, stderr} = f.call(['mail', '비서', '보고']);
  assert.equal(receipt.wake, 'not-connected');
  assert.match(receipt.note, MISSING);
  assert.match(receipt.note, /--previous-generations/);
  assert.ok(stderr.includes(receipt.note), stderr);
});

test('세션 조회가 실패하면 확인 못 함으로 따로 말하고 저장은 성공한다', () => {
  const f = fixture();
  const {receipt} = f.call(['mail', '비서', '보고'], {PATH: path.join(f.home, 'no-bin')});
  assert.equal(receipt.status, 'stored');
  assert.match(receipt.note, UNKNOWN);
  assert.match(receipt.note, /받는 쪽이 끊겼다는 뜻이 아닙니다/);
});

test('0a427b0f-3: tmux가 응답하지 않으면 한 번만 조회하고 저장한다(비서·일반 역할)', () => {
  const f = fixture();
  const bin = path.join(f.home, 'fake-bin'), calls = path.join(f.home, 'tmux-calls');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'tmux'), '#!/bin/sh\necho "$*" >> "$QA_CALLS"\nexec /bin/sleep 10\n',
    {mode: 0o700});
  const secretary = f.call(['mail', '비서', '보고'], {PATH: bin, QA_CALLS: calls});
  assert.match(secretary.receipt.note, UNKNOWN);
  assert.equal(fs.readFileSync(calls, 'utf8').trimEnd().split('\n').length, 1);
  const table = path.join(f.home, 'hierarchy.json');
  fs.writeFileSync(table, JSON.stringify({boss: '@user', worker: 'boss'}));
  appendLedger({kind: 'hierarchy-loaded', path: table}, f.home);
  const workerCalls = path.join(f.home, 'tmux-calls-worker');
  const worker = f.call(['mail', 'worker', '안녕'], {PATH: bin, QA_CALLS: workerCalls});
  assert.equal(worker.receipt.wake, 'watch-required');
  assert.match(worker.receipt.note, UNKNOWN);
  assert.doesNotMatch(worker.receipt.note, /not-connected/);
  assert.equal(fs.readFileSync(workerCalls, 'utf8').trimEnd().split('\n').length, 1);
});

test('0a427b0f-1: 시작 PID가 다른 비서 세션에는 안내를 약속하지 않는다(감시기도 안내 0회)', {skip: !hasTmux}, () => {
  const f = fixture();
  try {
    assert.equal(f.tmux('new-session', '-d', '-s', 'kadan-비서', 'sleep 60').status, 0);
    const pid = Number(f.tmux('display-message', '-p', '-t', 'kadan-비서', '#{pane_pid}').stdout.trim());
    appendLedger({kind: 'start', role: '비서', session: 'kadan-비서', panePid: pid + 1}, f.home);
    const {receipt} = f.call(['mail', '비서', '보고']);
    assert.match(receipt.note, LIVE);
    assert.doesNotMatch(receipt.note, PROMISE);
    const entries = readLedger(f.home), live = [{session: 'kadan-비서', alive: true, pid}];
    assert.equal(noticeCount(entries, live), 0);
    const matched = entries.map(e => e.kind === 'start' ? {...e, panePid: pid} : e);
    assert.equal(noticeCount(matched, live), 1, '대조군: PID가 같으면 안내한다');
  } finally {
    f.tmux('kill-session', '-t', 'kadan-비서');
  }
});

test('0a427b0f-2: 세션 없는 비서 문구는 첫 시작·이어받기를 이전 세대라고 하지 않는다', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-stored-note-'));
  const receipt = new Mailbox(home, '비서').send({by: 'boss', message: '보고', sessionState: 'missing'});
  assert.match(receipt.note, /--inherit-mail·이 이름의 첫 시작이면 기본 목록에, 그 밖의 새 대화면 이전 세대 목록/);
  const start = extra => ({kind: 'start', role: '비서', session: 'kadan-비서', panePid: 7, conversationMode: 'new',
    t: new Date(Date.now() + 1000).toISOString(), ...extra});
  const previous = entries => mailboxLetters(entries, '비서').find(m => m.mailId === receipt.mailId).previousGeneration;
  const letter = readLedger(home);
  assert.equal(previous([...letter, start()]), false, '첫 시작');
  const restarted = [start({panePid: 5}), {kind: 'stop', role: '비서', session: 'kadan-비서'}, ...letter];
  assert.equal(previous([...restarted, start()]), true, '전에 켜졌던 이름의 새 대화');
  assert.equal(previous([...restarted, start({inheritMail: true})]), false, '--inherit-mail');
  assert.equal(previous([...restarted, start({conversationMode: 'resume'})]), false, '같은 대화');
});

test('세션 없는 일반 역할의 보관 결과도 세션 없음이 따로 보인다', {skip: !hasTmux}, () => {
  const f = fixture();
  appendLedger({kind: 'start', role: 'worker', session: 'kadan-worker', panePid: 4242,
    t: '2026-10-21T00:00:00Z'}, f.home);
  const {receipt, stderr} = f.call(['mail', 'worker', '안녕']);
  assert.equal(receipt.wake, 'watch-required');
  assert.match(receipt.note, MISSING);
  assert.match(receipt.note, /감시기는 worker의 현재 세션.*확인되고/);
  assert.doesNotMatch(receipt.note, PROMISE);
  assert.match(stderr.split('\n')[0], /바로 넣지 못해 보관했습니다: 세션 없음: kadan-worker/);
  assert.doesNotMatch(stderr.split('\n')[0], /받는 역할 세션 없음/, '사유가 이미 말하면 덧붙이지 않는다');
});

test('보류 사유가 세션 없음을 말하지 않으면 사람 출력에 덧붙인다', {skip: !hasTmux}, () => {
  const f = fixture();
  const table = path.join(f.home, 'hierarchy.json');
  fs.writeFileSync(table, JSON.stringify({boss: '@user', worker: 'boss'}));
  appendLedger({kind: 'hierarchy-loaded', path: table}, f.home);
  const {receipt, stderr} = f.call(['mail', 'worker', '안녕']);
  assert.match(receipt.note, MISSING);
  assert.match(stderr.split('\n')[0], /시작 PID 기록 없음: kadan-worker — 받는 역할 세션 없음$/);
});

test('세션은 살아 있는데 보관만 한 일반 우편에는 세션 없음을 붙이지 않는다', {skip: !hasTmux}, () => {
  const f = fixture();
  const table = path.join(f.home, 'hierarchy.json');
  fs.writeFileSync(table, JSON.stringify({boss: '@user', worker: 'boss'}));
  appendLedger({kind: 'hierarchy-loaded', path: table}, f.home);
  try {
    assert.equal(f.tmux('new-session', '-d', '-s', 'kadan-worker', 'sleep 60').status, 0);
    const {receipt, stderr} = f.call(['mail', 'worker', '안녕']);
    assert.equal(receipt.wake, 'watch-required');
    assert.match(receipt.note, /^우편 보관됨\. 감시기는 worker의 현재 세션.*확인되고/);
    assert.doesNotMatch(receipt.note, PROMISE);
    assert.doesNotMatch(stderr, /세션 없음/);
  } finally {
    f.tmux('kill-session', '-t', 'kadan-worker');
  }
});

test('사용자 앞 우편은 창 안내나 세션 없음을 말하지 않는다', () => {
  const f = fixture();
  const {receipt} = f.call(['mail', '사람', '보고']);
  assert.equal(receipt.wake, 'not-connected');
  assert.match(receipt.note, /끊김 아님.*창 안내는 없고/);
  assert.doesNotMatch(receipt.note, /감시기|세션 없음/);
});

test('sourceKey 중복 반환도 처음과 같은 note를 준다', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-stored-note-'));
  const box = new Mailbox(home, '비서');
  const options = {by: 'boss', message: '디코 글', sourceKey: 'discord:1'};
  const first = box.send(options);
  const again = box.send(options);
  assert.equal(again.duplicate, true);
  assert.equal(again.mailId, first.mailId);
  assert.equal(again.note, first.note);
  assert.match(first.note, LIVE);
});

test('업무에 연결한 비서 우편만 보류·종료 업무의 안내 생략을 덧붙인다', () => {
  assert.match(storedNote('비서', {linked: true}), /연결 업무가 보류·종료면/);
  assert.match(storedNote('비서', {linked: true, sessionState: 'missing'}), /연결 업무가 보류·종료면/);
  assert.doesNotMatch(storedNote('비서'), /연결 업무/);
  assert.doesNotMatch(storedNote('app-감독', {linked: true}), /연결 업무|비서/);
});

test('세션 판정은 한 번의 조회로 있음·없음·모름을 가른다', () => {
  const state = answer => {
    let calls = 0;
    const result = sessionState(tmuxFloor, 'kadan-a', {run: () => { calls += 1; return answer; }});
    assert.equal(calls, 1);
    return result;
  };
  assert.equal(state({status: 0, stdout: 'kadan-a\t0\t1\t10\n'}), 'present');
  assert.equal(state({status: 0, stdout: 'kadan-b\t0\t1\t10\n'}), 'missing');
  assert.equal(state({status: 1, stderr: 'no server running on /tmp/x'}), 'missing');
  assert.equal(state({status: null, stderr: ''}), 'unknown', '시간 초과');
  assert.equal(state({status: 1, stderr: 'Operation not permitted'}), 'unknown');
  assert.equal(sessionState(tmuxFloor, 'kadan-a', {run: () => { throw new Error('거절'); }}), 'unknown');
  const herdr = {name: 'herdr', list: () => assert.fail('원장을 다시 읽는 목록은 부르지 않는다')};
  assert.equal(sessionState(herdr, 'kadan-a'), undefined);
});
