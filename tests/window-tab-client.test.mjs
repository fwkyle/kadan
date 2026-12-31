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

// 화면(tmux client) 목록. 숫자는 일반 화면(사람의 tmux attach 꼴), link(n)은 로티 연동 탭의 중계(제어 모드)다.
const link = pid => ({pid, control: true});
const ok = (rows = []) => {
  const clients = rows.map(row => typeof row === 'number' ? {pid: row, control: false} : row);
  return {ok: true, clients};
};
const unread = {ok: false, code: 'tmux-exit-1'};
const rottieReply = (extra = {}) => ({status: 0, stdout: JSON.stringify({ok: true, result: {terminal: {id: 'tab-1', pid: 9}, ...extra}})});
// lists: 창을 열기 전 목록 하나와 그 뒤 확인마다의 목록(마지막 값이 이어진다).
function rig({lists, reply = rottieReply(), kind = 'rottie', spawnFn, onSleep, tree = {}}) {
  const sleeps = [], warnings = [], creates = [];
  let at = 0;
  const deps = {
    choice: {kind}, role: 'r', cwd: '/tmp', panePid: '1', rottieBin: '/fake/rottie', orcaBin: '/fake/orca', tmuxBin: 'tmux',
    warn: m => warnings.push(m),
    spawnFn: spawnFn ?? ((bin, argv) => { creates.push(argv); return reply; }),
    ...(lists ? {listClients: () => lists[Math.min(at++, lists.length - 1)]} : {}),
    // 탭 셸(PID 9)의 자손. 실제 ps 대신 쓴다.
    tabPids: pid => { if (tree instanceof Error) throw tree; return [String(pid), ...(tree[pid] ?? []).map(String)]; },
    sleep: seconds => { sleeps.push(seconds); onSleep?.(sleeps.length); },
  };
  return {deps, sleeps, warnings, creates, open: (session = 'kadan-r') => openWindow(session, 'darwin', deps)};
}
const total = list => Math.round(list.reduce((a, b) => a + b, 0) * 1000);

test('[574] 첫 확인에서 안 붙었으면 0.5초보다 훨씬 짧게 기다리고 다시 본다', () => {
  const r = rig({lists: [ok(), ok(), ok([link(11)])]});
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
  const r = rig({lists: [ok([7]), ok([7]), ok([7, link(12)])]});
  assert.equal(r.open()?.method, 'rottie');
  assert.equal(r.warnings.length, 0);
});

test('[153] 열기 전 목록을 못 읽었으면 붙은 화면이 있어도 가릴 수 없어 unknown이고, 하나도 없으면 실패다', () => {
  const seen = rig({lists: [unread, ok([7])]});
  assert.equal(seen.open()?.method, 'unknown');
  assert.equal(seen.sleeps.length, 0, '기다려도 가릴 수 없으므로 바로 정한다');
  const none = rig({lists: [unread, ok()]});
  assert.equal(none.open(), null);
});

test('[153] 로티가 이미 있던 탭을 돌려주면(created:false) 전부터 붙어 있던 화면도 그 탭의 것이면 바로 성공이다', () => {
  for (const [name, options] of Object.entries({
    '중계 화면': {lists: [ok([link(7)])]},
    '탭 셸의 자손': {lists: [ok([7])], tree: {9: [7]}},
  })) {
    const r = rig({...options, reply: rottieReply({created: false})});
    assert.deepEqual(r.open(), {method: 'rottie', rottieTerminalId: 'tab-1', created: false}, name);
    assert.equal(r.sleeps.length, 0, name);
  }
  const human = rig({lists: [ok([7])], reply: rottieReply({created: false})});
  assert.deepEqual(human.open(), {method: 'unknown', rottieTerminalId: 'tab-1', created: false}, '사람 화면뿐이면 소속을 모른다');
});

