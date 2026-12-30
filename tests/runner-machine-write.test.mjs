// 프리셋 분리 PR 2 "기계 공통 쓰기": machine 칸이 있는 파일에서만 다섯 자리(슈퍼감독·감시 AI·시니어·설명 AI·비서) 쓰기가
// machine으로 가고, 프리셋 저장·가져오기·내보내기·복제는 네 자리만 다룬다. 기대값 표 F1~F13(시험 이름의 행 번호).
// F1의 기준값(tests/fixtures/machine-write-baseline.json)은 machine 쓰기를 모르는 origin/main 코드(517b3efa, 이 PR 전)로 만들었다:
// machine 없는 파일의 쓰기는 파일 글자(sha256)·설정 변경 사건·응답이 그 값과 같아야 한다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {RUNNER_SLOTS_LEVEL} from '../src/runner-slots.mjs';
import {captureRuntimeVersion} from '../src/runtime-version.mjs';
import {MACHINE, c, homeWith, machineShaped, opsShaped} from './helpers/runner-slots-fixture.mjs';
import {
  REVISION, collectWrites, command, comparing, exportedOf, fileJson, fileText, nineSlotSet, wallEvents, withWall,
} from './helpers/machine-write-fixture.mjs';

const BASELINE = JSON.parse(fs.readFileSync(new URL('./fixtures/machine-write-baseline.json', import.meta.url), 'utf8'));
const FIVE = ['super', 'watch', 'senior', 'explain', 'secretary'];
const FOUR = ['conductor', 'worker', 'worker-hard', 'reviewer'];
const presetsText = home => JSON.stringify(fileJson(home).presets);
const machineHome = (change = value => value, active = 'B') => homeWith(change(machineShaped(active)), 'kadan-machine-write-m-');
// 쓰기 한 번: 앞뒤 파일과 사건을 함께 돌려준다.
function write(home, argv, flags) {
  const before = fileJson(home), beforeText = fileText(home), events = [];
  let result, error;
  try { result = command(home, argv, flags, events); } catch (thrown) { error = thrown; }
  return {before, beforeText, after: fileJson(home), afterText: fileText(home), events, result, error};
}
const unchanged = run => { assert.equal(run.afterText, run.beforeText); assert.deepEqual(run.events, []); };

test('F1 machine 없는 파일의 모든 쓰기(명령·가져오기·내보내기·복제·비교 중·화면 주소)는 origin/main 기준값과 파일 글자·사건·응답이 같다', async () => {
  const got = await collectWrites();
  assert.deepEqual(Object.keys(got), Object.keys(BASELINE));
  for (const name of Object.keys(BASELINE)) assert.deepEqual(got[name], BASELINE[name], name);
});

const VALUES = {
  super: {runner: 'codex', model: 'gpt-t-sol', effort: 'high'}, watch: {runner: 'codex', model: 'gpt-t-luna', effort: 'low'},
  senior: {runner: 'codex', model: 'gpt-t-sol', effort: 'high'}, explain: {runner: 'agy', model: 'gem-t-high'},
  secretary: {runner: 'codex', model: 'gpt-t-astra', effort: 'high'},
};

test('F2 machine 있는 파일: runners set <다섯 자리>는 machine.roles에 쓰고 프리셋은 글자까지 그대로다', () => {
  for (const role of FIVE) {
    const home = machineHome();
    const run = write(home, ['set', role], VALUES[role]);
    assert.equal(run.error, undefined, role);
    assert.deepEqual(run.after.machine.roles[role], role === 'senior' ? [VALUES[role]] : VALUES[role], role);
    // 다른 기계 공통 자리·대체 후보와 모든 프리셋(남아 있던 옛 다섯 자리 값 포함)은 그대로다.
    assert.deepEqual({...run.after.machine.roles, [role]: null}, {...run.before.machine.roles, [role]: null}, role);
    assert.deepEqual(run.after.machine.fallback, run.before.machine.fallback, role);
    assert.equal(JSON.stringify(run.after.presets), JSON.stringify(run.before.presets), role);
    assert.equal(run.after.revision, REVISION + 1);
    assert.equal(run.after.activePreset, 'B');
  }
});

test('F2 machine 있는 파일: 다섯 자리에 --preset을 붙이면 거절하고 아무것도 쓰지 않는다(새 프리셋도 만들지 않는다)', () => {
  for (const role of FIVE) {
    for (const preset of ['B', 'B-x', '새이름']) {
      const run = write(machineHome(), ['set', role], {...VALUES[role], preset});
      assert.match(run.error?.message ?? '', /기계 공통 자리.*프리셋을 받지 않는다/, `${role} --preset ${preset}`);
      unchanged(run);
    }
  }
  const list = write(machineHome(), ['set', 'senior'], {set: 'agy:gem-t-xhigh', preset: 'B-x'});
  assert.match(list.error?.message ?? '', /기계 공통 자리.*프리셋을 받지 않는다/);
  unchanged(list);
  const clear = write(machineHome(), ['set', 'secretary'], {clear: true, preset: 'B'});
  assert.match(clear.error?.message ?? '', /기계 공통 자리.*프리셋을 받지 않는다/);
  unchanged(clear);
});

test('F2·F3 실제 CLI: machine 있는 파일에서 runners set·fallback watch는 machine에 쓰고, --preset을 붙이면 종료 코드 1과 거절 글이다', () => {
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const home = machineHome(), before = presetsText(home);
  const run = (...args) => spawnSync(process.execPath, [cli, 'runners', ...args, '--revision', String(fileJson(home).revision), '--reason', '시험'],
    {env: {...process.env, KADAN_HOME: home, KADAN_ROLE: ''}, encoding: 'utf8', timeout: 20000});
  const refused = run('set', 'watch', '--runner', 'codex', '--model', 'gpt-t-luna', '--effort', 'low', '--preset', 'B');
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /기계 공통 자리\(watch\)는 프리셋을 받지 않는다/);
  assert.equal(fileJson(home).revision, REVISION);
  const saved = run('set', 'watch', '--runner', 'codex', '--model', 'gpt-t-luna', '--effort', 'low');
  assert.equal(saved.status, 0, saved.stderr);
  assert.deepEqual(fileJson(home).machine.roles.watch, c('codex', 'gpt-t-luna', 'low'));
  assert.equal(presetsText(home), before);
  const list = run('fallback', 'watch', '--set', 'codex:gpt-t-m1:max');
  assert.equal(list.status, 0, list.stderr);
  assert.deepEqual(fileJson(home).machine.fallback.watch, [c('codex', 'gpt-t-m1', 'max')]);
  assert.equal(presetsText(home), before);
});

