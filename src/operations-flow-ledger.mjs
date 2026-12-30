// Why: `kadan work list`·`work show`가 업무 몇 건의 후속 상태를 보려고 원장 22만 줄을 모두 객체로 만들었다
// (2026-12-22 실측 2.9~10.2초, TODO:KDN-TODO-769). 판정이 쓰는 줄만 본문을 받고, 나머지는 SQL이 꺼낸 몇 칸으로 검사만 한다.
// 조회 캐시(ledger-view-v3)는 열지 않는다: 단발 명령이 여는 것만으로 캐시 쓰기 잠금을 0.3초 쥔다.
import {readLinkedLedger} from './ledger.mjs';

const LINKED=new Set(['send','done','watch-ai-call']);
export const corruptLedger='원장 손상: 관련 기록을 확인할 수 없습니다.';
const broken=cause=>Object.assign(new Error(corruptLedger,{cause}),{status:503});
// 저장소 자체의 실패(잠김 등)는 손상이 아니므로 그대로 던진다. 부르는 쪽은 둘 다 '모름'으로 닫는다.
const storageFailure=error=>error?.code==='ERR_SQLITE_ERROR'&&!/malformed JSON/.test(error.message);

// 업무들의 실행 주소(정식 주소와 그 카드의 짧은 ID)에 연결된 send·done·watch-ai-call과 인계 전부를
// stateRows(operations-flow.mjs)와 같은 seq·ledgerRef·순서로 돌려준다. 어느 업무의 줄인지는 부르는 쪽이 지금처럼 다시 가린다.
// 과거 원문(ledger.jsonl)은 더 늘지 않는 작은 영역이라 통째로 읽는다. 줄 번호가 새 영역의 seq 기준이 된다.
// 손상 검사는 전체 읽기(readLedgerState)와 같다: 무관한 줄까지 종류·영역·순번·우편 ID·발령 짝·완료 우편 연결을 본다.
//  남는 차이는 한 줄에 같은 칸이 두 번 적힌 JSON뿐이다(좁은 읽기 공통, ledger.mjs의 '일부러 남긴 차이').
// 원장이 10배면: 돌려주는 줄은 업무에 연결된 양과 인계 수에만 비례한다. SQL이 훑는 시간과, 검사용으로 쥐는
//  우편 ID·순번·작업 줄의 짧은 칸은 원장에 비례한다(그래도 전체를 객체로 만드는 것보다 훨씬 작다).
//  검사용 본문 읽기도 원장에 비례한다: 무관한 업무의 자동 완료 우편(systemGenerated)과 null 글자가 든 발령 짝은
//  본문까지 읽어 대조한 뒤 돌려주지 않는다(ledger.mjs readLinkedLedger·readNarrow).
export function readLinkedLedgerRows(home,works,cards,readLinked=readLinkedLedger){
 const keys=new Set(works.flatMap(work=>work.executions.map(link=>link.key)));
 const addresses=new Set([...keys,...cards.filter(card=>keys.has(card.key)).map(card=>card.id)]);
 const wanted=entry=>entry.kind==='handover'
  ||LINKED.has(entry.kind)&&(addresses.has(entry.executionKey)||addresses.has(entry.taskId));
 let read;
 try{read=readLinked(home,wanted);}catch(error){throw storageFailure(error)?error:broken(error);}
 const {legacy,kept}=read;
 if(legacy.some(entry=>!entry||entry.broken||!entry.kind))throw broken();
 return [...legacy.map((entry,i)=>({...entry,seq:i+1,ledgerRef:`ledger:legacy:${i+1}`})).filter(wanted),
  ...kept.map(({order,entry})=>
   ({...entry,_ledgerOrder:order,seq:legacy.length+order,ledgerRef:`ledger:new:${order}`}))];
}
