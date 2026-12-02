// 맥 메모리 판정을 함수 하나로 모으기 전에 지금 동작을 격자로 고정한다(2026-12-02).
// 기대값은 구현을 부르지 않고 이 파일 안의 산수로만 만든다: 관문 75·85·압박 위급(4), 경보 90·97.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {NO_STOP_STREAK, judgeRunning, judgeStart, nextStopStreak, stopReason} from '../src/memory-check.mjs';
import {parseMachineMemory, parseMemoryBreakdown, readMachineMemory, readMemoryBreakdown,
  unknownMachineMemory} from '../src/machine-memory.mjs';
import {assessMachineMemory} from '../src/watch-machine-memory.mjs';
import {judgeMemory} from '../src/memory-verdict.mjs';
import {collectResources} from '../src/watch-resource.mjs';
import {assessResources} from '../src/watch.mjs';
import {memoryCommand, memoryReport} from '../src/commands/memory.mjs';
import {VM_STAT_FREE_BYTES, VM_STAT_TOTAL_BYTES, memorySpawn, sysctlText,
  vmStatText} from './helpers/machine-memory-fixture.mjs';

const PCTS = [0, 40, 60, 74.9, 75, 75.1, 80, 84.9, 85, 85.1, 89.9, 90, 96.9, 97, 100, null];
const PRESSURES = [1, 2, 4, null];
const sampleOf = (segmentPct, pagePct, pressure = 1) => ({
  known: segmentPct !== null && pagePct !== null, segmentPct, pagePct, pressure, swapUsedMb: 1024, recoveryAllowed: true,
});
const GRID = PCTS.flatMap(segmentPct => PCTS.flatMap(pagePct =>
  PRESSURES.map(pressure => sampleOf(segmentPct, pagePct, pressure))));

// 구현과 따로 적은 기대값. 두 축을 다 읽어야 관문의 "읽음"이고, 경보는 읽힌 축만으로도 센다.
function expected({segmentPct, pagePct, pressure}) {
  const read = [segmentPct, pagePct].filter(value => value !== null);
  const readMax = read.length ? Math.max(...read) : null;
  const used = read.length === 2 ? readMax : null;
  return {
    startOk: used !== null && used < 75 && pressure !== 4,
    running: {read: used !== null, over: used !== null && used >= 85,
      critical: used !== null && pressure === 4 && used >= 75},
    alarmStage: readMax === null ? 0 : readMax >= 97 ? 2 : readMax >= 90 ? 1 : 0,
  };
}
const label = sample => `세그먼트 ${sample.segmentPct}·보관 페이지 ${sample.pagePct}·압박 ${sample.pressure}`;
const flags = ({read, over, critical}) => ({read, over, critical});

test('기준 고정: 시작 관문은 격자 전체에서 두 축 읽음·75% 미만·압박 위급 아님일 때만 연다', () => {
  assert.equal(GRID.length, PCTS.length ** 2 * PRESSURES.length);
  for (const sample of GRID) assert.equal(judgeStart(sample).ok, expected(sample).startOk, label(sample));
});

test('기준 고정: 실행 중 끊기의 두 기준은 격자 전체에서 85% 이상과 압박 위급·75% 이상이다', () => {
  for (const sample of GRID) assert.deepEqual(flags(judgeRunning(sample)), expected(sample).running, label(sample));
});

test('기준 고정: 기기 메모리 경보의 첫 관측 단계는 격자 전체에서 읽힌 축의 90%·97%다', () => {
  for (const sample of GRID) {
    const stage = assessMachineMemory({}, sample, 1000).alert?.stage ?? 0;
    assert.equal(stage, expected(sample).alarmStage, label(sample));
  }
});

test('기준 고정: 측정 실패·맥 아님·null 표본은 관문을 막고 끊지 않고 울리지 않는다', () => {
  for (const sample of [unknownMachineMemory('read'), unknownMachineMemory('platform'), unknownMachineMemory('timeout')]) {
    assert.deepEqual(judgeStart(sample), {ok: false, line: '못 읽음'});
    assert.deepEqual(judgeRunning(sample), {read: false, over: false, critical: false, line: '못 읽음'});
    assert.equal(assessMachineMemory({}, sample, 1000).alert, undefined);
  }
  assert.deepEqual(judgeStart(null), {ok: false, line: '못 읽음'});
  assert.deepEqual(judgeRunning(null), {read: false, over: false, critical: false, line: '못 읽음'});
});

