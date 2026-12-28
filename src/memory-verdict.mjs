// 맥 메모리 판정 하나. limit 관문(memory-check.mjs)·기기 메모리 경보(watch-machine-memory.mjs)·대시보드(watch-resource.mjs)·
// `kadan memory`가 모두 이 함수의 값을 쓴다. 읽기·알림·원장 모듈을 끌고 오지 않는 순수 계산이다.
// 왜: 2026-12-02 한 AI가 스왑의 free 1.5GB를 메모리 여유로 읽었고, 카단 안에도 기준이 세 벌(75/85, 90/97, 여유율 25/15)이었다.
// 문턱 숫자는 여기 한 곳에만 둔다. 실측으로 정한 값이 아니라 시작값이며, 등급은 이 숫자에서만 나온다(새 숫자 없음).

// limit 시작 관문: 압축 공간이 이 값 이상이거나 압박 단계가 위급이면 시작하지 않는다.
// 2026-12-16 [kyle] 75→80: 75%는 실제 사고 3건(모두 75% 미만 출발)을 막지 못하고 평소 표본 절반을 막았다.
export const MEMORY_START_MAX_PCT = 80;
// limit 실행 중 보호: (가) 압축 공간이 MEMORY_STOP_PCT 이상, (나) 압박 위급이면서 MEMORY_STOP_CRITICAL_PCT 이상.
// (나)는 시작 문턱을 80으로 올릴 때 75에 그대로 두려고 따로 뺐다(2026-12-16).
export const MEMORY_STOP_PCT = 85;
export const MEMORY_STOP_CRITICAL_PCT = 75;
export const MEMORY_PRESSURE_CRITICAL = 4;
// 기기 메모리 경보. XNU vm_compressor.c의 공간 부족선은 약 98%. 90/97/80은 실측으로 최적화한 값이 아니다.
// 공개 근거: apple-oss-distributions/xnu f6217f8, vm_compressor.c:903,918.
export const MACHINE_MEMORY_LIMITS = Object.freeze({critical: 90, imminent: 97, recovery: 80});

export const MEMORY_LEVELS = Object.freeze({ok: '여유', caution: '주의', critical: '위급', unknown: '모름'});
const PRESSURE_NAME = {1: '정상', 2: '경고', 4: '위급'};
export const pressureName = pressure => PRESSURE_NAME[pressure] ?? '모름';

// 보이는 숫자의 서식은 여기 하나다. 한 줄·`--json`·대시보드·limit status가 모두 이 값을 쓴다(따로 반올림하지 않는다).
// 퍼센트는 소수 첫째 자리에서 내린다: 79.99%가 "80.0%"로 보이면 문턱을 넘지 않은 값이 넘은 것처럼 읽힌다.
// 그래서 보이는 값은 실제 값을 넘지 않고, 보이는 값이 문턱 이상이면 실제 값도 문턱 이상이다.
export function shownPercent(value) {
  if (!Number.isFinite(value)) return null;
  const tenths = Math.floor(value * 10);
  return (tenths / 10 > value ? tenths - 1 : tenths) / 10;
}
// GB(여유 메모리·사용·전체·스왑 사용)는 가까운 값으로 반올림한다: 문턱과 견주지 않는 참고 숫자라
// 넘어 보일 문턱이 없고, 내리면 사용 + 여유가 전체와 0.1 어긋나 보인다(30.39 + 5.61 = 36.0).
export const shownGigabytes = bytes => Number.isFinite(bytes) ? Math.round(bytes / 2 ** 30 * 10) / 10 : null;
const text = (shown, unit) => shown === null ? '모름' : `${shown.toFixed(1)}${unit}`;
export const percentText = value => text(shownPercent(value), '%');
export const gigabytesText = bytes => text(shownGigabytes(bytes), 'GB');

// 판정 근거 한 구절. percent는 숫자를 글로 바꾸는 함수다: 관문 로그(describeMemory)만 옛 반올림을 넘긴다.
export function memoryEvidence(sample, percent = percentText) {
  const used = Math.max(sample.segmentPct, sample.pagePct);
  return `압축 공간 ${percent(used)}(세그먼트 ${percent(sample.segmentPct)}·보관 페이지 ${percent(sample.pagePct)})`
    + `·압박 ${pressureName(sample.pressure)}`;
}

// 등급을 정한 규칙과 사람이 읽는 한 줄의 앞부분.
function describe(sample, {level, compressorPct, readMaxPct, alarmStage, platform}) {
  if (level === MEMORY_LEVELS.unknown) {
    if (sample?.reason === 'platform') return `맥이 아니라 재지 않는다${platform ? `(${platform})` : ''}`;
    const seen = readMaxPct === null ? sample?.reason ?? 'read'
      : `${Number.isFinite(sample.segmentPct) ? '세그먼트' : '보관 페이지'} ${percentText(readMaxPct)}만 읽힘`;
    return `압축 공간을 읽지 못했다(${seen}). 무거운 작업은 시작되지 않는다`;
  }
  const evidence = compressorPct === null
    ? `${Number.isFinite(sample.segmentPct) ? '세그먼트' : '보관 페이지'} ${percentText(readMaxPct)}(다른 축 못 읽음)`
      + `·압박 ${pressureName(sample.pressure)}`
    : memoryEvidence(sample);
  if (level === MEMORY_LEVELS.critical) {
    const stage = alarmStage === 2 ? `고갈 임박(${MACHINE_MEMORY_LIMITS.imminent}% 이상)`
      : `kyle 경보 구간(${MACHINE_MEMORY_LIMITS.critical}% 이상)`;
    return `${evidence}. ${stage}, 앱을 닫아야 한다`;
  }
  if (level === MEMORY_LEVELS.caution) {
    const why = compressorPct >= MEMORY_START_MAX_PCT ? `${MEMORY_START_MAX_PCT}% 이상` : '압박 위급';
    return `${evidence}. 새 무거운 작업은 시작되지 않는다(${why})`;
  }
  return evidence;
}

