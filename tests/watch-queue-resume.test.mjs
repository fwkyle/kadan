import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {QueueResume,queuedInputBanner,QUEUE_BANNER} from '../src/watch-queue-resume.mjs';
import {sendTmuxEnter} from '../src/floor-tmux.mjs';
import {appendLedger,readLedger} from '../src/ledger.mjs';
import {createDatabase,writeStorageMarker} from '../src/storage.mjs';
import {spawnSync} from 'node:child_process';

const bannerScreen = `이전 출력\n\n  ${QUEUE_BANNER}\n\n› \n`;
const idle = '› ';

function fixture() {
  const entries=[], sent=[], screens=[];
  let now=0;
  const seen={role:'worker',alive:true,pid:1,expectedPid:1,startedAt:'start',screen:bannerScreen};
  let tasks=[{role:'worker',taskId:'task'}], cards=[{id:'task',key:'repo/task',role:'worker',status:'assigned',activity:'running'}], fresh=()=>true;
  const opts={
    record:e=>entries.push(e),
    sendEnter:(...args)=>{sent.push(args);return {keyDelivery:'sent',inputAcceptance:'unconfirmed'};},
    readScreen:()=>screens.at(-1)??bannerScreen,
    sleep:async()=>{},
  };
  return {entries,sent,seen,screens,opts,setTasks:t=>tasks=t,setCards:c=>cards=c,setFresh:f=>fresh=f,
    tick:async()=>{const q=new QueueResume(opts);await q.tick({entries,now,tasks,cards,observations:new Map([['kadan-worker',seen]]),fresh});return q.alerts;}};
}

test('정확한 큐 배너만 감지한다 — 일반 프롬프트·진행 중·완료 마커는 아니다',()=>{
  assert.equal(queuedInputBanner(idle),null);
  assert.equal(queuedInputBanner(''),null);
  assert.equal(queuedInputBanner(null),null);
  assert.equal(queuedInputBanner(`${QUEUE_BANNER}\nThinking…`),null);
  assert.equal(queuedInputBanner(`${QUEUE_BANNER}\nWorking (2s • esc to interrupt)`),null);
  assert.equal(queuedInputBanner(`${QUEUE_BANNER}\nKADAN:DONE task ok`),null);
  assert.equal(queuedInputBanner(`${QUEUE_BANNER}\n• KADAN:DONE task ok`),null);
  assert.equal(queuedInputBanner(`queued messages now`),null); // 부분 문구는 아니다
  const hit=queuedInputBanner(bannerScreen);
  assert.ok(hit); assert.equal(hit.unsafe,null); assert.match(hit.fingerprint,/^[0-9a-f]{64}$/);
});

test('안전 조건이 맞으면 빈 Enter를 정확히 1회 보내고 전환을 별도로 기록한다',async()=>{
  const f=fixture();
  f.screens.push('이전 출력\n\n› \n Thinking…'); // Enter 뒤 배너 소거 + 진행
  await f.tick();
  assert.equal(f.sent.length,1);
  assert.deepEqual(f.sent[0],['worker',1]);
  const actions=f.entries.map(e=>e.action);
  assert.deepEqual(actions,['attempt','sent','transition']);
  const sentRecord=f.entries.find(e=>e.action==='sent');
  assert.equal(sentRecord.keyDelivery,'sent'); assert.equal(sentRecord.inputAcceptance,'unconfirmed');
  assert.equal(f.entries.find(e=>e.action==='transition').transition,'progress');
});

test('같은 지문이 여러 주기 유지돼도 Enter는 총 1회다',async()=>{
  const f=fixture(); // readScreen이 계속 배너를 돌려줌 = 전환 없음
  const a1=await f.tick(); assert.equal(f.sent.length,1);
  assert.ok(a1.some(a=>a.kind==='입력큐')); // 전환 없음 경보 1회
  const a2=await f.tick(); assert.equal(f.sent.length,1);
  assert.ok(a2.some(a=>a.kind==='입력큐')); // 같은 id — dedupAlerts가 중복 발송을 막는다
  assert.equal(a2[0].id,a1[0].id);
  assert.equal(f.entries.filter(e=>e.action==='sent').length,1);
});

test('Enter 뒤 배너가 남은 채 화면만 바뀌면 다시 보내지 않고, 배너가 사라졌다 다시 뜨면 새 사건이다',async()=>{
  const f=fixture();
  const a1=await f.tick(); assert.equal(f.sent.length,1);
  // 2026-10-05 실측: Enter에 대한 출력 한 줄로 지문이 바뀌어 Enter·경보·해소가 약 13초마다 반복됐다.
  f.seen.screen=`다른 출력\n\n  ${QUEUE_BANNER}\n\n› \n받음(0자)\n› \n`;
  const a2=await f.tick(); assert.equal(f.sent.length,1);
  assert.equal(a2.length,1); assert.equal(a2[0].id,a1[0].id,'배너가 떠 있는 동안 경보는 하나');
  f.seen.screen=idle; // 배너가 사라짐
  const a3=await f.tick(); assert.equal(a3.length,0);
  assert.equal(f.entries.at(-1).transition,'cleared');
  f.seen.screen=`새 출력\n\n  ${QUEUE_BANNER}\n\n› \n`;
  await f.tick(); assert.equal(f.sent.length,2);
});

