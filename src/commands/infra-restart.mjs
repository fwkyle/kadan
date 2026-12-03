// `kadan restart watch|대시보드`의 실제 연결(본체는 ../infra-restart.mjs). 시작은 `kadan up`·되살리기와 같은 함수를 쓴다.
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { floor } from "../floor.mjs";
import { setCleanInfraDashboard } from "../floor-tmux.mjs";
import { appendLedger, ledgerHome } from "../ledger.mjs";
import { sessionName, die } from "../cli-basics.mjs";
import { restartInfra, INFRA_RESTART_TARGETS } from "../infra-restart.mjs";
import { dashboardCommand, dashboardRequestPort, ensureWatch, DASHBOARD_ROLE } from "../quickstart.mjs";
import { cmdStart } from "./start.mjs";
import { reviveOps, startWatchSession } from "./quickstart.mjs";
import { installedWorkingDirectory } from "../autostart.mjs";
import { readWatchProcesses } from "../watch-overview.mjs";
import { watchProcessName } from "../watch-system.mjs";
import { buildStopLedgerEntry } from "../cli-start-support.mjs";
import { readReviveState, writeReviveState } from "../revive.mjs";

const CLI = new URL("../cli.mjs", import.meta.url).pathname;
const CODE_ROOT = new URL("../..", import.meta.url).pathname;

// 새 프로세스가 launchd 되살리기와 같은 바탕에서 뜨게 한다: 부른 역할의 신원·창·tmux 표시·작업 폴더를 넘기지 않는다.
// 되살리기(`kadan up --hidden --auto`)가 쓰는 값(KADAN_WINDOW=none, KADAN_WINDOW_FORCE=1, plist의 WorkingDirectory)을 그대로 쓴다.
export function normalizeForRevive({ env = process.env, chdir = (dir) => process.chdir(dir), workdir = installedWorkingDirectory() ?? CODE_ROOT } = {}) {
  for (const name of ["KADAN_ROLE", "KADAN_PANE_SOCKET", "TMUX", "TMUX_PANE", "KADAN_RESTART_REASON", "KADAN_RESTART_EXPECT_PID"]) delete env[name];
  env.KADAN_WINDOW = "none";
  env.KADAN_WINDOW_FORCE = "1";
  chdir(workdir);
  return workdir;
}

// cmdStart는 실패하면 die()로 프로세스를 끝낸다. 재시작은 끈 뒤 실패를 알리고 기록해야 하므로 그 종료를 오류로 바꿔 받는다.
export function callWithoutExit(fn, exit = process) {
  const real = exit.exit;
  exit.exit = (code) => { throw new Error(`시작 명령이 종료 코드 ${code ?? 1}로 끝남(위 오류 출력 참고)`); };
  try { return fn(); } finally { exit.exit = real; }
}

// 이 프로세스가 대상 세션의 pane 프로세스 아래에서 돌고 있는지: true/false, 판정 못 하면 null.
export function insideSession(target, { pidOf = (s) => floor.pid(s), alive = (s) => floor.alive(s), parentOf = defaultParentOf, self = process.pid } = {}) {
  try {
    const session = sessionName(target);
    if (!alive(session)) return false;
    const pane = Number(pidOf(session));
    if (!Number.isInteger(pane) || pane <= 0) return null;
    for (let pid = self, hops = 0; pid > 1 && hops < 64; hops++) {
      if (pid === pane) return true;
      const parent = parentOf(pid);
      if (!Number.isInteger(parent)) return null;
      pid = parent;
    }
    return false;
  } catch { return null; }
}
function defaultParentOf(pid) {
  const r = spawnSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" });
  const n = Number(String(r.stdout ?? "").trim());
  return r.status === 0 && Number.isInteger(n) ? n : NaN;
}

