// 화면 맨 아래 상태 줄로 '일하는 중 / 멈춤 / 애매함'을 가른다 (kadan/work-watch-status-line).
// 변화 지문(normalizeForChange)은 숫자를 지워 일하는 화면도 '변화 없음'으로 만든다(#187). 그 뜻은 바꾸지 않고,
// 이 모듈이 정규화 전 원래 화면의 아래쪽만 따로 읽는다.
// 표본 근거: 감시AI 관찰 자료(codex 0.163 일하는 중·입력 대기·끊김, claude 입력 대기)와 claude 2.1.302 일하는 중 실제 화면 2장.
// claude 일하는 중 모양은 감독이 자기 세션에서 뜬 실제 화면 두 장으로 맞췄다.
import {waitingLetters} from './mailbox-queries.mjs';
import {isAnswerWaiting} from './mailbox-state.mjs';
import { anyStopWordInBottom, phraseOfLine } from "./watch-stop-phrases.mjs";
import { claudeLimitMenu, hasLimitMenuText } from "./claude-limit-menu.mjs";
import { CLAUDE_WORKING_WORDS, claudeLimitLine, clocklessProgressAbove, joinNoticeRows } from "./claude-limit-line.mjs";

// (b) 멈춤 경보의 코드 기본값. 감시 주기 60초, 정체 기본 5분보다 짧게 둔다. 프로필 키는 더하지 않는다.
export const IDLE_STOP_AFTER_MS = 4 * 60_000;
// 백그라운드 셸 표시가 있는 빈 입력창을 정당한 대기로 보는 상한. 시험·빌드를 백그라운드로 기다리는 역할의 헛경보를 줄이되,
// 끝나지 않는 백그라운드(띄워 둔 서버 등)를 영원히 가리지 않게 이 시간이 지나면 지금처럼 멈춤을 낸다.
export const BACKGROUND_GRACE_MS = 30 * 60_000;

