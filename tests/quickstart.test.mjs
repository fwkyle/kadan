import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {readSystemLedger,readMailLedger} from '../src/ledger.mjs';
import { linkSkills, runInit, runUp, ensureWatch, waitForSettled, readConfig, SECRETARY_ROLE, DASHBOARD_ROLE } from '../src/quickstart.mjs';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const quiet = () => {};

test('linkSkills는 있는 스킬 폴더에만 링크하고 남의 링크·실물은 덮지 않는다', () => {
 const repo = tmp('kadan-qs-repo-'); const userHome = tmp('kadan-qs-home-');
 for (const s of ['kadan-conductor', 'kadan-super']) fs.mkdirSync(path.join(repo, 'skills', s), { recursive: true });
 fs.mkdirSync(path.join(userHome, '.codex/skills'), { recursive: true });
 fs.mkdirSync(path.join(userHome, '.claude/skills/kadan-super'), { recursive: true });
 fs.symlinkSync('/elsewhere/kadan-conductor', path.join(userHome, '.claude/skills/kadan-conductor'));
 const r = linkSkills({ skillsDir: path.join(repo, 'skills'), userHome });
 const by = (dir, name) => r.find((x) => x.dir.endsWith(dir) && x.name === name)?.state;
 assert.equal(by('.codex/skills', 'kadan-conductor'), 'linked');
 assert.equal(by('.codex/skills', 'kadan-super'), 'linked');
 assert.equal(by('.claude/skills', 'kadan-conductor'), 'kept');
 assert.equal(by('.claude/skills', 'kadan-super'), 'kept');
 assert.equal(r.find((x) => x.dir.endsWith('.agents/skills')).state, 'skipped');
 assert.equal(fs.readlinkSync(path.join(userHome, '.codex/skills/kadan-super')), path.join(repo, 'skills/kadan-super'));
 assert.equal(fs.readlinkSync(path.join(userHome, '.claude/skills/kadan-conductor')), '/elsewhere/kadan-conductor');
 assert.equal(linkSkills({ skillsDir: path.join(repo, 'skills'), userHome }).filter((x) => x.state === 'already').length, 2);
});

test('runInit은 tmux 없음·PATH에 없는 실행기를 막고, 있으면 설정·예시 파일을 만든다', () => {
 const home = tmp('kadan-qs-data-'); const repo = tmp('kadan-qs-repo2-'); const userHome = tmp('kadan-qs-home2-');
 fs.mkdirSync(path.join(repo, 'skills/kadan-conductor/references'), { recursive: true });
 fs.writeFileSync(path.join(repo, 'skills/kadan-conductor/references/agent-runners.example.json'), '{"x":1}\n');
 const okSpawn = () => ({ status: 0, stdout: 'tmux 3.5a' });
 assert.throws(() => runInit({ home, repoRoot: repo, spawn: () => ({ status: 1 }), userHome, log: quiet }), /tmux/);
 assert.throws(() => runInit({ home, repoRoot: repo, spawn: okSpawn, which: () => null, flags: { runner: 'codex' }, userHome, log: quiet }), /PATH/);
 const r = runInit({ home, repoRoot: repo, spawn: okSpawn, which: (n) => (n === 'claude' ? '/bin/claude' : null), userHome, log: quiet });
 assert.equal(r.runner, 'claude'); assert.deepEqual(r.runners, ['claude']);
 assert.equal(readConfig(home).runner, 'claude');
 assert.equal(fs.readFileSync(path.join(home, 'agent-runners.json'), 'utf8'), '{"x":1}\n');
 assert.equal(r.agentRunners, 'copied');
 fs.writeFileSync(path.join(home, 'agent-runners.json'), '{"mine":true}\n');
 const again = runInit({ home, repoRoot: repo, spawn: okSpawn, which: () => '/bin/x', flags: { 'no-skills': true }, userHome, log: quiet });
 assert.equal(again.agentRunners, 'exists'); assert.equal(again.runner, 'claude', '기존 선택을 유지한다'); assert.deepEqual(again.skills, []);
});

test('waitForSettled는 화면이 두 번 연속 같을 때만 참이다', () => {
 const frames = ['', 'loading', 'ready >', 'ready >'];
 let i = 0;
 assert.equal(waitForSettled({ read: () => frames[Math.min(i++, frames.length - 1)], sleep: () => {}, tries: 10 }), true);
 assert.equal(i, 4);
 assert.equal(waitForSettled({ read: () => String(Math.random()), sleep: () => {}, tries: 3 }), false);
 assert.equal(waitForSettled({ read: () => { throw new Error('x'); }, sleep: () => {}, tries: 2 }), false);
});

