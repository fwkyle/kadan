// Why: 상위가 kadan stop으로 일부러 끈 세션은 죽음 경보 대상이 아니다. 감독·작업자·검수자 감시가 같은 판정을 쓴다.
// 일부러 끈 것 = 그 세션의 마지막 수명 사건(start·stop)이 stop이고 restart: true가 아니다. 그 뒤 start(reopen 포함)가 있으면 해당 없다.
// 기억하는 값이 없다: 감시가 넘기는 entries는 순회마다 다시 만든 배열이라(카드 주소 재해석·거름) 순번 캐시는 앞부분이 빠지고
// 새 start가 붙어 길이가 같아지면 새 start를 건너뛰어 진짜 죽음을 숨긴다(검수 exec-62bf4611). 넘어온 배열에서 매번 뒤에서 찾는다.
// 비용: 죽은 세션이 범위에 있을 때만 부르고, 그 세션의 마지막 수명 사건까지의 거리만큼 훑는다(원장이 10배면 그 거리가 10배까지).
// 판정식은 하나다: 감시(아래 intendedStop)·대시보드 지도(cli-tree.mjs buildTree)·세션 없는 역할의 stop 기록(role-stop.mjs)이 같이 쓴다.
import path from 'node:path';
import {createHash} from 'node:crypto';
import {watchLedgerFold} from './watch-ledger-handle.mjs';

export const isIntendedStop = e => e?.kind === 'stop' && e.restart !== true;
export const isLifecycle = e => e?.kind === 'start' || e?.kind === 'stop';
// 잠재움(2026-12-03) = 일부러 끈 stop 가운데 sleep: true인 것. "끄되 같은 대화로 되살릴 역할"이라 관계표 정리가 무기한 남긴다.
// 새 kind가 아니라 stop의 칸이다: 이 칸을 모르는 옛 감시기·대시보드는 평범한 "일부러 끈 stop"으로 읽는다(안전한 쪽).
// 잠든 역할 = 그 세션의 마지막 수명 사건이 잠재움 stop이다. 그 뒤 start(reopen·새 start)나 sleep 없는 stop이 붙으면 풀린다.
export const isSleepStop = e => isIntendedStop(e) && e.sleep === true;
// ---- 세대 규칙(이 파일 한 곳에만 둔다. role-conversation.mjs는 launchStart를 다시 내보낸다) ----
// 세대 지문: start 원문 전체의 sha256. restartOf·reopenOf가 이 값으로 앞 세대를 가리킨다. 바닥을 부르지 않는 이 파일에 둔다.
export const startDigest = entry => createHash('sha256').update(JSON.stringify(entry)).digest('hex');
// 역할별 복원 잠금(재시작·깨우기·재우기·복원이 세션을 끄고 띄우는 동안 쥔다)의 경로. 조회하는 쪽도 쓰므로 폴더를 만들지 않는다.
export const recoveryLockFile = (home, session) => path.join(home, 'recovery', `role-${startDigest(session)}.lock`);
export const startPid = entry => entry?.panePid ?? entry?.rottiePid;
// 실행 명령이 있는 start는 언제나 새로 띄운 것이다. 살아 있는 세션을 다시 연 start에는 명령이 없다(commands/start.mjs).
export function hasLaunchCmd(entry) {
  return typeof entry?.cmd === 'string' && entry.cmd.trim() !== '';
}

// 끄는 사이 같은 이름의 새 세대가 떴으면 옛 세대를 끈 stop이 새 start 뒤에 적힌다(kadan start는 역할 잠금을 쥐지 않는다, KDN-TODO-853).
// stop의 stopOf는 끈 세대를 띄운 start의 지문이다(아래 stopOfFor). starts: 지금 세대로 볼 start 기록들(하나라도 맞으면 그 세대의 종료다).
// 칸이 없는 옛 stop, 견줄 start가 없는 경우는 예전처럼 지금 세대를 끈 것으로 읽는다. 다시 연 start만 남은 조각은 reuseOf로 맞춘다.
export function isLateStop(stop, starts, digestOf = startDigest) {
  if (stop?.kind !== 'stop' || typeof stop.stopOf !== 'string' || !stop.stopOf) return false;
  const known = starts.filter(start => start != null);
  try {
    return known.length > 0 && !known.some(start => start.reuseOf === stop.stopOf || digestOf(start) === stop.stopOf);
  } catch { return false; }
}

