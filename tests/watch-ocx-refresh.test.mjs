// codex 한도 경보가 처음 생길 때 감시기가 ocx 사용량을 새로 받고 결과를 경보에 붙인다(가짜 ocx 명령만 쓴다, 실제 ocx는 부르지 않는다).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {runWatch} from '../src/watch-runner.mjs';
import {taskIdentity} from '../src/task-identity.mjs';
import {createOcxRefresher, ocxAlertLine, parseUsage} from '../src/ocx-refresh.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {watchLedgerQueryStats} from '../src/watch-ledger-query.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';

const epoch=Date.parse('2026-10-18T00:00:00Z');
const stamp=m=>new Date(epoch+m*60_000).toISOString();
// 2026-10-18 실제 화면(codex 0.163, 14시간 멈춤)의 꼬리. Reconnecting이 남아 있어 terminal429는 null이다.
// #187(끊김 낱말을 훑는 범위 12줄)이 합쳐진 뒤에는 이 화면에서도 한도 경보가 난다. 아래 시험은 이 실제 화면을 쓴다.
const realScreen=`
• Reconnecting... 1/5 (14h 04m 30s • esc to interrupt)
  └ Exceeded retry limit, last status: 429 Too Many Requests
  └ Tip: Use /skills to list available skills or ask Codex to use one.


› Ask Codex to do anything

  GPT-6.1-Sol high · ~/Dev/kadan · main · Context 0% used · weekly 97% left
  ? for shortcuts`;
const limitScreen=n=>`• Reconnecting... ${n}/5\n  └ Exceeded retry limit, last status: 429 Too Many Requests\n\n› Ask Codex to do anything`;
const SECRET='sk-proj-AbCdEf0123456789AbCdEf0123456789';

function fakeOcx(body){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'kadan-ocx-'));
 const log=path.join(dir,'calls.log'),bin=path.join(dir,'ocx');
 fs.writeFileSync(bin,`#!/bin/sh\necho "$@" >> '${log}'\n${body}\n`,{mode:0o755});
 return {bin,calls:()=>fs.existsSync(log)?fs.readFileSync(log,'utf8').trim().split('\n').filter(Boolean):[]};
}
const okOcx=()=>fakeOcx(`echo "5h window: 12%"\necho "weekly: 3% token ${SECRET}"\necho "${SECRET}" >&2`);

// roles: [{role, harness, screenAt(minute)}]
async function run({roles,ocxBin,stopAt=6,seed=[],lookup=null}){
 const prev=process.env.KADAN_OCX_BIN;
 if(ocxBin===undefined)delete process.env.KADAN_OCX_BIN;else process.env.KADAN_OCX_BIN=ocxBin;
 try{
  const parents=new Map([...roles.map(r=>[r.role,'p-감독']),['p-감독','@user']]);
  const starts=[...roles.map((r,i)=>({kind:'start',role:r.role,session:'kadan-'+r.role,harness:r.harness,...(r.harness==='codex'?{model:'gpt-6.1-sol'}:{}),...(r.start??{}),panePid:i+1,t:stamp(0)})),
   {kind:'start',role:'p-감독',session:'kadan-p-감독',panePid:99,t:stamp(0)}];
  const cards=roles.map((r,i)=>({id:'t'+i,key:'repo/t'+i,role:r.role,board:'p',status:'assigned',activity:'running',workType:'execution'}));
  const records=[],sent=[],prints=[],resumes=[];let minute=0;const controller=new AbortController();
  const entries=[...seed,...starts,...roles.map((r,i)=>({kind:'send',role:r.role,taskId:'t'+i,t:stamp(0)}))];
  await runWatch({signal:controller.signal,intervalMs:60_000,stallN:2,stallAfterMs:300_000,parents,routes:new Map(),superRole:'p-감독',
   now:()=>epoch+minute*60_000,
   floor:{list:()=>starts.map(s=>({session:s.session,pid:s.panePid})),
    read:s=>roles.find(r=>'kadan-'+r.role===s)?.screenAt(minute)??'감독 화면',alive:()=>true},
   ...(lookup?{projectEntries:(list,cards)=>lookup(taskIdentity(cards).project([...list]),minute)}:{}),
   readEntries:()=>entries,resume429:(role,msg)=>resumes.push([minute,role]),readCards:()=>cards,readWorks:()=>[],
   sendAlert:(role,msg)=>sent.push([minute,role,msg]),record:e=>{records.push(e);entries.push({...e,t:stamp(minute)});},
   print:l=>prints.push(l),notifyLog:null,spawn:()=>({status:0,stdout:''}),
   sleep:async()=>{if(++minute>=stopAt)controller.abort();}});
  return {records,sent,prints,resumes};
 }finally{if(prev===undefined)delete process.env.KADAN_OCX_BIN;else process.env.KADAN_OCX_BIN=prev;}
}
const working=m=>'Working... 출력 '+m;
const limitFrom=(at,screen)=>m=>m>=at?screen:working(m);
const limitMsgs=sent=>sent.filter(([,,m])=>/한도/.test(m)&&!/해소/.test(m));
const everything=r=>JSON.stringify([r.records,r.sent,r.prints]);

