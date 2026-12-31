import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {appendLedger} from '../src/ledger.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {watchLedgerHandle} from '../src/watch-ledger-handle.mjs';
import {createDatabase,writeStorageMarker} from '../src/storage.mjs';
import {RateLimitRetry,terminal429} from '../src/watch-rate-limit.mjs';
const failure='■ exceeded retry limit, last status: 429 Too Many Requests';
const screen=n=>`${Array(n).fill(failure).join('\n')}\n\n›\n kimi/k3[1m] max`;
function fixture() {
 const entries=[],sent=[];
 let now=0,seen={role:'worker',alive:true,pid:1,expectedPid:1,startedAt:'start',screen:screen(1)};
 let tasks=[{role:'worker',taskId:'task'}],fresh=()=>true;
 const opts={record:e=>entries.push(e),resume:(...args)=>sent.push(args)};
 return {entries,sent,seen,setTime:n=>now=n,setTasks:t=>tasks=t,setFresh:f=>fresh=f,
  tick:()=>new RateLimitRetry(opts).tick({entries,now,tasks,observations:new Map([['kadan-worker',seen]]),fresh}),opts};
}
test('1/2/3 minutes, persistent ledger, exhausted after three, no duplicate stale-screen send',()=>{
 const f=fixture(); f.tick();assert.equal(f.entries.at(-1).dueAt,60000);
 f.setTime(59999);f.tick();assert.equal(f.sent.length,0);
 f.setTime(60000);f.tick();assert.equal(f.sent.length,1);
 f.setTime(61000);f.tick();assert.equal(f.sent.length,1);
 f.seen.screen=screen(2);f.tick();assert.equal(f.entries.at(-1).dueAt,181000);
 f.setTime(181000);f.tick();assert.equal(f.sent.length,2);
 f.seen.screen=screen(3);f.tick();assert.equal(f.entries.at(-1).dueAt,361000);
 f.setTime(361000);f.tick();assert.equal(f.sent.length,3);
 f.seen.screen=screen(4);f.setTasks([{role:'worker',taskId:'new-task'}]);f.tick();
 assert.equal(f.entries.filter(e=>e.action==='scheduled').length,3);
 assert.equal(f.sent.length,3);
});
test('only final terminal 429 and empty prompt, not ordinary tool output/quote/busy/user input',()=>{
 for(const s of ['HTTP 429\n›',`› ${failure}\n›`,`${failure}\nWorking (1s • esc to interrupt)\n›`,`${failure}\n› stop`,`${failure}\nReconnecting...\n›`,`${failure}\nKADAN:DONE task ok\n›`]) assert.equal(terminal429(s,0),null,s);
 assert(terminal429(screen(1),0));
});
test('server retry after seconds and date are honored, hard quotas excluded',()=>{
 const f=fixture();f.seen.screen=`${failure}\nRetry-After: 300\n›`;f.tick();assert.equal(f.entries.at(-1).dueAt,300000);
 assert.equal(terminal429(`${failure}\nRetry-After: Thu, 01 Jan 1970 00:05:00 GMT\n›`,0).afterMs,300000);
 for(const s of ['insufficient_quota','daily quota exceeded','RPD','billing_hard_limit','credits exhausted'])
  assert.equal(terminal429(`${failure}\n${s}\n›`,0).blocked,true);
});
test('hold, done, waiting or task change cancels; different PID never resumes',()=>{
 for(const mode of ['scope','busy','task','pid','fresh','mail']) {
  const f=fixture();f.tick();f.setTime(60000);
  if(mode==='scope')f.setTasks([]);
  if(mode==='busy')f.seen.screen='Working (2s • esc to interrupt)\n›';
  if(mode==='task')f.setTasks([{role:'worker',taskId:'different'}]);
  if(mode==='pid')f.seen.pid=2;
  if(mode==='fresh')f.setFresh(()=>false);
  if(mode==='mail')f.entries.push({kind:'send',role:'worker',t:new Date(1000).toISOString()});
  f.tick();assert.equal(f.sent.length,0,mode);
 }
});
test('역할 잠금이 잠깐 잡혀 못 보낸 작업자 재개는 포기하지 않고 다시 예약한다(KDN-TODO-015)',()=>{
 const f=fixture(),resume=f.opts.resume;
 f.opts.resume=()=>{throw Object.assign(Error('busy'),{code:'KADAN_ROLE_LOCK_BUSY',delivery:'not-sent'})};
 f.tick();f.setTime(60000);f.tick();
 assert.deepEqual([f.entries.at(-1).action,f.entries.at(-1).reason],['cancelled','send-held']);
 f.opts.resume=resume;f.tick();assert.equal(f.entries.at(-1).action,'scheduled');
 f.setTime(f.entries.at(-1).dueAt);f.tick();assert.equal(f.sent.length,1);
});
test('delivery failure consumes attempt, does not resend even on a new error',()=>{
 const f=fixture();f.opts.resume=()=>{throw Error('ambiguous send')};f.tick();f.setTime(60000);f.tick();
 assert.equal(f.entries.at(-1).action,'delivery-failed');
 f.seen.screen=screen(2);f.tick();assert.equal(f.entries.filter(e=>e.action==='attempt').length,1);
});
test('write-ahead record failure prevents sending',()=>{
 const f=fixture();f.tick();f.setTime(60000);f.opts.record=()=>{throw Error('ledger unavailable')};
 assert.throws(()=>f.tick(),/ledger unavailable/);assert.equal(f.sent.length,0);
});
test('ambiguous multiple active tasks never resume',()=>{
 const f=fixture();f.setTasks([{role:'worker',taskId:'a'},{role:'worker',taskId:'b'}]);f.tick();assert.equal(f.entries.length,0);
});

