// kadan watch와 감시 편지 보내기 (HW-3-impl: cli.mjs에서 옮김)
import { captureRuntimeVersion } from "../runtime-version.mjs";
import {createWatchReplayMetrics} from '../watch-replay-metrics.mjs';
import {createWatchProcessTop} from '../watch-process-top.mjs';
import { WatchAI } from "../watch-ai.mjs";
import { ExplainAI } from "../explain-ai.mjs";
import { cycleReads } from "../watch-reads.mjs";
import { createProcessCollections } from "../process-collections.mjs";
import { notifyUser, watchProcessName } from "../watch-system.mjs";
import { storageSnapshot, storageVersion } from "../storage.mjs";
import { PROFILE_FILE } from "../watch-cycle.mjs";
import {
  defaultProfilePath,
  readWatchProfile,
  applyWatchProfile,
  watchStartupWarnings,
  watchRouteNameWarnings,
} from "../watch-profile.mjs";
import { DecisionStore } from "../decisions.mjs";
import { createWatchStoreReaders } from "../watch-store-cache.mjs";
import { createWatchMailReader } from "../watch-mail-reader.mjs";
import { parseHierarchy } from "../hierarchy.mjs";
import { createSweepDiagnostics, createSweepPolicy } from "../watch-sweep-policy.mjs";
import { createLedgerArraySweep, resetWatchSweep } from "../watch-sweep.mjs";
import { createSweepRunner } from "../watch-sweep-run.mjs";
import { pruneHierarchy } from "../hierarchy-prune.mjs";
import { watchHierarchyChanges } from "../watch-hierarchy-changes.mjs";
import { watchAutopilotExpiry, autopilotWingmanSnapshot } from "../autopilot.mjs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { systemNotify } from "../user-notify.mjs";
import fs from "node:fs";
import path from "node:path";
import { floor } from "../floor.mjs";
import { appendLedger, ledgerHome, readLedger } from "../ledger.mjs";
import { acquireSendLock } from "../secretary-resume.mjs";
import { runWatch } from "../watch-runner.mjs";
import { createStoppedWatch } from "../watch-stopped.mjs";
import { readAwakeMs } from "../awake-clock.mjs";
import {createMachineMemoryWatch, readOngoingMachineAlert} from '../watch-machine-memory.mjs';
import { die, sessionName, lastStartFor, recordedPid } from "../cli-basics.mjs";
import { guardedSend } from "../cli-guarded-send.mjs";
import { HUMAN_IDLE_MS, forcedIdleMsFor, humanIdleMsFor, isNotificationHold } from "../notification-guard.mjs";
import { NotifyHoldTracker } from "../watch-notify-hold.mjs";
import { WATCH_ALERT_FOOTER, watchAlertText } from "../watch-notice-format.mjs";
import { SECRETARY } from "../mailbox.mjs";
import { choiceDialog } from "../choice-dialog.mjs";
import { readText } from "../watch-roles.mjs";
import {
  tmux, sendTmuxAccountKey, readTrustScreen, hasQuestionDialog, hasTrustPrompt, hasAgyTrustPrompt,
} from "../floor-tmux.mjs";
import { assertAlive } from "../claude-nudge.mjs";
import { watchEntries, watchLedgerFold, watchLedgerHandle } from "../watch-ledger-handle.mjs";

export { WATCH_ALERT_FOOTER };
// 감시기는 사람 선택 창(Claude 계정 창·일반 선택 목록, src/choice-dialog.mjs)에 멈춘 화면에 글·Enter를 넣지 않는다.
// 글 + Enter가 그 창의 기본 선택을 누를 수 있다(계정 창의 기본 선택은 Exit Claude Code다). 감시기가 보내는 모든 길(경보·놀고 있음 알림·
// 미확인 우편 재알림·429 재개·큐 Enter·감시AI 보고 전달)이 보내기 직전에 화면을 한 번 읽어 확인한다(바닥 화면 읽기 1회).
// 입력 보호와 같은 보류라 다음 순회에 다시 시도하고, 화면이 바뀌면 전달된다.
// 살아 있는 세션의 화면을 읽지 못하면(읽기 실패·빈 응답) 보내지 않는다(실패 닫힘, `KADAN_CHOICE_SCREEN_UNREADABLE` — 선택 창인지 모르는 창에 넣지 않는다).
// 화면 읽기 함수가 없는 바닥(시험용 가짜 바닥)은 확인할 방법이 없어 이 검사를 건너뛴다. 실제 바닥(tmux·herdr)은 모두 read가 있다.
// 일반 `kadan send`·우편은 이 검사를 거치지 않는다(범위 밖). 받아들인 한계: 확인과 붙여넣기 사이에 창이 새로 뜨는 경우는 못 막는다.
export function assertNoChoiceDialog(selectedFloor, session) {
  if (typeof selectedFloor?.read !== "function") return;
  const hold = (code, message) => { throw Object.assign(new Error(message), { code, delivery: "not-sent" }); };
  let screen = null;
  try { screen = readText(selectedFloor.read(session)); } catch { screen = null; }
  // 세션이 없어서 못 읽은 것은 이 보류가 아니다: 아래 전송의 생존·PID 검사가 `KADAN_SESSION_MISSING` 등으로 답하게 둔다
  // (죽은 수신자를 보류로 바꾸면 전달 실패 상신이 사라지고 꺼진 역할마다 알림밀림이 쌓인다).
  // 빈 화면도 못 읽은 것이다: 선택 창인지 알 수 없다.
  const unreadable = typeof screen !== "string" || screen.trim() === "";
  if (unreadable && typeof selectedFloor.alive === "function") {
    let alive = false;
    try { alive = selectedFloor.alive(session) === true; } catch { alive = false; }
    if (!alive) return;
  }
  if (unreadable) hold("KADAN_CHOICE_SCREEN_UNREADABLE", "전송 보류: 받는 창의 화면을 읽지 못해 사람 선택 창인지 확인할 수 없다 — 읽히면 다시 보낸다");
  if (choiceDialog(screen)) hold("KADAN_CHOICE_DIALOG", "전송 보류: 받는 창이 사람 선택 창에 멈춰 있다 — 감시기는 이 창에 글·키를 넣지 않는다. 사람이 창에서 고르거나 닫으면 다시 보낸다");
}

