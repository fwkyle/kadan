// kadan start가 로티 탭을 연 직후 2초 풀스크린 확인을 기다리지 않고 원장 start와 관계표 등록을 남기는지(2026-12-11 세션바 지연).
// 실제 tmux(격리 소켓)·가짜 로티 실행 파일·격리 홈만 쓴다. 가짜 로티는 진짜 로티처럼 그 소켓에 tmux 클라이언트를 붙인다.
// 운영 바닥 거절(live-floor-guard)은 KADAN_WINDOW=rottie를 막으므로 이 자식 실행에만 KADAN_ALLOW_LIVE_FLOOR=1을 준다
// (KADAN_ROTTIE_BIN은 가짜, KADAN_ROTTIE_AUTO_ATTACH=off라 켜진 진짜 로티로 갈아타지 않는다).
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {readLedger, appendLedger} from '../src/ledger.mjs';

delete process.env.TMUX;
delete process.env.TMUX_PANE;
const cli = new URL('../src/cli.mjs', import.meta.url).pathname;
// 옛 순서는 탭 뒤 기록이 늘 이 값 이상이다. 새 순서는 클라이언트 접속 확인(0.5초 간격)만 남아 부하가 있어도 넉넉히 아래다.
const ALT_MS = 3000;
const skip = process.platform !== 'darwin' || spawnSync('tmux', ['-V']).status !== 0
  || !fs.existsSync('/usr/bin/script');

function setup(t, name) {
  const base = fs.mkdtempSync(path.join(process.env.KADAN_HOME, `${name}-`));
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const sockDir = fs.mkdtempSync('/tmp/ks-'); // 소켓 경로가 길면 tmux가 거절한다
  const socket = `ord${process.pid}${name}`;
  t.after(() => {
    console.error(`격리 소켓 kill-server: -L ${socket} (TMUX_TMPDIR=${sockDir})`);
    spawnSync('tmux', ['-L', socket, 'kill-server'], {env: {...process.env, TMUX_TMPDIR: sockDir}, stdio: 'ignore'});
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
  spawn('/usr/bin/script',['-q','/dev/null','/bin/sh','-c',command],{detached:true,stdio:'ignore',env:process.env}).unref();
  fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify({args,at:Date.now()})+'\\n');
  console.log(JSON.stringify({ok:true,runtime:{bundleId:'example.rottie'},result:{terminal:{id:'tab-1',state:'running'}}}));
} else console.log(JSON.stringify({ok:true,runtime:{bundleId:'example.rottie'},result:{}}));
`, {mode: 0o700});
  const env = {...process.env, KADAN_HOME: home, KADAN_SOCKET: socket, TMUX_TMPDIR: sockDir, KADAN_FLOOR: 'tmux',
    KADAN_WINDOW: 'rottie', KADAN_ROTTIE_BIN: rottie, KADAN_ALLOW_FAKE_ROTTIE: '1', KADAN_ALLOW_LIVE_FLOOR: '1',
    KADAN_ROTTIE_AUTO_ATTACH: 'off', KADAN_NOTIFY: 'off', KADAN_ROLE: 'boss', KADAN_ALT_CHECK_MS: String(ALT_MS)};
  delete env.KADAN_LITE_HOME;
  delete env.KADAN_LITE_SOCKET;
  const start = (role, extra = []) => spawnSync(process.execPath, [cli, 'start', role, '--cmd', 'sleep 30', ...extra],
    {env, cwd: base, encoding: 'utf8', timeout: 30_000});
  const tabs = () => fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse) : [];
  const table = () => JSON.parse(fs.readFileSync(hierarchy, 'utf8'));
  return {home, hierarchy, start, tabs, table};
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
