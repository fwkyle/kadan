// 카단 tmux 서버 아래 프로세스를 세션(역할)별로 묶어 메모리를 보고, 선을 넘으면 경보 하나를 낸다.
// 수집은 ps 1회 + tmux list-panes 1회. 명령줄(args)은 읽지 않는다 — comm의 파일 이름만 쓴다
// (Linux의 MainThread 행만 실행 파일 이름을 함께 본다: isNodeThread).
// 서버 밖으로 부모가 바뀐 프로세스(launchd 입양)와 herdr 바닥은 세지 못한다.

import { readlinkSync } from "node:fs";

export const DIRECT_GROUP = "서버 직속";
const KINDS = ["claude", "codex", "node", "python", "bash", "gzip", "split"];
const COUNT_KINDS = ["python", "node"]; // 개수 기준이 있는 종류
const LEAK_AGE_SEC = 24 * 3600;
const LEAK_RSS_KB = 50 * 1024;
const TOP_PROCESSES = 3;
const TOP_SESSIONS = 3;

// 시작값. 설정(runner-settings.json의 processWatch)이 비거나 잘못되면 키별로 이 값으로 돈다.
export const DEFAULT_THRESHOLDS = Object.freeze({
  totalGb: 12,
  processGb: 1,
  processSustainMin: 10, // 큰 프로세스는 같은 PID가 이만큼(분) 계속 넘을 때만 경보
  python: 30,
  node: 30,
});

export function processThresholds(settings) {
  const given = settings && typeof settings === "object" ? settings.processWatch : null;
  const out = { ...DEFAULT_THRESHOLDS };
  if (!given || typeof given !== "object") return out;
  for (const key of Object.keys(out)) {
    const value = given[key];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) out[key] = value;
  }
  return out;
}

// [[dd-]hh:]mm:ss → 초. 못 읽으면 null.
export function parseEtime(text) {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(text ?? "");
  if (!match) return null;
  const [, d = "0", h = "0", m, s] = match;
  return ((Number(d) * 24 + Number(h)) * 60 + Number(m)) * 60 + Number(s);
}

const baseName = (comm) => comm.slice(comm.lastIndexOf("/") + 1);

export function kindOf(name) {
  const lower = name.toLowerCase();
  if (/^python[\d.]*$/.test(lower)) return "python";
  return KINDS.includes(lower) ? lower : "기타";
}

// Linux의 Node 24는 comm이 node가 아니라 주 스레드 이름(MainThread, 뒤 버전은 node-MainThread)으로 나온다.
// 다른 프로그램도 같은 스레드 이름을 쓸 수 있어 실행 파일 이름이 node(Debian·Ubuntu 패키지는 nodejs)일 때만 node로 본다.
// 명령줄 인자는 읽지 않는다.
// 실행 파일을 못 읽으면(끝난 프로세스·권한) 이름에 node가 적힌 것만 node로 본다.
// 이 데이터가 10배면? 링크 읽기는 MainThread 행 수만큼이다(다른 행은 읽지 않는다).
const NODE_THREADS = ["MainThread", "node-MainThread"];
const NODE_EXES = ["node", "nodejs"];
const readProcExe = (pid) => readlinkSync(`/proc/${pid}/exe`);

function isNodeThread(name, pid, readExe) {
  if (!NODE_THREADS.includes(name)) return false;
  try {
    // 실행 중에 파일이 바뀌거나 지워지면 커널이 경로 끝에 " (deleted)"를 붙인다.
    return NODE_EXES.includes(baseName(readExe(pid).replace(/ \(deleted\)$/, "")));
  } catch {
    return name === "node-MainThread";
  }
}

// pid ppid rss etime comm(줄 끝까지: 경로에 공백이 있을 수 있다)
export function parsePs(text, { platform = process.platform, readExe = readProcExe } = {}) {
  const rows = [];
  for (const line of String(text ?? "").split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const comm = baseName(match[5]);
    const name = platform === "linux" && isNodeThread(comm, pid, readExe) ? "node" : comm;
    rows.push({
      pid,
      ppid: Number(match[2]),
      rssKb: Number(match[3]),
      ageSec: parseEtime(match[4]),
      name,
      kind: kindOf(name),
    });
  }
  return rows;
}

