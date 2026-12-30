// kadan take(옛 이름 promote·adopt): 이름·프로필·상위·모델 자동 결정과 실패 닫힘. 레포 이름·모델은 모두 가짜다.
// 성공 경로는 주입한 함수로만 본다 — 실물 CLI가 진짜 대화를 복제해 띄우지 않게, CLI 시험은 시작 전에 멈추는 경로만 쓴다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {ADOPT_USAGE, runAdopt} from '../src/adopt.mjs';
import {readSettings} from '../src/runner-settings.mjs';
import {readLedger, readMailLedger} from '../src/ledger.mjs';
import {COMMANDS, LEGACY_ALIASES, WINDOW_NOTICE_COMMANDS} from '../src/cli.mjs';
import {SUPER_EXISTS_REFRESH_HINT, TAKE_USAGE, nextUnusedConductorRole, planTake, resolveTake, takeModel}
  from '../src/take-plan.mjs';
import {promoteModel} from '../src/solo-promote.mjs';
import {planSuper} from '../src/commands/super.mjs';
import {asHome, asSettings, c} from './helpers/start-as-fixture.mjs';
import {promoteBriefSender} from '../src/start-brief.mjs';
import {lateAutopilotFor} from '../src/commands/start.mjs';
import {lateMessage} from '../src/autopilot-late.mjs';

const ROOT = '/w/sample-repo';
const superStart = (role = 'sample-repo-슈퍼감독') => ({kind: 'start', role, session: `kadan-${role}`, cwd: ROOT, roleProfile: 'super'});
const PLAN = {
  start: {action: 'start', root: ROOT, role: 'sample-repo-슈퍼감독'},
  attach: {action: 'attach', root: ROOT, role: 'sample-repo-슈퍼감독', target: superStart('내-슈퍼')},
  multiple: {action: 'multiple', root: ROOT, role: 'sample-repo-슈퍼감독', matches: [superStart('a-슈퍼'), superStart('b-슈퍼')]},
  conflict: {action: 'conflict', root: ROOT, role: 'sample-repo-슈퍼감독', session: 'kadan-sample-repo-슈퍼감독', reason: 'other-root', otherCwd: '/w/other'},
  inside: {action: 'inside-home', message: '카단 기록 폴더 안에서는 띄우지 않는다'},
};
const usage = (fn, pattern) => assert.throws(fn, error => error.code === ADOPT_USAGE && (!pattern || pattern.test(error.message)));
const take = (plan, argv = [], flags = {}, extra = {}) => planTake({argv, flags, plan: PLAN[plan], ...extra});

test('자동(--profile 생략): 슈퍼감독 없으면 <레포>-슈퍼감독(super, @user), 하나 있으면 그 아래 <레포>-감독', () => {
  assert.deepEqual(take('start'), {role: 'sample-repo-슈퍼감독', profile: 'super', parent: '@user'});
  assert.deepEqual(take('start', ['내이름'], {parent: '윗분'}), {role: '내이름', profile: 'super', parent: '윗분'});
  assert.deepEqual(take('attach'), {role: 'sample-repo-감독', profile: 'conductor', parent: '내-슈퍼'});
  assert.deepEqual(take('attach', ['새-감독'], {parent: '다른-상위'}), {role: '새-감독', profile: 'conductor', parent: '다른-상위'});
});

test('자동: 슈퍼감독 여럿·같은 이름 충돌·기록 폴더 안은 추측하지 않고 시작 전 멈춘다', () => {
  usage(() => take('multiple'), /2개 살아 있어.*a-슈퍼.*b-슈퍼.*--profile과 --parent/);
  usage(() => take('conflict'), /kadan-sample-repo-슈퍼감독.*다른 폴더에서 띄운.*\/w\/other/);
  for (const flags of [{}, {profile: 'super'}, {profile: 'conductor'}, {profile: 'conductor', parent: '윗분'}])
    usage(() => take('inside', [], flags), /카단 기록 폴더/);
});

