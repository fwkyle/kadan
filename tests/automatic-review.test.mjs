import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {DatabaseSync,StatementSync} from 'node:sqlite';
import {AutomaticReview} from '../src/automatic-review.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {CardStore} from '../src/card-store.mjs';
import {createDatabase,writeStorageMarker,appendStream,storagePath,storageVersion} from '../src/storage.mjs';
import {appendLedger,readLedger,readMailLedger,readTaskLedger,readMailBody,saveMailBody} from '../src/ledger.mjs';
import {guardedSend} from '../src/cli.mjs';
import {workCommand} from '../src/work-command.mjs';
import {resolveWorkMail} from '../src/work-mail.mjs';

function fixture(){
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'kadan-auto-review-'));
 createDatabase(home);writeStorageMarker(home,'sqlite');
 const works=new WorkStore(home),cards=new CardStore(home),key='test/automatic';
 works.create({key,title:'자동 전달 시험',goal:'독립검수 완료',scope:'시험 파일',acceptance:'필수 시험',owner:'test-super',board:'test',repoPath:home});
 const pids={'test-worker':'10001','test-reviewer':'10002','test-super':'10003'},sent=[];
 const floor={name:'tmux',alive:n=>!!pids[n.slice(6)],pid:n=>pids[n.slice(6)],read:()=>'',send:(name,message)=>{sent.push({name,message});return {};}};
 const start=(role,pid)=>{pids[role]=pid;appendLedger({kind:'start',role,session:`kadan-${role}`,floor:'tmux',panePid:pid,cmd:'codex --model test-model'},home);};
 for(const [role,pid] of Object.entries(pids))start(role,pid);
 for(const id of ['implementation','review']){let c=cards.create({repo:'test',id,repoPath:home,body:`# 原本 ${id}\n최초 지시를 그대로 따른다`});cards.update(c.key,{status:'ready',scope:'시험 파일'},{revision:1,note:'승인'});}
 let beforeSend=()=>{},observe=()=>null;
 const context={home,by:'test-super',floor,observeDone:s=>observe(s),send:({role,pid,message,taskId,workKey,executionKey,roleProfile,transmit})=>{
  beforeSend({role,taskId});
  return guardedSend({floor:{...floor,send:(n,m)=>transmit(()=>floor.send(n,m))},role,session:`kadan-${role}`,message,taskId,roleProfile,recordedPid:pid,
   env:{KADAN_HOME:home,KADAN_ROLE:'test-super'},readEntries:()=>readLedger(home),record:e=>appendLedger(e,home),saveBody:(d,b)=>saveMailBody(d,b,home),mailContext:{workKey,executionKey}});
 }};
 const auto=new AutomaticReview(context);
 const configure=(extra={})=>auto.configure(key,{revision:works.get(key).revision,implementation:'test/implementation',review:'test/review',worker:'test-worker',reviewer:'test-reviewer',notify:'test-super',...extra});
 const report=(outcome='implemented',write=true)=>{
  const s=auto.get(key),resultFile=cards.get(s.current.key).resultPath;if(write)fs.writeFileSync(resultFile,'실제 결과 원문 '+outcome);
  const r=new AutomaticReview({...context,by:s.current.role});return r.report(key,{execution:s.current.key,outcome});
 };
 const done=(result='ok')=>{const s=auto.get(key);appendLedger({kind:'done',role:s.current.role,taskId:s.current.key.split('/')[1],result},home);};
 const finish=(outcome)=>{report(outcome);done();return auto.step(key);};
 return {home,key,auto,works,cards,pids,floor,sent,start,context,configure,report,done,finish,before:fn=>{beforeSend=fn;},observe:fn=>{observe=fn;}};
}

test('구현→독립검수→동일 작업자 수정→조기 PASS, 새 실행ID·원문참조·감독 1회',()=>{
 const f=fixture();f.configure();let s=f.auto.step(f.key);
 assert.equal(s.phase,'implementation');assert.equal(s.status,'waiting');
 const first=s.current.key;assert.match(f.cards.get(first).body,/원본 지시:/);assert.doesNotMatch(f.cards.get(first).body,/原本/);
 s=f.finish('implemented');assert.equal(s.phase,'review');assert.equal(s.current.role,'test-reviewer');assert.equal(s.round,1);
 assert.equal(f.cards.get(first).result.path,f.cards.get(first).resultPath);
 assert.equal(f.cards.get(first).result.outcome,'implemented');
 assert.notEqual(f.cards.get(first).resultPath,f.cards.get(s.current.key).resultPath);
 assert.equal(fs.readFileSync(f.cards.get(first).resultPath,'utf8'),'실제 결과 원문 implemented');
 s=f.finish('changes');assert.equal(s.phase,'fix');assert.equal(s.current.role,'test-worker');assert.equal(s.round,2);
 s=f.finish('implemented');assert.equal(s.phase,'review');s=f.finish('pass');
 assert.equal(s.status,'pass');assert.equal(s.notification.status,'sent');assert.equal(f.works.get(f.key).status,'open');
 for(let i=0;i<3;i++)f.auto.step(f.key);
 const mail=readMailLedger(f.home),sends=mail.filter(e=>e.kind==='send'&&e.transport!=='mailbox');
 const completions=mail.filter(e=>e.kind==='send'&&e.completion),tasks=readTaskLedger(f.home);
 assert.equal(sends.length,5);assert.equal(sends.filter(e=>!e.taskId).length,1);
 const notice=sends.find(e=>!e.taskId);
 assert.equal(notice.executionKey,s.current.key);assert.equal(notice.workKey,f.key);
 assert.equal(notice.notificationOnly,undefined);
 assert.ok(readMailBody(notice.digest,f.home).includes(`우편 ID: ${notice.mailId}`));
 assert.equal(f.sent.length,5,'실제 화면 전달은 발령 4건과 감독 최종 통지 1건이다');
 assert.equal(f.sent.filter(e=>e.name==='kadan-test-super').length,1);
 assert.equal(tasks.filter(e=>e.kind==='dispatch').length,4);
 assert.equal(mail.filter(e=>e.kind==='send').length,9);assert.equal(completions.length,4);
 for(const dispatch of tasks.filter(e=>e.kind==='dispatch')){
  const stored=completions.filter(e=>e.replyTo===dispatch.mailId);assert.equal(stored.length,1);
  const completion=stored[0],done=tasks.find(e=>e.kind==='done'&&e.completionMailId===completion.mailId);
  assert.ok(done);assert.equal(completion.by,dispatch.role);assert.equal(completion.role,dispatch.by);
  assert.equal(completion.transport,'mailbox');assert.equal(completion.systemGenerated,'task-completion');
  assert.equal(completion.taskId,undefined);assert.equal(completion.executionKey,dispatch.executionKey);
  assert.equal(completion.workKey,dispatch.workKey);assert.equal(completion.result,done.result);
  const body=readMailBody(completion.digest,f.home);assert.equal(typeof body,'string');
  assert.ok(f.sent.every(e=>e.message!==body),'저장 완료 통지는 화면에 주입하지 않는다');
 }
 assert.deepEqual(sends.map(e=>e.roleProfile),['worker','reviewer','worker','reviewer','conductor']);
 assert.ok(f.sent.slice(0,4).every(x=>x.message.includes('완료 방식: 자동.')));
 assert.equal(new Set(sends.filter(e=>e.taskId).map(e=>e.taskId)).size,4);
 assert.ok(f.sent.every(x=>!/^\s*KADAN:DONE\s+\S+\s+(?:ok|failed)\s*$/m.test(x.message)));
 assert.deepEqual(f.works.get(f.key).executions.map(x=>[x.phase,x.round]),[['implementation',1],['review',1],['fix',2],['review',2]]);
});

test('자동 최종 통지는 owner가 아닌 슈퍼 수신자의 명시 profile을 존중한다',()=>{
 const f=fixture();f.start('test-top','20003');
 appendLedger({kind:'start',role:'test-top',session:'kadan-test-top',floor:'tmux',panePid:'20003',roleProfile:'super'},f.home);
 f.configure({notify:'test-top'});f.auto.step(f.key);f.finish('implemented');const state=f.finish('pass');
 assert.equal(state.notification.status,'sent');
 const notice=readLedger(f.home).filter(e=>e.kind==='send').at(-1);
 assert.equal(notice.role,'test-top');assert.equal(notice.roleProfile,'super');
 assert.match(f.sent.at(-1).message,/next action/);assert.match(f.sent.at(-1).message,/kadan work show test\/automatic/);
 assert.equal(f.works.get(f.key).status,'open');
});

// KDN-TODO-767: 끊어진 실행 주소를 그대로 붙이면 통지가 막혀, 멈춘 사실을 감독이 받지 못했다.
for(const [name,relink] of [['연결 해제',false],['다른 업무로 이동',true]]){
 test(`도는 중에 실행 연결이 끊기면(${name}) 멈추고, 업무만 연결한 통지 한 번에 끊어진 실행을 적는다`,()=>{
  const f=fixture();f.configure();const execution=f.auto.step(f.key).current.key;
  const sends=()=>readMailLedger(f.home).filter(e=>e.kind==='send'),before=[f.sent.length,sends().length];
  f.works.change(f.key,'unlink',{execution},{revision:f.works.get(f.key).revision,by:'test-super',note:'연결 해제'});
  if(relink){
   f.works.create({key:'test/other',title:'옮긴 업무',goal:'g',scope:'s',acceptance:'a',owner:'test-super',board:'test',repoPath:f.home});
   f.works.change('test/other','link',{execution,phase:'implementation',round:1},{revision:1,by:'test-super',note:'이동'});
  }
  const s=f.auto.step(f.key);
  assert.equal(s.status,'exception');assert.match(s.reason,/실행 연결 변경/);
  assert.equal(s.notification.status,'sent',JSON.stringify(s.notification));
  assert.deepEqual([f.sent.length,sends().length],before.map(n=>n+1));
  const notice=sends().at(-1);
  assert.deepEqual([notice.role,notice.workKey,notice.executionKey,notice.taskId],['test-super',f.key,undefined,undefined]);
  assert.ok(f.sent.at(-1).message.includes(`실행 ${execution}(업무와 연결이 끊김)`),f.sent.at(-1).message);
  f.auto.step(f.key);assert.equal(f.sent.length,before[0]+1,'다시 보내지 않는다');
 });
}