// "#{pid} #{session_name} #{pane_pid}" — 세션 이름에 공백이 있어도 앞뒤 숫자로 자른다.
export function parsePanes(text) {
  const panes = [];
  let serverPid = null;
  for (const line of String(text ?? "").split("\n")) {
    const match = /^(\d+) (.+) (\d+)$/.exec(line.trim());
    if (!match) continue;
    serverPid ??= Number(match[1]);
    panes.push({ session: match[2], panePid: Number(match[3]) });
  }
  return { serverPid, panes };
}

const emptyKinds = () => Object.fromEntries([...KINDS, "기타"].map((kind) => [kind, 0]));
const mb = (kb) => Math.round(kb / 1024);

function newGroup(session) {
  return { session, count: 0, rssKb: 0, kinds: emptyKinds(), leak: 0, procs: [] };
}

// 서버 PID에서 자식 지도를 따라 한 번만 내려간다(O(n)). 가장 가까운 pane PID 조상이 세션이다.
export function buildSnapshot(rows, serverPid, panes, bigMb = DEFAULT_THRESHOLDS.processGb * 1024) {
  const children = new Map();
  for (const row of rows) {
    const list = children.get(row.ppid);
    if (list) list.push(row);
    else children.set(row.ppid, [row]);
  }
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const paneSession = new Map(panes.map((pane) => [pane.panePid, pane.session]));
  const groups = new Map();
  const seen = new Set();
  const bigAll = []; // 기준 이상인 PID 전부(지속 시간 판정용). 상위 N개 자르기와 별개다.
  const stack = [];
  const server = byPid.get(serverPid);
  if (server) stack.push([server, null]);
  while (stack.length) {
    const [row, inherited] = stack.pop();
    if (seen.has(row.pid)) continue;
    seen.add(row.pid);
    const session = paneSession.get(row.pid) ?? inherited;
    const label = session ?? DIRECT_GROUP;
    let group = groups.get(label);
    if (!group) groups.set(label, (group = newGroup(label)));
    group.count += 1;
    group.rssKb += row.rssKb;
    group.kinds[row.kind] += 1;
    if (row.ageSec != null && row.ageSec > LEAK_AGE_SEC && row.rssKb < LEAK_RSS_KB) group.leak += 1;
    group.procs.push({ pid: row.pid, name: row.name, rssKb: row.rssKb });
    if (mb(row.rssKb) >= bigMb) bigAll.push({ pid: row.pid, name: row.name, rssMb: mb(row.rssKb), ageSec: row.ageSec, session: label });
    for (const child of children.get(row.pid) ?? []) stack.push([child, session]);
  }
  const sessions = [...groups.values()]
    .map((group) => ({
      session: group.session,
      count: group.count,
      rssMb: mb(group.rssKb),
      kinds: group.kinds,
      leak: group.leak,
      big: group.procs
        .sort((a, b) => b.rssKb - a.rssKb)
        .slice(0, TOP_PROCESSES)
        .map((proc) => ({ pid: proc.pid, name: proc.name, rssMb: mb(proc.rssKb) })),
    }))
    .sort((a, b) => b.rssMb - a.rssMb);
  const kinds = emptyKinds();
  let count = 0, rssMb = 0, leak = 0;
  for (const group of sessions) {
    count += group.count;
    rssMb += group.rssMb;
    leak += group.leak;
    for (const kind of Object.keys(kinds)) kinds[kind] += group.kinds[kind];
  }
  const biggest = sessions
    .flatMap((group) => group.big.map((proc) => ({ ...proc, session: group.session })))
    .sort((a, b) => b.rssMb - a.rssMb)
    .slice(0, 5);
  bigAll.sort((a, b) => b.rssMb - a.rssMb);
  return { count, rssMb, kinds, leak, biggest, bigAll, sessions };
}

