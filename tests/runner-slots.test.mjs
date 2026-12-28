// 실행 모델 설정 겸용 읽기(PR 1): 슈퍼감독·감시 AI·시니어·설명 AI·비서 다섯 자리를 machine 칸이 있으면 거기서,
// 없으면 지금처럼 프리셋에서 읽는다. 감독이 고정한 기대값 표의 행 번호(E1~E14)를 시험 이름에 넣었다.
// 기준값(tests/fixtures/runner-slots-baseline.json)은 machine 칸을 모르는 origin/main 코드(f7f30d50, 이 PR 전)로 만들었다.
// 손으로 고치지 않는다: 자료(tests/helpers/runner-slots-fixture.mjs)를 바꾸면 그 커밋의 코드로 collect()를 다시 돌려 만든다.
// 새 파일(src/runner-slots.mjs)은 필요한 시험 안에서만 불러온다 — "지금과 같다" 시험이 새 파일 없이도 돌아야 한다.
// 모델 이름은 모두 가짜다. 설정은 격리 홈에만 쓴다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  SETTINGS_ROLES, explainChain, launchFor, launchForFallback, launchForHard, readSettings, removeRunnerModel, watchJudgeChain,
} from '../src/runner-settings.mjs';
import {runnersCommand} from '../src/runners-command.mjs';
import {runnersData} from '../src/dashboard/settings.mjs';
import {renderRunnerSettings} from '../src/runner-settings-wall.mjs';
import {secretaryCommandFromSettings} from '../src/secretary-settings.mjs';
import {seniorCommandLines} from '../src/senior.mjs';
import {MACHINE, SECRETARY_CMD, SECRETARY_ID, c, collect, homeWith, machineShaped, opsShaped} from './helpers/runner-slots-fixture.mjs';

const BASELINE = JSON.parse(fs.readFileSync(new URL('./fixtures/runner-slots-baseline.json', import.meta.url), 'utf8'));
const FIVE = ['super', 'watch', 'senior', 'explain', 'secretary'];
const SCREEN_PARTS = ['screen', 'screenKeys', 'wallHtml'];
const without = (value, keys) => Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));
const show = home => runnersCommand(['show'], {}, {home});
const screen = home => runnersData({home, entries: []}, new URL('http://127.0.0.1/'), {});
const readFile = home => JSON.parse(fs.readFileSync(path.join(home, 'runner-settings.json'), 'utf8'));

for (const active of ['B', 'B-x']) {
  test(`E1 machine 없는 운영 모양 파일(활성 ${active}): 아홉 자리 1순위·대체 후보·명령 글·--fallback N 결과가 origin/main 기준값과 같다`, () => {
    const got = collect(homeWith(opsShaped(active)));
    assert.deepEqual(without(got, SCREEN_PARTS), without(BASELINE[active], SCREEN_PARTS));
  });
}

test('E1 machine 없는 파일은 활성 프리셋을 바꾸면 지금처럼 다섯 자리도 따라 바뀐다', () => {
  const b = collect(homeWith(opsShaped('B'))), x = collect(homeWith(opsShaped('B-x')));
  assert.notEqual(b.launch.super.model, x.launch.super.model);
  assert.notDeepEqual(b.watchChain.map(item => item.model), x.watchChain.map(item => item.model));
  assert.notDeepEqual(b.explainChain, x.explainChain);
  assert.notDeepEqual(b.show.roles.senior, x.show.roles.senior);
  assert.notEqual(b.secretary.applied.model, x.secretary.applied.model);
  assert.equal(b.watchChain.every(item => item.preset === 'B'), true);
  assert.equal(x.launch.super.preset, 'B-x');
});

