// 대기 표시(card progress --activity waiting)로 화면·AI 감시에서 빠진 실행이 이미 아는 오류 화면에 멈췄는지 본다.
// Why: 2026-11-18 검수자가 '대기 중'을 남긴 뒤 `Selected model is at capacity` 화면에 멈췄고, 대기 표시 때문에 감시 밖이라
// 22시간 동안 경보가 없었다(감독은 그 검수자를 기다리는 것이 정상이라 감독 점검도 조용했다).
//
// 결정식 검사 하나만 한다: 감시기가 이미 읽은 화면(collectRoles)에 정상 감시와 같은 낱말표 판정(currentStopPhrases)을 한 번 돌린다.
// 화면을 새로 읽지 않고 원장을 읽지 않고 AI를 부르지 않고 키를 보내지 않는다. 상태도 두지 않는다(같은 화면이면 같은 경보 id라
// 기존 경보 중복 막기가 한 번만 알린다). 정체 시간·자동 재개·큐 재개는 대기 세션에 붙지 않는다.
// 세션이 사라진 것은 아래 assessWaitingGone이 따로 본다.
import { WORKER_PHRASES, phraseOfLine, currentStopPhrases } from "./watch-stop-phrases.mjs";
import { shortDigest, changeDigest } from "./watch-roles.mjs";
import { nudgeWakes, workingClockText, withoutWorkingResumeStops } from "./watch-status-line.mjs";
import { lastLifecycle, startPid } from "./lifecycle-tail.mjs";
import { watchEntries } from "./watch-ledger-handle.mjs";

// 대기 표시 실행의 화면이 일하는 표시 없이 이 시간 동안 그대로면 한 번 알린다(아래 assessWaitingCap). 설정이 아닌 상수다.
// 감독 정기 점검(SUPERVISOR_CHECK_MS, 1시간)과 같은 값: 감독이 "하위 결과 대기"로 한 번 정상 판정을 받는 동안에는 조용하고,
// 그보다 오래 멈춘 대기만 알린다. 백그라운드 셸을 기다리는 빈 입력창의 유예(30분)보다 길어 그 대기에도 먼저 울리지 않는다.
export const WAITING_CAP_MS = 60 * 60_000;

const rank = (line) => WORKER_PHRASES.indexOf(phraseOfLine(line));

// 화면의 정지 줄과 그 키. 정상 감시의 즉시 경보와 같은 기준이다: 마지막 빈 입력창 바로 위의 현재 오류 덩어리 안에서만 읽는다
// (코드 울타리·인용·설명·오류 뒤에 응답이 이어진 화면은 아니다). 자동 재개용 최종 429 판정(terminal429)은 쓰지 않는다 —
// 그 판정은 인용하거나 이미 복구된 429도 집고, 지문에 스크롤 위쪽의 옛 오류 줄이 섞인다.
// 키는 그 줄 하나를 정규화한 값(숫자를 지운 모양)이라 화면의 다른 줄이 바뀌어도 같다.
export function waitingStopScreen(screen) {
  if (typeof screen !== "string") return null;
  const found = [...withoutWorkingResumeStops(screen, currentStopPhrases(screen))].sort(([, a], [, b]) => rank(a) - rank(b))[0];
  return found ? { key: found[0], line: found[1] } : null;
}

// 지금 대기 사유: 그 대기 표시를 만든 보고 한 줄. 경보를 만들 때만 읽는다.
// 감시기의 카드 요약(watch-store-cache.mjs)은 이력 없이 마지막 기록만 싣는다. 그래서 대기 보고가 카드의 마지막 기록일 때만
// 사유를 알 수 있고, 뒤에 다른 메모가 붙었으면 사유 없이 대기 표시 시각만 알린다(뒤 메모를 사유로 읽지 않는다).
function waitingNote(card) {
  if (card.at !== card.activityAt || card.noteKind !== "progress") return "";
  const note = String(card.note ?? "").replace(/\s+/gu, " ").trim();
  return note.length > 80 ? `${note.slice(0, 80)}…` : note;
}

