// 실행기 틀에 강도 자리({effort})가 있는데 저장된 역할 값에 강도가 없을 때(2026-12-25 F15):
// kadan start는 `--effort ` 같은 빈 명령을 띄우지 않고 세션을 만들기 전에 거절하고, kadan runners runner는 저장하되 경고한다.
// 실물 CLI + 격리 tmux 소켓(-L)만 쓴다. 실제 claude·codex·agy는 실행하지 않고 격리 홈 안의 잠자는 가짜 스크립트만 쓴다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readLedger} from '../src/ledger.mjs';
import {DEFAULT_FAMILIES, extraReviewerCommands, fallbackCommands, readSettings, setRunner} from '../src/runner-settings.mjs';
import {runnersCommand} from '../src/runners-command.mjs';
import {runnersData} from '../src/dashboard/settings.mjs';
import {renderRunnerSettings} from '../src/runner-settings-wall.mjs';
import {c, homeWith} from './helpers/runner-slots-fixture.mjs';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const hasTmux = spawnSync('tmux', ['-V']).status === 0;
const PLAIN = 'claude --model {model}', WITH_EFFORT = 'claude --model {model} --effort {effort}';
const model = (name, efforts = ['low', 'high']) => ({model: name, efforts});

// 활성 프리셋 A와 기계 공통 자리의 claude·codex 값에는 강도가 없다. 프리셋 E는 강도가 있고, 프리셋 N은 강도 자리가 없는 agy다.
function settingsWith(claudeSpawn) {
  return {
    version: 1, revision: 5, activePreset: 'A', families: DEFAULT_FAMILIES, blocked: [],
    runners: {
      claude: {spawn: claudeSpawn, models: [model('claude-t-w'), model('claude-t-h'), model('claude-t-bare', [])]},
      codex: {spawn: 'codex --model {model} -c model_reasoning_effort="{effort}"', models: [model('gpt-t-r'), model('gpt-t-f')]},
      agy: {spawn: 'agy --model {model}', models: [model('gem-t-a', [])]},
    },
    presets: {
      A: {label: '강도 없음', roles: {
        worker: c('claude', 'claude-t-w'), 'worker-hard': c('claude', 'claude-t-h'), reviewer: c('codex', 'gpt-t-r'),
        conductor: c('claude', 'claude-t-bare'),
      }, fallback: {
        worker: [c('claude', 'claude-t-h'), c('codex', 'gpt-t-f', 'high')],
        'worker-hard': [c('claude', 'claude-t-w'), c('codex', 'gpt-t-f', 'low')],
      }},
      E: {label: '강도 있음', roles: {worker: c('claude', 'claude-t-w', 'high'), reviewer: c('codex', 'gpt-t-r', 'low')}},
      N: {label: '강도 자리 없음', roles: {worker: c('agy', 'gem-t-a')}},
      H: {label: '어려운 일 자리 없음', roles: {worker: c('claude', 'claude-t-w')}},
    },
    machine: {roles: {super: c('claude', 'claude-t-h'), watch: c('codex', 'gpt-t-r'), senior: [c('codex', 'gpt-t-r')]},
      fallback: {super: [c('claude', 'claude-t-w'), c('claude', 'claude-t-w', 'low')]}},
    extraReviewers: [c('claude', 'claude-t-h'), c('codex', 'gpt-t-r', 'high')],
    favorites: [c('claude', 'claude-t-w')],
  };
}

