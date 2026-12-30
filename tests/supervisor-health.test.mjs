import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {buildWatchScope,buildSupervisorScope} from '../src/watch-scope.mjs';
import {parseTimeout} from '../src/watch-tool-timeout.mjs';
import {SupervisorHealth,SUPERVISOR_CHECK_MS,SUPERVISOR_ERROR_MS,SUPERVISOR_REUSE_MS,SUPERVISOR_STILL_MS} from '../src/watch-supervisor-health.mjs';
import {WatchReports,watchResponsibility} from '../src/watch-report.mjs';
import {changeDigest} from '../src/watch-roles.mjs';
import {runWatch} from './helpers/watch-runner.mjs';
import {assessSupervisorIdle} from '../src/watch-supervisor.mjs';

const t='2026-09-09T00:00:00.000Z',epoch=Date.parse(t);
const parents=new Map([['worker','boss'],['boss','top'],['top','@user'],['old','@user']]);
const card={id:'task',key:'repo/task',role:'worker',status:'assigned',workType:'execution',title:'대상 생성',activity:'running',board:'p'};
const send={kind:'send',role:'worker',taskId:'task',t};
const starts=['worker','boss','top','old'].map((role,i)=>({kind:'start',role,session:`kadan-${role}`,panePid:i+1,t}));
const entries=[...starts,send];
const work={key:'repo/work',owner:'boss',status:'open',board:'p',executions:[{key:card.key}]};
const seen=screen=>new Map([['kadan-boss',{role:'boss',alive:true,pid:2,expectedPid:2,screen,digest:screen,startedAt:t}]]);
function health(){
 const h=new SupervisorHealth(),scope=buildSupervisorScope([card],entries,parents);
 return {h,scope,check:(now,screen='하위 결과를 기다리는 중',extra={})=>h.select({scope,observations:seen(screen),entries,cards:[card],now:epoch+now,enabled:true,...extra})};
}

