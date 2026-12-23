import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { assertSingleWatch, watchProcessName } from '../src/watch-system.mjs';
import { readWatchProcesses } from '../src/watch-overview.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-per-home-'));
const mk = (...p) => { const d = path.join(tmp, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
const defaultHome = mk('real-default');
const linkToDefault = path.join(tmp, 'link-default');
fs.symlinkSync(defaultHome, linkToDefault);
const otherA = mk('a', 'test');
const otherB = mk('b', 'test');
const ps = (...lines) => () => ({ status: 0, stdout: lines.join('\n') });
const name = (home) => watchProcessName(home, defaultHome);

test('기본 홈 감시기 이름은 정확히 kadan-watch', () => {
  assert.equal(name(defaultHome), 'kadan-watch');
  assert.equal(name(undefined), 'kadan-watch');
});

test('링크로 가리킨 기본 홈도 기본으로 판정한다', () => {
  assert.equal(name(linkToDefault), 'kadan-watch');
  assert.equal(watchProcessName(defaultHome, linkToDefault), 'kadan-watch');
});

test('폴더 이름이 같은 두 홈은 서로 다른 이름이다', () => {
  const a = name(otherA), b = name(otherB);
  assert.match(a, /^kadan-watch:test-[0-9a-f]{16}$/);
  assert.match(b, /^kadan-watch:test-[0-9a-f]{16}$/);
  assert.notEqual(a, b);
  assert.equal(name(otherA), a);
});

test('기본 홈끼리는 중복을 거절한다', () => {
  assert.throws(() => assertSingleWatch(ps('999999 kadan-watch'), name(defaultHome)), /PID 999999/);
});

test('다른 홈은 기본 홈 감시기가 있어도 시작할 수 있다', () => {
  assert.doesNotThrow(() => assertSingleWatch(ps('999999 kadan-watch'), name(otherA)));
});

test('같은 다른 홈끼리는 중복을 거절하고 다른 다른 홈은 허용한다', () => {
  const a = name(otherA), b = name(otherB);
  assert.throws(() => assertSingleWatch(ps(`999999 ${a}`), a), /PID 999999/);
  assert.doesNotThrow(() => assertSingleWatch(ps(`999999 ${a}`), b));
});

test('상태 표시는 기본 홈에서 지금처럼 정확한 이름만 읽는다', () => {
  const out = [
    ' 42 Mon Sep  7 00:00:00 2026 kadan-watch',
    '43 Mon Sep  7 00:00:00 2026 node test-kadan-watch',
    `44 Mon Sep  7 00:00:00 2026 ${name(otherA)}`,
  ].join('\n');
  const spawn = () => ({ status: 0, stdout: out });
  assert.deepEqual(readWatchProcesses(spawn).map((p) => p.pid), [42]);
  assert.deepEqual(readWatchProcesses(spawn, 'kadan-watch').map((p) => p.pid), [42]);
});

test('상태 표시는 다른 홈에서 자기 홈 감시기만 찾는다', () => {
  const a = name(otherA), b = name(otherB);
  const out = [
    '42 Mon Sep  7 00:00:00 2026 kadan-watch',
    `44 Mon Sep  7 00:00:00 2026 ${a}`,
    `45 Mon Sep  7 00:00:00 2026 ${b}`,
  ].join('\n');
  const spawn = () => ({ status: 0, stdout: out });
  assert.deepEqual(readWatchProcesses(spawn, a).map((p) => p.pid), [44]);
});

// HW-7-home-review 중요 1: 폴더 이름이 같고 옛 6자 해시가 겹치는 두 경로가 같은 이름을 받았다.
const COLLIDE_A = '/private/var/folders/3l/x49b4bqd7nsbm9yrv4975_980000gn/T/hw7-independent-MfF2gN/collision-1989/test';
const COLLIDE_B = '/private/var/folders/3l/x49b4bqd7nsbm9yrv4975_980000gn/T/hw7-independent-MfF2gN/collision-2405/test';
const sha6 = (p) => createHash('sha256').update(p).digest('hex').slice(0, 6);

test('옛 6자 해시가 겹치던 두 홈이 서로 다른 이름을 받는다', () => {
  assert.equal(sha6(COLLIDE_A), 'f5d263');
  assert.equal(sha6(COLLIDE_B), 'f5d263');
  const a = name(COLLIDE_A), b = name(COLLIDE_B);
  assert.notEqual(a, b);
  assert.throws(() => assertSingleWatch(ps(`999999 ${a}`), a), /PID 999999/);
  assert.doesNotThrow(() => assertSingleWatch(ps(`999999 ${a}`), b));
  const out = `44 Mon Sep  7 00:00:00 2026 ${a}\n45 Mon Sep  7 00:00:00 2026 ${b}`;
  assert.deepEqual(readWatchProcesses(() => ({ status: 0, stdout: out }), a).map((p) => p.pid), [44]);
});

// TODO:KDN-TODO-825 5번: process.title은 처음 명령줄 길이까지만 바뀐다(macOS·리눅스). 짧은 명령줄로 켠 다른 홈의 감시기는
// 이름 끝의 해시가 잘려 같은 감시기를 못 찾았다. macOS의 ps는 이름이 명령줄 자리를 채우면 뒤에 환경까지 붙인다.
// ps 원문은 환경이 섞일 수 있어 단언 메시지에 넣지 않는다(PID와 참·거짓만 비교한다).
const shortDir = mk('short');
for (const file of ['cli.mjs', 'w.mjs']) fs.writeFileSync(path.join(shortDir, file), `
const {assertSingleWatch} = await import(process.env.SYSTEM);
const {spawnSync} = await import('node:child_process');
try { assertSingleWatch(spawnSync, process.env.NAME); console.log('ready'); setInterval(() => {}, 1000); }
catch (error) { console.log(error.message); }
`);
async function shortWatch(t, home, args = ['cli.mjs', 'watch']) {
  const child = spawn('node', args, { cwd: shortDir, stdio: ['ignore', 'pipe', 'inherit'], env: {
    PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, NAME: name(home),
    SYSTEM: new URL('../src/watch-system.mjs', import.meta.url).href } });
  t.after(() => child.kill());
  const [line] = await once(child.stdout, 'data');
  return { pid: child.pid, said: String(line).trim() };
}

test('명령줄이 짧아 이름이 잘려도 같은 홈의 두 번째 감시기를 거절하고, 이름이 같은 다른 폴더의 홈은 허용한다', async t => {
  const first = await shortWatch(t, otherA);
  assert.equal(first.said, 'ready');
  const again = await shortWatch(t, otherA);
  assert.equal(again.said, `watch가 이미 실행 중이다 (PID ${first.pid})`);
  const other = await shortWatch(t, otherB);
  assert.equal(other.said, 'ready');
  const pids = home => readWatchProcesses(spawnSync, name(home)).map((p) => p.pid);
  assert.deepEqual(pids(otherA), [first.pid]);
  assert.deepEqual(pids(otherB), [other.pid]);
  assert.equal(pids(defaultHome).some((pid) => [first.pid, other.pid].includes(pid)), false, '기본 홈 감시기로 세지 않는다');
});

test('명령줄이 긴 감시기와 짧은 감시기도 같은 홈이면 서로 찾는다', async t => {
  const long = await shortWatch(t, otherA, ['cli.mjs', 'watch', 'x'.repeat(80)]);
  assert.equal(long.said, 'ready');
  const short = await shortWatch(t, otherA);
  assert.equal(short.said, `watch가 이미 실행 중이다 (PID ${long.pid})`);
  assert.deepEqual(readWatchProcesses(spawnSync, name(otherA)).map((p) => p.pid), [long.pid]);
});

test('해시가 몇 글자도 안 남을 만큼 명령줄이 짧으면 시작하지 않는다(중복을 막을 수 없다)', async t => {
  const tiny = await shortWatch(t, otherA, ['w.mjs', 'watch']);
  assert.match(tiny.said, /명령줄이 너무 짧아/);
  assert.deepEqual(readWatchProcesses(spawnSync, name(otherA)), []);
});

test('짧은 이름과 뒤에 환경이 붙은 줄도 그 홈의 감시기로 읽고, 다른 홈·기본 홈·6자 미만 해시는 아니다', () => {
  const a = name(otherA), b = name(otherB), short = (full) => `kadan-watch:${full.slice(-16)}`;
  const lines = [a, `${a} PATH=/x`, short(a), `${short(a)} PATH=/x`, short(a).slice(0, 18),
    short(a).slice(0, 17), 'kadan-watch:', 'kadan-watch:test-', short(b), b,
    'kadan-watch', 'kadan-watch PATH=/x', `node ${a}`];
  const out = lines.map((line, i) => `${i + 1} Mon Sep  7 00:00:00 2026 ${line}`).join('\n');
  const found = (who) => readWatchProcesses(() => ({ status: 0, stdout: out }), who).map((p) => p.pid);
  assert.deepEqual(found(a), [1, 2, 3, 4, 5]);
  assert.deepEqual(found(b), [9, 10]);
  assert.deepEqual(found('kadan-watch'), [11], '기본 홈은 지금처럼 정확히 같은 줄만');
});
