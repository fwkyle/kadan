// `kadan start … --as 실행기:모델[:강도]`·`kadan super --as …` — 실물 CLI + 격리 tmux 소켓(-L) 시험(프리셋 분리 PR A, 기대값 표 A1~A17).
// 실제 agy/claude/codex/omo는 실행하지 않는다: 격리 홈 안의 잠자는 가짜 스크립트만 쓴다. 모델 이름은 모두 가짜다.
// KADAN_ROLE은 시험마다 명시한다(없음 = 사람, 있음 = 역할 세션). 함수 수준 시험은 tests/start-as.test.mjs.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {appendLedger, readLedger, readSendLedgerNarrow} from '../src/ledger.mjs';
import {guardedSend} from '../src/cli-guarded-send.mjs';
import {CardStore} from '../src/card-store.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {inspectCardSendIdentity} from '../src/ai-identity.mjs';
import {inspectDispatchRunnerGuard} from '../src/dispatch-runner-guard.mjs';
import {CMD, asHome, asSettings} from './helpers/start-as-fixture.mjs';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const hasTmux = spawnSync('tmux', ['-V']).status === 0;

function rig(name, settings = asSettings()) {
  const home = asHome(settings, 'kadan-as-cli-');
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-as-cli-repo-')));
  const repo = path.join(parent, 'sample-repo');
  fs.mkdirSync(repo);
  assert.equal(spawnSync('git', ['-C', repo, 'init', '-q']).status, 0);
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  for (const runner of ['agy', 'claude', 'codex', 'omo']) fs.writeFileSync(path.join(bin, runner), '#!/bin/sh\nexec sleep 60\n', {mode: 0o755});
  const socket = `kadan-as-${name}-${process.pid}-${Date.now()}`;
  const base = {...process.env, PATH: `${bin}:${process.env.PATH}`, KADAN_HOME: home, KADAN_SOCKET: socket, KADAN_FLOOR: 'tmux', KADAN_WINDOW: 'none',
    KADAN_NOTIFY: 'off', KADAN_ALT_CHECK_MS: '0', KADAN_TRUST_TRIES: '1', KADAN_TRUST_INTERVAL_MS: '1',
    KADAN_START_BRIEF_TRIES: '1', KADAN_START_BRIEF_INTERVAL_MS: '1'};
  for (const key of ['TMUX', 'TMUX_PANE', 'KADAN_ROLE']) delete base[key];
  // start는 창을 열지 않고(--hidden) 첫 안내도 보내지 않는다(--no-prompt). by: 역할 세션으로 부를 때의 KADAN_ROLE.
  const as = by => (...args) => spawnSync(process.execPath,
    [CLI, ...(args[0] === 'start' ? [args[0], args[1], '--hidden', '--no-prompt', ...args.slice(2)] : args)],
    {env: by ? {...base, KADAN_ROLE: by} : base, cwd: repo, encoding: 'utf8', timeout: 20000});
  const run = as(null);
  const ok = (...args) => { const r = run(...args); assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`); return r; };
  const cleanup = () => {
    console.log(`격리 소켓 kill-server: ${socket}`);
    spawnSync('tmux', ['-L', socket, 'kill-server'], {env: base});
  };
  const start = role => readLedger(home).findLast(entry => entry.kind === 'start' && entry.role === role && entry.cmd);
  // 시작 거절: 종료 2, 그 이름의 시작 기록 없음.
  const refused = (result, role, pattern) => {
    assert.equal(result.status, 2, `${role}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, pattern, role);
    assert.equal(start(role), undefined, role);
  };
  // 그 세션에 카드를 보낼 때의 발령 검사(업무 고정 프리셋 포함). 세션 신원은 실제 원장의 시작 기록으로 만든다.
  const guard = (role, options = {}) => {
    const entry = start(role);
    const identity = inspectCardSendIdentity({entries: readLedger(home), session: entry.session, currentPid: entry.panePid});
    assert.equal(identity.ok, true, identity.message);
    return inspectDispatchRunnerGuard({home, role, session: entry.session, profile: entry.roleProfile, identity, ...options});
  };
  return {home, repo, run, as, ok, cleanup, start, refused, guard};
}
const cells = (entry, keys) => Object.fromEntries(keys.filter(key => key in entry).map(key => [key, entry[key]]));
const AS_KEYS = ['launchSource', 'overrideKind', 'runnerChoice', 'settingsRevision', 'settingsCmd', 'overrideReason', 'settingsPreset', 'settingsScope',
  'presetSource', 'presetWorkKey', 'compareMode', 'pickId', 'fallbackIndex', 'difficulty'];

