import {sendWatchMessage,sendWatchNudge} from '../src/commands/watch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {guardedSend,sendWatchMailReminder} from '../src/cli.mjs';
import {FAILURE_FALLBACK,MailWatch} from '../src/watch-mail.mjs';
import {runWatch} from '../src/watch-runner.mjs';
import {waitingWithoutAsking} from '../src/watch-report.mjs';
import {observationContext} from '../src/watch-supervisor-health.mjs';
import {createProcessCollections} from '../src/process-collections.mjs';
import {attachWatchLedgerHandle,createWatchLedgerHandle,watchLedgerFold} from '../src/watch-ledger-handle.mjs';
import {watchFolds} from '../src/watch-collection.mjs';
import {MAIL_RULE} from '../src/mail-rule.mjs';
import {Mailbox} from '../src/mailbox.mjs';
import {readMailLedger} from '../src/ledger.mjs';

const at = n => new Date(n).toISOString();
const question = (mailId, more={}) => ({kind:'send',mailId,role:'worker',by:'boss',t:at(0),expectReply:true,...more});
function fixture(mails=[question('q')]) {
  const entries=[{kind:'start',role:'worker',session:'kadan-worker',panePid:1,t:at(0)},...mails];
  const f={entries,cards:[],works:[],sent:[],records:[],now:300000,
    live:[{session:'kadan-worker',alive:true,pid:1}],hook:null};
  f.floor={list:()=>f.live,read:()=> '›'};
  f.record=e=>{f.records.push(e);f.entries.push(e);f.hook?.(e);};
  f.send=(...args)=>f.sent.push(args);
  f.create=()=>new MailWatch({record:e=>f.record(e),send:(...args)=>f.send(...args)});
  f.tick=(watch=f.create())=>watch.tick({entries:[...f.entries],cards:f.cards,works:f.works,now:f.now,
    floor:f.floor,readEntries:()=>[...f.entries],readCards:()=>f.cards,readWorks:()=>f.works});
  return f;
}

test('5분 유예 뒤 역할별 묶음 한 번, 재시작 뒤 중복 없음',()=>{
  const f=fixture([question('q'),question('other')]);
  f.now=299999;f.tick();assert.equal(f.sent.length,0);
  f.now=300000;f.tick();assert.equal(f.sent.length,1);
  assert.equal(f.sent[0][2],1);assert.match(f.sent[0][1],/^\[감시sh\] 미확인 우편 2건\n보낸이: boss\n받는이: worker\n/);
  assert(f.sent[0][1].length<1000);
  assert.equal(f.records.filter(e=>e.action==='reserved').length,2);
  f.tick();assert.equal(f.sent.length,1);
});

test('ack만 미확인 제외: read-final과 질문 취소는 읽음으로 추정하지 않음',()=>{
  const f=fixture([question('ack'),question('answer'),question('cancel')]);
  f.entries.push({kind:'mail-read',mailId:'ack',role:'worker',by:'worker'},
    question('reply',{role:'boss',by:'worker',replyTo:'answer',replyFinal:true,expectReply:false,notificationOnly:true}),
    {kind:'mail-cancel',mailId:'cancel',role:'worker',by:'boss'});
  f.tick();assert.equal(f.sent.length,1);assert.match(f.sent[0][1],/2건/);
  assert.deepEqual(f.records.filter(e=>e.action==='reserved').map(e=>e.mailId),['answer','cancel']);
});

test('알림 자체와 자동 완료 우편·발령 우편 제외, 일반 최종 터미널 통지 유지',()=>{
  // 발령 우편(taskId)은 ack 안내가 없어 재알림하지 않는다 — 미착수는 시작보고누락이 잡는다(2026-10-05).
  const f=fixture([question('notification',{notificationOnly:true}),
    question('completion',{systemGenerated:'task-completion'}),
    question('reminder',{systemGenerated:'watch-mail-reminder'}),
    question('dispatch',{expectReply:false,taskId:'task'}),
    question('final',{replyFinal:true})]);
  f.tick();assert.deepEqual(f.records.filter(e=>e.action==='reserved').map(e=>e.mailId),['final']);
});

test('현재 세션 생존과 시작 PID가 맞아야 함; 사용자나 종료 역할은 깨우지 않음',()=>{
  for(const mode of ['dead','mismatch','missing-start','stopped','user']) {
    const f=fixture();
    if(mode==='dead')f.live[0].alive=false;
    if(mode==='mismatch')f.live[0].pid=2;
    if(mode==='missing-start')f.entries.shift();
    if(mode==='stopped')f.entries.push({kind:'stop',role:'worker'});
    if(mode==='user')f.entries[1].role='@user';
    f.tick();assert.equal(f.sent.length,0,mode);assert.equal(f.records.length,0,mode);
  }
});

test('연결 업무가 hold/done/cancelled면 제외, 카드 없는 질문은 포함',()=>{
  for(const status of ['hold','done','cancelled']) {
    const f=fixture([question('linked',{workKey:'r/w'}),question('execution',{executionKey:'r/e'}),question('plain')]);
    f.works=[{key:'r/w',status,executions:[{key:'r/e'}]}];
    f.tick();assert.deepEqual(f.records.filter(e=>e.action==='reserved').map(e=>e.mailId),['plain']);
  }
});

test('예약 쓰기 실패면 전송하지 않고 중단 뒤 남은 예약도 재전송하지 않음',()=>{
  const f=fixture();f.record=()=>{throw Error('record unavailable');};
  assert.throws(()=>f.tick(),/record unavailable/);assert.equal(f.sent.length,0);
  const stopped=fixture();stopped.entries.push({kind:'watch-mail-reminder',action:'reserved',role:'worker',mailId:'q'});
  stopped.tick();assert.equal(stopped.sent.length,0);
});

test('임시 DB로 옮겨도 예약 기록 실패의 기억과 오래된 중복 방지를 유지한다', t => {
  const f = fixture(), collections = createProcessCollections({maxEntries:1});
  t.after(() => collections.close());
  const watch = new MailWatch({collections, record:e => f.record(e), send:(...args) => f.send(...args)});
  watch.reserved.add('old-one');watch.reserved.add('old-two');
  assert.equal(collections.info().storage, 'temporary');
  f.record = () => {throw Error('record unavailable');};
  assert.throws(() => f.tick(watch), /record unavailable/);
  f.record = e => {f.records.push(e);f.entries.push(e);};
  f.tick(watch);assert.equal(f.sent.length, 0);
  assert(watch.reserved.has('old-one'));
  assert.equal(watch.reserved.size, 3);
});

test('예약 중 들어온 ack와 마지막 생존 검사 중 들어온 ack 제외',()=>{
  for(const where of ['reserve','floor']) {
    const f=fixture([question('q'),question('other')]);let reads=0;
    const ack=()=>f.entries.push({kind:'mail-read',mailId:'q',role:'worker',by:'worker'});
    if(where==='reserve')f.hook=e=>{if(e.action==='reserved'&&e.mailId==='q')ack();};
    if(where==='floor')f.floor.list=()=>{if(++reads===2)ack();return f.live;};
    f.tick();assert.equal(f.sent.length,1);assert.match(f.sent[0][1],/1건/);
    assert.equal(f.records.find(e=>e.action==='result'&&e.mailId==='q').delivery,'not-sent');
  }
});

test('예약 뒤 모두 ack 또는 PID 변경이면 전송 안 함',()=>{
  for(const mode of ['ack','pid','stop']) {
    const f=fixture();f.hook=e=>{if(e.action!=='reserved')return;
      if(mode==='ack')f.entries.push({kind:'mail-read',mailId:'q',role:'worker',by:'worker'});
      if(mode==='pid')f.live[0].pid=2;
      if(mode==='stop')f.entries.push({kind:'stop',role:'worker'});
    };
    f.tick();assert.equal(f.sent.length,0);assert.equal(f.records.at(-1).delivery,'not-sent');
  }
});

test('전달 실패/불명확 결과 기록, 재시작 재전송 안 함',()=>{
  for(const delivery of ['not-sent','unknown']) {
    const f=fixture();let attempts=0;
    f.send=()=>{attempts++;throw Object.assign(Error('transport failure'),{delivery});};
    f.tick();assert.equal(f.records.at(-1).delivery,delivery);
    assert.match(f.records.at(-1).reason,/transport failure/);
    f.tick();assert.equal(attempts,1);
  }
});

