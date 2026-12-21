// Why: 상위가 kadan stop으로 일부러 끈 세션은 죽음 경보 대상이 아니다. 감독·작업자·검수자 감시가 같은 판정을 쓴다.
// 일부러 끈 것 = 그 세션의 마지막 수명 사건(start·stop)이 stop이고 restart: true가 아니다. 그 뒤 start(reopen 포함)가 있으면 해당 없다.
// 기억하는 값이 없다: 감시가 넘기는 entries는 순회마다 다시 만든 배열이라(카드 주소 재해석·거름) 순번 캐시는 앞부분이 빠지고
// 새 start가 붙어 길이가 같아지면 새 start를 건너뛰어 진짜 죽음을 숨긴다(검수 exec-62bf4611). 넘어온 배열에서 매번 뒤에서 찾는다.
// 비용: 죽은 세션이 범위에 있을 때만 부르고, 그 세션의 마지막 수명 사건까지의 거리만큼 훑는다(원장이 10배면 그 거리가 10배까지).
// 판정식은 하나다: 감시(아래 intendedStop)·대시보드 지도(cli-tree.mjs buildTree)·세션 없는 역할의 stop 기록(role-stop.mjs)이 같이 쓴다.
import {watchLedgerFold} from './watch-ledger-handle.mjs';

export const isIntendedStop = e => e?.kind === 'stop' && e.restart !== true;
export const isLifecycle = e => e?.kind === 'start' || e?.kind === 'stop';
// 잠재움(2026-12-03) = 일부러 끈 stop 가운데 sleep: true인 것. "끄되 같은 대화로 되살릴 역할"이라 관계표 정리가 무기한 남긴다.
// 새 kind가 아니라 stop의 칸이다: 이 칸을 모르는 옛 감시기·대시보드는 평범한 "일부러 끈 stop"으로 읽는다(안전한 쪽).
// 잠든 역할 = 그 세션의 마지막 수명 사건이 잠재움 stop이다. 그 뒤 start(reopen·새 start)나 sleep 없는 stop이 붙으면 풀린다.
export const isSleepStop = e => isIntendedStop(e) && e.sleep === true;
// 감시 수집 손잡이가 붙은 배열이면 접힌 상태(세션·역할별 마지막 수명 사건, 세션별 마지막 start)에서 바로 읽는다.
// 손잡이가 없는 배열(CLI·대시보드·시험)은 위 설명대로 매번 뒤에서 찾는다. 두 길의 결과는 같다(tests/watch-collection-prefix.test.mjs).
// 이 데이터가 10배면? 상태 크기는 세션·역할 수에 비례하고, 조회는 Map 읽기 한 번이다.
export const lifecycleFold = {
  name: 'lifecycle', view: 'both', kinds: ['start', 'stop'],
  init: () => ({seq: 0, session: new Map(), role: new Map(), start: new Map()}),
  clone: state => ({seq: state.seq, session: new Map(state.session), role: new Map(state.role),
    start: new Map(state.start)}),
  apply(state, entry) {
    const row = {entry, seq: ++state.seq};
    state.session.set(entry.session, row);
    state.role.set(entry.role, row);
    if (entry.kind === 'start') state.start.set(entry.session, entry);
  },
  dump: state => [state.seq, ...['session', 'role'].map(name => [...state[name]]
    .map(([key, row]) => [String(key), row.seq, row.entry]).sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1))),
  [...state.start].map(([key, entry]) => [String(key), entry]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))],
};
// 그 세션의 마지막 수명 사건.
export function lastLifecycle(entries, session) {
  const fold = watchLedgerFold(entries, 'lifecycle');
  if (fold) return fold.session.get(session)?.entry;
  return entries.findLast(x => isLifecycle(x) && x.session === session);
}
// 세션 이름 또는 역할 칸이 맞는 마지막 수명 사건(우편 감시의 현재 PID 확인이 쓴다).
export function lastLifecycleOfRole(entries, session, role) {
  const fold = watchLedgerFold(entries, 'lifecycle');
  if (fold) {
    const a = fold.session.get(session), b = fold.role.get(role);
    return (a && b ? (a.seq > b.seq ? a : b) : a ?? b)?.entry;
  }
  return entries.findLast(e => isLifecycle(e) && (e.session === session || e.role === role));
}
// 그 세션의 마지막 start.
export function lastStart(entries, session) {
  const fold = watchLedgerFold(entries, 'lifecycle');
  if (fold) return fold.start.get(session);
  return entries.findLast(e => e?.kind === 'start' && e.session === session);
}
export function sleepStop(entries, session) {
  const last = lastLifecycle(entries, session);
  return isSleepStop(last) ? last : null;
}
export function intendedStop(entries, session) {
  return isIntendedStop(lastLifecycle(entries, session));
}
