import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {slotCommand} from '../src/review-slots.mjs';
import {CardStore} from '../src/card-store.mjs';
import {appendLedger, readLedger, readRecoveryLedger} from '../src/ledger.mjs';
import {recoveryLockPath, startDigest} from '../src/secretary-resume.mjs';
import {sessionName} from '../src/cli-basics.mjs';
import {Mailbox} from '../src/mailbox.mjs';

const env = {...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null'};
function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'user.name=Slot fixture', '-c', 'user.email=slot@example.test', ...args], {cwd, env, encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
// 시험마다 새 카단 폴더와 새 저장소. 실사용 카단 폴더·실제 저장소는 쓰지 않는다.
function fixture(name = 'app') {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-slot-')));
  const home = path.join(base, 'home'), repo = path.join(base, name);
  fs.mkdirSync(home); fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules\n');
  fs.writeFileSync(path.join(repo, 'package-lock.json'), '{"v":1}\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'first');
  return {base, home, repo, logs: []};
}
const run = (f, args, flags = {}, extra = {}) => slotCommand(args, flags, {home: f.home, env: {}, pollMs: 20, log: m => f.logs.push(m), ...extra});

test('빈 자리를 고르고 처음 쓸 때만 worktree를 만든다; 두 번째는 다른 자리', async () => {
  const f = fixture();
  const first = await run(f, ['acquire', f.repo], {for: 'card-a'});
  assert.equal(first.slot, 'slot-1');
  assert.equal(first.path, path.join(f.base, 'app-review-slots', 'slot-1'));
  assert.equal(first.created, true);
  assert.equal(first.sha, git(f.repo, 'rev-parse', 'HEAD'));
  assert.equal(git(first.path, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD'); // 분리된 HEAD
  const second = await run(f, ['acquire', f.repo], {for: 'card-b'});
  assert.equal(second.slot, 'slot-2');
  assert.equal(fs.existsSync(path.join(f.base, 'app-review-slots', 'slot-3')), false);
  // worktree 경로를 줘도 같은 자리 묶음을 쓴다.
  const third = await run(f, ['acquire', second.path], {for: 'card-c'});
  assert.equal(third.slot, 'slot-3');
});

test('모두 사용 중이면 --no-wait는 빌린 쪽 정보와 함께 실패하고, release 뒤에는 같은 자리를 다시 쓴다', async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.home, 'resource-limits.json'), JSON.stringify({reviewSlots: 1}));
  const first = await run(f, ['acquire', f.repo], {for: 'card-a', role: 'p-검수자'});
  await assert.rejects(run(f, ['acquire', f.repo], {for: 'card-b', 'no-wait': true}),
    e => e.exitCode === 3 && /slot-1: card-a \(p-검수자\)/.test(e.message));
  // 기다리기는 제한 시간 뒤 실패하고, 대기 중 누가 쥐었는지 알린다.
  // 시계를 손으로 돌린다: 제한 시간은 대기를 알린 뒤에야 지난다. 진짜 시계로 재면 컴퓨터가 바쁠 때 첫 확인 전에 이미 지나 있다.
  let clock = Date.now();
  const log = m => { f.logs.push(m); clock += 50; };
  await assert.rejects(run(f, ['acquire', f.repo], {for: 'card-b', 'wait-timeout': '0.05'}, {now: () => clock, log}),
    e => e.exitCode === 3);
  assert.equal(f.logs.length, 1);
  assert.match(f.logs[0], /대기: 검수 자리 모두 사용 중 — slot-1: card-a/);
  const released = run(f, ['release', first.path]);
  assert.equal((await released).released[0].slot, 'slot-1');
  const again = await run(f, ['acquire', f.repo], {for: 'card-b'});
  assert.equal(again.slot, 'slot-1');
  assert.equal(again.created, false);
  // --for로도 돌려준다.
  assert.equal((await run(f, ['release'], {for: 'card-b'})).released.length, 1);
});

test('기다리는 동안 자리가 비면 그 자리를 받는다', async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.home, 'resource-limits.json'), JSON.stringify({reviewSlots: 1}));
  const first = await run(f, ['acquire', f.repo], {for: 'card-a'});
  const waiting = run(f, ['acquire', f.repo], {for: 'card-b'});
  setTimeout(() => run(f, ['release', first.path]), 60);
  assert.equal((await waiting).slot, 'slot-1');
});

test('--ref로 요청한 커밋을 분리 체크아웃한다', async () => {
  const f = fixture();
  const old = git(f.repo, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(f.repo, 'b.txt'), 'b'); git(f.repo, 'add', '.'); git(f.repo, 'commit', '-q', '-m', 'second');
  const got = await run(f, ['acquire', f.repo], {for: 'card-a', ref: old});
  assert.equal(git(got.path, 'rev-parse', 'HEAD'), old);
  await run(f, ['release', got.path]);
  const next = await run(f, ['acquire', f.repo], {for: 'card-b', ref: 'main'});
  assert.equal(next.slot, 'slot-1');
  assert.equal(git(next.path, 'rev-parse', 'HEAD'), git(f.repo, 'rev-parse', 'main'));
});

test('커밋 안 된 변경이 있는 자리는 다시 쓰지 않는다', async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.home, 'resource-limits.json'), JSON.stringify({reviewSlots: 1}));
  const got = await run(f, ['acquire', f.repo], {for: 'card-a'});
  fs.writeFileSync(path.join(got.path, 'stray.txt'), 'x');
  const released = await run(f, ['release', got.path]);
  assert.match(released.released[0].warning, /커밋 안 된 변경/);
  await assert.rejects(run(f, ['acquire', f.repo], {for: 'card-b', 'no-wait': true}),
    e => /커밋 안 된 변경이 있어 다시 쓰지 않음/.test(e.message) && /stray\.txt/.test(e.message));
  // 거부한 자리에는 임차가 남지 않는다.
  assert.equal(fs.readdirSync(path.join(f.home, 'review-slots')).flatMap(d => fs.readdirSync(path.join(f.home, 'review-slots', d))).some(n => n.endsWith('.lease.json')), false);
});

test('버려진 임차(세션 없음·너무 오래됨)는 회수하고 그렇다고 알린다', async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.home, 'resource-limits.json'), JSON.stringify({reviewSlots: 1, leaseMaxHours: 1}));
  const sessions = new Map([['kadan-p-검수자', 42]]);
  const floor = {alive: s => sessions.has(s), pid: s => sessions.get(s)};
  const extra = {floor, sessionName: role => `kadan-${role}`};
  await run(f, ['acquire', f.repo], {for: 'card-a', role: 'p-검수자'}, extra);
  await assert.rejects(run(f, ['acquire', f.repo], {for: 'card-b', 'no-wait': true}, extra), e => e.exitCode === 3);
  sessions.delete('kadan-p-검수자');
  const status = await run(f, ['status', f.repo], {}, extra);
  assert.match(status.pools[0].slots[0].reclaimable, /세션 없음/);
  const got = await run(f, ['acquire', f.repo], {for: 'card-b', 'no-wait': true}, extra);
  assert.equal(got.slot, 'slot-1');
  assert.deepEqual(got.reclaimed.map(r => [r.holder, r.reason]), [['card-a', '세션 없음(kadan-p-검수자)']]);
  // 역할 밖에서 빌린 임차는 나이로만 판단한다.
  const later = () => Date.now() + 2 * 3600_000;
  const aged = await run(f, ['acquire', f.repo], {for: 'card-c', 'no-wait': true}, {now: later});
  assert.deepEqual(aged.reclaimed.map(r => r.reason), ['1시간 초과']);
});

// 다시 띄운 역할의 임차(12-28 F05). 격리 홈의 실제 원장에 start·stop을 쓰고 세션 PID만 가짜로 준다.
// restartOf는 restart.mjs처럼 전체 읽기(readLedger)로 읽은 마지막 start의 지문이다. 좁은 읽기의 지문과 다르면 시험이 실패한다.
function roleWorld(f, {slots = 2, hours = 12} = {}) {
  fs.writeFileSync(path.join(f.home, 'resource-limits.json'), JSON.stringify({reviewSlots: slots, leaseMaxHours: hours}));
  const sessions = new Map();
  const floor = {alive: s => sessions.has(s), pid: s => sessions.get(s) ?? null};
  const of = role => ({role, session: `kadan-${role}`});
  const world = {
    home: f.home, sessions, extra: {floor, sessionName: role => `kadan-${role}`},
    digest: role => startDigest(readLedger(f.home).findLast(e => e.kind === 'start' && e.role === role)),
    start(role, pid, extra = {}) {
      sessions.set(`kadan-${role}`, String(pid));
      appendLedger({kind: 'start', floor: 'tmux', ...of(role), by: '사람', cmd: 'claude --model fixture', panePid: String(pid), ...extra}, f.home);
    },
    // 살아 있는 세션에 kadan start를 다시 친 기록: 명령이 없고 PID가 그대로다.
    retype(role) { world.start(role, sessions.get(`kadan-${role}`), {cmd: undefined, reused: true}); },
    stop(role, extra = {}) {
      sessions.delete(`kadan-${role}`);
      appendLedger({kind: 'stop', ...of(role), by: '사람', ...extra}, f.home);
    },
    restart(role, pid, extra = {}) {
      const restartOf = world.digest(role);
      world.stop(role, {restart: true});
      world.start(role, pid, {restartOf, ...extra});
    },
    acquire: (name, flags = {}) => run(f, ['acquire', f.repo], {for: name, 'no-wait': true, ...flags}, world.extra),
    slots: async (more = {}) => (await run(f, ['status', f.repo], {}, {...world.extra, ...more})).pools[0].slots,
  };
  return world;
}

