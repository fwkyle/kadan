// Why: 슈퍼감독·감시 AI·시니어·설명 AI·비서 다섯 자리는 업무마다 바뀌는 값이 아니라 이 기계의 값이라, 설정 파일에서 프리셋 밖
// "기계 공통"(machine 칸)으로 옮긴다(2026-12-03 [kyle] 승인, 서버는 src/runner-slots.mjs). 화면이 이 칸을 모르면 이주 뒤에 프리셋에
// 남은 옛 값을 보이고, 아홉 자리 한 벌을 프리셋 저장으로 보내 서버에 거절당한다("화면을 새로 고치세요").
// 이 파일은 화면의 데이터 층이 쓰는 판정 한곳이다: 자리 값이 어디 사는가, 프리셋 저장 요청에 무엇을 싣는가, 기계 공통 저장 요청은 어떤 모양인가.
//
// 규칙 하나(서버와 같다): 설정에 machine 칸이 **있으면** 다섯 자리와 그 대체 후보는 machine에서 읽고 쓰고, **없으면** 지금처럼 활성 프리셋이다.
// - 가르는 기준은 "그 자리에 값이 있는가"가 아니라 "machine 칸이 있는가"다. machine에서 비운 자리가 프리셋에 남은 옛 값으로 되살아나지 않는다.
// - machine 칸이 없는 설정(지금 운영)에서는 이 파일의 함수가 모두 지금까지의 식(settings.presets[활성])과 같은 값을 낸다.
// - 보이는 배치·문구·저장 단추는 이 파일과 무관하다. 기계 공통 저장 요청을 만드는 함수는 있지만 화면에 연결하지 않았다(저장 흐름은 다음 단계).
// 다른 화면 모듈을 불러오지 않는다(preset-draft·runner-draft·revert가 이 파일을 쓴다).
import type { Choice, Settings } from './pages/Runners';

export const MACHINE_ROLES = ['super', 'watch', 'senior', 'explain', 'secretary'];
// 대체 후보 목록이 있는 기계 공통 자리. 시니어·비서는 대체 후보가 없다.
export const MACHINE_FALLBACK_ROLES = ['super', 'watch', 'explain'];
// 기계 공통 자리 가운데 비울 수 있는 자리(서버 OPTIONAL_ROLES와 겹치는 것). 나머지는 서버가 비우기를 거절한다.
const CLEARABLE = ['secretary'];
export const MACHINE_SAVE_PATH = '/runners/machine-save';
// 서버가 machine에 쓰고 옛 화면의 다섯 자리 저장을 거절하는 단계(src/runner-slots.mjs RUNNER_SLOTS_LEVEL). 대시보드 요약 응답의
// runtime.runnerSlots가 이 값 이상일 때만 기계 공통 저장 주소를 부른다: 옛 코드로 떠 있는 대시보드는 그 주소를 모르면서 200을 줄 수 있다.
export const MACHINE_WRITE_LEVEL = 2;

// 자리 값이 담긴 한 벌(프리셋이나 machine 칸의 공통 모양). 화면 타입(Settings)과 변경안 일부만 든 값(runner-draft의 Part)이 함께 맞는다.
type SlotSet = { roles: Record<string, unknown>; fallback?: Record<string, unknown[]> };
type Shape = { activePreset: string; presets: Record<string, SlotSet>; machine?: SlotSet | null };

// machine 칸이 있는가(값이 참인지가 아니라 칸의 유무).
export const hasMachine = (settings: { machine?: unknown }) => settings.machine !== undefined && settings.machine !== null;
// 이 자리가 지금 설정에서 기계 공통에 사는가.
export const isMachineRole = (settings: { machine?: unknown }, role: string) => hasMachine(settings) && MACHINE_ROLES.includes(role);

// 자리 값이 사는 한 벌. 기계 공통 자리(machine 칸이 있을 때)는 machine, 그 밖은 활성 프리셋. 읽기와 변경안 쓰기가 같이 쓴다.
export function slotHome(settings: Shape, role: string): SlotSet | undefined {
  return isMachineRole(settings, role) ? (settings.machine ?? undefined) : settings.presets[settings.activePreset];
}
// 자리의 값(roles[자리]).
export const slotValue = (settings: Shape, role: string): unknown => slotHome(settings, role)?.roles[role];
// 자리의 목록. 시니어는 대체 후보가 아니라 등록 목록(최대 2명)이 roles.senior에 있다. 그 밖은 대체 후보 목록이다.
export function slotList(settings: Shape, role: string): unknown[] {
  const home = slotHome(settings, role);
  if (role === 'senior') {
    const value = home?.roles.senior;
    return Array.isArray(value) ? value : value ? [value] : [];
  }
  return home?.fallback?.[role] ?? [];
}

