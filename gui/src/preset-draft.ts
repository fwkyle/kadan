import { hasMachine, presetSlots, slotHome } from './machine-draft.ts';
import type { Choice, Settings } from './pages/Runners';

// 어려운 일 작업자 자리: 선택 칸이라 비울 수 있다(서버 SETTINGS_ROLES의 worker-hard).
// 대체 후보 목록은 작업자와 같이 두되, 자리가 비어 있으면 둘 수 없고 자리를 비우면 목록도 함께 지운다.
export const HARD_ROLE = 'worker-hard';
// 비서 자리: 선택 칸이고 대체 후보가 없다(서버 SETTINGS_ROLES의 secretary). 비서를 같은 대화로 다시 열 때 모델·강도만 이 값으로 바꾼다(비서의 실행기와 같을 때만).
export const SECRETARY_ROLE = 'secretary';
// 비울 수 있는 자리(서버 OPTIONAL_ROLES와 같다).
export const OPTIONAL_ROLES = [HARD_ROLE, SECRETARY_ROLE];

// 여러 칸을 고쳐도 서버에는 보내지 않는다. 프리셋 저장 때 한 요청으로 보낸다.
// 설정에 machine 칸이 있으면 기계 공통 자리(슈퍼감독·감시 AI·시니어·설명 AI·비서)의 편집은 변경안의 machine 쪽에 들어간다
// (프리셋 쪽은 그대로). 그래서 변경안이 프리셋 쪽과 기계 공통 쪽으로 나뉜다. machine 칸이 없으면 지금처럼 활성 프리셋에 들어간다.
export function stagePreset(settings: Settings, role: string, fallback: boolean, value: Choice, op: string) {
  const next = structuredClone(settings);
  const preset = slotHome(next, role) as Settings['presets'][string];
  if (fallback && role === HARD_ROLE && !(preset.roles[HARD_ROLE] as Choice | undefined)?.model)
    throw new Error('어려운 일 작업자 값이 비어 있어 대체 후보를 둘 수 없습니다. 먼저 값을 고르세요.');
  if (fallback && role === SECRETARY_ROLE) throw new Error('비서 자리에는 대체 후보를 둘 수 없습니다.');
  const choice: Choice = {runner: value.runner, model: value.model,
    ...(value.effort ? {effort: value.effort} : {})};
  if (!fallback) preset.roles[role] = choice;
  else {
    const old = role === 'senior' ? preset.roles.senior : preset.fallback?.[role];
    const list = Array.isArray(old) ? [...old] : old ? [old] : [];
    const [action, index] = op.split(':');
    const i = Number(index) - 1;
    if (action === 'add') list.push(choice);
    else {
      if (!Number.isInteger(i) || i < 0 || i >= list.length) throw new Error('없는 후보 번호입니다.');
      // 고치기: 같은 번호 자리에 값만 바꾼다. 번호는 `kadan start --fallback N`이 가리키므로 삭제+추가로 뒤로 밀지 않는다.
      if (action === 'replace') list[i] = choice;
      else if (action === 'remove') list.splice(i, 1);
      else if (action === 'up' || action === 'down') {
        const j = i + (action === 'up' ? -1 : 1);
        if (j < 0 || j >= list.length) throw new Error('더 옮길 수 없습니다.');
        [list[i], list[j]] = [list[j], list[i]];
      } else throw new Error('알 수 없는 후보 조작입니다.');
    }
    if (role === 'senior') preset.roles.senior = list;
    else preset.fallback = {...preset.fallback, [role]: list};
  }
  return next;
}

// 비우기: 칸 자체를 지운다(빈 값·빈 객체를 남기지 않는다). 그 자리의 대체 후보 목록도 함께 지운다(1순위 없이 후보만 남지 않게).
// 저장 전까지는 변경안일 뿐이다.
export function clearPreset(settings: Settings, role: string) {
  if (!OPTIONAL_ROLES.includes(role)) throw new Error('비울 수 없는 역할입니다.');
  const next = structuredClone(settings);
  const preset = slotHome(next, role) as Settings['presets'][string];
  delete preset.roles[role];
  if (preset.fallback && Object.hasOwn(preset.fallback, role)) {
    delete preset.fallback[role];
    if (!Object.keys(preset.fallback).length) delete preset.fallback;
  }
  return next;
}

// 프리셋 쪽 변경안의 지문. 저장 요청(presetSaveFields)과 같은 것을 본다: 설정에 machine 칸이 있으면 네 자리와 그 대체 후보만이다.
// 프리셋에 남은 옛 다섯 자리 값을 지문에 넣으면, 저장으로 서버가 그 값을 뺀 뒤 "다른 곳에서 바뀌었다"가 잘못 뜬다.
// machine 칸이 없으면 지금처럼 활성 프리셋 한 벌 전체다.
export const presetStamp = (settings: Settings) => JSON.stringify({
  name: settings.activePreset,
  value: hasMachine(settings) ? presetSlots(settings.presets[settings.activePreset]) : settings.presets[settings.activePreset],
});

