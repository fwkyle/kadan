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
import {PROFILE_ROLES, checkChoice, fillLaunchCommand, parseFallbackSpec} from './runner-settings.mjs';

export const AS_KIND = 'as';
export const AS_PROFILES_MESSAGE = '--as는 --profile worker|reviewer|conductor|super에서만 쓴다';
// 이 시작 기록이 --as로 띄운(또는 그것을 이어 적은) 세션의 것인가.
export const isAsStart = start => start?.overrideKind === AS_KIND;
export const shownChoice = value => [value?.runner, value?.model, value?.effort ?? '강도 없음'].join(' · ');

// '실행기:모델[:강도]' 하나 → {runner, model, effort?}. 쉼표로 여러 개, 빈 칸, 남는 칸은 거절한다.
export function parseAsSpec(text) {
  const shape = '--as에는 실행기:모델[:강도] 하나만 준다(예: --as codex:<모델>:high)';
  if (typeof text !== 'string' || !text.trim()) throw new Error(shape);
  const parts = text.split(',').map(part => part.trim());
  if (parts.length !== 1) throw new Error(`${shape} — 쉼표로 여러 개를 줄 수 없다: ${text}`);
  let items;
  try { items = parseFallbackSpec(parts[0]); } catch { throw new Error(`${shape} — 받은 값: ${text}`); }
  if (items.length !== 1) throw new Error(`${shape} — 받은 값: ${text}`);
  return items[0];
}

// 고른 값을 검사하고 실행 명령을 만든다. 반환 꼴은 설정값 기동(launchFor)과 같되 프리셋 칸이 없다.
export function launchAs(settings, profile, choice, options) {
  const role = PROFILE_ROLES[profile];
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

// 재시작·다시 열기·복원이 새 시작 기록에 이어 적는 칸. --as 세션이 아니면 아무것도 더하지 않는다.
// 다시 만든 명령(또는 이미 읽은 신원)의 실행기·모델이 runnerChoice와 같을 때만 잇는다: 모델이 바뀐 다시 띄우기에 표시가 남으면
// 발령 검사의 신원 대조(dispatch-runner-guard.mjs)가 그 세션을 거절한다. 설정값으로 바꾸는 재시작은 부르는 쪽이 이 함수를 쓰지 않는다.
// - overrideKind·runnerChoice: 발령 검사의 --as 갈래가 다시 띄운 뒤에도 먹는다.
// - launchSource·overrideReason: 발령 기록이 시작 기록의 값을 옮겨 적는다. 비면 보고서가 "귀속 불명"으로 뺀다.
// - reviewFor·프리셋 출처 칸: 검수가 어느 작업자의 것인지, 한도 안내가 어느 프리셋의 대체 후보를 볼지.
const CARRIED = ['settingsRevision', 'settingsCmd', 'overrideReason', 'reviewFor', 'presetSource', 'settingsPreset', 'presetWorkKey'];
export function asCarryCells(start, relaunched) {
  if (!isAsStart(start) || !start.runnerChoice) return {};
  const read = typeof relaunched === 'string' ? launchIdentityOf(relaunched) : relaunched;
  if (!read?.ok || read.harness !== start.runnerChoice.runner || read.model !== start.runnerChoice.model) return {};
  return {launchSource: 'override', overrideKind: AS_KIND, runnerChoice: start.runnerChoice,
    ...Object.fromEntries(CARRIED.filter(key => start[key] != null).map(key => [key, start[key]]))};
}
