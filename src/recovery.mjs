// Rottie owns conversation references; Kadan owns role generations and tmux creation.
import {asCarryCells, assertAsRelaunchAllowed, isAsStart, settingsFallbackHint} from './start-as.mjs';
import {extraReviewerCarryCells} from './reviewer-launch.mjs';
import {readSettings} from './runner-settings.mjs';
import fs from 'node:fs';
import path from 'node:path';
import tty from 'node:tty';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {ledgerHome, readSystemLedger, readRecoveryLedger, appendLedger} from './ledger.mjs';
import {assertWritable, storageMode} from './storage.mjs';
import {tmuxFloor, tmux, buildRottieCreateArgv, parseRottieCreateResult} from './floor-tmux.mjs';
import {currentRottieWindow} from './restore.mjs';
import {buildStartLedgerEntry} from './cli-start-support.mjs';
import {commandWords, launchIdentityOf} from './ai-identity.mjs';
import {reportRecovery} from './recovery-report.mjs';
import {recoveryLaunch} from './recovery-launch.mjs';
import {resumedSecretaryStart, withRecoveryLock, advanceSecretaryCheckpoint,
  liveSecretaryConversation, savedSecretaryLaunch} from './secretary-resume.mjs';
import {conversationLookup} from './commands/restart.mjs';
import {launchStart, launchStartOf} from './role-conversation.mjs';
import {withoutLateStops} from './lifecycle-tail.mjs';
import {secretarySettingsLine} from './secretary-settings.mjs';
import {replaceModelOptions} from './codex-option-merge.mjs';
import {secretaryAutoRestoreGuard} from './agy-login.mjs';
import {readReviveState} from './revive.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const quote = value => `'${String(value).replace(/'/g, "'\\''")}'`;
// 조회 실패의 종류(recovery inspect의 error.kind). refused면 Rottie가 저장한 역할 정보를 지우므로
// 카단이 판단해서 거절한 지점에만 직접 붙인다. 붙이지 않은 실패와 모르는 예외는 모두 unavailable이다.
const fail = (message, kind) => { throw Object.assign(new Error(message), kind ? {recoveryKind: kind} : {}); };
const REFUSED = 'refused', INVALID = 'invalid', UNAVAILABLE = 'unavailable';
const KINDS = [REFUSED, UNAVAILABLE, INVALID];
export const recoveryErrorKind = error => KINDS.includes(error?.recoveryKind) ? error.recoveryKind : UNAVAILABLE;
const absolute = value => typeof value === 'string' && path.isAbsolute(value);

// last: 마지막 start 기록. 세대 대조(지문·pane PID·stop 경계)는 이것으로 한다.
// start: 그 세대를 실제로 띄운 start. 명령·작업 폴더·프로필 같은 시작 속성은 여기서 읽는다. 살아 있는 역할에 kadan start를 다시 치면
// 명령이 없고 작업 폴더가 다른 기록이 마지막에 붙는다. 띄운 기록이 없는 세대는 둘이 같다(옛 세대에서 빌리지 않는다).
function latest(entries, session) {
  const events = withoutLateStops(entries.filter(e => e.session === session));
  const startIndex = events.findLastIndex(e => e.kind === 'start');
  if (startIndex < 0) fail('카단 역할 시작 기록이 없습니다.', REFUSED);
  if (events.slice(startIndex + 1).some(e => e.kind === 'stop')) {
    fail('직접 종료한 카단 역할은 복원하지 않습니다.', REFUSED);
  }
  const last = events[startIndex], start = launchStart(events) ?? last;
  if ((last.floor && last.floor !== 'tmux') || !last.panePid || !absolute(start.cwd)) {
    fail('tmux 역할 시작 기록이 불완전합니다.', REFUSED);
  }
  return {last, start};
}

// Follow only the exact prior generation of this same role. Early recovery versions
// omitted --effort from the new start; the original start still owns that option.
// 원본 세대는 시작 지문(recoverySource)으로 찾는다. 탭 ID(restoredFrom)는 로티가 탭을 바꾸면 원장에 없는
// 값일 수 있어, 지문 칸이 없는 옛 기록에서만 쓴다. 지문 칸이 있는데 그 기록이 없으면 탭 ID로 내려가지 않는다.
function effortOf(start, entries, seen = new Set()) {
  if (seen.has(start) || seen.size >= 16) fail('추론 강도 복원 기록이 순환합니다.', REFUSED);
  seen.add(start);
  const words = commandWords(start.cmd);
  if (!words) return undefined;
  const executable = words.find(word => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word))?.split('/').pop();
  if (!['claude', 'kadan-claude'].includes(executable)) return undefined;
  let effort;
  for (let i = 1; i < words.length; i++) {
    if (words[i] === '--') break;
    if (words[i] === '--effort') effort = words[++i];
    else if (words[i].startsWith('--effort=')) effort = words[i].slice(9);
    else continue;
    if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) {
      fail('저장된 Claude 추론 강도를 확인하지 못했습니다.', REFUSED);
    }
  }
  if (effort) return effort;
  // 칸이 있는지로 가른다: 빈 문자열·null도 "있는 칸"이라 탭 ID로 내려가지 않는다(맞는 지문이 없어 거절된다).
  const hasSource = start.recoverySource !== undefined;
  if (!hasSource && !start.restoredFrom) return undefined;
  const sameRole = entries.filter(e => e.kind === 'start' && e.session === start.session && e.role === start.role);
  const found = hasSource
    ? sameRole.filter(e => digest(e) === start.recoverySource)
    : sameRole.filter(e => e.rottieTerminalId === start.restoredFrom);
  // 가리킨 기록이 다시 친 start일 수 있다. 강도와 작업 폴더는 그 세대를 띄운 start의 것이다.
  const previous = [...new Set(found.map(e => launchStartOf(entries, e) ?? e))].filter(e => e.cwd === start.cwd);
  if (previous.length !== 1) fail('추론 강도의 원본 역할 기록을 확인하지 못했습니다.', REFUSED);
  return effortOf(previous[0], entries, seen);
}

