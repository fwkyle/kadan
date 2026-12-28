// 실행 모델 설정의 "기계 공통(machine) 칸" 겸용 읽기 시험 자료(PR 1, 기대값 표 E1~E14).
// 모양은 운영 파일과 같게(프리셋 5개·활성 B·슈퍼감독 대체 후보 0개·감시 AI 대체 후보 2개), 값은 모두 시험용이다
// (모델 이름·프리셋 설명·시각 모두 지어낸 값 — 운영 파일의 글자를 옮겨 적지 않는다).
// collect()는 이미 있던 공개 함수만 쓴다: machine 칸을 모르는 코드(origin/main)에서도 돌아 기준값을 만들 수 있어야 한다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_FAMILIES, PROFILE_ROLES, explainChain, fallbackCommands, launchFor, launchForFallback, launchForHard, readSettings,
  watchJudgeChain,
} from '../../src/runner-settings.mjs';
import {runnersCommand} from '../../src/runners-command.mjs';
import {runnersData} from '../../src/dashboard/settings.mjs';
import {renderRunnerSettings} from '../../src/runner-settings-wall.mjs';
import {secretaryCommandFromSettings} from '../../src/secretary-settings.mjs';
import {TABLE} from './runner-table.mjs';

export const c = (runner, model, effort) => ({runner, model, ...(effort ? {effort} : {})});
const MODELS = {
  codex: ['gpt-t-sol', 'gpt-t-astra', 'gpt-t-terra', 'gpt-t-luna', 'gpt-t-m1', 'gpt-t-m2', 'gpt-t-m3']
    .map(model => ({model, efforts: ['low', 'medium', 'high', 'max']})),
  claude: ['claude-t-opus', 'claude-t-sonnet', 'claude-t-fable', 'claude-t-haiku']
    .map(model => ({model, efforts: ['low', 'medium', 'high']})),
  agy: ['gem-t-high', 'gem-t-xhigh'].map(model => ({model, efforts: []})),
};
const runners = () => Object.fromEntries(['codex', 'claude', 'agy'].map(name => [name, {...structuredClone(TABLE[name]), models: structuredClone(MODELS[name])}]));

// 비교용 프리셋(운영의 비교-* 둘과 같은 모양): 일곱 자리, 대체 후보는 검수자 2·감시 AI 2·설명 AI 1.
const comparePreset = (label, worker) => ({label, roles: {
  conductor: c('claude', 'claude-t-opus', 'high'), worker, reviewer: c('codex', 'gpt-t-sol', 'high'),
  super: c('claude', 'claude-t-opus', 'high'), watch: c('codex', 'gpt-t-astra', 'low'),
  senior: [c('codex', 'gpt-t-luna', 'max')], explain: c('claude', 'claude-t-sonnet'),
}, fallback: {
  reviewer: [c('codex', 'gpt-t-luna', 'high'), c('agy', 'gem-t-high')],
  watch: [c('codex', 'gpt-t-m1', 'max'), c('codex', 'gpt-t-m3', 'max')],
  explain: [c('agy', 'gem-t-high')],
}});
// 아홉 자리 프리셋(운영의 B-agy·neon-루프와 같은 모양): 대체 후보는 검수자 3·감시 AI 2·어려운 일 1·작업자 1.
const fullPreset = (label, five) => ({label, roles: {
  conductor: c('agy', 'gem-t-xhigh'), worker: c('agy', 'gem-t-high'), 'worker-hard': c('agy', 'gem-t-xhigh'),
  reviewer: c('claude', 'claude-t-fable', 'high'), ...five,
}, fallback: {
  reviewer: [c('codex', 'gpt-t-sol', 'high'), c('codex', 'gpt-t-astra', 'high'), c('claude', 'claude-t-sonnet', 'high')],
  watch: [c('codex', 'gpt-t-m2', 'max'), c('codex', 'gpt-t-m3', 'max')],
  'worker-hard': [c('codex', 'gpt-t-astra', 'high')],
  worker: [c('codex', 'gpt-t-sol', 'medium')],
}});

// 운영 파일과 같은 모양(machine 없음). activePreset만 바꿔 "활성 프리셋을 바꾸면 다섯 자리도 따라 바뀐다"를 본다.
export function opsShaped(activePreset = 'B') {
  return {
    version: 1, revision: 121, activePreset,
    presets: {
      B: {label: '시험 기본', roles: {
        conductor: c('claude', 'claude-t-opus', 'high'), worker: c('claude', 'claude-t-sonnet', 'high'),
        'worker-hard': c('claude', 'claude-t-fable', 'high'), reviewer: c('codex', 'gpt-t-sol', 'high'),
        super: c('claude', 'claude-t-opus', 'medium'), watch: c('codex', 'gpt-t-terra', 'medium'),
        senior: [c('codex', 'gpt-t-astra', 'high'), c('agy', 'gem-t-xhigh')],
        explain: c('claude', 'claude-t-haiku'), secretary: c('codex', 'gpt-t-luna', 'medium'),
      }, fallback: {
        reviewer: [c('codex', 'gpt-t-astra', 'high'), c('claude', 'claude-t-fable', 'high'), c('agy', 'gem-t-high')],
        watch: [c('codex', 'gpt-t-m1', 'max'), c('codex', 'gpt-t-m2', 'max')],
        'worker-hard': [c('codex', 'gpt-t-astra', 'high')],
      }},
      '비교-a': comparePreset('비교 a', c('claude', 'claude-t-opus', 'high')),
      '비교-b': comparePreset('비교 b', c('codex', 'gpt-t-astra', 'high')),
      'B-x': fullPreset('B 변형', {
        super: c('codex', 'gpt-t-sol', 'high'), watch: c('codex', 'gpt-t-luna', 'low'),
        senior: [c('codex', 'gpt-t-sol', 'high')], explain: c('agy', 'gem-t-high'), secretary: c('codex', 'gpt-t-astra', 'high'),
      }),
      'x-루프': fullPreset('시험 루프', {
        super: c('agy', 'gem-t-xhigh'), watch: c('codex', 'gpt-t-terra', 'high'),
        senior: [c('agy', 'gem-t-high')], explain: c('claude', 'claude-t-haiku'), secretary: c('codex', 'gpt-t-sol', 'low'),
      }),
    },
    runners: runners(), families: DEFAULT_FAMILIES,
    blocked: [{model: 'gpt-t-blocked', reason: '시험 차단'}, {model: 'gem-t-blocked', roles: ['reviewer'], reason: '시험 차단'}],
    favorites: [c('codex', 'gpt-t-sol', 'high'), c('claude', 'claude-t-opus', 'high'), c('agy', 'gem-t-high'), c('codex', 'gpt-t-astra', 'high')],
    compare: {enabled: false, presets: ['B', 'B-x'], enabledAt: '2026-01-01T00:00:00.000Z', afterRowid: 10, historyStartRowid: 5},
  };
}

