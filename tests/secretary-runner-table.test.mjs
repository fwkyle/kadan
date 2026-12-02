// 비서의 체크포인트·복원·재시작이 codex 말고도 실행기 표(runner-table)의 실행기(claude·agy)로 같은 대화를 잇는지 본다.
// 가짜 바닥·가짜 프로세스 조회만 쓴다(실제 실행기 0번). 실제 CLI·tmux 왕복은 secretary-runner-up-tmux.test.mjs.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {checkpointSecretary, resumeSecretary, inspectSecretaryCheckpoint, startDigest, savedSecretaryLaunch,
  resumedSecretaryStart, advanceSecretaryCheckpoint, liveSecretaryConversation} from '../src/secretary-resume.mjs';
import {restartRole} from '../src/restart.mjs';
import {commandWords} from '../src/ai-identity.mjs';
import {writeClaudeSettings, claudeSettingsPath} from '../src/stop-hook-settings.mjs';
import {DEFAULT_FAMILIES} from '../src/runner-settings.mjs';
import {previewRow} from '../src/claude-refresh.mjs';
import {inspectRecovery, restoreRecovery} from '../src/recovery.mjs';
import {agyLoginState, secretaryAutoRestoreGuard} from '../src/agy-login.mjs';
import {prepareRevive, finishRevive, readReviveState} from '../src/revive.mjs';
import {TABLE, settingsWith} from './helpers/runner-table.mjs';

const ID = '0197aaaa-1111-4222-8333-444455556666';
const OTHER = '0197bbbb-1111-4222-8333-444455556666';
const CLAUDE = 'claude --model claude-test --effort low --dangerously-skip-permissions';
const AGY = 'agy --model gemini-test-high --dangerously-skip-permissions';
const CODEX = 'codex --model test-model -c model_reasoning_effort="high" --dangerously-bypass-approvals-and-sandbox';
const checkpointFile = home => path.join(home, 'secretary-resume.json');
const readCheckpoint = home => JSON.parse(fs.readFileSync(checkpointFile(home), 'utf8'));

// 비서 자리가 codex로 채워진 실행 모델 설정(운영 설정과 같은 꼴). 다른 실행기 비서의 명령에 이 값이 끼면 안 된다.
function writeCodexSlot(home) {
  fs.writeFileSync(path.join(home, 'runner-settings.json'), JSON.stringify({
    version: 1, revision: 7, activePreset: 'A', families: DEFAULT_FAMILIES, blocked: [],
    runners: {codex: {spawn: 'codex --model {model} -c model_reasoning_effort="{effort}"',
      models: [{model: 'gpt-6-sol', efforts: ['medium', 'high']}]}},
    presets: {A: {label: '시험', roles: {secretary: {runner: 'codex', model: 'gpt-6-sol', effort: 'medium'}}}}}));
}

