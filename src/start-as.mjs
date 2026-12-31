// Why: kyle은 평소 설정값으로 띄우되, 그날·그 일만 다른 모델을 쓰고 싶을 때 프리셋을 고치지 않고 띄울 때 고르고 싶다
// (슈퍼감독을 다른 모델로, "작업자는 X로", "검수는 A랑 B로"). 지금까지는 `--cmd "<명령 전체>"`를 손으로 써야 했고 등록·차단·계열
// 검사를 타지 않았다. `kadan start <역할> --profile <p> --as 실행기:모델[:강도]`는 등록된 모델을 한 옵션으로 고른다(2026-12-03 [kyle]).
//
// 규칙
// - 값은 하나만: `실행기:모델[:강도]`. 대체 후보 문법(runner-settings.mjs parseFallbackSpec)과 같은 읽기다.
// - 검사는 자리 저장과 같은 함수(checkChoice): 등록 밖 실행기·모델, 강도 오류, 막은 모델을 거절한다.
// - 명령은 설정값으로 띄울 때와 같은 함수(fillLaunchCommand)로 만든다 — 같은 값이면 글자까지 같다.
// - 만든 명령을 다시 읽어 대조한다. 카드를 보내는 쪽은 설정 값이 아니라 **시작 명령에서 읽은** 실행기·모델로 세션을 알아본다
//   (ai-identity.mjs). 틀이 모델을 명령에 싣지 않으면 등록된 모델이어도 그 세션은 카드를 못 받으므로 띄우기 전에 거절한다.
// - 시작 기록: launchSource "override" + overrideKind "as" + runnerChoice. launchSource에 새 값을 만들지 않는다 — 이 값을 읽는 곳
//   (비교 보고서·세션 출처 분류)이 값 목록을 고정해 두어, 새 값은 옛 화면에서 "귀속 불명"으로 보인다.
import {launchIdentityOf} from './ai-identity.mjs';
import {launchStart} from './lifecycle-tail.mjs';
import {rebuildResumeCommand} from './runner-table.mjs';
import {PROFILE_ROLES, checkChoice, fillLaunchCommand, findBlocked, launchFor, launchForHard, runnerChoices} from './runner-settings.mjs';

export const AS_KIND = 'as';
export const AS_PROFILES_MESSAGE = '--as는 --profile worker|reviewer|conductor|super에서만 쓴다';
// 이 시작 기록이 --as로 띄운(또는 그것을 이어 적은) 세션의 것인가.
export const isAsStart = start => start?.overrideKind === AS_KIND;
// 프로필 대응표는 자기 속성만 본다: 손상된 기록의 constructor·toString 같은 상속 속성 이름이 역할로 읽히지 않게 한다.
const roleOfProfile = profile => typeof profile === 'string' && Object.hasOwn(PROFILE_ROLES, profile) ? PROFILE_ROLES[profile] : null;
const shown = value => [value?.runner, value?.model, value?.effort ?? '강도 없음'].join(' · ');

// '실행기:모델[:강도]' 하나 → {runner, model, effort?}. 쉼표로 여러 개, 빈 칸, 남는 칸은 거절한다.
// 대체 후보 문법(parseFallbackSpec)과 같은 꼴이지만 빈 칸을 받지 않는다: 끝의 빈 강도 칸(`모델:`)도 문법 오류다 —
// 강도를 적으려다 빠뜨린 것을 강도 없는 지정으로 읽지 않는다.
export function parseAsSpec(text) {
  const shape = '--as에는 실행기:모델[:강도] 하나만 준다(예: --as codex:<모델>:high)';
  if (typeof text !== 'string' || !text.trim()) throw new Error(shape);
  if (text.includes(',')) throw new Error(`${shape} — 쉼표로 여러 개를 줄 수 없다: ${text}`);
  const fields = text.trim().split(':');
  if (fields.length < 2 || fields.length > 3 || fields.some(field => !field.trim() || field !== field.trim()))
    throw new Error(`${shape} — 빈 칸이나 남는 칸이 있다: ${text}`);
  const [runner, model, effort] = fields;
  return {runner, model, ...(effort ? {effort} : {})};
}

// 고른 값을 검사하고 실행 명령을 만든다. 반환 꼴은 설정값 기동(launchFor)과 같되 프리셋 칸이 없다.
export function launchAs(settings, profile, choice, options) {
  const role = roleOfProfile(profile);
  if (!role) throw new Error(AS_PROFILES_MESSAGE);
  if (!settings) throw new Error('실행 모델 설정이 없다 — kadan runners init 먼저');
  checkChoice(settings, role, choice, options);
  const cmd = fillLaunchCommand(settings, choice);
  const read = launchIdentityOf(cmd);
  if (!read.ok || read.harness !== choice.runner || read.model !== choice.model) {
    const got = read.ok ? `읽은 값 ${read.harness} · ${read.model}` : `읽지 못한 이유 ${read.reason}`;
    throw new Error(`--as 거절: 조립한 명령에서 고른 실행기·모델(${choice.runner} · ${choice.model})을 다시 읽지 못했다(${got}) — `
      + `실행기 표(runners.${choice.runner}.spawn)의 틀이 그 실행기·모델을 명령에 싣지 않으면 카드 발령이 이 세션을 알아보지 못한다`);
  }
  return {cmd, role, revision: settings.revision, runner: choice.runner, model: choice.model, ...(choice.effort ? {effort: choice.effort} : {})};
}

