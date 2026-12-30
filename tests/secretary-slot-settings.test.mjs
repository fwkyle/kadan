// 실행 모델 설정의 비서 자리(roles.secretary): 저장·보기·내보내기·대시보드 응답·화면 저장.
// 다시 열 때의 동작은 tests/secretary-runner-setting.test.mjs가 본다. 모델 이름은 모두 가짜다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createWallServer} from '../src/wall.mjs';
import {DEFAULT_FAMILIES, OPTIONAL_ROLES, PROFILE_ROLES, SETTINGS_ROLES, launchFor, readSettings, secretaryRunnerProblem,
  secretaryRunners} from '../src/runner-settings.mjs';
import {runnersData} from '../src/dashboard/settings.mjs';
import {RUNNER_ROLE_LABELS} from '../src/runner-settings-wall.mjs';
import {secretaryCommandFromSettings, secretaryCommandLabel} from '../src/secretary-settings.mjs';
import {rebuildResumeCommand} from '../src/runner-table.mjs';
import {replaceModelOptions} from '../src/codex-option-merge.mjs';
import {readLedger} from '../src/ledger.mjs';
import {TABLE} from './helpers/runner-table.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const SOL = {runner: 'codex', model: 'gpt-6-sol', effort: 'medium'};

function makeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-secretary-slot-'));
  fs.writeFileSync(path.join(home, 'runner-settings.json'), JSON.stringify({version: 1, revision: 1, activePreset: 'A',
    families: DEFAULT_FAMILIES, blocked: [],
    runners: {
      codex: {spawn: 'codex --model {model} -c model_reasoning_effort="{effort}"',
        models: ['gpt-6-luna', 'gpt-6-sol'].map(model => ({model, efforts: ['medium', 'high']}))},
      devin: {spawn: 'devin --model {model}', models: [{model: 'swe-test', efforts: []}]},
    },
    presets: {A: {label: '시험', roles: {worker: {runner: 'codex', model: 'gpt-6-luna', effort: 'high'}}}}}));
  return home;
}

// 실행기 표(resume·conversation 칸)가 채워진 홈: codex·claude·agy는 두 칸이 다 있고, omo는 conversation이, devin은 conversation이 없다.
const TABLE_MODELS = {
  codex: [{model: 'gpt-6-sol', efforts: ['medium', 'high']}],
  claude: [{model: 'claude-test', efforts: ['low', 'high']}, {model: 'claude-plain', efforts: []}],
  agy: [{model: 'gemini-test-high', efforts: []}],
  omo: [{model: 'omo-test', efforts: ['low']}],
  devin: [{model: 'swe-test', efforts: []}],
};
function makeTableHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-secretary-slot-table-'));
  fs.writeFileSync(path.join(home, 'runner-settings.json'), JSON.stringify({version: 1, revision: 1, activePreset: 'A',
    families: DEFAULT_FAMILIES, blocked: [],
    runners: Object.fromEntries(Object.entries(TABLE).map(([name, spec]) => [name, {...spec, models: TABLE_MODELS[name]}])),
    presets: {A: {label: '시험', roles: {worker: {runner: 'codex', model: 'gpt-6-sol', effort: 'high'}}}}}));
  return home;
}
const CLAUDE_SLOT = {runner: 'claude', model: 'claude-test', effort: 'low'};
const AGY_SLOT = {runner: 'agy', model: 'gemini-test-high'};

function runner(home) {
  const env = {...process.env, KADAN_HOME: home, KADAN_ROLE: '시험-슈퍼'};
  delete env.KADAN_LITE_HOME;
  const run = (...args) => spawnSync(process.execPath, [cli, 'runners', ...args], {env, encoding: 'utf8', timeout: 15000});
  const ok = (...args) => { const p = run(...args); assert.equal(p.status, 0, p.stderr); return p.stdout; };
  return {run, ok, show: () => JSON.parse(ok('show'))};
}

