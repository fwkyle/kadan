import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {assertSeniorCallable, blockModel, checkFamilies, findBlocked, initSettings, launchFor, lockedSettings, modelFamily, readSettings, setRole,
  setRunner, setRunnerModel, SETTINGS_ROLES, unblockModel} from '../src/runner-settings.mjs';
import {readLedger} from '../src/ledger.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const codexModels = [
  {slug:'xai/grok-4.7-build-fast', supported_reasoning_levels:['low','medium','high','xhigh'].map(effort=>({effort}))},
  {slug:'gpt-6-sol', supported_reasoning_levels:['low','medium','high'].map(effort=>({effort}))},
  {slug:'gpt-6-astra', supported_reasoning_levels:['low','medium'].map(effort=>({effort}))},
];
function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-runner-settings-'));
  fs.writeFileSync(path.join(home, 'agent-runners.json'), JSON.stringify({runners:[
    // 실제 agent-runners.json처럼 실행기 이름은 id에 둔다(2026-09-23 name만 읽어 실제 파일에서 실패한 사고).
    {id:'codex', spawn:'codex -p lite --model {model} -c model_reasoning_effort="{effort}"'},
    {id:'devin', spawn:'devin --model {model} --permission-mode dangerous'},
    {id:'claude-code', spawn:'claude --model {model} --effort {effort}'},
  ]}));
  const cache = path.join(home, 'models_cache.json');
  fs.writeFileSync(cache, JSON.stringify({models:codexModels}));
  const records = [];
  const record = e => records.push(e);
  const options = {readCodexModels: () => ({models:codexModels})};
  return {home, cache, records, record, options};
}
const initialize = f => initSettings(f.home, {by:'kyle', reason:'1단계 시작', record:f.record});

test('처음 만들기는 실행기 틀만 옮기고 역할 값은 비워 두며, 이유 없이는 만들지 않는다', () => {
  const f = fixture();
  assert.throws(() => initSettings(f.home, {by:'kyle', reason:' ', record:f.record}), /이유/);
  const value = initialize(f);
  assert.equal(value.revision, 1);
  assert.deepEqual(Object.keys(value.runners).sort(), ['claude', 'codex', 'devin']);
  assert.deepEqual(value.presets['기본'].roles, {});
  assert.throws(() => initialize(f), /이미 있다/);
  assert.equal(f.records.filter(e => e.kind === 'runner-settings' && e.action === 'init').length, 1);
});

test('저장소 예시 agent-runners.example.json으로 처음 만들면 성공하고 역할 값은 비어 있다', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-runner-example-'));
  const example = fileURLToPath(new URL('../skills/kadan-conductor/references/agent-runners.example.json', import.meta.url));
  fs.copyFileSync(example, path.join(home, 'agent-runners.json'));
  const value = initSettings(home, {by:'kyle', reason:'예시 시험', record: () => {}});
  assert.equal(value.version, 1);
  assert.deepEqual(Object.keys(value.runners).sort(), ['claude', 'codex']);
  assert.equal(value.activePreset, '기본');
  assert.equal(value.presets['기본'].label, '처음 시작용');
  assert.deepEqual(value.presets['기본'].roles, {});
  assert.equal(launchFor(value, 'worker'), null, '역할 값이 비어 있으면 실행 명령을 만들지 않는다');
  assert.doesNotMatch(JSON.stringify(value), /값싼 병렬판/);
});

test('역할 값은 목록의 모델·지원 강도만 받고, 바꾸기 전→후와 이유를 원장에 남긴다', () => {
  const f = fixture(); initialize(f);
  const set = (role, model, effort, revision, extra={}) => setRole(f.home, {role, runner:'codex', model, effort, revision, by:'kyle', reason:'kyle 결정', record:f.record, ...f.options, ...extra});
  assert.throws(() => set('worker', 'xai/grok-9', 'xhigh', 1), /고를 수 없는 모델/);
  assert.throws(() => set('reviewer', 'gpt-6-sol', 'xhigh', 1), /지원하지 않는 강도/);
  assert.throws(() => set('worker', 'xai/grok-4.7-build-fast', 'xhigh', 1, {reason:''}), /이유/);
  assert.throws(() => set('butler', 'gpt-6-sol', 'medium', 1), /역할은/);
  set('worker', 'xai/grok-4.7-build-fast', 'xhigh', 1);
  assert.throws(() => set('reviewer', 'gpt-6-sol', 'medium', 1), /설정이 바뀌었다/);
  set('reviewer', 'gpt-6-sol', 'medium', 2);
  const last = f.records.at(-1);
  assert.equal(last.action, 'set'); assert.equal(last.role, 'reviewer'); assert.equal(last.before, null);
  assert.deepEqual(last.after, {runner:'codex', model:'gpt-6-sol', effort:'medium'});
  assert.equal(readSettings(f.home).revision, 3);
});

test('작업자와 검수자가 같은 계열이면 저장하지 않는다, 모르는 계열끼리는 막지 않는다', () => {
  const f = fixture(); initialize(f);
  setRole(f.home, {role:'worker', runner:'codex', model:'gpt-6-astra', effort:'medium', revision:1, by:'kyle', reason:'시험', record:f.record, ...f.options});
  assert.throws(() => setRole(f.home, {role:'reviewer', runner:'codex', model:'gpt-6-sol', effort:'medium', revision:2, by:'kyle', reason:'시험', record:f.record, ...f.options}), /같은 계열\(gpt\)/);
  assert.equal(modelFamily('xai/grok-4.7-build-fast'), 'grok');
  assert.equal(modelFamily('mystery-model'), null);
  assert.doesNotThrow(() => checkFamilies({worker:{model:'a-model'}, reviewer:{model:'b-model'}}));
});

