import {assertWritable,transaction,appendStream,readStream,prepareOutsideLock} from './storage.mjs';
import {rowsAffect} from './ledger-delta.mjs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {CardStore} from './card-store.mjs';
import {WorkStore} from './work-store.mjs';
import {createReadAhead} from './read-ahead.mjs';
import {readRecoveryLedger,appendLedger} from './ledger.mjs';
import {autopilotWingmanSnapshot} from './autopilot.mjs';
import {readActiveHierarchy} from './hierarchy-register.mjs';
import {buildAutopilotNote} from './autopilot-note.mjs';
import {proceedEligibility,mayProceed,gatedDecisionText,holdBlocks,holdReason,PROHIBITED_SUMMARY,WORD_HINT} from './decision-proceed.mjs';
import {isMailTransfer} from './mail-routing.mjs';
import {createMailGenerations} from './mail-generation.mjs';
import {isUserActor,isSupervisorActor} from './actors.mjs';
import {homeSuperProfiles,superProfiles} from './super-role.mjs';
import {notifyUser,fitDiscord} from './user-notify.mjs';
import {DEFAULT_PORT} from './quickstart.mjs';
import {readDecisions} from './notify-threads.mjs';
import {loadRemoteConfig} from './remote-access.mjs';
import {readDecisionList} from './decision-reader.mjs';
import {loadDecisionBodyFile, writeDecisionBody, decisionBodyContent} from './decision-body.mjs';
import {canonicalRoleName,isKnownRole} from './cli-basics.mjs';
export {decisionSkipWarning} from './decision-reader.mjs';
const supervisor=isSupervisorActor;
const human=by=>isUserActor(by);
const UUID=/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi;
// 보이는 본문의 UUID를 앞 8자로 줄인다. 단 경로·주소 조각(/·~·./·../로 시작, ://, 슬래시 2개 이상)은 확인 경로가 깨지므로 그대로 둔다.
const keepWhole=tok=>/^[(\[<"'`]*(?:[/~]|\.{1,2}\/|[a-z][a-z0-9+.-]*:\/\/)/i.test(tok)||(tok.match(/\//g)??[]).length>=2;
const shortIds=text=>String(text).split(/(\s+)/).map(tok=>keepWhole(tok)?tok:tok.replace(UUID,m=>m.slice(0,8))).join('');
// 채팅 질문(--chat): kyle에게 이미 채팅으로 물은 질문을 가볍게 등록한다. 선택지·확인 경로를 자동으로 채운다.
export const CHAT_OPTIONS=Object.freeze(['추천대로 진행','보류']);
const CHAT_VERIFY_LINE='- 확인 경로 없음: 채팅 질문';
export const AUTO_BY='자동';
// 업무 명령이 채팅 결정을 닫을 때만 붙이는 내부 표시. 이름(AUTO_BY)은 역할도 쓸 수 있어 구분에 쓰지 않는다.
const AUTO_CLOSE=Symbol('autoClose');
const required=(v,name)=>{if(typeof v!=='string'||!v.trim())throw new Error(`${name} 필요`);return v.trim()};
// 새 결정 요청은 사용자가 답하기 전에 열어 볼 주소·절대경로, 또는 '확인 경로 없음: 이유' 줄이 있어야 한다.
export function assertVerifyPath(...texts){
 const text=texts.filter(t=>typeof t==='string').join('\n');
 if(/https?:\/\/\S/.test(text)||/(^|[\s(\[<"'`])\/[^\s\/]+\/\S/.test(text)||/^[ \t]*[-*]?[ \t]*확인 경로 없음:[ \t]*\S/m.test(text))return;
 const blank=/확인 경로 없음:/.test(text)?'"확인 경로 없음:" 뒤에 이유가 비어 있습니다. ':'';
 throw new Error(`확인 경로 필요: ${blank}질문이나 이유에 답하기 전에 열어 볼 주소나 절대경로를 한 줄에 하나씩 넣으세요. 예: "- PR: https://github.com/<조직>/<레포>/pull/<번호>", "- Preview: <배포 기록에서 확인한 실제 접속 주소>", "- 노션: https://www.notion.so/<페이지>", "- 결과 파일: /home/<이름>/.kadan/cards/<저장소>/<카드>/result.md". 열어 볼 대상이 없는 순수 방침 질문이면 "- 확인 경로 없음: <이유>" 줄을 넣으세요.`);
}
// 결정 요청 글이 있는 디코 스레드에 조용한 글 하나를 단다. 실패해도 던지지 않는다(취소 기록이 본체). 시험(KADAN_NOTIFY=off)에서는 보내지 않는다.
function postThreadNote(home,d,text){
 if(process.env.KADAN_NOTIFY==='off')return false;
 try{
  const threadId=readDecisions(home)[d.id]?.threadId;if(!threadId)return false;
  const r=spawnSync(process.execPath,[fileURLToPath(new URL('./cli.mjs',import.meta.url)),'discord','send','--thread',threadId,'--quiet',text],{env:{...process.env,KADAN_HOME:home},encoding:'utf8',timeout:15000});
  return r.status===0;
 }catch{return false;}
}
// 알림에 붙는 결정 링크. 원격 설정(remote-access.json)에 호스트가 있으면 공개 주소, 없으면 로컬 주소다. 서버 상태가 아니라 설정 파일을 읽는다.
export function decisionLink(home,id){
 const host=loadRemoteConfig(home)?.host;
 return host?`https://${host}/#decision-${id}`:`http://127.0.0.1:${DEFAULT_PORT}/#decision-${id}`;
}
// 화면에 돌려주는 결정에서 원격 감사 필드(answer.remote: 이메일·sub·IP)를 뺀다. 저장 기록에는 그대로 있다.
export function withoutAuditFields(d){
 if(!d?.answer||!('remote' in d.answer))return d;
 const {remote,...answer}=d.answer;return {...d,answer};
}
// 물은 시각(at) 뒤에 확정된 인계를 원장 순서로 따라간 지금 담당. 옛 이름 앞 새 우편은 kadan send가 거절한다(KDN-TODO-538).
// 카드 결정도 요청한 역할의 인계를 따른다: 인계의 taskIds는 선임이 직접 맡은 카드라, 슈퍼감독이 작업자 카드로 물은 결정은 들어 있지 않다.
// 하나로 정할 수 없으면 짐작하지 않고 던진다. 같은 인계의 재등장은 한 번만 센다. 비용은 인계 줄 수에만 비례한다.
// 이름은 kadan send처럼 정규화해 견준다(점·슬래시가 든 옛 이름). 돌려주는 값은 인계에 적힌 원문이다.
const nameKey=name=>typeof name==='string'?canonicalRoleName(name):name;
export function currentHolder(name,at,handovers){
 const unclear=why=>new Error(`${name}의 지금 담당을 하나로 정할 수 없습니다: ${why}`);
 const seen=new Map(),passed=new Set(),asked=Date.parse(at);let holder=name;
 for(const e of handovers){
  if(e?.newConversation)passed.delete(nameKey(e.role)); // handoverTrail의 표시: 이 이름의 새 대화가 넘기는 일은 앞 대화의 일이 아니다
  if(!isMailTransfer(e))continue;
  const from=nameKey(e.from),now=nameKey(holder),mine=from===now||passed.has(from);
  const move=JSON.stringify([e.from,e.to]),id=e.handoverId||move+e.t,known=seen.get(id);
  if(known?.move===move)continue;
  if(known&&(mine||known.mine))throw unclear('같은 인계 ID에 서로 다른 대상');
  if(!known)seen.set(id,{move,mine});
  if(!mine)continue;
  if(Number.isNaN(asked))throw unclear('요청 시각 없음');
  const time=Date.parse(e.t);if(Number.isNaN(time))throw unclear('인계 시각 없음');
  if(time<asked)continue;
  if(typeof e.to!=='string'||!e.to.trim())throw unclear('인계받은 역할 이름 없음');
  if(from!==now){if(nameKey(e.to)===now)continue;throw unclear(`${e.from}의 인계가 두 갈래`);}
  passed.add(now);holder=e.to;passed.delete(nameKey(holder));
 }
 return holder;
}
// currentHolder에 넘길 줄: 인계와, 같은 이름으로 새 대화가 시작됐다는 표시만 원장 순서대로 남긴다. 같은 인계의 재등장은 뺀다.
// 새 대화인지는 kadan send의 successorOf와 같은 기준(mail-generation.mjs)으로 본다.
// 세대는 name과 인계에 나온 이름만 따라간다: 무관한 역할의 시작·종료가 쌓여도 그 줄은 이름과 시각만 보고 넘긴다.
// after: 새 대화 줄보다 앞선 줄들의 가장 늦은 시각. 시각이 없는 과거 start가 언제 뒤의 것인지 가늠하는 데 쓴다.
function handoverTrail(name,rows){
 const moves=rows.filter(isMailTransfer);
 if(!moves.length)return moves;
 const involved=new Set([name,...moves.flatMap(e=>[e.from,e.to])].map(nameKey)),keys=new Map();
 const isInvolved=role=>{if(!keys.has(role))keys.set(role,involved.has(nameKey(role)));return keys.get(role);};
 const generations=createMailGenerations(),seen=new Set(),trail=[];let after=-Infinity;
 for(const [index,e] of rows.entries()){
  // request는 원장 전체를, answer는 이 세 종류만 준다. 같은 답이 나오도록 세 종류의 시각만 본다.
  if(['handover','start','stop'].includes(e?.kind)&&Date.parse(e.t)>after)after=Date.parse(e.t);
  if(isMailTransfer(e)){
   const id=JSON.stringify([e.handoverId||e.t,e.from,e.to]);
   if(!seen.has(id)){seen.add(id);trail.push(e);}
   continue;
  }
  if(e?.kind!=='start'&&e?.kind!=='stop')continue;
  const role=e.role??String(e.session??'').replace(/^kadan-/,'');
  if(!isInvolved(role))continue;
  const before=generations.generationOf(role);
  generations.apply(e,index);
  if(generations.generationOf(role)!==before)trail.push({newConversation:true,role,t:e.t,after});
 }
 return trail;
}
// --reply-to로 적은 이름의 지금 담당. 요청자와 달리 남의 이름을 적는 칸이라, 묻기 전에 이미 인계를 끝낸 옛 이름일 수 있다(KDN-TODO-1160).
// 그래서 물은 시각(at) 전의 인계도 따라간다. 다만 묻기 전에 같은 이름으로 새 대화가 시작됐으면 그 앞의 인계는 옛 대화의 것이다.
// successorOf를 그대로 쓰지 않는 이유: 두 갈래 인계에서 첫 갈래를 고른다. 여기서는 정하지 못하면 던져야 한다(currentHolder).
// rows: handover·start·stop 줄. at이 Infinity면 지금까지의 모든 줄이 묻기 전이다(시각이 없는 과거 줄도).
// 저장한 뒤 at으로 다시 볼 때도 같은 답이 나와야 하므로, 시각이 없는 start는 앞선 줄이 모두 at까지의 것이면 묻기 전으로 본다.
export function replyHolder(name,at,rows){
 const trail=handoverTrail(name,rows);
 if(!trail.length)return name;
 const own=nameKey(name),all=at===Infinity,asked=all?at:Date.parse(at);
 const beforeAsk=e=>all||(Number.isFinite(asked)&&e.t==null&&!(e.after>asked))||Date.parse(e.t)<=asked;
 const born=trail.findLastIndex(e=>e.newConversation&&nameKey(e.role)===own&&beforeAsk(e));
 const holder=currentHolder(name,Number.isNaN(asked)?at:new Date(0).toISOString(),trail.slice(born+1));
 return nameKey(holder)===own?name:holder;
}
export class DecisionStore {
 // announceAnswer(home, 결정): 답변 알림을 부르는 쪽이 따로 보낼 때만 준다(대시보드는 자식 프로세스로 보낸다). 없으면 여기서 끝까지 보낸다.
 // warn(한 줄): 저장한 값이 준 값과 다를 때 부르는 쪽에 알린다(CLI는 stderr).
 constructor(home,{notify,userNotify,threadNote,announceAnswer,warn}={}){
  this.warn=warn??(()=>{});
  this.announceAnswer=announceAnswer??((_home,d)=>this.announce('answer',d));
  this.home=home;this.threadNote=threadNote??((d,text)=>postThreadNote(home,d,text));this.userNotify=userNotify??((message,opts)=>notifyUser(message,spawnSync,{home,...opts}));this.dir=path.join(home,'decisions');this.notify=notify??((role,message)=>{
  const r=spawnSync(process.execPath,[fileURLToPath(new URL('./cli.mjs',import.meta.url)),'send',role,message],{env:{...process.env,KADAN_HOME:home,KADAN_ROLE:'사람'},encoding:'utf8',timeout:15000});
  if(r.status!==0)throw new Error('통지 실패/불확실: 요청자 화면과 우편 원장을 확인하세요');
  // 보관 영수증은 새 replyTo의 결과에만 쓴다. 기존 delivery의 뜻은 바꾸지 않는다.
  try{return JSON.parse(r.stdout.trim().split('\n').at(-1));}catch{return undefined;}
 });}
 // 인자 없이 부르면 늘 DB를 읽는다. 결정을 쓰는 길(요청·답변·취소·추천대로 진행)의 revision 확인은 이 갈래만 쓴다.
 // dashboard:true는 대시보드(수집·응답) 읽기 전용이다: 결정 기록이 바뀌었을 때만 DB를 다시 읽는다(dashboard-decisions.mjs).
 // 못 읽는 줄이 하나라도 있으면 던진다(쓰는 길·이관·훅의 실패 닫힘).
 list(options){
  const {decisions,skipped}=this.readList(options);
  if(skipped.length)throw new Error('결정 이력 손상');
  return decisions;
 }
 // 감시기·대시보드 읽기 전용: 못 읽는 줄이 있는 결정만 빼고 {decisions, skipped}로 돌려준다. 부르는 쪽은 skipped를 드러내야 한다.
 // 새 꼴 줄 하나로 옛 상주 프로세스가 목록 전체를 버린 사고(2026-12-04) 때문에 나눴다. 쓰는 길에는 쓰지 않는다.
 // gaps:true면 못 읽은 결정이 어느 역할·업무의 것인지도 준다(decision-reader.mjs decisionGaps).
 readList({dashboard=false,gaps=false}={}){
  return readDecisionList(this.home,{dashboard,gaps});
 }
 get(id){const d=this.list().find(d=>d.id===id);if(!d)throw new Error('결정 요청 없음');return d;}
 write(d){appendStream(this.home,'decisions/events.jsonl',d);return d;}
 locked(fn){assertWritable(this.home);return transaction(this.home,fn);}
 // work: 결정이 막고 있는 업무. 카드가 그 업무의 실행이 아니어도(조사 카드 등) 감시·후속 표시가 업무를 답 대기로 알아보게 한다(2026-10-07 [kyle]).
 request(card,{
  question,options,recommendation,reason,work,chat,reversible,notProhibited,bodyFile,replyTo,
 },by){
 // 원장·업무 전체가 필요한 요청은 잠금 전에 읽어 두고, 잠금 안에서는 그 뒤에 붙은 줄만 읽는다(read-ahead.mjs). 검사와 순서는 그대로다.
 const readers=createReadAhead(this.home,{checkHeads:true}),ahead=[];
 if(replyTo!==undefined||reversible!==undefined&&notProhibited===true&&work!==undefined)ahead.push('readEntries');
 if(chat!==true&&work===undefined)ahead.push('readWorks');
 if(ahead.length)readers.readAhead(ahead);
 let created=false,givenReply,replyRows;const saved=this.locked(()=>{
  // 슈퍼감독 = 이름 규칙 또는 최신 start 프로필 super. 프로필로만 인정된 요청자는 행에 requestedProfile을 남겨, 뒤에 프로필이 바뀌어도 이력 검사가 깨지지 않게 한다.
  const byName=supervisor(by);
  if(!byName&&!isSupervisorActor(by,()=>homeSuperProfiles(this.home)))throw new Error('사용자 결정 요청은 슈퍼감독만 작성');
  const body=bodyFile===undefined?undefined:loadDecisionBodyFile(bodyFile);
  if(replyTo!==undefined){
   replyTo=required(replyTo,'원 질문 감독');
   const rows=readers.readEntries();
   if(rows.some(e=>e?.broken))throw new Error('원장 손상: 원 질문 감독을 확인할 수 없습니다');
   if(!/[\p{L}\p{N}\p{Extended_Pictographic}_]/u.test(replyTo)
     ||!isKnownRole(rows,readActiveHierarchy(rows),replyTo))throw new Error(`알 수 없는 역할: ${replyTo}`);
   // 인계를 끝낸 옛 이름이면 지금 담당으로 바꿔 저장한다. 하나로 정할 수 없으면 여기서 던져 저장하지 않는다.
   givenReply=replyTo;replyRows=rows;replyTo=replyHolder(givenReply,Infinity,rows);
  }
  chat=chat===true;if(chat&&card!=null)throw new Error('--chat 결정은 카드 없이 등록');
  const c=chat?null:new CardStore(this.home).get(card);this.list();
  if(work!==undefined&&String(work).trim()==='없음')work=undefined;
  else if(work!==undefined){
   work=required(work,'업무 주소').replace(/^work:/,'');
   const status=new WorkStore(this.home).get(work).status;
   if(status!=='open'&&!(chat&&status==='done'))throw new Error('열린 업무만 연결');
  }
  else if(!chat){
   // 업무 밖 카드의 결정은 막는 업무를 밝혀야 저장한다(2026-10-08 [kyle]: 지침만으로는 --work 누락이 반복돼 감독이 15분마다 깨워졌다).
   // 이어 읽는 길은 현재값이 어긋난 업무에서도 멈춘다. 그때는 이력만 보는 예전 읽기로 판정한다.
   let works;try{works=readers.readWorks();}catch{works=new WorkStore(this.home).list();}
   const open=works.filter(w=>w.status==='open');
   const candidates=open.some(w=>w.executions.some(x=>x.key===card))?[]:open.filter(w=>c.board&&w.board===c.board).map(w=>w.key);
   if(candidates.length)throw new Error(`업무 연결 필요: 이 카드는 업무의 실행이 아닙니다. 이 결정이 막는 업무를 --work로 적으세요: ${candidates.join(', ')}. 막는 업무가 없으면 --work 없음`);
  }
  // 업무 없는 채팅 결정(2026-11-23): 저장 꼴은 work:''다. 옛 판독기는 chat:true에 work 문자열을 요구해, 칸이 없으면 목록 전체를 손상으로 버린다.
  if(chat)work??='';
  question=required(question,'질문');
  if(chat){ // 선택지를 안 주면 고정 선택지, 이유를 안 주면 고정 문구, 확인 경로가 없으면 '확인 경로 없음: 채팅 질문' 줄을 채운다.
   if(options===undefined){options=[...CHAT_OPTIONS];recommendation??=CHAT_OPTIONS[0];}
   reason=required(reason??'kyle에게 채팅으로 물은 질문','추천 이유/사용자 판단 필요 이유');
   try{assertVerifyPath(question,reason)}catch{
    reason=`${reason}\n${body?`- 확인 경로: ${body.file}`:CHAT_VERIFY_LINE}`;
   }
  }else{
   reason=required(reason,'추천 이유/사용자 판단 필요 이유');
   if(body){try{assertVerifyPath(question,reason)}catch{reason=`${reason}\n- 확인 경로: ${body.file}`;}}
   assertVerifyPath(question,reason);
  }
  if(!Array.isArray(options))options=options===undefined?options:[options];
  if(!Array.isArray(options)||options.length<2||options.length>4)throw new Error('선택지 2~4개 필요');
  options=options.map(x=>required(x,'선택지'));if(new Set(options).size!==options.length||!options.includes(recommendation))throw new Error('중복 없는 선택지와 일치하는 추천 필요');
  // 완전자율의 "추천대로 진행" 자격 표시. 요청할 때만 붙일 수 있고(나중에 더하는 길 없음), 머지·관문·정책 결정에는 줄 수 없다.
  // 세 겹(검수 2라운드): (나) 금지 목록에 닿지 않는다는 선언 필수, (가) 업무가 있어야 하고 그 업무에 풀리지 않은 보류·관문 거절 기록이 없어야 함, (다) 낱말 거름. 모두 종료 코드 2.
  if(notProhibited!==undefined&&notProhibited!==true)throw Object.assign(new Error('--not-prohibited는 값 없는 옵션입니다'),{exitCode:2});
  if(reversible===undefined&&notProhibited)throw Object.assign(new Error('--not-prohibited는 --reversible과 함께만 줄 수 있습니다'),{exitCode:2});
  if(reversible!==undefined){
   reversible=required(typeof reversible==='string'?reversible:'','--reversible(되돌리는 방법 한 줄)');
   const refuse=m=>{throw Object.assign(new Error(`--reversible을 받지 않았습니다: ${m}`),{exitCode:2});};
   if(notProhibited!==true)refuse(`--not-prohibited로 이 결정이 금지 목록(${PROHIBITED_SUMMARY})에 닿지 않는다고 밝혀야 합니다`);
   if(!work)refuse('업무가 없는 결정은 보류·관문 거절 기록을 대조할 수 없습니다(--work 필요)');
   let rows=null;try{rows=readers.readEntries();if(rows.some(e=>e?.broken))rows=null;}catch{rows=null;}
   const held=holdReason(holdBlocks(rows,work));if(held)refuse(held);
   if(gatedDecisionText({question,reason,recommendation,options}))refuse(`금지 목록·관문·정책에 닿을 수 있는 낱말이 있습니다(${WORD_HINT})`);
  }
  const existing=this.list().find(d=>d.status==='open'&&d.requestedBy===by&&d.question===question&&(chat?d.chat===true&&d.work===work:d.card===card));
  // 회신 대상은 이름이 아니라 지금 담당으로 견준다: 옛 이름으로 저장된 요청이나 등록 뒤 넘어간 담당도 같은 요청으로 본다.
  const sameReply=d=>d.replyTo&&replyTo?replyHolder(d.replyTo,d.at,replyRows)===replyTo:!d.replyTo&&!replyTo;
  // 업무만 다른 재요청도 다른 내용이다. 기존 결정을 돌려주면 준 --work가 말없이 버려진다(채팅 결정은 위에서 업무로 찾는다).
  if(existing&&((existing.body?.sha256??null)!==(body?.sha256??null)
    ||(existing.work??null)!==(work??null)
    ||!sameReply(existing)))throw new Error('같은 질문의 다른 내용: 기존 요청을 취소한 뒤 새 요청');
  if(existing){if(JSON.stringify(existing.options)!==JSON.stringify(options)||existing.reason!==reason||existing.recommendation!==recommendation||(existing.reversible??null)!==(reversible??null)||Boolean(existing.notProhibited)!==Boolean(notProhibited))throw new Error('같은 질문의 다른 내용: 기존 요청을 취소한 뒤 새 요청');return existing;}
  created=true;
  const d=this.write({
   id:randomUUID(),revision:1,card:chat?null:card,...(chat?{chat:true,work}:{}),...(!chat&&work?{work}:{}),
   ...(reversible?{reversible,notProhibited:{by,at:new Date().toISOString()}}:{}),
   to:'@user',requestedBy:by,...(byName?{}:{requestedProfile:'super'}),
   question,options,recommendation,reason,status:'open',at:new Date().toISOString(),
   ...(body?{body:{bytes:body.bytes,sha256:body.sha256}}:{}),...(replyTo?{replyTo}:{}),
  });
  if(body)writeDecisionBody(this.home,d,body);
  return d;
 });
 if(givenReply!==replyTo&&saved.replyTo===replyTo)
  this.warn(`${givenReply}은(는) 인계가 끝난 옛 이름입니다. 답을 받을 역할을 지금 담당 ${replyTo}(으)로 바꿔 저장했습니다.`);
 if(created)this.announce('request',saved);return saved;}
 // 사용자 알림(디스코드 → 시스템 알림). 결정은 이미 저장된 뒤에 부르고, 알림이 실패해도 던지지 않는다(2026-10-14 [kyle]).
 // 요청만 사용자 멘션이고 답변·취소는 멘션 없이 "해결됨"만 알린다. 시험이 실제로 보내지 않도록 KADAN_NOTIFY=off면 아무것도 안 보낸다.
 // 모든 결정 알림은 `[레포]`(카드 키 앞부분)로 시작한다. 요청은 업무 글, 업무가 없으면 그 레포의 '결정' 글로 가고(레포 웹훅이 없을 때만 #브리핑),
 // 답변·취소는 원래 요청 메시지를 고친다(상태를 맨 위에). 원래 메시지를 못 찾을 때만 질문 앞부분·사유가 든 새 메시지를 보낸다.
 announce(kind,d){
  if(process.env.KADAN_NOTIFY==='off'||d.chat===true)return null; // 채팅 질문은 kyle이 이미 채팅으로 받았다: 등록·닫힘 알림을 보내지 않는다(중복 멘션 방지).
  const cut=(t,n)=>{t=String(t).replace(/\s+/g,' ').trim();return t.length>n?t.slice(0,n-1)+'…':t;};
  const repo=d.card.split('/')[0],tag=`[${repo}]`;
  const link=decisionLink(this.home,d.id),where=link.startsWith('https://')?'열어서':'맥에서'; // 공개 주소 링크는 맥 밖(폰)에서 열린다
  const q=shortIds(d.question),summary=cut(q.split('\n').find(l=>l.trim())??q,80),full=cut(q,600);
  const body=()=>[...(full!==summary?[`질문: ${full}`]:[]),`선택지: ${d.options.map((o,i)=>`${i+1}) ${cut(shortIds(o),100)}`).join(' ')}`,`추천: ${cut(shortIds(d.recommendation),100)}`,`이유: ${cut(shortIds(d.reason),300)}`,
   `결정 ${d.id.slice(0,8)} · 카드 ${shortIds(d.card)}${d.work?` · 업무 ${shortIds(d.work)}`:''}`].join('\n');
  const head=mention=>`${tag} ${mention?`${mention} `:''}결정 요청: ${summary}\n${body()}`;
  const base={kind:`decision-${kind}`,workTitle:undefined,key:`decision:${d.id}:${kind}`,tagRepo:repo,
   ...(d.work?{work:d.work}:{repo,forumKey:`${repo}/__decisions__`,forumTitle:`${tag} 결정`})};
  const stateOf=x=>x.status==='answered'
   ?`답변: ${cut(shortIds(x.answer.choice??x.answer.text),150)}${x.answer.choice&&x.answer.text&&x.answer.text!==x.answer.choice?` — ${cut(shortIds(x.answer.text),200)}`:''}`
   :`취소: ${cut(shortIds(x.cancelReason??'사유 없음'),200)}`;
  const resolvedContent=x=>fitDiscord(`${tag} 결정 해결됨: ${cut(summary,60)} — ${stateOf(x)}`,`${where} 보기: ${link}`);
  let short,build,extra;
  if(kind==='request'){
   short=`카단 결정 요청: ${cut(q,100)}`;
   build=userId=>({mention:true,content:fitDiscord(head(`<@${userId}>`),`${where} 답하기: ${link}`)});
   // 보내기 직전에 저장소의 현재 상태를 다시 읽는다: 취소가 먼저 잠금을 잡았으면 열린 요청이 아니라 해결 모양으로 보낸다.
   extra={decision:{id:d.id,latest:()=>this.get(d.id),resolvedContent,resolvedShort:x=>`카단 결정 해결됨 — ${stateOf(x)}`}};
  }else{
   const state=stateOf({...d,status:kind==='answer'?'answered':'cancelled'});
   short=`카단 결정 해결됨 — ${state}`;
   extra={decision:{id:d.id,edit:fitDiscord(`✅ 해결됨 — ${state}\n${head('')}`,`${where} 보기: ${link}`)}};
   build=()=>({mention:false,content:resolvedContent({...d,status:kind==='answer'?'answered':'cancelled'})});
  }
  try{return this.userNotify(short,{...base,...extra,discord:build});}catch{return null;}
 }
 // source·messageId: 디코 다리가 사람 명의로 기록할 때 남기는 출처('discord')와 그 디코 글 id. 같은 글을 두 번 처리하지 않는 표시이기도 하다.
 // remote: 원격 답변의 감사 필드(Access 이메일·sub·iat·exp·IP). 옛 검증기가 무시하는 선택 필드 answer.remote로만 남기고 source 값은 넓히지 않는다.
 answer(id,{revision,text,choice,source,messageId,remote},by){let newlyAnswered=false;const saved=this.locked(()=>{
  if(!human(by)){
   // 역할이 kyle의 채팅 답을 기록하려다 거절될 때 닫는 길(cancel)을 실제 ID·revision으로 보인다. 못 찾거나 열린 결정이 아니면 값을 지어내지 않고 원래 문구만 낸다.
   let open=null;try{const d=this.get(id);if(d.status==='open')open=d;}catch{}
   throw new Error('사용자 답변은 사람 명의로만 기록'+(open?` — kyle이 채팅으로 답했으면 요청한 역할(${open.requestedBy})이 kadan decision cancel ${open.id} --revision ${open.revision} --reason "kyle 채팅 승인: <답 원문>"으로 닫는다`:''));
  }
  if(source!==undefined&&source!=='discord')throw new Error('알 수 없는 답변 출처');
  if(messageId!==undefined&&(typeof messageId!=='string'||!messageId))throw new Error('디코 글 id 형식 오류');
  const d=this.get(id);choice=choice||null;text=required(typeof text==='string'&&text.trim()?text:choice,'답변 또는 선택');
  if(choice&&!d.options.includes(choice))throw new Error('선택지가 일치하지 않음');
  if(d.status==='answered'&&d.answer.text===text&&d.answer.choice===choice)return d;
  if(d.status!=='open'||Number(revision)!==d.revision)throw new Error('요청 상태/버전 변경: 다시 확인');
  newlyAnswered=true;return this.write({...d,revision:d.revision+1,status:'answered',answer:{by,text,choice,at:new Date().toISOString(),...(source?{source}:{}),...(messageId?{messageId}:{}),...(remote?{remote}:{})},delivery:{status:'pending'}});
 });
 if(!newlyAnswered)return saved;
 const d=saved;
  let delivery,replyDelivery,role,receipt,handovers;
  const late=d.proceeded&&(choice??text)!==d.recommendation?` 추천대로 이미 진행됨 — 되돌리는 방법: ${d.proceeded.reversible}.`:'';
  const message=`[kyle] 결정 답변 ${id} / ${d.chat===true?(d.work?`업무 ${d.work}`:'업무 없음'):`카드 ${d.card}`}: ${text}${choice?` (선택: ${choice})`:''}.${late} decision show로 질문/답변을 확인하고 기존 승인 범위에서 후속 처리하라.`;
  // 후임이 받는 글에만 원래 누구에게 온 답인지 적는다.
  const movedNote=(what,from,to)=>from===to?'':`\n원래 ${what} 역할: ${from} (인계되어 지금 담당인 ${to}에게 보냅니다)`;
  let replyError,replyFound;
  const replyRole=()=>replyFound===undefined?replyFound=findReply():replyFound;
  const findReply=()=>{
   if(!d.replyTo)return undefined;
   try{if(!handovers)throw new Error('인계 기록을 읽지 못해 지금 담당을 정하지 못했습니다');return replyHolder(d.replyTo,d.at,handovers);}
   catch(error){replyError=error.message;return null;}
  };
  try{
   // 과거 원문의 깨진 줄은 여기서 막는다: 살아 있는 세션으로 바로 가는 kadan send는 그 줄을 보지 않는다.
   // 새 영역의 손상은 kadan send가 보내기 전에 거절하므로 여기서 원장 전체를 다시 읽지 않는다(예외: docs/sqlite-storage.md).
   if(readStream(this.home,'ledger.jsonl',{optional:true}).some(e=>e?.broken))throw new Error('원장 손상');
   const moved=readRecoveryLedger(this.home,['handover']);
   // 시작·종료 줄은 요청자·--reply-to 이름이 새 대화로 다시 쓰였는지 보려고, 확정 인계가 있을 때만 읽는다(KDN-TODO-1165).
   // 인계와의 앞뒤를 봐야 하므로 세 종류를 원장 순서대로 한 번에 읽는다.
   // 필요한 읽기가 모두 끝난 뒤에만 handovers에 넣는다: 인계만 남으면 새 대화를 모른 채 옛 후임에게 보낸다.
   handovers=moved.some(isMailTransfer)?readRecoveryLedger(this.home,['handover','start','stop']):moved;
   role=currentHolder(d.requestedBy,d.at,handoverTrail(d.requestedBy,handovers));
   // 두 통지의 지금 담당이 같으면 한 통만 보내므로, 답을 기다리던 원래 이름도 이 글에 함께 적는다.
   receipt=this.notify(role,message+movedNote('요청한',d.requestedBy,role)+(replyRole()===role?movedNote('답을 기다리던',d.replyTo,role):''));
   delivery={status:'sent',role};
  }catch(error){delivery={status:'failed',...(d.replyTo&&role?{role}:{}),error:error.message};}
  if(d.replyTo){
   const replyTo=replyRole();
   if(replyTo===null)replyDelivery={status:'failed',role:d.replyTo,error:replyError};
   else if(replyTo===role)replyDelivery={...delivery,
    ...(receipt?.status==='stored'?{status:'stored'}:{}),role:replyTo};
   else try{
    const reply=this.notify(replyTo,`${message}\n원 질문: ${d.question.split(/\r?\n/)[0]}${movedNote('답을 기다리던',d.replyTo,replyTo)}`);
    replyDelivery={status:reply?.status==='stored'?'stored':'sent',role:replyTo};
   }catch(error){replyDelivery={status:'failed',role:replyTo,error:error.message};}
  }
  this.announceAnswer(this.home,d);
  return this.locked(()=>{
   const current=this.get(id);
   if(current.revision!==saved.revision)throw new Error('통지 이후 결정 변경: 현재 상태 확인 필요');
   return this.write({...current,revision:current.revision+1,delivery,...(replyDelivery?{replyDelivery}:{})});
  });
 }
 // 디코 자유 답(choice 없음)은 관계없는 말이 답으로 굳을 수 있어 그 결정의 요청자만 answered 상태에서도 취소할 수 있다(2026-10-16 PR #173 검수).
 // 기록은 고치지 않고 취소 사건을 뒤에 쌓는다. 선택지 답과 디코 밖의 답은 지금처럼 취소하지 못한다. 취소하면 그 스레드에 조용한 글을 단다.
 // 결정 전체와 시작 기록은 잠금 밖에서 먼저 읽고, 그 뒤 결정 기록이나 역할 시작·인계가 붙었으면 잠금 안에서 다시 읽는다.
 // 선임이 올린 열린 결정은 물은 뒤 확정 인계로 책임을 넘겨받은 지금 담당 슈퍼감독도 닫는다(KDN-TODO-537).
 // 그 판정에만 원장 전체를 읽는다: 손상을 놓치면 권한이 늘므로 검증하는 읽기를 쓰고, 읽지 못하거나 모호하면 거절한다.
 cancel(id,{revision,reason,via,[AUTO_CLOSE]:autoClose=false},by){let freeAnswer=false;
  // 이름만으로 정해지면 프로필은 읽지 않는다. 업무 명령이 닫는 것(autoClose)도 역할이 아니라 프로필이 없다.
  // 이름이 '자동'인 역할의 직접 취소는 여기에 들지 않는다.
  const byProfile=!human(by)&&!supervisor(by)&&!autoClose;let inLock=false,readers;
  const owns=d=>human(by)||by===d.requestedBy||(autoClose&&by===AUTO_BY&&d.chat===true);
  // 넘겨받은 지금 담당이면 null, 아니면 거절 이유. 잠금 안에서 다시 부르면 그 사이 붙은 줄만 이어 읽는다(read-ahead.mjs).
  const notHeir=(d,profiles)=>{
   if(owns(d)||d.status!=='open'||!isSupervisorActor(by,profiles))return '';
   try{
    readers??=createReadAhead(this.home,{checkHeads:true});
    const rows=readers.readEntries();
    if(rows.some(e=>e?.broken))return '원장 손상';
    const holder=currentHolder(d.requestedBy,d.at,handoverTrail(d.requestedBy,rows));
    return holder===by?null:`이 결정의 지금 담당은 ${holder}`;
   }catch(error){return error.message;}
  };
  const prepared=prepareOutsideLock(this.home,
   ()=>{
    const d=this.get(id),profiles=byProfile?homeSuperProfiles(this.home):null;
    return {d,profiles,refused:notHeir(d,profiles),fresh:inLock};
   },
   {affects:(rows,context)=>rowsAffect(rows,context,{decisions:true,ignore:['stop']})});
  const cancelled=this.locked(()=>{inLock=true;let {d,profiles,refused,fresh}=prepared();
  // 잠금 밖에서 프로필을 못 읽었으면(null) 일반 역할로 굳히지 않고 여기서 한 번 읽는다. 또 못 읽으면 이름 규칙만 쓴다.
  // 이미 잠금 안에서 읽은 값(fresh)이면 못 읽었더라도 다시 읽지 않는다: 잠금 안 조회는 많아야 한 번이다.
  if(byProfile&&profiles===null&&!fresh){profiles=homeSuperProfiles(this.home);refused=notHeir(d,profiles);}
  if(!owns(d)&&refused!==null)throw new Error('요청자 또는 사용자만 취소'
   +(refused?`(선임의 열린 결정은 확정 인계로 넘겨받은 지금 담당 슈퍼감독도 가능): ${refused}`:''));
  freeAnswer=d.status==='answered'&&d.answer.source==='discord'&&!d.answer.choice&&by===d.requestedBy;
  if((d.status!=='open'&&!freeAnswer)||Number(revision)!==d.revision)throw new Error('요청 상태/버전 변경');
  const asSuper=byProfile&&isSupervisorActor(by,profiles);
  // 취소한 쪽이 프로필로만 슈퍼감독이면(asSuper) 그 사실을 행에 남긴다:
  // 요약이 끝난 구간을 나중의 start로 다시 세지 않게 한다(이름 규칙이면 필요 없다).
  return this.write({...d,status:'cancelled',revision:d.revision+1,cancelReason:required(reason,'취소 이유'),cancelledBy:by,
   ...(asSuper?{cancelledProfile:'super'}:{}),cancelledAt:new Date().toISOString(),
   ...(via?{cancelledVia:via}:{}),...(freeAnswer?{cancelledAnswer:true}:{})});});
  this.announce('cancel',cancelled);
  if(freeAnswer)this.threadNote(cancelled,'기타 답 기록 취소됨');return cancelled;}
 // 완전자율: 답 없는 결정을 추천대로 진행했다는 기록을 덧붙인다. 자격은 proceedEligibility 한 곳에서 검사하고(통과 못 하면 이유를 모두 모아 종료 코드 2, 아무것도 쓰지 않음),
 // 결정은 닫지 않는다: 상태는 그대로 열려 있고 kyle의 늦은 답이 정상 답으로 기록된다. 이미 진행했으면 기록 없이 already를 돌려준다.
 // by는 역할 명의다(사용자 행위자가 아니다). 알림·요약 기록이 실패해도 진행 기록은 남고 경고로 드러낸다.
 // readers: 명령이 먼저 읽은 읽개. 잠금 안에서는 그 뒤에 붙은 줄만 이어 읽는다(read-ahead.mjs).
 proceed(id,{revision},by,{now,expectStartedAt,readers=createReadAhead(this.home,{checkHeads:true})}){
 readers.readAhead(['readEntries']);
 let already=false,at=0;const saved=this.locked(()=>{
  // 판정은 쓰기 잠금 안에서 다시 읽는다(검수 F3): Autopilot 켜짐 구간·단계·대기 시간·경과 시간·부른 쪽의 권한·업무의 보류 기록을 잠금 안의 원장에서 새로 읽고,
  // 잠금을 기다리는 사이 꺼졌거나 다시 켜졌으면(켜짐 구간 시작이 바뀌었으면) 거절한다. 시계도 잠금 안에서 다시 읽는다.
  const d=this.get(id);
  if(d.proceeded){already=true;return d;}
  at=now();
  let rows=null;try{rows=readers.readEntries();if(rows.some(e=>e?.broken))rows=null;}catch{rows=null;}
  const ap=rows?autopilotWingmanSnapshot(rows,at):null;
  const reasons=rows?[...proceedEligibility(d,ap,at).reasons]:['원장을 읽지 못해 Autopilot 상태를 확인할 수 없습니다(진행하지 않음)'];
  if(ap?.on&&expectStartedAt!==undefined&&ap.startedAt!==expectStartedAt)reasons.push('명령을 받은 뒤 Autopilot 켜짐 구간이 바뀌었습니다(꺼졌다 다시 켜짐)');
  const held=holdReason(holdBlocks(rows,d.work));if(held)reasons.push(held);
  const parents=rows?readActiveHierarchy(rows):null,profiles=rows?superProfiles(rows):null;
  if(!mayProceed(by,d,parents,profiles))reasons.push(`요청한 역할(${d.requestedBy}) 또는 그 가장 가까운 슈퍼감독만 진행할 수 있습니다(부른 쪽: ${by})`);
  if(reasons.length)throw Object.assign(new Error(`추천대로 진행할 수 없습니다: ${reasons.join('; ')}`),{exitCode:2});
  if(Number(revision)!==d.revision)throw new Error('요청 상태/버전 변경: 다시 확인');
  return this.write({...d,revision:d.revision+1,proceeded:{by,at:new Date(at).toISOString(),recommendation:d.recommendation,reversible:d.reversible,notProhibited:d.notProhibited}});
 });
 if(already)return {already:true,decision:saved};
 const now_=at;
 const warnings=[],cut=t=>{t=String(t).replace(/\s+/g,' ').trim();return t.length>100?t.slice(0,99)+'…':t;};
 const q=cut(shortIds(saved.question)),line=`추천대로 진행함: ${q} → ${cut(shortIds(saved.recommendation))} (되돌리는 방법: ${cut(shortIds(saved.reversible))}; 요청자 선언: ${saved.notProhibited?.by} 금지 목록에 닿지 않음)`;
 try{
  if(process.env.KADAN_NOTIFY!=='off'){
   const repo=(saved.card??saved.work??'').split('/')[0],tag=`[${repo}]`;
   const r=this.userNotify(`${tag} ${line}. 늦게라도 다른 답을 주면 그 답이 우선합니다: ${decisionLink(this.home,saved.id)}`,{kind:'decision-proceed',key:`decision:${saved.id}:proceed`,tagRepo:repo,...(saved.work?{work:saved.work}:{repo,forumKey:`${repo}/__decisions__`,forumTitle:`${tag} 결정`})});
   if(r&&typeof r==='object'&&r.error)warnings.push(`kyle 알림을 보내지 못했습니다: ${String(r.error).slice(0,200)}`);
   else if(!proceedNotified(r))warnings.push(`kyle 알림이 나갔다는 표시가 없습니다(${String(r?.discord?.reason??r?.discord?.outcome??'결과 없음').slice(0,120)}). 진행 기록은 남았습니다`);
  }
 }catch(error){warnings.push(`kyle 알림을 보내지 못했습니다: ${String(error?.message??error).slice(0,200)}`);}
 try{appendLedger(buildAutopilotNote({words:['decision',line],flags:saved.work?{work:saved.work}:{},by,now:now_}),this.home);}
 catch(error){warnings.push(`요약 기록(autopilot note)을 남기지 못했습니다: ${String(error?.message??error).slice(0,200)}`);}
 return {already:false,decision:saved,...(warnings.length?{warnings}:{})};}
 // 업무 명령(execute·turn-owner update·complete)이 성공한 뒤, 같은 업무의 열린 채팅 결정 가운데 규칙이 허락한 것만 닫는다.
 // 카드 결정은 건드리지 않는다. 닫을 대상을 거르는 자리는 `shouldClose` 한 곳이다(조건을 더할 때 여기만 고친다).
 // rule: 'requester' = 부른 역할(by)이 요청한 결정만, 'all' = 모두, 'none' = 하나도 닫지 않음. 닫지 않고 남긴 열린 결정도 돌려준다.
 // 닫힌 건수의 취소마다 따로 잠근다(업무 쓰기와 같은 트랜잭션에 넣지 않는다). 만료는 만들지 않는다.
 closeChatForWork(work,reason,via,{rule='all',by}={}){const key=String(work).replace(/^work:/,'');const closed=[],kept=[];
  // 진행 기록이 붙은 결정(완전자율이 추천대로 진행함)은 요청자 본인의 work execute로 자동 취소하지 않는다: 늦은 사람 답을 받을 수 있어야 한다. 완료·취소(rule all)는 그대로 닫는다.
  const shouldClose=d=>rule==='all'||(rule==='requester'&&by!==undefined&&d.requestedBy===by&&!d.proceeded);
  const close=d=>this.cancel(d.id,{revision:d.revision,reason,via,[AUTO_CLOSE]:true},AUTO_BY);
  for(const d of this.list())if(d.status==='open'&&d.chat===true&&d.work===key)
   (shouldClose(d)?closed.push(close(d)):kept.push(d));
  return {closed,kept};}
}
// 진행 알림이 나갔는지: 디코에 새로 올렸거나(posted), 같은 키로 이미 보냈거나(duplicate), 디코 설정이 없어 맥 알림으로 갔을 때(via system, error 없음)만 참이다.
// 정책 건너뜀(skipped)·보내지 않음(via none)·결과 없음은 '나갔다는 표시 없음'이다.
const proceedNotified=r=>Boolean(r&&typeof r==='object'&&!r.skipped&&(r.posted===true||r.duplicate===true||(r.via==='system'&&!r.error)));
export function decisionCommand(args,flags,{home,by,notify,now,userNotify,announceAnswer,warn}){
 const s=new DecisionStore(home,{notify,userNotify,announceAnswer,warn}),[cmd,key]=args;
 if(flags.help||!cmd)return 'kadan decision request <카드키> [--work <업무주소>|없음] --question 질문 --option 선택1 --option 선택2 --recommend 추천선택 --reason 이유 [--reversible 되돌리는방법한줄 --not-prohibited(둘은 함께만 준다)] | request --chat [--work <업무주소>] --question 질문 [--option 선택1 --option 선택2 --recommend 추천선택 --reason 이유] (kyle에게 채팅으로 이미 물은 질문 등록. 선택지 생략 시 추천대로 진행/보류. 알림 없음. --work를 생략하면 업무 없는 결정으로, 감시기는 요청 역할만 답 대기로 본다) | proceed <ID> --revision N (완전자율에서 대기 시간이 지난 --reversible을 붙인 결정만 추천대로 진행함 기록. 결정은 닫지 않음) | list [--status open] | show <ID> | answer <ID> --revision N (--text 답변 | --choice 선택) | cancel <ID> --revision N --reason 이유';
 if(cmd==='request'&&flags.chat){
  if(key)throw new Error('--chat 결정은 카드키 없이 등록(--work는 선택)');
  const d=s.request(null,{
   question:flags.question,options:flags.option,recommendation:flags.recommend,reason:flags.reason,
   work:flags.work,chat:true,reversible:flags.reversible,notProhibited:flags['not-prohibited'],
   bodyFile:flags['body-file'],replyTo:flags['reply-to'],
  },by);
  return {...d,chatCloseCommand:`kadan decision cancel ${d.id} --revision ${d.revision} --reason "kyle 채팅 답: <원문>"`};
 }
 if(cmd==='request')return s.request(key,{
  question:flags.question,options:flags.option,recommendation:flags.recommend,reason:flags.reason,
  work:flags.work,reversible:flags.reversible,notProhibited:flags['not-prohibited'],
  bodyFile:flags['body-file'],replyTo:flags['reply-to'],
 },by);
 if(cmd==='proceed'){
  // 명령을 받을 때의 켜짐 구간 시작을 기억해 두고, 잠금 안에서 다시 읽은 값과 다르면 거절한다.
  const first=(now??Date.now)(),readers=createReadAhead(home,{checkHeads:true}),rows=readers.readEntries();
  if(rows.some(e=>e?.broken))throw new Error('원장 손상: 진행 자격을 확인할 수 없습니다');
  return s.proceed(key,{revision:flags.revision},by,{now:now??Date.now,readers,
   expectStartedAt:autopilotWingmanSnapshot(rows,first).startedAt});
 }
 if(cmd==='list')return s.list().filter(d=>!flags.status||d.status===flags.status);
 if(cmd==='show'){const d=s.get(key);return {...d,...decisionBodyContent(home,d)};}
 if(cmd==='answer')return s.answer(key,{revision:flags.revision,text:flags.text,choice:flags.choice},by);
 if(cmd==='cancel')return s.cancel(key,{revision:flags.revision,reason:flags.reason},by);
 throw new Error('알 수 없는 decision 명령');
}
