import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {CardStore} from '../src/card-store.mjs';
import {appendLedger,readLedger} from '../src/ledger.mjs';
import {readLedgerState} from '../src/ledger-domains.mjs';
import {createDatabase,storageSnapshot,writeStorageMarker} from '../src/storage.mjs';
import {createWallSnapshotLoader,loadWallSnapshot} from '../src/commands/tree-wall.mjs';
import {wallCache} from '../src/wall-snapshot-cache.mjs';
import {dashboardData} from '../src/dashboard-api.mjs';
import {createWallServer} from '../src/wall.mjs';
import {incrementalCounts,incrementalInfo,resetIncremental} from '../src/ledger-incremental.mjs';

// Why: 대시보드가 원장 배열을 들지 않고 상태표 사실만 읽어도 화면 재료는 전체 읽기와 바이트까지 같아야 한다. 합성 원장만 쓴다.
process.env.KADAN_SOCKET=process.env.KADAN_LITE_SOCKET='kadan-test-none-'+process.pid;
const sqliteHome=()=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'kadan-dash-incremental-'));
 createDatabase(home);writeStorageMarker(home,'sqlite');process.env.KADAN_HOME=home;wallCache.clear();resetIncremental();return home;
};
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
// 수집 시각처럼 매번 달라지는 값은 뺀다. status는 옛 코드끼리도 달라서 비교하지 않는다(설계 7-4).
const same=value=>JSON.stringify(value,(key,v)=>/^(at|now|generatedAt|collectedAt|checkedAt|ageMs)$/.test(key)?undefined:v);
const ROUTES=['workspace','kanban','summary','mail','ledger'];
const respond=snapshot=>Object.fromEntries(ROUTES.map(route=>{
 try{return [route,same(dashboardData(snapshot,new URL('http://x/api/dashboard/'+route)))];}
 catch(error){return [route,'오류:'+error.message];}
}));
const batches=[
 key=>appendLedger({kind:'send',role:'worker',by:'lead',taskId:key,executionKey:'r/'+key,mailId:'m-'+key}),
 key=>appendLedger({kind:'done',role:'worker',taskId:key,executionKey:'r/'+key,result:'ok'}),
 key=>appendLedger({kind:'start',role:'worker-'+key,session:'kadan-worker-'+key,panePid:1}),
 key=>appendLedger({kind:'note',t:new Date().toISOString(),role:'x',text:'메모 '+key}),
];

// PR 1b-2(KDN-TODO-738)부터 화면 수집은 조회 캐시 상태표의 사실만 읽는다. 원장 배열과 원장 증분 판독기는 올리지 않는다.
const noIncremental=home=>{
 assert.ok(Object.values(incrementalCounts()).every(count=>count===0),JSON.stringify(incrementalCounts()));
 assert.equal(incrementalInfo(home),null,'원장 증분 판독기가 올라가지 않음');
};
// 상태표를 쓰지 못할 때의 폴백 수집(준비 단계 없이 읽기): 원장을 한 번 읽어 배열을 든다.
const fallback=(home,options={})=>{
 const loader=createWallSnapshotLoader(null,options);
 return loader.build(storageSnapshot(home,()=>loader.read()));
};

test('(a) 화면 수집은 원장 배열을 들지 않는다: 묶음을 덧붙일 때마다 줄 수와 옛 HTML용 사본이 전체 읽기와 같다',()=>{
 const home=sqliteHome();
 new CardStore(home).create({repo:'r',id:'a',repoPath:home,body:'# a'});
 for(let round=0;round<4;round++){
  for(const [i,batch] of batches.entries()){
   batch('k'+round+i);
   const snapshot=loadWallSnapshot(),all=readLedger(home);
   assert.ok(snapshot.ledger,`상태표 사실 ${round}/${i}`);
   assert.equal(snapshot.entries,undefined,`원장 배열 없음 ${round}/${i}`);
   assert.equal(snapshot.ledgerState,null);
   assert.equal(snapshot.ledgerLines,all.length,`줄 수 ${round}/${i}`);
   const page=snapshot.withEntries();
   assert.equal(digest(page.entries),digest(all),`옛 HTML용 사본 ${round}/${i}`);
   assert.equal(page.ledgerLines,all.length);
  }
 }
 noIncremental(home);
});

test('폴백 수집의 ledgerState는 readLedgerState와 같은 모양이다 (operations-flow eventReader가 읽는 필드)',()=>{
 const home=sqliteHome();
 batches[0]('shape');
 const snapshot=fallback(home),state=snapshot.ledgerState,full=readLedgerState(home);
 assert.equal(digest(snapshot.entries),digest(readLedger(home)));
 assert.deepEqual(Object.keys(state).sort(),Object.keys(full).sort());
 assert.ok(Array.isArray(state.legacy)&&Array.isArray(state.ordered)&&state.streams instanceof Map);
 assert.ok(state.ordered.every(entry=>Number.isInteger(entry._ledgerOrder)));
 noIncremental(home);
});

