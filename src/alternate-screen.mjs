// Why: 풀스크린(alternate screen)으로 뜬 세션은 DONE 마커·마지막 줄 보존이 약하다. 세션을 새로 띄우는 네 길(kadan start·
// 다시 띄우기·다시 열기·비서 복원)이 같은 방법으로 읽어 start 기록에 alternateOn(0/1)을 남기고, 1이면 경고한다.
// 비용: tmux 한 칸 읽기 반복이라 원장·관계표가 10배여도 같다. 기다림은 세션을 실제로 띄운 때에만 약 KADAN_ALT_CHECK_MS다.
// tmux가 답하지 않으면 거기에 마지막 조회(0.5초)와 창을 연 뒤의 조회(최대 1초)까지 더 걸리고 끝난다.
import {tmux, tmuxFloor} from './floor-tmux.mjs';

// spawnSync의 timeout은 정수만 받는다. 소수나 너무 큰 수를 그대로 넘기면 던져서 세션만 남고 start 기록이 빠진다.
const MAX_TIMEOUT = 2_147_483_647;
const wholeMs = value => Math.min(Math.max(1, Math.ceil(value)), MAX_TIMEOUT);
// 기다리는 한도. 기본 2000. 0·음수·숫자가 아닌 값·무한이면 확인하지 않는다(0).
function checkMs() {
  const raw = Number(process.env.KADAN_ALT_CHECK_MS ?? 2000);
  return Number.isFinite(raw) && raw > 0 ? wholeMs(raw) : 0;
}
// 조회 한 번의 제한 시간(ms). 부르는 쪽이 복원 잠금을 쥐고 있어 tmux가 답하지 않아도 끝나야 한다.
// 창을 열기 전은 남은 기다림이되 LAST_READ보다 짧게 자르지 않는다: 한도 끝의 조회가 잘리면 0을 못 읽음으로 적는다.
const LAST_READ = 500, AFTER_WINDOW = 1000;
// tmux #{alternate_on}을 한 번 읽는다. "1"·"0"·""(못 읽음·제한 시간 넘김) 중 하나.
function readOnce(session, timeout) {
  const result = tmux(['display-message', '-p', '-t', `=${session}:`, '#{alternate_on}'], undefined,
    {timeout: wholeMs(timeout)});
  return result.status === 0 ? result.stdout.trim() : '';
}
// 1이 보이면 바로 끝낸다. 읽지 못하면 null — 시작을 막지 않는다.
function waitRead(session, wait, read) {
  const until = Date.now() + wait;
  for (;;) {
    const value = read(session, Math.max(LAST_READ, until - Date.now()));
    if (value === '1') return 1;
    if (Date.now() >= until) return value === '0' ? 0 : null;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
}

// 세션을 만든 뒤, 창을 열기 전에 부른다. 창(로티 탭)을 연 뒤에 기다리면 그동안 새 역할이 원장·관계표에 없어 세션바에
// 늦게 붙는다(2026-12-11 세션바 지연). 실제 tmux 바닥일 때만 읽는다: 이름만 tmux인 모의 바닥에서는 tmux를 부르지 않는다.
// 돌려준 함수는 창을 연 뒤, start 기록 직전에 한 번 부른다. 창(탭)이 붙은 뒤에야 풀스크린으로 바꾸는 실행기가 있어
// 창을 실제로 열었으면 기다림 없이 한 번 더 읽는다(2026-12-11 검수 d2789567-1). 반환: {alternateOn} 또는 {}(확인 안 함·못 읽음).
export function checkAlternateScreen({floor, session, read = readOnce, warn = console.error}) {
  const wait = checkMs();
  if (floor !== tmuxFloor || !(wait > 0)) return () => ({});
  let alternateOn = waitRead(session, wait, read);
  return windowMethod => {
    const opened = Boolean(windowMethod) && !['manual', 'hidden'].includes(windowMethod);
    if (opened && alternateOn !== 1 && read(session, Math.min(wait, AFTER_WINDOW)) === '1') alternateOn = 1;
    if (alternateOn === 1) {
      warn(`경고: ${session}이 풀스크린(alternate screen)으로 떴다 — 스크롤백·출력 기록이 약하다. 실행 명령의 화면 옵션을 확인하라.`);
    }
    return alternateOn === null ? {} : {alternateOn};
  };
}
