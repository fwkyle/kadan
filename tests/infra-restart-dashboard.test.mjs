// Why: `kadan restart 대시보드`가 현황 창구(/api/dashboard/status)의 답을 3초 안에 기다려, 원장이 크거나 예열이 길면 새 대시보드가
// 이미 포트에서 답하는데도 "30초 안에 살아난 것을 보지 못함(모름)"으로 끝났다(KDN-TODO-883). 확인은 원장 크기와 무관한 신호
// (새 세션에 속한 프로세스가 그 포트에서 답함)로 하고, 옛 프로세스의 답·무응답·중간 종료를 성공으로 읽지 않는다.
// 실제 서버·연결·프로세스를 쓰되 세션 띄우기·끄기·알림·기록만 바꿔 넣는다. 운영 홈·tmux·포트(8790)에 닿지 않는다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {restartInfra} from '../src/infra-restart.mjs';
import {infraDeps, runRestartInfra} from '../src/commands/infra-restart.mjs';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';

const CHILD = fileURLToPath(new URL('./helpers/slow-dashboard-child.mjs', import.meta.url));
const alivePid = pid => { try { process.kill(pid, 0);return true; } catch { return false; } };

async function stage(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-restart-dash-')), gui = path.join(home, 'gui');
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  fs.mkdirSync(gui);fs.writeFileSync(path.join(gui, 'index.html'), '<!doctype html><title>시험</title>');
  const port = await new Promise(resolve => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const found = probe.address().port;
      probe.close(() => resolve(found));
    });
  });
  fs.writeFileSync(path.join(home, 'quickstart.json'), JSON.stringify({port}));
  assert.notEqual(JSON.parse(fs.readFileSync(path.join(home, 'quickstart.json'), 'utf8')).port, 8790);
  const groups = [];
  t.after(() => { for (const pid of groups) { try { process.kill(-pid, 'SIGKILL'); } catch { /* 이미 끝남 */ } } });
  // tmux pane처럼 셸 아래에서 서버를 띄운다. 서버가 끝나도 셸이 남는 경우(keep)를 만들 수 있다.
  const launch = ({warmMs = 0, collectMs = 0, keep = false} = {}) => {
    const shell = spawn('/bin/sh', ['-c', `"$0" "$@"; ${keep ? 'sleep 60' : 'exit 1'}`, process.execPath, CHILD, home,
      String(port), gui, String(warmMs), String(collectMs)], {detached: true, stdio: ['ignore', 'pipe', 'inherit'],
      env: {...process.env, KADAN_HOME: home}});
    groups.push(shell.pid);
    return shell;
  };
  const opened = shell => new Promise(resolve => shell.stdout.once('data', resolve));
  // 세션 = 셸 하나. 시작은 launch가 준 셸을 새 세션으로 삼는다.
  const restart = async (start, extra = {}) => {
    let session = null;
    const records = [], notices = [];
    const result = await runRestartInfra('대시보드', {home, env: {KADAN_TEST_RUN: '1'}, pollMs: 100, stableMs: 300,
      alive: () => session !== null && session.exitCode === null && alivePid(session.pid), pid: () => session?.pid,
      deps: () => ({insideTarget: () => false, lock: () => () => {}, stop: () => {},
        start: () => { session = start();return 'started'; },
        notify: message => notices.push(message), record: entry => records.push(entry.result)}), ...extra});
    return {result, records, notices};
  };
  return {home, port, launch, opened, restart};
}

test('883 바로 답하는 새 대시보드는 지금처럼 성공한다', async t => {
  const s = await stage(t), {result} = await s.restart(() => s.launch(), {waitMs: 9000});
  assert.deepEqual([result.ok, result.message], [true, '대시보드 다시 띄움'], result.message);
});

test('883 예열과 첫 수집이 길어도 새 프로세스가 포트에서 답하면 기존 문구로 성공한다', async t => {
  const s = await stage(t);
  // 수집 한 번이 확인 요청의 제한 시간(3초)보다 길고, 예열은 확인이 끝날 때까지 이어진다.
  const {result, records, notices} = await s.restart(() => s.launch({warmMs: 20_000, collectMs: 3500}), {waitMs: 9000});
  assert.deepEqual([result.ok, result.code, result.message], [true, 0, '대시보드 다시 띄움'], result.message);
  assert.deepEqual([records, notices], [['started'], []]);
});

const socket = process.env.KADAN_SOCKET;
const needsSocket = {skip: socket && socket !== 'kadan' ? false : '격리 KADAN_SOCKET 없음(node tests/run.mjs로 실행)'};
test('883 실제 tmux 세션: 세션 유무와 pane 프로세스를 바닥에서 읽어도 그 안의 서버를 새 대시보드로 알아본다', needsSocket, async t => {
  const s = await stage(t), session = 'kadan-대시보드';
  const tmux = (...args) => spawnSync('tmux', ['-u', '-L', socket, ...args], {encoding: 'utf8'});
  t.after(() => tmux('kill-session', '-t', `=${session}`));
  const command = [process.execPath, CHILD, s.home, s.port, path.join(s.home, 'gui'), 20_000, 3500]
    .map(word => `'${word}'`).join(' ');
  const {result} = await s.restart(() => {
    const made = tmux('new-session', '-d', '-s', session, '-e', `KADAN_HOME=${s.home}`, `export KADAN_WINDOW=none; ${command}`);
    assert.equal(made.status, 0, made.stderr);
  }, {waitMs: 9000, alive: undefined, pid: undefined});
  assert.deepEqual([result.ok, result.message], [true, '대시보드 다시 띄움'], result.message);
});

