// Why: 디코 다리 잠금이 pid 생존만 봐서, 비정상 종료 뒤 그 번호를 다른 프로그램이 받으면 다리가 시작하지 못했다.
// 외부 전송 없음: 잠금 함수만 직접 부르고, 받기 한 바퀴는 루프백 가짜 서버로 돈다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {stopChild} from './helpers/child-cleanup.mjs';
import {PID_REUSE_MARGIN_MS} from '../src/pid-alive.mjs';
import {acquireWatchLock, watchLockInfo, LOCK_DIR} from '../src/discord-chat.mjs';

const BUSY = /이미 다른 kadan discord watch/;
const MAIL = {mode: 'mail', to: '비서'};
// 잠금을 손으로 놓는다. lockedAt은 pid 파일의 수정 시각이다.
function lockedHome(pid, lockedAt, mode = MAIL) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-dlock-')), lock = path.join(home, LOCK_DIR);
  fs.mkdirSync(lock);
  if (mode) fs.writeFileSync(path.join(lock, 'mode'), JSON.stringify(mode));
  const file = path.join(lock, 'pid');
  fs.writeFileSync(file, String(pid));
  fs.utimesSync(file, lockedAt / 1000, lockedAt / 1000);
  return {home, lock, owner: () => Number(fs.readFileSync(file, 'utf8'))};
}
async function sleeper(t) {
  const child = spawn('sleep', ['60'], {stdio: 'ignore'});
  t.after(() => stopChild(child));
  await new Promise((resolve, reject) => { child.once('spawn', resolve);child.once('error', reject); });
  return child.pid;
}

test('이틀 전 잠금의 번호를 다른 프로그램이 받았으면 주인 없음으로 읽고 잠금을 넘겨받는다', async t => {
  const pid = await sleeper(t), twoDaysAgo = Date.now() - 2 * 24 * 3_600_000;
  for (const mode of [MAIL, null]) {
    const {home, lock, owner} = lockedHome(pid, twoDaysAgo, mode);
    assert.equal(watchLockInfo(home), null);
    assert.ok(fs.existsSync(lock), '읽기만 하고 치우지 않는다');
    const release = acquireWatchLock(home, MAIL);
    assert.equal(owner(), process.pid);
    assert.deepEqual(watchLockInfo(home), {pid: process.pid, ...MAIL});
    release();
    assert.ok(!fs.existsSync(lock));
  }
});

test('살아 있는 진짜 주인의 잠금은 뺏지 않는다(방금 잡은 잠금·모드 기록 없는 옛 잠금)', async t => {
  const pid = await sleeper(t);
  for (const mode of [MAIL, null]) {
    const {home, owner} = lockedHome(pid, Date.now(), mode);
    assert.deepEqual(watchLockInfo(home), mode ? {pid, ...MAIL} : {pid, mode: 'unknown'});
    assert.throws(() => acquireWatchLock(home, MAIL), BUSY);
    assert.equal(owner(), pid);
  }
});

test('불확실하면 산 주인으로 둔다: 시작 시각 조회 실패·오차 안, 확실히 뒤일 때만 넘겨받는다', async t => {
  const pid = await sleeper(t), lockedAt = Math.floor(Date.now() / 1000) * 1000 - 3_600_000;
  const {home, owner} = lockedHome(pid, lockedAt);
  for (const startedAtOf of [() => { throw new Error('ps 실패'); }, () => lockedAt - 5000,
    () => lockedAt + PID_REUSE_MARGIN_MS]) {
    assert.equal(watchLockInfo(home, {startedAtOf})?.pid, pid);
    assert.throws(() => acquireWatchLock(home, MAIL, {startedAtOf}), BUSY);
    assert.equal(owner(), pid);
  }
  const startedAtOf = asked => { assert.equal(asked, pid);return lockedAt + PID_REUSE_MARGIN_MS + 1; };
  assert.equal(watchLockInfo(home, {startedAtOf}), null);
  acquireWatchLock(home, MAIL, {startedAtOf})();
});

test('pid 파일이 아직 없는 잠금은 잡는 중으로 보고 거절하고, 죽은 주인의 잠금은 시각과 상관없이 넘겨받는다', () => {
  const making = lockedHome(1, Date.now());
  fs.rmSync(path.join(making.lock, 'pid'));
  assert.throws(() => acquireWatchLock(making.home, MAIL), BUSY);
  assert.equal(watchLockInfo(making.home), null);
  const dead = lockedHome(2147483646, Date.now());
  assert.equal(watchLockInfo(dead.home), null);
  acquireWatchLock(dead.home, MAIL)();
});
