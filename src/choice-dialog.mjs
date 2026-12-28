// Why: AI 화면이 사람의 선택을 기다리는 창에서 멈추면 카단 감시기는 그 화면을 조용한 대기로 봤다(2026-12-01 kyle이 Claude 로그인
// 계정을 바꾼 뒤 claude 역할이 `This session belongs to another account` 창에서 멈췄는데 아무에게도 알리지 않았다).
// 이 파일은 화면 글자만 읽는 순수 판정이다. 키를 보내지 않고 원장·바닥을 부르지 않는다.
//
// 기준점은 '화면의 맨 끝'이다(신뢰 창·질문 창 판정과 같은 방식, floor-tmux.mjs): 선택 창은 입력창을 가리고 화면 끝에 그려진다.
// 문구를 인용한 글(우편·카드 본문·응답)은 그 아래에 입력창·상태 줄·다른 글이 이어지므로 걸리지 않는다. 애매하면 창이 아닌 쪽이다
// (놓친 화면은 지금처럼 정체 경로와 감시AI가 본다).
import { createHash } from "node:crypto";
import { claudeLimitMenu } from "./claude-limit-menu.mjs";
import { CLAUDE_WORKING_WORDS, isClaudeTitleRule } from "./claude-limit-line.mjs";
import { CLAUDE_RESPONSE_HEADS } from "./done-marker.mjs";
import { CONTROL_SEQUENCES, hasTrustPrompt, hasAgyTrustPrompt } from "./floor-tmux.mjs";

