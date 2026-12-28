// 대시보드 저장 뒤 업무 글 상태 맞추기. refreshWorkStatus는 디스코드 응답을 최대 12초 동기로 기다리므로, 대시보드 요청 안에서
// 부르면 화면 전체가 멈춘다. 그래서 이 파일을 자식 프로세스로 띄워 거기서 부르고, 저장 응답은 기다리지 않는다.
// 디스코드 쪽 결과는 자식이 notify-log.jsonl(kind: status)에 남긴다. 자식이 거기까지 못 간 실패만 여기서 한 줄로 알린다.
// 데이터가 10배면? 사람이 저장할 때마다 자식 1개다(원장 크기와 무관). 겹치면 글 상태 잠금에서 차례를 기다린다.
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {refreshWorkStatus, scrubSecrets} from './user-notify.mjs';

const self = fileURLToPath(import.meta.url);
// 알림 한 건의 상한(12초 + 전송 자식 종료 여유 2초)보다 넉넉히 길다. 멈춘 자식을 치우는 장치일 뿐이다.
const TIMEOUT_MS = 30_000;

// 던지지 않고 바로 돌아온다. 자식에게는 홈과 업무 키만 넘긴다(비밀값은 자식이 설정 파일에서 읽는다).
export function refreshWorkStatusInBackground(home, work,
  {env = process.env, file = self, timeout = TIMEOUT_MS, log = console.error} = {}) {
  if (env.KADAN_NOTIFY === 'off') return;
  // 오류 객체의 문구에는 명령줄이 들어 있어 쓰지 않는다.
  const report = (why, detail = '') => {
    const text = scrubSecrets(detail);
    // 빈 홈으로 나누면 글자마다 [홈]이 낀다.
    const reason = (home ? text.split(home).join('[홈]') : text).trim().split('\n').at(-1).slice(0, 200);
    log(`업무 글 상태 갱신 실패(${work}): ${why}${reason ? ` — ${reason}` : ''}`);
  };
  try {
    // detached: 저장 직후 대시보드를 다시 띄워도 마지막 갱신(완료·취소 글 보관)이 같이 끊기지 않는다.
    const child = spawn(process.execPath, [file, home, work],
      {env, timeout, detached: true, stdio: ['ignore', 'ignore', 'pipe']});
    let stderr = '', failed = false;
    child.stderr.setEncoding('utf8').on('data', text => { stderr = (stderr + text).slice(-4000); });
    child.on('error', error => { failed = true;report(`프로세스 오류(${error.code ?? '모름'})`); });
    child.on('close', (code, signal) => {
      if (failed || code === 0) return;
      report(signal ? `시간 초과 또는 중단(${signal})` : `종료 코드 ${code}`, stderr);
    });
  } catch (error) { report(`프로세스 오류(${error.code ?? '모름'})`); }
}

if (process.argv[1] === self) {
  const result = refreshWorkStatus(process.argv[2], process.argv[3]);
  // 설정 오류는 notify-log에 남지 않으므로 부모가 알리게 한다.
  if (result.outcome === 'config-error') {
    process.stderr.write(`${result.reason ?? '설정 오류'}\n`);
    process.exitCode = 1;
  }
}