for (const active of ['B', 'B-x']) {
  test(`E2 machine 있는 파일(활성 ${active}): 다섯 자리는 machine 값, 감독·작업자·어려운 일·검수자는 프리셋 값이다`, async () => {
    const home = homeWith(machineShaped(active)), settings = readSettings(home);
    // 다섯 자리: 활성 프리셋과 무관하게 machine.roles.
    const superLaunch = launchFor(settings, 'super');
    assert.deepEqual({runner: superLaunch.runner, model: superLaunch.model, effort: superLaunch.effort}, MACHINE.roles.super);
    assert.equal(superLaunch.preset, null);
    assert.equal(superLaunch.scope, 'machine');
    assert.equal(superLaunch.cmd, 'claude --model claude-t-fable --effort low --dangerously-skip-permissions');
    const shown = show(home);
    for (const role of FIVE) assert.deepEqual(shown.roles[role], MACHINE.roles[role], role);
    assert.deepEqual(screen(home).seniorCommands, seniorCommandLines(MACHINE.roles.senior));
    const secretary = secretaryCommandFromSettings({home, command: SECRETARY_CMD});
    assert.equal(secretary.command, `'codex' 'resume' '${SECRETARY_ID}' '--model' 'gpt-t-m3' '-c' 'model_reasoning_effort="low"'`);
    // 네 자리: 프리셋 값이고 machine 없는 파일의 기준값과 글자까지 같다(새 칸 없음).
    for (const profile of ['worker', 'reviewer', 'conductor'])
      assert.deepEqual(JSON.parse(JSON.stringify(launchFor(settings, profile))), BASELINE[active].launch[profile], profile);
    assert.deepEqual(JSON.parse(JSON.stringify(launchForHard(settings))), BASELINE[active].hard);
    for (const role of ['worker', 'worker-hard', 'reviewer', 'conductor']) {
      const list = [1, 2, 3, 4].map(n => { try { return launchForFallback(settings, role, n); } catch (error) { return {error: error.message}; } });
      assert.deepEqual(JSON.parse(JSON.stringify(list)), BASELINE[active].fallback[role], role);
    }
    // 자리 해석 함수 하나가 집을 정한다.
    const {MACHINE_ROLES, slotHome} = await import('../src/runner-slots.mjs');
    assert.deepEqual(MACHINE_ROLES, FIVE);
    for (const role of FIVE) assert.equal(slotHome(settings, role).scope, 'machine', role);
    const worker = slotHome(settings, 'worker', 'x-루프');
    assert.equal(worker.scope, 'preset');
    assert.equal(worker.preset, 'x-루프');
    assert.equal(worker.roles, settings.presets['x-루프'].roles);
    const plain = readSettings(homeWith(opsShaped(active)));
    for (const role of SETTINGS_ROLES) assert.equal(slotHome(plain, role).scope, 'preset', role);
    assert.equal(slotHome(plain, 'watch').roles, plain.presets[active].roles);
  });
}

test('E2 machine 있는 파일은 활성 프리셋을 바꿔도 다섯 자리와 그 대체 후보가 그대로다(감시 AI 순서·설명 AI 대체 후보 포함)', () => {
  const pick = active => {
    const home = homeWith(machineShaped(active)), settings = readSettings(home), shown = show(home);
    return {super: launchFor(settings, 'super'), watch: watchJudgeChain(settings), explain: explainChain(settings),
      roles: Object.fromEntries(FIVE.map(role => [role, shown.roles[role]])),
      fallback: Object.fromEntries(['super', 'watch', 'explain'].map(role => [role, shown.fallback[role]])),
      secretary: secretaryCommandFromSettings({home, command: SECRETARY_CMD}).extra};
  };
  const b = pick('B'), x = pick('B-x');
  assert.deepEqual(b, x);
  // 감시 AI 자동 하향: 1순위 포함 최대 3개, machine 목록 순서. 프리셋 B에 남은 목록(gpt-t-m1·m2)은 쓰지 않는다.
  assert.deepEqual(b.watch.map(item => [item.model, item.effort, item.fallbackIndex]),
    [['gpt-t-astra', 'high', 0], ['gpt-t-m3', 'low', 1], ['gpt-t-luna', 'high', 2]]);
  assert.equal(b.watch.every(item => item.preset === null && item.scope === 'machine' && item.revision === 121), true);
  // 설명 AI: 1순위와 대체 후보 모두 machine. 프리셋 B에 남은 대체 후보(claude-t-opus)는 쓰지 않는다.
  assert.deepEqual(b.explain.map(item => [item.runner, item.model, item.fallbackIndex]),
    [['claude', 'claude-t-sonnet', 0], ['agy', 'gem-t-xhigh', 1]]);
  assert.equal(b.explain.every(item => item.preset === null && item.scope === 'machine'), true);
});

