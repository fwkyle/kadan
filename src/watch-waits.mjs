// 답 대기와 열린 결정을 감시에 알려 주는 순수 함수 모음 (2026-11-02, 감독이 kyle 결정을 기다리는 동안의 정체 알림 반복 방지).
// 파일·원장을 읽지 않는다. 순회마다 한 번 읽은 결정 목록과 waits를 받아 메모리에서만 거른다.
import {taskIdentity} from './task-identity.mjs';

// 결정 목록을 못 읽은 것(null)과 열린 결정이 없는 것([])을 구분한다.
export const decisionList = raw => Array.isArray(raw) ? raw : null;

// 감독 requester가 kyle에게 올린 열린 결정. 거름 근거가 아니라 AI가 판단하는 문맥이다(업무가 달라도 싣는다).
export function openDecisionContext(decisions, requester) {
  if (decisions === null) return null;
  if (!requester) return [];
  return decisions.filter(d => d?.status === 'open' && d.requestedBy === requester).map(d => ({
    id: d.id, question: String(d.question ?? '').slice(0, 200), options: d.options, recommendation: d.recommendation,
    at: d.at, work: d.work || null, card: d.card ?? null
  }));
}

// AI 입력에 붙일 필드. 못 읽었으면 null과 읽지 못함 표시를 함께 싣는다.
export function decisionFields(decisions, requester) {
  const openDecisions = openDecisionContext(decisions, requester);
  return openDecisions === null ? {openDecisions: null, openDecisionsUnread: true} : {openDecisions};
}

// 카드 하나가 명확히 걸린 답 대기 항목. ids에 taskId·카드 key·카드 id·소속 업무가 들어 있어야 한다.
// asker가 있는 항목(질문 우편)은 그 실행의 작업자가 물은 것일 때만 센다: 작업자가 답할 쪽이면 작업자의 할 일이다.
export function waitsOfCard(waits, card, taskId, works, role) {
  const ids = new Set([taskId, card.key, card.id, ...(works ?? []).filter(w => (w.executions ?? []).some(x => x.key === card.key)).map(w => `work:${w.key}`)]
    .filter(Boolean));
  return (waits ?? []).filter(w => w.ids?.some(id => ids.has(id)) && (w.asker == null || w.asker === role));
}

// 대기 시간 상한 전용: 이 답 대기 항목이 그 실행의 타이머를 버릴 근거인가(waitsOfCard가 고른 항목을 다시 거른다).
// Why: waitsOfCard는 소속 업무 키와 짧은 카드 id로도 맞춘다. 한 업무에 실행이 이어지거나(구현 → 수정 → 재검수) 정식 주소가
// 다른 실행의 짧은 id가 같으면, 끝난 이전 실행에 걸린 미답 질문·결정 하나가 지금 실행의 멈춤을 계속 가렸다(2026-11-20 검수 세 번).
// 다른 소비자(정체·멈춤·AI 입력)의 결과는 그대로다.
//  - 우편·결정 항목은 그 항목의 정식 실행 키(execution: 전체 카드 key)가 이 실행의 정식 키와 정확히 같을 때만 근거다.
//    짧은 id·taskId 별칭·업무 키 일치는 쓰지 않는다. 실행 키 없이 업무에만 걸린 질문·채팅 결정은 근거가 아니다.
//  - 그 밖의 항목(사용자 차례·업무 대기 시각)은 업무 단위 대기라 그대로 근거다.
export function waitOfExecution(wait, executionKey) {
  if (wait.kind !== 'mail' && wait.kind !== 'decision') return true;
  return typeof executionKey === 'string' && wait.execution === executionKey;
}

// AI 입력용 요약(질문 본문은 싣지 않는다). 못 읽었으면 null.
export function waitFields(waits, waitsRead, card, taskId, works, role) {
  if (!waitsRead) return {waits: null, waitsUnread: true};
  return {waits: waitsOfCard(waits, card, taskId, works, role).map(w => ({kind: w.kind ?? 'user-turn', ref: w.ref ?? null, answerer: w.answerer}))};
}

// progress 후보에서 뺄 카드 key 집합. waits를 못 읽었으면 아무것도 빼지 않는다.
// 답 대기가 가리키는 주소(카드 key·id·taskId·소속 업무)에 걸리지 않는 카드는 건너뛴다. 판정은 waitsOfCard 그대로다.
// 카드와 업무가 10배면: 카드마다 업무 전부를 훑지 않고 각각 한 번씩만 훑어 약 10배에 그친다.
export function waitingCardKeys(cards, works, waits, waitsRead, roleOf) {
  const keys = new Set();
  if (!waitsRead || !waits?.length) return keys;
  const identity = taskIdentity(cards);
  const wanted = new Set(waits.flatMap(w => w.ids ?? []));
  const inWaitingWork = new Set((works ?? []).filter(w => wanted.has(`work:${w.key}`))
    .flatMap(w => (w.executions ?? []).map(x => x.key)));
  for (const card of cards) {
    const taskId = identity.taskIdFor(card);
    if (!inWaitingWork.has(card.key) && ![taskId, card.key, card.id].some(id => wanted.has(id))) continue;
    const role = roleOf(card);
    if (role && waitsOfCard(waits, card, taskId, works, role).length) keys.add(card.key);
  }
  return keys;
}
