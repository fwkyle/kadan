// 자유 세션(solo) JSON: `kadan solo options [--json]`(읽기 전용 목록)과 `kadan solo <지정> --json`(연 세션의 이름).
// 로티가 이 형식(version 1)을 읽는다. 칸 이름·뜻·종료 코드를 바꾸면 docs/runner-settings.md와 로티도 함께 바꿔야 한다.
// 격리 홈만 쓰고 실행기·모델·레포 이름은 모두 가짜다. 끝의 실물 시험만 격리 tmux 서버에서 실제 CLI를 띄운다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {SOLO_USAGE, cmdSolo, soloMenu} from '../src/commands/solo.mjs';
import {readSoloLast, soloLastPath, writeSoloLast} from '../src/solo-last.mjs';
import {settingsPath} from '../src/runner-settings.mjs';
import {appendLedger, ledgerHome, readLedger} from '../src/ledger.mjs';
import {tmux} from '../src/floor-tmux.mjs';

const cliPath = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const tmp = name => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `ksjson-${name}-`)));
const folder = (name, parent = tmp('dir')) => {
  const dir = path.join(parent, name);
  fs.mkdirSync(dir, {recursive: true});
  return dir;
};

// claude는 강도를 받는 실행기, plain은 받지 않는 실행기다. kimi/k3[1m]은 셸에서 뜻이 있는 글자가 든 이름이다.
const SETTINGS = {version: 1, revision: 1, activePreset: 'P', presets: {P: {roles: {}}},
  runners: {
    claude: {spawn: 'claude --model {model} --effort {effort}',
      models: [{model: 'model-a', efforts: ['low', 'high']}, {model: 'model-x', efforts: ['low']}]},
    plain: {spawn: 'plain-ai --model {model}', models: [{model: 'model-p'}, {model: 'kimi/k3[1m]'}]},
  },
  blocked: [{model: 'model-x', reason: '시험용 차단'}],
  favorites: [{runner: 'plain', model: 'model-p'}, {runner: 'claude', model: 'model-x', effort: 'low'}]};
const A = {runner: 'claude', model: 'model-a', effort: 'high'};
const BLOCKED = '정책으로 막은 모델: model-x — 시험용 차단';
const LEVELS = [{effort: 'low', arg: 'claude:model-a:low'}, {effort: 'high', arg: 'claude:model-a:high'}];
const item = (group, runner, model, extra = {}) =>
  ({group, runner, model, effort: null, arg: `${runner}:${model}`, efforts: null, problem: null, ...extra});

// 한 번의 kadan solo: 시작 함수는 가짜이고, 부르면 cmdStart처럼 안내 글을 표준 출력에 낸다.
async function run(argv, flags = {}, opts = {}) {
  const home = opts.home ?? tmp('home');
  if (opts.settings !== null) {
    const value = opts.settings ?? SETTINGS;
    fs.writeFileSync(settingsPath(home), typeof value === 'string' ? value : JSON.stringify(value));
  }
  if (typeof opts.last === 'string') fs.writeFileSync(soloLastPath(home), opts.last);
  else if (opts.last) writeSoloLast(home, opts.last);
  const calls = [], stdin = new PassThrough(), stdout = new PassThrough();
  stdin.isTTY = stdout.isTTY = opts.tty === true;
  let screen = '';
  stdout.on('data', chunk => { screen += chunk; });
  if (opts.input !== undefined) stdin.end(opts.input);
  const logs = [], errors = [], saved = [console.log, console.error];
  const log = line => logs.push(line);
  console.log = log; console.error = line => errors.push(line);
  let error = null, restored;
  try {
    await cmdSolo(argv, flags, {home, stdin, stdout, cwd: opts.cwd ?? folder('memo'), alive: () => false,
      start: ([role], given) => {
        calls.push({role, cmd: given.cmd});
        console.log(`시작됨: kadan-${role}`);
        opts.start?.(role, calls.length);
      }});
  } catch (caught) { error = caught; } finally { restored = console.log === log; [console.log, console.error] = saved; }
  assert.ok(restored, 'console.log을 되돌려 놓는다');
  return {home, calls, logs, errors, error, screen, last: readSoloLast(home)};
}
const refused = (r, pattern, code = 2) => {
  assert.ok(r.error, '거절해야 한다');
  assert.equal(r.error.exitCode, code, r.error.message);
  assert.match(r.error.message, pattern);
  assert.deepEqual([r.logs, r.screen], [[], ''], '표준 출력은 비어 있다');
};
const options = async opts => {
  const r = await run(['options'], {json: true}, opts);
  assert.equal(r.error, null, r.error?.message);
  assert.deepEqual([r.calls, r.errors, r.logs.length], [[], [], 1]);
  return JSON.parse(r.logs[0]);
};

