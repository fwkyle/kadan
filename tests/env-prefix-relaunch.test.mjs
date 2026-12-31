// 환경 변수를 앞에 붙여 띄운 역할(`이름=값 claude …`)을 다시 띄울 때, 셸이 그 낱말을 명령 이름이 아니라 환경 변수로 읽고
// 값이 글자 그대로 실행기에 닿는지 본다. 재시작·깨우기·표 기반 비서 복원이 바닥에 넘긴 명령을 실제 /bin/sh·/bin/zsh(있으면)와
// 가짜 claude로 돌린다.
// 값에는 토큰이 들 수 있으므로 단언 실패 글에 값·명령줄을 싣지 않는다(이름만 적는다).
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {restartRole, assertNoEqualsExpansion} from '../src/restart.mjs';
import {reopenRole} from '../src/reopen.mjs';
import {checkpointSecretary, resumeSecretary, startDigest} from '../src/secretary-resume.mjs';
import {rebuildResumeCommand} from '../src/runner-table.mjs';
import {commandWords} from '../src/ai-identity.mjs';
import {quoteWord} from '../src/codex-option-merge.mjs';
import {writeClaudeSettings, claudeSettingsPath} from '../src/stop-hook-settings.mjs';
import {settingsWith} from './helpers/runner-table.mjs';

const ID = '0197aaaa-1111-4222-8333-444455556666', MODEL = 'claude-haiku-5-5';
const CLAUDE = `claude --model ${MODEL} --effort low --dangerously-skip-permissions`;
const VALUES = {
  '안전한 글자': '/plain/path', '공백': '/a b/c', '한글': '/설정/폴더', '작은따옴표': "it's 'x'", '큰따옴표': 'say "hi"',
  '달러': '$HOME ${HOME} $(touch marker)', '백틱': '`touch marker`', '셸 연산': 'a; touch marker & b | c > marker *',
  '역슬래시': 'a\\b\\', '섞음': `한글 'q' "d" $(touch marker) \`touch marker\``, '빈 값': '',
  '등호': '=', '등호 이름': '=kt-none', '등호 둘': '==', '콜론 뒤 등호': 'a:=kt-none', '콜론 뒤 등호 여럿': '/a:b:=kt-none:c',
};
// 맥 tmux의 기본 셸은 zsh다. 우분투 CI처럼 zsh가 없으면 sh만 본다.
const SHELLS = ['/bin/sh', '/bin/zsh'].filter(shell => fs.existsSync(shell));
const tmp = name => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `kadan-env-prefix-${name}-`)));

function fixture(cmd, role = 'w') {
  const home = tmp('home'), userHome = tmp('user'), work = tmp('work'), session = `kadan-${role}`;
  fs.mkdirSync(path.join(userHome, '.claude/sessions'), {recursive: true});
  fs.mkdirSync(path.join(userHome, '.claude/projects/-x'), {recursive: true});
  fs.writeFileSync(path.join(userHome, '.claude/sessions/150.json'), JSON.stringify({sessionId: ID, tmux: 'loc'}));
  fs.writeFileSync(path.join(userHome, `.claude/projects/-x/${ID}.jsonl`), '{}');
  writeClaudeSettings(home);
  const entries = [{kind: 'start', floor: 'tmux', role, session, cmd, cwd: work, panePid: '100',
    roleProfile: role === '비서' ? 'secretary' : 'worker', by: 'boss', t: '2026-11-10T00:00:00.000Z'}];
  const calls = [];
  let pid = '100', alive = true;
  const floor = {name: 'tmux', alive: () => alive, pid: () => pid, stop: () => { calls.push('stop'); alive = false; },
    create: options => { calls.push(options); pid = '200'; alive = true; return {panePid: '200'}; }};
  const deps = {read: () => entries, record: e => entries.push({t: '2026-11-10T02:00:00.000Z', ...e}), pendingCards: () => [],
    closeWindow: () => ({}), openWindow: () => ({method: 'manual'}), paneInfo: () => ({panePid: '100', location: 'loc'}),
    // 실제 프로세스 인자에는 앞붙임이 없다(셸이 환경으로 옮긴다).
    processTree: () => [{pid: '100', ppid: '1', args: '-zsh'}, {pid: '150', ppid: '100', args: CLAUDE}], openFiles: () => [],
    processStartedAt: () => 1000, readJson: f => JSON.parse(fs.readFileSync(f, 'utf8')), homeDir: userHome, beforeStop: () => {},
    modelChoices: () => new Map([[MODEL, ['low']]]), windowPolicy: () => ({}), exists: () => true,
    register: () => ({registered: false, reason: '이미 등록됨'}), readSettings: () => settingsWith()};
  const setAlive = value => { alive = value; };
  return {home, role, session, entries, calls, floor, deps, setAlive, created: () => calls.find(c => typeof c === 'object')?.cmd};
}

