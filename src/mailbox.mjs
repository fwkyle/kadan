import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {isUserActor} from './actors.mjs';
import * as ledger from './ledger.mjs';
import {assertWritable,preparedTransaction,refusal,storageTransaction} from './storage.mjs';
import {rowsAffect} from './ledger-delta.mjs';
import {hasLegacyCorrupt} from './ledger-domains.mjs';
import {resolveWorkMail} from './work-mail.mjs';
import {composeRoleInstructions,readRoleInstructionsConfig} from './role-instructions.mjs';
import {composeMailInstructions} from './mail-instructions.mjs';
import {mailRuleField} from './mail-rule.mjs';
import {mailHeaderLine} from './mail-header.mjs';
import {assertNotSoloLinkedMail,soloStartEntries} from './solo-guard.mjs';

export const SECRETARY='비서';
const idPattern=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const categories=new Set(['request','decision','report']);
const views=new Set(['received','sent','to-reply','waiting']);
const canAct=(by,role)=>by===role||isUserActor(by);
// 우편 하나의 상태(#letter)를 미리 읽은 뒤 그 우편을 가리키는 줄이나 인계·역할 시작·종료가 붙었으면 다시 읽는다.
// 읽는 사이 그런 줄이 붙으면 잠그기 전에 두 번까지 다시 읽고, 그래도 겹치면 잠금 안에서 읽는다.
const RETRIES=2;
const letterAffected={retries:RETRIES,affects:(rows,context)=>
 rowsAffect(rows,context,{mails:[context.value.mailId,context.value.digest]})};
// 우편함 계산에 필요한 줄만 읽는다(결과는 readMailboxLedger와 같다. src/ledger.mjs 좁은 읽기).
export const readMailboxEntries=home=>ledger.readMailboxLedgerNarrow(home);
// 감시기의 창 안내는 약속이 아니라 조건이다(watch-mail.mjs): 시작 기록과 같은 PID의 세션, 입력 보호,
// 비서 앞은 이전 세대가 아닌 우편만. 사용자 앞은 안내가 없다.
export const watchPath=role=>`감시기는 ${role}의 현재 세션(시작 기록과 같은 프로세스)이 확인되고 `+
 `입력이 안전할 때 ${role===SECRETARY?'이전 세대가 아닌 ':''}미확인 우편을 안내합니다.`;
// 저장 영수증의 쉬운 말 설명. wake: not-connected가 '받는 쪽 끊김'으로 읽혀 잘못 보고됐다(2026-12-07).
// 영수증에만 싣고 원장에는 쓰지 않는다. 이 모듈은 바닥을 보지 않는다.
// sessionState는 부르는 CLI가 바닥에서 확인한 값('present'|'missing'|'unknown')이고, 확인하지 않았으면 없다.
export function storedNote(role,{linked=false,sessionState}={}){
 if(isUserActor(role)){
  return `${role} 우편함에 저장됨. 사용자 앞 우편은 원래 저장만 합니다(끊김 아님). `+
   `창 안내는 없고 대시보드 우편함이나 kadan inbox --role ${role}에서 읽습니다.`;
 }
 const secretary=role===SECRETARY;
 const closed=linked&&secretary?' 연결 업무가 보류·종료면 창 안내는 생략됩니다.':'';
 const meaning=' wake: not-connected는 창에 바로 넣지 않았다는 뜻일 뿐 받는 쪽이 끊겼다는 뜻이 아닙니다.';
 if(sessionState==='missing'&&secretary){
  return `받는 역할 세션 없음(${role}) — 우편함에 저장만 됨. 같은 대화를 잇는 시작·--inherit-mail·이 이름의 `+
   `첫 시작이면 기본 목록에, 그 밖의 새 대화면 이전 세대 목록(kadan inbox --role ${role} --previous-generations)에 `+
   `보입니다. ${watchPath(role)}${closed}`;
 }
 if(sessionState==='missing'){
  return `받는 역할 세션 없음(${role}) — 우편함에 보관됨. ${watchPath(role)} 저장은 착수·완료가 아닙니다.`;
 }
 if(sessionState==='unknown'){
  return `세션 상태 확인 못 함(${role}) — 우편함에 저장은 됨. ${watchPath(role)}${secretary?meaning:''}${closed}`;
 }
 return `${role} 우편함에 저장됨. ${watchPath(role)}${meaning}${closed}`;
}
export {mailboxLetters} from './mailbox-state.mjs';
import {isNotificationOnly,isUnreadLetter,mailboxLetters,readableReason} from './mailbox-state.mjs';
import {currentMailLetter,currentMailLetters} from './mail-view-store.mjs';

