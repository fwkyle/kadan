// 옵션 모양(`-p`·`--print`)이나 빈칸이 든 모델 이름은 저장할 때 거절한다(KDN-TODO-470).
// 저장되면 발령 때 실행 명령의 옵션으로 읽힌다. 이미 저장된 값의 읽기와 정리(지우기·차단·차단 풀기)는 막지 않는다. 격리 홈만 쓴다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  addPreset, blockModel, isArgvSafeModel, readSettings, readSettingsFile, removeRunnerModel, setExtraReviewers, setFallback,
  setFavorites, setRole, setRunnerModel, setSeniors, settingsPath, SETTINGS_ROLES, unblockModel,
} from '../src/runner-settings.mjs';
import {importPreset} from '../src/runner-export.mjs';
import {saveMachine} from '../src/runner-machine.mjs';
import {MACHINE_ROLES} from '../src/runner-slots.mjs';
import {NAME_PATTERN} from '../src/runner-table.mjs';
import {createWallServer} from '../src/wall.mjs';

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

test('프리셋 복사: 원본에 옛 이름이 남아 있으면 새 프리셋에 옮기지 않고 거절한다', () => {
  const slots = {
    '역할 값': settings => { settings.presets.A.roles.worker.model = '-p'; },
    '빈칸 든 역할 값': settings => { settings.presets.A.roles.worker.model = 'good one'; },
    '시니어 목록': settings => { settings.presets.A.roles.senior = [{runner: 'agy', model: 'good'}, {runner: 'codex', model: '-p'}]; },
    '대체 후보': settings => { settings.presets.A.fallback = {worker: [{runner: 'demo', model: 'other'}, {runner: 'demo', model: '--print'}]}; },
  };
  for (const [label, edit] of Object.entries(slots)) {
    const home = makeHome({edit}), before = fs.readFileSync(settingsPath(home), 'utf8');
    for (const from of [undefined, 'A'])
      assert.throws(() => addPreset(home, {name: 'Copy', from, ...meta(home)}), /복사할 프리셋 A의 .*모델 이름/, label);
    assert.equal(fs.readFileSync(settingsPath(home), 'utf8'), before, label);
  }
  const home = makeHome({edit: settings => { settings.presets.A.fallback = {worker: [{runner: 'demo', model: 'other'}]}; }});
  assert.deepEqual(addPreset(home, {name: 'Copy', ...meta(home)}).presets.Copy.fallback.worker, [{runner: 'demo', model: 'other'}]);
  // machine 칸이 있으면 옮기지 않는 자리(슈퍼감독 등)에 남은 옛 값은 복사를 막지 않는다.
  const split = makeHome({machine: true, edit: settings => { settings.presets.A.roles.super = {runner: 'demo', model: '-p'}; }});
  assert.equal(addPreset(split, {name: 'Copy', ...meta(split)}).presets.Copy.roles.super, undefined);
});

// 세 목록의 저장 함수·지금 값·이 목록에 쓸 이름. 옛 값이 둘 이상이어도 하나씩 뺄 수 있어야 한다.
const LISTS = {
  '즐겨찾기': {save: setFavorites, read: s => s.favorites ?? [], put: (s, list) => { s.favorites = list; }},
  '대체 후보': {save: (home, args) => setFallback(home, {role: 'worker', ...args}),
    read: s => s.presets.A.fallback?.worker ?? [], put: (s, list) => { s.presets.A.fallback = {worker: list}; }},
  '추가 검수자': {save: setExtraReviewers, read: s => s.extraReviewers ?? [], put: (s, list) => { s.extraReviewers = list; }},
};
test('목록에 옛 이름이 둘 이상 남아도 하나씩 뺄 수 있고, 새로 넣거나 바꿔 넣는 것은 계속 거절한다', () => {
  const item = model => ({runner: 'demo', model}), [p, print, x, good] = ['-p', '--print', '-model[1m]', 'good'].map(item);
  for (const [label, {save, read, put}] of Object.entries(LISTS)) {
    const home = makeHome({edit: settings => put(settings, [p, print, good])});
    const set = items => save(home, {items, ...meta(home)});
    for (const [what, items] of Object.entries({
      '새 이름 추가': [p, print, good, x], '하나 빼고 새 이름': [print, x], '같은 수로 바꾸기': [p, print, x],
      '옛 값이 남은 채 순서만 바꾸기': [print, p, good], '옛 값을 두고 바른 이름 추가': [p, item('other')],
    })) refused(home, () => set(items), `${label}: ${what}`);
    set([print, good]);
    set([print]);
    set([]);
    assert.deepEqual(read(readSettings(home)), [], label);
    refused(home, () => set([p]), `${label}: 뺀 이름을 다시 넣기`);
    // 빼면서 순서까지 바꾸면 옛 이름이 바른 후보 앞으로 올라간다. 남은 항목의 순서가 그대로일 때만 빼기로 본다.
    const mixed = makeHome({edit: settings => put(settings, [good, item('other'), print])});
    refused(mixed, () => save(mixed, {items: [print, good], ...meta(mixed)}), `${label}: 빼면서 순서 바꾸기`);
    save(mixed, {items: [good, print], ...meta(mixed)});
    assert.deepEqual(read(readSettings(mixed)), [good, print], label);
  }
});

test('대시보드 저장도 같다: 옛 즐겨찾기·대체 후보를 하나씩 빼고, 새 옵션 이름과 프리셋 복사는 409로 거절한다', async () => {
  const old = ['-p', '--print'].map(model => ({runner: 'demo', model}));
  const home = makeHome({edit: settings => { settings.favorites = old; settings.presets.A.fallback = {worker: old}; }});
  const snapshot = () => ({center: null, entries: [], tree: [], ledgerLines: 0, collectedAt: new Date()});
  const server = createWallServer(snapshot, {home, cacheSec: 0});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const token = (await (await fetch(base)).text()).match(/name="token" value="([a-f0-9]+)"/)[1];
    const post = async (route, form) => {
      const response = await fetch(base + route, {method: 'POST', redirect: 'manual', headers: {origin: base},
        body: new URLSearchParams({token, revision: readSettings(home).revision, reason: '시험', ...form})});
      return {status: response.status, text: await response.text()};
    };
    const copy = await post('/runners/preset-add', {preset: 'Copy', from: 'A'});
    assert.equal(copy.status, 409, copy.text); assert.match(copy.text, /복사할 프리셋 A의 worker/);
    const lists = {'/runners/favorite': {}, '/runners/fallback': {role: 'worker'}};
    for (const [route, form] of Object.entries(lists)) {
      const added = await post(route, {...form, op: 'add', runner: 'demo', model: OPTION_LIKE[2]});
      assert.equal(added.status, 409, `${route}: ${added.text}`);
      for (const step of [1, 2]) {
        const removed = await post(route, {...form, op: 'remove:1'});
        assert.ok(removed.status < 400, `${route} ${step}번째 빼기: ${removed.status} ${removed.text}`);
      }
    }
    const saved = readSettings(home);
    assert.equal(saved.favorites, undefined); assert.equal(saved.presets.A.fallback.worker, undefined);
    assert.deepEqual(Object.keys(saved.presets), ['A']);
  } finally { await new Promise(resolve => server.close(resolve)); }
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