function fixture(cmd, {conversation = ID} = {}) {
  const home = fs.mkdtempSync(path.join(process.env.KADAN_HOME, 'secretary-table-'));
  const userHome = fs.mkdtempSync(path.join(process.env.KADAN_HOME, 'user-'));
  const entries = [{kind: 'start', floor: 'tmux', role: '비서', session: 'kadan-비서', panePid: '20', cwd: home,
    roleProfile: 'secretary', rottieTerminalId: 'old', cmd, by: '사람'}];
  let pane = {pid: '20', dead: false, created: '100'};
  const calls = [], guards = [];
  const floor = {name: 'tmux', alive: () => Boolean(pane), pid: () => pane?.pid,
    stop: () => { calls.push('stop'); pane = null; },
    create: options => { calls.push(options); pane = {pid: '30', dead: false, created: '200'}; return {panePid: '30'}; }};
  const harness = commandWords(cmd)[0];
  // claude: 뿌리 본체(25)의 PID 파일. agy: 본체 사슬이 연 대화 파일.
  fs.mkdirSync(path.join(userHome, '.claude/sessions'), {recursive: true});
  fs.mkdirSync(path.join(userHome, '.claude/projects/-x'), {recursive: true});
  fs.writeFileSync(path.join(userHome, '.claude/sessions/25.json'), JSON.stringify({sessionId: conversation}));
  fs.writeFileSync(path.join(userHome, `.claude/projects/-x/${conversation}.jsonl`), '{}\n');
  // agy가 디스크에 저장한 대화 파일(실행기 표의 stored가 확인한다).
  fs.mkdirSync(path.join(userHome, '.gemini/antigravity-cli/conversations'), {recursive: true});
  fs.writeFileSync(path.join(userHome, `.gemini/antigravity-cli/conversations/${conversation}.db`), '');
  const lookupCalls = [];
  const lookup = {
    paneInfo: () => { lookupCalls.push('paneInfo'); return {panePid: pane?.pid, location: 'kadan-비서:@0.%0'}; },
    processTree: () => [{pid: pane?.pid, ppid: '1', args: '-zsh'},
      {pid: '25', ppid: pane?.pid, args: entries.findLast(e => e.kind === 'start').cmd}],
    // 쉬는 agy의 실제 모양: 대화 .db는 열어 두지 않고 presence 잠금과 로그만 연다(자기 로그 + 남의 로그).
    openFiles: () => harness === 'agy' ? [`${userHome}/.gemini/antigravity-cli/presence/${conversation}.lock`,
      `${userHome}/.gemini/antigravity-cli/log/cli-20300305_170000.log`, `${userHome}/.gemini/antigravity-cli/log/cli-20300305_090000.log`] : [],
    processStartedAt: () => 1000,
    readJson: file => JSON.parse(fs.readFileSync(file, 'utf8')), homeDir: userHome,
  };
  const settings = settingsWith();
  const deps = {home, floor, read: () => entries, record: entry => entries.push(entry), lookup, readSettings: () => settings,
    startNew: () => calls.push('new')};
  // restartRole이 쓰는 의존성: 조회 묶음이 deps 자체다(commands/restart.mjs restartDeps와 같은 꼴).
  const restartDeps = {...lookup, read: deps.read, record: deps.record, readSettings: deps.readSettings, pendingCards: () => [],
    closeWindow: () => ({}), openWindow: () => ({method: 'manual'}), beforeStop: () => {}};
  // 로티 탭 복원(restoreRecovery)의 가짜 의존성: 가짜 로티가 탭 ID 'new'를 돌려준다. 실제 대화 대조는 시험이 값을 정한다.
  const recoveryDeps = {home, read: deps.read, record: deps.record, entries, livePane: () => pane, create: floor.create,
    secretaryConversation: () => conversation, warn: () => {},
    spawn: () => { calls.push('attach'); return {status: 0, stdout: JSON.stringify({ok: true, result: {terminal: {id: 'new'}}})}; }};
  // 다시 뜬 세대의 실행기 본체도 같은 PID 파일(25)을 쓴다고 본다(가짜 프로세스).
  return {home, userHome, entries, calls, guards, floor, deps, restartDeps, recoveryDeps, lookupCalls, settings,
    setPane: value => { pane = value; }};
}

test('claude 비서: 체크포인트는 표의 방식으로 찾은 대화와 --resume 명령을 담고, 복원은 같은 대화를 Stop 훅과 함께 연다', () => {
  const f = fixture(CLAUDE);
  writeClaudeSettings(f.home);
  writeCodexSlot(f.home);
  const checkpoint = checkpointSecretary(f.deps);
  assert.deepEqual(Object.keys(checkpoint).sort(), ['command', 'conversation', 'cwd', 'harness', 'startDigest', 'version']);
  assert.equal(checkpoint.version, 2);
  assert.equal(checkpoint.harness, 'claude');
  assert.equal(checkpoint.conversation, ID);
  assert.equal(checkpoint.command, `${CLAUDE} --resume ${ID}`);
  assert.deepEqual(readCheckpoint(f.home), checkpoint);

  f.setPane(null);
  const warnings = [];
  assert.equal(resumeSecretary({...f.deps, onSettings: result => warnings.push(result)}), 'restored');
  const launched = commandWords(f.calls[0].cmd);
  assert.deepEqual(launched, ['claude', '--settings', claudeSettingsPath(f.home), '--model', 'claude-test', '--effort', 'low',
    '--dangerously-skip-permissions', '--resume', ID]);
  // 비서 자리가 codex 값으로 채워져 있어도 claude 명령에 codex 옵션이 끼지 않고, "적용 못 함" 표시도 남기지 않는다.
  assert.equal(f.calls[0].cmd.includes('model_reasoning_effort'), false);
  assert.equal(launched.includes('-c'), false);
  assert.equal(launched.includes('gpt-6-sol'), false);
  assert.deepEqual(warnings.map(result => [result.skipped, result.applied]), [[null, null]]);
  const start = f.entries.at(-1);
  assert.equal(start.cmd, f.calls[0].cmd);
  assert.equal(start.secretaryConversation, ID);
  assert.equal(start.roleProfile, 'secretary');
  assert.equal('modelFromSettings' in start, false);
  assert.equal('modelFromSettingsSkipped' in start, false);
  // 체크포인트는 새 세대로 넘어가 다음 복원도 같은 대화로 열린다.
  assert.equal(readCheckpoint(f.home).startDigest, startDigest(start));
  assert.equal(resumeSecretary(f.deps), 'reused');
  f.setPane(null);
  assert.equal(resumeSecretary(f.deps), 'restored');
  assert.deepEqual(commandWords(f.calls[1].cmd), launched);
});

