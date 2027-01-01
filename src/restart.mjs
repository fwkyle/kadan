// Why: 실행기를 업데이트하거나 설정을 바꾼 뒤, 역할의 대화 기억은 그대로 두고 프로그램만 다시 띄운다(2026-10-14 [kyle]).
// 같은 이름·같은 대화(resume)·같은 작업 폴더·같은 모델 옵션이라 우편·책임 세대·관계표가 끊기지 않는다(docs/hierarchy.md).
//
// recovery.mjs(restoreRecovery)를 그대로 쓰지 않은 이유: 그 경로는 Rottie 탭 ID와 --rottie-bin을 전제로 한 "죽은 역할 복원"이라
// KADAN_WINDOW=none이나 살아 있는 pane의 의도적 재시작에는 쓸 수 없다. 대신 같은 조각(withRecoveryLock·launchIdentityOf·
// buildStartLedgerEntry/buildStopLedgerEntry·closeStartedWindow·startDigest)과 같은 "근거를 원장에 남기는" 규칙을 재사용한다.
//
// 순서가 안전의 전부다: 거절할 수 있는 모든 확인(대화 ID·저장 여부·명령 재조립·실행 중 보호)을 기존 세션을 끄기 *전에* 끝낸다.
import fs from 'node:fs';
import {startDigest, stopOfFor, withoutLateStops} from './lifecycle-tail.mjs';
import {withRecoveryLock, checkpointSecretary, resumeSecretary} from './secretary-resume.mjs';
import {launchIdentityOf, splitEnvPrefix} from './ai-identity.mjs';
import {conversationOf} from './conversation-ref.mjs';
import {runnerTemplate, rebuildResumeCommand, checkConversationSpec, swapModelSlots} from './runner-table.mjs';
import {PROFILE_ROLES, launchFor, launchForHard} from './runner-settings.mjs';
import {MACHINE_ROLES, hasMachine, settingsCells} from './runner-slots.mjs';
import {asCarryCells, assertAsRelaunchAllowed, isAsStart, settingsValueProblem} from './start-as.mjs';
import {extraReviewerCarryCells} from './reviewer-launch.mjs';
import {confirmPaneConversation, launchStart} from './role-conversation.mjs';
import {withInlineScreen} from './inline-screen.mjs';
import {checkAlternateScreen} from './alternate-screen.mjs';
import {withStopHook} from './stop-hook-settings.mjs';
import {buildStartLedgerEntry, buildStopLedgerEntry, workdirInsideHome, workdirInsideHomeMessage} from './cli-start-support.mjs';
import {sessionOwner, assertSessionOwner} from './session-ownership.mjs';
import {hasBackgroundMarker} from './watch-status-line.mjs';
import {dedupeResumeCommand} from './codex-option-merge.mjs';
import {isInPaneTree, readProcessTable} from './pane-tree.mjs';
import {secretaryAutoRestoreGuard} from './agy-login.mjs';
import {assignedPreset} from './watch-limit-fallback.mjs';
import {WorkStore} from './work-store.mjs';
import {CardStore} from './card-store.mjs';
import {secretaryCommandFromSettings, secretarySlotWhere, SECRETARY_SKIP_REASONS} from './secretary-settings.mjs';

const SECRETARY = '비서';
export const MODEL_FROM_SETTINGS = 'model-from-settings';
// 계정 전환 재시작에서 끄기 직전 재확인이 "상태가 바뀌었다"며 막았다는 표시. 실패가 아니라 건너뜀이다(claude-refresh가 읽는다).
export const STATE_CHANGED_CODE = 'KADAN_REFRESH_STATE_CHANGED';
const fail = message => { throw new Error(message); };

// zsh(맥 tmux의 기본 셸)는 따옴표 없는 낱말 맨 앞의 `=이름`과 앞붙임 환경 변수 값 맨 앞·콜론 뒤의 `=이름`을 명령 경로로 풀고,
// 없으면 명령 전체를 실행하지 않는다. 카단 낱말 해석기와 sh는 글자 그대로 읽어 다른 확인에 걸리지 않는다.
// 다시 만든 명령은 그 꼴을 이미 감싸므로(runner-table.mjs shellWord) 정상 경로에서는 걸리지 않는다. 남으면 끄기 전에 거절하는 마지막 안전망이다.
export function assertNoEqualsExpansion(command) {
  const {prefix, rest} = splitEnvPrefix(command);
  const bare = text => text.replace(/'[^']*'|"[^"]*"/g, "'");
  if (/(?:^|\s)=\S/.test(bare(rest)) || /(?:^|\s)\w+=(?:\S*:)?=\S/.test(bare(prefix))) {
    fail('마지막 시작 명령을 읽을 수 없다(셸 결합·주석·확장이 있다)');
  }
}

// 이 세션의 현재 세대 시작 기록. 마지막 start 뒤에 stop이 있으면(restart가 남긴 stop 제외) 이미 끝난 역할이다.
function currentStart(entries, session) {
  const events = withoutLateStops(entries.filter(e => e.session === session));
  const index = events.findLastIndex(e => e.kind === 'start');
  if (index < 0) fail(`${session}의 시작 기록이 없다`);
  if (events.slice(index + 1).some(e => e.kind === 'stop')) fail(`${session}은 이미 종료된 역할이다 — restart는 살아 있는 역할만 다시 띄운다`);
  return events[index];
}

