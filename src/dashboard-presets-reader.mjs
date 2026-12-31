// Why: 늘 켜진 외부 화면이 자주 부르는 프리셋 읽기 창구다. 실행기 표·이력·화면 모델은 계산하지 않고
// 설정 파일 한 번, 업무 증분 읽기, 대시보드 상태표의 확정 인계 묶음만 쓴다. 10배 이력에서도 바뀐 업무·새 사건만 다시
// 적용한다(업무 head 대조와 열린 업무의 책임자 계산은 업무 수에, 인계 읽기는 확정 인계 수에 비례한다).
import {readSettings, HARD_ROLE} from './runner-settings.mjs';
import {withDashState, ROW} from './dashboard-state-store.mjs';
import {storageMode, storageSnapshot} from './storage.mjs';
import {readLedger} from './ledger.mjs';
import {createDashboardStoreReader} from './dashboard-store-reader.mjs';
import {effectiveWorkOwner} from './handover-state.mjs';
import {sessionName} from './cli-basics.mjs';

export const MAX_PRESET_SESSIONS = 64;
const SLOTS = ['conductor', 'worker', HARD_ROLE, 'reviewer'];
const OPEN_STATUSES = new Set(['open', 'hold']);
// sessionName은 남는 글자가 없으면 프로세스를 끝낸다(die). 요청 값이 그 길에 가지 않게 먼저 거른다.
const NAME_CHAR = /[\p{L}\p{N}\p{Extended_Pictographic}_]/u;

export function roleOfSession(session) {
  const role = session.replace(/^kadan-/, '');
  return NAME_CHAR.test(role) && sessionName(role) === session ? role : null;
}

// 설정 값은 통째로 펼치지 않고 보일 칸만 고른다(실행 명령 틀은 싣지 않는다).
// 모양이 틀린 값은 내보내지 않고 설정 손상으로 알린다. 오류에는 위치만 적는다(파일에 적힌 값을 싣지 않는다).
const damaged = message => new Error(`실행 모델 설정 손상: ${message}`);
const isGroup = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// runner·model은 필수 글자다. 강도(effort)는 없거나 null일 수 있고, 있으면 글자다.
function pick(value, where) {
  const {runner, model, effort} = value ?? {};
  if (![runner, model].every(text => typeof text === 'string' && text.trim())) {
    throw damaged(`${where}에 runner·model 글자가 필요합니다`);
  }
  if (effort != null && !(typeof effort === 'string' && effort.trim())) {
    throw damaged(`${where}의 강도(effort)는 글자로 적거나 칸을 빼야 합니다`);
  }
  return {runner, model, effort};
}

function presetView(name, preset, activePreset) {
  if (!isGroup(preset)) throw damaged(`프리셋 ${name}의 값이 { } 꼴이 아닙니다`);
  // 설명은 없거나 null이면 이름을 쓴다. 빈 글자는 그대로 받는다.
  if (preset.label != null && typeof preset.label !== 'string') {
    throw damaged(`프리셋 ${name}의 설명(label)은 글자로 적거나 칸을 빼야 합니다`);
  }
  // 묶음은 칸을 뺐을 때만 빈 것으로 본다. null이라고 적은 묶음은 틀린 모양이다.
  if (preset.roles !== undefined && !isGroup(preset.roles)) {
    throw damaged(`프리셋 ${name}의 역할 값(roles)이 { } 꼴이 아닙니다`);
  }
  if (preset.fallback !== undefined && !isGroup(preset.fallback)) {
    throw damaged(`프리셋 ${name}의 대체 후보(fallback)가 { } 꼴이 아닙니다`);
  }
  // 역할 자리만 비어 있을 수 있다(없음·null). 대체 후보 목록 안의 값은 모두 채워져 있어야 한다.
  const roles = Object.fromEntries(SLOTS.map(slot => {
    const value = preset.roles?.[slot] ?? null;
    return [slot, value === null ? null : pick(value, `프리셋 ${name}의 ${slot} 자리`)];
  }));
  const fallback = {};
  for (const slot of SLOTS) {
    const list = preset.fallback?.[slot] ?? [];
    if (!Array.isArray(list)) throw damaged(`프리셋 ${name}의 ${slot} 대체 후보가 [ ] 목록이 아닙니다`);
    if (list.length) {
      fallback[slot] = list.map((item, index) =>
        pick(item, `프리셋 ${name}의 ${slot} 대체 후보 ${index + 1}번`));
    }
  }
  return {name, label: preset.label ?? name, active: name === activePreset, roles, fallback};
}

