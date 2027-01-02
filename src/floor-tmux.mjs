// tmux 바닥 — 만들기·생존·PID·전달·읽기·종료·목록·변화 대기를 전담한다.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { matchesAiProcess } from "./ai-identity.mjs";
// 서로 부르는 모듈이다(choice-dialog.mjs도 이 파일의 화면 판정을 쓴다). 양쪽 다 함수 안에서만 쓰므로 읽는 순서와 무관하다.
import { accountCopyConfirm, choiceDialog, genericChoiceDialog } from "./choice-dialog.mjs";
import { claudeLimitMenu } from "./claude-limit-menu.mjs";
import { splitGhostText } from "./ghost-text.mjs";
import { inlineScreenEnv } from "./inline-screen.mjs";
import { describeCommand } from "./command-summary.mjs";
import { ledgerHome } from "./ledger.mjs";
import { assertNotLiveFloor } from "./live-floor-guard.mjs";
import { assertRottieArgv } from "./rottie-cli.mjs";
import { HUMAN_IDLE_MS, forcedIdleMsFor } from "./notification-guard.mjs";
import { prepareOutputLog } from "./output-log.mjs";
import { descendantPids } from "./process-tree.mjs";
import { spoolHome } from "./stop-hook-spool.mjs";
import {assertSessionPid} from './session-ownership.mjs';

export const SOCKET = process.env.KADAN_SOCKET || process.env.KADAN_LITE_SOCKET || "kadan";

export function currentSocket() {
  return process.env.KADAN_SOCKET || process.env.KADAN_LITE_SOCKET || SOCKET;
}

export function tmuxConfText() {
  return [
    "set -g status off",
    "set -g prefix None",
    "set -g mouse on",
    "set -sg escape-time 0",
    "set -g history-limit 50000",
    "",
  ].join("\n");
}

export function tmuxConfPath(home = ledgerHome()) {
  return path.join(home, "tmux.conf");
}

export function ensureTmuxConf(home = ledgerHome()) {
  const conf = tmuxConfPath(home);
  if (!fs.existsSync(conf)) {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(conf, tmuxConfText());
  }
  return conf;
}

// tmux 서버를 처음 만든 클라이언트의 환경이 서버 전역 환경으로 복사된다. 창 선택 값이 그 뒤 모든 세션에 새지 않게
// 클라이언트로 넘기는 환경에서 뺀다(2026-11-02). 이 프로세스 자신의 판단(effectiveWindow)은 process.env를 그대로 쓴다.
export const TMUX_CLIENT_ENV_STRIP = ["KADAN_WINDOW", "KADAN_ROTTIE_BIN", "KADAN_WINDOW_FORCE",
  "KADAN_PANE_SOCKET", "KADAN_SERVER_RESTORE_ID", "KADAN_SERVER_RESTORE_OF", "KADAN_HANDOVER_ID",
  // 시험 실행기(tests/run.mjs)가 켜 둔 메모리 확인 끄기가 역할 세션에 새면 그 역할의 무거운 작업이 메모리를 안 잰다(2026-11-21). 끄려면 $KADAN_HOME/memory-check.off.
  "KADAN_MEMORY_CHECK",
  // 자유 세션(solo) 창 안에서 처음 띄운 tmux 서버에 solo 표시가 전역으로 남으면, 그 뒤 프로필 없는 세션·기반 세션의 Stop 훅이 꺼진다.
  // 세션마다 -e로 준 값만 쓴다(buildTmuxCreateArgv).
  "KADAN_ROLE_PROFILE"];
export function tmuxClientEnv(env = process.env) {
  const clean = { ...env };
  for (const name of TMUX_CLIENT_ENV_STRIP) delete clean[name];
  return clean;
}

export function tmux(args, input = undefined, options = {}) {
  assertNotLiveFloor();
  const conf = tmuxConfPath(options.home);
  const prefixArgs = fs.existsSync(conf) ? ["-f", conf] : [];
  // -u: LANG 없는 서버·컨테이너에서도 한글 세션 이름과 탭 구분자를 '_'로 바꾸지 않게 한다.
  return spawnSync("tmux", ["-u", "-L", currentSocket(), ...prefixArgs, ...args], {
    input,
    encoding: "utf8",
    env: tmuxClientEnv(),
    ...(options.timeout ? {timeout: options.timeout} : {}),
  });
}

function tmuxOut(args, input, options) {
  const result = tmux(args, input, options);
  if (result.status !== 0) {
    throw new Error(`tmux ${args.join(" ")} 실패: ${(result.stderr || "").trim()}`);
  }
  return result.stdout;
}

export function hasSession(session, { home } = {}) {
  return tmux(["has-session", "-t", `=${session}`], undefined, { home }).status === 0;
}

function panePid(session, { home } = {}) {
  const result = tmux(["display-message", "-p", "-t", `=${session}:`, "#{pane_pid}"], undefined, { home });
  return result.status === 0 ? result.stdout.trim() : null;
}

// 세션의 모든 창·화면 상태. 'dead'(전부 프로세스 없음) | 'live'(전부 살아 있음) | 'mixed'(일부만 죽음) | 'unknown'(조회 실패·세션 없음).
// 살아 있는 화면이 하나라도 있으면 세션을 지우면 안 되므로, 첫 화면만 보지 않고 -s로 세션 전체를 본다.
export function paneState(session) {
  const result = tmux(["list-panes", "-s", "-t", `=${session}`, "-F", "#{pane_dead}"]);
  if (result.status !== 0) return "unknown";
  const flags = result.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  if (!flags.length || flags.some((flag) => flag !== "0" && flag !== "1")) return "unknown";
  const dead = flags.filter((flag) => flag === "1").length;
  return dead === flags.length ? "dead" : dead === 0 ? "live" : "mixed";
}

// 죽은 창의 마지막 화면(스크롤 기록 포함 뒤쪽 lines줄).
export function captureTail(session, lines = 200) {
  const result = tmux(["capture-pane", "-p", "-S", `-${lines}`, "-t", `=${session}:`]);
  return result.status === 0 ? result.stdout : "";
}

// 화면을 -e(색 포함)로 한 번만 떠서 판정용·표시용 글자를 함께 낸다(ghost-text.mjs). 조회 실패는 null.
function captureSplit(session) {
  const result = tmux(["capture-pane", "-e", "-p", "-t", `=${session}:`]);
  return result.status === 0 ? splitGhostText(result.stdout) : null;
}

// 판정용: 입력칸의 흐린 추천 문구를 뺀 화면. 감시기·완료 판정은 모두 이것만 읽는다.
// 조회 실패는 null이다. 빈 글자는 "읽었는데 비어 있음"(막 띄운 세션)이라 둘을 섞지 않는다.
export function capturePane(session) {
  return captureSplit(session)?.judge ?? null;
}

// 표시용(kadan read): 입력칸의 흐린 추천 문구를 `(추천 문구: …)`로 보인다.
export function capturePaneView(session) {
  return captureSplit(session)?.view ?? "";
}

// 이전 단일 파일 주소. 신규 세션은 prepareOutputLog의 manifest 경로를 기록한다.
export function outputLogPath(session, home = ledgerHome(), compressed = true) {
  return path.join(home, "out", `${session}.log${compressed?'.gz':''}`);
}

function attachOutputLog(session, home = ledgerHome()) {
  // 새 세션에만 붙인다. 실행 중인 로거와 기존 원문·압축 로그를 교체하지 않는다.
  const compressed=spawnSync("gzip",["--version"],{stdio:"ignore",timeout:1000}).status===0;
  const split=spawnSync("/bin/sh",["-c","command -v split >/dev/null && test -x /bin/bash"],{
    stdio:"ignore",timeout:1000,
  }).status===0;
  if(!compressed)console.error("경고: gzip 사용 불가 — 출력은 원문 조각으로 보존합니다");
  if(!split)console.error("경고: 출력 분할 도구 사용 불가 — 이번 세션 출력은 크기 상한 없이 보존합니다");
  let log;
  try {
    log = prepareOutputLog(session, home, {compressed, split});
  } catch (error) {
    console.error(`경고: 출력 폴더 생성 실패: ${error.message}`);
    return null;
  }
  const result = tmux(["pipe-pane", "-t", `=${session}:`, log.command], undefined, { home });
  if (result.status !== 0) {
    console.error(`경고: 출력 로그 설정 실패: ${(result.stderr || "").trim()}`);
    return null;
  }
  return log.manifestPath;
}

export function buildRottieCreateArgv({ role, session, cwd, socket, panePid: pid, command, idempotencyKey }) {
  return [
    "terminal",
    "create",
    "--workspace",
    cwd,
    "--title",
    role,
    "--command",
    command ?? `tmux -L ${socket} attach -t ${session}`,
    "--idempotency-key",
    idempotencyKey ?? `kadan-${session}-${pid}`,
    "--json",
  ];
}

export function parseRottieCreateResult(stdoutText) {
  try {
    const value = JSON.parse(stdoutText);
    if (value?.ok === true && value.result?.terminal?.id) {
      return {
        ok: true,
        id: value.result.terminal.id,
        pid: value.result.terminal.pid,
        // 로티는 같은 멱등 키·같은 인자에 기존 탭을 돌려주며 created:false를 준다. 이번 호출이 만든 탭이 아니라는 표시만 더한다.
        ...(value.result.created === false ? { created: false } : {}),
      };
    }
    return { ok: false, code: value?.error?.code || "ROTTIE_UNKNOWN" };
  } catch {
    return { ok: false, code: "ROTTIE_JSON_PARSE" };
  }
}

export function rottieConnectivity({ bin, spawnFn = spawnSync }) {
  try {
    const result = spawnFn(bin, ["status", "--json"], { encoding: "utf8" });
    let reply;
    try {
      reply = JSON.parse(result.stdout || "{}");
    } catch {
      // A non-JSON status failure still reports spawn/stderr evidence below.
    }
    const identity = { bundleId: reply?.runtime?.bundleId, build: reply?.runtime?.build };
    if (reply?.ok === true) return { ok: true, ...identity };
    return {
      ok: false,
      code: reply?.error?.code || result.error?.code || "ROTTIE_STATUS_FAILED",
      ...identity,
      message: reply?.error?.message || result.error?.message || (result.stderr || "").trim() || "Rottie status failed",
    };
  } catch (error) {
    return { ok: false, code: error.code || "ROTTIE_STATUS_FAILED", bundleId: undefined, build: undefined, message: error.message || String(error) };
  }
}

export function closeRottieWindow({ bin, terminalId, spawnFn = spawnSync }) {
  try {
    const result = spawnFn(bin, ["terminal", "close", "--terminal", terminalId, "--json"], { encoding: "utf8" });
    if (result.status === 0) return { closed: true };
    let error;
    try {
      error = JSON.parse(result.stdout || "{}").error;
    } catch {
      // Non-JSON failures still carry the process exit status and stderr.
    }
    return {
      closed: false,
      code: error?.code || result.error?.code || result.status || "ROTTIE_CLOSE_FAILED",
      message: error?.message || result.error?.message || (result.stderr || "").trim() || "Rottie terminal close failed",
    };
  } catch (error) {
    return { closed: false, code: error.code || "ROTTIE_CLOSE_FAILED", message: error.message || String(error) };
  }
}

