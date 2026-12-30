// kadan conductor — 지금 폴더 레포의 감독을 한 줄로 새로 연다. 레포 이름·모델은 모두 가짜(sample-repo)다.
// 자리(이름·상위)는 `kadan take --profile conductor`와 같아야 한다: 표의 줄마다 두 판정을 나란히 부른다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {ADOPT_USAGE} from '../src/adopt.mjs';
import {CONDUCTOR_USAGE, cmdConductor, planConductor} from '../src/commands/conductor.mjs';
import {SESSION_EXISTS} from '../src/commands/start.mjs';
import {REASON_TEXT, planSuper} from '../src/commands/super.mjs';
import {CONDUCTOR_NAME_LIMIT, NAME_FAILURES, planTake} from '../src/take-plan.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {sessionName} from '../src/cli-basics.mjs';
import {CMD, asHome, asSettings} from './helpers/start-as-fixture.mjs';

const HOME = '/nonexistent-kadan-home';
const REPO = '/w/sample-repo';
const SUPER = 'sample-repo-슈퍼감독';
const start = (role, cwd = REPO, extra = {}) =>
  ({kind: 'start', role, session: `kadan-${role}`, cwd, roleProfile: 'super', cmd: 'sleep 1', panePid: 100, ...extra});
const stop = role => ({kind: 'stop', role, session: `kadan-${role}`});
const conductorStart = role => start(role, REPO, {roleProfile: 'conductor'});
const input = ({cwd = REPO, home = HOME, entries = [], live = []}) =>
  ({cwd, home, entries, alive: name => live.includes(name), livePid: () => 100, rootOf: dir => dir || null});

// ---- 같음 시험: docs/adopt.md 자리 표의 `--profile conductor` 열 ----
// want가 [이름, 상위]면 둘 다 그 자리, 글자면 둘 다 멈추고 planConductor의 action이 그 값이다.
const used = Array.from({length: CONDUCTOR_NAME_LIMIT}, (_, i) => conductorStart(i ? `sample-repo-감독-${i + 1}` : 'sample-repo-감독'));
const ROWS = [
  ['슈퍼감독 없음', {}, ['sample-repo-감독', '@user']],
  ['슈퍼감독이 꺼져 있음', {entries: [start(SUPER), stop(SUPER)]}, ['sample-repo-감독', '@user']],
  ['슈퍼감독 하나', {entries: [start(SUPER)], live: [`kadan-${SUPER}`]}, ['sample-repo-감독', SUPER]],
  ['다른 이름의 슈퍼감독 하나', {entries: [start('내-슈퍼')], live: ['kadan-내-슈퍼']}, ['sample-repo-감독', '내-슈퍼']],
  ['슈퍼감독 하나 + 시작 기록이 있는 이름', {entries: [start(SUPER), conductorStart('sample-repo-감독'), stop('sample-repo-감독')],
    live: [`kadan-${SUPER}`]}, ['sample-repo-감독-2', SUPER]],
  ['슈퍼감독 하나 + 기록 있는 이름 + 기록 없이 살아 있는 -2', {entries: [start(SUPER), conductorStart('sample-repo-감독')],
    live: [`kadan-${SUPER}`, 'kadan-sample-repo-감독', 'kadan-sample-repo-감독-2']}, ['sample-repo-감독-3', SUPER]],
  ['슈퍼감독 없음 + 이미 쓴 이름', {entries: [conductorStart('sample-repo-감독')]}, ['sample-repo-감독-2', '@user']],
  ['슈퍼감독 여럿', {entries: [start('a-슈퍼'), start('b-슈퍼')], live: ['kadan-a-슈퍼', 'kadan-b-슈퍼']}, 'multiple'],
  ['같은 이름 충돌: 시작 기록 없음', {live: [`kadan-${SUPER}`]}, 'conflict', 'no-record'],
  ['같은 이름 충돌: 폴더 없음', {entries: [start(SUPER, null)], live: [`kadan-${SUPER}`]}, 'conflict', 'no-cwd'],
  ['같은 이름 충돌: PID 다름', {entries: [start(SUPER, REPO, {panePid: 7})], live: [`kadan-${SUPER}`]}, 'conflict', 'pid-changed'],
  ['같은 이름 충돌: 다른 폴더', {entries: [start(SUPER, '/elsewhere/sample-repo')], live: [`kadan-${SUPER}`]}, 'conflict', 'other-root'],
  ['같은 이름 충돌: 다른 프로필', {entries: [start(SUPER, REPO, {roleProfile: 'worker'})], live: [`kadan-${SUPER}`]}, 'conflict', 'other-profile'],
  ['꺼진 정규화 이름과 겹침(ended): 슈퍼감독 없음과 같다', {cwd: '/w/qa-app',
    entries: [start('qa-app-슈퍼감독', '/w/qa.app'), stop('qa-app-슈퍼감독')]}, ['qa-app-감독', '@user']],
  ['꺼진 정규화 이름과 겹침(ended) + 이름에 못 쓰는 폴더', {cwd: '/w/qa.app',
    entries: [start('qa-app-슈퍼감독', '/w/qa-app'), stop('qa-app-슈퍼감독')]}, 'name-unusable'],
  ['기록 폴더 안', {cwd: '/w/kadan-home/x', home: '/w/kadan-home'}, 'inside-home'],
  ['이름에 못 쓰는 폴더(빈칸)', {cwd: '/w/my repo'}, 'name-unusable'],
  ['이름에 못 쓰는 폴더 + 슈퍼감독 하나', {cwd: '/w/my.repo', entries: [start('내-슈퍼', '/w/my.repo')], live: ['kadan-내-슈퍼']}, 'name-unusable'],
  ['이름을 모두 씀', {entries: used}, 'names-used'],
];
const plans = given => {
  const args = input(given);
  const plan = planSuper(args);
  const take = () => planTake({argv: [], flags: {profile: 'conductor'}, plan, entries: args.entries, alive: args.alive, sessionName});
  return {plan, take, conductor: planConductor(args)};
};

