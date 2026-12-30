import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {ledgerHome, appendLedger, readLedger} from '../src/ledger.mjs';
import {tmuxFloor, tmux} from '../src/floor-tmux.mjs';
import {settingsWith} from './helpers/runner-table.mjs';

// 실제 tmux·CLI로 "일하는 agy는 --force 없이 재우거나 다시 띄우지 않는다"를 확인한다. agy는 가짜 화면(tests/helpers/fake-agy-tui.mjs,
// agy 1.5.10 화면 모양)이고 격리 홈·격리 tmux 서버만 쓴다(restart-tmux.test.mjs와 같은 틀). 쉬는 agy 대조군은 같은 명령이 통과한다.
delete process.env.TMUX; delete process.env.TMUX_PANE;
const ID = '0197aaaa-1111-4222-8333-444455556666';
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const tui = new URL('./helpers/fake-agy-tui.mjs', import.meta.url).href;
const skip = spawnSync('tmux', ['-V']).status !== 0;
const wait = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function until(check, what) {
  for (let i = 0; i < 400 && !check(); i++) wait(50);
  assert.ok(check(), `기다렸지만 되지 않음: ${what}`);
}

function setup(t, name) {
  const home = ledgerHome(), role = `${name}case`, session = `kadan-${role}`;
  const prior = {socket: process.env.KADAN_SOCKET, tmpdir: process.env.TMUX_TMPDIR};
  process.env.KADAN_SOCKET = `a${process.pid}${name}`;
  const sockDir = fs.mkdtempSync('/tmp/ka-'); // 소켓 경로가 길면 tmux가 거절한다. 역할의 작업 폴더로도 쓴다(홈 밖이어야 한다).
  process.env.TMUX_TMPDIR = sockDir;
  t.after(() => {
    tmux(['kill-server']);
    fs.rmSync(sockDir, {recursive: true, force: true});
    for (const [key, value] of [['KADAN_SOCKET', prior.socket], ['TMUX_TMPDIR', prior.tmpdir]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const dir = path.join(home, name), plan = path.join(dir, 'plan.json'), fake = path.join(dir, 'agy');
  fs.mkdirSync(path.join(dir, 'conversations'), {recursive: true});
  const conversation = path.join(dir, 'conversations', `${ID}.db`);
  fs.writeFileSync(conversation, '');
  fs.writeFileSync(plan, JSON.stringify({log: dir, default: {startup: 'composer', answer: 'working-forever'}}));
  // 대화 파일을 열어 둔 채 가짜 agy 화면을 그린다(다시 띄운 세대도 같은 명령이라 계획 파일 경로를 스스로 넣는다).
  fs.writeFileSync(fake, `#!${process.execPath}
process.env.FAKE_AGY_PLAN=${JSON.stringify(plan)};
require('fs').openSync(${JSON.stringify(conversation)},'r');
import(${JSON.stringify(tui)});`, {mode: 0o700});
  fs.writeFileSync(path.join(home, 'runner-settings.json'), JSON.stringify(settingsWith({agy: {
    spawn: `${fake} --model {model}`, resume: `${fake} --model {model} --conversation {conversation}`,
    models: [{model: 'test-model'}],
    conversation: {kind: 'open-file', pattern: '/conversations/([0-9a-f-]{36})\\.db$'}}})));
  const cmd = `${fake} --model test-model`;
  const created = tmuxFloor.create({session, role, cwd: sockDir, cmd});
  appendLedger({kind: 'start', floor: 'tmux', role, session, cwd: sockDir, cmd, roleProfile: 'worker', by: 'test', ...created});
  until(() => tmuxFloor.read(session).includes('? for shortcuts'), '가짜 agy의 쉬는 입력칸');
  return {role, session, pid: String(created.panePid)};
}
const kadan = (...args) => spawnSync(process.execPath, [cli, ...args], {encoding: 'utf8',
  env: {...process.env, KADAN_WINDOW: 'none', KADAN_FLOOR: 'tmux', KADAN_ROLE: ''}});
const stops = session => readLedger().filter(e => e.session === session && e.kind === 'stop');

for (const command of ['sleep', 'restart']) {
  test(`실제 CLI: 일하는 agy에 kadan ${command}는 --force 없이 거절하고 창을 끄지 않는다`, {skip}, t => {
    const {role, session, pid} = setup(t, `w${command}`);
    tmux(['send-keys', '-t', `=${session}:`, '-l', '일해 줘']);
    tmux(['send-keys', '-t', `=${session}:`, 'Enter']);
    until(() => tmuxFloor.read(session).includes('esc to cancel'), '일하는 agy 화면');
    const screen = tmuxFloor.read(session);
    assert.match(screen, /\n>\s*\n─+\s*\nesc to cancel /u, '일하는 동안에도 빈 입력칸이 보인다');
    const result = kadan(command, role, ...(command === 'sleep' ? ['--json'] : []));
    console.log(`[일하는 agy] kadan ${command} ${role} → 종료 ${result.status}\n${result.stdout}${result.stderr}`);
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    if (command === 'sleep') {
      const [first] = JSON.parse(result.stdout).results;
      assert.deepEqual([first.ok, first.result, first.code, first.forceable, first.also], [false, 'refused', 'busy', true, []]);
    } else assert.match(result.stderr, /working: 응답 생성 중/);
    assert.deepEqual([tmuxFloor.alive(session), String(tmuxFloor.pid(session)), stops(session).length], [true, pid, 0]);
  });

  test(`실제 CLI 대조군: 쉬는 agy에 kadan ${command}는 예전처럼 통과한다`, {skip}, t => {
    const {role, session, pid} = setup(t, `i${command}`);
    const result = kadan(command, role);
    console.log(`[쉬는 agy] kadan ${command} ${role} → 종료 ${result.status}\n${result.stdout}${result.stderr}`);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(stops(session).length, 1);
    if (command === 'sleep') assert.equal(tmuxFloor.alive(session), false);
    else assert.notEqual(String(tmuxFloor.pid(session)), pid, '새 프로세스다');
  });
}