test('watch cycle schedules/resumes with fresh ownership and stops when card becomes hold',async()=>{
 const {runWatch}=await import('../src/watch-runner.mjs');
 const controller=new AbortController();let now=0,cycle=0;
 const role='worker',session='kadan-worker',records=[],resumes=[],alerts=[];
 const card={id:'task',key:'repo/task',role,status:'assigned',workType:'execution'};
 const entries=[{kind:'start',role,session,panePid:1,t:'1970-01-01T00:00:00Z'},
  {kind:'send',role,taskId:'task',t:'1970-01-01T00:00:00Z'}];
 await runWatch({floor:{list:()=>[{session,pid:1,alive:true}],read:()=>screen(cycle>=2?2:1)},
  readEntries:()=>entries,readCards:()=>[card],readWorks:()=>[],
  record:e=>{records.push(e);entries.push({...e,t:new Date(now).toISOString()});},
  resume429:(...args)=>resumes.push(args),sendAlert:(...args)=>alerts.push(args),
  intervalMs:60000,stallN:100,routes:new Map(),superRole:'boss',now:()=>now,
  spawn:()=>({status:0,stdout:String(process.pid)}),signal:controller.signal,print:()=>{},
  sleep:async()=>{cycle++;now+=60000;if(cycle===3)card.status='hold';if(cycle===4)controller.abort();}});
 assert.equal(resumes.length,1);
 assert.equal(records.filter(e=>e.kind==='rate-limit-retry'&&e.action==='scheduled').length,2);
 assert(records.some(e=>e.kind==='rate-limit-retry'&&e.action==='cancelled'));
 assert(!alerts.some(([,message])=>message.includes('한도')));
});


test('mailbox completion is stored mail, not fresh terminal input for a pending 429 resume',()=>{
 const f=fixture();f.tick();
 f.entries.push({kind:'send',role:'worker',by:'reviewer',transport:'mailbox',completion:true,
  replyFinal:true,systemGenerated:'task-completion',executionKey:'repo/review',t:new Date(1000).toISOString()});
 f.setTime(30000);f.tick();
 assert.equal(f.entries.filter(e=>e.action==='scheduled').length,1);
 assert.equal(f.entries.filter(e=>e.action==='cancelled').length,0);
 f.setTime(60000);f.tick();assert.equal(f.sent.length,1);
 assert.equal(f.entries.filter(e=>e.action==='scheduled').length,1);
});

test('runWatch 마지막 429 검사 경합: mailbox/ack는 입력 아님, 실제 reminder는 새 입력',async()=>{
 const {runWatch}=await import('../src/watch-runner.mjs');
 for(const kind of ['mailbox','ack','reminder']) {
  const controller=new AbortController();let now=0,cycle=0,dueReads=0;
  const entries=[{kind:'start',role:'worker',session:'kadan-worker',panePid:1,t:new Date(0).toISOString()},
   {kind:'send',role:'worker',taskId:'task',t:new Date(0).toISOString()}];
  const records=[],resumes=[];
  await runWatch({floor:{list:()=>[{session:'kadan-worker',pid:1,alive:true}],read:()=>screen(1)},
   readEntries:()=>{
    if(now===60000&&++dueReads===2)entries.push(kind==='ack'
     ? {kind:'mail-read',role:'worker',mailId:'mail',by:'worker',t:new Date(now).toISOString()}
     : {kind:'send',role:'worker',mailId:'mail',by:'boss',t:new Date(now).toISOString(),
       ...(kind==='mailbox'?{transport:'mailbox'}:{notificationOnly:true})});
    return [...entries];
   },
   readCards:()=>[{id:'task',key:'repo/task',role:'worker',status:'assigned',workType:'execution'}],readWorks:()=>[],
   record:e=>{records.push(e);entries.push({...e,t:new Date(now).toISOString()});},
   resume429:(...args)=>resumes.push(args),sendAlert:()=>{},intervalMs:60000,stallN:100,routes:new Map(),
   now:()=>now,spawn:()=>({status:0,stdout:String(process.pid)}),signal:controller.signal,print:()=>{},
   sleep:async()=>{now+=60000;if(++cycle===2)controller.abort();}});
  assert.equal(resumes.length,kind==='reminder'?0:1,kind);
  assert.equal(records.filter(e=>e.kind==='rate-limit-retry'&&e.action==='scheduled').length,1,kind);
  assert.equal(records.filter(e=>e.kind==='rate-limit-retry'&&e.action==='cancelled').length,kind==='reminder'?1:0,kind);
 }
});