test('F2 machine 있는 파일: 네 자리의 runners set은 지금처럼 프리셋에 쓴다(--preset도 그대로 받는다)', () => {
  const values = {conductor: c('claude', 'claude-t-sonnet', 'medium'), worker: c('claude', 'claude-t-opus', 'medium'),
    'worker-hard': c('claude', 'claude-t-opus', 'high'), reviewer: c('codex', 'gpt-t-astra', 'high')};
  for (const role of FOUR) {
    const run = write(machineHome(), ['set', role], values[role]);
    assert.equal(run.error, undefined, role);
    assert.deepEqual(run.after.presets.B.roles[role], values[role], role);
    assert.deepEqual(run.after.machine, run.before.machine, role);
    assert.deepEqual([run.events[0].preset, run.events[0].scope], ['B', undefined], role);
  }
  const other = write(machineHome(), ['set', 'conductor'], {...values.conductor, preset: 'x-루프'});
  assert.deepEqual(other.after.presets['x-루프'].roles.conductor, values.conductor);
  assert.equal(other.events[0].preset, 'x-루프');
});

test('F3 machine 있는 파일: runners fallback <super|watch|explain>은 machine.fallback에 쓰고 --preset은 거절, 네 자리는 지금처럼 프리셋', () => {
  const lists = {super: 'codex:gpt-t-astra:high', watch: 'codex:gpt-t-m1:max,codex:gpt-t-m2:max', explain: 'agy:gem-t-high'};
  for (const [role, set] of Object.entries(lists)) {
    const run = write(machineHome(), ['fallback', role], {set});
    assert.equal(run.error, undefined, role);
    assert.deepEqual(run.after.machine.fallback[role].map(item => item.model), set.split(',').map(text => text.split(':')[1]), role);
    assert.deepEqual(run.after.machine.roles, run.before.machine.roles, role);
    assert.equal(JSON.stringify(run.after.presets), JSON.stringify(run.before.presets), role);
    const refused = write(machineHome(), ['fallback', role], {set, preset: 'B'});
    assert.match(refused.error?.message ?? '', /기계 공통 자리.*프리셋을 받지 않는다/, role);
    unchanged(refused);
  }
  // 비우면 그 목록 칸이 없어진다. "바뀐 것이 없다"는 machine 목록과 견준다(프리셋에 남은 옛 목록이 아니라).
  const emptied = write(machineHome(), ['fallback', 'watch'], {set: ''});
  assert.equal(emptied.after.machine.fallback.watch, undefined);
  const same = write(machineHome(), ['fallback', 'watch'], {set: MACHINE.fallback.watch.map(item => `${item.runner}:${item.model}:${item.effort}`).join(',')});
  assert.match(same.error?.message ?? '', /바뀐 것이 없다/);
  const presetList = machineShaped().presets.B.fallback.watch.map(item => `${item.runner}:${item.model}:${item.effort}`).join(',');
  assert.equal(write(machineHome(), ['fallback', 'watch'], {set: presetList}).error, undefined);
  // 네 자리: 프리셋에 쓰고 machine은 그대로, --preset도 받는다.
  for (const [role, set] of [['reviewer', 'claude:claude-t-fable:high'], ['worker-hard', 'codex:gpt-t-sol:high'], ['worker', 'codex:gpt-t-sol:medium'],
    ['conductor', 'codex:gpt-t-sol:high']]) {
    const run = write(machineHome(), ['fallback', role], {set});
    assert.equal(run.error, undefined, role);
    assert.equal(run.after.presets.B.fallback[role][0].model, set.split(':')[1], role);
    assert.deepEqual(run.after.machine, run.before.machine, role);
    assert.equal(run.events[0].preset, 'B', role);
  }
  assert.equal(write(machineHome(), ['fallback', 'reviewer'], {set: 'codex:gpt-t-sol:low', preset: 'B-x'}).events[0].preset, 'B-x');
});

test('F4 machine 있는 파일: 시니어 저장(목록·한 명·화면의 목록 조작)은 machine.roles.senior에 쓴다', async () => {
  const list = write(machineHome(), ['set', 'senior'], {set: 'codex:gpt-t-sol:high,agy:gem-t-xhigh'});
  assert.deepEqual(list.after.machine.roles.senior, [c('codex', 'gpt-t-sol', 'high'), c('agy', 'gem-t-xhigh')]);
  assert.equal(JSON.stringify(list.after.presets), JSON.stringify(list.before.presets));
  assert.deepEqual([list.events[0].role, list.events[0].before, list.events[0].after], ['senior', MACHINE.roles.senior, list.after.machine.roles.senior]);
  // 화면의 시니어 목록 조작은 machine 목록(프리셋 B에 남은 옛 목록과 다르다)을 읽어 고친다.
  const home = machineHome(), before = presetsText(home);
  const response = await withWall(home, post => post('/runners/fallback', {role: 'senior', op: 'remove:1'}));
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.deepEqual(fileJson(home).machine.roles.senior, [MACHINE.roles.senior[1]]);
  assert.equal(presetsText(home), before);
});

