// 새 로티·Orca 탭이 붙었는지 기다리는 자리(openWindow). KDN-TODO-574: 첫 확인 간격만 줄이고 전체 상한(6초)은 그대로다.
// KDN-TODO-153: 창을 열기 전부터 붙어 있던 화면(사람이 따로 붙인 것)을 새 탭으로 세지 않는다. 가리지 못하면 창 값을 unknown으로 적되
// 탭 번호는 남긴다 — 번호를 버리면 다음 복구·비서 탭 연결이 탭을 하나 더 연다. 실제 로티는 쓰지 않는다(가짜 CLI 응답).
import './helpers/isolated-home.mjs';
delete process.env.TMUX; delete process.env.TMUX_PANE;
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {attachHuman} from './helpers/human-client.mjs';
import {openWindow} from '../src/floor-tmux.mjs';
import {currentRottieWindow} from '../src/restore.mjs';

const ok = (pids = []) => ({ok: true, pids});
const rottieReply = (extra = {}) => ({status: 0, stdout: JSON.stringify({ok: true, result: {terminal: {id: 'tab-1', pid: 9}, ...extra}})});
// lists: 창을 열기 전 목록 하나와 그 뒤 확인마다의 목록(마지막 값이 이어진다).
function rig({lists, reply = rottieReply(), kind = 'rottie', spawnFn, onSleep}) {
  const sleeps = [], warnings = [], creates = [];
  let at = 0;
  const deps = {
    choice: {kind}, role: 'r', cwd: '/tmp', panePid: '1', rottieBin: '/fake/rottie', orcaBin: '/fake/orca', tmuxBin: 'tmux',
    warn: m => warnings.push(m),
    spawnFn: spawnFn ?? ((bin, argv) => { creates.push(argv); return reply; }),
    ...(lists ? {listClients: () => lists[Math.min(at++, lists.length - 1)]} : {}),
    sleep: seconds => { sleeps.push(seconds); onSleep?.(sleeps.length); },
  };
  return {deps, sleeps, warnings, creates, open: (session = 'kadan-r') => openWindow(session, 'darwin', deps)};
}
const total = list => Math.round(list.reduce((a, b) => a + b, 0) * 1000);

test('[574] 첫 확인에서 안 붙었으면 0.5초보다 훨씬 짧게 기다리고 다시 본다', () => {
  const r = rig({lists: [ok(), ok(), ok([11])]});
  assert.equal(r.open()?.method, 'rottie');
  assert.equal(r.sleeps.length, 1);
  assert.ok(r.sleeps[0] <= 0.1, `첫 간격 ${r.sleeps[0]}초`);
});

test('[574] 끝내 안 붙으면 기다린 합은 예전과 같은 6초이고 창 실패로 끝난다', () => {
  const r = rig({lists: [ok()]});
  assert.equal(r.open(), null);
  assert.equal(total(r.sleeps), 6000);
  assert.match(r.warnings.join('\n'), /미접속/);
  assert.equal(r.creates.length, 1);
});

test('[153] 창을 열기 전부터 붙어 있던 화면만 보이면 성공이 아니라 unknown이고, 탭은 한 번만 만들고 번호를 남긴다', () => {
  const r = rig({lists: [ok([7])]});
  const opened = r.open();
  assert.equal(opened?.method, 'unknown');
  assert.equal(opened.rottieTerminalId, 'tab-1');
  assert.equal(r.creates.length, 1, '탭 만들기 1회');
  assert.equal(total(r.sleeps), 6000, '상한까지 새 화면을 기다린 뒤 정한다');
  assert.equal(r.warnings.length, 1);
  // 이 값으로 적힌 시작 기록은 '탭 있음'으로 읽혀 복구·비서 탭 연결이 탭을 하나 더 열지 않는다.
  const start = {kind: 'start', role: 'r', session: 'kadan-r', panePid: '1', cwd: '/tmp', window: opened.method, rottieTerminalId: opened.rottieTerminalId};
  assert.equal(currentRottieWindow([start], 'kadan-r')?.rottieTerminalId, 'tab-1');
});

