// Why: Claude 화면의 한도 줄 판정을 claude-refresh(미리보기·재시작)와 감시 낱말표(watch-stop-phrases)가 같이 쓴다.
// claude-refresh가 감시 쪽 모듈을 거쳐 낱말표를 다시 부르는 순환 참조를 피하려고 순수 화면 판정만 이 파일로 옮겼다(내용 변경 없음).
import { claudeLimitMenu } from "./claude-limit-menu.mjs";
import { CLAUDE_RESPONSE_HEADS } from "./done-marker.mjs";

// 한도 줄은 '줄 맨 앞'이 아래 머리말로 시작할 때만 본다. 문장 중간에 문구가 든 줄은 설명·인용이라 버린다.
// 출처: Claude Code 2.1.309 프로그램(~/.local/share/claude/versions/2.1.309)의 한도 오류 판별 목록 `i4r`
// (`["You've hit your","You've reached your",…]`를 `startsWith`로 비교). 이름 목록은 가져오지 않는다.
// `Usage limit reached`는 같은 프로그램의 목표 상태 줄(`Usage limit reached · continuing …`) 머리말이다.
// 실제 한도 화면은 2.1.308 이미지 전사 1장(`●`/`⏺` 변형)만 확인했다. 다른 버전·한도 종류의 기호는 미확인이라 아래 기호 5개를 선택적으로 걷어 낸다.
// 아포스트로피는 `'`와 `’` 둘 다 받고 대소문자는 원문 그대로 본다. 감시기 STOP_PHRASES에는 붙이지 않는다(이번 범위 밖).
export const CLAUDE_LIMIT_HEADS = [/^You['’]ve hit your /u, /^You['’]ve reached your /u, /^Usage limit reached/u];
const LEAD_SYMBOL = /^\s*(?:[⏺⎿●✗⚠]\s+)?/u;

// 한도 줄은 아니지만 "입력 한 번 보내면 이어가는" 멈춤 줄 둘: 한도로 자동 계속하려던 것이 로그인 변경으로 멈춘 줄,
// 로그인 시간 초과 줄. 응답 머리표(`⏺`, 리눅스는 `●`)로 시작할 때만 받는다(문장 중간·인용·`⎿` 도구 출력·머리표 없는 줄은 아니다).
// 실측: `⏺ Automatic continue stopped · your login changed or ended · send a prompt to continue`(2026-11-23).
// 로그인 줄은 실측 화면을 못 찾아 TODO 원문 `Login reached its time limit · Please run /login`으로 재구성했다.
export const CLAUDE_AUTO_CONTINUE_STOPPED = new RegExp(`^\\s*[${CLAUDE_RESPONSE_HEADS}]\\s+Automatic continue stopped\\s+·`, "u");
export const CLAUDE_LOGIN_TIMEOUT =
  new RegExp(`^\\s*[${CLAUDE_RESPONSE_HEADS}]\\s+Login reached its time limit\\s+·\\s+Please run /login\\b`, "u");
const RESUME_STOP_LINES = [CLAUDE_AUTO_CONTINUE_STOPPED, CLAUDE_LOGIN_TIMEOUT];
export const isResumeStopLine = (line) => RESUME_STOP_LINES.some((pattern) => pattern.test(String(line ?? "")));

