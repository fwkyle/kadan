import {watchCardEntries, watchEntries, watchLedgerHandle} from './watch-ledger-handle.mjs';
import {watchScopeFacts} from './watch-scope-facts.mjs';
import fs from "node:fs";
import { createHash } from "node:crypto";
import {createWatchReplayMetrics, watchMetric} from './watch-replay-metrics.mjs';
import {watchResourceStats, memoryMegabytes} from './watch-resource-stats.mjs';
import {createProcessCollections} from './process-collections.mjs';
import { ledgerHome } from "./ledger.mjs";
import { isNotificationHold, humanIdleMsFor } from './notification-guard.mjs';
import { runStaleNotices, STALE_NOTICE_EVERY_MS, STALE_NOTICE_KIND } from './watch-stale-notice.mjs';
import { runNotSentNotices, notSentState } from './watch-not-sent-notice.mjs';
import { runProceedNotices } from './watch-proceed-notice.mjs';
import { MailWatch } from "./watch-mail.mjs";
import { taskIdentity, taskConnectionError } from "./task-identity.mjs";
import { doneMarkerOf } from "./done-marker.mjs";
import { RateLimitRetry, terminal429 } from "./watch-rate-limit.mjs";
import { QueueResume, queuedInputBanner, unreadableScreen } from "./watch-queue-resume.mjs";
import {
  latestWatchReports,
  normalWatchVerdict,
  watchResponsibility,
  watchAILabel,
} from "./watch-report.mjs";
import { OFFLINE_REASONS } from "./watch-ai.mjs";
import { aiFailureRuns, targetFailureDue, allFailureDue } from "./watch-ai-failures.mjs";
import { buildWatchScope, buildSupervisorScope } from "./watch-scope.mjs";
import { SupervisorHealth, observationContext, assessSupervisorLimits } from "./watch-supervisor-health.mjs";
import { TMUX_DOWN_BASIS, TMUX_DOWN_TEXT, TmuxDown, windowUnread } from "./watch-tmux-down.mjs";
import { intendedStop, lastLifecycle, startPid } from "./lifecycle-tail.mjs";
import { isSendLock, recoveryLockPath } from "./secretary-resume.mjs";
import { sleepingNoticeTick } from "./watch-sleeping-notice.mjs";
import { isAnswerWaiting, createSleepingScanner, sleepingRolesOf } from "./sleeping-questions.mjs";
import { ProgressWatch, WORKER_RECHECK_MS } from "./watch-progress.mjs";
import { decisionList, decisionFields, waitFields, waitingCardKeys, waitsOfCard, waitOfExecution } from "./watch-waits.mjs";
import { assessMissingStartReports, alertedStartReports } from "./watch-start-report.mjs";
import {
  buildCycleEntry,
  cycleRecordDue,
  ioCounter,
  timedCall,
  roundAll,
  accumulateTiming,
  accumulateMachineMemory,
} from "./watch-cycle.mjs";
import { USER_RECIPIENT } from "./hierarchy.mjs";
import {
  SuperHandoffs, handOffSuperFirst, observedAlerts, isTopRole, SUPER_FIRST_BASIS, SUPER_HANDOFF_BASIS,
} from "./watch-super-first.mjs";
import { applyWingmanRoute, WINGMAN_BASIS } from "./autopilot-wingman.mjs";
import { runDailyHierarchyPrune } from "./watch-prune.mjs";
import { saveHierarchySnapshot } from "./handover.mjs";
import { createOcxRefresher, codexBasis, generationStart, ocxAlertLine, OCX_REFRESH_INTERVAL_MS } from "./ocx-refresh.mjs";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import {
  assessQueuedInput,
  assessRoles,
  queuedInputLine,
  dedupAlerts,
  filterConfirmedCompletions,
  explainAlertRoute,
  failureEscalation,
  screenDisconnects,
  disconnectKind,
} from "./watch.mjs";
import { eligibleStallAlerts } from "./watch-judge.mjs";
import { assessIdleStop, IDLE_STOP_AFTER_MS, hasOpenQuestion } from "./watch-status-line.mjs";
import { assessHoldWorking, resumeBlockedRoles } from "./watch-hold-working.mjs";
import {
  assessWaitingCap, assessWaitingGone, assessWaitingStops, endedOnPurpose, restoredGone, waitingGoneId,
} from './watch-waiting-stop.mjs';
import { assessSupervisorIdle, buildIdleNudge, waitingExcluder } from "./watch-supervisor.mjs";
import { superProfiles } from "./super-role.mjs";
import {
  ChoiceDialogWatch, CHOICE_DIALOG_KIND, ACCOUNT_USER_ALERT_ID, dialogExclusion,
} from "./watch-choice-dialog.mjs";
import { AutoContinueResume, isAutoContinueStopLine } from "./watch-auto-continue-resume.mjs";
import { assessProcesses, collectProcesses, processThresholds } from "./process-watch.mjs";
import { codexModelsCachePath, readSettings } from "./runner-settings.mjs";
import { limitFallbackLine } from "./watch-limit-fallback.mjs";
import { currentSocket } from "./floor-tmux.mjs";
import { assertSingleWatch, notifyUser } from "./watch-system.mjs";
import { isWatchViewChanged } from "./watch-ledger-query.mjs";
import { watchRunName } from "./watch-run-name.mjs";
import { ALERT_DEDUP_WINDOW_MS } from "./user-notify.mjs";
import { readDecisions as readUserPosts } from "./notify-threads.mjs";
import { withEffectiveOwner, userTurnWaitList, effectiveCardRole, openTaskIds } from "./handover-state.mjs";
import { waitUntilList } from "./wait-until.mjs";
import { releasedFromWait, proceedEligibility, releaseTime } from "./decision-proceed.mjs";
import {waitingLetters} from './mailbox-queries.mjs';
import { claudeSettingsPath } from "./stop-hook-settings.mjs";
import { codexStopHookTrust, assessStopHookTrust } from "./stop-hook-codex-trust.mjs";
import {
  shortDigest, normalizeForChange, readText, listSessions, collectRoles, absorbDeliveredScreens, missedScreen,
} from "./watch-roles.mjs";
import {createWatchScreenCache} from './watch-screen-cache.mjs';
import {
  clockTime,
  formatAlertBody,
  itemizedAlert,
  resolvedBody,
  closedPostText,
  recordAlert,
  seedAlertState,
  deliverResolution,
  isDatabaseBusy,
} from "./watch-alert-body.mjs";

export { collectRoles, absorbDeliveredScreens } from "./watch-roles.mjs";
export {
  formatAlertBody,
  seedAlertState,
  deliverResolution,
  isDatabaseBusy,
} from "./watch-alert-body.mjs";



// 결정 목록을 이만큼 연속으로 못 읽으면 '모름' 경보를 낸다(원장 잠금 3주기 규칙과 같은 기준).
const DECISION_UNREADABLE_CYCLES = 3;
// 세션 목록도 같은 기준이다: 1~2순회는 관찰만 쉬고, 3순회째 이어지면 '모름' 경보 1회.
const SESSIONS_UNREADABLE_CYCLES = 3;
// 경보 행의 시각은 그 순회의 시작이 아니라 적은 때라 순회가 길면 그만큼 늦다. 기록된 가장 긴 순회 130초(2026-11-13)를 덮는 값.
const ALERT_ROW_DELAY_MS = 3 * 60_000;

// 원장·카드를 못 읽은 주기에도 실제로 판정하거나 메모리에서 그대로 다시 내는, 세션 없는 경보인가. 이 경보는 그 주기 판정을 따른다.
// 여기 없는 종류는 판정하지 않은 것으로 보고 이월한다(모르면 닫지 않는 쪽). 새 경보를 읽기 실패 주기에도 판정하게 만들면 여기에 넣는다.
const JUDGED_ALWAYS = new Set(["process:memory", "hierarchy:unreadable", "decisions:unreadable", "decisions:skipped",
  "ledger:unreadable", "sessions:unreadable"]);
function judgedWithoutObservation(alert, {ledgerError}) {
  if (JUDGED_ALWAYS.has(alert.id)) return true;
  // 전달실패는 원 경보에 딸려 다시 붙고(deliveryFailures), 점검 호출 오류는 메모리(judgeFailures·toolDownAlert)에서 다시 낸다.
  if (alert.kind === "전달실패" || alert.id.startsWith("ai-call:")) return true;
  // 정기 대조와 카드 읽기는 원장을 읽은 주기에만 본다. 카드만 못 읽은 주기에는 둘 다 이미 판정했다.
  return !ledgerError && (alert.id === "cards:unreadable" || alert.id.startsWith("sweep-"));
}

// 사용자 알림이 실패한 경보를 보내 보는 횟수(처음 1번 + 다음 순회들의 재시도 2번). 경보 하나마다 센다(KDN-TODO-728).
const USER_ALERT_TRIES = 3;

// 경보의 실행 키가 어느 업무 하나에 속하면 그 업무 키를 돌려준다(그 업무 글로 보내려고). 역할 단위 경보(실행 키 없음)나
// 못 찾은 경우·여러 업무에 걸친 경우는 undefined → 기본 #브리핑.
export function workKeyOfAlert(alert, identity, works) {
  if (!alert?.taskId) return undefined;
  const key = identity.resolve(alert.taskId).key ?? alert.taskId;
  const owners = (works ?? []).filter(w => (w.executions ?? []).some(x => x.key === key));
  return owners.length === 1 ? owners[0].key : undefined;
}

// 경보가 가리키는 카드·실행 키의 앞부분이 레포다. 키를 모르면 undefined — 추측해서 붙이지 않는다.
// 프로세스·메모리 경보의 알림 중복 막기 키이자 디코 글 장부 id. 등급·기준 집합이 아니라 경보가 열린 시각(since)으로 묶어
// 열려 있는 동안 RED↔AMBER를 오가도 같은 글이다. 닫혔다 다시 열리면 since가 달라 새 글이 된다.
export const processPostKey = alert => `alert:${alert.id}:${alert.since ?? ""}`;

// 경보 전송의 중복 막기 키. 계정 창 사용자 묶음은 id가 늘 같아서 역할 집합의 짧은 지문을 덧붙인다: 10분 창 안에서도 새 구성은
// 새로 보내고, 이미 보낸 구성(순서 무관)은 다시 보내지 않는다. 그 밖의 경보는 id와 등급(프로세스는 사고 키)이다.
export function alertSendKey(alert) {
  if (alert.kind === "프로세스") return processPostKey(alert);
  const key = `alert:${alert.id}:${alert.level ?? ""}`;
  if (alert.id !== ACCOUNT_USER_ALERT_ID) return key;
  const roles = [...(alert.dialogRoles ?? [])].sort().join("\n");
  return `${key}:${createHash("sha256").update(roles).digest("hex").slice(0, 12)}`;
}

export function repoOfAlert(alert, identity) {
  if (!alert?.taskId) return undefined;
  const key = identity.resolve(alert.taskId).key ?? alert.taskId;
  return typeof key === 'string' && key.includes('/') ? key.split('/')[0] : undefined;
}

// 방금까지 살아 있던 세션이 사라졌거나 PID가 어긋났을 때, 의도한 재시작(kadan restart·claude refresh)의 틈이라는 근거가 있는가.
// 근거는 이미 있는 값 둘이다: 재시작이 끄기 전부터 시작 기록까지 쥐는 역할별 복원 잠금(끈 직후 멈춤 기록 전에는 이것뿐이다),
// 원장의 마지막 수명 기록(restart: true인 stop, 또는 관찰한 것과 다른 PID로 재시작한 start — 순회가 원장을 읽은 뒤 끝난 재시작).
// 잠금을 먼저 보고 원장을 다시 읽는다: 잠금이 이미 풀렸으면 그 재시작의 기록은 모두 원장에 있다. 확인하지 못하면 근거 없음이다(가리지 않는다).
// kadan sleep·kadan stop·교대 선임 종료도 끄기 전부터 기록까지 같은 잠금을 쥔다. 작업자 감시와 감독 응답 점검이 이 함수 하나를 같이 쓴다.
// kadan send·mail·dispatch도 같은 잠금을 쥐지만 세션을 끄지 않으므로 근거로 보지 않는다(주인 기록의 purpose).
// 순회가 원장을 읽은 뒤 그 끄기가 기록까지 끝났으면 다시 읽은 원장의 일부러 끈 stop이 근거다. 세션이 없을 때만 본다(살아 있는 다른 PID는
// 가리지 않는다). 다음 순회부터는 그 순회가 읽은 원장에 stop이 있어 일부러 끈 역할로 읽힌다.
// 이 데이터가 10배면? 작업자·감독이 새로 사라진 순회에만 세션마다 잠금 확인 한 번과 원장 재읽기 한 번이다
// (판독기는 그 순회에 붙은 줄만 읽는다). 조용한 순회에는 읽기가 늘지 않고 원장 쓰기는 없다.
function restartUnderway({session, alive, expectedPid, home, readEntries}) {
  try {
    const lock = recoveryLockPath(home, session);
    if (fs.existsSync(lock) && !isSendLock(lock)) return true;
    const last = lastLifecycle(readEntries(), session);
    if (last?.kind === "stop") return last.restart === true || !alive;
    return Boolean(last?.restartOf) && String(startPid(last)) !== String(expectedPid);
  } catch { return false; }
}

// 재시작 근거가 없어도 새로 시작한 지 1분 안이고 프로세스가 살아 있으면 죽음이 아니다(`kadan stop` 뒤 `kadan start`, KDN-TODO-244).
// 순회가 원장이나 세션 목록을 읽은 뒤 새로 시작했거나, 세션은 떴는데 시작 기록이 아직이면 그 순회에는 없거나 PID가 다르게 보인다.
// 근거는 다시 읽은 원장의 마지막 수명 기록이다: 1분 안의 start이고 그 PID가 지금 살아 있는 PID와 같다.
// 이번 세션의 시작 기록이 아직이면(마지막 기록이 이 세션의 생성보다 앞선다) 세션 목록의 생성 시각이 1분 안인 것으로 대신한다.
// 생성 시각은 초 단위로 버린 값이라 이 세션의 시작 기록보다 늦지 않다. 기록이 이미 있는데 PID가 다르면 가리지 않는다.
// 목록에 없던 세션은 지금 살아 있는지 바닥에 한 번 더 묻는다. 확인하지 못하면 근거 없음이다(가리지 않는다).
// 이 데이터가 10배면? 위 restartUnderway와 같다: 새로 사라졌거나 어긋난 세션에만 원장 재읽기 한 번과 PID 조회 한 번까지다.
const JUST_STARTED_MS = 60_000;
function justStarted({session, seen, created, now, floor, readEntries}) {
  const recent = at => Math.abs(now - at) < JUST_STARTED_MS;
  try {
    const last = lastLifecycle(readEntries(), session);
    const recorded = last?.kind === "start" && !(Date.parse(last.t) < created * 1000);
    if (!recorded && seen.alive === true && recent(created * 1000)) return true;
    if (last?.kind !== "start" || !recent(Date.parse(last.t))) return false;
    const pid = seen.alive === true ? seen.pid : floor.pid(session);
    return pid != null && String(pid) === String(startPid(last));
  } catch { return false; }
}

