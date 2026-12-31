// kadan start가 로티 탭을 연 직후 2초 풀스크린 확인을 기다리지 않고 원장 start와 관계표 등록을 남기는지(2026-12-11 세션바 지연).
// 실제 tmux(격리 소켓)·가짜 로티 실행 파일·격리 홈만 쓴다. 가짜 로티는 진짜 로티처럼 그 소켓에 tmux 클라이언트를 붙인다.
// 운영 바닥 거절(live-floor-guard)은 KADAN_WINDOW=rottie를 막으므로 이 자식 실행에만 KADAN_ALLOW_FAKE_ROTTIE=1로 그 창 검사만 푼다
// (KADAN_ROTTIE_BIN은 가짜, KADAN_ROTTIE_AUTO_ATTACH=off라 켜진 진짜 로티로 갈아타지 않는다).
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readLedger, appendLedger} from '../src/ledger.mjs';

delete process.env.TMUX;
delete process.env.TMUX_PANE;
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
// 옛 순서는 탭 뒤 기록이 늘 이 값 이상이다. 새 순서는 클라이언트 접속 확인(0.5초 간격)만 남아 부하가 있어도 넉넉히 아래다.
const ALT_MS = 3000;
const skip = process.platform !== 'darwin' || spawnSync('tmux', ['-V']).status !== 0
  || !fs.existsSync('/usr/bin/script');

function setup(t, name, {altMs = ALT_MS} = {}) {
  const base = fs.mkdtempSync(path.join(process.env.KADAN_HOME, `${name}-`));
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  // tests/run.mjs의 실행별 TMUX_TMPDIR 아래에 둬서 강제 중단 때도 실행기가 함께 치운다.
  // 소켓 경로(…/kadan-run-XXXXXX/tmux/ks-XXXXXX/tmux-501/<이름>)는 macOS 한도 104바이트보다 짧다.
  const sockDir = fs.mkdtempSync(path.join(process.env.TMUX_TMPDIR || '/tmp', 'ks-'));
  const socket = `ord${process.pid}${name}`;
  t.after(() => {
    console.error(`격리 소켓 kill-server: -L ${socket} (TMUX_TMPDIR=${sockDir})`);
    spawnSync('tmux', ['-L', socket, 'kill-server'],
      {env: {...process.env, TMUX_TMPDIR: sockDir}, stdio: 'ignore'});
    fs.rmSync(sockDir, {recursive: true, force: true});
  });
  const hierarchy = path.join(home, 'hierarchy.json');
  fs.writeFileSync(hierarchy, `${JSON.stringify({boss: '@user'}, null, 2)}\n`);
  appendLedger({kind: 'hierarchy-loaded', path: hierarchy, hash: 'seed', pid: 1, by: 'watch'}, home);
  const calls = path.join(base, 'rottie-calls.jsonl');
  const rottie = path.join(base, 'rottie');
  fs.writeFileSync(rottie, `#!${process.execPath}
const fs=require('fs'),{spawn}=require('child_process'),args=process.argv.slice(2);
if(args[0]==='terminal'&&args[1]==='create'){
  const command=args[args.indexOf('--command')+1];
  // 진짜 로티 탭처럼 터미널 종류를 정해 붙인다. TERM이 없거나 dumb이면 tmux attach가 곧바로 끝난다(CI 비대화형 셸).
  const env={...process.env,TERM:'xterm-256color'};
  const shell=spawn('/usr/bin/script',['-q','/dev/null','/bin/sh','-c',command],{detached:true,stdio:'ignore',env});
  shell.unref();
  // 풀스크린 전환 시험: 탭을 만든 뒤에야 pane에 신호(표시 파일)를 주고, 실제로 풀스크린이 될 때까지(최대 3초) 기다린 뒤 답한다.
  // 그래서 창 열기 전 확인은 늘 0을 보고, 창을 연 직후 다시 읽으면 늘 1을 본다(시간 경쟁 없음).
  const marker=process.env.KADAN_TEST_ALT_MARKER;
  if(marker){
    fs.writeFileSync(marker,'go');
    const {spawnSync}=require('child_process'),target='='+process.env.KADAN_TEST_ALT_SESSION+':';
    const read=()=>spawnSync('tmux',['-S',process.env.KADAN_TEST_ALT_SOCK,'display-message','-p','-t',target,
      '#{alternate_on}'],{encoding:'utf8'}).stdout.trim();
    for(let i=0;i<150&&read()!=='1';i++)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);
  }
  fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify({args,at:Date.now()})+'\\n');
  // 이 가짜는 중계(제어 모드) 없이 일반 화면을 붙인다. 카단은 그런 화면을 탭 셸의 자손일 때만 이 탭의 것으로 세므로
  // (floor-tmux.mjs rottieTabClient) 탭 셸 PID를 함께 준다.
  const terminal={id:'tab-1',state:'running',pid:shell.pid};
  console.log(JSON.stringify({ok:true,runtime:{bundleId:'example.rottie'},result:{terminal}}));
} else console.log(JSON.stringify({ok:true,runtime:{bundleId:'example.rottie'},result:{}}));
`, {mode: 0o700});
  const env = {...process.env, KADAN_HOME: home, KADAN_SOCKET: socket, TMUX_TMPDIR: sockDir, KADAN_FLOOR: 'tmux',
    KADAN_WINDOW: 'rottie', KADAN_ROTTIE_BIN: rottie, KADAN_ALLOW_FAKE_ROTTIE: '1',
    KADAN_ROTTIE_AUTO_ATTACH: 'off', KADAN_NOTIFY: 'off', KADAN_ROLE: 'boss', KADAN_ALT_CHECK_MS: String(altMs)};
  delete env.KADAN_LITE_HOME;
  delete env.KADAN_LITE_SOCKET;
  // 전체 화면 값 0은 마지막 조회(0.5초 제한)에 실제 tmux가 답해야 남는다. 느린 컴퓨터에서도 답을 끝까지 받게 그 조회의
  // 제한 시간만 뺀다(relaunch-records-tmux.test.mjs와 같은 방식). 제한 시간 자체는 alternate-screen.test.mjs가 본다.
  const patient = path.join(base, 'patient.mjs');
  fs.writeFileSync(patient, `import cp from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
const real = cp.spawnSync;
cp.spawnSync = (command, args, options) => (command === 'tmux' && Array.isArray(args) && args.includes('#{alternate_on}')
  ? real(command, args, {...options, timeout: undefined}) : real(command, args, options));
syncBuiltinESMExports();
`);
  const start = (role, extra = [], cmd = 'sleep 30', extraEnv = {}) =>
    spawnSync(process.execPath, ['--import', patient, cli, 'start', role, '--cmd', cmd, ...extra],
      {env: {...env, ...extraEnv}, cwd: base, encoding: 'utf8', timeout: 30_000});
  const tabs = () => fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse) : [];
  const table = () => JSON.parse(fs.readFileSync(hierarchy, 'utf8'));
  return {base, home, hierarchy, start, tabs, table, sockDir, socket};
}