// close는 프로세스만 끝내고 탭을 '종료됨'으로 남긴다. 목록·화면에서 지우는 것은 remove다
// (로티 CLI 2026-09-11). 살아 있는 탭은 로티가 ROTTIE_TERMINAL_RUNNING으로 거부하므로 종료 신호 부작용이 없다.
export function removeRottieWindow({ bin, terminalId, spawnFn = spawnSync }) {
  try {
    const result = spawnFn(bin, ["terminal", "remove", "--terminal", terminalId, "--json"], { encoding: "utf8" });
    if (result.status === 0) return { removed: true };
    let error;
    try {
      error = JSON.parse(result.stdout || "{}").error;
    } catch {
      // Non-JSON failures still carry the process exit status and stderr.
    }
    return {
      removed: false,
      code: error?.code || result.error?.code || result.status || "ROTTIE_REMOVE_FAILED",
      message: error?.message || result.error?.message || (result.stderr || "").trim() || "Rottie terminal remove failed",
    };
  } catch (error) {
    return { removed: false, code: error.code || "ROTTIE_REMOVE_FAILED", message: error.message || String(error) };
  }
}

// 탭 상태를 묻는다. 데몬에 없는 탭은 로티가 unknown으로, 지운 탭은 ROTTIE_TERMINAL_NOT_FOUND로 돌려준다
// (로티 CLI terminal show, 2026-09-23 실측).
export function showRottieWindow({ bin, terminalId, spawnFn = spawnSync }) {
  try {
    const result = spawnFn(bin, ["terminal", "show", "--terminal", terminalId, "--json"], { encoding: "utf8" });
    let reply;
    try {
      reply = JSON.parse(result.stdout || "{}");
    } catch {
      // Non-JSON failures still carry the process exit status.
    }
    const state = reply?.result?.terminal?.state;
    if (reply?.ok === true && typeof state === "string") return { ok: true, state };
    return {
      ok: false,
      code: reply?.error?.code || result.error?.code || result.status || "ROTTIE_SHOW_FAILED",
      message: reply?.error?.message || result.error?.message || (result.stderr || "").trim() || "Rottie terminal show failed",
    };
  } catch (error) {
    return { ok: false, code: error.code || "ROTTIE_SHOW_FAILED", message: error.message || String(error) };
  }
}

function rottieCreate(bin, argv, spawnFn) {
  const run = (args) => { assertRottieArgv(args); return spawnFn(bin, args, { encoding: "utf8" }); };
  let result = run(argv);
  let parsed = parseRottieCreateResult((result.stdout || "").trim());
  if (!parsed.ok && parsed.code === "ROTTIE_WORKSPACE_NOT_OPEN") {
    run(["workspace", "add", "--path", argv[argv.indexOf("--workspace") + 1] ?? process.cwd(), "--json"]);
    result = run(argv);
    parsed = parseRottieCreateResult((result.stdout || "").trim());
  }
  return parsed;
}

// Orca 창을 열 때만 쓴다. 맨 위에서 찾으면 모든 명령이 시작할 때 which를 띄우므로, 처음 쓸 때 한 번 찾아 기억한다.
let foundTmuxBin;
function findTmuxBin() {
  if (foundTmuxBin) return foundTmuxBin;
  const result = spawnSync("which", ["tmux"], { encoding: "utf8" });
  foundTmuxBin = result.status === 0 && result.stdout.trim() ? result.stdout.trim() : "tmux";
  return foundTmuxBin;
}

export function buildOrcaCreateArgv({ role, session, cwd, socket, tmuxBin }) {
  return [
    "terminal",
    "create",
    "--worktree",
    `path:${cwd}`,
    "--title",
    role,
    "--command",
    `${tmuxBin} -L ${socket} attach -t ${session}`,
    "--focus",
    "--json",
  ];
}

function parseOrcaJson(result) {
  if (result.status !== 0) return null;
  try {
    const parsed = JSON.parse((result.stdout || "").trim());
    return parsed?.ok === true ? parsed : null;
  } catch {
    return null;
  }
}

function orcaWindowCreate({ bin, role, session, cwd, socket, tmuxBin, spawnFn }) {
  const run = (argv) => spawnFn(bin, argv, { encoding: "utf8" });
  const listed = parseOrcaJson(run(["terminal", "list", "--json"]));
  if (!listed) return { ok: false, code: "ORCA_TERMINAL_LIST_FAILED" };
  const terminals = Array.isArray(listed.result?.terminals) ? listed.result.terminals : [];
  const visualLayouts = Array.isArray(listed.result?.visualLayouts)
    ? listed.result.visualLayouts
    : [];
  const visualHandle = visualLayouts
    .flatMap((layout) =>
      layout.root && Array.isArray(layout.root.tabs) ? layout.root.tabs : []
    )
    .find((tab) => tab.title === role)?.panes?.handle;
  const existing = terminals.find(
    (terminal) =>
      (terminal.title === role || terminal.handle === visualHandle) &&
      terminal.connected === true &&
      terminal.orphaned !== true
  );
  if (existing) return { ok: true, handle: existing.handle, reused: true };

  if (!parseOrcaJson(run(["repo", "add", "--path", cwd, "--json"]))) {
    return { ok: false, code: "ORCA_REPO_ADD_FAILED" };
  }
  const created = parseOrcaJson(
    run(buildOrcaCreateArgv({ role, session, cwd, socket, tmuxBin }))
  );
  const handle = created?.result?.terminal?.handle;
  if (!handle) return { ok: false, code: "ORCA_TERMINAL_HANDLE_MISSING" };
  return { ok: true, handle, reused: false };
}

// 세션에 붙은 client 수를 "확실히 읽었을 때만" 숫자로 준다: {ok: true, count} | {ok: false, code}.
// list-clients 실패(서버 없음·세션 없음·시간 초과)는 0이 아니라 "모름"이다. `=`로 정확히 그 이름의 세션만 가리킨다.
// 제어 모드(`tmux -C`) client도 일부러 센다: Rottie 연동 탭은 중계(제어 client)만 붙는다. 사람 입력 판정은 이것이 아니라
// checkHumanIdle이고, 제어 client는 거기서 입력으로 세지 않는다(tests/control-client-attach.test.mjs).
export function sessionClientCount(session, options) {
  const read = listClientLines(session, "#{client_pid}", /^\d+$/, options);
  return read.ok ? { ok: true, count: read.lines.length } : read;
}
// 붙은 화면마다 PID와 제어 모드 여부: {ok: true, clients: [{pid, control}]} | {ok: false, code}.
function sessionClients(session) {
  const read = listClientLines(session, "#{client_pid}|#{client_control_mode}", /^\d+\|[01]$/);
  if (!read.ok) return read;
  return { ok: true, clients: read.lines.map((line) => ({ pid: parseInt(line, 10), control: line.endsWith("|1") })) };
}
function listClientLines(session, format, shape, { run = tmux, timeoutMs = 5000 } = {}) {
  try {
    const result = run(["list-clients", "-t", `=${session}`, "-F", format], undefined, { timeout: timeoutMs });
    if (result.status !== 0) return { ok: false, code: result.error?.code || `tmux-exit-${result.status}` };
    const lines = String(result.stdout ?? "").split("\n").map(line => line.trim()).filter(Boolean);
    if (lines.some(line => !shape.test(line))) return { ok: false, code: "tmux-output-unreadable" };
    return { ok: true, lines };
  } catch (error) {
    return { ok: false, code: error.code || "tmux-error" };
  }
}

// 새 탭이 붙기를 기다리는 간격(초). 처음 0.5초만 0.1초씩 나눠 보고 그 뒤는 0.5초씩이다. 합은 예전(0.5초 × 12)과 같은 6초다.
const CLIENT_WAITS = [...Array(5).fill(0.1), ...Array(11).fill(0.5)];

// 탭을 만든 뒤 그 탭의 화면(tmux client)이 붙었는지: "attached" | "unknown" | "missing".
// before는 탭을 만들기 직전의 목록이다. 새로 만든 탭의 화면은 거기 없던 것이어야 한다(existing: 이미 있던 탭이면 모두 본다).
// belongs(client): 그 화면이 이 탭의 것인가. 새로 보인 화면이라는 것만으로는 사람이 그사이 따로 붙인 것과 가리지 못한다.
// unknown: 이 탭의 것으로 확인한 화면이 없지만 없다고도 못 한다(다른 화면만 있음, before나 마지막 목록을 못 읽음).
// missing: 마지막 목록을 읽었고 비어 있다.
function waitForTabClient(session, { before, existing, belongs, list, sleep }) {
  let now;
  for (const seconds of CLIENT_WAITS) {
    now = list(session);
    if (now.ok && now.clients.length > 0) {
      if (!existing && !before.ok) return "unknown";
      const mine = existing ? now.clients : now.clients.filter(({ pid }) => !before.clients.some((old) => old.pid === pid));
      if (mine.some(belongs)) return "attached";
    }
    sleep(seconds);
  }
  return now.ok && now.clients.length === 0 ? "missing" : "unknown";
}

// 로티 탭의 화면: 연동 탭의 중계(제어 모드)이거나, 탭 셸에서 뜬 tmux client다. 탭 셸 PID를 모르거나 1 이하면(모두가 자손) 근거로 쓰지 않는다.
// 프로세스를 못 읽으면 아니라고 답한다(결과는 unknown). ps는 일반 화면이 보일 때만 부른다.
function rottieTabClient(tabPid, readPids = descendantPids) {
  return ({ pid, control }) => {
    if (control) return true;
    if (!Number.isInteger(tabPid) || tabPid <= 1) return false;
    try { return readPids(tabPid).includes(String(pid)); }
    catch { return false; }
  };
}

// 끝난 탭을 이어서 건너뛰는 상한. 탭마다 로티를 두 번 부르므로 끝없이 따라가지 않는다.
const MAX_ENDED_TABS = 8;

