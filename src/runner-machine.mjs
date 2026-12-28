// Why: 대시보드는 자리마다 저장하지 않고 고친 여러 줄을 한 벌로 보낸다. 기계 공통 다섯 자리(슈퍼감독·감시 AI·시니어·설명 AI·비서)가
// 프리셋 밖(설정의 machine 칸)으로 나가면, 그 한 벌을 받는 길도 프리셋 저장과 따로 있어야 한다(2026-12-03 [kyle] 승인, 방안 1의 PR 2).
// 이 파일은 그 길 하나다: machine 칸의 roles·fallback 한 벌을 통째로 바꾼다.
//
// - machine 칸이 **있는** 파일에서만 받는다. 없는 파일(이주 전)은 거절한다 — 아직 쓸 곳이 없고, 다섯 자리는 프리셋 저장이 다룬다.
// - 값 검사는 자리 저장·시니어 저장·대체 후보 저장과 같은 함수다(checkChoice·assertSeniorShape): 감시 AI는 codex만, 비서는 같은 대화로
//   다시 열 수 있는 실행기만, 등록 밖·정책 차단 거절.
// - 비교 잠금을 걸지 않는다. 프리셋의 roles가 바뀌지 않으므로 저장 뒤 비교 대조도 통과한다.
// - 사건은 action 'machine-save'·scope 'machine'이고 preset 칸이 없다(preset 칸이 있으면 비교 잠금·계열 경고·화면 되돌리기가
//   그 프리셋의 변경으로 본다).
// - 한 벌을 받아 roles·fallback을 바꾸되, **비울 수 없는 자리는 이 길로도 못 비운다**: 단일 자리 저장(`runners set <자리> --clear`)이
//   비우기를 거절하는 자리(슈퍼감독·감시 AI·시니어·설명 AI)에 지금 값이 있는데 보낸 한 벌에 그 자리가 없으면 거절한다. 빈 한 벌 하나로
//   슈퍼감독이 읽을 모델과 감시 AI 호출 목록을 잃지 않게 하려는 것이다. 비울 수 있는 자리(비서)는 빼면 비워지고, 대체 후보 목록은
//   빼면 비워진다(`runners fallback <자리> --set ''`가 언제나 허용하는 것과 같다). machine의 다른 칸(이주 기록 등)은 그대로 둔다.
// 판정(어디에 쓰는가)은 runner-slots.mjs, 공통 저장 경로(revision 대조·잠금·사건)는 runner-settings.mjs의 change다.
import {EXPLAIN_MAX_ATTEMPTS, OPTIONAL_ROLES, assertSeniorShape, change, checkChoice} from './runner-settings.mjs';
import {MACHINE_FALLBACK_ROLES, MACHINE_ROLES, assertMachineShape, hasMachine} from './runner-slots.mjs';

const isPlain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const SHAPE = '기계 공통 한 벌 형식 오류';
function pickChoice(value, where) {
  if (!isPlain(value) || typeof value.runner !== 'string' || typeof value.model !== 'string' || (value.effort != null && typeof value.effort !== 'string'))
    throw new Error(`${SHAPE}: ${where}는 {runner, model[, effort]}여야 한다`);
  return {runner: value.runner, model: value.model, ...(value.effort != null && value.effort !== '' ? {effort: value.effort} : {})};
}

// 보낸 한 벌의 모양(설정을 읽기 전에 볼 수 있는 것): roles·fallback만, 자리 이름은 다섯 자리와 대체 후보를 둘 수 있는 세 자리만.
function assertMachineSetShape(value) {
  if (!isPlain(value) || !isPlain(value.roles) || (value.fallback !== undefined && !isPlain(value.fallback)))
    throw new Error(`${SHAPE}: {roles, fallback} 꼴이어야 한다(roles는 자리별 값, fallback은 자리별 목록)`);
  const extra = Object.keys(value).filter(key => key !== 'roles' && key !== 'fallback');
  if (extra.length) throw new Error(`${SHAPE}: roles·fallback만 받는다 — 모르는 칸 ${extra.length}개`);
  const outside = [...Object.keys(value.roles).filter(role => !MACHINE_ROLES.includes(role)),
    ...Object.keys(value.fallback ?? {}).filter(role => !MACHINE_ROLES.includes(role)).map(role => `${role} 대체 후보`)];
  if (outside.length)
    throw new Error(`기계 공통 자리가 아니다: ${outside.join(', ')} — 감독·작업자·어려운 일 작업자·검수자는 프리셋 저장으로 쓴다`);
  for (const [role, list] of Object.entries(value.fallback ?? {})) {
    if (!MACHINE_FALLBACK_ROLES.includes(role)) throw new Error(`대체 후보를 둘 수 없는 자리: ${role} — 시니어·비서는 대체 후보가 없다`);
    if (!Array.isArray(list)) throw new Error(`${SHAPE}: fallback.${role}은 목록이어야 한다`);
  }
}

