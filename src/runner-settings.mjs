// 실행 모델 설정 — 역할별 실행기·모델·강도의 기계용 기준(2026-09-23 [kyle] 승인 1단계).
// 사람용 설명은 agent-runners.json에 두고, 발령이 읽는 값은 이 파일 한 곳만 본다.
// 발령은 자동 라우팅·자동 폴백을 만들지 않는다. 실행기별 어댑터 대신 spawn 문자열 틀만 채운다.
// 예외: 감시 AI(watch)는 감시기가 스스로 부르므로 폴백 목록으로 자동으로 내려간다(2026-10-03 [kyle]). watch-ai.mjs 참고.
// 시니어(senior)도 일회성 호출이지만 폴백이 없다 — 감독이 명령으로 부르고 실패를 그 자리에서 본다(2026-10-05). senior.mjs 참고.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {shellArg} from './adopt-permissions.mjs';
import {LOCK_WAIT_MS, acquireOwnedDirLock, ownedLockState, systemBootTime} from './dir-lock.mjs';
import {processStartToken} from './heavy-limit.mjs';
import {TRASH_RECOVERY_HINT, moveToTrash, resolveTrash} from './trash-dir.mjs';
import {assertCompareShape, assertCompareUnchanged, assertComparePresetMutable} from './compare-policy.mjs';
import {withInlineScreen} from './inline-screen.mjs';
import {withStopHook} from './stop-hook-settings.mjs';
import {assertExecBound} from './exec-agent.mjs';
import {RUNNER_CANDIDATES} from './quickstart.mjs';
import {openWorksUsingPresets} from './work-heads.mjs';
import {transaction} from './storage.mjs';
import {
  NAME_PATTERN, TABLE_KEYS, checkConversationSpec, checkExecTemplate, fillQuoted, fillTemplate, rebuildResumeCommand, runnerTemplate,
  swapModelSlots, tailOf,
} from './runner-table.mjs';
import {launchIdentityOf} from './ai-identity.mjs';
import {conversationOf} from './conversation-ref.mjs';
import {MACHINE_ROLES, activeSlotHome, assertMachineShape, hasMachine, homeCells, machineWriteHome, presetSlotsOnly, slotHome, slotView} from './runner-slots.mjs';

export const SETTINGS_FILE = 'runner-settings.json';
// start --profile 값 → 설정의 역할 키. 비서는 start --profile 대상이 아니다(아래 SECRETARY_ROLE 자리는 다시 열 때만 쓴다).
export const PROFILE_ROLES = {worker:'worker', reviewer:'reviewer', conductor:'conductor', super:'super'};
// 설정에 값을 둘 수 있는 역할. watch·senior는 세션으로 띄우지 않으므로 start --profile 대상(PROFILE_ROLES)이 아니다.
export const SETTINGS_ROLES = [...Object.values(PROFILE_ROLES), 'watch', 'senior', 'explain', 'worker-hard', 'secretary'];
// 어려운 일 작업자 자리(2026-11-10 [kyle] 난이도 칸 PR 1). 세션의 roleProfile은 계속 worker이고, 선택 칸이라 비어 있으면 작업자와 같다.
// 대체 후보(fallback['worker-hard'])는 작업자와 같은 규칙으로 두되, 자리가 비어 있으면 둘 수 없다(2026-11-17 [kyle]).
// 이 자리나 그 대체 후보로 띄우는 시작(start --difficulty hard [--fallback N])만 시작 기록에 difficulty: 'hard'를 남긴다.
export const HARD_ROLE = 'worker-hard';
// 비서 자리(2026-11-19 [kyle]). 선택 칸이고 대체 후보가 없다. 비서를 새로 띄울 때가 아니라 같은 대화로 다시 열 때
// (restart·up 복원·로티 탭 복원) 저장된 명령의 모델·강도 값만 이 값으로 바꾼다 — secretary-settings.mjs.
export const SECRETARY_ROLE = 'secretary';
// 비서 자리에는 **같은 대화로 다시 열 수 있는 실행기**만 고를 수 있다(2026-12-02). 이름 목록이 아니라 실행기 표로 정한다:
// resume 틀과 conversation 방식이 둘 다 있고(secretary-resume.mjs의 표 길이 쓰는 두 칸), 그 틀로 만든 명령이 실제 복원 경로의
// 함수에서 같은 대화로 다시 읽혀야 한다(아래 secretaryRunnerProblem). 아니면 이유와 함께 거절한다.
// SECRETARY_RUNNER(codex)는 표 칸과 무관하게 받는다: 옛 체크포인트 꼴(version 1, rollout 대화 파일)이 표를 쓰지 않아
// resume·conversation 칸 없이 codex 자리를 쓰던 설치가 그대로 돌아야 한다. 대시보드 응답의 옛 칸(secretary.runner)도 이 값이다.
// 자리 값은 **비서의 실행기와 같을 때만** 쓰인다. 다르면 모델도 실행기도 바꾸지 않고 저장된 명령 그대로 연다(secretary-settings.mjs).
export const SECRETARY_RUNNER = 'codex';
// 실행기 표가 이 실행기의 같은 대화 다시 열기를 지원하는가(resume 틀 + conversation 방식). 지원하면 conversation 방식, 아니면 null.
export function resumableSpec(settings, runner) {
  try {
    runnerTemplate(settings, runner, 'resume');
    return checkConversationSpec(settings.runners[runner].conversation);
  } catch { return null; }
}
// 이 실행기를 비서 자리에 둘 수 없는 이유(둘 수 있으면 null). 저장 검사와 대시보드 선택 목록이 이 판정 하나를 쓴다.
// 두 칸이 있어도 표의 틀로 만든 명령을 카단이 같은 대화로 읽지 못하는 실행기(대화 옵션 판독이 없는 실행기)는 자리를 저장해도
// 체크포인트·자리 값 적용·기억 유지 재시작이 늘 실패한다(2026-12-02 검수 재현). 그래서 실제 복원 경로가 쓰는 함수를 가짜 값으로
// 미리 돌려 본다: 시작 명령의 실행기·모델 판독(launchIdentityOf) → resume 명령 조립과 같은 대화 판독(rebuildResumeCommand) →
// 자리 값 치환(swapModelSlots)과 그 뒤의 같은 대화 판독(conversationOf). 글자 계산뿐이고 프로세스·파일을 건드리지 않는다.
const PROBE = {model: 'kadan-probe-a', nextModel: 'kadan-probe-b', effort: 'high', conversation: '00000000-0000-4000-8000-000000000000'};
export function secretaryRunnerProblem(settings, runner) {
  const spec = settings?.runners?.[runner];
  if (!spec?.spawn) return `실행기 표에 ${runner}가 없다`;
  if (runner === SECRETARY_RUNNER) return null;
  if (!resumableSpec(settings, runner)) return `실행기 표(runners.${runner})에 resume 틀과 conversation 방식이 둘 다 있어야 한다`;
  const unreadable = why => `실행기 표(runners.${runner})의 틀로 만든 명령을 카단이 같은 대화로 다시 읽지 못한다: ${why}`;
  try {
    const start = fillTemplate(spec.spawn, {...PROBE, prompt: 'P', cwd: '/'});
    const identity = launchIdentityOf(start);
    if (!identity.ok || identity.harness !== runner || identity.model !== PROBE.model) {
      return unreadable('spawn 틀의 시작 명령에서 이 실행기와 모델을 읽을 수 없다');
    }
    const command = rebuildResumeCommand(settings, runner, start, PROBE.conversation);
    const again = launchIdentityOf(command);
    if (!again.ok || again.harness !== runner || again.model !== PROBE.model) return unreadable('resume 명령의 실행기·모델이 시작 명령과 다르다');
    const swapped = swapModelSlots(settings, runner, command,
      {model: PROBE.nextModel, effort: spec.spawn.includes('{effort}') ? PROBE.effort : null, expectModel: PROBE.model}).command;
    const after = conversationOf(swapped);
    if (launchIdentityOf(swapped).model !== PROBE.nextModel || after.conversationMode !== 'resume' || after.conversationRef !== PROBE.conversation) {
      return unreadable('모델 자리 값을 바꾼 명령이 같은 대화로 읽히지 않는다');
    }
    return null;
  } catch (error) { return unreadable(error.message); }
}
export const secretaryRunners = settings => Object.keys(settings?.runners ?? {})
  .filter(name => secretaryRunnerProblem(settings, name) === null);
// 비울 수 있는 자리(set --clear). 그 밖의 역할은 값을 바꿀 수만 있다.
export const OPTIONAL_ROLES = [HARD_ROLE, SECRETARY_ROLE];
// 감시 AI는 scripts/watch-judge.sh가, 시니어는 scripts/senior.sh가 `codex exec`로 부른다. 실행기별 비대화 명령을 만들지 않으려고 codex만 받는다.
export const WATCH_RUNNER = 'codex';
export const ONE_SHOT_ROLES = {watch: '감시 AI', senior: '시니어'};
// 시니어가 쓸 수 있는 '안전하게 묶을 수 있는 실행기' 허용 목록(2026-10-20 [kyle]). 쓰기·명령 실행이 막힌다고 확인된 실행기만 넣는다.
// codex는 대화창(기본) 또는 scripts/senior.sh(헤드리스)로 부르고, agy는 대화창 + 도구 없는 에이전트(--agent kadan-noexec)로만 부른다
// (src/senior-agy.mjs — 헤드리스로는 부르지 않는다, 2026-11-18 [kyle]).
// 설정 저장(runners set senior)과 호출(kadan senior --runner)이 같은 목록·같은 함수로 거절한다.
export const SENIOR_SAFE_RUNNERS = ['codex', 'agy'];
// scripts/senior.sh가 직접 부르는 실행기. 헤드리스 길은 이 실행기만 부른다(그 밖의 허용 실행기가 등록돼 있으면 헤드리스 호출은 전원 거절).
export const SENIOR_SCRIPT_RUNNER = 'codex';
// 시니어는 최대 2명을 등록하고, 질문하면 등록된 전원에게 동시에 묻는다(2026-10-22 [kyle] 승인). 둘은 폴백이 아니라 동등하다.
export const SENIOR_MAX = 2;
// 설정의 senior 칸을 목록으로 읽는다: 옛 단일 객체는 1개짜리 목록, 비면 빈 목록.
export const seniorList = value => Array.isArray(value) ? value : value ? [value] : [];
export function assertSeniorRunner(runner, safeRunners = SENIOR_SAFE_RUNNERS) {
  if (!safeRunners.includes(runner))
    throw new Error(`시니어는 안전하게 묶을 수 있는 실행기(${safeRunners.join(', ')})만 고를 수 있다: ${runner} — 목록에 넣으려면 그 실행기가 읽기 전용으로 갇힌다는 실측(쓰기 차단)이 먼저 합격해야 한다`);
}
// 설명 AI(explain)는 실행기를 codex로 묶지 않는다: 실행기 표에 exec 틀이 있는 실행기면 고를 수 있고, 호출은 그 틀을 채워서 한다(explain-ai.mjs).
// 대체 후보 포함 최대 2개를 차례로 시도한다. 칸이 비었거나 고른 실행기에 exec 틀이 없으면 아무것도 하지 않는다.
export const EXPLAIN_MAX_ATTEMPTS = 2;
// 감시 호출 한 번에 시도하는 모델 수 상한(1순위 포함). 시도마다 5분 상한이라 감시AI 한 자리를 오래 잡지 않게 한다.
export const WATCH_MAX_ATTEMPTS = 3;
// agent-runners.json `_계열`의 이름 앞머리 규칙. 모르는 계열끼리는 "다르다"고 보지 않는다.
export const DEFAULT_FAMILIES = {
  gpt:['gpt-','openai-codex/gpt-'], claude:['claude-','anthropic/claude-'], grok:['xai/grok-'], glm:['zai/glm-'],
  kimi:['kimi/k3'], deepseek:['command-code/deepseek-'], gemini:['google/gemini-'], 'devin-swe':['swe-'],
};
const VALUE = NAME_PATTERN;

