import './helpers/isolated-home.mjs';
import test from 'node:test';import assert from 'node:assert/strict';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {appendLedger} from '../src/ledger.mjs';
import {createDatabase,writeStorageMarker} from '../src/storage.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {watchScopeFacts} from '../src/watch-scope-facts.mjs';
import {assessMissingStartReports,alertedStartReports} from '../src/watch-start-report.mjs';
const at='2026-09-07T00:00:00Z',now=Date.parse(at)+6*60000,grace=5*60000;
const c={id:'c',key:'r/c',status:'assigned',role:'worker'},send={kind:'send',role:'worker',taskId:'c',t:at};
const seen=new Map([['kadan-worker',{alive:true,pid:'1',expectedPid:'1',digest:'x',screen:'working'}]]);
test('시작 보고 누락은 유예 이후에만 해당 역할·발령에 알리며 오래된 시작보고/다른 역할 완료는 무관',()=>{
 const check=(cards=[c],rows=[send],time=now)=>assessMissingStartReports(cards,rows,seen,time,grace);
 assert.equal(check([c],[send],Date.parse(at)+60000).length,0);assert.equal(check().length,1);
 assert.equal(check([{...c,activity:'running',activityRole:'worker',activityAt:at}]).length,0);
 assert.equal(check([{...c,activity:'waiting',activityRole:'worker',activityAt:at}]).length,0);
 assert.equal(check([{...c,activity:'running',activityRole:'other',activityAt:at}]).length,1);
 assert.equal(check([{...c,activity:'running',activityRole:'worker',activityAt:'2026-09-06T00:00:00Z'}]).length,1);
 assert.equal(check([c],[send,{kind:'done',role:'worker',taskId:'c'}]).length,0);
 assert.equal(check([c],[send,{kind:'done',role:'other',taskId:'c'}]).length,1);
 assert.equal(check([{...c,status:'hold'}]).length,0);assert.equal(check([c,{...c,key:'r2/c'}]).length,0);
 assert.equal(assessMissingStartReports([c],[send],new Map(),now,grace).length,0);
 assert.equal(assessMissingStartReports([c],[send],new Map([['kadan-worker',{...seen.get('kadan-worker'),screen:'KADAN:DONE c ok'}]]),now,grace).length,0);
 // 응답 머리표가 붙은 정식 주소 마커도 완료다. 입력 되풀이('›')는 완료가 아니다(2026-09-27).
 const screen=text=>assessMissingStartReports([c],[send],new Map([['kadan-worker',{...seen.get('kadan-worker'),screen:text}]]),now,grace).length;
 assert.equal(screen('• KADAN:DONE r/c ok'),0);assert.equal(screen('⏺ KADAN:DONE c failed'),0);assert.equal(screen('› KADAN:DONE c ok 만 출력하라'),1);
});
test('새 시작보고누락은 화면이 유예 시간만큼 멈춘 뒤에만 만들고, 복원된 경보는 화면 관찰과 무관하게 유지한다',()=>{
 const id=`start-report:r/c:worker:${at}`;
 const states=ms=>new Map([['kadan-worker',{unchangedMs:ms}]]);
 assert.equal(assessMissingStartReports([c],[send],seen,now,grace,{states:states(0)}).length,0,'재시작 직후·작업 중 화면은 알리지 않는다');
 assert.equal(assessMissingStartReports([c],[send],seen,now,grace,{states:states(grace-1)}).length,0);
 assert.equal(assessMissingStartReports([c],[send],seen,now,grace,{states:states(grace)}).length,1);
 assert.equal(assessMissingStartReports([c],[send],seen,now,grace,{states:new Map()}).length,0,'관찰 상태가 없는 세션도 새 경보를 만들지 않는다');
 assert.equal(assessMissingStartReports([c],[send],seen,now,grace,{states:states(0),active:new Set([id])}).length,1,'살아 있는 경보는 조건이 남아 있으면 유지한다');
 assert.equal(assessMissingStartReports([c],[send],seen,now,grace).length,1,'옛 호출 방식은 그대로다');
});
test('같은 발령의 시작보고누락이 한 번 울리고 해소됐으면 감시기를 다시 띄워도 다시 만들지 않는다',()=>{
 const id=`start-report:r/c:worker:${at}`;
 const alert=(extra={})=>({kind:'alert',id,alertKind:'시작보고누락',level:'AMBER',role:'worker',session:'kadan-worker',taskId:'c',recipient:'boss',delivered:true,by:'watch',...extra});
 assert.deepEqual([...alertedStartReports([alert()])],[],'해소되지 않은 경보는 복원 대상이라 막지 않는다');
 assert.deepEqual([...alertedStartReports([alert(),alert({resolved:true})])],[id]);
 assert.deepEqual([...alertedStartReports([alert(),alert({alertKind:'감시제외',resolved:true})])],[id],'감시제외로 닫힌 경보도 같은 발령에 다시 울리지 않는다');
 assert.deepEqual([...alertedStartReports([alert({resolved:true}),alert()])],[],'해소 뒤 다시 울린 최신 기록이 미해소면 복원 대상이다');
 assert.deepEqual([...alertedStartReports([{kind:'alert',id:'death:x',resolved:true},{broken:'x'},null])],[]);
 const alerted=alertedStartReports([alert(),alert({resolved:true})]);
 assert.equal(assessMissingStartReports([c],[send],seen,now,grace,{alerted}).length,0);
 assert.equal(assessMissingStartReports([c],[send,{...send,t:'2026-09-06T23:50:00Z'}],seen,now,grace,{alerted}).length,1,'새 발령(전달 시각)은 새 경보다');
 assert.equal(assessMissingStartReports([c],[send],seen,now,grace,{alerted,active:new Set([id])}).length,1);
});
test('무변화 시간 충족 후에만 AI 호출하고 같은 후보는 재판정 간격을 지킨다',async()=>{
 const {eligibleStallAlerts,judgeStallAlerts}=await import('../src/watch-judge.mjs');
 const a={id:'stall:kadan-worker',session:'kadan-worker',role:'worker',kind:'정체',level:'AMBER'};
 assert.equal(eligibleStallAlerts([a],new Map([[a.session,{unchangedMs:299999}]]),300000).length,0);
 const alerts=eligibleStallAlerts([a],new Map([[a.session,{unchangedMs:300000}]]),300000);assert.equal(alerts.length,1);
 let calls=0;const options={alerts,observations:new Map([[a.session,{screen:'wait'}]]),judgeStates:new Map(),judgeCmd:'fake',cooldownMs:300000,spawn:()=>{calls++;return{status:0,stdout:'입력대기'};}};
 assert.equal(judgeStallAlerts({...options,now:300000}).length,0);judgeStallAlerts({...options,now:400000});assert.equal(calls,1);judgeStallAlerts({...options,now:600000});assert.equal(calls,2);
});
test('감시 루프는 누락을 직속 감독에게 한 번 알리고 시작 보고 후 한 번 해소한다',async()=>{
 const {runWatch}=await import('./helpers/watch-runner.mjs');let cycle=0;const messages=[],records=[],end=new Error('end');
 const starts=['worker','boss'].map((role,i)=>({kind:'start',role,session:'kadan-'+role,panePid:String(i+1),t:at}));
 await assert.rejects(()=>runWatch({floor:{list:()=>starts.map(s=>({session:s.session,pid:s.panePid})),read:()=> 'working'},readEntries:()=>[...starts,send],readCards:()=>[{...c,...(cycle>=2?{activity:'running',activityRole:'worker',activityAt:new Date(now).toISOString()}:{})}],startReportGraceMs:grace,intervalMs:grace,stallN:100,parents:new Map([['worker','boss'],['boss','@user']]),routes:new Map(),superRole:'boss',now:()=>now+cycle*grace,record:r=>records.push(r),sendAlert:(role,text)=>messages.push({role,text}),print:()=>{},spawn:cmd=>{if(cmd==='sleep'&&++cycle===3)throw end;if(cmd==='memory_pressure')return{status:0,stdout:'System-wide memory free percentage: 80%'};if(cmd==='sysctl')return{status:0,stdout:'used = 0M'};return{status:0,stdout:''};}}),e=>e===end);
 const related=records.filter(r=>r.alertKind==='시작보고누락');assert.equal(related.length,2);assert.equal(related[0].recipient,'boss');assert.equal(related[0].delivered,true);assert.equal(related[1].resolved,true);
});

