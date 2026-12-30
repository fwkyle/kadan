// `kadan runners block`이 저장한 뒤, 막은 범위 안에서 그 모델을 쓰는 자리를 표준 오류로 알린다(TODO-945).
// 전에는 다음 `kadan start`가 거절될 때까지 몰랐다. 표준 출력 JSON·저장 결과·종료 코드는 그대로다.
// 실물 CLI를 격리 홈에서 부른다. 모델 이름은 모두 가짜다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readLedger} from '../src/ledger.mjs';
import {findBlocked, readSettings} from '../src/runner-settings.mjs';
import {asHome, asSettings, c} from './helpers/start-as-fixture.mjs';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const OPUS = 'claude-t-opus', SONNET = 'claude-t-sonnet', GEM = 'gem-t-high';
const LAST = '이 자리로 새로 시작하면 거절된다';
const uses = (...slots) => slots.length ? [...slots.map(slot => `이 모델을 쓰는 자리: ${slot}`), LAST].map(line => `${line}\n`).join('') : '';

function block(settings, ...args) {
  const home = asHome(settings, 'kadan-block-uses-');
  const env = {...process.env, KADAN_HOME: home, KADAN_SOCKET: `kadan-block-uses-${process.pid}`, KADAN_FLOOR: 'tmux', KADAN_WINDOW: 'none', KADAN_NOTIFY: 'off'};
  for (const key of ['TMUX', 'TMUX_PANE', 'KADAN_ROLE']) delete env[key];
  const run = (...argv) => spawnSync(process.execPath, [CLI, ...argv], {env, encoding: 'utf8', timeout: 20000});
  const before = fs.readFileSync(path.join(home, 'runner-settings.json'), 'utf8');
  const result = run('runners', 'block', ...args, '--revision', '9', '--reason', '시험');
  return {home, run, result, before, after: () => fs.readFileSync(path.join(home, 'runner-settings.json'), 'utf8')};
}
// 차단 범위에 작업자·검수자 자리가 있으면 원래 나오던 "다시 띄울 세션" 줄이 우리 줄 뒤에 그대로 붙는다. 여기서는 그 줄을 떼고 본다.
const RELAUNCH = '다시 띄울 작업자·검수자 없음(살아 있는 세션·업무 짝 0개 확인)\n';
const guide = result => {
  assert.ok(result.stderr === '' || result.stderr.endsWith('\n'), result.stderr);
  return result.stderr.endsWith(RELAUNCH) ? result.stderr.slice(0, -RELAUNCH.length) : result.stderr;
};
// 저장은 전과 같다: 종료 0, 표준 출력은 저장된 설정 그대로의 JSON(+ 원래 있던 relaunchPreview 칸), 사건 하나.
function saved({home, result}, model, roles, label) {
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  const {relaunchPreview, ...printed} = JSON.parse(result.stdout);
  assert.deepEqual(printed, readSettings(home), `${label}: 표준 출력은 설정 JSON 그대로다`);
  assert.equal(result.stderr.includes(RELAUNCH), relaunchPreview !== undefined, `${label}: 다시 띄울 세션 안내는 전과 같다`);
  assert.deepEqual(readSettings(home).blocked.at(-1), {model, ...(roles ? {roles} : {}), reason: '시험'}, label);
  const events = readLedger(home).filter(entry => entry.kind === 'runner-settings');
  assert.deepEqual(events.map(entry => [entry.action, entry.after.model]), [['block', model]], label);
}

// 프리셋 셋에 설정값·폴백·시니어 목록이 있고, 어려운 일 작업자 자리도 채운 설정.
function settingsWithUses() {
  const settings = asSettings();
  const {B, P} = settings.presets;
  B.roles['worker-hard'] = c('claude', OPUS, 'high');
  B.roles.senior = [c('codex', 'gpt-t-sol', 'high'), c('agy', GEM)];
  B.fallback = {reviewer: [c('codex', 'gpt-t-astra', 'high'), c('agy', GEM)], 'worker-hard': [c('claude', SONNET, 'high'), c('claude', OPUS, 'low')]};
  P.fallback = {worker: [c('claude', SONNET, 'high'), c('claude', OPUS, 'high')]};
  return settings;
}

