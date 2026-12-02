import fs from "node:fs";
import os from "node:os";
import { readMachineMemory, readMemoryBreakdown } from "./machine-memory.mjs";
import { MEMORY_LEVELS, judgeMemory } from "./memory-verdict.mjs";

// 맥의 메모리 등급을 옛 화면·assessResources가 읽는 낱말로 옮긴다. 기준 숫자는 judgeMemory에만 있다.
const MEMORY_BY_LEVEL = {
  [MEMORY_LEVELS.ok]: "normal",
  [MEMORY_LEVELS.caution]: "warning",
  [MEMORY_LEVELS.critical]: "critical",
  [MEMORY_LEVELS.unknown]: "unknown",
};

function parseMeminfo(text) {
  const lines = text.split("\n");
  const values = {};
  for (const line of lines) {
    const match = line.match(/^([^:]+):\s+(\d+)\s+kB/);
    if (match) values[match[1]] = Number(match[2]);
  }
  return values;
}

export function collectResources(
  spawn,
  {
    platform = process.platform,
    readFile = fs.readFileSync,
    loadavg = os.loadavg,
    cpus = os.cpus,
    totalmem = os.totalmem,
  } = {}
) {
  let freePercent = null;
  let swapUsed = null;
  let memory = "unknown";
  let verdict = null;

  let load5 = null;
  let ncpu = null;

  if (platform === "darwin") {
    // 맥은 관문·기기 메모리 경보·`kadan memory`와 같은 판정을 쓴다(2026-12-02). 여유율(memory_pressure)은 더 읽지 않는다.
    // 외부 명령은 sysctl 한 번(판정)과 vm_stat 한 번(참고용 여유 메모리)이고 둘 다 2초 상한이다.
    const breakdown = readMemoryBreakdown(spawn, platform, totalmem());
    verdict = judgeMemory(readMachineMemory(spawn, platform), {
      freeBytes: breakdown?.freeBytes ?? null,
    });
    memory = MEMORY_BY_LEVEL[verdict.level];
    swapUsed = verdict.swapUsedMb;

    load5 = loadavg()[1];
    ncpu = cpus().length;
  } else if (platform === "linux") {
    try {
      const meminfoText = readFile("/proc/meminfo", "utf8");
      const mem = parseMeminfo(meminfoText);
      if (mem.MemTotal && mem.MemAvailable != null) {
        freePercent = Math.round((mem.MemAvailable / mem.MemTotal) * 100);
      }
      if (mem.SwapTotal != null && mem.SwapFree != null) {
        swapUsed = (mem.SwapTotal - mem.SwapFree) / 1024;
      }
      load5 = loadavg()[1];
      ncpu = cpus().length;
    } catch {
      // fail-closed: leave all null → memory "unknown"
    }
  }

  // 25%/15%는 2026-08-09 사망과 2026-08-11 오탐을 함께 검토한 옛 관문 값이다. 지금은 Linux(MemAvailable)만 쓴다.
  if (freePercent != null) {
    memory =
      freePercent <= 15
        ? "critical"
        : freePercent <= 25
          ? "warning"
          : "normal";
  }

  return {
    current: { memory, freePercent, swapUsed, load5, ncpu, ...(verdict ? { verdict } : {}) },
    ncpu,
  };
}
