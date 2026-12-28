// Why: 대괄호가 든 모델 이름(`claude-opus-5-5[1m]`)을 따옴표 없이 채우면 macOS 기본 셸 zsh가 파일 이름 패턴으로 읽어
// `no matches found`로 바로 끝난다. 채운 명령을 실제 zsh에 넣어 모델 원문이 인자로 그대로 가는지 본다. 실행기는 인자만 찍는 가짜다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {explainCommand, fillLaunchCommand} from '../src/runner-settings.mjs';
import {EXEC_PROMPT_ENV, execCommand} from '../src/runner-table.mjs';
import {commandWords, launchIdentityOf} from '../src/ai-identity.mjs';
import {claudeSettingsPath, withStopHook} from '../src/stop-hook-settings.mjs';

const BRACKET = 'claude-opus-5-5[1m]';
const settings = spawn => ({runners: {r: {spawn}}});
const fill = (spawn, model = BRACKET, effort = 'high') => fillLaunchCommand(settings(spawn), {runner: 'r', model, effort});

const hasZsh = spawnSync('zsh', ['-f', '-c', 'exit 0']).status === 0;
const skip = hasZsh ? false : 'zsh가 없는 기계';
// 가짜 실행기: 받은 인자를 JSON 한 줄로 찍는다. PATH 맨 앞에 두어 진짜 실행기가 불리지 않는다.
const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-model-quote-'));
for (const name of ['claude', 'codex']) {
  fs.writeFileSync(path.join(bin, name),
    `#!${process.execPath}\nconsole.log(JSON.stringify({args: process.argv.slice(2), tag: process.env.QA_TAG ?? null}));\n`, {mode: 0o755});
}
const zsh = command => spawnSync('zsh', ['-f', '-c', command],
  {cwd: bin, encoding: 'utf8', env: {...process.env, PATH: `${bin}:${process.env.PATH}`}});

const TEMPLATES = [
  ['따옴표 없는 틀', 'claude --model {model} --effort {effort}', ['--model', BRACKET, '--effort', 'high']],
  ['= 로 붙인 틀', 'claude --model={model} --effort {effort}', [`--model=${BRACKET}`, '--effort', 'high']],
  ['큰따옴표로 감싼 틀', 'codex --model "{model}" -c model_reasoning_effort="{effort}" --no-alt-screen',
    ['--model', BRACKET, '-c', 'model_reasoning_effort=high', '--no-alt-screen']],
  ['작은따옴표로 감싼 틀', "claude --model '{model}' --effort '{effort}'", ['--model', BRACKET, '--effort', 'high']],
];
for (const [name, spawn, args] of TEMPLATES) {
  test(`대괄호 모델 · ${name}: 실제 zsh에서 모델 원문이 인자로 그대로 간다`, {skip}, () => {
    const result = zsh(fill(spawn));
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).args, args);
  });
  test(`대괄호 모델 · ${name}: 카단이 읽는 낱말·신원도 같다(이중 인용 없음)`, () => {
    const cmd = fill(spawn);
    assert.deepEqual(commandWords(cmd).slice(1), args, cmd);
    assert.equal(launchIdentityOf(cmd).model, BRACKET);
  });
}

test('대괄호 모델: 앞쪽 환경값의 따옴표와 위치를 건드리지 않는다', {skip}, () => {
  const result = zsh(fill("QA_TAG='a b' claude --model {model} --effort {effort}"));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {args: ['--model', BRACKET, '--effort', 'high'], tag: 'a b'});
});

test('대괄호가 없는 모델은 지금까지와 글자까지 같다(시작 명령 비교·저장된 명령이 흔들리지 않는다)', () => {
  assert.equal(fill('claude --model {model} --effort {effort}', 'claude-opus-5-5'), 'claude --model claude-opus-5-5 --effort high');
  assert.equal(fill('codex --model "{model}" -c model_reasoning_effort="{effort}"', 'gpt-6.1-sol'),
    'codex --model "gpt-6.1-sol" -c model_reasoning_effort="high" --no-alt-screen');
  assert.equal(fill('codex --model {model}; echo done', 'gpt-6.1-sol'), 'codex --model gpt-6.1-sol; echo done');
});

test('대괄호 모델: Stop 훅 끼우기와 설명 명령 보기는 그대로 된다', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-model-quote-home-'));
  const file = claudeSettingsPath(home);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, '{}');
  const hooked = withStopHook(fill('claude --model {model} --effort {effort}'), home);
  assert.deepEqual(commandWords(hooked), ['claude', '--settings', file, '--model', BRACKET, '--effort', 'high']);
  assert.equal(explainCommand({runners: {r: {exec: 'claude -p --model {model}'}}}, {runner: 'r', model: BRACKET}),
    `claude -p --model '${BRACKET}'`);
});

test('대괄호 모델: 역슬래시로 끝나는 작은따옴표 앞머리 뒤에서도 모델·강도 원문이 간다', {skip}, () => {
  // 따옴표 밖이라고 잘못 읽으면 zsh가 아래 파일 이름으로 바꿔 넣는다.
  const model = 'qa[1m]', effort = 'hi[gh]';
  for (const name of ['qa1', 'hig']) fs.writeFileSync(path.join(bin, name), '');
  for (const [prefix, tag] of [["QA_TAG='a\\' ", 'a\\'], ["QA_TAG='a\\\\' ", 'a\\\\'], ['QA_TAG="a\\"b" ', 'a"b'], ["QA_TAG=a\\'b ", "a'b"]]) {
    const cmd = fill(`${prefix}claude --model {model} --effort {effort}`, model, effort);
    const result = zsh(cmd);
    assert.equal(result.status, 0, `${cmd}\n${result.stderr}`);
    assert.deepEqual(JSON.parse(result.stdout), {args: ['--model', model, '--effort', effort], tag}, cmd);
  }
  assert.equal(fill("claude --model '\\{model}'", model), "claude --model '\\qa[1m]'", '작은따옴표 안의 역슬래시 뒤 자리도 채운다');
});

