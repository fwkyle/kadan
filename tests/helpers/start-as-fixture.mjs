// `kadan start … --as 실행기:모델[:강도]`(띄울 때 등록 모델 바로 고르기) 시험 자료. 기대값 표 A1~A18.
// 모델 이름은 모두 가짜다. 모델 목록은 설정 파일에 적은 것만 쓴다(codex 모델 목록 파일을 읽지 않는다).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DEFAULT_FAMILIES} from '../../src/runner-settings.mjs';
import {TABLE} from './runner-table.mjs';

export const c = (runner, model, effort) => ({runner, model, ...(effort ? {effort} : {})});
const MODELS = {
  codex: ['gpt-t-sol', 'gpt-t-astra', 'gpt-t-blocked', 'gpt-t-revblock'].map(model => ({model, efforts: ['low', 'medium', 'high']})),
  claude: ['claude-t-opus', 'claude-t-sonnet', 'claude-t-fable'].map(model => ({model, efforts: ['low', 'medium', 'high']})),
  agy: ['gem-t-high', 'gem-t-xhigh'].map(model => ({model, efforts: []})),
  omo: ['omo-t-a'].map(model => ({model, efforts: ['low', 'high']})),
};
export const CMD = {
  workerB: 'claude --model claude-t-sonnet --effort high --dangerously-skip-permissions',
  reviewerB: 'codex -p lite --model gpt-t-sol -c model_reasoning_effort="high" --no-alt-screen',
  fable: 'claude --model claude-t-fable --effort high --dangerously-skip-permissions',
  astra: 'codex -p lite --model gpt-t-astra -c model_reasoning_effort="high" --no-alt-screen',
  agy: 'agy --model gem-t-high --dangerously-skip-permissions',
  omo: 'omo --model omo-t-a --thinking low --no-recommended-models',
};

// 활성 B: 작업자 claude, 검수자 codex. P: 작업자 codex(gpt 계열)·검수자 값 없음. Q: 검수자 값이 있지만 띄울 모델과 다르다.
// 실행기 odd: 모델을 `--model`로 싣지 않는 틀(등록은 됐지만 시작 명령에서 모델이 읽히지 않는다, A4).
export function asSettings() {
  return {
    version: 1, revision: 9, activePreset: 'B',
    families: {...DEFAULT_FAMILIES, gemt: ['gem-t-'], omot: ['omo-t-']},
    runners: {
      ...Object.fromEntries(['codex', 'claude', 'agy', 'omo'].map(name => [name, {...structuredClone(TABLE[name]), models: structuredClone(MODELS[name])}])),
      odd: {spawn: 'codex -p {model}', models: [{model: 'gpt-t-odd', efforts: []}]},
    },
    presets: {
      B: {label: '기본', roles: {
        conductor: c('claude', 'claude-t-opus', 'high'), worker: c('claude', 'claude-t-sonnet', 'high'),
        reviewer: c('codex', 'gpt-t-sol', 'high'), super: c('claude', 'claude-t-opus', 'medium'),
      }, fallback: {reviewer: [c('agy', 'gem-t-high')]}},
      P: {label: '검수자 값 없음', roles: {conductor: c('claude', 'claude-t-opus', 'high'), worker: c('codex', 'gpt-t-astra', 'high')}},
      Q: {label: '검수자 값 다름', roles: {worker: c('codex', 'gpt-t-astra', 'high'), reviewer: c('agy', 'gem-t-xhigh')}},
    },
    blocked: [{model: 'gpt-t-blocked', reason: '시험 차단'}, {model: 'gpt-t-revblock', roles: ['reviewer'], reason: '검수자만 차단'}],
  };
}

export function asHome(settings = asSettings(), prefix = 'kadan-start-as-') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (settings !== null) fs.writeFileSync(path.join(home, 'runner-settings.json'), JSON.stringify(settings, null, 2));
  return home;
}

// `--as`로 띄운 세션의 시작 기록(구현이 남기는 꼴). 발령 검사·이어 적기 시험이 직접 만든 기록으로 쓴다.
export const asStart = ({role = 'w', profile = 'worker', choice = c('claude', 'claude-t-fable', 'high'), cmd = CMD.fable, pid = '111', extra = {}} = {}) => ({
  kind: 'start', floor: 'tmux', role, session: `kadan-${role}`, panePid: pid, cmd, roleProfile: profile, by: 'boss',
  launchSource: 'override', overrideKind: 'as', runnerChoice: choice, settingsRevision: 9, ...extra});