// 디스크 우편 보기로 만든 목록. mailboxLetters와 같은 조건·순서이고(tests/mail-inbox-view-read.test.mjs가 모든 조합을 견준다),
// 보기가 원장과 맞지 않으면 null이다.
function lettersFromView(home,role,{view,all,unread,previousGenerations:only}){
 if(!views.has(view))return null;
 const sent=['sent','waiting'].includes(view),open=['waiting','to-reply'].includes(view);
 const letters=currentMailLetters(home,role,{sent,
  wanted:row=>open?row.reply_status==='waiting':all||view==='sent'||row.read!==1});
 return letters&&letters.filter(e=>{
  if(only)return e.previousGeneration===true&&e.read===false&&!isNotificationOnly(e);
  if(view==='received'&&!all&&e.previousGeneration===true&&e.read===false)return false;
  return !unread||isUnreadLetter(e);
 });
}

export class Mailbox {
 constructor(home,role=SECRETARY){
  if(typeof role!=='string'||!role.trim()||/\s/.test(role))throw new Error('올바른 수신 역할 필요');
  this.home=home;this.role=role;
 }
 // snapshot: 전송 길이 이미 읽은 값(send-snapshot.mjs). 있으면 그 뒤에 붙은 줄만 확인하고 이어 쓴다.
 // beforeStore: 묶음 전송(kadan solo mail)만 준다. 쓰기 잠금 안, 보관 줄을 쓰기 바로 앞에서 부른다. 던지면 아무것도 쓰지 않는다.
 // options.batchId(선택)가 있으면 보관 줄에 그대로 적고, 그 줄의 행 번호를 스냅샷에 적는다. 둘 다 없으면 예전과 같다.
 // options.targetStartDigest(선택, batchId와 함께): 고정한 받는 세대의 시작 기록 지문. 같은 이름의 새 대화가 이 우편을 물려받지 않게 한다.
 send(options,{snapshot=null,beforeStore=null}={}){
  const {by,message,category='report',replyTo,workKey,executionKey,expectReply=false,replyFinal=false,sourceKey,
   sessionState}=options;
  assertWritable(this.home);
  // 같은 sourceKey(예: 디코 글 id)의 우편이 이미 이 수신자에게 있으면 새로 만들지 않고 그 우편을 돌려준다(저장 뒤 죽음→재시작 중복 방지).
  if(sourceKey!==undefined){
   if(typeof sourceKey!=='string'||!sourceKey.trim())throw new Error('sourceKey는 비어 있지 않은 문자열이어야 합니다');
   const hit=ledger.findMailBySourceKey(this.home,this.role,sourceKey);
   if(hit){
    const note=storedNote(this.role,{linked:Boolean(hit.workKey||hit.executionKey),sessionState});
    return {mailId:hit.mailId,recipient:this.role,currentRecipient:this.role,
     status:'stored',wake:'not-connected',note,duplicate:true};
   }
  }
  if(!categories.has(category))throw new Error('공식 우편 종류는 request/decision/report만 지원합니다');
  if(typeof by!=='string'||!by.trim())throw new Error('보낸 역할 필요');
  if(typeof message!=='string'||!message.trim())throw new Error('우편 내용 필요');
  if(Buffer.byteLength(message)>64*1024)throw new Error('우편은 64KiB 이내로 작성하세요');
  // 원장 읽기·연결 확인은 잠금 밖에서 먼저 하고, 잠금 안에서는 기록만 한다.
  const prepare=(source=null)=>{
   // 연결 확인은 방금 읽은 우편함 조회를 그대로 쓴다(같은 조회를 한 번 더 읽지 않는다).
   // 그 사이 관련된 줄이 붙으면 잠금 안에서 다시 계산한다.
   // 전송 길 읽기는 과거 원문이 손상돼도 결과를 준다. 우편함 조회처럼 거절하도록 넘겨받은 값을 버리고 스스로 읽는다.
   if(source&&hasLegacyCorrupt(source.entries))throw new Error('과거 원장 손상');
   const entries=source?source.entries:readMailboxEntries(this.home);mailboxLetters(entries,this.role);
   const context=resolveWorkMail(this.home,{workKey,executionKey,replyTo,by,role:this.role,expectReply,replyFinal},
    source??{entries});
   // 자유 세션(solo)은 업무·실행에 연결한 우편을 받지도 보내지도 않는다(사용자·비서 저장 전용 길 포함, solo-guard.mjs).
   // 연결이 없으면 아무것도 읽지 않는다. 넘겨받은 원장에 시작 기록이 있으면 그대로 쓰고, 우편함 조회(시작 기록 없음)면 시작 기록만 좁게 읽는다.
   if(context.workKey||context.executionKey){
    const starts=entries.some(e=>e?.kind==='start')?entries:soloStartEntries(this.home);
    assertNotSoloLinkedMail(starts,context.currentRecipient||this.role,{work:context.workKey,execution:context.executionKey,by});
   }
   readRoleInstructionsConfig(this.home);
   // 답장이면 원본 우편을 가리키는 두 주소(우편 ID·본문 지문)를 함께 넘긴다. 그 뒤 읽음·취소·닫힘·최종 답장이 붙었는지 본다.
   const parents=replyTo?entries.filter(e=>e?.kind==='send'&&(e.mailId===replyTo||e.digest===replyTo)):[];
   return {context,mails:[replyTo,...parents.flatMap(e=>[e.mailId,e.digest])]};
  };
  // 짧은 카드 주소를 풀지 않으므로 다른 카드의 등록은 보지 않는다(연결한 실행의 카드는 cards가 본다).
  const affects=(rows,{value,...at})=>rowsAffect(rows,at,{mails:value.mails,
   works:[workKey,value.context.workKey],executions:[executionKey,value.context.executionKey],
   cards:[executionKey,value.context.executionKey]});
  // 바로 넣기가 막히면 전송 길이 send-failed(와 계열 충돌 경보)를 먼저 남긴다. 우편함 조회는 이 두 종류를 싣지 않는다.
  const initial=snapshot?.initial(()=>prepare(snapshot),{ignore:['send-failed','alert']})??null;
  const store=({context})=>{
   beforeStore?.();
   const write=()=>this.#store(options,context);
   return options.batchId!=null&&snapshot?snapshot.own(write):write();
  };
  return preparedTransaction(this.home,()=>prepare(),store,{affects,initial,retries:RETRIES});
 }
 // 업무·답장 연결이 없는 단순 우편(감시 경보 사본)의 좁은 저장: 우편함·원장 전건 읽기와 연결 계산 없이 한 건만 붙인다.
 // send와 같은 우편 모양(원장 send·transport mailbox·표지)이고 본문 검사도 같다. appendLedger는 끝 줄(heads)만 읽는다.
 sendUnlinked({by,message,category='report'}){
  if(!categories.has(category))throw new Error('공식 우편 종류는 request/decision/report만 지원합니다');
  if(typeof by!=='string'||!by.trim())throw new Error('보낸 역할 필요');
  if(typeof message!=='string'||!message.trim())throw new Error('우편 내용 필요');
  if(Buffer.byteLength(message)>64*1024)throw new Error('우편은 64KiB 이내로 작성하세요');
  assertWritable(this.home);
  return storageTransaction(this.home,()=>this.#store({by,message,category},{}));
 }
 #store({by,message:body,category='report',sourceKey,workKey,sessionState,batchId,targetStartDigest,heldReason,sendMs},context){
  // 바로 넣지 못해 보관한 우편에만: 왜 보관했는지(오류 코드, 문장 아님)와 그때까지 걸린 시간. 입력 거절과 세션 없음을 가른다(KDN-TODO-430).
  const held={...(heldReason?{heldReason}:{}),...(sendMs?{sendMs}:{})};
  // 묶음 보관 줄에만 적는 칸: 묶음 번호와 그때 고정한 받는 세대의 시작 기록 지문(mail-rule.mjs isPinnedBatchMail).
  const batch=batchId!=null?{batchId,...(targetStartDigest!=null?{targetStartDigest}:{})}:{};
  assertWritable(this.home);
  const message=mailHeaderLine({by,role:this.role,workKey:context.workKey??workKey})+body;
  const digest=createHash('sha256').update(message).digest('hex'),mailId=randomUUID(),dir=path.join(this.home,'mail');
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const file=path.join(dir,`${digest}.txt`);
  if(fs.existsSync(file)){if(fs.readFileSync(file,'utf8')!==message)throw new Error('우편 본문 지문 충돌');}
  else fs.writeFileSync(file,message,{mode:0o600,flag:'wx'});
  const {currentRecipient,...connection}=context;
  ledger.appendLedger({kind:'send',transport:'mailbox',role:this.role,by,mailId,mailKind:category,header:true,digest,bytes:Buffer.byteLength(body),...mailRuleField(),...(sourceKey!==undefined?{sourceKey}:{}),...batch,...held,...connection},this.home);
  const recipient=currentRecipient||this.role;
  const note=storedNote(recipient,{linked:Boolean(connection.workKey||connection.executionKey),sessionState});
  return {mailId,recipient,currentRecipient:recipient,status:'stored',wake:'not-connected',note};
 }
 // 기본 받은 편지 목록은 이전 세대 미확인을 빼고, previousGenerations=true면 그것만 보인다(읽음 기록은 가능).
 // 디스크 우편 보기가 원장과 맞으면 그것만 읽는다. 아니면 원장을 직접 읽는다(우편을 빠뜨리는 것보다 느린 것이 낫다).
 list({all=false,view='received',unread=false,previousGenerations=false}={}){
  const letters=lettersFromView(this.home,this.role,{view,all,unread,previousGenerations});
  if(letters)return letters.reverse();
  const entries=readMailboxEntries(this.home);
  const generation=previousGenerations?'only':view==='received'&&!all?'exclude':undefined;
  return mailboxLetters(entries,this.role,{all:view==='sent'||all,view,unread,previousGenerations:generation}).reverse();
 }
 read(id){
  if(!idPattern.test(id))throw new Error('올바른 우편 ID 필요');
  // 편지 찾기와 역할 지침 조립이 전송 길의 좁은 읽기 한 번을 함께 쓴다. 전송 길이 읽지 않는 감시 사건 여섯 종류는 편지 상태에도
  // 쓰이지 않아 결과가 우편함 조회와 같다. 전송 길 읽기는 과거 원문이 손상돼도 결과를 주므로 우편함 조회처럼 거절한다.
  const entries=ledger.readSendLedgerNarrow(this.home);
  if(hasLegacyCorrupt(entries))throw new Error('과거 원장 손상: 도메인 조회 불가');
  const letter=this.#mine(mailboxLetters(entries),id);
  if(!letter)throw new Error(`${this.role} 우편 없음`);
  const body=ledger.readMailBody(letter.digest,this.home);if(body===null)throw new Error('본문 없음 또는 읽기 실패: 읽음 처리하지 않습니다');
  const recipient=letter.currentRecipient||letter.role;
  const receiver=composeRoleInstructions({home:this.home,role:recipient,
   ...(recipient===SECRETARY?{profile:'secretary'}:{}),mailContext:letter,historical:true,entries});
  const instructions=composeMailInstructions({mailId:letter.mailId,recipient,sender:letter.currentSender||letter.by,dispatch:letter.taskId!=null,
   expectReply:letter.replyStatus==='waiting',notificationOnly:letter.notificationOnly===true||letter.systemGenerated==='task-completion'});
  const receiverInstructions=[receiver.instructions,instructions].filter(Boolean).join('\n\n');
  return {...letter,body,receiverInstructions,receiverInstructionsProfile:receiver.metadata.profile,
   receiverInstructionsDigest:createHash('sha256').update(receiverInstructions).digest('hex'),roleInstructions:receiver.metadata};
 }
 #mine(letters,id){
  return letters.find(e=>e.mailId===id&&(e.currentRecipient===this.role||e.currentSender===this.role));
 }
 // 이 역할이 받거나 보낸 우편 하나의 상태. 보기에서 찾지 못하면 원장을 직접 읽어 정한다. 없으면 잠그지 않고 거절할 수 있게 표시한다.
 #state(id){
  const seen=currentMailLetter(this.home,id);
  const letter=this.#mine(seen?[seen]:mailboxLetters(readMailboxEntries(this.home)),id);
  if(!letter)throw refusal(`${this.role} 우편 없음`,{mailId:id});
  return letter;
 }
 // 읽음·취소에는 편지 상태만 필요하다. 역할 안내문 조립(read)은 하지 않고, 원장은 한 번만 읽는다.
 #letter(id){
  if(!idPattern.test(id))throw new Error('올바른 우편 ID 필요');
  const letter=this.#state(id);
  if(ledger.readMailBody(letter.digest,this.home)===null)throw new Error('본문 없음 또는 읽기 실패: 읽음 처리하지 않습니다');
  return letter;
 }
 acknowledge(id,by){
  if(!canAct(by,this.role))throw new Error(`${this.role} 또는 사용자만 읽음 기록 가능`);
  return preparedTransaction(this.home,()=>this.#letter(id),letter=>this.#recordRead(id,by,letter),letterAffected);
 }
 #recordRead(id,by,letter){
  if(letter.currentRecipient!==this.role)throw new Error('수신한 우편만 읽음 기록 가능');
  if(!letter.read)ledger.appendLedger({kind:'mail-read',role:this.role,transport:letter.transport,mailId:id,by},this.home);
  return {mailId:id,read:true};
 }
 cancel(id,by){
  return preparedTransaction(this.home,()=>this.#letter(id),letter=>this.#recordCancel(id,by,letter),letterAffected);
 }
 #recordCancel(id,by,letter){
  if(letter.currentSender!==this.role||!canAct(by,letter.currentSender))throw new Error('보낸 역할 또는 사용자만 답변 대기 취소 가능');
  if(letter.expectReply!==true)throw new Error('답변을 요청한 우편이 아닙니다');
  if(letter.replyStatus==='answered')throw new Error('이미 최종 답변이 도착한 우편입니다');
  if(letter.replyStatus==='resolved')throw new Error('이미 답 없이 닫힌 우편입니다');
  if(!letter.cancelled)ledger.appendLedger({kind:'mail-cancel',role:letter.currentRecipient,mailId:id,by},this.home);
  return {mailId:id,replyStatus:'cancelled'};
 }
 // 답 대기 닫기(답 없이 닫힘): 받는 쪽(현재 수신 책임자) 또는 사용자가 답장 우편·읽음 기록 없이 표시만 닫는다.
 // 본문 파일이 없는 오래된 질문도 닫을 수 있게 본문은 보지 않는다(읽음·취소의 본문 검사는 그대로다).
 resolve(id,by,reason){
  if(!idPattern.test(id))throw new Error('올바른 우편 ID 필요');
  const text=resolveReason(reason);
  return preparedTransaction(this.home,()=>this.#state(id),letter=>this.#recordResolve(id,by,text,letter),letterAffected);
 }
 #recordResolve(id,by,reason,letter){
  if(letter.currentRecipient!==this.role||!canAct(by,letter.currentRecipient))throw new Error('받는 역할(현재 수신 책임자) 또는 사용자만 답 대기를 닫을 수 있습니다');
  if(letter.expectReply!==true)throw new Error('답변을 요청한 우편이 아닙니다');
  if(letter.replyStatus==='answered')throw new Error('이미 최종 답변이 도착한 우편입니다');
  if(letter.replyStatus==='cancelled')throw new Error('보낸 쪽이 답변 대기를 취소한 우편입니다');
  if(letter.replyStatus==='resolved')return {mailId:id,replyStatus:'resolved',already:true,resolvedBy:letter.resolvedBy,reason:letter.resolvedReason};
  ledger.appendLedger({kind:'mail-resolve',role:letter.currentRecipient,mailId:id,by,mode:'manual',reason},this.home);
  return {mailId:id,replyStatus:'resolved',resolvedBy:by,reason};
 }
}

