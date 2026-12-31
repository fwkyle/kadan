// 자동 계속 멈춤 1회 자동 재개(kadan/work-auto-continue-stopped-resume, 2026-12-07 kyle 승인).
// Why: 5시간 한도 뒤 사람이 Claude 계정을 바꾸면 화면 끝에 `⏺ Automatic continue stopped · your login changed or ended ·
// send a prompt to continue`가 찍히고 빈 입력창에 멈춘다. 입력 한 번이면 이어가는 상태라, 사람이 세션마다 같은 말을 다시 치지 않게
// 감시기가 그 멈춤에 재개 문구(claude-nudge.mjs의 NUDGE_MESSAGE)를 같은 멈춤당 1회 보낸다.
//
// 대상: 감시기가 화면을 읽는 claude 역할(슈퍼감독·감독·작업자·검수자, 대기 표시·미발령 포함). 비서는 대상이 아니다.
// 판정(모두 참일 때만, 이미 읽은 화면 한 장): 빈 입력창 바로 위 응답 줄이 그 멈춤 줄(claudeLimitLine)이고, 깨움의 빈 입력창 검사
// (inputReady: 입력창에 글자 없음·일하는 표시 없음·한도 메뉴 없음)를 지나고, 사람 선택 창이 아니고, 멈춤 줄 아래에 일하는 표시가 없다.
// 멈춤 줄은 첫 칸에서 시작해야 한다. 문장 중간 인용·`⎿` 도구 출력·들여쓴 우편 미리보기·입력창 바로 위가 아닌 줄은 대상이 아니다. 로그인 시간 초과 줄(`/login` 필요)도 아니다.
// 보내지 않는 경우: 같은 멈춤을 이미 판정함, 끔 파일, 세션당·전체 시간당 상한, 사람이 최근 입력함, 같은 주기에 다른 재개 신호(429·입력 큐)가
// 같은 세션에 걸림, 정기 대조 보류. 보내지 않았으면 경보는 지금과 같다(이 모듈은 경보를 만들지 않는다).
//
// 실제 한도 바닥글(활성 한도·자동 계속 예약)이 같이 보이거나 멈춤 줄과 입력창 사이에 턴 끝 줄(`✻ … for Ns`)이 있으면 보내지 않는다
// (앞은 한도가 아직 걸린 화면, 뒤는 AI가 응답 글에 그 문구를 옮겨 적고 턴을 끝낸 화면이다). 일시정지(hold) 카드만 맡은 역할은 호출자가 뺀다.
//
// 같은 멈춤 = 세션 + 시작 세대(시작 시각·PID) + 멈춤 화면 지문. 지문은 입력창 위 글에서 가로선·공백을 빼고 이어 붙인 끝 글자들이다
// (바닥글의 남은 시간·ctx%는 빠지고, 창 너비가 바뀌어 줄이 다르게 접혀도 같다).
// 중복 막기·상한은 원장의 `auto-continue-resume` 줄로 센다: 보내기 전에 시도 줄을 먼저 쓰고(못 쓰면 보내지 않는다) 결과 줄을 뒤에 쓴다.
// 결과 줄 없는 시도 줄은 "이미 시도"로 센다. 감시기를 다시 켜도 같은 원장이면 다시 보내지 않는다.
// 비서의 깨움(secretary-nudge.mjs)도 같은 줄(by=비서 역할)을 써서, 그 시도도 같은 멈춤·상한에 함께 센다.
// 비용: 주기당 역할 수 × 화면 한 장 훑기. 원장은 새로 읽지 않고 이번 주기가 이미 읽은 배열만 쓴다. 그 배열을 훑는 것은 두 경우뿐이다:
// (1) 멈춤을 처음 본 주기에 이 종류의 줄을 모으는 한 번(감시기 수명당 1회, 그 뒤로는 이 감시기가 쓴 줄을 메모리에 덧붙이고
// 남이 쓴 줄은 지난번 본 길이 뒤의 새 줄에서만 줍는다),
// (2) 멈춤 화면을 처음 보인 세션 세대가 있는 주기에 비서 프로필 표를 만드는 한 번(주기당 최대 1회, 세대마다 결과를 기억한다).
// 같은 멈춤이 몇 시간 남아 있어도(보류가 이어져도) 주기마다 훑지 않는다. 전송 묶음(commands/watch.mjs)도 시작 기록을 세대마다 한 번만
// 배열 전체에서 찾고 그 뒤로는 새로 붙은 줄만 본다. 원장이 10배면 그 한 번씩의 훑기와 실제 전송 때 guardedSend의 훑기만 10배다.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { claudeLimitLine, claudeLimitFooter, CLAUDE_AUTO_CONTINUE_STOPPED, isClaudeTitleRule, startsParagraph, NOTICE_HEAD } from "./claude-limit-line.mjs";
import { claudeLimitMenu, hasLimitMenuText } from "./claude-limit-menu.mjs";
import { inputReady, NUDGE_MESSAGE } from "./claude-nudge.mjs";
import { choiceDialog } from "./choice-dialog.mjs";
import { CLAUDE_RESPONSE_HEADS } from "./done-marker.mjs";
import { readStatusLine } from "./watch-status-line.mjs";
import { superProfiles } from "./super-role.mjs";
import { SECRETARY } from "./mailbox.mjs";
import { watchEntries, watchLedgerHandle } from "./watch-ledger-handle.mjs";

