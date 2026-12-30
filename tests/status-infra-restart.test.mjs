// Why: 감시기는 start가 아니라 revive로 다시 띄운 것을 적는다(revive.mjs). kadan status가 그것을 보지 않아, 옛 start가 남은 홈에서
// `kadan restart watch`로 정상 재시작한 감시기가 PID변경(사고)으로 보였다(2026-12-31). 역할 세션의 진짜 PID변경은 그대로여야 한다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {floor} from '../src/floor.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {restartInfra} from '../src/infra-restart.mjs';
import {storageObservation} from '../src/storage-observation.mjs';
import {cmdStatus} from '../src/commands/status.mjs';

const newHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-status-infra-'));
const start = (role, panePid) => ({kind: 'start', floor: 'tmux', role, session: `kadan-${role}`, panePid,
  by: '사람', cmd: 'claude --model opus', harness: 'claude', model: 'opus'});
const revive = (target, extra = {}) => (
  {kind: 'revive', target, reason: 'restart', result: 'started', by: '사람', ...extra});

// 원장 줄을 차례로 쌓은 홈에서 살아 있는 PID가 pid일 때 그 역할의 status 줄
function lineOf(home, role, pid, floorName = 'tmux') {
  const saved = {home: process.env.KADAN_HOME, list: floor.list, name: floor.name, log: console.log}, lines = [];
  const before = storageObservation(home).read.count;
  try {
    process.env.KADAN_HOME = home;
    floor.name = floorName;
    floor.list = () => [{session: `kadan-${role}`, pid, attached: '0', created: 1_700_000_000,
      terminalId: 't', state: 'idle'}];
    console.log = line => lines.push(line);
    cmdStatus();
  } finally {
    process.env.KADAN_HOME = saved.home; console.log = saved.log;
    floor.list = saved.list; floor.name = saved.name;
  }
  assert.equal(storageObservation(home).read.count - before, 1, '원장 읽기는 한 번이다');
  assert.equal(lines.length, 1);
  return lines[0];
}
const shown = (entries, role, pid, floorName) => {
  const home = newHome();
  for (const entry of entries) appendLedger(entry, home);
  return lineOf(home, role, pid, floorName);
};

for (const role of ['watch', '디코']) for (const floorName of ['tmux', 'herdr']) {
  test(`${role}(${floorName}): 옛 start 뒤에 다시 띄운 기록이 있으면 PID변경이 아니라 기록없음이고 옛 모델도 보이지 않는다`, () => {
    for (const reason of ['restart', '세션 없음']) {
      const line = shown([start(role, '59239'), revive(role, {reason})], role, '89409', floorName);
      assert.doesNotMatch(line, /PID변경|59239/);
      assert.match(line, /기록없음 {2}모름 · 모름 · 모름$/);
    }
  });
}

test('다시 띄우지 못한 기록은 옛 start와의 비교를 지우지 않는다', () => {
  for (const result of ['failed', 'unverified', 'capped', 'held', 'reused']) {
    const line = shown([start('watch', '59239'), revive('watch', {result})], 'watch', '89409');
    assert.match(line, /PID변경\(59239→89409\)/, result);
  }
});

test('다시 띄운 뒤에 새 start가 기록되면 그 PID와 다시 비교한다', () => {
  const entries = [start('watch', '59239'), revive('watch'), start('watch', '70000')];
  assert.match(shown(entries, 'watch', '70000'), /PID일치/);
  assert.match(shown(entries, 'watch', '70001'), /PID변경\(70000→70001\)/);
});

test('역할 세션의 PID변경은 어떤 revive가 섞여도 그대로다', () => {
  for (const role of ['비서', '대시보드', 'p-작업자', 'p-검수자', 'p-감독', 'p-슈퍼감독', 'p-solo-1', 'watch-2']) {
    for (const extra of [[], [revive(role)], [revive('watch')], [revive('watch', {session: `kadan-${role}`})]]) {
      const line = shown([start(role, '100'), ...extra], role, '200');
      assert.match(line, /PID변경\(100→200\) {2}claude · opus · claude \(시작 기록 기준\)$/,
        `${role} ${JSON.stringify(extra)}`);
    }
  }
});

// 진짜 재시작 본체가 원장에 남기는 순서로 본다. 끄기·띄우기만 가짜이고, 대시보드는 실제처럼 stop(restart)과 start를 적는다.
async function restarted(home, target, pid) {
  const session = `kadan-${target}`;
  const result = await restartInfra({home, target, waitMs: 0, stableMs: 0, pollMs: 1, deps: {
    stop: () => {
      if (target === '대시보드') appendLedger({kind: 'stop', role: target, session, restart: true, by: '사람'}, home);
    },
    start: () => { if (target === '대시보드') appendLedger(start(target, pid), home); return 'started'; },
    verify: async () => pid, notify: () => {}, record: entry => appendLedger(entry, home)}});
  assert.equal(result.ok, true, result.message);
}
test('kadan restart 대시보드: start 뒤에 revive가 붙어도 PID일치이고, 그 뒤 진짜로 바뀌면 PID변경이다', async () => {
  const home = newHome();
  appendLedger(start('대시보드', '100'), home);
  await restarted(home, '대시보드', '200');
  assert.deepEqual(readLedger(home).map(entry => entry.kind), ['start', 'stop', 'start', 'revive']);
  assert.match(lineOf(home, '대시보드', '200'), /PID일치/);
  assert.match(lineOf(home, '대시보드', '300'), /PID변경\(200→300\)/);
});
test('kadan restart watch: start를 새로 쓰지 않고 revive만 남으며 status는 PID변경이라 하지 않는다', async () => {
  const home = newHome();
  appendLedger(start('watch', '59239'), home);
  await restarted(home, 'watch', '89409');
  assert.deepEqual(readLedger(home).map(entry => entry.kind), ['start', 'revive']);
  assert.match(lineOf(home, 'watch', '89409'), /기록없음/);
});
