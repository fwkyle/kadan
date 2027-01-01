// 복원 잠금(recovery/role-*.lock)의 주인 기록과 지난 부팅 잠금 되찾기(KDN-TODO-150), 기다리는 시간 주입(KDN-TODO-138).
// 되찾는 것은 "지난 부팅의 것이 확실한" 잠금뿐이다. 나머지(산 프로세스·주인 없음·모름·애매함)는 손대지 않고 거절한다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {acquireRecoveryLock, acquireSendLock, recoveryLockPath, resumeSecretary, withRecoveryLock} from '../src/secretary-resume.mjs';
import {sleepDeps} from '../src/commands/sleep.mjs';
import {processStartToken} from '../src/heavy-limit.mjs';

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
// 판정 근거는 OS마다 다르다. CI(우분투)와 맥에서 같은 시험이 돌도록 갈래를 직접 정하고, 다른 갈래는 주입으로만 본다.
const quiet = {waitMs: 30, platform: 'darwin', bootTime: () => BOOT, onReclaim: () => {}};
const OLD_BOOT_ID = '11111111-1111-4111-8111-111111111111', NOW_BOOT_ID = '22222222-2222-4222-8222-222222222222';
const LETTER_BOOT_ID = 'abcdefab-cdef-4abc-8def-abcdefabcdef';
const linux = {...quiet, platform: 'linux', bootId: () => NOW_BOOT_ID};
// 번호만 같은 다른 프로세스: 잠금의 표지와 지금 그 번호의 표지가 다르다.
const TOKEN_THEN = 'ps:Tue Nov 14 20:00:00 2023', TOKEN_NOW = 'ps:Wed Nov 15 09:00:00 2023';

