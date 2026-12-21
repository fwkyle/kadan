import {workFollowup,elapsed} from './work-followup.mjs';
import {sameOrigin} from './remote-access.mjs';
import {DecisionStore,decisionSkipWarning} from './decisions.mjs';
import {readLedgerState} from './ledger-domains.mjs';
import {classifyLedgerEntry} from './ledger.mjs';
import {taskIdentity} from './task-identity.mjs';
import {workEntries,effectiveCardRole} from './handover-state.mjs';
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
import {withDashState} from './dashboard-state-store.mjs';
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
// 후속 판정이 고르는 사건(send·done·handover·watch-ai-call·우편 읽음/취소/해결·우편 이전)만 조회 캐시의 대시보드 상태표에서
// 같은 주소(seq·ledgerRef)로 읽는다. 아래 read(predicate)가 고르는 종류는 모두 이 안에 있어 고른 결과가 같다.
// 손상 줄이 있거나 저장소가 없는 홈이면 옛 전체 읽기로 같은 오류·같은 값을 낸다.
// 데이터가 10배면? 요청마다 원장 전체(21만 건, 7.7초·일시 740MB)를 읽던 것을 그 종류 사건 수만큼만 읽는다(상주 없음).
// 그 종류 사건(주로 우편)이 10배면 비례해 는다 — 남는 선형 비용은 후속 후보(우편 색인 조회)다.
export function ledgerRows(home){
 if(storageMode(home)!=='none'){
  const rows=withDashState(home,view=>view.corrupt?null:view.operationRows());
  if(rows)return rows;
 }
 return stateRows(readLedgerState(home));
}
// 상태표는 조회 캐시 쓰기 잠금 뒤 원본 snapshot을 여는 withLedgerView 순서를 따른다. 그래서 원본 snapshot(storageSnapshot)을
// 열기 전에 읽어 둔다: snapshot 안에서 읽으면 바깥의 낡은 원본을 다시 써서, 그 사이 감시기가 진행시킨 캐시를 되감김으로 본다.
// 실패는 값으로 들고 있다가 예전과 같은 자리(snapshot 안의 같은 try)에서 던진다.
function rowsBeforeSnapshot(home){try{return {rows:ledgerRows(home)};}catch(error){return {error};}}
function readerOf(home,pre){if(pre.error)throw pre.error;return eventReader(home,null,pre.rows);}
function eventReader(home,state=null,given=null){
 const rows=given??(state?stateRows(state):ledgerRows(home));
 if(rows.some(entry=>entry.broken||!entry.kind))throw failure('원장 손상: 관련 기록을 확인할 수 없습니다.');
 return predicate=>rows.filter(predicate);
}

