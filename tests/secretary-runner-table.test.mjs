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
import {restartDeps as commandRestartDeps} from '../src/commands/restart.mjs';
import {commandWords} from '../src/ai-identity.mjs';
import {writeClaudeSettings, claudeSettingsPath} from '../src/stop-hook-settings.mjs';
import {DEFAULT_FAMILIES} from '../src/runner-settings.mjs';
import {previewRow} from '../src/claude-refresh.mjs';
import {inspectRecovery, restoreRecovery} from '../src/recovery.mjs';
import {agyLoginState, secretaryAutoRestoreGuard} from '../src/agy-login.mjs';
import {prepareRevive, finishRevive, readReviveState} from '../src/revive.mjs';
import {TABLE, settingsWith} from './helpers/runner-table.mjs';
import {secretarySettingsLine} from '../src/secretary-settings.mjs';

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

// 실행기 표(resume·conversation 칸)까지 든 실행 모델 설정을 홈에 쓴다. 비서 자리 값을 입히는 함수는 홈의 이 파일을 읽는다.
// codexCatalog: 운영처럼 codex 모델 목록을 캐시 파일에서 읽는 꼴(시험에서는 그 파일이 없다).
const TABLE_MODELS = {
  codex: [{model: 'gpt-6-sol', efforts: ['medium', 'high']}],
  claude: [{model: 'claude-test', efforts: ['low', 'high']}, {model: 'claude-next', efforts: ['low', 'high']}],
  agy: [{model: 'gemini-test-high', efforts: []}, {model: 'gemini-test-xhigh', efforts: []}],
};
function writeTableSlot(home, secretary, {blocked = [], codexCatalog = false} = {}) {
  const runners = Object.fromEntries(Object.entries(TABLE).map(([name, spec]) => [name, {...spec, models: TABLE_MODELS[name] ?? []}]));
  if (codexCatalog) { runners.codex.catalog = 'codex-models-cache'; delete runners.codex.models; }
  fs.writeFileSync(path.join(home, 'runner-settings.json'), JSON.stringify({version: 1, revision: 9, activePreset: 'A',
    families: DEFAULT_FAMILIES, blocked, runners, presets: {A: {label: '시험', roles: secretary ? {secretary} : {}}}}));
}
const SETTINGS_KEYS = ['modelFromSettings', 'settingsRevision', 'settingsPreset', 'runnerChoice', 'previousModel', 'previousEffort',
  'modelFromSettingsSkipped'];
const count = (words, word) => words.filter(item => item === word).length;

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
    closeWindow: () => ({}), openWindow: () => ({method: 'manual'}), beforeStop: () => {},
    // 기본은 사람이 친 restart(KADAN_ROLE 없음)다. 실제 agy 로그를 읽지 않게 로그인 조회는 늘 가짜다.
    env: {}, loginState: () => assert.fail('사람이 친 restart는 agy 로그인을 보지 않는다')};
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

test('kadan restart 비서: claude·agy 비서도 같은 대화로 다시 띄우고, 자리가 다른 실행기(codex)면 --model-from-settings는 끄기 전에 거절한다', () => {
  for (const [cmd, tail, name] of [[CLAUDE, ['--resume', ID], 'claude'], [AGY, ['--conversation', ID], 'agy']]) {
    const f = fixture(cmd);
    writeCodexSlot(f.home);
    const run = flags => restartRole({home: f.home, role: '비서', session: 'kadan-비서', flags, floor: f.floor, settings: null, deps: f.restartDeps});
    assert.throws(() => run({'model-from-settings': true}),
      new RegExp(`비서 자리 실행기\\(codex\\)가 이 비서의 실행기\\(${name}\\)와 다르다.*기존 세션은 그대로 둔다`));
    assert.deepEqual(f.calls, [], '끄지 않는다');
    const receipt = run({reason: '시험'});
    assert.equal(f.calls[0], 'stop');
    assert.deepEqual(commandWords(f.calls[1].cmd).slice(-2), tail);
    assert.equal(f.calls[1].cmd.includes('model_reasoning_effort'), false);
    assert.equal(receipt.conversation, ID);
    assert.equal(receipt.settingsSkipped, undefined);
    // 적용 못 함(경고)이 아니라 안내다: 결과에 안내가 실리고 원장에는 칸이 없다.
    assert.deepEqual(receipt.settingsNotice, {kind: 'runner-differs', slotRunner: 'codex', commandRunner: name});
    assert.equal('modelFromSettingsSkipped' in f.entries.at(-1), false);
    assert.equal('modelFromSettings' in f.entries.at(-1), false);
    const [stop, start] = f.entries.slice(-2);
    assert.equal(stop.restart, true);
    assert.equal(start.restartOf, startDigest(f.entries[0]));
    assert.equal(start.secretaryConversation, ID);
    assert.equal(start.reason, '시험');
  }
});

