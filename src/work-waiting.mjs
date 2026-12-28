// 업무가 기다리는 것(--waiting): 오늘 패널이 열린 업무 줄에 그대로 보이는 한 칸이다. 업무당 하나.
// 감독이 적는 kind는 아래 넷뿐이다. user-answer·user-turn은 조회 때 결정·차례 기록에서 계산하므로 적을 수 없다.
// 쓸 때(work-store)와 읽을 때(dashboard-today)가 같은 규칙을 쓴다.
export const WAITING_KINDS = ['merge', 'deploy', 'verify', 'external'];
export const WAITING_LABEL_MAX = 120;
export const WAITING_FORMAT =
  `형식: --waiting <${WAITING_KINDS.join('|')}>:<한 줄 ${WAITING_LABEL_MAX}자까지>. 지우기: --waiting none`;

const bad = reason => ({ok: false, reason});

// 한 줄이 아닌 값: 줄바꿈(CR·LF)과 U+2028·U+2029(줄·문단 구분). trim이 지우기 전의 원래 값에서 본다.
export const hasLineBreak = value => /[\r\n\u2028\u2029]/.test(value);

// 명령줄 값을 {kind, label}로. 처음 나오는 ':' 앞이 kind, 뒤가 글이다(글 안의 ':'는 그대로 둔다).
// 줄바꿈은 고쳐 쓰지 않고 거절한다: 한 줄이 아닌 값이 조용히 바뀌어 저장되지 않게 한다.
export function parseWaiting(value) {
  if (typeof value !== 'string') return bad('--waiting은 값이 필요합니다');
  // 줄 끝 글자는 trim이 지우기 전에 본다: 앞뒤 줄바꿈과 U+2028·U+2029(줄·문단 구분)도 한 줄이 아니다.
  if (hasLineBreak(value)) return bad('한 줄이어야 합니다(줄바꿈 불가)');
  const colon = value.indexOf(':');
  if (colon < 0) return bad('--waiting은 kind:글 꼴이어야 합니다');
  const kind = value.slice(0, colon).trim();
  if (!WAITING_KINDS.includes(kind)) {
    const hint = ['user-answer', 'user-turn'].includes(kind) ? '(이 kind는 조회 때 계산하므로 적을 수 없습니다)' : '';
    return bad(`쓸 수 있는 kind는 ${WAITING_KINDS.join('·')}뿐입니다${hint}`);
  }
  const label = value.slice(colon + 1).trim();
  if (!label) return bad('기다리는 것을 한 줄로 적어야 합니다');
  if ([...label].length > WAITING_LABEL_MAX) return bad(`${WAITING_LABEL_MAX}자를 넘을 수 없습니다`);
  return {ok: true, kind, label};
}

// 저장된 업무에서 적은 값을 읽는다. 열린 업무가 아니거나 칸이 없거나 모양이 맞지 않으면 null이다(옛 기록·손으로 고친 기록은 오류 없이 빈 칸).
export function writtenWaiting(work) {
  const w = work?.waiting;
  if (work?.status !== 'open' || !w || typeof w !== 'object') return null;
  if (!WAITING_KINDS.includes(w.kind) || typeof w.label !== 'string' || !w.label.trim()) return null;
  if (typeof w.since !== 'string' || !Number.isFinite(Date.parse(w.since))) return null;
  return {kind: w.kind, label: w.label, since: new Date(w.since).toISOString()};
}
