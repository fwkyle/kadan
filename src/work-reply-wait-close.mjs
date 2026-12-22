// Why: 업무를 완료·취소해도 그 업무의 답 대기 질문이 'waiting'으로 남아 감시 '놀고 있음'·sleep 경고·대시보드
// '답할 것' 수에 쌓였다(2026-12-18, TODO:KDN-TODO-729). 마감이 저장된 뒤 그 업무가 직접 소유한 답 대기 우편에
// mail-resolve(mode: 'work-close')를 덧붙여 '답 없이 닫힘'으로 닫는다. 열린 업무·다른 업무·미연결 우편은 건드리지 않는다.
//
// 소유: (a) 우편의 workKey가 이 업무이고 실행 주소가 없거나 이 업무의 실행인 것, (b) workKey가 없고 작업 주소가
// 이 업무의 실행으로 풀리는 것. work mail로 참조만 건 우편(work.mailRefs — 본문 지문·여러 업무 공유·다른 업무 실행·
// 동료 슈퍼·비서의 외부 요청)은 넣지 않는다. 그 질문의 답할 책임은 이 업무 마감으로 끝나지 않는다
// (1라운드 검수 96404b6d-1~3·915a1ace-1).
//
// 비용: 후보는 마감 관문이 이미 읽은 원장·카드로 고르되 업무 기록의 쓰기 잠금이 풀린 뒤에 고른다(잠금 점유 증가 0,
// 915a1ace-2). 답을 요청한 우편이 원장에 하나도 없으면 우편 투영을 하지 않는다. 후보가 0건이면 추가 읽기·쓰기가 없다.
// 후보가 있을 때만 우편함 좁은 읽기 한 번과 업무 머리 줄 한 줄을 읽고 후보 수만큼 줄을 붙인다. 마감(CLI와 대시보드
// /works/complete|cancel 요청) 한 번에만 돌고 감시·대시보드 주기 경로에는 없다. 원장이 10배면 마감 한 번의 투영도 10배다.
import * as ledger from './ledger.mjs';
import {preparedTransaction, streamHeads} from './storage.mjs';
import {rowsAffect} from './ledger-delta.mjs';
import {mailboxLetters, isAnswerWaiting} from './mailbox-state.mjs';
import {taskIdentity} from './task-identity.mjs';

const REASONS = {complete:'업무 완료로 자동 닫힘', cancel:'업무 취소로 자동 닫힘'};
const LIST_MAX = 10;
// 우편의 실행 주소: workKey가 있으면 적힌 executionKey, 없으면 작업 주소를 카드로 푼 실행 키.
const executionOf = (letter, identity) => letter.workKey ? letter.executionKey ?? null
  : identity.resolve(letter.taskId, letter.executionKey).key ?? null;
// 이 업무가 직접 소유한 우편인가(위 (a)·(b)). executions는 이 업무의 실행 키 집합이다.
const owned = (letter, execution, workKey, executions) => letter.workKey
  ? letter.workKey === workKey && (!letter.executionKey || executions.has(letter.executionKey))
  : Boolean(execution) && executions.has(execution);

// 업무 마감 저장(쓰기 잠금) 뒤에 부른다. 던지지 않는다: 고르기에 실패하면 {error}를 돌려주고 마감은 그대로다.
// items는 원래 우편 순서(오래된 것부터)이고, 잠금 안 재확인에 쓸 실행 키를 함께 싣는다.
export function planReplyWaitClose(work, entries, cards) {
  try {
    if (entries.some(entry => entry?.broken)) throw new Error('원장 손상: 답 대기 모름');
    if (!entries.some(entry => entry?.kind === 'send' && entry.expectReply === true)) return {items:[]};
    const identity = taskIdentity(cards), executions = new Set((work.executions ?? []).map(x => x.key));
    return {items:mailboxLetters(entries).flatMap(letter => {
      if (!letter.mailId || !isAnswerWaiting(letter)) return [];
      const execution = executionOf(letter, identity);
      return owned(letter, execution, work.key, executions) ? [{mailId:letter.mailId, execution}] : [];
    })};
  } catch (error) {
    return {items:[], error:error.message};
  }
}

