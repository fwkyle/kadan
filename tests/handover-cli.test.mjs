import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import cp, { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { appendLedger, readLedger, readMailBody } from '../src/ledger.mjs';
import { createDatabase, writeStorageMarker } from '../src/storage.mjs';
import { MailWatch } from '../src/watch-mail.mjs';
import { markedChildren, signalChild, stopChild } from './helpers/child-cleanup.mjs';

// 이 시험이 띄운 것(CLI·분리된 인계 실행기·tmux)은 환경의 표지를 물려받는다. 부모가 바뀌어도 표지로 찾는다.
const ownerMarker=()=>`KADAN_HANDOVER_OWNER_${randomUUID().replaceAll('-','')}`;
// 서버 없음은 끝까지 실행된 조회의 종료 코드 1뿐이다. 실행 오류나 신호는 서버가 있는지 모르는 것이라 실패시킨다.
function serverAlive(socket) {
 const r=spawnSync('tmux',['-L',socket,'list-sessions'],{encoding:'utf8'});
 if(r.error||r.signal||![0,1].includes(r.status))
  throw new Error(`tmux -L ${socket} 조회 실패: ${r.error?.message??r.signal??`종료 ${r.status}`}`);
 return r.status===0;
}
// 끄라는 신호만 보내고 돌아가지 않는다. 서버를 만들 수 있는 프로세스가 남아 있으면 kill-server 뒤에 서버가 다시 생기므로,
// 표지가 있는 프로세스와 서버가 모두 없는 것을 볼 때까지 되풀이한다. 끝내 남으면 무엇이 남았는지 알리고 실패한다.
async function stopOwned({socket,marker,children=[]}) {
 const tmux=(...args)=>spawnSync('tmux',['-L',socket,...args],{encoding:'utf8'});
 let left,server;
 // 감시기는 이름을 바꿔 표지가 안 보인다. 손잡이로 끈다. 못 끄거나 조회가 실패해도 서버는 끄고 오류를 알린다.
 try {
  for(const child of children)await stopChild(child,5000);
  const started=Date.now();
  do {
   for(const row of markedChildren(marker))signalChild(row,marker,Date.now()-started<5000?'SIGTERM':'SIGKILL');
   tmux('kill-server'); // 이 시험이 띄운 서버만
   await delay(100);
   left=markedChildren(marker);server=serverAlive(socket);
  } while((left.length||server)&&Date.now()-started<20000);
 } catch(error) {tmux('kill-server');throw error;}
 if(!left.length&&!server)return;
 // 명령줄에는 본문이 실릴 수 있어 프로그램 이름과 상태만 적는다.
 const pids=left.map(row=>row.pid).join(',');
 const rows=pids?spawnSync('ps',['-o','pid=,ppid=,stat=,etime=,comm=','-p',pids],{encoding:'utf8'}).stdout.trim():'없음';
 const sessions=server?tmux('list-sessions','-F','#{session_name} pid=#{pid}').stdout.trim():'없음';
 assert.fail(`정리 뒤 20초가 지나도 남음 — tmux -L ${socket}: ${sessions}; `+
  `프로세스(PID·부모·상태·경과·이름): ${rows}`);
}

for (const profileSource of ['start','roles']) test(`09-07 실제 CLI 인계: ${profileSource} 프로필 승계와 이름 접두사가 겹치는 후임 보존`, {skip:spawnSync('tmux',['-V']).status!==0}, async()=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'kadan-handover-cli-test-'));
 const cli=fileURLToPath(new URL('../src/cli.mjs',import.meta.url));
 const env={...process.env,KADAN_HOME:home,KADAN_SOCKET:path.basename(home),KADAN_WINDOW:'none',KADAN_FLOOR:'tmux',KADAN_ROLE:'비서'};
 const marker=ownerMarker();env[marker]='1';
 const run=(args,role='비서')=>{
  const r=spawnSync(process.execPath,[cli,...args],{env:{...env,KADAN_ROLE:role},cwd:os.tmpdir(),encoding:'utf8'});
  assert.equal(r.status,0,r.stderr+r.stdout);return r.stdout;
 };
 const graph=path.join(home,'parents.json'),context=path.join(home,'context.md'),receipt=path.join(home,'receipt.json');
 fs.writeFileSync(graph,JSON.stringify({'qa-감독':'@user'}));fs.writeFileSync(context,'격리 시험 범위');
 try {
  run(['start','qa-감독','--cmd','cat',...(profileSource==='start'?['--profile','conductor']:[])]);
  // 이미 시작한 legacy 선임에 정확한 role 매핑만 추가된 경우도 승계한다.
  fs.writeFileSync(path.join(home,'role-instructions.json'),JSON.stringify({version:1,roles:{'qa-감독':profileSource==='start'?'worker':'conductor','qa-감독-2':'reviewer'}}));
  assert.equal(readLedger(home).filter(e=>e.kind==='start'&&e.role==='qa-감독').at(-1).roleProfile,profileSource==='start'?'conductor':undefined);
  // 후임 화면을 읽어 검사하므로 터미널 에코를 끈다. 에코와 cat 출력이 한 화면에 섞이면 한글 바이트가
  // 쪼개져 문구가 깨진다(2026-09-24 macOS CI 실패, 격리 tmux 8/8 재현 → 에코 끄면 0/8).
  const s=JSON.parse(run(['handover','qa-감독','--manual','--to','qa-감독-2','--at-boundary','--hierarchy',graph,'--context',context,'--cwd',os.tmpdir(),'--cmd','stty -echo; exec cat']));
  assert.equal(s.runner,null);
  assert.equal(s.roleProfile,'conductor');
  assert.equal(readLedger(home).filter(e=>e.kind==='start'&&e.role===s.to).at(-1).roleProfile,'conductor');
  const prepared=readLedger(home).filter(e=>e.kind==='send'&&e.role===s.to).at(-1);
  assert.equal(prepared.roleProfile,'conductor');assert.ok(/^[^\n]* → [^\n]*\n\n인수 준비:/.test(readMailBody(prepared.digest,home)));
  assert.match(readMailBody(prepared.digest,home),/전환 완료 전 새 작업 금지/);
  assert.equal(spawnSync('tmux',['-L',env.KADAN_SOCKET,'has-session','-t','=kadan-qa-감독']).status,0);
  fs.writeFileSync(path.join(home,'profile-inheritance.json'),JSON.stringify({profileSource,state:s,prepared,body:readMailBody(prepared.digest,home)},null,2));
  console.log(`교대 프로필 승계 증거: ${home}/profile-inheritance.json`);
  fs.writeFileSync(receipt,JSON.stringify({taskIds:[],evidencePaths:[context],nextAction:'시험 종료'}));
  run(['handover','accept',s.id,'--receipt',receipt],s.to);
  assert.equal(JSON.parse(run(['handover','finish',s.id,'--timeout','0'])).phase,'routes-pending');
  // watch 재로딩은 별도 시험. 여기서는 승인 신호만 격리 원장에 모의 입력한다.
  appendLedger({kind:'hierarchy-loaded',path:graph,hash:createHash('sha256').update(fs.readFileSync(graph)).digest('hex'),pid:process.pid},home);
  assert.equal(JSON.parse(run(['handover','finish',s.id,'--timeout','0'])).phase,'complete');
  assert.match(run(['read',s.to,'--lines','200']),/kadan:receiver-instructions/);
  // 긴 첨부 앞 원문은 현재 화면 밖에 있으므로 실제 수신 화면 기록까지 확인한다.
  const captured=spawnSync('tmux',['-L',env.KADAN_SOCKET,'capture-pane','-p','-J','-S','-2000','-t',`=kadan-${s.to}:`],{encoding:'utf8'});
  assert.equal(captured.status,0,captured.stderr);assert.match(captured.stdout,/인계 전환 완료/);
  assert.equal(spawnSync('tmux',['-L',env.KADAN_SOCKET,'has-session','-t','=kadan-qa-감독']).status,1);
  assert.equal(spawnSync('tmux',['-L',env.KADAN_SOCKET,'has-session','-t','=kadan-qa-감독-2']).status,0);
 } finally {
  for(const role of ['qa-감독','qa-감독-2'])spawnSync(process.execPath,[cli,'stop',role],{env,cwd:os.tmpdir(),encoding:'utf8'});
  await stopOwned({socket:env.KADAN_SOCKET,marker});
 }
});

