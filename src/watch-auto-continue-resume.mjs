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
// 같은 멈춤 = 세션 + 시작 세대(시작 시각·PID) + 멈춤 화면 지문. 지문은 멈춤 줄과 그 위 글줄만 쓴다(바닥글의 남은 시간·ctx%는 빠진다).
// 중복 막기·상한은 원장의 `auto-continue-resume` 줄로 센다: 보내기 전에 시도 줄을 먼저 쓰고(못 쓰면 보내지 않는다) 결과 줄을 뒤에 쓴다.
// 결과 줄 없는 시도 줄은 "이미 시도"로 센다. 감시기를 다시 켜도 같은 원장이면 다시 보내지 않는다.
// 비용: 주기당 역할 수 × 화면 한 장 훑기. 원장은 새로 읽지 않고 이번 주기가 이미 읽은 배열만 쓴다. 그 배열을 훑는 것은 두 경우뿐이다:
// (1) 멈춤을 처음 본 주기에 이 종류의 줄을 모으는 한 번(감시기 수명당 1회, 그 뒤로는 이 감시기가 쓴 줄을 메모리에 덧붙인다),
// (2) 멈춤 화면을 처음 보인 세션 세대가 있는 주기에 비서 프로필 표를 만드는 한 번(주기당 최대 1회, 세대마다 결과를 기억한다).
// 같은 멈춤이 몇 시간 남아 있어도 주기마다 훑지 않는다. 원장이 10배면 그 훑기들만 10배다.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { claudeLimitLine, CLAUDE_AUTO_CONTINUE_STOPPED } from "./claude-limit-line.mjs";
import { inputReady, NUDGE_MESSAGE } from "./claude-nudge.mjs";
import { choiceDialog } from "./choice-dialog.mjs";
import { readStatusLine } from "./watch-status-line.mjs";
import { superProfiles } from "./super-role.mjs";
import { SECRETARY } from "./mailbox.mjs";

export const AUTO_CONTINUE_RESUME_KIND = "auto-continue-resume";
export const AUTO_CONTINUE_RESUME_OFF = "auto-continue-resume.off";
export const RESUME_WINDOW_MS = 60 * 60_000;
export const SESSION_RESUMES_PER_WINDOW = 2;
export const TOTAL_RESUMES_PER_WINDOW = 30;
const CLAUDE = /^(?:kadan-)?claude$/iu;
// 지문에 쓰는 글줄 수(멈춤 줄 포함). 화면 맨 위 줄은 스크롤로 밀릴 수 있어 멈춤 줄 가까운 줄만 쓴다.
const FINGERPRINT_LINES = 12;

export const isAutoContinueStopLine = (line) => CLAUDE_AUTO_CONTINUE_STOPPED.test(String(line ?? ""));

// 화면 한 장의 판정. 재개 대상이면 { line, fingerprint }, 아니면 null(모르면 대상이 아니다).
export function autoContinueStop(screen) {
  if (typeof screen !== "string") return null;
  const found = claudeLimitLine(screen);
  if (!found || !isAutoContinueStopLine(found.line)) return null;
  if (!inputReady(screen) || choiceDialog(screen)) return null;
  const lines = screen.split("\n");
  // 응답 줄은 첫 칸에서 시작한다. 들여쓴 `⏺` 줄은 사람 입력·우편 본문(`❯ 보낸이 → 받는이` 아래 두 칸 들여쓴 미리보기)에
  // 인용된 글일 수 있어 보내지 않는다(claudeLimitLine은 머리표가 있으면 들여쓴 줄도 받는다 — 경보 판정은 그대로 둔다).
  if (!/^⏺\s/u.test(lines[found.at] ?? "")) return null;
  // 멈춤 줄 아래에 일하는 표시가 있으면 지난 멈춤이다(경보 쪽 withoutWorkingResumeStops와 같은 기준).
  if (readStatusLine(lines.slice(found.at + 1).join("\n")).kind === "working") return null;
  const above = lines.slice(0, found.at + 1).map((line) => line.trimEnd()).filter((line) => line.trim() !== "");
  const fingerprint = createHash("sha256").update(above.slice(-FINGERPRINT_LINES).join("\n")).digest("hex").slice(0, 16);
  return { line: found.line, fingerprint };
}

const rowAt = (row) => (Number.isFinite(row?.at) ? row.at : Date.parse(row?.t));
const reasonOf = (error) => String(error?.code ?? error?.message ?? error).split("\n")[0].slice(0, 120);

