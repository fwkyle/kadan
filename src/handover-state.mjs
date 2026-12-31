import {taskIdentity,taskConnectionError} from './task-identity.mjs';
import {isUserActor} from './actors.mjs';
import {workFactsOf} from './work-list-facts.mjs';
import {watchLedgerFold} from './watch-ledger-handle.mjs';
// 원장 원문은 보존하고 카드 책임을 계산할 때만 확정된 인계를 반영한다.
export function workEntries(entries, cards = null) {
  const identity = Array.isArray(cards) ? taskIdentity(cards) : cards;
  if (identity) entries = identity.project(entries);
  const projected = [];
  for (const entry of entries) {
    if (entry?.kind === 'handover' && entry.phase === 'transferred') {
      const tasks = new Set(entry.taskIds);
      for (let i = 0; i < projected.length; i++) {
        const e = projected[i];
        if (!taskConnectionError(e) && e.role === entry.from && tasks.has(e.taskId) && ['send', 'done'].includes(e.kind)) {
          projected[i] = { ...e, role: entry.to, session: `kadan-${entry.to}`,
            inheritedFrom: e.inheritedFrom ?? entry.from, handoverId: entry.handoverId,
            // 인계 시각을 모르면 모름(null)으로 남긴다. 원래 발령 시각으로 돌아가지 않는다(모르면 이전 세대로 보지 않음).
            ownedAt: entry.t ?? null };
        }
      }
    }
    projected.push(entry);
  }
  return projected;
}

export function openTaskIds(entries, role, cards = null) {
  const pending = new Set();
  // 답에 쓰는 줄만 남긴다: 확정 인계마다 남은 줄 전체를 다시 훑으므로, 무관한 감시·우편 줄을 넘기면 인계 수 × 원장 길이가 든다.
  const rows = entries.filter(e => e?.kind === 'done' || (e?.kind === 'send' && e.taskId)
    || (e?.kind === 'handover' && e.phase === 'transferred'));
  for (const e of workEntries(rows, cards)) {
    if (e.role !== role || !e.taskId || taskConnectionError(e)) continue;
    if (e.kind === 'send') pending.add(e.taskId);
    if (e.kind === 'done') pending.delete(e.taskId);
  }
  return [...pending].sort();
}

// 이 역할이 이 카드를 이미 완료 확정했는가. 완료 확정(confirmDone)·발령 검사(checkSend)·발령 추론(inferDispatchTask)이 이 한 기준을 쓴다:
// 어긋나면 확정할 수 없는 발령이 생긴다. taskId는 주소를 해석한 값이다. 완료와 인계 줄만 남겨 계산한다(다른 줄은 답에 영향이 없다).
export function doneConfirmed(entries, role, taskId, cards = null) {
  return workEntries(entries.filter(e => e?.kind === 'done' || e?.kind === 'handover'), cards)
    .some(e => e.kind === 'done' && e.role === role && e.taskId === taskId && !taskConnectionError(e));
}