test('마지막 원장 재조회 실패도 관찰 가능한 not-sent로 남김',()=>{
  const f=fixture();
  f.create().tick({entries:f.entries,cards:[],works:[],now:f.now,floor:f.floor,
    readEntries:()=>{throw Error('read failed');},readCards:()=>[],readWorks:()=>[]});
  assert.equal(f.sent.length,0);assert.equal(f.records.at(-1).delivery,'not-sent');
});

test('runWatch question-only 역할은 우편만 알리고 작업 AI 대상에 넣지 않음, callback 없으면 비활성',async()=>{
  for(const enabled of [true,false]) {
    const f=fixture();const controller=new AbortController();let cycles=0;
    await runWatch({floor:f.floor,readEntries:()=>[...f.entries],readCards:()=>[],readWorks:()=>[],
      sendMailReminder:enabled?f.send:null,record:f.record,sendAlert:()=>{},
      intervalMs:1000,stallN:100,routes:new Map(),now:()=>f.now,spawn:()=>({status:0,stdout:String(process.pid)}),
      signal:controller.signal,print:()=>{},sleep:async()=>{if(++cycles===2)controller.abort();}});
    assert.equal(f.sent.length,enabled?1:0);
    assert.deepEqual(f.records.find(e=>e.kind==='watch-scope').sessions,[]);
    assert.equal(f.records.some(e=>e.kind==='watch-ai-request'),false);
  }
});

test('현재 실행의 waiting 질문만 정상 대기로 인정',()=>{
  const cards=[{id:'a',key:'r/a'},{id:'b',key:'r/b'}];
  const dispatch={kind:'send',role:'worker',by:'boss',taskId:'a',executionKey:'r/a',t:at(0)};
  const ask=question('ask',{role:'boss',by:'worker',executionKey:'r/a',t:at(100)});
  const waiting=entries=>waitingWithoutAsking(entries,{role:'worker',taskId:'a'},cards);
  assert.equal(waiting([dispatch,ask]),false);
  assert.equal(waiting([dispatch,{...ask,replyTo:'older'}]),false);
  for (const allowed of [{expectReply:true},{replyTo:'older'}]) {
    assert.equal(waiting([{...dispatch,...allowed}]),true);
    assert.equal(waiting([{...dispatch,...allowed},ask]),false);
  }
  for(const extra of [{expectReply:false},{executionKey:'r/b'},{replyFinal:true}])
    assert.equal(waiting([dispatch,{...ask,...extra}]),true);
  assert.equal(waiting([ask,dispatch]),true);
  assert.equal(waiting([dispatch,ask,{...dispatch,t:at(200)}]),true);
  assert.equal(waiting([dispatch,ask,{kind:'mail-read',mailId:'ask',role:'boss',by:'boss'}]),false);
  assert.equal(waiting([dispatch,ask,{kind:'mail-cancel',mailId:'ask',role:'boss',by:'worker'}]),true);
  assert.equal(waiting([dispatch,ask,question('answer',{role:'worker',by:'boss',executionKey:'r/a',replyTo:'ask',replyFinal:true})]),true);
});

test('과거 taskId-only 질문의 최종답장은 주소 정규화 뒤에도 answered로 보존',()=>{
  const cards=[{id:'a',key:'r/a'}];
  const entries=[{kind:'send',role:'worker',by:'boss',taskId:'a',t:at(0)},
    question('ask',{role:'boss',by:'worker',taskId:'a',t:at(100)}),
    question('answer',{role:'worker',by:'boss',expectReply:false,replyFinal:true,replyTo:'ask',t:at(200)})];
  assert.equal(waitingWithoutAsking(entries,{role:'worker',taskId:'a'},cards),true);
  const context=observationContext('worker',{alive:true},entries,cards,[]);
  assert.equal(context.recentMail.find(e=>e.mailId==='ask').replyStatus,'answered');
});

test('감시AI recentMail에 읽음·답변·전달 상태와 현재 주소 포함',()=>{
  const entries=[question('q',{transport:'mailbox'}),{kind:'mail-read',mailId:'q',role:'worker',by:'worker'},
    {kind:'done',role:'worker',taskId:'task',result:'ok'},
    question('completion',{systemGenerated:'task-completion',notificationOnly:true,completion:true})];
  const context=observationContext('worker',{alive:true,pid:1,expectedPid:1},entries,[],[]);
  const mail=context.recentMail[0];
  assert.equal(mail.transport,'mailbox');assert.equal(mail.read,true);assert.equal(mail.replyStatus,'waiting');
  assert.equal(mail.expectReply,true);assert.equal(mail.replyFinal,false);
  assert.equal(mail.currentRecipient,'worker');assert.equal(mail.currentSender,'boss');
  assert.equal(context.recentTaskEvents[0].kind,'done');assert.equal(context.recentTaskEvents[0].result,'ok');
  assert.equal(context.recentMail[1].completion,true);
  assert.equal(context.recentMail[1].notificationOnly,true);
  assert.equal(context.recentMail[1].systemGenerated,'task-completion');
});

test('후임은 원문 주소 보존한 우편 알림을 별도로 받고 선임은 더 깨우지 않음',()=>{
  const f=fixture();f.tick();assert.equal(f.sent.length,1);
  f.entries.push({kind:'handover',phase:'transferred',handoverId:'h',from:'worker',to:'next',taskIds:[],t:at(300001)},
    {kind:'start',role:'next',session:'kadan-next',panePid:2,t:at(300002)});
  f.live.push({session:'kadan-next',alive:true,pid:2});f.now=300003;
  f.tick();assert.equal(f.sent.length,2);assert.equal(f.sent[1][0],'next');assert.equal(f.sent[1][2],2);
  f.tick();assert.equal(f.sent.length,2);
  const mail=observationContext('next',{alive:true},f.entries,[],[]).recentMail[0];
  assert.equal(mail.to,'worker');assert.equal(mail.currentRecipient,'next');
});

test('인계한 실행과 미종결 질문의 현재 발신 책임으로 대기 판정',()=>{
  const cards=[{id:'a',key:'r/a'}];
  const entries=[{kind:'send',role:'worker',by:'boss',taskId:'a',t:at(0)},
    question('ask',{role:'boss',by:'worker',executionKey:'r/a',t:at(100)}),
    {kind:'handover',phase:'transferred',handoverId:'h',from:'worker',to:'next',taskIds:['a'],t:at(200)}];
  assert.equal(waitingWithoutAsking(entries,{role:'next',taskId:'a'},cards),false);
  entries.push({kind:'send',role:'next',by:'boss',taskId:'a',t:at(300)});
  assert.equal(waitingWithoutAsking(entries,{role:'next',taskId:'a'},cards),true);
});

test('runWatch 실제 알림 뒤 화면 기준선 흡수, 결과 저장 실패에도 전달된 화면 흡수',async()=>{
  for(const failResult of [false,true]) {
    const f=fixture();const controller=new AbortController(),events=[];
    f.entries.push({kind:'send',role:'worker',taskId:'a',t:at(0)});
    f.cards=[{id:'a',key:'r/a',role:'worker',status:'assigned',workType:'execution'}];
    f.floor.read=()=>{events.push(f.sent.length?'read-after':'read-before');return f.sent.length?'notice':'original';};
    await runWatch({floor:f.floor,readEntries:()=>[...f.entries],readCards:()=>f.cards,readWorks:()=>[],
      sendMailReminder:(...args)=>{events.push('send');f.send(...args);},
      record:e=>{if(failResult&&e.kind==='watch-mail-reminder'&&e.action==='result')throw Error('result unavailable');f.record(e);},
      sendAlert:()=>{},intervalMs:1000,stallN:100,routes:new Map(),now:()=>f.now,
      spawn:()=>({status:0,stdout:String(process.pid)}),signal:controller.signal,print:()=>{},sleep:async()=>controller.abort()});
    assert.deepEqual(events,['read-before','send','read-after']);
    f.tick();assert.equal(f.sent.length,1);
  }
});