test('정책으로 막은 모델은 해당 역할에서 고를 수 없다', () => {
  const f = fixture(); initialize(f);
  const file = path.join(f.home, 'runner-settings.json');
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  value.blocked = [{model:'gpt-6-astra', roles:['reviewer'], reason:'astra는 검수자로 쓰지 않는다(2026-09-23 [kyle])'}];
  fs.writeFileSync(file, JSON.stringify(value));
  assert.throws(() => setRole(f.home, {role:'reviewer', runner:'codex', model:'gpt-6-astra', effort:'medium', revision:1, by:'kyle', reason:'시험', record:f.record, ...f.options}), /정책으로 막은/);
  assert.doesNotThrow(() => setRole(f.home, {role:'worker', runner:'codex', model:'gpt-6-astra', effort:'medium', revision:1, by:'kyle', reason:'시험', record:f.record, ...f.options}));
});

test('발령 명령은 활성 프리셋의 역할 값으로 실행기 틀을 채운다', () => {
  const f = fixture(); initialize(f);
  setRole(f.home, {role:'worker', runner:'codex', model:'xai/grok-4.7-build-fast', effort:'xhigh', revision:1, by:'kyle', reason:'시험', record:f.record, ...f.options});
  const launch = launchFor(readSettings(f.home), 'worker');
  assert.equal(launch.cmd, 'codex -p lite --model xai/grok-4.7-build-fast -c model_reasoning_effort="xhigh" --no-alt-screen');
  assert.equal(launch.revision, 2);
  assert.equal(launchFor(readSettings(f.home), 'reviewer'), null);
  assert.equal(launchFor(readSettings(f.home), 'secretary'), null);
  assert.equal(launchFor(null, 'worker'), null);
});

test('CLI: runners set/show와 start --profile 자동 채움·다른 명령의 이유 필수', () => {
  const f = fixture();
  const socket = `runner-settings-test-${process.pid}-${Date.now()}`;
  // init은 PATH에서 설치된 실행기만 등록한다. 깨끗한 러너에도 codex가 없으니 가짜 실행 파일을 PATH 앞에 둔다.
  const bin = path.join(f.home, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nexit 0\n', {mode:0o755});
  const env = {...process.env, PATH:`${bin}${path.delimiter}${process.env.PATH}`, KADAN_HOME:f.home, KADAN_SOCKET:socket, KADAN_FLOOR:'tmux', KADAN_WINDOW:'none', KADAN_CODEX_MODELS_CACHE:f.cache, KADAN_ROLE:'시험-슈퍼'};
  delete env.KADAN_LITE_HOME;
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], {env, encoding:'utf8', timeout:15000});
  const ok = (...args) => { const p = run(...args); assert.equal(p.status, 0, p.stderr); return p.stdout; };
  try {
    ok('runners', 'init', '--reason', '시험');
    ok('runners', 'set', 'worker', '--runner', 'codex', '--model', 'xai/grok-4.7-build-fast', '--effort', 'xhigh', '--revision', '1', '--reason', '시험');
    const shown = JSON.parse(ok('runners', 'show'));
    assert.equal(shown.launch.worker, 'codex -p lite --model xai/grok-4.7-build-fast -c model_reasoning_effort="xhigh" --no-alt-screen');
    // 다른 명령은 이유 없이 거부하고 세션을 만들지 않는다.
    const refused = run('start', 'rs-worker-a', '--hidden', '--profile', 'worker', '--cmd', 'cat');
    assert.notEqual(refused.status, 0); assert.match(refused.stderr, /--reason/);
    assert.equal(spawnSync('tmux', ['-L', socket, 'has-session', '-t', '=kadan-rs-worker-a']).status, 1);
    ok('start', 'rs-worker-b', '--hidden', '--profile', 'worker', '--cmd', 'cat', '--reason', '시험용 대체 명령');
    const ledger = readLedger(f.home);
    const start = ledger.filter(e => e.kind === 'start' && e.role === 'rs-worker-b').at(-1);
    assert.equal(start.launchSource, 'override'); assert.equal(start.overrideReason, '시험용 대체 명령');
    assert.equal(start.settingsCmd, shown.launch.worker); assert.equal(start.cmd, 'cat');
    assert.equal(ledger.filter(e => e.kind === 'runner-settings').length, 2);
    // --cmd 없이 역할만 주면 설정의 실행 명령으로 띄운다(가짜 실행기로 실제 세션 확인).
    const fake = path.join(f.home, 'fake-codex');
    fs.writeFileSync(fake, '#!/bin/sh\nexec sleep 30\n', {mode:0o755});
    const file = path.join(f.home, 'runner-settings.json');
    const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    settings.runners.codex.spawn = `${fake} --model {model} -c model_reasoning_effort="{effort}"`;
    fs.writeFileSync(file, JSON.stringify(settings));
    ok('start', 'rs-worker-c', '--hidden', '--profile', 'worker');
    const auto = readLedger(f.home).filter(e => e.kind === 'start' && e.role === 'rs-worker-c').at(-1);
    assert.equal(auto.launchSource, 'settings'); assert.equal(auto.settingsRevision, 2);
    assert.equal(auto.cmd, `${fake} --model xai/grok-4.7-build-fast -c model_reasoning_effort="xhigh"`);
    assert.equal(spawnSync('tmux', ['-L', socket, 'has-session', '-t', '=kadan-rs-worker-c']).status, 0);
  } finally {
    spawnSync('tmux', ['-L', socket, 'kill-server']);
  }
});