export const settingsPath = home => path.join(home, SETTINGS_FILE);
export const codexModelsCachePath = () => process.env.KADAN_CODEX_MODELS_CACHE || path.join(os.homedir(), '.codex', 'models_cache.json');

export function modelFamily(model, families = DEFAULT_FAMILIES) {
  if (typeof model !== 'string') return null;
  for (const [family, prefixes] of Object.entries(families)) if (prefixes.some(p => model.startsWith(p))) return family;
  return null;
}

export function readSettings(home) {
  const file = settingsPath(home);
  if (!fs.existsSync(file)) return null;
  return readSettingsFile(file);
}

// 설정 파일 한 개를 읽어 검사·정규화한다(옛 이름·옛 모양을 지금 모양으로). readSettings가 쓰는 그 읽기다 — 이주 직전 설정을 담은
// 백업 파일도 같은 규칙으로 읽으려고 경로를 받는 꼴로 나눴다(runner-migrate.mjs).
export function readSettingsFile(file) {
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  assertCompareShape(value.compare);
  if (value?.version !== 1 || !Number.isInteger(value.revision) || !value.presets?.[value.activePreset]?.roles || typeof value.runners !== 'object')
    throw new Error(`실행 모델 설정 손상: ${file}`);
  // 옛 이름 advisor(자문위원)로 저장된 값은 senior(시니어)로 읽는다(2026-10-05 개명). 다음 저장 때 새 이름으로 남는다.
  for (const preset of Object.values(value.presets)) {
    if (preset?.roles?.advisor && !preset.roles.senior) preset.roles.senior = preset.roles.advisor;
    if (preset?.roles) delete preset.roles.advisor;
    // 옛 단일 객체 senior는 1개짜리 목록으로 읽는다(2026-10-22). 다음 저장 때 목록으로 남는다.
    if (preset?.roles?.senior && !Array.isArray(preset.roles.senior)) preset.roles.senior = [preset.roles.senior];
  }
  // 기계 공통(machine) 칸: 칸이 있으면 모양을 검사하고(말없이 비우지 않는다) 시니어 값은 프리셋 쪽과 같은 규칙으로 목록으로 읽는다.
  // 칸이 없는 파일은 이 줄을 지나지 않는다 — 다섯 자리를 지금처럼 프리셋에서 읽는다(runner-slots.mjs).
  if (Object.hasOwn(value, 'machine')) {
    assertMachineShape(value.machine, file);
    const roles = value.machine.roles;
    if (roles.senior && !Array.isArray(roles.senior)) roles.senior = [roles.senior];
  }
  // 추가 검수자 공용 목록(프리셋 밖): 칸이 있으면 모양을 검사한다(말없이 비우지 않는다). 칸이 없는 파일은 이 줄을 지나지 않는다.
  if (Object.hasOwn(value, 'extraReviewers')) assertExtraReviewersShape(value.extraReviewers, file);
  // 차단 목록: 칸이 있으면 모양을 검사한다. 문자열 roles를 그대로 읽으면 다음 block이 앞의 차단을 말없이 푼다(TODO:KDN-TODO-838).
  if (Object.hasOwn(value, 'blocked')) assertBlockedShape(value.blocked, file);
  return value;
}

// 차단 목록의 모양: [{…, roles?: [문자열, …]}, …]. roles가 없으면 전역 차단이다. 고쳐 읽지 않고 거절한다.
function assertBlockedShape(list, file) {
  const sound = item => item !== null && typeof item === 'object' && !Array.isArray(item)
    && (item.roles === undefined || (Array.isArray(item.roles) && item.roles.every(role => typeof role === 'string')));
  if (!Array.isArray(list) || !list.every(sound)) throw new Error(`실행 모델 설정 손상(blocked 칸 모양): ${file}`);
}

// 추가 검수자 목록의 모양: [{runner, model, effort?}, …]. 등록·차단·계열은 저장(setExtraReviewers)과 선택(reviewer-launch)이 따로 본다.
function assertExtraReviewersShape(list, file) {
  const broken = () => new Error(`실행 모델 설정 손상(extraReviewers 칸 모양): ${file}`);
  if (!Array.isArray(list)) throw broken();
  for (const item of list) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) throw broken();
    if (![item.runner, item.model].every(v => typeof v === 'string' && VALUE.test(v))) throw broken();
    if (item.effort !== undefined && !(typeof item.effort === 'string' && VALUE.test(item.effort))) throw broken();
  }
}

// 실행기별 고를 수 있는 모델과 강도. codex는 모델 목록 파일, 그 밖은 설정에 적은 실측 목록만 쓴다.
export function runnerChoices(settings, runner, {readCodexModels = () => JSON.parse(fs.readFileSync(codexModelsCachePath(), 'utf8'))} = {}) {
  const spec = settings.runners[runner];
  if (!spec?.spawn) throw new Error(`등록되지 않은 실행기: ${runner}`);
  if (spec.catalog === 'codex-models-cache') {
    const list = readCodexModels();
    const models = Array.isArray(list) ? list : list?.models;
    if (!Array.isArray(models)) throw new Error('codex 모델 목록을 읽을 수 없다');
    return new Map(models.filter(m => typeof m?.slug === 'string')
      .map(m => [m.slug, (m.supported_reasoning_levels ?? []).map(l => l.effort).filter(Boolean)]));
  }
  return new Map((spec.models ?? []).map(m => [m.model, m.efforts ?? []]));
}

// 정책 차단(block)에 걸린 항목. roles가 없으면 전역 차단, 있으면 그 역할만.
// worker-hard 자리는 worker 역할로 막은 모델도 막힌다.
// 설정 자리가 없는 자유 세션(solo)은 역할 없이(null) 묻는다. 전역 차단에서 일부 역할만 풀고 남은 항목(fromGlobal)은 solo를 계속 막는다.
const blocks = (b, role, model) => b.model === model
  && (!b.roles || (role == null ? Boolean(b.fromGlobal)
    : b.roles.includes(role) || (role === HARD_ROLE && b.roles.includes('worker'))));
export const findBlocked = (settings, role, model) => (settings.blocked ?? []).find(b => blocks(b, role, model));
// 걸린 항목 전부. 손으로 고친 설정에는 같은 모델의 항목이 둘 이상일 수 있다(blockModel은 하나로 합친다).
export const findAllBlocked = (settings, role, model) => (settings.blocked ?? []).filter(b => blocks(b, role, model));

// 시니어 목록의 모양 검사: 1..SENIOR_MAX명, 같은 실행기+모델 중복 없음. 저장(setSeniors)과 호출(kadan senior)이 같이 쓴다.
export function assertSeniorShape(list) {
  if (!Array.isArray(list) || !list.length) throw new Error(`시니어 목록 필요(1..${SENIOR_MAX}명) — 한 명 등록은 --runner/--model, 여럿은 --set "실행기:모델[:강도],…"`);
  if (list.length > SENIOR_MAX) throw new Error(`시니어는 최대 ${SENIOR_MAX}명이다: ${list.length}명을 받았다`);
  const keys = list.map(item => `${item?.runner}:${item?.model}`);
  if (new Set(keys).size !== keys.length) throw new Error('같은 실행기·모델 시니어가 두 번 있다');
}

// 시니어 대화창 가운데 scripts/senior.sh를 거치지 않는 실행기(agy)는 모델 값을 실행 인자로 그대로 놓는다(`agy --model <값> …`).
// 값이 옵션 모양이면(`--print`·`-p` 등) agy가 그것을 옵션으로 읽어 헤드리스로 돌 수 있다(2026-11-18 검수 exec-89326673).
// 그래서 그 값은 이름 규칙(NAME_PATTERN) 안이면서 `-`로 시작하지 않아야 한다. 저장·호출 직전·실행 인자 조립이 같은 검사를 쓴다.
export const isArgvSafeModel = value => typeof value === 'string' && NAME_PATTERN.test(value) && !value.startsWith('-');
// 저장할 때 모든 역할·대체 후보·실행기 모델 목록이 같이 쓰는 이름 검사(KDN-TODO-470). 이미 저장된 설정을 읽을 때는 부르지 않는다.
function assertModelName(model) {
  if (typeof model !== 'string' || !VALUE.test(model))
    throw new Error(`모델 이름에는 영문·숫자·./-[]만 쓴다: ${JSON.stringify(model)}`);
  if (!isArgvSafeModel(model))
    throw new Error(`모델 이름은 \`-\`로 시작할 수 없다(실행 명령에서 옵션으로 읽힌다): ${JSON.stringify(model)}`);
}
// 실행기 이름과 강도도 실행 명령에 들어가므로 같은 까닭으로 저장할 때만 막는다(KDN-TODO-1168). 글자 규칙(VALUE)은 부르는 쪽이 먼저 본다.
const OPTION_LIKE = '`-`로 시작할 수 없다(실행 명령에서 옵션으로 읽힌다)';
function assertRunnerName(runner) {
  if (runner.startsWith('-')) throw new Error(`실행기 이름은 ${OPTION_LIKE}: ${JSON.stringify(runner)}`);
}
function assertEffortName(effort) {
  if (typeof effort === 'string' && effort.startsWith('-')) throw new Error(`강도는 ${OPTION_LIKE}: ${JSON.stringify(effort)}`);
}
// 목록에서 빼기만 하는 저장인가: 지금 목록보다 짧고, 남은 항목이 모두 지금 목록에 같은 순서로 있다.
// 그때는 남는 옛 이름을 다시 따지지 않는다. 따지면 옛 이름이 둘 이상일 때 하나씩 뺄 수 없다.
function onlyRemoves(before, list) {
  const key = item => JSON.stringify([item?.runner, item?.model, item?.effort || null]);
  let kept = 0;
  for (const item of [].concat(before)) if (kept < list.length && key(item) === key(list[kept])) kept++;
  return list.length < before.length && kept === list.length;
}
export function assertSeniorModel({runner, model}) {
  if (runner === SENIOR_SCRIPT_RUNNER || isArgvSafeModel(model)) return;
  const message = `시니어 ${runner} 모델 값을 쓸 수 없다(senior-model-shape): ${JSON.stringify(model)} — 영문·숫자·./-[]만 쓰고 \`-\`로 시작할 수 없다(실행 인자에서 옵션으로 읽힌다)`;
  throw Object.assign(new Error(message), {reason: 'senior-model-shape'});
}