const COPY_MODE_CODES=['KADAN_PANE_IN_MODE','KADAN_PANE_MODE_UNKNOWN'];
// 복사 모드 조회가 됐고 복사 모드가 아니면 앞선 해제 실패는 지난 일이다. seen: 강제 없이 본 보류 사유(없으면 null).
const forgetCopyMode=(tracker,role,seen)=>{
  if (!COPY_MODE_CODES.includes(seen?.code)) tracker.copyModeLeft(role);
};

// 입력 보호로 밀린 횟수는 tracker가 받는 창 단위로 센다. 5번 연속이면 guardFor가 입력 보호를 뺀다(슈퍼감독 창은 30초만 본다).
function guardedWatchSend(tracker,args,role,guard) {
  const {send,...rest}=args;
  try {
    assertNoChoiceDialog(rest.floor,rest.session);
    // 이미 해제해 봤지만 안 풀린 창이면, 모드를 못 읽었을 때도 또 해제하지 않는다(같은 순회의 다른 알림, 사유가 바뀌어 다시 보내는 보고).
    if (tracker?.copyModeStuck(role)) {
      const seen=rest.floor.notificationHold?.(rest.session,guard);
      if (COPY_MODE_CODES.includes(seen?.code)) {
        throw Object.assign(new Error(seen.message),{code:seen.code,delivery:'not-sent'});
      }
      forgetCopyMode(tracker,role,seen);
    }
    const receipt=send({...rest,notificationGuard:tracker?tracker.guardFor(role,guard):guard});
    tracker?.delivered(role,receipt);
    return receipt;
  } catch (error) {
    // 붙여넣기는 됐고 기록만 실패한 경우도 전달이다.
    if (error.delivery==='sent') tracker?.delivered(role); else tracker?.sendFailed(role,error);
    throw error;
  }
}

export function sendWatchMessage(role,message,{home,selectedFloor=floor,
  readStart=home?session=>lastStartFor(session,readLedger(home)):lastStartFor,
  send=guardedSend,tracker=null,overlap=false,targetRoles}={}) {
  if (role==='@user') {
    const failure=notifyUser(message,spawnSync,{...(home?{home}:{}),kind:'alert',ring:true,...(overlap?{overlap:true}:{}),...(targetRoles?{targetRoles}:{})}).error;  // 이 길의 @user는 모두 경보(감시 AI 직행·RED 겹알림, 일반 감시기)라서 울린다.
    if (failure) { const error=new Error('사용자 알림 실패'); error.delivery='not-sent'; throw error; }
    return;
  }
  const session=sessionName(role);
  let start;
  // 시작 기록(원장)을 못 읽으면 창에 아무것도 넣기 전이다. '보내지 않음'을 밝혀 감시기가 사람에게 올리게 한다(원장 장애 경보 0건 방지).
  try { start=readStart(session); } catch (error) { throw Object.assign(error,{delivery:'not-sent'}); }
  // 감시 경보 우편은 기록용이다: 경보는 상태 변화로 닫히지 수신자 ack로 닫히지 않으므로 읽음 확인 안내를 붙이지 않고
  // 미확인 우편 재알림 대상에서도 뺀다(2026-10-05 [kyle] 소음 줄이기). 해소 우편도 없으므로 받는 쪽이 행동 전에
  // 지금 상태를 확인한다(감독 템플릿의 현황 확인 절차).
  return guardedWatchSend(tracker,{send,...(home?{home}:{}),floor:selectedFloor,session,role,
    message:watchAlertText(message,{secretary:role===SECRETARY||start?.roleProfile==='secretary'}),
    source:'watch',recordedPid:recordedPid(start),notificationOnly:true,omitInstructions:true},role,{humanIdleMs:humanIdleMsFor(start)});
}

// 사람이 이 시간 안에 창에서 키를 눌렀으면 입력 중으로 보고 미확인 우편 알림을 미룬다.
// 2026-09-23 [kyle]: 10분은 계속 대화하는 창의 질문 알림을 너무 늦춰 30초로 줄였다. 입력창 글 검사는 그대로다.
// 이 상수는 기본(30초)일 뿐이다. 창마다 실제로 쓰는 값은 humanIdleMsFor(start)가 고른다(슈퍼감독 2분, 2026-10-22).
export const WATCH_MAIL_HUMAN_IDLE_MS = HUMAN_IDLE_MS;

export function sendWatchMailReminder(role,message,expectedPid,{
  selectedFloor=floor,readStart=lastStartFor,send=guardedSend,tracker=null,
}={}) {
  const session=sessionName(role);
  const start=readStart(session);
  if (expectedPid == null || expectedPid === '' || String(recordedPid(start)) !== String(expectedPid)) {
    const error=new Error('미확인 우편 알림 수신 세대 변경');
    error.delivery='not-sent';
    throw error;
  }
  return guardedWatchSend(tracker,{send,floor:selectedFloor,session,role,message,source:'watch',recordedPid:expectedPid,
    notificationOnly:true,omitInstructions:true},role,{humanIdleMs:humanIdleMsFor(start)});
}