// 화면을 못 읽은 순회(null·글자가 아닌 값·빈 화면)는 배너가 사라졌다는 근거가 아니다. 내용이 있는 화면에 배너가 없을 때만 사라진 것으로 적는다.
test('Enter 뒤 화면 읽기 실패는 배너 소거가 아니다 — 추가 Enter 0번, 실제로 사라졌다 다시 뜰 때만 1번',async()=>{
  const moved=`다른 출력\n\n  ${QUEUE_BANNER}\n\n› \n`, again=`새 출력\n\n  ${QUEUE_BANNER}\n\n› \n`;
  // [이름, Enter 뒤 순회마다 보인 화면, 추가 Enter 수, cleared 기록 수]
  for(const [label,screens,extra,cleared] of [
    ['(a) 읽기 실패가 이어짐',[null,undefined,{},null,42],0,0],
    ['(b) 실패 뒤 배너 그대로·다른 줄만 바뀜',[null,moved],0,0],
    ['(b) 실패와 화면 변경이 번갈아 옴',[null,moved,null,again,undefined,bannerScreen],0,0],
    ['(c) 글자로 읽힌 화면에서 사라졌다 다시 뜸',[idle,again],1,1],
    ['(c) 실패 뒤 실제로 사라졌다 다시 뜸',[null,idle,null,again],1,1],
    // tmux는 화면 읽기에 실패하면 빈 글자를 준다(floor-tmux.mjs capturePane). 빈·공백 화면은 읽기 실패와 같다.
    ['(a) 빈·공백 화면이 이어짐',['','   \n','\n\n'],0,0],
    ['(b) 빈·공백 화면 뒤 배너 그대로·다른 줄만 바뀜',['',moved,'   \n',again],0,0],
    ['(c) 빈·공백 화면이 끼어도 실제로 사라졌다 다시 뜸',['',idle,'   \n',again],1,1],
  ]) {
    const f=fixture(); await f.tick(); assert.equal(f.sent.length,1,label);
    for(const screen of screens){f.seen.screen=screen;await f.tick();}
    assert.deepEqual([f.sent.length-1,f.entries.filter(e=>e.transition==='cleared').length],[extra,cleared],label);
  }
});

test('Enter 직후 짧은 확인에서도 글자가 아니거나 빈 화면은 배너 소거로 적지 않는다',async()=>{
  for(const value of [null,undefined,{},42,'','   \n']){
    const f=fixture(), label=JSON.stringify(value)??'undefined'; f.opts.readScreen=()=>value;
    await f.tick();
    assert.equal(f.entries.at(-1).transition,'none',label);
    f.seen.screen=`다른 출력\n\n  ${QUEUE_BANNER}\n\n› \n`; await f.tick();
    assert.equal(f.sent.length,1,label);
  }
});

test('안전 조건 불충족은 이유별 경보 1회이고 Enter는 0회다',async()=>{
  // PID 불일치
  {const f=fixture(); f.seen.expectedPid=2; const a=await f.tick();
   assert.equal(f.sent.length,0); assert.ok(a.some(x=>x.line.includes('PID 불일치')));
   assert.equal(f.entries.at(-1).action,'not-sent');}
  // 죽은 pane
  {const f=fixture(); f.seen.alive=false; const a=await f.tick();
   assert.equal(f.sent.length,0); assert.ok(a.some(x=>x.line.includes('pane')));}
  // 완료 카드(담당 실행 없음)
  {const f=fixture(); f.setTasks([]); const a=await f.tick();
   assert.equal(f.sent.length,0); assert.ok(a.some(x=>x.line.includes('미완료 발령 카드가 없음')));}
  // 승인 질문 동시 표시
  {const f=fixture(); f.seen.screen=`${QUEUE_BANNER}\nAllow? [Y/n]`; const a=await f.tick();
   assert.equal(f.sent.length,0); assert.ok(a.some(x=>x.line.includes('승인')));}
  // 입력창 미완성 텍스트
  {const f=fixture(); f.seen.screen=`${QUEUE_BANNER}\n› 절반만 쓴 명령`; const a=await f.tick();
   assert.equal(f.sent.length,0); assert.ok(a.some(x=>x.line.includes('미완성')));}
  // copy mode — 전송 시점 floor 오류로 구분된다
  {const f=fixture(); f.opts.sendEnter=()=>{const e=new Error('복사모드');e.code='KADAN_PANE_IN_MODE';throw e;};
   const a=await f.tick(); assert.equal(f.sent.length,0); assert.ok(a.some(x=>x.line.includes('copy mode')));
   assert.equal(f.entries.at(-1).action,'delivery-failed');}
  // 카드가 running이 아니면 조용히 둔다(경보도 없음)
  {const f=fixture(); f.setCards([{id:'task',key:'repo/task',role:'worker',status:'assigned',activity:'waiting'}]);
   const a=await f.tick(); assert.equal(f.sent.length,0); assert.equal(a.length,0);}
  // 담당 실행이 둘이면 보내지 않는다
  {const f=fixture(); f.setTasks([{role:'worker',taskId:'a'},{role:'worker',taskId:'b'}]); const a=await f.tick();
   assert.equal(f.sent.length,0); assert.ok(a.some(x=>x.line.includes('여러 개')));}
  // 전송 직전 상태 변경
  {const f=fixture(); f.setFresh(()=>false); const a=await f.tick();
   assert.equal(f.sent.length,0); assert.ok(a.some(x=>x.line.includes('전송 직전')));}
  // 전달 실패는 재시도하지 않는다
  {const f=fixture(); f.opts.sendEnter=()=>{throw new Error('ambiguous')}; const a=await f.tick();
   assert.equal(f.entries.at(-1).action,'delivery-failed'); await f.tick();
   assert.equal(f.entries.filter(e=>e.action==='attempt').length,1);}
});

