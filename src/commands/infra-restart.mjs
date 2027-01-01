// `kadan restart watch|대시보드`의 실제 연결(본체는 ../infra-restart.mjs). 시작은 `kadan up`·되살리기와 같은 함수를 쓴다.
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { floor } from "../floor.mjs";
import { setCleanInfraDashboard } from "../floor-tmux.mjs";
import { appendLedger, ledgerHome, readRecoveryLedger } from "../ledger.mjs";
import { stopOfFor } from "../lifecycle-tail.mjs";
import { sessionName, die } from "../cli-basics.mjs";
import { restartInfra, INFRA_RESTART_TARGETS } from "../infra-restart.mjs";
import { dashboardCommand, dashboardRequestPort, ensureWatch, DASHBOARD_ROLE } from "../quickstart.mjs";
import { cmdStart } from "./start.mjs";
import { reviveOps, startWatchSession } from "./quickstart.mjs";
import { installedWorkingDirectory } from "../autostart.mjs";
import { readWatchProcesses } from "../watch-overview.mjs";
import { watchProcessName } from "../watch-system.mjs";
import { buildStopLedgerEntry } from "../cli-start-support.mjs";

const CLI = fileURLToPath(new URL("../cli.mjs", import.meta.url));
const CODE_ROOT = fileURLToPath(new URL("../..", import.meta.url));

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
    return descendsFrom(self, Number(pidOf(session)), parentOf);
  } catch { return null; }
}
// self가 pane 프로세스이거나 그 아래 프로세스인지: true/false, 판정 못 하면 null.
function descendsFrom(self, pane, parentOf) {
  if (!Number.isInteger(pane) || pane <= 0) return null;
  for (let pid = self, hops = 0; pid > 1 && hops < 64; hops++) {
    if (pid === pane) return true;
    const parent = parentOf(pid);
    if (!Number.isInteger(parent)) return null;
    pid = parent;
  }
  return false;
}
function defaultParentOf(pid) {
  const r = spawnSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" });
  const n = Number(String(r.stdout ?? "").trim());
  return r.status === 0 && Number.isInteger(n) ? n : NaN;
}