// 호출 직전 검사(2026-10-22 검수 F1·F2): 저장 때와 같은 모양·안전 실행기·정책 차단 검사를 설정 파일에 든 목록 전체에 한다.
// 하나라도 걸리면 전원 거절한다(fail closed) — kyle이 정한 목록과 다른 조합으로 몰래 돌지 않게. 외부 호출·증거 폴더 전에 부른다.
export function assertSeniorCallable(settings, list) {
  const hint = ' — 고치려면 kadan runners set senior --set "실행기:모델[:강도],…" --revision N --reason …로 목록을 바꾼다';
  try { assertSeniorShape(list); } catch (error) { throw new Error(`${error.message}${hint}`); }
  list.forEach((item, i) => {
    try { assertSeniorRunner(item.runner); } catch (error) { throw new Error(`시니어 ${i + 1}번(${item.runner}/${item.model}): ${error.message}${hint}`); }
    try { assertSeniorModel(item); } catch (error) { throw Object.assign(new Error(`시니어 ${i + 1}번: ${error.message}${hint}`), {reason: error.reason}); }
    const blocked = findBlocked(settings, 'senior', item.model);
    if (blocked) throw new Error(`시니어 ${i + 1}번(${item.runner}/${item.model}): 정책으로 막은 모델 — ${blocked.reason}${hint} (차단을 풀려면 kyle 승인으로 kadan runners unblock ${item.model} --roles senior --revision N --reason …)`);
  });
}

// 이 자리의 명령 틀에 강도 자리({effort})가 있는가. 설명 AI는 한 번 호출(exec) 틀, 그 밖은 spawn 틀로 부른다.
// 자리가 아니라 다른 틀로 여는 길(대화 이어 열기의 resume)은 틀 이름(key)을 직접 준다.
const takesEffort = (settings, role, runner, key = role === 'explain' ? 'exec' : 'spawn') =>
  Boolean(settings.runners[runner]?.[key]?.includes('{effort}'));
// 틀은 강도를 받는데 저장된 값에 강도가 없는가. 틀을 나중에 바꾸면 전에 저장한 값이 이렇게 남는다(2026-12-25 F15).
// 명령을 만드는 fill은 던지지 않는다: 조회(show·대시보드)·발령 검사·restart --model-from-settings(옛 강도 유지)도 같은 함수를 쓴다.
// 거절은 시작 명령(commands/start.mjs)과 대화 이어 열기(adopt.mjs)가 띄우기 직전에 한다. 설명 AI와 한도 교대 안내는 그 후보를 건너뛴다.
export const lacksEffort = (settings, role, {runner, effort}, key) =>
  takesEffort(settings, role, runner, key) && !String(effort ?? '').trim();

export function checkChoice(settings, role, {runner, model, effort}, options,
  {checkBlocked = true, checkName = true} = {}) {
  if (![runner, model].every(v => typeof v === 'string' && VALUE.test(v)) || (effort != null && !VALUE.test(effort)))
    throw new Error('실행기·모델·강도에는 영문·숫자·./-[]만 쓴다');
  const choices = runnerChoices(settings, runner, options);
  if (role === 'senior') { assertSeniorRunner(runner); assertSeniorModel({runner, model}); }
  else if (ONE_SHOT_ROLES[role] && runner !== WATCH_RUNNER) throw new Error(`${ONE_SHOT_ROLES[role]}는 ${WATCH_RUNNER} 실행기만 고를 수 있다 — ${role === 'watch' ? 'watch-judge.sh' : 'senior.sh'}가 codex exec로 부른다`);
  else if (role === SECRETARY_ROLE && secretaryRunnerProblem(settings, runner))
    throw new Error(`비서 자리는 같은 대화로 다시 열 수 있는 실행기만 고를 수 있다: ${runner} — ${secretaryRunnerProblem(settings, runner)}`
      + `(지금 고를 수 있는 실행기: ${secretaryRunners(settings).join(', ') || '없음'})`);
  if (checkName) { assertRunnerName(runner); assertModelName(model); assertEffortName(effort); }
  if (!choices.has(model)) throw new Error(`${runner}에서 고를 수 없는 모델: ${model}`);
  const efforts = choices.get(model);
  // 설명 AI는 대화형 spawn 틀이 아니라 한 번 호출(exec) 틀로 부른다. 틀이 없으면 이 실행기는 고를 수 없다.
  if (role === 'explain') runnerTemplate(settings, runner, 'exec');
  const needsEffort = takesEffort(settings, role, runner);
  if (needsEffort && !efforts.includes(effort)) throw new Error(`${model}이 지원하지 않는 강도: ${effort ?? '(없음)'} — 가능: ${efforts.join('/') || '없음'}`);
  if (!needsEffort && effort != null) throw new Error(`${runner}은 강도를 받지 않는다`);
  const blocked = checkBlocked && findBlocked(settings, role, model);
  if (blocked) throw new Error(`정책으로 막은 모델: ${model} — ${blocked.reason}`);
}

export function checkFamilies(roles, families = DEFAULT_FAMILIES) {
  const worker = modelFamily(roles.worker?.model, families), reviewer = modelFamily(roles.reviewer?.model, families);
  if (worker && worker === reviewer) throw new Error(`작업자와 검수자가 같은 계열(${worker})이다 — 자기 검수가 된다`);
  const hard = modelFamily(roles[HARD_ROLE]?.model, families);
  if (hard && hard === reviewer) throw new Error(`어려운 일 작업자와 검수자가 같은 계열(${hard})이다 — 자기 검수가 된다`);
}

// 1순위끼리는 거절한다. 작업자 후보에 다른 계열 검수자가 없는 경우는 경고로 돌려준다.
// 실제 작업자와 검수자의 계열 대조는 start --for에서 한다.
export function checkPresetFamilies(preset, families = DEFAULT_FAMILIES) {
  checkFamilies(preset.roles, families);
  const candidates = role => [preset.roles?.[role], ...(preset.fallback?.[role] ?? [])].filter(Boolean);
  const reviewers = candidates('reviewer').map(item => modelFamily(item.model, families));
  return [...candidates('worker'), ...candidates(HARD_ROLE)].flatMap(item => {
    const family = modelFamily(item.model, families);
    return family && reviewers.some(other => other && other !== family) ? []
      : [`작업자 후보 ${item.model}에 맞는 다른 계열 검수자 없음 — 검수자 후보를 추가하세요`];
  });
}

// 현재 설정으로 역할의 실행 명령을 만든다. 설정이 없거나 역할 값이 없으면 null.
// 슈퍼감독처럼 기계 공통 자리(machine 칸이 있을 때)는 프리셋 이름을 보지 않는다: 없는 프리셋 확인도 하지 않고 값은 machine에서 온다.
// 반환의 preset은 프리셋 갈래면 지금 그대로이고, 기계 공통 갈래면 null에 scope: 'machine'이 붙는다(runner-slots.mjs homeCells).
const isMachineSlot = (settings, role) => hasMachine(settings) && MACHINE_ROLES.includes(role);
// home: 부르는 쪽이 아는 원장 홈(Stop 훅 설정 자리). 생략하면 환경의 홈이다. 아래 명령 만들기 함수가 모두 같다.
export function launchFor(settings, profile, preset = settings?.activePreset, {home: ledger} = {}) {
  const role = PROFILE_ROLES[profile];
  const machine = isMachineSlot(settings, role);
  if (settings && !machine && !Object.hasOwn(settings.presets, preset)) throw new Error(`없는 프리셋: ${preset}`);
  const home = role && settings ? slotHome(settings, role, preset) : null;
  const value = home?.roles[role];
  if (!value) return null;
  return {cmd: fill(settings, value, {home: ledger}), role, ...homeCells(home), revision: settings.revision, ...value};
}

// 어려운 일 작업자 자리로 만든 실행 명령. 자리가 비어 있으면 null — 호출부가 작업자 값으로 내려간다.
export function launchForHard(settings, preset = settings?.activePreset, {home} = {}) {
  if (settings && !Object.hasOwn(settings.presets, preset)) throw new Error(`없는 프리셋: ${preset}`);
  const value = settings?.presets[preset].roles[HARD_ROLE];
  if (!value) return null;
  return {cmd: fill(settings, value, {home}), role: HARD_ROLE, preset, revision: settings.revision, ...value};
}

// 실행기 표의 spawn 틀에 모델·강도를 채운 실행 명령. 설정값 기동과 `--as` 기동(start-as.mjs)이 같은 함수를 써서 같은 값이면 글자까지 같다.
// roleProfile: 띄울 세션의 프로필(선택). 'solo'면 Stop 훅을 붙이지 않는다. 주지 않으면 지금까지와 글자까지 같다.
export const fillLaunchCommand = (settings, value, {roleProfile, home} = {}) => fill(settings, value, {roleProfile, home});
function fill(settings, value, {roleProfile, home} = {}) {
  const spawn = settings.runners[value.runner]?.spawn;
  if (!spawn) throw new Error(`실행 모델 설정의 실행기 틀 없음: ${value.runner}`);
  return withStopHook(withInlineScreen(fillQuoted(spawn, value)), home, undefined, {roleProfile});
}

// 활성 프리셋 역할의 N번째(1부터) 폴백으로 실행 명령을 만든다. 자동으로 고르지 않고 번호를 받은 경우에만 쓴다.
// profile에 HARD_ROLE을 주면 어려운 일 작업자 자리의 대체 후보를 읽는다. 자리가 비어 있으면 작업자 목록으로 내려가지 않고 거절한다.
export function launchForFallback(settings, profile, n, preset = settings?.activePreset, {home: ledger} = {}) {
  const role = profile === HARD_ROLE ? HARD_ROLE : PROFILE_ROLES[profile];
  if (!role || !settings) throw new Error('폴백 발령에는 실행 모델 설정과 역할 프로필이 필요하다');
  // 기계 공통 자리(machine 칸이 있을 때의 슈퍼감독)는 1순위와 같은 집의 목록에서 번호를 읽는다. 프리셋 이름은 보지 않는다.
  const machine = isMachineSlot(settings, role);
  if (!machine && !Object.hasOwn(settings.presets, preset)) throw new Error(`없는 프리셋: ${preset}`);
  if (role === HARD_ROLE && !settings.presets[preset].roles[HARD_ROLE])
    throw new Error('어려운 일 작업자 자리가 비어 있어 대체 후보를 쓸 수 없다 — 먼저 kadan runners set worker-hard로 자리를 채운다');
  const home = slotHome(settings, role, preset);
  const list = home.fallback[role] ?? [];
  const index = Number(n);
  if (!Number.isInteger(index) || index < 1 || index > list.length)
    throw new Error(`없는 폴백 번호: ${n} — 가능: ${list.length ? `1..${list.length}` : '없음(폴백 목록이 비어 있다)'}`);
  const value = list[index - 1];
  return {cmd: fill(settings, value, {home: ledger}), role, ...homeCells(home), revision: settings.revision, fallbackIndex: index, ...value};
}

