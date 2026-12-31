import fs from 'node:fs';
import path from 'node:path';
import {isUserActor} from './actors.mjs';
import {randomUUID} from 'node:crypto';
import {assertWritable,storageMode,storageSnapshot,storageVersion,transaction,readStream,appendStream,listStreams,
 prepareOutsideLock} from './storage.mjs';
import {rowsAffect} from './ledger-delta.mjs';
import {CardStore, checkDifficulty} from './card-store.mjs';
import {linkRefusal,maybeReview,reviewLockFacts,unlinkRefusal} from './card-role-lock.mjs';
import {buildCardCenter} from './card-center.mjs';
import {createReadAhead} from './read-ahead.mjs';
import {effectiveWorkOwner} from './handover-state.mjs';
import {readWatchWorkSummaries} from './work-watch-summary.mjs';
import {parseWaitUntil,WAIT_UNTIL_FORMAT} from './wait-until.mjs';
import {hasLineBreak,parseWaiting,WAITING_FORMAT} from './work-waiting.mjs';
import {planCardClose,closeWorkCards} from './work-card-close.mjs';
import {planReplyWaitClose,closeReplyWaits} from './work-reply-wait-close.mjs';
import {readSettings} from './runner-settings.mjs';
import {assertNotSoloAssignee,soloStartEntries} from './solo-guard.mjs';

function validatePreset(home,value){
 if(typeof value!=='string'||!value.trim())throw Object.assign(new Error('프리셋 이름을 적어주세요'),{exitCode:2});
 const name=value.trim();
 let settings;
 try{settings=readSettings(home);}
 catch(error){throw Object.assign(new Error(`실행 모델 설정을 읽을 수 없다: ${error.message}`),{exitCode:2});}
 if(!settings)throw Object.assign(new Error('실행 모델 설정이 없다 — kadan runners init 먼저'),{exitCode:2});
 if(!Object.hasOwn(settings.presets,name))throw Object.assign(new Error(`없는 프리셋: ${name}`),{exitCode:2});
 return name;
}
// 업무를 만들 때 프리셋을 안 주면 그 시점의 기본(활성) 프리셋 이름을 업무에 고정한다(2026-11-27 [kyle] "새 업무부터").
// 기본 프리셋을 바꿔도 이미 만든 업무의 떠 있는 작업자·검수자는 그대로 쓰고, 새로 만드는 업무부터 새 기본을 따른다.
// 고정하지 않는 경우(지금처럼 preset 없이 만든다): 설정 파일이 없다, 비교 모드가 켜져 있다(적으면 start --work가 비교 예약을
// 건너뛴다), 설정을 읽지 못한다(고정 때문에 업무 생성이 새로 실패하면 안 된다), 기본 프리셋에 작업자·검수자 값이 다 있지 않다
// (값이 빈 프리셋을 고정하면, 지금은 "역할 값 없음"으로 검사 없이 가던 발령이 지정 프리셋 규칙에 따라 거절된다).
export function activePresetToPin(home){
 let settings;
 try{settings=readSettings(home);}catch{return null;}
 if(!settings||settings.compare?.enabled===true)return null;
 const roles=settings.presets[settings.activePreset].roles;
 return roles.worker&&roles.reviewer?settings.activePreset:null;
}

// 업무가 적어 둔 프리셋이 지금 설정에 없으면 사람이 읽는 경고 한 줄, 있으면 null. 던지지 않는다.
function missingPresetWarning(home,work){
 if(!work.preset)return null;
 let why=null;
 try{const settings=readSettings(home);if(!settings)why='실행 모델 설정이 없다';else if(!Object.hasOwn(settings.presets,work.preset))why=`프리셋 ${work.preset}이(가) 없다`;}
 catch(error){why=`실행 모델 설정을 읽을 수 없다(${error.message})`;}
 return why&&`${why} — 이 업무의 발령은 프리셋 ${work.preset} 기준이라 거절된다. kadan work update ${work.key} --revision ${work.revision} --preset <이름|""> --note <이유>로 바꾼다`;
}