// port: 이 재시작이 쓸 대시보드 포트. 명령 본체(runRestartInfra)가 시작에서 한 번 풀어 넘기고, 새 세션을 띄우는 명령과 모든 확인
// 요청이 그 값을 쓴다 — 설정(quickstart.json)을 다시 읽지 않는다. 그 사이 설정의 포트가 빠지거나 바뀌어도 두 시점의 값을 섞지 않는다.
// 넘겨받지 못한 호출(시험이 이 묶음만 따로 쓰는 경우)은 처음 쓰일 때 한 번 풀어 끝까지 쓴다.
// env·fetchFn·alive·pid·parentOf는 시험이 넣는 것(포트 풀기의 환경과 연결, 세션 유무, 부모 프로세스). 기본은 실제 환경·fetch·바닥이다.
// 감시기 재시작은 kadan up·자동 되살리기와 같은 띄우기를 그대로 쓴다: 같은 이름의 프로세스가 하나라도 보이면(kadan-watch 세션
// 소속이든 아니든 가리지 않는다) 새 감시기를 띄우지 않는다. 감시기 둘은 하나 비는 것보다 나쁘다. 그때 남은 PID를 leftovers()로
// 알려, 재시작 본체가 실패 글·알림·원장 기록에 "확인 뒤 끄고 다시"와 함께 싣게 한다. 그 프로세스에 신호는 보내지 않는다.
// watchProcesses·stopSession·startWatch도 시험이 넣는 것(같은 이름 프로세스 목록, 세션 끄기, 감시기 세션 띄우기).
export function infraDeps(home, { port = null, env = process.env, fetchFn = fetch, alive = (session) => floor.alive(session), pid = (session) => floor.pid(session),
  parentOf = defaultParentOf,
  watchProcesses = () => readWatchProcesses(spawnSync, watchProcessName(home)),
  stopSession = (session) => floor.stop(session), startWatch = () => startWatchSession(home) } = {}) {
  const ops = reviveOps(home);
  // 이번 재시작에서 감시기를 띄우지 못하게 막은 같은 이름 프로세스의 PID.
  let watchLeftPids = [];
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
      // 끄기 전 원장의 세대를 stop에 적는다. 읽지 못하면 칸 없이 적는다(재시작을 막지 않는다). start·stop 줄만 종류 색인으로 읽는다.
      let stopOf = {};
      if (target === DASHBOARD_ROLE) { try { stopOf = stopOfFor(readRecoveryLedger(home, ["start", "stop"]), session); } catch { /* 칸 없이 */ } }
      stopSession(session);
      // 대시보드는 start 기록이 있는 세션이라 stop 기록을 남긴다(감시기는 원래 기록이 없다). 멈춤 표시는 남기지 않는다.
      if (target === DASHBOARD_ROLE) appendLedger({ ...buildStopLedgerEntry({ role: target, session }), ...stopOf, restart: true, reason: "infra-restart" }, home);
    },
    start: (target) => {
      normalizeForRevive();
      if (target === "watch") {
        watchLeftPids = [];
        const result = startWatch();
        // 'reused' = 같은 이름 프로세스가 남아 띄우지 않았다. 지금 남아 있는 PID를 적어 둔다(그 사이에 죽었으면 빈 목록 → 지금 글 그대로).
        if (result === "reused") { try { watchLeftPids = watchProcesses().map((p) => p.pid); } catch { /* 목록을 못 읽으면 PID 없이 지금 글 그대로 */ } }
        return result;
      }
      const cmd = launchCmd();
      setCleanInfraDashboard(true);   // 재시작이 만드는 대시보드만 자식 쪽 환경 고정(사람의 up 경로는 안 건드림)
      callWithoutExit(() => cmdStart([DASHBOARD_ROLE], { cmd, hidden: true }));
      return "started";
    },
    insideTarget: (target) => insideSession(target),
    running: (target) => target === "watch" ? watchProcesses().map((p) => p.pid) : [],
    leftovers: (target) => target === "watch" ? [...watchLeftPids] : [],
    // 살아 있으면 프로세스 표식(같은 표식이 안정 구간 뒤에도 보여야 성공), 아니면 null. 세션은 있는데 답이 아직 없으면 던진다.
    verify: async (target) => {
      const session = sessionName(target);
      if (!alive(session)) return null;
      if (target === "watch") { const procs = watchProcesses(); return procs.length ? procs.map((p) => p.pid).sort().join(",") : null; }
      // 이 재시작의 포트(명령 시작에서 푼 값)로 확인한다. 넘겨받지 못했고 풀 수도 없으면(시험 실행 중 포트 미지정) 여기서 던지고
      // 요청을 보내지 않는다.
      const port = requestPort();
      const get = (route) => fetchFn(`http://127.0.0.1:${port}${route}`, { signal: AbortSignal.timeout(3000) });
      // 현황 창구는 보지 않는다: 원장 전체를 모아 답하므로 원장이 크거나 예열 중이면 3초를 넘기고, 끊긴 확인마다 새 수집이 쌓인다
      // (떠 있는데도 "모름"으로 끝난 원인). 저장소 창구는 원장을 읽지 않고 답한 프로세스의 PID를 준다.
      const storage = await get("/api/dashboard/storage");
      const serving = storage.ok ? Number((await storage.json()).pid) : null;
      if (!Number.isInteger(serving) || serving <= 0) return null;
      if ((await get("/")).status === 503) return null;
      // 답한 프로세스가 새 세션에 속해야 한다: 옛 프로세스가 포트를 쥐고 답하는 것을 새 대시보드로 읽지 않는다.
      const mine = descendsFrom(serving, Number(pid(session)), parentOf);
      if (mine === null) throw new Error("답한 프로세스의 소속을 확인하지 못함");
      return mine ? String(serving) : null;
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
