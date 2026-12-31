// `-`로 시작하는 실행기 이름과 강도는 저장할 때 거절한다(KDN-TODO-1168). 모델 이름은 runner-model-name.test.mjs가 본다.
// 저장되면 발령 때 실행 명령의 옵션으로 읽힌다. 이미 저장된 값의 읽기와 정리(빼기·비우기·바꾸기)는 막지 않는다. 격리 홈만 쓴다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {
  addPreset, initSettings, readSettings, readSettingsFile, removeRunnerModel, setExtraReviewers, setFallback, setFavorites,
  setRole, setRunner, setRunnerModel, setSeniors, settingsPath, SETTINGS_ROLES,
} from '../src/runner-settings.mjs';
import {importPreset} from '../src/runner-export.mjs';
import {saveMachine} from '../src/runner-machine.mjs';
import {setCompare} from '../src/runner-compare.mjs';
import {NAME_PATTERN} from '../src/runner-table.mjs';

const BAD_RUNNERS = ['-r', '--run'], BAD_EFFORTS = ['-x', '--yes'];
const spawn = 'demo --model {model} --effort {effort}', exec = 'demo --once --model {model} --effort {effort} {prompt}';
// 나쁜 이름이 이미 등록돼 있는 설정(예전에 저장된 파일). 등록돼 있어도 자리에는 새로 저장되지 않아야 한다.
function makeHome({machine = false, edit} = {}) {
  const home = fs.mkdtempSync(path.join(process.env.KADAN_HOME, 'optionname-'));
  const models = ['good', 'other'].map(model => ({model, efforts: ['high', ...BAD_EFFORTS]}));
  const settings = {
    version: 1, revision: 1, activePreset: 'A',
    runners: Object.fromEntries(['demo', 'codex', 'agy', ...BAD_RUNNERS].map(name => [name, {spawn, exec, models}])),
    presets: {A: {label: 'A', roles: {worker: {runner: 'demo', model: 'good', effort: 'high'},
      'worker-hard': {runner: 'demo', model: 'good', effort: 'high'}}}},
    families: {one: ['good'], two: ['other']}, blocked: [],
    ...(machine ? {machine: {roles: {}}} : {}),
  };
  edit?.(settings);
  fs.writeFileSync(settingsPath(home), JSON.stringify(settings, null, 2));
  return home;
}
const meta = home => ({revision: readSettings(home).revision, by: 'test', reason: '시험', record: () => {}});
const runnerOf = role => (role === 'watch' || role === 'secretary' ? 'codex' : role === 'senior' ? 'agy' : 'demo');
const fine = {runner: 'demo', model: 'other', effort: 'high'};
const badRunner = {...fine, runner: '-r'}, badEffort = {...fine, effort: '-x'};
// 거절됐고, 이유가 이름 모양이며(미등록·미지원 같은 다른 이유가 아니다), 설정 파일이 그대로다.
const SHAPE = {runner: /실행기 이름은 `-`로 시작할 수 없다/, effort: /강도는 `-`로 시작할 수 없다/};
function refused(home, key, run, label) {
  const before = fs.readFileSync(settingsPath(home), 'utf8');
  assert.throws(run, error => SHAPE[key].test(error.message) || assert.fail(`${label}: 다른 이유 — ${error.message}`), label);
  assert.equal(fs.readFileSync(settingsPath(home), 'utf8'), before, label);
}

test('실행기 등록과 모델의 강도 목록: `-`로 시작하는 이름을 저장하지 못한다', () => {
  const home = makeHome();
  for (const runner of [...BAD_RUNNERS, '-new'])
    refused(home, 'runner', () => setRunner(home, {runner, spawn, ...meta(home)}), runner);
  for (const efforts of ['-x', '--yes', 'high,-x', 'high, -x'])
    refused(home, 'effort', () => setRunnerModel(home, {runner: 'demo', model: 'good', efforts, ...meta(home)}), efforts);
  setRunner(home, {runner: 'new-runner', spawn, ...meta(home)});
  setRunnerModel(home, {runner: 'new-runner', model: 'good', efforts: 'high,x-high', ...meta(home)});
  assert.deepEqual(readSettings(home).runners['new-runner'].models, [{model: 'good', efforts: ['high', 'x-high']}]);
});

