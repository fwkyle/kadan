// Why: 일이 남은 역할을 `kadan sleep --force`로 재우면, 그 역할이 owner인 열린 업무가 감시와 오늘 패널에 "할 일이 밀렸다"로 남는다.
// 재울 때 그 업무를 보류(hold)로 돌리고, 깨울 때 그 업무만 다시 연다(2026-12-03 kyle 보충 2).
// - 보류는 업무 상태 hold다(상한 없음). 대기 시각(--wait-until)은 24시간이 상한이라 여러 날 잠들면 조용히 풀린다.
// - 보류한 업무는 stop 사건의 sleepHeldWorks에 {key, revision(보류 뒤)}로 남는다. 깨울 때는 그 목록만 보고,
//   상태가 hold이고 실효 owner와 revision이 그대로인 업무만 연다. 재우기 전부터 보류였던 업무는 목록에 없어 건드리지 않는다.
// - 차례가 사용자인 업무는 보류하지 않는다(오늘 패널 '내 차례 대기'에서 사라지지 않게).
// - 업무가 open을 벗어나면 저장소가 기다리는 것(--waiting)과 대기 시각(--wait-until)을 비운다. 그래서 보류 전 유효한 값을 같은 목록에
//   함께 적고({key, revision, waiting?: {kind, label}, waitUntil?}) 다시 열 때 되살린다. 값이 없는 업무와 옛 기록은 {key, revision}뿐이다.
//   적은 시각(since·waitUntilSetAt)은 다시 연 시각이 된다(저장소가 쓸 때 정한다).
// - 업무의 nextAction은 건드리지 않는다. 표시는 변경 이유(note)와 stop 사건에만 남긴다.
// 비용: 한 번 치고 끝나는 명령에서만 돈다. 업무 목록 읽기 1번 + 카드 요약 읽기 1번(차례 판정) + 보류·풀기마다 저장 1번.
// 데이터가 10배면 읽기 두 번이 10배가 되고, 저장 횟수는 그 역할이 owner인 열린 업무 수에만 비례한다.
import {WorkStore} from './work-store.mjs';
import {CardStore} from './card-store.mjs';
import {buildCardCenter} from './card-center.mjs';
import {effectiveWorkOwner, withEffectiveOwner, turnState} from './handover-state.mjs';
import {isUserActor} from './actors.mjs';
import {resolveLedgerBy} from './ledger.mjs';
import {parseWaiting, writtenWaiting} from './work-waiting.mjs';
import {activeWaitUntil, parseWaitUntil} from './wait-until.mjs';
import {databaseIdentity, eventsSince, storageVersion} from './storage.mjs';
import {ledgerStreams} from './ledger-domains.mjs';

