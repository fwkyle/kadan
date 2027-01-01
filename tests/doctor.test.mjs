import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import crypto from 'node:crypto';
import {spawn, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {autostartCommand} from '../src/autostart.mjs';
import {runDoctor, renderDoctor, doctorJson} from '../src/doctor.mjs';
import {appendLedger, readSystemLedger} from '../src/ledger.mjs';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {withHierarchyLock} from '../src/hierarchy-lock.mjs';
import {acquireRecoveryLock, recoveryLockPath, startDigest} from '../src/secretary-resume.mjs';
import {DASHBOARD_BUILD_COMMAND} from '../src/dashboard-static.mjs';
import {REVIVE_LOCK_NAME} from '../src/revive.mjs';
import {TABLE} from './helpers/runner-table.mjs';

const tmp = prefix => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

// 격리된 가짜 세상: 데이터 폴더·사용자 홈·저장소 폴더가 모두 임시 폴더다. 실제 tmux·AI는 쓰지 않는다.
function world({build = true, alive = ['비서', '대시보드'], bridge = 'no-secret', settings = true, skills = true,
  prefix = 'kadan-doctor-'} = {}) {
  const root = tmp(prefix);
  const home = path.join(root, 'home'), userHome = path.join(root, 'user'), repoRoot = path.join(root, 'repo');
  for (const dir of [home, userHome, repoRoot]) fs.mkdirSync(dir, {recursive: true});
  if (build) {
    fs.mkdirSync(path.join(repoRoot, 'gui', 'dist'), {recursive: true});
    fs.writeFileSync(path.join(repoRoot, 'gui', 'dist', 'index.html'), '<html></html>');
  }
  if (settings) {
    fs.writeFileSync(path.join(home, 'runner-settings.json'),
      JSON.stringify({version: 1, revision: 1, activePreset: 'p', presets: {p: {roles: {}}}, runners: {}}));
  }
  fs.mkdirSync(path.join(repoRoot, 'skills', 'kadan-go'), {recursive: true});
  fs.mkdirSync(path.join(userHome, '.codex', 'skills'), {recursive: true});
  if (skills) {
    fs.symlinkSync(path.join(repoRoot, 'skills', 'kadan-go'), path.join(userHome, '.codex', 'skills', 'kadan-go'));
  }
  const aliveSet = new Set(alive);
  const deps = {
    home, repoRoot, userHome, cli: path.join(repoRoot, 'src', 'cli.mjs'), platform: 'linux',
    env: {KADAN_HOME: home, KADAN_SOCKET: 'kadan-doctor-test', KADAN_WINDOW: 'none'},
    nodeVersion: '24.1.0', floorName: 'tmux',
    run: () => ({status: 0, stdout: 'tmux 3.4\n'}),
    probes: {alive: target => aliveSet.has(target), watchProfile: () => false, bridgeStatus: () => bridge},
  };
  return {root, home, userHome, repoRoot, deps};
}
const byId = (report, id) => report.checks.find(c => c.id === id);
const startEntry = (home, cmd) => appendLedger({kind: 'start', floor: 'tmux', role: '비서', session: 'kadan-비서',
  panePid: '20', cwd: home, roleProfile: 'secretary', cmd, by: '사람', t: new Date().toISOString()}, home);

// 폴더 안 모든 항목의 종류·내용 해시·권한. doctor 전후가 같아야 "카단 데이터·상태를 바꾸지 않았다".
// SQLite가 스스로 관리하는 -wal/-shm과, 읽기 명령이 만드는 tmux 런타임 폴더(tmux-<uid>) 자체는 뺀다.
function snapshot(dir) {
  const out = {};
  const walk = current => {
    for (const name of fs.readdirSync(current).sort()) {
      if (/-(wal|shm)$/.test(name) || /^tmux-\d+$/.test(name)) continue;
      const file = path.join(current, name), stat = fs.lstatSync(file);
      const rel = path.relative(dir, file);
      if (stat.isDirectory()) { out[rel] = `d:${stat.mode}`; walk(file); }
      else if (stat.isSymbolicLink()) out[rel] = `l:${fs.readlinkSync(file)}`;
      else out[rel] = `f:${stat.mode}:${crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')}`;
    }
  };
  walk(dir);
  return out;
}
const userVersion = home => {
  const {DatabaseSync} = createRequire(import.meta.url)('node:sqlite');
  const db = new DatabaseSync(path.join(home, 'kadan.sqlite'), {readOnly: true});
  try {
    return {version: db.prepare('PRAGMA user_version').get().user_version,
      rows: db.prepare('SELECT count(*) AS n FROM events').get().n};
  } finally { db.close(); }
};
const verdicts = report => report.checks.map(c => `${c.id}:${c.state}`);

test('정상: 막힘이 없으면 종료 코드 0이고 정상·해당 없음만 나온다', () => {
  const w = world();
  const report = runDoctor(w.deps);
  assert.equal(report.exitCode, 0);
  assert.deepEqual(report.checks.filter(c => !['ok', 'na'].includes(c.state)), []);
  assert.equal(report.checks.length, 15, '기본이 아닌 홈이라 15개가 모두 보인다');
  assert.equal(byId(report, 'dashboard-build').state, 'ok');
  assert.equal(byId(report, 'secretary-checkpoint').state, 'na');
  assert.match(renderDoctor(report), /대시보드 화면 \| 정상 \| .+ \| -/);
});

test('gui/dist가 없으면 막힘이고 종료 코드 1, 풀려면 칠 명령을 보인다', () => {
  const report = runDoctor(world({build: false}).deps);
  const row = byId(report, 'dashboard-build');
  assert.equal(row.state, 'blocked');
  assert.equal(row.fix, DASHBOARD_BUILD_COMMAND);
  assert.equal(report.exitCode, 1);
  assert.match(renderDoctor(report), /대시보드 화면 \| 막힘 \| .*503.* \| 풀려면: npm --prefix gui ci && npm run build:gui/);
});

test('index.html이 있어도 읽을 수 없으면 막힘이다(폴더 존재가 아니라 파일 읽기로 본다)', t => {
  if (process.getuid?.() === 0) return t.skip('root는 권한과 무관하게 읽는다');
  const w = world();
  const file = path.join(w.repoRoot, 'gui', 'dist', 'index.html');
  fs.chmodSync(file, 0o000);
  try {
    const report = runDoctor(w.deps);
    assert.equal(byId(report, 'dashboard-build').state, 'blocked');
    assert.match(byId(report, 'dashboard-build').reason, /읽을 수 없다/);
    assert.equal(report.exitCode, 1);
  } finally { fs.chmodSync(file, 0o600); }
});

test('복원 잠금이 남아 있으면 주의로 경로만 보이고 지우지 않는다', () => {
  const w = world();
  const lock = path.join(w.home, 'recovery', 'role-abc.lock');
  fs.mkdirSync(lock, {recursive: true});
  const report = runDoctor(w.deps);
  const row = byId(report, 'recovery-locks');
  assert.equal(row.state, 'warn');
  assert.ok(row.reason.includes(lock), '경로를 보인다');
  assert.equal(report.exitCode, 0, '주의는 종료 코드를 바꾸지 않는다');
  assert.ok(fs.existsSync(lock), 'doctor는 잠금을 지우지 않는다');
  // 주인을 모르는 잠금(빈 옛 잠금·읽을 수 없는 기록)에는 그대로 칠 수 있는 치우기 명령을 주지 않고, 확인할 명령을 모두 적는다.
  assertOnlyWords(row, lock);
  fs.writeFileSync(path.join(lock, 'owner-x.json'), '{}');
  assertOnlyWords(byId(runDoctor(w.deps), 'recovery-locks'), lock);
  assert.deepEqual(fs.readdirSync(lock), ['owner-x.json']);
});

const LOCK_USERS = ['up', 'restart', 'wake', 'sleep', 'stop', 'recovery restore'];
const assertAllUsers = row => { for (const name of LOCK_USERS) assert.ok(row.fix.includes(name), `${name}: ${row.fix}`); };
function assertOnlyWords(row, lock) {
  assert.match(row.fix, /주인을 확인할 수 없다/);
  assert.ok(row.fix.includes(lock));
  assert.doesNotMatch(row.fix, /\b(mv|mkdir|rmdir|rm)\b/);
  assertAllUsers(row);
}

// 잠금을 쥔 채 끝난 프로세스가 남긴 복원 잠금(같은 부팅)을 만들고 그 경로를 돌려준다.
function leaveEndedLock(home, session) {
  const source = `import {acquireRecoveryLock} from ${JSON.stringify(new URL('../src/secretary-resume.mjs', import.meta.url).href)};
    if (!acquireRecoveryLock(${JSON.stringify(home)}, ${JSON.stringify(session)}, {waitMs: 0})) process.exit(3);`;
  assert.equal(spawnSync(process.execPath, ['--input-type=module', '-e', source]).status, 0);
  return recoveryLockPath(home, session);
}

// 검수 exec-ac6de289 지적 3.
test('복원 잠금: 산 주인의 잠금에는 옮기라고 하지 않고, 주인이 끝난 것이 확실할 때만 옮기는 명령을 보인다', () => {
  const w = world(), session = 'kadan-doctor-lock', lock = recoveryLockPath(w.home, session);
  const row = () => byId(runDoctor(w.deps), 'recovery-locks');
  const release = acquireRecoveryLock(w.home, session, {waitMs: 0});
  assert.match(row().fix, new RegExp(`PID ${process.pid}`));
  assert.doesNotMatch(row().fix, /\b(mv|mkdir|rmdir|rm)\b/);
  release();
  // 푸는 도중 끊겨 남은 폴더는 이미 풀린 것이다.
  fs.mkdirSync(`${lock}.released-00000000-0000-4000-8000-000000000001`);
  assert.equal(row().state, 'ok');
  // 잠금을 쥔 채 끝난 프로세스(같은 부팅).
  leaveEndedLock(w.home, session);
  const before = fs.readdirSync(lock);
  assert.ok(row().fix.includes(`mv -n '${lock}' '${path.join(w.home, '.trash')}/'`), row().fix);
  assertAllUsers(row());
  // 휴지통 설정이 깨졌으면 오류 문장을 경로로 쓰지 않고 설정 복구부터 알린다.
  fs.writeFileSync(path.join(w.home, 'trash-setting.json'), '{');
  assert.match(row().fix, /TRASH_SETTING_CORRUPT.*kadan trash clear --reason/);
  assert.doesNotMatch(row().fix, /\b(mv|mkdir|rmdir|rm)\b/);
  assert.deepEqual(fs.readdirSync(lock), before, 'doctor는 잠금을 바꾸지 않는다');
});

test('관계표 등록 잠금 파일이 남아 있으면 주의로 경로를 보이고 지우지 않으며, 없으면 정상·관계표 모르면 해당 없음', () => {
  const w = world();
  assert.equal(byId(runDoctor(w.deps), 'hierarchy-lock').state, 'na', '관계표가 아직 등록되지 않았다');
  const tableDir = path.join(w.root, 'table');
  fs.mkdirSync(tableDir);
  const hierarchyPath = path.join(tableDir, 'hierarchy.json');
  fs.writeFileSync(hierarchyPath, '{}');
  appendLedger({kind: 'hierarchy-loaded', by: 'watch', path: hierarchyPath, t: new Date().toISOString()}, w.home);
  assert.equal(byId(runDoctor(w.deps), 'hierarchy-lock').state, 'ok');
  const lock = path.join(tableDir, 'hierarchy-register.lock');
  fs.writeFileSync(lock, '');
  const before = snapshot(w.root);
  const report = runDoctor(w.deps);
  const row = byId(report, 'hierarchy-lock');
  assert.equal(row.state, 'warn');
  assert.ok(row.reason.includes(lock), '경로를 보인다');
  assert.match(row.fix, /잠금 파일을 직접 지운다/);
  assert.equal(report.exitCode, 0, '주의는 종료 코드를 바꾸지 않는다');
  assert.ok(fs.existsSync(lock), 'doctor는 잠금을 지우지 않는다');
  assert.deepEqual(snapshot(w.root), before, '읽기 전용');
});

test('비서가 claude면 체크포인트는 해당 없음, codex인데 파일이 없으면 상태에 따라 주의/막힘', () => {
  const claude = world();
  startEntry(claude.home, 'claude --model x');
  assert.equal(byId(runDoctor(claude.deps), 'secretary-checkpoint').state, 'na');
  assert.match(byId(runDoctor(claude.deps), 'secretary-checkpoint').reason, /claude/);

  const living = world();
  startEntry(living.home, 'codex --model x');
  const livingRow = byId(runDoctor(living.deps), 'secretary-checkpoint');
  assert.equal(livingRow.state, 'warn', '살아 있는 비서면 주의');
  // kadan up이 대화 파일을 못 찾을 때 볼 곳. 실행기 이름으로 가르지 않으므로 문구에도 실행기 이름이 없다.
  assert.ok(livingRow.fix.startsWith('kadan up'), livingRow.fix);
  assert.ok(livingRow.fix.endsWith('대화 파일을 찾지 못한다고 나오면 실행기 표의 conversation 값을 확인한다: docs/recovery.md'), livingRow.fix);
  assert.doesNotMatch(livingRow.fix, /agy|codex|claude|\n/);

  const dead = world({alive: ['대시보드']});
  startEntry(dead.home, 'codex --model x');
  const report = runDoctor(dead.deps);
  assert.equal(byId(report, 'secretary-checkpoint').state, 'blocked', '죽은 비서는 복원이 막힌다');
  assert.equal(report.exitCode, 1);
  assert.ok(!fs.existsSync(path.join(dead.home, 'secretary-resume.json')), '체크포인트를 만들지 않는다');
});

test('체크포인트가 맞으면 정상이다(복원 판정과 같은 함수를 쓴다)', () => {
  const w = world();
  const transcript = path.join(w.root, 'rollout-x.jsonl');
  fs.writeFileSync(transcript, JSON.stringify({type: 'session_meta', payload: {id: 'conv-1', cwd: w.home}}) + '\n');
  startEntry(w.home, 'codex --model x');
  // 원장이 붙이는 필드까지 같아야 지문이 맞으므로 실제 원장에서 읽은 기록으로 지문을 만든다.
  const stored = readSystemLedger(w.home).find(e => e.kind === 'start');
  fs.writeFileSync(path.join(w.home, 'secretary-resume.json'), JSON.stringify({
    version: 1, startDigest: startDigest(stored), transcript, conversation: 'conv-1', cwd: w.home,
    command: "'codex' 'resume' 'conv-1'"}));
  assert.equal(byId(runDoctor(w.deps), 'secretary-checkpoint').state, 'ok');
});

// 비서 자리 실행기 고정을 푼 직후의 운영 상태: 비서 자리는 codex 값, 실제 비서는 agy(체크포인트 version 2).
// 자리의 실행기가 비서와 달라도 점검은 새로 실패하지 않는다(자리 값은 같은 실행기일 때만 쓰이고, 다르면 안내만 한다).
test('비서 자리가 codex이고 비서가 agy여도 체크포인트·설정 점검은 정상이다', () => {
  const w = world({settings: false});
  fs.writeFileSync(path.join(w.home, 'runner-settings.json'), JSON.stringify({version: 1, revision: 1, activePreset: 'p',
    presets: {p: {roles: {secretary: {runner: 'codex', model: 'gpt-test', effort: 'medium'}}}}, runners: TABLE}));
  const agy = 'agy --model gemini-test-high --dangerously-skip-permissions';
  const conversation = '0197aaaa-1111-4222-8333-444455556666';
  startEntry(w.home, agy);
  const stored = readSystemLedger(w.home).find(e => e.kind === 'start');
  fs.writeFileSync(path.join(w.home, 'secretary-resume.json'), JSON.stringify({version: 2, startDigest: startDigest(stored),
    cwd: w.home, harness: 'agy', conversation, command: `${agy} --conversation ${conversation}`}));
  const report = runDoctor(w.deps);
  assert.equal(byId(report, 'secretary-checkpoint').state, 'ok');
  assert.equal(byId(report, 'settings').state, 'ok');
  assert.equal(report.blocked, 0);
});

test('디코 미설정은 해당 없음, 디코 설정 오류는 주의다', () => {
  assert.equal(byId(runDoctor(world({bridge: 'no-secret'}).deps), 'base').state, 'ok');
  assert.match(byId(runDoctor(world({bridge: 'no-secret'}).deps), 'base').reason, /디코 다리 해당 없음/);
  const bad = byId(runDoctor(world({bridge: 'bad-config: 채널 없음'}).deps), 'base');
  assert.equal(bad.state, 'warn');
  assert.match(bad.reason, /디코 다리: 설정 오류/);
});

test('기반 프로세스: 비서·대시보드가 없으면 막힘, revive 멈춤 표시를 읽어 이유를 보인다', () => {
  const w = world({alive: []});
  assert.equal(byId(runDoctor(w.deps), 'base').state, 'blocked');
  fs.writeFileSync(path.join(w.home, 'revive-state.json'),
    JSON.stringify({targets: {비서: {state: 'stopped'}, 대시보드: {state: 'capped'}}}));
  const row = byId(runDoctor(w.deps), 'base');
  assert.equal(row.state, 'blocked');
  assert.match(row.reason, /비서: 사람이 꺼 둔/);
  assert.match(row.reason, /대시보드: 1시간에 3번/);
  fs.writeFileSync(path.join(w.home, 'revive-state.json'), '{깨짐');
  assert.match(byId(runDoctor(w.deps), 'base').reason, /revive-state\.json이 깨져/);
  assert.equal(fs.readFileSync(path.join(w.home, 'revive-state.json'), 'utf8'), '{깨짐', '깨진 파일을 옮기거나 고치지 않는다');
});

test('창 설정이 손상되면 막힘이고 고치는 명령을 보인다', () => {
  const w = world();
  fs.writeFileSync(path.join(w.home, 'window-setting.json'), 'not json');
  const report = runDoctor(w.deps);
  const row = byId(report, 'settings');
  assert.equal(row.state, 'blocked');
  assert.equal(row.fix, 'kadan window unset');
  assert.equal(report.exitCode, 1);
  assert.equal(fs.readFileSync(path.join(w.home, 'window-setting.json'), 'utf8'), 'not json');
});

test('runner-settings.json이 없으면 주의다', () => {
  const row = byId(runDoctor(world({settings: false}).deps), 'settings');
  assert.equal(row.state, 'warn');
  assert.match(row.fix, /kadan runners init/);
});

test('기본이 아닌 홈: 운영 바닥 거절 장치 항목이 보이고, 기본 소켓이면 막힘이다', () => {
  const w = world();
  assert.equal(byId(runDoctor(w.deps), 'live-floor').state, 'ok');
  const open = runDoctor({...w.deps, env: {...w.deps.env, KADAN_SOCKET: 'kadan'}});
  assert.equal(byId(open, 'live-floor').state, 'blocked');
  assert.match(byId(open, 'live-floor').reason, /KADAN_LIVE_FLOOR_DENIED/);
  assert.equal(open.exitCode, 1);
  const allowed = runDoctor({...w.deps, env: {...w.deps.env, KADAN_ALLOW_LIVE_FLOOR: '1'}});
  assert.equal(byId(allowed, 'live-floor').state, 'warn');
});

test('스킬 링크: 안 걸린 링크는 주의로 이름만 보이고 만들지 않는다', () => {
  const w = world({skills: false});
  const row = byId(runDoctor(w.deps), 'skills');
  assert.equal(row.state, 'warn');
  assert.match(row.reason, /kadan-go/);
  assert.equal(fs.existsSync(path.join(w.userHome, '.codex', 'skills', 'kadan-go')), false);
});

test('스킬 링크: 끊어졌거나 다른 곳을 가리키는 링크는 주의로 경로를 보이고 바꾸지 않는다', () => {
  for (const kind of ['끊김', '다른 곳']) {
    const w = world({skills: false});
    const link = path.join(w.userHome, '.codex', 'skills', 'kadan-go');
    const elsewhere = path.join(w.root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(kind === '끊김' ? path.join(w.root, 'gone') : elsewhere, link);
    const target = fs.readlinkSync(link);
    const row = byId(runDoctor(w.deps), 'skills');
    assert.equal(row.state, 'warn', kind);
    assert.ok(row.reason.includes(link), '경로를 보인다');
    assert.equal(fs.readlinkSync(link), target, '자동으로 바꾸지 않는다');
  }
});

test('스킬 링크: 다른 경로 표기여도 저장소 스킬로 풀리면 정상이다', () => {
  const w = world({skills: false});
  const alias = path.join(w.root, 'alias');
  fs.symlinkSync(w.repoRoot, alias);
  fs.symlinkSync(path.join(alias, 'skills', 'kadan-go'), path.join(w.userHome, '.codex', 'skills', 'kadan-go'));
  assert.equal(byId(runDoctor(w.deps), 'skills').state, 'ok');
});

test('비밀 파일 권한이 넓으면 주의다(값은 읽지 않는다)', () => {
  const w = world();
  fs.mkdirSync(path.join(w.home, 'secrets'), {mode: 0o700});
  const file = path.join(w.home, 'secrets', 'discord.env');
  fs.writeFileSync(file, 'DISCORD_WEBHOOK_URL=https://example.invalid/x\n', {mode: 0o644});
  fs.chmodSync(file, 0o644);
  const row = byId(runDoctor(w.deps), 'secrets');
  assert.equal(row.state, 'warn');
  assert.match(row.reason, /600보다 넓다/);
  assert.doesNotMatch(JSON.stringify(row), /example\.invalid/);
});

test('autostart: macOS에서 설치돼 있지 않으면 주의, 설치 판정은 autostart status와 같다', () => {
  const w = world();
  const report = runDoctor({...w.deps, platform: 'darwin'});
  assert.equal(byId(report, 'autostart').state, 'warn');
  assert.equal(byId(report, 'autostart').fix, 'kadan autostart install');
  assert.ok(!fs.existsSync(path.join(w.userHome, 'Library')), 'plist를 만들지 않는다');
});

test('autostart: plist의 사라진 경로(stale)는 주의, 풀려면은 autostart status 안내와 같다', () => {
  const w = world();
  const deps = {...w.deps, platform: 'darwin'};
  const rottie = path.join(w.root, 'gone-rottie');
  const options = {home: w.home, cli: deps.cli, userHome: w.userHome};
  fs.mkdirSync(path.dirname(deps.cli), {recursive: true});
  fs.writeFileSync(deps.cli, '');
  fs.writeFileSync(rottie, '#!/bin/sh\n', {mode: 0o755});
  const before = process.env.KADAN_ROTTIE_BIN;
  process.env.KADAN_ROTTIE_BIN = rottie;
  try {
    autostartCommand('install', options);
    assert.equal(byId(runDoctor(deps), 'autostart').state, 'ok', '대조군: 경로가 모두 있으면 정상');
    fs.rmSync(rottie);
    const status = autostartCommand('status', options);
    const row = byId(runDoctor(deps), 'autostart');
    assert.equal(row.state, 'warn');
    assert.ok(row.reason.includes(`KADAN_ROTTIE_BIN=${rottie}`), row.reason);
    assert.equal(row.fix, status.fix);
  } finally {
    if (before === undefined) delete process.env.KADAN_ROTTIE_BIN; else process.env.KADAN_ROTTIE_BIN = before;
  }
});

test('조회가 실패하면 확인 불가이고, 막힘이 없으면 종료 코드 2, 막힘이 함께 있으면 1이다', () => {
  const w = world();
  w.deps.probes.alive = () => { throw new Error('tmux 조회 실패'); };
  const report = runDoctor(w.deps);
  assert.equal(byId(report, 'base').state, 'unknown');
  assert.match(byId(report, 'base').reason, /조회 실패: tmux 조회 실패/);
  assert.equal(report.exitCode, 2);
  assert.deepEqual(report.checks.filter(c => c.state === 'unknown').map(c => c.id), ['base', 'secretary-checkpoint'], '둘 다 세션을 조회한다');
  const json = doctorJson(report);
  assert.deepEqual([json.ok, json.blocked, json.unknown], [false, 0, 2]);

  const both = world({build: false});
  both.deps.probes.alive = w.deps.probes.alive;
  const mixed = runDoctor(both.deps);
  assert.equal(byId(mixed, 'base').state, 'unknown');
  assert.equal(mixed.exitCode, 1, '막힘이 먼저다');
  const clear = doctorJson(runDoctor(world().deps));
  assert.deepEqual([clear.ok, clear.blocked, clear.unknown], [true, 0, 0]);
});

// 시스템 원장 읽기 한 번은 옛 원장 영역('ledger.jsonl')을 정확히 한 번 훑는다. 그 횟수를 실제 SQLite 호출에서 센다.
function countLedgerReads(run) {
  const {DatabaseSync} = createRequire(import.meta.url)('node:sqlite');
  const original = DatabaseSync.prototype.prepare;
  let reads = 0;
  DatabaseSync.prototype.prepare = function (...args) {
    const statement = original.apply(this, args), iterate = statement.iterate;
    statement.iterate = (...params) => {
      if (params.includes('ledger.jsonl')) reads++;
      return iterate.apply(statement, params);
    };
    return statement;
  };
  try { return {value: run(), reads: () => reads}; } finally { DatabaseSync.prototype.prepare = original; }
}

test('점검 한 번은 시스템 원장을 한 번만 읽고, 못 읽으면 원장을 쓰는 점검만 확인 불가이며 나머지는 계속된다', () => {
  const w = world();
  startEntry(w.home, 'codex --model x');
  const single = countLedgerReads(() => readSystemLedger(w.home));
  assert.equal(single.reads(), 1, '대조군: 읽기 한 번을 한 번으로 센다');
  const good = countLedgerReads(() => runDoctor(w.deps));
  assert.equal(good.reads(), 1);
  assert.equal(byId(good.value, 'secretary-checkpoint').state, 'warn');
  assert.equal(byId(good.value, 'hierarchy-lock').state, 'na');
  startEntry(w.home, 'claude --model x');
  assert.equal(byId(runDoctor(w.deps), 'secretary-checkpoint').state, 'na', '다음 점검은 새로 읽는다');

  const {DatabaseSync} = createRequire(import.meta.url)('node:sqlite');
  const db = new DatabaseSync(path.join(w.home, 'kadan.sqlite'));
  try { db.exec("INSERT INTO events(stream,seq,payload) VALUES('system/events.jsonl',99,'{}')"); } finally { db.close(); }
  assert.throws(() => readSystemLedger(w.home), '대조군: 이 원장은 읽을 수 없다');
  const broken = countLedgerReads(() => runDoctor(w.deps));
  assert.ok(broken.reads() <= 1, `실패한 읽기도 되풀이하지 않는다: ${broken.reads()}`);
  const unknown = broken.value.checks.filter(c => c.state === 'unknown').map(c => c.id);
  assert.deepEqual(unknown, ['secretary-checkpoint', 'hierarchy-lock', 'hierarchy-prune']);
  assert.equal(broken.value.checks.length, 15);
  assert.equal(byId(broken.value, 'storage').state, 'ok');
  assert.equal(broken.value.exitCode, 2);
});

test('되살리기 잠금을 되찾다 남은 링크는 주의로 개수·경로만 보이고 지우지 않는다', () => {
  const w = world();
  assert.equal(byId(runDoctor(w.deps), 'revive-links').state, 'ok');
  // 지금 쥔 잠금과 링크가 아닌 것은 남은 링크가 아니다.
  fs.symlinkSync(JSON.stringify({pid: process.pid, startedAt: 1}), path.join(w.home, REVIVE_LOCK_NAME));
  fs.writeFileSync(path.join(w.home, `${REVIVE_LOCK_NAME}.stale-file`), '');
  assert.equal(byId(runDoctor(w.deps), 'revive-links').state, 'ok');
  const links = ['1-a', '2-b'].map(tail => path.join(w.home, `${REVIVE_LOCK_NAME}.stale-${tail}`));
  for (const link of links) fs.symlinkSync(JSON.stringify({pid: 999999, startedAt: 1}), link);
  const before = snapshot(w.root);
  const report = runDoctor(w.deps);
  const row = byId(report, 'revive-links');
  assert.equal(row.state, 'warn');
  assert.match(row.reason, /링크 2개/);
  for (const link of links) assert.ok(row.reason.includes(link), row.reason);
  assert.equal(report.exitCode, 0, '주의는 종료 코드를 바꾸지 않는다');
  assert.deepEqual(snapshot(w.root), before, '읽기 전용');
});

// 안내에 섞인 설명은 빼고 셸에 붙여 넣을 명령만 뗀다.
const commandIn = fix => fix.match(/(?:ls -l|mkdir -p|rm) '.*$/s)?.[0];
// 셸이 실제로 읽은 낱말 목록. 명령은 실행하지 않는다(각 명령 앞에 printf를 둔다).
const shellWords = command => {
  const script = command.split(' && ').map(part => `printf '%s\\n' ${part}`).join(' && ');
  const run = spawnSync('/bin/sh', ['-c', script], {encoding: 'utf8'});
  assert.equal(run.status, 0, `${command}\n${run.stderr}`);
  return run.stdout.trimEnd().split('\n');
};
test('치우기·확인 명령은 경로에 작은따옴표가 있어도 그대로 붙여 넣을 수 있다', () => {
  for (const prefix of ['kadan-doctor-', "kadan-doc'tor-"]) {
    const w = world({prefix, skills: false});
    const link = path.join(w.userHome, '.codex', 'skills', 'kadan-go');
    fs.symlinkSync(path.join(w.root, 'gone'), link);
    const lock = leaveEndedLock(w.home, 'kadan-doctor-quote'), trash = path.join(w.home, '.trash');
    const stale = path.join(w.home, `${REVIVE_LOCK_NAME}.stale-1-a`);
    fs.symlinkSync('{}', stale);
    const table = path.join(w.root, 'hierarchy.json'), tableLock = path.join(w.root, 'hierarchy-register.lock');
    fs.writeFileSync(table, '{}');
    fs.writeFileSync(tableLock, '');
    appendLedger({kind: 'hierarchy-loaded', by: 'watch', path: table, t: new Date().toISOString()}, w.home);
    const report = runDoctor(w.deps);
    const expected = {
      skills: ['ls', '-l', link],
      'recovery-locks': ['mkdir', '-p', trash, 'mv', '-n', lock, `${trash}/`],
      'revive-links': ['mkdir', '-p', trash, 'mv', '-n', stale, `${trash}/`],
      'hierarchy-lock': ['rm', tableLock],
    };
    for (const [id, words] of Object.entries(expected)) {
      const command = commandIn(byId(report, id)?.fix ?? '');
      assert.ok(command, `${id}: 명령이 없다 — ${byId(report, id)?.fix}`);
      assert.deepEqual(shellWords(command), words, id);
      if (!fs.existsSync('/bin/zsh')) continue; // CI ubuntu에는 zsh가 없다
      const zsh = spawnSync('/bin/zsh', ['-fn', '-c', command], {encoding: 'utf8'});
      assert.equal(zsh.status, 0, `${id}: ${zsh.stderr}`);
    }
  }
});

test('관계표가 다른 폴더를 가리키는 링크면 등록·정리·인계와 같은 실제 폴더에서 잠금을 찾는다', () => {
  const w = world();
  const real = path.join(w.root, 'real'), alias = path.join(w.root, 'alias');
  fs.mkdirSync(real); fs.mkdirSync(alias);
  const link = path.join(alias, 'hierarchy.json');
  fs.symlinkSync(path.join(real, 'table.json'), link);
  appendLedger({kind: 'hierarchy-loaded', by: 'watch', path: link, t: new Date().toISOString()}, w.home);
  const row = () => byId(runDoctor(w.deps), 'hierarchy-lock');
  assert.equal(row().state, 'ok', '깨진 링크면 원래 경로로 본다');
  fs.writeFileSync(path.join(alias, 'hierarchy-register.lock'), '');
  assert.equal(row().state, 'warn', '깨진 링크면 원래 경로로 본다');
  fs.writeFileSync(path.join(real, 'table.json'), '{}');
  assert.equal(row().state, 'ok', '링크 쪽 폴더의 파일은 이 관계표의 잠금이 아니다');
  const lock = path.join(real, 'hierarchy-register.lock');
  withHierarchyLock(fs.realpathSync(link), () => {
    assert.equal(row().state, 'warn');
    assert.ok(row().reason.includes(lock), row().reason);
  });
  assert.equal(row().state, 'ok');
});

// 검수 876d9afe-1.
test('관계표의 실제 폴더에 접근할 수 없으면 정상이나 삭제 안내가 아니라 확인 불가다', t => {
  if (process.getuid?.() === 0) return t.skip('root는 권한과 무관하게 읽는다');
  const w = world();
  const real = path.join(w.root, 'real'), alias = path.join(w.root, 'alias');
  fs.mkdirSync(real); fs.mkdirSync(alias);
  const link = path.join(alias, 'hierarchy.json');
  fs.writeFileSync(path.join(real, 'table.json'), '{}');
  fs.writeFileSync(path.join(real, 'hierarchy-register.lock'), '');
  fs.symlinkSync(path.join(real, 'table.json'), link);
  appendLedger({kind: 'hierarchy-loaded', by: 'watch', path: link, t: new Date().toISOString()}, w.home);
  const look = () => {
    const report = runDoctor(w.deps), row = byId(report, 'hierarchy-lock');
    return {state: row.state, fix: row.fix, exitCode: report.exitCode, denied: row.reason.includes('EACCES')};
  };
  const seen = {};
  fs.chmodSync(real, 0o000);
  try {
    seen['실제 잠금만 있음'] = look();
    fs.writeFileSync(path.join(alias, 'hierarchy-register.lock'), '');
    seen['링크 쪽에도 같은 이름 파일이 있음'] = look();
  } finally { fs.chmodSync(real, 0o700); }
  const unknown = {state: 'unknown', fix: '', exitCode: 2, denied: true};
  assert.deepEqual(seen, {'실제 잠금만 있음': unknown, '링크 쪽에도 같은 이름 파일이 있음': unknown});
  assert.equal(byId(runDoctor(w.deps), 'hierarchy-lock').state, 'warn', '대조군: 접근할 수 있으면 실제 잠금을 본다');
});

test('--json 꼴: 같은 내용을 id·state·stateLabel·reason·fix로 낸다', () => {
  const json = doctorJson(runDoctor(world({build: false}).deps));
  assert.equal(json.ok, false);
  assert.equal(json.blocked, 1);
  const row = json.checks.find(c => c.id === 'dashboard-build');
  assert.deepEqual(Object.keys(row), ['id', 'name', 'state', 'stateLabel', 'reason', 'fix']);
  assert.equal(row.stateLabel, '막힘');
  assert.equal(json.checks.find(c => c.id === 'runtime').fix, null);
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(json)));
});

test('무쓰기 잠금(JSONL): doctor 전후로 파일 목록·크기·mtime이 같다', () => {
  const w = world();
  startEntry(w.home, 'codex --model x');
  fs.mkdirSync(path.join(w.home, 'recovery', 'role-x.lock'), {recursive: true});
  fs.mkdirSync(path.join(w.home, 'secrets'), {mode: 0o700});
  fs.writeFileSync(path.join(w.home, 'revive-state.json'), '{깨짐');
  fs.writeFileSync(path.join(w.home, 'window-setting.json'), 'not json');
  const before = snapshot(w.root);
  runDoctor({...w.deps, platform: 'darwin'});
  runDoctor(w.deps);
  assert.deepEqual(snapshot(w.root), before);
});

test('무쓰기 잠금(빈 홈·없는 폴더): 홈이 없어도 아무것도 만들지 않는다', () => {
  const w = world();
  const missing = path.join(w.root, 'nothing-here');
  const report = runDoctor({...w.deps, home: missing, env: {...w.deps.env, KADAN_HOME: missing}});
  assert.equal(byId(report, 'storage').state, 'blocked');
  assert.equal(fs.existsSync(missing), false);
});

test('데이터 무변경(SQLite 닫힌 원장): 행 수·user_version·본파일 내용이 같고 체크포인트도 읽는다', () => {
  const w = world();
  createDatabase(w.home);
  writeStorageMarker(w.home, 'sqlite');
  startEntry(w.home, 'codex --model x');
  const rows = userVersion(w.home);
  const before = snapshot(w.root);
  const report = runDoctor(w.deps);
  assert.equal(byId(report, 'storage').state, 'ok');
  assert.notEqual(byId(report, 'secretary-checkpoint').state, 'unknown', '닫힌 원장도 status와 같은 길로 읽는다');
  assert.deepEqual(userVersion(w.home), rows);
  assert.deepEqual(snapshot(w.root), before);
});

test('데이터 무변경(SQLite 살아 있는 쓰기 프로세스): 쓰는 동안에도 판정이 쓰기 없을 때와 같다', async () => {
  const w = world();
  createDatabase(w.home);
  writeStorageMarker(w.home, 'sqlite');
  startEntry(w.home, 'codex --model x');
  const quiet = verdicts(runDoctor(w.deps));
  // 작은 쓰기 프로세스 하나: 고정 5건을 40ms 간격으로 쓰고 끝난다(부하 시험 아님, 자체 종료 상한 10초).
  const code = `const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1]);
    db.exec('PRAGMA busy_timeout=5000');let n=0;process.send('ready');
    const t=setInterval(()=>{db.exec("INSERT INTO events(stream,seq,payload) VALUES('probe',"+(++n)+",'{}')");
    if(n>=5){clearInterval(t);db.close();process.exit(0);}},40);setTimeout(()=>process.exit(2),10000).unref();`;
  const child = spawn(process.execPath, ['-e', code, path.join(w.home, 'kadan.sqlite')], {stdio: ['ignore', 'ignore', 'inherit', 'ipc']});
  const exited = new Promise(resolve => child.on('exit', resolve));
  await new Promise(resolve => child.once('message', resolve));
  try {
    for (let i = 0; i < 3; i++) assert.deepEqual(verdicts(runDoctor(w.deps)), quiet, `쓰기 중 ${i + 1}번째`);
  } finally { child.kill('SIGKILL'); }
  await exited;
  const rows = userVersion(w.home);
  assert.equal(rows.version, 1);
  const before = snapshot(w.root);
  runDoctor(w.deps);
  assert.deepEqual(userVersion(w.home), rows);
  assert.deepEqual(snapshot(w.root), before);
});

test('CLI: kadan doctor --json은 격리 홈에서 JSON을 내고, 막힘이 있으면 종료 코드 1이며 홈을 바꾸지 않는다', () => {
  const root = tmp('kadan-doctor-cli-');
  const home = path.join(root, 'home'), user = path.join(root, 'user');
  fs.mkdirSync(home); fs.mkdirSync(user);
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const tmuxTmp = path.join(root, 'tmuxtmp');
  fs.mkdirSync(tmuxTmp);
  const env = {...process.env, HOME: user, KADAN_HOME: home, KADAN_SOCKET: `kadan-doctor-${process.pid}`,
    KADAN_WINDOW: 'none', KADAN_NOTIFY: 'off', KADAN_FLOOR: 'tmux', TMUX_TMPDIR: tmuxTmp};
  delete env.KADAN_ROLE;
  const before = snapshot(root);
  const run = spawnSync(process.execPath, [cli, 'doctor', '--json'], {env, encoding: 'utf8', timeout: 30000});
  const json = JSON.parse(run.stdout);
  assert.equal(json.checks.length, 15);
  assert.equal(json.checks.find(c => c.id === 'base').state, 'blocked', '세션이 하나도 없다');
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.deepEqual(snapshot(root), before, '홈과 사용자 폴더의 데이터·상태가 같다');
  for (const name of fs.readdirSync(tmuxTmp)) {
    assert.deepEqual(fs.readdirSync(path.join(tmuxTmp, name)), [], '런타임 폴더 안에 소켓·세션이 없다');
  }
  const text = spawnSync(process.execPath, [cli, 'doctor'], {env, encoding: 'utf8', timeout: 30000});
  assert.match(text.stdout, /^node·tmux \| (정상|막힘) \| /m);
  assert.equal(spawnSync(process.execPath, [cli, 'doctor', '--help'], {env, encoding: 'utf8'}).status, 0);
  assert.equal(spawnSync(process.execPath, [cli, 'doctor', 'extra'], {env, encoding: 'utf8'}).status, 2);
});

test('doctor: 표시 파일·DB 없이 옛 ledger.jsonl 흔적만 있으면 변환 필요 안내(주의)이고 파일을 바꾸지 않는다', () => {
  const w = world();
  fs.writeFileSync(path.join(w.home, 'ledger.jsonl'), '{"kind":"x"}\n');
  const before = snapshot(w.home);
  const storage = byId(runDoctor(w.deps), 'storage');
  assert.equal(storage.state, 'warn', JSON.stringify(storage));
  assert.match(storage.reason,/변환 필요.*ledger\.jsonl.*import가 없다.*jsonl-last.*체크아웃.*storage import/);
  assert.deepEqual(snapshot(w.home), before);
});

test('doctor: 흔적 없는 빈 홈은 해당 없음(na)이다', () => {
  const w = world();
  assert.equal(byId(runDoctor(w.deps), 'storage').state, 'na');
});