// ── 아래부터는 판정을 judgeMemory 하나로 모은 뒤의 시험이다(2026-12-02). 위 네 시험은 리팩터링 전에 통과시킨 기준이다. ──

test('judgeMemory: 격자 전체에서 관문·끊기·경보 판정이 기준과 같고 두 불변식이 성립한다', () => {
  for (const sample of GRID) {
    const verdict = judgeMemory(sample), want = expected(sample);
    assert.equal(verdict.startOk, want.startOk, label(sample));
    assert.deepEqual(verdict.running, want.running, label(sample));
    assert.equal(verdict.alarmStage, want.alarmStage, label(sample));
    // 불변식 1: 관문이 막는 순간에 "여유"가 나오지 않는다. 불변식 2: 경보가 울리는 값은 늘 "위급"이다.
    assert.equal(verdict.startOk, verdict.level === '여유', label(sample));
    assert.equal(verdict.alarmStage >= 1, verdict.level === '위급', label(sample));
    assert.ok(['여유', '주의', '위급', '모름'].includes(verdict.level), label(sample));
    assert.match(verdict.line, new RegExp(`^맥 메모리 판정: ${verdict.level} — `));
  }
});

// 0단계 계획 4절의 기대 결과 표 15행. [이름, 표본, 등급, A 시작 관문, B 2번 연속이면 끊김, C 경보 단계, F 옛 벽 판정색].
// 여유율은 맥에서 더 읽지 않으므로 S14·S15는 S1과 같은 표본이다(옛 기준에서만 달랐던 행).
const partial = (segmentPct, extra = {}) => ({...sampleOf(segmentPct, null), ...extra});
const TABLE = [
  ['S1 40%·정상', sampleOf(40, 10, 1), '여유', true, false, 0, 'GREEN'],
  ['S2 60.6%·경고(2026-12-02 이 맥)', sampleOf(60.6, 27.1, 2), '여유', true, false, 0, 'GREEN'],
  ['S3 74.9%·정상', sampleOf(74.9, 10, 1), '여유', true, false, 0, 'GREEN'],
  ['S4 75.0%·정상', sampleOf(75, 10, 1), '주의', false, false, 0, 'AMBER'],
  ['S5 85.0%·정상', sampleOf(85, 10, 1), '주의', false, true, 0, 'AMBER'],
  ['S6 60%·위급', sampleOf(60, 10, 4), '주의', false, false, 0, 'AMBER'],
  ['S7 80%·위급', sampleOf(80, 10, 4), '주의', false, true, 0, 'AMBER'],
  ['S8 80%·압박 모름', sampleOf(80, 10, null), '주의', false, false, 0, 'AMBER'],
  ['S9 90%·경고', sampleOf(90, 10, 2), '위급', false, true, 1, 'RED'],
  ['S10 97%·위급', sampleOf(97, 10, 4), '위급', false, true, 2, 'RED'],
  ['S11 세그먼트 97%·보관 페이지 못 읽음', partial(97), '위급', false, false, 2, 'RED'],
  ['S12 전부 못 읽음', unknownMachineMemory('read'), '모름', false, false, 0, 'AMBER'],
  ['S13 세그먼트 70%·마지막 줄 잘림', partial(70, {recoveryAllowed: false}), '모름', false, false, 0, 'AMBER'],
  ['S14 40%·정상(옛 여유율 20%)', sampleOf(40, 10, 1), '여유', true, false, 0, 'GREEN'],
  ['S15 40%·정상(옛 여유율 12%)', sampleOf(40, 10, 1), '여유', true, false, 0, 'GREEN'],
];
const MEMORY_WORD = {여유: 'normal', 주의: 'warning', 위급: 'critical', 모름: 'unknown'};