test('감독 자리: 실행기 틀·실측 모델을 기록으로 등록한 뒤 claude-code 래퍼 명령으로 채운다', () => {
  const f = fixture(); initialize(f);
  const meta = revision => ({revision, by:'kyle', reason:'감독도 설정으로 띄운다', record:f.record});
  const spawn = '/opt/kadan/bin/kadan-claude --model {model} --effort {effort} --dangerously-skip-permissions';
  assert.throws(() => setRunner(f.home, {runner:'claude', spawn:'claude', ...meta(1)}), /\{model\}/);
  setRunner(f.home, {runner:'claude', spawn, ...meta(1)});
  assert.throws(() => setRole(f.home, {role:'conductor', runner:'claude', model:'claude-opus-5-5', effort:'high', ...meta(2)}), /고를 수 없는 모델/);
  assert.throws(() => setRunnerModel(f.home, {runner:'codex', model:'x', efforts:'low', ...meta(2)}), /목록 파일/);
  setRunnerModel(f.home, {runner:'claude', model:'claude-opus-5-5', efforts:'low,medium,high,xhigh,max', ...meta(2)});
  assert.throws(() => setRole(f.home, {role:'super', runner:'claude', model:'claude-opus-5-5', effort:'ultra', ...meta(3)}), /지원하지 않는 강도/);
  setRole(f.home, {role:'super', runner:'claude', model:'claude-opus-5-5', effort:'high', ...meta(3)});
  assert.equal(launchFor(readSettings(f.home), 'super').cmd, '/opt/kadan/bin/kadan-claude --model claude-opus-5-5 --effort high --dangerously-skip-permissions');
  assert.deepEqual(f.records.slice(-3).map(e => e.action), ['runner', 'model', 'set']);
});

test('정책 차단은 기록으로 추가하고 역할을 비우면 모든 역할에서 막는다', () => {
  const f = fixture(); initialize(f);
  assert.throws(() => blockModel(f.home, {model:'gpt-6-astra', roles:'butler', revision:1, by:'kyle', reason:'시험', record:f.record}), /역할은/);
  blockModel(f.home, {model:'gpt-6-astra', roles:'reviewer', revision:1, by:'kyle', reason:'astra는 검수자로 쓰지 않는다', record:f.record});
  assert.deepEqual(readSettings(f.home).blocked, [{model:'gpt-6-astra', roles:['reviewer'], reason:'astra는 검수자로 쓰지 않는다'}]);
  assert.throws(() => setRole(f.home, {role:'reviewer', runner:'codex', model:'gpt-6-astra', effort:'medium', revision:2, by:'kyle', reason:'시험', record:f.record, ...f.options}), /정책으로 막은/);
  assert.equal(f.records.at(-1).action, 'block');
});

// 같은 모델을 또 막을 때(2026-12-23): 앞의 차단이 말없이 풀리거나 좁아지지 않는다.
const ASTRA = 'gpt-6-astra';
const blocker = f => (roles, reason) =>
  blockModel(f.home, {model: ASTRA, roles, revision: readSettings(f.home).revision,
    by: 'kyle', reason, record: f.record});
const pick = (f, role) => setRole(f.home, {role, runner: 'codex', model: ASTRA, effort: 'medium',
  revision: readSettings(f.home).revision, by: 'kyle', reason: '고르기', record: f.record, ...f.options});

test('같은 모델을 다른 역할로 또 막으면 역할을 합치고, 사건에 이전 항목을 남긴다', () => {
  const f = fixture(); initialize(f);
  const block = blocker(f);
  block('reviewer,reviewer', '첫 이유');
  const first = {model: ASTRA, roles: ['reviewer'], reason: '첫 이유'};
  assert.deepEqual(readSettings(f.home).blocked, [first]);
  assert.equal(f.records.at(-1).before, null);
  block('worker,reviewer', ' 둘째 이유 ');
  const second = {model: ASTRA, roles: ['reviewer', 'worker'], reason: '둘째 이유'};
  assert.deepEqual(readSettings(f.home).blocked, [second]);
  assert.deepEqual(f.records.at(-1).before, first);
  assert.deepEqual(f.records.at(-1).after, second);
  assert.throws(() => pick(f, 'reviewer'), /정책으로 막은/);
  assert.throws(() => pick(f, 'worker'), /정책으로 막은/);
  pick(f, 'conductor');
  assert.equal(readSettings(f.home).presets['기본'].roles.conductor.model, ASTRA);
});

test('전체 차단은 역할을 줘도 좁아지지 않고, 역할 차단 뒤 전체 차단은 전체로 넓어진다', () => {
  const all = {model: ASTRA, reason: '전체 금지'};
  const f = fixture(); initialize(f);
  blocker(f)(undefined, '전체 금지');
  blocker(f)('worker', '둘째 이유');
  assert.deepEqual(readSettings(f.home).blocked, [{model: ASTRA, reason: '둘째 이유'}]);
  assert.deepEqual(f.records.at(-1).before, all);
  for (const role of ['reviewer', 'worker', 'conductor']) assert.throws(() => pick(f, role), /정책으로 막은/);

  const g = fixture(); initialize(g);
  blocker(g)('reviewer', '첫 이유');
  blocker(g)(undefined, '전체 금지');
  assert.deepEqual(readSettings(g.home).blocked, [all]);
  assert.throws(() => pick(g, 'conductor'), /정책으로 막은/);
});

test('합친 결과가 그대로면 거절해 설정·원장이 그대로고, 사유만 다르면 역할을 유지한 채 사유를 바꾼다', () => {
  const f = fixture(); initialize(f);
  const block = blocker(f), file = path.join(f.home, 'runner-settings.json');
  const unchanged = (roles, reason) => {
    const bytes = fs.readFileSync(file), count = f.records.length;
    assert.throws(() => block(roles, reason), /바뀐 것이 없다/);
    assert.deepEqual(fs.readFileSync(file), bytes);
    assert.equal(f.records.length, count);
  };
  block('reviewer,worker', '같은 이유');
  unchanged('worker,reviewer', '같은 이유');
  unchanged('worker', ' 같은 이유 ');
  block('worker', '새 이유');
  assert.deepEqual(readSettings(f.home).blocked, [{model: ASTRA, roles: ['reviewer', 'worker'], reason: '새 이유'}]);
  assert.deepEqual(f.records.at(-1).before, {model: ASTRA, roles: ['reviewer', 'worker'], reason: '같은 이유'});
  block(undefined, '새 이유');
  unchanged('worker', '새 이유');
});