test('claude 비서: 체크포인트 → 복원을 거듭해도 명령이 자라지 않는다', () => {
  const f = fixture(CLAUDE);
  writeClaudeSettings(f.home);
  let previous = null;
  for (let i = 0; i < 3; i++) {
    const checkpoint = checkpointSecretary(f.deps);
    if (previous) assert.equal(checkpoint.command, previous);
    previous = checkpoint.command;
    f.setPane(null);
    assert.equal(resumeSecretary(f.deps), 'restored');
    assert.equal(commandWords(f.calls.at(-1).cmd).filter(word => word === '--resume').length, 1);
    assert.equal(commandWords(f.calls.at(-1).cmd).filter(word => word === '--settings').length, 1);
    if (i === 0) previous = null; // 첫 복원 뒤의 시작 명령에는 --settings가 들어 있다. 그 뒤로는 같아야 한다.
  }
});

test('agy 비서: 체크포인트는 --conversation 명령을 담고, 가드가 없는 길(사람이 친 up·restart)은 그대로 연다', () => {
  const f = fixture(AGY);
  writeCodexSlot(f.home);
  const checkpoint = checkpointSecretary(f.deps);
  assert.equal(checkpoint.version, 2);
  assert.equal(checkpoint.harness, 'agy');
  assert.equal(checkpoint.command, `${AGY} --conversation ${ID}`);
  f.setPane(null);
  assert.equal(resumeSecretary(f.deps), 'restored');
  assert.equal(f.calls[0].cmd, `${AGY} --conversation ${ID}`);
  assert.equal(f.entries.at(-1).secretaryConversation, ID);
  assert.equal('modelFromSettingsSkipped' in f.entries.at(-1), false);
});

test('무인 복원 가드: 세션을 만들기 전에 한 번 부르고, 거절하면 띄우지 않고 보류 사유를 던진다', () => {
  const f = fixture(AGY);
  checkpointSecretary(f.deps);
  const before = fs.readFileSync(checkpointFile(f.home), 'utf8');
  const asked = [];
  const refuse = input => { asked.push(input); return {ok: false, reason: 'agy-login-logged-out', message: '로그인 확인 못 함'}; };
  // 살아 있는 비서: 가드를 부르지 않는다(정상 주기의 추가 읽기 0).
  assert.equal(resumeSecretary({...f.deps, beforeLaunch: refuse}), 'reused');
  assert.equal(asked.length, 0);
  f.setPane(null);
  assert.throws(() => resumeSecretary({...f.deps, beforeLaunch: refuse}), error => {
    assert.equal(error.message, '로그인 확인 못 함');
    assert.deepEqual(error.hold, {reason: 'agy-login-logged-out', message: '로그인 확인 못 함'});
    return true;
  });
  assert.deepEqual(asked, [{harness: 'agy', command: `${AGY} --conversation ${ID}`}]);
  assert.deepEqual(f.calls, [], '세션을 만들지 않는다');
  assert.equal(f.entries.length, 1, '원장에 아무것도 남기지 않는다');
  assert.equal(fs.readFileSync(checkpointFile(f.home), 'utf8'), before, '체크포인트는 그대로다');
  // 통과하면 같은 대화로 연다.
  assert.equal(resumeSecretary({...f.deps, beforeLaunch: () => ({ok: true})}), 'restored');
  assert.equal(f.calls[0].cmd, `${AGY} --conversation ${ID}`);
});

test('무인 복원 가드: 사람이 끈 비서와 체크포인트가 맞지 않는 비서에는 부르지 않는다', () => {
  const stopped = fixture(AGY);
  checkpointSecretary(stopped.deps);
  stopped.entries.push({kind: 'stop', session: 'kadan-비서'});
  stopped.setPane(null);
  let asked = 0;
  const guard = () => { asked += 1; return {ok: true}; };
  assert.throws(() => resumeSecretary({...stopped.deps, beforeLaunch: guard}), /직접 종료한 비서/);
  const broken = fixture(AGY);
  checkpointSecretary(broken.deps);
  fs.writeFileSync(checkpointFile(broken.home), JSON.stringify({...readCheckpoint(broken.home), conversation: OTHER}));
  broken.setPane(null);
  assert.throws(() => resumeSecretary({...broken.deps, beforeLaunch: guard}), /현재 역할 기록이 다릅니다/);
  assert.equal(asked, 0);
  assert.deepEqual([...stopped.calls, ...broken.calls], []);
});