test('기대 결과 표 15행: 새 등급과 limit 시작 관문·실행 중 끊기·기기 메모리 경보가 표와 같다', () => {
  assert.equal(TABLE.length, 15);
  for (const [name, sample, level, startOk, stops, stage, color] of TABLE) {
    assert.equal(judgeMemory(sample).level, level, name);
    assert.equal(judgeStart(sample).ok, startOk, `${name}: 시작 관문`);
    const twice = nextStopStreak(nextStopStreak(NO_STOP_STREAK, judgeRunning(sample)), judgeRunning(sample));
    assert.equal(stopReason(twice) !== null, stops, `${name}: 실행 중 끊기`);
    const alarm = assessMachineMemory({}, sample, 1000);
    assert.equal(alarm.alert?.stage ?? 0, stage, `${name}: 기기 메모리 경보`);
    // 옛 벽의 판정색은 등급을 옮긴 낱말을 assessResources(고치지 않은 함수)에 넣은 값이다.
    const judged = assessResources(null, {memory: MEMORY_WORD[level], swapUsed: 0, load5: 0}, 12).alerts[0];
    assert.equal(judged?.level ?? 'GREEN', color, `${name}: 옛 벽 판정`);
  }
  // S13: 열린 사고에서 잘린 출력은 회복으로 세지 않는다(지금 동작 그대로).
  const open = assessMachineMemory({}, sampleOf(90, 10), 0).state;
  assert.equal(assessMachineMemory(open, partial(70, {recoveryAllowed: false}), 1000).state.normalCycles, 0);
});

test('한 줄: 판정 근거와 참고 숫자를 나누고, 스왑은 used만 보이며 free·여유율은 어디에도 없다', () => {
  const now = parseMachineMemory(sysctlText({segments: 606, pages: 271, pressure: 2, swapUsedM: 16969.88}));
  assert.equal(judgeMemory(now, {freeBytes: VM_STAT_FREE_BYTES}).line,
    '맥 메모리 판정: 여유 — 압축 공간 60.6%(세그먼트 60.6%·보관 페이지 27.1%)·압박 경고 | 참고: 여유 메모리 5.6GB·스왑 사용 16.6GB');
  assert.equal(judgeMemory(sampleOf(80, 41, 1), {freeBytes: 3.1 * 2 ** 30}).line,
    '맥 메모리 판정: 주의 — 압축 공간 80.0%(세그먼트 80.0%·보관 페이지 41.0%)·압박 정상. 새 무거운 작업은 시작되지 않는다(75% 이상)'
    + ' | 참고: 여유 메모리 3.1GB·스왑 사용 1.0GB');
  assert.match(judgeMemory(sampleOf(60, 10, 4)).line, /압박 위급\. 새 무거운 작업은 시작되지 않는다\(압박 위급\) \| 참고: 스왑 사용 1\.0GB$/);
  assert.match(judgeMemory(sampleOf(92, 55, 4)).line, /^맥 메모리 판정: 위급 — 압축 공간 92\.0%.*압박 위급\. kyle 경보 구간\(90% 이상\), 앱을 닫아야 한다/);
  assert.match(judgeMemory(sampleOf(97, 55, 4)).line, /고갈 임박\(97% 이상\), 앱을 닫아야 한다/);
  assert.match(judgeMemory(partial(97)).line, /^맥 메모리 판정: 위급 — 세그먼트 97\.0%\(다른 축 못 읽음\)·압박 정상\. 고갈 임박/);
  assert.equal(judgeMemory(unknownMachineMemory('read')).line,
    '맥 메모리 판정: 모름 — 압축 공간을 읽지 못했다(read). 무거운 작업은 시작되지 않는다');
  assert.equal(judgeMemory(null).line, '맥 메모리 판정: 모름 — 압축 공간을 읽지 못했다(read). 무거운 작업은 시작되지 않는다');
  assert.match(judgeMemory(partial(70)).line, /모름 — 압축 공간을 읽지 못했다\(세그먼트 70\.0%만 읽힘\)/);
  assert.equal(judgeMemory(unknownMachineMemory('platform'), {platform: 'linux'}).line,
    '맥 메모리 판정: 모름 — 맥이 아니라 재지 않는다(linux)');
  // 여유 메모리를 재려다 실패한 것(null)은 모름으로 보이고, 재지 않은 것(넘기지 않음)은 한 줄에서 뺀다.
  assert.match(judgeMemory(now, {freeBytes: null}).line, /참고: 여유 메모리 모름·스왑 사용 16\.6GB$/);
  assert.match(judgeMemory(now).line, /\| 참고: 스왑 사용 16\.6GB$/);
  // 가짜 sysctl의 스왑 free는 1536.94M(1.5GB)이다. 2026-12-02 사고의 그 숫자가 어떤 줄에도 나오면 안 된다.
  for (const sample of [now, ...GRID.slice(0, 40)]) {
    const line = judgeMemory(sample, {freeBytes: VM_STAT_FREE_BYTES}).line;
    assert.doesNotMatch(line, /free|여유율|1\.5GB|1536/, line);
  }
});