const hasTmux=spawnSync('tmux',['-V']).status===0;
const cli=fileURLToPath(new URL('../src/cli.mjs',import.meta.url));
const runnerFile=fileURLToPath(new URL('../src/handover-runner.mjs',import.meta.url));
const isAlive=pid=>{try{process.kill(Number(pid),0);return true;}catch{return false;}};
async function until(check, timeout=12000) {
 const end=Date.now()+timeout;
 while(Date.now()<end){const value=check();if(value)return value;await delay(50);}
 throw new Error('격리 CLI 시험 대기 상한 도달');
}
// begin은 후임의 인수를 기다리지 않고(최대 1800초) 돌아와야 한다. 재는 값은 CLI 기동·후임 세션 시작·뒤 프로그램 띄우기까지다.
// 실측(2026-12-24): CI 28회 1.9~3.9초, 22개 파일 병렬 로컬 최대 5.3초. 옛 상한 5초는 부하만으로 넘겼다.
const BEGIN_LIMIT_MS=10000;
function backgroundFixture({human=false,sqlite=false}={}) {
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'kadan-handover-background-'));
 if(sqlite&&Number(process.versions.node.split('.')[0])>=24){createDatabase(home);writeStorageMarker(home,'sqlite');}
 // TMPDIR·TMUX_TMPDIR도 넘긴다: 빠지면 자식 CLI가 기본 tmux 폴더를 쓰고 시험의 tmux 조회와 소켓이 갈려 멈추고 서버가 남는다.
 // 실행기가 끈 화면 대기도 전달한다. 빠지면 main/PR 모두 start마다 기본 2초를 기다린다.
 const env={PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:process.env.TMPDIR,TMUX_TMPDIR:process.env.TMUX_TMPDIR,LANG:'en_US.UTF-8',
  KADAN_ALT_CHECK_MS:process.env.KADAN_ALT_CHECK_MS,
  KADAN_HOME:home,KADAN_SOCKET:path.basename(home),KADAN_WINDOW:'none',KADAN_FLOOR:'tmux',KADAN_ROLE:human?'':'qa-상위'};
 const marker=ownerMarker();env[marker]='1';
 const graph=path.join(home,'parents.json'),context=path.join(home,'context.md'),receipt=path.join(home,'receipt.json');
 fs.writeFileSync(graph,JSON.stringify({'qa-감독':'qa-상위','qa-작업자':'qa-감독','qa-상위':'@user'}));
 fs.writeFileSync(context,'격리 CLI 시험만 승인');
 const roles=['qa-감독','qa-작업자',...(!human?['qa-상위']:[])];
 const raw=(args,role=env.KADAN_ROLE,timeout=8000)=>spawnSync(process.execPath,[cli,...args],
  {cwd:os.tmpdir(),env:{...env,KADAN_ROLE:role},encoding:'utf8',timeout});
 const run=(args,role)=>{const r=raw(args,role);assert.equal(r.status,0,r.stderr+r.stdout);return r.stdout;};
 const beginArgs=['handover','qa-감독','--to','qa-감독-2','--at-boundary','--hierarchy',graph,'--context',context,'--cwd',os.tmpdir(),'--cmd','cat'];
 const pid=role=>spawnSync('tmux',['-L',env.KADAN_SOCKET,'display-message','-p','-t',`=kadan-${role}:`,'#{pane_pid}'],{encoding:'utf8'}).stdout.trim();
 const f={home,env,graph,context,receipt,roles,raw,run,beginArgs,pid};
 f.begin=extra=>{
  const started=Date.now(),invocation=raw([...beginArgs,...extra],undefined,BEGIN_LIMIT_MS+2000);
  assert.equal(invocation.status,0,invocation.stderr+invocation.stdout);
  f.s=JSON.parse(invocation.stdout);f.elapsed=Date.now()-started;f.parentPid=invocation.pid;
  return f.s;
 };
 f.result=()=>JSON.parse(fs.readFileSync(f.s.runner.resultPath));
 f.accept=()=>{
  fs.writeFileSync(receipt,JSON.stringify({taskIds:[],evidencePaths:[context],nextAction:'격리 시험 결과 확인'}));
  run(['handover','accept',f.s.id,'--receipt',receipt],'qa-감독-2');
 };
 f.cleanup=()=>stopOwned({socket:env.KADAN_SOCKET,marker,children:[f.watch,f.runnerChild]});
 return f;
}