// 잠금 전에 카드 요약을 이어 읽어도, 무관한 카드가 손상됐을 때의 판정과 통지는 모든 카드를 읽던 때와 같아야 한다(KDN-TODO-259).
for(const [name,reason,damage] of [
 ['본문이 없으면',/ENOENT.*far\/card\.md/,f=>fs.renameSync(f.cards.get('test/far').path,path.join(f.home,'moved.md'))],
 ['현재값이 이력과 어긋나면',/카드 이력 손상/,f=>{
  const db=new DatabaseSync(path.join(f.home,'kadan.sqlite'));
  try{db.exec(`UPDATE heads SET payload=json_set(payload,'$.title','어긋남') WHERE stream='cards/test/far/events.jsonl'`);}
  finally{db.close();}
 }],
])test(`무관한 카드의 ${name} 자동 전달이 멈춘다`,()=>{
 const f=fixture();f.cards.create({repo:'test',id:'far',repoPath:f.home,body:'# 무관'});
 f.configure();f.auto.step(f.key);f.report('implemented');f.done();damage(f);
 const s=f.auto.step(f.key);
 assert.equal(s.status,'exception');assert.match(s.reason,reason);
 // 본문이 없으면 통지의 작업 주소도 풀지 못한다(예전과 같다). 현재값만 어긋난 때는 중단 통지가 나간다.
 assert.equal(f.sent.filter(e=>e.message.includes('자동 전달 결과:')).length,name.startsWith('본문')?0:1);
});

// 본문은 DB 밖의 파일이라 카드 줄이 그대로여도 바뀔 수 있다. 잠금 안에서 다시 확인한다.
const bodyOf=f=>f.cards.dir('test/far')+'/card.md';
for(const [name,reason,damage] of [
 ['본문이 사라지면',/ENOENT.*far\/card\.md/,f=>fs.renameSync(bodyOf(f),path.join(f.home,'moved.md'))],
 ['본문 자리가 폴더면',/EISDIR/,f=>{fs.renameSync(bodyOf(f),path.join(f.home,'moved.md'));fs.mkdirSync(bodyOf(f));}],
 ['본문을 읽을 수 없으면',/EACCES/,f=>fs.chmodSync(bodyOf(f),0)],
 ['카드 주소가 한 칸이면',/카드 주소는 저장소\/카드ID/,f=>appendStream(f.home,'cards/invalid/events.jsonl',{key:'invalid',revision:1})],
])for(const [when,gap] of [['미리',false],['읽어 둔 뒤 잠금 직전에',true]]){
 test(`자동 전달 설정: 무관한 카드의 ${name} 거절한다(${when})`,{skip:reason.source==='EACCES'&&process.getuid?.()===0},t=>{
  const f=fixture();f.cards.create({repo:'test',id:'far',repoPath:f.home,body:'# 무관'});
  if(!gap)damage(f);
  assert.throws(()=>atLock(t,()=>f.configure(),()=>{if(gap)damage(f);}),reason);
  assert.equal(f.auto.get(f.key),null);
 });
}
for(const [name,damage] of [
 ['폴더',f=>{fs.renameSync(bodyOf(f),path.join(f.home,'moved.md'));fs.mkdirSync(bodyOf(f));}],
 ['한 칸 주소',f=>appendStream(f.home,'cards/invalid/events.jsonl',{key:'invalid',revision:1})],
])test(`자동 전달 걸음: 무관한 카드의 본문 자리나 주소가 잘못되면 발령하지 않는다(${name})`,()=>{
 const f=fixture();f.cards.create({repo:'test',id:'far',repoPath:f.home,body:'# 무관'});
 f.configure();damage(f);
 assert.equal(f.auto.step(f.key).status,'exception');assert.equal(f.sent.length,0);
});

test('3라운드 경계는 한번 통지, 4라운드는 새 두 세션 확인 후에만 시작',()=>{
 const f=fixture();f.configure();f.auto.step(f.key);
 for(let i=1;i<=3;i++){
  f.finish('implemented');const s=f.finish('changes');assert.equal(s.status,['waiting','gate','boundary'][i-1]);
  if(i===2){f.configure();f.auto.step(f.key);}
 }
 // 발령 6건 + 2라운드 관문 통지 1건 + 경계 통지 1건.
 assert.equal(f.works.get(f.key).executions.length,6);f.auto.step(f.key);assert.equal(f.sent.length,8);
 assert.throws(()=>f.configure({nextBlock:true}),/교대/);
 f.start('test-worker-2','20001');assert.throws(()=>f.configure({nextBlock:true,worker:'test-worker-2'}),/교대/);
 f.start('test-reviewer-2','20002');f.configure({nextBlock:true,worker:'test-worker-2',reviewer:'test-reviewer-2'});
 const s=f.auto.step(f.key);assert.equal(s.round,4);assert.equal(s.block,2);assert.equal(s.phase,'fix');assert.equal(s.current.role,'test-worker-2');
});

test('업무 전체 18라운드까지만 허용, 6블록 세션 교대로 상한을 초기화하지 않음',()=>{
 const f=fixture();f.configure();f.auto.step(f.key);
 for(let round=1;round<=18;round++){
  f.finish('implemented');const s=f.finish('changes');
  if(round%3===0&&round<18){
   f.start(`test-w-${round}`,String(30000+round));f.start(`test-r-${round}`,String(40000+round));
   f.configure({nextBlock:true,worker:`test-w-${round}`,reviewer:`test-r-${round}`});f.auto.step(f.key);
  }else if(round===18)assert.equal(s.status,'limit');
  else if(round===2){assert.equal(s.status,'gate');f.configure();f.auto.step(f.key);}
  else assert.equal(s.status,'waiting',`${round}라운드`); // 관문은 2라운드에만 있다
 }
 assert.equal(f.works.get(f.key).executions.length,36);assert.throws(()=>f.configure({nextBlock:true}),/블록 경계/);assert.equal(f.works.get(f.key).status,'open');
});

// 2라운드 관문(KDN-TODO-534): 2라운드 검수도 수정 필요면 감독이 확인할 때까지 3라운드 수정을 보내지 않는다.
const toRound2Review=(f,extra)=>{f.configure(extra);f.auto.step(f.key);f.finish('implemented');f.finish('changes');return f.finish('implemented');};
const toGate=(f,extra)=>{toRound2Review(f,extra);return f.finish('changes');};
const superSent=f=>f.sent.filter(e=>e.name==='kadan-test-super');

test('2라운드 검수가 수정 필요면 관문에서 멈춰 감독에게 한 번만 알리고, 감독이 같은 두 세션으로 다시 설정해야 3라운드가 간다',()=>{
 const f=fixture();let s=toGate(f);
 assert.deepEqual([s.status,s.phase,s.round,s.block],['gate','review',2,1]);assert.equal(s.notification.status,'sent');
 assert.equal(f.works.get(f.key).executions.length,4,'3라운드 실행을 만들지 않는다');
 assert.equal(f.sent.filter(e=>e.name==='kadan-test-worker').length,2);
 for(let i=0;i<3;i++)f.auto.step(f.key);
 new AutomaticReview(f.context).step(f.key);
 assert.equal(superSent(f).length,1);
 for(const part of ['/ gate /','범위 잠금','경고선','auto-configure','auto-run'])assert.ok(superSent(f)[0].message.includes(part),part);
 // 문서의 순서대로: 감독이 업무에 범위를 적으면(revision이 오른다) 새 작업자가 읽는 work show에 보이고, 그 뒤 이어 갈 수 있다.
 const review=s.report,command=(args,flags={})=>workCommand([...args,f.key],flags,{home:f.home,by:'test-super'});
 command(['update'],{revision:f.works.get(f.key).revision,note:'2라운드 관문 확인',progress:'3라운드 범위: 크래시·직전 수정 회귀만'});
 assert.equal(command(['show']).progress,'3라운드 범위: 크래시·직전 수정 회귀만');
 s=f.configure();
 assert.deepEqual([s.status,s.phase,s.round,s.block,s.current,s.notification],['ready','fix',3,1,null,null]);
 assert.equal(s.previous.sha256,review.sha256,'2라운드 검수 결과를 직전 결과로 넘긴다');
 s=f.auto.step(f.key);
 assert.deepEqual([s.status,s.phase,s.round,s.current.role],['waiting','fix',3,'test-worker']);
 assert.ok(f.cards.get(s.current.key).body.includes(review.resultFile));
 f.finish('implemented');s=f.finish('changes');
 assert.deepEqual([s.status,s.round],['boundary',3]);assert.equal(superSent(f).length,2);
});

test('관문을 넘긴 3라운드 검수가 합격이면 그대로 PASS로 끝난다',()=>{
 const f=fixture();toGate(f);f.configure();f.auto.step(f.key);f.finish('implemented');
 const s=f.finish('pass');assert.deepEqual([s.status,s.round],['pass',3]);
});

const REFUSED=[
 ['--next-block',f=>f.configure({nextBlock:true}),/--next-block 없이/],
 ['작업자 교체',f=>{f.start('test-worker-2','20001');f.configure({worker:'test-worker-2'});},/같은 작업자·검수자 세션/],
 ['검수자 교체',f=>{f.start('test-reviewer-2','20002');f.configure({reviewer:'test-reviewer-2'});},/같은 작업자·검수자 세션/],
 ['두 담당 맞바꿈',f=>f.configure({worker:'test-reviewer',reviewer:'test-worker'}),/같은 작업자·검수자 세션/],
 ['같은 이름의 새 세션',f=>{f.start('test-worker','20003');f.configure();},/같은 작업자·검수자 세션/],
 ['책임 감독이 아닌 호출',f=>new AutomaticReview({...f.context,by:'test-worker'}).configure(f.key,{revision:f.works.get(f.key).revision,implementation:'test/implementation',review:'test/review',worker:'test-worker',reviewer:'test-reviewer'}),/책임 감독/],
 ['지난 revision',f=>f.configure({revision:1}),/최신 revision/],
 ['다른 원본',f=>f.configure({implementation:'test/review'}),/원본·시한을 변경할 수 없습니다/],
 ['시한 추가',f=>f.configure({deadline:'2099-01-01T00:00:00Z'}),/원본·시한을 변경할 수 없습니다/],
 ['원본 본문 변경',f=>{fs.appendFileSync(f.cards.get('test/implementation').path,'\n범위 추가');f.configure();},/원본 범위 변경/],
 ['업무 범위 변경',f=>{f.works.change(f.key,'update',{scope:'새 범위'},{revision:f.works.get(f.key).revision,by:'test-super',note:'변경'});f.configure();},/업무 범위 또는 실행 연결 변경/],
];
for(const [name,act,message] of REFUSED)test(`2라운드 관문에서 거절하고 관문에 그대로 둔다: ${name}`,()=>{
 const f=fixture(),before=toGate(f),sent=f.sent.length;
 assert.throws(()=>act(f),message);
 assert.deepEqual(f.auto.get(f.key),before);assert.equal(f.sent.length,sent);assert.equal(f.works.get(f.key).executions.length,4);
});