function rig(name, settings) {
  const home = homeWith(settings, 'kadan-empty-effort-');
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-empty-effort-repo-'));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  for (const runner of ['agy', 'claude', 'codex']) fs.writeFileSync(path.join(bin, runner), '#!/bin/sh\nexec sleep 60\n', {mode: 0o755});
  const socket = `kadan-effort-${name}-${process.pid}-${Date.now()}`;
  const env = {...process.env, PATH: `${bin}:${process.env.PATH}`, KADAN_HOME: home, KADAN_SOCKET: socket, KADAN_FLOOR: 'tmux',
    KADAN_WINDOW: 'none', KADAN_NOTIFY: 'off', KADAN_ALT_CHECK_MS: '0', KADAN_TRUST_TRIES: '1', KADAN_TRUST_INTERVAL_MS: '1'};
  delete env.TMUX;
  delete env.TMUX_PANE;
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], {env, cwd: repo, encoding: 'utf8', timeout: 20000});
  const start = (role, ...args) => run('start', role, '--hidden', '--no-prompt', ...args);
  const entry = role => readLedger(home).findLast(item => item.kind === 'start' && item.role === role && item.cmd);
  const alive = role => spawnSync('tmux', ['-L', socket, 'has-session', '-t', `=kadan-${role}`], {env}).status === 0;
  const cleanup = () => {
    console.log(`격리 소켓 kill-server: ${socket}`);
    spawnSync('tmux', ['-L', socket, 'kill-server'], {env});
  };
  return {home, run, start, entry, alive, cleanup};
}

test('F15 재현: 틀에 {effort}를 나중에 더하면 저장은 되고 경고가 나오며, 강도 없는 역할의 start는 종료 코드 2로 거절된다', {skip: !hasTmux}, () => {
  const r = rig('story', settingsWith(PLAIN));
  try {
    const saved = r.run('runners', 'runner', 'claude', '--spawn', WITH_EFFORT, '--revision', '5', '--reason', '강도 자리 추가');
    assert.equal(saved.status, 0, saved.stderr);
    assert.equal(JSON.parse(saved.stdout).runners.claude.spawn, WITH_EFFORT, '저장은 그대로 된다');
    const started = r.start('ee-작업자', '--profile', 'worker');
    assert.equal(started.status, 2, `빈 강도로 시작됐다: ${r.entry('ee-작업자')?.cmd}`);
    assert.equal(r.entry('ee-작업자'), undefined);
    assert.equal(r.alive('ee-작업자'), false);
    assert.equal(saved.stderr.split('\n').filter(line => line.startsWith('경고: ')).length, 1, '경고는 한 줄이다');
  } finally { r.cleanup(); }
});

test('거절 표: 틀에 {effort}가 있고 그 자리에 강도가 없으면 어느 자리로 띄워도 시작 전에 종료 코드 2다', {skip: !hasTmux}, () => {
  const r = rig('reject', settingsWith(WITH_EFFORT));
  const reason = ['--reason', '시험'];
  const rows = [
    ['w-작업자', ['--profile', 'worker'], /worker 설정값.*claude 실행기.*kadan runners set worker --runner claude --model claude-t-w --effort <강도>/],
    ['h-작업자', ['--profile', 'worker', '--difficulty', 'hard'], /worker-hard 설정값.*kadan runners set worker-hard --runner claude --model claude-t-h /],
    ['r-검수자', ['--profile', 'reviewer'], /reviewer 설정값.*codex 실행기.*kadan runners set reviewer --runner codex /],
    // 모델에 등록된 강도가 하나도 없으면 set이 거절하므로 모델 강도 등록을 먼저 안내한다.
    ['c-감독', ['--profile', 'conductor'], /conductor 설정값.*kadan runners model claude claude-t-bare --efforts <강도,…>.*kadan runners set conductor /],
    ['s-슈퍼감독', ['--profile', 'super'], /super 설정값.*kadan runners set super --runner claude --model claude-t-h /],
    ['wf-작업자', ['--profile', 'worker', '--fallback', '1', ...reason], /worker 폴백 1번.*kadan runners fallback worker --set/],
    ['hf-작업자', ['--profile', 'worker', '--difficulty', 'hard', '--fallback', '1', ...reason], /worker-hard 폴백 1번.*kadan runners fallback worker-hard --set/],
    ['sf-슈퍼감독', ['--profile', 'super', '--fallback', '1', ...reason], /super 폴백 1번.*kadan runners fallback super --set/],
    // 활성이 아닌 프리셋이면 고칠 명령에 --preset이 붙고, 어려운 일 자리가 비어 작업자 값으로 내려가면 작업자 자리를 말한다.
    ['p-작업자', ['--profile', 'worker', '--difficulty', 'hard', '--preset', 'H'], /worker 설정값.*kadan runners set worker --preset H --runner claude /],
  ];
  try {
    for (const [role, args, message] of rows) {
      const got = r.start(role, ...args);
      assert.equal(got.status, 2, `${role}: ${got.stderr}`);
      assert.match(got.stderr, /강도/, role);
      assert.match(got.stderr, message, role);
      assert.ok(got.stderr.trim().split('\n').length <= 2, `${role}: 한두 줄이다\n${got.stderr}`);
      assert.equal(r.entry(role), undefined, `${role}: 시작 기록이 없다`);
      assert.equal(r.alive(role), false, `${role}: 세션이 없다`);
    }
  } finally { r.cleanup(); }
});

