// 실행기(tests/run.mjs)가 어떻게 끝나든 이 실행이 만든 tmux 서버·화면 기록 자식·파이썬 도우미·실행 폴더가 남지 않는지 본다.
// 2026-12-24: SIGKILL이면 정리 처리기가 돌지 않아 서버와 자식 43개가 며칠씩 남았다. 정상·실패·SIGINT는 run-cleanup.test.mjs도 본다.
// tmux 호출은 모두 -L/-S이고, 실행별 TMUX_TMPDIR 안이 아니면 건너뛴다(실패 닫힘).
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import {attachHuman} from './helpers/human-client.mjs';
import {ownership, sweepRun} from './helpers/run-sweep.mjs';

delete process.env.TMUX;
delete process.env.TMUX_PANE;
const runner = fileURLToPath(new URL('./run.mjs', import.meta.url));
const humanClient = new URL('./helpers/human-client.mjs', import.meta.url).href;
const has = (cmd, flag) => spawnSync(cmd, [flag]).status === 0;
const skip = !has('tmux', '-V') || !has('python3', '--version')
  || !/\/kadan-run-[^/]+\/tmux$/.test(process.env.TMUX_TMPDIR ?? '');
// 좀비는 끝난 것으로 본다(CI 컨테이너는 부모 1이 바로 거두지 않을 수 있다).
const alive = pid => {
  const {status, stdout} = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], {encoding: 'utf8'});
  return status === 0 && !stdout.trim().startsWith('Z');
};
const waitFor = async (check, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 50));
  return check();
};
const tree = root => {
  const rows = spawnSync('ps', ['-axo', 'pid=,ppid='], {encoding: 'utf8'}).stdout.trim().split('\n')
    .map(line => line.trim().split(/\s+/).map(Number));
  const found = [root];
  for (const parent of found) for (const [pid, ppid] of rows) if (ppid === parent) found.push(pid);
  return found;
};

// 실행 폴더 안 소켓의 서버(화면 기록 자식 포함), 폴더 밖 소켓의 서버, 사람 흉내 파이썬을 띄우고 PID를 적는 가짜 시험.
function fixture(t, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-killed-'));
  const info = path.join(dir, 'info.json');
  t.after(() => {
    // 단언이 실패해 안쪽 실행 폴더가 남았으면 여기서 치운다(남은 프로세스는 바깥 실행기가 표지로 끈다).
    const left = fs.existsSync(info) ? JSON.parse(fs.readFileSync(info, 'utf8')).tmpdir : '';
    if (/^(\/private)?\/tmp\/kadan-run-\w{6}$/.test(left)) fs.rmSync(left, {recursive: true, force: true});
    fs.rmSync(dir, {recursive: true, force: true});
  });
  const outside = path.join(dir, 'outside.sock');
  const file = path.join(dir, 'leak.test.mjs');
  fs.writeFileSync(file, `import test from 'node:test';import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {attachHuman} from ${JSON.stringify(humanClient)};
const tree = ${tree};
test('leak', () => {
  if (!/\\/kadan-run-[^/]+\\/tmux$/.test(process.env.TMUX_TMPDIR ?? '')) throw new Error('실행별 TMUX_TMPDIR 아님');
  const tm = (...args) => spawnSync('tmux', ['-u', ...args], {encoding: 'utf8'}).stdout.trim();
  const inside = ['-L', 'killed-' + process.pid], out = ['-S', ${JSON.stringify(outside)}];
  tm(...inside, 'new-session', '-d', '-s', 'qa', 'sleep 300');
  tm(...out, 'new-session', '-d', '-s', 'qa', 'sleep 300');
  tm(...inside, 'pipe-pane', '-t', 'qa', 'gzip -c | split -b 1024 - ' + process.env.TMPDIR + '/cap-');
  const human = attachHuman('tmux', inside[1], 'qa');
  const servers = [inside, out].map(at => Number(tm(...at, 'display', '-p', '#{pid}')));
  // 화면 기록 자식 둘(gzip·split)이 실제로 뜰 때까지 이름으로 확인한다. 개수만 세면 뜨기 전에 지나갈 수 있다.
  const recorders = () => spawnSync('ps', ['-o', 'pid=,comm=', '-p', tree(servers[0]).join(',')], {encoding: 'utf8'})
    .stdout.split('\\n').filter(line => /(^|[ /])(gzip|split)$/.test(line.trim())).map(line => parseInt(line, 10));
  for (let i = 0; i < 100 && recorders().length < 2; i++) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  const recorded = recorders(), pids = [...servers.flatMap(tree), human.child.pid];
  fs.writeFileSync(${JSON.stringify(info)} + '.tmp', JSON.stringify({
    tmpdir: process.env.TMPDIR, recorded, pids: [process.pid, ...pids]}));
  fs.renameSync(${JSON.stringify(info)} + '.tmp', ${JSON.stringify(info)});
  human.child.unref(); human.child.stdin.unref(); // 도우미를 끄지 않은 채 시험 파일만 끝날 수 있게 한다
  ${body}
});`);
  return {dir, file, info};
}
const HANG = 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);';
const nested = () => { const env = {...process.env}; delete env.NODE_TEST_CONTEXT; return env; };

