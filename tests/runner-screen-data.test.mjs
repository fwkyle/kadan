// 프리셋 분리 PR 3a "화면 데이터 층": 화면(gui/src)의 순수 함수가 설정의 machine 칸을 알게 한다. 보이는 배치·문구·저장 단추는 그대로다.
// 이 파일은 (1) H1 — machine 없는 설정에서 화면 데이터 함수의 결과가 origin/main(fbb105fd, 이 PR 전) 코드로 만든 기준값
// (tests/fixtures/runner-screen-data-baseline.json)과 같은지, (2) H3·H4 — 화면 함수가 만든 저장 요청 본문을 실제 저장 주소가
// 받는지(서로 맞춘 가짜가 아니라 서버 계약과 대조), (3) H8 — 화면에 연결하지 않았다는 글자 확인을 본다.
// machine 있는 설정의 순수 함수 시험(H2~H7)은 gui/tests/machine-draft.test.ts에 있다(npm run test:gui).
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {c, homeWith, machineShaped, opsShaped} from './helpers/runner-slots-fixture.mjs';
import {REVISION, fileJson, fileText, wallEvents, withWall} from './helpers/machine-write-fixture.mjs';
import {collectScreen} from './helpers/runner-screen-data-fixture.mjs';

const BASELINE = JSON.parse(fs.readFileSync(new URL('./fixtures/runner-screen-data-baseline.json', import.meta.url), 'utf8'));
const gui = name => new URL(`../gui/src/${name}`, import.meta.url);
const FIVE = ['super', 'watch', 'senior', 'explain', 'secretary'], FOUR = ['conductor', 'worker', 'worker-hard', 'reviewer'];

test('H1 machine 없는 설정: 변경안 조작·저장 요청 본문·지문·바뀐 줄·되돌리기 판단·사건 요약·세션 출처가 origin/main 기준값과 같다', async () => {
  const got = await collectScreen();
  assert.deepEqual(Object.keys(got), Object.keys(BASELINE));
  // 저장 요청 본문은 글자(바이트)까지 같다.
  assert.equal(got.save.value, BASELINE.save.value);
  for (const [name, stage] of Object.entries(BASELINE.stage)) assert.deepEqual(got.stage[name], stage, name);
  for (const [name, plan] of Object.entries(BASELINE.revert)) assert.deepEqual(got.revert[name], plan, name);
  assert.deepEqual(got, BASELINE);
});

test('H1 machine 없는 설정의 저장 요청 본문은 활성 프리셋 한 벌 글자 그대로다(아홉 자리, 지금 서버가 받는 꼴)', async () => {
  const {presetSaveFields, stagePreset} = await import(gui('preset-draft.ts'));
  const settings = opsShaped();
  assert.equal(presetSaveFields(settings, '이유').value, JSON.stringify(settings.presets.B));
  const draft = stagePreset(stagePreset(settings, 'watch', false, c('codex', 'gpt-t-luna', 'low'), 'add'), 'worker', false, c('claude', 'claude-t-opus', 'medium'), 'add');
  const home = homeWith(settings, 'kadan-screen-data-');
  const saved = await withWall(home, post => post('/runners/preset-save', presetSaveFields(draft, '화면 저장')));
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(fileJson(home).presets.B, draft.presets.B);
  assert.deepEqual(fileJson(home).presets.B.roles.watch, c('codex', 'gpt-t-luna', 'low'));
});