test('정기 대조가 보류 중이면 한도 재개 입력을 보내지 않고 보류 경보를 올리며, 풀리면 다시 재개한다', async()=>{
 const {runWatch}=await import('../src/watch-runner.mjs');
 for(const hold of [true,false]) {
  const controller=new AbortController();let now=0,cycle=0;
  const role='worker',session='kadan-worker',resumes=[],alerts=[];
  const card={id:'task',key:'repo/task',role,status:'assigned',workType:'execution'};
  const entries=[{kind:'start',role,session,panePid:1,t:new Date(0).toISOString()},
   {kind:'send',role,taskId:'task',t:new Date(0).toISOString()}];
  const sweepAlert={id:'sweep-hold:ledger-array',kind:'모름',level:'AMBER',message:'정기 대조 차이로 보류 중'};
  await runWatch({floor:{list:()=>[{session,pid:1,alive:true}],read:()=>screen(1)},
   readEntries:()=>[...entries],readCards:()=>[card],readWorks:()=>[],
   record:e=>{entries.push({...e,t:new Date(now).toISOString()});},
   resume429:(...args)=>resumes.push(args),sendAlert:(...args)=>alerts.push(args),
   sweepTick:()=>hold?{holding:true,alerts:[sweepAlert]}:{holding:false,alerts:[]},
   intervalMs:60000,stallN:100,routes:new Map(),superRole:'boss',now:()=>now,
   spawn:()=>({status:0,stdout:String(process.pid)}),signal:controller.signal,print:()=>{},
   sleep:async()=>{now+=60000;if(++cycle===3)controller.abort();}});
  assert.equal(resumes.length,hold?0:1,`hold=${hold}`);
  assert.equal(entries.some(e=>e.kind==='alert'&&e.id==='sweep-hold:ledger-array'),hold,`hold=${hold}`);
 }
});
// ---- agy가 도구 출력으로 인용한 Codex 429 화면(TODO-980, 모두 합성 화면) ----
const RULE='─'.repeat(60),AGY_HEAD=['> 확인해 줘','','● Ran (kadan read qa-worker) (ctrl+o to expand)'];
const AGY_BOX=[RULE,'>',RULE,'? for shortcuts                    fixture-model'];
const CODEX_429={
 '빈 입력창':['■ Exceeded retry limit, last status: 429 Too Many Requests','','› '],
 '자리표시자':['■ Exceeded retry limit, last status: 429 Too Many Requests','','› Ask Codex to do anything','','  gpt-6.1-sol high · ~/Dev/demo'],
 'Retry-After':[failure,'Retry-After: 300','','› '],
 '명시 한도':[failure,'insufficient_quota','','› ']};
const AGY_BOXES={빈칸:AGY_BOX,입력중:[RULE,'> 이어서 확인','  둘째 줄',RULE,''],일하는중:[RULE,'>',RULE,'esc to cancel']};
test('TODO-980 agy가 인용한 Codex 429 화면 아래에 agy 입력칸이 있으면 429가 아니고, 같은 화면의 Codex 자신은 429다',()=>{
 for(const [name,rows] of Object.entries(CODEX_429)){
  assert.ok(terminal429(rows.join('\n'),0),`${name} 자기 화면`);
  for(const [box,agy] of Object.entries(AGY_BOXES))for(const gap of [[],[''],['','  화면을 확인했습니다.','']]){
   const text=[...AGY_HEAD,...rows.map(line=>`  ${line}`),...gap,...agy].join('\n');
   assert.equal(terminal429(text,0),null,`${name} ${box} ${gap.length}`);
  }
 }
});
test('TODO-980 agy 인용 화면은 재개 예약·전송·경보를 만들지 않고, 실제 Codex 429는 그대로 3회까지 재개한다',()=>{
 for(const rows of Object.values(CODEX_429)){
  const f=fixture();f.seen.screen=[...AGY_HEAD,...rows.map(line=>`  ${line}`),'',...AGY_BOX].join('\n');
  const retry=new RateLimitRetry(f.opts);
  for(const now of [0,60000,600000]){
   retry.tick({entries:f.entries,now,tasks:[{role:'worker',taskId:'task'}],observations:new Map([['kadan-worker',f.seen]]),fresh:()=>true});
   assert.deepEqual([f.entries,f.sent,retry.alerts],[[],[],[]]);
  }
 }
 // Codex 자신의 화면에 `>` 줄이 있어도 가로선으로 닫힌 입력칸이 아니면 놓치지 않는다.
 for(const line of ['> custom status','  > main','>'])assert.ok(terminal429(`${failure}\n\n› \n${line}\n  gpt-6.1-sol high`,0),line);
 // agy 입력칸이 429보다 위(지난 인용)에 있으면 지금 Codex의 429다.
 assert.ok(terminal429([...AGY_BOX,'',failure,'','› '].join('\n'),0));
});