test('여유 메모리: vm_stat 한 번으로 물리 − (앱 + 와이어드 + 압축됨)을 계산하고 한 항이라도 없으면 모름이다', () => {
  // 2026-12-02 15:36 실측: 사용 1,991,419쪽(30.39GiB), 여유 367,877쪽(5.61GiB).
  const parts = parseMemoryBreakdown(vmStatText(), VM_STAT_TOTAL_BYTES);
  assert.deepEqual(parts, {totalBytes: VM_STAT_TOTAL_BYTES, usedBytes: 1991419 * 16384, freeBytes: VM_STAT_FREE_BYTES});
  assert.equal((parts.freeBytes / 2 ** 30).toFixed(2), '5.61');
  // 압축됨은 "occupied by compressor"다. "stored in compressor"(압축 전 크기)를 쓰면 사용이 물리 메모리를 넘는다.
  const renamed = vmStatText().replace('Pages occupied by compressor', 'Pages occupied by x');
  assert.equal(parseMemoryBreakdown(renamed, VM_STAT_TOTAL_BYTES), null);
  assert.equal(parseMemoryBreakdown(vmStatText().replace(/^Pages wired down:.*\n/m, ''), VM_STAT_TOTAL_BYTES), null);
  assert.equal(parseMemoryBreakdown(vmStatText().replace('page size of 16384 bytes', ''), VM_STAT_TOTAL_BYTES), null);
  assert.equal(parseMemoryBreakdown(vmStatText({compressed: 3998246}), VM_STAT_TOTAL_BYTES), null,
    '사용이 물리 메모리를 넘으면 모름');
  assert.equal(parseMemoryBreakdown('', VM_STAT_TOTAL_BYTES), null);
  assert.equal(parseMemoryBreakdown(vmStatText(), NaN), null);

  const calls = [];
  const read = readMemoryBreakdown((command, args, options) => {
    calls.push({command, args, options});
    return {status: 0, stdout: vmStatText()};
  }, 'darwin', VM_STAT_TOTAL_BYTES);
  assert.equal(read.freeBytes, VM_STAT_FREE_BYTES);
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0].command, calls[0].args, calls[0].options.timeout], ['/usr/bin/vm_stat', [], 2000]);
  const never = () => { throw new Error('맥이 아니면 부르지 않는다'); };
  assert.equal(readMemoryBreakdown(never, 'linux', VM_STAT_TOTAL_BYTES), null);
  assert.equal(readMemoryBreakdown(never, 'darwin', VM_STAT_TOTAL_BYTES), null, '실행 예외는 모름');
  for (const result of [{status: 1, stdout: vmStatText()}, {status: 0, stdout: vmStatText(), signal: 'SIGTERM'},
    {status: null, stdout: '', error: Object.assign(new Error('timeout'), {code: 'ETIMEDOUT'})}]) {
    assert.equal(readMemoryBreakdown(() => result, 'darwin', VM_STAT_TOTAL_BYTES), null);
  }
});

test('대시보드 자원 수집(맥): 등급을 옛 낱말로 옮기고 같은 표본의 판정을 verdict로 싣는다', () => {
  const collect = sysctl => collectResources(memorySpawn({sysctl}), {platform: 'darwin', loadavg: () => [0, 1, 0],
    cpus: () => Array.from({length: 8}), totalmem: () => VM_STAT_TOTAL_BYTES}).current;
  const cases = [[sysctlText({segments: 400}), '여유', 'normal'], [sysctlText({segments: 750}), '주의', 'warning'],
    [sysctlText({segments: 400, pressure: 4}), '주의', 'warning'], [sysctlText({segments: 900}), '위급', 'critical'],
    ['garbage\n', '모름', 'unknown']];
  for (const [sysctl, level, memory] of cases) {
    const current = collect(sysctl);
    assert.deepEqual([current.verdict.level, current.memory, current.freePercent], [level, memory, null], level);
    assert.equal(current.verdict.line, judgeMemory(parseMachineMemory(sysctl), {freeBytes: VM_STAT_FREE_BYTES}).line);
  }
  assert.equal(collect(sysctlText({swapUsedM: 512})).swapUsed, 512);
  assert.equal(collect('garbage\n').swapUsed, null);
  // 측정 명령이 통째로 실패해도 예외 없이 모름이다(대시보드 요청을 멈추지 않는다).
  const failed = collectResources(() => { throw new Error('boom'); },
    {platform: 'darwin', loadavg: () => [0, 0, 0], cpus: () => []}).current;
  assert.deepEqual([failed.memory, failed.verdict.level, failed.verdict.freeBytes], ['unknown', '모름', null]);
});

