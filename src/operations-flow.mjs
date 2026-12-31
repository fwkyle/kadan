import {workFollowup,elapsed} from './work-followup.mjs';
import {sameOrigin} from './remote-access.mjs';
import {DecisionStore,decisionSkipWarning} from './decisions.mjs';
import {stepGapWarnings,workGapWarning} from './decision-reader.mjs';
import {readLedgerState} from './ledger-domains.mjs';
import {corruptLedger,readLinkedLedgerRows} from './operations-flow-ledger.mjs';
import {classifyLedgerEntry} from './ledger.mjs';
import {taskIdentity} from './task-identity.mjs';
import {reportFloor} from './card-center.mjs';
import {workEntries,effectiveCardRole,cardHandovers,changedSinceReport,withEffectiveOwner} from './handover-state.mjs';
import {listFactsOf,listFactsFromHistory} from './card-list-facts.mjs';
import {workFactsOf} from './work-list-facts.mjs';
// 운영 흐름은 저장된 관계와 근거만 읽는다. 실행·업무·인수 상태를 쓰거나 추정하지 않는다.
import fs from 'node:fs';
import path from 'node:path';
import {storageMode,storageSnapshot,transaction,readStream} from './storage.mjs';
import {WorkStore} from './work-store.mjs';
import {workLetters} from './work-mail.mjs';
import {listPageSize} from './dashboard-inbox.mjs';
import {isMailTransfer} from './mail-routing.mjs';
import {withDashState, addressRows, sourceMark} from './dashboard-state-store.mjs';
import {Handover} from './handover.mjs';

const validKey=value=>typeof value==='string'&&/^[\p{L}\p{N}_-]+\/[\p{L}\p{N}_-]+$/u.test(value);
const failure=(message,status=503)=>Object.assign(new Error(message),{status});
const fields=(value,names)=>Object.fromEntries(names.map(name=>[name,value[name]??null]));
const ref=entry=>entry.ledgerRef;
const stamp=()=>new Date().toISOString();

// headsは現在値だけ。カード本文や他業務の変更履歴を読み込まない。
function heads(home,kind){
 if(storageMode(home)==='none')return [];
 const rows=transaction(home,db=>db.prepare('SELECT stream,seq,payload FROM heads WHERE stream GLOB ? ORDER BY stream').all(`${kind}/*/*/events.jsonl`).map(r=>({...r,value:JSON.parse(r.payload)})),{readOnly:true});
 return rows.map(({stream,seq,value})=>{
  if(!value||!validKey(value.key)||stream!==`${kind}/${value.key}/events.jsonl`||value.revision!==seq)throw failure('현재 기록의 주소·버전을 확인할 수 없습니다.');
  return value;
 });
}

// 주소는 출처와 저장 순번을 함께 보존한다. 날짜나 조회 위치를 원장 주소로 쓰지 않는다.
export function stateRows(state){
 return [...state.legacy.map((entry,i)=>({...entry,seq:i+1,ledgerRef:`ledger:legacy:${i+1}`})),
  ...state.ordered.filter(entry=>entry.kind!=='dispatch').map(entry=>({...entry,seq:state.legacy.length+entry._ledgerOrder,ledgerRef:`ledger:new:${entry._ledgerOrder}`}))];
}
// 대시보드 HTTP(목록·상세·우편 원문)만 조회 캐시의 대시보드 상태표를 쓴다. 단발 CLI(kadan work list/show)는 원본에서
// 연결된 줄만 읽고(operations-flow-ledger.mjs), 화면 수집은 이미 읽은 원장 상태를 넘긴다(둘 다 조회 캐시를 열지 않는다).
// read(view)는 캐시 잠금(withDashState) 안에서 같은 원본 시점의 storageSnapshot으로 불린다: 업무·카드·원장 행이 한 시점이다.
// 손상(broken·종류 없음)이 있거나 저장소가 없는 홈이면 null을 돌려 옛 경로(같은 오류·같은 값)를 쓰게 한다.
// 조회 캐시를 쓸 수 없으면(잠금 실패·저장 확정(COMMIT) 실패·쓰기 불가 .cache) 역시 null — main처럼 원본만 읽는 옛 경로로
// 값을 낸다. read 안의 오류(400·404·원장 손상)만 그대로 던진다.
function withOperationsView(home,read){
 if(storageMode(home)==='none')return null;
 let readError=null;
 try{
  return withDashState(home,view=>{
   if(view.operationsCorrupt)return null;
   try{return {value:storageSnapshot(home,()=>read(view))};}
   catch(error){readError=error;throw error;}
  });
 }catch(error){
  if(readError===error)throw error;
  return null;
 }
}
// 상세·원문이 업무 하나로 좁혀 읽을 출발 주소: 업무 키, 실행 주소, 그 실행 카드의 ID, 업무에 붙인 우편 참조.
function linkedSeeds(work,cards){
 const keys=work.executions.map(x=>x.key);
 return [work.key,...keys,...cards.filter(c=>keys.includes(c.key)).map(c=>c.id),...(work.mailRefs??[])];
}
function eventReader(home,state=null,given=null){
 const rows=given??stateRows(state??readLedgerState(home));
 if(rows.some(entry=>entry.broken||!entry.kind))throw failure(corruptLedger);
 return predicate=>rows.filter(predicate);
}