test('E3 machine에서 비운 설명 AI는 프리셋 값으로 되살아나지 않고, 비운 비서는 저장된 명령 그대로다', () => {
  const machine = {roles: {super: MACHINE.roles.super, watch: MACHINE.roles.watch, senior: MACHINE.roles.senior}};
  const home = homeWith(machineShaped('B', machine)), settings = readSettings(home);
  assert.ok(settings.presets.B.roles.explain && settings.presets.B.roles.secretary, '활성 프리셋에는 값이 남아 있다');
  assert.equal(explainChain(settings), null);
  assert.equal(show(home).launch.explain, null);
  assert.equal(screen(home).commands.explain, '미설정 — 설명 AI는 아무것도 하지 않는다');
  assert.equal('explain' in show(home).roles, false);
  const secretary = secretaryCommandFromSettings({home, command: SECRETARY_CMD});
  assert.deepEqual({command: secretary.command, extra: secretary.extra, applied: secretary.applied, skipped: secretary.skipped, notice: secretary.notice},
    {command: SECRETARY_CMD, extra: {}, applied: null, skipped: null, notice: null});
  assert.equal(show(home).launch.secretary, '비어 있음 — 저장된 명령 그대로 다시 연다');
  // machine.fallback 칸이 없는 것은 정상이다: 감시 AI는 1순위 하나만 돈다(프리셋의 목록으로 내려가지 않는다).
  assert.deepEqual(watchJudgeChain(settings).map(item => item.model), ['gpt-t-astra']);
});

test('E4 machine 칸 모양이 깨진 파일은 말없이 비우지 않고 "실행 모델 설정 손상"으로 멈춘다', () => {
  const cases = {
    'machine이 글자': 'x', 'machine이 숫자': 5, 'machine이 목록': [], 'machine이 null': null, 'machine이 false': false,
    'machine: {}': {}, 'roles가 글자': {roles: 'x'}, 'roles가 목록': {roles: []}, 'roles가 null': {roles: null},
    'fallback이 글자': {roles: {}, fallback: 'x'}, 'fallback이 목록': {roles: {}, fallback: []}, 'fallback이 null': {roles: {}, fallback: null},
  };
  for (const [name, machine] of Object.entries(cases)) {
    const home = homeWith({...opsShaped(), machine});
    assert.throws(() => readSettings(home), /실행 모델 설정 손상/, name);
    assert.throws(() => show(home), /실행 모델 설정 손상/, name);
  }
  // 값이 하나도 없는 roles 객체와 fallback 없는 것은 손상이 아니다(다섯 자리 모두 "값 없음").
  const empty = readSettings(homeWith({...opsShaped(), machine: {roles: {}}}));
  assert.equal(launchFor(empty, 'super'), null);
  assert.equal(watchJudgeChain(empty), null);
});

test('E5 machine.roles.senior가 한 명짜리 객체면 한 명짜리 목록으로 읽힌다', () => {
  const one = c('codex', 'gpt-t-terra', 'medium');
  const home = homeWith(machineShaped('B', {roles: {...MACHINE.roles, senior: one}}));
  assert.deepEqual(readSettings(home).machine.roles.senior, [one]);
  assert.deepEqual(show(home).roles.senior, [one]);
  assert.deepEqual(screen(home).seniorCommands, seniorCommandLines([one]));
});

