import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createDatabase,writeStorageMarker} from '../src/storage.mjs';
import {appendLedger,readLedger,readTaskLedger} from '../src/ledger.mjs';
import {CardStore} from '../src/card-store.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {inferDispatchTask,resolveWorkMail} from '../src/work-mail.mjs';
import {buildWatchScope} from '../src/watch-scope.mjs';

const cli=fileURLToPath(new URL('../src/cli.mjs',import.meta.url));
const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
const pause=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);
function waitForReceiver(home,role) {
 const ready=path.join(home,role+'.ready'),deadline=Date.now()+5000;
 while(!fs.existsSync(ready)&&Date.now()<deadline)pause(20);
 assert.ok(fs.existsSync(ready),'시험 수신기가 아직 시작되지 않았다');
}
const rally={rallyId:'rally',rallyTitle:'묶음',rallyRound:'1',rallyStep:'implementation'};

function fixture(){
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'kadan-exec-link-'));
 createDatabase(home);writeStorageMarker(home,'sqlite');
 const store=new CardStore(home);
 const assign=(key,role='p-worker')=>store.update(key,{status:'assigned',role,board:'p',scope:'시험 범위',...rally},{revision:1,note:'배정'});
 return {home,store,assign};
}

test('inferDispatchTask는 수신 역할의 발령 카드만 추론한다',()=>{
 const {home,store,assign}=fixture();
 const c=store.create({repo:'r',id:'card-a',repoPath:home,body:'# 지시'});
 assign(c.key,'p-worker');
 assert.equal(inferDispatchTask(home,{executionKey:c.key,role:'p-worker'}),'card-a');
 // 답장 표시가 있으면 연결 우편이므로 추론하지 않는다
 assert.equal(inferDispatchTask(home,{executionKey:c.key,role:'p-worker',replyTo:'mail-1'}),null);
 // 질문 표시(--expect-reply)도 발령 추론 대상이 아니다
 assert.equal(inferDispatchTask(home,{executionKey:c.key,role:'p-worker',expectReply:true}),null);
 // 다른 담당의 실행, 미발령 카드, 없는 주소, 수신 역할 누락은 추론하지 않는다
 assert.equal(inferDispatchTask(home,{executionKey:c.key,role:'other'}),null);
 const draft=store.create({repo:'r',id:'card-b',repoPath:home,body:'# 초안'});
 assert.equal(inferDispatchTask(home,{executionKey:draft.key,role:'p-worker'}),null);
 assert.equal(inferDispatchTask(home,{executionKey:'r/missing',role:'p-worker'}),null);
 assert.equal(inferDispatchTask(home,{executionKey:c.key}),null);
 assert.equal(inferDispatchTask(home,{role:'p-worker'}),null);
});

