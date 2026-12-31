// Why: 재우기·깨우기는 역할 잠금을 쥐는데 전송은 쥐지 않아, 재우기의 마지막 확인과 끄기 사이에 넣은 발령이 꺼진 세션에 남았다(KDN-TODO-015).
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {CardStore} from '../src/card-store.mjs';
import {guardedSend} from '../src/cli-guarded-send.mjs';
import {sleepOne, sleepDeps} from '../src/commands/sleep.mjs';
import {acquireRecoveryLock, acquireSendLock, isSendLock, recoveryLockPath, resumeSecretary, startDigest,
  withRecoveryLock} from '../src/secretary-resume.mjs';
import {cmdMail} from '../src/commands/send.mjs';
import {floor as realFloor} from '../src/floor.mjs';
import {isNotificationHold, isStorableMailHold} from '../src/notification-guard.mjs';
import {NotifyHoldTracker} from '../src/watch-notify-hold.mjs';
import {sendWatchNudge} from '../src/commands/watch.mjs';
import {settingsWith} from './helpers/runner-table.mjs';

const CODEX = 'codex -p lite --model gpt-6-sol -c model_reasoning_effort="low"';
const conversation = '0197aaaa-1111-4222-8333-444455556666';
const role = 'lock-작업자', session = `kadan-${role}`;

function world() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-send-lock-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  appendLedger({kind: 'start', floor: 'tmux', role, session, cmd: CODEX, cwd: '/work/repo', panePid: '100', roleProfile: 'worker', by: 'boss'}, home);
  const state = {alive: true, sent: [], onPid: () => {}, onSend: () => {}};
  const floor = {name: 'tmux', alive: () => state.alive, pid: () => { state.onPid(); return '100'; },
    stop: () => { state.alive = false; }, read: () => '›',
    list: () => (state.alive ? [{session, alive: true, pid: '100'}] : []),
    send: (_session, text) => { state.onSend(); state.sent.push(text); return {keyDelivery: 'sent', inputAcceptance: 'unconfirmed'}; }};
  const cards = new CardStore(home), card = cards.create({repo: 'repo', id: 'exec-1', repoPath: home, body: '# 지시'});
  cards.update(card.key, {status: 'assigned', role, board: '판', scope: '범위', rallyId: 'r', rallyTitle: '묶음', rallyRound: '1',
    rallyStep: 'implementation'}, {revision: 1, note: '시험'});
  const deps = {...sleepDeps(home, floor), settings: () => settingsWith(), modelChoices: () => new Map([['gpt-6-sol', ['low']]]),
    lookup: () => ({conversation, conversationStart: startDigest(readLedger(home).find(e => e.kind === 'start'))}),
    statCwd: () => ({isDirectory: () => true}), stored: () => true, hierarchy: () => null, liveSessions: () => [session],
    confirmIdle: () => {}, handoverOpen: () => false, decisions: () => [],
    selfStop: {isSelf: () => false, handoff: () => assert.fail('자기 세션이 아니다')}, repoRoot: cwd => cwd, autopilotOn: () => false};
  const sleep = () => sleepOne({home, role, floor, deps, log: () => {}, warn: () => {}});
  const send = (extra = {}) => guardedSend({floor, session, role, message: '본문', home, env: {KADAN_HOME: home, KADAN_ROLE: 'boss'}, ...extra});
  const dispatch = extra => send({taskId: card.key, allowOldRunner: '시험', ...extra});
  return {home, state, floor, card, sleep, send, dispatch, kinds: () => readLedger(home).filter(e => e.session === session).map(e => e.kind)};
}

const otherProcess = (home, name, options) => acquireRecoveryLock(home, name, {...options, purpose: 'send'});
// 다른 작업이 잠금을 쥔 동안 기다린 것을 흉내 낸다: 기다리는 사이 during을 하고 나서 잠금을 얻는다(실제 시간은 쓰지 않는다).
const waited = during => (home, name, options) => { during(); return acquireSendLock(home, name, options); };