// codex 명령의 추론 강도(`-c`/`--config`의 model_reasoning_effort). 읽는 규칙은 codex-option-merge.mjs와 같다(`--` 앞까지, 따옴표를 벗김).
// 없거나 두 번 적혔으면 undefined다(거절하지 않는다). 복원 명령을 대조할 때만 쓰고 조회 응답에는 싣지 않는다:
// Rottie는 claude가 아닌 역할의 복원 정보에 effort 칸이 있으면 복원을 거절한다(Rottie terminal_sidebar_service/startup.rs plan_command).
function codexEffortOf(cmd) {
  const words = commandWords(cmd) ?? [];
  const at = words.findIndex(word => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word));
  if (!['codex', 'kadan-codex'].includes(words[at]?.split('/').pop())) return undefined;
  return replaceModelOptions(words.slice(at + 1), {model: null})?.previous.effort ?? undefined;
}
const CODEX_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const knownCodexEffort = cmd => {
  const effort = codexEffortOf(cmd);
  return CODEX_EFFORTS.includes(effort) ? effort : undefined;
};

function assertSocketPath(socketPath) {
  const socket = process.env.KADAN_SOCKET || process.env.KADAN_LITE_SOCKET || 'kadan';
  const root = process.env.TMUX_TMPDIR || '/tmp';
  const expected = path.join(fs.realpathSync(root), `tmux-${process.getuid()}`, socket);
  if (socketPath && path.resolve(socketPath) !== expected) fail('카단 tmux 서버 경로가 다릅니다.', INVALID);
  return {socket, tmuxTmpdir: fs.realpathSync(root)};
}

function socketContext(socketPath, home) {
  const {socket, tmuxTmpdir} = assertSocketPath(socketPath);
  return {home: fs.realpathSync(home), socket, tmuxTmpdir};
}

// tmux 서버가 막 꺼지는 순간의 답이다. 서버가 있었다는 뜻일 뿐 지금 없다는 확정이 아니라서 없음으로 읽지 않고, 짧게 한 번만 다시 묻는다
// (senior-session.mjs listSeniorSessions와 같은 이유). 두 번째 답은 평소 규칙으로 읽는다: 또 이 답이면 조회 실패다.
const SERVER_EXITING = 'server exited unexpectedly';
const EXITING_RETRY_MS = 50;
const sleepMs = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function askPanes(run, args, pause) {
  const result = run(args);
  if (result.status === 0 || (result.stderr || '').trim() !== SERVER_EXITING) return result;
  pause(EXITING_RETRY_MS);
  return run(args);
}

function livePane(session, run = tmux, pause = sleepMs) {
  // -N prevents a read-only probe from starting a tmux server.
  const result = askPanes(run, ['-N', 'list-panes', '-s', '-t', `=${session}:`,
    '-F', '#{pane_pid}\t#{pane_dead}\t#{session_created}'], pause);
  if (result.status !== 0) {
    if (/can't find session|can't find window|no server running|No such file or directory/.test(result.stderr || '')) {
      return null;
    }
    fail(`카단 tmux 조회 실패: ${(result.stderr || result.error?.message || '').trim()}`);
  }
  return onePane(result.stdout.trim().split('\n'));
}

function onePane(lines) {
  // 지금 화면 상태일 뿐이라(pane을 닫으면 달라진다) 거절로 답하지 않는다: 종류는 unavailable이다.
  if (lines.length !== 1) fail('여러 pane의 카단 역할은 자동 복원하지 않습니다.');
  const [pid, dead, created] = lines[0].split('\t');
  if (!/^\d+$/.test(pid) || !['0', '1'].includes(dead) || !/^\d+$/.test(created)) {
    fail('카단 pane 정보를 확인하지 못했습니다.');
  }
  return {pid, dead: dead === '1', created};
}

