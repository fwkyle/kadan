// Why: 종류마다 "마지막 1건"만 필요한 감시 판정(관계표 정리 주기·오토파일럿 상태)이 배열을 뒤에서 훑지 않게 한다.
// 이 데이터가 10배면? 상태는 종류 수(고정)만큼이고, 새 사건이 그 종류일 때만 바뀐다.
import {watchLedgerHandle} from './watch-ledger-handle.mjs';

const LAST_KINDS = ['hierarchy-prune', 'autopilot'];
export const lastFold = {
  name: 'last', view: 'both', kinds: LAST_KINDS,
  init: () => ({kinds: new Set(LAST_KINDS), byKind: new Map()}),
  clone: state => ({kinds: state.kinds, byKind: new Map(state.byKind)}),
  apply(state, entry) { state.byKind.set(entry.kind, entry); },
  dump: state => LAST_KINDS.map(kind => [kind, state.byKind.get(kind) ?? null]),
};

// 그 종류의 마지막 사건. 손잡이가 없는 배열이면 예전처럼 뒤에서 찾는다.
export function lastWatchEvent(entries, kind) {
  const handle = watchLedgerHandle(entries);
  if (handle) return handle.lastOf(kind);
  const list = Array.isArray(entries) ? entries : [...entries];
  return list.findLast(entry => entry?.kind === kind) ?? null;
}