// 감시 AI 호출 순서: 1순위 뒤에 폴백 목록, 최대 WATCH_MAX_ATTEMPTS개. 설정 파일이나 watch 값이 없으면 null(감시 프로필의 KADAN_JUDGE_MODEL을 쓴다).
// 1순위와 대체 후보는 같은 집(machine 칸이 있으면 기계 공통, 없으면 활성 프리셋)에서 읽는다.
// 정책으로 막은 후보는 건너뛴다. 모두 막혔으면 빈 목록이다: 설정 없음(null)과 달리 프로필 값으로도 부르지 않는다.
// fallbackIndex는 건너뛰기 전 번호라 0은 늘 1순위다.
export function watchJudgeChain(settings) {
  const home = activeSlotHome(settings, 'watch');
  const primary = home?.roles?.watch;
  if (!primary) return null;
  return [primary, ...(home.fallback?.watch ?? [])]
    .map((value, i) => ({model: value.model, effort: value.effort ?? null, fallbackIndex: i, revision: settings.revision, ...homeCells(home)}))
    .filter(item => !findBlocked(settings, 'watch', item.model)).slice(0, WATCH_MAX_ATTEMPTS);
}

// 설명 AI 호출 순서: 1순위 뒤에 폴백 목록, 최대 EXPLAIN_MAX_ATTEMPTS개. 칸이 비었거나 1순위 실행기에 exec 틀이 없으면 null(아무것도 안 한다).
// 폴백 중 exec 틀이 없는 실행기는 건너뛴다(그 칸은 저장 때 막히지만 표를 나중에 비웠을 수 있다).
// 정책으로 막은 후보도 건너뛴다(남은 후보가 없으면 null).
export function explainChain(settings) {
  const home = activeSlotHome(settings, 'explain');
  const primary = home?.roles?.explain;
  const hasExec = value => typeof settings.runners?.[value?.runner]?.exec === 'string' && settings.runners[value.runner].exec.trim();
  if (!primary || !hasExec(primary)) return null;
  const chain = [primary, ...(home.fallback?.explain ?? [])].filter(hasExec)
    .map((value, i) => ({runner: value.runner, model: value.model, effort: value.effort ?? null, fallbackIndex: i, revision: settings.revision,
      ...homeCells(home)}))
    .filter(item => !findBlocked(settings, 'explain', item.model)).slice(0, EXPLAIN_MAX_ATTEMPTS);
  return chain.length ? chain : null;
}

// 설명 AI 한 줄 보기. 화면·show에서 '호출 때 채워질 명령' 자리에 보여 준다.
export function explainCommand(settings, value) {
  if (!value) return null;
  try {
    return fillQuoted(runnerTemplate(settings, value.runner, 'exec'), value);
  } catch (error) { return `모름: ${error.message}`; }
}

// 감시 AI가 채울 호출 값. 화면·show에서 '발령 때 채워질 명령' 자리에 보여 준다.
export const watchJudgeCommand = value => value ? `KADAN_JUDGE_MODEL=${value.model} KADAN_JUDGE_EFFORT=${value.effort ?? 'max'} watch-judge.sh (codex exec)` : null;

// 지금 쓰이는 역할별 대체 후보 명령 글(순서대로). 목록은 자리별 집에서 모은다(slotView: machine 칸이 없으면 활성 프리셋 그대로).
// `kadan runners show`와 대시보드의 '발령 명령 보기'가 같은 값을 쓴다.
// 손으로 고친 설정 파일에 자리 없는 어려운 일 대체 후보가 남아 있어도 전체가 죽지 않게 그 줄만 '모름'으로 보인다.
export function fallbackCommands(settings, {home} = {}) {
  const fallbacks = slotView(settings).fallback;
  return Object.fromEntries(Object.entries(fallbacks).map(([role, list]) => [role, list.map((item, i) => {
    if (role === 'watch') return watchJudgeCommand(item);
    if (role === 'explain') return explainCommand(settings, item);
    try { return launchForFallback(settings, role, i + 1, undefined, {home}).cmd; } catch (error) { return `모름: ${error.message}`; }
  })]));
}

// 'runner:model[:effort],…' → 폴백 항목 목록. 값에는 ':'·','가 들어갈 수 없다(VALUE). 빈 글은 빈 목록.
export function parseFallbackSpec(text) {
  return String(text ?? '').split(',').map(v => v.trim()).filter(Boolean).map(part => {
    const [runner, model, effort, ...extra] = part.split(':');
    if (!runner || !model || extra.length) throw new Error(`폴백 항목 형식은 실행기:모델[:강도]: ${part}`);
    return {runner, model, ...(effort ? {effort} : {})};
  });
}

// 대시보드의 한 번 조작(추가·삭제·위로·아래로). 번호는 1부터.
export function editFallback(list, {op, index, item}) {
  const next = [...(list ?? [])];
  if (op === 'add') return [...next, item];
  const i = Number(index);
  if (!Number.isInteger(i) || i < 1 || i > next.length) throw new Error(`없는 폴백 번호: ${index} — 가능: ${next.length ? `1..${next.length}` : '없음'}`);
  if (op === 'remove') next.splice(i - 1, 1);
  else if (op === 'up' || op === 'down') {
    const j = op === 'up' ? i - 2 : i;
    if (j < 0 || j >= next.length) throw new Error(`${i}번은 더 ${op === 'up' ? '위로' : '아래로'} 옮길 수 없다`);
    [next[i - 1], next[j]] = [next[j], next[i - 1]];
  } else throw new Error(`알 수 없는 폴백 조작: ${op}`);
  return next;
}

// 설정 파일에 쓰는 글. write와 change의 beforeWrite가 같은 글을 쓴다(교체 뒤 파일 내용의 지문을 교체 전에 알 수 있게).
const fileText = value => JSON.stringify(value, null, 2) + '\n';
function write(home, value) {
  const file = settingsPath(home), tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, fileText(value), {mode: 0o600});
  fs.renameSync(tmp, file);
}

// 설정 잠금을 못 얻었을 때의 글. 산 주인이면 누구인지, 아니면 치우는 법(휴지통으로 옮기기)을 알린다.
// blocked: 되찾다가 휴지통에 못 옮긴 이유.
function lockRefusal(home, lock, identity, blocked) {
  const busy = '실행 모델 설정 저장 중: 잠시 뒤 상태를 다시 확인';
  if (!fs.existsSync(lock)) return busy;
  const {state, pid} = ownedLockState(lock, identity);
  if (blocked && ['ended', 'past-boot'].includes(state))
    return `${busy} — 끝난 프로세스가 남긴 잠금을 휴지통으로 옮기지 못했다(${blocked}): ${lock}`
      + ` — 휴지통 설정: ${TRASH_RECOVERY_HINT}`;
  let fix;
  try {
    const {dir} = resolveTrash(home), stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const target = path.join(dir, `runner-settings-lock-${stamp}`);
    fix = `mkdir -p ${shellArg(dir)} && mv -n ${shellArg(lock)} ${shellArg(target)}`;
  } catch (error) { fix = `휴지통 설정부터 고친다(${error.message}): ${TRASH_RECOVERY_HINT}`; }
  if (state === 'alive')
    return `${busy} — PID ${pid}이 잠금을 쥐고 있다. 그 명령이 끝나면 저절로 풀린다.`
      + ` 그 PID가 카단 명령이 아닐 때만 직접 치운다: ${fix}`;
  return `${busy} — 주인을 확인할 수 없는 잠금이 남아 있다.`
    + ` 설정을 바꾸는 명령·화면 저장이 돌고 있지 않은지 확인한 뒤 직접 치운다: ${fix}`;
}

// 설정 잠금(KDN-TODO-390). 주인(PID·시작 표지·부팅)을 적고, 주인이 끝난 것이 확실한 잠금만
// 주인 기록을 휴지통으로 옮기고 이어받는다(dir-lock.mjs).
// 그 밖의 잠금은 손대지 않고 기다리다 거절한다. 셋째 인자는 시험이 기다리는 시간과 판정 근거를 바꿀 때만 쓴다.
export function lockedSettings(home, apply, {waitMs = LOCK_WAIT_MS, bootTime = systemBootTime,
  startToken = processStartToken,
  onReclaim = dest => console.error(`끝난 프로세스가 남긴 설정 잠금을 치웠다: ${dest}`), ...identity} = {}) {
  fs.mkdirSync(home, {recursive: true, mode: 0o700});
  const lock = path.join(home, '.runner-settings-lock');
  let blocked = '';
  const discard = (file, name) => {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    let dest;
    try { dest = moveToTrash(home, file, `runner-settings-lock-${stamp}-${process.pid}-${name}`); }
    catch (error) { blocked = error.message; throw error; }
    onReclaim(dest);
  };
  // 주인 기록에 적을 값은 외부 명령(ps·sysctl)으로 읽는다. 잡기 전에 읽어 두어,
  // 잡은 뒤 기록하기 전에 죽어 주인 없는 잠금이 남을 틈을 줄인다.
  // 읽다 예외가 나면 모르는 값(null)으로 둔다.
  const read = run => { try { return run(); } catch { return null; } };
  const boot = read(bootTime), own = read(() => startToken(process.pid));
  const known = {...identity, bootTime: () => boot, startToken: pid => (pid === process.pid ? own : startToken(pid))};
  const release = acquireOwnedDirLock(lock, {...known, waitMs, discard, reclaimEnded: true, releaseByRename: true});
  if (!release) throw new Error(lockRefusal(home, lock, known, blocked));
  try { return apply(); } finally { release(); }
}

// 설치 감지로 기본 프리셋 역할을 채우는 대상. 작업자·검수자는 다른 계열이어야 하므로 검수자는 늘 비워 둔다.
// 감시·시니어·설명 AI는 자동 호출·비용이 생기는 칸이라 처음부터 채우지 않는다.
const DEFAULT_FILL_ROLES = ['worker', 'conductor', 'super'];

// codex 모델 목록(캐시)에서 이름을 읽는다: 숨김(visibility:'hide')이 아닌 첫 모델, 강도는 그 모델의 기본 강도(없으면 지원 강도의 첫째).
// 이름을 코드에 두지 않고, 읽을 수 없거나 쓸 만한 모델이 없으면 null과 이유를 돌려준다. accept는 고른 값을 더 거르는 조건이다.
function pickCodexDefault(readCodexModels, accept = () => true) {
  let list;
  try { list = readCodexModels(); } catch { return {reason: 'codex 모델 목록(캐시)을 읽을 수 없다 — codex를 한 번 실행한 뒤'}; }
  const models = Array.isArray(list) ? list : list?.models;
  for (const model of Array.isArray(models) ? models : []) {
    if (typeof model?.slug !== 'string' || !VALUE.test(model.slug) || model.visibility === 'hide') continue;
    const efforts = (model.supported_reasoning_levels ?? []).map(l => l.effort).filter(Boolean);
    const effort = efforts.includes(model.default_reasoning_level) ? model.default_reasoning_level : efforts[0];
    const value = {runner: 'codex', model: model.slug, ...(effort ? {effort} : {})};
    if (accept(value)) return {value};
  }
  return {reason: 'codex 모델 목록에 고를 수 있는 모델이 없다'};
}