export const AUTO_CONTINUE_RESUME_KIND = "auto-continue-resume";
export const AUTO_CONTINUE_RESUME_OFF = "auto-continue-resume.off";
export const RESUME_WINDOW_MS = 60 * 60_000;
export const SESSION_RESUMES_PER_WINDOW = 2;
export const TOTAL_RESUMES_PER_WINDOW = 30;
const CLAUDE = /^(?:kadan-)?claude$/iu;
// 지문에 쓰는 글자 수(공백 뺀 것). 화면 맨 위 줄은 스크롤로 밀릴 수 있어 입력창 가까운 글자만 쓴다.
const FINGERPRINT_CHARS = 400;
const RULE = /^\s*[─━]{8,}\s*$/u;
const TURN_DONE = /^✻\s+\S+\s+for\s+\d/u;
const EMPTY_COMPOSER = /^\s*[❯>]\s*$/u;
const NOTICE_AT_START = new RegExp(`^(?:[${CLAUDE_RESPONSE_HEADS}]|${NOTICE_HEAD})\\s`, "u");
// 활성 한도 바닥글의 둘째 줄(`Continuing automatically at … · Esc to cancel`). 창이 좁아 접히거나 둘레 기호가 바뀌어도 이 말이 있으면
// 한도가 아직 걸려 있다. claudeLimitFooter의 실측 두 줄 짝에 더해 보내지 않는 쪽으로만 쓴다.
const CONTINUING = /\bContinuing\s+automatically\b/iu;
const waitingForLimit = (screen, lines, composer) => Boolean(claudeLimitFooter(screen)) || CONTINUING.test(lines.slice(composer + 1).join(" "));
const isRule = (line) => RULE.test(line) || isClaudeTitleRule(line);

// 입력창: 가로선(제목 가로선) 바로 아래의 마지막 `❯` 줄. 없으면 -1.
function composerAt(lines) {
  for (let at = lines.length - 1; at > 0; at--) {
    if (/^\s*[❯>]/u.test(lines[at]) && isRule(lines[at - 1])) return at;
  }
  return -1;
}

// 입력창 위 글의 지문. 줄 단위로 견주지 않는다: 같은 글이 창 너비에 따라 다르게 접히기 때문이다.
function fingerprintAbove(lines, composer) {
  const text = lines.slice(0, composer).filter((line) => !isRule(line)).join("").replace(/\s+/gu, "");
  return createHash("sha256").update(text.slice(-FINGERPRINT_CHARS)).digest("hex").slice(0, 16);
}