// 반환 {ok:true, ...snapshot} | {ok:false, reason}. 못 읽으면 0개로 꾸미지 않는다.
// platform·readExe는 시험이 갈아 끼운다(기본은 이 기계).
export function collectProcesses(spawn, { socket, bigMb, platform, readExe }) {
  const panesResult = spawn(
    "tmux",
    ["-u", "-L", socket, "list-panes", "-a", "-F", "#{pid} #{session_name} #{pane_pid}"],
    { encoding: "utf8" },
  );
  if (panesResult?.status !== 0 || typeof panesResult.stdout !== "string") {
    return { ok: false, reason: "tmux 서버를 읽지 못함" };
  }
  const { serverPid, panes } = parsePanes(panesResult.stdout);
  if (serverPid == null) return { ok: false, reason: "tmux 서버에 pane이 없음" };
  const psResult = spawn("ps", ["-axo", "pid=,ppid=,rss=,etime=,comm="], { encoding: "utf8" });
  if (psResult?.status !== 0 || typeof psResult.stdout !== "string") {
    return { ok: false, reason: "ps를 읽지 못함" };
  }
  const rows = parsePs(psResult.stdout, { platform, readExe });
  // 서버 루트 행을 못 찾은 표본(빈 출력·깨진 출력)은 0개가 아니라 모름이다.
  if (!rows.some((row) => row.pid === serverPid)) return { ok: false, reason: "ps 출력에 tmux 서버 행이 없음" };
  return { ok: true, serverPid, ...buildSnapshot(rows, serverPid, panes, bigMb) };
}

// 넘은 기준의 집합. 주 기준(총량·한 프로세스)은 RED, 보조 기준만이면 AMBER.
// sustained(오래 넘은 PID 배열)를 주면 '큰 프로세스'는 그 배열이 비지 않을 때만 넣는다(감시 경보).
// 안 주면 지금 순간 가장 큰 프로세스만 본다(대시보드 표시).
// sustainedKinds(오래 넘은 종류 배열, 예: ["node"])도 같다: 주면 python·node 개수는 그 배열에 든 종류만, 안 주면 순간값.
export function exceededSignals(snapshot, thresholds, sustained, sustainedKinds) {
  const signals = [];
  if (snapshot.rssMb >= thresholds.totalGb * 1024) signals.push("total");
  if (Array.isArray(sustained)) {
    if (sustained.length) signals.push("process");
  } else if (snapshot.biggest[0] && snapshot.biggest[0].rssMb >= thresholds.processGb * 1024) signals.push("process");
  for (const kind of COUNT_KINDS) {
    if (snapshot.kinds[kind] < thresholds[kind]) continue;
    if (!Array.isArray(sustainedKinds) || sustainedKinds.includes(kind)) signals.push(kind);
  }
  return signals;
}

const gb = (megabytes) => (megabytes / 1024).toFixed(1) + "G";
const SIGNAL_LABEL = { total: "합계", process: "큰 프로세스", python: "python 프로세스 수", node: "node 프로세스 수" };

// 세션 수와 그 아래 프로세스 수를 나눠 적는다. 프로세스 수만 적으면 세션 수로 읽힌다(2026-11-13 [kyle]).
// 서버 직속 묶음은 세션이 아니라서 세션 수에서 뺀다.
const sessionCount = (snapshot) => snapshot.sessions.filter((group) => group.session !== DIRECT_GROUP).length;
const TODO_STOP = "가장 큰 세션을 대시보드 '프로세스·메모리'에서 확인하고 필요 없으면 kadan stop <역할>";

