// Why: 우편 한 통이 같은 원장·카드·업무 목록을 2~5번 다시 읽어 최대 14.6초가 걸렸다(2026-12-22 실측, TODO:KDN-TODO-769).
// 한 번 읽은 값을 전송 끝까지 쓰되, 안전 판정 직전마다 "그 뒤에 붙은 줄"을 확인한다(#311 F2: 준비와 전송 사이의 세대 교체).
//
// 규칙: 다시 읽은 것과 결과가 같다고 확신할 수 있을 때만 이어 쓴다.
//  원장: 새 줄이 모두 전송 길 읽기가 원래 버리는 종류(SEND_UNUSED_KINDS)일 때만 그대로 쓴다. 그러면 다시 읽어도 같은 배열이다.
//        시작·종료·인계·우편·완료·모르는 종류가 하나라도 있으면 모두 버리고 전체를 다시 읽는다.
//  카드: 카드 줄이 하나라도 붙었으면 카드 목록을 다시 읽는다.
//  업무: 바뀐 업무만 다시 읽는다(차례 반환이 방금 쓴 한 줄이 여기 해당한다).
//  DB 교체·번호 역전·새 줄 1,000개 초과·깨진 줄·확인 중 오류는 모두 전체 다시 읽기다(실패 닫힘).
//  묶음 전송(kadan solo mail): 이 묶음이 방금 쓴 줄은 행 번호(rowid)로만 건너뛴다(ownRows). 종류로 넓히지 않는다 —
//        남이 쓴 같은 종류의 줄(다른 사람의 우편)이 하나라도 끼면 지금처럼 전체를 다시 읽는다.
// 원장이 10배면: 첫 읽기는 10배, 다시 확인하는 비용은 새 줄 수에만 비례한다.
import {CardStore} from './card-store.mjs';
import {WorkStore} from './work-store.mjs';
import {SEND_UNUSED_KINDS,readSendLedgerNarrow} from './ledger.mjs';
import {rowsAffect} from './ledger-delta.mjs';
import {databaseIdentity,eventsSince,storageSnapshot,storageTransaction,storageVersion} from './storage.mjs';

const HISTORY=/^(cards|works)\/(.+)\/events\.jsonl$/u;

const kindOf=row=>{try{return JSON.parse(row.payload)?.kind;}catch{return undefined;}};