test('A3·A5 --as 기동: 명령은 같은 값의 설정값 기동과 바이트까지 같고, 시작 기록은 override·as·runnerChoice다', {skip: !hasTmux}, () => {
  const r = rig('a5');
  try {
    r.ok('start', 'a-set', '--profile', 'worker');
    const viaSettings = r.start('a-set');
    assert.equal(viaSettings.cmd, CMD.workerB);
    // 사람(KADAN_ROLE 없음)은 이유 없이 쓴다(A7).
    r.ok('start', 'a-as', '--profile', 'worker', '--as', 'claude:claude-t-sonnet:high');
    const viaAs = r.start('a-as');
    assert.equal(viaAs.cmd, viaSettings.cmd);
    assert.deepEqual(cells(viaAs, AS_KEYS), {launchSource: 'override', overrideKind: 'as',
      runnerChoice: {runner: 'claude', model: 'claude-t-sonnet', effort: 'high'}, settingsRevision: 9, settingsCmd: CMD.workerB});
    assert.deepEqual([viaAs.harness, viaAs.model, viaAs.roleProfile], ['claude', 'claude-t-sonnet', 'worker']);
    // 다른 실행기·이유 있음. 강도를 받지 않는 실행기는 runnerChoice에 강도 칸이 없다.
    r.ok('start', 'a-cond', '--profile', 'conductor', '--as', 'agy:gem-t-high', '--reason', '오늘만');
    assert.equal(r.start('a-cond').cmd, CMD.agy);
    assert.deepEqual(cells(r.start('a-cond'), AS_KEYS), {launchSource: 'override', overrideKind: 'as',
      runnerChoice: {runner: 'agy', model: 'gem-t-high'}, settingsRevision: 9,
      settingsCmd: 'claude --model claude-t-opus --effort high --dangerously-skip-permissions', overrideReason: '오늘만'});
    // 슈퍼감독 프로필도 받는다. 그 자리 설정 명령이 있으면 settingsCmd에 남는다.
    r.ok('start', 'a-슈퍼감독', '--profile', 'super', '--as', 'codex:gpt-t-astra:high');
    assert.equal(r.start('a-슈퍼감독').cmd, CMD.astra);
    assert.deepEqual(r.start('a-슈퍼감독').runnerChoice, {runner: 'codex', model: 'gpt-t-astra', effort: 'high'});
  } finally { r.cleanup(); }
});

test('A5 지금과 같다: --cmd로 띄운 기록은 그대로다(overrideKind·runnerChoice 없음)', {skip: !hasTmux}, () => {
  const r = rig('a5cmd');
  try {
    r.ok('start', 'c-cmd', '--profile', 'worker', '--cmd', CMD.fable, '--reason', '시험');
    assert.deepEqual(cells(r.start('c-cmd'), AS_KEYS), {launchSource: 'override', settingsRevision: 9, settingsCmd: CMD.workerB, overrideReason: '시험'});
    r.ok('start', 'c-set', '--profile', 'reviewer');
    assert.deepEqual(cells(r.start('c-set'), AS_KEYS), {launchSource: 'settings',
      runnerChoice: {runner: 'codex', model: 'gpt-t-sol', effort: 'high'}, settingsRevision: 9, settingsPreset: 'B'});
  } finally { r.cleanup(); }
});