test('watch 순회에서 큐 배너는 AI 판정 없이 Enter를 보내고 timeout 문구는 분리된다',async()=>{
  const {runWatch}=await import('../src/watch-runner.mjs');
  const controller=new AbortController(); let now=0,cycle=0;
  const role='worker',session='kadan-worker',records=[],enters=[],alerts=[],aiCalls=[],prints=[];
  let screen=bannerScreen;
  const card={id:'task',key:'repo/task',role,status:'assigned',workType:'execution',activity:'running'};
  const entries=[{kind:'start',role,session,panePid:1,t:'1970-01-01T00:00:00Z'},
   {kind:'send',role,taskId:'task',t:'1970-01-01T00:00:00Z'}];
  await runWatch({floor:{list:()=>[{session,pid:1,alive:true}],read:()=>screen},
   readEntries:()=>entries,readCards:()=>[card],readWorks:()=>[],
   record:e=>{records.push(e);entries.push({...e,t:new Date(now).toISOString()});},
   sendQueueEnter:(r,pid)=>{enters.push([r,pid]);screen='›\n Thinking…';return {keyDelivery:'sent',inputAcceptance:'unconfirmed'};},
   sendAlert:(...args)=>alerts.push(args),
   judgeCmd:'fake-judge',ai:{run:async(...a)=>{aiCalls.push(a);return {ok:false,reason:'timeout'};},reports:{retire:()=>{}}},
   intervalMs:1000,stallN:1,routes:new Map(),superRole:'boss',now:()=>now,
   spawn:()=>({status:0,stdout:String(process.pid)}),signal:controller.signal,print:m=>prints.push(String(m)),
   sleep:async()=>{cycle++;now+=1000;if(cycle>=8)controller.abort();}});
  assert.equal(enters.length,1);
  assert.ok(records.some(e=>e.kind==='queue-resume'&&e.action==='sent'&&e.keyDelivery==='sent'&&e.inputAcceptance==='unconfirmed'));
  assert.ok(records.some(e=>e.kind==='queue-resume'&&e.action==='transition'));
  // 판정 AI timeout은 작업자 응답 장애가 아니라 점검 도구 오류로 분리된다. 짧은 시간 안의 실패는 기록만 하고 사람에게 알리지 않는다
  // (이어질 때만 @user로 올린다: tests/watch-ai-tool-failure.test.mjs). 감독 우편(sendAlert)으로도 가지 않는다.
  assert.ok(prints.some(m=>m.includes('점검 도구 오류(기록만) worker: timeout')),prints.join('\n'));
  assert.ok(records.some(e=>e.kind==='watch-ai-call'&&e.role==='worker'&&e.reason==='timeout'));
  assert.ok(!records.some(e=>e.kind==='alert'&&e.alertKind==='감시AI오류'));
  assert.ok(!alerts.some(([,m])=>typeof m==='string'&&m.includes('시간 초과')));
  assert.ok(!alerts.some(([,m])=>typeof m==='string'&&m.includes('대답을 못 함')));
});

// 감시 순회(가짜 시계·가짜 바닥): plan(순회)이 그 순회의 {screen, recheck}를 정한다. recheck는 전송 직전 재확인만 바꾼다.
// 재확인은 그 순회의 두 번째 원장 읽기 뒤 첫 화면 읽기다. 'throw'는 화면 읽기 오류, 'ledger'는 원장 읽기 오류다.
const FAILED=['throw',null,'','  \n'];
const CHECK_FAILED='큐 전송 직전 확인이 3회 연속 실패 — 자동 Enter를 보내지 않음';
let healed_screen=bannerScreen; // Enter를 받은 뒤 배너가 사라지는 창
// 끝났을 때 열려 있는 경보 종류: id마다 마지막 줄이 해소·흡수·감시제외가 아닌 것.
const openKinds=records=>[...new Map(records.filter(e=>e.kind==='alert').map(e=>[e.id,e])).values()]
  .filter(e=>!e.resolved).map(e=>e.alertKind);