// 업무마다 감시 호출 사건 전체를 다시 거르지 않게, 실행 주소별 감시 호출 수를 한 번만 센다(업무 수 × 감시 호출 수 → 감시 호출 수).
// 작업 주소가 없는 호출과 주소를 풀지 못한 호출은 어느 실행에도 세지 않는다(바꾸기 전 식 `keys.has(resolve(...).key)`와 같다).
// 작업·실행 주소가 글이 아닌 줄(숫자 등)도 건너뛴다: 한 줄 때문에 후속 계산 전체가 예외로 끝났다(KDN-TODO-798).
const hasReadableAddress=e=>!!e.taskId&&typeof e.taskId==='string'&&(e.executionKey==null||typeof e.executionKey==='string');
export function watchCallCounts(watchCalls,identity){
 const counts=new Map();
 for(const e of watchCalls){
  if(!hasReadableAddress(e))continue;
  const key=identity.resolve(e.taskId,e.executionKey).key;
  if(key!==undefined)counts.set(key,(counts.get(key)??0)+1);
 }
 return counts;
}
// 실행마다 그 업무의 연결 사건을 다시 훑지 않게, 주소가 모호한(같은 카드 ID가 여러 저장소에 있는) 사건의 작업 ID를 업무마다 한 번만 모은다.
export function ambiguousTaskIds(events,identity){
 const ids=new Set();
 for(const e of events)if(identity.resolve(e.taskId,e.executionKey).state==='ambiguous')ids.add(e.taskId);
 return ids;
}

// 업무마다 결정 전체를 다시 거르지 않게, 결정을 업무 주소와 카드 주소로 한 번 묶고 업무에 걸린 것만 고르는 함수를 준다
// (업무 수 × 결정 수 → 결정 수 + 업무의 실행 수). 고른 결정과 순서는 바꾸기 전 식과 같다(업무나 실행 카드가 맞는 것, 목록 순서).
export function decisionLinks(decisions){
 const byWork=new Map(),byCard=new Map();
 const add=(map,key,item)=>{if(!map.has(key))map.set(key,[]);map.get(key).push(item);};
 for(const item of decisions.entries()){add(byWork,item[1].work,item);add(byCard,item[1].card,item);}
 return work=>{
  const found=new Map(byWork.get(work.key));
  for(const {key} of work.executions)for(const [at,decision] of byCard.get(key)??[])found.set(at,decision);
  return [...found].sort((a,b)=>a[0]-b[0]).map(([,decision])=>decision);
 };
}

function workAt(home,key){
 if(!validKey(key))throw failure('업무 주소는 저장소/업무ID입니다.',400);
 const work=new WorkStore(home).get(key);
 if(!['open','hold','done','cancelled'].includes(work.status))throw failure('업무 상태를 확인할 수 없습니다.');
 return work;
}

// given: 대시보드 목록이 캐시 잠금 안에서 넘긴 상태표 행({rows}). 호출자가 원장 상태(ledgerState)를 주면 그것을 쓴다.
// ledgerState가 null이면 부르는 쪽이 이미 읽기에 실패한 것이다(tree-wall). 다시 읽지 않고 모름으로 닫는다.
// narrowLedger: 단발 CLI(work list·show)만 켠다. 이 업무들에 연결된 줄만 원본에서 읽는다. 아무것도 없으면 전체 읽기다.
// readLinked: 그 줄을 읽는 방법. work show만 넘긴다(최근 통과 검수와 원장을 한 번에 읽는다).
function readFollowupSources(home,works,snapshot,given=null){
 const sources={cards:[],ledgerState:null,ledgerRows:null,decisions:[],decisionGaps:[],error:null};
 try{
  sources.cards=snapshot.cards??heads(home,'cards');
  if(given)sources.ledgerRows=given.rows;
  else if(snapshot.ledgerState===null)throw new Error(corruptLedger);
  else if(snapshot.narrowLedger)sources.ledgerRows=readLinkedLedgerRows(home,works,sources.cards,snapshot.readLinked);
  else sources.ledgerState=snapshot.ledgerState??readLedgerState(home);
  if(snapshot.decisionError)throw new Error(snapshot.decisionError);
  // 결정 목록을 받았어도 못 읽은 줄은 여기서 본다. 결정 기록이 바뀌지 않았으면 머리 줄만 확인한다(dashboard-decisions.mjs).
  const read=new DecisionStore(home).readList({dashboard:true,gaps:true});
  sources.decisions=snapshot.decisions??read.decisions;sources.decisionGaps=read.gaps;
 }catch{sources.error='후속 근거 조회 실패: 실행·결정 기록을 확인하세요.';}
 return sources;
}
function readAutomaticInputs(home,works){
 const values=new Map(works.map(w=>[w.key,[]]));
 try{
  if(!works.length||storageMode(home)==='none')return values;
  transaction(home,db=>{
   const streams=[...new Set(works.map(w=>`automatic-review/${w.key}/events.jsonl`))];
   const query=db.prepare(`SELECT e.stream,e.payload FROM json_each(?) wanted
    JOIN events e ON e.stream=wanted.value ORDER BY e.stream,e.seq`);
   for(const row of query.iterate(JSON.stringify(streams))){
    const key=row.stream.slice(17,-13),rows=values.get(key);
    if(rows instanceof Error)continue;
    try{rows.push(JSON.parse(row.payload));}catch(error){values.set(key,error);}
   }
  },{readOnly:true});
 }catch(error){for(const key of values.keys())values.set(key,error);}
 return values;
}
// 원본 확보만 같은 snapshot 안에서 한다. 관계 색인·상태 판정은 DB를 닫은 다음 계산한다.
// given: 대시보드 목록이 캐시 잠금 안에서 넘긴 상태표 행. 화면 수집(tree-wall)은 넘기지 않으며 조회 캐시를 열지 않는다.
export function readOperationsFlowInputs(home,works,snapshot={},given=null){
 const sources=readFollowupSources(home,works,snapshot,given),histories=new Map();
 const known=completeEntries(sources.cards);
 const read=stream=>{try{return executionEntry(readStream(home,stream));}catch(error){return error;}};
 for(const key of new Set(works.flatMap(w=>w.executions.map(e=>e.key)))){
  histories.set(key,known.get(key)??read(`cards/${key}/events.jsonl`));
 }
 // 업무 사실을 든 행은 이력을 다시 읽지 않는다. 사실도 이력도 없는 행만 원본에서 읽는다.
 const captured=works.map(work=>work.history||work.workFacts?work:
  {...work,history:readStream(home,`works/${work.key}/events.jsonl`)});
 const automatic=readAutomaticInputs(home,works);
 const transfers=transfersOf(sources);
 return {sources,histories,automatic,works:captured,transfers,
  supervisorFollowups:readSupervisorFollowups(home,captured,automatic,transfers)};
}
// 확정된 인계. 이미 읽은 원장 행에서 고른다(다시 읽지 않는다). 10배여도 메모리의 행을 한 번 거르고 인계 수만큼만 남긴다.
// 손상된 줄이 있으면 eventReader처럼 아무 인계도 쓰지 않는다(목록·후속·상세가 함께 저장된 책임으로 닫힌다).
// sources.error는 보지 않는다: 결정 기록만 못 읽어도 켜지는데, 그때 원장은 온전하다. 원장을 못 읽었으면 행이 없어 빈 목록이다.
function transfersOf({ledgerRows,ledgerState}){
 let parts;
 if(ledgerRows)parts=[ledgerRows];
 else parts=[ledgerState?.legacy??[],ledgerState?.ordered??[]];
 const transfers=[];
 for(const rows of parts)for(const entry of rows){
  if(entry?.broken||!entry?.kind)return [];
  if(isMailTransfer(entry))transfers.push(entry);
 }
 return transfers;
}
// 그 시각에 책임이던 감독. 인계 전에 선임이 남긴 처리도, 인계 뒤에 후임이 남긴 처리도 감독의 처리다.
const ownerWhen=(work,at,transfers=[])=>withEffectiveOwner(work,
 transfers.filter(e=>!(Date.parse(e.t)>Date.parse(at)))).owner;