// 묶음 조회용: 서버의 모든 pane을 읽기 전용 목록 조회 한 번으로 읽어 세션별로 답한다. 실패도 한 번만 겪는다
// (항목마다 tmux를 다시 부르지 않는다). 아무 항목도 pane 확인까지 가지 않으면 tmux를 부르지 않는다.
// 세션 이름을 마지막 칸에 둬서 이름에 탭이 있어도 앞 칸이 밀리지 않는다.
function sharedLivePane(run = tmux, pause = sleepMs) {
  let state;
  const load = () => {
    const result = askPanes(run, ['-N', 'list-panes', '-a',
      '-F', '#{pane_pid}\t#{pane_dead}\t#{session_created}\t#{session_name}'], pause);
    if (result.status !== 0) {
      if (/no server running|No such file or directory/.test(result.stderr || '')) return {panes: new Map()};
      return {error: `카단 tmux 조회 실패: ${(result.stderr || result.error?.message || '').trim()}`};
    }
    const panes = new Map();
    for (const line of result.stdout.split('\n').filter(Boolean)) {
      const [pid, dead, created, ...name] = line.split('\t');
      const session = name.join('\t');
      panes.set(session, [...(panes.get(session) || []), [pid, dead, created].join('\t')]);
    }
    return {panes};
  };
  return session => {
    if (!state) { try { state = load(); } catch (error) { state = {thrown: error}; } }
    if (state.thrown) throw state.thrown;
    if (state.error) fail(state.error);
    const lines = state.panes.get(session);
    return lines ? onePane(lines) : null;
  };
}

// 원장이 이 탭 ID를 지금 쓰는 로티 창으로 적어 둔 세션들. 탭 ID는 역할의 신분이 아니라 참고값이다.
function tabOwners(entries, terminalId) {
  const sessions = [...new Set(entries.filter(e => e.rottieTerminalId === terminalId).map(e => e.session))];
  return sessions.filter(session => currentRottieWindow(entries, session)?.rottieTerminalId === terminalId);
}

export function inspectRecovery(flags, deps = {}) {
  const home = deps.home || ledgerHome();
  const entries = deps.entries || readRecoveryLedger(home);
  const terminalId = flags.terminal;
  if (typeof terminalId !== 'string' || !terminalId) fail('원본 Rottie 탭 ID가 필요합니다.', INVALID);
  // 다른 카단 서버의 탭은 이 원장에 없다. 서버 경로를 먼저 대조해야 그 탭을 "교체됨"(거절)으로 답하지 않는다.
  if (flags['socket-path']) assertSocketPath(flags['socket-path']);
  // 역할의 신분은 tmux 쪽(세션·pane PID·작업 폴더·시작 기록)이다. 원장이 이 탭을 한 세션의 현재 창으로 알면 그 세션이고,
  // 어느 세션의 현재 창으로도 모르면(로티가 탭을 바꾸거나 다시 연 경우) 호출자가 세션과 pane PID를 함께 말했을 때만
  // 그 세션의 최신 시작 기록과 살아 있는 pane으로 확인한다. 세션 이름만으로는 통과시키지 않는다.
  const owners = tabOwners(entries, terminalId);
  const named = owners.length === 0 && typeof flags.session === 'string' && flags.session && flags['pane-pid'];
  if (owners.length !== 1) {
    // 원장 저장소가 아예 없는 홈(홈을 잘못 가리킨 호출)은 판단할 근거가 없다. 문구는 같고 종류만 unavailable이다.
    const judged = deps.entries || storageMode(home) !== 'none';
    if (!judged || !named) {
      fail('이 탭의 현재 카단 역할을 확인하지 못했습니다. 새 역할로 교체됐을 수 있습니다.', judged ? REFUSED : undefined);
    }
  }
  const session = named ? flags.session : owners[0];
  const {last, start} = latest(entries, session);
  if (session !== `kadan-${start.role}` || (flags.session && flags.session !== session)) {
    fail('카단 역할 주소가 다릅니다.', REFUSED);
  }
  if (flags.cwd && flags.cwd !== start.cwd) fail('카단 역할 작업 폴더가 다릅니다.', REFUSED);
  if (flags['pane-pid'] && String(flags['pane-pid']) !== String(start.panePid)) {
    fail('카단 역할의 pane PID가 다릅니다.', REFUSED);
  }
  const server = socketContext(flags['socket-path'], home);
  const pane = (deps.livePane || (name => livePane(name, deps.tmux, deps.pause)))(session);
  const launch = launchIdentityOf(start.cmd);
  const effort = effortOf(start, entries);
  if (flags['pane-pid']) {
    // pane을 못 찾았거나(tmux 서버·세션 없음) 죽어 있으면 지금 상태일 뿐이라 unavailable이다. tmux 서버가 통째로
    // 사라진 때가 바로 Rottie에 저장된 역할 정보가 필요한 때다. 살아 있는 pane의 PID가 다를 때만 확정된 거절이다.
    const observed = '관찰한 카단 pane과 시작 기록이 다릅니다.';
    if (!pane || pane.dead) fail(observed);
    if (pane.pid !== String(start.panePid)) fail(observed, REFUSED);
  }
  return {
    version: 1, ...server, role: start.role, session, cwd: start.cwd, terminalId,
    startDigest: digest(last), panePid: String(start.panePid),
    ...(launch.ok ? {model: launch.model} : {}),
    ...(effort ? {effort} : {}),
    sessionCreated: pane && !pane.dead && pane.pid === String(start.panePid) ? pane.created : null,
  };
}