test('F5 비교 모드가 켜져 있어도 기계 공통 쓰기는 잠기지 않고, 네 자리 값 쓰기는 지금처럼 잠긴다', () => {
  const compared = () => machineHome(comparing);
  for (const [argv, flags] of [[['set', 'watch'], VALUES.watch], [['set', 'super'], VALUES.super], [['set', 'explain'], VALUES.explain],
    [['set', 'secretary'], VALUES.secretary], [['set', 'secretary'], {clear: true}], [['set', 'senior'], {set: 'agy:gem-t-xhigh'}],
    [['fallback', 'watch'], {set: 'codex:gpt-t-m1:max'}], [['fallback', 'super'], {set: ''}]]) {
    const run = write(compared(), argv, flags);
    assert.equal(run.error, undefined, `${argv.join(' ')} ${JSON.stringify(flags)}`);
    assert.equal(run.after.revision, REVISION + 1);
    // 비교 대조가 보는 것(비교 중인 프리셋의 roles)이 그대로다.
    assert.equal(JSON.stringify(run.after.presets), JSON.stringify(run.before.presets));
    assert.equal(run.after.compare.enabled, true);
  }
  for (const [argv, flags] of [[['set', 'worker'], c('claude', 'claude-t-opus', 'medium')], [['set', 'conductor'], c('claude', 'claude-t-sonnet', 'medium')],
    [['set', 'worker-hard'], {clear: true}]]) {
    const run = write(compared(), argv, flags);
    assert.match(run.error?.message ?? '', /비교 중인 프리셋 B은 바꿀 수 없다/, argv.join(' '));
    unchanged(run);
  }
});

test('F6 기계 공통 쓰기의 설정 변경 사건: scope가 machine이고 preset 칸이 없으며, 계열 경고가 프리셋 기준으로 돌지 않는다', () => {
  for (const [argv, flags, action] of [[['set', 'watch'], VALUES.watch, 'set'], [['set', 'senior'], {set: 'agy:gem-t-xhigh'}, 'set'],
    [['set', 'secretary'], {clear: true}, 'set'], [['fallback', 'watch'], {set: 'codex:gpt-t-m1:max'}, 'fallback']]) {
    const run = write(machineHome(), argv, flags);
    assert.equal(run.events.length, 1);
    const [event] = run.events;
    assert.deepEqual([event.kind, event.action, event.scope, event.revision], ['runner-settings', action, 'machine', REVISION + 1], argv.join(' '));
    assert.equal(Object.hasOwn(event, 'preset'), false, 'preset 칸은 null로도 두지 않는다');
    assert.equal(Object.hasOwn(event, 'warnings'), false);
    assert.equal(event.role, argv[1]);
  }
  // 활성 프리셋의 작업자·검수자가 같은 계열인 파일(손으로 만든 상태): 프리셋에 쓰는 저장은 계열 검사에 걸리지만 기계 공통 쓰기는 걸리지 않는다.
  const conflict = value => { value.presets.B.roles.worker = c('codex', 'gpt-t-astra', 'high'); return value; };
  const machine = write(machineHome(conflict), ['set', 'watch'], VALUES.watch);
  assert.equal(machine.error, undefined);
  assert.equal(machine.result.warnings, undefined);
  const control = write(homeWith(conflict(opsShaped()), 'kadan-machine-write-c-'), ['set', 'watch'], VALUES.watch);
  assert.match(control.error?.message ?? '', /같은 계열/);
});

test('F7 기계 공통 쓰기의 값 검사는 자리 저장과 같다: 감시 AI는 codex만, 비서는 다시 열 수 있는 실행기만, 등록 밖·막은 모델 거절', () => {
  const refused = (argv, flags, pattern, change) => {
    const run = write(machineHome(change), argv, flags);
    assert.match(run.error?.message ?? '', pattern, `${argv.join(' ')} ${JSON.stringify(flags)}`);
    unchanged(run);
  };
  // 글자까지 같은 거절 문구(origin/main 기준값의 같은 입력과 대조).
  const sameAsBefore = (name, argv, flags) => {
    const run = write(machineHome(), argv, flags);
    assert.equal(run.error?.message, BASELINE[name].error, name);
    unchanged(run);
  };
  sameAsBefore('set watch(codex 아님)', ['set', 'watch'], {runner: 'claude', model: 'claude-t-sonnet', effort: 'high'});
  sameAsBefore('set watch(등록 밖 모델)', ['set', 'watch'], {runner: 'codex', model: 'gpt-t-none', effort: 'low'});
  sameAsBefore('set senior 목록(같은 항목 둘)', ['set', 'senior'], {set: 'codex:gpt-t-sol:high,codex:gpt-t-sol:low'});
  sameAsBefore('set super --clear', ['set', 'super'], {clear: true});
  sameAsBefore('fallback watch(codex 아님)', ['fallback', 'watch'], {set: 'claude:claude-t-sonnet:high'});
  sameAsBefore('fallback explain(둘)', ['fallback', 'explain'], {set: 'agy:gem-t-xhigh,agy:gem-t-high'});
  sameAsBefore('fallback senior', ['fallback', 'senior'], {set: 'codex:gpt-t-sol:high'});
  sameAsBefore('fallback secretary', ['fallback', 'secretary'], {set: 'codex:gpt-t-sol:high'});
  // 막은 모델: 전역 차단과 그 자리만 막은 차단 둘 다.
  const block = roles => value => { value.blocked.push({model: 'gpt-t-luna', ...(roles ? {roles} : {}), reason: '시험으로 막음'}); return value; };
  refused(['set', 'watch'], VALUES.watch, /정책으로 막은 모델: gpt-t-luna/, block());
  refused(['set', 'watch'], VALUES.watch, /정책으로 막은 모델: gpt-t-luna/, block(['watch']));
  refused(['fallback', 'watch'], {set: 'codex:gpt-t-luna:low'}, /폴백 1번: 정책으로 막은 모델: gpt-t-luna/, block(['watch']));
  assert.equal(write(machineHome(block(['reviewer'])), ['set', 'watch'], VALUES.watch).error, undefined);
  // 비서: 같은 대화로 다시 열 수 없는 실행기(resume 틀이 없는 실행기)는 거절.
  const noResume = value => { delete value.runners.agy.resume; return value; };
  refused(['set', 'secretary'], {runner: 'agy', model: 'gem-t-high'}, /비서 자리는 같은 대화로 다시 열 수 있는 실행기만/, noResume);
  // 비서를 비우면 machine에서 비워지고(대체 후보는 원래 없다), 이미 비어 있으면 지금과 같은 거절이다.
  const cleared = write(machineHome(), ['set', 'secretary'], {clear: true});
  assert.equal(Object.hasOwn(cleared.after.machine.roles, 'secretary'), false);
  assert.deepEqual([cleared.events[0].before, cleared.events[0].after], [MACHINE.roles.secretary, null]);
  refused(['set', 'secretary'], {clear: true}, /바뀐 것 없음 — 이미 비어 있다/, value => { delete value.machine.roles.secretary; return value; });
});