const handledBySupervisor=(work,terminalAt,transfers)=>h=>Date.parse(h.at)>Date.parse(terminalAt)&&
 ['update','complete','cancel'].includes(h.action)&&h.by===ownerWhen(work,h.at,transfers);
// 자동 전달이 멈추고 감독의 판단을 기다리는 상태.
const AUTOMATIC_STOPS=['pass','gate','boundary','limit','exception'];
// 자동 왕복이 끝난 뒤 담당 감독이 처음 남긴 갱신·완료·취소 시각. 종결 시각과 현재 담당에 따라 달라지는 조회라
// 사실로 들 수 없어, 읽기 snapshot 안에서 그 업무 이력만 흘려 읽어 시각 하나만 남긴다(이력은 보관하지 않는다).
function terminalAtOf(rows){
 const automatic=rows.at(-1)||null;
 return {automatic,terminalAt:rows.find(e=>e.current?.key===automatic?.current?.key&&
  AUTOMATIC_STOPS.includes(e.status))?.at||null};
}
function readSupervisorFollowups(home,works,automaticByWork,transfers){
 const found=new Map();
 for(const work of works){
  const rows=automaticByWork.get(work.key);
  if(!rows||rows instanceof Error||!rows.length)continue;
  const {automatic,terminalAt}=terminalAtOf(rows);
  if(!automatic||!AUTOMATIC_STOPS.includes(automatic.status)||!terminalAt)continue;
  // 관문은 열린 업무가 답을 기다리는 동안이라, 요약을 수집할 때마다 이력을 통째로 읽지 않는다. 처리 시간은 이력을 든 상세에서만 잰다.
  if(automatic.status==='gate'&&!work.history)continue;
  try{
   const history=work.history??readStream(home,`works/${work.key}/events.jsonl`);
   found.set(work.key,history.find(handledBySupervisor(work,terminalAt,transfers))?.at);
  }catch{/* 읽기 실패는 아래 followupFor가 옛 방식으로 다시 시도해 같은 오류를 낸다 */}
 }
 return found;
}
function followupContext(home,{sources}){
 const context={cards:[],read:null,decisions:[],error:null};
 // 원장 원본을 못 읽었으면(sources.error) 다시 읽지 않고 모름으로 둔다(바깥 snapshot 안 재조회 금지).
 try{context.cards=sources.cards;
  if(!sources.ledgerState&&!sources.ledgerRows)throw new Error(sources.error??'원장 없음');
  context.read=eventReader(home,sources.ledgerState,sources.ledgerRows);
  context.watchCalls=context.read(e=>e.kind==='watch-ai-call');
  // 업무마다 원장 전체를 훑지 않게 우편·완료와 인계 사건을 한 번만 골라 둔다(순서는 그대로 유지된다).
  context.sendDone=context.read(e=>['send','done'].includes(e.kind));
  context.transfers=context.read(e=>e.kind==='handover');
  context.identity=taskIdentity(context.cards);
  context.byKey=new Map(context.cards.map(c=>[c.key,c]));
  context.histories=completeEntries(context.cards);
  const index=(entries,keys)=>{
   const result=new Map();
   for(const entry of entries)for(const key of new Set(keys(entry))){
    if(!result.has(key))result.set(key,[]);result.get(key).push(entry);
   }
   return result;
  };
  context.byAddress=index(context.sendDone,e=>[e.executionKey,e.taskId]);
  context.watchCallsByKey=watchCallCounts(context.watchCalls,context.identity);
  context.transfersByKey=index(context.transfers,e=>Array.isArray(e.taskIds)
   ?e.taskIds.filter(id=>typeof id==='string').map(id=>context.identity.resolve(id).key):[null]);
  context.linkedDecisions=decisionLinks(sources.decisions);
  context.decisions=sources.decisions;context.decisionGaps=sources.decisionGaps;context.error=sources.error;}
 catch{context.error='후속 근거 조회 실패: 실행·결정 기록을 확인하세요.';}
 return context;
}
function supervisorFollowupAt(work,terminalAt,context){
 const captured=context.supervisorFollowups?.get(work.key);
 if(captured!==undefined)return captured;
 return (work.history||[]).find(handledBySupervisor(work,terminalAt,context.transfers))?.at;
}
// 카드의 후속 담당(resolutionOwner)을 적은 시각. 카드에는 마지막 갱신 시각만 있어, 인계 뒤에 다른 칸만 고친 카드는 이력에서 찾는다.
// 상태·활동이 바뀐 줄은 담당도 새로 적은 것이다(card-store.mjs update). 이력을 못 읽으면 마지막 갱신 시각이다(더 따라가지 않는 쪽).
// 데이터가 10배면? 원장은 읽지 않는다. 확정된 인계로 떠난 이름이 남은 채 그 뒤에 고친 카드만 그 카드 이력 하나를 읽는다.
function resolutionOwnerAt(home,card,transfers){
 const name=card.resolutionOwner;
 const left=e=>e.phase==='transferred'&&e.from===name&&Date.parse(e.t)<Date.parse(card.at);
 if(!name||!transfers.some(left))return card.at;
 try{
  // 카드를 읽은 뒤에 붙은 줄은 빼고, 읽은 그 시점까지의 이력으로만 본다.
  const rows=readStream(home,`cards/${card.key}/events.jsonl`).filter(row=>row.revision<=card.revision);
  return rows.findLast((row,i)=>['resolutionOwner','status','activity'].some(k=>row[k]!==rows[i-1]?.[k]))?.at??card.at;
 }catch{return card.at;}
}
function followupFor(home,work,executions,context,now=stamp()){
 let automatic=null,error=context.error,terminalAt=null;
 try{
  const rows=context.automatic?.get(work.key)??
   readStream(home,`automatic-review/${work.key}/events.jsonl`,{optional:true});
  if(rows instanceof Error)throw rows;
  automatic=rows.at(-1)||null;
  terminalAt=rows.find(e=>e.current?.key===automatic?.current?.key&&
   AUTOMATIC_STOPS.includes(e.status))?.at||null;
 }
 catch{error='자동 왕복 기록 조회 실패';}
 // 목록은 문맥에서 한 번 묶은 표로 고른다. 표가 없는 문맥(상세·시험·원장을 못 읽은 목록)은 예전처럼 직접 거른다.
 const decisions=context.linkedDecisions?.(work)
  ??context.decisions.filter(d=>d.work===work.key||work.executions.some(c=>c.key===d.card));
 const transfers=context.transfers??[];
 const followup=workFollowup(work,executions.map(c=>({...c,resolutionOwnerAt:resolutionOwnerAt(home,c,transfers)})),
  {automatic,decisions,error,transfers,decisionGap:workGapWarning(context.decisionGaps??[],work),
   stepGap:stepGapWarnings(context.decisionGaps??[],work)});
 const identity=context.identity||taskIdentity(context.cards||[]),keys=new Set(work.executions.map(x=>x.key));
 // 목록(operationsFlowSummaries)은 문맥에서 한 번 센 표를 더한다. 표가 없는 문맥(상세·시험)은 예전처럼 직접 거른다.
 const linkedWatchCalls=context.watchCallsByKey?[...keys].reduce((n,key)=>n+(context.watchCallsByKey.get(key)??0),0)
  :context.watchCalls?context.watchCalls.filter(e=>hasReadableAddress(e)&&keys.has(identity.resolve(e.taskId,e.executionKey).key)).length:null;
 const workFacts=workFactsOf(work),opened=workFacts.opened,ended=workFacts.ended;
 const terminal=['done','cancelled'].includes(work.status);
 const cycles=Math.max(0,...work.executions.filter(c=>['implementation','fix','review'].includes(c.phase)).map(c=>Number(c.round)||0));
 return {followup,decisions,automatic:automatic?fields(automatic,['status','terminal','round','at','reason','notification']):null,
  timing:{openedAt:opened?.at||null,closedAt:terminal?ended?.at||null:null,elapsedMs:elapsed(opened?.at,terminal?ended?.at:now),
   pending:!terminal,cycles,linkedWatchCalls,watchCost:null,completionConfirmationMs:null,actualWorkMs:null,
   supervisorFollowupMs:automatic&&AUTOMATIC_STOPS.includes(automatic.status)?elapsed(terminalAt,supervisorFollowupAt(work,terminalAt,context)):null}};
}

