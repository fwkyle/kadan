// 실행 모델 설정 화면 '최근 변경'의 되돌리기(2026-11-20 kyle 최소안 B).
// 뜻: 그 변경이 바꾼 칸만 그 변경의 이전 값(before)으로 지금 변경안(저장 전)에 채운다. 저장은 하지 않는다 — 사용자가 기존 '저장'을 눌러야 한다.
// 새 서버 쓰기 경로는 없다: 채운 변경안은 기존 /runners/preset-save 한 번으로 저장된다(리비전 확인·409·중복·차단·비교 모드 잠금 그대로).
// 프리셋 통째 before/after(화면 저장·가져오기)는 둘의 차이로 바뀐 칸을 계산해 그 칸만 쓴다 — 옛 통째 값으로 덮으면 그 뒤의 무관한 변경이 사라진다.
import {effortProblems} from './runner-draft.ts';
import {HARD_ROLE, OPTIONAL_ROLES} from './preset-draft.ts';
import {MACHINE_ROLES, hasMachine, isMachineRole, slotHome} from './machine-draft.ts';
import type {Choice, RunnersData, Settings} from './pages/Runners';

export type SettingsEvent = {
  t?: string; by?: string; kind?: string; action?: string; revision?: number; reason?: string;
  preset?: string; role?: string; before?: unknown; after?: unknown; fallbackBefore?: unknown;
  // 기계 공통 자리의 변경은 preset 칸이 없고 scope가 'machine'이다(서버 runner-slots.mjs).
  scope?: string;
};
type Value = Choice | Choice[] | null;
// 값 칸(roles[role]) 또는 대체 후보 목록 칸(fallback[role])
export type Slot = {role: string; list: boolean; before: Value; after: Value};

// 키 순서·빈 강도 표기가 달라도 같은 값은 같게 본다.
const norm = (value: unknown): unknown => Array.isArray(value) ? value.map(norm)
  : value && typeof value === 'object'
    ? (({runner, model, effort}: Choice) => ({runner, model, ...(effort ? {effort} : {})}))(value as Choice) : (value ?? null);
export const sameValue = (a: unknown, b: unknown) => JSON.stringify(norm(a)) === JSON.stringify(norm(b));
const emptyList = (value: Value) => Array.isArray(value) && !value.length;

type PresetPart = {roles?: Record<string, unknown>; fallback?: Record<string, unknown>};
// 프리셋 통째 before/after에서 바뀐 칸만 뽑는다. 이름·설명(label)은 되돌리기 대상이 아니다.
function importedSlots(before: PresetPart, after: PresetPart): Slot[] {
  const out: Slot[] = [];
  for (const role of new Set([...Object.keys(before.roles ?? {}), ...Object.keys(after.roles ?? {})])) {
    const a = (before.roles?.[role] ?? null) as Value, b = (after.roles?.[role] ?? null) as Value;
    if (!sameValue(a, b)) out.push({role, list: false, before: a, after: b});
  }
  for (const role of new Set([...Object.keys(before.fallback ?? {}), ...Object.keys(after.fallback ?? {})])) {
    const a = (before.fallback?.[role] ?? []) as Choice[], b = (after.fallback?.[role] ?? []) as Choice[];
    if (!sameValue(a, b)) out.push({role, list: true, before: a, after: b});
  }
  return out;
}

const MACHINE_SET_ACTIONS = ['machine-save', 'migrate', 'migrate-undo'];
// 이 사건이 기계 공통 쪽 변경인가(프리셋 칸 없이 scope가 machine이거나, 기계 공통 한 벌의 변경).
export const isMachineEvent = (event: SettingsEvent) =>
  event.scope === 'machine' || MACHINE_SET_ACTIONS.includes(event.action ?? '');