const BOTTOM_LINES = 14;
// 일하는 표시는 화면 끝 14줄에 더해, 그 14줄 안의 마지막 입력 줄 위로 이만큼은 항상 찾는다(범위는 넓어지기만 한다).
// 입력칸 아래 바닥글이 길면(8줄까지 입력칸으로 본다 — ghost-text.mjs) 끝 14줄이 입력 줄 위를 거의 못 봐서, 회전 줄이 남은
// 화면이 idle로 읽혔다(PR #374 검수 F1). 바닥글 3줄인 보통 화면에서 끝 14줄은 입력 줄 위 9줄(14 − 바닥글 3 − 아래 가로줄 1
// − 입력 줄 1)을 본다. 실측 사본(바닥글 3~4줄)은 8~9줄이다. 그보다 좁아지지 않게 10으로 둔다.
const ABOVE_INPUT_LINES = 10;
const INPUT_SYMBOL = /^\s*[❯›>]/u;
const CLOCK_TEXT = /^(?:(\d+)h\s+)?(?:(\d+)m\s+)?(\d+)s$/u;
// 아래 식들은 빈칸이 아주 긴 줄에서도 선형이어야 한다: 같은 빈칸을 나눠 가질 수 있는 두 반복을 이웃해 두지 않는다
// (이웃하면 제곱 시간이 든다. tests/status-line-linear.test.mjs). 그래서 시계 묶음에는 뒤 공백이 남고, 쓰는 쪽이 뗀다.
// codex 0.163: `• Working (5m 12s • esc to interrupt)` 뒤에 `· 1 background terminal running …`이 붙을 수 있다.
const CODEX_WORKING = /^\s*•\s*Working\s*\(([^()•]*)•[^()]*esc to interrupt/iu;
// claude 2.1.302 일하는 중(실제 표본 2장): `✢ Grooving… (32s · ↓ 1.7k tokens)` — 회전 기호 + 동사 + `…` + `(시계 · …)`.
// `esc to interrupt`는 없고, 일하는 동안에도 빈 `❯` 입력창이 보인다. 회전 기호는 `✢`에서 `·`로 바뀌며 돈다.
// 끝난 턴(`✻ Cogitated for 3m 44s`, `Brewed for 11s · done 1:48 AM`)은 `…`과 괄호가 없어 걸리지 않는다.
// 여기는 낱말 하나(120자까지)만 받는다. 낱말이 둘 이상인 줄은 CLAUDE_WORKING_WORDS가 더 좁은 모양으로 받는다.
const CLAUDE_WORKING = /^\s*[✻✶✳✢✽·*⏺]\s+\S{1,120}(?:…|\.\.\.)\s*\(([^()·]*)[·)]/u;
// 도구 실행 줄 `⎿  Running… (4s)`: 도구가 도는 동안 회전 줄 없이 이 줄과 빈 `❯`만 보일 수 있다(검수 F1).
// 시계가 늘면 (a) 일하는 중, 아니면 (c) 애매함이다. 이 줄이 있으면 빈 입력창만 보고 idle로 확정하지 않는다.
const CLAUDE_TOOL_RUNNING = /^\s*⎿\s+Running(?:…|\.\.\.)\s*\(([^()·]*)[·)]/u;
const CODEX_INPUT = /^\s*›\s*(?:Ask Codex to do anything\s*)?$/u;
// 백그라운드 셸 표시(감시AI 관찰 자료의 실제 화면에서 확인한 모양만 둔다. 추측으로 넣지 않는다).
// 표시는 실행기가 상태를 찍는 자리에서만 읽는다. 답 본문·인용·예시에 같은 글자가 있어도 표시가 아니다(애매하면 표시가 아닌 쪽 = 지금처럼 멈춤).
// claude: 끝난 턴 요약 줄 `✻ Cooked for 24s · done 7:41 PM · 3 shells still running`(화면 감시를 켜 두면 `1 monitor still running`).
//         줄 첫 칸에서 시작하고(답 본문은 들여 쓴다)
//         `· done …` 구간이 있으며, 그 줄과 입력 줄 사이에는 빈 줄·가로줄만 있다(지금 턴의 요약 줄이다).
// codex: 입력칸 바로 위의 단독 상태 줄 `  2 background terminals running · /ps to view · /stop to close`(숫자로 시작, 꼬리가 `· /ps`로 이어짐,
//        입력 줄까지 빈 줄뿐), 또는 줄 첫 칸의 상태 머리줄 `• Waiting for background terminal (5m 12s • esc to interrupt) · 1 background terminal running · …`
//        (경과 시계 괄호 바로 뒤에 표시가 붙고, 그 아래에 다른 `•` 줄이 없다).
// 실행기 문구가 바뀌어 못 읽으면 표시 없음으로 본다(지금처럼 멈춤이 나는 쪽).
const CLAUDE_BACKGROUND = /^[✻✶✳✢✽]\s+\S+\s+for\s[^·]+·\s*done\s[^·]*·\s*(\d+)\s+(shell|monitor)s?\s+still\s+running\s*$/u;
// 실제 화면의 단독 줄은 모두 빈 줄 아래, 들여쓰기 2칸, 꼬리 전체였다. 그 모양만 읽는다(답 본문에 이어 적은 인용·잘린 인용은 표시가 아니다).
const CODEX_BACKGROUND_LINE = /^ {2}(\d+)\s+background\s+terminals?\s+running\s+·\s+\/ps to view\s+·\s+\/stop to close\s*$/u;
const CODEX_BACKGROUND_HEADER = /^•\s+\S.*\((?:\d+h\s+)?(?:\d+m\s+)?\d+s\s*•\s*esc to interrupt\)\s*·\s*(\d+)\s+background\s+terminals?\s+running\b/iu;
const BLANK_OR_RULE = /^[\s─━]*$/u;
// claude가 요약 줄과 입력 줄 사이에 띄우는 세션 평가 설문 두 줄(실제 화면에서 확인한 문구 그대로). 답 본문이 아니라 화면 요소다.
const CLAUDE_SURVEY = /^● How is Claude doing this session\?|^\s+1: Bad\s+2: Fine\s+3: Good\s+0: Dismiss\s*$/u;
const CLAUDE_INPUT = /^\s*[❯>]\s*$/u;
// agy 1.5.10: 일하는 동안에도 빈 `>` 입력칸이 보이고, 입력칸 아래 가로줄 바로 다음 줄(바닥글)의 왼쪽 글만
// `? for shortcuts`에서 `esc to cancel`로 바뀐다(senior-agy-screen.mjs·agyQuotaLine과 같은 화면 규약). 경과 시계는 없다.
const AGY_RULE = /^─{10,}\s*$/u;
const AGY_WORKING_FOOTER = /^esc to cancel(?:\s|$)/u;

// `12s` `5m 12s` `1h 02m 03s`를 초로. 다른 모양은 null이다.
export function parseClock(text) {
  const match = CLOCK_TEXT.exec(String(text ?? "").trim());
  if (!match) return null;
  return Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3]);
}