test('비서는 설정의 자리이지만 start --profile 대상도 기본 채우기 대상도 아니다', () => {
  assert.ok(SETTINGS_ROLES.includes('secretary'));
  assert.deepEqual(OPTIONAL_ROLES, ['worker-hard', 'secretary']);
  assert.equal(Object.hasOwn(PROFILE_ROLES, 'secretary'), false);
  assert.equal(RUNNER_ROLE_LABELS.secretary, '비서');
  assert.equal(Object.keys(RUNNER_ROLE_LABELS).at(-1), 'secretary', '표의 맨 아래 줄');
  const home = makeHome();
  runner(home).ok('set', 'secretary', '--runner', 'codex', '--model', 'gpt-6-sol', '--effort', 'medium', '--revision', '1', '--reason', '시험');
  assert.equal(launchFor(readSettings(home), 'secretary'), null, '띄우는 명령은 만들지 않는다');
});

test('kadan runners set secretary: 저장하면 show·내보내기·대시보드 응답에 보이고, 비우면 사라진다', () => {
  const home = makeHome(), r = runner(home);
  const url = new URL('http://local/api/dashboard/runners');
  const before = r.show();
  assert.equal('secretary' in before.roles, false);
  assert.equal(before.launch.secretary, '비어 있음 — 저장된 명령 그대로 다시 연다');
  const empty = runnersData({home, entries: []}, url, {});
  assert.equal(empty.roles.secretary, '비서');
  assert.equal(empty.commands.secretary, '비어 있음 — 저장된 명령 그대로 다시 연다');
  // 기존 칸(runner)은 그대로 두고 고를 수 있는 목록(runners)만 더했다. 이 홈의 표에는 resume·conversation 칸이 없어 codex뿐이다.
  assert.deepEqual(empty.secretary, {runner: 'codex', runners: ['codex']});

  r.ok('set', 'secretary', '--runner', 'codex', '--model', 'gpt-6-sol', '--effort', 'medium', '--revision', '1', '--reason', '비서 모델');
  const shown = r.show();
  assert.deepEqual(shown.roles.secretary, SOL);
  assert.match(shown.launch.secretary, /--model gpt-6-sol -c model_reasoning_effort="medium"$/);
  assert.equal(shown.launch.worker, before.launch.worker, '다른 역할의 명령은 그대로다');
  const filled = runnersData({home, entries: readLedger(home)}, url, {});
  assert.deepEqual(filled.settings.presets.A.roles.secretary, SOL);
  assert.equal(filled.commands.secretary, shown.launch.secretary);
  const exported = JSON.parse(r.ok('export', 'A'));
  assert.deepEqual(exported.preset.roles.secretary, SOL);
  const event = readLedger(home).findLast(e => e.kind === 'runner-settings');
  assert.deepEqual([event.action, event.role, event.before, event.after], ['set', 'secretary', null, SOL]);

  r.ok('set', 'secretary', '--clear', '--revision', '2', '--reason', '비움');
  const cleared = r.show();
  assert.equal('secretary' in cleared.roles, false);
  assert.equal(cleared.launch.secretary, before.launch.secretary);
  assert.equal(runnersData({home, entries: []}, url, {}).commands.secretary, empty.commands.secretary);
  assert.equal('secretary' in JSON.parse(r.ok('export', 'A')).preset.roles, false);
  assert.match(r.run('set', 'secretary', '--clear', '--revision', '3', '--reason', '또 비움').stderr, /바뀐 것 없음/);
});

