// 설정 잠금(.runner-settings-lock)의 주인 기록과 되찾기(KDN-TODO-390).
// 설정을 바꾸던 프로세스가 죽으면 남은 잠금이 모든 저장을 막았다. 주인이 끝난 것이 확실할 때만 되찾고,
// 나머지(산 주인·주인 모름)는 손대지 않고 거절하며 치우는 법을 알린다. 격리 홈만 쓴다.
import './helpers/isolated-home.mjs';
import {stopChild} from './helpers/child-cleanup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {lockedSettings, readSettings, setFavorites} from '../src/runner-settings.mjs';
import {acquireOwnedDirLock} from '../src/dir-lock.mjs';
import {processStartToken} from '../src/heavy-limit.mjs';

const MODULE = JSON.stringify(new URL('../src/runner-settings.mjs', import.meta.url).href);
const BOOT = 1_700_000_000_000, EARLIER = BOOT - 3_600_000;
const OWNER = 'owner-00000000-0000-4000-8000-000000000001.json';
const TOKEN_THEN = 'ps:Tue Nov 14 20:00:00 2023', TOKEN_NOW = 'ps:Wed Nov 15 09:00:00 2023';
// 판정 근거는 OS마다 다르다. 손으로 적은 주인 기록은 맥 갈래로 고정해 CI(우분투)와 맥에서 같은 시험이 돈다.
const quiet = {waitMs: 30, platform: 'darwin', bootTime: () => BOOT, onReclaim: () => {}};

const lockOf = home => path.join(home, '.runner-settings-lock');
const trashOf = home => path.join(home, '.trash');
const trashed = home => (fs.existsSync(trashOf(home)) ? fs.readdirSync(trashOf(home)) : []);
const snapshot = lock => fs.readdirSync(lock).map(name => [name, fs.readFileSync(path.join(lock, name), 'utf8')]);
function newHome() {
  const home = fs.mkdtempSync(path.join(process.env.KADAN_HOME, 'setlock-'));
  fs.writeFileSync(path.join(home, 'runner-settings.json'), JSON.stringify({
    version: 1, revision: 1, activePreset: 'default',
    runners: {demo: {spawn: 'demo --model {model}', models: [{model: 'a'}, {model: 'b'}]}},
    presets: {default: {roles: {worker: {runner: 'demo', model: 'a'}}}}, blocked: [],
  }));
  return home;
}
const saveFavorite = home => setFavorites(home, {items: [{runner: 'demo', model: 'b'}],
  revision: readSettings(home).revision, by: 'test', reason: '시험', record: () => {}});
function leave(home, owner, name = OWNER) {
  fs.mkdirSync(lockOf(home));
  if (owner === undefined) return;
  fs.writeFileSync(path.join(lockOf(home), name), typeof owner === 'string' ? owner : JSON.stringify(owner));
}
// 이미 끝난 프로세스의 번호.
function deadPid() {
  for (;;) {
    const {pid} = spawnSync(process.execPath, ['-e', '']);
    try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') return pid; }
  }
}
const childArgs = source => ['--input-type=module', '-e', `import fs from 'node:fs';
  import {lockedSettings, setFavorites} from ${MODULE};
  const wait = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  ${source}`];
function start(t, source) {
  const child = spawn(process.execPath, childArgs(source), {stdio: ['ignore', 'pipe', 'pipe']});
  t.after(() => stopChild(child));
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  return {child, done: new Promise(resolve => child.on('close', code => resolve({code, output})))};
}
async function until(check, what) {
  const end = Date.now() + 10_000;
  while (!check()) { assert.ok(Date.now() < end, what); await delay(10); }
}

test('재현: 설정을 바꾸던 프로세스가 죽어 남은 잠금은 다음 저장이 스스로 되찾는다', () => {
  const home = newHome();
  // 실제 저장 경로로 잠금을 쥔 채 죽는다. 주인 기록도 실제 코드가 적은 것이다.
  const dead = spawnSync(process.execPath, childArgs(
    `lockedSettings(${JSON.stringify(home)}, () => process.kill(process.pid, 'SIGKILL'));`), {encoding: 'utf8'});
  assert.equal(dead.signal, 'SIGKILL', dead.stderr);
  assert.ok(fs.existsSync(lockOf(home)), '죽은 프로세스의 잠금이 남았다');
  assert.equal(saveFavorite(home).revision, 2);
  assert.equal(readSettings(home).revision, 2);
  assert.equal(fs.existsSync(lockOf(home)), false);
  const left = trashed(home);
  assert.equal(left.length, 1, '옛 주인 기록은 지우지 않고 휴지통으로 옮긴다');
  assert.equal(JSON.parse(fs.readFileSync(path.join(trashOf(home), left[0]), 'utf8')).pid, dead.pid);
});