// e4c76ce8-4: 새로 붙은 화면이라는 것만으로는 새 탭의 화면이 아니다.
test('[153] 만드는 사이 사람이 따로 붙은 화면은 새 탭으로 세지 않고, 중계나 탭 셸의 자손이면 성공이다', () => {
  const human = rig({lists: [ok(), ok([12])]});
  assert.deepEqual(human.open(), {method: 'unknown', rottieTerminalId: 'tab-1'});
  assert.equal(human.creates.length, 1);
  assert.equal(rig({lists: [ok(), ok([12])], tree: {9: [10, 12]}}).open()?.method, 'rottie', '탭 셸의 자손');
  assert.equal(rig({lists: [ok(), ok([9])]}).open()?.method, 'rottie', '탭 셸 자신');
  assert.equal(rig({lists: [ok(), ok([12, link(13)])]}).open()?.method, 'rottie', '사람과 중계가 함께');
  assert.equal(rig({lists: [ok(), ok([12])], tree: new Error('ps 실패')}).open()?.method, 'unknown', '프로세스를 못 읽음');
  // 탭 셸 PID를 모르거나 1이면(모든 프로세스가 자손) 소속 근거로 쓰지 않는다.
  for (const pid of [undefined, null, 0, 1]) {
    const reply = {status: 0, stdout: JSON.stringify({ok: true, result: {terminal: {id: 'tab-1', pid}}})};
    assert.equal(rig({lists: [ok(), ok([12])], reply, tree: {[pid]: [12]}}).open()?.method, 'unknown', `탭 PID ${pid}`);
  }
});

