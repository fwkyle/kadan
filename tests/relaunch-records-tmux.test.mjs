// 실제 CLI(kadan start를 한 번 더 치기 → recovery inspect → restart)와 실제 tmux·ps·lsof로, 다시 친 기록의 모양과 그 뒤 재시작·비서 복원 정보를 본다.
// 실행기는 가짜 Node 스크립트(이름만 codex)이고 격리 홈·격리 tmux 서버만 쓴다. 모델·대화 ID는 가짜 값이다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {ledgerHome, readLedger} from '../src/ledger.mjs';
import {tmuxFloor, tmux} from '../src/floor-tmux.mjs';
import {startDigest} from '../src/secretary-resume.mjs';
import {settingsWith} from './helpers/runner-table.mjs';
import {relaunchRecord} from './helpers/relaunch-record.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const skip = spawnSync('tmux', ['-V']).status !== 0;
const ID = '0197aaaa-1111-4222-8333-444455556666';
// 가짜 실행기는 부모(창 안 프로세스)가 사라지면 스스로 끝난다.
const WATCH_PARENT = 'const pp=process.ppid;setInterval(()=>{try{process.kill(pp,0)}catch{process.exit(0)}},200);';
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function setup(t, name) {
  const home = ledgerHome();
  const prior = Object.fromEntries(['KADAN_SOCKET', 'TMUX_TMPDIR', 'TMUX', 'TMUX_PANE'].map(key => [key, process.env[key]]));
  delete process.env.TMUX; delete process.env.TMUX_PANE;
  process.env.KADAN_SOCKET = `rr${process.pid}${name}`;
  const root = fs.realpathSync(fs.mkdtempSync('/tmp/krr-')); // 소켓 경로가 길면 tmux가 거절한다
  process.env.TMUX_TMPDIR = root;
  t.after(() => {
    tmux(['kill-server']); // 이 시험이 만든 격리 소켓만 끈다
    fs.rmSync(root, {recursive: true, force: true});
    for (const [key, value] of Object.entries(prior)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  });
  const work = path.join(root, 'work'), other = path.join(root, 'other'), dir = path.join(root, 'sessions/2026/10/14');
  for (const d of [work, other, dir]) fs.mkdirSync(d, {recursive: true});
  const rollout = path.join(dir, `rollout-2026-10-14T16-35-00-${ID}.jsonl`);
  fs.writeFileSync(rollout, JSON.stringify({type: 'session_meta', payload: {id: ID, cwd: work}}) + '\n');
  const launches = path.join(root, 'launches.jsonl'), fake = path.join(root, 'codex');
  const fullscreen = path.join(root, 'fullscreen'); // 이 파일이 있으면 가짜 실행기가 전체 화면으로 바꾼다
  fs.writeFileSync(fake, `#!${process.execPath}
const fs=require('fs');const fd=fs.openSync(${JSON.stringify(rollout)},'r');
fs.appendFileSync(${JSON.stringify(launches)},JSON.stringify({args:process.argv.slice(2),cwd:process.cwd()})+'\\n');
if(fs.existsSync(${JSON.stringify(fullscreen)}))process.stdout.write('\\x1b[?1049h');
console.log('›');${WATCH_PARENT}`, {mode: 0o700});
  fs.writeFileSync(path.join(home, 'runner-settings.json'), JSON.stringify(settingsWith({codex: {
    spawn: `${fake} --model {model} -c model_reasoning_effort="{effort}"`,
    resume: `${fake} --model {model} -c model_reasoning_effort="{effort}" resume {conversation}`,
    models: [{model: 'test-model', efforts: ['low']}],
    conversation: {kind: 'open-file', pattern: '/sessions/.+/rollout-[0-9T-]+-([0-9a-f-]{36})\\.jsonl$'}}})));
  const lines = () => (fs.existsSync(launches) ? fs.readFileSync(launches, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []);
  const waitLaunch = count => { for (let i = 0; i < 200 && lines().length < count; i++) pause(50);
    assert.equal(lines().length, count, `가짜 실행기가 ${count}번 떴다`); return lines().at(-1); };
  // 전체 화면 값 0은 마지막 조회(0.5초 제한)에 실제 tmux가 답해야 남는다. 느린 컴퓨터에서도 답을 끝까지 받게 그 조회의
  // 제한 시간만 뺀다. 제한 시간 자체는 alternate-screen.test.mjs가 본다.
  const patient = path.join(root, 'patient.mjs');
  fs.writeFileSync(patient, `import cp from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
const real = cp.spawnSync;
cp.spawnSync = (command, args, options) => (command === 'tmux' && Array.isArray(args) && args.includes('#{alternate_on}')
  ? real(command, args, {...options, timeout: undefined}) : real(command, args, options));
syncBuiltinESMExports();
`);
  const kadan = (args, cwd, env = {}) => spawnSync(process.execPath, ['--import', patient, cli, ...args], {
    cwd, encoding: 'utf8', timeout: 60000,
    env: {...process.env, KADAN_WINDOW: 'none', KADAN_FLOOR: 'tmux', KADAN_ROLE: '', ...env}});
  const of = session => readLedger(home).filter(e => e.session === session);
  const setFullscreen = on => (on ? fs.writeFileSync(fullscreen, '') : fs.rmSync(fullscreen, {force: true}));
  return {home, work, other, fake, kadan, waitLaunch, of, setFullscreen};
}

for (const profile of ['worker', 'solo']) {
  test(`실제 CLI: 다른 폴더에서 kadan start를 다시 친 ${profile} 역할이 원래 명령·폴더로 재시작된다`, {skip}, t => {
    const f = setup(t, profile[0]), role = `again-${profile}`, session = `kadan-${role}`;
    const cmd = `${f.fake} --model test-model -c model_reasoning_effort="low"`;
    const first = f.kadan(['start', role, '--cmd', cmd, '--profile', profile, '--no-prompt', '--hidden'], f.work);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    f.waitLaunch(1);
    const again = f.kadan(['start', role, '--no-prompt'], f.other);
    assert.equal(again.status, 0, again.stdout + again.stderr);
    const [launched, last] = f.of(session).filter(e => e.kind === 'start');
    // 시험 도구가 만드는 기록이 실제 CLI가 남기는 것과 같은 모양이다(칸 이름과 세대 값).
    assert.equal('cmd' in last, false);
    assert.deepEqual([last.cwd, String(last.panePid), last.roleProfile], [f.other, String(launched.panePid), profile]);
    const made = relaunchRecord([launched], session, {cwd: f.other});
    assert.deepEqual(Object.keys(last).filter(key => !['alternateOn'].includes(key)).sort(), Object.keys(made).sort());

    const result = f.kadan(['restart', role, '--force'], f.other);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const relaunched = f.waitLaunch(2);
    assert.deepEqual([relaunched.cwd, relaunched.args.filter(word => word !== '--no-alt-screen').slice(-2)], [f.work, ['resume', ID]]);
    const start = f.of(session).at(-1), stop = f.of(session).findLast(e => e.kind === 'stop');
    assert.deepEqual([start.cwd, start.roleProfile, start.restartOf, stop.conversationStart],
      [f.work, profile, startDigest(last), startDigest(launched)]);
    assert.equal(tmuxFloor.alive(session), true);
  });
}

test('실제 CLI: 다시 친 비서도 kadan restart 비서로 같은 대화·폴더에서 다시 뜬다', {skip}, t => {
  const f = setup(t, 'b'), session = 'kadan-비서';
  const cmd = `${f.fake} --model test-model -c model_reasoning_effort="low"`;
  const first = f.kadan(['start', '비서', '--cmd', cmd, '--profile', 'secretary', '--no-prompt', '--hidden'], f.work);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  f.waitLaunch(1);
  const again = f.kadan(['start', '비서', '--no-prompt'], f.other);
  assert.equal(again.status, 0, again.stdout + again.stderr);
  const last = f.of(session).findLast(e => e.kind === 'start');
  assert.equal(last.cwd, f.other);
  const result = f.kadan(['restart', '비서', '--force'], f.other);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const relaunched = f.waitLaunch(2);
  assert.deepEqual([relaunched.cwd, relaunched.args.slice(0, 2)], [f.work, ['resume', ID]]);
  assert.equal(f.of(session).at(-1).restartOf, startDigest(last));
  const saved = JSON.parse(fs.readFileSync(path.join(f.home, 'secretary-resume.json'), 'utf8'));
  assert.deepEqual([saved.conversation, saved.cwd, saved.startDigest], [ID, f.work, startDigest(f.of(session).at(-1))]);
});

// 다시 띄우기·다시 열기·비서 복원의 start 기록에도 kadan start와 같은 전체 화면 값이 남는다(KDN-TODO-246).
// 1은 보이는 즉시 끝나므로 가짜 실행기가 늦게 떠도 되게 넉넉히 기다린다. 0은 끝까지 기다리므로 짧게 둔다.
const ALT_ON = {KADAN_ALT_CHECK_MS: '30000'}, ALT_OFF = {KADAN_ALT_CHECK_MS: '3000'};
test('실제 CLI: restart와 wake의 start 기록에도 alternateOn(0/1)이 남고, 1이면 경고한다', {skip}, t => {
  const f = setup(t, 'alt'), role = 'alt-worker', session = `kadan-${role}`;
  const last = () => f.of(session).findLast(e => e.kind === 'start');
  const cmd = `${f.fake} --model test-model -c model_reasoning_effort="low"`;
  const first = f.kadan(['start', role, '--cmd', cmd, '--profile', 'worker', '--no-prompt', '--hidden'], f.work);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  f.waitLaunch(1);
  f.setFullscreen(true);
  const on = f.kadan(['restart', role, '--force'], f.work, ALT_ON);
  assert.equal(on.status, 0, on.stdout + on.stderr);
  assert.ok(last().restartOf);
  assert.equal(last().alternateOn, 1);
  assert.equal(on.stderr.match(/풀스크린/g)?.length, 1, on.stderr);
  f.waitLaunch(2);

  assert.equal(f.kadan(['stop', role], f.work).status, 0);
  const woke = f.kadan(['wake', role, '--hidden'], f.work, ALT_ON);
  assert.equal(woke.status, 0, woke.stdout + woke.stderr);
  assert.ok(last().reopenOf);
  assert.equal(last().alternateOn, 1);
  assert.match(woke.stderr, /풀스크린/);
  f.waitLaunch(3);

  f.setFullscreen(false);
  const off = f.kadan(['restart', role, '--force'], f.work, ALT_OFF);
  assert.equal(off.status, 0, off.stdout + off.stderr);
  assert.equal(last().alternateOn, 0);
  assert.doesNotMatch(off.stderr, /풀스크린/);
  f.waitLaunch(4);
  // 확인을 끄면(0) 기다리지 않고 칸도 남기지 않는다.
  const skipped = f.kadan(['restart', role, '--force'], f.work, {KADAN_ALT_CHECK_MS: '0'});
  assert.equal(skipped.status, 0, skipped.stdout + skipped.stderr);
  assert.equal('alternateOn' in last(), false);
});

test('실제 CLI: 비서 복원의 start 기록에도 alternateOn이 남고, 1이면 경고한다', {skip}, t => {
  const f = setup(t, 'altb'), session = 'kadan-비서';
  const cmd = `${f.fake} --model test-model -c model_reasoning_effort="low"`;
  const first = f.kadan(['start', '비서', '--cmd', cmd, '--profile', 'secretary', '--no-prompt', '--hidden'], f.work);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  f.waitLaunch(1);
  f.setFullscreen(true);
  const result = f.kadan(['restart', '비서', '--force'], f.work, ALT_ON);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const last = f.of(session).findLast(e => e.kind === 'start');
  assert.ok(last.secretaryResumeSource);
  assert.equal(last.alternateOn, 1);
  assert.match(result.stderr, /풀스크린/);
});