test('H3 machine 있는 설정: 다섯 자리·네 자리를 함께 고친 변경안의 프리셋 저장 요청은 네 자리만 실어 실제 저장 주소가 받는다', async () => {
  const {presetSaveFields, stagePreset} = await import(gui('preset-draft.ts'));
  const {splitChanged} = await import(gui('machine-draft.ts'));
  // 활성 프리셋 B에 옛 다섯 자리 값·대체 후보가 남아 있는 파일(그대로 실으면 서버가 409로 거절한다).
  const home = homeWith(machineShaped(), 'kadan-screen-data-m-');
  const saved = fileJson(home);
  let draft = stagePreset(saved, 'worker', false, c('claude', 'claude-t-opus', 'medium'), 'add');
  draft = stagePreset(draft, 'watch', false, c('codex', 'gpt-t-luna', 'low'), 'add');
  draft = stagePreset(draft, 'watch', true, c('codex', 'gpt-t-luna', 'low'), 'remove:1');
  assert.deepEqual(splitChanged(saved, draft, [...FOUR, ...FIVE]), {preset: ['worker'], machine: ['watch']});
  const request = presetSaveFields(draft, '화면 저장');
  const sent = JSON.parse(request.value);
  assert.deepEqual(Object.keys(sent.roles), FOUR);
  for (const role of FIVE) assert.equal(Object.hasOwn(sent.roles, role) || Object.hasOwn(sent.fallback ?? {}, role), false, role);
  const response = await withWall(home, post => post('/runners/preset-save', request));
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const after = fileJson(home);
  assert.equal(after.revision, REVISION + 1);
  assert.deepEqual(after.presets.B.roles, sent.roles);
  // 기계 공통 쪽 변경안은 이 요청에 실리지 않았다: machine은 그대로다(저장 흐름 연결은 다음 PR).
  assert.deepEqual(after.machine, saved.machine);
  assert.deepEqual(wallEvents(home).map(event => [event.action, event.preset]), [['preset-import', 'B']]);
  // 대조: 옛 방식(활성 프리셋 한 벌 통째)으로 보내면 서버가 거절한다.
  const refusedHome = homeWith(machineShaped(), 'kadan-screen-data-m-'), text = fileText(refusedHome);
  const refused = await withWall(refusedHome, post => post('/runners/preset-save', {preset: 'B', value: JSON.stringify(fileJson(refusedHome).presets.B)}));
  assert.equal(refused.status, 409);
  assert.match(refused.body, /화면을 새로 고치세요/);
  assert.equal(fileText(refusedHome), text);
});

test('H4 기계 공통 저장 요청을 만드는 함수: 만든 본문을 실제 /runners/machine-save가 받고, 이주 기록 같은 machine의 다른 칸은 남는다', async () => {
  const {clearPreset, stagePreset} = await import(gui('preset-draft.ts'));
  const {machineSaveFields} = await import(gui('machine-draft.ts'));
  const home = homeWith({...machineShaped(), machine: {...machineShaped().machine, migratedFrom: {preset: 'B', revision: 100, at: '2026-01-01T00:00:00.000Z'}}},
    'kadan-screen-data-m-');
  const saved = fileJson(home), presets = JSON.stringify(saved.presets);
  let draft = stagePreset(saved, 'watch', false, c('codex', 'gpt-t-luna', 'low'), 'add');
  draft = stagePreset(draft, 'super', true, c('codex', 'gpt-t-astra', 'high'), 'add');
  draft = stagePreset(draft, 'senior', true, c('codex', 'gpt-t-sol', 'high'), 'replace:2');
  draft = clearPreset(draft, 'secretary');
  // 대시보드 응답의 runtime.runnerSlots가 2 미만이면 요청을 만들지 않는다(옛 서버는 이 주소에 200을 줄 수 있다).
  for (const level of [undefined, 1, '2']) assert.deepEqual(machineSaveFields(draft, saved, '화면 저장', level), {ok: false, code: 'server-too-old'});
  const made = machineSaveFields(draft, saved, '화면 저장', 2);
  assert.equal(made.ok, true);
  assert.deepEqual(Object.keys(JSON.parse(made.fields.value)), ['roles', 'fallback']);
  const response = await withWall(home, post => post('/runners/machine-save', made.fields));
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const after = fileJson(home);
  assert.equal(after.revision, REVISION + 1);
  assert.deepEqual(after.machine.roles, draft.machine.roles);
  assert.deepEqual(after.machine.fallback, draft.machine.fallback);
  assert.equal(Object.hasOwn(after.machine.roles, 'secretary'), false);
  assert.deepEqual(after.machine.migratedFrom, saved.machine.migratedFrom);
  assert.equal(JSON.stringify(after.presets), presets);
  assert.deepEqual(wallEvents(home).map(event => [event.action, event.scope]), [['machine-save', 'machine']]);
  // 고치지 않은 변경안도 지금 값 그대로 한 벌을 만든다: 서버가 "비울 수 없는 자리가 빠졌다"로 거절하지 않는다.
  const again = machineSaveFields(after, after, '다시', 2);
  const second = await withWall(home, post => post('/runners/machine-save', again.fields));
  assert.equal(second.status, 200, JSON.stringify(second.body));
});