async function watchRun({plan,failure=()=>new Error('capture failed'),cycles=6,enter=()=>({keyDelivery:'sent'}),cardAt=()=>({}),liveAt=()=>true,before=[]}){
  const {runWatch}=await import('../src/watch-runner.mjs');
  const controller=new AbortController(),session='kadan-worker',records=[],enters=[],sent=[],prints=[];
  let cycle=0,reads=0,cardReads=0,armed=false;
  const t=new Date(0).toISOString();
  const entries=[{kind:'start',role:'worker',session,panePid:1,t},{kind:'send',role:'worker',taskId:'task',t},
    {kind:'start',role:'boss',session:'kadan-boss',panePid:2,t},...before];
  await runWatch({parents:new Map([['worker','boss'],['boss','@user']]),
   floor:{list:()=>[...(liveAt(cycle,armed)?[{session,pid:1,alive:true}]:[]),
     {session:'kadan-boss',pid:2,alive:true}],read:name=>{
     if(name!==session)return '감독 화면';
     const step=plan(cycle),value=armed&&'recheck' in step?step.recheck:step.screen;armed=false;
     if(value==='throw')throw failure(cycle);
     return value;}},
   readEntries:()=>{
     if(++reads===2){
       armed=plan(cycle).recheck!=='ledger';
       if(!armed)throw failure(cycle);
     }
     return entries;},
   readCards:()=>[{id:'task',key:'repo/task',role:'worker',status:'assigned',workType:'execution',
     activity:'running',...cardAt(cycle,++cardReads)}],
   readWorks:()=>[],record:e=>{records.push({...e,cycle});entries.push({...e,t:new Date(cycle*60_000).toISOString()});},
   sendQueueEnter:(...args)=>{enters.push([cycle,...args]);return enter();},
   sendAlert:(role,m)=>sent.push([cycle,role,m]),
   intervalMs:60_000,stallN:100,stallAfterMs:300_000,routes:new Map(),superRole:'boss',now:()=>cycle*60_000,
   spawn:()=>({status:0,stdout:''}),signal:controller.signal,print:m=>prints.push(String(m)),
   sleep:async ms=>{if(ms!==60_000)return;reads=cardReads=0;armed=false;if(++cycle>=cycles)controller.abort();}});
  return {enters:enters.map(e=>e[0]),
    actions:records.filter(e=>e.kind==='queue-resume').map(e=>e.reason?`${e.action}:${e.reason}`:e.action),
    queue:records.filter(e=>e.kind==='alert'&&e.alertKind==='입력큐').map(e=>[e.cycle,e.resolved?'해소':'열림']),
    // [순회, 열림·해소, 확인 실패 경보인가]
    named:records.filter(e=>e.kind==='alert'&&e.alertKind==='입력큐').map(e=>[e.cycle,e.resolved?'해소':'열림',e.id.endsWith(':check')]),
    open:openKinds(records),prints,
    waits:records.filter(e=>e.kind==='alert'&&e.alertKind==='큐대기'&&!e.resolved).map(e=>e.cycle),
    mails:sent.filter(([,,m])=>m.includes('입력 큐 대기')).map(([c,to])=>[c,to]),
    texts:[...sent.map(([,,m])=>String(m)),...prints].filter(m=>m.includes('입력 큐 대기'))};
}

test('watch 순회: 전송 직전 재확인의 읽기 실패는 상태 변경이 아니다 — 기록 없이 다음 순회에 다시 보고 Enter를 한 번 보낸다',async()=>{
  // devin 실제 꼴: 입력줄 자리표시자가 큐 문구로 바뀐다(`❭`).
  const gone='›\n Thinking…',devin=`이전 출력\n❭ ${QUEUE_BANNER}\n`;
  for(const recheck of [...FAILED,'ledger']){
    const label=JSON.stringify(recheck);
    const once=await watchRun({plan:c=>c===0?{screen:bannerScreen,recheck}:{screen:bannerScreen}});
    assert.deepEqual(once.enters,[1],label);
    assert.equal(once.actions.some(a=>a.startsWith('not-sent')),false,label);
    // 이어지면 Enter는 0번이고, 3번째 순회에 입력큐 경보 하나가 직속 감독에게 간다. 같은 배너로 '큐대기'(5분)를 겹쳐 올리지 않는다.
    const stuck=await watchRun({cycles:9,plan:()=>({screen:devin,recheck})});
    assert.deepEqual([stuck.enters,stuck.actions,stuck.waits,stuck.queue,stuck.mails],
      [[],[],[],[[2,'열림']],[[2,'boss']]],label);
    assert.ok(stuck.texts.some(m=>m.includes(CHECK_FAILED)),label);
    // 2번까지는 조용하고, 확인이 되면 Enter를 한 번 보내고 경보를 닫는다.
    const short=await watchRun({cycles:5,plan:c=>c<2?{screen:bannerScreen,recheck}:{screen:bannerScreen}});
    assert.deepEqual([short.enters,short.queue[0]?.[0]],[[2],2],label);
    const healed=await watchRun({cycles:7,enter:()=>{healed_screen=idle;return {keyDelivery:'sent'};},
      plan:c=>{if(c===0)healed_screen=bannerScreen;return c<4?{screen:bannerScreen,recheck}:{screen:healed_screen};}});
    assert.deepEqual([healed.enters,healed.queue],[[4],[[2,'열림'],[4,'해소']]],label);
  }
  // 읽힌 화면이 달라졌으면 기존대로 상태 변경이다.
  const changed=await watchRun({cycles:1,plan:()=>({screen:bannerScreen,recheck:gone})});
  assert.deepEqual([changed.enters,changed.actions],[[],['not-sent:전송 직전 상태 변경']]);
  // 화면을 못 읽어도 세션이 죽었거나 카드가 바뀌었으면 상태 변경이다.
  const dead=await watchRun({cycles:1,plan:()=>({screen:bannerScreen,recheck:''}),liveAt:(c,armed)=>!armed});
  const card=await watchRun({cycles:1,plan:()=>({screen:bannerScreen,recheck:''}),
    cardAt:(c,nth)=>nth>1?{activity:'waiting'}:{}});
  for(const run of [dead,card])assert.deepEqual([run.enters,run.actions],[[],['not-sent:전송 직전 상태 변경']]);
});

