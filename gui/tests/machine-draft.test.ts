// 프리셋 분리 PR 3a "화면 데이터 층"(기대값 표 H2~H7): 설정에 machine 칸이 있으면 화면의 순수 함수가 다섯 자리(슈퍼감독·감시 AI·
// 시니어·설명 AI·비서)를 machine에서 읽고 쓰고, 프리셋 저장 요청에는 네 자리만 싣는다. machine이 없는 설정의 동작(H1)은
// 기존 시험(preset-draft·runner-draft·revert·launch-origin)과 tests/runner-screen-data.test.mjs의 기준값 대조가 본다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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
  // 대체 후보가 다섯 자리 것뿐이던 프리셋은 빈 fallback 칸을 싣는다(서버가 저장하는 꼴과 같다 — J4).
  const onlyFive = machineSettings();
  onlyFive.presets.B.fallback = {watch: [c('codex', 'm1', 'high')]};
  assert.deepEqual(JSON.parse(presetSaveFields(onlyFive, '이유').value).fallback, {});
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
  // 변경안이 지금 값이 있는 비울 수 없는 자리를 잃었으면 보내지 않는다(시니어 목록을 다 지우는 화면 조작은 J5).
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
    // 요약(PR 3b S11): 프리셋 이름 머리말 자리에 "기계 공통 ·"이 붙고 바뀐 칸 이름을 적는다.
    assert.deepEqual(describeEvent(event, roles).what, '기계 공통 · 감시 AI, 비서, 감시 AI 대체 후보', action);
  }
  // 앞뒤 한 벌이 없는 사건(모양을 모르는 이주 사건 등)은 칸으로 풀지 못해 되돌리지 않고, 동작 이름(PR 3b S11)만 보인다.
  const names: Record<string, string> = {'machine-save': '기계 공통 저장', migrate: '기계 공통으로 나누기', 'migrate-undo': '나누기 되돌리기'};
  for (const action of ['machine-save', 'migrate', 'migrate-undo']) {
    const event = machineEvent({action});
    assert.deepEqual(eventSlots(event), {reason: '역할 값·대체 후보가 아닌 변경은 되돌리지 않습니다'}, action);
    assert.deepEqual(describeEvent(event, roles), {what: names[action], change: ''}, action);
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

// PR 3b(S10, kyle 4B): --as로 뜬 세션은 "덮어쓰기"와 따로 "직접 지정"으로 센다.
test('H7 세션 출처 데이터의 as: --as로 뜬 세션은 "직접 지정"으로 따로 센다', () => {
  const launch: LaunchOrigin = {source: 'override', as: true};
  const session = {role: 'w1', profile: 'worker', launch, pidState: 'match'};
  assert.equal(originLine([session], 'worker'), '떠 있는 1개 · 직접 지정 1');
  assert.equal(originLine([session, {...session, role: 'w2', launch: {source: 'override'}}], 'worker'), '떠 있는 2개 · 직접 지정 1 · 덮어쓰기 1');
  assert.equal(session.launch.as, true);
});

// ── PR 3a 1라운드 수정(기대값 표 J1~J5)
test('J1 machine 있는 설정의 프리셋 저장 사건: 옛 다섯 자리 키가 정리된 것은 변경으로 세지 않고, 네 자리 차이만 요약·되돌린다', () => {
  // 작업자만 바꿔 저장했다. 서버는 네 자리만 저장하므로 사건의 before에는 옛 다섯 자리 키가 있고 after에는 없다.
  const fourOnly = (worker: Choice) => ({label: '시험', roles: {conductor: preset().roles.conductor, worker, 'worker-hard': preset().roles['worker-hard'],
    reviewer: preset().roles.reviewer}, fallback: {reviewer: preset().fallback.reviewer, 'worker-hard': preset().fallback['worker-hard']}});
  const after = fourOnly(c('claude', 'opus', 'medium'));
  const saved = machineSettings({presets: {B: after, X: plainSettings().presets.X}});
  const event: SettingsEvent = {kind: 'runner-settings', action: 'preset-import', preset: 'B', revision: 10, before: preset(), after};
  // 옛 키가 처음부터 없던 대조군.
  const control: SettingsEvent = {...event, before: fourOnly(preset().roles.worker)};
  for (const [name, item] of [['옛 키 정리', event], ['대조군', control]] as const) {
    assert.deepEqual(eventSlots(item, saved), {slots: [{role: 'worker', list: false, before: preset().roles.worker, after: c('claude', 'opus', 'medium')}]}, name);
    assert.deepEqual(describeEvent(item, roles, saved), {what: '프리셋 B · 작업자', change: 'claude / sonnet / high → claude / opus / medium'}, name);
    const plan = planRevert(item, saved, saved, data);
    assert.equal(plan.state, 'ready', `${name} ${JSON.stringify(plan)}`);
    if (plan.state !== 'ready') continue;
    assert.deepEqual(plan.roles, ['worker'], name);
    const filled = plan.apply(saved);
    assert.deepEqual(filled.presets.B.roles.worker, preset().roles.worker, name);
    assert.deepEqual(filled.machine, saved.machine, `${name}: 기계 공통 쪽은 건드리지 않는다`);
    assert.equal(Object.hasOwn(filled.presets.B.roles, 'watch'), false, `${name}: 옛 다섯 자리 값을 프리셋에 되살리지 않는다`);
  }
  // 다섯 자리 키만 정리된 저장(네 자리는 그대로)은 되돌릴 칸이 없다.
  const cleanupOnly: SettingsEvent = {...event, after: fourOnly(preset().roles.worker)};
  assert.equal('reason' in eventSlots(cleanupOnly, saved), true);
  // machine 없는 설정의 아홉 자리 저장 사건은 지금처럼 다섯 자리 차이도 센다.
  const nine = {...preset(), roles: {...preset().roles, watch: c('codex', 'luna', 'low')}};
  const oldEvent: SettingsEvent = {kind: 'runner-settings', action: 'preset-import', preset: 'B', revision: 10, before: preset(), after: nine};
  const oldSaved = plainSettings({presets: {B: nine, X: plainSettings().presets.X}});
  assert.deepEqual(eventSlots(oldEvent, oldSaved), {slots: [{role: 'watch', list: false, before: preset().roles.watch, after: c('codex', 'luna', 'low')}]});
  assert.equal(describeEvent(oldEvent, roles).what, '프리셋 B · 감시 AI');
  assert.equal(planRevert(oldEvent, oldSaved, oldSaved, data).state, 'ready');
  // 다섯 자리가 어디 사는지는 사건 모양으로 추정하지 않는다(K1): machine 없는 설정에서 다섯 자리가 있던 프리셋을 네 자리만 든 한 벌로
  // 바꾼 저장(파일 가져오기 --replace)은 요약도 되돌리기도 다섯 자리 삭제를 센다. 설정을 받지 못한 호출도 같다(추정하지 않는다).
  const stripped: SettingsEvent = {...event, after: fourOnly(preset().roles.worker)};
  const strippedSaved = plainSettings({presets: {B: fourOnly(preset().roles.worker), X: plainSettings().presets.X}});
  for (const found of [eventSlots(stripped, strippedSaved), eventSlots(stripped)])
    assert.deepEqual('slots' in found && [...new Set(found.slots.map(slot => slot.role))], ['super', 'watch', 'senior', 'explain', 'secretary']);
  for (const text of [describeEvent(stripped, roles, strippedSaved), describeEvent(stripped, roles)])
    assert.equal(text.what, '프리셋 B · 슈퍼감독, 감시 AI, 시니어, 설명 AI, 비서, 감시 AI 대체 후보');
});

// ── PR 3a 2라운드 수정(기대값 표 K1): 검수자의 재현 자료(tests/fixtures/runner-screen-legacy-import-case.json — machine 없는 홈에서
// 실제 프리셋 가져오기 --replace로 만든 설정과 사건)와, 기준 커밋 fbb105fd의 화면 코드가 그 사건에 낸 값(…-baseline.json).
const fixture = (name: string) => JSON.parse(fs.readFileSync(new URL(`../../tests/fixtures/${name}`, import.meta.url), 'utf8'));
test('K1 다섯 자리가 어디 사는지는 사건 모양이 아니라 지금 설정으로 정한다: machine 없는 설정의 프리셋 가져오기는 기준 커밋과 같은 요약·되돌리기', () => {
  const {saved, event} = fixture('runner-screen-legacy-import-case.json') as {saved: Settings & {runners: typeof catalog}; event: SettingsEvent};
  const base = fixture('runner-screen-legacy-import-baseline.json');
  const screen = {catalog: saved.runners, roles};
  // 재현의 꼴: machine 없는 설정, before에 다섯 자리가 있고 after에는 다섯 자리 키가 하나도 없으며 작업자도 바뀌었다.
  assert.equal(hasMachine(saved), false);
  const {before, after} = event as unknown as {before: Settings['presets'][string]; after: Settings['presets'][string]};
  assert.deepEqual(FIVE.filter(role => Object.hasOwn(before.roles, role)), FIVE);
  assert.deepEqual(FIVE.filter(role => Object.hasOwn(after.roles, role) || Object.hasOwn(after.fallback ?? {}, role)), []);
  // (가) machine 없는 설정: 요약·칸·되돌리기 범위·되돌린 한 벌이 기준 커밋과 같다(작업자 + 지운 다섯 자리·감시 AI 대체 후보).
  assert.deepEqual(describeEvent(event, roles, saved), base.describe);
  assert.equal(base.describe.what, '프리셋 B · 작업자, 슈퍼감독, 감시 AI, 시니어, 설명 AI, 비서, 감시 AI 대체 후보');
  assert.deepEqual(eventSlots(event, saved), base.slots);
  const plan = planRevert(event, saved, saved, screen);
  assert.equal(plan.state, 'ready', JSON.stringify(plan));
  assert.deepEqual({state: plan.state, roles: plan.state === 'ready' ? plan.roles : null, reason: null}, base.plan);
  assert.deepEqual(plan.state === 'ready' && plan.apply(saved).presets[saved.activePreset], base.applied);
  // 설정을 받지 못한 호출도 추정하지 않는다: machine 없는 설정으로 본다.
  assert.deepEqual(describeEvent(event, roles), base.describe);
  assert.deepEqual(eventSlots(event), base.slots);
  // (나) machine 있는 설정 + 같은 사건(J1): 요약·되돌리기 모두 네 자리 차이만(작업자).
  const withMachine: Settings = {...saved, machine: {roles: Object.fromEntries(FIVE.map(role => [role, before.roles[role]])),
    fallback: {watch: before.fallback!.watch}}} as Settings;
  assert.deepEqual(describeEvent(event, roles, withMachine),
    {what: '프리셋 B · 작업자', change: 'claude / claude-t-sonnet / high → claude / claude-t-opus / medium'});
  const machinePlan = planRevert(event, withMachine, withMachine, screen);
  assert.equal(machinePlan.state, 'ready', JSON.stringify(machinePlan));
  assert.deepEqual(machinePlan.state === 'ready' && machinePlan.roles, ['worker']);
});

test('J2 기계 공통 사건인데 지금 설정에 machine이 없으면 되돌리지 않는다(활성 프리셋 하나에 적용하지 않는다)', () => {
  // 이주를 되돌린 뒤의 설정: 기계 공통 값이 모든 프리셋에 다시 적혔고 machine 칸이 없다.
  const undone = plainSettings();
  undone.presets.B.roles.watch = c('codex', 'luna', 'low');
  undone.presets.X.roles.watch = c('codex', 'luna', 'low');
  const events: SettingsEvent[] = [
    machineEvent({action: 'set', role: 'watch', before: MACHINE.roles.watch, after: c('codex', 'luna', 'low')}),
    machineEvent({action: 'fallback', role: 'watch', before: MACHINE.fallback.watch, after: preset().fallback.watch}),
    machineEvent({action: 'machine-save', before: {roles: {...undone.presets.B.roles, watch: MACHINE.roles.watch}, fallback: {}}, after: {roles: undone.presets.B.roles, fallback: {}}}),
    {kind: 'runner-settings', action: 'migrate', revision: 10, before: {roles: {watch: MACHINE.roles.watch}, fallback: {}}, after: {roles: {watch: c('codex', 'luna', 'low')}, fallback: {}}},
    {kind: 'runner-settings', action: 'migrate-undo', revision: 10, before: {roles: {watch: MACHINE.roles.watch}, fallback: {}}, after: {roles: {watch: c('codex', 'luna', 'low')}, fallback: {}}},
  ];
  for (const event of events) {
    const plan = planRevert(event, undone, undone, data);
    assert.deepEqual(plan, {state: 'blocked', reason: '기계 공통 자리의 변경입니다. 지금 설정에는 기계 공통 자리가 없습니다'}, event.action);
  }
  // machine 있는 설정에서는 지금처럼 기계 공통 쪽 변경안에 채운다.
  const saved = stagePreset(machineSettings(), 'watch', false, c('codex', 'luna', 'low'), 'add');
  const plan = planRevert(events[0], saved, saved, data);
  assert.equal(plan.state, 'ready');
  assert.deepEqual(plan.state === 'ready' && plan.apply(saved).machine!.roles.watch, MACHINE.roles.watch);
  // machine 없는 설정의 프리셋 사건(지금 운영)은 지금처럼 활성 프리셋에서 되돌린다.
  const presetEvent: SettingsEvent = {kind: 'runner-settings', action: 'set', preset: 'B', role: 'watch', revision: 10, before: preset().roles.watch, after: c('codex', 'luna', 'low')};
  assert.equal(planRevert(presetEvent, undone, undone, data).state, 'ready');
});

test('J3 설정을 다시 읽었을 때: 서버의 machine이 변경안의 기준과 달라졌으면 변경안의 버전을 이어 쓰지 않는다', async () => {
  const {mayFollow} = await import('../src/machine-draft.ts');
  const saved = machineSettings();
  const base = machineStamp(saved);
  // 남이 기계 공통의 설명 AI를 바꿨다(프리셋 지문은 같다).
  const theirs = stagePreset({...saved, revision: 10}, 'explain', false, c('agy', 'gem'), 'add');
  assert.equal(presetStamp(theirs), presetStamp(saved));
  // 기계 공통 변경안이 있는 동안(machineDirty)에는 이어 쓰지 않는다.
  assert.equal(mayFollow(theirs, true, base, true), false);
  // 기계 공통 변경안이 없으면(프리셋 쪽만 고치는 중) 지금처럼 이어 쓴다: 프리셋 저장이 서버의 machine 변경 때문에 막히지 않는다.
  assert.equal(mayFollow(theirs, true, base, false), true);
  // 서버의 machine이 그대로면(모델 등록·즐겨찾기·다른 프리셋만 바뀜) 지금처럼 이어 쓴다. 프리셋 지문이 달라졌으면 이어 쓰지 않는다.
  assert.equal(mayFollow({...saved, revision: 10}, true, base, true), true);
  assert.equal(mayFollow({...saved, revision: 10}, false, base, true), false);
  assert.equal(mayFollow({...saved, revision: 10}, false, base, false), false);
  // machine 없는 설정은 지금과 같다(기계 공통 지문이 늘 빈 글이고 기계 공통 변경안이 없다).
  assert.equal(mayFollow({...plainSettings(), revision: 10}, true, machineStamp(plainSettings()), false), true);
});

test('J4 프리셋 쪽 지문·저장 요청은 빈 대체 후보 목록을 싣지 않는다(서버가 저장하는 꼴과 같다)', () => {
  const saved = machineSettings();
  let draft = stagePreset(saved, 'reviewer', true, c('codex', 'astra', 'high'), 'remove:1');
  draft = stagePreset(draft, 'reviewer', true, c('codex', 'astra', 'high'), 'remove:1');
  assert.deepEqual(draft.presets.B.fallback!.reviewer, []);
  const sent = JSON.parse(presetSaveFields(draft, '이유').value);
  assert.deepEqual(sent.fallback, {'worker-hard': preset().fallback['worker-hard']});
  // 서버가 저장한 뒤의 프리셋(빈 목록·옛 다섯 자리 키 없음)과 지문이 같다.
  const server = machineSettings({presets: {B: sent, X: saved.presets.X}});
  assert.equal(presetStamp(draft), presetStamp(server));
  // 대체 후보가 하나도 안 남으면 빈 fallback 칸으로 싣는다(서버도 빈 칸으로 저장한다). fallback 칸이 없던 프리셋도 같은 지문이다.
  let none = stagePreset(draft, 'worker-hard', true, c('codex', 'astra', 'high'), 'remove:1');
  assert.deepEqual(JSON.parse(presetSaveFields(none, '이유').value).fallback, {});
  const {fallback: _fallback, ...bare} = JSON.parse(presetSaveFields(none, '이유').value);
  assert.equal(presetStamp(none), presetStamp(machineSettings({presets: {B: bare, X: saved.presets.X}})));
});

test('J5 시니어를 0명으로 만든 기계 공통 변경안은 요청을 만들지 않는다(서버가 거절하기 전에)', () => {
  const saved = machineSettings();
  // 화면 조작: 시니어 목록에서 한 명씩 지운다.
  let draft = stagePreset(saved, 'senior', true, c('codex', 'terra', 'medium'), 'remove:1');
  assert.equal(machineSaveFields(draft, saved, '이유', 2).ok, true, '한 명 남은 목록은 보낸다');
  draft = stagePreset(draft, 'senior', true, c('codex', 'terra', 'medium'), 'remove:1');
  assert.deepEqual(draft.machine!.roles.senior, []);
  assert.deepEqual(machineSaveFields(draft, saved, '이유', 2), {ok: false, code: 'cannot-clear', roles: ['senior']});
  // 비서 비우기는 지금처럼 허용한다.
  const cleared = machineSaveFields(clearPreset(saved, 'secretary'), saved, '이유', 2);
  assert.equal(cleared.ok && Object.hasOwn(JSON.parse(cleared.fields.value).roles, 'secretary'), false);
  // 원래 시니어가 없던 설정은 빈 목록을 키째 빼고 보낸다(비우는 것이 아니다).
  const noSenior = machineSettings();
  delete noSenior.machine!.roles.senior;
  const kept = machineSaveFields({...noSenior, machine: {...noSenior.machine!, roles: {...noSenior.machine!.roles, senior: []}}}, noSenior, '이유', 2);
  assert.equal(kept.ok && Object.hasOwn(JSON.parse(kept.fields.value).roles, 'senior'), false);
});