for (const [label, given, want, reason] of ROWS) {
  test(`take --profile conductor와 같은 자리: ${label}`, () => {
    const {plan, take, conductor} = plans(given);
    if (Array.isArray(want)) {
      assert.deepEqual([conductor.action, conductor.role, conductor.parent], ['start', ...want]);
      assert.deepEqual(take(), {role: conductor.role, profile: 'conductor', parent: conductor.parent});
      return;
    }
    // 이름 실패 두 가지는 take 쪽 이유 코드까지 같아야 한다(그 밖의 멈춤에는 이유 코드가 없다).
    const nameFailure = Object.values(NAME_FAILURES).includes(want) ? want : undefined;
    assert.throws(take, error => error.code === ADOPT_USAGE && error.reason === nameFailure);
    assert.equal(conductor.action, want);
    assert.equal(conductor.parent, undefined, '멈춘 판정에는 상위가 없다');
    if (reason) assert.deepEqual([conductor.reason, plan.reason], [reason, reason]);
  });
}

test('위 표는 확인 불가 이유 5가지와 ended 겹침을 실제로 지난다', () => {
  assert.deepEqual(ROWS.filter(row => row[2] === 'conflict').map(row => row[3]).sort(), Object.keys(REASON_TEXT).sort());
  const ended = ROWS.filter(([label]) => label.includes('(ended)')).map(([, given]) => planSuper(input(given)));
  assert.deepEqual(ended.map(plan => [plan.action, plan.ended]), [['conflict', true], ['conflict', true]]);
});

// ---- cmdConductor 배선: start를 가짜로 끼워 넘긴 값과 멈춤 문구만 본다 ----
function call(given, flags = {}, startWith = () => {}) {
  const calls = [], lines = [], print = console.error, code = process.exitCode;
  console.error = line => lines.push(line);
  try {
    cmdConductor([], flags, {...input(given), start: (...args) => { calls.push(args); return startWith(); }});
    return {calls, exit: process.exitCode, text: lines.join('\n')};
  } finally { console.error = print; process.exitCode = code; }
}

