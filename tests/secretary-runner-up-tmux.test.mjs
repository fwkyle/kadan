// 실제 CLI(kadan up·up --auto·restart 비서)와 실제 tmux·ps·lsof로, codex가 아닌 비서(agy·claude)가 같은 대화로 이어지는지 본다.
// 실행기는 가짜 Node 스크립트(이름만 agy·claude)다. 격리 홈·격리 tmux 서버·가짜 사용자 홈(HOME)만 쓰고 실제 실행기·로그인 저장소는 건드리지 않는다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {ledgerHome, appendLedger, readLedger} from '../src/ledger.mjs';
import {tmuxFloor, tmux} from '../src/floor-tmux.mjs';
import {DEFAULT_FAMILIES} from '../src/runner-settings.mjs';
import {readReviveState} from '../src/revive.mjs';
import {writeClaudeSettings, claudeSettingsPath} from '../src/stop-hook-settings.mjs';
import {AGY_CONVERSATION_PATTERN, AGY_CONVERSATION_STORED} from './helpers/runner-table.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const skip = spawnSync('tmux', ['-V']).status !== 0;
const SESSION = 'kadan-비서';
const AGY_ID = '0197aaaa-1111-4222-8333-444455556666';
const CLAUDE_ID = '0197cccc-1111-4222-8333-444455556666';
// 가짜 실행기는 부모(창 안 프로세스)가 사라지면 스스로 끝난다(창을 끄는 쪽이 못 끄면 고아로 남는다).
const WATCH_PARENT = 'const pp=process.ppid;setInterval(()=>{try{process.kill(pp,0)}catch{process.exit(0)}},200);';
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const pad = value => String(value).padStart(2, '0');