export function openWindow(session, platform = process.platform, deps = {}) {
  const choice = deps.choice;
  const warn = deps.warn ?? console.error; // 자동 주기 호출은 조용히(같은 실패 줄이 매 주기 쌓이지 않게)
  if (choice?.error || platform !== "darwin" || choice?.kind === "none") {
    return { method: "manual" };
  }
  const spawnFn = deps.spawnFn ?? spawnSync;
  const list = deps.listClients ?? sessionClients;
  const sleep = deps.sleep ?? ((seconds) => spawnSync("sleep", [String(seconds)]));
  // 탭을 만들기 전에 붙어 있던 화면을 적어 둔다. waitForClient를 주는 쪽은 스스로 판정하므로 읽지 않는다.
  const before = deps.waitForClient ? null : list(session);
  const tabClient = (existing, belongs) => deps.waitForClient ? (deps.waitForClient(session) ? "attached" : "missing")
    : waitForTabClient(session, { before, existing, belongs, list, sleep });
  // unknown이어도 탭 번호는 돌려준다: 탭은 이미 만들어졌고, 번호를 버리면 복구·비서 탭 연결이 탭을 하나 더 연다.
  const unclear = (name) => warn(`창 ${name}: 탭은 만들었지만 그 탭의 화면이 붙었는지 확인하지 못함 — 창 값을 unknown으로 적는다`);
  if (choice?.kind === "rottie") {
    const create = (idempotencyKey) => rottieCreate(
      deps.rottieBin ?? process.env.KADAN_ROTTIE_BIN,
      buildRottieCreateArgv({
        role: deps.role ?? session,
        session,
        cwd: deps.cwd ?? process.cwd(),
        socket: deps.socket ?? SOCKET,
        panePid: deps.panePid ?? "unknown",
        idempotencyKey,
      }),
      spawnFn
    );
    let result = create(deps.idempotencyKey);
    // 로티는 지운 탭의 키도 기억한다. 같은 세션을 다른 인자로 다시 열면 키 충돌이라 새 키로 한 번만 다시 연다.
    if (!result.ok && result.code === "ROTTIE_IDEMPOTENCY_CONFLICT" && deps.conflictKeySuffix) {
      result = create(`kadan-${session}-${deps.panePid ?? "unknown"}-${deps.conflictKeySuffix}`);
    }
    if (!result.ok) {
      warn(`창 rottie 실패: ${result.code}`);
      return null;
    }
    // 부르는 쪽이 키를 정해 줬을 때(kadan restore)만: 그 키로 앞서 만든 탭이 이미 끝났으면 로티가 끝난 탭을 계속 돌려줘 영영 못 연다.
    // 끝났거나 없다고 확인된 탭만 건너뛰고, 다음 키는 그 탭 ID에서 정한다(다시 쳐도 같은 길을 따라간다). 모르면 늦게 붙을 수 있어 만들지 않는다.
    // 새로 만든 탭(created가 false가 아님)에서는 멈추므로 한 번에 새 탭은 하나뿐이다. 끝난 탭은 지우지 않는다: 지우면 그 키가 충돌로 막힌다.
    // 화면을 기다리기 전에 묻는다: 화면 확인은 세션에 붙은 연결만 봐서, 끝난 탭이 뒤에 만든 탭의 연결을 자기 것으로 센다.
    // 키가 없는 호출(attach·매분 도는 비서 탭 연결)은 그대로다. 안 붙는 탭이 주기마다 하나씩 쌓이지 않게 한다.
    const ended = new Set();
    while (deps.idempotencyKey && result.created === false && ended.size < MAX_ENDED_TABS && !ended.has(result.id)) {
      const shown = showRottieWindow({ bin: deps.rottieBin ?? process.env.KADAN_ROTTIE_BIN, terminalId: result.id, spawnFn });
      if (shown.ok ? shown.state !== "exited" : shown.code !== "ROTTIE_TERMINAL_NOT_FOUND") break;
      ended.add(result.id);
      result = create(`kadan-${session}-${deps.panePid ?? "unknown"}-after-${String(result.id).slice(0, 36)}`);
      if (!result.ok) {
        warn(`창 rottie 실패: ${result.code}`);
        return null;
      }
    }
    const client = tabClient(result.created === false, rottieTabClient(result.pid, deps.tabPids));
    if (client === "missing") {
      warn("창 rottie: 패널은 만들어졌으나 tmux 클라이언트 미접속");
      return null;
    }
    if (client === "unknown") unclear("rottie");
    return {
      method: client === "unknown" ? "unknown" : "rottie",
      rottieTerminalId: result.id,
      ...(result.created === false ? { created: false } : {}),
    };
  }

  const result = orcaWindowCreate({
    bin: deps.orcaBin ?? process.env.KADAN_ORCA_BIN,
    role: deps.role ?? session,
    session,
    cwd: deps.cwd ?? process.cwd(),
    socket: deps.socket ?? SOCKET,
    tmuxBin: deps.tmuxBin ?? findTmuxBin(),
    spawnFn,
  });
  if (!result.ok) {
    warn(`창 orca 실패: ${result.code}`);
    return null;
  }
  // Orca는 탭의 프로세스를 알려 주지 않는다. 받아들인 한계: 기다리는 사이 사람이 새로 붙인 화면과 가리지 못한다.
  const client = tabClient(result.reused, () => true);
  if (client === "missing") {
    warn("창 orca: 탭은 만들어졌으나 tmux 클라이언트 미접속");
    return null;
  }
  if (client === "unknown") unclear("orca");
  return {
    method: client === "unknown" ? "unknown" : "orca",
    orcaTerminalHandle: result.handle,
    reused: result.reused,
  };
}

// 역할 AI와 그 자식이 TMUX·TMUX_PANE을 갖지 않게 한다(2026-11-04 사고: pane 안 QA 스크립트가 소켓 없는 tmux로 운영 서버를 종료).
// 셸이 부모로 남아도 PID일치·실행기 칸은 원장 기준이라 영향 없음(2026-11-04 재검수 확인).
// keepProfile: 세션 환경(-e)으로 프로필 값을 받은 세션만 KADAN_ROLE_PROFILE을 남긴다. 프로필 없는 세션은 이미 떠 있는 tmux 서버의
// 전역 환경에 남은 값(예: solo)을 물려받지 않게 지운다 — 남으면 그 세션의 Stop 훅이 자유 세션으로 알고 건너뛴다.
export function wrapNoTmux(cmd, { keepProfile = false } = {}) {
  return `unset TMUX TMUX_PANE${keepProfile ? "" : " KADAN_ROLE_PROFILE"}; ${cmd || 'exec "${SHELL:-/bin/sh}" -l'}`;
}

// 감시기·다리처럼 원장 start 없이 도는 기반 세션의 명령 앞에 붙인다: 이미 떠 있는 tmux 서버에 남은 역할·창 환경을 자식이 물려받지 않게 하고
// 창 값을 launchd 되살리기와 같은 값(none + force)으로 고정한다. 운영 tmux 서버의 전역 환경은 건드리지 않는다.
// keepRole: 세션 환경(-e)으로 자기 역할 값을 받는 세션(대시보드)은 KADAN_ROLE을 지우지 않는다.
export function wrapInfraEnv(cmd, { keepRole = false } = {}) {
  return `unset TMUX TMUX_PANE ${keepRole ? "" : "KADAN_ROLE "}KADAN_ROLE_PROFILE KADAN_RESTART_REASON KADAN_RESTART_EXPECT_PID KADAN_RESTART_SCREEN_PID; export KADAN_WINDOW=none KADAN_WINDOW_FORCE=1; ${cmd}`;
}

// 재시작·자동 되살리기가 만드는 대시보드 세션만 자식 쪽 환경을 고정한다. 사람이 친 `kadan up`(창을 여는 경로)과 다른 역할은 지금 동작 그대로.
let cleanInfraDashboard = false;
export const setCleanInfraDashboard = (on) => { cleanInfraDashboard = Boolean(on); };

// 카단 pane 표시: 이 pane이 카단 소켓에서 떴다는 사실을 TMUX 대신 이 값으로 안다(window-setting.insideKadanPane).
export const paneSocketEnv = (socket = currentSocket()) => `KADAN_PANE_SOCKET=${socket}`;

// home: 역할 프로세스가 KADAN_HOME을 물려받게 한다(Stop 훅이 감시기와 같은 spool 폴더를 쓰도록). 없으면 넣지 않는다.
// roleProfile: 시작 기록에 적을 프로필(있을 때만). Stop 훅이 원장을 읽지 않고 자유 세션(solo)을 알아보는 값이다(stop-hook.mjs).
export function buildTmuxCreateArgv({ session, role, cwd, cmd, home, roleProfile }) {
  const environmentRole = session.startsWith("kadan-")
    ? session.slice("kadan-".length)
    : role;
  return [
    "new-session",
    "-d",
    "-s",
    session,
    "-c",
    cwd,
    "-e",
    `KADAN_ROLE=${environmentRole}`,
    ...(home ? ["-e", `KADAN_HOME=${home}`] : []),
    ...(typeof roleProfile === "string" && roleProfile ? ["-e", `KADAN_ROLE_PROFILE=${roleProfile}`] : []),
    "-e",
    paneSocketEnv(),
    ...inlineScreenEnv(cmd).flatMap(value => ["-e", value]),
    cleanInfraDashboard && session === "kadan-대시보드" ? wrapInfraEnv(cmd, { keepRole: true })
      : wrapNoTmux(cmd, { keepProfile: typeof roleProfile === "string" && Boolean(roleProfile) }),
  ];
}

// 세션이 바로 죽었을 때의 오류 문구. 시작 명령 원문에는 토큰·프롬프트가 실릴 수 있어 싣지 않는다 —
// restart·reopen·kadan up·kadan start가 이 문구를 그대로 사람 화면에 중계한다(2026-11-20 검수). 원문은 원장 start 기록에 있다.
export function sessionDiedMessage(cmd) {
  const shown = typeof cmd === "string" && cmd.trim() ? describeCommand(cmd) : "기본 셸";
  return `세션이 만들어지자마자 죽었다 — 시작 명령이 실패한 것 같다(${shown}; 명령 원문은 표시하지 않는다)`;
}