test('관문·블록 경계가 아닌 상태는 다시 설정해 덮을 수 없다',()=>{
 const refuse=(f,status,message=/덮을 수 없습니다/)=>{
  assert.equal(f.auto.get(f.key).status,status);assert.throws(()=>f.configure(),message);assert.equal(f.auto.get(f.key).status,status);
 };
 let f=fixture();f.configure();refuse(f,'ready');f.auto.step(f.key);refuse(f,'waiting');
 f.finish('implemented');f.finish('pass');refuse(f,'pass');
 f=fixture();f.configure();f.auto.step(f.key);f.report('exception');f.done();f.auto.step(f.key);refuse(f,'exception');
 f=fixture();toGate(f);f.configure();refuse(f,'ready');f.auto.step(f.key);refuse(f,'waiting');
 f.finish('implemented');f.finish('changes');refuse(f,'boundary');
});

// 업데이트 전 프로그램은 2라운드 검수 뒤 바로 3라운드 수정을 보냈다. 그때 저장된 상태를 같은 순서로 만든다.
class BeforeGate extends AutomaticReview{
 stop(s,reason,status){return status==='gate'?this.save(s,{phase:'fix',round:s.round+1,status:'ready'}):super.stop(s,reason,status);}
 reserveNotice(s){
  if(s.status!=='ready')return super.reserveNotice(s);
  const next=this.prepare(s);this.guard(next,{target:next.current.role});
  return {state:this.save(next,{status:'sending',claim:'before',claimOwner:process.pid,baseline:''}),kind:'execution'};
 }
}
for(const [name,reach,rest] of [
 ['1라운드 구현 중',f=>{f.configure();f.auto.step(f.key);},[['implemented','review',1],['changes','fix',2],['implemented','review',2],['changes','gate',2]]],
 ['1라운드 검수 중',f=>{f.configure();f.auto.step(f.key);f.finish('implemented');},[['changes','fix',2],['implemented','review',2],['pass','pass',2]]],
 ['2라운드 수정 중',f=>{f.configure();f.auto.step(f.key);f.finish('implemented');f.finish('changes');},[['implemented','review',2],['changes','gate',2]]],
 ['2라운드 검수 중',f=>toRound2Review(f),[['changes','gate',2]]],
 ['3라운드 수정 중',f=>toGate(f),[['implemented','review',3],['changes','boundary',3]]],
 ['3라운드 검수 중',f=>{toGate(f);f.finish('implemented');},[['pass','pass',3]]],
 ['블록 경계',f=>{toGate(f);f.finish('implemented');f.finish('changes');},[]],
])test(`업데이트 전에 돌던 자동 전달이 이어진다: ${name}`,()=>{
 const f=fixture();const auto=f.auto,step=auto.step;
 // 앞부분만 옛 순서로 돌린다. 저장된 줄은 그대로 두고 새 프로그램이 이어받는다.
 const old=new BeforeGate(f.context);auto.step=key=>old.step(key);reach(f);
 const history=new DatabaseSync(path.join(f.home,'kadan.sqlite'),{readOnly:true});
 try{assert.equal(history.prepare("SELECT count(*) n FROM events WHERE stream=? AND json_extract(payload,'$.status')='gate'").get(`automatic-review/${f.key}/events.jsonl`).n,0);}
 finally{history.close();}
 auto.step=step;
 for(const [outcome,want,round] of rest){
  const s=f.finish(outcome);
  assert.deepEqual([['review','fix'].includes(want)?s.phase:s.status,s.round],[want,round],s.reason);
 }
 if(name==='블록 경계'){
  assert.equal(f.auto.get(f.key).status,'boundary');
  f.start('test-worker-2','20001');f.start('test-reviewer-2','20002');
  f.configure({nextBlock:true,worker:'test-worker-2',reviewer:'test-reviewer-2'});
  const s=f.auto.step(f.key);assert.deepEqual([s.status,s.phase,s.round,s.block],['waiting','fix',4,2]);
 }
});

test('관문 통지가 나간 뒤 프로그램이 죽어도 다시 보내지 않고, 관문에서 이어 갈 수 있다',()=>{
 const f=fixture();toRound2Review(f);const original=f.context.send;
 f.auto.send=()=>{throw Object.assign(new Error('응답 유실'),{delivery:'unknown'});};
 const s=f.finish('changes');assert.deepEqual([s.status,s.notification.status],['gate','unknown']);
 f.auto.send=original;f.auto.step(f.key);assert.equal(superSent(f).length,0);
 f.configure();assert.equal(f.auto.step(f.key).round,3);
});

for(const order of ['report-first','done-first','missing-file'])test(`완료·보고 도착순서와 결과 저장 전 마커: ${order}`,()=>{
 const f=fixture();f.configure();f.auto.step(f.key);
 if(order==='report-first'){f.report();f.report();f.auto.step(f.key);assert.equal(f.sent.length,1);f.done();f.done();}
 else if(order==='done-first'){f.done();f.auto.step(f.key);assert.equal(f.sent.length,1);f.report();}
 else{f.report('implemented',false);f.done();f.auto.step(f.key);assert.equal(f.sent.length,1);fs.writeFileSync(f.auto.get(f.key).report.resultFile,'뒤늦게 저장한 결과');}
 const restarted=new AutomaticReview(f.context);restarted.step(f.key);restarted.step(f.key);assert.equal(f.sent.length,2);assert.equal(restarted.get(f.key).phase,'review');
});

test('실행 failed는 품질 수정 필요와 구별해 즉시 감독에게 전달',()=>{
 const f=fixture();f.configure();f.auto.step(f.key);f.report();f.done('failed');const s=f.auto.step(f.key);
 assert.equal(s.status,'exception');assert.match(s.reason,/실행 자체 실패/);assert.equal(f.works.get(f.key).executions.length,1);assert.equal(f.sent.length,2);
});

test('판정 불명확·범위 밖은 명시 exception, 자유본문 PASS를 해석하지 않음',()=>{
 const f=fixture();f.configure();f.auto.step(f.key);f.finish('implemented');
 const s=f.auto.get(f.key),r=new AutomaticReview({...f.context,by:s.current.role});
 assert.throws(()=>r.report(f.key,{execution:s.current.key,outcome:'maybe',resultFile:'/tmp/example'}),/명시/);
 f.report('exception');fs.writeFileSync(f.auto.get(f.key).report.resultFile,'PASS라고 적혀 있어도 범위 밖');f.done();
 assert.equal(f.auto.step(f.key).status,'exception');assert.equal(f.works.get(f.key).executions.length,2);
});

for(const change of ['hold','cancel','scope','owner','occupancy','pid','card-hold','card-scope','card-role','turn','reference'])test(`전송 바로 전 변경 차단: ${change}`,()=>{
 const f=fixture();f.configure();let once=false;
 f.before(({taskId})=>{
  if(!taskId||once)return;once=true;const w=f.works.get(f.key),s=f.auto.get(f.key);
  if(['hold','scope','owner','turn'].includes(change))f.works.change(f.key,'update',change==='hold'?{status:'hold'}:change==='scope'?{scope:'새 범위'}:change==='owner'?{owner:'다른감독'}:{turnOwner:'다른담당'},{revision:w.revision,note:'동시 변경'});
  if(change==='cancel'||change.startsWith('card-')){const c=f.cards.get(s.current.key);f.cards.update(c.key,change==='cancel'?{status:'cancelled'}:change==='card-hold'?{status:'hold'}:change==='card-scope'?{scope:'다른 범위'}:{role:'다른담당'},{revision:c.revision,note:'동시 변경'});}
  if(change==='reference')fs.appendFileSync(f.cards.get('test/review').path,'범위 변경');
  if(change==='pid')f.pids['test-worker']='99999';
  if(change==='occupancy'){let c=f.cards.create({repo:'test',id:'other',repoPath:f.home,body:'다른 작업'});f.cards.update(c.key,{status:'assigned',scope:'다른 범위',role:'test-worker',board:'other',rallyId:'r1',rallyTitle:'묶음',rallyRound:'1',rallyStep:'implementation'},{revision:1,note:'다른 발령'});}
 });
 const s=f.auto.step(f.key);assert.equal(s.status,'exception');assert.equal(f.sent.filter(e=>e.name!=='kadan-test-super').length,0,'작업 발령 0회');assert.equal(readLedger(f.home).filter(e=>e.kind==='send'&&e.taskId).length,0);
});

test('전송 성공 여부 불명확 뒤 재시작은 재전송하지 않고 상위 통지 1회',()=>{
 const f=fixture();f.configure();const original=f.floor.send;
 f.floor.send=(n,m)=>{original(n,m);throw new Error('응답 유실');};
 assert.equal(f.auto.step(f.key).status,'exception');f.floor.send=original;
 new AutomaticReview(f.context).step(f.key);new AutomaticReview(f.context).step(f.key);
 assert.equal(f.sent.filter(s=>s.name==='kadan-test-worker').length,1);assert.equal(f.sent.filter(s=>s.name==='kadan-test-super').length,1);
});

test('살아 있는 전송 예약 경합과 죽은 프로그램 예약 모두 중복발령0',()=>{
 const f=fixture();f.configure();f.before(({taskId})=>{if(taskId)assert.equal(new AutomaticReview(f.context).step(f.key).status,'sending');});
 f.auto.step(f.key);assert.equal(f.sent.length,1);
 const s=f.auto.get(f.key);appendStream(f.home,f.auto.stream(f.key),{...s,status:'sending',claim:'crash',claimOwner:2147483647});
 const out=new AutomaticReview(f.context).step(f.key);assert.equal(out.status,'exception');assert.match(out.reason,/再|재전송 금지/);assert.equal(f.sent.length,2);
 f.auto.step(f.key);assert.equal(f.sent.length,2);
});

test('통지 응답 유실·통지 예약 후 종료에도 통지를 반복하지 않음',()=>{
 const f=fixture();f.configure();f.auto.step(f.key);f.finish('implemented');
 const send=f.floor.send;f.floor.send=(n,m)=>{send(n,m);if(n==='kadan-test-super')throw new Error('통지 응답 유실');};
 const s=f.finish('pass');assert.equal(s.notification.status,'unknown');f.auto.step(f.key);assert.equal(f.sent.length,3);
 appendStream(f.home,f.auto.stream(f.key),{...s,status:'notifying',terminal:'pass',claimOwner:2147483647,claim:'notice-crash'});
 f.auto.step(f.key);assert.equal(f.sent.length,3);assert.equal(f.auto.get(f.key).notification.status,'unknown');
});