test('손으로 고친 설정의 중복 항목은 모두 합치고, 빈 역할 목록은 전체 차단으로 읽지 않는다', () => {
  const f = fixture(); initialize(f);
  const file = path.join(f.home, 'runner-settings.json');
  const other = {model: 'gpt-6-sol', roles: ['senior'], reason: '다른 모델'};
  const put = blocked =>
    fs.writeFileSync(file, JSON.stringify({...JSON.parse(fs.readFileSync(file, 'utf8')), blocked}));
  put([{model: ASTRA, roles: ['reviewer'], reason: 'a'}, other, {model: ASTRA, roles: ['conductor'], reason: 'b'}]);
  blocker(f)('worker', 'c');
  assert.deepEqual(readSettings(f.home).blocked,
    [other, {model: ASTRA, roles: ['reviewer', 'conductor', 'worker'], reason: 'c'}]);
  put([{model: ASTRA, roles: [], reason: 'a'}]);
  blocker(f)('worker', 'c');
  assert.deepEqual(readSettings(f.home).blocked, [{model: ASTRA, roles: ['worker'], reason: 'c'}]);
});

// 손으로 고친 차단 칸(TODO:KDN-TODO-838): 문자열 roles를 그대로 읽으면 다음 block이 '역할,역할'을 한 이름으로 합쳐 앞의 차단이 말없이 풀린다.
test('blocked 칸 모양이 틀리면 읽기·차단·차단 풀기를 모두 거절하고 설정 파일과 원장은 그대로다', () => {
  const f = fixture(); initialize(f);
  const file = path.join(f.home, 'runner-settings.json'), good = JSON.parse(fs.readFileSync(file, 'utf8'));
  const meta = {revision: good.revision, by: 'kyle', reason: '시험', record: f.record};
  const message = `실행 모델 설정 손상(blocked 칸 모양): ${file}`;
  const item = roles => [{model: ASTRA, roles, reason: 'a'}];
  for (const blocked of [null, {}, 'gpt-6-astra', 7, [null], ['gpt-6-astra'], [7], [[]],
    item('reviewer,conductor'), item('reviewer'), item(''), item(null), item(7), item({}), item([123]), item(['reviewer', null])]) {
    const label = JSON.stringify(blocked);
    fs.writeFileSync(file, JSON.stringify({...good, blocked}));
    const bytes = fs.readFileSync(file), count = f.records.length;
    assert.throws(() => readSettings(f.home), {message}, label);
    assert.throws(() => blockModel(f.home, {model: ASTRA, roles: 'worker', ...meta}), {message}, label);
    assert.throws(() => unblockModel(f.home, {model: ASTRA, ...meta}), {message}, label);
    assert.deepEqual(fs.readFileSync(file), bytes, label);
    assert.equal(f.records.length, count, label);
  }
});

test('정상 차단 칸(역할 없음·문자열 배열·빈 배열·칸 없음)은 적힌 그대로 읽는다', () => {
  const f = fixture(); initialize(f);
  const file = path.join(f.home, 'runner-settings.json'), {blocked: _blocked, ...rest} = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const blocked of [undefined, [], [{model: ASTRA, reason: 'a'}], [{model: ASTRA, roles: [], reason: 'a'}],
    [{model: ASTRA, roles: ['reviewer', 'conductor'], fromGlobal: true, reason: 'a'}]]) {
    const value = {...rest, ...(blocked ? {blocked} : {})};
    fs.writeFileSync(file, JSON.stringify(value));
    assert.deepEqual(readSettings(f.home), value);
  }
});

// 차단 풀기(2026-12-23 [kyle], TODO:KDN-TODO-839): 설정 파일을 직접 고치지 않고 명령으로 풀거나 좁힌다.
const unblocker = f => (roles, reason = '푸는 이유') =>
  unblockModel(f.home, {model: ASTRA, roles, revision: readSettings(f.home).revision,
    by: 'kyle', reason, record: f.record});
const blockedOf = f => readSettings(f.home).blocked;
const without = (...roles) => SETTINGS_ROLES.filter(r => !roles.includes(r));

test('unblock: 역할을 안 주면 역할 차단도 전체 차단도 통째로 풀고, 사건에 before와 after null을 남긴다', () => {
  for (const [roles, freed] of [['reviewer,worker', 'reviewer, worker'], [undefined, '모든 역할']]) {
    const f = fixture(); initialize(f);
    blocker(f)(roles, '막은 이유');
    const [before] = blockedOf(f);
    assert.throws(() => pick(f, 'reviewer'), /정책으로 막은/);
    const out = unblocker(f)(undefined, ' 푸는 이유 ');
    assert.deepEqual(blockedOf(f), []);
    assert.deepEqual(f.records.at(-1), {kind: 'runner-settings', action: 'unblock', by: 'kyle',
      reason: '푸는 이유', revision: 3, before, after: null});
    assert.equal(out.summary, `gpt-6-astra 차단 해제: 풀린 역할 ${freed} · 남은 차단 없음`);
    pick(f, 'reviewer');
    assert.equal(readSettings(f.home).presets['기본'].roles.reviewer.model, ASTRA);
  }
});