test('883 옛 프로세스가 포트를 쥐고 답하면 새 세션이 살아 있어도 성공이 아니다', async t => {
  const s = await stage(t), old = s.launch();
  await s.opened(old);
  // 새 서버는 포트를 못 열고 끝나지만 세션(셸)은 남는다: 세션 생존과 포트 응답이 둘 다 참인 경우다.
  const {result, records} = await s.restart(() => s.launch({keep: true}), {waitMs: 1500});
  assert.deepEqual([result.ok, result.result, records], [false, 'unverified', ['unverified']]);
  assert.match(result.message, /^대시보드 재시작 확인 시간 초과\(모름\): \d+초 안에 살아난 것을 보지 못함$/);
});

test('883 프로세스가 없거나 포트가 답하지 않으면 모름이다', async t => {
  const s = await stage(t);
  const gone = await s.restart(() => spawn('/bin/sh', ['-c', 'exit 1']), {waitMs: 800});
  assert.equal(gone.result.result, 'unverified', '프로세스 없음');
  const closed = await s.restart(() => {
    const shell = spawn('/bin/sh', ['-c', 'exec sleep 30'], {detached: true});
    t.after(() => shell.kill('SIGKILL'));
    return shell;
  }, {waitMs: 800});
  assert.equal(closed.result.result, 'unverified', '세션만 있고 포트는 닫힘');
});

test('883 안정 구간에 서버가 끝나거나 다른 프로세스로 바뀌면 성공이 아니다', async t => {
  const s = await stage(t);
  let shell = null, killed = 0;
  // 첫 확인이 성공한 직후 서버를 끈다.
  const died = await s.restart(null, {waitMs: 9000,
    deps: base => ({insideTarget: () => false, lock: () => () => {}, stop: () => {}, notify: () => {}, record: () => {},
      start: () => { shell = s.launch();return 'started'; },
      verify: async target => {
        const seen = await base.verify(target).catch(() => null);
        if (seen) { process.kill(Number(seen), 'SIGKILL');killed++; }
        return seen;
      }}),
    alive: () => shell !== null && shell.exitCode === null && alivePid(shell.pid), pid: () => shell?.pid});
  assert.deepEqual([died.result.result, killed], ['unverified', 1], '살아난 것을 한 번 본 뒤 안정 구간에 끝났다');

  // 세션은 그대로인데 답하는 프로세스가 바뀐 경우: 답한 PID가 표식이다.
  let serving = 501;
  const deps = infraDeps(s.home, {port: '4567', env: {KADAN_TEST_RUN: '1'}, alive: () => true, pid: () => 500,
    parentOf: pid => ({501: 500, 502: 500})[pid] ?? 1,
    fetchFn: async () => ({ok: true, status: 200, json: async () => ({pid: serving})})});
  assert.equal(await deps.verify('대시보드'), '501');
  serving = 502;
  assert.equal(await deps.verify('대시보드'), '502');
  serving = 777;
  assert.equal(await deps.verify('대시보드'), null, '새 세션 밖의 프로세스');

  // 저장소 창구가 실패했거나 PID를 주지 않으면 결과가 정해졌으므로 화면 주소까지 묻지 않는다.
  for (const [name, answer] of [['503', {ok: false, status: 503}],
    ['PID 없음', {ok: true, status: 200, json: async () => ({})}]]) {
    const urls = [];
    const failing = infraDeps(s.home, {port: '4567', env: {KADAN_TEST_RUN: '1'}, alive: () => true, pid: () => 500,
      fetchFn: async url => { urls.push(new URL(url).pathname);return answer; }});
    assert.equal(await failing.verify('대시보드'), null, name);
    assert.deepEqual(urls, ['/api/dashboard/storage'], name);
  }
});

test('883 안정 구간 뒤 한 번 답이 늦어도(확인 못 함) 시간 안에 같은 프로세스를 다시 보면 성공이고, 죽었으면 바로 모름이다', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-restart-second-'));
  const run = answers => {
    let calls = 0;
    const verify = async () => {
      const answer = answers[Math.min(calls++, answers.length - 1)];
      if (answer instanceof Error) throw answer;
      return answer;
    };
    return restartInfra({home, target: '대시보드', waitMs: 200, pollMs: 5, stableMs: 5, deps: {lock: () => () => {},
      insideTarget: () => false, stop: () => {}, start: () => 'started', notify: () => {}, record: () => {}, verify}})
      .then(({result}) => [result, calls]);
  };
  const late = new Error('응답 없음');
  assert.deepEqual(await run(['7', late, late, '7']), ['started', 4]);
  assert.deepEqual(await run(['7', late, '8']), ['unverified', 3]);
  assert.deepEqual(await run(['7', null, '7']), ['unverified', 2], '죽음이 확인되면 더 기다리지 않는다');
  assert.equal((await run(['7', late]))[0], 'unverified', '끝까지 답이 없으면 모름');
  assert.deepEqual(await run([late, late, '7', '7']), ['started', 4]);
});
