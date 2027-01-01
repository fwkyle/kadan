import {operationsFlowSummaries,readOperationsFlowInputs} from './operations-flow.mjs';
import fs from 'node:fs';
import {WorkStore} from './work-store.mjs';
import {refreshWorkStatus} from './user-notify.mjs';
import {CardStore,readFirstPaths} from './card-store.mjs';
import {appendLedger,readLedger,readLinkedLedger,readRecoveryLedger} from './ledger.mjs';
import {readActiveHierarchy} from './hierarchy-register.mjs';
import {USER_RECIPIENT} from './hierarchy.mjs';
import {storageSnapshot} from './storage.mjs';
import {taskIdentity} from './task-identity.mjs';
import {automaticReviewCommand} from './automatic-review-command.mjs';
import {DecisionStore} from './decisions.mjs';
import {isUserActor} from './actors.mjs';
import {latestPassReview} from './merge-check.mjs';
import {closeWorkRoles} from './work-role-cleanup.mjs';
import {cardCloseLines} from './work-card-close.mjs';
import {replyWaitCloseLines} from './work-reply-wait-close.mjs';
import {backfillCloseCards,backfillLines} from './work-card-backfill.mjs';
import {relaunchPreview,relaunchLines} from './relaunch-preview.mjs';
import {shellQuote} from './mail-instructions.mjs';
import {assertNotSoloAssignee} from './solo-guard.mjs';
import {isRoleName} from './role-name.mjs';
import {staleOpenWorks,staleOpenLine} from './stale-open-works.mjs';

const RALLY_STEPS=new Set(['implementation','fix','review','research']);

// 하위 명령이 아는 플래그. 모르는 플래그는 조용히 무시하면 `--next`처럼 틀린 이름이 성공으로 끝나 값이 안 적힌 채 남으므로
// 이름을 적어 거절한다(종료 코드 2, work list가 먼저 쓰던 방식). 목록은 각 동작의 코드가 실제로 읽는 플래그다.
// --help는 모든 동작이 받는다. 자동 왕복(auto-*)도 같은 표를 쓴다. 표에 없는 동작은 기존 오류('알 수 없는 업무 변경')를 그대로 낸다.
const REVISION_NOTE=['revision','note'];
export const WORK_FLAGS={
 create:['title','goal','scope','acceptance','owner','repo-path','board','preset'],
 list:['repo','status','open'],
 show:[],
 update:[...REVISION_NOTE,'title','goal','scope','acceptance','owner','board','preset','progress','next-action','turn-owner','status','wait-until','waiting'],
 execute:[...REVISION_NOTE,'phase','round','title','body-file','difficulty','assign','dispatch','allow-old-runner'],
 // unlink는 --phase·--round를 읽지 않지만 문서가 link와 묶어 적었다(docs 쪽 정리는 감독 판단) — 거절하지 않는다.
 link:[...REVISION_NOTE,'execution','phase','round'],
 unlink:[...REVISION_NOTE,'execution','phase','round'],
 mail:[...REVISION_NOTE,'mail'],
 complete:[...REVISION_NOTE,'result','keep-roles'],
 cancel:[...REVISION_NOTE,'result'],
 reopen:[...REVISION_NOTE],
 'backfill-close':['apply'],
 'auto-configure':['revision','implementation','review','worker','reviewer','notify','deadline','next-block'],
 'auto-show':[],
 'auto-report':['execution','outcome','result-file'],
 'auto-step':[],
 'auto-run':['interval'],
};
function rejectUnknownFlags(action,flags){
 const allowed=Object.hasOwn(WORK_FLAGS,action)?WORK_FLAGS[action]:null;
 if(!allowed||flags.help)return;
 const unknown=Object.keys(flags).filter(name=>name!=='help'&&!allowed.includes(name));
 if(!unknown.length)return;
 const usable=allowed.length?allowed.map(name=>`--${name}`).join(', '):'없음';
 throw Object.assign(new Error(`work ${action}가 모르는 플래그: ${unknown.map(name=>`--${name}`).join(', ')} (쓸 수 있는 것: ${usable})`),{exitCode:2});
}

// 수동 발령 1명령화(2026-10-05 점검 보고서 1-H2): 자동 경로의 prepare가 하던 "실행 생성 → 배정·묶음 → plan"을
// 감독이 손으로 4명령에 나눠 치던 것을 `work execute … --assign <역할> [--dispatch "<지시>"]` 하나로 묶는다.
// 전송은 자동 경로의 deliver와 같이 기존 send 검사(생존·PID·배정·범위·실행기)를 그대로 거친다.
// 전송 오류의 delivery: sent(창에 들어감, 기록만 실패) · unknown(들어갔는지 모름) · not-sent 또는 없음(보내기 전 거절).
const mayHaveArrived=delivery=>delivery==='sent'||delivery==='unknown';
function dispatchFailure(delivery,role){
 if(delivery==='sent')return `발령 기록 실패(화면에는 ${role}에게 전달됐고 원장 기록만 실패)`;
 if(delivery==='unknown')return `발령 전달 불명확(${role} 화면에 들어갔는지 모름)`;
 return `발령 전달 실패(카드는 assigned, send 없음 — ${role} 아직 일을 받지 못함)`;
}

