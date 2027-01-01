// Login and Rottie share the same role-generation lock and exact resume lineage.
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {acquireOwnedDirLock, ownedLockState, LOCK_WAIT_MS} from './dir-lock.mjs';
import {moveToTrash} from './trash-dir.mjs';
import {systemBootTime} from './server-restore-runtime.mjs';
import {readSystemLedger, appendLedger} from './ledger.mjs';
import {commandWords, launchIdentityOf} from './ai-identity.mjs';
import {withInlineScreen} from './inline-screen.mjs';
import {checkAlternateScreen} from './alternate-screen.mjs';
import {withStopHook} from './stop-hook-settings.mjs';
import {buildStartLedgerEntry} from './start-ledger-entry.mjs';
import {currentRottieWindow} from './restore.mjs';
import {descendantPids, openFilesOf} from './process-tree.mjs';
import {mergeCodexOptions, dedupeResumeCommand, serializeWords} from './codex-option-merge.mjs';
import {secretaryCommandFromSettings, warnSecretarySkip} from './secretary-settings.mjs';
import {conversationOf} from './conversation-ref.mjs';
import {rebuildResumeCommand, conversationStored, existsFileWithGlobStrict} from './runner-table.mjs';
import {confirmPaneConversation, launchStart} from './role-conversation.mjs';
import {recoveryLockFile, startDigest, withoutLateStops} from './lifecycle-tail.mjs';
import {readSettings as readRunnerSettings, resumableSpec} from './runner-settings.mjs';

export {startDigest}; // 원본은 lifecycle-tail.mjs. 여기서 불러오는 곳(감시·시험)을 위해 다시 내보낸다.
const checkpointPath = home => path.join(home, 'secretary-resume.json');
const NEW_SECRETARY = '새 비서를 몰래 만들지 않습니다. 새 대화로 시작하려면: '
  + 'kadan start 비서 --profile secretary --inherit-mail --cmd "<띄울 실행기 명령>"';
// 직접 끈 비서를 열지 않을 때의 안내. 끝의 명령은 사람이 그대로 복사해 친다.
export const STOPPED_SECRETARY = '직접 종료한 비서는 자동으로 복원하지 않습니다. '
  + '같은 대화로 다시 띄우려면 사람이 카단 역할 창 밖의 터미널에서: kadan up';
const executableName = words => words?.[0]?.split('/').pop();

// 체크포인트는 두 꼴이다.
// - version 1: codex 비서. rollout 대화 파일(transcript)에서 대화 ID·옵션을 읽는다. 이 꼴과 그 경로는 바꾸지 않는다.
// - version 2: 그 밖의 등록 실행기(claude·agy 등). 실행 모델 설정의 실행기 표(runner-table.mjs의 resume 틀·conversation 방식)로
//   지금 연 대화를 확정하고, 다시 열 명령을 저장한다. kadan restart <일반 역할>과 같은 조각을 쓴다.
// 표 길의 대상: 시작 명령에서 등록 실행기와 모델을 읽을 수 있고 codex가 아닌 비서. 그 밖(셸·모델 없는 명령·래퍼)은 지금처럼 대상이 아니다.
const TABLE_VERSION = 2;
function tableIdentity(cmd) {
  const identity = launchIdentityOf(cmd);
  return identity.ok && identity.harness !== 'codex' ? identity : null;
}
// 표가 이 실행기의 같은 대화 다시 열기를 지원하는가(resume 틀 + conversation 방식). 비서 자리에 고를 수 있는 실행기 판정과 같은 함수다.
const tableSpec = resumableSpec;

function conversationOptions(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const offset = Math.max(0, size - 4 * 1024 * 1024);
    const bytes = Buffer.alloc(size - offset);
    fs.readSync(fd, bytes, 0, bytes.length, offset);
    let context;
    for (const line of bytes.toString('utf8').split('\n')) {
      try {
        const event = JSON.parse(line);
        if (event.type === 'turn_context') context = event.payload;
      } catch { /* Partial first/last JSONL lines carry no usable options. */ }
    }
    if (!context) return [];
    const args = [];
    if (typeof context.model === 'string' && /^[\w./:-]+$/.test(context.model)) {
      args.push('--model', context.model);
    }
    for (const [key, value, allowed] of [
      ['model_reasoning_effort', context.effort, ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']],
      ['approval_policy', context.approval_policy, ['never', 'on-request', 'on-failure', 'untrusted']],
      ['sandbox_mode', context.sandbox_policy?.type, ['danger-full-access', 'workspace-write', 'read-only']],
    ]) {
      if (allowed.includes(value)) args.push('-c', `${key}=${JSON.stringify(value)}`);
    }
    return args;
  } finally { fs.closeSync(fd); }
}

