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
import {claudeSettingsPath} from '../src/stop-hook-settings.mjs';
import {formatAlertBody} from '../src/watch-alert-body.mjs';

const RUNNERS = {
  codex: {spawn: 'codex --model {model} -c model_reasoning_effort="{effort}"'},
  claude: {spawn: 'claude --model {model} --effort {effort}'},
  omo: {spawn: 'omo --model {model}'},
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