// 보내기 전에 실패한 것이 확실할 때 출력의 마지막 줄: 지금 상태와 다시 보낼 명령. 카드는 되돌리지 않는다(이력·plan과
// 엇갈린다). 실행기 검사 거절(2026-12-04 사고의 경로)이거나 원래 예외를 준 발령이면 예외 이유 옵션까지 넣는다.
// dispatch는 plan을 남기지 않으므로, plan을 쓰기 전에 실패했으면 plan 명령을 앞에 붙인다.
function notSentLine({role,workKey,board,planned,exception},key,code){
 const command=['kadan dispatch',shellQuote(role),'--task',shellQuote(key),'--work',shellQuote(workKey),
  ...(exception||code==='KADAN_STALE_RUNNER'?['--allow-old-runner','"<이유>"']:[]),"'<지시>'"].join(' ');
 const plan=planned?'':`kadan plan ${shellQuote(board)} ${shellQuote(key)} && `;
 return `오류: 전달 안 됨 — 카드 ${key}는 assigned로 남음(${role} 일을 받지 못함). 다시 보내기: ${plan}${command}`;
}

// 실행은 등록됐는데 배정이나 plan을 저장하지 못했을 때 출력의 마지막 줄: 무엇이 남았고 어떤 명령 한 줄로 이어 가는지.
// 등록과 배정을 한 쓰기로 묶지 않는다: 배정의 담당 계산(원장 전체 읽기)이 쓰기 잠금 안으로 들어가 잠금 실패가 는다.
// 줄바꿈이 든 값(업무 범위 등)도 한 줄로 붙여 넣을 수 있게 $'…'로 적는다(bash·zsh).
const oneLineQuote=value=>/[\r\n]/.test(value)
 ?`$'${value.replace(/[\\']/g,'\\$&').replace(/\r/g,'\\r').replace(/\n/g,'\\n')}'`:shellQuote(value);
// 배정 명령에 붙는 옵션과 값.
const assignOptions=({patch,note})=>[['status',patch.status],['scope',patch.scope],['board',patch.board],
 ['role',patch.role],['rally-id',patch.rallyId],['rally-title',patch.rallyTitle],['rally-round',patch.rallyRound],
 ['rally-step',patch.rallyStep],['note',note]];
// 이어 갈 명령을 짐작하면 안 되는 이유(없으면 null). 실패한 순간의 카드(expected)와 지금 카드가 다르면 그사이 다른 사람이 바꾼
// 것이라, 옛 값을 붙인 명령은 그 변경을 덮어쓴다. --로 시작하거나 -h인 값은 따옴표로 감싸도 CLI가 옵션으로 읽는다.
function resumeBlocked(expected,unfinished,card){
 if(!Object.entries(expected).every(([field,value])=>card?.[field]===value))return '그사이 바뀌었거나 읽히지 않음';
 const flags=expected.status==='draft'
  ?assignOptions(unfinished).filter(([,value])=>value.startsWith('--')||value==='-h').map(([flag])=>`--${flag}`):[];
 return flags.length?`초안(draft)으로 남음. ${flags.join('·')} 값이 --로 시작하거나 -h라 명령에 넣을 수 없음`:null;
}
function unfinishedLine(unfinished,card){
 const {role,workKey,patch,dispatching,exception}=unfinished;
 const key=shellQuote(card.key),plan=`kadan plan ${shellQuote(patch.board)} ${key}`;
 const send=dispatching?` && kadan dispatch ${shellQuote(role)} --task ${key} --work ${shellQuote(workKey)}${
  exception?' --allow-old-runner "<이유>"':''} '<지시>'`:'';
 if(card.status==='assigned')return `오류: plan 기록 안 됨 — 카드 ${card.key}는 assigned로 남음. 이어가기: ${plan}${send}`;
 const options=assignOptions(unfinished).map(([flag,value])=>`--${flag} ${oneLineQuote(value)}`).join(' ');
 return `오류: 배정 안 됨 — 카드 ${card.key}는 초안(draft)으로 남음(${role} 일을 받지 못함). 이어가기: `+
  `kadan card update ${key} --revision ${card.revision} ${options} && ${plan}${send}`;
}