test('send --execution만 쓴 발령은 taskId로 기록되고 감시 범위에 들어간다',{skip:spawnSync('tmux',['-V']).status!==0},()=>{
 const {home,store,assign}=fixture();
 const socket=path.basename(home),env={...process.env,KADAN_HOME:home,KADAN_SOCKET:socket,KADAN_WINDOW:'none',KADAN_FLOOR:'tmux',KADAN_ROLE:''};
 const call=(...args)=>spawnSync(process.execPath,[cli,...args],{env,cwd:os.tmpdir(),encoding:'utf8',timeout:10000});
 const run=(...args)=>{const r=call(...args);assert.equal(r.status,0,r.stderr);return r;};
 const receiver=path.join(home,'codex.mjs');
 fs.writeFileSync(receiver,"import fs from 'node:fs';import path from 'node:path';const prompt=()=>process.stdout.write('\\x1b[2J\\x1b[H› ');prompt();process.stdin.on('data',b=>{fs.appendFileSync(path.join(process.env.KADAN_HOME,process.env.KADAN_ROLE+'.received'),b);prompt();});fs.writeFileSync(path.join(process.env.KADAN_HOME,process.env.KADAN_ROLE+'.ready'),'ready');\n");
 // 카드 발령 대상은 등록 실행기+모델로 시작한 세대여야 한다 — 시험 실행기도 그 형태를 갖춘다.
 const harness=path.join(home,'codex');
 fs.writeFileSync(harness,`#!/bin/sh\nexec ${quote(process.execPath)} ${quote(receiver)} "$@"\n`);fs.chmodSync(harness,0o755);
 run('start','p-worker','--hidden','--cmd',`${quote(harness)} --model test-model`);
 const mine=store.create({repo:'r',id:'card-x',repoPath:home,body:'# 지시'});assign(mine.key,'p-worker');
 const other=store.create({repo:'r',id:'card-y',repoPath:home,body:'# 지시'});assign(other.key,'q-worker');
 const sends=()=>readLedger(home).filter(e=>e.kind==='send'&&e.transport!=='mailbox');
 try{
  waitForReceiver(home,'p-worker');
  // 재현 조합: --task 없이 --execution만 — 수신 역할의 발령 카드이므로 taskId로 기록한다
  const incident=call('send','p-worker','--execution',mine.key,'카드 지시를 확인하고 수행하라');
  assert.equal(incident.status,0,incident.stderr);
  assert.match(incident.stderr,/발령 카드/);
  const first=sends().at(-1);
  assert.equal(first.taskId,'card-x');assert.equal(first.executionKey,'r/card-x');assert.ok(first.mailId);
  assert.ok(buildWatchScope(store.list(),readLedger(home)).sessions.has('kadan-p-worker'),'감시 범위에 수신 역할 포함');
  // 정상 발령 --task도 같은 연결을 기록한다
  run('send','p-worker','--task','card-x','두 번째 지시');
  const second=sends().at(-1);
  assert.equal(second.taskId,'card-x');assert.equal(second.executionKey,'r/card-x');
  // 충돌: --task와 --execution이 다른 카드 — 전송 전 실패, 부분 우편·부분 원장 없음
  const count=sends().length;
  const clash=call('send','p-worker','--task','card-x','--execution',other.key,'모순된 발령');
  assert.notEqual(clash.status,0);assert.match(clash.stderr,/다릅니다|실패/);
  assert.equal(sends().length,count);
  // 회귀: 답장(--reply-to)과 다른 담당 실행 연결은 taskId를 만들지 않는다
  // 답장은 원본 발신자에게만 간다 — p-worker가 보낸 우편에 사람이 p-worker로 답장하는 형태로 맞춘다
  appendLedger({kind:'start',role:'q-worker',session:'kadan-q-worker',panePid:'4242'},home);
  const outbound=spawnSync(process.execPath,[cli,'send','q-worker','--execution',mine.key,'p-worker가 보낸 질문'],{env:{...env,KADAN_ROLE:'p-worker'},cwd:os.tmpdir(),encoding:'utf8',timeout:10000});
  assert.equal(outbound.status,0,outbound.stderr);
  const outboundMail=readLedger(home).filter(e=>e.kind==='send').at(-1);
  run('send','p-worker','--reply-to',outboundMail.mailId,'--execution',mine.key,'첫 편지에 대한 답장');
  const reply=sends().at(-1);
  assert.equal(reply.taskId,undefined);assert.equal(reply.executionKey,'r/card-x');assert.equal(reply.replyTo,outboundMail.mailId);
  run('send','p-worker','--execution',other.key,'다른 역할의 실행을 참고하라');
  const link=sends().at(-1);
  assert.equal(link.taskId,undefined);assert.equal(link.executionKey,'r/card-y');
  // 없는 실행 주소는 기존처럼 전송 전에 실패한다
  const missing=call('send','p-worker','--execution','r/missing','없는 실행 연결');
  assert.notEqual(missing.status,0);assert.match(missing.stderr,/연결할 실행 없음/);
 }finally{
  spawnSync('tmux',['-L',socket,'kill-session','-t','kadan-p-worker'],{env});
 }
});

