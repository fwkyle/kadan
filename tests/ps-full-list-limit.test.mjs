import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {assertSingleWatch} from '../src/watch-system.mjs';
import {readWatchProcesses} from '../src/watch-overview.mjs';
import {processTree} from '../src/process-tree.mjs';
import {listRunningRottieBins} from '../src/cli-start-support.mjs';
import {sendTmux} from '../src/floor-tmux.mjs';
import {ensureWatch} from '../src/quickstart.mjs';
import {prepareRevive, finishRevive, REVIVE_CAP} from '../src/revive.mjs';

// 12-25 F02: 모든 프로세스의 명령줄을 읽는 ps 5곳이 Node 기본 상한 1MB에 걸렸다.
// 가짜 spawn은 spawnSync처럼 상한을 넘은 출력을 잘라 status null·ENOBUFS로 끝낸다. 실제 프로세스 목록은 읽지 않는다.
const MB = 1 << 20;
const limited = (stdout, bin = 'ps') => (command, args, options = {}) => {
  if (command !== bin) return {status: 0, stdout: ''};
  const max = options.maxBuffer ?? MB;
  if (Buffer.byteLength(stdout) <= max) return {status: 0, stdout, stderr: ''};
  return {status: null, signal: 'SIGTERM', stdout: stdout.slice(0, max), stderr: '',
    error: Object.assign(new Error('spawnSync ps ENOBUFS'), {code: 'ENOBUFS'})};
};
const WATCH = 'kadan-watch:fixture-0123456789abcdef';
// 긴 명령줄(12만 자) count개를 앞에 두고 찾을 줄은 맨 뒤에 둔다.
const crowded = (line, last, count = 10) =>
  [...Array.from({length: count}, (_, i) => line(5000 + i, 'x'.repeat(120_000))), last].join('\n');

test('F02 명령줄 합계가 1MB를 넘어도 이미 도는 감시기를 찾아 거절한다', () => {
  const before = process.title;
  try {
    const out = crowded((pid, text) => `${pid} node ${text}`, `999999 ${WATCH}`);
    assert.ok(out.length > MB);
    assert.throws(() => assertSingleWatch(limited(out), WATCH), /watch가 이미 실행 중이다 \(PID 999999\)/);
  } finally { process.title = before; }
});

test('F02 명령줄 합계가 1MB를 넘어도 카드 발령의 AI 프로세스 확인이 된다', () => {
  const run = args => args.includes('#{pane_in_mode}') ? '0'
    : args.includes('#{pane_pid}|#{pane_dead}') ? '11|0'
      : args[0] === 'list-clients' ? '1 1' : '';
  const out = crowded((pid, text) => `${pid} 1 ${pid} ${pid} node ${text}`,
    '11 1 11 11 /opt/bin/codex --model test-model');
  const receipt = sendTmux('kadan-r', 'CARD', {run, spawn: limited(out), pid: 1, hrtime: () => 1n,
    cardIdentity: {harness: 'codex', model: 'test-model', currentPid: '11'}});
  assert.equal(receipt.keyDelivery, 'sent');
});

test('F02 감시 상태·프로세스 나무·로티 찾기도 1MB를 넘는 목록을 끝까지 읽는다', () => {
  const at = 'Mon Sep  7 00:00:00 2026';
  assert.deepEqual(readWatchProcesses(limited(crowded((pid, text) => `${pid} ${at} node ${text}`,
    `42 ${at} ${WATCH}`)), WATCH).map(p => p.pid), [42]);
  assert.deepEqual(processTree('7', limited(crowded((pid, text) => `${pid} 1 node ${text}`, '7 1 codex')))
    .map(p => p.pid), ['7']);
  assert.deepEqual(listRunningRottieBins({spawnFn: limited(crowded((pid, text) => `node ${text}`,
    '/opt/fixture/rottie'))}), ['/opt/fixture/rottie']);
});

// 못 읽은 것은 '중복 없음'이 아니다. 무엇을 왜 못 읽었는지 한 줄로 알리고, 바꾼 프로세스 이름을 되돌린다.
const failures = {
  '16MB 상한 초과': [limited('x'.repeat(16 * MB + 1)), /16MB/],
  '비0 종료': [() => ({status: 1, stdout: '', stderr: ''}), /종료 코드 1/],
  '실행 실패': [() => ({status: null, stdout: null, error: Object.assign(new Error('spawnSync ps ENOENT'),
    {code: 'ENOENT'})}), /ENOENT/],
  '신호로 끝남': [() => ({status: null, signal: 'SIGKILL', stdout: ''}), /SIGKILL/],
};
for (const [name, [spawn, reason]] of Object.entries(failures)) {
  test(`F02 프로세스 목록을 못 읽으면(${name}) 감시기를 시작하지 않는다`, () => {
    const before = process.title;
    try {
      assert.throws(() => assertSingleWatch(spawn, WATCH), error => {
        assert.match(error.message, /프로세스 목록/);
        assert.match(error.message, reason);
        assert.ok(!error.message.includes('\n') && error.message.length < 200, '한 줄이고 ps 출력을 싣지 않는다');
        return true;
      });
      assert.equal(process.title, before, '프로세스 이름을 되돌린다');
    } finally { process.title = before; }
  });
}

test('F02 시작 거절이 이어져도 launchd 되살리기는 1시간 3번에서 멈춘다(끝없는 재시작 없음)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-ps-revive-'));
  const records = [], notices = [];
  let created = 0, dead = false;
  const ops = {sessionOf: target => `kadan-${target}`, exists: session => session !== 'kadan-watch' || dead,
    paneState: session => session === 'kadan-watch' ? 'dead' : 'live', capture: () => '', kill: () => { dead = false; },
    applicable: () => true, stuck: () => null, record: entry => records.push(entry),
    notify: (message, options) => { notices.push({message, ...options});return {via: 'discord'}; }};
  for (let minute = 0; minute < 180; minute++) {
    const now = Date.parse('2026-12-25T00:00:00Z') + minute * 60_000;
    const prep = prepareRevive({home, auto: true, now, ops});
    if (!prep.pending.has('watch')) continue;
    // 감시기는 뜨자마자 ps를 못 읽어 끝난다: 세션에는 죽은 화면만 남는다.
    const watch = ensureWatch({profileExists: () => true, running: () => [], alive: () => dead,
      create: () => { created++;dead = true; }});
    finishRevive({home, pending: prep.pending, results: {watch}, now, ops});
  }
  assert.equal(created, REVIVE_CAP);
  assert.deepEqual(records.map(row => row.result), ['started', 'started', 'started', 'capped']);
  assert.equal(notices.filter(row => row.ring).length, 1, '멈춤은 한 번만 울린다');
});