test('codex 세션의 첫 한도: 호출 1번, 원장 1줄, 경보에 결과 줄과 감독 할 일',async()=>{
 const ocx=okOcx();
 const r=await run({ocxBin:ocx.bin,roles:[{role:'p-작업자',harness:'codex',screenAt:limitFrom(2,realScreen)}]});
 assert.deepEqual(ocx.calls(),['account refresh openai']);
 const lines=r.records.filter(e=>e.kind==='ocx-refresh');
 assert.equal(lines.length,1);
 assert.deepEqual({by:lines[0].by,provider:lines[0].provider,outcome:lines[0].outcome,exitCode:lines[0].exitCode,usage:lines[0].usage,trigger:lines[0].trigger},
  {by:'watch',provider:'openai',outcome:'ok',exitCode:0,usage:{fiveHour:12,weekly:3},trigger:{role:'p-작업자',session:'kadan-p-작업자'}});
 const msgs=limitMsgs(r.sent);
 assert.equal(msgs.length,1);
 assert.match(msgs[0][2],/사용량 새로 받음: 5시간 12% 주간 3% — 가짜 한도였을 가능성, 이 창은 esc 뒤 재개 필요\(자동 재개 안 함\)/);
});

test('ocx 원래 출력(토큰처럼 생긴 글자)은 원장·경보·감시 출력 어디에도 남지 않는다',async()=>{
 const ocx=okOcx();
 const r=await run({ocxBin:ocx.bin,roles:[{role:'p-작업자',harness:'codex',screenAt:limitFrom(2,limitScreen(1))}]});
 assert.equal(ocx.calls().length,1);
 assert.ok(!everything(r).includes(SECRET));
 assert.ok(!/sk-proj|token/i.test(JSON.stringify(r.records.filter(e=>e.kind==='ocx-refresh'))));
});

test('30분 안에 다른 역할의 두 번째 한도: 호출 0번, 원장 0줄, 마지막 결과를 경보에 다시 붙인다. 30분이 지나면 다시 부른다',async()=>{
 const ocx=okOcx();
 const r=await run({ocxBin:ocx.bin,stopAt:40,roles:[
  {role:'p-작업자',harness:'codex',screenAt:m=>m>=2&&m<10?limitScreen(1):working(m)},
  {role:'p-작업자2',harness:'codex',screenAt:m=>m>=5&&m<10?limitScreen(2):m>=36?limitScreen(3):working(m)}]});
 const refreshAt=r.records.filter(e=>e.kind==='ocx-refresh').map(e=>(e.at-epoch)/60_000);
 assert.equal(refreshAt.length,2,'처음 1번과 30분 뒤 1번: '+refreshAt);
 assert.ok(refreshAt[1]-refreshAt[0]>=30);
 assert.equal(ocx.calls().length,2);
 const msgs=limitMsgs(r.sent);
 assert.equal(msgs.length,3);
 assert.match(msgs[1][2],/ocx 사용량은 \d+분 전 새로 받음: 5시간 12% 주간 3%/);
});

test('claude 세션의 한도에는 부르지 않는다',async()=>{
 const ocx=okOcx();
 const r=await run({ocxBin:ocx.bin,roles:[{role:'p-작업자',harness:'claude',screenAt:limitFrom(2,limitScreen(1))}]});
 assert.equal(ocx.calls().length,0);
 assert.equal(r.records.filter(e=>e.kind==='ocx-refresh').length,0);
 assert.equal(limitMsgs(r.sent).length,1);
 assert.ok(!/ocx/.test(limitMsgs(r.sent)[0][2]));
});