test('A1·A2·A4·A6 --as 거절은 모두 세션을 만들기 전이다: 문법·등록·차단·다시 읽기·함께 못 쓰는 옵션·프로필·살아 있는 역할', {skip: !hasTmux}, () => {
  const r = rig('a6');
  try {
    const AS = ['--as', 'claude:claude-t-fable:high'];
    r.ok('work', 'create', 'repo-a/w', '--title', '업무', '--goal', '목표', '--scope', '범위', '--acceptance', '조건', '--owner', 'x-감독',
      '--board', 'x', '--repo-path', r.repo, '--preset', 'P');
    const cases = [
      ['x-novalue', ['--profile', 'worker', '--as'], /--as에는 실행기:모델\[:강도\]/],
      ['x-two', ['--profile', 'worker', '--as', 'claude:claude-t-fable:high,codex:gpt-t-sol:high'], /--as에는 실행기:모델\[:강도\] 하나만/],
      ['x-short', ['--profile', 'worker', '--as', 'claude'], /--as에는 실행기:모델\[:강도\]/],
      ['x-runner', ['--profile', 'worker', '--as', 'nope:gpt-t-sol:high'], /등록되지 않은 실행기: nope/],
      ['x-model', ['--profile', 'worker', '--as', 'codex:gpt-t-none:high'], /codex에서 고를 수 없는 모델: gpt-t-none/],
      ['x-effort', ['--profile', 'worker', '--as', 'codex:gpt-t-sol'], /지원하지 않는 강도: \(없음\) — 가능: low\/medium\/high/],
      ['x-noeffort', ['--profile', 'worker', '--as', 'agy:gem-t-high:high'], /agy은 강도를 받지 않는다/],
      ['x-blocked', ['--profile', 'worker', '--as', 'codex:gpt-t-blocked:high'], /정책으로 막은 모델: gpt-t-blocked/],
      ['x-odd', ['--profile', 'worker', '--as', 'odd:gpt-t-odd'], /조립한 명령에서 고른 실행기·모델/],
      ['x-cmd', ['--profile', 'worker', ...AS, '--cmd', CMD.fable], /--as는 --cmd와 함께 쓸 수 없다/],
      ['x-fallback', ['--profile', 'reviewer', ...AS, '--fallback', '1', '--reason', '시험'], /--as는 .*--fallback.*함께 쓸 수 없다/],
      ['x-preset', ['--profile', 'worker', ...AS, '--preset', 'P'], /--as는 .*--preset.*함께 쓸 수 없다/],
      ['x-work', ['--profile', 'worker', ...AS, '--work', 'repo-a/w'], /--as는 .*--work.*함께 쓸 수 없다/],
      ['x-hard', ['--profile', 'worker', ...AS, '--difficulty', 'hard'], /--difficulty hard는 .*--as.*함께 쓸 수 없다|--as는 .*--difficulty hard.*함께 쓸 수 없다/],
      ['x-noprofile', [...AS], /--as는 --profile <worker\|reviewer\|conductor\|super>와 함께 쓴다/],
      ['x-비서', ['--profile', 'secretary', ...AS], /--as는 --profile worker\|reviewer\|conductor\|super에서만 쓴다/],
    ];
    for (const [role, args, pattern] of cases) r.refused(r.run('start', role, ...args), role, pattern);
    // 이미 살아 있는 역할은 바꾸지 않는다.
    r.ok('start', 'x-live', '--profile', 'worker');
    const again = r.run('start', 'x-live', '--profile', 'worker', ...AS);
    assert.equal(again.status, 2, again.stderr);
    assert.match(again.stderr, /--as는 역할을 새로 띄울 때만 쓴다/);
    assert.equal(r.start('x-live').cmd, CMD.workerB);
    assert.equal(readLedger(r.home).filter(entry => entry.kind === 'start' && entry.role === 'x-live').length, 1);
  } finally { r.cleanup(); }
});

test('A7 역할 세션은 --as에 --reason이 없으면 거절하고, 이유가 있으면 기록에 남긴다', {skip: !hasTmux}, () => {
  const r = rig('a7');
  try {
    const byRole = r.as('x-감독');
    r.refused(byRole('start', 'y-작업자', '--profile', 'worker', '--as', 'claude:claude-t-fable:high'), 'y-작업자', /역할 세션이 --as를 쓰려면 --reason <이유>/);
    const accepted = byRole('start', 'y-작업자', '--profile', 'worker', '--as', 'claude:claude-t-fable:high', '--reason', '이 일만 fable');
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(r.start('y-작업자').cmd, CMD.fable);
    assert.equal(r.start('y-작업자').overrideReason, '이 일만 fable');
    assert.equal(r.start('y-작업자').by, 'x-감독');
  } finally { r.cleanup(); }
});