// 명령 해석기는 `--`로 시작하는 값을 다른 옵션으로 읽는다. 그래서 `--efforts --yes`는 값 없는 --efforts가 된다.
test('명령줄 강도 목록: 옵션으로 읽히는 값은 목록을 덮거나 모델을 지우지 않고 거절한다', () => {
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const run = (home, ...args) => spawnSync(process.execPath, [cli, 'runners', 'model', 'demo', 'other', ...args,
    '--revision', '1', '--reason', '시험'], {encoding: 'utf8', env: {...process.env, KADAN_HOME: home}});
  const cases = [
    [['--efforts', '--yes'], /강도 목록 필요/], [['--efforts'], /강도 목록 필요/],
    [['--efforts', 'high', '--efforts', 'low'], /강도 목록 필요/],
    [['--efforts', '--remove'], /함께 쓸 수 없다/], [['--remove', '--efforts', 'high'], /함께 쓸 수 없다/],
    [['--remove', 'other'], /값 없이 쓴다/],
    [['--efforts', '-x'], SHAPE.effort], [['--efforts', 'high,--yes'], SHAPE.effort],
  ];
  assert.deepEqual(cases.map(([args, why]) => {
    const home = makeHome(), before = fs.readFileSync(settingsPath(home), 'utf8'), result = run(home, ...args);
    const kept = fs.readFileSync(settingsPath(home), 'utf8') === before;
    return [args.join(' '), result.status !== 0 && why.test(result.stderr) ? '거절' : `종료 ${result.status}`, kept ? '그대로' : '바뀜'];
  }), cases.map(([args]) => [args.join(' '), '거절', '그대로']));
  for (const [args, efforts] of [[['--efforts', ''], []], [['--efforts', 'x-high'], ['x-high']], [[], []], [['--remove'], undefined]]) {
    const home = makeHome(), result = run(home, ...args);
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
    const saved = readSettings(home);
    assert.equal(saved.revision, 2);
    assert.deepEqual(saved.runners.demo.models.find(item => item.model === 'other')?.efforts, efforts, args.join(' '));
  }
  // 명령을 거치지 않은 직접 호출도 글자가 아닌 값을 "true" 같은 강도로 바꿔 저장하지 않는다.
  const home = makeHome(), before = fs.readFileSync(settingsPath(home), 'utf8');
  for (const efforts of [true, false, 3, ['high']])
    assert.throws(() => setRunnerModel(home, {runner: 'demo', model: 'other', efforts, ...meta(home)}), /강도 목록은 .*글이어야 한다/);
  assert.equal(fs.readFileSync(settingsPath(home), 'utf8'), before);
});

test('처음 만들기: 실행기 틀 파일의 `-`로 시작하는 이름을 거절하고 설정 파일을 만들지 않는다', () => {
  const home = fs.mkdtempSync(path.join(process.env.KADAN_HOME, 'optioninit-')), runnersFile = path.join(home, 'runners.json');
  const init = (...ids) => {
    fs.writeFileSync(runnersFile, JSON.stringify({runners: ids.map(id => ({id, spawn}))}));
    return initSettings(home, {runnersFile, by: 'test', reason: '시험', record: () => {}});
  };
  assert.throws(() => init('codex', '-r'), SHAPE.runner);
  assert.equal(fs.existsSync(settingsPath(home)), false);
  assert.deepEqual(Object.keys(init('codex', 'my-runner').runners), ['codex', 'my-runner']);
});

test('역할 값·시니어·대체 후보: 모든 역할에서 거절한다(machine 칸이 있든 없든)', () => {
  for (const machine of [false, true]) {
    const home = makeHome({machine});
    for (const role of SETTINGS_ROLES) {
      const good = {runner: runnerOf(role), model: 'other', effort: 'high'}, label = `${role} machine=${machine}`;
      const bad = BAD_EFFORTS.map(effort => ['effort', {...good, effort}]);
      // 감시 AI·시니어·비서는 실행기 자체가 정해져 있어 다른 이유로 먼저 거절된다.
      if (runnerOf(role) === 'demo') bad.push(...BAD_RUNNERS.map(runner => ['runner', {...good, runner}]));
      for (const [key, item] of bad) {
        refused(home, key, () => setRole(home, {role, ...item, ...meta(home)}), `${label} ${key}`);
        if (role === 'senior') refused(home, key, () => setSeniors(home, {items: [item], ...meta(home)}), `${label} 목록 ${key}`);
        else if (role !== 'secretary')
          refused(home, key, () => setFallback(home, {role, items: [item], ...meta(home)}), `${label} 대체 후보 ${key}`);
      }
      if (role !== 'reviewer') setRole(home, {role, ...good, ...meta(home)});
    }
  }
});

