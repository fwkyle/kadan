import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import cp, {spawn, spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {syncBuiltinESMExports} from 'node:module';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import {runTestFile} from './helpers/run-file.mjs';
import {markedChildren, signalChild, stopChild} from './helpers/child-cleanup.mjs';

const gone = pid => {
  const r = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], {encoding: 'utf8'});
  return r.status === 1 || (r.status === 0 && r.stdout.trim().startsWith('Z'));
};
// 시험 자식의 수명. 아래의 어떤 기다림보다 길다: 그 전에 사라졌다면 스스로 끝난 것이 아니라 정리된 것이다.
const LIFETIME_MS = 60_000;
async function untilGone(pid, ms = 15_000) {
  const end = Date.now() + ms;
  while (!gone(pid) && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 50));
  return gone(pid);
}
const readInfo = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
// 파일 상한의 시계만 "자식이 다 떴다"는 사건에 맞춘다. 상한이 고정 시간이면 바쁜 맥에서 자식이 뜨기 전에 끊긴다.
function limitWhen(t, timeoutMs, ready) {
  const original = globalThis.setTimeout, giveUp = Date.now() + 30_000;
  let over = false;
  t.after(() => { over = true; });
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms !== timeoutMs) return original(fn, ms, ...args);
    const poll = () => { if (over) return; if (ready() || Date.now() > giveUp) fn(); else original(poll, 50); };
    return original(poll, 50);
  });
}
// 실행기가 놓친 자식만 끈다. 적어 둔 PID는 그사이 남의 것이 됐을 수 있어 쓰지 않는다: 시험마다 새로 만든 표지로 찾고
// signalChild가 신호 직전에 신원을 다시 본다. 조회가 실패하면 신호 없이 실패한다.
const ownerMarker = () => `KADAN_BOUND_OWNER_${randomUUID().replaceAll('-', '')}`;
function killAfter(t, marker) {
  t.after(async () => {
    for (const row of markedChildren(marker)) {
      if (signalChild(row, marker, 'SIGKILL')) assert.ok(await untilGone(row.pid), `PID ${row.pid} 정리`);
    }
  });
}
function fixture(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-bound-'));
  const file = path.join(dir, 'fake.test.mjs'), info = path.join(dir, 'pids.json');
  fs.writeFileSync(file, `import test from 'node:test'; import fs from 'node:fs';
import {spawn} from 'node:child_process';
test('fake', async () => { ${body} });`);
  return {file, info};
}

test('남은 자식 정리: 번호 재사용·표지 소실·조회 실패에는 신호를 보내지 않고 본인 자식만 한 번 끈다', async t => {
  const marker = ownerMarker(), pid = 999999999;
  const row = (second, owner = marker) =>
    ({status: 0, stdout: `${pid} Thu Oct 29 10:00:0${second} 2026 node fixture ${owner}=1`});
  const none = {status: 1, stdout: ''}, failed = {status: null, stdout: null, error: new Error('EAGAIN')};
  const ps = cp.spawnSync, kill = process.kill;
  let answers, calls;
  t.after(() => { cp.spawnSync = ps; process.kill = kill; syncBuiltinESMExports(); });
  cp.spawnSync = () => answers.shift();
  process.kill = (...args) => { calls.push(args); return true; };
  syncBuiltinESMExports();
  // 조회 순서: 표지로 찾은 목록, 신호 직전 재확인, 끝났는지 확인 두 번.
  for (const [label, queries, sent, error] of [
    ['본인 자식', [row(0), row(0), none, none], [[pid, 'SIGKILL']]],
    ['번호 재사용', [row(0), row(1)], []],
    ['표지 소실', [row(0), row(0, 'OTHER')], []],
    ['이미 종료', [row(0), none], []],
    ['처음부터 남의 것', [row(0, 'OTHER')], []],
    ['목록 조회 실패', [failed], [], /신원 조회 실패/],
    ['재확인 조회 실패', [row(0), failed], [], /신원 조회 실패/],
  ]) {
    let clean;
    answers = queries; calls = [];
    killAfter({after: fn => { clean = fn; }}, marker);
    if (error) await assert.rejects(clean, error, label); else await clean();
    assert.deepEqual(calls, sent, label);
    assert.equal(answers.length, 0, `${label}: 조회 횟수`);
  }
});