test('현재 실행ID·담당 보고만 수용, 충돌 보고·결과 파일 변조 차단',()=>{
 const f=fixture();f.configure();f.auto.step(f.key);const s=f.auto.get(f.key);
 assert.throws(()=>f.auto.report(f.key,{execution:s.current.key,outcome:'implemented',resultFile:'/tmp/a'}),/담당만/);
 const r=new AutomaticReview({...f.context,by:s.current.role});assert.throws(()=>r.report(f.key,{execution:'test/old',outcome:'implemented',resultFile:'/tmp/a'}),/현재 자동/);
 assert.throws(()=>r.report(f.key,{execution:s.current.key,outcome:'implemented',resultFile:'/tmp/a'}),/resultPath/);
 f.report();
 f.done();f.auto.step(f.key);fs.appendFileSync(f.auto.get(f.key).previous.resultFile,'변조');assert.equal(f.auto.step(f.key).status,'exception');
});

test('같은 실행의 서로 다른 결과 보고는 감독 판단으로 넘김',()=>{
 const f=fixture();f.configure();f.auto.step(f.key);f.report();
 const s=f.auto.get(f.key),r=new AutomaticReview({...f.context,by:s.current.role});
 assert.equal(r.report(f.key,{execution:s.current.key,outcome:'exception'}).status,'exception');
 const end=f.auto.step(f.key);assert.match(end.reason,/충돌/);assert.equal(end.notification.status,'sent');assert.equal(f.works.get(f.key).executions.length,1);
});

test('기존 시한·수동 업무·원본·미설정 경로 보존',()=>{
 const f=fixture(),before=JSON.stringify(f.works.get(f.key));assert.equal(f.auto.get(f.key),null);assert.throws(()=>f.auto.step(f.key),/설정되지/);assert.equal(JSON.stringify(f.works.get(f.key)),before);
 const body=f.cards.get('test/implementation').body;f.configure({deadline:new Date(Date.now()+60000).toISOString()});
 const late=new AutomaticReview({...f.context,now:()=>Date.now()+120000});assert.equal(late.step(f.key).status,'exception');assert.equal(f.works.get(f.key).executions.length,0);assert.equal(f.cards.get('test/implementation').body,body);
});

test('마커만 먼저 관측해도 결과 없이 검수 발령하지 않음',()=>{
 const f=fixture();f.configure();f.auto.step(f.key);f.observe(()=> 'ok');f.auto.step(f.key);assert.equal(f.sent.length,1);
 assert.equal(readLedger(f.home).filter(e=>e.kind==='done').length,1);f.report();f.auto.step(f.key);assert.equal(f.sent.length,2);
});

test('exception으로 멈춘 뒤 손으로 다시 발령한 실행의 auto-report 거절은 수동 경로를 안내한다',()=>{
 const f=fixture();f.configure();f.auto.step(f.key);
 const current=f.auto.get(f.key).current;
 const stopped=f.finish('exception');assert.equal(stopped.status,'exception');
 // 감독이 send --task로 같은 카드를 다시 발령했다고 보고, 카드 본문 지시대로 auto-report를 시도한다.
 const r=new AutomaticReview({...f.context,by:current.role});
 assert.throws(()=>r.report(f.key,{execution:current.key,outcome:'implemented'}),e=>{
  assert.match(e.message,/exception/);
  assert.match(e.message,/kadan card report/);assert.match(e.message,/done/);assert.match(e.message,/automatic-review\.md/);
  return true;
 });
 assert.equal(f.auto.get(f.key).status,'exception','거절해도 자동 상태는 되살아나지 않는다');
});

test('exception 뒤 수동 경로 끝까지: 보고 → 완료 확정 → 검수 실행 연결·발령 (문서 절의 명령 순서)',()=>{
 const f=fixture();f.configure();f.auto.step(f.key);
 f.finish('exception');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'kadan-manual-'));
 fs.writeFileSync(path.join(dir,'body.md'),'# 검수\n\n## 읽고 시작할 것\n- /abs/AGENTS.md — 규칙\n\n허용한 작업만 수행');
 const sent=[];
 const ctx={home:f.home,by:'test-super',send:a=>{sent.push(a);return {session:'kadan-'+a.role,mailId:'m1',bytes:1,digest:'d'};}};
 // (a) work execute --assign --dispatch: 생성·연결·발령을 한 번에.
 const a=workCommand(['execute',f.key],{revision:f.works.get(f.key).revision,phase:'review',round:'9',title:'수동 검수','body-file':path.join(dir,'body.md'),note:'예외 뒤 수동 검수',assign:'test-reviewer',dispatch:'검수하라'},ctx);
 assert.equal(sent.length,1);assert.equal(sent[0].workKey,f.key);assert.equal(sent[0].executionKey,a.card.key);
 assert.ok(f.works.get(f.key).executions.some(x=>x.key===a.card.key));
 // (b) 카드를 따로 만들었다면 link 없이는 막히고, link 뒤에는 연결 확인을 통과한다.
 const own=f.cards.create({repo:'test',id:'manual-review',repoPath:f.home,body:'# 수동 검수 카드\n\n## 읽고 시작할 것\n- /abs/AGENTS.md — 규칙'});
 assert.throws(()=>resolveWorkMail(f.home,{workKey:f.key,executionKey:own.key}),/연결된 실행이 아닙니다/);
 workCommand(['link',f.key],{revision:f.works.get(f.key).revision,execution:own.key,phase:'review',round:'10',note:'따로 만든 검수 카드 연결'},ctx);
 assert.deepEqual(resolveWorkMail(f.home,{workKey:f.key,executionKey:own.key}),{workKey:f.key,executionKey:own.key});
});

test('자유 세션(solo)에는 자동 전달 실행을 배정하지 않는다: 실행·발령이 생기지 않는다',()=>{
 // 통지 수신자(--notify, 기본은 업무 책임자)도 받지 않는다(1차 검수 재현: 통지가 업무 연결을 달고 solo에게 갔다).
 for(const role of ['test-worker','test-reviewer','test-super']){
  const f=fixture();
  appendLedger({kind:'start',role,session:`kadan-${role}`,floor:'tmux',panePid:f.pids[role],cmd:'codex --model test-model',roleProfile:'solo'},f.home);
  const before=[f.works.get(f.key).executions.length,f.cards.listSummaries().length,f.works.get(f.key).revision];
  assert.throws(()=>f.configure(),e=>e.code==='KADAN_SOLO_REFUSED'&&e.exitCode===2
   &&e.message.includes(`자유 세션(solo) ${role}에게는 자동 전달 ${role==='test-super'?'통지를 보낼':'담당을 맡길'} 수 없다`),role);
  assert.equal(f.auto.get(f.key),null,'설정을 저장하지 않는다');
  assert.deepEqual([f.works.get(f.key).executions.length,f.cards.listSummaries().length,f.works.get(f.key).revision],before);
  assert.deepEqual(f.sent,[]);
 }
});

// 살아 있는 역할에 kadan start를 다시 친 기록: 명령·모델이 없고 폴더·시각이 다르다(PID는 그대로).
const retype=(f,role,extra={})=>appendLedger({kind:'start',role,session:`kadan-${role}`,floor:'tmux',panePid:f.pids[role],cwd:'/retyped',...extra},f.home);
const launch=(f,role,pid,cmd,extra={})=>{f.pids[role]=pid;appendLedger({kind:'start',role,session:`kadan-${role}`,floor:'tmux',panePid:pid,cmd,...extra},f.home);};
const stop=(f,role)=>appendLedger({kind:'stop',role,session:`kadan-${role}`},f.home);

test('자기 검수 거절: 모델을 -m으로 적었거나 start를 다시 쳐도 띄운 명령의 계열로 막는다',()=>{
 const same='codex -m gpt-6-sol',other='claude --model claude-opus-5-5';
 const cases={
  '-m으로 적음':[f=>{launch(f,'test-worker','1',same);launch(f,'test-reviewer','2',same);},true],
  '작업자를 다시 침':[f=>{launch(f,'test-worker','1',same,{model:'gpt-6-sol'});retype(f,'test-worker');launch(f,'test-reviewer','2',same,{model:'gpt-6-sol'});},true],
  '검수자를 다시 침(-m)':[f=>{launch(f,'test-worker','1',same);launch(f,'test-reviewer','2',same);retype(f,'test-reviewer');retype(f,'test-reviewer');},true],
  '다른 계열을 다시 침':[f=>{launch(f,'test-worker','1',same);launch(f,'test-reviewer','2',other);retype(f,'test-reviewer');},false],
  // 다른 세대의 모델은 빌리지 않는다. 띄운 기록에서도 모르면 모름이라 막지 않는다.
  'stop 뒤 명령 없는 start':[f=>{launch(f,'test-worker','1',same);launch(f,'test-reviewer','2',same);stop(f,'test-reviewer');retype(f,'test-reviewer');},false],
  'PID가 바뀐 명령 없는 start':[f=>{launch(f,'test-worker','1',same);launch(f,'test-reviewer','2',same);f.pids['test-reviewer']='3';retype(f,'test-reviewer');},false],
 };
 for(const [name,[prepare,refused]] of Object.entries(cases)){
  const f=fixture();prepare(f);
  if(refused)assert.throws(()=>f.configure(),/같은 계열\(gpt\)/,name);
  else assert.equal(f.configure().status,'ready',name);
 }
});

test('자동 전달 중 start를 다시 쳐도 이어 가고, 세대가 바뀌면 멈춘다',()=>{
 for(const role of ['test-worker','test-reviewer','test-super']){
  const f=fixture();f.configure();f.auto.step(f.key);retype(f,role);
  assert.equal(f.finish('implemented').phase,'review',role);
 }
 const changed={
  'stop 뒤 새 start(PID 우연 일치)':f=>{stop(f,'test-worker');launch(f,'test-worker',f.pids['test-worker'],'codex --model test-model');},
  'stop 뒤 명령 없는 start(PID 우연 일치)':f=>{stop(f,'test-worker');retype(f,'test-worker');},
  'PID 변경':f=>launch(f,'test-worker','20001','codex --model test-model'),
 };
 for(const [name,act] of Object.entries(changed)){
  const f=fixture(),before=f.configure().identities.worker.start;
  retype(f,'test-worker');assert.equal(f.auto.identity('test-worker').start,before,name);
  act(f);assert.notEqual(f.auto.identity('test-worker').start,before,name);
  const s=f.auto.step(f.key);assert.equal(s.status,'exception',name);assert.match(s.reason,/시작 세대 변경/,name);
 }
});