test('unblock --roles: 막혀 있던 역할만 풀고 남은 차단은 막은 이유를 지키며, 마지막 역할이면 항목을 지운다', () => {
  const f = fixture(); initialize(f);
  blocker(f)('reviewer,worker,conductor', '막은 이유');
  const [before] = blockedOf(f);
  // super는 막혀 있지 않았으므로 풀린 역할에 들지 않는다.
  const out = unblocker(f)(' reviewer , super,conductor', '푸는 이유');
  const after = {model: ASTRA, roles: ['worker'], reason: '막은 이유'};
  assert.deepEqual(blockedOf(f), [after]);
  assert.deepEqual([f.records.at(-1).before, f.records.at(-1).after, f.records.at(-1).reason], [before, after, '푸는 이유']);
  assert.equal(out.summary, 'gpt-6-astra 차단 해제: 풀린 역할 reviewer, conductor · 남은 차단 worker');
  pick(f, 'reviewer');
  assert.throws(() => pick(f, 'worker'), /정책으로 막은/);
  const last = unblocker(f)('worker');
  assert.deepEqual(blockedOf(f), []);
  assert.deepEqual([f.records.at(-1).before, f.records.at(-1).after], [after, null]);
  assert.equal(last.summary, 'gpt-6-astra 차단 해제: 풀린 역할 worker · 남은 차단 없음');
  assert.equal(findBlocked(readSettings(f.home), 'worker', ASTRA), undefined);
});

test('unblock --roles: 전체 차단에서 일부를 풀면 나머지 역할을 모두 적고, 모든 역할을 주면 항목을 지운다', () => {
  const f = fixture(); initialize(f);
  blocker(f)(undefined, '전체 금지');
  const out = unblocker(f)('reviewer,senior');
  const after = {model: ASTRA, roles: without('reviewer', 'senior'), fromGlobal: true, reason: '전체 금지'};
  assert.deepEqual(blockedOf(f), [after]);
  assert.deepEqual([f.records.at(-1).before, f.records.at(-1).after], [{model: ASTRA, reason: '전체 금지'}, after]);
  assert.equal(out.summary, 'gpt-6-astra 차단 해제: 풀린 역할 reviewer, senior'
    + ' · 남은 차단 worker, conductor, super, watch, explain, worker-hard, secretary');
  pick(f, 'reviewer');
  assert.throws(() => pick(f, 'conductor'), /정책으로 막은/);

  const g = fixture(); initialize(g);
  blocker(g)(undefined, '전체 금지');
  assert.equal(unblocker(g)(SETTINGS_ROLES.join(',')).summary, 'gpt-6-astra 차단 해제: 풀린 역할 모든 역할 · 남은 차단 없음');
  assert.deepEqual(blockedOf(g), []);
  assert.equal(g.records.at(-1).after, null);
});

// 자유 세션(solo)은 설정 자리가 없어 역할 없이 묻는다(TODO:KDN-TODO-846): 전역 차단의 일부만 풀어도 solo는 계속 막힌다.
const heldFor = (f, role) => Boolean(findBlocked(readSettings(f.home), role, ASTRA));

test('전역 차단에서 일부 역할만 풀면 그 역할만 풀리고 solo는 계속 막히며, 통째로 풀거나 남은 역할을 다 풀면 함께 풀린다', () => {
  for (const finish of [undefined, without('reviewer', 'worker', 'worker-hard').join(',')]) {
    const f = fixture(); initialize(f);
    blocker(f)(undefined, '전체 금지');
    assert.equal(heldFor(f, null), true);
    unblocker(f)('reviewer');
    assert.deepEqual(SETTINGS_ROLES.filter(role => !heldFor(f, role)), ['reviewer']);
    for (const none of [null, undefined]) assert.equal(heldFor(f, none), true, '표식이 solo를 막는다');
    unblocker(f)('worker,worker-hard');
    assert.deepEqual(blockedOf(f), [{model: ASTRA, roles: without('reviewer', 'worker', 'worker-hard'),
      fromGlobal: true, reason: '전체 금지'}]);
    assert.deepEqual([heldFor(f, 'worker'), heldFor(f, null)], [false, true], '더 풀어도 표식은 남는다');
    unblocker(f)(finish);
    assert.deepEqual(blockedOf(f), []);
    assert.equal(heldFor(f, null), false);
  }
});

test('처음부터 역할별로 막은 모델은 역할을 모두 적었어도 표식이 없고 solo를 막지 않는다', () => {
  for (const roles of [without('reviewer'), SETTINGS_ROLES]) {
    const f = fixture(); initialize(f);
    blocker(f)(roles.join(','), '역할별 금지');
    assert.deepEqual(blockedOf(f), [{model: ASTRA, roles, reason: '역할별 금지'}]);
    assert.deepEqual([heldFor(f, 'worker'), heldFor(f, null)], [true, false]);
    unblocker(f)('worker');
    assert.equal(Object.hasOwn(blockedOf(f)[0], 'fromGlobal'), false, '일부를 풀어도 표식이 생기지 않는다');
    assert.equal(heldFor(f, null), false);
  }
});

test('표식이 있는 항목에 역할을 더 막아도 표식이 남고, 모든 역할이 차거나 전체로 막으면 표식 없는 전역 차단이 된다', () => {
  const f = fixture(); initialize(f);
  blocker(f)(undefined, '전체 금지');
  unblocker(f)('reviewer,worker');
  blocker(f)('worker', '다시 금지');
  const [marked] = blockedOf(f);
  assert.deepEqual({...marked, roles: [...marked.roles].sort()},
    {model: ASTRA, roles: without('reviewer').sort(), fromGlobal: true, reason: '다시 금지'});
  assert.deepEqual([heldFor(f, 'reviewer'), heldFor(f, null)], [false, true]);
  assert.throws(() => blocker(f)('worker', '다시 금지'), /바뀐 것이 없다/);
  blocker(f)('reviewer', '모두 금지');
  assert.deepEqual(blockedOf(f), [{model: ASTRA, reason: '모두 금지'}]);

  const g = fixture(); initialize(g);
  blocker(g)(undefined, '전체 금지');
  unblocker(g)('reviewer');
  blocker(g)(undefined, '전체 금지');
  assert.deepEqual(blockedOf(g), [{model: ASTRA, reason: '전체 금지'}]);
});