// 끝의 빈 줄을 뗀 화면 전체 줄.
function screenLines(screenText) {
  if (typeof screenText !== "string") return [];
  const lines = screenText.split("\n");
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  return lines;
}

// 화면 아래쪽의 일하는 줄(readStatusLine·workingClockText 공용). tool과 그 줄의 시계 글자 원문을 준다. 없으면 null.
// 시계가 보이는 줄을 먼저 찾고, 없을 때만 입력칸 바로 위의 시계 없는 진행 줄을 본다(clockText null: 일하는 중이되 시계는 모른다).
function workingHit(all) {
  const bottomStart = Math.max(0, all.length - BOTTOM_LINES);
  // 끝 14줄 안의 마지막 입력 기호 줄(글이 있어도 된다). 없으면 예전과 똑같이 끝 14줄만 본다.
  const anchor = all.findLastIndex((line, i) => i >= bottomStart && INPUT_SYMBOL.test(line));
  const workStart = anchor < 0 ? bottomStart : Math.min(bottomStart, Math.max(0, anchor - ABOVE_INPUT_LINES));
  for (let i = all.length - 1; i >= workStart; i--) {
    const codex = CODEX_WORKING.exec(all[i]);
    const claude = codex ? null : CLAUDE_WORKING.exec(all[i]) ?? CLAUDE_WORKING_WORDS.exec(all[i])
      ?? CLAUDE_TOOL_RUNNING.exec(all[i]);
    const hit = codex ?? claude;
    if (hit) return { tool: codex ? "codex" : "claude", clockText: hit[1] };
  }
  return anchor >= 0 && clocklessProgressAbove(all, anchor) ? { tool: "claude", clockText: null } : null;
}

// 화면 끝이 agy의 일하는 바닥글인가: 가로줄 / `>`로 시작하는 입력칸(이어진 줄은 두 칸 들여쓰기) / 가로줄 / `esc to cancel …`(마지막 줄).
// 본문·붙여 넣은 글·완성 목록(바닥글 여러 줄)에 같은 글자가 있어도 이 자리가 아니면 아니다.
function agyWorking(all) {
  const bottom = all.length - 2;
  if (bottom < 0 || !AGY_WORKING_FOOTER.test(all[bottom + 1]) || !AGY_RULE.test(all[bottom])) return false;
  const top = all.findLastIndex((line, i) => i < bottom && AGY_RULE.test(line));
  const composer = top < 0 ? [] : all.slice(top + 1, bottom);
  return /^>(?:\s|$)/u.test(composer[0] ?? "") && composer.slice(1).every((line) => /^(?:\s{2}|\s*$)/u.test(line));
}

// kind: working(일하는 표시 있음) | idle(일하는 표시 없음 + 빈 입력창) | unknown(그 밖)
// clockSec: 일하는 줄의 경과 시계(초). 읽지 못하면 null.
export function readStatusLine(screenText) {
  const all = screenLines(screenText);
  const working = workingHit(all);
  if (working) return { kind: "working", tool: working.tool, clockSec: parseClock(working.clockText) };
  if (agyWorking(all)) return { kind: "working", tool: "agy", clockSec: null };
  // idle 판정의 빈 입력 줄은 예전처럼 끝 14줄에서만 찾는다.
  const lines = all.slice(Math.max(0, all.length - BOTTOM_LINES));
  const input = lines.findLast((line) => CODEX_INPUT.test(line) || CLAUDE_INPUT.test(line));
  if (input != null) return { kind: "idle", tool: CODEX_INPUT.test(input) ? "codex" : "claude", clockSec: null };
  return { kind: "unknown", tool: null, clockSec: null };
}