// ---- KDN-TODO-879: 예약 중에 선택 창이 한 순회 떴다 닫히면 같은 429는 다시 예약하지 않는다(지금 정책) ----
// 풀지 않는 까닭은 docs/rate-limit-retry.md "선택 창이 떴다 닫힌 뒤": 이 모듈이 받는 값만으로는 계정 창과 다른 이유를 가르지 못한다.
test('TODO-879 관찰에서 한 순회 빠졌다 돌아온 같은 429는 재개 0회이고 줄은 둘뿐이며, 새 429는 정상 예약한다(작업자·자유 세션)',()=>{
 for(const solo of [false,true]){
  const entries=[],sent=[],seen={role:'worker',alive:true,pid:1,expectedPid:1,startedAt:'start',screen:screen(1)};
  const run=(now,visible)=>{
   const map=visible?new Map([['kadan-worker',seen]]):new Map();
   new RateLimitRetry({record:e=>entries.push(e),resume:(...args)=>sent.push(args)}).tick({entries,now,fresh:()=>true,
    tasks:solo?[]:[{role:'worker',taskId:'task'}],observations:solo?new Map():map,soloObservations:solo?map:new Map()});
  };
  run(0,true);run(30000,false);
  const cancelled=entries.at(-1);
  assert.deepEqual([cancelled.action,cancelled.reason,cancelled.fingerprint],
   ['cancelled','no-active-owner',terminal429(screen(1),0).fingerprint],`solo=${solo}`);
  // 창이 여러 번 들락날락해도 예약·취소 줄이 늘지 않는다.
  for(let now=60000;now<=1200000;now+=30000)run(now,now%60000===0);
  assert.deepEqual([entries.length,sent.length],[2,0],`solo=${solo}`);
  seen.screen=screen(2);run(1230000,true);
  assert.deepEqual([entries.at(-1).action,entries.at(-1).attempt,entries.at(-1).dueAt],['scheduled',1,1290000],`solo=${solo}`);
 }
});
test('TODO-879 감시 루프: 429 예약 중 선택 창이 한 순회 뜨면 취소되고, 닫힌 뒤 같은 429에는 보내지 않지만 감독에게 한도 경보가 간다',async()=>{
 const {runWatch}=await import('../src/watch-runner.mjs');
 const {genericDialog,accountDialog}=await import('./fixtures/choice-dialog-screens.mjs');
 for(const [name,dialog] of [['계정 창',accountDialog()],['일반 선택 창',genericDialog()],['창 없음',null]]){
  const controller=new AbortController();let now=0,cycle=0;
  const role='worker',session='kadan-worker',records=[],resumes=[],told=[];
  const entries=[{kind:'start',role,session,panePid:1,t:new Date(0).toISOString()},{kind:'start',role:'boss',session:'kadan-boss',panePid:2,t:new Date(0).toISOString()},
   {kind:'send',role,taskId:'task',by:'boss',t:new Date(0).toISOString()}];
  await runWatch({floor:{list:()=>[{session,pid:1,alive:true},{session:'kadan-boss',pid:2,alive:true}],
    read:name=>name!==session?'›\n kimi/k3[1m] max':dialog&&cycle===1?dialog:screen(1)},parents:new Map([[role,'boss'],['boss','@user']]),
   readEntries:()=>[...entries],readCards:()=>[{id:'task',key:'repo/task',role,status:'assigned',workType:'execution'}],readWorks:()=>[],
   record:e=>{records.push(e);entries.push({...e,t:new Date(now).toISOString()});},
   resume429:(...args)=>resumes.push(args),sendAlert:(to,text)=>told.push([now/60000,to,text]),intervalMs:60000,stallN:100,
   routes:new Map(),superRole:'boss',now:()=>now,spawn:()=>({status:0,stdout:String(process.pid)}),signal:controller.signal,print:()=>{},
   sleep:async()=>{now+=60000;if(++cycle===8)controller.abort();}});
  const rows=records.filter(e=>e.kind==='rate-limit-retry').map(e=>e.reason??e.action);
  assert.deepEqual([rows,resumes.length],dialog?[['scheduled','no-active-owner'],0]:[['scheduled','attempt'],1],name);
  // 창이 닫힌 첫 순회(2분)에 멈춘 429 줄이 감독에게 `한도` 경보로 한 번 간다. 재개를 놓쳐도 조용히 멈춰 있지 않는다.
  if(dialog)assert.deepEqual(told.filter(([,,text])=>/exceeded retry limit/u.test(text)).map(([minute,to])=>[minute,to]),[[2,'boss']],name+JSON.stringify(told));
 }
});