test('unblock --roles worker-hard: worker 차단이 남아 여전히 막히면 요약에 그렇게 적는다', () => {
  const f = fixture(); initialize(f);
  blocker(f)('worker,worker-hard', '막은 이유');
  assert.equal(unblocker(f)('worker-hard').summary, 'gpt-6-astra 차단 해제: 풀린 역할 worker-hard'
    + ' · 남은 차단 worker (worker-hard는 worker 차단에 함께 막혀 있다)');
  assert.ok(findBlocked(readSettings(f.home), 'worker-hard', ASTRA));
});

test('unblock: 막혀 있지 않은 모델·역할과 잘못된 입력은 거절하고 설정 파일·원장이 그대로다', () => {
  const f = fixture(); initialize(f);
  const file = path.join(f.home, 'runner-settings.json');
  blocker(f)('reviewer', '막은 이유');
  const rejects = (over, pattern) => {
    const bytes = fs.readFileSync(file), count = f.records.length;
    assert.throws(() => unblockModel(f.home, {model: ASTRA, revision: 2, by: 'kyle', reason: '푸는 이유', record: f.record, ...over}), pattern);
    assert.deepEqual(fs.readFileSync(file), bytes);
    assert.equal(f.records.length, count);
  };
  rejects({model: 'gpt-6-sol'}, /^Error: 바뀐 것이 없다$/);
  rejects({model: 'gpt-6-sol', roles: 'reviewer'}, /^Error: 바뀐 것이 없다$/);
  rejects({roles: 'worker,senior'}, /^Error: 바뀐 것이 없다$/);
  // 값 없는 --roles(true)와 빈 글은 전체 해제로 흐르지 않는다.
  for (const roles of [true, '', ' , ', 'butler', 'reviewer,butler'])
    rejects({roles}, new RegExp(`^Error: 역할은 ${SETTINGS_ROLES.join('\\|')}$`));
  for (const model of [undefined, '', 'a b']) rejects({model}, /모델 이름 필요/);
  rejects({revision: 1}, /설정이 바뀌었다\(현재 revision 2\)/);
  for (const reason of [undefined, ' ']) rejects({reason}, /이유가 필요하다/);
});

test('unblock: 손으로 고친 중복 항목은 합쳐서 풀고, 빈 역할 목록은 아무도 막지 않은 것으로 본다', () => {
  const f = fixture(); initialize(f);
  const file = path.join(f.home, 'runner-settings.json');
  const other = {model: 'gpt-6-sol', roles: ['senior'], reason: '다른 모델'};
  const put = blocked =>
    fs.writeFileSync(file, JSON.stringify({...JSON.parse(fs.readFileSync(file, 'utf8')), blocked}));
  const twice = [{model: ASTRA, roles: ['reviewer'], reason: 'a'}, other, {model: ASTRA, roles: ['conductor'], reason: 'b'}];
  put(twice);
  unblocker(f)('reviewer');
  assert.deepEqual(blockedOf(f), [other, {model: ASTRA, roles: ['conductor'], reason: 'a'}]);
  put(twice);
  unblocker(f)();
  assert.deepEqual(blockedOf(f), [other]);
  put([{model: ASTRA, roles: [], reason: 'a'}]);
  assert.throws(() => unblocker(f)('reviewer'), /바뀐 것이 없다/);
  assert.equal(unblocker(f)().summary, 'gpt-6-astra 차단 해제: 풀린 역할 없음 · 남은 차단 없음');
  assert.deepEqual(blockedOf(f), []);
});

test('차단된 시니어를 부를 때의 오류가 푸는 명령을 알려 준다', () => {
  const f = fixture(); initialize(f);
  blocker(f)('senior', '막은 이유');
  assert.throws(() => assertSeniorCallable(readSettings(f.home), [{runner: 'codex', model: ASTRA, effort: 'low'}]), error =>
    error.message.endsWith('(차단을 풀려면 kyle 승인으로 kadan runners unblock gpt-6-astra --roles senior --revision N --reason …)'));
});

test('CLI unblock: 출력에 요약 한 줄이 나오고 설정 파일에는 남지 않으며, 값 없는 --roles는 거절한다', () => {
  const f = fixture(); initialize(f);
  blocker(f)('reviewer,worker', '막은 이유');
  const file = path.join(f.home, 'runner-settings.json');
  const run = (...extra) => spawnSync(process.execPath, [cli, 'runners', 'unblock', ASTRA, ...extra],
    {env: {...process.env, KADAN_HOME: f.home, KADAN_WINDOW: 'none', KADAN_ROLE: ''}, encoding: 'utf8', timeout: 20_000});
  const bytes = fs.readFileSync(file);
  const bad = run('--roles', '--revision', '2', '--reason', '푸는 이유');
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /역할은 worker\|reviewer/);
  assert.deepEqual(fs.readFileSync(file), bytes);
  const ok = run('--roles', 'reviewer', '--revision', '2', '--reason', '푸는 이유');
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(ok.stdout.includes('"summary": "gpt-6-astra 차단 해제: 풀린 역할 reviewer · 남은 차단 worker"'), ok.stdout);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(Object.hasOwn(saved, 'summary'), false);
  assert.deepEqual(saved.blocked, [{model: ASTRA, roles: ['worker'], reason: '막은 이유'}]);
  const last = readLedger(f.home).filter(e => e.kind === 'runner-settings').at(-1);
  assert.deepEqual([last.action, last.before.roles, last.after.roles, last.summary], ['unblock', ['reviewer', 'worker'], ['worker'], undefined]);
});