// 재시작·다시 열기·복원이 새 시작 기록에 이어 적는 칸. --as 세션은 아래 칸을 모두, 설정값·대체 후보로 뜬 작업자·검수자는 비교 군 정보만 잇는다.
// 다시 만든 명령(또는 이미 읽은 신원)의 실행기·모델이 runnerChoice와 같을 때만 잇는다: 모델이 바뀐 다시 띄우기에 표시가 남으면
// 발령 검사의 신원 대조(dispatch-runner-guard.mjs)가 그 세션을 거절한다. 설정값으로 바꾸는 재시작은 부르는 쪽이 이 함수를 쓰지 않는다.
// - overrideKind·runnerChoice: 발령 검사의 --as 갈래가 다시 띄운 뒤에도 먹는다.
// - launchSource·overrideReason: 발령 기록이 시작 기록의 값을 옮겨 적는다. 비면 보고서가 "귀속 불명"으로 뺀다.
// - reviewFor·프리셋 출처 칸: 검수가 어느 작업자의 것인지, 한도 안내가 어느 프리셋의 대체 후보를 볼지.
const CARRIED = ['settingsRevision', 'settingsCmd', 'overrideReason', 'reviewFor', 'presetSource', 'settingsPreset', 'presetWorkKey'];
// --as가 아닌 작업자·검수자(KDN-TODO-240): 어느 조합·어느 경로로 뜬 세션인지(비교 보고서 귀속)와 검수 대상(발령 때 계열 대조)만 잇는다.
// - 잇지 않는 칸: 비교 모드 예약(compareMode·pickId)과 대체 후보 번호(fallbackIndex). 발령 검사·한도 안내가 그 칸으로 다르게 움직인다.
// - 비서·감독은 잇지 않는다: 비서 복원은 설정값을 새로 적으므로(recovery.mjs) 옛 값이 덮으면 안 되고, 비교 군도 아니다.
const GROUP_CELLS = ['launchSource', 'runnerChoice', 'settingsRevision', 'settingsPreset', 'reviewFor'];
export function asCarryCells(start, relaunched) {
  const as = isAsStart(start);
  if (!start?.runnerChoice || (!as && !['worker', 'reviewer'].includes(start.roleProfile))) return {};
  const read = typeof relaunched === 'string' ? launchIdentityOf(relaunched) : relaunched;
  if (!read?.ok || read.harness !== start.runnerChoice.runner || read.model !== start.runnerChoice.model) return {};
  if (!as) return Object.fromEntries(GROUP_CELLS.filter(key => start[key] != null).map(key => [key, start[key]]));
  return {launchSource: 'override', overrideKind: AS_KIND, runnerChoice: start.runnerChoice,
    ...Object.fromEntries(CARRIED.filter(key => start[key] != null).map(key => [key, start[key]]))};
}

// 모델을 바꾸지 않고 다시 띄우기 전에(재시작·다시 열기·복원) --as 값을 지금 설정으로 다시 검사한다. --as 세션이 아니면 아무것도 하지 않는다.
// 띄운 뒤 그 모델을 막았거나 목록에서 뺐으면 던진다: 저장된 명령으로 막힌 모델이 다시 뜨지 않게 한다(첫 시작·발령과 같은 checkChoice).
// hint: 부르는 쪽이 줄 다음 행동 안내(설정값으로 다시 띄우는 명령).
export function assertAsRelaunchAllowed(settings, start, hint) {
  if (!isAsStart(start)) return;
  const refuse = why => { throw new Error(`직접 지정(--as) 값(${shown(start.runnerChoice)})으로 다시 띄울 수 없다 — ${why} — ${typeof hint === 'function' ? hint() : hint}`); };
  if (!settings) refuse('실행 모델 설정을 읽지 못해 다시 검사할 수 없다');
  const choice = start.runnerChoice;
  if (!choice || typeof choice.runner !== 'string' || typeof choice.model !== 'string') refuse('직접 지정 값(runnerChoice)이 시작 기록에 없다');
  const role = roleOfProfile(start.roleProfile);
  if (!role) refuse(`시작 기록의 프로필(${start.roleProfile ?? '없음'})로는 검사할 수 없다`);
  try { checkChoice(settings, role, choice); } catch (error) { refuse(error.message); }
}