// 사건이 바꾼 칸. 역할 값·대체 후보·시니어 목록이 아닌 변경(즐겨찾기·프리셋 전환·차단 등)은 이유와 함께 거절한다.
// 칸이 어디 사는지(프리셋/기계 공통)는 사건이 아니라 지금 설정으로 정한다(current·apply가 machine-draft의 slotHome을 쓴다):
// scope가 machine인 사건의 다섯 자리 칸은 machine 칸이 있는 설정에서 기계 공통 쪽 변경안에 채워진다.
// 프리셋 저장 사건(preset-import)의 다섯 자리 차이: 설정에 machine 칸이 있으면 프리셋 저장은 네 자리만 남기므로, 프리셋에 남아 있던
// 옛 다섯 자리 키가 정리된 것은 변경이 아니다(쓰이지 않던 값이고 기계 공통 값은 그대로다) — 네 자리 차이만 센다.
// 그 판정은 지금 설정(settings)의 machine 유무로만 한다. 사건 모양으로 추정하지 않는다: machine 칸이 없는 설정에서도 다섯 자리를
// 모두 지우는 저장(네 자리만 든 파일 가져오기)이 있고, 그것은 실제 변경이라 모두 센다. 설정을 받지 못한 호출은 machine 칸이 없는
// 설정으로 본다(다섯 자리 차이도 센다).
export function eventSlots(event: SettingsEvent, settings?: Settings): {slots: Slot[]} | {reason: string} {
  const {action} = event;
  if (action === 'preset-import') {
    const {before, after} = event as {before?: PresetPart | null; after?: PresetPart | null};
    if (!before || !after) return {reason: '프리셋을 새로 만든 변경은 되돌리지 않습니다'};
    const fourOnly = settings !== undefined && hasMachine(settings);
    const slots = importedSlots(before, after).filter(slot => !(fourOnly && MACHINE_ROLES.includes(slot.role)));
    return slots.length ? {slots} : {reason: '되돌릴 역할 칸이 없습니다(이름·설명만 바뀐 변경)'};
  }
  if (action === 'set' && event.role) {
    const slots: Slot[] = [{role: event.role, list: false, before: (event.before ?? null) as Value, after: (event.after ?? null) as Value}];
    if (event.fallbackBefore) slots.push({role: event.role, list: true, before: event.fallbackBefore as Choice[], after: []});
    return {slots};
  }
  if (action === 'fallback' && event.role)
    return {slots: [{role: event.role, list: true, before: (event.before ?? []) as Choice[], after: (event.after ?? []) as Choice[]}]};
  // 기계 공통 한 벌의 변경(한 벌 저장·이주·이주 되돌리기): 앞뒤 한 벌(roles·fallback)의 차이로 바뀐 칸을 읽는다.
  // 앞뒤 한 벌이 실리지 않은 사건은 칸으로 풀 수 없으므로 아래의 "모르는 변경"과 같다.
  if (action && MACHINE_SET_ACTIONS.includes(action)) {
    const {before, after} = event as {before?: PresetPart | null; after?: PresetPart | null};
    const slots = before?.roles && after?.roles ? importedSlots(before, after) : [];
    if (slots.length) return {slots};
  }
  return {reason: '역할 값·대체 후보가 아닌 변경은 되돌리지 않습니다'};
}

export type RevertPlan =
  | {state: 'ready'; roles: string[]; apply: (draft: Settings) => Settings}
  | {state: 'filled'; roles: string[]}
  | {state: 'blocked'; reason: string};

const current = (settings: Settings, slot: Slot): Value => {
  const home = slotHome(settings, slot.role);
  return (slot.list ? (home?.fallback?.[slot.role] ?? []) : (home?.roles[slot.role] ?? null)) as Value;
};

// 기계 공통 쪽 사건을 machine 칸이 없는 설정에서 되돌리려 할 때의 이유 글.
export const NO_MACHINE_NOTE = '기계 공통 자리의 변경입니다. 지금 설정에는 기계 공통 자리가 없습니다';
// 비교 모드 중 되돌리기를 끄는 이유 글(편집기의 잠금 글과 같은 문구).
export const COMPARE_LOCK_NOTE = '비교 모드 중 — 먼저 끄기';

