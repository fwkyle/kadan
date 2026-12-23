// 화면의 완료 마커 한 줄을 읽는 공통 규칙. 여러 곳에 따로 두면 서로 달라진다(2026-09-27 [kyle]: 6곳 중 일부만 고쳐져 재출력 요청이 반복됐다).
// codex는 '• ', claude는 '⏺ '(리눅스는 '● ')를 응답 첫 줄 앞에 붙인다. 입력 되풀이는 '›'·'❯'로 시작해 여기 걸리지 않는다.
// 응답 머리표는 정규식 글자 묶음([...]) 안에 넣어 쓴다. Claude 전용 줄에는 codex 머리표(•)를 받지 않는다.
// agy는 도구 줄에 `●`를 쓴다(`● Ran (명령)`). 그래서 `●` 하나로 판정하지 않고 늘 뒤의 문구까지 함께 맞춘다.
export const CLAUDE_RESPONSE_HEADS = '⏺●';
export const RESPONSE_HEADS = `•${CLAUDE_RESPONSE_HEADS}`;
// 머리표는 줄 맨 앞에서만 받는다: 들여쓴 `  ● KADAN:DONE …`은 agy 도구 출력(다른 화면을 읽어 찍은 글)이다. 머리표 없는 줄은 들여써도 된다.
export const DONE_LINE = new RegExp(`^(?:[${RESPONSE_HEADS}]\\s+|\\s*)KADAN:DONE\\s+(\\S+)\\s+(ok|failed)\\s*$`, 'u');

export function doneMarkerOf(line) {
  const match = String(line ?? '').match(DONE_LINE);
  return match ? {taskId: match[1], result: match[2]} : null;
}

export function findDoneMarkers(text) {
  const found = [];
  for (const line of text.split("\n")) {
    const marker = doneMarkerOf(line);
    if (marker) found.push(marker);
  }
  return found;
}

export function diffDoneMarkers(baselineMarkers, currentMarkers, keyOf = JSON.stringify) {
  const counts = new Map();
  for (const marker of baselineMarkers) {
    const key = keyOf(marker);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const fresh = [];
  for (const marker of currentMarkers) {
    const key = keyOf(marker);
    const count = counts.get(key) || 0;
    if (count > 0) counts.set(key, count - 1);
    else fresh.push(marker);
  }
  return fresh;
}