// ownRows: 묶음 전송이 자기가 쓴 줄의 행 번호를 모으는 Set(주지 않으면 예전과 똑같이 동작한다).
// transaction: 쓰기 묶음(시험이 커밋 실패를 넣어 볼 때만 바꾼다).
export function createSendSnapshot(home,{readEntries=()=>readSendLedgerNarrow(home),ownRows=null,
 transaction=storageTransaction}={}){
 const readers={entries:readEntries,cards:()=>new CardStore(home).listSummaries(),
  works:()=>new WorkStore(home).listLatest()};
 // 조각마다 자기를 읽은 시점의 마지막 사건 번호를 함께 든다. 늦게 읽은 카드·업무가 원장보다 새 값일 수 있어서다.
 let identity=null,pieces={};
 const read=name=>{
  if(!pieces[name]){
   if(!Object.keys(pieces).length)try{identity=databaseIdentity(home);}catch{identity=null;}
   pieces[name]=storageSnapshot(home,db=>({version:db?storageVersion(home):null,value:readers[name]()}));
  }
  return pieces[name].value;
 };
 const oldest=()=>{
  const versions=Object.values(pieces).map(piece=>piece.version);
  return versions.length&&versions.every(Number.isSafeInteger)?Math.min(...versions):null;
 };
 // 지금 시점까지 맞춘 번호를 돌려준다. 확신할 수 없으면 null(부르는 쪽이 모두 버린다).
 function catchUp(ignore){
  const version=oldest();
  if(version===null||!pieces.entries)return null;
  return storageSnapshot(home,db=>{
   const delta=eventsSince(home,{identity,version});
   if(!delta)return null;
   const {entries,cards,works}=pieces,after=from=>delta.rows.filter(row=>row.rowid>from);
   const fresh=after(entries.version),allowed=[...SEND_UNUSED_KINDS,...ignore];
   // 내가 쓴 줄(행 번호가 ownRows에 있는 줄)의 종류만 이번 확인에 한해 무관하다고 본다. 같은 종류를 남이 썼으면 전체 다시 읽기다.
   // 줄 이음·순번 검증(rowsAffect)은 내 줄을 빼지 않고 전부 넘겨 그대로 받는다.
   // 건너뛰는 내 줄은 우편(send)뿐이다. 내 번호에 다른 종류(시작·종료 등)가 앉아 있으면 내 줄이 아니라고 보고 전체를 다시 읽는다.
   const mine=ownRows?.size?fresh.filter(row=>ownRows.has(row.rowid)):[];
   if(mine.length){
    if(mine.some(row=>kindOf(row)!=='send'))return null;
    if(fresh.some(row=>!ownRows.has(row.rowid)&&kindOf(row)==='send'))return null;
    if(!allowed.includes('send'))allowed.push('send');
   }
   if(rowsAffect(fresh,{db},{only:allowed})!==false)return null;
   const changed=(kind,from)=>new Set(after(from).map(row=>HISTORY.exec(row.stream))
    .filter(match=>match?.[1]===kind).map(match=>match[2]));
   if(cards){
    if(changed('cards',cards.version).size)delete pieces.cards;
    else cards.version=delta.now;
   }
   if(works){
    const keys=changed('works',works.version),known=keys.size?new Set(works.value.map(work=>work.key)):null;
    if(!known)works.version=delta.now;
    else if([...keys].some(key=>!known.has(key)))delete pieces.works;
    else{
     const latest=key=>{const {history,...work}=new WorkStore(home).get(key);return work;};
     pieces.works={version:delta.now,value:works.value.map(w=>keys.has(w.key)?latest(w.key):w)};
    }
   }
   // 이번 용도에만 무관하다고 본 줄(ignore)이 있으면 원장 시점은 올리지 않는다. 다음 확인이 그 줄을 다시 본다.
   if(!ignore.length)entries.version=delta.now;
   return delta.now;
  });
 }
 const snapshot={
  get entries(){return read('entries');},
  get cards(){return read('cards');},
  get works(){return read('works');},
  // 안전 판정 직전에 부른다. ignore: 이 계산이 읽지 않는 종류(부르는 쪽이 근거를 적는다).
  refresh({ignore=[]}={}){
   let checked=null;
   try{checked=catchUp(ignore);}catch{checked=null;}
   // 모두 버릴 때는 내 줄 번호도 버린다. 다시 읽는 값이 내 줄을 이미 담고, DB가 바뀌었다면 같은 번호가 남의 줄일 수 있다.
   if(checked===null){pieces={};ownRows?.clear();}
   return checked;
  },
  // 묶음 전송의 쓰기를 감싼다: 쓰기 잠금 안에서 앞뒤 마지막 행 번호를 재, 그 사이 번호(이 쓰기가 만든 줄)를 ownRows에 적는다.
  // 잠금 안이라 그 사이에 남의 줄이 낄 수 없다. 번호를 잴 수 없으면 적지 않는다(다음 확인이 전체를 다시 읽는다).
  // 번호는 이 묶음 쓰기가 끝난(커밋된) 뒤에만 적는다. 되돌려진 쓰기의 번호는 남이 다시 쓸 수 있다.
  own(write){
   if(!ownRows)return write();
   let from=null,to=null;
   const out=transaction(home,()=>{
    from=storageVersion(home);
    const result=write();
    to=storageVersion(home);
    return result;
   });
   if(Number.isSafeInteger(from)&&Number.isSafeInteger(to))for(let id=from+1;id<=to;id++)ownRows.add(id);
   return out;
  },
  // prepareOutsideLock에 넘길 준비값: 지금까지 맞춘 뒤 계산하고, 그 계산이 기대는 가장 이른 시점을 붙인다.
  // 계산이 실패하거나 시점을 모르면 null이고, 그때는 부르는 쪽이 예전처럼 스스로 읽는다.
  initial(compute,options){
   const checked=snapshot.refresh(options);
   try{
    const value=compute(),version=checked??oldest();
    return identity&&version!==null?{identity,version,value}:null;
   }catch{return null;}
  },
 };
 return snapshot;
}