const NEW_MACHINE = {
  roles: {super: c('codex', 'gpt-t-sol', 'high'), watch: c('codex', 'gpt-t-luna', 'low'), senior: [c('agy', 'gem-t-xhigh')],
    explain: c('agy', 'gem-t-high'), secretary: c('codex', 'gpt-t-astra', 'high')},
  fallback: {super: [c('claude', 'claude-t-opus', 'high')], watch: [c('codex', 'gpt-t-m1', 'max'), c('codex', 'gpt-t-m2', 'max')]},
};
const saveMachine = (post, value = NEW_MACHINE, fields = {}) => post('/runners/machine-save', {value: JSON.stringify(value), ...fields});

test('F8 POST /runners/machine-save: 다섯 자리와 대체 후보 한 벌을 한 번에 저장한다(비교 잠금 없음, 사건 machine-save·scope machine)', async () => {
  for (const change of [value => value, comparing]) {
    const home = machineHome(value => { change(value); value.machine.migratedFrom = {preset: 'B', revision: 100, at: '2026-01-01T00:00:00.000Z'}; return value; });
    const before = fileJson(home);
    const response = await withWall(home, post => saveMachine(post));
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.result.revision, REVISION + 1);
    const after = fileJson(home);
    assert.equal(after.revision, REVISION + 1);
    assert.deepEqual(after.machine.roles, NEW_MACHINE.roles);
    // 보내지 않은 목록(설명 AI 대체 후보)은 비워진다: 한 벌을 통째로 바꾼다.
    assert.deepEqual(after.machine.fallback, NEW_MACHINE.fallback);
    // roles·fallback 밖의 machine 칸은 그대로 둔다.
    assert.deepEqual(after.machine.migratedFrom, before.machine.migratedFrom);
    assert.equal(JSON.stringify(after.presets), JSON.stringify(before.presets));
    const events = wallEvents(home);
    assert.equal(events.length, 1);
    assert.deepEqual([events[0].action, events[0].scope, events[0].by, events[0].revision], ['machine-save', 'machine', '사람', REVISION + 1]);
    assert.equal(Object.hasOwn(events[0], 'preset'), false);
    assert.equal(Object.hasOwn(events[0], 'warnings'), false);
    assert.deepEqual(events[0].before, {roles: before.machine.roles, fallback: before.machine.fallback});
    assert.deepEqual(events[0].after, NEW_MACHINE);
  }
});

test('F8 machine-save: revision이 어긋나면 프리셋 저장과 같은 충돌 응답, 다섯 자리 밖 키·검사에 걸린 값·이유 없음은 거절하고 아무것도 쓰지 않는다', async () => {
  const home = machineHome(), text = fileText(home);
  await withWall(home, async post => {
    const stale = {revision: String(REVISION - 1)};
    const conflict = await saveMachine(post, NEW_MACHINE, stale);
    const fourOnly = {label: '시험 기본', roles: Object.fromEntries(FOUR.map(role => [role, fileJson(home).presets.B.roles[role]]))};
    const presetConflict = await post('/runners/preset-save', {preset: 'B', value: JSON.stringify(fourOnly), ...stale});
    assert.deepEqual([conflict.status, conflict.body], [presetConflict.status, presetConflict.body]);
    assert.match(conflict.body, /설정이 바뀌었다\(현재 revision 121\)/);
    const refused = async (value, pattern, fields) => {
      const response = await saveMachine(post, value, fields);
      assert.equal(response.status, 409, JSON.stringify(value).slice(0, 80));
      assert.match(String(response.body), pattern);
    };
    await refused({...NEW_MACHINE, roles: {...NEW_MACHINE.roles, worker: c('claude', 'claude-t-opus', 'high')}}, /기계 공통 자리가 아니다.*worker/);
    await refused({...NEW_MACHINE, fallback: {...NEW_MACHINE.fallback, reviewer: [c('codex', 'gpt-t-sol', 'high')]}}, /기계 공통 자리가 아니다.*reviewer/);
    await refused({...NEW_MACHINE, fallback: {senior: [c('codex', 'gpt-t-sol', 'high')]}}, /대체 후보를 둘 수 없는/);
    await refused({...NEW_MACHINE, fallback: {secretary: [c('codex', 'gpt-t-sol', 'high')]}}, /대체 후보를 둘 수 없는/);
    await refused({...NEW_MACHINE, label: '덤'}, /roles·fallback만/);
    await refused({roles: []}, /roles/);
    await refused({...NEW_MACHINE, roles: {...NEW_MACHINE.roles, watch: c('claude', 'claude-t-sonnet', 'high')}}, /감시 AI는 codex 실행기만/);
    await refused({...NEW_MACHINE, roles: {...NEW_MACHINE.roles, super: c('codex', 'gpt-t-none', 'high')}}, /고를 수 없는 모델: gpt-t-none/);
    await refused({...NEW_MACHINE, roles: {...NEW_MACHINE.roles, senior: [c('agy', 'gem-t-high'), c('agy', 'gem-t-high')]}}, /시니어가 두 번/);
    await refused({...NEW_MACHINE, fallback: {explain: [c('agy', 'gem-t-xhigh'), c('claude', 'claude-t-opus')]}}, /설명 AI.*대체 후보는 1개까지/);
    await refused({...NEW_MACHINE, fallback: {watch: [c('codex', 'gpt-t-m1', 'max'), c('codex', 'gpt-t-m1', 'max')]}}, /같은 폴백 항목이 두 번/);
    await refused(NEW_MACHINE, /이유가 필요하다/, {reason: ''});
    const broken = await post('/runners/machine-save', {value: '{깨짐'});
    assert.equal(broken.status, 409);
  });
  assert.equal(fileText(home), text);
  assert.deepEqual(wallEvents(home), []);
});