// 감지된 실행기로 기본 프리셋의 역할 값과 안내를 만든다. 순수 계산이고, 고른 값은 저장 전에 checkChoice로 한 번 더 검사한다.
function defaultRoles(settings, installed, readCodexModels, notes) {
  const roles = {};
  if (installed.includes('codex') && settings.runners.codex) {
    const {value, reason} = pickCodexDefault(readCodexModels);
    if (value) {
      for (const role of DEFAULT_FILL_ROLES) {
        try { checkChoice(settings, role, value, {readCodexModels}); roles[role] = {...value}; }
        catch (error) { notes.push(`${role} 칸은 비워 뒀다: ${error.message}`); }
      }
    } else notes.push(`codex는 등록했지만 역할 값은 비워 뒀다: ${reason}, kadan runners set worker --runner codex --model <모델> --revision N --reason <이유>로 채운다`);
  }
  if (installed.includes('claude') && settings.runners.claude)
    notes.push('claude는 모델 목록이 없어 역할을 비워 뒀다 — kadan runners model claude <모델> --efforts <강도,…>로 쓸 모델을 등록한 뒤 kadan runners set <역할> --runner claude --model <모델> …로 채운다');
  notes.push('검수자(reviewer)는 비워 뒀다 — 작업자와 다른 계열 실행기·모델을 kadan runners set reviewer …로 지정한다');
  return roles;
}

// 처음 만들 때 추가 검수자 목록에 넣을 하나(KDN-TODO-032). 위와 같은 규칙(목록 순서·보이는 모델·기본 강도)으로 고르되
// 작업자·검수자 1과 다른 계열이고 저장 전 검사(checkChoice)를 통과하는 첫 모델이다.
// 어느 쪽이든 계열을 모르면 다르다고 볼 수 없어 null이다.
// 처음 만드는 순간 모델 목록이 있는 실행기는 codex뿐이다(claude는 목록이 없고 코드에 이름을 두지 않는다).
function defaultExtraReviewer(settings, roles, readCodexModels) {
  if (!roles.worker || !settings.runners.codex) return null;
  const taken = [roles.worker, roles.reviewer].filter(Boolean).map(item => modelFamily(item.model, settings.families));
  if (taken.includes(null)) return null;
  return pickCodexDefault(readCodexModels, choice => {
    const family = modelFamily(choice.model, settings.families);
    if (!family || taken.includes(family)) return false;
    try { checkChoice(settings, 'reviewer', choice, {readCodexModels}); return true; } catch { return false; }
  }).value ?? null;
}

// 처음 한 번 기존 agent-runners.json의 실행기 틀(runners[].spawn)을 옮겨 만든다.
// detect({installed, readCodexModels, notes})를 주면 설치가 감지된 실행기(RUNNER_CANDIDATES)만 등록하고 작업자·일반감독·슈퍼감독 칸을 채운다.
// 감지 대상이 아닌 실행기는 파일에 적힌 대로 등록한다. 안내 문구는 detect.notes에 쌓는다. detect를 안 주면 역할 값은 비운다.
export function initSettings(home, {runnersFile = path.join(home, 'agent-runners.json'), by, reason, record, detect}) {
  if (!reason?.trim()) throw new Error('이유가 필요하다 (--reason)');
  return lockedSettings(home, () => {
    if (fs.existsSync(settingsPath(home))) throw new Error(`이미 있다: ${settingsPath(home)}`);
    const source = JSON.parse(fs.readFileSync(runnersFile, 'utf8'));
    const runners = {};
    // 실행기 이름은 agent-runners.json의 `id`에 있다(예전 예시는 `name`).
    for (const r of source.runners ?? []) {
      const name = r?.id ?? r?.name;
      if (typeof name !== 'string' || typeof r.spawn !== 'string') continue;
      assertRunnerName(name);
      const key = name === 'claude-code' ? 'claude' : name;
      if (detect && RUNNER_CANDIDATES.includes(key) && !detect.installed.includes(key)) continue;
      const spec = {spawn: r.spawn, ...(name === 'codex' ? {catalog: 'codex-models-cache'} : {models: []})};
      const fields = [...TABLE_KEYS, 'conversation'].filter(key => r[key] != null);
      applyTable(spec, Object.fromEntries(fields.map(key => [key, r[key]])));
      runners[key] = spec;
    }
    if (detect && !detect.installed.length)
      throw new Error(`설치된 실행기(${RUNNER_CANDIDATES.join('·')})를 PATH에서 찾지 못했다 — 하나를 설치한 뒤 다시 kadan runners init`);
    if (!detect && !runners.codex) throw new Error('agent-runners.json에 codex 실행기 틀이 없다');
    // 새로 만드는 파일은 처음부터 기계 공통 자리(슈퍼감독·감시 AI·시니어·설명 AI·비서)를 machine 칸에 둔다: 프리셋에는 네 자리만.
    // 이미 있는 파일은 이 길을 타지 않는다(위에서 거절) — 옛 모양 파일을 나누는 것은 이주 명령(kadan runners migrate)이다.
    const value = {
      version: 1, revision: 1, activePreset: '기본', machine: {roles: {}}, presets: {'기본': {label: '처음 시작용', roles: {}}},
      runners, families: DEFAULT_FAMILIES, blocked: [],
    };
    if (detect) {
      const readCodexModels = detect.readCodexModels ?? (() => JSON.parse(fs.readFileSync(codexModelsCachePath(), 'utf8')));
      const notes = detect.notes ?? [], roles = defaultRoles(value, detect.installed, readCodexModels, notes);
      for (const [role, choice] of Object.entries(roles))
        (MACHINE_ROLES.includes(role) ? value.machine : value.presets['기본']).roles[role] = choice;
      const extra = defaultExtraReviewer(value, roles, readCodexModels);
      if (extra) {
        value.extraReviewers = [extra];
        notes.push(`추가 검수자에 작업자와 다른 회사 모델 ${extra.model}을 넣었다 — 바꾸려면 `
          + "kadan runners extra-reviewers --set '실행기:모델[:강도],…' --revision N --reason 이유 (비우려면 --set '')");
      }
    }
    write(home, value);
    record({kind: 'runner-settings', action: 'init', by, reason: reason.trim(), revision: 1, after: value});
    return value;
  });
}

// 열린 업무가 적어 둔 프리셋 이름은 사라질 수 없다(2026-11-27 [kyle] 업무 생성 때 기본 프리셋 고정).
// 이름이 사라지면 그 업무의 다음 발령이 "없는 프리셋"으로 거절된다. 삭제·이름 변경을 따로 막지 않고 저장 공통 경로에서
// "바뀌기 전에 있던 이름이 바뀐 뒤에 없는가"로 보므로, CLI·대시보드·가져오기 어느 길로 와도 같은 거절이 난다.
// 이름이 사라지는 변경일 때만 업무를 읽는다(업무마다 최신 판 한 줄). 닫힌 업무(완료·취소)만 쓰면 허용한다.
const SHOWN_WORKS = 5;
function assertNoOpenWorkUses(home, gone) {
  const users = openWorksUsingPresets(home, gone);
  if (!users.length) return;
  const name = users[0].preset, mine = users.filter(work => work.preset === name);
  const keys = mine.slice(0, SHOWN_WORKS).map(work => work.key).join(', ')
    + (mine.length > SHOWN_WORKS ? ` 외 ${mine.length - SHOWN_WORKS}건` : '');
  throw new Error(`프리셋 ${name}은(는) 열린 업무 ${mine.length}건이 쓰고 있어 이름을 바꾸거나 지울 수 없다 — 쓰는 업무: ${keys}`
    + ` — 푸는 법: 업무마다 kadan work update <업무> --revision N --preset <다른 이름> --note <이유>로 바꾸거나(비우려면 --preset "")`
    + ` 업무를 마감한 뒤 다시 한다`);
}

// 설정 파일을 쓴다. 프리셋 이름이 사라지는 변경(삭제·이름 변경)이면 "열린 업무 확인 + 파일 쓰기"를 업무 저장소의 쓰기
// 트랜잭션 하나 안에서 한다. 업무 생성·업무 프리셋 수정·업무 다시 열기는 같은 저장소의 쓰기 트랜잭션 안에서 설정 파일을 읽으므로
// (work-store.mjs), 그 둘이 이 확인과 쓰기 사이에 끼어들 수 없다: 먼저 시작한 쪽이 끝난 뒤에 다른 쪽이 본다.
//   업무 쪽이 먼저 → 여기서 그 업무를 보고 거절한다.  여기가 먼저 → 업무 쪽은 바뀐 설정을 읽는다(새 이름에 고정되거나 "없는 프리셋" 거절).
// 잠금 순서는 언제나 설정 폴더 잠금 → 업무 저장소다(pickCompareLaunch도 같다). 업무 쪽은 설정 폴더 잠금을 쥐지 않는다:
// 멈춘 설정 잠금이 업무 생성을 막는 새 실패를 만들지 않으려는 것이다.
// 이름이 사라지지 않는 변경은 저장소를 열지 않는다.
// 저장소가 아직 없는 홈에서도 이름이 사라지는 변경은 같은 트랜잭션을 연다(그 순간 저장소가 만들어진다). 건너뛰면 다른 프로세스의
// 첫 업무 생성이 확인과 쓰기 사이에 끼어 사라질 이름을 적는다. 저장소 첫 생성은 여럿이 동시에 해도 SQLite 잠금에서 줄을 서고
// (storage.mjs initDatabase), 설정 변경 바로 뒤의 원장 기록이 어차피 저장소를 만들므로 조금 먼저 만들 뿐이다.
function writeKeepingOpenWorkPresets(home, current, next) {
  const gone = Object.keys(current.presets).filter(name => !Object.hasOwn(next.presets, name));
  if (!gone.length) return write(home, next);
  return transaction(home, () => { assertNoOpenWorkUses(home, gone); write(home, next); });
}

// 설정 한 곳을 고치는 공통 경로: revision 대조 → 변경 → 계열 확인 → (이름이 사라지면 열린 업무 참조 확인과 함께) 저장 → 원장 사건.
// beforeWrite(선택): 모든 검사가 끝나고 설정 파일을 바꾸기 바로 앞에, 원장에 적을 사건과 교체 뒤 설정 파일의 글(text)을 받아 부른다.
// 던지면 설정을 바꾸지 않는다(이주 명령이 "아직 원장에 적지 못한 사건"과 교체 뒤 파일의 지문을 교체 전에 남기는 데 쓴다).
export function change(home, {revision, by, reason, record, action, beforeWrite}, apply) {
  if (!reason?.trim()) throw new Error('이유가 필요하다 (--reason)');
  return lockedSettings(home, () => {
    const current = readSettings(home);
    if (!current) throw new Error('실행 모델 설정이 없다 — kadan runners init 먼저');
    if (Number(revision) !== current.revision) {
      throw new Error(`설정이 바뀌었다(현재 revision ${current.revision}) — 다시 읽고 저장`);
    }
    const next = structuredClone(current);
    const detail = apply(next);
    assertCompareUnchanged(current, next, action, detail);
    // detail.warnings: 변경 함수가 스스로 찾은 경고(실행기 틀 변경의 강도 빈 자리). 저장은 막지 않는다.
    const warnings = [...(detail?.warnings ?? []), ...(detail?.preset && next.presets[detail.preset]
      ? checkPresetFamilies(next.presets[detail.preset], next.families) : [])];
    next.revision = current.revision + 1;
    const entry = {kind: 'runner-settings', action, by, reason: reason.trim(), revision: next.revision,
      ...detail, ...(warnings.length ? {warnings} : {})};
    beforeWrite?.(entry, {text: fileText(next)});
    writeKeepingOpenWorkPresets(home, current, next);
    record(entry);
    return warnings.length ? {...next, warnings} : next;
  });
}

