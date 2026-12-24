// Why: 원문 참가자는 보존하고 확정 인계 이후의 우편 처리 책임만 계산한다.
export const isMailTransfer = entry => entry?.kind === 'handover' && entry.phase === 'transferred';

export const validTask = value => typeof value.taskId === 'string' && value.taskId &&
  (!value.executionKey || (typeof value.executionKey === 'string' &&
    (value.taskId === value.executionKey || value.taskId === value.executionKey.split('/').at(-1))));
export const explicitTaskKey = value => value.executionKey ||
  (typeof value.taskId === 'string' && value.taskId.includes('/') ? value.taskId : null);
// 원발령을 찾을 때 세는 줄: 발령·우편·완료와 확정 인계뿐이다. 저장(appendDomainLedger)과 모든 읽기 검증이 이 기준을 함께 쓴다.
// 계획·경보·알림 줄의 작업 주소까지 세면 저장은 받은 완료를 읽기가 거절해 원장 전체가 막힌다(2026-12-23).
export const COMPLETION_KINDS = ['send', 'dispatch', 'done'];
export const countsForCompletion = row => COMPLETION_KINDS.includes(row?.kind) || isMailTransfer(row);

// 짧은 작업 ID: 정식 주소의 끝 조각. 주소가 '/'로 끝나면 빈 글자도 바른 ID다. 문자열이 아니면 없다.
const shortTask = id => typeof id === 'string' && id ? id.split('/').at(-1) : null;
// 완료 기억을 풀 때 견주는 주소. full은 정식 주소이고, 저장소 없이 적은 완료는 빈 글자다.
// 카드 주소로 이미 투영한 줄(taskConnection)의 정식 주소는 카드가 붙인 것일 수 있어, 원래 저장소 없이 적었으면 빈 글자로 본다.
export function completionAddress(entry) {
  const given = entry.taskConnection && typeof entry.rawTaskId === 'string' ? entry.rawTaskId.includes('/') : true;
  const full = given && explicitTaskKey(entry) || '';
  return {short: shortTask(entry.taskId), full: typeof full === 'string' ? full : JSON.stringify(full)};
}
// 확정 인계가 푸는 이전 역할(from)의 완료를 찾는다. 완료는 실행과 함께 후임에게 넘어가므로, 같은 역할이 같은 주소로
// 다시 발령받아 낸 완료는 중복이 아니다. completionRequest와 같은 기준으로 센다.
//  - 같은 인계가 다시 저장돼도 한 번만 푼다.
//  - 짧은 ID로 적힌 인계는 그때까지 원장에 나온 정식 주소가 하나일 때만 그 주소로 본다. 둘 이상이면 풀지 않는다.
//    카드 목록이 아니라 원장으로 가린다. 카드만 두 장이고 원장에 한 주소뿐이면 원발령 판정은 넘어간 것으로 본다.
// 저장 순서대로 줄을 넘긴다. 돌려준 {short, full}마다 정식 주소가 full이거나 비어 있는 완료를 푼다.
export function createTransferReleases() {
  const transfers = new Set(), addresses = new Map();
  const learn = (short, full) => addresses.set(short, (addresses.get(short) ?? new Set()).add(full));
  return entry => {
    if (!isMailTransfer(entry) || !Array.isArray(entry.taskIds)) {
      if (countsForCompletion(entry) && validTask(entry)) {
        const {short, full} = completionAddress(entry);
        if (full) learn(short, full);
      }
      return [];
    }
    const ids = [...new Set(entry.rawTaskIds ?? entry.taskIds)].filter(id => shortTask(id) !== null);
    for (const id of ids) if (id.includes('/')) learn(shortTask(id), id);
    const transfer = entry.handoverId || JSON.stringify([entry.from, entry.to]);
    if (transfers.has(transfer)) return [];
    transfers.add(transfer);
    return ids.flatMap(id => {
      const short = shortTask(id), known = [...addresses.get(short) ?? []];
      if (id.includes('/')) return [{short, full: id}];
      return known.length > 1 ? [] : [{short, full: known[0] ?? ''}];
    });
  };
}
// 역할마다 이미 본 완료를 기억한다. 모든 줄을 observe로 넘기고, 완료는 add로 묻는다(첫 완료면 true, 중복이면 false).
export function createSeenCompletions() {
  const seen = new Map(), releases = createTransferReleases();
  const owner = (role, short) => JSON.stringify([role, short]);
  return {
    observe(entry) {
      for (const {short, full} of releases(entry)) {
        const done = seen.get(owner(entry.from, short));
        for (const [key, address] of done ?? []) if (address === '' || address === full) done.delete(key);
      }
    },
    add(entry, key) {
      const {short, full} = completionAddress(entry), at = owner(entry.role, short);
      if (!seen.has(at)) seen.set(at, new Map());
      if (seen.get(at).has(key)) return false;
      seen.get(at).set(key, full);
      return true;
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