test('감독 인계: 확정 전에는 선임만, 확정 뒤에는 후임만 설정·실행하고 기본 통지 수신자도 후임이다',()=>{
 const f=fixture(),as=by=>new AutomaticReview({...f.context,by});
 const settings=()=>({revision:f.works.get(f.key).revision,implementation:'test/implementation',
  review:'test/review',worker:'test-worker',reviewer:'test-reviewer'});
 const phase=name=>appendLedger({kind:'handover',phase:name,handoverId:'h-1',
  from:'test-super',to:'test-super-2',taskIds:[]},f.home);
 f.start('test-super-2','10004');phase('prepared');phase('accepted');
 assert.throws(()=>as('test-super-2').configure(f.key,settings()),/책임 감독이 자동 전달을 설정/);
 phase('transferred');
 assert.throws(()=>as('test-super').configure(f.key,settings()),/책임 감독이 자동 전달을 설정/);
 assert.equal(as('test-super-2').configure(f.key,settings()).identities.notify.role,'test-super-2');
 assert.throws(()=>as('test-super').step(f.key),/책임 감독이 전달 프로그램을 실행/);
 assert.equal(as('test-super-2').step(f.key).status,'waiting');
 assert.equal(f.works.get(f.key).owner,'test-super');
});

test('자동 전달이 도는 중에 감독을 인계해도 업무 범위 변경으로 멈추지 않고 후임이 이어서 돌린다',()=>{
 const f=fixture();f.configure();assert.equal(f.auto.step(f.key).status,'waiting');
 f.start('test-super-2','10004');
 appendLedger({kind:'handover',phase:'transferred',handoverId:'h-1',
  from:'test-super',to:'test-super-2',taskIds:[]},f.home);
 f.report();f.done();
 const s=new AutomaticReview({...f.context,by:'test-super-2'}).step(f.key);
 assert.equal(s.status,'waiting',s.reason);assert.equal(s.phase,'review');
});

// ---- 자동 전달 도중 감독 인계(TODO-949): 최종 통지 수신자와 업무 차례 검사 ----
// 실제 swap처럼 확정(transferred)을 먼저 적고 선임을 끈다.
const handover=(f,from,to,...phases)=>{for(const phase of phases)appendLedger({kind:'handover',phase,
 handoverId:`h-${from}-${to}`,from,to,taskIds:[]},f.home);};
const leave=(f,role)=>{delete f.pids[role];stop(f,role);};
const swap=(f,from,to,pid)=>{f.start(to,pid);handover(f,from,to,'prepared','accepted','transferred');leave(f,from);handover(f,from,to,'complete');};
const SWAPS={
 '인계 없음':[()=>{},'test-super'],
 '진행 중(prepared)':[f=>{f.start('test-super-2','10004');handover(f,'test-super','test-super-2','prepared');},'test-super'],
 '진행 중(accepted)':[f=>{f.start('test-super-2','10004');handover(f,'test-super','test-super-2','prepared','accepted');},'test-super'],
 '되돌림(aborted)':[f=>{f.start('test-super-2','10004');handover(f,'test-super','test-super-2','prepared','accepted','aborted');},'test-super'],
 '확정':[f=>swap(f,'test-super','test-super-2','10004'),'test-super-2'],
 '연쇄 A→B→C':[f=>{swap(f,'test-super','test-super-2','10004');swap(f,'test-super-2','test-super-3','10005');},'test-super-3'],
 '왕복 A→B→A':[f=>{swap(f,'test-super','test-super-2','10004');swap(f,'test-super-2','test-super','10006');},'test-super'],
};
const notices=f=>f.sent.filter(e=>e.message.includes('자동 전달 결과:')).map(e=>e.name.slice(6));
const turn=(f,turnOwner,by)=>f.works.change(f.key,'update',{turnOwner},{revision:f.works.get(f.key).revision,by,note:'차례'});
// 결과를 보고하고 그때의 책임 감독이 한 걸음 돌린다.
const advance=(f,by,outcome)=>{f.report(outcome);f.done();return new AutomaticReview({...f.context,by}).step(f.key);};
for(const [name,[act,owner]] of Object.entries(SWAPS))test(`자동 전달 도중 인계 ${name}: 최종 통지는 ${owner}에게 한 번`,()=>{
 const f=fixture();f.configure();f.auto.step(f.key);act(f);
 assert.equal(advance(f,owner,'implemented').phase,'review');
 const s=advance(f,owner,'pass');
 assert.equal(s.status,'pass',s.reason);
 assert.deepEqual([s.notification.status,notices(f)],['sent',[owner]],JSON.stringify(s.notification));
 new AutomaticReview({...f.context,by:owner}).step(f.key);
 assert.deepEqual(notices(f),[owner],'다시 돌려도 한 번');
});
for(const [name,[act,owner]] of Object.entries(SWAPS))test(`자동 전달 도중 인계 ${name}: 업무 차례가 ${owner}이면 이어 간다`,()=>{
 const f=fixture();f.configure();f.auto.step(f.key);act(f);turn(f,owner,owner);
 const s=advance(f,owner,'implemented');
 assert.deepEqual([s.status,s.phase],['waiting','review'],s.reason);
});
// 차례를 적은 뒤에 그 담당이 인계됐으면 지금 차례는 후임이다(TODO-1009). 적힌 이름이 아니라 인계를 반영한 이름으로 본다.
// 차례와 인계의 시각이 같은 ms로 겹치지 않게 사이를 띄운다.
const gap=()=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5);
const turnThenSwap=(f,from,to,pid)=>{turn(f,from,'사람');gap();swap(f,from,to,pid);gap();};
test('자동 전달 도중: 차례를 적은 뒤 그 감독이 다시 인계되면 후임의 차례로 보고 이어 간다',()=>{
 for(const [name,to,pid] of [['연쇄 A→B→C','test-super-3','10005'],['왕복 A→B→A','test-super','10006']]){
  const f=fixture();f.configure();f.auto.step(f.key);
  swap(f,'test-super','test-super-2','10004');gap();turnThenSwap(f,'test-super-2',to,pid);
  const s=advance(f,to,'implemented');
  assert.deepEqual([s.status,s.phase],['waiting','review'],`${name}: ${s.reason}`);
  assert.equal(f.works.get(f.key).turnOwner,'test-super-2','저장된 차례는 그대로다');
 }
});
test('첫 설정: 선임에게 적힌 차례를 인계로 이어받은 책임 감독이 자동 전달을 설정하고 돌린다',()=>{
 const f=fixture();turnThenSwap(f,'test-super','test-super-2','10004');
 const auto=new AutomaticReview({...f.context,by:'test-super-2'});
 const settings={revision:f.works.get(f.key).revision,implementation:'test/implementation',review:'test/review',
  worker:'test-worker',reviewer:'test-reviewer'};
 assert.equal(auto.configure(f.key,settings).status,'ready');
 assert.equal(auto.step(f.key).status,'waiting');
});
// 저장된 책임 감독은 A인데 설정 전에 B로 넘어갔고, 통지 수신자를 따로 둔 채 도중에 A로 되돌아왔다(TODO-967).
test('통지 수신자를 따로 둔 자동 전달: 설정 전 A→B, 도중 B→A로 되받은 A의 차례는 이어 가고 떠난 B의 차례는 멈춘다',()=>{
 for(const [holder,expected] of [['test-super',['waiting','review']],['test-super-2',['exception','implementation']]]){
  const f=fixture();f.start('test-top','20001');
  swap(f,'test-super','test-super-2','10004');gap();
  const auto=new AutomaticReview({...f.context,by:'test-super-2'});
  auto.configure(f.key,{revision:f.works.get(f.key).revision,implementation:'test/implementation',review:'test/review',
   worker:'test-worker',reviewer:'test-reviewer',notify:'test-top'});
  assert.equal(auto.step(f.key).status,'waiting');gap();
  swap(f,'test-super-2','test-super','10006');gap();turn(f,holder,'test-super');
  const w=f.works.get(f.key);assert.deepEqual([w.owner,w.turnOwner],['test-super',holder],'저장된 책임자는 처음 그대로다');
  const s=advance(f,'test-super','implemented');
  assert.deepEqual([s.status,s.phase],expected,s.reason);
  if(expected[0]==='exception')assert.match(s.reason,/다른 담당이 업무 차례를 점유/);
 }
});
test('자동 전달: 차례가 배정과 무관한 역할에게 인계됐거나 인계가 확정되지 않았으면 멈춘다',()=>{
 for(const [name,act] of [
  ['무관한 역할끼리 인계',f=>{f.start('다른감독','20001');turnThenSwap(f,'다른감독','다른감독-2','20002');}],
  ['무관한 역할의 미확정 인계',f=>{f.start('다른감독','20001');turn(f,'다른감독','사람');gap();
   handover(f,'다른감독','test-super','prepared','accepted');}],
  ['통지 수신자 이름의 차례가 설정 전에 남에게 인계됨',null]]){
  const f=fixture();
  if(act){f.configure();f.auto.step(f.key);act(f);
   const s=advance(f,'test-super','implemented');
   assert.equal(s.status,'exception',name);assert.match(s.reason,/다른 담당이 업무 차례를 점유/,name);continue;}
  // 같은 이름을 새로 띄워 통지 수신자로 적어도, 지금 차례는 앞서 넘겨받은 후임의 것이다.
  f.start('test-top','20003');turnThenSwap(f,'test-top','test-top-2','20004');f.start('test-top','20005');gap();
  assert.throws(()=>f.configure({notify:'test-top'}),/다른 담당이 업무 차례를 점유/,name);
  assert.equal(f.configure({notify:'test-top-2'}).status,'ready','지금 차례인 후임을 수신자로 적으면 설정된다');
 }
});
test('자동 전달 도중 인계: 확정 전 후임·인계와 무관한 역할이 차례를 쥐면 지금처럼 멈춘다',()=>{
 for(const [name,holder] of [['진행 중(accepted)','test-super-2'],['되돌림(aborted)','test-super-2'],['확정','다른담당'],
  ['연쇄 A→B→C','test-super-2'],['왕복 A→B→A','test-super-2']]){
  const f=fixture();f.configure();f.auto.step(f.key);const [act,owner]=SWAPS[name];act(f);gap();turn(f,holder,owner);
  const s=advance(f,owner,'implemented');
  assert.equal(s.status,'exception',name);assert.match(s.reason,/다른 담당이 업무 차례를 점유/,name);
 }
});
// 통지 수신자도 인계로 떠났으면 그 이름은 배정 밖이다. 인계 뒤 옛 이름에 차례를 적으면(같은 이름을 새로 띄웠어도) 멈춘다.
for(const [name,notify,act,holder,owner] of [
 ['기본 수신자 A→B 뒤 떠난 A','test-super',SWAPS['확정'][0],'test-super','test-super-2'],
 ['기본 수신자 A→B→C 뒤 떠난 A','test-super',SWAPS['연쇄 A→B→C'][0],'test-super','test-super-3'],
 ['기본 수신자 A→B→C 뒤 떠난 B','test-super',SWAPS['연쇄 A→B→C'][0],'test-super-2','test-super-3'],
 ['따로 둔 수신자가 떠난 뒤 옛 이름','test-top',f=>swap(f,'test-top','test-top-2','20002'),'test-top','test-super'],
 ['따로 둔 수신자가 떠난 뒤 같은 이름을 새로 띄움','test-top',
  f=>{swap(f,'test-top','test-top-2','20002');f.start('test-top','20003');},'test-top','test-super'],
])test(`자동 전달 도중 인계: 떠난 통지 수신자 이름이 차례를 쥐면 멈춘다 — ${name}`,()=>{
 const f=fixture();f.start('test-top','20001');f.configure({notify});f.auto.step(f.key);
 act(f);gap();turn(f,holder,owner);
 const s=advance(f,owner,'implemented');
 assert.equal(s.status,'exception');assert.match(s.reason,/다른 담당이 업무 차례를 점유/);
});
// 통지 수신자를 따로 두면 책임 감독의 차례는 인계로 이어받은 뒤에만 통과한다. 되받아 이름이 처음과 같아도 이어받은 것이다.
for(const [name,act,holder,owner,ok] of [
 ['인계 없음: 책임 감독','인계 없음','test-super','test-super',false],
 ['인계 없음: 통지 수신자','인계 없음','test-top','test-super',true],
 ['미확정 인계: 책임 감독','진행 중(accepted)','test-super','test-super',false],
 ['A→B: 이어받은 B','확정','test-super-2','test-super-2',true],
 ['A→B→A: 되받은 A','왕복 A→B→A','test-super','test-super',true],
 ['A→B→A: 떠난 B','왕복 A→B→A','test-super-2','test-super',false],
])test(`자동 전달 도중, 통지 수신자를 따로 둔 업무의 차례 ${name} → ${ok?'이어 간다':'멈춘다'}`,()=>{
 const f=fixture();f.start('test-top','20001');f.configure({notify:'test-top'});f.auto.step(f.key);
 SWAPS[act][0](f);gap();turn(f,holder,owner);
 const s=advance(f,owner,'implemented');
 assert.deepEqual([s.status,/다른 담당이 업무 차례를 점유/.test(s.reason)],ok?['waiting',false]:['exception',true],s.reason);
});
test('통지 수신자를 따로 둔 설정: 지금 수신자의 차례면 설정되고, 인계 없는 책임 감독의 차례면 거절한다',()=>{
 const f=fixture();f.start('test-top','20001');turn(f,'test-super','test-super');
 assert.throws(()=>f.configure({notify:'test-top'}),/다른 담당이 업무 차례를 점유/);
 turn(f,'test-top','test-super');assert.equal(f.configure({notify:'test-top'}).status,'ready');
});
test('자동 전달 통지: 따로 지정한 수신자도 자기 인계를 따라가고, 설정보다 앞선 인계는 따라가지 않는다',()=>{
 const f=fixture();f.start('test-top','20003');
 handover(f,'test-top','예전-후임','transferred');
 Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5); // 설정 시각이 앞선 인계보다 뒤가 되게
 f.configure({notify:'test-top'});f.auto.step(f.key);
 assert.equal(advance(f,'test-super','implemented').phase,'review');
 swap(f,'test-top','test-top-2','20004');turn(f,'test-top-2','test-super');
 const s=advance(f,'test-super','pass');
 assert.deepEqual([s.status,s.notification.status,notices(f)],['pass','sent',['test-top-2']],s.reason);
});
test('자동 전달 통지: 후임이 자유 세션이거나 확인되지 않은 프로세스이거나 전송 직전 바뀌면 보내지 않는다',()=>{
 const cases={
  'solo 후임':f=>{swap(f,'test-super','test-super-2','10004');
   appendLedger({kind:'start',role:'test-super-2',session:'kadan-test-super-2',floor:'tmux',panePid:'10004',cmd:'codex',roleProfile:'solo'},f.home);},
  '원장에 없는 PID':f=>{swap(f,'test-super','test-super-2','10004');f.pids['test-super-2']='77777';},
  '후임 세션 없음':f=>{swap(f,'test-super','test-super-2','10004');delete f.pids['test-super-2'];},
  '전송 직전 PID 변경':f=>{swap(f,'test-super','test-super-2','10004');
   f.before(({role})=>{if(role==='test-super-2')f.pids['test-super-2']='77777';});},
  '전송 직전 인계 확정':f=>{f.start('test-super-2','10004');
   f.before(({role})=>{if(role==='test-super')handover(f,'test-super','test-super-2','transferred');});},
 };
 for(const [name,act] of Object.entries(cases)){
  const f=fixture();f.configure();f.auto.step(f.key);assert.equal(f.finish('implemented').phase,'review');
  act(f);f.report('pass');f.done();
  const s=new AutomaticReview({...f.context,by:'사람'}).step(f.key);
  assert.deepEqual([s.status,s.notification.status,notices(f)],['pass','unknown',[]],name);
 }
});
test('첫 설정 전에 제3자가 차례를 쥐고 있으면 저장소 오류가 아니라 차례 점유로 거절한다(a31cf522-1)',()=>{
 const f=fixture();turn(f,'다른-감독','test-super');
 assert.throws(()=>f.configure(),/다른 담당이 업무 차례를 점유/);
 assert.equal(f.auto.get(f.key),null,'설정은 저장되지 않는다');
 turn(f,'test-super','test-super');assert.equal(f.configure().status,'ready');
});
test('다음 블록의 새 통지 수신자가 설정 전에 했던 인계로는 제3자의 차례 점유가 풀리지 않는다(a31cf522-1)',()=>{
 const f=fixture();f.start('top1','20011');f.start('old-top','20012');
 handover(f,'top1','old-top','transferred');
 toGate(f);f.configure();f.auto.step(f.key);
 for(const outcome of ['implemented','changes'])f.finish(outcome);
 assert.equal(f.auto.get(f.key).status,'boundary');
 f.start('test-worker-2','20001');f.start('test-reviewer-2','20002');
 const next=()=>f.configure({nextBlock:true,worker:'test-worker-2',reviewer:'test-reviewer-2',notify:'top1'});
 turn(f,'old-top','test-super');
 assert.throws(next,/다른 담당이 업무 차례를 점유/);
 turn(f,'top1','test-super');assert.equal(next().block,2);
});