// 역할별 복원 잠금의 경로(폴더가 없으면 만든다). kadan sleep은 기다리지 않고 잡아야 해서 경로만 받아 간다.
export function recoveryLockPath(home, session) {
  const lock = recoveryLockFile(home, session);
  fs.mkdirSync(path.dirname(lock), {recursive: true, mode: 0o700});
  return lock;
}

// 이 프로세스가 지금 쥔 역할 잠금의 경로. 잠금을 쥔 채 그 역할에 글을 보내는 길(비서 복원 → start → 첫 안내)만 이것을 본다.
const heldLocks = new Set();
const heldKey = lock => path.join(fs.realpathSync(path.dirname(lock)), path.basename(lock));

// 역할별 복원 잠금을 잡는다. 얻으면 푸는 함수, 못 얻으면 null. kadan sleep도 이것을 쓴다(waitMs: 0).
// 잠금에 주인(PID·시작 표지·부팅)을 적고, 지난 부팅에 남은 것이 확실한 잠금만 주인 기록을 휴지통으로 옮기고 이어받는다(dir-lock.mjs).
// onReclaim(옮긴 경로, 주인 상태): 되찾았을 때 한 번. onBlocked(이유, 주인 상태): 되찾으려 했으나 휴지통으로 옮기지 못했을 때.
export function acquireRecoveryLock(home, session, {waitMs = LOCK_WAIT_MS, bootTime = systemBootTime,
  onBlocked = () => {}, onReclaim = (dest, state) => console.error(state === 'ended'
    ? `도중에 끊긴 전송이 남긴 역할 잠금을 치웠다: ${dest}` : `지난 부팅에 남은 복원 잠금을 치웠다: ${dest}`), ...identity} = {}) {
  const lock = recoveryLockPath(home, session);
  const discard = (file, name, state) => {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    let dest;
    try { dest = moveToTrash(home, file, `recovery-lock-${stamp}-${process.pid}-${name}`); }
    catch (error) { onBlocked(error.message, state); throw error; }
    onReclaim(dest, state);
  };
  // 풀 때는 폴더 이름부터 바꾼다: 도중에 끊겨도 주인 없는 잠금이 남지 않는다.
  const release = acquireOwnedDirLock(lock, {...identity, waitMs, bootTime, discard, releaseByRename: true});
  if (!release) return null;
  const key = heldKey(lock);
  heldLocks.add(key);
  return () => { heldLocks.delete(key); release(); };
}
// 글을 보내는 동안 쥐는 같은 잠금(KDN-TODO-015): 재우기·깨우기·재시작이 전송과 기록 사이에 끼지 못한다.
// 이 프로세스가 이미 쥐고 있으면 다시 잡지 않는다(푸는 것도 바깥이 한다). acquireRecoveryLock은 그대로 겹쳐 잡지 못한다.
export function acquireSendLock(home, session, options = {}) {
  if (heldLocks.has(heldKey(recoveryLockPath(home, session)))) return () => {};
  return acquireRecoveryLock(home, session, {...options, purpose: 'send'});
}
// 남은 잠금이 전송의 것인가. 전송은 세션을 끄거나 띄우지 않으므로 감시기는 이것을 재시작의 근거로 보지 않는다.
export const isSendLock = lock => recoveryLockState(lock).purpose === 'send';
// 남은 복원 잠금의 주인 상태(읽기만 한다) — doctor의 안내가 되찾기와 같은 판정을 쓴다.
export const recoveryLockState = lock => ownedLockState(lock, {bootTime: systemBootTime});

export function withRecoveryLock(home, session, run, options = {}) {
  let blocked = '';
  const onBlocked = (why, state) => {
    blocked = ` (${state === 'ended' ? '도중에 끊긴 전송' : '지난 부팅'}의 잠금을 치우지 못함: ${why})`;
  };
  const release = acquireRecoveryLock(home, session, {...options, onBlocked});
  // 그 밖의 멈춘 잠금(도중에 죽은 restart 등)은 자동으로 치우지 않는다 — 사람이 확인하고 치우게 경로를 보인다.
  // lockBusy: 잠금을 못 잡았다는 표시(문장을 대조하지 않고 가르게 — kadan wake --json의 in-progress).
  if (!release) {
    const lock = recoveryLockPath(home, session), {state, purpose} = recoveryLockState(lock);
    if (!blocked && state === 'alive' && purpose === 'send') {
      throw Object.assign(new Error(`이 역할에 글을 보내는 중입니다. 잠시 뒤 다시 시도하세요: ${lock}`), {lockBusy: true});
    }
    throw Object.assign(new Error(`역할 복원이 진행 중입니다. 중복 실행하지 않습니다. 멈춘 잠금이면 확인 뒤 지운다: ${
      lock}${blocked}`), {lockBusy: true});
  }
  try { return run(); } finally { release(); }
}