// 사용자에게 가는 결론 한 줄: 숫자 / 기준 · 어디 · 할 일. 가장 급한 기준 하나(합계 > 큰 프로세스 > 개수)로 시작한다.
// sustained: 오래 넘은 프로세스 [{pid, name, rssMb, session, minutes}](큰 것부터). 세션·PID 목록 전체는 alertText에 남는다.
export function alertHeadline(snapshot, signals, thresholds, sustained = []) {
  const [main, ...rest] = signals;
  const also = rest.length ? ` · 함께 넘은 기준: ${rest.map((signal) => SIGNAL_LABEL[signal]).join(", ")}` : "";
  const sessions = `카단 세션 ${sessionCount(snapshot)}개`;
  if (main === "total") {
    const top = snapshot.sessions[0];
    const where = top ? ` · 가장 큰 세션 ${top.session} ${gb(top.rssMb)}` : "";
    return `메모리 ${gb(snapshot.rssMb)} / 기준 ${thresholds.totalGb}G (${sessions} · 그 아래 프로세스 ${snapshot.count}개)`
      + `${where}${also} · 할 일: ${TODO_STOP}`;
  }
  if (main === "process") {
    const proc = sustained[0] ?? snapshot.biggest[0];
    const more = sustained.length > 1 ? ` 외 ${sustained.length - 1}개` : "";
    const lasted = proc?.minutes != null ? ` (${proc.minutes}분째)` : "";
    const what = proc ? `${proc.name}#${proc.pid} ${gb(proc.rssMb)}` : "큰 프로세스";
    const where = proc?.session ? ` · 세션 ${proc.session}` : "";
    return `프로세스 ${what}${more} / 기준 ${thresholds.processGb}G${lasted}${where}${also}`
      + " · 할 일: 그 세션이 필요한 일을 하는지 확인하고 아니면 kadan stop <역할>";
  }
  const most = snapshot.sessions.reduce(
    (best, group) => ((group.kinds?.[main] ?? 0) > (best?.kinds[main] ?? 0) ? group : best), null);
  const where = most ? ` · 가장 많은 세션 ${most.session} ${most.kinds[main]}개` : "";
  return `${sessions} · 그 아래 ${main} 프로세스 ${snapshot.kinds[main]}개 / 기준 ${thresholds[main]}개${where}${also}`
    + " · 할 일: 급하지 않음, 끝난 역할 세션을 kadan stop <역할>으로 정리";
}

// 세부 한 줄(원장의 경보 기록 text). PID·이름·RSS만 담는다.
export function alertText(snapshot, signals) {
  const sessions = snapshot.sessions.slice(0, TOP_SESSIONS).map((group) => {
    const big = group.big.map((proc) => `${proc.name}#${proc.pid} ${gb(proc.rssMb)}`).join(", ");
    return `${group.session} ${gb(group.rssMb)}(프로세스 ${group.count}개: ${big})`;
  });
  const leak = snapshot.leak ? ` · 24시간 넘게 남은 작은 프로세스 ${snapshot.leak}개` : "";
  return `메모리 ${gb(snapshot.rssMb)} · 카단 세션 ${sessionCount(snapshot)}개 · 그 아래 프로세스 ${snapshot.count}개`
    + ` · 넘은 기준: ${signals.map((signal) => SIGNAL_LABEL[signal]).join(", ")} · 상위 세션 ${sessions.join(" / ")}${leak}`;
}