// ---- 원장 재사용(12-27 F01): 원장이 그대로면 앞서 읽은 것을 다시 쓰고, 줄이 붙으면 그 줄만 이어 읽는다(KDN-TODO-259) ----
// 원장 전체 읽기 횟수: 전체 읽기만 우편 영역을 순번 순서로 통째로 읽는다.
// onTail은 붙은 줄을 이어 읽는 도중에 한 번 불린다(시스템 영역을 앞 순번 뒤부터 읽을 때).
function countLedgerReads(t,fn,onTail=null){
 let count=0;const original=StatementSync.prototype.iterate;
 const mocked=t.mock.method(StatementSync.prototype,'iterate',function(...args){
  if(args.at(-1)==='mail/events.jsonl')count++;
  if(onTail&&args.at(-2)==='system/events.jsonl'){const run=onTail;onTail=null;run();}
  return original.apply(this,args);
 });
 try{fn();return count;}finally{mocked.mock.restore();}
}
// 다른 프로세스가 원장에 한 줄 붙인다(같은 프로세스의 열린 연결을 함께 쓰지 않는다).
const appendElsewhere=(f,entry)=>{
 const script=`import {appendLedger} from ${JSON.stringify(new URL('../src/ledger.mjs',import.meta.url).href)};`
  +`appendLedger(${JSON.stringify(entry)},${JSON.stringify(f.home)});`;
 const p=spawnSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8',timeout:20000});
 assert.equal(p.status,0,p.stderr);
};
const freshEntries=f=>new AutomaticReview(f.context).entries();
const note=(role,extra={})=>({kind:'stop',role,session:`kadan-${role}`,...extra});
const doneElsewhere=(f,result)=>appendElsewhere(f,
 {kind:'done',role:'test-worker',taskId:f.auto.get(f.key).current.key.split('/')[1],result});
const otherTask=(f,role)=>appendElsewhere(f,
 {kind:'send',role,session:`kadan-${role}`,taskId:'other-task',by:'test-super'});
// 끄고 새로 띄웠는데 PID가 우연히 같다.
const relaunch=(f,role)=>{
 appendElsewhere(f,note(role));
 appendElsewhere(f,{kind:'start',role,session:`kadan-${role}`,floor:'tmux',panePid:f.pids[role],
  cmd:'codex --model test-model'});
};
// 발령을 마치고 완료를 기다리며, 원장을 이미 한 번 읽어 둔 상태.
const waiting=()=>{
 const f=fixture();f.configure();
 assert.equal(f.auto.step(f.key).status,'waiting');f.auto.step(f.key);
 return f;
};

test('완료를 기다리는 동안 원장이 그대로면 원장 전체를 다시 읽지 않는다',t=>{
 const f=fixture();f.configure();f.auto.step(f.key);
 appendLedger(note('무관한-역할'),f.home);
 const step=()=>assert.equal(f.auto.step(f.key).status,'waiting');
 assert.equal(countLedgerReads(t,step),0,'줄이 붙은 뒤 한 걸음은 붙은 줄만 읽는다');
 assert.equal(countLedgerReads(t,()=>{step();step();step();}),0,'그대로면 다시 읽지 않는다');
 appendLedger(note('무관한-역할'),f.home);
 assert.equal(countLedgerReads(t,()=>{step();step();}),0,'한 줄 붙어도 처음부터 읽지 않는다');
 assert.deepEqual(f.auto.entries(),freshEntries(f));
});