function startIsolatedWatch(f) {
 // 실제 runWatch의 파일 재로딩/원장 기록을 사용한다. 전역 watch 조회, 자원 경고,
 // 사용자 OS 알림은 이 시험의 대상이 아니므로 주입 경계에서 차단한다. AI 호출 없음.
 const helper=path.join(f.home,'watch-fixture.mjs');
 fs.writeFileSync(helper,`
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {runWatch} from ${JSON.stringify(new URL('../src/watch-runner.mjs',import.meta.url).href)};
import {tmuxFloor} from ${JSON.stringify(new URL('../src/floor-tmux.mjs',import.meta.url).href)};
import {readLedger,appendLedger} from ${JSON.stringify(new URL('../src/ledger.mjs',import.meta.url).href)};
import {parseHierarchy} from ${JSON.stringify(new URL('../src/hierarchy.mjs',import.meta.url).href)};
const graph=${JSON.stringify(f.graph)};
runWatch({floor:tmuxFloor,readEntries:()=>readLedger(),readCards:()=>[],readWorks:()=>[],
 record:e=>appendLedger(e),sendAlert:()=>{throw new Error('unexpected alert');},print:()=>{},
 intervalMs:100,stallN:9999,routes:{},superRole:null,
 loadHierarchy:()=>{const text=fs.readFileSync(graph,'utf8');return {path:graph,hash:createHash('sha256').update(text).digest('hex'),parents:parseHierarchy(JSON.parse(text))};},
 spawn:(cmd)=>{
  if(cmd==='sleep'){Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,100);return {status:0};}
  if(cmd==='ps')return {status:0,stdout:''};
  if(cmd==='memory_pressure')return {status:0,stdout:'System-wide memory free percentage: 80%'};
  if(cmd==='sysctl')return {status:0,stdout:'used = 0M'};
  throw new Error('unexpected external command');
 }
});
`);
 const log=fs.openSync(path.join(f.home,'watch-fixture.log'),'a',0o600);
 try { f.watch=spawn(process.execPath,[helper],{env:f.env,cwd:f.home,stdio:['ignore',log,log]}); }
 finally {fs.closeSync(log);}
 return f.watch;
}