// 놀고 있음 본인 알림은 감독 창에 붙여넣는 우편이라, 사람이 그 창에서 대화 중이면 미룬다.
// 사용자가 슈퍼감독과 직접 대화하는 창에 반쯤 쓴 문장 뒤에 붙지 않게 한다(2026-10-05). 읽음 재알림도 만들지 않는다.
export function sendWatchNudge(role,message,{selectedFloor=floor,readStart=lastStartFor,send=guardedSend,tracker=null}={}) {
  const session=sessionName(role);
  let start;
  // 시작 기록을 못 읽으면 창에 넣기 전이다(sendWatchMessage와 같다). 1회뿐인 안내(진행자격·배정미전달·오래된미확정)가 소모되지 않게 한다.
  try { start=readStart(session); } catch (error) { throw Object.assign(error,{delivery:'not-sent'}); }
  return guardedWatchSend(tracker,{send,floor:selectedFloor,session,role,message,source:'watch',
    recordedPid:recordedPid(start),notificationOnly:true,omitInstructions:true},role,{humanIdleMs:humanIdleMsFor(start)});
}

// 바닥이 보류 조회를 지원하지 않으면 기존처럼 보류 없이 진행한다.
// 5번 연속 밀린 창은 강제 차례다. 보호가 30초인 창은 사전 확인도 건너뛰고, 슈퍼감독 창은 마지막 입력 뒤 30초를
// 사전 확인한다(2026-10-22 [kyle] 결정 B; 값은 forcedIdleMsFor 하나가 고른다). 걸리면 입력 보호 밀림으로 세어 횟수가 유지된다.
export function watchMailHold(role,{selectedFloor=floor,readStart=lastStartFor,tracker=null}={}) {
  const session=sessionName(role);
  const humanIdleMs=humanIdleMsFor(readStart(session));
  let guard={humanIdleMs};
  if (tracker?.forced(role)) {
    // 바닥이 force 표시를 보고 같은 함수로 30초로 줄인다(전송 경로 guardFor와 같은 모양으로 넘긴다).
    if (forcedIdleMsFor(humanIdleMs)===null) return null;
    guard={humanIdleMs,force:true};
  }
  const held=selectedFloor.notificationHold?.(session,guard) ?? null;
  // 입력 보호 코드만 미룸으로 센다(herdr의 프로세스 신원 미확인 같은 다른 오류는 세지 않는다).
  if (held) tracker?.heldIfGuard(role,{...held,delivery:'not-sent'});
  return held;
}

// 붙여넣기 직전에야 걸리는 사람 선택 창·신뢰 창·질문 창과 읽히지 않는 화면을 먼저 본다(보류면 그 오류, 아니면 null).
// 신뢰 창·질문 창은 tmux 바닥이 붙여넣기 직전에만 거절한다(checkTrustPrompt). 같은 읽기와 같은 판정을 쓴다.
// 신뢰 창 확인용 화면 읽기가 실패하면 보류로 보지 않는다: 실제 전송의 검사가 답한다.
function dialogHold(role,{selectedFloor=floor,tracker=null,
  readTrust=selectedFloor.name==='tmux'?readTrustScreen:null}={}) {
  const session=sessionName(role);
  try {
    assertNoChoiceDialog(selectedFloor,session);
    const screen=readTrust?.(session)??'';
    const trust=hasAgyTrustPrompt(screen)||hasTrustPrompt(screen);
    const code=hasQuestionDialog(screen)?'KADAN_QUESTION_DIALOG':trust?'KADAN_TRUST_PROMPT':null;
    if (code) throw Object.assign(new Error('전송 보류: 받는 창이 사람의 답을 기다린다'),{code,delivery:'not-sent'});
  } catch (error) {
    if (!isNotificationHold(error)) return null;
    tracker?.heldIfGuard(role,error);
    return error;
  }
  return null;
}

// 미확인 우편·보류된 경보·감시AI 보고가 예약을 원장에 쓰기 전에, 지금 보내면 또 밀리는지 붙여넣지 않고 본다(밀리면 사유, 아니면 null).
// 이 확인이 없으면 막힌 창 앞에서 순회마다 예약과 보류 결과가 원장에 쌓인다. 밀림 횟수는 실제 전송과 똑같이 센다.
// 시작 기록(원장)을 못 읽으면 던진다: '보류 없음'으로 읽지 않는다.
export function watchWindowHold(role,options={}) {
  const {selectedFloor=floor,tracker=null}=options;
  const session=sessionName(role);
  const held=dialogHold(role,options)??watchMailHold(role,options);
  // 강제 차례의 슈퍼감독 창은 위 확인이 기록보기 조회를 건너뛴다. tmux가 통째로 실패하면 보류 사유가 아닌 '확인 실패'만 남으므로
  // 강제 없이 한 번 더 봐서 사유를 가린다. 그래도 보류 사유가 아니면 처음 답(held)을 그대로 돌려준다.
  const unclear=held&&selectedFloor.name==='tmux'&&!isNotificationHold({...held,delivery:'not-sent'});
  if (held&&!unclear) return held;
  if (!tracker?.forced(role)) return held;
  // 강제 차례는 위 확인이 건너뛴다. 강제로도 못 푸는 사유면 보내 봐야 또 밀리므로 강제 없이 한 번 더 본다.
  const humanIdleMs=humanIdleMsFor((options.readStart??lastStartFor)(session));
  // 슈퍼감독 창은 위에서 이미 강제 기준으로 확인했다. herdr는 그 확인이 기록 보기·신뢰 창까지 보므로 끝이다. 강제 없이
  // 또 보면 일하는 중이라는 이유로 화면 안정 기록이 지워져 전달이 끝없이 밀린다. tmux는 복사 모드 확인이 빠져 더 본다.
  if (selectedFloor.name!=='tmux'&&forcedIdleMsFor(humanIdleMs)!==null) return null;
  const stuck=selectedFloor.notificationHold?.(session,{humanIdleMs});
  forgetCopyMode(tracker,role,stuck);
  if (!stuck||forceFrees(selectedFloor,stuck,tracker.copyModeStuck(role))
    ||!isNotificationHold({...stuck,delivery:'not-sent'})) return held;
  tracker.heldIfGuard(role,{...stuck,delivery:'not-sent'});
  return stuck;
}

