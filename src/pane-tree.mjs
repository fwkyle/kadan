// Why: "이 명령이 끄려는 세션 안에서 돌고 있는가"를 환경변수(KADAN_ROLE)가 아니라 실제 프로세스 조상으로 판단한다.
// 환경변수는 앞에 붙여 바꿀 수 있고 분리된 프로세스도 물려받아, 자기 세션인데 아니라고 하거나 남의 세션인데 자기라고 할 수 있다.
// 끄기(self-stop.mjs)·다시 띄우기(restart.mjs)·교대(handover.mjs)가 같이 쓴다. 이 파일은 node 내장만 부른다
// (self-stop.mjs를 restart.mjs가 부르면 role-stop → commands/restart → restart로 돌아와 아직 준비되지 않은 값을 읽는다).
// 비용: 부를 때마다 `ps` 한 번. 원장·카드를 읽지 않는다.
import { spawnSync } from "node:child_process";

const MAX_DEPTH = 64;
const PS_TIMEOUT_MS = 2000;

// pid → {ppid, pgid}. 읽지 못하거나(실패·시간 초과·해석 불가) 한 줄도 해석하지 못하면 null(= 모름).
export function readProcessTable({ spawnFn = spawnSync, timeout = PS_TIMEOUT_MS } = {}) {
  try {
    const result = spawnFn("ps", ["-axo", "pid=,ppid=,pgid="], { encoding: "utf8", timeout });
    if (result.error || result.status !== 0) return null;
    const table = new Map();
    for (const line of String(result.stdout ?? "").split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
      if (m) table.set(Number(m[1]), { ppid: Number(m[2]), pgid: Number(m[3]) });
    }
    return table.size > 0 ? table : null;
  } catch { return null; }
}

// pid의 부모 사슬(pid 자신은 뺀다). 1(launchd)·표에 없는 곳·고리에서 멈춘다.
export function ancestorsOf(pid, table) {
  const chain = [];
  const seen = new Set([Number(pid)]);
  let current = Number(pid);
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const row = table?.get(current);
    if (!row || row.ppid <= 0 || seen.has(row.ppid)) break;
    chain.push(row.ppid);
    if (row.ppid === 1) break;
    seen.add(row.ppid);
    current = row.ppid;
  }
  return chain;
}

// 이 프로세스가 끄려는 세션의 pane 프로세스(또는 그 자손)인가. pane PID가 숫자가 아니거나 1 이하면(모든 프로세스가 1의 자손) 아니다.
// 표를 못 읽으면 판정하지 못하므로 false다(앞쪽은 예전 길로 간다. 넘겨받은 쪽은 표 없음을 따로 거절한다).
export function isInPaneTree(panePid, { table = readProcessTable(), pid = process.pid } = {}) {
  const pane = Number(panePid);
  if (!Number.isInteger(pane) || pane <= 1 || !table) return false;
  return pid === pane || ancestorsOf(pid, table).includes(pane);
}