const REASON_MAX=500;
// 줄바꿈·제어문자는 빈칸으로 바꿔 저장한다. 제어문자만 든 이유는 거절한다.
function resolveReason(value){
 const cleaned=readableReason(value);
 if(!cleaned)throw new Error('--reason "<이유>"가 필요합니다(답 대기를 닫는 이유)');
 if(cleaned.length>REASON_MAX)throw new Error(`이유는 ${REASON_MAX}자 이내로 적으세요`);
 return cleaned;
}
// resolve는 원장에 쓰는 명령이라 모르는 옵션(--dry-run 등)·여분 인자를 무시하지 않고 쓰기 전에 거절한다(검수 96404b6d-4).
const RESOLVE_FLAGS=new Set(['role','reason','help']);
function checkResolveArgs(args,flags){
 if(args.length>2)throw new Error(`inbox resolve는 우편 ID 하나만 받습니다(여분 인자: ${args.slice(2).join(' ')})`);
 const unknown=Object.keys(flags).filter(key=>!RESOLVE_FLAGS.has(key));
 if(unknown.length)throw new Error(`inbox resolve가 받지 않는 옵션: ${unknown.map(key=>'--'+key).join(', ')} (--role·--reason만 받습니다)`);
}

export function inboxCommand(args,flags,{home,by,env=process.env}){
 const [op='list',id]=args,role=flags.role||env.KADAN_ROLE||by||'사람',m=new Mailbox(home,role);
 if(flags.help)return 'kadan inbox [list|received|sent|to-reply|waiting] [--role 역할] [--all] [--view 보기] [--previous-generations] | read <우편ID> | ack <우편ID> | cancel <우편ID> | resolve <우편ID> --reason <이유>. 기본 역할은 --role, KADAN_ROLE, 현재 발신자, 사람 순서. 비서는 --role 비서로 조회합니다. 조회는 읽음 처리하지 않습니다. 같은 이름을 새 세션이 다시 쓰기 전에 온 미확인은 기본 목록에서 빠지고 --previous-generations로 따로 봅니다. ack는 읽음만, cancel은 자신이 보낸 질문의 답변 대기만 취소합니다. resolve는 받은 질문의 답 대기를 답장 없이 닫습니다(답 없이 닫힘, 읽음·답장은 기록하지 않음).';
 if(op==='list'||views.has(op))return m.list({all:flags.all===true||flags.all==='1',unread:flags.unread===true,previousGenerations:flags['previous-generations']===true,view:op==='list'?(flags.view||'received'):op});
 if(op==='read')return m.read(id);
 if(op==='ack')return m.acknowledge(id,by);
 if(op==='cancel')return m.cancel(id,by);
 if(op==='resolve'){checkResolveArgs(args,flags);return m.resolve(id,by,flags.reason);}
 throw new Error('알 수 없는 inbox 명령');
}