// kadan-watch 세션에 속한 PID: 세션의 pane 프로세스와 그 자손. parents는 PID → 부모 PID 표. pane PID를 모르면 빈 집합이다.
export function watchSessionPids({ panePid, parents }) {
  const owned = new Set();
  if (!Number.isInteger(panePid) || panePid <= 0) return owned;
  owned.add(panePid);
  for (let grew = true; grew;) {
    grew = false;
    for (const [pid, parent] of parents) if (owned.has(parent) && !owned.has(pid)) { owned.add(pid); grew = true; }
  }
  return owned;
}
// 재시작이 끈 kadan-watch 세션에 속해 있던 감시기의 기록: revive-state.json의 restartLeftover.watch = [{pid, startedAt}].
// Why: 세션을 끈 뒤에도 기존 감시기가 살아 있으면, 다음 재시작 때는 세션이 없어 그 감시기가 "세션 밖"으로 보인다. 그대로 두면
// 실패한 재시작 뒤의 두 번째 재시작이 새 감시기를 띄워 둘이 된다. 그래서 끄기 직전에 적어 두고, 다음 재시작이 아직 살아 있는
// 기록을 세션 소속(기존 운영 감시기)으로 센다.
const LEFTOVER_KEY = "restartLeftover";
// 상태에서 기록을 읽는다. 칸이 이상한 모양이면 그 칸만 무시한다(파일 전체를 손상으로 보지 않는다).
export function watchLeftoverOf(state) {
  const box = state?.[LEFTOVER_KEY];
  const list = box !== null && typeof box === "object" && !Array.isArray(box) ? box.watch : null;
  if (!Array.isArray(list)) return [];
  return list.filter((item) => item !== null && typeof item === "object" && Number.isInteger(item.pid) && item.pid > 0)
    .map((item) => ({ pid: item.pid, startedAt: typeof item.startedAt === "string" ? item.startedAt : null }));
}
// 기록한 그 프로세스인가: PID가 같고 시작 시각이 같다. 한쪽 시작 시각을 모르면 같은 것으로 본다(새로 띄우지 않는 쪽).
const sameWatchProcess = (entry, proc) => entry.pid === proc.pid && (entry.startedAt == null || proc.startedAt == null || entry.startedAt === proc.startedAt);
function defaultParentMap() {
  const r = spawnSync("ps", ["-Ao", "pid=,ppid="], { encoding: "utf8" });
  if (r.status !== 0 || typeof r.stdout !== "string") throw new Error("프로세스 목록 조회 실패");
  return new Map(r.stdout.split("\n").map((line) => line.trim().split(/\s+/).map(Number)).filter(([pid, parent]) => Number.isInteger(pid) && Number.isInteger(parent)));
}