test('A8·A9 검수자 --as: --for 없이는 거절, --for와 함께면 작업자와 다른 계열만 띄우고 reviewFor를 남긴다', {skip: !hasTmux}, () => {
  const r = rig('a8');
  try {
    r.ok('start', 'r-wk', '--profile', 'worker');
    r.refused(r.run('start', 'r-rv0', '--profile', 'reviewer', '--as', 'codex:gpt-t-astra:high'), 'r-rv0', /검수자는 --for <작업자>와 함께/);
    r.refused(r.run('start', 'r-rv0', '--profile', 'reviewer', '--for', 'r-wk', '--as', 'claude:claude-t-fable:high'), 'r-rv0', /작업자와 같은 계열\(claude\)/);
    r.ok('start', 'r-rv', '--profile', 'reviewer', '--for', 'r-wk', '--as', 'codex:gpt-t-astra:high');
    const reviewer = r.start('r-rv');
    assert.equal(reviewer.cmd, CMD.astra);
    assert.deepEqual(cells(reviewer, AS_KEYS), {launchSource: 'override', overrideKind: 'as',
      runnerChoice: {runner: 'codex', model: 'gpt-t-astra', effort: 'high'}, settingsRevision: 9, settingsCmd: CMD.reviewerB});
    assert.deepEqual({role: reviewer.reviewFor.role, model: reviewer.reviewFor.model, family: reviewer.reviewFor.family,
      reviewerModel: reviewer.reviewFor.reviewerModel, reviewerFamily: reviewer.reviewFor.reviewerFamily},
      {role: 'r-wk', model: 'claude-t-sonnet', family: 'claude', reviewerModel: 'gpt-t-astra', reviewerFamily: 'gpt'});
    // --for만 쓴 검수자(설정값 선택)는 지금 기록 그대로다.
    r.ok('start', 'r-rv-set', '--profile', 'reviewer', '--for', 'r-wk');
    assert.deepEqual(cells(r.start('r-rv-set'), AS_KEYS), {launchSource: 'review-for',
      runnerChoice: {runner: 'codex', model: 'gpt-t-sol', effort: 'high'}, settingsRevision: 9, settingsPreset: 'B'});
  } finally { r.cleanup(); }
});

test('A10 비교 모드가 켜져 있어도 작업자 --as는 비교 고르기를 타지 않는다', {skip: !hasTmux}, () => {
  const settings = asSettings();
  settings.presets.Q.roles.reviewer = {runner: 'claude', model: 'claude-t-fable', effort: 'high'};
  const r = rig('a10', settings);
  try {
    r.ok('runners', 'compare', 'on', '--presets', 'B,Q', '--revision', '9', '--reason', '시험');
    r.ok('start', 'k-as', '--profile', 'worker', '--as', 'agy:gem-t-high');
    const start = r.start('k-as');
    assert.equal(start.cmd, CMD.agy);
    assert.deepEqual([start.launchSource, start.overrideKind, 'compareMode' in start, 'pickId' in start], ['override', 'as', false, false]);
    assert.deepEqual(readLedger(r.home).filter(entry => entry.kind === 'compare-pick'), []);
    // 대조: --as 없는 작업자는 지금처럼 비교 고르기를 탄다.
    r.ok('start', 'k-set', '--profile', 'worker');
    assert.equal(r.start('k-set').compareMode, true);
    assert.equal(readLedger(r.home).filter(entry => entry.kind === 'compare-pick').length, 1);
  } finally { r.cleanup(); }
});