// 한 세션의 start·stop을 순서대로 하나씩 받아 세대 상태를 새 객체로 돌려준다(받은 state는 고치지 않는다).
//   - 명령 있는 start: 새 세대를 띄운 기록(launch)이다.
//   - 명령 없는 start: 끈 적이 없고 PID·바닥이 같으면 다시 연 것이라 launch를 잇는다. 아니면 명령을 모르는 새 세대라 비운다.
//   - 다른 세대를 끈 늦은 stop(isLateStop): 상태를 바꾸지 않는다.
//   - stop: 끈 표시만 한다. launch는 다음 start 전까지 "마지막 세대를 띄운 기록"으로 남는다.
// 바닥 칸이 없거나 문자열이 아닌 기록은 PID로만 본다. ref는 state에 담을 값이다(기본은 사건 자신, 상태표는 원장 위치를 담는다).
// digestOf(ref): 담은 값으로 그 start의 지문을 구한다. stopOf가 있는 stop에서만 부른다.
// 데이터가 10배면? 사건마다 비교 몇 번이고 상태는 세션마다 하나다(이력을 되짚지 않는다).
export function advanceStart(state, entry, ref = entry, digestOf = startDigest) {
  if (entry?.kind === 'stop') {
    return state && !state.stopped && !isLateStop(entry, [shownStart(state)], digestOf)
      ? {...state, stopped: true} : state ?? null;
  }
  if (entry?.kind !== 'start') return state ?? null;
  const pid = startPid(entry) == null ? null : String(startPid(entry));
  const floor = typeof entry.floor === 'string' && entry.floor ? entry.floor : null;
  if (hasLaunchCmd(entry)) return {last: ref, launch: ref, pid, floor, stopped: false};
  const same = state?.launch != null && !state.stopped && pid !== null && pid === state.pid
    && !(floor && state.floor && floor !== state.floor);
  return same ? {...state, last: ref, floor: state.floor ?? floor}
    : {last: ref, launch: null, pid, floor, stopped: false};
}

// 실행기·모델·폴더·시작 시각을 읽을 기록: 지금 세대를 띄운 start. 모르면 마지막 start 그대로다(옛 세대의 값을 빌리지 않는다).
export function shownStart(state) {
  return state?.launch ?? state?.last ?? null;
}

// 이 세션의 지금 세대를 실제로 띄운 start. events는 이 세션의 사건(끄기 전까지)이다. 없으면 null.
export function launchStart(events) {
  return events.reduce((state, entry) => advanceStart(state, entry), null)?.launch ?? null;
}

// 끄는 쪽이 stop에 적을 칸. entries는 끄기 전에 세대를 확인한 원장이어야 한다(끈 뒤 다시 읽으면 새 세대의 지문을 적는다).
export function stopOfFor(entries, session) {
  const start = shownStart(entries.reduce((state, e) =>
    (e?.session === session ? advanceStart(state, e) : state), null));
  return start ? {stopOf: startDigest(start)} : {};
}
// entries[index]의 stop이 앞 세대를 끈 늦은 기록인가. 칸이 없으면 바로 거짓이고, 있으면 그 세대를 띄운 start까지만 되짚는다.
export function lateStopAt(entries, index) {
  const stop = entries[index];
  if (stop?.kind !== 'stop' || !stop.stopOf) return false;
  const own = [];
  for (let i = index - 1; i >= 0; i--) {
    const e = entries[i];
    if (!isLifecycle(e) || e.session !== stop.session) continue;
    own.push(e);
    if (e.kind === 'start' && hasLaunchCmd(e)) break;
  }
  return isLateStop(stop, [shownStart(own.reduceRight((state, e) => advanceStart(state, e), null))]);
}
// 늦은 stop을 뺀 사건 목록. "마지막 start 뒤에 stop이 있나"로 읽는 곳이 쓴다. 뺄 것이 없으면 받은 배열 그대로다.
export function withoutLateStops(entries) {
  if (!entries.some(e => e?.kind === 'stop' && e.stopOf)) return entries;
  const states = new Map();
  const kept = entries.filter(e => {
    if (!isLifecycle(e)) return true;
    const state = states.get(e.session);
    if (isLateStop(e, [shownStart(state)])) return false;
    states.set(e.session, advanceStart(state, e));
    return true;
  });
  return kept.length === entries.length ? entries : kept;
}

