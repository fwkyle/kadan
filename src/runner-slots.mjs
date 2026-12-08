// Why: 슈퍼감독·감시 AI·시니어·설명 AI·비서 다섯 자리는 업무마다 바뀌는 값이 아니라 이 기계의 값이다. 프리셋 안에 두면
// 활성 프리셋을 바꿀 때 감시 AI·비서가 말없이 따라 바뀐다. 그래서 다섯 자리를 프리셋 밖 "기계 공통"(설정 파일의 machine 칸)으로
// 옮긴다(2026-12-03 [kyle] 승인, 방안 1). 이 파일은 그 첫 단계인 "겸용 읽기"다: 자리 값이 어디 사는지를 한 함수가 정한다.
//
// 규칙 하나: machine 칸이 **있으면** 다섯 자리와 그 대체 후보(super·watch·explain)는 machine에서 읽고, **없으면** 지금처럼 프리셋에서 읽는다.
// - 가르는 기준은 "그 자리에 값이 있는가"가 아니라 "machine 칸이 있는가"다. 값으로 가르면 machine에서 꺼 둔(비워 둔) 설명 AI가
//   프리셋에 남은 옛 값으로 되살아난다.
// - machine 칸은 이주 명령(`runners migrate`)과 새 설치(`runners init`)가 만든다. 이주 전의 파일에는 machine이 없으므로 그 파일에서는
//   동작이 바뀌지 않는다.
// - 쓰기도 같은 기준이다(PR 2): machine 칸이 있으면 다섯 자리 쓰기는 machine으로 가고 프리셋 저장·가져오기·내보내기·복제는 네 자리만
//   다룬다. 없으면 모든 쓰기가 지금과 같다. 이 파일에는 그 판정(어디에 쓰는가, 프리셋 한 벌에서 무엇을 빼는가)만 둔다.
// - 감독·작업자·어려운 일 작업자·검수자 네 자리는 늘 프리셋에서 읽는다.
// 다른 모듈을 불러오지 않는다(runner-settings.mjs와 runtime-version.mjs가 이 파일을 쓴다).

export const MACHINE_ROLES = ['super', 'watch', 'senior', 'explain', 'secretary'];
// 대체 후보 목록이 있는 기계 공통 자리. 시니어·비서는 대체 후보가 없다.
export const MACHINE_FALLBACK_ROLES = ['super', 'watch', 'explain'];

// 이 코드가 machine 칸을 어디까지 다루는가(숫자 단계). 1 = 읽는다. 2 = machine에 쓰고, 옛 화면이 다섯 자리를 실어 보낸 프리셋 저장을
// 거절한다(서버 쪽). 3 = 화면에 기계 공통 저장 줄이 있는 단계(이주 명령 `runners migrate`의 대시보드 조건).
// 이주 명령은 떠 있는 감시기·대시보드의 단계가 필요한 값 이상일 때만 machine을 만든다. 참/거짓이 아닌 이유: 읽기만 아는
// 코드로 떠 있는 대시보드가 "안다"로 통과하면 그 화면의 저장이 프리셋 한 벌을 통째로 바꾼다.
// 시작 커밋 묶음(runtime-version.mjs)에 실려 감시기 주기 기록과 대시보드 요약 응답에 같은 칸(runnerSlots)으로 나간다.
export const RUNNER_SLOTS_LEVEL = 3;
// 이주 명령(runner-migrate.mjs)이 떠 있는 프로세스에 요구하는 단계. 감시기는 machine을 읽기만 하면 되고(1), 대시보드는 화면이
// 다섯 자리를 machine에 저장할 줄 알아야 한다(3 — 단계 3 미만으로 떠 있는 대시보드는 이주 뒤 다섯 자리를 machine에 저장하지
// 못하므로 이주 명령이 거절한다).
export const MIGRATE_WATCH_LEVEL = 1;
export const MIGRATE_DASHBOARD_LEVEL = 3;
// 주기 기록·요약 응답의 runtime에서 단계를 읽는다. 옛 코드가 남긴 기록(칸 없음)과 숫자 단계가 아닌 값은 0(표시 없음)이다.
export const slotsLevelOf = runtime =>
  Number.isInteger(runtime?.runnerSlots) && runtime.runnerSlots > 0 ? runtime.runnerSlots : 0;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// machine 칸의 모양. 있는데 객체가 아니거나, roles가 객체가 아니거나, fallback이 있는데 객체가 아니면 손상이다.