// ── 12-27 F08 ── 발령(0분) 뒤 worker가 하던 일을 next가 이어받는다. 배열 원장과 운영 판독기(저장한 사실) 두 길이 같은 답이어야 한다.
const MIN=60000,base=Date.parse(at),iso=m=>new Date(base+m*MIN).toISOString();
const starts=['worker','next'].map((role,i)=>({kind:'start',role,session:'kadan-'+role,panePid:i+1,t:iso(-60)}));
const task={kind:'send',role:'worker',session:'kadan-worker',by:'boss',taskId:'c',executionKey:'r/c',t:at};
const moved=(m,from='worker',to='next')=>({kind:'handover',phase:'transferred',handoverId:'h-'+to,from,to,taskIds:['c'],t:m===null?undefined:iso(m)});
const report=(m,role='worker',activity='running')=>({activity,activityRole:role,activityAt:iso(m)});
const both=async(rows,cardExtra,minute,{role='next'}={})=>{
 const cards=[{...c,...cardExtra}],time=base+minute*MIN;
 const look=new Map([['kadan-'+role,{alive:true,pid:'1',expectedPid:'1',digest:'x',screen:'멈춘 화면'}]]);
 const states=new Map([['kadan-'+role,{unchangedMs:grace}]]);
 const run=entries=>assessMissingStartReports(cards,entries,look,time,grace,{states});
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'kadan-start-report-'));
 createDatabase(home);writeStorageMarker(home,'sqlite');
 for(const e of [...starts,...rows])appendLedger(e,home);
 const reader=createWatchMailReader(home,null,{readCards:()=>cards,readWorks:()=>[],readRoles:()=>[]});
 const entries=reader.project(reader.readEntries(),cards);
 assert.ok(watchScopeFacts(entries,cards),'저장한 사실로 읽는다');
 const list=run([...starts,...rows]),stored=run(entries);
 assert.deepEqual(stored,list,'두 길이 같다');
 return list;
};
test('12-27 F08 인계 전에 선임이 남긴 착수 보고는 후임에게도 착수다',async()=>{
 for(const activity of ['running','waiting'])
  assert.deepEqual(await both([task,moved(300)],report(2,'worker',activity),306),[],activity);
 assert.deepEqual(await both([task,moved(300)],report(300),306),[],'인계와 같은 시각');
 // 두 번 넘어간 카드: 가운데 담당의 보고도 마지막 인계 전이면 착수다.
 assert.deepEqual(await both([task,moved(100,'worker','mid'),moved(300,'mid','next')],report(150,'mid'),306),[]);
 assert.deepEqual(await both([task,moved(300)],report(301,'next'),306),[],'후임 자신의 보고는 지금처럼 착수다');
});
test('12-27 F08 착수 보고 없이 인계된 카드는 인계 시각부터 세고, 발령 전·인계 뒤 옛 담당의 보고는 착수가 아니다',async()=>{
 assert.deepEqual(await both([task,moved(300)],{},303),[],'인계 3분');
 const [late]=await both([task,moved(300)],{},306);
 assert.equal(late.waitMinutes,6);assert.equal(late.role,'next');
 assert.deepEqual([late.id,late.sentAt],[`start-report:r/c:next:${at}`,at],'경보 id와 발령 시각은 그대로다');
 assert.equal((await both([task,moved(300)],report(-10),306)).length,1,'발령 전 보고');
 assert.equal((await both([task,moved(300)],report(302),306)).length,1,'인계 뒤 옛 담당의 보고');
});
test('12-27 F08 인계하지 않은 카드와 인계 시각을 모르는 카드는 지금처럼 발령 시각부터 센다',async()=>{
 const worker={role:'worker'};
 assert.equal((await both([task],{},4,worker)).length,0);
 assert.equal((await both([task],{},6,worker))[0].waitMinutes,6);
 assert.equal((await both([task],report(2,'other'),6,worker)).length,1);
 const unknown=[{...task,role:'next',session:'kadan-next',inheritedFrom:'worker',ownedAt:null}],cards=[{...c,role:'next',...report(2)}];
 const look=new Map([['kadan-next',{alive:true,pid:'1',expectedPid:'1',digest:'x',screen:'멈춘 화면'}]]);
 const alerts=assessMissingStartReports(cards,unknown,look,base+306*MIN,grace);
 assert.equal(alerts.length,1);assert.equal(alerts[0].waitMinutes,306);
});
test('KDN-TODO-319 착수 뒤 보충 우편(startReportAt)은 두 읽기 길에서 모두 시작 보고 기준을 옮기지 않는다',async()=>{
 const worker={role:'worker'},later={...task,t:iso(10)},kept={...later,startReportAt:iso(2)};
 assert.equal((await both([task,later],report(2),16,worker)).length,1,'표시가 없는 재발령은 새 기준이다');
 for(const activity of ['running','waiting'])assert.deepEqual(await both([task,kept],report(2,'worker',activity),16,worker),[],activity);
 assert.deepEqual(await both([task,kept,moved(300)],report(2),306),[],'인계 뒤에도 같다');
 assert.equal((await both([task,kept],report(1),16,worker)).length,1,'적힌 시각보다 앞선 보고는 착수가 아니다');
 assert.equal((await both([task,kept,{...task,t:iso(20)}],report(2),26,worker)).length,1,'그 뒤의 명시 재발령은 새 기준이다');
});
test('12-27 F08 선임의 착수 보고로 시작 보고 누락이 없어도, 멈춘 후임은 정체·멈춤이 잡는다',async()=>{
 const {runWatch}=await import('../src/watch-runner.mjs');
 const input='────────\n❯\n────────\nworkspace\nmodel\npermissions';
 for(const [kind,screen,activity] of [['정체','멈춘 화면','running'],['멈춤',`멈춘 화면\n\n${input}`,'running'],['멈춤',`멈춘 화면\n\n${input}`,'waiting']]){
  const records=[],controller=new AbortController();let minute=300;
  await runWatch({signal:controller.signal,intervalMs:MIN,stallN:2,stallAfterMs:5*MIN,startReportGraceMs:grace,
   parents:new Map([['worker','boss'],['next','boss'],['boss','@user']]),routes:new Map(),superRole:'boss',now:()=>base+minute*MIN,
   floor:{list:()=>[{session:'kadan-next',pid:2},{session:'kadan-boss',pid:3}],read:s=>s==='kadan-next'?screen:'일하는 중 '+minute},
   readEntries:()=>[...starts,{kind:'start',role:'boss',session:'kadan-boss',panePid:3,t:iso(-60)},task,moved(300),...records],
   readCards:()=>[{...c,...report(2,'worker',activity),workType:'execution',at:iso(2),by:'worker'}],readWorks:()=>[],
   record:e=>records.push({t:iso(minute),...e}),sendAlert:()=>{},print:()=>{},spawn:()=>({status:0,stdout:''}),
   sleep:async()=>{if(++minute>=325)controller.abort();}});
  const kinds=records.filter(e=>e.kind==='alert').map(e=>e.alertKind);
  assert.ok(kinds.includes(kind),`${kind} ${activity} ${JSON.stringify(kinds)}`);
  assert.ok(!kinds.includes('시작보고누락'),JSON.stringify(kinds));
 }
});
