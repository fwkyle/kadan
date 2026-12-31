import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {checkAlternateScreen} from '../src/alternate-screen.mjs';
import {tmuxFloor} from '../src/floor-tmux.mjs';

// 읽기는 모두 끼워 넣은 가짜다. 실제 tmux는 부르지 않는다(실제 왕복은 relaunch-records-tmux.test.mjs).
function check({floor = tmuxFloor, ms = '150', values = []}) {
  const prior = process.env.KADAN_ALT_CHECK_MS, warnings = [];
  let reads = 0;
  process.env.KADAN_ALT_CHECK_MS = ms;
  try {
    const finish = checkAlternateScreen({floor, session: 'kadan-x', warn: line => warnings.push(line),
      read: () => values[Math.min(reads++, values.length - 1)]});
    return {finish, warnings, reads: () => reads};
  } finally {
    if (prior === undefined) delete process.env.KADAN_ALT_CHECK_MS; else process.env.KADAN_ALT_CHECK_MS = prior;
  }
}

test('이름만 tmux인 모의 바닥·herdr·확인 끔(0)에서는 읽지 않고 칸도 남기지 않는다', () => {
  for (const options of [{floor: {name: 'tmux'}}, {floor: {...tmuxFloor}}, {floor: {name: 'herdr'}}, {ms: '0'}]) {
    const c = check({...options, values: ['1']});
    assert.deepEqual([c.finish('rottie'), c.reads(), c.warnings], [{}, 0, []]);
  }
});

test('1이면 기다리지 않고 1·경고 한 번, 0이면 0, 못 읽으면 칸 없음', () => {
  const on = check({values: ['1']});
  assert.deepEqual([on.finish('hidden'), on.reads(), on.warnings.length], [{alternateOn: 1}, 1, 1]);
  const off = check({values: ['0']});
  assert.deepEqual([off.finish('hidden'), off.warnings], [{alternateOn: 0}, []]);
  const unknown = check({values: ['']});
  assert.deepEqual([unknown.finish('manual'), unknown.warnings], [{}, []]);
});

test('창을 실제로 열었을 때만 한 번 더 읽어, 탭이 붙은 뒤 바꾼 것도 1로 적는다', () => {
  for (const [method, expected] of [['rottie', 1], ['manual', 0], ['hidden', 0], [undefined, 0]]) {
    const values = ['0'], c = check({values});
    values[0] = '1';
    assert.deepEqual(c.finish(method), {alternateOn: expected}, String(method));
  }
});

test('조회마다 제한 시간을 넘긴다: 창 열기 전은 남은 시간(마지막 조회도 답할 틈은 둔다), 연 뒤는 기다림 한도 이하', () => {
  const prior = process.env.KADAN_ALT_CHECK_MS, timeouts = [];
  process.env.KADAN_ALT_CHECK_MS = '250';
  try {
    const finish = checkAlternateScreen({floor: tmuxFloor, session: 'kadan-x', warn: () => {},
      read: (_session, timeout) => { timeouts.push(timeout); return '0'; }});
    const before = timeouts.splice(0);
    assert.ok(before.length >= 2 && before.every(ms => ms > 0 && ms <= 500), JSON.stringify(before));
    assert.ok(before.at(-1) >= 100, '기다림이 끝날 때의 조회가 1ms로 잘려 0을 놓치지 않는다');
    assert.deepEqual(finish('rottie'), {alternateOn: 0});
    assert.ok(timeouts.length === 1 && timeouts[0] > 0 && timeouts[0] <= 250, JSON.stringify(timeouts));
  } finally {
    if (prior === undefined) delete process.env.KADAN_ALT_CHECK_MS; else process.env.KADAN_ALT_CHECK_MS = prior;
  }
});