test('원장 재사용: 구현→검수→수정→PASS 내내 새로 읽은 원장과 같다',()=>{
 const f=fixture(),same=when=>assert.deepEqual(f.auto.entries(),freshEntries(f),when);
 f.configure();same('설정');f.auto.step(f.key);same('발령');
 for(const outcome of ['implemented','changes','implemented','pass']){
  f.auto.step(f.key);f.report(outcome);same('보고');f.done();same('완료');f.auto.step(f.key);same(outcome);
 }
 // 다른 저장소에 같은 짧은 ID의 카드가 생기면 원장 줄은 그대로여도 주소 해석이 바뀐다.
 const id=f.auto.get(f.key).current.key.split('/')[1];
 f.cards.create({repo:'other',id,repoPath:f.home,body:'# 같은 짧은 ID'});
 same('짧은 ID 중복');
});

test('원장 재사용: 기다리는 동안 다른 프로세스가 붙인 완료·세대 변경·다른 발령을 놓치지 않는다',()=>{
 const cases={
  '완료 ok':[f=>{f.report();doneElsewhere(f,'ok');},
   s=>assert.deepEqual([s.status,s.phase],['waiting','review'],s.reason)],
  '완료 failed':[f=>doneElsewhere(f,'failed'),
   s=>assert.match(s.reason,/실행 자체 실패/)],
  '작업자 stop':[f=>appendElsewhere(f,note('test-worker')),s=>assert.match(s.reason,/시작 기록 확인 불가: test-worker/)],
  '검수자 새 세대(같은 PID)':[f=>relaunch(f,'test-reviewer'),
   s=>assert.match(s.reason,/시작 세대 변경: test-reviewer/)],
  '검수자에게 다른 발령':[f=>otherTask(f,'test-reviewer'),
   s=>assert.match(s.reason,/다른 미완료 발령이 담당을 점유: other-task/)],
  '검수자에게 다른 실행 배정':[f=>{
   f.cards.create({repo:'test',id:'other-run',repoPath:f.home,body:'# 다른 실행'});
   f.cards.update('test/other-run',{status:'assigned',scope:'다른 범위',board:'test',role:'test-reviewer',
    rallyId:'other',rallyTitle:'다른 업무',rallyRound:'1',rallyStep:'review'},{revision:1,note:'배정'});
  },s=>assert.match(s.reason,/다른 실행이 담당을 점유: test\/other-run/)],
 };
 for(const [name,[act,check]] of Object.entries(cases)){
  const f=waiting();act(f);const s=f.auto.step(f.key);
  try{check(s);}catch(e){e.message=`${name}: ${e.message}`;throw e;}
 }
});

test('원장 재사용: 읽는 도중 다른 프로세스가 붙인 줄은 다음 읽기에서 보인다',t=>{
 const f=waiting(),late=()=>f.auto.entries().some(e=>e.role==='늦은-역할');
 appendLedger(note('무관한-역할'),f.home); // 다음 읽기가 이 줄을 이어 읽게 한다
 let during,cut=false;
 countLedgerReads(t,()=>{during=late();},()=>{cut=true;appendElsewhere(f,note('늦은-역할'));});
 assert.equal(cut,true,'이어 읽는 도중에 끼어들었다');
 assert.equal(during,false,'이미 시작한 읽기에는 보이지 않는다');
 assert.equal(late(),true,'읽은 뒤의 번호를 붙여 두면 여기서 놓친다');
});

test('원장 재사용: 발령 예약 뒤 전송 직전에 붙은 줄이 있으면 보내지 않는다',()=>{
 const cases={
  '다른 발령 점유':[f=>otherTask(f,'test-worker'),/다른 미완료 발령/],
  '세대 변경(같은 PID)':[f=>relaunch(f,'test-worker'),/시작 세대 변경/],
 };
 for(const [name,[act,reason]] of Object.entries(cases)){
  const f=fixture();f.configure();
  f.before(({taskId})=>{if(taskId)act(f);});
  const s=f.auto.step(f.key);
  assert.equal(s.status,'exception',name);assert.match(s.reason,reason,name);
  assert.equal(f.sent.filter(e=>e.name==='kadan-test-worker').length,0,name);
 }
});

test('원장 재사용: 되돌린 쓰기 안에서 읽은 것은 번호가 같아져도 쓰지 않는다',()=>{
 const f=waiting(),roles=()=>f.auto.entries().map(e=>e.role);
 assert.throws(()=>f.auto.locked(()=>{
  appendLedger(note('취소된-역할'),f.home);
  assert.ok(roles().includes('취소된-역할'),'잠금 안에서는 자기가 붙인 줄이 보인다');
  throw new Error('되돌림');
 }),/되돌림/);
 appendElsewhere(f,note('실제-역할')); // 되돌린 줄과 같은 번호를 쓴다
 assert.ok(roles().includes('실제-역할'));assert.ok(!roles().includes('취소된-역할'));
});

test('원장 재사용: DB 파일이 바뀌면 마지막 번호가 같아도 새로 읽는다',()=>{
 const f=waiting(),file=storagePath(f.home),other=path.join(f.home,'other.sqlite');
 fs.copyFileSync(file,other);
 appendLedger(note('원래-역할'),f.home);
 assert.ok(f.auto.entries().some(e=>e.role==='원래-역할'));
 const version=storageVersion(f.home),kept=path.join(f.home,'kept.sqlite');
 fs.renameSync(file,kept);fs.renameSync(other,file);
 appendLedger(note('교체-역할'),f.home);
 assert.equal(storageVersion(f.home),version,'번호만으로는 구별되지 않는 교체여야 한다');
 const roles=f.auto.entries().map(e=>e.role);
 assert.ok(roles.includes('교체-역할'));assert.ok(!roles.includes('원래-역할'));
});

test('원장 재사용: 파일 식별값이나 마지막 번호를 모르면 매번 새로 읽는다',t=>{
 const f=waiting(),twice=()=>countLedgerReads(t,()=>{f.auto.entries();f.auto.entries();});
 assert.equal(twice(),0);
 const stat=fs.statSync;
 const noIdentity=t.mock.method(fs,'statSync',(file,...rest)=>{
  if(file===storagePath(f.home))throw new Error('식별값 확인 불가');
  return stat(file,...rest);
 });
 assert.equal(twice(),2,'식별값');noIdentity.mock.restore();
 const get=StatementSync.prototype.get;
 const noVersion=t.mock.method(StatementSync.prototype,'get',function(...args){
  if(this.sourceSQL.includes('max(rowid)'))throw new Error('번호 확인 불가');
  return get.apply(this,args);
 });
 assert.equal(twice(),2,'마지막 번호');noVersion.mock.restore();
 assert.equal(twice(),1,'다시 알게 되면 한 번 읽고 재사용한다');
});

test('원장 재사용: 손상 줄이 생기면 앞서 읽은 것을 쓰지 않고 멈추며 손상 결과를 남겨 두지 않는다',()=>{
 const f=waiting();f.auto.entries();
 appendStream(f.home,'ledger.jsonl',{broken:'손상 줄'});
 for(let i=0;i<2;i++)assert.throws(()=>f.auto.entries(),/원장 손상: 자동 전달 중단/);
 const s=f.auto.step(f.key);assert.equal(s.status,'exception');assert.match(s.reason,/원장 손상: 자동 전달 중단/);
});

test('원장 재사용: 원장이 그대로여도 카드 파일(card.md) 변경은 다음 걸음에서 잡는다',()=>{
 for(const [name,target,reason] of [['원본',()=>'test/implementation',/원본 카드 범위 변경/],
  ['현재 실행',f=>f.auto.get(f.key).current.key,/현재 실행 보류·취소·범위·담당 변경/]]){
  const f=waiting(),version=storageVersion(f.home);
  fs.appendFileSync(f.cards.get(target(f)).path,'\n몰래 바꾼 범위');
  assert.equal(storageVersion(f.home),version);
  const s=f.auto.step(f.key);assert.equal(s.status,'exception',name);assert.match(s.reason,reason,name);
 }
});