for(const [name,ocxFor,outcome,exitCode,text] of [
 ['종료 코드 1',()=>fakeOcx('exit 1').bin,'failed',1,/ocx 새로고침 실패\(종료 코드 1\)/],
 ['실행 파일 없음',()=>'/nonexistent/ocx-for-test','missing',null,/ocx 없음/],
 ['숫자 없는 성공',()=>fakeOcx('echo done').bin,'ok',0,/사용량 새로 받음\(숫자 미확인\) — 창 확인/],
 ['새로 받아도 높음',()=>fakeOcx('echo "weekly: 98%"').bin,'ok',0,/새로 받아도 한도\(주간 98%\) — 대체 실행기 고려/],
]){
 test(`ocx ${name}: 기록되고 경보는 그대로 전달된다`,async()=>{
  const r=await run({ocxBin:ocxFor(),roles:[{role:'p-작업자',harness:'codex',screenAt:limitFrom(2,limitScreen(1))}]});
  const lines=r.records.filter(e=>e.kind==='ocx-refresh');
  assert.equal(lines.length,1);
  assert.equal(lines[0].outcome,outcome);
  assert.equal(lines[0].exitCode,exitCode);
  const msgs=limitMsgs(r.sent);
  assert.equal(msgs.length,1);
  assert.match(msgs[0][2],text);
  assert.match(msgs[0][2],/한도 kadan-p-작업자 \(└ Exceeded/,'기존 본문 앞부분은 그대로');
 });
}

test('ocx 시간 초과는 timeout으로 기록하고 끊는다',()=>{
 const ocx=fakeOcx('sleep 30');
 const records=[];
 const refresh=createOcxRefresher({record:e=>records.push(e),env:{KADAN_OCX_BIN:ocx.bin},timeoutMs:3000});
 const result=refresh({entries:[],now:epoch,trigger:{role:'r',session:'s'}});
 assert.equal(result.outcome,'timeout');
 assert.equal(records[0].outcome,'timeout');
 assert.match(ocxAlertLine(result),/ocx 새로고침 시간 초과/);
 // 같은 시각 안의 다음 호출은 부르지 않고 기록한 결과를 쓴다.
 const again=refresh({entries:[],now:epoch+60_000,trigger:{role:'r2',session:'s2'}});
 assert.equal(again.cached,true);
 assert.equal(ocx.calls().length,1);
});

test('출력 숫자 읽기와 경보 문구',()=>{
 assert.deepEqual(parseUsage('hello'),{});
 assert.deepEqual(parseUsage('5-hour limit: 40%\nWeekly limit: 91.4%'),{fiveHour:40,weekly:91});
 assert.match(ocxAlertLine({outcome:'ok',usage:{weekly:3},cached:true,ageMs:7*60_000}),/^ocx 사용량은 7분 전 새로 받음: 주간 3% — 가짜 한도였을 가능성/);
 assert.match(ocxAlertLine({outcome:'ok',usage:{weekly:98}}),/^새로 받아도 한도\(주간 98%\) — 대체 실행기 고려$/);
});

// 검수 1라운드(PR #188) 수정 ------------------------------------------------------------------
const final429=`■ exceeded retry limit, last status: 429 Too Many Requests\n\n›\n gpt-6.1-sol high`;
const refreshes=r=>r.records.filter(e=>e.kind==='ocx-refresh');

test('R1: 최종 429 + 빈 입력창이면 예약 1건과 새로고침 1건, 한도 경보는 그대로 보내지 않는다',async()=>{
 const ocx=okOcx();
 const r=await run({ocxBin:ocx.bin,stopAt:3,roles:[{role:'p-작업자',harness:'codex',screenAt:limitFrom(1,final429)}]});
 assert.equal(r.records.filter(e=>e.kind==='rate-limit-retry'&&e.action==='scheduled').length,1);
 assert.equal(refreshes(r).length,1);
 assert.equal(ocx.calls().length,1);
 assert.equal(limitMsgs(r.sent).length,0,'예약 중인 세션의 한도 경보 억제는 그대로');
 assert.ok(r.prints.some(l=>/ocx 사용량 새로고침: 사용량 새로 받음/.test(l)),'감시 출력에 결과가 남는다');
 assert.ok(r.resumes.length>=1,'재개는 그대로 보낸다');
});

test('R1: Retry-After: 3600 대기 중에도 새로고침 1건',async()=>{
 const ocx=okOcx();
 const r=await run({ocxBin:ocx.bin,stopAt:8,roles:[{role:'p-작업자',harness:'codex',screenAt:limitFrom(1,final429.replace('\n\n›','\nRetry-After: 3600\n\n›'))}]});
 assert.equal(refreshes(r).length,1);
 assert.equal(r.resumes.length,0,'대기 시각 전에는 재개하지 않는다');
});

test('R1: 최종 429에서 claude·kimi 대체 세션은 부르지 않는다',async()=>{
 const ocx=okOcx();
 await run({ocxBin:ocx.bin,roles:[{role:'p-작업자',harness:'claude',screenAt:limitFrom(1,final429)}]});
 assert.equal(ocx.calls().length,0);
});

// 경보 id의 줄 키는 숫자를 지운 모양이다(PR-B부터, 시계·횟수만 바뀌는 줄이 새 경보로 보이지 않게). 업그레이드 뒤 첫 재시작에만 옛 모양 id가 한 번 새로 알려진다.
const restoredAlert=(role,t=0)=>({kind:'alert',id:`disconnect:kadan-${role}:exceeded retry limit|└ Exceeded retry limit, last status: # Too Many Requests`,
 alertKind:'한도',level:'AMBER',role,session:'kadan-'+role,delivered:true,recipient:'p-감독',by:'watch',t:stamp(t)});

test('R2: 재시작으로 복원한 한도 경보에 새로고침 기록이 없으면 한 번 부르고, 이후 30분 안에는 0번(경보는 다시 알리지 않는다)',async()=>{
 const ocx=okOcx();
 const r=await run({ocxBin:ocx.bin,stopAt:20,seed:[restoredAlert('p-작업자')],
  roles:[{role:'p-작업자',harness:'codex',screenAt:m=>limitScreen(1)}]});
 assert.equal(refreshes(r).length,1);
 assert.equal(ocx.calls().length,1);
 assert.equal(limitMsgs(r.sent).length,0,'복원된 경보를 다시 알리지 않는다');
});

test('어제 실제 화면(Reconnecting 남은 14시간 정지)에서 한도 경보와 새로고침이 난다',async()=>{
 const ocx=okOcx();
 const r=await run({ocxBin:ocx.bin,roles:[{role:'p-작업자',harness:'codex',screenAt:limitFrom(2,realScreen)}]});
 assert.equal(ocx.calls().length,1);
 assert.equal(refreshes(r).length,1);
 const msgs=limitMsgs(r.sent);
 assert.equal(msgs.length,1);
 assert.match(msgs[0][2],/사용량 새로 받음: 5시간 12% 주간 3% — 가짜 한도였을 가능성/);
});

test('R2: 화면 끝에 빈 줄이 15개 있어도 복원 경보의 새로고침은 1번',async()=>{
 const ocx=okOcx();
 const r=await run({ocxBin:ocx.bin,stopAt:10,seed:[restoredAlert('p-작업자')],
  roles:[{role:'p-작업자',harness:'codex',screenAt:m=>limitScreen(1)+'\n'.repeat(15)}]});
 assert.equal(refreshes(r).length,1);
 assert.equal(ocx.calls().length,1);
});

test('R2: 이미 그 경보 뒤 새로고침 기록이 있으면 0번',async()=>{
 const ocx=okOcx();
 const seed=[restoredAlert('p-작업자'),{kind:'ocx-refresh',by:'watch',provider:'openai',at:epoch+10_000,outcome:'ok',exitCode:0,usage:{weekly:3},t:stamp(0.5)}];
 await run({ocxBin:ocx.bin,stopAt:10,seed,roles:[{role:'p-작업자',harness:'codex',screenAt:m=>limitScreen(1)}]});
 assert.equal(ocx.calls().length,0);
});

// 복원 경보 확인이 쓰는 두 조회(그 경보의 마지막 기록, ocx 새로고침 기록)만 골라 세고, failAt이 참인 분에는 던진다.
function flakyLookup(kind,failAt){
 const id=restoredAlert('p-작업자').id,seen=[];
 const wants={
  alert:['findLast',pred=>pred({kind:'alert',id})&&!pred({kind:'alert',id:'다른 경보'})],
  'ocx-refresh':['some',pred=>pred({kind:'ocx-refresh',at:epoch*2})&&!pred({kind:'ocx-refresh',at:0})&&!pred({kind:'alert',id,at:epoch*2})],
 }[kind];
 // 감시기는 주기마다 새로 투영한 배열을 쓰므로 그 배열의 조회 함수를 감싼다.
 const lookup=(entries,minute)=>{
  const [method,matches]=wants,original=entries[method];
  entries[method]=function(pred,...rest){
   let hit=false;try{hit=matches(pred);}catch{/* 다른 모양의 조회 */}
   if(hit){seen.push(minute);if(failAt(minute))throw new Error('일시 조회 실패');}
   return original.call(this,pred,...rest);
  };
  return entries;
 };
 return {lookup,seen};
}

for(const kind of ['alert','ocx-refresh']){
 test(`복원 경보 확인: ${kind} 조회가 한 번 실패하면 다음 주기에 다시 확인하고, 성공한 뒤에는 다시 조회하지 않는다`,async()=>{
  const ocx=okOcx(),flaky=flakyLookup(kind,m=>m===0);
  const r=await run({ocxBin:ocx.bin,stopAt:10,seed:[restoredAlert('p-작업자')],lookup:flaky.lookup,
   roles:[{role:'p-작업자',harness:'codex',screenAt:()=>limitScreen(1)}]});
  assert.deepEqual(flaky.seen,[0,1],'실패한 주기와 다음 주기에만 조회한다');
  assert.equal(refreshes(r).length,1);
  assert.equal(ocx.calls().length,1);
  assert.equal(limitMsgs(r.sent).length,0,'복원된 경보를 다시 알리지 않는다');
 });
}

test('R4: openai라는 긍정 근거가 있을 때만 부른다 — 모르면 0번이고 경보에 대상 아님 한 줄',async()=>{
 const cases=[
  [{model:'kimi/k3[1m]',cmd:'codex --model kimi/k3[1m]'},0,/대상 아님\(openai 아님\)/],
  [{model:'kimi-k2.5',cmd:'codex --model kimi-k2.5 -c model_provider="kimi"'},0,/대상 아님\(openai 아님\)/],
  [{model:'kimi-k2.5',cmd:'codex --model kimi-k2.5'},0,/대상 아님\(공급자 확인 못함\) — 창 확인/],
  [{model:'mystery-9',cmd:'codex --model mystery-9'},0,/대상 아님\(공급자 확인 못함\)/],
  [{model:undefined,cmd:'codex'},0,/대상 아님\(공급자 확인 못함\)/],
  [{model:'gpt-6.1-sol',cmd:'codex --model gpt-6.1-sol'},1,/사용량 새로 받음/],
  [{model:'gpt-6-astra',cmd:'codex -p lite --model "gpt-6-astra"'},1,/사용량 새로 받음/],
  [{model:'o3',cmd:'codex --model o3'},1,/사용량 새로 받음/],
  [{model:'codex-mini',cmd:'codex --model codex-mini'},1,/사용량 새로 받음/],
  [{model:'kimi-k2.5',cmd:'codex -c model_provider=openai --model kimi-k2.5'},1,/사용량 새로 받음/],
 ];
 for(const [start,expected,line] of cases){
  const ocx=okOcx();
  const r=await run({ocxBin:ocx.bin,roles:[{role:'p-작업자',harness:'codex',start,screenAt:limitFrom(2,limitScreen(1))}]});
  assert.equal(ocx.calls().length,expected,JSON.stringify(start));
  assert.equal(refreshes(r).length,expected,'대상 아님이면 원장 줄도 없다: '+JSON.stringify(start));
  assert.match(limitMsgs(r.sent)[0][2],line,JSON.stringify(start));
 }
});

test('R4: 시작 기록이 없으면 0번이고 원장 줄도 없다',async()=>{
 const ocx=okOcx();
 // kind를 덮어써 이 역할의 start 기록이 없는 상태를 만든다.
 const r=await run({ocxBin:ocx.bin,roles:[{role:'p-작업자',harness:'codex',start:{kind:'note'},screenAt:limitFrom(2,limitScreen(1))}]});
 assert.equal(ocx.calls().length,0);
 assert.equal(refreshes(r).length,0);
});

test('R3: 시간 초과 뒤 자식 프로세스까지 끝나고 시험이 띄운 것만 끝난다',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'kadan-ocx-kid-'));
 const pidFile=path.join(dir,'kid.pid');
 const ocx=fakeOcx(`sleep 60 &\necho $! > '${pidFile}'\nwait`);
 const refresh=createOcxRefresher({record:()=>{},env:{KADAN_OCX_BIN:ocx.bin},timeoutMs:3000});
 const started=Date.now();
 const result=refresh({entries:[],now:epoch,trigger:{role:'r',session:'s'}});
 const kid=Number(fs.readFileSync(pidFile,'utf8').trim());
 const alive=()=>{try{process.kill(kid,0);return true;}catch{return false;}};
 try{
  assert.equal(result.outcome,'timeout');
  assert.ok(Date.now()-started<10_000);
  assert.ok(kid>1);
  // SIGKILL 직후 종료 반영까지 짧게 기다린다.
  for(let i=0;i<20&&alive();i++)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,50);
  assert.equal(alive(),false,'자식 sleep이 남아 있으면 안 된다');
 }finally{if(alive())process.kill(kid,'SIGKILL');}
});

