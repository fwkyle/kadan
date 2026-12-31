// Why: `kadan start <역할> --profile <p>`로 세운 역할이 첫 우편·발령 전까지 자기가 누구인지 모르는 빈 AI로 기다렸다(2026-10-15 실측).
// 새로 만든 AI 세션에만, 화면이 안정된 뒤 프로필 지침이 붙은 첫 안내를 내부 send로 한 번 보낸다.
// 지침·참고 파일은 send가 붙이는 receiver-instructions(role-instructions.mjs)가 맡고, 여기 본문은 짧은 두 문장이다.
import { normalizeAiCommand, AI_HARNESS_NAMES } from "./ai-identity.mjs";
import { startConversationCertainty } from "./conversation-ref.mjs";
import { waitForSettled } from "./quickstart.mjs";
import { readAgyComposer } from "./senior-agy-screen.mjs";
import { humanIdleMsFor } from "./notification-guard.mjs";
import { recordedPid, lastStartFor } from "./cli-basics.mjs";
import { readSessionLatestLifecycle } from "./ledger.mjs";

// kadan up이 비서에게 쓰던 본문 그대로다(quickstart.mjs에서 옮김).
export const SECRETARY_BRIEF = "당신은 카단 비서입니다. 설치된 kadan-secretary 스킬을 읽고(/kadan-secretary), kadan status와 kadan tree로 현재 판을 확인한 뒤, 사용자에게 지금 무엇을 도울지 한 문장으로 물어보고 기다리세요. 사용자가 시키기 전에는 아무것도 발송하지 마세요.";

const SKILL_OF = { super: "kadan-super", conductor: "kadan-conductor", secretary: "kadan-secretary" };
const NAME_OF = { super: "슈퍼감독", conductor: "감독", worker: "작업자", reviewer: "검수자" };

// agy 화면에 입력 줄이 보이는가. agy 시작 배너(`┃ … esc to dismiss`)는 2분 넘게 안 사라지지만 배너가 떠 있어도 글자는 입력창에
// 들어간다(2026-11-24 실측). 그래서 배너는 보지 않고, 화면 아래 입력 상자 — 마지막 가로줄 두 개 사이의 `>` 줄이고 그 아래가
// 바닥글 한 줄 이하 — 가 있을 때만 "보낼 수 있다"로 읽는다. 대화 본문의 `> ` 인용·선택 창·완성 목록은 이 모양이 아니다.
// agy가 아닌 실행기에는 쓰지 않는다.
export function hasAgyInputLine(text) {
  const composer = readAgyComposer(typeof text === "string" ? text : "");
  return composer.found && composer.why !== "lines-below-composer";
}

export function briefSkill(profile) { return SKILL_OF[profile] ?? null; }

export function briefMessage({ role, profile, autopilot }) {
  const base = baseBrief({ role, profile });
  // 켜진 Autopilot이 있으면 그 우편 본문(단계·kyle 문구·금지 목록)을 첫 안내 뒤에 붙인다(늦게 뜬 슈퍼감독, autopilot-late.mjs).
  return autopilot ? `${base}\n\n${autopilot}` : base;
}

function baseBrief({ role, profile }) {
  if (profile === "secretary") return SECRETARY_BRIEF;
  const skill = SKILL_OF[profile];
  if (skill) {
    return `당신은 카단 ${NAME_OF[profile]} \`${role}\`(${profile})입니다. 설치된 ${skill} 스킬을 읽고(/${skill}) kadan status와 kadan tree로 지금 판을 확인한 뒤, 우편이나 발령이 올 때까지 기다리세요. 사용자나 우편이 시키기 전에는 아무것도 발송하지 마세요.`;
  }
  return `당신은 카단 ${NAME_OF[profile] ?? profile} \`${role}\`(${profile})입니다. 이어서 받는 안내의 카드 계약(card-template)을 따르고, 발령이 올 때까지 기다리세요. 발령 전에는 아무것도 시작하거나 발송하지 마세요.`;
}