test('waitForSettled blocked: 막힌 화면은 가만히 있어도 안정이 아니고, 풀린 화면이 두 번 연속 같아야 참이다', () => {
 const frames = ['B', 'B', 'B', 'ok', 'ok']; let i = 0;
 assert.equal(waitForSettled({ read: () => frames[Math.min(i++, frames.length - 1)], sleep: () => {}, tries: 10, blocked: t => t === 'B' }), true);
 assert.equal(i, 5);
 assert.equal(waitForSettled({ read: () => 'B', sleep: () => {}, tries: 5, blocked: t => t === 'B' }), false);
 // blocked가 없으면 기존 판정 그대로다.
 assert.equal(waitForSettled({ read: () => 'B', sleep: () => {}, tries: 3 }), true);
});

function fakeWorld({ alive = {}, frames = ['ready', 'ready'] } = {}) {
 const started = [], sent = [];
 let f = 0;
 const floor = {
  name: 'fake',
  alive: (s) => Boolean(alive[s]),
  read: () => frames[Math.min(f++, frames.length - 1)],
  attach: (s) => `tmux attach -t ${s}`,
 };
 const start = (argv, flags) => { started.push({ role: argv[0], ...flags }); alive[`kadan-${argv[0]}`] = true; };
 const send = (x) => sent.push(x);
 return { floor, start, send, started, sent, alive };
}
const sessionName = (r) => `kadan-${r}`;

test('runUp은 비서(보이게)와 대시보드(숨김)를 띄우고, 첫 안내는 직접 보내지 않고 start에 맡긴다', () => {
 const home = tmp('kadan-qs-up-'); const w = fakeWorld();
 const out = runUp({ home, flags: { cmd: 'codex', port: '8123' }, floor: w.floor, start: w.start, send: w.send, cliPath: '/repo/src/cli.mjs', nodePath: '/usr/bin/node', sessionName, log: quiet, sleep: () => {} });
 assert.deepEqual(w.started.map((s) => s.role), [SECRETARY_ROLE, DASHBOARD_ROLE]);
 assert.equal(w.started[0].cmd, 'codex'); assert.equal(w.started[0].hidden, false);
 assert.equal(w.started[0].profile, 'secretary');
 assert.equal(w.started[1].hidden, true); assert.equal(w.started[1].cmd, '/usr/bin/node /repo/src/cli.mjs dashboard --port 8123');
 assert.equal(w.sent.length, 0); assert.equal(w.started[0]['no-prompt'], false);
 assert.deepEqual([out.secretary, out.dashboard], ['started', 'started']);
});

test('runUp은 복원한 비서에는 start를 부르지 않아 첫 안내가 가지 않는다', () => {
 const home = tmp('kadan-qs-restored-'); const w = fakeWorld();
 const out = runUp({ home, flags: { cmd: 'codex' }, floor: w.floor, start: w.start, cliPath: '/c', sessionName, log: quiet, restoreSecretary: () => 'restored' });
 assert.deepEqual(w.started.map((s) => s.role), [DASHBOARD_ROLE]); assert.equal(out.secretary, 'restored');
});

test('runUp은 살아 있는 세션을 다시 만들지 않고, --no-prompt는 start에 넘긴다', () => {
 const home = tmp('kadan-qs-up2-');
 const w1 = fakeWorld({ alive: { 'kadan-비서': true } });
 const o1 = runUp({ home, flags: { cmd: 'codex' }, floor: w1.floor, start: w1.start, send: w1.send, cliPath: '/c', sessionName, log: quiet, sleep: () => {} });
 assert.deepEqual(w1.started.map((s) => s.role), [DASHBOARD_ROLE]); assert.equal(w1.sent.length, 0); assert.equal(o1.secretary, 'reused');
 const w2 = fakeWorld();
 runUp({ home, flags: { cmd: 'codex', 'no-prompt': true }, floor: w2.floor, start: w2.start, send: w2.send, cliPath: '/c', sessionName, log: quiet, sleep: () => {} });
 assert.equal(w2.sent.length, 0);
 assert.equal(w2.started[0]['no-prompt'], true);
 assert.throws(() => runUp({ home, flags: { cmd: 'codex', port: '99999' }, floor: w2.floor, start: w2.start, send: w2.send, cliPath: '/c', sessionName, log: quiet }), /--port/);
});

