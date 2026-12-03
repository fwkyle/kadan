// 프리셋 분리 PR 3a "화면 데이터 층"(기대값 표 H2~H7): 설정에 machine 칸이 있으면 화면의 순수 함수가 다섯 자리(슈퍼감독·감시 AI·
// 시니어·설명 AI·비서)를 machine에서 읽고 쓰고, 프리셋 저장 요청에는 네 자리만 싣는다. machine이 없는 설정의 동작(H1)은
// 기존 시험(preset-draft·runner-draft·revert·launch-origin)과 tests/runner-screen-data.test.mjs의 기준값 대조가 본다.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MACHINE_ROLES, compareLocksRole, flatView, hasMachine, isMachineRole, machineSaveFields, machineStamp, presetSlots, slotList, slotValue, splitChanged,
} from '../src/machine-draft.ts';
import {clearPreset, presetSaveFields, presetStamp, stagePreset} from '../src/preset-draft.ts';
import {changedRoles, effortProblems, emptyModelRoles, fallbackLabels, listOf, ownPart} from '../src/runner-draft.ts';
import {COMPARE_LOCK_NOTE, REVERT_COMPARE_NOTE, compareBlocksRevert, describeEvent, eventSlots, planRevert, revertSaveBlock, type SettingsEvent} from '../src/revert.ts';
import {originLine, type LaunchOrigin} from '../src/launch-origin.ts';
import type {Choice, Settings} from '../src/pages/Runners';

const c = (runner: string, model: string, effort?: string): Choice => ({runner, model, ...(effort ? {effort} : {})});
const FIVE = ['super', 'watch', 'senior', 'explain', 'secretary'], FOUR = ['conductor', 'worker', 'worker-hard', 'reviewer'];
const ROLES = [...FOUR, ...FIVE];
const roles: Record<string, string> = {conductor: '감독', worker: '작업자', 'worker-hard': '어려운 일 작업자', reviewer: '검수자', super: '슈퍼감독',
  watch: '감시 AI', senior: '시니어', explain: '설명 AI', secretary: '비서'};
const catalog = {
  codex: {spawn: 'codex -m {model} -c effort={effort}', needsEffort: true,
    models: ['sol', 'astra', 'terra', 'luna', 'm1', 'm2'].map(model => ({model, efforts: ['low', 'medium', 'high']}))},
  claude: {spawn: 'claude --model {model} --effort {effort}', needsEffort: true,
    models: ['opus', 'sonnet', 'fable'].map(model => ({model, efforts: ['low', 'medium', 'high']}))},
  agy: {spawn: 'agy --model {model}', needsEffort: false, models: [{model: 'gem', efforts: []}, {model: 'gem-x', efforts: []}]},
};
const data = {catalog, roles};

// machine 있는 설정. 활성 프리셋 B에는 옛 다섯 자리 값·대체 후보가 남아 있고(쓰이지 않는 값), machine의 값은 그것과 다르다.
const MACHINE = {
  roles: {super: c('claude', 'fable', 'low'), watch: c('codex', 'astra', 'high'), senior: [c('codex', 'terra', 'medium'), c('agy', 'gem')],
    explain: c('claude', 'sonnet', 'low'), secretary: c('codex', 'm2', 'low')},
  fallback: {super: [c('codex', 'sol', 'high')], watch: [c('codex', 'm2', 'low'), c('codex', 'luna', 'high'), c('codex', 'sol', 'low')]},
  migratedFrom: {preset: 'B', revision: 100, at: '2026-01-01T00:00:00.000Z'},
};
const preset = () => ({label: '시험', roles: {
  conductor: c('claude', 'opus', 'high'), worker: c('claude', 'sonnet', 'high'), 'worker-hard': c('claude', 'fable', 'high'), reviewer: c('codex', 'sol', 'high'),
  super: c('claude', 'opus', 'medium'), watch: c('codex', 'terra', 'medium'), senior: [c('codex', 'astra', 'high')], explain: c('agy', 'gem'),
  secretary: c('codex', 'luna', 'medium'),
}, fallback: {reviewer: [c('codex', 'astra', 'high'), c('claude', 'fable', 'high')], watch: [c('codex', 'm1', 'high')], 'worker-hard': [c('codex', 'astra', 'high')]}});
const plainSettings = (rest: Partial<Settings> = {}): Settings => ({revision: 9, activePreset: 'B', blocked: [],
  presets: {B: preset(), X: {roles: {worker: c('agy', 'gem'), reviewer: c('claude', 'opus', 'high')}}}, ...rest});