// 마감 저장 뒤(잠금 밖) 부른다. 던지지 않는다. 쓰기 직전 잠금 안에서 업무 기록이 마감한 그 판(closedRevision)
// 그대로인지(중간 reopen·실행 이동·재마감 차단), 우편이 여전히 답 대기이고 최신 업무의 실행에 속하는지 다시 보고,
// 인계 뒤의 현재 수신 책임자를 role로 적는다.
export function closeReplyWaits(home, plan, {workKey, action, by, closedRevision}) {
  if (plan?.error) return {closed:[], failed:[{mailId:null, reason:`답 대기 고르기 실패: ${plan.error}`}]};
  const items = plan?.items ?? [];
  if (!items.length) return {closed:[], failed:[]};
  try {
    return preparedTransaction(home, () => {
      const wanted = new Set(items.map(item => item.mailId));
      return new Map(mailboxLetters(ledger.readMailboxLedgerNarrow(home))
        .filter(letter => wanted.has(letter.mailId)).map(letter => [letter.mailId, letter]));
    }, letters => {
      const stream = `works/${workKey}/events.jsonl`, head = streamHeads(home, [stream]).get(stream);
      if (!head) throw new Error('업무 기록을 읽지 못해 닫지 않음');
      const work = JSON.parse(head.payload);
      if (!['done', 'cancelled'].includes(work.status)) throw new Error('마감 뒤 업무가 다시 열려 닫지 않음');
      if (closedRevision != null && work.revision !== closedRevision) {
        throw new Error(`마감 뒤 업무 기록이 바뀌어 닫지 않음(마감 판 ${closedRevision}, 지금 ${work.revision})`);
      }
      const executions = new Set((work.executions ?? []).map(x => x.key)), closed = [];
      for (const {mailId, execution} of items) {
        const letter = letters.get(mailId);
        // 그사이 답·취소·닫힘이 왔거나 이 업무 소속이 아니게 된 우편은 조용히 넘어간다.
        if (!letter || !isAnswerWaiting(letter) || !owned(letter, execution, workKey, executions)) continue;
        ledger.appendLedger({kind:'mail-resolve', role:letter.currentRecipient, mailId, by, mode:'work-close',
          workKey, workAction:action, reason:REASONS[action]}, home);
        closed.push({mailId, role:letter.currentRecipient});
      }
      return {closed, failed:[]};
    }, {affects:(rows, context) => rowsAffect(rows, context, { // 업무는 위에서 잠금 안에 다시 읽는다
      mails:[...items.map(item => item.mailId), ...[...context.value.values()].map(letter => letter.digest)]})});
  } catch (error) {
    return {closed:[], failed:items.map(({mailId}) => ({mailId, reason:error.message}))};
  }
}

// CLI가 stderr에 보이는 줄. 전체 목록은 JSON의 replyWaitClose에 있다.
export function replyWaitCloseLines(result) {
  const {closed = [], failed = []} = result ?? {}, lines = [];
  const listed = (items, text) => `${items.slice(0, LIST_MAX).map(text).join(', ')}` +
    `${items.length > LIST_MAX ? ` 외 ${items.length - LIST_MAX}통` : ''}`;
  if (closed.length) lines.push(`답 대기 ${closed.length}통 닫음(답 없이 닫힘): ${listed(closed, c => `${c.mailId}(${c.role})`)}`);
  if (failed.length) {
    lines.push(`답 대기 닫기 실패 ${failed.length}건(업무 마감은 기록됨): ` +
      `${listed(failed, f => `${f.mailId ?? '-'} — ${f.reason}`)}`);
    lines.push('  필요하면 받는 쪽이 직접: kadan inbox resolve <우편ID> --reason <이유>');
  }
  return lines;
}
