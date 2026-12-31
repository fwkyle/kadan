import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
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

// 환경값을 잠시 바꾼다.
function withEnv(env, run) {
  const keep = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]));
  Object.assign(process.env, env);
  try { return run(); } finally {
    for (const [name, value] of Object.entries(keep)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
}

// 가짜 시계: 기다림(Atomics.wait)과 조회가 쓴 시간만큼만 흐른다. 컴퓨터가 느려도 결과가 같다.
function withClock(run) {
  const {now} = Date, {wait} = Atomics;
  let at = 0;
  Date.now = () => at;
  Atomics.wait = (_array, _index, _value, ms) => { at += ms; return 'timed-out'; };
  try { return run(ms => { at += ms; }); } finally { Date.now = now; Atomics.wait = wait; }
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
  const timeouts = [];
  withEnv({KADAN_ALT_CHECK_MS: '700'}, () => withClock(() => {
    const finish = checkAlternateScreen({floor: tmuxFloor, session: 'kadan-x', warn: () => {},
      read: (_session, timeout) => { timeouts.push(timeout); return '0'; }});
    // 기다림이 끝날 때의 조회가 1ms로 잘려 0을 놓치지 않게 500ms는 둔다.
    assert.deepEqual(timeouts.splice(0), [700, 600, 500, 500, 500, 500, 500, 500]);
    assert.deepEqual(finish('rottie'), {alternateOn: 0});
    assert.deepEqual(timeouts, [700]);
  }));
  // 기다림이 500ms보다 짧으면 창을 연 뒤의 조회는 그 기다림까지만이다(500ms로 늘리지 않는다).
  withEnv({KADAN_ALT_CHECK_MS: '250'}, () => withClock(() => {
    timeouts.length = 0;
    const finish = checkAlternateScreen({floor: tmuxFloor, session: 'kadan-x', warn: () => {},
      read: (_session, timeout) => { timeouts.push(timeout); return '0'; }});
    assert.deepEqual(timeouts.splice(0), [500, 500, 500, 500]);
    assert.deepEqual(finish('rottie'), {alternateOn: 0});
    assert.deepEqual(timeouts, [250]);
  }));
  // 창을 연 뒤의 조회는 기다림이 길어도 1초까지다.
  withEnv({KADAN_ALT_CHECK_MS: '5000'}, () => withClock(() => {
    const after = [];
    const finish = checkAlternateScreen({floor: tmuxFloor, session: 'kadan-x', warn: () => {},
      read: (_session, timeout) => { after.push(timeout); return '0'; }});
    after.length = 0;
    finish('rottie');
    assert.deepEqual(after, [1000]);
  }));
});

test('tmux가 답하지 않아도 제한 시간 안에 끝나고 칸을 남기지 않는다(복원 잠금을 붙들지 않는다)', () => {
  // 실제 tmux 대신 60초 자는 가짜 명령을 PATH 앞에 둔다. 조회 하나라도 제한이 없으면 60초를 넘고,
  // 제한이 있으면 1초 안팎이라 느린 컴퓨터에서도 30초 상한에 여유가 있다.
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'alt-hung-')), keep = {};
  fs.writeFileSync(path.join(bin, 'tmux'), '#!/bin/sh\nexec sleep 60\n', {mode: 0o700});
  const env = {PATH: `${bin}${path.delimiter}${process.env.PATH}`, KADAN_ALT_CHECK_MS: '200', KADAN_SOCKET: 'alt-hung-test'};
  for (const name of Object.keys(env)) { keep[name] = process.env[name]; process.env[name] = env[name]; }
  try {
    const from = Date.now(), warnings = [];
    const finish = checkAlternateScreen({floor: tmuxFloor, session: 'kadan-x', warn: line => warnings.push(line)});
    assert.deepEqual([finish('rottie'), warnings], [{}, []]);
    assert.ok(Date.now() - from < 30_000, `${Date.now() - from}ms`);
  } finally {
    for (const [name, value] of Object.entries(keep)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
});

// 경계값. 아주 큰 값은 그만큼 기다리라는 뜻이라, 진짜 프로세스 시험에서는 1을 답해 바로 끝낸다.
const SMALL = ['501.5', '0.5'], HUGE = ['1e15', '1e300', '2147483648'], OFF = ['Infinity', '-Infinity', '-5', '0', '글자'];