test('kadan restart로 다시 띄운 역할의 임차는 회수하지 않고 다른 빈 자리를 준다; 빈 자리가 없으면 모두 사용 중', async () => {
  const f = fixture(), w = roleWorld(f);
  w.start('r-검수자', 41);
  const mine = await w.acquire('card-a', {role: 'r-검수자'});
  w.restart('r-검수자', 42);
  const other = await w.acquire('card-b');
  assert.deepEqual([other.slot, other.reclaimed], ['slot-2', undefined]);
  assert.equal('reclaimable' in (await w.slots())[0], false);
  await assert.rejects(w.acquire('card-c'), e => e.exitCode === 3 && /검수 자리 모두 사용 중/.test(e.message));
  assert.equal((await w.slots())[0].for, 'card-a');
  assert.equal(git(mine.path, 'rev-parse', 'HEAD'), mine.sha);
});

test('restart를 두 번 거쳐도, 사이에 살아 있는 세션에 start를 다시 쳐도 임차가 이어진다', async () => {
  const f = fixture(), w = roleWorld(f, {slots: 1});
  w.start('r-검수자', 41);
  await w.acquire('card-a', {role: 'r-검수자'});
  w.restart('r-검수자', 42);
  w.retype('r-검수자'); // 다음 restartOf는 이 기록의 지문이다(restart.mjs는 마지막 start의 지문을 적는다)
  assert.equal('reclaimable' in (await w.slots())[0], false);
  w.restart('r-검수자', 43);
  await assert.rejects(w.acquire('card-b'), e => e.exitCode === 3);
  assert.equal('reclaimable' in (await w.slots())[0], false);
});

test('빌리기 전에 이미 다시 띄운 세대, 빌린 뒤 start를 다시 친 세대도 restart로 이어진다', async () => {
  const f = fixture(), w = roleWorld(f, {slots: 1});
  w.start('r-검수자', 41);
  w.restart('r-검수자', 42);
  await w.acquire('card-a', {role: 'r-검수자'});
  w.retype('r-검수자');
  w.restart('r-검수자', 43);
  await assert.rejects(w.acquire('card-b'), e => e.exitCode === 3);
});

test('다시 띄운 검수자는 자기 자리를 돌려주고 다시 빌릴 수 있다', async () => {
  const f = fixture(), w = roleWorld(f, {slots: 1});
  w.start('r-검수자', 41);
  const mine = await w.acquire('card-a', {role: 'r-검수자'});
  w.restart('r-검수자', 42);
  await assert.rejects(w.acquire('card-b'), e => e.exitCode === 3);
  const released = await run(f, ['release', mine.path], {}, w.extra);
  assert.deepEqual(released.released.map(r => [r.slot, r.for]), [['slot-1', 'card-a']]);
  const again = await w.acquire('card-a2', {role: 'r-검수자'});
  assert.deepEqual([again.slot, again.reclaimed], ['slot-1', undefined]);
  w.restart('r-검수자', 43);
  await assert.rejects(w.acquire('card-b'), e => e.exitCode === 3);
});

// 이어지지 않은 세대는 예전처럼 회수한다. after는 card-a가 PID 41로 빌린 뒤 일어난 일이다.
const PID_CHANGED = '세션 PID 바뀜(kadan-r-검수자)';
const RECLAIMED = [
  ['세션 없음', w => w.stop('r-검수자'), '세션 없음(kadan-r-검수자)'],
  ['restart로 다시 띄운 뒤 세션 없음', w => { w.restart('r-검수자', 42); w.stop('r-검수자'); }, '세션 없음(kadan-r-검수자)'],
  ['stop 뒤 새 start', w => { w.stop('r-검수자'); w.start('r-검수자', 42); }, PID_CHANGED],
  ['stop 기록 없이 새 start', w => w.start('r-검수자', 42), PID_CHANGED],
  ['stop 뒤 다시 연 세션(reopenOf)', w => {
    const reopenOf = w.digest('r-검수자');
    w.stop('r-검수자');
    w.start('r-검수자', 42, {reopenOf});
  }, PID_CHANGED],
  ['restart 뒤 stop하고 다시 연 세션', w => {
    w.restart('r-검수자', 42);
    const reopenOf = w.digest('r-검수자');
    w.stop('r-검수자');
    w.start('r-검수자', 43, {reopenOf});
  }, PID_CHANGED],
  ['새 start 뒤의 restart(사이가 끊김)', w => {
    w.stop('r-검수자');
    w.start('r-검수자', 42);
    w.restart('r-검수자', 43);
  }, PID_CHANGED],
  ['끊긴 뒤 restart로 옛 PID가 다시 쓰임', w => {
    w.stop('r-검수자');
    w.start('r-검수자', 42);
    w.restart('r-검수자', 41);
    w.restart('r-검수자', 43);
  }, PID_CHANGED],
  ['restartOf가 다른 역할의 start', w => {
    w.start('r-다른이', 90);
    const restartOf = w.digest('r-다른이');
    w.stop('r-검수자');
    w.start('r-검수자', 42, {restartOf});
  }, PID_CHANGED],
  ['다른 역할이 이 역할의 start를 restartOf로 적음', w => {
    const restartOf = w.digest('r-검수자');
    w.start('r-다른이', 42, {restartOf});
    w.sessions.set('kadan-r-검수자', '42');
  }, PID_CHANGED],
  ['restartOf가 바로 앞이 아닌 더 옛 start', w => {
    const restartOf = w.digest('r-검수자');
    w.stop('r-검수자');
    w.start('r-검수자', 42);
    w.stop('r-검수자');
    w.start('r-검수자', 43, {restartOf});
  }, PID_CHANGED],
  ['restart된 PID의 세션은 살아 있는데 원장에는 stop이 기록됨', w => {
    w.restart('r-검수자', 42);
    w.stop('r-검수자');
    w.sessions.set('kadan-r-검수자', '42');
  }, PID_CHANGED],
  ['지금 PID가 원장의 마지막 세대와 다름', w => { w.restart('r-검수자', 42); w.sessions.set('kadan-r-검수자', '77'); }, PID_CHANGED],
  ['원장을 읽지 못함', (w, f) => {
    w.restart('r-검수자', 42);
    for (const name of fs.readdirSync(f.home).filter(n => n.startsWith('kadan.sqlite'))) fs.writeFileSync(path.join(f.home, name), 'broken');
  }, PID_CHANGED],
];
for (const [name, after, reason] of RECLAIMED) {
  test(`이어지지 않은 임차는 예전처럼 회수한다: ${name}`, async () => {
    const f = fixture(), w = roleWorld(f, {slots: 1});
    w.start('r-검수자', 41);
    await w.acquire('card-a', {role: 'r-검수자'});
    after(w, f);
    assert.equal((await w.slots())[0].reclaimable, reason);
    const got = await w.acquire('card-b');
    assert.deepEqual([got.slot, got.reclaimed.map(r => [r.holder, r.reason])], ['slot-1', [['card-a', reason]]]);
  });
}

test('원장이 없으면 PID가 바뀐 임차를 예전처럼 회수한다', async () => {
  const f = fixture(), w = roleWorld(f, {slots: 1});
  w.sessions.set('kadan-r-검수자', '41');
  await w.acquire('card-a', {role: 'r-검수자'});
  w.sessions.set('kadan-r-검수자', '42');
  assert.equal(fs.existsSync(path.join(f.home, 'kadan.sqlite')), false);
  assert.deepEqual((await w.acquire('card-b')).reclaimed.map(r => r.reason), [PID_CHANGED]);
});

test('restart로 이어진 임차도 시간 상한을 넘으면 회수한다', async () => {
  const f = fixture(), w = roleWorld(f, {slots: 1, hours: 1});
  w.start('r-검수자', 41);
  await w.acquire('card-a', {role: 'r-검수자'});
  w.restart('r-검수자', 42);
  const later = {now: () => Date.now() + 2 * 3600_000};
  assert.equal((await w.slots(later))[0].reclaimable, '1시간 초과');
  const got = await run(f, ['acquire', f.repo], {for: 'card-b', 'no-wait': true}, {...w.extra, ...later});
  assert.deepEqual(got.reclaimed.map(r => r.reason), ['1시간 초과']);
});

// ---- 재시작·복원 도중과 재시작 실패 뒤 다시 열기(KDN-TODO-1089) ----
const lockDir = f => path.join(f.home, 'recovery', `role-${startDigest('kadan-r-검수자')}.lock`);
const hold = f => fs.mkdirSync(lockDir(f), {recursive: true});
const letGo = f => fs.rmdirSync(lockDir(f));
async function lent(options = {}, forKey = 'card-a') {
  const f = fixture(), w = roleWorld(f, {slots: 1, ...options});
  w.start('r-검수자', 41);
  await w.acquire(forKey, {role: 'r-검수자'});
  return {f, w};
}
// 재시작이 옛 세션을 끄고 새 세션을 못 만든 상태, 그리고 kadan wake가 같은 대화로 다시 연 상태(reopen.mjs가 남기는 칸).
const failRestart = (w, more = {}) => w.stop('r-검수자', {restart: true, conversation: 'conv-1',
  conversationStart: w.digest('r-검수자'), pendingTasks: ['card-a'], ...more});