// allowStopped: 사람이 직접 친 `kadan up`만 켠다. 직접 끈 비서도 그 마지막 세대를 돌려준다.
function secretaryStart(entries, {allowStopped = false} = {}) {
  const events = withoutLateStops(entries.filter(e => e.session === 'kadan-비서'));
  const index = events.findLastIndex(e => e.kind === 'start');
  if (index < 0) return null;
  // restart가 남긴 stop(restart:true)은 사용자가 직접 끈 것이 아니다 — 바로 이어서 같은 대화를 다시 연다.
  if (!allowStopped && events.slice(index + 1).some(e => e.kind === 'stop' && e.restart !== true)) {
    throw new Error(STOPPED_SECRETARY);
  }
  // 살아 있는 비서에 kadan start를 다시 친 기록에는 명령이 없고 작업 폴더가 다르다. 지금 세대를 실제로 띄운 start를 돌려준다.
  // 띄운 기록이 없는 세대(명령 없이 시작)는 마지막 기록 그대로라, 체크포인트 대상이 아닌 것으로 읽힌다.
  return launchStart(events) ?? events[index];
}

export function transcriptIdentity(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const bytes = Buffer.alloc(65536);
    const length = fs.readSync(fd, bytes, 0, bytes.length, 0);
    const first = JSON.parse(bytes.toString('utf8', 0, length).split('\n')[0]);
    if (first.type !== 'session_meta' || !first.payload?.id || !first.payload?.cwd) {
      throw new Error('비서 대화의 원본 정보를 확인하지 못했습니다.');
    }
    return {id: first.payload.id, cwd: first.payload.cwd};
  } finally { fs.closeSync(fd); }
}

// Only files held by this exact live pane's process tree are candidates. Never use "latest".
export function liveSecretaryTranscript(panePid, run = spawnSync) {
  let files;
  try { files = openFilesOf(descendantPids(panePid, run), run); }
  catch (error) { throw new Error(error.message.startsWith('프로세스') ? '비서 프로세스 조회 실패' : '비서 대화 파일 조회 실패'); }
  files = files.filter(file => /\/rollout-[^/]+\.jsonl$/.test(file));
  if (files.length !== 1) throw new Error('비서 대화 파일을 하나로 확인하지 못했습니다.');
  return files[0];
}

// 표 길(version 2)의 대조: 같은 세대·같은 작업 폴더·같은 실행기와 모델이고, 저장된 명령이 저장된 대화의 resume으로 읽혀야 한다.
function assertTableCheckpointMatches(saved, start) {
  const identity = tableIdentity(start.cmd), launch = launchIdentityOf(saved.command);
  const mode = conversationOf(saved.command);
  if (saved.startDigest !== startDigest(start) || saved.cwd !== start.cwd || !identity
    || saved.harness !== identity.harness || !launch.ok || launch.harness !== identity.harness
    || launch.model !== identity.model || typeof saved.conversation !== 'string' || !saved.conversation
    || mode.conversationMode !== 'resume' || mode.conversationRef !== saved.conversation
    || !fs.statSync(saved.cwd).isDirectory()) {
    throw new Error('저장된 비서 대화와 현재 역할 기록이 다릅니다. 자동 복원을 중단합니다.');
  }
}

// 표 길: 세션을 만들기 전에 대화 파일이 디스크에 남아 있는지 본다(kadan wake와 같은 확인). 없거나 확인하지 못하면 던진다.
// 설정이나 그 실행기의 표가 없으면 확인할 근거가 없으니 던진다. 표는 온전한데 stored 칸만 없는 실행기는(null) 그대로 연다.
// codex 꼴은 assertCheckpointMatches가 대화 파일을 직접 읽는다.
function assertTableConversationStored({home, saved, readSettings, lookup}) {
  let spec, stored;
  try {
    spec = tableSpec(readSettings(home), saved.harness);
    stored = spec && conversationStored(spec, saved.conversation,
      {...(lookup?.homeDir ? {homeDir: lookup.homeDir} : {}), exists: lookup?.exists ?? existsFileWithGlobStrict});
  } catch (error) {
    throw new Error(`비서 대화 파일이 남아 있는지 확인하지 못했습니다. 띄우지 않고 멈춥니다: ${error.message}`);
  }
  if (!spec) {
    throw new Error(`실행 모델 설정에 ${saved.harness} 실행기의 다시 열기 표(resume·conversation)가 없어 대화 파일을 확인할 수 없습니다. `
      + '띄우지 않고 멈춥니다. 설정 확인: kadan runners show');
  }
  if (stored === false) throw new Error(`비서 대화 ${saved.conversation}의 저장 파일이 없습니다. ${NEW_SECRETARY}`);
}