function assignAndDispatch(store,work,before,flags,{home,by,send}){
 const role=typeof flags.assign==='string'?flags.assign.trim():'';
 if(!role)throw Object.assign(new Error('--dispatch는 --assign <역할>과 함께 쓴다'),{exitCode:2});
 if(!RALLY_STEPS.has(flags.phase))throw new Error(`--assign은 implementation|fix|review|research 실행에만 쓴다 (${flags.phase}는 묶음에 들어가지 않는다)`);
 const link=work.executions.find(x=>!before.has(x.key));
 if(!link)throw new Error('새 실행을 찾지 못했다');
 const cards=new CardStore(home);
 const patch={status:'assigned',scope:work.scope,board:work.board,role,
  rallyId:work.id,rallyTitle:work.title.slice(0,160),rallyRound:flags.phase==='research'?'0':String(link.round),rallyStep:flags.phase};
 const unfinished={role,workKey:work.key,patch,note:flags.note,dispatching:flags.dispatch!=null,
  exception:flags['allow-old-runner']!==undefined};
 let card;
 // 등록 직후의 초안은 늘 revision 1이다(CardStore.create). 그사이 다른 사람이 바꿨으면 덮어쓰지 않고 거절된다.
 try{card=cards.update(link.key,patch,{revision:1,by,note:flags.note,manual:true,
  dispatchRequested:flags.dispatch!=null});}
 catch(error){
  error.unfinished=unfinished;error.expected={status:'draft',revision:1};
  throw error;
 }
 // 카드를 assigned로 쓴 여기부터 send 결과까지가 한 경계다. 어디서 던져도(plan 기록·실행기·생존·전송) 같은 안내를 낸다.
 let identity,dispatch=null,planned=false;
 try{
  identity=taskIdentity(cards.list());
  appendLedger({kind:'plan',board:work.board,...identity.write(card.key),by},home);
  planned=true;
  if(flags.dispatch!=null){
   if(typeof flags.dispatch!=='string'||!flags.dispatch.trim()){
    throw Object.assign(new Error('--dispatch 지시문이 비어 있다'),{exitCode:2});
   }
   const message=flags.dispatch;
   if(typeof send!=='function')throw new Error('이 환경에서는 --dispatch 전송을 할 수 없다');
   const session=`kadan-${role}`,start=readLedger(home).filter(e=>e.kind==='start'&&e.session===session).at(-1);
   // retryRecord: 화면에 들어간 뒤 원장이 잠겨 있으면 기록만 다시 한다(cli.mjs). 같은 send를 쓰는 자동 왕복은 주지 않는다.
   dispatch=send({role,retryRecord:true,pid:start?.panePid??start?.rottiePid??null,message,taskId:identity.taskIdFor(card),workKey:work.key,executionKey:card.key,
    roleProfile:flags.phase==='review'?'reviewer':'worker',
    ...(flags['allow-old-runner']!==undefined?{allowOldRunner:flags['allow-old-runner']}:{}),
    transmit:fn=>fn()});
  }
 }catch(error){
  // 보내지 못한 것이 확실하면 지금 카드와 대조해, 그사이 담당이 바뀐 카드에 옛 역할의 명령을 권하지 않는다.
  if(!mayHaveArrived(error.delivery))error.expected={status:'assigned',revision:card.revision,board:card.board,role:card.role};
  if(flags.dispatch==null){
   if(!planned)error.unfinished=unfinished;
   throw error;
  }
  // 2026-12-04 kadan/work-preset-split 검수자-2. 오류 줄 맨 앞에 무슨 일인지 박아 거른 출력에서도 눈에 띄게 한다.
  // 화면에 들어간 뒤의 실패를 "못 받음"이라 하면 같은 일을 두 번 시키게 된다.
  error.message=`${dispatchFailure(error.delivery,role)}: ${error.message}`;
  error.dispatchTarget={role,workKey:work.key,board:work.board,planned,exception:flags['allow-old-runner']!==undefined};
  throw error;
 }
 return {work:store.get(work.key),card,plan:{board:work.board,taskId:identity.taskIdFor(card)},dispatch};
}