// 실행 명령이 AI 실행기인가: 정규화(env 앞붙임·경로·kadan-<실행기> 래퍼 제거) 뒤 실행기 이름이 등록 실행기다.
// --cmd sh·카단 도구 명령·셸 연산이 섞인 명령은 아니다 — 그러지 않으면 기존 시험마다 셸에 안내문이 붙는다.
export function isAiRunnerCommand(cmd, { known = AI_HARNESS_NAMES } = {}) {
  const normalized = normalizeAiCommand(cmd);
  return Boolean(normalized && known.has(normalized.harness));
}

// 보낼지 말지의 네 조건 + 이어 열기 제외. 이유를 돌려줘 시험과 출력이 같은 판단을 쓴다.
export function briefSkipReason({ reusing, roleProfile, noPrompt, cmd, known }) {
  if (reusing) return "reusing";
  if (!roleProfile) return "no-profile";
  // 자유 세션(solo)은 지침·카드 계약이 없는 세션이다. 사람이 바로 말을 걸 창이라 첫 안내를 보내지 않는다.
  if (roleProfile === "solo") return "solo";
  if (noPrompt) return "no-prompt";
  if (!isAiRunnerCommand(cmd, known ? { known } : undefined)) return "not-ai-runner";
  // 같은 대화를 resume으로 다시 연 세션은 이미 안내를 받았다. 새 대화로 확실한 것(new·fork)만 안내하고,
  // 모르는 옵션·하위 명령이 섞여 판단할 수 없으면 보내지 않는다(기준: conversation-ref.mjs startConversationCertainty).
  const certainty = startConversationCertainty(cmd);
  if (certainty === "resume") return "resume";
  if (certainty === "unknown") return "resume-unknown";
  return null;
}

// 화면에는 붙었는데 원장에 적지 못한 첫 안내(error.delivery === 'sent'). start와 take·promote가 같은 말로 알린다.
const briefUnrecorded = error => `첫 안내는 화면에는 들어갔다(원장 기록 실패: ${error.message}) — 안내에 적힌 읽음 확인은 '우편 없음'으로 실패한다. 다시 보내지 않는다`;

