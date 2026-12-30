// 복원 잠금(recovery/role-*.lock)의 주인 기록과 지난 부팅 잠금 되찾기(KDN-TODO-150), 기다리는 시간 주입(KDN-TODO-138).
// 되찾는 것은 "지난 부팅의 것이 확실한" 잠금뿐이다. 나머지(산 프로세스·주인 없음·모름·애매함)는 손대지 않고 거절한다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {acquireRecoveryLock, recoveryLockPath, resumeSecretary, withRecoveryLock} from '../src/secretary-resume.mjs';
import {sleepDeps} from '../src/commands/sleep.mjs';

// 지난날의 값이다: 지금 도는 시험 프로세스가 이 부팅 뒤에 시작한 것으로 보여야 한다.
const BOOT = 1_700_000_000_000, EARLIER = BOOT - 3_600_000;
const SESSION = 'kadan-잠금시험';
const newHome = () => fs.mkdtempSync(path.join(process.env.KADAN_HOME, 'reclock-'));
// 이미 끝난 프로세스의 번호. 시험이 도는 동안 같은 번호가 다시 쓰일 수 있어 산 것으로 보이면 다시 뽑는다.
function deadPid() {
  for (;;) {
    const {pid} = spawnSync(process.execPath, ['-e', '']);
    try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') return pid; }
  }
}
const OWNER = 'owner-00000000-0000-4000-8000-000000000001.json';
function leave(home, owner, {name = OWNER, session = SESSION} = {}) {
  const lock = recoveryLockPath(home, session);
  fs.mkdirSync(lock);
  if (owner !== undefined) fs.writeFileSync(path.join(lock, name), typeof owner === 'string' ? owner : JSON.stringify(owner));
  return lock;
}
const snapshot = lock => fs.readdirSync(lock).map(name => [name, fs.readFileSync(path.join(lock, name), 'utf8')]);
const quiet = {waitMs: 30, bootTime: () => BOOT, onReclaim: () => {}};

test('잠금을 쥔 동안 주인(PID·부팅 시각)이 적혀 있고, 풀면 폴더까지 사라진다', () => {
  const home = newHome(), lock = recoveryLockPath(home, SESSION);
  const result = withRecoveryLock(home, SESSION, () => {
    const [[name, text]] = snapshot(lock);
    assert.match(name, /^owner-[0-9a-f-]{36}\.json$/);
    const owner = JSON.parse(text);
    assert.deepEqual([owner.pid, owner.bootTimeMs], [process.pid, BOOT]);
    assert.ok(Math.abs(Date.now() - owner.startedAt) < 60_000);
    return 'ran';
  }, quiet);
  assert.equal(result, 'ran');
  assert.equal(fs.existsSync(lock), false);
  assert.throws(() => withRecoveryLock(home, SESSION, () => { throw new Error('안쪽 오류'); }, quiet), /안쪽 오류/);
  assert.equal(fs.existsSync(lock), false, '안에서 던져도 푼다');
});

test('지난 부팅에 남은 잠금은 주인 기록을 휴지통으로 옮기고 되찾는다', () => {
  const home = newHome(), owner = {pid: deadPid(), bootTimeMs: EARLIER, startedAt: EARLIER + 1000};
  const lock = leave(home, owner), reclaimed = [];
  assert.equal(withRecoveryLock(home, SESSION, () => {
    assert.equal(JSON.parse(snapshot(lock)[0][1]).pid, process.pid, '새 주인은 이 프로세스다');
    return 'ran';
  }, {...quiet, onReclaim: dest => reclaimed.push(dest)}), 'ran');
  assert.equal(fs.existsSync(lock), false);
  const trashed = fs.readdirSync(path.join(home, '.trash'));
  assert.equal(trashed.length, 1);
  assert.deepEqual(reclaimed, [path.join(home, '.trash', trashed[0])]);
  assert.deepEqual(JSON.parse(fs.readFileSync(reclaimed[0], 'utf8')), owner, '지우지 않고 그대로 옮긴다');
});