// 업무 글 상태 메시지를 맞추는 사건: 실행 등록, 진행·차례 수정, 완료·취소·다시 열기. 실패(예: 발령 실패)해도 업무 기록은 이미
// 바뀌었을 수 있어 finally에서 맞춘다. 맞추기는 실패해도 던지지 않고, 글이 없거나 디코 설정이 없으면 요청 0건이다.
const STATUS_ACTIONS=new Set(['update','execute','complete','cancel','reopen']);
export function workCommand(args,flags,context){
 rejectUnknownFlags(args[0]??'list',flags); // 업무를 읽거나 쓰기 전에 거절한다(거절된 명령이 revision을 올리면 안 된다)
 let result,failure;
 const revisionBefore=revisionOf(args,flags,context);
 try{result=workCommandInner(args,flags,context);}
 catch(error){failure=error;}
 finally{if(STATUS_ACTIONS.has(args[0])&&args[1]&&!flags.help)refreshWorkStatus(context.home,args[1]);}
 chatDecisionsAfter(args,flags,context,revisionBefore,failure);
 if(failure)throw failure;
 for(const line of cardCloseLines(result?.cardClose))process.stderr.write(`${line}\n`);
 for(const line of replyWaitCloseLines(result?.replyWaitClose))process.stderr.write(`${line}\n`);
 if(result?.presetWarning)process.stderr.write(`경고: ${result.presetWarning}\n`);
 if(args[0]==='backfill-close'&&!flags.help)for(const line of backfillLines(result))process.stderr.write(`${line}\n`);
 return closeRolesAfterComplete(args,flags,context,result);
}

// 마감이 기록된 뒤에만 그 업무의 작업자·검수자를 끈다(CLI가 closeRoles를 넘길 때만 — 대시보드 마감은 거치지 않는다).
// 끄기가 어떻게 되든 마감 결과는 그대로이고, 끄기 결과는 roleCleanup 칸으로 더하기만 한다. 사람이 읽는 줄은 stderr.
function closeRolesAfterComplete([action],flags,context,result){
 if(action!=='complete'||flags.help||typeof context.closeRoles!=='function'||result?.status!=='done')return result;
 try{
  const cleanup=context.closeRoles({home:context.home,work:result,keep:flags['keep-roles']===true});
  for(const line of cleanup.lines)process.stderr.write(`${line}\n`);
  return {...result,roleCleanup:cleanup};
 }catch(error){
  process.stderr.write(`역할 끄기 실패(업무 마감은 기록됨): ${error.message}\n`);
  return {...result,roleCleanup:{error:error.message}};
 }
}

// 업무를 쓴 명령 뒤에 그 업무에 열린 채팅 결정(decision request --chat)이 남아 있으면 stderr로 알린다(언제나). 그 가운데 규칙이 허락한
// 것만 닫는다. 업무 쓰기가 끝난 뒤 별도 트랜잭션이고, 닫기·읽기가 실패해도 업무 명령의 결과(stdout·종료 코드)는 그대로다.
// 규칙(차례 변경은 kyle이 답했다는 근거가 아니다): execute는 부른 역할이 요청한 결정만, complete·cancel은 모두, 그 밖은 닫지 않는다.
// 명령이 실패해도 업무에 쓴 것이 있으면(revision이 달라짐) 알리되 닫지는 않는다. 읽기 명령은 내지 않는다.
const CHAT_CLOSE={execute:['후속 발령으로 자동 닫힘','requester'],complete:['업무 완료로 자동 닫힘','all'],cancel:['업무 취소로 자동 닫힘','all']};
// 안내·닫기 대상이 아닌 명령: 읽기(list·show)와 create, 업무를 쓰지 않는 backfill-close, 그리고 자동 왕복(auto-*). auto-*는 프로그램·작업자가 부르고 결과가 비동기라 안내를 읽는 감독이 없다.
const READ_ACTIONS=new Set(['list','show']);
const skipsChat=action=>READ_ACTIONS.has(action)||action==='create'||action==='backfill-close'||String(action).startsWith('auto-');
const NOTICE_MAX=5;
function revisionOf([action='list',key],flags,{home}){
 if(skipsChat(action)||!key||flags.help)return null;
 try{return new WorkStore(home).get(key)?.revision??null;}catch{return null;}
}
function chatNotice(d,via,by){
 const q=String(d.question).replace(/\s+/g,' ').slice(0,40);
 const command=`kadan decision cancel ${d.id} --revision ${d.revision} --reason "kyle 채팅 답: <원문>"`;
 const head=`열린 채팅 결정 유지(${via}): ${d.id.slice(0,8)} · 요청자 ${d.requestedBy} · ${q}`;
 return d.requestedBy===by||isUserActor(by)
  ?`${head} · 답을 받았으면 ${command}`
  :`${head} · 요청자(${d.requestedBy}), 인계로 넘겨받은 지금 담당 슈퍼감독, kyle만 닫을 수 있습니다 — kyle 답을 받았으면 요청자나 넘겨받은 담당이 닫습니다: ${command}`;
}
function chatDecisionsAfter([action='list',key],flags,{home,by},revisionBefore,failure){
 if(skipsChat(action)||!key||flags.help)return;
 if(failure){ // 실패한 명령은 업무에 쓴 것이 있을 때만 알린다
  let after=null;try{after=new WorkStore(home).get(key)?.revision??null;}catch{}
  if(after===null||after===revisionBefore)return;
 }
 try{
  const [reason,rule]=failure?[null,'none']:(CHAT_CLOSE[action]??[null,'none']),via=`work ${action}`;
  const {kept}=new DecisionStore(home).closeChatForWork(key,reason??'',via,{rule,by});
  for(const d of kept.slice(0,NOTICE_MAX))process.stderr.write(`${chatNotice(d,via,by)}\n`);
  if(kept.length>NOTICE_MAX)process.stderr.write(`열린 채팅 결정 외 ${kept.length-NOTICE_MAX}건: kadan decision list --status open\n`);
 }catch(error){process.stderr.write(`열린 채팅 결정을 확인하지 못했습니다(${error.message}): \`kadan decision list --status open\`으로 확인\n`);}
}

