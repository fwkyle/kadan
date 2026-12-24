// 끝나는 중인 자식이 아직 파일을 쓰는 임시 폴더도 지우는지 본다(2026-12-24 isolated-home의 ENOTEMPTY).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {removeTree} from './helpers/remove-tree.mjs';

// 삭제가 폴더를 비운 직후 자식이 한 조각을 더 쓴 상황을 고정한다: 앞의 몇 번만 rmSync가 ENOTEMPTY로 실패한다.
function lateWriter(t, failures, code = 'ENOTEMPTY') {
  const original = fs.rmSync;
  const state = {calls: 0};
  t.mock.method(fs, 'rmSync', (...args) => {
    if (state.calls++ < failures) throw Object.assign(new Error(code), {code});
    return original.call(fs, ...args);
  });
  return state;
}
const folder = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remove-tree-'));
  fs.writeFileSync(path.join(dir, 'part-aaaaaa'), 'x');
  return dir;
};

test('늦게 쓰는 자식 때문에 ENOTEMPTY가 나면 기다렸다 다시 지운다', t => {
  const dir = folder(), state = lateWriter(t, 3);
  removeTree(dir);
  assert.equal(state.calls, 4);
  assert.equal(fs.existsSync(dir), false);
});

test('계속 쓰면 상한에서 그 오류를 던지고, 다른 오류는 기다리지 않는다', t => {
  const dir = folder(), busy = lateWriter(t, Infinity), started = Date.now();
  assert.throws(() => removeTree(dir, {limitMs: 100}), {code: 'ENOTEMPTY'});
  assert.ok(busy.calls > 1 && Date.now() - started >= 100);
  t.mock.restoreAll();
  const denied = lateWriter(t, Infinity, 'EACCES');
  assert.throws(() => removeTree(dir), {code: 'EACCES'});
  assert.equal(denied.calls, 1);
});

test('없는 폴더는 조용히 지나간다', () => removeTree(path.join(os.tmpdir(), 'remove-tree-none')));