test('runWatch 최종 원장 확인에서 ack된 우편은 안 보내고 기록 필터 때문에 사라진 일반 우편은 유지',async()=>{
  const f=fixture([question('ack'),question('conflicting',{taskId:'a',executionKey:'other/a'})]);
  f.cards=[{id:'a',key:'r/a',role:'worker',status:'assigned'}];
  f.hook=e=>{if(e.kind==='watch-mail-reminder'&&e.action==='reserved'&&e.mailId==='ack')
    f.entries.push({kind:'mail-read',mailId:'ack',role:'worker',by:'worker'});};
  const controller=new AbortController();
  await runWatch({floor:f.floor,readEntries:()=>[...f.entries],readCards:()=>f.cards,readWorks:()=>[],
    sendMailReminder:f.send,record:f.record,sendAlert:()=>{},intervalMs:1000,stallN:100,routes:new Map(),now:()=>f.now,
    spawn:()=>({status:0,stdout:String(process.pid)}),signal:controller.signal,print:()=>{},sleep:async()=>controller.abort()});
  assert.equal(f.sent.length,1);assert.match(f.sent[0][1],/1건/);
  assert.equal(f.records.find(e=>e.action==='result'&&e.mailId==='ack').delivery,'not-sent');
  assert.equal(f.records.find(e=>e.action==='result'&&e.mailId==='conflicting').delivery,'sent');
});

test('우편 예약/결과 저장·전달 실패는 주기 ok=false와 시스템 근거에 반영',async()=>{
  for(const failure of ['reserved','result','delivery']) {
    const f=fixture(),controller=new AbortController();
    await runWatch({floor:f.floor,readEntries:()=>[...f.entries],readCards:()=>[],readWorks:()=>[],
      sendMailReminder:(...args)=>{if(failure==='delivery')throw Error('ambiguous transport');f.send(...args);},
      record:e=>{if(e.kind==='watch-mail-reminder'&&e.action===failure)throw Error('store unavailable');f.record(e);},
      sendAlert:()=>{},intervalMs:1000,stallN:100,routes:new Map(),now:()=>f.now,
      spawn:()=>({status:0,stdout:String(process.pid)}),signal:controller.signal,print:()=>{},sleep:async()=>controller.abort()});
    assert.equal(f.records.find(e=>e.kind==='watch-cycle').ok,false,failure);
    assert(f.records.some(e=>e.kind==='watch-mail-reminder'&&(failure==='delivery'?e.delivery==='unknown':e.action==='error')));
  }
});

test('실제 guardedSend 알림 전달 뒤 저장 실패: sent·실패사유·화면 흡수 보존, 재전송 없음',async()=>{
  for (const mode of ['direct','runner','runner-result-failure']) {
    const f=fixture(),events=[];
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'kadan-watch-mail-sent-'));
    const floor={...f.floor,name:'fake',alive:()=>true,pid:()=> '1',
      send:(...args)=>{events.push('send');f.sent.push(args);return {};},
      read:()=>{events.push(f.sent.length?'read-after':'read-before');return f.sent.length?'notice':'original';}};
    const send=(role,message,pid)=>sendWatchMailReminder(role,message,pid,{
      selectedFloor:floor,readStart:()=>({panePid:1}),
      send:options=>guardedSend({...options,env:{KADAN_HOME:home},readEntries:()=>f.entries,
        saveBody:()=>{},record:()=>{throw Error('send ledger unavailable');}}),
    });
    if(mode==='direct') {
      const watch=new MailWatch({record:f.record,send});
      assert.deepEqual([...f.tick(watch)],['worker']);
      assert.equal(watch.failed,true);
    } else {
      f.entries.push({kind:'send',role:'worker',taskId:'a',t:at(0)});
      f.cards=[{id:'a',key:'r/a',role:'worker',status:'assigned',workType:'execution'}];
      const controller=new AbortController();
      await runWatch({floor,readEntries:()=>[...f.entries],readCards:()=>f.cards,readWorks:()=>[],
        sendMailReminder:send,record:e=>{
          if(mode==='runner-result-failure'&&e.kind==='watch-mail-reminder'&&e.action==='result')throw Error('result ledger unavailable');
          f.record(e);
        },sendAlert:()=>{},intervalMs:1000,stallN:100,routes:new Map(),now:()=>f.now,
        spawn:()=>({status:0,stdout:String(process.pid)}),signal:controller.signal,print:()=>{},sleep:async()=>controller.abort()});
      // 보내기 전 읽기는 두 번이다: 순회의 화면 관찰, 그리고 감시기 전송 직전의 사람 선택 창 확인(commands/watch.mjs assertNoChoiceDialog).
      assert.deepEqual(events,['read-before','read-before','send','read-after']);
      assert.equal(f.records.find(e=>e.kind==='watch-cycle').ok,false);
    }
    if(mode!=='runner-result-failure') {
      const result=f.records.find(e=>e.kind==='watch-mail-reminder'&&e.action==='result');
      assert.equal(result.delivery,'sent');assert.equal(result.reason,'send ledger unavailable');
    }
    f.tick();assert.equal(f.sent.length,1,mode);
  }
});

test('사람 입력·대화 중이면 예약 전에 보류하고, 같은 보류는 한 번만 기록한 뒤 풀리면 한 번 보낸다',()=>{
  const f=fixture();let hold={code:'KADAN_HUMAN_ACTIVE',message:'알림 보류: 사람이 이 창에서 최근 입력함'};
  const watch=new MailWatch({record:e=>f.record(e),send:(...args)=>f.send(...args),hold:()=>hold});
  f.tick(watch);f.tick(watch);
  assert.equal(f.sent.length,0);
  assert.equal(f.records.filter(e=>e.kind==='watch-mail-held').length,1);
  assert.equal(f.records.filter(e=>e.kind==='watch-mail-reminder').length,0);
  hold=null;f.tick(watch);f.tick(watch);
  assert.equal(f.sent.length,1);
});

test('확인 뒤 붙여넣기 전에 사람 입력이 생기면 예약을 풀고 재시작 뒤에도 다시 시도한다',()=>{
  const f=fixture();
  f.send=()=>{const error=new Error('알림 보류: 미제출 입력이 있음');error.code='KADAN_PANE_INPUT_PENDING';error.delivery='not-sent';throw error;};
  f.tick();
  assert.equal(f.records.filter(e=>e.action==='result'&&e.held===true).length,1);
  f.send=(...args)=>f.sent.push(args);
  f.tick();
  assert.equal(f.sent.length,1);
  f.tick();assert.equal(f.sent.length,1);
});

test('살아 있지 않은 수신자가 많아도 세션 목록은 주기당 한 번만 읽는다',()=>{
  const f=fixture(['a','b','c'].map(r=>question(`q-${r}`,{role:r})));
  let lists=0;const list=f.floor.list;f.floor.list=()=>{lists++;return list();};
  f.tick();
  assert.equal(lists,1);assert.equal(f.sent.length,0);assert.equal(f.records.length,0);
});

test('대상은 한 번 읽은 목록으로 고르고, 전송 직전에는 목록을 새로 읽어 세션이 사라졌으면 보내지 않는다',()=>{
  {const f=fixture();let lists=0;const list=f.floor.list;f.floor.list=()=>{lists++;return list();};
   f.tick();assert.equal(lists,2);assert.equal(f.sent.length,1);}
  {const f=fixture();let lists=0;f.floor.list=()=>++lists===1?f.live:[];
   f.tick();assert.equal(f.sent.length,0);
   assert.deepEqual(f.records.filter(e=>e.action==='result').map(e=>[e.delivery,e.reason]),[['not-sent','state-changed']]);}
});


test('일반 경보·감시 보고·유휴 알림·우편 깨움 모두 같은 입력 보호를 요청한다',()=>{
 const calls=[];
 const options={selectedFloor:{name:'herdr'},readStart:()=>({panePid:7}),send:e=>calls.push(e)};
 sendWatchMessage('super','경보',options);
 sendWatchNudge('super','유휴',options);
 sendWatchMailReminder('super','우편',7,options);
 assert.equal(calls.length,3);
 for(const call of calls){
  assert.equal(call.notificationOnly,true);
  assert.deepEqual(call.notificationGuard,{humanIdleMs:30_000});
 }
});

const stored = (mailId, more={}) => question(mailId, {transport:'mailbox',...more});

test('저장 전용 우편(키 전달 기록 없음)은 유예 없이 다음 주기에 한 번만 알린다',()=>{
  const f=fixture([stored('s')]);
  f.now=60000;f.tick();
  assert.equal(f.sent.length,1);assert.match(f.sent[0][1],/1건/);
  f.now=120000;f.tick();assert.equal(f.sent.length,1);
});

test('키로 전달된 일반 우편은 5분 유예 유지',()=>{
  const f=fixture([question('k',{keyDelivery:'sent'})]);
  f.now=299999;f.tick();assert.equal(f.sent.length,0);
  f.now=300000;f.tick();assert.equal(f.sent.length,1);
});