// waitingSessions: buildWatchScope(…, {waiting:true})가 준 대기 실행. observations: 이번 순회에 읽은 화면.
// 살아 있고 창 PID가 등록된 PID와 같은 세션의 화면만 본다(정상 감시가 화면을 읽는 조건과 같다).
export function assessWaitingStops(waitingSessions, observations) {
  const alerts = [];
  for (const entry of waitingSessions ?? []) {
    const { session, role, card } = entry;
    const seen = observations.get(session);
    if (!(seen?.alive === true && (seen.expectedPid == null || String(seen.pid) === String(seen.expectedPid)))) continue;
    const stop = waitingStopScreen(seen.screen);
    if (!stop) continue;
    // 같은 세션·같은 실행·같은 정지 줄이면 같은 경보다(시계 숫자만 바뀐 줄은 같은 줄). 정지 줄이 바뀌면 새 경보다.
    alerts.push({
      id: `waiting-stop:${session}:${entry.executionKey ?? entry.taskId}:${shortDigest(stop.key)}`,
      kind: "대기중정지", level: "AMBER", role, session, taskId: entry.taskId, executionKey: entry.executionKey ?? null,
      dispatcher: entry.by, waitingAt: card.activityAt, waitingNote: waitingNote(card), line: stop.line,
      ...(phraseOfLine(stop.line)?.resume && !nudgeWakes(seen.screen) ? { nudgeable: false } : {}),
    });
  }
  return alerts;
}

// 대기 표시 실행의 세션이 이어서 이만큼의 순회에 없으면 한 번 알린다(KDN-TODO-481). 끄기 기록이 세션보다 늦게 적히는 틈을 넘기는 값이다.
export const WAITING_GONE_CYCLES = 3;
export const waitingGoneId = (session) => `waiting-stop:${session}:gone`;

// 세대: 그 세션의 마지막 수명 기록. 관측값의 startedAt과 견주지 않는다 — 살아 있는 세션을 다시 연 start(명령 없음)가 있으면
// startedAt은 처음 띄운 시각이라 늘 다르고, 그 세대가 정말 사라져도 끝내 알리지 못한다.
const generationOf = (last) => `${last?.kind}|${last?.t}|${startPid(last)}`;

// 다시 읽은 원장으로 본 "사라진 것이 아닌 세션": 마지막 수명 기록이 stop(끄기·재우기·재시작·교대한 선임 종료)이거나,
// 이번 순회가 본 기록(seen) 뒤에 새 start가 적혔거나(복구·끝난 재시작), 지금 세대가 시작된 뒤 이 역할의 책임을 넘긴
// 인계 기록이 있다. 돌려주는 함수를 그 순회의 모든 세션이 같이 쓴다:
// 인계 기록은 여기서 한 번만 읽어, 세션이 한꺼번에 많이 사라져도 세션마다 다시 읽지 않는다.
export function endedOnPurpose(entries) {
  const handedAt = new Map();
  for (const e of watchEntries(entries, ["handover"])) {
    if (e?.kind !== "handover" || (e.phase !== "transferred" && e.phase !== "complete")) continue;
    handedAt.set(e.from, Math.max(handedAt.get(e.from) ?? 0, Date.parse(e.t) || 0));
  }
  return ({ session, role }, seen) => {
    const last = lastLifecycle(entries, session);
    return last?.kind === "stop" || generationOf(last) !== generationOf(seen)
      || handedAt.get(role) >= Date.parse(last?.t);
  };
}

// 감시기를 다시 켤 때 원장에 열려 있던 사라짐 경보를 이어받을 상태. last: 그 세션의 마지막 수명 기록, loggedAt: 경보가 적힌 시각.
// 경보 뒤에 끄기나 새 시작이 적혔으면 앞 세대의 경보라 이어받지 않는다(null). 새 세대의 사라짐을 가리지 않게 한다.
export function restoredGone(last, loggedAt) {
  if (last?.kind !== "start" || Date.parse(last.t) > Date.parse(loggedAt)) return null;
  return { generation: generationOf(last), cycles: WAITING_GONE_CYCLES, open: true, ended: false };
}