// 화면 끝 14줄 안의 가장 아래 입력 기호 줄(자유 세션 승격의 끄기 직전 확인 전용, solo-promote.mjs). 없으면 null.
// readStatusLine의 idle은 "끝 14줄 어딘가에 빈 입력 줄이 있다"까지만 본다 — 초안(`› draft`)·선택지 위의 본문 인용 `>` 줄도 빈 입력 줄로
// 읽힌다. 감시·재시작 판정은 그대로 두고, 되돌릴 수 없는 끄기만 이 값으로 한 번 더 좁힌다.
// empty: 그 줄 자체가 빈 입력창인가. above: 그 줄 위의 상태 줄 자리(backgroundMarker가 보는 범위와 같다).
export function lastInputLine(screenText) {
  const all = screenLines(screenText);
  const bottomStart = Math.max(0, all.length - BOTTOM_LINES);
  const anchor = all.findLastIndex((line, i) => i >= bottomStart && INPUT_SYMBOL.test(line));
  if (anchor < 0) return null;
  const start = Math.min(bottomStart, Math.max(0, anchor - ABOVE_INPUT_LINES));
  return { empty: CODEX_INPUT.test(all[anchor]) || CLAUDE_INPUT.test(all[anchor]), above: all.slice(start, anchor) };
}

// 창이 좁아 접힌 줄은 이어 붙인 한 줄로 오므로, 원 화면에서도 이어 붙여 견주고 마지막 이은 줄의 번호를 쓴다. 못 찾으면 -1.
function lastRowOf(lines, line) {
  for (let at = lines.length - 1; at >= 0; at--) {
    if (lines[at].trim() === line) return at;
    const joined = joinNoticeRows(lines, at, { slash: true });
    if (joined?.line === line) return joined.end;
  }
  return -1;
}

// 알림 줄 자리에서 읽는 멈춤 줄(`notice`: 자동 계속 멈춤·취소, 로그인 시간 초과)은 그 줄 아래에 일하는 표시(스피너 줄, 들여쓴 `⎿  Running…`)가
// 있으면 정지가 아니다. 입력창 위를 훑는 claudeLimitLine이 들여쓴 줄을 이어진 본문처럼 건너뛰어 예전 정지 줄을 집기 때문에(PR #466 검수),
// 일하는 중 판정(readStatusLine)을 그 줄 아래 화면에 다시 적용해 거른다. 다른 낱말(한도·429 등)은 건드리지 않는다.
// found: currentStopPhrases(screen)의 결과(줄 키 → 줄). 걸러진 새 Map을 돌려준다.
export function withoutWorkingResumeStops(screenText, found) {
  if (typeof screenText !== "string" || found.size === 0) return found;
  const lines = screenText.split("\n");
  const kept = new Map();
  for (const [key, line] of found) {
    if (phraseOfLine(line)?.notice) {
      const at = lastRowOf(lines, line);
      if (at >= 0 && readStatusLine(lines.slice(at + 1).join("\n")).kind === "working") continue;
    }
    kept.set(key, line);
  }
  return kept;
}

// 이 화면을 `kadan claude refresh --nudge`가 깨울 수 있는가. claude-refresh.mjs judgeScreen(limit)과 같은 두 판정이다:
// 일하는 중이 아니고, 기본 한도·멈춤 줄 판독에 걸린다. 경보 판독은 접힌 우편 아래도 읽어 이보다 넓다(KDN-TODO-1157).
// 대상이어도 보내기 직전에 거절하는 화면(마지막 입력 줄이 비지 않음·한도 메뉴 일부가 남음)은 뺀다. claude-nudge.mjs
// inputReady와 같은 검사다. 그 모듈을 불러오면 순환이 생기고 바닥까지 딸려 와서 여기서 본다. 두 판정이 같은지는
// tests/claude-resume-stop.test.mjs가 고정한다.
// 온전한 한도 메뉴는 --nudge가 Escape로 닫고 보내므로 빼지 않는다.
export function nudgeWakes(screenText) {
  if (typeof screenText !== "string" || readStatusLine(screenText).kind === "working") return false;
  if (!claudeLimitLine(screenText)) return false;
  if (claudeLimitMenu(screenText)) return true;
  const composer = screenText.split("\n").findLast((line) => /^\s*[❯>]/u.test(line));
  return /^\s*[❯>]\s*$/u.test(composer ?? "") && !hasLimitMenuText(screenText);
}

// 일하는 줄의 시계 글자 원문(앞뒤 공백 뗌). 일하는 줄이 없거나 그 줄에 시계가 없으면 null.
// 초 없이 분만 보이는 시계(`2h 06m`)는 clockSec이 null이지만 글자는 순회마다 바뀐다. 그 변화를 보려는 쪽이 쓴다.
export function workingClockText(screenText) {
  return workingHit(screenLines(screenText))?.clockText?.trim() ?? null;
}