const wake = (w, pid = 42, more = {}) => {
  const stop = readLedger(w.home).findLast(e => e.kind === 'stop');
  w.start('r-검수자', pid, {reopenOf: w.digest('r-검수자'), reopenStopAt: stop.t, reopenConversation: 'conv-1', ...more});
};

test('재시작이 잠금을 쥔 동안에는 세션이 없거나 PID가 바뀌어도 회수하지 않고, 풀린 뒤 이어졌으면 그대로 둔다', async () => {
  const {f, w} = await lent();
  hold(f);
  failRestart(w); // 옛 세션이 꺼지고 새 세션은 아직 없다
  assert.equal('reclaimable' in (await w.slots())[0], false, '세션 없음 구간');
  await assert.rejects(w.acquire('card-b'), e => e.exitCode === 3);
  w.sessions.set('kadan-r-검수자', '42'); // 새 세션은 떴고 start 기록은 아직이다
  assert.equal('reclaimable' in (await w.slots())[0], false, 'start 기록 전 구간');
  await assert.rejects(w.acquire('card-b'), e => e.exitCode === 3);
  w.start('r-검수자', 42, {restartOf: w.digest('r-검수자')});
  letGo(f);
  assert.equal('reclaimable' in (await w.slots())[0], false, '이어진 세대');
});

test('잠금이 풀렸는데 세션이 끝내 없으면 회수하고, 다른 역할의 잠금은 막지 않는다', async () => {
  const {f, w} = await lent();
  hold(f); failRestart(w); letGo(f);
  fs.mkdirSync(path.join(f.home, 'recovery', `role-${startDigest('kadan-r-다른이')}.lock`));
  assert.equal((await w.slots())[0].reclaimable, '세션 없음(kadan-r-검수자)');
  assert.deepEqual((await w.acquire('card-b')).reclaimed.map(r => r.reason), ['세션 없음(kadan-r-검수자)']);
});

test('잠금이 남아 있어도 시간 상한은 그대로 적용한다', async () => {
  const {f, w} = await lent({hours: 1});
  hold(f); failRestart(w);
  assert.equal((await w.slots({now: () => Date.now() + 2 * 3600_000}))[0].reclaimable, '1시간 초과');
});

test('다른 임차 때문에 원장을 읽는 사이 재시작이 끝나 잠금이 풀려도, 그 바퀴에는 회수하지 않는다', async () => {
  const f = fixture(), w = roleWorld(f, {slots: 2});
  w.start('r-다른이', 90);
  await w.acquire('card-z', {role: 'r-다른이'});
  w.start('r-검수자', 41);
  await w.acquire('card-a', {role: 'r-검수자'});
  w.restart('r-다른이', 91); // slot-1이 이 바퀴의 원장 읽기를 일으킨다
  hold(f); failRestart(w); w.sessions.set('kadan-r-검수자', '42');
  let reads = 0;
  w.extra.readGenerations = home => {
    const rows = readRecoveryLedger(home, ['start', 'stop']);
    if (++reads === 1) { w.start('r-검수자', 42, {restartOf: w.digest('r-검수자')}); letGo(f); }
    return rows;
  };
  const free = async () => (await w.slots()).map(slot => 'reclaimable' in slot);
  assert.deepEqual([await free(), reads], [[false, false], 1]);
  assert.deepEqual(await free(), [false, false], '다음 바퀴');
});

test('잠금 조회는 recovery 폴더를 만들지 않고, 재시작이 쓰는 잠금과 같은 경로를 본다', async () => {
  const {f, w} = await lent();
  w.stop('r-검수자');
  await w.slots();
  assert.equal(fs.existsSync(path.join(f.home, 'recovery')), false);
  const {recoveryLockFile} = await import('../src/lifecycle-tail.mjs');
  assert.equal(recoveryLockFile(f.home, 'kadan-r-검수자'), lockDir(f));
  assert.equal(recoveryLockPath(f.home, 'kadan-r-검수자'), lockDir(f));
});

// 재시작 실패 뒤 wake: 같은 대화이고 임차한 카드가 그 재시작의 미완료 카드일 때만 잇는다(감독 결정 2026-12-30).
for (const [name, forKey, stopMore] of [
  ['카드 id', 'card-a', {}],
  ['저장소/카드 id로 적힌 미완료 카드', 'card-a', {pendingTasks: ['app/card-a']}],
  ['비교용 자리(-before)', 'card-a-before', {}],
  ['저장소까지 적은 임차', 'app/card-a', {pendingTasks: ['app/card-a']}],
  ['미완료 카드 칸 없이 forcedTasks', 'card-a', {pendingTasks: undefined, forcedTasks: ['card-a']}],
  ['역할 이름으로 빌린 자리', 'r-검수자', {pendingTasks: undefined}],
]) test(`재시작 실패 뒤 wake로 이은 임차는 회수하지 않는다: ${name}`, async () => {
  const {w} = await lent({}, forKey);
  failRestart(w, stopMore);
  wake(w);
  assert.equal('reclaimable' in (await w.slots())[0], false);
  await assert.rejects(w.acquire('card-b'), e => e.exitCode === 3);
  w.restart('r-검수자', 43);
  assert.equal('reclaimable' in (await w.slots())[0], false, '그 뒤 restart');
});
for (const [name, after, forKey] of [
  ['일반 stop 뒤 wake', w => { failRestart(w, {restart: undefined}); wake(w); }],
  ['다른 대화', w => { failRestart(w); wake(w, 42, {reopenConversation: 'conv-2'}); }],
  ['stop에 대화 번호 없음', w => { failRestart(w, {conversation: undefined}); wake(w, 42, {reopenConversation: undefined}); }],
  ['다른 카드', w => { failRestart(w, {pendingTasks: ['card-z']}); wake(w); }],
  ['미완료 카드 없음', w => { failRestart(w, {pendingTasks: undefined}); wake(w); }],
  ['다른 저장소의 같은 카드 id', w => { failRestart(w, {pendingTasks: ['other/card-a']}); wake(w); }, 'app/card-a'],
  ['저장소를 적은 임차와 짧은 미완료 카드', w => { failRestart(w); wake(w); }, 'app/card-a'],
  ['다른 역할 이름으로 빌린 자리', w => { failRestart(w, {pendingTasks: undefined}); wake(w); }, 'r-다른이'],
  ['reopenOf가 바로 앞 start가 아님', w => { failRestart(w); wake(w, 42, {reopenOf: 'x'}); }],
  ['다른 stop을 가리키는 reopenStopAt', w => { failRestart(w); wake(w, 42, {reopenStopAt: '2020-01-01T00:00:00.000Z'}); }],
  ['stop의 대화가 다른 세대의 것', w => { failRestart(w, {conversationStart: 'x'}); wake(w); }],
  ['재시작 실패 뒤 다시 stop하고 wake', w => { failRestart(w); w.stop('r-검수자', {conversation: 'conv-1'}); wake(w); }],
  ['재시작 실패 뒤 새 start', w => { failRestart(w); w.start('r-검수자', 42); }],
]) test(`재시작 실패 뒤에도 이어지지 않은 임차는 회수한다: ${name}`, async () => {
  const {w} = await lent({}, forKey);
  after(w);
  assert.equal((await w.slots())[0].reclaimable, PID_CHANGED);
  assert.deepEqual((await w.acquire('card-b')).reclaimed.map(r => r.reason), [PID_CHANGED]);
});

// 세대 원장(start·stop)은 한 바퀴에 많아야 한 번 읽는다(KDN-TODO-1087). 자리 넷을 역할 넷이 하나씩 빌린다.
async function fourRoles(f, onRead = () => {}) {
  const w = roleWorld(f, {slots: 4});
  for (const n of [1, 2, 3, 4]) { w.start(`r-${n}`, 40 + n); await w.acquire(`card-${n}`, {role: `r-${n}`}); }
  const seen = {reads: 0};
  w.extra.readGenerations = home => {
    seen.reads++;
    const rows = readRecoveryLedger(home, ['start', 'stop']);
    onRead(w, seen.reads); // 원장을 읽은 바로 뒤에 일어난 일
    return rows;
  };
  const during = async work => { seen.reads = 0; const result = await work(); return [seen.reads, result]; };
  return {w, during};
}
const restartAll = w => { for (const n of [1, 2, 3, 4]) w.restart(`r-${n}`, 50 + n); };
const busy = e => e.exitCode === 3;