test('A15 kadan super --as: 없으면 그 모델로 띄우고, 살아 있으면 거절하고, --as·--reason 밖의 옵션은 지금처럼 거절한다', {skip: !hasTmux}, () => {
  const r = rig('a15');
  try {
    const role = 'sample-repo-슈퍼감독';
    // 지금과 같다: 그 밖의 옵션·인자는 사용법과 함께 거절.
    for (const args of [['--hidden'], ['--profile', 'super'], ['--cmd', 'x'], ['extra']]) {
      const rejected = r.run('super', ...args);
      assert.equal(rejected.status, 2, args.join(' '));
      assert.match(rejected.stderr, /사용: kadan super/);
    }
    // --reason만 단독으로는 받지 않는다. 역할 세션은 --as에 이유가 필요하다(A7).
    assert.equal(r.run('super', '--reason', '이유만').status, 2);
    const noReason = r.as('x-감독')('super', '--as', 'agy:gem-t-high');
    assert.equal(noReason.status, 2);
    assert.match(noReason.stderr, /역할 세션이 --as를 쓰려면 --reason <이유>/);
    // 등록 밖 모델은 start와 같은 검사로 거절.
    const unknown = r.run('super', '--as', 'codex:gpt-t-none:high');
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /codex에서 고를 수 없는 모델: gpt-t-none/);
    assert.equal(r.start(role), undefined);
    // 없으면 그 모델로 띄운다.
    const started = r.run('super', '--as', 'agy:gem-t-high', '--reason', '오늘은 neon');
    assert.equal(started.status, 0, started.stderr);
    const start = r.start(role);
    assert.equal(start.cmd, CMD.agy);
    assert.deepEqual(cells(start, AS_KEYS), {launchSource: 'override', overrideKind: 'as', runnerChoice: {runner: 'agy', model: 'gem-t-high'},
      settingsRevision: 9, settingsCmd: 'claude --model claude-t-opus --effort medium --dangerously-skip-permissions', overrideReason: '오늘은 neon'});
    assert.equal(start.roleProfile, 'super');
    // 살아 있으면 거절한다(붙지도 바꾸지도 않는다).
    const alive = r.run('super', '--as', 'codex:gpt-t-astra:high');
    assert.notEqual(alive.status, 0);
    assert.match(alive.stderr, /이미 살아 있다.*--as/);
    assert.equal(readLedger(r.home).filter(entry => entry.kind === 'start' && entry.role === role).length, 1);
  } finally { r.cleanup(); }
});