// sample은 readMachineMemory()의 측정 1회(null·못 읽음도 받는다). extra는 참고 숫자와 표시용 값이다:
// freeBytes(여유 메모리, readMemoryBreakdown. 넘기지 않으면 한 줄에서 빼고, null이면 모름), platform(맥이 아닐 때 한 줄에 적을 이름).
// 등급(위에서부터 처음 맞는 것): 위급 = 읽힌 축 중 큰 값 90% 이상 / 모름 = 두 축을 다 읽지 못함 /
// 주의 = 80% 이상 또는 압박 위급 / 여유 = 그 밖. 그래서 startOk === (level === '여유'), alarmStage >= 1 ⇔ level === '위급'이다.
// startOk·running·alarmStage는 관문과 경보가 쓰던 판정 그대로다(85%·연속 2번·회복 80%는 등급이 아니라 그쪽 상태다).
// compressorPct·readMaxPct 등은 판정에 쓴 원래 값이고, shown은 사람·AI에게 보이는 값이다(서식은 위 함수 하나).
export function judgeMemory(sample, {freeBytes, platform = null} = {}) {
  const read = [sample?.segmentPct, sample?.pagePct].filter(Number.isFinite);
  const readMaxPct = read.length ? Math.max(...read) : null;
  // 두 축을 다 읽어야 압축 공간을 읽은 것이다. known인데 한 축이 빈 표본(readMachineMemory는 만들지 않는다)도
  // 못 읽음으로 본다: 예전 관문은 그 표본에서 예외가 나 못 읽음으로 막았다.
  const compressorPct = sample?.known === true && read.length === 2 ? readMaxPct : null;
  const pressure = sample?.pressure ?? null;
  const critical = pressure === MEMORY_PRESSURE_CRITICAL;
  const startOk = compressorPct !== null && compressorPct < MEMORY_START_MAX_PCT && !critical;
  const running = {read: compressorPct !== null, over: compressorPct !== null && compressorPct >= MEMORY_STOP_PCT,
    critical: compressorPct !== null && critical && compressorPct >= MEMORY_STOP_CRITICAL_PCT};
  const alarmStage = readMaxPct === null ? 0 : readMaxPct >= MACHINE_MEMORY_LIMITS.imminent ? 2
    : readMaxPct >= MACHINE_MEMORY_LIMITS.critical ? 1 : 0;
  const level = alarmStage >= 1 ? MEMORY_LEVELS.critical : compressorPct === null ? MEMORY_LEVELS.unknown
    : startOk ? MEMORY_LEVELS.ok : MEMORY_LEVELS.caution;
  const swapUsedMb = Number.isFinite(sample?.swapUsedMb) ? sample.swapUsedMb : null;
  const free = Number.isFinite(freeBytes) ? freeBytes : null;
  const why = describe(sample, {level, compressorPct, readMaxPct, alarmStage, platform});
  // 참고 숫자는 판정에 쓰지 않는다. 스왑은 used만 보이고 free는 어디에도 쓰지 않는다.
  const swapBytes = swapUsedMb === null ? null : swapUsedMb * 2 ** 20;
  const noted = [...(freeBytes === undefined ? [] : [`여유 메모리 ${gigabytesText(free)}`]),
    `스왑 사용 ${gigabytesText(swapBytes)}`];
  const notes = free === null && swapUsedMb === null ? '' : ` | 참고: ${noted.join('·')}`;
  // 대시보드 "압축 공간" 칸: 한 축만 읽힌 값은 실제 압축 공간의 하한이라 "이상"을 붙인다(읽힌 값의 내림 그대로).
  const space = compressorPct !== null ? percentText(compressorPct)
    : readMaxPct !== null ? `${percentText(readMaxPct)} 이상(한 축만 읽힘)` : '모름';
  const shown = {compressorPct: shownPercent(compressorPct), segmentPct: shownPercent(sample?.segmentPct),
    pagePct: shownPercent(sample?.pagePct), readMaxPct: shownPercent(readMaxPct), freeGb: shownGigabytes(free),
    swapUsedGb: shownGigabytes(swapBytes), space, free: gigabytesText(free), swapUsed: gigabytesText(swapBytes)};
  return {level, compressorPct, readMaxPct, segmentPct: sample?.segmentPct ?? null, pagePct: sample?.pagePct ?? null,
    pressure, pressureName: pressureName(pressure), swapUsedMb, freeBytes: free, startOk, running, alarmStage, why,
    shown, line: `맥 메모리 판정: ${level} — ${why}${notes}`};
}