test('저장 전용이어도 keyDelivery가 남은 우편은 5분 유예로 돌아간다',()=>{
  const f=fixture([stored('sk',{keyDelivery:'sent'})]);
  f.now=60000;f.tick();assert.equal(f.sent.length,0);
  f.now=300000;f.tick();assert.equal(f.sent.length,1);
});

test('저장 전용 우편도 일반 역할이 비서·사람에게 보낸 것은 유예 0으로 보지 않는다',()=>{
  for(const role of ['비서','@user']) {
    const f=fixture([stored('s',{role})]);
    f.entries.push({kind:'start',role,session:`kadan-${role}`,panePid:2,t:at(0)});
    f.live.push({session:`kadan-${role}`,alive:true,pid:2});
    f.now=60000;f.tick();assert.equal(f.sent.length,0,role);
  }
});

test('저장 전용 우편도 사람 입력 중이면 보류하고 받는 세션이 없으면 보내지 않는다',()=>{
  const f=fixture([stored('s')]);f.now=60000;
  const watch=new MailWatch({record:e=>f.record(e),send:(...args)=>f.send(...args),hold:()=>({code:'KADAN_HUMAN_ACTIVE',message:'보류'})});
  f.tick(watch);assert.equal(f.sent.length,0);
  assert.equal(f.records.filter(e=>e.kind==='watch-mail-held').length,1);
  const g=fixture([stored('s')]);g.now=60000;g.live.length=0;
  g.tick();assert.equal(g.sent.length,0);assert.equal(g.records.length,0);
});

test('저장 전용 우편은 보낸 직후 연결 업무가 done/cancelled로 닫혀도 한 번 알린다 (retire_ooo 246c6a15·fefff233)',()=>{
  for(const status of ['done','cancelled']) {
    const f=fixture([stored('s',{workKey:'r/w'}),stored('e',{executionKey:'r/e'})]);
    f.works=[{key:'r/w',status,executions:[{key:'r/e'}]}];
    f.now=60000;f.tick();
    assert.equal(f.sent.length,1,status);assert.match(f.sent[0][1],/2건/);
    f.now=120000;f.tick();assert.equal(f.sent.length,1,status);
  }
});

test('저장 전용 우편도 일시정지(hold) 업무·읽음·이전 세대는 계속 제외하고 키로 전달된 우편은 닫힌 업무에서 제외',()=>{
  const hold=fixture([stored('h',{workKey:'r/w'})]);
  hold.works=[{key:'r/w',status:'hold',executions:[]}];
  hold.now=60000;hold.tick();assert.equal(hold.sent.length,0);
  const read=fixture([stored('r',{workKey:'r/w'})]);
  read.works=[{key:'r/w',status:'done',executions:[]}];
  read.entries.push({kind:'mail-read',mailId:'r',role:'worker',by:'worker'});
  read.now=60000;read.tick();assert.equal(read.sent.length,0);
  const old=fixture([stored('o',{workKey:'r/w'})]);
  old.works=[{key:'r/w',status:'done',executions:[]}];
  old.entries.push({kind:'stop',role:'worker',t:at(10)},{kind:'start',role:'worker',session:'kadan-worker',panePid:2,t:at(20)});
  old.live[0].pid=2;
  old.now=60000;old.tick();assert.equal(old.sent.length,0);
  const keyed=fixture([stored('k',{workKey:'r/w',keyDelivery:'sent'})]);
  keyed.works=[{key:'r/w',status:'done',executions:[]}];
  keyed.now=300000;keyed.tick();assert.equal(keyed.sent.length,0);
});

test('저장 전용 우편이 닫힌 업무에 걸려도 보류 뒤 재시도한다',()=>{
  const f=fixture([stored('s',{workKey:'r/w'})]);
  f.works=[{key:'r/w',status:'done',executions:[]}];f.now=60000;
  let held=true;
  const watch=new MailWatch({record:e=>f.record(e),send:(...args)=>f.send(...args),
    hold:()=>held?{code:'KADAN_HUMAN_ACTIVE',message:'보류'}:null});
  f.tick(watch);assert.equal(f.sent.length,0);
  held=false;f.tick(watch);assert.equal(f.sent.length,1);
});

test('닫힌 업무에 걸린 슈퍼끼리 peer 저장 우편은 계속 제외한다 (main 동작 유지)',()=>{
  const parents=new Map([['worker','@user'],['boss','@user']]);
  for(const status of ['done','cancelled']) {
    const f=fixture([stored('p',{workKey:'r/w'})]);
    f.works=[{key:'r/w',status,executions:[]}];f.now=60000;
    f.create().tick({entries:[...f.entries],cards:f.cards,works:f.works,now:f.now,floor:f.floor,
      readEntries:()=>[...f.entries],readCards:()=>f.cards,readWorks:()=>f.works,parents});
    assert.equal(f.sent.length,0,status);
  }
});

// ── 옛 규칙 우편의 state-changed 예약 풀기(TODO-755) ─────────────────────────
// 복원 경로 네 가지: 같은 감시기·재시작을 배열 계산(폴백)과 접힌 상태(reminders)로 각각 본다.
const RESTORE = [];
for (const restart of [false,true]) for (const folded of [false,true]) RESTORE.push({restart,folded});
function legacyFixture(role, {restart,folded}) {
  const mail=question('q',{role,workKey:'r/w',...(role==='비서'?{transport:'mailbox',mailRule:MAIL_RULE}:{})});
  const f=fixture([mail]);
  if(role!=='worker') {
    f.entries.unshift({kind:'start',role,session:`kadan-${role}`,panePid:1,t:at(0)});
    f.live=[{session:`kadan-${role}`,alive:true,pid:1}];
  }
  f.works=[{key:'r/w',status:'open',executions:[]}];
  const collect=()=>{
    const entries=[...f.entries];
    if(folded) {
      attachWatchLedgerHandle(entries,createWatchLedgerHandle({view:'raw',generation:1,position:entries.length,
        count:entries.length,states:watchFolds.seed('raw',entries)}));
      assert(watchLedgerFold(entries,'reminders'));
    }
    return entries;
  };
  let watch=f.create();
  // race: 고른 뒤 전송 직전 다시 읽기에서만 보이는 상태를 만든다.
  f.cycle=(race=null)=>{
    if(restart)watch=f.create();
    let lists=0;
    const floor={...f.floor,list:()=>++lists>1&&race?.live?race.live:f.live};
    watch.tick({entries:collect(),cards:f.cards,works:f.works,now:f.now,floor,
      readEntries:()=>{race?.beforeRead?.();return collect();},
      readCards:()=>f.cards,readWorks:()=>race?.works??f.works,signal:race?.signal});
    f.now+=60_000;
    return watch;
  };
  f.reminders=()=>f.records.filter(e=>e.kind==='watch-mail-reminder').map(e=>e.action==='result'?e.delivery:e.action);
  return f;
}
const RACES = {
  hold:()=>({works:[{key:'r/w',status:'hold',executions:[]}]}),
  pid:f=>({live:f.live.map(e=>({...e,pid:2}))}),
  // 묶음 시작 검사(첫 읽기)는 지나고 전송 직전 검사(두 번째 읽기)에서 멈춘다.
  aborted:()=>{let reads=0;return {signal:{get aborted(){return ++reads>1;}}};},
};
for(const role of ['비서','worker']) for(const mode of RESTORE) for(const [name,race] of Object.entries(RACES))
  test(`옛 규칙 우편: ${name}로 state-changed면 상태가 돌아온 다음 주기에 한 번 알린다 (${role}, `+
    `${mode.restart?'재시작':'같은 감시기'}, ${mode.folded?'접힘':'폴백'})`,()=>{
    const f=legacyFixture(role,mode);
    f.cycle(race(f));
    assert.equal(f.sent.length,0);
    assert.deepEqual(f.records.filter(e=>e.action==='result').map(e=>[e.delivery,e.reason]),
      [['not-sent','state-changed']]);
    if(name==='hold') {
      f.works=RACES.hold().works;f.cycle();assert.equal(f.sent.length,0,'보류 중에는 조용하다');
      f.works=[{key:'r/w',status:'open',executions:[]}];
    }
    f.cycle();assert.equal(f.sent.length,1);
    f.cycle();f.cycle();assert.equal(f.sent.length,1,'보낸 뒤에는 다시 알리지 않는다');
    assert.deepEqual(f.reminders(),['reserved','not-sent','reserved','sent']);
  });

const eachLegacy = run => {
  for(const role of ['비서','worker']) for(const mode of RESTORE) run(role,mode,`${role} ${JSON.stringify(mode)}`);
};
const failWith = (f,error) => {let attempts=0;f.send=()=>{attempts++;throw error;};return ()=>attempts;};

