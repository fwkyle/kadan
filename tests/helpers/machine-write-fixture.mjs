// 실행 모델 설정 "기계 공통(machine) 쓰기" 시험 자료(PR 2, 기대값 표 F1~F13).
// collectWrites()는 machine 칸이 없는 파일에 쓰기를 차례로 걸어 "파일 글자·설정 변경 사건·응답(거절 글 포함)"을 한 벌로 모은다.
// F1의 "origin/main과 같다" 대조에 쓴다: 이미 있던 공개 함수와 화면 주소만 써서, machine 쓰기를 모르는 코드에서도 돌아
// 기준값(tests/fixtures/machine-write-baseline.json)을 만들 수 있어야 한다.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {createWallServer} from '../../src/wall.mjs';
import {runnersCommand} from '../../src/runners-command.mjs';
import {exportPreset} from '../../src/runner-export.mjs';
import {readLedger} from '../../src/ledger.mjs';
import {c, homeWith, opsShaped} from './runner-slots-fixture.mjs';

export const REVISION = 121;
const sha = text => createHash('sha256').update(text).digest('hex');
export const fileText = home => fs.readFileSync(path.join(home, 'runner-settings.json'), 'utf8');
export const fileJson = home => JSON.parse(fileText(home));
const plain = value => JSON.parse(JSON.stringify(value ?? null));

// 명령 한 번: runnersCommand를 CLI와 같은 인자 꼴로 부른다. 사건은 record로 받아 시각 없이 모은다.
// events를 안 주면 collectWrites가 지금 모으는 단계의 목록(sink)에 쌓는다.
let sink = null;
export function command(home, argv, flags = {}, events = sink ?? []) {
  return runnersCommand(argv, {revision: REVISION, reason: '시험', ...flags}, {home, by: 'tester', record: entry => events.push(entry)});
}

// 화면 서버를 127.0.0.1에 잠깐 띄워 쓰기 주소를 부른다. 끝나면 닫고 듣는 포트가 남지 않았는지 확인한다.
export async function withWall(home, run) {
  const server = createWallServer(() => ({center: null, entries: readLedger(home), tree: [], ledgerLines: 0, collectedAt: new Date()}),
    {home, cacheSec: 0});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port, base = `http://127.0.0.1:${port}`;
  try {
    const token = (await (await fetch(base)).text()).match(/name="token" value="([a-f0-9]+)"/)[1];
    const post = async (pathname, fields = {}) => {
      const response = await fetch(base + pathname, {method: 'POST',
        headers: {'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', origin: base},
        body: new URLSearchParams({token, revision: String(REVISION), reason: '시험', ...fields})});
      const text = await response.text();
      let body; try { body = JSON.parse(text); } catch { body = text; }
      return {status: response.status, body};
    };
    return await run(post);
  } finally {
    await new Promise(resolve => server.close(resolve));
    const listeners = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN'], {encoding: 'utf8'});
    if (listeners.stdout.trim()) throw new Error(`검증 서버가 남아 있다: 127.0.0.1:${port}`);
    console.log(`검증 서버 종료: PID ${process.pid}, 127.0.0.1:${port}, lsof LISTEN 없음`);
  }
}
// 화면 주소로 쓴 사건은 원장에서 읽는다(시각 칸만 뺀다).
export const wallEvents = home => readLedger(home).filter(entry => entry.kind === 'runner-settings').map(({t: _t, ...rest}) => rest);

// 가져오기용 파일 값: 프리셋 B-x를 내보낸 꼴(아홉 자리 + 대체 후보).
export function exportedOf(settings, name = 'B-x') {
  const out = exportPreset(homeWith(settings, 'kadan-machine-write-export-'), {name, now: () => new Date('2026-01-02T03:04:05.000Z')});
  delete out.kadanVersion;
  return out;
}

// 아홉 자리 한 벌(화면의 프리셋 저장이 보내는 꼴): 프리셋 B에서 작업자 값과 감시 AI 값을 바꾼 것.
export function nineSlotSet(settings) {
  const preset = structuredClone(settings.presets.B);
  preset.roles.worker = c('claude', 'claude-t-opus', 'medium');
  preset.roles.watch = c('codex', 'gpt-t-luna', 'high');
  return preset;
}