test('비서 자리는 실행기 표에 resume·conversation 칸이 있는 실행기를 받는다(claude·agy 저장, 칸 없는 실행기는 이유와 함께 거절)', () => {
  const home = makeTableHome(), r = runner(home);
  const url = new URL('http://local/api/dashboard/runners');
  assert.deepEqual(runnersData({home, entries: []}, url, {}).secretary, {runner: 'codex', runners: ['codex', 'claude', 'agy']});
  // 강도 자리가 있는 틀(claude)은 강도까지, 강도 자리가 없는 틀(agy — 강도가 모델 이름에 든다)은 모델만 저장된다.
  r.ok('set', 'secretary', '--runner', 'claude', '--model', 'claude-test', '--effort', 'low', '--revision', '1', '--reason', '비서 claude');
  assert.deepEqual(r.show().roles.secretary, CLAUDE_SLOT);
  assert.match(r.show().launch.secretary, /^비서가 claude일 때 다시 열면.*모델 claude-test · 강도 low — 비서의 실행기가 claude가 아니면 쓰지 않는다$/);
  r.ok('set', 'secretary', '--runner', 'agy', '--model', 'gemini-test-high', '--revision', '2', '--reason', '비서 agy');
  assert.deepEqual(r.show().roles.secretary, AGY_SLOT);
  assert.match(r.show().launch.secretary, /^비서가 agy일 때 다시 열면.*모델 gemini-test-high — 비서의 실행기가 agy가 아니면 쓰지 않는다$/);
  assert.deepEqual(runnersData({home, entries: readLedger(home)}, url, {}).settings.presets.A.roles.secretary, AGY_SLOT);
  assert.deepEqual(JSON.parse(r.ok('export', 'A')).preset.roles.secretary, AGY_SLOT);
  const refused = (pattern, ...args) => {
    const p = r.run(...args);
    assert.notEqual(p.status, 0); assert.match(p.stderr, pattern);
  };
  // 칸이 없는 실행기: omo는 conversation이, devin도 conversation이 없다. 이유와 고를 수 있는 실행기를 함께 알린다.
  refused(/같은 대화로 다시 열 수 있는 실행기만 고를 수 있다: omo — 실행기 표\(runners\.omo\)에 resume 틀과 conversation 방식이 둘 다 있어야 한다\(지금 고를 수 있는 실행기: codex, claude, agy\)/,
    'set', 'secretary', '--runner', 'omo', '--model', 'omo-test', '--effort', 'low', '--revision', '3', '--reason', '시험');
  refused(/같은 대화로 다시 열 수 있는 실행기만 고를 수 있다: devin/,
    'set', 'secretary', '--runner', 'devin', '--model', 'swe-test', '--revision', '3', '--reason', '시험');
  // 저장 단계의 다른 검사는 그대로다: agy는 강도를 받지 않고, claude는 지원하는 강도만 받는다. 대체 후보는 어떤 실행기도 둘 수 없다.
  refused(/agy은 강도를 받지 않는다/, 'set', 'secretary', '--runner', 'agy', '--model', 'gemini-test-high', '--effort', 'high', '--revision', '3', '--reason', '시험');
  refused(/지원하지 않는 강도/, 'set', 'secretary', '--runner', 'claude', '--model', 'claude-test', '--effort', 'max', '--revision', '3', '--reason', '시험');
  // 강도 자리가 있는 틀(claude)은 강도를 꼭 골라야 하고, 강도 목록이 빈 모델은 둘 수 없다(다른 역할과 같은 저장 검사).
  refused(/지원하지 않는 강도/, 'set', 'secretary', '--runner', 'claude', '--model', 'claude-test', '--revision', '3', '--reason', '시험');
  refused(/지원하지 않는 강도/, 'set', 'secretary', '--runner', 'claude', '--model', 'claude-plain', '--revision', '3', '--reason', '시험');
  refused(/비서는 대체 후보가 없다/, 'fallback', 'secretary', '--set', 'agy:gemini-test-high', '--revision', '3', '--reason', '시험');
  refused(/비서는 대체 후보가 없다/, 'fallback', 'secretary', '--set', 'claude:claude-test:low', '--revision', '3', '--reason', '시험');
  assert.equal(readSettings(home).revision, 3, '거절은 설정을 바꾸지 않는다');
});

