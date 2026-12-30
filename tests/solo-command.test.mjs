// 자유 세션(solo) PR 2: `kadan solo` 입구 — 자동 이름, 새로 만들기 전용과 이름 충돌 재시도, 직전 선택 파일, 쓰기 직전 재검사,
// 고르는 화면. 격리 홈만 쓰고 실행기·모델·레포 이름은 모두 가짜다. 마지막 시험만 격리 tmux 서버에서 실제 CLI를 띄운다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {spawn, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {NAME_RETRIES, SOLO_USAGE, cmdSolo, soloMenu} from '../src/commands/solo.mjs';
import {SESSION_EXISTS, cmdStart, isDuplicateSessionFailure} from '../src/commands/start.mjs';
import {nextSoloName, soloNameBase} from '../src/solo-name.mjs';
import {readSoloLast, soloLastPath, writeSoloLast} from '../src/solo-last.mjs';
import {createFailureReason, tmux} from '../src/floor-tmux.mjs';
import {SETTINGS_ROLES, blockModel, readSettings, settingsPath, unblockModel} from '../src/runner-settings.mjs';
import {claudeSettingsPath, withStopHook, writeClaudeSettings} from '../src/stop-hook-settings.mjs';
import {appendLedger, ledgerHome, readLedger} from '../src/ledger.mjs';
import {floor} from '../src/floor.mjs';
import {sleepStop} from '../src/lifecycle-tail.mjs';

const cliPath = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const tmp = name => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `ksolo-${name}-`)));
const git = (cwd, ...args) => {
  const who = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];
  const r = spawnSync('git', ['-C', cwd, ...who, ...args], {encoding: 'utf8'});
  assert.equal(r.status, 0, r.stderr);
};
const folder = (name, parent = tmp('dir')) => {
  const dir = path.join(parent, name);
  fs.mkdirSync(dir, {recursive: true});
  return dir;
};
const repo = name => { const dir = folder(name); git(dir, 'init', '-q'); return dir; };
const started = (role, roleProfile = 'solo') => ({kind: 'start', role, session: `kadan-${role}`, roleProfile});

// claude는 강도를 받는 실행기, plain은 받지 않는 실행기, broken은 모델 목록 파일을 읽지 못하는 실행기다.
const SETTINGS = {version: 1, revision: 1, activePreset: 'P', presets: {P: {roles: {}}},
  runners: {
    claude: {spawn: 'claude --model {model} --effort {effort}',
      models: [{model: 'model-a', efforts: ['low', 'high']}, {model: 'model-x', efforts: ['low']}]},
    plain: {spawn: 'plain-ai --model {model}', models: [{model: 'model-p'}, {model: 'model-q'}]},
  },
  blocked: [{model: 'model-x', reason: '시험용 차단'}, {model: 'model-q', roles: ['worker'], reason: '작업자만 차단'}],
  favorites: [{runner: 'plain', model: 'model-p'}, {runner: 'claude', model: 'model-x', effort: 'low'}]};
const A = {runner: 'claude', model: 'model-a', effort: 'high'};

// 한 번의 kadan solo: 가짜 시작 함수(start)로 세션을 만들지 않고 부른 값만 모은다.
async function run(argv, flags = {}, opts = {}) {
  const home = opts.home ?? tmp('home');
  if (opts.settings !== null) fs.writeFileSync(settingsPath(home), JSON.stringify(SETTINGS));
  if (opts.last) writeSoloLast(home, opts.last);
  const calls = [], stdin = new PassThrough(), stdout = new PassThrough();
  stdin.isTTY = stdout.isTTY = opts.tty === true;
  let screen = '';
  stdout.on('data', chunk => { screen += chunk; });
  if (opts.input !== undefined) stdin.end(opts.input);
  const logs = [], errors = [], saved = [console.log, console.error];
  console.log = line => logs.push(line); console.error = line => errors.push(line);
  let error = null;
  try {
    await cmdSolo(argv, flags, {home, stdin, stdout,
      cwd: opts.cwd ?? folder('memo'), alive: opts.alive ?? (() => false),
      ...(opts.settingsOf ? {settingsOf: opts.settingsOf} : {}),
      start: ([role], given, options) => {
        calls.push({role, flags: {...given}, options});
        opts.start?.(role, calls.length);
      }});
  } catch (caught) { error = caught; } finally { [console.log, console.error] = saved; }
  return {home, calls, logs, errors, error, screen, last: readSoloLast(home)};
}
const refused = (r, pattern, code = 2) => {
  assert.ok(r.error, '거절해야 한다');
  assert.equal(r.error.exitCode, code, r.error.message);
  assert.match(r.error.message, pattern);
};
const floorFailure = stderr => new Error(`세션 생성 실패: ${createFailureReason({stderr, status: 1})}`);
const herdrFailure = code => Object.assign(new Error(`${code}: 거절`), {code, exitCode: 2});
const exists = () => { throw Object.assign(new Error('있음'), {code: SESSION_EXISTS}); };