test('tmux가 답하지 않아도 제한 시간 안에 끝나고 칸을 남기지 않는다(복원 잠금을 붙들지 않는다)', () => {
  // 실제 tmux 대신 8초 자는 가짜 명령을 PATH 앞에 둔다. 제한이 없으면 조회 두 번에 16초가 걸린다.
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'alt-hung-')), keep = {};
  fs.writeFileSync(path.join(bin, 'tmux'), '#!/bin/sh\nexec sleep 8\n', {mode: 0o700});
  const env = {PATH: `${bin}${path.delimiter}${process.env.PATH}`, KADAN_ALT_CHECK_MS: '200', KADAN_SOCKET: 'alt-hung-test'};
  for (const name of Object.keys(env)) { keep[name] = process.env[name]; process.env[name] = env[name]; }
  try {
    const from = Date.now(), warnings = [];
    const finish = checkAlternateScreen({floor: tmuxFloor, session: 'kadan-x', warn: line => warnings.push(line)});
    assert.deepEqual([finish('rottie'), warnings], [{}, []]);
    assert.ok(Date.now() - from < 6000, `${Date.now() - from}ms`);
  } finally {
    for (const [name, value] of Object.entries(keep)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
});

test('기다림 값이 소수·너무 큰 수·무한이어도 실제 tmux 호출이 던지지 않는다(던지면 세션만 남고 start 기록이 빠진다)', () => {
  // 답하는 가짜 tmux를 PATH 앞에 둔다. 제한 시간 값의 검사는 진짜 spawnSync가 한다.
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'alt-value-')), keep = {};
  const env = {PATH: `${bin}${path.delimiter}${process.env.PATH}`, KADAN_ALT_CHECK_MS: '0', KADAN_SOCKET: 'alt-value-test'};
  for (const name of Object.keys(env)) { keep[name] = process.env[name]; process.env[name] = env[name]; }
  // 아주 큰 값은 그만큼 기다리라는 뜻이라 1을 답해 바로 끝낸다.
  const cases = [['501.5', '0', {alternateOn: 0}], ['0.5', '0', {alternateOn: 0}], ['501.5', '1', {alternateOn: 1}],
    ['1e15', '1', {alternateOn: 1}], ['1e300', '1', {alternateOn: 1}], ['2147483648', '1', {alternateOn: 1}],
    ['Infinity', '1', {}], ['-Infinity', '1', {}], ['-5', '1', {}], ['0', '1', {}], ['글자', '1', {}]];
  try {
    for (const [ms, answer, expected] of cases) {
      fs.writeFileSync(path.join(bin, 'tmux'), `#!/bin/sh\necho ${answer}\n`, {mode: 0o700});
      process.env.KADAN_ALT_CHECK_MS = ms;
      const finish = checkAlternateScreen({floor: tmuxFloor, session: 'kadan-x', warn: () => {}});
      assert.deepEqual(finish('rottie'), expected, `KADAN_ALT_CHECK_MS=${ms} 답 ${answer}`);
    }
  } finally {
    for (const [name, value] of Object.entries(keep)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
});

test('조회에 넘기는 제한 시간은 늘 1 이상 32비트 상한 이하의 정수다', () => {
  for (const ms of ['501.5', '0.5', '1e15', '2147483648']) {
    const prior = process.env.KADAN_ALT_CHECK_MS, timeouts = [];
    process.env.KADAN_ALT_CHECK_MS = ms;
    try {
      // 첫 조회는 못 읽고 다음부터 1: 큰 값에서도 바로 끝난다.
      const read = (_session, timeout) => { timeouts.push(timeout); return timeouts.length > 1 ? '1' : ''; };
      checkAlternateScreen({floor: tmuxFloor, session: 'kadan-x', warn: () => {}, read})('rottie');
    } finally {
      if (prior === undefined) delete process.env.KADAN_ALT_CHECK_MS; else process.env.KADAN_ALT_CHECK_MS = prior;
    }
    assert.ok(timeouts.length > 1 && timeouts.every(value => Number.isInteger(value) && value >= 1 && value <= 2_147_483_647),
      `${ms}: ${JSON.stringify(timeouts)}`);
  }
});