// 저장된 체크포인트가 지금 비서 시작 기록·대화 파일과 맞는지 본다. 복원(resumeSecretary)과 doctor가 같은 판정을 쓴다. 읽기만 한다.
function assertCheckpointMatches(saved, start) {
  if (saved.version === TABLE_VERSION) return assertTableCheckpointMatches(saved, start);
  let identity;
  try { identity = transcriptIdentity(saved.transcript); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    throw new Error(`저장된 비서 대화 파일이 없습니다: ${saved.transcript}. ${NEW_SECRETARY}`);
  }
  const resumeWords = commandWords(saved.command);
  if (saved.version !== 1 || saved.startDigest !== startDigest(start)
    || saved.conversation !== identity.id || saved.cwd !== identity.cwd || saved.cwd !== start.cwd
    || resumeWords?.[0]?.split('/').pop() !== 'codex' || resumeWords[1] !== 'resume'
    || resumeWords[2] !== identity.id || !fs.statSync(saved.cwd).isDirectory()) {
    throw new Error('저장된 비서 대화와 현재 역할 기록이 다릅니다. 자동 복원을 중단합니다.');
  }
}

// doctor용 읽기 전용 조회. 파일을 만들거나 고치지 않는다. kind:
// 'none'(비서 시작 기록 없음) | 'stopped'(사람이 끔) | 'unsupported'(체크포인트 대상 아님) | 'missing' | 'broken' | 'ok'
// unsupported: 등록 실행기·모델을 읽을 수 없는 명령이거나, 실행기 표에 그 실행기의 resume 틀·conversation 방식이 없다(설정을 못 읽어도 같다).
export function inspectSecretaryCheckpoint({home, entries, readSettings = readRunnerSettings}) {
  let start;
  try { start = secretaryStart(entries); } catch (error) { return {kind: 'stopped', message: error.message}; }
  if (!start) return {kind: 'none'};
  const words = commandWords(start.cmd);
  const runner = executableName(words) ?? null;
  if (runner !== 'codex') {
    const identity = tableIdentity(start.cmd);
    let supported = false;
    try { supported = Boolean(identity && tableSpec(readSettings(home), identity.harness)); } catch { /* 설정을 못 읽으면 대상인지 모른다 */ }
    if (!supported) return {kind: 'unsupported', runner};
  }
  const file = checkpointPath(home);
  if (!fs.existsSync(file)) return {kind: 'missing', file};
  try {
    assertCheckpointMatches(JSON.parse(fs.readFileSync(file, 'utf8')), start);
    return {kind: 'ok', file};
  } catch (error) { return {kind: 'broken', file, message: error.message}; }
}

// 표 길: 살아 있는 비서 pane이 지금 연 대화를 실행기 표의 방식으로 확정하고, 시작 명령에서 대화 인자만 바꾼 resume 명령을 만든다.
// kadan restart <일반 역할>과 같은 함수 둘(confirmPaneConversation·rebuildResumeCommand)이다. 못 정하면 던진다.
// lookup: 프로세스 조회 묶음(paneInfo·processTree·openFiles·readJson·processStartedAt). 부르는 쪽이 넘긴다(commands/restart.mjs conversationLookup).
function tableConversation({start, identity, spec, lookup}) {
  if (!lookup) throw new Error('비서 대화를 찾을 프로세스 조회 장치가 없습니다.');
  // 대화 파일 자리의 폴더는 대화로 보지 않는다(아래 assertTableConversationStored와 같은 기준). 기억 유지 재시작이 비서를 끄기 전에 거절하게 한다.
  const deps = {...lookup, exists: lookup.exists ?? existsFileWithGlobStrict};
  return confirmPaneConversation({session: start.session, start, harness: identity.harness, model: identity.model, spec, deps});
}

// 반환: 체크포인트에 담을 {harness, conversation, command}, 또는 실행기 표가 이 실행기의 다시 열기를 지원하지 않으면 null.
function tableCheckpoint({home, start, identity, lookup, readSettings}) {
  const settings = readSettings(home);
  const spec = tableSpec(settings, identity.harness);
  if (!spec) return null;
  const conversation = tableConversation({start, identity, spec, lookup});
  const command = rebuildResumeCommand(settings, identity.harness, start.cmd, conversation);
  const again = launchIdentityOf(command);
  if (!again.ok || again.harness !== identity.harness || again.model !== identity.model) {
    throw new Error('비서 복원 명령의 실행기·모델이 시작 기록과 다릅니다.');
  }
  return {harness: identity.harness, conversation, command};
}