// --open은 끝나지 않은 업무(open·hold). open만 보려면 --status open.
const UNFINISHED=new Set(['open','hold']);
function listWorks(store,flags){
 if(flags.open!==undefined&&flags.open!==true)throw Object.assign(new Error('--open은 값 없이 씁니다(끝나지 않은 업무 = open·hold)'),{exitCode:2});
 if(flags.open&&flags.status!==undefined)throw Object.assign(new Error('--open과 --status는 함께 쓸 수 없습니다(--open = open·hold, 한 상태만 보려면 --status)'),{exitCode:2});
 // 거르는 칸(repo·status)은 현재값에 있으므로 고른 업무만 이력을 읽는다. 조건이 없으면 모든 업무를 읽는다.
 return store.listMatching(w=>(!flags.repo||w.repo===flags.repo)&&(!flags.status||w.status===flags.status)&&
  (!flags.open||UNFINISHED.has(w.status)));
}

// work show가 볼 것을 한 시점에서 읽는다: 업무, 후속 상태의 재료(inputs), 최근 통과 검수(review). 원장은 한 번만 훑는다.
// 검수가 원장을 읽을 차례에 후속 상태의 재료를 먼저 읽는다. 그 한 번에 두 쪽이 고를 줄을 함께 받고, 각자 고르던 줄만 준다.
// 원장을 못 읽으면 후속 상태는 모름으로 닫고, 검수 차례에 다시 읽어 같은 오류를 그대로 던진다(따로 읽던 때와 같다).
// 원장이 10배면: 훑는 시간은 원장에 비례하되 한 번이다. 돌려받는 줄은 이 업무에 연결된 것과 인계뿐이다.
function readForShow(store,home,key){
 return storageSnapshot(home,()=>{
  const work=store.get(key);
  let inputs,read;
  const review=latestPassReview(home,work,(home,forReview)=>{
   const readLinked=(home,wanted)=>{
    read??=readLinkedLedger(home,entry=>wanted(entry)||forReview(entry));
    return {legacy:read.legacy,kept:read.kept.filter(({entry})=>wanted(entry))};
   };
   inputs=readOperationsFlowInputs(home,[work],{narrowLedger:true,readLinked});
   return readLinked(home,forReview);
  });
  return {work,inputs,review};
 });
}

// 되돌릴 수 없는 줄을 한꺼번에 쓰는 명령이라 인자를 엄격히 받는다. --apply는 값 없는 옵션이라 `--apply false`는
// "적용 + 남는 인자 false"로 풀리고, 업무 키를 붙이면 그 업무만 닫는 줄 알고 전체를 닫게 된다. 둘 다 거절한다.
function backfillClose(args,flags,{home,by}){
 const usage='kadan work backfill-close [--apply] (--apply가 없으면 미리보기)';
 if(args.length>1)throw Object.assign(new Error(`work backfill-close는 업무 키나 다른 인자를 받지 않습니다(남는 인자: ${args.slice(1).join(' ')}). 끝난 업무 전체가 대상입니다: ${usage}`),{exitCode:2});
 if(flags.apply!==undefined&&flags.apply!==true)throw Object.assign(new Error(`--apply는 값 없이 씁니다: ${usage}`),{exitCode:2});
 return backfillCloseCards(home,{apply:flags.apply===true,by});
}