test('015 재현: 재우기의 마지막 PID 확인 때 넣은 발령이 꺼진 세션에 남지 않는다', () => {
  const w = world();
  let calls = 0, outcome = null;
  w.state.onPid = () => {
    // 재우기 판정의 PID 확인들을 지나 "끄기 직전 PID 확인"에서 한 번만 넣는다: 그때는 재판정(원장 읽기)이 이미 끝났다.
    if (outcome || !new Error().stack.includes('stopAndRecord')) return;
    calls++; outcome = 'sending';
    // 실제로는 다른 프로세스의 전송이다: 이 프로세스가 쥔 잠금이라고 그냥 지나가지 않게 겹쳐 잡지 못하는 잠금을 쓴다.
    try { w.dispatch({lockWaitMs: 0, acquireLock: otherProcess}); outcome = 'sent'; } catch (error) { outcome = error; }
  };
  const slept = w.sleep();
  assert.equal(calls, 1);
  assert.equal(slept.result, 'slept', slept.message);
  assert.deepEqual(w.kinds(), ['start', 'stop'], '발령이 저장된 채 꺼지면 안 된다');
  assert.deepEqual([outcome.delivery, outcome.code], ['not-sent', 'KADAN_ROLE_LOCK_BUSY']);
});

test('(a) 재우기가 끝나기를 기다린 발령·원문 전송은 상태를 다시 읽어 넣지 않는다', () => {
  for (const extra of [{}, {raw: true}]) {
    const w = world();
    assert.throws(() => w.dispatch({...extra, acquireLock: waited(() => assert.equal(w.sleep().result, 'slept'))}),
      error => error.delivery === 'not-sent' && error.code === 'KADAN_SESSION_MISSING');
    assert.deepEqual([w.state.sent, w.kinds()], [[], ['start', 'stop']]);
    assert.equal(fs.existsSync(recoveryLockPath(w.home, session)), false, '실패해도 잠금을 푼다');
  }
});

// 산 주인이 쥔 잠금 폴더를 직접 둔다(이 프로세스의 쥔 목록에는 없다: 다른 프로세스의 잠금과 같다).
function otherHolder(home) {
  const lock = recoveryLockPath(home, session), owner = path.join(lock, 'owner-00000000-0000-4000-8000-000000000001.json');
  fs.mkdirSync(lock);
  fs.writeFileSync(owner, JSON.stringify({pid: process.ppid, startToken: null, bootTimeMs: null, startedAt: 1}));
  return () => { fs.unlinkSync(owner); fs.rmdirSync(lock); };
}

// kadan mail 명령 전체: 원장을 읽은 뒤 잠금을 기다리는 사이 받는 역할이 잠든다.
function mailWhile(t, w, argv, flags, during) {
  const saved = {home: process.env.KADAN_HOME, role: process.env.KADAN_ROLE}, out = [], err = [];
  process.env.KADAN_HOME = w.home; process.env.KADAN_ROLE = 'boss';
  for (const name of ['alive', 'pid', 'send', 'list', 'read']) t.mock.method(realFloor, name, w.floor[name]);
  t.mock.method(console, 'log', line => out.push(line)); t.mock.method(console, 'error', line => err.push(line));
  const mkdir = fs.mkdirSync, lock = recoveryLockPath(w.home, session);
  let ran = false;
  t.mock.method(fs, 'mkdirSync', (dir, options) => {
    if (dir === lock && !ran) { ran = true; during(); }
    return mkdir(dir, options);
  });
  try { cmdMail(argv, flags); } finally {
    t.mock.restoreAll();
    process.env.KADAN_HOME = saved.home;
    if (saved.role === undefined) delete process.env.KADAN_ROLE; else process.env.KADAN_ROLE = saved.role;
  }
  assert.equal(ran, true);
  return {out: out.join('\n'), err: err.join('\n')};
}