const machineSettings = (rest: Partial<Settings> = {}): Settings => plainSettings({machine: structuredClone(MACHINE), ...rest});
const comparing = (settings: Settings, presets = ['B', 'X']): Settings => ({...settings, compare: {enabled: true, presets, enabledAt: '2026-01-01T00:00:00.000Z'}});

test('H2 machine 있는 설정: 다섯 자리의 값·대체 후보는 machine에서, 네 자리는 활성 프리셋에서 읽는다(프리셋에 남은 옛 값은 무시)', () => {
  const settings = machineSettings();
  assert.equal(hasMachine(settings), true);
  assert.deepEqual(MACHINE_ROLES, FIVE);
  for (const role of FIVE) {
    assert.equal(isMachineRole(settings, role), true, role);
    assert.deepEqual(slotValue(settings, role), MACHINE.roles[role as keyof typeof MACHINE.roles], role);
    assert.equal(ownPart(settings, role, false), JSON.stringify(MACHINE.roles[role as keyof typeof MACHINE.roles]), role);
  }
  for (const role of FOUR) {
    assert.equal(isMachineRole(settings, role), false, role);
    assert.deepEqual(slotValue(settings, role), preset().roles[role as keyof ReturnType<typeof preset>['roles']], role);
  }
  // 대체 후보·시니어 목록: 기계 공통 자리는 machine 목록(프리셋 B의 watch 목록 1개가 아니라 machine의 3개).
  assert.deepEqual(slotList(settings, 'watch'), MACHINE.fallback.watch);
  assert.deepEqual(listOf(settings, 'watch'), MACHINE.fallback.watch);
  assert.deepEqual(listOf(settings, 'senior'), MACHINE.roles.senior);
  assert.deepEqual(listOf(settings, 'explain'), []);
  assert.deepEqual(listOf(settings, 'reviewer'), preset().fallback.reviewer);
  assert.deepEqual(fallbackLabels(settings, 'watch'), ['codex / m2 / low', 'codex / luna / high', 'codex / sol / low']);
  assert.deepEqual(fallbackLabels(settings, 'senior'), ['codex / terra / medium', 'agy / gem']);
  // machine에서 비운 자리는 프리셋에 남은 값으로 되살아나지 않는다.
  const emptied = machineSettings();
  delete emptied.machine!.roles.secretary;
  assert.equal(slotValue(emptied, 'secretary'), undefined);
  // machine 없는 설정은 지금처럼 아홉 자리 모두 활성 프리셋에서 읽는다.
  const old = plainSettings();
  assert.equal(hasMachine(old), false);
  for (const role of ROLES) assert.equal(isMachineRole(old, role), false, role);
  assert.deepEqual(slotValue(old, 'watch'), preset().roles.watch);
  assert.deepEqual(listOf(old, 'watch'), preset().fallback.watch);
});

