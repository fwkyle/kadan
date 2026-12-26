// 별도 프로세스 대시보드(wall-server-child.mjs)와, 무거운 요청 하나가 도는 동안의 가벼운 조회 지연 재기.
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';

const script = fileURLToPath(new URL('./wall-server-child.mjs', import.meta.url));
export async function startWall(home, env = process.env) {
  const child = spawn(process.execPath, [script, home], {env, stdio: ['ignore', 'pipe', 'inherit']});
  const port = await new Promise((resolve, reject) => {
    child.stdout.once('data', data => resolve(Number(String(data).match(/PORT (\d+)/)[1])));
    child.once('exit', code => reject(new Error(`대시보드 자식 종료(${code})`)));
  });
  return {child, port, base: `http://127.0.0.1:${port}`};
}
// work()가 끝날 때까지 가벼운 조회를 이어 보낸다. 돌려주는 값: 무거운 요청에 걸린 시간과, 그동안 가장 오래 걸린 조회(ms).
export async function probeDuring(base, work) {
  const light = async () => {
    const at = performance.now();
    const response = await fetch(`${base}/api/dashboard/session`);await response.text();
    return performance.now() - at;
  };
  for (let i = 0; i < 5; i++) await light(); // 연결·첫 실행 비용은 빼고 잰다
  let done = false;
  const started = performance.now();
  const heavy = work().finally(() => { done = true; }).then(value => ({value, ms: performance.now() - started}));
  const waits = [];
  while (!done) {waits.push(await light());await sleep(2);}
  return {...await heavy, longest: Math.max(...waits), probes: waits.length};
}