test('옛 규칙 우편: state-changed가 순회마다 되풀이돼도 원장은 두 줄이고 풀리면 한 번만 보낸다',()=>{
  eachLegacy((role,mode,label)=>{
    for(const [name,race] of Object.entries(RACES)) {
      const f=legacyFixture(role,mode),why=`${label} ${name}`;
      for(let i=0;i<20;i++)f.cycle(race(f));
      assert.deepEqual(f.reminders(),['reserved','not-sent'],why);
      f.cycle();f.cycle();
      assert.equal(f.sent.length,1,why);
      assert.deepEqual(f.reminders(),['reserved','not-sent','reserved','sent'],why);
    }
  });
});

test('옛 규칙 우편: 재시도 중 죽어 결과 없는 예약이 남으면 다시 보내지 않는다',()=>{
  eachLegacy((role,mode,label)=>{
    const f=legacyFixture(role,mode);
    f.cycle(RACES.hold());
    // 보내기 직전의 예약 줄이 원장에 있는 채로 전송 도중 죽은 모습: 예약 기록 뒤의 결과 기록을 막는다.
    const record=f.record;let reservedBeforeSend=null;
    f.record=e=>{if(e.action==='result')throw Error('killed');record(e);};
    f.send=(...args)=>{reservedBeforeSend=f.reminders().at(-1);f.sent.push(args);};
    assert.throws(()=>f.cycle(),/killed/,label);
    assert.equal(reservedBeforeSend,'reserved',`${label}: 예약은 전송보다 먼저 기록된다`);
    f.record=record;
    for(let i=0;i<3;i++)f.cycle();
    assert.equal(f.sent.length,1,label);
    assert.deepEqual(f.reminders(),['reserved','not-sent','reserved'],label);
  });
});

test('옛 규칙 우편: 전달 불명확과 state-changed가 아닌 오류는 첫 시도든 재시도든 영구 예약이다',()=>{
  const errors=[Object.assign(Error('응답 유실'),{delivery:'unknown'}),
    Object.assign(Error('state-changed'),{delivery:'unknown'}),
    Object.assign(Error('입력 거절'),{delivery:'not-sent'})];
  eachLegacy((role,mode,label)=>{
    for(const error of errors) for(const retry of [false,true]) {
      const f=legacyFixture(role,mode),why=`${label} ${error.message}/${error.delivery} retry=${retry}`;
      if(retry)f.cycle(RACES.hold());
      const attempts=failWith(f,error);
      for(let i=0;i<4;i++)f.cycle();
      assert.equal(attempts(),1,why);
      assert.equal(f.reminders().at(-1),error.delivery,why);
      assert.equal(f.reminders().length,retry?4:2,why);
    }
  });
});

test('옛 규칙 우편: 재시도에서 입력 보호 보류를 만나면 기록하고 풀린 뒤 한 번 보낸다',()=>{
  eachLegacy((role,mode,label)=>{
    const f=legacyFixture(role,mode),send=f.send;
    f.cycle(RACES.hold());
    failWith(f,Object.assign(Error('사람 입력 중'),{code:'KADAN_HUMAN_ACTIVE',delivery:'not-sent'}));
    f.cycle();
    assert.equal(f.records.at(-1).held,true,label);
    f.send=send;f.cycle();f.cycle();
    assert.equal(f.sent.length,1,label);
  });
});

test('옛 규칙 우편: 재시도의 예약 쓰기가 실패하면 보내지 않고 던지며, 저장이 돌아오면 한 번 보낸다',()=>{
  eachLegacy((role,mode,label)=>{
    const f=legacyFixture(role,mode),record=f.record;
    f.cycle(RACES.hold());
    f.record=e=>{if(e.action==='reserved')throw Error('record unavailable');record(e);};
    assert.throws(()=>f.cycle(),/record unavailable/,label);
    assert.equal(f.sent.length,0,label);
    assert.deepEqual(f.reminders(),['reserved','not-sent'],label);
    f.record=record;f.cycle();f.cycle();
    assert.equal(f.sent.length,1,label);
  });
});

// ── 전송 전 다시 읽기 실패(TODO:KDN-TODO-825 4번) ─────────────────────────
// from번째 다시 읽기부터 실패한다. 문장에는 매번 달라지는 말을 섞는다(기록 비교가 문장에 기대지 않아야 한다).
let readFailures=0;
const failReadFrom=(from=1)=>{let reads=0;return {beforeRead:()=>{
  if(++reads>=from)throw Object.assign(Error(`읽기 실패 ${++readFailures}`),{code:'ERR_SQLITE_ERROR'});
}};};

test('옛 규칙 우편: 전송 전 다시 읽기가 한 번 실패하면 다음 주기에 정확히 한 번 알린다',()=>{
  eachLegacy((role,mode,label)=>{
    const f=legacyFixture(role,mode);
    assert.equal(f.cycle(failReadFrom()).failed,true,`${label}: 실패는 감시 오류로 남는다`);
    assert.equal(f.sent.length,0,label);
    f.cycle();assert.equal(f.sent.length,1,label);
    f.cycle();f.cycle();assert.equal(f.sent.length,1,label);
    assert.deepEqual(f.reminders(),['reserved','not-sent','reserved','sent'],label);
    const failed=f.records.find(e=>e.delivery==='not-sent');
    assert.match(failed.detail,/읽기 실패 \d+/,`${label}: 원인 문장이 남는다`);
    assert.deepEqual([failed.reason,failed.preSend],['reread-failed',true],label);
  });
});

test('옛 규칙 우편: 다시 읽기가 순회마다 실패해도 원장은 두 줄이고 풀리면 한 번만 보낸다',()=>{
  eachLegacy((role,mode,label)=>{
    const f=legacyFixture(role,mode);
    for(let i=0;i<20;i++)f.cycle(failReadFrom());
    assert.deepEqual(f.reminders(),['reserved','not-sent'],label);
    // 다른 이유로 못 보낸 순회가 섞여도 늘지 않는다.
    f.cycle(RACES.hold());f.cycle(failReadFrom());f.cycle(RACES.pid(f));
    assert.deepEqual(f.reminders(),['reserved','not-sent'],label);
    f.cycle();f.cycle();
    assert.equal(f.sent.length,1,label);
  });
});

test('옛 규칙 우편: 재시도의 예약을 쓴 뒤 다시 읽기가 실패해도 보내지 않고 예약을 푼다',()=>{
  eachLegacy((role,mode,label)=>{
    const f=legacyFixture(role,mode);
    f.cycle(failReadFrom());
    f.cycle(failReadFrom(2));
    assert.equal(f.sent.length,0,label);
    assert.deepEqual(f.reminders(),['reserved','not-sent','reserved','not-sent'],label);
    f.cycle();f.cycle();
    assert.equal(f.sent.length,1,label);
  });
});

test('옛 규칙 우편: 다시 읽기 실패 뒤 재시도에서 전송을 시작했으면 오류·불명확은 영구 예약이다',()=>{
  const errors=[Object.assign(Error('응답 유실'),{delivery:'unknown'}),Error('표시 없는 오류'),
    Object.assign(Error('입력 거절'),{delivery:'not-sent'})];
  eachLegacy((role,mode,label)=>{
    for(const error of errors) {
      const f=legacyFixture(role,mode);
      f.cycle(failReadFrom());
      const attempts=failWith(f,error);
      for(let i=0;i<4;i++)f.cycle();
      assert.equal(attempts(),1,`${label} ${error.message}`);
      assert.equal(f.reminders().length,4,`${label} ${error.message}`);
    }
  });
});

// 검수 지적 31d167b5-3: 사유 낱말만 보면 전송을 시작한 뒤의 오류를 전송 전 실패로 잘못 풀었다.
test('옛 규칙 우편: 전송을 시작한 뒤의 오류 문장이 reread-failed여도 영구 예약이다',()=>{
  eachLegacy((role,mode,label)=>{
    for(const retry of [false,true]) {
      const f=legacyFixture(role,mode),why=`${label} 재시도 ${retry}`;
      if(retry)f.cycle(failReadFrom());
      const attempts=failWith(f,Object.assign(Error('reread-failed'),{delivery:'not-sent'}));
      for(let i=0;i<4;i++)f.cycle();
      assert.equal(attempts(),1,why);
      const last=f.records.findLast(e=>e.action==='result');
      assert.deepEqual([last.delivery,last.reason,last.preSend],['not-sent','reread-failed',undefined],why);
    }
  });
});