test('TODO-977 watch 순회: 확인 중 코드 예외는 오류 이름만 감시기 화면에 한 줄 남기고, 이어지는 동안 되풀이하지 않는다',async()=>{
  class SecretLeakError extends TypeError{constructor(){super('비밀값 abc123 /tmp/secret');this.name='SecretLeakError';}}
  const lines=run=>run.prints.filter(m=>m.includes('큐 전송 직전 확인 오류'));
  const run=await watchRun({cycles:9,plan:()=>({screen:bannerScreen,recheck:'ledger'}),
    failure:c=>c<4?new SecretLeakError():c<6?new RangeError('다른 값'):new SecretLeakError()});
  assert.deepEqual([run.enters,run.actions,run.queue,run.mails],[[],[],[[2,'열림']],[[2,'boss']]]);
  assert.deepEqual(lines(run).map(m=>/(SecretLeakError|RangeError)/u.exec(m)?.[1]),['SecretLeakError','RangeError','SecretLeakError']);
  assert.ok(![...run.prints,...run.texts].some(m=>/비밀값|abc123|다른 값|\/tmp\/secret/u.test(m)),'값·메시지는 싣지 않는다');
  // 화면을 못 읽은 것('error')은 코드 예외가 아니라 이름을 적지 않는다.
  for(const recheck of FAILED)
    assert.deepEqual(lines(await watchRun({cycles:2,plan:()=>({screen:bannerScreen,recheck})})),[],JSON.stringify(recheck));
});

test('TODO-977 watch 순회: 확인이 한 번 되면 확인 실패 경보를 바로 닫고, 배너가 남은 실제 이유는 새 경보로 한 번 알린다',async()=>{
  const moved=`다른 출력\n${bannerScreen}`,HELD='Enter 전달 뒤 진행 전환을 확인하지 못함',CHANGED='전송 직전 카드·세션·화면이 바뀜';
  // 확인은 0~2번 순회에 실패하고 3번 순회에 된다. blind는 그 뒤 화면을 못 읽는 순회다.
  for(const recheck of ['ledger','']) for(const blind of [null,'throw','']){
    const at=c=>c<3?{screen:bannerScreen,recheck}:blind!==null&&(c===4||c===6)?{screen:blind}:null;
    const both=[[2,'열림',true],[3,'해소',true],[3,'열림',false]],label=JSON.stringify([recheck,blind]);
    const sorted=run=>run.named.toSorted((a,b)=>a[0]-b[0]||(a[1]==='해소'?-1:1));
    // (가) Enter를 보냈는데 배너가 그대로다.
    const held=await watchRun({cycles:8,plan:c=>at(c)??{screen:bannerScreen}});
    assert.deepEqual([held.enters,sorted(held),held.mails],[[3],both,[[2,'boss'],[3,'boss']]],label);
    // (나) 확인해 보니 화면이 바뀌어 있어 보내지 않았다.
    const changed=await watchRun({cycles:8,plan:c=>at(c)??{screen:bannerScreen,...(c===3?{recheck:moved}:{})}});
    assert.deepEqual([changed.enters,sorted(changed),changed.mails],[[],both,[[2,'boss'],[3,'boss']]],label);
    for(const [run,reason] of [[held,HELD],[changed,CHANGED]]){
      assert.ok(run.texts.some(m=>m.includes(reason)),`${label} ${reason}`);
      assert.deepEqual(run.open.filter(kind=>kind==='입력큐'),['입력큐'],label);
    }
    // (다) Enter를 보내 배너가 사라졌다.
    const clear=await watchRun({cycles:8,enter:()=>{healed_screen=idle;return {keyDelivery:'sent'};},
      plan:c=>{if(c===0)healed_screen=bannerScreen;return at(c)??{screen:healed_screen};}});
    assert.deepEqual([clear.enters,clear.named,clear.mails],[[3],both.slice(0,2),[[2,'boss']]],label);
  }
  // 확인 실패 경보가 열린 채 화면을 못 읽거나 감시기를 다시 켜도 그 경보 하나를 그대로 둔다.
  const blind=await watchRun({cycles:7,plan:c=>c===3||c===5?{screen:''}:{screen:bannerScreen,recheck:''}});
  assert.deepEqual([blind.named,blind.mails],[[[2,'열림',true]],[[2,'boss']]]);
  const t=new Date(0).toISOString(),row={kind:'alert',id:`queue-resume:kadan-worker:${t}:1:repo/task:check`,alertKind:'입력큐',
    level:'AMBER',role:'worker',session:'kadan-worker',recipient:'boss',delivered:true,t};
  const resumed=await watchRun({cycles:5,before:[row],plan:c=>c===0?{screen:''}:{screen:bannerScreen,recheck:''}});
  assert.deepEqual([resumed.named,resumed.mails,resumed.enters],[[],[],[]]);
});

test('TODO-977 다른 이유의 입력큐 경보가 이미 열려 있으면 확인이 이어서 실패해도 경보를 겹쳐 열지 않는다',async()=>{
  // 0번 순회에 상태가 바뀌어 일반 경보가 열리고, 화면이 달라진 뒤로는 확인이 계속 실패한다.
  const next=`새 출력\n${bannerScreen}`;
  const run=await watchRun({cycles:7,plan:c=>c===0?{screen:bannerScreen,recheck:next}:{screen:next,recheck:''}});
  assert.deepEqual([run.named,run.mails,run.enters],[[[0,'열림',false]],[[0,'boss']],[]]);
});

