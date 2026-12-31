import test from 'node:test';import assert from 'node:assert/strict';
import {cycleStatus,watchVerdict,buildCycleEntry,cycleRecordDue,CYCLE_RECORD_MS} from '../src/watch-cycle.mjs';
import {readWatchProfile,applyWatchProfile,watchStartupWarnings} from '../src/watch-profile.mjs';
const now=Date.parse('2026-09-12T11:00:00Z');
const at=minutesAgo=>new Date(now-minutesAgo*60_000).toISOString();
const cycle=(minutesAgo,extra={})=>({kind:'watch-cycle',by:'watch',pid:7,t:at(minutesAgo),hierarchy:'/h.json',judge:true,ok:true,...extra});
const worker={pid:7,startedAt:at(600)};

test('주기 기록은 5분마다 한 번이고 설정·대상 수를 함께 남긴다',()=>{
 assert.equal(cycleRecordDue(null,now),true);assert.equal(cycleRecordDue(now-CYCLE_RECORD_MS+1,now),false);assert.equal(cycleRecordDue(now-CYCLE_RECORD_MS,now),true);
 const entry=buildCycleEntry({pid:7,hierarchyPath:'/h.json',hierarchyHash:'abc',judge:'bash judge.sh',profile:'/p.json',intervalMs:60000,sessions:['a','b'],supervisorSessions:['s'],ok:true});
 assert.deepEqual(entry,{kind:'watch-cycle',by:'watch',pid:7,hierarchy:'/h.json',hierarchyHash:'abc',judge:true,profile:'/p.json',intervalMs:60000,sessions:2,supervisorSessions:1,ok:true});
 assert.equal(buildCycleEntry({pid:7}).sessions,null);
});
test('마지막 주기·설정·공백을 현재 감시기 기준으로 읽고 기록이 없으면 모름이다',()=>{
 const ok=cycleStatus([cycle(4)],worker,now);
 assert.equal(ok.state,'ok');assert.deepEqual(ok.settings,{hierarchy:'/h.json',judge:true,profile:null,intervalMs:null});assert.deepEqual(ok.gaps,[]);assert.equal(ok.gapMinutes,0);
 assert.equal(cycleStatus([cycle(20)],worker,now).state,'stale');
 assert.equal(cycleStatus([cycle(3,{ok:false})],worker,now).state,'error');
 assert.equal(cycleStatus([cycle(3,{pid:6})],worker,now).state,'unknown');
 assert.equal(cycleStatus([cycle(3,{pid:7,t:at(700)})],worker,now).state,'unknown');
 assert.equal(cycleStatus([],{pid:7,startedAt:at(1)},now).state,'starting');
 const none=cycleStatus([],worker,now);assert.equal(none.state,'unknown');assert.equal(none.gaps,null);assert.equal(none.gapMinutes,null);
 assert.equal(cycleStatus([{broken:'x'}],worker,now).state,'unknown');
 const absent=cycleStatus([cycle(120)],null,now);assert.equal(absent.state,'absent');assert.equal(absent.lastAt,at(120));assert.equal(absent.gaps.length,1);assert.equal(absent.gaps[0].minutes,120);
});
test('공백은 첫 기록 이후 15분 넘게 비어 있는 구간만 세고 기록 이전 시간은 공백으로 꾸미지 않는다',()=>{
 const entries=[cycle(400),cycle(395),cycle(200),cycle(195),cycle(3)];
 const s=cycleStatus(entries,worker,now);
 assert.deepEqual(s.gaps.map(g=>g.minutes),[195,192]);assert.equal(s.gapMinutes,387);
 assert.equal(s.gaps[0].from,at(395));assert.equal(s.gaps[0].to,at(200));
 const old=[cycle(30*60),cycle(30*60-5)];
 assert.equal(cycleStatus(old,worker,now).gaps[0].minutes,24*60);
});
test('한 줄 판정은 설정 빠짐·없음·지연·정상을 구분하고 정식 명령을 알려준다',()=>{
 const base={process:{state:'running',instances:[{pid:7}]},configuration:{state:'matched',reason:'지문 일치'},profilePath:'/home/watch-profile.json'};
 const ok=watchVerdict({...base,cycle:cycleStatus([cycle(2)],worker,now)},now);
 assert.equal(ok.level,'ok');assert.match(ok.text,/^감시 정상 · 관계 파일 반영 · AI 판정 켜짐 · 마지막 주기 2분 전 · 감시기 코드 모름$/);
 const bare=watchVerdict({...base,configuration:{state:'missing',reason:'없음'},cycle:cycleStatus([cycle(2,{hierarchy:null,judge:false})],worker,now)},now);
 assert.equal(bare.level,'warn');assert.match(bare.text,/감시 설정 빠짐 · 관계 파일 없음 · AI 판정 꺼짐/);assert.match(bare.hints[0],/kadan watch --profile \/home\/watch-profile.json/);
 const stale=watchVerdict({...base,cycle:cycleStatus([cycle(40)],worker,now)},now);
 assert.equal(stale.level,'warn');assert.match(stale.text,/감시 주기 지연 · 마지막 주기 40분 전/);assert.match(stale.text,/공백 40분/);
 const absent=watchVerdict({...base,process:{state:'absent',instances:[]},cycle:cycleStatus([cycle(130)],null,now)},now);
 assert.equal(absent.level,'bad');assert.match(absent.text,/^감시기 없음 · 마지막 주기 \d{2}:\d{2} \(2시간 10분 전\) · 최근 24시간 공백 2시간 10분/);
 const old=watchVerdict({...base,configuration:{state:'missing',reason:'기록 없음'},cycle:cycleStatus([],worker,now)},now);
 assert.equal(old.level,'warn');assert.match(old.text,/감시기 설정 확인 불가 · 주기 기록 없음/);
 assert.equal(watchVerdict({...base,process:{state:'duplicate',instances:[{pid:7},{pid:8}]},cycle:cycleStatus([],null,now)},now).level,'bad');
 assert.equal(watchVerdict({...base,process:{state:'unknown',instances:[],error:'ps 실패'},cycle:cycleStatus([],null,now)},now).level,'unknown');
 assert.equal(watchVerdict({...base,profilePath:null,configuration:{state:'missing'},cycle:cycleStatus([cycle(1,{hierarchy:null})],worker,now)},now).hints[0],'정식 명령에 --hierarchy와 --judge-cmd를 붙여 다시 띄우세요');
});
test('12-27 F05 마지막 주기가 관측 오류면 설정 확인이 아니라 관측 오류를 한 줄로 말하고, 다른 갈래의 순서는 그대로다',()=>{
 const base={process:{state:'running',instances:[{pid:7}]},configuration:{state:'matched',reason:'현재 파일과 감시기가 읽은 지문 일치'},profilePath:'/p.json'};
 const verdict=(extra={},minutes=3,more={})=>watchVerdict({...base,...more,cycle:cycleStatus([cycle(minutes,{ok:false,...extra})],worker,now)},now);
 const error=verdict();
 assert.equal(error.level,'warn');assert.equal(error.headline,'감시 관측 오류');assert.deepEqual(error.hints,[]);
 assert.equal(error.text,'감시 관측 오류 · 마지막 주기에 관측 오류 · 마지막 주기 3분 전 · 감시기 코드 모름');
 assert.equal(verdict({hierarchy:null}).headline,'감시 설정 빠짐');
 assert.equal(verdict({},40).headline,'감시 주기 지연');
 assert.equal(verdict({},3,{configuration:{state:'changed'}}).headline,'감시 관측 오류');
 assert.equal(verdict({ok:true},3,{configuration:{state:'changed'}}).headline,'관계 파일 변경 후 반영 확인 전');
 assert.match(verdict({ok:true},3,{configuration:{state:'changed'}}).text,/보통 1초 안에 다시 읽고, 못 읽었으면 다음 주기에 다시 확인합니다/);
 assert.equal(verdict({ok:true},3,{configuration:{state:'missing',reason:'없음'}}).headline,'감시 설정 확인 필요');
});
test('감시 프로필은 빈 옵션만 채우고 직접 준 옵션·환경을 덮지 않으며 형식 오류는 거부한다',()=>{
 const text=JSON.stringify({flags:{route:['p=p-감독'],super:'슈퍼감독',hierarchy:'rel.json','judge-cmd':'bash judge.sh','start-report-after':5,'user-notify':true},env:{KADAN_JUDGE_MODEL:'m1'}});
 const p=readWatchProfile('/tmp/kadan-profile/watch-profile.json',()=>text);
 assert.equal(p.flags.hierarchy,'/tmp/kadan-profile/rel.json');assert.deepEqual(p.flags.route,['p=p-감독']);assert.equal(p.flags['start-report-after'],'5');assert.equal(p.flags['user-notify'],true);
 const flags={hierarchy:'/mine.json'},env={KADAN_JUDGE_MODEL:''};
 const applied=applyWatchProfile(flags,p,env);
 assert.equal(flags.hierarchy,'/mine.json');assert.equal(flags.super,'슈퍼감독');assert.equal(env.KADAN_JUDGE_MODEL,'m1');
 assert.deepEqual(applied,['--route','--super','--judge-cmd','--start-report-after','--user-notify','KADAN_JUDGE_MODEL']);
 assert.deepEqual(applyWatchProfile({},{flags:{},env:{KADAN_JUDGE_MODEL:'m2'}},{KADAN_JUDGE_MODEL:'keep'}),[]);
 assert.throws(()=>readWatchProfile('/x.json',()=>'{'),/읽기 실패/);
 assert.throws(()=>readWatchProfile('/x.json',()=>'[]'),/형식 오류/);
 assert.throws(()=>readWatchProfile('/x.json',()=>JSON.stringify({flags:{port:1}})),/모르는 옵션: --port/);
 // 없어진 --wake가 저장된 프로필에 남아 있어도 감시기는 뜬다: 무시하고 안내만 남긴다(2026-10-05).
 const retired=readWatchProfile('/x.json',()=>JSON.stringify({flags:{wake:'p-슈퍼감독','wake-every':30,idle:20}}));
 assert.deepEqual(retired.flags,{idle:'20'});assert.equal(retired.retired.length,2);assert.match(retired.retired[0],/--wake: 2026-10-05/);
 assert.throws(()=>readWatchProfile('/x.json',()=>JSON.stringify({flags:{'user-notify':'yes'}})),/true만 허용/);
 assert.throws(()=>readWatchProfile('/x.json',()=>JSON.stringify({env:{A:1}})),/문자열이어야/);
});
test('시작 경고는 관계 파일·AI 판정 누락과 저장된 프로필을 알린다',()=>{
 const lines=watchStartupWarnings({},{defaultProfile:'/home/watch-profile.json',exists:()=>true});
 assert.equal(lines.length,3);assert.match(lines[0],/--hierarchy 없음/);assert.match(lines[1],/--judge-cmd 없음/);assert.match(lines[2],/kadan watch --profile \/home\/watch-profile.json/);
 assert.deepEqual(watchStartupWarnings({hierarchy:'/h.json','judge-cmd':'x'},{defaultProfile:'/home/watch-profile.json',exists:()=>true}),[]);
 assert.equal(watchStartupWarnings({},{profileFile:'/home/watch-profile.json',defaultProfile:'/home/watch-profile.json',exists:()=>true}).length,2);
 assert.equal(watchStartupWarnings({},{defaultProfile:'/home/watch-profile.json',exists:()=>false}).length,2);
});
test('감시 루프는 첫 주기와 5분마다 watch-cycle을 남기고 관계 파일·AI 판정 유무를 그대로 적는다',async()=>{
 const {runWatch}=await import('./helpers/watch-runner.mjs');
 const os=await import('node:os');const oldLoad=os.default.loadavg;os.default.loadavg=()=>[0,0,0];
 const start={kind:'start',role:'p-작업자',session:'kadan-p-작업자',panePid:1,t:'2026-09-12T00:00:00.000Z'};
 let cycle=0;const records=[],end=new Error('end');const t0=Date.parse(start.t);
 try{
  await assert.rejects(()=>runWatch({floor:{list:()=>[{session:start.session,pid:1}],read:()=>'ok'},readEntries:()=>[start],record:e=>records.push(e),sendAlert:()=>{},
   intervalMs:60_000,stallN:100,routes:{},superRole:null,hierarchyPath:'/h.json',profilePath:'/p.json',now:()=>t0+cycle*60_000,print:()=>{},
   spawn:command=>{if(command==='sleep'&&++cycle===8)throw end;if(command==='memory_pressure')return{status:0,stdout:'System-wide memory free percentage: 80%'};if(command==='sysctl')return{status:0,stdout:'total = 0M used = 0M free = 0M'};return{status:0,stdout:''};}}),e=>e===end);
 }finally{os.default.loadavg=oldLoad;}
 const cycles=records.filter(r=>r.kind==='watch-cycle');
 assert.equal(cycles.length,2);
 assert.deepEqual(cycles.map(c=>[c.pid,c.hierarchy,c.judge,c.profile,c.intervalMs,c.ok]),[[process.pid,'/h.json',false,'/p.json',60_000,true],[process.pid,'/h.json',false,'/p.json',60_000,true]]);
 assert.equal(cycles[0].sessions,null);
});

