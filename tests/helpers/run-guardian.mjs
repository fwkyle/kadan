// 실행기(tests/run.mjs)가 정리할 틈 없이 죽었을 때(SIGKILL 등) 대신 정리한다. 실행마다 하나 뜨고 실행기와 함께 끝난다.
// 이유: SIGKILL이면 exit 처리기가 돌지 않아 시험 파일·tmux 서버·실행 폴더가 며칠씩 남았다(2026-12-24, 자식 43개).
// 실행기가 죽은 것은 PID가 아니라 stdin 파이프가 닫힌 것으로 안다(번호 재사용과 무관하다).
// 대상은 넘겨받은 실행 폴더와 이 실행의 표지뿐이다. 실행기가 스스로 정리했으면 폴더가 없으므로 아무것도 하지 않는다.
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {sweepRun} from './run-sweep.mjs';

const RUN_TMP = /^(\/private)?\/tmp\/kadan-run-[A-Za-z0-9]{6}$/;
const self = fileURLToPath(import.meta.url);

// sh가 뒤로 띄우고 바로 끝난다: 새 세션이고 부모가 실행기가 아니므로, 실행기의 그룹이나 자손을 통째로 끄는 도구에도 남는다.
// 출력은 물려받지 않는다(실행기를 기다리는 쪽이 함께 멈추지 않게). 환경도 PATH만 준다(이 실행의 표지를 갖지 않는다).
export function startGuardian(runTmp, marker) {
  const child = spawn('/bin/sh', ['-c', '"$0" "$@" <&3 3<&- &', process.execPath, self, runTmp, marker],
    {cwd: '/', env: {PATH: process.env.PATH}, stdio: ['ignore', 'ignore', 'ignore', 'pipe'], detached: true});
  child.on('error', error => console.error(`실행기 뒷정리 도우미를 띄우지 못함: ${error.message}`));
  child.stdio[3]?.on('error', () => {});
  child.stdio[3]?.unref();
  child.unref();
}

function takeOver(runTmp, marker) {
  if (!RUN_TMP.test(runTmp ?? '') || !fs.existsSync(runTmp)) return;
  // 첫 번째로 시험 파일까지 끄고, 그 사이 새로 뜬 서버·자식을 두 번째로 끈다.
  sweepRun(runTmp, {marker});
  sweepRun(runTmp, {marker});
  fs.rmSync(runTmp, {recursive: true, force: true, maxRetries: 3, retryDelay: 1000}); // 재시도 값의 이유는 isolated-home.mjs
}

if (process.argv[1] === self) {
  const [runTmp, marker] = process.argv.slice(2);
  process.stdin.on('error', () => {});
  process.stdin.once('close', () => { takeOver(runTmp, marker); process.exit(0); });
  process.stdin.resume();
}