function ensureReady({role, session, floor, entries, deps, expectPid}) {
  if (floor.name !== 'tmux') fail('restart는 tmux 바닥에서만 쓴다');
  if (!floor.alive(session)) fail(`세션 없음: ${session} — 죽은 역할은 restart가 아니라 start/recovery로 되살린다`);
  // 자기 자신인지는 KADAN_ROLE이 아니라 이 프로세스가 그 세션 안에서 도는지로 본다(환경변수는 앞에 붙여 바꿀 수 있다).
  const table = (deps.readTable ?? readProcessTable)();
  if (!table) fail('프로세스 목록을 읽지 못해 이 명령이 그 역할의 세션 안에서 도는지 확인할 수 없다 — 끄지 않았다. 잠시 뒤 다시 한다');
  if (isInPaneTree(floor.pid(session), {table}))
    fail('자기 자신은 restart할 수 없다 — 다른 역할이나 사람이 실행한다(끄는 순간 이 명령도 같이 끝난다)');
  const start = currentStart(entries, session);
  if ((start.floor && start.floor !== 'tmux') || !start.panePid) fail('tmux 역할 시작 기록이 불완전하다');
  // 화면(대시보드 '다시 띄우기')이 본 세대와 원장의 최신 시작을 대조한다. 그 사이 다시 띄워졌거나 멈췄으면
  // 두 번 재시작하지 않도록 거절한다(2026-10-15 [kyle] — 화면과 CLI가 같은 검사를 쓰게 --expect-pid로 둔다).
  if (expectPid != null && String(start.panePid) !== String(expectPid))
    fail(`화면이 본 세대와 다르다(받은 pane PID ${expectPid}, 최신 시작의 pane PID ${start.panePid}) — 이미 다시 띄웠거나 멈췄을 수 있다. 화면을 새로 읽고 다시 시도하라`);
  if (String(floor.pid(session)) !== String(start.panePid)) fail('지금 pane과 마지막 시작 기록의 PID가 다르다 — 다른 프로세스일 수 있어 중단한다');
  return start;
}

// 끝나지 않은 카드가 있어도 거절하지 않는다(2026-11-10 [kyle] "카드있을때 리스타트할수도있자나"). restart는 같은 대화·우편 세대·
// 카드 책임·감시 발령을 이어받아 카드가 끊기지 않는다. 대신 끄기 바로 앞에서 화면이 쉬는 중인지 확인한다(confirmBeforeStop).
// 목록은 원장 stop·start의 pendingTasks로 남기려고 돌려주기만 한다.
function guardRunning({role, entries, deps}) {
  return deps.pendingCards(entries, role);
}

// append-only 원장에서는 같은 PID·내용의 새 start도 역할 내 순번으로 구별한다.
function restartGeneration(entries, role) {
  let count = 0, start = null;
  for (const entry of withoutLateStops(entries)) {
    if (entry.role !== role) continue;
    if (entry.kind === 'start') { count++; start = entry; }
    if (entry.kind === 'stop') start = null;
  }
  return start ? {count, digest: startDigest(start), pid: String(start.panePid)} : null;
}

// 끄기 → stop 원장. restart:true·restartOf로 우편·책임 세대를 이어간다.
// 순서: 원장 다시 읽기 → 세대·PID·소유 검사 → 안전 지점 확인(confirm) → floor.stop.
// 원장 읽기는 원장 크기에 비례해 오래 걸릴 수 있어 확인 **앞**에 둔다(PR #360 검수 F1: 확인 뒤에 읽으면 그 사이 응답을 시작한 역할을 껐다).
// 확인과 floor.stop 사이에는 아무 단계도 두지 않는다. 남는 틈은 확인이 끝나고 floor.stop이 실제로 세션을 죽이기까지뿐이며 없앨 수 없다.
function stopForRestart({role, session, floor, entries, deps, generation, forced, pending = [], reason, refresh, confirm = null, conversation = {}}) {
  const latest = deps.read();
  const current = restartGeneration(latest, role);
  if (!generation || !current || current.count !== generation.count
      || current.digest !== generation.digest || current.pid !== generation.pid) {
    fail('대화를 확인한 뒤 역할 세대가 바뀌었습니다 — 새 상태를 확인하고 다시 시도하세요');
  }
  assertSessionOwner(sessionOwner(latest, session, role), floor.pid(session));
  const warning = confirm ? confirm() : null;
  floor.stop(session);
  const windowFields = deps.closeWindow(entries, session) ?? {};
  deps.record({...buildStopLedgerEntry({role, session}), ...stopOfFor(latest, session), restart: true, ...conversation, ...(reason ? {reason} : {}), ...(forced ? {forced: true, forcedTasks: forced} : {}),
    ...(!refresh && pending.length ? {pendingTasks: pending} : {}),
    ...(refresh ? {accountRefresh: true, pendingTasks: refresh.pending, ...(refresh.reasonNote ? {reasonNote: refresh.reasonNote} : {}), ...(refresh.accountSlot != null ? {accountSlot: refresh.accountSlot} : {})} : {}), ...windowFields});
  if (warning) deps.tell?.(warning);
  return windowFields;
}