// PR 3b: 저장 줄이 붙었다. 화면 파일은 주소 글자를 직접 쓰지 않고 요청을 만드는 순수 함수(tableSave)로 보낸다(tests/runner-screen-tables.test.mjs S18).
test('H8 편집기·화면 파일에 machine-save 주소 글자가 없고(요청은 순수 함수 파일이 만든다), as any·@ts-ignore가 없다', () => {
  const read = name => fs.readFileSync(gui(name), 'utf8');
  for (const file of ['pages/PresetEditor.tsx', 'pages/Runners.tsx', 'pages/RunnerSummary.tsx', 'pages/RunnerForm.tsx', 'pages/RecentChanges.tsx'])
    assert.doesNotMatch(read(file), /machine-save/, file);
  for (const file of ['machine-draft.ts', 'preset-draft.ts', 'runner-draft.ts', 'revert.ts', 'launch-origin.ts', 'pages/PresetEditor.tsx',
    'pages/RunnerSummary.tsx', 'pages/Runners.tsx'])
    assert.doesNotMatch(read(file), /\bas any\b|@ts-ignore|@ts-expect-error/, file);
  // 주소 글자는 요청을 만드는 순수 함수 파일 한 곳에만 있다.
  assert.match(read('machine-draft.ts'), /\/runners\/machine-save/);
});

