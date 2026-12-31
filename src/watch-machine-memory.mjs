import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {spawnSync} from 'node:child_process';
import {notifyUser} from './user-notify.mjs';
import {readMachineMemory, unknownMachineMemory as unknown} from './machine-memory.mjs';
import {MACHINE_MEMORY_LIMITS, judgeMemory} from './memory-verdict.mjs';
import {SYSTEM_ROWS, storagePath} from './storage.mjs';
import {ledgerStreams} from './ledger-domains.mjs';
import {CYCLE_STALE_MS} from './watch-cycle.mjs';

// 읽기 부분은 machine-memory.mjs로 옮겼다(무거운 명령의 메모리 보호가 알림·원장 모듈 없이 쓰게). 이름은 여기서 그대로 다시 내보낸다.
export {MACHINE_MEMORY_KEYS, MACHINE_MEMORY_MAX_PCT, parseMachineMemory, readMachineMemory} from './machine-memory.mjs';

// 90/97/80과 단계 판정은 memory-verdict.mjs의 judgeMemory가 한다(관문·대시보드·`kadan memory`와 같은 함수). 이름은 여기서 다시 내보낸다.
export {MACHINE_MEMORY_LIMITS} from './memory-verdict.mjs';
// 정상 순회 간격 약190초는 허용하되 잠자기·감시 중단을 넘어 회복을 이어 세지 않는다.
export const MACHINE_MEMORY_RECOVERY_GAP_MS = 10 * 60_000;
const ID = 'machine:memory';
const KIND = '기기메모리';

export function assessMachineMemory(state, sample, now) {
  const verdict = judgeMemory(sample);
  const usage = verdict.readMaxPct ?? -Infinity, stage = verdict.alarmStage;
  if (stage) {
    // 앞 알림을 확인하지 못한 채 이어받은 사고(stage 0)에서 다시 위급이면 이 감시기의 첫 위급이다: 새 사고로 울린다.
    const next = {...state, since: state.stage ? state.since : now,
      stage: Math.max(state.stage ?? 0, stage), normalCycles: 0, lastRecoveryAt: null};
    return {state: next, ...(stage > (state.stage ?? 0) ? {alert: {...next, sample}} : {})};
  }
  // 한 축만 낮은 것은 회복 근거가 아니다. 보지 못한 축이 높을 수 있다.
  if (!sample.known || sample.recoveryAllowed === false) {
    return {state: {...state, normalCycles: 0, lastRecoveryAt: null}};
  }
  const consecutive = state.normalCycles > 0 && Number.isFinite(state.lastRecoveryAt)
    && now >= state.lastRecoveryAt && now - state.lastRecoveryAt <= MACHINE_MEMORY_RECOVERY_GAP_MS;
  const normalCycles = usage < MACHINE_MEMORY_LIMITS.recovery ? (consecutive ? state.normalCycles + 1 : 1) : 0;
  if (state.since != null && normalCycles >= 2) return {state: {}, resolved: state};
  return {state: state.since == null ? {} : {...state, normalCycles, lastRecoveryAt: normalCycles ? now : null}};
}

// 울릴 때만 기기 전체를 한 번 읽는다. 명령줄 인자·PID는 수집하지 않는다.
export function topMachineProcesses(spawn = spawnSync) {
  try {
    const result = spawn('ps', ['-axo', 'rss=,comm='], {
      encoding: 'utf8', timeout: 2000, maxBuffer: 2 * 1024 * 1024,
    });
    if (result.error || result.status !== 0) return [];
    const top = [];
    for (const line of String(result.stdout).split('\n')) {
      const match = line.trim().match(/^(\d+)\s+(.+)$/);
      if (!match) continue;
      const rssMb = Number(match[1]) / 1024;
      if (!Number.isFinite(rssMb)) continue;
      top.push({name: path.posix.basename(match[2]).replace(/[\x00-\x1f\x7f]/g, '').slice(0, 80), rssMb});
      top.sort((a, b) => b.rssMb - a.rssMb);
      if (top.length > 3) top.pop();
    }
    return top;
  } catch { return []; }
}

export function machineMemoryBody({stage, sample}, processes = []) {
  const usage = Math.max(...[sample.segmentPct, sample.pagePct].filter(Number.isFinite));
  const axis = (sample.segmentPct ?? -Infinity) >= (sample.pagePct ?? -Infinity) ? '세그먼트' : '보관 페이지';
  const pressure = {1: '정상', 2: '경고', 4: '위급'}[sample.pressure] ?? '모름';
  const swap = Number.isFinite(sample.swapUsedMb) ? `${(sample.swapUsedMb / 1024).toFixed(1)}G 사용` : '모름';
  const biggest = processes.length ? ` 큰 프로세스: ${processes
    .map(p => `${p.name} ${(p.rssMb / 1024).toFixed(1)}G`).join(', ')}.` : '';
  return `맥 메모리 ${stage === 2 ? '고갈 임박' : '위급'}: 압축 메모리 공간 ${usage.toFixed(1)}% 사용(${axis}). `
    + '100%가 되면 맥이 멈추고 재부팅될 수 있다(11/13 사례). 메모리를 많이 쓰는 앱을 닫아라. '
    + `스왑 ${swap}, 압박 단계 ${pressure}.${biggest}`;
}