// 로티 탭 복원이 자동 재개된 비서의 실제 대화를 대조할 때 쓴다. codex는 지금까지와 같은 rollout 파일 읽기, 그 밖은 표의 방식이다.
export function liveSecretaryConversation({home, start, panePid, lookup = null, readSettings = readRunnerSettings}) {
  const identity = executableName(commandWords(start.cmd)) === 'codex' ? null : tableIdentity(start.cmd);
  if (!identity) return transcriptIdentity(liveSecretaryTranscript(panePid)).id;
  const spec = tableSpec(readSettings(home), identity.harness);
  if (!spec) throw new Error('비서 실행기의 대화 찾기 방식이 실행 모델 설정에 없습니다.');
  return tableConversation({start, identity, spec, lookup});
}

export function checkpointSecretary({home, floor, read = () => readSystemLedger(home),
  findTranscript = liveSecretaryTranscript, lookup = null, readSettings = readRunnerSettings} = {}) {
  const entries = read();
  const start = secretaryStart(entries);
  if (!start || floor.name !== 'tmux') return null;
  const words = commandWords(start.cmd);
  const table = !words || executableName(words) === 'codex' ? null : tableIdentity(start.cmd);
  if (!words || (executableName(words) !== 'codex' && !table)) return null;
  if (String(floor.pid(start.session)) !== String(start.panePid)) {
    throw new Error('비서의 현재 실행과 시작 기록이 다릅니다.');
  }
  if (table) {
    const found = tableCheckpoint({home, start, identity: table, lookup, readSettings});
    if (!found) return null;
    return publishCheckpoint({home, floor, read, start,
      checkpoint: {version: TABLE_VERSION, startDigest: startDigest(start), cwd: start.cwd, ...found}});
  }
  const transcript = findTranscript(start.panePid);
  const identity = transcriptIdentity(transcript);
  if (identity.cwd !== start.cwd) throw new Error('비서 대화의 작업 폴더가 다릅니다.');
  let args = words.slice(1);
  if (args[0] === 'resume') {
    if (args[1] !== identity.id) throw new Error('비서 복원 명령과 실제 대화가 다릅니다.');
    args = args.slice(2);
  }
  const head = [words[0], 'resume', identity.id];
  // 대화 옵션에 인용할 수 없는 낱말(줄바꿈)이 있으면 그 합치기만 건너뛰고 시작 명령 낱말로 저장한다.
  // 저장을 거절하면 옛 startDigest가 남아 다음 복원이 막힌다. 시작 명령 낱말은 이미 읽힌 것이라 언제나 인용된다.
  const command = serializeWords([...head, ...mergeCodexOptions(args, conversationOptions(transcript))])
    ?? serializeWords([...head, ...mergeCodexOptions(args)]);
  if (!command) throw new Error('비서 복원 명령을 안전하게 저장할 수 없습니다.');
  return publishCheckpoint({home, floor, read, start, checkpoint: {version: 1, startDigest: startDigest(start), transcript,
    conversation: identity.id, cwd: start.cwd, command}});
}

function publishCheckpoint({home, floor, read, start, checkpoint}) {
  // Recheck the generation before atomically publishing the checkpoint.
  if (startDigest(secretaryStart(read())) !== checkpoint.startDigest
    || String(floor.pid(start.session)) !== String(start.panePid)) {
    throw new Error('비서 대화 정보를 저장하는 동안 역할이 바뀌었습니다.');
  }
  const file = checkpointPath(home);
  fs.mkdirSync(home, {recursive: true});
  fs.writeFileSync(file + '.tmp', JSON.stringify(checkpoint) + '\n', {mode: 0o600});
  fs.renameSync(file + '.tmp', file);
  return checkpoint;
}

// 새 세션을 만든 뒤 시작 기록 저장이 실패했을 때(restart.mjs failUnrecorded와 같은 규칙 — 그 파일이 이 파일을 불러와 함께 쓰지 못한다).
// 지금 pane PID가 이번에 만든 것과 같을 때만 닫는다. 다르거나 모르면(양의 정수가 아님) 닫지 않고 알린다. 던질 오류를 돌려준다.
function unrecordedError({floor, session, createdPid, error}) {
  const known = value => (/^[1-9]\d*$/.test(String(value)) ? String(value) : null);
  const created = known(createdPid);
  let current = null, outcome;
  try { current = known(floor.pid(session)); } catch { /* 모름 */ }
  if (!created || current !== created) {
    outcome = `이번에 만든 세션인지 확인하지 못해 닫지 않았다(만든 pane PID ${created ?? '모름'}, 지금 ${current ?? '모름'}). 직접 확인: kadan read 비서`;
  } else {
    try { floor.stop(session); outcome = '방금 만든 세션을 닫았다'; }
    catch { outcome = '방금 만든 세션을 닫지 못했다. 직접 확인: kadan read 비서'; }
  }
  return new Error(`비서 시작 기록 실패 — ${outcome}: ${error.message}`, {cause: error});
}

