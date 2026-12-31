// 옵션 모양(`-p`·`--print`)이나 빈칸이 든 모델 이름은 저장할 때 거절한다(KDN-TODO-470).
// 저장되면 발령 때 실행 명령의 옵션으로 읽힌다. 이미 저장된 값의 읽기와 정리(지우기·차단·차단 풀기)는 막지 않는다. 격리 홈만 쓴다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  blockModel, isArgvSafeModel, readSettings, readSettingsFile, removeRunnerModel, setExtraReviewers, setFallback,
  setFavorites, setRole, setRunnerModel, setSeniors, settingsPath, SETTINGS_ROLES, unblockModel,
} from '../src/runner-settings.mjs';
import {importPreset} from '../src/runner-export.mjs';
import {saveMachine} from '../src/runner-machine.mjs';
import {MACHINE_ROLES} from '../src/runner-slots.mjs';
import {NAME_PATTERN} from '../src/runner-table.mjs';

const OPTION_LIKE = ['-p', '--print', '-model[1m]'], SPACED = ['good one', ' good', 'good\t', '--print x'];
const BAD = [...OPTION_LIKE, ...SPACED];
// 나쁜 이름이 이미 실행기 목록에 있는 설정(예전에 저장된 파일). 목록에 있어도 자리에는 새로 저장되지 않아야 한다.
function makeHome({machine = false, edit} = {}) {
  const home = fs.mkdtempSync(path.join(process.env.KADAN_HOME, 'modelname-'));
  const models = ['good', 'other', ...BAD].map(model => ({model, efforts: []}));
  const settings = {
    version: 1, revision: 1, activePreset: 'A',
    runners: {demo: {spawn: 'demo --model {model}', exec: 'demo --once --model {model} {prompt}', models},
      codex: {spawn: 'codex --model {model}', models}, agy: {spawn: 'agy --model {model}', models}},
    presets: {A: {label: 'A', roles: {worker: {runner: 'demo', model: 'good'},
      'worker-hard': {runner: 'demo', model: 'good'}}}},
    families: {bad: BAD.map(name => name.slice(0, 2)), fine: ['good']}, blocked: [],
    ...(machine ? {machine: {roles: {}}} : {}),
  };
  edit?.(settings);
  fs.writeFileSync(settingsPath(home), JSON.stringify(settings, null, 2));
  return home;
}
const meta = home => ({revision: readSettings(home).revision, by: 'test', reason: '시험', record: () => {}});
const runnerOf = role => (role === 'watch' || role === 'secretary' ? 'codex' : role === 'senior' ? 'agy' : 'demo');
// 거절됐고, 이유가 이름 모양이며(목록에 없음·계열 같은 다른 이유가 아니다), 설정 파일이 그대로다.
const SHAPE = /영문·숫자·\.\/-\[\]만|모델 이름 필요|이름 규칙 밖|로 시작할 수 없다/;
function refused(home, run, label) {
  const before = fs.readFileSync(settingsPath(home), 'utf8');
  assert.throws(run, error => SHAPE.test(error.message) || assert.fail(`${label}: 다른 이유 — ${error.message}`), label);
  assert.equal(fs.readFileSync(settingsPath(home), 'utf8'), before, label);
}

test('실행기 모델 목록: 옵션 모양·빈칸 이름을 새로 등록하지 못한다', () => {
  const home = makeHome();
  for (const model of BAD)
    refused(home, () => setRunnerModel(home, {runner: 'demo', model, efforts: '', ...meta(home)}), model);
  assert.equal(setRunnerModel(home, {runner: 'demo', model: 'new-good[1m]', efforts: '', ...meta(home)}).revision, 2);
});

test('역할 값·대체 후보: 모든 역할에서 거절하고 바른 이름은 저장된다(machine 칸이 있든 없든)', () => {
  for (const machine of [false, true]) {
    const home = makeHome({machine});
    for (const role of SETTINGS_ROLES) {
      for (const model of BAD) {
        const item = {runner: runnerOf(role), model}, label = `${role} ${JSON.stringify(model)} machine=${machine}`;
        refused(home, () => setRole(home, {role, ...item, ...meta(home)}), label);
        if (role === 'senior') {
          for (const runner of ['agy', 'codex'])
            refused(home, () => setSeniors(home, {items: [{runner, model}], ...meta(home)}), label);
        } else if (role !== 'secretary')
          refused(home, () => setFallback(home, {role, items: [item], ...meta(home)}), `${label} 대체 후보`);
      }
      if (role !== 'secretary') setRole(home, {role, runner: runnerOf(role), model: 'other', ...meta(home)});
    }
  }
});