// tmux new-session 실패의 사유를 정해진 낱말로만 말한다(외부 문구를 싣지 않는다).
const CREATE_FAILURES = [
  [/duplicate session/i, "같은 이름의 세션이 이미 있다"],
  [/no server running|error connecting|server exited|lost server/i, "tmux 서버에 연결하지 못했다"],
  [/can't find|no such file|not a directory|bad working directory/i, "작업 폴더 또는 대상을 찾지 못했다"],
  [/too long|usage:/i, "tmux가 인자를 받아들이지 않았다"],
];
export function createFailureReason(result) {
  const text = String(result.stderr || "");
  const known = CREATE_FAILURES.find(([pattern]) => pattern.test(text))?.[1];
  return `${known ?? "원인 미분류"}(tmux 종료 코드 ${result.status ?? "없음"}; 서버 오류 문구는 표시하지 않는다)`;
}

// home: 부르는 쪽이 아는 원장 홈(설정·출력 기록 자리). 생략하면 환경의 홈이다.
// 세션이 물려받는 KADAN_HOME은 환경의 값 그대로 두고, 받은 home이 세션이 스스로 풀 홈과 다를 때만 그 값으로 준다 —
// 그러지 않으면 그 세션의 Stop 훅이 다른 홈에 기록한다(stop-hook-spool.mjs).
function create({ session, role, cwd, cmd, roleProfile, home }) {
  ensureTmuxConf(home);
  const sessionHome = home && home !== spoolHome() ? home : process.env.KADAN_HOME;
  const argv = buildTmuxCreateArgv({ session, role, cwd, cmd, home: sessionHome, roleProfile });
  const result = tmux(argv, undefined, { home });
  if (result.status !== 0) {
    // tmux stderr는 싣지 않는다 — 명령 낱말을 어떤 꼴로 되풀이할지 알 수 없어 지우기로는 막을 수 없다.
    // 아는 사유는 고정 낱말로만 말하고, 그 밖은 종료 코드만 낸다.
    throw new Error(`세션 생성 실패: ${createFailureReason(result)}`);
  }
  spawnSync("sleep", ["0.3"]);
  if (!hasSession(session, { home })) throw new Error(sessionDiedMessage(cmd));
  const outputLog = attachOutputLog(session, home);
  return {
    panePid: panePid(session, { home }),
    ...(outputLog ? { outputLog } : {}),
  };
}

// release: 감시기 알림의 5번째 강제 차례만 쓴다. 복사 모드에서 키를 보내면 tmux가 복사 모드 명령으로 읽으므로
// 먼저 빠져나온 뒤 다시 확인해, 그래도 모드면 넣지 않는다. 해제했으면 true를 돌려준다.
// 내보내는 이유: 시니어 agy 신뢰 창 Enter(src/senior-agy.mjs)가 아래 신뢰 키 경로와 같은 확인을 같은 순서로 쓴다(세션 이름 규칙만 다르다).
export function checkPaneMode(session, run, {release = false} = {}) {
  let mode;
  try {
    mode = run(["display-message", "-p", "-t", `=${session}:`, "#{pane_in_mode}"]);
    if (typeof mode !== "string" || !/^\d+$/.test(mode.trim())) throw new Error("pane_in_mode 응답 없음 또는 잘못된 값");
  } catch (cause) {
    const error = new Error(`전송 보류: 기록보기 모드 조회 실패 — ${cause.message}`, {cause});
    error.code = "KADAN_PANE_MODE_UNKNOWN";
    throw error;
  }
  if (Number(mode.trim()) !== 0) {
    if (release) {
      // 모드 종류가 달라 cancel이 실패해도 아래 재확인이 모드를 보고 넣을지 정한다.
      try { run(["send-keys", "-t", `=${session}:`, "-X", "cancel"]); } catch { /* 재확인에서 판정 */ }
      checkPaneMode(session, run);
      return true;
    }
    const error = new Error("전송 보류: 기록보기(복사모드 등) 중 — 선택·스크롤을 유지합니다");
    error.code = "KADAN_PANE_IN_MODE";
    throw error;
  }
}

// 본문 없이 Enter 한 키만 보낸다 — 입력 큐 배너의 대기 메시지 전송에만 쓴다.
export function sendTmuxEnter(session, {run = tmuxOut} = {}) {
  checkPaneMode(session, run);
  run(["send-keys", "-t", `=${session}:`, "Enter"]);
  return {keyDelivery:"sent", inputAcceptance:"unconfirmed"};
}

// tmux 전용 보조 함수다. 공통 바닥 계약에 키 API를 추가하지 않는다.
export function sendTmuxKey(session, key, { expectedPid, run = tmuxOut, humanIdleMs, beforeKey } = {}) {
  if (!/^kadan-[^\s:.]+$/u.test(session) || key !== 'Escape') {
    throw new Error('한도 메뉴 키는 카단 세션 이름과 Escape만 허용한다');
  }
  if (!expectedPid) throw new Error('Escape 전송에는 기록된 pane PID가 필요하다');
  checkPaneMode(session, run);
  checkHumanIdle(session, run, { humanIdleMs });
  beforeKey?.();
  run(['has-session', '-t', `=${session}`]);
  const state = run(['display-message', '-p', '-t', `=${session}:`, '#{pane_pid}|#{pane_dead}']).trim();
  if (state !== `${expectedPid}|0`) throw new Error('Escape 전송 직전 pane PID 불일치 또는 죽은 화면');
  try { run(['send-keys', '-t', `=${session}:`, key]); }
  catch (error) { error.delivery = 'unknown'; throw error; }
  return { keyDelivery: 'sent', inputAcceptance: 'unconfirmed' };
}

// 폴더 신뢰 창 통과 전용 키 한 개(Down·Enter만). `kadan start`가 새로 만든 세션에서만 쓴다(src/trust-accept.mjs) —
// 우편·알림·발령이 지나는 sendTmux에는 키 절차를 넣지 않는다. 키마다 직전에 세션·pane PID·기록보기 모드·사람 입력을 다시 확인한다.
export const TRUST_KEYS = new Set(["Down", "Enter"]);
export function sendTmuxTrustKey(session, key, options = {}) {
  return sendDialogKey(session, key, TRUST_KEYS, "신뢰 창", options);
}
// Claude 계정 창 자동 선택 전용 키 한 개(Up·Down·Enter). 감시기가 계정 창과 그 복사 확인 창에서만 쓴다(src/account-copy.mjs).
// 위 신뢰 창 키와 같은 확인을 키마다 한다. 다른 선택 창에는 쓰지 않는다. home은 tmux 설정 파일을 읽을 홈이다(생략하면 원장 홈).
// beforeKey는 필수다: 아래 검사(세션·pane PID·기록보기·사람 입력)를 모두 통과한 뒤, 키를 보내기 바로 앞에서 부른다. 부른 쪽은 거기서 화면을 다시 읽어
// ❯ 줄이 기대한 줄이 아니면 던져서 그 키를 막는다(검사하는 사이에 선택 줄이 바뀌어 Exit·Change login에 Enter가 가던 구멍, 2026-12-01 검수).
export const ACCOUNT_KEYS = new Set(["Up", "Down", "Enter"]);
export function sendTmuxAccountKey(session, key, options = {}) {
  if (typeof options.beforeKey !== "function") throw new Error("계정 창 키 전송에는 보내기 직전 화면 확인(beforeKey)이 필요하다");
  return sendDialogKey(session, key, ACCOUNT_KEYS, "계정 창", options);
}
function sendDialogKey(session, key, allowed, label, { expectedPid, home,
  run = args => tmuxOut(args, undefined, { home }), humanIdleMs, beforeKey } = {}) {
  if (!/^kadan-[^\s:.]+$/u.test(session) || !allowed.has(key)) throw new Error(`${label} 키는 카단 세션 이름과 ${[...allowed].join("·")}만 허용한다`);
  if (!expectedPid) throw new Error(`${label} 키 전송에는 기록된 pane PID가 필요하다`);
  const checkPane = () => {
    const state = String(run(["display-message", "-p", "-t", `=${session}:`, "#{pane_pid}|#{pane_dead}"])).trim();
    if (state !== `${expectedPid}|0`) throw new Error(`${label} 키 전송 직전 pane PID 불일치 또는 죽은 화면`);
  };
  run(["has-session", "-t", `=${session}`]);
  checkPane();
  checkPaneMode(session, run);
  checkHumanIdle(session, run, { humanIdleMs });
  // 사람 입력을 조회하는 사이 창 프로세스가 바뀌면 키가 새 프로세스로 간다(KDN-TODO-469). 다시 보고, 화면 확인(beforeKey)만 그 뒤에 둔다.
  checkPane();
  beforeKey?.();
  try { run(["send-keys", "-t", `=${session}:`, key]); }
  catch (error) { error.delivery = "unknown"; throw error; }
  return { keyDelivery: "sent" };
}

// 신뢰 창 판정용 화면 읽기: 줄바꿈으로 잘린 경로를 이어 붙이려고 -J로 읽는다(checkTrustPrompt와 같은 방식). 실패하면 던진다.
export function readTrustScreen(session, { home, run = args => tmuxOut(args, undefined, { home }) } = {}) {
  return String(run(["capture-pane", "-p", "-J", "-t", `=${session}:`]));
}

// 사람 보호는 이것 하나다(2026-10-17 [kyle] 결정). 화면 모양(프롬프트·자리표시자·테두리·바닥글)을 읽어
// 미제출 글을 판정하던 장치는 실행기 업데이트마다 빈 입력창을 오판해 발령과 알림을 막아 없앴다.
// 창에 붙은 사람이 humanIdleMs 안에 키를 눌렀으면 보류한다. 붙은 client가 없으면 통과한다.
// 붙기만 한 client는 사람 입력이 아니다: tmux는 붙는 순간 client_activity를 client_created와 같게 두고
// (격리 소켓 실측 2026-10-17: 크기 바꾸기·paste-buffer·send-keys로는 안 변하고 그 client의 키 입력으로만 변한다),
// 제어 모드 client는 명령을 보내도 변하지 않는다. 그래서 활동이 생성 시각보다 뒤일 때(`activity > created`, 초 단위라 차이 1초 이상)만 입력으로 센다.
// 받아들인 손해: 사람이 글을 치다 그 시간 넘게 손을 떼면 그 글 뒤에 우편이 붙어 제출될 수 있고,
// 붙은 바로 그 초 안에 누른 키는 놓친다. 반대로 붙은 뒤 터미널 응답 같은 입력이 다음 초에 들어와 활동이 바뀌면 그 창은 입력 보호 시간(기본 30초, 슈퍼감독 창은 2분)만큼 보류된다. kadan의 붙여넣기(paste-buffer)는 client_activity를 바꾸지 않는다.
// 붙은 client 중 최근 humanIdleMs 안에 키를 친 것이 있는지: "unknown" | "active" | "idle". checkHumanIdle과 board 키 전달이 같은 기준을 쓴다.
function clientTypingState(session, run, at, humanIdleMs) {
  const clients = run(["list-clients", "-t", `=${session}`, "-F", "#{client_created} #{client_activity}"]).split("\n").filter(Boolean);
  if (clients.some(value => !/^\d+ \d+$/.test(value))) return "unknown";
  const typed = clients.map(value => value.split(" ").map(Number)).filter(([created, activity]) => activity > created);
  return typed.some(([, activity]) => at - activity * 1000 < humanIdleMs) ? "active" : "idle";
}

export function checkHumanIdle(session, run, {humanIdleMs = HUMAN_IDLE_MS, now} = {}) {
  // humanSource: 같은 보류(KADAN_HUMAN_ACTIVE)가 일반 창 입력(client) 때문인지 중계 표시(relay) 때문인지. 원인 집계용이고 문구는 같다.
  const deny = (code, message, humanSource) => {
    throw Object.assign(new Error(message), { code, ...(humanSource ? { humanSource } : {}) });
  };
  const at = now ?? Date.now();
  const typing = clientTypingState(session, run, at, humanIdleMs);
  if (typing === "unknown") deny("KADAN_HUMAN_ACTIVITY_UNKNOWN", "전송 보류: 사람 입력 시각 미확인 — 잠시 뒤 다시 보내라");
  if (typing === "active") deny("KADAN_HUMAN_ACTIVE", "전송 보류: 사람이 이 창에서 최근 입력함 — 잠시 뒤 다시 보내라", "client");
  if (relayedHumanInputRecent(session, run, at, humanIdleMs)) deny("KADAN_HUMAN_ACTIVE", "전송 보류: 사람이 이 창에서 최근 입력함 — 잠시 뒤 다시 보내라", "relay");
}

// 중계(Rottie H3 탭)가 사람 바이트를 받을 때 세션 옵션 `@kadan_human_input`(epoch 초)을 남긴다. 중계가 붙인 client의
// client_activity는 사람 키로 바뀌지 않으므로 같은 창(humanIdleMs)으로 합산한다. 옵션이 없거나 숫자가 아니거나
// 지금보다 60초 넘게 앞선 값(시계 오류)은 무시해 오늘과 같게 동작한다. 읽기는 show-options -qv다(없으면 빈 출력, 오류 아님):
// 세션 옵션 명령은 `=세션`을 거부하고 `=세션:`만 받는다. display-message는 쓰지 않는다 — 복사모드 시험이 그 호출 횟수를 센다(tmux 3.6a 격리 소켓 실측 2026-10-19).
const HUMAN_INPUT_FUTURE_SKEW_MS = 60_000;
let humanInputReadWarned = false; // 경고는 프로세스당 한 줄(감시 순회마다 쌓이지 않게)
function relayedHumanInputRecent(session, run, at, humanIdleMs) {
  // 부가 표시라 읽기 실패가 전송·알림을 막지 않는다(검수 TP-R P2-3). 표시 없음으로 보고 기존 client_activity 판정만 따른다.
  let raw;
  try { raw = String(run(["show-options", "-t", `=${session}:`, "-qv", "@kadan_human_input"]) ?? "").trim(); }
  catch (error) {
    if (!humanInputReadWarned) { humanInputReadWarned = true; process.stderr.write(`kadan: @kadan_human_input 읽기 실패 — 표시 없음으로 처리: ${error.message}\n`); }
    return false;
  }
  if (!/^\d{1,12}$/.test(raw)) return false;
  const ms = Number(raw) * 1000;
  return ms - at <= HUMAN_INPUT_FUTURE_SKEW_MS && at - ms < humanIdleMs;
}

// ---- kadan board 터미널 칸: 사람이 친 키를 슈퍼감독 창에 전달 (2026-11-04) ----
// 사람 키 전달의 유일한 길이다. board 쪽은 tmux send-keys를 직접 만들지 않는다. 공통 바닥 계약에 키 API를 더하지 않는 tmux 전용 보조 함수다.
// 지키는 것: 이름 형식·허용 목록(board 목록의 슈퍼감독 세션만)·정확 대상 `=세션:`·기록한 pane PID와 생존(1초에 1번 이하 재확인)·
// 기록보기 중이면 보내지 않음(해제하지 않음)·다른 사람이 같은 창에 붙어 최근 키를 쳤으면 보내지 않음(checkHumanIdle은 부르지 않는다:
// board를 쓰는 사람이 바로 그 사람이다)·`@kadan_human_input` 표시(1초에 1번 이하)로 AI 우편·감시 전송이 끼어들지 않게 함.
export const HUMAN_KEYS_CHECK_MS = 1000;
export const HUMAN_KEYS_PASTE_MAX = 64 * 1024; // UTF-8 바이트 기준(글자 수 아님)
export const HUMAN_KEYS_PASTE_LABEL = `${HUMAN_KEYS_PASTE_MAX / 1024}KB`;
const HUMAN_KEYS_LITERAL_CHUNK = 2000; // tmux 명령 한 번에 실리는 UTF-8 바이트 수 상한(명령 메시지 크기 한도 안에 두려는 것)
const HUMAN_KEYS_OTHER_CLIENT_MS = 30_000;
const HUMAN_KEY_NAME = /^(?:Enter|Tab|BTab|BSpace|Escape|Up|Down|Left|Right|Home|End|PPage|NPage|DC|IC|F(?:[1-9]|1[0-2])|C-[a-z]|C-Space|M-[A-Za-z0-9]|[CSM]-(?:Up|Down|Left|Right|Home|End|PPage|NPage|DC|IC))$/;
const humanInputMarkedAt = new Map();

function humanKeysDeny(code, message) { const error = new Error(message); error.code = code; throw error; }

// 세션 옵션 `@kadan_human_input`에 지금 epoch 초를 남긴다(읽는 쪽 relayedHumanInputRecent와 같은 값 형식). 같은 세션에는 1초에 1번 이하.
export function markHumanInput(session, {run = tmuxOut, clock = Date.now, state = humanInputMarkedAt} = {}) {
  const at = clock();
  if (at - (state.get(session) ?? -Infinity) < HUMAN_KEYS_CHECK_MS) return false;
  run(["set-option", "-t", `=${session}:`, "@kadan_human_input", String(Math.floor(at / 1000))]);
  state.set(session, at);
  return true;
}

// 글자 묶음을 `send-keys -l`로. 명령줄 끝의 `;`는 tmux가 명령 구분자로 읽으므로 뒤로 떼어 `\;` 키로 보낸다.
function literalCommands(target, text) {
  const commands = [];
  const chunks = [];
  let current = "", bytes = 0;
  for (const ch of text.replaceAll("\0", "")) { // 글자(코드 포인트) 단위로 모아 문자 중간에서 자르지 않는다
    const size = Buffer.byteLength(ch);
    if (bytes + size > HUMAN_KEYS_LITERAL_CHUNK) { chunks.push(current); current = ""; bytes = 0; }
    current += ch; bytes += size;
  }
  if (current) chunks.push(current);
  for (const chunk of chunks) {
    const tail = chunk.match(/;*$/)[0].length;
    const body = chunk.slice(0, chunk.length - tail);
    if (body) commands.push(["send-keys", "-t", target, "-l", "--", body]);
    if (tail) commands.push(["send-keys", "-t", target, "-N", String(tail), "\\;"]);
  }
  return commands;
}

// 붙여넣기 하나를 고유 임시 버퍼에 표준 입력으로 싣고 괄호 붙여넣기(-p)로 넣으며 바로 지운다(-d). 받는 쪽이 줄바꿈을 Enter로 읽지 않게 하려는 것이다.
// 본문은 명령 인자·오류 문구에 싣지 않는다. 실패하면 버퍼를 지우고 원래 오류를 던진다.
let humanPasteSeq = 0;
function pasteHumanText(target, text, run) {
  const buffer = `kadan-board-paste-${process.pid}-${process.hrtime.bigint().toString(36)}-${++humanPasteSeq}`;
  let loaded = false;
  try {
    run(["load-buffer", "-b", buffer, "-"], text);
    loaded = true;
    run(["paste-buffer", "-p", "-d", "-b", buffer, "-t", target]);
  } catch (error) {
    try { run(["delete-buffer", "-b", buffer]); }
    catch { if (loaded) error.message += " — 임시 버퍼 정리도 실패"; } // 싣기부터 실패했으면 지울 버퍼가 없는 것이 정상이다
    throw error;
  }
}

// tokens: [{text}|{paste}|{key}]. 모르는 키 이름·큰 입력은 아무것도 보내기 전에 거절한다. guard는 호출 사이에 유지되는 {checkedAt} 상태다.
export function sendHumanKeys(session, tokens, {allowed, expectedPid, guard = {}, run = tmuxOut, clock = Date.now, markState} = {}) {
  if (!/^kadan-[^\s:.]+$/u.test(session)) humanKeysDeny("KADAN_BOARD_TARGET_DENIED", "입력 거절: 카단 세션 이름이 아님");
  if (!(allowed instanceof Set) || !allowed.has(session)) humanKeysDeny("KADAN_BOARD_TARGET_DENIED", "입력 거절: board 목록의 슈퍼감독 세션이 아님");
  if (!/^\d+$/.test(String(expectedPid ?? ""))) humanKeysDeny("KADAN_PID_MISMATCH", "입력 거절: 포커스 때 기록한 pane PID가 없음");
  let literalSize = 0;
  for (const token of tokens) {
    if (typeof token?.text === "string") literalSize += Buffer.byteLength(token.text);
    else if (typeof token?.paste === "string") literalSize += Buffer.byteLength(token.paste);
    else if (typeof token?.key !== "string" || !HUMAN_KEY_NAME.test(token.key)) humanKeysDeny("KADAN_BOARD_KEY_UNKNOWN", "입력 거절: 모르는 키");
  }
  if (literalSize > HUMAN_KEYS_PASTE_MAX) humanKeysDeny("KADAN_BOARD_PASTE_TOO_LARGE", `입력 거절: 붙여넣기가 너무 큼(${HUMAN_KEYS_PASTE_LABEL} 초과)`);
  if (!tokens.length) return {sent: 0};

  const target = `=${session}:`, at = clock();
  if (!(guard.checkedAt != null && at - guard.checkedAt < HUMAN_KEYS_CHECK_MS)) {
    try { run(["has-session", "-t", `=${session}`]); }
    catch { humanKeysDeny("KADAN_SESSION_GONE", "입력 거절: 세션이 사라짐"); }
    const state = run(["display-message", "-p", "-t", target, "#{pane_pid}|#{pane_dead}"]).trim();
    if (state !== `${expectedPid}|0`) humanKeysDeny("KADAN_PID_MISMATCH", "입력 거절: pane PID가 포커스 때와 다르거나 죽은 화면");
    const typing = clientTypingState(session, run, at, HUMAN_KEYS_OTHER_CLIENT_MS);
    if (typing === "unknown") humanKeysDeny("KADAN_HUMAN_ACTIVITY_UNKNOWN", "입력 거절: 다른 창의 입력 시각 미확인");
    if (typing === "active") humanKeysDeny("KADAN_OTHER_CLIENT_ACTIVE", "다른 창에서 입력 중(로티 탭 등) — 입력하지 않았습니다");
    guard.checkedAt = at;
  }
  checkPaneMode(session, run); // 사람이 연 기록보기를 board가 몰래 끄지 않는다
  markHumanInput(session, {run, clock, ...(markState ? {state: markState} : {})});

  const commands = [];
  let keys = [];
  const flushKeys = () => { if (keys.length) commands.push(["send-keys", "-t", target, ...keys]); keys = []; };
  for (const token of tokens) {
    if (token.key) { keys.push(token.key); continue; }
    flushKeys();
    if (token.paste === undefined) { commands.push(...literalCommands(target, token.text)); continue; }
    const paste = token.paste.replaceAll("\0", "");
    if (paste) commands.push({paste});
  }
  flushKeys();
  for (const command of commands) {
    try {
      if (command.paste) pasteHumanText(target, command.paste, run);
      else run(command);
    } catch (error) { error.delivery = "unknown"; throw error; }
  }
  return {sent: commands.length};
}

// 카드는 pane 종료·PID·AI 프로세스를 확인하고 사람 입력 시각을 본다. 기존 복사모드 검사는 그대로 둔다.
function checkCardPane(session, identity, run, spawn, humanIdleMs) {
  const deny = (code, message) => { const error = new Error(message); error.code = code; throw error; };
  const state = run(["display-message", "-p", "-t", `=${session}:`, "#{pane_pid}|#{pane_dead}"]).trim();
  if (!/^\d+\|[01]$/.test(state)) deny("KADAN_PANE_STATE_UNKNOWN", "카드 전송 불가: pane 상태 미확인");
  const [pid, dead] = state.split("|");
  if (dead !== "0") deny("KADAN_PANE_DEAD", "카드 전송 불가: 종료된 pane");
  if (pid !== String(identity.currentPid)) deny("KADAN_PID_MISMATCH", "카드 전송 불가: 검사 중 pane 세대 변경");
  const ps = spawn("ps", ["-ww", "-axo", "pid=,ppid=,pgid=,tpgid=,args="], {encoding:"utf8", maxBuffer: 16 << 20});
  if (ps.status !== 0 || typeof ps.stdout !== "string") deny("KADAN_AI_PROCESS_UNKNOWN", "카드 전송 불가: 현재 프로세스 조회 실패");
  const rows = ps.stdout.split("\n").map(line => line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(.+)$/)).filter(Boolean);
  const descendants = new Set([pid]);
  for (let changed = true; changed;) {
    changed = false;
    for (const row of rows) if (descendants.has(row[2]) && !descendants.has(row[1])) { descendants.add(row[1]); changed = true; }
  }
  const foreground = rows.find(row => row[1] === pid)?.[4];
  if (!(Number(foreground) > 0) || !rows.some(row => descendants.has(row[1]) && row[3] === foreground && matchesAiProcess(row[5], identity.harness, identity.model))) {
    deny("KADAN_AI_PROCESS_UNVERIFIED", "카드 전송 불가: 현재 pane 프로세스의 AI 실행기·명시 모델이 시작 기록과 다르거나 미확인이다");
  }
  checkHumanIdle(session, run, {humanIdleMs});
}