test('순회 계측은 기존 주기 사건에만 기록하며 잠든 시간과 AI 대기를 합치지 않는다',async()=>{
 const {runWatch}=await import('../src/watch-runner.mjs');
 let clock=0;const records=[],stop=new Error('finished');
 await assert.rejects(()=>runWatch({floor:{list:()=>[{session:'kadan-worker',pid:'1'}],read:()=> 'working'},
  readEntries:()=>[{kind:'start',role:'worker',session:'kadan-worker',panePid:'1'}],record:e=>records.push(e),
  measure:()=>{clock+=10;return clock;},now:()=>1700000000000,print:()=>{},spawn:()=>({status:0,stdout:''}),
  cpuUsage:previous=>previous?{user:2500,system:1500}:{user:0,system:0},memoryUsage:()=>({rss:100*2**20,heapUsed:25*2**20}),
  sleep:async()=>{throw stop;},sendAlert:()=>{},intervalMs:60000}),e=>e===stop);
 const cycles=records.filter(e=>e.kind==='watch-cycle');assert.equal(cycles.length,1);
 const {stages,window,replay,processMemory,...timing}=cycles[0].timing;
 assert.equal(replay.raw.full,0);assert.equal(processMemory.samples,2);
 // 기존 네 구간은 그대로 남고, 나머지(otherMs)는 단계별 합과 같다.
 assert.deepEqual(timing,{totalMs:190,ledgerMs:10,prepareMs:10,screenMs:10,otherMs:160,observedSessions:1,
  cpuMs:{user:2.5,system:1.5},record:{count:0,ms:0,maxMs:0},send:{count:0,ms:0,maxMs:0},
  screens:{entries:0,bytes:0,reads:1,hits:0},
  collections:{mail:null,explain:null,
   restoredChecked:{entries:0,sampledEntries:0,serializedBytes:0,complete:true,
    storage:'memory',retainedEntries:0},
   userPosts:{entries:0,sampledEntries:0,serializedBytes:0,complete:true}},
  memoryMb:{rss:100,heapUsed:25}});
 assert.deepEqual(Object.keys(stages),['rateLimit','queueResume','assess','ai','alerts','mail','absorb']);
 assert.equal(Object.values(stages).reduce((a,b)=>a+b,0)+10,timing.otherMs); // 마지막 10은 absorb 뒤 종료 측정
 assert.equal(window.cycles,1);assert.deepEqual(window.otherMs,{sum:160,max:160});
 // 'ai' 단계의 속 시간은 원장에 덜 쌓이게 5분치 묶음에만 싣고, 모두 더하면 그 단계다(마지막 10은 단계를 닫는 측정).
 assert.deepEqual(Object.keys(window.aiParts),
  ['decisions','explain','mailWatch','stops','waits','progress','idle','judge']);
 assert.equal(Object.values(window.aiParts).reduce((a,part)=>a+part.sum,0)+10,stages.ai);
});

test('주기 기록 사이의 주기들은 합계·최대로 모으고 기록·전송 시간은 호출 단위 최대를 남긴다',async()=>{
 const {accumulateTiming,ioCounter,timedCall}=await import('../src/watch-cycle.mjs');
 let w=accumulateTiming(null,{totalMs:30,stages:{ai:5},record:{count:1,ms:4,maxMs:4}});
 w=accumulateTiming(w,{totalMs:10,stages:{ai:7},record:{count:2,ms:9,maxMs:8}});
 assert.deepEqual(w,{cycles:2,totalMs:{sum:40,max:30},stages:{ai:{sum:12,max:7}},record:{count:{sum:3,max:2},ms:{sum:13,max:9},maxMs:8}});
 let clock=0;const counter=ioCounter(),boom=timedCall(counter,()=>{clock+=7;throw new Error('busy');},()=>clock);
 assert.throws(()=>boom(),/busy/);assert.deepEqual(counter.stats(),{count:1,ms:7,maxMs:7});
 counter.reset();assert.deepEqual(counter.stats(),{count:0,ms:0,maxMs:0});
});