// ---- 429 뒤에 AI가 다시 답한 화면(KDN-TODO-034)과 읽지 못한 Retry-After(KDN-TODO-035). 모두 합성 화면 ----
const QUOTA=`${failure}\n  insufficient_quota`,REPLY='• 다시 시도해 확인을 끝냈습니다.\n  시험 12개가 통과했습니다.';
const after429=(between,error=failure)=>`• Ran npm test\n  └ 12 passed\n\n${error}\n\n${between}\n\n› Ask Codex to do anything\n\n  gpt-6.1-sol high · ~/Dev/demo`;
const tickOnce=screen=>{
 const f=fixture();f.seen.screen=screen;const watch=new RateLimitRetry(f.opts);
 watch.tick({entries:f.entries,now:0,tasks:[{role:'worker',taskId:'task'}],observations:new Map([['kadan-worker',f.seen]]),fresh:()=>true});
 return {actions:f.entries.map(e=>e.action),alerts:watch.alerts};
};
test('429 뒤에 AI의 새 응답이 있으면 회복된 화면이다: 재개 예약도 한도 경보도 없다',()=>{
 for(const [name,between] of Object.entries({한국어:REPLY,영어문장:'• All 12 tests passed.',
  'You로 시작하는 영어 문장':'• You can now safely close the window.','도구 뒤 응답':`• Ran npm test\n  └ ok\n\n${REPLY}`,
  '응답 뒤 도구':`${REPLY}\n\n• Ran git status\n  └ clean`,'우편 안내 뒤 응답':`[감시sh] 미확인 우편 1건\n  본문\n원 작업과 별개입니다.\n\n${REPLY}`}))
  for(const error of [failure,QUOTA]) {
   assert.equal(terminal429(after429(between,error),0),null,name);
   assert.deepEqual(tickOnce(after429(between,error)),{actions:[],alerts:[]},name);
  }
});
// 새 응답인지 확실하지 않은 줄은 지금처럼 429로 멈춘 화면이다.
const UNSURE={없음:'','가로선':'─'.repeat(40),'도구 실행':'• Ran npm test\n  └ • 통과했습니다.','모르는 도구':'• Fetched 문서 3개.\n  └ 결과',
 '편집':'• Edited src/a.mjs (+1 -0)\n    12 +한 줄.','작업 정리':'• Updated Plan\n  └ □ 시험을 돌린다.','모델 변경':'• Model changed to gpt-6.1-sol high',
 '권한 안내':'• You canceled the request to run npm test.','허용 안내':'• You approved codex to run npm test this time.',
 '직접 실행 안내':'• You ran npm test.','거절 안내':'• You did not approve codex to run rg TODO .','네트워크 거절 안내':'• You denied codex network access to a.b.','도구 출력 표시(⎿)':'• Fetched 3 files.\n  ⎿  done',
 '응답 뒤 ⓘ 오류':`${REPLY}\n\nⓘ This content can't be shown`,'문장 아닌 영어':'• Investigating the watcher','들여쓴 점':'  • 다시 시도해 끝냈습니다.',
 '처음 보는 표시':'∷ 다시 시도해 끝냈습니다.','Claude 표시':'⏺ 다시 시도해 끝냈습니다.','우편 안내':'[감시sh] 미확인 우편 1건\n• 앞 일을 끝냈습니다.\n원 작업과 별개입니다.',
 '끝을 모르는 안내':'[감시sh] 미확인 우편 1건\n• 앞 일을 끝냈습니다.','응답 뒤 다른 오류':`${REPLY}\n\n■ stream error: insufficient_quota`};
