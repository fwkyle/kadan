import "./helpers/isolated-home.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {WorkStore} from '../src/work-store.mjs';
import {CardStore} from '../src/card-store.mjs';
import {DecisionStore} from '../src/decisions.mjs';
import {createDatabase,writeStorageMarker,readStream,appendStream} from '../src/storage.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {operationsFlowDetail,operationsFlowIndex} from '../src/operations-flow.mjs';
import {workCommand} from '../src/work-command.mjs';
import {elapsed} from '../src/work-followup.mjs';

function fixture(mode='sqlite',phase='review'){
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'kadan-followup-'));
 if(mode==='sqlite'){createDatabase(home);writeStorageMarker(home,'sqlite');}
 const works=new WorkStore(home),cards=new CardStore(home),key='test/work';
 works.create({key,title:'종료 후속',goal:'다음 담당 확인',scope:'격리 시험',acceptance:'근거와 후속 분리',owner:'감독',repoPath:home});
 const change=(action,fields)=>works.change(key,action,fields,{revision:works.get(key).revision,by:'감독',note:'시험 판단'});
 const add=(phase,round=1)=>{
  change('execute',{title:phase,body:'읽지 않는 본문',phase,round});const link=works.get(key).executions.at(-1);
  cards.update(link.key,{status:'assigned',role:phase,scope:'시험',board:'test',rallyId:'work',rallyTitle:'시험',rallyRound:String(round),rallyStep:phase},{revision:1,note:'시험 배정'});
  return link.key;
 };
 const execution=add(phase),id=execution.split('/')[1],start=Date.now();
 const send=(key=execution,role=phase,t=Date.now())=>appendLedger({kind:'send',role,taskId:key,executionKey:key,by:'감독',t:new Date(t).toISOString()},home);
 send();
 const done=(result='ok',key=execution,role=phase,t=Date.now())=>appendLedger({kind:'done',role,taskId:key,executionKey:key,result,t:new Date(t).toISOString()},home);
 const report=(outcome,key=execution)=>{const c=cards.get(key);fs.writeFileSync(c.resultPath,'등록한 결과');cards.report(key,{revision:c.revision,outcome,by:c.role});};
 const detail=()=>operationsFlowDetail(home,key);
 const decisions=new DecisionStore(home,{notify:()=>{throw new Error('격리 전달 실패');}});
 return {home,works,cards,key,execution,id,start,change,add,send,done,report,detail,decisions};
}

for(const mode of ['sqlite'])test(`${mode}: 수동 DONE과 품질 판정 분리, CLI·목록·상세 일치, 조회는 무쓰기`,()=>{
 const f=fixture(mode);f.done();
 let d=f.detail();assert.equal(d.work.status,'open');assert.equal(d.followup.state,'confirm');assert.equal(d.executions[0].quality,null);
 f.report('changes');d=f.detail();assert.equal(d.followup.state,'fix');assert.equal(d.followup.owner,'감독');
 const streams=['tasks/events.jsonl','mail/events.jsonl','decisions/events.jsonl',`works/${f.key}/events.jsonl`,`cards/${f.execution}/events.jsonl`];
 const before=streams.map(s=>readStream(f.home,s,{optional:true}));
 const cli=workCommand(['show',f.key],{},{home:f.home,by:'사람'});
 assert.deepEqual(cli.followup,d.followup);const {executions,...summary}=d.followup;assert.deepEqual(operationsFlowIndex(f.home).works[0].followup,summary);
 assert.deepEqual(streams.map(s=>readStream(f.home,s,{optional:true})),before);
 assert.ok(d.executions[0].timing.dispatchToDoneMs>=0);assert.ok(d.executions[0].timing.dispatchToResultMs>=0);
 assert.equal(d.timing.actualWorkMs,null);assert.equal(d.timing.completionConfirmationMs,null);
});

