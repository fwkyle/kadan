// 틀린 입력을 받고도 종료 코드 0으로 "된 것처럼" 끝나던 start·stop을 실물 CLI로 고정한다(2026-12-24 발견 목록 묶음 E: F13·F14·F28).
// 실제 AI 실행기는 부르지 않는다: 격리 홈의 잠자는 가짜 스크립트와 격리 tmux 소켓(-L)만 쓴다. 모델 이름은 모두 가짜다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readLedger} from '../src/ledger.mjs';
import {findBlocked, readSettings} from '../src/runner-settings.mjs';
import {asHome, asSettings, c, CMD} from './helpers/start-as-fixture.mjs';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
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
    r.refused(r.start('e-h', '--profile', 'worker', '--difficulty', 'hard'), 'e-h', /정책으로 막은 모델: claude-t-sonnet — 어려운 일 금지 \(worker-hard 설정값\)\. kadan runners set worker-hard --runner <실행기> --model <모델> \[--effort <강도>\] --revision N --reason <이유>로 설정값을/);
    r.ok(r.start('e-w', '--profile', 'worker'), '보통 작업자는 그대로');
  } finally { r.cleanup(); }
});

// 거절 문구에 적힌 명령을 사람이 하듯 N과 <이유>만 채워 그대로 친다.
const HARD_NOTICE = /어려운 일 작업자 자리가 비어 있어 보통 작업자로 띄운다/;
const revisionOf = home => String(readSettings(home).revision);
const typed = (r, text) => r.run(...text.replace(/^kadan /, '').split(' ')
  .map(word => (word === 'N' ? revisionOf(r.home) : word === '<이유>' ? '시험' : word)));
const picksOf = home => readLedger(home).filter(entry => entry.kind === 'compare-pick').length;

test('b7f18453-2: 빈 어려운 일 자리 안내는 거절되면 나오지 않고, 실제로 뜰 때만 한 번 나온다', {skip: !hasTmux}, () => {
  const settings = asSettings();
  settings.blocked = [{model: 'claude-t-sonnet', roles: ['worker-hard'], reason: '어려운 일 금지'}];
  const blocked = rig('notice1', settings), open = rig('notice2');
  try {
    const no = blocked.start('n-h', '--profile', 'worker', '--difficulty', 'hard');
    blocked.refused(no, 'n-h', /정책으로 막은 모델/);
    assert.doesNotMatch(no.stderr, HARD_NOTICE);
    const yes = open.start('n-h', '--profile', 'worker', '--difficulty', 'hard');
    open.ok(yes, '막지 않은 모델');
    assert.equal(yes.stderr.split('\n').filter(line => HARD_NOTICE.test(line)).length, 1);
    assert.equal(open.started('n-h').cmd, CMD.workerB);
  } finally { blocked.cleanup(); open.cleanup(); }
});

test('cd5d01e3-1: 거절 문구의 unblock 명령은 필수 옵션과 막은 역할까지 적혀 있어 그대로 치면 풀린다', {skip: !hasTmux}, () => {
  const table = [
    // [이름, 막은 역할(없으면 모든 역할), 어려운 일인가, 문구에 적힐 역할, 풀린 뒤에도 남는 차단]
    ['q-w', ['worker', 'reviewer'], false, ' --roles worker', 'reviewer'],
    ['q-all', undefined, false, '', null],
    ['q-hw', ['worker'], true, ' --roles worker', null],
    ['q-hh', ['worker-hard'], true, ' --roles worker-hard', null],
    ['q-hb', ['worker', 'worker-hard', 'reviewer'], true, ' --roles worker,worker-hard', 'reviewer'],
  ];
  for (const [role, roles, hard, option, left] of table) {
    const settings = asSettings();
    settings.presets.B.roles['worker-hard'] = c('claude', 'claude-t-sonnet', 'high');
    settings.blocked = [{model: 'claude-t-sonnet', ...(roles ? {roles} : {}), reason: '시험 금지'}];
    const r = rig(role, settings);
    try {
      const args = ['--profile', 'worker', ...(hard ? ['--difficulty', 'hard'] : [])];
      const no = r.start(role, ...args);
      r.refused(no, role, /정책으로 막은 모델/);
      const command = `kadan runners unblock claude-t-sonnet${option} --revision N --reason <이유>`;
      assert.ok(no.stderr.includes(`${command}로 차단을 풀거나`), `${role}: ${no.stderr}`);
      r.ok(typed(r, command), command);
      if (left) assert.ok(findBlocked(readSettings(r.home), left, 'claude-t-sonnet'), `${left} 차단은 남는다`);
      r.ok(r.start(role, ...args), '푼 뒤');
    } finally { r.cleanup(); }
  }
});