test('H2 편집 칸용 한 벌(flatView): 아홉 자리가 풀린 모양이고, 두 번 적용해도 같으며, 직접 읽기와 도우미 읽기가 같은 값이다', () => {
  const settings = machineSettings();
  const flat = flatView(settings);
  // machine 칸이 없는 모양이라, 활성 프리셋을 직접 읽는 옛 코드(RunnerForm)와 도우미가 같은 값을 낸다.
  assert.equal(hasMachine(flat), false);
  for (const role of ROLES) {
    assert.deepEqual(flat.presets[flat.activePreset].roles[role], slotValue(settings, role), role);
    assert.deepEqual(listOf(flat, role), listOf(settings, role), role);
    assert.equal(ownPart(flat, role, false), ownPart(settings, role, false), role);
    assert.equal(ownPart(flat, role, true), ownPart(settings, role, true), role);
  }
  assert.deepEqual(flat.presets.B.fallback, {reviewer: preset().fallback.reviewer, 'worker-hard': preset().fallback['worker-hard'], ...MACHINE.fallback});
  assert.deepEqual(flatView(flat), flat);
  assert.equal(flat.revision, settings.revision);
  // 원본은 그대로이고, 다른 프리셋은 건드리지 않는다.
  assert.deepEqual(settings, machineSettings());
  assert.deepEqual(flat.presets.X, settings.presets.X);
  // machine 없는 설정은 받은 객체 그대로 돌려준다(지금과 같다).
  const old = plainSettings();
  assert.equal(flatView(old), old);
});

test('H3 machine 있는 설정의 변경안: 다섯 자리 편집은 machine 쪽, 네 자리 편집은 프리셋 쪽에 들어가 둘로 나뉜다', () => {
  const saved = machineSettings();
  let draft = stagePreset(saved, 'worker', false, c('claude', 'opus', 'medium'), 'add');
  draft = stagePreset(draft, 'reviewer', true, c('agy', 'gem'), 'add');
  const presetOnly = JSON.stringify(draft.presets);
  draft = stagePreset(draft, 'watch', false, c('codex', 'luna', 'low'), 'add');
  draft = stagePreset(draft, 'watch', true, c('codex', 'm1', 'high'), 'replace:2');
  draft = stagePreset(draft, 'super', true, c('claude', 'opus', 'high'), 'add');
  draft = stagePreset(draft, 'senior', true, c('agy', 'gem-x'), 'add');
  draft = stagePreset(draft, 'senior', true, c('agy', 'gem-x'), 'remove:1');
  draft = stagePreset(draft, 'explain', true, c('agy', 'gem-x'), 'add');
  draft = clearPreset(draft, 'secretary');
  // 다섯 자리 편집은 프리셋을 건드리지 않는다(프리셋에 남은 옛 값도 그대로).
  assert.equal(JSON.stringify(draft.presets), presetOnly);
  assert.deepEqual(draft.machine!.roles.watch, c('codex', 'luna', 'low'));
  assert.deepEqual(draft.machine!.fallback!.watch, [MACHINE.fallback.watch[0], c('codex', 'm1', 'high'), MACHINE.fallback.watch[2]]);
  assert.deepEqual(draft.machine!.fallback!.super, [...MACHINE.fallback.super, c('claude', 'opus', 'high')]);
  assert.deepEqual(draft.machine!.roles.senior, [c('agy', 'gem'), c('agy', 'gem-x')]);
  assert.deepEqual(draft.machine!.fallback!.explain, [c('agy', 'gem-x')]);
  assert.equal(Object.hasOwn(draft.machine!.roles, 'secretary'), false);
  assert.deepEqual((draft.machine as Record<string, unknown>).migratedFrom, MACHINE.migratedFrom);
  assert.deepEqual(draft.presets.B.roles.worker, c('claude', 'opus', 'medium'));
  assert.deepEqual(saved, machineSettings(), '저장된 설정은 그대로다');
  // 바뀐 줄과 그 나눔.
  assert.deepEqual(changedRoles(saved, draft, ROLES), ['worker', 'reviewer', 'super', 'watch', 'senior', 'explain', 'secretary']);
  assert.deepEqual(splitChanged(saved, draft, ROLES), {preset: ['worker', 'reviewer'], machine: ['super', 'watch', 'senior', 'explain', 'secretary']});
  // 지문도 둘로 나뉜다: 프리셋 지문은 다섯 자리 편집에 변하지 않고, 기계 공통 지문은 네 자리 편집에 변하지 않는다.
  const fiveOnly = stagePreset(saved, 'watch', false, c('codex', 'luna', 'low'), 'add');
  assert.equal(presetStamp(fiveOnly), presetStamp(saved));
  assert.notEqual(machineStamp(fiveOnly), machineStamp(saved));
  const fourOnly = stagePreset(saved, 'worker', false, c('claude', 'opus', 'medium'), 'add');
  assert.notEqual(presetStamp(fourOnly), presetStamp(saved));
  assert.equal(machineStamp(fourOnly), machineStamp(saved));
  assert.equal(machineStamp(plainSettings()), '');
  // 프리셋 지문은 저장 요청과 같은 것을 본다: machine이 있으면 프리셋에 남은 옛 다섯 자리 값은 지문에 들지 않는다
  // (저장하면 서버가 그 값을 빼므로, 지문에 넣으면 저장 뒤 "다른 곳에서 바뀌었다"가 잘못 뜬다).
  const cleaned = machineSettings();
  for (const role of FIVE) delete cleaned.presets.B.roles[role];
  delete cleaned.presets.B.fallback!.watch;
  assert.equal(presetStamp(cleaned), presetStamp(saved));
  const oldCleaned = plainSettings();
  delete oldCleaned.presets.B.roles.watch;
  assert.notEqual(presetStamp(oldCleaned), presetStamp(plainSettings()), 'machine 없는 설정은 지금처럼 다섯 자리도 지문에 든다');
  // 모델을 안 고른 변경안·강도 문제도 그 자리의 집에서 본다.
  const unpicked = stagePreset(saved, 'watch', false, c('codex', ''), 'add');
  assert.deepEqual(emptyModelRoles(unpicked, ROLES), ['watch']);
  const noEffort = stagePreset(saved, 'super', false, c('codex', 'sol'), 'add');
  assert.deepEqual(effortProblems(noEffort, ROLES, catalog).map(p => p.role), ['super']);
  // 비서 자리에는 대체 후보를 둘 수 없다(지금 규칙 그대로).
  assert.throws(() => stagePreset(saved, 'secretary', true, c('codex', 'sol', 'low'), 'add'), /비서 자리에는 대체 후보를 둘 수 없습니다/);
});