// ---- 자동 이름 ----
test('자동 이름: git 레포·worktree는 주 저장소 이름, git 밖은 폴더 이름, 이름을 만들 수 없으면 solo-N', () => {
  const home = tmp('home'), main = repo('sample-repo');
  git(main, 'commit', '-q', '--allow-empty', '-m', 'x');
  const tree = path.join(tmp('wt'), 'other-folder');
  git(main, 'worktree', 'add', '-q', tree);
  assert.equal(nextSoloName({cwd: main, home}), 'sample-repo-solo-1');
  assert.equal(nextSoloName({cwd: folder('sub', main), home}), 'sample-repo-solo-1');
  assert.equal(nextSoloName({cwd: tree, home}), 'sample-repo-solo-1');
  assert.equal(nextSoloName({cwd: folder('my memo (1)'), home}), 'my-memo-1-solo-1', '못 쓰는 글자는 -로, 양끝 -는 정리');
  assert.equal(nextSoloName({cwd: folder('((!!))'), home}), 'solo-1');
  assert.equal(soloNameBase('/', null), '');
});

test('자동 이름: 카단 기록 폴더 안이면 거절한다', () => {
  const home = tmp('home');
  for (const cwd of [home, folder('inner', home)])
    assert.throws(() => nextSoloName({cwd, home, base: 'x'}), e => e.exitCode === 2 && /카단 기록 폴더/.test(e.message));
});

test('자동 이름: 앞부분이 조직 낱말이나 못 쓰는 글자면 지어내지 않고 --name을 요구한다', async () => {
  for (const name of ['팀-감독', '작업자실', 'my.repo']) {
    const r = await run(['plain:model-p'], {}, {cwd: repo(name)});
    refused(r, /자동 이름을 지을 수 없다.*--name <이름>/s);
    assert.deepEqual(r.calls, []);
    assert.equal((await run(['plain:model-p'], {name: 'memo-one'}, {cwd: repo(name)})).calls[0].role, 'memo-one');
  }
});

test('자동 이름: 한 번도 안 쓴 첫 번호 — 쓴 적·살아 있음·관계표·다른 프로필·카드·업무·차례는 건너뛴다', () => {
  const at = extra => nextSoloName({cwd: folder('memo'), home: tmp('home'), ...extra});
  const stopped = [started('memo-solo-1'), {kind: 'stop', role: 'memo-solo-1'}];
  assert.equal(at({entries: stopped}), 'memo-solo-2', '끈 번호도 다시 쓰지 않는다');
  assert.equal(at({entries: [started('memo-solo-2')]}), 'memo-solo-1', '빈 번호가 아니라 안 쓴 첫 번호');
  assert.equal(at({entries: [started('memo-solo-1', 'worker')]}), 'memo-solo-2');
  const sameAddress = {kind: 'start', role: 'memo.solo-1', session: 'kadan-memo-solo-1'};
  assert.equal(at({entries: [sameAddress]}), 'memo-solo-2', '같은 세션 주소');
  assert.equal(at({alive: s => s === 'kadan-memo-solo-1'}), 'memo-solo-2');
  assert.equal(at({hierarchy: {'memo-solo-1': 'lead', child: 'memo-solo-2'}}), 'memo-solo-3');
  assert.equal(at({cards: [{key: 'r/c', role: 'memo-solo-1', status: 'assigned'},
    {key: 'r/d', turnOwner: 'memo-solo-2', status: 'ready'}]}), 'memo-solo-3');
  assert.equal(at({works: [{key: 'r/w', owner: 'memo-solo-1', status: 'open'}]}), 'memo-solo-2');
  assert.equal(at({skip: new Set(['memo-solo-1'])}), 'memo-solo-2');
  assert.equal(at({env: {KADAN_USER_NAMES: 'memo-solo-1'}}), 'memo-solo-2', '번호 하나만의 사정은 건너뛴다');
  // 많이 써도 막히지 않는다(번호는 계속 커진다). 끝없이 살아 있다고 답해도 멈춘다.
  assert.equal(at({entries: Array.from({length: 1500}, (_, i) => started(`memo-solo-${i + 1}`))}), 'memo-solo-1501');
  assert.throws(() => at({alive: () => true}), e => e.exitCode === 2 && /--name/.test(e.message));
});

