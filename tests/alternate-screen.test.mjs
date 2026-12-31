import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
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