test('손으로 쓴 옛 codex 체크포인트(version 1)는 그대로 읽히고 같은 명령으로 열린다', () => {
  const f = fixture(CODEX);
  const transcript = path.join(f.home, 'rollout-exact.jsonl');
  fs.writeFileSync(transcript, JSON.stringify({type: 'session_meta', payload: {id: 'exact-conversation', cwd: f.home}}) + '\n');
  const saved = "'codex' 'resume' 'exact-conversation' '--model' 'test-model' '-c' 'model_reasoning_effort=high' "
    + "'--dangerously-bypass-approvals-and-sandbox'";
  fs.writeFileSync(checkpointFile(f.home), JSON.stringify({version: 1, startDigest: startDigest(f.entries[0]), transcript,
    conversation: 'exact-conversation', cwd: f.home, command: saved}) + '\n');
  assert.equal(inspectSecretaryCheckpoint({home: f.home, entries: f.entries}).kind, 'ok');
  f.setPane(null);
  // codex 길은 조회 묶음·실행기 표를 쓰지 않는다(주지 않아도 열린다).
  assert.equal(resumeSecretary({home: f.home, floor: f.floor, read: f.deps.read, record: f.deps.record,
    startNew: () => assert.fail('새 비서')}), 'restored');
  assert.equal(f.calls[0].cmd, `${saved} --no-alt-screen`);
  const next = readCheckpoint(f.home);
  assert.equal(next.version, 1);
  assert.equal(next.transcript, transcript);
  assert.equal(next.command, saved);
  assert.deepEqual(f.lookupCalls, []);
});

test('codex 비서의 새 체크포인트는 지금도 version 1 꼴이고 조회 묶음을 쓰지 않는다', () => {
  const f = fixture(CODEX);
  const transcript = path.join(f.home, 'rollout-exact.jsonl');
  fs.writeFileSync(transcript, JSON.stringify({type: 'session_meta', payload: {id: 'exact-conversation', cwd: f.home}}) + '\n');
  const checkpoint = checkpointSecretary({...f.deps, findTranscript: () => transcript,
    readSettings: () => assert.fail('codex 길은 실행 모델 설정을 읽지 않는다')});
  assert.deepEqual(Object.keys(checkpoint), ['version', 'startDigest', 'transcript', 'conversation', 'cwd', 'command']);
  assert.equal(checkpoint.version, 1);
  assert.deepEqual(f.lookupCalls, []);
});

test('체크포인트 대상이 아닌 비서: 셸·모델 없는 명령·표에 대화 찾기가 없는 실행기는 지금처럼 만들지 않는다', () => {
  for (const cmd of ['sh', 'claude', 'devin --model d-1 --permission-mode dangerous', 'omo --model o-1 --thinking low']) {
    const f = fixture(cmd);
    assert.equal(checkpointSecretary(f.deps), null, cmd);
    assert.equal(fs.existsSync(checkpointFile(f.home)), false, cmd);
    assert.equal(inspectSecretaryCheckpoint({home: f.home, entries: f.entries, readSettings: f.deps.readSettings}).kind, 'unsupported', cmd);
  }
  // 실행 모델 설정을 읽지 못하면 대상인지 알 수 없다: 점검은 unsupported, 체크포인트 만들기는 던진다.
  const f = fixture(CLAUDE);
  const broken = () => { throw new Error('실행 모델 설정 손상'); };
  assert.equal(inspectSecretaryCheckpoint({home: f.home, entries: f.entries, readSettings: broken}).kind, 'unsupported');
  assert.throws(() => checkpointSecretary({...f.deps, readSettings: broken}), /설정 손상/);
});

test('점검(inspect): claude 비서도 없음·맞음·어긋남을 codex와 같은 낱말로 돌려준다', () => {
  const f = fixture(CLAUDE);
  const inspect = () => inspectSecretaryCheckpoint({home: f.home, entries: f.entries, readSettings: f.deps.readSettings});
  assert.equal(inspect().kind, 'missing');
  checkpointSecretary(f.deps);
  assert.equal(inspect().kind, 'ok');
  fs.writeFileSync(checkpointFile(f.home), JSON.stringify({...readCheckpoint(f.home), command: `${CLAUDE} --resume ${OTHER}`}));
  assert.equal(inspect().kind, 'broken');
  f.entries.push({kind: 'stop', session: 'kadan-비서'});
  assert.equal(inspect().kind, 'stopped');
});