const CLAUDE_INPUT = /^\s*[❯>]\s*$/u;
const ANY_COMPOSER = /^\s*[›❯]/u;
const USER_INPUT_LINE = /^\s*[❯>]\s+\S/u;
const RESPONSE_LINE = new RegExp(`^\\s*[${CLAUDE_RESPONSE_HEADS}](?:\\s|$)`, "u");
const TURN_DONE = /^✻\s+\S+\s+for\s+\d/u;
const FENCE = /^\s*(```|~~~)/u;
const RULE_OR_BLANK = /^[\s─━—-]*$/u;
const COMPOSER_RULE = /^\s*[─━]{8,}\s*$/u;
// 바닥글 줄 수 상한: 한도 바닥글 2줄 + 경로·모델·권한·업데이트 안내까지 최대 6~8줄(ghost-text·choice-dialog와 맞춤).
const FOOTER_LINES = 8;
// 입력창 아래에 이 줄이 있으면 뒤에 새 출력이 이어진 화면이다. `●`(agy 도구 줄·리눅스 Claude 응답)는 줄 맨 앞에서만 받는다:
// 바닥글의 들여쓴 `●`는 강도 표시 같은 화면 요소일 수 있어, 그것까지 받으면 진짜 한도를 놓친다.
const LATER_OUTPUT = new RegExp(`^\\s*[•⏺]\\s|^[${CLAUDE_RESPONSE_HEADS}]\\s`, "u");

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
const CLAUDE_LIMIT_FOOTER = new RegExp("^\\s*⚠\\s+Usage limit reached\\s+·\\s+limit resets\\s+"
  + "(?:[^\\s·()](?:[^·()]{0,38}[^\\s·()])?\\s*|(?<=\\s\\s))$", "u");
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

// 한도 줄 찾기. 마지막 빈 입력창(또는 그 위 턴 끝 줄) 위쪽에서, 입력창과의 사이에 빈 줄·가로선·턴 끝 줄·들여쓴 이어진 줄만 있는
// 첫 한도 줄을 돌려준다. 확정할 수 없으면 null(놓치는 쪽으로 기울인다 — 오검출은 곧 엉뚱한 세션 재시작이다).
// 버리는 경우: 사이에 다른 응답 문단(`⏺ `)·사용자 입력 줄·들여쓰지 않은 다른 글이 있음, 코드 울타리 안,
// 줄 위쪽 덩어리(빈 줄 전까지)나 바로 위 줄이 `⏺ ` 응답/도구 호출이라 응답 안의 글일 수 있음.
// 알려진 한계(고치지 않음, 판정은 추천이다): 여러 줄 응답·도구 출력 뒤 빈 줄을 건너 나온 문구(F5), 문구로 시작하는 응답 첫 줄
// `⏺ You've hit your …`(F7)은 한도로 잘못 보일 수 있다. 실제 표본이 2.1.308 이미지 전사 1장뿐이라 규칙을 더 다듬지 않는다.
// 반환: {line, head, at} — at은 화면(줄 나눔)에서 그 한도 줄의 번호다.
export function claudeLimitLine(screen) {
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
      const head = line == null ? null : limitHeadOf(line);
      // 실제 메뉴와 정확한 명령이 바로 뒤따른 한도는 앞선 도구 응답의 들여쓰기 문맥과 구분한다.
      return head && !insideFence(above, at) ? { line: line.trim(), head, at } : null;
    }
    return claudeLimitLine(above.join('\n') + '\n❯');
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
    if (FENCE.test(line) || USER_INPUT_LINE.test(line)) return null;
    const head = limitHeadOf(line);
    if (head) {
      return precededByResponse(lines, at) || insideUserInputParagraph(lines, at) || insideFence(lines, at)
        ? null
        : { line: line.trim(), head, at };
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
  for (let at = composer - 2; at >= Math.max(0, composer - 6); at--) {
    if (RULE_OR_BLANK.test(lines[at])) continue;
    if (WORKING_ABOVE_COMPOSER.test(lines[at]) || CLAUDE_WORKING_WORDS.test(lines[at])) return null;
    break;
  }
  return footer[0].trim();
}

function insideFence(lines, at) {
  let open = false;
  for (const line of lines.slice(0, at)) if (FENCE.test(line)) open = !open;
  return open;
}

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
function precededByResponse(lines, at) {
  const boundary = (line) => USER_INPUT_LINE.test(line) || TURN_DONE.test(line);
  const response = (line) => RESPONSE_LINE.test(line) && !limitHeadOf(line);
  let above = at - 1;
  while (above >= 0 && !RULE_OR_BLANK.test(lines[above])) {
    if (boundary(lines[above])) return false;
    if (response(lines[above])) return true;
    above--;
  }
  while (above >= 0 && RULE_OR_BLANK.test(lines[above])) above--;
  return above >= 0 && !boundary(lines[above]) && response(lines[above]);
}