test('PID가 바뀐 임차가 없으면 세대 원장을 읽지 않고, 넷이 바뀌어도 status·acquire 한 바퀴에 한 번만 읽는다', async () => {
  const f = fixture(), {w, during} = await fourRoles(f);
  assert.equal((await during(() => w.slots()))[0], 0);
  assert.equal((await during(() => assert.rejects(w.acquire('card-x'), busy)))[0], 0);
  restartAll(w);
  const [reads, slots] = await during(() => w.slots());
  assert.deepEqual([reads, slots.map(s => 'reclaimable' in s)], [1, [false, false, false, false]]);
  assert.equal((await during(() => assert.rejects(w.acquire('card-x'), busy)))[0], 1);
  // 경로 반납: 자기 자리는 읽지 않고, 남의 자리는 한 번 읽는다.
  const dir = slots[1].path;
  assert.equal((await during(() => assert.rejects(run(f, ['release', dir], {role: 'r-1'}, w.extra), /반납하지 않음/)))[0], 1);
  assert.equal((await during(() => run(f, ['deps', dir], {cmd: 'true'}, w.extra)))[0], 0);
  assert.equal((await during(() => run(f, ['release', dir], {role: 'r-2'}, w.extra)))[0], 0);
  assert.equal((await during(() => run(f, ['release'], {for: 'card-3', role: 'r-1'}, w.extra)))[0], 0);
});

test('세대 원장을 읽지 못해도 한 바퀴에 다시 읽지 않고, 예전처럼 회수할 수 있다고 본다', async () => {
  const f = fixture(), {w, during} = await fourRoles(f, () => { throw new Error('시험: 읽기 실패'); });
  restartAll(w);
  const [reads, slots] = await during(() => w.slots());
  assert.deepEqual([reads, slots.map(s => s.reclaimable)], [1, [1, 2, 3, 4].map(n => `세션 PID 바뀜(kadan-r-${n})`)]);
});

test('기다리는 acquire는 바퀴마다 원장을 새로 읽는다', async () => {
  const f = fixture(), {w, during} = await fourRoles(f, (world, reads) => { if (reads === 2) world.stop('r-1'); });
  restartAll(w);
  const [reads, got] = await during(() => run(f, ['acquire', f.repo], {for: 'card-x'}, w.extra));
  assert.deepEqual([reads, got.slot, got.reclaimed.map(r => r.reason)], [2, 'slot-1', ['세션 없음(kadan-r-1)']]);
});

test('원장을 읽은 뒤 같은 바퀴에서 다른 역할이 restart를 마쳐도 그 임차를 버려진 것으로 보지 않는다', async () => {
  const f = fixture(), {w, during} = await fourRoles(f, (world, reads) => { if (reads === 1) world.restart('r-3', 53); });
  w.restart('r-1', 51);
  assert.equal((await during(() => assert.rejects(w.acquire('card-x'), busy)))[0], 1);
  assert.deepEqual((await w.slots()).map(s => s.for), ['card-1', 'card-2', 'card-3', 'card-4']);
});

// 경로 반납의 소유자 확인(KDN-TODO-1088). 앞 검수자(r-앞)의 자리가 회수돼 새 검수자(r-새)가 빌린 상태에서 시작한다.
const leaseFiles = f => fs.readdirSync(path.join(f.home, 'review-slots'), {recursive: true})
  .filter(n => n.endsWith('.lease.json')).map(n => path.join(f.home, 'review-slots', n)).sort();
const leaseBytes = f => leaseFiles(f).map(file => fs.readFileSync(file, 'utf8'));
async function takenOver(f) {
  const w = roleWorld(f, {slots: 1});
  w.start('r-앞', 41);
  const old = await w.acquire('card-a', {role: 'r-앞'});
  w.stop('r-앞');
  w.start('r-새', 51);
  const now = await w.acquire('card-b', {role: 'r-새'});
  assert.deepEqual([now.path, now.reclaimed.length], [old.path, 1]);
  w.start('r-앞', 42); // 앞 검수자가 나중에 돌아와 옛 경로로 반납한다
  return {w, path: old.path};
}
const refused = slot => e => {
  assert.match(e.message, new RegExp(`^다른 역할이 빌린 자리라 반납하지 않음: ${slot}: card-b \\(r-새\\) \\d+분\\. `));
  assert.match(e.message, /kadan slot status/);
  assert.match(e.message, /kadan slot release --for <카드\|역할>/);
  assert.equal(e.message.includes('\n'), false);
  return true;
};

for (const [name, flags, env] of [['KADAN_ROLE', {}, {KADAN_ROLE: 'r-앞'}], ['--role', {role: 'r-앞'}, {}],
  ['--role이 KADAN_ROLE보다 먼저다', {role: 'r-앞'}, {KADAN_ROLE: 'r-새'}], ['경로와 --for를 같이 준 경우', {role: 'r-앞', for: 'card-a'}, {}]]) {
  test(`회수돼 다른 역할이 빌린 자리는 앞 역할이 경로로 반납하지 못한다: ${name}`, async () => {
    const f = fixture(), {w, path: dir} = await takenOver(f);
    const before = leaseBytes(f), head = git(dir, 'rev-parse', 'HEAD');
    await assert.rejects(run(f, ['release', dir], flags, {...w.extra, env}), refused('slot-1'));
    assert.deepEqual(leaseBytes(f), before);
    assert.equal(git(dir, 'rev-parse', 'HEAD'), head);
    assert.deepEqual((await w.slots()).map(s => [s.for, s.role, 'reclaimable' in s]), [['card-b', 'r-새', false]]);
  });
}

test('빌린 역할이 kadan restart로 이어진 뒤에도 남의 경로 반납은 거절하고, 자기 반납은 된다', async () => {
  const f = fixture(), {w, path: dir} = await takenOver(f);
  w.restart('r-새', 52);
  const before = leaseBytes(f);
  await assert.rejects(run(f, ['release', dir], {}, {...w.extra, env: {KADAN_ROLE: 'r-앞'}}), refused('slot-1'));
  assert.deepEqual(leaseBytes(f), before);
  const mine = await run(f, ['release', dir], {}, {...w.extra, env: {KADAN_ROLE: 'r-새'}});
  assert.deepEqual(mine.released.map(r => [r.slot, r.for]), [['slot-1', 'card-b']]);
  assert.deepEqual(leaseFiles(f), []);
});

// 거절하지 않는 경우는 예전 그대로 풀린다. 모두 r-새가 card-b로 빌린 자리다.
const old = {env: {KADAN_ROLE: 'r-앞'}};
const RELEASED = [
  ['자기 자리', () => [{}, {env: {KADAN_ROLE: 'r-새'}}]],
  ['표기만 다른 같은 역할(세션 이름이 같다)', () => [{role: ' r-새 '}, {}]],
  ['--for 반납(감독이 대신)', () => [{for: 'card-b'}, old, null]],
  ['역할 밖 호출', () => [{}, {env: {}}]],
  ['KADAN_ROLE이 빈 값', () => [{}, {env: {KADAN_ROLE: ''}}]],
  ['빌린 세션 없음', w => { w.stop('r-새'); return [{}, old]; }],
  ['빌린 세션이 restart 아닌 새 세대', w => { w.stop('r-새'); w.start('r-새', 60); return [{}, old]; }],
  ['시간 초과', () => [{}, {...old, now: () => Date.now() + 13 * 3600_000}]],
];
for (const [name, how] of RELEASED) {
  test(`경로 반납의 소유자 확인에 걸리지 않고 풀린다: ${name}`, async () => {
    const f = fixture(), {w, path: dir} = await takenOver(f);
    const [flags, extra, target = dir] = how(w);
    const got = await run(f, target ? ['release', target] : ['release'], flags, {...w.extra, sessionName, ...extra});
    assert.deepEqual(got.released.map(r => [r.slot, r.for]), [['slot-1', 'card-b']]);
    assert.deepEqual(leaseFiles(f), []);
  });
}

// 회수 알림(KDN-TODO-070): 앞서 빌린 역할이 살아 있거나 나중에 돌아와도 자리가 바뀐 것을 우편함에서 안다.
// 저장은 cli.mjs와 같은 길(진짜 Mailbox, 격리 홈)로 하고, 세션에 키를 넣는 함수는 부르면 실패하게 둔다.
const mails = f => readLedger(f.home).filter(e => e.kind === 'send');
function mailWorld(f, options) {
  const w = roleWorld(f, options);
  w.extra.floor.send = () => { throw new Error('시험: 세션에 키를 넣으면 안 된다'); };
  w.extra.storeMail = ({role, message}) => new Mailbox(f.home, role).sendUnlinked({by: 'r-새', message});
  return w;
}
const RECLAIMS = [
  ['시간이 지난 살아 있는 역할', /12시간 초과/, () => ({now: () => Date.now() + 13 * 3600_000})],
  ['세션이 사라진 역할', /세션 없음\(kadan-r-앞\)/, w => { w.stop('r-앞'); return {}; }],
  ['꺼졌다가 다시 열려 PID가 바뀐 역할', /세션 PID 바뀜\(kadan-r-앞\)/, w => { w.stop('r-앞'); w.start('r-앞', 42); return {}; }],
];
for (const [name, reason, how] of RECLAIMS) {
  test(`자리를 회수하면 앞서 빌린 역할의 우편함에 한 통만 저장한다: ${name}`, async () => {
    const f = fixture(), w = mailWorld(f, {slots: 1});
    w.start('r-앞', 41); w.start('r-새', 51);
    const old = await w.acquire('card-a', {role: 'r-앞'});
    assert.deepEqual(mails(f), [], '빌리기만 하면 우편은 없다');
    const extra = {...w.extra, ...how(w)};
    const now = await run(f, ['acquire', f.repo], {for: 'card-b', role: 'r-새', 'no-wait': true}, extra);
    assert.deepEqual([now.path, now.reclaimed.length], [old.path, 1]);
    const [mail, ...rest] = mails(f);
    assert.deepEqual(rest, []);
    assert.deepEqual([mail.role, mail.by, mail.transport, mail.keyDelivery, mail.taskId], ['r-앞', 'r-새', 'mailbox', undefined, undefined]);
    const [letter] = new Mailbox(f.home, 'r-앞').list();
    const {body} = new Mailbox(f.home, 'r-앞').read(letter.mailId);
    assert.match(body, reason);
    for (const part of ['card-a', old.path, old.sha, `kadan slot acquire '${f.repo}' --for 'card-a' --ref ${old.sha}`]) assert.ok(body.includes(part), part);
    // 새로 빌린 쪽이 그대로 쓰는 동안 다시 빌리려 해도 우편은 늘지 않는다.
    await assert.rejects(w.acquire('card-c', {role: 'r-새'}), e => e.exitCode === 3);
    assert.equal(mails(f).length, 1);
  });
}