test('대화를 확정하지 못하면 체크포인트를 만들지 않는다(첫 입력 전·다른 대화 흔적)', () => {
  const none = fixture(AGY);
  none.deps.lookup.openFiles = () => [];
  assert.throws(() => checkpointSecretary(none.deps), /열어 둔 대화 파일이 없다/);
  const two = fixture(AGY);
  two.deps.lookup.openFiles = () => [ID, OTHER].map(id => `${two.userHome}/.gemini/antigravity-cli/conversations/${id}.db`);
  assert.throws(() => checkpointSecretary(two.deps), /하나로 확정할 수 없다/);
  const noLookup = fixture(AGY);
  assert.throws(() => checkpointSecretary({...noLookup.deps, lookup: null}), /조회 장치가 없습니다/);
  for (const f of [none, two, noLookup]) assert.equal(fs.existsSync(checkpointFile(f.home)), false);
});

// 쉬는 agy는 대화 .db를 열어 두지 않는다(2026-12-02 운영 실측). 가짜 agy 비서는 presence 잠금만 열고, 저장된 .db는 디스크에만 있다.
test('agy 비서(쉬는 중): 연 .db가 없어도 presence 잠금으로 대화를 찾아 체크포인트를 만들고, 글 쓰는 순간(.db도 열림)에도 같다', () => {
  const lockOf = f => id => `${f.userHome}/.gemini/antigravity-cli/presence/${id}.lock`;
  const dbOf = f => id => `${f.userHome}/.gemini/antigravity-cli/conversations/${id}.db`;
  const idle = fixture(AGY);
  assert.equal(idle.deps.lookup.openFiles().some(file => file.endsWith('.db')), false, '가짜 agy는 .db를 열지 않는다');
  const checkpoint = checkpointSecretary(idle.deps);
  assert.deepEqual([checkpoint.version, checkpoint.harness, checkpoint.conversation], [2, 'agy', ID]);
  assert.equal(checkpoint.command, `${AGY} --conversation ${ID}`);
  const writing = fixture(AGY);
  writing.deps.lookup.openFiles = () => [lockOf(writing)(ID), dbOf(writing)(ID), `${dbOf(writing)(ID)}-wal`];
  assert.equal(checkpointSecretary(writing.deps).conversation, ID);
});

test('agy 비서: .db와 잠금이 다르거나, 잠금이 둘이거나, 잠금은 있는데 저장된 .db가 없으면 체크포인트를 만들지 않는다', () => {
  const lockOf = f => id => `${f.userHome}/.gemini/antigravity-cli/presence/${id}.lock`;
  const dbOf = f => id => `${f.userHome}/.gemini/antigravity-cli/conversations/${id}.db`;
  const differ = fixture(AGY);
  differ.deps.lookup.openFiles = () => [dbOf(differ)(ID), lockOf(differ)(OTHER)];
  assert.throws(() => checkpointSecretary(differ.deps), /하나로 확정할 수 없다/);
  const twoLocks = fixture(AGY);
  twoLocks.deps.lookup.openFiles = () => [lockOf(twoLocks)(ID), lockOf(twoLocks)(OTHER)];
  assert.throws(() => checkpointSecretary(twoLocks.deps), /하나로 확정할 수 없다/);
  // 잠금은 쥐고 있는데 저장 파일이 없다: 다시 열 수 없는 대화라 거절한다("아직 없음" 쪽이라 방금 띄운 비서면 첫 대화 전 안내가 된다).
  const unsaved = fixture(AGY);
  fs.renameSync(path.join(unsaved.userHome, `.gemini/antigravity-cli/conversations/${ID}.db`),
    path.join(unsaved.userHome, '.gemini/antigravity-cli/conversations/moved-away'));
  assert.throws(() => checkpointSecretary(unsaved.deps), error => error.conversationAbsent === true && /아직 저장되지 않았다/.test(error.message));
  for (const f of [differ, twoLocks, unsaved]) assert.equal(fs.existsSync(checkpointFile(f.home)), false);
  // 같은 판정이 kadan restart 비서에도 닿는다: 끄기 전에 거절한다.
  const restart = fixture(AGY);
  restart.restartDeps.openFiles = () => [lockOf(restart)(ID), lockOf(restart)(OTHER)];
  assert.throws(() => restartRole({home: restart.home, role: '비서', session: 'kadan-비서', flags: {}, floor: restart.floor, settings: null,
    deps: restart.restartDeps}), /하나로 확정할 수 없다/);
  assert.deepEqual(restart.calls, [], '끄지 않는다');
});

