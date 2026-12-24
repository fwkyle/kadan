// Why: 원문 참가자는 보존하고 확정 인계 이후의 우편 처리 책임만 계산한다.
export const isMailTransfer = entry => entry?.kind === 'handover' && entry.phase === 'transferred';

// 짧은 작업 ID: 정식 주소의 끝 조각. 문자열이 아니면 없다.
export const shortTask = id => typeof id === 'string' && id ? id.split('/').at(-1) : null;
// 확정 인계로 넘긴 역할(from)과 넘어간 짧은 작업 ID들. 넘긴 것이 없으면 null.
// 이전 역할의 완료 기억을 풀 때 쓴다. 완료는 실행과 함께 후임에게 넘어가므로, 같은 역할이 같은 주소로 다시 발령받아 낸
// 완료는 중복이 아니다. 짧은 ID로 넓게 풀어도 원본 사건에 있는 완료를 조회에 남길 뿐 답장 판정은 원본과 같다.
export function transferredTasks(entry) {
  if (!isMailTransfer(entry) || typeof entry.from !== 'string' || !Array.isArray(entry.taskIds)) return null;
  const ids = [...new Set(entry.taskIds.map(shortTask).filter(Boolean))];
  return ids.length ? {from: entry.from, ids} : null;
}
// 역할마다 이미 본 완료를 기억한다. 첫 완료면 true, 중복이면 false. 인계는 release로 넘긴 역할의 기억을 푼다.
export function createSeenCompletions() {
  const seen = new Map(), owner = (role, id) => JSON.stringify([role, id]);
  return {
    add(role, taskId, key) {
      const at = owner(role, shortTask(taskId)), keys = seen.get(at) ?? new Set();
      if (keys.has(key)) return false;
      seen.set(at, keys.add(key));
      return true;
    },
    release(entry) {
      const moved = transferredTasks(entry);
      for (const id of moved?.ids ?? []) seen.delete(owner(moved.from, id));
    },
  };
}

export function createMailRouting() {
 const letters=new Map(),transfers=new Map();
 const add=(entry,parent,at=0)=>{
  const source=letters.get(parent);
  // 늦게 저장된 답장은 원본 우편의 발신 책임만 이어받는다. 독립 새 우편은 그대로 둔다.
  const currentRecipient=source?.senderRoles.has(entry.role)?source.currentSender:entry.role;
  const state={currentRecipient,currentSender:entry.by,senderRoles:new Set([entry.by]),since:at};
  letters.set(entry,state);
  return state;
 };
 const apply=(entry,at=0)=>{
  if(!isMailTransfer(entry))return;
  const {from,to}=entry;
  if(typeof from!=='string'||!from.trim()||typeof to!=='string'||!to.trim()||from===to)
   throw new Error('우편 인계 역할 손상');
  const key=entry.handoverId||JSON.stringify([from,to]),previous=transfers.get(key);
  if(previous){
   if(previous.from!==from||previous.to!==to)throw new Error('우편 인계 책임 충돌');
   return; // 같은 확정 사건 재등장은 새 역할의 우편을 다시 가져가지 않는다.
  }
  transfers.set(key,{from,to});
  for(const state of letters.values()){
   if(state.currentRecipient===from){state.currentRecipient=to;state.since=at;}
   if(state.currentSender===from){state.currentSender=to;state.senderRoles.add(to);}
  }
 };
 return {add,get:entry=>letters.get(entry),apply};
}