export async function runWatch({
  // 이 감시기의 홈. 프로세스 이름을 정한다(기본 홈이면 kadan-watch, 다른 홈이면 그 홈의 이름). 운영 이름은 이 인자를 받은 호출만
  // 쓴다. 주지 않으면 env의 KADAN_HOME → KADAN_LITE_HOME을 보되, 그것이 없거나 기본 홈이면 운영 이름을 쓰지 않는다
  // (watch-run-name.mjs의 watchRunName: 시험 실행은 시험용 이름, 그 밖은 이름을 바꾸기 전에 거절).
  home,
  env = process.env,
  runtime = null,
  collections = createProcessCollections(),
  measure = () => performance.now(),
  floor,
  readEntries,
  readMailLetters = null,
  rememberObservedRoles = null,
  // 판독기의 해석 함수를 안 넘긴 호출(시험·부분 조립)의 기본값. 수집 손잡이가 오면 그 주기 동안만 전부 읽어 해석한다
  // (원장이 10배면 이 기본값의 주기 비용도 10배다. kadan watch는 판독기의 project를 넘겨 이 길을 타지 않는다).
  projectEntries = (entries, cards) => taskIdentity(cards).project(watchEntries(entries, null))
    .filter(e => !taskConnectionError(e)),
  readCards = null,
  readWorks = () => [],
  // 사용자 결정 요청 목록. 열린 결정을 올린 감독은 노는 게 아니라 답을 기다리는 것이다(2026-10-05 [kyle]).
  readDecisions = () => [],
  startReportGraceMs = 5 * 60_000,
  completionGraceMs = 15 * 60_000,
  stallAfterMs = 0,
  // 큐 대기의 경보 기준은 정체와 같다 — 입력이 닿지 않은 채 같은 시간을 견딘 것이다.
  queuedAfterMs = stallAfterMs,
  idleStopAfterMs = IDLE_STOP_AFTER_MS,
  sendAlert,
  // 놀고 있음 본인 알림 전용 전송. 사람이 그 창에서 입력 중이면 미루는 보류 검사를 붙인다(없으면 sendAlert).
  sendNudge = null,
  resume429 = null,
  sendMailReminder = null,
  // 잠든 역할 앞 답 대기 질문 알림(watch-sleeping-notice.mjs). (message) => 실패 글자 또는 null. 없으면 하지 않는다.
  // 사용자 알림 통로(notifyUser)를 거치지 않는 별도 길이다: 디스코드로 보내지 않고 맥 알림만 낸다.
  sleepingNotify = null,
  // 30분 넘게 멈춘 곳만 고르는 판정(watch-stopped.mjs). 순회 끝에 이미 읽은 값만 넘긴다. 없으면 하지 않는다.
  stoppedWatch = null,
  // 맥이 깨어 있던 시간만 가는 시계(awake-clock.mjs). 순회 시작과 끝에 한 번씩 읽는다. 없거나 못 읽으면 null이다.
  awakeNow = () => null,
  mailHold = null,
  // 보류된 경보를 다시 보내기 전에 지금도 막혔는지 본다: role => {code} 또는 null(commands/watch.mjs watchAlertHold). 없으면 바로 보내 본다.
  alertHold = null,
  // 받는 창별 입력 보호 연속 미룸 횟수(watch-notify-hold.mjs). 없으면 세지 않는다.
  holdTracker = null,
  // 정기 대조(watch-sweep-run.mjs). tick() => {holding, alerts}. 보류 중에는 한도 재개·큐 재개·우편 재알림을 하지 않는다.
  sweepTick = null,
  mailUnreadGraceMs = 300_000,
  sendQueueEnter = null,
  // 계정 창 자동 선택용 키 전송 묶음(watch-choice-dialog.mjs). 없으면(tmux가 아닌 바닥·시험) 누르지 않고 알림만 한다.
  accountCopy = null,
  // 자동 계속 멈춤 1회 재개용 전송 묶음(watch-auto-continue-resume.mjs). 없으면(tmux가 아닌 바닥·시험) 보내지 않고 경보는 지금과 같다.
  autoContinueResume = null,
  record = () => {},
  intervalMs,
  stallN,
  routes,
  superRole,
  parents = new Map(),
  loadHierarchy = null,
  // 관계표 파일 바뀜 신호를 만드는 함수(watch-hierarchy-changes.mjs). (file) => 신호 또는 null. 주기 사이 쉬는 동안
  // 바뀌면 다음 주기를 기다리지 않고 관계표만 다시 읽는다. 없으면(시험·--hierarchy 없음) 지금처럼 주기마다만 읽는다.
  watchHierarchy = null,
  // 하루 한 번(원장·카드 변경으로 거절된 날만 3번까지) 관계표 정리. ({file, now}) => 정리 결과. 없으면(--hierarchy 없음·끔) 정리도 기록도 하지 않는다.
  pruneHierarchy = null,
  // Autopilot 끝 시각 확인. ({entries, now}) => 끝 사건 또는 null. 켠 적이 없으면 아무것도 읽지 않는다. 없으면 하지 않는다.
  checkAutopilotExpiry = null,
  readAutopilotWingman = null,
  idleMs = 15 * 60 * 1_000,
  userNotify = false,
  // 카단 tmux 서버 아래 프로세스·메모리 경보(process-watch.mjs). 이 간격보다 자주 ps를 부르지 않는다. 0이면 매 주기.
  processEveryMs = 60_000,
  machineMemory = null,
  judgeCmd = null,
  ai = null,
  // 설명 AI(explain-ai.mjs). 감시 AI가 아니다: brief 줄만 쓰고 판정·알림을 하지 않으며 감시 순회를 기다리게 하지 않는다. 없으면 하지 않는다.
  explain = null,
  hierarchyPath = null,
  profilePath = null,
  judgeCooldownMs = 5 * 60 * 1_000,
  now = Date.now,
  spawn = spawnSync,
  signal = null,
  sleep = (ms,signal) => delay(ms,undefined,signal?{signal}:{}),
  print = console.log,
  // cycleReads()가 감싼 읽기의 주기 시작·횟수 통계. 없으면 읽기 횟수를 기록하지 않는다.
  reads = null,
  cpuUsage = previous => process.cpuUsage(previous),
  memoryUsage = () => process.memoryUsage(),
  metrics = null,
}) {
  if (judgeCmd && !ai) throw new Error("감시AI 보고 실행기가 필요합니다");
  // 이름을 정하지 못하면(home 없음) 여기서 던진다 — 프로세스 이름을 바꾸기 전이다.
  const watchName = watchRunName({home, env});
  assertSingleWatch(spawn, watchName);
  metrics ??= createWatchReplayMetrics({memoryUsage});
  // 기록 쓰기·알림 전송은 여러 단계에서 불리고 원장 잠금이나 바닥 전송을 기다릴 수 있다.
  // 단계 구간과 별도로 호출 수·총시간·최대시간을 모은다.
  const io = {record:ioCounter(), send:ioCounter()};
  const rawRecord = record;
  record = timedCall(io.record, record, measure);
  sendAlert = timedCall(io.send, sendAlert, measure);
  const sendToRole = sendAlert;
  // 사용자에게 올라간 경보의 디코 글을 해결 때 '✅ 해결됨'으로 고치려고, 경보 id → 글 장부 id(발생마다 새 id)를 둔다.
  const userPosts = new Map();
  // 받은 home을 알림에도 넘긴다. 빠지면 비서 사본·알림 기록·글 장부가 기본 홈(운영)에 적힌다(2026-12-24 유출).
  // home을 받지 않은 호출은 지금처럼 ledgerHome()으로 정한다.
  const notifyHome = home ? {home} : {};
  // 그 글 장부 id로 올린 디코 글이 있는가. 장부를 못 읽으면 없는 것으로 본다(새 글 길의 중복 막기 키가 다시 막는다).
  const homeNow = () => home || ledgerHome();
  const hasUserPost = post => { try { return Boolean(readUserPosts(homeNow())[post]); } catch { return false; } };
  // postId: 넘김 글처럼 호출하는 쪽이 글 장부 id를 정할 때(재시작 뒤에도 같은 id로 글을 찾는다). 사용자 알림이면 notifyUser 결과를 돌려준다.
  sendAlert = (role, message, key, work, repo, alertKind, alertId, holdCode, level, targetRoles, postId,
    copyOnlyIfSent) => {
    if (role !== USER_RECIPIENT) return sendToRole(role, message);
    // 프로세스·메모리 경보는 한 사고(경보가 열린 시각)가 글 하나다. 키가 곧 글 장부 id라서 재시작 뒤에도 같은 글을 찾는다.
    const episode = alertKind === "프로세스";
    const post = postId ?? (alertId ? (episode ? key : `alert:${alertId}:${now()}`) : undefined);
    if (episode && hasUserPost(post)) {
      // 이 사고의 글이 이미 있다: 등급·기준이 바뀌어도 그 글만 고친다(새 글·멘션·맥 알림 없음).
      notifyUser(message, spawn, {...notifyHome, kind: "alert-update", tagRepo: repo, systemFallback: false, decision: {id: post, edit: message}});
      return;
    }
    // 사고 키는 한 번뿐이라 시간 창 없이 막는다. 다른 경보는 같은 id가 풀렸다 다시 뜰 수 있어 10분 창만 본다.
    // 최상위 감독의 놀고 있음은 비서 사본이 없다(kyle이 바로 보는 것). 그 밖의 놀고 있음은 사본을 남긴다.
    const topSupervisor = alertKind === "놀고 있음" && Array.isArray(targetRoles) && targetRoles.length > 0
      && targetRoles.every(target => isTopRole(parents, target));
    const sent = notifyUser(message, spawn, {...notifyHome, kind: "alert", ring: true, key, work, tagRepo: repo, alertKind,
      holdCode, level, targetRoles, topSupervisor, ...(copyOnlyIfSent ? {copyOnlyIfSent: true} : {}),
      dedupWindowMs: episode ? undefined : ALERT_DEDUP_WINDOW_MS, ...(post ? {decision: {id: post}} : {})});
    const errorText = sent.error;
    // 이번에 실제로 올린 메시지만 연결한다. 중복·정책 안 보냄 반환은 기존 연결(처음 올린 글)을 덮어쓰지 않는다.
    if (!errorText && post && sent.posted === true) {
      // 같은 경보로 글이 또 올라가면(묶음이 커짐 등) 앞 글도 기억해 해소 때 모두 고친다.
      const before = userPosts.get(alertId);
      const earlier = [...(before?.earlier ?? [])];
      if (before && before.post !== post) earlier.push({post: before.post, work: before.work, repo: before.repo});
      userPosts.set(alertId, {post, work, repo, earlier});
    }
    if (errorText) {
      const error = new Error(`사용자 알림 실패: ${errorText}`);
      error.delivery = "not-sent";
      throw error;
    }
    return sent;
  };
  const ocxRefresh = createOcxRefresher({record});
  // 새로고침을 하고 감시 출력에 한 줄 남긴다. 경보를 보낼지와는 별개다. 대상은 'openai를 쓰는 codex'뿐이다(codexBasis).
  const refreshOcxFor = ({role, session, entries, now}) => {
    const basis = codexBasis(entries, role);
    if (basis.reason === "not-codex") return null;
    // codex지만 openai라는 근거가 없으면 부르지 않고 원장도 쓰지 않는다. 경보에는 그 사실을 한 줄 붙인다.
    if (!basis.target) return {outcome: "skipped", reason: basis.reason};
    const result = ocxRefresh({entries, now, trigger: {role, session}});
    print(`[감시sh ${clockTime(now)}] ${session} ocx 사용량 새로고침: ${ocxAlertLine(result)}`);
    return result;
  };
  // 자동 재개가 처음 예약될 때(최종 429 화면)도 사용량을 먼저 새로 받는다. 예약 중인 세션은 한도 경보를 보내지 않으므로 결과는 원장과 감시 출력에 남는다.
  const rateLimitRetry = new RateLimitRetry({record, resume:resume429, onSchedule:refreshOcxFor});
  const mailDelivered = new Set();
  const mailWatch = sendMailReminder ? new MailWatch({record,collections,home,print,readLetters:readMailLetters,
    graceMs:mailUnreadGraceMs,hold:mailHold,send:(role,message,pid)=>{
    try { sendMailReminder(role,message,pid); mailDelivered.add(role); }
    catch (error) {
      if (error.delivery === 'sent') mailDelivered.add(role);
      throw error;
    }
  }}) : null;
  const queueResume = new QueueResume({record, sendEnter:sendQueueEnter, sleep, print,
    readScreen: session => { try { return readText(floor.read(session)); } catch { return null; } }});
  const choiceWatch = new ChoiceDialogWatch({record, copy:accountCopy, home:homeNow, now, print,
    sleep:ms=>sleep(ms,signal)});
  const dialogExcluded = dialogExclusion();
  const autoResume = new AutoContinueResume({record, sender:autoContinueResume, home:homeNow, print});
  const restoredChecked = collections.set();
  let roleStates = new Map();
  // 감독 세션의 화면 지문·생존 추적. 작업자 상태와 분리해 둔다 — 같은 맵에 넣으면 감독이 정체 AI·완료후보
  // 경로로 흘러든다. 유휴 판정(놀고 있음)과 죽은 감독 건너뛰기에만 쓴다.
  let supervisorStates = new Map();
  let startingSessions = new Set();   // 앞 순회에 막 시작했다고 봐준 세션(justStarted)
  let queuedStates = new Map();
  let idleStopStates = new Map();
  // 일시정지 중 작업 감지: 지난 순회 상태와, 이미 경보를 낸 hold(카드@역할@hold 진입 시각). 메모리에만 둔다.
  let holdWorkingStates = new Map();
  const holdWorkingAlerted = new Set();
  // 대기 시간 상한: 대기 실행마다 화면이 그대로인 시간(경보 id → 상태). 메모리에만 둔다(재시작하면 첫 판정에서 대기 표시 시각부터 이어 센다).
  let waitingCapStates = new Map();
  let waitingGoneStates = new Map();   // 사라진 대기 세션 → {generation, cycles, open, ended}(assessWaitingGone)
  let waitingCapJudged = false; // 켜진 뒤 대기 시간 상한을 한 번이라도 판정했는가(첫 판정만 대기 표시 시각부터 이어 센다)
  const pendingCompletions = new Map();
  // 재시작 첫 순회에 같은 경보를 다시 본내지 않게, 원장의 미해소 경보를 직전 상태로 복원한다.
  // 복원용 첫 원장 읽기도 기기 메모리 관측·울림 뒤로 둔다.
  let alertsSeeded = false;
  let activeAlerts = [];
  let processState = { processAlert: null, normalCycles: 0 };
  let lastProcessAt = -Infinity;
  const alertRecipients = new Map();
  // 슈퍼에게 보낸 열린 경보와 15분 넘김 여부(watch-super-first.mjs). 열린 경보 수만큼만 두고 풀리면 지운다.
  const superHandoffs = new SuperHandoffs();
  // 닫히는 경보에 연결된 사용자 글을 꺼내고 연결(userPosts·슈퍼 장부)을 지운다. 같은 글은 한 번만 담는다.
  // 프로세스 경보의 글은 사고 키로 장부에서 되찾는다(재시작으로 메모리의 연결이 사라져도 고친다).
  // 슈퍼 먼저 넘김 글도 같다: 원장 넘김 행에 저장한 글 장부 id로 되찾는다(닫히는 순간 장부를 한 번 읽는다).
  const takeUserPosts = (alert, where) => {
    const latest = userPosts.get(alert.id), handoffPost = superHandoffs.postOf(alert.id);
    userPosts.delete(alert.id);
    superHandoffs.drop(alert.id);
    // 넘김 글 뒤에 묶음이 커져 새 글이 올라간 경우의 앞 글(earlier)도 고친다.
    const linked = latest ? [...(latest.earlier ?? []), latest] : [];
    if (!latest && alert.kind === "프로세스" && hasUserPost(processPostKey(alert))) {
      linked.push({post: processPostKey(alert)});
    }
    if (handoffPost && !linked.some(item => item.post === handoffPost) && hasUserPost(handoffPost)) {
      linked.push({post: handoffPost, ...where()});
    }
    return linked;
  };
  const deliveryFailures = new Map();
  const pendingAlerts = new Map();
  // 보류 중인 경보(본인 알림 포함)의 마지막 기록: id → {recipient, code}. 같은 사람·같은 사유면 원장에 다시 쓰지 않는다.
  const heldReasons = new Map();
  // 사용자에게 보내려다 실패한 경보: id → {alert, route, tries, args(다시 보낼 때 그대로 쓸 sendAlert 인자), escalation(상신이었을 때)}.
  // 슈퍼 먼저였던 경보와 원장을 못 읽는 순회의 경보만 담는다. 열린 경보 수만큼만 남고, 3번 시도하거나 풀리면 지운다.
  const userRetries = new Map();
  const workerChecks = new Map();
  const scanSleeping = createSleepingScanner();
  const judgeFailures = new Map();
  // 점검 도구 전체 장애 경보(여러 대상이 잇달아 실패). 세션이 없는 경보라 대상별 경보와 따로 둔다. 성공한 점검이 하나라도 오면 닫는다.
  const TOOL_DOWN_ID = "ai-call:all";
  let toolDownAlert = null;
  // 감시 보고 저장소 정리가 연속으로 실패한 주기 수. 한 주기 실패는 알리지 않는다(원장 잠금 3주기 규칙과 같은 기준).
  let aiStoreFailures = 0;
  // 결정 목록을 못 읽은 연속 주기 수와 첫 실패 이유. 1~2주기는 조용하고 3주기째부터 '모름' 경보 1회(읽히면 해소).
  // 못 읽는 동안에도 답 대기 판정은 아무것도 빼지 않는다(2026-12-04: 옛 상주 감시기가 새 결정 행을 손상으로 버려 8시간 조용히 오탐).
  let decisionFailures = 0, decisionFailureWhy = "";
  // 목록은 읽었지만 일부 줄을 건너뛴 연속 주기 수와 마지막 건수·사유. 규칙은 위와 같다(3주기째 1회, 건너뜀이 없어지면 해소).
  // 목록을 통째로 못 읽은 주기는 건너뜀 여부를 모른다: 이미 연 경보는 그대로 두고(거짓 해소 방지),
  // 아직 열지 않았으면 연속이 끊긴 것으로 보고 처음부터 센다.
  let decisionSkips = 0, decisionSkipInfo = {};
  // 세션 목록을 못 읽은 연속 순회 수와 첫 실패 이유. 원장·카드를 못 읽어 목록을 보지 않은 순회에는 그대로 둔다.
  let sessionFailures = 0, sessionFailureWhy = "";
  // 목록과 받는 창 확인이 함께 실패한 시간(watch-tmux-down.mjs). 10분이면 사용자에게 장애당 한 번 알린다.
  const tmuxDown = new TmuxDown();
  // 감시 AI가 인터넷 없음으로 실패한 연속 횟수(호출 대상별). 깨어 있는 동안 3번 이어질 때만 알린다(잠긴 규칙 3, 2026-10-07).
  const offlineFailures = new Map();
  const progressWatch = new ProgressWatch();
  const supervisorHealth = new SupervisorHealth();
  const supervisorLimitCarry = new Map();
  let lastCycleAt = now();
  // lastCycleAt 뒤로 순회가 일한 시간(ms). 순회 시작 사이의 시간에서 빼야 멈춰 있던 시간이 남는다.
  let workedMs = 0;
  // 순회 도중 맥이 잠든 시간은 일한 시간이 아니다(KDN-TODO-1031). 깨어 있던 시계를 한쪽이라도 못 읽었으면 재는 시계(measured)로 센다.
  const awakeWork = (awakeAt, measured) => {
    const awakeEnd = awakeNow();
    return Number.isFinite(awakeAt) && Number.isFinite(awakeEnd) ? Math.max(0, awakeEnd - awakeAt) : measured;
  };
  let lastCycleRecordedAt = null;
  // 감독 본인에게 보낼 놀고 있음 1단 알림 중 사람이 그 창에서 입력 중이라 미룬 것. 경보가 열려 있는 동안 다음 주기에 다시 시도한다.
  const pendingNudges = new Map();
  let lastStaleNoticeAt = 0;
  const pendingStaleHeld = [], staleHolding = new Set();
  const notSentNoticeState = notSentState(), pendingNotSentHeld = [];
  const proceedNoticeState = {seeded: false, keys: new Set(), misses: new Map()}, pendingProceedHeld = [];
  let hierarchyHash = null;
  // 다음 주기가 쓸 최신 관계. 즉시 읽기는 이것만 바꾸고, 주기마다 관계표를 읽기 직전에 parents로 옮긴다.
  // 그래서 진행 중 주기의 parents는 그 주기 동안 바뀌지 않는다(새 Map으로 바꿔 끼우므로 붙잡힌 옛 Map도 그대로다).
  let latestParents = parents;
  // 읽은 관계표 원문을 파일 하나에 남긴다. 인계 finish가 그 사이 바뀐 표를 이것으로 확인한다. 못 써도 감시는 이어간다.
  const keepHierarchyText = loaded => {
    if (typeof loaded.text !== "string") return;
    try { saveHierarchySnapshot(homeNow(), loaded.text); }
    catch (error) { print(`[watch] 관계표 사본 저장 실패(감시는 계속한다): ${error.message}`); }
  };
  const hierarchyChanges = loadHierarchy && hierarchyPath && watchHierarchy ? watchHierarchy(hierarchyPath) : null;
  // 끝내라는 신호가 오면 감시 핸들·디바운스 타이머를 바로 닫는다(끝난 뒤 쌓인 변경을 기록하지 않는다).
  const closeHierarchyChanges = () => hierarchyChanges?.close();
  signal?.addEventListener("abort", closeHierarchyChanges, {once:true});
  // 관계표가 바뀌면(디바운스 뒤) 주기를 기다리지 않고 관계표만 다시 읽는다. 대기 중이든 순회 중 await 사이든 같다.
  // 화면 순회·감시AI·주기 기록은 하지 않는다. 기록 통계(io.record)를 섞지 않으려고 넘겨받은 record를 그대로 쓴다.
  // 실패(깨진 표·원장 잠금)는 한 줄만 남기고 지문·관계를 바꾸지 않는다 — 다음 주기 읽기가 판정·경보한다.
  hierarchyChanges?.onChange(() => {
    if (signal?.aborted || !hierarchyChanges.take()) return;
    try {
      const loaded = loadHierarchy();
      if (loaded.hash === hierarchyHash) return;
      keepHierarchyText(loaded);
      rawRecord({kind:"hierarchy-loaded",path:loaded.path,hash:loaded.hash,pid:process.pid,by:"watch"});
      latestParents = loaded.parents;
      hierarchyHash = loaded.hash;
    } catch (error) { print(`[watch] 관계표 즉시 읽기 실패(다음 주기에 다시 본다): ${error.message}`); }
  });
  let scopeSignature = null;
  const queuedAI = new Map();
  const completedAI = [];
  let activeAI = null;
  let lockFailures = 0;
  // 주기 기록은 5분에 한 번이라, 그 사이 주기들의 시간을 합계·최대로 모아 함께 남긴다.
  let timingWindow = null;
  let machineWindow = null;
  const screenCache = createWatchScreenCache({now});

  // 이번 주기에 차례 칸 때문에 사용자 대기로 뺀 업무(주기 기록에 남는다).
  let userTurnWaits = [];
  try { while (!signal?.aborted) {
    let began = null, awakeAt = null;
    // 원장 잠금(SQLITE_BUSY)은 원인이 식별된 실패다. 이번 주기만 건너뛰고 다음 주기에 다시 본다. 같은 오류가
    // 3주기 연속이면 멈추고 보고한다(잠긴 규칙 3). 2026-09-24 22:55: 잠금 오류 한 번에 감시가 종료됐다.
    try {
    const cycleAt = now();
    began = measure();
    awakeAt = awakeNow();
    const cpuAtStart = cpuUsage();
    // 순회 사이가 크게 벌어졌으면 맥북이 잠들었던 것이다. 잠들기 전후의 인터넷 없음은 이어진 실패로 세지 않는다.
    // 앞 순회가 일하느라 늦어진 것은 잠이 아니다. 순회가 일하는 도중에 잠든 시간은 workedMs에 없으므로 여기서 잠든 시간으로 남는다.
    const pausedMs = cycleAt - lastCycleAt - workedMs, slept = pausedMs > intervalMs * 3;
    if (pausedMs > Math.max(60_000, intervalMs * 3)) offlineFailures.clear();
    reads?.begin();
    holdTracker?.beginCycle();
    io.record.reset(); io.send.reset();
    // 원장·화면·AI보다 먼저 재고 그 자리에서 사용자에게만 울린다. 60초 거름 없음.
    let machineReadAt = began, machineSample = null;
    if (machineMemory) {
      machineSample = machineMemory.tick({now: cycleAt, record});
      machineWindow = accumulateMachineMemory(machineWindow, machineSample);
      machineReadAt = measure();
    }
    let entries = [], mailEntries = [];
    let ledgerError = null;
    try {
      entries = readEntries();
      mailEntries = entries;
    } catch (error) {
      ledgerError = error;
    }
    watchMetric(metrics, 'sample');
    const ledgerReadAt=measure();
    if (!alertsSeeded && !ledgerError) {
      // 기기 경보는 위의 전용 경로만 맡는다. 일반 경보의 승급·AI·해소 경로에는 넣지 않는다.
      const seeded = seedAlertState(entries);
      // 원장이 실제로 깨진 채 시작했으면 그동안 연 경보(원장·관계표·프로세스 메모리와 그 전달실패)는 원장에 남지 못했다.
      // 메모리의 것을 이어야 풀릴 때 해소되고, 아직 열려 있으면 되풀이해 알리지 않으며, 전달 실패 표시(deliveryFailures)도 지워져
      // 다음 장애를 다시 알린다.
      const restored = new Set(seeded.active.map(a => a.id));
      const unsaved = activeAlerts.filter(a => !restored.has(a.id));
      activeAlerts = [...seeded.active.filter(a => a.id !== 'machine:memory'), ...unsaved];
      // 첫 측정·울림은 이미 끝났다. 앞 감시기가 열어 둔 기기 경보는 전용 경로가 이어받아 정상 관측 뒤 닫힘만 남긴다.
      if (seeded.active.some(a => a.id === 'machine:memory')) {
        const handle = watchLedgerHandle(entries);
        machineMemory?.adopt?.(handle ? handle.lastOf('alert', 'machine:memory')
          : entries.findLast(e => e?.kind === 'alert' && e.id === 'machine:memory'));
      }
      processState = {processAlert: activeAlerts.find(a => a.id === 'process:memory') ?? null, normalCycles: 0};
      for (const [id, recipient] of seeded.recipients) if (id !== 'machine:memory') alertRecipients.set(id, recipient);
      // 재시작 전에 슈퍼에게 보낸 경보의 15분 시계와 넘김 여부를 이어받는다(위 seedAlertState 결과만 쓴다. 새 원장 읽기 없음).
      superHandoffs.seed(seeded.superFirst, cycleAt);
      // 재시작 전에 발송한 결정 목록 경보가 해소 없이 남아 있으면 그 장애를 이어받는다: 실패 횟수를 문턱으로 시작해
      // 실패가 이어지는 동안 경보가 후보에서 빠져 거짓 해소되거나 3주기 뒤 다시 발송되지 않게 한다.
      // 해소는 결정 목록을 실제로 읽은 주기에서만 난다. 새 원장 읽기는 없다(위 seedAlertState 결과만 쓴다).
      if (activeAlerts.some(a => a.id === "decisions:unreadable")) {
        decisionFailures = Math.max(decisionFailures, DECISION_UNREADABLE_CYCLES);
      }
      if (activeAlerts.some(a => a.id === "decisions:skipped")) {
        decisionSkips = Math.max(decisionSkips, DECISION_UNREADABLE_CYCLES);
      }
      if (activeAlerts.some(a => a.id === "sessions:unreadable")) {
        sessionFailures = Math.max(sessionFailures, SESSIONS_UNREADABLE_CYCLES);
        tmuxDown.told = seeded.toldUser.has("sessions:unreadable");
      }
      for (const a of activeAlerts) {
        if (a.held) {
          pendingAlerts.set(a.id, a);
          // 위 seedAlertState 결과만 쓴다(새 원장 읽기 없음). heldCode 칸이 없는 옛 줄은 처음 본 사유를 같은 사유로 받아들인다.
          heldReasons.set(a.id, {...seeded.held.get(a.id)});
          // 보류는 위 두 표로 옮겼다. 이어받은 경보에 남겨 두면 전달된 뒤의 기록에도 붙어 다음 재시작이 같은 경보를 또 보낸다.
          delete a.held;
        }
        // 열려 있던 작업자 죽음은 그 상태를 이어받는다. 비워 두면 여전히 죽어 있어도 첫 순회에 해소로 닫힌다(죽음은 산 것을 본 뒤에만 열린다).
        // 다시 살아 있거나, 그 사이 일부러 껐거나, 감시 대상에서 빠졌으면 이번 순회의 기존 판정이 닫는다.
        if (a.session && a.id === `death:${a.session}`) roleStates.set(a.session, {role: a.role, alive: false, deathActive: true});
        // 열려 있던 감독 모름도 이어받는다(위 seedAlertState 결과만 쓴다. 새 원장 읽기 없음).
        if (a.kind === '모름' && a.session && a.id === `supervisor-health:${a.session}`) {
          supervisorHealth.seedUnknown(a.session);
        }
        // 열려 있던 잠금막힘은 횟수를 이어받는다. 비워 두면 같은 잠금이 남아 있어도 첫 순회에 해소로 닫히고 3순회 뒤 다시 울린다.
        if (a.kind === '잠금막힘') holdTracker?.adoptLockAlert?.(a);
        if (a.id.startsWith('hold-working:')) holdWorkingAlerted.add(a.id.slice('hold-working:'.length));
        // 열려 있던 대기 세션 사라짐도 같은 세대면 이어받는다(이미 읽은 원장만 본다). 세션이 돌아왔거나 세대가 바뀌었으면 첫 순회에 닫힌다.
        if (a.session && a.id === waitingGoneId(a.session)) {
          const gone = restoredGone(lastLifecycle(entries, a.session), seeded.loggedAt.get(a.id));
          if (gone) waitingGoneStates.set(a.session, gone);
        }
        // 열려 있던 대기 시간 상한 경보는 재시작 뒤 처음 본 화면을 기준으로 이어 둔다(첫 순회에 닫혔다가 1시간 뒤 다시 울리지 않게).
        if (a.id.startsWith('waiting-cap:')) waitingCapStates.set(a.id, {digest:null, stillMs:0, clockText:null, alert:a});
        // 감시 AI를 켠 경우에만 미해소 점검 오류도 복원한다. 성공한 다음 점검이 닫는다.
        if (judgeCmd && a.kind === '감시AI오류' && a.id.startsWith('ai-call:')) {
          if (a.id === TOOL_DOWN_ID) toolDownAlert = a;
          else if (a.session) judgeFailures.set(a.id.slice('ai-call:'.length), a);
        }
      }
      choiceWatch.seed(activeAlerts, entries);
      alertsSeeded = true;
    }
    const sweepState = !ledgerError && sweepTick ? sweepTick() : {holding:false, alerts:[]};
    let hierarchyError = null;
    // 정리를 읽기 앞에 둬서, 줄이 바뀌면 같은 주기의 hierarchy-loaded가 새 표를 읽는다.
    if (pruneHierarchy && hierarchyPath && !ledgerError) {
      runDailyHierarchyPrune({entries, now:cycleAt, file:hierarchyPath, prune:pruneHierarchy,
        record, metrics, measure});
    }
    if (checkAutopilotExpiry && !ledgerError) {
      try { checkAutopilotExpiry({entries, now:cycleAt}); } catch (error) { console.error(`Autopilot 끝 시각 확인 실패(다음 주기에 다시 본다): ${error.message}`); }
    }
    // 즉시 읽기가 주기 사이에 바꾼 관계를 이번 주기의 관계로 가져온다.
    parents = latestParents;
    if (loadHierarchy) {
      let loaded = null;
      try { loaded = loadHierarchy(); }
      catch (error) {
        // JSON 오류 문구는 파일 일부를 줄바꿈째 싣기도 한다. 원장·본문에는 한 줄 200자로 줄여 둔다.
        const why = String(error?.message ?? error).replace(/\s+/g, " ").trim().slice(0, 200);
        hierarchyError = {id:"hierarchy:unreadable",kind:"모름",level:"AMBER",message:why,reason:why};
      }
      // 기록은 읽기와 따로 둔다. 원장 잠금(SQLITE_BUSY)은 관계표 탓이 아니므로 바깥 잠금 경로가 이 주기를 건너뛰고
      // 다음 주기에 다시 기록한다(2026-12-11 hierarchy:unreadable 오분류). 기록하기 전에는 지문·관계를 바꾸지 않는다.
      if (loaded && loaded.hash !== hierarchyHash) {
        let recorded = true;
        keepHierarchyText(loaded);
        try { record({kind:"hierarchy-loaded",path:loaded.path,hash:loaded.hash,pid:process.pid,by:"watch"}); }
        catch (error) {
          if (isDatabaseBusy(error)) throw error;
          recorded = false;
          print(`[watch] hierarchy-loaded 기록 실패(다음 주기에 다시 본다): ${error.message}`);
        }
        if (recorded) {
          parents = latestParents = loaded.parents;
          hierarchyHash = loaded.hash;
        }
      }
    }
    // 순회 도중 파일이 바뀌면 hierarchyHash는 앞서 간다. 주기 기록에는 이 주기의 parents와 짝인 지문을 적는다.
    const cycleHierarchyHash = hierarchyHash;
    let cards = null;
    let cardError = null;
    let scope = null;
    let works = [], supervisorScope = null;
    if (readCards && !ledgerError) {
      try {
        // 워크 owner는 확정된 역할 인계를 따라 지금 책임 감독으로 바꿔 쓴다. 옛 감독 이름 그대로면 감독 점검 범위와
        // 할 일 판정에서 이어 맡은 감독이 빠졌다(PR #99 검수 2). 원장의 owner 원문은 바꾸지 않는다.
        cards = readCards(); works = readWorks().map(w => withEffectiveOwner(w, entries));
        entries = projectEntries(entries, cards);
        // 대기 표시로 뺀 실행(waitingSessions)은 같은 한 번의 훑기에서 함께 받는다. sessions·entries는 그대로다.
        scope = buildWatchScope(cards, entries, parents, works, {waiting:true});
        supervisorScope = buildSupervisorScope(cards, entries, parents, works);
      }
      catch (error) { cardError = error; scope = null; supervisorScope = null; }
    }
    let alertIdentity = null;
    const workOfAlert = alert => workKeyOfAlert(alert, alertIdentity ??= taskIdentity(cards ?? []), works);
    const repoOf = alert => repoOfAlert(alert, alertIdentity ??= taskIdentity(cards ?? []));
    // 닫힌 경보에 연결된 사용자 디코 글을 모두 고친다(새 글·멘션 없음). 고칠 글이 없으면 아무것도 보내지 않는다.
    // 열린 경보가 10배여도 이번 주기에 닫힌 경보와 거기 연결된 글 수만큼만 든다.
    const closeUserPosts = (alert, text, edit = text) => {
      const head = `[감시sh ${clockTime(cycleAt)}] `;
      const where = () => ({work: workOfAlert(alert), repo: repoOf(alert)});
      for (const posted of takeUserPosts(alert, where)) {
        notifyUser(head + text, spawn, {...notifyHome, kind: "alert-resolved", work: posted.work, tagRepo: posted.repo,
          systemFallback: false, decision: {id: posted.post, edit: head + edit}});
      }
    };
    // 세션 목록 조회 실패는 '모두 죽음'이 아니라 모름이다. 카드를 못 읽은 순회와 같이 관찰을 통째로 쉰다(종료 의심·해소·재개 취소 없음).
    let sessionError = null, liveItems = [];
    if (!ledgerError && !cardError) {
      try { liveItems = listSessions(floor, screenCache); sessionFailures = 0; sessionFailureWhy = ""; }
      catch (error) {
        if (isDatabaseBusy(error)) throw error;
        sessionError = error; scope = null; supervisorScope = null;
        sessionFailures++;
        sessionFailureWhy ||= String(error?.why || (error?.message ?? error)).split("\n")[0].slice(0, 120);
      }
    }
    const observationError = ledgerError || cardError || sessionError;
    const observedSessions = scope ? new Set([...scope.sessions,...supervisorScope.sessions]) : null;
    // 다음 수집은 실제 감시 역할의 문맥만 준비한다. 새 역할은 이번 수집의 기존 해석을 쓴다.
    if (observedSessions) rememberObservedRoles?.([...observedSessions].map(session => session.slice(6)));
    const currentAI = job => !observationError && (!observedSessions || observedSessions.has(job.candidate.session))
      && job.responsibility === watchResponsibility(job.candidate.role,cards??[],entries,parents,job.candidate.source,works);
    if(!observationError) {
      for(const [role,job] of queuedAI)if(!currentAI(job))queuedAI.delete(role);
      if(activeAI&&!currentAI(activeAI))activeAI.controller.abort();
    }
    let aiStoreError=null;
    let aiStoreFailed=false;
    if (scope) {
      const signature = JSON.stringify([[...scope.sessions].sort(),[...supervisorScope.sessions].sort()]);
      if (signature !== scopeSignature) {
        record({kind:'watch-scope',by:'watch',pid:process.pid,sessions:[...scope.sessions].sort(),supervisorSessions:[...supervisorScope.sessions].sort()});
        scopeSignature = signature;
      }
      try {
        ai?.reports.retire(entries,cards,parents,works);
      }
      // retryHeld는 감독 한도·선택 창 판정(suppressedSupervisorAI) 뒤에서 실행한다.
      catch { aiStoreFailed=true; }
      for (const [key,failure] of judgeFailures) if (!observedSessions.has(failure.session)) judgeFailures.delete(key);
      // 끝났거나 다른 역할로 넘어간 카드는 다시 점검하지 않아 성공으로 닫힐 수 없다. 이 역할에 배정됐고
      // 완료가 기록되지 않은 카드의 것만 남긴다(진행 점검이 카드를 고르는 기준과 같다: watch-progress.mjs).
      // 감시 범위(scope)로 가르지 않는다: 진행 점검은 범위에서 빠진 카드도 부를 수 있어, 닫았다가 다시 울리게 된다.
      // 복원한 경보에는 source가 없어 열쇠로 가른다. 데이터가 10배면? 열린 진행 점검 오류가 있는 순회에만 그 건수 × 카드 수만큼 비교하고,
      // 저장한 사실을 못 쓸 때도 그 카드들을 가리키는 사건과 인계만 읽는다(원장 전체를 읽지 않는다).
      const progressFailures = [...judgeFailures].filter(([key]) => key.startsWith('progress:'));
      if (progressFailures.length) {
        const identity = taskIdentity(cards);
        // 오류와 그 경보 줄에는 점검한 카드의 정식 주소가 있다. 주소 칸이 없던 옛 줄에서 복원한 오류만 짧은 ID가 한 카드를 가리키는 동안 적어 둔다.
        // 뒤에 다른 저장소에 같은 짧은 ID 카드가 생겨도 그 카드로 읽지 않는다.
        for (const [, failure] of progressFailures) failure.executionKey ??= identity.resolve(failure.taskId).key;
        const names = (card, failure) => failure.executionKey ? card.key === failure.executionKey
          : card.key === failure.taskId || card.id === failure.taskId;
        const assigned = cards.filter(card => card.status === 'assigned'
          && progressFailures.some(([, f]) => names(card, f)));
        const facts = watchLedgerHandle(entries)?.facts.mailboxTask ? null : watchScopeFacts(entries, cards);
        const rows = facts ? null : identity.project(watchCardEntries(entries, assigned));
        const openFor = (card, role) => {
          const fact = facts?.cards.get(card); // 저장한 사실에는 배정된 카드가 모두 있다
          if (facts) return fact?.role === role && Boolean(fact.sent);
          return effectiveCardRole(card, rows, identity) === role
            && openTaskIds(rows, role).includes(identity.taskIdFor(card));
        };
        for (const [key, failure] of progressFailures)
          if (!assigned.some(card => names(card, failure) && openFor(card, failure.role))) judgeFailures.delete(key);
      }
      for (const key of offlineFailures.keys()) if (!observedSessions.has(`kadan-${key.split(':')[1]}`)) offlineFailures.delete(key);
      // 대상 제외는 사망/회복이 아니다. 이전 비교·AI 결과와 알림을 조용히 퇴역시킨다.
      for (const session of roleStates.keys()) if (!scope.sessions.has(session)) roleStates.delete(session);
      for (const session of supervisorStates.keys()) if (!supervisorScope.sessions.has(session)) supervisorStates.delete(session);
      for (const session of supervisorLimitCarry.keys()) if (!supervisorScope.sessions.has(session)) supervisorLimitCarry.delete(session);
      // 재시작 뒤에도 실제 호출 시각을 재사용한다. 예전 지문 없는 기록은 추측하지 않는다.
      const handle = watchLedgerHandle(entries), savedRequests = handle?.fold('requests');
      // 원장이 10배여도 세션별 마지막 요청을 읽는다. 미래 시각 기록만 같은 세션 이력에서 다시 고른다.
      const requests = savedRequests ? [...savedRequests].flatMap(([session, max]) =>
        Date.parse(max.t) <= cycleAt ? [max] : handle.kind(['watch-ai-request'], {key:session})) : entries;
      for(const request of requests)if(request.kind==='watch-ai-request'&&request.source!=='supervisor-health'&&request.evidenceDigest){
        const at=Date.parse(request.t),previous=workerChecks.get(request.session);
        if(Number.isFinite(at)&&at<=cycleAt&&(!previous||at>previous.at))workerChecks.set(request.session,
          {at,responsibility:request.responsibility,evidenceDigest:request.evidenceDigest});
      }
      for (const session of workerChecks.keys()) if (!scope.sessions.has(session)) workerChecks.delete(session);
      activeAlerts = activeAlerts.filter(alert => {
        // 큐 대기 경보의 수명은 scope가 아니라 화면 문구가 정한다 — 여기서
        // 퇴역시키면 scope 밖 세션에서 매 주기 알림이 다시 울린다.
        if (alert.kind === '큐대기') return true;
        // 일시정지 중 작업은 hold 역할이라 처음부터 scope 밖이다. 퇴역 기록(감시제외)을 남기지 않는다.
        if (alert.kind === '일시정지중작업') return true;
        // 대기 표시 실행은 처음부터 scope 밖이다. 이 경보의 수명은 화면·대기 표시가 정한다(아래 assessWaitingStops) —
        // 여기서 퇴역시키면 같은 정지 화면이 매 주기 새 경보로 다시 울린다.
        if (alert.kind === '대기중정지' || alert.kind === '대기중장기정지') return true;
        // 선택 창은 감시 범위 밖 역할(대기 표시·미발령)의 화면에서도 본다. 수명은 화면이 정한다(watch-choice-dialog.mjs).
        if (alert.kind === CHOICE_DIALOG_KIND) return true;
        if (!alert.session || observedSessions.has(alert.session)) return true;
        recordAlert(record, {...alert, kind:'감시제외'}, null, false, true);
        alertRecipients.delete(alert.id); deliveryFailures.delete(alert.id);
        // 보류·재시도도 잊는다(흡수·해소와 같다). 남으면 같은 경보가 새로 열릴 때 보류 재시도로 읽힌다.
        userRetries.delete(alert.id); pendingNudges.delete(alert.id); pendingAlerts.delete(alert.id);
        // 새 글·우편은 없다. 이미 올라간 사용자 글만 열린 모양으로 남지 않게 고친다.
        closeUserPosts(alert, closedPostText(alert, '감시제외'));
        return false;
      });
    }
    const preparedAt=measure();
    const roles = observationError
      ? { observations: new Map(), liveSessions: new Set(), screenAlerts: [] }
      : collectRoles(floor, entries, observedSessions, cards, {screenCache, hookHome: home || null, liveItems,
          supervisorSessions: supervisorScope?.sessions});
    const observedAt=measure();
    // otherMs를 단계별로 나눈다. 감시AI 응답은 주기가 기다리지 않으므로 여기 들어가지 않는다
    // (응답 시간은 watch-ai-call의 durationMs에 따로 남는다).
    const stages={};let lapAt=observedAt;
    const lap=name=>{const at=measure();stages[name]=at-lapAt;lapAt=at;};
    const scoped = scope ? [...roles.observations].filter(([s])=>scope.sessions.has(s)) : [...roles.observations];
    // 죽은 세션만 확인한다: 일부러 끈 것이면 작업자 감시도 죽음 경보를 내지 않는다(감독 점검과 같은 판정).
    // 방금까지 살아 있던 세션이 사라졌거나 PID가 어긋났으면 재시작 틈인지도 본다(assessRoles가 한 순회만 봐준다).
    // 직전 순회의 상태는 아래에서 이번 순회 값으로 바뀌므로 여기서 본다(감독의 상태는 supervisorStates에 있다).
    const lostNow = o => o.alive===false || (o.expectedPid!=null && String(o.pid)!==String(o.expectedPid));
    const vanished = (s,o) => (roleStates.get(s)?.alive===true || supervisorStates.get(s)?.alive===true) && lostNow(o);
    const gapBySession = new Map();
    const inRestartGap = (s,o) => {
      if (!vanished(s,o)) return false;
      if (!gapBySession.has(s)) gapBySession.set(s, restartUnderway({session:s, alive:o.alive, expectedPid:o.expectedPid,
        home:homeNow(), readEntries}));
      return gapBySession.get(s);
    };
    // 앞 순회에 막 시작했다고 봐준 세션은 그 1분이 끝날 때까지 이어서 확인한다. 이미 열린 죽음은 앞 상태가 살아 있음이 아니라 해당 없다.
    const startedAt = new Map(liveItems.map(item => [item.session, item.created]));
    const startingNow = new Map();
    const inStartGap = (s,o) => {
      if (!vanished(s,o) && !(startingSessions.has(s) && lostNow(o))) return false;
      if (!startingNow.has(s)) startingNow.set(s, justStarted({session:s, seen:o, created:startedAt.get(s),
        now:cycleAt, floor, readEntries}));
      return startingNow.get(s);
    };
    const workerObservations = new Map(scoped.map(([s,o]) => o.alive===false && intendedStop(entries,s) ? [s,{...o,stoppedOnPurpose:true}]
      : inRestartGap(s,o) ? [s,{...o,restarting:true}]
      : inStartGap(s,o) ? [s,{...o,starting:true}]
      : [s,o]));
    // 감독 응답 점검도 같은 틈을 그 순회 한 번만 봐준다. 다음 순회에는 직전 상태가 살아 있음이 아니라서 저절로 빠진다.
    // 이미 열린 감독 죽음·모름은 봐주지 않는다(봐주면 닫혔다 다시 울린다).
    const supervisorGaps = new Set([...(supervisorScope?.sessions ?? [])].filter(s => {
      const o = roles.observations.get(s);
      return o && !activeAlerts.some(a => a.id === `supervisor-health:${s}`) && (inRestartGap(s,o) || inStartGap(s,o));
    }));
    if (!observationError) startingSessions = new Set([...startingNow].filter(([, starting]) => starting).map(([s]) => s));
    // 사람 선택 창(watch-choice-dialog.mjs): 읽은 모든 역할 화면에 결정식 판정을 돌린다. 슈퍼감독·비서(excluded)는 계정 창만 다룬다.
    // 계정 창은 조건이 맞으면 여기서 자동 선택한다(자동 행동 보류 중에는 누르지 않는다). 슈퍼감독 프로필 표는 창이 보인 주기에만 필요하고,
    // 원장 길이가 그대로면 다시 만들지 않는다(dialogExclusion — 거르지 않은 원장 배열 mailEntries의 길이가 기준이다).
    const choice = observationError ? {alerts:[], sessions:new Set(), handled:new Set()} : await choiceWatch.tick({
      observations:roles.observations, entries, elapsedMs:cycleAt-lastCycleAt, intervalMs, slept, autoAllowed:!sweepState.holding,
      at:cycleAt, excluded:role=>dialogExcluded(role,mailEntries,parents)});
    // 선택 창이 보인 화면에는 재개 우편·큐 Enter를 넣지 않는다(전송 쪽 검사와 별개로 판정 대상에서도 뺀다).
    const actionable = choice.sessions.size ? new Map([...workerObservations].filter(([s])=>!choice.sessions.has(s))) : workerObservations;
    // 자유 세션(solo)의 429 재개 대상은 따로 넘긴다. 작업자 범위(actionable)에 섞으면 같은 값을 쓰는 큐 재개까지 solo에 닿는다.
    // 이번 순회가 이미 읽은 원장의 접힌 프로필 표만 본다(새 원장 읽기·쓰기 없음).
    let soloProfiles = null;
    const isSoloRole = role => (soloProfiles ??= superProfiles(entries)).get(role) === 'solo';
    const soloObservations = observationError || !scope ? new Map() : new Map([...roles.observations].filter(([s,o]) =>
      o.alive && !scope.sessions.has(s) && !choice.sessions.has(s) && isSoloRole(o.role)));
    const retrySessions = observationError || !scope || sweepState.holding ? new Set() : rateLimitRetry.tick({
      observations:actionable, soloObservations, tasks:scope.entries, entries, retryEntries:mailEntries, now:cycleAt,
      fresh:(session,seen,execution,fingerprint)=> {
        const solo=soloObservations.has(session);
        try {
          // solo는 사람이 직접 쓰는 창이다: 최근 입력·기록보기 중이면 원장을 읽기 전에 미룬다(전송 직전 검사는 guardedSend가 또 한다).
          // 보류 코드만 미룬다. 연결·프로세스 확인 실패 같은 다른 오류는 그대로 보내 보고 전달 실패로 닫는다(끝없이 미루지 않게).
          const held=solo?floor.notificationHold?.(session,{humanIdleMs:humanIdleMsFor({roleProfile:'solo'})}):null;
          if(held&&isNotificationHold({...held,delivery:'not-sent'}))return 'held';
          const currentCards=readCards(), currentRaw=readEntries();
          const currentEntries=projectEntries(currentRaw, currentCards);
          if(solo){
            if(superProfiles(currentEntries).get(seen.role)!=='solo')return false;
          }else{
            const currentScope=buildWatchScope(currentCards,currentEntries,parents,readWorks().map(w=>withEffectiveOwner(w,currentEntries)));
            const currentTasks=currentScope.entries.filter(e=>e.role===seen.role);
            // 실행 키로 대조한다: 그 사이 같은 짧은 ID의 카드가 생기면 같은 실행도 taskId 표기가 정식 키로 바뀐다.
            if(currentTasks.length!==1||(currentTasks[0].executionKey??currentTasks[0].taskId)!==execution)return false;
          }
          // 손잡이면 재개를 실제로 확인하는 이 순간에만 발령 기록을 읽는다(주기마다 읽지 않는다).
          // 원장이 10배면 이 확인 한 번이 읽는 발령 건수가 10배다.
          const lastInput=list=>watchEntries(list,['send']).findLast(e=>e.kind==='send'&&e.transport!=='mailbox'&&e.role===seen.role);
          // 주소 해석 전 원문으로 비교한다: 카드가 늘어 표기만 바뀐 같은 발령을 새 입력으로 읽지 않는다.
          if(JSON.stringify(lastInput(mailEntries))!==JSON.stringify(lastInput(currentRaw)))return false;
          // 방금 다시 읽은 카드를 함께 넘겨 같은 수집에 붙은 역할 상태를 쓴다(원장을 한 번 덜 훑는다). 그 상태는 이 수집·이 카드 배열에만
          // 맞고 하나라도 다르면 원장을 훑으므로 낡은 세대로 재개하지 않는다. 카드 목록은 여기서 읽는 칸(생존·PID·시작 시각·화면)을 바꾸지 않는다.
          const current=collectRoles(floor,currentEntries,new Set([session]),currentCards,{hookHome:home||null})
            .observations.get(session);
          // 시작 시각까지 본다: 끈 뒤 새로 띄운 세션이 같은 PID를 받아도 이전 세대의 재개를 보내지 않는다.
          if(!current?.alive || String(current.pid)!==String(seen.pid) || String(current.expectedPid)!==String(seen.pid) ||
            current.startedAt!==seen.startedAt)return false;
          // 같은 세션인데 화면만 못 읽었다. collectRoles는 읽기 실패를 screenError로 담고, 감독은 빈 글자로 둔다.
          if(current.screenError!=null || typeof current.screen!=='string' || current.screen.trim()==='')return 'error';
          return terminal429(current.screen,cycleAt)?.fingerprint===fingerprint;
        // 확인 중 오류는 상태 변경(false)과 다르다: 보내지 않고 다음 순회에 다시 예약하게 한다(watch-rate-limit.mjs).
        } catch { return 'error'; }
      },
    });
    lap('rateLimit');
    // 명시 큐 배너는 AI 판정 없이 결정식으로 먼저 처리한다. Enter를 보낸 세션은 이번 주기의 정체·AI 판정에서 뺀다.
    const queueHandled = observationError || !scope || sweepState.holding ? new Set() : await queueResume.tick({
      observations:actionable, tasks:scope.entries, cards:cards??[], entries, now:cycleAt, openAlerts:activeAlerts,
      fresh:(session,seen,task,fingerprint)=> {
        try {
          const currentCards=readCards();
          const currentEntries=projectEntries(readEntries(), currentCards);
          const currentWorks=readWorks().map(w=>withEffectiveOwner(w,currentEntries));
          const currentScope=buildWatchScope(currentCards,currentEntries,parents,currentWorks);
          const currentTasks=currentScope.entries.filter(e=>e.role===seen.role);
          // 실행 키로 대조한다: 그 사이 같은 짧은 ID의 카드가 생기면 같은 실행도 taskId 표기가 정식 키로 바뀐다.
          const executionOf=e=>e.executionKey??e.taskId;
          if(currentTasks.length!==1||executionOf(currentTasks[0])!==executionOf(task))return false;
          // 모름·결과 확인 대기로 바뀐 카드도 감시 범위에는 남으므로 실행 중인지 따로 본다.
          if(taskIdentity(currentCards).resolve(task.taskId,task.executionKey).card?.activity!=='running')return false;
          const current=collectRoles(floor,currentEntries,new Set([session]),null,{hookHome:home||null})
            .observations.get(session);
          if(!current?.alive || String(current.pid)!==String(seen.pid) ||
            String(current.expectedPid)!==String(seen.pid) || current.startedAt!==seen.startedAt)return false;
          // 같은 세션인데 화면만 못 읽었다(429 재확인과 같은 구분).
          if(current.screenError!=null || unreadableScreen(current.screen))return 'error';
          return queuedInputBanner(current.screen)?.fingerprint===fingerprint;
        // 확인 중 오류는 상태 변경(false)과 다르다: Enter도 기록도 없이 다음 순회에 다시 본다(watch-queue-resume.mjs).
        } catch (error) { return {error: error?.name}; }
      },
    });
    lap('queueResume');
    // 명시 큐 배너가 결정식으로 처리 중인 세션(Enter를 보냈거나 '입력큐' 경보를 낸 세션)은 같은 화면을 두고
    // 정체 AI 판정·'큐대기'를 겹쳐 올리지 않는다. 한 배너에 경보 셋(입력큐·큐대기·정체)이 나가던 중복(2026-10-05).
    const queueSessions = new Set([...queueHandled, ...(queueResume.alerts ?? []).map(a => a.session)]);
    // 자동 계속 멈춤 1회 재개(watch-auto-continue-resume.mjs): 읽은 모든 역할 화면(감독·슈퍼감독·대기 표시 포함)에 결정식 판정을 돌려
    // 같은 멈춤당 1회 재개 문구를 보낸다. 한 주기에 한 세션에는 재개 신호 하나만: 선택 창·429 재개·입력 큐가 걸린 세션은 뺀다.
    // 보낸 세션(resumedSessions)은 이번 주기에 같은 멈춤 경보를 새로 열지 않고 정체·멈춤·감시AI 판정에서도 뺀다.
    // 원장은 이미 읽은 배열(mailEntries)만 쓴다(새 원장 읽기 없음).
    // 일시정지(hold) 카드만 맡은 역할은 사람이 세워 둔 것이라 보내지 않는다(일시정지 중 작업 감지와 같은 분류 holdOnlyRoles).
    // 이 경로는 하위 역할을 둔 감독도 같이 본다(감독 집합을 비워 넘긴다 — 일시정지 중 작업 감지의 감독 제외는 그대로다).
    // 인계받은 카드는 저장된 담당이 선임으로 남으므로 지금 담당도 함께 본다. 원장은 이번 순회가 이미 읽은 entries를 쓴다.
    const currentRoleIn = list => {
      const identity = taskIdentity(list ?? []);
      return card => effectiveCardRole(card, entries, identity);
    };
    const holdSessions = [...resumeBlockedRoles(cards, currentRoleIn(cards))].map(role => `kadan-${role}`);
    const resumedSessions = observationError ? new Set() : autoResume.tick({
      observations:roles.observations, entries:mailEntries, now:cycleAt, autoAllowed:!sweepState.holding,
      // 관찰 뒤 걸린 hold: 실제로 보내기로 정한 세션에만 카드 요약을 한 번 다시 읽는다(전송 주기에만, 429 재개의 재확인과 같은 읽기).
      pausedNow:readCards ? role => {
        const latest = readCards();
        return resumeBlockedRoles(latest, currentRoleIn(latest)).has(role);
      } : null,
      blocked:new Set([...choice.sessions, ...retrySessions, ...queueSessions, ...holdSessions])});
    // 재개 문구가 입력창에 남은 세션은 입력창을 비운 화면으로 경보 판정만 한다(같은 멈춤 경보가 닫히지 않게). 관찰 원본은 그대로 둔다.
    const draftScreens = observationError ? new Map() : autoResume.drafts;
    const withoutDrafts = map => draftScreens.size === 0 ? map
      : new Map([...map].map(([s, o]) => draftScreens.has(s) ? [s, {...o, screen:draftScreens.get(s)}] : [s, o]));
    const openAlertIds = new Set(activeAlerts.map(a => a.id));
    // 이미 열려 있던 경보는 그대로 이어 둔다: 빼면 중복 막기가 해소로 읽어 '해소됨' 뒤 다시 울린다.
    const resumedQuiet = a => resumedSessions.has(a.session) && !openAlertIds.has(a.id);
    const roleAssessment = observationError
      ? { states: roleStates, alerts: [] }
      : assessRoles(
          roleStates,
          withoutDrafts(workerObservations),
          cycleAt - lastCycleAt,
          intervalMs,
          stallN,
          slept,
          openAlertIds
        );
    roleStates = roleAssessment.states;
    // 보안필터 경보에 현재 실행 연결을 붙인다: 이 역할의 열린 발령이 하나일 때만(여럿이면 추측하지 않는다).
    if (scope) roleAssessment.alerts = roleAssessment.alerts.map(a => {
      if (a.kind !== '보안필터') return a;
      const tasks = [...new Set(scope.entries.filter(e => e.role === a.role && e.taskId).map(e => e.taskId))];
      return tasks.length === 1 ? {...a, taskId: tasks[0]} : a;
    });
    // 감독 세션은 지문·생존만 추적한다. 여기서 나온 경보(죽음 등)는 쓰지 않는다 — 감독의 죽음·PID는
    // supervisorHealth가, 유휴는 assessSupervisorIdle이 이 상태로 판단한다.
    if (!observationError && supervisorScope) {
      const supervisorObservations = new Map([...roles.observations].filter(([s]) => supervisorScope.sessions.has(s) && !scope.sessions.has(s)));
      supervisorStates = assessRoles(supervisorStates, supervisorObservations, cycleAt - lastCycleAt, intervalMs, stallN, slept).states;
    }
    // 감독·슈퍼감독 사용 한도(Claude·Codex·agy) 결정식 판정:
    // 한도가 잡힌 감독은 '한도' 경보 1회만 올리고 놀고 있음(1·2단)·감독 관찰AI를 억제한다(자동 재개·자동 교대 없음).
    // 교대 명령 한 줄(`kadan swap`)은 아래 한도 경보 구간에서 안내로만 붙인다.
    const supervisorLimitAlerts = observationError || !supervisorScope
      ? []
      : assessSupervisorLimits(supervisorScope.sessions, roles.observations, {
          excludedSessions: new Set([...(scope?.sessions ?? []), ...choice.handled]),
          activeAlerts,
          carryCounts: supervisorLimitCarry,
        });
    const supervisorLimitSessions = new Set(supervisorLimitAlerts.map(a => a.session));
    const suppressedSupervisorAI = new Set([...choice.handled, ...supervisorLimitSessions]);
    // 보류된 감시AI 보고 재발송은 감독 한도·선택 창 판정 뒤 실행해, 이미 한도인 감독의 과거 응답장애 보고를 취소한다.
    if (scope) {
      if (!aiStoreFailed) {
        try { ai?.reports.retryHeld?.(entries, parents, { suppressedSupervisorSessions: suppressedSupervisorAI }); }
        catch { aiStoreFailed = true; }
      }
      // 한 주기 실패는 알리지 않고 다음 주기에 다시 한다. 3주기 연속이면 알린다.
      if (aiStoreFailed) {
        if (++aiStoreFailures >= 3) aiStoreError = { id: 'watch-ai:store', kind: '감시AI오류', level: 'AMBER', role: '감시 보고 저장소', reason: 'report-error' };
      } else {
        aiStoreFailures = 0;
      }
    }
    // 한도·선택 창에 진입한 감독의 진행 중·대기 중 관찰AI를 즉시 중단하고, 뒤늦은 결과·기존 감시AI오류도 억제한다.
    if (!observationError && suppressedSupervisorAI.size > 0) {
      for (const [role, job] of queuedAI) {
        if (job.candidate.source === 'supervisor-health' && suppressedSupervisorAI.has(job.candidate.session)) queuedAI.delete(role);
      }
      if (activeAI?.candidate.source === 'supervisor-health' && suppressedSupervisorAI.has(activeAI.candidate.session)) {
        activeAI.suppressedByLimit = true;
        activeAI.controller.abort();
      }
      for (const [key, failure] of judgeFailures) {
        if ((failure.source === 'supervisor-health' || key.startsWith('supervisor-health:')) && suppressedSupervisorAI.has(failure.session)) {
          judgeFailures.delete(key);
        }
      }
      for (const key of offlineFailures.keys()) {
        if (key.startsWith('supervisor-health:') && suppressedSupervisorAI.has(`kadan-${key.split(':')[1]}`)) offlineFailures.delete(key);
      }
    }
    const aiRecipients = new Set();
    for(const {job,result} of observationError?[]:completedAI.splice(0)) {
      if(!currentAI(job)||result.reason==='cancelled'||job.suppressedByLimit
        ||(job.candidate.source==='supervisor-health'&&suppressedSupervisorAI.has(job.candidate.session)))continue;
      for(const recipient of result.deliveredRecipients||[])aiRecipients.add(recipient);
      if(result.deliveredRecipients?.length)print(`[${watchAILabel(job.candidate.source)}] ${job.candidate.role} 보고 전달 → ${result.deliveredRecipients.join(', ')} (호출 ${result.requestId})`);
      // 같은 실행의 열린 진행 점검 오류가 있으면 그 키를 이어 쓴다: 다른 저장소에 같은 짧은 ID 카드가 생기면 같은 실행의
      // 표기가 `a`에서 `r/a`로 바뀌어, 새 키로만 보면 앞서 연 경보를 닫지 못하고 하나 더 연다.
      const execution=job.candidate.source==='progress'?job.candidate.executionKey:null;
      const errorKey=(execution&&[...judgeFailures].find(([key,f])=>key.startsWith('progress:')&&f.role===job.candidate.role
        &&f.executionKey===execution)?.[0])||job.key;
      const failure=(reason,run=null)=>judgeFailures.set(errorKey,{id:`ai-call:${errorKey}`,kind:'감시AI오류',level:'AMBER',role:job.candidate.role,
        session:job.candidate.session,taskId:job.candidate.taskId,source:job.candidate.source,reason,
        ...(job.candidate.executionKey?{executionKey:job.candidate.executionKey}:{}),
        ...(run?{failCount:run.count,failMinutes:Math.floor((cycleAt-run.since)/60_000)}:{}),
        ...(reason==='report-missing'&&machineSample?{machine:machineSample}:{}),
        ...(result.verdict?{judgeVerdict:result.verdict,judgeDeliveredTo:result.deliveredRecipients??[],...(result.judgeNotify?{judgeNotify:true}:{})}:{})});
      // 인터넷 없음·잠자기는 알리지 않고 다음 정기 점검에 다시 부른다. 이전 알림은 그대로 둔다(성공해야 풀린다).
      if(OFFLINE_REASONS.has(result.reason)){
        const count=result.reason==='network'?(offlineFailures.get(job.key)??0)+1:0;
        offlineFailures.set(job.key,count);
        if(count>=3)failure('network');
        continue;
      }
      offlineFailures.delete(job.key);
      if(result.ok){
        // 건너뛴 점검(책임이 사라져 요청을 만들지 않음)은 성공한 점검이 아니다. 열린 경보를 닫지 않는다.
        if(!result.skipped){
          judgeFailures.delete(errorKey);toolDownAlert=null;
          // 진행 점검은 정체가 풀린 역할에만 부른다. 성공했으면 더 부르지 않을 정체 점검의 오류도 함께 닫는다.
          if(job.candidate.source==='progress')judgeFailures.delete(`stall:${job.candidate.role}:`);
        }
        continue;
      }
      // 점검 도구 실패(watch-ai-failures.mjs): 한 번은 원장의 호출 기록과 감시 출력에만 남기고 사람에게 보내지 않는다.
      // 같은 대상에서 이어지거나 여러 대상이 잇달아 실패할 때만 올린다. 횟수는 이미 읽은 원장의 호출 기록에서 센다.
      // 호출 기록 없이 실패한 점검(준비·저장 단계 오류)은 같은 종류의 기록을 여기서 남겨 같은 방식으로 센다.
      const unrecorded=[];
      if(!result.requestId){
        const call={kind:'watch-ai-call',by:'watch',requestId:null,role:job.candidate.role,session:job.candidate.session,
          source:job.candidate.source,taskId:job.candidate.taskId??null,reason:result.reason,t:new Date(cycleAt).toISOString(),
          ...(job.candidate.executionKey?{executionKey:job.candidate.executionKey}:{})};
        // 기록에 실패해도 이번 실패는 센다. 기록 오류가 나머지 결과 처리를 끊지 않게 한다.
        try{record(call);}catch(error){print(`[watch] 점검 호출 기록 실패: ${error.message}`);}
        unrecorded.push(call);
      }
      const runs=aiFailureRuns(mailEntries,cycleAt,unrecorded),run=runs.target(job.key);
      // 알리라는 판정이 기록됐는데 전달 기록이 없으면 도구 실패만이 아니다(문제 판정이 아무에게도 안 갔을 수 있다). 지금처럼 바로 알린다.
      // 판정 낱말만 보지 않는다: 낱말이 정상(입력대기)이어도 보고 저장소가 알릴 문제로 기록한 판정(judgeNotify)은 여기에 든다.
      // 낱말이 비정상이면 알림 표시가 없어도 든다(애매하면 올리는 쪽).
      const undelivered=result.verdict&&(result.judgeNotify===true||!normalWatchVerdict(result.verdict))&&!result.deliveredRecipients?.length;
      if(undelivered)failure(result.reason);
      else if(allFailureDue(runs.all,cycleAt)){
        // 전체 장애 경보가 열려 있는 동안은 대상별 경보를 따로 올리지 않는다(같은 장애를 두 번 알리지 않는다).
        toolDownAlert??={id:TOOL_DOWN_ID,kind:'감시AI오류',level:'AMBER',role:'점검 도구',reason:'tool-down',lastReason:result.reason,
          ...(result.reason==='report-missing'&&machineSample?{machine:machineSample}:{}),
          failCount:runs.all.count,failTargets:runs.all.targets.size,failMinutes:Math.floor((cycleAt-runs.all.since)/60_000)};
      }
      // 이미 열린 대상별 경보는 사유가 바뀌어도 그대로 둔다(이어지는 장애에서 사유만 바뀔 때 다시 알리지 않는다).
      else if(targetFailureDue(run,cycleAt)&&!toolDownAlert){if(!judgeFailures.has(errorKey))failure(result.reason,run);}
      else print(`[감시sh ${clockTime(cycleAt)}] 점검 도구 오류(기록만) ${job.candidate.role}: ${result.reason}, 연속 ${run.count}회 — 사람에게 알리지 않음`);
    }
    // 완료후보는 정상 완료 처리에 시간을 준다. 화면에서 사라져도 done을 재확인한다.
    if (!observationError) {
      const identity = taskIdentity(cards ?? []);
      const dispatchVersion = alert => {
        const key = identity.resolve(alert.taskId).key ?? alert.taskId;
        const sent = roles.observations.get(alert.session)?.completionDispatches.get(key);
        return sent ? JSON.stringify([sent.mailId, sent.t, sent.baselineMarkers, sent.handoverId, sent.handoverAt]) : null;
      };
      // 유예 중 같은 카드가 재발령되면 이전 실행의 후보도 폐기한다.
      for (const [id, pending] of pendingCompletions) {
        if (pending.dispatch !== dispatchVersion(pending.alert)) pendingCompletions.delete(id);
      }
      for (const alert of roleAssessment.alerts) {
        if (alert.kind !== '완료후보' || pendingCompletions.has(alert.id)) continue;
        pendingCompletions.set(alert.id, {alert, at:cycleAt, dispatch:dispatchVersion(alert),
          startedAt:roles.observations.get(alert.session)?.startedAt});
      }
      const visible = new Set(roleAssessment.alerts.map(a => a.id));
      const unconfirmed = new Set(filterConfirmedCompletions(
        [...pendingCompletions.values()].map(p => p.alert), entries, cards
      ).map(a => a.id));
      roleAssessment.alerts = roleAssessment.alerts.filter(a => a.kind !== '완료후보');
      for (const [id, pending] of pendingCompletions) {
        const {alert, at, startedAt} = pending;
        // 화면을 못 읽은 순회는 마커가 사라진 것이 아니다: 연 경보를 닫지도, 새로 열지도 않는다.
        const blind = !visible.has(id) && missedScreen(roles.observations.get(alert.session));
        if ((pending.emitted && !visible.has(id) && !blind) || !roleStates.get(alert.session)?.alive ||
            !unconfirmed.has(id) || (scope && !scope.sessions.has(alert.session)) ||
            roles.observations.get(alert.session)?.startedAt !== startedAt) {
          pendingCompletions.delete(id);
          continue;
        }
        if (cycleAt - at >= completionGraceMs && (openAlertIds.has(id) || !blind)) {
          roleAssessment.alerts.push(alert);
          pending.emitted = true;
        }
      }
    }
    // 큐 대기는 scope 밖 세션까지 포함한 전체 관측으로 본다 — 발령이 없어 감시
    // 대상이 아니던 작업자가 큐가 쌓인 채 멈춘 사고(2026-09-15)를 잡기 위해서다.
    // 자유 세션(solo)은 큐 대기·알림밀림 경보에서 뺀다. 이번 순회가 이미 읽은 원장의 접힌 프로필 표만 본다(새 원장 읽기·쓰기 없음).
    // 계정 창 자동 선택·자동 계속 재개·우편 재알림·5회 강제 넣기는 이 값을 보지 않는다(그대로 남는다).
    const queuedAssessment = observationError
      ? { states: queuedStates, alerts: [] }
      : assessQueuedInput(
          queuedStates,
          roles.observations,
          cycleAt - lastCycleAt,
          intervalMs,
          queuedAfterMs,
          isSoloRole,
          slept,
          openAlertIds
        );
    queuedStates = queuedAssessment.states;
    lap('assess');
    // 'ai' 구간의 속 시간: 주기에서 가장 큰 구간인데 여러 일이 들어 있어 어느 것이 큰지 기록만으로 알 수 없었다.
    // 원장에 덜 쌓이게 5분치 합계·최대(window)에만 싣는다. 합계(sum)를 모두 더하면 stages.ai의 합계다(최대는 아니다).
    const aiParts={};let partAt=lapAt;
    const part=name=>{const at=measure();aiParts[name]=at-partAt;partAt=at;};
    // 설명 AI는 대기열에 넣기까지만 이 순회에서 하고, AI 호출은 뒤에서 따로 돈다. 실패해도 감시를 멈추지 않는다.
    // 결정 목록은 순회마다 한 번만 읽는다. 설명 AI·답 대기 계산·감시AI 입력이 같은 결과를 쓴다. 못 읽으면 null(없음 []과 구분).
    let decisionsNow = null;
    let decisionReadError = null;
    // 배열(전부 읽힘) 또는 {decisions, skipped}(못 읽은 결정만 건너뜀, DecisionStore.readList)를 받는다.
    let decisionsSkipped = [];
    try {
      const read = readDecisions();
      decisionsNow = decisionList(Array.isArray(read) ? read : read?.decisions);
      decisionsSkipped = read?.skipped ?? [];
    } catch (error) { decisionReadError = error; }
    if (decisionsNow !== null) decisionSkips = decisionsSkipped.length ? decisionSkips + 1 : 0;
    else if (!activeAlerts.some(a => a.id === "decisions:skipped")) decisionSkips = 0;
    if (decisionsSkipped.length) {
      decisionSkipInfo = {skippedCount: decisionsSkipped.length,
        skippedWhy: [...new Set(decisionsSkipped.map(s => s.reason))].join("·").slice(0, 120)};
    }
    decisionFailures = decisionsNow === null ? decisionFailures + 1 : 0;
    if (decisionsNow !== null) decisionFailureWhy = "";
    else if (!decisionFailureWhy) {
      decisionFailureWhy = String(decisionReadError?.message ?? "결정 목록 형식 아님").split("\n")[0].slice(0, 120);
    }
    // 완전자율 스냅샷은 필요한 첫 결정에서 주기당 한 번만 만든다(실패도 캐시). 결정 수에 비례해 새로 읽는 것은 없다: 위에서 이미 읽은 결정 목록과 이 스냅샷 하나만 쓴다.
    let autopilotWingman, autopilotWingmanRead = false;
    const autopilotWingmanOnce = () => {
      if (!autopilotWingmanRead) { autopilotWingmanRead = true; try { autopilotWingman = readAutopilotWingman({entries, now:cycleAt}); } catch { autopilotWingman = null; } }
      return autopilotWingman;
    };
    const proceedable = [];
    const decisionReleases = []; // 답 대기에서 풀린 결정의 업무 키와 풀린 시각: 놀고 있음이 그 시각부터 멈춤을 센다
    part('decisions');
    if (explain && !observationError && cards) {
      try { if (decisionsNow === null) throw new Error('결정 목록 읽기 실패'); explain.tick({cards, entries, readEntries, decisions: decisionsNow, liveSessions: roles.liveSessions, now: cycleAt}); }
      catch (error) { print(`[watch] 설명 AI 점검 실패: ${error.message}`); }
    }
    part('explain');

    // 미확인 우편 감시(알림 전달 시도와 입력 보호 보류 관측)는 멈춤 판정과 모든 경보 전달보다 앞서 한 번 돈다.
    // 늦게 돌면 처음 보류되는 주기에 isHeld가 비어 있어 감독에게 헛멈춤이 간다(검수 3라운드). 우편 보류 정책·유예 값은 그대로다.
    let mailError = false;
    if (mailWatch && !observationError && !sweepState.holding) {
      try {
        mailWatch.tick({entries:mailEntries,cards:cards??[],works,now:cycleAt,
          floor,readEntries,readCards:readCards??(()=>[]),readWorks,signal,parents});
        mailError = mailWatch.failed;
      } catch (error) {
        mailError = true;
        print(`[watch] 미확인 우편 감시 실패: ${error.message}`);
        try { record({kind:'watch-mail-reminder',by:'watch',action:'error',phase:'cycle',
          reason:'mail-reminder-cycle-failed',error:error.message,t:new Date(cycleAt).toISOString()}); }
        catch (storeError) { print(`[watch] 우편 감시 실패 기록 오류: ${storeError.message}`); }
      }
    }
    part('mailWatch');
    // 잠든 역할 앞으로 답을 기다리는 질문이 새로 있으면 사용자에게 한 번 알린다. 역할에게 무엇을 넣는 일이 아니라서
    // 자동 행동 보류(정기 대조) 중에도 낸다. 이미 읽은 원장 배열만 본다(원장이 10배면 그 배열을 한 번 훑는 일이 10배).
    // 잠든 역할은 이 주기에 한 번만 가린다: 아래 알림과 감독 놀고 있음 판정(화면 없음 경보 거름)이 같이 쓴다.
    const sleepScan = observationError ? null : scanSleeping(mailEntries);
    const sleepingSessions = new Set(sleepScan ? sleepingRolesOf(sleepScan).map(({entry}) => entry.session) : []);
    if (sleepingNotify && sleepingSessions.size) {
      // 우편 상태를 만들다 던질 수 있다(같은 우편 ID가 두 번 있는 원장 등). 알림을 못 내도 감시 주기는 이어 간다.
      try { sleepingNoticeTick({entries: mailEntries, state: sleepScan, notify: sleepingNotify, record, print}); }
      catch (error) { print(`[watch] 잠든 역할 질문 알림 실패: ${error.message}`); }
    }
    // 계측 단계 이름·순서와 측정 호출 횟수는 시험이 고정한다. 앞당긴 우편 감시 시간은 'ai' 단계의 mailWatch 칸에 잡힌다.
    // 순서: 죽음 → 끊김·한도 → 완료후보 → 멈춤(상태 줄, AI 없음) → 정체. 앞 단계가 걸린 세션과 재개·큐 배너 처리 중인 세션은 멈춤에서 뺀다.
    // 알림이 밀리는 창(입력 보호·복사 모드 등 holdCode 무엇이든)도 정당한 대기라 멈춤에서 뺀다.
    const heldSessions=new Set([...workerObservations].filter(([,seen])=>holdTracker?.isHeld(seen.role)).map(([session])=>session));
    const earlierSessions=new Set([...roleAssessment.alerts.filter(a=>a.kind!=='정체').map(a=>a.session),...retrySessions,...queueSessions,...heldSessions,...resumedSessions]);
    const idleStopAssessment=observationError||!scope
      ? {states:idleStopStates,alerts:[]}
      : assessIdleStop(idleStopStates,workerObservations,{
          elapsedMs:cycleAt-lastCycleAt,intervalMs,slept,afterMs:idleStopAfterMs,tasks:scope.entries,entries:mailEntries,
          excludedSessions:earlierSessions,queuedLine:queuedInputLine,openAlertIds,
        });
    idleStopStates=idleStopAssessment.states;
    // hold인 역할은 작업자 범위(scope) 밖이라 workerObservations에 없다. 화면은 collectRoles가 이미 읽었으므로 roles.observations를 쓴다.
    const holdWorking=observationError||!cards
      ? {states:holdWorkingStates,alerts:[]}
      : assessHoldWorking(holdWorkingStates,roles.observations,cards,{now:cycleAt,alerted:holdWorkingAlerted,
          isHeld:role=>holdTracker?.isHeld(role)??false,supervisors:new Set(parents.values()),roleOf:currentRoleIn(cards)});
    holdWorkingStates=holdWorking.states;
    // 대기 표시로 감시 범위에서 빠진 실행도 이미 읽은 화면(roles.observations)에 결정식 정지 화면 검사만 한다.
    // 새 화면 읽기·AI 호출·키 전송이 없고, 자동 재개·큐 재개·정체 판정은 지금처럼 scope.sessions만 본다.
    // 원장도 읽지 않고 상태도 두지 않는다. 받는 쪽은 다른 경보와 같은 경로(아래 explainAlertRoute)가 고른다.
    // 관찰 실패 주기에는 판정하지 않는다(열린 경보는 아래 observationError 이월이 그대로 둔다).
    const waitingStops=observationError||!scope ? [] : assessWaitingStops(scope.waitingSessions,withoutDrafts(roles.observations));
    // 대기 세션이 사라졌는가. 매 순회에는 이미 읽은 세션 목록과 접힌 수명 상태만 본다. 셈이 찬 세션이 있는 순회에만 원장을 한 번 다시
    // 읽어(그 순회의 모든 세션이 같이 쓴다) 그 사이 적힌 끄기·인계·새 시작을 확인한다. 원장이 10배면 그 한 번이 읽는 인계 건수만 10배다.
    let ended = null;
    const waitingGone = observationError || !scope
      ? {states: waitingGoneStates, alerts: []}
      : assessWaitingGone(waitingGoneStates, scope.waitingSessions, roles.observations, {
          last: session => lastLifecycle(entries, session),
          confirm: (entry, seen) => {
            try {
              ended ??= endedOnPurpose(readEntries());
              return ended(entry, seen) ? 'ended' : 'alert';
            } catch { return 'retry'; }
          },
        });
    waitingGoneStates = waitingGone.states;
    // 백그라운드 셸 표시로 멈춤을 늦추는 중인 세션(held)도 화면이 그대로라서 나는 정체 후보(경보·정체 판정 AI)에서 뺀다.
    // 멈춤이 4분에 먼저 나가 5분의 정체를 대신하던 자리라, 멈춤만 늦추면 정체가 그 자리를 채운다. 상한이 지나면 멈춤이 나가고
    // 정체는 지금처럼 멈춤 세션에서 빠진다. 죽음·끊김·한도·완료후보는 이 집합과 무관하다.
    const backgroundHeld=idleStopAssessment.held??new Set();
    const idleStopSessions=new Set([...idleStopAssessment.alerts.map(a=>a.session),...backgroundHeld]);
    let stallAlerts=eligibleStallAlerts(roleAssessment.alerts,roleStates,stallAfterMs).filter(a=>!retrySessions.has(a.session)&&!queueSessions.has(a.session)&&!(a.id.startsWith('stall:')&&resumedSessions.has(a.session))&&!(a.id.startsWith('stall:')&&(idleStopSessions.has(a.session)||choice.handled.has(a.session))));
    let reportAlerts=[];
    const workerCheck=(candidate,seen)=>{
      const responsibility=watchResponsibility(candidate.role,cards??[],entries,parents,candidate.source,works);
      const context=observationContext(candidate.role,seen,mailEntries,cards??[],scope?.entries??[]);
      // 재검사 간격용 근거 값이다. 시계만 도는 화면이 매번 '새 근거'가 되어 5분마다 불리지 않게 화면만 정규화한다.
      // AI에게 가는 화면 원문과 기록은 그대로다.
      const evidenceDigest=shortDigest(JSON.stringify([normalizeForChange(seen.screen??''),context.process,context.tasks,context.recentTaskEvents,context.recentMail]));
      const previous=workerChecks.get(candidate.session);
      const same=previous?.responsibility===responsibility;
      const interval=same&&previous.evidenceDigest===evidenceDigest?WORKER_RECHECK_MS:judgeCooldownMs;
      return {responsibility,evidenceDigest,due:!same||cycleAt-previous.at>=interval};
    };
    const invokeAI=candidate=>{
      // 선택 창·감독 사용 한도로 잡힌 역할은 같은 화면을 감시AI(정체·진행·감독 점검)로 다시 보지 않는다.
      if(retrySessions.has(candidate.session)||queueSessions.has(candidate.session)||choice.handled.has(candidate.session)||supervisorLimitSessions.has(candidate.session))return;
      // 이번 주기에 자동 계속 멈춤 재개 문구를 보낸 역할은 같은 화면을 감시AI로 다시 보지 않는다(다음 주기에 평소대로 본다).
      if(resumedSessions.has(candidate.session))return;
      const seen=roles.observations.get(candidate.session);
      if(candidate.source!=='supervisor-health'&&!workerCheck(candidate,seen).due)return;
      const previous=latestWatchReports(entries).find(e=>e.role===candidate.role&&e.source===candidate.source&&e.taskId===(candidate.taskId??null));
      const assigned=scope?.entries.filter(e=>e.role===candidate.role)??[];
      // 짧은 카드id·정식 주소 어느 쪽으로 찍어도 같은 카드다(2026-09-27).
      const identity=taskIdentity(cards??[]),cardOf=(id,key)=>{const found=identity.resolve(id,key);return found.state==='resolved'?found.key:id;};
      const completed=assigned.length===1 && seen?.screen?.split('\n').some(line=>{const m=doneMarkerOf(line);return m&&cardOf(m.taskId)===cardOf(assigned[0].taskId,assigned[0].executionKey);});
      if(candidate.source!=='supervisor-health' && completed && previous?.verdict==='실행완료' && previous.observationDigest===seen?.digest &&
        previous.responsibility===watchResponsibility(candidate.role,cards,entries,parents,candidate.source,works))return;
      const key=`${candidate.source}:${candidate.role}:${candidate.taskId||''}`;
      if(activeAI?.candidate.role===candidate.role)return;
      queuedAI.set(candidate.role,{key,candidate,
        responsibility:watchResponsibility(candidate.role,cards??[],entries,parents,candidate.source,works)});
    };
    part('stops');
    // 답을 기다리는 일(2026-10-05 [kyle]): 사용자 결정을 기다리는 카드는 모두에게, 감독이 상위에게 물은 질문 우편(답 대기)이
    // 걸린 카드·워크는 묻는 쪽에게 할 일이 아니다. 답할 쪽에게는 그대로 할 일이다. 감독을 통째로 빼지 않는다 — 다른 일은 그대로 판정한다.
    // 목록을 못 읽으면 아무것도 빼지 않는다(판정을 숨기지 않는다).
    let waits = [], waitsRead = false;
    // 업무·카드 없는 열린 채팅 결정(work:'')을 연 역할. 걸 항목 ID가 없어 waits에 못 넣으므로 놀고 있음 계산에만 따로 넘긴다
    // (assessSupervisorIdle이 그 역할의 업무에 안 이어진 질문 우편만 뺀다).
    let roleWaits = new Set();
    userTurnWaits = [];
    try {
      const idOf = key => (cards ?? []).find(c => c.key === key)?.id ?? null;
      const worksOf = key => (works ?? []).filter(w => (w.executions ?? []).some(x => x.key === key)).map(w => `work:${w.key}`);
      // execution은 대기 시간 상한만 읽는다(waitOfExecution): 항목이 걸린 정식 실행 키(전체 카드 key). ids와 기존 소비자는 그대로다.
      const item = (key, taskId, workKey, answerer) => ({ answerer, ids: [taskId, key, idOf(key), ...(key ? worksOf(key) : []), workKey ? `work:${workKey}` : null].filter(Boolean),
        execution: key ?? null });
      // 완전자율: 진행 기록이 붙었거나 대기 시간이 지나 진행할 자격이 생긴 결정은 답 대기로 세지 않는다(그 결정이 막던 일이 다시 요청한 감독의 할 일이다).
      // 자격 판정은 decision-proceed의 함수 하나이고, 값을 읽지 못하면(스냅샷 없음) 계속 답 대기다. 감시기는 결정·원장을 쓰지 않는다.
      const releasedDecision = d => {
        const ap = d.proceeded ? null : autopilotWingmanOnce();
        if (!d.proceeded) {
          if (typeof d.reversible !== "string" || !readAutopilotWingman) return false;
          if (!releasedFromWait(d, ap, cycleAt)) return false;
          proceedable.push(d);
        }
        const at = releaseTime(d, ap);
        if (at !== null) for (const work of d.work ? [d.work] : (works ?? []).filter(w => (w.executions ?? []).some(x => x.key === d.card)).map(w => w.key)) decisionReleases.push({ work, at });
        // 자격만 생기고 진행 기록은 아직 없으면 그 결정은 "요청한 역할이 처리할 차례"다(진행 권한은 요청한 역할뿐): 답할 역할(answerer)을 요청한 역할로 둔다.
        // 기존 질문 우편의 방식 그대로라 요청한 역할에게는 본인 차례(1단 + 명령 줄)가 되고, 업무 책임 감독에게는 계속 대기다.
        // 요청한 역할이 관계표에 없으면 맡길 곳이 없어 진행 기록이 붙을 때까지 책임 감독의 할 일로 둔다(아래 한계: 결과 파일).
        return d.proceeded || !parents.has(d.requestedBy) ? "free" : "duty";
      };
      for (const d of decisionsNow ?? []) if (d?.status === "open" && d.chat === true && d.card === null && d.work === "" && typeof d.requestedBy === "string") roleWaits.add(d.requestedBy);
      for (const d of decisionsNow ?? []) if (d?.status === "open" && (typeof d.card === "string" || (d.chat === true && d.work))) {
        const released = releasedDecision(d);
        if (released === "free") continue;
        waits.push({ ...item(d.card ?? null, null, d.work ?? null, released === "duty" ? d.requestedBy : "@user"), kind: "decision", ref: d.id });
      }
      for (const l of waitingLetters(entries))
        if (isAnswerWaiting(l)) waits.push({ ...item(l.executionKey, l.taskId, l.workKey, l.currentRecipient), kind: "mail", ref: l.mailId, mailId: l.mailId, asker: l.currentSender || l.by });
      // 차례 칸이 사용자이고 기록이 current인 업무도 사용자 답 대기다(B4a). 카드를 못 읽었으면 current를 모르므로 빼지 않는다.
      if (cards) {
        userTurnWaits = userTurnWaitList(works, cards);
        for (const w of userTurnWaits) waits.push({ ids: [`work:${w.work}`], answerer: "@user" });
      }
      // 업무 대기 시각(--wait-until)이 남은 열린 업무도 그 시각까지 감독의 할 일이 아니다. 이미 읽은 업무 목록의 칸 하나를 보므로 새 읽기는 없다.
      // 시각이 지나면 항목이 저절로 빠져 기존 놀고 있음이 평소대로 난다. answerer를 따로 둬 사용자 답 대기(@user)로 세지 않는다.
      // kind:'wait-until'은 놀고 있음 계산에만 쓴다: 그 업무에 걸린 실행의 정체 판정·AI 입력에는 싣지 않는다(아래 progressWaits).
      if (cards && decisionsNow !== null) for (const w of waitUntilList(works, cycleAt)) { userTurnWaits.push(w); waits.push({ ids: [`work:${w.work}`], answerer: "@wait-until", kind: "wait-until" }); }
      // 결정 목록을 못 읽었으면 결정 대기를 모른 채 거르는 것이라 waits 전체를 못 읽은 것으로 본다(아무것도 빼지 않는다).
      waitsRead = decisionsNow !== null;
    } catch { waits = []; roleWaits = new Set(); userTurnWaits = []; waitsRead = false; }
    const progressWaits = waits.filter(w => w.kind !== "wait-until");
    // 결과를 등록해 감시에 남은 실행(scope의 awaitsConfirmation) 가운데 답 대기가 등록된 것은 화면이 멈춰 있는 것이 정상이다.
    //  - 감독의 답 대기(사용자 결정·감독이 물은 질문 우편): 완료후보·멈춤·정체를 내지 않는다. 답이 닫히면 그때 난다(놀고 있음이 같은 답 대기로 조용한 것과 맞춘다).
    //  - 담당이 그 실행으로 묻고 답을 기다림: 정체(경보·정체 판정 AI)만 내지 않는다. 멈춤은 원래 빠지고, 완료후보와 답할 감독의 본인 차례는 그대로다.
    // 답 대기는 실행별로 본다. 실행 ID가 있는 완료후보는 그 실행의 답 대기만 대조하고, 실행을 특정할 수 없는 세션 단위 경보(멈춤·정체)는
    // 그 역할이 맡은 모든 실행이 답 대기일 때만 가린다. 한 실행의 질문이나 실행을 특정하지 않은 일반 질문이 다른 실행의 감시를 가리지 않는다
    // (어느 실행의 대기인지 모르면 가리지 않는다).
    // 끊김·한도·화면 읽기 실패·세션 죽음은 가리지 않는다. 업무 대기 시각은 실행을 가리지 않는다.
    // 종료 메모가 '실행 중'인 기존 경로는 바꾸지 않는다. 관계표에 없는 담당은 누가 기다리는 감독인지 몰라 감독의 답 대기로 보지 않는다.
    // 답 대기 목록을 못 읽었으면(waits가 빈 목록) 아무것도 가리지 않는다.
    // 이미 계산한 waits·scope만 쓴다. 더해지는 일: 답 대기 표를 한 번 더 만들고, 감시 범위 항목을 두 번 훑으며 확정 대기 실행마다 답 대기 목록을 한 번 훑는다.
    const answerWait = waitingExcluder(waits, parents);
    const supervisorWaits = e => parents.has(e.role) && [e.taskId, e.executionKey].some(id => id && answerWait(id, parents.get(e.role)));
    // 담당이 그 실행에 연결해 보낸 질문 우편이 답을 기다리는가. 실행 연결이 없는 질문은 세지 않는다.
    const workerAsks = e => waits.some(w => w.kind === 'mail' && w.asker === e.role && [e.taskId, e.executionKey].some(id => id && w.ids.includes(id)));
    // 대기 시간 상한(마지막 그물): 대기 표시 실행의 화면이 일하는 표시 없이 1시간 그대로면 직속 상위에게 1회(assessWaitingCap).
    // 이미 읽은 화면과 위에서 만든 답 대기 목록만 쓴다. 화면 새로 읽기·원장 읽기·AI 호출·키 전송이 없다.
    // 다른 경로가 맡는 대기는 뺀다: 이번 순회에 `대기중정지`가 난 세션, 사용자 차례·업무 대기 시각(업무 단위 대기), 그리고 우편·결정 답 대기.
    // 우편·결정이 타이머를 버리는 조건은 둘뿐이다.
    //  (1) 그 역할이 이번 발령 뒤에 보내 답을 기다리는 질문 우편(멈춤 판정과 같은 hasOpenQuestion. 이전 발령 때의 미답 우편은 아니다).
    //  (2) 항목의 정식 실행 키가 이 실행의 정식 키와 정확히 같다(waitOfExecution). 그 카드에 걸린 항목(waitsOfCard: 그 역할의 질문 우편·
    //      사용자 결정)과, 감독이 그 실행으로 상위에게 물은 답 대기(supervisorWaitsOn) 둘 다 이 조건 하나로 본다.
    // 짧은 카드 id·taskId 별칭·소속 업무 키가 같다는 것으로는 빼지 않는다. 실행 키 없이 업무에만 걸린 질문·채팅 결정도 빼지 않는다
    // (끝난 이전 실행이나 짧은 id만 같은 다른 실행에 걸린 미답 질문·결정이 지금 실행의 멈춤을 가리지 않게).
    // hold와 결과 등록 뒤 확정 대기는 처음부터 대상이 아니다.
    // 비용: 대기 세션 수 × (상태 줄 검사 한 번 + 그 역할의 열린 질문·답 대기 목록·업무 목록 훑기 한 번). 원장이 10배여도 그대로다.
    const stopSessions = new Set(waitingStops.map(a => a.session));
    // 감독이 그 실행으로 상위에게 물은 답 대기: 정식 실행 키가 같은 항목만 골라 기존 판정(waitingExcluder: 답할 쪽이 그 감독·그 아래가 아님)에 넣는다.
    const supervisorWaitsOn = e => Boolean(e.executionKey && parents.has(e.role)
      && waitingExcluder(waits.filter(w => w.execution === e.executionKey), parents)(e.executionKey, parents.get(e.role)));
    const waitingCap = observationError || !scope
      ? {states: waitingCapStates, alerts: []}
      : assessWaitingCap(waitingCapStates, scope.waitingSessions, roles.observations, {
          elapsedMs: cycleAt - lastCycleAt, intervalMs, slept, canOpen: waitsRead, seedAt: waitingCapJudged ? null : cycleAt,
          excluded: e => stopSessions.has(e.session) || choice.handled.has(e.session) || hasOpenQuestion(mailEntries, e.role, e.t)
            || waitsOfCard(waits, e.card, e.taskId, works, e.role).some(w => waitOfExecution(w, e.executionKey))
            || supervisorWaitsOn(e),
        });
    waitingCapStates = waitingCap.states;
    if (!observationError && scope) waitingCapJudged = true;
    const settledSessions = settled => {
      const byRole = new Map();
      for (const e of scope?.entries ?? []) byRole.set(e.role, (byRole.get(e.role) ?? true) && Boolean(e.awaitsConfirmation) && settled(e));
      return new Set([...byRole].filter(([, ok]) => ok).map(([role]) => `kadan-${role}`));
    };
    const supervisorWaitSessions = settledSessions(supervisorWaits);
    const answerWaitSessions = settledSessions(e => supervisorWaits(e) || workerAsks(e));
    stallAlerts = stallAlerts.filter(a => !(a.id.startsWith('stall:') && answerWaitSessions.has(a.session)));
    part('waits');
    const identityNow=taskIdentity(cards??[]);
    let waitingKeys=new Set();
    if(cards&&!observationError){
      reportAlerts=assessMissingStartReports(cards,entries,workerObservations,cycleAt,startReportGraceMs,{
        states:roleStates,alerted:alertedStartReports(entries),active:new Set(activeAlerts.map(a=>a.id)),
        hookHome:home||null
      });
      // 명확히 연결된 답 대기에 걸린 실행은 정체·입력대기 판정(progress)에서만 뺀다. 화면 오류·세션 죽음 경로(stall·생존 경보)와 그 감독의 다른 실행은 그대로다.
      // entries는 369행 projectEntries(entries, cards)에서 이미 투영했고 handover에는 taskConnectionError가 붙지 않아 그대로 재사용한다.
      waitingKeys=waitingCardKeys(cards,works,progressWaits,waitsRead,
        card=>effectiveCardRole(card,entries,identityNow));
      if(waitingKeys.size){
        // 걸리기 전의 비정상 보고는 풀어 둔다: 답이 온 뒤에도 재개하지 않으면 새 비정상으로 다시 알린다(재알림 묶음은 이 풀림 앞뒤를 가른다).
        for(const report of latestWatchReports(entries))
          if(report.source==='progress'&&report.taskId&&waitingKeys.has(identityNow.resolve(report.taskId).key)&&(!normalWatchVerdict(report.verdict)||report.idleWithoutAsk))
            record({kind:'watch-ai-retired',by:'watch',key:report.key,requestId:report.requestId,source:report.source,role:report.role,reason:'waiting-for-answer'});
      }
      const progress=progressWatch.select({cards,entries,observations:workerObservations,now:cycleAt,
        // 백그라운드 셸 표시로 멈춤을 늦추는 세션은 그 유예 동안 진행 점검도 부르지 않는다. 그 화면을 본 점검이 '입력대기'로
        // 보고하면 보고 저장소가 "카드 미완인데 입력 대기"로 감독에게 올려, 늦춘 헛경보가 다른 이름으로 나간다.
        // 점검의 시간 상태는 그대로라 유예가 끝나면 지금처럼 불린다.
        enabled:Boolean(judgeCmd),blockedSessions:new Set([...stallAlerts.map(a=>a.session),...backgroundHeld,...choice.handled]),waiting:waitingKeys});
      if(progress) invokeAI(progress);
    }
    part('progress');
    // 놀고 있음 계산을 감독 정기 확인보다 먼저 한다: 같은 순회의 본인 차례(ownTurn)를 정기 확인이 그대로 재사용한다(원장을 다시 읽지 않는다).
    const ownTurn=new Set();
    // 카드·세션 목록을 못 읽은 순회에는 부르지 않는다: 범위가 없어 원장 전체를 읽고 결과는 버리게 된다(원장이 10배면 그 읽기도 10배).
    let idleProfiles=null; // 하위 없는 차례가 있을 때만, 주기당 한 번 읽는다.
    const idleAssessment=cardError||sessionError?[]:assessSupervisorIdle(
      scope?.entries ?? entries,
      new Map([...roleStates, ...supervisorStates]),
      cycleAt,
      idleMs,
      ledgerError,
      parents,
      { works, cards: cards ?? [], waits, roleWaits, decisionReleases, peerEntries: observationError ? [] : mailEntries, ownTurn,
        executionEntries: observationError || !cards ? null : entries, liveRoleSessions: observationError ? null : roles.liveSessions,
        sleepingSessions, openAlertIds, profiles: () => idleProfiles ??= superProfiles(entries),
        // 살아 있는 세션(다른 PID 포함)은 끈 것이 아니다. 이 경보가 날 때만 부르고, 접어 둔 마지막 수명 기록을 본다.
        stoppedOnPurpose: session => roles.observations.get(session)?.alive !== true && intendedStop(entries, session) }
    );
    part('idle');
    const supervisorCheck=supervisorScope&&!observationError
      ? supervisorHealth.select({scope:supervisorScope,observations:roles.observations,entries,mailEntries,cards,now:cycleAt,enabled:Boolean(judgeCmd),
          // 원장·카드를 못 읽었으면 본인 차례를 모르는 것이라 거르지 않는다.
          ownTurn:ledgerError||cardError||!cards?null:ownTurn,decisions:decisionsNow,restartGaps:supervisorGaps,
          excludedSessions:new Set([...choice.handled,...supervisorLimitSessions])})
      : {candidate:null,alerts:[]};
    if(supervisorCheck.candidate)invokeAI(supervisorCheck.candidate);
    if(cardError) reportAlerts=[{id:'cards:unreadable',kind:'모름',level:'AMBER',screenError:'감시 대상 카드 읽기 실패'}];
    if(judgeCmd&&!observationError){
      const candidates=new Map(stallAlerts.filter(a=>a.id.startsWith('stall:')).map(a=>[a.session,a]));
      // 경보 뒤 화면이 움직여도 정상이라고 추측하지 않는다. 다음 허용 시각에 AI가 다시 확인한다.
      for(const report of latestWatchReports(entries)) {
        if(report.source==='stall'&&!normalWatchVerdict(report.verdict)&&workerObservations.get(report.session)?.screen&&!answerWaitSessions.has(report.session)&&!backgroundHeld.has(report.session))
          candidates.set(report.session,report);
      }
      for(const candidate of candidates.values()){
        invokeAI({source:'stall',role:candidate.role,session:candidate.session,input:{
          role:candidate.role,screen:roles.observations.get(candidate.session)?.screen?.slice(-8000)}});
      }
    }
    // 감독의 정기 관찰을 먼저 꺼낸다. 같은 종류 안에서는 대기 순서를 유지한다.
    const orderedAI=[...queuedAI].sort((a,b)=>Number(b[1].candidate.source==='supervisor-health')-Number(a[1].candidate.source==='supervisor-health'));
    if(!activeAI&&!observationError)for(const [role,job] of orderedAI) {
      queuedAI.delete(role);
      if(!currentAI(job))continue;
      // 대기열에 들어간 뒤 답 대기가 생긴 progress 작업도 실행 직전에 같은 기준으로 뺀다(stall·감독 관찰은 유지).
      if(job.candidate.source==='progress'&&waitingKeys.has(identityNow.resolve(job.candidate.taskId).key))continue;
      // 대기열에 들어간 뒤 백그라운드 유예가 시작된 progress 작업도 실행 직전에 뺀다.
      if(job.candidate.source==='progress'&&backgroundHeld.has(job.candidate.session))continue;
      // 대기열에 들어간 뒤 선택 창·감독 사용 한도로 잡힌 역할도 실행 직전에 뺀다.
      if(choice.handled.has(job.candidate.session)||supervisorLimitSessions.has(job.candidate.session))continue;
      const {candidate}=job,seen=roles.observations.get(candidate.session);
      if(!seen?.alive||!seen.screen)continue;
      const check=candidate.source==='supervisor-health'?null:workerCheck(candidate,seen);
      if(check&&!check.due)continue;
      const input={...candidate.input,...observationContext(role,seen,mailEntries,cards??[],
        candidate.source==='supervisor-health'?supervisorScope.entries:scope?.entries??[],
        candidate.source==='supervisor-health'?decisionsNow:undefined,
        // 감독 점검에는 "이 하위 실행은 대기 표시로 작업자 화면 감시 밖"임을 싣는다. 감시 범위가 이미 만든 목록의 키만 쓴다.
        candidate.source==='supervisor-health'
          ?{keys:new Set((scope?.waitingSessions??[]).map(e=>e.executionKey??e.taskId)),now:cycleAt}:null)};
      if(candidate.source==='progress'){
        // 걸러지지 않아 AI를 부르는 실행에는 그 실행에 걸린 답 대기와, 알림을 받을 상위 감독이 올린 열린 결정을 문맥으로 싣는다(거름 근거가 아니다).
        const card=(cards??[]).find(c=>c.key===taskIdentity(cards??[]).resolve(candidate.taskId).key);
        if(card)Object.assign(input,waitFields(progressWaits,waitsRead,card,candidate.taskId,works,role),decisionFields(decisionsNow,
          // 실제 전달 경로(살아 있는 상위로 올림)가 고르는 수신 감독의 결정을 싣는다. 직속 감독 세션이 꺼져 있어도 같다.
          explainAlertRoute({id:`progress:${role}:${candidate.taskId??''}`,role},routes,roles.liveSessions,superRole,parents).recipient));
      }
      if(candidate.source==='stall')input.screen=seen.screen.slice(-8000);
      else input.current=seen.screen.slice(-8000);
      job.controller=new AbortController();activeAI=job;
      if(check){
        workerChecks.set(candidate.session,{at:cycleAt,responsibility:check.responsibility,evidenceDigest:check.evidenceDigest});
        progressWatch.started(candidate.session,seen.screen,cycleAt);
      }else supervisorHealth.started(candidate.session,seen.screen,cycleAt);
      let result;
      try {
        result=ai.run({
          ...candidate,input,observationDigest:seen.digest,evidenceDigest:check?.evidenceDigest??null,
          judgeCmd,parents,routes,superRole,hierarchyPath,userNotify,signal:job.controller.signal
        });
      }
      catch {result={ok:false,reason:'report-error'};}
      job.promise=Promise.resolve(result).catch(()=>({ok:false,reason:'report-error'})).then(result=>{
        completedAI.push({job,result});
        if(activeAI===job)activeAI=null;
      });
      break;
    }
    part('judge');lap('ai');
    const roleAlerts=judgeCmd?stallAlerts.filter(a=>!a.id.startsWith('stall:')):stallAlerts;
    const stallSessions=new Set(stallAlerts.filter(a=>a.id.startsWith('stall:')).map(a=>a.session));
    // 한도 경보의 새로고침(ocx-refresh.mjs). 호출 여부는 경보를 보낼지와 따로 판단한다.
    // 새 경보: 처음 생길 때 부르고 결과를 경보 본문에 붙인다.
    // 복원된 활성 경보(감시기 재시작): 화면에 한도 줄이 그대로면 경보는 첫 순회에 해소로 닫히고 다시 뜨지 않는다. 그래서 경보가 닫히기 전에
    // 그 경보 뒤 ocx-refresh 기록이 없으면 한 번만 부른다(경보를 다시 알리지는 않는다).
    // 보류된 채 이어받은 경보는 여기서 부르지 않는다: 아래 재전송이 이미 적힌 ocx-refresh 기록에서 결과를 되살린다(외부 재호출 0).
    // 순회 안에서 동기로 부른다: 30분에 1번·30초 상한이다. 실패·없음이어도 경보 전달과 429 재개 예약은 그대로다.
    if(!ledgerError){
      const sinceMs=e=>Number.isFinite(e?.at)?e.at:Date.parse(e?.t);
      const known=new Set(activeAlerts.map(a=>a.id));
      // 교대 명령 한 줄에 쓰는 설정: 작업자·감독 한도 경보가 함께 쓰고 순회당 최대 1번만 읽는다(읽기 실패도 한 번, null이면 줄을 뺀다).
      // 경보가 없으면 읽지 않는다. 순회 도중 바뀐 설정은 다음 순회에 반영된다.
      let limitSettings;
      const settingsForLimit=()=>{
        if(limitSettings===undefined){try{limitSettings=readSettings(homeNow());}catch{limitSettings=null;}}
        return limitSettings;
      };
      // 대체 후보가 codex 모델 목록에 있는지 볼 때 쓰는 목록 파일도 순회당 최대 1번만 읽는다(실패도 한 번, null이면 그 후보를 건너뛴다).
      // 그 파일을 쓰는 실행기가 설정에 없으면 읽지 않는다. 원장·카드가 10배여도 이 읽기는 그대로다.
      let limitCodexModels;
      const limitConfig=()=>{
        const settings=settingsForLimit();
        if(limitCodexModels===undefined){
          limitCodexModels=null;
          if(Object.values(settings?.runners??{}).some(r=>r?.catalog==='codex-models-cache')){
            try{limitCodexModels=JSON.parse(fs.readFileSync(codexModelsCachePath(),'utf8'));}catch{}
          }
        }
        return {settings,codexModels:limitCodexModels};
      };
      for(const a of activeAlerts){
        if(a.kind!=='한도'||a.id.startsWith('supervisor-limit:')||restoredChecked.has(a.id)||pendingAlerts.has(a.id))continue;
        try{
          // 관찰하지 못했거나 한도 줄을 못 봤으면 '확인함'으로 표시하지 않는다. 한도 탐지와 같은 함수(끝 빈 줄 제거 + 훑는 범위)를 쓴다.
          const screen=roles.observations.get(a.session)?.screen;
          if(typeof screen!=='string'||![...screenDisconnects(screen).values()].some(l=>disconnectKind(l)==='한도'))continue;
          // 감시 수집 손잡이면 그 경보와 ocx 새로고침 기록만 종류 색인으로 읽는다(복원한 한도 경보마다 한 번).
          // 원장이 10배여도 그 경보 한 건과 새로고침 기록 수만큼이다.
          const ledgerHandle=watchLedgerHandle(entries);
          const shownAt=sinceMs(ledgerHandle?ledgerHandle.lastOf('alert',a.id):entries.findLast(e=>e?.kind==='alert'&&e.id===a.id));
          const refreshed=(ledgerHandle?ledgerHandle.kind(['ocx-refresh']):entries).some(e=>e?.kind==='ocx-refresh'&&sinceMs(e)>=shownAt);
          // 두 조회가 성공한 뒤에만 '확인함'으로 적는다. 일시 실패한 경보는 다음 주기에 아직 열려 있으면 다시 본다.
          // 이 데이터가 10배면? 주기당 조회는 '아직 실패 중인 경보 수 × 최대 2번'이라 그 경보가 10배면 조회도 10배다.
          // 성공한 경보는 다시 보지 않으므로 평소(실패 없음)에는 전과 같이 경보마다 한 번이다.
          restoredChecked.add(a.id);
          if(refreshed)continue;
          refreshOcxFor({role:a.role,session:a.session,entries,now:cycleAt});
        }catch{}
      }
      // 보류 중에 감시기가 다시 뜬 경보: 원장 경보 행에는 ocx 결과가 없어 이미 적힌 ocx-refresh 기록에서 되살린다.
      // 처음 뜰 때 쓴 결과는 '이번에 열린 뒤 첫 경보 행'보다 먼저 적힌 마지막 기록이다. 보류 사유가 바뀌면 행이 더 쌓이므로 마지막 행을 쓰지 않는다.
      // 그 기록이 나눠 쓰는 30분보다 오래됐으면 그때 쓴 결과가 아니다(기록이 남지 못한 경우). 없으면 줄 없이 나간다(외부 명령을 부르지 않는다).
      // 원장이 10배여도 다시 뜬 뒤 경보마다 한 번, 그 경보 id의 행과 새로고침 기록 수만큼만 읽는다.
      const restoredOcx=(a,starts)=>{
        const basis=codexBasis(starts,a.role);
        if(!basis.target)return basis.reason==='not-codex'?null:{outcome:'skipped',reason:basis.reason};
        const handle=watchLedgerHandle(entries);
        const rows=(handle?handle.kind(['alert'],{key:a.id}):entries).filter(e=>e?.kind==='alert'&&e.id===a.id);
        const openedAt=Date.parse(rows[rows.findLastIndex(e=>e.resolved)+1]?.t);
        const found=(handle?handle.kind(['ocx-refresh']):entries).findLast(e=>e?.kind==='ocx-refresh'&&Date.parse(e.t)<=openedAt);
        if(!found||!(openedAt-sinceMs(found)<OCX_REFRESH_INTERVAL_MS+ALERT_ROW_DELAY_MS))return null;
        // 경보가 뜬 세션이 시작할 때 이미 30분이 지난 기록은 나눠 썼을 수 없다. 시작 시각을 모르면 위 기준만 쓴다.
        const startedAt=Date.parse(generationStart(starts.filter(e=>Date.parse(e?.t)<=openedAt),a.role)?.t);
        if(startedAt-sinceMs(found)>=OCX_REFRESH_INTERVAL_MS)return null;
        return {outcome:found.outcome,exitCode:found.exitCode??null,usage:found.usage??{},cached:true,
          ageMs:Math.max(0,cycleAt-sinceMs(found))};
      };
      // 429 경보가 대신 나가는 세션의 화면 낱말 경보는 아래 nextAlerts에서 빠지므로 여기서도 ocx·교대 안내를 만들지 않는다.
      for(const a of [...roleAlerts.filter(a=>!rateLimitRetry.alerts?.some(r=>r.session===a.session)),
        ...(!observationError?rateLimitRetry.alerts??[]:[])]){
        const held=known.has(a.id)?pendingAlerts.get(a.id):null;
        if(a.kind!=='한도'||a.ocx||(known.has(a.id)&&!held)||retrySessions.has(a.session))continue;
        // 이 감시기가 처음 보는 보류 경보(재시작 뒤)만 원장에서 되살린다. 읽기가 실패하면 표시하지 않아 다음 주기에 다시 본다.
        let history=entries,ocx=held?.ocx;
        if(held&&!restoredChecked.has(a.id)){
          // 교대 줄 계산(limitFallbackLine)이 읽는 것과 같은 목록이다. 한 번 읽어 둘이 함께 쓴다.
          try{history=watchEntries(entries,['start','stop','handover']);ocx=restoredOcx(a,history);restoredChecked.add(a.id);}catch{}
        }else restoredChecked.add(a.id);
        // 입력 보호로 보류돼 다시 보내는 경보는 이번 순회의 새 객체로 나간다: 새로고침을 다시 부르지 않고 처음 받은 결과를 이어 쓴다.
        // 보류 중에는 순회마다 줄을 다시 계산한다(보류된 한도 경보 수에 비례, 설정은 순회당 한 번).
        if(held)a.ocx=ocx;
        else try{a.ocx=refreshOcxFor({role:a.role,session:a.session,entries,now:cycleAt});}catch{}
        // 교대 명령 한 줄: 설정은 위 settingsForLimit이 순회당 한 번 읽고, 시작 기록은 이 순회가 이미 읽은 entries를 쓴다.
        // 경보 id에는 넣지 않는다 — 설정만 바뀌어 같은 경보가 다시 울리지 않는다. 읽기·계산 실패는 줄을 빼기만 한다.
        try{
          a.fallbackLine=limitFallbackLine({alert:a,entries:history,...limitConfig(),ocx:a.ocx,works,cards})??undefined;
        }catch{}
      }
      // 감독·슈퍼감독 한도 경보의 교대 명령 한 줄(`kadan swap`, watch-limit-fallback.mjs). 새 경보와 입력 보호로 보류돼 다시 보내는 경보에만 계산한다 —
      // 보류 재전송은 이번 순회의 새 경보 객체로 보내므로 줄을 다시 붙여야 유지된다. 설정은 작업자 경보와 같은 settingsForLimit을 쓴다.
      // 감시기는 세션을 바꾸지 않고(ocx 새로고침도 부르지 않는다) 안내 문장만 만든다. 읽기·계산 실패는 줄을 빼기만 한다.
      for(const a of supervisorLimitAlerts){
        if(known.has(a.id)&&!pendingAlerts.has(a.id))continue;
        try{
          a.fallbackLine=limitFallbackLine({alert:a,entries,...limitConfig(),ocx:null,works,cards})??undefined;
        }catch{}
      }
    }
    // Stop 훅 빠른 길을 켠 기계(claude 설정 파일이 있음)에서만 codex 훅 신뢰 상태를 읽어 알린다. 읽기 전용이다.
    let processAlerts = [];
    try {
      if (cycleAt - lastProcessAt >= processEveryMs) {
        lastProcessAt = cycleAt;
        let settings = null;
        try { settings = readSettings(homeNow()); } catch { /* 설정이 손상돼도 시작값으로 돈다 */ }
        const thresholds = processThresholds(settings);
        const collected = collectProcesses(spawn, { socket: currentSocket(), bigMb: thresholds.processGb * 1024 });
        const assessed = assessProcesses(processState, collected, thresholds, cycleAt);
        processState = assessed.state;
      }
      if (processState.processAlert) processAlerts = [processState.processAlert];
    } catch { /* 프로세스 확인 실패가 감시를 멈추지 않는다 */ }
    let stopHookAlerts = [];
    try {
      stopHookAlerts = assessStopHookTrust({ enabled: fs.existsSync(claudeSettingsPath(homeNow())),
        trust: codexStopHookTrust() });
    } catch { /* 신뢰 확인 실패가 감시를 멈추지 않는다 */ }
    // 감독의 답 대기가 등록된 확정 대기 실행의 완료후보·멈춤은 답이 닫힐 때까지 내지 않는다.
    // 완료후보는 실행 ID가 있으니 그 실행의 답 대기만 본다(같은 역할의 다른 실행과 무관하다). 멈춤은 실행을 특정할 수 없어
    // 그 역할의 모든 실행에 감독의 답 대기가 있을 때만(supervisorWaitSessions) 미룬다.
    const candidateEntry = alert => (scope?.entries ?? []).find(e => e.role === alert.role
      && (identityNow.resolve(alert.taskId).key ?? alert.taskId) === (e.executionKey ?? e.taskId));
    const confirmationDeferred = alert => {
      if (alert.kind === '멈춤') return supervisorWaitSessions.has(alert.session);
      if (alert.kind !== '완료후보') return false;
      const entry = candidateEntry(alert);
      return Boolean(entry?.awaitsConfirmation) && supervisorWaits(entry);
    };
    // 원장·카드를 못 읽은 주기에 열려 있던 것으로 이월한 경보. 이번 주기에 관찰한 것이 아니다.
    // 세션 없는 경보도 이 주기에 판정하지 않았으면 이월한다(안 하면 해소로 닫혔다가 다음 주기에 다시 울린다).
    const carriedOver = !observationError ? []
      : activeAlerts.filter(a=>a.session||!judgedWithoutObservation(a,{ledgerError}));
    const nextAlerts = [
      ...processAlerts,
      ...(observationError ? [] : stopHookAlerts),
      ...(hierarchyError ? [hierarchyError] : []),
      // 앞 경보 복원(seed)이 끝난 뒤에만 낸다: 원장을 못 읽는 동안은 복원 전이라 같은 장애를 새로 본 것으로 판정해 다시 보내게 된다.
      // 그동안은 ledger:unreadable이 상황을 알리고, 실패 횟수는 계속 센다(복원이 끝난 첫 주기에 문턱 이상이면 그 주기에 판정).
      ...(alertsSeeded && decisionFailures >= DECISION_UNREADABLE_CYCLES
        ? [{ id: "decisions:unreadable", kind: "모름", level: "AMBER", decisionError: decisionFailureWhy }] : []),
      ...(alertsSeeded && decisionSkips >= DECISION_UNREADABLE_CYCLES
        ? [{ id: "decisions:skipped", kind: "모름", level: "AMBER", ...decisionSkipInfo }] : []),
      ...(alertsSeeded && sessionFailures >= SESSIONS_UNREADABLE_CYCLES
        ? [{ id: "sessions:unreadable", kind: "모름", level: "AMBER", sessionError: sessionFailureWhy }] : []),
      ...sweepState.alerts,
      ...(aiStoreError ? [aiStoreError] : []),
      // 429 재개가 예약된 세션의 '한도' 경보는 새로 알리지 않는다. 다만 이미 알린 경보는 화면에 429가 남아 있는 동안
      // 통지 없이 그대로 이월한다 — 숨기면 dedup이 해소로 보고 '한도 → 해소됨'이 깜빡였다(2026-10-05 점검 보고서 2-M2).
      // 자동 계속 멈춤에 재개 문구를 보낸 주기에는 그 멈춤 줄의 경보를 새로 열지 않는다(다음 주기에도 같은 멈춤이면 그때 난다).
      ...roleAlerts.filter(a=>!(a.kind==='한도'&&(retrySessions.has(a.session)||rateLimitRetry.alerts?.some(r=>r.session===a.session)))&&!confirmationDeferred(a)
        &&!(isAutoContinueStopLine(a.line)&&resumedQuiet(a))),
      ...activeAlerts.filter(a=>a.kind==='한도'&&retrySessions.has(a.session)&&roleAssessment.alerts.some(r=>r.id===a.id)),
      // 큐대기 상태 추적은 그대로 두고 경보만 거른다 — 배너 경로가 조용해지면 쌓인 시간으로 큐대기가 이어받는다.
      ...queuedAssessment.alerts.filter(a=>!queueSessions.has(a.session)),
      ...idleStopAssessment.alerts.filter(a=>!confirmationDeferred(a)),
      ...holdWorking.alerts,
      ...waitingStops.filter(a=>!(isAutoContinueStopLine(a.line)&&resumedQuiet(a))),
      ...waitingGone.alerts,
      ...waitingCap.alerts,
      ...(!observationError ? rateLimitRetry.alerts ?? [] : []),
      ...(!observationError ? (queueResume.alerts ?? []).filter(a=>!choice.handled.has(a.session)) : []),
      ...choice.alerts,
      // 알림이 3번 이상 연속 밀린 창. 지난 주기까지의 횟수이며 사용자에게만 간다.
      // 선택 창 경보가 이미 열린 역할의 밀림(감시기가 그 창에 글을 넣지 않아서 생긴 것)은 같은 일을 두 번 알리지 않는다.
      ...(!observationError && holdTracker ? holdTracker.alerts(isSoloRole).filter(a=>!choice.handled.has(`kadan-${a.role}`)) : []),
      // 주인이 살아 있지 않은 역할 잠금에 3번 이상 연속 막힌 창(지난 주기까지의 횟수). 직속 상위에게 한 번 간다.
      ...(!observationError ? holdTracker?.lockAlerts?.() ?? [] : []),
      ...reportAlerts,
      ...judgeFailures.values(),
      ...(toolDownAlert ? [toolDownAlert] : []),
      ...roles.screenAlerts.filter(a=>!supervisorScope?.sessions.has(a.session)),
      ...supervisorCheck.alerts,
      ...supervisorLimitAlerts,
      // 유휴 판정은 작업자뿐 아니라 감독 세션(상위가 있는 감독·최상위 감독)에도 닿는다.
      // 이전에는 작업 감시 범위로만 걸러 등록된 감독에게는 영원히 가지 않았다(2026-10-05, hierarchy.md 2-H1).
      // 사용 한도 중인 감독(일시 화면 읽기 실패 이월 포함)은 놀고 있음·화면 모름 경보를 겹쳐 올리지 않는다.
      ...idleAssessment.filter(a=>(!observedSessions || !a.session || observedSessions.has(a.session))
        && !supervisorLimitSessions.has(a.session)
        && (a.kind!=="놀고 있음"||!(stallSessions.has(a.session)||choice.handled.has(a.session)||resumedQuiet(a)))
        // 감독의 세션 부재·화면 없음은 감독 점검이 이미 알린다. 같은 세션에 '모름'을 겹쳐 올리지 않는다.
        && !supervisorCheck.alerts.some(s=>s.session===a.session)),
      ...carriedOver,
    ];
    const sourceIds = new Set(nextAlerts.map(alert => alert.id));
    nextAlerts.push(...[...deliveryFailures.values()].filter(alert => sourceIds.has(alert.sourceAlertId)));
    // 감독 멈춤 2단이 처음 뜬 순회에, 1단이 본인 창에 닿은 기록이 있는지 적어 둔다.
    // 1단의 기록은 이 순회에 흡수되며 지워지므로 2단이 이어지는 동안은 앞 순회의 값을 잇는다.
    for (const alert of nextAlerts) {
      if (alert.kind !== "놀고 있음" || alert.stage !== 2) continue;
      const before = activeAlerts.find(a => a.id === alert.id);
      alert.selfUntold = before ? before.selfUntold : !alertRecipients.has(alert.id.replace(/:상위$/u, ""));
    }
    const changes = dedupAlerts(activeAlerts, nextAlerts);
    // 열려 있지 않은 경보는 슈퍼 장부에서 뺀다(감시 제외 등 해소 경로 밖으로 사라진 것). 다시 열리면 새 수명이다.
    // 직전까지 열려 있던 경보(activeAlerts)는 뺀다: 재시작 직후 아직 다시 관찰되지 않은 경보의 복원한 장부를 지우지 않는다.
    // 풀린 경보는 아래 해소 순회가 지운다.
    if (!observationError && superHandoffs.open.size > 0) {
      superHandoffs.prune(new Set([...sourceIds, ...activeAlerts.map(alert => alert.id)]));
    }
    const deliveredRecipients = aiRecipients;
    // 보류 줄에는 사유(heldCode)를 함께 남긴다. 쓰지 못했으면 기억하지 않아 다음 주기에 다시 쓴다.
    const recordHeld = (row, recipient, code) => {
      const saved = recordAlert(e => record({...e, heldCode: code}), {...row, held:true}, recipient, false);
      if (saved) heldReasons.set(row.id, {recipient, code}); else heldReasons.delete(row.id);
    };
    // 보류된 경보의 재시도 전에 창을 먼저 본다. 아직 막혔으면 true이고 보내지 않는다. 받는 사람·사유가 바뀐 때만 한 줄 남긴다.
    // 보류 경보가 10배여도 창 확인은 주기마다 받는 사람당 한 번이고, 같은 보류가 이어지는 동안 원장은 늘지 않는다.
    // 잠금막힘의 확인은 받는 창의 입력 보호 횟수에 세지 않으므로 따로 기억한다: 섞으면 일반 경보의 밀림이 세지지 않는다.
    const blockedNow = new Map(), lockBlockedNow = new Map();
    const holdNow = (recipient, lockAlert = false) => {
      if (!alertHold || !recipient || recipient === USER_RECIPIENT) return null;
      const seen = lockAlert ? lockBlockedNow : blockedNow;
      if (!seen.has(recipient)) seen.set(recipient, alertHold(recipient, {lockAlert}));
      return seen.get(recipient);
    };
    const stillHeld = (row, recipient) => {
      const held = holdNow(recipient, row.kind === "잠금막힘");
      if (!held) return false;
      const known = heldReasons.get(row.id);
      if (known?.recipient === recipient && (known.code ?? held.code) === held.code) known.code = held.code;
      else recordHeld(row, recipient, held.code);
      return true;
    };
    // 놀고 있음 1단은 상위가 아니라 감독 본인에게 간다(2026-10-05 [kyle]). 사람이 그 창에서 입력 중이면 미루고 다음 주기에 다시.
    const sendIdleNudge = (alert, retry) => {
      const row = {...alert, route:{recipient:alert.role, basis:'본인'}};
      if (retry && (stillHeld(row, alert.role) || !recordAlert(record, {...row, held:false}, alert.role, false))) {
        pendingNudges.set(alert.id, alert);
        return;
      }
      const message = `[감시sh ${clockTime(cycleAt)}] ${buildIdleNudge(alert)}`;
      let target = alert.role, held = null, delivered = false;
      try {
        (sendNudge ?? sendAlert)(alert.role, itemizedAlert(alert, clockTime(cycleAt), { parents, profiles: superProfiles(entries), cards, works, proceedable: proceedable.filter(d => d.requestedBy === alert.role) }));
        delivered = true;
        deliveredRecipients.add(alert.role);
        alertRecipients.set(alert.id, alert.role);
      } catch (error) {
        if (isNotificationHold(error)) held = error;
        // 창에는 들어갔고 영수증만 실패했다: 본인에게 닿은 것으로 본다(2단 글의 "본인에게 알렸으나").
        else if (error.delivery === "sent") alertRecipients.set(alert.id, alert.role);
        target = `${alert.role} ${held ? '미룸' : '전달 실패'}(${error.message})`;
      }
      if (held) pendingNudges.set(alert.id, alert); else pendingNudges.delete(alert.id);
      print(`${message} → ${target}`);
      if (held) recordHeld(row, alert.role, held.code); else recordAlert(record, row, alert.role, delivered);
    };
    // 오래된 미확정 재안내: 발령 감독에게 실행당 평생 1회. 느리게(10분에 한 번) 훑고, 실패해도 감시를 멈추지 않는다.
    if (cards && !observationError && !cardError && cycleAt - lastStaleNoticeAt >= STALE_NOTICE_EVERY_MS) {
      lastStaleNoticeAt = cycleAt;
      try {
        const out = runStaleNotices({cards, entries: readEntries(), works, now: cycleAt, record, liveSessions: roles.liveSessions, pendingHeld: pendingStaleHeld,
          holding: staleHolding, hold: holdNow,
          // 본인 알림 전송(sendNudge)은 역할 창만 안다. 사용자에게 갈 것은 경보와 같은 사용자 알림 길로 보낸다.
          // 끝 인자 true(copyOnlyIfSent): 못 나간 알림은 다시 시도하므로, 실제로 나갔을 때만 비서 사본을 남긴다.
          send: (role, message) => (role === USER_RECIPIENT
            ? sendAlert(role, message, undefined, undefined, undefined, STALE_NOTICE_KIND,
              undefined, undefined, undefined, undefined, undefined, true)
            : (sendNudge ?? sendAlert)(role, message))});
        if (out.sent || out.held || out.failed || out.unknownRecipient) {
          print(`[감시sh ${clockTime(cycleAt)}] 오래된 미확정 재안내: 보냄 ${out.sent} · 미룸 ${out.held} · 실패 ${out.failed} · 받는 쪽 모름 ${out.unknownRecipient}`);
        }
      } catch (error) { print(`[감시sh ${clockTime(cycleAt)}] 오래된 미확정 재안내 실패: ${error.message}`); }
    }
    // 배정만 되고 전달 안 된 실행 재안내: 열린 업무의 책임 감독에게 실행당 평생 1회. 매 순회 이미 읽은 카드·업무와
    // 메모리의 발령 사실·안내 상태로 거른다(정상 순회는 원장 조회·기록 없음).
    if (cards && !observationError && !cardError) {
      try {
        const out = runNotSentNotices({cards, entries, works, now: cycleAt, record, liveSessions: roles.liveSessions,
          state: notSentNoticeState, pendingHeld: pendingNotSentHeld, hold: holdNow,
          send: (role, message) => (sendNudge ?? sendAlert)(role, message)});
        if (out.sent || out.held || out.failed || out.unknownRecipient) {
          print(`[감시sh ${clockTime(cycleAt)}] 배정미전달 재안내: 보냄 ${out.sent} · 미룸 ${out.held} · 실패 ${out.failed} · 받는 쪽 모름 ${out.unknownRecipient}`);
        }
      } catch (error) { print(`[감시sh ${clockTime(cycleAt)}] 배정미전달 재안내 실패: ${error.message}`); }
    }
    // 완전자율: 대기 시간이 지나 진행할 자격이 생긴 결정을 요청한 역할에게 따로 1회 알린다(놀고 있음·답 대기 가림과 무관).
    // 주기가 이미 만든 proceedable·스냅샷·관찰한 세션만 쓰고 새 읽기는 없다. 후보가 없으면 아무것도 하지 않는다.
    if (proceedable.length && !observationError) {
      try {
        const out = runProceedNotices({proceedable, ap: autopilotWingmanOnce(), parents, liveSessions: roles.liveSessions, entries,
          state: proceedNoticeState, pendingHeld: pendingProceedHeld, clock: clockTime(cycleAt), now: cycleAt, record, hold: holdNow,
          send: (role, message) => (sendNudge ?? sendAlert)(role, message)});
        if (out.sent || out.held || out.failed) print(`[감시sh ${clockTime(cycleAt)}] 추천대로 진행 자격 안내: 보냄 ${out.sent} · 미룸 ${out.held} · 실패 ${out.failed}`);
      } catch (error) { print(`[감시sh ${clockTime(cycleAt)}] 추천대로 진행 자격 안내 실패: ${error.message}`); }
    }
    // 이전 주기에 보류된 1단 알림. 이번 주기의 새 보류는 다음 주기에 다시 본다.
    const heldNudges = new Map(pendingNudges);
    // 사용자 알림까지 실패한 경보(슈퍼 먼저의 대체 알림, 원장을 못 읽는 주기의 알림). 이번 주기의 새 실패는 다음 주기에 본다.
    const heldFallbacks = new Map(userRetries);
    // 결정 목록을 통째로 못 읽은 주기에는 건너뜀 건수·사유를 모르므로, 미룬 건너뜀 경보를 다음 부분 읽기까지 더 미룬다.
    // 카드·세션 목록만 못 읽은 주기에도 그 주기에 판정한 경보는 다시 보낸다: 읽히면 바로 닫히는 경보라 미루면 영영 못 간다.
    const retryable = a => !observationError || (!ledgerError && judgedWithoutObservation(a, {ledgerError}));
    const retryAlerts = [...pendingAlerts.values()].filter(a => retryable(a) && sourceIds.has(a.id)
      && !(a.id === "decisions:skipped" && decisionsNow === null)
      && !changes.notify.some(n => n.id === a.id)).map(a => nextAlerts.find(n => n.id === a.id));
    // 받는 창이 선택 창에 멈춰 있으면 그 창에 경보를 넣지 않는다: 살아 있지 않은 수신자처럼 건너뛰어 다음 상위(끝은 사용자)로 올린다.
    const routeLive = observationError ? null
      : choice.sessions.size ? new Set([...roles.liveSessions].filter(s => !choice.sessions.has(s))) : roles.liveSessions;
    for (const alert of [...changes.notify, ...retryAlerts]) {
      const retry = pendingAlerts.delete(alert.id);
      // 새로 알릴 내용이다(보류됐던 새 내용 포함). 앞 내용의 전달실패 표시 때문에 건너뛰지 않고, 표시를 지우고 다시 보낸다.
      // 내용이 그대로인 경보는 changes.notify에 없어 여기 오지 않는다.
      deliveryFailures.delete(alert.id);
      if (alert.kind === "놀고 있음" && alert.stage !== 2) {
        sendIdleNudge(alert, retry || pendingNudges.has(alert.id));
        continue;
      }
      const message = `[감시sh ${clockTime(cycleAt)}] ${formatAlertBody(alert, cycleAt)}`;
      const baseRoute = explainAlertRoute(
        alert,
        routes,
        // 조회 실패(observationError)는 사망이 아니라 모름이다 — 생존 검사를 건너뛴다.
        routeLive,
        superRole,
        parents,
        // 이미 kyle에게 넘긴 경보를 다시 슈퍼에게 돌리지 않는다.
        !superHandoffs.handedOff(alert.id)
      );
      // Autopilot Wingman 경로(PR F): 사용자로 갈 놀고 있음 2단·정체만 Wingman으로 돌린다. 스냅샷은 필요한 첫 경보에서 주기당 한 번만 만든다.
      const route = baseRoute.recipient === USER_RECIPIENT && readAutopilotWingman && (alert.kind === "정체" || (alert.kind === "놀고 있음" && alert.stage === 2))
        ? applyWingmanRoute({route: baseRoute, alert, autopilot: autopilotWingmanOnce(), liveSessions: routeLive})
        : baseRoute;
      // 계정 창의 역할별 경보가 사용자에게 갈 차례면(상위가 없거나 모두 받을 수 없음) 따로 보내지 않는다 — 사용자 묶음 한 통이 그 역할을 담는다.
      if (alert.dialog === 'account' && route.recipient === USER_RECIPIENT) {
        recordAlert(record, {...alert, held:false,
          route:{...route, recipient:null, basis:'account-user-bundle'}}, null, false);
        continue;
      }
      const recipient=route.recipient;
      let target = "stdout";
      // Wingman은 사용자 대신 받는 자리다: Wingman 전달이 확실히 실패하면 상신 대상은 원래 수신자(사용자)다. 관계표에 Wingman이 없어도 같다.
      // 슈퍼 먼저 전달이 확실히 실패해도 같다: 비서를 거치지 않고 사용자에게 올린다(슈퍼 먼저가 없던 때 사용자가 받던 경보다).
      const toUserOnFailure = route.basis === WINGMAN_BASIS || route.basis === SUPER_FIRST_BASIS;
      const escalateTo = toUserOnFailure ? USER_RECIPIENT
        : failureEscalation(recipient, routes, routeLive, superRole, parents);
      // 잠금막힘은 전달에 실패해도 사용자에게 올리지 않고, 받는 창의 입력 보호 횟수·강제 넣기와도 섞지 않는다.
      const lockAlert = alert.kind === "잠금막힘";
      const sendBody = lockAlert ? (role, body) => sendToRole(role, body, {lockAlert}) : sendAlert;
      const failureRecipient = lockAlert && escalateTo === USER_RECIPIENT ? null : escalateTo;
      let delivered = false, held = null, escalatedToUser = false;
      if (recipient) {
        // 내용이 달라져 다시 알리는 경보(changes.notify)는 새 내용이 원장에 남도록 그대로 보내 본다.
        if (retry && !changes.notify.includes(alert) && stillHeld({...alert, route}, recipient)) {
          pendingAlerts.set(alert.id, alert);
          continue;
        }
        if (retry && !recordAlert(record, {...alert,route,held:false}, recipient, false)) {
          pendingAlerts.set(alert.id, alert);
          continue;
        }
        const targetRoles = alert.dialogRoles ?? (alert.role ? [alert.role] : undefined);
        const userArgs = [message, alertSendKey(alert), workOfAlert(alert), repoOf(alert), alert.kind, alert.id,
          alert.holdCode, alert.level, targetRoles];
        try {
          // 원장을 못 읽는 주기의 사용자 알림은 실패하면 다시 보내므로 비서 사본은 나갔을 때만 남긴다(끝 인자).
          if (recipient === USER_RECIPIENT) sendAlert(recipient, ...userArgs, undefined, Boolean(ledgerError));
          else sendBody(recipient, itemizedAlert(alert, clockTime(cycleAt), { now: cycleAt }));
          delivered = true;
          target = recipient;
          userRetries.delete(alert.id);
          if (route.basis === SUPER_FIRST_BASIS) superHandoffs.sent(alert.id, recipient, cycleAt);
          // 어떤 길로든 사용자에게 간 경보는 더 넘기지 않는다(슈퍼 시계가 남아 두 번째 글이 나가는 것을 막는다).
          else if (recipient === USER_RECIPIENT) superHandoffs.markHandedOff(alert.id);
          if (!alertRecipients.has(alert.id)) {
            alertRecipients.set(alert.id, recipient);
          }
          deliveredRecipients.add(recipient);
        } catch (error) {
          target = `${recipient} 전달 실패(${error.message})`;
          if (isNotificationHold(error)) {
            held = error;
            pendingAlerts.set(alert.id, alert);
            target = `${recipient} 알림 미룸(${error.message})`;
          } else if (error.delivery === "sent") {
            alertRecipients.set(alert.id, recipient);
            deliveredRecipients.add(recipient);
            // 슈퍼 화면에는 들어갔고 영수증만 실패했다: 전달로 본다. 15분 시계를 걸고 장부 행도 전달로 남겨 재시작 때 첫 시각을 복원한다.
            if (route.basis === SUPER_FIRST_BASIS) {
              superHandoffs.sent(alert.id, recipient, cycleAt);
              delivered = true;
            }
          } else if ((error.delivery === "not-sent" || (route.basis === SUPER_FIRST_BASIS && error.delivery !== "sent"))
            && failureRecipient && recipient !== failureRecipient && recipient !== USER_RECIPIENT) {
            const escalation = {
              id: `delivery-failed:${alert.id}:${recipient}`,
              kind: "전달실패",
              level: alert.level,
              sourceAlertId: alert.id,
              sourceKind: alert.kind,
              sourceBody: formatAlertBody(alert, cycleAt),
              failedRecipient: recipient,
              deliveryError: error.message,
            };
            const escalationMessage = `[감시sh ${clockTime(cycleAt)}] ${formatAlertBody(escalation)}`;
            let escalationTarget = failureRecipient;
            let escalationDelivered = false;
            const retriesUser = failureRecipient === USER_RECIPIENT
              && (route.basis === SUPER_FIRST_BASIS || Boolean(ledgerError));
            try {
              // 상신이 사용자에게 가면 원 경보의 대상 역할을 넘긴다(비서 대상 경보의 상신이 사본을 만들지 않게).
              // 중복 막기 키는 바로 보내는 경보와 같다: 등급이 짧게 오가도 등급마다 10분에 한 통이다.
              // 원 경보 id와 글 장부 id도 넘겨, 풀리면 이 글도 '✅ 해결됨'으로 고친다.
              sendBody(failureRecipient, `${escalationMessage} → ${failureRecipient}`, alertSendKey(alert), undefined, undefined,
                undefined, alert.id, undefined, undefined, targetRoles, `alert:${alert.id}:${cycleAt}`, retriesUser);
              escalationDelivered = true;
              alertRecipients.set(alert.id, failureRecipient);
              deliveryFailures.set(alert.id, escalation);
              deliveredRecipients.add(failureRecipient);
              // 같은 경보가 다른 길로 kyle에게 갔다: 슈퍼 15분 넘김은 끝난 것으로 친다(두 번째 글 방지).
              if (failureRecipient === USER_RECIPIENT) {
                superHandoffs.handOffDone(alert.id, cycleAt);
                escalatedToUser = true;
              }
            } catch (escalationError) {
              escalationTarget = `${failureRecipient} 전달 실패(${escalationError.message})`;
              // 슈퍼 먼저였던 경보와 원장을 못 읽는 주기의 경보는 사용자 대체까지 실패해도 사라지지 않게 다음 주기에 같은 글로 다시 시도한다.
              if (retriesUser) {
                userRetries.set(alert.id, {alert, route, escalation, tries: 1,
                  args: [`${escalationMessage} → ${failureRecipient}`, undefined, undefined, undefined, undefined,
                    alert.id, undefined, undefined, targetRoles]});
              }
            }
            recordAlert(record, escalation, failureRecipient, escalationDelivered);
            print(`${escalationMessage} → ${escalationTarget}`);
          } else if (recipient === USER_RECIPIENT && ledgerError) {
            userRetries.set(alert.id, {alert, route, tries: 1, args: userArgs});
          }
        }
      }
      // 사용자에게 상신한 경보는 원장 행에 표시해 재시작 뒤에도 슈퍼 15분 넘김을 다시 하지 않는다(seedAlertState).
      // 슈퍼에게 보낸 행에는 사고 시각(since)을 함께 저장한다: 재시작 때 메모리 장부와 같은 값으로 복원한다.
      const since = route.basis === SUPER_FIRST_BASIS ? superHandoffs.sinceOf(alert.id) : undefined;
      const rowRoute = {...route, ...(since !== undefined ? {since} : {}),
        ...(escalatedToUser ? {escalatedTo: USER_RECIPIENT} : {})};
      if (held) recordHeld({...alert, route: rowRoute}, recipient, held.code);
      else recordAlert(record, {...alert, held:false, route: rowRoute}, recipient ?? null, delivered);
      if (!held && recipient !== USER_RECIPIENT && userNotify && (alert.level === "RED" || alert.kind === "죽음")) {
        const notifyError = notifyUser(message, spawn, {...notifyHome, kind: "alert", ring: true, overlap: true, key: `alert:${alert.id}:${alert.level ?? ""}:겹알림`, work: workOfAlert(alert), tagRepo: repoOf(alert), dedupWindowMs: ALERT_DEDUP_WINDOW_MS}).error;
        if (notifyError) target += `; 사용자 알림 실패(${notifyError})`;
      }
      print(`${message} → ${target}`);
    }
    for (const alert of changes.absorbed) {
      alertRecipients.delete(alert.id);
      userRetries.delete(alert.id);
      deliveryFailures.delete(alert.id);
      pendingNudges.delete(alert.id);
      pendingAlerts.delete(alert.id);
      // 감독 멈춤 1단이 2단으로 올라간 것: 풀린 게 아니므로 '해소됨'을 찍지 않는다. 다만 열린 경보로 남지 않게
      // escalatedTo를 붙여 닫힘 기록만 남긴다(대시보드는 마지막 기록이 resolved면 닫힌 것으로 센다).
      // 세션 죽음에 흡수된 경보도 같다: 역할이 돌아와 종료 의심이 풀려도 앞 경보가 현황에 열린 채 남지 않게 한다.
      const escalatedTo = alert.kind === "놀고 있음" && sourceIds.has(`${alert.id}:상위`) ? `${alert.id}:상위` : `death:${alert.session}`;
      recordAlert(record, {...alert, escalatedTo}, null, false, true);
      closeUserPosts(alert, closedPostText(alert, escalatedTo));
    }
    for (const alert of changes.resolved) {
      if (alert.kind === "전달실패") continue;
      deliveryFailures.delete(alert.id);
      userRetries.delete(alert.id);
      pendingNudges.delete(alert.id);
      pendingAlerts.delete(alert.id);
      if (alert.kind === "감시AI오류") { recordAlert(record,alert,null,false,true); }
      // 사용자에게 새 글로 올라갔던 경보가 풀리면 그 글을 '✅ 해결됨'으로 고친다(새 글 아님). 글을 못 찾으면 아무것도 보내지 않는다.
      closeUserPosts(alert, `해결됨 — ${resolvedBody(alert)}`, `✅ 해결됨 — ${resolvedBody(alert)}`);
      if (alert.kind === "감시AI오류") continue;
      const recipient = deliverResolution({
        alert,
        recipients: alertRecipients,
        cycleAt,
        sendAlert,
        print,
        record,
      });
      if (recipient) deliveredRecipients.add(recipient);
    }
    // 사용자에게 보내려다 실패한 경보(userRetries)는 다음 주기부터 같은 글로 다시 보낸다. 처음을 넣어 모두 3번까지만이고,
    // 실패하는 동안 원장 기록은 늘리지 않는다.
    for (const [id, held] of heldFallbacks) {
      if (!sourceIds.has(id)) userRetries.delete(id);
      if (!sourceIds.has(id) || userRetries.get(id) !== held) continue;
      held.tries += 1;
      // 비서 사본은 실제로 나간 시도만 남긴다. 슈퍼 먼저가 아니었던 경보는 마지막 시도까지 실패해도 사본 한 통은 남긴다.
      const copyOnlyIfSent = held.tries < USER_ALERT_TRIES || held.route.basis === SUPER_FIRST_BASIS;
      const post = held.escalation ? `alert:${id}:${cycleAt}` : undefined;
      try { sendAlert(USER_RECIPIENT, ...held.args, post, copyOnlyIfSent); }
      catch (error) {
        if (held.tries < USER_ALERT_TRIES) continue;
        userRetries.delete(id);
        print(`[감시sh ${clockTime(cycleAt)}] 사용자 알림 ${held.tries}번 실패, 더 보내지 않음: ${id} (${error.message})`);
        continue;
      }
      userRetries.delete(id);
      alertRecipients.set(id, USER_RECIPIENT);
      deliveredRecipients.add(USER_RECIPIENT);
      if (held.escalation) {
        deliveryFailures.set(id, held.escalation);
        superHandoffs.handOffDone(id, cycleAt);
        recordAlert(record, held.escalation, USER_RECIPIENT, true);
      } else superHandoffs.markHandedOff(id);
      const route = held.escalation ? {...held.route, escalatedTo: USER_RECIPIENT} : held.route;
      recordAlert(record, {...held.alert, route}, USER_RECIPIENT, true);
      print(`${held.args[0]} → ${USER_RECIPIENT}(재시도)`);
    }
    // 슈퍼에게 간 경보가 15분 안에 풀리지 않았거나 슈퍼 세션이 없어졌으면 kyle(+비서 사본)에게 경보당 한 번 넘긴다.
    // 원장을 못 읽은 주기에도 메모리 장부와 이번 주기에 관찰한 경보로 판정한다. 이월한 경보와 관찰 자체가 없는 주기는 넘기지 않는다.
    handOffSuperFirst({handoffs: superHandoffs, now: cycleAt, print,
      openAlerts: () => observedAlerts(nextAlerts, carriedOver),
      aliveSuper: name => (routeLive == null ? null : routeLive.has(`kadan-${name}`)),
      send: (alert, note, post) => {
        const sent = sendAlert(USER_RECIPIENT,
          `[감시sh ${clockTime(cycleAt)}] ${formatAlertBody(alert, cycleAt)}\n${note}`,
          post, workOfAlert(alert), repoOf(alert), alert.kind, alert.id,
          alert.holdCode, alert.level, alert.dialogRoles ?? (alert.role ? [alert.role] : undefined), post, true);
        // kyle이 이미 받았다(던지지 않고 돌아옴): 같은 경보의 대체 재시도는 끝낸다. 경보 수명당 kyle 1통.
        userRetries.delete(alert.id);
        return sent;
      },
      record: (alert, state, {basis, post}) => {
        alertRecipients.set(alert.id, USER_RECIPIENT);
        const why = basis === SUPER_HANDOFF_BASIS ? "15분 넘김" : "슈퍼 부재 넘김";
        const route = {recipient: USER_RECIPIENT, basis, skipped: [`${state.superRole}(${why})`], post};
        recordAlert(record, {...alert, route}, USER_RECIPIENT, true);
      }});
    // 보류됐던 1단 알림 재시도: 경보가 아직 열려 있는 동안만. 전달되면 그때 기록한다.
    // 읽기 실패 순회에는 건너뛰기만 한다: 버리면 이어지는 경보라 새로 알릴 것에도 안 잡혀 본인 알림이 영영 빠진다.
    for (const [id, alert] of heldNudges) {
      if (!sourceIds.has(id)) { pendingNudges.delete(id); continue; }
      if (observationError) continue;
      sendIdleNudge(alert, true);
    }
    // tmux 전체 실패: 역할 창으로는 알릴 길이 없으므로 사용자에게 직접 알린다. 창 확인은 목록을 못 읽은 순회에만, 순회당 한 번이다.
    // 보류된 경보가 있는지에 기대지 않는다: 정말 통째로 죽으면 첫 전송은 보류가 아니라 '세션 없음'으로 끝나 다시 시도되지 않는다.
    // 원장·카드를 못 읽어 목록을 보지 않은 순회는 모름이라 세지도 지우지도 않는다. 원래 경보의 보류·닫힘은 건드리지 않는다.
    if (floor.name === "tmux" && !ledgerError && !cardError) {
      if (!sessionError || !windowUnread(holdNow(superRole))) {
        // 3순회가 되기 전에 알린 장애(순회 간격이 길 때)는 열린 경보가 없어 위 해소 순회가 못 닫는다. 목록이 읽히면 여기서 닫는다.
        if (!sessionError && tmuxDown.told && !activeAlerts.some(a => a.id === "sessions:unreadable")) {
          deliverResolution({alert: {id: "sessions:unreadable", kind: "모름", level: "AMBER"},
            recipients: alertRecipients, cycleAt, sendAlert, print, record});
        }
        tmuxDown.reset();
      } else if (tmuxDown.failed(cycleAt - lastCycleAt, slept)) {
        const failure = notifyUser(TMUX_DOWN_TEXT, spawn, {...notifyHome, kind: "alert", ring: true, alertKind: "모름", level: "AMBER",
          copyOnlyIfSent: true, key: `alert:sessions:unreadable:${TMUX_DOWN_BASIS}:${cycleAt}`}).error;
        print(`[감시sh ${clockTime(cycleAt)}] ${TMUX_DOWN_TEXT} → ${USER_RECIPIENT}${failure ? ` 전달 실패(${failure})` : ""}`);
        // 못 나갔으면 다음 순회에 다시 보낸다. 나갔으면 기존 경보 줄 하나로 남겨 감시기를 다시 켜도 또 알리지 않는다.
        // 이 줄은 원래 경보의 보류 기록을 덮지 않는다(seedAlertState).
        if (!failure) {
          tmuxDown.told = true;
          recordAlert(record, {id: "sessions:unreadable", kind: "모름", level: "AMBER",
            route: {recipient: USER_RECIPIENT, basis: TMUX_DOWN_BASIS}}, USER_RECIPIENT, true);
        }
      }
    }
    for (const id of heldReasons.keys()) if (!pendingAlerts.has(id) && !pendingNudges.has(id)) heldReasons.delete(id);
    lap('alerts');
    if (mailWatch && !observationError) {
      for (const role of mailDelivered) deliveredRecipients.add(role);
      mailDelivered.clear();
    }
    // 관찰 실패 주기에는 전송을 시도하지 않았으므로 연속 횟수를 건드리지 않는다.
    if (!observationError) holdTracker?.endCycle(cycleAt);
    lap('mail');
    const absorbed = observationError ? {states:roleStates,screenAlerts:[]}
      : absorbDeliveredScreens(floor, roleStates, deliveredRecipients, supervisorScope?.sessions);
    roleStates = absorbed.states;
    // 감독 창에 넣은 글(놀고 있음 1단 등)도 그 감독의 화면 변화로 세지 않는다. 안 그러면 알림 자체가 경보를 닫고
    // idleMs 뒤 다시 울리는 타이머가 된다(없앤 --wake와 같은 모양).
    if (!observationError) supervisorStates = absorbDeliveredScreens(
      floor, supervisorStates, deliveredRecipients, supervisorScope?.sessions).states;
    // Absorption belongs to this cycle's baseline, not a second delivery pass.
    activeAlerts = [...new Map(
      [...changes.active, ...deliveryFailures.values(), ...absorbed.screenAlerts].map(alert => [alert.id, alert])
    ).values()];
    lap('absorb');
    if (stoppedWatch) {
      try {
        // 우편은 투영 전 원장(mailEntries)으로 묻는다(판독기가 그 손잡이로 이번 수집을 알아본다).
        const stopped = stoppedWatch.tick({now: cycleAt, slept, awakeAt, parents,
          observations: observationError ? null : roles.observations,
          liveSessions: observationError ? null : roles.liveSessions,
          works: ledgerError || cardError ? null : works, cards: ledgerError || cardError ? null : cards,
          letters: ledgerError || !readMailLetters ? null : readMailLetters(mailEntries), fallbackEntries: mailEntries,
          waits: waitsRead ? waits : null, roleWaits, sleepingSessions, retrySessions, resumedSessions, deliveredRecipients,
          profiles: ledgerError ? new Map() : superProfiles(mailEntries),
          stoppedOnPurpose: session => roles.observations.get(session)?.alive !== true && intendedStop(mailEntries, session),
          cardRole: card => effectiveCardRole(card, entries, identityNow),
          errors: {sessions: sessionError, ledger: ledgerError, cards: cardError,
            decisions: !waitsRead || decisionsNow === null || decisionsSkipped.length > 0, hierarchy: hierarchyError}});
        const failed = [stopped.writeError && `기록 ${stopped.writeError}`, stopped.notifyError && `알림 ${stopped.notifyError}`];
        if (failed.some(Boolean)) print(`[watch] 멈춤 알림 실패: ${failed.filter(Boolean).join(', ')}`);
      } catch (error) { print(`[watch] 멈춤 판정 실패(다음 주기에 다시 본다): ${error.message}`); }
    }
    const finished=measure();
    const cpu=cpuUsage(cpuAtStart);
    // 주기 사건 자신의 기록 쓰기는 이 시간에 들어가지 않는다(쓰기 전에 계산한다).
    const sample = {
      totalMs: finished - began,
      ...(machineMemory ? {machineMs: machineReadAt - began} : {}),
      ledgerMs: ledgerReadAt - machineReadAt,
      prepareMs: preparedAt - ledgerReadAt,
      screenMs: observedAt - preparedAt,
      otherMs: finished - observedAt,
      stages: roundAll(stages), aiParts: roundAll(aiParts),
      cpuMs: roundAll({user: cpu.user / 1000, system: cpu.system / 1000}),
      ...(reads ? {reads: reads.stats()} : {}), record: io.record.stats(), send: io.send.stats(),
    };
    timingWindow=accumulateTiming(timingWindow,sample);
    reads?.end?.(); // 다음 주기 시작까지 원장 전체 사본을 쥐지 않는다.
    watchMetric(metrics, 'sample');
    // 주기 완료 증거. 프로세스 생존과 구분해 대시보드가 마지막 주기·설정·공백을 읽는다.
    if (cycleRecordDue(lastCycleRecordedAt, cycleAt)) {
      watchMetric(metrics, 'sampleTop');
      try {
        const memory=memoryUsage();
        const timing = {
          totalMs: sample.totalMs,
          ...(machineMemory ? {machineMs: sample.machineMs, machineMemory: machineWindow} : {}),
          ledgerMs: sample.ledgerMs, prepareMs: sample.prepareMs,
          screenMs: sample.screenMs, otherMs: sample.otherMs,
          observedSessions:[...roles.observations.values()].filter(r=>r.alive).length,
          stages:sample.stages,cpuMs:sample.cpuMs,...(sample.reads?{reads:sample.reads}:{}),record:sample.record,send:sample.send,
          screens:screenCache.info(),
          collections:watchResourceStats({mail:mailWatch,explain,restoredChecked,userPosts}),
          memoryMb:roundAll(memoryMegabytes(memory)),window:timingWindow,
          ...watchMetric(metrics, 'snapshot')};
        record(buildCycleEntry({runtime,timing,pid: process.pid, hierarchyPath, hierarchyHash: cycleHierarchyHash, judge: Boolean(judgeCmd), profile: profilePath, intervalMs, routes, superRole,
          sessions: scope ? [...scope.sessions] : null, supervisorSessions: supervisorScope ? [...supervisorScope.sessions] : null, ok: !observationError && !mailError, userTurnWaits,
          pruneOff: Boolean(hierarchyPath) && !pruneHierarchy}));
        // 기록에 성공한 뒤에만 비운다. 잠금으로 실패하면 모은 주기를 다음 기록에 이어 싣는다.
        timingWindow=null;
        machineWindow=null;
        watchMetric(metrics, 'clear');
        lastCycleRecordedAt = cycleAt;
      } catch (error) { console.error(`감시 주기 기록 실패: ${error.message}`); }
    }
    lastCycleAt = cycleAt;
    workedMs = awakeWork(awakeAt, finished - began);
    lockFailures = 0;
    } catch (error) {
      watchMetric(metrics, 'sample');
      // 주기 도중 조회 캐시가 다시 만들어진 것도 원인이 식별된 실패다. 다음 주기는 새 손잡이로 읽는다. 연속 횟수는 잠금과 함께 센다.
      const changed = isWatchViewChanged(error);
      if (!changed && !isDatabaseBusy(error)) throw error;
      // 건너뛴 순회는 lastCycleAt을 옮기지 않으므로 그 순회가 일한 시간도 더해 둔다.
      if (began !== null) workedMs += awakeWork(awakeAt, measure() - began);
      lockFailures++;
      const why = changed ? "감시 조회가 다시 만들어져" : "원장 잠금으로";
      print(`[watch] ${why} 이번 주기를 건너뜀 (${lockFailures}/3): ${error.message}`);
      if (lockFailures >= 3) throw error;
    }
    // 재사용 자료를 대기 동안 붙잡아 두지 않는다(기존처럼 주기가 끝나면 버릴 수 있게).
    reads?.begin();
    try {await sleep(intervalMs,signal);}
    catch(error) {if(!signal?.aborted)throw error;}
  }} finally {
    signal?.removeEventListener("abort", closeHierarchyChanges);
    hierarchyChanges?.close();
    watchMetric(metrics, 'stop');
    queuedAI.clear();
    try {
      await explain?.stop();
      if(activeAI){const job=activeAI;job.controller.abort();await job.promise;}
    } finally {collections.close();}
  }
}