test('비서 자리: 표에 resume·conversation 칸이 없는 설치에서도 codex는 받고, 다른 실행기·대체 후보·지원하지 않는 강도는 거절한다', () => {
  const home = makeHome(), r = runner(home);
  const refused = (pattern, ...args) => {
    const p = r.run(...args);
    assert.notEqual(p.status, 0); assert.match(p.stderr, pattern);
  };
  refused(/같은 대화로 다시 열 수 있는 실행기만 고를 수 있다: devin .*지금 고를 수 있는 실행기: codex\)/,
    'set', 'secretary', '--runner', 'devin', '--model', 'swe-test', '--revision', '1', '--reason', '시험');
  refused(/지원하지 않는 강도/, 'set', 'secretary', '--runner', 'codex', '--model', 'gpt-6-sol', '--effort', 'xhigh', '--revision', '1', '--reason', '시험');
  refused(/고를 수 없는 모델/, 'set', 'secretary', '--runner', 'codex', '--model', 'gpt-nowhere', '--effort', 'high', '--revision', '1', '--reason', '시험');
  refused(/비서는 대체 후보가 없다/, 'fallback', 'secretary', '--set', 'codex:gpt-6-sol:medium', '--revision', '1', '--reason', '시험');
  assert.equal(readSettings(home).revision, 1, '거절은 설정을 바꾸지 않는다');
  assert.equal(readLedger(home).length, 0);
});

