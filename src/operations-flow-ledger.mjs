// Why: `kadan work list`·`work show`가 업무 몇 건의 후속 상태를 보려고 원장 22만 줄을 모두 객체로 만들었다
// (2026-12-22 실측 2.9~10.2초, TODO:KDN-TODO-769). 판정이 실제로 쓰는 줄만 원본에서 읽는다.
// 조회 캐시(ledger-view-v2)는 열지 않는다: 단발 명령이 여는 것만으로 캐시 쓰기 잠금을 0.3초 쥔다.
import {ledgerStreams,validateDomainEvent} from './ledger-domains.mjs';
import {readStream,storageSnapshot} from './storage.mjs';

const LINKED=new Set(['send','done','watch-ai-call']);
export const corruptLedger='원장 손상: 관련 기록을 확인할 수 없습니다.';
const broken=()=>Object.assign(new Error(corruptLedger),{status:503});
const FIELD=name=>`json_extract(payload,'$.${name}')`;
const TYPE=name=>`coalesce(json_type(payload,'$.${name}'),'')`;
// pick: 1=손상, 0=쓰는 줄, NULL=무관. JSON이 깨진 줄에 json_extract를 부르지 않도록 json_valid를 맨 앞에 둔다.
const PICK=`SELECT stream,pick,CASE WHEN pick=0 THEN payload END AS payload FROM (
 SELECT stream,payload,CASE
  WHEN NOT json_valid(payload) THEN 1
  WHEN ${TYPE('kind')}<>'text' OR ${FIELD('kind')}='' THEN 1
  WHEN coalesce(${FIELD('broken')},0) NOT IN (0,'') THEN 1
  WHEN ${TYPE('_ledgerOrder')}<>'integer' OR ${FIELD('_ledgerOrder')}<1 THEN 1
  WHEN ${FIELD('kind')}='handover' THEN 0
  WHEN ${FIELD('kind')} IN ('send','done','watch-ai-call')
   AND (${FIELD('executionKey')} IN (SELECT value FROM json_each(?1))
    OR ${FIELD('taskId')} IN (SELECT value FROM json_each(?1))) THEN 0
  END AS pick
 FROM events WHERE stream IN (${Object.values(ledgerStreams).map(stream=>`'${stream}'`).join(',')})
) WHERE pick IS NOT NULL`;

// 업무들의 실행 주소(정식 주소와 그 카드의 짧은 ID)에 연결된 send·done·watch-ai-call과 인계 전부를
// stateRows(operations-flow.mjs)와 같은 seq·ledgerRef·순서로 돌려준다. 어느 업무의 줄인지는 부르는 쪽이 지금처럼 다시 가린다.
// 과거 원문(ledger.jsonl)은 더 늘지 않는 작은 영역이라 통째로 읽는다. 줄 번호가 새 영역의 seq 기준이 된다.
// 확인하는 손상: 깨진 JSON, 종류 없음, broken 표시, 저장 순번이 없는 줄(무관한 줄도 본다), 고른 줄의 영역·우편 ID·발령 표시.
// 확인하지 않는 것: 순번 빠짐·중복, 발령 짝(send/dispatch), 우편 ID 중복, 완료 우편 연결. 원장 전체를 풀어야 알 수 있다.
//  이 읽기로는 아무것도 쓰지 않고, 우편·카드 쓰기 명령과 감시기는 여전히 전체를 검증한다.
// 원장이 10배면: JS로 오는 줄은 업무에 연결된 양에만 비례한다. SQL이 훑는 시간은 원장에 비례한다(종류 색인은 PR 2 몫).
export function readLinkedLedgerRows(home,works,cards){
 const keys=new Set(works.flatMap(work=>work.executions.map(link=>link.key)));
 const addresses=new Set([...keys,...cards.filter(card=>keys.has(card.key)).map(card=>card.id)]);
 const wanted=entry=>entry.kind==='handover'
  ||LINKED.has(entry.kind)&&(addresses.has(entry.executionKey)||addresses.has(entry.taskId));
 return storageSnapshot(home,db=>{
  if(!db)return [];
  const past=readStream(home,'ledger.jsonl',{optional:true}),ordered=[];
  if(past.some(entry=>!entry||entry.broken||!entry.kind))throw broken();
  for(const {stream,pick,payload} of db.prepare(PICK).iterate(JSON.stringify([...addresses]))){
   if(pick===1)throw broken();
   const entry=JSON.parse(payload);validateDomainEvent(stream,entry);ordered.push(entry);
  }
  ordered.sort((a,b)=>a._ledgerOrder-b._ledgerOrder);
  return [...past.map((entry,i)=>({...entry,seq:i+1,ledgerRef:`ledger:legacy:${i+1}`})).filter(wanted),
   ...ordered.map(entry=>({...entry,seq:past.length+entry._ledgerOrder,ledgerRef:`ledger:new:${entry._ledgerOrder}`}))];
 });
}