test('429 뒤 줄이 새 응답인지 확실하지 않으면 지금처럼 재개를 예약하거나 한도로 막는다',()=>{
 for(const [name,between] of Object.entries(UNSURE)) {
  const blocked=name==='응답 뒤 다른 오류';
  assert.equal(terminal429(after429(between),0)?.blocked,blocked,name);
  assert.equal(terminal429(after429(between,QUOTA),0)?.blocked,true,name);
 }
});
// cbebeb53-1: 창이 좁으면 codex가 답변을 접고 이어지는 줄을 2칸 들여쓴다. 판정은 창 너비와 무관해야 한다.
const LONG='• You can now safely close the window because all twelve integration tests completed successfully.';
const folded=(text,width)=>text.slice(2).split(' ').reduce((lines,word)=>{
 if(lines.at(-1).length+word.length+1>width)lines.push(`  ${word}`);else lines[lines.length-1]+=` ${word}`;
 return lines;
},['•']).join('\n');
test('접힌 영어 답변도 회복된 화면이다: 창 너비가 바뀌어도 예약·재개·한도 경보가 없다',()=>{
 assert.deepEqual([100,80,60].map(width=>folded(LONG,width).split('\n').length),[1,2,2]);
 for(const text of [LONG,'• All tests passed. The remaining work is listed in the result file'])
  for(let width=30;width<=100;width++) for(const error of [failure,QUOTA])
   assert.deepEqual(tickOnce(after429(folded(text,width),error)),{actions:[],alerts:[]},`${width}칸 ${text}`);
 // 폭만 바뀌는 순서: 한 번(100→80, 뒤에 작업 중), 되풀이(100→80→60→100→60). 새 429가 없으므로 전송도 없다.
 const working=`${failure}\n\n• Working (4s • esc to interrupt)\n\n›`;
 for(const frames of [[100,80,80,null,null],[100,80,60,100,60,60,60]]) {
  const f=fixture();
  frames.forEach((width,at)=>{f.seen.screen=width?after429(folded(LONG,width)):working;f.setTime(at*60000);f.tick();});
  assert.deepEqual([f.entries.map(e=>e.action),f.sent.length],[[],0],String(frames));
 }
 // 회복 뒤 실제로 새로 난 429는 지금처럼 한 번 재개한다.
 const f=fixture();
 for(let at=0;at<4;at++) {
  f.seen.screen=at?`${failure}\n\n${folded(LONG,80)}\n\n${failure}\n\n›`:after429(folded(LONG,80));
  f.setTime(at*60000);f.tick();
 }
 assert.equal(f.sent.length,1);
});
test('이어지는 줄은 2칸 들여쓴 글만 잇는다: 도구 출력·오류·우편 안내·깊은 출력·빈 줄·다음 항목에서 끊는다',()=>{
 const head='• Fetched the project page',tail='and every check passed.';
 assert.equal(terminal429(after429(`${head}\n  ${tail}`),0),null,'대조군: 이어지는 줄');
 const cut={'└':`  └ ${tail}`,'│':`  │ ${tail}`,'⎿':`  ⎿  ${tail}`,'3칸':`   ${tail}`,'4칸':`    ${tail}`,'1칸':` ${tail}`,'0칸':tail,
  '빈 줄':`\n  ${tail}`,'안쪽 점':`  • ${tail}`,'❯':`  ❯ ${tail}`,'우편 안내':`  [감시sh] 미확인 우편 1건\n  ${tail}\n  원 작업과 별개입니다.`,
  '이어진 줄 뒤 └':`  ${tail}\n  └ done`,'이어진 줄 뒤 │':`  ${tail}\n  │ done`,'이어진 줄 뒤 ⎿':`  ${tail}\n  ⎿  done`};
 for(const mark of ['■','✕','×','ⓘ']) {cut[mark]=`  ${mark} ${tail}`;cut[`이어진 줄 뒤 ${mark}`]=`  ${tail}\n  ${mark} stream error`;}
 for(const [name,rest] of Object.entries(cut)) assert.equal(terminal429(after429(`${head}\n${rest}`,QUOTA),0)?.blocked,true,name);
 // 접힌 codex 안내는 이어 붙여도 안내다.
 for(const text of ['• You did not approve codex to run rg TODO .','• Ran a very long command that ends with a dot .'])
  for(const width of [12,20,30]) assert.equal(terminal429(after429(folded(text,width),QUOTA),0)?.blocked,true,`${width}칸 ${text}`);
});
test('예약 뒤 회복된 화면이 보이면 취소하고, 같은 429 화면이 다시 보여도 예전처럼 다시 예약하지 않는다',()=>{
 const f=fixture();f.tick();
 f.seen.screen=after429(REPLY);f.setTime(1000);f.tick();
 assert.deepEqual(f.entries.map(e=>e.action),['scheduled','cancelled']);
 f.seen.screen=screen(1);f.setTime(2000);f.tick();f.setTime(90000);f.tick();
 assert.deepEqual(f.entries.map(e=>e.action),['scheduled','cancelled']);assert.equal(f.sent.length,0);
 // 회복 뒤 새로 난 429는 지금처럼 예약한다.
 f.seen.screen=`${failure}\n\n${REPLY}\n\n${failure}\n\n›`;f.tick();
 assert.equal(f.entries.at(-1).action,'scheduled');
});
const UNREAD='다시 시도할 시각을 읽지 못함 — 사용 한도인지는 모름. 자동 재개하지 않으니 창을 확인하세요';
test('읽지 못한 Retry-After는 실제 한도와 다른 문구·다른 경보 id이고, 명시 한도가 함께 있으면 실제 한도다',()=>{
 for(const value of ['soon','','7 minutes']) {
  const text=`${failure}\nRetry-After: ${value}\n›`;
  assert.equal(terminal429(text,0).blocked,true,value);
  const r=tickOnce(text);
  assert.deepEqual(r.actions,[],value);
  assert.deepEqual(r.alerts.map(a=>[a.id,a.kind,a.line]),[['rate-limit-unread:kadan-worker:start:1:no-success','한도',UNREAD]],value);
  const hard=tickOnce(`${failure}\ninsufficient_quota\nRetry-After: ${value}\n›`);
  assert.deepEqual(hard.alerts.map(a=>[a.id,a.line]),
   [['rate-limit:kadan-worker:start:1:no-success','명시 한도/재시도 시각 확인 필요 — 자동 재개 제외']],value);
 }
});
test('감시기: 읽지 못한 Retry-After 경보 뒤 같은 세대에 실제 한도가 뜨면 두 번째 경보도 간다. 교대 명령은 실제 한도에만 붙는다',async()=>{
 const {runWatch}=await import('../src/watch-runner.mjs');
 const {settingsPath}=await import('../src/runner-settings.mjs');
 const {ledgerHome}=await import('../src/ledger.mjs');
 const fs=await import('node:fs');
 fs.writeFileSync(settingsPath(ledgerHome()),JSON.stringify({version:1,revision:4,activePreset:'main',
  runners:{claude:{spawn:'claude --model {model} --effort {effort}'},codex:{spawn:'codex --model {model}',models:[{model:'gpt-6-astra'}]}},
  presets:{main:{roles:{worker:{runner:'claude',model:'claude-sonnet-5-5',effort:'high'}},fallback:{worker:[{runner:'codex',model:'gpt-6-astra'}]}}}}));
 const controller=new AbortController();let minute=0;const role='p-worker',alerts=[],resumes=[];
 const at=m=>new Date(m*60000).toISOString();
 const entries=[{kind:'start',role,session:`kadan-${role}`,panePid:1,harness:'claude',roleProfile:'worker',
  cmd:'claude --model claude-sonnet-5-5 --effort high',t:at(0)},{kind:'send',role,taskId:'task',t:at(0)},
  {kind:'start',role:'p-boss',session:'kadan-p-boss',panePid:99,t:at(0)}];
 await runWatch({floor:{list:()=>[{session:`kadan-${role}`,pid:1,alive:true},{session:'kadan-p-boss',pid:99,alive:true}],alive:()=>true,
   read:session=>session==='kadan-p-boss'?'감독 화면':minute<3?`${failure}\nRetry-After: soon\n\n›`:`${failure}\ninsufficient_quota\n\n›`},
  readEntries:()=>entries,readCards:()=>[{id:'task',key:'repo/task',role,status:'assigned',workType:'execution',activity:'running'}],readWorks:()=>[],
  record:e=>{entries.push({...e,t:at(minute)});},resume429:(...args)=>resumes.push(args),sendAlert:(to,message)=>alerts.push(message),
  intervalMs:60000,stallN:100,routes:new Map(),parents:new Map([[role,'p-boss'],['p-boss','@user']]),superRole:'p-boss',now:()=>minute*60000,
  spawn:()=>({status:0,stdout:''}),signal:controller.signal,print:()=>{},notifyLog:null,
  sleep:async()=>{if(++minute===6)controller.abort();}});
 const limits=alerts.filter(m=>m.includes('한도')&&!m.includes('해소'));
 assert.equal(limits.length,2,JSON.stringify([alerts,entries.slice(3)]));
 assert.ok(limits[0].includes(UNREAD));assert.ok(!limits[0].includes('kadan start'));assert.ok(!limits[0].includes('대체 후보'));
 assert.match(limits[1],/명시 한도.*대체 후보 1번 있음.*kadan start/su);
 assert.equal(resumes.length,0);
});