// previous: 세션 → {generation, cycles, open, ended}. 감시기 메모리에만 두고, 열린 경보만 재시작 때 이어받는다(위 restoredGone).
// 세대가 바뀌면 앞 세대의 셈과 경보를 버리고 처음부터 센다.
// last(session): 이번 순회가 읽은 원장의 마지막 수명 기록(접힌 상태 조회 한 번). stop이면 셈도 경보도 버린다.
// confirm(entry, last): 원장을 다시 읽은 결과. 'alert' 알린다 / 'ended' 사라진 것이 아니다(그 세대는 다시 묻지 않는다) /
// 'retry' 못 읽었다(다음 순회에 다시). 셈이 찬 세션에만 부른다.
// 세션이 있거나, 대기 표시가 풀렸거나, PID만 다르면 셈하지 않는다. 한 세션에 대기 실행이 여럿이어도 경보는 하나다.
// 이 데이터가 10배면? 메모리는 사라진 대기 세션 수에 비례한다. 원장이 10배여도 매 순회의 일은 그대로다.
export function assessWaitingGone(previous, waitingSessions, observations, { last, confirm }) {
  const states = new Map(), alerts = [], gone = new Map();
  for (const entry of waitingSessions ?? []) {
    if (observations.get(entry.session)?.alive !== false) continue;
    gone.set(entry.session, [...(gone.get(entry.session) ?? []), entry]);
  }
  for (const [session, [entry, ...others]] of gone) {
    const seen = last(session), generation = generationOf(seen), kept = previous.get(session);
    if (seen?.kind === "stop") continue;
    const before = kept && kept.generation === generation ? kept : null;
    const cycles = (before?.cycles ?? 0) + 1;
    const settled = before?.open === true || before?.ended === true;
    const answer = settled || cycles < WAITING_GONE_CYCLES ? null : confirm(entry, seen);
    const open = before?.open === true || answer === "alert", ended = before?.ended === true || answer === "ended";
    states.set(session, { generation, cycles, open, ended });
    if (!open) continue;
    alerts.push({
      id: waitingGoneId(session), kind: "대기중정지", level: "AMBER", role: entry.role, session,
      taskId: entry.taskId, executionKey: entry.executionKey ?? null, otherExecutions: others.length,
      dispatcher: entry.by, waitingAt: entry.card.activityAt, waitingNote: waitingNote(entry.card),
    });
  }
  return { states, alerts };
}

// 대기 시간 상한(마지막 그물, 2026-11-20): 대기 표시 실행의 화면이 일하는 표시 없이 capMs 동안 그대로면 `대기중장기정지` 1회.
// Why: 위 정지 화면 검사는 이미 아는 문구만 본다. 모르는 오류 화면이나 문구 검사가 놓치는 모양에 멈춘 대기는 여전히 조용했다.
// 화면 문구를 읽지 않고 두 가지만 본다: (1) 턴이 도는 중인가 — 화면 아래에 일하는 줄이 있고 그 줄의 시계 글자가 직전 순회와 다르다.
// (2) 변화 지문(changeDigest: 숫자·회전 표시를 지운 화면)이 그대로인가. 턴이 돌거나 화면이 바뀌면 처음부터 다시 잰다.
// (1)은 시계 글자만 견준다. 분만 보이는 시계(`2h 06m`)도 글자가 바뀌면 도는 중이다. 공용 statusProgress의 넓은 정지 낱말
// 검사(화면 아래에 `429` 같은 낱말이 보이면 진행 중이 아님)는 쓰지 않는다: 지난 도구 출력에 인용된 낱말 하나로 일하는 턴에
// 경보가 났다(2026-11-20 검수). 지금의 오류 화면은 위 정지 화면 검사(`대기중정지`)가 맡는다.
// 이미 읽은 화면만 쓴다. 화면 새로 읽기·원장 읽기·AI 호출·키 전송이 없다.
//
// previous: 지난 순회의 states(경보 id → {digest, stillMs, clockText, alert}). 감시기 메모리에만 둔다.
// seedAt: 감시기가 켜진 뒤 첫 판정이면 지금 시각, 그 뒤에는 null이다(KDN-TODO-488). 첫 판정에서 상태가 없는 실행은 대기 표시 시각(card.activityAt)부터
//   지난 시간을 seedMs로 이어받는다. 다시 켜기 전의 화면은 모르므로, 켠 뒤 그대로인 화면을 두 번 더 보고(looks) 1분 넘게 지켜본 뒤에만 연다.
//   화면이 바뀌거나 제외됐거나 첫 판정 뒤에 들어온 실행은 seedMs가 없어 0부터 잰다. 시각을 믿을 수 없을 때도 0부터다(seedOf).
//   재시작 때 원장에서 복원한 열린 경보는 {digest:null, alert}로 심는다: 처음 본 화면을 기준으로 삼아 그 화면이 그대로인 동안
//   경보를 그대로 내보낸다(같은 id라 다시 알리지 않는다). 심지 않으면 첫 순회에 해소로 닫히고 capMs 뒤 같은 경보가 또 울린다.
// excluded(entry): 다른 경로가 맡는 대기(등록된 답 대기·업무 대기 시각·이번 순회 `대기중정지` 세션)면 true. 상태를 버린다.
// canOpen: 답 대기 목록을 읽지 못한 순회에는 false. 시간은 세되 새 경보는 열지 않는다(정당한 대기를 모르고 알리지 않는다).
// 경보 id에는 화면 지문이 없다(세션 + 실행). 화면이 바뀌어 닫힌 뒤 다시 capMs 동안 그대로면 같은 id로 다시 열려 한 번 알린다.
const SEED_LOOKS = 2;
// 분만 보이는 일하는 시계(`2h 06m`)는 1분 안에는 멈춘 것처럼 보인다. 감시 주기가 짧아도 이 시간은 넘겨야 한다.
const SEED_WATCH_MS = 60_000;
// 믿을 수 있는 대기 표시 시각: 글자로 적혀 있고, 지금보다 늦지 않고, 지금 세션이 시작된 뒤다. 하나라도 모르면 0.
function seedOf(entry, seen, now) {
  const at = entry.card?.activityAt;
  const time = typeof at === "string" ? Date.parse(at) : NaN;
  return time <= now && time >= Date.parse(seen.startedAt) ? now - time : 0;
}
const capId = (entry) => `waiting-cap:${entry.session}:${entry.executionKey ?? entry.taskId}`;

