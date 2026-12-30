// '화면이 이런 문구로 멈췄다'를 알아보는 판정의 단일 목록 (kadan/work-watch-status-line PR-B).
// 문구 모양 → 종류 → 행동. 작업자 감시(watch.mjs)와 감독 감시(watch-supervisor-health.mjs)가 같은 목록을 쓰고,
// skills/kadan-super/references/intervention.md 표는 이 목록의 id를 참조한다(원본은 여기, tests/watch-stop-phrases.test.mjs가 어긋남을 잡는다).
//
// 행동: auto-resume(자동 재개) | alert-supervisor(직속 감독 경보) | replace-runner(실행기 교체 필요 — 직속 감독에게 올리되 같은 세션 재시도 금지)
//   | report(보고만 — 실제 한도로 멈춘 화면. 자동 재개 없음, 경보에 대체 후보 교대 명령 한 줄이 붙는다: watch-limit-fallback.mjs)
//   | auto-select(Claude 계정 창 하나에 한해 정해진 선택지를 세대당 1회 자동 선택. 안 됐으면 직속 감독 + 사용자 경보: account-copy.mjs)
// scope: worker(작업자 화면) | supervisor(감독 화면). live: 지금 그려진 상태 줄이라 감시기가 처음 본 주기에도 바로 경보한다
//   (스크롤백 줄은 처음 본 주기를 기준선으로만 삼는다 — 옛 줄 헛경보 방지).
// sample: 실제 화면 표본이 있는 근거. '없음'은 문구를 사고표·설치본에서만 확인했고 감시AI 입력 기록에서 못 찾았다는 뜻이다.
// 모든 낱말은 아래 '현재 오류 덩어리' 안에서만 읽는다(한 줄 낱말 판정 없음, PR #200 수정 2라운드). 덩어리로 확정 못 한 화면은 정체 경로로 간다.
// 구조로 판정하는 항목(detect)은 마지막 입력창 주변 덩어리만 본다 — 인용·설명·오래된 스크롤 줄을 멈춤으로 읽지 않는다.
import { terminal429, USAGE_LIMIT_LINE } from "./watch-rate-limit.mjs";
import { securityFilterNotice } from "./watch-security-filter.mjs";
import {
  claudeLimitLine, claudeCancelledLine, claudeLoginExpiredLine, claudeLimitFooter, fenceTracker, joinNoticeRows, APOSTROPHE, DOT, NOTICE_HEAD,
  CLAUDE_AUTO_CONTINUE_STOPPED, CLAUDE_AUTO_CONTINUE_CANCELLED, CLAUDE_LOGIN_TIMEOUT, CLAUDE_LOGIN_EXPIRED,
} from "./claude-limit-line.mjs";
import { CLAUDE_RESPONSE_HEADS, RESPONSE_HEADS } from "./done-marker.mjs";
import { accountSwitchDialog, genericChoiceDialog } from "./choice-dialog.mjs";

export const STOP_ACTIONS = ["auto-resume", "alert-supervisor", "replace-runner", "report", "auto-select"];