// 감시 수집 손잡이가 붙은 배열이면 접힌 상태(세션·역할별 마지막 수명 사건, 세션별 마지막 start·세대 상태)에서 바로 읽는다.
// 손잡이가 없는 배열(CLI·대시보드·시험)은 위 설명대로 매번 뒤에서 찾는다. 두 길의 결과는 같다(tests/watch-collection-prefix.test.mjs).
// 이 데이터가 10배면? 상태 크기는 세션·역할 수에 비례하고, 조회는 Map 읽기 한 번이다.
export const lifecycleFold = {
  name: 'lifecycle', view: 'both', kinds: ['start', 'stop'],
  init: () => ({seq: 0, session: new Map(), role: new Map(), start: new Map(), launch: new Map()}),
  clone: state => ({seq: state.seq, session: new Map(state.session), role: new Map(state.role),
    start: new Map(state.start), launch: new Map(state.launch)}),
  apply(state, entry) {
    if (isLateStop(entry, [shownStart(state.launch.get(entry.session))])) return;
    const row = {entry, seq: ++state.seq};
    state.session.set(entry.session, row);
    state.role.set(entry.role, row);
    if (entry.kind === 'start') state.start.set(entry.session, entry);
    // 세대 상태는 새 객체로 바뀐다(clone은 Map만 복사하므로 앞 손잡이가 든 값을 고치지 않는다).
    const launched = advanceStart(state.launch.get(entry.session), entry);
    if (launched) state.launch.set(entry.session, launched);
  },
  dump: state => [state.seq, ...['session', 'role'].map(name => [...state[name]]
    .map(([key, row]) => [String(key), row.seq, row.entry]).sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1))),
  ...['start', 'launch'].map(name => [...state[name]].map(([key, value]) => [String(key), value])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)))],
};
// 그 세션의 마지막 수명 사건.
export function lastLifecycle(entries, session) {
  const fold = watchLedgerFold(entries, 'lifecycle');
  if (fold) return fold.session.get(session)?.entry;
  return entries.findLast((x, index) => isLifecycle(x) && x.session === session && !lateStopAt(entries, index));
}
// 세션 이름 또는 역할 칸이 맞는 마지막 수명 사건(우편 감시의 현재 PID 확인이 쓴다).
export function lastLifecycleOfRole(entries, session, role) {
  const fold = watchLedgerFold(entries, 'lifecycle');
  if (fold) {
    const a = fold.session.get(session), b = fold.role.get(role);
    return (a && b ? (a.seq > b.seq ? a : b) : a ?? b)?.entry;
  }
  return entries.findLast((e, index) => isLifecycle(e) && (e.session === session || e.role === role)
    && !lateStopAt(entries, index));
}
// 그 세션의 마지막 start.
export function lastStart(entries, session) {
  const fold = watchLedgerFold(entries, 'lifecycle');
  if (fold) return fold.start.get(session);
  return entries.findLast(e => e?.kind === 'start' && e.session === session);
}
// 그 세션의 지금 세대를 띄운 start. 살아 있는 세션에 다시 친 start는 건너뛴다. 못 찾으면 마지막 start 그대로다.
// 이 데이터가 10배면? 감시 수집은 접힌 상태를 Map에서 한 번 읽는다. 배열(watch-report 명령)만 그 배열을 한 번 훑는다.
export function lastLaunchStart(entries, session) {
  const fold = watchLedgerFold(entries, 'lifecycle');
  if (fold) return shownStart(fold.launch.get(session)) ?? undefined;
  return launchStart(entries.filter(e => isLifecycle(e) && e.session === session)) ?? lastStart(entries, session);
}
export function sleepStop(entries, session) {
  const last = lastLifecycle(entries, session);
  return isSleepStop(last) ? last : null;
}
export function intendedStop(entries, session) {
  return isIntendedStop(lastLifecycle(entries, session));
}