// 목록도 본문을 열지 않고 같은 실행·결정 기록을 한 번만 읽는다.
export function operationsFlowSummaries(home,works,snapshot={}){
 if(!works.length)return new Map();
 const inputs=snapshot.inputs??storageSnapshot(home,()=>readOperationsFlowInputs(home,works,snapshot));
 const context=followupContext(home,inputs),now=stamp();
 context.automatic=inputs.automatic;context.histories=inputs.histories;context.supervisorFollowups=inputs.supervisorFollowups;
 return new Map(inputs.works.map(stored=>{
   const work=withEffectiveOwner(stored,context.transfers??[]);
   let records=null;
   if(context.read){
    const keys=new Set(work.executions.map(x=>x.key));
    const ids=new Set([...keys].map(key=>context.byKey.get(key)?.id).filter(id=>id!==undefined));
    const events=new Set(),handovers=new Set(context.transfersByKey.get(null)??[]);
    for(const address of new Set([...keys,...ids])) {
     for(const e of context.byAddress.get(address)??[]) {
      if((!e.workKey||e.workKey===work.key)&&
         (keys.has(e.executionKey)||keys.has(e.taskId)||ids.has(e.taskId)))events.add(e);
     }
    }
    for(const key of keys)for(const e of context.transfersByKey.get(key)??[])handovers.add(e);
    records={events:[...events].sort((a,b)=>a.seq-b.seq),handovers:[...handovers].sort((a,b)=>a.seq-b.seq)};
    records.ordered=[...records.events,...records.handovers].sort((a,b)=>a.seq-b.seq);
    records.ambiguousIds=ambiguousTaskIds(records.events,context.identity);
    records.byExecution=new Map();
    for(const e of workEntries(records.ordered,context.identity)) {
     if(e.taskConnection?.state!=='resolved'||!e.role)continue;
     if(!records.byExecution.has(e.executionKey))records.byExecution.set(e.executionKey,[]);
     records.byExecution.get(e.executionKey).push(e);
    }
   }
   const executions=work.executions.map(link=>executionModel(home,link,context.cards,records,context.identity,context.histories));
   // effectiveOwner: 확정된 인계를 따라간 지금 책임 감독. followup.owner는 다음에 움직일 사람이라 다를 수 있다.
   return [work.key,{...followupFor(home,work,executions,context,now),effectiveOwner:work.owner}];
 }));
}
// 목록: 후속 판정 재료(ROW.work — 실행 주소가 있는 send·done, 인계, 감시 호출; 일반 우편은 읽지 않는다)의 주소만
// 캐시 잠금 안에서 모으고, 본문·업무·실행 이력은 잠금 밖 원본 snapshot에서 읽는다(indexInputs). 판정 계산도 잠금 밖이다.
// 데이터가 10배면? 업무 연결 사건 수에 비례(일반 우편 수와 무관). 잠금 시간은 따라잡기 + 주소 SQL이다.
export function operationsFlowIndex(home){
 const value=storageMode(home)==='none'?null:indexInputs(home);
 return value?indexBody(home,value):storageSnapshot(home,()=>{
   const works=heads(home,'works');
   return indexBody(home,{works,inputs:works.length?readOperationsFlowInputs(home,works):null});
  });
}
// 캐시 쓰기 잠금은 따라잡기와 목록 재료의 원문 주소 모으기(SQL 한 번)에만 쓴다. 본문·업무·실행 이력은 잠금을 놓은 뒤
// 새 원본 snapshot에서 읽되, 그 snapshot의 원본 상태 표식이 잠금 안에서 본 것과 같을 때만 쓴다. 표식은 파일 식별값·
// 마지막 사건 번호·끝 사건 1줄과 원장 흐름마다 머리 줄의 지문이다(모두 기본키 조회, dashboard-roles.mjs ledgerPrint와 같은 식).
// 같은 끝 번호로 덮어쓴 제자리 복원도 잡는다. 끝 줄·머리 줄이 모두 같고 중간 줄만 바뀐 복원은 놓친다.
// 사건은 지우거나 고치지 못하므로(삭제 금지 트리거) 같은 상태면 같은 주소의 원문이 같다 — 한 시점 읽기와 같은 값이다.
// 그 사이 새 사건이 붙으면 다시 모은다(3번). 그래도 어긋나면 잠금 안에서 한 번에 읽는다(느리지만 같은 값).
// 데이터가 10배면? 잠금 시간은 따라잡기 + 주소 SQL(목록 재료 행 수 비례, 수십 ms), 본문 읽기는 잠금 밖에서 행 수 비례.
function indexInputs(home){
 const mark=db=>sourceMark(home,db);
 for(let attempt=0;attempt<3;attempt++){
  let plan;
  try{
   plan=withDashState(home,(view,{source})=>view.operationsCorrupt?{corrupt:true}
    :{refs:view.workRefs(),legacyCount:view.legacyCount,mark:mark(source)});
  }catch{return null;} // 조회 캐시를 못 쓰면 옛 경로(원본만 읽기)
  if(!plan||plan.corrupt)return null;
  const out=storageSnapshot(home,db=>{
   if(mark(db)!==plan.mark)return null;
   const works=heads(home,'works');
   const rows=addressRows(db,plan.refs,plan.legacyCount);
   return {works,inputs:works.length?readOperationsFlowInputs(home,works,{},{rows}):null};
  });
  if(out)return out;
 }
 return withOperationsView(home,view=>{
  const works=heads(home,'works');
  return {works,inputs:works.length?readOperationsFlowInputs(home,works,{},{rows:view.workRows()}):null};
 })?.value??null;
}
// 책임 감독은 책임이 붙은 시각을 아는 inputs.works로 계산한다. 현재 기록(heads)에는 그 시각이 없다.
function indexBody(home,{works,inputs}){
 {
  const summaries=operationsFlowSummaries(home,works,{inputs});
  const rows=(inputs?.works??[]).map(w=>withEffectiveOwner(w,inputs.transfers)).map(w=>({
   ...fields(w,['key','title','owner','status','at','revision']),
   followup:fields(summaries.get(w.key).followup,['state','label','owner','next','at'])}));
  return {collectedAt:stamp(),works:rows.sort((a,b)=>String(b.at).localeCompare(String(a.at)))};
 }
}