test('(a) 기다리는 사이 잠든 역할 앞 일반 우편은 보관하고 깨우는 명령을 알린다', t => {
  const w = world();
  const {out, err} = mailWhile(t, w, [role, '안녕'], {}, () => assert.equal(w.sleep().result, 'slept'));
  assert.equal(JSON.parse(out.split('\n')[0]).status, 'stored');
  assert.match(err, new RegExp(`받는 역할 ${role}은\\(는\\) 잠들어 있습니다 — 깨우기: kadan wake ${role}`));
  assert.deepEqual(w.state.sent, []);
  assert.equal(readLedger(w.home).at(-1).transport, 'mailbox');
});

test('(c) 잠금이 끝내 풀리지 않으면 kadan mail은 보관하고 정상으로 끝난다', t => {
  const w = world();
  let clock = Date.now(), release = null;
  // 2초를 실제로 기다리지 않는다: 볼 때마다 시계를 1초씩 민다.
  const {out} = mailWhile(t, w, [role, '안녕'], {}, () => {
    release = otherHolder(w.home);
    t.mock.method(Date, 'now', () => (clock += 1000));
  });
  release();
  assert.equal(JSON.parse(out.split('\n')[0]).status, 'stored');
  assert.deepEqual([w.state.sent, readLedger(w.home).at(-1).transport], [[], 'mailbox']);
});

// 검수 4d6e9549-6
test('(c) 잠금을 끝내 못 얻었어도 그사이 잠든 기록이 있으면 깨우는 명령을 함께 알린다', t => {
  const w = world();
  let clock = Date.now(), release = null;
  const {out, err} = mailWhile(t, w, [role, '안녕'], {}, () => {
    assert.equal(w.sleep().result, 'slept');
    release = otherHolder(w.home);
    t.mock.method(Date, 'now', () => (clock += 1000));
  });
  release();
  assert.equal(JSON.parse(out.split('\n')[0]).status, 'stored');
  assert.match(err, /전송 보류: 받는 역할/);
  assert.match(err, new RegExp(`잠들어 있습니다 — 깨우기: kadan wake ${role}`));
});

test('(b) 전송이 먼저 잡으면 전달과 기록이 끝날 때까지 재우기가 끼지 못하고, 뒤이은 재우기는 새 발령을 보고 거절한다', () => {
  const w = world();
  let during = null;
  w.state.onSend = () => { during = w.sleep(); };
  const recorded = [];
  const entry = w.dispatch({record: row => { recorded.push(w.sleep().code); appendLedger(row, w.home); }});
  assert.equal(entry.executionKey, w.card.key);
  assert.deepEqual([during.result, during.code, recorded], ['refused', 'in-progress', ['in-progress']]);
  assert.equal(w.state.alive, true);
  const after = w.sleep();
  assert.deepEqual([after.result, after.code], ['refused', 'pending-cards']);
  assert.deepEqual(w.kinds(), ['start', 'send']);
});

test('(c) 잠금을 못 얻으면 넣지 않고 이유·잠금 경로를 알리며, 우편은 보관할 수 있는 보류다', t => {
  const w = world(), lock = recoveryLockPath(w.home, session), release = acquireRecoveryLock(w.home, session, {waitMs: 0});
  try {
    assert.throws(() => w.dispatch({lockWaitMs: 0, acquireLock: otherProcess}), error => {
      assert.deepEqual([error.delivery, error.code, error.lockPath], ['not-sent', 'KADAN_ROLE_LOCK_BUSY', lock]);
      assert.ok(error.message.includes(lock) && error.message.includes(role));
      assert.equal(isStorableMailHold(error) && isNotificationHold(error), true);
      // 감시 알림은 다음 순회에 다시 보내되, 입력 보호를 건너뛰는 횟수로 세지 않는다.
      const tracker = new NotifyHoldTracker();
      tracker.beginCycle(); tracker.sendFailed(role, error); tracker.endCycle(0);
      assert.equal(tracker.isHeld(role), false);
      return true;
    });
    assert.deepEqual([w.state.sent, w.kinds()], [[], ['start']]);
  } finally { release(); }
  // 기다리는 시간: 사람·감독의 전송은 짧게 기다리고, 감시기는 기다리지 않는다.
  const waits = [];
  const busy = (_home, _name, {waitMs}) => { waits.push(waitMs); return null; };
  assert.throws(() => w.send({acquireLock: busy}), {code: 'KADAN_ROLE_LOCK_BUSY'});
  assert.throws(() => sendWatchNudge(role, '알림', {selectedFloor: w.floor, readStart: () => ({panePid: '100'}),
    send: options => guardedSend({...options, home: w.home, acquireLock: busy})}), {code: 'KADAN_ROLE_LOCK_BUSY'});
  assert.deepEqual(waits, [2000, 0]);
});