export const workPhases={implementation:'구현',review:'검수',fix:'수정',release:'배포·연결',research:'조사',other:'기타'};
// 보류(archived)는 시작 전에 미뤄 둔 카드라 끝이 아니다(status-labels.mjs·docs/card-center.md).
export const endedExecution=c=>['done','failed','cancelled','superseded'].includes(c.displayState);
// 화면 상태는 지금 담당의 실행으로 정하지만(card-center.mjs), 마감은 같은 카드에 남은 다른 담당의 미완료 실행을 가리면 안 된다.
// 저장 상태가 그대로 표시된 카드(완료·취소·대체로 정한 것)는 그 결정이 과거 실행보다 앞선다.
const openRuns=c=>(c.runs??[]).filter(r=>!['done','failed'].includes(r.state));
export const closableExecution=c=>endedExecution(c)&&!(c.displayState!==c.status&&openRuns(c).length);
const remainingText=(x,card)=>{
 if(!card)return `${x.key}(카드 없음)`;
 if(card.ambiguous)return `${x.key}(실행 연결 모호)`;
 const open=openRuns(card);
 const left=open.length&&endedExecution(card)?` 뒤 미완료 ${open.map(r=>`${r.role} ${r.state}`).join('·')}`:'';
 return `${x.key}(${card.displayState}${left})`;
};
// 잠금 안에서 원장·카드 전체를 보고 정하는 변경과, 그때 읽는 것.
const READ_AHEAD={
 complete:['readEntries','readCards'],cancel:['readEntries','readCards'],
 reopen:['readEntries'],mail:['readEntries'],
};
// 검수 연결을 없앨 수 있는 변경: 떼기, 검수가 아닌 단계로 연결.
const leavesReview=(action,fields)=>action==='unlink'||action==='link'&&fields.phase!=='review';
const required=(value,label,max=12000)=>{if(typeof value!=='string'||!value.trim()||value.length>max)throw new Error(`${label}을(를) 적어주세요 (${max}자 이내)`);return value.trim();};
const keyStream=key=>{if(typeof key!=='string'||!/^([\p{L}\p{N}_-]+)\/([\p{L}\p{N}_-]+)$/u.test(key))throw new Error('업무 주소는 저장소/업무ID');return `works/${key}/events.jsonl`;};