const TABLE = [
  ['모든 역할: 여러 프리셋의 설정값과 폴백', [OPUS], undefined,
    ['B conductor 설정값', 'B super 설정값', 'B worker-hard 설정값', 'B worker-hard 폴백 2번', 'P conductor 설정값', 'P worker 폴백 2번']],
  ['시니어 목록의 둘째도 설정값이다', [GEM], undefined, ['B senior 설정값', 'B reviewer 폴백 2번']],
  ['worker로 막으면 worker-hard 자리도 함께 막힌다', [SONNET, '--roles', 'worker'], ['worker'],
    ['B worker 설정값', 'B worker-hard 폴백 1번', 'P worker 폴백 1번']],
  ['worker-hard만 막으면 worker 자리는 적지 않는다', [SONNET, '--roles', 'worker-hard'], ['worker-hard'], ['B worker-hard 폴백 1번']],
  ['범위 밖 자리는 적지 않는다', [OPUS, '--roles', 'super,reviewer'], ['super', 'reviewer'], ['B super 설정값']],
  ['범위 안에 쓰는 자리가 없으면 아무 줄도 없다', [OPUS, '--roles', 'reviewer'], ['reviewer'], []],
  ['아무도 안 쓰는 모델', ['claude-t-fable'], undefined, []],
];
for (const [label, args, roles, slots] of TABLE) {
  test(`runners block: ${label}`, () => {
    const got = block(settingsWithUses(), ...args);
    saved(got, args[0], roles, label);
    assert.equal(guide(got.result), uses(...slots));
    // 적은 자리는 모두 시작 판정(findBlocked)에서도 막힌다.
    for (const slot of slots) assert.ok(findBlocked(readSettings(got.home), slot.split(' ')[1], args[0]), slot);
  });
}

// 기계 공통 칸이 있는 설정: 다섯 자리는 machine만 쓰이고, 프리셋에 남은 옛 값은 쓰이지 않는다.
function machineSettings() {
  const settings = settingsWithUses();
  settings.presets.B.fallback.super = [c('claude', OPUS, 'high')];
  settings.machine = {
    roles: {super: c('claude', SONNET, 'high'), watch: c('codex', 'gpt-t-sol', 'high'), senior: [c('codex', 'gpt-t-astra', 'high'), c('agy', GEM)]},
    fallback: {super: [c('claude', 'claude-t-fable', 'high'), c('claude', OPUS, 'high')], watch: [c('codex', 'gpt-t-astra', 'low')]},
  };
  return settings;
}
test('runners block: 기계 공통 자리는 machine으로 적고, 프리셋에 남은 옛 값은 적지 않는다', () => {
  for (const [args, roles, slots] of [
    [[OPUS], undefined, ['B conductor 설정값', 'B worker-hard 설정값', 'B worker-hard 폴백 2번', 'P conductor 설정값', 'P worker 폴백 2번', 'machine super 폴백 2번']],
    [[SONNET, '--roles', 'super'], ['super'], ['machine super 설정값']],
    [[OPUS, '--roles', 'super'], ['super'], ['machine super 폴백 2번']],
    [[GEM, '--roles', 'senior'], ['senior'], ['machine senior 설정값']],
    [['gpt-t-astra', '--roles', 'watch,senior'], ['watch', 'senior'], ['machine senior 설정값', 'machine watch 폴백 1번']],
  ]) {
    const got = block(machineSettings(), ...args);
    saved(got, args[0], roles, args.join(' '));
    assert.equal(guide(got.result), uses(...slots), args.join(' '));
  }
});

test('runners block: 전에 막아 둔 역할과 합쳐져도 이번 명령이 막은 범위의 자리만 적는다', () => {
  const settings = settingsWithUses();
  settings.blocked = [{model: OPUS, roles: ['conductor'], reason: '전에 막음'}];
  const got = block(settings, OPUS, '--roles', 'super');
  assert.equal(got.result.status, 0, got.result.stderr);
  assert.deepEqual(readSettings(got.home).blocked, [{model: OPUS, roles: ['conductor', 'super'], reason: '시험'}]);
  assert.equal(guide(got.result), uses('B super 설정값'));
});

test('runners block: 저장이 실패하면 쓰는 자리를 알리지 않는다', () => {
  for (const args of [[OPUS, '--roles', 'butler'], [OPUS, '--roles', ''], [OPUS, '남은값'], [OPUS, '--revision', '8']]) {
    const got = block(settingsWithUses(), ...args);
    assert.notEqual(got.result.status, 0, args.join(' '));
    assert.equal(got.result.stdout, '', args.join(' '));
    assert.doesNotMatch(got.result.stderr, /이 모델을 쓰는 자리|새로 시작하면/, args.join(' '));
    assert.equal(got.after(), got.before, args.join(' '));
  }
});

test('runners block이 알린 자리로 시작하면 실제로 거절된다', () => {
  const got = block(settingsWithUses(), OPUS);
  for (const args of [['--profile', 'conductor'], ['--profile', 'worker', '--difficulty', 'hard'],
    ['--profile', 'worker', '--preset', 'P', '--fallback', '2', '--reason', '시험']]) {
    const no = got.run('start', 'u-역할', '--hidden', '--no-prompt', ...args);
    assert.equal(no.status, 2, args.join(' '));
    assert.match(no.stderr, /정책으로 막은 모델: claude-t-opus/, args.join(' '));
  }
});