export const STOP_PHRASES = [
  { id: "rate-limit-429", kind: "한도", action: "auto-resume", scope: ["worker"],
    pattern: /429 Too Many Requests|exceeded retry limit/iu,
    sample: "codex 0.163 `Exceeded retry limit, last status: 429` (tests/watch-stall-digits.test.mjs)" },
  { id: "rate-limit-text", kind: "한도", action: "auto-resume", scope: ["worker", "supervisor"],
    pattern: /rate limit/iu, sample: "없음(사고표 E1)" },
  // 입력창 바로 위 오류 줄 + 빈 입력창 구조로 자동 재개 대상인지 가른다(watch-rate-limit.mjs).
  { id: "rate-limit-terminal", kind: "한도", action: "auto-resume", scope: ["worker"],
    detect: terminal429, sample: "codex 0.163 429 방치 사고 화면" },
  // 실제 사용 한도로 멈춘 화면(일일·주간·세션·사용·agy 개인 한도). 자동 재개 대상이 아니다(재개해도 같은 한도에 걸린다) — 보고만.
  // 작업자·검수자 경보에는 대체 후보 교대 명령이 붙고, 감독·슈퍼감독은 결정식 한도 경보로 놀고 있음·감독 관찰AI를 억제한다(후보 목록이 있으면 `kadan swap` 안내 한 줄만 붙고 자동 교대는 없다).
  // 줄 맨 앞(표시 기호 하나 허용)이 문구일 때만 읽는다: 문장 중간의 인용·설명은 걸리지 않는다. 읽는 자리는 아래 currentStopPhrases:
  // codex는 현재 오류 덩어리(`■ …`), Claude는 claudeLimitLine(빈 입력창 바로 위 한도 줄)·claudeLimitFooter(바닥글 2줄 짝), agy는 agyQuotaLine.
  // 429 자동 재개 판정(terminal429)은 이 줄을 집지 않으며, 감독 5분 오류 낱말 검사(SUPERVISOR_ERROR_PATTERN)에도 섞지 않는다(인용 오탐 방지).
  { id: "usage-limit", kind: "한도", action: "report", scope: ["worker", "supervisor"],
    pattern: USAGE_LIMIT_LINE,
    sample: "claude `You've hit your session limit · resets 3pm (Asia/Seoul)` (tests/fixtures/claude-limit-screens.json), codex `■ You've hit your usage limit. Upgrade or try again later.` (tests/helpers/fake-codex-tui.mjs), agy `⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h15m59s.` (tests/watch-agy-quota.test.mjs)" },
  { id: "no-api-key", kind: "설정", action: "replace-runner", scope: ["worker", "supervisor"],
    pattern: /No API key/iu, sample: "없음(사고표 E5)" },
  { id: "auth-token", kind: "인증", action: "replace-runner", scope: ["worker", "supervisor"],
    pattern: /oauth\/token|authentication (?:failed|required)|401 Unauthorized/iu, sample: "없음(intervention.md 표)" },
  { id: "reconnecting", kind: "끊김", action: "alert-supervisor", scope: ["worker", "supervisor"], live: true,
    pattern: /Reconnecting\.\.\./iu, sample: "codex 0.163 `• Reconnecting... 2/5 (9m 34s • esc to interrupt)`" },
  // Claude 화면: `⏺ API Error: Your computer went to sleep mid-response…` 뒤에 빈 입력창만 남는다(2026-10-21 감독 오판 사고).
  { id: "sleep-interrupted", kind: "끊김", action: "alert-supervisor", scope: ["worker", "supervisor"],
    pattern: /went to sleep mid-response/iu, sample: "claude 감독 `API Error: Your computer went to sleep mid-response` (tests/fixtures/sleep-interrupt-screens.json)" },
  { id: "stream-error", kind: "끊김", action: "alert-supervisor", scope: ["worker", "supervisor"],
    pattern: /stream error|stream disconnected/iu, sample: "codex 0.163 `Stream disconnected before completion`" },
  { id: "bad-gateway", kind: "끊김", action: "alert-supervisor", scope: ["worker", "supervisor"],
    pattern: /502 Bad Gateway|Provider unreachable/iu, sample: "없음(사고표 E2)" },
  { id: "dns", kind: "끊김", action: "alert-supervisor", scope: ["worker"],
    pattern: /getaddrinfo ENOTFOUND/iu, sample: "없음(사고표 E2)" },
  // codex 화면: `■ Selected model is at capacity. Please try a different model.` 뒤에 빈 입력창만 남는다
  // (2026-11-18 대기 표시를 남긴 검수자가 이 화면에서 22시간 멈춘 사고). 오류 표시로 시작하는 현재 오류 덩어리 전체가 이 두 문장일 때만
  // 읽는다 — 낱말 `capacity`(아래 OVERLOAD_PATTERN), 다른 오류가 인용한 문장(`■ Could not read … "Selected model is at capacity".`),
  // 뒤에 다른 말이 붙은 줄(`… at capacity planning stage.`)은 아니다. 좁은 창에서 접힌 줄은 이어 붙여 읽는다(아래 capacityStopLine).
  // 이 pattern은 그렇게 읽은 한 줄의 종류·순서를 정하는 데만 쓴다. 줄 하나씩 읽는 낱말 판정(WORKER_SIGNATURES)에는 넣지 않는다.
  // 자동 재개는 붙이지 않고 직속 감독이 다시 보낼지·모델을 바꿀지 정한다.
  { id: "model-capacity", kind: "끊김", action: "alert-supervisor", scope: ["worker"],
    pattern: /^\s*[■✕×]\s+Selected model is at capacity\.\s+Please try a different model\.\s*$/iu,
    sample: "codex `■ Selected model is at capacity. Please try a different model.` (tests/fixtures/waiting-capacity-screens.json)" },
  // Claude 화면: 한도로 멈췄다 자동 계속하려던 것이 로그인 변경으로 멈췄거나(`⏺ Automatic continue stopped · your login changed or ended
  // · send a prompt to continue`), 로그인 시간이 초과된 줄(`⏺ Login reached its time limit · Please run /login`) 뒤에 빈 입력창만 남는다
  // (2026-11-23 대기 표시를 남긴 작업자가 이 화면에서 1시간 반 넘게 멈춘 사고). 교대가 아니라 입력 한 번이면 이어가는 상태라 한도(usage-limit)가
  // 아니다 — 교대 안내 없이 직속 감독에게 알리고, 경보에 `kadan claude refresh --nudge` 안내를 붙인다.
  // 자동 계속 멈춤 줄(`claude-auto-continue-stopped`)에는 감시기가 재개 문구를 같은 멈춤당 1회 보낸다(2026-12-07 승인,
  // watch-auto-continue-resume.mjs: 감독·슈퍼감독 화면 포함, 보낸 주기에는 이 경보를 새로 내지 않는다). 보내지 않았거나 다음 주기에도
  // 같은 멈춤이 남으면 이 경보가 그대로 난다. 로그인 시간 초과 줄은 `/login`이 필요해 감시기가 보내지 않는다(경보만).
  // `notice` 표시는 '알림 줄 자리에서만 읽는 줄'이다: 낱말 검사에서 빼고, 아래에 일하는 표시가 있으면 거른다. `resume` 표시는 `--nudge` 안내에만 쓴다.
  // 자동 재개 대상은 이 표시들이 아니라 줄 식 하나로 정한다.
  // 읽는 자리는 응답 줄(`⏺ …`)이 빈 입력창 바로 위(빈 줄·가로선·턴 끝 줄만 사이에)일 때뿐이다(claudeLimitLine, currentStopPhrases).
  // 일하는 중 거부(WORKER_SIGNATURES)와 감독 화면(SUPERVISOR_ERROR_PATTERN)에는 넣지 않는다: 감독이 이 문구를 인용한 우편·카드를
  // 화면에 띄워도 오류로 읽히지 않고, 도구 timeout 억제(#463)가 꺼지지 않는다.
  { id: "claude-auto-continue-stopped", kind: "끊김", action: "alert-supervisor", scope: ["worker"],
    pattern: CLAUDE_AUTO_CONTINUE_STOPPED, notice: true, resume: true,
    sample: "claude `⏺ Automatic continue stopped · your login changed or ended · send a prompt to continue` (tests/claude-resume-stop.test.mjs, 2026-11-23 실측 줄. 2026-12-29 실측은 머리표가 `∷`)" },
  { id: "claude-login-timeout", kind: "끊김", action: "alert-supervisor", scope: ["worker"],
    pattern: CLAUDE_LOGIN_TIMEOUT, notice: true, resume: true,
    sample: "없음(TODO 원문 `Login reached its time limit · Please run /login`로 재구성, tests/claude-resume-stop.test.mjs)" },
  // 로그인이 만료된 줄(KDN-TODO-489). 로그인 시간 초과와 같은 종류로 직속 감독에게 알리고 `kadan stopped`에서는 `login`이다.
  // `/login`은 사람이 해야 하므로 감시기 자동 재개도 `--nudge` 대상·안내도 아니다(`resume` 없음, claudeLoginExpiredLine).
  { id: "claude-login-expired", kind: "끊김", action: "alert-supervisor", scope: ["worker"],
    pattern: CLAUDE_LOGIN_EXPIRED, notice: true,
    sample: "claude `⏺ Login expired · Please run /login` (KDN-TODO-489에 적힌 실측 줄, tests/claude-resume-stop.test.mjs)" },
  // 한도 대기 중 Claude Code가 다시 켜져 자동 계속이 취소된 줄. 풀려도 혼자 이어가지 않아 직속 감독에게 알리기만 한다(KDN-TODO-1138, 2026-12-30 결정).
  // 감시기 자동 재개와 `--nudge` 대상이 아니라서 경보에 `--nudge` 안내를 붙이지 않는다(`resume` 없음, claudeCancelledLine).
  // 감독·슈퍼감독 화면에서는 5분 오류 점검(watch-supervisor-health.mjs)이 같은 자리 판정으로 읽는다. 낱말 검사에는 넣지 않는다(KDN-TODO-1146).
  { id: "claude-auto-continue-cancelled", kind: "끊김", action: "alert-supervisor", scope: ["worker", "supervisor"],
    pattern: CLAUDE_AUTO_CONTINUE_CANCELLED, notice: true,
    sample: "claude `∷ Automatic continue cancelled · Claude Code relaunched during the wait, so the task will not resume on its own …` (2026-12-30 실측 줄, tests/claude-resume-stop.test.mjs)" },
  { id: "sse-timeout", kind: "끊김", action: "alert-supervisor", scope: ["supervisor"],
    pattern: /idle timeout waiting for SSE/iu, sample: "없음" },
  { id: "compact-error", kind: "끊김", action: "alert-supervisor", scope: ["supervisor"],
    pattern: /Error running remote compact task/iu, sample: "없음" },
  // 입력창 구조 판정: 알림 줄 + cybersecurity 줄 + 빈 입력창(watch-security-filter.mjs, #194). codex 화면에서만 본다.
  { id: "security-filter", kind: "보안필터", action: "replace-runner", scope: ["worker"],
    detect: securityFilterNotice, sample: "tests/fixtures/security-filter-screens.json (2026-09-30 codex)" },
  // 사람 선택 창(구조 판정, choice-dialog.mjs). 낱말이 아니라 화면 맨 끝의 창 모양으로 읽는다 — 문구를 인용한 우편·카드, 코드 인용,
  // 일하는 화면, 고른 뒤 입력창이 다시 나온 화면은 아니다. 판정·경보는 watch-choice-dialog.mjs가 모든 역할 화면(작업자·검수자·감독)에 돌리고,
  // 잡힌 역할은 정체·멈춤·감시AI 경로로 다시 알리지 않는다. 한도 선택 메뉴(claude-limit-menu.mjs)와 폴더 신뢰 창은 여기서 집지 않는다.
  // 계정 창은 처음 본 주기에 바로 다룬다(live): `Copy to <지금 계정> and continue` 자동 선택을 세대당 1회 시도하고, 안 됐으면 직속 감독과
  // 사용자에게 알린다(슈퍼감독·비서는 계정 창만 다루고 사용자 묶음만 낸다).
  // 그 밖의 선택 창은 같은 창이 2주기 이어질 때만 직속 감독에게 알린다(사람이 잠깐 연 목록과 구분, 키는 보내지 않는다).
  { id: "claude-account-switch", kind: "선택창", action: "auto-select", scope: ["worker", "supervisor"], live: true,
    detect: accountSwitchDialog,
    sample: "claude `This session belongs to another account` (tests/fixtures/choice-dialog-screens.mjs: 2026-12-01 실측 2장, Claude Code 2.1.333 실행 파일의 계정 창 코드)" },
  { id: "choice-dialog", kind: "선택창", action: "alert-supervisor", scope: ["worker", "supervisor"],
    detect: genericChoiceDialog,
    sample: "claude 바닥 줄 `Enter to confirm · Esc to exit`·`Not answered yet · ↓ after a second`(계정 창 실측 2장의 바닥 줄, 2.1.333 실행 파일). devin·omo·omp 바닥 줄은 없음(로티 rules.rs 참고)" },
];