test('되찾는 경우: 지난 부팅 · 같은 부팅에서 끝난 주인 · 번호만 같은 다른 프로세스', () => {
  const pid = deadPid();
  const cases = {
    '지난 부팅': [{pid, bootTimeMs: EARLIER, startedAt: EARLIER + 1000}],
    '같은 부팅에서 끝난 주인': [{pid, bootTimeMs: BOOT, startedAt: BOOT + 1000}],
    '같은 부팅에서 번호가 다시 쓰임': [{pid: process.pid, startToken: TOKEN_THEN, bootTimeMs: BOOT, startedAt: BOOT + 1000},
      {startToken: () => TOKEN_NOW}],
    '지난 부팅의 번호가 다시 쓰임': [{pid: process.pid, startToken: TOKEN_THEN, bootTimeMs: EARLIER, startedAt: EARLIER + 1000},
      {startToken: () => TOKEN_NOW}],
  };
  for (const [label, [owner, options]] of Object.entries(cases)) {
    const home = newHome(), moved = [];
    leave(home, owner);
    const result = lockedSettings(home, () => {
      assert.equal(JSON.parse(snapshot(lockOf(home))[0][1]).pid, process.pid, `${label}: 새 주인은 이 프로세스다`);
      return 'ran';
    }, {...quiet, ...options, onReclaim: dest => moved.push(dest)});
    assert.equal(result, 'ran', label);
    assert.equal(fs.existsSync(lockOf(home)), false, label);
    assert.deepEqual(moved, trashed(home).map(name => path.join(trashOf(home), name)), label);
    assert.deepEqual(JSON.parse(fs.readFileSync(moved[0], 'utf8')), owner, label);
  }
});

test('주인을 알 수 없는 잠금은 손대지 않고 거절하며, 알려 준 명령으로 휴지통에 옮기면 저장된다', () => {
  const pid = deadPid(), ended = {pid, bootTimeMs: BOOT, startedAt: BOOT + 1000};
  const cases = {
    '빈 폴더(옛 잠금)': [undefined],
    '깨진 JSON': ['{깨짐'],
    'pid 없음': [{bootTimeMs: BOOT, startedAt: BOOT + 1000}],
    '부팅 시각 없음': [{pid, startedAt: BOOT + 1000}],
    '모르는 이름의 파일': [ended, {}, 'other.json'],
    '지금 부팅 시각을 못 읽음': [ended, {bootTime: () => NaN}],
    '근거를 확인하지 않은 다른 OS': [ended, {platform: 'freebsd'}],
  };
  for (const [label, [owner, options, name]] of Object.entries(cases)) {
    const home = newHome();
    leave(home, owner, name);
    const before = snapshot(lockOf(home));
    let message;
    assert.throws(() => lockedSettings(home, () => assert.fail(label), {...quiet, ...options}),
      error => { message = error.message; return message.startsWith('실행 모델 설정 저장 중'); }, label);
    assert.deepEqual(snapshot(lockOf(home)), before, label);
    assert.deepEqual(trashed(home), [], label);
    assert.doesNotMatch(message, /\brm\b/, label);
    const command = message.match(/mkdir -p .*$/)?.[0];
    assert.ok(command?.includes(`mv -n '${lockOf(home)}'`), `${label}: ${message}`);
    assert.equal(spawnSync('sh', ['-c', command]).status, 0, label);
    assert.equal(fs.existsSync(lockOf(home)), false, label);
    assert.equal(trashed(home).length, 1, label);
    assert.equal(saveFavorite(home).revision, 2, label);
  }
});

test('산 주인의 잠금은 되찾지 않고, 그 PID와 저절로 풀린다는 것을 알린다', () => {
  const alive = {pid: process.pid, startToken: processStartToken(process.pid), bootTimeMs: BOOT, startedAt: BOOT + 1000};
  for (const owner of [alive, {...alive, startToken: null}, {...alive, bootTimeMs: EARLIER, startedAt: EARLIER + 1000}]) {
    const home = newHome();
    leave(home, owner);
    const before = snapshot(lockOf(home));
    assert.throws(() => lockedSettings(home, () => assert.fail('이중 진입'), quiet),
      error => error.message.includes(`PID ${process.pid}`) && /저절로 풀린다/.test(error.message));
    assert.deepEqual(snapshot(lockOf(home)), before);
    assert.deepEqual(trashed(home), []);
  }
});