// 경보·감시AI 보고의 재시도용. 확인하지 못하거나 입력 보호 사유가 아니면 null이다: 평소처럼 보내 보고 그 결과를 기록한다.
export function watchAlertHold(role,options={}) {
  try {
    const held=watchWindowHold(role,options);
    return held&&isNotificationHold({...held,delivery:'not-sent'}) ? held : null;
  } catch { return null; }
}
// 강제 차례에 실제 전송이 풀고 넣을 수 있는 사유인가: 사람 입력, tmux 복사 모드(해제), herdr의 일하는 중(그대로 받는다).
// copyModeStuck: 실제 전송이 이미 해제해 봤지만 안 풀린 복사 모드. 사람이 빠져나올 때까지 또 해 보지 않는다(KDN-TODO-794).
function forceFrees(selectedFloor,{code,message},copyModeStuck) {
  if (['KADAN_HUMAN_ACTIVE','KADAN_HUMAN_ACTIVITY_UNKNOWN'].includes(code)) return true;
  if (code==='KADAN_PANE_IN_MODE') return selectedFloor.name==='tmux'&&!copyModeStuck;
  return code==='KADAN_HERDR_NOT_READY'&&/: working$/u.test(message??'');
}

// 자동 계속 멈춤 1회 재개(src/watch-auto-continue-resume.mjs)의 전송 묶음. 깨움(claude-nudge.mjs)과 같이 tmux 바닥에서만 준다.
// verify(screen): 지금 화면이 감시 순회가 본 그 멈춤(빈 입력창 바로 위 멈춤 줄·선택 창 아님·일하는 중 아님)인지. 못 읽은 화면은 거짓이다.
// cycle: {generation(세대 열쇠), snapshot(감시 순회가 화면을 관찰할 때 쓴 원장 길이), verifyEnter(screen)}.
// hold는 원장에 시도 줄을 쓰기 전에 보는 일시 보류다: 세대 변경·화면 변경·사람 입력(슈퍼감독 2분, 그 밖 30초).
// send는 붙여넣기 바로 앞에서 세대·생존·PID와 화면을 다시 확인하고, 붙여넣은 뒤 Enter 직전에 세대와 화면을 한 번 더 본다(verifyEnter):
// 그 1초 사이 세대가 바뀌었거나 선택 창·한도 메뉴·활성 한도 바닥글·일하는 표시가 떴거나 입력창 위 글이 바뀌었으면 Enter를 누르지 않고
// 실패로 끝낸다(본문은 입력창에 남는다).
// 입력 보호는 강제 차례 없이 늘 지킨다(밀림 횟수도 세지 않는다). 재개 문구는 읽음 확인이 필요 없는 알림으로 보낸다.
// 비용: 시작 기록은 세대마다 한 번만 원장 배열 전체에서 찾고(known), 그 뒤로는 새로 붙은 줄만 본다. 보류가 몇 시간 이어져도
// 주기마다 배열 전체를 훑지 않는다. 원장이 10배면 세대당 그 한 번과 실제 전송 때 guardedSend의 훑기만 10배다.
function autoContinueResumeSender(selectedFloor, readEntries, sendFresh, home) {
  const known = new Map(); // 세션 → {generation, start, length(여기까지 본 원장 길이)}
  // 지금 세대의 시작 기록. snapshot 뒤에 이 세션의 start·stop이 붙었으면 PID가 같아도 다른 세대라 null이다
  // (관찰과 전송 사이에 같은 PID로 다시 시작한 세션에 보내고 옛 세대로 기록하지 않게 한다). 기준이 없거나 배열이 줄었어도 null.
  const startFor = (session, cycle) => {
    const entries = readEntries();
    // 감시 수집 손잡이: snapshot은 관찰 때의 원장 위치다. 그 뒤에 이 세션의 start·stop이 붙었으면 다른 세대(null),
    // 아니면 접어 둔 마지막 start다(배열 길과 같은 답). 새 사건이 붙었을 때만 그 세션의 수명 사건을 종류 색인으로 읽는다.
    const handle = watchLedgerHandle(entries);
    if (handle) {
      if (!Number.isInteger(cycle?.snapshot) || handle.position < cycle.snapshot) return null;
      if (handle.position > cycle.snapshot &&
          handle.kind(['start', 'stop'], {after: cycle.snapshot, key: session}).length) return null;
      return handle.fold('lifecycle').start.get(session) ?? null;
    }
    if (!Number.isInteger(cycle?.snapshot) || entries.length < cycle.snapshot) return null;
    let seen = known.get(session);
    if (seen?.generation !== cycle.generation || seen.length > entries.length) {
      seen = {generation: cycle.generation, start: lastStartFor(session, entries), length: entries.length};
      known.set(session, seen);
    }
    for (let at = Math.min(seen.length, cycle.snapshot); at < entries.length; at++) {
      const entry = entries[at];
      if (entry?.session !== session || (entry.kind !== 'start' && entry.kind !== 'stop')) continue;
      if (at >= cycle.snapshot) return null;
      if (entry.kind === 'start') seen.start = entry; // 같은 세대를 다시 연 기록(reused)
    }
    seen.length = entries.length;
    return seen.start;
  };
  const sameGeneration = (start, expectedPid) => start != null && String(recordedPid(start)) === String(expectedPid);
  const screenOf = session => {
    try { return readText(selectedFloor.read(session)); } catch { return null; }
  };
  return {
    lock: role => acquireSendLock(home ?? ledgerHome(), sessionName(role), {waitMs: 0}),
    hold: (role, expectedPid, verify, cycle) => {
      const session = sessionName(role);
      const start = startFor(session, cycle);
      if (!sameGeneration(start, expectedPid)) return 'generation-changed';
      if (!verify(screenOf(session))) return 'screen-changed';
      const held = selectedFloor.notificationHold?.(session, {humanIdleMs: humanIdleMsFor(start)}) ?? null;
      return held ? held.code ?? 'held' : null;
    },
    send: (role, message, expectedPid, verify, cycle) => {
      const session = sessionName(role);
      const start = startFor(session, cycle);
      const refuse = text => { throw Object.assign(new Error(text), {delivery: 'not-sent'}); };
      if (!sameGeneration(start, expectedPid)) refuse('자동 계속 재개 세대 변경');
      const guardedFloor = {...selectedFloor, send: (target, body, options) => {
        if (!sameGeneration(startFor(session, cycle), expectedPid)) refuse('자동 계속 재개 세대 변경');
        if (!verify(screenOf(session))) refuse('전송 직전 화면 변경');
        try { assertAlive(selectedFloor, session, expectedPid); } catch (error) { refuse(error.message); }
        return selectedFloor.send(target, body, {...options, beforeEnter: () => {
          // 붙여넣은 뒤 1초 사이에도 세대가 바뀔 수 있다. 이미 기억한 세대 기준으로 새로 붙은 줄만 본다(못 읽으면 던져 Enter를 보류한다).
          if (!sameGeneration(startFor(session, cycle), expectedPid)) {
            throw Object.assign(new Error('Enter 직전 세대 변경'), {code: 'generation-changed-before-enter'});
          }
          if (cycle.verifyEnter(screenOf(session))) return;
          throw Object.assign(new Error('Enter 직전 화면 변경'), {code: 'screen-changed-before-enter'});
        }});
      }};
      return sendFresh({floor: guardedFloor, session, role, message, source: 'watch', recordedPid: expectedPid,
        notificationOnly: true, omitInstructions: true, notificationGuard: {humanIdleMs: humanIdleMsFor(start)}});
    },
  };
}