// 이 변경을 지금 되돌릴 수 있는가. saved는 서버가 준 저장된 설정, draft는 지금 변경안이다.
// 비교 모드의 잠금: machine 칸이 없는 설정에서는 화면(편집기)이 비교 중 모든 줄을 한꺼번에 끈다 — 여기서는 보지 않는다(지금과 같다).
// machine 칸이 있는 설정에서는 줄마다 갈리므로 여기서 본다: 기계 공통 사건만 막지 않고, 프리셋 사건은 같은 글로 모두 막는다.
export function planRevert(event: SettingsEvent, saved: Settings, draft: Settings, data: Pick<RunnersData, 'catalog' | 'roles'>): RevertPlan {
  if (hasMachine(saved) && compareBlocksRevert(event, saved)) return {state: 'blocked', reason: COMPARE_LOCK_NOTE};
  // 기계 공통 쪽 사건인데 지금 설정에 machine 칸이 없다(이주를 되돌린 뒤): 되돌리지 않는다. 기계 전체에서 바꾼 값을
  // 지금 고른 프리셋 하나에만 되돌리는 변경안을 만들지 않는다. 사건을 칸으로 풀기 **전에** 본다: 앞뒤 다섯 자리가 같은
  // 나누기·나누기 되돌리기 사건도(칸으로는 풀리지 않는다) 이 글로 거절한다.
  if (isMachineEvent(event) && !hasMachine(saved)) return {state: 'blocked', reason: NO_MACHINE_NOTE};
  const found = eventSlots(event, saved);
  if ('reason' in found) return {state: 'blocked', reason: found.reason};
  const {slots} = found, name = (role: string) => data.roles[role] ?? role;
  // 프리셋 사건은 그 칸이 지금 사는 프리셋의 것일 때만 되돌린다: 네 자리는 보고 있는 프리셋, 다섯 자리(machine 없는 설정)는 활성 프리셋.
  // 활성 프리셋을 보는 동안은 지금까지와 같다(사건의 프리셋이 활성 프리셋과 다르면 막는다).
  const view = saved.viewPreset ?? saved.activePreset;
  if (event.preset !== undefined) {
    const off = view === saved.activePreset ? (event.preset !== view ? slots[0] : undefined)
      : slots.find(slot => event.preset !== (MACHINE_ROLES.includes(slot.role) ? saved.activePreset : view));
    if (off && (view === saved.activePreset || MACHINE_ROLES.includes(off.role)))
      return {state: 'blocked', reason: `다른 프리셋(${event.preset})의 변경입니다. 지금 쓰는 프리셋은 ${saved.activePreset}입니다`};
    if (off) return {state: 'blocked', reason: `다른 프리셋(${event.preset})의 변경입니다. 지금 보는 프리셋은 ${view}입니다`};
  }
  const roles = [...new Set(slots.map(slot => slot.role))];
  // 이미 채웠다: 저장된 값은 그 변경 직후 그대로이고 변경안이 이전 값이다.
  if (slots.every(slot => sameValue(current(saved, slot), slot.after) && sameValue(current(draft, slot), slot.before)))
    return {state: 'filled', roles};
  for (const slot of slots) {
    const where = `${name(slot.role)}${slot.list ? (slot.role === 'senior' ? ' 시니어 목록' : ' 대체 후보') : ''}`;
    if (!sameValue(current(saved, slot), slot.after))
      return {state: 'blocked', reason: `그 뒤에 ${where} 칸이 또 바뀌어 이전 값으로 돌릴 수 없습니다`};
    if (!sameValue(current(draft, slot), current(saved, slot)))
      return {state: 'blocked', reason: `${where} 칸을 이미 고치는 중입니다(저장 전)`};
    if (!slot.list && slot.before === null && !OPTIONAL_ROLES.includes(slot.role))
      return {state: 'blocked', reason: `${name(slot.role)} 자리는 비울 수 없습니다`};
    const items = (Array.isArray(slot.before) ? slot.before : slot.before ? [slot.before] : []) as Choice[];
    for (const item of items) {
      const spec = data.catalog[item.runner];
      if (!spec || !spec.models.some(m => m.model === item.model))
        return {state: 'blocked', reason: `${where}의 이전 값(${item.runner} / ${item.model})은 지금 이 기계에서 고를 수 없습니다`};
      const hit = (saved.blocked ?? []).find(b => b.model === item.model && (!b.roles || b.roles.includes(slot.role)));
      if (hit) return {state: 'blocked', reason: `이전 값의 모델 ${item.model}은(는) 지금 차단돼 되돌릴 수 없습니다(${hit.reason})`};
    }
  }
  const apply = (base: Settings): Settings => {
    const next = structuredClone(base);
    for (const slot of slots) {
      // 이 칸이 사는 한 벌: 기계 공통 자리(machine 칸이 있을 때)는 변경안의 machine 쪽, 그 밖은 활성 프리셋.
      const preset = slotHome(next, slot.role) as Settings['presets'][string];
      if (slot.list) {
        const list = (slot.before ?? []) as Choice[];
        const rest = {...preset.fallback};
        if (emptyList(slot.before) || !list.length) delete rest[slot.role]; else rest[slot.role] = structuredClone(list);
        if (Object.keys(rest).length) preset.fallback = rest; else delete preset.fallback;
      } else if (slot.before === null) delete preset.roles[slot.role];
      else preset.roles[slot.role] = structuredClone(slot.before) as Choice | Choice[];
    }
    return next;
  };
  const after = apply(draft), preset = slotHome(after, HARD_ROLE);
  if (preset?.fallback?.[HARD_ROLE]?.length && !(preset.roles[HARD_ROLE] as Choice | undefined)?.model)
    return {state: 'blocked', reason: '어려운 일 작업자 자리가 비어 있어 대체 후보를 둘 수 없습니다'};
  const problem = effortProblems(after, roles, data.catalog)[0];
  if (problem) return {state: 'blocked', reason: `${name(problem.role)}의 이전 값은 지금 이 모델의 강도 목록으로 저장할 수 없습니다`};
  return {state: 'ready', roles, apply};
}