// 두 번째는 바쁜 맥처럼 전체 목록 ps가 1초를 넘기는 경우다. 목록을 못 읽으면 자식을 알리지도 끄지도 못한다.
for (const slowPs of [false, true])
test(`파일 상한: 단언 실패 뒤 남은 자식·detached 손자까지 끝내고 파일과 PID를 알린다${slowPs ? ' (ps가 1.3초 걸려도)' : ''}`, async t => {
  const f = fixture('');
  if (slowPs) {
    const bin = path.join(path.dirname(f.file), 'bin'), inherited = process.env.PATH;
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'ps'), `#!/bin/sh
if [ "$1" = axeww ]; then sleep 1.3; fi
PATH=${JSON.stringify(inherited)} exec ps "$@"
`, {mode: 0o755});
    process.env.PATH = `${bin}${path.delimiter}${inherited}`;
    t.after(() => { process.env.PATH = inherited; });
  }
  fs.writeFileSync(f.file, `import test from 'node:test'; import fs from 'node:fs';
import {spawn} from 'node:child_process';
test('fake', async () => {
  const child = spawn(process.execPath, ['-e',
    "process.on('SIGTERM',()=>{}); console.log('ready'); setTimeout(()=>{},${LIFETIME_MS})"],
    {detached:true, stdio:['ignore','pipe','ignore']});
  await new Promise(r=>child.stdout.once('data',r));
  fs.writeFileSync(${JSON.stringify(f.info)}, JSON.stringify([process.pid,child.pid]));
  throw new Error('단언 실패를 흉내 낸다');
});`);
  const messages = [], start = Date.now(), marker = ownerMarker();
  killAfter(t, marker);
  limitWhen(t, 2000, () => readInfo(f.info));
  const code = await runTestFile(f.file, {env: {...process.env, [marker]: '1'}, timeoutMs: 2000,
    stdio: 'ignore', report: message => messages.push(message)});
  assert.equal(code, 1);
  assert.ok(Date.now() - start < LIFETIME_MS, '자식의 수명이 끝나기를 기다리지 않는다');
  const pids = JSON.parse(fs.readFileSync(f.info, 'utf8'));
  assert.match(messages.join('\n'), /파일 종료 상한 2000ms 초과/);
  assert.ok(messages.some(m => m.includes(f.file)));
  for (const pid of pids) {
    assert.ok(messages.some(m => m.includes(String(pid))), `PID ${pid} 진단: ${messages.join(' / ')}`);
    assert.ok(await untilGone(pid), `PID ${pid} 종료: ${messages.join(' / ')}`);
  }
});

test('파일 상한: 정상 성공과 정상 실패의 종료 코드는 유지한다', async () => {
  for (const [body, code] of [['', 0], ["throw new Error('expected')", 1]]) {
    const {file} = fixture(body);
    assert.equal(await runTestFile(file, {env: process.env, timeoutMs: 60_000, stdio: 'ignore'}), code);
  }
});