// ---- KDN-TODO-1171: 예약 중 오류 줄이 접혀 지문이 바뀐 뒤 새 지시가 온 화면 ----
const OLD_429=`${failure}\n\n${REPLY}\n\n`;
const FLAT=`${OLD_429}${failure}\n\n›`;
const FOLD=`${OLD_429}■ exceeded retry limit, last status:\n  429 Too Many Requests\n\n›`;
const NARROW=`${OLD_429}■ exceeded retry limit,\n  last status: 429 Too\n  Many Requests\n\n›`;
const AGAIN=FOLD.replace(/›$/u,`${failure}\n\n›`);
const CROP=FOLD.slice(OLD_429.length);
const ID=gap=>`${failure}${gap}• request id abc\n\n›`;
const TIMES=gap=>`• 화면 크기는 1440${gap}× 900입니다.\n\n${CROP}`;
const OTHER=(gap,last=failure)=>`■ unexpected status from server: 429${gap}Too Many Requests\n\n${last}\n\n›`;
const LAST=failure.replace(' last','\n  last');
const AFTER=sec=>`${failure}\n\nRetry-After: ${sec}\n\n›`;
const BUSY='• Working (3s • esc to interrupt)\n›';
// frames: [초, 화면]. 10초마다 순회한다. sendAt: 새 지시가 들어온 초.
function play1171(frames,sendAt,until=200) {
 const f=fixture();
 for(let sec=0;sec<=until;sec+=10) {
  if(sendAt>sec-10&&sendAt<=sec)
   f.entries.push({kind:'send',role:'worker',by:'boss',t:new Date(sendAt*1000).toISOString()});
  f.seen.screen=frames.findLast(([at])=>at<=sec)[1];f.setTime(sec*1000);f.tick();
 }
 return f.sent.length;
}
test('1171 예약 중 오류 줄이 접힌 뒤 새 지시가 오면 지난 429를 다시 재개하지 않는다',()=>{
 for(const [name,frames,sendAt] of [
  ['접힘 → 지시',[[0,'›'],[10,FLAT],[20,FOLD]],25],['지시 → 접힘',[[0,'›'],[10,FLAT],[20,FOLD]],15],
  ['접힘 → 지시 → 더 접힘',[[0,'›'],[10,FLAT],[20,FOLD],[30,NARROW]],25],['펴짐 → 지시',[[0,'›'],[10,FOLD],[20,FLAT]],25],
  ['작업 중 → 지시 → 접힘',[[0,'›'],[10,FLAT],[20,BUSY],[30,FOLD]],25],
  ['지시 → 작업 중 → 접힘',[[0,'›'],[10,FLAT],[20,BUSY],[30,FOLD]],15],
  ['새 429가 한 순회 보였다 사라지고 옛 429만 남음',
   [[0,FOLD],[10,'›'],[20,FLAT],[30,FLAT.replace(/›$/u,`${failure}\n\n›`)],[40,FLAT]],5],
  ['접힘 → 지시 → 위쪽 옛 오류만 화면 밖으로 밀림',[[0,'›'],[10,FLAT],[20,FOLD],[40,CROP]],25],
  ['접힘 → 지시 → 새 429 → 회복 → 지난 429만 남음',
   [[0,'›'],[10,FLAT],[20,FOLD],[40,AGAIN],[50,AGAIN.replace(/›$/u,`${REPLY}\n\n›`)],[60,FOLD]],25],
  ['위쪽 설명문의 × 가 접혀 줄 첫 글자가 됨 → 지시',[[0,'›'],[10,TIMES(' ')],[20,FOLD],[40,TIMES('\n  ')]],25],
  ['위쪽 문구가 다른 429 줄이 접혔다 펴지며 폭이 여러 번 오감 → 지시',
   [[0,'›'],[10,OTHER('\n  ',LAST)],[20,OTHER('\n  ')],[40,OTHER(' ')],[50,OTHER(' ',LAST)],
    [60,OTHER(' ')],[70,OTHER(' ',LAST)]],25],
  ['오류 본문의 • 앞에서 접힘 → 지시',[[0,'›'],[10,ID(' ')],[20,ID('\n  ')]],25],
 ]) assert.equal(play1171(frames,sendAt),0,name);
});
test('1171 새 지시가 없거나 새 지시 뒤에 정말 새 429가 나면 전처럼 한 번 재개한다',()=>{
 assert.equal(play1171([[0,'›'],[10,FLAT]],null),1,'접힘 없음');
 assert.equal(play1171([[0,'›'],[10,FLAT],[20,FOLD]],null),1,'새 지시 없음');
 assert.equal(play1171([[0,'›'],[10,FLAT],[20,AGAIN]],15),1,'지시 뒤 새 429');
 assert.equal(play1171([[0,'›'],[10,FLAT],[20,FOLD],[40,AGAIN]],25),1,'접힘·지시 뒤 새 429');
 assert.equal(play1171([[0,'›'],[10,AFTER(5)],[20,AFTER(12)]],15),1,'빈 줄 뒤 Retry-After 값이 바뀐 새 429');
});
// 운영 감시기와 같은 읽기: sqlite 원장 → 수집 손잡이의 접힌 상태(retry). 순회마다 새로 읽고 주소를 해석한다.
function playHandle(frames,sendAt,solo) {
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'kadan-1171-'));
 createDatabase(home);writeStorageMarker(home,'sqlite');
 const role=solo?'memo':'worker',session=`kadan-${role}`,iso=ms=>new Date(ms).toISOString();
 const cards=solo?[]:[{id:'t1',key:'r/t1',role,status:'assigned',workType:'execution'}];
 const tasks=solo?[]:[{role,taskId:'t1',executionKey:'r/t1'}];
 const reader=createWatchMailReader(home,null,{readCards:()=>cards,readWorks:()=>[]});
 const seen={role,alive:true,pid:1,expectedPid:1,startedAt:'start'},live=new Map([[session,seen]]),sent=[];
 let folds=0;
 for(let sec=0;sec<=200;sec+=10) {
  if(sendAt>sec-10&&sendAt<=sec)appendLedger({kind:'send',role,by:'boss',t:iso(sendAt*1000)},home);
  seen.screen=frames.findLast(([at])=>at<=sec)[1];
  const raw=reader.readEntries();folds+=Number(Boolean(watchLedgerHandle(raw)?.fold('retry')));
  const record=e=>appendLedger({...e,t:iso(sec*1000)},home);
  new RateLimitRetry({record,resume:()=>sent.push(sec)}).tick({now:sec*1000,tasks,
   entries:reader.project(raw,cards),retryEntries:raw,
   observations:solo?new Map():live,soloObservations:solo?live:new Map(),fresh:()=>true});
 }
 assert.equal(folds,21,'접힌 상태로 읽었다');
 return sent.length;
}
test('1171 수집 손잡이의 접힌 상태로 읽어도 똑같이 막고, 새 429는 똑같이 재개한다(작업자·solo)',()=>{
 const again=FLAT.replace(/›$/u,`${failure}\n\n›`);
 for(const solo of [false,true]) {
  assert.equal(playHandle([[0,'›'],[10,FLAT]],null,solo),1,`대조 ${solo}`);
  assert.equal(playHandle([[0,'›'],[10,FLAT],[20,FOLD]],25,solo),0,`접힘 → 지시 ${solo}`);
  assert.equal(playHandle([[0,FOLD],[10,'›'],[20,FLAT],[30,again],[40,FLAT]],5,solo),0,`앞 오류만 다시 보임 ${solo}`);
  assert.equal(playHandle([[0,'›'],[10,FLAT],[20,FOLD],[40,again]],25,solo),1,`새 429 ${solo}`);
 }
});
test('1171 두 칸이 없는 옛 예약·취소 기록도 전처럼 읽는다: 예약은 이어 재개하고, 새 지시 뒤 같은 화면은 막는다',()=>{
 const fp=terminal429(FLAT,0).fingerprint;
 const base={kind:'rate-limit-retry',by:'watch',key:'kadan-worker:start:1:no-success',role:'worker',
  session:'kadan-worker',pid:1,taskId:'task'};
 const old={...base,at:0,action:'scheduled',attempt:1,dueAt:60000,fingerprint:fp};
 const send={kind:'send',role:'worker',by:'boss',t:new Date(5000).toISOString()};
 const play=(rows,screen)=>{const f=fixture();f.entries.push(...rows);f.seen.screen=screen;
  for(let sec=10;sec<=200;sec+=10){f.setTime(sec*1000);f.tick();}return f.sent.length;};
 assert.equal(play([old],FLAT),1,'옛 예약');
 assert.equal(play([old,send],FLAT),0,'옛 예약 뒤 새 지시');
 const prior={...base,at:8000,action:'cancelled',reason:'inactive-or-screen-changed',priorFingerprint:fp,scheduledAt:0};
 assert.equal(play([old,send,prior],FLAT),0,'지문 없는 옛 취소');
 assert.equal(play([old,prior],FLAT),1,'새 지시 없는 옛 취소');
 const byInput={...base,at:8000,action:'cancelled',reason:'input-changed',fingerprint:fp};
 assert.equal(play([old,send,byInput],FLAT),0,'지문 있는 옛 취소');
});