// 실행기 명령 틀. codex처럼 모델 목록 파일을 쓰는 실행기는 catalog를 유지한다.
// table은 spawn 옆 선택 칸(resume·fork·exec·version·update 틀과 conversation 찾는 법)이다. 값이 null이면 그 칸을 비운다.
// spawn을 안 주면 이미 있는 실행기의 칸만 고친다. 칸이 없으면 그 기능은 미지원이고 옛 설정은 그대로 읽힌다.
const TABLE_PLACEHOLDERS = /\{(model|effort|conversation|prompt|cwd)\}/g;
function applyTable(spec, table) {
  for (const [key, value] of Object.entries(table ?? {})) {
    if (key === 'conversation') {
      if (value === null) delete spec.conversation; else spec.conversation = checkConversationSpec(value);
    } else if (TABLE_KEYS.includes(key)) {
      if (value === null) { delete spec[key]; continue; }
      if (typeof value !== 'string' || !value.trim()) throw new Error(`${key} 틀은 글이어야 한다`);
      if (key === 'exec') checkExecTemplate(value);
      if (key === 'execField' && !/^[A-Za-z0-9_.]+$/.test(value)) throw new Error('execField에는 출력 JSON의 필드 이름(영문·숫자·_ .)만 쓴다');
      if (key === 'listModels' && /\{[^}]*\}/.test(value)) throw new Error('listModels 틀에는 자리({…})를 쓰지 않는다');
      const unknown = value.replace(TABLE_PLACEHOLDERS, '').match(/\{[^}]*\}/);
      if (unknown) throw new Error(`${key} 틀에 모르는 자리가 있다: ${unknown[0]}`);
      spec[key] = value;
    } else throw new Error(`알 수 없는 칸: ${key} — 가능: ${[...TABLE_KEYS, 'conversation'].join('|')}`);
  }
  if (spec.resume && !spec.resume.includes('{conversation}')) throw new Error('resume 틀에는 {conversation}이 있어야 한다');
  if (spec.fork && !spec.fork.includes('{conversation}')) throw new Error('fork 틀에는 {conversation}이 있어야 한다');
  for (const key of ['resume', 'fork']) if (spec[key]) tailOf({runners: {x: spec}}, 'x', key);
}

// 화면 폼이 보낸 실행기 틀 중 지금 값과 다른 칸만 남긴다(null은 지금 값이 있을 때만 '지우기'). 바뀐 게 없으면 null.
// 손대지 않은 칸까지 다시 저장해 원장에 거짓 변경이 남는 일을 막는다.
export function changedRunnerFields(before, {spawn, table}) {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const out = {};
  if (spawn != null && spawn !== before?.spawn) out.spawn = spawn;
  const kept = Object.entries(table ?? {}).filter(([key, value]) => value === null ? before?.[key] !== undefined : !same(before?.[key], value));
  if (kept.length) out.table = Object.fromEntries(kept);
  return Object.keys(out).length ? out : null;
}

// newOnly면 이미 등록된 실행기 이름을 설정 잠금 안에서 거절한다(화면의 '새 실행기 추가'가 늘 붙인다).
export function setRunner(home, {runner, spawn, table, newOnly = false, ...meta}) {
  if (typeof runner !== 'string' || !VALUE.test(runner)) throw new Error('실행기 이름 필요');
  assertRunnerName(runner);
  return change(home, {...meta, action: 'runner'}, next => {
    if (newOnly && Object.hasOwn(next.runners, runner))
      throw new Error(`이미 등록된 실행기 — 위 실행기 표에서 고치세요 (${runner})`);
    const before = next.runners[runner] ?? null;
    const nextSpawn = spawn ?? before?.spawn;
    if (typeof nextSpawn !== 'string' || !nextSpawn.includes('{model}')) throw new Error('실행기 틀에는 {model}이 있어야 한다 (--spawn)');
    next.runners[runner] = {...(before ?? {models: []}), spawn: nextSpawn};
    applyTable(next.runners[runner], table);
    // 묶기 대상 실행기 행은 저장할 때도 같은 문법으로 거절한다. 이번에 쓰는 그 행만 본다(다른 행의 옛 틀 때문에 저장이 막히면 안 된다).
    if (typeof next.runners[runner].exec === 'string') assertExecBound({runners: {[runner]: next.runners[runner]}}, runner);
    const warning = emptyEffortWarning(next, runner);
    return {runner, before, after: next.runners[runner], ...(warning ? {warnings: [warning]} : {})};
  });
}

// 이 실행기의 틀이 강도를 받는데 강도가 비어 있는 자리를 한 줄로 알린다(없으면 null). 감시 AI·시니어는 틀을 쓰지 않고
// 강도가 비면 max로 부르므로 빼고, 쓰이지 않는 값(machine 칸이 있는 파일의 프리셋에 남은 옛 값)과 즐겨찾기도 뺀다.
function emptyEffortWarning(settings, runner) {
  const presets = Object.fromEntries(Object.entries(settings.presets).map(([name, preset]) => [name, presetSlotsOnly(settings, preset)]));
  const empty = slotsWhere({...settings, presets, favorites: []}, (value, role) => value?.runner === runner
    && !Object.hasOwn(ONE_SHOT_ROLES, role) && lacksEffort(settings, role, value));
  return empty.length ? `${runner} 틀에 {effort} 자리가 있는데 강도가 비어 있는 자리 ${empty.length}곳: ${empty.join(', ')}`
    + ' — 강도를 채워야 그 자리로 띄울 수 있다. kadan runners set·fallback·extra-reviewers로 강도를 적어 다시 저장하라' : null;
}

// 목록 파일이 없는 실행기의 실측 모델·강도. 같은 이름이면 강도 목록을 교체한다(고급 설정 표의 동작).
// newOnly면 그 실행기 목록에 같은 이름이 이미 있을 때 거절한다. 이 확인은 설정 잠금 안에서 저장 직전 목록으로 하므로,
// 화면이 아직 못 읽은 방금 등록과의 경쟁도 닫는다(바꾸기 창의 '새 모델 등록'이 늘 붙인다).
export function setRunnerModel(home, {runner, model, efforts, newOnly = false, ...meta}) {
  if (typeof model !== 'string' || !VALUE.test(model)) throw new Error('모델 이름 필요');
  assertModelName(model);
  if (efforts != null && typeof efforts !== 'string') throw new Error('강도 목록은 쉼표로 구분한 글이어야 한다');
  const list = (efforts ?? '').split(',').map(v => v.trim()).filter(Boolean);
  if (list.some(v => !VALUE.test(v))) throw new Error('강도 목록은 쉼표로 구분한 영문');
  list.forEach(assertEffortName);
  return change(home, {...meta, action: 'model'}, next => {
    const spec = next.runners[runner];
    if (!spec) throw new Error(`등록되지 않은 실행기: ${runner}`);
    if (spec.catalog) throw new Error(`${runner}은 모델 목록 파일을 쓴다 — 직접 추가하지 않는다`);
    const before = spec.models.find(m => m.model === model) ?? null;
    if (newOnly && before) throw new Error(`이미 등록된 모델 — 목록에서 고르세요 (${runner}/${model})`);
    spec.models = [...spec.models.filter(m => m.model !== model), {model, efforts: list}];
    return {runner, before, after: {model, efforts: list}};
  });
}

// 조건(hit(값, 역할))에 맞는 값이 있는 곳: 모든 프리셋의 역할 값·대체 후보, 기계 공통(machine 칸)의 역할 값·대체 후보, 추가 검수자, 즐겨찾기.
function slotsWhere(settings, hit) {
  const found = [];
  for (const [name, preset] of Object.entries(settings.presets)) {
    for (const [role, value] of Object.entries(preset.roles ?? {})) if ([].concat(value).some(v => hit(v, role))) found.push(`프리셋 ${name} ${role} 값`);
    for (const [role, list] of Object.entries(preset.fallback ?? {}))
      list.forEach((item, i) => { if (hit(item, role)) found.push(`프리셋 ${name} ${role} 대체 후보 ${i + 1}번`); });
  }
  if (hasMachine(settings)) {
    for (const [role, value] of Object.entries(settings.machine.roles ?? {})) if ([].concat(value).some(v => hit(v, role))) found.push(`기계 공통 ${role} 값`);
    for (const [role, list] of Object.entries(settings.machine.fallback ?? {}))
      [].concat(list).forEach((item, i) => { if (hit(item, role)) found.push(`기계 공통 ${role} 대체 후보 ${i + 1}번`); });
  }
  (settings.extraReviewers ?? []).forEach((item, i) => { if (hit(item, 'reviewer')) found.push(`추가 검수자 ${i + 1}번`); });
  (settings.favorites ?? []).forEach((item, i) => { if (hit(item, null)) found.push(`즐겨찾기 ${i + 1}번`); });
  return found;
}
const modelUsage = (settings, runner, model) => slotsWhere(settings, v => v?.runner === runner && v.model === model);

// 등록한 모델을 목록에서 뺀다. 어딘가에서 쓰고 있으면 거절한다(고른 칸이 목록에 없는 모델을 가리키지 않게).
export function removeRunnerModel(home, {runner, model, ...meta}) {
  return change(home, {...meta, action: 'model-remove'}, next => {
    const spec = next.runners[runner];
    if (!spec) throw new Error(`등록되지 않은 실행기: ${runner}`);
    if (spec.catalog) throw new Error(`${runner}은 모델 목록 파일을 쓴다 — 직접 지우지 않는다`);
    const before = spec.models.find(m => m.model === model);
    if (!before) throw new Error(`${runner}에 등록되지 않은 모델: ${model}`);
    const used = modelUsage(next, runner, model);
    if (used.length) throw new Error(`${model}은 쓰는 곳이 있어 지울 수 없다 — ${used.join(', ')}. 먼저 바꾸거나 빼라`);
    spec.models = spec.models.filter(m => m.model !== model);
    return {runner, before, after: null};
  });
}

