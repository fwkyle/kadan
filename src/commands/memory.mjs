// `kadan memory`: 맥 메모리 판정을 한 줄로 보인다(읽기 전용). 사람·AI가 메모리 여유를 말할 때 쓰는 유일한 창구다.
// 왜: 2026-12-02 한 AI가 `sysctl vm.swapusage`의 free 1.5GB를 메모리 여유로 읽어, 실제 여유 5.24GB를 1.5GB라고 보고했다.
// 판정은 limit 관문·기기 메모리 경보·대시보드와 같은 judgeMemory다. 외부 명령은 sysctl 한 번과 vm_stat 한 번이다.
import {readMachineMemory, readMemoryBreakdown} from '../machine-memory.mjs';
import {memoryCheckEnabled} from '../memory-check.mjs';
import {MACHINE_MEMORY_LIMITS, MEMORY_START_MAX_PCT, MEMORY_STOP_PCT, judgeMemory,
  shownGigabytes} from '../memory-verdict.mjs';

export const MEMORY_USAGE = '사용: kadan memory [--json]. 맥 메모리 판정(여유·주의·위급·모름)과 근거를 한 줄로 보인다'
  + '(읽기 전용. 종료 코드는 판정 결과와 무관하게 0이고, 모르는 인자·옵션 같은 사용법 오류만 2다). '
  + '판정 근거는 압축 메모리 공간(세그먼트·보관 페이지 중 큰 비율)과 압박 단계이고, limit 관문·기기 메모리 경보·대시보드와 같은 기준이다: '
  + `${MEMORY_START_MAX_PCT}% 이상 또는 압박 위급이면 주의(새 무거운 작업이 시작되지 않는다), ${MACHINE_MEMORY_LIMITS.critical}% 이상이면 위급. `
  + '퍼센트는 소수 첫째 자리에서 내려 보인다(문턱을 넘지 않은 값이 넘은 것처럼 보이지 않게). '
  + '여유 메모리(물리 메모리 − 앱·와이어드·압축됨)와 스왑 사용량은 참고 숫자이고 판정에 쓰지 않는다. 맥이 아니면 모름이다.';
const KNOWN_FLAGS = new Set(['json', 'help']);

// read·breakdown·now는 시험이 측정과 시계를 넣는 자리다. checkOn은 limit 메모리 확인이 켜져 있는가(꺼져 있어도 판정은 잰다).
// 숫자 칸은 한 줄과 같은 서식 함수의 값이다(judgeMemory의 shown). 여기서 따로 반올림하지 않는다.
export function memoryReport({platform = process.platform, read = () => readMachineMemory(undefined, platform),
  breakdown = () => readMemoryBreakdown(undefined, platform), now = () => new Date(), checkOn = true} = {}) {
  const parts = breakdown();
  const verdict = judgeMemory(read(), {freeBytes: parts?.freeBytes ?? null, platform});
  const line = verdict.line + (checkOn ? '' : ' (limit 메모리 확인 꺼짐)');
  return {
    level: verdict.level,
    compressorPct: verdict.shown.compressorPct,
    segmentPct: verdict.shown.segmentPct, pagePct: verdict.shown.pagePct,
    pressure: verdict.pressure, pressureName: verdict.pressureName,
    freeGb: verdict.shown.freeGb, usedGb: shownGigabytes(parts?.usedBytes), totalGb: shownGigabytes(parts?.totalBytes),
    swapUsedGb: verdict.shown.swapUsedGb,
    startOk: verdict.startOk,
    limits: {start: MEMORY_START_MAX_PCT, stop: MEMORY_STOP_PCT, alarm: MACHINE_MEMORY_LIMITS.critical,
      imminent: MACHINE_MEMORY_LIMITS.imminent},
    platform, checkedAt: now().toISOString(), line,
  };
}

export function memoryCommand(argv, flags, {home, env = process.env, report = memoryReport} = {}) {
  if (flags.help) return MEMORY_USAGE;
  // 모르는 옵션(--jsno 같은 오타)과 위치 인자는 조용히 넘기지 않는다. 판정을 내지 않고 사용법 오류(종료 2)로 끝낸다.
  const unknown = Object.keys(flags).find(name => !KNOWN_FLAGS.has(name));
  if (unknown || argv.length) {
    const error = new Error(unknown ? `알 수 없는 옵션: --${unknown}. ${MEMORY_USAGE}` : MEMORY_USAGE);
    error.exitCode = 2;
    throw error;
  }
  const result = report({checkOn: memoryCheckEnabled(home, env)});
  return flags.json ? JSON.stringify(result, null, 2) : result.line;
}