test('잠금을 쥔 동안 주인(PID·부팅 시각)이 적혀 있고, 풀면 폴더까지 사라진다', () => {
  const home = newHome(), lock = recoveryLockPath(home, SESSION);
  const result = withRecoveryLock(home, SESSION, () => {
    const [[name, text]] = snapshot(lock);
    assert.match(name, /^owner-[0-9a-f-]{36}\.json$/);
    const owner = JSON.parse(text);
    assert.deepEqual([owner.pid, owner.bootTimeMs], [process.pid, BOOT]);
    assert.equal(owner.startToken, processStartToken(process.pid), '벽시계와 무관한 주인의 시작 표지');
    assert.ok(owner.startToken);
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
  const pid = deadPid(), past = {pid, bootTimeMs: EARLIER, startedAt: EARLIER + 1000}, linuxPast = {...past, bootId: OLD_BOOT_ID};
  const cases = {
    '주인이 안 적힌 옛 빈 잠금': [undefined],
    '깨진 주인 기록': ['{깨짐'],
    'null 기록': ['null'],
    'pid 없음': [{bootTimeMs: EARLIER, startedAt: EARLIER}],
    'pid 모양 틀림': [{...past, pid: -1}],
    '부팅 시각 없음': [{pid, startedAt: EARLIER}],
    '음수 부팅 시각': [{...past, bootTimeMs: -1}],
    '부팅 시각 0': [{...past, bootTimeMs: 0}],
    '잡은 시각 없음': [{pid, bootTimeMs: EARLIER}],
    '잡은 시각이 글자': [{...past, startedAt: new Date(EARLIER + 1000).toISOString()}],
    '음수 잡은 시각': [{...past, startedAt: -1}],
    '부팅하기 1초 전에 잡았다는 기록': [{...past, startedAt: EARLIER - 1000}],
    '부팅하기 직전에 잡았다는 기록': [{...past, startedAt: EARLIER - 1}],
    '이번 부팅 뒤에 잡았다는 지난 부팅 기록': [{...past, startedAt: BOOT + 1000}],
    '아직 오지 않은 시각에 잡았다는 기록': [{...past, startedAt: Date.now() + 3_600_000}],
    '기록과 지금 부팅 시각이 모두 미래': [{...past, startedAt: Date.now() + 3_600_000}, {}, {bootTime: () => Date.now() + 7_200_000}],
    '너무 큰 주인 기록': [{...past, padding: 'x'.repeat(5000)}],
    '부팅 시각을 못 읽고 잡은 잠금': [{...past, bootTimeMs: null}],
    '현재 부팅(같은 부팅에서 죽은 주인)': [{...past, bootTimeMs: BOOT}],
    '오차 안(부팅 시각이 조금 흔들림)': [{...past, bootTimeMs: BOOT - 5000}],
    '미래 부팅': [{...past, bootTimeMs: BOOT + 3_600_000}],
    '산 프로세스의 잠금(시계가 바뀌어 옛 부팅처럼 보임)': [{...past, pid: process.pid, startToken: processStartToken(process.pid)}],
    '산 프로세스인데 시작 표지가 없음': [{...past, pid: process.pid}],
    '산 프로세스인데 시작 표지 모양이 다름': [{...past, pid: process.pid, startToken: 'x'}],
    '산 프로세스인데 지금 표지를 못 읽음': [{...past, pid: process.pid, startToken: TOKEN_THEN}, {}, {startToken: () => null}],
    'Linux: 같은 부팅인데 시계만 앞으로 감': [{...linuxPast, bootId: NOW_BOOT_ID}, {}, linux],
    'Linux: 기록에 부팅 식별값이 없음': [past, {}, linux],
    'Linux: 지금 부팅 식별값을 못 읽음': [linuxPast, {}, {...linux, bootId: () => null}],
    'Linux: 부팅 식별값 조회가 던짐': [linuxPast, {}, {...linux, bootId: () => { throw new Error('x'); }}],
    'Linux: 산 프로세스의 잠금': [{...linuxPast, pid: process.pid, startToken: processStartToken(process.pid)}, {}, linux],
    '근거를 확인하지 않은 다른 OS': [linuxPast, {}, {...linux, platform: 'freebsd'}],
    // 검수 exec-3207c813 지적 1·2: 주인이 죽었고 시각이 맞아도 부팅 근거가 깨졌거나 서로 어긋나면 보존한다.
    '지금 부팅 시각만 미래': [past, {}, {bootTime: () => Date.now() + 3_600_000}],
    'Linux: 지금 부팅 시각만 미래': [linuxPast, {}, {...linux, bootTime: () => Date.now() + 3_600_000}],
    'Linux: 잘린 부팅 식별값': [{...linuxPast, bootId: OLD_BOOT_ID.slice(0, 8)}, {}, linux],
    'Linux: 숫자 부팅 식별값': [{...linuxPast, bootId: 12345678}, {}, linux],
    'Linux: 배열에 든 지금 부팅 식별값': [{...linuxPast, bootId: [NOW_BOOT_ID]}, {}, linux],
    'Linux: 하이픈뿐인 부팅 식별값': [{...linuxPast, bootId: '--------'}, {}, linux],
    'Linux: 대소문자만 다른 같은 부팅': [{...linuxPast, bootId: LETTER_BOOT_ID.toUpperCase()}, {},
      {...linux, bootId: () => LETTER_BOOT_ID}],
    'Linux: 지금 부팅 식별값이 깨짐': [linuxPast, {}, {...linux, bootId: () => NOW_BOOT_ID.slice(0, 8)}],
    'Linux: 시작 표지의 부팅과 어긋남': [{...linuxPast, startToken: `linux:${NOW_BOOT_ID}:35`}, {}, linux],
    'Linux: 시작 표지 모양이 깨짐': [{...linuxPast, startToken: `linux:${OLD_BOOT_ID}:`}, {}, linux],
    'Linux: 시작 표지가 글자가 아님': [{...linuxPast, startToken: [`linux:${OLD_BOOT_ID}:35`]}, {}, linux],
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

test('주인 기록이 일반 파일이 아니면(링크) 되찾지 않는다', () => {
  const home = newHome(), lock = leave(home, undefined), real = path.join(home, 'real.json');
  fs.writeFileSync(real, JSON.stringify({pid: deadPid(), bootTimeMs: EARLIER, startedAt: EARLIER + 1000}));
  fs.symlinkSync(real, path.join(lock, OWNER));
  assert.equal(acquireRecoveryLock(home, SESSION, quiet), null);
  assert.deepEqual(fs.readdirSync(lock), [OWNER]);
});

// 검수 exec-ac6de289 지적 1: 시계가 앞으로 고쳐지면 부팅 시각도 같이 밀려 같은 부팅의 산 잠금이 지난 부팅 것처럼 보였다.
test('같은 부팅에서 시계가 120초 앞으로 고쳐져도, 부모가 쥔 잠금을 자식이 가져가지 못한다(두 OS 갈래)', () => {
  const module = new URL('../src/secretary-resume.mjs', import.meta.url).href;
  for (const platform of ['linux', 'darwin']) for (const shift of [0, 120_000]) {
    const home = newHome(), label = `${platform} +${shift}ms`, now = Date.now, boot = Date.now() - 86_400_000;
    const options = {waitMs: 0, platform, bootId: () => NOW_BOOT_ID, onReclaim: () => {}};
    let release;
    try {
      Date.now = () => now() - shift;
      release = acquireRecoveryLock(home, SESSION, {...options, bootTime: () => boot - shift});
    } finally { Date.now = now; }
    const lock = recoveryLockPath(home, SESSION), held = snapshot(lock);
    const source = `import {acquireRecoveryLock} from ${JSON.stringify(module)};
      const release = acquireRecoveryLock(${JSON.stringify(home)}, ${JSON.stringify(SESSION)}, {waitMs: 0,
        platform: ${JSON.stringify(platform)}, bootId: () => ${JSON.stringify(NOW_BOOT_ID)}, bootTime: () => ${boot}, onReclaim: () => {}});
      console.log(JSON.stringify({parent: process.ppid, granted: Boolean(release)}));
      release?.();`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', source], {encoding: 'utf8', timeout: 20000});
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), {parent: process.pid, granted: false}, label);
    assert.deepEqual(snapshot(lock), held, label);
    release();
    assert.equal(fs.existsSync(lock), false, label);
  }
});

test('지난 부팅의 PID를 지금 다른 프로세스가 쓰고 있어도, 시작 표지가 다르면 되찾는다', () => {
  const home = newHome();
  leave(home, {pid: process.pid, startToken: TOKEN_THEN, bootTimeMs: EARLIER, startedAt: EARLIER + 1000});
  assert.equal(withRecoveryLock(home, SESSION, () => 'ran', {...quiet, startToken: () => TOKEN_NOW}), 'ran');
});

test('Linux는 부팅 식별값이 다를 때만 지난 부팅으로 본다', () => {
  // 시작 표지는 없거나(읽지 못함) 같은 부팅을 가리킬 때 믿는다.
  for (const token of [undefined, null, `linux:${OLD_BOOT_ID}:35`]) {
    const home = newHome();
    leave(home, {pid: deadPid(), startToken: token, bootId: OLD_BOOT_ID, bootTimeMs: EARLIER, startedAt: EARLIER + 1000});
    assert.equal(withRecoveryLock(home, SESSION, () => {
      assert.equal(JSON.parse(snapshot(recoveryLockPath(home, SESSION))[0][1]).bootId, NOW_BOOT_ID, '새 주인도 식별값을 남긴다');
      return 'ran';
    }, linux), 'ran', String(token));
  }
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
    }, {waitMs: 20000, platform: 'darwin', bootTime: () => ${BOOT}, onReclaim: () => {}});`;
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
  // 주입 없이 이 기계의 갈래를 그대로 탄다: 맥은 부팅 시각, Linux(CI)는 부팅 식별값으로 지난 부팅임을 안다.
  leave(home, {pid: deadPid(), bootId: OLD_BOOT_ID, bootTimeMs: 1000, startedAt: 2000});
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

// 검수 4d6e9549-3
test('잠금 폴더 자체가 링크면 가리킨 폴더의 주인 기록을 옮기지 않고 거절한다', () => {
  const home = newHome(), lock = recoveryLockPath(home, SESSION), outside = path.join(home, 'outside');
  const owner = {pid: deadPid(), bootTimeMs: BOOT, startedAt: BOOT + 1000, purpose: 'send'};
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, OWNER), JSON.stringify(owner));
  fs.symlinkSync(outside, lock);
  const before = snapshot(outside);
  assert.equal(acquireSendLock(home, SESSION, quiet), null);
  assert.equal(acquireRecoveryLock(home, SESSION, quiet), null);
  assert.deepEqual(snapshot(outside), before);
  // 같은 기록이 실제 폴더에 있으면 되찾는다.
  fs.unlinkSync(lock); fs.renameSync(outside, lock);
  acquireSendLock(home, SESSION, quiet)();
  assert.equal(fs.existsSync(lock), false);
});

// 검수 da242b52-3
test('끊긴 전송의 잠금을 휴지통으로 못 옮기면 기다리지 않고 그 이유를 알린다. 산 전송이면 보내는 중이라고 알린다', () => {
  const home = newHome(), sent = {bootTimeMs: BOOT, startedAt: BOOT + 1000, purpose: 'send'};
  const lock = leave(home, {...sent, pid: deadPid()});
  fs.writeFileSync(path.join(home, 'trash-setting.json'), '{깨짐');
  const refused = options => {
    try { withRecoveryLock(home, SESSION, () => assert.fail('되찾음'), {...quiet, ...options}); } catch (error) { return error; }
  };
  const mkdir = fs.mkdirSync;
  let tries = 0, error;
  // 기다리면 잠금 자리를 거듭 만들어 본다. 두 번째에서 바로 실패시켜 실제로 기다리지 않고 가른다.
  fs.mkdirSync = (...args) => {
    if (args[0] === lock && ++tries > 1) throw new Error('다시 해도 같은데 기다렸다');
    return mkdir(...args);
  };
  try { error = refused({waitMs: 60_000}); } finally { fs.mkdirSync = mkdir; }
  assert.equal(tries, 1);
  assert.equal(error.lockBusy, true);
  assert.match(error.message, /TRASH_SETTING_CORRUPT/);
  assert.match(error.message, /도중에 끊긴 전송/);
  assert.doesNotMatch(error.message, /글을 보내는 중|지난 부팅/);
  fs.writeFileSync(path.join(lock, OWNER), JSON.stringify({...sent, pid: process.pid, startToken: processStartToken(process.pid)}));
  assert.match(refused().message, /이 역할에 글을 보내는 중입니다/);
});

// 슈퍼감독 머지 보류(exec-3f56c5b3): 폴더를 만든 뒤 ps·sysctl을 부르는 몇 ms 사이에 끊기면 주인 없는 잠금이 남아 그 역할의 전송이 계속 막혔다.
// 파일 함수를 끼워 순서만 본다(시간을 재지 않는다).
function hooked(t, overrides) {
  for (const [name, make] of Object.entries(overrides)) t.mock.method(fs, name, make(fs[name]));
}
test('주인 정보는 잠금 폴더를 만들기 전에 모두 읽고, 만든 뒤에는 주인 기록 쓰기만 남는다', t => {
  for (const acquire of [acquireSendLock, acquireRecoveryLock]) for (const platform of ['darwin', 'linux']) {
    const home = newHome(), lock = recoveryLockPath(home, SESSION), steps = [];
    let clock = BOOT, body;
    t.mock.method(Date, 'now', () => ++clock);
    hooked(t, {
      mkdirSync: real => (target, ...rest) => { const made = real(target, ...rest); if (target === lock) steps.push('폴더'); return made; },
      writeFileSync: real => (target, text, ...rest) => {
        if (path.dirname(String(target)) === lock) { steps.push('쓰기'); body = JSON.parse(text); }
        return real(target, text, ...rest);
      },
    });
    const release = acquire(home, SESSION, {waitMs: 0, platform, bootTime: () => { steps.push('부팅'); return ++clock; },
      bootId: () => { steps.push('부팅 식별값'); return NOW_BOOT_ID; }, startToken: () => { steps.push('표지'); return 'ps:x'; }});
    t.mock.restoreAll();
    assert.deepEqual(steps.slice(steps.indexOf('폴더')), ['폴더', '쓰기'], platform);
    assert.deepEqual(steps.slice(0, steps.indexOf('폴더')).sort(),
      ['부팅', '표지', ...(platform === 'linux' ? ['부팅 식별값'] : [])].sort(), platform);
    assert.ok(body.startedAt > body.bootTimeMs, '부팅 시각을 먼저 읽고 잡은 시각을 나중에 적는다');
    release();
    assert.equal(fs.existsSync(lock), false);
  }
});

test('폴더를 만든 직후 쓰기에 실패하면 빈 폴더를 치우고, 그 순간 끊겨 남은 빈 폴더는 시간이 지나도 저절로 치우지 않는다', t => {
  const home = newHome(), lock = recoveryLockPath(home, SESSION);
  hooked(t, {writeFileSync: real => (target, ...rest) => {
    if (path.dirname(String(target)) === lock) throw new Error('디스크 가득');
    return real(target, ...rest);
  }});
  assert.throws(() => acquireSendLock(home, SESSION, quiet), /디스크 가득/);
  t.mock.restoreAll();
  assert.equal(fs.existsSync(lock), false);
  fs.mkdirSync(lock);
  fs.utimesSync(lock, new Date(EARLIER), new Date(EARLIER));
  for (const acquire of [acquireSendLock, acquireRecoveryLock]) assert.equal(acquire(home, SESSION, quiet), null);
  assert.deepEqual(fs.readdirSync(lock), []);
});

test('푸는 도중 어디서 끊겨도 잠금 자리는 이미 비어 있어 다음 작업이 바로 얻는다', t => {
  for (const acquire of [acquireSendLock, acquireRecoveryLock]) for (const broken of ['unlinkSync', 'rmdirSync']) {
    const home = newHome(), lock = recoveryLockPath(home, SESSION), release = acquire(home, SESSION, quiet);
    hooked(t, {[broken]: () => () => { throw new Error('여기서 끊김'); }});
    release();
    t.mock.restoreAll();
    assert.equal(fs.existsSync(lock), false, broken);
    const [left, ...rest] = fs.readdirSync(path.dirname(lock));
    assert.match(left, /\.lock\.released-[0-9a-f-]{36}$/);
    assert.deepEqual(rest, []);
    const again = acquire(home, SESSION, {...quiet, waitMs: 0});
    assert.equal(typeof again, 'function', broken);
    again();
  }
});