// ---- 목록(options --json) ----
test('목록: 직전 선택 → 즐겨찾기 → 실행기 순서로 일곱 칸을 빠짐없이 내고, 같은 선택은 한 번만 싣는다', async () => {
  assert.deepEqual(await options({last: A}), {
    version: 1, problem: null, last: {...A, arg: 'claude:model-a:high', problem: null},
    items: [
      item('last', 'claude', 'model-a', {effort: 'high', arg: 'claude:model-a:high'}),
      item('favorite', 'plain', 'model-p'),
      item('favorite', 'claude', 'model-x', {effort: 'low', arg: 'claude:model-x:low', problem: BLOCKED}),
      item('runner', 'claude', 'model-a', {arg: null, efforts: LEVELS}),
      item('runner', 'plain', 'kimi/k3[1m]'),
    ],
    notes: [],
  });
});

test('목록: 고르는 화면(soloMenu)과 줄 수·순서가 같다', async () => {
  const {items} = await options({last: A});
  const names = {last: '직전 선택', favorite: '즐겨찾기', runner: '실행기와 모델'};
  assert.deepEqual(items.map(i => [names[i.group], i.runner, i.model]),
    soloMenu(SETTINGS, A).rows.map(row => [row.group, row.runner, row.model]));
});

test('목록: 직전 선택이 없거나 손상이면 null, 막혔으면 이유를 달고 items에는 싣지 않는다', async () => {
  for (const last of [undefined, '{', '{"version":2}']) {
    const got = await options({last});
    assert.equal(got.last, null);
    assert.deepEqual([got.problem, got.items.some(i => i.group === 'last'), got.items.length], [null, false, 4]);
  }
  const x = {runner: 'claude', model: 'model-x', effort: 'low'};
  const blocked = await options({last: x});
  assert.deepEqual(blocked.last, {...x, arg: 'claude:model-x:low', problem: BLOCKED});
  assert.equal(blocked.items.some(i => i.group === 'last'), false);
  const plain = await options({last: {runner: 'plain', model: 'model-p'}});
  assert.deepEqual(plain.last, {runner: 'plain', model: 'model-p', effort: null, arg: 'plain:model-p', problem: null});
  assert.equal(plain.items.filter(i => i.model === 'model-p').length, 1, '직전 선택과 같은 즐겨찾기는 다시 싣지 않는다');
});