// port: 이 재시작이 쓸 대시보드 포트. 명령 본체(runRestartInfra)가 시작에서 한 번 풀어 넘기고, 새 세션을 띄우는 명령과 모든 확인
// 요청이 그 값을 쓴다 — 설정(quickstart.json)을 다시 읽지 않는다. 그 사이 설정의 포트가 빠지거나 바뀌어도 두 시점의 값을 섞지 않는다.
// 넘겨받지 못한 호출(시험이 이 묶음만 따로 쓰는 경우)은 처음 쓰일 때 한 번 풀어 끝까지 쓴다.
// env·fetchFn·alive·pid는 시험이 넣는 것(포트 풀기의 환경과 연결, 세션 유무). 기본은 실제 환경·fetch·바닥이다.
// 감시기 재시작의 생존 판정은 이름만이 아니라 kadan-watch tmux 세션 소속까지 본다(같은 이름의 낯선 프로세스를 운영 감시기로 보지 않게):
// - 끄기 전에 세션 소속 PID를 찍어 둔다(세션을 끄면 자손의 부모가 1로 바뀌어 나중에는 가릴 수 없다).
// - 소속은 셋 가운데 하나다: 세션이 확실히 없음(소속 없음) / pane PID와 부모 표를 얻음(그 PID와 자손) / **모름**(세션은 있는데
//   pane PID나 부모 표를 얻지 못함). 모를 때는 같은 이름 프로세스를 "세션 밖"으로 확정하지 않는다: 모두 "이미 도는 감시기"로
//   세고 제외 목록을 비운다 — 남아 있는 기존 감시기를 새 감시기의 중복 확인에서 빼면 감시기가 둘이 된다.
// - 띄울 때 "이미 도는 감시기"는 세션 소속만 센다. 세션 밖의 같은 이름 프로세스는 건드리지 않고(신호 없음) PID를 새 감시기에 넘겨
//   중복으로 보지 않게 하며, outsiders()로 알려 재시작 결과·기록에 경고가 남게 한다.
// - 살아났는지 확인도 지금 세션 소속만 센다.
// - 끄기 직전에 그 세션의 감시기(소속을 모르면 같은 이름 전부)를 상태 파일에 적는다. 적지 못하면 끄지 않는다. 다음 재시작은 그
//   기록 가운데 아직 살아 있는 것(같은 PID·같은 시작 시각)을 세션 소속으로 세고, 죽었거나 다른 프로세스면 기록에서 지운다.
//   새 감시기는 기록된 것이 모두 죽은 뒤에만 뜨므로, 성공한 재시작 뒤에는 기록이 남지 않는다.
// watchProcesses·parentMap·stopSession·startWatch·writeState도 시험이 넣는 것(프로세스 목록, 부모 표, 세션 끄기, 감시기 세션 띄우기,
// 상태 파일 쓰기).
export function infraDeps(home, { port = null, env = process.env, fetchFn = fetch, alive = (session) => floor.alive(session), pid = (session) => floor.pid(session),
  watchProcesses = () => readWatchProcesses(spawnSync, watchProcessName(home)), parentMap = defaultParentMap,
  stopSession = (session) => floor.stop(session), startWatch = (options) => startWatchSession(home, options),
  writeState = (state) => writeReviveState(home, state) } = {}) {
  const ops = reviveOps(home);
  const watchSession = sessionName("watch");
  // 지금 kadan-watch 세션 소속: {known, pids}. 세션이 없으면 확실히 빈 집합, 조회에 실패하면 모름(known: false).
  const watchOwnedNow = () => {
    if (!alive(watchSession)) return { known: true, pids: new Set() };
    try {
      const panePid = Number(pid(watchSession));
      if (!Number.isInteger(panePid) || panePid <= 0) return { known: false, pids: new Set() };
      return { known: true, pids: watchSessionPids({ panePid, parents: parentMap() }) };
    } catch { return { known: false, pids: new Set() }; }
  };
  let watchOwnedAtStop = { known: true, pids: new Set() }, watchOutsiders = [];
  // 기록 가운데 지금 목록에 살아 있는 것만.
  const leftoverAlive = (procs) => watchLeftoverOf(readReviveState(home)).filter((entry) => procs.some((proc) => sameWatchProcess(entry, proc)));
  // 기록을 바꿔 쓴다: 상태를 새로 읽어 그 칸만 고친다(빈 목록이면 칸을 지운다). 달라진 것이 없으면 쓰지 않는다.
  const saveLeftover = (entries) => {
    const state = readReviveState(home);
    if (state.corrupt) throw new Error("상태 파일(revive-state.json)이 손상돼 끈 세션의 감시기 PID를 기록하지 못함");
    const before = JSON.stringify(state[LEFTOVER_KEY] ?? null);
    if (entries.length) state[LEFTOVER_KEY] = { watch: entries.map(({ pid, startedAt }) => ({ pid, startedAt: startedAt ?? null })) };
    else delete state[LEFTOVER_KEY];
    if (JSON.stringify(state[LEFTOVER_KEY] ?? null) !== before) writeState(state);
  };
  // 감시기를 띄우고, 같은 이름 프로세스가 남아 띄우지 못했으면('reused') 그 PID를 적어 둔다. 재시작 본체가 leftovers()로 받아 실패 글·
  // 알림·원장 기록에 싣는다. 판단은 바꾸지 않는다(새로 띄우지 않는다) — 무엇을 확인·끄면 풀리는지만 보이게 한다.
  let watchLeftPids = [];
  const startWatchReporting = (running, outsidePids) => {
    watchLeftPids = [];
    const result = startWatch({ running, outsidePids });
    if (result !== "reused") return result;
    try { watchLeftPids = running().map((p) => p.pid); } catch { /* 목록을 다시 읽지 못하면 PID 없이 지금 글 그대로 */ }
    return result;
  };
  const flags = {};
  let fixedPort = port;
  const requestPort = () => fixedPort ??= dashboardRequestPort({ home, flags, env });
  // 새 대시보드 세션에 넘길 명령 글(글자만 만든다). 포트는 이 재시작의 포트를 넣어 준다 — 여기서 설정을 다시 읽지 않는다.
  const launchCmd = () => dashboardCommand({ home, flags: { ...flags, port: requestPort() }, cliPath: CLI }).cmd;
  return {
    port: fixedPort,
    launchCmd,
    stop: (target) => {
      const session = sessionName(target);
      if (!alive(session)) return;
      if (target === "watch") {
        watchOwnedAtStop = watchOwnedNow();
        // 끄기 직전에 이 세션의 감시기를 적어 둔다(소속을 모르면 같은 이름 전부). 아직 살아 있는 앞선 기록은 그대로 둔다.
        // 여기서 던지면 재시작은 "끄지 못함"으로 끝나고 세션은 그대로다 — 끈 뒤에 기록이 없는 상태를 만들지 않는다.
        const procs = watchProcesses();
        const members = watchOwnedAtStop.known ? procs.filter((p) => watchOwnedAtStop.pids.has(p.pid)) : procs;
        const kept = leftoverAlive(procs).filter((entry) => !members.some((p) => p.pid === entry.pid));
        saveLeftover([...kept, ...members]);
      }
      stopSession(session);
      // 대시보드는 start 기록이 있는 세션이라 stop 기록을 남긴다(감시기는 원래 기록이 없다). 멈춤 표시는 남기지 않는다.
      if (target === DASHBOARD_ROLE) appendLedger({ ...buildStopLedgerEntry({ role: target, session }), restart: true, reason: "infra-restart" }, home);
    },
    start: (target) => {
      normalizeForRevive();
      if (target === "watch") {
        // 기록(이번 또는 앞선 재시작이 끈 세션의 감시기) 가운데 아직 살아 있는 것. 죽었거나 다른 프로세스가 된 항목은 지운다.
        const procs = watchProcesses();
        const kept = leftoverAlive(procs);
        try { saveLeftover(kept); } catch { /* 지우지 못해도 판정은 그대로다: 죽은 항목은 살아 있는 목록과 맞지 않는다 */ }
        // 끄기 전에 찍어 둔 소속과 지금 세션 소속(끄지 못했거나 아직 살아 있는 경우), 그리고 살아 있는 기록만 운영 감시기로 센다.
        const now = watchOwnedNow();
        if (!watchOwnedAtStop.known || !now.known) {
          // 소속을 모른다: 같은 이름 프로세스를 세션 밖으로 확정하지 않는다. 모두 "이미 도는 감시기"로 세고 제외 목록은 비운다.
          watchOutsiders = [];
          return startWatchReporting(() => watchProcesses(), []);
        }
        const owned = new Set([...watchOwnedAtStop.pids, ...now.pids, ...kept.map((entry) => entry.pid)]);
        watchOutsiders = procs.filter((p) => !owned.has(p.pid)).map((p) => p.pid);
        return startWatchReporting(() => watchProcesses().filter((p) => owned.has(p.pid)), watchOutsiders);
      }
      const cmd = launchCmd();
      setCleanInfraDashboard(true);   // 재시작이 만드는 대시보드만 자식 쪽 환경 고정(사람의 up 경로는 안 건드림)
      callWithoutExit(() => cmdStart([DASHBOARD_ROLE], { cmd, hidden: true }));
      return "started";
    },
    insideTarget: (target) => insideSession(target),
    // 이번 재시작이 본 "kadan-watch 세션 밖의 같은 이름 프로세스" PID(감시기 재시작만). 재시작 본체가 결과·기록에 경고로 싣는다.
    outsiders: (target) => target === "watch" ? [...watchOutsiders] : [],
    // 이번 재시작에서 감시기를 띄우지 못하게 막은 같은 이름 프로세스의 PID(없으면 빈 목록).
    leftovers: (target) => target === "watch" ? [...watchLeftPids] : [],
    // 살아 있으면 프로세스 표식(같은 표식이 안정 구간 뒤에도 보여야 성공), 아니면 null.
    verify: async (target) => {
      const session = sessionName(target);
      if (!alive(session)) return null;
      if (target === "watch") {
        // 소속을 모르면 살아났다고 하지 않는다(세션 밖 프로세스를 새 감시기로 잘못 세지 않게).
        const owned = watchOwnedNow();
        if (!owned.known) return null;
        const procs = watchProcesses().filter((p) => owned.pids.has(p.pid));
        return procs.length ? procs.map((p) => p.pid).sort().join(",") : null;
      }
      // 이 재시작의 포트(명령 시작에서 푼 값)로 확인한다. 넘겨받지 못했고 풀 수도 없으면(시험 실행 중 포트 미지정) 여기서 던지고
      // 요청을 보내지 않는다.
      const port = requestPort();
      try {
        const base = `http://127.0.0.1:${port}`;
        const status = await fetchFn(`${base}/api/dashboard/status`, { signal: AbortSignal.timeout(3000) });
        const page = await fetchFn(`${base}/`, { signal: AbortSignal.timeout(3000) });
        return status.ok && page.status !== 503 ? String(pid(session)) : null;
      } catch { return null; }
    },
    notify: (message, opts) => ops.notify(message, opts),
    record: (entry) => appendLedger(entry, home),
  };
}