// 정책으로 막은 모델. roles를 비우면 모든 역할에서 막는다.
// 이미 막은 모델을 또 막으면 역할을 합친다(2026-12-23 [kyle]). 한쪽이라도 전체(roles 없음)면 전체다.
// 막는 명령이 앞의 차단을 말없이 풀거나 좁히지 않게 한다. 그래서 fromGlobal 표식도 지키고, 표식이 있는 채로 모든 역할이 다시 차면
// 전체 차단으로 되돌린다. 표식 없이 역할을 모두 적은 항목은 역할별 차단 그대로다(solo는 막지 않는다).
export function blockModel(home, {model, roles, ...meta}) {
  if (typeof model !== 'string' || !VALUE.test(model)) throw new Error('모델 이름 필요');
  const list = String(roles ?? '').split(',').map(v => v.trim()).filter(Boolean);
  if (list.some(r => !SETTINGS_ROLES.includes(r))) throw new Error(`역할은 ${SETTINGS_ROLES.join('|')}`);
  return change(home, {...meta, action: 'block'}, next => {
    const prior = (next.blocked ?? []).filter(b => b.model === model), before = prior[0] ?? null;
    const fromGlobal = prior.some(b => b.fromGlobal);
    const merged = [...new Set([...prior.flatMap(b => b.roles ?? []), ...list])];
    const everyRole = !list.length || prior.some(b => !b.roles)
      || (fromGlobal && SETTINGS_ROLES.every(r => merged.includes(r)));
    const roleSet = everyRole ? {} : {roles: merged, ...(fromGlobal ? {fromGlobal: true} : {})};
    const entry = {model, ...roleSet, reason: meta.reason.trim()};
    const content = b => JSON.stringify([b.roles, Boolean(b.roles && b.fromGlobal), b.reason]);
    if (before && content(before) === content(entry)) throw new Error('바뀐 것이 없다');
    next.blocked = [...(next.blocked ?? []).filter(b => b.model !== model), entry];
    return {before, after: entry};
  });
}

// 막은 범위(roles, 비우면 모든 역할) 안에서 그 모델을 쓰는 자리의 안내 줄. 없으면 빈 목록이다. 범위는 시작 거절과 같은 판정(blocks)으로 본다.
// 모든 프리셋을 보고, 기계 공통 자리는 machine으로 적는다(kadan runners show의 scope 이름). 프리셋에 남아 쓰이지 않는 옛 값은 뺀다.
export function blockedUseLines(settings, model, roles) {
  const list = String(roles ?? '').split(',').map(v => v.trim()).filter(Boolean);
  const entry = {model, ...(list.length ? {roles: list} : {})};
  const homes = [...Object.entries(settings.presets).map(([name, preset]) => [name, presetSlotsOnly(settings, preset)]),
    ...(hasMachine(settings) ? [['machine', settings.machine]] : [])];
  const uses = homes.flatMap(([name, {roles: values, fallback}]) => [
    ...Object.entries(values ?? {}).filter(([role, value]) => [].concat(value).some(v => blocks(entry, role, v?.model)))
      .map(([role]) => `${name} ${role} 설정값`),
    ...Object.entries(fallback ?? {}).flatMap(([role, items]) => [].concat(items)
      .flatMap((item, i) => blocks(entry, role, item?.model) ? [`${name} ${role} 폴백 ${i + 1}번`] : [])),
  ]);
  return uses.length ? [...uses.map(use => `이 모델을 쓰는 자리: ${use}`), '이 자리로 새로 시작하면 거절된다'] : [];
}

// 정책 차단을 푼다. roles를 안 주면(null) 통째로, 주면 그 역할만 푼다. 남는 차단은 막은 이유를 그대로 두고, 푼 이유는 원장 사건에 남는다.
// 전체 차단에서 일부만 풀면 나머지 역할을 모두 적은 항목이 되고, 자유 세션(solo)이 함께 풀리지 않게 fromGlobal 표식을 남긴다
// (이어서 더 풀어도 유지, TODO:KDN-TODO-846). 빈 --roles는 전체 해제로 읽지 않고 거절한다.
export function unblockModel(home, {model, roles, ...meta}) {
  if (typeof model !== 'string' || !VALUE.test(model)) throw new Error('모델 이름 필요');
  const list = String(roles ?? '').split(',').map(v => v.trim()).filter(Boolean);
  if ((roles != null && !list.length) || list.some(r => !SETTINGS_ROLES.includes(r)))
    throw new Error(`역할은 ${SETTINGS_ROLES.join('|')}`);
  let summary;
  const saved = change(home, {...meta, action: 'unblock'}, next => {
    const prior = (next.blocked ?? []).filter(b => b.model === model), before = prior[0];
    const everyRole = prior.some(b => !b.roles);
    const held = everyRole ? SETTINGS_ROLES : [...new Set(prior.flatMap(b => b.roles))];
    const freed = roles == null ? held : held.filter(r => list.includes(r));
    if (!before || (roles != null && !freed.length)) throw new Error('바뀐 것이 없다');
    const left = held.filter(r => !freed.includes(r));
    const mark = everyRole || prior.some(b => b.fromGlobal) ? {fromGlobal: true} : {};
    const after = left.length ? {model, roles: left, ...mark, reason: before.reason} : null;
    next.blocked = [...next.blocked.filter(b => b.model !== model), ...(after ? [after] : [])];
    // worker 차단은 worker-hard도 막는다(findBlocked). 풀렸다고 잘못 읽지 않게 적는다.
    const stillHeld = freed.includes(HARD_ROLE) && left.includes('worker')
      ? ` (${HARD_ROLE}는 worker 차단에 함께 막혀 있다)` : '';
    summary = `${model} 차단 해제: 풀린 역할 ${everyRole && !left.length ? '모든 역할' : freed.join(', ') || '없음'}`
      + ` · 남은 차단 ${left.join(', ') || '없음'}${stillHeld}`;
    return {before, after};
  });
  return {...saved, summary};
}

// 활성 프리셋 전환. 있는 프리셋만 고를 수 있고, 전환도 같은 공통 경로로 기록한다.
export function setActivePreset(home, {preset, ...meta}) {
  return change(home, {...meta, action: 'preset'}, next => {
    if (typeof preset !== 'string' || !Object.hasOwn(next.presets, preset)) throw new Error(`없는 프리셋: ${preset ?? '(없음)'}`);
    if (preset === next.activePreset) throw new Error(`이미 활성 프리셋: ${preset}`);
    const before = next.activePreset;
    next.activePreset = preset;
    return {before, after: preset, preset};
  });
}

// 프리셋 관리(B1). 프리셋에 담기는 것은 roles·fallback·label뿐이고, 실행기 표·계열 규칙·차단·즐겨찾기는 모든 프리셋 공통이다.
// 'add'·'rename'·'remove'는 `runners preset <이름>`(전환)과 같은 자리의 하위 명령이라 프리셋 이름으로 쓸 수 없다.
export const PRESET_ACTIONS = ['add', 'rename', 'remove'];
// 예약 이름: 하위 명령 이름, 그리고 일반 객체의 칸이 아닌 프로토타입을 건드리는 이름(`presets['__proto__'] = …`는 저장되지 않는다).
// 새 프리셋을 만드는 모든 경로(add·rename·set/fallback의 --preset 자동 생성)가 같이 쓴다.
const RESERVED_PRESET_NAMES = [...PRESET_ACTIONS, '__proto__', 'constructor', 'prototype'];
// shown: 오류 문구에 대신 적을 이름(파일에서 온 이름 원문을 되풀이하지 않으려고 가져오기가 준다).
const assertNotReservedPresetName = (name, shown = name) => {
  if (RESERVED_PRESET_NAMES.includes(name)) throw new Error(`프리셋 이름으로 쓸 수 없다: ${shown}`);
};
// 없는 프리셋이면 만든다(set --preset 자동 생성). 이미 있으면 그대로 두고, 새로 만들 때만 예약 이름을 거절한다.
function ensurePreset(next, name) {
  if (Object.hasOwn(next.presets, name)) return;
  assertNotReservedPresetName(name);
  next.presets[name] = {label: name, roles: {}};
}
// 프리셋 이름은 실행기·모델 이름(NAME_PATTERN)과 달리 명령 틀에 들어가지 않고 기록에만 남으므로 한글 음절(가-힣)도 받는다.
export const PRESET_NAME = /^[A-Za-z0-9._/\-[\]가-힣]+$/;
export function checkNewPresetName(next, name, shown = name) {
  if (typeof name !== 'string' || !PRESET_NAME.test(name)) throw new Error('프리셋 이름에는 영문·한글·숫자·./-[]만 쓴다');
  assertNotReservedPresetName(name, shown);
  if (Object.hasOwn(next.presets, name)) throw new Error(`이미 있는 프리셋: ${name}`);
}

// 프리셋을 만든다: 원본(기본은 활성 프리셋)의 roles·fallback을 복사하고 label은 '<원본> 복사'로 둔다. 활성 프리셋은 바뀌지 않는다.
export function addPreset(home, {name, from, ...meta}) {
  return change(home, {...meta, action: 'preset-add'}, next => {
    checkNewPresetName(next, name);
    const source = from ?? next.activePreset;
    if (!Object.hasOwn(next.presets, source)) throw new Error(`복사할 프리셋이 없다: ${source}`);
    // machine 칸이 있는 파일에서는 원본에 다섯 자리 값이 남아 있어도 네 자리만 복제한다(runner-slots.mjs).
    const copy = presetSlotsOnly(next, structuredClone(next.presets[source]));
    // 옛 설정에 남은 옵션 모양 이름을 새 프리셋으로 옮기지 않는다.
    const copied = [...Object.entries(copy.roles ?? {}),
      ...Object.entries(copy.fallback ?? {}).map(([role, items]) => [`${role} 대체 후보`, items])];
    for (const [where, value] of copied) {
      for (const item of [].concat(value)) {
        try {
          if (typeof item?.runner === 'string') assertRunnerName(item.runner);
          if (item?.model != null) assertModelName(item.model);
          assertEffortName(item?.effort);
        } catch (error) { throw new Error(`복사할 프리셋 ${source}의 ${where}: ${error.message}`); }
      }
    }
    next.presets[name] = {...copy, label: `${source} 복사`};
    return {preset: name, from: source, after: next.presets[name]};
  });
}

export function renamePreset(home, {from, to, ...meta}) {
  return change(home, {...meta, action: 'preset-rename'}, next => {
    assertComparePresetMutable(next, from);
    if (typeof from !== 'string' || !Object.hasOwn(next.presets, from)) throw new Error(`없는 프리셋: ${from ?? '(없음)'}`);
    checkNewPresetName(next, to);
    // 이름 순서를 지키려고 새 객체로 다시 담는다.
    next.presets = Object.fromEntries(Object.entries(next.presets).map(([key, value]) => [key === from ? to : key, value]));
    if (next.activePreset === from) next.activePreset = to;
    return {before: from, after: to, preset: to};
  });
}

// 활성 프리셋은 지울 수 없다(발령이 읽는 값이 사라진다). 먼저 다른 프리셋으로 전환한다.
export function removePreset(home, {name, ...meta}) {
  return change(home, {...meta, action: 'preset-remove'}, next => {
    assertComparePresetMutable(next, name);
    if (typeof name !== 'string' || !Object.hasOwn(next.presets, name)) throw new Error(`없는 프리셋: ${name ?? '(없음)'}`);
    if (name === next.activePreset) throw new Error(`활성 프리셋은 지울 수 없다: ${name} — 먼저 kadan runners preset <다른 이름>으로 전환`);
    const before = next.presets[name];
    delete next.presets[name];
    return {before, after: null, preset: name};
  });
}

