// kadan board: 어느 터미널에서든 한 화면 세 칸(사이드바 / 현재 세션 설명 / 터미널)으로 슈퍼감독들을 모아 보고,
// 고른 세션 창에 같은 화면에서 바로 입력한다. 새 tmux 세션·창·제어 client를 만들지 않고(붙기·분할·크기 조절·종료 길 없음) 세션을 끄지 않는다.
// 키 전달은 floor-tmux의 sendHumanKeys 하나로만 한다(board는 tmux 키 전송 명령을 직접 만들지 않는다).
// 비용(상주 화면): 터미널 칸 포커스 중 tick 200ms에 읽기 2번(약 초당 10번), 포커스 밖은 1.5초에 2번, 칸이 꺼지면 그 칸의 조회는 0.
//   설명 칸은 켜진 때만 고를 때(0.4초 가라앉은 뒤)와 15초 이상 간격으로 GET 1번. 사이드바 summary는 켜진 때만 15초 이상 간격.
//   슈퍼감독 현황·Autopilot 정책은 시작과 r 때만. 원장·카드는 (대시보드가 꺼졌을 때의 시작·r 한 번 말고는) 읽지 않으므로 데이터가 10배여도 tick 비용은 같다.
import { floor } from "../floor.mjs";
import { sendHumanKeys, HUMAN_KEYS_PASTE_LABEL } from "../floor-tmux.mjs";
import { TEST_PORT_UNSET, dashboardRequestPort } from "../quickstart.mjs";
import { ledgerHome } from "../ledger.mjs";
import { die, sessionName } from "../cli-basics.mjs";
import { strictSessions } from "../strict-sessions.mjs";
import { buildEntries, reduceKey } from "../board-model.mjs";
import { createInputParser, listKeys, toSendTokens, ESC_WAIT_MS, PASTE_IDLE_MS } from "../board-input.mjs";
import { renderFrame } from "../board-view.mjs";
import { createTerminal } from "../board-tui.mjs";
import { httpJson, loadDashboard, loadSuperStatus, loadSupers, localSupers, readPanePid, readScreen } from "../board-data.mjs";

export { httpJson, loadDashboard, loadSupers, localSupers };

export const TICK_LIST_MS = 1500;
export const TICK_TERM_MS = 200;
export const SUMMARY_MIN_MS = 15_000;
export const DESC_MIN_MS = 15_000;
export const DESC_SETTLE_MS = 400;
export const INPUT_FLUSH_MS = 50;
export const ENTER_QUIET_MS = 1000; // 입력이 끊긴 뒤 손이 이만큼 멎기 전의 Enter·Tab은 치던 글의 나머지로 본다

export const BOARD_USAGE = "사용법: kadan board [--port 8790]  (한 화면 세 칸: 사이드바 · 현재 세션 설명 · 터미널. 1 2 3 칸 켜고 끄기 · Enter/Tab 터미널 입력 · Ctrl-] 목록으로 · r 새로 읽기 · q 끝)";

// kadan board는 대시보드에 요청을 보낸다: 요청하는 쪽의 포트 풀기(dashboardRequestPort)를 쓴다. 시험 실행 중에 포트를 정하지 않은
// 격리 홈이면 요청 전에 던진다(운영 대시보드의 기본 포트로 가지 않게). 잘못된 --port는 지금처럼 die로 끝낸다.
export function boardPort(flags, home = ledgerHome(), env = process.env) {
  try { return dashboardRequestPort({ home, flags, env }); }
  catch (error) {
    if (String(error?.message).startsWith(TEST_PORT_UNSET)) throw error;
    die(error.message);
  }
}

// tmux 서버가 없으면 빈 목록이고, 그 밖의 조회 실패는 던진다("세션 0개"로 접지 않는다).
export const boardSessions = () => strictSessions().map((s) => s.session);