// 비교 모드가 켜져 있는 동안은 되돌리기로 채운 값이 들어 있는 변경안을 저장하지 못한다(비교를 켜기 전에 채운 변경안도 같다).
// 칸 단위로 본다: 되돌린 사건의 칸 중 지금 변경안에 이전 값(before)이 그대로 남은 칸이 하나라도 있으면 막는다.
// 그 칸을 사용자가 다른 값으로 고치거나 변경안을 버리면 그 칸은 빠지고, 비교 모드를 끄면 풀린다. 일반 편집 변경안은 막지 않는다.
export const REVERT_COMPARE_NOTE =
  '비교 모드 중에는 되돌리기로 채운 변경을 저장할 수 없습니다 — 저장 줄의 되돌리기로 변경안을 버리거나 비교 모드를 끄세요';
const slotStillReverted = (slot: Slot, saved: Settings, draft: Settings) =>
  sameValue(current(saved, slot), slot.after) && sameValue(current(draft, slot), slot.before) && !sameValue(slot.before, slot.after);
// 기계 공통 사건이 기계 공통 쪽에 채운 칸은 세지 않는다: 비교 모드는 기계 공통 쓰기를 잠그지 않는다(machine 칸이 있을 때만 갈린다).
// 프리셋 사건이 채운 칸은 그 칸이 지금 기계 공통에 살아도 센다(아래 compareBlocksRevert와 같은 판정 — 사건의 출처).
export const revertSaveBlock = (events: SettingsEvent[], saved: Settings, draft: Settings, compareOn: boolean): string | null =>
  compareOn && events.some(event => {
    const found = eventSlots(event, saved), free = isMachineEvent(event);
    return 'slots' in found
      && found.slots.some(slot => !(free && isMachineRole(saved, slot.role)) && slotStillReverted(slot, saved, draft));
  }) ? REVERT_COMPARE_NOTE : null;

// 비교 모드가 이 사건의 되돌리기를 막는가(줄 단위 판단). 비교가 꺼져 있으면 막지 않는다. 켜져 있으면 프리셋 사건은 모두 막는다.
// 판정은 사건이 **어디서 왔는지**(프리셋 사건인가 기계 공통 사건인가)로 한다. 채운 값이 지금 저장될 곳으로 하지 않는다: 나누기 전의
// 프리셋 사건이 다섯 자리를 바꿨으면 나눈 뒤에는 그 칸이 기계 공통에 살지만, 그래도 프리셋 사건이라 막는다(2026-12-04 검수 197fe363-2).
// 열리는 것은 기계 공통 사건뿐이고, 그중에서도 칸으로 풀 수 없거나 프리셋에 사는 칸이 섞인 사건은 지금처럼 막는다.
export function compareBlocksRevert(event: SettingsEvent, saved: Settings): boolean {
  if (!saved.compare?.enabled) return false;
  if (!isMachineEvent(event)) return true;
  const found = eventSlots(event, saved);
  return !('slots' in found) || found.slots.some(slot => !isMachineRole(saved, slot.role));
}

// 되돌리기 뒤 저장 줄의 기본 이유 문구: 'N번 변경 되돌리기'(N = 그 변경이 만든 설정 버전. 여러 개를 채웠으면 'N·M번').
export const revertReason = (events: SettingsEvent[]) => `${events.map(event => event.revision ?? '?').join('·')}번 변경 되돌리기`;

const ACTION_LABEL: Record<string, string> = {
  init: '처음 설정', set: '역할 값', fallback: '대체 후보', favorite: '즐겨찾기', preset: '프리셋 전환', 'preset-add': '프리셋 추가',
  'preset-rename': '프리셋 이름 바꾸기', 'preset-remove': '프리셋 삭제', 'preset-import': '프리셋 저장', block: '차단 모델',
  unblock: '차단 해제',
  compare: '비교 모드', runner: '실행기 표', 'model-add': '모델 등록', 'model-remove': '모델 삭제',
  // 기계 공통 쪽 동작(2026-12-04 [kyle] 승인 문구)
  'machine-save': '기계 공통 저장', migrate: '기계 공통으로 나누기', 'migrate-undo': '나누기 되돌리기',
};
const choiceText = (c: Choice) => [c.runner, c.model, c.effort].filter(Boolean).join(' / ');
const valueText = (value: Value, empty: string) => Array.isArray(value)
  ? (value.length ? value.map((c, i) => `${i + 1}. ${choiceText(c)}`).join('; ') : empty)
  : value ? choiceText(value) : empty;