test('(d) 같은 프로세스가 이미 그 역할의 잠금을 쥔 채 보내도 멈추지 않는다(비서 복원 → 새로 시작 → 첫 안내)', () => {
  const w = world(), secretary = 'kadan-비서', lock = recoveryLockPath(w.home, secretary);
  let sent = null;
  const startNew = () => {
    appendLedger({kind: 'start', floor: 'tmux', role: '비서', session: secretary, cmd: CODEX, cwd: '/work', panePid: '100', by: '사람'}, w.home);
    sent = guardedSend({floor: {...w.floor, alive: () => true}, session: secretary, role: '비서', message: '첫 안내', home: w.home,
      env: {KADAN_HOME: w.home}, lockWaitMs: 0});
    assert.equal(fs.existsSync(lock), true, '안쪽 전송이 바깥 잠금을 풀지 않는다');
    assert.equal(isSendLock(lock), false);
  };
  assert.equal(resumeSecretary({home: w.home, floor: {...w.floor, alive: () => false}, read: () => [], startNew}), 'started');
  assert.equal(sent.kind, 'send');
  assert.equal(fs.existsSync(lock), false);
  // 다른 역할의 잠금을 쥔 것은 상관없고, 겹쳐 잡지 못하는 원래 계약은 그대로다.
  withRecoveryLock(w.home, secretary, () => {
    w.send({lockWaitMs: 0});
    assert.equal(acquireRecoveryLock(w.home, secretary, {waitMs: 0}), null);
  });
});

test('도중에 끊긴 전송의 잠금은 다음 작업이 되찾고, 다른 작업이 남긴 잠금은 그대로 둔다', () => {
  const w = world(), lock = recoveryLockPath(w.home, session);
  const leave = call => {
    const module = new URL('../src/secretary-resume.mjs', import.meta.url).href;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `import * as m from ${JSON.stringify(module)};
      m.${call}(${JSON.stringify(w.home)}, ${JSON.stringify(session)}, {waitMs: 0}); process.exit(0);`], {encoding: 'utf8'});
    assert.equal(child.status, 0, child.stderr);
    assert.equal(fs.existsSync(lock), true);
  };
  leave('acquireSendLock');
  assert.equal(isSendLock(lock), true);
  assert.equal(w.send({lockWaitMs: 0}).kind, 'send');
  leave('acquireSendLock');
  assert.equal(w.sleep().result, 'slept', '재우기도 되찾는다');
  leave('acquireRecoveryLock');
  assert.equal(isSendLock(lock), false);
  assert.throws(() => w.send({lockWaitMs: 0}), {code: 'KADAN_ROLE_LOCK_BUSY'});
});

test('역할 잠금은 넣고 적는 동안 계속 쥐고, 끝나면 푼다', () => {
  const w = world(), lock = recoveryLockPath(w.home, session), held = [];
  w.state.onSend = () => held.push(fs.existsSync(lock));
  w.dispatch({record: row => { held.push(fs.existsSync(lock)); appendLedger(row, w.home); }});
  assert.deepEqual([held, fs.existsSync(lock)], [[true, true], false]);
});