// 화면·입력·조회를 묶는 본체. 터미널·tmux·HTTP·시계는 모두 deps로 받아 가짜로 시험한다.
export function createBoard(deps) {
  const { fetchJson, term, toSession, local, listSessions, now = Date.now, schedule = setTimeout, cancel = clearTimeout } = deps;
  const read = deps.readScreen ?? readScreen, pidOf = deps.panePid ?? readPanePid, send = deps.sendKeys ?? sendHumanKeys;
  const data = { supers: [], summary: null, autopilotRepos: null, sessions: new Set(), dashboard: "확인 중" };
  const desc = new Map(); // 역할 → {status, at}
  const parser = createInputParser();
  const panes = { side: true, desc: true, term: true };
  let state = { sel: 0, notice: "" }, entries = [], focus = "list", screen = null, loading = false;
  let focusInfo = null, pending = [], flushTimer = null, holdTimer = null, descTimer = null, tickTimer = null, lastSummaryAt = 0, busy = false, closed = false;
  let enterFrom = 0; // 이 시각 전의 목록 Enter·Tab은 받지 않는다(입력이 끊긴 줄 모르고 치던 글의 나머지)
  const selected = () => entries[Math.min(state.sel, entries.length - 1)];
  const notice = (text) => { state = { ...state, notice: text }; };

  // 목록이 바뀌어도 고른(입력 중이면 키가 가는) 세션을 순번이 아니라 이름으로 따라간다. 입력 중이던 세션이 없어졌으면 목록으로 돌아온다.
  const rebuild = () => {
    const target = focusInfo?.session ?? selected()?.session;
    entries = buildEntries({ supers: data.supers, sessions: data.sessions, summary: data.summary,
      autopilotRepos: data.autopilotRepos, toSession });
    const at = entries.findIndex((e) => e.session === target);
    state = { ...state, sel: at === -1 ? Math.max(Math.min(state.sel, entries.length - 1), 0) : at };
    if (at === -1) screen = null;
    if (focus === "term" && !entries[at]?.alive) {
      loseTerminal(`${target}: 목록에서 빠졌거나 세션이 사라져 입력을 멈췄습니다`);
      screen = null;
    }
  };
  const draw = () => {
    if (!term.active || closed) return;
    const { cols, rows } = term.size();
    const entry = selected();
    term.write(renderFrame({ entries, state, focus, panes, cols, rows, term: screen, dashboard: data.dashboard,
      desc: { status: entry ? desc.get(entry.role)?.status ?? null : null, loading } }));
  };
  // 조회가 실패하면 앞서 읽은 목록을 그대로 둔다(일시적 오류로 입력 포커스가 풀리지 않게).
  const readSessions = () => { try { data.sessions = new Set(listSessions()); } catch {} };

  function loseTerminal(message) {
    focus = "list"; focusInfo = null; pending = [];
    if (message) enterFrom = now() + ENTER_QUIET_MS; // Ctrl-]로 스스로 나온 때는 막지 않는다
    // 해석기와 대기 타이머는 그대로 둔다: 붙여넣기(시작 표시가 쪼개진 것 포함) 도중이면 끝까지 이어 받아 목록에서 버린다.
    // 비우면 나머지 조각의 Enter·q가 목록 키로 읽힌다.
    if (flushTimer) { cancel(flushTimer); flushTimer = null; }
    notice(message);
  }

  async function loadDesc() {
    const entry = selected();
    if (!panes.desc || !entry || loading || closed) return;
    const cached = desc.get(entry.role);
    if (cached && now() - cached.at < DESC_MIN_MS) return;
    loading = true; draw();
    try { desc.set(entry.role, { status: await loadSuperStatus({ fetchJson, role: entry.role }), at: now() }); }
    finally { loading = false; draw(); }
  }
  function settleDesc() {
    if (descTimer) cancel(descTimer);
    descTimer = panes.desc ? schedule(() => { descTimer = null; loadDesc().catch(() => {}); }, DESC_SETTLE_MS) : null;
  }

  async function refresh({ full }) {
    if (busy || closed) return;
    busy = true;
    try {
      if (full) { data.supers = (await loadSupers({ fetchJson, local })).supers; desc.clear(); }
      if (full || panes.side) {
        const dash = await loadDashboard({ fetchJson, autopilot: full });
        data.summary = dash.summary;
        if (full) data.autopilotRepos = dash.autopilotRepos;
        data.dashboard = dash.summary ? "연결됨" : "연결 안 됨 (뱃지 ?)";
      }
      readSessions(); lastSummaryAt = now(); rebuild(); draw();
      if (full) settleDesc();
    } finally { busy = false; }
  }

  function tick() {
    tickTimer = null;
    if (closed) return;
    const entry = selected();
    if (panes.term && entry?.alive) {
      screen = read(entry.session);
      if (!screen || screen.dead) { // 세션이 사라졌거나 pane이 죽음
        if (focus === "term") loseTerminal(`${entry.session}: 세션이 사라져 입력을 멈췄습니다`);
        data.sessions.delete(entry.session); rebuild(); screen = null;
      }
    } else screen = null;
    draw();
    if (panes.side && now() - lastSummaryAt >= SUMMARY_MIN_MS) refresh({ full: false }).catch(() => {});
    if (panes.desc && entry && !descTimer) loadDesc().catch(() => {});
    start();
  }
  function start() { if (!closed && !tickTimer) tickTimer = schedule(tick, focus === "term" ? TICK_TERM_MS : TICK_LIST_MS); }

  function flush() {
    flushTimer = null;
    if (focus !== "term" || !focusInfo || !pending.length) { pending = []; return; }
    const { tokens, over } = toSendTokens(pending);
    pending = [];
    if (over) { notice(`붙여넣기가 너무 커서(${HUMAN_KEYS_PASTE_LABEL} 초과) 보내지 않았습니다`); draw(); return; }
    try {
      send(focusInfo.session, tokens, { allowed: new Set(entries.map((e) => e.session)), expectedPid: focusInfo.pid, guard: focusInfo.guard });
    } catch (error) {
      loseTerminal(error.message); // 입력을 버리고 목록 포커스로 돌아온다
    }
    if (tickTimer) { cancel(tickTimer); tickTimer = null; }
    tick(); // 보낸 키의 결과를 바로 보여 준다
  }

  function focusTerminal() {
    const entry = selected();
    if (!entry?.alive) return;
    const pid = pidOf(entry.session);
    if (!pid) { notice(`${entry.session}: pane PID를 읽지 못해 입력하지 않습니다`); return; }
    panes.term = true;
    focusInfo = { session: entry.session, pid, guard: {} };
    focus = "term"; pending = []; // 해석기에 남은 것은 Enter 뒤에 온 붙여넣기 앞부분일 수 있어 비우지 않는다
    notice("");
  }

  function clearHold() { if (holdTimer) { cancel(holdTimer); holdTimer = null; } }
  // 이어질 조각을 기다리는 중이면(단독 ESC 50ms·끝 표시 없는 붙여넣기 2초) 시간이 지났을 때 expire로 마무리한다.
  function armHold() {
    clearHold();
    const waiting = parser.waiting();
    if (waiting) holdTimer = schedule(onHoldExpired, waiting === "paste" ? PASTE_IDLE_MS : ESC_WAIT_MS);
  }
  function onHoldExpired() {
    holdTimer = null;
    if (closed) return;
    const { tokens, dropped } = parser.expire();
    if (dropped) notice("붙여넣기 끝 표시가 오지 않아 보내지 않고 버렸습니다");
    handle(tokens);
    if (dropped && focus === "term") draw();
  }

  function onInput(chunk) {
    if (closed) return;
    handle(parser.feed(chunk));
    if (!closed) armHold();
  }

  function handle(parsed) {
    if (focus === "term") {
      const leave = parsed.findIndex((t) => t.type === "leave");
      pending.push(...(leave === -1 ? parsed : parsed.slice(0, leave)));
      if (leave !== -1) { flush(); if (focus === "term") loseTerminal(""); draw(); start(); return; }
      if (pending.length && !flushTimer) flushTimer = schedule(flush, INPUT_FLUSH_MS);
      return;
    }
    const quiet = parsed.length > 0 && now() < enterFrom;
    if (quiet) enterFrom = now() + ENTER_QUIET_MS; // 계속 치는 동안은 이어서 막는다
    for (const key of listKeys(parsed)) {
      if (quiet && key === "enter") continue;
      const next = reduceKey(state, key, entries);
      const moved = next.state.sel !== state.sel;
      state = next.state;
      if (moved) { screen = null; settleDesc(); }
      if (next.action === "quit") { close(); return; }
      if (next.action === "refresh") refresh({ full: true }).catch(() => {});
      if (next.action === "focus-term") focusTerminal();
      if (focus === "term") break; // 같은 조각의 남은 키로 목록을 옮기거나 끝내지 않는다
      if (next.action?.startsWith("toggle-")) {
        const name = { 1: "side", 2: "desc", 3: "term" }[next.action.slice(7)];
        panes[name] = !panes[name];
        if (name === "desc") settleDesc();
        if (name === "side" && panes.side) lastSummaryAt = 0;
        if (name === "term" && !panes.term) screen = null;
      }
    }
    if (tickTimer) { cancel(tickTimer); tickTimer = null; }
    tick();
  }

  function close() {
    closed = true;
    for (const timer of [flushTimer, holdTimer, descTimer, tickTimer]) if (timer) cancel(timer);
    flushTimer = holdTimer = descTimer = tickTimer = null;
    deps.onClose?.();
  }
  async function open() { readSessions(); rebuild(); draw(); start(); await refresh({ full: true }); }

  return { open, onInput, tick, flush, close, draw, refresh,
    get state() { return { ...state, focus, panes: { ...panes }, entries, focusInfo, screen, desc } } };
}

