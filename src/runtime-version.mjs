// 서비스가 시작한 코드와 나중에 바뀐 체크아웃을 구분한다. 요청마다 Git을 읽지 않는다.
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {RUNNER_SLOTS_LEVEL} from './runner-slots.mjs';
export function captureRuntimeVersion(root=fileURLToPath(new URL('..',import.meta.url))) {
 const startedAt=new Date(Date.now()-process.uptime()*1000).toISOString();
 const run=args=>spawnSync('git',['-C',root,...args],{encoding:'utf8',timeout:1000});
 const head=run(['rev-parse','--show-toplevel','HEAD']);
 let commit=null,dirty=null;
 if(head.status===0){
  const [top,sha]=head.stdout.trim().split('\n');
  // 배포 패키지의 상위에 있는 다른 저장소를 이 코드의 버전으로 표시하지 않는다.
  if(top&&fs.realpathSync(top)===fs.realpathSync(root)&&/^[a-f0-9]{40,64}$/.test(sha||'')){
   const status=run(['status','--porcelain','--untracked-files=normal','--','src','package.json']);
   if(status.status===0){commit=sha;dirty=Boolean(status.stdout.trim());}
  }
 }
 // runnerSlots: 이 코드가 실행 모델 설정의 machine 칸을 어디까지 다루는가(숫자 단계, runner-slots.mjs). 감시기 주기 기록과
 // 대시보드 요약 응답이 이 묶음을 통째로 싣는다 — 이주 명령이 떠 있는 프로세스의 단계를 여기서 읽는다.
 return Object.freeze({commit,dirty,startedAt,runnerSlots:RUNNER_SLOTS_LEVEL});
}
