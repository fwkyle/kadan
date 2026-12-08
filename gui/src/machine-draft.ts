// Why: 슈퍼감독·감시 AI·시니어·설명 AI·비서 다섯 자리는 업무마다 바뀌는 값이 아니라 이 기계의 값이라, 설정 파일에서 프리셋 밖
// "기계 공통"(machine 칸)으로 옮긴다(2026-12-03 [kyle] 승인, 서버는 src/runner-slots.mjs). 화면이 이 칸을 모르면 이주 뒤에 프리셋에
// 남은 옛 값을 보이고, 아홉 자리 한 벌을 프리셋 저장으로 보내 서버에 거절당한다("화면을 새로 고치세요").
// 이 파일은 화면의 데이터 층이 쓰는 판정 한곳이다: 자리 값이 어디 사는가, 프리셋 저장 요청에 무엇을 싣는가, 기계 공통 저장 요청은 어떤 모양인가.
//
// 규칙 하나(서버와 같다): 설정에 machine 칸이 **있으면** 다섯 자리와 그 대체 후보는 machine에서 읽고 쓰고, **없으면** 지금처럼 활성 프리셋이다.
// - 가르는 기준은 "그 자리에 값이 있는가"가 아니라 "machine 칸이 있는가"다. machine에서 비운 자리가 프리셋에 남은 옛 값으로 되살아나지 않는다.
// - machine 칸이 없는 설정(지금 운영)에서는 이 파일의 함수가 모두 지금까지의 식(settings.presets[활성])과 같은 값을 낸다.
// - 화면은 표 둘이다(PR 3b): 위 표 = 다섯 자리, 아래 표 = 보고 있는 프리셋의 네 자리. 표마다 변경안·지문·저장 요청이 따로다(파일 아래쪽 "표 단위").
//   아래 표가 보는 프리셋은 활성 프리셋이 아닐 수 있다(viewPreset). machine 칸이 없으면 위 표가 사는 곳은 활성 프리셋의 다섯 자리다.
// 다른 화면 모듈의 값을 불러오지 않는다(preset-draft·runner-draft·revert가 이 파일을 쓴다). 타입만 받는다.
import type { Choice, Settings } from './pages/Runners';
import type { SettingsEvent } from './revert.ts';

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
// viewPreset: 아래 표가 보고 있는 프리셋(화면 전용 칸, 저장 요청에 싣지 않는다). 없으면 활성 프리셋이다.
type Shape = { activePreset: string; viewPreset?: string; presets: Record<string, SlotSet>; machine?: SlotSet | null };

// machine 칸이 있는가(값이 참인지가 아니라 칸의 유무).
export const hasMachine = (settings: { machine?: unknown }) => settings.machine !== undefined && settings.machine !== null;
// 이 자리가 지금 설정에서 기계 공통에 사는가.
export const isMachineRole = (settings: { machine?: unknown }, role: string) => hasMachine(settings) && MACHINE_ROLES.includes(role);

