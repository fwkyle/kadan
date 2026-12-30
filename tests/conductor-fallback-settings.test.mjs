// 프리셋의 감독 자리 대체 후보(fallback.conductor): 저장·조회·명령 만들기·내보내기/가져오기·거절·비우기·새 설치 기본값.
// 검수자 대체 후보(fallback.reviewer)와 같은 모양이다. 격리 홈·지어낸 모델 이름만 쓰고 실제 CLI·모델은 부르지 않는다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  addPreset, blockModel, initSettings, launchForFallback, readSettings, setRole, setRunnerModel,
} from '../src/runner-settings.mjs';
import {exportPreset, importPreset} from '../src/runner-export.mjs';
import {runnersCommand} from '../src/runners-command.mjs';

const example = fileURLToPath(new URL('../skills/kadan-conductor/references/agent-runners.example.json', import.meta.url));
const levels = names => names.map(effort => ({effort}));
const readCodexModels = () => ({models: [
  {slug: 'fake-model-1', visibility: 'list', default_reasoning_level: 'medium', supported_reasoning_levels: levels(['low', 'medium', 'high'])},
]});
const meta = (revision, extra = {}) => ({revision, by: 'kyle', reason: '시험', record: () => {}, readCodexModels, ...extra});

// 새 설치(initSettings)와 같은 모양의 홈. claude에 모델 둘을 등록하고 일반감독 1순위를 채운다.
function makeHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-conductor-fb-'));
  fs.copyFileSync(example, path.join(dir, 'agent-runners.json'));
  initSettings(dir, {by: 'kyle', reason: '시험', record: () => {}, detect: {installed: ['codex', 'claude'], readCodexModels, notes: []}});
  let revision = 1;
  setRunnerModel(dir, {runner: 'claude', model: 'fake-claude-1', efforts: 'low,high', ...meta(revision++)});
  setRunnerModel(dir, {runner: 'claude', model: 'fake-claude-2', efforts: 'medium', ...meta(revision++)});
  setRole(dir, {role: 'conductor', runner: 'claude', model: 'fake-claude-1', effort: 'high', ...meta(revision++)});
  return {dir, revision: () => readSettings(dir).revision};
}
const run = (home, args, flags = {}) => runnersCommand(args, {reason: '시험', ...flags}, {home: home.dir, by: 'kyle', record: () => {}, readCodexModels});

test('새 설치의 감독 대체 후보 기본값은 빈 목록이다(개인 모델 값을 넣지 않는다)', () => {
  const home = makeHome();
  const settings = readSettings(home.dir);
  for (const preset of Object.values(settings.presets)) assert.equal(preset.fallback?.conductor, undefined);
  assert.deepEqual(run(home, ['show']).fallback.conductor ?? [], []);
});

test('kadan runners fallback conductor --set: 저장하고 show에 순서대로 보이며 N번 명령을 채운다', () => {
  const home = makeHome();
  run(home, ['fallback', 'conductor'], {set: 'claude:fake-claude-2:medium,claude:fake-claude-1:low', revision: home.revision()});
  const shown = run(home, ['show']);
  assert.deepEqual(shown.fallback.conductor.map(({runner, model, effort}) => [runner, model, effort]),
    [['claude', 'fake-claude-2', 'medium'], ['claude', 'fake-claude-1', 'low']]);
  assert.match(shown.fallback.conductor[0].cmd, /--model fake-claude-2 --effort medium/u);
  const settings = readSettings(home.dir);
  const second = launchForFallback(settings, 'conductor', 2);
  assert.match(second.cmd, /--model fake-claude-1 --effort low/u);
  assert.deepEqual([second.role, second.fallbackIndex, second.preset], ['conductor', 2, settings.activePreset]);
  for (const n of [0, 3, 'x']) assert.throws(() => launchForFallback(settings, 'conductor', n), /없는 폴백 번호/u);
});