function linkedRecords(home,work,cardHeads,read=eventReader(home)){
 const keys=work.executions.map(x=>x.key);
 const identity=taskIdentity(cardHeads);
 const ids=[...keys,...cardHeads.filter(c=>keys.includes(c.key)&&identity.resolve(c.id).key===c.key).map(c=>c.id)];
 const eventIds=[...keys,...cardHeads.filter(c=>keys.includes(c.key)).map(c=>c.id)];
 const mailRefs=work.mailRefs;
 const seed=read(e=>['send','done'].includes(e.kind)&&(e.workKey===work.key||keys.includes(e.executionKey)||eventIds.includes(e.taskId)||mailRefs.includes(e.mailId)||mailRefs.includes(e.digest))||e.kind==='handover'&&e.taskIds?.some(id=>ids.includes(id)));
 // 우편 책임은 카드 연결이 없는 인계와 여러 차례의 후임 이전도 따른다.
 const candidates=new Map([...seed,...read(isMailTransfer)].map(e=>[e.seq,e]));
 const connected=e=>(!e.workKey||e.workKey===work.key)&&(!e.executionKey||keys.includes(e.executionKey));
 let letters=[];
 for(;;){
  const entries=[...candidates.values()].sort((a,b)=>a.seq-b.seq);
  const safeRefs=mailRefs.filter(id=>entries.filter(e=>e.kind==='send'&&(e.mailId===id||e.digest===id)).length===1);
  letters=workLetters({...work,mailRefs:safeRefs},entries,cardHeads).filter(connected);
  const refs=[...new Set(letters.flatMap(e=>[e.mailId,e.digest]).filter(Boolean))];
  const extra=refs.length?read(e=>e.kind==='send'&&(refs.includes(e.replyTo)||refs.includes(e.mailId)||refs.includes(e.digest))||['mail-read','mail-cancel','mail-resolve'].includes(e.kind)&&refs.includes(e.mailId)):[];
  const before=candidates.size;for(const e of extra)candidates.set(e.seq,e);
  if(candidates.size===before)break;
 }
 const handoverIds=[...new Set(seed.filter(e=>e.kind==='handover').map(e=>e.handoverId))];
 const handovers=handoverIds.length?read(e=>e.kind==='handover'&&handoverIds.includes(e.handoverId)):[];
 return {watchCalls:read(e=>e.kind==='watch-ai-call'),events:seed.filter(e=>['send','done'].includes(e.kind)&&connected(e)),letters,handovers,ids};
}