// 설명 AI(explain-diag.mjs)의 '모델 과부하' 낱말 모양. STOP_PHRASES에 넣지 않는다 — 넣으면 감시 경보가 새로 생기고,
// `capacity`는 일반 문장에도 흔한 낱말이다. 감시 판정(WORKER_SIGNATURES·SUPERVISOR_ERROR_PATTERN 등)에는 쓰이지 않는다.
// 감시가 읽는 것은 위 목록의 두 문장 전체(`model-capacity`)뿐이다.
export const OVERLOAD_PATTERN = /overloaded|capacity/u;

const withPattern = (scope) => STOP_PHRASES.filter((p) => p.pattern && p.scope.includes(scope));
const sourceOf = (entries) => entries.map(({ pattern }) => pattern.source).join("|");

// 작업자 화면의 끊김·한도·설정·인증 줄 낱말 판정. 첫 번째로 맞는 항목의 종류가 줄의 종류다.
export const WORKER_PHRASES = withPattern("worker");
// 줄 하나씩 읽는 낱말(현재 오류 덩어리의 각 줄, 일하는 중 거부용 넓은 검사). 용량 초과 문장은 여기 없다: 덩어리 전체를 이어 붙여
// 따로 읽고(capacityStopLine), 넓은 검사에는 넣지 않는다 — 넣으면 문장이 화면 아래에 보이는 동안 시계가 도는 정상 작업이
// '일하는 중 아님'이 되어 정체 판정 AI가 불린다(2026-11-19 검수).
// 알림 줄 자리에서만 읽는 항목(`notice`: claude 멈춤 줄 넷, currentStopPhrases)도 여기 없다: 일하는 중 거부에 넣으면 화면 아래에 보이는 동안
// 정상 작업이 정체 경로로 새고, 오류 덩어리 낱말 판정에 넣으면 다른 덩어리가 인용한 문장까지 읽는다.
export const WORKER_SIGNATURES = new RegExp(sourceOf(WORKER_PHRASES.filter((p) => p.id !== "model-capacity" && !p.notice)), "giu");
// 감독 5분 오류 낱말 검사에는 usage-limit을 섞지 않는다: 감독이 하위 작업자 한도 경보 우편이나 인용 문구를 화면에 띄웠을 때
// SupervisorHealth가 5분 오류로 오탐하지 않게 하기 위함이다. 감독 한도는 화면 끝 구조 판정(currentUsageLimit)으로만 잡는다.
// 알림 줄 자리에서만 읽는 항목(`notice`)도 같은 까닭으로 뺀다.
export const SUPERVISOR_ERROR_PATTERN = new RegExp(
  sourceOf(withPattern("supervisor").filter((p) => p.id !== "usage-limit" && !p.notice)),
  "iu"
);

const SLEEP_SIGNATURE = new RegExp(STOP_PHRASES.find((p) => p.id === "sleep-interrupted").pattern.source, "giu");
const USAGE_SIGNATURE = new RegExp(USAGE_LIMIT_LINE.source, "giu");
// 실측 Claude 한도 줄 꼴: `⎿  You've hit your session limit · resets 12:40pm (Asia/Seoul)`, `… Fable limit · resets Nov 17 at 4pm (Asia/Seoul)`.
// 머리표는 예전 기호 또는 첫 칸의 알림 머리표(NOTICE_HEAD)다. 좁은 창에서 접힌 줄은 이어 붙여(joinNoticeRows) 같은 식으로 본다.
const LEAD = `^(?:(?:[⏺⎿●✗⚠]|${NOTICE_HEAD})\\s+)?`;
const HIT_LIMIT = `${LEAD}You${APOSTROPHE}ve\\s+hit\\s+your\\s+(?:[\\w-]+\\s+){0,2}limit`;
const CLAUDE_LIMIT_SHAPE = new RegExp(`${HIT_LIMIT}\\s+${DOT}\\s+resets\\s+(?=\\S)[^·()]{1,40}?(?:\\s+\\([\\w/+-]+\\))?\\s*$`, "u");
// 초기화 시각이 없는 맨 한도 줄은 바로 아래에 슬래시 안내 줄(`  /upgrade to increase your usage limit.`·`  /usage-credits to …`)이 붙을 때만 받는다.
// 도구 출력 안의 맨 문구(known-f5)·설명 문장(known-f7)에는 그 안내가 없다.
const CLAUDE_LIMIT_BARE = new RegExp(`${HIT_LIMIT}\\.?\\s*$`, "u");
const SLASH_HINT = /^\s+\/[\w-]+\b/u;
// 좁은 창에서 접힌 안내 줄을 이어 붙인 한 문장: `/usage-credits to finish what you’re working on.`. 아는 한도 안내 명령과 아는 문구만 받는다.
// 모양만 보면 `/help to view` / `available commands.`나 마침표 없는 안내 뒤의 다른 문장까지 건너뛴다.
const HINT_COMMAND = "/(?:upgrade|usage-credits|extra-usage)";
const HINT_SENTENCE = new RegExp(`^${HINT_COMMAND}(?:\\s+or\\s+${HINT_COMMAND})*\\s+to\\s+`
  + `(?:increase your usage limit|finish what you${APOSTROPHE}re working on|finish the task|buy more|continue now|keep using Claude Code)\\.$`, "u");