// 업무마다 감시 호출 사건 전체를 다시 거르지 않게, 실행 주소별 감시 호출 수를 한 번만 센다(업무 수 × 감시 호출 수 → 감시 호출 수).
// 작업 주소가 없는 호출과 주소를 풀지 못한 호출은 어느 실행에도 세지 않는다(바꾸기 전 식 `keys.has(resolve(...).key)`와 같다).
export function watchCallCounts(watchCalls,identity){
 const counts=new Map();
 for(const e of watchCalls){
  if(!e.taskId)continue;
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

function workAt(home,key){
 if(!validKey(key))throw failure('업무 주소는 저장소/업무ID입니다.',400);
 const work=new WorkStore(home).get(key);
 if(!['open','hold','done','cancelled'].includes(work.status))throw failure('업무 상태를 확인할 수 없습니다.');
 return work;
}

function readFollowupSources(home,snapshot,ledgerPre=null){
 const sources={cards:[],ledgerState:null,ledgerRows:null,decisions:[],error:null};
 try{
  sources.cards=snapshot.cards??heads(home,'cards');
  sources.ledgerState=snapshot.ledgerState??null;
  if(!sources.ledgerState){
   const pre=ledgerPre??rowsBeforeSnapshot(home);
   if(pre.error)throw pre.error;
   sources.ledgerRows=pre.rows;
  }
  if(snapshot.decisionError)throw new Error(snapshot.decisionError);
  sources.decisions=snapshot.decisions??new DecisionStore(home).readList({dashboard:true}).decisions;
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
// ledgerPre: 원본 snapshot을 열기 전에 읽어 둔 상태표 행(rowsBeforeSnapshot). 없으면 여기서 읽는다(스냅숏 ledgerState를 준 호출).
export function readOperationsFlowInputs(home,works,snapshot={},ledgerPre=null){
 const sources=readFollowupSources(home,snapshot,ledgerPre),histories=new Map();
 const known=completeEntries(sources.cards);
 const read=stream=>{try{return executionEntry(readStream(home,stream));}catch(error){return error;}};
 for(const key of new Set(works.flatMap(w=>w.executions.map(e=>e.key)))){
  histories.set(key,known.get(key)??read(`cards/${key}/events.jsonl`));
 }
 // 업무 사실을 든 행은 이력을 다시 읽지 않는다. 사실도 이력도 없는 행만 원본에서 읽는다.
 const captured=works.map(work=>work.history||work.workFacts?work:
  {...work,history:readStream(home,`works/${work.key}/events.jsonl`)});
 const automatic=readAutomaticInputs(home,works);
 return {sources,histories,automatic,works:captured,supervisorFollowups:readSupervisorFollowups(home,captured,automatic)};
}
// 자동 왕복이 끝난 뒤 담당 감독이 처음 남긴 갱신·완료·취소 시각. 종결 시각과 현재 담당에 따라 달라지는 조회라
// 사실로 들 수 없어, 읽기 snapshot 안에서 그 업무 이력만 흘려 읽어 시각 하나만 남긴다(이력은 보관하지 않는다).
function terminalAtOf(rows){
 const automatic=rows.at(-1)||null;
 return {automatic,terminalAt:rows.find(e=>e.current?.key===automatic?.current?.key&&
  ['pass','boundary','limit','exception'].includes(e.status))?.at||null};
}
function readSupervisorFollowups(home,works,automaticByWork){
 const found=new Map();
 for(const work of works){
  const rows=automaticByWork.get(work.key);
  if(!rows||rows instanceof Error||!rows.length)continue;
  const {automatic,terminalAt}=terminalAtOf(rows);
  if(!automatic||!['pass','boundary','limit','exception'].includes(automatic.status)||!terminalAt)continue;
  try{
   const history=work.history??readStream(home,`works/${work.key}/events.jsonl`);
   found.set(work.key,history.find(h=>Date.parse(h.at)>Date.parse(terminalAt)&&['update','complete','cancel'].includes(h.action)&&h.by===work.owner)?.at);
  }catch{/* 읽기 실패는 아래 followupFor가 옛 방식으로 다시 시도해 같은 오류를 낸다 */}
 }
 return found;
}
function followupContext(home,snapshot={}){
 const sources=snapshot.sources??readFollowupSources(home,snapshot);
 const context={cards:[],read:null,decisions:[],error:null};
 try{context.cards=sources.cards;context.read=eventReader(home,sources.ledgerState,sources.ledgerRows);context.watchCalls=context.read(e=>e.kind==='watch-ai-call');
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
   ?e.taskIds.map(id=>context.identity.resolve(id).key):[null]);
  context.decisions=sources.decisions;context.error=sources.error;}
 catch{context.error='후속 근거 조회 실패: 실행·결정 기록을 확인하세요.';}
 return context;
}
function supervisorFollowupAt(work,terminalAt,context){
 const captured=context.supervisorFollowups?.get(work.key);
 if(captured!==undefined)return captured;
 return (work.history||[]).find(h=>Date.parse(h.at)>Date.parse(terminalAt)&&['update','complete','cancel'].includes(h.action)&&h.by===work.owner)?.at;
}
function followupFor(home,work,executions,context,now=stamp()){
 let automatic=null,error=context.error,terminalAt=null;
 try{
  const rows=context.automatic?.get(work.key)??
   readStream(home,`automatic-review/${work.key}/events.jsonl`,{optional:true});
  if(rows instanceof Error)throw rows;
  automatic=rows.at(-1)||null;
  terminalAt=rows.find(e=>e.current?.key===automatic?.current?.key&&
   ['pass','boundary','limit','exception'].includes(e.status))?.at||null;
 }
 catch{error='자동 왕복 기록 조회 실패';}
 const decisions=context.decisions.filter(d=>d.work===work.key||work.executions.some(c=>c.key===d.card));
 const followup=workFollowup(work,executions,{automatic,decisions,error});
 const identity=context.identity||taskIdentity(context.cards||[]),keys=new Set(work.executions.map(x=>x.key));
 // 목록(operationsFlowSummaries)은 문맥에서 한 번 센 표를 더한다. 표가 없는 문맥(상세·시험)은 예전처럼 직접 거른다.
 const linkedWatchCalls=context.watchCallsByKey?[...keys].reduce((n,key)=>n+(context.watchCallsByKey.get(key)??0),0)
  :context.watchCalls?context.watchCalls.filter(e=>e.taskId&&keys.has(identity.resolve(e.taskId,e.executionKey).key)).length:null;
 const workFacts=workFactsOf(work),opened=workFacts.opened,ended=workFacts.ended;
 const terminal=['done','cancelled'].includes(work.status);
 const cycles=Math.max(0,...work.executions.filter(c=>['implementation','fix','review'].includes(c.phase)).map(c=>Number(c.round)||0));
 return {followup,decisions,automatic:automatic?fields(automatic,['status','terminal','round','at','reason','notification']):null,
  timing:{openedAt:opened?.at||null,closedAt:terminal?ended?.at||null:null,elapsedMs:elapsed(opened?.at,terminal?ended?.at:now),
   pending:!terminal,cycles,linkedWatchCalls,watchCost:null,completionConfirmationMs:null,actualWorkMs:null,
   supervisorFollowupMs:automatic&&['pass','boundary','limit','exception'].includes(automatic.status)?elapsed(terminalAt,supervisorFollowupAt(work,terminalAt,context)):null}};
}

// 목록도 본문을 열지 않고 같은 실행·결정 기록을 한 번만 읽는다.
export function operationsFlowSummaries(home,works,snapshot={},ledgerPre=null){
 if(!works.length)return new Map();
 if(!ledgerPre&&!snapshot.inputs&&!snapshot.ledgerState)ledgerPre=rowsBeforeSnapshot(home);
 const inputs=snapshot.inputs??storageSnapshot(home,()=>readOperationsFlowInputs(home,works,snapshot,ledgerPre));
 const context=followupContext(home,inputs),now=stamp();
 context.automatic=inputs.automatic;context.histories=inputs.histories;context.supervisorFollowups=inputs.supervisorFollowups;
 return new Map(inputs.works.map(work=>{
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
   return [work.key,followupFor(home,work,executions,context,now)];
 }));
}
export function operationsFlowIndex(home){
 const ledgerPre=rowsBeforeSnapshot(home);
 return storageSnapshot(home,()=>{
  const works=heads(home,'works'),summaries=operationsFlowSummaries(home,works,{},ledgerPre);
  return {collectedAt:stamp(),works:works.map(w=>({...fields(w,['key','title','owner','status','at','revision']),followup:fields(summaries.get(w.key).followup,['state','label','owner','next','at'])})).sort((a,b)=>String(b.at).localeCompare(String(a.at)))};
 });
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
  const runs=new Map(),sent=new Map(),seen=new Set();
  const ordered=records?(records.ordered??[...records.events,...records.handovers].sort((a,b)=>a.seq-b.seq)):[];
  const own=records?.byExecution?.get(card.key)??(records?.byExecution?[]:
   workEntries(ordered,identity).filter(e=>e.taskConnection?.state==='resolved'&&e.executionKey===card.key&&e.role));
  if(records&&!ambiguous)for(const e of own){
   if(e.kind==='send'&&classifyLedgerEntry(e).dispatch){runs.set(e.role,null);sent.set(e.role,e.t);}
   else if(e.kind==='done'&&!seen.has(e.role)){seen.add(e.role);runs.set(e.role,e);}
  }
  const signals=[...runs.values()].filter(Boolean).map(e=>({ref:ref(e),role:e.role,by:e.by||null,result:e.result,at:e.t||null}));
  let reportState=!records||ambiguous?'unknown':signals.some(e=>e.result==='failed')?'failed':signals.length&&[...runs.values()].every(e=>e?.result==='ok')?'ok':signals.length?'partial':'unreported';
  const sentAt=[...sent.values()].sort().at(-1)||null,completedAt=signals.map(e=>e.at).sort().at(-1)||null;
  if(signals.some(e=>sent.has(e.role)&&elapsed(sent.get(e.role),e.at)===null))reportState='unknown';
  const transition=facts.center.transition;
  if(reportState!=='unknown'&&transition&&['draft','ready','assigned'].includes(card.status)&&Date.parse(transition.at)>Math.max(Date.parse(sentAt)||0,Date.parse(completedAt)||0))reportState='unreported';
  const result=card.result,registered=facts.registered,changedAfterResult=registered&&['scope','role','repoPath'].some(k=>registered[k]!==card[k]);
  const role=effectiveCardRole(card,ordered,identity);
  const sameRun=result&&sentAt&&elapsed(sentAt,result.at)!==null&&!changedAfterResult&&!(transition&&['draft','ready','assigned'].includes(card.status)&&Date.parse(transition.at)>Date.parse(result.at));
  const active=reportState==='unreported'&&card.status==='assigned'&&card.activityRole===role&&sent.has(role)&&elapsed(sent.get(role),card.activityAt)!==null;
  return {...base,...fields(card,['title','role','status','id','revision','at','nextAction','resolutionOwner','activityAt']),role,ambiguous,signals,reportState,sentAt,completedAt,
   quality:sameRun?result.outcome:null,resultAt:sameRun?result.at:null,
   running:active&&card.activity==='running',waiting:active&&card.activity==='waiting',
   timing:{dispatchToResultMs:sameRun?elapsed(sentAt,result.at):null,dispatchToDoneMs:reportState==='ok'||reportState==='failed'?elapsed(sentAt,completedAt):null,completionConfirmationMs:null}};
 }catch(error){return {...base,error:error.message};}
}

function handoverModels(home,events,executions,cards){
 const identity=taskIdentity(cards);
 return [...new Set(events.map(e=>e.handoverId))].map(id=>{
  const rows=events.filter(e=>e.handoverId===id),base=rows.find(e=>e.taskIds?.length)||rows[0],last=rows.at(-1),accepted=rows.find(e=>e.phase==='accepted');
  const value={id,from:base.from,to:base.to,phase:last.phase,at:last.t||null,ref:ref(last),accepted:Boolean(accepted),acceptedAt:accepted?.t||null,acceptedRef:accepted?ref(accepted):null,
   executionKeys:executions.filter(c=>!c.ambiguous&&base.taskIds?.some(id=>identity.resolve(id).key===c.key)).map(c=>c.key)};
  try{
   const current=new Handover({home}).status(id);
   if(current.id!==id||current.from!==base.from||current.to!==base.to||!Array.isArray(current.taskIds)||JSON.stringify([...current.taskIds].sort())!==JSON.stringify([...base.taskIds].sort()))throw failure('인계 파일과 연결 근거가 다릅니다.');
   const phases=['preparing','prepared','accepted','routes-pending','transferred','stopped','activation-pending','complete','aborted'];
   if(!phases.includes(current.phase))throw failure('인계 단계 확인 필요');
   value.phase=current.phase;value.fileRef=`handovers/${id}.json`;
   value.accepted||=['accepted','routes-pending','transferred','stopped','activation-pending','complete'].includes(current.phase)&&Boolean(current.receipt);
   if(current.error)value.error='인계 처리 오류가 기록되어 있습니다.';
  }catch{value.error='현재 인계 파일 미확인 · 마지막 원장 기록을 표시합니다.';}
  return value;
 });
}

const mailModel=e=>({ref:ref(e),mailId:e.mailId||null,at:e.t||null,by:e.by||null,to:e.role||null,currentSender:e.currentSender||e.by||null,currentRecipient:e.currentRecipient||e.role||null,executionKey:e.executionKey||null,replyTo:e.replyTo||null,kind:e.mailKind||null,read:e.read,readKind:e.readKind||null,expectReply:e.expectReply,replyStatus:e.replyStatus,replyFinal:e.replyFinal,replyFinalRejected:e.replyFinalRejected===true,completion:e.completion===true,notificationOnly:e.notificationOnly===true,systemGenerated:e.systemGenerated||null,completionTaskId:e.completionTaskId||null,hasBodyRef:Boolean(e.digest)});

export function operationsFlowDetail(home,key,{page=1}={}){
 const ledgerPre=rowsBeforeSnapshot(home);
 return storageSnapshot(home,()=>{
  const work=workAt(home,key),errors=[];
  let cards=[],records=null;
  try{cards=heads(home,'cards');records=linkedRecords(home,work,cards,readerOf(home,ledgerPre));}catch{errors.push('연결 기록 조회 실패 · 실행 보고·우편·인수 상태는 모름입니다.');}
  const executions=work.executions.map(link=>executionModel(home,link,cards,records));
  const total=records?records.letters.length:null,pages=total===null?null:Math.max(1,Math.ceil(total/listPageSize));
  const selectedPage=Math.min(pages||1,Math.max(1,Number.parseInt(page,10)||1));
  const context={cards,watchCalls:records?.watchCalls,decisions:[],error:records?null:'연결 기록 조회 실패'};
  try{
   const read=new DecisionStore(home).readList({dashboard:true}),warning=decisionSkipWarning(read.skipped);
   context.decisions=read.decisions;
   if(warning)errors.push(warning);
  }catch{context.error='결정 기록 조회 실패';}
  const followup=followupFor(home,work,executions,context);
  return {collectedAt:stamp(),...followup,work:fields(work,['key','title','goal','scope','acceptance','owner','status','progress','nextAction','result','revision','at','by']),executions,
   handovers:records?handoverModels(home,records.handovers,executions,cards):null,
   mail:{total,page:selectedPage,pages,items:records?records.letters.slice((selectedPage-1)*listPageSize,selectedPage*listPageSize).map(mailModel):[]},errors,
   history:work.history.slice(-30).reverse().map(h=>fields(h,['revision','at','by','action','status','note']))};
 });
}

export function operationsFlowMail(home,key,recordRef){
 if(!/^ledger:(?:(?:legacy|new):)?[1-9]\d*$/.test(recordRef||''))throw failure('올바른 기록 주소가 필요합니다.',400);
 const ledgerPre=rowsBeforeSnapshot(home);
 return storageSnapshot(home,()=>{
  const work=workAt(home,key),records=linkedRecords(home,work,heads(home,'cards'),readerOf(home,ledgerPre));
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
 });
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