// 백그라운드 작업 표시가 있을 때(KDN-TODO-814): 작업자·검수자는 끄지 않는다 — 돌던 시험·빌드가 끊기면 카드 일이 사라진다.
// 감독·슈퍼감독·비서 등 나머지는 막지 않고 경고 한 줄만 낸다. 이름이 아니라 띄운 start의 프로필로 가른다.
const BACKGROUND_BLOCKED = new Set(['worker', 'reviewer']);
const BACKGROUND_REFUSAL = '백그라운드 작업이 도는 중: 끝난 뒤 다시 하거나 --force로 끊어라';
const BACKGROUND_WARNING = '경고: 백그라운드 작업 표시가 있다 — 다시 켜면 그 작업은 끊긴다';

// 끄기 직전 안전 지점 확인. 모든 restart가 쓴다(--force만 건너뜀). 계정 전환 재시작은 기존 '건너뜀' 코드·문구를 그대로 쓴다.
// deps.beforeStop이 판정에 쓴 화면을 돌려주면 그 화면에서 백그라운드 표시도 본다(다시 읽지 않는다. 계정 전환은 보지 않는다).
// 돌려주는 값은 끈 뒤 알릴 경고 문구(없으면 null)다.
function confirmBeforeStop(session, deps, accountRefresh, profile) {
  if (typeof deps.beforeStop !== 'function') fail(`끄기 직전 재확인 장치(deps.beforeStop)가 없어 ${accountRefresh ? '계정 전환 ' : ''}재시작을 하지 않는다`);
  let screen;
  try { screen = deps.beforeStop(session); }
  catch (error) {
    if (!accountRefresh) fail(`응답 생성 중(또는 최근 사람 입력)이라 끄지 않았다 — 잠시 뒤 다시 하거나, 사람이 확인했으면 --force (확인 결과: ${error?.message ?? error})`);
    const stale = new Error(`건너뜀: 확인 뒤 상태 바뀜(${error?.message ?? error})`);
    stale.code = STATE_CHANGED_CODE;
    throw stale;
  }
  if (accountRefresh || !hasBackgroundMarker(screen)) return null;
  if (BACKGROUND_BLOCKED.has(profile)) fail(BACKGROUND_REFUSAL);
  return BACKGROUND_WARNING;
}

// 새 세션을 만든 뒤 start 기록이 실패했을 때. 시작 기록 없는 세션은 감시에 잡히지 않고 다음 start를 막으므로 닫는다.
// reopen.mjs와 같은 규칙이다: 이름만 보고 끄지 않고, 지금 pane PID가 방금 만든 것과 같을 때만 끈다. 다르거나 모르면 두고 알린다.
// tmux는 없는 세션의 PID를 물으면 빈 글자를 준다. 양의 정수가 아닌 값은 서로 같아도 '모름'이다.
export const knownPid = value => (/^[1-9]\d*$/.test(String(value)) ? String(value) : null);
function failUnrecorded({role, session, floor, evidence, error}) {
  const createdPid = knownPid(evidence.panePid ?? evidence.rottiePid);
  let currentPid = null, closed = false, outcome;
  try { currentPid = knownPid(floor.pid(session)); } catch { /* 모름으로 둔다 */ }
  if (!createdPid || !currentPid) {
    outcome = `방금 만든 ${session}인지 확인하지 못해 닫지 않았다(만든 pane PID ${createdPid ?? '모름'}, 지금 ${currentPid ?? '모름'})`;
  } else if (currentPid !== createdPid) {
    outcome = `${session}은 이번 호출이 만든 프로세스(pane PID ${createdPid})가 아니라서(지금 ${currentPid}) 닫지 않았다`;
  } else {
    try { floor.stop(session); closed = true; outcome = `방금 만든 ${session}을 닫았다`; }
    catch { outcome = `방금 만든 ${session}을 닫지 못했다`; }
  }
  fail(`기존 ${session}은 종료됐고 새 세션의 시작 기록 실패 — ${outcome}: ${error.message} — `
    + `${closed ? '' : `남은 세션을 직접 확인해 정리한 뒤(kadan read ${role}) `}다시 열기: kadan wake ${role}`);
}

export function restartRole({home, role, session, flags = {}, floor, settings, deps}) {
  // 비서는 resumeSecretary가 같은 잠금을 스스로 잡으므로 겹쳐 잡지 않는다.
  // 이유(--reason)는 stop·start 두 사건에 같은 값으로 남긴다. 세대 표시(--expect-pid)는 화면의 두 번 재시작 방지다.
  const given = typeof flags.reason === 'string' && flags.reason.trim() ? flags.reason.trim() : null;
  // 계정 전환 재시작이면 reason은 고정 코드, 사람이 준 이유는 reasonNote 칸으로 간다.
  const accountRefresh = flags.accountRefresh === true;
  const reason = accountRefresh ? 'account-refresh' : given;
  const reasonNote = accountRefresh ? given : null;
  const expectPid = flags['expect-pid'] ?? flags.expectPid ?? null;
  if (accountRefresh && role === SECRETARY) fail('비서는 계정 전환 재시작 대상이 아니다');
  // --model-from-settings(2026-11-10 [kyle]): 값 없는 옵션이다. 계정 전환 재시작과는 함께 쓰지 않는다.
  // 비서는 실행 모델 설정에 비서 자리가 있으면 이 옵션 없이도 늘 그 값으로 다시 열린다(2026-11-19). 옵션을 주면 "반드시 설정값으로"라는
  // 뜻이라, 자리가 비었거나 값을 쓸 수 없을 때 끄기 전에 거절한다(옵션이 없으면 저장된 명령 그대로 연다).
  const fromSettings = flags[MODEL_FROM_SETTINGS];
  if (fromSettings !== undefined && fromSettings !== true) fail(`--${MODEL_FROM_SETTINGS}는 값을 받지 않는다`);
  if (fromSettings && accountRefresh) fail(`계정 전환 재시작과 --${MODEL_FROM_SETTINGS}는 함께 쓸 수 없다`);
  if (role === SECRETARY) {
    return restartSecretary({home, role, session, floor, force: flags.force === true, reason, expectPid, deps,
      requireSettings: fromSettings === true});
  }
  const run = () => restartLocked({home, role, session, flags, floor, settings, deps, reason, reasonNote, expectPid});
  return withRecoveryLock(home, session, run, {waitMs: deps.lockWaitMs});
}