test('E6 슈퍼감독 --fallback 번호는 machine 목록에서 읽고, machine 없는 파일은 지금처럼 프리셋 목록에서 읽는다', () => {
  const settings = readSettings(homeWith(machineShaped('B')));
  assert.equal(settings.presets.B.fallback.super.length, 1, '프리셋에는 다른 목록 1개가 남아 있다');
  const first = launchForFallback(settings, 'super', 1), second = launchForFallback(settings, 'super', '2');
  assert.deepEqual([first.model, first.fallbackIndex, first.preset, first.scope], ['gpt-t-sol', 1, null, 'machine']);
  assert.deepEqual([second.model, second.fallbackIndex, second.preset, second.scope], ['claude-t-sonnet', 2, null, 'machine']);
  assert.equal(second.cmd, 'claude --model claude-t-sonnet --effort medium --dangerously-skip-permissions');
  assert.throws(() => launchForFallback(settings, 'super', 3), /없는 폴백 번호: 3 — 가능: 1\.\.2/);
  // 프리셋을 지정해 불러도 슈퍼감독은 machine 목록이다(없는 프리셋 이름으로 먼저 실패하지 않는다).
  assert.equal(launchForFallback(settings, 'super', 1, 'x-루프').model, 'gpt-t-sol');
  // machine 없는 파일: 프리셋 목록, 반환 칸도 지금 그대로.
  const plainValue = opsShaped();
  plainValue.presets.B.fallback.super = [c('codex', 'gpt-t-terra', 'low')];
  const plain = readSettings(homeWith(plainValue));
  const old = launchForFallback(plain, 'super', 1);
  assert.deepEqual(old, {cmd: 'codex -p lite --model gpt-t-terra -c model_reasoning_effort="low" --no-alt-screen', role: 'super', preset: 'B',
    revision: 121, fallbackIndex: 1, runner: 'codex', model: 'gpt-t-terra', effort: 'low'});
  assert.throws(() => launchForFallback(plain, 'super', 2), /없는 폴백 번호: 2 — 가능: 1\.\.1/);
});

test('E10 kadan runners show: 아홉 자리 꼴은 그대로, 값·명령 글은 자리별 집에서, 자리마다 scope, 프리셋에 남은 값은 경고 한 줄', () => {
  const home = homeWith(machineShaped('B')), shown = show(home), plain = readSettings(homeWith(opsShaped('B')));
  assert.deepEqual(Object.keys(shown.roles).sort(), [...SETTINGS_ROLES].sort());
  for (const role of ['conductor', 'worker', 'worker-hard', 'reviewer']) assert.deepEqual(shown.roles[role], plain.presets.B.roles[role], role);
  assert.deepEqual(shown.scope, {worker: 'preset', reviewer: 'preset', conductor: 'preset', 'worker-hard': 'preset',
    super: 'machine', watch: 'machine', senior: 'machine', explain: 'machine', secretary: 'machine'});
  // 대체 후보: 세 자리는 machine 목록(프리셋에 남은 super·watch·explain 목록은 내지 않는다), 나머지는 프리셋 목록.
  assert.deepEqual(Object.keys(shown.fallback).sort(), ['explain', 'reviewer', 'super', 'watch', 'worker-hard']);
  for (const role of ['super', 'watch', 'explain'])
    assert.deepEqual(shown.fallback[role].map(({cmd, ...item}) => item), MACHINE.fallback[role], role);
  assert.deepEqual(shown.fallback.reviewer, BASELINE.B.show.fallback.reviewer);
  assert.deepEqual(shown.fallback['worker-hard'], BASELINE.B.show.fallback['worker-hard']);
  // 명령 글도 같은 집 기준이다.
  assert.equal(shown.launch.super, 'claude --model claude-t-fable --effort low --dangerously-skip-permissions');
  assert.equal(shown.launch.watch, 'KADAN_JUDGE_MODEL=gpt-t-astra KADAN_JUDGE_EFFORT=high watch-judge.sh (codex exec)');
  assert.equal(shown.launch.senior, seniorCommandLines(MACHINE.roles.senior).join(' + '));
  assert.match(shown.launch.explain, /claude-t-sonnet/);
  assert.match(shown.launch.secretary, /--model gpt-t-m3 -c model_reasoning_effort="low"/);
  assert.equal(shown.fallback.super[0].cmd, 'codex -p lite --model gpt-t-sol -c model_reasoning_effort="high" --no-alt-screen');
  assert.equal(shown.fallback.watch[0].cmd, 'KADAN_JUDGE_MODEL=gpt-t-m3 KADAN_JUDGE_EFFORT=low watch-judge.sh (codex exec)');
  for (const role of ['worker', 'reviewer', 'conductor', 'worker-hard']) assert.equal(shown.launch[role], BASELINE.B.show.launch[role], role);
  // 남은 값 경고 한 줄.
  assert.equal(shown.warnings.length, 1);
  assert.match(shown.warnings[0], /프리셋.*B.*기계 공통.*쓰이지 않는다/);
  // 프리셋에 다섯 자리 값이 하나도 없으면 경고가 없다.
  const clean = machineShaped('B');
  for (const preset of Object.values(clean.presets)) {
    for (const role of FIVE) delete preset.roles[role];
    for (const role of ['super', 'watch', 'explain']) delete preset.fallback[role];
  }
  assert.equal(show(homeWith(clean)).warnings, undefined);
});

