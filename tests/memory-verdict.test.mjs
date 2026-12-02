// 맥 메모리 판정을 함수 하나로 모으기 전에 지금 동작을 격자로 고정한다(2026-12-02).
// 기대값은 구현을 부르지 않고 이 파일 안의 산수로만 만든다: 관문 75·85·압박 위급(4), 경보 90·97.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {judgeRunning, judgeStart} from '../src/memory-check.mjs';
import {unknownMachineMemory} from '../src/machine-memory.mjs';
import {assessMachineMemory} from '../src/watch-machine-memory.mjs';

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
