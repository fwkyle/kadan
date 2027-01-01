import {watchLedgerHandle} from './watch-ledger-handle.mjs';
// 감시 경보 본문·해소 알림·경보 기록 (HW-3-impl: watch-runner.mjs에서 옮김)
import { proceedHint } from "./decision-proceed.mjs";
import { normalWatchVerdict } from "./watch-report.mjs";
import { DISCONNECT_ALERT_KINDS } from "./watch.mjs";
import { phraseAction, phraseOfLine, parseResetInMs, resumeHint } from "./watch-stop-phrases.mjs";
import { idleCountsText, idleOwnText, idleRegisterHint, idleTurnHint, buildIdleNudge } from "./watch-supervisor.mjs";
import { ocxAlertLine } from "./ocx-refresh.mjs";
import { WATCH_ALERT_FOOTER } from "./watch-notice-format.mjs";
import { ACCOUNT_USER_ALERT_ID } from "./watch-choice-dialog.mjs";
import { TMUX_DOWN_BASIS } from "./watch-tmux-down.mjs";

export function clockTime(at) {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, "0")}:${String(
    date.getMinutes()
  ).padStart(2, "0")}`;
}

// 알림 앞머리는 날것 이름 대신 사람이 읽는 뜻으로 쓴다(2026-09-12 [kyle]). 원장 alertKind 등 기계 키는 바꾸지 않는다.
const ALERT_LABELS = {
  "죽음": "세션 종료 의심",
  "정체": "화면이 멈춤",
  "멈춤": "일하는 표시 없이 입력을 기다리며 멈춤",
  "일시정지중작업": "일시정지했는데 계속 일하는 중",
  "대기중정지": "대기 표시 중 오류 화면으로 멈춤",
  "대기중장기정지": "대기 표시 중 화면이 오래 그대로",
  "완료후보": "끝난 것 같음",
  "응답장애": "대답을 못 함",
  "감시제외": "감시 대상에서 빠짐",
  "계열겹침": "같은 계열 역할 중복 실행",
  "시작보고누락": "시작 보고 누락",
  "큐대기": "입력이 큐에 쌓여 대기",
  "입력큐": "입력 큐 대기",
  "알림밀림": "알림이 계속 밀림",
  "잠금막힘": "남은 잠금에 알림이 막힘",
  "보안필터": "보안 필터로 멈춤",
  "훅신뢰": "Stop 훅 신뢰 필요",
  "선택창": "선택 창에서 사람 선택 대기",
};
// 잠금막힘 본문의 잠금 주인 상태(dir-lock.mjs ownedLockState). 산 주인의 잠금은 알리지 않는다.
const LOCK_OWNER = { ended: "잠금을 쥔 작업이 이미 끝남", "past-boot": "컴퓨터를 다시 켜기 전에 남은 잠금", unknown: "잠금을 쥔 작업을 확인할 수 없음" };
const alertLabel = (kind) => ALERT_LABELS[kind] ?? kind;

// 감시AI오류 알림은 무엇이·무슨 일·대상 상태·할 일을 한 줄로 쓴다(2026-10-17 [kyle]). 기계 키는 바꾸지 않는다.
// 앞머리는 대상이 아니라 도구로 시작한다(2026-11-13): "<역할> 점검에 실패"로 시작하면 대상이 멈췄다는 뜻으로 읽혔다.
// 대상 상태는 원장에 기록된 판정(judgeVerdict)이 있을 때만 말하고, 없으면 모른다고 쓴다. 점검 AI가 진단 기록에 남긴 글은 근거로 읽지 않는다.
// 한 번 실패는 알리지 않는다(watch-ai-failures.mjs). 여기까지 온 것은 이어진 실패이거나, 전달 기록이 없는 문제 판정이다.
const AI_ERROR_REASONS = {
  timeout: ["시간 안에 답이 없었음", "점검 기록 폴더와 점검 AI 설정 확인"],
  "report-missing": ["점검 결과가 기록되지 않음", "점검 기록 폴더와 점검 AI 설정 확인"],
  "call-failed": ["점검 AI를 부르지 못함", "점검 기록 폴더와 점검 AI 설정 확인"],
  "all-blocked": ["감시 AI 후보가 모두 막힘", "점검 기록 폴더와 점검 AI 설정 확인"],
  network: ["인터넷 연결이 3번 연속 안 돼 점검하지 못함", "인터넷 연결 확인"],
  "report-incomplete": ["결과는 기록됐지만 알림 전달 기록이 끝나지 않음", "점검 기록 폴더 확인"],
  "report-error": ["결과를 저장하는 중 오류가 남", "점검 기록 폴더 확인"],
};
const UNKNOWN_REASON = ["점검 상태를 알 수 없음", "점검 기록 폴더 확인"];
// 보고 누락은 기기가 바쁠 때도 난다(2026-11-20). 감시기가 그 순회에 이미 잰 기기 메모리(watch-machine-memory.mjs)에서
// 읽힌 값만 덧붙인다. 15분 뒤 사용자에게 넘기는 글에도 그 값이 그대로 가므로 언제 잰 값인지 함께 적는다.
// 여기서 새로 재지 않는다. 값이 없으면(복원한 경보·못 읽음) 빈 글이다.
function machineNote(machine) {
  const space = [machine?.segmentPct, machine?.pagePct].filter(Number.isFinite);
  const pressure = { 1: "정상", 2: "경고", 4: "위급" }[machine?.pressure];
  const parts = [
    ...(space.length ? [`압축 공간 ${Math.max(...space).toFixed(1)}% 사용`] : []),
    ...(Number.isFinite(machine?.swapUsedMb) ? [`스왑 ${(machine.swapUsedMb / 1024).toFixed(1)}G`] : []),
    ...(pressure ? [`압박 단계 ${pressure}`] : []),
  ];
  return parts.length ? ` · 처음 경보가 뜬 순회의 맥 메모리: ${parts.join(", ")}` : "";
}
const TARGET_UNKNOWN = "대상 상태는 모름(대상이 멈췄다는 뜻이 아님)";

// 문제 판정을 따로 보고했다는 말은 실제 전달 기록이 있을 때만 쓴다.
const abnormalDelivery = (to) => Array.isArray(to) && to.length
  ? `(문제 판정은 ${to.join(", ")}에게 따로 보고됨)`
  : "(판정은 기록됐지만 따로 전달됐는지는 확인 안 됨)";
const repeated = (alert) => Number.isInteger(alert.failCount)
  ? `, 연속 ${alert.failCount}회${Number.isInteger(alert.failMinutes) ? `·${alert.failMinutes}분째` : ""}` : "";

function watchAIErrorBody(alert) {
  if (alert.id === "watch-ai:store") return "점검 도구 오류 — 감시 보고 저장소 정리가 연속으로 실패 · 대상들의 상태와는 무관 · 할 일: 원장 잠금·저장소 상태 확인";
  if (alert.reason === "tool-down") {
    const [last] = AI_ERROR_REASONS[alert.lastReason] ?? UNKNOWN_REASON;
    return `점검 도구 오류 — 감시기의 점검이 여러 대상(${alert.failTargets ?? "?"}개)에서 잇달아 실패(마지막: ${last}${repeated(alert)}) · ${TARGET_UNKNOWN} · 할 일: 점검 기록 폴더와 점검 AI 설정 확인${machineNote(alert.machine)}`;
  }
  const [happened, todo] = AI_ERROR_REASONS[alert.reason] ?? UNKNOWN_REASON;
  const what = alert.source === "supervisor-health" ? "응답 상태" : alert.source ? "작업 진행" : "상태";
  // 기록된 판정이 있을 때만 대상 상태를 말한다. "정상으로 보였음"은 판정 낱말이 정상이고 알리라는 판정이 아닐 때만 쓴다:
  // 낱말이 정상(입력대기)이어도 알릴 문제로 기록된 판정(judgeNotify)은 문제 판정으로 적는다.
  const target = !alert.judgeVerdict ? TARGET_UNKNOWN
    : normalWatchVerdict(alert.judgeVerdict) && !alert.judgeNotify ? `대상은 정상으로 보였음(기록된 판정: ${alert.judgeVerdict})`
      : `기록된 판정: ${alert.judgeVerdict}${alert.judgeNotify && normalWatchVerdict(alert.judgeVerdict) ? " — 알릴 문제로 기록됨" : ""}${abnormalDelivery(alert.judgeDeliveredTo)}`;
  return `점검 도구 오류 — 감시기가 ${alert.role} ${what} 점검을 끝내지 못함(${happened}${repeated(alert)}) · ${target} · 할 일: ${todo}${machineNote(alert.machine)}`;
}

// 대기 표시 실행의 정지 화면 경보(watch-waiting-stop.mjs) 근거: 대기 표시 시각·사유, 화면의 정지 줄, 왜 지금까지 조용했는지.
// 재시작 뒤 원장에서 복원한 경보에는 시각·줄이 없다. 없는 값은 지어내지 않고 뺀다.
const alertRole = (alert) => alert.role ?? String(alert.session ?? "").replace(/^kadan-/u, "");

// 사용 한도 줄에 `Resets in …` 상대 시간이 있으면 화면을 읽은 시각(observedAt) 기준으로 대략 풀리는 시각 문구를 만든다.
// 못 읽거나 기준 시각이 없으면 null(문구만 남긴다). 화면에 찍힌 뒤 시간이 지났을 수 있으므로 부정확할 수 있음을 드러낸다.
export function resetAtNote(line, observedAt) {
  if (phraseOfLine(line)?.id !== "usage-limit") return null;
  if (!Number.isFinite(observedAt)) return null;
  const ms = parseResetInMs(line);
  if (ms == null) return null;
  const base = new Date(observedAt);
  const target = new Date(Math.round((observedAt + ms) / 60_000) * 60_000);
  if (!Number.isFinite(base.getTime()) || !Number.isFinite(target.getTime())) return null;
  const sameDay = base.getFullYear() === target.getFullYear()
    && base.getMonth() === target.getMonth()
    && base.getDate() === target.getDate();
  const when = sameDay ? clockTime(target) : `${target.getMonth() + 1}/${target.getDate()} ${clockTime(target)}`;
  return `풀리는 시각(대략) ${when} (화면을 읽은 시각 기준 계산·부정확할 수 있음)`;
}

// 대기 세션이 사라진 경보(watch-waiting-stop.mjs assessWaitingGone). 종류는 `대기중정지` 그대로이고 id로 가른다.
const isWaitingGone = alert => alert.kind === "대기중정지" && alert.id === `waiting-stop:${alert.session}:gone`;
const shownLabel = alert => isWaitingGone(alert) ? "대기 표시 중 세션이 사라짐" : alertLabel(alert.kind);

function waitingStopBasis(alert, now = null) {
  const at = new Date(alert.waitingAt);
  const when = Number.isFinite(at.getTime()) ? ` ${at.getMonth() + 1}/${at.getDate()} ${clockTime(at)}` : "";
  const note = alert.waitingNote ? ` "${alert.waitingNote}"` : "";
  if (isWaitingGone(alert)) {
    return `3순회 이어서 세션 없음, 끄기·재시작·인계 기록 없음; 대기 표시${when}${note}`;
  }
  const screen = alert.line ? `; 화면: ${alert.line}` : "";
  const reset = resetAtNote(alert.line, alert.observedAt ?? now);
  return `대기 표시${when}${note}${screen}${reset ? `; ${reset}` : ""}; 대기 표시 때문에 정체 감시 밖이었음`;
}

// 대기 시간 상한 경보(watch-waiting-stop.mjs assessWaitingCap) 근거: 대기 표시 시각·사유, 화면이 그대로인 시간.
// 재시작 뒤 원장에서 복원한 경보에는 시각·시간이 없다. 없는 값은 지어내지 않고 뺀다.
function waitingCapBasis(alert) {
  const at = new Date(alert.waitingAt);
  const when = Number.isFinite(at.getTime()) ? ` ${at.getMonth() + 1}/${at.getDate()} ${clockTime(at)}` : "";
  const note = alert.waitingNote ? ` "${alert.waitingNote}"` : "";
  const still = Number.isFinite(alert.stillMs) ? ` ${Math.floor(alert.stillMs / 60_000)}분째` : "";
  return `대기 표시${when}${note}; 일하는 표시 없이 같은 화면${still}; 대기 표시 때문에 정체 감시 밖이었음`;
}

// 계정 창 자동 선택(account-copy.mjs)을 왜 안 했는지·왜 실패했는지 한 줄. 계정 주소는 싣지 않는다.
const ACCOUNT_COPY_REASONS = {
  "switch-off": "자동 선택 꺼짐(account-copy.off)",
  "switch-off-midway": "누르는 도중 자동 선택이 꺼져 멈춤(account-copy.off)",
  "not-account-login": "계정 로그인 창이 아님(조직·API 키)",
  "footer-unknown": "창에 모르는 줄이 있거나 선택지가 다름(아는 계정 창 모양이 아님)",
  "screen-unreadable": "누르기 전에 화면을 다시 읽지 못함",
  "confirm-waiting": "확인 창이 열려 있어 사람이 고르는 중으로 보임",
  "fence-unsure": "위쪽 글의 코드 블록이 끝났는지 확실하지 않음(인용한 창일 수 있음)",
  "shape-unknown": "계정 창이 보이지만 모양을 확인하지 못함(덜 그려졌거나 아는 모양이 아님)",
  "copy-account-mismatch": "Copy 줄의 계정이 지금 로그인 계정과 다름",
  "continue-account-mismatch": "네 번째 선택지(다시 묻지 않기)의 계정이 창의 계정 줄과 다름",
  "human-active": "사람이 그 창에서 최근 입력함",
  "ledger-unavailable": "시도 기록을 남기지 못함",
  "already-attempted": "이 세션에서 이미 한 번 자동 선택함",
  "interrupted": "앞선 자동 선택이 도중에 끊김",
  "key-refused": "키 전송이 거절됨",
  "key-ignored": "화살표가 먹지 않음",
  "enter-ignored": "Enter 뒤에도 계정 창이 그대로임",
  "screen-changed": "누르는 도중 화면이 바뀜",
  "confirm-account-mismatch": "확인 창의 계정이 다름",
  "confirm-unrecognized": "선택지를 고른 뒤 확인 창을 알아보지 못함",
  "returned-to-account-dialog": "확인 뒤 계정 창으로 돌아옴",
  "prompt-remains": "누른 뒤에도 창이 남음",
  "result-unconfirmed": "누른 뒤 입력창이 돌아온 것을 확인하지 못함",
  "unverified-key": "키 전송이 화면 확인을 거치지 않음",
  "pane-dead": "누른 뒤 세션이 끝남",
};
// 표에 있는 사유만 그 문구로 싣는다. 표에 없는 글(원장에 잘못 저장된 사유 등)은 원문을 싣지 않고 고정 글로 바꾼다 — 계정 주소가 섞여 있어도 본문에 안 나온다.
const accountCopyWhy = (reason) => (typeof reason === "string" && Object.hasOwn(ACCOUNT_COPY_REASONS, reason)
  ? ACCOUNT_COPY_REASONS[reason] : "알 수 없는 사유");
function accountCopyNote(copy) {
  if (!copy) return "자동 선택 안 함";
  const why = accountCopyWhy(copy.reason);
  return copy.result === "failed" ? `자동 선택 실패: ${why} — 더 누르지 않음` : `자동 선택 안 함: ${why}`;
}
// 선택 창 경보의 근거 한 줄(formatAlertBody·itemizedAlert 공용).
function choiceDialogBasis(alert) {
  if (alert.dialog === "account") return `${alert.line ?? "Claude 계정 창"}; ${accountCopyNote(alert.copy)}`;
  // 재시작 때 이어받은 경보에는 창 문구(line)가 없다.
  if (alert.dialog === "generic") return `같은 선택 창 ${alert.cycles ?? 2}주기째${alert.line ? `: ${alert.line}` : ""}`;
  return "";
}
const DIALOG_ROLE_LIST = 12;

// 사용자 묶음 문구의 역할 목록. dialogReasons(역할 → reason)가 있으면 같은 사유끼리 묶어 `a, b(사유) · c(사유)`로 쓴다.
// 칸이 없거나(옛 행·복원 경보) 객체가 아니면 사유 없이 역할만 쓴다 — 던지지 않는다. 반환: { text, reasoned }.
function dialogRoleList(alert) {
  const roles = Array.isArray(alert.dialogRoles) ? alert.dialogRoles : [];
  const more = roles.length > DIALOG_ROLE_LIST ? ` 외 ${roles.length - DIALOG_ROLE_LIST}개` : "";
  const shown = roles.slice(0, DIALOG_ROLE_LIST);
  const reasons = alert.dialogReasons;
  if (!reasons || typeof reasons !== "object" || Array.isArray(reasons)) {
    return { roles, text: shown.join(", ") + more, reasoned: false };
  }
  const groups = new Map();
  for (const role of shown) {
    const reason = Object.hasOwn(reasons, role) && typeof reasons[role] === "string" ? reasons[role] : null;
    const why = reason === null ? "자동 선택 안 함" : accountCopyWhy(reason);
    groups.set(why, [...(groups.get(why) ?? []), role]);
  }
  const text = [...groups].map(([why, names]) => `${names.join(", ")}(${why})`).join(" · ") + more;
  return { roles, text, reasoned: true };
}

// 멈춤 경보에 붙는 백그라운드 셸·모니터 표시 시간. 표시가 상한을 넘겨 이어진 경우에만 값이 있다
// (끝나지 않는 서버나 화면 감시를 띄워 둔 것일 수 있다).
function backgroundNote(alert) {
  if (!Number.isFinite(alert.backgroundMs)) return "";
  const [shown, what] = alert.backgroundMonitor ? ["모니터(화면 감시)", "모니터"] : ["백그라운드 셸", "백그라운드"];
  const minutes = Math.floor(alert.backgroundMs / 60_000), count = alert.backgroundCount ?? "?";
  return `, ${shown} 표시 ${minutes}분째(${count}개 — 끝나지 않는 ${what}일 수 있음)`;
}

// 상위가 받는 건 2단이다: 보통은 본인에게 먼저 알렸는데도 그대로인 것이다. 본인 창이 막히는 등으로 1단이 닿지 않았으면
// (selfUntold, 감시 순회가 적는다) 알렸다고 쓰지 않는다.
function idleSelfText(alert) {
  if (alert.stage !== 2) return "";
  if (alert.selfUntold) return "; 본인에게 알린 기록 없음";
  return `; ${Math.floor(alert.idleMinutes / 2)}분 전에 본인에게 알렸으나 그대로`;
}

// 멈춤 줄에 붙는 이어가기 명령 안내. 실제 `--nudge`가 깨우지 못하는 화면이면(nudgeable: false) 붙이지 않는다.
const nudgeHint = (alert) => (alert.nudgeable === false ? null : resumeHint(alert.line, alertRole(alert)));

// 창이 막혀 5번 밀려도 넣지 않는 사유와 그 문구. 사람이 그 창에서 고르거나 닫거나 기록 보기를 끝내야 풀린다(강제 차례에도 바닥이 거절한다).
const HOLD_UNTIL = {
  KADAN_CHOICE_DIALOG: "그 창이 사람 선택 창에 멈춰 있어 닫힐 때까지 넣지 않음",
  KADAN_CHOICE_SCREEN_UNREADABLE: "그 창의 화면을 읽지 못해 선택 창인지 확인될 때까지 넣지 않음",
  KADAN_TRUST_PROMPT: "그 창이 신뢰 확인 창에 멈춰 있어 처리될 때까지 넣지 않음",
  KADAN_HERDR_TRUST_PROMPT: "그 창이 신뢰 확인 창에 멈춰 있어 처리될 때까지 넣지 않음",
  KADAN_HERDR_BLOCKED: "그 창이 승인 대기에 멈춰 있어 답할 때까지 넣지 않음",
  KADAN_QUESTION_DIALOG: "그 창이 질문 창에 멈춰 있어 답하거나 닫을 때까지 넣지 않음",
  KADAN_HERDR_SCROLLED: "그 창이 과거 기록을 보는 중이라 기록 보기가 끝날 때까지 넣지 않음",
};

export function formatAlertBody(alert, now = null) {
  if (alert.kind === "감시AI오류") return watchAIErrorBody(alert);
  // 사용자에게는 결론 한 줄(headline)만 간다. 세션·PID 목록 전체(text)는 원장의 경보 기록에 남는다. 복원한 경보에는 headline이 없다.
  if (alert.kind === "프로세스") return alert.headline ?? alert.text ?? "카단 세션 아래 프로세스 메모리 기준 초과";
  if (alert.kind === "입력큐") {
    // 재시작 뒤 원장에서 이어받은 경보에는 이유(line)가 없다.
    return `입력 큐 대기 ${alert.session} (${alert.line ?? "화면 확인 필요"})`;
  }
  if (alert.kind === "전달실패") {
    return `전달실패 ${alert.sourceBody} (수신자 ${alert.failedRecipient} 없음: ${alert.deliveryError})`;
  }
  if (alert.id === "hierarchy:unreadable") {
    // 실패 이유(예: JSON 오류·파일 없음)를 함께 보인다. 복원한 옛 경보처럼 이유가 없으면 예전 문구 그대로다.
    const detail = alert.reason ?? alert.message;
    return `관계표 읽기 실패${detail ? `(${detail})` : ""}: 마지막 정상 관계 유지, 원본 설정 확인 필요`;
  }
  if (alert.id === "decisions:unreadable") {
    return `모름 결정 목록 (연속 읽기 실패: ${alert.decisionError || "이유 모름"}) — `
      + "열린 결정의 답 대기를 못 세는 중이라 놀고 있음 오탐이 날 수 있음";
  }
  if (alert.id === "decisions:skipped") {
    return `모름 결정 기록 (${alert.skippedCount ?? "몇"}줄을 읽지 못해 건너뜀: ${alert.skippedWhy || "이유 모름"}) — `
      + "나머지 결정은 정상으로 셈. 감시기·대시보드를 최신 코드로 재시작하고, 그래도 남으면 결정 이력을 확인";
  }
  if (alert.id === "sessions:unreadable") {
    return `모름 세션 목록 (연속 조회 실패: ${alert.sessionError || "이유 모름"}) — `
      + "역할이 살아 있는지 확인하지 못하는 중이라 종료·멈춤 판정과 자동 재개를 쉬고 있음";
  }
  if (alert.id === "ledger:unreadable") {
    return `모름 원장 (읽기 실패: ${alert.ledgerError})`;
  }
  if (alert.kind === "진행조정") {
    return `${alert.verdict==='모름'?'진행 판단 불가':'진행 조정 필요'} ${alert.role} / ${alert.taskId} (${
      alert.verdict==='모름'
        ? '감시ai 근거 부족 또는 호출 실패. 감독이 실제 진전 확인 필요'
        : alert.consecutive>=2
          ? '반복 조정 판정. 직속 감독은 상위 감독에게 범위·담당 조정 요청'
          : '반복 실패·범위 확장 후보. 감독이 근거 확인 후 조정'
    }; 자동 중지 아님)`;
  }
  if (alert.kind === "알림밀림") {
    // 경보에는 창의 보호 시간이 없어 두 경우를 함께 적는다. 규칙은 notification-guard의 forcedIdleMsFor, 복사 모드 해제는 floor-tmux의 sendTmux다.
    const after = HOLD_UNTIL[alert.holdCode]
      ?? "5번 밀린 다음 시도에 입력 보호 없이 넣음. 단 슈퍼감독 창은 마지막 입력 뒤 30초를 기다림. "
        + "tmux 복사 모드는 해제를 시도해 풀린 것이 확인돼야 넣고, 확인되지 않으면 계속 보류함";
    return `알림이 ${alert.role} 창에 ${alert.holdCount}번 연속 밀림 (사유 ${alert.holdCode}, ${alert.heldSince}부터. ${after})`;
  }
  if (alert.kind === "잠금막힘") {
    return `남은 역할 잠금 때문에 ${alert.role} 창에 알림을 ${alert.holdCount}번 연속 넣지 못함 (${LOCK_OWNER[alert.lockState]}, ${
      alert.heldSince}부터. 잠금 ${alert.lockPath}) — kadan doctor를 실행해 "복원 잠금" 줄의 안내대로 확인하고 치운다`;
  }
  if (alert.kind === "선택창") {
    if (alert.dialog === "account-user") {
      const { roles, text, reasoned } = dialogRoleList(alert);
      const unknownWhy = reasoned ? "" : "자동 선택이 꺼져 있거나 되지 않았다. ";
      return `Claude 계정 창에서 멈춘 역할 ${roles.length}개: ${text} — ${unknownWhy}각 창에서 직접 고른다(kadan attach <역할>)`;
    }
    if (alert.dialog === "account") {
      return `Claude 계정 창에서 멈춤 ${alert.session} (${choiceDialogBasis(alert)}) · 사람이 창에서 직접 고른다(kadan attach ${alertRole(alert)}) · 이 창에 우편·지시를 보내지 말 것(기본 선택이 Exit Claude Code)`;
    }
    if (alert.dialog === "generic") {
      return `선택 창에서 멈춤 ${alert.session} (${choiceDialogBasis(alert)}) · 사람이 창에서 직접 고르거나 닫는다(kadan attach ${alertRole(alert)}) · 이 창에 우편·지시를 보내지 말 것`;
    }
  }
  if (alert.kind === "훅신뢰") {
    if (alert.state === "unknown") return `Stop 훅 신뢰 확인 불가: ${alert.text}. 완료 판정은 화면 읽기로 계속된다 — codex 화면의 훅 검토 요청이 없는지 확인한다`;
    return `Stop 훅 신뢰 필요: ${alert.text}. 그동안 완료 판정은 화면 읽기로 한다 — codex를 열어 훅 검토 화면에서 신뢰하거나 docs/stop-hook.md 절차를 따른다`;
  }
  if (alert.kind === "시작보고누락") return `시작 보고 누락 ${alert.role} / ${alert.taskId} (발령 ${alert.waitMinutes}분 경과, 실제 착수 여부 확인 후 보고 보완 필요)`;
  if (alert.kind === "놀고 있음") {
    const own = idleOwnText(alert);
    const basis = `${idleCountsText(alert)}, ${alert.idleMinutes}분간 화면 변화 없음${idleSelfText(alert)}`;
    return `놀고 있음 ${alert.session} (${basis})${own && ` — ${own}`}`;
  }
  if (alert.kind === "모름" && alert.stoppedLeft) {
    const { runs, questions } = alert.stoppedLeft;
    const left = [...(runs ? [`실행 ${runs}건`] : []), ...(questions ? [`답할 질문 ${questions}건`] : [])].join(" · ");
    return `상태 확인 필요 ${alert.session} (맡은 일을 남기고 꺼짐${left && `: ${left}`})`;
  }
  if (alert.kind === "모름" && alert.screenError) {
    return `상태 확인 필요 ${alert.session} (화면 읽기 실패: ${alert.screenError})`;
  }
  if (alert.judgeVerdict === "모름") {
    const reason = {
      'ai-unknown':'감시AI가 화면만으로 판단하지 못함',
      'invalid-output':'감시AI 응답 형식 오류',
      'call-failed':'감시AI 호출 실패',
      timeout:'감시AI 응답 시간 초과',
    }[alert.judgeReason] ?? '감시AI 판정 근거 없음';
    return `상태 확인 필요 ${alert.session} (${reason})`;
  }
  if (alert.judgeVerdict === "죽음") {
    return `세션 종료 의심 ${alert.session} (정체 후보, 판정 세션 종료 의심)`;
  }
  if (DISCONNECT_ALERT_KINDS.includes(alert.kind)) {
    // 상대 남은 시간(`Resets in …`)이 있으면 화면을 읽은 시각 기준 대략 풀리는 시각을 붙인다. 못 읽으면 생략.
    const reset = alert.kind === "한도" ? resetAtNote(alert.line, alert.observedAt ?? now) : null;
    // 한도 경보에는 감시기가 ocx 사용량을 새로 받은 결과 한 줄을 붙인다(ocx-refresh.mjs).
    const ocx = alert.kind === "한도" && alert.ocx ? ` · ${ocxAlertLine(alert.ocx)}` : "";
    // 실행기 교체가 필요한 종류(설정·인증)는 같은 세션을 다시 시도하지 말라고 알린다.
    const replace = phraseAction(alert.kind) === "replace-runner" ? " · 실행기 교체 필요(같은 세션 재시도 금지)" : "";
    // 대체 후보가 있을 때만 교대 명령 한 줄(watch-limit-fallback.mjs). 감시기는 세션을 바꾸지 않고 안내만 한다.
    const fallback = alert.kind === "한도" && alert.fallbackLine ? ` · ${alert.fallbackLine}` : "";
    // 입력 한 번이면 이어가는 멈춤 줄(자동 계속 멈춤·로그인 시간 초과)에는 교대 대신 이어가기 명령 안내를 붙인다(보내는 것은 사람).
    const resume = nudgeHint(alert);
    return `${alert.kind} ${alert.session} (${alert.line})${reset ? ` · ${reset}` : ""}${ocx}${fallback}${replace}${resume ? ` · ${resume}` : ""}`;
  }
  if (alert.kind === "보안필터") {
    return `보안 필터로 멈춤 ${alert.role ?? alert.session}${alert.taskId ? ` / ${alert.taskId}` : ""} (${alert.session}, codex가 응답을 가리고 입력창으로 돌아옴) → 다른 실행기로 교대 필요, 같은 지시를 다시 보내도 또 걸릴 수 있음`;
  }
  if (alert.kind === "완료후보") {
    return `끝난 것 같음 ${alert.session} (${alert.taskId} ${alert.result}, 감독 확인 필요)`;
  }
  if (alert.kind === "큐대기") {
    const minutes = Math.floor((alert.queuedMs ?? 0) / 60_000);
    const action = /press enter/iu.test(alert.line ?? "")
      ? "해당 창에서 Enter를 눌러 큐를 흘려내면 처리됨"
      : "턴 종료·다음 도구 호출 때 자동 제출 예정 — 계속 쌓여 있으면 해당 창 확인";
    return `입력이 큐에 쌓여 대기 ${alert.session} (${minutes}분째 '${alert.line}' — ${action})`;
  }
  if (alert.kind === "일시정지중작업") {
    return `일시정지했는데 계속 일하는 중 ${alert.session} (카드 ${alert.cardKey ?? alert.taskId}, 화면이 ${alert.streak ?? 2}순회 연속 움직임 — 정말 멈출 건지 감독 확인 필요)`;
  }
  if (alert.kind === "대기중정지") {
    const dispatcher = alert.dispatcher ? `, 발령 ${alert.dispatcher}` : "";
    const resume = nudgeHint(alert);
    const others = alert.otherExecutions ? ` 외 ${alert.otherExecutions}건` : "";
    return `${shownLabel(alert)} ${alert.session} / ${alert.executionKey ?? alert.taskId}${others}`
      + ` (${waitingStopBasis(alert, now)}${dispatcher} — 감독 확인 필요${resume ? `; ${resume}` : ""})`;
  }
  if (alert.kind === "대기중장기정지") {
    const dispatcher = alert.dispatcher ? `, 발령 ${alert.dispatcher}` : "";
    return `대기 표시 중 화면이 오래 그대로 ${alert.session} / ${alert.executionKey ?? alert.taskId}`
      + ` (${waitingCapBasis(alert)}${dispatcher} — 정당한 대기인지 감독 확인 필요)`;
  }
  if (alert.kind === "멈춤") {
    const minutes = Math.floor((alert.idleMs ?? 0) / 60_000);
    return `일하는 표시 없이 멈춤 ${alert.session} (빈 입력창 ${minutes}분째${backgroundNote(alert)}, 미완료 실행 있음·답 기다리는 질문 없음 — 감독 확인 필요)`;
  }
  if (alert.kind === "정체") {
    const judged = alert.judgeVerdict ? `, 판정 ${alertLabel(alert.judgeVerdict)}` : "";
    return `화면이 멈춤 ${alert.session} (지문 무변화 ${alert.count}회${judged})`;
  }
  if (alert.kind === "죽음") {
    return `세션 종료 의심 ${alert.session} (세션 없음 또는 PID 불일치)`;
  }
  return `${alertLabel(alert.kind)}${alert.session ? ` ${alert.session}` : ""}`;
}

export function resolvedBody(alert) {
  if (alert.kind === "시작보고누락") {
    return `시작 보고 누락 - 해소됨 ${alert.role} / ${alert.taskId}`;
  }
  if (alert.id === "decisions:unreadable") return "모름 결정 목록 - 해소됨(다시 읽힘)";
  if (alert.id === "decisions:skipped") return "모름 결정 기록 - 해소됨(건너뛴 줄 없음)";
  if (alert.kind === "모름") {
    return `상태 확인 필요 - 해소됨${alert.session ? ` ${alert.session}` : ''} (작업 완료를 뜻하지 않음)`;
  }
  if (alert.kind === "죽음") {
    return `세션 종료 의심 - 해소됨${alert.session ? ` ${alert.session}` : ''}`;
  }
  return `${shownLabel(alert)} - 해소됨${alert.session ? ` ${alert.session}` : ''}`;
}

// 풀리지 않고 닫힌 경보의 사용자 디코 글. 해결된 것이 아니므로 ✅·'해소됨'을 쓰지 않는다.
// closedBy: '감시제외'(감시 대상에서 빠짐)이거나 이어받은 경보 id(escalatedTo — `death:…` 또는 상위 단계).
export function closedPostText(alert, closedBy) {
  const word = closedBy === "감시제외" ? alertLabel(closedBy)
    : closedBy.startsWith("death:") ? "세션 종료 경보로 넘어감" : "상위 경보로 넘어감";
  const label = alert.kind === "모름" ? "상태 확인 필요" : shownLabel(alert);
  const target = alert.kind === "시작보고누락" ? `${alert.role} / ${alert.taskId}` : alert.session;
  return `${word} — ${label}${target ? ` ${target}` : ""}`;
}

export function recordAlert(record, alert, recipient, delivered, resolved = false) {
  try {
    record({
      kind: "alert",
      ...(alert.id ? {id:alert.id} : {}),
      alertKind: alert.kind,
      level: alert.level,
      role: alert.role,
      session: alert.session,
      taskId: alert.taskId,
      ...(alert.kind === "감시AI오류" && alert.executionKey ? {executionKey:alert.executionKey} : {}),
      ...(alert.source ? {source:alert.source} : {}),
      ...(alert.verdict !== undefined ? {verdict:alert.verdict} : {}),
      ...(alert.reason !== undefined ? {reason:alert.reason} : {}),
      ...(alert.judgeVerdict !== undefined ? {judgeVerdict:alert.judgeVerdict} : {}),
      ...(alert.judgeDeliveredTo !== undefined ? {judgeDeliveredTo:alert.judgeDeliveredTo} : {}),
      ...(alert.judgeNotify ? {judgeNotify:true} : {}),
      ...(alert.judgeReason !== undefined ? {judgeReason:alert.judgeReason} : {}),
      ...(alert.kind === "프로세스" ? {signals:alert.signals,text:alert.text,...(alert.since!==undefined?{since:alert.since}:{})} : {}),
      ...(alert.kind === "훅신뢰" ? {hookTrustState:alert.state,hookTrustText:alert.text} : {}),
      ...(alert.holdCount !== undefined ? {holdCount:alert.holdCount,holdCode:alert.holdCode,heldSince:alert.heldSince} : {}),
      ...(alert.lockPath ? {lockPath:alert.lockPath,lockState:alert.lockState} : {}),
      ...(alert.dialogRoles ? {dialogRoles:alert.dialogRoles} : {}),
      ...(alert.dialogReasons ? {dialogReasons:alert.dialogReasons} : {}),
      ...(alert.copy ? {copyResult:alert.copy.result,copyReason:alert.copy.reason} : {}),
      recipient,
      ...(alert.route?{route:alert.route}:{}),
      ...(alert.idleItems ? {idleItems:alert.idleItems} : {}),
      ...(alert.escalatedTo ? {escalatedTo:alert.escalatedTo} : {}),
      delivered,
      ...(alert.held ? {held:true} : {}),
      by: "watch",
      ...(resolved ? { resolved: true } : {}),
    });
    return true;
  } catch (error) {
    console.error(`원장 기록 실패: ${error.message}`);
    return false;
  }
}

// 재시작 뒤 첫 순회의 재전송을 막는다. 원장의 경보 기록에서 배달됐지만 아직 해소되지 않은 경보를 직전 상태로 복원한다.
// id가 없는 옛 기록(2026-09-12 이전)은 복원 재료가 없어 건너뛰며, 그 경보는 마지막으로 한 번만 더 울릴 수 있다.
// 원장이 10배면 복원 비용은 색인에서 고른 경보 건수에 비례한다.
export function seedAlertState(entries) {
  const latest = new Map();
  // 이번 장애(풀리기 전)에 tmux 전체 실패 알림을 이미 보낸 경보 id. 그 뒤에 다른 줄이 붙어도 남고, 해소 줄이 지운다.
  const toldUser = new Set();
  // 슈퍼 먼저(watch-super-first.mjs): 슈퍼에게 전달된 열린 경보의 첫 시각과 15분 넘김 여부. 같은 순회에서 함께 모은다.
  const superFirst = new Map();
  for (const e of watchLedgerHandle(entries)?.kind(['alert']) ?? entries ?? []) {
    if (e?.kind !== 'alert' || typeof e.id !== 'string' || !e.id) continue;
    const basis = e.route?.basis, at = Date.parse(e.t);
    // tmux 전체 실패 알림 줄은 알렸다는 표시다. 이미 열린 원래 경보의 줄(보류·받는 사람)을 덮지 않는다.
    const marksOpen = basis === TMUX_DOWN_BASIS && latest.get(e.id)?.resolved !== true && latest.has(e.id);
    if (!marksOpen) latest.set(e.id, e);
    if (e.resolved) toldUser.delete(e.id);
    else if (basis === TMUX_DOWN_BASIS && e.delivered && e.recipient === '@user') toldUser.add(e.id);
    if (e.resolved) superFirst.delete(e.id);
    else if (basis === 'super-handoff' || basis === 'super-gone') {
      const state = superFirst.get(e.id) ?? {superRole: null, since: Number.isFinite(at) ? at : null};
      superFirst.set(e.id, {...state, handedOff: true, ...(e.route?.post ? {post: e.route.post} : {})});
    } else if (basis === 'super-first') {
      // 사고 시각은 감시기가 슈퍼에게 보낼 때 쓴 값(route.since)이 우선이다. 원장 행의 t는 그보다 늦게 찍혀 키가 어긋난다.
      const since = Number.isFinite(e.route?.since) ? e.route.since : (Number.isFinite(at) ? at : null);
      const state = {superRole: e.recipient, since, handedOff: false};
      // 슈퍼 먼저 전달이 실패해 사용자에게 상신한 행: 넘김은 끝난 것이다(상신 글이 따로 나갔다).
      if (e.route?.escalatedTo === '@user') {
        superFirst.set(e.id, {...(superFirst.get(e.id) ?? state), handedOff: true});
      } else if (e.delivered && !superFirst.has(e.id)) superFirst.set(e.id, state);
    } else if (basis !== undefined && superFirst.has(e.id)) {
      // 다른 길로 다시 알렸다. 사용자에게 간 경보는 넘긴 것으로 치고(두 번째 글 방지), 그 밖의 수신자면 슈퍼 시계에서 뺀다.
      if (e.delivered && e.recipient === '@user') superFirst.get(e.id).handedOff = true;
      else superFirst.delete(e.id);
    }
  }
  // held: 보류 중인 경보의 마지막 기록에 적힌 받는 사람과 보류 사유. 부르는 쪽이 같은 줄을 원장에서 다시 찾지 않게 함께 준다.
  // loggedAt: 열린 경보가 원장에 적힌 시각(문자열). 경보에 칸으로 붙이지 않는다(원장 줄 모양을 바꾸지 않는다).
  const active = [], recipients = new Map(), held = new Map(), loggedAt = new Map();
  for (const e of latest.values()) {
    if (e.resolved) continue;
    active.push({
      id: e.id, ...(e.held ? {held:true} : {}), kind: e.alertKind, level: e.level, role: e.role, session: e.session, taskId: e.taskId,
      ...(e.alertKind === "감시AI오류" && e.executionKey ? {executionKey:e.executionKey} : {}),   // 옛 행에는 없다(러너가 채운다)
      verdict: e.verdict, reason: e.reason, judgeVerdict: e.judgeVerdict, judgeReason: e.judgeReason,
      ...(e.judgeDeliveredTo !== undefined ? {judgeDeliveredTo:e.judgeDeliveredTo} : {}),
      ...(e.judgeNotify ? {judgeNotify:true} : {}),
      ...(e.signals !== undefined ? {signals:e.signals,text:e.text,...(e.since!==undefined?{since:e.since}:{})} : {}),
      ...(e.holdCode !== undefined ? {holdCode:e.holdCode} : {}),   // 알림밀림 사유(재시작 뒤에도 사유 변화 판정이 같도록)
      ...(e.lockPath ? {lockPath:e.lockPath,lockState:e.lockState,holdCount:e.holdCount,heldSince:e.heldSince} : {}),   // 잠금막힘을 재시작 뒤에도 잇는다
      // 계정 창 사용자 묶음(재시작 뒤 같은 역할로 다시 알리지 않게). 종류는 저장 칸이 아니라 id로 채운다 — 옛 행에서도 묶음 문구가 나온다.
      ...(e.id === ACCOUNT_USER_ALERT_ID ? {dialog:"account-user"} : {}),
      ...(e.dialogRoles ? {dialogRoles:e.dialogRoles} : {}),
      ...(e.dialogReasons ? {dialogReasons:e.dialogReasons} : {}),   // 역할별 사유(옛 행에는 없다 — 없으면 옛 문구)
    });
    if (e.delivered && e.recipient) recipients.set(e.id, e.recipient);
    if (e.held) held.set(e.id, {recipient: e.recipient, code: e.heldCode});
    loggedAt.set(e.id, e.t);
  }
  const openSuperFirst = new Map([...superFirst].filter(([id]) => latest.has(id) && !latest.get(id).resolved));
  return { active, recipients, held, loggedAt, superFirst: openSuperFirst, toldUser };
}

export function deliverResolution({
  alert,
  recipients,
  cycleAt,
  sendAlert,
  print,
  record = () => {},
}) {
  // 과거 자원 경고는 해소 우편이나 새 기록으로 다시 깨우지 않는다.
  if (alert.kind === "자원") {
    recipients.delete(alert.id);
    return null;
  }
  // 해소는 원장 기록과 감시 출력으로만 남긴다(2026-10-05 [kyle]). 받은 쪽에 우편을 보내면 할 일이 없는데도 모델이 읽고
  // 응답한다. 대신 경보 우편이 "행동 전 지금 상태를 확인하라"고 말한다(sendWatchMessage). 큐대기는 전부터 이랬다(2026-09-15).
  const recipient = recipients.get(alert.id) ?? null;
  recipients.delete(alert.id);
  recordAlert(record, alert, recipient, false, true);
  print(`[감시sh ${clockTime(cycleAt)}] ${resolvedBody(alert)}${recipient ? ` (${recipient}에게 우편 없음)` : ""}`);
  return null;
}

export const isDatabaseBusy=error=>error?.errcode===5||/database is locked|SQLITE_BUSY/i.test(String(error?.message??''));

// 역할 창에 넣는 경보·놀고 있음 알림: 첫 줄은 [감시sh HH:MM] 요약 한 줄 그대로, 그 아래에 항목 이름을 붙인다(2026-10-21 [kyle]).
// 화면 출력·사용자 알림·원장은 이 틀이 아니라 formatAlertBody 한 줄을 쓴다.
export function itemizedAlert(alert, clock, ctx = null) {
  const idle = alert.kind === "놀고 있음";
  const own = idle ? idleOwnText(alert) : "";
  const register = idle && alert.stage !== 2 ? idleRegisterHint(alert, ctx ?? {}) : "";
  const turnHint = idle && alert.stage !== 2 ? idleTurnHint(alert) : [];
  // 완전자율: 대기 시간이 지나 추천대로 진행할 수 있는 결정(이 역할이 요청한 것)을 안내한다. 쓰는 것은 이 역할이다(감시기는 쓰지 않는다).
  const proceedHints = (ctx?.proceedable ?? []).slice(0, 3).map(proceedHint);
  let basis = "", todo = WATCH_ALERT_FOOTER;
  if (idle) {
    basis = `${idleCountsText(alert)}, ${alert.idleMinutes}분간 화면 변화 없음${idleSelfText(alert)}`;
    if (alert.stage !== 2) todo = `판을 확인하고 다음 행동을 정하라. 이대로 ${alert.idleMinutes}분 더 멈추면 상위에게 알린다.`;
  } else if (alert.kind === "정체") basis = `지문 무변화 ${alert.count}회`;
  else if (alert.kind === "일시정지중작업") basis = `카드 ${alert.cardKey ?? alert.taskId}가 일시정지인데 화면이 ${alert.streak ?? 2}순회 연속 일하는 중`;
  else if (alert.kind === "멈춤") basis = `빈 입력창 ${Math.floor((alert.idleMs ?? 0) / 60_000)}분째${backgroundNote(alert)}, 미완료 실행 있음·답 기다리는 질문 없음`;
  else if (alert.kind === "죽음") basis = "세션 없음 또는 PID 불일치";
  else if (alert.kind === "대기중정지") basis = waitingStopBasis(alert, ctx?.now ?? null);
  else if (alert.kind === "대기중장기정지") basis = waitingCapBasis(alert);
  else if (alert.kind === "선택창") basis = choiceDialogBasis(alert);
  const summary = idle && alert.stage !== 2 ? buildIdleNudge(alert) : formatAlertBody(alert, ctx?.now ?? null);
  const target = alert.session ?? alert.role ?? alert.dialogRoles?.join(", ");
  return [`[감시sh ${clock}] ${summary}`, ...(target ? [`대상: ${target}`] : []), `상태: ${shownLabel(alert)}`,
    ...(basis ? [`근거: ${basis}`] : []), ...(own ? [own] : []), ...(register ? [register] : []), ...turnHint, ...proceedHints, `할 일: ${todo}`].join("\n");
}