test('같은 버전의 사실 입력은 재사용하고 폴백 배열은 요청마다 새로 읽는다',()=>{
 const home=sqliteHome();
 batches[0]('id');
 // 상태표 사실: 사건이 없으면 슬림 입력·감시 입력이 같은 배열이다(그 배열을 열쇠로 쓰는 계산 기억이 유지된다).
 const facts=loadWallSnapshot(),again=loadWallSnapshot();
 assert.equal(again.ledger.slimEntries,facts.ledger.slimEntries);
 assert.equal(again.ledger.watchEntries,facts.ledger.watchEntries);
 // 폴백: 같은 버전에서도 원문을 보관하지 않는다.
 const first=fallback(home),length=first.entries.length,ordered=first.ledgerState.ordered.length;
 const repeated=fallback(home);
 assert.notEqual(repeated.entries,first.entries);
 assert.deepEqual(repeated.entries,first.entries);
 batches[3]('id2');
 const second=fallback(home);
 assert.notEqual(second.entries,first.entries);
 assert.equal(first.entries.length,length);assert.equal(second.entries.length,length+1);
 assert.equal(first.ledgerState.ordered.length,ordered);
 assert.notEqual(second.ledgerState.ordered,first.ledgerState.ordered);
 const next=loadWallSnapshot();
 assert.equal(next.ledgerLines,length+1);
 assert.notEqual(next.ledger.slimEntries,facts.ledger.slimEntries,'역할 활동이 바뀌면 새 슬림 입력');
 appendLedger({kind:'watch-cycle',t:new Date().toISOString(),pid:1,timing:{totalMs:1}});
 const cycled=loadWallSnapshot();
 assert.equal(cycled.ledgerLines,length+2);
 assert.equal(cycled.ledger.slimEntries,next.ledger.slimEntries,'감시 주기는 슬림 입력을 바꾸지 않는다');
 assert.notEqual(cycled.ledger.watchEntries,next.ledger.watchEntries,'감시 입력은 새 배열');
 noIncremental(home);
});

test('(b) 화면 응답 같음: 원장 배열로 만든 스냅샷과 상태표 사실 스냅샷의 works·kanban 등 응답이 바이트까지 같다',()=>{
 const home=sqliteHome(),store=new CardStore(home);
 for(const id of ['a','b','c'])store.create({repo:'r',id,repoPath:home,body:'# '+id});
 store.update('r/b',{status:'hold',resolutionOwner:'감독',nextAction:'검토'},{revision:1,note:'보류'});
 for(let round=0;round<3;round++)for(const [i,batch] of batches.entries())batch('b'+round+i);
 appendLedger({kind:'plan',t:new Date().toISOString(),board:'판',taskId:'r/a',title:'a'});
 const fresh=loadWallSnapshot(null,{listOnly:true}),old=fallback(home,{listOnly:true});
 fresh.home=old.home=home;
 assert.ok(fresh.ledger&&fresh.entries===undefined&&Array.isArray(old.entries)&&!old.ledger);
 const [now,before]=[respond(fresh),respond(old)];
 assert.deepEqual(now,before);
 assert.ok(ROUTES.every(route=>!now[route].startsWith('오류:')),JSON.stringify(now).slice(0,300));
 noIncremental(home);
});

// PR 1a(KDN-TODO-738)부터 /roles/restart는 조회 캐시 상태표(dash_*)를 읽어 원장 증분 판독기를 올리지 않는다.
test('요청 경로(center-wall) /roles/restart: 새로 덧붙은 start 사건을 바로 보고, 원장 증분 판독기를 올리지 않는다',async()=>{
 const home=sqliteHome();
 appendLedger({kind:'start',floor:'tmux',role:'w',session:'kadan-w',panePid:'100',cwd:home,cmd:'codex --model m',by:'test'});
 let calls=0;
 const server=createWallServer(()=>({center:null,entries:[],tree:[],ledgerLines:0,collectedAt:new Date()}),
  {home,cacheSec:0,restart:()=>{calls++;return Promise.resolve({output:'x'});}});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const base=`http://127.0.0.1:${server.address().port}`;
 const post=token=>fetch(base+'/roles/restart',{method:'POST',redirect:'manual',
  headers:{'content-type':'application/x-www-form-urlencoded',accept:'application/json',origin:base},
  body:new URLSearchParams({token,role:'w',reason:'r',expectPid:'100'})});
 try{
  const token=(await(await fetch(base)).text()).match(/name="token" value="([a-f0-9]+)"/)[1];
  assert.notEqual((await post(token)).status,409,'최근 start가 w이면 통과');assert.equal(calls,1);
  // 같은 세션의 더 새로운 start가 다른 역할 이름으로 덧붙으면 거절해야 한다. 옛 상태를 보면 여기서 갈린다.
  appendLedger({kind:'start',floor:'tmux',role:'w2',session:'kadan-w',panePid:'101',cwd:home,cmd:'codex',by:'test'});
  assert.equal((await post(token)).status,409,'새로 덧붙은 start를 본다');assert.equal(calls,1);
  assert.equal(incrementalCounts().full,0,'원장 전체 증분 적재 없음');
  assert.equal(incrementalCounts().incremental,0,'원장 꼬리 증분 읽기 없음');
  assert.equal(incrementalInfo(home),null,'원장 증분 판독기가 올라가지 않음');
 }finally{server.close();}
});