// 복원 정보의 지문(마지막 start 기록)이 가리키는 세대를 띄운 start. 그 지문의 기록이 없으면 undefined.
function contextLaunch(context, entries) {
  const record = entries.find(e => e.kind === 'start' && e.session === context.session && digest(e) === context.startDigest);
  return record && (launchStartOf(entries, record) ?? record);
}

// 돌려주는 값은 지금 세대를 띄운 start다. 같은 세대인지는 마지막 start 기록의 지문으로 본다.
function validateContext(context, home, entries, command) {
  if (!context || context.version !== 1 || !absolute(context.home) || !absolute(context.tmuxTmpdir)) {
    fail('카단 복원 정보 형식이 잘못됐습니다.');
  }
  const server = socketContext(null, home);
  if (context.home !== server.home || context.socket !== server.socket || context.tmuxTmpdir !== server.tmuxTmpdir) {
    fail('카단 복원 저장소 또는 서버가 다릅니다.');
  }
  if (typeof context.terminalId !== 'string' || !context.terminalId) fail('카단 복원 정보 형식이 잘못됐습니다.');
  const {last, start} = latest(entries, context.session);
  const resumed = resumedSecretaryStart(context, entries, command);
  // 같은 세대인지는 시작 지문·역할·작업 폴더·세션으로 본다. 탭 ID는 참고값이라 원장의 현재 창과 달라도 된다.
  // 두 가지만 탭 ID를 본다: (1) 원장이 그 탭을 다른 세션의 현재 창으로 적어 뒀으면 거절한다.
  // (2) 자동 재개된 비서(resumed)는 시작 지문이 이미 달라 탭 대조가 남은 근거다: 재개가 새 탭을 열었으면
  // 로티가 든 옛 탭의 복원을 받지 않는다(비서 탭이 둘이 되지 않게).
  const elsewhere = tabOwners(entries, context.terminalId).some(session => session !== context.session);
  const movedSecretary = resumed
    && currentRottieWindow(entries, context.session)?.rottieTerminalId !== context.terminalId;
  if ((!resumed && digest(last) !== context.startDigest) || start.role !== context.role || start.cwd !== context.cwd
    || elsewhere || movedSecretary) {
    fail('카단 역할이 교체되거나 연결 정보가 바뀌었습니다. 옛 역할은 복원하지 않습니다.');
  }
  const original = resumed ? contextLaunch(context, entries) : start;
  const originalIdentity = launchIdentityOf(original.cmd);
  if ((originalIdentity.ok ? originalIdentity.model : undefined) !== context.model) {
    fail('카단 역할의 원본 모델 정보가 다릅니다.');
  }
  if (context.effort !== undefined && context.effort !== effortOf(start, entries)) {
    fail('카단 역할의 원본 추론 강도가 다릅니다.');
  }
  return start;
}