// ---- 한 번 호출(exec) 틀: 설명 AI가 부르는 명령과 화면에 보이는 명령(TODO:KDN-TODO-874) ----
const SHELLS = [['/bin/sh', '-c'], ['/bin/zsh', '-fc']].filter(([shell]) => fs.existsSync(shell));
const execSettings = exec => ({runners: {r: {exec}}});
// 모델 자리가 든 낱말 전체와 맞는 미끼 파일을 둔다. 따옴표가 없으면 sh·zsh 모두 모델 이름을 이 파일 이름으로 바꿔 넣는다.
function runExec([shell, flag], command, {env = {}, decoys}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-exec-quote-'));
  for (const name of decoys) fs.writeFileSync(path.join(cwd, name), '');
  return spawnSync(shell, [flag, command], {cwd, encoding: 'utf8', env: {...process.env, ...env, PATH: `${bin}:${process.env.PATH}`}});
}
const EXEC_TEMPLATES = [
  ['따옴표 없는 틀', 'claude -p --model {model} --effort {effort}', m => ['-p', '--model', m, '--effort', 'high'], null],
  ['= 로 붙인 틀', 'claude -p --model={model} --effort={effort}', m => ['-p', `--model=${m}`, '--effort=high'], null],
  ['이미 따옴표로 감싼 틀', `codex exec -m "{model}" -c model_reasoning_effort='{effort}'`,
    m => ['exec', '-m', m, '-c', 'model_reasoning_effort=high'], null],
  ['앞 환경변수 틀', "QA_TAG='a b' claude -p --model {model} --effort {effort}", m => ['-p', '--model', m, '--effort', 'high'], 'a b'],
];
for (const [name, exec, args, tag] of EXEC_TEMPLATES) {
  test(`exec 대괄호 모델 · ${name}: 실제 셸에서 모델 원문이 간다(부르는 명령과 보이는 명령이 같다)`, () => {
    for (const [model, decoy] of [[BRACKET, 'claude-opus-5-51'], ['qa[1m]', 'qa1']]) {
      const {command} = execCommand(execSettings(exec), 'r', {model, effort: 'high', prompt: '글'});
      assert.equal(explainCommand(execSettings(exec), {runner: 'r', model, effort: 'high'}), command);
      for (const shell of SHELLS) {
        const result = runExec(shell, command, {decoys: [decoy, `--model=${decoy}`]});
        assert.equal(result.status, 0, `${shell[0]} ${command}\n${result.stderr}`);
        assert.deepEqual(JSON.parse(result.stdout), {args: args(model), tag}, `${shell[0]} ${command}`);
      }
    }
  });
}

test('exec 대괄호 모델: 카드 글은 그대로 환경변수로, 폴더 값의 따옴표·자리 글자는 인용 판단과 채우기에 섞이지 않는다', () => {
  const prompt = "it's [1m] $(x) {model}";
  const asArg = execCommand(execSettings('claude --print {prompt} --model {model}'), 'r', {model: 'qa[1m]', prompt});
  assert.equal(asArg.command, `claude --print "$${EXEC_PROMPT_ENV}" --model 'qa[1m]'`);
  for (const shell of SHELLS) {
    const result = runExec(shell, asArg.command, {env: asArg.env, decoys: ['qa1']});
    assert.deepEqual(JSON.parse(result.stdout).args, ['--print', prompt, '--model', 'qa[1m]'], shell[0]);
  }
  const inCwd = execCommand(execSettings('claude --add-dir {cwd} --model {model}'), 'r', {model: 'qa[1m]', cwd: "/w/it's-{model}"});
  assert.equal(inCwd.command, "claude --add-dir /w/it's-{model} --model 'qa[1m]'");
  assert.throws(() => execCommand(execSettings('claude --model {model}'), 'r', {model: ''}), /\{model\} 자리에 넣을 값이 없다/);
});

test('exec 대괄호 없는 모델: 부르는 명령과 보이는 명령이 지금까지와 글자까지 같다', () => {
  for (const [exec, expected] of [
    ['claude -p --model {model} --tools "" --output-format json', 'claude -p --model gpt-6.1-sol --tools "" --output-format json'],
    ['codex exec -m {model} -c model_reasoning_effort={effort}', 'codex exec -m gpt-6.1-sol -c model_reasoning_effort=high'],
    ['codex exec -m "{model}" -c model_reasoning_effort="{effort}"', 'codex exec -m "gpt-6.1-sol" -c model_reasoning_effort="high"'],
  ]) {
    assert.equal(execCommand(execSettings(exec), 'r', {model: 'gpt-6.1-sol', effort: 'high', prompt: '글'}).command, expected);
    assert.equal(explainCommand(execSettings(exec), {runner: 'r', model: 'gpt-6.1-sol', effort: 'high'}), expected);
  }
  assert.equal(explainCommand(execSettings('agy --print {prompt} --model {model}'), {runner: 'r', model: 'flash'}), 'agy --print {prompt} --model flash');
});
