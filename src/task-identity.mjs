// Why: 같은 카드의 두 주소를 화면·감시·완료가 함께 해석한다. 저장 원문은 바꾸지 않는다.
import {createSeenCompletions} from './mail-routing.mjs';

// 저장소/카드ID가 정식 주소이며 짧은 ID는 유일할 때만 별칭이다.
// 같은 카드 배열은 주소 해석표가 같다. 감시 한 순회 안에서 소비자마다 다시 만들지 않는다.
// 배열 동일성이나 길이만 믿지 않는다: 카드 객체나 원소가 제자리에서 바뀔 수 있으므로 key·id 목록 자체를 비교해 무효화한다
// (같은 길이에서 주소만 바뀐 경우 옛 해석표를 쓰던 문제, 독립검수 F6).
const memo = new WeakMap();
const sameAddresses = (saved, cards) => {
  if (saved.cards.length !== cards.length) return false;
  for (let index = 0; index < cards.length; index++) {
    // 해석 결과가 카드 객체를 돌려주므로 원소가 다른 객체로 바뀐 경우도 무효다.
    if (saved.cards[index] !== cards[index] || saved.addresses[index * 2] !== cards[index].key
      || saved.addresses[index * 2 + 1] !== cards[index].id) return false;
  }
  return true;
};
export function taskIdentity(cards = []) {
  if (Array.isArray(cards)) {
    const hit = memo.get(cards);
    if (hit && sameAddresses(hit, cards)) return hit.identity;
    const identity = buildTaskIdentity(cards);
    memo.set(cards, {cards: [...cards], addresses: cards.flatMap(card => [card.key, card.id]), identity});
    return identity;
  }
  return buildTaskIdentity(cards);
}

function buildTaskIdentity(cards) {
  const keys = new Map(), ids = new Map();
  for (const card of cards) {
    keys.set(card.key, card);
    if (!ids.has(card.id)) ids.set(card.id, []);
    ids.get(card.id).push(card);
  }
  const taskIdFor = card => ids.get(card.id)?.length === 1 ? card.id : card.key;
  const resolve = (taskId, executionKey) => {
    const address = executionKey || taskId;
    // 과거 인계 줄의 taskIds에는 문자열이 아닌 원소가 섞일 수 있다. 어느 카드도 가리키지 않는 주소로 본다.
    const full = executionKey ? executionKey.includes('/') : typeof taskId === 'string' && taskId.includes('/');
    const matches = full ? (keys.has(address) ? [keys.get(address)] : []) : (ids.get(address) || []);
    if (matches.length !== 1) return {state:matches.length ? 'ambiguous' : full ? 'missing-address' : 'unregistered',
      taskId, candidates:matches.map(c => c.key),
      reason:matches.length ? '짧은 카드 ID가 여러 저장소에 있습니다. 정식 주소가 필요합니다.'
        : full ? '해당 정식 주소의 중앙 카드가 없습니다.' : '중앙 카드 미등록'};
    const card = matches[0];
    if (executionKey && taskId && taskId !== card.id && taskId !== card.key) return {state:'conflict',taskId,candidates:[],reason:'taskId와 executionKey가 다른 카드입니다.'};
    return {state:'resolved',taskId:taskIdFor(card),key:card.key,card};
  };
  const write = (taskId, executionKey) => {
    const found = resolve(taskId, executionKey);
    if (!['resolved','unregistered'].includes(found.state)) throw new Error(`기록 연결 실패: ${taskId} — ${found.reason}`);
    return found.key ? {taskId:found.taskId,executionKey:found.key,...(taskId!==found.taskId?{rawTaskId:taskId}:{})} : {taskId};
  };
  const projectEntry = entry => {
    if (entry?.kind === 'handover' && Array.isArray(entry.taskIds)) {
      // 줄인 주소만으로는 어느 저장소를 넘겼는지 알 수 없다. 투영한 줄을 다시 투영하는 쪽이 있어 원래 주소를 남긴다.
      const taskIds = entry.taskIds.map(id => resolve(id).taskId), rawTaskIds = entry.rawTaskIds ?? entry.taskIds;
      return {...entry, taskIds, ...(taskIds.some((id, index) => id !== rawTaskIds[index]) ? {rawTaskIds} : {})};
    }
    if (!entry?.taskId) return entry;
    const found = resolve(entry.taskId, entry.executionKey);
    return {...entry, taskId:found.taskId, rawTaskId:entry.rawTaskId ?? entry.taskId,
      ...(found.key ? {executionKey:found.key} : {}),
      taskConnection:{state:found.state, reason:found.reason, candidates:found.candidates}};
  };
  const project = entries => {
    const seen = createSeenCompletions();
    // 중복은 해석한 주소로 가리고, 인계가 푸는 완료는 원래 적힌 주소로 가린다(다른 읽기와 같은 기준).
    return entries.map(projectEntry).filter((entry, index) => {
      seen.observe(entries[index]);
      const key = projectedCompletionKey(entry);
      return key === null || seen.add(entries[index], key);
    });
  };
  return {resolve,write,project,projectEntry,taskIdFor};
}

// 별칭 해석 뒤에 최초 완료만 남긴다. 역할이 다르면 별개 실행이고, 확정 인계로 넘긴 실행은 넘긴 역할의 기억에서 지운다.
export function projectedCompletionKey(entry) {
  if (entry?.kind !== 'done' || !entry.role || !entry.taskId) return null;
  const connection = entry.taskConnection;
  const address = connection?.state === 'resolved' ? entry.executionKey
    : `${connection?.state}:${entry.taskId}:${entry.executionKey || ''}`;
  return `${entry.role}\0${address}`;
}

export const taskConnectionError = entry => Boolean(entry?.taskConnection && !['resolved','unregistered'].includes(entry.taskConnection.state));
export const taskEventKey = entry => taskConnectionError(entry) ? JSON.stringify(['unlinked',entry.taskId,entry.executionKey||'']) : entry.executionKey || entry.taskId;