test('CLI unblock: 모르는 값·옵션은 거절해 설정 파일·원장이 그대로고, 바른 부분·전체 해제는 된다', () => {
  const f = fixture(); initialize(f);
  blocker(f)('reviewer,worker', '막은 이유');
  const file = path.join(f.home, 'runner-settings.json');
  const hint = '일부 역할만 풀려면 --roles <역할,…>로 준다(통째로 풀려면 --roles 없이 모델 이름만)';
  const extra = `unblock은 모델 이름 하나만 받는다(남은 값: reviewer) — ${hint}`;
  const unknown = names => `unblock에 없는 옵션: ${names} — ${hint}`;
  const twice = `--roles는 한 번만 준다 — ${hint}`;
  const run = (revision, ...args) => spawnSync(process.execPath, [cli, 'runners', 'unblock', ASTRA, ...args, '--revision', revision, '--reason', '푸는 이유'],
    {env: {...process.env, KADAN_HOME: f.home, KADAN_WINDOW: 'none', KADAN_ROLE: ''}, encoding: 'utf8', timeout: 20_000});
  const events = () => readLedger(f.home).filter(e => e.kind === 'runner-settings').length;
  const bytes = fs.readFileSync(file), count = events();
  for (const [args, message] of [[['reviewer'], extra], [['reviewer', '--roles', 'worker'], extra],
    [['--role', 'reviewer'], unknown('--role')], [['--role'], unknown('--role')],
    [['--roles=reviewer'], unknown('--roles=reviewer')], [['--roles='], unknown('--roles=')],
    [['--role=reviewer'], unknown('--role=reviewer')], [['--rolse', 'reviewer'], unknown('--rolse')],
    [['--_model', 'foo'], unknown('--_model')],
    [['--dry-run'], unknown('--dry-run')], [['--roles', 'worker', '--role', 'reviewer', '--dry-run'], unknown('--role, --dry-run')],
    [['--roles', 'reviewer', '--roles', ''], twice]]) {
    const r = run('2', ...args);
    assert.notEqual(r.status, 0, args.join(' '));
    assert.ok(r.stderr.includes(message), `${args.join(' ')}: ${r.stderr}`);
    assert.deepEqual(fs.readFileSync(file), bytes);
    assert.equal(events(), count);
  }
  assert.equal(readSettings(f.home).revision, 2);
  const part = run('2', '--roles', 'reviewer');
  assert.equal(part.status, 0, part.stderr);
  assert.deepEqual(blockedOf(f), [{model: ASTRA, roles: ['worker'], reason: '막은 이유'}]);
  const whole = run('3');
  assert.equal(whole.status, 0, whole.stderr);
  assert.deepEqual(blockedOf(f), []);
  assert.equal(events(), count + 2);
});

// 차단 인자 거절(TODO:KDN-TODO-844): 잘못 쓴 옵션을 무시하면 역할 하나가 아니라 모든 역할이 막힌다.
const blockCli = f => (...args) => spawnSync(process.execPath, [cli, 'runners', 'block', ...args],
  {env: {...process.env, KADAN_HOME: f.home, KADAN_WINDOW: 'none', KADAN_ROLE: ''}, encoding: 'utf8', timeout: 20_000});

test('CLI block: 모르는 값·옵션, 두 번 준 --roles, 빈 --roles는 거절해 설정 파일·원장이 그대로다', () => {
  const f = fixture(); initialize(f);
  const file = path.join(f.home, 'runner-settings.json');
  const hint = '일부 역할만 막으려면 --roles <역할,…>로 준다(모든 역할을 막으려면 --roles 없이 모델 이름만)';
  const extra = `block은 모델 이름 하나만 받는다(남은 값: reviewer) — ${hint}`;
  const unknown = names => `block에 없는 옵션: ${names} — ${hint}`;
  const twice = `--roles는 한 번만 준다 — ${hint}`, empty = `--roles가 비어 있다 — ${hint}`;
  const events = () => readLedger(f.home).filter(e => e.kind === 'runner-settings').length;
  const bytes = fs.readFileSync(file), count = events();
  for (const [args, message] of [[['reviewer'], extra], [['reviewer', '--roles', 'worker'], extra],
    [['--role', 'reviewer'], unknown('--role')], [['--role'], unknown('--role')],
    [['--roles=reviewer'], unknown('--roles=reviewer')], [['--roles='], unknown('--roles=')],
    [['--role=reviewer'], unknown('--role=reviewer')], [['--rolse', 'reviewer'], unknown('--rolse')],
    [['--_model', 'foo'], unknown('--_model')],
    [['--__proto__'], unknown('--__proto__')],
    [['--dry-run'], unknown('--dry-run')], [['--roles', 'worker', '--role', 'reviewer', '--dry-run'], unknown('--role, --dry-run')],
    [['--roles', 'reviewer', '--roles', 'worker'], twice], [['--roles', 'reviewer', '--roles', ''], twice],
    [['--roles', ''], empty], [['--roles', ' , '], empty], [['--roles'], '역할은 worker|reviewer']]) {
    const r = blockCli(f)(ASTRA, ...args, '--revision', '1', '--reason', '막는 이유');
    assert.notEqual(r.status, 0, args.join(' '));
    assert.ok(r.stderr.includes(message), `${args.join(' ')}: ${r.stderr}`);
    assert.deepEqual(fs.readFileSync(file), bytes);
    assert.equal(events(), count);
  }
});