// 거절 문구에서 명령을 그대로 떼어 내 자리 표식(<…>·N)만 실제 값으로 바꾸고, 셸처럼 따옴표를 벗겨 친다.
// [--effort <강도>]는 고른 실행기의 틀이 강도를 받으면 괄호만 벗기고, 안 받으면 뺀다.
const printed = (text, action) => text.match(new RegExp(`kadan runners ${action} .*?--reason <이유>`))?.[0]
  ?? assert.fail(`안내에 필수 옵션까지 적힌 runners ${action}가 없다: ${text}`);
function typeAs(r, command, {runner, model, effort} = {}) {
  const filled = command.replace(/^kadan /, '').replace(' [--effort <강도>]', effort ? ` --effort ${effort}` : '')
    .replace('<실행기:모델[:강도],…>', [runner, model, effort].filter(Boolean).join(':'))
    .replace('<실행기>', runner).replace('<모델>', model).replace('--revision N', `--revision ${revisionOf(r.home)}`).replace('<이유>', '시험');
  assert.doesNotMatch(filled, /[<>[\]…]/, `남은 자리 표식: ${filled}`);
  return r.run(...[...filled.matchAll(/'([^']*)'|(\S+)/g)].map(([, quoted, word]) => quoted ?? word));
}

test('TODO-947: 거절 문구의 set·fallback·unblock 명령은 자리 표식만 채워 그대로 치면 저장되고, 그 뒤 시작된다', {skip: !hasTmux}, () => {
  const W = ['--profile', 'worker'], HARD = [...W, '--difficulty', 'hard'], FB = ['--fallback', '1', '--reason', '시험'];
  const fable = c('claude', 'claude-t-fable', 'high'), agy = c('agy', 'gem-t-high');
  const machine = settings => {
    settings.machine = {roles: {super: settings.presets.B.roles.super}, fallback: {super: [c('claude', 'claude-t-opus', 'high')]}};
    delete settings.presets.B.roles.super;
  };
  const table = [
    // [이름, 시작 옵션, 명령, 적을 값, 설정 바꾸기]
    ['p-set', W, 'set', fable],
    ['p-agy', ['--profile', 'conductor'], 'set', agy],
    ['p-hard', HARD, 'set', fable],
    ['p-preset', [...W, '--preset', 'P'], 'set', fable, s => { s.blocked = [{model: 'gpt-t-astra', reason: '막음'}]; }],
    ['p-슈퍼감독', ['--profile', 'super'], 'set', fable, machine],
    ['p-fb', [...W, ...FB], 'fallback', fable],
    ['p-fbagy', ['--profile', 'reviewer', ...FB], 'fallback', c('codex', 'gpt-t-astra', 'high')],
    ['p-fbhard', [...HARD, ...FB], 'fallback', fable],
    ['f-슈퍼감독', ['--profile', 'super', ...FB], 'fallback', fable, machine],
    ['p-un', W, 'unblock'],
    ['p-unfb', [...HARD, ...FB], 'unblock'],
  ];
  for (const [role, args, action, value, edit] of table) {
    const settings = blockedSettings();
    edit?.(settings);
    const r = rig('printed', settings);
    try {
      const no = r.start(role, ...args);
      r.refused(no, role, /정책으로 막은 모델/);
      const command = printed(no.stderr, action);
      r.ok(typeAs(r, command, value), `${role}: ${command}`);
      r.ok(r.start(role, ...args), `${role}: ${action} 뒤 시작`);
    } finally { r.cleanup(); }
  }
});

test('TODO-947: 같은 모델의 차단 항목이 둘 이상이면 이 자리에 걸리는 역할을 합쳐 적고, 그대로 치면 풀린다', {skip: !hasTmux}, () => {
  const b = roles => ({model: 'claude-t-sonnet', ...(roles ? {roles} : {}), reason: `막음 ${roles ?? '전체'}`});
  const table = [
    // [이름, 차단 항목들(손편집), 어려운 일인가, 문구에 적힐 역할, 풀린 뒤에도 남는 차단]
    ['d-two', [b(['worker']), b(['worker-hard'])], true, ' --roles worker,worker-hard'],
    ['d-order', [b(['worker-hard', 'reviewer']), b(['conductor', 'worker'])], true, ' --roles worker-hard,worker', 'reviewer'],
    ['d-dup', [b(['worker', 'worker-hard']), b(['worker']), b(['worker', 'worker'])], true, ' --roles worker,worker-hard'],
    ['d-worker', [b(['reviewer']), b(['worker', 'worker-hard'])], false, ' --roles worker', 'reviewer'],
    ['d-mixed', [b(['worker']), b()], false, ''],
    ['d-mixed2', [b(), b(['worker-hard'])], true, ''],
  ];
  for (const [role, blocked, hard, option, left] of table) {
    const settings = asSettings();
    settings.presets.B.roles['worker-hard'] = c('claude', 'claude-t-sonnet', 'high');
    settings.blocked = blocked;
    const r = rig('dup', settings);
    try {
      const args = ['--profile', 'worker', ...(hard ? ['--difficulty', 'hard'] : [])];
      const no = r.start(role, ...args);
      r.refused(no, role, /정책으로 막은 모델/);
      const command = printed(no.stderr, 'unblock');
      assert.equal(command, `kadan runners unblock claude-t-sonnet${option} --revision N --reason <이유>`, role);
      r.ok(typeAs(r, command), command);
      if (left) assert.ok(findBlocked(readSettings(r.home), left, 'claude-t-sonnet'), `${role}: ${left} 차단은 남는다`);
      r.ok(r.start(role, ...args), `${role}: 푼 뒤`);
    } finally { r.cleanup(); }
  }
});

test('b7f18453-1: 비교 모드에서 막은 모델이면 예약(compare-pick)을 남기지 않고, 비교 모드에서 할 수 있는 일을 알려 준다', {skip: !hasTmux}, () => {
  const settings = asSettings();
  settings.presets.C1 = structuredClone(settings.presets.B);
  settings.blocked = [{model: 'claude-t-sonnet', roles: ['worker-hard'], reason: '어려운 일 금지'}, {model: 'claude-t-opus', roles: ['conductor'], reason: '감독 금지'}];
  const r = rig('compare', settings);
  const HARD = ['--profile', 'worker', '--difficulty', 'hard'];
  try {
    r.ok(r.run('runners', 'compare', 'on', '--presets', 'C1,B', '--revision', revisionOf(r.home), '--reason', '시험'), '비교 켜기');
    const OFF = 'kadan runners compare off --revision N --reason <이유>';
    for (let i = 0; i < 2; i++) {
      const no = r.start('m-h', ...HARD);
      r.refused(no, 'm-h', /정책으로 막은 모델: claude-t-sonnet — 어려운 일 금지/);
      const line = no.stderr.split('\n').find(text => text.includes('정책으로 막은 모델'));
      for (const part of [`${OFF}로 비교 모드를 끈 뒤 kadan runners set worker-hard --preset C1 --runner <실행기> --model <모델> [--effort <강도>] --revision N --reason <이유>로 설정값을 바꾸거나`,
        'kadan runners unblock claude-t-sonnet --roles worker-hard --revision N --reason <이유>', '--difficulty hard 없이 --as'])
        assert.ok(line.includes(part), `한 줄에 ${part} — ${line}`);
      assert.doesNotMatch(no.stderr, HARD_NOTICE);
      assert.equal(picksOf(r.home), 0, '거절은 예약을 남기지 않는다');
    }
    // 비교 중인 프리셋의 다른 자리도 바꿀 수 없으므로 같은 안내다.
    r.refused(r.start('m-c', '--profile', 'conductor'), 'm-c', /compare off .*끈 뒤 kadan runners set conductor --runner /);
    // 막지 않은 보통 작업자는 예전처럼 예약 하나를 만들고 뜬다.
    r.ok(r.start('m-w', '--profile', 'worker'), '보통 작업자');
    assert.equal(picksOf(r.home), 1);
    // 비교 중에는 그 프리셋을 못 바꾸고, 안내대로 끄면 바꿀 수 있고 그 뒤에는 뜬다.
    const set = () => r.run('runners', 'set', 'worker-hard', '--runner', 'claude', '--model', 'claude-t-fable', '--effort', 'high',
      '--revision', revisionOf(r.home), '--reason', '시험');
    assert.notEqual(set().status, 0);
    r.ok(typed(r, OFF), OFF);
    r.ok(set(), '끈 뒤 설정');
    r.ok(r.start('m-h', ...HARD), '바꾼 뒤');
    assert.equal(r.started('m-h').cmd, CMD.fable);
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