test('지난 부팅의 것이 확실하지 않은 잠금은 손대지 않고 거절하며 경로를 알린다', () => {
  const pid = deadPid(), past = {pid, bootTimeMs: EARLIER, startedAt: EARLIER + 1000};
  const cases = {
    '주인이 안 적힌 옛 빈 잠금': [undefined],
    '깨진 주인 기록': ['{깨짐'],
    'null 기록': ['null'],
    'pid 없음': [{bootTimeMs: EARLIER, startedAt: EARLIER}],
    'pid 모양 틀림': [{...past, pid: -1}],
    '부팅 시각 없음': [{pid, startedAt: EARLIER}],
    '부팅 시각을 못 읽고 잡은 잠금': [{...past, bootTimeMs: null}],
    '현재 부팅(같은 부팅에서 죽은 주인)': [{...past, bootTimeMs: BOOT}],
    '오차 안(부팅 시각이 조금 흔들림)': [{...past, bootTimeMs: BOOT - 5000}],
    '미래 부팅': [{...past, bootTimeMs: BOOT + 3_600_000}],
    '산 프로세스의 잠금(시계가 바뀌어 옛 부팅처럼 보임)': [{pid: process.pid, bootTimeMs: EARLIER, startedAt: Date.now()}],
    '산 프로세스인데 잡은 시각이 없음': [{pid: process.pid, bootTimeMs: EARLIER}],
    '모르는 이름의 파일': [past, {name: 'other.json'}],
    '지금 부팅 시각을 못 읽음': [past, {}, {bootTime: () => NaN}],
    '부팅 시각 조회가 던짐': [past, {}, {bootTime: () => { throw new Error('x'); }}],
  };
  for (const [label, [owner, where, options]] of Object.entries(cases)) {
    const home = newHome(), lock = leave(home, owner, where), before = snapshot(lock);
    assert.throws(() => withRecoveryLock(home, SESSION, () => assert.fail(label), {...quiet, ...options}),
      error => error.lockBusy === true && error.message.includes(lock), label);
    assert.deepEqual(snapshot(lock), before, label);
    assert.equal(fs.existsSync(path.join(home, '.trash')), false, label);
  }
});

test('주인 기록 말고 다른 파일이 같이 있으면 되찾지 않는다', () => {
  const home = newHome(), lock = leave(home, {pid: deadPid(), bootTimeMs: EARLIER, startedAt: EARLIER});
  fs.writeFileSync(path.join(lock, 'unknown'), 'x');
  assert.equal(acquireRecoveryLock(home, SESSION, quiet), null);
  assert.deepEqual(fs.readdirSync(lock).sort(), [OWNER, 'unknown']);
});

test('지난 부팅의 PID를 지금 다른 프로세스가 쓰고 있어도, 잠금보다 뒤에 시작한 것이 확실하면 되찾는다', () => {
  const home = newHome();
  leave(home, {pid: process.pid, bootTimeMs: EARLIER, startedAt: EARLIER + 1000});
  assert.equal(withRecoveryLock(home, SESSION, () => 'ran', quiet), 'ran');
});

test('휴지통으로 옮기지 못하면 되찾지 않고 이유를 붙여 거절한다', () => {
  const home = newHome(), lock = leave(home, {pid: deadPid(), bootTimeMs: EARLIER, startedAt: EARLIER});
  fs.writeFileSync(path.join(home, 'trash-setting.json'), '{깨짐');
  const before = snapshot(lock);
  assert.throws(() => withRecoveryLock(home, SESSION, () => assert.fail('되찾음'), quiet),
    error => error.lockBusy === true && /TRASH_SETTING_CORRUPT/.test(error.message));
  assert.deepEqual(snapshot(lock), before);
});

test('풀 때 남의 잠금은 지우지 않는다: 쥔 사이 사람이 치우고 다른 쪽이 새로 잡은 경우', () => {
  const home = newHome(), lock = recoveryLockPath(home, SESSION);
  const release = acquireRecoveryLock(home, SESSION, quiet);
  fs.renameSync(lock, `${lock}-moved`);
  const other = acquireRecoveryLock(home, SESSION, quiet), held = snapshot(lock);
  release();
  assert.deepEqual(snapshot(lock), held);
  other();
  assert.equal(fs.existsSync(lock), false);
});