// ---- 새로 만들기 전용·이름 충돌 재시도 ----
test('성공: solo 프로필·새로 만들기 전용으로 시작을 부르고, 만든 뒤에만 직전 선택을 저장한다', async () => {
  const r = await run(['claude:model-a:high'], {hidden: true});
  assert.equal(r.error, null);
  assert.deepEqual(r.calls, [{role: 'memo-solo-1', options: {createOnly: true, unusedOnly: true},
    flags: {profile: 'solo', cmd: 'claude --model model-a --effort high', hidden: true}}]);
  assert.deepEqual(r.logs, ['자유 세션을 열었다: memo-solo-1 (claude · model-a · high)']);
  assert.deepEqual(r.last, {version: 1, last: A, byRunner: {claude: {model: 'model-a', effort: 'high'}}});
});

test('이름 충돌만 다음 번호로 최대 3번 다시 하고, 넘으면 멈춘다', async () => {
  const twice = await run(['plain:model-p'], {}, {start: (_role, n) => { if (n <= 2) exists(); }});
  assert.equal(twice.error, null);
  assert.deepEqual(twice.calls.map(c => c.role), ['memo-solo-1', 'memo-solo-2', 'memo-solo-3']);
  assert.equal(twice.logs.length, 1);
  assert.match(twice.logs[0], /memo-solo-3/);
  assert.equal(NAME_RETRIES, 3);
  const always = await run(['plain:model-p'], {}, {start: exists});
  refused(always, /4번 연달아 겹쳐 멈췄다/, 1);
  assert.equal(always.calls.length, 4);
  assert.deepEqual([always.logs, always.last], [[], null], '성공 출력도 저장도 없다');
});

test('그 밖의 실패는 다시 하지 않는다(서버·폴더·원인 모름) — 저장도 성공 출력도 없다', async () => {
  for (const stderr of ['no server running on /x', "can't find x", 'something else']) {
    const r = await run(['plain:model-p'], {}, {start: () => { throw floorFailure(stderr); }});
    assert.match(r.error.message, /^세션 생성 실패/);
    assert.deepEqual([r.calls.length, r.logs, r.last], [1, [], null]);
  }
});

test('--name: 이미 살아 있거나 만드는 순간 겹치면 다시 하지 않고 거절한다. 조직 이름도 거절한다', async () => {
  const live = await run(['plain:model-p'], {name: 'memo-one'}, {alive: s => s === 'kadan-memo-one'});
  refused(live, /이미 살아 있는 이름이다: memo-one/);
  assert.equal(live.calls.length, 0);
  const raced = await run(['plain:model-p'], {name: 'memo-one'}, {start: exists});
  refused(raced, /이미 살아 있는 이름이다: memo-one/);
  assert.deepEqual([raced.calls.length, raced.last], [1, null]);
  for (const name of ['team-감독', 'watch', 'a.b']) refused(await run(['plain:model-p'], {name}), /이름으로 쓸 수 없다/);
});

test('바닥 실패 가르기: tmux 중복 세션과 herdr의 기존 주소 거절만 이름 충돌이고 나머지는 아니다', () => {
  assert.equal(isDuplicateSessionFailure(floorFailure('duplicate session: kadan-x')), true);
  assert.equal(isDuplicateSessionFailure(herdrFailure('KADAN_HERDR_EXISTING_ADDRESS')), true);
  const others = ['no server running', "can't find", 'too long', '알 수 없음'].map(floorFailure);
  others.push(herdrFailure('KADAN_HERDR_CONNECTION'), herdrFailure('rpc-error'));
  others.push(new Error('세션이 만들어지자마자 죽었다 — 같은 이름의 세션이 이미 있다('), new Error('x'), undefined);
  for (const other of others) assert.equal(isDuplicateSessionFailure(other), false, other?.message);
});