// ---- 비서 자리(실행 모델 설정)의 실행기 고정 해제(2026-12-02): 자리의 실행기 = 비서의 실행기일 때만 모델·강도를 입힌다 ----

test('자리 = 비서 실행기(claude): up 복원이 자리의 모델·강도로 같은 대화를 열고, 되풀이해도 인자가 자라지 않는다', () => {
  const f = fixture(CLAUDE);
  writeClaudeSettings(f.home);
  writeTableSlot(f.home, {runner: 'claude', model: 'claude-next', effort: 'high'});
  checkpointSecretary(f.deps);
  f.setPane(null);
  const seen = [];
  assert.equal(resumeSecretary({...f.deps, onSettings: result => seen.push(result)}), 'restored');
  const want = ['claude', '--settings', claudeSettingsPath(f.home), '--model', 'claude-next', '--effort', 'high',
    '--dangerously-skip-permissions', '--resume', ID];
  assert.deepEqual(commandWords(f.calls[0].cmd), want, '모델·강도 값 말고는 그대로다');
  assert.deepEqual(seen.map(result => [result.skipped, result.notice, result.applied.changed]), [[null, null, true]]);
  const start = f.entries.at(-1);
  assert.deepEqual([start.modelFromSettings, start.settingsRevision, start.settingsPreset, start.previousModel, start.previousEffort],
    [true, 9, 'A', 'claude-test', 'low']);
  assert.deepEqual(start.runnerChoice, {runner: 'claude', model: 'claude-next', effort: 'high'});
  assert.equal('modelFromSettingsSkipped' in start, false);
  assert.equal(start.model, 'claude-next', '원장의 모델 칸도 설정값이다');
  // 체크포인트에는 띄운 명령(설정값)이 남고 새 세대와 맞는다.
  assert.equal(readCheckpoint(f.home).command, `claude --model claude-next --effort high --dangerously-skip-permissions --resume ${ID}`);
  assert.equal(inspectSecretaryCheckpoint({home: f.home, entries: f.entries, readSettings: f.deps.readSettings}).kind, 'ok');
  for (let i = 0; i < 3; i++) {
    checkpointSecretary(f.deps);
    f.setPane(null);
    assert.equal(resumeSecretary(f.deps), 'restored');
    const words = commandWords(f.calls.at(-1).cmd);
    assert.deepEqual(words, want, `${i + 2}번째 복원`);
    for (const option of ['--model', '--effort', '--resume', '--settings']) assert.equal(count(words, option), 1, option);
    const again = f.entries.at(-1);
    assert.equal(again.modelFromSettings, true);
    assert.equal('previousModel' in again, false, '이미 같은 값이면 바뀐 값 칸이 없다');
  }
});