// 재개 기록의 화면 열쇠. 멈춤 화면에서는 autoContinueStop의 지문과 같다. 가로선 없는 화면은 마지막 `❯` 줄 위,
// 그 줄도 없으면 화면 전체를 쓴다(한도 문구·한도 메뉴 화면을 기록하는 비서용).
export function screenFingerprint(screen) {
  const lines = String(screen ?? "").split("\n");
  let composer = composerAt(lines);
  if (composer < 0) composer = lines.findLastIndex((line) => /^\s*[❯>]/u.test(line));
  return fingerprintAbove(lines, composer < 0 ? lines.length : composer);
}

export const isAutoContinueStopLine = (line) => CLAUDE_AUTO_CONTINUE_STOPPED.test(String(line ?? ""));

// 화면 한 장의 판정. 재개 대상이면 { line, fingerprint }, 아니면 null(모르면 대상이 아니다).
export function autoContinueStop(screen) {
  if (typeof screen !== "string") return null;
  const found = claudeLimitLine(screen);
  if (!found || !isAutoContinueStopLine(found.line)) return null;
  if (!inputReady(screen) || choiceDialog(screen)) return null;
  const lines = screen.split("\n");
  // 멈춤 줄은 첫 칸에서 시작하고(머리표 `⏺`, 리눅스는 `●`, 2.1.357부터 `∷` — 모양은 claude-limit-line.mjs의 NOTICE_HEAD) 바로 위가 비어 있다.
  // 바로 위에 글이 붙어 있으면 긴 입력·우편 글이 접혀 첫 칸에 온 인용이다.
  // 들여쓴 머리표 줄은 사람 입력·우편 본문(`❯ 보낸이 → 받는이` 아래 두 칸 들여쓴 미리보기)에
  // 인용된 글일 수 있어 보내지 않는다(claudeLimitLine은 머리표가 있으면 들여쓴 줄도 받는다 — 경보 판정은 그대로 둔다).
  if (!NOTICE_AT_START.test(lines[found.at] ?? "") || !startsParagraph(lines, found.at)) return null;
  // 멈춤 줄 아래에 일하는 표시가 있으면 지난 멈춤이다(경보 쪽 withoutWorkingResumeStops와 같은 기준).
  if (readStatusLine(lines.slice(found.at + 1).join("\n")).kind === "working") return null;
  const composer = composerAt(lines);
  if (composer <= found.at) return null;
  // 실제 한도 바닥글(활성 한도 + 자동 계속 예약)이 보이면 한도가 아직 걸려 있다. 옛 멈춤 줄이 남아 있어도 보내지 않는다.
  if (waitingForLimit(screen, lines, composer)) return null;
  // 실측 멈춤(2026-12-07)은 멈춤 줄 → 가로선 → 빈 입력창이다. 그 사이에 턴 끝 줄이 있으면 AI가 응답 글에 그 문구를 적고
  // 턴을 끝낸 화면이라 보내지 않는다(턴 끝 줄이 멈춤 줄 위에 있는 것은 실측 꼴이라 그대로 대상이다).
  if (lines.slice(found.at + 1, composer).some((line) => TURN_DONE.test(line))) return null;
  return { line: found.line, fingerprint: fingerprintAbove(lines, composer) };
}

// 입력창 덩어리(`❯` 줄부터 아래 가로선 앞까지)를 빈 입력창 한 줄로 바꾼 화면.
function withEmptyComposer(lines, composer) {
  let end = composer + 1;
  while (end < lines.length && !isRule(lines[end])) end++;
  if (end === lines.length) end = composer + 1; // 아래 가로선을 못 찾으면 `❯` 줄만 입력창으로 본다
  return [...lines.slice(0, composer), "❯ ", ...lines.slice(end)].join("\n");
}

// 입력창에 글자가 남은 화면: 입력창만 비워 보면 재개 대상 멈춤인가. 맞으면 { line, fingerprint, cleared(입력창을 비운 화면) }.
export function stopUnderDraft(screen) {
  if (typeof screen !== "string") return null;
  const lines = screen.split("\n");
  const composer = composerAt(lines);
  if (composer < 0 || EMPTY_COMPOSER.test(lines[composer])) return null;
  const cleared = withEmptyComposer(lines, composer);
  const stop = autoContinueStop(cleared);
  return stop ? { ...stop, cleared } : null;
}