test('A17 쓰는 흐름: 프리셋 P에 고정된 업무에서 검수자 둘을 --for --as로 붙이면 둘 다 발령이 경고와 함께 통과하고, 같은 계열 셋째는 시작이 거절된다', {skip: !hasTmux}, () => {
  const r = rig('a17');
  try {
    r.ok('work', 'create', 'repo-f/w', '--title', '업무', '--goal', '목표', '--scope', '범위', '--acceptance', '조건', '--owner', 'f-감독',
      '--board', 'f', '--repo-path', r.repo, '--preset', 'P');
    const warned = (role, options) => {
      const verdict = r.guard(role, options);
      assert.deepEqual([verdict.result, verdict.code], ['warn', 'as-choice'], `${role}: ${JSON.stringify(verdict)}`);
    };
    // (가) 작업자를 설정값으로(업무의 프리셋 P) 띄운 경우: 검수자가 프리셋 출처 세 칸을 잇는다.
    r.ok('start', 'f-wk', '--profile', 'worker', '--work', 'repo-f/w');
    assert.deepEqual([r.start('f-wk').cmd, r.start('f-wk').settingsPreset, r.start('f-wk').presetSource], [CMD.astra, 'P', 'work']);
    r.ok('start', 'f-rv1', '--profile', 'reviewer', '--for', 'f-wk', '--as', 'claude:claude-t-fable:high');
    r.ok('start', 'f-rv2', '--profile', 'reviewer', '--for', 'f-wk', '--as', 'omo:omo-t-a:low');
    assert.deepEqual([r.start('f-rv1').cmd, r.start('f-rv2').cmd], [CMD.fable, CMD.omo]);
    for (const role of ['f-rv1', 'f-rv2']) {
      assert.deepEqual(cells(r.start(role), ['launchSource', 'overrideKind', 'presetSource', 'settingsPreset', 'presetWorkKey']),
        {launchSource: 'override', overrideKind: 'as', presetSource: 'review-for', settingsPreset: 'P', presetWorkKey: 'repo-f/w'}, role);
      assert.equal(r.start(role).reviewFor.role, 'f-wk');
      // P에는 검수자 값이 없다. Q는 검수자 값이 다른 모델이다. 어느 쪽에 고정된 업무의 검수 카드도 통과한다.
      warned(role, {phaseProfile: 'reviewer', workPreset: 'P', hasWork: true});
      warned(role, {phaseProfile: 'reviewer', workPreset: 'Q', hasWork: true});
    }
    r.refused(r.run('start', 'f-rv3', '--profile', 'reviewer', '--for', 'f-wk', '--as', 'codex:gpt-t-sol:high'), 'f-rv3', /작업자와 같은 계열\(gpt\)/);
    // B1: 실제 발령 함수 + 실제 `kadan send`가 쓰는 좁은 원장 읽기로, 작업자가 살아 있는 채 검수 카드를 보낸다.
    // 검수 대상 작업자의 지금 세대(codex·gpt)를 원장에서 읽어 검수자(claude)와 다른 계열임을 확인하고 통과해야 한다.
    const store = new CardStore(r.home);
    const card = store.create({repo: 'repo-f', id: 'review-live', repoPath: r.repo, body: '# 검수'});
    store.update(card.key, {status: 'assigned', role: 'f-rv1', board: 'f', scope: '범위', rallyId: 'f', rallyTitle: '묶음', rallyRound: '1', rallyStep: 'review'},
      {revision: 1, note: '배정'});
    const works = new WorkStore(r.home);
    works.change('repo-f/w', 'link', {execution: card.key, phase: 'review', round: 1}, {revision: works.get('repo-f/w').revision, by: 'f-감독', note: '연결'});
    const pidOf = session => String(readLedger(r.home).findLast(entry => entry.kind === 'start' && entry.session === session && entry.cmd).panePid);
    const original = console.error;
    console.error = () => {};
    try {
      guardedSend({floor: {name: 'fake', alive: session => ['kadan-f-wk', 'kadan-f-rv1'].includes(session), pid: pidOf, send: () => ({})},
        session: 'kadan-f-rv1', role: 'f-rv1', message: '검수', taskId: card.id, recordedPid: pidOf('kadan-f-rv1'),
        mailContext: {workKey: 'repo-f/w', executionKey: card.key}, env: {...process.env, KADAN_HOME: r.home, KADAN_ROLE: 'f-감독'},
        readEntries: () => readSendLedgerNarrow(r.home), record: entry => appendLedger(entry, r.home), saveBody: () => {}});
    } finally { console.error = original; }
    const sent = readLedger(r.home).findLast(entry => entry.kind === 'send' && entry.role === 'f-rv1');
    assert.deepEqual([sent.runnerGuard.result, sent.runnerGuard.code, sent.settingsPreset], ['warn', 'as-choice', 'P']);
    // 설정값으로 뜬 작업자 자신은 지금처럼 프리셋 P 값과 대조해 통과한다.
    assert.deepEqual(r.guard('f-wk', {phaseProfile: 'worker', workPreset: 'P', hasWork: true}), {result: 'pass'});

    // (나) 작업자를 --as로 띄운 경우: 이을 프리셋 출처 칸이 없다. 그래도 작업자·검수자 둘 모두 통과한다.
    r.ok('start', 'g-wk', '--profile', 'worker', '--as', 'codex:gpt-t-astra:high');
    r.ok('start', 'g-rv1', '--profile', 'reviewer', '--for', 'g-wk', '--as', 'claude:claude-t-fable:high');
    r.ok('start', 'g-rv2', '--profile', 'reviewer', '--for', 'g-wk', '--as', 'omo:omo-t-a:low');
    for (const role of ['g-rv1', 'g-rv2']) {
      assert.deepEqual(cells(r.start(role), ['launchSource', 'overrideKind', 'presetSource', 'settingsPreset', 'presetWorkKey']),
        {launchSource: 'override', overrideKind: 'as'}, role);
      assert.equal(r.start(role).reviewFor.role, 'g-wk');
      warned(role, {phaseProfile: 'reviewer', workPreset: 'P', hasWork: true});
    }
    warned('g-wk', {phaseProfile: 'worker', workPreset: 'P', hasWork: true});
    r.refused(r.run('start', 'g-rv3', '--profile', 'reviewer', '--for', 'g-wk', '--as', 'codex:gpt-t-sol:high'), 'g-rv3', /작업자와 같은 계열\(gpt\)/);
  } finally { r.cleanup(); }
});