// ── 재시도의 예약 줄을 쓰는 동안 상태가 바뀌는 경우(검수 지적 3cdc5559-1) ──────
// 예약 뒤에 다시 확인하지 않으면 인계한 선임에게도 보내고, 보류·읽은 우편도 보낸다.
const RESTORE_LABEL = mode => `${mode.restart?'재시작':'같은 감시기'}, ${mode.folded?'접힘':'폴백'}`;
const HOLD = [{key:'r/w',status:'hold',executions:[]}], OPEN = [{key:'r/w',status:'open',executions:[]}];
// 다음 재시도의 첫 예약 줄이 원장에 쓰인 직후 한 번만 사건을 넣는다.
const onNextReserve = (f,act) => {f.hook=e=>{if(e.action==='reserved'){f.hook=null;act(e);}};};
const readBy = (role,mailId='q') => ({kind:'mail-read',mailId,role,by:role,t:at(1)});
const linesOf = (f,mailId,role) => f.records.filter(e=>e.kind==='watch-mail-reminder'&&e.mailId===mailId&&
  (!role||e.role===role)).map(e=>e.delivery??e.action);

for(const mode of RESTORE) {
  test(`옛 규칙 재시도: 예약 중 인계되면 선임에게 보내지 않고 후임에게만 한 번 알린다 (${RESTORE_LABEL(mode)})`,()=>{
    const f=legacyFixture('worker',mode);
    f.cycle(RACES.hold());
    onNextReserve(f,()=>{
      f.entries.push(
        {kind:'handover',phase:'transferred',handoverId:'h',from:'worker',to:'next',taskIds:[],t:at(f.now)},
        {kind:'start',role:'next',session:'kadan-next',panePid:2,t:at(f.now+1)});
      f.live=[...f.live,{session:'kadan-next',alive:true,pid:2}];
    });
    f.cycle();assert.equal(f.sent.length,0);
    assert.deepEqual(linesOf(f,'q','worker'),['reserved','not-sent','reserved','not-sent']);
    f.cycle();f.cycle();f.cycle();
    assert.deepEqual(f.sent.map(([to])=>to),['next']);
  });

  for(const role of ['비서','worker']) {
    test(`옛 규칙 재시도: 예약 중 업무가 보류되면 보내지 않고, 다시 열리면 한 번 알린다 (${role}, ${RESTORE_LABEL(mode)})`,()=>{
      const f=legacyFixture(role,mode);
      f.cycle(RACES.hold());
      onNextReserve(f,()=>{f.works=HOLD;});
      f.cycle();assert.equal(f.sent.length,0);
      assert.deepEqual(linesOf(f,'q'),['reserved','not-sent','reserved','not-sent'],'결과 없는 예약으로 남지 않는다');
      f.cycle();assert.equal(f.sent.length,0);
      f.works=OPEN;f.cycle();f.cycle();
      assert.equal(f.sent.length,1);
      assert.deepEqual(linesOf(f,'q'),['reserved','not-sent','reserved','not-sent','reserved','sent']);
    });

    test(`옛 규칙 재시도: 예약 중 읽으면 알리지 않는다 (${role}, ${RESTORE_LABEL(mode)})`,()=>{
      const f=legacyFixture(role,mode);
      f.cycle(RACES.hold());
      onNextReserve(f,()=>f.entries.push(readBy(role)));
      f.cycle();f.cycle();
      assert.equal(f.sent.length,0);
      assert.deepEqual(linesOf(f,'q'),['reserved','not-sent','reserved','not-sent']);
    });

    test(`옛 규칙 재시도: 신규와 묶인 재시도만 예약 중 읽히면 신규 1건만 알린다 (${role}, ${RESTORE_LABEL(mode)})`,()=>{
      const f=legacyFixture(role,mode);
      f.cycle(RACES.hold());
      f.entries.push({...f.entries.find(e=>e.mailId==='q'),mailId:'second'});
      // 신규 우편의 예약이 먼저 쓰이므로 재시도 우편의 예약에서 읽는다.
      f.hook=e=>{if(e.action==='reserved'&&e.mailId==='q'){f.hook=null;f.entries.push(readBy(role));}};
      f.cycle();f.cycle();
      assert.equal(f.sent.length,1);assert.match(f.sent[0][1],/1건/);
      assert.deepEqual(linesOf(f,'q'),['reserved','not-sent','reserved','not-sent']);
      assert.deepEqual(linesOf(f,'second'),['reserved','sent']);
    });
  }

  test(`옛 규칙 재시도: 예약 중 PID가 바뀌면 보내지 않고 돌아오면 한 번 알린다 (${RESTORE_LABEL(mode)})`,()=>{
    const f=legacyFixture('비서',mode),live=f.live;
    f.cycle(RACES.hold());
    onNextReserve(f,()=>{f.live=live.map(e=>({...e,pid:2}));});
    f.cycle();assert.equal(f.sent.length,0);
    f.live=live;f.cycle();f.cycle();
    assert.equal(f.sent.length,1);
  });

  test(`옛 규칙 재시도: 예약하지 못한 우편은 그 사이 다시 열려도 예약 없이 보내지 않는다 (${RESTORE_LABEL(mode)})`,()=>{
    const f=legacyFixture('비서',mode);
    f.entries.push({...f.entries.find(e=>e.mailId==='q'),mailId:'free',workKey:undefined});
    f.cycle(RACES.aborted());
    // q는 첫 다시 읽기에서 보류라 예약하지 않는다. free의 예약을 쓰는 동안 q의 업무가 다시 열린다.
    const race={works:HOLD};
    onNextReserve(f,()=>{race.works=OPEN;});
    f.cycle(race);
    assert.equal(f.sent.length,1);assert.match(f.sent[0][1],/1건/);
    assert.deepEqual(linesOf(f,'free'),['reserved','not-sent','reserved','sent']);
    assert.deepEqual(linesOf(f,'q'),['reserved','not-sent']);
    f.cycle();f.cycle();
    assert.equal(f.sent.length,2);assert.match(f.sent[1][1],/1건/);
    assert.deepEqual(linesOf(f,'q'),['reserved','not-sent','reserved','sent']);
  });
}

// ── 묶음의 남은 우편이 보류될 때 이미 제외한 우편을 덮어쓰지 않는다(검수 지적 ade64fcf-1) ──
const heldError = code => Object.assign(Error('보류'),{code,delivery:'not-sent'});
for(const role of ['비서','worker']) for(const mode of RESTORE) {
  test(`옛 규칙 묶음: 예약 중 읽힌 우편은 남은 우편이 보류돼도 state-changed로 남는다 (${role}, ${RESTORE_LABEL(mode)})`,()=>{
    const f=legacyFixture(role,mode),send=f.send;
    f.cycle(RACES.hold());
    f.entries.push({...f.entries.find(e=>e.mailId==='q'),mailId:'second'});
    f.hook=e=>{if(e.action==='reserved'&&e.mailId==='q'){f.hook=null;f.entries.push(readBy(role));}};
    failWith(f,heldError('KADAN_HUMAN_ACTIVE'));
    f.cycle();
    const last=mailId=>f.records.findLast(e=>e.action==='result'&&e.mailId===mailId);
    assert.deepEqual([last('q').reason,last('q').held],['state-changed',undefined]);
    assert.equal(last('second').held,true);
    f.send=send;f.cycle();f.cycle();
    assert.equal(f.sent.length,1);assert.match(f.sent[0][1],/1건/);
  });

  test(`옛 규칙 묶음: state-changed가 되풀이되는 우편은 다른 우편이 보류돼도 두 줄이다 (${role}, ${RESTORE_LABEL(mode)})`,()=>{
    const f=legacyFixture(role,mode),send=f.send;
    f.cycle(RACES.hold());
    f.entries.push({...f.entries.find(e=>e.mailId==='q'),mailId:'second',workKey:undefined});
    failWith(f,heldError('KADAN_CHOICE_DIALOG'));
    for(let i=0;i<5;i++) {f.cycle(RACES.hold());assert.deepEqual(linesOf(f,'q'),['reserved','not-sent']);}
    f.send=send;f.cycle();f.cycle();
    assert.equal(f.sent.length,1);assert.match(f.sent[0][1],/2건/);
  });
}