test('[153] 전부터 붙어 있던 화면이 있어도 새 화면이 붙으면 성공이다', () => {
  const r = rig({lists: [ok([7]), ok([7]), ok([7, 12])]});
  assert.equal(r.open()?.method, 'rottie');
  assert.equal(r.warnings.length, 0);
});

test('[153] 열기 전 목록을 못 읽었으면 붙은 화면이 있어도 가릴 수 없어 unknown이고, 하나도 없으면 실패다', () => {
  const unread = {ok: false, code: 'tmux-exit-1'};
  const seen = rig({lists: [unread, ok([7])]});
  assert.equal(seen.open()?.method, 'unknown');
  assert.equal(seen.sleeps.length, 0, '기다려도 가릴 수 없으므로 바로 정한다');
  const none = rig({lists: [unread, ok()]});
  assert.equal(none.open(), null);
});

test('[153] 로티가 이미 있던 탭을 돌려주면(created:false) 붙어 있는 화면이 그 탭일 수 있어 예전처럼 성공이다', () => {
  const r = rig({lists: [ok([7])], reply: rottieReply({created: false})});
  assert.deepEqual(r.open(), {method: 'rottie', rottieTerminalId: 'tab-1', created: false});
  assert.equal(r.sleeps.length, 0);
});

test('[153] Orca도 같다: 새 탭은 unknown으로 가리고, 이미 있던 탭(reused)은 예전처럼 성공이다', () => {
  const orca = terminals => (bin, argv) => ({status: 0, stdout: JSON.stringify({ok: true, result: argv[1] === 'list' ? {terminals}
    : {terminal: {handle: 'term-1'}}})});
  const fresh = rig({kind: 'orca', lists: [ok([7])], spawnFn: orca([])}).open();
  assert.equal(fresh?.method, 'unknown');
  assert.equal(fresh.orcaTerminalHandle, 'term-1');
  const reused = rig({kind: 'orca', lists: [ok([7])], spawnFn: orca([{title: 'r', handle: 'term-0', connected: true}])}).open();
  assert.deepEqual(reused, {method: 'orca', orcaTerminalHandle: 'term-0', reused: true});
});

test('[153] 격리 실제 tmux: 사람이 붙인 화면만 있으면 unknown, 탭 역할의 제어 client가 새로 붙으면 성공', {
  skip: !(process.env.KADAN_SOCKET ?? '').startsWith('kadan-test-')}, () => {
  const socket = process.env.KADAN_SOCKET, session = `kadan-tab-${process.pid}`;
  const tmux = (...args) => spawnSync('tmux', ['-L', socket, ...args], {encoding: 'utf8'});
  let human, control;
  try {
    assert.equal(tmux('new-session', '-d', '-s', session, '-x', '100', '-y', '30', 'cat').status, 0);
    human = attachHuman('tmux', socket, `=${session}`);
    const alone = rig({});
    assert.equal(alone.open(session)?.method, 'unknown');
    // 탭을 만든 뒤 두 번째 기다림에서 새 client(로티 연동 탭처럼 제어 모드)가 붙는다.
    const joined = rig({onSleep: n => {
      if (n !== 2) return;
      control = spawn('tmux', ['-L', socket, '-C', 'attach', '-t', `=${session}`], {stdio: ['pipe', 'ignore', 'ignore']});
      control.stdin.on('error', () => {});
      const count = () => tmux('list-clients', '-t', `=${session}`, '-F', '#{client_pid}').stdout.trim().split('\n').length;
      for (let i = 0; i < 250 && count() < 2; i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }});
    assert.equal(joined.open(session)?.method, 'rottie');
  } finally {
    human?.kill(); control?.kill();
    tmux('kill-session', '-t', `=${session}`);
  }
});