// machine 칸의 값. 활성 프리셋 B·B-x의 다섯 자리 값과도, 그 대체 후보 목록과도 다르다.
export const MACHINE = {
  roles: {
    super: c('claude', 'claude-t-fable', 'low'), watch: c('codex', 'gpt-t-astra', 'high'),
    senior: [c('codex', 'gpt-t-terra', 'medium'), c('agy', 'gem-t-high')],
    explain: c('claude', 'claude-t-sonnet'), secretary: c('codex', 'gpt-t-m3', 'low'),
  },
  fallback: {
    super: [c('codex', 'gpt-t-sol', 'high'), c('claude', 'claude-t-sonnet', 'medium')],
    watch: [c('codex', 'gpt-t-m3', 'low'), c('codex', 'gpt-t-luna', 'high'), c('codex', 'gpt-t-sol', 'low')],
    explain: [c('agy', 'gem-t-xhigh')],
  },
};
// machine 있는 파일. 활성 프리셋에는 다섯 자리 값이 그대로 남아 있고(옛 값), 프리셋 B에는 machine과 다른
// 슈퍼감독 대체 후보 1개·설명 AI 대체 후보 1개도 있다(E2·E6: 프리셋에 남은 목록은 쓰이지 않는다).
export function machineShaped(activePreset = 'B', machine = MACHINE) {
  const value = opsShaped(activePreset);
  value.presets.B.fallback.super = [c('codex', 'gpt-t-terra', 'low')];
  value.presets.B.fallback.explain = [c('claude', 'claude-t-opus')];
  return {...value, machine: structuredClone(machine)};
}

export function homeWith(settings, prefix = 'kadan-runner-slots-') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.writeFileSync(path.join(home, 'runner-settings.json'), JSON.stringify(settings, null, 2));
  return home;
}

// 비서를 다시 열 때 저장돼 있던 명령(codex 꼴). 자리 값이 있으면 모델·강도만 바뀐다.
export const SECRETARY_ID = '0197aaaa-1111-4222-8333-444455556666';
export const SECRETARY_CMD = `codex resume ${SECRETARY_ID} --model gpt-t-old -c model_reasoning_effort="max"`;

const attempt = fn => { try { return fn(); } catch (error) { return {error: error.message}; } };

// 한 설정 파일을 "지금 코드"가 어떻게 읽는지 한 벌로 모은다. E1·E13·E14의 "origin/main과 같다" 대조에 쓴다.
// 새로 생긴 칸(show의 scope·warnings, 화면 응답의 machine)은 여기서 빼고 해당 행의 시험이 따로 본다.
export function collect(home) {
  const settings = readSettings(home);
  const {path: _path, scope: _scope, warnings: _warnings, extraReviewers: _extra, ...show} = runnersCommand(['show'], {}, {home});
  const screen = runnersData({home, entries: []}, new URL('http://127.0.0.1/'), {});
  const secretary = secretaryCommandFromSettings({home, command: SECRETARY_CMD});
  const out = {
    launch: Object.fromEntries(Object.keys(PROFILE_ROLES).map(profile => [profile, launchFor(settings, profile)])),
    hard: launchForHard(settings),
    // 번호 1..4: 목록 길이를 넘는 번호는 지금과 같은 "없는 폴백 번호" 거절 글이어야 한다.
    fallback: Object.fromEntries(['worker', 'worker-hard', 'reviewer', 'conductor', 'super']
      .map(role => [role, [1, 2, 3, 4].map(n => attempt(() => launchForFallback(settings, role, n)))])),
    watchChain: watchJudgeChain(settings),
    explainChain: explainChain(settings),
    fallbackCommands: fallbackCommands(settings),
    show,
    secretary: {command: secretary.command, extra: secretary.extra, applied: secretary.applied, skipped: secretary.skipped,
      notice: secretary.notice, pinned: secretary.pinned && {slot: secretary.pinned.slot, revision: secretary.pinned.revision, preset: secretary.pinned.preset}},
    // 대시보드 읽기 응답은 새 machine 칸만 빼고 전부(바깥의 window·idleRoles·history 포함) 값으로 대조한다.
    screen: Object.fromEntries(Object.entries(screen).filter(([key]) => key !== 'machine')),
    screenKeys: Object.keys(screen).filter(key => key !== 'machine').sort(),
    // 옛 HTML 화면(E14). 원장 사건 없이 그리므로 시각이 들어가지 않는다.
    wallHtml: renderRunnerSettings({home, entries: [], token: 't'}),
  };
  return JSON.parse(JSON.stringify(out));
}