// 업무 owner도 확정된 역할 인계를 따라간다. 원장의 owner 원문은 그대로 두고,
// owner를 정한 뒤에 확정된 인계만 이어서 현재 책임 감독을 계산한다(2026-09-23 감독-3→4 사고).
// 업무마다 원장 전체(약 7만 건)를 훑으면 업무 수×원장 길이가 든다(2026-10-22 실측: 업무 340개에 1.4~2.5초).
// 쓰는 사건은 확정된 인계뿐이라 같은 entries 배열이면 한 번만 거르고, 원래 순서를 지켜 업무별로 재사용한다.
// 길이가 달라지면 다시 만든다(같은 배열에 사건이 덧붙은 경우).
const transferredCache = new WeakMap();
const isTransferred = e => e?.kind === 'handover' && e.phase === 'transferred';
// 감시 수집 손잡이가 붙은 배열이면 접어 둔 확정 인계 목록을 쓴다(새 사건 주기마다 전체를 거르지 않는다).
// 이 데이터가 10배면? 목록은 확정 인계 건수만큼이고, 새 확정 인계가 있을 때만 한 칸 늘어난다.
export const transfersFold = {
  name: 'transfers', view: 'both', kinds: ['handover'],
  init: () => ({list: []}),
  clone: state => ({list: state.list.slice()}),
  apply(state, entry) { if (isTransferred(entry)) state.list.push(entry); },
  dump: state => state.list,
};
function transferredHandovers(entries) {
  const fold = watchLedgerFold(entries, 'transfers');
  if (fold) return fold.list;
  if (!Array.isArray(entries)) return [...entries].filter(isTransferred);
  const hit = transferredCache.get(entries);
  if (hit && hit.length === entries.length) return hit.transferred;
  const transferred = entries.filter(isTransferred);
  transferredCache.set(entries, { length: entries.length, transferred });
  return transferred;
}
export function effectiveWorkOwnership(work, entries) {
  const facts = workFactsOf(work);
  const changed = facts.ownerChange?.at ?? work.at;
  // owner 값이 같아도 명시 재지정(ownerAssignedAt)이 있었으면 그 시각부터 책임이 다시 붙었다.
  const assigned = facts.ownerAssignedAt ?? undefined;
  let since = assigned && (!changed || Date.parse(assigned) > Date.parse(changed)) ? assigned : changed;
  // 이미 인계를 얹은 업무의 복사본은 ownedAt이 업무 시각보다 늦다. 그 시각 이전으로 되돌리지 않는다.
  const owned = Date.parse(work.ownedAt);
  if (Number.isFinite(owned) && !(Date.parse(since) >= owned)) since = work.ownedAt;
  let owner = work.owner, at = since ?? null;
  const sinceMs = since ? Date.parse(since) : 0;
  for (const e of transferredHandovers(entries)) if (e.from === owner &&
    (!since || !e.t || Date.parse(e.t) >= sinceMs)) { owner = e.to; at = e.t ?? null; }
  return { owner, at };
}
export function effectiveWorkOwner(work, entries) {
  return effectiveWorkOwnership(work, entries).owner;
}
// 업무 차례(turnOwner)도 차례를 적은 시각(turnAt, 없으면 업무 시각) 뒤에 확정된 인계를 따라간다(12-25 F01).
// at은 차례가 그 이름에 붙은 시각이다. 이미 인계를 얹은 복사본(turnOwnedAt)은 그 시각부터 이어서 본다.
export function effectiveTurnOwnership(work, entries) {
  if (!work.turnOwner) return { owner: work.turnOwner, at: null };
  return effectiveWorkOwnership({ owner: work.turnOwner, at: work.turnAt ?? work.at, ownedAt: work.turnOwnedAt }, entries);
}
// 현재 책임 감독과 "그 이름에 책임이 마지막으로 붙은 시각"(ownedAt)을 업무에 얹는다. 이름의 세대 판정이 쓴다(owner-generation.mjs).
// 얹은 객체는 원본 업무를 기억한다. 다시 불러도 원본에서 새 원장으로 계산하므로 같은 원장이면 같은 값이고,
// 인계가 더 쌓인 원장이면 그 인계까지 따라간다(ownedAt이 옛 시각으로 되돌아가지 않는다).
// 차례도 인계로 옮겨졌으면 후임 이름과 인계 시각(turnOwnedAt)을 얹는다. 넘겼다가 되받아 이름이 처음과 같아도 옮겨진 것이다:
// 인계 시각을 빼면 새로 뜬 감독의 차례가 이전 세대의 것으로 읽힌다(TODO-1010).
// turnAt은 덮지 않는다: 덮으면 지난 차례(stale)가 되살아난다.
const rawWorkOf = new WeakMap();
export function withEffectiveOwner(work, entries) {
  const base = rawWorkOf.get(work) ?? work;
  const { owner, at } = effectiveWorkOwnership(base, entries);
  const turn = effectiveTurnOwnership(base, entries);
  const moved = turn.owner !== base.turnOwner || (turn.owner && turn.at !== (base.turnAt ?? base.at ?? null));
  const effective = { ...base, owner, ownedAt: at,
    ...(moved ? { turnOwner: turn.owner, turnOwnedAt: turn.at } : {}) };
  rawWorkOf.set(effective, base);
  return effective;
}