test('기다림 값이 소수·너무 큰 수·무한이어도 실제 tmux 호출이 던지지 않는다(던지면 세션만 남고 start 기록이 빠진다)', () => {
  // 답하는 가짜 tmux를 PATH 앞에 둔다. 제한 시간 값의 검사는 진짜 spawnSync가 한다.
  // 작은 값은 0.5초 안에 답이 와야 읽히므로 못 읽음({})도 맞다. 정확한 값은 아래 가짜 시계 시험이 본다.
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'alt-value-')), called = path.join(bin, 'called');
  const run = (ms, answer, delay) => {
    fs.writeFileSync(path.join(bin, 'tmux'),
      `#!/bin/sh\n: > '${called}'\nsleep ${delay}\necho ${answer}\n`, {mode: 0o700});
    const PATH = `${bin}${path.delimiter}${process.env.PATH}`;
    return withEnv({PATH, KADAN_ALT_CHECK_MS: ms, KADAN_SOCKET: 'alt-value-test'},
      () => checkAlternateScreen({floor: tmuxFloor, session: 'kadan-x', warn: () => {}})('rottie'));
  };
  // 끄는 값을 먼저 본다: 가짜 tmux를 한 번도 부르지 않는다.
  for (const ms of OFF) assert.deepEqual([run(ms, '1', 0), fs.existsSync(called)], [{}, false], `KADAN_ALT_CHECK_MS=${ms}`);
  for (const delay of ['0', '0.6']) {
    for (const ms of SMALL) {
      for (const answer of [0, 1]) {
        const label = `KADAN_ALT_CHECK_MS=${ms} 답 ${answer} 지연 ${delay}초`, result = run(ms, answer, delay);
        assert.ok([{}, {alternateOn: answer}].some(ok => isDeepStrictEqual(result, ok)),
          `${label}: ${JSON.stringify(result)}`);
      }
    }
    // 큰 값은 제한이 20일을 넘어 늦은 답도 끝까지 받는다.
    for (const ms of HUGE) assert.deepEqual(run(ms, '1', delay), {alternateOn: 1}, `KADAN_ALT_CHECK_MS=${ms} 지연 ${delay}초`);
  }
  assert.equal(fs.existsSync(called), true, '가짜 tmux를 실제로 불렀다');
});

test('경계값마다 답 0·1·못 읽음의 판정과 경고가 정확하고, 넘기는 제한 시간은 1 이상 32비트 상한 이하의 정수다', () => {
  for (const ms of [...SMALL, ...HUGE, ...OFF]) {
    const off = OFF.includes(ms);
    // 답은 [창을 열기 전, 연 뒤]. 마지막은 처음에 못 읽고 창을 연 뒤에 1을 본 경우다.
    for (const [answers, expected] of [[['0', '0'], {alternateOn: 0}], [['1'], {alternateOn: 1}], [['', ''], {}],
      [['', '1'], {alternateOn: 1}]]) {
      const label = `KADAN_ALT_CHECK_MS=${ms} 답 ${JSON.stringify(answers)}`, timeouts = [], warnings = [];
      const result = withEnv({KADAN_ALT_CHECK_MS: ms}, () => withClock(pass => {
        // 조회가 받은 제한 시간을 다 쓰고 답한다: 아주 큰 값도 한 번에 기다림의 끝에 닿는다.
        const read = (_session, timeout) => { pass(timeout); return answers[timeouts.push(timeout) - 1]; };
        return checkAlternateScreen({floor: tmuxFloor, session: 'kadan-x', warn: line => warnings.push(line), read})('rottie');
      }));
      assert.deepEqual(result, off ? {} : expected, label);
      assert.equal(warnings.length, !off && expected.alternateOn === 1 ? 1 : 0, label);
      // 1이면 첫 조회로 끝나고, 아니면 창을 연 뒤 한 번 더 읽는다.
      assert.equal(timeouts.length, off ? 0 : answers.length, label);
      assert.ok(timeouts.every(value => Number.isInteger(value) && value >= 1 && value <= 2_147_483_647),
        `${label}: ${JSON.stringify(timeouts)}`);
    }
  }
});