// 주기 시작의 수집을 고정하지 않는다. 매 호출에서 새 사건을 따라잡고, guardedSend도 전송 직전에 다시 확인한다.
// 세대 확인(readStart)은 접어 둔 마지막 start를 읽는다. 실제 전송(guardedSend)은 원장 배열을 받는 공용 경로라,
// 감시 수집 손잡이면 전송하는 동안만 그 판정이 읽는 종류만 모은 임시 배열을 넘긴다(원장 전체 배열을 만들지 않고, 전송이 끝나면 놓인다).
//  - 알림(경보·놀고 있음·우편 재알림·자동 재개 — 지침을 붙이지 않는다): 세션 소유·PID 대조(session-ownership.mjs)와
//    시작 폴더·계열 겹침(cli-guarded-send.mjs·cli-family.mjs)이 읽는 수명 3종.
//  - 지침을 붙이는 전송(작업자·검수자 429 재개. 자유 세션 재개는 위 알림 쪽): 위에 더해 역할 지침(role-instructions.mjs)이 읽는 종류 — 지침 세대·전문 판정의
//    send·send-failed, 담당·완료 판정의 send·done·handover(handover-state.mjs),
//    관계표 경로의 hierarchy-loaded(hierarchy-register.mjs).
// 감시 전송은 발령(taskId)·답장 연결(mailContext)을 싣지 않는다. 실으면 카드 판정이 다른 종류를 읽으므로 보내지 않고 던진다.
// 이 데이터가 10배면? 알림은 종류 색인으로 그 3종의 건수만큼만 읽는다. 지침 전송은 색인에 없는 종류(send 등)가 있어
// 원장을 한 번 흘려 읽는 시간이 10배다(남기는 것은 그 종류뿐이다). 전송이 없는 주기는 읽지 않는다.
const SEND_NOTICE_KINDS = ['start', 'stop', 'revive'];
const SEND_INSTRUCTION_KINDS = [...SEND_NOTICE_KINDS, 'send', 'send-failed', 'done', 'handover', 'hierarchy-loaded'];
const startOf = (session, entries) => {
  const life = watchLedgerFold(entries, 'lifecycle');
  return life ? life.start.get(session) ?? null : lastStartFor(session, entries);
};
export function createWatchSenders(readEntries, {selectedFloor=floor, tracker=null, send=guardedSend, readTrust, home}={}) {
  const readStart = session => startOf(session, readEntries());
  const sendFresh = args => {
    if (args.taskId != null || args.mailContext) throw new Error('감시 전송은 발령·답장 연결을 싣지 않는다');
    const kinds = args.omitInstructions ? SEND_NOTICE_KINDS : SEND_INSTRUCTION_KINDS;
    return send({...args, ...(home?{home}:{}), readEntries: () => watchEntries(readEntries(), kinds)});
  };
  const options = {selectedFloor, tracker, readStart, send:sendFresh};
  return {
    // lockAlert: 잠금막힘 경보. 받는 창의 입력 보호 횟수·강제 넣기와 섞지 않는다(watch-notify-hold.mjs lockAlertView).
    sendAlert: (role, message, {lockAlert = false, ...extra} = {}) => {
      const wait = lockAlert ? tracker?.forcedHold(role) : null;
      if (wait) throw wait;
      return sendWatchMessage(role, message, {...options, home, ...(lockAlert ? {tracker: tracker?.lockAlertView()} : {}), ...extra});
    },
    sendNudge: (role, message) => sendWatchNudge(role, message, options),
    sendMailReminder: (role, message, expectedPid) =>
      sendWatchMailReminder(role, message, expectedPid, options),
    mailHold: role => watchWindowHold(role, {...options, readTrust}),
    alertHold: (role, {lockAlert = false} = {}) => (lockAlert ? tracker?.forcedHold(role) : null)
      ?? watchAlertHold(role, {...options, readTrust, ...(lockAlert ? {tracker: tracker?.lockAlertView()} : {})}),
    // solo(자유 세션): 역할 지침이 없으므로 알림과 같은 좁은 읽기로 보낸다. 읽음 확인 안내도 붙이지 않는다 —
    // 미확인 우편이 되면 재알림이 그 창에 또 들어가고, 그 재알림이 '새 입력'으로 읽혀 다음 재개 예약을 취소한다.
    resume429: (role, message, expectedPid, {solo = false} = {}) => {
      const session = sessionName(role), start = readStart(session);
      if (String(recordedPid(start)) !== String(expectedPid)) {
        throw new Error('429 재개 세대 변경');
      }
      assertNoChoiceDialog(selectedFloor, session);
      // solo: 붙여넣은 뒤 Enter까지 1초 사이에 선택 창이 뜨거나 세대가 바뀌면 Enter를 누르지 않는다. 바닥이 본문은 붙은 실패(unknown)로
      // 닫으므로 다시 보내지 않는다. beforeEnter를 모르는 바닥(herdr)은 이 값을 무시한다(자기 전송 검사만 한다).
      const target = !solo ? selectedFloor : {...selectedFloor, send: (to, body, sendOptions) => selectedFloor.send(to, body,
        {...sendOptions, beforeEnter: () => {
          const latest = readStart(session);
          if (String(recordedPid(latest)) !== String(expectedPid) || latest?.t !== start?.t) {
            throw Object.assign(new Error('Enter 직전 세대 변경'), {code:'generation-changed-before-enter'});
          }
          assertNoChoiceDialog(selectedFloor, session);
        }})};
      sendFresh({floor:target, session, role, message, source:'watch', recordedPid:expectedPid,
        ...(solo ? {notificationOnly:true, omitInstructions:true, notificationGuard:{humanIdleMs:humanIdleMsFor(start)}} : {})});
    },
    sendQueueEnter: typeof selectedFloor.sendEnter === 'function' ? (role, expectedPid) => {
      const session = sessionName(role);
      if (String(recordedPid(readStart(session))) !== String(expectedPid)) {
        throw new Error('입력 큐 재개 세대 변경');
      }
      assertNoChoiceDialog(selectedFloor, session);
      return selectedFloor.sendEnter(session);
    } : null,
    autoContinueResume: selectedFloor.name === 'tmux' ? autoContinueResumeSender(selectedFloor, readEntries, sendFresh, home) : null,
    // Claude 계정 창 자동 선택(src/account-copy.mjs)의 키 전송 묶음. tmux 바닥에서만 준다(다른 바닥은 알림만).
    // 원장을 읽지 않는다: 세대는 감시 순회가 관찰한 pane PID(expectedPid)를 바닥이 지금 pane PID와 대조해 확인한다(다시 띄운 세션은 PID가 다르다).
    // 바닥은 키마다 세션 생존·pane PID·기록보기·사람 입력(30초)을 확인하고, 그 뒤 보내기 바로 앞에서 beforeKey(화면 재확인)를 부른다.
    // 계정 창 자동 선택 키는 슈퍼감독·비서 창도 30초 보호다(우편·경보 글의 2분 보호와 별개).
    accountCopy: selectedFloor.name === 'tmux' ? {
      read: role => readTrustScreen(sessionName(role), {home}),
      key: (role, name, expectedPid, beforeKey) => sendTmuxAccountKey(sessionName(role), name, {expectedPid, beforeKey, home}),
      paneLive: (role, expectedPid) => {
        const state = tmux(["display-message", "-p", "-t", `=${sessionName(role)}:`, "#{pane_pid}|#{pane_dead}"], undefined, {home});
        return state.status === 0 && state.stdout.trim() === `${expectedPid}|0`;
      },
    } : null,
  };
}