test('실제 활성 실행의 감독 사슬(최상위 포함)을 점검하고 옛 슈퍼감독·관리 카드만 남은 판은 제외한다',()=>{
 const scope=buildSupervisorScope([card],entries,parents);
 // 최상위(top, 상위 @user)도 들어간다. 사슬 밖의 old(상위 @user)는 활성 실행이 없어 들어가지 않는다(2026-10-05).
 assert.deepEqual([...scope.sessions],['kadan-boss','kadan-top']);
 assert.deepEqual(scope.entries.map(e=>[e.role,e.subject]),[['boss','worker'],['top','worker']]);
 for(const status of ['done','hold','ready','cancelled'])assert.equal(buildSupervisorScope([{...card,status}],entries,parents).sessions.size,0);
 assert.equal(buildSupervisorScope([{...card,role:'boss',workType:'coordination'}],[...entries,{...send,role:'boss'}],parents).sessions.size,0);
});
test('작업자 결과 대기와 실행 종료 후 업무 최종 확인은 감독 점검을 유지한다',()=>{
 const waiting={...card,activity:'waiting',activityRole:'worker',activityAt:t};
 assert.equal(buildWatchScope([waiting],entries,parents).sessions.size,0);
 assert.equal(buildSupervisorScope([waiting],entries,parents).sessions.size,2);
 const done=[...entries,{...send,kind:'done'}];
 assert.equal(buildSupervisorScope([{...card,status:'done'}],done,parents,[work]).sessions.size,2);
 for(const status of ['hold','done','cancelled']){
  assert.equal(buildSupervisorScope([card],entries,parents,[{...work,status}]).sessions.size,0);
  assert.equal(buildWatchScope([card],entries,parents,[{...work,status}]).sessions.size,0);
 }
 assert.equal(buildSupervisorScope([],starts,parents,[work]).sessions.size,0);
});
test('정상 대기는 1시간 경계에서만 AI 호출 후보가 되고 같은 주기에 다시 부르지 않는다',()=>{
 const f=health();assert.equal(f.check(0).candidate,undefined);
 assert.equal(f.check(SUPERVISOR_CHECK_MS-1).candidate,undefined);
 const result=f.check(SUPERVISOR_CHECK_MS);
 assert.equal(result.candidate.source,'supervisor-health');assert.equal(result.candidate.input.check,'hourly');
 assert.equal(result.candidate.input.responsibilities[0].taskId,'task');
 f.h.started(result.candidate.session,result.candidate.input.current,epoch+SUPERVISOR_CHECK_MS);
 assert.equal(f.check(SUPERVISOR_CHECK_MS+1).candidate,undefined);
 assert.equal(f.check(2*SUPERVISOR_CHECK_MS).candidate.role,'boss');
});
test('연결·압축 오류는 5분 지속 뒤 1회 먼저 확인하고 옛 오류·짧은 실패만으로 호출하지 않는다',()=>{
 const error='Error running remote compact task: stream disconnected before completion: idle timeout waiting for SSE\nReconnecting... 1/2';
 const f=health();f.check(0,error);assert.equal(f.check(SUPERVISOR_ERROR_MS-1,error).candidate,undefined);
 const first=f.check(SUPERVISOR_ERROR_MS,error).candidate;
 assert.equal(first.input.check,'persistent-error');f.h.started(first.session,error,epoch+SUPERVISOR_ERROR_MS);
 assert.equal(f.check(2*SUPERVISOR_ERROR_MS,error).candidate,undefined);
 f.check(3*SUPERVISOR_ERROR_MS,'정상 도구 실행');
 f.check(4*SUPERVISOR_ERROR_MS,error);
 assert.equal(f.check(5*SUPERVISOR_ERROR_MS,error).candidate.role,'boss');
 const brief=health();brief.check(0,error);brief.check(SUPERVISOR_ERROR_MS-1,'정상 실행');
 assert.equal(brief.check(SUPERVISOR_ERROR_MS+1,'정상 실행').candidate,undefined);
});
test('감독 부재·PID 불일치·화면 읽기 실패는 정상 대기나 AI 성공으로 만들지 않는다',()=>{
 for(const observation of [{alive:false},{alive:true,pid:99,expectedPid:2,screen:'x'},{alive:true,pid:2,expectedPid:2,screen:null,screenError:'read failed'}]){
  // 최상위 top도 점검 대상이라 정상 관측을 함께 준다. boss의 이상만 경보여야 한다.
  const top={role:'top',alive:true,pid:3,expectedPid:3,screen:'대기',digest:'대기',startedAt:t};
  const f=health(),r=f.check(0,'',{observations:new Map([['kadan-boss',observation],['kadan-top',top]])});
  assert.equal(r.alerts.length,1);assert.equal(r.alerts[0].role,'boss');assert.equal(r.candidate,undefined);
 }
});
test('감독 AI는 정상 무발송·동일 장애 1회·비활성 전환 뒤 늦은 보고 거절',()=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'kadan-supervisor-report-')),rows=[...entries],sent=[];
 let cards=[card];const works=[];
 const r=new WatchReports({home,floor:{list:()=>starts.map(s=>({session:s.session,pid:s.panePid}))},send:(...x)=>sent.push(x),
  now:()=>epoch,readEntries:()=>rows,readCards:()=>cards,readWorks:()=>works,record:e=>rows.push(e)});
 const request=()=>r.request({source:'supervisor-health',role:'boss',parents});
 r.submit(request().requestId,'입력대기','정당한 결과 대기');assert.equal(sent.length,0);
 r.submit(request().requestId,'응답장애','연결 재시도가 지속됨');
 r.submit(request().requestId,'응답장애','같은 장애');assert.equal(sent.length,1);assert.equal(sent[0][0],'top');
 const later=request();cards=[];
 assert.equal(r.submit(later.requestId,'응답장애','늦은 보고').accepted,false);r.retire(rows,cards,parents,works);
 assert.equal(sent.length,1);assert.equal(request(),null);
});
test('새 보고는 완료 대기를 죽음으로 접수하지 않고 실행완료로 기록한다',()=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'kadan-completion-report-')),rows=[...entries],sent=[];
 const r=new WatchReports({home,floor:{list:()=>[]},send:(...x)=>sent.push(x),now:()=>epoch,readEntries:()=>rows,readCards:()=>[card],readWorks:()=>[],record:e=>rows.push(e)});
 const request=r.request({source:'stall',role:'worker',parents});
 assert.throws(()=>r.submit(request.requestId,'죽음','DONE 후 입력 프롬프트'),/실행완료/);
 assert.equal(rows.filter(e=>e.kind==='watch-ai-report').length,0);
 assert.equal(r.submit(request.requestId,'실행완료','현재 실행을 마치고 새 입력을 기다림').notify,false);
 assert.deepEqual(sent,[]);
});

test('실제 감시 루프가 감독을 1시간마다 호출하고 자원 경고·해제 우편을 보내지 않는다', async () =>{
 let minute=0;const stop=Error('fixture end'),calls=[],messages=[],records=[];
 const oldLoad=os.loadavg;os.loadavg=()=>[0,0,0];
 try {await assert.rejects(()=>runWatch({floor:{list:()=>starts.map(s=>({session:s.session,pid:s.panePid})),read:session=>`${session} 정상 대기`},
  readEntries:()=>entries,readCards:()=>minute<62?[{...card,activity:'waiting',activityRole:'worker',activityAt:t}]:[],
  parents,superRole:'old',routes:new Map(),readWorks:()=>[],intervalMs:60000,stallN:2,now:()=>epoch+minute*60000,
  judgeCmd:'fake',ai:{reports:{retire:()=>{}},run:c=>{calls.push([minute,c]);return {ok:true};}},sendAlert:(...x)=>messages.push(x),record:e=>records.push(e),print:()=>{},
  spawn:cmd=>{if(cmd==='sleep'){if(++minute===64)throw stop;return {status:0,stdout:''};}
   if(cmd==='memory_pressure')return {status:0,stdout:`System-wide memory free percentage: ${minute<63?10:80}%`};
   if(cmd==='sysctl')return {status:0,stdout:'used = 0M'};return {status:0,stdout:''};},
 }),e=>e===stop);}finally{os.loadavg=oldLoad;}
 // 최상위 top도 1시간 점검을 받는다(2026-10-05). 한 주기에 한 명씩이라 boss 다음 주기에 온다.
 assert.deepEqual(calls.map(([m,c])=>[m,c.role,c.source]),[[60,'boss','supervisor-health'],[61,'top','supervisor-health']]);
 // 2026-11-20 대기 시간 상한: 하위가 대기 표시 뒤 같은 화면으로 1시간이면 직속 감독에게 그 경보 한 통이 간다. 그 밖의 우편(자원 경고·해제)은 없다.
 assert.deepEqual(messages.map(([role,message])=>[role,/대기 표시 중 화면이 오래 그대로/u.test(message)]),[['boss',true]]);
 assert(!records.some(e=>e.alertKind==='자원'));
});

