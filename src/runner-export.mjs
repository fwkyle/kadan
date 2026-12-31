// 프리셋 한 벌 내보내기·가져오기(PR1b). 파일에는 프리셋(roles·fallback·label)과 쓰는 실행기 이름만 담고,
// 실행기 명령 틀·경로·계정·revision·즐겨찾기는 싣지 않는다. 가져오기는 프리셋 한 벌만 더하고 받는 쪽 전역 규칙은 바꾸지 않는다.
// 설정에 machine 칸이 있으면(기계 공통 다섯 자리가 프리셋 밖에 산다) 프리셋 한 벌은 네 자리와 그 대체 후보뿐이다: 내보내기는 네 자리만
// 싣고, 가져오기는 파일에 든 다섯 자리를 이 기계의 검사 전에 걸러 내고 알린다. machine 칸이 없으면 지금처럼 아홉 자리를 다룬다.
import fs from 'node:fs';
import path from 'node:path';
import {NAME_PATTERN} from './runner-table.mjs';
import {assertComparePresetMutable} from './compare-policy.mjs';
import {MACHINE_ROLES, hasMachine, presetSlotsOnly} from './runner-slots.mjs';
import {
  EXPLAIN_MAX_ATTEMPTS, HARD_ROLE, SECRETARY_ROLE, SETTINGS_ROLES, assertHardFallbackHasSlot, assertSeniorShape, change, checkChoice, checkNewPresetName,
  findBlocked, readSettings, runnerChoices, seniorList,
} from './runner-settings.mjs';

export const EXPORT_FORMAT = 'kadan-runner-export';
export const EXPORT_VERSION = 1;
const MAX_IMPORT_BYTES = 1024 * 1024;
// 화면 업로드 상한: 실제 내보내기 파일은 프리셋 한 벌이라 수 KB(역할 7개·후보 포함 약 2~4KB)다. 16배 여유를 두고 64KB로 자른다.
export const MAX_UPLOAD_BYTES = 64 * 1024;

// 접두어별 최소 모양(합성 기준): GitHub 토큰 / 파인그레인 PAT / OpenAI·Anthropic 키 / Slack 토큰 / AWS 액세스 키 ID / Google API 키.
const TOKEN_SHAPES = ['gh[pousr]_[A-Za-z0-9]{30,}', 'github_pat_[A-Za-z0-9_]{20,}', 'sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}',
  'xox[abpr]-[A-Za-z0-9-]{10,}', '(?:AKIA|ASIA)[A-Z0-9]{16}', 'AIza[A-Za-z0-9_-]{30,}'];