// 업무 완료는 실행 DONE과 다른 기록이다. 기존 카드와 우편은 ID로만 연결한다.
export class WorkStore {
 constructor(home){this.home=home;}
 get(key){
  const history=readStream(this.home,keyStream(key));
  if(!history.length||history.some((h,i)=>h.key!==key||h.revision!==i+1||!Array.isArray(h.executions)||!Array.isArray(h.mailRefs)))throw new Error('업무 이력 손상');
  return {...history.at(-1),history};
 }
 list(){return storageSnapshot(this.home,()=>{
  if(storageMode(this.home)==='none')return [];
  return listStreams(this.home,'works/').filter(s=>s.endsWith('/events.jsonl')).map(s=>this.get(s.slice(6,-13)));
 });}
 // list()와 같은 업무를 같은 순서·같은 이력 검증으로 읽되, 업무마다 최신 판만 남긴다(history를 붙이지 않는다).
 // 이력을 쓰지 않는 호출(우편 연결 확인·역할 지침)용이다: 판마다 업무 전체가 들어 있어 이력까지 붙들면 업무 수×판 수만큼 메모리가 든다.
 listLatest(){return storageSnapshot(this.home,()=>{
  if(storageMode(this.home)==='none')return [];
  return listStreams(this.home,'works/').filter(s=>s.endsWith('/events.jsonl')).map(s=>{const {history,...latest}=this.get(s.slice(6,-13));return latest;});
 });}
 // list().filter(match)와 같은 업무를 같은 순서로 준다. 현재값(heads)으로 먼저 거르고, 고른 업무만 이력 전체를 검증해 읽는다.
 // 모든 업무에서 확인하는 것: 현재값의 주소·순번·실행 목록·우편 목록, 이력 마지막 줄의 순번·내용과 같은지(기본키로 한 줄).
 // 확인하지 않는 것은 하나다: 걸러진 업무의 이력 중간 손상. list()는 다른 업무 하나가 깨져도 멈추지만 여기서는 멈추지 않는다.
 // work list와 work create(열린 업무 수), 실행 연결(다른 업무에 이미 연결됐는지)이 쓴다.
 // 업무가 10배면: 현재값 읽기만 업무 수에 비례하고, 이력 읽기는 고른 업무에만 비례한다.
 listMatching(match){return storageSnapshot(this.home,db=>{
  if(!db)return [];
  const damaged=()=>{throw new Error('업무 이력 손상');};
  const parse=text=>{try{return JSON.parse(text);}catch{return damaged();}};
  const valid=(head,row)=>head&&typeof head==='object'&&keyStream(head.key)===row.stream&&head.revision===row.seq&&
   Array.isArray(head.executions)&&Array.isArray(head.mailRefs)&&row.current===1;
  // 현재값은 이력의 마지막 줄 사본이다. 어긋나면 옛 상태로 걸러 목록에서 조용히 빠질 수 있으므로 거절한다.
  // 대상 이름은 list()와 같다(works/로 시작하고 /events.jsonl로 끝남). 업무 주소가 아닌 이름도 골라 아래에서 거절한다.
  return db.prepare(`SELECT h.stream,h.seq,h.payload,(SELECT e.seq=h.seq AND e.payload=h.payload FROM events e
    WHERE e.stream=h.stream ORDER BY e.seq DESC LIMIT 1) AS current
   FROM heads h WHERE h.stream>='works/' AND h.stream<'works0' AND h.stream GLOB '*/events.jsonl'
   ORDER BY h.stream`).all().flatMap(row=>{
   const head=parse(row.payload);
   if(!valid(head,row))damaged();
   return match(head)?[this.get(head.key)]:[];
  });
 });}
 // 감시 전용 요약: 판정에 필요한 이력만 남긴다. 상세 화면·변경 기록은 기존 list/get을 쓴다.
 listWatch(){
  return storageMode(this.home)==='none'?this.list():readWatchWorkSummaries(this.home,keyStream);
 }
 locked(fn){
  assertWritable(this.home);return transaction(this.home,fn);
 }
 create({key,title,goal,scope,acceptance,owner,repoPath,board='',preset,by='사람'}){
  return this.locked(()=>{
   const stream=keyStream(key);if(readStream(this.home,stream,{optional:true}).length)throw new Error('이미 있는 업무 ID');
   if(typeof repoPath!=='string'||!path.isAbsolute(repoPath)||!fs.statSync(repoPath).isDirectory())throw new Error('저장소 절대경로 필요');
   const validatedPreset=preset===undefined?undefined:validatePreset(this.home,preset);
   // 자동으로 고정한 것만 presetAuto를 남긴다(사람이 --preset으로 준 것과 구분). 이 칸은 저장소가 정하고 호출자 입력으로 받지 않는다.
   const auto=validatedPreset?null:activePresetToPin(this.home);
   const pinned=validatedPreset?{preset:validatedPreset}:auto?{preset:auto,presetAuto:true}:{};
   const record={key,repo:key.split('/')[0],id:key.split('/')[1],repoPath,title:required(title,'업무 제목',200),goal:required(goal,'약속한 결과'),scope:required(scope,'전체 대상 범위'),acceptance:required(acceptance,'완료 조건'),owner:required(owner,'책임 감독',160),board:String(board),...pinned,status:'open',executions:[],mailRefs:[],progress:'',nextAction:'',turnOwner:'',result:'',revision:1,at:new Date().toISOString(),by,note:'업무 등록',action:'create'};
   // 자유 세션(solo)은 업무 책임자가 될 수 없다. 명령·대시보드 폼이 모두 이 저장소를 지나므로 여기서 한 번 막는다(쓰기 전).
   assertNotSoloAssignee({home:this.home,role:record.owner,what:'업무 책임(owner)을 맡길'});
   appendStream(this.home,stream,record);return this.get(key);
  });
 }
 // 마감(complete·cancel)은 업무 기록이 저장된 뒤, 잠금 밖에서 그 업무의 열린 실행 카드를 닫고 결과를 cardClose로 더한다.
 // CLI와 대시보드 마감이 같은 길이다. 카드 닫기가 실패해도 마감은 되돌리지 않는다(cardClose.failed).
 // 같은 경계에서 그 업무가 직접 소유한 답 대기 우편도 '답 없이 닫힘'으로 닫는다(replyWaitClose, work-reply-wait-close.mjs).
 // opts.check(work): 쓰기 잠금 안에서 최신 업무를 받아 저장 직전에 한 번 더 본다. 던지면 쓰지 않고 그 오류로 끝난다.
 // 잠금을 쥔 채 부르므로 새 줄 확인처럼 짧은 읽기만 하고, 원장 전체 읽기나 다른 잠금 얻기는 하지 않는다.
 change(key,action,fields,opts={}){
  let close=null;
  const onClosePlan=(plan,version,reply)=>{close={plan,version,reply};};
  let presetWarning=null;
  const readers=this.#readAhead(key,action,fields,opts);
  const saved=this.locked(()=>{
   const current=this.get(key);
   opts.check?.(current);
   const work=this.#change(current,action,fields,{...opts,onClosePlan,mailTurn:false,readers});
   // 다시 연 업무의 프리셋이 그사이 지워졌을 수 있다(닫힌 업무만 쓰는 프리셋은 지울 수 있다). 닫힌 업무는 수정할 수 없어
   // 다시 열기를 거절하면 막다른 길이므로 그대로 열고, 같은 트랜잭션 안에서 확인해 경고만 남긴다.
   if(action==='reopen')presetWarning=missingPresetWarning(this.home,work);
   return work;
  });
  if(presetWarning)return {...saved,presetWarning};
  if(!close)return saved;
  const cardClose=closeWorkCards(this.home,close.plan,{workKey:key,action,by:opts.by??'사람',version:close.version});
  // 답 대기 후보 고르기(우편 투영)는 쓰기 잠금이 풀린 뒤에 한다. 재료는 마감 관문이 이미 읽은 원장·카드다.
  const {work,entries,cards,closedRevision}=close.reply;
  const replyWaitClose=closeReplyWaits(this.home,planReplyWaitClose(work,entries,cards),
   {workKey:key,action,by:opts.by??'사람',closedRevision});
  return {...saved,cardClose,replyWaitClose};
 }
 // 원장·카드 전체를 보는 변경은 쓰기 잠금을 잡기 전에 읽어 둔다(read-ahead.mjs). 업무가 이미 바뀌었거나 이유가 없거나 끝난 업무라
 // 곧 거절될 요청이면 읽지 않아 예전처럼 바로 거절된다. 여기서 잘못 짚어도 결과는 같다: 검사와 판정은 잠금 안에서 하고,
 // 읽어 둔 것이 없으면 거기서 처음부터 읽는다.
 // 검수 연결을 없앨 수 있는 변경은 카드나 지금 연결이 검수로 보일 때만 원장을 읽어 둔다.
 #readAhead(key,action,fields,{revision,note}){
  const readers=createReadAhead(this.home);
  let work=null,names=READ_AHEAD[action];
  try{
   const leaving=leavesReview(action,fields);
   if(names||leaving)work=this.get(key);
   if(leaving&&maybeReview(new CardStore(this.home).get(fields.execution,{body:false}),
    work.executions.find(x=>x.key===fields.execution)))names=['readEntries'];
  }catch{/* 잠금 안의 읽기가 같은 오류를 낸다 */}
  const refused=!work||Number(revision)!==work.revision||typeof note!=='string'||!note.trim()
   ||action!=='reopen'&&['done','cancelled'].includes(work.status);
  if(names&&!refused)readers.readAhead(names);
  return readers;
 }
 // 맡긴 검수를 업무에서 떼거나 다른 단계로 연결하면 막던 머지나 기각이 열린다(KDN-TODO-1147). 저장하기 전에 거절한다.
 // 검수 연결·라운드 정정은 여기 오지 않고, 검수였던 적이 없는 카드는 원장을 읽지 않는다. work는 잠금 안에서 읽은 지금 업무다.
 #assertKeepsReview(work,action,fields,readers){
  if(!leavesReview(action,fields))return;
  const link=work.executions.find(x=>x.key===fields.execution),store=new CardStore(this.home);
  let card;
  try{card=store.get(fields.execution,{body:false});}
  catch(error){
   // 검수였는지 가릴 수 없는 카드만 막는다. 다른 단계로 잘못 연결된 깨진 카드는 지금처럼 뗄 수 있어야 한다.
   if(link?.phase==='review')throw new Error(`검수 카드 확인 불가 (${fields.execution}): ${error.message}`);
   return;
  }
  if(!maybeReview(card,link))return;
  const facts=reviewLockFacts(this.home,card,readers.readEntries(),store.listAddresses(),work);
  const why=action==='unlink'?unlinkRefusal(facts,card):linkRefusal(facts,card,fields);
  if(why)throw new Error(why);
 }
 // 우편 차례 반환 전용: 잠금 안에서 읽은 최신 업무로 decide가 {turnOwner,by,note}를 정하면 그 revision을 명시해 turnOwner만 쓴다.
 // prepare는 decide가 쓸 무거운 읽기(확정 인계)다. 잠금 밖에서 먼저 하고,
 // 인계가 붙었을 때만 잠금 안에서 다시 한다(업무는 어차피 잠금 안에서 최신을 읽는다). 없으면 미리 할 일이 없다.
 // 던지면 쓰지 않는다. revision 검사를 건너뛰는 길이 아니라, 잠금 안에서 읽은 값으로 검사하는 꼴이다(공개 change를 잠금 안에 다시 부르면 이중 잠금).
 // initial: 부르는 쪽이 이미 읽어 둔 prepare 결과(prepareOutsideLock의 initial과 같다).
 changeTurnOwner(key,decide,prepare=null,{initial=null}={}){
  const affects=(rows,context)=>rowsAffect(rows,context,{ignore:['start','stop']});
  const prepared=prepare?prepareOutsideLock(this.home,prepare,{affects,initial}):()=>undefined;
  return this.locked(()=>{
   const current=this.get(key),{turnOwner,by,note}=decide(current,prepared());
   // 우편 차례 반환은 solo 검사를 여기서 다시 하지 않는다: 업무 연결 우편은 보내기 전에 이미 읽은 원장으로 solo 수신자를 거절한다
   // (commands/send.mjs·cli-guarded-send.mjs). 잠금 안에서 원장을 더 읽지 않는 이 길의 약속을 지킨다.
   return this.#change(current,'update',{turnOwner},{revision:current.revision,by,note,mailTurn:true});
  });
 }
 #change(current,action,fields,{revision,by='사람',note,onClosePlan,mailTurn=false,readers}={}){
  {
   const {history,...old}=current,key=current.key;
   if(Number(revision)!==current.revision)throw new Error('업무가 변경됨: 새로 읽고 다시 저장');
   note=required(note,'변경 이유');
   const next={...old,executions:old.executions.map(x=>({...x})),mailRefs:[...old.mailRefs],revision:old.revision+1,at:new Date().toISOString(),by,note,action};
   if(['done','cancelled'].includes(old.status)&&action!=='reopen')throw new Error('종료한 업무입니다. 이유를 남기고 다시 열어주세요');
   let closePlan=null,replyInput=null;
   if(action==='update'){
    const {waitUntil,preset,waiting,...plain}=fields;
    for(const [field,value] of Object.entries(plain)){
     if(!['title','goal','scope','acceptance','owner','board','progress','nextAction','turnOwner','status'].includes(field)||typeof value!=='string'||value.length>12000)throw new Error('잘못된 업무 수정 항목');
     next[field]=value.trim();
    }
    if(preset!==undefined){
     if(typeof preset!=='string')throw Object.assign(new Error('--preset에는 프리셋 이름(비우려면 "")이 필요합니다'),{exitCode:2});
     if(preset==='')delete next.preset;
     else next.preset=validatePreset(this.home,preset);
     // 사람이 프리셋을 바꾸거나 비웠으면 더는 자동 고정이 아니다.
     delete next.presetAuto;
    }
    if(Object.hasOwn(fields,'turnOwner')){next.turnAt=next.at;next.turnBy=by;}
    // 대기 시각(보류와 별개의 칸): 열린 업무 하나가 그 시각까지 감독의 할 일이 아니게 한다. 틀리는 방향은 조용함이라 쓸 때도 엄격하다.
    // 차례를 실제로 다른 값으로 넘기거나 업무가 open을 벗어나면 대기는 끝난다(새 차례 주인의 할 일을 가리지 않게). 그 밖의 수정은 그대로 둔다.
    if(next.status!=='open'||(Object.hasOwn(plain,'turnOwner')&&next.turnOwner!==old.turnOwner)){delete next.waitUntil;delete next.waitUntilSetAt;}
    if(waitUntil!==undefined){
     if(typeof waitUntil!=='string')throw Object.assign(new Error(`--wait-until은 시각 값이 필요합니다. ${WAIT_UNTIL_FORMAT}`),{exitCode:2});
     // --waiting과 같은 규칙: 줄바꿈이 섞인 값이 trim에 지워져 대기를 비우거나 바꾸지 않게 trim 전에 거절한다.
     if(hasLineBreak(waitUntil)){
      throw Object.assign(new Error(`--wait-until은 한 줄이어야 합니다(줄바꿈 불가). ${WAIT_UNTIL_FORMAT}`),{exitCode:2});
     }
     if(waitUntil.trim()==='none'){delete next.waitUntil;delete next.waitUntilSetAt;}
     else{
      if(next.status!=='open')throw Object.assign(new Error('대기 시각은 열린(open) 업무에만 적을 수 있습니다'),{exitCode:2});
      const at=parseWaitUntil(waitUntil,Date.parse(next.at));
      if(!at.ok)throw Object.assign(new Error(`${at.reason}. ${WAIT_UNTIL_FORMAT}`),{exitCode:2});
      next.waitUntil=at.iso;next.waitUntilSetAt=next.at;
     }
    }
    // 기다리는 것(--waiting): 업무당 한 칸. since는 적은 시각이다. 업무가 open을 벗어나면 비운다(complete·cancel·reopen은 아래에서).
    // 검사는 모두 기록(appendStream) 앞이라 거절되면 revision도 그대로다.
    if(next.status!=='open')delete next.waiting;
    if(waiting!==undefined){
     if(typeof waiting!=='string')throw Object.assign(new Error(`--waiting은 값이 필요합니다. ${WAITING_FORMAT}`),{exitCode:2});
     // 비우기 값도 한 줄이어야 한다: none\n처럼 줄바꿈이 섞인 값이 trim에 지워져 칸을 비우지 않게 trim 전에 거절한다.
     if(hasLineBreak(waiting)){
      throw Object.assign(new Error(`--waiting은 한 줄이어야 합니다(줄바꿈 불가). ${WAITING_FORMAT}`),{exitCode:2});
     }
     if(waiting.trim()==='none')delete next.waiting;
     else{
      if(next.status!=='open')throw Object.assign(new Error('기다리는 것은 열린(open) 업무에만 적을 수 있습니다'),{exitCode:2});
      const parsed=parseWaiting(waiting);
      if(!parsed.ok)throw Object.assign(new Error(`${parsed.reason}. ${WAITING_FORMAT}`),{exitCode:2});
      next.waiting={kind:parsed.kind,label:parsed.label,since:next.at};
     }
    }
    // 같은 이름으로 다시 지정해도 책임이 이 시각에 다시 붙은 사건이다(세대 판정, handover-state.mjs). 다른 수정은 올리지 않는다.
    if(Object.hasOwn(fields,'owner'))next.ownerAssignedAt=next.at;
    // 자유 세션(solo)에게 책임·차례를 넘기지 않는다. 그 칸을 바꾸는 수정에서만 시작 기록을 한 번 좁게 읽는다(다른 수정은 읽지 않는다).
    // 우편 차례 반환(mailTurn)은 보내는 쪽이 이미 막았으므로 읽지 않는다.
    if(!mailTurn&&(Object.hasOwn(plain,'owner')||Object.hasOwn(plain,'turnOwner'))){
     const starts=soloStartEntries(this.home);
     if(Object.hasOwn(plain,'owner'))assertNotSoloAssignee({role:next.owner,entries:starts,what:'업무 책임(owner)을 맡길'});
     if(Object.hasOwn(plain,'turnOwner'))assertNotSoloAssignee({role:next.turnOwner,entries:starts,what:'업무 차례(turnOwner)를 넘길'});
    }
    for(const field of ['title','goal','scope','acceptance','owner'])required(next[field],field,['title','owner'].includes(field)?200:12000);
    if(!['open','hold'].includes(next.status))throw new Error('최종 완료는 업무 완료 확인으로 기록하세요');
   }else if(action==='link'||action==='execute'){
    if(!Object.hasOwn(workPhases,fields.phase)||!/^([1-9]\d*)$/.test(String(fields.round))||Number(fields.round)>999)throw new Error('실행 단계와 라운드(1~999)를 확인하세요');
    const store=new CardStore(this.home);
    let executionKey=fields.execution;
    // 이 실행을 이미 연결한 다른 업무. 새로 만드는 실행은 아직 주소가 없어 겹칠 수 없으므로 찾지 않는다.
    const [other]=action==='link'?this.listMatching(w=>w.key!==key&&w.executions.some(x=>x.key===executionKey)):[];
    if(action==='execute'){
     required(fields.title,'실행 제목',200);required(fields.body,'실행 지시');
     if(checkDifficulty(fields.difficulty)&&fields.phase==='review')throw new Error('검수 실행에는 난이도 hard를 둘 수 없다 — 작업자 단계(implementation·fix·research) 실행에만 뜻이 있다');
     // 한 번 끝낸 실행 ID를 재사용하지 않는다. 발령은 기존 card/send 명령으로 한다.
     const card=store.create({repo:old.repo,id:`exec-${randomUUID()}`,repoPath:old.repoPath,title:fields.title,body:fields.body,difficulty:fields.difficulty,by});executionKey=card.key;
    }else store.get(executionKey);
    if(other)throw new Error(`다른 업무에 연결된 실행: ${other.key}`);
    this.#assertKeepsReview(current,action,fields,readers);
    const link={key:executionKey,phase:fields.phase,round:Number(fields.round)};
    const index=next.executions.findIndex(x=>x.key===executionKey);
    if(index<0)next.executions.push(link);else next.executions[index]=link;
   }else if(action==='unlink'){
    if(!next.executions.some(x=>x.key===fields.execution))throw new Error('이 업무에 연결되지 않은 실행');
    this.#assertKeepsReview(current,action,fields,readers);
    next.executions=next.executions.filter(x=>x.key!==fields.execution);
   }else if(action==='mail'){
    const entries=readers.readEntries();if(entries.some(x=>x.broken))throw new Error('원장 손상: 우편 연결 불가');
    const matches=entries.filter(x=>x.kind==='send'&&(x.mailId===fields.mail||x.digest===fields.mail));
    if(matches.length!==1)throw new Error('고유한 우편 ID 필요: 우편 없음 또는 같은 본문으로 여러 번 보냄');
    if(!next.mailRefs.includes(fields.mail))next.mailRefs.push(fields.mail);
   }else if(action==='complete'||action==='cancel'||action==='reopen'){
    // 담당 확인과 마감 관문이 같은 원장을 쓴다(마감 한 번에 원장 전체 읽기 한 번).
    let ledger=null;const ledgerOnce=()=>ledger??=readers.readEntries();
    if(!(isUserActor(by)||by===effectiveWorkOwner(current,ledgerOnce())))throw new Error('책임 감독 또는 사용자가 업무의 최종 결과를 확인해야 합니다');
    if(action==='reopen'){
     if(!['done','cancelled'].includes(old.status))throw new Error('종료한 업무만 다시 열 수 있습니다');
     // 닫힌 동안 책임자 이름이 자유 세션(solo)이 됐으면 다시 열지 않는다(열면 solo가 책임·차례를 갖는다). 이미 읽은 원장만 본다.
     for(const name of new Set([old.owner,effectiveWorkOwner(current,ledgerOnce())]))assertNotSoloAssignee({role:name,entries:ledgerOnce(),what:'업무 책임(owner)을 맡길'});
     next.status='open';next.result='';next.turnOwner=effectiveWorkOwner(current,ledgerOnce());delete next.waitUntil;delete next.waitUntilSetAt;delete next.waiting;next.turnAt=next.at;next.turnBy=by;
    }else{
     const cards=readers.readCards(),entries=ledgerOnce();
     // 이 업무의 실행 카드는 본문까지 열어 본다. 본문 파일(card.md)이 없으면 그 카드를 닫지 못하므로 업무도 마감하지 않는다.
     const store=new CardStore(this.home),known=new Set(cards.map(c=>c.key));
     for(const x of old.executions)if(known.has(x.key))store.get(x.key);
     const center=buildCardCenter({cards,entries,tree:[],runtimeKnown:false});
     const unresolved=old.executions.filter(x=>{const card=center.cards.find(c=>c.key===x.key);return !card||card.ambiguous||!closableExecution(card);});
     if(unresolved.length)throw new Error(`끝나지 않은 실행 ${unresolved.length}건: ${unresolved.slice(0,3).map(x=>remainingText(x,center.cards.find(c=>c.key===x.key))).join(', ')}${unresolved.length>3?` 외 ${unresolved.length-3}건`:''}. 실행을 마치거나 취소하고, 담당을 바꿨다면 명시 인계 또는 완료 확정(kadan done)을 한 뒤 업무 결과를 확인하세요`);
     next.result=required(fields.result,'최종 결과와 확인 근거');next.status=action==='complete'?'done':'cancelled';next.turnOwner='';delete next.waitUntil;delete next.waitUntilSetAt;delete next.waiting;
     closePlan=planCardClose(old.executions,center.cards);
     replyInput={work:old,entries,cards};
    }
   }else throw new Error('알 수 없는 업무 변경');
   appendStream(this.home,keyStream(key),next);
   // 버전은 업무 기록을 쓴 뒤 같은 트랜잭션 안에서 적는다: 커밋 전에는 끼어들 수 없고, 그 뒤에 붙는 줄은 모두 버전을 올린다.
   if(closePlan)onClosePlan?.(closePlan,storageVersion(this.home),{...replyInput,closedRevision:next.revision});
   return this.get(key);
  }
 }
}