test('G1 machine-save: 단일 자리 저장이 비우기를 거절하는 자리(슈퍼감독·감시 AI·시니어·설명 AI)를 빼거나 비우면 거절하고 아무것도 쓰지 않는다', async () => {
  const {secretary: _secretary, ...four} = NEW_MACHINE.roles;
  const without = role => Object.fromEntries(Object.entries(NEW_MACHINE.roles).filter(([key]) => key !== role));
  const home = machineHome(), text = fileText(home);
  await withWall(home, async post => {
    const refused = async (value, pattern) => {
      const response = await saveMachine(post, value);
      assert.equal(response.status, 409, JSON.stringify(value).slice(0, 90));
      assert.match(String(response.body), /비울 수 없는 자리/);
      assert.match(String(response.body), pattern);
    };
    // 빈 한 벌: 지금 값이 있는 네 자리가 모두 걸린다(비서는 비울 수 있어 걸리지 않는다).
    await refused({roles: {}}, /super, watch, senior, explain/);
    await refused({roles: {secretary: NEW_MACHINE.roles.secretary}}, /super, watch, senior, explain/);
    for (const role of ['super', 'watch', 'senior', 'explain']) {
      await refused({roles: without(role), fallback: NEW_MACHINE.fallback}, new RegExp(`비울 수 없는 자리[^—]*— ${role}\\b`));
      await refused({roles: {...NEW_MACHINE.roles, [role]: null}}, new RegExp(`— ${role}\\b`));
    }
    // 다른 꼴의 빈 값(빈 목록·빈 객체·빈 글)도 저장되지 않는다. 이 꼴들은 모양·목록 검사가 거절한다(거절 글은 다르다).
    for (const roles of [{...NEW_MACHINE.roles, senior: []}, {...NEW_MACHINE.roles, watch: {}}, {...NEW_MACHINE.roles, super: ''},
      {...NEW_MACHINE.roles, explain: []}]) {
      const response = await saveMachine(post, {roles});
      assert.equal(response.status, 409, JSON.stringify(roles).slice(0, 90));
    }
  });
  assert.equal(fileText(home), text);
  assert.deepEqual(wallEvents(home), []);
  // 기준: 단일 자리 저장도 같은 자리의 비우기를 거절한다(같은 규칙).
  for (const role of ['super', 'watch', 'senior', 'explain'])
    assert.match(write(machineHome(), ['set', role], {clear: true}).error?.message ?? '', /--clear는 worker-hard·secretary 자리에만 쓴다/, role);
  // 비울 수 있는 자리(비서)만 뺀 한 벌은 저장되고 비서가 비워진다. 대체 후보 목록은 빼면 비워진다(runners fallback --set ''와 같다).
  const cleared = machineHome();
  const response = await withWall(cleared, post => saveMachine(post, {roles: four}));
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.deepEqual(fileJson(cleared).machine.roles, four);
  assert.deepEqual(fileJson(cleared).machine.fallback, {});
  assert.equal(fileJson(cleared).revision, REVISION + 1);
  // 지금 비어 있는 자리는 빼도 된다(비우는 것이 아니다).
  const noExplain = machineHome(value => { delete value.machine.roles.explain; return value; });
  const kept = await withWall(noExplain, post => saveMachine(post, {roles: without('explain'), fallback: NEW_MACHINE.fallback}));
  assert.equal(kept.status, 200, JSON.stringify(kept.body));
  assert.equal(Object.hasOwn(fileJson(noExplain).machine.roles, 'explain'), false);
});

test('F8 machine-save: 막은 모델과 비서의 다시 열 수 없는 실행기는 거절한다', async () => {
  // 비서: 같은 대화로 다시 열 수 없는 실행기는 한 벌 저장에서도 거절한다(자리 저장과 같은 검사).
  const noResumeHome = machineHome(value => { delete value.runners.agy.resume; return value; });
  const secretary = await withWall(noResumeHome, post => saveMachine(post, {...NEW_MACHINE, roles: {...NEW_MACHINE.roles, secretary: c('agy', 'gem-t-high')}}));
  assert.equal(secretary.status, 409);
  assert.match(secretary.body, /비서 자리는 같은 대화로 다시 열 수 있는 실행기만/);
  assert.equal(fileJson(noResumeHome).revision, REVISION);
  const blockedHome = machineHome(value => { value.blocked.push({model: 'gpt-t-luna', roles: ['watch'], reason: '시험으로 막음'}); return value; });
  const blocked = await withWall(blockedHome, post => saveMachine(post));
  assert.equal(blocked.status, 409);
  assert.match(blocked.body, /정책으로 막은 모델: gpt-t-luna/);
  assert.equal(fileJson(blockedHome).revision, REVISION);
});

test('F8 machine 없는 파일의 machine-save는 거절한다(아직 나누지 않음)', async () => {
  const home = homeWith(opsShaped(), 'kadan-machine-write-n-'), text = fileText(home);
  const response = await withWall(home, post => saveMachine(post));
  assert.equal(response.status, 409);
  assert.match(response.body, /아직 나누지 않/);
  assert.equal(fileText(home), text);
  assert.deepEqual(wallEvents(home), []);
});

test('F9 POST /runners/preset-save: machine 있는 파일에 다섯 자리가 든 한 벌이 오면 거절하고(화면을 새로 고치세요), 네 자리만이면 저장한다', async () => {
  const home = machineHome(), text = fileText(home), settings = fileJson(home);
  const fourOnly = {label: '시험 기본', roles: Object.fromEntries(FOUR.map(role => [role, settings.presets.B.roles[role]])),
    fallback: {reviewer: settings.presets.B.fallback.reviewer, 'worker-hard': settings.presets.B.fallback['worker-hard']}};
  fourOnly.roles.worker = c('claude', 'claude-t-opus', 'medium');
  await withWall(home, async post => {
    const save = value => post('/runners/preset-save', {preset: 'B', value: JSON.stringify(value)});
    const refusedSets = [nineSlotSet(settings), {...fourOnly, roles: {...fourOnly.roles, watch: c('codex', 'gpt-t-luna', 'low')}},
      {...fourOnly, roles: {...fourOnly.roles, secretary: c('codex', 'gpt-t-astra', 'high')}},
      {...fourOnly, fallback: {...fourOnly.fallback, watch: [c('codex', 'gpt-t-m1', 'max')]}},
      {...fourOnly, fallback: {...fourOnly.fallback, super: [c('codex', 'gpt-t-sol', 'high')]}}];
    for (const value of refusedSets) {
      const response = await save(value);
      assert.equal(response.status, 409, JSON.stringify(Object.keys(value.roles)));
      assert.match(response.body, /화면을 새로 고치세요/);
      assert.match(response.body, /기계 공통 자리/);
    }
    assert.equal(fileText(home), text);
    assert.deepEqual(wallEvents(home), []);
    const saved = await save(fourOnly);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
  });
  const after = fileJson(home);
  assert.deepEqual(after.presets.B, fourOnly);
  assert.deepEqual(after.machine, settings.machine);
  assert.deepEqual(wallEvents(home).map(event => [event.action, event.preset]), [['preset-import', 'B']]);
});