test('H3 machine 있는 설정의 프리셋 저장 요청: 네 자리와 그 대체 후보만 싣는다(다섯 자리 키는 값이 비어 있어도 없다)', () => {
  const saved = machineSettings();
  let draft = stagePreset(saved, 'worker', false, c('claude', 'opus', 'medium'), 'add');
  draft = stagePreset(draft, 'watch', false, c('codex', 'luna', 'low'), 'add');
  draft = stagePreset(draft, 'watch', true, c('codex', 'm1', 'high'), 'remove:1');
  const request = presetSaveFields(draft, '이유');
  assert.deepEqual([request.preset, request.revision, request.reason], ['B', '9', '이유']);
  const sent = JSON.parse(request.value);
  assert.deepEqual(Object.keys(sent.roles), FOUR);
  assert.deepEqual(Object.keys(sent.fallback), ['reviewer', 'worker-hard']);
  assert.equal(sent.label, '시험');
  assert.deepEqual(sent.roles.worker, c('claude', 'opus', 'medium'));
  for (const role of FIVE) {
    assert.equal(Object.hasOwn(sent.roles, role), false, role);
    assert.equal(Object.hasOwn(sent.fallback, role), false, role);
  }
  // 프리셋 한 벌에서 다섯 자리를 뺀 것: 설명(label)과 네 자리, 네 자리의 대체 후보.
  assert.deepEqual(presetSlots(saved.presets.B), {label: '시험',
    roles: Object.fromEntries(FOUR.map(role => [role, preset().roles[role as keyof ReturnType<typeof preset>['roles']]])),
    fallback: {reviewer: preset().fallback.reviewer, 'worker-hard': preset().fallback['worker-hard']}});
  // 대체 후보가 다섯 자리 것뿐이던 프리셋은 fallback 칸 자체를 싣지 않는다(빈 객체도 남기지 않는다).
  const onlyFive = machineSettings();
  onlyFive.presets.B.fallback = {watch: [c('codex', 'm1', 'high')]};
  assert.equal(Object.hasOwn(JSON.parse(presetSaveFields(onlyFive, '이유').value), 'fallback'), false);
  // machine 없는 설정은 지금처럼 활성 프리셋 한 벌을 글자 그대로 싣는다.
  const old = plainSettings();
  assert.equal(presetSaveFields(old, '이유').value, JSON.stringify(old.presets.B));
});

