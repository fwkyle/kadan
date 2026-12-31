// KDN-TODO-240-(2): `kadan start`가 시작 기록을 남기지 못했을 때, 이번 호출이 만든 세션만 닫는다(잠긴 규칙 4).
// 창을 여는 사이 방금 만든 프로세스가 사라지고 같은 이름에 다른 프로세스가 떴을 수 있다. reopen(tests/reopen.test.mjs)과 같은 기준이다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {closeUnrecordedStart} from '../src/commands/start.mjs';

const session = 'kadan-w';
function close({created = '200', current = () => '200', stop = () => {}} = {}) {
  const stopped = [];
  const floor = {pid: current, stop: name => { stopped.push(name); stop(); }};
  return {text: closeUnrecordedStart({floor, session, evidence: {panePid: created}}), stopped};
}

test('방금 만든 세션이면 닫고, 닫지 못하면 그대로 알린다', () => {
  assert.deepEqual(close(), {text: '방금 만든 kadan-w을 닫았다', stopped: [session]});
  assert.deepEqual(close({created: 200}).stopped, [session], 'PID가 숫자여도 같은 프로세스다');
  const failed = close({stop: () => { throw new Error('tmux 실패'); }});
  assert.equal(failed.text, '방금 만든 kadan-w을 닫지 못했다(직접 확인)');
});

test('그사이 같은 이름으로 뜬 다른 프로세스는 끄지 않고 알린다', () => {
  const {text, stopped} = close({current: () => '999'});
  assert.deepEqual(stopped, []);
  assert.match(text, /이번 호출이 만든 프로세스\(pane PID 200\)가 아니라서\(지금 999\) 닫지 않았다\(직접 확인\)/);
});

test('PID를 확인하지 못하면 끄지 않고 알린다(빈 값끼리 같은 것은 근거가 아니다)', () => {
  for (const input of [{current: () => { throw new Error('tmux 조회 실패'); }}, {current: () => ''}, {created: '', current: () => ''},
    {created: null, current: () => null}, {created: null}]) {
    const {text, stopped} = close(input);
    assert.deepEqual(stopped, []);
    assert.match(text, /방금 만든 kadan-w인지 확인하지 못해 닫지 않았다\(직접 확인/);
  }
});