test('구현 완료 뒤 새 검수 연결을 우선하고 검수 합격을 후속으로 연결한다',()=>{
 const f=fixture('sqlite','implementation');f.done();f.report('implemented');assert.equal(f.detail().followup.state,'review');
 const review=f.add('review',2);f.send(review,'review');assert.equal(f.detail().followup.state,'unspecified');
 f.done('ok',review,'review');f.report('pass',review);assert.equal(f.detail().followup.state,'confirm');
});

test('결정 요청만으로 진행 실행을 완료·보류로 바꾸지 않고 병렬 담당을 보존한다',()=>{
 const f=fixture(),other=f.add('implementation');f.send(other,'implementation');
 const c=f.cards.get(other);f.cards.update(other,{activity:'running'},{revision:c.revision,by:'implementation',noteKind:'progress',note:'진행'});
 const d=f.decisions.request(f.execution,{question:'범위 확대?',options:['유지','확대'],recommendation:'유지',reason:'범위 판단\n- 확인 경로 없음: 순수 방침 질문'},'시험-슈퍼감독');
 let view=f.detail();assert.equal(view.followup.state,'parallel');
 assert.equal(view.followup.executions.find(x=>x.key===other).state,'running');
 assert.match(view.followup.executions.find(x=>x.key===f.execution).next,/보류·대기 연결 확인/);
 assert.equal(f.cards.get(f.execution).status,'assigned');
 f.decisions.answer(d.id,{revision:d.revision,choice:'유지'},'사람');view=f.detail();
 assert.equal(view.followup.executions.find(x=>x.key===f.execution).state,'answer');
 assert.match(view.followup.executions.find(x=>x.key===f.execution).next,/전달 실패/);
});

test('업무에 직접 연결한 결정은 카드가 그 업무의 실행이 아니어도 사용자 결정 대기다(2026-10-07)',()=>{
 const f=fixture('sqlite','implementation');f.done();f.report('ok');
 const before=f.detail().followup.state;assert.notEqual(before,'decision');
 f.cards.create({repo:'test',id:'study',repoPath:f.home,body:'# 업무 밖 조사 카드'});
 const ask={question:'합칠까요?',options:['합침','보류'],recommendation:'합침',reason:'합류 판단\n- 확인 경로 없음: 시험'};
 assert.equal(f.detail().followup.state,before,'업무 연결 없는 결정은 이 업무와 무관');
 assert.throws(()=>f.decisions.request('test/study',{...ask,work:'test/none'},'시험-슈퍼감독'));
 const d=f.decisions.request('test/study',{...ask,work:'work:'+f.key},'시험-슈퍼감독');
 assert.equal(d.work,f.key);assert.equal(f.decisions.get(d.id).work,f.key);
 const view=f.detail().followup;assert.equal(view.state,'decision');assert.equal(view.owner,'@user');
 f.decisions.cancel(d.id,{revision:d.revision,reason:'개편'},'시험-슈퍼감독');
 assert.equal(f.detail().followup.state,before,'결정이 닫히면 평소대로');
});

test('같은 판에 열린 업무가 있으면 업무 밖 카드의 결정은 --work 없이 저장하지 않는다(2026-10-08)',()=>{
 const f=fixture('sqlite','implementation');
 f.works.change(f.key,'update',{board:'test'},{revision:f.works.get(f.key).revision,by:'감독',note:'판 지정'});
 const study=f.cards.create({repo:'test',id:'study',repoPath:f.home,body:'# 업무 밖 조사 카드'});
 f.cards.update('test/study',{board:'test'},{revision:study.revision,note:'판 지정'});
 const ask={question:'합칠까요?',options:['합침','보류'],recommendation:'합침',reason:'합류 판단\n- 확인 경로 없음: 시험'};
 assert.throws(()=>f.decisions.request('test/study',ask,'시험-슈퍼감독'),e=>/업무 연결 필요/.test(e.message)&&e.message.includes(f.key));
 assert.deepEqual(f.decisions.list(),[],'거부한 요청은 저장하지 않는다');
 const none=f.decisions.request('test/study',{...ask,work:'없음'},'시험-슈퍼감독');assert.equal(none.work,undefined);
 assert.equal(f.decisions.request(f.execution,{...ask,question:'실행 카드 질문'},'시험-슈퍼감독').work,undefined,'업무의 실행 카드는 지금처럼 연결 없이 된다');
 const other=f.cards.create({repo:'test',id:'other-board',repoPath:f.home,body:'# 다른 판'});
 f.cards.update('test/other-board',{board:'elsewhere'},{revision:other.revision,note:'판 지정'});
 assert.ok(f.decisions.request('test/other-board',{...ask,question:'다른 판 질문'},'시험-슈퍼감독').id,'같은 판에 열린 업무가 없으면 그대로 된다');
});