test('F10 옛 화면 주소 /runners/set·/runners/fallback: machine 있는 파일에서 다섯 자리는 machine으로, 네 자리는 지금처럼 프리셋으로', async () => {
  const wall = async (pathname, fields, change) => {
    const home = machineHome(change), before = fileJson(home);
    const response = await withWall(home, post => post(pathname, fields));
    return {response, before, after: fileJson(home), events: wallEvents(home)};
  };
  const set = await wall('/runners/set', {role: 'watch', runner: 'codex', model: 'gpt-t-luna', effort: 'low'});
  assert.equal(set.response.status, 200, JSON.stringify(set.response.body));
  assert.deepEqual(set.after.machine.roles.watch, c('codex', 'gpt-t-luna', 'low'));
  assert.equal(JSON.stringify(set.after.presets), JSON.stringify(set.before.presets));
  assert.deepEqual([set.events[0].scope, Object.hasOwn(set.events[0], 'preset')], ['machine', false]);
  const worker = await wall('/runners/set', {role: 'worker', runner: 'claude', model: 'claude-t-opus', effort: 'medium'});
  assert.deepEqual(worker.after.presets.B.roles.worker, c('claude', 'claude-t-opus', 'medium'));
  assert.deepEqual(worker.after.machine, worker.before.machine);
  // 대체 후보 조작은 machine 목록을 읽어 고친다. 프리셋 B에 남은 옛 감시 AI 목록(2개)이 아니라 machine 목록(3개)이 기준이다.
  const removed = await wall('/runners/fallback', {role: 'watch', op: 'remove:1'});
  assert.equal(removed.response.status, 200, JSON.stringify(removed.response.body));
  assert.deepEqual(removed.after.machine.fallback.watch, MACHINE.fallback.watch.slice(1));
  assert.equal(JSON.stringify(removed.after.presets), JSON.stringify(removed.before.presets));
  const moved = await wall('/runners/fallback', {role: 'watch', op: 'up:3'});
  assert.deepEqual(moved.after.machine.fallback.watch, [MACHINE.fallback.watch[0], MACHINE.fallback.watch[2], MACHINE.fallback.watch[1]]);
  const added = await wall('/runners/fallback', {role: 'super', op: 'add', runner: 'codex', model: 'gpt-t-astra', effort: 'high'});
  assert.deepEqual(added.after.machine.fallback.super, [...MACHINE.fallback.super, c('codex', 'gpt-t-astra', 'high')]);
  const reviewer = await wall('/runners/fallback', {role: 'reviewer', op: 'up:2'});
  assert.deepEqual(reviewer.after.presets.B.fallback.reviewer.map(item => item.model), ['claude-t-fable', 'gpt-t-astra', 'gem-t-high']);
  assert.deepEqual(reviewer.after.machine, reviewer.before.machine);
  assert.equal(reviewer.events[0].preset, 'B');
});

// 다른 기계에서 온 프리셋 파일: 아홉 자리 + 대체 후보. 감시 AI·슈퍼감독 모델은 이 기계에 없고, 시니어 모델은 이 기계에서 막혀 있다.
function foreignFile() {
  const data = exportedOf(opsShaped());
  data.preset.roles.watch = c('codex', 'gpt-t-elsewhere', 'low');
  data.preset.roles.super = c('elsewhere-runner', 'model-elsewhere');
  data.preset.roles.senior = [c('codex', 'gpt-t-banned', 'high')];
  data.preset.fallback.explain = [c('agy', 'gem-t-elsewhere')];
  return data;
}
const DROPPED = ['super', 'watch', 'senior', 'explain', 'secretary', 'watch 대체 후보', 'explain 대체 후보'];
const banned = value => { value.blocked.push({model: 'gpt-t-banned', reason: '시험으로 막음'}); return value; };

test('F11 프리셋 가져오기(machine 있는 파일): 다섯 자리는 이 기계의 검사 전에 걸러 내고 버린 자리를 알린다(없는 모델·막은 모델이어도 거절되지 않는다)', () => {
  const importFile = (data, flags, home = machineHome(banned)) => {
    const file = `${fs.mkdtempSync(`${home}-file-`)}/preset.json`;
    fs.writeFileSync(file, JSON.stringify(data));
    return write(home, ['import', file], flags);
  };
  const run = importFile(foreignFile(), {as: '새것'});
  assert.equal(run.error, undefined);
  assert.deepEqual(run.result.dropped, DROPPED);
  assert.deepEqual([run.result.imported, run.result.revision], ['새것', REVISION + 1]);
  const source = opsShaped().presets['B-x'];
  assert.deepEqual(Object.keys(run.after.presets['새것'].roles), FOUR);
  assert.deepEqual(run.after.presets['새것'].roles, Object.fromEntries(FOUR.map(role => [role, source.roles[role]])));
  assert.deepEqual(Object.keys(run.after.presets['새것'].fallback).sort(), ['reviewer', 'worker', 'worker-hard']);
  assert.deepEqual(run.after.machine, run.before.machine);
  assert.deepEqual(run.events[0].dropped, DROPPED);
  assert.equal(run.events[0].preset, '새것');
  // 같은 이름 교체(--replace)도 같다.
  const replaced = importFile(foreignFile(), {replace: true});
  assert.deepEqual(replaced.result.dropped, DROPPED);
  assert.deepEqual(Object.keys(replaced.after.presets['B-x'].roles), FOUR);
  // 네 자리의 검사는 그대로다: 작업자 모델이 이 기계에 없으면 지금처럼 거절한다.
  const data = foreignFile();
  data.preset.roles.worker = c('codex', 'gpt-t-elsewhere', 'low');
  const refused = importFile(data, {as: '새것'});
  assert.match(refused.error?.message ?? '', /가져오기 거절: 이 기계에 아직 없는 것이 있다/);
  assert.doesNotMatch(refused.error.message, /watch|super|senior|elsewhere-runner/);
  unchanged(refused);
  // 다섯 자리가 없는 파일은 버린 자리가 없다.
  const four = foreignFile();
  for (const role of FIVE) { delete four.preset.roles[role]; delete four.preset.fallback[role]; }
  assert.deepEqual(importFile(four, {as: '새것'}).result.dropped, []);
  // machine 없는 파일에서는 지금처럼 다섯 자리의 없는 모델 때문에 통째로 거절한다(응답에 새 칸도 없다).
  const old = importFile(foreignFile(), {as: '새것'}, homeWith(banned(opsShaped()), 'kadan-machine-write-o-'));
  assert.match(old.error?.message ?? '', /가져오기 거절: 이 기계에 아직 없는 것이 있다/);
});

