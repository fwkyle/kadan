// 실행 모델 설정 겸용 읽기(PR 1)의 시작 명령 쪽: 슈퍼감독을 --preset·--work·--fallback과 함께 띄울 때(E6·E7).
// 실물 CLI + 격리 tmux 소켓(-L)만 쓴다. 실제 agy/claude/codex는 실행하지 않고 격리 홈 안의 잠자는 가짜 스크립트만 쓴다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readLedger} from '../src/ledger.mjs';
import {c, homeWith, machineShaped, opsShaped} from './helpers/runner-slots-fixture.mjs';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const hasTmux = spawnSync('tmux', ['-V']).status === 0;

// 프리셋 X: 슈퍼감독 값이 없는 프리셋(감독·작업자·검수자만).
function withX(settings) {
  settings.presets.X = {label: '슈퍼감독 없는 프리셋', roles: {
    conductor: c('claude', 'claude-t-opus', 'high'), worker: c('claude', 'claude-t-sonnet', 'high'), reviewer: c('codex', 'gpt-t-sol', 'high')}};
  return settings;
}

function rig(name, settings) {
  const home = homeWith(settings, 'kadan-slots-start-');
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-slots-start-repo-'));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  for (const runner of ['agy', 'claude', 'codex']) fs.writeFileSync(path.join(bin, runner), '#!/bin/sh\nexec sleep 60\n', {mode: 0o755});
  const socket = `kadan-slots-${name}-${process.pid}-${Date.now()}`;
  const env = {...process.env, PATH: `${bin}:${process.env.PATH}`, KADAN_HOME: home, KADAN_SOCKET: socket, KADAN_FLOOR: 'tmux',
    KADAN_WINDOW: 'none', KADAN_NOTIFY: 'off', KADAN_ALT_CHECK_MS: '0', KADAN_TRUST_TRIES: '1', KADAN_TRUST_INTERVAL_MS: '1'};
  delete env.TMUX;
  delete env.TMUX_PANE;
  // start는 창을 열지 않고(--hidden) 첫 안내도 보내지 않는다(--no-prompt): 가짜 실행기 화면이 준비되기를 기다리지 않는다.
  const run = (...args) => spawnSync(process.execPath,
    [CLI, ...(args[0] === 'start' ? [args[0], args[1], '--hidden', '--no-prompt', ...args.slice(2)] : args)],
    {env, cwd: repo, encoding: 'utf8', timeout: 20000});
  const ok = (...args) => { const r = run(...args); assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`); return r; };
  const cleanup = () => {
    console.log(`격리 소켓 kill-server: ${socket}`);
    spawnSync('tmux', ['-L', socket, 'kill-server'], {env});
  };
  const start = role => readLedger(home).findLast(entry => entry.kind === 'start' && entry.role === role && entry.cmd);
  return {home, repo, run, ok, cleanup, start};
}

const MACHINE_SUPER = 'claude --model claude-t-fable --effort low --dangerously-skip-permissions';
const NOTICE = /슈퍼감독 자리는 기계 공통이라 프리셋을 보지 않는다/;

test('E7 machine 있는 파일: 슈퍼감독을 --preset X·--work(X 고정 업무)로 띄워도 거절하지 않고 machine 값으로 뜬다', {skip: !hasTmux}, () => {
  const r = rig('e7', withX(machineShaped('B')));
  try {
    // (1) --preset X — X에는 super 값이 없다.
    const byPreset = r.ok('start', 'sl-슈퍼감독', '--profile', 'super', '--preset', 'X');
    assert.match(byPreset.stderr, NOTICE);
    const first = r.start('sl-슈퍼감독');
    assert.equal(first.cmd, MACHINE_SUPER);
    assert.deepEqual([first.launchSource, first.settingsScope, first.settingsPreset, first.settingsRevision], ['settings', 'machine', null, 121]);
    assert.equal('settingsPreset' in first, true, 'settingsPreset 칸은 null로 적힌다');
    assert.equal('presetSource' in first, false);
    assert.equal('presetWorkKey' in first, false);
    assert.deepEqual(first.runnerChoice, {runner: 'claude', model: 'claude-t-fable', effort: 'low'});
    // (2) --work <X 고정 업무>
    const work = JSON.parse(r.ok('work', 'create', 'repo-s/w-x', '--title', '업무', '--goal', '목표', '--scope', '범위',
      '--acceptance', '조건', '--owner', 'sl-감독', '--board', 'sl', '--repo-path', r.repo, '--preset', 'X').stdout);
    assert.equal(work.preset, 'X');
    const byWork = r.ok('start', 'sl2-슈퍼감독', '--profile', 'super', '--work', 'repo-s/w-x');
    assert.match(byWork.stderr, NOTICE);
    const second = r.start('sl2-슈퍼감독');
    assert.equal(second.cmd, MACHINE_SUPER);
    assert.deepEqual([second.launchSource, second.settingsScope, second.settingsPreset], ['settings', 'machine', null]);
    assert.equal('presetSource' in second, false);
    assert.equal('presetWorkKey' in second, false);
    // (3) 옵션 없이 띄워도 같은 값·같은 기록이고 안내는 없다.
    const plain = r.ok('start', 'sl3-슈퍼감독', '--profile', 'super');
    assert.doesNotMatch(plain.stderr, NOTICE);
    const third = r.start('sl3-슈퍼감독');
    assert.equal(third.cmd, MACHINE_SUPER);
    assert.deepEqual([third.launchSource, third.settingsScope, third.settingsPreset], ['settings', 'machine', null]);
    // (4) 프리셋 네 자리는 그대로 프리셋을 본다: 감독을 --preset X로 띄우면 X 값·프리셋 출처 칸.
    r.ok('start', 'sl-감독', '--profile', 'conductor', '--preset', 'X');
    const conductor = r.start('sl-감독');
    assert.deepEqual([conductor.launchSource, conductor.settingsPreset, conductor.presetSource], ['settings', 'X', 'preset']);
    assert.equal('settingsScope' in conductor, false);
  } finally { r.cleanup(); }
});

test('E6·E7 machine 있는 파일: 슈퍼감독 --fallback N은 machine 목록에서 읽고 3번은 "번호 없음"으로 거절한다', {skip: !hasTmux}, () => {
  const r = rig('e6', withX(machineShaped('B')));
  try {
    r.ok('start', 'fb-슈퍼감독', '--profile', 'super', '--fallback', '1', '--reason', '시험');
    const first = r.start('fb-슈퍼감독');
    assert.match(first.cmd, /^codex -p lite --model gpt-t-sol /);
    assert.deepEqual([first.launchSource, first.fallbackIndex, first.settingsScope, first.settingsPreset], ['fallback', 1, 'machine', null]);
    // --preset X와 함께여도 같은 machine 목록의 2번이다. 프리셋 출처 칸은 적지 않는다.
    const withPreset = r.ok('start', 'fb2-슈퍼감독', '--profile', 'super', '--preset', 'X', '--fallback', '2', '--reason', '시험');
    assert.match(withPreset.stderr, NOTICE);
    const second = r.start('fb2-슈퍼감독');
    assert.equal(second.cmd, 'claude --model claude-t-sonnet --effort medium --dangerously-skip-permissions');
    assert.deepEqual([second.launchSource, second.fallbackIndex, second.settingsScope, second.settingsPreset], ['fallback', 2, 'machine', null]);
    assert.equal('presetSource' in second, false);
    const third = r.run('start', 'fb3-슈퍼감독', '--profile', 'super', '--fallback', '3', '--reason', '시험');
    assert.equal(third.status, 2);
    assert.match(third.stderr, /없는 폴백 번호: 3 — 가능: 1\.\.2/);
    assert.equal(r.start('fb3-슈퍼감독'), undefined);
  } finally { r.cleanup(); }
});

test('E7 machine 없는 파일: 슈퍼감독 + --preset은 지금 동작 그대로다(값 없는 프리셋은 거절, 있는 프리셋은 그 값과 프리셋 출처 칸)', {skip: !hasTmux}, () => {
  const r = rig('e7old', withX(opsShaped('B')));
  try {
    const rejected = r.run('start', 'ol-슈퍼감독', '--profile', 'super', '--preset', 'X');
    assert.equal(rejected.status, 2);
    assert.match(rejected.stderr, /프리셋 X에 super 역할 값이 없다/);
    assert.equal(r.start('ol-슈퍼감독'), undefined);
    const accepted = r.ok('start', 'ol2-슈퍼감독', '--profile', 'super', '--preset', 'B-x');
    assert.doesNotMatch(accepted.stderr, NOTICE);
    const start = r.start('ol2-슈퍼감독');
    assert.match(start.cmd, /^codex -p lite --model gpt-t-sol /);
    assert.deepEqual([start.launchSource, start.settingsPreset, start.presetSource, start.settingsRevision], ['settings', 'B-x', 'preset', 121]);
    assert.equal('settingsScope' in start, false);
    // 옵션 없는 슈퍼감독도 지금처럼 활성 프리셋 값·칸이다.
    r.ok('start', 'ol3-슈퍼감독', '--profile', 'super');
    const plain = r.start('ol3-슈퍼감독');
    assert.equal(plain.cmd, 'claude --model claude-t-opus --effort medium --dangerously-skip-permissions');
    assert.deepEqual([plain.launchSource, plain.settingsPreset], ['settings', 'B']);
    assert.equal('settingsScope' in plain, false);
    assert.equal('presetSource' in plain, false);
  } finally { r.cleanup(); }
});