test('watch 순회: 입력큐 경보가 열린 채 화면을 못 읽은 순회에는 해소했다 다시 열지 않고, 실제로 풀리면 한 번 해소한다',async()=>{
  const unsafe=`${bannerScreen}Do you want to proceed? [Y/n]\n`;
  const fail=()=>{throw new Error('ambiguous');};
  // [이름, 배너 화면, Enter 함수, Enter 수]
  for(const [name,banner,enter,count] of [['Enter 뒤 배너 유지',bannerScreen,undefined,1],['보내지 않음',unsafe,undefined,0],
    ['전달 실패',bannerScreen,fail,1]]) for(const blind of FAILED){
    const label=`${name} ${JSON.stringify(blind)}`;
    const held=await watchRun({cycles:7,enter,plan:c=>({screen:c===2||c===4?blind:banner})});
    assert.deepEqual([held.queue,held.mails,held.enters.length],[[[0,'열림']],[[0,'boss']],count],label);
    // 못 읽은 순회 뒤 읽힌 화면에서 배너가 사라졌으면 그때 해소하고, 그 뒤의 읽기 실패로 되살아나지 않는다.
    const cleared=await watchRun({cycles:7,enter,plan:c=>({screen:c<2?banner:c===2||c===5?blind:idle})});
    assert.deepEqual([cleared.queue,cleared.mails],[[[0,'열림'],[3,'해소']],[[0,'boss']]],label);
    // 못 읽은 채 세션이 죽으면 죽음 경보가 대신하고(흡수), 카드가 범위를 벗어나면 붙들지 않는다(범위 이탈은 '감시제외'로 닫힌다).
    const dead=await watchRun({cycles:4,enter,plan:c=>({screen:c<2?banner:blind}),liveAt:c=>c<2});
    // 흡수도 원장에 닫힘 한 줄을 남긴다(12-25 F13: 남기지 않으면 역할이 돌아온 뒤에도 현황에 열린 채 남는다). 붙들지 않는 것은 아래 tick 시험이 본다.
    assert.deepEqual([dead.queue,dead.open],[[[0,'열림'],[2,'해소']],['죽음']],label);
    const left=await watchRun({cycles:4,enter,plan:c=>({screen:c<2?banner:blind}),cardAt:c=>c<2?{}:{status:'done'}});
    assert.deepEqual([left.queue,left.open.includes('입력큐')],[[[0,'열림']],false],label);
    assert.equal(left.mails.length,1,label);
  }
  // 감시기를 다시 켠 첫 순회에 못 읽어도, 원장에서 이어받은 열린 경보를 그대로 둔다. 다른 세대의 경보는 붙들지 않는다.
  for(const [started,want] of [[new Date(0).toISOString(),[]],['다른 세대',[[0,'해소']]]]){
    const row={kind:'alert',id:`queue-resume:kadan-worker:${started}:1:repo/task`,alertKind:'입력큐',
      level:'AMBER',role:'worker',
      session:'kadan-worker',recipient:'boss',delivered:true,t:new Date(0).toISOString()};
    assert.deepEqual((await watchRun({cycles:1,before:[row],plan:()=>({screen:''})})).queue,want,started);
  }
  // 열린 경보가 있는 채 배너 화면이 바뀌고 그 재확인만 실패해도 경보는 그대로다.
  const next=`새 출력\n${bannerScreen}`;
  const moved=await watchRun({cycles:4,enter:fail,
    plan:c=>c===1?{screen:next,recheck:''}:{screen:c?next:bannerScreen}});
  assert.deepEqual([moved.queue,moved.mails],[[[0,'열림']],[[0,'boss']]]);
});

test('TODO-979 watch 순회: 보류된 입력큐 경보를 이어받은 첫 순회에 화면을 못 읽으면 이유 자리에 고정 문구를 쓴다',async()=>{
  const t=new Date(0).toISOString();
  const row={kind:'alert',id:`queue-resume:kadan-worker:${t}:1:repo/task`,alertKind:'입력큐',level:'AMBER',role:'worker',
    session:'kadan-worker',recipient:'boss',delivered:false,held:true,t};
  for(const blind of FAILED){
    const label=JSON.stringify(blind),run=await watchRun({cycles:1,before:[row],plan:()=>({screen:blind})});
    assert.deepEqual([run.enters,run.mails],[[],[[0,'boss']]],label);
    assert.ok(run.texts.length>0,label);
    for(const text of run.texts){
      assert.doesNotMatch(text,/undefined|null/,label);
      assert.match(text,/입력 큐 대기 kadan-worker \(화면 확인 필요\)/,label);
    }
  }
  // 이유를 아는 경보는 그 이유를 그대로 쓴다.
  const known=await watchRun({cycles:1,plan:()=>({screen:`${bannerScreen}Do you want to proceed? [Y/n]\n`})});
  assert.match(known.texts[0],/입력 큐 대기 kadan-worker \(승인 질문이 함께 표시됨\)/);
});