test('--profile super: 살아 있는 슈퍼감독이 있으면 덮어쓰지 않고 교대 안내로 멈춘다', () => {
  usage(() => take('attach', [], {profile: 'super'}), /내-슈퍼.*덮어쓰지 않고.*kadan refresh/);
  assert.equal(SUPER_EXISTS_REFRESH_HINT('내-슈퍼'), (() => { try { take('attach', [], {profile: 'super'}); } catch (e) { return e.message; } })());
  usage(() => take('multiple', [], {profile: 'super'}), /2개 살아 있어/);
  usage(() => take('conflict', [], {profile: 'super'}), /확인되지 않는다/);
  assert.deepEqual(take('start', [], {profile: 'super'}), {role: 'sample-repo-슈퍼감독', profile: 'super', parent: '@user'});
});

test('--profile conductor: --parent 명시면 그대로(여럿·충돌도 막지 않음), 생략이면 슈퍼감독·@user·멈춤', () => {
  for (const plan of ['start', 'attach', 'multiple', 'conflict'])
    assert.deepEqual(take(plan, [], {profile: 'conductor', parent: '윗분'}), {role: 'sample-repo-감독', profile: 'conductor', parent: '윗분'}, plan);
  assert.deepEqual(take('attach', [], {profile: 'conductor'}), {role: 'sample-repo-감독', profile: 'conductor', parent: '내-슈퍼'});
  assert.deepEqual(take('start', [], {profile: 'conductor'}), {role: 'sample-repo-감독', profile: 'conductor', parent: '@user'});
  usage(() => take('multiple', [], {profile: 'conductor'}), /--parent <역할>로 직접/);
  usage(() => take('conflict', [], {profile: 'conductor'}), /--parent <역할>로 직접/);
});

test('감독 이름: 살아 있거나 원장 start 기록이 있는 이름을 건너뛴 첫 <레포>-감독(-N)', () => {
  const entries = [{kind: 'start', role: 'sample-repo-감독'}, {kind: 'stop', role: 'sample-repo-감독-3'}];
  const alive = session => session === 'kadan-sample-repo-감독-2';
  assert.equal(nextUnusedConductorRole({repo: 'sample-repo', entries, alive}), 'sample-repo-감독-3');
  assert.equal(take('attach', [], {}, {entries, alive}).role, 'sample-repo-감독-3');
  assert.equal(nextUnusedConductorRole({repo: 'sample-repo'}), 'sample-repo-감독');
  usage(() => nextUnusedConductorRole({repo: 'r', alive: () => true}), /직접 적어라/);
});

test('사용법 오류는 시작 전 ADOPT_USAGE: 이름 둘·빈칸·잘못된 --profile·--harness·--effort·빈 --parent', () => {
  usage(() => take('start', ['a', 'b']), /하나만/);
  assert.match(TAKE_USAGE, /kadan take \[이름\]/);
  usage(() => take('start', ['a b']), /빈칸/);
  usage(() => take('start', [], {profile: 'worker'}), /--profile은 conductor/);
  usage(() => take('start', [], {profile: true}), /--profile은 conductor/);
  usage(() => take('start', [], {harness: 'gemini'}), /--harness는/);
  usage(() => take('start', [], {effort: 'HIGH'}), /--effort/);
  usage(() => take('start', [], {effort: true}), /--effort/);
  usage(() => take('start', [], {parent: true}), /--parent에는 값/);
  usage(() => take('start', [], {model: true}), /--model에는 값/);
});

const settingsOf = (change = () => {}) => { const value = asSettings(); change(value); return readSettings(asHome(value, 'kadan-take-')); };
const CLAUDE = {harness: 'claude', id: 'conv-1'};

test('--model 생략: 같은 실행기면 설정 기본 모델·강도를 채운다', () => {
  const settings = settingsOf();
  assert.deepEqual(takeModel({conversation: CLAUDE, profile: 'conductor', readSettings: () => settings}), {model: 'claude-t-opus', effort: 'high'});
  assert.deepEqual(takeModel({conversation: CLAUDE, profile: 'super', readSettings: () => settings}), {model: 'claude-t-opus', effort: 'medium'});
  // 강도는 사람이 주었거나 대화가 스스로 밝혔으면 채우지 않는다.
  assert.deepEqual(takeModel({flags: {effort: 'low'}, conversation: CLAUDE, profile: 'conductor', readSettings: () => settings}), {model: 'claude-t-opus'});
  assert.deepEqual(takeModel({conversation: {...CLAUDE, effort: 'max'}, profile: 'conductor', readSettings: () => settings}), {model: 'claude-t-opus'});
  // omo는 강도를 모델 문자열에 적으므로 채우지 않는다.
  const omo = settingsOf(value => { value.presets.B.roles.conductor = c('omo', 'omo-t-a', 'low'); });
  assert.deepEqual(takeModel({conversation: {harness: 'omo', id: 'x'}, profile: 'conductor', readSettings: () => omo}), {model: 'omo-t-a'});
});