// 정리 판정은 원장 배열을 받는 공용 경로다. 감시 수집 손잡이면 하루 한 번 정리하는 동안만, 그 판정이 읽는 종류만 모은
// 임시 배열을 넘긴다(원장 전체 배열을 만들지 않는다). 읽는 종류: 수명·죽음 판정(hierarchy-prune.mjs)의 start·stop·alert·send·done,
// 카드 표시 상태(card-center.mjs)의 plan·send·done·start·handover, 든 일 판정(handover-state.mjs)의 send·done·handover.
// 감시 정리는 관계표 파일을 받아 부르므로 관계표 경로 기록(hierarchy-loaded)은 읽지 않는다.
// 이 데이터가 10배면? 색인에 없는 종류(send·plan)가 있어 그 하루 한 번 원장을 흘려 읽는 시간이 10배다(남기는 것은 그 종류뿐이다).
const PRUNE_KINDS = ['start', 'stop', 'alert', 'send', 'done', 'plan', 'handover'];
export function createWatchPruner(reads, {home = ledgerHome(), selectedFloor = floor} = {}) {
  return ({file, now, onFullRead}) => pruneHierarchy({home, floor:selectedFloor, file,
    apply:true, now:() => now, onFullRead,
    // 두 잠금을 잡은 뒤 호출된다. 세 목록과 version을 같은 읽기 시점에서 맞춘다.
    readCurrentSnapshot:() => storageSnapshot(home, () => ({
      entries:watchEntries(reads.readEntries(), PRUNE_KINDS),
      // 기존 listSummaries에는 파생된 카드 이력이 없다. 정리의 표시 상태 판정을 보존한다.
      cards:reads.readCards().map(({watchHistorySummary, ...card}) => card),
      works:reads.readWorks(), version:storageVersion(home),
    })),
  });
}

