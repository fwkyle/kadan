import {taskIdentity,taskConnectionError} from './task-identity.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {isUserActor} from './actors.mjs';
import {createHash,randomUUID} from 'node:crypto';
import {storageMode,transaction,readStream,appendStream,databaseIdentity,storageVersion} from './storage.mjs';
import {WorkStore} from './work-store.mjs';
import {CardStore} from './card-store.mjs';
import {readLedger,readRecoveryLedger,appendLedger} from './ledger.mjs';
import {createReadAhead} from './read-ahead.mjs';
import {appendDomainLedger,prepareCandidates} from './ledger-domains.mjs';
import {effectiveCardRole,effectiveTurnOwnership,effectiveWorkOwner,effectiveWorkOwnership} from './handover-state.mjs';
import {assertNotSoloAssignee} from './solo-guard.mjs';
import {checkFamilies,readSettings} from './runner-settings.mjs';
import {launchIdentityOf} from './ai-identity.mjs';
import {launchStart, withoutLateStops} from './lifecycle-tail.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
// 책임자는 저장된 원문으로 찍는다. 감독 인계는 업무 범위 변경이 아니므로 인계 뒤에도 돌던 자동 전달이 이어진다.
const workStamp=w=>hash(JSON.stringify([w.goal,w.scope,w.acceptance,w.owner,w.board,w.repoPath,...(w.preset?[w.preset]:[])]));
const cardStamp=c=>hash(JSON.stringify([c.body,c.scope,c.repoPath]));
// gate: 2라운드 검수도 수정 필요면 감독이 범위 잠금·경고선을 확인할 때까지 3라운드 수정을 보내지 않는다(KDN-TODO-534).
const terminal=['pass','exception','gate','boundary','limit'];
const closed=['done','cancelled','superseded','archived'];
// 열어 보지 않고 읽을 수 있음이 분명한가: 내 소유의 일반 파일이고 읽기가 허용됐다. 분명하지 않으면 부르는 쪽이 실제로 읽어 본다.
// 열거나 access로 물으면 카드 1만 장에 0.15초라 잠금 안에서는 stat 한 번(0.03초)만 쓴다(2026-12-31 실측).
const readable=file=>{const s=fs.statSync(file);return s.isFile()&&s.uid===process.getuid?.()&&(s.mode&0o400)!==0;};
const actorOK=(by,owner)=>isUserActor(by)||by===owner;
const session=role=>`kadan-${role}`;
// 그 역할의 지금 세대를 띄운 start. 다시 친 start(명령·모델 없음, 시각 다름)는 건너뛴다. 못 찾으면 마지막 start 그대로다.
const originOf=(entries,role)=>{const own=entries.filter(e=>e.role===role&&['start','stop'].includes(e.kind));return launchStart(own)??own.findLast(e=>e.kind==='start');};
const processAlive=pid=>{if(!Number.isInteger(pid)||pid<=0)return false;try{process.kill(pid,0);return true;}catch(e){if(e.code==='ESRCH')return false;throw e;}};