test('회수 알림의 다시 빌리기 명령은 공백·$·따옴표가 든 경로와 이름도 그대로 넘긴다', async () => {
  const f = fixture("내 앱 $HOME it's"), w = mailWorld(f, {slots: 1}), held = "card a; $(echo x) 'b'";
  w.start('r-앞', 41);
  const old = await w.acquire(held, {role: 'r-앞'});
  w.stop('r-앞');
  await w.acquire('card-b', {role: 'r-새'});
  const {body} = new Mailbox(f.home, 'r-앞').read(mails(f)[0].mailId);
  const command = body.split('다시 빌립니다: ')[1].split('\n')[0];
  // 우편에서 복사해 셸에 붙인 것과 같게 돌리되, kadan은 받은 인자만 찍는 가짜 함수다.
  const shell = spawnSync('/bin/sh', ['-c', `kadan() { printf '%s\\n' "$@"; }\n${command}`], {encoding: 'utf8', env});
  assert.equal(shell.status, 0, shell.stderr);
  assert.deepEqual(shell.stdout.trimEnd().split('\n'), ['slot', 'acquire', f.repo, '--for', held, '--ref', old.sha]);
});

test('회수 알림을 보내지 않는 경우: 같은 역할이 자기 임차를 다시 빌림, 역할 없이 빌린 임차, restart로 이어진 임차', async () => {
  const f = fixture(), w = mailWorld(f, {slots: 1});
  const later = {...w.extra, now: () => Date.now() + 13 * 3600_000};
  const take = (name, flags, extra = w.extra) => run(f, ['acquire', f.repo], {for: name, 'no-wait': true, ...flags}, extra);
  w.start('r-앞', 41);
  await take('card-a', {role: 'r-앞'});
  assert.equal((await take('card-a2', {role: ' r-앞 '}, later)).reclaimed.length, 1);
  w.restart('r-앞', 42);
  await assert.rejects(take('card-b', {role: 'r-새'}), e => e.exitCode === 3);
  await run(f, ['release'], {for: 'card-a2'}, w.extra);
  await take('card-c', {});
  assert.equal((await take('card-d', {role: 'r-새'}, later)).reclaimed.length, 1);
  assert.deepEqual(mails(f), []);
});

test('회수한 자리가 더러워 빌리지 못해도 앞서 빌린 역할에게는 한 번 알린다', async () => {
  const f = fixture(), w = mailWorld(f, {slots: 1});
  w.start('r-앞', 41);
  const old = await w.acquire('card-a', {role: 'r-앞'});
  w.stop('r-앞');
  fs.writeFileSync(path.join(old.path, 'left.txt'), '남은 변경');
  for (let i = 0; i < 2; i++) await assert.rejects(w.acquire('card-b', {role: 'r-새'}), e => e.exitCode === 3);
  assert.deepEqual(mails(f).map(e => e.role), ['r-앞']);
});

// 알림은 부가 기능이다. 저장이 어떤 이유로 실패해도 회수와 대여는 그대로 끝나고, 이유만 표준 오류에 남는다.
const BROKEN = [
  ['저장 함수가 던짐', (f, w) => { w.extra.storeMail = () => { throw new Error('시험: 저장 실패'); }; }, /시험: 저장 실패/],
  ['SQLite 파일이 손상됨', f => fs.writeFileSync(path.join(f.home, 'kadan.sqlite'), '손상'), /저장하지 못함/],
  ['우편 폴더에 쓸 수 없음', f => { fs.rmSync(path.join(f.home, 'mail'), {recursive: true, force: true}); fs.writeFileSync(path.join(f.home, 'mail'), ''); }, /저장하지 못함/],
  ['임차에 적힌 역할 이름이 부적합', f => {
    const [file] = leaseFiles(f);
    fs.writeFileSync(file, JSON.stringify({...JSON.parse(fs.readFileSync(file, 'utf8')), role: '이름 아님'}));
  }, /저장하지 못함/],
];
for (const [name, breakIt, said] of BROKEN) {
  test(`회수 알림 저장이 실패해도 회수와 대여는 끝난다: ${name}`, async () => {
    const f = fixture(), w = mailWorld(f, {slots: 1});
    w.start('r-앞', 41);
    const old = await w.acquire('card-a', {role: 'r-앞'});
    w.sessions.delete('kadan-r-앞');
    breakIt(f, w);
    const now = await w.acquire('card-b', {role: 'r-새'});
    assert.deepEqual([now.path, now.for, now.reclaimed.length], [old.path, 'card-b', 1]);
    assert.equal(JSON.parse(leaseBytes(f)[0]).for, 'card-b');
    assert.equal(f.logs.length, 1);
    assert.match(f.logs[0], said);
  });
}

test('kadan slot acquire 명령이 회수 알림을 앞 역할의 우편함에 저장한다', () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.home, 'resource-limits.json'), JSON.stringify({reviewSlots: 1}));
  const cli = (role, ...args) => {
    const result = spawnSync(process.execPath, [path.resolve(import.meta.dirname, '../src/cli.mjs'), 'slot', ...args],
      {encoding: 'utf8', env: {...env, KADAN_HOME: f.home, KADAN_ROLE: role}});
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  cli('r-앞', 'acquire', f.repo, '--for', 'card-a', '--no-wait');
  const [file] = leaseFiles(f), lease = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({...lease, at: new Date(Date.now() - 13 * 3600_000).toISOString()}));
  assert.equal(cli('r-새', 'acquire', f.repo, '--for', 'card-b', '--no-wait').reclaimed.length, 1);
  assert.deepEqual(mails(f).map(e => [e.role, e.by, e.transport]), [['r-앞', 'r-새', 'mailbox']]);
});

// 비었거나 부적합한 역할 이름(2026-12-28 검수). 실제 sessionName은 이런 이름에서 process.exit를 부르므로, 부르면 시험이 실패하게 한다.
const boom = () => { throw new Error('시험: sessionName 실패'); };
const ODD_CALLERS = [
  ["KADAN_ROLE이 있는데 --role ''", {role: ''}, old.env, sessionName],
  ['KADAN_ROLE이 있는데 --role이 공백', {role: '   '}, old.env, sessionName],
  ['--role이 기호뿐', {role: '!!!'}, {}, sessionName],
  ['sessionName이 예외를 던짐', {}, old.env, boom],
];
const noExit = t => t.mock.method(process, 'exit', code => { throw new Error(`process.exit(${code})`); });
for (const [name, flags, env, nameOf] of ODD_CALLERS) {
  test(`이상한 역할 이름이어도 남의 살아 있는 자리는 거절하고 버려진 자리는 풀린다: ${name}`, async t => {
    noExit(t);
    const f = fixture(), {w, path: dir} = await takenOver(f), before = leaseBytes(f);
    const extra = {...w.extra, sessionName: nameOf, env};
    await assert.rejects(run(f, ['release', dir], flags, extra), refused('slot-1'));
    assert.deepEqual(leaseBytes(f), before);
    w.stop('r-새');
    await run(f, ['release', dir], flags, extra);
    assert.deepEqual(leaseFiles(f), []);
  });
}

test('임차에 적힌 역할 이름이 기호뿐이어도 살아 있으면 거절하고 버려졌으면 풀린다', async t => {
  noExit(t);
  const f = fixture(), {w, path: dir} = await takenOver(f), [file] = leaseFiles(f);
  fs.writeFileSync(file, JSON.stringify({...JSON.parse(fs.readFileSync(file, 'utf8')), role: '!!!'}));
  const extra = {...w.extra, sessionName, ...old};
  await assert.rejects(run(f, ['release', dir], {}, extra), /^Error: 다른 역할이 빌린 자리라 반납하지 않음: slot-1: card-b \(!!!\) /);
  assert.equal(fs.existsSync(file), true);
  w.stop('r-새');
  await run(f, ['release', dir], {}, extra);
  assert.deepEqual(leaseFiles(f), []);
});

for (const [name, flags, env] of [['KADAN_ROLE이 공백', {}, {KADAN_ROLE: '   '}], ['--role이 공백', {role: '   '}, {}],
  ['둘 다 비었거나 공백', {role: ''}, {KADAN_ROLE: '   '}]]) {
  test(`역할 이름이 비어 있으면 역할 밖 호출로 본다: ${name}`, async t => {
    noExit(t);
    const f = fixture(), {w, path: dir} = await takenOver(f);
    const extra = {...w.extra, sessionName, env};
    w.stop('r-새');
    await run(f, ['release', dir], flags, extra);
    assert.deepEqual(leaseFiles(f), []);
    await run(f, ['acquire', f.repo], {for: 'card-c', 'no-wait': true, ...flags}, extra);
    const {role, session} = JSON.parse(leaseBytes(f)[0]);
    assert.deepEqual([role, session], [null, null]);
  });
}