test('휴지통으로 옮기지 못하면 되찾지 않고 휴지통 설정부터 고치라고 알린다', () => {
  const home = newHome();
  leave(home, {pid: deadPid(), bootTimeMs: BOOT, startedAt: BOOT + 1000});
  fs.writeFileSync(path.join(home, 'trash-setting.json'), '{깨짐');
  const before = snapshot(lockOf(home));
  assert.throws(() => lockedSettings(home, () => assert.fail('되찾음'), quiet),
    error => /TRASH_SETTING_CORRUPT/.test(error.message) && /kadan trash (clear|set)/.test(error.message));
  assert.deepEqual(snapshot(lockOf(home)), before);
});

test('기다리는 동안 주인이 죽으면 남은 시간 안에 되찾는다', async t => {
  const home = newHome(), held = path.join(home, 'held'), waiting = path.join(home, 'waiting');
  const holder = start(t, `lockedSettings(${JSON.stringify(home)}, () => {
    fs.writeFileSync(${JSON.stringify(held)}, ''); wait(60000); });`);
  await until(() => fs.existsSync(held), '주인이 잠금을 쥠');
  const waiter = start(t, `fs.writeFileSync(${JSON.stringify(waiting)}, '');
    console.log(lockedSettings(${JSON.stringify(home)}, () => '되찾음', {waitMs: 20000}));`);
  await until(() => fs.existsSync(waiting), '두 번째 저장이 기다리기 시작함');
  await delay(300);
  assert.equal(waiter.child.exitCode, null, '산 주인이 쥔 동안은 기다린다');
  holder.child.kill('SIGKILL');
  await holder.done;
  const result = await waiter.done;
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /되찾음/);
  assert.equal(fs.existsSync(lockOf(home)), false);
});

test('여러 프로세스가 같은 죽은 잠금을 동시에 되찾아도 한 번에 하나만 쥐고, 설정 저장은 하나만 성공한다', async t => {
  for (let round = 0; round < 4; round++) {
    const home = newHome(), log = path.join(home, 'log'), go = path.join(home, 'go');
    const dead = spawnSync(process.execPath, childArgs(
      `lockedSettings(${JSON.stringify(home)}, () => process.kill(process.pid, 'SIGKILL'));`), {encoding: 'utf8'});
    assert.equal(dead.signal, 'SIGKILL', dead.stderr);
    const runs = ['a', 'b', 'a', 'b'].map((model, i) => start(t, `
      const home = ${JSON.stringify(home)}, log = ${JSON.stringify(log)};
      fs.writeFileSync(home + '/ready-${i}', '');
      while (!fs.existsSync(${JSON.stringify(go)})) wait(2);
      lockedSettings(home, () => {
        fs.appendFileSync(log, 'in ${i}\\n'); wait(15); fs.appendFileSync(log, 'out ${i}\\n');
      }, {waitMs: 20000});
      try {
        setFavorites(home, {items: [{runner: 'demo', model: '${model}'}], revision: 1, by: 'test', reason: '시험', record: () => {}});
        console.log('SAVED');
      } catch (error) { console.log(error.message); }`));
    await until(() => fs.readdirSync(home).filter(name => name.startsWith('ready-')).length === 4, '네 프로세스 준비');
    fs.writeFileSync(go, '');
    const results = await Promise.all(runs.map(run => run.done));
    for (const result of results) assert.equal(result.code, 0, result.output);
    assert.equal(results.filter(result => /SAVED/.test(result.output)).length, 1);
    assert.equal(results.filter(result => /설정이 바뀌었다/.test(result.output)).length, 3);
    const lines = fs.readFileSync(log, 'utf8').trim().split('\n');
    assert.equal(lines.length, 8);
    for (let i = 0; i < 8; i += 2) assert.equal(lines[i].replace('in', 'out'), lines[i + 1], lines.join(' / '));
    assert.equal(readSettings(home).revision, 2);
    assert.equal(trashed(home).length, 1, '옛 주인 기록은 한 번만 옮긴다');
    assert.deepEqual(fs.readdirSync(home).filter(name => name.includes('-lock')), []);
  }
});

test('풀 때 남의 잠금은 건드리지 않는다: 쥔 사이 사람이 치우고 다른 쪽이 새로 잡은 경우', () => {
  const home = newHome();
  const other = {pid: process.pid, startToken: null, bootTimeMs: BOOT, startedAt: BOOT + 1000};
  lockedSettings(home, () => {
    fs.renameSync(lockOf(home), path.join(home, 'moved'));
    leave(home, other);
  }, quiet);
  assert.deepEqual(snapshot(lockOf(home)), [[OWNER, JSON.stringify(other)]]);
});

