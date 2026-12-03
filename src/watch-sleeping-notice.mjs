// Why: 잠든 역할 앞으로 답을 기다리는 질문이 오면 묻는 쪽이 조용히 멈춘다. 자동으로 깨우지는 않는다
// (감시기는 AI 역할을 자동으로 띄우지 않는다). 대신 사용자가 보는 곳에 한 번 알린다(2026-12-03 [kyle] 결정:
// 디스코드가 아니라 맥 알림 + 오늘 패널). 오늘 패널 칸은 이 기록과 무관하게 상태에서 센다(dashboard-today.mjs).
//
// 약속(설계 문서 "PR-2 기대값 표" (라)):
//  - 같은 질문은 다시 알리지 않는다. 기준은 통 수가 아니라 우편 ID다: 이번 잠을 보고 보낸 알림 기록 줄들의
//    mailIds에 없는 질문이 하나라도 있을 때만 알린다. 깨우면(start) 잠든 역할이 아니고, 다시 재우면 새로 센다.
//    기록 줄은 어느 잠을 보고 보냈는지(sleepSeq: 그 세션의 수명 사건 순번, sleepAt: 그 잠재움 줄의 시각)를 담는다 —
//    알림을 보낸 뒤 기록하기 전에 깨웠다 다시 재워도, 앞 잠의 기록이 새 잠의 질문을 "이미 알림"으로 만들지 않는다.
//  - 맥 알림이 실패해도 기록 줄을 남기고(delivered: false) 그 질문으로는 다시 시도하지 않는다.
//  - 한 주기에 역할 이름 오름차순으로 3개 역할까지만 알린다(알림 호출이 하나씩 기다리므로 주기를 붙잡지 않게).
//    나머지는 기록이 없으니 다음 주기에 나간다.
// 비용: 원장을 읽지 않는다. 그 주기에 이미 읽은 원장 배열을 한 번 훑고(sleeping-questions.mjs), 잠든 역할이 있을 때만
// 답 대기 우편 목록(그 주기의 우편 상태표)을 본다. 원장이 10배면 그 한 번의 훑기가 10배다.
import {sleepingQuestionsOf, SLEEPING_NOTICE_KIND} from './sleeping-questions.mjs';

export const NOTICE_ROLES_PER_CYCLE = 3;

export function sleepingNoticeMessage({role, count, fresh}) {
  const added = fresh < count ? `(새 ${fresh}통)` : '';
  return `잠든 ${role} 앞으로 답을 기다리는 질문 ${count}통${added} — 깨우기: kadan wake ${role}`;
}

// 한 주기. notify(message) → 실패면 짧은 오류 글자, 성공이면 null. record(entry)는 원장에 한 줄을 쓴다.
// 던지지 않는다. 반환: 이번에 알림을 시도한 역할 [{role, delivered}].
// state: 그 주기에 이미 훑어 둔 결과(sleeping-questions.mjs scanSleeping). 없으면 여기서 훑는다.
export function sleepingNoticeTick({entries, state, notify, record, print = () => {}}) {
  const due = sleepingQuestionsOf(entries, undefined, state)
    .map(item => ({...item, fresh: item.mailIds.filter(mailId => !item.noticed.has(mailId))}))
    .filter(item => item.fresh.length > 0)
    .slice(0, NOTICE_ROLES_PER_CYCLE);
  const tried = [];
  for (const item of due) {
    let error = null;
    const message = sleepingNoticeMessage({role: item.role, count: item.count, fresh: item.fresh.length});
    try { error = notify(message) || null; }
    catch { error = '알림 호출 오류'; }
    if (error) print(`[watch] 잠든 역할 질문 알림 실패(${item.role}): ${error}`);
    try {
      record({kind: SLEEPING_NOTICE_KIND, by: 'watch', role: item.role, session: item.session,
        sleepSeq: item.sleepSeq, sleepAt: item.sleepAt, count: item.count,
        mailIds: item.mailIds, newMailIds: item.fresh, delivered: !error, ...(error ? {error: String(error)} : {})});
    } catch (failure) {
      // 알림은 이미 나갔다. 기록이 없으니 다음 주기에 한 번 더 나갈 수 있다(못 알리는 쪽보다 낫다).
      print(`[watch] 잠든 역할 질문 알림 기록 실패(${item.role}): ${failure?.message ?? failure}`);
    }
    tried.push({role: item.role, delivered: !error});
  }
  return tried;
}