export const holdNote = role => `잠재움: ${role} — kadan wake ${role}로 깨우면 다시 열린다`;
export const unholdNote = role => `깨움: ${role} — 잠재움 보류 해제`;
export const revertNote = role => `잠재움 기록 실패: ${role} — 보류를 되돌림`;
const byKey = (a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

// 이 역할이 실효 owner인 열린 업무의 최신 판. 못 읽으면 던진다.
// 목록은 감시·stop이 owner를 셀 때 쓰는 listWatch다(2026-12-03 검수 dbf44dde-1): 실효 owner 판정은 이력의
// "마지막 담당 변경 시각"과 인계 시각을 견준다. 이력이 없는 목록(listLatest)은 최근 수정 시각을 담당 시각으로 잘못 읽어,
// 인계받은 업무를 한 번 갱신하면 옛 owner의 것으로 돌려주고 보류 저장 뒤에는 owner가 바뀐 것으로 오판한다.
export function ownedOpenWorksOf({home, role, entries, store = new WorkStore(home)}) {
  return store.listWatch().map(work => withEffectiveOwner(work, entries))
    .filter(work => work.status === 'open' && work.owner === role).sort(byKey);
}

// 차례가 사용자인가: 오늘 패널 '내 차례 대기'와 같은 조건이다(차례 칸이 사용자이고 그 기록이 마지막 하위 실행 뒤).
function userTurnKeys({home, works, entries, now}) {
  const candidates = works.filter(work => isUserActor(work.turnOwner));
  if (!candidates.length) return new Set();
  const summaries = new CardStore(home).listSummaries().map(card => ({...card, history: card.history ?? []}));
  const center = buildCardCenter({cards: summaries, entries, tree: [], runtimeKnown: false, now});
  const cards = new Map(center.cards.map(card => [card.key, card]));
  const linked = work => (work.executions ?? []).map(link => cards.get(link.key)).filter(Boolean);
  return new Set(candidates.filter(work => turnState(work, linked(work)) === 'current').map(work => work.key));
}

// 저장이 거절된 까닭을 문구가 아니라 다시 읽은 revision으로 가른다: 달라졌으면 그 사이 누가 고친 것이다.
function failureReason(store, key, expected) {
  try { return store.get(key).revision !== expected ? 'changed' : 'error'; } catch { return 'error'; }
}

// 보류하면 저장소가 비울 대기 칸 가운데 지금 유효한 것.
function waitCells(work, now) {
  const waiting = writtenWaiting(work), until = activeWaitUntil(work, now);
  return {...(waiting ? {waiting: {kind: waiting.kind, label: waiting.label}} : {}),
    ...(until === null ? {} : {waitUntil: new Date(until).toISOString()})};
}

// 보류한 업무를 다시 열며 적어 둔 대기 칸을 되살린다. 부르는 쪽이 상태 hold와 revision 일치를 이미 확인했다:
// 그 사이 누가 대기 칸을 새로 적었으면 revision이 달라 여기까지 오지 않으므로 새 값을 덮어쓰지 않는다.
// 지났거나 읽을 수 없는 값은 버린다. 저장소가 시계를 다시 보므로 그 직전에 대기 시각이 지나면 값 거절(exitCode 2)이 난다.
// 그때만 대기 시각을 빼고 한 번 더 연다(업무가 보류에 갇히지 않게). 다른 저장 오류는 그대로 던진다.
function reopenHeld(store, item, now, opts) {
  const {kind, label} = item.waiting ?? {};
  const waiting = typeof kind === 'string' && typeof label === 'string' ? `${kind}:${label}` : null;
  const fields = {status: 'open', ...(parseWaiting(waiting).ok ? {waiting} : {})};
  const save = extra => store.change(item.key, 'update', {...fields, ...extra}, {...opts, revision: item.revision});
  if (!parseWaitUntil(item.waitUntil, now).ok) return save({});
  try { return save({waitUntil: item.waitUntil}); }
  catch (error) {
    if (error?.exitCode !== 2) throw error;
    return save({});
  }
}

// 재울 때: works(ownedOpenWorksOf가 돌려준 것)를 보류로 돌린다. 던지지 않는다.
// 반환: {held: [{key, revision, waiting?, waitUntil?}], skipped: [{key, reason: user-turn|changed|error}]}
export function holdWorksForSleep({home, role, works, entries, now = Date.now(), by = resolveLedgerBy(),
  store = new WorkStore(home)}) {
  const held = [], skipped = [];
  if (!works.length) return {held, skipped};
  let userTurn;
  try { userTurn = userTurnKeys({home, works, entries, now}); }
  catch { return {held, skipped: works.map(work => ({key: work.key, reason: 'error'}))}; }
  for (const work of works) {
    if (userTurn.has(work.key)) { skipped.push({key: work.key, reason: 'user-turn'}); continue; }
    try {
      const saved = store.change(work.key, 'update', {status: 'hold'},
        {revision: work.revision, by, note: holdNote(role)});
      held.push({key: work.key, revision: saved.revision, ...waitCells(work, now)});
    } catch { skipped.push({key: work.key, reason: failureReason(store, work.key, work.revision)}); }
  }
  return {held, skipped};
}

// stop 사건을 쓰지 못했을 때: 방금 건 보류를 같은 조건(상태 hold·revision 그대로)으로 되돌려 본다. 못 되돌린 것을 돌려준다.
export function revertHolds({home, role, held, now = Date.now(), by = resolveLedgerBy(), store = new WorkStore(home)}) {
  const left = [];
  for (const item of held) {
    try {
      const current = store.get(item.key);
      if (current.status !== 'hold' || current.revision !== item.revision) throw new Error('바뀜');
      reopenHeld(store, item, now, {by, note: revertNote(role)});
    } catch { left.push(item); }
  }
  return left;
}

// 원장을 읽기 직전의 저장 위치. 읽은 뒤 붙은 줄을 잠금 안에서 가리는 데 쓴다. 못 얻으면 null이고, 그러면 풀지 않는다.
export function ledgerMark(home) {
  try { return {identity: databaseIdentity(home), version: storageVersion(home)}; }
  catch { return {identity: null, version: null}; }
}

// 업무 저장 잠금 안에서 부를 확인(KDN-TODO-039). 인계 확정은 업무 revision을 올리지 않아 저장 대조로는 못 잡는다.
// 인계 확정(원장 추가)과 업무 저장은 같은 SQLite 쓰기 잠금을 쓴다. 그래서 여기서 새 인계가 없으면 저장까지도 없다.
// 잠금 안에서는 since 뒤에 붙은 줄만 읽는다: 원장이나 지난 인계가 10배여도 쥐는 시간은 그대로다. 다른 잠금(인계·관계표)은
// 잡지 않으므로 서로 기다리는 길이 없다. 새 줄을 가릴 수 없으면(since 없음·DB 교체·1000줄 넘게 붙음) 다시 읽지 않고
// 던진다 — 업무는 보류로 남는다.
// 부르기 전에 지난 인계까지 따라간 owner가 role임을 확인한 업무에만 쓴다. 그래서 여기서는 role부터 새 인계만 이어 따라간다.
class OwnerChanged extends Error {}
function ownerStill({home, role, since}) {
  const transferred = entry => entry?.kind === 'handover' && entry.phase === 'transferred';
  return work => {
    const delta = since ? eventsSince(home, since) : null;
    if (!delta) throw new Error('원장을 읽은 뒤 붙은 줄을 확인하지 못함');
    const later = delta.rows.filter(row => row.stream === ledgerStreams.system)
      .map(row => JSON.parse(row.payload)).filter(transferred);
    if (later.length && effectiveWorkOwner({...work, owner: role}, later) !== role) throw new OwnerChanged('owner 바뀜');
  };
}

// 깨울 때: 마지막 stop의 sleepHeldWorks에 적힌 업무만 본다. 던지지 않는다.
// entries는 부르는 쪽이 풀기 직전에 다시 읽은 원장이어야 한다(그 사이 확정된 인계를 실효 owner에 반영한다).
// since는 그 읽기 직전의 ledgerMark다. 읽은 뒤 저장 전까지 확정된 인계는 저장 잠금 안에서 가린다(ownerStill).
// 기본값을 두지 않는다: 여기서 잡으면 읽은 뒤의 위치라 그 사이의 인계를 놓친다. 넘기지 않으면 열지 않고 error로 남긴다.
// 반환: {unheld: [key], skipped: [{key, reason, revision?, status?(not-held만)}]}
//   reason: not-held | owner-changed | changed | missing | error
// 판정 순서는 "보류 아님 → owner 바뀜 → revision 달라짐"이다. owner를 바꾸면 revision도 오르므로 revision을 먼저 보면 owner-changed가 나올 수 없다.
export function unholdWorksAfterWake({home, role, held, entries, since, now = Date.now(), by = resolveLedgerBy(),
  store = new WorkStore(home)}) {
  const unheld = [], skipped = [];
  const list = Array.isArray(held) ? held.filter(item => typeof item?.key === 'string') : [];
  if (!list.length) return {unheld, skipped};
  let latest;
  try { latest = new Map(store.listWatch().map(work => [work.key, work])); }
  catch { return {unheld, skipped: list.map(item => ({key: item.key, reason: 'error'}))}; }
  const check = ownerStill({home, role, since});
  for (const item of list) {
    const work = latest.get(item.key);
    if (!work) { skipped.push({key: item.key, reason: 'missing'}); continue; }
    if (work.status !== 'hold') {
      skipped.push({key: item.key, reason: 'not-held', revision: work.revision, status: work.status});
      continue;
    }
    if (withEffectiveOwner(work, entries).owner !== role) {
      skipped.push({key: item.key, reason: 'owner-changed', revision: work.revision});
      continue;
    }
    if (work.revision !== item.revision) {
      skipped.push({key: item.key, reason: 'changed', revision: work.revision});
      continue;
    }
    try {
      reopenHeld(store, item, now, {by, note: unholdNote(role), check});
      unheld.push(item.key);
    } catch (error) {
      if (error instanceof OwnerChanged) {
        skipped.push({key: item.key, reason: 'owner-changed', revision: work.revision});
        continue;
      }
      const reason = failureReason(store, item.key, work.revision);
      let revision = work.revision;
      try { revision = store.get(item.key).revision; } catch { /* 못 읽으면 앞의 값 */ }
      skipped.push({key: item.key, reason, revision});
    }
  }
  return {unheld, skipped};
}