test('F11 화면 가져오기(machine 있는 파일): 응답에 버린 자리 목록이 실린다', async () => {
  const home = machineHome(banned);
  const response = await withWall(home, post => post('/runners/preset-import', {file: JSON.stringify(foreignFile()), as: '새것'}));
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.deepEqual(response.body.result.dropped, DROPPED);
  assert.equal(response.body.result.imported, '새것');
  assert.deepEqual(Object.keys(fileJson(home).presets['새것'].roles), FOUR);
});

test('F12 프리셋 내보내기·복제(machine 있는 파일): 네 자리와 그 대체 후보만 다루고, 함께 싣는 실행기 목록도 네 자리 기준이다', async () => {
  // 프리셋 P: 네 자리는 claude·agy만 쓰고 codex는 남아 있는 옛 다섯 자리 값·대체 후보에만 있다.
  const withP = value => {
    value.presets.P = {label: '시험 P', roles: {conductor: c('claude', 'claude-t-opus', 'high'), worker: c('claude', 'claude-t-sonnet', 'high'),
      reviewer: c('agy', 'gem-t-high'), super: c('codex', 'gpt-t-sol', 'high'), watch: c('codex', 'gpt-t-terra', 'low'),
      senior: [c('codex', 'gpt-t-astra', 'high')], explain: c('claude', 'claude-t-haiku'), secretary: c('codex', 'gpt-t-luna', 'low')},
      fallback: {reviewer: [c('agy', 'gem-t-xhigh')], watch: [c('codex', 'gpt-t-m1', 'max')], super: [c('codex', 'gpt-t-astra', 'low')]}};
    return value;
  };
  const exported = write(machineHome(withP), ['export', 'P']);
  assert.deepEqual(Object.keys(exported.result.preset.roles), ['conductor', 'worker', 'reviewer']);
  assert.deepEqual(exported.result.preset.fallback, {reviewer: [c('agy', 'gem-t-xhigh')]});
  assert.deepEqual(exported.result.runners, ['claude', 'agy']);
  unchanged(exported);
  // machine 없는 같은 파일은 지금처럼 아홉 자리와 codex까지 싣는다.
  const old = write(homeWith(withP(opsShaped()), 'kadan-machine-write-o-'), ['export', 'P']);
  assert.deepEqual(Object.keys(old.result.preset.roles).sort(), ['conductor', 'explain', 'reviewer', 'secretary', 'senior', 'super', 'watch', 'worker']);
  assert.deepEqual(old.result.runners, ['codex', 'claude', 'agy']);
  // 화면 내려받기도 같은 함수다.
  const home = machineHome(withP);
  const download = await withWall(home, post => post('/runners/preset-export', {preset: 'P'}));
  assert.deepEqual(Object.keys(JSON.parse(download.body.result.text).preset.roles), ['conductor', 'worker', 'reviewer']);
  // 복제: 원본에 다섯 자리 값이 남아 있어도 네 자리와 그 대체 후보만 복제한다. 원본은 그대로다.
  const cloned = write(machineHome(withP), ['preset', 'add', '복제'], {from: 'P'});
  assert.equal(cloned.error, undefined);
  assert.deepEqual(cloned.after.presets['복제'], {label: 'P 복사', roles: Object.fromEntries(['conductor', 'worker', 'reviewer']
    .map(role => [role, cloned.before.presets.P.roles[role]])), fallback: {reviewer: [c('agy', 'gem-t-xhigh')]}});
  assert.deepEqual(cloned.after.presets.P, cloned.before.presets.P);
  assert.deepEqual(cloned.events[0].after, cloned.after.presets['복제']);
  const active = write(machineHome(), ['preset', 'add', '복제']);
  assert.deepEqual(Object.keys(active.after.presets['복제'].roles), FOUR);
  assert.deepEqual(Object.keys(active.after.presets['복제'].fallback).sort(), ['reviewer', 'worker-hard']);
});

// PR 3b(S17): 화면에 기계 공통 저장 줄이 붙어 단계가 3이 됐다(machine에 쓰고 옛 화면의 다섯 자리 저장을 거절하는 것은 2부터 그대로다).
test('F13 시작 커밋 묶음의 runnerSlots 단계는 3이다(화면에 기계 공통 저장 줄이 있는 단계)', () => {
  assert.equal(RUNNER_SLOTS_LEVEL, 3);
  assert.equal(captureRuntimeVersion().runnerSlots, 3);
});