// 앞 감시기가 이미 알린 위급이 지금도 이어지는 사고면 {since, stage}, 아니면 null(다시 울린다).
// 조용히 넘어가는 쪽이므로 다음을 모두 확인한 때만 값을 준다: 닫히지 않은 마지막 기록이 실제로 전달됐고(delivered) 단계가 있으며,
// 그 뒤 재부팅하지 않았고, 그 알림부터 지금까지 감시가 한 번도 '멈춤' 기준(15분) 넘게 끊기지 않았다(끊긴 사이의 회복은 아무도 못 봤다).
// 마지막 순회만 보지 않는다: 끊긴 뒤 다시 켠 감시기가 남긴 순회 한 줄이 옛 사고를 되살리면 새 위급이 묻힌다.
// 첫 울림을 늦추지 않게 전체 원장 대신 종류 색인으로 읽고, 잠겨 있으면 timeoutMs만 기다렸다 던진다(부르는 쪽이 울린다).
// 원장이 10배면? 그 알림 뒤에 쌓인 다른 경보와 순회 기록(5분에 한 줄, 하루 288줄) 수만큼만 지나가고, 끊긴 곳을 만나면 바로 멈춘다.
export function readOngoingMachineAlert(home, {now = Date.now(), bootedAt = now - os.uptime() * 1000,
  timeoutMs = 1000} = {}) {
  let db;
  try { db = new DatabaseSync(storagePath(home), {readOnly: true, timeout: timeoutMs}); } catch { return null; }
  try {
    const rows = `FROM events WHERE ${SYSTEM_ROWS} AND stream=? AND json_extract(payload,'$.kind')=?`;
    const found = db.prepare(`SELECT seq, payload ${rows} AND instr(payload,?)>0 AND json_extract(payload,'$.id')=?
      ORDER BY seq DESC LIMIT 1`).get(ledgerStreams.system, 'alert', ID, ID);
    const alert = found ? JSON.parse(found.payload) : null;
    if (!alert || alert.resolved === true || alert.delivered !== true || ![1, 2].includes(alert.stage)) return null;
    const alertedAt = Date.parse(alert.t);
    if (!Number.isFinite(alert.since) || !(alertedAt >= bootedAt)) return null;
    let later = now;
    // 못 읽은 시각(NaN)과 거꾸로 간 시각은 이어졌다는 증거가 아니다.
    const joins = at => { const near = later >= at && later - at <= CYCLE_STALE_MS; later = at; return near; };
    for (const cycle of db.prepare(`SELECT json_extract(payload,'$.t') AS t ${rows} AND seq>? ORDER BY seq DESC`)
      .iterate(ledgerStreams.system, 'watch-cycle', found.seq)) if (!joins(Date.parse(cycle.t))) return null;
    return joins(alertedAt) ? {since: alert.since, stage: alert.stage} : null;
  } finally { db.close(); }
}

// 이 경보의 사고 기억은 프로세스 안에만 둔다. 재시작 뒤 첫 관측에서 previousAlert(now)가 이어지는 사고를 주면 그 단계까지는 울린 것으로 본다.
// 주지 않거나 확인에 실패하면 첫 위급을 다시 울린다.
// 그때도 원장에 열린 채 남은 앞 감시기의 기록은 첫 관측 뒤 adopt로 이어받아, 정상으로 돌아오면 닫힘을 남긴다.
// 원장 복원을 기다리지 않아 첫 관측·울림도 원장 전체 읽기보다 앞선다.
export function createMachineMemoryWatch({spawn = spawnSync, read = () => readMachineMemory(spawn),
  notify = notifyUser, home, previousAlert = () => null} = {}) {
  let state = {}, started = false;
  const resume = now => {
    try {
      const found = previousAlert(now);
      if (found) state = {since: found.since, stage: found.stage, normalCycles: 0, lastRecoveryAt: null};
    } catch { /* 앞 기록을 못 읽으면 이어받지 않는다: 첫 위급이 다시 울린다. */ }
  };
  return {
    // row: 원장에 열린 채 남은 마지막 기록. 이 감시기가 이미 자기 사고를 열었으면 그 사고가 같은 id를 닫으므로 이어받지 않는다.
    adopt(row) {
      if (!row || state.since != null) return;
      state = {since: row.since ?? (Date.parse(row.t) || 0), stage: 0, openedStage: row.stage, normalCycles: 0, lastRecoveryAt: null};
    },
    tick({now, record}) {
      let sample;
      try { sample = read(); } catch { sample = unknown('read'); }
      if (!started) { started = true; resume(now); }
      const assessed = assessMachineMemory(state, sample, now);
      state = assessed.state;
      if (assessed.alert || assessed.resolved) {
        const incident = assessed.alert ?? assessed.resolved;
        let delivered = false, copyLater = null;
        let text;
        if (assessed.alert) {
          text = machineMemoryBody(incident, topMachineProcesses(spawn));
          const key = `alert:${ID}:${process.pid}:${incident.since}:${incident.stage}`;
          try {
            const sent = notify(text, spawn, {...(home ? {home} : {}), kind: 'alert', alertKind: KIND, level: 'RED', ring: true,
              key, decision: {id: key}, deferSecretaryCopy: true});
            copyLater = sent?.secretaryCopy ?? null;
            delivered = sent?.error === null && !sent.skipped && !sent.duplicate
              && ['discord', 'system'].includes(sent.via);
          } catch { /* 알림 전달 실패도 나머지 감시를 막지 않는다. 같은 단계는 다시 울리지 않는다. */ }
        }
        try {
          record({kind: 'alert', id: ID, alertKind: KIND, level: 'RED', by: 'watch',
            recipient: '@user', since: incident.since, stage: incident.stage || incident.openedStage, delivered,
            ...(text ? {text} : {}), ...(assessed.resolved ? {resolved: true} : {})});
        } catch { /* 원장 잠금도 기기 경보·감시 순회를 멈추지 않는다. */ }
        // 비서 우편함 사본은 원 경보 기록 뒤에 남긴다(사본 지연·실패가 기록을 밀지 않게). 실패는 사본 쪽이 삼킨다.
        try { copyLater?.(); } catch { /* 사본 실패는 원 경보와 무관 */ }
      }
      return sample;
    },
  };
}
