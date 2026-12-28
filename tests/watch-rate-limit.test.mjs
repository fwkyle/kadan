import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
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