// ---- 실제 cmdStart와 이어 보기(세션을 만드는 바닥만 가짜) ----
// 격리 홈의 원장을 그대로 쓴다. create(부른 값, 몇 번째)가 던지면 그 시도는 실패다.
async function runReal(t, argv, flags, {create = () => {}, alive = () => false, name = 'race'} = {}) {
  const home = ledgerHome(), made = [];
  fs.writeFileSync(settingsPath(home), JSON.stringify(SETTINGS));
  fs.rmSync(soloLastPath(home), {force: true});
  // 한 시험에서 두 번 불러도 진짜 바닥으로 돌아오게 부를 때마다 되돌린다.
  const fakeCreate = given => { made.push(given); create(given, made.length); return {panePid: '77777'}; };
  const fakes = [t.mock.method(floor, 'alive', () => false), t.mock.method(floor, 'create', fakeCreate),
    t.mock.method(console, 'log', () => {}), t.mock.method(console, 'error', () => {})];
  let error = null;
  try { await cmdSolo(argv, {hidden: true, ...flags}, {cwd: folder(name), alive}); }
  catch (caught) { error = caught; } finally { for (const fake of fakes) fake.mock.restore(); }
  const timeline = role => readLedger(home).filter(e => e.role === role).map(e => e.kind)
    .filter(kind => ['start', 'stop'].includes(kind));
  return {home, made, error, timeline, last: readSoloLast(home)};
}

test('이름이 겹쳐 다시 하는 사이 막힌 모델은 열지도 기억하지도 않는다. 바뀐 실행 명령은 다시 할 때 따른다', async t => {
  const change = next => (_given, n) => {
    if (n > 1) return;
    fs.writeFileSync(settingsPath(ledgerHome()), JSON.stringify({...SETTINGS, ...next}));
    throw floorFailure('duplicate session: x');
  };
  const blocked = await runReal(t, ['plain:model-p'], {},
    {name: 'block', create: change({blocked: [{model: 'model-p', reason: '방금 막음'}]})});
  refused(blocked, /방금 막음/);
  assert.deepEqual([blocked.made.length, blocked.last], [1, null]);
  const plain = {...SETTINGS.runners.plain, spawn: 'plain-ai --fresh --model {model}'};
  const fresh = await runReal(t, ['plain:model-p'], {},
    {name: 'fresh', create: change({runners: {...SETTINGS.runners, plain}})});
  assert.equal(fresh.error, null);
  assert.deepEqual(fresh.made.map(c => [c.role, c.cmd]), [['fresh-solo-1', 'plain-ai --model model-p'],
    ['fresh-solo-2', 'plain-ai --fresh --model model-p']]);
});

test('자동 이름을 고른 뒤 남이 그 번호로 열고 잠재웠으면 덮어쓰지 않고 다음 번호로 간다. 직접 준 이름은 다시 쓴다', async t => {
  const session = 'kadan-nap-solo-1';
  let raced = false;
  const alive = () => {
    if (!raced) {
      raced = true;
      appendLedger({...started('nap-solo-1'), cmd: 'other-ai'});
      appendLedger({kind: 'stop', role: 'nap-solo-1', session, sleep: true});
    }
    return false;
  };
  const auto = await runReal(t, [], {cmd: 'my-ai'}, {name: 'nap', alive});
  assert.equal(auto.error, null);
  assert.deepEqual(auto.made.map(c => c.role), ['nap-solo-2']);
  assert.deepEqual(auto.timeline('nap-solo-1'), ['start', 'stop']);
  assert.ok(sleepStop(readLedger(auto.home), session), '잠든 대화를 그대로 깨울 수 있다');
  const direct = await runReal(t, [], {cmd: 'my-ai', name: 'nap-solo-1'}, {name: 'nap'});
  assert.equal(direct.error, null);
  assert.deepEqual(direct.made.map(c => c.role), ['nap-solo-1'], '직접 준 이름은 꺼진 이름을 다시 쓸 수 있다');
});

test('herdr가 만들기 직전에 기존 주소라며 거절해도 다음 번호로 다시 한다', async t => {
  const r = await runReal(t, [], {cmd: 'my-ai'}, {name: 'herd',
    create: (_given, n) => { if (n === 1) throw herdrFailure('KADAN_HERDR_EXISTING_ADDRESS'); }});
  assert.equal(r.error, null);
  assert.deepEqual(r.made.map(c => c.role), ['herd-solo-1', 'herd-solo-2']);
  assert.deepEqual([r.timeline('herd-solo-1'), r.timeline('herd-solo-2')], [[], ['start']]);
});