// 주인 파일을 쓰는 첫 번째 호출만 실패시킨다. leavePartial이면 파일이 생긴 뒤(디스크 가득 참) 실패한다.
function failOwnerWriteOnce(run, {leavePartial = false} = {}) {
  const real = fs.writeFileSync;
  let failed = 0;
  fs.writeFileSync = (file, ...rest) => {
    if (!failed && path.basename(String(file)).startsWith('owner-')) {
      failed++;
      if (leavePartial) real(file, '{');
      throw Object.assign(new Error('주인 쓰기 실패'), {code: leavePartial ? 'ENOSPC' : 'EMFILE'});
    }
    return real(file, ...rest);
  };
  try { run(); } finally { fs.writeFileSync = real; }
  assert.equal(failed, 1, '주인 쓰기를 한 번 실패시켰다');
}

test('주인 파일을 쓰지 못하면 방금 만든 잠금 폴더를 치워 다음 저장이 막히지 않는다', () => {
  for (const leavePartial of [false, true]) {
    const home = newHome();
    failOwnerWriteOnce(() => assert.throws(
      () => lockedSettings(home, () => assert.fail('잡지 못했다'), quiet), /주인 쓰기 실패/), {leavePartial});
    assert.equal(fs.existsSync(lockOf(home)), false, `부분 쓰기 ${leavePartial}`);
    assert.equal(saveFavorite(home).revision, 2);
    // 복원 잠금이 쓰는 기본 해제 방식도 같다.
    const lock = path.join(home, 'plain-lock');
    failOwnerWriteOnce(() => assert.throws(
      () => acquireOwnedDirLock(lock, {waitMs: 0, bootTime: () => BOOT}), /주인 쓰기 실패/), {leavePartial});
    assert.equal(fs.existsSync(lock), false, `기본 해제, 부분 쓰기 ${leavePartial}`);
  }
  // 되찾은 잠금에 새 주인을 못 적은 경우도 빈 폴더를 남기지 않는다.
  const home = newHome();
  leave(home, {pid: deadPid(), bootTimeMs: BOOT, startedAt: BOOT + 1000});
  failOwnerWriteOnce(() => assert.throws(
    () => lockedSettings(home, () => assert.fail('잡지 못했다'), quiet), /주인 쓰기 실패/));
  assert.equal(fs.existsSync(lockOf(home)), false);
  assert.equal(trashed(home).length, 1);
});

test('휴지통으로 옮기지 못하면 기다리는 시간을 다 쓰지 않고 한 번만 해 보고 거절한다', () => {
  const home = newHome(), lock = lockOf(home);
  leave(home, {pid: deadPid(), bootTimeMs: BOOT, startedAt: BOOT + 1000});
  const before = snapshot(lock);
  let calls = 0;
  const discard = () => { calls++; throw new Error('못 옮김'); };
  const from = performance.now();
  assert.equal(acquireOwnedDirLock(lock, {waitMs: 5000, platform: 'darwin', bootTime: () => BOOT, discard, reclaimEnded: true}), null);
  assert.equal(calls, 1);
  fs.writeFileSync(path.join(home, 'trash-setting.json'), '{깨짐');
  assert.throws(() => lockedSettings(home, () => assert.fail('되찾음'), {...quiet, waitMs: 5000}), /TRASH_SETTING_CORRUPT/);
  const took = performance.now() - from;
  assert.ok(took < 2500, `둘 다 기다리지 않고 끝난다: ${took.toFixed(0)}ms`);
  assert.deepEqual(snapshot(lock), before);
});

test('부팅 시각·시작 표지를 읽다 예외가 나도 저장은 되고, 남은 잠금은 주인 모름으로 보아 손대지 않는다', () => {
  const boom = () => { throw new Error('boom'); };
  const free = newHome();
  assert.equal(lockedSettings(free, () => {
    const owner = JSON.parse(snapshot(lockOf(free))[0][1]);
    assert.deepEqual([owner.pid, owner.bootTimeMs, owner.startToken], [process.pid, null, null]);
    return 'ran';
  }, {...quiet, bootTime: boom, startToken: boom}), 'ran');
  assert.equal(fs.existsSync(lockOf(free)), false);
  const home = newHome();
  leave(home, {pid: deadPid(), bootTimeMs: BOOT, startedAt: BOOT + 1000});
  const before = snapshot(lockOf(home));
  assert.throws(() => lockedSettings(home, () => assert.fail('되찾음'), {...quiet, bootTime: boom, startToken: boom}),
    /주인을 확인할 수 없는 잠금/);
  assert.deepEqual(snapshot(lockOf(home)), before);
  assert.deepEqual(trashed(home), []);
});