// names는 지금 설정의 프리셋 이름이다. 설정 파일이 없으면 빈 집합, 못 읽었으면 null(모름).
function readSettingsPart(home) {
  try {
    const value = readSettings(home);
    if (!value) return {settings: null, names: new Set()};
    const {revision, activePreset, compare, presets} = value;
    return {
      settings: {revision, activePreset,
        compare: {enabled: compare?.enabled ?? false, presets: compare?.presets ?? []},
        presets: Object.entries(presets)
          .map(([name, preset]) => presetView(name, preset, activePreset))},
      names: new Set(Object.keys(presets)),
    };
  } catch (error) {
    // JSON 해석 오류 문구에는 파일 내용 조각(실행 명령일 수 있다)이 섞이므로 싣지 않는다.
    const settingsError = error instanceof SyntaxError
      ? '실행 모델 설정 손상: JSON 해석 실패' : String(error.message).split('\n')[0];
    return {settings: null, settingsError, names: null};
  }
}

function workView(work, names) {
  const preset = work.preset || null;
  return {key: work.key, title: work.title, status: work.status, preset,
    presetSource: !preset ? 'default' : work.presetAuto === true ? 'auto' : 'explicit',
    // 설정을 못 읽었으면 없는 이름이라고 단정하지 않는다.
    presetMissing: Boolean(preset && names && !names.has(preset))};
}

// 요청한 역할마다 지금 책임자(인계 반영)인 열린 업무를 업무 키 순으로 모은다.
function openWorksByRole(home, readWorks, roles) {
  // 책임자 계산(effectiveWorkOwner)이 원장에서 쓰는 것은 확정 인계(handover phase=transferred)뿐이다.
  // 원장 배열 대신 상태표의 확정 인계 묶음만 읽고, 업무와 같은 캐시 잠금·같은 원본 시점에서 읽는다.
  // 데이터가 10배면? 확정 인계 사건 수에만 비례(수백 건, 묶음 범위 조회), 원장 크기와 무관하고 상주 없음.
  // 저장소가 없는 홈·손상 원장은 옛 계산(같은 snapshot의 원장 전체 읽기, 상주 없음)을 쓴다.
  const got = storageMode(home) === 'none' ? null : withDashState(home, view => (view.corrupt ? null
    : storageSnapshot(home, () => ({works: readWorks(), entries: view.rows(ROW.transferred)}))));
  const {works, entries} = got ?? storageSnapshot(home, () => ({works: readWorks(), entries: readLedger(home)}));
  const found = new Map(roles.map(role => [role, []]));
  for (const work of works) {
    if (OPEN_STATUSES.has(work.status)) found.get(effectiveWorkOwner(work, entries))?.push(work);
  }
  for (const list of found.values()) list.sort((a, b) => (a.key < b.key ? -1 : 1));
  return found;
}

// readWorks: 대시보드 서버는 요약과 같은 업무 기억을 넘긴다. 없으면 자기 증분 읽기를 만든다.
export function createDashboardPresetsReader(home, {
  readWorks = createDashboardStoreReader(home, 'works', {facts: true}).readRows, now = Date.now,
} = {}) {
  return url => {
    const requested = url.searchParams.getAll('session');
    if (requested.length > MAX_PRESET_SESSIONS) {
      throw Object.assign(new Error(
        `session은 최대 ${MAX_PRESET_SESSIONS}개까지 줄 수 있습니다: ${requested.length}개`),
      {status: 400});
    }
    const sessions = [...new Set(requested)]
      .map(session => ({session, role: roleOfSession(session)}));
    const {settings, settingsError, names} = readSettingsPart(home);
    const roles = sessions.map(item => item.role).filter(role => role !== null);
    const works = roles.length ? openWorksByRole(home, readWorks, roles) : new Map();
    return {
      collectedAt: new Date(now()).toISOString(),
      settings,
      ...(settingsError ? {settingsError} : {}),
      sessions: sessions.map(({session, role}) => role === null
        ? {session, role, works: [], error: '세션 이름 규칙 밖'}
        : {session, role, works: works.get(role).map(work => workView(work, names))}),
    };
  };
}