// 같은 QueueResume 하나로 순회를 이어 돈다(감시기와 같다). step: 확인 결과 값, 함수면 부른다. undefined면 배너가 없는 순회다.
function checker(){
  const f=fixture(),prints=[],q=new QueueResume({...f.opts,print:m=>prints.push(String(m))});
  let open=[];
  return {f,q,prints,async tick(step,{screen=bannerScreen,tasks=[{role:'worker',taskId:'task'}],sessions=['kadan-worker'],
    activity='running'}={}){
    f.seen.screen=screen;
    await q.tick({entries:f.entries,now:0,tasks,openAlerts:open,
      cards:[{id:'task',key:'repo/task',role:'worker',status:'assigned',activity}],
      observations:new Map(sessions.map(s=>[s,{...f.seen}])),fresh:()=>typeof step==='function'?step():step});
    open=q.alerts;
    return q.alerts.map(a=>a.line);
  }};
}

test('TODO-977 확인이 3회 연속 실패하면 입력큐 경보를 한 번 열어 두고, Enter·원장 줄은 0이다',async()=>{
  const boom=()=>{throw new TypeError('값');};
  for(const [name,step] of [['error','error'],['오류 이름',{error:'TypeError'}],['예외',boom]]){
    const c=checker(),seen=[],ids=new Set();
    for(let i=0;i<8;i++){seen.push(await c.tick(step));for(const a of c.q.alerts)ids.add(a.id);}
    assert.deepEqual(seen,[[],[],...Array(6).fill([CHECK_FAILED])],name);
    assert.deepEqual([ids.size,c.f.sent.length,c.f.entries.length],[1,0,0],name);
    assert.ok(c.prints.length<=1&&!c.prints.some(m=>m.includes('값')),name);
  }
});

test('TODO-977 확인이 한 번 되거나 배너가 사라지거나 볼 것이 없어지면 연속 횟수를 0으로 돌린다',async()=>{
  for(const [name,break_] of [['상태 변경',c=>c.tick(false,{screen:`다른 출력\n${bannerScreen}`})],
    ['배너 사라짐',c=>c.tick('error',{screen:idle})],['카드가 쉬는 중',c=>c.tick('error',{activity:'waiting'})],
    ['세션이 목록에서 빠짐',c=>c.tick('error',{sessions:[]})],['다른 실행',c=>c.tick('error',{tasks:[{role:'worker',taskId:'other'}]})]]){
    const c=checker();
    await c.tick('error');await c.tick('error');await break_(c);
    for(const step of ['error','error'])
      assert.ok(!(await c.tick(step)).includes(CHECK_FAILED),name);
  }
  // 확인이 되면 Enter를 한 번 보내고 확인 실패 경보는 남지 않는다.
  const c=checker();
  c.f.screens.push('›\n Thinking…');
  for(let i=0;i<4;i++)await c.tick('error');
  assert.deepEqual([await c.tick(true),c.f.sent.length],[[],1]);
  // 화면을 못 읽은 순회는 확인이 아니다: 횟수도 열린 경보도 그대로 잇는다.
  const blind=checker();
  await blind.tick('error');await blind.tick('error');
  assert.deepEqual(await blind.tick('error',{screen:''}),[]);
  assert.deepEqual(await blind.tick('error'),[CHECK_FAILED]);
  assert.deepEqual(await blind.tick('error',{screen:''}),[CHECK_FAILED]);
});

test('TODO-977 오류 이름은 처음·바뀔 때·풀린 뒤 다시 날 때만 한 줄이고, 이름 꼴이 아니면 싣지 않는다',async()=>{
  const c=checker(),type={error:'TypeError'},range={error:'RangeError'};
  for(const step of [type,type,'error',type,range,range])await c.tick(step);
  assert.deepEqual(c.prints.map(m=>/[A-Z]\w+Error/u.exec(m)?.[0]),['TypeError','RangeError']);
  await c.tick('error',{screen:idle});
  await c.tick(range);
  assert.equal(c.prints.length,3,'풀린 뒤 다시 나면 새로 적는다');
  for(const name of ['비밀값 abc','/tmp/secret','a'.repeat(200),undefined,null,42,'Type\nError']){
    const odd=checker();
    await odd.tick({error:name});
    assert.equal(odd.prints.length,1);
    assert.ok(!/비밀값|secret|aaaa|42|undefined|null|\n/u.test(odd.prints[0]),odd.prints[0]);
  }
  // 세션이 많고 오래 이어져도 기억은 지금 실패 중인 세션 수만큼이다.
  const many=checker(),names=Array.from({length:50},(_,i)=>`kadan-w${i}`);
  for(let i=0;i<20;i++)await many.tick('error',{sessions:names});
  assert.deepEqual([many.q.failures.size,many.f.entries.length],[50,0]);
  await many.tick('error',{sessions:names.slice(0,3)});
  assert.equal(many.q.failures.size,3);
});