test('정리: tmux 조회가 오류나 신호로 끝나면 서버가 없는 것으로 보지 않고 실패한다', async t=>{
 const original=cp.spawnSync;let answer;
 t.after(()=>{cp.spawnSync=original;syncBuiltinESMExports();});
 cp.spawnSync=command=>command==='tmux'?answer:{status:0,stdout:''}; // ps에는 표지 있는 프로세스가 없다
 syncBuiltinESMExports();
 const clean=()=>stopOwned({socket:'kadan-handover-fake',marker:ownerMarker()});
 for(const [failed,reason] of [
  [{status:null,signal:null,error:new Error('spawnSync tmux EAGAIN')},/조회 실패: .*EAGAIN/],
  [{status:null,signal:'SIGKILL'},/조회 실패: SIGKILL/],
  [{status:127,signal:null},/조회 실패: 종료 127/],
 ]){answer=failed;await assert.rejects(clean,reason);}
 answer={status:1,signal:null,stdout:'',stderr:'no server running'};
 await clean(); // 대조: 정상적인 서버 부재
});

// 바쁜 맥에서 CLI가 시간 상한에 끊기면 그 자식 tmux가 뒤늦게 세션을 만든다. 정리가 먼저 지나가면 서버가 남았다(KDN-TODO-423).
test('정리: 끊긴 CLI의 tmux가 늦게 만들려던 세션까지 남기지 않는다', {skip:!hasTmux,timeout:60000},async()=>{
 const f=backgroundFixture(),bin=path.join(f.home,'bin'),asked=path.join(f.home,'asked');
 try {
  // new-session만 2초 늦추는 tmux. 부르는 쪽이 끊겨도 혼자 이어 간다.
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin,'tmux'),`#!${process.execPath}
const {spawnSync}=require('node:child_process'),args=process.argv.slice(2);
if(args.includes('new-session')){
 require('node:fs').writeFileSync(${JSON.stringify(asked)},'x');
 Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,2000);
}
const r=spawnSync('tmux',args,{stdio:'inherit',env:{...process.env,PATH:${JSON.stringify(process.env.PATH)}}});
process.exit(r.status??1);
`,{mode:0o755});
  const started=spawn(process.execPath,[cli,'start','qa-감독','--cmd','cat'],
   {cwd:os.tmpdir(),env:{...f.env,PATH:bin+path.delimiter+f.env.PATH},stdio:'ignore'});
  const exited=new Promise(resolve=>started.once('exit',resolve));
  await until(()=>fs.existsSync(asked));
  started.kill('SIGTERM');await exited;
  await f.cleanup();
  await delay(3000); // 늦춘 2초가 지난 뒤에도 서버가 없어야 한다
  assert.equal(serverAlive(f.env.KADAN_SOCKET),false,'정리 뒤에 tmux 서버가 다시 생겼다');
 } finally {
  await f.cleanup();
 }
});