const HINT_ROWS = 8;

// 또는 바로 위(빈 줄·가로선 건너뜀)가 턴 끝 줄(`✻ Baked for 10s · done …`)이라 턴이 끝난 뒤 처음 나온 시스템 줄일 때.
// 요약 배너(`⏺ Usage limit reached · continuing automatically at …`)는 한도 줄이 아니라 안내다. claudeLimitLine이 입력창 바로 위의 이 배너를 고르면
// (배너가 상세 줄보다 아래인 순서 — 2026-11-18 실제 화면), 배너 바로 위(빈 줄·가로선과 상세 줄에 붙은 `/` 안내 줄만 건너뜀)의 실측 꼴 상세 줄(`⎿ You've hit your Fable limit · resets …`)을
// 한도 줄로 쓴다(복귀 시각이 같을 때만 — 아래). 상세 줄이 없거나 실측 꼴이 아니거나 시각이 다르면 배너 그대로 돌려줘 예전과 같이 한도로 올리지 않는다(배너만 있는 화면은 정체 경로).
const CLAUDE_BANNER = new RegExp(`${LEAD}Usage\\s+limit\\s+reached\\b`, "u");
const LEAD_SYMBOL = new RegExp(LEAD, "u");
const clockKey = (clock, meridiem) => `${clock}${meridiem}`.toLowerCase();
const CLOCK_TIME = /\b(\d{1,2}(?::\d{2})?)\s*([ap]m)\b/giu;
const CONTINUING_AT = /(?:continuing|set\s+to\s+continue)\s+automatically\s+at\s+(\d{1,2}(?::\d{2})?)\s*([ap]m)\b/giu;
// 문자열 안 마지막 시각(`Nov 17 at 4pm` → `4pm`). 날짜 부분은 비교하지 않는다.
const lastClockTime = (text) => { let last = null; for (const m of text.matchAll(CLOCK_TIME)) last = clockKey(m[1], m[2]); return last; };
// lines[last]에서 끝나는 알림 줄: 그 줄 그대로이거나, 접혔으면 위쪽 머리표 줄부터 이어 붙인 한 줄({line, at}).
// 들여쓴 새 머리표 줄은 인용이라 읽지 않는다.
function noticeEndingAt(lines, last) {
  const whole = (at, line) => (INDENTED_NOTICE.test(lines[at]) ? { line: "", at } : { line, at });
  for (let at = last; at >= 0 && last - at < 9 && !RULE_OR_BLANK.test(lines[at]); at--) {
    const joined = at < last && joinNoticeRows(lines, at);
    if (joined) return joined.end === last ? whole(at, joined.line) : whole(last, lines[last].trim());
  }
  return last >= 0 ? whole(last, lines[last].trim()) : { line: "", at: last };
}
// lines[last]에서 끝나는 `/` 안내 줄들(한 줄이거나, 접힌 줄을 이으면 안내 한 문장)을 건너뛴 바로 위 줄 번호. 안내가 아니면 last 그대로.
function aboveSlashHints(lines, last) {
  let at = last;
  while (at >= 0) {
    let top = at;
    while (top > 0 && at - top < HINT_ROWS - 1 && /^\s+\S/u.test(lines[top]) && !SLASH_HINT.test(lines[top])) top--;
    if (!SLASH_HINT.test(lines[top])) break;
    if (top < at && !HINT_SENTENCE.test(lines.slice(top, at + 1).map((row) => row.trim()).join(" "))) break;
    at = top - 1;
  }
  return at;
}
const INDENTED_NOTICE = new RegExp(`^\\s+${NOTICE_HEAD}\\s`, "u");
function claudeLimitDetail(screen, found) {
  if (!CLAUDE_BANNER.test(found.line)) return found;
  const lines = screen.split("\n");
  let above = found.at - 1, detail;
  for (;;) {
    while (above >= 0 && RULE_OR_BLANK.test(lines[above])) above--;
    detail = noticeEndingAt(lines, above);
    if (above < 0 || !CLAUDE_BANNER.test(detail.line)) break;
    above = detail.at - 1;
  }
  // 상세 줄 바로 아래에 붙은 `/` 안내 줄(`     /usage-credits to …`, 여러 줄·접힌 줄 가능)만 건너뛴다. 안내 줄 위가 빈 줄·배너·다른 글이면 읽지 않는다.
  const hint = above;
  above = aboveSlashHints(lines, above);
  if (above < hint) detail = noticeEndingAt(lines, above);
  const { line } = detail;
  if (!CLAUDE_LIMIT_SHAPE.test(line)) return found;
  // 짝짓기 조건: 상세 줄의 복귀 시각(`resets 11pm`)이 배너 줄과 그 아래 화면(자동 계속 안내 포함)의 `continuing|set to continue automatically at 11pm`과 같을 때만.
  // 응답·도구 출력에 인용된 옛 상세 줄(다른 시각)이 무관한 배너와 짝지어 오탐을 만들지 않게 한다. 비교할 시각이 없거나 다르면 짝짓지 않는다.
  // 괄호 안은 시간대라 시각으로 읽지 않는다(`resets 11pm (UTC-4pm)`은 11pm이다).
  const detailTime = lastClockTime((line.split(/\bresets\s+/iu)[1] ?? "").replace(/\([^()]*\)/gu, " "));
  if (!detailTime) return found;
  const resumes = new Set([...lines.slice(found.at).join("\n").matchAll(CONTINUING_AT)].map((m) => clockKey(m[1], m[2])));
  return resumes.has(detailTime) ? { line, head: line.replace(LEAD_SYMBOL, ""), at: detail.at } : found;
}