// 새로 만든 세션에 첫 안내를 보낸다. 실패해도 던지지 않는다(start는 성공으로 끝난다, 세션도 닫지 않는다).
// 반환: 'sent' | 'sent-unrecorded'(화면 전달·기록 실패) | 'not-ready' | 'failed' | 'skipped:<이유>'. tries·intervalMs·sleep은 시험에서 주입한다.
// autopilot: 켜진 Autopilot 안내 본문(슈퍼감독일 때만 start가 준다). wanted(): 보내기 직전에 부르고 false면 안내를 붙이지 않는다(같은 켜짐·같은 역할에 이미 받음).
// onSent(receipt)·onFailed(error): 붙여 보낸 결과를 한 번 부른다(전달 기록용, 던져도 start는 성공). onFailed는 보내기 오류를 그대로 받는다.
export function briefStartedRole({ role, session, roleProfile, noPrompt, cmd, reusing, floor, send,
  tries, intervalMs, sleep, known, isCurrent, autopilot, wanted, onSent, onFailed, log = console.log, warn = console.error,
  now, retryBudgetMs, retryPollMs, maxSendRetries } = {}) {
  const skip = briefSkipReason({ reusing, roleProfile, noPrompt, cmd, known });
  if (skip) return `skipped:${skip}`;
  const skill = briefSkill(roleProfile);
  const hint = skill ? `창에서 직접 /${skill}` : "발령이 오면 그대로 진행";
  // agy는 입력 줄이 보이기 전(시작 중)에는 아직 준비 안 됨으로 본다. 끝까지 안 보이면 아래 not-ready로 끝난다.
  // not-ready면 전송 함수를 부르지 않아 첫 안내 우편이 남지 않는다(감시기가 재안내할 것이 없다). 다음 행동은 경고 문구가 안내한다.
  // 시작 배너는 보지 않는다(떠 있어도 입력된다). 키를 보내 닫지도 않는다.
  const blocked = normalizeAiCommand(cmd)?.harness === "agy" ? text => !hasAgyInputLine(text) : undefined;
  const settled = waitForSettled({ read: () => floor.read(session), ...(blocked ? { blocked } : {}),
    ...(tries ? { tries } : {}), ...(intervalMs ? { intervalMs } : {}), ...(sleep ? { sleep } : {}) });
  if (!settled) { warn(`첫 안내 못 보냄(화면이 아직 준비되지 않음) — ${hint}. 첫 안내 우편은 남지 않았다: 첫 발령 우편(지침 전문 포함)이나 kadan send로 지침을 다시 보낸다`); return "not-ready"; }
  // 화면을 기다리는 동안 이 세대가 닫히고 다른 세대로 바뀌었을 수 있다. 대기 전에 고정한 세대와 같다고 확인될 때만 보낸다.
  // 조회가 던지거나 값을 못 얻으면 건너뛴다. start는 이미 성공했으므로 확인 실패가 start를 실패시키지 않는다.
  if (isCurrent) {
    let current;
    try { current = isCurrent(); } catch { current = undefined; }
    if (current === false) { warn("첫 안내 건너뜀 — 세대가 바뀜"); return "skipped:generation-changed"; }
    if (current !== true) { warn("첫 안내 건너뜀 — 세대 확인 실패"); return "skipped:generation-unknown"; }
  }
  // 켜짐 안내는 아직 받지 않았을 때만 붙인다. 이미 받았거나 확인하지 못하면(원장 읽기 오류) 안내 없이 첫 안내만 보낸다(deliver로 채울 수 있다).
  let attach = autopilot;
  // 보류 뒤 다시 보낼 때도 이 확인을 다시 한다(그 사이 deliver가 채웠으면 붙이지 않는다).
  const recheckWanted = () => {
    if (!attach || !wanted) return;
    try { if (!wanted()) attach = undefined; } catch (error) { attach = undefined; warn(`Autopilot 안내 확인 실패(${error.message}) — 첫 안내만 보냄`); }
  };
  recheckWanted();
  try {
    const receipt = sendBriefWithHoldRetry({
      session, floor, roleProfile, isCurrent, sleep, now, retryBudgetMs, retryPollMs, maxSendRetries, warn,
      beforeRetry: recheckWanted,
      send: () => send({ role, session, message: briefMessage({ role, profile: roleProfile, autopilot: attach }), roleProfile }),
    });
    log(`첫 안내 전송됨: ${session} (${receipt.bytes}B, 우편ID ${receipt.mailId}) — 입력 접수·AI 실행 미확인`);
    if (attach && onSent) {
      try { onSent(receipt); log(`Autopilot 켜짐 안내 포함: ${role}`); } catch (error) { warn(`Autopilot 안내 전달 기록 실패(${error.message}) — kadan autopilot deliver로 다시 확인`); }
    }
    return "sent";
  } catch (error) {
    // onFailed는 마지막 실패 때 한 번만 부른다(보류 뒤 재시도 중간 실패는 여기까지 오지 않는다).
    if (attach && onFailed) { try { onFailed(error); } catch { /* 기록 실패여도 start는 성공이다(deliver로 채움) */ } }
    if (error?.code === BRIEF_GENERATION_CHANGED) { warn("첫 안내 건너뜀 — 보류를 기다리는 동안 세대가 바뀜"); return "skipped:generation-changed"; }
    if (error?.code === BRIEF_GENERATION_UNKNOWN) { warn("첫 안내 건너뜀 — 보류를 기다리는 동안 세대 확인 실패"); return "skipped:generation-unknown"; }
    // 화면에는 이미 붙었다. '못 보냄'이라고 하면 같은 안내를 다시 보내게 된다.
    if (error?.delivery === "sent") {
      warn(briefUnrecorded(error));
      return "sent-unrecorded";
    }
    warn(`첫 안내 못 보냄(${error.message}) — ${hint}`);
    return "failed";
  }
}