// Enter 직전 확인(이 자동 경로만): 붙여넣은 뒤 화면에 선택 창·한도 메뉴가 없고 입력창 위 글이 보낸 그 멈춤 그대로인가.
// 붙여넣은 글이 입력창에 어떻게 그려지는지(한 줄·여러 줄·자리표)에는 기대지 않는다. 못 읽은 화면·입력창 없음은 거짓이다.
// 처음 판정이 막는 두 상태도 그 사이 새로 보이면 거짓이다: 일하는 표시, 실제 한도 바닥글 2줄 짝(바닥글 판독기는 빈 입력창만
// 읽으므로 붙여넣은 글을 비운 화면으로도 본다). 처음 판정 전체를 다시 요구하지는 않는다(붙여넣은 글의 꼴에 기대지 않기 위해서다).
export function enterSafe(screen, fingerprint) {
  if (typeof screen !== "string" || choiceDialog(screen) || claudeLimitMenu(screen) || hasLimitMenuText(screen)) return false;
  if (readStatusLine(screen).kind === "working") return false;
  const lines = screen.split("\n");
  const composer = composerAt(lines);
  if (composer < 0 || fingerprintAbove(lines, composer) !== fingerprint) return false;
  return !waitingForLimit(screen, lines, composer) && !claudeLimitFooter(withEmptyComposer(lines, composer));
}

export const rowAt = (row) => (Number.isFinite(row?.at) ? row.at : Date.parse(row?.t));
// afterFingerprint: 비서의 시도가 남긴 화면(한도 메뉴를 Escape로 닫은 뒤, 보낸 뒤에도 그대로 한도). 같은 멈춤의 다른 모습이다.
export const sameStop = (row, base) => row.session === base.session && String(row.pid) === base.pid
  && (row.startedAt ?? null) === base.startedAt
  && (row.fingerprint === base.fingerprint || row.afterFingerprint === base.fingerprint);

// 비서가 풀어 준 뒤 60분 안에 같은 종류로 다시 뜬 멈춤은 화면이 달라도 같은 멈춤이다(KDN-TODO-526).
// 그 사이 새 지시나 완료가 있었으면 새 멈춤이다.
// 종류는 비서가 자기 줄의 stopKind에 적는다: 자동 계속 멈춤 줄이면 auto-continue, 그 밖의 한도 문구·메뉴는 limit.
export const stopKindOf = (screen) =>
  (isAutoContinueStopLine(claudeLimitLine(screen)?.line) ? "auto-continue" : "limit");
// rows(이 종류의 줄)에서 그 비서 시도의 시도 줄. 없으면 null.
// 보내지 않은 것이 확실한 시도(건너뜀·not-sent)는 빼고, 시각을 못 읽으면 최근으로 본다.
export function secretaryRelease(rows, base, stopKind) {
  const mine = rows.filter((row) => row.by !== "watch" && row.session === base.session
    && String(row.pid) === base.pid && (row.startedAt ?? null) === base.startedAt);
  return mine.findLast((attempt) => {
    if (attempt.phase !== "attempt" || base.at - rowAt(attempt) >= RESUME_WINDOW_MS) return false;
    const own = mine.filter((row) => row.by === attempt.by && row.at === attempt.at);
    const last = own.findLast((row) => row.result);
    if (last?.result === "skipped" || (last?.result === "failed" && last.delivery === "not-sent")) return false;
    return own.some((row) => row.stopKind === stopKind);
  }) ?? null;
}
// since 뒤에 그 역할이 새 지시나 완료를 받았는가. 우편함 보관과 재개 깨움은 새 지시가 아니다
// (창에 들어간 우편 알림은 429 재개와 같이 입력이다).
export const instructedSince = (entries, role, since) => entries.some((entry) => entry?.role === role
  && Date.parse(entry.t) > since && (entry.kind === "done"
    || (entry.kind === "send" && entry.transport !== "mailbox" && entry.nudge !== true)));