// 차단 해제 한 줄: 풀기 전 차단 → 풀린 역할 · 남은 차단. roles가 없는 차단은 모든 역할이고, after가 null이면 모두 풀렸다.
type Block = {model: string; roles?: string[] | null};
// 읽을 수 있는 차단 항목인가. 손으로 고친 설정(roles가 글 등)이 원장에 그대로 남으므로 그런 사건은 원문에서 보게 한다.
function isBlock(value: unknown): value is Block {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const {model, roles} = value as {model?: unknown; roles?: unknown};
  return typeof model === 'string' && model !== ''
    && (roles == null || (Array.isArray(roles) && roles.every(role => typeof role === 'string')));
}
const ALL_ROLES = ['worker', 'worker-hard', 'reviewer', 'conductor', ...MACHINE_ROLES];
function unblockText(event: SettingsEvent, labels: Record<string, string>): string {
  const {before, after} = event;
  if (!isBlock(before) || (after !== null && !isBlock(after))) return '';
  const names = (list: string[]) => list.map(role => labels[role] ?? role).join(', ') || '없음';
  const left = after ? after.roles ?? ALL_ROLES : [];
  const held = before.roles ? names(before.roles) : '모든 역할';
  const freed = left.length ? names((before.roles ?? ALL_ROLES).filter(role => !left.includes(role))) : held;
  return `${before.model} 차단 (${held}) → 풀린 역할 ${freed} · 남은 차단 ${names(left)}`;
}

// 차단 한 줄: 막기 전 차단 → 막은 뒤 차단. before가 null이면 새 차단이다. 이미 막은 역할만 다시 막으면 이유만 바뀐다(blockModel).
function blockText({before, after}: SettingsEvent, labels: Record<string, string>): string {
  if ((before !== null && !isBlock(before)) || !isBlock(after)) return '';
  const text = (block: Block) =>
    `${block.model} 차단 (${block.roles ? block.roles.map(role => labels[role] ?? role).join(', ') || '없음' : '모든 역할'})`;
  const was = before ? text(before) : '없음', now = text(after);
  return `${was} → ${now}${was === now ? ' · 이유만 바뀜' : ''}`;
}

// 표 한 줄의 글: 무엇을(프리셋 · 바뀐 칸) · 전 → 후. 역할 값·대체 후보·차단·차단 해제가 아닌 변경은 종류 이름만 보이고 원문은 줄의 '원문'에서 본다.
// 기계 공통 사건은 프리셋 이름 자리에 "기계 공통 ·"이 붙는다(바뀐 칸을 적을 때만 — 칸으로 풀지 못한 사건은 동작 이름이 이미 말한다).
// settings는 지금 설정이다(최근 변경 표가 넘긴다): 되돌리기 판단(planRevert)과 같은 설정으로 칸을 세어 요약과 되돌리는 범위가 같다.
export function describeEvent(event: SettingsEvent, roles: Record<string, string>, settings?: Settings | null) {
  const kind = ACTION_LABEL[event.action ?? ''] ?? event.action ?? '변경';
  const found = eventSlots(event, settings ?? undefined);
  if (!('slots' in found)) return {what: `${event.preset ? `프리셋 ${event.preset} · ` : ''}${kind}`,
    change: event.action === 'unblock' ? unblockText(event, roles)
      : event.action === 'block' ? blockText(event, roles) : ''};
  const prefix = event.preset ? `프리셋 ${event.preset} · ` : isMachineEvent(event) ? '기계 공통 · ' : '';
  const label = (slot: Slot) => `${roles[slot.role] ?? slot.role}${slot.list ? (slot.role === 'senior' ? ' 목록' : ' 대체 후보') : ''}`;
  return {
    what: prefix + found.slots.map(label).join(', '),
    change: found.slots.map(slot => (found.slots.length > 1 ? `${label(slot)}: ` : '')
      + `${valueText(slot.before, '없음')} → ${valueText(slot.after, '없음')}`).join(' / '),
  };
}