const SOL = {runner: 'codex', model: 'gpt-t-sol', effort: 'high'};
// 명령 단계. 이름 → (home) => 결과. 단계마다 새 홈에서 돈다(서로 영향을 주지 않는다).
export const COMMAND_STEPS = {
  'set super': home => command(home, ['set', 'super'], {runner: 'claude', model: 'claude-t-sonnet', effort: 'high'}),
  'set watch': home => command(home, ['set', 'watch'], {runner: 'codex', model: 'gpt-t-luna', effort: 'low'}),
  'set watch(codex 아님)': home => command(home, ['set', 'watch'], {runner: 'claude', model: 'claude-t-sonnet', effort: 'high'}),
  'set watch(등록 밖 모델)': home => command(home, ['set', 'watch'], {runner: 'codex', model: 'gpt-t-none', effort: 'low'}),
  'set senior 한 명': home => command(home, ['set', 'senior'], SOL),
  'set senior 목록': home => command(home, ['set', 'senior'], {set: 'codex:gpt-t-sol:high,agy:gem-t-high'}),
  'set senior 목록(같은 항목 둘)': home => command(home, ['set', 'senior'], {set: 'codex:gpt-t-sol:high,codex:gpt-t-sol:low'}),
  'set explain': home => command(home, ['set', 'explain'], {runner: 'agy', model: 'gem-t-high'}),
  'set secretary': home => command(home, ['set', 'secretary'], {runner: 'codex', model: 'gpt-t-astra', effort: 'high'}),
  'set secretary --clear': home => command(home, ['set', 'secretary'], {clear: true}),
  'set super --clear': home => command(home, ['set', 'super'], {clear: true}),
  'set super --preset B-x': home => command(home, ['set', 'super'], {...SOL, preset: 'B-x'}),
  'set watch --preset 새이름': home => command(home, ['set', 'watch'], {runner: 'codex', model: 'gpt-t-luna', effort: 'low', preset: '새이름'}),
  'set senior 목록 --preset B-x': home => command(home, ['set', 'senior'], {set: 'agy:gem-t-xhigh', preset: 'B-x'}),
  'set conductor': home => command(home, ['set', 'conductor'], {runner: 'claude', model: 'claude-t-sonnet', effort: 'medium'}),
  'set worker': home => command(home, ['set', 'worker'], {runner: 'claude', model: 'claude-t-opus', effort: 'medium'}),
  'set worker(검수자와 같은 계열)': home => command(home, ['set', 'worker'], {runner: 'codex', model: 'gpt-t-astra', effort: 'high'}),
  'set worker-hard': home => command(home, ['set', 'worker-hard'], {runner: 'claude', model: 'claude-t-opus', effort: 'high'}),
  'set worker-hard --clear': home => command(home, ['set', 'worker-hard'], {clear: true}),
  'set reviewer': home => command(home, ['set', 'reviewer'], {runner: 'codex', model: 'gpt-t-astra', effort: 'high'}),
  'fallback super': home => command(home, ['fallback', 'super'], {set: 'codex:gpt-t-sol:high'}),
  'fallback watch': home => command(home, ['fallback', 'watch'], {set: 'codex:gpt-t-m3:low,codex:gpt-t-luna:high'}),
  'fallback watch(비움)': home => command(home, ['fallback', 'watch'], {set: ''}),
  'fallback watch(codex 아님)': home => command(home, ['fallback', 'watch'], {set: 'claude:claude-t-sonnet:high'}),
  'fallback explain': home => command(home, ['fallback', 'explain'], {set: 'agy:gem-t-xhigh'}),
  'fallback explain(둘)': home => command(home, ['fallback', 'explain'], {set: 'agy:gem-t-xhigh,agy:gem-t-high'}),
  'fallback senior': home => command(home, ['fallback', 'senior'], {set: 'codex:gpt-t-sol:high'}),
  'fallback secretary': home => command(home, ['fallback', 'secretary'], {set: 'codex:gpt-t-sol:high'}),
  'fallback watch --preset B-x': home => command(home, ['fallback', 'watch'], {set: 'codex:gpt-t-sol:low', preset: 'B-x'}),
  'fallback reviewer': home => command(home, ['fallback', 'reviewer'], {set: 'claude:claude-t-fable:high'}),
  'fallback worker-hard': home => command(home, ['fallback', 'worker-hard'], {set: 'codex:gpt-t-sol:high'}),
  'export B': home => { const out = command(home, ['export', 'B']); delete out.createdAt; delete out.kadanVersion; return out; },
  'preset add 복제 --from B': home => command(home, ['preset', 'add', '복제'], {from: 'B'}),
};

// 가져오기 단계: 파일을 홈 밖(자료 폴더)에 두고 CLI와 같은 길로 읽는다.
function importStep(change, flags) {
  return home => {
    const data = exportedOf(fileJson(home));
    change?.(data);
    const file = path.join(fs.mkdtempSync(path.join(path.dirname(home), 'kadan-machine-write-file-')), 'preset.json');
    fs.writeFileSync(file, JSON.stringify(data));
    return command(home, ['import', file], flags);
  };
}
export const IMPORT_STEPS = {
  'import --as 새것': importStep(null, {as: '새것'}),
  'import --replace': importStep(data => { data.preset.roles.worker = c('codex', 'gpt-t-astra', 'high'); data.preset.roles.watch = c('codex', 'gpt-t-sol', 'low'); },
    {replace: true}),
  'import(이름 겹침)': importStep(null, {}),
  'import(감시 AI 모델이 이 기계에 없음)': importStep(data => { data.preset.roles.watch = c('codex', 'gpt-t-elsewhere', 'low'); }, {as: '새것'}),
  'import(작업자 모델이 이 기계에 없음)': importStep(data => { data.preset.roles.worker = c('codex', 'gpt-t-elsewhere', 'low'); }, {as: '새것'}),
};