test('runUp은 대시보드 화면 빌드가 없으면 주소 옆에 한 줄 경고만 내고, 있으면 내지 않는다', () => {
 const run = (dashboardBuild) => {
  const w = fakeWorld(); const lines = [];
  const out = runUp({ home: tmp('kadan-qs-build-'), flags: { cmd: 'codex' }, floor: w.floor, start: w.start, cliPath: '/c', sessionName, log: (l) => lines.push(l), dashboardBuild });
  return { out, lines, started: w.started.map((s) => s.role) };
 };
 const missing = run(() => ({ ok: false, reason: '파일이 없다' }));
 const warnings = missing.lines.filter((l) => l.startsWith('경고:'));
 assert.deepEqual(warnings, ['경고: 대시보드 화면 빌드가 없다 — npm --prefix gui ci && npm run build:gui']);
 assert.ok(missing.lines.indexOf(warnings[0]) > missing.lines.findIndex((l) => l.startsWith('대시보드: http')), '대시보드 주소 다음 줄에 낸다');
 assert.deepEqual(missing.started, [SECRETARY_ROLE, DASHBOARD_ROLE], '빌드를 대신 돌리거나 시작을 막지 않는다');
 assert.deepEqual([missing.out.secretary, missing.out.dashboard], ['started', 'started']);
 assert.equal(run(() => ({ ok: true })).lines.some((l) => l.startsWith('경고:')), false);
 assert.equal(run(undefined).lines.some((l) => l.startsWith('경고:')), false, '점검 함수를 넘기지 않으면 경고하지 않는다');
});

test('ensureWatch는 기본 프로필이 있고 감시 프로세스·세션이 없을 때만 감시기를 띄운다', () => {
 const run = (o) => { let created = 0; const r = ensureWatch({ profileExists: () => true, running: () => [], alive: () => false, create: () => { created++; }, ...o }); return [r, created]; };
 assert.deepEqual(run({}), ['started', 1]);
 assert.deepEqual(run({ profileExists: () => false }), ['no-profile', 0]);
 assert.deepEqual(run({ running: () => [{ pid: 1 }] }), ['reused', 0]);
 assert.deepEqual(run({ alive: () => true }), ['blocked', 0]);
});

test('runUp은 감시기 시작 결과를 남기고, 감시기 실패가 비서·대시보드를 막지 않는다', () => {
 const home = tmp('kadan-qs-watch-'); const lines = [];
 const w1 = fakeWorld();
 const o1 = runUp({ home, flags: { cmd: 'codex', 'no-prompt': true }, floor: w1.floor, start: w1.start, send: w1.send, cliPath: '/c', sessionName, log: (l) => lines.push(l), startWatch: () => 'started' });
 assert.equal(o1.watch, 'started'); assert.ok(lines.some((l) => l.startsWith('감시기 시작됨')));
 const w2 = fakeWorld();
 const o2 = runUp({ home, flags: { cmd: 'codex', 'no-prompt': true }, floor: w2.floor, start: w2.start, send: w2.send, cliPath: '/c', sessionName, log: quiet, startWatch: () => { throw new Error('x'); } });
 assert.equal(o2.watch, 'failed'); assert.deepEqual([o2.secretary, o2.dashboard], ['started', 'started']);
 const w3 = fakeWorld();
 const o3 = runUp({ home, flags: { cmd: 'codex', 'no-prompt': true }, floor: w3.floor, start: w3.start, send: w3.send, cliPath: '/c', sessionName, log: quiet });
 assert.equal(o3.watch, undefined);
});

test('runUp은 실행기가 없으면 init을 안내하며 멈추고, init이 고른 실행기를 기본으로 쓴다', () => {
 const home = tmp('kadan-qs-up3-'); const w = fakeWorld();
 fs.writeFileSync(path.join(home, 'quickstart.json'), JSON.stringify({ runner: 'claude' }));
 runUp({ home, flags: { 'no-prompt': true }, floor: w.floor, start: w.start, send: w.send, cliPath: '/c', sessionName, log: quiet });
 assert.equal(w.started[0].cmd, 'claude');
});