// kadan restart <대상> 한 번의 본체. 대시보드 포트를 푸는 곳은 여기 한 곳뿐이다: 시작에서 한 번 풀고(resolvePort), 그 값을 정지·시작·
// 모든 확인이 받아 쓴다. 풀 수 없으면(시험 실행 중 포트를 정하지 않은 격리 홈 — 기본 포트는 운영 대시보드다) 아무것도 하기 전에
// 거절한다(result: 'port-unset'). 감시기 재시작은 대시보드 포트를 쓰지 않으므로 풀지 않는다.
// deps(base): 시험이 재시작에 넘길 묶음의 일부를 바꿔 넣는 길(base는 실제 묶음). fetchFn·alive·pid·stableMs·pollMs도 시험용이다.
export async function runRestartInfra(target, { home, env = process.env, byRole = null, waitMs, stableMs, pollMs,
  resolvePort = dashboardRequestPort, fetchFn, alive, pid, deps = () => ({}) } = {}) {
  let port = null;
  if (target === DASHBOARD_ROLE) {
    try { port = resolvePort({ home, env }); }
    catch (error) { return { ok: false, code: 1, result: "port-unset", message: error.message }; }
  }
  const given = Object.fromEntries(Object.entries({ fetchFn, alive, pid }).filter(([, value]) => value !== undefined));
  const base = infraDeps(home, { port, env, ...given });
  const timing = Object.fromEntries(Object.entries({ waitMs, stableMs, pollMs }).filter(([, value]) => value !== undefined));
  return restartInfra({ home, target, byRole, deps: { ...base, ...deps(base) }, ...timing });
}

export async function cmdRestartInfra(target, flags) {
  if (!INFRA_RESTART_TARGETS.includes(target)) die(`재시작 대상이 아님: ${target}`, 2);
  const extra = Object.keys(flags);
  if (extra.length) die(`kadan restart ${target}는 옵션을 받지 않는다(받은 옵션: ${extra.map((k) => `--${k}`).join(" ")})`, 2);
  const home = ledgerHome();
  const byRole = String(process.env.KADAN_ROLE ?? "").trim() || null;
  const waitMs = Number(process.env.KADAN_INFRA_RESTART_WAIT_MS);
  const result = await runRestartInfra(target, { home, byRole, ...(Number.isFinite(waitMs) && waitMs >= 0 && process.env.KADAN_INFRA_RESTART_WAIT_MS !== undefined ? { waitMs } : {}) });
  // 포트를 풀 수 없으면 세션을 끄기 전에 거절한다(시험 실행 중 포트를 정하지 않은 격리 홈).
  if (result.result === "port-unset") die(result.message, 1);
  (result.ok ? console.log : console.error)(result.message);
  if (!result.ok) process.exitCode = result.code;
}