test('거절: 미등록 모델·지원하지 않는 강도·차단 모델·같은 항목 두 번·바뀐 것 없음', () => {
  const home = makeHome();
  const set = (spec, extra = {}) => run(home, ['fallback', 'conductor'], {set: spec, revision: home.revision(), ...extra});
  assert.throws(() => set('claude:not-registered:high'), /폴백 1번/u);
  assert.throws(() => set('claude:fake-claude-2:high'), /폴백 1번/u, '그 모델이 지원하지 않는 강도');
  assert.throws(() => set('claude:fake-claude-2:medium,claude:fake-claude-2:medium'), /두 번/u);
  assert.throws(() => set('claude:fake-claude-2:medium', {revision: home.revision() + 1}), /revision|바뀐|다른/u, '오래된 revision');
  blockModel(home.dir, {model: 'fake-claude-2', roles: 'conductor', ...meta(home.revision())});
  assert.throws(() => set('claude:fake-claude-2:medium'), /폴백 1번/u, '감독 자리에서 차단한 모델');
  set('claude:fake-claude-1:low');
  assert.throws(() => set('claude:fake-claude-1:low'), /바뀐 것이 없다/u);
  assert.equal(readSettings(home.dir).presets[readSettings(home.dir).activePreset].fallback.conductor.length, 1);
});

test('빈 글이면 목록을 비우고 칸 자체를 지운다', () => {
  const home = makeHome();
  run(home, ['fallback', 'conductor'], {set: 'claude:fake-claude-2:medium', revision: home.revision()});
  run(home, ['fallback', 'conductor'], {set: '', revision: home.revision()});
  const settings = readSettings(home.dir);
  assert.equal(settings.presets[settings.activePreset].fallback?.conductor, undefined);
  assert.throws(() => launchForFallback(settings, 'conductor', 1), /폴백 목록이 비어 있다/u);
});

test('프리셋을 복제하면 감독 대체 후보도 따라가고, 내보내기→가져오기로 같은 목록이 새 홈에 들어간다', () => {
  const a = makeHome();
  run(a, ['fallback', 'conductor'], {set: 'claude:fake-claude-2:medium', revision: a.revision()});
  addPreset(a.dir, {name: '복제', ...meta(a.revision())});
  assert.deepEqual(readSettings(a.dir).presets['복제'].fallback.conductor, [{runner: 'claude', model: 'fake-claude-2', effort: 'medium'}]);
  const data = JSON.parse(JSON.stringify(exportPreset(a.dir, {name: '기본'})));
  assert.deepEqual(data.preset.fallback.conductor, [{runner: 'claude', model: 'fake-claude-2', effort: 'medium'}]);

  // 받는 홈에도 같은 실행기·모델이 등록돼 있어야 한다(없으면 전체 거절).
  const b = makeHome();
  importPreset(b.dir, {data, as: '받은것', ...meta(b.revision())});
  assert.deepEqual(readSettings(b.dir).presets['받은것'].fallback.conductor, [{runner: 'claude', model: 'fake-claude-2', effort: 'medium'}]);
  assert.equal(launchForFallback(readSettings(b.dir), 'conductor', 1, '받은것').fallbackIndex, 1);
});

test('가져오기: 받는 기계에 없는 감독 대체 후보 모델은 전체 거절한다', () => {
  const a = makeHome();
  run(a, ['fallback', 'conductor'], {set: 'claude:fake-claude-2:medium', revision: a.revision()});
  const data = JSON.parse(JSON.stringify(exportPreset(a.dir, {name: '기본'})));
  data.preset.fallback.conductor = [{runner: 'claude', model: 'fake-claude-9', effort: 'medium'}];
  const b = makeHome();
  const before = readSettings(b.dir);
  assert.throws(() => importPreset(b.dir, {data, as: '받은것', ...meta(b.revision())}));
  assert.deepEqual(readSettings(b.dir), before, '거절하면 설정이 그대로다');
});
