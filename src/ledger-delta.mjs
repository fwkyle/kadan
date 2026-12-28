// Why: 잠금 밖에서 미리 한 계산이 아직 맞는지, 그 뒤에 새로 붙은 줄만 보고 가린다
// (storage.mjs prepareOutsideLock의 affects).
// 예전에는 감시기 기록 한 줄에도 계산을 버리고 쓰기 잠금을 쥔 채 원장 전체를 다시 읽었다(2026-12-22 실측 2.0~6.7초).
//
// 규칙: "무관함이 확실한 줄"만 통과시킨다. 모르는 영역·모르는 종류·모양이 깨진 줄·대상을 알 수 없는 줄은
// 모두 영향 있음(true)이고, 여기서 던진 오류도 부르는 쪽이 전체 재계산으로 받는다(실패 닫힘).
// 빠뜨리면 옛 담당·옛 답 상태로 기록되므로 넓게 잡는다.
// 새 줄은 원장 영역만이 아니라 카드·업무·결정까지 events 전체에서 온다.
// 비용: 새 줄 수에 비례하고, 앞 줄은 영역마다 마지막 한 줄만 기본키로, 새 우편의 ID는 색인으로 하나씩 찾는다
// (원장이 10배여도 거의 그대로다).
import {ledgerStreams,validateDomainEvent,createDomainValidator,createCompletionIndex,
 mailIdExists} from './ledger-domains.mjs';

const LEDGER=Object.values(ledgerStreams);
// 담당·우편 상태·책임자 계산이 읽지 않는 시스템 사건. 자주 붙는 것만 적는다.
// 드문 종류와 새로 생길 종류는 적지 않아 재계산된다.
// watch-mail-reminder는 우편의 이전 세대 표시(previousGeneration)에만 쓰이고, 쓰기 명령은 그 값을 보지 않는다.
const UNREAD_KINDS=new Set(['watch-cycle','watch-scope','watch-ai-request','watch-ai-call','watch-ai-report',
 'watch-ai-retired','watch-ai-delivery','watch-mail-reminder','watch-mail-held',
 'alert','hierarchy-loaded','autopilot-note']);
const MAIL_STATE_KINDS=new Set(['mail-read','mail-cancel','mail-resolve']);
const UNREAD_STREAMS=/^(explain-ai\.jsonl|watch-context\/[^/]+\.jsonl|cards\/[^/]+\/[^/]+\/briefs\.jsonl)$/;
// 주소 조각의 글자는 카드·업무 저장소가 받는 것과 같다(card-store.mjs slug, work-store.mjs keyStream).
const HISTORY_STREAM=/^(cards|works)\/([\p{L}\p{N}_-]+\/([\p{L}\p{N}_-]+))\/events\.jsonl$/u;

