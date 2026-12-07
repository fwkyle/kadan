// 저장 영수증의 쉬운 말 note: wake: not-connected가 '받는 쪽 끊김'으로 읽히지 않고, 세션 없음은 따로 보인다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {Mailbox, storedNote} from '../src/mailbox.mjs';
import {isSessionMissing} from '../src/commands/send.mjs';

const cli = new URL('../src/cli.mjs', import.meta.url).pathname;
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

const LIVE = /감시기가 미확인 우편 안내로 알립니다.*받는 쪽 끊김이 아닙니다/;
const MISSING = /^받는 역할 세션 없음/;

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

test('비서 세션이 없으면 세션 없음을 따로 말하고, 새 대화면 이전 세대라고 알린다', {skip: !hasTmux}, () => {
  const f = fixture();
  const {receipt, stderr} = f.call(['mail', '비서', '보고']);
  assert.equal(receipt.wake, 'not-connected');
  assert.match(receipt.note, MISSING);
  assert.match(receipt.note, /--previous-generations/);
  assert.ok(stderr.includes(receipt.note), stderr);
});

test('세션 조회가 실패하면 세션 없음이라 단정하지 않고 저장은 성공한다', () => {
  const f = fixture();
  const {receipt} = f.call(['mail', '비서', '보고'], {PATH: path.join(f.home, 'no-bin')});
  assert.equal(receipt.status, 'stored');
  assert.match(receipt.note, LIVE);
});

test('세션 없는 일반 역할의 보관 결과도 세션 없음이 따로 보인다', {skip: !hasTmux}, () => {
  const f = fixture();
  appendLedger({kind: 'start', role: 'worker', session: 'kadan-worker', panePid: 4242,
    t: '2026-10-21T00:00:00Z'}, f.home);
  const {receipt, stderr} = f.call(['mail', 'worker', '안녕']);
  assert.equal(receipt.wake, 'watch-required');
  assert.match(receipt.note, MISSING);
  assert.match(receipt.note, /다음에 켜지면 감시기가 알립니다/);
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
    assert.match(receipt.note, /^우편 보관됨/);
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
  assert.match(storedNote('비서', {linked: true, sessionMissing: true}), /연결 업무가 보류·종료면/);
  assert.doesNotMatch(storedNote('비서'), /연결 업무/);
  assert.doesNotMatch(storedNote('app-감독', {linked: true}), /연결 업무|비서/);
});

test('세션 없음 판정: 목록에 없을 때와 tmux 서버가 없을 때만 true, 모르면 false', () => {
  const listing = items => ({name: 'tmux', list: () => items});
  const broken = {name: 'tmux', list: () => { throw new Error('조회 실패'); }};
  assert.equal(isSessionMissing(listing([{session: 'kadan-a', alive: true}]), 'kadan-a'), false);
  assert.equal(isSessionMissing(listing([{session: 'kadan-b', alive: true}]), 'kadan-a'), true);
  assert.equal(isSessionMissing(broken, 'kadan-a', {noServer: () => true}), true);
  assert.equal(isSessionMissing(broken, 'kadan-a', {noServer: () => false}), false);
  assert.equal(isSessionMissing(broken, 'kadan-a', {noServer: () => { throw new Error('거절'); }}), false);
  const herdr = {name: 'herdr', list: () => assert.fail('원장을 다시 읽는 목록은 부르지 않는다')};
  assert.equal(isSessionMissing(herdr, 'kadan-a'), false);
});