// 검수 발견(2026-12-02): 정규식에 루트 경계와 폴더-확장자 짝이 없으면 다른 폴더의 잠금이 근거가 되어 다른 대화로 열린다.
test('agy 비서: 다른 폴더의 잠금·뒤바뀐 확장자는 근거가 아니다 — 다른 대화의 저장 파일이 있어도 그 대화로 체크포인트를 만들지 않는다', () => {
  const root = f => `${f.userHome}/.gemini/antigravity-cli`;
  const save = (f, id) => fs.writeFileSync(`${root(f)}/conversations/${id}.db`, '');
  const foreign = (f, id) => `${f.userHome}/scratch/antigravity-cli/presence/${id}.lock`;
  // 다른 루트의 잠금만 열려 있다(그 ID의 저장 파일은 정상 폴더에 있다): 근거 없음 → 체크포인트 없음.
  const alone = fixture(AGY);
  save(alone, OTHER);
  alone.deps.lookup.openFiles = () => [foreign(alone, OTHER)];
  assert.throws(() => checkpointSecretary(alone.deps), error => error.conversationAbsent === true);
  assert.equal(fs.existsSync(checkpointFile(alone.home)), false);
  // 홈 아래 다른 폴더 안의 .gemini, 뒤바뀐 확장자도 같다.
  for (const file of [f => `${f.userHome}/scratch/.gemini/antigravity-cli/presence/${OTHER}.lock`,
    f => `${root(f)}/presence/${OTHER}.db`, f => `${root(f)}/conversations/${OTHER}.lock`]) {
    const f = fixture(AGY);
    save(f, OTHER);
    f.deps.lookup.openFiles = () => [file(f)];
    assert.throws(() => checkpointSecretary(f.deps), error => error.conversationAbsent === true, file(f));
  }
  // 정상 잠금과 다른 루트의 잠금(다른 ID)이 함께 열려 있다: 다른 루트 것은 없는 것으로 보고 정상 잠금의 대화를 찾는다.
  const both = fixture(AGY);
  save(both, OTHER);
  both.deps.lookup.openFiles = () => [`${root(both)}/presence/${ID}.lock`, foreign(both, OTHER), `${root(both)}/presence/${OTHER}.db`];
  assert.equal(checkpointSecretary(both.deps).conversation, ID);
  // kadan restart 비서도 같다: 다른 루트의 잠금만 있으면 끄기 전에 거절한다.
  const restart = fixture(AGY);
  save(restart, OTHER);
  restart.restartDeps.openFiles = () => [foreign(restart, OTHER)];
  assert.throws(() => restartRole({home: restart.home, role: '비서', session: 'kadan-비서', flags: {}, floor: restart.floor, settings: null,
    deps: restart.restartDeps}), /열어 둔 대화 파일이 없다/);
  assert.deepEqual(restart.calls, [], '끄지 않는다');
});

test('kadan restart 비서: claude·agy 비서도 같은 대화로 다시 띄우고, --model-from-settings는 끄기 전에 거절한다', () => {
  for (const [cmd, tail] of [[CLAUDE, ['--resume', ID]], [AGY, ['--conversation', ID]]]) {
    const f = fixture(cmd);
    writeCodexSlot(f.home);
    const run = flags => restartRole({home: f.home, role: '비서', session: 'kadan-비서', flags, floor: f.floor, settings: null, deps: f.restartDeps});
    assert.throws(() => run({'model-from-settings': true}), /codex 비서만 지원한다/);
    assert.deepEqual(f.calls, [], '끄지 않는다');
    const receipt = run({reason: '시험'});
    assert.equal(f.calls[0], 'stop');
    assert.deepEqual(commandWords(f.calls[1].cmd).slice(-2), tail);
    assert.equal(f.calls[1].cmd.includes('model_reasoning_effort'), false);
    assert.equal(receipt.conversation, ID);
    assert.equal(receipt.settingsSkipped, undefined);
    const [stop, start] = f.entries.slice(-2);
    assert.equal(stop.restart, true);
    assert.equal(start.restartOf, startDigest(f.entries[0]));
    assert.equal(start.secretaryConversation, ID);
    assert.equal(start.reason, '시험');
  }
});