test('로티 탭을 연 뒤 2초 기다림 없이 원장 start·관계표 등록이 남고, start 필드는 그대로다', {skip}, t => {
  const s = setup(t, 'tab');
  const run = s.start('worker1');
  assert.equal(run.status, 0, run.stderr);
  const tab = s.tabs().at(-1);
  assert.ok(tab, '가짜 로티 탭이 열렸다');
  const start = readLedger(s.home).findLast(e => e.kind === 'start' && e.role === 'worker1');
  assert.ok(start, run.stderr);
  // 풀스크린 확인(KADAN_ALT_CHECK_MS, sleep은 풀스크린이 아니라 끝까지 기다림)이 탭 뒤에 끼면 ALT_MS를 넘는다.
  // 남는 것은 floor-tmux.mjs의 클라이언트 접속 확인(0.5초 간격)뿐이다.
  const ledgerDelay = Date.parse(start.t) - tab.at;
  const hierarchyDelay = fs.statSync(s.hierarchy).mtimeMs - tab.at;
  t.diagnostic(`탭 뒤 원장 start ${ledgerDelay}ms, 관계표 등록 ${Math.round(hierarchyDelay)}ms`);
  assert.ok(ledgerDelay < ALT_MS, `탭 뒤 원장 start ${ledgerDelay}ms`);
  assert.ok(hierarchyDelay < ALT_MS, `탭 뒤 관계표 등록 ${hierarchyDelay}ms`);
  assert.equal(s.table().worker1, 'boss');
  assert.match(run.stdout, /감시 등록: worker1 → boss/);
  assert.equal(start.window, 'rottie');
  assert.equal(start.rottieTerminalId, 'tab-1');
  assert.equal(start.rottieConnect, 'ok');
  assert.equal(start.rottieBundleId, 'example.rottie');
  assert.equal(start.alternateOn, 0, '풀스크린 확인 값은 여전히 start 기록에 남는다');
  assert.equal(start.cmd, 'sleep 30');
  // 살아 있는 세션을 다시 start하면 재사용이다: 새 탭·풀스크린 확인 없이 기록된다.
  const again = s.start('worker1');
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /이미 살아 있음: kadan-worker1/);
  const reused = readLedger(s.home).filter(e => e.kind === 'start' && e.role === 'worker1').at(-1);
  assert.equal(reused.alternateOn, undefined);
});