test('못 읽은 순회에는 살아 있는 같은 세대·같은 실행의 열린 입력큐 경보만 잇는다',async()=>{
  const key='kadan-worker:start:1:task',open=(id,kind='입력큐')=>({id,kind,session:'kadan-worker'});
  const mine=open(`queue-resume:${key}`),check=open(`queue-resume:${key}:check`);
  const others=[open('queue-resume:kadan-worker:old:1:task'),open('queue-resume:kadan-worker:start:2:task'),
    open('queue-resume:kadan-worker:start:1:other'),open('queued:kadan-worker','큐대기')];
  // [화면, 살아 있음, 열린 경보, 이어질 경보]
  for(const [screen,alive,openAlerts,want] of [['',true,[mine,...others],[mine]],
    [null,true,[mine],[mine]],['',true,[check,...others],[check]],[idle,true,[check],[]],['',true,others,[]],
    ['',true,[],[]],[null,false,[mine],[]],[idle,true,[mine],[]]]){
    const f=fixture();f.seen.screen=screen;f.seen.alive=alive;
    const q=new QueueResume(f.opts);
    await q.tick({entries:f.entries,now:0,tasks:[{role:'worker',taskId:'task'}],cards:[],fresh:()=>true,openAlerts,
      observations:new Map([['kadan-worker',f.seen]])});
    assert.deepEqual([q.alerts,f.entries,f.sent],[want,[],[]],JSON.stringify({screen,alive}));
  }
});

test('watch 순회: 입력큐 경보가 열린 뒤 선택 창이 뜨면 해소되고 선택창 경보로 넘어간다',async()=>{
  const {accountDialog}=await import('./fixtures/choice-dialog-screens.mjs');
  const run=await watchRun({cycles:4,plan:c=>({screen:c<2?bannerScreen:accountDialog()})});
  assert.deepEqual(run.queue,[[0,'열림'],[2,'해소']]);
});

test('SQLite 저장소에서 사건과 중복 방지가 지켜진다',async()=>{
  const runs=[];
  for(const backend of ['sqlite']){
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'kadan-queue-'));
    if(backend==='sqlite'){createDatabase(home);writeStorageMarker(home,'sqlite');}
    const sent=[];
    const seen={role:'worker',alive:true,pid:1,expectedPid:1,startedAt:'start',screen:bannerScreen};
    const tasks=[{role:'worker',taskId:'task'}],cards=[{id:'task',key:'repo/task',role:'worker',status:'assigned',activity:'running'}];
    for(let i=0;i<3;i++){
      const q=new QueueResume({record:e=>appendLedger(e,home),sleep:async()=>{},
        sendEnter:(...a)=>{sent.push(a);return {keyDelivery:'sent',inputAcceptance:'unconfirmed'};},readScreen:()=>bannerScreen});
      await q.tick({entries:readLedger(home),now:i,tasks,cards,observations:new Map([['kadan-worker',seen]]),fresh:()=>true});
    }
    runs.push({sentCount:sent.length,actions:readLedger(home).filter(e=>e.kind==='queue-resume').map(e=>e.action)});
  }
  assert.equal(runs[0].sentCount,1);
  assert.deepEqual(runs[0].actions,['attempt','sent','transition']);
});

test('격리 실제 tmux: 빈 Enter는 빈 줄만 제출하고 copy mode에서는 막힌다',()=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'kadan-queue-tmux-'));
  const session=`queue-test-${process.pid}`,socket=`queue-test-${process.pid}-${Date.now()}`;
  const received=path.join(home,'received');
  const transcript=[];
  const call=(bin,args,input)=>{const p=spawnSync(bin,args,{input,encoding:'utf8',timeout:10000});transcript.push({args,input,exit:p.status,stdout:p.stdout,stderr:p.stderr});return p;};
  const tmux=(args,input)=>{const p=call('tmux',['-L',socket,...args],input);assert.equal(p.status,0,p.stderr);return p.stdout;};
  const run=(args,input)=>{const p=call('tmux',['-L',socket,...args],input);if(p.status!==0)throw new Error(p.stderr);return p.stdout;};
  const receiver=path.join(home,'receiver.mjs');
  fs.writeFileSync(receiver,`import fs from 'node:fs';import readline from 'node:readline';readline.createInterface({input:process.stdin}).on('line',l=>fs.appendFileSync(${JSON.stringify(received)},l+'\\n'));`);
  const contents=()=>fs.existsSync(received)?fs.readFileSync(received,'utf8'):'';
  let started=false;
  try{
    tmux(['new-session','-d','-s',session,'-x','80','-y','24',`'${process.execPath}' '${receiver}'`]);started=true;
    spawnSync('sleep',['0.5']);
    const receipt=sendTmuxEnter(session,{run});
    assert.deepEqual(receipt,{keyDelivery:'sent',inputAcceptance:'unconfirmed'});
    spawnSync('sleep',['0.3']);
    assert.equal(contents(),'\n','본문 없이 빈 줄 하나만 제출된다');
    assert.doesNotMatch(tmux(['capture-pane','-p','-t',session]),/queued|Enter/,'아무 텍스트도 입력창에 남기지 않는다');
    tmux(['copy-mode','-t',session]);
    assert.throws(()=>sendTmuxEnter(session,{run}),e=>e.code==='KADAN_PANE_IN_MODE');
    spawnSync('sleep',['0.2']);assert.equal(contents(),'\n');
    tmux(['send-keys','-t',session,'-X','cancel']);
  }finally{
    if(started)call('tmux',['-L',socket,'kill-session','-t',session]);
    fs.writeFileSync(path.join(home,'transcript.json'),JSON.stringify(transcript,null,2)+'\n');
    console.log(`입력 큐 Enter 증거: ${home}/transcript.json / socket=${socket}`);
  }
});