test('CLI block: 문서에 적힌 정상 사용법은 모두 그대로 저장된다', () => {
  const tail = ['--revision', '1', '--reason', '막는 이유'];
  for (const [args, roles] of [[[ASTRA, '--roles', 'reviewer', ...tail], ['reviewer']],
    [[ASTRA, '--roles', 'reviewer,worker', ...tail], ['reviewer', 'worker']],
    [[ASTRA, '--roles', 'reviewer, worker', ...tail], ['reviewer', 'worker']],
    [['--roles', 'reviewer', ...tail, ASTRA], ['reviewer']],
    [[ASTRA, '--roles', 'watch', ...tail], ['watch']],
    [[ASTRA, ...tail], undefined],
    [[ASTRA, '--roles', 'reviewer', ...tail, '--quote', '검수자로는 쓰지 마'], ['reviewer']],
    [[ASTRA, ...tail, '--quote', '아예 쓰지 마'], undefined]]) {
    const f = fixture(); initialize(f);
    const r = blockCli(f)(...args);
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    assert.deepEqual(readSettings(f.home).blocked, [{model: ASTRA, ...(roles ? {roles} : {}), reason: '막는 이유'}]);
    assert.equal(readSettings(f.home).revision, 2);
  }
  const f = fixture(); initialize(f);
  for (const args of [['--help'], [ASTRA, '--help']]) {
    const help = blockCli(f)(...args);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /block <모델> \[--roles reviewer,\.\.\.\]/);
  }
  assert.equal(readSettings(f.home).revision, 1);
});

// 프리셋 분리 PR 4(기대값 표 M11): 새로 만드는 설정 파일은 기계 공통 다섯 자리를 machine 칸에 둔다(프리셋에는 네 자리만).
test('M11 새 설치: 감지로 채우는 슈퍼감독 값은 machine에, 작업자·일반감독 값은 프리셋에 들어간다', () => {
  const f = fixture();
  const models = [{slug: 'gpt-6-sol', supported_reasoning_levels: [{effort: 'low'}, {effort: 'high'}], default_reasoning_level: 'high'}];
  const notes = [];
  const value = initSettings(f.home, {by: 'kyle', reason: '새 설치', record: f.record, detect: {installed: ['codex'], readCodexModels: () => ({models}), notes}});
  const picked = {runner: 'codex', model: 'gpt-6-sol', effort: 'high'};
  assert.deepEqual(value.machine, {roles: {super: picked}});
  assert.deepEqual(value.presets['기본'].roles, {worker: picked, conductor: picked});
  // 파일에 그대로 쓰이고, 읽는 쪽(겸용 읽기)이 슈퍼감독을 machine에서 읽는다.
  const saved = readSettings(f.home);
  assert.deepEqual(saved.machine, {roles: {super: picked}});
  assert.equal(launchFor(saved, 'super').scope, 'machine');
  assert.equal(launchFor(saved, 'super').model, 'gpt-6-sol');
  assert.equal(launchFor(saved, 'worker').preset, '기본');
  assert.deepEqual(f.records.at(-1).after.machine, {roles: {super: picked}});
  // 그 뒤의 다섯 자리 쓰기는 machine으로 간다(새 설치부터 기계 공통).
  setRole(f.home, {role: 'watch', runner: 'codex', model: 'gpt-6-sol', effort: 'low', revision: 1, by: 'kyle', reason: '감시 AI', record: f.record,
    readCodexModels: () => ({models})});
  assert.deepEqual(readSettings(f.home).machine.roles.watch, {runner: 'codex', model: 'gpt-6-sol', effort: 'low'});
  assert.equal(Object.hasOwn(readSettings(f.home).presets['기본'].roles, 'watch'), false);
});

test('M11 새 설치: 역할 값을 채우지 않는 처음 만들기도 빈 machine 칸을 두고, 이미 있는 파일은 지금처럼 새 설치 경로를 타지 않는다', () => {
  const f = fixture();
  const value = initialize(f);
  assert.deepEqual(value.machine, {roles: {}});
  assert.deepEqual(value.presets['기본'].roles, {});
  const text = fs.readFileSync(path.join(f.home, 'runner-settings.json'), 'utf8');
  assert.throws(() => initialize(f), /이미 있다/);
  assert.equal(fs.readFileSync(path.join(f.home, 'runner-settings.json'), 'utf8'), text);
  // machine 칸이 없는 기존 파일은 그대로다: 새 설치 경로가 machine을 만들어 넣지 않는다.
  const old = fixture();
  fs.writeFileSync(path.join(old.home, 'runner-settings.json'), JSON.stringify({version: 1, revision: 5, activePreset: 'A', presets: {A: {roles: {}}},
    runners: {codex: {spawn: 'codex --model {model}', catalog: 'codex-models-cache'}}, families: {}, blocked: []}));
  assert.throws(() => initialize(old), /이미 있다/);
  assert.equal(readSettings(old.home).machine, undefined);
});

test('잠금 해제: 정상·오류 경로 모두 .released-* 빈 폴더를 남기지 않고, 폴더를 못 지워도 결과와 원래 오류를 그대로 낸다', t => {
  const f = fixture();
  const left = () => fs.readdirSync(f.home).filter(name => name.includes('-lock'));
  const boom = () => { throw new Error('안쪽 오류'); };
  initialize(f);
  assert.deepEqual(left(), []);
  assert.throws(() => lockedSettings(f.home, boom), /안쪽 오류/);
  assert.deepEqual(left(), []);
  const rmdir = t.mock.method(fs, 'rmdirSync', () => { throw Object.assign(new Error('못 지움'), {code: 'EACCES'}); });
  assert.equal(lockedSettings(f.home, () => '됨'), '됨');
  assert.throws(() => lockedSettings(f.home, boom), /안쪽 오류/);
  assert.equal(rmdir.mock.callCount(), 2);
  rmdir.mock.restore();
  assert.ok(!fs.existsSync(path.join(f.home, '.runner-settings-lock')));
  assert.equal(lockedSettings(f.home, () => '다시 됨'), '다시 됨');
});
