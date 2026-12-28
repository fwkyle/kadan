import { test } from "node:test";
import assert from "node:assert/strict";
import { collectResources } from "../src/watch-resource.mjs";
import { MACHINE_MEMORY_KEYS } from "../src/machine-memory.mjs";
import { VM_STAT_FREE_BYTES, VM_STAT_TOTAL_BYTES, memorySpawn } from "./helpers/machine-memory-fixture.mjs";

test("linux는 /proc/meminfo로 메모리·스왑을 읽는다 — 비macOS는 전부 모름·AMBER였다(2026-09-05)(card-50)", () => {
  const meminfo = `
MemTotal:       16000000 kB
MemAvailable:    3200000 kB
SwapTotal:       2000000 kB
SwapFree:        1500000 kB
  `.trim();

  const result = collectResources(
    () => { throw new Error("spawn은 호출되면 안 된다"); },
    {
      platform: "linux",
      readFile: () => meminfo,
      loadavg: () => [1, 2.5, 3],
      cpus: () => Array.from({ length: 8 }),
    }
  );

  assert.equal(result.current.freePercent, 20);
  assert.equal(result.current.memory, "warning");
  assert.ok(Math.abs(result.current.swapUsed - 488.28) < 0.01);
  assert.equal(result.current.load5, 2.5);
  assert.equal(result.current.ncpu, 8);
  assert.equal(result.ncpu, 8);
});

test("미지원 OS는 여전히 모름이다 — 안 보던 자원이 22.5GB 스왑을 만들었다(2026-08-09)(card-50)", () => {
  const result = collectResources(
    () => { throw new Error("spawn은 호출되면 안 된다"); },
    {
      platform: "freebsd",
      readFile: () => { throw new Error("ENOENT"); },
      loadavg: () => [1, 2, 3],
      cpus: () => Array.from({ length: 4 }),
    }
  );

  assert.equal(result.current.memory, "unknown");
  assert.equal(result.current.freePercent, null);
  assert.equal(result.current.swapUsed, null);
  assert.equal(result.current.load5, null);
  assert.equal(result.current.ncpu, null);
});

test("linux인데 readFile throw도 모름이다(card-50)", () => {
  const result = collectResources(
    () => { throw new Error("spawn은 호출되면 안 된다"); },
    {
      platform: "linux",
      readFile: () => { throw new Error("ENOENT"); },
      loadavg: () => [1, 2, 3],
      cpus: () => Array.from({ length: 4 }),
    }
  );

  assert.equal(result.current.memory, "unknown");
  assert.equal(result.current.freePercent, null);
  assert.equal(result.current.swapUsed, null);
  assert.equal(result.current.load5, null);
  assert.equal(result.current.ncpu, null);
});

test("darwin은 관문과 같은 읽기(sysctl 여섯 키·vm_stat)만 쓰고 memory_pressure는 부르지 않는다(2026-12-02)", () => {
  const calls = [];
  const result = collectResources(memorySpawn({ calls }), {
    platform: "darwin",
    totalmem: () => VM_STAT_TOTAL_BYTES,
  });

  assert.equal(result.current.memory, "normal");
  assert.equal(result.current.verdict.level, "여유");
  assert.equal(result.current.freePercent, null, "맥은 여유율을 더 읽지 않는다");
  assert.equal(result.current.swapUsed, 256);
  assert.equal(result.current.verdict.freeBytes, VM_STAT_FREE_BYTES);
  // 외부 명령은 둘뿐이다: 판정용 sysctl 한 번, 참고용 vm_stat 한 번. loadavg/hw.ncpu도 sysctl로 읽지 않는다.
  assert.deepEqual(calls.map((c) => c.command).sort(), ["/usr/bin/vm_stat", "/usr/sbin/sysctl"]);
  assert.deepEqual(calls.find((c) => c.command === "/usr/sbin/sysctl").args, MACHINE_MEMORY_KEYS);
});