// ── PR 2 1라운드 수정(기대값 표 G2): 다섯 자리의 키가 값이 빈 목록·null·빈 객체로라도 있으면, 값이 있는 키와 같은 결과다.
test('G2 POST /runners/preset-save(machine 있는 파일): 다섯 자리 키가 빈 목록·null·빈 객체로 와도 거절하고 아무것도 쓰지 않는다', async () => {
  const home = machineHome(), text = fileText(home), settings = fileJson(home);
  const fourOnly = {label: '시험 기본', roles: Object.fromEntries(FOUR.map(role => [role, settings.presets.B.roles[role]])),
    fallback: {reviewer: settings.presets.B.fallback.reviewer, 'worker-hard': settings.presets.B.fallback['worker-hard']}};
  fourOnly.roles.worker = c('claude', 'claude-t-opus', 'medium');
  const empties = [
    {...fourOnly, fallback: {...fourOnly.fallback, watch: []}}, {...fourOnly, fallback: {...fourOnly.fallback, super: null}},
    {...fourOnly, fallback: {...fourOnly.fallback, explain: {}}}, {...fourOnly, fallback: {...fourOnly.fallback, senior: []}},
    {...fourOnly, roles: {...fourOnly.roles, watch: null}}, {...fourOnly, roles: {...fourOnly.roles, senior: []}},
    {...fourOnly, roles: {...fourOnly.roles, secretary: {}}}, {...fourOnly, roles: {...fourOnly.roles, super: ''}},
  ];
  await withWall(home, async post => {
    for (const value of empties) {
      const response = await post('/runners/preset-save', {preset: 'B', value: JSON.stringify(value)});
      assert.equal(response.status, 409, JSON.stringify(value).slice(-120));
      assert.match(String(response.body), /화면을 새로 고치세요/, JSON.stringify(value).slice(-120));
      assert.match(String(response.body), /기계 공통 자리/);
    }
    // 옛 revision이어도 같은 거절이다(값이 있는 키와 같은 결과).
    const stale = await post('/runners/preset-save', {preset: 'B', value: JSON.stringify(empties[0]), revision: String(REVISION - 1)});
    assert.equal(stale.status, 409);
  });
  assert.equal(fileText(home), text);
  assert.deepEqual(wallEvents(home), []);
  // machine 없는 파일은 지금 동작 그대로다: 빈 대체 후보 목록은 버리고 저장한다.
  const old = homeWith(opsShaped(), 'kadan-machine-write-o-');
  const saved = await withWall(old, post => post('/runners/preset-save', {preset: 'B', value: JSON.stringify(empties[0])}));
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(fileJson(old).revision, REVISION + 1);
});

test('G2 프리셋 가져오기(machine 있는 파일): 값이 빈 다섯 자리 키도 걸러 내고 버린 자리에 적는다', () => {
  const importFile = (data, flags, home) => {
    const file = `${fs.mkdtempSync(`${home}-file-`)}/preset.json`;
    fs.writeFileSync(file, JSON.stringify(data));
    return write(home, ['import', file], flags);
  };
  // 네 자리 값 + 빈 다섯 자리 키: 대체 후보 빈 목록, 값 null.
  const data = foreignFile();
  for (const role of FIVE) { delete data.preset.roles[role]; delete data.preset.fallback[role]; }
  data.preset.fallback.watch = [];
  data.preset.fallback.super = [];
  data.preset.roles.secretary = null;
  const run = importFile(structuredClone(data), {as: '새것'}, machineHome(banned));
  assert.equal(run.error, undefined);
  assert.deepEqual(run.result.dropped, ['secretary', 'super 대체 후보', 'watch 대체 후보']);
  assert.deepEqual(run.events[0].dropped, run.result.dropped);
  assert.deepEqual(Object.keys(run.after.presets['새것'].roles), FOUR);
  assert.deepEqual(run.after.machine, run.before.machine);
  // machine 없는 파일은 지금처럼 파일 형식 검사에 걸린다(값이 null인 역할).
  const old = importFile(structuredClone(data), {as: '새것'}, homeWith(banned(opsShaped()), 'kadan-machine-write-o-'));
  assert.match(old.error?.message ?? '', /파일 형식 오류: roles\.secretary/);
  unchanged(old);
  // 거르기가 형식 읽기보다 먼저라, machine 있는 파일에서는 다섯 자리 키의 형식 오류(예: 대체 후보를 둘 수 없는 시니어의 목록)도
  // 파일 전체 거절이 아니라 버린 자리가 된다. machine 없는 파일은 지금처럼 형식 오류로 거절한다.
  const odd = foreignFile();
  odd.preset.fallback.senior = [c('codex', 'gpt-t-sol', 'high')];
  const kept = importFile(structuredClone(odd), {as: '새것'}, machineHome(banned));
  assert.equal(kept.error, undefined);
  assert.deepEqual(kept.result.dropped, [...DROPPED.slice(0, 6), 'senior 대체 후보', 'explain 대체 후보']);
  const oldOdd = importFile(structuredClone(odd), {as: '새것'}, homeWith(banned(opsShaped()), 'kadan-machine-write-o-'));
  assert.match(oldOdd.error?.message ?? '', /파일 형식 오류: 대체 후보를 둘 수 없는 역할 fallback\.senior/);
});

test('G2 가져오기·프리셋 저장: machine 칸의 유무를 잠금 밖에서 읽은 뒤 저장 잠금 안에서 달라져 있으면 저장하지 않고 다시 읽으라고 거절한다', async () => {
  const {importPreset} = await import('../src/runner-export.mjs');
  const home = machineHome(), text = fileText(home), events = [], data = foreignFile();
  // 첫 읽기(잠금 밖)만 machine 없는 내용을 돌려준다: 그 사이에 다른 프로세스가 machine 칸을 만든 상황.
  const real = fs.readFileSync;
  let first = true;
  fs.readFileSync = function (target, ...rest) {
    if (first && String(target).endsWith('runner-settings.json')) { first = false; return JSON.stringify(opsShaped()); }
    return real.call(this, target, ...rest);
  };
  try {
    assert.throws(() => importPreset(home, {data, as: '새것', revision: REVISION, reason: '시험', by: 'tester', record: entry => events.push(entry)}),
      /설정이 바뀌었다\(기계 공통 칸의 유무가 달라졌다\) — 다시 읽고 저장/);
  } finally { fs.readFileSync = real; }
  assert.equal(first, false, '첫 읽기를 바꿔치기했다');
  assert.equal(fileText(home), text);
  assert.deepEqual(events, []);
});