function setup(t, port, {home = ledgerHome(), socket = 'runner'} = {}) {
  const prior = {socket: process.env.KADAN_SOCKET, tmpdir: process.env.TMUX_TMPDIR};
  process.env.KADAN_SOCKET = `s${process.pid}${socket}`;
  const work = fs.mkdtempSync('/tmp/ku-'); // 소켓 경로가 길면 tmux가 거절한다. 비서의 작업 폴더로도 쓴다.
  process.env.TMUX_TMPDIR = work;
  t.after(() => {
    tmux(['kill-server']);
    fs.rmSync(work, {recursive: true, force: true});
    for (const [key, value] of [['KADAN_SOCKET', prior.socket], ['TMUX_TMPDIR', prior.tmpdir]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const cwd = fs.realpathSync(work);
  const dir = path.join(home, 'runner-up');
  // 가짜 사용자 홈: agy의 로그·대화·presence 폴더가 실제와 같은 자리(~/.gemini/antigravity-cli/)에 있다.
  // lsof가 내는 실제 경로와 맞아야 하므로(표의 `^~/`는 홈 폴더 글자 그대로다) 심볼릭 링크를 푼 경로를 쓴다.
  fs.mkdirSync(path.join(home, 'user-home'), {recursive: true});
  const userHome = fs.realpathSync(path.join(home, 'user-home'));
  const agyRoot = path.join(userHome, '.gemini', 'antigravity-cli');
  const agyLogs = path.join(agyRoot, 'log');
  const conversations = path.join(agyRoot, 'conversations');
  const presence = path.join(agyRoot, 'presence');
  for (const made of [agyLogs, conversations, presence, path.join(dir, 'sessions')]) fs.mkdirSync(made, {recursive: true});
  const notices = path.join(dir, 'notices.log');
  // 실행기 표: 대화 찾기 경로는 모두 격리 홈 안이다(실제 ~/.claude·~/.gemini를 읽지 않는다). 비서 자리는 운영처럼 codex로 채운다.
  fs.writeFileSync(path.join(home, 'runner-settings.json'), JSON.stringify({
    version: 1, revision: 3, activePreset: 'A', families: DEFAULT_FAMILIES, blocked: [],
    runners: {
      codex: {spawn: 'codex --model {model} -c model_reasoning_effort="{effort}"', models: [{model: 'gpt-6-sol', efforts: ['medium', 'high']}]},
      agy: {spawn: 'agy --model {model} --dangerously-skip-permissions',
        resume: 'agy --model {model} --dangerously-skip-permissions --conversation {conversation}',
        // 운영 표에 넣는 값 그대로: 홈의 agy 폴더 아래 열린 .db 또는 presence 잠금이 ID 출처, 저장 파일은 stored로 확인한다.
        conversation: {kind: 'open-file', pattern: AGY_CONVERSATION_PATTERN, stored: AGY_CONVERSATION_STORED}},
      claude: {spawn: 'claude --model {model} --effort {effort} --dangerously-skip-permissions',
        resume: 'claude --model {model} --effort {effort} --dangerously-skip-permissions --resume {conversation}',
        conversation: {kind: 'pid-json', path: `${path.join(dir, 'sessions')}/{pid}.json`, field: 'sessionId'}},
    },
    presets: {A: {label: '시험', roles: {secretary: {runner: 'codex', model: 'gpt-6-sol', effort: 'medium'}}}}}));
  const launchFile = name => path.join(dir, `${name.replace('/', '-')}-launches.jsonl`);
  const db = path.join(conversations, `${AGY_ID}.db`);
  fs.writeFileSync(db, '');
  // 가짜 agy: 쉬는 agy의 실제 모양대로 대화 .db는 열지 않고 presence 잠금만 연 채 머문다(2026-12-02 운영 실측). .db는 디스크에만 있다.
  // 가짜 claude: 자기 PID 파일에 대화 ID를 적는다. 둘 다 받은 인자를 한 줄 적는다.
  const lockOf = id => path.join(presence, `${id}.lock`);
  for (const id of [AGY_ID, CLAUDE_ID]) { fs.writeFileSync(lockOf(id), ''); fs.writeFileSync(path.join(conversations, `${id}.db`), ''); }
  const fakes = {
    agy: `const fd=fs.openSync(${JSON.stringify(lockOf(AGY_ID))},'r');`,
    claude: `fs.writeFileSync(${JSON.stringify(path.join(dir, 'sessions'))}+'/'+process.pid+'.json',JSON.stringify({sessionId:${JSON.stringify(CLAUDE_ID)}}));`,
  };
  // 대화가 아직 없는 agy(첫 입력 전의 새 비서): 이름은 agy여야 실행기로 읽히므로 다른 폴더에 둔다.
  // 이 가짜는 **다른 폴더**의 같은 이름 잠금(…/antigravity-cli/presence/<ID>.lock)을 열고 있고, 그 ID의 저장 파일은 정상 폴더에 있다.
  // 홈의 agy 폴더 밖 파일은 근거가 아니므로(2026-12-02 검수 발견) 대화가 없는 것으로 읽혀야 한다 — 그 ID로 복원 정보를 만들면 다른 대화가 열린다.
  fs.mkdirSync(path.join(dir, 'fresh'));
  const strayLock = path.join(dir, 'antigravity-cli', 'presence', `${CLAUDE_ID}.lock`);
  fs.mkdirSync(path.dirname(strayLock), {recursive: true});
  fs.writeFileSync(strayLock, '');
  fakes['fresh/agy'] = `const stray=fs.openSync(${JSON.stringify(strayLock)},'r');`;
  // 서로 다른 대화의 presence 잠금 둘을 연 agy(대화를 하나로 정할 수 없는 새 비서).
  fs.mkdirSync(path.join(dir, 'twin'));
  fakes['twin/agy'] = `const a=fs.openSync(${JSON.stringify(lockOf(AGY_ID))},'r'),b=fs.openSync(${JSON.stringify(lockOf(CLAUDE_ID))},'r');`;
  for (const [name, body] of Object.entries(fakes)) {
    fs.writeFileSync(path.join(dir, name), `#!${process.execPath}
const fs=require('fs');${body}
fs.appendFileSync(${JSON.stringify(launchFile(name))},JSON.stringify(process.argv.slice(2))+'\\n');
console.log('›');${WATCH_PARENT}`, {mode: 0o700});
  }
  const launches = name => fs.existsSync(launchFile(name))
    ? fs.readFileSync(launchFile(name), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const waitLaunch = (name, count) => {
    for (let i = 0; i < 200 && launches(name).length < count; i++) sleep(50);
    assert.equal(launches(name).length, count, `가짜 ${name}가 ${count}번째로 떴다`);
    return launches(name).at(-1);
  };
  const env = {...process.env, KADAN_HOME: home, KADAN_WINDOW: 'none', KADAN_FLOOR: 'tmux', KADAN_NOTIFY: 'off', HOME: userHome,
    KADAN_TEST_NOTIFY_SINK: notices, KADAN_TEST_SYSTEM_NOTIFY_TIMEOUT_MS: '30000'};
  const kadanWith = (extra, ...args) => spawnSync(process.execPath, [cli, ...args], {encoding: 'utf8', timeout: 60000, env: {...env, ...extra}});
  const kadan = (...args) => kadanWith({}, ...args);
  const upWith = (vars, ...extra) => kadanWith(vars, 'up', ...(extra.includes('--cmd') ? [] : ['--cmd', 'sh']), '--port', String(port), '--hidden', '--no-prompt', ...extra);
  const up = (...extra) => upWith({}, ...extra);
  // 사람이 손으로 띄운 비서와 같은 원장 꼴: 세션을 만들고 start 한 줄을 남긴다.
  const startSecretary = (name, cmd) => {
    const created = tmuxFloor.create({session: SESSION, role: '비서', home, cwd, cmd});
    appendLedger({kind: 'start', floor: 'tmux', role: '비서', session: SESSION, cwd, cmd, by: 'test', roleProfile: 'secretary', ...created}, home);
    return created;
  };
  const killSecretary = () => {
    tmux(['kill-session', '-t', `=${SESSION}`]);
    for (let i = 0; i < 100 && tmuxFloor.alive(SESSION); i++) sleep(50);
    assert.equal(tmuxFloor.alive(SESSION), false);
  };
  const ledger = () => readLedger(home);
  const secretaryStarts = () => ledger().filter(e => e.kind === 'start' && e.session === SESSION);
  const secretaryRevives = () => ledger().filter(e => e.kind === 'revive' && e.target === '비서');
  const noticeLines = () => fs.existsSync(notices) ? fs.readFileSync(notices, 'utf8').split('\n').filter(Boolean) : [];
  const checkpoint = () => JSON.parse(fs.readFileSync(path.join(home, 'secretary-resume.json'), 'utf8'));
  // 1분 전에 로그인(저장소 인증)한 agy 로그 한 개. 줄 모양만 실제 로그를 따른다.
  const writeLoggedInLog = () => {
    const at = new Date(Date.now() - 60_000);
    const day = `${pad(at.getMonth() + 1)}${pad(at.getDate())}`, time = `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
    fs.writeFileSync(path.join(agyLogs, `cli-${at.getFullYear()}${day}_${time.replaceAll(':', '')}.log`),
      `I${day} ${time}.000001       1 auth.go:120] ChainedAuth: authenticated via keyring (effective: keyring)\n`);
  };
  return {home, dir, cwd, kadan, up, upWith, startSecretary, killSecretary, launches, waitLaunch, secretaryStarts, secretaryRevives,
    noticeLines, checkpoint, writeLoggedInLog};
}

const freePort = () => new Promise(resolve => {
  const server = net.createServer();
  server.listen(0, '127.0.0.1', () => { const {port} = server.address(); server.close(() => resolve(port)); });
});

test('실제 CLI: 손으로 띄운 agy 비서는 kyle 조치 전에는 그대로이고, 조치 뒤에는 로그인 확인될 때만 자동 복원된다. claude 비서는 restart·up 복원이 같은 대화다', {skip}, async t => {
  const f = setup(t, await freePort());
  const agyCmd = `${path.join(f.dir, 'agy')} --model fake-neon-high --dangerously-skip-permissions`;
  const resumeArgs = ['--model', 'fake-neon-high', '--dangerously-skip-permissions', '--conversation', AGY_ID];

  // ── 0) 새 agy 비서를 처음 띄움(첫 입력 전): 복원 정보는 아직 못 만들지만 오류가 아니다. 끄면 다시 띄우는 명령을 알려 준다 ──
  fs.writeFileSync(path.join(f.home, 'auto-trust.off'), '');
  const fresh = f.up('--cmd', `${path.join(f.dir, 'fresh', 'agy')} --model fake-neon-high --dangerously-skip-permissions`);
  assert.equal(fresh.status, 0, fresh.stdout + fresh.stderr);
  assert.match(fresh.stdout, /비서 대화 복원 정보는 첫 대화 뒤에 저장된다/);
  assert.doesNotMatch(fresh.stdout + fresh.stderr, /저장 확인 필요/);
  assert.equal(fs.existsSync(path.join(f.home, 'secretary-resume.json')), false);
  const stopped = f.kadan('stop', '비서');
  assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr);
  assert.match(stopped.stdout, /`kadan start 비서 --profile secretary --inherit-mail --cmd "<띄울 실행기 명령>"`/);
  assert.equal(readReviveState(f.home).targets.비서.state, 'stopped');

  // ── 1) 머지 직후 운영과 같은 상태: 사람이 끈 표시(stopped)가 남아 있고 agy 비서를 손으로 띄웠다 ──
  const first = f.startSecretary('agy', agyCmd);
  f.waitLaunch('agy', 1);
  const alive = f.up('--auto');
  assert.equal(alive.status, 0, alive.stdout + alive.stderr);
  assert.equal(String(tmuxFloor.pid(SESSION)), String(first.panePid), '살아 있는 비서를 건드리지 않는다');
  assert.doesNotMatch(alive.stdout, /직접 종료한 비서/, '멈춤 표시가 남았어도 비서가 떠 있으면 안내하지 않는다');
  f.killSecretary();
  const dead = f.up('--auto');
  assert.equal(dead.status, 0, dead.stdout + dead.stderr);
  assert.equal(tmuxFloor.alive(SESSION), false, '멈춤 표시가 있는 비서는 어떤 실행기든 되살리지 않는다');
  assert.equal(f.secretaryStarts().length, 2, '새로 띄운 것과 손으로 띄운 것뿐이다');
  assert.deepEqual(f.secretaryRevives(), []);
  assert.equal(f.launches('agy').length, 1);
  assert.equal(fs.existsSync(path.join(f.home, 'secretary-resume.json')), false, '체크포인트도 만들지 않는다');
  assert.equal(readReviveState(f.home).targets.비서.state, 'stopped');

  // ── 2) kyle의 수동 단계: 비서가 떠 있을 때 kadan up → 멈춤 표시가 풀리고 표 길 체크포인트가 생긴다 ──
  f.startSecretary('agy', agyCmd);
  f.waitLaunch('agy', 2);
  const manual = f.up();
  assert.equal(manual.status, 0, manual.stdout + manual.stderr);
  assert.deepEqual(readReviveState(f.home).targets, {});
  const saved = f.checkpoint();
  assert.deepEqual([saved.version, saved.harness, saved.conversation], [2, 'agy', AGY_ID]);
  assert.equal(saved.command, `${agyCmd} --conversation ${AGY_ID}`);

  // ── 3) 재부팅처럼 tmux 서버가 통째로 사라졌는데 로그인 근거가 없다 → 띄우지 않고 한 번만 알린 뒤 멈춘다 ──
  // 서버 손실 주기는 기반 알림을 모아 요약으로 보낸다. 보류 알림은 울리는 알림이라 그 주기에도 바로 나가야 한다.
  tmux(['kill-server']);
  for (let i = 0; i < 100 && tmuxFloor.alive(SESSION); i++) sleep(50);
  const heldNotices = () => f.noticeLines().filter(line => /agy 비서를 자동으로 다시 띄우지 않았습니다/.test(line));
  assert.equal(heldNotices().length, 0);
  const held = f.up('--auto');
  assert.equal(held.status, 0, held.stdout + held.stderr);
  assert.equal(tmuxFloor.alive(SESSION), false);
  assert.equal(tmuxFloor.alive('kadan-대시보드'), true, '다른 기반 프로세스는 그대로 되살린다');
  assert.match(held.stdout, /비서: 자동 복원 보류\(agy-login-no-recent-evidence\) — 멈춤/);
  assert.equal(readReviveState(f.home).targets.비서.state, 'held');
  assert.deepEqual(f.secretaryRevives().map(e => [e.result, e.detail]), [['held', 'agy-login-no-recent-evidence']]);
  assert.equal(heldNotices().length, 1, '보류 알림 한 통');
  for (let i = 0; i < 2; i++) {
    const again = f.up('--auto');
    assert.equal(again.stdout.trim(), '', `보류 뒤 주기는 조용하다: ${again.stdout}`);
  }
  assert.equal(heldNotices().length, 1, '매분 다시 알리지 않는다');
  const before = f.noticeLines().length;
  assert.equal(f.secretaryRevives().length, 1);
  // 로그인 근거가 생겨도 보류는 사람이 푼다(자동 주기는 건너뛴다).
  f.writeLoggedInLog();
  f.up('--auto');
  assert.equal(tmuxFloor.alive(SESSION), false);
  assert.equal(f.launches('agy').length, 2);

  // ── 4) 사람이 친 kadan up: 가드 없이 같은 대화로 연다(보류도 풀린다) ──
  const reopened = f.up();
  assert.equal(reopened.status, 0, reopened.stdout + reopened.stderr);
  assert.match(reopened.stdout, /이전 비서 대화 복원됨/);
  assert.deepEqual(f.waitLaunch('agy', 3), resumeArgs);
  assert.deepEqual(readReviveState(f.home).targets, {});

  // ── 5) 로그인 확인됨 → 자동 주기가 같은 대화로 복원한다. 비서 자리(codex) 값은 agy 명령에 끼지 않는다 ──
  f.killSecretary();
  const restored = f.up('--auto');
  assert.equal(restored.status, 0, restored.stdout + restored.stderr);
  assert.match(restored.stdout, /비서: 다시 띄움\(이번 1시간 1번째\)/);
  assert.doesNotMatch(restored.stdout, /비서 실행 모델 설정/);
  // 자리의 실행기(codex)가 비서(agy)와 다르다는 안내는 복원한 그 주기에 한 줄만 나온다(경고가 아니다).
  assert.equal(restored.stdout.split('\n').filter(line => /\] 안내: 비서 자리의 실행기\(codex\)가 지금 비서의 실행기\(agy\)와 달라/.test(line)).length, 1,
    restored.stdout);
  assert.doesNotMatch(restored.stdout + restored.stderr, /경고: 비서/);
  assert.deepEqual(f.waitLaunch('agy', 4), resumeArgs);
  const agyStart = f.secretaryStarts().at(-1);
  assert.equal(agyStart.secretaryConversation, AGY_ID);
  assert.equal('modelFromSettings' in agyStart || 'modelFromSettingsSkipped' in agyStart, false);
  assert.equal(f.secretaryRevives().at(-1).result, 'started');
  assert.equal(f.noticeLines().length, before, '복원 소식은 울리지 않는다');

  // ── 6) 실행기 교체 뒤의 claude 비서: restart와 up --auto 복원이 같은 대화(--resume)와 Stop 훅 설정으로 열린다 ──
  assert.equal(f.kadan('stop', '비서').status, 0);
  // 직접 끈 비서(KDN-TODO-297): 자동 실행과 역할 창의 up은 열지 않고, 사람이 친 up은 같은 대화로 연다.
  // 멈춤 표시로 건너뛰는 첫 자동 주기도 되살리는 명령을 한 번 알리고, 다음 주기에는 되풀이하지 않는다(검수 exec-ac6de289 지적 5).
  const skipped = f.up('--auto');
  assert.equal(skipped.status, 0, skipped.stdout + skipped.stderr);
  assert.match(skipped.stdout, /직접 종료한 비서는 자동으로 복원하지 않습니다.*: kadan up$/m);
  assert.doesNotMatch(f.up('--auto').stdout, /직접 종료한 비서/);
  assert.equal(readReviveState(f.home).targets.비서.state, 'stopped', '알려도 멈춤 표시는 그대로다');
  const byRole = f.upWith({KADAN_ROLE: '시험-역할'});
  assert.equal(byRole.status, 1, byRole.stdout + byRole.stderr);
  assert.match(byRole.stdout, /직접 종료한 비서는 자동으로 복원하지 않습니다.*: kadan up$/m);
  // 역할 창의 up이 "사람이 끔" 표시를 풀었어도 자동 실행은 원장의 stop을 보고 거절한다.
  assert.match(f.up('--auto').stdout, /직접 종료한 비서는 자동으로 복원하지 않습니다/);
  assert.equal(tmuxFloor.alive(SESSION), false);
  assert.equal(f.launches('agy').length, 4);
  const byHuman = f.up();
  assert.equal(byHuman.status, 0, byHuman.stdout + byHuman.stderr);
  assert.match(byHuman.stdout, /이전 비서 대화 복원됨/);
  assert.doesNotMatch(byHuman.stdout, /로티 탭 붙이기/, '로티를 쓰지 않는 설정이면 조용하다');
  assert.deepEqual(f.waitLaunch('agy', 5), resumeArgs);
  assert.equal(f.secretaryStarts().at(-1).secretaryConversation, AGY_ID);
  assert.equal(f.kadan('stop', '비서').status, 0);
  writeClaudeSettings(f.home);
  const claudeCmd = `${path.join(f.dir, 'claude')} --model fake-claude --effort low --dangerously-skip-permissions`;
  f.startSecretary('claude', claudeCmd);
  f.waitLaunch('claude', 1);
  assert.equal(f.up().status, 0);
  assert.deepEqual([f.checkpoint().version, f.checkpoint().harness, f.checkpoint().conversation], [2, 'claude', CLAUDE_ID]);
  const claudeArgs = ['--settings', claudeSettingsPath(f.home), '--model', 'fake-claude', '--effort', 'low',
    '--dangerously-skip-permissions', '--resume', CLAUDE_ID];
  const restart = f.kadan('restart', '비서', '--force', '--reason', '시험');
  assert.equal(restart.status, 0, restart.stdout + restart.stderr);
  assert.match(restart.stdout, new RegExp(`다시 띄움: kadan-비서 \\(claude fake-claude, 대화 ${CLAUDE_ID}`));
  assert.doesNotMatch(restart.stderr, /비서 실행 모델 설정/);
  assert.equal(restart.stderr.split('\n').filter(line => /^안내: 비서 자리의 실행기\(codex\)가 지금 비서의 실행기\(claude\)와 달라/.test(line)).length, 1,
    restart.stderr);
  assert.deepEqual(f.waitLaunch('claude', 2), claudeArgs);
  const refused = f.kadan('restart', '비서', '--force', '--model-from-settings');
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /비서 자리 실행기\(codex\)가 이 비서의 실행기\(claude\)와 다르다.*기존 세션은 그대로 둔다/);
  assert.equal(f.launches('claude').length, 2, '끄지 않는다');
  f.killSecretary();
  const claudeRestored = f.up('--auto');
  assert.equal(claudeRestored.status, 0, claudeRestored.stdout + claudeRestored.stderr);
  assert.deepEqual(f.waitLaunch('claude', 3), claudeArgs);
  assert.equal(f.secretaryStarts().at(-1).secretaryConversation, CLAUDE_ID);
});

test('실제 CLI: 새로 띄운 agy 비서가 대화 둘을 열고 있으면 첫 kadan up부터 그 이유를 내고 "첫 대화 전" 안내로 덮지 않는다', {skip}, async t => {
  const home = fs.mkdtempSync(path.join(ledgerHome(), 'twin-home-'));
  const f = setup(t, await freePort(), {home, socket: 'twin'});
  fs.writeFileSync(path.join(f.home, 'auto-trust.off'), '');
  const first = f.up('--cmd', `${path.join(f.dir, 'twin', 'agy')} --model fake-neon-high --dangerously-skip-permissions`);
  f.waitLaunch('twin/agy', 1);
  assert.equal(first.status, 1, first.stdout + first.stderr);
  assert.match(first.stderr, /비서 대화 복원 정보 저장 확인 필요: .*서로 다른 대화 2개/);
  assert.doesNotMatch(first.stdout, /첫 대화 뒤에 저장된다/);
  assert.equal(tmuxFloor.alive(SESSION), true, '비서 자체는 떠 있다');
  assert.equal(fs.existsSync(path.join(f.home, 'secretary-resume.json')), false);
  // 떠 있는 비서에 다시 쳐도 같은 이유·같은 종료 코드다(첫 실행과 다르지 않다).
  const again = f.up();
  assert.equal(again.status, 1, again.stdout + again.stderr);
  assert.match(again.stderr, /서로 다른 대화 2개/);
});

// KDN-TODO-154: 첫 재개에서 로티 탭을 못 연 이유가 autostart.log(up --auto의 표준 출력)에 한 번 남는다. 로티는 가짜 실행 파일이다.
test('실제 CLI: up --auto의 첫 재개가 탭을 못 열면 이유를 한 번 남기고, 다음 주기에 되풀이하지 않는다',
  {skip: skip || process.platform !== 'darwin'}, async t => {
    const home = fs.mkdtempSync(path.join(ledgerHome(), 'tab-home-'));
    const f = setup(t, await freePort(), {home, socket: 'tab'});
    f.startSecretary('claude', `${path.join(f.dir, 'claude')} --model fake-claude --effort low --dangerously-skip-permissions`);
    f.waitLaunch('claude', 1);
    const first = f.up();
    assert.equal(first.status, 0, first.stdout + first.stderr);
    f.killSecretary();
    const rottieBin = path.join(f.dir, 'rottie');
    fs.writeFileSync(rottieBin, '#!/bin/sh\necho \'{"ok":false,"error":{"code":"FAKE_DOWN","message":"down"}}\'\nexit 1\n', {mode: 0o700});
    fs.writeFileSync(path.join(home, 'window-setting.json'), JSON.stringify({version: 1, window: 'rottie', rottieBin}));
    const lines = result => result.stdout.split('\n').filter(line => /비서 로티 탭 붙이기/.test(line));
    const resumed = f.up('--auto');
    assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr);
    assert.match(resumed.stdout, /이전 비서 대화 복원됨/, resumed.stdout + resumed.stderr);
    f.waitLaunch('claude', 2);
    assert.equal(lines(resumed).length, 1, resumed.stdout);
    assert.match(lines(resumed)[0], /건너뜀: 로티가 응답하지 않음/);
    assert.deepEqual(lines(f.up('--auto')), []);
  });
