// 감독·슈퍼감독 한도 경보에 붙는 `kadan swap` 교대 한 줄(kadan/work-conductor-fallback). 순수 함수만 시험한다:
// 설정·원장 항목은 손으로 만든 가짜 값이고, 역할명·모델명은 일반 예시다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {limitFallbackLine} from '../src/watch-limit-fallback.mjs';
import {launchForFallback} from '../src/runner-settings.mjs';
import {startDigest} from '../src/lifecycle-tail.mjs';
import {claudeSettingsPath} from '../src/stop-hook-settings.mjs';
import {formatAlertBody} from '../src/watch-alert-body.mjs';

// 저장된 설정처럼 실행기마다 모델 목록을 둔다: 목록에 없는 후보는 안내하지 않는다(KDN-TODO-089).
const listed = (efforts, ...models) => models.map(model => ({model, efforts}));
const EFFORTS = ['low', 'medium', 'high'];
const RUNNERS = {
  codex: {spawn: 'codex --model {model} -c model_reasoning_effort="{effort}"', models: listed(EFFORTS, 'gpt-6.1-sol', 'gpt-6-astra')},
  claude: {spawn: 'claude --model {model} --effort {effort}', models: listed(EFFORTS, 'claude-opus-5-5', 'claude-sonnet-5-5')},
  omo: {spawn: 'omo --model {model}', models: listed([], 'command-code/deepseek-v4.1-flash')},
};
const item = (runner, model, effort = 'high') => ({runner, model, effort});
const GPT = item('codex', 'gpt-6.1-sol');
const GPT2 = item('codex', 'gpt-6-astra');
const OPUS = item('claude', 'claude-opus-5-5');
const SONNET = item('claude', 'claude-sonnet-5-5');
const DEEP = item('omo', 'command-code/deepseek-v4.1-flash');
const settings = ({roles = {}, fallback = {}, machine, blocked} = {}) => ({
  version: 1, revision: 9, activePreset: 'main', runners: RUNNERS,
  presets: {main: {roles: {worker: GPT, reviewer: OPUS, conductor: OPUS, ...roles}, fallback}},
  ...(machine ? {machine} : {}),
  ...(blocked ? {blocked} : {}),
});
const rawOf = value => RUNNERS[value.runner].spawn.replace('{model}', value.model).replace('{effort}', value.effort);
const start = (role, value, extra = {}) => ({kind: 'start', role, session: `kadan-${role}`, cmd: rawOf(value), ...extra});
const LIMIT = "You've hit your 5-hour limit · resets 3:10pm (Asia/Seoul)";
const alertOf = (role, extra = {}) => ({id: `supervisor-limit:kadan-${role}`, kind: '한도', role, session: `kadan-${role}`, line: LIMIT, ...extra});
const swapLine = (role, cmd, n = 1) => `대체 후보 ${n}번 있음 — 감독 지침 한도 교대 절차대로(실제 멈춤·화면 재확인, 계정 전환 뒤면 원래 세션에 이어가기 1회 먼저 → 맥락 이어받는 교대): `
  + `kadan swap ${role} --to <새 이름> --at-boundary --hierarchy <관계표 절대경로> --context <인계 기준 문서 절대경로> --cmd '${cmd}'`;
const conductorLine = (entries, s, role = 'boss') => limitFallbackLine({alert: alertOf(role), entries, settings: s, ocx: null});

test('일반감독: 프리셋 fallback.conductor 1번으로 맥락 이어받는 swap 한 줄(--cmd는 훅 없는 원본 명령)', () => {
  const line = conductorLine([start('boss', OPUS, {roleProfile: 'conductor'})], settings({fallback: {conductor: [SONNET, GPT2]}}));
  assert.equal(line, swapLine('boss', 'claude --model claude-sonnet-5-5 --effort high'));
});

test('슈퍼감독: machine 칸이 있으면 machine.fallback.super, 프리셋에 남은 옛 목록은 쓰지 않는다', () => {
  const s = settings({
    fallback: {super: [DEEP]},
    machine: {roles: {super: OPUS}, fallback: {super: [GPT2]}},
  });
  const line = limitFallbackLine({alert: alertOf('top'), entries: [start('top', OPUS, {roleProfile: 'super'})], settings: s, ocx: null});
  assert.equal(line, swapLine('top', 'codex --model gpt-6-astra -c model_reasoning_effort="high"'));
});