// ── PR 3a 1라운드 수정(기대값 표 J3~J5): 화면 함수의 판단을 실제 저장 주소와 대조한다.
test('J3 기계 공통 변경안이 있는 동안 서버의 machine이 바뀌면 변경안의 버전을 올리지 않고, 그 본문은 서버가 409로 거절한다', async () => {
  const {stagePreset, presetStamp} = await import(gui('preset-draft.ts'));
  const {machineSaveFields, machineStamp, mayFollow} = await import(gui('machine-draft.ts'));
  const {runnersCommand} = await import('../src/runners-command.mjs');
  const home = homeWith(machineShaped(), 'kadan-screen-data-m-');
  const saved = fileJson(home), base = presetStamp(saved), machineBase = machineStamp(saved);
  const draft = stagePreset(saved, 'watch', false, c('codex', 'gpt-t-luna', 'low'), 'add');
  // 남이 기계 공통의 설명 AI를 바꿨다(revision 122). 프리셋 지문은 같다.
  runnersCommand(['set', 'explain'], {runner: 'agy', model: 'gem-t-high', revision: REVISION, reason: '남의 변경'}, {home, by: '사람', record: () => {}});
  const theirs = fileJson(home);
  assert.equal(presetStamp(theirs), base);
  assert.equal(mayFollow(theirs, presetStamp(theirs) === base, machineBase, true), false);
  // 그래서 변경안의 버전은 121 그대로이고, 그 본문은 남의 변경을 덮지 못한다.
  const made = machineSaveFields(draft, saved, '화면 저장', 2);
  assert.equal(made.fields.revision, String(REVISION));
  const response = await withWall(home, post => post('/runners/machine-save', made.fields));
  assert.equal(response.status, 409);
  assert.match(response.body, /설정이 바뀌었다\(현재 revision 122\)/);
  assert.deepEqual(fileJson(home).machine.roles.explain, c('agy', 'gem-t-high'));
  // PR 3b: 편집기는 표마다 자기 자리의 지문만 견준다(tableStatus) — 위 표를 고치는 중에 서버의 위 자리가 바뀌면 그 표만 충돌이다
  // (tests/runner-screen-tables.test.mjs S5).
  assert.match(fs.readFileSync(gui('pages/PresetEditor.tsx'), 'utf8'), /tableStatus\(/);
});

test('J3 프리셋 쪽만 고치는 중에는 서버의 machine이 바뀌어도 지금처럼 버전을 이어 쓰고, 그 프리셋 저장을 서버가 받는다', async () => {
  const {followSettings, presetSaveFields, presetStamp, stagePreset} = await import(gui('preset-draft.ts'));
  const {machineStamp, mayFollow} = await import(gui('machine-draft.ts'));
  const {runnersCommand} = await import('../src/runners-command.mjs');
  const home = homeWith(machineShaped(), 'kadan-screen-data-m-');
  const saved = fileJson(home), base = presetStamp(saved), machineBase = machineStamp(saved);
  const draft = stagePreset(saved, 'worker', false, c('claude', 'claude-t-opus', 'medium'), 'add');
  runnersCommand(['set', 'explain'], {runner: 'agy', model: 'gem-t-high', revision: REVISION, reason: '남의 변경'}, {home, by: '사람', record: () => {}});
  const theirs = fileJson(home);
  // 기계 공통 변경안이 없으므로(machineDirty 아님) 이어 쓴다.
  assert.equal(mayFollow(theirs, presetStamp(theirs) === base, machineBase, false), true);
  const followed = followSettings(draft, theirs);
  assert.equal(followed.revision, REVISION + 1);
  const response = await withWall(home, post => post('/runners/preset-save', presetSaveFields(followed, '프리셋 저장')));
  assert.equal(response.status, 200, JSON.stringify(response.body));
  // 남이 바꾼 기계 공통 값은 그대로다(프리셋 저장은 machine을 건드리지 않는다).
  assert.deepEqual(fileJson(home).machine.roles.explain, c('agy', 'gem-t-high'));
  assert.deepEqual(fileJson(home).presets.B.roles.worker, c('claude', 'claude-t-opus', 'medium'));
});

test('J4 프리셋 쪽 대체 후보를 마지막까지 지워 저장한 직후: 변경안의 프리셋 지문이 서버 설정의 지문과 같다(거짓 충돌 없음)', async () => {
  const {stagePreset, presetSaveFields, presetStamp} = await import(gui('preset-draft.ts'));
  const home = homeWith(machineShaped(), 'kadan-screen-data-m-');
  let draft = fileJson(home);
  for (const _ of draft.presets.B.fallback.reviewer) draft = stagePreset(draft, 'reviewer', true, c('codex', 'gpt-t-sol', 'high'), 'remove:1');
  draft = stagePreset(draft, 'worker-hard', true, c('codex', 'gpt-t-sol', 'high'), 'remove:1');
  assert.deepEqual([draft.presets.B.fallback.reviewer, draft.presets.B.fallback['worker-hard']], [[], []]);
  const response = await withWall(home, post => post('/runners/preset-save', presetSaveFields(draft, '후보 비움')));
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const server = fileJson(home);
  assert.equal(Object.hasOwn(server.presets.B.fallback ?? {}, 'reviewer'), false, '서버는 빈 목록을 저장하지 않는다');
  assert.equal(presetStamp(draft), presetStamp(server));
  // 한쪽만 비운 경우도 같다.
  const second = homeWith(machineShaped(), 'kadan-screen-data-m-');
  let one = fileJson(second);
  for (const _ of one.presets.B.fallback.reviewer) one = stagePreset(one, 'reviewer', true, c('codex', 'gpt-t-sol', 'high'), 'remove:1');
  assert.equal((await withWall(second, post => post('/runners/preset-save', presetSaveFields(one, '후보 비움')))).status, 200);
  assert.equal(presetStamp(one), presetStamp(fileJson(second)));
});

test('J5 시니어를 0명으로 만든 변경안: 화면 함수는 요청을 만들지 않는다(같은 한 벌을 그대로 보내면 서버가 409로 거절한다)', async () => {
  const {stagePreset} = await import(gui('preset-draft.ts'));
  const {machineSaveFields} = await import(gui('machine-draft.ts'));
  const home = homeWith(machineShaped(), 'kadan-screen-data-m-');
  const saved = fileJson(home);
  let draft = saved;
  for (const _ of saved.machine.roles.senior) draft = stagePreset(draft, 'senior', true, c('codex', 'gpt-t-sol', 'high'), 'remove:1');
  assert.deepEqual(draft.machine.roles.senior, []);
  assert.deepEqual(machineSaveFields(draft, saved, '화면 저장', 2), {ok: false, code: 'cannot-clear', roles: ['senior']});
  // 대조: 그 한 벌을 그대로 보내면 서버가 거절한다.
  const raw = {value: JSON.stringify({roles: draft.machine.roles, fallback: draft.machine.fallback}), revision: String(REVISION), reason: '그대로'};
  const response = await withWall(home, post => post('/runners/machine-save', raw));
  assert.equal(response.status, 409);
  assert.equal(fileJson(home).revision, REVISION);
});
