import test from 'node:test';
import assert from 'node:assert/strict';
import {secretaryPreview, seniorPreview} from '../src/runner-preview.ts';
import {seniorCommandLabel} from '../../src/senior.mjs';
import {secretaryCommandLabel} from '../../src/secretary-settings.mjs';
import {SECRETARY_RUNNER} from '../../src/runner-settings.mjs';

// 화면의 시니어 '바뀔 명령'은 서버가 표에 보이는 명령 글(seniorCommandLabel)과 같아야 한다.
// 2026-11-20: 화면만 agy에도 senior.sh·max를 보여 서버와 어긋났다.
const codex = {runner: 'codex', model: 'gpt-x', effort: 'high'};
const agy = {runner: 'agy', model: 'gemini-x-high'};

test('재현: 옛 화면 글은 agy 시니어에 senior.sh와 max를 보였다', () => {
  const old = (c: {runner: string; model: string; effort?: string}) =>
    `KADAN_SENIOR_MODEL=${c.model} KADAN_SENIOR_EFFORT=${c.effort || 'max'} senior.sh (${c.runner} exec, 저장소 읽기 전용)`;
  assert.match(old(agy), /senior\.sh \(agy exec/);
  assert.notEqual(old(agy), seniorCommandLabel([agy]));
});

test('시니어 미리보기는 서버 명령 글과 같다: codex는 senior.sh, agy는 대화창', () => {
  for (const choice of [codex, {runner: 'codex', model: 'gpt-x'}, agy, {...agy, effort: 'high'}])
    assert.equal(seniorPreview({effort: '', ...choice}), seniorCommandLabel([choice]));
  assert.doesNotMatch(seniorPreview(agy), /senior\.sh|max|exec/);
  assert.match(seniorPreview(agy), /agy 대화창 · 모델 gemini-x-high/);
});

// 비서 자리 미리보기: 옛 길의 실행기(codex)는 지금까지와 같은 글(옵션 꼴), 그 밖의 실행기는 값만 보이고
// "비서의 실행기가 같을 때만 쓴다"를 알린다. 서버가 표에 보이는 글(secretaryCommandLabel)과 값·갈래가 같아야 한다.
test('비서 자리 미리보기: codex는 옵션 꼴 그대로, claude·agy는 자리 값과 같은 실행기 조건을 보인다', () => {
  const tail = (text: string | null) => String(text).split(': ').slice(1).join(': ');
  assert.equal(secretaryPreview({...codex}, SECRETARY_RUNNER),
    '비서를 다시 열 때 저장된 명령의 모델·강도만 바꿈: --model gpt-x -c model_reasoning_effort="high"');
  assert.equal(tail(secretaryPreview({...codex}, SECRETARY_RUNNER)), tail(secretaryCommandLabel(codex)));
  const claude = {runner: 'claude', model: 'claude-x', effort: 'low'};
  assert.equal(secretaryPreview(claude, SECRETARY_RUNNER),
    '비서가 claude일 때 다시 열면 저장된 명령의 모델·강도 자리 값만 바꿈: 모델 claude-x · 강도 low — 비서의 실행기가 claude가 아니면 쓰지 않음');
  assert.equal(secretaryPreview({effort: '', ...agy}, SECRETARY_RUNNER),
    '비서가 agy일 때 다시 열면 저장된 명령의 모델·강도 자리 값만 바꿈: 모델 gemini-x-high — 비서의 실행기가 agy가 아니면 쓰지 않음');
  for (const choice of [claude, agy]) {
    const [screen, server] = [secretaryPreview({effort: '', ...choice}, SECRETARY_RUNNER), String(secretaryCommandLabel(choice))];
    assert.equal(tail(screen).split(' — ')[0], tail(server).split(' — ')[0], '모델·강도 값이 같다');
    assert.doesNotMatch(screen, /model_reasoning_effort|--model/, '다른 실행기에 codex 옵션 글자를 보이지 않는다');
    assert.match(server, new RegExp(`비서의 실행기가 ${choice.runner}가 아니면 쓰지 않는다$`));
  }
});
