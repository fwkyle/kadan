// 로티 데몬을 다시 켜면 tmux 세션(에이전트)은 살고 그 세션을 보여 주던 로티 탭만 죽는다.
// 기록된 로티 탭이 죽은 세션에만 새 탭을 붙인다 (2026-09-23 [kyle] 결정: 연결 수가 아니라 탭 상태로 판단).
import { advanceStart, shownStart } from "./lifecycle-tail.mjs";

const ALIVE_STATES = new Set(["running", "created"]);
const NOT_FOUND = "ROTTIE_TERMINAL_NOT_FOUND";
export const UNKNOWN_STATE = "unknown";

// 로티 탭 하나의 상태 판정. kadan restore와 비서 탭(secretary-tab.mjs)이 이 함수 하나로 읽는다.
// shown: showRottieWindow의 답. clients(session): tmux에서 그 세션에 붙은 화면 수 {ok: true, count} | {ok: false, code}.
// 반환 verdict: "alive"(그대로 둔다) | "replace"(새 탭으로 바꿔도 된다, state에 옛 상태) | "unclear"(모르므로 열지 않는다).
// - 로티가 끝났다고 확정한 exited와 이미 없는 탭(NOT_FOUND)만 바로 바꾼다. 처음 보는 상태·빈 값·조회 실패는 모르는 것이다.
// - unknown은 종료 확정이 아니라 "지금 데몬 목록에 없는 기록"이다. 엔진 일부가 응답하지 못한 때에도 같은 답이 온다.
//   그래서 tmux에 이 세션을 보는 화면이 확실히 0일 때만 바꾼다(살아 있는 로티 탭도 client로 붙으므로 1 이상이다).
//   이때만 tmux에 묻고, 읽은 결과를 seen에 담는다.
export function judgeRottieTab({ shown, session, clients }) {
  if (!shown.ok) return shown.code === NOT_FOUND ? { verdict: "replace", state: "없음" } : { verdict: "unclear", seen: null };
  if (ALIVE_STATES.has(shown.state)) return { verdict: "alive" };
  if (shown.state === "exited") return { verdict: "replace", state: shown.state };
  if (shown.state !== UNKNOWN_STATE || !clients) return { verdict: "unclear", seen: null };
  let read;
  try { read = clients(session); } catch (error) { read = { ok: false, code: error?.code || "tmux-error" }; }
  const seen = read?.ok === true && Number.isInteger(read.count) && read.count >= 0 ? read
    : read?.ok === false ? read : { ok: false, code: "tmux-unreadable" };
  return seen.ok && seen.count === 0 ? { verdict: "replace", state: shown.state, seen } : { verdict: "unclear", seen };
}

// 탭 상태를 몰라 새 탭을 열지 않는 이유(사람이 읽는 한 줄).
function unclearReason(state, seen) {
  const why = !seen ? "" : seen.ok ? `, 이 세션을 보는 화면 ${seen.count}개` : `, 이 세션을 보는 화면 수를 읽지 못함: ${seen.code}`;
  return `탭이 끝났는지 알 수 없어 새 탭을 열지 않음(로티 상태 ${state || "빈 값"}${why})`;
}

// 세션이 지금 쓰는 로티 탭. 마지막 start에 탭이 있어야 로티 창 세션이고, 그 뒤 restore가 남긴
// window 기록이 탭 번호를 갈아 끼운다. 마지막 start에 탭이 없으면 숨김이거나 로티 밖에서 띄운 세션이다.
// 폴더(cwd)만 그 세대를 띄운 start에서 읽는다: 살아 있는 역할에 다른 폴더에서 start를 다시 치면 마지막 start의 폴더는 다시 친 쪽이다.
// 띄운 기록이 entries에 없으면(마지막 start부터만 읽은 빠른 길 등) 마지막 start의 폴더다.
export function currentRottieWindow(entries, session) {
  let window = null;
  let hiddenStart = null;
  let generation = null;
  for (const entry of entries ?? []) {
    if (entry?.session !== session) continue;
    generation = advanceStart(generation, entry);
    if (entry.kind === "start") {
      hiddenStart = entry.rottieTerminalId ? null : entry;
      window = entry.rottieTerminalId
        ? { role: entry.role, cwd: entry.cwd, rottieTerminalId: entry.rottieTerminalId }
        : null;
    } else if (entry.kind === "window" && entry.rottieTerminalId) {
      if (window) window = { ...window, rottieTerminalId: entry.rottieTerminalId };
      else if (hiddenStart && entry.panePid
        && String(entry.panePid) === String(hiddenStart.panePid)) {
        window = {role: hiddenStart.role, cwd: hiddenStart.cwd, rottieTerminalId: entry.rottieTerminalId};
      }
    }
  }
  return window && { ...window, cwd: shownStart(generation)?.cwd ?? window.cwd };
}