const reasonOf = (error) => String(error?.code ?? error?.message ?? error).split("\n")[0].slice(0, 120);

export class AutoContinueResume {
  // sender: { hold(role, pid, verify, cycle) → 보류 이유 글자 또는 null, send(role, message, pid, verify, cycle),
  //   lock(role) → 받는 역할의 잠금을 푸는 함수 또는 null(다른 작업이 쥠) } 또는 null(안 보낸다).
  //   verify(screen): 보내기 직전 다시 읽은 화면이 같은 멈춤인지. hold는 기록 전에 보는 일시 보류(사람 입력·화면 변경·세대 변경)다.
  //   cycle: { generation(세대 열쇠), snapshot(이번 순회가 관찰에 쓴 원장 길이), verifyEnter(screen)(Enter 직전 화면 확인) }.
  // home: 원장 홈 경로 또는 그것을 주는 함수(끔 파일 자리). 대상이 있는 주기에만 읽는다.
  constructor({ record = () => {}, sender = null, home = null, print = () => {}, exists = fs.existsSync } = {}) {
    Object.assign(this, { record, sender, home, print, exists });
    this.rows = null;              // 원장의 auto-continue-resume 줄(처음 대상을 본 주기에 한 번 채운다)
    this.scanned = 0;              // 원장 배열에서 여기까지 훑었다
    this.secretaries = new Map();  // 세션 세대(세션:PID:시작 시각) → 비서 프로필인가(세대마다 한 번 정한다)
    this.releases = new Map();     // 비서 시도(세션:시각) → {instructed: 새 지시·완료가 있었나, generation·position: 원장을 본 데까지}
    this.drafts = new Map();       // 이번 주기에 재개 문구가 입력창에 남은 세션 → 입력창을 비운 화면(경보 판정용)
  }

  switchedOff() {
    const home = typeof this.home === "function" ? this.home() : this.home;
    return Boolean(home) && this.exists(path.join(home, AUTO_CONTINUE_RESUME_OFF));
  }

  // 원장에 쓰고, 쓴 줄만 메모리에 덧붙인다(쓰기가 던지면 덧붙이지 않는다).
  write(row) {
    this.record(row);
    this.rows.push(row);
  }

  // 처음에는 원장의 이 종류 줄을 모두 모으고, 그 뒤로는 새로 붙은 구간에서 남(비서)이 쓴 줄만 덧붙인다.
  load(entries) {
    const handle = watchLedgerHandle(entries);
    if (handle) return this.loadHandle(handle);
    if (this.rows === null) {
      this.rows = entries.filter((entry) => entry?.kind === AUTO_CONTINUE_RESUME_KIND);
    } else {
      // 배열이 줄었으면(다시 읽음) 내가 쓴 줄은 지키고 남의 줄만 처음부터 다시 줍는다.
      if (entries.length < this.scanned) {
        this.rows = this.rows.filter((row) => row.by === "watch");
        this.scanned = 0;
      }
      for (let at = this.scanned; at < entries.length; at++) {
        const entry = entries[at];
        if (entry?.kind === AUTO_CONTINUE_RESUME_KIND && entry.by !== "watch") this.rows.push(entry);
      }
    }
    this.scanned = entries.length;
  }