async function assertNothingLeft(info) {
  const {tmpdir, recorded, pids} = JSON.parse(fs.readFileSync(info, 'utf8'));
  assert.equal(recorded.length, 2, '화면 기록 자식 gzip·split이 떴다');
  assert.ok(recorded.every(pid => pids.includes(pid)), '종료를 확인할 목록에 기록 자식이 들어 있다');
  assert.ok(pids.length >= 7 && pids.every(pid => pid > 1), `서버 둘·창·기록 자식·파이썬을 모두 띄웠다: ${pids}`);
  await waitFor(() => !fs.existsSync(tmpdir) && !pids.some(alive));
  assert.deepEqual(pids.filter(alive), [], '남은 프로세스 0');
  assert.equal(fs.existsSync(tmpdir), false, '실행 폴더도 지웠다');
}

const KILLS = {
  '실행기만 SIGKILL': child => child.kill('SIGKILL'),
  // 도구가 자손을 통째로 끄는 꼴. 부모가 끊긴 tmux 서버는 이 목록에 들지 않아 남았다.
  // 자손부터 끈다. 하나가 죽으면 사람 흉내 도우미처럼 스스로 먼저 끝나는 것이 있어, 이미 없는 PID는 지나간다.
  '실행기와 자손을 모두 SIGKILL': child => {
    for (const pid of tree(child.pid).toReversed()) {
      try { process.kill(pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  },
  SIGTERM: child => child.kill('SIGTERM'),
};
for (const [name, kill] of Object.entries(KILLS)) test(`끝내기 경로 — ${name}: 남는 것이 없다`, {skip}, async t => {
  const {file, info} = fixture(t, HANG);
  const child = spawn(process.execPath, [runner, file], {stdio: 'ignore', env: nested()});
  const done = once(child, 'exit');
  assert.equal(await waitFor(() => fs.existsSync(info)), true, '가짜 시험이 시작했다');
  kill(child);
  await done;
  await assertNothingLeft(info);
});

for (const [name, body, status] of [['정상', '', 0], ['실패', "throw new Error('일부러 실패');", 1], ['파일 시간 초과', HANG, 1]]) {
  test(`끝내기 경로 — ${name}: 남는 것이 없다`, {skip}, async t => {
    const {dir, file, info} = fixture(t, body), args = [runner, file];
    if (name === '파일 시간 초과') {
      const clock = path.join(dir, 'clock.mjs'); // 실행기의 파일 상한만 줄인다(run-bound.test.mjs와 같은 방식)
      fs.writeFileSync(clock, `const original = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => original(fn, ms === 300_000 ? 6000 : ms, ...args);`);
      args.unshift('--import', clock);
    }
    const result = spawnSync(process.execPath, args, {encoding: 'utf8', env: nested(), timeout: 60_000});
    assert.equal(result.status, status, result.stdout + result.stderr);
    if (name === '파일 시간 초과') assert.match(result.stderr, /파일 종료 상한/);
    await assertNothingLeft(info);
  });
}

test('강제 종료 뒤 정리는 다른 실행의 서버·자식을 건드리지 않는다', {skip}, async t => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'other-run-')), socket = path.join(other, 'srv');
  const env = {...nested(), KADAN_TEST_RUN_OWNER_other: '1'};
  const tmux = (...args) => spawnSync('tmux', ['-u', '-S', socket, ...args], {encoding: 'utf8', env, cwd: other});
  assert.equal(tmux('new-session', '-d', 'sleep 300').status, 0);
  t.after(() => { console.error(`격리 소켓 kill-server: ${socket}`); tmux('kill-server');
    fs.rmSync(other, {recursive: true, force: true}); });
  const server = Number(tmux('display', '-p', '#{pid}').stdout), before = tree(server);
  const {file, info} = fixture(t, HANG);
  const child = spawn(process.execPath, [runner, file], {stdio: 'ignore', env: nested()});
  const done = once(child, 'exit');
  assert.equal(await waitFor(() => fs.existsSync(info)), true, '가짜 시험이 시작했다');
  child.kill('SIGKILL');
  await done;
  await assertNothingLeft(info);
  assert.ok(before.length >= 2 && before.every(alive), '다른 실행의 서버와 창이 살아 있다');
});