test('--model 명시: 막히지 않은 모델은 입력 그대로 넘긴다(설정 없음·미등록·다른 역할만 차단)', () => {
  const direct = (model, settings, profile = 'conductor') =>
    takeModel({flags: {model}, conversation: CLAUDE, profile, readSettings: () => settings});
  assert.deepEqual(direct('m-x', null), {model: 'm-x'}, '설정 파일 없음');
  const settings = settingsOf();
  for (const profile of ['conductor', 'super'])
    for (const model of ['claude-t-opus', 'm-unregistered', 'gpt-t-revblock']) assert.deepEqual(direct(model, settings, profile), {model});
});

// 도착 역할마다 막는 설정: 전역 차단은 둘 다, 역할 차단은 그 역할만 막는다(TODO:KDN-TODO-817).
const blockedFor = roles => value => { value.blocked.push({model: 'claude-t-fable', ...(roles ? {roles} : {}), reason: '시험 막음'}); };

test('--model 명시: 도착 역할에서 막힌 모델은 승격과 같은 문구로 거절하고, 설정을 못 읽으면 실패 닫힘', () => {
  const direct = (profile, settings) =>
    takeModel({flags: {model: 'claude-t-fable'}, conversation: CLAUDE, profile, readSettings: () => settings});
  for (const [roles, refused] of [[undefined, ['conductor', 'super']], [['conductor'], ['conductor']], [['super'], ['super']]]) {
    const settings = settingsOf(blockedFor(roles));
    for (const profile of ['conductor', 'super']) {
      if (!refused.includes(profile)) { assert.deepEqual(direct(profile, settings), {model: 'claude-t-fable'}); continue; }
      const message = `${profile} 자리에서 막힌 모델이다: claude-t-fable(시험 막음) — --model <모델>로 도착 역할에서 쓸 수 있는 모델을 직접 적어라`;
      assert.throws(() => direct(profile, settings), error => error.code === ADOPT_USAGE && error.message === message);
      assert.throws(() => promoteModel({flags: {model: 'claude-t-fable'}, profile, readSettings: () => settings,
        source: {soloSource: {conversation: CLAUDE}}}), {message});
    }
  }
  const broken = () => { throw new Error('깨짐'); };
  for (const flags of [{model: 'claude-t-opus'}, {}])
    usage(() => takeModel({flags, conversation: CLAUDE, profile: 'conductor', readSettings: broken}),
      /^실행 모델 설정을 읽지 못했다\(깨짐\) — 도착 역할의 차단을 확인할 수 없어 승격하지 않는다$/u);
});

test('resolveTake: 막힌 --model은 자동으로 정한 도착 역할(super·conductor) 기준으로 거절한다', () => {
  const resolve = (plan, settings) => resolveTake({argv: [], flags: {model: 'claude-t-fable'}, plan: PLAN[plan], entries: [],
    alive: () => false, env: {}, detect: () => CLAUDE, readSettings: () => settings});
  const superOnly = settingsOf(blockedFor(['super'])), conductorOnly = settingsOf(blockedFor(['conductor']));
  usage(() => resolve('start', superOnly), /^super 자리에서 막힌 모델이다: claude-t-fable\(시험 막음\)/u);
  usage(() => resolve('attach', conductorOnly), /^conductor 자리에서 막힌 모델이다: claude-t-fable\(시험 막음\)/u);
  assert.equal(resolve('start', conductorOnly).flags.model, 'claude-t-fable');
  assert.equal(resolve('attach', superOnly).flags.model, 'claude-t-fable');
});