  // 감시 수집 손잡이: 배열 길과 같은 규칙을 원장 위치로 센다(scanned = 여기까지 본 위치).
  // 앞 수집에서 바로 이어진 손잡이면 메모리의 새 꼬리만 보고, 아니면 그 위치 뒤의 이 종류만 종류 색인으로 읽는다.
  // 이 데이터가 10배면? 처음 한 번 이 종류 전체, 그 뒤로는 새로 붙은 이 종류 줄 수만큼이다.
  loadHandle(handle) {
    if (this.rows === null) {
      this.rows = handle.kind([AUTO_CONTINUE_RESUME_KIND]);
    } else {
      let after = this.scanned;
      // 다른 세대이거나 위치가 줄었으면(다시 읽음) 내가 쓴 줄은 지키고 남의 줄만 처음부터 다시 줍는다.
      if (this.generation !== handle.generation || handle.position < this.scanned) {
        this.rows = this.rows.filter((row) => row.by === "watch");
        after = 0;
      }
      if (handle.position > after) {
        const added = handle.from !== null && handle.from === after ? handle.tail
          : handle.kind([AUTO_CONTINUE_RESUME_KIND], { after });
        for (const entry of added) {
          if (entry?.kind === AUTO_CONTINUE_RESUME_KIND && entry.by !== "watch") this.rows.push(entry);
        }
      }
    }
    this.scanned = handle.position;
    this.generation = handle.generation;
  }

  // 보냈거나 붙여넣은 뒤 실패한 멈춤 화면 그대로인데 입력창에 글자가 남았다(Enter가 먹지 않았거나 Enter를 보류함). 화면만 보면 멈춤 줄이
  // 입력창 글에 가려 같은 멈춤 경보가 닫히므로, 입력창을 비운 화면을 경보 판정용으로 내준다(this.drafts — 호출자가 사본에만 쓴다).
  // 결과를 sent로 적었던 멈춤이면 failed(draft-left) 줄을 한 번 덧붙인다. 사람이 그 멈춤 화면에서 직접 치기 시작한 글과는
  // 구분하지 못한다(둘 다 아직 멈춘 화면이라 경보를 열어 두는 쪽으로 둔다).
  noteDraft(session, seen, draft, entries, now) {
    this.load(entries);
    const base = this.baseRow(session, seen, draft.fingerprint, now);
    const last = this.rows.findLast((row) => sameStop(row, base));
    // 글이 화면에 들어갔을 수 있는 시도만 본다: 보냄, 붙여넣은 뒤 실패(Enter 보류 등), 결과 줄 없이 끊긴 시도.
    // 건너뜀과 붙여넣기 전에 거절한 실패(not-sent — 사람이 치기 시작해 화면이 바뀐 경우가 흔하다)는 지금처럼 둔다.
    if (!last || last.result === "skipped" || (last.result === "failed" && last.delivery === "not-sent")) return;
    this.drafts.set(session, draft.cleared);
    if (last.result !== "sent") return;
    try { this.write({ ...base, result: "failed", reason: "draft-left" }); }
    catch (error) { this.print(`[watch] 자동 계속 멈춤 재개 기록 실패: ${error.message}`); }
    this.print(`[감시sh] 자동 계속 멈춤 재개 ${session}: failed(draft-left) — 재개 문구가 입력창에 남음`);
  }

  // 비서가 풀어 준 같은 멈춤인가. 새 지문의 멈춤이고 최근 비서 시도가 있을 때만 발령·완료 줄을 본다.
  // 원장 전체는 비서 시도마다 한 번만 훑고, 지문이 또 바뀌면 그 뒤에 새로 붙은 줄만 본다.
  // 이 데이터가 10배면? 발령은 종류 색인에 없어 처음 한 번의 시간만 10배다. 같은 멈춤이 이어지는 주기에는 읽지 않는다.
  releasedBySecretary(entries, base) {
    const release = secretaryRelease(this.rows, base, "auto-continue");
    if (!release) return false;
    const key = `${base.session}:${release.at}`, seen = this.releases.get(key);
    if (seen?.instructed) return false;
    const handle = watchLedgerHandle(entries), generation = handle?.generation;
    const position = handle?.position ?? entries.length;
    const after = seen && seen.generation === generation && position >= seen.position ? seen.position : null;
    const fresh = after === null ? watchEntries(entries, ["send", "done"])
      : position === after ? []
      : !handle ? entries.slice(after)
      : handle.from === after ? handle.tail : handle.since(after);
    const instructed = instructedSince(fresh, base.role, rowAt(release));
    this.releases.set(key, { instructed, generation, position });
    return !instructed;
  }