// ---- 첫 안내가 '사람 최근 입력'(KADAN_HUMAN_ACTIVE)으로 보류됐을 때의 제한 재시도 (2026-12-11) ----
// Why: 로티 창이 붙은 직후 터미널 응답 바이트가 다음 초에 들어오면 client_activity가 client_created보다 뒤가 돼
// 사람 입력으로 세진다(floor-tmux.mjs clientTypingState 주석의 "받아들인 손해"). 그러면 첫 안내가 한 번 보류되고
// 끝나 kyle이 새 창에 직접 "진행해"를 쳐야 했다(12/8~12/11 운영 원장 send-failed generation-first 12건).
// 사람 보호 규칙(2026-10-17 [kyle])은 그대로 둔다: 같은 보호 시간(일반 30초·슈퍼 2분)이 지날 때까지 기다렸다가
// 같은 세대에만 상한 있게 다시 보낸다. 진짜 사람 입력이 이어지면 끝까지 보류로 끝낸다(강제 전송 없음).
export const BRIEF_RETRY_POLL_MS = 2_000;
export const BRIEF_MAX_SEND_RETRIES = 2;
// 첫 안내를 붙이기 전 원장이 잠겼거나 붙인 뒤 저장이 잠금으로 실패하면 이만큼 다시 한다(cli-guarded-send.mjs recordRetries).
// 기록이 없으면 안내가 시킨 읽음 확인(inbox ack)이 '우편 없음'으로 실패한다. 발령도 같은 횟수를 쓴다(기록이 없으면 못 보낸 줄 알고 또 보낸다).
export const BRIEF_RECORD_RETRIES = 2;
const BRIEF_RETRY_MARGIN_MS = 5_000;
export const BRIEF_GENERATION_CHANGED = "KADAN_BRIEF_GENERATION_CHANGED";
export const BRIEF_GENERATION_UNKNOWN = "KADAN_BRIEF_GENERATION_UNKNOWN";
const pause = ms => { if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

// 다시 보내도 되는 보류인가: 본문을 넣기 전에 사람 입력으로 멈춘 것만이다. 본문이 붙었을 수 있는 것(unknown·Enter 보류)과
// 다른 이유(입력 시각 미확인·신뢰 창·선택 창·복사 모드·PID 불일치 등)는 다시 보내지 않는다.
export function isRetryableHumanHold(error) {
  return error?.code === "KADAN_HUMAN_ACTIVE" && error?.delivery === "not-sent" && error?.enterWithheld !== true;
}

// 시험·운영 조정용 환경변수. 비었거나 숫자가 아니면 기본값(보호 시간 + 5초, 2초 간격)이다. 보호 시간 자체는 바꾸지 못한다.
export function briefRetryOptions(env = process.env) {
  const read = name => {
    const raw = env?.[name];
    if (raw === undefined || raw === "") return undefined;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  };
  return { retryBudgetMs: read("KADAN_START_BRIEF_RETRY_BUDGET_MS"), retryPollMs: read("KADAN_START_BRIEF_RETRY_POLL_MS") };
}

function generationStop(code, message, held) {
  const error = new Error(message);
  Object.assign(error, { code, delivery: "not-sent", heldBy: held?.code });
  return error;
}

function assertSameGeneration(isCurrent, held) {
  if (!isCurrent) return;
  let current;
  try { current = isCurrent(); } catch { current = undefined; }
  if (current === true) return;
  throw current === false
    ? generationStop(BRIEF_GENERATION_CHANGED, "첫 안내 재시도 중단: 기다리는 동안 세대(PID·창)가 바뀜", held)
    : generationStop(BRIEF_GENERATION_UNKNOWN, "첫 안내 재시도 중단: 세대 확인 실패", held);
}

// send()를 한 번 부르고, 보류(isRetryableHumanHold)면 보호 시간이 지날 때까지 기다렸다가 다시 보낸다. 영수증을 돌려주거나 던진다.
// 바닥에 assertHumanIdle이 있으면 retryPollMs마다 그것만 확인한다(send를 매번 불러 send-failed를 쌓지 않는다).
// 없으면(herdr·모의 바닥) 상한을 재시도 횟수로 나눈 간격만큼 기다렸다 보낸다. 매 대기 뒤와 send 직전에 같은 세대인지 본다.
// 상한: 전체 대기 retryBudgetMs(기본 보호 시간 + 5초), 실제 재전송 maxSendRetries(기본 2번). 넘으면 마지막 보류 오류를 그대로 던진다.
export function sendBriefWithHoldRetry({ send, session, floor, roleProfile, isCurrent, beforeRetry,
  humanIdleMs, retryBudgetMs, retryPollMs, maxSendRetries, sleep = pause, now = Date.now, warn = () => {} } = {}) {
  let held;
  try { return send(); } catch (error) { if (!isRetryableHumanHold(error)) throw error; held = error; }
  // 직접 주입한 값이 NaN·무한·음수여도 반복이 끝나도록 고른다. 예산·횟수가 이상하면 재시도 없이 보류 그대로 끝낸다.
  const finite = value => Number.isFinite(value);
  const idleMs = finite(humanIdleMs) && humanIdleMs >= 0 ? humanIdleMs : humanIdleMsFor({ roleProfile });
  const budget = retryBudgetMs === undefined ? idleMs + BRIEF_RETRY_MARGIN_MS : (finite(retryBudgetMs) && retryBudgetMs > 0 ? retryBudgetMs : 0);
  const maxRetries = maxSendRetries === undefined ? BRIEF_MAX_SEND_RETRIES
    : (finite(maxSendRetries) && maxSendRetries > 0 ? Math.floor(maxSendRetries) : 0);
  const pollMs = finite(retryPollMs) && retryPollMs > 0 ? retryPollMs : BRIEF_RETRY_POLL_MS;
  const deadline = now() + budget;
  // 잠자기·지연으로 마감을 넘겼거나 시계가 NaN이면 오래된 첫 안내를 보내지 않는다(정확히 마감 시각은 허용).
  const late = () => !(now() <= deadline);
  const canCheck = typeof floor?.assertHumanIdle === "function";
  const step = Math.max(1, canCheck ? pollMs : Math.ceil(budget / Math.max(1, maxRetries)));
  if (maxRetries > 0 && budget > 0) {
    warn(`첫 안내 보류(사람 최근 입력) — 보호 시간 ${Math.round(idleMs / 1000)}초가 지나면 다시 보낸다(최대 ${Math.ceil(budget / 1000)}초·${maxRetries}번). `
      + "부른 쪽 시간 제한은 이보다 길어야 한다 — 끊기면 전송 전에 멈춘 것이 확인될 때만 kadan send로 다시 보내고, "
      + "불명확하면 다시 보내지 않는다(kadan read에 안 보여도 이미 갔을 수 있다)");
  }
  for (let retries = 0; retries < maxRetries;) {
    const left = deadline - now();
    if (!(left > 0)) break;
    sleep(Math.min(step, left));
    if (late()) break;
    assertSameGeneration(isCurrent, held);
    if (canCheck) {
      try { floor.assertHumanIdle(session, { humanIdleMs: idleMs }); } catch (error) {
        if (error?.code === "KADAN_HUMAN_ACTIVE") continue;
        // 입력 시각 미확인 등은 실패 닫힘. 본문은 넣지 않았으므로 전달 결과는 not-sent다(autopilot-late failedResult).
        if (error && typeof error === "object" && error.delivery == null) error.delivery = "not-sent";
        throw error;
      }
    }
    beforeRetry?.();
    assertSameGeneration(isCurrent, held);
    // 세대 확인(원장·바닥 조회) 중 마감을 넘겼어도 보내지 않는다. send 바로 앞의 마지막 검사다.
    if (late()) break;
    retries += 1;
    try { return send(); } catch (error) { if (!isRetryableHumanHold(error)) throw error; held = error; }
  }
  throw held;
}

// 그 세션의 마지막 start 한 줄. 보류 재시도는 2초마다 세대를 확인하므로 원장 전체(readLedger)가 아니라
// 그 세션의 마지막 start 이후 수명 사건만 좁게 읽는다(원장이 10배여도 비용은 마지막 start 이후 구간에만 비례).
// 좁은 읽기가 판단하지 못하면(null·start 없음) 예전처럼 전체 읽기로 넘어간다.
export function latestStartOf(session, { narrow = s => readSessionLatestLifecycle(undefined, s), full = s => lastStartFor(s) } = {}) {
  const rows = narrow(session);
  const start = Array.isArray(rows) ? rows.find(entry => entry?.kind === "start") : undefined;
  return start ?? full(session);
}

// 이번 start가 만든 세대(PID·로티 터미널)를 고정해 두고, 지금도 그 세대인지(true|false) 돌려주는 확인 함수를 만든다.
export function sameGenerationCheck({ floor, session, pinnedPid, pinnedTerminal = null, lastStart }) {
  const pid = pinnedPid == null ? null : String(pinnedPid);
  return () => {
    if (pid === null || !floor.alive(session) || String(floor.pid(session)) !== pid) return false;
    const latest = lastStart(session);
    return String(recordedPid(latest)) === pid && (pinnedTerminal === null || latest?.rottieTerminalId === pinnedTerminal);
  };
}

// promote(승격) 첫 안내. pin(session)은 cmdStart 직후 부르고, send는 그 세대에만 보낸다(같은 보류 재시도).
// 최종 보류·세대 변경은 던진다 — runAdopt가 인수 ID를 붙여 다시 던지므로 성공으로 오보하지 않는다.
// lateAutopilot({role, roleProfile}): 늦게 뜬 슈퍼감독 Autopilot 첨부(start.mjs lateAutopilotFor). 없거나 null이면 붙이지 않는다.
export function promoteBriefSender({ floor, sendGuarded, lastStart, retry = {}, lateAutopilot, log = console.log, warn = console.error }) {
  let pinned;
  return {
    pin(session) { pinned = lastStart(session) ?? null; },
    // cmdAdopt의 start 콜백. cmdStart 안의 일반 첫 안내는 끈다(no-prompt) — 승격 첫 안내는 아래 send 하나뿐이고,
    // 그래야 cmdStart의 보류 대기가 겹치지 않고 pin이 cmdStart 직후 그 세대를 고정한다.
    startWith(start, sessionOf) {
      return (argv, flags) => {
        const result = start(argv, { ...flags, "no-prompt": true });
        this.pin(sessionOf(argv[0]));
        return result;
      };
    },
    send({ role, session, message, roleProfile, awaitingAcceptance }) {
      if (pinned === undefined) pinned = lastStart(session) ?? null;
      const pinnedPid = recordedPid(pinned);
      const isCurrent = sameGenerationCheck({ floor, session, pinnedPid, pinnedTerminal: pinned?.rottieTerminalId ?? null, lastStart });
      // 화면 안정 대기 중 창이 바뀌었거나 고정 PID가 없으면 첫 전송부터 하지 않는다.
      assertSameGeneration(isCurrent, null);
      // cmdStart의 일반 첫 안내를 껐으므로(no-prompt) 그 안내가 붙이던 Autopilot 켜짐 본문·전달 기록을 여기서 같은 규칙으로 한다.
      const late = lateAutopilot?.({ role, roleProfile }) ?? null;
      let attach = late?.autopilot;
      const recheckWanted = () => {
        if (!attach || !late.wanted) return;
        try { if (!late.wanted()) attach = undefined; } catch (error) { attach = undefined; warn(`Autopilot 안내 확인 실패(${error.message}) — 첫 안내만 보냄`); }
      };
      recheckWanted();
      let receipt;
      try {
        receipt = sendBriefWithHoldRetry({ session, floor, roleProfile, warn, ...retry, isCurrent, beforeRetry: recheckWanted,
          send: () => sendGuarded({ floor, session, role, roleProfile, recordedPid: pinnedPid, recordRetries: BRIEF_RECORD_RETRIES,
            message: attach ? `${message}\n\n${attach}` : message }) });
      } catch (error) {
        if (attach && late.onFailed) { try { late.onFailed(error); } catch { /* 기록 실패가 승격 오류를 가리지 않는다 */ } }
        // 부르는 쪽은 오류 문구만 보이고 실패로 끝낸다. 이미 붙은 안내를 다시 보내지 않게 문구에도 적는다.
        if (error?.delivery === "sent") {
          warn(briefUnrecorded(error));
          error.message = `첫 안내 기록 실패(화면에는 들어감 — 다시 보내지 않는다): ${error.message}`;
        }
        throw error;
      }
      log(`첫 안내 전송됨: ${session} (${receipt.bytes}B, 우편ID ${receipt.mailId})${awaitingAcceptance ? " — 인수 확인 대기" : ""}`);
      if (attach && late.onSent) {
        try { late.onSent(receipt); log(`Autopilot 켜짐 안내 포함: ${role}`); } catch (error) { warn(`Autopilot 안내 전달 기록 실패(${error.message}) — kadan autopilot deliver로 다시 확인`); }
      }
      return receipt;
    },
  };
}