test('--parent는 탭 뒤 바로 지정한 상위로 등록된다', {skip}, t => {
  const s = setup(t, 'parent');
  fs.writeFileSync(s.hierarchy, `${JSON.stringify({boss: '@user', lead: 'boss'}, null, 2)}\n`);
  const run = s.start('worker2', ['--parent', 'lead']);
  assert.equal(run.status, 0, run.stderr);
  const tab = s.tabs().at(-1);
  const start = readLedger(s.home).findLast(e => e.kind === 'start' && e.role === 'worker2');
  assert.ok(Date.parse(start.t) - tab.at < ALT_MS);
  assert.equal(s.table().worker2, 'lead');
});

// 탭(클라이언트)이 붙은 뒤에야 풀스크린으로 바꾸는 실행기: 창을 연 직후 한 번 더 읽어 1로 적고 경고한다(검수 d2789567-1).
// pane은 가짜 로티가 탭을 만들며 쓰는 표시 파일을 기다렸다가 풀스크린으로 바꾼다. 가짜 로티는 그것을 확인한 뒤 답한다.
function altAfterAttach(s, role) {
  const script = path.join(s.base, `alt-after-attach-${role}.sh`);
  const marker = path.join(s.base, `alt-go-${role}`);
  fs.writeFileSync(script, [
    `until [ -e '${marker}' ]; do sleep 0.02; done`,
    "printf '\\033[?1049h'",
    'sleep 30', ''].join('\n'));
  const env = {KADAN_TEST_ALT_MARKER: marker, KADAN_TEST_ALT_SESSION: `kadan-${role}`,
    KADAN_TEST_ALT_SOCK: path.join(s.sockDir, `tmux-${process.getuid()}`, s.socket)};
  return [`/bin/sh ${script}`, env];
}
const startOf = (s, role) => readLedger(s.home).findLast(e => e.kind === 'start' && e.role === role);

test('탭이 붙은 뒤 풀스크린으로 바꾸면 alternateOn 1·경고 1번, 탭 뒤 기록은 1초 안', {skip}, t => {
  const s = setup(t, 'alt', {altMs: 1000});
  const run = s.start('worker3', [], ...altAfterAttach(s, 'worker3'));
  assert.equal(run.status, 0, run.stderr);
  const start = startOf(s, 'worker3');
  assert.equal(start.alternateOn, 1, run.stderr);
  assert.equal(run.stderr.match(/풀스크린\(alternate screen\)으로 떴다/g)?.length, 1);
  const delay = Date.parse(start.t) - s.tabs().at(-1).at;
  t.diagnostic(`탭 뒤 원장 start ${delay}ms`);
  assert.ok(delay < 1000, `탭 뒤 원장 start ${delay}ms`);
});

test('KADAN_ALT_CHECK_MS=0이면 창을 연 뒤에도 다시 읽지 않는다(alternateOn 없음·경고 없음)', {skip}, t => {
  const s = setup(t, 'noalt', {altMs: 0});
  const run = s.start('worker4', [], ...altAfterAttach(s, 'worker4'));
  assert.equal(run.status, 0, run.stderr);
  assert.equal(startOf(s, 'worker4').alternateOn, undefined);
  assert.doesNotMatch(run.stderr, /풀스크린/);
});