// ---- 직전 선택 파일 ----
test('직전 선택 파일: 권한 600, 임시 파일이 남지 않고, 다른 실행기의 기억을 지키며, 손상이면 없는 것으로 본다', () => {
  const home = tmp('home');
  assert.equal(readSoloLast(home), null);
  writeSoloLast(home, A);
  writeSoloLast(home, {runner: 'plain', model: 'model-p'});
  assert.equal(fs.statSync(soloLastPath(home)).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(home), ['solo-last.json']);
  assert.deepEqual(readSoloLast(home), {version: 1, last: {runner: 'plain', model: 'model-p', effort: null},
    byRunner: {claude: {model: 'model-a', effort: 'high'}, plain: {model: 'model-p', effort: null}}});
  for (const bad of ['{', 'null', '[]', '{"version":2}', '{"version":1,"last":{"runner":"a"},"byRunner":{}}',
    '{"version":1,"last":{"runner":"a","model":"m"},"byRunner":{"a":1}}',
    '{"version":1,"last":{"runner":"a","model":"m","effort":3},"byRunner":{}}']) {
    fs.writeFileSync(soloLastPath(home), bad);
    assert.equal(readSoloLast(home), null, bad);
  }
  writeSoloLast(home, A);
  assert.deepEqual(readSoloLast(home).last, A, '손상된 파일 위에도 새로 쓴다');
});

test('--cmd: 명령을 그대로 쓰고 직전 선택을 바꾸지 않으며 실행 모델 설정이 없어도 된다', async () => {
  const kept = await run([], {cmd: 'my-ai --model z'}, {last: A});
  assert.equal(kept.calls[0].flags.cmd, 'my-ai --model z');
  assert.deepEqual(kept.last.last, A);
  const none = await run([], {cmd: 'my-ai'}, {settings: null});
  assert.deepEqual([none.error, none.calls.length, none.last], [null, 1, null]);
  refused(await run(['plain'], {}, {settings: null}), /실행 모델 설정이 없다/);
});

test('직전 선택을 저장하지 못해도 이미 뜬 세션은 성공이고 알리기만 한다', async () => {
  const home = tmp('home');
  const r = await run(['plain:model-p'], {}, {home, start: () => fs.mkdirSync(soloLastPath(home))});
  assert.equal(r.error, null);
  assert.match(r.errors.join('\n'), /직전 선택을 저장하지 못했다/);
});

// ---- Stop 훅 ----
test('설정 표로 만든 명령에 Stop 훅 설정이 붙지 않는다(같은 홈의 작업자 명령에는 붙는다)', async () => {
  const home = ledgerHome();
  writeClaudeSettings(home);
  assert.match(withStopHook('claude --model model-a', home, undefined, {roleProfile: 'worker'}), /--settings/);
  const r = await run(['claude:model-a:low'], {}, {home});
  assert.equal(r.calls[0].flags.cmd, 'claude --model model-a --effort low');
});

// ---- 쓰기 직전 재검사 ----
test('직접 지정: 차단·목록 밖·강도 불일치·없는 실행기는 띄우기 전에 거절한다', async () => {
  for (const [value, pattern] of [['claude:model-x:low', /정책으로 막은 모델/], ['claude:nope:low', /고를 수 없는 모델/],
    ['claude:model-a:max', /지원하지 않는 강도/], ['claude:model-a', /지원하지 않는 강도/],
    ['plain:model-p:low', /강도를 받지 않는다/], ['ghost:m', /등록되지 않은 실행기/]]) {
    const r = await run([value]);
    refused(r, pattern);
    assert.deepEqual([r.calls, r.last], [[], null]);
  }
  assert.equal((await run(['plain:model-q'])).calls.length, 1, '작업자 자리만 막은 모델은 자유 세션에서 쓸 수 있다');
});