// 손으로 고치다 `machine: {}`·`machine: null`이 된 파일이 다섯 자리를 말없이 비우거나 프리셋으로 되돌리지 않고 멈춘다.
export function assertMachineShape(machine, where = '') {
  const ok = isObject(machine) && isObject(machine.roles) && (machine.fallback === undefined || isObject(machine.fallback));
  if (!ok) throw new Error(`실행 모델 설정 손상(machine 칸 모양)${where ? `: ${where}` : ''}`);
}

// machine 칸이 있는가(값이 참인지가 아니라 칸의 유무). readSettings를 거친 설정은 있으면 모양 검사를 통과한 객체다.
export const hasMachine = settings => settings != null && settings.machine !== undefined;

// 자리 값이 사는 곳. 기계 공통이면 {scope:'machine', roles, fallback}, 프리셋이면 {scope:'preset', preset, roles, fallback}.
// 프리셋 갈래는 지금까지의 식(settings.presets[preset].roles)과 같다. 없는 프리셋 확인은 부르는 쪽이 한다.
export function slotHome(settings, role, preset = settings.activePreset) {
  if (MACHINE_ROLES.includes(role) && hasMachine(settings)) {
    assertMachineShape(settings.machine);
    return {scope: 'machine', roles: settings.machine.roles, fallback: settings.machine.fallback ?? {}};
  }
  const value = settings.presets[preset];
  return {scope: 'preset', preset, roles: value.roles, fallback: value.fallback ?? {}};
}

// 활성 프리셋 기준의 집. 설정이 없거나 활성 프리셋이 없으면 null(지금까지 `settings?.presets?.[활성]?.roles`로 읽던 곳의 "값 없음").
export function activeSlotHome(settings, role) {
  if (!settings) return null;
  if (MACHINE_ROLES.includes(role) && hasMachine(settings)) return slotHome(settings, role);
  return settings.presets?.[settings.activePreset] ? slotHome(settings, role) : null;
}

// 읽은 값의 출처를 결과 객체에 붙이는 칸. 프리셋이면 지금 그대로 {preset}뿐이고(새 칸 없음), 기계 공통이면 {preset: null, scope: 'machine'}.
export const homeCells = home => home.scope === 'machine' ? {preset: null, scope: 'machine'} : {preset: home.preset};
// 시작·호출 기록에 남기는 칸. 프리셋이면 지금 그대로 {settingsPreset}뿐이고, 기계 공통이면 {settingsPreset: null, settingsScope: 'machine'}.
// settingsPreset을 읽어 판단하는 곳(발령 검사·한도 안내·검수자 선택·비교 보고서)은 작업자·검수자 기록만 보므로 null이어도 영향이 없다.
export const settingsCells = picked => picked?.scope === 'machine'
  ? {settingsPreset: null, settingsScope: 'machine'} : {settingsPreset: picked?.preset};