test('역할 없이 빌린 자리는 역할이 있는 쪽도 경로로 반납할 수 있다', async () => {
  const f = fixture(), w = roleWorld(f, {slots: 1});
  const got = await w.acquire('card-a');
  await run(f, ['release', got.path], {role: 'r-앞'}, w.extra);
  assert.deepEqual(leaseFiles(f), []);
});

test('다른 역할이 빌린 살아 있는 임시 자리는 경로로 반납하지 못하고 worktree도 남는다; 빌린 쪽은 지운다', async () => {
  const f = fixture(), w = roleWorld(f, {slots: 1});
  await w.acquire('card-a');
  w.start('r-새', 51);
  const temp = await w.acquire('card-b', {role: 'r-새', temporary: true, reason: '전후 비교'});
  const before = leaseBytes(f);
  await assert.rejects(run(f, ['release', temp.path], {role: 'r-앞'}, w.extra), refused(temp.slot));
  assert.deepEqual(leaseBytes(f), before);
  assert.equal(git(temp.path, 'rev-parse', 'HEAD'), temp.sha);
  const released = await run(f, ['release', temp.path], {role: 'r-새'}, w.extra);
  assert.equal(released.released[0].removed, true);
  assert.equal(fs.existsSync(temp.path), false);
});

// 메모리 읽기는 넣어 준다(실제 맥을 재지 않는다). readMachineMemory()와 같은 모양이다.
const memorySample = segmentPct => ({known: true, segmentPct, pagePct: 10, pressure: 1, swapUsedMb: 0, recoveryAllowed: true});

test('deps: 메모리로 시작 못 하면 미실행으로, 설치 명령이 돌고 75로 끝나면 설치 실패로 알린다(종료 코드가 아니라 시작 여부로 구분)', async () => {
  const f = fixture();
  const got = await run(f, ['acquire', f.repo], {for: 'card-a'});
  const mark = path.join(f.base, 'ran.txt');
  let clock = 0;
  const lowMemory = {enabled: true, platform: 'darwin', now: () => clock, sleepFn: async ms => { clock += ms; }, pollMs: 1000, waitMs: 2000,
    measure: () => memorySample(96)};
  await assert.rejects(run(f, ['deps', got.path], {cmd: `echo x > ${mark}`}, {memory: lowMemory}), e => {
    assert.equal(e.exitCode, 75);
    assert.match(e.message, /메모리 보호로 설치를 시작하지 않음\(종료 75\).*돌리지 않았다/);
    return true;
  });
  assert.equal(fs.existsSync(mark), false);
  const enough = {enabled: true, platform: 'darwin', measure: () => memorySample(20)};
  await assert.rejects(run(f, ['deps', got.path], {cmd: `echo x > ${mark}; exit 75`}, {memory: enough}), e => {
    assert.equal(e.exitCode, 75);
    assert.match(e.message, /설치 실패\(종료 75\)/);
    assert.doesNotMatch(e.message, /돌리지 않았다|메모리/);
    return true;
  });
  assert.equal(fs.existsSync(mark), true); // 명령은 실제로 돌았다
  // 미실행·실패 어느 쪽도 설치 기록을 남기지 않는다: 다음 deps는 첫 설치로 돈다.
  assert.equal((await run(f, ['deps', got.path], {cmd: 'mkdir -p node_modules'}, {memory: enough})).reason, '첫 설치');
});

test('deps: 설치 기록이 맞는 자리에서 다시 설치하다 메모리 보호로 끊기면(76) 다음 deps가 건너뛰지 않고 다시 설치한다', async () => {
  const f = fixture();
  const got = await run(f, ['acquire', f.repo], {for: 'card-a'});
  const counter = path.join(f.base, 'installs.txt'), modules = path.join(got.path, 'node_modules');
  const cmd = `echo x >> ${counter} && mkdir -p node_modules && touch node_modules/full`;
  const enough = {enabled: true, platform: 'darwin', pollMs: 20, measure: () => memorySample(20)};
  assert.equal((await run(f, ['deps', got.path], {cmd}, {memory: enough})).installed, true);
  assert.equal((await run(f, ['deps', got.path], {cmd}, {memory: enough})).reason, '잠금 파일 그대로'); // 기록이 맞다
  // 캐시 정리로 node_modules가 지워져 다시 설치하는 중에, 반쯤 깔린 채로 메모리 보호가 끊는다.
  fs.rmSync(modules, {recursive: true});
  const half = path.join(modules, 'half');
  const cutMidway = {enabled: true, platform: 'darwin', pollMs: 20, graceMs: 5000,
    measure: () => memorySample(fs.existsSync(half) ? 93 : 20)};
  await assert.rejects(run(f, ['deps', got.path], {cmd: 'mkdir -p node_modules && touch node_modules/half && sleep 30'}, {memory: cutMidway}), e => {
    assert.equal(e.exitCode, 76);
    assert.match(e.message, /^메모리 보호로 설치를 중단\(종료 76\): 다음 deps가 다시 설치한다/);
    return true;
  });
  assert.equal(fs.existsSync(half), true); // 반쯤 깔린 node_modules가 남았다
  assert.equal(fs.existsSync(path.join(modules, 'full')), false);
  // 잠금 파일도 그대로이고 node_modules도 있지만, 설치 기록이 없어 다시 설치한다.
  const again = await run(f, ['deps', got.path], {cmd}, {memory: enough});
  assert.equal(again.installed, true);
  assert.equal(fs.existsSync(path.join(modules, 'full')), true);
  assert.equal(fs.readFileSync(counter, 'utf8').trim().split('\n').length, 2);
  assert.equal((await run(f, ['deps', got.path], {cmd}, {memory: enough})).reason, '잠금 파일 그대로'); // 성공 뒤에는 다시 기록된다
  // 설치 명령이 스스로 76으로 끝나면 메모리 보호 중단이 아니라 보통의 설치 실패다(종료 코드만으로 가르지 않는다).
  fs.rmSync(modules, {recursive: true});
  await assert.rejects(run(f, ['deps', got.path], {cmd: 'exit 76'}, {memory: enough}), e => {
    assert.equal(e.exitCode, 76);
    assert.match(e.message, /^설치 실패\(종료 76\)/);
    assert.doesNotMatch(e.message, /메모리/);
    return true;
  });
});

// ---- 2026-11-22 검수(exec-3ab62698) 발견: 설치 기록은 무거운 명령의 자리를 쥔 동안에만 지우고 쓴다 [표 12] ----
const recordOf = (f, slot) => {
  const pools = path.join(f.home, 'review-slots');
  return path.join(pools, fs.readdirSync(pools)[0], `${slot}.meta.json`);
};
const heavyLocks = f => fs.existsSync(path.join(f.home, 'limits'))
  ? fs.readdirSync(path.join(f.home, 'limits')).filter(name => name.endsWith('.lock')).length : 0;

test('deps: 메모리로 시작하지 못하면(75) 기존 설치 기록을 그대로 둔다: node_modules가 돌아오면 다시 설치하지 않는다 [표 12, 재현 197행]', async () => {
  const f = fixture();
  const got = await run(f, ['acquire', f.repo], {for: 'card-a'});
  const counter = path.join(f.base, 'installs.txt'), modules = path.join(got.path, 'node_modules');
  const cmd = `echo x >> ${counter} && mkdir -p node_modules`;
  const enough = {enabled: true, platform: 'darwin', measure: () => memorySample(20)};
  assert.equal((await run(f, ['deps', got.path], {cmd}, {memory: enough})).installed, true);
  const record = recordOf(f, got.slot), original = fs.readFileSync(record, 'utf8');
  // 캐시를 잠시 다른 곳으로 옮겨 설치가 필요한 상태로 만든다.
  const saved = path.join(f.base, 'saved-node_modules');
  fs.renameSync(modules, saved);
  let clock = 0;
  const seen = [];
  await assert.rejects(run(f, ['deps', got.path], {cmd}, {memory: {enabled: true, platform: 'darwin',
    now: () => clock, sleepFn: async ms => { clock += ms; }, waitMs: 15_000,
    measure: () => { seen.push(fs.existsSync(record)); return memorySample(90); }}}), e => e.exitCode === 75);
  assert.ok(seen.length >= 2 && seen.every(Boolean), '기다리는 동안에도 기록이 있다');
  assert.equal(fs.readFileSync(record, 'utf8'), original); // 75 뒤에도 그대로
  assert.equal(fs.readFileSync(counter, 'utf8').trim().split('\n').length, 1); // 설치 명령은 돌지 않았다
  // 캐시가 돌아오면 앞선 설치를 그대로 쓴다.
  fs.renameSync(saved, modules);
  assert.deepEqual(await run(f, ['deps', got.path], {cmd}, {memory: enough}),
    {path: got.path, installed: false, reason: '잠금 파일 그대로', lockfile: 'package-lock.json'});
  assert.equal(fs.readFileSync(counter, 'utf8').trim().split('\n').length, 1);
});