// ── PR A 1라운드 수정(기대값 표 B3·B4)
test('B3·B4 실물 CLI: 빈 강도 칸은 거절하고, --as는 역할 설정에 프로필이 등록돼 있어도 명령줄 --profile이 없으면 거절한다', {skip: !hasTmux}, () => {
  const r = rig('b4');
  try {
    // 역할 설정에 프로필이 등록된 역할: --profile 없이도 프로필이 정해진다(지금 start의 규칙).
    fs.writeFileSync(path.join(r.home, 'role-instructions.json'), JSON.stringify({version: 1, roles: {'reg-작업자': 'worker'}}));
    r.refused(r.run('start', 'reg-작업자', '--as', 'claude:claude-t-fable:high'), 'reg-작업자', /--as는 --profile <worker\|reviewer\|conductor\|super>와 함께 쓴다/);
    r.ok('start', 'reg-작업자', '--profile', 'worker', '--as', 'claude:claude-t-fable:high');
    assert.deepEqual([r.start('reg-작업자').cmd, r.start('reg-작업자').overrideKind], [CMD.fable, 'as']);
    // 등록된 역할을 --as 없이 띄우는 것은 지금 그대로다(프로필을 설정에서 읽어 설정값으로 뜬다).
    fs.writeFileSync(path.join(r.home, 'role-instructions.json'), JSON.stringify({version: 1, roles: {'reg-작업자': 'worker', 'reg2-작업자': 'worker'}}));
    r.ok('start', 'reg2-작업자');
    assert.deepEqual([r.start('reg2-작업자').cmd, r.start('reg2-작업자').launchSource], [CMD.workerB, 'settings']);
    // 빈 강도 칸: 강도를 받지 않는 실행기도, 받는 실행기도 문법 오류.
    r.refused(r.run('start', 'e-1', '--profile', 'worker', '--as', 'agy:gem-t-high:'), 'e-1', /--as에는 실행기:모델\[:강도\] 하나만/);
    r.refused(r.run('start', 'e-2', '--profile', 'worker', '--as', 'codex:gpt-t-sol:'), 'e-2', /--as에는 실행기:모델\[:강도\] 하나만/);
    r.refused(r.run('start', 'e-3', '--profile', 'worker', '--as', ':gem-t-high'), 'e-3', /--as에는 실행기:모델\[:강도\] 하나만/);
  } finally { r.cleanup(); }
});

