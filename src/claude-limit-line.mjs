// Why: Claude 화면의 한도 줄 판정을 claude-refresh(미리보기·재시작)와 감시 낱말표(watch-stop-phrases)가 같이 쓴다.
// claude-refresh가 감시 쪽 모듈을 거쳐 낱말표를 다시 부르는 순환 참조를 피하려고 순수 화면 판정만 이 파일로 옮겼다(내용 변경 없음).
import { claudeLimitMenu } from "./claude-limit-menu.mjs";
import { CLAUDE_RESPONSE_HEADS } from "./done-marker.mjs";

// 한도 줄은 '줄 맨 앞'이 아래 머리말로 시작할 때만 본다. 문장 중간에 문구가 든 줄은 설명·인용이라 버린다.
// 출처: Claude Code 2.1.309 프로그램(~/.local/share/claude/versions/2.1.309)의 한도 오류 판별 목록 `i4r`
// (`["You've hit your","You've reached your",…]`를 `startsWith`로 비교). 이름 목록은 가져오지 않는다.
// `Usage limit reached`는 같은 프로그램의 목표 상태 줄(`Usage limit reached · continuing …`) 머리말이다.
// 실제 한도 화면은 2.1.308 이미지 전사 1장(`●`/`⏺` 변형)만 확인했다. 다른 버전·한도 종류의 기호는 미확인이라 아래 기호 5개를 선택적으로 걷어 낸다.
// 아포스트로피는 모양이 달라도 받고(`APOSTROPHE`) 대소문자는 원문 그대로 본다. 감시기 STOP_PHRASES에는 붙이지 않는다(이번 범위 밖).
export const APOSTROPHE = "['’‘ʼ＇`´]";
export const CLAUDE_LIMIT_HEADS = [new RegExp(`^You${APOSTROPHE}ve\\s+hit\\s+your(?:\\s|$)`, "u"),
  new RegExp(`^You${APOSTROPHE}ve\\s+reached\\s+your(?:\\s|$)`, "u"), /^Usage\s+limit\s+reached/u];

// 알림 줄의 머리표(KDN-TODO-1131). Claude Code 2.1.357~358이 알림 줄만 `⏺`에서 `∷`로 바꾸자 멈춤 줄을 모두 놓쳤다.
// 그래서 기호 목록이 아니라 모양으로 본다: 줄 첫 칸의 글자·숫자가 아닌 기호 하나 + 빈칸 + 아는 문구.
// - 아는 문구가 바로 뒤에 올 때만 쓴다. 응답·완료 표시(`CLAUDE_RESPONSE_HEADS`)와 선택 창 판독에는 쓰지 않는다.
// - 첫 칸에서만 받는다. 들여쓴 줄은 우편 미리보기·인용일 수 있다(한도 줄에서 예전부터 받던 기호의 들여쓰기 허용은 그대로다).
// - 뜻이 정해진 기호는 뺀다: ASCII 전부, 응답 `⏺●`, 도구 출력 `⎿`, 오류·경고 `■✕✖×✗⚠ⓘℹ`, 목록 점, 고르는 칸·체크 표시, 회전 표시(별표 꼴),
//   화살표(되돌이 `↺↻`는 받는다), 표·인용 막대(선·블록 그림), 줄임표, 한중일 문장 부호·전각 글자.
// - 글꼴 전용 자리와 Node가 아직 모르는 새 유니코드 자리도 받는다. 뒤에 그림·글자 모양 선택자가 붙어도 된다.
const FIXED_MEANING = "\\x00-\\x7F⏺●⎿■✕✖×✗⚠ⓘℹ·•‣‥…‧∙⋅▪▫◦○◉◌◍◎◯◻◼◽◾☐☑☒✓✔▶▷▸▹►▻⎯"
  + "\\u2190-\\u21B9\\u21BC-\\u21FF\\u2500-\\u259F\\u2722-\\u274B\\u2794\\u2798-\\u27BE\\u3000-\\u303F・\\uFF00-\\uFFEF";
export const NOTICE_HEAD = `(?![${FIXED_MEANING}])[\\p{S}\\p{Po}\\p{Co}\\p{Cn}][\\uFE0E\\uFE0F]?`;
const NOTICE_ROW = new RegExp(`^${NOTICE_HEAD}\\s`, "u");
const LEAD_SYMBOL = new RegExp(`^(?:${NOTICE_HEAD}\\s+|\\s*(?:[⏺⎿●✗⚠]\\s+)?)`, "u");