// 내보내기에 실리면 안 되는 개인정보 꼴. 걸린 값은 출력하지 않고 칸 이름과 종류만 알린다.
const PRIVATE_PATTERNS = [
  ['개인 경로(사용자 폴더)', new RegExp(['', 'Users', ''].join('/'))], ['개인 경로(/home/)', /\/home\//], ['홈 경로(~/)', /~\//],
  ['홈 변수($HOME)', /\$\{?HOME\b/], ['윈도 경로', /[A-Za-z]:\\/], ['이메일', /[^\s@]+@[^\s@]+\.[^\s@]+/],
  // 토큰은 접두어 바로 앞이 영문자·숫자가 아닐 때(문자열 처음, _ - / 공백 뒤) 접두어별 최소 모양으로 찾는다. 숫자 포함 여부는 조건이 아니다.
  // `prod_ghp_…`는 잡고 `desk-…`의 sk-처럼 단어 안쪽은 잡지 않는다.
  ['토큰 꼴', new RegExp(`(?<![A-Za-z0-9])(?:${TOKEN_SHAPES.join('|')})`)],
];

// 값 전체(키 포함)를 훑어 개인정보 꼴이 있는 칸을 찾는다. 반환: [{at, kind}]
// 위치(at)에는 키·값 원문을 넣지 않는다: 형식이 정한 칸 이름만 쓰고, 그 밖의 키(families의 계열 이름 등)는 순번 [n]으로 적는다.
const SAFE_KEYS = new Set(['format', 'version', 'createdAt', 'kadanVersion', 'preset', 'name', 'label', 'roles', 'fallback', 'runners',
  'families', 'blocked', 'fromGlobal', 'runner', 'model', 'effort', 'reason', ...SETTINGS_ROLES]);
export function findPrivate(value, at = '$') {
  const hits = [];
  const scan = (text, where) => { for (const [kind, re] of PRIVATE_PATTERNS) if (re.test(text)) hits.push({at: where, kind}); };
  const walk = (v, where) => {
    if (typeof v === 'string') scan(v, where);
    else if (Array.isArray(v)) v.forEach((item, i) => walk(item, `${where}[${i}]`));
    else if (v && typeof v === 'object') Object.entries(v).forEach(([key, item], i) => {
      const here = SAFE_KEYS.has(key) ? `${where}.${key}` : `${where}[${i}]`;
      scan(key, `${here}(키)`);
      walk(item, here);
    });
  };
  walk(value, at);
  return hits;
}
const describeHits = hits => hits.map(h => `${h.at}(${h.kind})`).join(', ');

const pickChoice = ({runner, model, effort}) => ({runner, model, ...(effort != null ? {effort} : {})});

// 프리셋의 모든 값 자리: 역할 값(시니어는 목록)과 대체 후보. where는 사람이 읽는 위치.
function slots(preset) {
  const out = [];
  for (const [role, value] of Object.entries(preset.roles ?? {})) {
    const list = role === 'senior' ? seniorList(value) : [value];
    list.forEach((v, i) => out.push({role, value: v, where: role === 'senior' ? `senior ${i + 1}번` : role}));
  }
  for (const [role, list] of Object.entries(preset.fallback ?? {}))
    list.forEach((v, i) => out.push({role, value: v, where: `${role} 대체 후보 ${i + 1}번`}));
  return out;
}

let kadanVersion;
function currentVersion() {
  if (kadanVersion === undefined) {
    try { kadanVersion = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? null; }
    catch { kadanVersion = null; }
  }
  return kadanVersion;
}

// 프리셋 한 벌을 내보낼 값으로 만든다. 설정·원장은 읽기만 한다. 개인정보 꼴이 있으면 파일이 될 값을 돌려주지 않고 거절한다.
export function exportPreset(home, {name, now = () => new Date()}) {
  const settings = readSettings(home);
  if (!settings) throw new Error('실행 모델 설정이 없다 — kadan runners init 먼저');
  if (typeof name !== 'string' || !Object.hasOwn(settings.presets, name)) throw new Error(`없는 프리셋: ${name ?? '(없음)'}`);
  // machine 칸이 있는 파일에서는 프리셋에 남아 있는 다섯 자리 값·대체 후보를 싣지 않는다(쓰는 실행기 목록도 네 자리 기준이 된다).
  const preset = presetSlotsOnly(settings, settings.presets[name]);
  const roles = Object.fromEntries(Object.entries(preset.roles ?? {}).map(([role, value]) =>
    [role, role === 'senior' ? seniorList(value).map(pickChoice) : pickChoice(value)]));
  const fallback = Object.fromEntries(Object.entries(preset.fallback ?? {}).map(([role, list]) => [role, list.map(pickChoice)]));
  const used = slots({roles, fallback}).map(s => s.value.runner);
  const out = {
    format: EXPORT_FORMAT, version: EXPORT_VERSION, createdAt: now().toISOString(), kadanVersion: currentVersion(),
    preset: {name, label: preset.label ?? name, roles, fallback},
    runners: Object.keys(settings.runners).filter(r => used.includes(r)),
    families: settings.families ?? {},
    blocked: (settings.blocked ?? []).map(({model, roles: only, fromGlobal, reason}) =>
      ({model, ...(only ? {roles: only, ...(fromGlobal ? {fromGlobal: true} : {})} : {}), reason})),
  };
  const hits = findPrivate(out, 'export');
  if (hits.length)
    throw new Error(`내보내기 중단: 개인정보 꼴이 있어 파일을 만들지 않았다 — ${describeHits(hits)}. 해당 칸을 고친 뒤 다시 내보낸다`);
  return out;
}

// --out 파일 쓰기. KADAN_HOME 안과 이미 있는 파일은 거절한다.
export function writeExportFile(home, out, text) {
  const target = path.resolve(out);
  const real = path.join(fs.realpathSync(path.dirname(target)), path.basename(target));
  const homeReal = fs.existsSync(home) ? fs.realpathSync(home) : path.resolve(home);
  const rel = path.relative(homeReal, real);
  if (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) throw new Error(`KADAN_HOME 안에는 내보내기 파일을 쓰지 않는다: ${real}`);
  try { fs.writeFileSync(real, text, {flag: 'wx'}); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error(`이미 있는 파일이라 덮어쓰지 않는다: ${real}`);
    throw error;
  }
  return real;
}

// 가져올 파일 읽기(크기 상한·JSON 검사).
export function parseExportText(text, limit = MAX_IMPORT_BYTES) {
  const size = Buffer.byteLength(text);
  if (size > limit) throw new Error(`가져올 파일이 너무 크다(${size}바이트, 상한 ${limit})`);
  try { return JSON.parse(text); }
  catch { throw new Error('가져올 파일이 JSON이 아니다'); }
}
export function readExportFile(file) {
  const size = fs.statSync(file).size;
  if (size > MAX_IMPORT_BYTES) throw new Error(`가져올 파일이 너무 크다(${size}바이트, 상한 ${MAX_IMPORT_BYTES})`);
  return parseExportText(fs.readFileSync(file, 'utf8'));
}

const isPlain = v => v && typeof v === 'object' && !Array.isArray(v);
function cleanChoice(v, where) {
  if (!isPlain(v) || typeof v.runner !== 'string' || typeof v.model !== 'string' || (v.effort != null && typeof v.effort !== 'string'))
    throw new Error(`파일 형식 오류: ${where}는 {runner, model[, effort]}여야 한다`);
  // 값은 거절 때 안내하는 명령에 들어가므로 이름 규칙 밖이면 안내를 만들기 전에 전체 거절한다(값 원문은 출력하지 않는다).
  for (const key of ['runner', 'model', 'effort'])
    if (v[key] != null && !NAME_PATTERN.test(v[key])) throw new Error(`파일의 값이 이름 규칙 밖이다: ${where}.${key} — 실행기·모델·강도에는 영문·숫자·./-[]만 쓴다`);
  for (const [key, label] of [['runner', '실행기 이름은'], ['model', '모델 이름은'], ['effort', '강도는']])
    if (v[key]?.startsWith('-'))
      throw new Error(`파일의 값이 이름 규칙 밖이다: ${where}.${key} — ${label} \`-\`로 시작할 수 없다(실행 명령에서 옵션으로 읽힌다)`);
  return pickChoice(v);
}

// 1단계: format·version과 모양. 모르는 칸은 버리고 알려진 칸만 새 객체로 옮긴다(파일의 객체를 그대로 저장하지 않는다).
function readExport(data) {
  // 개인정보 꼴을 먼저 본다: 뒤의 모양 오류 메시지가 파일의 키·값을 되풀이하기 전에 막는다.
  const hits = findPrivate(data, 'file');
  if (hits.length) throw new Error(`가져오기 거절: 파일에 개인정보 꼴이 있다 — ${describeHits(hits)}. 보낸 사람에게 고친 파일을 받는다`);
  if (!isPlain(data) || data.format !== EXPORT_FORMAT) throw new Error(`가져올 수 없는 파일: format이 ${EXPORT_FORMAT}이 아니다`);
  if (data.version !== EXPORT_VERSION) throw new Error(`지원하지 않는 version — 이 카단은 ${EXPORT_VERSION}만 읽는다`);
  const p = data.preset;
  if (!isPlain(p) || typeof p.name !== 'string' || !isPlain(p.roles)) throw new Error('파일 형식 오류: preset.name·preset.roles가 필요하다');
  if (p.label != null && (typeof p.label !== 'string' || p.label.length > 200)) throw new Error('파일 형식 오류: preset.label은 200자 이하 글이어야 한다');
  const roles = {};
  Object.entries(p.roles).forEach(([role, value], i) => {
    if (!SETTINGS_ROLES.includes(role)) throw new Error(`파일 형식 오류: 모르는 역할 roles[${i}]`);
    if (role === 'senior') {
      const list = (Array.isArray(value) ? value : [value]).map((v, i) => cleanChoice(v, `roles.senior[${i}]`));
      try { assertSeniorShape(list); } catch (error) { throw new Error(`파일 형식 오류: ${error.message}`); }
      roles.senior = list;
    } else roles[role] = cleanChoice(value, `roles.${role}`);
  });
  const fallback = {};
  Object.entries(p.fallback ?? {}).forEach(([role, list], i) => {
    // 알려진 역할 이름(형식이 정한 고정 이름)만 그대로 쓰고, 모르는 키는 위치 번호로만 알린다.
    if (!SETTINGS_ROLES.includes(role)) throw new Error(`파일 형식 오류: 모르는 역할 fallback[${i}]`);
    if (role === 'senior' || role === SECRETARY_ROLE) throw new Error(`파일 형식 오류: 대체 후보를 둘 수 없는 역할 fallback.${role}`);
    if (!Array.isArray(list)) throw new Error(`파일 형식 오류: fallback.${role}은 목록이어야 한다`);
    if (role === 'explain' && list.length + 1 > EXPLAIN_MAX_ATTEMPTS) throw new Error(`파일 형식 오류: 설명 AI 대체 후보는 ${EXPLAIN_MAX_ATTEMPTS - 1}개까지다`);
    if (list.length) {
      fallback[role] = list.map((v, j) => cleanChoice(v, `fallback.${role}[${j}]`));
      if (new Set(fallback[role].map(v => JSON.stringify(v))).size !== list.length)
        throw new Error('같은 폴백 항목이 두 번 있다');
    }
  });
  // 어려운 일 작업자 자리가 비어 있으면 그 대체 후보만 남은 파일은 받지 않는다(화면 저장도 이 길을 지난다).
  try { assertHardFallbackHasSlot(Boolean(roles[HARD_ROLE]), fallback[HARD_ROLE]); }
  catch (error) { throw new Error(`파일 형식 오류: ${error.message}`); }
  const families = data.families ?? {}, blocked = data.blocked ?? [], runners = data.runners ?? [];
  if (!isPlain(families) || !Object.values(families).every(v => Array.isArray(v) && v.every(x => typeof x === 'string')))
    throw new Error('파일 형식 오류: families는 {계열: [앞머리,…]}여야 한다');
  if (!Array.isArray(blocked) || !blocked.every(b => isPlain(b) && typeof b.model === 'string')) throw new Error('파일 형식 오류: blocked는 {model,…} 목록이어야 한다');
  if (!Array.isArray(runners) || !runners.every(r => typeof r === 'string' && NAME_PATTERN.test(r))) throw new Error('파일 형식 오류: runners는 이름 목록이어야 한다');
  return {
    preset: {label: p.label ?? p.name, roles, fallback}, name: p.name, families, blocked, runners,
  };
}

// 3단계: 이 기계에 없는 실행기·모델·강도를 전부 모으고, 고치는 명령을 붙인다. 모은 게 없으면 null.
function missingReport(next, preset, readCodexModels) {
  const runnerLines = new Map(), needs = new Map(), gaps = [], other = [];
  const choicesOf = new Map();
  const rank = {runner: 0, model: 1, effort: 2};
  const need = (runner, model, why, where, effort, have) => {
    const key = `${runner}\0${model}`;
    const item = needs.get(key) ?? {runner, model, why, where: [], efforts: new Set(have ?? [])};
    item.where.push(where);
    if (effort != null) item.efforts.add(effort);
    if (rank[why] < rank[item.why]) item.why = why;
    needs.set(key, item);
  };
  for (const {role, value, where} of slots(preset)) {
    const spec = next.runners[value.runner];
    if (!spec?.spawn) {
      runnerLines.set(value.runner, [...(runnerLines.get(value.runner) ?? []), where]);
      need(value.runner, value.model, 'runner', where, value.effort);
      continue;
    }
    if (!choicesOf.has(value.runner)) {
      try { choicesOf.set(value.runner, runnerChoices(next, value.runner, readCodexModels ? {readCodexModels} : {})); }
      catch (error) { choicesOf.set(value.runner, null); gaps.push(`${value.runner}: ${error.message} — ${spec.catalog ? 'codex를 한 번 실행해 모델 목록을 만든 뒤' : '목록을 확인한 뒤'} 다시`); }
    }
    const choices = choicesOf.get(value.runner);
    if (!choices) continue;
    if (!choices.has(value.model)) {
      if (spec.catalog) gaps.push(`${where}: ${value.runner} 모델 목록에 ${value.model}이 없다 — ${value.runner}를 최신으로 올려 한 번 실행해 목록을 갱신한 뒤 다시`);
      else need(value.runner, value.model, 'model', where, value.effort);
      continue;
    }
    const template = role === 'explain' ? spec.exec : spec.spawn;
    const takesEffort = typeof template === 'string' && template.includes('{effort}');
    const efforts = choices.get(value.model);
    if (takesEffort && value.effort != null && !efforts.includes(value.effort)) {
      if (spec.catalog) gaps.push(`${where}: ${value.runner}/${value.model}에 강도 ${value.effort}가 없다 — ${value.runner}를 최신으로 올려 목록을 갱신한 뒤 다시`);
      else need(value.runner, value.model, 'effort', where, value.effort, efforts);
      continue;
    }
    try { checkChoice(next, role, value, readCodexModels ? {readCodexModels} : {}, {checkBlocked: false}); }
    catch (error) { other.push(`${where}: ${error.message}`); }
  }
  if (!runnerLines.size && !needs.size && !gaps.length && !other.length) return null;
  const lines = ['가져오기 거절: 이 기계에 아직 없는 것이 있다. 설정은 바뀌지 않았다. 아래를 모두 등록한 뒤 import를 다시 실행한다 (N은 그때그때 kadan runners show의 revision)'];
  for (const [runner, where] of runnerLines)
    lines.push(`- 등록되지 않은 실행기: ${runner} (쓰는 곳: ${where.join(', ')})`,
      `  → kadan runners runner ${runner} --spawn '<명령 틀>' --revision N --reason <이유>`);
  for (const item of needs.values()) {
    const efforts = [...item.efforts];
    const label = {runner: '모델 등록(실행기 등록 뒤)', model: '등록되지 않은 모델', effort: '등록되지 않은 강도'}[item.why];
    lines.push(`- ${label}: ${item.runner}/${item.model} (쓰는 곳: ${item.where.join(', ')})`,
      `  → kadan runners model ${item.runner} ${item.model} --efforts ${efforts.length ? efforts.join(',') : '<강도,…>'} --revision N --reason <이유>`);
  }
  for (const g of gaps) lines.push(`- ${g}`);
  for (const o of other) lines.push(`- ${o}`);
  return lines.join('\n');
}

// 받는 쪽 전역 규칙과 파일의 규칙이 어떻게 다른지(정보만, 적용하지 않는다).
function ruleDifferences(next, file) {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const mine = next.families ?? {}, theirs = file.families;
  // fromGlobal(전역 차단에서 일부만 풀고 남은 항목)은 역할 목록이 같아도 막는 범위가 다르다(자유 세션도 막는다).
  const blockKey = b => !b.roles ? b.model
    : `${b.model}@${[...b.roles].sort().join(',')}${b.fromGlobal ? '+fromGlobal' : ''}`;
  const myBlocked = new Map((next.blocked ?? []).map(b => [blockKey(b), b])), fileBlocked = new Map(file.blocked.map(b => [blockKey(b), b]));
  const diff = {
    families: {
      onlyInFile: Object.keys(theirs).filter(k => !Object.hasOwn(mine, k)),
      onlyHere: Object.keys(mine).filter(k => !Object.hasOwn(theirs, k)),
      different: Object.keys(theirs).filter(k => Object.hasOwn(mine, k) && !same(mine[k], theirs[k])),
    },
    blocked: {
      onlyInFile: [...fileBlocked.keys()].filter(k => !myBlocked.has(k)),
      onlyHere: [...myBlocked.keys()].filter(k => !fileBlocked.has(k)),
    },
    runners: {notRegisteredHere: file.runners.filter(r => !next.runners[r]?.spawn)},
  };
  diff.identical = Object.values(diff).every(group => Object.values(group).every(list => !list.length));
  return diff;
}

// 받은 한 벌(파일 값 그대로)의 roles·fallback에 있는 기계 공통 자리의 **키**. 값이 비어 있어도(빈 목록·null·빈 객체) 키가 있으면 센다:
// 형식 읽기(readExport)가 빈 대체 후보 목록을 버리므로, 읽은 뒤에 세면 "감시 AI 대체 후보를 비워라"가 거절 검사에 닿지 않고
// 저장 성공으로 끝난다(아무것도 안 바뀐 채). 값은 자리 이름, 대체 후보는 '<자리> 대체 후보'.
function machineKeysIn(data) {
  const keys = source => isPlain(source) ? MACHINE_ROLES.filter(role => Object.hasOwn(source, role)) : [];
  return isPlain(data?.preset) ? [...keys(data.preset.roles), ...keys(data.preset.fallback).map(role => `${role} 대체 후보`)] : [];
}
// 받은 한 벌에서 기계 공통 자리의 키를 뺀 새 값(형식 읽기 전에 쓴다). roles·fallback이 객체가 아니면 그대로 둔다(형식 오류는 읽기가 알린다).
function withoutMachineKeys(data) {
  const strip = source => isPlain(source) ? Object.fromEntries(Object.entries(source).filter(([role]) => !MACHINE_ROLES.includes(role))) : source;
  const {preset} = data;
  return {...data, preset: {...preset, roles: strip(preset.roles), ...(preset.fallback !== undefined ? {fallback: strip(preset.fallback)} : {})}};
}

// 프리셋 한 벌을 더하거나 명시적으로 교체한다. 형식 → 이름 → 선택지 → 차단 → 계열 검사 뒤 한 번 저장한다.
// 활성 프리셋 이름·실행기 표·계열 규칙·차단·즐겨찾기는 바꾸지 않는다.
// machineSlots: machine 칸이 있는 파일에 다섯 자리의 키가 든 한 벌이 왔을 때(값이 비어 있어도 키가 있으면 같다).
// 'drop'(파일 가져오기)은 형식 읽기와 이 기계의 모델·차단 검사 전에 걸러 내고 버린 자리를 결과의 dropped로 알린다 — 다른 기계의 프리셋을
// 옮기려는 것이라 버리는 것이 뜻에 맞고, 검사 뒤에 거르면 여기 없는 감시 AI 모델 때문에 통째로 거절된다. 'reject'(화면의 프리셋 저장)는
// 거절한다 — 옛 화면이 보낸 것이라 조용히 버리면 고친 값을 잃는다. 거절·거르기는 형식 읽기보다 먼저다.
// machine 칸의 유무는 잠금 밖에서 먼저 읽고, 저장 잠금 안에서 그대로인지 다시 본다(그 사이에 바뀌었으면 다시 읽고 저장하라고 거절한다).
export function importPreset(home, {data, as, replace = false, machineSlots = 'drop', readCodexModels, ...meta}) {
  if (as != null && typeof as !== 'string') throw new Error('--as에는 새 이름이 필요하다');
  let machineNow = false;
  try { machineNow = hasMachine(readSettings(home)); } catch { /* 설정 손상은 아래 공통 저장 경로가 알린다 */ }
  const machineKeys = machineNow ? machineKeysIn(data) : [];
  if (machineKeys.length && machineSlots === 'reject')
    throw new Error(`화면을 새로 고치세요 — 이 설정은 기계 공통 자리를 프리셋에 두지 않는다(받은 한 벌에 든 기계 공통 자리: ${machineKeys.join(', ')}). `
      + '슈퍼감독·감시 AI·시니어·설명 AI·비서는 기계 공통 저장으로 쓴다. 저장된 것은 없다');
  const file = readExport(machineKeys.length ? withoutMachineKeys(data) : data);
  let differences, dropped;
  const next = change(home, {...meta, action: 'preset-import'}, settings => {
    const name = as ?? file.name;
    assertComparePresetMutable(settings, name);
    // 이름 원문은 --as(호출자 입력)이거나 이 기계에 이미 있는 이름일 때만 출력한다. 파일에서 온 이름은 고정 문구로만 알린다.
    const known = as != null || Object.hasOwn(settings.presets, name);
    const tail = known ? `가져오려던 이름: ${name}` : '파일의 preset.name';
    const inner = known ? name : '(파일의 preset.name)';
    try {
      if (replace === true) {
        if (!Object.hasOwn(settings.presets, name)) throw new Error(`덮어쓸 프리셋이 없다: ${inner}`);
        checkNewPresetName({presets: {}}, name, inner);
      } else checkNewPresetName(settings, name, inner);
    }
    catch (error) {
      throw new Error(`${error.message} (${tail}) — 다른 이름으로 가져오려면 --as <새 이름>`);
    }
    if (hasMachine(settings) !== machineNow) throw new Error('설정이 바뀌었다(기계 공통 칸의 유무가 달라졌다) — 다시 읽고 저장');
    dropped = machineNow ? machineKeys : undefined;
    const preset = file.preset;
    const report = missingReport(settings, preset, readCodexModels);
    if (report) throw new Error(report);
    const blocked = slots(preset).map(({role, value, where}) => ({where, hit: findBlocked(settings, role, value.model), value})).filter(x => x.hit);
    if (blocked.length)
      throw new Error(`가져오기 거절: 이 기계에서 막은 모델이 있다 — ${blocked.map(b => `${b.where}: ${b.value.model} (${b.hit.reason})`).join('; ')}`);
    differences = ruleDifferences(settings, file);
    const before = settings.presets[name] ?? null;
    settings.presets[name] = structuredClone(preset);
    return {preset: name, source: file.name, replace, before, after: settings.presets[name], ...(dropped?.length ? {dropped} : {})};
  });
  const imported = as ?? file.name;
  return {imported, revision: next.revision, activePreset: next.activePreset, differences,
    warnings: next.warnings ?? [],
    // machine 칸이 있는 파일에서만 싣는다: 파일에서 걸러 낸 기계 공통 자리(없으면 빈 목록).
    ...(dropped ? {dropped} : {}),
    next: imported === next.activePreset ? '활성 프리셋을 교체했다. 다음 발령부터 적용된다.'
      : `활성 프리셋은 그대로다. 쓰려면 kadan runners preset ${imported} --revision ${next.revision} --reason <이유>`};
}
