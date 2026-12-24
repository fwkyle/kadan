// 틀린 입력을 받고도 종료 코드 0으로 "된 것처럼" 끝나던 start·stop을 실물 CLI로 고정한다(2026-12-24 발견 목록 묶음 E: F13·F14·F28).
// 실제 AI 실행기는 부르지 않는다: 격리 홈의 잠자는 가짜 스크립트와 격리 tmux 소켓(-L)만 쓴다. 모델 이름은 모두 가짜다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {readLedger} from '../src/ledger.mjs';
import {asHome, asSettings, c, CMD} from './helpers/start-as-fixture.mjs';

const CLI = new URL('../src/cli.mjs', import.meta.url).pathname;
const hasTmux = spawnSync('tmux', ['-V']).status === 0;

function rig(name, settings = asSettings()) {
  const home = asHome(settings, 'kadan-silent-');
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-silent-cwd-')));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  for (const runner of ['agy', 'claude', 'codex', 'omo']) fs.writeFileSync(path.join(bin, runner), '#!/bin/sh\nexec sleep 60\n', {mode: 0o755});
  const socket = `kadan-silent-${name}-${process.pid}-${Date.now()}`;
  const env = {...process.env, PATH: `${bin}:${process.env.PATH}`, KADAN_HOME: home, KADAN_SOCKET: socket, KADAN_FLOOR: 'tmux',
    KADAN_WINDOW: 'none', KADAN_NOTIFY: 'off', KADAN_ALT_CHECK_MS: '0', KADAN_TRUST_TRIES: '1', KADAN_TRUST_INTERVAL_MS: '1',
    KADAN_START_BRIEF_TRIES: '1', KADAN_START_BRIEF_INTERVAL_MS: '1'};
  for (const key of ['TMUX', 'TMUX_PANE', 'KADAN_ROLE']) delete env[key];
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], {env, cwd, encoding: 'utf8', timeout: 20000});
  // 값 없는 --cmd가 뒤 옵션에 가려지지 않게, 공통 옵션은 역할 이름 바로 뒤에 둔다.
  const start = (role, ...args) => run('start', role, '--hidden', '--no-prompt', ...args);
  const started = role => readLedger(home).findLast(entry => entry.kind === 'start' && entry.role === role && entry.cmd);
  const alive = role => spawnSync('tmux', ['-L', socket, 'has-session', '-t', `=kadan-${role}`], {env}).status === 0;
  const ok = (result, label) => assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  // 시작 거절: 종료 2, 세션도 시작 기록도 없다.
  const refused = (result, role, pattern) => {
    assert.equal(result.status, 2, `${role}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, pattern, role);
    assert.equal(started(role), undefined, `${role}: 시작 기록 없음`);
    assert.equal(alive(role), false, `${role}: 세션 없음`);
  };
  const cleanup = () => {
    console.log(`격리 소켓 kill-server: ${socket}`);
    spawnSync('tmux', ['-L', socket, 'kill-server'], {env});
  };
  return {home, run, start, started, alive, ok, refused, cleanup};
}

const CMD_REFUSED = /--cmd에는 실행 명령 하나가 필요하다/;

test('F13: --cmd가 비었거나 값이 없거나 두 번이면 설정값으로 띄우지 않고 종료 2로 거절한다', {skip: !hasTmux}, () => {
  const r = rig('cmd');
  try {
    const P = ['--profile', 'worker', '--reason', '시험'];
    r.refused(r.start('c-empty', ...P, '--cmd', ''), 'c-empty', CMD_REFUSED);
    r.refused(r.start('c-blank', ...P, '--cmd', '   '), 'c-blank', CMD_REFUSED);
    r.refused(r.start('c-none', ...P, '--cmd'), 'c-none', CMD_REFUSED);
    r.refused(r.start('c-eaten', '--profile', 'worker', '--cmd', '--reason', '시험'), 'c-eaten', CMD_REFUSED);
    r.refused(r.start('c-twice', ...P, '--cmd', CMD.fable, '--cmd', CMD.fable), 'c-twice', CMD_REFUSED);
    r.refused(r.start('c-noprofile', '--cmd', ''), 'c-noprofile', CMD_REFUSED);
    // 두 번 적은 --cmd는 --fallback과 함께여도 조용히 버려지지 않는다.
    r.refused(r.start('c-fallback', '--profile', 'reviewer', '--reason', '시험', '--fallback', '1', '--cmd', 'a', '--cmd', 'b'), 'c-fallback', CMD_REFUSED);
  } finally { r.cleanup(); }
});

test('F13 표: 문서에 적힌 정상 start 사용법은 하나도 거절되지 않는다(--cmd 없는 창 다시 열기 포함)', {skip: !hasTmux}, () => {
  const settings = asSettings();
  settings.presets.B.roles['worker-hard'] = c('claude', 'claude-t-opus', 'high');
  settings.presets.B.fallback = {...settings.presets.B.fallback, worker: [c('claude', 'claude-t-fable', 'high')], 'worker-hard': [c('claude', 'claude-t-fable', 'high')]};
  const r = rig('ok', settings);
  try {
    const table = [
      ['설정값', 'u-set', ['--profile', 'worker'], CMD.workerB],
      ['다른 명령 + 이유', 'u-cmd', ['--profile', 'worker', '--cmd', CMD.fable, '--reason', '시험'], CMD.fable],
      ['설정값과 같은 명령(이유 없음)', 'u-same', ['--profile', 'worker', '--cmd', CMD.workerB], CMD.workerB],
      ['프로필 없는 명령', 'u-plain', ['--cmd', 'sleep 60'], 'sleep 60'],
      ['폴백', 'u-fb', ['--profile', 'worker', '--fallback', '1', '--reason', '시험'], CMD.fable],
      ['어려운 일', 'u-hard', ['--profile', 'worker', '--difficulty', 'hard'], 'claude --model claude-t-opus --effort high --dangerously-skip-permissions'],
      ['어려운 일 폴백', 'u-hardfb', ['--profile', 'worker', '--difficulty', 'hard', '--fallback', '1', '--reason', '시험'], CMD.fable],
      ['지정 프리셋', 'u-preset', ['--profile', 'worker', '--preset', 'P'], CMD.astra],
      ['직접 고르기', 'u-as', ['--profile', 'worker', '--as', 'claude:claude-t-fable:high'], CMD.fable],
      ['작업자에 맞춘 검수자', 'u-for', ['--profile', 'reviewer', '--for', 'u-set'], CMD.reviewerB],
      ['자유 세션', 'memo-free', ['--profile', 'solo', '--cmd', CMD.fable], CMD.fable],
    ];
    for (const [label, role, args, cmd] of table) {
      r.ok(r.start(role, ...args), label);
      assert.equal(r.started(role).cmd, cmd, label);
    }
    // 명령 없이 새로 만드는 일반 세션(로그인 셸)도 그대로다.
    r.ok(r.start('u-shell'), '명령 없음');
    // 살아 있는 역할에 --cmd 없이 다시 치면 창만 다시 연다.
    for (const args of [[], ['--profile', 'worker']]) {
      const again = r.start('u-set', ...args);
      r.ok(again, '창 다시 열기');
      assert.match(again.stdout, /이미 살아 있음: kadan-u-set/);
    }
  } finally { r.cleanup(); }
});

test('F14: stop에 역할이 둘 이상이면 아무도 끄지 않고 사용법과 함께 거절한다', {skip: !hasTmux}, () => {
  const r = rig('stop');
  try {
    for (const role of ['s-a', 's-b']) r.ok(r.start(role, '--cmd', 'sleep 60'), role);
    for (const args of [['s-a', 's-b'], ['s-a', 's-b', 's-c'], ['s-a', '--force', 's-b']]) {
      const result = r.run('stop', ...args);
      assert.equal(result.status, 1, `${args.join(' ')}: ${result.stdout}`);
      assert.match(result.stderr, /역할은 하나만 받는다\(받은 낱말: s-a s-b.*\)\n사용법: kadan stop <역할>/);
      assert.deepEqual([r.alive('s-a'), r.alive('s-b')], [true, true], '둘 다 살아 있다');
    }
    assert.equal(readLedger(r.home).filter(entry => entry.kind === 'stop').length, 0);
  } finally { r.cleanup(); }
});

test('F14 표: 문서에 적힌 정상 stop 사용법은 거절되지 않는다', {skip: !hasTmux}, () => {
  const r = rig('stopok');
  try {
    // 마지막 세션이 꺼지면 격리 tmux 서버도 내려가 세션 목록을 못 읽는다. 남아 있을 세션 하나를 둔다.
    r.ok(r.start('s-keep', '--cmd', 'sleep 60'), 's-keep');
    for (const role of ['s-a', '시험-작업자']) {
      r.ok(r.start(role, '--cmd', 'sleep 60'), role);
      r.ok(r.run('stop', role), role);
      assert.equal(r.alive(role), false, role);
      r.ok(r.run('stop', role), `${role}: 이미 꺼진 역할`);
    }
  } finally { r.cleanup(); }
});

// 막은 모델: worker는 역할로, conductor·super의 opus와 reviewer의 1순위·폴백은 전역·역할로 막는다.
function blockedSettings() {
  const settings = asSettings();
  settings.presets.B.roles['worker-hard'] = c('claude', 'claude-t-opus', 'high');
  settings.presets.B.fallback = {worker: [c('claude', 'claude-t-opus', 'high'), c('claude', 'claude-t-fable', 'high')],
    'worker-hard': [c('claude', 'claude-t-sonnet', 'high'), c('claude', 'claude-t-fable', 'high')], reviewer: [c('agy', 'gem-t-high')]};
  settings.blocked = [{model: 'claude-t-sonnet', roles: ['worker'], reason: '작업자 금지'}, {model: 'claude-t-opus', reason: '모두 금지'},
    {model: 'gem-t-high', roles: ['reviewer'], reason: '검수 금지'}];
  return settings;
}

test('F28: 막은 모델이면 설정값·--fallback 시작을 세션 만들기 전에 이유와 할 일 한 줄로 거절한다', {skip: !hasTmux}, () => {
  const r = rig('block', blockedSettings());
  const REASON = ['--reason', '시험'];
  try {
    const table = [
      ['b-w', ['--profile', 'worker'], 'claude-t-sonnet', 'worker', '작업자 금지'],
      ['b-c', ['--profile', 'conductor'], 'claude-t-opus', 'conductor', '모두 금지'],
      ['b-슈퍼감독', ['--profile', 'super'], 'claude-t-opus', 'super', '모두 금지'],
      ['b-h', ['--profile', 'worker', '--difficulty', 'hard'], 'claude-t-opus', 'worker-hard', '모두 금지'],
      ['b-wf', ['--profile', 'worker', '--fallback', '1', ...REASON], 'claude-t-opus', 'worker', '모두 금지'],
      // worker로 막은 모델은 어려운 일 작업자 자리에서도 막힌다.
      ['b-hf', ['--profile', 'worker', '--difficulty', 'hard', '--fallback', '1', ...REASON], 'claude-t-sonnet', 'worker-hard', '작업자 금지'],
      ['b-rf', ['--profile', 'reviewer', '--fallback', '1', ...REASON], 'gem-t-high', 'reviewer', '검수 금지'],
    ];
    for (const [role, args, model, slot, reason] of table) {
      const result = r.start(role, ...args);
      r.refused(result, role, /정책으로 막은 모델/);
      const line = result.stderr.split('\n').find(text => text.includes('정책으로 막은 모델'));
      const command = args.includes('--fallback') ? `kadan runners fallback ${slot}` : `kadan runners set ${slot}`;
      for (const part of [model, slot, reason, command, `kadan runners unblock ${model}`, '--as'])
        assert.ok(line.includes(part), `${role}: 한 줄에 ${part} — ${line}`);
    }
  } finally { r.cleanup(); }
});

test('F28: 어려운 일 자리가 비어 작업자 값으로 내려가도, 어려운 일에서 막은 모델이면 거절한다', {skip: !hasTmux}, () => {
  const settings = asSettings();
  settings.blocked = [{model: 'claude-t-sonnet', roles: ['worker-hard'], reason: '어려운 일 금지'}];
  const r = rig('hardempty', settings);
  try {
    r.refused(r.start('e-h', '--profile', 'worker', '--difficulty', 'hard'), 'e-h', /정책으로 막은 모델: claude-t-sonnet — 어려운 일 금지 \(worker-hard 설정값\)\. kadan runners set worker-hard로/);
    r.ok(r.start('e-w', '--profile', 'worker'), '보통 작업자는 그대로');
  } finally { r.cleanup(); }
});

test('F28: 막지 않은 길은 그대로다 — 다음 폴백, 이유를 준 --cmd, 다른 역할만 막은 모델, 살아 있는 역할의 창 다시 열기', {skip: !hasTmux}, () => {
  const settings = blockedSettings();
  const r = rig('unblocked', settings);
  try {
    // 1순위가 막혀 있어도 막지 않은 폴백 번호는 뜬다.
    r.ok(r.start('n-fb', '--profile', 'worker', '--fallback', '2', '--reason', '시험'), '폴백 2번');
    assert.equal(r.started('n-fb').cmd, CMD.fable);
    // 사람이 이유와 함께 직접 준 명령(--cmd)의 뜻은 바꾸지 않는다. 설정값과 같은 명령이어도 같다.
    r.ok(r.start('n-cmd', '--profile', 'worker', '--cmd', CMD.workerB), '--cmd');
    r.ok(r.start('n-as', '--profile', 'worker', '--as', 'claude:claude-t-fable:high'), '--as');
    // 검수자 자리에서는 막지 않은 1순위.
    r.ok(r.start('n-r', '--profile', 'reviewer'), '검수자');
    // 막기 전에 뜬 역할(여기서는 --cmd로 띄운 세션)의 창 다시 열기.
    const again = r.start('n-cmd', '--profile', 'worker');
    r.ok(again, '창 다시 열기');
    assert.match(again.stdout, /이미 살아 있음/);
  } finally { r.cleanup(); }
});