test('H4 기계 공통 저장 요청(화면에 연결하지 않은 함수): 지금 machine 값에 변경안을 얹은 roles·fallback 한 벌과 revision을 만든다', () => {
  const saved = machineSettings();
  let draft = stagePreset(saved, 'watch', false, c('codex', 'luna', 'low'), 'add');
  draft = stagePreset(draft, 'watch', true, c('codex', 'm1', 'high'), 'remove:1');
  draft = clearPreset(draft, 'secretary');
  const made = machineSaveFields(draft, saved, '이유', 2);
  assert.equal(made.ok, true);
  if (!made.ok) return;
  assert.deepEqual([made.fields.revision, made.fields.reason], ['9', '이유']);
  const sent = JSON.parse(made.fields.value);
  // roles·fallback만 싣는다(이주 기록 등 machine의 다른 칸은 서버가 그대로 둔다).
  assert.deepEqual(Object.keys(sent), ['roles', 'fallback']);
  assert.deepEqual(sent.roles, {super: MACHINE.roles.super, watch: c('codex', 'luna', 'low'), senior: MACHINE.roles.senior, explain: MACHINE.roles.explain});
  assert.deepEqual(sent.fallback, {super: MACHINE.fallback.super, watch: MACHINE.fallback.watch.slice(1)});
  // 고치지 않은 자리도 지금 값 그대로 싣는다: 서버는 비울 수 없는 자리가 빠진 한 벌을 거절한다.
  const untouched = machineSaveFields(saved, saved, '이유', 3);
  assert.equal(untouched.ok && JSON.parse(untouched.fields.value).roles.super.model, 'fable');
  // 빈 목록은 키째 싣지 않는다.
  const emptied = stagePreset(saved, 'super', true, c('codex', 'sol', 'high'), 'remove:1');
  const emptiedSent = machineSaveFields(emptied, saved, '이유', 2);
  assert.equal(emptiedSent.ok && Object.hasOwn(JSON.parse(emptiedSent.fields.value).fallback, 'super'), false);
});

test('H4 기계 공통 저장 요청을 만들지 않는 경우: 서버 단계가 2 미만·machine 없음·비울 수 없는 자리가 빠진 변경안은 이유 코드를 돌려준다', () => {
  const saved = machineSettings();
  const draft = stagePreset(saved, 'watch', false, c('codex', 'luna', 'low'), 'add');
  // 대시보드 응답의 runtime.runnerSlots: 숫자 단계(양의 정수)만 친다. 옛 서버는 이 주소에 200을 줄 수 있어 2 미만이면 보내지 않는다.
  for (const level of [undefined, null, 0, 1, 1.5, -2, '2', true, NaN])
    assert.deepEqual(machineSaveFields(draft, saved, '이유', level), {ok: false, code: 'server-too-old'}, String(level));
  assert.equal(machineSaveFields(draft, saved, '이유', 2).ok, true);
  assert.deepEqual(machineSaveFields(plainSettings(), plainSettings(), '이유', 2), {ok: false, code: 'no-machine'});
  assert.deepEqual(machineSaveFields(draft, plainSettings(), '이유', 2), {ok: false, code: 'no-machine'});
  // 변경안이 지금 값이 있는 비울 수 없는 자리를 잃었으면(화면 조작으로는 생기지 않는다) 보내지 않는다.
  const broken = structuredClone(draft);
  delete broken.machine!.roles.super;
  delete broken.machine!.roles.explain;
  assert.deepEqual(machineSaveFields(broken, saved, '이유', 2), {ok: false, code: 'cannot-clear', roles: ['super', 'explain']});
});