// 화면 아래쪽(일하는 표시를 찾는 것과 같은 범위)의 백그라운드 셸 표시. 없으면 null.
// line: 표시가 있는 줄(앞뒤 공백 뗌, 움직이는 경과 시계 괄호는 뺌). 같은 표시가 이어지는지 비교하는 데 쓴다. count: 표시에 적힌 개수.
// monitor: 기다리는 것이 셸이 아니라 화면 감시(`monitors still running`)일 때만 true로 붙는다.
export function backgroundMarker(screenText) {
  const all = screenLines(screenText);
  const bottomStart = Math.max(0, all.length - BOTTOM_LINES);
  // 입력 줄이 있어야 "상태 줄 자리"를 안다. 없으면 읽지 않는다.
  const anchor = all.findLastIndex((line, i) => i >= bottomStart && INPUT_SYMBOL.test(line));
  if (anchor < 0) return null;
  const start = Math.min(bottomStart, Math.max(0, anchor - ABOVE_INPUT_LINES));
  // 입력 줄 바로 위(빈 줄·가로줄·세션 평가 설문을 건너뛴 첫 줄): claude 끝난 턴 요약 줄 또는 codex 단독 상태 줄.
  let above = anchor - 1;
  while (above >= start && (BLANK_OR_RULE.test(all[above]) || CLAUDE_SURVEY.test(all[above]))) above--;
  if (above >= start) {
    const hit = CLAUDE_BACKGROUND.exec(all[above])
      ?? (above === 0 || !all[above - 1].trim() ? CODEX_BACKGROUND_LINE.exec(all[above]) : null);
    if (hit) {
      return { line: all[above].trim(), count: Number(hit[1]), ...(hit[2] === "monitor" ? { monitor: true } : {}) };
    }
  }
  // codex 상태 머리줄: 입력 줄 위에서 가장 아래의 `•` 줄만 본다(그 아래의 딸린 줄은 허용). 더 위의 `•` 줄은 지나간 글이다.
  for (let i = anchor - 1; i >= start; i--) {
    if (!/^•\s/u.test(all[i])) continue;
    const hit = CODEX_BACKGROUND_HEADER.exec(all[i]);
    // 경과 시계 괄호는 주기마다 바뀐다. 비교 값에서 빼지 않으면 매번 새 표시로 읽혀 상한에 닿지 못한다.
    return hit ? { line: all[i].replace(/\([^()]*esc to interrupt[^()]*\)/iu, "").trim(), count: Number(hit[1]) } : null;
  }
  return null;
}

// 좁은 창에서 여러 줄로 접힌 표시(빈칸·줄바꿈을 모두 뺀 꼴). 낱말 중간에서 접혀도 같다. 앞뒤를 고정해 답 본문 인용은 걸리지 않는다.
const FOLDED_CLAUDE = /^[✻✶✳✢✽][^·]+·done[^·]*·\d+(?:shells?|monitors?)stillrunning$/u;
const FOLDED_CODEX_LINE = /^\d+backgroundterminals?running·\/pstoview·\/stoptoclose$/u;
const FOLDED_CODEX_HEADER = /^•[^•]+\((?:\d+h)?(?:\d+m)?\d+s•esctointerrupt\)·\d+backgroundterminals?running/iu;

// 백그라운드 작업 표시가 있는가(재시작의 끄기 직전 확인 전용, restart.mjs). backgroundMarker에 더해, 같은 자리의 접힌 표시도 읽는다.
// 감시의 멈춤 판정은 backgroundMarker만 쓴다(그 판정은 그대로다).
export function hasBackgroundMarker(screenText) {
  if (backgroundMarker(screenText)) return true;
  const above = lastInputLine(screenText)?.above ?? [];
  while (above.length && (BLANK_OR_RULE.test(above.at(-1)) || CLAUDE_SURVEY.test(above.at(-1)))) above.pop();
  const squeezed = lines => lines.join("").replace(/\s+/gu, "");
  const last = above.slice(above.findLastIndex(line => BLANK_OR_RULE.test(line)) + 1); // 입력 줄 바로 위 문단
  if (/^[✻✶✳✢✽]\s/u.test(last[0] ?? "") && FOLDED_CLAUDE.test(squeezed(last))) return true; // 들여쓴 인용은 표시가 아니다
  if (/^ {2}\d/u.test(last[0] ?? "") && FOLDED_CODEX_LINE.test(squeezed(last))) return true;
  // 가장 아래의 `•` 글만 본다(더 위는 지나간 글이다). 머리줄의 `• esc to interrupt)` 앞에서 접히면 이어진 줄도 `•`로 시작하므로,
  // 같은 문단의 바로 앞 `•` 줄부터 읽는다.
  const bullet = line => /^•\s/u.test(line);
  const textFrom = at => {
    const blank = above.findIndex((line, i) => i > at && !line.trim());
    return squeezed(above.slice(at, blank < 0 ? above.length : blank));
  };
  let header = above.findLastIndex(bullet);
  if (header > 0 && /^•esctointerrupt\)/iu.test(textFrom(header))) {
    const next = header;
    header = above.findLastIndex((line, i) => i < next && (bullet(line) || !line.trim())); // 빈 줄을 만나면 다른 글이다
  }
  return header >= 0 && FOLDED_CODEX_HEADER.test(textFrom(header));
}