test('그대로인 표: 강도가 있는 값·강도 자리가 없는 틀·직접 준 --cmd·강도가 있는 대체 후보는 지금처럼 뜬다', {skip: !hasTmux}, () => {
  const r = rig('keep', settingsWith(WITH_EFFORT));
  const reason = ['--reason', '시험'];
  const rows = [
    ['e-작업자', ['--profile', 'worker', '--preset', 'E'], /^claude --model claude-t-w --effort high/, 'settings'],
    ['n-작업자', ['--profile', 'worker', '--preset', 'N'], /^agy --model gem-t-a/, 'settings'],
    // 설정의 1순위 값에 강도가 비어 있어도 막지 않는다.
    ['m-작업자', ['--profile', 'worker', '--cmd', 'claude --model claude-t-w', ...reason], /^claude --model claude-t-w(?! --effort)/, 'override'],
    ['ms-슈퍼감독', ['--profile', 'super', '--cmd', 'claude --model claude-t-w', ...reason], /^claude --model claude-t-w(?! --effort)/, 'override'],
    ['f-작업자', ['--profile', 'worker', '--fallback', '2', ...reason], /^codex .*--model gpt-t-f .*model_reasoning_effort="high"/, 'fallback'],
    ['fh-작업자', ['--profile', 'worker', '--difficulty', 'hard', '--fallback', '2', ...reason], /^codex .*--model gpt-t-f .*="low"/, 'fallback'],
    ['fs-슈퍼감독', ['--profile', 'super', '--fallback', '2', ...reason], /^claude --model claude-t-w --effort low/, 'fallback'],
  ];
  try {
    for (const [role, args, cmd, source] of rows) {
      const got = r.start(role, ...args);
      assert.equal(got.status, 0, `${role}: ${got.stderr}`);
      assert.match(r.entry(role).cmd, cmd, role);
      assert.equal(r.entry(role).launchSource, source, role);
      assert.equal(r.alive(role), true, role);
    }
  } finally { r.cleanup(); }
});

test('조회 경로: 강도 빈 자리가 있어도 show·대체 후보·추가 검수자·대시보드·옛 화면이 깨지지 않는다', () => {
  const home = homeWith(settingsWith(WITH_EFFORT), 'kadan-empty-effort-view-');
  const settings = readSettings(home), shown = runnersCommand(['show'], {}, {home});
  assert.equal(shown.revision, 5, '고칠 때 필요한 revision을 읽을 수 있다');
  for (const role of ['worker', 'reviewer', 'conductor', 'super', 'worker-hard']) assert.match(shown.launch[role], /--model /, role);
  assert.match(fallbackCommands(settings).worker[1], /gpt-t-f/);
  assert.equal(extraReviewerCommands(settings).length, 2);
  const data = runnersData({home, entries: []}, new URL('http://127.0.0.1/'), {});
  assert.equal(data.commands.worker, shown.launch.worker);
  assert.match(data.commands.super, /--model claude-t-h/);
  assert.match(renderRunnerSettings({home, entries: [], token: 't'}), /claude-t-w/);
});