export function assessWaitingCap(previous, waitingSessions, observations, {
  elapsedMs, intervalMs, capMs = WAITING_CAP_MS, excluded = () => false, canOpen = true, seedAt = null,
  // 맥북이 잠든 공백은 세지 않는다(assessIdleStop과 같은 기준). 세면 깨어난 순간 모든 대기 세션이 한꺼번에 울린다.
  slept = elapsedMs > intervalMs * 3,
} = {}) {
  const states = new Map();
  const alerts = [];
  for (const entry of waitingSessions ?? []) {
    const id = capId(entry);
    const before = previous.get(id);
    const seen = observations.get(entry.session);
    // 세션이 사라졌으면 상태를 버린다(사라진 것은 위 assessWaitingGone이 본다. 열린 경보는 해소로 닫힌다).
    if (!seen || seen.alive === false) continue;
    // 제외는 화면과 무관하게 확인되므로 화면을 못 읽은 순회에도 먼저 본다. 미루면 답을 기다린 시간까지 이어 세게 된다(검수 74a82ac8-3).
    if (excluded(entry)) continue;
    // 화면만 못 읽은 순회(읽기 실패·PID 불일치)는 판단하지 않는다. 상태와 이미 연 경보를 그대로 둔다.
    if (seen.alive !== true || seen.screen == null
      || !(seen.expectedPid == null || String(seen.pid) === String(seen.expectedPid))) {
      if (before) { states.set(id, before); if (before.alert) alerts.push(before.alert); }
      continue;
    }
    const clockText = workingClockText(seen.screen);
    const moving = clockText != null && before?.clockText != null && clockText !== before.clockText;
    const digest = seen.digest ?? changeDigest(seen.screen);
    const still = before != null && !moving && (before.digest == null || before.digest === digest);
    const stillMs = still ? (before.stillMs ?? 0) + (slept ? 0 : elapsedMs) : 0;
    const looks = still ? (before.looks ?? 0) + (slept ? 0 : 1) : 0;
    const seedMs = before ? (still ? before.seedMs ?? 0 : 0) : (seedAt == null ? 0 : seedOf(entry, seen, seedAt));
    // 이어받은 시간이 있으면 감시 주기가 길어 한 번에 capMs가 차도 두 번은 본다.
    const watched = seedMs === 0 || (looks >= SEED_LOOKS && stillMs > SEED_WATCH_MS);
    const open = still && (before.alert != null || (canOpen && watched && seedMs + stillMs >= capMs));
    const alert = !open ? null : {
      id, kind: "대기중장기정지", level: "AMBER", role: entry.role, session: entry.session, taskId: entry.taskId,
      executionKey: entry.executionKey ?? null, dispatcher: entry.by, waitingAt: entry.card.activityAt,
      // 이어받은 시간으로 열렸으면 화면을 본 시간은 몇 분뿐이다. "같은 화면 N분째"로 읽히지 않게 비운다(본문이 뺀다).
      waitingNote: waitingNote(entry.card), stillMs: seedMs > 0 && stillMs < capMs ? null : stillMs,
    };
    states.set(id, { digest, stillMs, looks, seedMs, clockText, alert });
    if (alert) alerts.push(alert);
  }
  return { states, alerts };
}