test('claude 비서는 계정 전환 재시작 대상에서 계속 빠진다(미리 보기·restart 둘 다)', () => {
  const f = fixture(CLAUDE);
  const row = previewRow({entries: f.entries, floor: {...f.floor, read: () => ''}, pendingCards: () => [], session: 'kadan-비서', self: null});
  assert.deepEqual([row.verdict, row.reason], ['excluded', '비서']);
  assert.throws(() => restartRole({home: f.home, role: '비서', session: 'kadan-비서', flags: {accountRefresh: true}, floor: f.floor,
    settings: f.settings, deps: f.restartDeps}), /비서는 계정 전환 재시작 대상이 아니다/);
  assert.deepEqual(f.calls, []);
});

test('로티 탭 복원: 표 길 비서는 로티가 준 명령을 일반 역할처럼 쓰고, 같은 대화일 때만 자동 재개 세대에 붙는다', () => {
  const f = fixture(CLAUDE);
  writeCodexSlot(f.home);
  const checkpoint = checkpointSecretary(f.deps);
  const context = {role: '비서', session: 'kadan-비서', cwd: f.home, startDigest: startDigest(f.entries[0])};
  const fromRottie = `claude --model claude-test --resume ${ID}`;
  // 비서 자리(codex)가 채워져 있어도 설정 치환·"적용 못 함" 표시 없이 받은 명령 그대로다.
  assert.deepEqual(savedSecretaryLaunch(f.home, context, fromRottie), {command: fromRottie, base: fromRottie, settings: null, checkpoint: null});
  // 자동 재개가 먼저 된 뒤: 같은 대화의 resume 명령만 그 세대를 가리킨다.
  f.setPane(null);
  resumeSecretary(f.deps);
  const resumed = f.entries.at(-1);
  assert.equal(resumedSecretaryStart(context, f.entries, fromRottie), resumed);
  assert.equal(resumedSecretaryStart(context, f.entries, `claude --model claude-test --resume ${OTHER}`), null);
  assert.equal(resumedSecretaryStart(context, f.entries, `agy --model x --conversation ${ID}`), null, '다른 실행기');
  // 실제로 연 대화도 표의 방식으로 읽는다(codex rollout 파일을 찾지 않는다).
  assert.equal(liveSecretaryConversation({home: f.home, start: resumed, panePid: '30', lookup: f.deps.lookup,
    readSettings: f.deps.readSettings}), ID);
  // 로티 복원이 먼저 띄운 경우: 체크포인트가 새 세대로 넘어간다(같은 대화일 때만).
  const g = fixture(CLAUDE);
  checkpointSecretary(g.deps);
  const previous = startDigest(g.entries[0]);
  const next = {...g.entries[0], panePid: '40', cmd: fromRottie};
  advanceSecretaryCheckpoint(g.home, previous, next, `claude --resume ${OTHER}`);
  assert.equal(readCheckpoint(g.home).startDigest, previous);
  advanceSecretaryCheckpoint(g.home, previous, next, fromRottie);
  assert.equal(readCheckpoint(g.home).startDigest, startDigest(next));
  assert.equal(readCheckpoint(g.home).command, checkpoint.command);
});

test('로티 탭 복원(끝까지): 자동 재개가 먼저면 같은 claude 대화의 살아 있는 비서에 탭만 붙이고, 대화가 다르면 거절한다', () => {
  const f = fixture(CLAUDE);
  checkpointSecretary(f.deps);
  const context = inspectRecovery({terminal: 'old'}, f.recoveryDeps);
  const fromRottie = `claude --model claude-test --effort low --resume ${ID}`;
  f.setPane(null);
  assert.equal(resumeSecretary(f.deps), 'restored');
  const result = restoreRecovery({context: JSON.stringify(context), command: fromRottie, 'rottie-bin': '/fixture/rottie',
    'allow-reuse': 'false'}, f.recoveryDeps);
  assert.equal(result.terminalId, 'new');
  assert.equal(result.context.panePid, '30');
  assert.equal(f.calls.filter(call => typeof call === 'object').length, 1, '비서를 하나 더 띄우지 않는다');
  assert.equal(f.entries.filter(e => e.kind === 'start').length, 2);

  const g = fixture(CLAUDE);
  checkpointSecretary(g.deps);
  const other = inspectRecovery({terminal: 'old'}, g.recoveryDeps);
  g.setPane(null);
  resumeSecretary(g.deps);
  g.recoveryDeps.secretaryConversation = () => OTHER;
  assert.throws(() => restoreRecovery({context: JSON.stringify(other), command: fromRottie, 'rottie-bin': '/fixture/rottie'},
    g.recoveryDeps), /실제 대화가 다릅니다/);
  assert.equal(g.calls.filter(call => typeof call === 'object').length, 1);
});