// 한도 줄은 아니지만 "입력 한 번 보내면 이어가는" 멈춤 줄 둘: 한도로 자동 계속하려던 것이 로그인 변경으로 멈춘 줄,
// 로그인 시간 초과 줄. 응답 머리표(`⏺`, 리눅스는 `●`)나 위 알림 머리표로 시작할 때만 받는다(문장 중간·인용·`⎿` 도구 출력·머리표 없는 줄은 아니다).
// 뜻이 되는 앞 문구만 보고 뒤 안내는 달라도 받는다. 문구 뒤 구분자는 머리표에 따라 다르다:
// - 응답 머리표는 AI 글과 같은 기호라 점 꼴 구분자(`·` 등)가 있어야 한다(`⏺ Automatic continue stopped 문구를 …`는 설명 글이다).
// - 알림 머리표는 글자·숫자·따옴표가 아닌 구분자면 되고, 문구에서 줄이 끝나도 된다.
// 어느 머리표든 첫 칸이고 문단이 시작하는 자리일 때만 받는다(아래 quotedStop). 들여쓴 줄·접힌 입력 글은 인용이다(KDN-TODO-1139).
// `Automatic continue cancelled`는 경보만 내는 줄이라 여기 넣지 않는다(아래 CLAUDE_AUTO_CONTINUE_CANCELLED). `paused`는 뜻이 달라 받지 않는다.
// 실측: `⏺ Automatic continue stopped · your login changed or ended · send a prompt to continue`(2026-11-23).
// 로그인 줄은 실측 화면을 못 찾아 TODO 원문 `Login reached its time limit · Please run /login`으로 재구성했다.
export const DOT = "[·•∙⋅‧・|]";
const NOTICE_END = "\\s*(?:$|[^\\s\\p{L}\\p{M}\\p{N}\"'’‘“”`´)\\]}])";
const resumeStop = (words, afterDot = "") => {
  const phrase = words.join("\\s+");
  const asResponse = `[${CLAUDE_RESPONSE_HEADS}]\\s+${phrase}\\s*${DOT}${afterDot}`;
  return new RegExp(`^(?:${asResponse}|${NOTICE_HEAD}\\s+${phrase}${NOTICE_END})`, "u");
};
export const CLAUDE_AUTO_CONTINUE_STOPPED = resumeStop(["Automatic", "continue", "stopped"]);
export const CLAUDE_LOGIN_TIMEOUT = resumeStop(["Login", "reached", "its", "time", "limit"], "\\s*Please\\s+run\\s+/login\\b");
const RESUME_STOP_LINES = [CLAUDE_AUTO_CONTINUE_STOPPED, CLAUDE_LOGIN_TIMEOUT];
export const isResumeStopLine = (line) => RESUME_STOP_LINES.some((pattern) => pattern.test(String(line ?? "")));
// 한도 대기 중 Claude Code가 다시 켜져 혼자 이어가지 않는 줄(KDN-TODO-1138, 2026-12-30 실측 `∷ Automatic continue cancelled · Claude Code relaunched
// during the wait, …`). 경보만 낸다: claudeLimitLine은 이 줄을 주지 않으므로 감시기 자동 재개와 `--nudge`·미리보기의 대상이 아니다.
export const CLAUDE_AUTO_CONTINUE_CANCELLED = resumeStop(["Automatic", "continue", "cancelled"]);
// 로그인이 만료돼 `/login`이 필요한 줄(KDN-TODO-489, 실측 `⏺ Login expired · Please run /login`). 위 취소 줄처럼 경보만 낸다: 글을 넣어도 풀리지 않으므로
// RESUME_STOP_LINES에 넣지 않는다(넣으면 `--nudge`가 보낸다).
export const CLAUDE_LOGIN_EXPIRED = resumeStop(["Login", "expired"], "\\s*Please\\s+run\\s+/login\\b");
const isAlertOnlyLine = (line) => [CLAUDE_AUTO_CONTINUE_CANCELLED, CLAUDE_LOGIN_EXPIRED].some((pattern) => pattern.test(line));

const CLAUDE_INPUT = /^\s*[❯>]\s*$/u;
const ANY_COMPOSER = /^\s*[›❯]/u;
const USER_INPUT_LINE = /^\s*[❯>]\s+\S/u;
const RESPONSE_LINE = new RegExp(`^\\s*[${CLAUDE_RESPONSE_HEADS}](?:\\s|$)`, "u");
export const TURN_DONE = /^✻\s+\S+\s+for\s+\d/u;
const FENCE = /^\s*(```|~~~)/u;
const RULE_OR_BLANK = /^[\s─━—-]*$/u;
const COMPOSER_RULE = /^\s*[─━]{8,}\s*$/u;
// 바닥글 줄 수 상한: 한도 바닥글 2줄 + 경로·모델·권한·업데이트 안내까지 최대 6~8줄(ghost-text·choice-dialog와 맞춤).
const FOOTER_LINES = 8;
// 입력창 아래에 이 줄이 있으면 뒤에 새 출력이 이어진 화면이다. `●`(agy 도구 줄·리눅스 Claude 응답)는 줄 맨 앞에서만 받는다:
// 바닥글의 들여쓴 `●`는 강도 표시 같은 화면 요소일 수 있어, 그것까지 받으면 진짜 한도를 놓친다.
// 처음 보는 기호로 시작한 첫 칸 줄도 새 출력으로 본다(모르면 읽지 않는 쪽). 실제 바닥글은 두 칸 들여 쓴다.
const LATER_OUTPUT = new RegExp(`^\\s*[•⏺]\\s|^[${CLAUDE_RESPONSE_HEADS}]\\s|${NOTICE_ROW.source}`, "u");

// Claude Code 2.1.334 `borderText`(`QM`)가 입력칸 위 가로선이나 선택 창 아래에 그리는 세션 제목 가로선.
// - 정상: 좌우 가로선(`──` 이상) 사이 제목(`──── <제목> (Branch) ─`, `──────── <제목> ─`)
// - 폭 초과: 앞 공백 1칸 + 잘린 제목 + `…` + 공백 + 오른쪽 가로선(` <제목>… ─`)
// 일반 본문·선택지(2칸 이상 들여쓰기)·대화 머리표(`⏺`/`•`/`⎿`)·입력 기호(`❯`/`›`/`>`)·코드 울타리·선택지 번호·바닥 안내 문구는 아니다.
const TITLE_BAD_START = /^(?:[❯›>⏺•⎿]|```|~~~|\d+[.)]\s|Enter to confirm\b|Not answered yet\b)/u;
// 제목은 빈칸으로 끝나지 않는다(`(?<=\S)`). 긴 빈칸의 자리마다 다시 훑지 않아 선형이다.
const CLAUDE_TITLE_RULE_DASH = /^[─━]{2,}\s+(\S.*?)(?<=\S)\s+[─━]+\s*$/u;
const CLAUDE_TITLE_RULE_OVERFLOW = /^ (\S.*?…)\s+[─━]+\s*$/u;
export const isClaudeTitleRule = (line) => {
  const text = String(line ?? "");
  const hit = CLAUDE_TITLE_RULE_DASH.exec(text) ?? CLAUDE_TITLE_RULE_OVERFLOW.exec(text);
  return Boolean(hit && !TITLE_BAD_START.test(hit[1]) && /[^\s─━…]/u.test(hit[1]));
};