test('슈퍼감독: machine 칸이 없는 옛 파일은 활성 프리셋의 fallback.super를 읽는다', () => {
  const s = settings({fallback: {super: [SONNET]}});
  const line = limitFallbackLine({alert: alertOf('top'), entries: [start('top', OPUS, {roleProfile: 'super'})], settings: s, ocx: null});
  assert.equal(line, swapLine('top', 'claude --model claude-sonnet-5-5 --effort high'));
  const empty = settings({machine: {roles: {super: OPUS}}, fallback: {super: [SONNET]}});
  assert.equal(limitFallbackLine({alert: alertOf('top'), entries: [start('top', OPUS, {roleProfile: 'super'})], settings: empty, ocx: null}), null,
    'machine 칸이 있는데 그 목록이 비면 프리셋 값으로 되돌리지 않는다');
});

test('시작 번호: 폴백 번호로 뜬 세션은 그다음, 후보로 이미 교대한 세션은 목록에서 자기 다음, 마지막이면 줄 없음', () => {
  const s = settings({fallback: {conductor: [SONNET, GPT2, DEEP]}});
  const mark = {roleProfile: 'conductor'};
  assert.match(conductorLine([start('boss', SONNET, {...mark, fallbackIndex: 1})], s), /^대체 후보 2번 있음 .*--cmd 'codex --model gpt-6-astra /u);
  // swap --cmd로 1번 후보로 바뀐 감독(fallbackIndex 없음)은 1번으로 되돌아가지 않고 2번을 본다.
  assert.match(conductorLine([start('boss', SONNET, mark)], s), /^대체 후보 2번 있음 /u);
  assert.match(conductorLine([start('boss', GPT2, mark)], s), /^대체 후보 3번 있음 .*--cmd 'omo --model command-code\/deepseek-v4\.1-flash'$/u);
  assert.equal(conductorLine([start('boss', DEEP, mark)], s), null, '마지막 후보로 떠 있으면 줄 없음');
  assert.equal(conductorLine([start('boss', DEEP, {...mark, fallbackIndex: 3})], s), null, '마지막 번호로 뜬 세션도 줄 없음');
  // 목록에 없는 모델이면 1번부터.
  assert.match(conductorLine([start('boss', OPUS, mark)], s), /^대체 후보 1번 있음 /u);
});

test('같은 실행기·모델, 이 자리에서 차단한 모델, 명령을 못 읽는 후보는 건너뛰고 다음 후보를 본다', () => {
  const mark = {roleProfile: 'conductor'};
  const broken = {runner: 'nowhere', model: 'x-model', effort: 'high'};
  const s = settings({
    fallback: {conductor: [OPUS, broken, GPT2, DEEP]},
    blocked: [{model: 'gpt-6-astra', roles: ['conductor']}],
  });
  // 1번은 지금 세션과 같은 모델, 2번은 틀 없는 실행기, 3번은 감독 자리 차단 → 4번.
  assert.match(conductorLine([start('boss', OPUS, mark)], s), /^대체 후보 4번 있음 .*--cmd 'omo --model /u);
  // 차단이 다른 역할(작업자)에만 걸려 있으면 감독 후보는 그대로 쓴다.
  const other = settings({fallback: {conductor: [GPT2]}, blocked: [{model: 'gpt-6-astra', roles: ['worker']}]});
  assert.match(conductorLine([start('boss', OPUS, mark)], other), /^대체 후보 1번 있음 /u);
  // 후보가 전부 쓸 수 없으면 줄 없음.
  assert.equal(conductorLine([start('boss', OPUS, mark)], settings({fallback: {conductor: [OPUS, broken]}})), null);
});

test('붙이지 않는 경우: 비서·프로필 없음·목록 빔·목록 없는 프리셋·설정 없음·명령 못 읽음·감독 한도 경보가 아님', () => {
  const s = settings({fallback: {conductor: [SONNET]}});
  const mark = {roleProfile: 'conductor'};
  for (const profile of ['secretary', undefined])
    assert.equal(conductorLine([start('boss', OPUS, profile ? {roleProfile: profile} : {})], s), null, String(profile));
  assert.equal(conductorLine([start('boss', OPUS, mark)], settings()), null, '목록 칸 없음');
  assert.equal(conductorLine([start('boss', OPUS, mark)], settings({fallback: {conductor: []}})), null, '목록 빔');
  assert.equal(conductorLine([start('boss', OPUS, mark)], {...s, activePreset: 'gone'}), null, '없는 프리셋');
  assert.equal(conductorLine([start('boss', OPUS, {...mark, presetSource: true, settingsPreset: 'gone'})], s), null, '고정된 프리셋이 사라짐');
  assert.equal(conductorLine([start('boss', OPUS, mark)], null), null, '설정 없음');
  assert.equal(conductorLine([], s), null, '시작 기록 없음');
  assert.equal(conductorLine([{...start('boss', OPUS, mark), cmd: 'echo hi'}], s), null, '지금 세션의 실행기·모델을 못 읽음');
  assert.equal(limitFallbackLine({alert: alertOf('boss', {id: 'disconnect:kadan-boss:x'}), entries: [start('boss', OPUS, mark)], settings: s, ocx: null}), null, '감독 한도 경보가 아님');
  assert.equal(limitFallbackLine({alert: {...alertOf('boss'), kind: '끊김'}, entries: [start('boss', OPUS, mark)], settings: s, ocx: null}), null, '한도가 아님');
  assert.equal(limitFallbackLine({alert: alertOf('boss', {line: '■ Exceeded retry limit, last status: 429 Too Many Requests'}),
    entries: [start('boss', OPUS, mark)], settings: s, ocx: null}), null, '일시적 429');
});

test('codex 감독: ocx 결과가 없으면(감독 한도 경로) 막지 않고, 새로고침 결과가 실제로 왔고 아직 한도가 아니면 붙이지 않는다', () => {
  const s = settings({fallback: {conductor: [SONNET]}});
  const entries = [start('boss', GPT, {roleProfile: 'conductor', harness: 'codex', model: 'gpt-6.1-sol'})];
  const line = limitFallbackLine({alert: alertOf('boss'), entries, settings: s, ocx: null});
  assert.match(line ?? '(없음)', /^대체 후보 1번 있음 /u);
  assert.equal(limitFallbackLine({alert: alertOf('boss'), entries, settings: s, ocx: {outcome: 'ok', usage: {fiveHour: 12, weekly: 3}}}), null, '가짜 한도');
  assert.match(limitFallbackLine({alert: alertOf('boss'), entries, settings: s, ocx: {outcome: 'ok', usage: {fiveHour: 99, weekly: 97}}}) ?? '(없음)', /^대체 후보 1번 있음 /u);
});

test('작업자·검수자 줄은 그대로다(감독 갈래가 작업자 한도 경보를 바꾸지 않는다)', () => {
  const s = settings({fallback: {worker: [GPT2], conductor: [SONNET]}});
  const line = limitFallbackLine({alert: {kind: '한도', role: 'w', session: 'kadan-w', line: LIMIT, id: 'disconnect:kadan-w:x'},
    entries: [start('w', SONNET, {roleProfile: 'worker'})], settings: s, ocx: null});
  assert.match(line, /kadan start <새 이름> --profile worker --fallback 1 /u);
  assert.ok(!line.includes('kadan swap'));
});

test('--cmd 인용: 따옴표가 든 codex 명령도 셸이 읽으면 원본 그대로 돌아온다', () => {
  const s = settings({fallback: {conductor: [GPT2], super: [GPT]}});
  for (const [role, profile, expected] of [
    ['boss', 'conductor', rawOf(GPT2)],
    ['top', 'super', rawOf(GPT)],
  ]) {
    const line = limitFallbackLine({alert: alertOf(role), entries: [start(role, OPUS, {roleProfile: profile})], settings: s, ocx: null});
    const quoted = line.slice(line.indexOf(' --cmd ') + ' --cmd '.length);
    const got = spawnSync('sh', ['-c', `printf %s ${quoted}`], {encoding: 'utf8'});
    assert.equal(got.status, 0, role);
    assert.equal(got.stdout, expected, role);
  }
  // 따옴표가 든 모델 이름은 설정 이름 규칙으로 저장되지 않고, 명령을 읽을 수 없으면 후보에서 빠진다(깨진 인용을 안내하지 않는다).
  const tricky = settings({fallback: {conductor: [item('claude', "o'brien", 'high')]}});
  assert.equal(conductorLine([start('boss', OPUS, {roleProfile: 'conductor'})], tricky), null);
});

test('claude 후보: 설정으로 만든 명령은 훅 경로를 품지만 경보 줄에는 그 경로가 없다', () => {
  const file = claudeSettingsPath(process.env.KADAN_HOME);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, '{}');
  const s = settings({fallback: {conductor: [SONNET]}});
  // 같은 설정의 launchForFallback 명령에는 훅 경로가 실제로 들어간다(아니면 아래 단언이 아무것도 증명하지 못한다).
  assert.ok(launchForFallback(s, 'conductor', 1).cmd.includes(file), '설정 명령에는 훅 설정 경로가 있다');
  const line = conductorLine([start('boss', OPUS, {roleProfile: 'conductor'})], s);
  assert.ok(!line.includes(file) && !line.includes(process.env.KADAN_HOME), line);
  assert.ok(!line.includes('--settings'), line);
});

test('역할 이름: 안전한 이름은 그대로, 공백·셸 기호가 든 이름은 인용한다', () => {
  const s = settings({fallback: {conductor: [SONNET]}});
  assert.match(conductorLine([start('감독-1', OPUS, {roleProfile: 'conductor'})], s, '감독-1'), /kadan swap 감독-1 --to /u);
  assert.match(conductorLine([start('a b;c', OPUS, {roleProfile: 'conductor'})], s, 'a b;c'), /kadan swap 'a b;c' --to /u);
});

test('같은 입력에는 같은 답을 주고, 경보 본문은 한도 줄 뒤에 그 줄을 붙인다', () => {
  const s = settings({fallback: {conductor: [SONNET]}});
  const entries = [start('boss', OPUS, {roleProfile: 'conductor'})];
  const a = limitFallbackLine({alert: alertOf('boss'), entries, settings: s, ocx: null});
  assert.equal(a, limitFallbackLine({alert: alertOf('boss'), entries, settings: s, ocx: null}));
  const body = formatAlertBody({...alertOf('boss'), fallbackLine: a});
  assert.equal(body, `한도 kadan-boss (${LIMIT}) · ${a}`);
});

// ── 2라운드: 독립검수 지적 반영 ──
const withRunners = (runners, rest) => ({...settings(rest), runners: {...RUNNERS, ...runners}});

test('2R-1 --cmd 원문: 환경변수 대입·비공개 인자·추가 인자가 있는 틀은 원문을 싣지 않고 번호·요약·조회 안내만 낸다', () => {
  const mark = {roleProfile: 'conductor'};
  const secret = 'sk-' + 'a1b2c3d4e5f6g7h8i9j0k1l2';
  for (const [name, spawn, leaks] of [
    ['환경변수 대입', `API_KEY=${secret} claude --model {model} --effort {effort}`, [secret, 'API_KEY']],
    ['비공개 인자', 'claude --model {model} --effort {effort} --token=abc123secretvalue', ['abc123secretvalue']],
    ['개인 경로 인자', `claude --model {model} --effort {effort} --settings ${['', 'Users', 'someone', 'x.json'].join('/')}`, ['someone']],
    ['추가 값 인자', 'codex -p lite --model {model} -c model_reasoning_effort="{effort}"', ['lite']],
  ]) {
    const s = withRunners({fresh: {spawn, models: RUNNERS.claude.models}}, {fallback: {conductor: [item('fresh', 'claude-sonnet-5-5', 'high')]}});
    const line = conductorLine([start('boss', OPUS, mark)], s);
    assert.ok(line, name);
    assert.match(line, /^대체 후보 1번 있음 /u, name);
    assert.match(line, /--cmd '<kadan runners show로 확인한 conductor 대체 후보 1번 명령>'$/u, name);
    for (const leak of leaks) assert.ok(!line.includes(leak), `${name}: ${leak} 노출`);
    assert.match(line, /모델 claude-sonnet-5-5/u, `${name}: 요약`);
  }
  // 일반 claude·codex 틀은 기존처럼 원문을 싣는다.
  const plain = settings({fallback: {conductor: [SONNET, GPT2]}});
  assert.match(conductorLine([start('boss', OPUS, mark)], plain), /--cmd 'claude --model claude-sonnet-5-5 --effort high'$/u);
  assert.match(conductorLine([start('boss', SONNET, mark)], plain), /--cmd 'codex --model gpt-6-astra -c model_reasoning_effort="high"'$/u);
});

test('2R-2 같은 모델을 강도만 달리한 후보: 1→2→3→줄 없음으로 진행하고 역순환하지 않는다', () => {
  const mark = {roleProfile: 'conductor'};
  const A = (effort) => item('claude', 'claude-opus-5-5', effort);
  const B = item('codex', 'gpt-6-astra', 'low');
  // [alpha/low, beta/low, alpha/high] — 지금 세션은 목록 밖 모델.
  const list = [A('low'), B, A('high')];
  const s = settings({fallback: {conductor: list}});
  assert.match(conductorLine([start('boss', SONNET, mark)], s), /^대체 후보 1번 있음 .*--effort low'$/u);
  // 1번(alpha/low)으로 교대한 세션 → 같은 모델은 건너뛰고 2번.
  assert.match(conductorLine([start('boss', A('low'), mark)], s), /^대체 후보 2번 있음 .*gpt-6-astra/u);
  // 2번(beta)으로 교대한 세션 → 3번은 alpha인데 지금 모델이 beta라 3번.
  assert.match(conductorLine([start('boss', B, mark)], s), /^대체 후보 3번 있음 .*--effort high'$/u);
  // 3번(alpha/high)으로 교대한 세션 → 정확히 같은 마지막 위치 다음이라 줄 없음(2번으로 되돌아가지 않는다).
  assert.equal(conductorLine([start('boss', A('high'), mark)], s), null);
  // 강도가 목록에 없는 같은 모델이면 같은 모델의 마지막 위치 다음.
  assert.equal(conductorLine([start('boss', A('medium'), mark)], s), null);
  assert.match(conductorLine([start('boss', A('medium'), mark)], settings({fallback: {conductor: [A('low'), A('high'), B]}})), /^대체 후보 3번 있음 /u);
});

test('2R-3 고정 프리셋 감독이 인계(swap)로 이어진 뒤에도 그 프리셋의 다음 후보를 안내하고, 같은 이름 새 세대는 잇지 않는다', () => {
  const s = {...settings({fallback: {conductor: [DEEP]}}),
    presets: {main: {roles: {conductor: OPUS}, fallback: {conductor: [DEEP]}},
      B: {roles: {conductor: OPUS}, fallback: {conductor: [SONNET, GPT2]}}}};
  const pinned = {roleProfile: 'conductor', presetSource: 'preset', settingsPreset: 'B'};
  const handover = (phase, from = 'boss', to = 'boss-2') => ({kind: 'handover', phase, handoverId: 'h1', from, to});
  // boss(B, 1번 후보 SONNET로 시작) → swap --cmd로 boss-2(SONNET) → 2차 한도: 활성 main이 아니라 B의 2번.
  for (const phase of ['complete', 'transferred']) {
    const entries = [start('boss', OPUS, pinned), start('boss-2', SONNET, {roleProfile: 'conductor'}), handover(phase)];
    const line = limitFallbackLine({alert: alertOf('boss-2'), entries, settings: s, ocx: null});
    assert.match(line ?? '(없음)', /^대체 후보 2번 있음 .*codex --model gpt-6-astra/u, phase);
  }
  // 인계가 아직 준비 단계(prepared)면 잇지 않는다 → 활성 프리셋 main.
  const prepared = [start('boss', OPUS, pinned), start('boss-2', SONNET, {roleProfile: 'conductor'}), handover('prepared')];
  assert.match(limitFallbackLine({alert: alertOf('boss-2'), entries: prepared, settings: s, ocx: null}) ?? '(없음)', /^대체 후보 1번 있음 .*omo --model/u);
  // 두 번 인계(boss → boss-2 → boss-3)도 거슬러 올라간다. 순환(from/to 되돌림)에도 멈춘다.
  const chain = [start('boss', OPUS, pinned), start('boss-2', SONNET, {roleProfile: 'conductor'}), handover('complete'),
    start('boss-3', GPT2, {roleProfile: 'conductor'}), handover('complete', 'boss-2', 'boss-3')];
  // boss-3은 B 목록의 2번(GPT2)이라 B를 이었으면 줄 없음, 못 이었으면 활성 main 목록의 1번(omo)을 안내한다.
  assert.equal(limitFallbackLine({alert: alertOf('boss-3'), entries: chain, settings: s, ocx: null}), null);
  const loop = [start('x', OPUS, {roleProfile: 'conductor'}), handover('complete', 'y', 'x'), start('y', OPUS, {roleProfile: 'conductor'}), handover('complete', 'x', 'y')];
  assert.doesNotThrow(() => limitFallbackLine({alert: alertOf('y'), entries: loop, settings: s, ocx: null}));
  // 인계 뒤에 같은 이름이 새로 시작되면(새 세대) 옛 인계를 잇지 않는다.
  const reborn = [start('boss', OPUS, pinned), start('boss-2', SONNET, {roleProfile: 'conductor'}), handover('complete'),
    start('boss-2', SONNET, {roleProfile: 'conductor'})];
  assert.match(limitFallbackLine({alert: alertOf('boss-2'), entries: reborn, settings: s, ocx: null}) ?? '(없음)', /^대체 후보 1번 있음 .*omo --model/u, '새 세대는 활성 프리셋');
});

test('2R-4 machine 칸이 없는 옛 설정의 슈퍼감독은 시작 때 고정한 프리셋이 아니라 활성 프리셋의 fallback.super를 읽는다', () => {
  const s = {...settings(),
    presets: {main: {roles: {}, fallback: {super: [SONNET]}}, B: {roles: {}, fallback: {super: [GPT2]}}}};
  const entries = [start('top', OPUS, {roleProfile: 'super', presetSource: 'preset', settingsPreset: 'B'})];
  assert.match(limitFallbackLine({alert: alertOf('top'), entries, settings: s, ocx: null}) ?? '(없음)', /^대체 후보 1번 있음 .*claude --model claude-sonnet-5-5/u);
  assert.match(limitFallbackLine({alert: alertOf('top'), entries, settings: {...s, activePreset: 'B'}, ocx: null}) ?? '(없음)', /codex --model gpt-6-astra/u);
});

test('2R-5 손편집으로 model·runner가 빠졌거나 모양이 틀린 후보는 undefined 명령을 안내하지 않고 건너뛴다', () => {
  const mark = {roleProfile: 'conductor'};
  for (const broken of [{runner: 'claude', effort: 'high'}, {runner: 'claude', model: '', effort: 'high'}, {model: 'x'}, null, 'text', {runner: 'claude', model: 'm', effort: 5}]) {
    const line = conductorLine([start('boss', OPUS, mark)], settings({fallback: {conductor: [broken, SONNET]}}));
    assert.match(line ?? '(없음)', /^대체 후보 2번 있음 .*--model claude-sonnet-5-5/u, JSON.stringify(broken));
    assert.ok(!line.includes('undefined'), JSON.stringify(broken));
  }
  assert.equal(conductorLine([start('boss', OPUS, mark)], settings({fallback: {conductor: [{runner: 'claude', effort: 'high'}]}})), null);
});

// ── 3라운드: 요약 재노출·비활성 프리셋 조회 안내 ──
test('3R-1 모델 이름 자체가 개인 경로·토큰 꼴이면 원문뿐 아니라 요약에도 그 값이 실리지 않는다', () => {
  const token = 'sk-' + 'a1b2c3d4e5f6g7h8i9j0k1l2';
  const home = ['', 'Users', 'someone', 'model-1'].join('/');
  for (const model of [home, token]) {
    const s = {...settings({fallback: {conductor: [item('claude', model, 'high'), SONNET]}}),
      runners: {...RUNNERS, claude: {...RUNNERS.claude, models: listed(EFFORTS, model, 'claude-sonnet-5-5')}}};
    const line = conductorLine([start('boss', OPUS, {roleProfile: 'conductor'})], s);
    assert.match(line ?? '(없음)', /^대체 후보 1번 있음 .*--cmd '<kadan runners show로 확인한 conductor 대체 후보 1번 명령>'$/u, model);
    assert.ok(!line.includes('someone') && !line.includes(token) && !line.includes(model), `${model}: 노출`);
    assert.match(line, /명령 원문에 환경변수·추가 값·개인 경로 꼴이 있어 싣지 않는다/u);
  }
});

test('3R-2 비활성 고정 프리셋의 일반감독은 kadan runners show 대신 그 프리셋 조회 안내, 활성 프리셋·슈퍼감독은 기존 안내', () => {
  const spawn = 'API_KEY=hidden-value-1 claude --model {model} --effort {effort}';
  const base = withRunners({fresh: {spawn, models: RUNNERS.claude.models}}, {});
  const list = [item('fresh', 'claude-sonnet-5-5', 'high')];
  const s = {...base, presets: {main: {roles: {conductor: OPUS}, fallback: {conductor: list, super: list}},
    B: {roles: {conductor: OPUS}, fallback: {conductor: list}}}};
  const pinnedB = {roleProfile: 'conductor', presetSource: 'preset', settingsPreset: 'B'};
  const inactive = limitFallbackLine({alert: alertOf('boss'), entries: [start('boss', OPUS, pinnedB)], settings: s, ocx: null});
  assert.match(inactive, /--cmd '<프리셋 B 설정\(대시보드 '실행 모델' 또는 runner-settings\.json\)에서 확인한 conductor 대체 후보 1번 명령>'$/u);
  assert.ok(!inactive.includes('kadan runners show') && !inactive.includes('hidden-value-1'));
  const active = limitFallbackLine({alert: alertOf('boss'), entries: [start('boss', OPUS, {...pinnedB, settingsPreset: 'main'})], settings: s, ocx: null});
  assert.match(active, /--cmd '<kadan runners show로 확인한 conductor 대체 후보 1번 명령>'$/u);
  const unpinned = limitFallbackLine({alert: alertOf('boss'), entries: [start('boss', OPUS, {roleProfile: 'conductor'})], settings: s, ocx: null});
  assert.match(unpinned, /kadan runners show로 확인한 conductor/u);
  const top = limitFallbackLine({alert: alertOf('top'), entries: [start('top', OPUS, {roleProfile: 'super', presetSource: 'preset', settingsPreset: 'B'})], settings: s, ocx: null});
  assert.match(top, /--cmd '<kadan runners show로 확인한 super 대체 후보 1번 명령>'$/u);
});

test('강도가 빈 후보는 건너뛰고 그다음 후보의 swap 줄을 낸다. 남은 후보가 없으면 줄 없음, 강도 자리가 없는 틀은 그대로다(TODO-1006)', () => {
  const bare = value => ({runner: value.runner, model: value.model});
  for (const [profile, slot] of [['conductor', 'conductor'], ['super', 'super']]) {
    const at = list => conductorLine([start('boss', OPUS, {roleProfile: profile})], settings({fallback: {[slot]: list}}));
    for (const empty of [bare(SONNET), {...SONNET, effort: ''}, bare(GPT2)])
      assert.equal(at([empty, GPT]), swapLine('boss', 'codex --model gpt-6.1-sol -c model_reasoning_effort="high"', 2), `${profile} ${JSON.stringify(empty)}`);
    assert.equal(at([bare(SONNET), bare(GPT2)]), null, `${profile}: 남은 후보 없음`);
    assert.equal(at([bare(DEEP), GPT]), swapLine('boss', 'omo --model command-code/deepseek-v4.1-flash'), `${profile}: 강도 자리가 없는 틀`);
  }
  const machine = settings({machine: {roles: {super: OPUS}, fallback: {super: [bare(SONNET), GPT]}}});
  assert.match(conductorLine([start('boss', OPUS, {roleProfile: 'super'})], machine) ?? '(없음)', /^대체 후보 2번 있음 /u, '기계 공통 목록');
});

// ── KDN-TODO-089·094·096 ──
test('KDN-TODO-089 감독·슈퍼감독: 실행기 모델 목록에 없는 후보는 건너뛰고, 남은 후보가 없으면 줄 없음', () => {
  const gone = item('claude', 'claude-gone-1'), noList = {runner: 'bare', model: 'claude-opus-5-5', effort: 'high'};
  for (const [profile, slot] of [['conductor', 'conductor'], ['super', 'super']]) {
    const at = list => conductorLine([start('boss', OPUS, {roleProfile: profile})],
      withRunners({bare: {spawn: 'claude --model {model} --effort {effort}'}}, {fallback: {[slot]: list}}));
    assert.equal(at([gone, GPT2]), swapLine('boss', 'codex --model gpt-6-astra -c model_reasoning_effort="high"', 2), profile);
    assert.equal(at([gone]), null, `${profile}: 남은 후보 없음`);
    assert.equal(at([{...noList, model: 'claude-sonnet-5-5'}]), null, `${profile}: 모델 목록이 없는 실행기`);
  }
  const machine = settings({machine: {roles: {super: OPUS}, fallback: {super: [gone, GPT2]}}});
  assert.match(conductorLine([start('boss', OPUS, {roleProfile: 'super'})], machine) ?? '(없음)', /^대체 후보 2번 있음 /u, '기계 공통 목록');
});

test('감독·슈퍼감독: 조립한 명령의 모델이 설정과 다른 후보와 틀이 글이 아닌(손편집) 후보는 건너뛰고 정상 2번을 안내한다', () => {
  const changed = ['claude --model old-{model} --effort {effort}', 'claude --model claude-opus-5-5 --effort {effort}'];
  for (const profile of ['conductor', 'super']) {
    const at = (spawn, list) => conductorLine([start('boss', GPT, {roleProfile: profile})],
      withRunners({claude: {...RUNNERS.claude, spawn}}, {fallback: {[profile]: list}}));
    for (const spawn of [...changed, 42]) {
      assert.equal(at(spawn, [SONNET, GPT2]), swapLine('boss', 'codex --model gpt-6-astra -c model_reasoning_effort="high"', 2), `${profile} ${spawn}`);
      assert.equal(at(spawn, [SONNET]), null, `${profile} ${spawn}: 남은 후보 없음`);
    }
    assert.match(at(RUNNERS.claude.spawn, [SONNET, GPT2]), /^대체 후보 1번 있음 /u, `${profile}: 정상 틀은 1번 그대로`);
  }
});

test('KDN-TODO-094 비활성 고정 프리셋 감독 안내: 슬래시 이름도 그대로 나오고, 토큰·개인 경로 꼴 이름은 가린다', () => {
  const fresh = {spawn: 'API_KEY=hidden-value-1 claude --model {model} --effort {effort}', models: RUNNERS.claude.models};
  const list = [item('fresh', 'claude-sonnet-5-5')], base = withRunners({fresh}, {});
  const at = preset => conductorLine([start('boss', OPUS, {roleProfile: 'conductor', presetSource: 'preset', settingsPreset: preset})],
    {...base, presets: {...base.presets, [preset]: {roles: {conductor: OPUS}, fallback: {conductor: list}}}});
  for (const name of ['B', 'project/B', '실험.2', 'a[1]', 'プリセット'])
    assert.ok(at(name).includes(`--cmd '<프리셋 ${name} 설정(대시보드 '실행 모델' 또는 runner-settings.json)에서 확인한 conductor 대체 후보 1번 명령>'`), at(name));
  for (const name of ['sk-' + 'a1b2c3d4e5f6g7h8i9j0k1l2', ['', 'Users', 'someone', 'B'].join('/')]) {
    const line = at(name);
    assert.ok(line.includes("--cmd '<프리셋 고정 설정(") && !line.includes(name) && !line.includes('someone'), line);
  }
});

test('KDN-TODO-096 고정 프리셋 찾기는 원장 배열을 복사하지 않는다(인계 두 홉)', () => {
  const s = {...settings(), presets: {main: {roles: {conductor: OPUS}, fallback: {conductor: [DEEP]}},
    B: {roles: {conductor: OPUS}, fallback: {conductor: [SONNET, GPT2, DEEP]}}}};
  const mark = {roleProfile: 'conductor'}, hop = (from, to) => ({kind: 'handover', phase: 'complete', from, to});
  const entries = [start('a', OPUS, {...mark, presetSource: 'preset', settingsPreset: 'B'}), start('b', SONNET, mark), hop('a', 'b'),
    start('c', GPT2, mark), hop('b', 'c')];
  entries.slice = () => { throw new Error('원장 배열 복사'); };
  assert.match(conductorLine(entries, s, 'c') ?? '(없음)', /^대체 후보 3번 있음 .*omo --model/u);
});

test('KDN-TODO-096 swap→restart: 인계로 이어받은 고정 프리셋은 재시작 뒤에도 이어지고, 새로 뜬 같은 이름·설정값 재시작에는 잇지 않는다', () => {
  const s = {...settings(), presets: {main: {roles: {conductor: OPUS}, fallback: {conductor: [DEEP]}},
    B: {roles: {conductor: OPUS}, fallback: {conductor: [SONNET, GPT2]}}}};
  const mark = {roleProfile: 'conductor'}, stop = role => ({kind: 'stop', role, session: `kadan-${role}`, restart: true});
  const hop = (from, to) => ({kind: 'handover', phase: 'complete', from, to});
  const first = start('b', SONNET, mark);
  const swapped = [start('a', OPUS, {...mark, presetSource: 'preset', settingsPreset: 'B'}), first, hop('a', 'b')];
  const again = start('b', SONNET, {...mark, restartOf: startDigest(first)});
  const twice = start('b', SONNET, {...mark, restartOf: startDigest(again)});
  const pinnedB = /^대체 후보 2번 있음 .*codex --model gpt-6-astra/u, active = /^대체 후보 1번 있음 .*omo --model/u;
  assert.match(conductorLine(swapped, s, 'b'), pinnedB, '재시작 전');
  assert.match(conductorLine([...swapped, stop('b'), again], s, 'b'), pinnedB, '재시작 한 번');
  assert.match(conductorLine([...swapped, stop('b'), again, stop('b'), twice], s, 'b'), pinnedB, '재시작 두 번');
  assert.match(conductorLine([...swapped, stop('b'), again, start('c', SONNET, mark), hop('b', 'c')], s, 'c'), pinnedB, 'swap→restart→swap');
  assert.match(conductorLine([...swapped, stop('b'), start('b', SONNET, mark)], s, 'b'), active, '새로 뜬 같은 이름');
  assert.match(conductorLine([...swapped, stop('b'), {...again, modelFromSettings: true}], s, 'b'), active, '활성 프리셋 값으로 바꾼 재시작');
});

test('KDN-TODO-1174 다시 연 감독·복원된 감독도 인계로 이어받은 고정 프리셋을 잇고, 설정값으로 바꾼 세대는 잇지 않는다', () => {
  const s = {...settings(), presets: {main: {roles: {conductor: OPUS}, fallback: {conductor: [DEEP]}},
    B: {roles: {conductor: OPUS}, fallback: {conductor: [SONNET, GPT2]}}}};
  const mark = {roleProfile: 'conductor'}, stop = {kind: 'stop', role: 'b', session: 'kadan-b'};
  const first = start('b', SONNET, mark);
  const swapped = [start('a', OPUS, {...mark, presetSource: 'preset', settingsPreset: 'B'}), first,
    {kind: 'handover', phase: 'complete', from: 'a', to: 'b'}];
  const digest = startDigest(first);
  const pinnedB = /^대체 후보 2번 있음 .*codex --model gpt-6-astra/u, active = /^대체 후보 1번 있음 .*omo --model/u;
  for (const [name, link] of Object.entries({reopenOf: {reopenOf: digest},
    restoredFrom: {restoredFrom: 'tab-1', recoverySource: digest},
    '탭 없이 복원': {recoverySource: digest},
    'tmux 서버 손실 복원': {reason: 'server-restore', serverRestoreOf: digest}})) {
    const again = start('b', SONNET, {...mark, ...link});
    assert.match(conductorLine([...swapped, stop, again], s, 'b'), pinnedB, name);
    const restarted = start('b', SONNET, {...mark, restartOf: startDigest(again)});
    assert.match(conductorLine([...swapped, stop, again, stop, restarted], s, 'b'), pinnedB, `${name} 뒤 재시작`);
    assert.match(conductorLine([...swapped, stop, {...again, modelFromSettings: true}], s, 'b'), active, `${name} 설정값`);
  }
  assert.match(conductorLine([...swapped, stop, start('b', SONNET, mark)], s, 'b'), active, '새로 뜬 같은 이름');
});
