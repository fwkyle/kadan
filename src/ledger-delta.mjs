// Why: 잠금 밖에서 미리 한 계산이 아직 맞는지, 그 뒤에 새로 붙은 줄만 보고 가린다
// (storage.mjs prepareOutsideLock의 affects).
// 예전에는 감시기 기록 한 줄에도 계산을 버리고 쓰기 잠금을 쥔 채 원장 전체를 다시 읽었다(2026-12-22 실측 2.0~6.7초).
//
// 규칙: "무관함이 확실한 줄"만 통과시킨다. 모르는 영역·모르는 종류·모양이 깨진 줄·대상을 알 수 없는 줄은
// 모두 영향 있음(true)이고, 여기서 던진 오류도 부르는 쪽이 전체 재계산으로 받는다(실패 닫힘).
// 빠뜨리면 옛 담당·옛 답 상태로 기록되므로 넓게 잡는다.
// 새 줄은 원장 영역만이 아니라 카드·업무·결정까지 events 전체에서 온다.
// 비용: 새 줄 수에만 비례한다. 원장이 10배여도 무관한 줄만 붙었으면 그대로다.
import {ledgerStreams,validateDomainEvent,createDomainValidator,createCompletionIndex} from './ledger-domains.mjs';

const LEDGER=Object.values(ledgerStreams);
// 담당·우편 상태·책임자 계산이 읽지 않는 시스템 사건. 자주 붙는 것만 적는다.
// 드문 종류와 새로 생길 종류는 적지 않아 재계산된다.
// watch-mail-reminder는 우편의 이전 세대 표시(previousGeneration)에만 쓰이고, 쓰기 명령은 그 값을 보지 않는다.
const UNREAD_KINDS=new Set(['watch-cycle','watch-scope','watch-ai-request','watch-ai-call','watch-ai-report',
 'watch-ai-retired','watch-ai-delivery','watch-mail-reminder','watch-mail-held',
 'alert','hierarchy-loaded','autopilot-note']);
const MAIL_STATE_KINDS=new Set(['mail-read','mail-cancel','mail-resolve']);
const UNREAD_STREAMS=/^(explain-ai\.jsonl|watch-context\/[^/]+\.jsonl|cards\/[^/]+\/[^/]+\/briefs\.jsonl)$/;
const HISTORY_STREAM=/^(cards|works)\/([^/]+\/[^/]+)\/events\.jsonl$/;

// needs: 미리 한 계산이 무엇에 기대는지.
//  cards 카드 키 · newCards 새 카드 등록(짧은 ID가 겹치면 인계 해석이 바뀐다)
//  works 업무 키 · executions 실행 키(다른 업무에 새로 연결될 수 있다)
//  mails 우편 ID와 본문 지문(답장은 둘 다로 가리킬 수 있다) · decisions 결정 기록
//  ignore 이 계산이 읽지 않는 종류(start·stop)
// 확정 인계(handover)와 start·stop은 UNREAD_KINDS에 없으므로 ignore에 적지 않는 한 늘 영향 있음이다.
export function rowsAffect(rows,{db,version},needs){
 const {newCards=false,decisions=false,ignore=[]}=needs;
 const [cards,works,executions,mails]=['cards','works','executions','mails']
  .map(name=>(needs[name]??[]).filter(Boolean));
 const added=new Map(LEDGER.map(stream=>[stream,[]]));
 for(const {stream,seq,payload} of rows){
  const value=JSON.parse(payload);
  if(!value||typeof value!=='object'||Array.isArray(value))return true;
  if(added.has(stream)){
   validateDomainEvent(stream,value);
   if(ledgerRowAffects(value,mails,ignore))return true;
   added.get(stream).push(value);continue;
  }
  if(UNREAD_STREAMS.test(stream))continue;
  if(stream==='decisions/events.jsonl'){if(decisions)return true;continue;}
  const [,kind,key]=HISTORY_STREAM.exec(stream)??[];
  if(!kind||value.key!==key||value.revision!==seq)return true;
  if(kind==='cards'){if(cards.includes(key)||newCards&&seq===1)return true;continue;}
  if(!Array.isArray(value.executions)||works.includes(key))return true;
  if(value.executions.some(x=>executions.includes(x?.key)))return true;
 }
 assertChain(db,version,added);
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
// 앞선 줄 전체와 맞대야 하는 우편 ID 중복은 보지 않는다(저장할 때 appendLedger가 막는다).
function assertChain(db,version,added){
 if(![...added.values()].some(list=>list.length))return;
 const last=db.prepare(`SELECT json_extract(payload,'$._ledgerOrder') AS n FROM events NOT INDEXED
  WHERE rowid<=? AND stream IN (${LEDGER.map(()=>'?').join(',')}) ORDER BY rowid DESC LIMIT 1`).get(version,...LEDGER);
 createDomainValidator([],{mailIds:new Set(),lastByStream:new Map(),mails:new Map(),completions:new Map(),
  lookup:createCompletionIndex(),expected:(last?.n??0)+1}).add(added);
}