function restartLocked({home, role, session, flags, floor, settings, deps, reason, reasonNote, expectPid}) {
  const force = flags.force === true;
  const accountRefresh = flags.accountRefresh === true;
  const entries = deps.read();
  // 세대 대조와 restartOf는 마지막 start 기록(last)으로 한다. 명령·폴더·프로필 같은 시작 속성은 이 세대를 실제로 띄운 start에서 읽는다:
  // 살아 있는 역할에 kadan start를 다시 치면 명령이 없고 작업 폴더가 다른 기록이 마지막에 붙는다.
  const last = ensureReady({role, session, floor, entries, deps, expectPid});
  const generation = restartGeneration(entries, role);
  const pending = guardRunning({role, entries, deps});
  const start = launchStart(entries.filter(e => e.session === session));
  if (!start) fail('마지막 시작 명령에서 등록 실행기·모델을 읽지 못했다(지금 세대를 띄운 실행 명령 기록이 없다)');

  const identity = launchIdentityOf(start.cmd);
  if (!identity.ok) fail(`마지막 시작 명령에서 등록 실행기·모델을 읽지 못했다(${identity.reason})`);
  const {harness, model} = identity;
  if (!settings) fail('실행 모델 설정이 없다 — kadan runners init 먼저');
  if (!settings.runners?.[harness]) fail(`이 실행기(${harness})는 runner-settings.json에 등록되지 않았다`);
  runnerTemplate(settings, harness, 'resume');
  const spec = settings.runners[harness].conversation;
  if (!spec) fail(`이 실행기(${harness})는 conversation 미지원 — runner-settings.json의 runners.${harness}.conversation 칸이 비어 있다`);
  checkConversationSpec(spec);
  if (!fs.statSync(start.cwd).isDirectory()) fail('역할 작업 폴더를 찾을 수 없다');
  const insideHome = workdirInsideHome(start.cwd, home);
  if (insideHome) fail(workdirInsideHomeMessage(insideHome));
  // 맡은 업무는 지정 프리셋이 없는 작업자·검수자에게 설정값을 정할 때만 읽는다(명령 한 번에 한 번, 업무·카드가 10배면 읽는 줄도 10배).
  const assignments = deps.assignments
    ?? (() => ({works: new WorkStore(home).listWatch(), cards: new CardStore(home).listSummaries()}));
  const fromSettings = () => settingsLaunch({start, settings, harness, role, entries, assignments});
  const launch = flags[MODEL_FROM_SETTINGS] === true ? fromSettings() : null;
  // 직접 지정(--as) 세션을 같은 모델로 다시 띄우기 전에 그 값을 지금 설정으로 다시 검사한다(끄기 전). 띄운 뒤 막았거나 목록에서 뺀 모델은
  // 저장된 명령으로 다시 뜨지 않는다. 설정값으로 바꾸는 재시작(--model-from-settings)은 대상이 아니다.
  if (!launch) {
    try { assertAsRelaunchAllowed(settings, start, `kadan restart ${role} --${MODEL_FROM_SETTINGS}로 설정값으로 다시 띄우세요`); }
    catch (error) {
      // 안내하는 길(설정값 재시작)이 실제로 되는지 본다. 설정값도 막혀 있으면 그 길을 권하지 않고 설정을 바꾸라고 알린다.
      let message = error.message;
      try { fromSettings(); }
      catch (settingsError) {
        const hint = settingsError.message.startsWith('설정값 모델')
          ? `설정값 모델도 막혀 있습니다 — 실행 모델 설정을 바꾸세요(${settingsError.message})`
          : `설정값으로도 다시 띄울 수 없습니다(${settingsError.message})`;
        message = message.replace(/ — kadan restart .*$/, ` — ${hint}`);
      }
      fail(message);
    }
  }

  // 1) 지금 이 pane이 실제로 연 대화를 표의 방식으로 확정한다. 확정 못 하면 끄지 않고 거절한다.
  // kadan stop도 같은 함수로 찾는다(role-conversation.mjs — 본체 사슬이 연 파일만 후보다).
  const conversation = confirmPaneConversation({session, start, harness, model, spec, deps});
  // 2) 마지막 시작 명령에서 대화 인자만 바꾼다. 실행기·모델이 그대로이고 같은 대화(resume)로 읽혀야 한다.
  // --model-from-settings면 그 명령에서 모델·강도 자리의 값만 설정값으로 바꾼다(다른 옵션·순서·실행 파일은 옛 그대로).
  // 위 프로세스·대화 찾기는 옛 모델 기준(프로세스 인자는 옛 명령 그대로), 아래 다시 만든 명령의 확인은 새 모델 기준이다.
  const kept = rebuildResumeCommand(settings, harness, start.cmd, conversation);
  const swap = launch ? settingsSwap({settings, harness, model, launch, kept}) : null;
  const expectedModel = swap?.changed ? launch.model : model;
  const command = withStopHook(withInlineScreen(swap?.changed ? swap.command : kept), home, undefined,
    {roleProfile: start.roleProfile});
  const again = launchIdentityOf(command), mode = conversationOf(command);
  if (!again.ok || again.harness !== harness || again.model !== expectedModel)
    fail(swap?.changed ? '다시 만든 명령의 실행기·모델이 설정값과 다르다' : '다시 만든 명령의 실행기·모델이 원본과 다르다');
  if (mode.conversationMode !== 'resume' || mode.conversationRef !== conversation) fail('다시 만든 명령이 같은 대화 resume으로 읽히지 않는다');
  assertNoEqualsExpansion(command);

  // 3) 여기까지 거절 사유가 없다. 안전 지점 확인(화면 idle + 사람 입력 보호)은 stopForRestart 안에서, 원장 다시 읽기와
  // 세대·PID·소유 검사가 끝난 뒤 floor.stop 바로 앞에서 한다. 위 확인(대화 찾기 등)과 원장 읽기가 오래 걸려 그 사이
  // 응답이 시작되거나 사람이 입력했을 수 있어서다. 모든 restart가 확인하고 --force만 건너뛴다(계정 전환은 --force여도 확인한다).
  const confirm = accountRefresh || !force
    ? () => confirmBeforeStop(session, deps, accountRefresh, start.roleProfile) : null;
  // 이제 끄고 같은 정체로 다시 띄운다.
  const slot = Number.isInteger(flags.accountSlot) ? flags.accountSlot : null;
  const refresh = accountRefresh ? {pending, reasonNote, accountSlot: slot} : null;
  stopForRestart({role, session, floor, entries, deps, generation,
    forced: force ? pending : null, pending, reason, refresh, confirm,
    conversation: {conversation, conversationStart: startDigest(start)}});
  let evidence;
  try {
    evidence = floor.create({session, role, home, cwd: start.cwd, cmd: command,
      ...(start.roleProfile ? {roleProfile: start.roleProfile} : {})});
  }
  catch (error) {
    // 시작 명령 원문은 싣지 않는다(토큰·프롬프트가 실릴 수 있다). 바닥 오류 문구에서 원문을 뺐고(floor-tmux sessionDiedMessage),
    // stop 기록에 대화 번호가 남았으니 reopen이 같은 대화로 다시 연다.
    fail(`기존 ${session}은 종료됐고 새 세션을 만들지 못했다: ${error.message} — 다시 열기: kadan wake ${role}`);
  }
  const alternateFields = checkAlternateScreen({floor, session});
  const window = deps.openWindow({session, role, cwd: start.cwd, panePid: evidence.panePid ?? evidence.rottiePid}) ?? {};
  const alternate = alternateFields(window.method);
  try {
    deps.record({
      ...buildStartLedgerEntry({floorName: floor.name, role, session, evidence, window: window.method ?? 'hidden',
        rottieTerminalId: window.rottieTerminalId, orcaTerminalHandle: window.orcaTerminalHandle, reused: window.reused,
        cmd: command, cwd: start.cwd}),
      ...(window.rottieBundleId ? {rottieBundleId: window.rottieBundleId, rottieConnect: window.rottieConnect, rottieConnectError: window.rottieConnectError} : {}),
      ...(start.roleProfile ? {roleProfile: start.roleProfile} : {}),
      ...(start.difficulty ? {difficulty: start.difficulty} : {}),
      // 기계 공통(machine 칸)에서 값을 읽은 재시작은 옛 프리셋 출처 칸을 잇지 않는다: 그 자리는 더는 프리셋을 보지 않는다.
      ...(start.presetSource && !(swap && launch.scope === 'machine') ? {
        presetSource: start.presetSource,
        ...(start.settingsPreset ? {settingsPreset: start.settingsPreset} : {}),
        ...(start.presetWorkKey ? {presetWorkKey: start.presetWorkKey} : {}),
      } : {}),
      // `--as`(직접 지정)로 뜬 세션: 모델을 바꾸지 않는 재시작은 직접 지정 표시와 프리셋 출처 칸을 잇는다(start-as.mjs).
      // 설정값으로 바꾸는 재시작(--model-from-settings)은 잇지 않는다 — 그 세션은 설정값 세션이 된다.
      ...(swap ? {} : asCarryCells(start, command)),
      // 추가 검수자 목록에서 뜬 검수자: 같은 모델로 다시 뜰 때 목록 번호·검수 대상을 잇는다(reviewer-launch.mjs).
      ...(swap ? {} : extraReviewerCarryCells(start, command)),
      // 설정에서 값을 가져온 재시작: 설정 칸은 kadan start --profile과 같은 이름으로 남긴다. launchSource는 적지 않는다 —
      // 명령이 설정 틀 그대로가 아니라 옛 명령에서 모델·강도 값만 바꾼 것이기 때문이다.
      ...(swap ? {
        modelFromSettings: true, settingsRevision: launch.revision, ...settingsCells(launch),
        runnerChoice: {runner: launch.runner, model: launch.model, ...(launch.effort ? {effort: launch.effort} : {})},
        ...(swap.previousModel ? {previousModel: swap.previousModel} : {}),
        ...(swap.previousEffort ? {previousEffort: swap.previousEffort} : {}),
      } : {}),
      ...alternate, restartOf: startDigest(last), restartConversation: conversation,
      ...(reason ? {reason} : {}),
      ...(force ? {forced: true, forcedTasks: pending} : {}),
      ...(refresh ? {accountRefresh: true, pendingTasks: pending, ...(reasonNote ? {reasonNote} : {})} : pending.length ? {pendingTasks: pending} : {}),
    });
  } catch (error) { failUnrecorded({role, session, floor, evidence, error}); }
  return {role, session, conversation, command, harness, model: expectedModel, panePid: evidence.panePid ?? null,
    forced: force, accountRefresh, pending, window: window.method ?? 'hidden',
    ...(swap ? {modelFromSettings: {changed: swap.changed, model: launch.model, effort: launch.effort ?? null,
      previousModel: model, previousEffort: swap.oldEffort, revision: launch.revision, preset: launch.preset,
      ...(launch.scope === 'machine' ? {scope: 'machine'} : {}),
      // 직접 지정(--as) 세션이 설정값 세션으로 바뀌었다. 명령 출력이 "직접 지정 해제"를 알린다.
      ...(isAsStart(start) ? {asCleared: true} : {})}} : {})};
}