test('독립 CLI 한 사이클: 부모 종료→지연 accept→실제 watch 기록→정확 선임 종료/하위 보존/활성화와 최종통지 1회', {skip:!hasTmux,timeout:35000},async t=>{
 const f=backgroundFixture({sqlite:true});
 try {
  for(const role of f.roles)f.run(['start',role,'--cmd','cat']);
  const oldPid=f.pid('qa-감독'),childPid=f.pid('qa-작업자');const s=f.begin([]);
  assert.ok(f.elapsed<BEGIN_LIMIT_MS,`begin ${f.elapsed}ms`);
  assert.ok(s.runner.pid);assert.notEqual(s.runner.pid,f.parentPid);
  assert.ok(!isAlive(f.parentPid));
  await until(()=>f.result().status==='waiting-accept');
  assert.equal(isAlive(s.runner.pid),true);assert.equal(f.pid('qa-감독'),oldPid);
  assert.equal(Date.parse(f.result().deadlineAt)-Date.parse(f.result().startedAt),1800000);
  assert.equal(fs.existsSync(path.join(f.home,'handovers','.lock')),false);
  const duplicate=spawnSync(process.execPath,[runnerFile,s.id],{env:f.env,cwd:os.tmpdir(),encoding:'utf8',timeout:4000});
  assert.equal(duplicate.status,1);
  f.accept();
  await until(()=>JSON.parse(fs.readFileSync(s.statePath)).phase==='routes-pending');
  assert.equal(f.pid('qa-감독'),oldPid);assert.equal(f.pid('qa-작업자'),childPid);
  startIsolatedWatch(f);
  await until(()=>f.result().notification?.delivery==='sent');
  const result=f.result();assert.equal(result.status,'complete');assert.equal(result.notification.recipient,'qa-상위');
  assert.equal(result.notification.pid,s.runner.notification.pid??f.pid('qa-상위'));
  const rows=readLedger(f.home),mails=rows.filter(e=>e.kind==='send').map(e=>({...e,body:readMailBody(e.digest,f.home)}));
  assert.equal(rows.filter(e=>e.kind==='handover'&&e.phase==='transferred').length,1);
  assert.equal(rows.filter(e=>e.kind==='stop'&&e.role==='qa-감독').length,1);
  assert.ok(rows.some(e=>e.kind==='hierarchy-loaded'&&e.pid===f.watch.pid&&e.hash===JSON.parse(fs.readFileSync(s.statePath)).routesHash));
  assert.equal(mails.filter(e=>/^[^\n]* → [^\n]*\n\n인계 전환 완료/.test(e.body??'')).length,1);
  assert.equal(mails.filter(e=>/^[^\n]* → [^\n]*\n\n인계 프로그램 종결/.test(e.body??'')).length,1);
  assert.equal(f.pid('qa-감독'),'');assert.equal(f.pid('qa-작업자'),childPid);assert.ok(f.pid('qa-감독-2'));
  f.run(['handover','finish',s.id,'--timeout','0']);
  assert.equal(readLedger(f.home).filter(e=>e.kind==='send').length,rows.filter(e=>e.kind==='send').length);
  const status=JSON.parse(f.run(['handover','status',s.id]));assert.equal(status.originalHierarchy,undefined);assert.equal(status.runner.resultPath,s.runner.resultPath);
  t.diagnostic(`home=${f.home}; begin=${f.elapsed}ms; parent=${f.parentPid}; runner=${s.runner.pid}; transfer/stop/activation/notification=1/1/1/1`);
 } finally {await f.cleanup();}
});