// 경보 열기·닫기. 닫힐 때는 기준을 다시 넘지 않는 주기가 3번 이어져야 닫는다(자원 경보와 같은 깜빡임 방지).
// 못 읽은 주기(ok:false)는 경보를 유지하고 정상 연속을 0으로 끊는다. 수집하지 않은 순회는 이 함수를 부르지 않는다.
export function assessProcesses(previousState, result, thresholds, at = 0) {
  const previous = previousState?.processAlert ?? null;
  if (!result?.ok) {
    // 실제 수집 실패: 열린 경보는 유지하고 정상 연속은 끊는다(정상-실패-정상이 3으로 이어져 닫히지 않게).
    // PID 시계(bigSince)도 그대로 둔다 — 한 번 못 읽었다고 9분 된 시계를 처음부터 다시 재지 않는다.
    return { state: { processAlert: previous, normalCycles: 0, bigSince: previousState?.bigSince, countSince: previousState?.countSince }, alerts: previous ? [previous] : [] };
  }
  // PID별 첫 초과 시각. 수집마다 지금 기준 이상인 PID로 다시 만든다(사라지거나 내려간 PID는 버려 다시 넘으면 새로 잰다).
  const priorSince = previousState?.bigSince;
  const bigNow = result.bigAll ?? result.biggest.filter((proc) => proc.rssMb >= thresholds.processGb * 1024);
  const sustainMs = thresholds.processSustainMin * 60_000;
  // 재시작 뒤 첫 성공 수집(표 없음)에서만, 복원한 열린 경보에 process 신호가 있으면 ps가 주는 프로세스 나이로 시계를 채운다.
  // 재시작 전에 10분 넘게 넘은 PID는 반드시 10분 넘게 살아 있었다. 어리거나 나이를 못 읽은 PID는 지금부터 잰다.
  const restoreByAge = !priorSince && previous?.signals?.includes("process");
  const bigSince = {};
  for (const proc of bigNow) {
    const aged = restoreByAge && proc.ageSec != null && proc.ageSec * 1000 >= sustainMs;
    bigSince[proc.pid] = priorSince?.[proc.pid] ?? (aged ? at - sustainMs : at);
  }
  const sustainedProcs = bigNow.filter((proc) => at - bigSince[proc.pid] >= sustainMs)
    .map((proc) => ({ ...proc, minutes: Math.floor((at - bigSince[proc.pid]) / 60_000) }));
  const sustained = sustainedProcs.map((proc) => proc.pid);
  // 개수 기준: 대상 집합이 계속 바뀌므로 종류별로 '처음 넘은 시각' 하나만 둔다. 한 번이라도 내려가면 지운다.
  // 재시작 뒤 첫 성공 수집(표 없음)에서 복원한 열린 경보에 그 종류 신호가 있으면, 이미 10분 넘게 유지된 것이라 시계를 채운다.
  const priorCount = previousState?.countSince;
  const countSince = {};
  for (const kind of COUNT_KINDS) {
    if (result.kinds[kind] < thresholds[kind]) continue;
    const restored = !priorCount && previous?.signals?.includes(kind);
    countSince[kind] = priorCount?.[kind] ?? (restored ? at - sustainMs : at);
  }
  const sustainedKinds = COUNT_KINDS.filter((kind) => kind in countSince
    && (previous?.signals?.includes(kind) || at - countSince[kind] >= sustainMs));
  const signals = exceededSignals(result, thresholds, sustained, sustainedKinds);
  let alert = null, normalCycles = 0;
  if (signals.length) {
    alert = {
      id: "process:memory",
      kind: "프로세스",
      level: signals.includes("total") || signals.includes("process") ? "RED" : "AMBER",
      signals,
      headline: alertHeadline(result, signals, thresholds, sustainedProcs),
      text: alertText(result, signals),
      // 경보가 열린 시각(한 사고의 시작). 열려 있는 동안 등급·기준 집합이 바뀌어도 그대로이고, 닫혔다가 다시 열리면 새 시각이다.
      // 알림 중복 막기 키와 글 장부 id에 들어가 한 사고가 글 하나로 묶인다. 원장에 적혀 재시작 뒤에도 같은 값으로 복원된다.
      since: previous?.since ?? at,
    };
  } else if (previous) {
    normalCycles = (previousState?.normalCycles ?? 0) + 1;
    alert = normalCycles < 3 ? previous : null;
  }
  return { state: { processAlert: alert, normalCycles, bigSince, countSince }, alerts: alert ? [alert] : [] };
}

// 대시보드용 잠깐 재사용. 요청마다 ps를 부르지 않는다.
export function createProcessCache(collect, { ttlMs = 15_000, now = Date.now } = {}) {
  let at = -Infinity, value = null;
  return () => {
    if (now() - at >= ttlMs) {
      at = now();
      try { value = collect(); } catch (error) { value = { ok: false, reason: error.message }; }
    }
    return value;
  };
}