// 열린 업무가 지금 누구 몫이고 언제부터인가(2026-10-16). 판정(watch-supervisor)과 관찰 범위(watch-scope)와
// 대시보드 이전 세대 목록(previousGenerationWorks)이 같은 답을 쓴다(2026-10-17 묶음2).
// 차례(turnOwner)가 감독 역할이면 그 역할이 몫이다. 시각은 차례가 넘어간 시각(turnAt, 인계로 이어받았으면
// 인계 시각 turnOwnedAt)이고, owner와 같은 이름이면 책임이 마지막으로 붙은 시각이어야 하므로 그 시각과 ownedAt(같은 이름 재배정·인계) 중 늦은 쪽이다.
// 차례가 작업자면 응답 책임은 owner에게 둔다: 감독 응답 점검은 감독만 보고, 작업자는 작업자 감시가 따로 본다(잠긴 규칙 8).
// 시각 값이 없으면 업무 시각(차례) 또는 null(owner)이다.
const laterOf = (a, b) => (!b || (a && Date.parse(a) >= Date.parse(b)) ? a : b) ?? null;
// 차례 기록(turnOwner·turnAt)이 아직 유효한가(2026-10-21 같은 개념 감사 5번). 기록 뒤에 하위 실행(카드 at·runs[].at)이
// 움직였으면 지난 기록이다. 대시보드(work-dashboard)와 감시(currentResponsibility)가 같은 기준을 쓴다.
// cards를 안 주면 하위 실행을 모르는 것이라 시각만 본다.
export function lastChildAt(work, cards) {
  const byKey = new Map((cards ?? []).map(c => [c.key, c]));
  return Math.max(0, ...(work.executions ?? []).flatMap(x => {
    const card = byKey.get(x.key);
    return [Date.parse(card?.at) || 0, ...(card?.runs ?? []).map(r => Date.parse(r.at) || 0)];
  }));
}
// 'current' = 기록이 마지막 하위 실행 이후, 'stale' = 그 앞, 'unknown' = turnOwner나 유효한 turnAt이 없다.
export function turnState(work, cards) {
  if (!work.turnOwner || !Number.isFinite(Date.parse(work.turnAt))) return 'unknown';
  return Date.parse(work.turnAt) >= lastChildAt(work, cards) ? 'current' : 'stale';
}
// 대시보드는 'current'일 때만 차례 기록을 보인다(turnLabel).
export function isTurnCurrent(work, cards) {
  return turnState(work, cards) === 'current';
}

// 차례 칸이 사용자 행위자(isUserActor)이고 기록이 current인 열린 업무는 사용자 답을 기다리는 중이다(2026-10-23 놀고 있음 PR-1 B4a).
// stale·unknown은 해당하지 않는다: 옛 `@user`가 남은 업무가 영구 무경보가 되지 않게 지금처럼 owner로 돌린다.
export const USER_TURN_WAIT_TAG = '사용자 대기(차례 칸)';
export function userTurnWaitList(works, cards, env = process.env) {
  return (works ?? []).filter(w => w?.status === 'open' && isUserActor(w.turnOwner, env) && turnState(w, cards) === 'current')
    .map(w => ({ work: w.key, turnOwner: w.turnOwner, tag: USER_TURN_WAIT_TAG }));
}

// 감시는 시각이 없는 옛 기록(unknown)은 지금처럼 turnOwner를 따르고, 지난 기록(stale)은 역할 선택에서만 무효로 본다.
// turnOwner가 owner 자신이면 무효화해도 같은 역할이라 main과 같게 둔다(since가 owner 생성 시각으로 되돌아가면 세대 판정이 바뀐다).
// profiles: 역할별 시작 프로필(Map) 또는 그것을 돌려주는 함수. 하위가 없는 차례를 볼 때만 읽는다. 안 주면 하위 유무로만 가린다.
// 하위가 아직 없는 새 감독도 프로필이 conductor·super면 책임자다(byProfile). 상위가 @user인 최상위는 넣지 않는다:
// 그 알림은 kyle에게 가므로, 하위 없는 최상위를 새로 점검하면 kyle 알림이 는다.
// 놀고 있음 계산(idleWorkEntries)은 자기 소유 업무까지 이 함수로 하위 없는 감독의 몫을 가린다.
const MANAGER_PROFILES = ['conductor', 'super'];
export function isLeafSupervisor(role, parents, profiles) {
  return Boolean(parents?.has(role)) && ![...parents.values()].includes(role) && managesByProfile(role, parents, profiles);
}
function managesByProfile(role, parents, profiles) {
  if (!profiles || parents.get(role) === '@user') return false;
  return MANAGER_PROFILES.includes((typeof profiles === 'function' ? profiles() : profiles)?.get(role));
}
export function currentResponsibility(work, parents, cards = null, profiles = null) {
  const stale = turnState(work, cards) === 'stale' && work.turnOwner !== work.owner;
  const turn = stale ? undefined : work.turnOwner;
  const known = parents?.has(turn) && (turn === work.owner || [...parents.values()].includes(turn));
  const byProfile = !known && Boolean(parents?.has(turn)) && managesByProfile(turn, parents, profiles);
  if (known || byProfile) {
    // 인계 시각을 모르면(null) 모름으로 남긴다. 옛 turnAt으로 돌아가면 후임이 이전 세대로 숨는다.
    const turned = work.turnOwnedAt !== undefined ? work.turnOwnedAt : work.turnAt ?? work.at ?? null;
    return { role: turn, since: turn === work.owner ? laterOf(turned, work.ownedAt) : turned,
      ...(byProfile ? { byProfile } : {}) };
  }
  return { role: work.owner, since: work.ownedAt ?? null };
}