test('파일 상한: 중간 부모가 끝난 detached 자손을 정리하고 무관한 자식은 보존한다', async t => {
  const f = fixture('');
  const middle = path.join(path.dirname(f.file), 'middle.mjs');
  fs.writeFileSync(middle, `import {spawn} from 'node:child_process'; import fs from 'node:fs';
const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},${LIFETIME_MS})'],
  {detached:true, stdio:'ignore'});
child.unref();
fs.writeFileSync(${JSON.stringify(f.info)}, JSON.stringify({pid:child.pid,parent:process.pid}));`);
  fs.writeFileSync(f.file, `import test from 'node:test'; import {spawn} from 'node:child_process';
import {once} from 'node:events';
test('orphan', async () => {
  const p = spawn(process.execPath, [${JSON.stringify(middle)}], {stdio:'ignore'});
  await once(p, 'exit');
  setTimeout(()=>{},${LIFETIME_MS});
  throw new Error('expected');
});`);
  const sentinel = spawn(process.execPath, ['-e', `setTimeout(()=>{},${LIFETIME_MS})`], {stdio: 'ignore'});
  t.after(() => stopChild(sentinel));
  const messages = [], started = Date.now(), marker = ownerMarker();
  killAfter(t, marker);
  // 중간 부모가 끝나 손자가 부모를 잃은 뒤에 상한이 온다.
  limitWhen(t, 1000, () => { const info = readInfo(f.info); return info && gone(info.parent); });
  const code = await runTestFile(f.file, {env: {...process.env, [marker]: '1'}, timeoutMs: 1000,
    stdio: 'ignore', report: message => messages.push(message)});
  const {pid, parent} = JSON.parse(fs.readFileSync(f.info));
  assert.equal(code, 1);
  assert.ok(gone(parent), '상한 전에 중간 부모 종료');
  assert.ok(messages.some(message => message.includes(String(pid))), `분리된 자손 진단: ${messages.join(' / ')}`);
  assert.ok(await untilGone(pid), '분리된 자손 종료');
  assert.equal(gone(sentinel.pid), false, '파일별 표지가 없는 형제는 유지');
  assert.ok(Date.now() - started < LIFETIME_MS, '자손의 수명이 끝나기를 기다리지 않는다');
});

test('finally 정리는 단언 실패에도 실행되며 SIGTERM 무응답에는 SIGKILL을 쓴다', async () => {
  const child = spawn(process.execPath, ['-e',
    "process.on('SIGTERM',()=>{}); console.log('ready'); setTimeout(()=>{},10000)"],
  {stdio: ['ignore', 'pipe', 'ignore']});
  try {
    await once(child.stdout, 'data');
    await assert.rejects(async () => {
      try { assert.fail('expected'); } finally { await stopChild(child, 100); }
    }, /expected/);
    assert.equal(child.signalCode, 'SIGKILL');
    assert.ok(gone(child.pid));
  } finally { await stopChild(child); }
});

test('실제 실행기 파일 상한은 단언 실패 뒤 남은 유한 타이머를 기다리지 않는다', () => {
  const ready = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'run-bound-ready-')), 'ready');
  const f = fixture(`
    spawn(process.execPath, ['-e', 'setTimeout(()=>{},${LIFETIME_MS})']);
    fs.writeFileSync(${JSON.stringify(ready)}, 'x');
    throw new Error('expected assertion failure');
  `);
  const inject = path.join(path.dirname(f.file), 'clock.mjs');
  // 실행기의 파일 상한만 자식이 뜬 사건에 맞춘다. Node 시험 자식의 실행 인자·환경은 바꾸지 않는다.
  fs.writeFileSync(inject, `import fs from 'node:fs';
const original = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  if (ms !== 300_000) return original(fn, ms, ...args);
  const poll = () => fs.existsSync(${JSON.stringify(ready)}) ? fn() : original(poll, 25);
  return original(poll, 25);
};`);
  const runner = process.env.KADAN_BOUND_RUNNER ?? fileURLToPath(new URL('./run.mjs', import.meta.url));
  const env = {...process.env}; delete env.NODE_TEST_CONTEXT;
  const started = Date.now();
  const result = spawnSync(process.execPath, ['--import', inject, runner, f.file],
    {env, encoding: 'utf8', timeout: 45_000});
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /파일 종료 상한 .*남은 자식 PID/);
  assert.ok(result.stderr.includes(f.file));
  assert.ok(Date.now() - started < LIFETIME_MS, '자식의 수명보다 먼저 실패로 끝난다');
});