test('H5 비교 모드의 줄 잠금 판단: machine이 있으면 다섯 자리는 잠기지 않고 네 자리는 잠긴다, 없으면 지금처럼 모든 줄이 잠긴다', () => {
  const machine = comparing(machineSettings()), old = comparing(plainSettings());
  for (const role of FIVE) {
    assert.equal(compareLocksRole(machine, role), false, role);
    assert.equal(compareLocksRole(old, role), true, role);
  }
  for (const role of FOUR) {
    assert.equal(compareLocksRole(machine, role), true, role);
    assert.equal(compareLocksRole(old, role), true, role);
  }
  // 비교가 꺼져 있거나 활성 프리셋이 비교 목록 밖이면 어느 줄도 잠기지 않는다(지금과 같다).
  for (const settings of [machineSettings(), plainSettings(), comparing(machineSettings(), ['X']), comparing(plainSettings(), ['X']),
    {...comparing(plainSettings()), compare: {enabled: false, presets: ['B'], enabledAt: null}}])
    for (const role of ROLES) assert.equal(compareLocksRole(settings, role), false, role);
});

const machineEvent = (extra: Partial<SettingsEvent> & Record<string, unknown>): SettingsEvent => ({kind: 'runner-settings', revision: 10, scope: 'machine', ...extra});

test('H6 scope가 machine인 사건을 다섯 자리 변경으로 읽고, 되돌리기는 기계 공통 쪽 변경안에 채운다(다른 프리셋의 변경으로 막지 않는다)', () => {
  // 감시 AI 값을 바꾼 직후의 저장된 설정.
  const saved = stagePreset(machineSettings(), 'watch', false, c('codex', 'luna', 'low'), 'add');
  const event = machineEvent({action: 'set', role: 'watch', before: MACHINE.roles.watch, after: c('codex', 'luna', 'low')});
  assert.deepEqual(eventSlots(event), {slots: [{role: 'watch', list: false, before: MACHINE.roles.watch, after: c('codex', 'luna', 'low')}]});
  const plan = planRevert(event, saved, saved, data);
  assert.equal(plan.state, 'ready', JSON.stringify(plan));
  if (plan.state !== 'ready') return;
  assert.deepEqual(plan.roles, ['watch']);
  const filled = plan.apply(saved);
  assert.deepEqual(filled.machine!.roles.watch, MACHINE.roles.watch);
  assert.equal(JSON.stringify(filled.presets), JSON.stringify(saved.presets), '프리셋 쪽 변경안은 그대로다');
  assert.equal(planRevert(event, saved, filled, data).state, 'filled');
  assert.deepEqual(splitChanged(saved, filled, ROLES), {preset: [], machine: ['watch']});
  // 대체 후보 사건도 같다.
  const listSaved = stagePreset(machineSettings(), 'watch', true, c('codex', 'm1', 'high'), 'remove:1');
  const listEvent = machineEvent({action: 'fallback', role: 'watch', before: MACHINE.fallback.watch, after: MACHINE.fallback.watch.slice(1)});
  const listPlan = planRevert(listEvent, listSaved, listSaved, data);
  assert.equal(listPlan.state, 'ready', JSON.stringify(listPlan));
  assert.deepEqual(listPlan.state === 'ready' && listPlan.apply(listSaved).machine!.fallback!.watch, MACHINE.fallback.watch);
  // 비울 수 없는 자리의 이전 값이 없으면 지금처럼 막는다. 비서는 비울 수 있다.
  const noBefore = planRevert(machineEvent({action: 'set', role: 'watch', before: null, after: c('codex', 'luna', 'low')}), saved, saved, data);
  assert.deepEqual([noBefore.state, noBefore.state === 'blocked' && noBefore.reason], ['blocked', '감시 AI 자리는 비울 수 없습니다']);
  const secretarySaved = stagePreset(clearPreset(machineSettings(), 'secretary'), 'secretary', false, c('codex', 'm1', 'low'), 'add');
  const secretaryPlan = planRevert(machineEvent({action: 'set', role: 'secretary', before: null, after: c('codex', 'm1', 'low')}), secretarySaved, secretarySaved, data);
  assert.equal(secretaryPlan.state === 'ready' && Object.hasOwn(secretaryPlan.apply(secretarySaved).machine!.roles, 'secretary'), false);
});