// (a) 일하는 중: 일하는 표시가 있고 시계가 지난 주기와 다르다(늘었거나 새 턴으로 줄었다).
// 시계가 같거나 처음 본 화면은 근거가 아니다. 호출한 쪽이 오류(끊김·429·보안 필터)가 걸린 화면을 먼저 걸러야 한다.
export function isWorkingMoving(status, previousClockSec) {
  return (
    status?.kind === "working" &&
    status.clockSec != null &&
    previousClockSec != null &&
    status.clockSec !== previousClockSec
  );
}

// 작업자 감시(watch.mjs)와 감독 관찰(watch-supervisor-health.mjs)이 함께 쓰는 '이번 화면이 직전 순회 대비 진행 중인가' 판정.
// 화면이 없으면(죽음·읽기 실패) screen에 null을 준다 → {status: null, moving: false}.
// 오류 낱말이 아래 12줄 어디든 있으면 시계가 늘어도 moving은 거짓이다(#187: 끊김 화면이 일하는 중으로 묻히지 않게).
export function statusProgress(screen, previousClockSec) {
  const status = screen != null ? readStatusLine(screen) : null;
  const moving = !(screen != null && anyStopWordInBottom(screen)) && isWorkingMoving(status, previousClockSec ?? null);
  return { status, moving };
}

// 답을 기다리는 질문 우편이 그 발령 뒤에 있는가. 있으면 작업자는 정당하게 기다리는 중이다.
export function hasOpenQuestion(entries, role, sinceIso) {
  const since = Date.parse(sinceIso);
  try {
    return waitingLetters(entries, role).some(
      (letter) =>
        isAnswerWaiting(letter) &&
        (!Number.isFinite(since) || Date.parse(letter.t) >= since)
    );
  } catch {
    // 우편 상태를 못 읽으면 정당한 대기일 수 있으니 경보를 올리지 않는다.
    return true;
  }
}