// 5e5f5dcd-1: 429 경보가 대신 나가는 세션의 화면 낱말 경보(disconnect:)는 보내지 않으므로 ocx·교대 안내도 만들지 않는다.
// 실제 감시 판독기로 35분을 돌려 첫 경보 문구, 주기마다 원장 조회, ocx 호출 수를 본다.
test('codex 429 경보: 첫 경보는 방금 받은 결과이고, 열려 있는 동안 원장 조회와 ocx 호출이 늘지 않는다',async()=>{
 const F='■ Exceeded retry limit, last status: 429 Too Many Requests',END='\n\n›';
 const play=async(name,screen)=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'kadan-ocx-ledger-')),ocx=fakeOcx('echo "weekly: 98%"'),prev=process.env.KADAN_OCX_BIN;
  createDatabase(home);writeStorageMarker(home,'sqlite');
  let minute=0,mark=0;const sent=[],opens=[],controller=new AbortController(),role='p-작업자';
  const add=row=>appendLedger({...row,t:stamp(minute)},home);
  add({kind:'start',role,session:'kadan-'+role,harness:'codex',model:'gpt-6.1-sol',panePid:1});
  add({kind:'start',role:'p-감독',session:'kadan-p-감독',panePid:99});add({kind:'send',role,session:'kadan-'+role,taskId:'t0',executionKey:'repo/t0',by:'p-감독'});
  const cards=[{id:'t0',key:'repo/t0',role,board:'p',status:'assigned',activity:'running',workType:'execution'}],works=[];
  const readCards=()=>cards,readWorks=()=>works; // 감시 판독기는 같은 목록 객체일 때만 저장한 조회를 쓴다
  const reader=createWatchMailReader(home,null,{readCards,readWorks});
  process.env.KADAN_OCX_BIN=ocx.bin;mark=watchLedgerQueryStats.opens;
  try{
   await runWatch({signal:controller.signal,intervalMs:60_000,stallN:100,parents:new Map([[role,'p-감독'],['p-감독','@user']]),routes:new Map(),superRole:'p-감독',
    now:()=>epoch+minute*60_000,floor:{list:()=>[{session:'kadan-'+role,pid:1},{session:'kadan-p-감독',pid:99}],
     read:s=>s==='kadan-'+role?screen:'감독 화면',alive:()=>true},
    readEntries:reader.readEntries,projectEntries:reader.project,readCards,readWorks,resume429:()=>assert.fail('자동 재개 없음'),
    sendAlert:(to,text)=>sent.push([minute,to,text]),record:add,print:()=>{},notifyLog:null,spawn:()=>({status:0,stdout:''}),
    sleep:async()=>{opens.push(watchLedgerQueryStats.opens-mark);mark=watchLedgerQueryStats.opens;if(++minute>=35)controller.abort();}});
  }finally{if(prev===undefined)delete process.env.KADAN_OCX_BIN;else process.env.KADAN_OCX_BIN=prev;}
  return {name,opens,calls:ocx.calls().length,alerts:limitMsgs(sent).map(([m,,text])=>[m,text])};
 };
 const idle=await play('경보 없음','›');
 for(const [name,screen,line] of [['들여쓴 Retry-After',`${F}\n  └ Retry-After: soon${END}`,'다시 시도할 시각을 읽지 못함'],
  ['한 줄 Retry-After',`${F}; Retry-After: soon${END}`,'다시 시도할 시각을 읽지 못함'],
  ['명시 한도',`${F}\n  └ insufficient_quota${END}`,'명시 한도/재시도 시각 확인 필요']]) {
  const r=await play(name,screen);
  assert.equal(r.alerts.length,1,`${name} ${JSON.stringify(r.alerts)}`);
  assert.ok(r.alerts[0][1].includes(line),name);
  const extra=r.opens.map((count,at)=>count-idle.opens[at]).slice(3);
  assert.deepEqual({방금받음:/새로 받아도 한도\(주간 98%\)/u.test(r.alerts[0][1]),옛결과문구:/분 전 새로 받음/u.test(r.alerts[0][1]),
   ocx호출:r.calls,주기당추가조회:[...new Set(extra)]},{방금받음:true,옛결과문구:false,ocx호출:1,주기당추가조회:[0]},name);
 }
});