test('자리 = 비서 실행기(claude): 저장된 명령에 강도 옵션이 없으면 한 번만 넣고, 다음부터는 값만 바꾼다', () => {
  const f = fixture('claude --model claude-test --dangerously-skip-permissions');
  writeTableSlot(f.home, {runner: 'claude', model: 'claude-test', effort: 'high'});
  const want = ['claude', '--model', 'claude-test', '--effort', 'high', '--dangerously-skip-permissions', '--resume', ID];
  for (let i = 0; i < 3; i++) {
    checkpointSecretary(f.deps);
    f.setPane(null);
    assert.equal(resumeSecretary(f.deps), 'restored');
    assert.deepEqual(commandWords(f.calls.at(-1).cmd), want);
  }
  assert.deepEqual([f.entries.at(-3).previousEffort, 'previousEffort' in f.entries.at(-1)], [undefined, false]);
  // 강도를 바꾸면 그 값만 바뀐다(넣지 않고 바꾼다).
  writeTableSlot(f.home, {runner: 'claude', model: 'claude-test', effort: 'low'});
  checkpointSecretary(f.deps);
  f.setPane(null);
  assert.equal(resumeSecretary(f.deps), 'restored');
  assert.deepEqual(commandWords(f.calls.at(-1).cmd), want.map(word => word === 'high' ? 'low' : word));
  assert.equal(f.entries.at(-1).previousEffort, 'high');
});

test('자리 = 비서 실행기(agy): 강도 칸이 없는 실행기는 모델만 바꾸고 강도 옵션을 만들지 않는다. 되풀이해도 같다', () => {
  const f = fixture(AGY);
  writeTableSlot(f.home, {runner: 'agy', model: 'gemini-test-xhigh'});
  const want = ['agy', '--model', 'gemini-test-xhigh', '--dangerously-skip-permissions', '--conversation', ID];
  for (let i = 0; i < 3; i++) {
    checkpointSecretary(f.deps);
    f.setPane(null);
    assert.equal(resumeSecretary(f.deps), 'restored');
    assert.deepEqual(commandWords(f.calls.at(-1).cmd), want, `${i + 1}번째 복원`);
    const start = f.entries.at(-1);
    assert.equal(start.modelFromSettings, true);
    assert.deepEqual(start.runnerChoice, {runner: 'agy', model: 'gemini-test-xhigh'});
    assert.equal(start.previousModel, i === 0 ? 'gemini-test-high' : undefined);
    assert.equal('previousEffort' in start, false);
    assert.equal(start.secretaryConversation, ID);
  }
  assert.equal(readCheckpoint(f.home).command, 'agy --model gemini-test-xhigh --dangerously-skip-permissions --conversation ' + ID);
});

test('자리 = 비서 실행기(agy)이고 모델도 같으면 저장된 명령과 글자 하나 다르지 않다(설정 칸은 남는다)', () => {
  const f = fixture(AGY);
  writeTableSlot(f.home, {runner: 'agy', model: 'gemini-test-high'});
  checkpointSecretary(f.deps);
  f.setPane(null);
  const seen = [];
  assert.equal(resumeSecretary({...f.deps, onSettings: result => seen.push(result)}), 'restored');
  assert.equal(f.calls[0].cmd, `${AGY} --conversation ${ID}`);
  assert.equal(seen[0].applied.changed, false);
  const start = f.entries.at(-1);
  assert.deepEqual([start.modelFromSettings, start.settingsRevision, 'previousModel' in start], [true, 9, false]);
});

test('kadan restart 비서: 자리 = 비서 실행기면 옵션 없이도, --model-from-settings로도 자리 값으로 다시 띄운다(claude·agy)', () => {
  const cases = [
    [CLAUDE, {runner: 'claude', model: 'claude-next', effort: 'high'},
      ['claude', '--model', 'claude-next', '--effort', 'high', '--dangerously-skip-permissions', '--resume', ID],
      {previousModel: 'claude-test', previousEffort: 'low'}],
    [AGY, {runner: 'agy', model: 'gemini-test-xhigh'},
      ['agy', '--model', 'gemini-test-xhigh', '--dangerously-skip-permissions', '--conversation', ID],
      {previousModel: 'gemini-test-high', previousEffort: null}],
  ];
  for (const [cmd, slot, want, previous] of cases) {
    for (const flags of [{}, {'model-from-settings': true}]) {
      const f = fixture(cmd);
      writeTableSlot(f.home, slot);
      const receipt = restartRole({home: f.home, role: '비서', session: 'kadan-비서', flags, floor: f.floor, settings: null, deps: f.restartDeps});
      assert.equal(f.calls[0], 'stop');
      assert.deepEqual(commandWords(f.calls[1].cmd), want);
      assert.deepEqual(receipt.modelFromSettings, {changed: true, model: slot.model, effort: slot.effort ?? null, ...previous,
        revision: 9, preset: 'A'});
      assert.equal(receipt.conversation, ID);
      assert.equal(receipt.settingsNotice, undefined);
      assert.deepEqual(f.entries.at(-1).runnerChoice, slot);
    }
  }
});