export async function cmdBoard(_argv, flags) {
  if (flags.help) { console.log(BOARD_USAGE); return; }
  if (floor.name !== "tmux") { console.log("kadan board는 tmux 바닥에서만 지원합니다 (herdr 바닥은 미지원)"); return; }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    die("kadan board는 터미널에서 직접 실행해야 한다 (입력이 터미널이 아님)");
  }
  const term = createTerminal();
  let done = null;
  const finished = new Promise((resolve) => { done = resolve; });
  const board = createBoard({
    fetchJson: httpJson(boardPort(flags)), term, local: () => localSupers(), toSession: sessionName,
    listSessions: boardSessions,
    onClose: () => done(),
  });
  const onData = (chunk) => board.onInput(chunk);
  const shutdown = () => board.close();
  const redraw = () => board.draw();
  process.once("exit", () => term.restore());
  process.on("SIGTERM", shutdown); process.on("SIGHUP", shutdown); process.on("SIGINT", shutdown);
  process.stdout.on("resize", redraw);
  try {
    term.enter();
    process.stdin.on("data", onData);
    await board.open();
    await finished;
  } finally {
    process.stdin.off("data", onData);
    process.stdout.off("resize", redraw);
    process.off("SIGTERM", shutdown); process.off("SIGHUP", shutdown); process.off("SIGINT", shutdown);
    term.restore();
  }
}