test('옛 규칙 우편: 묶음에서 일부만 state-changed면 그 우편만 풀리고 보낸 우편은 다시 알리지 않는다',()=>{
  const f=fixture([question('stuck',{workKey:'r/w'}),question('plain')]);
  const watch=f.create(),open=[{key:'r/w',status:'open',executions:[]}],hold=[{key:'r/w',status:'hold',executions:[]}];
  const cycle=fresh=>watch.tick({entries:[...f.entries],cards:[],works:open,now:f.now,floor:f.floor,
    readEntries:()=>[...f.entries],readCards:()=>[],readWorks:()=>fresh});
  cycle(hold);
  assert.equal(f.sent.length,1);assert.match(f.sent[0][1],/1건/);
  cycle(hold);assert.equal(f.sent.length,1);
  cycle(open);cycle(open);
  assert.equal(f.sent.length,2);assert.match(f.sent[1][1],/1건/);
  assert.deepEqual(f.records.filter(e=>e.mailId==='plain').map(e=>e.delivery??e.action),['reserved','sent']);
  assert.deepEqual(f.records.filter(e=>e.mailId==='stuck').map(e=>e.delivery??e.action),
    ['reserved','not-sent','reserved','sent']);
});

// ── 슈퍼감독 → 비서 저장 우편의 유예(TODO:KDN-TODO-245) ─────────────────────
function secretaryFixture(mail={},{profile='super',parents}={}) {
  const f=fixture([stored('s',{role:'비서',by:'boss',mailRule:MAIL_RULE,...mail})]);
  f.entries.unshift({kind:'start',role:'boss',session:'kadan-boss',panePid:3,roleProfile:profile,t:at(0)},
    {kind:'start',role:'비서',session:'kadan-비서',panePid:2,t:at(0)});
  f.live.push({session:'kadan-비서',alive:true,pid:2});
  f.now=60000;
  f.run=(watch=f.create())=>watch.tick({entries:[...f.entries],cards:[],works:f.works,now:f.now,floor:f.floor,
    readEntries:()=>[...f.entries],readCards:()=>[],readWorks:()=>f.works,parents});
  return f;
}

test('슈퍼감독이 비서에게 보낸 저장 우편은 유예 없이 다음 주기에 한 번만 알린다',()=>{
  const f=secretaryFixture();
  f.run();assert.deepEqual(f.sent.map(([to])=>to),['비서']);
  f.now=400000;f.run();assert.equal(f.sent.length,1);
  // 프로필 기록이 없는 옛 역할은 다른 곳과 같이 관계표(상위가 @user)로 본다.
  const old=secretaryFixture({},{profile:null,parents:new Map([['boss','@user']])});
  old.run();assert.equal(old.sent.length,1);
});

test('실제 우편함이 저장한 비서 우편은 키 전달 기록이 없어 슈퍼감독이 보낸 것만 바로 알린다',()=>{
  for(const [profile,count] of [['super',1],['worker',0]]) {
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'kadan-watch-mail-secretary-'));
    new Mailbox(home,'비서').send({by:'boss',message:'급한 보고'});
    const mail=readMailLedger(home).find(e=>e.kind==='send');
    assert.deepEqual([mail.transport,'keyDelivery' in mail],['mailbox',false]);
    const f=secretaryFixture({},{profile});
    f.entries.splice(f.entries.findIndex(e=>e.mailId==='s'),1,mail);
    f.now=Date.parse(mail.t)+60000;f.run();
    assert.equal(f.sent.length,count,profile);
  }
});

test('비서 앞 우편: 일반 역할이 보냈거나 키로 전달된 우편은 5분 유예 그대로다',()=>{
  const parents=new Map([['boss','top'],['top','@user']]);
  for(const [label,f] of [['작업자',secretaryFixture({},{profile:'worker',parents})],
    ['일반감독',secretaryFixture({},{profile:'conductor',parents})],['프로필 모름',secretaryFixture({},{profile:null,parents})],
    ['키 전달',secretaryFixture({keyDelivery:'sent'})]]) {
    f.now=299999;f.run();assert.equal(f.sent.length,0,label);
    f.now=300000;f.run();assert.equal(f.sent.length,1,label);
  }
});

test('슈퍼감독 → 비서 저장 우편도 사람 입력 보호·일시정지 규칙은 그대로다',()=>{
  const f=secretaryFixture();let hold={code:'KADAN_HUMAN_ACTIVE',message:'보류'};
  const watch=new MailWatch({record:e=>f.record(e),send:(...args)=>f.send(...args),hold:()=>hold});
  f.run(watch);f.run(watch);assert.equal(f.sent.length,0);
  assert.equal(f.records.filter(e=>e.kind==='watch-mail-held').length,1);
  hold=null;f.run(watch);assert.equal(f.sent.length,1);
  // 붙여넣기 직전에 걸린 입력 보호도 예약을 풀고 다음 주기에 다시 본다.
  const late=secretaryFixture(),send=late.send;
  late.send=()=>{throw Object.assign(Error('보류'),{code:'KADAN_HUMAN_ACTIVE',delivery:'not-sent'});};
  late.run();late.send=send;late.run();assert.equal(late.sent.length,1);
  const paused=secretaryFixture({workKey:'r/w'});paused.works=[{key:'r/w',status:'hold',executions:[]}];
  paused.run();paused.now=400000;paused.run();assert.equal(paused.sent.length,0);
});

test('슈퍼감독 → 비서 저장 우편은 연결 업무가 done/cancelled로 닫혀도 한 번만 알린다(TODO:KDN-TODO-1162)',()=>{
  for(const status of ['done','cancelled']) for(const link of [{workKey:'r/w'},{executionKey:'r/e'}]) {
    const f=secretaryFixture(link),label=`${status} ${JSON.stringify(link)}`;
    f.works=[{key:'r/w',status,executions:[{key:'r/e'}]}];
    f.run();assert.deepEqual(f.sent.map(([to])=>to),['비서'],label);
    // 매번 새 감시기로 돌려 재시작 뒤에도 다시 알리지 않는지 함께 본다.
    f.now=400000;f.run();assert.equal(f.sent.length,1,label);
  }
});

test('비서 앞 우편: 닫힌 업무 예외는 슈퍼감독이 보낸 저장 우편에만 있다',()=>{
  const parents=new Map([['boss','top'],['top','@user']]);
  const link={workKey:'r/w'};
  for(const status of ['done','cancelled']) for(const [label,f] of [
    ['작업자',secretaryFixture(link,{profile:'worker',parents})],['일반감독',secretaryFixture(link,{profile:'conductor',parents})],
    ['프로필 모름',secretaryFixture(link,{profile:null,parents})],['키 전달',secretaryFixture({...link,keyDelivery:'sent'})]]) {
    f.works=[{key:'r/w',status,executions:[]}];
    f.now=400000;f.run();assert.equal(f.sent.length,0,`${status} ${label}`);
  }
});

// ── 코드 없는 전송 실패의 원래 오류(TODO:KDN-TODO-333) ──────────────────────
// 새 규칙 우편 여러 통이 같은 창으로 가다 실패한다. 오류 문장에는 매번 달라지는 버퍼 이름을 섞는다.
function failingFixture(messageOf,{delivery='not-sent',code}={}) {
  const f=fixture(['a','b'].map(id=>stored(id,{mailRule:MAIL_RULE,preview:'비밀본문글'})));
  f.lines=[];let n=0;
  f.create=()=>new MailWatch({record:e=>f.record(e),print:line=>f.lines.push(line),send:(role,message)=>{
    throw Object.assign(Error(messageOf(++n,message)),{delivery,...(code?{code}:{})});}});
  f.attempts=()=>n;
  f.results=()=>f.records.filter(e=>e.action==='result');
  return f;
}

test('코드 없는 전송 실패는 원래 오류를 감시 로그에 한 번만 남기고 원장 사유는 고정 코드 그대로다',()=>{
  const f=failingFixture(n=>`tmux load-buffer -b kadan-send-${n}-zz${n} - 실패: no space left on device`);
  const watch=f.create();
  for(let i=0;i<20;i++){f.now+=60000;f.tick(watch);}
  f.now+=60000;f.tick(f.create()); // 감시기를 다시 켜도 같은 실패는 다시 찍지 않는다
  assert.equal(f.attempts(),21,'재시도는 순회마다 계속한다');
  assert.equal(f.lines.length,1,JSON.stringify(f.lines));
  assert.match(f.lines[0],/worker/);assert.match(f.lines[0],/tmux load-buffer 실패: no space left on device/);
  assert.doesNotMatch(f.lines[0],/kadan-send-|-b /,'명령 인자는 남기지 않는다');
  assert.deepEqual(f.results().map(e=>[e.mailId,e.delivery,e.reason]),
    [['a','not-sent',FAILURE_FALLBACK],['b','not-sent',FAILURE_FALLBACK]]);
  assert.equal(f.results().some(e=>'detail' in e||/no space/.test(JSON.stringify(e))),false,'원장에는 오류 문장이 없다');
});