test('현재 보류·외부 대기와 종료를 구분하고 옛 결과는 새 발령의 합격이 아니다',()=>{
 const f=fixture();let c=f.cards.get(f.execution);
 f.cards.update(c.key,{activity:'waiting'},{revision:c.revision,by:c.role,noteKind:'progress',note:'외부 결과 대기'});
 assert.equal(f.detail().followup.state,'waiting');f.done();f.report('pass');
 assert.equal(f.detail().followup.state,'confirm');
 f.send(f.execution,'review',Date.now()+1000);
 const d=f.detail();assert.notEqual(d.followup.state,'confirm');assert.equal(d.executions[0].quality,null);
 c=f.cards.get(f.execution);f.cards.update(c.key,{status:'hold',nextAction:'답변 뒤 재개'},{revision:c.revision,note:'보류'});
 assert.equal(f.detail().followup.state,'hold');
});

test('음수 시간과 모호한 주소는 빠른 성공으로 표시하지 않는다',()=>{
 assert.equal(elapsed('2026-01-02','2026-01-01'),null);
 const f=fixture();f.done('ok',f.execution,'review',f.start-1000);
 assert.equal(f.detail().followup.state,'unknown');assert.equal(f.detail().executions[0].timing.dispatchToDoneMs,null);
});

test('자동 PASS·2라운드 관문·3라운드 경계·총 상한·예외가 다음 담당으로 연결되고 이후 실행은 옛 자동 상태를 쓰지 않는다',()=>{
 for(const status of ['pass','gate','boundary','limit','exception']){
  const f=fixture();f.done();f.report(status==='pass'?'pass':'changes');
  appendStream(f.home,`automatic-review/${f.key}/events.jsonl`,{key:f.key,revision:1,links:f.works.get(f.key).executions,current:{key:f.execution},status,at:new Date().toISOString(),notification:{status:'sent'}});
  assert.equal(f.detail().followup.state,({pass:'confirm',gate:'gate',boundary:'boundary',limit:'limit',exception:'exception'})[status]);
  const next=f.add('fix',2);f.send(next,'fix');assert.equal(f.detail().followup.state,'unspecified');
 }
});

test('2라운드 관문은 통지를 보내는 중에도 관문 확인 대기로 보이고, 감독이 처리한 시각까지 잰다',()=>{
 const f=fixture();f.done();f.report('changes');
 const save=row=>appendStream(f.home,`automatic-review/${f.key}/events.jsonl`,{key:f.key,round:2,links:f.works.get(f.key).executions,current:{key:f.execution},...row});
 const at=Date.now()+1000;
 save({revision:1,status:'gate',at:new Date(at).toISOString(),notification:null});
 save({revision:2,status:'notifying',terminal:'gate',at:new Date(at).toISOString(),notification:{status:'reserved'}});
 const seen=()=>{
  const {followup,automatic,timing}=f.detail(),{executions,...summary}=followup;
  assert.deepEqual(operationsFlowIndex(f.home).works[0].followup,summary);
  assert.deepEqual(workCommand(['show',f.key],{},{home:f.home,by:'사람'}).followup,followup);
  return {followup,automatic,timing};
 };
 let d=seen();assert.deepEqual([d.followup.state,d.followup.label,d.followup.owner],['gate','2라운드 관문 확인 대기','감독']);
 assert.match(d.followup.next,/범위 잠금.*경고선/);
 save({revision:3,status:'gate',at:new Date(at).toISOString(),notification:{status:'unknown'}});
 d=seen();assert.equal(d.followup.label,'2라운드 관문 확인 대기');assert.match(d.followup.next,/최종 통지 전달 미확인/);
 assert.equal(d.automatic.status,'gate');assert.equal(d.timing.supervisorFollowupMs,null,'감독이 아직 처리하지 않았다');
 // 감독 처리 시각은 업무 이력의 시각이라, 관문 시각을 과거로 둔 업무에서 확인한다.
 const g=fixture();g.done();g.report('changes');
 appendStream(g.home,`automatic-review/${g.key}/events.jsonl`,{key:g.key,revision:1,round:2,links:g.works.get(g.key).executions,current:{key:g.execution},status:'gate',at:new Date(Date.now()-5000).toISOString(),notification:{status:'sent'}});
 g.change('update',{progress:'관문 확인'});
 assert.ok(g.detail().timing.supervisorFollowupMs>0);
});