// (제네릭 화살표 함수로 쓰지 않는다: 화면 그리기 시험이 이 파일을 JSX가 켜진 채로 옮겨 적어 `<T>`를 태그로 읽는다.)
function others<T>(source: Record<string, T> | undefined): Record<string, T> {
  return Object.fromEntries(Object.entries(source ?? {}).filter(([role]) => !MACHINE_ROLES.includes(role)));
}
function pick<T>(source: Record<string, T> | undefined, names: string[]): Record<string, T> {
  return Object.fromEntries(names.filter(name => source?.[name] != null).map(name => [name, (source as Record<string, T>)[name]]));
}

// 프리셋 한 벌에서 기계 공통 자리(값·대체 후보)를 뺀 것. 서버가 프리셋 저장으로 남기는 꼴과 같게 만든다:
// 빈 대체 후보 목록은 싣지 않고(서버가 빈 목록을 저장하지 않는다) fallback 칸은 비어 있어도 둔다(서버가 빈 칸으로 저장한다).
// 저장 요청과 프리셋 지문이 이 꼴을 같이 쓰므로, 저장 직후 변경안의 지문이 서버 설정의 지문과 같다(거짓 충돌 없음).
// 서버는 machine 칸이 있는 파일에서 다섯 자리의 키가 든 프리셋 저장을 값이 비어 있어도 거절한다.
export function presetSlots(preset: Settings['presets'][string]): Settings['presets'][string] {
  const { fallback: _fallback, ...rest } = preset;
  const fallback = Object.fromEntries(Object.entries(others(preset.fallback)).filter(([, list]) => list.length > 0));
  return { ...rest, roles: others(preset.roles), fallback };
}

// 편집 칸에 넘기는 한 벌: 아홉 자리가 활성 프리셋 하나에 풀린 모양(다섯 자리는 machine 값, 네 자리는 프리셋 값)이고 machine 칸이 없다.
// 활성 프리셋을 직접 읽는 편집 칸(RunnerForm)이 손대지 않고 맞는 값을 보게 한다. 읽기 전용 한 방향이다: 이 모양을 변경안이나
// 저장 요청으로 되돌리지 않는다(다섯 자리가 프리셋에 실린다). machine 칸이 없으므로 두 번 적용해도 같고, 없는 설정은 받은 그대로다.
export function flatView(settings: Settings): Settings {
  if (!hasMachine(settings)) return settings;
  const { machine, ...rest } = settings;
  const { fallback: _fallback, ...preset } = settings.presets[settings.activePreset];
  const fallback = { ...others(settings.presets[settings.activePreset].fallback), ...pick(machine?.fallback, MACHINE_FALLBACK_ROLES) };
  return { ...rest, presets: { ...settings.presets, [settings.activePreset]: {
    ...preset, roles: { ...others(preset.roles), ...pick(machine?.roles, MACHINE_ROLES) }, ...(Object.keys(fallback).length ? { fallback } : {}),
  } } };
}

// 기계 공통 쪽 변경안의 지문. 프리셋 지문(presetStamp)과 따로 둔다: 기존 저장(프리셋 저장)이 기계 공통 변경을 "저장했다"고 덮지 않고,
// 설정을 다시 읽을 때 기계 공통 쪽 변경안이 조용히 사라지지 않게 하려는 것이다. machine 칸이 없으면 늘 빈 글이다.
export const machineStamp = (settings: Settings) =>
  hasMachine(settings) ? JSON.stringify({ roles: settings.machine?.roles ?? {}, fallback: settings.machine?.fallback ?? {} }) : '';

// 설정을 다시 읽었을 때 변경안이 새 버전을 이어 써도 되는가. 변경안이 고치는 부분이 서버에서 그대로일 때만이다:
// 프리셋 쪽 지문이 같아야 하고(presetSame — 부르는 쪽이 견준다), 기계 공통 쪽 변경안이 있으면(machineDirty) 서버의 machine도
// 변경안의 기준(machineBase)과 같아야 한다. 기계 공통을 고치는 중에 서버의 machine이 남의 손으로 바뀌었는데 버전만 올리면,
// 기계 공통 저장이 서버의 버전 충돌 확인을 지나 남의 변경을 덮는다.
// 기계 공통 변경안이 없으면(프리셋 쪽만 고치는 중) 서버의 machine이 바뀌어도 지금처럼 이어 쓴다 — 프리셋 저장은 machine을
// 건드리지 않는다. machine 칸이 없는 설정은 기계 공통 변경안이 생기지 않으므로 지금과 같다.
export const mayFollow = (settings: Settings, presetSame: boolean, machineBase: string, machineDirty: boolean) =>
  presetSame && (!machineDirty || machineStamp(settings) === machineBase);