// 지우기(unlink)로 겨루면 macOS에서 둘 이상이 이긴다(2026-12-31 이 시험이 잡았다). 우연히 지나가지 않게 여러 판을 돈다.
test('여러 프로세스가 같은 지난 부팅 잠금을 동시에 되찾아도 한 번에 하나만 쥔다', async () => {
  for (let round = 0; round < 6; round++) await raceOnce();
});
async function raceOnce() {
  const home = newHome(), log = path.join(home, 'log');
  leave(home, {pid: deadPid(), bootTimeMs: EARLIER, startedAt: EARLIER});
  const start = path.join(home, 'go');
  const source = `import fs from 'node:fs';
    import {withRecoveryLock} from ${JSON.stringify(new URL('../src/secretary-resume.mjs', import.meta.url).href)};
    const wait = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    fs.writeFileSync(${JSON.stringify(home)} + '/ready-' + process.pid, '');
    while (!fs.existsSync(${JSON.stringify(start)})) wait(2);
    withRecoveryLock(${JSON.stringify(home)}, ${JSON.stringify(SESSION)}, () => {
      fs.appendFileSync(${JSON.stringify(log)}, 'in ' + process.pid + '\\n'); wait(15);
      fs.appendFileSync(${JSON.stringify(log)}, 'out ' + process.pid + '\\n');
    }, {waitMs: 20000, bootTime: () => ${BOOT}, onReclaim: () => {}});`;
  const children = [1, 2, 3, 4].map(() => new Promise(resolve => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', source], {stdio: ['ignore', 'ignore', 'pipe']});
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', code => resolve({code, stderr}));
  }));
  while (fs.readdirSync(home).filter(name => name.startsWith('ready-')).length < 4) await new Promise(r => setTimeout(r, 10));
  fs.writeFileSync(start, '');
  for (const result of await Promise.all(children)) assert.equal(result.code, 0, result.stderr);
  const lines = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(lines.length, 8);
  for (let i = 0; i < 8; i += 2) assert.equal(lines[i].replace('in', 'out'), lines[i + 1], `겹치지 않는다: ${lines.join(' / ')}`);
  assert.equal(fs.existsSync(recoveryLockPath(home, SESSION)), false);
  assert.equal(fs.readdirSync(path.join(home, '.trash')).length, 1, '옛 주인 기록은 한 번만 옮긴다');
}

test('kadan sleep의 잠금도 같은 주인 기록을 쓴다: 기다리지 않고, 산 잠금은 거절하고, 풀면 사라진다', () => {
  const home = newHome(), lock = recoveryLockPath(home, SESSION), deps = sleepDeps(home, {});
  const release = deps.lock(SESSION);
  assert.equal(JSON.parse(snapshot(lock)[0][1]).pid, process.pid);
  assert.equal(deps.lock(SESSION), null);
  release();
  assert.equal(fs.existsSync(lock), false);
  leave(home, {pid: deadPid(), bootTimeMs: 1000, startedAt: 2000});
  const again = deps.lock(SESSION);
  assert.equal(typeof again, 'function', '지난 부팅 잠금은 재우기도 되찾는다');
  again();
});

test('기다리는 시간을 넘길 수 있다: withRecoveryLock·resumeSecretary가 5초를 채우지 않는다', () => {
  const home = newHome();
  leave(home, undefined);
  leave(home, undefined, {session: 'kadan-비서'});
  const began = Date.now();
  assert.throws(() => withRecoveryLock(home, SESSION, () => {}, {waitMs: 20}), /복원이 진행 중/);
  assert.throws(() => resumeSecretary({home, floor: {}, startNew: () => assert.fail('새 비서'), waitMs: 20}), /복원이 진행 중/);
  assert.ok(Date.now() - began < 3000, `${Date.now() - began}ms`);
});