// 바닥에 넘어간 명령을 진짜 셸로 돌린다. 가짜 claude는 받은 환경 변수와 인자를 파일에 그대로 적는다.
const bin = tmp('bin');
fs.writeFileSync(path.join(bin, 'claude'),
  '#!/bin/sh\nprintf \'%s\' "$KT_VALUE" > "$KT_OUT/value"\nprintf \'%s\\n\' "$@" > "$KT_OUT/args"\n', {mode: 0o700});
function runInShell(cmd, shell = '/bin/sh') {
  const dir = tmp('shell'), cwd = path.join(dir, 'cwd');
  fs.mkdirSync(cwd);
  const {status} = spawnSync(shell, [shell.endsWith('zsh') ? '-fc' : '-c', cmd], {cwd, env: {PATH: `${bin}:/usr/bin:/bin`, HOME: dir, KT_OUT: dir}, encoding: 'utf8'});
  const read = name => { try { return fs.readFileSync(path.join(dir, name), 'utf8'); } catch { return null; } };
  return {status, value: read('value'), args: read('args')?.split('\n').slice(0, -1), leftovers: fs.readdirSync(cwd)};
}

const ROUTES = {
  재시작: cmd => {
    const f = fixture(cmd);
    restartRole({home: f.home, role: f.role, session: f.session, flags: {}, floor: f.floor, settings: settingsWith(), deps: f.deps});
    return f;
  },
  깨우기: cmd => {
    const f = fixture(cmd);
    f.setAlive(false);
    f.entries.push({kind: 'stop', role: f.role, session: f.session, by: 'boss', conversation: ID,
      conversationStart: startDigest(f.entries[0]), t: '2026-11-10T01:00:00.000Z'});
    reopenRole({home: f.home, role: f.role, session: f.session, floor: f.floor, settings: settingsWith(), deps: f.deps});
    return f;
  },
  '비서 복원': cmd => {
    const f = fixture(cmd, '비서');
    const shared = {home: f.home, floor: f.floor, read: f.deps.read, readSettings: f.deps.readSettings};
    checkpointSecretary({...shared, lookup: f.deps});
    f.setAlive(false);
    assert.equal(resumeSecretary({...shared, lookup: f.deps, record: f.deps.record, startNew: () => assert.fail('새 비서'), onSettings() {}}), 'restored');
    return f;
  },
};

for (const [route, run] of Object.entries(ROUTES)) {
  test(`${route}: \`이름=값\` 앞붙임 값이 셸을 거쳐 글자 그대로 실행기에 닿는다`, () => {
    const failed = [], same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    for (const [name, value] of Object.entries(VALUES)) {
      let f;
      try { f = run(`KT_VALUE=${quoteWord(value)} ${CLAUDE}`); } catch { failed.push(`${name}: 거절됨`); continue; }
      const args = ['--settings', claudeSettingsPath(f.home), ...commandWords(CLAUDE).slice(1), '--resume', ID];
      if (!same(commandWords(f.created()), [`KT_VALUE=${value}`, 'claude', ...args])) failed.push(`${name}: 낱말 해석기 왕복`);
      for (const shell of SHELLS) {
        const got = runInShell(f.created(), shell), label = `${name} ${shell}`;
        if (got.status !== 0) failed.push(`${label}: 셸 종료 코드 ${got.status}`);
        else if (got.value !== value) failed.push(`${label}: 값이 다름`);
        else if (!same(got.args, args)) failed.push(`${label}: 인자가 다름`);
        if (got.leftovers.length) failed.push(`${label}: 뜻밖의 명령이 실행됨`);
      }
    }
    assert.deepEqual(failed, []);
  });

  // TODO-1109: zsh는 따옴표 없는 낱말 맨 앞의 =이름을 명령 경로로 풀고, 없으면 명령 전체를 실행하지 않는다.
  test(`${route}: 등호로 시작하는 옵션 값이 셸을 거쳐 글자 그대로 실행기에 닿는다`, () => {
    const failed = [];
    for (const value of ['=', '==', '=kt-none', '=a:=b', 'a==x', 'key=value']) {
      let f;
      try { f = run(`${CLAUDE} --append-system-prompt ${quoteWord(value)}`); } catch { failed.push(`${value}: 거절됨`); continue; }
      const want = ['--settings', claudeSettingsPath(f.home), ...commandWords(CLAUDE).slice(1),
        '--append-system-prompt', value, '--resume', ID];
      for (const shell of SHELLS) {
        const got = runInShell(f.created(), shell);
        if (got.status !== 0) failed.push(`${value} ${shell}: 셸 종료 코드 ${got.status}`);
        else if (JSON.stringify(got.args) !== JSON.stringify(want)) failed.push(`${value} ${shell}: 인자가 다름`);
      }
    }
    assert.deepEqual(failed, []);
  });
}