// Claude Code 2.1.334 실측 한도 바닥글 2줄 짝(빈 입력창 아래). 해제 시각은 앞뒤 빈칸을 빼고 40자까지다
// (빈칸까지 세면 긴 빈칸에서 제곱 시간이 든다). 시각 자리에 빈칸만 둘 이상 있는 줄도 예전처럼 받는다.
// 감시기의 사용 한도 줄(USAGE_LIMIT_LINE)도 이 조각을 쓴다.
export const LIMIT_FOOTER_ROW = "\\s*⚠\\s+Usage limit reached\\s+·\\s+limit resets\\s+"
  + "(?:[^\\s·()](?:[^·()]{0,38}[^\\s·()])?\\s*|(?<=\\s\\s))$";
const CLAUDE_LIMIT_FOOTER = new RegExp(`^${LIMIT_FOOTER_ROW}`, "u");
const CLAUDE_CONTINUING_FOOTER = /^\s*Continuing automatically (?:at \S.{0,40}|shortly)\s*·\s*Esc to cancel\b/iu;
// 말줄임표 앞 낱말이 둘 이상인 Claude 진행 줄: `✢ Compacting conversation… (12s · ↓ 0 tokens)`. 네 곳(이 파일, watch-status-line·
// choice-dialog·watch-tool-timeout)이 한 낱말 식에 더해 같이 쓴다. 근거는 저장소 표본 한 줄(tests/supervisor-health.test.mjs)이고
// 실제 화면을 뜬 자료는 아직 없다. 그래서 본문 글과 헷갈리지 않게 한 낱말 줄보다 좁게 받는다:
// - 줄 첫 칸의 회전 기호만(본문·인용은 들여 쓴다). 응답 머리표 `⏺`와 목록 기호 `*`는 진행 줄 표본이 없어 뺀다.
// - 괄호가 시 → 분 → 초 순서의 경과 시계(`32s` `2m 4s` `1h 2m 3s` `2h 06m`)로 시작하고, 그 뒤는 `· …`만 올 수 있다.
// - 괄호를 닫고 줄이 끝난다(괄호 뒤에 글이 이어지거나 괄호가 안 닫힌 줄은 본문으로 본다).
// - 말줄임표 앞은 120자까지(아주 긴 문장은 본문으로 본다. 글자 수가 묶여 있어 긴 줄에서도 선형이다). 네 곳의 한 낱말 식도 같은 상한이다.
// 첫 묶음은 시계 글자다.
export const CLAUDE_WORKING_WORDS = new RegExp("^[✻✶✳✢✽·]\\s+\\S.{0,119}?(?:…|\\.\\.\\.)\\s*"
  + "\\((\\d+h(?:\\s\\d+m)?(?:\\s\\d+s)?|\\d+m(?:\\s\\d+s)?|\\d+s)\\s*(?:·[^()]*)?\\)\\s*$", "u");