// 요청 기록을 배타적으로 한 번만 남긴다(디스크까지 쓴다). 이미 있으면 message와 그 파일 경로로 실패한다.
// 경로는 사실로만 붙인다. 이 문구는 비서 우편으로도 가므로 "옮기라"는 지시는 넣지 않는다(절차는 docs/recovery.md).
function claimOnce(file, body, message) {
  let fd;
  try { fd = fs.openSync(file, 'wx', 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') fail(`${message} 요청 기록: ${file}`);
    throw error;
  }
  try { fs.writeFileSync(fd, JSON.stringify(body)); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
}

export function restoreRecovery(flags, deps = {}) {
  const home = deps.home || ledgerHome();
  const context = JSON.parse(flags.context || 'null');
  if (!context?.session) fail('카단 복원 역할 주소가 필요합니다.');
  return withRecoveryLock(home, context.session, () => restoreLocked(flags, deps));
}

// 비서를 새로 띄우기 전에만 본다(살아 있는 비서에 탭을 다시 잇는 길은 아니다). 로티 탭 복원도 사람이 화면을 보고 있다는 보장이 없어
// `kadan up --auto`와 같은 기준으로 막는다: 자동 되살리기가 보류(held)해 둔 비서, 로그인됨이 확인되지 않은 agy 비서.
// 읽기만 한다. 보류 표시를 쓰거나 알림을 보내지 않고, 요청 기록을 남기기 전이라 이유가 풀리면 같은 요청을 다시 할 수 있다.
function assertSecretaryLaunch({home, command, deps}) {
  const harness = launchIdentityOf(command).harness ?? null;
  const revive = readReviveState(home);
  if (revive.targets.비서?.state === 'held') {
    fail('비서 자동 복원이 보류된 상태라 비서를 띄우지 않았습니다. 보류된 이유(예: agy 로그인)를 확인한 뒤 터미널에서: kadan up');
  }
  if (revive.corrupt && harness === 'agy') {
    fail('자동 되살리기 상태 파일(revive-state.json)이 깨져 비서가 보류 상태인지 알 수 없습니다. '
      + '비서를 띄우지 않았습니다. agy 로그인을 확인한 뒤 터미널에서: kadan up');
  }
  const guard = deps.beforeLaunch || (input => secretaryAutoRestoreGuard(input, {loginState: deps.loginState}));
  const verdict = guard({harness, command});
  if (verdict?.ok === false) fail(verdict.message ?? '비서 자동 복원을 보류합니다. 확인한 뒤 터미널에서: kadan up');
}

function restoreLocked(flags, deps) {
  const home = deps.home || ledgerHome();
  const context = JSON.parse(flags.context || 'null');
  // Rottie uses exec for standalone PTYs. The stored Kadan command starts at the executable
  // so existing AI identity/card checks continue to recognize the restored role.
  const requested = typeof flags.command === 'string' ? flags.command.replace(/^exec /, '') : flags.command;
  const bin = flags['rottie-bin'];
  if (typeof requested !== 'string' || !requested.trim() || !absolute(bin)) {
    fail('정확한 대화 복원 명령과 Rottie 실행 파일이 필요합니다.');
  }
  assertWritable(home);
  const read = deps.read || (() => readSystemLedger(home));
  const entries = read();
  const start = validateContext(context, home, entries, requested);
  // 비서는 저장된 체크포인트의 옵션으로 채우고, 실행 모델 설정에 비서 자리가 있으면 모델·강도 값을 그 값으로 바꾼다.
  // saved.base는 설정값을 입히기 전 명령이고 command는 실제로 띄울 명령이다. 비서가 아니면 둘 다 받은 명령 그대로다.
  // 체크포인트는 지금 세대를 띄운 start(start)의 지문으로 적혀 있다. 복원 정보의 지문은 다시 친 기록이거나, 로티보다 먼저
  // 자동 재개된 경우 그 앞 세대의 것이라 쓰지 않는다. 읽을 때와 새 세대로 넘길 때 같은 지문을 쓴다.
  const generation = digest(start);
  const saved = savedSecretaryLaunch(home, {...context, startDigest: generation}, requested);
  const command = saved.command;
  const autostart = resumedSecretaryStart(context, entries, command);
  const resumedIdentity = launchIdentityOf(command);
  const originalIdentity = launchIdentityOf(start.cmd);
  // 원본 역할과의 대조는 설정값을 입히기 전 명령(saved.base)으로 한다. 설정값으로 모델을 바꾼 경우에도 이 검사는 그대로 돈다.
  const baseIdentity = saved.base === command ? resumedIdentity : launchIdentityOf(saved.base);
  if (!autostart && originalIdentity.ok && (!baseIdentity.ok || baseIdentity.harness !== originalIdentity.harness
    || baseIdentity.model !== originalIdentity.model)) {
    fail('복원 명령의 실행기 또는 모델이 원본 역할과 다릅니다.');
  }
  // 모델이 원본과 달라도 되는 것은 실행 모델 설정의 비서 자리 값으로 바꾼 경우뿐이다. 그때는 실행기가 같고
  // 모델이 그 설정값으로 읽혀야 한다(근거는 새 start의 modelFromSettings·settingsRevision·runnerChoice 칸에 남는다).
  if (saved.base !== command && (!saved.settings?.applied || !resumedIdentity.ok
    || resumedIdentity.harness !== baseIdentity.harness || resumedIdentity.model !== saved.settings.applied.model)) {
    fail('실행 모델 설정을 입힌 복원 명령이 설정값과 다릅니다.');
  }
  const effort = effortOf(start, entries);
  if (effort && effortOf({cmd: command}, []) !== effort) {
    fail('복원 명령의 추론 강도가 원본 역할과 다릅니다.');
  }
  // codex 비서는 양쪽에서 아는 강도를 읽었을 때만 대조한다(다른 codex 역할은 명령에 적힌 강도를 그대로 쓴다). Rottie는 codex 강도를
  // 명령에 싣지 않는 것이 평소 꼴이고, 그때는 원본 값을 잇는다(recovery-launch.mjs). 모델처럼 설정값을 입히기 전 명령(saved.base)으로
  // 대조하고, 입힌 명령은 그 설정값과 대조한다. 설정값은 codex 모델 목록에서 온 것이라 아는 강도 목록으로 거르지 않는다.
  if (context.role === '비서') {
    const original = knownCodexEffort(start.cmd), asked = knownCodexEffort(saved.base);
    if (original && asked && asked !== original) fail('복원 명령의 추론 강도가 원본 역할과 다릅니다.');
  }
  const slotEffort = saved.base === command ? null : saved.settings?.applied?.effort;
  if (slotEffort && resumedIdentity.harness === 'codex' && codexEffortOf(command) !== slotEffort) {
    fail('실행 모델 설정을 입힌 복원 명령이 설정값과 다릅니다.');
  }
  if (!fs.statSync(context.cwd).isDirectory()) fail('카단 작업 폴더를 찾을 수 없습니다.');
  const paneOf = deps.livePane || (name => livePane(name, deps.tmux, deps.pause));
  const pane = paneOf(context.session);
  // 직접 지정(--as) 세션을 새로 띄워 복원할 때는 그 값을 지금 설정으로 다시 검사한다(차단·목록). 막힌 모델로는 복원하지 않는다.
  // --as가 아닌 세션은 설정을 읽지 않는다(지금 그대로).
  if (!pane && isAsStart(start)) {
    let settings = null;
    try { settings = readSettings(home); } catch { /* 못 읽으면 아래에서 거절한다 */ }
    try {
      assertAsRelaunchAllowed(settings, start, () => settingsFallbackHint(settings, start,
        `막힌 모델로는 복원하지 않습니다. kadan start ${context.role} --profile ${start.roleProfile ?? '<프로필>'}로 설정값으로 새로 띄우세요`));
    } catch (error) { fail(error.message); }
  }
  // 자동 재개된 비서가 실제로 연 대화: codex는 rollout 파일, 그 밖의 실행기는 실행기 표의 대화 찾기로 읽는다.
  if (autostart && pane && (deps.secretaryConversation || (pid =>
    liveSecretaryConversation({home, start, panePid: pid, lookup: conversationLookup()})))(pane.pid) !== start.secretaryConversation) {
    fail('자동 복원된 비서의 실제 대화가 다릅니다. 새 비서를 만들지 않습니다.');
  }
  if (pane && (pane.dead || (autostart
    ? pane.pid !== String(start.panePid)
    : flags['allow-reuse'] !== 'true' || pane.pid !== context.panePid
      || pane.created !== context.sessionCreated))) {
    fail('같은 이름의 카단 역할이 이미 있습니다. 새 역할이나 빈 pane에 옛 대화를 넣지 않습니다.');
  }
  if (!pane && context.role === '비서') assertSecretaryLaunch({home, command, deps});
  // 새로 만들 세션의 실행 명령: 원본 세대가 쓰던 권한·프로필·설정 값과 Stop 훅을 잇는다. 위·아래의 검사는 모두
  // Rottie가 준 원래 명령(command)으로 하고, 이 문자열은 세션 만들기와 start 기록에만 쓴다. 살아 있는 pane을
  // 다시 잇는 경우에는 만들지 않는다. 요청 표시(claim)를 남기기 전에 계산한다(이 계산은 던지지 않는다).
  const warn = deps.warn || (message => console.error(message));
  const launch = pane ? null : recoveryLaunch({command, start, home, warn});
  // 비서 자리 값을 적용하지 못했으면 저장된 명령 그대로 연다. 새로 띄울 때만 이유를 한 줄 알린다(막지 않는다).
  const settingsLine = pane ? null : secretarySettingsLine(saved.settings);
  if (settingsLine) warn(settingsLine);
  const dir = path.join(home, 'recovery');
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  const claim = path.join(dir, `${digest(context)}.json`);
  const alreadyAsked = '이 역할 복원을 이미 요청했습니다. 새 탭을 먼저 확인하세요.';
  // 살아 있는 pane을 다시 잇는 길: 복원 정보(탭 ID 포함)마다 한 번이다.
  // 새 세션을 만드는 길: 탭별 기록은 끝난 뒤 영수증으로만 쓰고, 여기서는 이미 남아 있는지만 본다. 막는 것은 아래 세대 기록
  // 하나라서, 실패를 확인한 사람이 그 파일 하나만 옮기면 같은 요청이 다시 돈다(막힌 요청이 파일을 더 쌓지도 않는다).
  if (pane) claimOnce(claim, {state: 'claimed', context}, alreadyAsked);
  else if (fs.existsSync(claim)) fail(`${alreadyAsked} 요청 기록: ${claim}`);
  // Recheck right before acting. A concurrent new-session also fails atomically on name collision.
  validateContext(context, home, read(), command);
  // 새 세션을 만드는 복원은 시작 세대(세션·시작 지문)마다 한 번뿐이다. 탭 ID가 신분 기준이 아니어서 같은 세대를 다른 탭 ID로
  // 요청할 수 있으므로 키에 탭 ID를 넣지 않는다. 세션을 만들기 직전에 남긴다: 이 기록이 있으면 세션이 만들어졌을 수 있다는
  // 뜻이고(만들기가 던져도 세션이 생긴 뒤일 수 있다), 그 뒤로는 pane이 사라져도 어느 탭의 요청으로도 다시 띄우지 않는다.
  if (!pane) {
    claimOnce(path.join(dir, `generation-${digest([context.session, context.startDigest])}.json`),
      {state: 'claimed', context}, '이 역할 세대의 복원을 이미 요청했습니다. 역할과 탭을 먼저 확인하세요.');
  }
  const evidence = pane ? {panePid: pane.pid} : (deps.create || tmuxFloor.create)({
    session: context.session, role: context.role, cwd: context.cwd, cmd: launch.launch,
    // 세션 환경(KADAN_ROLE_PROFILE)은 만들 때 정해진다. 기록에만 적으면 복원한 자유 세션(solo)의 Stop 훅이 프로필을 모른다.
    ...(start.roleProfile ? {roleProfile: start.roleProfile} : {}),
  });
  const attachedPane = paneOf(context.session);
  if (!attachedPane || attachedPane.dead || attachedPane.pid !== String(evidence.panePid)
    || (pane && attachedPane.created !== pane.created)) {
    fail('카단 pane이 연결 전에 바뀌었습니다. 자동 재시도하지 않습니다.');
  }
  validateContext(context, home, read(), command);
  const recordStart = terminalId => (deps.record || (entry => appendLedger(entry, home)))({
    ...buildStartLedgerEntry({floorName: 'tmux', role: context.role, session: context.session,
      evidence, window: terminalId ? 'rottie' : 'hidden', rottieTerminalId: terminalId,
      cmd: launch.launch, cwd: context.cwd}),
    ...launch.extra,
    ...(saved.settings?.extra ?? {}),
    ...(start.roleProfile ? {roleProfile: start.roleProfile} : {}),
    // 어려운 일 작업자 표시는 복원 대상 세대의 것을 그대로 잇는다(restart·reopen과 같다). 이 칸이 빠지면 발령 검사가
    // 이 세션을 보통 작업자 기본값과 대조해 "옛 세션"으로 거절한다. 실행 명령의 모델·강도는 바꾸지 않는다.
    ...(start.difficulty ? {difficulty: start.difficulty} : {}),
    // 프리셋 출처 칸도 restart·reopen처럼 잇는다. 빠지면 발령 검사가 활성 프리셋 값과 대조해 "옛 세션"으로 거절한다.
    // 실행 모델 설정 값을 입힌 복원(비서)은 위 settings.extra가 새 출처라 옛 칸을 잇지 않는다.
    ...(start.presetSource && !saved.settings?.applied ? {
      presetSource: start.presetSource,
      ...(start.settingsPreset ? {settingsPreset: start.settingsPreset} : {}),
      ...(start.presetWorkKey ? {presetWorkKey: start.presetWorkKey} : {}),
    } : {}),
    // `--as`(직접 지정)로 뜬 세션은 직접 지정 표시·검수 대상·프리셋 출처 칸을 잇는다(start-as.mjs). 복원한 명령의 실행기·모델이
    // 직접 지정 값과 같을 때만이다. 이 칸이 빠지면 복원 뒤 발령이 프리셋 값과 대조돼 "옛 세션"으로 거절된다.
    ...asCarryCells(start, resumedIdentity),
    // 추가 검수자 목록에서 뜬 검수자: 같은 모델로 복원할 때 목록 번호·검수 대상을 잇는다(reviewer-launch.mjs).
    ...extraReviewerCarryCells(start, resumedIdentity),
    ...(resumedIdentity.ok ? {
      harness: resumedIdentity.harness, model: resumedIdentity.model,
    } : {}),
    by: start.by || '사람', restoredFrom: context.terminalId, recoverySource: context.startDigest,
  });
  const socketPath = path.join(context.tmuxTmpdir, `tmux-${process.getuid()}`, context.socket);
  const argv = buildRottieCreateArgv({role: context.role, session: context.session, cwd: context.cwd,
    panePid: evidence.panePid, command: `tmux -u -S ${quote(socketPath)} attach -t ${quote(`=${context.session}`)}`,
    idempotencyKey: `kadan-recovery-${digest(context)}`});
  const result = (deps.spawn || spawnSync)(bin, argv, {encoding: 'utf8', timeout: 15000});
  const terminal = parseRottieCreateResult(result.stdout || '');
  if (result.status !== 0 || !terminal.ok) {
    if (!pane) recordStart(undefined);
    fail('역할은 시작됐을 수 있으나 Rottie 탭 연결을 확인하지 못했습니다. 자동 재시도하지 않습니다.');
  }
  if (!pane) {
    recordStart(terminal.id);
    advanceSecretaryCheckpoint(home, generation, latest(read(), context.session).start, command, saved.checkpoint);
  }
  (deps.record || (entry => appendLedger(entry, home)))({kind: 'window', role: context.role,
    session: context.session, panePid: evidence.panePid, rottieTerminalId: terminal.id,
    restoredFrom: context.terminalId, by: '사람'});
  const refreshed = inspectRecovery({terminal: terminal.id, session: context.session, cwd: context.cwd}, {
    ...deps, home, entries: read(),
  });
  const receipt = {role: context.role, session: context.session, terminalId: terminal.id, context: refreshed};
  fs.writeFileSync(claim, JSON.stringify({state: 'completed', result: receipt}), {mode: 0o600});
  return receipt;
}

const ITEM_FIELDS = {session: 'session', cwd: 'cwd', panePid: 'pane-pid', socketPath: 'socket-path'};
const BATCH_LIMIT = 32;
const batchFail = (message, code) => { throw Object.assign(new Error(message), {batchCode: code}); };
const itemError = error => ({message: error.message, kind: recoveryErrorKind(error)});

// 묶음 항목 하나를 단건 조회의 인자 꼴로 바꾼다. 빈 칸(null·없음)은 주지 않은 것이다.
function itemFlags(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) fail('조회 항목이 객체가 아닙니다.', INVALID);
  const flags = {terminal: item.terminal};
  for (const [key, flag] of Object.entries(ITEM_FIELDS)) {
    const value = item[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') fail(`조회 항목의 ${key} 칸은 문자열이어야 합니다.`, INVALID);
    flags[flag] = value;
  }
  return flags;
}

// 탭 여러 개를 한 번에 묻는다. 원장은 한 번(같은 스냅샷), 살아 있는 pane 목록도 한 번만 읽고
// 항목마다 단건과 같은 inspectRecovery를 거친다. 항목 실패는 그 항목의 error로만 남고 명령은 성공이다.
export function inspectRecoveryBatch(input, deps = {}) {
  if (!input || typeof input !== 'object' || input.schemaVersion !== 1 || !Array.isArray(input.items)) {
    batchFail('묶음 조회 입력은 {"schemaVersion":1,"items":[…]} 모양이어야 합니다.', 'batch-invalid');
  }
  if (input.items.length > BATCH_LIMIT) {
    batchFail(`묶음 조회는 한 번에 ${BATCH_LIMIT}개까지입니다.`, 'batch-too-many');
  }
  const home = deps.home || ledgerHome();
  let entries = deps.entries;
  try {
    // 저장소가 없는 홈을 빈 원장으로 읽으면 모든 항목이 거절로 나가 Rottie가 저장한 역할 정보를 모두 지운다.
    if (!entries && storageMode(home) === 'none') fail('원장 저장소가 없습니다.');
    entries ??= readRecoveryLedger(home);
  } catch (error) { batchFail(`카단 원장을 읽지 못했습니다: ${error.message}`, 'store-unreadable'); }
  const shared = {...deps, home, entries, livePane: deps.livePane || sharedLivePane(deps.tmux, deps.pause)};
  return input.items.map(item => {
    const terminal = typeof item?.terminal === 'string' ? item.terminal : null;
    try { return {terminal, ok: true, result: inspectRecovery(itemFlags(item), shared)}; }
    catch (error) { return {terminal, ok: false, error: itemError(error)}; }
  });
}

// 표준 입력이 터미널이면 기다리지 않는다. 파이프면 부모가 닫을 때까지 끝까지 읽는다.
// process.stdin을 건드리지 않는다: 건드리면 파이프가 기다리지 않는 방식으로 바뀌어, 부모가 조금 늦게 쓰거나
// 늦게 닫을 때 읽기가 EAGAIN으로 실패한다(늦은 입력 시험이 이 경우를 고정한다).
function readBatchInput(read = () => (tty.isatty(0) ? '' : fs.readFileSync(0, 'utf8'))) {
  let text;
  try { text = read(); }
  catch (error) { batchFail(`묶음 조회 입력(표준 입력)을 읽지 못했습니다: ${error.message}`, 'batch-invalid'); }
  if (typeof text !== 'string' || !text.trim()) batchFail('묶음 조회 입력(표준 입력 JSON)이 없습니다.', 'batch-invalid');
  try { return JSON.parse(text); }
  catch { return batchFail('묶음 조회 입력이 JSON이 아닙니다.', 'batch-invalid'); }
}

// 묶음의 전체 실패에는 code가 꼭 있다. Rottie는 code 없는 ok:false를 옛 카단으로 보고 단건으로 내려간다.
export function recoveryBatchOutput(io = {}) {
  try {
    if (process.env.KADAN_FLOOR && process.env.KADAN_FLOOR !== 'tmux') {
      batchFail('역할 복원은 tmux에서만 지원합니다.', 'not-tmux');
    }
    const results = inspectRecoveryBatch(readBatchInput(io.read), io.deps);
    return {exitCode: 0, body: {schemaVersion: 1, ok: true, results}};
  } catch (error) {
    return {exitCode: 1, body: {schemaVersion: 1, ok: false,
      error: {message: error.message, code: error.batchCode || 'internal'}}};
  }
}

const USAGE = '사용법: kadan recovery inspect|restore|report (로티가 부르는 JSON 명령. 옵션은 docs/recovery.md)';

export function recoveryCommand(argv, flags = {}) {
  if (flags.help) return console.log(USAGE);
  if (argv[0] === 'inspect' && flags.batch !== undefined) {
    const output = recoveryBatchOutput();
    console.log(JSON.stringify(output.body));
    if (output.exitCode) process.exitCode = output.exitCode;
    return;
  }
  try {
    if (argv[0] !== 'report' && process.env.KADAN_FLOOR && process.env.KADAN_FLOOR !== 'tmux') fail('역할 복원은 tmux에서만 지원합니다.');
    const result = argv[0] === 'inspect' ? inspectRecovery(flags)
      : argv[0] === 'restore' ? restoreRecovery(flags)
      : argv[0] === 'report' ? reportRecovery(flags) : fail('recovery inspect|restore|report가 필요합니다.');
    console.log(JSON.stringify({schemaVersion: 1, ok: true, result}));
  } catch (error) {
    // 실패 종류는 조회(inspect)에만 붙인다. restore·report 출력은 그대로다.
    const kind = argv[0] === 'inspect' ? {kind: recoveryErrorKind(error)} : {};
    console.log(JSON.stringify({schemaVersion: 1, ok: false, error: {message: error.message, ...kind}}));
    process.exitCode = 1;
  }
}