// 자리 값이 사는 한 벌. 읽기와 변경안 쓰기가 같이 쓴다.
// - 다섯 자리: machine 칸이 있으면 machine, 없으면 활성 프리셋(보고 있는 프리셋이 아니다 — 띄울 때 쓰이는 값은 활성 프리셋의 것이다).
// - 네 자리: 보고 있는 프리셋(viewPreset). 따로 고르지 않았으면 활성 프리셋이라 지금까지와 같다.
export function slotHome(settings: Shape, role: string): SlotSet | undefined {
  if (isMachineRole(settings, role)) return settings.machine ?? undefined;
  const view = settings.viewPreset ?? settings.activePreset;
  return settings.presets[MACHINE_ROLES.includes(role) ? settings.activePreset : view];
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

// 편집 칸에 넘기는 한 벌: 아홉 자리가 활성 프리셋 하나에 풀린 모양(다섯 자리는 machine 또는 활성 프리셋 값, 네 자리는 보고 있는
// 프리셋 값)이고 machine·viewPreset 칸이 없다. 활성 프리셋을 직접 읽는 편집 칸(RunnerForm)이 손대지 않고 맞는 값을 보게 한다.
// 읽기 전용 한 방향이다: 이 모양을 변경안이나 저장 요청으로 되돌리지 않는다(다섯 자리가 프리셋에 실린다). 두 번 적용해도 같고,
// machine 칸이 없고 활성 프리셋을 보는 설정은 받은 그대로다.
export function flatView(settings: Settings): Settings {
  const view = settings.viewPreset ?? settings.activePreset;
  if (!hasMachine(settings) && view === settings.activePreset) return settings;
  const { machine, viewPreset: _view, ...rest } = settings;
  const upper = machine ?? settings.presets[settings.activePreset], lower = settings.presets[view];
  const { fallback: _fallback, ...preset } = lower;
  const fallback = { ...others(lower.fallback), ...pick(upper.fallback, MACHINE_FALLBACK_ROLES) };
  return { ...rest, presets: { ...settings.presets, [settings.activePreset]: {
    ...preset, roles: { ...others(preset.roles), ...pick(upper.roles, MACHINE_ROLES) },
    ...(Object.keys(fallback).length ? { fallback } : {}),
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
// (PR 3b부터 편집기는 이 함수 대신 아래 "표 단위" 판정(tableStatus)을 쓴다: 변경안 하나에 버전 하나를 두지 않고 표마다 자기 자리만 견준다.)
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

// 기계 공통 저장 요청(POST /runners/machine-save)의 본문을 만든다. 화면의 위 표 저장 줄이 tableSave를 거쳐 쓴다.
// 본문은 지금 machine 값에 기계 공통 쪽 변경안을 얹은 roles·fallback 한 벌이다(machine의 다른 칸은 서버가 그대로 둔다).
// 고치지 않은 자리도 지금 값 그대로 싣는다: 서버는 비울 수 없는 자리(슈퍼감독·감시 AI·시니어·설명 AI)가 빠진 한 벌을 거절한다.
// 만들지 않는 경우는 이유를 코드로 돌려준다(보이는 문구는 편집기가 정한다).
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

// ── 표 단위(PR 3b, 2026-12-04 [kyle] 시안 2B): 저장 줄·변경안·지문·"새 버전 따라가기"는 machine 유무와 무관하게 표 단위다.
// 위 표 = 다섯 자리(machine 칸이 있으면 machine, 없으면 활성 프리셋의 다섯 자리), 아래 표 = 보고 있는 프리셋의 네 자리.
// 변경안은 표마다 "자기 자리를 고친 한 벌"만 들고, 화면이 쓰는 설정 한 벌은 그릴 때마다 최신 서버 설정에 얹어 만든다(screenSettings).
// 그래서 손대지 않은 표는 늘 새 서버 값을 보이고(변경안에 남의 자리나 activePreset을 복사해 두지 않는다), 고치던 표는 자기 자리가
// 서버에서 그대로인 동안 새 버전을 이어 쓰며, 자기 자리가 바뀌었을 때만 그 표가 충돌이다. 두 표가 같은 프리셋에 쓰더라도
// (machine 없는 설정에서 활성 프리셋을 볼 때) 각 표는 자기 자리만 견주고 자기 자리만 보낸다.
type Home = Settings['presets'][string];
export type TableKind = 'machine' | 'preset';
// home: 이 표의 자리를 고친 한 벌(다른 자리는 쓰지 않는다). base: 고치기 시작할 때 서버의 자기 자리 지문.
// held: 방금 저장한 응답의 버전 — 설정을 그 버전까지 다시 읽기 전에는 저장한 값을 계속 보인다. on: home을 꺼낸 곳(프리셋 이름 —
// 아래 표는 since 버전에서 그 프리셋의 이름이다. 이 화면이 이름을 바꾸면 since와 함께 새 이름으로 옮긴다).
// reverts: '최근 변경'의 되돌리기로 이 표에 채운 사건(저장 이유의 기본 문구, 비교 중 저장 막기).
// since: 이 변경안이 보던 프리셋이 그대로라고 확인한 마지막 설정 버전(처음에는 고치기 시작할 때 읽은 버전 — 아래 followView).
export type TableDraft = {
  home: Home; base: string; held?: number; on: string; since: number; reverts: SettingsEvent[];
};
// floor: 이 화면이 한 쓰기(저장·모델 등록)의 응답으로 아는 가장 높은 설정 버전.
export type Edit = { machine: TableDraft | null; preset: TableDraft | null; floor: number };
export const NO_EDIT: Edit = { machine: null, preset: null, floor: 0 };
// 아래 표가 보려는 프리셋. null이면 활성 프리셋을 따라간다.
// to: 이 화면이 보낸 이름 바꾸기의 새 이름 — 요청을 보내기 전에 적고 응답이 오면 지운다(아래 renameSent).
// was·at: 같은 화면에서 이름을 바꾸기 전의 이름과, 그 이름 바꾸기 응답의 설정 버전(아래 resolveView).
export type View = { name: string; to?: string; was?: string; at?: number } | null;
export const PRESET_SAVE_PATH = '/runners/preset-save';
const KINDS: TableKind[] = ['machine', 'preset'];

export const tableOf = (role: string): TableKind => (MACHINE_ROLES.includes(role) ? 'machine' : 'preset');
const owns = (kind: TableKind) => (role: string) => tableOf(role) === kind;

// 볼 프리셋의 이름을 정한다. 고른 이름이 설정에 없으면: 이름 바꾸기 직후(아직 옛 설정)는 옛 이름을, 그 밖에는 사라진 것이라
// 활성 프리셋을 보고 lost로 알린다(화면이 활성 프리셋 보기로 돌아가고 그 프리셋의 변경안을 버린다).
// 옛 이름은 이름 바꾸기 응답의 버전(at)보다 **옛 설정에서만** 쓴다. 그 버전부터의 설정에 새 이름이 없으면 이름을 바꾼 프리셋이
// 지워진 것이고, 그때 설정에 있는 옛 이름은 그 뒤에 새로 만든 다른 프리셋이다 — 그 프리셋으로 돌아가면 지워진 프리셋의 변경안이
// 값이 같다는 이유로 충돌 없이 남의 프리셋에 저장된다(2026-12-04 검수 197fe363-1). 버전을 모르는 옛 이름은 쓰지 않는다.
// 이름 바꾸기 요청을 보냈고 응답이 아직이면(to): 옛 이름이 있으면 옛 이름을, 옛 이름이 없고 새 이름이 있으면 새 이름을 본다 —
// 응답보다 조회가 먼저 새 설정을 읽은 것이지 사라진 것이 아니다(2026-12-08 검수 9d780578-2).
// 브라우저를 새로 고치면 null(활성 프리셋)부터 시작한다.
// 이 함수는 이름의 유무만 본다. 아래 표에 변경안이 있을 때의 판정은 최근 변경까지 보는 followView가 한다.
export function resolveView(settings: Settings, view: View): { name: string; lost: boolean } {
  if (!view) return { name: settings.activePreset, lost: false };
  if (settings.presets[view.name]) return { name: view.name, lost: false };
  if (view.to && settings.presets[view.to]) return { name: view.to, lost: false };
  const stale = settings.revision < (view.at ?? 0);
  if (view.was && stale && settings.presets[view.was]) return { name: view.was, lost: false };
  return { name: settings.activePreset, lost: true };
}

// 같은 화면의 프리셋 관리에서 보던 프리셋의 이름을 바꾼다. 요청을 **보내기 전에** 적어 둔다(renameSent): 서버가 처리한 뒤 응답보다
// 주기 조회가 먼저 새 이름을 읽어도 새 이름을 따라간다. 응답이 오면 그 버전과 함께 확정하고(renameDone), 실패하면 옛 이름 보기로
// 되돌린다(renameFailed). 그 사이 보기가 다른 것으로 바뀌었으면(사라져 활성 프리셋으로 돌아감 등) 건드리지 않는다 — 늦게 온 응답이
// 버린 보기를 되살리지 않는다.
export const renameSent = (view: View, from: string, to: string): View =>
  (view?.name === from ? { name: from, to } : view);
const sent = (view: View, from: string, to: string) => view !== null && view.name === from && view.to === to;
export const renameDone = (view: View, from: string, to: string, revision: number): View =>
  (sent(view, from, to) ? { name: to, was: from, at: revision } : view);
export const renameFailed = (view: View, from: string, to: string): View =>
  (sent(view, from, to) ? { name: from } : view);

// 볼 프리셋의 판정 한 번: 이름(name), 사라졌는가(lost), 모르는가(unsure). 편집기가 그릴 때마다 부른다.
// 아래 표에 변경안이 있으면 이름의 유무만으로는 모자란다. 조회 사이에 보던 프리셋이 지워지고 같은 이름·같은 값으로 다시 생기면
// 이름도 지문도 그대로라, 지워진 프리셋의 변경안이 새 프리셋에 저장된다(2026-12-08 검수 9d780578-1). 그래서 설정과 함께 받는
// 최근 변경(history — 사건마다 revision·action·preset)을, 변경안이 확인한 버전(since) 다음부터 지금 읽은 버전까지 버전 순으로
// 걸으며 보던 프리셋의 이름을 따라간다. 걷기는 변경안이 그 버전에서 보던 이름(on)에서 시작한다 — 보기 상태가 아니라 변경안이
// 자기 프리셋의 이름을 든다. 그래서 응답을 기다리는 사이에 새 이름을 읽고 나서 고친 변경안도 새 이름에서 시작한다.
//  - 그 이름의 삭제(preset-remove)나, 이 화면이 보내지 않은 이름 바꾸기(preset-rename)로 이름이 떠났으면 사라진 것이다(lost):
//    화면은 지워졌을 때와 똑같이 활성 프리셋 보기로 돌아가고 그 변경안·되돌리기 이력을 버린다.
//  - 이 화면이 보낸 이름 바꾸기(응답 전: 새 이름이 to와 같다 / 응답 뒤: 버전이 at과 같다)를 만나면 새 이름으로 넘어가 계속 걷는다.
//    볼 이름은 이렇게 따라간 이름이다 — 옛 이름이 그 뒤에 다른 프리셋으로 다시 생겨도 그쪽을 보지 않는다(197fe363-1).
//  - 최근 변경이 그 구간의 버전을 다 덮지 못하면(최근 10건 밖이거나 사건이 아직 안 적힘) 삭제 여부를 모른다(unsure): 버리지 않고
//    그 표의 저장을 충돌과 같은 길로 막는다(tableStatus). 이름의 유무로 이미 사라진 것이면 사라진 것이다.
// 사건의 순서는 가정하지 않는다(버전으로 줄 세운다). 정수 버전이 없는 사건은 세지 않는다.
// 보기를 고르지 않았으면(null — 활성 프리셋을 따라간다) 이름의 유무만 본다. 아래 표에 변경안이 없을 때도 그렇지만, 응답을 기다리는
// 이 화면의 이름 바꾸기가 최근 변경에 있고 새 이름이 설정에 있으면 새 이름을 본다(옛 이름이 다른 프리셋으로 다시 생겼어도).
// moved: 응답을 기다리던 이 화면의 이름 바꾸기를 최근 변경에서 봤다(그 사건의 버전). 화면은 응답을 받은 것과 똑같이 보기를 확정한다
// (renameDone) — 변경안이 없어진 뒤에도 보기 상태가 새 이름을 가리키게 한다.
export type Seen = { name: string; lost: boolean; unsure: boolean; moved?: number };
export function followView(settings: Settings, view: View, edit: Edit, history: SettingsEvent[]): Seen {
  const plain = resolveView(settings, view), draft = edit.preset;
  if (!view) return { ...plain, unsure: false };
  if (!draft) {
    if (view.to === undefined || !settings.presets[view.to]) return { ...plain, unsure: false };
    let done: number | undefined;
    for (const event of history) {
      const at = event.revision;
      const sentHere = event.action === 'preset-rename' && event.before === view.name && event.after === view.to;
      if (sentHere && typeof at === 'number' && at <= settings.revision && at > (done ?? 0)) done = at;
    }
    if (done === undefined) return { ...plain, unsure: false };
    return { name: view.to, lost: false, unsure: false, moved: done };
  }
  const gone: Seen = { name: settings.activePreset, lost: true, unsure: false };
  const span = new Map<number, SettingsEvent>();
  for (const event of history) {
    const at = event.revision;
    const inSpan = typeof at === 'number' && Number.isInteger(at) && at > draft.since && at <= settings.revision;
    if (inSpan) span.set(at, event);
  }
  let name = draft.on, moved: number | undefined;
  for (const at of [...span.keys()].sort((a, b) => a - b)) {
    const event = span.get(at) as SettingsEvent;
    if (event.action === 'preset-remove' && event.preset === name) return gone;
    if (event.action !== 'preset-rename' || event.before !== name) continue;
    const next = typeof event.after === 'string' ? event.after : null;
    const mine = view.to !== undefined ? name === view.name && next === view.to : at === view.at && next === view.name;
    if (next === null || !mine) return gone;
    name = next;
    if (view.to !== undefined) moved = at;
  }
  if (span.size !== Math.max(0, settings.revision - draft.since)) {
    if (plain.lost) return gone;
    return settings.presets[name] ? { name, lost: false, unsure: true } : { ...plain, unsure: true };
  }
  if (!settings.presets[name]) return gone;
  return { name, lost: false, unsure: false, ...(moved === undefined ? {} : { moved }) };
}
// 그대로라고 판정한 조회에서 변경안의 확인한 버전을 올리고 그때 본 이름을 함께 적는다(모름·사라짐에서는 올리지 않는다 — 한 주기짜리
// 틈은 다음 조회에서 풀린다). 주기마다 올리므로 변경이 여러 주기에 걸쳐 10건을 넘어도 막히지 않는다. 바뀔 것이 없으면 받은 객체를
// 그대로 돌려준다.
export function seeUpTo(edit: Edit, revision: number, name: string): Edit {
  const draft = edit.preset;
  if (!draft || (draft.since >= revision && draft.on === name)) return edit;
  return { ...edit, preset: { ...draft, since: Math.max(draft.since, revision), on: name } };
}

// 표가 사는 한 벌과 그곳의 이름표(기계 공통은 빈 글).
const homeName = (settings: Settings, kind: TableKind, view: string) =>
  kind === 'preset' ? view : hasMachine(settings) ? '' : settings.activePreset;
function homeIn(settings: Settings, kind: TableKind, view: string): Home {
  if (kind === 'machine' && hasMachine(settings)) return settings.machine as Home;
  return settings.presets[homeName(settings, kind, view)];
}

// 표의 지문: 자기 자리의 값과 대체 후보만 본다. 프리셋 이름은 넣지 않는다(이름 바꾸기·활성 전환 뒤에도 값이 같으면 이어 쓴다).
// 빈 목록과 없는 칸은 같다(서버는 빈 목록을 저장하지 않는다 — J4). 키 순서도 보지 않는다.
const blank = (value: unknown) => value == null || (Array.isArray(value) && !value.length);
export function tableStamp(home: SlotSet, kind: TableKind): string {
  const mine = owns(kind);
  const part = (source: Record<string, unknown> | undefined) => Object.entries(source ?? {})
    .filter(([role, value]) => mine(role) && !blank(value)).sort(([a], [b]) => (a < b ? -1 : 1));
  return JSON.stringify([part(home.roles), part(home.fallback)]);
}

// 서버의 한 벌에 이 표의 변경안을 얹는다: 자기 자리는 변경안, 남의 자리·설명(label)은 서버 값이다.
// 키 순서는 변경안을 따른다 — 서버가 그대로면 결과가 변경안과 글자까지 같아, machine 없는 설정의 저장 본문이 main과 같다.
function mergeHome(server: Home, draft: Home, kind: TableKind): Home {
  const mine = owns(kind);
  function merge<T>(theirs: Record<string, T> | undefined, ours: Record<string, T> | undefined): Record<string, T> {
    const out: Record<string, T> = {};
    for (const [role, value] of Object.entries(ours ?? {})) {
      if (mine(role)) out[role] = value;
      else if (theirs && Object.hasOwn(theirs, role)) out[role] = theirs[role];
    }
    for (const [role, value] of Object.entries(theirs ?? {})) {
      if (!mine(role) && !Object.hasOwn(out, role)) out[role] = value;
    }
    return out;
  }
  const out: Home = { ...server, roles: merge(server.roles, draft.roles) };
  const fallback = merge(server.fallback, draft.fallback);
  if (Object.hasOwn(draft, 'fallback') || Object.keys(fallback).length) out.fallback = fallback;
  else delete out.fallback;
  return out;
}

const dirtyOf = (draft: TableDraft, kind: TableKind) => tableStamp(draft.home, kind) !== draft.base;
// 방금 저장했고 설정을 아직 그 버전까지 다시 읽지 못했다(저장한 곳이 그대로일 때만).
const pendingOf = (settings: Settings, kind: TableKind, view: string, draft: TableDraft) =>
  settings.revision < (draft.held ?? 0) && draft.on === homeName(settings, kind, view);
// 지금 화면에 얹을 변경안: 저장 전 변경이 있거나, 방금 저장한 값을 아직 다시 읽지 못한 동안.
function liveDraft(settings: Settings, view: string, edit: Edit, kind: TableKind): TableDraft | null {
  const draft = edit[kind];
  return draft && (dirtyOf(draft, kind) || pendingOf(settings, kind, view, draft)) ? draft : null;
}
// 저장 요청·지문에 쓰는 한 벌: 서버의 한 벌 + 이 표의 변경안만(다른 표의 변경안은 얹지 않는다).
function tableHome(settings: Settings, view: string, edit: Edit, kind: TableKind): Home {
  const draft = liveDraft(settings, view, edit, kind), server = homeIn(settings, kind, view);
  return draft ? mergeHome(server, draft.home, kind) : server;
}

// 화면이 쓰는 설정 한 벌: 최신 서버 설정에 두 표의 변경안을 얹고 보고 있는 프리셋을 적는다. 요약표·편집 칸·바뀐 줄·되돌리기 판단이
// 모두 이 한 벌을 읽는다(자리의 집은 slotHome). revision은 이 화면이 아는 가장 높은 버전이다(편집 칸의 즐겨찾기 저장 등이 쓴다).
export function screenSettings(settings: Settings, view: string, edit: Edit): Settings {
  const presets = { ...settings.presets };
  const next: Settings = { ...settings, revision: Math.max(settings.revision, edit.floor), viewPreset: view, presets };
  const upper = tableHome(settings, view, edit, 'machine');
  if (hasMachine(settings)) next.machine = upper;
  else presets[settings.activePreset] = upper;
  const lower = liveDraft(settings, view, edit, 'preset');
  if (lower) presets[view] = mergeHome(presets[view], lower.home, 'preset');
  return next;
}

// 표의 상태. dirty: 저장 전 변경이 있다. conflict: 고치던 자기 자리가 서버에서 바뀌었다(그 표만 — 변경안은 지우지 않는다).
// catching: 이 화면이 한 쓰기의 응답보다 옛 설정을 들고 있다(다시 읽는 중). 이 동안에는 저장 본문을 만들지 않는다.
// unsure(followView): 보던 프리셋이 그 사이 지워졌다 다시 생겼는지 모른다 — 아래 표의 변경안을 충돌과 같은 길로 막는다.
export function tableStatus(settings: Settings, view: string, edit: Edit, kind: TableKind, unsure: boolean) {
  const draft = edit[kind], dirty = draft !== null && dirtyOf(draft, kind);
  const changed = draft !== null && dirty && !pendingOf(settings, kind, view, draft)
    && tableStamp(homeIn(settings, kind, view), kind) !== draft.base;
  const conflict = changed || (kind === 'preset' && dirty && unsure);
  return { dirty, conflict, catching: settings.revision < edit.floor };
}

// 변경안 조작(stagePreset·clearPreset)이나 되돌리기 채우기를 화면 한 벌에 건 결과(after)에서, 자기 자리가 달라진 표의 한 벌을
// 그 표의 변경안으로 받는다. event는 되돌리기로 채운 사건이다(달라진 표의 이력에만 적는다 — 표마다 자기 되돌리기만 든다).
export function takeScreen(
  settings: Settings, view: string, edit: Edit, after: Settings, event?: SettingsEvent,
): { edit: Edit; touched: TableKind[] } {
  const before = screenSettings(settings, view, edit), next = { ...edit }, touched: TableKind[] = [];
  for (const kind of KINDS) {
    const home = homeIn(after, kind, view);
    if (tableStamp(home, kind) === tableStamp(homeIn(before, kind, view), kind)) continue;
    const old = liveDraft(settings, view, edit, kind);
    next[kind] = {
      home, base: old?.base ?? tableStamp(homeIn(settings, kind, view), kind),
      // 아래 표의 변경안은 확인한 버전(since)과 그 버전에서의 이름(on)을 함께 든다 — 고치는 동안에는 둘 다 그대로 둔다.
      on: kind === 'preset' && old ? old.on : homeName(settings, kind, view), since: old?.since ?? settings.revision,
      ...(old?.held ? { held: old.held } : {}), reverts: [...(old?.reverts ?? []), ...(event ? [event] : [])],
    };
    touched.push(kind);
  }
  return { edit: next, touched };
}
// 저장 성공: 그 표의 기준을 저장한 값으로 옮기고 되돌리기 이력을 비운다. 다른 표의 변경안·이력은 그대로다.
export function savedEdit(edit: Edit, kind: TableKind, revision: number): Edit {
  const draft = edit[kind];
  return { ...edit, floor: Math.max(edit.floor, revision),
    [kind]: draft && {
      ...draft, base: tableStamp(draft.home, kind), held: revision, since: Math.max(draft.since, revision), reverts: [],
    } };
}
// 바꾸기 창에서 새 모델을 등록했다: 설정 버전만 올랐다.
export const raiseFloor = (edit: Edit, revision: number): Edit => ({ ...edit, floor: Math.max(edit.floor, revision) });
// 그 표의 변경안을 버린다.
export const dropDraft = (edit: Edit, kind: TableKind): Edit => ({ ...edit, [kind]: null });

export type TableSave =
  | { ok: true; path: string; fields: Record<string, string> }
  | { ok: false; code: 'server-too-old' | 'no-machine' | 'catching-up' | 'conflict' }
  | { ok: false; code: 'cannot-clear'; roles: string[] };

// 표의 저장 요청. 저장 줄마다 자기 표의 변경만 보낸다.
// - 위 표: machine 칸이 있으면 machine-save(다섯 자리와 대체 후보 한 벌). 없으면 preset-save로 활성 프리셋에 아홉 자리 한 벌을
//   보내되 네 자리는 서버에 저장된 값 그대로 싣는다(아래 표의 변경안은 싣지 않는다).
// - 아래 표: preset-save로 보고 있는 프리셋에 보낸다. machine 칸이 있으면 네 자리만, 없으면 아홉 자리 한 벌이고 다섯 자리는
//   그 프리셋에 저장된 값 그대로다(활성 프리셋 값도, 위 표의 변경안도 아니다).
// 버전은 지금 읽은 설정의 버전이다. 이 화면이 방금 한 쓰기를 아직 다시 읽지 못했으면(catching-up) 만들지 않는다: 옛 설정으로 만든
// 본문은 서버가 새 버전으로 받아 주면서 방금 저장한 다른 표의 값을 옛 값으로 되돌린다(machine 없는 설정 — 두 표가 한 프리셋에 쓴다).
// 고치던 자기 자리가 서버에서 바뀌었거나 보던 프리셋이 그대로인지 모르면(conflict) 만들지 않는다.
export function tableSave(
  settings: Settings, view: string, edit: Edit, kind: TableKind, reason: string, runnerSlots: unknown, unsure: boolean,
): TableSave {
  const status = tableStatus(settings, view, edit, kind, unsure);
  if (status.catching) return { ok: false, code: 'catching-up' };
  if (status.conflict) return { ok: false, code: 'conflict' };
  const home = tableHome(settings, view, edit, kind);
  if (kind === 'machine' && hasMachine(settings))
    return machineSaveFields({ ...settings, machine: home }, settings, reason, runnerSlots);
  return { ok: true, path: PRESET_SAVE_PATH, fields: {
    preset: homeName(settings, kind, view), value: JSON.stringify(hasMachine(settings) ? presetSlots(home) : home),
    revision: String(settings.revision), reason,
  } };
}

// 비교 모드가 이 표의 편집을 잠그는가(서버 assertComparePresetMutable과 같은 판정: 비교 목록에 든 프리셋은 바꿀 수 없다).
// 아래 표는 보고 있는 프리셋이 목록에 있을 때, 위 표는 machine 칸이 없고(다섯 자리가 프리셋 안) 활성 프리셋이 목록에 있을 때다.
export function compareLocksTable(settings: Settings, kind: TableKind, view: string): boolean {
  if (!settings.compare?.enabled) return false;
  if (kind === 'machine') return !hasMachine(settings) && settings.compare.presets.includes(settings.activePreset);
  return settings.compare.presets.includes(view);
}