test('E10 machine 없는 파일의 runners show: 값·명령 글은 지금과 같고 scope는 모두 preset, 경고 없음', () => {
  const shown = show(homeWith(opsShaped('B')));
  assert.deepEqual(shown.scope, Object.fromEntries(SETTINGS_ROLES.map(role => [role, 'preset'])));
  assert.equal(shown.warnings, undefined);
  const {path: _path, scope: _scope, extraReviewers: _extra, ...rest} = shown;
  assert.deepEqual(JSON.parse(JSON.stringify(rest)), BASELINE.B.show);
});

test('E11 machine에서만 쓰는 모델은 목록에서 뺄 수 없다(쓰는 곳 검사가 machine도 훑는다)', () => {
  const value = machineShaped('B', {
    roles: {...MACHINE.roles, watch: c('codex', 'gpt-t-only', 'low')},
    fallback: {...MACHINE.fallback, explain: [c('agy', 'gem-t-only')]},
  });
  value.runners.codex.models.push({model: 'gpt-t-only', efforts: ['low']}, {model: 'gpt-t-unused', efforts: ['low']});
  value.runners.agy.models.push({model: 'gem-t-only', efforts: []});
  const home = homeWith(value), records = [];
  const meta = revision => ({revision, by: 'kyle', reason: '시험', record: entry => records.push(entry)});
  assert.throws(() => removeRunnerModel(home, {runner: 'codex', model: 'gpt-t-only', ...meta(121)}), /쓰는 곳이 있어 지울 수 없다 — 기계 공통 watch 값/);
  assert.throws(() => removeRunnerModel(home, {runner: 'agy', model: 'gem-t-only', ...meta(121)}), /쓰는 곳이 있어 지울 수 없다 — 기계 공통 explain 대체 후보 1번/);
  assert.equal(readFile(home).revision, 121);
  assert.deepEqual(records, []);
  // 아무 데서도 안 쓰는 모델은 지금처럼 빠지고, 저장 뒤에도 machine 칸은 그대로 남는다.
  removeRunnerModel(home, {runner: 'codex', model: 'gpt-t-unused', ...meta(121)});
  assert.equal(readFile(home).revision, 122);
  assert.deepEqual(readFile(home).machine, value.machine);
});

// 응답 전체 값을 대조한다(바깥의 window·idleRoles·history 포함). 새로 생긴 machine 칸만 뺀다.
test('E13 대시보드 읽기 응답(machine 없는 파일): 기존 응답 전체 값이 origin/main 기준값과 같다', () => {
  for (const active of ['B', 'B-x']) {
    const got = collect(homeWith(opsShaped(active)));
    assert.deepEqual(got.screen, BASELINE[active].screen, active);
    assert.deepEqual(got.screenKeys, BASELINE[active].screenKeys, active);
    assert.deepEqual(Object.keys(got.screen).sort(), got.screenKeys, active);
    for (const key of ['window', 'idleRoles', 'history']) assert.notEqual(BASELINE[active].screen[key], undefined, key);
  }
});