// 이 스트림도 기존 SQLite events/heads를 사용한다. 외부 전달 예약은 반드시 먼저 커밋한다.
export class AutomaticReview {
 constructor({home,by='사람',floor,send,observeDone=()=>null,now=()=>Date.now()}){
  Object.assign(this,{home,by,floor,send,observeDone,now});
  this.forget();
  // 카드 저장소가 담당을 구할 때도 같은 읽개로 이어 읽는다.
  const readers={readEntries:()=>this.ledgerRows(),readCards:()=>this.cardRows()};
  this.works=new WorkStore(home);this.cards=new CardStore(home,{readers});
 }
 stream(key){this.cards.dir(key);return `automatic-review/${key}/events.jsonl`;}
 locked(fn){
  if(storageMode(this.home)==='none')throw new Error('자동 전달에는 기존 SQLite 저장소가 필요합니다');
  this.holding={}; // 이 잠금 안에서 본문까지 확인한 카드 목록(cardList)
  try{return transaction(this.home,fn);}
  // 되돌린 쓰기의 줄 번호는 다음 쓰기가 다시 쓴다. 그 안에서 읽어 둔 원장은 번호가 같아도 내용이 다르므로 버린다.
  catch(e){this.forget();throw e;}finally{this.holding=null;}
 }
 forget(){this.ledgerCache=null;this.readers=createReadAhead(this.home,{checkHeads:true});}
 // 원장과 카드 요약. 앞서 읽은 뒤에 붙은 줄만 이어 읽는다. 원장의 위치를 모르면 읽은 것을 버리고 매번 처음부터 읽는다.
 ledgerRows(){if(this.ledgerAt())return this.readers.readEntries();this.forget();return readLedger(this.home);}
 cardRows(){if(this.ledgerAt())return this.readers.readCards();this.forget();return this.cards.listSummaries();}
 // 작업 주소를 풀 카드 목록. 판정은 cards.list()와 같아야 한다: 이어 읽지 못했거나, 요약이 고르지 않는 주소가 있거나,
 // 본문을 읽을 수 없는 카드가 있으면 그 읽기로 돌아가 같은 결과나 오류를 낸다(무관한 카드의 손상이 중단 통지까지 막으면 안 된다).
 // 본문은 DB 밖의 파일이라 카드 줄이 그대로여도 바뀐다. 잠금마다 새로 확인하고, 같은 잠금 안에서는 한 번만 한다.
 // 카드가 10배면 잠금 안의 이 확인도 10배다(본문은 읽지 않는다).
 cardList(){
  try{
   const cards=this.cardRows();
   if(this.holding?.cards===cards)return cards;
   if(this.cards.listAddresses().length===cards.length&&cards.every(card=>readable(card.path))){
    if(this.holding)this.holding.cards=cards;
    return cards;
   }
  }catch{/* 아래에서 같은 오류를 낸다 */}
  return this.cards.list();
 }
 // 쓰기 잠금을 잡기 전에 원장·카드를 읽어 둔다. 잠금 안에서는 그 뒤에 붙은 줄만 이어 읽고 판정한다(read-ahead.mjs).
 // 바뀐 줄이 없으면 위치만 확인하고 끝난다. 읽지 못하면 넘어간다: 잠금 안의 읽기가 같은 오류를 낸다.
 readAhead(){try{this.entries();}catch{/* 잠금 안에서 다시 읽는다 */}}
 get(key){const rows=readStream(this.home,this.stream(key),{optional:true});return rows.at(-1)||null;}
 save(s,patch){const next={...s,...patch,revision:(s.revision||0)+1,at:new Date(this.now()).toISOString(),by:this.by};appendStream(this.home,this.stream(s.key),next);return next;}
 // 원장 전체를 카드 주소로 해석한 목록. DB 파일과 마지막 줄 번호가 그대로면 앞서 읽은 것을 다시 쓴다(12-27 F01).
 // 줄이 붙었으면 그 줄만 이어 읽고 목록을 다시 해석한다. 원장이 10배면 첫 읽기·해석 시간과 들고 있는 메모리가 10배다.
 // 받는 쪽은 이 배열과 줄을 고치지 않는다. 손상된 원장은 들고 있지 않는다.
 entries(){
  const at=this.ledgerAt(),kept=this.ledgerCache;
  if(at&&kept?.identity===at.identity&&kept.version===at.version)return kept.rows;
  this.ledgerCache=null; // 새로 해석하는 동안 옛 목록까지 함께 쥐지 않는다
  const raw=this.ledgerRows(),cards=this.cardList();
  // 원장도 카드도 그대로면(이 흐름의 상태 줄만 붙은 때) 앞서 해석한 목록이 맞다.
  let rows=kept?.raw===raw&&kept.cards===cards?kept.rows:null;
  if(!rows){
   if(raw.some(x=>x.broken))throw new Error('원장 손상: 자동 전달 중단');
   rows=taskIdentity(cards).project(raw);
  }
  if(at)this.ledgerCache={...at,raw,cards,rows};
  return rows;
 }
 // 지금 원장의 위치. 반드시 원장을 읽기 전에, 파일 식별값부터 얻는다: 늦게 얻으면 읽는 도중 붙은 줄을 놓친다(prepareOutsideLock과 같다).
 // 하나라도 모르면 null이고, 그때는 매번 새로 읽는다.
 ledgerAt(){
  try{
   const identity=databaseIdentity(this.home),version=storageVersion(this.home);
   return version===null?null:{identity,version};
  }catch{return null;}
 }
 // 지금 책임 감독(확정된 인계 반영). 종류 색인으로 인계 줄만 읽어, 2초마다 도는 step에서도 원장 크기와 무관하다.
 ownerOf(w,handovers=this.handovers()){return effectiveWorkOwner(w,handovers);}
 handovers(){return readRecoveryLedger(this.home,['handover']);}
 // 설정한 통지 수신자의 책임을 지금 진 역할. 설정한 뒤에 확정된 인계만 따라간다. moved: 그런 인계가 있었는가(왕복이면 이름은 같다).
 // 설정 시각은 이 세대가 수신자로 처음 적힌 줄의 시각이다. 이 업무의 자동 전달 흐름(라운드 수만큼)과 인계 줄만 읽는다.
 notifyHolder(s,handovers=this.handovers()){
  const fixed=s.identities.notify,same=JSON.stringify(fixed);
  const saved=readStream(this.home,this.stream(s.key),{optional:true});
  const since=saved.find(x=>JSON.stringify(x.identities.notify)===same)?.at??s.at;
  // 저장 전 설정(configure)의 새 수신자는 적힌 시각이 없다. 그 앞의 인계는 이 수신자의 것이 아니다.
  if(!since)return {role:fixed.role,moved:false};
  const {owner,at}=effectiveWorkOwnership({owner:fixed.role,at:since},handovers);
  return {role:owner,moved:owner!==fixed.role||at!==since};
 }
 // 최종 통지를 받을 세대. 인계가 없었으면 설정한 세대 그대로, 있었으면 후임의 확인된 현재 세대다. 자유 세션이면 거절한다.
 notifyIdentity(s){
  const {role,moved}=this.notifyHolder(s);
  if(!moved)return s.identities.notify;
  assertNotSoloAssignee({home:this.home,role,what:'자동 전달 통지를 보낼'});
  return this.identity(role);
 }
 // 업무 차례가 이 자동 전달 밖의 역할에게 있는가. 차례는 적힌 이름이 아니라 확정된 인계를 반영한 지금 담당이다.
 // 작업자·검수자와 지금 통지 수신자, 인계로 이어받은 책임 감독의 차례는 밖이 아니다. 설정 때의 수신자 이름은 인계로 떠났으면 밖이다.
 // 되받아 이름이 처음과 같은 책임 감독도 이어받은 것이다. 이름이 아니라 책임이 붙은 시각까지 견준다.
 // 인계 줄은 차례가 적혀 있을 때만 종류 색인으로 읽는다(원장이 10배여도 확정 인계 수에만 비례).
 turnTaken(s,w){
  if(!w.turnOwner)return false;
  const handovers=this.handovers(),turn=effectiveTurnOwnership(w,handovers).owner;
  if([s.identities.worker,s.identities.reviewer].some(x=>x.role===turn))return false;
  const {owner,at}=effectiveWorkOwnership(w,handovers),inherited=owner!==w.owner||at!==effectiveWorkOwnership(w,[]).at;
  return !(inherited&&turn===owner||turn===this.notifyHolder(s,handovers).role);
 }
 identity(role){
  if(typeof role!=='string'||! /^[\p{L}\p{N}_-]+$/u.test(role))throw new Error('담당 역할 이름 필요');
  const rows=this.entries(),last=withoutLateStops(rows.filter(e=>e.role===role&&['start','stop'].includes(e.kind))).at(-1);
  const pid=last?.panePid??last?.rottiePid;
  if(last?.kind!=='start'||!pid||last.session!==session(role)||last.floor!==this.floor.name)throw new Error(`시작 기록 확인 불가: ${role}`);
  if(!this.floor.alive(session(role))||String(this.floor.pid(session(role)))!==String(pid))throw new Error(`PID 변경 또는 세션 없음: ${role}`);
  // 지문은 띄운 기록으로 만든다: 살아 있는 세션에 start를 다시 쳐도 같은 세대이고, stop·새 프로세스면 달라진다.
  return {role,pid:String(pid),start:hash(JSON.stringify(originOf(rows,role)))};
 }
 reference(key){const c=this.cards.get(key);if(['draft','hold','cancelled','superseded','archived'].includes(c.status)||!c.scope)throw new Error(`원본 카드 사용 불가: ${key}`);return {key,path:c.path,stamp:cardStamp(c)};}
 configure(key,{revision,implementation,review,worker,reviewer,notify,deadline,nextBlock=false}){
  this.readAhead();
  return this.locked(()=>{
   const w=this.works.get(key),old=this.get(key),owner=this.ownerOf(w);
   if(!actorOK(this.by,owner))throw new Error('책임 감독이 자동 전달을 설정해야 합니다');
   if(Number(revision)!==w.revision||w.status!=='open'||!w.board)throw new Error('열린 업무·최신 revision·판이 필요합니다');
   const gate=old?.status==='gate'; // 관문은 같은 블록이라 같은 두 세션으로 잇는다
   if(gate&&nextBlock)throw new Error('2라운드 관문은 같은 블록의 3라운드로 잇습니다. --next-block 없이 다시 설정하세요');
   if(old&&!gate&&(!nextBlock||old.status!=='boundary'))throw new Error('기존 설정은 재시작으로 덮을 수 없습니다. 블록 경계에서만 다음 블록 설정');
   if(!old&&nextBlock)throw new Error('이전 블록 없음');
   const identities={worker:this.identity(worker),reviewer:this.identity(reviewer),notify:this.identity(notify||owner)};
   if(new Set(Object.values(identities).map(x=>x.role)).size!==3||identities.worker.pid===identities.reviewer.pid)throw new Error('작업자·독립검수자·감독은 서로 다른 세션이어야 합니다');
   // 자유 세션(solo)은 자동 전달의 작업자·검수자·통지 수신자로 받지 않는다. 설정을 저장하기 전에 거절한다(solo-guard.mjs).
   // 원장은 여기서 한 번 읽어 세 역할의 검사와 아래 모델 계열 확인이 함께 쓴다.
   const entries=this.entries();
   for(const kind of ['worker','reviewer','notify'])assertNotSoloAssignee({role:identities[kind].role,entries,what:kind==='notify'?'자동 전달 통지를 보낼':'자동 전달 담당을 맡길'});
   // 실제로 띄운 모델의 계열이 같으면 자기 검수다. 모르는 계열끼리는 막지 않는다.
   // 모델은 띄운 명령에서 읽는다(-m 포함). 명령을 읽을 수 없으면 기록의 모델 칸, 그것도 없으면 모름이다.
   const startedModel=role=>{const origin=originOf(entries,role);return launchIdentityOf(origin?.cmd).model??origin?.model;};
   checkFamilies({worker:{model:startedModel(worker)},reviewer:{model:startedModel(reviewer)}},readSettings(this.home)?.families);
   if(old){
    if(workStamp(w)!==old.workStamp||JSON.stringify(w.executions)!==JSON.stringify(old.links))throw new Error('업무 범위 또는 실행 연결 변경');
    const moved=kind=>JSON.stringify(identities[kind])!==JSON.stringify(old.identities[kind]);
    if(gate&&(moved('worker')||moved('reviewer')))
     throw new Error('2라운드 관문은 같은 작업자·검수자 세션으로만 잇습니다. 세션이 바뀌었으면 수동 발령으로 이어 가세요');
    const history=gate?[]:readStream(this.home,this.stream(key));
    for(const past of history)for(const kind of ['worker','reviewer'])for(const previous of ['worker','reviewer']){
     if(identities[kind].start===past.identities[previous].start||identities[kind].pid===past.identities[previous].pid)throw new Error('다음 블록은 이전 두 세션을 모두 교대해야 합니다. 과거 블록 세션도 재사용하지 않습니다');
    }
    if(implementation!==old.references.implementation.key||review!==old.references.review.key
     ||deadline!==undefined&&deadline!==old.deadline)
     throw new Error(`${gate?'2라운드 관문':'다음 블록'}에서 원본·시한을 변경할 수 없습니다`);
   }
   const references={implementation:this.reference(implementation),review:this.reference(review)};
   if(old&&JSON.stringify(references)!==JSON.stringify(old.references))throw new Error('원본 범위 변경');
   const round=old?old.round+1:Math.max(0,...w.executions.filter(x=>['implementation','fix','review'].includes(x.phase)).map(x=>x.round))+1;
   if(round>18)throw new Error('업무 전체 18라운드 상한');
   const until=old?.deadline??deadline??null;
   if(until!==null&&(!Number.isFinite(Date.parse(until))||Date.parse(until)<=this.now()))throw new Error('유효한 기존 시한 필요');
   const s={key,revision:old?.revision||0,status:'ready',phase:old?'fix':'implementation',round,block:Math.floor((round-1)/3)+1,workStamp:workStamp(w),links:w.executions,references,identities,deadline:until,current:null,report:null,previous:old?.report||null,notification:null,reason:'',claim:null};
   this.guard(s);
   return this.save(s,{});
  });
 }
 guard(s,{target=null,allowCurrentDone=false}={}){
  const w=this.works.get(s.key);
  if(w.status!=='open')throw new Error(`업무 ${w.status}: 자동 전달 중단`);
  if(workStamp(w)!==s.workStamp||JSON.stringify(w.executions)!==JSON.stringify(s.links))throw new Error('업무 범위·담당·실행 연결 변경');
  if(this.turnTaken(s,w))throw new Error('다른 담당이 업무 차례를 점유');
  if(s.deadline&&this.now()>=Date.parse(s.deadline))throw new Error('기존 시한 도달');
  if(s.previous?.sha256&&hash(fs.readFileSync(s.previous.resultFile))!==s.previous.sha256)throw new Error('확인 뒤 결과 파일 변경');
  for(const ref of Object.values(s.references))if(JSON.stringify(this.reference(ref.key))!==JSON.stringify(ref))throw new Error('원본 카드 범위 변경');
  const entries=this.entries(),cards=this.cardList(),identity=taskIdentity(cards);
  for(const kind of ['worker','reviewer']){
   const expected=s.identities[kind];
   if(JSON.stringify(this.identity(expected.role))!==JSON.stringify(expected))throw new Error(`시작 세대 변경: ${expected.role}`);
  }
  if(s.current){
   const c=this.cards.get(s.current.key),role=effectiveCardRole(c,entries,identity);
   if(c.role!==s.current.role||role!==s.current.role||cardStamp(c)!==s.current.stamp||!['assigned',...(allowCurrentDone?['done']:[])].includes(c.status))throw new Error('현재 실행 보류·취소·범위·담당 변경');
   if(c.turnOwner&&c.turnOwner!==s.current.role)throw new Error('다른 담당이 실행 차례를 점유');
   if(target)this.cards.checkSend(c.key,target,cards,this.ledgerRows());
  }
  const ownedRoles=[s.identities.worker.role,s.identities.reviewer.role];
  for(const c of cards){
   if(c.key===s.current?.key||closed.includes(c.status))continue;
   const role=effectiveCardRole(c,entries,identity);
   if(!ownedRoles.includes(role))continue;
   if(c.status==='assigned'&&!entries.some(e=>e.kind==='done'&&!taskConnectionError(e)&&e.role===role&&e.executionKey===c.key))throw new Error(`다른 실행이 담당을 점유: ${c.key}`);
  }
  for(const e of entries.filter(e=>e.kind==='send'&&e.taskId&&ownedRoles.includes(e.role)&&e.transport!=='mailbox')){
   if(taskConnectionError(e))throw new Error(`기록 연결 실패: ${e.rawTaskId}`);
   if(e.executionKey===s.current?.key)continue;
   const task=e.executionKey||e.taskId,c=cards.filter(x=>task.includes('/')?x.key===task:x.id===task);
   if(!entries.some(d=>d.kind==='done'&&!taskConnectionError(d)&&d.role===e.role&&d.taskId===e.taskId)&&!(c.length===1&&closed.includes(c[0].status)))throw new Error(`다른 미완료 발령이 담당을 점유: ${e.taskId}`);
  }
  return w;
 }
 report(key,{execution,outcome,resultFile}){
  return this.locked(()=>{
   const s=this.get(key);
   if(s?.current?.key===execution&&!['sending','waiting'].includes(s.status))throw new Error(`자동 전달이 ${s.status}로 멈춰 있어 auto-report를 받지 않습니다(자동 상태는 되살아나지 않습니다). 손으로 끝까지 가려면: kadan card report ${execution} --revision <최신 revision> --outcome <implemented|pass|changes|exception> → 직속 감독에게 완료 통지 1회 → 감독이 done → kadan work execute <업무> --phase review --assign <검수자> --dispatch(이미 만든 카드면 work link 뒤 dispatch). 상세: docs/automatic-review.md '예외 뒤 수동 재발령'`);
   if(!s||!s.current||s.current.key!==execution||!['sending','waiting'].includes(s.status))throw new Error('현재 자동 실행의 보고가 아닙니다');
   if(this.by!==s.current.role)throw new Error('배정된 담당만 결과를 보고할 수 있습니다');
   const allowed=s.phase==='review'?['pass','changes','exception']:['implemented','exception'];
   if(!allowed.includes(outcome))throw new Error('실행 완료와 품질 판정을 구분해 명시하세요');
   resultFile=this.cards.resultLocation(execution,resultFile);
   const report={execution,outcome,resultFile};
   if(s.report){if(['execution','outcome','resultFile'].some(k=>report[k]!==s.report[k]))return this.stop(s,'기존 보고와 충돌: 감독 확인 필요');return s;}
   return this.save(s,{report});
  });
 }
 stop(s,reason,status='exception'){return this.save(s,{status,reason,claim:null});}
 prepare(s){
  const w=this.guard(s,{allowCurrentDone:true});
  const ref=s.references[s.phase==='review'?'review':'implementation'];
  const role=s.identities[s.phase==='review'?'reviewer':'worker'].role;
  const body=[`# 자동 전달 — ${s.phase} / ${s.round}라운드`,`원본 지시: ${ref.path}`,`업무 정본: kadan work show ${s.key}`,
   `원본의 범위·검증·시한을 그대로 따른다. 원본과 최신 card show를 읽어라. 검수자는 수정하지 않는다.`,
   s.previous?`직전 실행 결과 원문: ${s.previous.resultFile} (SHA256 ${s.previous.sha256})`:'',
   `이번 실행의 card show에 표시된 resultPath에 보고서, evidenceDir에 검증 자료를 쓴다. 원본 카드나 직전 실행의 결과 경로를 재사용하지 않는다. 제품 코드·설계·사용 설명서는 대상 레포에 둔다.`,
   `이번 자동 경로에서는 정상 중간 완료 편지를 감독에게 보내지 않는다. 결과 파일을 완성하고 현재 실행ID로 kadan work auto-report ${s.key} --execution <저장소/현재실행ID> --outcome ${s.phase==='review'?'pass|changes|exception':'implemented|exception'}를 실행한다. result-file 생략 시 현재 실행의 resultPath를 사용한다.`,
   '구현 자체 실패·범위 밖 수정·판정 불명확은 exception이다. changes는 승인 범위 안의 품질 수정에만 쓴다.',
   '이어 자기 화면 마지막 줄에 완료 마커를 출력한다. 형식: KADAN:DONE <카드id> <ok 또는 failed>. 새 실행ID는 이 중앙 카드의 ID다.'].filter(Boolean).join('\n\n');
  const next=this.works.change(s.key,'execute',{title:`자동 ${s.phase} ${s.round}라운드`,body,phase:s.phase,round:s.round},{revision:w.revision,by:this.by,note:'명시 설정한 구현·검수 자동 전달'});
  const link=next.executions.at(-1),created=this.cards.get(link.key);
  // 구현·수정 실행은 자동 설정이 가리키는 원본 작업 카드의 '지금' 난이도를 이어받는다(감독이 블록 사이에 올릴 수 있다). 검수 실행에는 적지 않는다.
  const level=s.phase==='review'?null:this.cards.get(s.references.implementation.key,{body:false}).difficulty;
  const card=this.cards.update(link.key,{status:'assigned',scope:w.scope,board:w.board,role,rallyId:w.id,rallyTitle:w.title.slice(0,160),rallyRound:String(s.round),rallyStep:s.phase,...(level==='hard'?{difficulty:'hard'}:{})},{revision:created.revision,by:this.by,note:'기존 원본 기준과 자동 전달 설정으로 배정'});
  appendLedger({kind:'plan',board:w.board,...taskIdentity(this.cardList()).write(card.key),by:this.by},this.home);
  return this.save(s,{status:'ready',links:next.executions,report:null,current:{key:card.key,role,stamp:cardStamp(card),path:card.path},claim:null});
 }
 // 화면에서 완료를 처음 본 걸음은 아무것도 쓰지 않고 잠금을 놓는다. 원발령 후보는 원장 전체에서 찾으므로 잠금 밖에서 찾고,
 // 다시 잡은 잠금에서 모든 조건을 처음부터 다시 본다. 화면은 실행마다 한 번만 읽는다.
 step(key){
  // 전달 중이거나 끝난 업무의 걸음은 원장을 보지 않으므로 읽지 않는다.
  if(['ready','waiting'].includes(this.get(key)?.status))this.readAhead();
  let action=this.advance(key);
  // 후보를 찾는 사이 다른 걸음이 다음 실행으로 넘겼으면 그 실행의 후보를 밖에서 다시 찾는다. 두 번까지만 한다.
  for(let tries=0;action.seen&&tries<2;tries++){
   const seen={...action.seen,candidates:prepareCandidates(action.seen.entry,this.home)};
   this.readAhead();
   action=this.advance(key,seen);
  }
  if(action.seen)return this.get(key); // 아직 아무것도 기록하지 않았다. 다음 걸음이 다시 본다.
  if(!action.kind)return action.state;
  const delivered=this.deliver(action);
  if(terminal.includes(delivered.status)&&!delivered.notification){
   const notice=this.locked(()=>this.reserveNotice(this.get(key)));
   return notice.kind?this.deliver(notice):notice.state;
  }
  return delivered;
 }
 advance(key,seen=null){
  return this.locked(()=>{
   let s=this.get(key);if(!s)throw new Error('자동 전달이 설정되지 않은 업무');
   if(!isUserActor(this.by)&&this.by!==this.ownerOf(this.works.get(key)))throw new Error('책임 감독이 전달 프로그램을 실행해야 합니다');
   if(['sending','notifying'].includes(s.status)){
    if(processAlive(s.claimOwner))return {state:s}; // 살아 있는 전달과 경쟁하지 않는다.
    if(s.status==='notifying')return {state:this.save(s,{status:s.terminal,notification:{status:'unknown',error:'통지 예약 뒤 프로그램 종료: 재전송 금지'},claim:null})};
    return this.reserveNotice(this.stop(s,'전송 예약 뒤 프로그램 종료: 전달 여부 불명확, 재전송 금지'));
   }
   if(terminal.includes(s.status))return this.reserveNotice(s);
   try{
    this.guard(s,{allowCurrentDone:s.status==='waiting'});
    if(s.status==='waiting'){
     const entries=this.entries(),address=taskIdentity(this.cardList()).write(s.current.key),id=address.taskId;
     const sendIndex=entries.findIndex(e=>e.kind==='send'&&!taskConnectionError(e)&&e.taskId===id&&e.role===s.current.role);
     if(sendIndex<0)throw new Error('현재 실행 전달 영수증 없음');
     let done=entries.slice(sendIndex+1).find(e=>e.kind==='done'&&!taskConnectionError(e)&&e.taskId===id&&e.role===s.current.role);
     if(!done){
      const known=seen?.execution===s.current.key,result=known?seen.entry.result:this.observeDone(s);
      if(result){
       if(!['ok','failed'].includes(result))throw new Error('완료 마커 판정 불명확');
       const entry={kind:'done',role:s.current.role,...address,result,by:this.by};
       if(!known)return {seen:{execution:s.current.key,entry}};
       appendDomainLedger(entry,this.home,seen.candidates);done={result};
      }
     }
     if(!done)return {state:s};
     if(done.result!=='ok')return this.reserveNotice(this.stop(s,'실행 자체 실패 또는 완료 판정 불명확'));
     if(!s.report)return {state:s};
     if(!fs.existsSync(s.report.resultFile))return {state:s};
     if(!fs.statSync(s.report.resultFile).isFile())throw new Error('결과 경로가 파일이 아님');
     const bytes=fs.readFileSync(s.report.resultFile);if(!bytes.length)return {state:s};
     const report={...s.report};
     let c=this.cards.get(s.current.key);
     c=this.cards.report(c.key,{revision:c.revision,resultFile:report.resultFile,outcome:report.outcome,by:s.current.role});
     report.sha256=c.result.sha256;
     if(c.status==='assigned')this.cards.update(c.key,{status:'done'},{revision:c.revision,by:this.by,note:`현재 실행 완료 근거와 결과 파일 확인: ${report.resultFile}`});
     s=this.save(s,{report,previous:report});
     if(report.outcome==='exception')return this.reserveNotice(this.stop(s,'담당이 예외로 보고함'));
     if(s.phase==='review'){
      if(report.outcome==='pass')return this.reserveNotice(this.stop(s,'품질 PASS 보고: 감독의 최종 판단 대기','pass'));
      if(s.round>=18)return this.reserveNotice(this.stop(s,'업무 전체 18라운드 상한','limit'));
      if(s.round===2)return this.reserveNotice(this.stop(s,'2라운드 검수도 수정 필요: 3라운드 전에 범위 잠금·경고선을 확인하세요. '
       +'이어 가려면 같은 두 세션으로 auto-configure(--next-block 없이) 뒤 auto-run','gate'));
      if(s.round%3===0)return this.reserveNotice(this.stop(s,'3번째 검수도 수정 필요: 새 두 세션으로 다음 블록 판단','boundary'));
      s=this.save(s,{phase:'fix',round:s.round+1,status:'ready'});
     }else s=this.save(s,{phase:'review',status:'ready'});
     s=this.prepare(s);
    }else if(!s.current)s=this.prepare(s);
    this.guard(s,{target:s.current.role});
    const baseline=this.floor.read(session(s.current.role));
    if(typeof baseline!=='string'&&typeof baseline?.text!=='string')throw new Error('발령 전 화면 읽기 실패');
    s=this.save(s,{status:'sending',claim:randomUUID(),claimOwner:process.pid,baseline:typeof baseline==='string'?baseline:baseline.text});
    return {state:s,kind:'execution'};
   }catch(e){return this.reserveNotice(this.stop(s,e.message));}
  });
 }
 reserveNotice(s){
  if(s.notification)return {state:s};
  const state=this.save(s,{status:'notifying',terminal:s.status,claim:randomUUID(),claimOwner:process.pid,notification:{status:'reserved'}});
  return {state,kind:'notice'};
 }
 deliver({state:s,kind}){
  let receipt,error;
  try{
   // DB 예약 커밋 뒤 마지막 배정·범위 검사. 전송 바로 앞의 PID 검사는 guardedSend가 다시 한다.
   this.locked(()=>{
    const fresh=this.get(s.key);if(fresh.claim!==s.claim||fresh.status!==s.status)throw new Error('전달 예약 변경');
    if(kind==='execution')this.guard(fresh,{target:s.current.role});
   });
   const receiver=()=>kind==='execution'?s.identities[s.phase==='review'?'reviewer':'worker']:this.notifyIdentity(s);
   const identity=receiver();
   // 업무에서 떼거나 옮긴 실행의 주소를 통지에 붙이면 전송이 거절된다. 업무만 연결하고 끊어진 실행은 본문에 적는다.
   const cut=kind==='notice'&&s.current&&!this.works.get(s.key).executions.some(e=>e.key===s.current.key);
   if(JSON.stringify(this.identity(identity.role))!==JSON.stringify(identity))throw new Error('통지 또는 발령 수신 세대 변경');
   receipt=this.send({role:identity.role,pid:identity.pid,taskId:kind==='execution'?taskIdentity(this.cardList()).taskIdFor(this.cards.get(s.current.key)):undefined,
    ...(kind==='execution'?{roleProfile:s.phase==='review'?'reviewer':'worker'}:{}),
    executionKey:cut?undefined:s.current?.key,workKey:s.key,
    transmit:fn=>this.locked(()=>{
     const fresh=this.get(s.key);if(fresh.claim!==s.claim||fresh.status!==s.status)throw new Error('전달 예약 변경');
     if(kind==='execution')this.guard(fresh,{target:s.current.role});
     // 통지는 그 사이 인계가 확정됐는지도 다시 본다.
     const fixed=JSON.stringify(identity);
     if(JSON.stringify(receiver())!==fixed||JSON.stringify(this.identity(identity.role))!==fixed)
      throw new Error('전송 직전 PID 변경');
     return fn();
    }),
    message:kind==='execution'?`중앙 카드 ${s.current.path} 및 최신 card show를 읽고 수행하라. 카드 id는 ${s.current.key.split('/')[1]}이다.`:
     `자동 전달 결과: ${s.key} / ${s.terminal} / ${s.reason} / 실행 ${s.current?.key||'없음'}${cut?'(업무와 연결이 끊김)':''} / 결과 ${s.report?.resultFile||'없음'}. kadan work auto-show ${s.key} 확인. 다음 행동(next action): 결과 근거와 미확정 done·빠진 검수/후속을 확인하고, kadan work show ${s.key}의 최신 revision·owner·전체 완료 조건을 대조하라. 전체 조건 충족 시 책임 owner만 work complete하며 PASS만으로 자동 마감하지 않는다.`});
  }catch(e){error={message:e.message,delivery:e.delivery||'unknown'};}
  return this.locked(()=>{
   const current=this.get(s.key);if(current.claim!==s.claim)return current;
   if(kind==='notice')return this.save(current,{status:s.terminal,claim:null,notification:{status:error?'unknown':'sent',...(error?{error}:{receipt})}});
   if(error)return this.stop(current,`전달 ${error.delivery}: ${error.message}`);
   return this.save(current,{status:'waiting',claim:null,receipt});
  });
 }
}
