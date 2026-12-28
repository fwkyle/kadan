// 프로세스가 살아 있는지. kill -0은 좀비(죽었지만 부모가 거두지 않은 프로세스)도 살아 있다고 답한다.
// 컨테이너처럼 거두는 쪽이 없으면 낡은 잠금이 영원히 산 것으로 보이므로 ps 상태 Z는 죽은 것으로 본다.
import { spawnSync } from 'node:child_process';
import { processStartedAt } from './process-tree.mjs';

export function pidAlive(pid) {
  try { process.kill(pid, 0); } catch (e) { if (e.code === 'ESRCH') return false; }
  const state = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  return !(state.status === 0 && /^\s*Z/.test(state.stdout));
}

// 잠금에 적힌 pid를 다른 프로세스가 다시 받았는지. 진짜 주인은 잠금을 잡기 전에 시작했으므로, 지금 그 pid의 시작 시각이
// 잠금의 startedAt보다 뒤면 번호만 같은 다른 프로세스다. startedAt은 Unix ms 숫자나 toISOString() 꼴 문자열을 받는다.
// 산 주인의 잠금을 빼앗는 쪽이 더 위험하므로 확실할 때만 true다: 조회 실패·모르는 모양·오차 안은 모두 false.
// 오차는 벽시계 보정 몫이다(Linux의 lstart는 시계를 앞으로 고치면 산 프로세스의 값도 같이 밀린다 — heavy-limit.mjs).
export const PID_REUSE_MARGIN_MS = 60_000;
const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;
// Date.parse는 없는 날짜(2월 30일)를 다음 달로 넘겨 읽는다. 다시 글자로 바꿔 초까지 같을 때만 믿는다.
function isoTime(text) {
  const at = ISO_TIME.test(text) ? Date.parse(text) : NaN;
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 19) === text.slice(0, 19) ? at : NaN;
}
export function pidReused(pid, startedAt, startedAtOf = processStartedAt) {
  const lockedAt = typeof startedAt === 'string' ? isoTime(startedAt) : startedAt;
  if (!Number.isFinite(lockedAt) || lockedAt <= 0) return false;
  try { return startedAtOf(pid) > lockedAt + PID_REUSE_MARGIN_MS; } catch { return false; }
}