test('업무의 새 후속 판단을 표시하고 전체 완료는 별도 기록으로 유지한다',()=>{
 const f=fixture();f.done();f.report('pass');f.change('update',{nextAction:'승인된 미리보기 적용',turnOwner:'배포담당'});
 const d=f.detail();assert.equal(d.followup.next,'승인된 미리보기 적용');assert.equal(d.followup.owner,'배포담당');assert.equal(d.work.status,'open');
 f.change('complete',{result:'전체 결과 확인'});assert.equal(f.detail().followup.state,'closed');assert.equal(f.detail().timing.pending,false);
});

test('근거 읽기 실패는 다음 행동 미지정으로 축소하지 않는다',t=>{
 const f=fixture();
 // 줄 하나가 깨진 것은 건너뛴다(decision-partial-read.test.mjs). 여기서는 결정 기록을 통째로 못 읽는 경우다.
 t.mock.method(DecisionStore.prototype,'readList',()=>{throw new Error('통째로 실패');});
 assert.equal(f.detail().followup.state,'unknown');
});

test('지난 실패는 보존하되 새 라운드의 합격과 명시 연결 감시 호출을 구분한다',()=>{
 const f=fixture();f.done('failed');
 const review=f.add('review',2);f.send(review,'review');f.done('ok',review,'review');f.report('pass',review);
 appendLedger({kind:'watch-ai-call',role:'review',taskId:review,requestId:'linked'},f.home);
 appendLedger({kind:'watch-ai-call',role:'review',requestId:'unlinked'},f.home);
 const d=f.detail();assert.equal(d.followup.state,'confirm');assert.equal(d.executions[0].reportState,'failed');
 assert.equal(d.timing.linkedWatchCalls,1);assert.equal(d.timing.watchCost,null);
});

test('다음 행동을 지우면 기록된 다음 행동으로 덮지 않고 원래 안내로 돌아간다',()=>{
 const f=fixture();f.done();f.report('pass');
 const plain=f.detail().followup;assert.equal(plain.state,'confirm');
 f.change('update',{nextAction:'승인된 미리보기 적용'});assert.equal(f.detail().followup.label,'기록된 다음 행동');
 for(const empty of ['','   ']){
  f.change('update',{nextAction:empty});const cleared=f.detail().followup;
  assert.deepEqual([cleared.state,cleared.label,cleared.next],[plain.state,plain.label,plain.next]);
 }
 // 실행이 없는 업무는 '다음 행동 미지정'으로 돌아간다(실제 명령 길).
 f.works.create({key:'test/bare',title:'빈 업무',goal:'g',scope:'s',acceptance:'a',owner:'감독',repoPath:f.home});
 const update=value=>workCommand(['update','test/bare'],{revision:String(f.works.get('test/bare').revision),note:'시험','next-action':value},{home:f.home,by:'감독'});
 const show=()=>workCommand(['show','test/bare'],{},{home:f.home,by:'감독'}).followup;
 update('담당 정하기');assert.equal(show().next,'담당 정하기');
 update('');assert.equal(show().label,'다음 행동 미지정');assert.ok(show().next);
});