const FENCE = /^\s*(```|~~~)/u;
const FENCE_LINE = /^\s*(`{3,}|~{3,})(.*)$/u;
const MARK = /^(\s*)([❯❭›>])\s+(\S.*?)(?<=\S)\s*$/u;
// 일하는 중 표시가 창 덩어리 안에 있으면 선택 창이 아니다(일하는 화면의 목록·인용).
const WORKING = /esc to interrupt|^\s*[✻✶✳✢✽·*⏺•]\s+\S{1,120}(?:…|\.\.\.)\s*\(|^\s*⎿\s+Running(?:…|\.\.\.)/iu;
const isWorkingLine = (line) => WORKING.test(line) || CLAUDE_WORKING_WORDS.test(line);
// 응답·도구 줄 머리표. 창 덩어리 안에 있으면 대화 글이다. 리눅스 Claude 응답과 agy 도구 줄의 `●`는 줄 맨 앞에서만 받는다:
// 들여쓴 `●`는 창·바닥글의 표시(선택 점·강도 표시)일 수 있다.
const TRANSCRIPT_HEAD = new RegExp(`^\\s*[⏺•⎿]\\s|^[${CLAUDE_RESPONSE_HEADS}]\\s`, "u");
// 메일 주소 꼴. 앞부분 글자 묶음을 한 번에 읽고, 바로 뒤가 `@도메인`일 때만 바꾼다. 묶음이 주소가 아니면 통째로 지나간다:
// 글자마다 다시 시작하면 긴 글자 줄에서 시간이 길이의 제곱으로 는다(KDN-TODO-1102).
const EMAIL_RUN = /[A-Za-z0-9._%+-]+(@[A-Za-z0-9.-]+\.[A-Za-z]{2,})?/gu;
const maskEmail = (text, mask) => text.replace(EMAIL_RUN, (run, domain) => (domain ? mask : run));

const digest = (text) => createHash("sha256").update(text).digest("hex").slice(0, 12);
const indentOf = (line) => line.length - line.trimStart().length;
// 경보·출력에 싣는 줄에서는 계정 주소 꼴을 지운다(알림·디스코드에 계정을 남기지 않는다).
export const scrubAccount = (text) => maskEmail(String(text ?? ""), "<계정>");

function screenLines(screen) {
  if (typeof screen !== "string") return [];
  const lines = screen.replace(CONTROL_SEQUENCES, "").split("\n").map((line) => line.trimEnd());
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

// 열린 코드 울타리 추적(insideFence와 아래 insideOpenExplicitFence가 같은 규칙을 쓴다). 화면 위에서 아래로 한 번 훑는다.
// 대화 덩어리는 줄 맨 앞 머리표로 시작한다: 응답·도구 `⏺`(리눅스·agy는 `●`), 작업 결과 `✻`, 사용자 입력·우편 `❯ 글`. 응답·사용자 입력 안의 울타리 줄은
// 들여 쓰이므로, 들여쓴 울타리(indent > 0)는 다음 맨 앞 머리표에서 이미 지난 글이 된다. 줄 맨 앞(0칸) 울타리는 Codex 코드 블록처럼
// 다른 실행기의 글이거나 인용이라 머리표로 깨지 않고 닫는 울타리로만 닫는다. 또 사용자 입력 덩어리(`❯ 글`) 안의 들여쓴 울타리는
// Claude가 긴 본문을 `… +N lines`로 접으면 닫는 울타리가 화면에서 사라지므로 그 접힘 줄에서 닫힌 것으로 본다(2026-12-10 실측:
// 우편 본문의 열린 울타리 때문에 화면 끝 계정 창이 6시간 무경보). `⏺` 응답·도구 덩어리 안의 `  ```` + 접힘 줄은 닫지 않는다.
// explicit: 정보 문자열이 붙은 시작 울타리(```text)만 열린 것으로 본다(아래 insideOpenExplicitFence의 이유). 아니면 모든 울타리 줄이 홀짝으로 여닫는다.
const TRANSCRIPT_BOUNDARY = new RegExp(`^(?:[${CLAUDE_RESPONSE_HEADS}✻]\\s|❯\\s+\\S)`, "u");
const USER_INPUT_HEAD = /^❯\s+\S/u;
const FOLD_LINE = /^\s*… \+\d+ lines?\b/u;
function openFenceAt(lines, end, explicit) {
  let open = null, inUserInput = false;
  for (let i = 0; i < end; i++) {
    const line = lines[i];
    if (TRANSCRIPT_BOUNDARY.test(line)) {
      inUserInput = USER_INPUT_HEAD.test(line);
      if (open && open.indent > 0) open = null;
      continue;
    }
    if (open && open.indent > 0 && inUserInput && FOLD_LINE.test(line)) { open = null; continue; }
    const m = FENCE_LINE.exec(line);
    if (!m) continue;
    const ch = m[1][0], len = m[1].length, info = m[2].trim();
    if (open) {
      if (!explicit || (ch === open.ch && len >= open.len && info === "")) open = null;
    } else if (!explicit || (info !== "" && !(ch === "`" && info.includes("`")))) {
      open = { ch, len, indent: line.length - line.trimStart().length };
    }
  }
  return open;
}
const insideFence = (lines, at) => openFenceAt(lines, at, false) !== null;

// Claude 선택 창의 바닥 줄로 아는 문구(실행 파일의 안내 문구와 실측 2장): 확인 안내, 그리고 밀려 들어온 글·키를 버린 뒤의 표시.
const CLAUDE_FOOTERS = [
  /^Enter to confirm\s*[·•]\s*Esc to (?:exit|cancel)$/u,
  /^Not answered yet\s*[·•]\s*(?:[↑↓]{1,2} after a second|wait a second, then press again)$/u,
];
const knownFooter = (line) => CLAUDE_FOOTERS.some((footer) => footer.test(line.trim()));
const HRULE = /^\s*[─━]{8,}\s*$/u;
const DIALOG_TITLE_INDENT = 3;
// 창 제목 위의 모양: 제목은 줄 앞쪽(들여쓰기 3칸 이하)에서 시작하고, 그 위(빈 줄을 건너)는 화면의 처음이거나 가로선이며, 가로선 위는 빈 줄이다.
// 도구 출력·응답이 인용한 창 모양은 깊이 들여 쓰이거나(`⎿` 아래 5칸) 인용한 글 바로 아래에 붙는다 — 그런 화면은 창이 아니다.
function dialogHead(lines, title) {
  if (indentOf(lines[title]) > DIALOG_TITLE_INDENT) return false;
  let above = title - 1;
  while (above >= 0 && lines[above].trim() === "") above--;
  if (above < 0) return true;
  if (!HRULE.test(lines[above])) return false;
  return above === 0 || lines[above - 1].trim() === "";
}

// 선택지 줄의 글자(❯ 표시를 뗀 것)와 그 글자가 시작하는 칸. ❯ 줄은 표시 뒤 글자의 칸, 표시 없는 줄은 첫 글자의 칸이다.
const optionText = (line) => { const mark = MARK.exec(line); return mark && mark[2] === "❯" ? mark[3] : line.trim(); };
const optionColumn = (line) => { const mark = MARK.exec(line); return mark && mark[2] === "❯" ? line.indexOf(mark[3], mark[1].length + 1) : indentOf(line); };
const PROMPT_LINE = /^\s*[❯›>]/u;
// 선택 창 바닥 줄 바로 아래에 붙은 Claude 세션 제목 가로선(최대 1줄)만 떼어 낸다.
const stripTrailingTitleRule = (rows) => (rows.length > 0 && isClaudeTitleRule(rows.at(-1)) ? rows.slice(0, -1) : rows);
// 좁은 창에서는 계정 창의 `Copy to …`·4번째 줄이 다음 화면 줄로 접힌다(2026-12-08 실측, 폭 80). 그 줄들을 한 줄로 이어 붙인 화면 줄
// 목록을 만든다. 이어 붙이기는 **걸러 내기 전의 원래 화면 줄**로 정하고, 그 뒤의 모든 판독(선택 목록·전체 일치·표본)이 이 한 목록만 본다.
// 접힌 조각 조건(모두): 선택지 첫 줄(머리말 WRAP_START로 시작) 바로 다음 화면 줄(빈 줄·가로선·다른 줄이 끼면 안 됨)이고, 앞 공백이
// 공백 문자(U+0020)만이며 그 개수가 첫 줄의 글자 시작 칸과 같고, ❯가 없고, 그 줄만으로 아는 선택지(Exit·Change login·머리말 줄)가
// 아니고, 한 선택지에 최대 2줄. 첫 줄 뒤에 공백 하나로 이은 글이 이 창의 두 계정으로 쓴 줄과 줄 전체로 같을 때만 이어 붙이고,
// 아니면 줄을 그대로 둔다(모르는 줄 — 누르지 않는다). Exit·Change login은 첫 줄이 될 수 없다.
const WRAP_START = /^(?:Copy to|Continue, and don't ask again for)(?:\s|$)/u;
const WRAP_MAX_APPENDED = 2;
const SPACES_LINE = /^( *)(❯ +)?(\S.*)$/u;
// 2라운드 기준 고정(2026-12-08 재검수 2장 — 계정 표시명을 가로선·바닥 안내·❯ 같은 화면 장식과 같게 만든 가짜 창이 줄 전체 일치를 통과했다):
// 실측(80칸)과 4번째 선택지(구독 로그인끼리에서만 뜸)는 모두 계정이 이메일 꼴이다. 그래서 이어 붙이기는 창의 두 계정이 모두
// 이메일 꼴일 때만 하고, 접힌 조각은 이메일 글자·`→`·공백뿐인 줄이어야 한다(가로선·❯·`·` 줄은 조각이 될 수 없다).
// 이메일이 아닌 표시명이 접힌 창은 받아들인 한계다: 누르지 않고 알린다(main과 같음).
const EMAIL_FULL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/u;
export const emailPair = (from, to) => EMAIL_FULL.test(from) && EMAIL_FULL.test(to);
const FOLD_FRAGMENT = /^[A-Za-z0-9._%+@→ -]+$/u;
function foldedLines(lines, from, pair) {
  if (!emailPair(pair.from, pair.to)) return lines;
  const known = [rememberLine(pair.from, pair.to), `Copy to ${pair.to} and continue`];
  const out = lines.slice(0, from);
  for (let at = from; at < lines.length; at++) {
    const head = SPACES_LINE.exec(lines[at]), headText = head?.[3] ?? "";
    let merged = null;
    if (head && WRAP_START.test(headText)) {
      const column = head[1].length + (head[2]?.length ?? 0);
      let text = headText;
      for (let n = 1; n <= WRAP_MAX_APPENDED && at + n < lines.length && merged === null; n++) {
        const next = /^( *)(\S.*)$/u.exec(lines[at + n]);
        if (!next || next[1].length !== column || !FOLD_FRAGMENT.test(next[2])
          || /^(?:Exit Claude Code|Change login)$/u.test(next[2]) || WRAP_START.test(next[2])) break;
        text = `${text} ${next[2]}`;
        if (known.includes(text)) merged = { text, lines: n };
      }
    }
    if (merged) {
      out.push(`${lines[at].slice(0, lines[at].length - headText.length)}${merged.text}`);
      at += merged.lines;
    } else out.push(lines[at]);
  }
  return out;
}

// rows[first]에서 시작해 글자 칸이 같은 줄까지가 선택 목록이고 그 아래가 바닥 줄이다. ❯ 표시가 정확히 하나가 아니거나
// 바닥 줄이 2줄을 넘거나 바닥 줄 자리에 ❯ 줄(다시 나온 입력창·입력 에코)이 있으면 null이다.
// 이 읽기는 알리고 막는 쪽(넓은 판정)의 것이다. 키를 누르는 쪽은 아래 wholeBlockKnown(덩어리 전체 일치)이 따로 정한다.
function optionBlock(rows, first) {
  const start = optionColumn(rows[first]);
  let end = first;
  while (end + 1 < rows.length && !isClaudeTitleRule(rows[end + 1]) && optionColumn(rows[end + 1]) === start) end++;
  const optionRows = rows.slice(first, end + 1), footer = stripTrailingTitleRule(rows.slice(end + 1));
  if (footer.length > DIALOG_FOOTER_LINES || footer.some((line) => PROMPT_LINE.test(line))) return null;
  const marks = optionRows.map((line, i) => (/^\s*❯\s/u.test(line) ? i : -1)).filter((i) => i >= 0);
  if (marks.length !== 1) return null;
  return { options: optionRows.map(optionText), marked: marks[0] };
}
const DIALOG_FOOTER_LINES = 2;

// ---- 누름 판정: 덩어리 전체 일치(화이트리스트, 2026-12-01 재검수 뒤 원칙 A) ----
// 창 덩어리(제목 줄 ~ 화면 끝)의 **모든 줄**이 아는 종류일 때만 참이다. 아는 종류: 빈 줄, 가로선, 계정 줄(계정 창), 아는 본문 문장(확인 창),
// 정확한 선택지, 아는 바닥 줄. 순서도 정해져 있다: [계정 줄 둘] → 본문 → 선택지 → 바닥 줄(2줄까지).
// 선택지는 덩어리 안의 것을 위·아래 모두 세어 정확히 같아야 한다. 계정 창은 `Exit Claude Code`·`Change login`·
// `Copy to <X> and continue` 셋(이 순서) 또는 그 뒤에 `Continue, and don't ask again for <처음> → <지금>`이 붙은 넷,
// 확인 창은 `Continue`·`Go Back` 둘(순서 무관). ❯는 선택지 줄에 정확히 하나이고 선택지 줄들은 같은 칸에서 시작한다.
// 모르는 줄이 하나라도 있으면(위·아래·옆 들여쓰기의 다른 선택지, 모르는 설명·바닥 줄, 다시 나온 입력창) 거짓이다 — 알리고 막되 누르지 않는다.
// 본문 문장은 화면 폭에 따라 줄이 접히므로 줄을 이어 붙여 대조한다. 계정 창의 설명 줄은 아는 문구가 없어 있으면 누르지 않는다.
// 근거: Claude Code 2.1.333·2.1.337 실행 파일의 계정 창 코드. 문구·줄 모양이 다르면 2단계에서 멈추고 알린다.
const CONFIRM_BODY_FIRST = "Continuing this conversation in a new account shares its history, including the files that Claude read, with that account.";
const CONFIRM_BODY_SECOND = "From then on, this conversation's loops and scheduled tasks can run, and remote control, if it's on, can upload the history, even if you type nothing.";
// 2.1.334부터: 지금 로그인이 개인 구독(max·pro)이 아니면 이 문장이 더 붙는다.
const CONFIRM_BODY_ADMINS = "Its organization's admins may be able to read it.";
const COPY_BODIES = [CONFIRM_BODY_FIRST, `${CONFIRM_BODY_FIRST} ${CONFIRM_BODY_SECOND}`]
  .flatMap((body) => [body, `${body} ${CONFIRM_BODY_ADMINS}`]);
// 4번째 선택지의 확인 창 본문: 첫 문장[ + 관리자 문장] + 저장 안내. 저장 안내의 두 계정은 부르는 쪽이 계정 창의 것과 대조한다.
const REMEMBER_BODY_HEADS = [CONFIRM_BODY_FIRST, `${CONFIRM_BODY_FIRST} ${CONFIRM_BODY_ADMINS}`]
  .map((body) => `${body} You won't be asked again about sessions started as `);
const REMEMBER_BODY_TAIL = /^(.+) while you're logged in as (.+)\.$/u;
function rememberBody(text) {
  const head = REMEMBER_BODY_HEADS.find((candidate) => text.startsWith(candidate));
  const hit = head ? REMEMBER_BODY_TAIL.exec(text.slice(head.length)) : null;
  return hit ? { from: hit[1], to: hit[2] } : null;
}
const flatText = (rows) => rows.map((line) => line.trim()).join(" ").replace(/[‘’]/gu, "'").replace(/\s+/gu, " ").trim();
// titleRows: 제목이 접혀 둘째 줄까지 차지하면 2(확인 창만, accountCopyConfirm이 정한다).
function wholeBlockKnown(lines, title, kind, knownBody, titleRows = 1) {
  if (!dialogHead(lines, title)) return false;
  const rows = lines.slice(title + titleRows).filter((line) => line.trim() !== "" && !HRULE.test(line));
  let at = 0;
  if (kind === "account") {
    if (!ACCOUNT_STARTED.test(rows[0]?.trim() ?? "") || !ACCOUNT_NOW.test(rows[1]?.trim() ?? "")) return false;
    at = 2;
  }
  const isOption = (line) => {
    const text = optionText(line);
    return kind === "account"
      ? text === ACCOUNT_EXIT || text === ACCOUNT_CHANGE || ACCOUNT_COPY.test(text) || ACCOUNT_REMEMBER.test(text)
      : COPY_CONFIRM_OPTIONS.includes(text);
  };
  const body = [];
  while (at < rows.length && !isOption(rows[at])) body.push(rows[at++]);
  if (kind === "account" ? body.length > 0 : !knownBody(flatText(body))) return false;
  const options = [];
  while (at < rows.length && isOption(rows[at])) options.push(rows[at++]);
  // 선택 창 맨 아래 바닥 줄(1줄 이상) 뒤에 붙는 Claude 세션 제목 가로선(1줄)만 아는 크롬 줄로 허용한다.
  // 바닥 줄 없이 제목 가로선만 단독으로 붙은 비정상 화면은 거절한다.
  const tail = rows.slice(at);
  const footer = tail.length >= 2 && isClaudeTitleRule(tail.at(-1)) ? tail.slice(0, -1) : tail;
  if (footer.length > DIALOG_FOOTER_LINES || !footer.every(knownFooter)) return false;
  const texts = options.map(optionText);
  if (kind === "account") {
    if (texts.length !== 3 && !(texts.length === 4 && ACCOUNT_REMEMBER.test(texts[3]))) return false;
    if (texts[0] !== ACCOUNT_EXIT || texts[1] !== ACCOUNT_CHANGE || !ACCOUNT_COPY.test(texts[2])) return false;
  } else if (texts.length !== 2 || new Set(texts).size !== 2) return false;
  return options.filter((line) => /^\s*❯\s/u.test(line)).length === 1 && new Set(options.map(optionColumn)).size === 1;
}

// ---- Claude 계정 창 ----
// 근거: Claude Code 2.1.329~2.1.337 실행 파일의 계정 창 코드(`~/.local/share/claude/versions/<판>`,
// 문자열 `This session belongs to another`)와
// 2026-12-01 실측 화면 두 장(tests/fixtures/choice-dialog-screens.mjs). 화면 모양:
//   ────────────────                                    ← 가로선(위는 빈 줄)
//   This session belongs to another account            ← 제목(`organization`인 변형도 있다)
//   Started as    <처음 계정>
//   Logged in as  <지금 계정>                           ← API 키 로그인이면 `Using         <값>`
//   [설명 줄 0개 이상]
//   ❯ Exit Claude Code                                  ← 항상 첫 선택지
//     Change login                                      ← 로그인을 바꿀 수 있을 때만
//     Copy to <지금 계정> and continue                  ← 복사할 수 있을 때만
//     Continue, and don't ask again for <처음> → <지금>  ← 2.1.337부터, 두 계정 모두 구독 로그인일 때(실측은 ❯가 이 줄에 있었다)
//   Enter to confirm · Esc to exit                      ← 바닥 줄. 밀려 들어온 글·키를 버린 뒤에는 `Not answered yet · …`로 바뀐다
// 판정(모두 참일 때만): 제목이 줄 전체이고 제목 위 모양이 창이고(dialogHead), 바로 아래 두 줄이 계정 줄이고, `Exit Claude Code`로 시작하는
// 선택 목록(글자 시작 칸이 같은 줄들, ❯ 표시는 정확히 하나)이 있고, 목록 아래에는 바닥 줄 2줄까지만 온다.
// 코드 인용 안, 창 안에 일하는 표시·응답 머리표가 있는 화면, 목록 아래에 입력창(❯ 줄)이 다시 나온 화면, 닫히지 않은 도구 출력·인용 안의
// 창 모양은 아니다.
const ACCOUNT_TITLE = /^This session belongs to another (account|organization)$/u;
const ACCOUNT_STARTED = /^Started as\s+(\S.*)$/u;
const ACCOUNT_NOW = /^(Logged in as|Using)\s+(\S.*)$/u;
const ACCOUNT_EXIT = "Exit Claude Code";
const ACCOUNT_CHANGE = "Change login";
const ACCOUNT_COPY = /^Copy to (\S.*) and continue$/u;
// 4번째 선택지. 줄의 모양만 이 정규식으로 알아보고, 두 계정이 계정 줄과 같은지는 줄 전체 글자 비교(rememberLine)로 본다.
const ACCOUNT_REMEMBER = /^Continue, and don't ask again for \S.* → \S.*$/u;
export const rememberLine = (from, to) => `Continue, and don't ask again for ${from} → ${to}`;
const ACCOUNT_OPTION_LINES = 6;

// 반환: 계정 창이 아니면 null. 맞으면
//   { differsBy, started, nowLabel, now, options: [글자…], marked: ❯가 있는 선택지 번호(0부터), copy: Copy 줄 정보 또는 null,
//     remember: 4번째 줄 { index } 또는 null, rememberMismatch, strict, fingerprint }
// copy는 `Copy to <X> and continue` 줄이 정확히 하나일 때만 { index, account }이다(없거나 둘 이상이면 null).
// strict: 덩어리 전체가 아는 줄뿐이고 선택지가 정확히 셋(또는 4번째까지 넷)이며(wholeBlockKnown), 4번째 줄이 있으면 그 두 계정이
// 계정 줄과 같다. 거짓이어도 계정 창으로 알리지만, 자동 선택은 참일 때만 누른다. rememberMismatch: 모양은 맞는데 4번째 줄의 계정만 다르다.
// fingerprint는 제목·계정 줄·선택지 글자의 지문이다(❯ 위치는 넣지 않는다 — 사람이 ❯만 옮겨도 같은 창이다).
export function accountSwitchDialog(screen) {
  const shown = screenLines(screen);
  const title = shown.findLastIndex((line) => ACCOUNT_TITLE.test(line.trim()));
  if (title < 0 || insideFence(shown, title) || !dialogHead(shown, title)) return null;
  const shownRows = stripTrailingTitleRule(shown.slice(title + 1).filter((line) => line.trim() !== ""));
  if (shownRows.some((line) => FENCE.test(line) || isWorkingLine(line) || TRANSCRIPT_HEAD.test(line))) return null;
  const started = ACCOUNT_STARTED.exec(shownRows[0]?.trim() ?? "");
  const now = ACCOUNT_NOW.exec(shownRows[1]?.trim() ?? "");
  if (!started || !now) return null;
  const from = started[1].trim(), to = now[2].trim();
  // 접힌 선택지는 걸러 내기 전의 화면 줄에서 먼저 이어 붙이고, 이후 모든 판독은 이 한 줄 목록만 본다.
  const lines = foldedLines(shown, title + 1, { from, to });
  const rows = stripTrailingTitleRule(lines.slice(title + 1).filter((line) => line.trim() !== ""));
  const first = rows.findIndex((line, i) => i > 1 && optionText(line) === ACCOUNT_EXIT);
  const block = first < 0 ? null : optionBlock(rows, first);
  if (!block || block.options.length > ACCOUNT_OPTION_LINES) return null;
  const { options, marked } = block;
  const copies = options.map((text, index) => ({ index, account: ACCOUNT_COPY.exec(text)?.[1] ?? null })).filter((c) => c.account);
  const rememberAt = options.findIndex((text) => ACCOUNT_REMEMBER.test(text));
  const shape = wholeBlockKnown(lines, title, "account");
  const rememberMismatch = shape && rememberAt >= 0 && options[rememberAt] !== rememberLine(from, to);
  // 방어: 선택지가 셋이거나(Copy), 넷이고 4번째가 remember일 때만 누를 수 있다(선택 목록과 전체 일치 검사가 엇갈린 화면은 막는다).
  const listOk = options.length === 3 || (options.length === 4 && rememberAt === 3);
  return {
    differsBy: ACCOUNT_TITLE.exec(lines[title].trim())[1], started: from, nowLabel: now[1], now: to,
    options, marked, wrapped: lines.length !== shown.length, copy: copies.length === 1 ? copies[0] : null,
    remember: rememberAt < 0 ? null : { index: rememberAt }, rememberMismatch,
    strict: shape && listOk && !rememberMismatch,
    fingerprint: digest([lines[title].trim(), started[1].trim(), now[1], now[2].trim(), ...options].join("\n")),
  };
}

// ---- 계정 창 2단계: 복사 확인 창 ----
// 계정 창에서 `Copy to <X> and continue`를 고르면 바로 복사하지 않고 같은 자리에 확인 창이 뜬다(같은 실행 파일 코드):
//   Copy this session to <X>?                           ← 4번째 선택지의 확인 창은 `Continue this session as <X>?`
//   Continuing this conversation in a new account shares its history, …
//     Continue
//   ❯ Go Back                                           ← 기본 선택은 Go Back이다
// 판정: 제목이 줄 전체이고, 화면 끝 쪽에 선택지가 `Continue`·`Go Back` 둘뿐인 목록(❯ 하나)이 있고, 그 아래 바닥 줄은 2줄까지다.
// 반환: 아니면 null. 맞으면 { account, options: ['Continue','Go Back'] 순서 그대로, marked, strict }.
// 4번째 선택지의 확인 창이면 kind: 'remember'와 approval(본문에 적힌 { from, to }, strict가 아니면 null)이 더 붙는다. 복사 창은 둘 다 없다.
// strict: 덩어리 전체가 아는 줄뿐이고 선택지가 정확히 둘이다(wholeBlockKnown — 위·아래·옆 어디에든 세 번째 선택지나 모르는 줄이 있으면 거짓).
//   자동 선택은 strict일 때만 누른다. 감시기 전송을 막는 쪽(choiceDialog)은 strict가 아니어도 창으로 본다.
const COPY_CONFIRM_TITLE = /^Copy this session to (\S.*)\?$/u;
const REMEMBER_CONFIRM_TITLE = /^Continue this session as (\S.*)\?$/u;
const isConfirmTitle = (line) => COPY_CONFIRM_TITLE.test(line.trim()) || REMEMBER_CONFIRM_TITLE.test(line.trim());
// 제목이 폭 때문에 둘째 줄로 접힐 수 있다: 첫 줄은 제목 머리말(`Copy this session to`·`Continue this session as`)로 시작하고,
// 바로 아래 줄(빈 줄 아님)이 같은 들여쓰기이며, 둘을 공백 하나로 이은 글이 제목 꼴과 줄 전체로 맞을 때만 제목이다. 반환: 제목 글 또는 null.
const CONFIRM_TITLE_HEADS = ["Copy this session to", "Continue this session as"];
function foldedConfirmTitle(lines, at) {
  const first = lines[at]?.trim() ?? "", next = lines[at + 1];
  // 첫 줄은 머리말뿐이어야 한다. 첫 줄에 계정 글자가 있으면 공백으로 이은 계정 전체가 이메일 꼴일 수 없다(표시명이다).
  if (!CONFIRM_TITLE_HEADS.includes(first)) return null;
  if (next === undefined || next.trim() === "" || !/^ *\S/u.test(next) || !/^ *\S/u.test(lines[at])
    || indentOf(next) !== indentOf(lines[at])) return null;
  // 그래서 계정 전체가 둘째 줄의 `<이메일>?`이다(`❯`로 시작하는 줄 등 장식은 제목 조각이 될 수 없다).
  const account = /^(.+)\?$/u.exec(next.trim())?.[1] ?? "";
  return EMAIL_FULL.test(account) ? `${first} ${next.trim()}` : null;
}
const COPY_CONFIRM_OPTIONS = ["Continue", "Go Back"];
export function accountCopyConfirm(screen) {
  const lines = screenLines(screen);
  const title = lines.findLastIndex((line, at) => isConfirmTitle(line) || foldedConfirmTitle(lines, at) !== null);
  if (title < 0 || insideFence(lines, title)) return null;
  const folded = foldedConfirmTitle(lines, title);
  const titleText = folded ?? lines[title].trim(), titleRows = folded === null ? 1 : 2;
  const rows = stripTrailingTitleRule(lines.slice(title + titleRows).filter((line) => line.trim() !== ""));
  if (rows.some((line) => FENCE.test(line) || isWorkingLine(line) || TRANSCRIPT_HEAD.test(line))) return null;
  const first = rows.findIndex((line) => COPY_CONFIRM_OPTIONS.includes(optionText(line)));
  const block = first < 0 ? null : optionBlock(rows, first);
  if (!block || block.options.length !== 2 || !COPY_CONFIRM_OPTIONS.every((text) => block.options.includes(text))) return null;
  const copyTitle = COPY_CONFIRM_TITLE.exec(titleText);
  let approval = null;
  const knownBody = copyTitle ? (text) => COPY_BODIES.includes(text) : (text) => Boolean(approval = rememberBody(text));
  // 확인 창 전체에서 ❯는 제목 줄을 포함해 정확히 하나여야 한다.
  const cursors = lines.slice(title).filter((line) => /^\s*❯/u.test(line)).length;
  const strict = wholeBlockKnown(lines, title, "confirm", knownBody, titleRows) && cursors === 1;
  const account = (copyTitle ?? REMEMBER_CONFIRM_TITLE.exec(titleText))[1].trim();
  return { account, options: block.options, marked: block.marked, strict, ...(titleRows === 2 ? { wrapped: true } : {}),
    ...(copyTitle ? {} : { kind: "remember", approval: strict ? approval : null }) };
}
export const confirmKind = (confirm) => confirm.kind ?? "copy";

// ---- 진단 표본 ----
// 자동 선택이 본 화면에서 남길 글(원칙 D). 화면 글자를 남기는 것은 누를 수 있는 모양(strict — 덩어리의 모든 줄이 아는 줄)인 계정 창·복사 확인 창뿐이고,
// 그때도 제목부터 끝까지만이다(창 밖의 대화 글은 버린다). 그 밖의 화면(누르기를 거절한 창, 못 알아본 화면)은 글자를 지운 모양만 남긴다 —
// 줄 수·들여쓰기·❯ 표시·기호와, 창에서 아는 문구(제목·선택지·바닥 줄)의 고정 글자만 그대로다.
// 메일 주소 꼴은 어느 쪽이든 `<계정>`으로 가린다(계정은 원장의 from/to에 따로 있다).
const SAMPLE_LINES = 30;
const SHAPE_LINES = 20;
// 아는 문구는 고정된 글자만 남긴다: 계정·값이 들어가는 자리(제목의 계정, 계정 줄의 값, Copy 줄의 계정, 버린 키 표시의 한 낱말)는
// 그 줄이 창의 줄이 아니라 같은 말로 시작하는 대화 글일 수도 있으므로 늘 `<계정>`·`…`으로 바꾼다.
const KNOWN_PHRASES = [
  [ACCOUNT_TITLE, (m) => m[0]],
  [COPY_CONFIRM_TITLE, () => "Copy this session to <계정>?"],
  [/^(Started as|Logged in as|Using)\s/u, (m) => `${m[1]} <계정>`],
  [ACCOUNT_COPY, () => "Copy to <계정> and continue"],
  [ACCOUNT_REMEMBER, () => rememberLine("<계정>", "<계정>")],
  [REMEMBER_CONFIRM_TITLE, () => "Continue this session as <계정>?"],
  [/^(?:Exit Claude Code|Change login|Continue|Go Back)$/u, (m) => m[0]],
  [CLAUDE_FOOTERS[0], (m) => m[0]],
  [CLAUDE_FOOTERS[1], (m) => m[0]],
];
// 줄이 아는 문구면 고정 글자로 바꾼 줄(들여쓰기·❯ 유지), 아니면 null.
function fixedPhrase(line) {
  const text = optionText(line);
  for (const [phrase, keep] of KNOWN_PHRASES) {
    const hit = phrase.exec(text);
    if (hit) return `${line.slice(0, line.length - line.trimStart().length)}${/^\s*❯\s/u.test(line) ? "❯ " : ""}${keep(hit)}`;
  }
  return null;
}
function shapeOf(line) {
  return fixedPhrase(line) ?? maskEmail(line, "\u0000").replace(/[\p{L}\p{N}]/gu, "x").replace(/\u0000/gu, "<계정>");
}
export function dialogSample(screen) {
  const lines = screenLines(screen);
  // 4번째 선택지의 확인 창은 본문 문장에 계정이 적혀 있어(줄이 접히면 가릴 수 없다) 글자를 남기지 않는 쪽으로 보낸다.
  // 접힌 줄이 이어 붙은 창(wrapped)은 접힌 조각에 계정 글자가 나뉘어 있어 고정 문구로 못 바꾼다 — 글자를 지운 모양만 남긴다.
  const confirm = accountCopyConfirm(screen), account = accountSwitchDialog(screen);
  const plainStrict = (account?.strict && !account.wrapped)
    || (confirm?.strict && !confirm.wrapped && confirmKind(confirm) === "copy");
  if (plainStrict) {
    // strict 덩어리의 줄은 모두 아는 종류다. 아는 문구는 고정 글자로 그리고(계정·값 자리는 `<계정>` — 메일 주소 꼴이 아닌 계정 이름도 남기지 않는다),
    // 그 밖의 줄은 화이트리스트로 대조한 본문 문장의 조각뿐이라 그대로 둔다.
    const title = lines.findLastIndex((line) => ACCOUNT_TITLE.test(line.trim()) || COPY_CONFIRM_TITLE.test(line.trim()));
    return lines.slice(title, title + SAMPLE_LINES)
      .map((line) => (isClaudeTitleRule(line) ? "──── <세션제목> ─" : fixedPhrase(line) ?? scrubAccount(line)))
      .join("\n");
  }
  return lines.slice(-SHAPE_LINES).map(shapeOf).join("\n");
}

// ---- 일반 선택 창 ----
// 화면의 비지 않은 마지막 줄이 선택 창 바닥 줄이고, 그 바로 위(빈 줄만 건너) 붙은 덩어리가 선택 목록일 때다.
// 선택 목록: 표시(❯ ❭ › >)가 붙은 줄이 정확히 하나이고, 같은 덩어리에 다른 선택지 줄(글자가 표시 칸 또는 표시 뒤 글자 칸에서 시작)이
// 하나 이상 있다. 덩어리는 빈 줄·가로선에서 끊는다(제목·설명은 보지 않는다).
// 바닥 줄 꼴: claude는 위 CLAUDE_FOOTERS다. devin·omo·omp 꼴은 카단에 실측 표본이 없다(로티 rules.rs의 화면 규칙 시험 문자열을 참고해 적었다 —
// 표본을 얻으면 고친다).
const CHOICE_FOOTERS = [
  ...CLAUDE_FOOTERS,
  /^↑↓ select\s*[·•]\s*↵ confirm\s*[·•]\s*esc cancel$/u,
  /^↓↑ to select\s*[·•]\s*↵ to choose\s*[·•]\s*esc to quit$/u,
  /^Enter select\s*[·•]\s*n note\s*[·•]\s*↑\/↓ move\s*[·•]\s*Esc cancel$/u,
  /^↑↓ navigate\s+enter select\s+esc cancel$/u,
];
const RULE = /^[\s─━═╭╮╰╯│┌┐└┘┼├┤┬┴-]*$/u;
const CHOICE_REGION_LINES = 20;

// 반환: 아니면 null. 맞으면 { fingerprint, line }. fingerprint에는 ❯ 위치가 들어간다 — 사람이 목록을 움직이면 다른 지문이다.
// line은 경보에 싣는 한 줄(고른 선택지 + 바닥 줄, 계정 주소 꼴은 지움).
export function genericChoiceDialog(screen) {
  const lines = screenLines(screen);
  const last = lines.length - 1;
  if (last < 2 || !CHOICE_FOOTERS.some((footer) => footer.test(lines[last].trim()))) return null;
  let end = last - 1;
  while (end >= 0 && lines[end].trim() === "") end--;
  let from = end;
  while (from > 0 && end - from + 1 < CHOICE_REGION_LINES && !RULE.test(lines[from - 1])) from--;
  if (end < 0 || RULE.test(lines[end])) return null;
  const region = lines.slice(from, end + 1);
  if (insideFence(lines, from) || region.some((line) => FENCE.test(line) || isWorkingLine(line) || TRANSCRIPT_HEAD.test(line))) return null;
  const marked = region.map((line) => MARK.exec(line)).filter(Boolean);
  if (marked.length !== 1) return null;
  const markColumn = marked[0][1].length;
  const textColumn = region.find((line) => MARK.test(line)).indexOf(marked[0][3], markColumn + 1);
  const sibling = region.some((line) => !MARK.test(line) && [markColumn, textColumn].includes(indentOf(line)));
  if (!sibling) return null;
  return { fingerprint: digest([...region, lines[last].trim()].join("\n")),
    line: scrubAccount(`${marked[0][3]} / ${lines[last].trim()}`) };
}

// ---- 화면 끝의 창 제목과 정상 입력창 ----
// 정상 입력창: 줄 첫 칸의 ❯ 줄이 가로선(위쪽은 Claude 세션 제목 가로선 포함) 두 줄 바로 사이에 있고(추천 문구·쓰던 글이 있어도 된다),
// 그 아래 바닥글 8줄까지가 화면 끝이다(Claude 입력칸 모양, docs/flows.md "입력칸 추천 문구"와 같은 기준).
// 바닥글 자리에 응답·도구 줄이나 또 다른 ❯ 줄이 있으면 아니다.
// 뷰포트 잘림을 감안한 코드 울타리 판정(CommonMark 4.5 근거).
// 보이는 화면만 읽을 때는 위쪽 코드 블록의 시작 울타리가 스크롤 밖으로 잘려 닫는 맨 울타리(```)만 남을 수 있다.
// CommonMark에서 닫는 울타리는 정보 문자열이 붙을 수 없으므로, 정보 문자열이 붙은 명시적 시작 울타리(예: ```text, ~~~md)가
// 같은 문자·같은 길이 이상의 닫는 맨 울타리로 닫히지 않은 경우만 '열린 코드 블록 안'으로 판정한다.
// 닫힌 코드 블록(맨 울타리·언어 울타리 모두) 안 인용 입력창은 아래쪽 composerBoxAt의 바닥글 FENCE 검사로 거절한다.
// 받아들인 경계: 시작 울타리가 정보 문자열 없는 맨 ```이고 닫는 울타리도 아직 그려지지 않은 경우는
// 스크롤로 잘린 닫는 맨 울타리와 보이는 화면만으로 구별할 수 없어, 닫는 맨 울타리 오탐(result-unconfirmed) 방지를 우선한다.
const insideOpenExplicitFence = (lines, end) => openFenceAt(lines, end, true) !== null;

const COMPOSER_FOOTER_LINES = 8;
// 세션 제목이 길어 폭을 채우면 Claude는 제목 가로선을 앞 가로선 1칸(`─ 제목 ─`)으로 그린다(2026-12-03 실측: 계정 창 자동 선택의 오판 원인).
// 공용 isClaudeTitleRule은 앞 2칸 이상만 받고 한도 감지와 같이 쓰여서 건드리지 않고, 입력창 상자 찾기에서만 이 모양을 더 받는다.
// 입력창 `❯` 줄 바로 위 한 줄에 대해서만 부른다(본문 중간의 `─ … ─` 줄은 이 자리가 아니면 쓰이지 않는다).
const ONE_DASH_TITLE_RULE = /^[─━] (\S.*?) [─━]+\s*$/u;
const ONE_DASH_BAD_START = /^(?:[❯›>⏺•⎿]|```|~~~|\d+[.)]\s)/u;
const isOneDashTitleRule = (line) => {
  const hit = ONE_DASH_TITLE_RULE.exec(String(line ?? ""));
  return Boolean(hit && !ONE_DASH_BAD_START.test(hit[1]) && /[^\s─━…]/u.test(hit[1]));
};
function composerBoxAt(lines) {
  for (let at = lines.length - 2; at >= 1; at--) {
    if (!/^❯(?:\s|$)/u.test(lines[at])
      || !(HRULE.test(lines[at - 1]) || isClaudeTitleRule(lines[at - 1]) || isOneDashTitleRule(lines[at - 1]))
      || !HRULE.test(lines[at + 1])) continue;
    if (insideOpenExplicitFence(lines, at)) continue;
    const footer = lines.slice(at + 2).filter((line) => line.trim() !== "");
    return footer.length <= COMPOSER_FOOTER_LINES
      && !footer.some((line) => PROMPT_LINE.test(line) || TRANSCRIPT_HEAD.test(line) || HRULE.test(line) || FENCE.test(line)) ? at : -1;
  }
  return -1;
}
// 제목은 줄 앞머리의 고정 글자로 본다(뒤가 잘렸거나 그리다 만 제목도 제목이다).
const TITLE_PREFIXES = ["This session belongs to another", "Copy this session to", "Continue this session as"];
const TITLE_KINDS = ["account", "copy", "remember"];
const CONFIRM_LINES = { copy: "Copy this session to <계정>?", remember: "Continue this session as <계정>?" };
const isDialogTitle = (line) => TITLE_PREFIXES.some((prefix) => line.trim().startsWith(prefix));
// 창이 남긴 줄: 제목(앞머리), 계정 줄, 선택지. 성공 판정(원칙 C)에서 "창의 흔적이 화면에 없다"를 볼 때 쓴다.
const isDialogRemnant = (line) => {
  const text = optionText(line);
  return isDialogTitle(line) || ACCOUNT_STARTED.test(text) || /^Logged in as\s/u.test(text)
    || text === ACCOUNT_EXIT || text === ACCOUNT_CHANGE || ACCOUNT_COPY.test(text) || ACCOUNT_REMEMBER.test(text)
    || COPY_CONFIRM_OPTIONS.includes(text);
};
// 다른 실행기의 입력창(codex `›`, devin `❭`, agy의 빈 `>`)이나 응답·도구 줄 머리표. 제목 아래에 이런 줄이 있으면 그 화면은 Claude의 창이 아니라
// 창 문구를 출력·인용한 화면이다(Claude의 창은 그런 줄 없이 화면 끝까지 이어진다).
const NOT_CLAUDE_DIALOG = new RegExp(`^\\s*[›❭](?:\\s|$)|^\\s*>\\s*$|${TRANSCRIPT_HEAD.source}`, "u");
const DIALOG_BLOCK_LINES = 20;
// 원칙 B: 화면 끝 덩어리에 계정 창·확인 창 제목이 보이는가. 구조(선택지 수·바닥 줄·계정 줄)는 보지 않는다 — 그리다 만 창, 모르는 줄이 낀 창,
// 선택지가 다른 창도 사람의 선택을 기다리는 창일 수 있다. "화면 끝 덩어리"의 한계: 제목 아래가 비지 않은 줄 20줄 이하이고, 그 안에
// 정상 입력창(Claude)·다른 실행기의 입력창·응답이나 도구 줄 머리표가 없다. 그런 줄이 있으면 지나간 글·인용·다른 실행기의 화면이다. 코드 인용 안도 아니다.
function dialogTitleAtEnd(lines) {
  const title = lines.findLastIndex(isDialogTitle);
  if (title < 0 || insideFence(lines, title) || composerBoxAt(lines) > title) return null;
  const below = lines.slice(title + 1).filter((line) => line.trim() !== "");
  if (below.length > DIALOG_BLOCK_LINES || below.some((line) => NOT_CLAUDE_DIALOG.test(line) || FENCE.test(line))) return null;
  const kind = TITLE_KINDS[TITLE_PREFIXES.findIndex((prefix) => lines[title].trim().startsWith(prefix))];
  return { title, kind };
}
// 원칙 C: 창이 닫히고 평소 화면으로 돌아왔다는 긍정 근거. 화면에 창의 흔적(제목 — 잘린 것 포함 —, 계정 줄, 선택지 줄)이 한 줄도 없고
// (입력창 위에 남은 것도 안 된다) 화면 끝이 정상 입력창이다. 이 함수는 작업 표시(회전 줄·경과 시계)를 근거로 쓰지 않는다 — 창 위에 남은 옛 표시와
// 가를 수 없고, Claude는 일하는 동안에도 입력창을 그린다. 대화 글이 창 문구를 한 줄로 그대로 담고 있으면 성공도 확인하지 못한다(실패 쪽으로 틀린다).
// 입력창이 아직 안 그려진 채 곧바로 일을 이어 가는 화면은 src/account-copy.mjs가 noDialogTrace(아래) + 일하는 표시로 따로 본다(2026-12-03).
export function noDialogTrace(screen) {
  return !screenLines(screen).some(isDialogRemnant);
}
// 화면의 "지금 마지막 출력 줄": 입력창 상자가 있으면 그 위, 없으면 화면 전체에서 빈 줄·가로선(HRULE)을 뺀 마지막 줄(없으면 null).
// 세션 제목 줄(2칸·1칸)은 입력창 상자를 찾았고 그 상자 바로 위 한 줄일 때만 건너뛴다(composerBoxAt이 제목으로 인정하는 자리와 같다).
// 상자가 없으면 제목 모양 줄도 출력 줄로 본다 — 진행 줄이 아니라서 확인 실패 쪽이다(놓침 없음, 5ab8e7c8-1).
// 입력창 아래 바닥글은 보지 않는다. 진행 줄(readStatusLine이 일하는 중으로 보는 줄)이 이 줄일 때만 "지금도 일하는 중"이다 —
// 진행 줄 아래에 더 새 출력(정지·오류 문구, 끝난 줄 등)이 있으면 그 진행 줄은 지나간 것이다(2026-12-03 검수 fdfc891b-1).
export function lastOutputLine(screen) {
  const lines = screenLines(screen);
  const box = composerBoxAt(lines);
  const above = box >= 0 ? lines.slice(0, box) : lines;
  let end = above.length - 1;
  if (box >= 0 && end >= 0 && (isClaudeTitleRule(above[end]) || isOneDashTitleRule(above[end]))) end--;
  for (let at = end; at >= 0; at--) {
    if (above[at].trim() === "" || HRULE.test(above[at])) continue;
    return above[at];
  }
  return null;
}
export function normalPromptAtEnd(screen) {
  const lines = screenLines(screen);
  return !lines.some(isDialogRemnant) && composerBoxAt(lines) >= 0;
}

// 감시가 쓰는 한 판정(경보와, 감시기가 글을 넣지 않을 창). 누르는 판정보다 넓다: 계정 창, 복사 확인 창(strict가 아니어도),
// 화면 끝에 계정 창·확인 창 제목만 보이는 화면(구조가 맞지 않아도 — 원칙 B), 일반 선택 창.
// 한도 선택 메뉴(claude-limit-menu.mjs)와 폴더 신뢰 창(claude·agy, floor-tmux.mjs)은 각자의 경로가 맡으므로 여기서 집지 않는다
// (바닥 줄 `Enter to confirm · Esc to cancel`이 겹친다).
// 반환: 아니면 null. 맞으면 { kind: 'account' | 'generic', fingerprint, line, account?: accountSwitchDialog 결과 }.
// 원칙 E(2026-12-01 3라운드 재검수 뒤) — **계정 창 종류는 제목으로 정한다**: 화면 끝 덩어리에 계정 창 제목이나 그 2단계 확인 창 제목이 보이면
// 구조가 완전하든 아니든(계정 줄·선택지가 덜 그려졌거나, 선택지 수가 다르거나, 확인 창이 그대로 남아 있거나) kind는 'account'다 — 감시는
// 처음 본 주기에 계정 경보(직속 감독 + 사용자 묶음)를 낸다. account 칸은 구조까지 읽힌 계정 창일 때만 있다. 누를지는 여기서 정하지 않는다
// (자동 선택이 다시 읽어 원칙 A의 strict일 때만 누른다). line에 계정은 싣지 않는다.
export function choiceDialog(screen) {
  if (typeof screen !== "string") return null;
  const account = accountSwitchDialog(screen);
  if (account) return { kind: "account", fingerprint: account.fingerprint, line: `This session belongs to another ${account.differsBy}`, account };
  const confirm = accountCopyConfirm(screen);
  if (confirm) {
    const kind = confirmKind(confirm);
    return { kind: "account", fingerprint: digest([`${kind}-confirm`, ...confirm.options, confirm.marked].join("\n")),
      line: `${CONFIRM_LINES[kind]} / ${confirm.options[confirm.marked]}` };
  }
  // 제목만 보이는 화면(구조가 맞지 않아도). 일반 선택 창 판정보다 먼저 본다 — 바닥 줄과 목록이 있어도 제목이 계정 창이면 계정 창 종류다.
  const lines = screenLines(screen);
  const shown = dialogTitleAtEnd(lines);
  if (shown) {
    return { kind: "account", fingerprint: digest(["dialog-title", ...lines.slice(shown.title).map(shapeOf)].join("\n")),
      line: `${CONFIRM_LINES[shown.kind] ?? "This session belongs to another account"} 창(모양 확인 안 됨)` };
  }
  // 바닥 줄부터 본다(대부분의 화면은 여기서 끝난다). 맞을 때만 다른 경로가 맡는 창인지 확인한다.
  const generic = genericChoiceDialog(screen);
  if (!generic || claudeLimitMenu(screen) || hasTrustPrompt(screen) || hasAgyTrustPrompt(screen)) return null;
  return { kind: "generic", ...generic };
}