// (b) 멈춤: 일하는 표시 없음 + 빈 입력창 + DONE 없음 + 미완료 실행이 있고 화면이 그대로인 채 기준 시간 이어짐.
// 결정식이라 AI를 부르지 않는다. 정당한 대기는 여기서 뺀다:
//  - 완료·일시정지·취소·미발령: tasks(감시 범위 = 발령된 assigned·waiting 아님 실행)에 없는 역할은 보지 않는다.
//  - 질문 대기: hasOpenQuestion
//  - 완료후보: doneMarker가 있으면 세지 않는다
//  - 큐 배너: 큐 줄이 있으면 제외. 사람이 입력창에 쓴 글이 있으면 idle이 아니다
//  - 입력 보호·알림밀림: 입력창 글자와 무관하게(복사 모드·최근 사람 입력 등) 알림 전달이 밀린 역할은
//    NotifyHoldTracker.isHeld로 호출한 쪽이 excludedSessions에 넣는다(검수 F2)
//  - 백그라운드 셸 표시: 같은 표시 줄이 이어지는 동안 backgroundGraceMs(30분)까지는 멈춤을 내지 않는다. 지나면 지금처럼 내고
//    표시가 이어진 시간을 경보에 싣는다. 표시가 사라지면 화면이 바뀐 것이라 빈 입력창 시간은 그때부터 다시 센다.
//    표시가 이어진 시간은 감시기 메모리에서만 센다(재시작하면 0부터).
// 살아 있는 같은 PID의 화면만 못 읽은 순회(screen null)는 판단하지 않는다: 앞 상태와 이미 연 경보를 그대로 두고 새로 열지 않는다
// (assessWaitingCap과 같은 규칙). 다음에 읽힌 화면을 앞 지문과 견주고, 그 사이 PID가 바뀌었으면 0부터 센다.
// openAlertIds: 지금 열려 있는 경보 id. 판정은 났지만 호출한 쪽이 미룬 멈춤을 못 읽은 순회에 새로 열지 않는 데 쓴다. 없으면 거르지 않는다.
// held: 백그라운드 표시로 멈춤을 늦추는 중인 세션(호출한 쪽이 같은 화면의 정체 후보에서 빼는 데 쓴다).
export function assessIdleStop(previousStates, observations, {
  elapsedMs, intervalMs, afterMs = IDLE_STOP_AFTER_MS, tasks = [], entries = [],
  excludedSessions = new Set(), queuedLine = () => null, backgroundGraceMs = BACKGROUND_GRACE_MS,
  slept = elapsedMs > intervalMs * 3, // assessRoles(watch.mjs)와 같은 뜻
  openAlertIds = null,
}) {
  const states = new Map();
  const alerts = [];
  const held = new Set();
  const taskOf = new Map(tasks.map((task) => [`kadan-${task.role}`, task]));
  for (const [session, current] of observations) {
    const task = taskOf.get(session);
    const before = previousStates.get(session);
    const samePid = before?.pid == null || String(before.pid) === String(current?.pid);
    if (task != null && before && current?.alive === true && current.screen == null && samePid
      && (current.expectedPid == null || String(current.pid) === String(current.expectedPid))) {
      states.set(session, { ...before, unread: true });
      if (before.backgroundLine && before.backgroundMs < backgroundGraceMs) held.add(session);
      if (before.alert && (openAlertIds?.has(before.alert.id) ?? true)) alerts.push(before.alert);
      continue;
    }
    const previous = before?.unread && !samePid ? undefined : before;
    const status = current?.alive === true && current.screen != null ? readStatusLine(current.screen) : null;
    const candidate =
      task != null &&
      status?.kind === "idle" &&
      current.doneMarker == null &&
      !excludedSessions.has(session) &&
      queuedLine(current.screen) == null &&
      !hasOpenQuestion(entries, task.role, task.t);
    const sameScreen = candidate && previous?.digest === current.digest;
    const idleMs = !candidate ? 0 : sameScreen ? (previous.idleMs ?? 0) + (slept ? 0 : elapsedMs) : 0;
    // 같은 표시 줄이 이어진 시간. 처음 본 주기는 0이고, 줄이 바뀌면(새 턴이 끝남) 다시 센다. 잠든 공백은 더하지 않는다.
    // 빈 입력창에 표시가 있는 동안은 계속 센다: 알림 밀림·큐 처리처럼 멈춤 후보에서 잠깐 빠지는 주기가 끼어도 다시 0부터 세지 않는다
    // (다시 세면 상한이 없어진다). 일하는 중이 되거나 표시가 사라지면 그때 버린다.
    const marker = task != null && status?.kind === "idle" ? backgroundMarker(current.screen) : null;
    const backgroundMs = !marker ? 0 : previous?.backgroundLine === marker.line ? (previous.backgroundMs ?? 0) + (slept ? 0 : elapsedMs) : 0;
    const state = { idleMs, digest: candidate ? current.digest : null, pid: current?.pid ?? null,
      ...(marker ? { backgroundLine: marker.line, backgroundMs } : {}) };
    states.set(session, state);
    // held는 멈춤 후보 여부와 무관하게 "빈 입력창 + 표시 + 상한 전"이다. 후보에서 한 주기 빠진 사이(알림 밀림 등)에
    // 밀려 있던 정체 판정·진행 점검이 유예 안에서 나가지 않게 한다. 후보가 아닌 주기에는 어차피 멈춤이 나지 않는다.
    if (marker && backgroundMs < backgroundGraceMs) { held.add(session); continue; }
    if (candidate && idleMs >= afterMs) {
      state.alert = {
        id: `idle-stop:${session}:${current.digest}`,
        kind: "멈춤",
        level: "AMBER",
        role: current.role,
        session,
        idleMs,
        tool: status.tool,
        ...(marker ? { backgroundMs, backgroundCount: marker.count } : {}),
        ...(marker?.monitor ? { backgroundMonitor: true } : {}),
      };
      alerts.push(state.alert);
    }
  }
  return { states, alerts, held };
}
