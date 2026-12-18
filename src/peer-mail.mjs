import {waitingLetters} from './mailbox-queries.mjs';
import {isAnswerWaiting} from './mailbox-state.mjs';
import { effectiveCardRole, effectiveWorkOwner } from './handover-state.mjs';
import { isDescendant } from './hierarchy.mjs';
import { isSuperRole, superProfiles } from './super-role.mjs';

// 이름 접두사·cwd로 책임을 추측하지 않는다. start에 기록된 슈퍼 프로필을 쓰고, 프로필 기록이 없는 옛 역할만 사용자 직속 관계를 쓴다.
function peerClassifier(entries, parents) {
  let profiles;
  return (from, to) => {
    if (!from || !to || from === to || ['사람', '@user', 'watch', '비서'].includes(from)
      || ['사람', '@user', 'watch', '비서'].includes(to)) return false;
    const table = parents instanceof Map ? parents : new Map(Object.entries(parents ?? {}));
    profiles ??= superProfiles(entries);
    const isSuper = role => isSuperRole(role, table, profiles);
    return isSuper(from) && isSuper(to);
  };
}

// 비서가 --expect-reply로 물은 질문은 받는 감독(시작 기록의 프로필이 super·conductor)의 답할 책임이다.
// 받는 쪽이 비서인 질문과 프로필을 모르는 역할은 그대로 제외한다(모르면 안 함). 비서 자신은 책임자가 되지 않는다.
function secretaryAskClassifier(entries) {
  let profiles;
  return (from, to) => {
    if (from !== '비서' || !to || to === '비서') return false;
    profiles ??= superProfiles(entries);
    return ['super', 'conductor'].includes(profiles.get(to));
  };
}

export function isPeerSuperMail(entries, parents, from, to) {
  return peerClassifier(entries, parents)(from, to);
}

// 우편의 답변 대기를 임시 책임으로 계산한다. 실행 카드·업무 owner는 옮기거나 생성하지 않는다.
export function peerResponsibilities(entries, parents, works = [], cards = []) {
  const questions = waitingLetters(entries);
  // 과거가10배여도 한 호출 안에서는 프로필을 한 번만 읽는다. 호출 사이의 입력 변경은 다시 읽는다.
  const isPeer = peerClassifier(entries, parents);
  const isSecretaryAsk = secretaryAskClassifier(entries);
  return questions.filter(q => isAnswerWaiting(q) && q.mailId
    && (isPeer(q.currentSender, q.currentRecipient) || isSecretaryAsk(q.currentSender, q.currentRecipient))
    && parents.has(q.currentRecipient)).flatMap(q => {
    const original = works.find(w => w.key === q.workKey
      || (q.executionKey && w.executions?.some(e => e.key === q.executionKey)));
    if (original && original.status !== 'open') return [];
    const linked = works.filter(w => w.mailRefs?.some(ref => ref === q.mailId || ref === q.digest)
      && isDescendant(effectiveWorkOwner(w, entries), q.currentRecipient, parents));
    if (linked.some(w => w.status === 'hold')) return [];
    const activityRoles = linked.filter(w => w.status === 'open').flatMap(w =>
      w.executions.flatMap(e => {
        const card = cards.find(c => c.key === e.key);
        if (!card || card.status !== 'assigned') return [];
        const role = effectiveCardRole(card, entries);
        return role && isDescendant(role, q.currentRecipient, parents) ? [role] : [];
      }));
    return [{ kind: 'send', role: q.currentRecipient, taskId: `mail:${q.mailId}`, t: q.t,
      peerRequest: true, mailId: q.mailId, asker: q.currentSender, activityRoles,
      // 보낼 때 업무·실행 주소를 직접 붙였는가(그 업무·실행을 못 찾아도 붙인 것이다). 무업무 채팅 결정이 가리는 우편을 가르는 데 쓴다.
      attached: Boolean(q.workKey || q.executionKey),
      linkedWorkIds: linked.map(w => `work:${w.key}`) }];
  });
}