// openTab({entries, session, role, cwd, panePid})은 로티 탭을 열고 {window, rottieTerminalId, ...}를 돌려준다(던지지 않음).
// 세션을 먼저 만든 뒤에만 부르고, 탭이 안 열려도(없음·실패·시간 초과) 시작은 성공이며 숨김으로 기록한다.
// 실행 모델 설정에 비서 자리가 있으면 저장된 명령의 모델·강도 값만 그 값으로 바꿔 연다(secretary-settings.mjs).
// onSettings(결과)는 세션을 만든 뒤 한 번 불린다. 기본은 적용하지 못한 이유를 표준 오류에 한 줄 낸다.
// settingsPinned: 호출자가 이미 확인을 마친 자리 값(secretaryCommandFromSettings의 pinned). 주면 설정을 다시 읽지 않고 그 값으로 연다.
// restart 비서 --model-from-settings만 넘긴다. 그 밖의 길(평소 restart·up 복원)은 여는 순간의 설정을 읽는다.
// beforeLaunch({harness, command}): 체크포인트 대조를 마치고 세션을 만들기 바로 앞에서 한 번 부르는 무인 복원 가드(up --auto만 넘긴다).
//   {ok: false, reason, message}를 돌려주면 띄우지 않고 던진다. 그 오류의 hold 칸({reason, message})을 부르는 쪽이 읽어
//   자동 되살리기를 보류하고 한 번 알린다. 비서가 살아 있거나 새로 만드는 길에서는 부르지 않는다.
// onTab(openTab의 결과): 세션을 만든 뒤 탭을 열려고 했을 때 한 번. 던진 오류도 {window: 'hidden', reason: 'error: …'}로 넘긴다.
// resumeStopped: 사람이 직접 친 kadan up만 켠다 — `kadan stop 비서`로 끈 비서도 저장된 대화가 맞으면 연다.
// readSettings·lookup(homeDir·exists): 대화 파일이 남아 있는지 볼 실행기 표와 홈. waitMs: 역할 잠금을 기다리는 시간.
export function resumeSecretary({home, floor, startNew, read = () => readSystemLedger(home),
  record = entry => appendLedger(entry, home), startExtra = {}, openTab = null, onSettings = warnSecretarySkip,
  settingsPinned = null, beforeLaunch = null, onTab = null, resumeStopped = false, readSettings = readRunnerSettings,
  lookup = null, waitMs = LOCK_WAIT_MS} = {}) {
  return withRecoveryLock(home, 'kadan-비서', () => {
    if (floor.alive('kadan-비서')) return 'reused';
    const entries = read();
    const start = secretaryStart(entries, {allowStopped: resumeStopped});
    if (!start) { startNew(); return 'started'; }
    const file = checkpointPath(home);
    if (!fs.existsSync(file)) throw new Error('이전 비서 대화 정보가 없습니다. 새 비서를 중복 생성하지 않습니다.');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assertCheckpointMatches(saved, start);
    if (saved.version === TABLE_VERSION) assertTableConversationStored({home, saved, readSettings, lookup});
    const window = currentRottieWindow(entries, start.session);
    // 비서 자리 값은 저장된 명령의 실행기와 같은 실행기일 때만 입힌다(secretary-settings.mjs가 명령의 실행기를 보고 가른다):
    // codex 꼴(version 1)은 codex 옵션 치환, 표 길(version 2)은 실행기 표의 모델·강도 자리 치환이다. 실행기가 다르면 명령은
    // 글자 그대로이고 안내 한 줄만 남는다(원장 칸 없음) — 다른 실행기의 옵션이 끼면 그 실행기가 바로 끝난다.
    const table = saved.version === TABLE_VERSION;
    const savedCommand = table ? saved.command : dedupeResumeCommand(saved.command); // 이미 겹쳐 쌓인 체크포인트도 한 벌로 낫는다
    const fromSettings = secretaryCommandFromSettings({home, command: savedCommand, pinned: settingsPinned});
    const verdict = beforeLaunch?.({harness: launchIdentityOf(fromSettings.command).harness ?? null, command: fromSettings.command});
    if (verdict && verdict.ok === false) {
      throw Object.assign(new Error(verdict.message ?? '비서 자동 복원을 보류합니다.'),
        {hold: {reason: verdict.reason ?? 'guard', message: verdict.message ?? null}});
    }
    // 옛 체크포인트에도 인라인 화면을 붙인다. claude 비서는 다른 시작 길(start·restart·로티 복원)과 같이 Stop 훅 설정을 붙인다(codex 명령은 그대로다).
    const command = withStopHook(withInlineScreen(fromSettings.command), home);
    // 프로필을 세션 환경값으로 넘긴다(다른 다시 띄우기 길과 같다). 비서는 solo가 될 수 없으므로 기록에 없으면 secretary다.
    const evidence = floor.create({session: start.session, role: start.role, home,
      cwd: saved.cwd, cmd: command, roleProfile: start.roleProfile || 'secretary'});
    try { onSettings(fromSettings); } catch { /* 알림 실패는 시작을 막지 않는다 */ }
    const alternateFields = checkAlternateScreen({floor, session: start.session});
    let tab = null;
    try { tab = openTab?.({entries, session: start.session, role: start.role, cwd: saved.cwd,
      panePid: evidence.panePid}) ?? null; }
    catch (error) { tab = {window: 'hidden', reason: `error: ${error.message}`}; /* 탭을 못 열어도 시작은 성공(숨김) */ }
    try { if (tab) onTab?.(tab); } catch { /* 알림 실패는 시작을 막지 않는다 */ }
    const tabOpened = tab?.window === 'rottie' && Boolean(tab.rottieTerminalId);
    const alternate = alternateFields(tabOpened ? 'rottie' : 'hidden');
    const entry = {...buildStartLedgerEntry({floorName: 'tmux', role: start.role, session: start.session,
      evidence, window: tabOpened ? 'rottie' : 'hidden', cmd: command, cwd: saved.cwd,
      rottieTerminalId: tabOpened ? tab.rottieTerminalId : window?.rottieTerminalId}),
      ...(tabOpened ? {rottieBundleId: tab.rottieBundleId, rottieConnect: tab.rottieConnect} : {}), roleProfile: start.roleProfile || 'secretary',
      ...alternate, by: start.by || '사람', secretaryResumeSource: saved.startDigest,
      secretaryConversation: saved.conversation, ...fromSettings.extra, ...startExtra};
    try { record(entry); }
    catch (error) { throw unrecordedError({floor, session: start.session, createdPid: evidence.panePid, error}); }
    // Same conversation, new pane generation. Preserve the checkpoint if UI startup is later.
    const current = secretaryStart(read());
    if (!current || String(current.panePid) !== String(evidence.panePid)) {
      throw new Error('비서 복원 시작 기록 확인 필요. 자동 재시도하지 않습니다.');
    }
    // 체크포인트에는 실제로 띄운 명령(설정값을 입혔으면 그 값)을 남긴다. 이 세대의 시작 명령과 같아야 다음 체크포인트·
    // 로티 탭 복원의 원본 대조가 어긋나지 않고, 나중에 비서 자리를 비워도 옛 모델로 되돌아가지 않는다.
    const advanced = {...saved, command: fromSettings.command, startDigest: startDigest(current)};
    fs.writeFileSync(file + '.tmp', JSON.stringify(advanced) + '\n', {mode: 0o600});
    fs.renameSync(file + '.tmp', file);
    return 'restored';
  }, {waitMs});
}