test('runners runner 경고: 강도가 빈 자리만 한 줄로 알리고 저장·원장에 남는다', () => {
  const save = (settings, fields) => {
    const home = homeWith(settings, 'kadan-empty-effort-warn-'), events = [];
    const next = setRunner(home, {...fields, revision: 5, by: 'kyle', reason: '시험', record: entry => events.push(entry)});
    assert.equal(readSettings(home).revision, 6, '저장된다');
    assert.equal('warnings' in readSettings(home), false, '경고는 설정 파일에 적지 않는다');
    assert.deepEqual(events[0].warnings, next.warnings, '원장 사건에도 같은 경고다');
    return next.warnings;
  };
  const warnings = save(settingsWith(PLAIN), {runner: 'claude', spawn: WITH_EFFORT});
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0], /\n/);
  // 프리셋(활성이 아닌 것도)·기계 공통·대체 후보·추가 검수자를 모두 적는다.
  for (const slot of ['프리셋 A worker 값', '프리셋 A worker-hard 값', '프리셋 A conductor 값', '프리셋 A worker 대체 후보 1번',
    '프리셋 A worker-hard 대체 후보 1번', '프리셋 H worker 값', '기계 공통 super 값', '기계 공통 super 대체 후보 1번', '추가 검수자 1번'])
    assert.ok(warnings[0].includes(slot), `${slot}: ${warnings[0]}`);
  // 강도가 있는 자리, 다른 실행기의 자리, 발령에 쓰지 않는 즐겨찾기는 적지 않는다.
  assert.doesNotMatch(warnings[0], /프리셋 E|프리셋 N|reviewer 값|대체 후보 2번|추가 검수자 2번|즐겨찾기/);

  // 강도 자리가 없는 틀로 바꾸면 경고가 없다.
  assert.equal(save(settingsWith(WITH_EFFORT), {runner: 'claude', spawn: 'claude --verbose --model {model}'}), undefined);
  // 아무도 쓰지 않는 새 실행기도 경고가 없다.
  assert.equal(save(settingsWith(PLAIN), {runner: 'devin', spawn: 'devin --model {model} --effort {effort}'}), undefined);
  // 감시 AI·시니어는 강도가 비면 max로 부르므로(틀을 쓰지 않는다) 적지 않는다.
  const codex = save(settingsWith(PLAIN), {runner: 'codex', spawn: 'codex --model {model} --effort {effort}'});
  assert.match(codex[0], /프리셋 A reviewer 값/);
  assert.doesNotMatch(codex[0], /watch|senior/);
  // machine 칸이 있는 파일의 프리셋에 남은 옛 슈퍼감독 값은 쓰이지 않으므로 적지 않는다.
  const leftover = settingsWith(PLAIN);
  leftover.presets.E.roles.super = c('claude', 'claude-t-w');
  assert.doesNotMatch(save(leftover, {runner: 'claude', spawn: WITH_EFFORT})[0], /프리셋 E/);
  // 설명 AI는 spawn이 아니라 exec 틀로 부르므로 exec 틀의 강도 자리만 본다.
  const explain = settingsWith(PLAIN);
  explain.machine.roles.explain = c('claude', 'claude-t-bare');
  const byExec = save(explain, {runner: 'claude', table: {exec: 'claude -p --model {model} --effort {effort}'}});
  assert.match(byExec[0], /기계 공통 explain 값/);
  assert.doesNotMatch(byExec[0], /worker/, 'spawn 틀에는 강도 자리가 없다');
  assert.doesNotMatch(save(explain, {runner: 'claude', spawn: WITH_EFFORT})[0], /explain/);
});
