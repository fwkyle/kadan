import {recentPrunes, RECENT_PRUNES} from './watch-folds-core.mjs';
import {PRUNE_CHANGED} from './hierarchy-prune.mjs';
// Why: 끝난 역할 줄이 관계표에 쌓이지 않게, 감시기가 하루 한 번 안전하게 정리한다.
import {watchMetric} from './watch-replay-metrics.mjs';
export const HIERARCHY_PRUNE_EVERY_MS = 24 * 60 * 60_000;
// 판정하는 사이 새 기록이 붙어 거절된 것은 잠깐의 일이라 1시간 뒤 다시 한다. 처음 한 번을 넣어 하루 3번까지다.
export const HIERARCHY_PRUNE_RETRY_MS = 60 * 60_000;
export const HIERARCHY_PRUNE_DAILY_MAX = RECENT_PRUNES;

// 정리할 때인지는 메모리가 아니라 원장의 hierarchy-prune 기록으로 정한다(감시기 재시작 대비).
// 하루 횟수는 마지막 기록에서 24시간 안의 기록 수다. 상한에 닿으면 마지막 기록부터 24시간을 쉬므로 다음 날은 1번부터 센다.
// 원장이 10배여도 감시 손잡이는 접어 둔 최근 3건만 본다.
export function hierarchyPruneDue(entries, now) {
  const recent = recentPrunes(entries), last = recent.at(-1);
  const at = Date.parse(last?.t);
  // 현재보다 미래인 기록은 시계가 앞으로 틀렸던 흔적이라 경과 판단 근거로 쓰지 않는다(원장은 고치지 않는다).
  if (!Number.isFinite(at) || at > now || now - at >= HIERARCHY_PRUNE_EVERY_MS) return true;
  if (last.error !== PRUNE_CHANGED || now - at < HIERARCHY_PRUNE_RETRY_MS) return false;
  const today = recent.filter(entry => {
    const t = Date.parse(entry.t);
    return t <= at && t > at - HIERARCHY_PRUNE_EVERY_MS;
  });
  return today.length < HIERARCHY_PRUNE_DAILY_MAX;
}

// 정리 규칙은 pruneHierarchy 그대로다. 거절·오류도 기록으로 남겨 다음 시각을 정하고, 감시는 멈추지 않는다.
export function runDailyHierarchyPrune({entries, now, file, prune, record,
  metrics = null, measure = () => performance.now()}) {
  if (!hierarchyPruneDue(entries, now)) return null;
  const began = measure();
  let fullReads = 0;
  const entry = {kind: 'hierarchy-prune', by: 'watch', file};
  try {
    const result = prune({file, now, onFullRead:() => { fullReads++; }});
    Object.assign(entry, {file: result.file, applied: result.applied, removeCount: result.removeCount,
      retainCount: result.retainCount, backup: result.backup ?? null, error: null});
  } catch (error) {
    Object.assign(entry, {applied: false, removeCount: null, retainCount: null, backup: null,
      error: error?.message ?? String(error)});
  } finally { watchMetric(metrics, 'prune', measure() - began, fullReads); }
  record(entry);
  return entry;
}
