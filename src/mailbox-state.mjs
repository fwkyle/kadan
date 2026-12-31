import {isUserActor} from './actors.mjs';
import {createMailRouting} from './mail-routing.mjs';
import {createTaskCompletionChecker} from './ledger-domains.mjs';
import {createMailGenerations} from './mail-generation.mjs';
import {isGenerationExempt,firstReminderSent} from './mail-rule.mjs';
const views=new Set(['received','sent','to-reply','waiting']);
const canAct=(by,role)=>by===role||isUserActor(by);
const sameContext=(a,b)=>a.workKey===b.workKey&&a.executionKey===b.executionKey;
// 한 화면을 그리는 동안 같은 원장으로 여러 번 부른다(업무마다 workLetters 등). 우편 2만 건 규모에서 한 번에
// 0.5초라 대시보드 한 장이 12초 걸렸다(2026-09-24 실측). 같은 원장 배열·길이면 투영을 재사용하고,
// 부를 때마다 새 배열·새 객체를 돌려준다 — 부르는 쪽의 reverse·수정이 다른 호출에 번지지 않게.
const projections=new WeakMap();
// 기록용 알림(감시기 알림·자동 결과 통지)은 추가 알림 없이 원장에만 남긴다. 과거 자동 결과 통지는 필드가 없어 종류로 본다.
export const isNotificationOnly=e=>e.notificationOnly===true||e.systemGenerated==='task-completion';
// 사람이 처리할 미확인 우편: 읽음 미확인이면서 기록용 알림이 아닌 편지. inbox --unread와 화면 미확인 건수가 같이 쓴다.
// 이전 세대(같은 이름을 새 세션이 다시 쓰기 전) 앞으로 온 미확인은 현재 역할의 미확인이 아니다. mail-generation.mjs 참고.
export const isUnreadLetter=e=>e.read===false&&!isNotificationOnly(e)&&e.previousGeneration!==true;
// 답 대기 판독(2026-12-18 하나로 모음). 질문한 쪽 상태만 보는 셈과(isReplyWaiting) 답할 사람이 정해진 질문만 보는 셈(isAnswerWaiting)은
// 뜻이 달라 둘 다 둔다. 'resolved'(답 없이 닫힘)·'answered'·'cancelled'는 모두 대기가 아니다.
export const isReplyWaiting=letter=>letter?.replyStatus==='waiting';
export const countWaitingReplies=letters=>letters.filter(isReplyWaiting).length;
// 답을 기다리는 질문 우편: 답을 요청했고 답·취소·닫힘이 아직 없으며, 그 자체가 마지막 답이 아니고,
// 기록용 알림·자동 생성 우편이 아니고, 답할 사람이 정해진 것. 감시기·sleep·잠든 질문이 같은 조건을 쓴다.
export const isAnswerWaiting=letter=>letter?.expectReply===true&&letter.replyStatus==='waiting'&&
 !letter.replyFinal&&!letter.notificationOnly&&!letter.systemGenerated&&Boolean(letter.currentRecipient);
// 답 대기 닫기(mail-resolve): 답장 우편 없이 '답 없이 닫힘'으로 표시만 닫는다. 우편함 투영과 조회 캐시(mail-view.mjs)가
// 이 검증을 함께 써서 같은 결과를 낸다. canAct는 부르는 쪽의 사용자 판정(환경 포함)을 넘긴다. 맞지 않는 줄은 무시한다(실패 닫힘).
export const RESOLVE_WORK_ACTIONS=Object.freeze(['complete','cancel']);
const filled=value=>typeof value==='string'&&value.trim()!=='';
// 사람이 읽을 이유: 제어문자를 빈칸으로 바꾼 뒤 남는 글. 제어문자만 든 이유는 없는 것으로 본다(검수 96404b6d-5).
export const readableReason=value=>typeof value==='string'?value.replace(/[\x00-\x1f\x7f]/g,' ').trim():'';
export function validMailResolve(e,{parent,currentSender,currentRecipient,waiting,canAct:allowed}){
 if(!parent||parent.expectReply!==true||!waiting||e.role!==currentRecipient)return false;
 if(!filled(e.by)||!readableReason(e.reason))return false;
 if(e.mode==='manual')return allowed(e.by,currentRecipient);
 if(e.mode==='work-close')return filled(e.workKey)&&RESOLVE_WORK_ACTIONS.includes(e.workAction)&&(!parent.workKey||parent.workKey===e.workKey);
 // 인계로 묻는 쪽과 답할 쪽이 같은 역할이 된 질문(handover.mjs closeSelfQuestions). 그 순간 양쪽 담당이 정말 같을 때만 닫는다.
 if(e.mode==='handover')return filled(e.handoverId)&&currentSender===currentRecipient;
 return false;
}
// 닫힌 질문에 붙는 칸. finalReplyId는 두지 않는다(질문한 쪽에 '답이 왔다'로 보이지 않게).
export const resolvedFields=e=>({replyStatus:'resolved',cancelled:false,resolvedBy:e.by,resolvedMode:e.mode,resolvedReason:e.reason,
 ...(e.t?{resolvedAt:e.t}:{}),...(e.mode==='work-close'?{resolvedWorkKey:e.workKey,resolvedWorkAction:e.workAction}:{})});