test('같은 실행 완료 화면은 AI 재호출을 생략하지만 다른 미완료 실행과 화면 변화는 다시 확인한다', async () =>{
 for(const mode of ['complete','other-execution','changed-screen','wrong-marker']){
  let cycle=0;const stop=Error('end'),calls=[],rows=[...entries];
  const cards=[card,...(mode==='other-execution'?[{...card,id:'second',key:'repo/second'}]:[])];
  if(mode==='other-execution')rows.push({...send,taskId:'second'});
  const load=os.loadavg;os.loadavg=()=>[0,0,0];
  try{await assert.rejects(()=>runWatch({floor:{list:()=>starts.map(s=>({session:s.session,pid:s.panePid})),read:()=>`KADAN:DONE ${mode==='wrong-marker'?'old-task':'task'} ok\n${'이전 실행의 정상 출력\n'.repeat(8)}Ask Codex to do anything${mode==='changed-screen'&&cycle>=3?'\n새 결과':''}`},
   readEntries:()=>rows,readCards:()=>cards,parents,routes:new Map(),superRole:'old',intervalMs:60000,stallN:1,now:()=>epoch+cycle*60000,
   judgeCmd:'fake',judgeCooldownMs:0,sendAlert:()=>{},record:e=>rows.push(e),print:()=>{},
   ai:{reports:{retire:()=>{}},run:c=>{calls.push(cycle);rows.push({kind:'watch-ai-report',key:'fixture',accepted:true,source:'stall',role:'worker',session:'kadan-worker',taskId:null,verdict:'실행완료',responsibility:watchResponsibility('worker',cards,rows,parents),observationDigest:c.observationDigest});return {ok:true};}},
   spawn:cmd=>{if(cmd==='sleep'&&++cycle===40)throw stop;return {status:0,stdout:cmd==='memory_pressure'?'System-wide memory free percentage: 80%':cmd==='sysctl'?'used = 0M':''};},
  }),e=>e===stop);}finally{os.loadavg=load;}
  assert.deepEqual(calls,mode==='changed-screen'?[1,4]:mode==='complete'?[1]:[1,31]);
 }
});
const crafting=clock=>`✢ Crafting… (${clock} · ↓ 1.2k tokens)\n\n❯ \n`;
test('진행 중(시계 증가)인 감독은 1시간이 지나도 후보를 내지 않고 멈추면 N분 뒤 후보가 나간다',()=>{
 const f=health();f.check(0,crafting('3m 52s'));
 assert.equal(f.check(SUPERVISOR_CHECK_MS-60_000,crafting('3m 52s')).candidate,undefined);
 assert.equal(f.check(SUPERVISOR_CHECK_MS,crafting('4m 52s')).candidate,undefined);
 // lastCheck를 건드리지 않았으니 시계가 N분 멈춘 것을 본 순간 도래한 확인이 나간다(표 2: 시계가 마지막으로 나아간 순회부터 N분).
 assert.equal(f.check(SUPERVISOR_CHECK_MS+SUPERVISOR_STILL_MS-60_000,crafting('4m 52s')).candidate,undefined);
 const stopped=f.check(SUPERVISOR_CHECK_MS+SUPERVISOR_STILL_MS,crafting('4m 52s')).candidate;
 assert.equal(stopped.input.check,'hourly');
 assert.equal(stopped.input.previous,crafting('4m 52s'));
 assert.deepEqual(stopped.input.statusLine,{kind:'working',clockSec:292,previousClockSec:292});
});
test('처음 본 화면은 진행 근거가 아니고 PID가 바뀌면 시계 기억을 버린다',()=>{
 const f=health();
 // 첫 순회부터 1시간 경과 상태로 만든다(lastCheck를 과거로).
 f.check(0,crafting('9m 0s'));f.h.states.get('kadan-boss').lastCheck=epoch-SUPERVISOR_CHECK_MS;
 // 첫 순회(시계 기억 없음)는 셈의 시작점이라 후보가 아니다(표 1). 시계가 그대로 N분 이어진 뒤에 후보가 나간다(표 2).
 assert.equal(f.check(60_000,crafting('9m 0s')).candidate,undefined);
 assert.equal(f.check(SUPERVISOR_STILL_MS,crafting('9m 0s')).candidate.input.statusLine.previousClockSec,540);
 const swapped=new Map([['kadan-boss',{role:'boss',alive:true,pid:7,expectedPid:7,screen:crafting('9m 5s'),digest:'x',startedAt:t}]]);
 f.h.states.get('kadan-boss').lastCheck=epoch-SUPERVISOR_CHECK_MS;
 const r=f.check(SUPERVISOR_STILL_MS+60_000,'',{observations:swapped});
 assert.equal(f.h.states.get('kadan-boss').workClock,545);
 assert.equal(f.h.states.get('kadan-boss').pid,7);
 assert.equal(r.candidate?.input.statusLine.previousClockSec??null,null);
});
test('오류 낱말이 아래에 있으면 시계가 늘어도 persistent-error 후보가 묻히지 않는다',()=>{
 const err=clock=>`Reconnecting... 1/2\n✢ Crafting… (${clock} · ↓ 1k tokens)\n❯ \n`;
 const f=health();f.check(0,err('1m 0s'));
 f.check(SUPERVISOR_ERROR_MS-60_000,err('5m 0s'));
 const c=f.check(SUPERVISOR_ERROR_MS,err('6m 0s')).candidate;
 assert.equal(c.input.check,'persistent-error');
});
// KDN-TODO-1136: tmux 화면 읽기에는 창 아래쪽 빈 줄도 들어 있다. 글이 위쪽에만 있으면 오류가 마지막 20줄 밖으로 밀렸다.
const RETRYING='• Reconnecting... 2/5 (9m 34s • esc to interrupt)';
const afterErrorWait=screen=>{const f=health();f.check(0,screen);return f.check(SUPERVISOR_ERROR_MS,screen).candidate;};
test('글이 창 위쪽에만 있는 짧은 화면의 연결 오류도 5분 지속되면 persistent-error 후보가 난다',()=>{
 const top=['› 하위 결과를 확인해 줘','',RETRYING,'› Ask Codex to do anything'];
 for(const [name,blank] of [['빈 줄',''],['공백만 있는 줄',' '.repeat(80)],['U+00A0만 있는 줄','\u00a0']]){
  for(const height of [24,50]){
   const screen=[...top,...Array(height-top.length).fill(blank)].join('\n')+'\n';
   const f=health();f.check(0,screen);
   assert.equal(f.check(SUPERVISOR_ERROR_MS-1,screen).candidate,undefined,`${name} ${height}줄 5분 전`);
   assert.equal(f.check(SUPERVISOR_ERROR_MS,screen).candidate?.input.check,'persistent-error',`${name} ${height}줄`);
  }
 }
});
test('오류 아래에 내용 줄이 20줄 이상 쌓인 옛 오류는 끝 빈 줄이 있어도 후보가 아니다(20줄 범위 그대로)',()=>{
 const under=count=>[RETRYING,...Array.from({length:count},(_,i)=>`정상 출력 ${i+1}`)].join('\n');
 for(const tail of ['','\n','\n'.repeat(24)]){
  assert.equal(afterErrorWait(under(19)+tail)?.input.check,'persistent-error',`내용 19줄 + 끝 줄바꿈 ${tail.length}`);
  assert.equal(afterErrorWait(under(20)+tail),undefined,`내용 20줄 + 끝 줄바꿈 ${tail.length}`);
 }
 // 글 사이의 빈 줄은 빼지 않고 그대로 센다: 빼면 범위가 20줄보다 넓어진다.
 assert.equal(afterErrorWait(`${RETRYING}${'\n'.repeat(20)}정상 출력\n\n`),undefined,'가운데 빈 줄 19줄 + 내용 1줄');
});
test('감독 전용 오류(SSE·압축)는 시계가 늘어도 5분 지속되면 persistent-error 후보가 난다',()=>{
 for(const line of ['Error running remote compact task: idle timeout waiting for SSE','idle timeout waiting for SSE','Error running remote compact task']){
  const err=clock=>`${line}\n✢ Crafting… (${clock} · ↓ 1k tokens)\n❯ \n`;
  const f=health();f.check(0,err('1m 0s'));
  assert.equal(f.check(SUPERVISOR_ERROR_MS-60_000,err('5m 0s')).candidate,undefined);
  const first=f.check(SUPERVISOR_ERROR_MS,err('6m 0s')).candidate;
  assert.equal(first.input.check,'persistent-error');
  // 확인을 시작한 뒤에도 오류+시계 증가면 진행 중 제외를 쓰지 않아 정기 후보가 난다(main과 같다).
  f.h.started(first.session,err('6m 0s'),epoch+SUPERVISOR_ERROR_MS);
  const hourly=SUPERVISOR_ERROR_MS+SUPERVISOR_CHECK_MS;
  for(let at=SUPERVISOR_ERROR_MS+60_000;at<hourly;at+=60_000)assert.equal(f.check(at,err(`${at}s`)).candidate,undefined);
  assert.equal(f.check(hourly,err(`${hourly}s`)).candidate.input.check,'hourly');
 }
});