// 역할 하나의 값을 바꾼다. 선택지·강도·정책을 검사하고, 계열 확인과 기록은 공통 경로가 맡는다.
export function setRole(home, {role, runner, model, effort, preset, clear = false, ...meta}) {
  if (!SETTINGS_ROLES.includes(role)) throw new Error(`역할은 ${SETTINGS_ROLES.join('|')}`);
  if (clear && !OPTIONAL_ROLES.includes(role)) throw new Error(`--clear는 ${OPTIONAL_ROLES.join('·')} 자리에만 쓴다 — 다른 역할은 비울 수 없다`);
  const {readCodexModels, ...rest} = meta;
  return change(home, {...rest, action: 'set'}, next => {
    // machine 칸이 있는 파일의 다섯 자리는 기계 공통에 쓴다: 프리셋 이름이 없고(주면 거절) 비교 잠금을 걸지 않으며,
    // 사건에는 preset 칸 없이 scope: 'machine'만 남는다(runner-slots.mjs). 그 밖은 지금처럼 프리셋에 쓴다.
    const machine = machineWriteHome(next, role, preset);
    const name = machine ? null : preset ?? next.activePreset;
    const where = machine ? {scope: 'machine'} : {preset: name};
    if (!machine) assertComparePresetMutable(next, name);
    if (clear) {
      if (!machine && !Object.hasOwn(next.presets, name)) throw new Error(`없는 프리셋: ${name}`);
      const slot = machine ?? next.presets[name];
      const was = slot.roles[role] ?? null;
      if (!was) throw new Error('바뀐 것 없음 — 이미 비어 있다');
      delete slot.roles[role];
      // 1순위 없이 대체 후보만 남기지 않는다: 같은 변경(한 번의 revision)에서 목록도 지우고, 지운 목록은 기록에 남긴다.
      const droppedFallback = slot.fallback?.[role] ?? null;
      if (droppedFallback) delete slot.fallback[role];
      return {...where, role, before: was, after: null, ...(droppedFallback ? {fallbackBefore: droppedFallback} : {})};
    }
    if (!machine) ensurePreset(next, name);
    const slot = machine ?? next.presets[name];
    const value = {runner, model, ...(effort != null ? {effort} : {})};
    checkChoice(next, role, value, readCodexModels ? {readCodexModels} : {});
    const before = slot.roles[role] ?? null;
    // 시니어 칸은 목록이다: 한 명 등록은 목록을 그 한 명으로 바꾼다. 둘을 등록하려면 setSeniors(--set).
    slot.roles[role] = role === 'senior' ? [value] : value;
    return {...where, role, before, after: role === 'senior' ? [value] : value};
  });
}

// 시니어 목록(최대 SENIOR_MAX명) 전체를 바꾼다. 항목마다 한 명 등록과 같은 검사(안전 실행기·모델·강도·정책 차단)를 하고,
// 같은 실행기+모델 중복과 최대 수 초과는 거절한다. 폴백이 아니라 동등한 목록이라 순서는 호출 결과의 줄 순서일 뿐이다.
export function setSeniors(home, {items, preset, ...meta}) {
  assertSeniorShape(items);
  const {readCodexModels, ...rest} = meta;
  return change(home, {...rest, action: 'set'}, next => {
    // machine 칸이 있는 파일에서는 기계 공통의 시니어 목록에 쓴다(setRole과 같은 갈래).
    const machine = machineWriteHome(next, 'senior', preset);
    const name = machine ? null : preset ?? next.activePreset;
    if (!machine) { assertComparePresetMutable(next, name); ensurePreset(next, name); }
    const slot = machine ?? next.presets[name];
    const list = items.map(({runner, model, effort}) => ({runner, model, ...(effort != null && effort !== '' ? {effort} : {})}));
    list.forEach((item, i) => {
      try { checkChoice(next, 'senior', item, readCodexModels ? {readCodexModels} : {}); }
      catch (error) { throw new Error(`시니어 ${i + 1}번: ${error.message}`); }
    });
    assertSeniorShape(list);
    const before = slot.roles.senior ?? null;
    slot.roles.senior = list;
    return {...(machine ? {scope: 'machine'} : {preset: name}), role: 'senior', before, after: list};
  });
}

// 역할의 폴백 순서 목록 전체를 바꾼다(3단계). 항목마다 1순위와 같은 선택지·강도·정책 검사를 하고, 계열 확인은 공통 경로가 맡는다.
// 어려운 일 작업자 자리가 비어 있으면 그 대체 후보 목록을 둘 수 없다(1순위 없이 후보만 남지 않게).
// 저장(setFallback)과 가져오기(readExport)가 같은 판단·문구를 쓴다. 목록을 비우는 것은 언제나 허용한다.
export function assertHardFallbackHasSlot(hasSlot, list) {
  if (!hasSlot && list?.length)
    throw new Error('어려운 일 작업자 자리가 비어 있어 대체 후보를 둘 수 없다 — 먼저 자리를 채운다(비어 있으면 작업자와 같다)');
}
export function setFallback(home, {role, items, preset, ...meta}) {
  if (!SETTINGS_ROLES.includes(role)) throw new Error(`역할은 ${SETTINGS_ROLES.join('|')}`);
  // 시니어는 한 번 부르고 실패하면 실패로 끝낸다(fail closed). 아무도 읽지 않을 목록을 저장하지 않는다.
  if (role === 'explain' && Array.isArray(items) && items.length + 1 > EXPLAIN_MAX_ATTEMPTS)
    throw new Error(`설명 AI는 1순위 포함 최대 ${EXPLAIN_MAX_ATTEMPTS}개 — 대체 후보는 ${EXPLAIN_MAX_ATTEMPTS - 1}개까지`);
  if (role === 'senior') throw new Error('시니어는 폴백이 없다 — 등록된 시니어(최대 2명)가 동등하게 함께 불린다(docs/senior.md)');
  if (role === SECRETARY_ROLE) throw new Error('비서는 대체 후보가 없다 — 비서 자리는 값 하나만 둔다(docs/runner-settings.md)');
  if (!Array.isArray(items)) throw new Error('폴백 목록 필요');
  const {readCodexModels, ...rest} = meta;
  return change(home, {...rest, action: 'fallback'}, next => {
    // machine 칸이 있는 파일에서 슈퍼감독·감시 AI·설명 AI의 대체 후보는 기계 공통 목록에 쓴다(1순위와 같은 집).
    const machine = machineWriteHome(next, role, preset);
    const name = machine ? null : preset ?? next.activePreset;
    if (!machine && !Object.hasOwn(next.presets, name)) throw new Error(`없는 프리셋: ${name}`);
    const slot = machine ?? next.presets[name];
    const list = items.map(({runner, model, effort}) => ({runner, model, ...(effort != null && effort !== '' ? {effort} : {})}));
    const before = slot.fallback?.[role] ?? [], checkName = !onlyRemoves(before, list);
    if (role === HARD_ROLE) assertHardFallbackHasSlot(Boolean(slot.roles[HARD_ROLE]), list);
    list.forEach((item, i) => {
      try { checkChoice(next, role, item, readCodexModels ? {readCodexModels} : {}, {checkName}); }
      catch (error) { throw new Error(`폴백 ${i + 1}번: ${error.message}`); }
    });
    const seen = new Set(list.map(item => JSON.stringify(item)));
    if (seen.size !== list.length) throw new Error('같은 폴백 항목이 두 번 있다');
    if (JSON.stringify(before) === JSON.stringify(list)) throw new Error('바뀐 것이 없다');
    slot.fallback = {...(slot.fallback ?? {}), [role]: list};
    if (!list.length) delete slot.fallback[role];
    return {...(machine ? {scope: 'machine'} : {preset: name}), role, before, after: list};
  });
}

// 추가 검수자 목록(2026-12-10 [kyle]): 프리셋 밖 공용. 둘째·셋째 검수자(`<판>-검수자-N`)를 `--as` 없이 띄울 때 앞에서부터 고른다.
// 순서가 우선순위다. 항목마다 검수자 자리와 같은 검사(등록·강도·정책 차단)를 하고, 계열을 모르는 모델은 작업자와 다른 계열인지
// 대조할 수 없으므로 저장 때 거절한다. 같은 실행기·모델 중복과 무변경도 거절한다. 빈 목록은 칸을 지운다.
export function setExtraReviewers(home, {items, ...meta}) {
  if (!Array.isArray(items)) throw new Error('추가 검수자 목록 필요');
  const {readCodexModels, ...rest} = meta;
  return change(home, {...rest, action: 'extra-reviewers'}, next => {
    const list = items.map(({runner, model, effort}) => ({runner, model, ...(effort != null && effort !== '' ? {effort} : {})}));
    const before = next.extraReviewers ?? [], checkName = !onlyRemoves(before, list);
    list.forEach((item, i) => {
      try {
        checkChoice(next, 'reviewer', item, readCodexModels ? {readCodexModels} : {}, {checkName});
        if (!modelFamily(item.model, next.families)) throw new Error(`${item.model}의 계열을 모른다 — 작업자와 다른 계열인지 확인할 수 없다(설정의 families 규칙에 없는 이름)`);
      } catch (error) { throw new Error(`추가 검수자 ${i + 1}번: ${error.message}`); }
    });
    if (new Set(list.map(item => `${item.runner}:${item.model}`)).size !== list.length) throw new Error('같은 실행기·모델 추가 검수자가 두 번 있다');
    if (JSON.stringify(before) === JSON.stringify(list)) throw new Error('바뀐 것이 없다');
    next.extraReviewers = list;
    if (!list.length) delete next.extraReviewers;
    return {before, after: list};
  });
}

// `runners show`용: 추가 검수자마다 발령 때 채워질 명령 글. 틀이 깨진 항목은 그 줄만 '모름'으로 보인다.
export const extraReviewerCommands = (settings, {home} = {}) => (settings.extraReviewers ?? []).map(item => {
  try { return {...item, cmd: fill(settings, item, {home})}; } catch (error) { return {...item, cmd: `모름: ${error.message}`}; }
});

// 즐겨찾기: 자주 고르는 실행기·모델·강도 조합 목록(2026-09-27 [kyle]). 발령에는 쓰지 않고, 화면에서 세 칸을 한 번에 채우는 데만 쓴다.
// 역할과 무관한 목록이라 정책 차단은 여기서 보지 않는다 — 역할 값·폴백으로 저장할 때 그 역할 기준으로 다시 검사한다.
export function setFavorites(home, {items, ...meta}) {
  if (!Array.isArray(items)) throw new Error('즐겨찾기 목록 필요');
  const {readCodexModels, ...rest} = meta;
  return change(home, {...rest, action: 'favorite'}, next => {
    const list = items.map(({runner, model, effort}) => ({runner, model, ...(effort != null && effort !== '' ? {effort} : {})}));
    const before = next.favorites ?? [], checkName = !onlyRemoves(before, list);
    list.forEach((item, i) => {
      try { checkChoice(next, null, item, readCodexModels ? {readCodexModels} : {}, {checkBlocked: false, checkName}); }
      catch (error) { throw new Error(`즐겨찾기 ${i + 1}번: ${error.message}`); }
    });
    if (new Set(list.map(item => JSON.stringify(item))).size !== list.length) throw new Error('이미 즐겨찾기에 있다');
    if (JSON.stringify(before) === JSON.stringify(list)) throw new Error('바뀐 것이 없다');
    next.favorites = list;
    if (!list.length) delete next.favorites;
    return {before, after: list};
  });
}