// launched: 이번에 실제로 띄운 명령(인라인 화면 옵션 앞). 설정값을 입혀 띄웠을 때만 주고, 체크포인트의 명령도 그것으로 바꾼다.
export function advanceSecretaryCheckpoint(home, previous, current, command, launched = null) {
  if (current.role !== '비서' || !fs.existsSync(checkpointPath(home))) return;
  const saved = JSON.parse(fs.readFileSync(checkpointPath(home), 'utf8'));
  const words = commandWords(command);
  if (saved.startDigest !== previous) return;
  // 표 길(version 2)은 대화 지정 해석기로 같은 대화인지 본다. codex 꼴은 지금까지와 같은 낱말 자리 대조다.
  const mode = saved.version === TABLE_VERSION ? conversationOf(command) : null;
  if (mode ? mode.conversationMode !== 'resume' || mode.conversationRef !== saved.conversation
    : words?.[1] !== 'resume' || words[2] !== saved.conversation) return;
  const file = checkpointPath(home);
  fs.writeFileSync(file + '.tmp', JSON.stringify({...saved, ...(launched ? {command: launched} : {}),
    startDigest: startDigest(current)}) + '\n', {mode: 0o600});
  fs.renameSync(file + '.tmp', file);
}

const TABLE_ROLE_PATH = Symbol('table-role-path');