// `--as … --resume <대화ID>`: 잠재움 기록에 실패한 --as 역할을 같은 대화로 다시 여는 길이다(commands/sleep.mjs recoverCommand, KDN-TODO-040).
// 이 역할이 직전에 같은 프로필·같은 값의 --as로 떴을 때만 받는다: 직접 고른 표시와 검수 대상을 그 시작 기록에서 이어 적기 때문이다.
// 값이 지금도 쓸 수 있는지(등록·강도·차단)는 부르는 쪽이 launchAs로 먼저 본다. entries는 원장 전체다.
export function resumeAs({settings, entries, session, profile, choice, conversation}) {
  const previous = launchStart(entries.filter(entry => entry?.session === session));
  const same = isAsStart(previous) && previous.roleProfile === profile
    && ['runner', 'model', 'effort'].every(key => (previous.runnerChoice?.[key] ?? null) === (choice[key] ?? null));
  if (!same) throw new Error(`--resume 거절: 이 역할의 직전 시작 기록이 같은 프로필·같은 값의 --as(${shown(choice)})가 아니다 — 다른 방식으로 뜬 대화는 이 명령으로 잇지 않는다`);
  const cmd = rebuildResumeCommand(settings, choice.runner, previous.cmd, conversation);
  const cells = asCarryCells(previous, cmd);
  if (!Object.keys(cells).length) throw new Error(`--resume 거절: 다시 만든 명령의 실행기·모델이 --as 값(${shown(choice)})과 다르다`);
  return {cmd, cells};
}

// 설정값(실행기·모델)을 지금 쓸 수 있는가: 정책 차단과 모델 목록만 본다(강도는 보지 않는다 — 설정에 강도가 없으면 옛 강도를 두는 규칙이 있다).
// 쓸 수 있으면 null, 아니면 이유 글. launch는 launchFor·launchForHard의 반환(role·runner·model)이다.
export function settingsValueProblem(settings, launch) {
  const blocked = findBlocked(settings, launch.role, launch.model);
  if (blocked) return `정책으로 막은 모델: ${launch.model} — ${blocked.reason}`;
  let models;
  try { models = runnerChoices(settings, launch.runner); } catch (error) { return `${launch.runner}의 모델 목록을 읽지 못했다(${error.message})`; }
  return models.has(launch.model) ? null : `${launch.model}은(는) ${launch.runner}의 모델 목록에 없다`;
}

// 막힌 --as 세션에 "설정값으로 새로 띄우세요"를 안내하기 전에 그 설정값이 실제로 쓸 수 있는지 본다(다시 열기·복원·서버 손실 복원의 안내).
// 설정값도 막혔거나 없으면 그 길을 권하지 않고 설정을 바꾸라고 알린다. otherwise: 설정값이 멀쩡할 때의 안내.
export function settingsFallbackHint(settings, start, otherwise) {
  // 설정을 읽지 못했으면 설정값이 있는지도 알 수 없다: 없는 값을 정하라고 하지 않고 설정부터 고치라고 알린다.
  if (!settings) return '실행 모델 설정을 읽을 수 있게 고친 뒤 새로 띄우세요';
  try {
    const profile = start.roleProfile;
    // 모르는 프로필이면 설정값을 찾지 않고 입력값(글자가 아니거나 비면 "역할")으로 안내한다.
    const role = roleOfProfile(profile);
    const preset = start.presetSource && start.settingsPreset && Object.hasOwn(settings?.presets ?? {}, start.settingsPreset) ? start.settingsPreset : undefined;
    const launch = role ? (start.difficulty === 'hard' && role === 'worker' ? launchForHard(settings, preset) : null) ?? launchFor(settings, profile, preset) : null;
    if (!launch) {
      const name = role ?? (typeof profile === 'string' && profile ? profile : '역할');
      return `그 역할의 설정값도 없습니다 — 실행 모델 설정에서 ${name} 값을 정한 뒤 새로 띄우세요`;
    }
    const problem = settingsValueProblem(settings, launch);
    return problem ? `설정값 모델도 막혀 있습니다 — 실행 모델 설정을 바꾸세요(${problem})` : otherwise;
  } catch { return otherwise; }
}

// 서버 손실 복원이 부른 start가 "직접 지정(--as) 모델이 막혀 띄우지 않았다"를 부모(복원 실행부)에 알리는 기계가 읽는 한 줄.
// 부모는 이 줄로만 "모델 막힘"을 분류한다: 종료 코드나 그 뒤에 다시 읽은 설정으로 원인을 추정하지 않는다(자식이 본 그때의 설정이
// 판정의 근거다). 쓰는 쪽(commands/start.mjs)은 표준 오류에 한 줄로 내고, 읽는 쪽(server-restore-runtime.mjs)은 줄 머리가 표지인
// 줄만 읽는다. 깨진 줄·모르는 사유 코드는 신호가 아니다.
export const AS_MODEL_BLOCKED = 'as-model-blocked';
const REFUSAL_MARK = 'KADAN_RESTORE_REFUSAL ';
export const asRestoreRefusalLine = reason => `${REFUSAL_MARK}${JSON.stringify({code: AS_MODEL_BLOCKED, reason: String(reason)})}`;
export function readAsRestoreRefusal(stderr) {
  if (typeof stderr !== 'string') return null;
  for (const line of stderr.split('\n').reverse()) {
    if (!line.startsWith(REFUSAL_MARK)) continue;
    try {
      const told = JSON.parse(line.slice(REFUSAL_MARK.length));
      if (told?.code === AS_MODEL_BLOCKED && typeof told.reason === 'string') return {code: told.code, reason: told.reason};
    } catch { /* 깨진 줄은 신호가 아니다 */ }
  }
  return null;
}