export function cmdWatch(argv, flags) {
  const usage =
    "사용법: kadan watch [--profile <JSON파일>] [--interval 초] [--stall 횟수] [--stall-after 분] [--start-report-after 분] " +
    "[--completion-grace 분] [--idle 분] [--route <판>=<역할>]... [--super <역할>] [--hierarchy <JSON파일>] [--hierarchy-prune off] [--user-notify] " +
    "[--judge-cmd <셸 명령>] [--judge-cooldown 분]\n  --profile: 정식 명령을 담은 JSON({flags,env}). 직접 준 옵션이 우선. " +
    "옵션이 하나도 없고 $KADAN_HOME/" + PROFILE_FILE + "이 있으면 자동 적용.";
  if (flags.help) {
    console.log(usage);
    return;
  }
  if (argv.length > 0) die(usage, 2);
  const allowed = new Set([
    "profile",
    "interval",
    "stall",
    "stall-after",
    "start-report-after",
    "completion-grace",
    "idle",
    "route",
    "super",
    "hierarchy",
    "hierarchy-prune",
    "user-notify",
    "judge-cmd",
    "judge-cooldown",
  ]);
  const unknown = Object.keys(flags).find((name) => !allowed.has(name));
  if (unknown) die(`watch가 모르는 옵션: --${unknown}`, 2);
  if (flags.profile === true || Array.isArray(flags.profile)) die("watch --profile에는 파일 하나가 필요하다", 2);
  const defaultProfile = defaultProfilePath(ledgerHome());
  const profileFile = flags.profile ? path.resolve(flags.profile) : Object.keys(flags).length === 0 && fs.existsSync(defaultProfile) ? defaultProfile : null;
  let profile = null;
  if (profileFile) {
    try { profile = readWatchProfile(profileFile); } catch (error) { die(error.message, 2); }
    delete flags.profile;
    const applied = applyWatchProfile(flags, profile);
    console.log(`감시 프로필 적용: ${profileFile}${applied.length ? " (" + applied.join(", ") + ")" : " (적용한 옵션 없음)"}`);
    for (const line of profile.retired ?? []) console.error(`안내: 감시 프로필의 없어진 옵션을 무시한다 — ${line}. 프로필에서 지워도 된다.`);
  }
  for (const line of watchStartupWarnings(flags, {profileFile, defaultProfile, exists: fs.existsSync})) console.error(line);

  const intervalSeconds = flags.interval == null ? 60 : Number(flags.interval);
  const stallAfterMinutes=flags["stall-after"]==null?5:Number(flags["stall-after"]);
  const startReportMinutes=flags["start-report-after"]==null?5:Number(flags["start-report-after"]);
  if(!Number.isFinite(stallAfterMinutes)||stallAfterMinutes<=0||!Number.isFinite(startReportMinutes)||startReportMinutes<=0)die("감시 시간은 0보다 큰 분이어야 한다",2);
  const completionGrace = flags['completion-grace'];
  const completionGraceMinutes = completionGrace == null ? 15 : Number(completionGrace);
  if (completionGrace === true || Array.isArray(completionGrace) ||
      !Number.isFinite(completionGraceMinutes) || completionGraceMinutes < 0) {
    die("watch --completion-grace는 0 이상의 분이어야 한다", 2);
  }
  const stallN = flags.stall == null ? 2 : Number(flags.stall);
  // 감독 멈춤: --idle 분 뒤 본인에게, 그 두 배가 되면 상위에게(2026-10-05 [kyle] 결정으로 30분 → 15분).
  const idleMinutes = flags.idle == null ? 15 : Number(flags.idle);
  if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0) {
    die("watch --interval은 0보다 큰 초여야 한다", 2);
  }
  if (!Number.isInteger(stallN) || stallN <= 0) {
    die("watch --stall은 1 이상의 정수여야 한다", 2);
  }
  if (!Number.isFinite(idleMinutes) || idleMinutes <= 0) {
    die("watch --idle은 0보다 큰 분이어야 한다", 2);
  }
  if (flags.super === true || Array.isArray(flags.super)) {
    die("watch --super에는 역할 하나가 필요하다", 2);
  }
  if (flags["judge-cmd"] === true || Array.isArray(flags["judge-cmd"])) {
    die("watch --judge-cmd에는 셸 명령 하나가 필요하다", 2);
  }
  const judgeCooldownMinutes =
    flags["judge-cooldown"] == null ? 5 : Number(flags["judge-cooldown"]);
  if (!Number.isFinite(judgeCooldownMinutes) || judgeCooldownMinutes <= 0) {
    die("watch --judge-cooldown은 0보다 큰 분이어야 한다", 2);
  }

  const routeValues =
    flags.route == null
      ? []
      : Array.isArray(flags.route)
        ? flags.route
        : [flags.route];
  const routes = new Map();
  for (const value of routeValues) {
    if (typeof value !== "string" || !/^[^-=\s][^=\s]*=[^=\s]+$/.test(value)) {
      die(`잘못된 watch route: ${String(value)} (예: w1=w1-감독)`, 2);
    }
    const [board, role] = value.split("=");
    routes.set(board, role);
  }

  const prune = flags["hierarchy-prune"];
  if (prune != null && prune !== "off") die("watch --hierarchy-prune은 off만 쓸 수 있다(기본은 켬)", 2);
  let parents = new Map();
  if (flags.hierarchy != null) {
    try {
      if (typeof flags.hierarchy !== "string") throw new Error("파일 경로 하나가 필요하다");
      parents = parseHierarchy(JSON.parse(fs.readFileSync(flags.hierarchy, "utf8")));
    } catch (error) {
      die(`watch hierarchy 읽기 실패: ${error.message}`, 2);
    }
  }
  try {
    const liveNow = floor.list().filter((item) => item.alive !== false).map((item) => item.session);
    for (const line of watchRouteNameWarnings(routes, flags.super || null, liveNow)) console.error(line);
  } catch { /* 살아 있는 세션을 못 읽으면 경고만 건너뛴다 */ }
  const watchController=new AbortController();
  const stopWatch=()=>watchController.abort();
  process.once('SIGTERM',stopWatch);process.once('SIGINT',stopWatch);
  // 한 주기 안에서 원장이 바뀌지 않았으면 전체 읽기를 재사용한다. 감시AI 보고도 같은 읽기를 쓴다.
  const metrics = createWatchReplayMetrics({top: createWatchProcessTop()});
  const stores = createWatchStoreReaders(ledgerHome(), metrics);
  let mailRoles = [];
  // 수집도 아래 reads를 거쳐 카드·업무를 읽는다. 그래야 같은 주기의 범위 계산이 수집이 방금 읽은 목록을 다시 쓴다.
  const mailReader = createWatchMailReader(ledgerHome(), null, {
    readCards:() => reads.readCards(), readWorks:() => reads.readWorks(), readRoles:() => mailRoles, metrics,
  });
  const reads=cycleReads({readEntries:mailReader.readEntries,readCards:stores.cards.read,
    readWorks:stores.works.read,version:()=>storageVersion(ledgerHome())});
  const record=entry => appendLedger({ ...entry, t: new Date().toISOString() });
  const sweepPolicy=createSweepPolicy({diagnostics:createSweepDiagnostics(path.join(ledgerHome(),'diagnostics'))});
  const sweepRunner=createSweepRunner({
    engine:createLedgerArraySweep({access:mailReader.sweepAccess}),policy:sweepPolicy, metrics,
    reset:keys=>resetWatchSweep(mailReader,keys),
    onError:error=>console.error(`[watch] 정기 대조 실패: ${error.message}`)});
  const holdTracker=new NotifyHoldTracker({record});
  const senders=createWatchSenders(reads.readEntries,{tracker:holdTracker,home:ledgerHome()});
  const processName=watchProcessName(ledgerHome());
  const collections = createProcessCollections();
  if(processName!=='kadan-watch')console.log(`감시 프로세스 이름: ${processName}`);
  return runWatch({
    home: ledgerHome(),
    metrics,
    machineMemory: createMachineMemoryWatch({home: ledgerHome(),
      previousAlert: now => readOngoingMachineAlert(ledgerHome(), {now})}),
    collections,
    runtime:captureRuntimeVersion(),
    floor,
    readEntries: reads.readEntries,
    readMailLetters: mailReader.letters,
    projectEntries: mailReader.project,
    rememberObservedRoles: roles => { mailRoles = roles; },
    readCards: reads.readCards,
    readWorks: reads.readWorks,
    readDecisions: () => new DecisionStore(ledgerHome()).readList(),
    reads,
    startReportGraceMs: startReportMinutes*60_000,
    completionGraceMs: completionGraceMinutes*60_000,
    stallAfterMs: stallAfterMinutes*60_000,
    record,
    holdTracker,
    sweepTick: () => sweepRunner.tick(),
    // 잠든 역할 앞 질문은 맥 알림으로 직접 낸다. spawnSync를 그대로 넘긴다(시험 관문 KADAN_NOTIFY=off가 그 함수로 알아본다).
    sleepingNotify: message => systemNotify(message, spawnSync),
    stoppedWatch: createStoppedWatch({home: ledgerHome(), intervalMs: intervalSeconds * 1000,
      notify: message => systemNotify(message, spawnSync)}),
    awakeNow: () => readAwakeMs(),
    ...senders,
    // 감시AI는 수집 손잡이를 받는다. 책임 판정에는 판독기의 주소 해석(손잡이 그대로)을 쓴다.
    ai: flags['judge-cmd']
      ? new WatchAI({home:ledgerHome(), floor, send:senders.sendAlert, alertHold:senders.alertHold,
        readEntries:reads.readEntries,
        readCards:reads.readCards, readWorks:reads.readWorks, projectEntries:mailReader.project})
      : null,
    explain: new ExplainAI({home:ledgerHome(),print:console.log,collections}),
    hierarchyPath: flags.hierarchy ? path.resolve(flags.hierarchy) : null,
    profilePath: profileFile,
    intervalMs: intervalSeconds * 1000,
    stallN,
    routes,
    superRole: flags.super || null,
    parents,
    loadHierarchy: flags.hierarchy ? () => {
      // 바깥 parents를 미리 덮어쓰지 않는다. 받아들일지(기록 성공 뒤)는 runWatch가 정한다.
      const text = fs.readFileSync(flags.hierarchy, "utf8");
      const hash = createHash("sha256").update(text).digest("hex");
      return { parents: parseHierarchy(JSON.parse(text)), path: path.resolve(flags.hierarchy), hash, text };
    } : null,
    // 관계표가 바뀌면(새 역할 등록 등) 60초 주기를 기다리지 않고 관계표만 다시 읽는다(2026-12-11 세션바 지연).
    watchHierarchy: flags.hierarchy ? file => watchHierarchyChanges(file) : null,
    pruneHierarchy: flags.hierarchy && prune !== "off"
      ? createWatchPruner(reads)
      : null,
    checkAutopilotExpiry: ({entries, now}) => watchAutopilotExpiry({entries, now, home: ledgerHome()}),
    // Wingman 경로용 스냅샷. 사용자로 갈 놀고 있음 2단·정체 경보가 있는 주기에만 불린다(주기당 최대 1회, 결정 저장소 읽기 포함).
    readAutopilotWingman: ({entries, now}) => autopilotWingmanSnapshot(entries, now),
    idleMs: idleMinutes * 60 * 1_000,
    userNotify: flags["user-notify"] === true,
    judgeCmd: flags["judge-cmd"] || null,
    judgeCooldownMs: judgeCooldownMinutes * 60 * 1_000,
    signal:watchController.signal,
  }).finally(()=>{
    collections.close();
    process.removeListener('SIGTERM',stopWatch);process.removeListener('SIGINT',stopWatch);
  });
}