test('로티 탭 복원(끝까지): 로티가 먼저면 claude 비서를 일반 역할 길로 띄우고(권한 옵션·Stop 훅 잇기), 체크포인트가 그 세대로 넘어간다', () => {
  const f = fixture(CLAUDE);
  writeClaudeSettings(f.home);
  writeCodexSlot(f.home);
  checkpointSecretary(f.deps);
  const context = inspectRecovery({terminal: 'old'}, f.recoveryDeps);
  f.setPane(null);
  restoreRecovery({context: JSON.stringify(context), command: `claude --model claude-test --effort low --resume ${ID}`,
    'rottie-bin': '/fixture/rottie'}, f.recoveryDeps);
  assert.deepEqual(commandWords(f.calls[0].cmd), ['claude', '--settings', claudeSettingsPath(f.home), '--model', 'claude-test',
    '--effort', 'low', '--resume', ID, '--dangerously-skip-permissions']);
  const current = f.entries.findLast(e => e.kind === 'start');
  assert.equal(current.cmd, f.calls[0].cmd);
  assert.equal('modelFromSettings' in current || 'modelFromSettingsSkipped' in current, false, '비서 자리(codex) 값은 건드리지 않는다');
  assert.equal(readCheckpoint(f.home).startDigest, startDigest(current));
  assert.equal(resumeSecretary(f.deps), 'reused');
  assert.equal(f.calls.filter(call => typeof call === 'object').length, 1);
});

test('agy 로그인 기록이 같은 시각에 엇갈리면 로그 파일을 고친 순서와 무관하게 복원 0·보류·알림 1회다', () => {
  // 가짜 agy 로그 둘: 같은 17:00:00.123456에 한쪽은 저장소 인증, 한쪽은 로그아웃. 내용은 두고 고친 시각 순서만 바꾼다.
  const now = new Date(2030, 2, 5, 18, 0, 0).getTime();
  const stamp = 'I0305 17:00:00.123456    1001 ';
  for (const loginFirst of [true, false]) {
    const f = fixture(AGY);
    checkpointSecretary(f.deps);
    const logs = fs.mkdtempSync(path.join(f.home, 'agy-log-'));
    const write = (name, line, mtime) => {
      fs.writeFileSync(path.join(logs, name), `${stamp}${line}\n`);
      fs.utimesSync(path.join(logs, name), mtime / 1000, mtime / 1000);
    };
    write('cli-20300305_165000.log', 'auth.go:120] ChainedAuth: authenticated via keyring (effective: keyring)', now - (loginFirst ? 60_000 : 120_000));
    write('cli-20300305_165500.log', 'auth_manager.go:88] Logging out current user', now - (loginFirst ? 120_000 : 60_000));
    const guard = input => secretaryAutoRestoreGuard(input, {loginState: () => agyLoginState({logDir: logs, now})});
    // up --auto 한 주기: 준비 → 복원 시도(가드가 막음) → 마무리(보류 표시·알림).
    const notices = [], records = [];
    const ops = {sessionOf: target => `kadan-${target}`, exists: session => session !== 'kadan-비서', paneState: () => 'live',
      capture: () => '', kill: () => {}, applicable: () => true, stuck: () => null,
      notify: (message, options) => { notices.push({message, ...options}); return {via: 'discord'}; }, record: entry => records.push(entry)};
    f.setPane(null);
    const cycle = minute => {
      const prepared = prepareRevive({home: f.home, auto: true, now: now + minute * 60_000, ops});
      if (!prepared.pending.has('비서')) return 'skipped';
      let hold = null;
      try { resumeSecretary({...f.deps, beforeLaunch: guard}); } catch (error) { hold = error.hold; }
      finishRevive({home: f.home, pending: prepared.pending, ops, now: now + minute * 60_000, holds: hold ? {비서: hold} : {},
        results: {비서: hold ? 'blocked' : 'started', 대시보드: 'reused', 디코: 'reused', watch: 'reused'}});
      return hold?.reason ?? 'restored';
    };
    assert.equal(cycle(0), 'agy-login-conflicting-evidence', `로그인 파일이 ${loginFirst ? '최신' : '더 옛'}일 때`);
    assert.deepEqual([cycle(1), cycle(2)], ['skipped', 'skipped']);
    assert.deepEqual(f.calls, [], '복원 0');
    assert.equal(f.entries.length, 1);
    assert.equal(readReviveState(f.home).targets.비서.state, 'held');
    assert.equal(notices.length, 1, '알림 1회');
    assert.equal(notices[0].key, 'revive-held:비서');
    assert.deepEqual(records.map(e => [e.result, e.detail]), [['held', 'agy-login-conflicting-evidence']]);
  }
});