// previousGenerations: 'exclude'면 이전 세대 미확인을 빼고, 'only'면 그것만 남긴다. 생략하면 거르지 않는다.
export function mailboxLetters(entries,role,{view='received',all=true,unread=false,previousGenerations}={}){
 if(entries.some(e=>e?.broken))throw new Error('원장 손상: 우편 상태 확인 불가');
 if(!views.has(view))throw new Error('우편 보기는 received/sent/to-reply/waiting만 지원합니다');
 let cached=projections.get(entries);
 if(!cached||cached.length!==entries.length){cached={length:entries.length,letters:projectLetters(entries)};projections.set(entries,cached);}
 return cached.letters.filter(e=>role===undefined||(['sent','waiting'].includes(view)?e.currentSender===role:e.currentRecipient===role))
 .filter(e=>previousGenerations==='only'?e.previousGeneration===true&&e.read===false&&!isNotificationOnly(e):previousGenerations!=='exclude'||!(e.previousGeneration===true&&e.read===false))
 .filter(e=>(!unread||(previousGenerations==='only'?e.read===false:isUnreadLetter(e)))&&(['waiting','to-reply'].includes(view)?e.replyStatus==='waiting':all||e.read!==true))
 .map(e=>({...e,replyRecipients:[...e.replyRecipients]}));
}
// 저장 순서로 한 번씩 순회한다. 읽음, 답변 종료, 실행 완료를 서로 합치지 않는다.
function projectLetters(entries){
 const sends=entries.filter(e=>e.kind==='send'),refs=new Map(),byId=new Map(),read=new Set(),claims=new Map();
 const routing=createMailRouting(),generations=createMailGenerations();
 // 감시 알림이 처음 sent된 시각. 받은 entries에 이미 들어 있는 사건만 쓰고 원장을 따로 읽지 않는다.
 const firstSent=firstReminderSent(entries);
 const completionReply=createTaskCompletionChecker(entries);
 for(const e of sends){
  if(e.mailId){if(byId.has(e.mailId))throw new Error('우편 원장 중복 mailId');byId.set(e.mailId,e);}
 }
 for(const [i,e] of entries.entries()){
  routing.apply(e,i);generations.apply(e,i);
  if(e.kind==='send'){
   routing.add(e,refs.get(e.replyTo),i);
   for(const ref of new Set([e.mailId,e.digest].filter(Boolean)))refs.set(ref,refs.has(ref)?null:e);
  }
  if(e.kind==='mail-read'){
   const parent=byId.get(e.mailId);
   const owner=routing.get(parent);
   if(owner&&e.role===owner.currentRecipient&&canAct(e.by,owner.currentRecipient))read.add(parent);
  }else if(e.kind==='mail-cancel'){
   const parent=byId.get(e.mailId);
   const owner=routing.get(parent);
   if(owner&&parent.expectReply===true&&e.role===owner.currentRecipient&&canAct(e.by,owner.currentSender)&&!claims.has(parent))claims.set(parent,{replyStatus:'cancelled',cancelled:true});
  }else if(e.kind==='mail-resolve'){
   const parent=byId.get(e.mailId);
   const owner=routing.get(parent);
   const resolved=owner&&validMailResolve(e,{parent,...owner,waiting:!claims.has(parent),canAct});
   if(resolved)claims.set(parent,resolvedFields(e));
  }else if(e.kind==='send'&&e.replyFinal===true){
   const parent=refs.get(e.replyTo);
   const owner=routing.get(parent);
   const validReply=e.systemGenerated==='task-completion'?completionReply(e,parent):parent&&sameContext(e,parent);
   if(owner&&parent!==e&&parent.expectReply===true&&routing.get(e).currentRecipient===owner.currentSender&&canAct(e.by,owner.currentRecipient)&&validReply&&!claims.has(parent))claims.set(parent,{replyStatus:'answered',cancelled:false,finalReplyId:e.mailId});
  }
 }
 return sends.map(e=>({
  ...e,currentRecipient:routing.get(e).currentRecipient,currentSender:routing.get(e).currentSender,
  replyRecipients:[...routing.get(e).senderRoles],
  // 현재 담당 이름의 새 세대가 편지(또는 마지막 인계) 뒤에 시작됐으면 이전 세대 소속이다.
  // 단, 받는 쪽이 꺼져 있어 저장만 된 새 우편(한 번도 못 넣음, 또는 새 대화가 뜬 뒤에 처음 넣음)은 이전 세대로 보지 않는다(2026-10-21 우편 단순화).
  previousGeneration:generations.isPrevious(routing.get(e).currentRecipient,routing.get(e).since)
   &&!isGenerationExempt(e,routing.get(e).currentRecipient,isUserActor,firstSent,generations.isPreviousAt),
  // 수신자 직접 ack가 있으면 그것을, 없으면 raw 창 전달 성공의 전달 읽음을 읽음 근거로 표시한다.
  read:read.has(e)||e.mailId&&e.deliveredRead===true?true:e.mailId?false:null,
  readKind:read.has(e)?'recipient-ack':e.mailId&&e.deliveredRead===true?'delivered-read':null,expectReply:e.expectReply===true,replyFinal:e.replyFinal===true,
  replyStatus:e.expectReply===true?'waiting':'not-requested',cancelled:false,...claims.get(e),
 }));
}
