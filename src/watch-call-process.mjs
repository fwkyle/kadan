// 감시AI 한 호출의 프로세스 구획만 종료한다. 다른 역할/감시 프로세스에는 신호를 보내지 않는다.
import {spawn} from 'node:child_process';
const [command,limit,outputLimit]=process.argv.slice(2);
const timeout=Number(limit);
// 출력 바이트 상한(설명 AI 경로만 준다). 없으면 감시 AI처럼 제한 없음.
const maxBytes=Number(outputLimit)||0;
if(!command||!Number.isFinite(timeout)||timeout<=0)process.exit(2);
const child=spawn(command,{shell:true,detached:true,stdio:['pipe','pipe','pipe']});
let exitCode=null,closing=false,hardStop,unwritable=false;
// 부모에게 출력을 다 넘기지 못했으면 성공(0)으로 알리지 않는다. 0이 아닌 코드는 그대로다.
const finish=code=>process.exit(code||(unwritable?1:0));
const signalGroup=signal=>{if(child.pid)try{process.kill(-child.pid,signal)}catch{}};
const stop=(reason='cancelled')=>{
 if(closing)return;closing=true;
 exitCode=reason==='reported'?0:reason==='timeout'?124:reason==='toobig'?125:reason==='unwritable'?1:143;
 if(reason==='timeout')process.stderr.write('KADAN_JUDGE_TIMEOUT=1\n');
 if(reason==='slept')process.stderr.write('KADAN_JUDGE_SLEPT=1\n');
 if(reason==='cancelled')process.stderr.write('KADAN_JUDGE_CANCELLED=1\n');
 if(reason==='toobig')process.stderr.write('KADAN_JUDGE_OUTPUT_LIMIT=1\n');
 signalGroup('SIGTERM');
 hardStop=setTimeout(()=>{signalGroup('SIGKILL');finish(exitCode);},1000);
};
// 도는 중에 부모가 읽기를 닫으면 더 넘길 곳이 없으므로 안쪽 명령도 함께 끝낸다.
for(const stream of [process.stdout,process.stderr])stream.on('error',()=>{unwritable=true;stop('unwritable');});
// 시간 초과는 깨어 있던 시간으로 잰다. 맥북을 덮어 잠든 동안 멈췄다 깨면 확인 간격이 크게 벌어진다 — 그때는 연결이 이미 끊겼고
// 호출 기록의 만료 시각도 지났으므로 붙잡지 않고 'slept'로 끝낸다(2026-10-07: 잠든 18분을 포함해 시간 초과로 알림).
const SLEEP_GAP_MS=Number(process.env.KADAN_JUDGE_SLEEP_GAP_MS)||30_000,tick=Math.min(1000,Math.max(10,timeout/10));
let awake=0,last=Date.now();
const timer=setInterval(()=>{
 const now=Date.now(),gap=now-last;last=now;
 if(gap>SLEEP_GAP_MS)return stop('slept');
 awake+=gap;if(awake>=timeout)stop('timeout');
},tick);
process.on('SIGTERM',()=>stop());process.on('SIGINT',()=>stop());
process.on('disconnect',()=>stop());
process.on('message',message=>{if(['reported','cancelled'].includes(message?.kind))stop(message.kind);});
process.stdin.pipe(child.stdin);child.stdin.on('error',()=>{});
// 상한이 없으면(감시 AI) 예전처럼 그대로 이어 붙인다. 상한이 있으면(설명 AI) 세면서 넘기고, 넘는 순간 묶음을 끝내고 그 뒤 출력은 흘리지 않는다.
if(!maxBytes){child.stdout.pipe(process.stdout);child.stderr.pipe(process.stderr);}
else{
 let seen=0;
 const forward=target=>chunk=>{
  if(closing)return;
  if((seen+=chunk.length)>maxBytes){stop('toobig');return;}
  target.write(chunk);
 };
 child.stdout.on('data',forward(process.stdout));child.stderr.on('data',forward(process.stderr));
}
child.on('error',()=>{clearInterval(timer);clearTimeout(hardStop);process.exit(1)});
// 부모가 읽지 않을 때 밀린 출력을 기다리는 상한. 부모(감시·대시보드)가 수집으로 몇 초 멈췄다 읽는 것은 기다려 준다.
const FLUSH_WAIT_MS=5000;
child.on('close',code=>{
 clearInterval(timer);clearTimeout(hardStop);
 closing=true; // 이미 끝난 호출이다. 아래에서 기다리는 동안 온 중단 요청이 종료 코드를 바꾸지 않게 한다.
 // 부모가 먼저 종료돼도 남아 있는 같은 호출의 자식에게 종료 신호를 보낸다.
 signalGroup('SIGKILL');
 // 밀린 출력을 부모에게 다 넘긴 뒤 끝난다. 바로 끝내면 부모가 늦게 읽을 때 뒷부분이 잘린다.
 const status=exitCode??code??1;
 let waiting=2;
 // 앞선 쓰기가 실패하면 이 콜백이 오류 이벤트보다 먼저 오류를 받는다.
 const flushed=error=>{if(error)unwritable=true;if(--waiting===0)finish(status);};
 for(const stream of [process.stdout,process.stderr])stream.write('',flushed);
 setTimeout(()=>{unwritable=true;finish(status);},FLUSH_WAIT_MS);
});