test('--model 생략 실패 닫힘: 설정 없음·손상·프로필 값 없음·막은 모델·다른 실행기', () => {
  const read = settings => () => settings;
  usage(() => takeModel({conversation: CLAUDE, profile: 'conductor', readSettings: read(null)}), /설정이 없어.*--model/);
  usage(() => takeModel({conversation: CLAUDE, profile: 'conductor', readSettings: () => { throw new Error('깨짐'); }}), /읽지 못했다\(깨짐\)/);
  const noSuper = settingsOf(value => { delete value.presets.B.roles.super; });
  usage(() => takeModel({conversation: CLAUDE, profile: 'super', readSettings: read(noSuper)}), /super 기본 모델이 없다/);
  const blocked = settingsOf(value => { value.blocked.push({model: 'claude-t-opus', reason: '시험 막음'}); });
  usage(() => takeModel({conversation: CLAUDE, profile: 'conductor', readSettings: read(blocked)}), /막혀 있다\(시험 막음\)/);
  const agy = settingsOf(value => { value.presets.B.roles.conductor = c('agy', 'gem-t-high'); });
  usage(() => takeModel({conversation: CLAUDE, profile: 'conductor', readSettings: read(agy)}), /agy · gem-t-high인데 지금 대화는 claude.*--model/);
});

test('resolveTake → runAdopt: 정한 이름·프로필·상위·모델로 같은 옮기기 본체가 시작한다', () => {
  const settings = settingsOf();
  const starts = [];
  for (const [plan, expected] of [['start', ['sample-repo-슈퍼감독', 'super', '@user']], ['attach', ['sample-repo-감독', 'conductor', '내-슈퍼']]]) {
    const detect = () => ({harness: 'claude', id: 'conv-1'});
    const resolved = resolveTake({argv: [], flags: {}, plan: PLAN[plan], entries: [], alive: () => false, env: {}, detect, readSettings: () => settings});
    assert.equal(resolved.role, expected[0]);
    const floor = {alive: () => false, read: () => '› '};
    const out = runAdopt({role: resolved.role, flags: {...resolved.flags, 'no-prompt': true}, floor, sessionName: r => `kadan-${r}`,
      detect: () => resolved.conversation, findTranscript: () => ({ok: true}), log: () => {},
      start: (argv, startFlags) => { starts.push([argv[0], startFlags.profile, startFlags.parent, startFlags.cmd]); }});
    assert.deepEqual([out.role, out.profile, out.parent], expected);
  }
  assert.deepEqual(starts.map(s => s.slice(0, 3)), [['sample-repo-슈퍼감독', 'super', '@user'], ['sample-repo-감독', 'conductor', '내-슈퍼']]);
  assert.match(starts[0][3], /^claude --resume conv-1 --fork-session --model claude-t-opus --effort medium/);
  assert.match(starts[1][3], /--model claude-t-opus --effort high/);
});

test('resolveTake: 대화를 모르면(Claude 밖, --resume 없음) 설정을 읽기 전에 ADOPT_USAGE', () => {
  usage(() => resolveTake({plan: PLAN.start, detect: () => null, readSettings: () => { throw new Error('읽으면 안 됨'); }}), /옮길 대화를 모른다/);
  usage(() => resolveTake({flags: {harness: 'codex'}, plan: PLAN.start, detect: () => null}), /--resume <대화ID>/);
});

test('CLI: take가 정식 이름이고 promote·adopt는 옛 이름(창 안내는 take만)', () => {
  assert.equal(typeof COMMANDS.take, 'function');
  assert.equal(COMMANDS.promote, undefined);
  assert.equal(COMMANDS.adopt, undefined);
  assert.equal(LEGACY_ALIASES.promote, 'take');
  assert.equal(LEGACY_ALIASES.adopt, 'take');
  assert.ok(WINDOW_NOTICE_COMMANDS.includes('take'));
  assert.ok(!WINDOW_NOTICE_COMMANDS.includes('promote') && !WINDOW_NOTICE_COMMANDS.includes('adopt'));
});

