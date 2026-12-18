// Why: 업무를 완료·취소해도 그 업무의 답 대기 질문이 'waiting'으로 남아 감시 '놀고 있음'·sleep 경고·대시보드
// '답할 것' 수에 쌓였다(2026-12-18, TODO:KDN-TODO-729). 마감이 저장된 뒤 그 업무에 연결된 답 대기 우편에
// mail-resolve(mode: 'work-close')를 덧붙여 '답 없이 닫힘'으로 닫는다. 열린 업무·다른 업무·미연결 우편은 건드리지 않는다.
//
// 비용: 후보는 마감 관문이 이미 읽은 원장·카드로 고른다(workLetters가 같은 배열의 투영을 재사용). 후보가 0건이면
// 추가 읽기·쓰기가 없다. 후보가 있을 때만 우편함 좁은 읽기 한 번과 업무 머리 줄 한 줄을 읽고 후보 수만큼 줄을 붙인다.
// 마감 명령 한 번에만 돌고 감시·대시보드 주기 경로에는 없다. 원장이 10배면 후보 있는 마감 한 번의 좁은 읽기도 10배다.
import * as ledger from './ledger.mjs';
import {preparedTransaction, streamHeads} from './storage.mjs';
import {mailboxLetters, isAnswerWaiting} from './mailbox-state.mjs';
import {workLetters} from './work-mail.mjs';

const REASONS = {complete:'업무 완료로 자동 닫힘', cancel:'업무 취소로 자동 닫힘'};
const LIST_MAX = 10;
const linked = (letter, workKey) => !letter.workKey || letter.workKey === workKey;

// 마감 관문 안에서 부른다. 던지지 않는다: 고르기에 실패하면 {error}를 돌려주고 마감은 그대로 저장된다.
export function planReplyWaitClose(work, entries, cards) {
  try {
    return {mailIds:workLetters(work, entries, cards)
      .filter(letter => linked(letter, work.key) && letter.mailId && isAnswerWaiting(letter))
      // workLetters는 최근 것부터 준다. 닫기 줄은 원래 우편 순서(오래된 것부터)로 쓴다.
      .map(letter => letter.mailId).reverse()};
  } catch (error) {
    return {mailIds:[], error:error.message};
  }
}

// 마감 저장 뒤(잠금 밖) 부른다. 던지지 않는다. 쓰기 직전 잠금 안에서 업무가 여전히 끝나 있는지(중간 reopen 차단),
// 우편이 여전히 답 대기인지 다시 보고, 인계 뒤의 현재 수신 책임자를 role로 적는다.
export function closeReplyWaits(home, plan, {workKey, action, by}) {
  if (plan?.error) return {closed:[], failed:[{mailId:null, reason:`답 대기 고르기 실패: ${plan.error}`}]};
  const ids = plan?.mailIds ?? [];
  if (!ids.length) return {closed:[], failed:[]};
  try {
    return preparedTransaction(home, () => {
      const wanted = new Set(ids);
      return new Map(mailboxLetters(ledger.readMailboxLedgerNarrow(home))
        .filter(letter => wanted.has(letter.mailId)).map(letter => [letter.mailId, letter]));
    }, letters => {
      const stream = `works/${workKey}/events.jsonl`, head = streamHeads(home, [stream]).get(stream);
      if (!head) throw new Error('업무 기록을 읽지 못해 닫지 않음');
      if (!['done', 'cancelled'].includes(JSON.parse(head.payload).status)) {
        throw new Error('마감 뒤 업무가 다시 열려 닫지 않음');
      }
      const closed = [];
      for (const mailId of ids) {
        const letter = letters.get(mailId);
        // 그사이 답·취소·닫힘이 왔거나 다른 업무로 연결된 우편은 조용히 넘어간다(이미 대기가 아니다).
        if (!letter || !isAnswerWaiting(letter) || !linked(letter, workKey)) continue;
        ledger.appendLedger({kind:'mail-resolve', role:letter.currentRecipient, mailId, by, mode:'work-close',
          workKey, workAction:action, reason:REASONS[action]}, home);
        closed.push({mailId, role:letter.currentRecipient});
      }
      return {closed, failed:[]};
    });
  } catch (error) {
    return {closed:[], failed:ids.map(mailId => ({mailId, reason:error.message}))};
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