// 시계 없는 진행 줄(KDN-TODO-1103): 창이 좁으면 Claude가 `(시계 · …)`를 통째로 빼고 `· Fixing the login bug…`만 남긴다(폭 32·60 실측,
// tests/fixtures/claude-progress-fold-screens.json). 글자만으로는 본문과 가를 수 없어 자리와 모양을 모두 본다:
// - 자리: 첫 칸 `❯` 입력 줄 → 바로 위 가로선(제목 가로선 포함) → 빈 줄 → (있으면) `  ⎿  Tip: …` 덩어리 → 진행 줄. 사이에 다른 글이 있으면 과거 줄이다.
// - 모양: 첫 칸 회전 기호 + 말줄임표로 끝나는 글. 접히면 이어진 줄은 두 칸 들여 쓰고, 말줄임표가 마지막 줄 끝이나 첫 줄 끝(`in the …`)에 온다.
// - 끝난 턴(`✻ Baked for 9s · done …`, 접힌 꼴도), `⏺`·`*` 줄, 120자가 넘는 글은 아니다. 표본에 없는 모양은 읽지 않는다.
// - 경계: 진행 줄은 문단이 시작하는 자리이고 코드 울타리 밖이다(접힌 입력·응답 글이 아니다). 입력칸 아래에는 바닥글만 있다(새 출력이 있으면 지난 입력칸이다).
const PROGRESS_HEAD = /^[✻✶✳✢✽·]\s+(?!…|\.\.\.)\S/u;
const PROGRESS_FOLD = /^ {2}(?![⏺⎿●•✗⚠❯›>✻✶✳✢✽·*])\S/u;
const ENDED_TURN = /^[✻✶✳✢✽]\s+\S+\s+for\s+\d/u;
const TIP_HEAD = /^ {2}⎿\s+Tip:\s/u;
const TIP_FOLD = /^ {5}\S/u;
const ELLIPSIS_END = /(?:…|\.\.\.)$/u;
const PROGRESS_TEXT = 125; // 기호와 빈칸 2자 + 글 120자 + 말줄임표(`...` 3자)
const PROGRESS_ROWS = 12;  // 입력 줄 위로 이만큼만 본다(표본의 가장 긴 꼴은 Tip 다섯 줄을 더해 8줄)
const ruleAbove = (line) => (/^[─━]/u.test(line) && /[─━]/u.test(line.trimEnd().at(-1))) || isClaudeTitleRule(line);
// 입력칸(여러 줄 초안은 들여 쓴다)을 닫는 가로선 아래에 바닥글만 있는가. 닫는 가로선이 없으면 입력 줄 아래를 모두 바닥글로 본다.
const SPINNER_ROW = /^[✻✶✳✢✽]\s/u;
function onlyFooterBelow(lines, composer) {
  let end = composer + 1;
  while (end < lines.length && /^(?: {2}|\s*$)/u.test(lines[end])) end++;
  const footer = lines.slice(COMPOSER_RULE.test(lines[end] ?? "") ? end + 1 : composer + 1).filter((line) => !RULE_OR_BLANK.test(line));
  return footer.length <= FOOTER_LINES && !quotedByAgy(lines, composer)
    && !footer.some((line) => [ANY_COMPOSER, FENCE, LATER_OUTPUT, SPINNER_ROW].some((other) => other.test(line)));
}
// composer: 마지막 입력 줄 번호. 그 바로 위 자리에 시계 없는 진행 줄이 있는가.
export function clocklessProgressAbove(lines, composer) {
  if (composer < 2 || !/^❯/u.test(lines[composer]) || !ruleAbove(lines[composer - 1]) || !onlyFooterBelow(lines, composer)) return false;
  const top = Math.max(0, composer - PROGRESS_ROWS);
  let last = composer - 2;
  while (last >= top && lines[last].trim() === "") last--;
  let tip = last;
  while (tip > top && TIP_FOLD.test(lines[tip])) tip--;
  if (tip > top && TIP_HEAD.test(lines[tip])) last = tip - 1;
  let at = last;
  while (at > top && PROGRESS_FOLD.test(lines[at])) at--;
  if (at < top || !PROGRESS_HEAD.test(lines[at]) || !startsParagraph(lines, at) || insideFence(lines, at)) return false;
  const rows = lines.slice(at, last + 1).map((line) => line.trim()), text = rows.join(" ");
  if (text.length > PROGRESS_TEXT || ENDED_TURN.test(text)) return false;
  return ELLIPSIS_END.test(rows.at(-1)) || (rows.length > 1 && /\s(?:…|\.\.\.)$/u.test(rows[0]));
}
const WORKING_ABOVE_COMPOSER = /^\s*(?:[✻✶✳✢✽·*⏺]\s+\S{1,120}(?:…|\.\.\.)\s*\(|⎿\s+Running(?:…|\.\.\.))/u;

// 입력창으로 고른 `❯` 아래에 가로선으로 위아래가 닫힌 `>` 입력칸이 있으면, 그 `❯`는 agy가 도구 출력으로 인용한 Claude 화면의 것이다
// (agy 입력칸: 가로선 / `>` / 가로선. 실측 agy 화면은 tests/watch-agy-quota.test.mjs). Claude는 바닥글 아래에 가로선을 다시 긋지 않는다.
const AGY_PROMPT = /^\s*>(?:\s|$)/u;
export const agyInputBelow = (lines, composer) => lines.some((line, at) => at > composer + 1 && AGY_PROMPT.test(line)
  && COMPOSER_RULE.test(lines[at - 1]) && lines.slice(at + 1).some((below) => COMPOSER_RULE.test(below)));
// agy 입력칸이 화면 밖으로 밀려 안 보일 때의 같은 판정: agy는 도구 출력을 두 칸 이상 들여 찍고, Claude 자신의 입력창 `❯`는 늘 첫 칸이다
// (tests/fixtures의 실제·합성 한도 화면 전부). 들여쓴 `❯`는 인용이다.
const QUOTED_COMPOSER = /^\s{2,}❯/u;
const quotedByAgy = (lines, composer) => QUOTED_COMPOSER.test(lines[composer]) || agyInputBelow(lines, composer);

function trimmedLines(screen) {
  if (typeof screen !== "string") return [];
  const lines = screen.split("\n");
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  return lines;
}

const limitHeadOf = (line) => {
  const rest = line.replace(LEAD_SYMBOL, "");
  if (isResumeStopLine(line)) return rest;
  return CLAUDE_LIMIT_HEADS.find((head) => head.test(rest)) ? rest : null;
};

// 문단이 시작하는 자리인가: 화면 맨 위이거나 바로 위가 빈 줄·가로선·턴 끝 줄·빈 입력 기호다. 긴 입력·우편·응답 글이 터미널 너비로 접히면
// 문장 중간의 기호가 첫 칸에 올 수 있는데, 그 줄은 바로 위에 글이 붙어 있다. Claude는 알림 줄 앞을 한 줄 띄운다.
const EMPTY_PROMPT = /^\s*[❯›>]\s*$/u;
export const startsParagraph = (lines, at) => at <= 0
  || [RULE_OR_BLANK, TURN_DONE, EMPTY_PROMPT].some((boundary) => boundary.test(lines[at - 1]));
// lines[at]에서 시작한 line이 멈춤 문구인데 들여썼거나 바로 위에 글이 붙어 있으면 우편 미리보기·접힌 입력 안의 인용이다. 한도 줄에는 쓰지 않는다.
const quotedStop = (lines, at, line) => (isResumeStopLine(line) || isAlertOnlyLine(line))
  && (/^\s/u.test(lines[at]) || !startsParagraph(lines, at));

// 창이 좁아 Claude가 접은 알림 줄을 한 줄로 잇는다. 이어진 줄은 들여 쓰고 자기 기호(회전 표시 포함)가 없다.
// slash: `/`로 시작하는 줄도 잇는다. 멈춤 줄의 뒤 안내(`… Please run` / `/login`)에는 쓰고, 한도 줄에는 쓰지 않는다(`/upgrade …`는 따로 온 안내 줄이다).
// 반환: {line, end} — end는 마지막으로 이은 줄 번호. 이을 줄이 없으면 null. 14칸 창에서도 문구가 들어오도록 8줄까지만 본다.
const CONTINUED_ROW = /^\s+(?![⏺⎿●•✗⚠❯›>✻✶✳✢✽])\S/u;
// 들여쓴 `·`·`*` 진행 줄(`  · Baking… (4s)`, 시계 없는 `  · Baking…`)은 이어진 줄이 아니다(KDN-TODO-1144). `·`는 알림 줄의 구분자이기도 해서
// 말줄임표가 낱말에 붙고 그 뒤가 줄 끝이거나 시계 괄호일 때만 진행 줄로 본다. `  · your login changed …`·`  · resets 3pm …`은 그대로 잇는다.
const PROGRESS_ROW = /^\s+[·*✻✶✳✢✽]\s+\S.{0,119}?(?<=\S)(?:…|\.\.\.)\s*(?:\(\d|$)/u;
const PROGRESS_ROW_HEAD = /^\s+[·*✻✶✳✢✽]\s+(?!…|\.\.\.)\S/u;
const SPACED_ELLIPSIS_END = /\s(?:…|\.\.\.)\s*$/u;
const indentOf = (row) => row.length - row.trimStart().length;
// lines[at]에서 들여쓴 진행 줄이 시작하는가. 두 줄 이상으로 접힌 꼴(`  · Fixing the login bug in the` / `    parser…`)은 이어서 본다.
// 첫 줄 끝에 떨어진 말줄임표가 남은 꼴(`in the …` / `    parser`)은 이어진 줄이 더 깊을 때만이다: 알림의 접힌 줄은 기호와 같은 깊이다.
function indentedProgressAt(lines, at) {
  const head = lines[at];
  if (!PROGRESS_ROW_HEAD.test(head)) return false;
  if (PROGRESS_ROW.test(head)) return true;
  const folded = (row) => CONTINUED_ROW.test(row) && !/^\s+(?:[·*]|\/(?:login|upgrade|usage-credits|extra-usage)(?:\s|$))/u.test(row) && indentOf(row) >= indentOf(head);
  if (SPACED_ELLIPSIS_END.test(head)) return folded(lines[at + 1] ?? "") && indentOf(lines[at + 1]) > indentOf(head);
  let text = head.trimEnd();
  for (let next = at + 1; next <= at + JOINED_ROWS && folded(lines[next] ?? ""); next++) {
    text += ` ${lines[next].trim()}`;
    if (PROGRESS_ROW.test(text)) return true;
  }
  return false;
}
const SLASH_ROW = /^\s+\//u;
const MARKED_ROW = new RegExp(`^(?:${NOTICE_HEAD}|\\s*[⏺⎿●✗⚠])\\s`, "u");
const JOINED_ROWS = 8;
// 한도 상세 줄은 초기화 시각(`resets 11pm`)이 나오면 끝난다. 그 아래에는 접힌 시간대 표기(`(Asia/Seoul)`·`UTC`)만 잇고 다른 글은 잇지 않는다:
// 이어 붙인 글의 시각(`다음 일정은 4pm`)을 초기화 시각으로 읽어 다른 배너와 짝짓게 된다(KDN-TODO-1141).
const RESET_CLOCK = /\b\d{1,2}(?::\d{2})?\s*[ap]m\b/iu;
// 시간대는 `(지역/도시)`이거나 아는 약어(`UTC` `KST` `(GMT+9)`)다. `DONE` 같은 대문자 글과 `(UTC-4pm)`은 아니다.
const ZONE_CODE = "(?:UTC|GMT|KST|JST|IST|SGT|HKT|HST|BST|CET|CEST|MSK|AK[SD]T|AE[SD]T|NZ[SD]T|[ECMP][SD]T)(?:[+-]\\d{1,2}(?::\\d{2})?)?";
const ZONE_ROW = new RegExp(`^\\s+(?:${ZONE_CODE}|\\((?:${ZONE_CODE}|[A-Za-z_]+(?:/[\\w+-]+)+)\\))\\s*$`, "u");
function resetDone(text) {
  const resets = text.search(/\bresets\s/iu);
  return resets >= 0 && RESET_CLOCK.test(text.slice(resets));
}
export function joinNoticeRows(lines, at, { slash = false } = {}) {
  const continued = (next) => CONTINUED_ROW.test(lines[next] ?? "") && !indentedProgressAt(lines, next)
    && (slash || !SLASH_ROW.test(lines[next]));
  if (!MARKED_ROW.test(lines[at] ?? "")) return null;
  let end = at, line = lines[at].trim();
  while (end - at < JOINED_ROWS && continued(end + 1)) {
    if (!slash && resetDone(line) && !ZONE_ROW.test(lines[end + 1])) break;
    line += ` ${lines[++end].trim()}`;
  }
  return end === at ? null : { line, end };
}

// lines[at]에서 시작하는 한도·멈춤 줄. 한 줄로 읽히면 그 줄 그대로, 문구 안에서 접혔으면 이어 붙인 한 줄을 준다.
function limitHeadAt(lines, at, headOf = limitHeadOf) {
  const row = lines[at];
  if (NOTICE_ROW.test(row) && !startsParagraph(lines, at)) return null;
  const head = headOf(row);
  if (head) return quotedStop(lines, at, row) ? null : { line: row.trim(), head, end: at };
  const joined = joinNoticeRows(lines, at, { slash: true });
  // 이어 붙이면 앞 빈칸이 사라지므로 인용 여부는 원래 줄로 본다(들여쓴 `⎿` 한도 상세 줄은 잇는다).
  const wrapped = joined && !quotedStop(lines, at, joined.line) && headOf(joined.line);
  return wrapped ? { line: joined.line, head: wrapped, end: joined.end } : null;
}

// 한도 줄 찾기. 마지막 빈 입력창(또는 그 위 턴 끝 줄) 위쪽에서, 입력창과의 사이에 빈 줄·가로선·턴 끝 줄·들여쓴 이어진 줄만 있는
// 첫 한도 줄을 돌려준다. 확정할 수 없으면 null(놓치는 쪽으로 기울인다 — 오검출은 곧 엉뚱한 세션 재시작이다).
// 버리는 경우: 사이에 다른 응답 문단(`⏺ `)·사용자 입력 줄·들여쓰지 않은 다른 글이 있음, 코드 울타리 안,
// 줄 위쪽 덩어리(빈 줄 전까지)나 바로 위 줄이 `⏺ ` 응답/도구 호출이라 응답 안의 글일 수 있음.
// 알려진 한계(고치지 않음, 판정은 추천이다): 여러 줄 응답·도구 출력 뒤 빈 줄을 건너 나온 문구(F5), 문구로 시작하는 응답 첫 줄
// `⏺ You've hit your …`(F7)은 한도로 잘못 보일 수 있다. 실제 표본이 2.1.308 이미지 전사 1장뿐이라 규칙을 더 다듬지 않는다.
// 반환: {line, head, at} — at은 화면(줄 나눔)에서 그 한도 줄의 번호다.
// 글을 넣는 경로(자동 계속 1회 재개·`--nudge`·비서 깨움)가 모두 이 값을 쓴다. 그래서 한도 줄이든 멈춤 줄이든 울타리 줄을 홀짝으로만
// 세어도 울타리 밖일 때만 돌려준다: 접힌 우편을 닫힌 것으로 보는 추정(fenceTracker)만으로 글을 넣는 대상을 넓히지 않는다(검수 74a82ac8-2·cf06955c-1).
// alert: true는 경보만 내는 판독(currentStopPhrases)이다. 접힌 우편 아래의 한도·멈춤 줄도 돌려준다.
export function claudeLimitLine(screen, { alert = false } = {}) {
  const found = lineAboveComposer(screen, limitHeadOf);
  if (alert || !found) return found;
  const fences = screen.split("\n").slice(0, found.at).filter((line) => FENCE.test(line)).length;
  return fences % 2 === 0 ? found : null;
}

// 같은 자리(빈 입력창 바로 위)의 경보만 내는 줄. 경보(currentStopPhrases)만 부른다. 없으면 null.
// 한도·멈춤 줄도 함께 훑는 까닭은 바로 위의 `⏺ Usage limit reached …` 배너를 AI 응답으로 잘못 보지 않기 위해서다.
function alertOnlyLine(screen, pattern) {
  const found = lineAboveComposer(screen, (line) => (isAlertOnlyLine(line) ? line.replace(LEAD_SYMBOL, "") : limitHeadOf(line)));
  return found && pattern.test(found.line) ? found : null;
}
export const claudeCancelledLine = (screen) => alertOnlyLine(screen, CLAUDE_AUTO_CONTINUE_CANCELLED);
export const claudeLoginExpiredLine = (screen) => alertOnlyLine(screen, CLAUDE_LOGIN_EXPIRED);

function lineAboveComposer(screen, headOf) {
  const menu = claudeLimitMenu(screen);
  if (menu) {
    const above = screen.split('\n').slice(0, menu.title);
    let command = above.length - 1;
    while (command >= 0 && RULE_OR_BLANK.test(above[command])) command--;
    // 확인된 메뉴 바로 앞의 이 명령 한 줄만 예외다. 다른 입력은 기존 탐색 경계로 남긴다.
    if (command >= 0 && /^\s*❯ \/rate-limit-options\s*$/u.test(above[command])) {
      let at = command - 1;
      while (at >= 0 && (RULE_OR_BLANK.test(above[at]) || TURN_DONE.test(above[at]))) at--;
      const line = above[at];
      const head = line == null || quotedStop(above, at, line) ? null : headOf(line);
      // 실제 메뉴와 정확한 명령이 바로 뒤따른 한도는 앞선 도구 응답의 들여쓰기 문맥과 구분한다.
      return head && !insideFence(above, at) ? { line: line.trim(), head, at } : null;
    }
    return lineAboveComposer(above.join('\n') + '\n❯', headOf);
  }
  const lines = trimmedLines(screen);
  const composer = lines.findLastIndex((line) => ANY_COMPOSER.test(line));
  if (composer < 0 || !CLAUDE_INPUT.test(lines[composer]) || quotedByAgy(lines, composer)) return null;
  const footer = lines.slice(composer + 1).filter((line) => !RULE_OR_BLANK.test(line));
  if (footer.length > FOOTER_LINES
    || footer.some((line) => ANY_COMPOSER.test(line) || FENCE.test(line) || LATER_OUTPUT.test(line))) return null;
  for (let at = composer - 1; at >= 0; at--) {
    const line = lines[at];
    if (RULE_OR_BLANK.test(line) || TURN_DONE.test(line) || (at === composer - 1 && isClaudeTitleRule(line))) continue;
    // 들여쓴 진행 줄이 아래에 있으면 그 위의 알림은 지난 것이다(시계가 없으면 상태 줄 판정이 읽지 않으므로 여기서 가른다).
    if (FENCE.test(line) || USER_INPUT_LINE.test(line) || indentedProgressAt(lines, at)) return null;
    const found = limitHeadAt(lines, at, headOf);
    if (found) {
      // 접힌 줄을 이은 경우에는 그 아래 입력창까지 다른 글이 없어야 한다(들여쓴 `⎿  Running…` 등이 끼면 읽지 않는다).
      const below = found.end === at ? [] : lines.slice(found.end + 1, composer);
      const clear = below.every((row, i) => RULE_OR_BLANK.test(row) || TURN_DONE.test(row)
        || (i === below.length - 1 && isClaudeTitleRule(row)));
      return !clear || precededByResponse(lines, at, headOf) || insideUserInputParagraph(lines, at) || insideFence(lines, at)
        ? null
        : { line: found.line, head: found.head, at };
    }
    if (RESPONSE_LINE.test(line) || !/^\s+\S/u.test(line)) return null; // 들여쓴 이어진 줄만 건너뛴다
  }
  return null;
}

// 빈 입력창(가로선·제목 가로선 위, 가로선 아래) 바로 아래에 Claude 2.1.334 실측 한도 바닥글 2줄 짝이 있으면 첫 줄을 돌려준다.
// 위쪽 상세 줄이 스크롤·배너로 떨어져 있어도 실제 한도와 해제 시각을 놓치지 않는다(인용·작업 중 화면·단독 배너는 제외).
export function claudeLimitFooter(screen) {
  const lines = trimmedLines(screen);
  const composer = lines.findLastIndex((line) => ANY_COMPOSER.test(line));
  if (composer < 1 || !CLAUDE_INPUT.test(lines[composer]) || insideFence(lines, composer)) return null;
  if (quotedByAgy(lines, composer)) return null;
  if (!(COMPOSER_RULE.test(lines[composer - 1]) || isClaudeTitleRule(lines[composer - 1]))) return null;
  if (!COMPOSER_RULE.test(lines[composer + 1] ?? "")) return null;
  const footer = lines.slice(composer + 2).filter((line) => !RULE_OR_BLANK.test(line));
  if (footer.length < 2 || footer.length > FOOTER_LINES) return null;
  // 여기는 `●`로 넓히지 않는다: 이 판정은 "한도가 아직 걸려 있으니 재개하지 마라"의 근거라, 놓치면 자동 재개가 넓어진다.
  if (footer.some((line) => ANY_COMPOSER.test(line) || FENCE.test(line) || /^\s*[•⏺]\s/u.test(line))) return null;
  if (!CLAUDE_LIMIT_FOOTER.test(footer[0]) || !CLAUDE_CONTINUING_FOOTER.test(footer[1])) return null;
  if (clocklessProgressAbove(lines, composer)) return null;
  for (let at = composer - 2; at >= Math.max(0, composer - 6); at--) {
    if (RULE_OR_BLANK.test(lines[at])) continue;
    if (WORKING_ABOVE_COMPOSER.test(lines[at]) || CLAUDE_WORKING_WORDS.test(lines[at])) return null;
    break;
  }
  return footer[0].trim();
}

// 열린 코드 울타리 추적. 선택 창(choice-dialog.mjs)·한도 줄(이 파일)·현재 오류 덩어리(watch-stop-phrases.mjs)가 함께 쓴다(KDN-TODO-555).
// 화면 위에서 아래로 한 번 훑는다: 줄 번호를 0부터 차례로 넣으면 그 줄까지 본 뒤 열려 있는 울타리를 돌려준다(없으면 null).
// 대화 덩어리는 줄 맨 앞 머리표로 시작한다: 응답·도구 `⏺`(리눅스·agy는 `●`), 작업 결과 `✻`, 사용자 입력·우편 `❯ 글`. 응답·사용자 입력 안의 울타리 줄은
// 들여 쓰이므로, headCloses(선택 창)면 들여쓴 울타리(indent > 0)는 다음 맨 앞 머리표에서 이미 지난 글이 된다. 한도·멈춤 줄 판독은 이 추정을 쓰지 않는다:
// 들여쓴 코드 블록에 첫 칸 대화 예시를 붙여 넣으면 닫는 줄이 새 시작으로 뒤집혀 그 아래 진짜 멈춤을 가리고, 인용한 멈춤 줄에 글을 넣게 된다(검수 74a82ac8-2).
// 줄 맨 앞(0칸) 울타리는 Codex 코드 블록처럼
// 다른 실행기의 글이거나 인용이라 머리표로 깨지 않고 닫는 울타리로만 닫는다. 또 사용자 입력 덩어리(`❯ 글`) 안의 들여쓴 울타리는
// Claude가 긴 본문을 `… +N lines`로 접으면 닫는 울타리가 화면에서 사라지므로 그 접힘 줄에서 닫힌 것으로 본다(2026-12-10 실측:
// 우편 본문의 열린 울타리 때문에 화면 끝 계정 창이 6시간 무경보). `⏺` 응답·도구 덩어리 안의 `  ```` + 접힘 줄은 닫지 않는다.
// 다만 한도·멈춤 줄 판독은 같은 입력 덩어리의 남은 울타리 줄이 홀수면 접힘 줄에서 닫지 않는다: 닫는 줄이 화면에 남아 있으니 접힘 줄은
// 인용한 도구 출력이고, 여기서 닫으면 그 닫는 줄이 새 시작으로 뒤집혀 아래 진짜 멈춤을 가린다(검수 cf06955c-2). 짝수면 닫는 줄이 접혀 사라진 것이다.
// explicit: 정보 문자열이 붙은 시작 울타리(```text)만 열린 것으로 본다(choice-dialog.mjs insideOpenExplicitFence의 이유). 아니면 모든 울타리 줄이 홀짝으로 여닫는다.
// paired: 맨 울타리도 여는 것으로 보되, 같은 문자·같은 길이 이상의 맨 울타리로만 닫는다(선택 창을 알리는 쪽만 켠다).
const FENCE_LINE = /^\s*(`{3,}|~{3,})(.*)$/u;
const TRANSCRIPT_BOUNDARY = new RegExp(`^(?:[${CLAUDE_RESPONSE_HEADS}✻]\\s|❯\\s+\\S)`, "u");
const USER_INPUT_HEAD = /^❯\s+\S/u;
const FOLD_LINE = /^\s*… \+\d+ lines?\b/u;
const USER_INPUT_END = /^❯\s*$/u;
function closingFenceLeft(lines, at) {
  let left = false;
  for (let i = at + 1; i < lines.length && !TRANSCRIPT_BOUNDARY.test(lines[i]) && !USER_INPUT_END.test(lines[i]); i++) {
    if (FENCE_LINE.test(lines[i])) left = !left;
  }
  return left;
}
export function fenceTracker(lines, { explicit = false, headCloses = false, paired = false } = {}) {
  let open = null, inUserInput = false;
  return (at) => {
    const line = lines[at];
    if (TRANSCRIPT_BOUNDARY.test(line)) {
      // 열린 울타리 안의 `❯ 글`은 인용일 수 있어 사용자 입력의 시작으로 보지 않는다(그 아래 접힘 줄로 닫지 않는다).
      inUserInput = USER_INPUT_HEAD.test(line) && (headCloses || !open || inUserInput);
      if (headCloses && open && open.indent > 0) open = null;
      return open;
    }
    if (open && open.indent > 0 && inUserInput && FOLD_LINE.test(line)
      && (headCloses || !closingFenceLeft(lines, at))) return (open = null);
    const m = FENCE_LINE.exec(line);
    if (!m) return open;
    const ch = m[1][0], len = m[1].length, info = m[2].trim();
    const validInfo = !(ch === "`" && info.includes("`"));
    if (open) {
      if ((!explicit && !paired) || (ch === open.ch && len >= open.len && info === "")) open = null;
    } else if ((!explicit && !paired) || (validInfo && (paired || info !== ""))) {
      open = { ch, len, indent: line.length - line.trimStart().length };
    }
    return open;
  };
}
export function openFenceAt(lines, end, options) {
  const track = fenceTracker(lines, options);
  let open = null;
  for (let i = 0; i < end; i++) open = track(i);
  return open;
}
const insideFence = (lines, at) => openFenceAt(lines, at) !== null;

const HAS_LEAD_SYMBOL = /^\s*[⏺⎿●✗⚠]\s+/u;
// 기호(`[⏺⎿●✗⚠]`) 없이 들여쓰기만으로 시작하는 한도 문구가 같은 비빈줄 문단 위쪽에 사용자 입력·우편 줄(`❯ …`)을 두고 있으면
// 우편·입력 줄바꿈 안 인용으로 보고 한도로 읽지 않는다.
function insideUserInputParagraph(lines, at) {
  if (HAS_LEAD_SYMBOL.test(lines[at]) || !/^\s+\S/u.test(lines[at])) return false;
  for (let above = at - 1; above >= 0 && !RULE_OR_BLANK.test(lines[above]); above--) {
    if (USER_INPUT_LINE.test(lines[above])) return true;
    if (TURN_DONE.test(lines[above]) || RESPONSE_LINE.test(lines[above])) return false;
  }
  return false;
}

// 한도 줄과 같은 덩어리(빈 줄 전까지) 위쪽에 응답 머리표가 있거나, 빈 줄을 건너 바로 위 글줄이 응답 머리표 줄이면 응답 안의 글이다.
// 위로 훑다가 사용자 입력 줄(`❯ 글`)이나 턴 끝 줄(`✻ … for …`)을 만나면 거기서 멈춘다 — 그 앞의 응답은 이전 턴이다(F6).
// 응답 머리표 줄이 그 자체로 한도 머리말이면(실측 2.1.308: `⏺ Usage limit reached again · continuing automatically …`) 응답 문맥이 아니라
// 한도 덩어리의 일부로 본다.
function precededByResponse(lines, at, headOf) {
  const boundary = (line) => USER_INPUT_LINE.test(line) || TURN_DONE.test(line);
  const response = (row) => RESPONSE_LINE.test(lines[row]) && !limitHeadAt(lines, row, headOf);
  let above = at - 1;
  while (above >= 0 && !RULE_OR_BLANK.test(lines[above])) {
    if (boundary(lines[above])) return false;
    if (response(above)) return true;
    above--;
  }
  while (above >= 0 && RULE_OR_BLANK.test(lines[above])) above--;
  return above >= 0 && !boundary(lines[above]) && response(above);
}