test('사람 CLI는 상한 뒤 기존 비서 우편 1건을 보관하고 가상 비서 역할을 생성하지 않는다', {skip:!hasTmux,timeout:30000},async t=>{
 const f=backgroundFixture({human:true});
 try {
  for(const role of f.roles)f.run(['start',role,'--cmd','cat']);
  const oldPid=f.pid('qa-감독');f.begin(['--wait-timeout','3']);
  await until(()=>f.result().notification?.delivery==='sent');
  const result=f.result();assert.equal(result.status,'timed-out');assert.equal(result.notification.status,'stored');
  assert.equal(f.pid('qa-감독'),oldPid);
  const rows=readLedger(f.home);
  assert.equal(rows.filter(e=>e.transport==='mailbox'&&e.role==='비서').length,1);
  assert.equal(rows.filter(e=>e.kind==='start'&&e.role==='비서').length,0);
  assert.equal(f.raw(['handover','finish',f.s.id,'--wait-timeout','1']).status,1);
  assert.equal(f.raw([...f.beginArgs,'--timeout','90']).status,1);
  t.diagnostic(`home=${f.home}; timeout=${result.status}; secretary-mail=1; source-preserved=true`);
 } finally {await f.cleanup();}
});

test('CLI 수신자 세대 변경과 명시 notify: 새 PID로 자동 우회 없이 통지 실패 보관', {skip:!hasTmux,timeout:30000},async t=>{
 const f=backgroundFixture();
 try {
  for(const role of f.roles)f.run(['start',role,'--cmd','cat']);
  // 알림 시한 전에 상위 재시작을 끝내야 '세대 변경'을 시험한다. 시한이 3초면 느린 CI에서 stop→start 사이
  // (세션이 없는 순간)에 알림이 가 KADAN_SESSION_MISSING이 났다(2026-09-24 macOS CI, 재시작 사이 4초 지연으로 재현).
  const previous=f.pid('qa-상위');f.begin(['--wait-timeout','10','--notify','qa-상위']);
  f.run(['stop','qa-상위']);f.run(['start','qa-상위','--cmd','cat']);assert.notEqual(f.pid('qa-상위'),previous);
  const deadline=Date.parse(await until(()=>{try{return f.result().deadlineAt;}catch{return null;}}));
  assert.ok(Date.now()<deadline,'상위 재시작이 알림 시한 뒤에 끝났다 — 시험 전제(시한 전 세대 변경)가 깨졌다');
  await until(()=>f.result().notification?.status==='failed',20000);
  const result=f.result();assert.equal(result.notification.pid,previous);assert.equal(result.notification.delivery,'not-sent');
  assert.equal(result.notification.error.code,'KADAN_PID_MISMATCH');
  assert.equal(readLedger(f.home).filter(e=>e.kind==='send'&&e.role==='qa-상위').length,0);
  t.diagnostic(`home=${f.home}; recipient-generation-mismatch=not-sent; fallback=0`);
 } finally {await f.cleanup();}
});