// 실측 꼴이면 그 한도 줄(접혔으면 이어 붙인 줄)을, 아니면 null을 준다.
function claudeLimitShape(screen, found) {
  if (CLAUDE_LIMIT_SHAPE.test(found.line)) return found;
  const lines = screen.split("\n");
  const joined = joinNoticeRows(lines, found.at);
  if (joined && CLAUDE_LIMIT_SHAPE.test(joined.line)) return { line: joined.line, head: joined.line.replace(LEAD_SYMBOL, ""), at: found.at };
  if (!CLAUDE_LIMIT_BARE.test(found.line)) return null;
  if (SLASH_HINT.test(lines[found.at + 1] ?? "")) return found;
  let above = found.at - 1;
  while (above >= 0 && RULE_OR_BLANK.test(lines[above])) above--;
  return above >= 0 && TURN_DONE.test(lines[above]) ? found : null;
}

// 입력 한 번이면 이어가는 멈춤 줄(`resume`)이면 경보에 붙일 안내 한 줄. 아니면 null. 이 함수는 사람이 실행할 명령만 알린다
// (자동 계속 멈춤 줄의 1회 자동 재개는 watch-auto-continue-resume.mjs가 따로 한다 — 이 경보는 그것이 안 됐을 때 난다).
export function resumeHint(line, role) {
  const phrase = phraseOfLine(line);
  return phrase?.resume ? `입력 한 번 보내면 이어감: kadan claude refresh --nudge --role ${role}` : null;
}

const RESET_IN_TAIL = /\bResets\s+in\s+([^\n]+?)\s*$/iu;
const RESET_IN_PARTS = /^(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+)s)?\.?$/iu;
const MAX_RESET_IN_MS = 365 * 24 * 60 * 60_000;

// agy 한도 줄의 `Resets in 1h15m59s.` 같은 상대 남은 시간을 밀리초로 읽는다.
// `Resets in` 뒤 값 전체가 `\d+h`·`\d+m`·`\d+s` 조합(+ 선택적 끝 마침표)일 때만 받고, 그 밖(`20m:garbage.`·`1d.` 등)·0 이하는 null.
export function parseResetInMs(line) {
  const raw = RESET_IN_TAIL.exec(String(line ?? ""))?.[1];
  if (!raw) return null;
  const hit = RESET_IN_PARTS.exec(raw);
  if (!hit || !hit.slice(1).some(Boolean)) return null;
  const seconds = Number(hit[1] ?? 0) * 3_600 + Number(hit[2] ?? 0) * 60 + Number(hit[3] ?? 0);
  const ms = seconds * 1_000;
  return Number.isFinite(ms) && ms > 0 && ms <= MAX_RESET_IN_MS ? ms : null;
}

export const phraseKinds = () => [...new Set(WORKER_PHRASES.map(({ kind }) => kind))];
export const phraseByKind = (kind) => STOP_PHRASES.find((p) => p.kind === kind);
export const phraseAction = (kind) => phraseByKind(kind)?.action ?? null;

export function phraseOfLine(line) {
  const text = String(line ?? "");
  return WORKER_PHRASES.find(({ pattern }) => pattern.test(text)) ?? null;
}