test('격리 tmux: kadan up이 비서·대시보드 세션을 만들고 대시보드가 HTTP 200을 돌려준다', async (t) => {
 if (spawnSync('tmux', ['-V']).status !== 0) return t.skip('tmux 없음');
 const home = tmp('kadan-qs-e2e-'); const socket = `kadan-qs-${process.pid}`;
 const port = await new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
 const env = { ...process.env, KADAN_HOME: home, KADAN_SOCKET: socket, KADAN_FLOOR: 'tmux', KADAN_WINDOW: 'none' };
 const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
 try {
  const built = fs.existsSync(new URL('../gui/dist/index.html', import.meta.url));
  const up = spawnSync(process.execPath, [cli, 'up', '--cmd', 'sh', '--port', String(port), '--hidden'], { env, encoding: 'utf8', timeout: 60000 });
  assert.equal(up.status, 0, up.stdout + up.stderr); // 빌드가 없어도 경고만 내고 종료 코드는 그대로 0이다
  assert.equal(/경고: 대시보드 화면 빌드가 없다 — npm --prefix gui ci && npm run build:gui/.test(up.stdout), !built, up.stdout);
  assert.match(up.stdout, /시작됨: kadan-비서/); assert.match(up.stdout, /시작됨: kadan-대시보드/); assert.doesNotMatch(up.stdout, /첫 (지문|안내) 전송됨/, 'sh는 AI 실행기가 아니라 안내를 붙이지 않는다');
  const list = spawnSync('tmux', ['-u', '-L', socket, 'list-sessions', '-F', '#{session_name}'], { encoding: 'utf8' }).stdout;
  assert.match(list, /kadan-비서/); assert.match(list, /kadan-대시보드/);
  // 서버가 떴는지는 화면 빌드와 무관한 주소로 본다. 화면(/)은 빌드가 있을 때만 200이다(없으면 의도대로 503 안내) — CI는 빌드 뒤 시험한다.
  let status = null;
  for (let i = 0; i < 40 && status !== 200; i++) { try { status = (await fetch(`http://127.0.0.1:${port}/api/dashboard/session`)).status; } catch { await new Promise((r) => setTimeout(r, 250)); } }
  assert.equal(status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, built ? 200 : 503);
  const again = spawnSync(process.execPath, [cli, 'up', '--cmd', 'sh', '--port', String(port), '--hidden'], { env, encoding: 'utf8', timeout: 60000 });
  assert.match(again.stdout, /비서 이미 살아 있음/); assert.match(again.stdout, /대시보드 이미 살아 있음/);
  const starts = readSystemLedger(home).filter(e=>e.kind==='start');
  assert.equal(starts.length, 2, '두 번째 up은 start를 다시 기록하지 않는다');
  assert.deepEqual(starts.map(e=>e.role),[SECRETARY_ROLE,DASHBOARD_ROLE]);
  assert.equal(readMailLedger(home).filter(e=>e.kind==='send').length,0,'sh 비서에는 첫 안내를 보내지 않는다');
 } finally {
  spawnSync('tmux', ['-L', socket, 'kill-server']);
 }
});

test('격리 tmux: LANG 없는 환경에서도 한글 역할 세션을 그대로 읽는다', async (t) => {
 if (spawnSync('tmux', ['-V']).status !== 0) return t.skip('tmux 없음');
 const home = tmp('kadan-qs-locale-'); const socket = `kadan-qs-locale-${process.pid}`;
 const env = { ...process.env, KADAN_HOME: home, KADAN_SOCKET: socket, KADAN_FLOOR: 'tmux', KADAN_WINDOW: 'none' };
 for (const k of Object.keys(env)) if (k === 'LANG' || k.startsWith('LC_')) delete env[k];
 const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
 try {
  const started = spawnSync(process.execPath, [cli, 'start', '작업자', '--cmd', 'sh', '--hidden'], { env, encoding: 'utf8', timeout: 30000 });
  assert.equal(started.status, 0, started.stdout + started.stderr);
  const status = spawnSync(process.execPath, [cli, 'status'], { env, encoding: 'utf8', timeout: 30000 });
  assert.equal(status.status, 0, status.stdout + status.stderr);
  assert.match(status.stdout, /kadan-작업자\s.*PID일치/);
 } finally {
  spawnSync('tmux', ['-L', socket, 'kill-server']);
 }
});

test('runInit·runUp은 새 홈을 SQLite로 시작하고, 옛 흔적이 있는 홈은 멈춘다', () => {
 const read = (home) => JSON.parse(fs.readFileSync(path.join(home, 'storage.json'), 'utf8')).backend;
 const repo = tmp('kadan-qs-repo3-'); const userHome = tmp('kadan-qs-home3-');
 const okSpawn = () => ({ status: 0, stdout: 'tmux 3.5a' });
 const initHome = tmp('kadan-qs-init-');
 runInit({ home: initHome, repoRoot: repo, spawn: okSpawn, which: () => '/bin/x', flags: { 'no-skills': true }, userHome, log: quiet });
 assert.equal(read(initHome), 'sqlite');
 assert.ok(fs.existsSync(path.join(initHome, 'kadan.sqlite')));
 const upHome = tmp('kadan-qs-up2-'); const w = fakeWorld();
 runUp({ home: upHome, flags: { cmd: 'codex', port: '8123' }, floor: w.floor, start: w.start, send: w.send, cliPath: '/repo/src/cli.mjs', nodePath: '/usr/bin/node', sessionName, log: quiet, sleep: () => {} });
 assert.equal(read(upHome), 'sqlite');
 const old = tmp('kadan-qs-old-'); fs.writeFileSync(path.join(old, 'ledger.jsonl'), '{}\n');
 assert.throws(() => runInit({ home: old, repoRoot: repo, spawn: okSpawn, which: () => '/bin/x', flags: { 'no-skills': true }, userHome, log: quiet }), /옛 저장소 흔적/);
 assert.throws(() => runUp({ home: old, flags: { cmd: 'codex' }, floor: fakeWorld().floor, start: () => {}, cliPath: '/c', sessionName, log: quiet }), /옛 저장소 흔적/);
 assert.ok(!fs.existsSync(path.join(old, 'storage.json')));
});