test('H6 machine-save·migrate·migrate-undo 사건: 앞뒤 한 벌(roles·fallback)의 차이를 다섯 자리 변경으로 읽는다', () => {
  const before = {roles: MACHINE.roles, fallback: MACHINE.fallback};
  const after = {roles: {...MACHINE.roles, watch: c('codex', 'luna', 'low'), secretary: undefined}, fallback: {super: MACHINE.fallback.super}};
  const saved = machineSettings({machine: {...structuredClone(MACHINE), roles: JSON.parse(JSON.stringify(after.roles)), fallback: structuredClone(after.fallback)}});
  for (const action of ['machine-save', 'migrate', 'migrate-undo']) {
    const event = machineEvent({action, before, after});
    const found = eventSlots(event);
    assert.ok('slots' in found, action);
    assert.deepEqual('slots' in found && found.slots.map(slot => `${slot.role}${slot.list ? ' 목록' : ''}`), ['watch', 'secretary', 'watch 목록'], action);
    const plan = planRevert(event, saved, saved, data);
    assert.equal(plan.state, 'ready', `${action} ${JSON.stringify(plan)}`);
    if (plan.state !== 'ready') continue;
    const filled = plan.apply(saved);
    assert.deepEqual(filled.machine!.roles, MACHINE.roles, action);
    assert.deepEqual(filled.machine!.fallback, MACHINE.fallback, action);
    assert.equal(JSON.stringify(filled.presets), JSON.stringify(saved.presets), action);
    // 요약: 동작 이름표를 새로 붙이지 않고 바뀐 칸 이름으로 적는다(프리셋 이름 머리말 없음).
    assert.deepEqual(describeEvent(event, roles).what, '감시 AI, 비서, 감시 AI 대체 후보', action);
  }
  // 앞뒤 한 벌이 없는 사건(모양을 모르는 이주 사건 등)은 지금의 "모르는 동작"과 같다: 동작 이름 그대로 보이고 되돌리지 않는다.
  for (const action of ['machine-save', 'migrate', 'migrate-undo']) {
    const event = machineEvent({action});
    assert.deepEqual(eventSlots(event), {reason: '역할 값·대체 후보가 아닌 변경은 되돌리지 않습니다'}, action);
    assert.deepEqual(describeEvent(event, roles), {what: action, change: ''}, action);
  }
});