// 감시기 알림도 사람의 입력을 덮지 않는다(2026-09-23 미확인 우편 알림이 kyle의 입력 중 문장에 붙어 제출된 사고).
function checkNotificationPane(session, guard, run) {
  // 감시기가 5번 연속 밀린 알림을 넣는 차례다(2026-10-13). 기록보기 확인은 sendTmux가 따로 한다.
  // 보호가 30초보다 긴 창(슈퍼감독)은 마지막 입력 뒤 30초는 기다리고, 30초인 창은 입력 보호를 건너뛴다(2026-10-22 [kyle] 결정 B).
  if (guard.force === true) {
    const idle = forcedIdleMsFor(guard.humanIdleMs);
    if (idle === null) return;
    return checkHumanIdle(session, run, {...guard, humanIdleMs: idle});
  }
  checkHumanIdle(session, run, guard);
}

// 붙여넣지 않고 알림 보류 사유만 돌려준다. 감시기가 예약 기록 전에 확인해 순회마다 기록이 쌓이지 않게 한다.
export function notificationHold(session, guard, {run = tmuxOut} = {}) {
  // 강제 차례는 복사 모드를 해제하고 넣으므로 복사 모드 때문에 미리 밀지 않는다. 사람 입력 확인은 그대로 한다.
  try { if (guard.force !== true) checkPaneMode(session, run); checkNotificationPane(session, guard, run); return null; }
  catch (error) { return {code: error.code ?? "KADAN_NOTIFY_CHECK_FAILED", message: error.message}; }
}