test('추가 검수자·즐겨찾기·기계 공통·비교 모드·프리셋 가져오기도 거절한다', () => {
  const home = makeHome(), split = makeHome({machine: true});
  const file = (roles, fallback = {}) =>
    ({format: 'kadan-runner-export', version: 1, preset: {name: 'N', roles, fallback}});
  for (const [key, item] of [['runner', badRunner], ['effort', badEffort]]) {
    refused(home, key, () => setExtraReviewers(home, {items: [item], ...meta(home)}), `추가 검수자 ${key}`);
    refused(home, key, () => setFavorites(home, {items: [item], ...meta(home)}), `즐겨찾기 ${key}`);
    refused(split, key, () => saveMachine(split, {value: {roles: {super: item}}, ...meta(split)}), `기계 공통 ${key}`);
    refused(split, key, () => saveMachine(split, {value: {roles: {super: fine}, fallback: {super: [item]}}, ...meta(split)}),
      `기계 공통 대체 후보 ${key}`);
    refused(home, key, () => importPreset(home, {data: file({worker: item}), ...meta(home)}), `가져오기 역할 ${key}`);
    refused(home, key, () => importPreset(home, {data: file({worker: fine}, {worker: [item]}), ...meta(home)}),
      `가져오기 대체 후보 ${key}`);
    const compared = makeHome({edit: settings => {
      settings.presets.A.roles = {worker: {...fine, model: 'good'}, reviewer: item};
    }});
    refused(compared, key, () => setCompare(compared, {enabled: true, presets: ['A'], ...meta(compared)}), `비교 모드 ${key}`);
  }
  // 이 기계에 없는 이름이어도 "이 이름을 등록하라"는 명령을 안내하지 않고, 파일에 적힌 값도 되풀이하지 않는다.
  for (const item of [{...fine, runner: '-nowhere'}, {...fine, runner: 'nowhere', effort: '-nowhere'}])
    assert.throws(() => importPreset(home, {data: file({worker: item}), ...meta(home)}),
      error => !error.message.includes('kadan runners') && !error.message.includes('nowhere'));
});

test('프리셋 복사: 원본에 옛 이름이 남아 있으면 새 프리셋에 옮기지 않고 거절한다', () => {
  for (const [key, item] of [['runner', badRunner], ['effort', badEffort]]) {
    const slots = {
      '역할 값': settings => { settings.presets.A.roles.worker = item; },
      '시니어 목록': settings => { settings.presets.A.roles.senior = [fine, item]; },
      '대체 후보': settings => { settings.presets.A.fallback = {worker: [fine, item]}; },
    };
    for (const [label, edit] of Object.entries(slots)) {
      const home = makeHome({edit});
      refused(home, key, () => addPreset(home, {name: 'Copy', ...meta(home)}), `${label} ${key}`);
    }
  }
  const home = makeHome();
  assert.equal(addPreset(home, {name: 'Copy', ...meta(home)}).presets.Copy.roles.worker.effort, 'high');
});

test('이미 저장된 옛 이름: 그대로 읽고, 비우기·지우기·강도 목록 바꾸기로 정리할 수 있다', () => {
  const home = makeHome({edit: settings => {
    settings.presets.A.roles['worker-hard'] = badRunner;
    settings.presets.A.fallback = {worker: [badEffort]};
  }});
  assert.equal(readSettings(home).presets.A.roles['worker-hard'].runner, '-r');
  assert.equal(readSettingsFile(settingsPath(home)).presets.A.fallback.worker[0].effort, '-x');
  setRole(home, {role: 'worker-hard', clear: true, ...meta(home)});
  setFallback(home, {role: 'worker', items: [], ...meta(home)});
  const effortsOf = (runner, model) => readSettings(home).runners[runner].models.find(item => item.model === model)?.efforts;
  for (const runner of ['demo', '-r']) { // 옛 실행기에 남은 모델도 같은 방법으로 정리한다.
    setRunnerModel(home, {runner, model: 'good', efforts: 'high', ...meta(home)});
    assert.deepEqual(effortsOf(runner, 'good'), ['high']);
    setRunnerModel(home, {runner, model: 'other', efforts: '', ...meta(home)});
    assert.deepEqual(effortsOf(runner, 'other'), []);
    removeRunnerModel(home, {runner, model: 'other', ...meta(home)});
    assert.equal(effortsOf(runner, 'other'), undefined);
  }
});