  baseRow(session, seen, fingerprint, now) {
    return { kind: AUTO_CONTINUE_RESUME_KIND, by: "watch", role: seen.role, session, pid: String(seen.pid),
      startedAt: seen.startedAt ?? null, fingerprint, at: now };
  }

  // observations: 이번 순회에 읽은 화면(collectRoles). entries: 이번 순회가 이미 읽은 원장 배열(거르지 않은 것).
  // blocked: 이번 주기에 다른 재개 신호·선택 창이 걸린 세션과 일시정지(hold) 카드만 맡은 역할의 세션. autoAllowed: 정기 대조 보류 중이면 false.
  // pausedNow(role): 보내기로 정한 세션만, 시도 줄을 쓰기 직전에 그 역할이 지금 일시정지인지 다시 묻는다(관찰 뒤 걸린 hold).
  // 반환: 이번 주기에 재개 문구를 보낸 세션 집합. this.drafts에는 재개 문구가 입력창에 남은 세션의 경보 판정용 화면이 남는다.
  tick({ observations, entries = [], now, blocked = new Set(), autoAllowed = true, pausedNow = null }) {
    const sent = new Set();
    this.drafts = new Map();
    // 비서(이름 또는 시작 프로필)는 대상이 아니다. 프로필 표는 처음 보는 세대가 있을 때만, 주기당 한 번 만든다.
    let profiles = null;
    const isSecretary = (session, seen) => {
      if (seen.role === SECRETARY) return true;
      const key = `${session}:${seen.pid}:${seen.startedAt ?? ""}`;
      if (!this.secretaries.has(key)) {
        profiles ??= superProfiles(entries);
        this.secretaries.set(key, profiles.get(seen.role) === "secretary");
      }
      return this.secretaries.get(key);
    };
    const targets = [];
    for (const [session, seen] of observations) {
      if (seen?.alive !== true || typeof seen.screen !== "string") continue;
      if (seen.pid == null || seen.expectedPid == null || String(seen.pid) !== String(seen.expectedPid)) continue;
      if (!CLAUDE.test(String(seen.harness ?? ""))) continue;
      const stop = autoContinueStop(seen.screen);
      if (stop && !isSecretary(session, seen)) targets.push({ session, seen, stop });
      // 입력창에 남은 글 확인은 보류·끔·상한과 무관하게 매 주기 본다(경보를 열어 두는 판정이라 전송 조건과 별개다).
      const draft = stop ? null : stopUnderDraft(seen.screen);
      if (draft) this.noteDraft(session, seen, draft, entries, now);
    }
    if (!this.sender || targets.length === 0 || !autoAllowed) return sent;
    this.load(entries);
    for (const { session, seen, stop } of targets) {
      const base = this.baseRow(session, seen, stop.fingerprint, now);
      // 같은 멈춤은 한 번만 판정한다(보냄·실패·건너뜀·끊긴 시도 모두). 남아 있으면 경보는 지금처럼 난다.
      if (this.rows.some((row) => sameStop(row, base))) continue;
      // 한 주기에 한 세션에는 재개 신호 하나만(일시정지 카드만 맡은 역할도 여기로 온다). 기록 없이 넘기고 다음 주기에 다시 본다.
      if (blocked.has(session)) continue;
      const attempts = this.rows.filter((row) => row.phase === "attempt" && now - rowAt(row) < RESUME_WINDOW_MS);
      const skip = this.switchedOff() ? "switch-off"
        : this.releasedBySecretary(entries, base) ? "secretary-same-stop"
        : attempts.filter((row) => row.session === session).length >= SESSION_RESUMES_PER_WINDOW ? "session-hourly-cap"
        : attempts.length >= TOTAL_RESUMES_PER_WINDOW ? "total-hourly-cap" : null;
      if (skip) {
        try { this.write({ ...base, result: "skipped", reason: skip }); }
        catch (error) { this.print(`[watch] 자동 계속 멈춤 재개 기록 실패: ${error.message}`); }
        this.print(`[감시sh] 자동 계속 멈춤 재개 ${session}: 보내지 않음(${skip})`);
        continue;
      }
      const verify = (screen) => autoContinueStop(screen)?.fingerprint === stop.fingerprint;
      // 전송 묶음이 관찰 뒤 세대 변경(같은 PID로 다시 시작)을 잡도록 이번 순회의 원장 길이를 넘긴다.
      // 손잡이면 원장 길이 대신 이번 수집의 원장 위치다(전송 묶음이 그 뒤에 붙은 수명 사건을 찾는다).
      const cycle = { generation: `${base.pid}:${base.startedAt ?? ""}`,
        snapshot: watchLedgerHandle(entries)?.position ?? entries.length,
        verifyEnter: (screen) => enterSafe(screen, stop.fingerprint) };
      let held;
      try { held = this.sender.hold(seen.role, seen.pid, verify, cycle); } catch (error) { held = reasonOf(error); }
      // 사람이 입력 중이거나 화면이 그새 바뀌었다: 원장 기록 없이 넘기고 다음 주기에 다시 본다(감시 출력에만 이유를 남긴다).
      if (held) { this.print(`[감시sh] 자동 계속 멈춤 재개 ${session}: 이번 주기 보류(${held})`); continue; }
      // 관찰 뒤 사람이 이 역할을 일시정지했을 수 있다. 확인하지 못해도 보내지 않는다. 기록 없이 넘겨, 풀린 주기에 다시 본다.
      let paused = false;
      try { paused = pausedNow ? pausedNow(seen.role) : false; } catch { paused = true; }
      if (paused) { this.print(`[감시sh] 자동 계속 멈춤 재개 ${session}: 이번 주기 보류(hold)`); continue; }
      // 받는 역할의 잠금을 시도 줄보다 먼저 얻는다: 다른 전송·재우기가 잠깐 쥔 것을 실패로 남기면 같은 멈춤을 다시 보내지 않고
      // 시간당 횟수도 쓴다(KDN-TODO-015). 전송은 이 프로세스가 쥔 잠금을 그대로 쓴다.
      let unlock = () => {};
      try { if (this.sender.lock) unlock = this.sender.lock(seen.role); } catch (error) { unlock = null; held = reasonOf(error); }
      if (!unlock) {
        this.print(`[감시sh] 자동 계속 멈춤 재개 ${session}: 이번 주기 보류(${held ?? "역할 잠금 사용 중"})`);
        continue;
      }
      try { if (this.attempt({ base, session, seen, verify, cycle })) sent.add(session); }
      finally {
        try { unlock(); } catch (error) { this.print(`[watch] 역할 잠금을 풀지 못함: ${error.message}`); }
      }
    }
    return sent;
  }