// 실행 이력은 사실로 들고 간다: 이력 전체 대신 순번 연속성·원래 끝 행·전환·최초 결과 당시 값만 쓴다.
const executionEntry=rows=>({facts:listFactsFromHistory(rows)});
// 이력 길이가 revision과 같고 모든 행 번호가 이어진 카드만 다시 읽지 않고 재사용한다(명시적 판정 사실).
function completeEntries(cards){
 const entries=new Map();
 for(const c of cards){const facts=listFactsOf(c);
  if(facts.n===c.revision&&facts.contiguous&&facts.keyConsistent&&facts.firstKey===c.key)entries.set(c.key,{facts});}
 return entries;
}
function executionModel(home,link,cardHeads,records,sharedIdentity=null,histories=null){
 const base={key:link.key,phase:link.phase,round:link.round,title:link.key,role:null,status:null,signals:[],reportState:'unknown'};
 try{
  if(!validKey(link.key))throw failure('실행 주소 확인 필요');
  const entry=histories?.get(link.key)??executionEntry(readStream(home,`cards/${link.key}/events.jsonl`));
  if(entry instanceof Error)throw entry;
  const facts=entry.facts;
  if(!facts.n||!facts.contiguous||!facts.keyConsistent||facts.firstKey!==link.key)throw failure('실행 이력 확인 필요');
  const card=facts.last,identity=sharedIdentity||taskIdentity(cardHeads);
  // 목록은 업무마다 한 번 모은 집합을 본다. 집합이 없는 호출(상세·시험)은 예전처럼 직접 훑는다.
  const ambiguous=records?.ambiguousIds?records.ambiguousIds.has(card.id)
   :records?.events.some(e=>identity.resolve(e.taskId,e.executionKey).state==='ambiguous'&&e.taskId===card.id)??false;
  // floors: 착수·대기 보고를 인정하기 시작하는 시각. 보충 글은 sent(마지막 전달)만 옮기고 착수는 그대로 둔다(card-center.mjs reportFloor).
  const runs=new Map(),sent=new Map(),floors=new Map(),seen=new Set();
  const ordered=records?(records.ordered??[...records.events,...records.handovers].sort((a,b)=>a.seq-b.seq)):[];
  const own=records?.byExecution?.get(card.key)??(records?.byExecution?[]:
   workEntries(ordered,identity).filter(e=>e.taskConnection?.state==='resolved'&&e.executionKey===card.key&&e.role));
  if(records&&!ambiguous)for(const e of own){
   if(e.kind==='send'&&classifyLedgerEntry(e).dispatch){
    runs.set(e.role,null);sent.set(e.role,e.t);
    floors.set(e.role,Date.parse(e.t)>0?reportFloor({sentAt:e.t,startReportAt:e.startReportAt}):NaN);
   }
   else if(e.kind==='done'&&!seen.has(e.role)){seen.add(e.role);runs.set(e.role,e);}
  }
  const signals=[...runs.values()].filter(Boolean).map(e=>({ref:ref(e),role:e.role,by:e.by||null,result:e.result,at:e.t||null}));
  let reportState=!records||ambiguous?'unknown':signals.some(e=>e.result==='failed')?'failed':signals.length&&[...runs.values()].every(e=>e?.result==='ok')?'ok':signals.length?'partial':'unreported';
  const sentAt=[...sent.values()].sort().at(-1)||null,completedAt=signals.map(e=>e.at).sort().at(-1)||null;
  if(signals.some(e=>sent.has(e.role)&&elapsed(sent.get(e.role),e.at)===null))reportState='unknown';
  const transition=facts.center.transition;
  if(reportState!=='unknown'&&transition&&['draft','ready','assigned'].includes(card.status)&&Date.parse(transition.at)>Math.max(Date.parse(sentAt)||0,Date.parse(completedAt)||0))reportState='unreported';
  const result=card.result,registered=facts.registered,role=effectiveCardRole(card,ordered,identity);
  const changedAfterResult=changedSinceReport({registered,stored:card,role,reportedAt:result?.at,
   runs:registered&&registered.role!==card.role
    ?[{handovers:cardHandovers({key:card.key,role:registered.role,at:result?.at},ordered,identity)}]:[]});
  const sameRun=result&&sentAt&&elapsed(sentAt,result.at)!==null&&!changedAfterResult&&!(transition&&['draft','ready','assigned'].includes(card.status)&&Date.parse(transition.at)>Date.parse(result.at));
  const active=reportState==='unreported'&&card.status==='assigned'&&card.activityRole===role&&Date.parse(card.activityAt)>=floors.get(role);
  return {...base,...fields(card,['title','role','status','id','revision','at','nextAction','resolutionOwner','activityAt']),role,ambiguous,signals,reportState,sentAt,completedAt,
   quality:sameRun?result.outcome:null,resultAt:sameRun?result.at:null,
   running:active&&card.activity==='running',waiting:active&&card.activity==='waiting',
   timing:{dispatchToResultMs:sameRun?elapsed(sentAt,result.at):null,dispatchToDoneMs:reportState==='ok'||reportState==='failed'?elapsed(sentAt,completedAt):null,completionConfirmationMs:null}};
 }catch(error){return {...base,error:error.message};}
}