// 시작 기록에 지정 프리셋이 없는 작업자·검수자가 지금 맡은 열린 업무의 고정 프리셋(없으면 null). 기본 프리셋으로 띄우면 그 업무의
// 발령이 "옛 세션"으로 거절된다(KDN-TODO-497). 하나로 정할 수 없거나 업무를 못 읽으면 끄기 전에 거절한다.
function presetOfAssignedWork({role, entries, assignments}) {
  let found;
  try { found = assignedPreset({role, entries, ...assignments()}); }
  catch (error) { fail(`이 역할이 맡은 업무를 확인하지 못해 어느 프리셋으로 띄울지 정할 수 없다(${error.message}) — 기존 세션은 그대로 둔다`); }
  if (found?.conflict) {
    const list = found.conflict.map(item => `${item.work} → ${item.preset ?? '고정 없음'}`).join(', ');
    fail(`이 역할이 맡은 열린 업무들의 프리셋이 서로 달라(${list}) 어느 모델로 띄울지 정할 수 없다 — 기존 세션은 그대로 둔다. `
      + `업무의 프리셋을 맞추거나(kadan work update <업무키> --preset <이름>) --${MODEL_FROM_SETTINGS} 없이 다시 띄운다`);
  }
  return found?.preset ?? null;
}

// --model-from-settings가 쓸 설정값: 마지막 start의 프로필 + 지정 프리셋(없으면 작업자·검수자는 맡은 업무의 고정 프리셋, 그것도 없으면
// 활성 프리셋)의 모델·강도. 설정 명령(cmd)은 실행기 확인에만 쓴다.
// 기계 공통 자리(machine 칸이 있는 파일의 슈퍼감독)는 프리셋을 보지 않는다: 이주 전에 --preset·--work로 띄워 시작 기록에 프리셋 출처 칸이
// 남았어도, 그 프리셋이 지워졌어도, 기계 공통 값으로 다시 뜬다.
// 프로필을 추측하지 않고, 대화를 이어 열 수 없는 실행기 교체와 비교 보고서 귀속이 바뀌는 비교 모드 세션은 거절한다.
function settingsLaunch({start, settings, harness, role, entries, assignments}) {
  const option = `--${MODEL_FROM_SETTINGS}`;
  const profile = start.roleProfile;
  if (start.compareMode) fail(`비교 모드로 띄운 역할은 ${option}로 모델을 바꾸지 않는다 — 비교 보고서의 귀속(프리셋·예약)이 중간에 바뀐다`);
  if (!profile)
    fail(`이 역할은 시작 기록에 프로필이 없어 설정에서 모델을 정할 수 없다 — ${option} 없이 다시 띄우거나 kadan start --profile로 새로 띄운다`);
  const machine = hasMachine(settings) && MACHINE_ROLES.includes(PROFILE_ROLES[profile]);
  const recorded = !machine && start.presetSource && start.settingsPreset ? start.settingsPreset : null;
  const assigned = !recorded && ['worker', 'reviewer'].includes(profile) ? presetOfAssignedWork({role, entries, assignments}) : null;
  const pinnedPreset = recorded ?? assigned;
  const preset = pinnedPreset ?? settings.activePreset;
  if (pinnedPreset && !Object.hasOwn(settings.presets ?? {}, pinnedPreset))
    fail(`실행 모델 설정에 지정 프리셋(${pinnedPreset})이 없다 — 설정에서 모델을 정할 수 없다`);
  // 어려운 일 작업자(시작 기록 difficulty: hard)는 어려운 일 자리 값을 쓴다. 자리가 비면 작업자 값이다.
  const launch = (start.difficulty === 'hard' && profile === 'worker' ? launchForHard(settings, preset) : null) ?? launchFor(settings, profile, preset);
  const where = machine ? '기계 공통' : assigned ? `맡은 업무의 프리셋 ${preset}` : recorded ? `지정 프리셋 ${preset}` : `활성 프리셋 ${preset}`;
  if (!launch) fail(`실행 모델 설정(${where})에 ${profile} 역할 값이 없다 — 설정에서 모델을 정할 수 없다`);
  const want = launchIdentityOf(launch.cmd);
  if (!want.ok) fail(`설정 명령에서 등록 실행기·모델을 읽지 못했다(${want.reason})`);
  if (want.harness !== harness)
    fail(`설정의 ${profile} 실행기(${want.harness})가 이 역할의 실행기(${harness})와 다르다 — 실행기가 바뀌면 같은 대화를 이어 열 수 없다`);
  // 설정값 모델이 정책으로 막혔거나 그 실행기의 모델 목록에 없으면 끄기 전에 거절한다(--as 세션이든 아니든). 막힌 모델을 설정값이라는
  // 이유로 다시 띄우지 않는다 — 차단은 프리셋 값을 지우지 않으므로 프리셋이 막힌 모델을 계속 가리킬 수 있다.
  const problem = settingsValueProblem(settings, launch);
  if (problem) fail(`설정값 모델(${launch.runner} · ${launch.model})을 쓸 수 없습니다 — ${problem}. 실행 모델 설정을 바꾸세요(kadan runners set ${launch.role} …)`);
  return launch;
}

