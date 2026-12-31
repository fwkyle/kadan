import test from "node:test";
import assert from "node:assert/strict";
import Module from "node:module";
import { judgeMemory } from "../../src/memory-verdict.mjs";
import { collectResources } from "../../src/watch-resource.mjs";
import { loadGui } from "./helpers/fake-react.ts";

// 전체 현황의 '자원 사용' 칸(KDN-TODO-082). 넣는 값은 서버가 실제로 쓰는 함수(judgeMemory·collectResources)로 만든다.
const gui = loadGui({ resource: {}, navigation: {} });
(Module as unknown as { _extensions: Record<string, () => void> })._extensions[".css"] = () => {};
const { resourceFacts } = gui.source("pages/Status.tsx");

const GB = 2 ** 30;
const mac = (sample: object | null, freeBytes: number | null, load5: number | null = 7.614, ncpu: number | null = 10) =>
  resourceFacts({ current: { memory: "", freePercent: null, swapUsed: null, load5, verdict: judgeMemory(sample, { freeBytes }) }, ncpu });

test("맥: 판정·압축 공간·압박 단계·여유 메모리·스왑·CPU 여섯 칸을 서버가 서식한 글 그대로 보인다", () => {
  assert.deepEqual(mac({ known: true, segmentPct: 65.29, pagePct: 30.01, pressure: 1, swapUsedMb: 2048 }, 5.5 * GB), [
    ["메모리 판정", "여유"], ["압축 공간", "65.2%"], ["압박 단계", "정상"],
    ["여유 메모리", "5.5GB"], ["스왑 사용량(참고)", "2.0GB"], ["CPU 5분 부하", "7.61 / 10"],
  ]);
  const levels = [[79.99, 1], [80, 1], [50, 4], [90, 2]].map(([segmentPct, pressure]) =>
    mac({ known: true, segmentPct, pagePct: 10, pressure, swapUsedMb: 0 }, GB).slice(0, 3).map((fact: string[]) => fact[1]));
  assert.deepEqual(levels, [["여유", "79.9%", "정상"], ["주의", "80.0%", "정상"], ["주의", "50.0%", "위급"], ["위급", "90.0%", "경고"]]);
});

test("맥: 한쪽만 읽히면 압축 공간에 '이상(한 축만 읽힘)'을 붙이고, 아무것도 못 읽으면 칸은 그대로 두고 모름으로 적는다", () => {
  for (const half of [{ segmentPct: 82.46, pagePct: null }, { segmentPct: null, pagePct: 82.46 }])
    assert.deepEqual(mac({ known: false, ...half, pressure: 2, swapUsedMb: null }, null), [
      ["메모리 판정", "모름"], ["압축 공간", "82.4% 이상(한 축만 읽힘)"], ["압박 단계", "경고"],
      ["여유 메모리", "모름"], ["스왑 사용량(참고)", "모름"], ["CPU 5분 부하", "7.61 / 10"],
    ]);
  assert.deepEqual(mac({ known: false, segmentPct: 91, pagePct: null, pressure: 1, swapUsedMb: 0 }, GB).slice(0, 2),
    [["메모리 판정", "위급"], ["압축 공간", "91.0% 이상(한 축만 읽힘)"]]);
  assert.deepEqual(mac(null, null, null, null), [
    ["메모리 판정", "모름"], ["압축 공간", "모름"], ["압박 단계", "모름"],
    ["여유 메모리", "모름"], ["스왑 사용량(참고)", "모름"], ["CPU 5분 부하", "모름"],
  ]);
});

test("리눅스: 판정 없이 메모리 여유·스왑 사용·CPU 세 칸이고, 못 읽은 값은 모름이다", () => {
  const linux = (readFile: () => string) => resourceFacts(collectResources(null, { platform: "linux", readFile,
    loadavg: () => [1, 3.1, 5], cpus: () => Array(8).fill({}) }));
  const meminfo = "MemTotal: 1000 kB\nMemAvailable: 420 kB\nSwapTotal: 4096 kB\nSwapFree: 2560 kB\n";
  assert.deepEqual(linux(() => meminfo), [["메모리 여유", "42%"], ["스왑 사용", "1.5 MB"], ["CPU 5분 부하", "3.10 / 8"]]);
  assert.deepEqual(linux(() => { throw new Error("읽지 못함"); }),
    [["메모리 여유", "모름"], ["스왑 사용", "모름"], ["CPU 5분 부하", "모름"]]);
  // 0은 읽은 값이다. 모름으로 바꾸지 않는다.
  assert.deepEqual(resourceFacts({ current: { memory: "critical", freePercent: 0, swapUsed: 0, load5: 0 }, ncpu: null }),
    [["메모리 여유", "0%"], ["스왑 사용", "0.0 MB"], ["CPU 5분 부하", "0.00 / 모름"]]);
});