test('질문(--expect-reply)은 실행 카드 추론에서 빠지고 taskId·dispatch·대기 해제를 만들지 않는다',{skip:spawnSync('tmux',['-V']).status!==0},()=>{
 for(const backend of ['sqlite']){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'kadan-exec-question-'));
  if(backend==='sqlite'){createDatabase(home);writeStorageMarker(home,'sqlite');}
  const store=new CardStore(home);
  const socket=path.basename(home),env={...process.env,KADAN_HOME:home,KADAN_SOCKET:socket,KADAN_WINDOW:'none',KADAN_FLOOR:'tmux',KADAN_ROLE:''};
  const call=(...args)=>spawnSync(process.execPath,[cli,...args],{env,cwd:os.tmpdir(),encoding:'utf8',timeout:10000});
  const run=(...args)=>{const r=call(...args);assert.equal(r.status,0,r.stderr);return r;};
  const receiver=path.join(home,'codex.mjs');
  fs.writeFileSync(receiver,"import fs from 'node:fs';import path from 'node:path';const prompt=()=>process.stdout.write('\\x1b[2J\\x1b[H› ');prompt();process.stdin.on('data',b=>{fs.appendFileSync(path.join(process.env.KADAN_HOME,process.env.KADAN_ROLE+'.received'),b);prompt();});fs.writeFileSync(path.join(process.env.KADAN_HOME,process.env.KADAN_ROLE+'.ready'),'ready');\n");
  const harness=path.join(home,'codex');
  fs.writeFileSync(harness,`#!/bin/sh\nexec ${quote(process.execPath)} ${quote(receiver)} "$@"\n`);fs.chmodSync(harness,0o755);
  run('start','q-worker','--hidden','--cmd',`${quote(harness)} --model test-model`);
  const card=store.create({repo:'r',id:`q-${backend}`,repoPath:home,body:'# 지시'});
  store.update(card.key,{status:'assigned',role:'q-worker',board:'q',scope:'시험 범위',...rally},{revision:1,note:'배정'});
  try{
   waitForReceiver(home,'q-worker');
   // 명시 발령 뒤 작업자가 유효 waiting으로 전환하면 감시 범위에서 빠진다
   run('send','q-worker','--task',card.id,'작업을 시작하라');
   const waiting=store.update(card.key,{activity:'waiting'},{revision:store.get(card.key).revision,note:'작업자 대기',noteKind:'progress',by:'q-worker'});
   assert.equal(waiting.activity,'waiting');
   assert.ok(!buildWatchScope(store.list(),readLedger(home)).sessions.has('kadan-q-worker'),`${backend}: waiting인데 감시 범위에 남아 있다`);
   // 질문은 실행 주소 + 답변 요청이다 — 발령으로 오인하면 안 된다
   const question=call('send','q-worker','--execution',card.key,'--expect-reply','진행 상황을 알려주세요');
   assert.equal(question.status,0,question.stderr);
   const qmail=readLedger(home).filter(e=>e.kind==='send').at(-1);
   assert.equal(qmail.expectReply,true);
   assert.equal(qmail.executionKey,card.key);
   assert.equal(qmail.taskId,undefined,`${backend}: 질문에 taskId가 생겼다`);
   assert.equal(readTaskLedger(home).some(e=>e.mailId===qmail.mailId),false,`${backend}: 질문이 작업 원장에 dispatch를 남겼다`);
   assert.ok(!buildWatchScope(store.list(),readLedger(home)).sessions.has('kadan-q-worker'),`${backend}: 질문이 waiting을 해제해 감시 범위를 깨웠다`);
  }finally{
   spawnSync('tmux',['-L',socket,'kill-session','-t','kadan-q-worker'],{env});
  }
 }
});

test('추론된 taskId도 resolveWorkMail의 기존 발령 검사를 그대로 통과한다',()=>{
 const {home,store,assign}=fixture();
 const c=store.create({repo:'r',id:'card-z',repoPath:home,body:'# 지시'});assign(c.key,'p-worker');
 const inferred=inferDispatchTask(home,{executionKey:c.key,role:'p-worker'});
 assert.deepEqual(resolveWorkMail(home,{taskId:inferred,executionKey:c.key}),{executionKey:'r/card-z'});
 // 추론된 taskId와 같은 값을 직접 주면 업무 연결까지 채운다(기존 동작)
 const works=new WorkStore(home);
 let work=works.create({key:'r/w',title:'업무',goal:'결과',scope:'전체',acceptance:'확인',owner:'p-boss',repoPath:home,board:'p'});
 works.change(work.key,'link',{execution:c.key,phase:'implementation',round:1},{revision:work.revision,note:'연결'});
 assert.deepEqual(resolveWorkMail(home,{taskId:inferred,executionKey:c.key}),{workKey:'r/w',executionKey:'r/card-z'});
});