// 이 업무의 책임 대상 목록(역할, 시각). 지금 몫인 역할이 owner와 다르면 owner도 따로 본다.
// 감독 응답 감시 범위와 이전 세대 목록이 같은 목록으로 세대를 가른다.
export function responsibilityTargets(work, parents, cards = null, profiles = null) {
  const holder = currentResponsibility(work, parents, cards, profiles);
  return holder.role === work.owner ? [holder] : [{ role: work.owner, since: work.ownedAt ?? null }, holder];
}

// 중앙 카드의 담당도 과거 인계 기록을 따라간다. 이후 명시 재배정은 우선한다.
// 카드마다 원장 전체를 훑지 않도록 업무 owner와 같은 인계 목록 캐시를 쓴다(카드 수×원장 길이 → 원장 길이 1번, 2026-10-23 감시기 CPU 약 70%).
export function effectiveCardRole(card, entries, cards = null) {
  return cardHandovers(card, entries, cards).at(-1)?.to ?? card.role;
}
// card.role에서 card.at 뒤로 이 카드가 지나온 확정 인계 [{from, to, at}]. 연쇄 인계는 순서대로 이어진다.
export function cardHandovers(card, entries, cards = null) {
  const identity = Array.isArray(cards) ? taskIdentity(cards) : cards;
  let role=card.role;const hops=[];
  for(const e of transferredHandovers(entries)) if(e.from===role&&
    card.key&&e.taskIds?.some(id=>{
      if(typeof id!=='string')return false;
      const found=identity?.resolve(id);return identity?found.state==='resolved'&&found.key===card.key:id===card.key;
    })&&
    (!card.at||!e.t||Date.parse(e.t)>=Date.parse(card.at))) {
    hops.push({from:e.from,to:e.to,at:e.t??null});role=e.to;
  }
  return hops;
}

// 결과를 등록한 뒤 카드의 범위·저장소·담당이 바뀌어 그 결과가 낡았는가(12-25 F14·F17). 재발령·재오픈은 부르는 쪽이 따로 본다.
// 담당 차이는 등록 뒤 확정된 이 실행의 인계로 등록한 담당에서 지금 담당까지 이어질 때만 바뀐 것으로 보지 않는다.
// 재배정은 이어지지 않는다. 다만 새 발령 없이 담당만 바꾼 동안에도 changes는 낡지 않는다: 재배정만으로 반대 의견이
// 사라지면 머지 관문이 우회된다(2026-12-29 결정). 카드 단계(rallyStep)는 보지 않는다: 업무에 검수로 연결됐는데
// 카드 단계가 구현·수정인 실행도 관문은 검수로 센다. pass·implemented 등 다른 결과는 낡는다.
//  registered: 결과를 등록한 때의 {scope, role, repoPath}   stored: 저장된 마지막 카드
//  role: 인계를 반영한 지금 담당   reportedAt: 등록 시각
//  runs: 카드의 실행들(handovers = 확정 인계 [{from, to, at}], card-center)
export function changedSinceReport({registered, stored, role, runs, reportedAt}) {
  if (!registered) return false;
  if (['scope', 'repoPath'].some(name => registered[name] !== stored[name])) return true;
  if (!roleReassignedSinceReport({registered, stored, role, runs, reportedAt})) return false;
  return stored.result?.outcome !== 'changes';
}
// 결과를 등록한 뒤 확정 인계 없이 담당만 바뀌었는가. 받는 값은 changedSinceReport와 같다.
export function roleReassignedSinceReport({registered, stored, role, runs, reportedAt}) {
  if (!registered || registered.role === stored.role) return false;
  return !(runs ?? []).some(run => {
    let holder = registered.role, moved = false;
    for (const hop of run.handovers ?? []) {
      if (hop.from !== holder || Date.parse(hop.at) < Date.parse(reportedAt)) continue;
      holder = hop.to;moved = true;
    }
    return moved && holder === role;
  });
}