// 프리셋 저장 요청. 설정에 machine 칸이 있으면 네 자리와 그 대체 후보만 싣는다: 프리셋에 옛 다섯 자리 값이 남아 있어도 키째 뺀다
// (서버는 그 키가 든 한 벌을 값이 비어 있어도 거절한다). machine 칸이 없으면 지금처럼 활성 프리셋 한 벌을 글자 그대로 싣는다.
export const presetSaveFields = (settings: Settings, reason: string) => ({
  preset: settings.activePreset,
  value: JSON.stringify(hasMachine(settings) ? presetSlots(settings.presets[settings.activePreset]) : settings.presets[settings.activePreset]),
  revision: String(settings.revision), reason,
});

// 복사 원본 선택: 고른 이름이 최신 목록에 없으면(이름 바꾸기·삭제 뒤) 활성 프리셋, 그것도 없으면 첫 이름으로 맞춘다.
export const pickCopySource = (names: string[], active: string, chosen: string) =>
  names.includes(chosen) ? chosen : names.includes(active) ? active : (names[0] ?? '');

// 바꾸는 이유를 비워 두면 화면이 채워 보낸다(서버는 이유가 필수다). 적었으면 그 글을 그대로 쓴다.
export const reasonFor = (typed: string, labels: string[]) =>
  typed.trim() || `대시보드 표에서 변경: ${labels.join(', ') || '실행 모델'}`;

// 바꾸기 창에서 새 모델을 등록한 뒤의 변경안. 등록은 설정 버전만 올리므로 고친 다른 줄·대체 후보는 그대로 두고 버전만 이어 쓴다.
// 역할 줄은 등록한 모델을 고른 변경안으로 만들고, 대체 후보 칸은 '추가'를 눌러야 반영되므로 버전만 올린다.
export const withRegistered = (draft: Settings, role: string, fallback: boolean, choice: Choice, revision: number) =>
  fallback ? {...draft, revision} : stagePreset({...draft, revision}, role, false, choice, 'add');

// 설정을 다시 읽었을 때 변경안의 버전을 어떻게 받는가. 등록 응답으로 올린 버전보다 낮은 늦은 읽기 결과가 버전을 되돌리면
// 저장이 "설정이 바뀌었다(409)"로 실패한다(2026-11-18 검수). 버전은 올라가기만 하므로 더 큰 쪽만 받는다.
// 다른 편집자가 같은 프리셋을 바꾼 경우는 변경안 지문이 달라져 따로 충돌로 알린다.
export const followSettings = (draft: Settings, settings: Settings): Settings =>
  ({...draft, revision: Math.max(draft.revision, settings.revision)});
export const adoptSettings = (draft: Settings, settings: Settings): Settings =>
  settings.revision < draft.revision ? {...settings, revision: draft.revision} : settings;

// 프리셋 관리에서 이 프리셋의 이름 바꾸기를 막는 이유(없으면 null). draftOn: 아래 표에 저장 전 변경이 있는 프리셋의 이름
// (machine-draft의 renameLockName). 변경안이 있는 채로 이름이 바뀌면 그 변경안이 어느 프리셋의 것인지 화면이 추측해야 한다 —
// 추측하지 않도록 먼저 저장하거나 되돌리게 한다(2026-12-08 감독 결정, 보기 전환 잠금과 같은 꼴의 문구).
export const RENAME_DRAFT_NOTE = '저장 전 변경이 있어 이 프리셋의 이름을 바꿀 수 없습니다 — 먼저 저장하거나 되돌리세요';
export const renameBlock = (name: string, draftOn: string | null): string | null =>
  (draftOn !== null && draftOn === name ? RENAME_DRAFT_NOTE : null);

// 프리셋 관리의 쓰기 한 번(이름 바꾸기·만들기·삭제·가져오기)을 감싼다(2026-12-08 감독 결정 — 4라운드 R7·R8).
// 쓰기가 나가 있는 동안 같은 화면의 두 표를 잠근다(onWriting). 쓰기가 실패하거나 끊기면 — 어떤 실패든 같은 길이다 — 서버가
// 실제로는 처리했을 수 있으므로(응답만 끊김) 그 자리에서 다시 읽고(reread), 그 다시 읽기가 끝난 뒤에 푼다. 풀린 화면은 실제
// 설정을 읽은 뒤라, 옛 설정인 채로 고친 변경안이 다음 조회에서 버려지는 일이 없다. 다시 읽기가 실패해도 잠금은 반드시 푼다.
// 성공하면 다시 읽기를 따로 걸지 않는다(저장 성공은 이미 다시 읽는다). 참/거짓만 알리고 무엇을 보냈는지는 기억하지 않는다.
export async function guardedWrite<T>(
  write: () => Promise<T>, reread: () => Promise<unknown>, onWriting: (writing: boolean) => void,
): Promise<T> {
  onWriting(true);
  try {
    return await write();
  } catch (error) {
    try { await reread(); } catch { /* 다시 읽기가 실패해도 잠금은 푼다. 부른 쪽이 받는 오류는 쓰기의 오류다. */ }
    throw error;
  } finally {
    onWriting(false);
  }
}