// CLI가 띄우는 runner는 detached라 종료 코드를 볼 수 없다. 예약까지만 하고 runner 파일은 시험의 자식으로 띄운다.
function beginWithOwnRunner(f,waitTimeout) {
 const helper=path.join(f.home,'begin-fixture.mjs');
 fs.writeFileSync(helper,`
import {createHandoverRunner} from ${JSON.stringify(new URL('../src/cli.mjs',import.meta.url).href)};
const runner=createHandoverRunner();
runner.spawnProcess=()=>({pid:process.pid,once(){},unref(){}});
const config=runner.prepare('qa-감독',{waitTimeout:${waitTimeout}});
const state=runner.h.begin('qa-감독',{to:'qa-감독-2',cmd:'cat',cwd:${JSON.stringify(os.tmpdir())},
 hierarchy:${JSON.stringify(f.graph)},context:${JSON.stringify(f.context)},atBoundary:true});
console.log(JSON.stringify(runner.start(state.id,config)));
`);
 const r=spawnSync(process.execPath,[helper],{env:f.env,cwd:os.tmpdir(),encoding:'utf8',timeout:8000});
 assert.equal(r.status,0,r.stderr+r.stdout);f.s=JSON.parse(r.stdout);
 f.runnerChild=spawn(process.execPath,[runnerFile,f.s.id],{env:f.env,cwd:f.home,stdio:'ignore'});
 return new Promise(resolve=>f.runnerChild.once('exit',resolve));
}

for(const [ending,expectedExit] of [['complete',0],['timed-out',1]])
test(`CLI 수신자 창에 사람이 입력 중이면 ${ending} 통지를 우편함에 보관하고 runner는 ${expectedExit}로 끝난다`,
 {skip:!hasTmux,timeout:30000},async t=>{
 const f=backgroundFixture();
 try {
  for(const role of f.roles)f.run(['start',role,'--cmd','cat']);
  const recipientPid=f.pid('qa-상위');
  // 중계(Rottie 탭)가 남기는 사람 입력 표시. 판정은 60초 앞선 값까지 받으므로 느린 CI에서도 보호 시간 안이다.
  const typed=spawnSync('tmux',['-L',f.env.KADAN_SOCKET,'set-option','-t','=kadan-qa-상위:','@kadan_human_input',
   String(Math.floor(Date.now()/1000)+55)],{encoding:'utf8'});
  assert.equal(typed.status,0,typed.stderr);
  const exited=beginWithOwnRunner(f,ending==='complete'?20:3);
  if(ending==='complete'){
   await until(()=>f.result().status==='waiting-accept');f.accept();
   await until(()=>JSON.parse(fs.readFileSync(f.s.statePath)).phase==='routes-pending');
   startIsolatedWatch(f);
  }
  assert.equal(await exited,expectedExit);
  const result=f.result();assert.equal(result.status,ending);
  assert.equal(result.notification.status,'stored');assert.equal(result.notification.delivery,'sent');
  assert.equal(result.notification.pid,recipientPid);
  const rows=readLedger(f.home),stored=rows.filter(e=>e.kind==='send'&&e.role==='qa-상위');
  assert.equal(stored.length,1);assert.equal(stored[0].transport,'mailbox');
  assert.equal(stored[0].mailId,result.notification.mailId);assert.ok(stored[0].mailRule);
  const listed=JSON.parse(f.run(['inbox','list','--role','qa-상위','--unread']));
  assert.deepEqual(listed.map(m=>m.mailId),[result.notification.mailId]);
  assert.match(JSON.parse(f.run(['inbox','read',result.notification.mailId,'--role','qa-상위'])).body,
   /인계 프로그램 종결/);
  // 기존 감시기의 미확인 우편 안내가 이 보관 우편을 그대로 집는다(감시 코드 변경 없음).
  const nudges=[],watch=new MailWatch({record:()=>{},send:(...args)=>nudges.push(args)});
  const read=()=>readLedger(f.home);
  watch.tick({entries:read(),cards:[],works:[],now:Date.now(),readEntries:read,readCards:()=>[],readWorks:()=>[],
   floor:{list:()=>[{session:'kadan-qa-상위',pid:recipientPid,alive:true}]}});
  watch.close();
  assert.equal(nudges.length,1);assert.equal(nudges[0][0],'qa-상위');
  assert.ok(nudges[0][1].includes(result.notification.mailId));
  t.diagnostic(`home=${f.home}; ${ending}=stored; exit=${expectedExit}; watch-nudge=1`);
 } finally {
  await f.cleanup();
 }
});