test('deps가 겹칠 때: 앞 설치의 성공 기록이 뒤 설치의 메모리 보호 중단(76)을 가리지 않는다 — 다음 deps가 다시 설치한다 [표 12, 재현 226행]', async () => {
  const f = fixture();
  const got = await run(f, ['acquire', f.repo], {for: 'card-a'});
  const enough = {enabled: true, platform: 'darwin', pollMs: 20, measure: () => memorySample(20)};
  const begin = path.join(f.base, 'first-started'), proceed = path.join(f.base, 'second-waiting');
  const modules = path.join(got.path, 'node_modules'), full = path.join(modules, 'complete'), half = path.join(modules, 'partial');
  const shell = body => ({cmd: `"${process.execPath}" -e '${body.replaceAll("'", "'\\''")}'`});
  // 첫 deps: 자리를 쥐고 설치를 시작한 뒤, 둘째가 자리를 기다리기 시작하면 설치를 끝낸다.
  const first = run(f, ['deps', got.path], shell(`
    const fs = require("fs");
    fs.writeFileSync(${JSON.stringify(begin)}, "");
    setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(proceed)})) return;
      fs.mkdirSync(${JSON.stringify(modules)});
      fs.writeFileSync(${JSON.stringify(full)}, "");
      process.exit(0);
    }, 10);
    setTimeout(() => process.exit(44), 20000);
  `), {memory: enough}).catch(error => error);
  for (let i = 0; i < 500 && !fs.existsSync(begin); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(fs.existsSync(begin));
  // 둘째 deps: 설치가 필요하다고 판단한 뒤 자리를 기다린다. 자리를 받으면 파일을 반쯤 바꾼 채 메모리 보호로 끊긴다.
  const second = run(f, ['deps', got.path], shell(`
    const fs = require("fs");
    fs.renameSync(${JSON.stringify(full)}, ${JSON.stringify(half)});
    setTimeout(() => process.exit(55), 20000);
  `), {memory: {enabled: true, platform: 'darwin', pollMs: 20, graceMs: 5000, measure: () => memorySample(fs.existsSync(half) ? 90 : 20)},
    log: line => { f.logs.push(line); if (line.includes('자리 모두 사용 중')) fs.writeFileSync(proceed, ''); }}).catch(error => error);
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.installed, true, a.message);
  assert.equal(b.exitCode, 76, b.message);
  assert.match(b.message, /^메모리 보호로 설치를 중단\(종료 76\)/);
  assert.equal(fs.existsSync(half), true); // 반쯤 바뀐 채 남았다
  assert.equal(fs.existsSync(full), false);
  assert.equal(fs.existsSync(recordOf(f, got.slot)), false); // 앞 설치의 성공 기록은 뒤 설치가 시작하면서 지워졌다
  // 다음 deps는 건너뛰지 않고 다시 설치한다.
  const next = await run(f, ['deps', got.path], {cmd: 'touch node_modules/complete'}, {memory: enough});
  assert.equal(next.installed, true);
  assert.equal(fs.existsSync(full), true);
  assert.equal(heavyLocks(f), 0);
});

test('deps: 설치 기록을 지우다 오류가 나도 무거운 명령의 자리는 풀리고 설치 명령은 돌지 않는다 [표 12]', async () => {
  const f = fixture();
  const got = await run(f, ['acquire', f.repo], {for: 'card-a'});
  const mark = path.join(f.base, 'ran.txt');
  const enough = {enabled: true, platform: 'darwin', measure: () => memorySample(20)};
  // 기록 자리에 폴더가 있으면 기록 지우기가 실패한다.
  const pools = path.join(f.home, 'review-slots');
  const record = path.join(pools, fs.readdirSync(pools)[0], `${got.slot}.meta.json`);
  fs.mkdirSync(record);
  await assert.rejects(run(f, ['deps', got.path], {cmd: `echo x > ${mark}`}, {memory: enough}), e => e.code === 'ERR_FS_EISDIR');
  assert.equal(fs.existsSync(mark), false);
  assert.equal(heavyLocks(f), 0);
  // 폴더를 치우면 같은 자리에서 그대로 설치된다(자리가 남아 막히지 않는다).
  fs.rmdirSync(record);
  assert.equal((await run(f, ['deps', got.path], {cmd: `echo x > ${mark} && mkdir -p node_modules`}, {memory: enough})).installed, true);
  assert.equal(heavyLocks(f), 0);
});

test('deps는 잠금 파일이 바뀌었거나 node_modules가 없을 때만 설치한다', async () => {
  const f = fixture();
  const got = await run(f, ['acquire', f.repo], {for: 'card-a'});
  const counter = path.join(f.base, 'installs.txt');
  const cmd = `echo x >> ${counter} && mkdir -p node_modules`;
  const first = await run(f, ['deps', got.path], {cmd});
  assert.equal(first.installed, true);
  assert.equal(first.lockfile, 'package-lock.json');
  assert.equal((await run(f, ['deps', got.path], {cmd})).installed, false);
  // 자리를 돌려주고 다시 빌려도 node_modules와 설치 기록은 남는다.
  await run(f, ['release', got.path]);
  const again = await run(f, ['acquire', f.repo], {for: 'card-b'});
  assert.equal(again.path, got.path);
  assert.equal((await run(f, ['deps', again.path], {cmd})).reason, '잠금 파일 그대로');
  // 잠금 파일이 바뀐 커밋으로 옮기면 다시 설치한다.
  fs.writeFileSync(path.join(f.repo, 'package-lock.json'), '{"v":2}\n'); git(f.repo, 'commit', '-q', '-am', 'lock');
  await run(f, ['release', again.path]);
  const moved = await run(f, ['acquire', f.repo], {for: 'card-c', ref: 'main'});
  assert.equal((await run(f, ['deps', moved.path], {cmd})).installed, true);
  // 캐시 정리로 node_modules가 지워졌으면 해시가 같아도 설치한다.
  fs.rmSync(path.join(moved.path, 'node_modules'), {recursive: true});
  assert.equal((await run(f, ['deps', moved.path], {cmd})).installed, true);
  assert.equal(fs.readFileSync(counter, 'utf8').trim().split('\n').length, 3);
  // 설치 실패는 기록을 남기지 않고 종료 코드를 돌려준다.
  fs.rmSync(path.join(moved.path, 'node_modules'), {recursive: true});
  await assert.rejects(run(f, ['deps', moved.path], {cmd: 'exit 7'}), e => e.exitCode === 7);
  // 빌리지 않은 자리는 설치하지 않는다.
  await run(f, ['release', moved.path]);
  await assert.rejects(run(f, ['deps', moved.path], {cmd}), /빌린 자리가 아님/);
});

test('임시 자리는 --reason이 있어야 만들고, 돌려줄 때 지운다', async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.home, 'resource-limits.json'), JSON.stringify({reviewSlots: 1}));
  await run(f, ['acquire', f.repo], {for: 'card-a'});
  await assert.rejects(run(f, ['acquire', f.repo], {for: 'card-b', temporary: true}), /--reason/);
  const temp = await run(f, ['acquire', f.repo], {for: 'card-b', temporary: true, reason: '전후 비교 급함'});
  assert.equal(temp.temporary, true);
  assert.match(temp.slot, /^temp-/);
  const status = await run(f, ['status'], {});
  assert.equal(status.pools[0].slots.find(s => s.slot === temp.slot).reason, '전후 비교 급함');
  const released = await run(f, ['release', temp.path]);
  assert.equal(released.released[0].removed, true);
  assert.equal(fs.existsSync(temp.path), false);
  assert.equal(git(f.repo, 'worktree', 'list').includes(temp.slot), false);
});

test('값 없는 옵션 뒤의 위치 인자도 그대로 쓴다(공용 옵션 해석기 보정)', async () => {
  const f = fixture();
  const got = await run(f, ['acquire'], {for: 'card-a', 'no-wait': f.repo});
  assert.equal(got.slot, 'slot-1');
});

// 카드 원장에 저장소 이름을 등록한다(이름 → repoPath 조회 시험용).
const register = (f, repo, repoPath) => new CardStore(f.home).create({repo, id: `c-${Math.random().toString(36).slice(2, 8)}`, repoPath, body: '# 시험'});

test('저장소 안에서 카드의 저장소 이름으로 빌려도 같은 자리 묶음을 쓴다(실제 사고 재현)', async () => {
  const f = fixture();
  register(f, 'app-name', f.repo);
  const before = process.cwd();
  process.chdir(f.repo);
  try {
    const byName = await run(f, ['acquire', 'app-name'], {for: 'card-a'});
    assert.equal(byName.repo, f.repo);
    assert.equal(byName.path, path.join(f.base, 'app-review-slots', 'slot-1'));
    const byDot = await run(f, ['acquire', '.'], {for: 'card-b'});
    assert.equal(byDot.slot, 'slot-2');
    const byWorktree = await run(f, ['acquire', byName.path], {for: 'card-c'});
    assert.equal(byWorktree.slot, 'slot-3');
    const status = await run(f, ['status', 'app-name']);
    assert.equal(status.pools.length, 1);
    assert.equal(status.pools[0].repo, f.repo);
  } finally { process.chdir(before); }
});