// 전역 차단에서 일부 역할만 푼 모델(TODO:KDN-TODO-846). 실제 block·unblock 명령 함수가 만든 설정을 그대로 쓴다.
test('전역 차단에서 일부 역할만 풀어도 직접 지정·직전 선택·실행기 지름길·즐겨찾기·모델 목록이 모두 막힌다', async () => {
  const model = 'model-p', pick = {runner: 'plain', model}, home = tmp('home');
  fs.writeFileSync(settingsPath(home), JSON.stringify({...SETTINGS, blocked: []}));
  const meta = () => ({revision: readSettings(home).revision, by: '시험', reason: '전체 금지', record: () => {}});
  const check = async held => {
    const settings = readSettings(home), settingsOf = () => settings;
    const direct = await run(['plain:model-p'], {}, {settingsOf});
    const short = await run(['plain'], {}, {settingsOf, last: pick});
    const enter = await run([], {}, {settingsOf, last: pick, tty: true, input: held ? '' : '\n'});
    const rows = soloMenu(settings, null).rows.filter(row => row.model === model);
    if (!held) {
      for (const r of [direct, short, enter]) assert.deepEqual([r.error, r.calls.length], [null, 1]);
      assert.deepEqual(rows.map(row => [row.group, row.problem]), [['즐겨찾기', null]]);
      return;
    }
    refused(direct, /정책으로 막은 모델: model-p — 전체 금지/);
    refused(short, /직전 선택\(plain · model-p\)은 지금 쓸 수 없다\(정책으로 막은 모델/);
    assert.doesNotMatch(short.error.message, /kadan solo plain:model-p/, '고를 수 있는 모델로 안내하지 않는다');
    assert.match(enter.screen, /직전 선택\(plain · model-p\)은 지금 쓸 수 없습니다/);
    for (const r of [direct, short, enter]) assert.equal(r.calls.length, 0);
    assert.deepEqual(rows.map(row => [row.group, Boolean(row.problem)]), [['즐겨찾기', true]], '실행기 표에서는 빠진다');
  };
  blockModel(home, {model, ...meta()});
  await check(true);
  for (const roles of ['reviewer', 'worker']) {
    unblockModel(home, {model, roles, ...meta()});
    await check(true);
  }
  unblockModel(home, {model, ...meta()});
  await check(false);
  // 대조: 처음부터 같은 역할들만 막은 항목(표식 없음)은 지금처럼 자유 세션에서 쓸 수 있다.
  blockModel(home, {model, roles: SETTINGS_ROLES.filter(role => role !== 'reviewer').join(','), ...meta()});
  await check(false);
});

test('실행기 지름길: 그 실행기의 직전 모델로 열고, 없거나 막혔으면 고를 수 있는 모델을 안내하며 거절한다', async () => {
  const home = tmp('home');
  writeSoloLast(home, A);
  const ok = await run(['claude'], {}, {home, last: {runner: 'plain', model: 'model-p'}});
  assert.equal(ok.calls[0].flags.cmd, 'claude --model model-a --effort high', '마지막 선택이 다른 실행기여도 그 실행기의 기억을 쓴다');
  const none = await run(['claude'], {}, {last: {runner: 'plain', model: 'model-p'}});
  refused(none, /claude로 마지막에 고른 모델이 없다/);
  assert.match(none.error.message, /^ {2}kadan solo claude:model-a:<low\|high>$/m);
  assert.doesNotMatch(none.error.message, /model-x/, '막은 모델은 안내하지 않는다');
  const blocked = await run(['claude'], {}, {last: {runner: 'claude', model: 'model-x', effort: 'low'}});
  refused(blocked, /지금 쓸 수 없다\(정책으로 막은 모델/);
  // `mail`은 실행기 이름이 아니라 일괄 우편 하위 명령이다(tests/solo-mail.test.mjs).
  for (const name of ['ghost', 'constructor']) refused(await run([name]), /등록되지 않은 실행기/);
});

test('실행기 지름길: 기억 파일에 다른 실행기 이름이 섞여도 요청한 실행기가 바뀌지 않는다', async () => {
  const same = {models: [{model: 'same'}]};
  const settings = {...SETTINGS, runners: {alpha: {spawn: 'fake-alpha {model}', ...same},
    beta: {spawn: 'fake-beta {model}', ...same}}, favorites: []};
  const memory = runner => ({version: 1, last: {runner: 'alpha', model: 'same', effort: null},
    byRunner: {alpha: {runner, model: 'same', effort: null}, beta: {model: 'same'}}});
  const home = tmp('home');
  for (const runner of ['beta', null, 3]) {
    fs.writeFileSync(soloLastPath(home), JSON.stringify(memory(runner)));
    assert.deepEqual(readSoloLast(home).byRunner, {beta: {model: 'same', effort: null}}, '어긋난 항목만 버린다');
    const r = await run(['alpha'], {}, {home, settingsOf: () => settings});
    refused(r, /alpha로 마지막에 고른 모델이 없다/);
    assert.equal(r.calls.length, 0);
  }
  fs.writeFileSync(soloLastPath(home), JSON.stringify(memory('alpha')));
  const ok = await run(['alpha'], {}, {home, settingsOf: () => settings});
  assert.equal(ok.calls[0].flags.cmd, 'fake-alpha same');
  assert.deepEqual(ok.last.byRunner.alpha, {model: 'same', effort: null});
});

test('고르는 동안 설정이 바뀌면 띄우기 직전의 설정으로 다시 검사한다', async () => {
  let reads = 0;
  const later = {...SETTINGS, blocked: [{model: 'model-p', reason: '방금 막음'}]};
  const r = await run([], {}, {tty: true, input: '1\n', last: {runner: 'plain', model: 'model-p'},
    settingsOf: () => reads++ ? later : SETTINGS});
  refused(r, /방금 막음/);
  assert.equal(r.calls.length, 0);
});

// ---- 옵션·터미널 아님 ----
test('받지 않는 옵션·남는 인자·빈 값은 종료 코드 2로 거절한다', async () => {
  for (const flag of ['parent', 'work', 'execution', 'profile', 'as', 'reason', 'fallback', 'createOnly'])
    refused(await run(['plain:model-p'], {[flag]: 'x'}), new RegExp(`받지 않는 옵션: --${flag}`));
  refused(await run(['plain', 'model-p']), /인자는 하나만/);
  refused(await run(['plain:model-p'], {cmd: 'x'}), /함께 쓸 수 없다/);
  for (const value of [true, '', ['a', 'b']]) {
    refused(await run([], {cmd: value}), /--cmd에는/);
    refused(await run(['plain:model-p'], {name: value}), /--name에는/);
  }
  for (const value of ['plain:', ':m', 'a:b:c:d', 'a:b,c:d']) refused(await run([value]), /꼴로 하나만/);
});

test('터미널이 아니면 묻지 않고 종료 코드 2와 바로 칠 명령을 보인다', async () => {
  const last = await run([], {hidden: true}, {last: A});
  refused(last, /^ {2}kadan solo claude:model-a:high --hidden$/m);
  refused(await run([]), /^ {2}kadan solo <실행기>:<모델>\[:<강도>\]$/m);
  const blocked = await run([], {}, {last: {runner: 'claude', model: 'model-x', effort: 'low'}});
  refused(blocked, /지금 쓸 수 없습니다.*kadan solo <실행기>/s);
  for (const r of [last, blocked]) assert.deepEqual([r.calls, r.screen], [[], '']);
});

// ---- 고르는 화면 ----
test('고르는 화면: 직전 선택 → 즐겨찾기 → 실행기 표 순서, 같은 선택은 한 번만, 못 읽는 실행기는 알리고 뺀다', () => {
  const settings = {...SETTINGS, runners: {...SETTINGS.runners, broken: {catalog: 'x'}}};
  const {rows, notes} = soloMenu(settings, {runner: 'plain', model: 'model-p', effort: null});
  assert.deepEqual(rows.map(r => [r.group, r.runner, r.model, Boolean(r.problem)]), [
    ['직전 선택', 'plain', 'model-p', false], ['즐겨찾기', 'claude', 'model-x', true],
    ['실행기와 모델', 'claude', 'model-a', false], ['실행기와 모델', 'plain', 'model-q', false]]);
  assert.match(notes.join(), /broken/);
});

test('고르는 화면: 엔터는 직전 선택, 번호와 강도 고르기, 잘못된 번호는 다시 묻고, 막힌 즐겨찾기는 거절한다', async () => {
  const enter = await run([], {}, {tty: true, input: '\n', last: A});
  assert.equal(enter.error, null);
  assert.equal(enter.calls[0].flags.cmd, 'claude --model model-a --effort high');
  assert.match(enter.screen, /1\) claude · model-a · high[\s\S]*즐겨찾기[\s\S]*실행기와 모델/);
  // 1) 직전 선택 2) plain model-p 3) 막힌 claude model-x 4) claude model-a(강도 고르기) 5) plain model-q
  const pick = await run([], {}, {tty: true, input: '9\nabc\n3\n4\n\n1\n', last: A});
  assert.equal(pick.error, null);
  assert.equal(pick.calls[0].flags.cmd, 'claude --model model-a --effort low');
  assert.equal(pick.screen.match(/1부터 5까지의 번호를 적으세요/g).length, 2);
  assert.match(pick.screen, /3번은 고를 수 없습니다: 정책으로 막은 모델/);
  assert.match(pick.screen, /1부터 2까지의 번호를 적으세요/, '강도에는 엔터 기본이 없다');
  assert.deepEqual(pick.last.last, {...A, effort: 'low'});
});

test('고르는 화면: 직전 선택이 막혔으면 버리고 다시 고르게 하며, 고르지 않고 끝내면 띄우지 않는다', async () => {
  const blocked = {runner: 'claude', model: 'model-x', effort: 'low'};
  const again = await run([], {}, {tty: true, input: '\n1\n', last: blocked});
  assert.match(again.screen, /직전 선택\(claude · model-x · low\)은 지금 쓸 수 없습니다/);
  assert.match(again.screen, /번호를 적으세요/, '버린 뒤에는 엔터 기본이 없다');
  assert.equal(again.calls[0].flags.cmd, 'plain-ai --model model-p');
  const quit = await run([], {}, {tty: true, input: '', last: A});
  refused(quit, /고르지 않고 끝냈다/, 1);
  assert.equal(quit.calls.length, 0);
});

// ---- 실물 CLI(격리 홈·격리 tmux·가짜 실행기) ----
test('실물: 동시에 두 번 치면 서로 다른 이름의 새 세션 둘이 뜨고, 살아 있는 이름·거절은 아무것도 만들지 않는다',
  {skip: spawnSync('tmux', ['-V']).status !== 0}, async t => {
    const home = ledgerHome(), cwd = repo('sample-repo'), bin = tmp('bin');
    const prior = {KADAN_SOCKET: process.env.KADAN_SOCKET, TMUX_TMPDIR: process.env.TMUX_TMPDIR};
    process.env.KADAN_SOCKET = `s${process.pid}solo2`;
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
    fs.writeFileSync(path.join(bin, 'claude'), fake, {mode: 0o755});
    fs.writeFileSync(settingsPath(home), JSON.stringify(SETTINGS));
    fs.rmSync(soloLastPath(home), {force: true});
    writeClaudeSettings(home);
    assert.ok(fs.existsSync(claudeSettingsPath(home)));
    appendLedger({kind: 'plan', board: 'fixture', cards: []}, home); // 저장소를 먼저 만들어 두 명령이 만들기를 다투지 않게 한다
    const env = {...process.env, KADAN_HOME: home, KADAN_FLOOR: 'tmux', KADAN_WINDOW: 'none',
      PATH: `${bin}:${process.env.PATH}`};
    for (const name of ['TMUX', 'TMUX_PANE', 'KADAN_ROLE', 'KADAN_ROLE_PROFILE']) delete env[name];
    const call = args => new Promise(resolve => {
      const child = spawn(process.execPath, [cliPath, 'solo', ...args], {env, cwd, stdio: ['ignore', 'pipe', 'pipe']});
      let out = '', err = '';
      child.stdout.on('data', b => { out += b; }); child.stderr.on('data', b => { err += b; });
      child.on('close', status => resolve({status, out, err}));
    });
    // 같은 홈을 쓰는 앞 시험들의 시작 기록은 빼고 센다.
    const starts = () => readLedger(home).filter(e => e.kind === 'start' && e.role.startsWith('sample-repo-'));

    const both = await Promise.all([call(['claude:model-a:high']), call(['claude:model-a:low'])]);
    for (const r of both) assert.equal(r.status, 0, r.err);
    assert.deepEqual(starts().map(e => e.role).sort(), ['sample-repo-solo-1', 'sample-repo-solo-2']);
    for (const e of starts()) {
      assert.equal(e.roleProfile, 'solo');
      assert.doesNotMatch(e.cmd, /--settings/, 'Stop 훅 설정이 붙지 않는다');
      assert.equal(tmux(['has-session', '-t', `=${e.session}`]).status, 0);
    }
    assert.equal(fs.statSync(soloLastPath(home)).mode & 0o777, 0o600);

    const before = [starts().length, fs.readFileSync(soloLastPath(home), 'utf8')];
    const live = await call(['claude:model-a:low', '--name', 'sample-repo-solo-1']);
    assert.equal(live.status, 2);
    assert.match(live.err, /이미 살아 있는 이름이다/);
    // 앞의 확인을 지난 뒤 이름이 살아난 경우: 새로 만들기 전용 시작은 남의 세션에 붙지 않고 이름 충돌을 알린다.
    const again = {profile: 'solo', cmd: 'claude', hidden: true};
    assert.throws(() => cmdStart(['sample-repo-solo-1'], again, {createOnly: true}),
      error => error.code === SESSION_EXISTS && /sample-repo-solo-1/.test(error.message));
    const pipe = await call([]);
    assert.equal(pipe.status, 2);
    assert.match(pipe.err, /kadan solo claude:model-a:(high|low)\n/);
    const parent = await call(['claude', '--parent', 'x']);
    assert.equal(parent.status, 2);
    assert.deepEqual([starts().length, fs.readFileSync(soloLastPath(home), 'utf8')], before);

    const help = await call(['--help']);
    assert.deepEqual([help.status, help.out.trim()], [0, SOLO_USAGE]);
    const third = await call(['claude', '--hidden']);
    assert.equal(third.status, 0, third.err);
    assert.match(third.out, /자유 세션을 열었다: sample-repo-solo-3/);
  });