test('kadan restart 비서 --model-from-settings: 끄기 전에 확인한 자리 값으로 연다(agy — 그 사이 설정이 바뀌어도)', () => {
  const f = fixture(AGY);
  writeTableSlot(f.home, {runner: 'agy', model: 'gemini-test-xhigh'});
  const deps = {...f.restartDeps, beforeStop: () => writeTableSlot(f.home, null)};
  restartRole({home: f.home, role: '비서', session: 'kadan-비서', flags: {'model-from-settings': true}, floor: f.floor, settings: null, deps});
  assert.equal(commandWords(f.calls[1].cmd)[2], 'gemini-test-xhigh');
  assert.equal(f.entries.at(-1).settingsRevision, 9);
});

test('자리 = 비서 실행기여도 쓸 수 없는 값이면 저장된 명령 그대로 열고 이유를 남긴다(표 길)', () => {
  const cases = [
    ['목록에 없는 모델', {runner: 'agy', model: 'gemini-nowhere'}, {}, 'choice-rejected'],
    ['강도를 받지 않는 실행기에 강도', {runner: 'agy', model: 'gemini-test-xhigh', effort: 'high'}, {}, 'choice-rejected'],
    ['정책으로 막은 모델', {runner: 'agy', model: 'gemini-test-xhigh'}, {blocked: [{model: 'gemini-test-xhigh', reason: '시험'}]}, 'model-blocked'],
    ['이름 규칙 밖(옵션 꼴)', {runner: 'agy', model: '--print'}, {}, 'slot-invalid'],
  ];
  for (const [label, slot, options, reason] of cases) {
    const f = fixture(AGY);
    writeTableSlot(f.home, slot, options);
    checkpointSecretary(f.deps);
    f.setPane(null);
    assert.equal(resumeSecretary({...f.deps, onSettings: () => {}}), 'restored', label);
    assert.equal(f.calls[0].cmd, `${AGY} --conversation ${ID}`, label);
    assert.equal(f.entries.at(-1).modelFromSettingsSkipped, reason, label);
    assert.equal('modelFromSettings' in f.entries.at(-1), false, label);
    const run = () => restartRole({home: f.home, role: '비서', session: 'kadan-비서', flags: {'model-from-settings': true},
      floor: f.floor, settings: null, deps: f.restartDeps});
    assert.throws(run, /비서 자리 값을 적용할 수 없다.*기존 세션은 그대로 둔다/, label);
  }
});