const LISTS = {
  '즐겨찾기': {save: setFavorites, read: s => s.favorites ?? [], put: (s, list) => { s.favorites = list; }},
  '대체 후보': {save: (home, args) => setFallback(home, {role: 'worker', ...args}),
    read: s => s.presets.A.fallback?.worker ?? [], put: (s, list) => { s.presets.A.fallback = {worker: list}; }},
  '추가 검수자': {save: setExtraReviewers, read: s => s.extraReviewers ?? [], put: (s, list) => { s.extraReviewers = list; }},
};
test('목록에 옛 이름이 둘 이상 남아도 하나씩 뺄 수 있고, 다시 넣거나 남긴 채 더하는 것은 거절한다', () => {
  const good = {...fine, model: 'good'};
  for (const [label, {save, read, put}] of Object.entries(LISTS)) {
    const home = makeHome({edit: settings => put(settings, [badRunner, {...badEffort, model: 'good'}, fine])});
    const set = items => save(home, {items, ...meta(home)}), oldEffort = {...badEffort, model: 'good'};
    refused(home, 'runner', () => set([badRunner, fine, good]), `${label}: 옛 실행기를 두고 더하기`);
    set([oldEffort, fine]);
    refused(home, 'effort', () => set([fine, oldEffort]), `${label}: 옛 강도를 두고 순서 바꾸기`);
    set([oldEffort]);
    set([]);
    assert.deepEqual(read(readSettings(home)), [], label);
    refused(home, 'runner', () => set([badRunner]), `${label}: 뺀 실행기 다시 넣기`);
    refused(home, 'effort', () => set([oldEffort]), `${label}: 뺀 강도 다시 넣기`);
  }
});

// 새 검사가 쓰던 이름을 막지 않는지: 저장소의 예시 설정·문서·시험 자료에서 실행기와 강도 이름을 모두 뽑아 본다.
// docs/daily는 따로 관리하는 비공개 기록이라 읽지 않는다(있는 곳과 없는 곳의 결과가 달라진다).
// 거절을 보려고 일부러 나쁜 이름을 쓴 이 파일만 뺀다.
test('예시 설정·문서·시험 자료에 있는 실행기와 강도 이름은 하나도 새로 거절되지 않는다', t => {
  const root = fileURLToPath(new URL('..', import.meta.url)), found = {runner: new Set(), effort: new Set()};
  const under = (dir, pattern) => fs.readdirSync(path.join(root, dir), {withFileTypes: true}).flatMap(entry => {
    const inner = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return inner === 'docs/daily' ? [] : under(inner, pattern);
    return entry.isFile() && pattern.test(entry.name) ? [path.join(root, inner)] : [];
  });
  const example = path.join(root, 'skills/kadan-conductor/references/agent-runners.example.json');
  const files = [example, ...under('docs', /\.(md|json)$/), ...under('tests', /\.(mjs|json)$/)]
    .filter(file => file !== fileURLToPath(import.meta.url));
  for (const {id, name} of JSON.parse(fs.readFileSync(example, 'utf8')).runners) found.runner.add(id ?? name);
  const quoted = text => [...text.matchAll(/["']([^"'\n]+)["']/g)].map(match => match[1]);
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const [, key, name] of text.matchAll(/\b(runner|effort)["']?\s*:\s*["']([^"'\n]+)["']/g)) found[key].add(name);
    for (const [, list] of text.matchAll(/\befforts["']?\s*:\s*\[([^\]]*)\]/g)) quoted(list).forEach(name => found.effort.add(name));
    for (const [, list] of text.matchAll(/(?:--efforts\s+|\befforts\s*:\s*["'])([^\s"'`]+)/g))
      list.split(',').filter(Boolean).forEach(name => found.effort.add(name));
    for (const [, name] of text.matchAll(/\brunners runner\s+(?!--)([^\s"'`<]+)/g)) found.runner.add(name);
  }
  for (const [key, names] of Object.entries(found)) {
    const usable = [...names].filter(name => NAME_PATTERN.test(name));
    t.diagnostic(`${key} 이름 ${usable.length}개: ${usable.sort().join(' ')}`);
    assert.ok(usable.length >= 5, `${key}: 뽑은 이름 ${usable.length}개`);
    assert.deepEqual(usable.filter(name => name.startsWith('-')), [], key);
  }
});