// ---- 잠금 전에 읽어 두기(KDN-TODO-259) ----
// 첫 쓰기 잠금 직전에 gap을 한 번 부르고, 쓰기 잠금 안에서 원장 영역을 처음부터 읽은 횟수를 센다.
function atLock(t,fn,gap=()=>{}){
 const {exec}=DatabaseSync.prototype,{iterate,all}=StatementSync.prototype;
 let pending=gap,locked=false,whole=0;
 t.mock.method(DatabaseSync.prototype,'exec',function(sql){
  if(/^BEGIN IMMEDIATE/.test(sql)&&pending){const run=pending;pending=null;run();}
  const value=exec.call(this,sql);
  if(/^BEGIN IMMEDIATE/.test(sql))locked=true;else if(/^(COMMIT|ROLLBACK)/.test(sql))locked=false;
  return value;
 });
 t.mock.method(StatementSync.prototype,'iterate',function(...args){
  if(locked&&['tasks','mail','system'].some(name=>args.at(-1)===`${name}/events.jsonl`))whole++;
  return iterate.apply(this,args);
 });
 // 완료의 원발령 후보를 처음부터 찾는 조회. 새로 붙은 줄만 보는 조회(rowid>?)는 세지 않는다.
 t.mock.method(StatementSync.prototype,'all',function(...args){
  if(locked&&/FROM events\s+WHERE \(/.test(this.sourceSQL)&&this.sourceSQL.includes('$.executionKey'))whole++;
  return all.apply(this,args);
 });
 try{return {state:fn(),whole};}finally{t.mock.restoreAll();}
}
const assignElsewhere=f=>{
 f.cards.create({repo:'test',id:'other-run',repoPath:f.home,body:'# 다른 실행'});
 f.cards.update('test/other-run',{status:'assigned',scope:'다른 범위',board:'test',role:'test-reviewer',
  rallyId:'other',rallyTitle:'다른 업무',rallyRound:'1',rallyStep:'review'},{revision:1,note:'배정'});
};
for(const [name,gap,check] of [
 ['완료',f=>doneElsewhere(f,'ok'),s=>assert.deepEqual([s.status,s.phase],['waiting','review'],s.reason)],
 ['완료 실패',f=>doneElsewhere(f,'failed'),s=>assert.match(s.reason,/실행 자체 실패/)],
 ['작업자를 끔',f=>appendElsewhere(f,note('test-worker')),s=>assert.match(s.reason,/시작 기록 확인 불가: test-worker/)],
 ['검수자를 새로 띄움',f=>relaunch(f,'test-reviewer'),s=>assert.match(s.reason,/시작 세대 변경: test-reviewer/)],
 ['검수자에게 다른 발령',f=>otherTask(f,'test-reviewer'),s=>assert.match(s.reason,/다른 미완료 발령이 담당을 점유/)],
 ['검수자에게 다른 실행 배정',assignElsewhere,s=>assert.match(s.reason,/다른 실행이 담당을 점유: test\/other-run/)],
 ['현재 실행 취소',f=>{const c=f.cards.get(f.auto.get(f.key).current.key);
  f.cards.update(c.key,{status:'cancelled'},{revision:c.revision,by:'test-super',note:'취소'});},
  s=>assert.match(s.reason,/현재 실행 보류·취소·범위·담당 변경/)],
 ['현재 실행 인계',f=>appendElsewhere(f,{kind:'handover',phase:'transferred',handoverId:'h1',from:'test-worker',to:'test-heir',
  taskIds:[f.auto.get(f.key).current.key],by:'test-super'}),s=>assert.match(s.reason,/현재 실행 보류·취소·범위·담당 변경/)],
 ['업무 범위 변경',f=>f.works.change(f.key,'update',{scope:'넓힌 범위'},{revision:f.works.get(f.key).revision,by:'test-super',note:'변경'}),
  s=>assert.match(s.reason,/업무 범위·담당·실행 연결 변경/)],
]){
 test(`원장을 읽어 둔 뒤 잠금 전에 끼어든 기록을 놓치지 않는다: ${name}`,t=>{
  const f=waiting();f.report();
  const {state}=atLock(t,()=>f.auto.step(f.key),()=>gap(f));
  check(state);
 });
}

test('구현→검수→수정→PASS 내내 쓰기 잠금 안에서 원장과 모든 카드의 본문을 처음부터 읽지 않는다',t=>{
 const f=fixture();
 f.auto.cards.list=()=>{throw new Error('정상 자료에서는 모든 카드의 본문을 읽지 않는다');};
 const quiet=fn=>{const {state,whole}=atLock(t,fn);assert.equal(whole,0);return state;};
 quiet(()=>f.configure());quiet(()=>f.auto.step(f.key));
 let s;
 for(const outcome of ['implemented','changes','implemented','pass']){
  appendLedger(note('무관한-역할'),f.home);
  quiet(()=>f.auto.step(f.key));f.report(outcome);f.done();s=quiet(()=>f.auto.step(f.key));
 }
 assert.equal(s.status,'pass');
});

// 화면에서 완료를 본 걸음은 잠금을 놓고 원발령 후보를 찾은 뒤 다시 잡는다. 그사이(between) 끼어든 기록도 놓치지 않아야 한다.
function screenStep(t,f,between=()=>{}){
 let looks=0,locks=0;const {exec}=DatabaseSync.prototype;
 f.observe(()=>{looks++;return 'ok';});
 const {state,whole}=atLock(t,()=>{
  const inner=DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec=function(sql){
   if(/^BEGIN IMMEDIATE/.test(sql)&&++locks===2){
    DatabaseSync.prototype.exec=exec;
    try{between();}finally{DatabaseSync.prototype.exec=inner;}
   }
   return inner.call(this,sql);
  };
  try{return f.auto.step(f.key);}finally{DatabaseSync.prototype.exec=inner;}
 });
 const rows=readLedger(f.home),mails=rows.filter(e=>e.systemGenerated==='task-completion');
 return {state,whole,looks,dones:rows.filter(e=>e.kind==='done'),mails};
}
for(const reported of [false,true]){
 test(`화면에서 완료를 봐도 잠금 안에서 원발령 후보를 처음부터 찾지 않는다(결과 보고 ${reported?'있음':'없음'})`,t=>{
  const f=waiting();if(reported)f.report();
  const {state,whole,looks,dones,mails}=screenStep(t,f);
  assert.deepEqual([state.status,state.phase],['waiting',reported?'review':'implementation'],state.reason);
  assert.equal(whole,0);assert.equal(looks,1,'화면은 한 번만 읽는다');
  assert.equal(dones.length,1);assert.equal(mails.length,1);
  assert.equal(mails[0].replyTo,readMailLedger(f.home).find(e=>e.kind==='send'&&e.taskId===dones[0].taskId).mailId);
 });
}
test('완료를 기다리는 걸음은 원발령 후보를 찾지 않는다',t=>{
 const f=waiting(),{prepare}=DatabaseSync.prototype;let finds=0;
 t.mock.method(DatabaseSync.prototype,'prepare',function(sql){
  if(/FROM events\s+WHERE \(/.test(sql)&&sql.includes('$.executionKey'))finds++;
  return prepare.call(this,sql);
 });
 assert.equal(f.auto.step(f.key).status,'waiting');assert.equal(finds,0);
});
for(const [name,between,check] of [
 ['다른 쪽이 완료를 먼저 기록',f=>doneElsewhere(f,'ok'),({state,dones,mails})=>{
  assert.deepEqual([state.status,state.phase],['waiting','review'],state.reason);
  assert.deepEqual([dones.length,mails.length],[1,1]);}],
 ['다른 쪽이 실패로 먼저 기록',f=>doneElsewhere(f,'failed'),({state,dones})=>{
  assert.match(state.reason,/실행 자체 실패/);assert.deepEqual(dones.map(d=>d.result),['failed']);}],
 ['같은 실행을 다시 발령',f=>{const {key}=f.auto.get(f.key).current;
  appendElsewhere(f,{kind:'send',role:'test-worker',session:'kadan-test-worker',by:'test-super',
   taskId:key.split('/')[1],executionKey:key,mailId:'again',digest:'again'});},
 ({state,whole,mails})=>{
  assert.equal(state.phase,'review',state.reason);assert.equal(whole,0);
  assert.deepEqual(mails.map(m=>m.replyTo),['again']);}],
 ['무관한 카드의 확정 인계',f=>appendElsewhere(f,{kind:'handover',phase:'transferred',handoverId:'far',from:'q-old',to:'q-new',
  taskIds:['q/far'],by:'test-super'}),
 ({state,whole,mails})=>{
  assert.equal(state.phase,'review',state.reason);assert.equal(mails.length,1);assert.equal(whole,0);}],
 ['인계',f=>appendElsewhere(f,{kind:'handover',phase:'transferred',handoverId:'h1',from:'test-worker',to:'test-heir',
  taskIds:[f.auto.get(f.key).current.key],by:'test-super'}),
 ({state,dones})=>{assert.match(state.reason,/현재 실행 보류·취소·범위·담당 변경/);assert.equal(dones.length,0);}],
 ['취소',f=>{const c=f.cards.get(f.auto.get(f.key).current.key);
  f.cards.update(c.key,{status:'cancelled'},{revision:c.revision,by:'test-super',note:'취소'});},
 ({state,dones})=>{assert.match(state.reason,/현재 실행 보류·취소·범위·담당 변경/);assert.equal(dones.length,0);}],
 ['작업자를 새로 띄움',f=>relaunch(f,'test-worker'),
 ({state,dones})=>{assert.match(state.reason,/시작 세대 변경: test-worker/);assert.equal(dones.length,0);}],
 ['무관한 줄',f=>appendElsewhere(f,note('무관한-역할')),({state,whole,mails})=>{
  assert.equal(state.phase,'review',state.reason);assert.equal(whole,0);assert.equal(mails.length,1);}],
])test(`화면 완료를 본 뒤 저장하기 전에 끼어든 기록을 놓치지 않는다: ${name}`,t=>{
 const f=waiting();f.report();check(screenStep(t,f,()=>between(f)));
});

// 후보를 찾는 사이 다른 걸음이 완료를 기록하고 다음 실행까지 발령했고, 그 화면에도 이미 완료가 보인다.
for(const result of ['ok','failed'])test(`화면 완료를 본 뒤 다른 걸음이 다음 실행으로 넘겨도 잠금 안에서 후보를 처음부터 찾지 않는다: ${result}`,t=>{
 const f=waiting();f.report();
 const looks=[],advance=f.auto.advance.bind(f.auto);let raced=null;
 f.auto.observeDone=s=>{looks.push(s.phase);return s.phase==='review'?result:'ok';};
 f.auto.advance=(key,seen)=>{
  if(seen&&!raced){
   raced=new AutomaticReview({...f.context,observeDone:()=>'ok'}).step(key);
   assert.equal(raced.phase,'review',raced.reason);
  }
  return advance(key,seen);
 };
 const {state,whole}=atLock(t,()=>f.auto.step(f.key));
 assert.ok(raced);assert.equal(whole,0);
 assert.deepEqual(looks,['implementation','review'],'화면은 실행마다 한 번만 읽는다');
 const rows=readLedger(f.home),dones=rows.filter(e=>e.kind==='done');
 assert.deepEqual(dones.map(e=>[e.role,e.result]),[['test-worker','ok'],['test-reviewer',result]]);
 const send=done=>rows.find(e=>e.kind==='send'&&e.role===done.role&&e.taskId===done.taskId).mailId;
 assert.deepEqual(rows.filter(e=>e.systemGenerated==='task-completion').map(e=>e.replyTo),dones.map(send));
 if(result==='ok')assert.deepEqual([state.status,state.phase],['waiting','review'],state.reason);
 else assert.match(state.reason,/실행 자체 실패/);
});
test('화면 완료를 저장하려 할 때마다 실행이 바뀌면 두 번까지만 다시 하고 아무것도 기록하지 않는다',()=>{
 const f=waiting(),before=f.auto.get(f.key),count=readLedger(f.home).length;let calls=0;
 f.auto.advance=()=>({seen:{execution:`test/run-${++calls}`,
  entry:{kind:'done',role:'test-worker',taskId:`run-${calls}`,executionKey:`test/run-${calls}`,result:'ok',
   by:'test-super'}}});
 assert.deepEqual(f.auto.step(f.key),before);
 assert.equal(calls,3);assert.equal(readLedger(f.home).length,count);
});

test('카드 이력만 남고 현재값 저장이 실패해 멈춘 실행의 본문은 제자리에 있다',()=>{
 const f=fixture();f.configure();
 const db=new DatabaseSync(path.join(f.home,'kadan.sqlite'));
 db.exec(`CREATE TRIGGER fail_head BEFORE INSERT ON heads WHEN NEW.stream LIKE 'cards/test/exec-%'
  BEGIN SELECT RAISE(ABORT,'가짜 현재값 실패'); END`);
 const s=f.auto.step(f.key);assert.equal(s.status,'exception');assert.match(s.reason,/^가짜 현재값 실패$/);
 const rows=db.prepare("SELECT stream FROM events WHERE stream LIKE 'cards/test/exec-%'").all();db.close();
 assert.equal(rows.length,1);
 assert.ok(fs.existsSync(path.join(f.home,rows[0].stream.replace('events.jsonl','card.md'))));
});