// 지금 쓰이는 값을 지금까지와 같은 "아홉 자리 한 벌" 꼴로 모은다(kadan runners show·대시보드). machine이 없으면 활성 프리셋 그대로다.
// machine이 있으면 다섯 자리와 세 대체 후보 목록은 machine 것만 싣는다 — 프리셋에 남은 옛 값은 쓰이지 않으므로 내지 않는다.
export function slotView(settings) {
  const preset = settings.presets[settings.activePreset];
  if (!hasMachine(settings)) return {roles: preset.roles, fallback: preset.fallback ?? {}};
  const machine = slotHome(settings, MACHINE_ROLES[0]);
  const others = source => Object.fromEntries(Object.entries(source ?? {}).filter(([role]) => !MACHINE_ROLES.includes(role)));
  const pick = (source, roles) =>
    Object.fromEntries(roles.filter(role => source[role] != null).map(role => [role, source[role]]));
  return {roles: {...others(preset.roles), ...pick(machine.roles, MACHINE_ROLES)},
    fallback: {...others(preset.fallback), ...pick(machine.fallback, MACHINE_FALLBACK_ROLES)}};
}

// machine이 있는 파일에서 프리셋에 남아 있는 다섯 자리 값·대체 후보(쓰이지 않는 값). 옛 코드가 적었거나 손으로 남긴 것이다.
export function presetLeftovers(settings) {
  if (!hasMachine(settings)) return [];
  return Object.entries(settings.presets ?? {}).flatMap(([name, preset]) => {
    const slots = [...MACHINE_ROLES.filter(role => preset?.roles?.[role] != null),
      ...MACHINE_ROLES.filter(role => preset?.fallback?.[role] != null).map(role => `${role} 대체 후보`)];
    return slots.length ? [{preset: name, slots}] : [];
  });
}
export function leftoverWarning(settings) {
  const left = presetLeftovers(settings);
  if (!left.length) return null;
  return `프리셋 ${left.map(item => `${item.preset}(${item.slots.join(', ')})`).join(' · ')}에 기계 공통 자리 값이 남아 있다 — `
    + '쓰이지 않는다(슈퍼감독·감시 AI·시니어·설명 AI·비서는 machine 칸에서 읽는다)';
}

// ── 쓰기 쪽 판정(PR 2). 값 검사·저장은 runner-settings.mjs·runner-machine.mjs가 한다.
// 이 자리의 쓰기가 machine으로 가는가. machine 칸이 있고 다섯 자리 중 하나면 machine 객체를, 아니면 null(지금처럼 프리셋에 쓴다)을 돌려준다.
// 기계 공통 자리에 프리셋 이름을 주면 거절한다: 그 값은 어느 프리셋에도 살지 않는다. 부르는 쪽은 새 프리셋을 만들기 전에 이 함수를 부른다.
export function machineWriteHome(settings, role, preset) {
  if (!hasMachine(settings) || !MACHINE_ROLES.includes(role)) return null;
  if (preset != null)
    throw new Error(`기계 공통 자리(${role})는 프리셋을 받지 않는다 — --preset 없이 쓴다(슈퍼감독·감시 AI·시니어·설명 AI·비서는 설정의 machine 칸에 산다)`);
  assertMachineShape(settings.machine);
  return settings.machine;
}

// 프리셋 한 벌(roles·fallback)에 든 기계 공통 자리의 이름. 값은 자리 이름, 대체 후보는 '<자리> 대체 후보'.
export function machineSlotsIn(preset) {
  return [...MACHINE_ROLES.filter(role => preset?.roles?.[role] != null),
    ...MACHINE_ROLES.filter(role => preset?.fallback?.[role] != null).map(role => `${role} 대체 후보`)];
}
// 프리셋 한 벌에서 기계 공통 자리(값·대체 후보)를 뺀 새 객체. 다른 칸(label)과 fallback 칸의 유무는 그대로다.
export function withoutMachineSlots(preset) {
  const others = source => Object.fromEntries(Object.entries(source ?? {}).filter(([role]) => !MACHINE_ROLES.includes(role)));
  return {...preset, roles: others(preset.roles), ...(preset.fallback !== undefined ? {fallback: others(preset.fallback)} : {})};
}
// machine 칸이 있는 파일에서 프리셋이 다루는 네 자리만 남긴다(내보내기·복제). machine이 없으면 받은 그대로다.
export const presetSlotsOnly = (settings, preset) => hasMachine(settings) ? withoutMachineSlots(preset) : preset;