test('화면 저장(프리셋 통째): 비서 자리를 넣고 빼며, 다른 실행기·대체 후보는 거절한다', async () => {
  const home = makeHome();
  const server = createWallServer(() => ({center: null, entries: readLedger(home), tree: [], ledgerLines: 0,
    collectedAt: new Date()}), {home, cacheSec: 0});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const token = (await (await fetch(base)).text()).match(/name="token" value="([a-f0-9]+)"/)[1];
    const post = (preset, revision) => fetch(base + '/runners/preset-save', {method: 'POST',
      headers: {'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', origin: base},
      body: new URLSearchParams({token, preset: 'A', value: JSON.stringify(preset), revision: String(revision), reason: '화면 저장'})});
    const saved = structuredClone(readSettings(home).presets.A);
    const withSlot = {...saved, roles: {...saved.roles, secretary: SOL}};
    assert.equal((await post({...withSlot, roles: {...saved.roles, secretary: {runner: 'devin', model: 'swe-test'}}}, 1)).status, 409);
    assert.equal((await post({...withSlot, fallback: {secretary: [SOL]}}, 1)).status, 409);
    assert.equal(readSettings(home).revision, 1);
    assert.equal((await post(withSlot, 1)).status, 200);
    assert.deepEqual(readSettings(home).presets.A.roles.secretary, SOL);
    assert.equal((await post(saved, 2)).status, 200);
    assert.equal('secretary' in readSettings(home).presets.A.roles, false);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('화면 저장(프리셋 통째): claude·agy 비서 자리는 저장되고, 칸 없는 실행기와 대체 후보는 거절한다', async () => {
  const home = makeTableHome();
  const server = createWallServer(() => ({center: null, entries: readLedger(home), tree: [], ledgerLines: 0,
    collectedAt: new Date()}), {home, cacheSec: 0});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const token = (await (await fetch(base)).text()).match(/name="token" value="([a-f0-9]+)"/)[1];
    const post = (preset, revision) => fetch(base + '/runners/preset-save', {method: 'POST',
      headers: {'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', origin: base},
      body: new URLSearchParams({token, preset: 'A', value: JSON.stringify(preset), revision: String(revision), reason: '화면 저장'})});
    const saved = structuredClone(readSettings(home).presets.A);
    const withSlot = secretary => ({...saved, roles: {...saved.roles, secretary}});
    assert.equal((await post(withSlot({runner: 'omo', model: 'omo-test', effort: 'low'}), 1)).status, 409);
    assert.equal((await post({...withSlot(AGY_SLOT), fallback: {secretary: [AGY_SLOT]}}, 1)).status, 409);
    assert.equal(readSettings(home).revision, 1);
    assert.equal((await post(withSlot(AGY_SLOT), 1)).status, 200);
    assert.deepEqual(readSettings(home).presets.A.roles.secretary, AGY_SLOT);
    assert.equal((await post(withSlot(CLAUDE_SLOT), 2)).status, 200);
    assert.deepEqual(readSettings(home).presets.A.roles.secretary, CLAUDE_SLOT);
    // 대시보드 응답: 기존 칸은 그대로이고 고를 수 있는 목록 칸이 더해졌다.
    const data = await (await fetch(base + '/api/dashboard/runners')).json();
    assert.deepEqual(data.secretary, {runner: 'codex', runners: ['codex', 'claude', 'agy']});
    assert.match(data.commands.secretary, /^비서가 claude일 때 다시 열면/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

// 검수 재현(2026-12-02, PR #516 중요 1건): 표의 두 칸(resume·conversation)을 채워도 카단이 그 실행기의 대화 옵션을 읽지 못하면
// (omo의 --session) 실제 복원 경로가 늘 거절한다. 그런 실행기는 저장도 선택 목록도 받지 않아야 한다 — 판정은 실제 복원 경로의 함수다.
// devin은 대조다: 같은 칸을 채우면 대화 옵션(--resume)을 읽을 수 있어 받는다(이름 목록이 아니라 판독으로 정한다는 근거).
const PID_JSON = {kind: 'pid-json', path: '~/test-sessions/{pid}.json', field: 'sessionId'};
const PROBE_ID = '0197aaaa-1111-4222-8333-444455556666';
test('검수 재현: 두 칸을 채웠지만 복원 명령을 같은 대화로 읽을 수 없는 실행기(omo)는 저장·선택 목록 모두 받지 않는다', async () => {
  const home = makeTableHome(), r = runner(home);
  const table = JSON.stringify({conversation: PID_JSON});
  // 실행기 표에 칸을 채우는 것 자체는 그대로 된다(일반 설정 명령).
  r.ok('runner', 'omo', '--table', table, '--revision', '1', '--reason', 'omo 대화 찾기 칸');
  r.ok('runner', 'devin', '--table', table, '--revision', '2', '--reason', 'devin 대화 찾기 칸');
  const settings = readSettings(home);
  assert.deepEqual(settings.runners.omo.conversation, PID_JSON);
  // 판정의 근거: 실제 복원 경로의 조립 함수가 omo 명령을 같은 대화로 읽지 못하고, devin·agy·claude는 읽는다.
  const startOf = (name, effort) => settings.runners[name].spawn.replace('{model}', 'm-test').replace('{effort}', effort);
  assert.throws(() => rebuildResumeCommand(settings, 'omo', startOf('omo', 'low'), PROBE_ID), /현재 대화로 읽히지 않는다/);
  for (const [name, flag] of [['devin', '--resume'], ['agy', '--conversation'], ['claude', '--resume']]) {
    assert.match(rebuildResumeCommand(settings, name, startOf(name, 'low'), PROBE_ID), new RegExp(`${flag} ${PROBE_ID}$`), name);
  }
  // 저장: omo는 이유와 함께 거절, 정상 실행기(codex·claude·agy)와 대조 실행기(devin)는 저장된다.
  const refused = r.run('set', 'secretary', '--runner', 'omo', '--model', 'omo-test', '--effort', 'low', '--revision', '3', '--reason', '시험');
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /같은 대화로 다시 열 수 있는 실행기만 고를 수 있다: omo — 실행기 표\(runners\.omo\)의 틀로 만든 명령을 카단이 같은 대화로 다시 읽지 못한다/);
  assert.match(refused.stderr, /지금 고를 수 있는 실행기: codex, claude, agy, devin\)/);
  assert.equal(readSettings(home).revision, 3, '거절은 설정을 바꾸지 않는다');
  assert.equal(readSettings(home).presets.A.roles.secretary, undefined);
  let revision = 3;
  for (const args of [['codex', '--model', 'gpt-6-sol', '--effort', 'medium'], ['claude', '--model', 'claude-test', '--effort', 'low'],
    ['agy', '--model', 'gemini-test-high'], ['devin', '--model', 'swe-test']]) {
    r.ok('set', 'secretary', '--runner', ...args, '--revision', String(revision), '--reason', '대조');
    revision += 1;
    assert.equal(readSettings(home).presets.A.roles.secretary.runner, args[0]);
  }
  // 선택 목록(대시보드 응답)도 같은 판정이다: omo는 빠지고 devin은 들어간다.
  const now = readSettings(home);
  assert.deepEqual(secretaryRunners(now), ['codex', 'claude', 'agy', 'devin']);
  assert.match(secretaryRunnerProblem(now, 'omo'), /같은 대화로 다시 읽지 못한다/);
  for (const name of ['codex', 'claude', 'agy', 'devin']) assert.equal(secretaryRunnerProblem(now, name), null, name);
  const url = new URL('http://local/api/dashboard/runners');
  assert.deepEqual(runnersData({home, entries: readLedger(home)}, url, {}).secretary,
    {runner: 'codex', runners: ['codex', 'claude', 'agy', 'devin']});
  // 화면의 프리셋 저장 길도 omo 자리를 거절한다.
  const server = createWallServer(() => ({center: null, entries: readLedger(home), tree: [], ledgerLines: 0,
    collectedAt: new Date()}), {home, cacheSec: 0});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const token = (await (await fetch(base)).text()).match(/name="token" value="([a-f0-9]+)"/)[1];
    const saved = structuredClone(now.presets.A);
    const post = secretary => fetch(base + '/runners/preset-save', {method: 'POST',
      headers: {'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', origin: base},
      body: new URLSearchParams({token, preset: 'A', value: JSON.stringify({...saved, roles: {...saved.roles, secretary}}),
        revision: String(now.revision), reason: '화면 저장'})});
    const response = await post({runner: 'omo', model: 'omo-test', effort: 'low'});
    assert.equal(response.status, 409);
    assert.match(await response.text(), /같은 대화로 다시 읽지 못한다/);
    assert.equal(readSettings(home).revision, now.revision);
  } finally { await new Promise(resolve => server.close(resolve)); }
  // 이 판정 전에 저장됐거나 손으로 고친 파일에 omo 자리가 남아 있어도, omo 비서를 다시 열 때 그 값은 쓰지 않고 저장된 명령 그대로 연다.
  const stale = structuredClone(now);
  stale.presets.A.roles.secretary = {runner: 'omo', model: 'omo-test', effort: 'low'};
  const command = `omo --model omo-old --thinking low --no-recommended-models --session ${PROBE_ID}`;
  const result = secretaryCommandFromSettings({home, command, read: () => stale});
  assert.deepEqual([result.command, result.skipped, result.applied], [command, 'choice-rejected', null]);
});

test('자격 판정은 글자 계산뿐이다: 설정 값만 받고 파일을 읽지 않으며, 틀이 깨져 있어도 던지지 않고 이유를 돌려준다', t => {
  const settings = readSettings(makeTableHome());
  const readFileSync = fs.readFileSync, existsSync = fs.existsSync;
  let touched = 0;
  fs.readFileSync = (...args) => { touched += 1; return readFileSync(...args); };
  fs.existsSync = (...args) => { touched += 1; return existsSync(...args); };
  t.after(() => { fs.readFileSync = readFileSync; fs.existsSync = existsSync; });
  assert.deepEqual(secretaryRunners(settings), ['codex', 'claude', 'agy']);
  const broken = structuredClone(settings);
  broken.runners.agy.resume = 'agy --other {model} --conversation {conversation}'; // spawn 틀 뒤에 붙인 모양이 아니다
  broken.runners.claude.spawn = 'claude --model "{model} --effort {effort}'; // 닫히지 않은 따옴표
  broken.runners.devin.conversation = PID_JSON;
  broken.runners.devin.spawn = 'my-wrapper --model {model}'; // 등록 실행기로 읽히지 않는 시작 명령
  broken.runners.devin.resume = 'my-wrapper --model {model} --resume {conversation}';
  assert.deepEqual(secretaryRunners(broken), ['codex']);
  for (const name of ['claude', 'agy', 'devin']) assert.equal(typeof secretaryRunnerProblem(broken, name), 'string', name);
  assert.match(secretaryRunnerProblem(broken, 'devin'), /이 실행기와 모델을 읽을 수 없다/);
  assert.equal(secretaryRunnerProblem(broken, 'nope'), '실행기 표에 nope가 없다');
  assert.equal(secretaryRunnerProblem(null, 'codex'), '실행기 표에 codex가 없다');
  assert.equal(touched, 0);
});

test('한 줄 설명: 비어 있으면 없고, codex는 지금까지와 같은 글, 그 밖의 실행기는 같은 실행기일 때만 쓴다고 말한다', () => {
  assert.equal(secretaryCommandLabel(undefined), null);
  assert.match(secretaryCommandLabel(SOL), /--model gpt-6-sol -c model_reasoning_effort="medium"$/);
  assert.match(secretaryCommandLabel({runner: 'codex', model: 'gpt-6-sol'}), /--model gpt-6-sol$/);
  assert.equal(secretaryCommandLabel(SOL),
    '비서를 다시 열 때(restart·up 복원·로티 탭 복원) 저장된 명령의 모델·강도만 바꾼다: --model gpt-6-sol -c model_reasoning_effort="medium"');
  assert.equal(secretaryCommandLabel(AGY_SLOT), '비서가 agy일 때 다시 열면(restart·up 복원) 저장된 명령의 모델·강도 자리 값만 바꾼다: '
    + '모델 gemini-test-high — 비서의 실행기가 agy가 아니면 쓰지 않는다');
  assert.doesNotMatch(secretaryCommandLabel(CLAUDE_SLOT), /model_reasoning_effort|로티/);
});

// 모델·강도 두 값만 바꾸는 함수. 키 판정은 중복 걷기(dedupe)와 같다.
test('replaceModelOptions: 값만 바꾸고 다른 낱말·순서·`--` 뒤는 그대로 둔다', () => {
  const to = {model: 'new', effort: 'medium'};
  const cases = [
    [['--model', 'old', '-c', 'model_reasoning_effort="high"', '--flag'], ['--model', 'new', '-c', 'model_reasoning_effort="medium"', '--flag']],
    [['-m', 'old', '--config', 'model_reasoning_effort=high'], ['-m', 'new', '--config', 'model_reasoning_effort="medium"']],
    [['--model=old', '--config=model_reasoning_effort=high', '-c', 'approval_policy="never"'],
      ['--model=new', '--config=model_reasoning_effort="medium"', '-c', 'approval_policy="never"']],
    // 옵션이 없으면 `--` 앞 끝에 한 번만 넣는다.
    [['--flag', '--', '--model', 'prompt'], ['--flag', '--model', 'new', '-c', 'model_reasoning_effort="medium"', '--', '--model', 'prompt']],
  ];
  for (const [from, expected] of cases) {
    const result = replaceModelOptions(from, to);
    assert.deepEqual(result.args, expected);
    assert.equal(result.changed, true);
    // 다시 넣어도 더 바뀌지 않는다(한 벌).
    const again = replaceModelOptions(result.args, to);
    assert.equal(again.changed, false);
    assert.deepEqual(again.args, expected);
    assert.deepEqual(again.rest, result.rest, '두 값 말고는 그대로다');
  }
  const kept = replaceModelOptions(['--model', 'old', '-c', 'model_reasoning_effort="high"'], {model: 'new'});
  assert.deepEqual(kept.args, ['--model', 'new', '-c', 'model_reasoning_effort="high"'], '강도 값이 없으면 강도는 그대로');
  assert.deepEqual(kept.previous, {model: 'old', effort: 'high'});
  const same = replaceModelOptions(['--model', 'new', '-c', 'model_reasoning_effort=medium'], to);
  assert.equal(same.changed, false, '따옴표만 다른 같은 강도는 바꾸지 않는다');
  assert.deepEqual(same.args, ['--model', 'new', '-c', 'model_reasoning_effort=medium']);
});

test('replaceModelOptions: 자리를 하나로 읽지 못하면 바꾸지 않는다(null)', () => {
  const to = {model: 'new', effort: 'medium'};
  for (const args of [
    ['--model', 'a', '--model', 'b'],
    ['--model', 'a', '-m', 'b'],
    ['-c', 'model_reasoning_effort=low', '--config', 'model_reasoning_effort=high'],
    ['-mold'],
    ['-cmodel_reasoning_effort=high'],
    ['-c', 'model="old"'],
    ['--model'],
    ['-c', 'model_reasoning_effort'],
  ]) assert.equal(replaceModelOptions(args, to), null, JSON.stringify(args));
});