test('재시작: 값에 줄바꿈이 있으면 기존 세션을 끄기 전에 거절한다', () => {
  const f = fixture(`KT_VALUE='a\nb' ${CLAUDE}`);
  assert.throws(() => restartRole({home: f.home, role: f.role, session: f.session, flags: {}, floor: f.floor, settings: settingsWith(),
    deps: f.deps}), error => /마지막 시작 명령에서 등록 실행기·모델을 읽지 못했다/.test(error.message));
  assert.ok(f.calls.length === 0, '끄지도 만들지도 않았다');
  assert.equal(f.entries.length, 1);
});

test('다시 만든 명령: 작은따옴표가 든 옵션 값도 셸과 낱말 해석기가 같은 낱말로 읽는다', () => {
  const cmd = rebuildResumeCommand(settingsWith(), 'claude', `${CLAUDE} --append-system-prompt "it's a=b c"`, ID);
  const want = [...commandWords(CLAUDE).slice(1), '--append-system-prompt', "it's a=b c", '--resume', ID];
  assert.deepEqual(commandWords(cmd)?.slice(1), want);
  assert.deepEqual(runInShell(cmd).args, want);
});

// TODO-1037·1109: 다시 만든 명령은 =이름 꼴을 감싸므로 재시작이 거절하지 않는다. 일반 역할과 비서가 같은 안전망을 지난다.
test('재시작: 등호로 시작하는 옵션 값·환경 값은 감싸서 정상으로 다시 띄운다', () => {
  const prompt = '--append-system-prompt';
  for (const [name, cmd] of [['옵션 값', CLAUDE + ' ' + prompt + " '=kt-none'"], ['등호 둘', CLAUDE + ' ' + prompt + " '=='"],
    ['환경 값', "KT_VALUE='=kt-none' " + CLAUDE], ['콜론 뒤', "KT_VALUE='a:=kt-none' " + CLAUDE]]) {
    for (const role of ['w', '비서']) {
      const f = fixture(cmd, role), label = role + ' ' + name;
      restartRole({home: f.home, role, session: f.session, flags: {}, floor: f.floor, settings: settingsWith(), deps: f.deps});
      assert.equal(f.calls.length, 2, label + ': 끄고 다시 만들었다');
      for (const shell of SHELLS) assert.equal(runInShell(f.created(), shell).status, 0, label + ' ' + shell);
    }
  }
});

// 위 인용이 빠진 명령이 생기더라도 끄기 전에 멈추는 마지막 안전망. 정상 경로로는 닿지 않아 함수를 직접 본다.
test('재시작 안전망: 따옴표 없는 =이름 꼴만 거절하고 값은 글에 싣지 않는다', () => {
  for (const cmd of ['claude --x =kt-none', 'claude --x ==', 'KT_VALUE==kt-none claude', 'KT_VALUE=a:=kt-none claude']) {
    assert.throws(() => assertNoEqualsExpansion(cmd), error => /읽을 수 없다\(셸 결합·주석·확장이 있다\)/.test(error.message)
      && !error.message.includes('kt-none'), cmd);
  }
  for (const cmd of ["claude --x '=kt-none'", 'claude --x =', 'claude --x a==x', "KT_VALUE='=kt-none' claude", "KT_VALUE='a:=b' claude"]) {
    assert.doesNotThrow(() => assertNoEqualsExpansion(cmd), cmd);
  }
});

test('재시작: 셸이 글자 그대로 읽는 등호 꼴은 막지 않는다', () => {
  const prompt = '--append-system-prompt';
  for (const cmd of [CLAUDE + ' ' + prompt + " '='", CLAUDE + ' ' + prompt + " 'a==x'", CLAUDE + ' ' + prompt + "='=x'",
    CLAUDE + ' ' + prompt + " 'a =x b'", "KT_VALUE='=' " + CLAUDE, "KT_VALUE='a=x' " + CLAUDE,
    "KT_VALUE='=x y' " + CLAUDE]) {
    const f = fixture(cmd);
    restartRole({home: f.home, role: f.role, session: f.session, flags: {}, floor: f.floor,
      settings: settingsWith(), deps: f.deps});
    assert.equal(f.calls.length, 2, cmd);
    if (!fs.existsSync('/bin/zsh')) continue;
    assert.equal(spawnSync('/bin/zsh', ['-fc', 'claude() { :; }; ' + f.created()]).status, 0, cmd);
  }
});