// needs: 미리 한 계산이 무엇에 기대는지.
//  cards 카드 키 · newCards 새 카드 등록(짧은 ID가 겹치면 인계 해석이 바뀐다)
//  works 업무 키 · executions 실행 키(다른 업무에 새로 연결될 수 있다)
//  mails 우편 ID와 본문 지문(답장은 둘 다로 가리킬 수 있다) · decisions 결정 기록
//  ignore 이 계산이 읽지 않는 종류(start·stop)
//  only 원장 줄은 여기 적은 종류만 무관하다고 본다(위의 원장 규칙 대신). 전송 길처럼 읽는 종류가 많은 계산이 쓴다
// 확정 인계(handover)와 start·stop은 UNREAD_KINDS에 없으므로 ignore에 적지 않는 한 늘 영향 있음이다.
export function rowsAffect(rows,{db},needs){
 const {newCards=false,decisions=false,ignore=[],only=null}=needs;
 const [cards,works,executions,mails]=['cards','works','executions','mails']
  .map(name=>(needs[name]??[]).filter(Boolean));
 const added=new Map(LEDGER.map(stream=>[stream,[]]));
 for(const {stream,seq,payload} of rows){
  const value=JSON.parse(payload);
  if(!value||typeof value!=='object'||Array.isArray(value))return true;
  if(added.has(stream)){
   validateDomainEvent(stream,value);
   if(only?!only.includes(value.kind):ledgerRowAffects(value,mails,ignore))return true;
   added.get(stream).push({seq,value});continue;
  }
  if(UNREAD_STREAMS.test(stream))continue;
  if(stream==='decisions/events.jsonl'){if(decisions)return true;continue;}
  const [,kind,key,id]=HISTORY_STREAM.exec(stream)??[];
  if(!kind||value.key!==key||value.revision!==seq)return true;
  // 카드의 id가 주소와 다르면 짧은 주소로 적은 인계가 다른 카드를 가리키게 된다.
  if(kind==='cards'){if(value.id!==id||cards.includes(key)||newCards&&seq===1)return true;continue;}
  if(!Array.isArray(value.executions)||!Array.isArray(value.mailRefs)||works.includes(key))return true;
  // 객체가 아닌 원소는 손상이다. 무관하다고 넘기면 전체 계산과 결과가 달라진다.
  if(value.executions.some(x=>!x||typeof x!=='object'||Array.isArray(x)||executions.includes(x.key)))return true;
 }
 assertChain(db,added);
 return false;
}
function ledgerRowAffects(value,mails,ignore){
 const {kind}=value;
 if(kind==='plan'||kind==='dispatch')return false;
 // 완료 사건과 자동 결과 우편의 연결은 과거 발령까지 봐야 확인된다. 새 줄만으로 판정하지 않고 전체 검증에 맡긴다.
 if(kind==='done')return value.completionMailId!=null;
 if(kind==='send')return value.systemGenerated==='task-completion'
  ||[value.mailId,value.digest,value.replyTo].some(ref=>mails.includes(ref));
 if(MAIL_STATE_KINDS.has(kind))return typeof value.mailId!=='string'||mails.includes(value.mailId);
 return !UNREAD_KINDS.has(kind)&&!ignore.includes(kind);
}
// 새 줄의 저장 순번이 앞 줄에 빠짐없이 이어지고 발령 짝(send·dispatch)이 맞는지 전체 읽기와 같은 검증기로 본다.
// 아니면 던진다.
// 새 우편의 ID가 앞선 우편과 겹치는지도 본다. 정상 저장은 appendLedger가 막으므로 DB에 직접 넣은 손상을 잡는다.
// 새 줄에 우편이 없으면 조회하지 않는다. 새 줄끼리 겹친 것은 아래 검증기가 잡는다.
function assertChain(db,added){
 if(![...added.values()].some(list=>list.length))return;
 // 앞 줄의 마지막 순번: 영역마다 새 줄 바로 앞의 한 줄을 (stream,seq) 기본키로 찾는다.
 // rowid를 거꾸로 훑으면 원장이 아닌 줄이 길게 이어진 만큼 잠금 안에서 읽게 된다.
 const before=db.prepare(`SELECT seq,json_extract(payload,'$._ledgerOrder') AS n FROM events
  WHERE stream=? AND seq<? ORDER BY seq DESC LIMIT 1`);
 let last=0;
 for(const [stream,list] of added){
  const row=before.get(stream,list[0]?.seq??Number.MAX_SAFE_INTEGER);
  if(list.some(({seq},i)=>seq!==(row?.seq??0)+1+i))throw new Error(`도메인 원장 저장 번호 손상: ${stream}`);
  last=Math.max(last,row?.n??0);
 }
 const mails=added.get(ledgerStreams.mail);
 for(const {value} of mails)if(value.kind==='send'&&value.mailId&&mailIdExists(db,value.mailId,mails[0].seq))
  throw new Error('도메인 원장 중복 mailId');
 createDomainValidator([],{mailIds:new Set(),lastByStream:new Map(),mails:new Map(),completions:new Map(),
  lookup:createCompletionIndex(),expected:last+1})
  .add(new Map([...added].map(([stream,list])=>[stream,list.map(({value})=>value)])));
}
