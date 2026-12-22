// AI 프로세스가 응답하는 동안 감시sh의 이벤트 루프를 비워 둔다.
import {spawn} from 'node:child_process';
import {StringDecoder} from 'node:string_decoder';
import {fileURLToPath} from 'node:url';

export function runJudgeProcess(command, settings) {
  return new Promise(resolve => {
    const child=spawn(process.execPath,
      [fileURLToPath(new URL('./watch-call-process.mjs',import.meta.url)),command,String(settings.timeout),...(settings.maxBytes?[String(settings.maxBytes)]:[])],
      {env:settings.env,stdio:['pipe','pipe','pipe','ipc'],...(settings.cwd?{cwd:settings.cwd}:{})});
    let stdout='',stderr='',error=null,stopping=false;
    const stop=kind=>{
      if(stopping)return;
      stopping=true;
      if(child.connected)child.send({kind},err=>{if(err)child.kill('SIGTERM');});
      else child.kill('SIGTERM');
    };
    const cancel=()=>stop('cancelled');
    const poll=setInterval(()=>{
      try {if(settings.reportComplete())stop('reported');}
      catch { /* 조회 실패는 종료 시 원장을 대조해 판정한다. */ }
    },200);
    // maxBytes(설명 AI 경로만)를 넘기면 더 모으지 않는다. 자식이 상한을 보고 스스로 묶음을 끝낸다.
    let kept=0;
    // 한글 한 글자가 두 조각에 나뉘어 와도 깨지지 않게 이어서 푼다. 상한(kept)은 그대로 바이트로 센다.
    const outText=new StringDecoder('utf8'),errText=new StringDecoder('utf8');
    const keep=(data,add)=>{if(settings.maxBytes&&kept>=settings.maxBytes+65536)return;kept+=data.length;add(data);};
    child.stdout.on('data',data=>keep(data,d=>{stdout+=outText.write(d);}));
    child.stderr.on('data',data=>keep(data,d=>{stderr+=errText.write(d);}));
    child.on('error',err=>{error=err;});
    child.stdin.on('error',()=>{});
    child.on('close',(status,signal)=>{
      clearInterval(poll);
      settings.signal?.removeEventListener('abort',cancel);
      resolve({status,signal,stdout:stdout+outText.end(),stderr:stderr+errText.end(),error});
    });
    settings.signal?.addEventListener('abort',cancel,{once:true});
    child.stdin.end(settings.input);
    if(settings.signal?.aborted)cancel();
  });
}
