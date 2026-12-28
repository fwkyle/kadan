// 대시보드에서 결정에 답한 뒤의 사용자 알림(디스코드 원래 글 고치기). 알림은 디스코드 응답을 최대 약 14초 동기로 기다리므로, 대시보드
// 요청 안에서 부르면 서버 전체가 멈춘다(12-26 F09). 업무 글 갱신(work-status-refresh.mjs)처럼 이 파일을 자식 프로세스로 띄워 거기서 보낸다.
// 디스코드 쪽 결과는 자식이 notify-log.jsonl(kind: decision-answer)에 남긴다. 자식이 거기까지 못 간 실패만 여기서 한 줄로 알린다.
// 데이터가 10배면? 사람이 답할 때마다 자식 1개다(원장 크기와 무관). 자식은 결정 이력을 한 번 읽는다.
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {DecisionStore} from './decisions.mjs';
import {scrubSecrets} from './user-notify.mjs';

const self = fileURLToPath(import.meta.url);
// 알림 한 건의 상한(디스코드 14초 + 맥 알림 3초)보다 넉넉히 길다. 멈춘 자식을 치우는 장치일 뿐이다.
const TIMEOUT_MS = 30_000;

// 던지지 않고 바로 돌아온다. 자식에게는 홈과 결정 ID만 넘긴다(답·비밀값은 자식이 저장소와 설정 파일에서 읽는다).
export function announceAnswerInBackground(home, decision,
  {env = process.env, file = self, timeout = TIMEOUT_MS, log = console.error} = {}) {
  if (env.KADAN_NOTIFY === 'off' || decision.chat === true) return; // DecisionStore.announce와 같은 조건
  // 오류 객체의 문구에는 명령줄이 들어 있어 쓰지 않는다.
  const report = (why, detail = '') => {
    const reason = scrubSecrets(detail).split(home).join('[홈]').trim().split('\n').at(-1).slice(0, 200);
    log(`결정 답 알림 실패(${decision.id.slice(0, 8)}): ${why}${reason ? ` — ${reason}` : ''}`);
  };
  try {
    // detached: 답한 직후 대시보드를 다시 띄워도 알림이 같이 끊기지 않는다.
    const child = spawn(process.execPath, [file, home, decision.id],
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
  let reason = null;
  try {
    const store = new DecisionStore(process.argv[2]), send = store.userNotify;
    // announce는 알림 오류를 삼키고 null을 돌려준다. 여기서는 부모가 알리게 사유를 들고 온다.
    store.userNotify = (...args) => { try { return send(...args); } catch (error) { reason = error.message;throw error; } };
    const result = store.announce('answer', store.get(process.argv[3]));
    // 디스코드 결과는 notify-log에 이미 있다. 맥 알림까지 실패하면 그 기록이 없으므로 알린다.
    reason ??= result ? result.error : '알림 결과 없음';
  } catch (error) { reason = error.message; }
  if (reason) {
    process.stderr.write(`${reason}\n`);
    process.exitCode = 1;
  }
}