  // 시도 줄 → 전송 → 결과 줄. 보냈으면 true.
  attempt({ base, session, seen, verify, cycle }) {
    // 시도 줄을 먼저 쓴다. 못 쓰면 보내지 않는다(기록 없는 전송은 다음 주기·재시작 뒤 중복 전송이 된다).
    try { this.write({ ...base, phase: "attempt" }); }
    catch (error) { this.print(`[watch] 자동 계속 멈춤 재개 기록 실패(보내지 않음): ${error.message}`); return false; }
    let result = "sent", reason = null, delivery = null;
    try { this.sender.send(seen.role, NUDGE_MESSAGE, seen.pid, verify, cycle); }
    catch (error) {
      delivery = error?.delivery ?? "unknown";
      // 화면에는 들어갔고 영수증 기록만 실패한 경우는 보낸 것이다.
      if (delivery === "sent") reason = "receipt-failed";
      else { result = "failed"; reason = reasonOf(error); }
    }
    try { this.write({ ...base, result, ...(reason ? { reason } : {}), ...(delivery ? { delivery } : {}) }); }
    catch (error) { this.print(`[watch] 자동 계속 멈춤 재개 결과 기록 실패: ${error.message}`); }
    this.print(`[감시sh] 자동 계속 멈춤 재개 ${session}: ${result}${reason ? `(${reason})` : ""}`);
    return result === "sent";
  }
}