// 실물 CLI: 가짜 레포 폴더(sample-repo)·격리 홈·창 없음·Claude 대화 환경 없음. 모두 시작 전에 멈춰야 한다.
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
function runCli(args, {settings = null, repoName = 'sample-repo'} = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-take-cli-')));
  const repo = path.join(base, repoName);
  fs.mkdirSync(repo);
  spawnSync('git', ['-C', repo, 'init', '-q']);
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  if (settings) fs.writeFileSync(path.join(home, 'runner-settings.json'), JSON.stringify(settings, null, 2));
  const env = {...process.env, KADAN_HOME: home, KADAN_SOCKET: `t-take-${process.pid}-${Math.random().toString(36).slice(2)}`,
    KADAN_WINDOW: 'none', KADAN_NOTIFY: 'off'};
  for (const key of ['KADAN_ROLE', 'KADAN_ROTTIE_BIN', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_EFFORT', 'CODEX_THREAD_ID', 'TMUX', 'TMUX_PANE']) delete env[key];
  const run = spawnSync(process.execPath, [cli, ...args], {cwd: repo, env, encoding: 'utf8', timeout: 20000});
  const letters = readMailLedger(home).filter(event => event.kind === 'send' && event.role === '비서');
  return {run, letters, starts: readLedger(home).filter(event => event.kind === 'start')};
}

test('CLI: take·promote·adopt --help가 같고 take 사용법을 보인다', () => {
  const help = runCli(['take', '--help']).run;
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /카단으로 승격 \(take\)/);
  assert.match(help.stdout, /kadan take \[이름\]/);
  for (const old of ['promote', 'adopt']) assert.equal(runCli([old, '--help']).run.stdout, help.stdout, old);
});

for (const [name, args, pattern, settings] of [
  ['이름 둘', ['take', 'a', 'b'], /이름은 하나만/],
  ['잘못된 --profile', ['take', '--profile', 'worker'], /--profile은 conductor/],
  ['잘못된 --harness', ['take', '--harness', 'gemini'], /--harness는/],
  // --harness claude: agy 안에서 시험을 돌려도 프로세스 계보로 agy 대화를 찾지 않게 한다(Claude 변수는 뺐다).
  ['대화 모름', ['take', '--harness', 'claude'], /옮길 대화를 모른다/],
  ['설정 없음(--model 생략)', ['take', '--resume', 'abc', '--harness', 'codex'], /설정이 없어 super 기본 모델/],
  ['다른 실행기 기본값', ['take', '--resume', 'abc', '--harness', 'codex'], /claude · claude-t-opus인데 지금 대화는 codex/, asSettings()],
  ['옛 이름 promote도 같다', ['promote', '--resume', 'abc', '--harness', 'codex'], /설정이 없어 super 기본 모델/],
  ['막힌 --model(전역 차단 → super)', ['take', '--resume', 'abc', '--harness', 'codex', '--model', 'gpt-t-blocked'],
    /super 자리에서 막힌 모델이다: gpt-t-blocked\(시험 차단\)/, asSettings()],
  ['막힌 --model(감독만 차단 → conductor)', ['take', '--profile', 'conductor', '--resume', 'abc', '--harness', 'claude', '--model', 'claude-t-fable'],
    /conductor 자리에서 막힌 모델이다: claude-t-fable\(감독 금지\)/,
    {...asSettings(), blocked: [{model: 'claude-t-fable', roles: ['conductor'], reason: '감독 금지'}]}],
  ['막히지 않은 --model은 차단을 지나 대화 확인에서 멈춘다', ['take', '--resume', 'abc', '--harness', 'claude', '--model', 'claude-t-fable'],
    /대화 기록을 찾지 못했다: abc/, asSettings()],
  ['손상된 차단 칸이면 --model을 줘도 멈춘다', ['take', '--resume', 'abc', '--harness', 'codex', '--model', 'gpt-t-sol'],
    /실행 모델 설정 손상\(blocked 칸 모양\).*도착 역할의 차단을 확인할 수 없어/,
    {...asSettings(), blocked: [{model: 'gpt-t-sol', roles: 'conductor,super', reason: '손으로 고침'}]}],
]) {
  test(`CLI 실패 닫힘(${name}): 종료 코드 2, 비서 우편 0, 시작 기록 없음`, () => {
    const {run, letters, starts} = runCli(args, {settings});
    assert.equal(run.status, 2, run.stderr);
    assert.match(run.stderr, pattern);
    assert.doesNotMatch(run.stdout, /비서 우편함에 확인 요청 저장/);
    assert.equal(letters.length, 0);
    assert.deepEqual(starts, []);
  });
}

// ---- 2라운드 지적 회귀(exec-2ba5e991·exec-21f9466a) ----
test('[2ba5e991-3·21f9466a-2] 허용 목록 밖 옵션·값 붙은 스위치는 시작 전 ADOPT_USAGE(조용히 무시하지 않는다)', () => {
  for (const flags of [{'dry-run': true}, {as: 'claude:claude-t-fable:high', reason: 'r'}, {profle: 'conductor'}, {reason: 'r'}])
    usage(() => take('start', [], flags), /take에서 쓸 수 없는 옵션: --/);
  for (const name of ['hidden', 'no-prompt', 'inherit-mail'])
    for (const value of ['x', ['a', 'b']]) usage(() => take('start', [], {[name]: value}), new RegExp(`--${name}는 값 없는 옵션`));
  assert.deepEqual(take('start', [], {hidden: true, 'no-prompt': true, 'inherit-mail': true, help: true}).role, 'sample-repo-슈퍼감독');
  const detect = () => { throw new Error('감지까지 가면 안 됨'); };
  usage(() => resolveTake({argv: [], flags: {'dry-run': true}, plan: PLAN.start, entries: [], alive: () => false, env: {}, detect}),
    /--dry-run/);
});

test('[2ba5e991-2·21f9466a-1] --resume이 값 없음·두 번·빈 값이면 지금 대화를 감지하지 않고 거절', () => {
  const detect = () => { throw new Error('감지까지 가면 안 됨'); };
  for (const resume of [true, ['alpha', 'bravo'], '', '  '])
    usage(() => resolveTake({argv: [], flags: {resume}, plan: PLAN.start, entries: [], alive: () => false, env: {}, detect}),
      /--resume에는 대화 ID 하나가 필요하다/);
});

test('[21f9466a-6] 이름·--parent·폴더 이름 경계: `-`·앞뒤 하이픈·빈칸은 take 문구로 시작 전 거절', () => {
  for (const name of ['-', '-감독', '감독-', '-sample-repo-감독-']) usage(() => take('start', [name]), /쓸 수 없는 이름/);
  for (const parent of ['  @user  ', 'a b', '@user\t']) usage(() => take('start', [], {parent}), /--parent에 빈칸/);
  const spaced = {action: 'start', root: '/w/my repo', role: 'my repo-슈퍼감독'};
  usage(() => planTake({plan: spaced}), /역할 이름\(my repo-슈퍼감독\)을 쓸 수 없다 — kadan take <이름>/);
  const spacedAttach = {action: 'attach', root: '/w/my repo', role: 'my repo-슈퍼감독', target: superStart('내-슈퍼')};
  usage(() => planTake({plan: spacedAttach}), /my repo-감독.*kadan take <이름>/);
  assert.equal(planTake({argv: ['정상-감독'], plan: spacedAttach}).role, '정상-감독');
});

test('[21f9466a-6·2ba5e991-2·2ba5e991-3] 실물 CLI: 이름 `-`·값 없는 --resume·--dry-run은 take 문구로 종료 2, 빈칸 폴더는 이름에서 막히지 않는다', () => {
  const model = ['--harness', 'claude', '--model', 'claude-t-opus'];
  for (const [args, pattern, repoName] of [
    [['take', '-', '--resume', 'abc', ...model], /쓸 수 없는 이름: -/],
    [['take', '--resume', ...model], /--resume에는 대화 ID 하나/],
    [['take', '--dry-run', '--resume', 'abc', ...model], /take에서 쓸 수 없는 옵션: --dry-run/],
    // 빈칸 폴더의 자동 이름은 planSuper가 정규화한다(my-repo-슈퍼감독). 이름은 통과하고 없는 대화 번호에서 멈춘다.
    [['take', '--resume', 'abc', ...model], /대화 기록을 찾지 못했다: abc/, 'my repo'],
  ]) {
    const {run, letters, starts} = runCli(args, repoName ? {repoName} : {});
    assert.equal(run.status, 2, `${args.join(' ')}\n${run.stderr}`);
    assert.match(run.stderr, pattern, args.join(' '));
    assert.doesNotMatch(run.stderr, /kadan promote/);
    assert.equal(letters.length, 0);
    assert.deepEqual(starts, []);
  }
});

// ---- #561 합류: take도 승격 첫 안내 경로(promoteBriefSender)를 그대로 탄다 ----
const AUTOPILOT_ON = {kind: 'autopilot', phase: 'on', t: '2026-12-11T00:00:00.000Z', text: '밤새 진행', by: 'kyle'};
const AUTOPILOT_NOW = Date.parse('2026-12-11T01:00:00Z');
const humanHeld = () => Object.assign(new Error('전송 보류: 사람이 이 창에서 최근 입력함'), {code: 'KADAN_HUMAN_ACTIVE', delivery: 'not-sent'});
// resolveTake가 정한 이름·프로필 → cmdTake와 같은 배선(startWith·send·via promote)의 runAdopt. 바닥·원장·시계는 모의 값이다.
function takeWorld(planName, {failSends = 0} = {}) {
  const resolved = resolveTake({argv: [], flags: {resume: '019a', harness: 'codex', model: 'gpt-t-sol'}, plan: PLAN[planName],
    entries: [], alive: () => false, env: {}, detect: () => assert.fail('--resume이 있어 감지하지 않는다')});
  const session = `kadan-${resolved.role}`;
  let started = false, t = 0;
  const order = [], records = [], messages = [], startFlags = [];
  const floor = {alive: () => started, pid: () => '41', read: () => '› ', assertHumanIdle: () => {}};
  const lastStart = name => { order.push(`pin:${name}`); return name === session ? {kind: 'start', session, panePid: '41'} : null; };
  const brief = promoteBriefSender({floor, lastStart, log: () => {}, warn: () => {}, retry: {now: () => t, sleep: ms => { t += ms; }},
    lateAutopilot: ({role, roleProfile}) => lateAutopilotFor({role, roleProfile, via: 'promote', home: '/격리-없음', env: {},
      read: () => [AUTOPILOT_ON], record: e => records.push(e), now: () => AUTOPILOT_NOW}),
    sendGuarded: args => {
      messages.push(args);
      if (messages.length <= failSends) throw humanHeld();
      return {bytes: 1, mailId: 'm-take'};
    }});
  const out = runAdopt({role: resolved.role, flags: resolved.flags, env: {}, floor, sessionName: r => `kadan-${r}`, log: () => {},
    sleep: () => {}, findTranscript: () => ({ok: true}), send: brief.send,
    start: brief.startWith((argv, seen) => { order.push(`start:${argv[0]}`); startFlags.push(seen); started = true; }, r => `kadan-${r}`)});
  return {resolved, session, out, order, records, messages, startFlags, waited: t};
}

test('#561 합류: take 자동 슈퍼감독은 no-prompt 시작 직후 세대 고정, 보류 뒤 재시도, Autopilot 본문(via promote) 1통', () => {
  const w = takeWorld('start', {failSends: 1});
  assert.deepEqual([w.resolved.role, w.resolved.flags.profile], ['sample-repo-슈퍼감독', 'super']);
  assert.equal(w.out.prompt, 'sent');
  assert.equal(w.startFlags[0]['no-prompt'], true, 'cmdStart의 일반 첫 안내는 끈다');
  assert.deepEqual(w.order.slice(0, 2), ['start:sample-repo-슈퍼감독', `pin:${w.session}`], '시작 직후 그 세대를 고정');
  assert.equal(w.messages.length, 2, '보류 1번 뒤 보호 시간 지나 다시 보냄');
  assert.ok(w.waited > 0, '재시도 전에 기다렸다');
  assert.ok(w.messages.every(m => m.recordedPid === '41' && m.roleProfile === 'super'));
  assert.ok(w.messages.at(-1).message.includes(lateMessage(AUTOPILOT_ON, 'sample-repo-슈퍼감독')));
  assert.deepEqual(w.records.map(e => [e.kind, e.role, e.via, e.delivery, e.mailId]),
    [['autopilot-delivery', 'sample-repo-슈퍼감독', 'promote', 'ok', 'm-take']]);
});

test('#561 합류: take 자동 감독(슈퍼감독 1명)은 Autopilot 본문을 붙이지 않고 기록도 없다', () => {
  const w = takeWorld('attach');
  assert.deepEqual([w.resolved.role, w.resolved.flags.profile, w.resolved.flags.parent], ['sample-repo-감독', 'conductor', '내-슈퍼']);
  assert.equal(w.messages.length, 1);
  assert.ok(!w.messages[0].message.includes(AUTOPILOT_ON.text));
  assert.deepEqual(w.records, []);
});

test('#561 합류: 실제 cmdTake 배선이 promoteBriefSender·startWith(cmdStart)·brief.send·via promote를 쓴다', () => {
  const source = fs.readFileSync(new URL('../src/commands/quickstart.mjs', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('export function cmdTake('), source.indexOf('export function cmdAutostart('));
  assert.ok(body.length > 0);
  for (const pattern of [/const brief = promoteBriefSender\(\{floor, sendGuarded: guardedSend/, /lateAutopilotFor\(\{role, roleProfile, via: 'promote'\}\)/,
    /start: brief\.startWith\(cmdStart, sessionName\)/, /send: brief\.send/, /role: takeNoticeRole\(\{sub: argv\[0\], role, caller: process\.env\.KADAN_ROLE\}\)/])
    assert.match(body, pattern);
  // 창 설정 확인은 이름·모델 결정(resolveTake)보다 앞이다.
  assert.ok(body.indexOf('requireWindowChoice()') < body.indexOf('resolveTake('));
});

// ---- 폴더 이름을 정규화한 이름이 꺼진 남의 역할과 겹칠 때(planSuper의 conflict + ended) ----
test('꺼진 역할과 겹침: 겹치지 않는 이름·감독은 그대로 올리고, 겹치는 이름만 꺼져 있다고 알리며 멈춘다', () => {
  const role = 'qa-app-슈퍼감독', session = `kadan-${role}`;
  // 반대 방향(qa.app이 꺼져 있고 qa-app에서 올림)도 같다. qa-app은 자동 감독 이름도 쓸 수 있다.
  const back = [{kind: 'start', role, session, cwd: '/w/qa.app', roleProfile: 'super', cmd: 'claude', panePid: 1}, {kind: 'stop', role, session, sleep: true}];
  const other = planSuper({cwd: '/w/qa-app', home: '/nonexistent', entries: back, alive: () => false, rootOf: dir => dir});
  usage(() => planTake({plan: other, entries: back}), /꺼져 있는 kadan-qa-app-슈퍼감독과 겹친다.*\/w\/qa\.app/);
  assert.equal(planTake({argv: ['내-슈퍼감독'], plan: other, entries: back}).role, '내-슈퍼감독');
  assert.deepEqual(planTake({flags: {profile: 'conductor'}, plan: other, entries: back}), {role: 'qa-app-감독', profile: 'conductor', parent: '@user'});
  const entries = [{kind: 'start', role, session, cwd: '/w/qa-app', roleProfile: 'super', cmd: 'claude', panePid: 1}, {kind: 'stop', role, session, sleep: true}];
  const plan = planSuper({cwd: '/w/qa.app', home: '/nonexistent', entries, alive: () => false, rootOf: dir => dir});
  assert.deepEqual([plan.action, plan.ended], ['conflict', true]);
  const go = (argv, flags = {}) => planTake({argv, flags, plan, entries});
  assert.deepEqual(go(['내-슈퍼감독']), {role: '내-슈퍼감독', profile: 'super', parent: '@user'});
  assert.deepEqual(go(['내-슈퍼감독'], {profile: 'super'}), {role: '내-슈퍼감독', profile: 'super', parent: '@user'});
  assert.deepEqual(go(['내-감독'], {parent: '@user'}), {role: '내-감독', profile: 'super', parent: '@user'});
  assert.deepEqual(go(['내-감독'], {profile: 'conductor'}), {role: '내-감독', profile: 'conductor', parent: '@user'});
  assert.deepEqual(go(['내-감독'], {profile: 'conductor', parent: '윗분'}), {role: '내-감독', profile: 'conductor', parent: '윗분'});
  // 이름 없는 감독은 겹침이 아니라 폴더 이름의 점 때문에 멈춘다(전과 같다).
  usage(() => go([], {profile: 'conductor'}), /역할 이름\(qa\.app-감독\)을 쓸 수 없다/);
  for (const [argv, flags] of [[[], {}], [[], {profile: 'super'}], [[role], {}], [[role], {profile: 'super'}], [[role], {profile: 'conductor'}],
    [[role], {profile: 'conductor', parent: '윗분'}]]) {
    usage(() => go(argv, flags), /꺼져 있는 kadan-qa-app-슈퍼감독과 겹친다.*\/w\/qa-app.*kadan take <다른 이름>/);
    assert.throws(() => go(argv, flags), error => !/살아 있지만/.test(error.message));
  }
});