// git 실행 수를 센다: PATH 맨 앞에 부른 인자를 적고 진짜 git으로 넘기는 껍데기를 둔다.
async function countGit(f, action) {
  const bin = path.join(f.base, 'bin'), log = path.join(f.base, 'git.log'), before = process.env.PATH;
  const real = spawnSync('/bin/sh', ['-c', 'command -v git'], {encoding: 'utf8'}).stdout.trim();
  fs.mkdirSync(bin, {recursive: true});
  fs.writeFileSync(log, '');
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\necho "$*" >> '${log}'\nexec '${real}' "$@"\n`, {mode: 0o755});
  process.env.PATH = `${bin}${path.delimiter}${before}`;
  try { await action(); } finally { process.env.PATH = before; }
  return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
}

test('같은 저장소 경로의 카드가 많아도 경로마다 한 번만 git으로 확인한다(없는 경로 포함)', async () => {
  const f = fixture(), gone = path.join(f.base, 'gone');
  fs.mkdirSync(gone);
  for (let n = 0; n < 12; n++) { register(f, 'many', f.repo); register(f, 'many', gone); }
  fs.renameSync(gone, path.join(f.base, 'moved')); // 등록한 뒤 옮겨진 경로
  let status;
  const calls = await countGit(f, async () => { status = await run(f, ['status', 'many']); });
  const asked = (dir, flag) => calls.filter(line => line.startsWith(`-C ${dir} rev-parse`) && line.includes(flag)).length;
  assert.equal(asked(f.repo, '--git-common-dir'), 1);
  assert.equal(asked(f.repo, '--show-toplevel'), 1);
  assert.equal(asked(gone, '--git-common-dir'), 1);
  assert.ok(Array.isArray(status.pools));
  assert.equal((await run(f, ['acquire', 'many'], {for: 'card-a'})).repo, f.repo);
});

test('모르는 이름은 자리를 만들지 않고 경로를 달라고 안내한다', async () => {
  const f = fixture();
  await assert.rejects(run(f, ['acquire', 'nope'], {for: 'card-a'}), /찾지 못했습니다: nope.*경로를 주세요/);
  assert.equal(fs.existsSync(path.join(f.home, 'review-slots')), false);
  assert.equal(fs.existsSync(path.join(f.base, 'app-review-slots')), false);
  await assert.rejects(run(f, ['status', 'nope']), /경로를 주세요/);
});

test('같은 이름이 서로 다른 저장소 경로에 등록되면 후보를 나열하고 실패한다', async () => {
  const f = fixture();
  const other = path.join(f.base, 'other');
  fs.mkdirSync(other); git(other, 'init', '-q', '-b', 'main');
  register(f, 'dup', f.repo); register(f, 'dup', other);
  await assert.rejects(run(f, ['acquire', 'dup'], {for: 'card-a'}),
    e => e.message.includes(f.repo) && e.message.includes(other) && /경로를 주세요/.test(e.message));
  // 같은 이름이 같은 저장소의 worktree로 등록된 것은 하나로 본다.
  const wt = path.join(f.base, 'wt'); git(f.repo, 'worktree', 'add', '-q', '--detach', wt);
  register(f, 'one', f.repo); register(f, 'one', wt);
  assert.equal((await run(f, ['acquire', 'one'], {for: 'card-a'})).repo, f.repo);
});

test('git 저장소가 아닌 경로는 다음 행동이 붙은 문구로 실패한다', async () => {
  const f = fixture();
  const plain = path.join(f.base, 'plain'); fs.mkdirSync(plain);
  await assert.rejects(run(f, ['acquire', plain], {for: 'card-a'}),
    e => e.message.includes(`저장소 경로가 아닙니다: ${plain}`) && /저장소 이름을 주세요/.test(e.message));
});

test('옮겨진 repoPath의 빈 폴더가 다른 저장소 아래에 있어도 상위 저장소를 빌리지 않는다', async () => {
  const f = fixture();
  const former = path.join(f.repo, 'former'); fs.mkdirSync(former); // 옛 경로: 일반 폴더, 상위가 다른 저장소
  register(f, 'moved-project', former);
  await assert.rejects(run(f, ['acquire', 'moved-project'], {for: 'card-a'}), /찾지 못했습니다: moved-project/);
  assert.equal(fs.existsSync(path.join(f.home, 'review-slots')), false);
  assert.equal(fs.existsSync(path.join(f.base, 'app-review-slots')), false);
});

test('다른 저장소 안의 일반 폴더·하위 폴더 경로는 꼭대기 아님으로 실패한다', async () => {
  const f = fixture();
  const sub = path.join(f.repo, 'sub'); fs.mkdirSync(sub);
  await assert.rejects(run(f, ['acquire', sub], {for: 'card-a'}),
    e => e.message.includes(`저장소 꼭대기가 아닙니다: ${fs.realpathSync(sub)}`) && e.message.includes(`꼭대기: ${f.repo}`));
  // 의도된 변화: `.`도 저장소 꼭대기가 아닌 하위 폴더에서 실행하면 이제 실패한다.
  const before = process.cwd();
  process.chdir(sub);
  try { await assert.rejects(run(f, ['acquire', '.'], {for: 'card-a'}), /저장소 꼭대기가 아닙니다/); }
  finally { process.chdir(before); }
  assert.equal(fs.existsSync(path.join(f.home, 'review-slots')), false);
});

test('cwd 아래 같은 이름의 다른 저장소 폴더가 있어도 순수 이름은 카드 원장으로 해석한다', async () => {
  const f = fixture();
  register(f, 'app-name', f.repo);
  const shadow = path.join(f.base, 'work', 'app-name'); fs.mkdirSync(shadow, {recursive: true});
  git(shadow, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(shadow, 'x'), '1'); git(shadow, 'add', '.'); git(shadow, 'commit', '-q', '-m', 'x');
  const before = process.cwd();
  process.chdir(path.join(f.base, 'work'));
  try {
    assert.equal((await run(f, ['acquire', 'app-name'], {for: 'card-a'})).repo, f.repo);
    // 원장에 없는 이름이면 cwd 폴더는 쓰지 않고 ./이름을 안내한다.
    await assert.rejects(run(f, ['acquire', 'app-name2'], {for: 'card-b'}), e => !/\.\/app-name2/.test(e.message));
    fs.mkdirSync(path.join(f.base, 'work', 'plain-dir'));
    await assert.rejects(run(f, ['acquire', 'plain-dir'], {for: 'card-b'}), /경로로 쓰려면 \.\/plain-dir/);
    assert.equal((await run(f, ['acquire', './app-name'], {for: 'card-c'})).repo, fs.realpathSync(shadow));
  } finally { process.chdir(before); }
});

// 2026-11-19 사고: 자기 자리 폴더 안에서 release를 치면 다른 저장소 풀의 "경로 없는" 임차까지 풀렸다.
// real('')가 현재 폴더가 되어, 경로 없는 임차가 모두 일치했기 때문이다.
test('경로 없는 남의 임차는 자리 폴더 안에서 release·deps를 쳐도 건드리지 않는다', async () => {
  const f = fixture();
  // 풀 이름이 내 풀보다 앞서 정렬되게 해, 수정 전에는 남의 임차가 먼저 집히도록 한다.
  const other = path.join(f.base, 'aaa-other');
  fs.mkdirSync(other);
  git(other, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(other, 'a.txt'), 'a'); git(other, 'add', '.'); git(other, 'commit', '-q', '-m', 'first');
  const mine = await run(f, ['acquire', f.repo], {for: 'card-mine'});
  await run(f, ['acquire', other], {for: 'card-theirs'});
  const leaseFiles = fs.readdirSync(path.join(f.home, 'review-slots'), {recursive: true})
    .filter(n => n.endsWith('.lease.json')).map(n => path.join(f.home, 'review-slots', n));
  const theirFile = leaseFiles.find(file => JSON.parse(fs.readFileSync(file, 'utf8')).for === 'card-theirs');
  const theirLease = JSON.parse(fs.readFileSync(theirFile, 'utf8'));
  const cwd = process.cwd();
  process.chdir(mine.path); // 대상 폴더 안에서 친다 — 빈 경로가 현재 폴더로 풀리는 조건
  try {
    // 남의 임차를 "자리를 준비하는 중이라 아직 path가 없는" 모양으로 만든다: path 없음, 빈 값.
    for (const variant of ['path 없음', 'path 빈 값']) {
      const {path: _dropped, ...rest} = theirLease;
      fs.writeFileSync(theirFile, JSON.stringify(variant === 'path 빈 값' ? {...rest, path: ''} : rest) + '\n');
      const before = fs.readFileSync(theirFile, 'utf8');
      const installed = await run(f, ['deps', mine.path], {cmd: 'true'});
      assert.equal(installed.path, mine.path, `deps는 내 자리를 집는다 (${variant})`);
      const released = await run(f, ['release', mine.path]);
      assert.deepEqual(released.released.map(r => r.slot), ['slot-1'], `내 임차만 풀린다 (${variant})`);
      assert.equal(fs.readFileSync(theirFile, 'utf8'), before, `남의 임차 파일은 그대로 (${variant})`);
      // 다음 변형을 위해 내 자리를 다시 빌린다.
      Object.assign(mine, await run(f, ['acquire', f.repo], {for: 'card-mine'}));
    }
  } finally { process.chdir(cwd); }
});