// 머지 직후 운영 상태 그대로: 비서 자리 = codex(모델 목록은 캐시 파일에서 읽는 꼴), 실제 비서 = agy(체크포인트 version 2).
// 이 조합에서 restart 비서·up 복원이 띄우는 명령은 자리가 비어 있을 때와 글자까지 같고, 원장 칸 없이 안내 한 줄만 나온다.
// 실행기 대조가 먼저라 codex 모델 목록 파일을 읽지 않는다(없어도 "목록을 읽지 못함" 경고가 나지 않는다).
test('운영 무변화: codex 자리 + agy 비서는 저장된 명령 그대로 열고 안내 한 줄만 낸다(restart·up 복원·점검)', t => {
  const cache = process.env.KADAN_CODEX_MODELS_CACHE;
  process.env.KADAN_CODEX_MODELS_CACHE = path.join(process.env.KADAN_HOME, 'no-such-models-cache.json');
  t.after(() => { if (cache === undefined) delete process.env.KADAN_CODEX_MODELS_CACHE; else process.env.KADAN_CODEX_MODELS_CACHE = cache; });
  const codexSlot = {runner: 'codex', model: 'gpt-6-sol', effort: 'medium'};
  const notice = {kind: 'runner-differs', slotRunner: 'codex', commandRunner: 'agy'};
  const launch = (slot, how) => {
    const f = fixture(AGY);
    if (slot !== undefined) writeTableSlot(f.home, slot, {codexCatalog: true});
    const seen = [];
    let receipt = null;
    if (how === 'up') {
      checkpointSecretary(f.deps);
      f.setPane(null);
      assert.equal(resumeSecretary({...f.deps, onSettings: result => seen.push(result)}), 'restored');
    } else {
      receipt = restartRole({home: f.home, role: '비서', session: 'kadan-비서', flags: {}, floor: f.floor, settings: null, deps: f.restartDeps});
    }
    return {f, seen, receipt, cmd: f.calls.at(-1).cmd, start: f.entries.at(-1), checkpoint: readCheckpoint(f.home)};
  };
  for (const how of ['up', 'restart']) {
    const empty = launch(null, how), none = launch(undefined, how), mixed = launch(codexSlot, how);
    assert.equal(mixed.cmd, `${AGY} --conversation ${ID}`, how);
    assert.equal(mixed.cmd, empty.cmd, `${how}: 자리가 비어 있을 때와 같은 명령`);
    assert.equal(mixed.cmd, none.cmd, `${how}: 설정 파일이 없을 때와 같은 명령`);
    assert.equal(mixed.checkpoint.command, empty.checkpoint.command, how);
    for (const key of SETTINGS_KEYS) assert.equal(key in mixed.start, false, `${how}: ${key}`);
    if (how === 'up') {
      assert.deepEqual(mixed.seen.map(result => [result.skipped, result.applied, result.notice]), [[null, null, notice]], '안내는 한 번');
      assert.deepEqual(empty.seen.map(result => [result.skipped, result.applied, result.notice]), [[null, null, null]]);
    } else {
      assert.deepEqual(mixed.receipt.settingsNotice, notice);
      assert.equal(mixed.receipt.settingsSkipped, undefined);
      assert.equal(mixed.receipt.modelFromSettings, undefined);
      assert.equal(empty.receipt.settingsNotice, undefined);
    }
    // doctor의 "비서 복원 체크포인트" 점검이 쓰는 판정: 복원 뒤에도 맞음이다.
    assert.equal(inspectSecretaryCheckpoint({home: mixed.f.home, entries: mixed.f.entries, readSettings: mixed.f.deps.readSettings}).kind, 'ok', how);
    // 살아 있는 비서: 다음 주기는 재사용으로 끝난다(세션을 만들지 않고, 자리 값을 입히는 단계에 가지 않는다).
    const calls = mixed.f.calls.length, seen = [];
    assert.equal(resumeSecretary({...mixed.f.deps, onSettings: result => seen.push(result)}), 'reused');
    assert.deepEqual([mixed.f.calls.length, seen.length], [calls, 0]);
  }
  // 사람이 볼 한 줄: 경고가 아니라 안내이고, 맞추는 명령을 함께 알린다.
  assert.match(secretarySettingsLine({notice}),
    /^안내: 비서 자리의 실행기\(codex\)가 지금 비서의 실행기\(agy\)와 달라 자리 값을 쓰지 않고 저장된 명령 그대로 연다.*kadan runners set secretary --runner agy/);
});