// 복구 대상을 고른다. 탭 조회가 하나라도 실패하면 아무것도 고르지 않는다(모르면 판단하지 않는다).
// clients는 로티가 unknown이라고 답한 탭에만 부른다. 주지 않으면 unknown 탭은 고르지 않는다.
export function planRestore({ sessions, entries, only = null, show, clients }) {
  const items = [];
  const alive = new Set(sessions.map((item) => item.session));
  for (const wanted of only ?? []) {
    if (!alive.has(wanted)) items.push({ session: wanted, action: "skip", reason: "세션 없음" });
  }
  for (const item of sessions) {
    if (only && !only.includes(item.session)) continue;
    const window = currentRottieWindow(entries, item.session);
    if (!window) {
      items.push({ session: item.session, action: "skip", reason: "로티 창 기록 없음" });
      continue;
    }
    const shown = show(window.rottieTerminalId);
    const judged = judgeRottieTab({ shown, session: item.session, clients });
    if (!shown.ok && judged.verdict === "unclear") {
      return { error: `탭 ${window.rottieTerminalId}(${item.session}) 상태 조회 실패: ${shown.code}` };
    }
    const state = shown.ok ? shown.state : judged.state;
    const base = {
      session: item.session,
      role: window.role ?? item.session.replace(/^kadan-/, ""),
      cwd: window.cwd,
      pid: item.pid,
      oldTerminalId: window.rottieTerminalId,
      oldState: state,
    };
    if (judged.verdict === "replace") items.push({ ...base, action: "restore" });
    else items.push({ ...base, action: "skip",
      reason: judged.verdict === "alive" ? `탭 살아 있음(${state})` : unclearReason(state, judged.seen) });
  }
  return { items };
}

// 고른 세션마다 새 탭을 붙이고, 원장에는 start가 아니라 window 기록만 남긴다 — start를 새로 쓰면
// 모델 표시·감시 기준이 재시작처럼 흔들린다. 죽은 옛 탭은 한 번 지워 보고 실패는 알리기만 한다.
// 옛 탭이 unknown이면 순서가 반대다(openSecretaryTab과 같다): 로티에 옛 탭 제거를 먼저 시키고, 지워졌거나 이미 없을 때만 새 탭을 연다.
// 로티는 살아 있을 수 있는 탭의 제거를 스스로 거절하므로, 거절은 "아직 살아 있을 수 있다"는 답이다.
// 새 탭의 멱등 키는 바꾸려는 옛 탭 ID에서 정해진다(openSecretaryTab의 재시도 키와 같다). 탭은 만들어졌는데 응답만 잃었을 때
// 다시 치면 로티가 그 탭을 돌려준다. 키가 시각마다 다르면 탭이 하나 더 생긴다. 옛 탭이 다르면 키도 다르다.
export function runRestore({ items, open, remove, record, print }) {
  let failed = 0;
  for (const item of items) {
    if (item.action !== "restore") {
      print(`건너뜀: ${item.session} — ${item.reason}`);
      continue;
    }
    const removeFirst = item.oldState === UNKNOWN_STATE;
    if (removeFirst) {
      const removal = remove(item.oldTerminalId);
      if (!removal.removed && removal.code !== NOT_FOUND) {
        failed += 1;
        print(`복구 실패: ${item.session} — 로티가 옛 탭 ${item.oldTerminalId}을 지우지 못해(${removal.code}) 새 탭을 열지 않았다`);
        continue;
      }
    }
    const idempotencyKey = `kadan-${item.session}-${item.pid}-after-${String(item.oldTerminalId).slice(0, 36)}`;
    const window = open({ ...item, idempotencyKey });
    // 방금 지운 옛 탭과 같은 ID가 오면 새로 연 탭이 아니다.
    if (!window?.rottieTerminalId || (removeFirst && window.rottieTerminalId === item.oldTerminalId)) {
      failed += 1;
      print(`복구 실패: ${item.session} — 새 탭을 붙이지 못했다${removeFirst ? "(옛 탭은 이미 지웠다)" : ""}`);
      continue;
    }
    record({
      kind: "window",
      role: item.role,
      session: item.session,
      rottieTerminalId: window.rottieTerminalId,
      restoredFrom: item.oldTerminalId,
      oldState: item.oldState,
      ...(item.pid ? { panePid: item.pid } : {}),
    });
    print(`복구: ${item.session} (옛 탭 ${item.oldTerminalId} ${item.oldState} → 새 탭 ${window.rottieTerminalId})`);
    if (removeFirst || item.oldState === "없음") continue;
    const removal = remove(item.oldTerminalId);
    if (!removal.removed) print(`  옛 탭 제거 실패: ${removal.code} — 목록에 '종료됨'으로 남는다`);
  }
  return { failed };
}