// Rottie may start before login; its older plan need not contain implicit Codex settings.
// 반환: 저장된 체크포인트의 옵션으로 채운 명령(인라인 화면 옵션 앞), 또는 체크포인트가 이 세대 것이 아니면 null.
function savedSecretaryBase(home, context, command) {
  if (!fs.existsSync(checkpointPath(home))) return null;
  const saved = JSON.parse(fs.readFileSync(checkpointPath(home), 'utf8'));
  if (saved.startDigest !== context.startDigest) return null;
  // 표 길(version 2) 비서의 로티 탭 복원은 일반 역할과 같은 길(로티가 준 명령 + recovery-launch의 옵션·Stop 훅 잇기)을 쓴다.
  if (saved.version === TABLE_VERSION) return TABLE_ROLE_PATH;
  const words = commandWords(command);
  const savedWords = commandWords(saved.command);
  const identity = transcriptIdentity(saved.transcript);
  if (words?.[0]?.split('/').pop() !== 'codex' || words[1] !== 'resume'
    || words[2] !== saved.conversation || savedWords?.[1] !== 'resume'
    || savedWords[2] !== identity.id || identity.id !== saved.conversation
    || identity.cwd !== context.cwd || saved.cwd !== context.cwd) {
    throw new Error('비서 복원 요청과 저장된 대화가 다릅니다.');
  }
  const joined = serializeWords([words[0], ...savedWords.slice(1)]);
  return joined ? dedupeResumeCommand(joined) : null;
}

// 로티 탭 복원이 비서를 띄울 명령. resumeSecretary와 같은 함수(secretaryCommandFromSettings)로 실행 모델 설정의 비서 자리 값을 입힌다.
// 반환: {command, base, settings, checkpoint}
// - base: 설정값을 입히기 전 명령(지금까지의 savedSecretaryCommand 결과와 글자까지 같다). 원본 역할과의 모델 대조는 이것으로 한다.
// - command: 실제로 띄울 명령. 비서 자리가 비었거나 적용하지 못했으면 base와 같다.
// - settings: secretaryCommandFromSettings의 결과(extra·applied·skipped·notice). 비서가 아니면 null.
// - checkpoint: 설정값으로 값이 바뀌었을 때만, 체크포인트에 남길 명령(인라인 화면 옵션 앞).
export function savedSecretaryLaunch(home, context, command) {
  if (context.role !== '비서') return {command, base: command, settings: null, checkpoint: null};
  const plain = savedSecretaryBase(home, context, command);
  if (plain === TABLE_ROLE_PATH) return {command, base: command, settings: null, checkpoint: null};
  // 체크포인트가 이 세대 것이 아니면 로티가 준 명령이 바탕이다(이미 인라인 화면 옵션이 있을 수 있어 다시 붙이지 않는다).
  const base = plain === null ? command : withInlineScreen(plain);
  const settings = secretaryCommandFromSettings({home, command: plain ?? command});
  if (!settings.applied?.changed) return {command: base, base, settings, checkpoint: null};
  return {command: plain === null ? settings.command : withInlineScreen(settings.command), base, settings,
    checkpoint: plain === null ? null : settings.command};
}

export const savedSecretaryCommand = (home, context, command) => savedSecretaryLaunch(home, context, command).command;

// An autostart may precede Rottie. Only a continuous exact-conversation lineage may attach.
export function resumedSecretaryStart(context, entries, command) {
  if (context.role !== '비서') return null;
  const events = withoutLateStops(entries.filter(e => e.session === context.session));
  const index = events.findIndex(e => e.kind === 'start' && startDigest(e) === context.startDigest);
  if (index < 0) return null;
  // 사슬은 세대를 띄운 start끼리 잇는다. 살아 있는 비서를 다시 친 기록은 같은 세대라 건너뛴다.
  const launchedAt = at => launchStart(events.slice(0, at + 1));
  let previous = launchedAt(index) ?? events[index], resumed = false;
  for (let at = index + 1; at < events.length; at++) {
    const event = events[at];
    if (event.kind === 'stop') { if (event.restart === true) continue; return null; }
    if (event.kind !== 'start' || launchedAt(at) === previous) continue;
    if (event.secretaryResumeSource !== startDigest(previous) || event.cwd !== context.cwd
      || event.role !== context.role) return null;
    previous = event; resumed = true;
  }
  if (!resumed) return null;
  const words = commandWords(command);
  if (!words) return null;
  if (executableName(words) === 'codex') {
    return words[1] === 'resume' && words[2] === previous.secretaryConversation ? previous : null;
  }
  // 표 길: 로티가 준 명령이 자동 재개된 세대와 같은 실행기이고, 그 세대가 이어 연 대화의 resume으로 읽혀야 한다.
  const asked = launchIdentityOf(command), running = tableIdentity(previous.cmd);
  const mode = conversationOf(command);
  if (!running || asked.harness !== running.harness || mode.conversationMode !== 'resume'
    || mode.conversationRef !== previous.secretaryConversation) return null;
  return previous;
}