test('표지 소속: 낱말 전체가 같을 때만 끄고, 비슷한 표지와 운영 소켓(-L kadan)은 끄지 않는다', () => {
  const marker = 'KADAN_TEST_RUN_OWNER_ab', at = 'Thu Dec 24 21:00:00 2026';
  const rows = [`tmux -L x ${marker}=1 A=b`,
    `tmux -L x ${marker}c=1`, `tmux -L x ${marker}=10`, `tmux -L x X${marker}=1`,
    `node run-guardian.mjs /tmp/kadan-run-AbCdEf ${marker}`, `tmux -u -L kadan new-session ${marker}=1`]
    .map((command, i) => ({pid: 900001 + i, identity: `${at} ${command}`}));
  assert.deepEqual(rows.map(row => ownership(row, '/nope', {marker})), ['marker', null, null, null, null, null]);
  const sent = [];
  sweepRun('/private/tmp/kadan-run-none', {marker, list: () => rows, cwds: () => new Map(), graceMs: 0, sleep: () => {},
    check: pid => rows.filter(row => row.pid === pid), signal: pid => sent.push(pid)});
  assert.deepEqual([...new Set(sent)], [900001]);
  assert.deepEqual(rows.map(row => ownership(row, '/nope')), rows.map(() => null), '표지를 안 주면 예전과 같다');
});

test('사람 흉내 도우미: 부모 입력이 끊기거나 서버가 꺼지면 스스로 끝난다', {skip}, async t => {
  const name = `human-${process.pid}`;
  const tmux = (...args) => spawnSync('tmux', ['-u', '-L', name, ...args], {encoding: 'utf8'});
  t.after(() => { console.error(`격리 소켓 kill-server: -L ${name}`); tmux('kill-server'); });
  assert.equal(tmux('new-session', '-d', '-s', 'qa', 'sleep 300').status, 0);
  const orphan = attachHuman('tmux', name, 'qa');
  orphan.child.stdin.end();
  assert.equal(await waitFor(() => !alive(orphan.child.pid), 5000), true, '입력이 끊긴 도우미가 끝났다');
  const cut = attachHuman('tmux', name, 'qa');
  tmux('kill-server');
  assert.equal(await waitFor(() => !alive(cut.child.pid), 5000), true, '서버가 꺼진 도우미가 끝났다');
});