// 책임 감독을 세션 이름(kadan-<역할>)으로 적으면 나중에 work complete가 "책임 감독이 다르다"로 막힌다(KDN-TODO-021).
// 적은 이름의 역할이 없고 앞을 뗀 역할만 있을 때 역할 이름으로 바꾼다. 역할 이름 자체가 kadan-으로 시작하는 경우가 흔해
// 둘 다 있거나 둘 다 없으면 그대로 둔다. 역할은 기록된 이름과 글자까지 같을 때만 있다고 본다: 세션 이름으로 견주면
// real.name과 real-name이 같아 보여, 있지도 않은 이름으로 바꾸게 된다.
// 원장은 이름이 kadan-으로 시작할 때만 좁게 읽는다(시작·종료·관계표 경로).
const SESSION_HEAD='kadan-';
function ownerFromSession(home,given){
 const name=typeof given==='string'?given.trim():'';
 if(!name.startsWith(SESSION_HEAD))return null;
 const role=name.slice(SESSION_HEAD.length);
 if(!role||role===USER_RECIPIENT)return null;
 const entries=readRecoveryLedger(home,['start','stop','hierarchy-loaded']),table=readActiveHierarchy(entries);
 const known=new Set(entries.filter(e=>e.kind!=='hierarchy-loaded').map(e=>e.role));
 for(const [child,parent] of Object.entries(table??{}))known.add(child).add(parent);
 return !known.has(name)&&known.has(role)?{name,role}:null;
}
function tellOwnerChanged(changed){
 if(changed)process.stderr.write(`책임 감독 이름을 세션 이름(${changed.name})에서 역할 이름(${changed.role})으로 바꿔 저장했습니다.\n`);
}