// 저장된 설정과 변경안이 다른 줄을 프리셋 쪽(네 자리)과 기계 공통 쪽(다섯 자리)으로 나눈다. 줄의 다름은 값이나 목록이 다른 것이다.
export function splitChanged(saved: Shape, draft: Shape, roles: string[]): { preset: string[]; machine: string[] } {
  const part = (settings: Shape, role: string) => JSON.stringify([slotValue(settings, role) ?? null, slotList(settings, role)]);
  const changed = roles.filter(role => part(saved, role) !== part(draft, role));
  return { preset: changed.filter(role => !isMachineRole(saved, role)), machine: changed.filter(role => isMachineRole(saved, role)) };
}

// 비교 모드가 이 줄의 편집을 잠그는가. machine 칸이 있으면 기계 공통 자리는 잠기지 않는다(서버도 기계 공통 쓰기에 비교 잠금을 걸지
// 않는다). machine 칸이 없으면 다섯 자리도 프리셋 안에 있으므로 지금처럼 모든 줄이 잠긴다.
export const compareLocksRole = (settings: Settings, role: string) =>
  Boolean(settings.compare?.enabled && settings.compare.presets.includes(settings.activePreset)) && !isMachineRole(settings, role);

export type MachineSave =
  | { ok: true; path: string; fields: { value: string; revision: string; reason: string } }
  | { ok: false; code: 'server-too-old' | 'no-machine' }
  | { ok: false; code: 'cannot-clear'; roles: string[] };

// 기계 공통 저장 요청(POST /runners/machine-save)의 본문을 만든다. 화면의 단추·저장 줄에는 아직 연결하지 않았다.
// 본문은 지금 machine 값에 기계 공통 쪽 변경안을 얹은 roles·fallback 한 벌이다(machine의 다른 칸은 서버가 그대로 둔다).
// 고치지 않은 자리도 지금 값 그대로 싣는다: 서버는 비울 수 없는 자리(슈퍼감독·감시 AI·시니어·설명 AI)가 빠진 한 벌을 거절한다.
// 만들지 않는 경우는 이유를 코드로 돌려준다(보이는 문구는 저장 흐름을 붙일 때 정한다).
//  - server-too-old: 대시보드 요약 응답의 runtime.runnerSlots가 2 미만이거나 숫자 단계가 아니다(옛 서버는 이 주소에 200을 줄 수 있다).
//  - no-machine: 저장된 설정이나 변경안에 machine 칸이 없다(아직 나누지 않음).
//  - cannot-clear: 변경안이 지금 값이 있는 비울 수 없는 자리를 잃었다.
export function machineSaveFields(draft: Settings, saved: Settings, reason: string, runnerSlots: unknown): MachineSave {
  if (!(typeof runnerSlots === 'number' && Number.isInteger(runnerSlots) && runnerSlots >= MACHINE_WRITE_LEVEL))
    return { ok: false, code: 'server-too-old' };
  if (!hasMachine(draft) || !hasMachine(saved)) return { ok: false, code: 'no-machine' };
  // 빈 목록(시니어를 0명으로 지운 변경안)은 값 없음이다: 서버는 빈 시니어 목록을 거절하고, 지금 값이 있던 자리면 비우기다.
  const empty = (value: unknown) => value == null || (Array.isArray(value) && !value.length);
  const roles = Object.fromEntries(Object.entries(pick(draft.machine?.roles, MACHINE_ROLES)).filter(([, value]) => !empty(value)));
  const lost = MACHINE_ROLES.filter(role => !CLEARABLE.includes(role) && !empty(saved.machine?.roles[role]) && empty(roles[role]));
  if (lost.length) return { ok: false, code: 'cannot-clear', roles: lost };
  const lists: Record<string, Choice[]> = draft.machine?.fallback ?? {};
  const fallback = Object.fromEntries(MACHINE_FALLBACK_ROLES.filter(role => lists[role]?.length).map(role => [role, lists[role]]));
  return { ok: true, path: MACHINE_SAVE_PATH, fields: { value: JSON.stringify({ roles, fallback }), revision: String(draft.revision), reason } };
}