// kept(옛 명령에 현재 대화 꼬리를 붙인 평소 restart 명령)에서 모델·강도 자리의 값만 설정값으로 바꾼다.
// 설정에 강도 값이 없으면 강도는 비교·교체 대상이 아니다. 모델·강도가 이미 같으면 kept를 그대로 쓴다(changed false).
function settingsSwap({settings, harness, model, launch, kept}) {
  const effort = launch.effort || null;
  const {command, previous} = swapModelSlots(settings, harness, kept, {model: launch.model, effort, expectModel: model});
  const effortChanged = effort != null && previous.effort !== effort;
  return {changed: launch.model !== model || effortChanged, command, oldEffort: previous.effort,
    previousModel: launch.model !== model ? model : null, previousEffort: effortChanged ? previous.effort : null};
}

// AI 역할이 친 restart 비서: agy는 로그아웃 상태에서 뜨면 브라우저 로그인 창에서 멈추는데 화면을 볼 사람이 없을 수 있다. 끄기 전에
// `kadan up --auto`와 같은 로그인 확인을 하고, 통과하지 못하면 지금 비서를 끄지 않는다. 사람이 친 것(KADAN_ROLE 없음·빈 값, 대시보드
// 버튼 포함)은 확인 없이 지나간다. --force는 화면 상태 확인만 건너뛰는 옵션이라 이 확인은 그대로 한다.
function assertSecretaryLogin({session, entries, deps}) {
  if (!String((deps.env ?? process.env).KADAN_ROLE ?? '').trim()) return;
  // 살아 있는 비서에 kadan start를 다시 친 기록에는 명령이 없어, 이 세대를 띄운 기록의 명령으로 실행기를 읽는다.
  const command = launchStart(entries.filter(e => e.session === session))?.cmd;
  const harness = launchIdentityOf(command).harness ?? null;
  const guard = deps.beforeLaunch ?? (input => secretaryAutoRestoreGuard(input, {loginState: deps.loginState}));
  const verdict = guard({harness, command});
  if (verdict?.ok !== false) return;
  fail(`agy 로그인 상태를 확인하지 못해 비서를 다시 띄우지 않았습니다(${verdict.why ?? verdict.reason}). 지금 비서는 끄지 않고 그대로 뒀습니다. `
    + 'agy 로그인을 확인한 뒤 사람이 카단 역할 창 밖의 터미널에서: kadan restart 비서');
}