export class AutoContinueResume {
  // sender: { hold(role, pid, verify) → 보류 이유 글자 또는 null, send(role, message, pid, verify) } 또는 null(보내지 않는다).
  //   verify(screen): 보내기 직전 다시 읽은 화면이 같은 멈춤인지. hold는 기록 전에 보는 일시 보류(사람 입력·화면 변경·세대 변경)다.
  // home: 원장 홈 경로 또는 그것을 주는 함수(끔 파일 자리). 대상이 있는 주기에만 읽는다.
  constructor({ record = () => {}, sender = null, home = null, print = () => {}, exists = fs.existsSync } = {}) {
    Object.assign(this, { record, sender, home, print, exists });
    this.rows = null;              // 원장의 auto-continue-resume 줄(처음 대상을 본 주기에 한 번 채운다)
    this.secretaries = new Map();  // 세션 세대(세션:PID:시작 시각) → 비서 프로필인가(세대마다 한 번 정한다)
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

  // observations: 이번 순회에 읽은 화면(collectRoles). entries: 이번 순회가 이미 읽은 원장 배열(거르지 않은 것).
  // blocked: 이번 주기에 다른 재개 신호·선택 창이 걸린 세션. autoAllowed: 정기 대조 보류 중이면 false.
  // 반환: 이번 주기에 재개 문구를 보낸 세션 집합.
  tick({ observations, entries = [], now, blocked = new Set(), autoAllowed = true }) {
    const sent = new Set();
    if (!this.sender) return sent;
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
    }
    if (targets.length === 0 || !autoAllowed) return sent;
    this.rows ??= entries.filter((entry) => entry?.kind === AUTO_CONTINUE_RESUME_KIND);
    for (const { session, seen, stop } of targets) {
      const generation = { pid: String(seen.pid), startedAt: seen.startedAt ?? null };
      const sameStop = (row) => row.session === session && String(row.pid) === generation.pid
        && (row.startedAt ?? null) === generation.startedAt && row.fingerprint === stop.fingerprint;
      // 같은 멈춤은 한 번만 판정한다(보냄·실패·건너뜀·끊긴 시도 모두). 남아 있으면 경보는 지금처럼 난다.
      if (this.rows.some(sameStop)) continue;
      // 한 주기에 한 세션에는 재개 신호 하나만. 기록 없이 넘기고 다음 주기에 다시 본다.
      if (blocked.has(session)) continue;
      const base = { kind: AUTO_CONTINUE_RESUME_KIND, by: "watch", role: seen.role, session, ...generation,
        fingerprint: stop.fingerprint, at: now };
      const attempts = this.rows.filter((row) => row.phase === "attempt" && now - rowAt(row) < RESUME_WINDOW_MS);
      const skip = this.switchedOff() ? "switch-off"
        : attempts.filter((row) => row.session === session).length >= SESSION_RESUMES_PER_WINDOW ? "session-hourly-cap"
        : attempts.length >= TOTAL_RESUMES_PER_WINDOW ? "total-hourly-cap" : null;
      if (skip) {
        try { this.write({ ...base, result: "skipped", reason: skip }); }
        catch (error) { this.print(`[watch] 자동 계속 멈춤 재개 기록 실패: ${error.message}`); }
        this.print(`[감시sh] 자동 계속 멈춤 재개 ${session}: 보내지 않음(${skip})`);
        continue;
      }
      const verify = (screen) => autoContinueStop(screen)?.fingerprint === stop.fingerprint;
      let held;
      try { held = this.sender.hold(seen.role, seen.pid, verify); } catch (error) { held = reasonOf(error); }
      // 사람이 입력 중이거나 화면이 그새 바뀌었다: 원장 기록 없이 넘기고 다음 주기에 다시 본다(감시 출력에만 이유를 남긴다).
      if (held) { this.print(`[감시sh] 자동 계속 멈춤 재개 ${session}: 이번 주기 보류(${held})`); continue; }
      // 시도 줄을 먼저 쓴다. 못 쓰면 보내지 않는다(기록 없는 전송은 다음 주기·재시작 뒤 중복 전송이 된다).
      try { this.write({ ...base, phase: "attempt" }); }
      catch (error) { this.print(`[watch] 자동 계속 멈춤 재개 기록 실패(보내지 않음): ${error.message}`); continue; }
      let result = "sent", reason = null, delivery = null;
      try { this.sender.send(seen.role, NUDGE_MESSAGE, seen.pid, verify); }
      catch (error) {
        delivery = error?.delivery ?? "unknown";
        // 화면에는 들어갔고 영수증 기록만 실패한 경우는 보낸 것이다.
        if (delivery === "sent") reason = "receipt-failed";
        else { result = "failed"; reason = reasonOf(error); }
      }
      try { this.write({ ...base, result, ...(reason ? { reason } : {}), ...(delivery ? { delivery } : {}) }); }
      catch (error) { this.print(`[watch] 자동 계속 멈춤 재개 결과 기록 실패: ${error.message}`); }
      this.print(`[감시sh] 자동 계속 멈춤 재개 ${session}: ${result}${reason ? `(${reason})` : ""}`);
      if (result === "sent") sent.add(session);
    }
    return sent;
  }
}