function workCommandInner(args,flags,context){
 const {home,by}=context;
 const [action='list',key]=args,store=new WorkStore(home);
 if(flags.help&&action.startsWith('auto-'))return 'kadan work auto-configure <업무키> --revision N --implementation 원본카드키 --review 검수원본키 --worker 작업자 --reviewer 검수자 [--notify 감독 --deadline 기존시한 --next-block] | auto-show <업무키> | auto-report <업무키> --execution 현재실행키 --outcome implemented|pass|changes|exception [--result-file 기존절대경로] | auto-step <업무키> | auto-run <업무키> [--interval 초]. 상세: docs/automatic-review.md';
 if(action.startsWith('auto-'))return automaticReviewCommand(args,flags,context);
 if(flags.help)return 'kadan work create <저장소/업무ID> --title 제목 --goal 결과 --scope 전체범위 --acceptance 완료조건 --owner 책임감독 --repo-path 절대경로 [--board 판] [--preset 프리셋 (안 적으면 그때의 기본 프리셋에 고정. 비교 모드가 꺼져 있고 기본 프리셋에 작업자·검수자가 다 정해졌을 때만)] | list [--repo 저장소] [--status open|hold|done|cancelled | --open (끝나지 않은 업무 = open·hold, --status와 함께 쓰지 않음)] | show <키> | update <키> --revision N --note 이유 [--preset 프리셋|""] [--progress 처리수·남은항목·재개위치] [--next-action 다음행동] [--turn-owner 현재차례] [--status open|hold (hold=보류, open=다시 진행. 24시간 안의 시각까지만 기다리면 --wait-until)] [--wait-until 24시간 안의 ISO 시각|none (그 시각까지 이 업무를 감독의 할 일로 세지 않음)] [--waiting merge|deploy|verify|external:한 줄 120자까지|none (오늘 패널에 보이는 기다리는 것 한 칸)] | execute <키> --revision N --phase implementation|review|fix|release|research|other --round N --title 실행제목 --body-file 지시문 --note 이유 [--difficulty hard (작업자 단계 실행만)] [--assign <역할> [--dispatch "<지시>" [--allow-old-runner "<이유>"]]] | link/unlink <키> --execution 저장소/실행ID --revision N --note 이유 [--phase 단계 --round N] | mail <키> --mail 우편ID --revision N --note 이유 | complete <키> --revision N --result 결과와근거 --note 이유 [--keep-roles] | cancel <키> --revision N --result 결과와근거 --note 이유 | reopen <키> --revision N --note 이유 | backfill-close [--apply] (끝난 업무에 남은 실행 카드 소급 닫기. 업무 키를 받지 않고, --apply가 없으면 미리보기만). 실행은 별도 ID로 발령하며 업무 완료로 세지 않습니다.';
 if(action==='list'){
  const works=listWorks(store,flags);
  // 후속 상태와 오래 열린 업무 안내가 같은 자료를 쓴다(원장은 한 번만 훑는다). 안내는 표준 오류로만 낸다.
  const inputs=works.length?storageSnapshot(home,()=>readOperationsFlowInputs(home,works,{narrowLedger:true})):null;
  const summaries=operationsFlowSummaries(home,works,{inputs});
  // 안내를 계산하지 못해도 목록은 그대로 낸다. 같은 판정을 쓰는 kadan doctor가 그때 '확인 불가'로 알린다.
  let stale=null;
  try{stale=inputs&&staleOpenWorks(inputs,context.now??Date.now());}catch{}
  if(stale?.length)process.stderr.write(`주의: ${staleOpenLine(stale)}\n`);
  return works.map(({key,title,owner,status,revision,executions,preset,presetAuto})=>({key,title,owner,status,revision,
   // 확정된 인계를 따라간 지금 책임 감독. 위 요약이 이미 계산한 값이라 업무마다 원장을 다시 읽지 않는다.
   effectiveOwner:summaries.get(key).effectiveOwner,
   ...(preset?{preset,...(presetAuto?{presetAuto:true}:{})}:{}),executions:executions.length,
   followup:(({executions,...summary})=>summary)(summaries.get(key).followup),timing:summaries.get(key).timing}));
 }
 if(action==='show'){
  const {work,inputs,review}=readForShow(store,home,key);
  return {...work,...operationsFlowSummaries(home,[work],{inputs}).get(key),latestPassReviewSha:review};
 }
 if(action==='backfill-close')return backfillClose(args,flags,context);
 // 자유 세션(solo)은 업무 책임자·실행 담당이 될 수 없다(solo-guard.mjs). 책임자(--owner)는 저장소(work-store.mjs)가 쓰기 전에 막는다.
 // 실행 배정(--assign)만 여기서 먼저 막는다: 저장소까지 가면 실행 초안이 만들어진 뒤라 배정되지 않은 초안이 남는다.
 if(action==='execute'&&flags.assign!=null)assertNotSoloAssignee({home,role:flags.assign,what:'실행을 배정할'});
 const renamed=['create','update'].includes(action)?ownerFromSession(home,flags.owner):null;
 if(renamed)flags={...flags,owner:renamed.role};
 if(action==='create'){
  const work=store.create({key,title:flags.title,goal:flags.goal,scope:flags.scope,acceptance:flags.acceptance,owner:flags.owner,repoPath:flags['repo-path'],board:flags.board,preset:flags.preset,by});
  tellOwnerChanged(renamed);
  // 책임 감독에게 쌓인 열린 업무 수(방금 만든 업무 포함). 새 업무를 이 감독에게 줄지 고를 때 본다. JSON은 필드만 더한다.
  return {...work,ownerOpenWorks:store.listMatching(w=>w.status==='open'&&w.owner===work.owner).length};
 }
 const fields={};
 for(const [flag,field] of [['title','title'],['goal','goal'],['scope','scope'],['acceptance','acceptance'],['owner','owner'],['board','board'],['preset','preset'],['progress','progress'],['next-action','nextAction'],['turn-owner','turnOwner'],['status','status'],['wait-until','waitUntil'],['waiting','waiting'],['execution','execution'],['phase','phase'],['round','round'],['mail','mail'],['result','result'],['difficulty','difficulty']])if(flags[flag]!==undefined)fields[field]=flags[flag];
 if(action==='execute'&&flags['allow-old-runner']!==undefined){
  if(flags.dispatch==null){
   throw Object.assign(new Error('--allow-old-runner는 --dispatch와 함께 쓴다'),{exitCode:2});
  }
  if(typeof flags.dispatch!=='string'||!flags.dispatch.trim()){
   throw Object.assign(new Error('--dispatch 지시문이 비어 있다'),{exitCode:2});
  }
  if(typeof flags['allow-old-runner']!=='string'||!flags['allow-old-runner'].trim()){
   throw Object.assign(new Error('--allow-old-runner에는 이유가 필요하다 — 빈 이유는 예외가 아니다'),{exitCode:2});
  }
 }
 if(flags['body-file'])fields.body=fs.readFileSync(flags['body-file'],'utf8');
 if(action==='execute'&&(flags.assign!=null||flags.dispatch!=null)){
  if(typeof flags.assign!=='string'||!flags.assign.trim()){
   if(flags.dispatch==null){
    throw Object.assign(new Error('--assign에는 역할 이름이 필요하다(실행은 만들지 않았다): --assign <역할>'),{exitCode:2});
   }
   throw Object.assign(new Error('--dispatch는 --assign <역할>과 함께 쓴다'),{exitCode:2});
  }
  if(flags.dispatch!=null&&(typeof flags.dispatch!=='string'||!flags.dispatch.trim())){
   throw Object.assign(new Error('--dispatch 지시문이 비어 있다'),{exitCode:2});
  }
  // 아래 거절도 모두 입력 거절이라 종료 코드 2다(실행을 만들기 전).
  if(!RALLY_STEPS.has(flags.phase)){
   throw Object.assign(new Error(`--assign은 implementation|fix|review|research 실행에만 쓴다 (${flags.phase}는 묶음에 들어가지 않는다)`),{exitCode:2});
  }
  // 배정에서 거절될 본문이면 실행을 만들기 전에 막는다. 만든 뒤 실패하면 초안이 남고, 같은 명령을 고쳐 다시 치면
  // 초안이 하나 더 생겼다(2026-10-05 실측).
  if(readFirstPaths(fields.body).length===0){
   throw Object.assign(new Error("--assign 발령에는 지시문 본문 '읽고 시작할 것'에 읽을 문서를 절대경로로 최소 1개 적어야 한다(실행은 만들지 않았다). 예: '## 읽고 시작할 것' 아래에 '- /절대경로/저장소/AGENTS.md — 저장소 공통 규칙'."),{exitCode:2});
  }
  const target=store.get(key);
  // 카드 배정(cards.update)이 판·역할 이름에 거는 것과 같은 검사다. 거기까지 가면 초안이 이미 만들어진 뒤다.
  if(!isRoleName(flags.assign.trim())){
   throw Object.assign(new Error(`--assign 역할 이름에는 글자·숫자·_·-만 쓸 수 있다(실행은 만들지 않았다): ${flags.assign.trim()}`),{exitCode:2});
  }
  if(!target.board){
   throw Object.assign(new Error(`업무에 판(--board)이 없어 --assign으로 배정할 수 없다(실행은 만들지 않았다). 먼저 판을 적는다: kadan work update ${key} --revision ${target.revision} --board <판> --note <이유>`),{exitCode:2});
  }
  if(!isRoleName(target.board)){
   throw Object.assign(new Error(`업무의 판 이름에는 글자·숫자·_·-만 쓸 수 있다(실행은 만들지 않았다): ${target.board}`),{exitCode:2});
  }
  const before=new Set(target.executions.map(x=>x.key));
  const work=store.change(key,action,fields,{revision:flags.revision,by,note:flags.note});
  try{return assignAndDispatch(store,work,before,flags,context);}
  catch(error){
   // 실행은 이미 등록됐다. 주소와 현재 상태를 알려 같은 명령의 재실행(실행 중복) 대신 이어서 처리하게 한다.
   const created=work.executions.find(x=>!before.has(x.key));
   if(created){
    let card=null;try{card=new CardStore(home).get(created.key);}catch{}
    const blocked=error.expected?resumeBlocked(error.expected,error.unfinished,card):null;
    const next=mayHaveArrived(error.delivery)
     ?`지시를 다시 보내지 말고 kadan read ${error.dispatchTarget?.role}로 창을 먼저 확인하라.`
     :blocked?'마지막 줄의 명령으로 지금 상태를 먼저 확인하라.'
     :error.unfinished?'마지막 줄의 명령으로 이어가거나 card update --status cancelled로 정리하라.'
     :'이 실행을 card update/send --task로 이어가거나 card update --status cancelled로 정리하라.';
    error.message+=` — 새 실행 ${created.key}는 이미 등록됐다(상태 ${card?.status??'모름'}). 같은 명령을 다시 치면 실행이 하나 더 생긴다. ${next}`;
    if(blocked){
     const what=error.dispatchTarget?'전달 안 됨':error.expected.status==='draft'?'배정 안 됨':'plan 기록 안 됨';
     error.message+=`\n오류: ${what} — 카드 ${created.key}는 ${blocked}. 먼저 확인: kadan card show ${shellQuote(created.key)}`;
    }else if(error.unfinished)error.message+=`\n${unfinishedLine(error.unfinished,card)}`;
    else if(error.dispatchTarget&&!mayHaveArrived(error.delivery)){
     error.message+=`\n${notSentLine(error.dispatchTarget,created.key,error.code)}`;
    }
   }
   throw error;
  }
 }
 const changed=store.change(key,action,fields,{revision:flags.revision,by,note:flags.note});
 tellOwnerChanged(renamed);
 return action==='update'&&flags.preset!==undefined?withRelaunchPreview(changed,context):changed;
}

// 업무 프리셋을 바꾼 뒤, 이 업무에 붙은 살아 있는 작업자·검수자 가운데 다시 띄워야 할 것을 덧붙인다(막지 않는다).
// 업무 기록을 쓴 뒤(트랜잭션 밖)에 계산하고, 계산이 실패해도 업무 수정 결과는 그대로다. 바닥을 받은 호출(CLI)에서만 한다.
function withRelaunchPreview(work,{home,floor}){
 if(!floor||(work.history.at(-2)?.preset??null)===(work.preset??null))return work;
 let preview;
 try{preview=relaunchPreview({home,floor,workKey:work.key});}
 catch(error){preview={error:error.message};}
 for(const line of relaunchLines(preview))process.stderr.write(`${line}\n`);
 return {...work,relaunchPreview:preview};
}