test('H6 비교 모드 중 되돌리기 판단: 기계 공통 변경은 막지 않고, 프리셋 쪽 변경은 지금처럼 막는다', () => {
  const base = comparing(machineSettings());
  const saved = stagePreset(base, 'watch', false, c('codex', 'luna', 'low'), 'add');
  const event = machineEvent({action: 'set', role: 'watch', before: MACHINE.roles.watch, after: c('codex', 'luna', 'low')});
  const plan = planRevert(event, saved, saved, data);
  assert.equal(plan.state, 'ready');
  const filled = plan.state === 'ready' ? plan.apply(saved) : saved;
  // 사건 단위 판단(화면의 줄 잠금에 쓸 것)과 저장 판단.
  assert.equal(compareBlocksRevert(event, saved), false);
  assert.equal(revertSaveBlock([event], saved, filled, true), null);
  // 프리셋 쪽(작업자) 변경의 되돌리기는 비교 중 지금처럼 막힌다.
  const workerSaved = stagePreset(base, 'worker', false, c('claude', 'opus', 'medium'), 'add');
  const workerEvent: SettingsEvent = {kind: 'runner-settings', action: 'set', preset: 'B', role: 'worker', revision: 10,
    before: preset().roles.worker, after: c('claude', 'opus', 'medium')};
  // (비교를 켜기 전에 채운 변경안: 비교가 꺼진 같은 설정에서 채운 뒤, 비교가 켜진 상태의 저장 판단을 본다.)
  const workerFree = {...workerSaved, compare: undefined};
  const workerPlan = planRevert(workerEvent, workerFree, workerFree, data);
  assert.equal(workerPlan.state, 'ready', JSON.stringify(workerPlan));
  const workerFilled = workerPlan.state === 'ready' ? {...workerPlan.apply(workerFree), compare: workerSaved.compare} : workerSaved;
  assert.equal(compareBlocksRevert(workerEvent, workerSaved), true);
  assert.equal(revertSaveBlock([workerEvent], workerSaved, workerFilled, true), REVERT_COMPARE_NOTE);
  // 둘을 함께 채운 변경안: 프리셋 쪽 칸이 남아 있는 동안만 막는다.
  assert.equal(revertSaveBlock([event, workerEvent], workerSaved, workerFilled, true), REVERT_COMPARE_NOTE);
  // 비교가 꺼져 있으면 어느 쪽도 막지 않는다(지금과 같다).
  assert.equal(compareBlocksRevert(workerEvent, machineSettings()), false);
  // 줄 단위 판단(planRevert): machine 있는 설정에서는 비교 중 프리셋 쪽 사건과 칸으로 못 푸는 사건을 지금의 잠금 글로 막고,
  // 기계 공통 사건은 막지 않는다. (machine 없는 설정은 화면이 모든 줄을 한꺼번에 끄므로 planRevert는 지금과 같다 — 아래.)
  assert.equal(COMPARE_LOCK_NOTE, '비교 모드 중 — 먼저 끄기');
  assert.deepEqual(planRevert(workerEvent, workerSaved, workerSaved, data), {state: 'blocked', reason: COMPARE_LOCK_NOTE});
  assert.deepEqual(planRevert({kind: 'runner-settings', action: 'favorite', revision: 3}, saved, saved, data), {state: 'blocked', reason: COMPARE_LOCK_NOTE});
  assert.equal(planRevert(event, saved, saved, data).state, 'ready');
  // machine 없는 설정에서는 다섯 자리 변경도 지금처럼 프리셋 변경이라 비교 중 막힌다.
  const old = comparing(plainSettings());
  const oldSaved = stagePreset(old, 'watch', false, c('codex', 'luna', 'low'), 'add');
  const oldEvent: SettingsEvent = {kind: 'runner-settings', action: 'set', preset: 'B', role: 'watch', revision: 10, before: preset().roles.watch, after: c('codex', 'luna', 'low')};
  const oldPlan = planRevert(oldEvent, oldSaved, oldSaved, data);
  assert.equal(compareBlocksRevert(oldEvent, oldSaved), true);
  assert.equal(oldPlan.state, 'ready', 'machine 없는 설정의 planRevert는 비교 모드를 보지 않는다(지금과 같다)');
  assert.equal(revertSaveBlock([oldEvent], oldSaved, oldPlan.state === 'ready' ? oldPlan.apply(oldSaved) : oldSaved, true), REVERT_COMPARE_NOTE);
});

test('H7 세션 출처 데이터의 as: 타입이 받아 넘기고 이름표 글자는 지금 그대로다', () => {
  const launch: LaunchOrigin = {source: 'override', as: true};
  const session = {role: 'w1', profile: 'worker', launch, pidState: 'match'};
  assert.equal(originLine([session], 'worker'), '떠 있는 1개 · 덮어쓰기 1');
  assert.equal(originLine([session, {...session, role: 'w2', launch: {source: 'override'}}], 'worker'), '떠 있는 2개 · 덮어쓰기 2');
  assert.equal(session.launch.as, true);
});