// ── PR A 2라운드 수정(기대값 표 C3): 서버 손실 복원이 부르는 start(환경 값 KADAN_SERVER_RESTORE_*)는 직전 세대가 --as였으면
// 그 값을 다시 검사하고 --as 칸을 잇는다. 실제 tmux 서버 손실은 만들지 않는다: 격리 소켓에서 직전 세대의 시작 기록만 둔다.
test('C3 서버 손실 복원의 start: 직전 세대가 --as 감독이면 재검사 뒤 --as 칸을 잇고, 막힌 모델이면 띄우지 않는다', {skip: !hasTmux}, async () => {
  const settings = asSettings();
  const r = rig('c3', settings);
  try {
    const RESTORE_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const restoreEnv = {KADAN_SERVER_RESTORE_ID: RESTORE_ID, KADAN_SERVER_RESTORE_OF: 'a'.repeat(64)};
    const restore = (role, cmd) => spawnSync(process.execPath, [CLI, 'start', role, '--cmd', cmd, '--profile', 'conductor', '--reason', 'server-restore',
      '--no-prompt', '--hidden'], {env: {...process.env, PATH: `${path.join(r.home, 'bin')}:${process.env.PATH}`, KADAN_HOME: r.home,
      KADAN_SOCKET: `kadan-as-c3r-${process.pid}`, KADAN_FLOOR: 'tmux', KADAN_WINDOW: 'none', KADAN_NOTIFY: 'off', KADAN_ALT_CHECK_MS: '0',
      KADAN_TRUST_TRIES: '1', KADAN_TRUST_INTERVAL_MS: '1', KADAN_ROLE: 'autostart', TMUX: '', TMUX_PANE: '', ...restoreEnv},
      cwd: r.repo, encoding: 'utf8', timeout: 20000});
    try {
      // 직전 세대: --as로 뜬 감독(서버가 통째로 사라져 stop 기록이 없다).
      const choice = {runner: 'claude', model: 'claude-t-fable', effort: 'high'};
      appendLedger({kind: 'start', floor: 'tmux', role: 'sv-감독', session: 'kadan-sv-감독', panePid: '900', cmd: CMD.fable, cwd: r.repo, roleProfile: 'conductor',
        by: 'x-슈퍼감독', launchSource: 'override', overrideKind: 'as', runnerChoice: choice, overrideReason: '이 일만 fable', settingsRevision: 9}, r.home);
      const resumed = `${CMD.fable} --resume 0197aaaa-1111-4222-8333-444455556666`;
      const done = restore('sv-감독', resumed);
      assert.equal(done.status, 0, done.stderr);
      const start = r.start('sv-감독');
      assert.equal(start.serverRestoreId, RESTORE_ID);
      assert.deepEqual(cells(start, ['launchSource', 'overrideKind', 'runnerChoice', 'overrideReason', 'reason', 'settingsPreset']),
        {launchSource: 'override', overrideKind: 'as', runnerChoice: choice, overrideReason: '이 일만 fable', reason: 'server-restore'});
      // --as가 아니던 감독의 복원은 지금 기록 그대로다(--cmd 기동: overrideKind·runnerChoice 없음).
      appendLedger({kind: 'start', floor: 'tmux', role: 'pl-감독', session: 'kadan-pl-감독', panePid: '901', cmd: CMD.fable, cwd: r.repo, roleProfile: 'conductor',
        by: 'x-슈퍼감독', launchSource: 'override', overrideReason: '손 명령'}, r.home);
      assert.equal(restore('pl-감독', resumed).status, 0);
      assert.deepEqual(cells(r.start('pl-감독'), ['launchSource', 'overrideKind', 'runnerChoice', 'overrideReason']), {launchSource: 'override', overrideReason: 'server-restore'});
      // 띄운 뒤 막힌 모델: 복원 start가 세션을 만들기 전에 거절한다.
      appendLedger({kind: 'start', floor: 'tmux', role: 'bl-감독', session: 'kadan-bl-감독', panePid: '902', cmd: CMD.fable, cwd: r.repo, roleProfile: 'conductor',
        by: 'x-슈퍼감독', launchSource: 'override', overrideKind: 'as', runnerChoice: choice, settingsRevision: 9}, r.home);
      settings.blocked.push({model: 'claude-t-fable', reason: '띄운 뒤 막음'});
      fs.writeFileSync(path.join(r.home, 'runner-settings.json'), JSON.stringify(settings));
      const refused = restore('bl-감독', resumed);
      assert.equal(refused.status, 2, refused.stdout + refused.stderr);
      assert.match(refused.stderr, /직접 지정\(--as\).*정책으로 막은 모델: claude-t-fable/);
      assert.equal(readLedger(r.home).filter(entry => entry.kind === 'start' && entry.role === 'bl-감독').length, 1);
      // PR A 4라운드 수정(기대값 표 E1): 자식은 모델 막힘 거절을 기계가 읽는 한 줄로도 알린다. 그 실제 출력(종료 코드·표준 오류)을
      // 복원 실행부에 그대로 돌려주면 구조화한 이유가 된다(새 프로세스 없이 자식 → 부모를 잇는다).
      const line = refused.stderr.split('\n').find(text => text.startsWith('KADAN_RESTORE_REFUSAL '));
      assert.ok(line, refused.stderr);
      const told = JSON.parse(line.slice('KADAN_RESTORE_REFUSAL '.length));
      assert.equal(told.code, 'as-model-blocked');
      assert.match(told.reason, /직접 지정\(--as\).*정책으로 막은 모델: claude-t-fable/);
      const {launchServerRole} = await import('../src/server-restore-runtime.mjs');
      const last = readLedger(r.home).findLast(entry => entry.kind === 'start' && entry.role === 'bl-감독');
      const item = {start: last, role: last.role, session: last.session, profile: 'conductor', command: resumed};
      assert.throws(() => launchServerRole({home: r.home, item, id: RESTORE_ID, run: () => refused, read: () => readLedger(r.home), window: () => null}),
        error => error.restoreBlock?.code === 'as-model-blocked' && error.restoreBlock.reason === told.reason);
      // 막히지 않은 복원 start(위 sv-감독·pl-감독)는 그 줄을 내지 않는다.
      assert.doesNotMatch(done.stderr, /KADAN_RESTORE_REFUSAL/);
    } finally {
      console.log(`격리 소켓 kill-server: kadan-as-c3r-${process.pid}`);
      spawnSync('tmux', ['-L', `kadan-as-c3r-${process.pid}`, 'kill-server']);
    }
  } finally { r.cleanup(); }
});