test('목록: 모델 목록을 읽지 못한 실행기는 notes로 알리고 빼며, 읽히면 그 목록의 강도를 싣는다', async () => {
  const before = process.env.KADAN_CODEX_MODELS_CACHE, cache = path.join(tmp('cache'), 'models.json');
  process.env.KADAN_CODEX_MODELS_CACHE = cache;
  try {
    const codex = {spawn: 'codex -m {model} -c effort={effort}', catalog: 'codex-models-cache'};
    const settings = {...SETTINGS, runners: {...SETTINGS.runners, codex}};
    const missing = await options({settings});
    assert.match(missing.notes[0], /^codex: 모델 목록을 읽지 못해 뺐다\(/);
    assert.deepEqual([missing.notes.length, missing.problem], [1, null]);
    assert.equal(missing.items.some(i => i.runner === 'codex'), false);
    const models = [{slug: 'fake-c', supported_reasoning_levels: [{effort: 'max'}]}];
    fs.writeFileSync(cache, JSON.stringify({models}));
    const found = await options({settings});
    assert.deepEqual(found.notes, []);
    assert.deepEqual(found.items.at(-1),
      item('runner', 'codex', 'fake-c', {arg: null, efforts: [{effort: 'max', arg: 'codex:fake-c:max'}]}));
  } finally {
    if (before === undefined) delete process.env.KADAN_CODEX_MODELS_CACHE;
    else process.env.KADAN_CODEX_MODELS_CACHE = before;
  }
});

test('목록: 실행 모델 설정이 없거나 손상이면 맨 위 problem에 이유를 적고 나머지는 비운다', async () => {
  const empty = {version: 1, last: null, items: [], notes: []};
  const cases = [[null, /실행 모델 설정이 없다 — kadan runners init/], ['{', /실행 모델 설정을 읽지 못했다/],
    [{version: 1}, /실행 모델 설정 손상/], [{...SETTINGS, runners: null}, /실행 모델 설정을 읽지 못했다/],
    [{...SETTINGS, favorites: {}}, /실행 모델 설정을 읽지 못했다/]];
  for (const [settings, pattern] of cases) {
    const {problem, ...rest} = await options({settings, last: A});
    assert.match(problem, pattern);
    assert.deepEqual(rest, empty);
  }
});

test('목록: --json이 없으면 같은 내용을 사람이 읽는 줄로 낸다', async () => {
  const text = async opts => {
    const r = await run(['options'], {}, opts);
    assert.deepEqual([r.error, r.calls, r.errors], [null, [], []]);
    return r.logs.join('\n');
  };
  assert.equal(await text({last: A}), ['직전 선택', '  1) claude · model-a · high', '', '즐겨찾기', '  2) plain · model-p',
    `  3) claude · model-x · low (고를 수 없음: ${BLOCKED})`, '', '실행기와 모델',
    '  4) claude · model-a (강도: low, high)', '  5) plain · kimi/k3[1m]'].join('\n'));
  assert.match(await text({last: {runner: 'claude', model: 'model-x', effort: 'low'}}),
    /^직전 선택\(claude · model-x · low\)은 지금 쓸 수 없습니다\(정책으로 막은 모델/);
  assert.match(await text({settings: null}), /^실행 모델 설정이 없다/);
  const none = await text({settings: {...SETTINGS, runners: {bad: {}}, favorites: []}});
  assert.match(none, /고를 수 있는 모델이 없다[\s\S]*bad: 모델 목록을/);
});

test('목록: 받지 않는 옵션·남는 인자·값이 붙은 --json은 종료 코드 2', async () => {
  for (const flag of ['name', 'hidden', 'cmd', 'all', 'dry-run', 'nope'])
    refused(await run(['options'], {json: true, [flag]: true}), new RegExp(`받지 않는 옵션: --${flag}`));
  refused(await run(['options', 'x'], {json: true}), /인자를 받지 않는다: x/);
  for (const json of ['x', ['a', 'b'], false]) refused(await run(['options'], {json}), /--json에는 값을 붙이지 않는다/);
});

test('목록: 이름을 지을 수 없는 폴더와 카단 기록 폴더 안에서도 같은 목록을 낸다', async () => {
  const home = tmp('home'), want = await options({});
  assert.deepEqual(await options({home, cwd: home}), want);
  assert.deepEqual(await options({cwd: folder('팀-감독')}), want);
});

// ---- 열기(--json) ----
test('열기 --json: 표준 출력은 JSON 한 줄뿐이고 시작 안내는 표준 오류로 간다', async () => {
  const cases = [[['claude:model-a:high'], {}, A],
    [['plain:model-p'], {}, {runner: 'plain', model: 'model-p', effort: null}],
    [['plain:kimi/k3[1m]'], {}, {runner: 'plain', model: 'kimi/k3[1m]', effort: null}],
    [['claude'], {last: A}, A]];
  for (const [argv, opts, choice] of cases) {
    const r = await run(argv, {json: true}, opts);
    assert.equal(r.error, null, r.error?.message);
    assert.equal(r.logs.length, 1);
    assert.doesNotMatch(r.logs[0], /\n/);
    assert.deepEqual(JSON.parse(r.logs[0]), {version: 1, role: 'memo-solo-1', session: 'kadan-memo-solo-1', ...choice});
    assert.match(r.errors.join('\n'), /시작됨: kadan-memo-solo-1/);
    assert.deepEqual(r.last.last, choice);
  }
});

test('열기 --json: --cmd는 실행기·모델·강도가 모두 null이고 직전 선택을 바꾸지 않는다', async () => {
  const r = await run([], {json: true, cmd: 'my-ai', name: 'memo-one'}, {last: A});
  assert.deepEqual(r.logs.map(line => JSON.parse(line)),
    [{version: 1, role: 'memo-one', session: 'kadan-memo-one', runner: null, model: null, effort: null}]);
  assert.deepEqual(r.last.last, A);
});

test('열기 --json: 실패하면 표준 출력이 비어 있고, 저장 실패는 알리기만 한다', async () => {
  refused(await run(['claude:model-x:low'], {json: true}), /정책으로 막은 모델/);
  refused(await run(['ghost'], {json: true}), /등록되지 않은 실행기/);
  refused(await run(['plain:model-p'], {json: 'x'}), /--json에는 값을 붙이지 않는다/);
  const broken = await run(['plain:model-p'], {json: true}, {start: () => { throw new Error('바닥 실패'); }});
  assert.deepEqual([broken.error.message, broken.logs, broken.last], ['바닥 실패', [], null]);
  assert.match(broken.errors.join('\n'), /시작됨/, '실패 전 안내도 표준 오류로 간다');
  const home = tmp('home');
  const unsaved = await run(['plain:model-p'], {json: true}, {home, start: () => fs.mkdirSync(soloLastPath(home))});
  assert.deepEqual([unsaved.error, unsaved.logs.length], [null, 1]);
  assert.match(unsaved.errors.join('\n'), /직전 선택을 저장하지 못했다/);
});

test('열기 --json: 인자가 없으면 터미널이어도 고르는 화면 없이 종료 코드 2로 거절한다', async () => {
  for (const tty of [true, false]) {
    const r = await run([], {json: true}, {tty, last: A, input: '\n'});
    refused(r, /고르는 화면을 띄울 수 없다[\s\S]*^ {2}kadan solo claude:model-a:high --json$/m);
    assert.deepEqual(r.calls, []);
  }
});

// ---- --json이 없을 때는 그대로 ----
test('--json 없는 열기 출력과 고르는 화면은 글자까지 그대로다', async () => {
  const direct = await run(['claude:model-a:high']);
  assert.deepEqual(direct.logs, ['시작됨: kadan-memo-solo-1', '자유 세션을 열었다: memo-solo-1 (claude · model-a · high)']);
  assert.deepEqual((await run([], {cmd: 'my-ai'})).logs.at(-1), '자유 세션을 열었다: memo-solo-1');
  const bad = {runner: 'claude', model: 'model-x', effort: 'low'};
  const settings = {...SETTINGS, runners: {...SETTINGS.runners, broken: {}}};
  const picked = await run([], {}, {tty: true, input: '3\n2\n', last: bad, settings});
  assert.equal(picked.error, null);
  // readline은 TERM에 따라 커서 이동·지우기 글자를 내기도 하고(xterm) 안 내기도 한다(dumb). 그 글자만 지우고 화면 전체를 견준다.
  const screen = picked.screen.replace(/\x1b\[\d*[GJ]/g, '');
  assert.equal(screen, [`직전 선택(claude · model-x · low)은 지금 쓸 수 없습니다(${BLOCKED}). 다시 고르세요.`,
    '자유 세션을 열 실행기와 모델을 고르세요.', '', '즐겨찾기', '  1) plain · model-p',
    `\x1b[2m  2) claude · model-x · low (고를 수 없음: ${BLOCKED})\x1b[0m`, '', '실행기와 모델', '  3) claude · model-a',
    '  4) plain · kimi/k3[1m]', 'broken: 모델 목록을 읽지 못해 뺐다(등록되지 않은 실행기: broken)', '',
    '번호: 3\r', '2\r', '', 'claude · model-a의 강도를 고르세요.', '  1) low', '  2) high', '', '번호: '].join('\n'));
});

// ---- 실물 CLI ----
const cliEnv = (home, extra = {}) => {
  const env = {...process.env, KADAN_HOME: home, KADAN_FLOOR: 'tmux', KADAN_WINDOW: 'none',
    KADAN_CODEX_MODELS_CACHE: path.join(home, 'no-such-models.json'), ...extra};
  for (const name of ['TMUX', 'TMUX_PANE', 'KADAN_ROLE', 'KADAN_ROLE_PROFILE']) delete env[name];
  return env;
};
const cli = (args, {env, cwd}) => {
  const r = spawnSync(process.execPath, [cliPath, 'solo', ...args],
    {env, cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']});
  return {status: r.status, out: r.stdout, err: r.stderr};
};
const snapshot = dir => fs.existsSync(dir)
  ? fs.readdirSync(dir, {recursive: true}).sort().map(name => {
    const s = fs.statSync(path.join(dir, name));
    return [name, s.size, s.mtimeMs];
  }) : null;

test('실물 목록: 홈을 건드리지 않고 tmux·ocx를 부르지 않으며 어떤 홈에서도 종료 코드 0이다', () => {
  // 부르면 흔적을 남기는 가짜 tmux·ocx.
  const bin = tmp('bin'), mark = path.join(tmp('mark'), 'called');
  for (const name of ['tmux', 'ocx']) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho ${name} >> '${mark}'\nexit 1\n`, {mode: 0o755});
  }
  const call = (home, args = ['options', '--json'], cwd = folder('memo')) =>
    cli(args, {cwd, env: cliEnv(home, {PATH: `${bin}:${process.env.PATH}`})});
  const ready = () => {
    const home = tmp('home');
    fs.writeFileSync(settingsPath(home), JSON.stringify(SETTINGS));
    writeSoloLast(home, A);
    return home;
  };
  const paused = ready(), badWindow = ready(), ledger = ready(), badLedger = ready(), bare = tmp('bare');
  fs.writeFileSync(path.join(paused, 'storage-paused.json'), '{}');
  fs.writeFileSync(path.join(badWindow, 'window-setting.json'), '{');
  fs.writeFileSync(path.join(badLedger, 'kadan.sqlite'), '원장이 아니다');
  appendLedger({kind: 'plan', board: 'fixture', cards: []}, ledger);
  const missing = path.join(tmp('none'), 'not-yet');
  for (const home of [paused, badWindow, ledger, badLedger, ready()]) {
    const before = snapshot(home);
    for (const cwd of [folder('memo'), home, folder('팀-감독')]) {
      const r = call(home, undefined, cwd);
      assert.deepEqual([r.status, r.err], [0, '']);
      assert.equal(JSON.parse(r.out).items.length, 5);
    }
    assert.equal(call(home, ['options']).status, 0);
    assert.equal(call(home, ['options', '--json', '--name', 'x']).status, 2);
    assert.deepEqual(snapshot(home), before);
  }
  for (const home of [bare, missing]) {
    const before = snapshot(home), r = call(home);
    assert.deepEqual([r.status, r.err, JSON.parse(r.out).items], [0, '', []]);
    assert.deepEqual(snapshot(home), before);
  }
  assert.equal(fs.existsSync(mark), false, 'tmux·ocx를 부르지 않는다');
  // 대조: 여는 명령은 같은 가짜 tmux를 부른다(흔적이 실제로 남는다). 실패한 열기는 표준 출력이 비어 있다.
  const opened = call(ready(), ['plain:model-p', '--hidden', '--json']);
  assert.notEqual(opened.status, 0);
  assert.equal(opened.out, '');
  assert.match(fs.readFileSync(mark, 'utf8'), /tmux/);
});

test('실물 거절: 옵션 순서와 상관없이 --json은 값을 받지 않고, 받지 않는 것은 표준 출력 없이 종료 코드 2', () => {
  const home = tmp('home'), env = cliEnv(home), cwd = folder('memo');
  fs.writeFileSync(settingsPath(home), JSON.stringify(SETTINGS));
  assert.equal(cli(['--json', 'options'], {env, cwd}).status, 0);
  for (const args of [['options', '--json', 'x'], ['options', '--json=x'], ['options', '--hidden'],
    ['options', '--name', 'x'], ['options', '--all'], ['options', '--dry-run'],
    ['options', '--cmd', 'x'], ['options', '--', 'x'], ['--json']]) {
    const r = cli(args, {env, cwd});
    assert.deepEqual([r.status, r.out], [2, ''], args.join(' '));
    assert.match(r.err, /^오류: /);
  }
  assert.equal(cli(['options', '--help'], {env, cwd}).out.trim(), SOLO_USAGE);
  assert.match(SOLO_USAGE, /^ {2}kadan solo options \[--json\]/m);
});

test('실물 왕복: 목록이 낸 arg를 인자 하나로 넘기면 그 실행기·모델·강도로 열리고 표준 출력은 JSON 한 줄이다',
  {skip: spawnSync('tmux', ['-V']).status !== 0}, t => {
    const home = ledgerHome(), cwd = folder('round'), bin = tmp('bin');
    const prior = {KADAN_SOCKET: process.env.KADAN_SOCKET, TMUX_TMPDIR: process.env.TMUX_TMPDIR};
    process.env.KADAN_SOCKET = `s${process.pid}json`;
    // 실행 폴더 안에 둬 강제 종료 때도 함께 치운다(소켓 경로 한도 104바이트보다 짧다).
    const sockDir = fs.mkdtempSync(path.join(process.env.TMUX_TMPDIR || '/tmp', 'ks-'));
    process.env.TMUX_TMPDIR = sockDir;
    t.after(() => {
      tmux(['kill-server']);
      fs.rmSync(sockDir, {recursive: true, force: true});
      for (const [key, value] of Object.entries(prior)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    });
    const fake = `#!${process.execPath}\nprocess.stdout.write('› ');process.stdin.resume();\n`;
    for (const name of ['claude', 'plain-ai']) fs.writeFileSync(path.join(bin, name), fake, {mode: 0o755});
    fs.writeFileSync(settingsPath(home), JSON.stringify(SETTINGS));
    const env = cliEnv(home, {PATH: `${bin}:${process.env.PATH}`});
    const list = JSON.parse(cli(['options', '--json'], {env, cwd}).out);
    const picks = list.items.filter(i => !i.problem).flatMap(({runner, model, effort, arg, efforts}) =>
      efforts ? efforts.map(level => ({runner, model, ...level})) : [{runner, model, effort, arg}]);
    assert.deepEqual(picks.map(p => p.arg),
      ['plain:model-p', 'claude:model-a:low', 'claude:model-a:high', 'plain:kimi/k3[1m]']);
    picks.forEach(({arg, ...choice}, i) => {
      const r = cli([arg, '--json'], {env, cwd}), role = `round-solo-${i + 1}`;
      assert.equal(r.status, 0, r.err);
      assert.match(r.out, /^[^\n]+\n$/, '한 줄뿐이다');
      assert.deepEqual(JSON.parse(r.out), {version: 1, role, session: `kadan-${role}`, ...choice});
      assert.match(r.err, new RegExp(`시작됨: kadan-${role}`));
      assert.equal(tmux(['has-session', '-t', `=kadan-${role}`]).status, 0);
      const started = readLedger(home).find(e => e.kind === 'start' && e.role === role);
      assert.ok(started.cmd.includes(choice.model), started.cmd);
      if (choice.effort) assert.match(started.cmd, new RegExp(`--effort ${choice.effort}`));
      assert.deepEqual(readSoloLast(home).last, choice);
    });
  });