// 인계 단계 문구. 모르는 단계는 null이다. 옛 화면과 새 화면(워크 진행 이력의 인계 기록)이 이 문구를 그대로 보인다.
// 책임 이전 뒤 후임 없이 닫은 인계는 책임이 선임에게 돌아오지 않아 `인계 취소`와 다르게 적는다.
function handoverStageLabel(h){
 if(h.phase==='aborted'&&h.withoutSuccessor===true)return '후임 없이 닫음 · 책임은 후임 이름에 남음';
 const labels={preparing:'인수 준비 중',prepared:'인수 준비',
  accepted:'인수 수락','routes-pending':'보고 관계 반영 대기',transferred:'담당 이전 기록',
  stopped:'선임 종료 기록','activation-pending':'후임 활성화 확인 중',complete:'전환 완료',aborted:'인계 취소'};
 return Object.hasOwn(labels,h.phase)?labels[h.phase]:null;
}

function handoverModels(home,events,executions,cards){
 const identity=taskIdentity(cards);
 return [...new Set(events.map(e=>e.handoverId))].map(id=>{
  const rows=events.filter(e=>e.handoverId===id),base=rows.find(e=>e.taskIds?.length)||rows[0],last=rows.at(-1),accepted=rows.find(e=>e.phase==='accepted');
  const value={id,from:base.from,to:base.to,phase:last.phase,at:last.t||null,ref:ref(last),accepted:Boolean(accepted),acceptedAt:accepted?.t||null,acceptedRef:accepted?ref(accepted):null,
   executionKeys:executions.filter(c=>!c.ambiguous
    &&base.taskIds?.some(id=>typeof id==='string'&&identity.resolve(id).key===c.key)).map(c=>c.key)};
  // 책임 이전 뒤 후임 없이 닫은 인계(handover.mjs closeWithoutSuccessor). 파일을 못 읽으면 원장 줄의 표시만으로 안다.
  let withoutSuccessor=last.withoutSuccessor===true;
  try{
   const current=new Handover({home}).status(id);
   if(current.id!==id||current.from!==base.from||current.to!==base.to||!Array.isArray(current.taskIds)||JSON.stringify([...current.taskIds].sort())!==JSON.stringify([...base.taskIds].sort()))throw failure('인계 파일과 연결 근거가 다릅니다.');
   const phases=['preparing','prepared','accepted','routes-pending','transferred','stopped','activation-pending','complete','aborted'];
   if(!phases.includes(current.phase))throw failure('인계 단계 확인 필요');
   value.phase=current.phase;value.fileRef=`handovers/${id}.json`;
   if(current.closedWithoutSuccessor)withoutSuccessor=true;
   value.accepted||=['accepted','routes-pending','transferred','stopped','activation-pending','complete'].includes(current.phase)&&Boolean(current.receipt);
   if(current.error)value.error='인계 처리 오류가 기록되어 있습니다.';
  }catch{value.error='현재 인계 파일 미확인 · 마지막 원장 기록을 표시합니다.';}
  if(value.phase==='aborted'&&withoutSuccessor)value.withoutSuccessor=true;
  value.stage=handoverStageLabel(value);
  return value;
 });
}

const mailModel=e=>({ref:ref(e),mailId:e.mailId||null,at:e.t||null,by:e.by||null,to:e.role||null,currentSender:e.currentSender||e.by||null,currentRecipient:e.currentRecipient||e.role||null,executionKey:e.executionKey||null,replyTo:e.replyTo||null,kind:e.mailKind||null,read:e.read,readKind:e.readKind||null,expectReply:e.expectReply,replyStatus:e.replyStatus,replyFinal:e.replyFinal,replyFinalRejected:e.replyFinalRejected===true,completion:e.completion===true,notificationOnly:e.notificationOnly===true,systemGenerated:e.systemGenerated||null,completionTaskId:e.completionTaskId||null,hasBodyRef:Boolean(e.digest)});

