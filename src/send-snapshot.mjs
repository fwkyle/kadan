// Why: 우편 한 통이 같은 원장·카드·업무 목록을 2~5번 다시 읽어 최대 14.6초가 걸렸다(2026-12-22 실측, TODO:KDN-TODO-769).
// 한 번 읽은 값을 전송 끝까지 쓰되, 안전 판정 직전마다 "그 뒤에 붙은 줄"을 확인한다(#311 F2: 준비와 전송 사이의 세대 교체).
//
// 규칙: 다시 읽은 것과 결과가 같다고 확신할 수 있을 때만 이어 쓴다.
//  원장: 새 줄이 모두 전송 길 읽기가 원래 버리는 종류(SEND_UNUSED_KINDS)일 때만 그대로 쓴다. 그러면 다시 읽어도 같은 배열이다.
//        시작·종료·인계·우편·완료·모르는 종류가 하나라도 있으면 모두 버리고 전체를 다시 읽는다.
//  카드: 카드 줄이 하나라도 붙었으면 카드 목록을 다시 읽는다.
//  업무: 바뀐 업무만 다시 읽는다(차례 반환이 방금 쓴 한 줄이 여기 해당한다).
//  DB 교체·번호 역전·새 줄 1,000개 초과·깨진 줄·확인 중 오류는 모두 전체 다시 읽기다(실패 닫힘).
// 원장이 10배면: 첫 읽기는 10배, 다시 확인하는 비용은 새 줄 수에만 비례한다.
import {CardStore} from './card-store.mjs';
import {WorkStore} from './work-store.mjs';
import {SEND_UNUSED_KINDS,readSendLedgerNarrow} from './ledger.mjs';
import {rowsAffect} from './ledger-delta.mjs';
import {databaseIdentity,eventsSince,storageSnapshot,storageVersion} from './storage.mjs';

const HISTORY=/^(cards|works)\/(.+)\/events\.jsonl$/u;

export function createSendSnapshot(home,{readEntries=()=>readSendLedgerNarrow(home)}={}){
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
   if(rowsAffect(after(entries.version),{db},{only:[...SEND_UNUSED_KINDS,...ignore]})!==false)return null;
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
   if(checked===null)pieces={};
   return checked;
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