// e4c76ce8-3: 조회 실패는 '화면 없음'이 아니다. 탭 번호를 버리면 다음 복구가 탭을 하나 더 연다.
test('[153] 마지막 조회가 실패하면 실패가 아니라 unknown이고 탭 번호를 남긴다', () => {
  const seen = Array.from({length: 16}, () => ok([7]));
  for (const [name, lists] of Object.entries({'마지막 한 번만 실패': [...seen, unread], '내내 실패': [ok(), unread]})) {
    const r = rig({lists});
    assert.deepEqual(r.open(), {method: 'unknown', rottieTerminalId: 'tab-1'}, name);
    assert.equal(r.creates.length, 1, name);
    assert.equal(total(r.sleeps), 6000, name);
  }
  assert.equal(rig({lists: [ok(), unread, ok()]}).open(), null, '끝에 확실히 비어 있으면 지금처럼 실패다');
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

test('[153] 격리 실제 tmux: 사람 화면은 전에 붙었든 만드는 사이 붙었든 unknown, 탭의 제어 client나 탭 셸의 자손이면 성공', {
  skip: !(process.env.KADAN_SOCKET ?? '').startsWith('kadan-test-')}, () => {
  const socket = process.env.KADAN_SOCKET, session = `kadan-tab-${process.pid}`;
  const tmux = (...args) => spawnSync('tmux', ['-L', socket, ...args], {encoding: 'utf8'});
  let human, control;
  try {
    assert.equal(tmux('new-session', '-d', '-s', session, '-x', '100', '-y', '30', 'cat').status, 0);
    // 로티가 탭을 만드는 사이 사람이 따로 붙는다. 탭 셸 PID는 이 화면과 무관한 프로세스다.
    const joining = shellPid => rig({spawnFn: () => {
      human = attachHuman('tmux', socket, `=${session}`);
      return {status: 0, stdout: JSON.stringify({ok: true, result: {terminal: {id: 'tab-1', pid: shellPid(human.child.pid)}}})};
    }});
    const real = rigged => { delete rigged.deps.tabPids; return rigged.open(session)?.method; };
    const clientCount = () => tmux('list-clients', '-t', `=${session}`, '-F', '#{client_pid}').stdout.trim().split('\n').filter(Boolean).length;
    assert.equal(real(joining(pid => pid)), 'rottie', '탭 셸(여기서는 화면을 띄운 프로세스)의 자손');
    human.kill();
    for (let i = 0; i < 250 && clientCount() > 0; i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    assert.equal(clientCount(), 0);
    assert.equal(real(joining(() => 999_999)), 'unknown', '만드는 사이 붙은 사람');
    const alone = rig({});
    assert.equal(alone.open(session)?.method, 'unknown', '전부터 붙어 있던 사람');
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

// ---- 이미 끝난 탭 건너뛰기(exec-b8e3db09 지적 1): 부르는 쪽이 멱등 키를 정해 준 때(kadan restore)만 ----
// states: 로티가 아는 탭의 상태. make(key): 그 키로 이미 만든 탭 ID, 없으면 새 탭을 만든다. 화면은 끝까지 붙지 않는다.
function skipRig({states, make, key = 'k-after-old', clients = ok()}) {
  const keys = [], shows = [];
  let made = 0;
  const reply = result => ({status: 0, stdout: JSON.stringify({ok: true, result})});
  const refuse = code => ({status: 3, stdout: JSON.stringify({ok: false, error: {code}})});
  const r = rig({lists: [clients], spawnFn: (bin, args) => {
    if (args[1] === 'show') {
      const id = args[args.indexOf('--terminal') + 1], state = states[id];
      shows.push(id);
      return state ? reply({terminal: {state}}) : refuse(id === 'gone' ? 'ROTTIE_TERMINAL_NOT_FOUND' : 'ROTTIE_TERMINAL_QUERY_FAILED');
    }
    assert.equal(args[1], 'create', '끝난 탭을 닫거나 지우지 않는다');
    keys.push(args[args.indexOf('--idempotency-key') + 1]);
    const id = make(keys.at(-1), keys.length);
    if (id === 'conflict') return refuse('ROTTIE_IDEMPOTENCY_CONFLICT');
    return reply({terminal: {id: id ?? `made-${++made}`, pid: 9}, created: !id});
  }});
  if (key) r.deps.idempotencyKey = key;
  return {...r, keys, shows, made: () => made};
}

test('끝난 탭 건너뛰기: 돌려받은 탭이 끝났거나 없다고 확인되면 그 탭 ID에서 정한 키로 새 탭을 하나만 만든다', () => {
  for (const id of ['dead', 'gone']) {
    const r = skipRig({states: {dead: 'exited'}, make: key => key === 'k-after-old' ? id : null});
    assert.equal(r.open(), null, '새 탭도 화면이 없으면 실패다');
    assert.deepEqual(r.keys, ['k-after-old', `kadan-kadan-r-1-after-${id}`]);
    assert.deepEqual([r.shows, r.made()], [[id], 1], '새로 만든 탭의 상태는 묻지 않고 더 만들지 않는다');
  }
});

test('끝난 탭 건너뛰기: 끝났다고 확인되지 않은 탭이면 새로 만들지 않는다', () => {
  for (const state of ['running', 'created', 'unknown', 'closed', undefined]) {
    const r = skipRig({states: {tab: state}, make: () => 'tab'});
    assert.equal(r.open(), null, String(state));
    assert.deepEqual([r.keys, r.shows], [['k-after-old'], ['tab']], String(state));
  }
});

test('끝난 탭 건너뛰기: 같은 탭이 되풀이되면 멈추고, 끝난 탭이 이어져도 8개까지만 건너뛴다', () => {
  const loop = skipRig({states: {a: 'exited', b: 'exited'}, make: (key, n) => n % 2 ? 'a' : 'b'});
  assert.equal(loop.open(), null);
  assert.deepEqual([loop.keys.length, loop.shows], [3, ['a', 'b']]);
  const states = Object.fromEntries(Array.from({length: 30}, (_, i) => [`t${i + 1}`, 'exited']));
  const chain = skipRig({states, make: (key, n) => `t${n}`});
  assert.equal(chain.open(), null);
  assert.deepEqual([chain.keys.length, chain.shows.length, chain.made()], [9, 8, 0]);
  const conflict = skipRig({states: {dead: 'exited'}, make: (key, n) => n === 1 ? 'dead' : 'conflict'});
  assert.equal(conflict.open(), null);
  assert.match(conflict.warnings.join('\n'), /ROTTIE_IDEMPOTENCY_CONFLICT/);
});

test('끝난 탭 건너뛰기: 세션에 다른 탭의 연결이 있어도 끝난 탭은 건너뛰고, 살아 있는 탭은 그대로 쓴다', () => {
  const clients = ok([link(11)]);
  const r = skipRig({states: {dead: 'exited', live: 'running'}, make: key => key === 'k-after-old' ? 'dead' : 'live', clients});
  assert.equal(r.open()?.rottieTerminalId, 'live');
  assert.deepEqual([r.shows, r.made(), total(r.sleeps)], [['dead', 'live'], 0, 0], '끝난 탭의 화면은 기다리지 않는다');
  const live = skipRig({states: {live: 'running'}, make: () => 'live', clients});
  assert.equal(live.open()?.rottieTerminalId, 'live');
  assert.deepEqual([live.keys.length, live.shows], [1, ['live']]);
});

test('끝난 탭 건너뛰기: 새로 만든 탭과 키를 정하지 않은 호출(attach·비서 탭)은 상태를 묻지 않는다', () => {
  const fresh = skipRig({states: {}, make: () => null});
  assert.equal(fresh.open(), null);
  const noKey = skipRig({states: {tab: 'exited'}, make: () => 'tab', key: null});
  assert.equal(noKey.open(), null);
  for (const r of [fresh, noKey]) assert.deepEqual([r.shows, r.keys.length], [[], 1]);
});