test('CLI runner 중단은 status에 드러나며 자동 재실행 없이 수동 abort를 유지한다', {skip:!hasTmux,timeout:30000},async t=>{
 const f=backgroundFixture();
 try {
  for(const role of f.roles)f.run(['start',role,'--cmd','cat']);
  const denied=f.raw(f.beginArgs,'qa-감독');assert.equal(denied.status,1);assert.match(denied.stderr,/자기 종료/);
  assert.equal(f.pid('qa-감독-2'),'');
  f.begin(['--wait-timeout','10']);await until(()=>f.result().status==='waiting-accept');
  process.kill(f.s.runner.pid,'SIGTERM');await until(()=>!isAlive(f.s.runner.pid));
  const status=JSON.parse(f.run(['handover','status',f.s.id]));assert.equal(status.runner.status,'interrupted');
  const before=fs.readFileSync(f.s.runner.resultPath);
  const duplicate=spawnSync(process.execPath,[runnerFile,f.s.id],{env:f.env,cwd:os.tmpdir(),encoding:'utf8'});
  assert.equal(duplicate.status,1);assert.deepEqual(fs.readFileSync(f.s.runner.resultPath),before);
  assert.equal(JSON.parse(f.run(['handover','abort',f.s.id])).phase,'aborted');
  assert.ok(f.pid('qa-감독'));assert.ok(f.pid('qa-감독-2'));
  assert.equal(readLedger(f.home).filter(e=>e.kind==='send'&&e.role==='qa-상위').length,0);
  t.diagnostic(`home=${f.home}; interrupted=true; duplicate-send=0; manual-abort=aborted`);
 } finally {await f.cleanup();}
});

test('자동 시작 stdout만 수신자와 응답종료 안내를 담고 status/실패 결과에는 안내를 넣지 않는다', {skip:!hasTmux,timeout:30000},async t=>{
 const f=backgroundFixture();
 try {
  for(const role of f.roles)f.run(['start',role,'--cmd','cat']);
  const recipientPid=f.pid('qa-상위'),s=f.begin(['--wait-timeout','3']);
  assert.deepEqual(s.runner.notification,{status:'not-attempted',recipient:'qa-상위',pid:recipientPid});
  assert.equal(s.nextAction,'별도 프로그램이 후임 인수와 전환을 이어갑니다. 상태를 반복 조회하지 말고 응답을 끝내세요. 완료/문제는 지정 수신자에게 1회 통지됩니다.');
  assert.equal(f.result().notification.recipient,'qa-상위');assert.equal(f.result().notification.pid,recipientPid);
  assert.equal(f.result().nextAction,undefined);
  assert.equal(JSON.parse(f.run(['handover','status',s.id])).nextAction,undefined);
  await until(()=>f.result().notification?.delivery==='sent');
  const status=JSON.parse(f.run(['handover','status',s.id]));
  assert.equal(status.runner.status,'timed-out');assert.equal(status.nextAction,undefined);
  assert.equal(status.runner.nextAction,undefined);assert.equal(f.result().nextAction,undefined);
  t.diagnostic(`home=${f.home}; start-nextAction=1; status/failure-nextAction=0; recipient-pid=${recipientPid}`);
 } finally {await f.cleanup();}
});