// 비교 모드가 켜진 파일(B·B-x 비교 중, 활성 B)에서의 쓰기.
export const COMPARE_STEPS = {
  '비교 중 set watch': COMMAND_STEPS['set watch'],
  '비교 중 set senior 목록': COMMAND_STEPS['set senior 목록'],
  '비교 중 set secretary --clear': COMMAND_STEPS['set secretary --clear'],
  '비교 중 set worker': COMMAND_STEPS['set worker'],
  '비교 중 fallback watch': COMMAND_STEPS['fallback watch'],
  '비교 중 fallback reviewer': COMMAND_STEPS['fallback reviewer'],
  '비교 중 set super --preset x-루프': home => command(home, ['set', 'super'], {...SOL, preset: 'x-루프'}),
};
export function comparing(settings) {
  settings.compare = {...settings.compare, enabled: true, presets: ['B', 'B-x']};
  return settings;
}

// 화면 주소 단계. 이름 → [주소, (설정) => 칸].
export const WALL_STEPS = {
  '/runners/set watch': ['/runners/set', () => ({role: 'watch', runner: 'codex', model: 'gpt-t-luna', effort: 'low'})],
  '/runners/set worker': ['/runners/set', () => ({role: 'worker', runner: 'claude', model: 'claude-t-opus', effort: 'medium'})],
  '/runners/fallback watch add': ['/runners/fallback', () => ({role: 'watch', op: 'add', runner: 'codex', model: 'gpt-t-sol', effort: 'low'})],
  '/runners/fallback watch remove:1': ['/runners/fallback', () => ({role: 'watch', op: 'remove:1'})],
  '/runners/fallback watch up:2': ['/runners/fallback', () => ({role: 'watch', op: 'up:2'})],
  '/runners/fallback senior add': ['/runners/fallback', () => ({role: 'senior', op: 'add', runner: 'codex', model: 'gpt-t-sol', effort: 'high'})],
  '/runners/fallback senior remove:1': ['/runners/fallback', () => ({role: 'senior', op: 'remove:1'})],
  '/runners/fallback senior up:2': ['/runners/fallback', () => ({role: 'senior', op: 'up:2'})],
  '/runners/fallback reviewer up:2': ['/runners/fallback', () => ({role: 'reviewer', op: 'up:2'})],
  '/runners/preset-save 아홉 자리': ['/runners/preset-save', settings => ({preset: 'B', value: JSON.stringify(nineSlotSet(settings))})],
  '/runners/preset-import': ['/runners/preset-import', settings => ({file: JSON.stringify(exportedOf(settings)), as: '새것'})],
  '/runners/preset-add': ['/runners/preset-add', () => ({preset: '복제', from: 'B'})],
};

function outcome(home, run) {
  const events = [];
  let result, error;
  sink = events;
  try { result = run(); } catch (thrown) { error = thrown.message; } finally { sink = null; }
  return digest(home, events, result, error);
}
// 응답이 저장된 설정 그대로면(설정 저장 함수들은 저장한 설정을 돌려준다) 통째로 싣지 않고 표시만 한다.
function digest(home, events, result, error) {
  const text = fileText(home), saved = JSON.parse(text);
  const {warnings, ...rest} = (result && typeof result === 'object' && !Array.isArray(result)) ? result : {};
  const same = result && JSON.stringify(rest) === JSON.stringify(saved);
  return plain({file: sha(text), revision: saved.revision, events,
    ...(error !== undefined ? {error} : same ? {result: '저장한 설정과 같음', ...(warnings ? {warnings} : {})} : {result})});
}

// machine 없는 운영 모양 파일에 모든 쓰기를 걸어 본 결과 한 벌.
export async function collectWrites(make = () => opsShaped()) {
  const out = {};
  const fresh = (settings = make()) => homeWith(settings, 'kadan-machine-write-');
  for (const [name, step] of Object.entries({...COMMAND_STEPS, ...IMPORT_STEPS})) {
    const home = fresh();
    out[name] = outcome(home, () => step(home));
  }
  for (const [name, step] of Object.entries(COMPARE_STEPS)) {
    const home = fresh(comparing(make()));
    out[name] = outcome(home, () => step(home));
  }
  for (const [name, [pathname, fields]] of Object.entries(WALL_STEPS)) {
    const home = fresh();
    const response = await withWall(home, post => post(pathname, fields(fileJson(home))));
    out[name] = {...digest(home, wallEvents(home), undefined, undefined), response: plain(response)};
    delete out[name].result;
  }
  return out;
}