test('감시 로그의 오류 문장에는 우편 본문·환경 값·명령줄·비밀값이 없고 길이가 묶인다',()=>{
  const line=messageOf=>{const f=failingFixture(messageOf);f.tick();assert.equal(f.lines.length,1);return f.lines[0];};
  assert.doesNotMatch(line((n,message)=>`전송 오류 ${message}`),/비밀본문글|\n/);
  const secret=line(()=>`응답 없음 KADAN_HOME=/x/home TOKEN_X="a b" Bearer ${'k'.repeat(24)}\n둘째 줄 비밀본문글`);
  assert.doesNotMatch(secret,/\/x\/home|a b|kkkk|둘째 줄/);
  assert.doesNotMatch(line(()=>'Command failed: tmux -L sock send-keys 비밀본문글'),/sock|비밀본문글/);
  assert.ok(line(()=>'가'.repeat(5000)).length<300);
});

test('감시 로그는 알려진 전송 오류의 핵심만 적고 나머지 오류 문장은 고정 문구로 바꾼다',()=>{
  const said=messageOf=>{const f=failingFixture(messageOf);f.tick();assert.equal(f.lines.length,1);
    assert.doesNotMatch(JSON.stringify(f.results()),/비밀본문글/);return f.lines[0].replace(/^.*?, not-sent\): /u,'');};
  const HIDDEN='알 수 없는 오류(내용은 적지 않음)';
  const hidden={
    multiline:message=>`전송 오류 ${message}`,
    flattened:message=>`전송 오류 ${message.replaceAll('\n',' ')}`,
    quoted:()=>'응답 없음 KEY="비밀본문글"',
    token:()=>'transport error Authorization: Bearer 비밀본문글123456789012345',
    command:()=>'Command failed: tmux load-buffer -b 비밀본문글 -',
    lowerEnv:()=>'https_proxy=http://비밀본문글@proxy.invalid',
    codeInBody:()=>'전송 오류 비밀본문글 ENOENT can\'t find pane',
    empty:()=>'',
  };
  for(const [name,make] of Object.entries(hidden))assert.equal(said((n,message)=>make(message)),HIDDEN,name);
  const tmux={
    mixedEnv:'https_proxy=http://비밀본문글@proxy.invalid',
    unquotedSpace:'PATH=/tmp/test 비밀본문글/bin',
    flattenedAfterCommand:'[미확인 우편] 비밀본문글',
  };
  for(const [name,stderr] of Object.entries(tmux))
    assert.equal(said(()=>`tmux load-buffer -b temp - 실패: ${stderr}`),'tmux load-buffer 실패: 사유 모름(내용은 적지 않음)',name);
  const known=[
    ["tmux paste-buffer -p -d -b kadan-send-1-z -t =kadan-w: 실패: can't find pane: =kadan-w:","tmux paste-buffer 실패: can't find pane"],
    ['tmux load-buffer -b x - 실패: no server running on /private/tmp/tmux-501/x','tmux load-buffer 실패: no server running'],
    ['tmux send-keys -t =kadan-w: Enter 실패: lost server — 본문 전송을 시도했으나 비밀본문글','tmux send-keys 실패: lost server'],
    ['tmux 비밀본문글 -b x 실패: lost server',HIDDEN],
    ['spawnSync tmux ENOBUFS','OS 오류 ENOBUFS'],
    ["ENOENT: no such file or directory, open '/x/비밀본문글'",'OS 오류 ENOENT'],
    ['미확인 우편 알림 수신 세대 변경','미확인 우편 알림 수신 세대 변경'],
  ];
  for(const [message,expected] of known)assert.equal(said(()=>message),expected,message);
});

test('코드가 있는 실패·입력 보호 보류·옛 규칙 우편은 감시 로그에 새로 찍지 않는다',()=>{
  for(const code of ['KADAN_PID_MISMATCH','KADAN_HUMAN_ACTIVE']) {
    const f=failingFixture(()=>'문장',{code});f.tick();
    assert.equal(f.results()[0].reason,code);assert.deepEqual(f.lines,[],code);
  }
  const old=failingFixture(()=>'옛 규칙 오류');
  for(const e of old.entries)delete e.mailRule;
  old.tick();assert.equal(old.results()[0].reason,'옛 규칙 오류');assert.deepEqual(old.lines,[]);
});

// ── 연결 업무 찾기의 비용과 결과(TODO:KDN-TODO-398) ─────────────────────────
test('연결 업무 찾기는 대기 우편이 늘어도 업무 목록을 다시 훑지 않는다',()=>{
  const readsFor=mails=>{
    const f=fixture(Array.from({length:mails},(_,i)=>question(`m${i}`,{executionKey:`r/none${i}`})));
    let reads=0;
    f.works=Array.from({length:30},(_,i)=>({key:`r/w${i}`,status:'open',get executions(){reads++;return [{key:`r/e${i}`}];}}));
    f.tick();assert.match(f.sent[0][1],new RegExp(`${mails}건`));
    return reads;
  };
  assert.equal(readsFor(40),readsFor(4));
  // 업무에 연결된 우편이 없으면 업무 목록을 읽지 않는다.
  const plain=fixture();plain.works=[{key:'r/w',status:'open',get executions(){throw Error('읽지 않아야 한다');}}];
  plain.tick();assert.equal(plain.sent.length,1);
});

test('연결 업무 찾기 결과는 업무 목록을 하나씩 훑은 것과 같다 (빈 업무·복수 실행·중복 연결)',()=>{
  const statuses=['open','hold','done','cancelled'];
  const lists=[[],[{key:'r/w1',status:'done'}],[{status:'done',executions:[{}]}]];
  for(const a of statuses) for(const b of statuses) lists.push(
    [{key:'r/w1',status:a,executions:[{key:'r/e1'},{key:'r/e2'}]},{key:'r/w2',status:b,executions:[]}],
    [{key:'r/w1',status:a,executions:[]},{key:'r/w1',status:b,executions:[{key:'r/e2'}]}],
    [{key:'r/w1',status:a,executions:[{key:'r/e1'}]},{key:'r/w2',status:b,executions:[{key:'r/e1'},{key:'r/e1'}]}]);
  const links=[undefined,'r/w1','r/w2','r/none'].flatMap(workKey=>[undefined,'r/e1','r/e2','r/none']
    .map(executionKey=>({...(workKey?{workKey}:{}),...(executionKey?{executionKey}:{})})));
  for(const works of lists) {
    const f=fixture(links.map((link,i)=>question(`m${i}`,link)));f.works=works;f.tick();
    const expected=links.map((link,i)=>[`m${i}`,works.filter(w=>(link.workKey&&w.key===link.workKey)
      ||(link.executionKey&&w.executions?.some(e=>e.key===link.executionKey)))])
      .filter(([,related])=>!related.some(w=>w.status!=='open')).map(([id])=>id);
    assert.deepEqual(f.records.filter(e=>e.action==='reserved').map(e=>e.mailId),expected,JSON.stringify(works));
  }
});

test('runWatch는 코드 없는 우편 알림 오류를 감시기의 출력(print)으로 남긴다', async () => {
  const f = fixture([question('q', {mailRule: MAIL_RULE, keyDelivery: 'sent'})]);
  const controller = new AbortController(), prints = [], errors = [];
  const saved = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  try {
    await runWatch({floor: f.floor, readEntries: () => [...f.entries], readCards: () => [], readWorks: () => [],
      sendMailReminder: () => { throw Object.assign(new Error('transport failure'), {delivery: 'not-sent'}); },
      record: f.record, sendAlert: () => {}, intervalMs: 1000, stallN: 100, routes: new Map(), now: () => f.now,
      spawn: () => ({status: 0, stdout: String(process.pid)}), signal: controller.signal,
      print: line => prints.push(String(line)), sleep: async () => controller.abort()});
  } finally { console.error = saved; }
  const line = text => text.includes('미확인 우편 알림 오류');
  assert.equal(prints.filter(line).length, 1, prints.join('\n'));
  assert.match(prints.find(line), /받는 창 worker, not-sent\): /);
  assert.deepEqual(errors.filter(line), []);
});