test('E13 대시보드 읽기 응답(machine 없는 파일): 새 machine 묶음은 present:false이고 값은 활성 프리셋에서 온다', () => {
  for (const active of ['B', 'B-x']) {
    const home = homeWith(opsShaped(active));
    const data = screen(home), preset = readSettings(home).presets[active];
    assert.deepEqual(Object.keys(data).sort(), [...BASELINE[active].screenKeys, 'machine'].sort());
    assert.equal(data.machine.present, false);
    assert.deepEqual(data.machine.roles, Object.fromEntries(FIVE.map(role => [role, preset.roles[role]])));
    assert.deepEqual(data.machine.fallback, {watch: preset.fallback.watch});
    assert.deepEqual(data.machine.commands, Object.fromEntries(FIVE.map(role => [role, data.commands[role]])));
  }
});

test('E13 대시보드 읽기 응답(machine 있는 파일): 다섯 자리 명령 글과 machine 묶음이 machine 칸에서 온다', () => {
  const home = homeWith(machineShaped('B')), data = screen(home);
  assert.deepEqual(data.machine.roles, MACHINE.roles);
  assert.deepEqual(data.machine.fallback, MACHINE.fallback);
  assert.equal(data.machine.present, true);
  assert.deepEqual(Object.keys(data.machine.commands), FIVE);
  assert.equal(data.commands.super, 'claude --model claude-t-fable --effort low --dangerously-skip-permissions');
  assert.equal(data.commands.watch, 'KADAN_JUDGE_MODEL=gpt-t-astra KADAN_JUDGE_EFFORT=high watch-judge.sh (codex exec)');
  assert.equal(data.commands.senior, seniorCommandLines(MACHINE.roles.senior).join(' + '));
  assert.match(data.commands.explain, /claude-t-sonnet/);
  assert.match(data.commands.secretary, /--model gpt-t-m3/);
  assert.deepEqual(data.machine.commands, Object.fromEntries(FIVE.map(role => [role, data.commands[role]])));
  assert.deepEqual(data.seniorCommands, seniorCommandLines(MACHINE.roles.senior));
  // 대체 후보 명령 글: 세 자리는 machine 목록, 나머지는 프리셋 목록(kadan runners show와 같은 값).
  const shown = show(home);
  assert.deepEqual(Object.keys(data.fallbackCommands).sort(), Object.keys(shown.fallback).sort());
  for (const role of Object.keys(shown.fallback)) assert.deepEqual(data.fallbackCommands[role], shown.fallback[role].map(item => item.cmd), role);
  assert.equal(data.fallbackCommands.watch.length, 3);
  // 프리셋 네 자리의 명령 글은 machine 없는 파일과 같다. 설정 원문도 통째로 실린다(화면이 machine 칸을 읽는다).
  for (const role of ['worker', 'reviewer', 'conductor', 'worker-hard']) assert.equal(data.commands[role], BASELINE.B.screen.commands[role], role);
  assert.deepEqual(data.settings.machine, MACHINE);
});

test('E14 옛 HTML 화면: machine 없는 파일의 출력은 origin/main 기준값과 글자까지 같다', () => {
  for (const active of ['B', 'B-x'])
    assert.equal(renderRunnerSettings({home: homeWith(opsShaped(active)), entries: [], token: 't'}), BASELINE[active].wallHtml, active);
});

test('E14 옛 HTML 화면: machine 있는 파일에서는 슈퍼감독 줄의 값·명령·대체 후보가 machine 기준이다', () => {
  const html = renderRunnerSettings({home: homeWith(machineShaped('B')), entries: [], token: 't'});
  assert.match(html, /<th scope="row">슈퍼감독<br><small class="muted">super<\/small><\/th><td>claude \/ claude-t-fable \/ low<\/td><td><code>claude --model claude-t-fable --effort low --dangerously-skip-permissions<\/code><\/td><td>2개<\/td>/);
  assert.match(html, /<h4>슈퍼감독 폴백 순서<\/h4><ol><li><span>1번 codex \/ gpt-t-sol \/ high<\/span>/);
});