test('비서가 살아 있으면 복원 함수는 실행 모델 설정 파일을 읽지 않고, 다시 열 때 한 번만 읽는다(1분 주기의 추가 읽기 0)', t => {
  const f = fixture(AGY);
  writeTableSlot(f.home, {runner: 'agy', model: 'gemini-test-xhigh'});
  const file = path.join(f.home, 'runner-settings.json');
  // 이 홈의 설정 파일을 읽는 횟수를 센다(소스가 쓰는 것과 같은 fs 객체의 읽기 함수를 감싼다).
  const readFileSync = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = (target, ...rest) => { if (String(target) === file) reads += 1; return readFileSync(target, ...rest); };
  t.after(() => { fs.readFileSync = readFileSync; });
  const seen = [];
  for (let i = 0; i < 3; i++) assert.equal(resumeSecretary({...f.deps, onSettings: result => seen.push(result)}), 'reused');
  assert.deepEqual([f.calls.length, seen.length, reads], [0, 0, 0], '살아 있는 비서의 주기는 설정 파일을 읽지 않는다');
  // 대조: 죽은 비서를 다시 열 때는 한 번 읽는다(세는 장치가 실제 읽기를 잡는다는 근거이기도 하다).
  checkpointSecretary(f.deps);
  assert.equal(reads, 0, '체크포인트 저장도 이 파일을 읽지 않는다');
  f.setPane(null);
  assert.equal(resumeSecretary({...f.deps, onSettings: result => seen.push(result)}), 'restored');
  assert.equal(reads, 1);
  assert.equal(commandWords(f.calls.at(-1).cmd)[2], 'gemini-test-xhigh');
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

// KDN-TODO-504: 표 길(version 2)도 세션을 만들기 전에 대화 파일이 남아 있는지 본다.
test('대화 파일이 사라졌거나 확인하지 못하면 띄우기 전에 거절한다. stored 칸이 없는 표는 지금처럼 연다', () => {
  for (const [cmd, file] of [[CLAUDE, `.claude/projects/-x/${ID}.jsonl`], [AGY, `.gemini/antigravity-cli/conversations/${ID}.db`]]) {
    const f = fixture(cmd);
    checkpointSecretary(f.deps);
    f.setPane(null);
    fs.renameSync(path.join(f.userHome, file), path.join(f.userHome, 'moved'));
    assert.throws(() => resumeSecretary(f.deps), new RegExp(`대화 ${ID}의 저장 파일이 없습니다`));
    assert.throws(() => resumeSecretary({...f.deps, lookup: {...f.deps.lookup, exists: () => { throw new Error('권한 없음'); }}}),
      /확인하지 못했습니다.*권한 없음/);
    assert.deepEqual(f.calls, []);
    const settings = settingsWith();
    for (const runner of Object.values(settings.runners)) delete runner.conversation?.stored;
    assert.equal(resumeSecretary({...f.deps, readSettings: () => settings}), 'restored');
  }
});

// 검수 exec-ac6de289 지적 4: 표를 못 찾은 것과 "표에 stored 칸만 없음"은 다르다. 대화 파일 자리의 폴더도 대화가 아니다.
test('실행 모델 설정이나 그 실행기 칸이 없으면 띄우기 전에 거절하고, 대화 파일 자리에 폴더가 있어도 거절한다', () => {
  for (const [cmd, file] of [[CLAUDE, `.claude/projects/-x/${ID}.jsonl`], [AGY, `.gemini/antigravity-cli/conversations/${ID}.db`]]) {
    const f = fixture(cmd);
    checkpointSecretary(f.deps);
    f.setPane(null);
    const partial = settingsWith();
    for (const runner of Object.values(partial.runners)) delete runner.conversation;
    for (const settings of [null, {...settingsWith(), runners: {}}, partial]) {
      assert.throws(() => resumeSecretary({...f.deps, readSettings: () => settings}), /실행 모델 설정에 .*없어 대화 파일을 확인할 수 없습니다/);
    }
    assert.throws(() => resumeSecretary({...f.deps, readSettings: () => { throw new Error('설정 손상'); }}), /확인하지 못했습니다.*설정 손상/);
    const stored = path.join(f.userHome, file);
    fs.renameSync(stored, path.join(f.userHome, 'moved'));
    fs.mkdirSync(stored);
    assert.throws(() => resumeSecretary(f.deps), new RegExp(`대화 ${ID}의 저장 파일이 없습니다`));
    assert.deepEqual(f.calls, []);
    // 다시 띄우기(restart)는 비서를 끄기 전에 거절해야 한다: 끈 뒤 거절하면 비서가 꺼진 채 남는다.
    f.setPane({pid: '20', dead: false, created: '100'});
    assert.throws(() => checkpointSecretary(f.deps), /아직 저장되지 않았다/);
  }
});

// ---- KDN-TODO-501: 로티 탭 복원도 새 비서를 띄우기 전에 보류 표시와 agy 로그인을 본다 ----
const agyFromRottie = `agy --conversation ${ID} --dangerously-skip-permissions --model gemini-test-high`;
const claudeFromRottie = `claude --resume ${ID} --dangerously-skip-permissions --model claude-test --effort low`;
const reviveFile = home => path.join(home, 'revive-state.json');
const HELD = JSON.stringify({targets: {비서: {state: 'held', at: '2030-01-01T00:00:00.000Z', by: 'autostart', reason: 'agy-login-logged-out'}}});
const claims = home => fs.readdirSync(path.join(home, 'recovery')).filter(name => name.endsWith('.json'));
const launches = f => f.calls.filter(call => typeof call === 'object');
function rottieRestore(cmd, command) {
  const f = fixture(cmd);
  const context = inspectRecovery({terminal: 'old'}, f.recoveryDeps);
  f.setPane(null);
  f.restore = extra => restoreRecovery({context: JSON.stringify(context), command, 'rottie-bin': '/fixture/rottie'},
    {...f.recoveryDeps, ...extra});
  return f;
}

test('로티 탭 복원: agy 비서는 로그인됨일 때만 새로 띄우고, 거절은 아무 기록도 남기지 않아 로그인 뒤 같은 요청이 된다', () => {
  const f = rottieRestore(AGY, agyFromRottie);
  for (const login of [{state: 'logged-out', atMs: 1}, {state: 'unknown', why: 'no-recent-evidence'}]) {
    assert.throws(() => f.restore({loginState: () => login}), /agy 비서를 자동으로 다시 띄우지 않았습니다.*kadan up/, login.state);
  }
  assert.deepEqual(f.calls, [], '세션도 탭도 만들지 않는다');
  assert.equal(f.entries.length, 1);
  assert.deepEqual(claims(f.home), [], '요청 기록을 쓰지 않는다');
  assert.equal(fs.existsSync(reviveFile(f.home)), false, '보류 표시를 새로 쓰지 않는다');
  f.restore({loginState: () => ({state: 'logged-in', atMs: 1})});
  assert.equal(launches(f).length, 1);
});

test('로티 탭 복원: 비서가 보류(held) 상태면 실행기와 상관없이 띄우지 않고, 상태 파일이 깨졌으면 agy 비서만 막는다', () => {
  const loggedIn = {loginState: () => ({state: 'logged-in', atMs: 1})};
  for (const [cmd, command] of [[AGY, agyFromRottie], [CLAUDE, claudeFromRottie]]) {
    const f = rottieRestore(cmd, command);
    fs.writeFileSync(reviveFile(f.home), HELD);
    assert.throws(() => f.restore(loggedIn), /보류.*kadan up/, cmd);
    assert.deepEqual([f.calls, f.entries.length, claims(f.home)], [[], 1, []]);
    assert.equal(fs.readFileSync(reviveFile(f.home), 'utf8'), HELD);
  }
  const agy = rottieRestore(AGY, agyFromRottie);
  fs.writeFileSync(reviveFile(agy.home), '{깨짐');
  assert.throws(() => agy.restore(loggedIn), /revive-state\.json.*kadan up/);
  assert.deepEqual(agy.calls, []);
  assert.equal(fs.readFileSync(reviveFile(agy.home), 'utf8'), '{깨짐', '깨진 파일을 옮기거나 고치지 않는다');
  const claude = rottieRestore(CLAUDE, claudeFromRottie);
  fs.writeFileSync(reviveFile(claude.home), '{깨짐');
  claude.restore({loginState: () => assert.fail('claude 비서는 agy 로그인을 보지 않는다')});
  assert.equal(launches(claude).length, 1);
});

test('로티 탭 복원: 살아 있는 agy 비서에 탭만 잇는 길과 비서가 아닌 agy 역할은 로그인을 보지 않는다', () => {
  const never = {loginState: () => assert.fail('로그인을 보지 않는다')};
  const f = fixture(AGY);
  checkpointSecretary(f.deps);
  const context = inspectRecovery({terminal: 'old'}, f.recoveryDeps);
  f.setPane(null);
  assert.equal(resumeSecretary(f.deps), 'restored');
  fs.writeFileSync(reviveFile(f.home), HELD);
  restoreRecovery({context: JSON.stringify(context), command: agyFromRottie, 'rottie-bin': '/fixture/rottie'}, {...f.recoveryDeps, ...never});
  assert.equal(launches(f).length, 1, '비서를 하나 더 띄우지 않는다');
  const worker = fixture(AGY);
  Object.assign(worker.entries[0], {role: '작업자', session: 'kadan-작업자', roleProfile: 'worker'});
  const workerContext = inspectRecovery({terminal: 'old'}, worker.recoveryDeps);
  worker.setPane(null);
  fs.writeFileSync(reviveFile(worker.home), HELD);
  restoreRecovery({context: JSON.stringify(workerContext), command: agyFromRottie, 'rottie-bin': '/fixture/rottie'},
    {...worker.recoveryDeps, ...never});
  assert.equal(launches(worker).length, 1);
});

// ---- KDN-TODO-502: AI 역할이 친 restart 비서는 끄기 전에 agy 로그인을 본다 ----
const restartAs = (f, env, extra = {}, flags = {}) => restartRole({home: f.home, role: '비서', session: 'kadan-비서', flags, floor: f.floor,
  settings: null, deps: {...f.restartDeps, env, ...extra}});
const AI_CALLER = {KADAN_ROLE: 'kadan-시험감독'};

test('AI 역할이 친 restart 비서: agy 로그인이 확인되지 않으면 끄지 않고 그대로 둔다(--force도 같다)', () => {
  for (const login of [{state: 'logged-out', atMs: 1}, {state: 'unknown', why: 'evidence-too-old'}]) {
    for (const flags of [{}, {force: true}]) {
      const f = fixture(AGY);
      // 살아 있는 비서에 kadan start를 다시 친 기록에는 명령이 없다. 띄운 기록의 실행기로 본다.
      f.entries.push({...f.entries[0], cmd: undefined, t: 'later'});
      assert.throws(() => restartAs(f, AI_CALLER, {loginState: () => login}, flags),
        /agy 로그인.*지금 비서는 끄지 않고 그대로.*사람이.*kadan restart 비서/, JSON.stringify([login, flags]));
      assert.deepEqual(f.calls, [], '끄지 않는다');
      assert.equal(f.entries.length, 2);
      assert.equal(fs.existsSync(checkpointFile(f.home)), false);
    }
  }
});

test('AI 역할이 친 restart 비서: 로그인됨이면 다시 띄우고, claude 비서는 로그인을 보지 않는다', () => {
  const f = fixture(AGY);
  restartAs(f, AI_CALLER, {loginState: () => ({state: 'logged-in', atMs: 1})});
  assert.equal(f.calls[0], 'stop');
  assert.equal(launches(f).length, 1);
  const claude = fixture(CLAUDE);
  restartAs(claude, AI_CALLER);
  assert.equal(launches(claude).length, 1);
});

test('사람이 친 restart 비서(KADAN_ROLE 없음·빈 값·공백, 대시보드 버튼 포함)는 agy 로그인을 보지 않고 다시 띄운다', () => {
  for (const env of [{}, {KADAN_ROLE: ''}, {KADAN_ROLE: '  '}]) {
    const f = fixture(AGY);
    restartAs(f, env);
    assert.equal(launches(f).length, 1, JSON.stringify(env));
  }
});

test('kadan restart 명령은 부른 쪽 환경을 넘긴다(AI 역할인지 가르는 근거)', () => {
  const env = {KADAN_WINDOW: 'none', ...AI_CALLER};
  assert.equal(commandRestartDeps(process.env.KADAN_HOME, {env}).env, env);
});