// ---- 현재 오류 덩어리 (PR #200 수정 1라운드: 인용·예제·회복된 줄·입력 에코·도구 줄을 오류로 읽지 않는다) ----
// 오류로 읽는 덩어리 = 화면의 '마지막 입력창'(빈 입력창) 바로 위에 붙은, 오류 머리줄로 시작하는 덩어리다.
//  - 머리줄: 오류 표시(■ ✕ × ⓘ)로 시작하는 줄, 또는 상태 줄 모양의 재연결 `• Reconnecting... [n/m] (… esc to interrupt)`
//  - 덩어리 = 머리줄 + 바로 이어진 들여쓴 줄들(`  └ …`). 빈 줄이나 새 `•` 줄에서 끝난다.
//  - 덩어리와 입력창 사이에는 빈 줄(가로선 포함)만 있고, 입력창 아래에는 바닥글 몇 줄만 온다. 그 아래에 일하는 표시가 있을 수 없다.
//  - 코드 울타리 안이면 아니다. 입력창에 쓰는 중인 글(`› …`)이 마지막이면 아니다.
// 첫 관찰 주기에도 바로 경보한다(#194 보안필터와 같은 방식).
const ERROR_HEAD = /^[■✕×ⓘ]/u;
const RECONNECT_HEAD = /^•\s*Reconnecting\.\.\.(?:\s+\d+\/\d+)?(?:\s*\([^)]*\))?\s*$/iu; // 줄 전체가 상태 줄 모양일 때만(설명 문장 안의 낱말은 아님)
const CLAUDE_ERROR_HEAD = new RegExp(`^[${CLAUDE_RESPONSE_HEADS}]\\s+API Error:`, "u"); // Claude 응답 오류 줄. 응답 머리표(⏺·●)로 시작하지만 이 모양만 오류 머리줄로 본다
const TURN_DONE = /^✻\s+\S+\s+for\s+\d/u; // Claude 턴 끝 줄(`✻ Baked for 8m 22s · done 6:12 PM`)
const FENCE = /^\s*(```|~~~)/u;
const EMPTY_COMPOSER = /^\s*(?:›\s*(?:Ask Codex to do anything)?|[❯>])\s*$/u;
const ANY_COMPOSER = /^\s*[›❯]/u;
const RULE_OR_BLANK = /^[\s─━—-]*$/u;
const FOOTER_LINES = 5;
// 감시기가 역할 창에 넣은 미확인 우편 안내(watch-notice-format.mjs unreadMailMessage)는 오류 줄이 아니다. 입력창 바로 위에 이 블록이 있으면
// 건너뛰고 그 위의 현재 오류 줄을 본다. 블록은 `[감시sh] 미확인 우편 N건` 머리줄에서 `…별개입니다.` 끝줄까지다(창 너비로 줄이 접혀도 끝줄은 `별개입니다.`로 끝난다,
// 입력으로 되울린 `› ` 머리 허용). 우편 미리보기 안의 문장은 블록 안이라 오류로 읽지 않는다. 끝줄을 못 찾으면 건너뛰지 않는다(예전 판정 그대로).
const MAIL_NOTICE_HEAD = /^\s*(?:[›❯]\s*)?\[감시sh\]\s*미확인 우편 \d+건/u;
const MAIL_NOTICE_TAIL = /별개입니다\.?\s*$/u;
const MAIL_NOTICE_MAX_LINES = 60;
const MAIL_NOTICE_STACK = 3;

// lines[end]가 안내 블록의 끝줄이면 그 블록의 머리줄 번호, 아니면 -1.
function mailNoticeStart(lines, end) {
  if (!MAIL_NOTICE_TAIL.test(lines[end] ?? "")) return -1;
  for (let at = end; at >= 0 && end - at <= MAIL_NOTICE_MAX_LINES; at--) if (MAIL_NOTICE_HEAD.test(lines[at])) return at;
  return -1;
}

// 줄 키: 시계·횟수 숫자만 바뀌는 줄이 주기마다 새 줄로 보이지 않게 숫자를 지운 모양으로 센다.
export const lineKey = (match, line) => `${String(match).toLowerCase()}|${line.trim().replace(/\d+/gu, "#")}`;

function trimmedLines(screen) {
  if (typeof screen !== "string") return [];
  const lines = screen.split("\n");
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  return lines;
}

// 각 줄이 코드 울타리 안인지 함께 돌려준다(울타리 줄 자신도 안으로 본다). 여닫는 규칙은 한도 줄 판독과 같다(fenceTracker).
export function linesWithFence(screen) {
  const lines = trimmedLines(screen);
  const track = fenceTracker(lines);
  return lines.map((line, at) => {
    const open = track(at) !== null;
    return { line, inFence: open || FENCE.test(line) };
  });
}

// claudeHead: Claude 화면의 `⏺ API Error:` 머리줄과 턴 끝 줄(`✻ …`) 건너뛰기까지 덩어리로 읽는다. 이 덩어리는 절전 중단 낱말 판정에만 쓴다
// (currentStopPhrases) — 기본값(false)은 main과 같은 판정이다. 다른 Claude API 오류를 작업자 즉시 경보로 넓히지 않는다(2026-10-22 검수 F1).
// afterResponse: 오류 머리줄 바로 위가 응답 한 줄(`• …`)이어도 덩어리로 읽는다(콜론으로 끝나는 소개 문장은 여전히 제외). 사용 한도 줄 판정에만 쓴다
// (currentStopPhrases) — 기본값(false)은 main과 같은 판정이라 다른 낱말의 판정 범위는 그대로다.
// wrappedRows: 좁은 창에서 tmux가 접은 줄은 들여쓰기 없이(낱말 중간에서도) 이어진다. 덩어리 끝에서 위로, 빈 줄 없이 붙은 줄
// wrappedRows개 안에서 가장 가까운 오류 표시 줄을 머리줄로 삼는다. 용량 초과 문장 판정에만 쓴다(capacityStopLine) —
// 기본값(0)은 main과 같은 판정이다. 나머지 조건(빈 입력창·바닥글·코드 울타리·위쪽 소개 문단)은 그대로 적용되고,
// 위쪽 소개 문단은 바로 위 한 줄이 아니라 접힌 줄을 거슬러 올라간 논리 줄로 본다(responseParagraphAt). 다만 바로 위가 줄 맨 앞 `• …` 한 줄이고
// 머리줄이 첫 칸 `■`면 응답이 있어도 읽는다(KDN-TODO-479, 2026-12-31 감독 결정): codex 응답의 이어지는 줄은 두 칸 들여 써서 첫 칸 `■`는 진짜 오류 줄이다.
// 문장이 고정된 용량 초과라서 가능한 예외다. 429 같은 가변 문구는 글자만으로 인용과 가를 수 없어 넣지 않는다.
export function currentErrorBlock(screen, { claudeHead = false, afterResponse = false, wrappedRows = 0 } = {}) {
  // tmux는 floor.read에서 추천 문구를 뺀 판정용 화면을 준다. 표시용 readView를 넣지 않는다.
  const rows = linesWithFence(screen);
  const lines = rows.map((r) => r.line);
  const composer = lines.findLastIndex((line) => ANY_COMPOSER.test(line));
  if (composer < 0 || !EMPTY_COMPOSER.test(lines[composer])) return null;
  const footer = lines.slice(composer + 1).filter((line) => !RULE_OR_BLANK.test(line));
  if (footer.length > FOOTER_LINES || footer.some((line) => ANY_COMPOSER.test(line) || FENCE.test(line) || /^\s*[•⏺]\s/u.test(line))) return null;
  let end = composer - 1;
  while (end >= 0 && RULE_OR_BLANK.test(lines[end])) end--;
  if (end < 0) return null;
  for (let n = 0; n < MAIL_NOTICE_STACK; n++) {
    const notice = mailNoticeStart(lines, end);
    if (notice < 0) break;
    end = notice - 1;
    while (end >= 0 && RULE_OR_BLANK.test(lines[end])) end--;
    if (end < 0) return null;
  }
  const headOf = (from) => { let at = from; while (at > 0 && /^\s+\S/u.test(lines[at])) at--; return at; };
  let head = headOf(end);
  if (wrappedRows > 0) {
    head = end;
    while (head > 0 && end - head < wrappedRows - 1 && !ERROR_HEAD.test(lines[head]) && !RULE_OR_BLANK.test(lines[head - 1])) head--;
  }
  // Claude는 오류 줄과 입력창 사이에 턴 끝 줄이 낀다. 그 줄을 건너뛴 위가 `⏺ API Error:` 머리줄일 때만 덩어리로 읽는다(다른 머리줄 판정은 그대로).
  if (claudeHead && TURN_DONE.test(lines[end])) {
    let above = end - 1;
    while (above >= 0 && RULE_OR_BLANK.test(lines[above])) above--;
    if (above >= 0 && CLAUDE_ERROR_HEAD.test(lines[headOf(above)])) { end = above; head = headOf(above); }
  }
  if (!(ERROR_HEAD.test(lines[head]) || RECONNECT_HEAD.test(lines[head]) || claudeHead && CLAUDE_ERROR_HEAD.test(lines[head]))) return null;
  if (rows.slice(head, end + 1).some((r) => r.inFence)) return null;
  // 위쪽 소개 문단 제외(#194 보안필터와 같은 규칙): 오류 표시 머리줄 바로 위(빈 줄·장식 줄을 건너)가 응답 머리표 문단이거나 콜론으로 끝나는
  // 소개 문장이면 설명·예시이지 현재 오류가 아니다. 애매하면 즉시 경보 대신 정체 경로로 간다. 상태 줄 모양의 재연결 머리줄에는 적용하지 않는다.
  if (ERROR_HEAD.test(lines[head]) || CLAUDE_ERROR_HEAD.test(lines[head])) {
    let above = head - 1;
    while (above >= 0 && RULE_OR_BLANK.test(lines[above])) above--; // 빈 줄·가로선 등 장식 줄은 몇 개든 건너뛴다
    const intro = above >= 0 ? lines[above] : "";
    // 접힌 줄을 이어 붙여 읽을 때(wrappedRows)는 위쪽도 같은 기준으로 논리 줄을 본다: 좁은 창에서는 응답 줄의 끝 조각만
    // 바로 위 줄에 남고 머리표(`•`)는 그 위 줄에 있다. 한 줄만 보면 접힌 응답의 인용이 현재 오류로 읽힌다(2026-11-19 재검수 2).
    const oneLineAbove = lines[head].startsWith("■") && /^•\s/u.test(intro);
    const response = wrappedRows > 0 ? !oneLineAbove && responseParagraphAt(lines, above) : (CLAUDE_ERROR_HEAD.test(lines[head]) ? RESPONSE_INTRO : RESPONSE_HEAD).test(intro);
    if ((!afterResponse && response) || /[:：]\s*$/u.test(intro)) return null;
  }
  return { head: lines[head], lines: lines.slice(head, end + 1) };
}

// lines[at]이 응답 문단의 줄인가: 빈 줄 없이 이어진 줄을 거슬러 올라가 가장 가까운 머리표 줄을 찾는다(접힌 오류 줄을 이어 붙이는 것과
// 같은 기준 — 빈 줄에서 끊는다). 응답 머리표(`• …`·`⏺ …`)에 닿으면 응답 문단이다. 그 전에 도구 출력 표시(`│ └ ⎿`)·오류 표시·입력창
// 줄에 닿으면 응답이 아니다: `• Ran …` 아래의 도구 출력은 응답 문단이 아니라서, 그 아래의 오류는 지금처럼 현재 오류로 읽는다.
// 3칸 이상 들여쓴 줄도 응답이 아니다: 접힌 줄 조각은 줄 맨 앞(또는 잘린 자리의 공백 하나)에서 시작하고 화면이 나눈 응답의 이어지는
// 줄은 2칸 들여쓰기다. 그보다 깊은 줄은 표시 없는 출력(`• Edited …` 아래의 바뀐 줄, `└` 아래의 출력)이다.
const RESPONSE_HEAD = /^\s*[•⏺]\s/u;
// Claude 오류 줄 바로 위의 소개 응답은 리눅스 머리표(●)로도 본다. 다른 실행기의 오류 줄은 그대로다(agy 도구 줄이 ●를 쓴다).
const RESPONSE_INTRO = new RegExp(`^\\s*[${RESPONSE_HEADS}]\\s`, "u");
const OTHER_LINE_HEAD = /^\s*[│└⎿■✕×ⓘ›❯]|^\s{3,}\S/u;
function responseParagraphAt(lines, at) {
  for (; at >= 0 && !RULE_OR_BLANK.test(lines[at]); at--) {
    if (RESPONSE_HEAD.test(lines[at])) return true;
    if (OTHER_LINE_HEAD.test(lines[at])) return false;
  }
  return false;
}

// 용량 초과: 현재 오류 덩어리 전체가 두 문장 `Selected model is at capacity. Please try a different model.`일 때만 그 한 줄을 돌려준다.
// 창이 문장(62칸)보다 좁으면 tmux가 줄을 접고 접힌 자리의 끝 공백은 화면 읽기에서 사라진다. 그래서 덩어리의 줄을 이어 붙이고
// 공백을 모두 지운 모양으로 앞뒤 끝까지 대조한다(2026-11-19 재검수: 55·45칸 창에서 사고 문구를 놓쳤다). 덩어리에 다른 말이
// 한 글자라도 더 있으면(인용·접두어·뒤에 붙은 말·딸린 줄) 아니다. 돌려주는 줄은 창 너비와 무관하게 같은 한 줄이다(경보 id가 같다).
const CAPACITY_SENTENCE = "Selected model is at capacity. Please try a different model.";
const squeeze = (text) => text.replace(/\s+/gu, "").toLowerCase();
const CAPACITY_SQUEEZED = squeeze(CAPACITY_SENTENCE);
const CAPACITY_WRAPPED_ROWS = 6; // 12칸 창까지. 그보다 좁으면 입력창 줄도 접혀 현재 오류 덩어리로 읽지 못한다
function capacityStopLine(screen) {
  const block = currentErrorBlock(screen, { wrappedRows: CAPACITY_WRAPPED_ROWS });
  const joined = squeeze((block?.lines ?? []).join(""));
  return /^[■✕×]/u.test(joined) && joined.slice(1) === CAPACITY_SQUEEZED ? `${joined[0]} ${CAPACITY_SENTENCE}` : null;
}

const AGY_RULE = /^─{10,}\s*$/u;
const AGY_EMPTY_PROMPT = /^\s*>\s*$/u;
// 한도 줄은 한 줄이다: 줄 맨 앞 `⚠ Individual quota reached.`로 시작하고 같은 줄이 `Resets in <값>`으로 끝난다.
// 값 형식이 이상하면(`20m:garbage.`·`1d.`) 경보는 내고 시각만 뺀다(parseResetInMs). 끝이 `Resets in …`이 아니면 한도 아님.
const AGY_QUOTA_LINE = /^⚠\s+Individual quota reached\.(?:\s.*)?\sResets\s+in\s+\S.*$/iu;
const AGY_ERROR_ID = /^Error ID:\s*[0-9a-zA-Z-]+\s*$/u;
const AGY_SKIPPABLE = (line) => line.trim() === "" || AGY_RULE.test(line);

// agy 한도 화면(고정 규칙, 2026-11-24 실측 꼴만): 입력 상자(가로줄 / 빈 `>` / 가로줄) 위로 올라가며
// 빈 줄·가로줄·미확인 우편 안내 블록·`Error ID: <영숫자·하이픈>` 한 줄만 건너뛰고, 처음 만난 그 밖의 줄이 한도 줄일 때만 그 줄을 돌려준다.
// 사이에 다른 줄이 하나라도 있으면(새 출력·접힌 줄·회전 표시 등) null이고, 줄 접힘·여러 줄 합치기는 지원하지 않는다(정체 경로로 간다).
// 입력 중인 글, 일하는 중(`esc to cancel`), 인용(들여쓰기·콜론 소개·코드 울타리·우편 안내 안)도 null.
export function agyQuotaLine(screen) {
  const rows = linesWithFence(screen);
  const lines = rows.map((r) => r.line);
  const bottom = lines.findLastIndex((line) => AGY_RULE.test(line));
  if (bottom < 2 || !AGY_EMPTY_PROMPT.test(lines[bottom - 1]) || !AGY_RULE.test(lines[bottom - 2])) return null;
  if (rows[bottom - 2].inFence) return null;
  // agy 바닥글은 입력칸 아래 상태 줄 1줄까지만이고, 빈 입력칸의 상태 줄은 `? for shortcuts`로 시작한다(senior-agy-screen.mjs와 같은 규칙).
  // 그 뒤 새 출력(`● Ran …` 등)이 있거나 상태 줄 자리에 다른 글(일하는 중 `esc to cancel` 포함)이 있으면 한도 아님.
  const footer = lines.slice(bottom + 1).filter((line) => !RULE_OR_BLANK.test(line));
  if (footer.length > 1 || (footer.length === 1 && !/^\s*\? for shortcuts\b/iu.test(footer[0]))) return null;
  let at = bottom - 3;
  for (let notices = 0, errorIds = 0; at >= 0; at--) {
    if (AGY_SKIPPABLE(lines[at])) continue;
    const notice = mailNoticeStart(lines, at);
    if (notice >= 0 && notices++ < MAIL_NOTICE_STACK) { at = notice; continue; }
    if (AGY_ERROR_ID.test(lines[at]) && errorIds++ === 0) continue;
    break;
  }
  if (at < 0 || rows[at].inFence || !AGY_QUOTA_LINE.test(lines[at])) return null;
  let above = at - 1;
  while (above >= 0 && RULE_OR_BLANK.test(lines[above])) above--;
  if (above >= 0 && /[:：]\s*$/u.test(lines[above])) return null;
  return lines[at].trim();
}

// 크레딧으로 계속 돈다는 경고(`■ Rate limit warning: weekly usage 100%, continuing with credits`)는 멈춤이 아니다(KDN-TODO-033). 덩어리 전체가
// 이 경고 한 문장이고 `, continuing with … credits`로 끝날 때만 `rate limit` 낱말을 뺀다. 다른 말이 하나라도 더 있거나 실제 한도 낱말이 섞이면 그대로 알린다.
const CREDIT_WARNING = /^[■✕×ⓘ]ratelimitwarning:(?!.*(?:429|toomanyrequests|exceeded)).*[,;.]continuing(?:with|on|using)\w*credits\.?$/u;
const continuesOnCredits = (block) => CREDIT_WARNING.test(squeeze((block?.lines ?? []).join("")));

// 현재 오류 덩어리 안의 목록 낱말: Map(줄 키 → 줄). 덩어리가 아니면 빈 Map.
export function currentStopPhrases(screen) {
  const found = new Map();
  const collect = (block, signatures) => {
    const warning = continuesOnCredits(block);
    for (const line of block?.lines ?? []) {
      signatures.lastIndex = 0;
      for (const match of line.matchAll(signatures)) if (!(warning && /^rate limit$/iu.test(match[0]))) found.set(lineKey(match[0], line), line.trim());
    }
  };
  collect(currentErrorBlock(screen), WORKER_SIGNATURES);
  const capacity = capacityStopLine(screen);
  if (capacity) found.set(lineKey(capacity, capacity), capacity);
  // Claude `⏺ API Error:` 덩어리는 절전 중단 낱말만 읽는다(다른 낱말의 판정 범위는 main 그대로).
  collect(currentErrorBlock(screen, { claudeHead: true }), SLEEP_SIGNATURE);
  // 사용 한도 줄(codex `■ …`)은 바로 위가 응답 한 줄(`• …`)이어도 읽는다. 문구가 줄 맨 앞이고 `■` 오류 줄이라야 하며 콜론 소개 문장 아래는 여전히 제외다.
  collect(currentErrorBlock(screen, { afterResponse: true }), USAGE_SIGNATURE);
  // Claude 한도 줄은 `■` 머리줄 덩어리가 아니라 응답 문맥의 맨 줄이다. 빈 입력창 바로 위에 붙은 줄만 읽는 기존 판정(claudeLimitLine)을 쓰되,
  // 이 경보 경로에서는 실측 줄 꼴(`… limit · resets <시각> [(지역)]`이 줄 끝까지, 또는 맨 줄 + 바로 아래 슬래시 안내 줄)만 받는다 —
  // 도구 출력·응답 안의 맨 문구와 설명 문장은 한도로 올리지 않는다.
  const picked = claudeLimitLine(screen, { alert: true });
  // 멈춤 줄 둘(자동 계속 멈춤·로그인 시간 초과)도 같은 자리(빈 입력창 바로 위 응답 줄)에서 읽는다. 위에 한도 배너가 있어도 새 줄이 이긴다.
  const isResume = Boolean(picked && phraseOfLine(picked.line)?.resume);
  if (isResume) found.set(lineKey(picked.head.slice(0, 40), picked.line), picked.line);
  const claude = !isResume && picked && claudeLimitShape(screen, claudeLimitDetail(screen, picked));
  let claudeMatched = false;
  if (claude && phraseOfLine(claude.line)?.id === "usage-limit") {
    found.set(lineKey(claude.head.slice(0, 40), claude.line), claude.line);
    claudeMatched = true;
  }
  // 로그인 만료 줄은 로그인 시간 초과처럼 입력창에 가장 가까운 새 줄이라 아래 한도 바닥글보다 먼저다.
  const expired = isResume || claudeMatched ? null : claudeLoginExpiredLine(screen);
  if (expired) found.set(lineKey(expired.head.slice(0, 40), expired.line), expired.line);
  if (!isResume && !claudeMatched && !expired) {
    const footerLimit = claudeLimitFooter(screen);
    // 활성 한도 바닥글이 보이면 지금의 멈춤은 한도다. 그 위에 남은 취소 줄은 따로 알리지 않는다.
    const cancelled = footerLimit ? null : claudeCancelledLine(screen);
    if (footerLimit) found.set(lineKey("usage limit reached", footerLimit), footerLimit);
    if (cancelled) found.set(lineKey(cancelled.head.slice(0, 40), cancelled.line), cancelled.line);
  }
  const agy = agyQuotaLine(screen);
  if (agy) found.set(lineKey("individual quota reached", agy), agy);
  return found;
}

// 화면 끝 구조 판정으로 잡힌 실제 사용 한도(usage-limit) 1건을 돌려준다(Claude·Codex·agy 공용).
// 감독·슈퍼감독 결정식 한도 경보에 쓰며, 429·끊김·인용·우편 미리보기는 잡지 않는다.
export function currentUsageLimit(screen) {
  if (typeof screen !== "string") return null;
  for (const [key, line] of currentStopPhrases(screen)) {
    if (phraseOfLine(line)?.id === "usage-limit") return { key, line };
  }
  // 로그인 만료 줄은 작업자 경보에서 바닥글보다 먼저라 위 목록에 한도가 없다. 로그인 만료는 감독 경보 대상이 아니므로,
  // 활성 한도 바닥글이 같이 보이면 여기서는 한도로 돌려준다(검수 74a82ac8-1).
  const footer = claudeLoginExpiredLine(screen) ? claudeLimitFooter(screen) : null;
  return footer ? { key: lineKey("usage limit reached", footer), line: footer } : null;
}

// 넓은 검사(일하는 중 거부 전용): 화면 아래 12줄 안에 목록 낱말이 하나라도 있으면 true. 덩어리·인용·코드 울타리 여부는 따지지 않는다.
// 즉시 경보는 만들지 않는다 — (a) 일하는 중으로 분류하지 않고 (c) 정체 경로로 보내는 데만 쓴다.
// 거부 쪽은 넓게: 잘못 걸리면 정상 인용이 정체 20분 뒤 감시AI 호출 하나로 가고, 잘못 통과시키면 429를 되풀이하며 멈춘 화면이 영원히 일하는 중으로 묻힌다.
export function anyStopWordInBottom(screen, count = 12) {
  const lines = trimmedLines(screen).slice(-count);
  return lines.some((line) => { WORKER_SIGNATURES.lastIndex = 0; return WORKER_SIGNATURES.test(line); });
}