// 상세: 400 검증을 먼저 하고, 업무 하나의 주소로 좁힌 원장 행(view.linkedRows)을 업무·카드와 같은 시점에서 읽는다.
// 데이터가 10배면? 그 업무에 닿는 사건 수 + 우편 이전·감시 호출 수에 비례(전체 우편 수와 무관), 잠금은 그동안만.
export function operationsFlowDetail(home,key,{page=1}={}){
 if(!validKey(key))throw failure('업무 주소는 저장소/업무ID입니다.',400);
 const got=withOperationsView(home,view=>detailBody(home,key,page,
  (work,cards)=>eventReader(home,null,view.linkedRows(linkedSeeds(work,cards)))));
 return got?got.value:storageSnapshot(home,()=>detailBody(home,key,page,()=>eventReader(home)));
}
function detailBody(home,key,page,readerFor){
 {
  let work=workAt(home,key);
  const errors=[];
  let cards=[],records=null,transfers=[];
  try{
   cards=heads(home,'cards');
   const read=readerFor(work,cards);
   records=linkedRecords(home,work,cards,read);transfers=read(isMailTransfer);
   work=withEffectiveOwner(work,transfers);
  }
  catch{errors.push('연결 기록 조회 실패 · 실행 보고·우편·인수 상태는 모름입니다.');}
  const executions=work.executions.map(link=>executionModel(home,link,cards,records));
  const total=records?records.letters.length:null,pages=total===null?null:Math.max(1,Math.ceil(total/listPageSize));
  const selectedPage=Math.min(pages||1,Math.max(1,Number.parseInt(page,10)||1));
  const context={cards,transfers,watchCalls:records?.watchCalls,decisions:[],error:records?null:'연결 기록 조회 실패'};
  try{
   const read=new DecisionStore(home).readList({dashboard:true,gaps:true}),warning=decisionSkipWarning(read.skipped);
   context.decisions=read.decisions;context.decisionGaps=read.gaps;
   if(warning)errors.push(warning);
  }catch{context.error='결정 기록 조회 실패';}
  const followup=followupFor(home,work,executions,context);
  return {collectedAt:stamp(),...followup,work:fields(work,['key','title','goal','scope','acceptance','owner','status','progress','nextAction','result','revision','at','by']),executions,
   handovers:records?handoverModels(home,records.handovers,executions,cards):null,
   mail:{total,page:selectedPage,pages,items:records?records.letters.slice((selectedPage-1)*listPageSize,selectedPage*listPageSize).map(mailModel):[]},errors,
   history:work.history.slice(-30).reverse().map(h=>fields(h,['revision','at','by','action','status','note']))};
 }
}

// 우편 원문: 상세와 같이 400 검증 뒤 업무 하나로 좁혀 한 시점에서 읽는다.
export function operationsFlowMail(home,key,recordRef){
 if(!/^ledger:(?:(?:legacy|new):)?[1-9]\d*$/.test(recordRef||''))throw failure('올바른 기록 주소가 필요합니다.',400);
 if(!validKey(key))throw failure('업무 주소는 저장소/업무ID입니다.',400);
 const got=withOperationsView(home,view=>mailBody(home,key,recordRef,
  (work,cards)=>eventReader(home,null,view.linkedRows(linkedSeeds(work,cards)))));
 return got?got.value:storageSnapshot(home,()=>mailBody(home,key,recordRef,()=>eventReader(home)));
}
function mailBody(home,key,recordRef,readerFor){
 {
  const work=workAt(home,key),cards=heads(home,'cards'),records=linkedRecords(home,work,cards,readerFor(work,cards));
  const canonicalRef=/^ledger:[1-9]\d*$/.test(recordRef)?recordRef.replace('ledger:','ledger:legacy:'):recordRef;
  const letter=records.letters.find(e=>ref(e)===canonicalRef);
  if(!letter)throw failure('이 업무에 연결된 원문이 아닙니다.',404);
  if(!/^(?:[a-f0-9]{12}|[a-f0-9]{64})$/.test(letter.digest||''))throw failure('원문 참조를 확인할 수 없습니다.',404);
  const dir=path.join(home,'mail'),file=path.join(dir,`${letter.digest}.txt`);
  let fd;
  try{
   if(fs.lstatSync(dir).isSymbolicLink())throw failure('원문 저장 위치 확인 필요');
   fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
   if(!fs.fstatSync(fd).isFile())throw failure('원문 파일 확인 필요');
   const body=fs.readFileSync(fd,'utf8');
   return {collectedAt:stamp(),workKey:key,...mailModel(letter),body};
  }catch(error){throw failure(error.code==='ENOENT'?'원문 파일이 없습니다.':'원문을 읽을 수 없습니다.',error.code==='ENOENT'?404:503);}
  finally{if(fd!==undefined)fs.closeSync(fd);}
 }
}

export function handleOperationsFlow(home,request,response,url,cache={}){
 if(!['/api/operations-flow','/api/operations-flow/mail'].includes(url.pathname))return false;
 const type='application/json; charset=utf-8',canCache=url.pathname==='/api/operations-flow';
 const send=(status,value)=>{const body=JSON.stringify(value);if(status===200&&canCache)cache.remember?.(body,type);response.writeHead(status,{'content-type':type,'cache-control':'no-store','x-content-type-options':'nosniff','x-kadan-cache':'miss'});response.end(body);};
 if(request.method!=='GET'){send(405,{error:'조회 전용입니다.'});return true;}
 if(request.headers.origin&&!sameOrigin(request)||request.headers['sec-fetch-site']==='cross-site'){send(403,{error:'같은 대시보드에서만 조회할 수 있습니다.'});return true;}
 if(canCache){const hit=cache.cached?.();if(hit){response.writeHead(200,{'content-type':type,'cache-control':'no-store','x-content-type-options':'nosniff','x-kadan-cache':'hit'});response.end(hit.body);return true;}}
 try{
  const key=url.searchParams.get('work');
  const value=url.pathname.endsWith('/mail')?operationsFlowMail(home,key,url.searchParams.get('ref')):key?operationsFlowDetail(home,key,{page:url.searchParams.get('page')}):operationsFlowIndex(home);
  send(200,value);
 }catch(error){send(error.status||503,{error:error.status?error.message:'기록을 읽을 수 없습니다. 상태는 모름입니다.',collectedAt:stamp()});}
 return true;
}