const idleScreen='✻ Cogitated for 3m 44s · done 1:16 PM\n\n❯ \n';
const dg=changeDigest;
// 지난 관찰AI 요청·보고 한 쌍을 원장 모양으로 만든다(observationDigest = 그때 화면의 changeDigest).
const judged=(screen,verdict,atMs=0,{digest=dg(screen),id='r1'}={})=>[
 {kind:'watch-ai-request',source:'supervisor-health',role:'boss',session:'kadan-boss',requestId:id,observationDigest:digest,t:new Date(epoch+atMs).toISOString()},
 {kind:'watch-ai-report',source:'supervisor-health',role:'boss',requestId:id,verdict,accepted:true,t:new Date(epoch+atMs+1000).toISOString()},
];
const reuse=(ledger,screen,own=new Set())=>{
 const f=health(),extra={ownTurn:own,entries:[...entries,...ledger]};
 f.check(0,screen,extra); // 감시기 시작 순회: 상태가 생기고 정기 확인 시계가 시작한다
 return f.check(SUPERVISOR_CHECK_MS,screen,extra);
};
const due=(ledger,screen,own)=>reuse(ledger,screen,own).candidate;

test('같은 화면·직전 판정 정상·4시간 미만이면 정기 확인 후보가 없다',()=>{
 for(const verdict of ['입력대기','실행완료']){
  assert.equal(due(judged(idleScreen,verdict),idleScreen),undefined,verdict);
 }
 // 숫자만 바뀐 화면은 같은 화면이다(changeDigest의 한계).
 assert.equal(due(judged('✻ Cogitated for 3m 44s\n❯ \n','입력대기'),'✻ Cogitated for 4m 10s\n❯ \n'),undefined);
});
test('한 글자 바뀐 화면·정상이 아닌 직전 판정·4시간 경과·본인 차례·감독 오류·옛 요청은 후보가 난다',()=>{
 const ok=judged(idleScreen,'입력대기');
 assert.equal(due(ok,idleScreen.replace('Cogitated','Cogitatee')).input.check,'hourly');
 for(const verdict of ['정체','모름','진행중','응답장애','조정'])assert.equal(due(judged(idleScreen,verdict),idleScreen).role,'boss',verdict);
 assert.equal(due(judged(idleScreen,'입력대기',-SUPERVISOR_REUSE_MS+SUPERVISOR_CHECK_MS),idleScreen).role,'boss');
 assert.equal(due(ok,idleScreen,new Set(['boss'])).role,'boss');
 assert.equal(due(ok,idleScreen,null).role,'boss');
 const errScreen='Reconnecting... 1/2\n❯ \n';
 assert.equal(due(judged(errScreen,'입력대기'),errScreen,new Set()).role,'boss');
 const old=judged(idleScreen,'입력대기');delete old[0].observationDigest;
 assert.equal(due(old,idleScreen).role,'boss');
 assert.equal(due([old[0]],idleScreen).role,'boss'); // 보고 없음
 assert.equal(due([],idleScreen).role,'boss');
});
test('상한은 원장의 마지막 요청 시각 기준이라 새 SupervisorHealth(재시작)에서도 밀리지 않는다',()=>{
 const ledger=judged(idleScreen,'입력대기');
 for(let restart=0;restart<2;restart++)assert.equal(due(ledger,idleScreen),undefined,`restart ${restart}`);
 const f=health(),extra={entries:[...entries,...ledger],ownTurn:new Set()};
 f.check(0,idleScreen,extra);
 assert.equal(f.check(SUPERVISOR_REUSE_MS-1,idleScreen,extra).candidate,undefined);
 assert.equal(f.check(SUPERVISOR_REUSE_MS,idleScreen,extra).candidate.input.check,'hourly');
 // 마지막 요청은 가장 최근 것만 본다: 더 새로운 요청이 정체 판정이면 옛 정상 요청은 쓰지 않는다.
 const newer=judged(idleScreen,'정체',0,{id:'r2'});
 assert.equal(due([...ledger,...newer],idleScreen).role,'boss');
});
test('1~2라운드 금지 표본은 같은 화면 재사용 경로에서도 직전 판정이 정상이 아니면 부르고 화면이 바뀌면 부른다',()=>{
 const forbidden=['Your Claude session has expired. Sign in again to continue (claude auth login).\n\n❯ \n',
  '✢ Compacting conversation… (12s · ↓ 0 tokens)\n\n❯ \n','하위 결과를 기다리는 중\n\n❯ \n','✻ Cogitated for 3m 44s · done 1:16 PM\n\n❯ 쓰던 글\n',
  '질문: 어느 쪽으로 진행할까요? (y/n)\n\n❯ \n'];
 for(const screen of forbidden){
  for(const verdict of ['정체','모름','응답장애'])assert.equal(due(judged(screen,verdict),screen).role,'boss',`${verdict}: ${screen}`);
  assert.equal(due(judged(idleScreen,'입력대기'),screen).role,'boss',`바뀐 화면: ${screen}`);
 }
});
test('오류 지속 5분 경로는 같은 화면 재사용과 무관하게 그대로다',()=>{
 const err='Reconnecting... 1/2\n❯ \n',f=health(),own=new Set(),ledger=[...entries,...judged(err,'입력대기')];
 f.check(0,err,{ownTurn:own,entries:ledger});
 assert.equal(f.check(SUPERVISOR_ERROR_MS,err,{ownTurn:own,entries:ledger}).candidate.input.check,'persistent-error');
});
test('놀고 있음 계산은 시간 기준 전에 본인 차례 역할을 ownTurn에 채우고 알림은 바꾸지 않는다',()=>{
 const own=new Set(),rows=[...starts,send];
 const alerts=assessSupervisorIdle(rows,new Map(),epoch,15*60_000,null,parents,{ownTurn:own});
 assert.deepEqual([...own],['boss']); // top에게는 하위(boss) 차례 일이라 본인 차례가 아니다
 const plain=assessSupervisorIdle(rows,new Map(),epoch,15*60_000,null,parents);
 assert.deepEqual(alerts,plain);
 const none=new Set();assessSupervisorIdle(starts,new Map(),epoch,15*60_000,null,parents,{ownTurn:none});
 assert.equal(none.size,0);
});
test('작업자 경로와 감독 경로는 같은 공용 상태 줄 함수를 부르고 자기 상태 줄 정규식을 새로 만들지 않는다',()=>{
 for(const file of ['watch.mjs','watch-supervisor-health.mjs']){
  const src=fs.readFileSync(new URL(`../src/${file}`,import.meta.url),'utf8');
  assert.match(src,/import\s*\{[^}]*statusProgress[^}]*\}\s*from\s*['"]\.\/watch-status-line\.mjs['"]/u,file);
  assert.match(src,/statusProgress\(/u,file);
  assert.doesNotMatch(src,/esc to interrupt|Working\s*\(|CLAUDE_WORKING|CODEX_WORKING/u,file);
 }
});
test('감독 전용 오류(SSE·압축)가 빈 입력창 아래에 보이면 정상 대기가 아니라 1시간 후보가 난다',()=>{
 for(const line of ['Error running remote compact task: idle timeout waiting for SSE','idle timeout waiting for SSE']){
  const screen=`${line}\n\n❯ \n`,own=new Set(),f=health();f.check(0,screen,{ownTurn:own});
  assert.equal(f.check(SUPERVISOR_CHECK_MS,screen,{ownTurn:own}).candidate.role,'boss',line);
 }
});

// 도구 줄 timeout 안 정기 후보 억제(2026-11-23). 화면은 실측의 끝 몇 줄만 남긴 합성 화면이다.
const toolScreen=(tool,spinner='✶ Processing… (55s · ↓ 3.7k tokens)',body='⏺ Bash(sleep 100)')=>`${body}\n  ⎿  ${tool}\n\n${spinner}\n\n────────\n❯ \n────────\n  ? for shortcuts\n`;
const TOOL_4M=toolScreen('Running… (7s · timeout 4m)'),TOOL_6M40=toolScreen('Running… (32s · timeout 6m 40s)','✳ Warping… (6m 31s · ↓ 20.0k tokens)');
const TOOL_NO_T=toolScreen('Running…','✢ Swirling… (2m 41s · ↓ 7.5k tokens)');
// 1시간 직전에 처음 본 도구 줄: 그 시각을 기준으로 T+1분까지 센다.
const seenAt=()=>SUPERVISOR_CHECK_MS-30_000;
test('도구 줄 timeout 안(T+1분)에는 1시간이 지나도 정기 후보를 내지 않고 넘으면 지금처럼 낸다',()=>{
 for(const [screen,timeoutMs] of [[TOOL_4M,4*60_000],[TOOL_6M40,400_000]]){
  const f=health(),first=seenAt();
  f.check(0,'하위 결과를 기다리는 중');
  assert.equal(f.check(first,screen).candidate,undefined);
  assert.equal(f.check(SUPERVISOR_CHECK_MS,screen).candidate,undefined);
  const until=first+timeoutMs+60_000;
  assert.equal(f.check(until-1,screen).candidate,undefined);
  const late=f.check(until,screen).candidate;
  assert.equal(late.input.check,'hourly');assert.equal(late.role,'boss');
 }
});
test('도구 줄의 timeout을 못 읽으면(⎿ Running…만 있음) 지금처럼 후보를 낸다',()=>{
 const f=health();f.check(0,'하위 결과를 기다리는 중');f.check(seenAt(),TOOL_NO_T);
 assert.equal(f.check(SUPERVISOR_CHECK_MS+SUPERVISOR_STILL_MS,TOOL_NO_T).candidate.input.check,'hourly');
});
test('도구 줄이 있어도 오류 줄이 있으면 억제하지 않고 오류 경로가 그대로다',()=>{
 const error='Error running remote compact task: stream disconnected before completion: idle timeout waiting for SSE\nReconnecting... 1/2';
 const screen=`${error}\n${TOOL_4M}`;
 const f=health();f.check(0,'하위 결과를 기다리는 중');f.check(seenAt(),screen);
 assert.equal(f.check(SUPERVISOR_CHECK_MS,screen).candidate.input.check,'hourly');
 // 오류가 5분 이어지면 조기 확인도 지금처럼 나간다.
 const e=health();e.check(0,screen);
 assert.equal(e.check(SUPERVISOR_ERROR_MS,screen).candidate.input.check,'persistent-error');
});
test('응답 본문·우편 인용 속의 도구 줄 모양은 상태 구역이 아니라서 억제하지 않는다',()=>{
 // 인용 속 도구 줄의 T를 10분으로 둔다: 잘못 읽으면 보호가 처음 본 뒤 11분이라, 5분 확인이 끝나는 시각에는 후보가 안 나서 시험이 실패한다.
 const quoted=`카드 본문 인용:\n  ⎿  Running… (7s · timeout 10m)\n✶ Processing… (55s · ↓ 3.7k tokens)\n이 줄들은 우편 인용이다.\n\n────────\n❯ \n────────\n`;
 // 도구 줄이 스피너 바로 위가 아닌 경우(그 사이에 글이 있다)와 스피너 줄이 입력창 바로 위가 아닌 경우.
 const apart=`  ⎿  Running… (7s · timeout 10m)\n본문 한 줄\n✶ Processing… (55s · ↓ 3.7k tokens)\n\n❯ \n`;
 for(const screen of [quoted,apart]){
  const f=health();f.check(0,'하위 결과를 기다리는 중');f.check(seenAt(),screen);
  assert.equal(f.check(SUPERVISOR_CHECK_MS+SUPERVISOR_STILL_MS,screen).candidate.input.check,'hourly');
 }
});
test('도구 줄이 사라졌다가 다시 나타나거나 T가 바뀌면 처음 본 시각부터 다시 센다',()=>{
 const f=health(),first=seenAt(),second=first+4*60_000,six=toolScreen('Running… (3s · timeout 6m)');
 f.check(0,'하위 결과를 기다리는 중');f.check(first,TOOL_4M);
 // 첫 도구의 한도(first+5분)가 지나기 전에 다른 T의 도구 줄로 바뀌면 그때부터 새로 센다.
 assert.equal(f.check(second,six).candidate,undefined);
 assert.equal(f.check(first+5*60_000+1,six).candidate,undefined);
 assert.equal(f.check(second+7*60_000-1,six).candidate,undefined);
 assert.equal(f.check(second+7*60_000,six).candidate.input.check,'hourly');
 // 도구 줄이 사라졌다가 같은 줄이 다시 나타나도 새로 처음 본 것이다.
 const g=health();g.check(0,'하위 결과를 기다리는 중');g.check(first,TOOL_4M);
 g.check(second,'하위 결과를 기다리는 중');g.check(second+60_000,TOOL_4M);
 assert.equal(g.check(second+5*60_000,TOOL_4M).candidate,undefined);
});
// 2라운드(PR #463 검수): 상태 구역 확정·같은 도구 정체성·유한 상한. 합성 화면만 쓴다.
const BOX='────────\n❯ \n────────\n  ? for shortcuts';
test('실제 입력창이 없거나 상태 구역이 아닌 인용·지난 출력의 도구·스피너 모양은 억제하지 않는다',()=>{
 const spin='✶ Processing… (55s · ↓ 3.7k tokens)';
 for(const screen of [
  // 도구·스피너 모양 아래에 인용 줄이 있고 실제 입력창이 없다.
  `화면 인용\n  ⎿  Running… (7s · timeout 10m)\n${spin}\n> 이것은 인용의 마지막 줄입니다\n출력 끝`,
  // 지난 Bash 출력 안의 들여쓴 도구·스피너 모양, 그 아래에 실제 입력창.
  `⏺ Bash(지난 화면 예시 출력)\n  ⎿  지난 출력\n     ⎿  Running… (7s · timeout 10m)\n     ${spin}\n${BOX}`,
  // 스피너 줄이 들여쓰였다 / 도구 줄 들여쓰기가 다르다 / 도구 줄과 스피너 사이에 글이 낀다 / 입력창 위에 가로줄 없음.
  `⏺ Bash(x)\n  ⎿  Running… (7s · timeout 10m)\n\n  ${spin}\n\n${BOX}`,
  `⏺ Bash(x)\n     ⎿  Running… (7s · timeout 10m)\n\n${spin}\n\n${BOX}`,
  `⏺ Bash(x)\n  ⎿  Running… (7s · timeout 10m)\n끼어든 글\n${spin}\n\n${BOX}`,
  `⏺ Bash(x)\n  ⎿  Running… (7s · timeout 10m)\n\n${spin}\n\n❯ \n────────\n  ? for shortcuts`,
 ]){
  const f=health();f.check(0,'하위 결과를 기다리는 중');f.check(seenAt(),screen);
  assert.equal(f.check(SUPERVISOR_CHECK_MS+SUPERVISOR_STILL_MS,screen).candidate.input.check,'hourly',screen);
 }
});
test('같은 도구의 경과 표시만 바뀌어도 처음 본 시각은 그대로라 12시간 가짜 시계에서도 후보가 돌아온다',()=>{
 const f=health(),first=seenAt(),until=first+5*60_000;let count=0,firstBack=null;
 f.check(0,'하위 결과를 기다리는 중');
 for(let i=0;i<=12*60;i++){
  const at=first+i*60_000,candidate=f.check(at,toolScreen(`Running… (${i%2?'8s':'7s'} · timeout 4m)`)).candidate;
  if(candidate){count++;firstBack??=at;}
 }
 assert.equal(firstBack,until);assert.equal(count,12*60+1-5);
});
test('쓰는 timeout은 최대 60분이고 유한하지 않은 값은 읽기 실패라 억제하지 않는다',()=>{
 const f=health(),first=seenAt(),ten=toolScreen('Running… (7s · timeout 10h)'),until=first+61*60_000;
 f.check(0,'하위 결과를 기다리는 중');f.check(first,ten);
 assert.equal(f.check(until-1,ten).candidate,undefined);
 assert.equal(f.check(until,ten).candidate.input.check,'hourly');
 const huge=toolScreen(`Running… (7s · timeout ${'9'.repeat(310)}h)`),g=health();
 g.check(0,'하위 결과를 기다리는 중');g.check(first,huge);
 assert.equal(g.check(SUPERVISOR_CHECK_MS+SUPERVISOR_STILL_MS,huge).candidate.input.check,'hourly');
 assert.equal(parseTimeout('10h'),60*60_000);assert.equal(parseTimeout(`${'9'.repeat(310)}h`),null);
 assert.deepEqual(['4m','6m 40s','30s','1h','2h 5m'].map(parseTimeout),[240_000,400_000,30_000,3_600_000,3_600_000]);
 for(const bad of ['0s','1d','2 mins','',undefined])assert.equal(parseTimeout(bad),null);
});
// 3라운드: 실제 Claude 화면의 `❯`·`⎿` 뒤에는 U+00A0이 섞인다. 공백 자리는 U+0020과 U+00A0을 같은 공백으로 받는다.
const nbspTool=screen=>screen.replace('⎿  Running','⎿ \u00a0Running'),nbspInput=screen=>screen.replace('❯ \n','❯\u00a0\n');
function assertSuppressedUntil(screen,timeoutMs,label){
 const f=health(),first=seenAt(),until=first+timeoutMs+60_000;
 f.check(0,'하위 결과를 기다리는 중');
 assert.equal(f.check(first,screen).candidate,undefined,label);
 assert.equal(f.check(SUPERVISOR_CHECK_MS,screen).candidate,undefined,label);
 assert.equal(f.check(until-1,screen).candidate,undefined,label);
 assert.equal(f.check(until,screen).candidate.input.check,'hourly',label);
}
test('도구 줄·입력창의 U+00A0 공백도 같은 공백으로 받아 유예 안에는 후보를 내지 않는다',()=>{
 for(const [screen,ms,name] of [[TOOL_4M,4*60_000,'4m'],[TOOL_6M40,400_000,'6m 40s']]){
  for(const [fix,part] of [[nbspTool,'도구 줄'],[nbspInput,'입력창'],[s=>nbspInput(nbspTool(s)),'둘 다']]){
   const screen2=fix(screen);assert.notEqual(screen2,screen);assertSuppressedUntil(screen2,ms,`${name} ${part}`);
  }
 }
});
test('실측 Claude 화면(공백 U+00A0·백그라운드 안내·팁 줄 포함)도 유예 안에는 후보를 내지 않는다',()=>{
 const fixture=JSON.parse(fs.readFileSync(new URL('./fixtures/waiting-cap-screens.json',import.meta.url),'utf8')).claudeLimiterWait;
 assert(fixture.includes('\u00a0'));assertSuppressedUntil(fixture,10*60_000,'claudeLimiterWait');
 // 낀 줄이 그 두 모양과 다르면 구역을 확정하지 못한 것이라 지금처럼 후보다.
 for(const bad of [fixture.replace('(ctrl+b ctrl+b (twice) to run in background)','임의의 다른 글'),fixture.replace('Tip: Use /clear','다른 글: Use /clear'),
  fixture.replace('     (ctrl+b','  (ctrl+b')]){
  assert.notEqual(bad,fixture);
  const f=health();f.check(0,'하위 결과를 기다리는 중');f.check(seenAt(),bad);
  assert.equal(f.check(SUPERVISOR_CHECK_MS+SUPERVISOR_STILL_MS,bad).candidate.input.check,'hourly');
 }
});
// 4라운드: 안내 줄은 실측 글자 그대로만, 팁 줄은 접두어. 남는 위험(Tip 줄 지난 출력)은 최대 61분 유예 뒤 후보가 돌아온다.
test('백그라운드 안내 줄은 실측 글자만 건너뛰고 비슷한 일반 문장은 건너뛰지 않는다',()=>{
 const withHint=hint=>`⏺ Bash(sleep 100)\n  ⎿  Running… (7s · timeout 4m)\n${hint}\n\n✶ Processing… (55s · ↓ 3.7k tokens)\n\n${BOX}`;
 for(const hint of ['     (ctrl+b ctrl+b (twice) to run in background)','     (ctrl+b to run in background)'])assertSuppressedUntil(withHint(hint),4*60_000,hint);
 for(const hint of ['     (ctrl+b should not run in background)','     (ctrl+b ctrl+b (twice) to run in background) 끝','  (ctrl+b to run in background)','     (ctrl+b to run in the background)']){
  const screen=withHint(hint),f=health();f.check(0,'하위 결과를 기다리는 중');f.check(seenAt(),screen);
  assert.equal(f.check(SUPERVISOR_CHECK_MS+SUPERVISOR_STILL_MS,screen).candidate.input.check,'hourly',hint);
 }
});
test('Tip 줄 지난 출력 + 지난 도구 줄(받아들인 위험)은 유예되지만 최대 61분 안에 후보가 돌아온다',()=>{
 const risk=`⏺ Bash(sleep 100)\n  ⎿  Running… (7s · timeout 10h)\n\n✶ Processing… (55s · ↓ 3.7k tokens)\n  ⎿  Tip: 지난 출력의 일반 문장\n\n${BOX}`;
 assertSuppressedUntil(risk,60*60_000,'tip risk');
});