const fixedNow = () => new Date('2026-12-02T06:36:02.000Z');
const report = (overrides = {}) => memoryReport({platform: 'darwin', now: fixedNow,
  read: () => parseMachineMemory(sysctlText({segments: 606, pages: 271, pressure: 2, swapUsedM: 16969.88})),
  breakdown: () => parseMemoryBreakdown(vmStatText(), VM_STAT_TOTAL_BYTES), ...overrides});

test('kadan memory: 한 줄과 JSON 필드가 계획의 형식이고 스왑 free·여유율 필드가 없다', () => {
  const line = '맥 메모리 판정: 여유 — 압축 공간 60.6%(세그먼트 60.6%·보관 페이지 27.1%)·압박 경고 | 참고: 여유 메모리 5.6GB·스왑 사용 16.6GB';
  assert.deepEqual(report(), {
    level: '여유', compressorPct: 60.6, segmentPct: 60.6, pagePct: 27.1, pressure: 2, pressureName: '경고',
    freeGb: 5.6, usedGb: 30.4, totalGb: 36, swapUsedGb: 16.6, startOk: true,
    limits: {start: 75, stop: 85, alarm: 90, imminent: 97}, platform: 'darwin',
    checkedAt: '2026-12-02T06:36:02.000Z', line,
  });
  assert.equal(memoryCommand([], {}, {home: '/없는/홈', env: {}, report}), line);
  assert.deepEqual(JSON.parse(memoryCommand([], {json: true}, {home: '/없는/홈', env: {}, report})), report());
  assert.match(memoryCommand([], {help: true}, {}), /^사용: kadan memory \[--json\]/);
  assert.throws(() => memoryCommand(['뭔가'], {}, {home: '/없는/홈', env: {}, report}), error => error.exitCode === 2);
  // limit 메모리 확인이 꺼져 있어도 판정은 재고, 꺼졌다는 사실만 붙인다.
  const off = memoryCommand([], {}, {home: '/없는/홈', env: {KADAN_MEMORY_CHECK: 'off'}, report});
  assert.match(off, / \(limit 메모리 확인 꺼짐\)$/);
  // 여유 메모리만 못 읽으면 판정은 그대로이고 참고 숫자만 모름이다.
  const noParts = report({breakdown: () => null});
  assert.deepEqual([noParts.level, noParts.freeGb, noParts.usedGb, noParts.totalGb], ['여유', null, null, null]);
  assert.match(noParts.line, /참고: 여유 메모리 모름·스왑 사용 16\.6GB$/);
  const unread = report({read: () => unknownMachineMemory('read'), breakdown: () => null});
  assert.deepEqual([unread.level, unread.compressorPct, unread.startOk, unread.swapUsedGb], ['모름', null, false, null]);
});

test('kadan memory: 맥이 아니면 재지 않고 모름이며, 실제 명령은 한 줄을 내고 0으로 끝난다', () => {
  const never = () => { throw new Error('맥이 아니면 부르지 않는다'); };
  const linux = memoryReport({platform: 'linux', now: fixedNow, read: () => readMachineMemory(never, 'linux'),
    breakdown: () => readMemoryBreakdown(never, 'linux')});
  assert.deepEqual([linux.level, linux.platform, linux.startOk, linux.freeGb], ['모름', 'linux', false, null]);
  assert.equal(linux.line, '맥 메모리 판정: 모름 — 맥이 아니라 재지 않는다(linux)');

  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-memory-'));
  const run = (...args) => spawnSync(process.execPath, [cli, 'memory', ...args],
    {env: {...process.env, KADAN_HOME: home}, encoding: 'utf8'});
  const plain = run();
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /^맥 메모리 판정: (여유|주의|위급|모름) — [^\n]+\n$/);
  const json = JSON.parse(run('--json').stdout);
  assert.deepEqual(Object.keys(json), ['level', 'compressorPct', 'segmentPct', 'pagePct', 'pressure', 'pressureName',
    'freeGb', 'usedGb', 'totalGb', 'swapUsedGb', 'startOk', 'limits', 'platform', 'checkedAt', 'line']);
  assert.equal(json.platform, process.platform);
  assert.equal(run('뭔가').status, 2);
});