// Claude Code의 '폴더 신뢰' 확인 창은 기본 선택이 "No, exit"라, 우리가 보내는 Enter가 그걸 눌러 역할이 종료된다
// (2026-10-23 rottie 작업자 3명 소실). 문구만 보면 대화에 문구를 인용한 정상 화면도 막히고(검수 F1), '정상 입력창이 있나'를
// 찾는 방식은 감시기의 상태 판정과 얽혀 경계가 계속 나왔다(F4·F5). 그래서 기준점을 '화면의 맨 끝'으로 둔다.
// 근거: 사고 원본 화면은 `Enter to confirm · Esc to cancel`이 마지막 줄이고 그 아래는 빈 줄뿐이다. 모달은 화면 맨 끝에 그려지고,
// 문구를 인용한 정상 화면은 대개 그 아래에 다른 글(입력창·상태 줄·진행 표시)이 이어진다.
// 판정(모두 참일 때만): (1) 끝의 빈 줄(공백만 있는 줄 포함)을 걷는다. (2) 비지 않은 마지막 줄이 확인 안내 `Enter to confirm`이다
// (좁은 폭에서 안내가 여러 줄로 감기면 그 뒤에 `· Esc to cancel`의 나머지만 남을 수 있다). (3) 확인 안내에서 위로 가장 가까운
// `Yes, I trust this folder` → `No, exit` → 질문 `Is this a project you created or one you trust`가 이 순서(질문 → No → Yes → 안내)로 있다.
// 첫 질문이 아니라 안내에 가장 가까운 묶음을 쓰므로, 위쪽의 인용이나 옛 창이 판정을 바꾸지 못한다.
// 위로 찾을 때는 같은 모달 묶음 안에서만 찾는다(F7): 위로 가다가 다른 `Enter to confirm` 줄이나 빈 입력창 줄(`❯`·`>` 하나뿐인 줄)을 만나면
// 거기서 멈춘다(그 줄은 포함하지 않는다). 그래야 위쪽 인용의 질문·선택지를 빌려 다른 모달(권한 확인 등)을 신뢰 창으로 오인하지 않는다.
// 한계(F8, 알려진 것): 신뢰 창 문구를 전부 인용한 응답이 `Enter to confirm`에서 끝난 채 렌더가 멈춘 순간은 문자열로 신뢰 창과 구별할 수 없어
// 일반 우편이 잠시 보관될 수 있다(안전한 쪽으로 틀린다). 보관된 우편은 감시기의 미확인 우편 재알림(`inbox read` 안내)이 순회마다 다시 시도하고,
// 이 코드가 입력 보호와 같은 보류(`isNotificationHold`)라 예약을 풀고 다음 순회에 다시 시도하므로 화면이 바뀌면 전달된다(`src/watch-mail.mjs`).
// 범위는 비지 않은 마지막 60줄이다: 폭 10글자로 줄이 감기면 사고 화면이 비지 않은 57줄이 된다(검수 F6). 높이가 큰 창의 아래 빈 줄은
// 먼저 걷으므로 줄 수에 들지 않는다(F2). 줄바꿈으로 낱말이 갈리거나 화면 기록에서 공백이 빠진 꼴이 있어 문구는 공백을 모두 걷고 비교한다.
// Yes가 위에 오는 옛 배치는 기본 선택이 Yes라 Enter가 해롭지 않아 막지 않는다.
const TRUST_QUESTION = "Isthisaprojectyoucreatedoroneyoutrust";
const TRUST_NO = "No,exit", TRUST_YES = "Yes,Itrustthisfolder", TRUST_CONFIRM = "Entertoconfirm";
const TRUST_CONFIRM_REST = /^[·•\-–—]*(?:esc(?:to(?:cancel)?)?)?$/iu;
const TRUST_PROMPT_TAIL_LINES = 60;
// capture-pane -p는 제어 시퀀스를 내지 않지만, 재생·기록 화면 끝에는 터미널 응답 찌꺼기(`ESC[?1;2;4c` 등)가 줄 하나로 붙어 있었다(사고 화면 파일).
// 그런 줄이 '맨 끝 줄'을 가로채 모달을 놓치지 않게 제어 시퀀스를 먼저 걷는다.
export const CONTROL_SEQUENCES =/\x1b(?:\[[0-?]*[ -/]*[@-~]|P[\s\S]*?\x1b\\|[()][A-Za-z0-9]|[78=>])|[\x00-\x08\x0b-\x1f\x7f]/gu;
export function hasTrustPrompt(screen) {
  if (typeof screen !== "string") return false;
  const lines = screen.replace(CONTROL_SEQUENCES, "").split("\n").map(line => line.replace(/\s+/gu, "")).filter(Boolean).slice(-TRUST_PROMPT_TAIL_LINES);
  const flat = lines.join("");
  const confirm = flat.lastIndexOf(TRUST_CONFIRM);
  if (confirm < 0 || !TRUST_CONFIRM_REST.test(flat.slice(confirm + TRUST_CONFIRM.length))) return false;
  // 마지막 확인 안내가 시작하는 줄에서 위로 올라가며 묶음의 시작(다른 확인 안내·빈 입력창 줄 바로 아래)을 찾는다.
  const starts = [];
  let offset = 0;
  for (const line of lines) { starts.push(offset); offset += line.length; }
  let row = starts.findLastIndex(start => start <= confirm);
  let from = 0;
  for (let i = row - 1; i >= 0; i--) {
    if (lines[i] === "❯" || lines[i] === ">" || lines[i].includes(TRUST_CONFIRM)) { from = starts[i + 1]; break; }
  }
  const group = flat.slice(from, confirm);
  const yes = group.lastIndexOf(TRUST_YES);
  const no = yes < 0 ? -1 : group.lastIndexOf(TRUST_NO, yes);
  return no >= 0 && group.lastIndexOf(TRUST_QUESTION, no) >= 0;
}

// agy(Antigravity CLI)의 폴더 신뢰 창(2026-11-24·11-26 실측 화면 꼴, 상태 글을 뺀 줄은 공백을 모두 걷고 비교한다):
//   Accessing workspace: / <경로 한 줄> / Do you trust the contents of this project? / <설명 줄들> /
//   > Yes, I trust this folder / No, exit / ↑/↓ Navigate · enter Confirm / [상태 글]
// 상태 글(2026-11-26 실행 기록 part-aaaaaa 재생 캡처, 고정 입력 tests/fixtures/agy-trust-screens.mjs): 안내 줄과 같은 줄이 아니라
// 아래 줄에 오른쪽 정렬로 그린다(`auto · <모델> · high`, 그리는 중에는 `<모델> · high`). 11-24 꼴에는 없다.
// 안내 줄은 대소문자만 가리지 않는다: agy 1.6.7이 `↑/↓ navigate · enter confirm`으로 바꿔 그린다(2027-01-02 실측). 다른 줄은 그대로 견준다.
// AGY_FOOTER에 `u`를 붙이지 않는다 — `/i`만이면 ASCII 글자끼리만 묶고, `/iu`는 ASCII가 아닌 글자도 묶을 수 있다.
// 안내 줄이 비지 않은 마지막 줄이거나 그 아래에 상태 글 꼴 한 줄만 있고, 안내 줄 바로 위 두 줄이
// Yes·No 선택지일 때만 창이다 — 인용만 한 글은 아래에 입력창·대화가 이어지므로 창으로 보지 않는다.
// 기본 선택이 Yes라 여기에 우편이 들어가면 Enter가 신뢰를 승인한다(2026-11-24 검수).
// 상태 글 꼴은 모델 이름을 박지 않고 구조로 본다: 깊은 들여쓰기(8칸 이상) + `[auto · ]<모델> · <강도>`, 글자 80자 이하.
// 앞의 모드 칸은 실측한 `auto`뿐이고, 마지막 칸은 강도 닫힌 목록이다 — 구조만 보면 들여쓴 일반 문장(`Review notes · See above`)도
// 상태 글이 된다(2026-11-27 검수). 강도 근거: 카단이 띄운 agy 모델 이름 끝말(medium·high·xhigh)과 low(`gemini-3.8-flash-low`).
// `mediu`는 2026-09-29 폭 80 신뢰 창에서 `Gemini 3.8 Flash · medium`의 끝 글자가 잘려 그려진 실측 꼴이다.
// 입력창 바닥 줄(`? for shortcuts …`·`esc to cancel …`)은 줄 처음에서 시작해 들여쓰기에서 걸린다.
// 한계: 폭이 `상태 글 길이 + 8`보다 좁거나, 새 모드·강도 낱말이나 다른 칸이 생기면 창을 못 알아본다(실측 최소 폭 80, 들여쓰기 55).
// 반환: 창이 아니면 null, 맞으면 { path, pathAmbiguous, selected }(의미는 trust-accept.mjs의 readTrustSelection과 같다).
const AGY_QUESTION = "Doyoutrustthecontentsofthisproject?", AGY_WORKSPACE = "Accessingworkspace:";
const AGY_FOOTER = /^↑\/↓navigate·enterconfirm$/i;
const AGY_MARK = /^\s*[>❯]/u;
const AGY_STATUS_CELL = String.raw`[A-Za-z0-9._()+/-]+(?: [A-Za-z0-9._()+/-]+)*`;
const AGY_STATUS_EFFORT = "(?:low|medium|mediu|high|xhigh)";
const AGY_STATUS = new RegExp(`^ {8,}(?:auto · )?${AGY_STATUS_CELL} · ${AGY_STATUS_EFFORT} *$`, "u");
const AGY_STATUS_MAX = 80;
export function readAgyTrustSelection(screen) {
  if (typeof screen !== "string") return null;
  const squash = text => text.replace(/\s+/gu, "");
  const rows = screen.replace(CONTROL_SEQUENCES, "").split("\n").filter(line => squash(line));
  const last = rows.length - 1;
  const footer = AGY_STATUS.test(rows[last] ?? "") && rows[last].trim().length <= AGY_STATUS_MAX ? last - 1 : last;
  if (footer < 3 || !AGY_FOOTER.test(squash(rows[footer]))) return null;
  const option = line => squash(line).replace(/^[>❯]/u, "");
  const [first, second] = [rows[footer - 2], rows[footer - 1]].map(option);
  const isYes = value => value === TRUST_YES, isNo = value => value === TRUST_NO;
  if (!((isYes(first) && isNo(second)) || (isNo(first) && isYes(second)))) return null;
  const yes = isYes(first) ? footer - 2 : footer - 1, no = yes === footer - 2 ? footer - 1 : footer - 2;
  const question = rows.findLastIndex((line, i) => i < footer - 2 && squash(line) === AGY_QUESTION);
  if (question < 0) return null;
  const marked = rows.map((line, i) => (i > question && i < footer && AGY_MARK.test(line) ? i : -1)).filter(i => i >= 0);
  const selected = marked.length === 1 ? (marked[0] === yes ? "yes" : marked[0] === no ? "no" : null) : null;
  const workspace = rows.findLastIndex((line, i) => i < question && squash(line) === AGY_WORKSPACE);
  const between = workspace < 0 ? 0 : question - workspace - 1;
  return { path: between === 1 ? rows[workspace + 1].trim() : null, pathAmbiguous: between > 1, selected };
}
export const hasAgyTrustPrompt = screen => readAgyTrustSelection(screen) !== null;

// Claude Code의 선택 질문 창(AskUserQuestion)이 화면 맨 끝에 떠 있는지(2026-11-23 사고: 투자감독 우편이 슈퍼감독의 질문 창
// 직접 입력 칸("Type something.")에 붙었다. 이 창은 사람이 키를 누르지 않고 읽는 중이라 사람 입력 보호가 통과시킨다).
// 위 신뢰 창과 같은 방식으로 이 창 하나만 양성으로 알아본다. '빈 입력창인지' 판정하는 장치는 만들지 않는다(2026-10-17 [kyle] 결정, 위 주석).
// 기준점은 화면의 맨 끝 줄이다: 이 창의 바닥 안내가 비지 않은 마지막 줄이고 그 줄이 줄의 처음부터 시작해야 한다.
// 문구를 인용한 응답은 그 아래에 입력창·상태 줄이 이어지므로 통과한다. 공백은 모두 걷고 비교한다.
// Claude Code 2.1.330 실측 화면(고정 입력 tests/fixtures/question-dialog-screens.mjs)의 바닥 안내 세 꼴:
//   (가) `Enter to select · Tab/Arrow keys to navigate · Esc to cancel` — 여러 질문 창, 선택지 커서
//   (나) 위에 `ctrl+g to edit in <편집기 이름>`이 끼는 꼴 — 직접 입력 칸("Type something.") 커서(사고의 실제 경우).
//        이름은 설정에 따라 Vim·nano 등으로 바뀐다(2.1.330 실행 파일 실측). 이름 자리는 어떤 낱말이든 받되 앞의 `Enter to select ·
//        Tab/Arrow keys to navigate` 묶음과 함께일 때만 참이다.
//   (다) `Enter to select · ↑/↓ to navigate · Esc to cancel` — 질문 하나짜리 창(탭 줄 없음). 다른 창(권한 확인 등)도 쓸 수 있는 문구라
//        바로 위 12줄 안에 이 창의 선택지 줄 `N. Chat about this`(줄 처음부터)가 있을 때만 질문 창으로 본다.
// 검사는 전송 시작 때와 Enter 직전, 두 번이다(checkTrustPrompt). 받아들인 한계: 마지막 화면 읽기와 Enter 사이의 아주 짧은 틈은 남는다.
const QUESTION_FOOTER = /Entertoselect[·•](Tab\/Arrowkeys|↑\/↓)tonavigate[·•](?:ctrl\+gtoeditin[^·•]+[·•])?Esc(?:tocancel)?$/u;
// 선택지 줄: 번호가 붙은 `N. Chat about this`(커서 글자 있거나 없이)가 줄 처음부터. 앞선 응답에서 이 말을 인용만 한 줄은 아니다.
// 받아들인 한계: 앞선 응답이 번호 붙은 `N. Chat about this` 한 줄을 줄 처음부터 그대로 인용한 뒤 다른 방향키 창이 오면 보류한다.
// 안전한 쪽(늦게 전달)으로 틀리고, 보류된 우편은 감시기가 화면이 바뀐 뒤 다시 전달한다(신뢰 창 F8 한계와 같은 종류).
const QUESTION_ARROW_EVIDENCE = /^[❯>]?\d+\.Chataboutthis$/u;
const QUESTION_DIALOG_TAIL_LINES = 40;
const QUESTION_ARROW_EVIDENCE_LINES = 12;
export function hasQuestionDialog(screen) {
  if (typeof screen !== "string") return false;
  const lines = screen.replace(CONTROL_SEQUENCES, "").split("\n").map(line => line.replace(/\s+/gu, "")).filter(Boolean).slice(-QUESTION_DIALOG_TAIL_LINES);
  const flat = lines.join("");
  const match = QUESTION_FOOTER.exec(flat);
  if (!match) return false;
  let offset = 0;
  let row = -1;
  for (let i = 0; i < lines.length; i++) { if (offset === match.index) { row = i; break; } offset += lines[i].length; }
  if (row < 0) return false; // 안내가 줄 처음에서 시작하지 않는다(다른 글 끝에 붙은 인용)
  if (match[1] !== "↑/↓") return true;
  return lines.slice(Math.max(0, row - QUESTION_ARROW_EVIDENCE_LINES), row).some(line => QUESTION_ARROW_EVIDENCE.test(line));
}

// 사람 선택 창(Claude 계정 창과 그 확인 창·일반 선택 목록)으로 구조까지 읽힌 화면인가. choiceDialog는 계정 창 제목 글자만 보여도 창으로 보는데
// (감시 경보용), 그 넓은 답은 여기서 쓰지 않는다: 제목을 인용한 본문이 여러 줄로 입력칸에 있으면 평소 우편까지 막힌다.
// 대신 제목 아래 일반 선택 목록의 구조가 읽히면 막는다(choiceDialog는 제목에서 답을 끝내 목록을 보지 않는다).
// 한도 선택 메뉴와 권한 확인·계획 승인 창은 지금처럼 보낸다.
function hasChoiceDialog(screen) {
  const dialog = choiceDialog(screen);
  if (!dialog) return false;
  if (dialog.kind === "generic" || dialog.account || accountCopyConfirm(screen)) return true;
  return genericChoiceDialog(screen) !== null && !claudeLimitMenu(screen);
}

// 보내기 직전 화면을 한 번 읽는다(비용: tmux capture-pane 1회, 모든 창 판정이 같은 화면을 쓴다). 읽기에 실패하면 지금까지처럼 보낸다 —
// 이 검사가 새 전송 실패 원인이 되지 않게 하려는 것이다(실패 닫힘은 '확인 창이 보일 때'에만 적용한다).
function checkTrustPrompt(session, run) {
  let screen;
  try { screen = run(["capture-pane", "-p", "-J", "-t", `=${session}:`]); }
  catch { return; }
  if (hasQuestionDialog(screen)) {
    const error = new Error("전송 보류: 받는 Claude가 선택 질문 창을 띄워 사람의 답을 기다리는 중이다 — 보내면 본문이 그 창의 입력 칸에 섞여 " +
      "Enter로 답처럼 제출될 수 있다. 사람이 답하거나 Esc로 닫은 뒤 다시 보내라");
    error.code = "KADAN_QUESTION_DIALOG";
    throw error;
  }
  if (hasAgyTrustPrompt(screen)) {
    // 기본 선택이 Yes라 본문 뒤 Enter가 신뢰를 승인한다(역할이 사라지진 않지만 사람이 정할 일을 우편이 대신한다).
    const error = new Error("전송 보류: 받는 agy가 폴더 신뢰 확인 창에 멈춰 있다 — 보내면 Enter가 기본 선택 \"Yes, I trust this folder\"를 눌러 " +
      "사람 대신 신뢰를 승인한다. 사람이 창에서 직접 고르거나, 역할을 작업 저장소 폴더에서 다시 시작하라");
    error.code = "KADAN_TRUST_PROMPT";
    throw error;
  }
  if (!hasTrustPrompt(screen)) {
    if (!hasChoiceDialog(screen)) return;
    const error = new Error("전송 보류: 받는 창이 사람 선택 창에 멈춰 있다 — 보내면 Enter가 그 창의 기본 선택을 누를 수 있다. " +
      "사람이 창에서 고르거나 닫은 뒤 다시 보내라");
    error.code = "KADAN_CHOICE_DIALOG";
    throw error;
  }
  const error = new Error("전송 보류: 받는 Claude가 폴더 신뢰 확인 창에 멈춰 있다 — 보내면 Enter가 \"No, exit\"를 눌러 역할이 종료된다. " +
    "사람이 창에서 직접 고르거나, 역할을 작업 저장소 폴더에서 다시 시작하라");
  error.code = "KADAN_TRUST_PROMPT";
  throw error;
}

export function sendTmux(session, text, {run = tmuxOut, spawn = spawnSync, pid = process.pid,
  hrtime = process.hrtime.bigint, cardIdentity, expectedPid, notificationGuard, humanIdleMs, beforeEnter} = {}) {
  const buffer = `kadan-send-${pid}-${hrtime().toString(36)}`;
  let stage = "not-started";
  let loaded = false;
  const checkMode = () => checkPaneMode(session, run);
  const checkOwner = () => {
    const pinnedPid = expectedPid ?? cardIdentity?.currentPid;
    if (pinnedPid == null) return; // 직접 바닥 호출의 기존 계약. guardedSend는 항상 기대 PID를 준다.
    const state = String(run(['display-message', '-p', '-t', `=${session}:`, '#{pane_pid}|#{pane_dead}'])).trim();
    const [currentPid, dead] = state.split('|');
    assertSessionPid(pinnedPid, currentPid, session);
    if (dead !== '0') {
      const error = new Error(`종료됐거나 상태를 확인하지 못한 pane: ${session}`);
      error.code = 'KADAN_PANE_DEAD';
      throw error;
    }
  };
  // 카드·알림·일반 우편이 같은 사람 입력 시각 기준을 쓴다. 알림 보호 객체가 없는 카드·일반 우편은
  // 호출자(guardedSend)가 받는 역할에 맞춰 넘긴 humanIdleMs를 쓴다. 안 넘기면 기본 30초다(슈퍼감독 2분, 2026-10-22).
  const checkSendPane = () => {
    if (!cardIdentity) checkOwner();
    if (cardIdentity) checkCardPane(session, cardIdentity, run, spawn, humanIdleMs);
    else if (notificationGuard) checkNotificationPane(session, notificationGuard, run);
    else checkHumanIdle(session, run, {humanIdleMs});
  };
  let released = false;
  try {
    checkTrustPrompt(session, run);
    // 감시기 알림이 5번 밀린 강제 차례에 한해 복사 모드를 해제하고 넣는다(2026-10-14).
    if (notificationGuard?.force === true && !cardIdentity) {
      // 사람 입력으로 밀릴 차례면 복사 모드를 건드리기 전에 먼저 멈춘다.
      checkSendPane();
      released = checkPaneMode(session, run, {release: true});
    } else checkMode();
    checkSendPane();
    run(["load-buffer", "-b", buffer, "-"], text);
    loaded = true;
    checkMode();
    checkSendPane();
    stage = "paste-attempted";
    // -p: 괄호 붙여넣기. 없으면 Claude Code가 본문 줄바꿈과 뒤따르는 Enter를 구분하지 못해
    // 짧은 본문에서 Enter가 먹힌다(2026-09-23 실측: 2초 뒤 Enter도 누락, -p면 0.4초도 제출).
    run(["paste-buffer", "-p", "-d", "-b", buffer, "-t", `=${session}:`]);
    loaded = false;
    stage = "body-pasted";
    spawn("sleep", ["1"]);
    checkMode();
    // 붙여넣기와 Enter 사이 1초에 사람이 치면 그 글과 함께 제출된다. Enter 직전에 같은 사람 입력 검사를 한 번 더 한다.
    // 거부되면 본문은 이미 붙었으므로 지우지 않고 Enter만 보내지 않는다(stage가 body-pasted라 아래 catch가 delivery=unknown을 붙인다).
    // 5번째 강제 알림은 앞 검사와 같은 기준이다: 보호가 30초인 창은 건너뛰고, 슈퍼감독 창은 30초를 다시 본다.
    try {
      if (cardIdentity || !notificationGuard) checkHumanIdle(session, run, {humanIdleMs});
      else checkNotificationPane(session, notificationGuard, run);
      checkOwner();
      // 호출자가 준 Enter 직전 확인(감시기의 자동 계속 멈춤 재개와 비서의 깨움만 쓴다): 1초 사이 선택 창이 뜨면 Enter가 그 창의 기본 선택을 누른다.
      // 던지면 위 검사들과 같이 본문은 붙은 채 Enter만 보내지 않는다.
      beforeEnter?.();
      // 모든 전송: 1초 사이 선택 창·질문 창·신뢰 창이 떴으면 Enter를 누르지 않는다(KDN-TODO-126). 붙여넣기 전 보류와 코드를 다르게 둔다 —
      // KADAN_CHOICE_DIALOG를 '아무것도 안 넣음'으로 읽고 다음 상위에 다시 보내는 곳이 있다(watch-report.mjs).
      try { checkTrustPrompt(session, run); }
      catch (cause) {
        const error = new Error("Enter 직전 받는 창에 사람의 답을 기다리는 창이 떴다", { cause });
        throw Object.assign(error, { code: "KADAN_DIALOG_BEFORE_ENTER" });
      }
      checkOwner(); // 화면을 읽는 사이 창 프로세스가 바뀌면 Enter가 새 프로세스로 간다. Enter 바로 앞에서 다시 본다.
    } catch (error) { error.enterWithheld = true; throw error; }
    stage = "enter-attempted";
    run(["send-keys", "-t", `=${session}:`, "Enter"]);
  } catch (error) {
    error.delivery = stage === "not-started" ? "not-sent" : "unknown";
    error.sendStage = stage;
    error.inputAcceptance = "unconfirmed";
    if (error.enterWithheld) error.message += " — 본문은 붙었고 Enter는 보내지 않음; 본문/Enter 자동 재전송 금지";
    else if (stage !== "not-started") error.message += " — 본문 전송을 시도했으나 입력 제출 미확인; 본문/Enter 자동 재전송 금지";
    if (loaded) {
      try {
        run(["delete-buffer", "-b", buffer]);
      } catch (cleanupError) {
        const combined = new AggregateError([error, cleanupError], `${error.message}; 본인 전송 버퍼 정리도 실패`);
        Object.assign(combined, {code:error.code, delivery:error.delivery, sendStage:stage, inputAcceptance:"unconfirmed"});
        throw combined;
      }
    }
    throw error;
  }
  return {keyDelivery:"sent", inputAcceptance:"unconfirmed", ...(released ? {copyModeReleased:true} : {})};
}

function stop(session) {
  const result = tmux(["kill-session", "-t", `=${session}`]);
  if (result.status !== 0) {
    throw new Error(`종료 실패: ${(result.stderr || "").trim()}`);
  }
}

// 세션 목록을 못 읽은 까닭이 "tmux 서버가 없음"인가. 마지막 세션이 꺼지면 서버도 끝난다(소켓이 없거나 받는 쪽이 없다).
// 그 밖의 실패(권한·시간 초과 등)는 false다 — 세션이 없다고 단정하지 않는다. `kadan sleep`·`stop`의 잠재움 전환이 쓴다.
export function serverAbsent(run = tmux) {
  const result = run(["list-sessions"]);
  if (result.status === 0) return false;
  return /no server running|error connecting to .*\((No such file or directory|Connection refused)\)/i
    .test(String(result.stderr || ""));
}

function list({ strict = false, run = tmux, observeOutput = false } = {}) {
  const outputFormat = '\t#{window_activity}\t#{window_id}\t#{pane_width}\t#{pane_height}' +
    '\t#{alternate_on}\t#{pane_in_mode}\t#{pane_dead}';
  const result = run([
    "list-sessions",
    "-F",
    "#{session_name}\t#{session_attached}\t#{session_created}\t#{pane_pid}" +
      (observeOutput ? outputFormat : ''),
  ]);
  if (result.status !== 0) {
    // serverAbsent: 이 한 번의 결과로 "서버가 없음"이 확인됐는가. 확인됐으면 세션이 없는 것이고, 아니면 모름이다(감시기가 가른다).
    // why: 감시기 경보에 싣는 실패 이유 한 줄.
    if (strict) throw Object.assign(new Error('tmux 세션 목록 조회 실패: 생존 상태 모름'), {
      serverAbsent: serverAbsent(() => result),
      why: String(result.stderr || result.error?.message
        || (result.signal ? `신호 ${result.signal}로 끝남` : `종료 코드 ${result.status}`)).trim().split("\n")[0]});
    return [];
  }
  return result.stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [session, attached, created, pid, ...output] = line.split("\t");
      const validOutput = observeOutput && /^\d+$/.test(pid) && output.length === 7 &&
        /^\d+$/.test(output[0]) && Number.isSafeInteger(Number(output[0])) && Number(output[0]) > 0 &&
        /^@\d+$/.test(output[1]) && output.slice(2).every(value => /^\d+$/.test(value));
      return {
        session,
        alive: true,
        // list-sessions의 pane은 그 세션의 현재 창·활성 화면이다. 전송 직전 PID 검사는 별도로 유지한다.
        pid: pid || null,
        attached,
        created: Number(created),
        // ID는 변화 비교 재료일 뿐 주소가 아니다. 실제 읽기·전송은 계속 세션 이름으로 한다.
        ...(validOutput ? {screenVersion: {activity: Number(output[0]), signature: output.join(':')}} : {}),
      };
    });
}

function waitForChange(_session, ms) {
  spawnSync("sleep", [String(ms / 1000)]);
  return null;
}

export const tmuxFloor = {
  name: "tmux",
  create,
  alive: hasSession,
  pid: panePid,
  send: sendTmux,
  notificationHold,
  sendEnter: sendTmuxEnter,
  read: capturePane,
  readView: capturePaneView,
  stop,
  list,
  // 사람 입력 보호를 바닥 밖에서 한 번 확인한다(계정 전환 재시작의 끄기 직전 재확인·첫 안내 보류 재시도). 최근 입력이면 던진다.
  // options.humanIdleMs로 받는 역할의 보호 시간을 넘긴다(안 넘기면 기본 30초).
  assertHumanIdle: (session, options) => checkHumanIdle(session, tmuxOut, options),
  waitForChange,
  attach(session) {
    return `tmux -L ${currentSocket()} attach -t ${session}`;
  },
};