test('추가 검수자·즐겨찾기·기계 공통 저장·프리셋 가져오기도 같은 이름을 거절한다', () => {
  const home = makeHome(), split = makeHome({machine: true});
  const file = (roles, fallback = {}) =>
    ({format: 'kadan-runner-export', version: 1, preset: {name: 'N', roles, fallback}});
  for (const model of BAD) {
    const item = {runner: 'demo', model}, fine = {runner: 'demo', model: 'good'};
    refused(home, () => setExtraReviewers(home, {items: [item], ...meta(home)}), `추가 검수자 ${model}`);
    refused(home, () => setFavorites(home, {items: [item], ...meta(home)}), `즐겨찾기 ${model}`);
    for (const role of MACHINE_ROLES)
      refused(split, () => saveMachine(split, {value: {roles: {[role]: {runner: runnerOf(role), model}}}, ...meta(split)}),
        `기계 공통 ${role} ${model}`);
    refused(split, () => saveMachine(split, {value: {roles: {super: fine}, fallback: {super: [item]}}, ...meta(split)}),
      `기계 공통 대체 후보 ${model}`);
    refused(home, () => importPreset(home, {data: file({worker: item}), ...meta(home)}), `가져오기 역할 ${model}`);
    refused(home, () => importPreset(home, {data: file({worker: fine}, {worker: [item]}), ...meta(home)}),
      `가져오기 대체 후보 ${model}`);
    // 이 기계에 없는 이름이어도 "이 이름을 등록하라"는 명령을 안내하지 않는다.
    assert.throws(() => importPreset(home, {data: file({worker: {runner: 'nowhere', model}}), ...meta(home)}),
      error => !error.message.includes('kadan runners model'), model);
  }
});

test('이미 저장된 나쁜 이름: 읽기는 그대로 되고, 지우기·차단·차단 풀기로 정리할 수 있다', () => {
  const home = makeHome({edit: settings => {
    settings.presets.A.roles.worker.model = '-p';
    settings.presets.A.fallback = {worker: [{runner: 'demo', model: '--print'}]};
    settings.favorites = [{runner: 'demo', model: '-p'}];
  }});
  assert.equal(readSettings(home).presets.A.roles.worker.model, '-p');
  assert.equal(readSettingsFile(settingsPath(home)).presets.A.fallback.worker[0].model, '--print');
  blockModel(home, {model: '-p', ...meta(home)});
  unblockModel(home, {model: '-p', ...meta(home)});
  assert.throws(() => removeRunnerModel(home, {runner: 'demo', model: '-p', ...meta(home)}), /쓰는 곳이 있어/);
  setRole(home, {role: 'worker', runner: 'demo', model: 'good', ...meta(home)});
  setFallback(home, {role: 'worker', items: [], ...meta(home)});
  setFavorites(home, {items: [], ...meta(home)});
  for (const model of ['-p', '--print', 'good one']) removeRunnerModel(home, {runner: 'demo', model, ...meta(home)});
  assert.ok(!readSettings(home).runners.demo.models.some(item => ['-p', '--print', 'good one'].includes(item.model)));
});

// 새 검사가 쓰던 이름을 막지 않는지: 저장소의 예시 설정·시험 자료에서 모델 이름을 모두 뽑아 본다.
// 거절을 보려고 일부러 쓴 옵션 이름만 뺀다.
const DELIBERATE = new Set(['-p', '--print']);
test('예시 설정과 시험 자료에 있는 정상 모델 이름은 하나도 새로 거절되지 않는다', () => {
  const root = fileURLToPath(new URL('..', import.meta.url)), names = new Map();
  const files = [path.join(root, 'skills/kadan-conductor/references/agent-runners.example.json'),
    ...fs.readdirSync(path.join(root, 'tests'), {recursive: true}).filter(name => /\.(mjs|json)$/.test(name))
      .map(name => path.join(root, 'tests', name))];
  for (const file of files) {
    for (const [, name] of fs.readFileSync(file, 'utf8').matchAll(/\b(?:model|slug)["']?\s*:\s*["']([^"'\n]+)["']/g))
      if (!names.has(name)) names.set(name, path.relative(root, file));
  }
  const accepted = [...names].filter(([name]) => NAME_PATTERN.test(name) && !DELIBERATE.has(name));
  assert.ok(accepted.length > 50, `뽑은 이름 ${accepted.length}개`);
  assert.deepEqual(accepted.filter(([name]) => !isArgvSafeModel(name)), []);
});