// 비서는 일반 찾기를 쓰지 않는다 — kadan up과 같은 체크포인트(secretary-resume.json) 경로로 같은 start 사건을 만든다.
function restartSecretary({home, role, session, floor, force, reason, expectPid, deps, requireSettings = false}) {
  // 확인·체크포인트·끄기는 잠금 안에서, 다시 열기는 resumeSecretary의 잠금 안에서 한다(둘 사이에 kadan up이 끼어들어도 한 번만 열린다).
  const {pending, previous, pinned} = withRecoveryLock(home, session, () => {
    const entries = deps.read();
    const start = ensureReady({role, session, floor, entries, deps, expectPid});
    assertSecretaryLogin({session, entries, deps});
    const generation = restartGeneration(entries, role);
    const open = guardRunning({role, entries, deps});
    // codex 비서는 rollout 대화 파일, 그 밖의 등록 실행기(claude·agy 등)는 실행기 표의 대화 찾기로 복원 정보를 만든다(deps가 조회 묶음이다).
    const checkpoint = checkpointSecretary({home, floor, read: deps.read, lookup: deps,
      ...(deps.readSettings ? {readSettings: deps.readSettings} : {}),
      ...(deps.findTranscript ? {findTranscript: deps.findTranscript} : {})});
    // 복원 정보를 못 만들면(등록 실행기·모델을 읽을 수 없는 명령·래퍼, 실행기 표에 resume·conversation 칸이 없는 실행기) 지원하지 않는 역할을 끄지 않는다.
    if (!checkpoint) fail('이 비서는 기억 유지 restart를 지원하지 않는다 — 복원 정보(secretary-resume.json)를 만들 수 없다'
      + '(시작 명령에서 등록 실행기·모델을 읽을 수 없거나, 실행 모델 설정의 실행기 표에 그 실행기의 resume·conversation 칸이 없다). 기존 세션은 그대로 둔다');
    assertNoEqualsExpansion(checkpoint.command);
    // --model-from-settings: 다시 열 때와 같은 함수로 미리 입혀 보고, 설정값을 쓸 수 없으면 끄기 전에 거절한다.
    // 비서 자리의 실행기가 이 비서의 실행기와 다르면(안내 대상) 자리 값을 쓸 수 없으므로 여기서도 끄기 전에 거절한다.
    // 여기서 확인한 자리 값과 설정 버전(planned.pinned)을 다시 여는 단계에 그대로 넘긴다. 끈 뒤 설정을 다시 읽으면
    // 그 사이 자리가 비워지거나 바뀌었을 때 옛 값으로 조용히 성공해 이 옵션의 약속이 깨진다(2026-11-19 검수 exec-7ecc53fa).
    // 끄기 직전에 한 번 더 읽어 거절하는 길은 쓰지 않는다: 안전 지점 확인과 floor.stop 사이에는 아무 단계도 두지 않는다.
    let planned = null;
    if (requireSettings) {
      // 겹쳐 쌓인 옵션을 걷는 것은 codex 꼴(version 1)뿐이다. 표 길(version 2)의 명령은 그대로 넘긴다(resumeSecretary와 같다).
      planned = secretaryCommandFromSettings({home,
        command: checkpoint.version === 1 ? dedupeResumeCommand(checkpoint.command) : checkpoint.command});
      if (planned.notice) {
        fail(`실행 모델 설정의 비서 자리 실행기(${planned.notice.slotRunner})가 이 비서의 실행기(${planned.notice.commandRunner})와 다르다 — `
          + '실행기가 바뀌면 같은 대화를 이어 열 수 없어 자리 값을 쓰지 않는다. 자리 값을 이 실행기로 맞추거나 '
          + `--${MODEL_FROM_SETTINGS} 없이 다시 실행한다. 기존 세션은 그대로 둔다`);
      }
      if (planned.skipped) {
        const why = SECRETARY_SKIP_REASONS[planned.skipped] ?? planned.skipped;
        fail(`실행 모델 설정의 비서 자리 값을 적용할 수 없다(${why}) — 기존 세션은 그대로 둔다`);
      }
      if (!planned.applied) {
        fail(`실행 모델 설정(${secretarySlotWhere(home, deps.readSettings)})의 비서 자리가 비어 있다 — kadan runners set secretary --runner … --model … 로 채우거나 `
          + `--${MODEL_FROM_SETTINGS} 없이 다시 실행한다. 기존 세션은 그대로 둔다`);
      }
    }
    // 비서도 같은 안전 지점 확인을 같은 자리(stopForRestart 안, floor.stop 바로 앞)에서 한다 — confirmIdleBeforeStop은
    // 화면 상태 줄(claude·codex 둘 다 읽음)만 보고 실행기에 묶이지 않는다. 거절되면 위에서 만든 체크포인트 파일만 남는다.
    stopForRestart({role, session, floor, entries, deps, generation, forced: force ? open : null, pending: open, reason,
      confirm: force ? null : () => confirmBeforeStop(session, deps, false, 'secretary'),
      conversation: {conversationSkipped: 'infrastructure'}});
    return {pending: open, previous: startDigest(start), pinned: planned?.pinned ?? null};
  }, {waitMs: deps.lockWaitMs});
  // 새 start에도 restartOf(·forced)를 남겨 감시 발령·우편·책임이 일반 역할과 같게 이어진다(kadan up 복원 경로는 그대로).
  // 다시 여는 명령에는 실행 모델 설정의 비서 자리 값이 입혀진다(resumeSecretary). 그 결과를 받아 호출자에게 알린다.
  let fromSettings = null;
  let result;
  try {
    result = resumeSecretary({home, floor, read: deps.read, record: deps.record,
      startExtra: {restartOf: previous, ...(reason ? {reason} : {}), ...(force ? {forced: true, forcedTasks: pending} : {}), ...(pending.length ? {pendingTasks: pending} : {})}, startNew: () => fail('비서 대화 정보가 없어 새로 만들지 않는다'),
      onSettings: value => { fromSettings = value; }, settingsPinned: pinned,
      waitMs: deps.lockWaitMs, lookup: deps, ...(deps.readSettings ? {readSettings: deps.readSettings} : {}),
      ...(deps.openSecretaryTab ? {openTab: deps.openSecretaryTab} : {})});
  } catch (error) {
    // 바닥 오류 문구에는 시작 명령 원문이 없다(floor-tmux sessionDiedMessage). 이미 끈 비서는 kadan up이 체크포인트로 복원한다.
    fail(`${error.message} — 비서는 이미 종료됐을 수 있다. kadan up으로 복원한다`);
  }
  if (result !== 'restored') fail(`비서 복원 결과가 예상과 다르다: ${result}`);
  const latest = deps.read().findLast(e => e.kind === 'start' && e.session === session);
  return {role, session, conversation: latest?.secretaryConversation ?? null, command: latest?.cmd ?? null, harness: latest?.harness ?? null,
    model: latest?.model ?? null, panePid: latest?.panePid ?? null, forced: force, pending, window: latest?.window ?? 'hidden',
    ...(fromSettings?.applied ? {modelFromSettings: fromSettings.applied} : {}),
    ...(fromSettings?.skipped ? {settingsSkipped: fromSettings.skipped} : {}),
    ...(fromSettings?.notice ? {settingsNotice: fromSettings.notice} : {})};
}