test('배선: 늘 새 이름으로, 새로 만들기 전용으로 start를 부르고 --as·--reason만 넘긴다', () => {
  const only = {createOnly: true, unusedOnly: true};
  assert.deepEqual(call({}).calls, [[['sample-repo-감독'], {profile: 'conductor', parent: '@user'}, only]]);
  const live = {entries: [start(SUPER), conductorStart('sample-repo-감독')], live: [`kadan-${SUPER}`, 'kadan-sample-repo-감독']};
  assert.deepEqual(call(live, {as: 'fake:m1:high', reason: '이유'}).calls,
    [[['sample-repo-감독-2'], {profile: 'conductor', parent: SUPER, as: 'fake:m1:high', reason: '이유'}, only]]);
});

test('배선: 멈추는 판정은 start를 부르지 않고 종료 코드 1, 이유와 직접 띄우는 명령을 보인다', () => {
  for (const [label, given, want, reason] of ROWS.filter(row => typeof row[2] === 'string' && row[2] !== 'inside-home')) {
    const {calls, exit, text} = call(given);
    assert.deepEqual([calls, exit], [[], 1], label);
    assert.match(text, /^오류: .*`kadan start <이름> --profile conductor --parent <역할 또는 @user>`로 띄우세요\./, label);
    // take에만 있는 길(kadan take <이름>·맨 --parent)로 안내하지 않는다.
    assert.doesNotMatch(text, /kadan take/, label);
    if (want === 'multiple') assert.match(text, /2개 살아 있어.*\n {2}a-슈퍼 {2}\(세션 kadan-a-슈퍼, .*\n {2}b-슈퍼 /, label);
    if (reason) assert.ok(text.includes(REASON_TEXT[reason]), label);
    if (reason === 'other-root') assert.match(text, /시작 폴더 \/elsewhere\/sample-repo/);
  }
});

test('배선: start의 이름 충돌이 아닌 실패는 삼키지 않는다', () => {
  assert.throws(() => call({}, {}, () => { throw new Error('다른 실패'); }), /다른 실패/);
});

test('배선: 잘못된 인자·옵션은 원장을 읽기 전에 사용법과 종료 2로 끝난다', () => {
  // 읽으면 바로 던지는 깨진 원장을 기본 홈으로 둔다. 원장을 먼저 읽으면 사용법 대신 그 오류가 난다.
  const broken = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-conductor-broken-'));
  fs.writeFileSync(path.join(broken, 'kadan.sqlite'), '원장이 아닌 글'.repeat(100));
  const keep = {home: process.env.KADAN_HOME, exit: process.exit, print: console.error};
  const lines = [], started = [];
  process.env.KADAN_HOME = broken;
  process.exit = code => { throw Object.assign(new Error('종료'), {exit: code}); };
  console.error = line => lines.push(line);
  try {
    const open = (argv, flags) => () => cmdConductor(argv, flags, {start: (...args) => started.push(args)});
    for (const [argv, flags] of [[['내이름'], {}], [['-h'], {}], [['--', '--help'], {}], [[], {hidden: true}], [[], {parent: '@user'}], [[], {reason: '이유만'}]]) {
      lines.length = 0;
      assert.throws(open(argv, flags), error => error.exit === 2, JSON.stringify([argv, flags]));
      assert.deepEqual(lines, [`오류: ${CONDUCTOR_USAGE}`]);
    }
    // 맞게 친 호출은 이 홈의 원장을 읽다가 멈춘다: 위 시험이 정말 깨진 원장 앞에서 돌았다.
    assert.throws(open([], {}), error => error.exit === undefined);
    assert.deepEqual(started, []);
  } finally {
    process.env.KADAN_HOME = keep.home;
    process.exit = keep.exit;
    console.error = keep.print;
  }
});

// ---- 실제 CLI + 격리 tmux(-L 소켓, TMUX 제거, 창 none, 알림 off) ----
const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const skip = spawnSync('tmux', ['-V']).status !== 0;

function rig(t, name, {parents = null} = {}) {
  const home = asHome(asSettings(), 'kadan-conductor-');
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-conductor-repo-')));
  const repo = path.join(work, 'sample-repo');
  fs.mkdirSync(path.join(repo, 'sub'), {recursive: true});
  assert.equal(spawnSync('git', ['-C', repo, 'init', '-q']).status, 0);
  // 실제 AI 도구 대신 잠자는 가짜 스크립트만 쓴다.
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  for (const runner of ['agy', 'claude', 'codex', 'omo']) fs.writeFileSync(path.join(bin, runner), '#!/bin/sh\nexec sleep 60\n', {mode: 0o755});
  const socket = `kadan-cond-${name}-${process.pid}`;
  // LANG를 UTF-8로 둔다: 없으면 tmux가 한글 세션 이름의 글자를 밑줄로 바꿔 이름 대조가 어긋난다.
  const env = {...process.env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', PATH: `${bin}:${process.env.PATH}`, KADAN_HOME: home, KADAN_SOCKET: socket, KADAN_FLOOR: 'tmux',
    KADAN_WINDOW: 'none', KADAN_NOTIFY: 'off', KADAN_ALT_CHECK_MS: '0', KADAN_TRUST_TRIES: '1', KADAN_TRUST_INTERVAL_MS: '1',
    KADAN_START_BRIEF_TRIES: '1', KADAN_START_BRIEF_INTERVAL_MS: '1'};
  for (const key of ['TMUX', 'TMUX_PANE', 'KADAN_ROLE']) delete env[key];
  t.after(() => {
    console.log(`격리 소켓 kill-server: ${socket}`);
    spawnSync('tmux', ['-L', socket, 'kill-server'], {env});
  });
  const table = path.join(home, 'hierarchy.json');
  if (parents) {
    fs.writeFileSync(table, JSON.stringify(parents));
    appendLedger({kind: 'hierarchy-loaded', path: table, hash: 'seed', pid: 1, by: 'watch'}, home);
  }
  const run = (args, {cwd = repo, extra = {}} = {}) =>
    spawnSync(process.execPath, [CLI, ...args], {env: {...env, ...extra}, cwd, encoding: 'utf8', timeout: 30_000});
  const starts = () => readLedger(home).filter(entry => entry.kind === 'start');
  const sessions = () => spawnSync('tmux', ['-L', socket, 'list-sessions', '-F', '#{session_name}'], {env, encoding: 'utf8'})
    .stdout.split('\n').filter(Boolean).sort();
  return {home, repo, work, run, starts, sessions, parents: () => JSON.parse(fs.readFileSync(table, 'utf8'))};
}

test('실제 CLI: 슈퍼감독이 없으면 @user 아래로, 두 번 치면 -2로 새 세션이 하나 더 뜬다(하위 폴더에서도)', {skip}, t => {
  const r = rig(t, 'none', {parents: {}});
  const first = r.run(['conductor']);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const second = r.run(['conductor'], {cwd: path.join(r.repo, 'sub')});
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.deepEqual(r.starts().map(e => [e.role, e.roleProfile]), [['sample-repo-감독', 'conductor'], ['sample-repo-감독-2', 'conductor']]);
  assert.deepEqual(r.sessions(), ['kadan-sample-repo-감독', 'kadan-sample-repo-감독-2']);
  assert.deepEqual(r.parents(), {'sample-repo-감독': '@user', 'sample-repo-감독-2': '@user'});
  assert.match(first.stdout, /감시 등록: sample-repo-감독 → @user/);
  // 끈 이름도 다시 쓰지 않는다(그 대화를 깨울 수 있게).
  assert.equal(r.run(['stop', 'sample-repo-감독']).status, 0);
  assert.equal(r.run(['conductor']).status, 0);
  assert.equal(r.starts().at(-1).role, 'sample-repo-감독-3');
});

test('실제 CLI: 살아 있는 슈퍼감독이 하나면 그 아래로 등록하고, 역할 세션이 쳐도 상위는 부른 쪽이 아니다', {skip}, t => {
  const r = rig(t, 'one', {parents: {}});
  assert.equal(r.run(['super']).status, 0);
  const result = r.run(['conductor']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, new RegExp(`감시 등록: sample-repo-감독 → ${SUPER}`));
  const byRole = r.run(['conductor'], {extra: {KADAN_ROLE: 'x-작업자'}});
  assert.equal(byRole.status, 0, byRole.stdout + byRole.stderr);
  assert.deepEqual(r.parents(), {[SUPER]: '@user', 'sample-repo-감독': SUPER, 'sample-repo-감독-2': SUPER});
  assert.equal(r.starts().filter(e => e.role === SUPER).length, 1, '슈퍼감독에는 손대지 않는다');
});

test('실제 CLI --as: 고른 등록 모델로 띄우고, 역할 세션은 --reason이 있어야 하며, 등록 밖 모델은 띄우기 전에 거절한다', {skip}, t => {
  const r = rig(t, 'as');
  const noReason = r.run(['conductor', '--as', 'agy:gem-t-high'], {extra: {KADAN_ROLE: 'x-감독'}});
  assert.equal(noReason.status, 2);
  assert.match(noReason.stderr, /역할 세션이 --as를 쓰려면 --reason <이유>/);
  const unknown = r.run(['conductor', '--as', 'codex:gpt-t-none:high']);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /codex에서 고를 수 없는 모델: gpt-t-none/);
  assert.deepEqual([r.starts(), r.sessions()], [[], []]);
  const ok = r.run(['conductor', '--as', 'agy:gem-t-high', '--reason', '시험 이유'], {extra: {KADAN_ROLE: 'x-감독'}});
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  const [entry] = r.starts();
  assert.deepEqual([entry.role, entry.cmd, entry.overrideKind, entry.runnerChoice, entry.overrideReason],
    ['sample-repo-감독', CMD.agy, 'as', {runner: 'agy', model: 'gem-t-high'}, '시험 이유']);
  // 사람은 이유 없이도 된다.
  assert.equal(r.run(['conductor', '--as', 'agy:gem-t-high']).status, 0);
});