// 기계 공통 한 벌 저장. value: {roles: {super?, watch?, senior?, explain?, secretary?}, fallback?: {super?, watch?, explain?}}
export function saveMachine(home, {value, readCodexModels, ...meta}) {
  assertMachineSetShape(value);
  const options = readCodexModels ? {readCodexModels} : {};
  return change(home, {...meta, action: 'machine-save'}, next => {
    if (!hasMachine(next))
      throw new Error('기계 공통 자리를 아직 나누지 않았다 — 이 설정 파일에는 machine 칸이 없다. 다섯 자리는 지금처럼 프리셋 저장으로 쓴다');
    assertMachineShape(next.machine);
    // 비울 수 없는 자리: 지금 값이 있는데 보낸 한 벌에 없으면(빠졌거나 null) 거절한다. 판정은 --clear 규칙(OPTIONAL_ROLES) 그대로다.
    const emptied = MACHINE_ROLES.filter(role => !OPTIONAL_ROLES.includes(role) && next.machine.roles[role] != null && value.roles[role] == null);
    if (emptied.length)
      throw new Error(`기계 공통 저장 거절: 비울 수 없는 자리가 빠졌다 — ${emptied.join(', ')}. 한 벌 저장은 지금 값이 있는 자리를 모두 실어 보낸다`
        + `(비울 수 있는 자리는 ${MACHINE_ROLES.filter(role => OPTIONAL_ROLES.includes(role)).join('·')}뿐이다 — kadan runners set <자리> --clear와 같은 규칙). 저장된 것은 없다`);
    const roles = {};
    for (const role of MACHINE_ROLES) {
      const given = value.roles[role];
      if (given == null) continue;
      if (role === 'senior') {
        const list = (Array.isArray(given) ? given : [given]).map((item, i) => pickChoice(item, `roles.senior[${i}]`));
        assertSeniorShape(list);
        list.forEach((item, i) => {
          try { checkChoice(next, 'senior', item, options); }
          catch (error) { throw new Error(`시니어 ${i + 1}번: ${error.message}`); }
        });
        roles.senior = list;
        continue;
      }
      const item = pickChoice(given, `roles.${role}`);
      try { checkChoice(next, role, item, options); }
      catch (error) { throw new Error(`${role}: ${error.message}`); }
      roles[role] = item;
    }
    const fallback = {};
    for (const role of MACHINE_FALLBACK_ROLES) {
      const given = value.fallback?.[role];
      if (given == null || !given.length) continue;
      if (role === 'explain' && given.length + 1 > EXPLAIN_MAX_ATTEMPTS)
        throw new Error(`설명 AI는 1순위 포함 최대 ${EXPLAIN_MAX_ATTEMPTS}개 — 대체 후보는 ${EXPLAIN_MAX_ATTEMPTS - 1}개까지`);
      const list = given.map((item, i) => pickChoice(item, `fallback.${role}[${i}]`));
      list.forEach((item, i) => {
        try { checkChoice(next, role, item, options); }
        catch (error) { throw new Error(`${role} 폴백 ${i + 1}번: ${error.message}`); }
      });
      if (new Set(list.map(item => JSON.stringify(item))).size !== list.length) throw new Error(`같은 폴백 항목이 두 번 있다(${role})`);
      fallback[role] = list;
    }
    const before = {roles: next.machine.roles, fallback: next.machine.fallback ?? {}};
    next.machine = {...next.machine, roles, fallback};
    return {scope: 'machine', before, after: {roles, fallback}};
  });
}