test('실제 CLI 거절: 인자·모르는 옵션·--reason 단독은 사용법과 종료 2, 기록 폴더 안은 2, 쓰기 일시정지면 멈춘다 — 세션·시작 기록 0', {skip}, t => {
  const r = rig(t, 'no');
  for (const args of [['내이름'], ['--hidden'], ['--parent', '@user'], ['--work', 'a/b'], ['--profile', 'conductor'], ['--cmd', 'x'], ['--reason', '이유만']]) {
    const result = r.run(['conductor', ...args]);
    assert.deepEqual([result.status, result.stdout, result.stderr], [2, '', `오류: ${CONDUCTOR_USAGE}\n`], args.join(' '));
  }
  const inside = r.run(['conductor'], {cwd: r.home});
  assert.equal(inside.status, 2);
  assert.match(inside.stderr, /카단 기록 폴더/);
  const unusable = path.join(r.work, 'my.repo');
  fs.mkdirSync(unusable);
  const bad = r.run(['conductor'], {cwd: unusable});
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /역할 이름\(my\.repo-감독\)을 쓸 수 없다/);
  // 저장 전환 중에는 세션을 만들기 전에 멈춘다. 도움말은 읽기만 하므로 그대로 보인다.
  fs.writeFileSync(path.join(r.home, 'storage-paused.json'), '{}');
  const paused = r.run(['conductor']);
  assert.deepEqual([paused.status, paused.stderr], [1, '오류: 저장 전환 중: 쓰기와 외부 실행이 중지되었습니다\n']);
  assert.equal(r.run(['conductor', '--help']).stdout, `${CONDUCTOR_USAGE}\n`);
  fs.renameSync(path.join(r.home, 'storage-paused.json'), path.join(r.home, 'storage-paused.off'));
  assert.deepEqual([r.starts(), r.sessions()], [[], []]);
});

test('이름을 고른 뒤 남이 먼저 쓰면(SESSION_EXISTS) 붙지 않고 다시 치라고 알리며 종료 2', () => {
  const script = `import {cmdConductor} from ${JSON.stringify(new URL('../src/commands/conductor.mjs', import.meta.url).href)};
cmdConductor([], {}, {cwd: '/w/sample-repo', home: '/nonexistent', entries: [], alive: () => false, rootOf: dir => dir,
  start: () => { throw Object.assign(new Error('x'), {code: ${JSON.stringify(SESSION_EXISTS)}}); }});`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {encoding: 'utf8', env: process.env});
  assert.deepEqual([result.status, result.stderr], [2, '오류: sample-repo-감독은(는) 방금 다른 곳에서 쓰기 시작한 이름이다 — 다시 치세요\n']);
});
