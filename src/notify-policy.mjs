// 디코에 '새 글'을 올릴지 정하는 게시 단계 정책. 원장·대시보드·경보 목록은 건드리지 않고, 디코 호출만 막는다.
// 새 글로 가는 것은 둘뿐이다: (a) kyle만 정할 결정, (b) kyle이 조치하지 않으면 풀리지 않는 장애(최상위까지 올라간 경보·되살리기 멈춤).
// 그 밖의 소식(우편·인계·조용한 되살리기·겹알림)은 새 글을 만들지 않고, 업무 글이 있으면 상태 메시지 하나만 고쳐 쓴다.
// 정하지 못한 종류는 '안 보냄'이 기본이다 — 새 알림 종류가 생겨도 kyle의 디코가 먼저 시끄러워지지 않는다.
// 표(전수)는 docs/user-notify.md "새 글 정책".

// 결정 요청·해결 고치기(decision-request|answer|cancel)는 항상 (a)다.
const DECISION = /^decision-(request|answer|cancel)$/;
// 되살리기(revive)에서 kyle 조치가 필요한 멈춤. 키는 revive.mjs가 붙인다. 조용한 '다시 띄움'(ring false, 키 없음)은 소식이라 뺀다.
// held: 띄우기 직전 가드가 무인 복원을 보류한 대상(로그인 확인이 안 된 agy 비서). kyle이 확인하고 kadan up을 쳐야 풀린다.
const REVIVE_STOP = /^revive-(corrupt|stuck|capped|held)(:|$)/;
// 알림밀림(alertKind) 중 새 글을 만들지 않는 사유(holdCode). 사람이 그 창에서 입력 중이라 밀린 것이고,
// 5번 밀리면 입력 보호를 건너뛰어(슈퍼감독 창은 마지막 입력 뒤 30초만 기다려) 스스로 풀린다. 그 밖의 사유(신뢰 승인 화면·herdr 준비 안 됨·스크롤·상태 모름)와
// 사유를 모르는 밀림은 사람 조치가 필요할 수 있어 새 글로 유지한다(PR #192 검수 F1).
// KADAN_PANE_IN_MODE도 새 글이다: 강제 차례의 cancel이 복사 모드는 풀지만 시계 모드 등은 못 풀고, 정책은 강제 전후를 구분하지 못한다.
// 모르면 보낸다(PR #192 재검수 F2).
const SELF_RESOLVING_HOLDS = new Set([
  'KADAN_HUMAN_ACTIVE', 'KADAN_HUMAN_ACTIVITY_UNKNOWN', 'KADAN_PANE_INPUT_PENDING', 'KADAN_PANE_INPUT_UNKNOWN',
]);
// 알림밀림 경보가 새 글 대상인지. 감시기가 사유 변화를 새 경보로 볼지 정할 때도 같은 판단을 쓴다.
export const holdPosts = alert => postPolicy({kind: 'alert', alertKind: '알림밀림', holdCode: alert?.holdCode}).post;

// kyle에게 새 경보 알림이 나가도 비서 우편함 사본을 만들지 않는 경보 종류(alertKind). 기계 수치(프로세스·자원·기기 메모리)는
// 비서가 kyle에게 설명할 거리가 아니라 kyle이 바로 보는 것이다. 알림 자체는 그대로 나간다.
export const NO_SECRETARY_COPY_KINDS = new Set(['프로세스', '자원', '기기메모리']);
// 놀고 있음은 최상위 감독(관계표 상위가 비서·@user)일 때만 사본이 없다. 호출하는 쪽이 opts.topSupervisor로 알린다.
// 상위가 없어 kyle까지 올라온 일반 감독의 놀고 있음은 지금처럼 사본을 남긴다.
export const NO_SECRETARY_COPY_TOP_KIND = '놀고 있음';

// notifyUser를 부르는 모든 종류(kind). 새 종류를 쓰면 여기와 docs/user-notify.md 표에 올려야 한다(tests/notify-policy.test.mjs가 소스와 대조한다).
export const KNOWN_KINDS = ['alert', 'alert-update', 'alert-resolved', 'decision-request', 'decision-answer', 'decision-cancel', 'decision-proceed', 'revive', 'mail', 'handover', 'autopilot-summary'];

// 반환 {post:true} 또는 {post:false, reason}. opts: notifyUser의 opts(kind, key, alertKind, holdCode).
export function postPolicy(opts = {}) {
  const kind = opts.kind ?? null;
  if (kind && DECISION.test(kind)) return {post: true};
  // 경보 해결 표시는 올렸던 글을 고치는 일이다. 고칠 글(hasPost)이 없으면 새 글을 만들지 않는다.
  // 열린 경보 글의 내용 고치기(alert-update: 같은 사고의 등급·기준이 바뀜)도 같다. 새 글을 만들지 않는다.
  if (kind === 'alert-resolved' || kind === 'alert-update') return opts.hasPost === true ? {post: true} : {post: false, reason: '고칠 경보 글 없음'};
  if (kind === 'alert') {
    // 프로세스·메모리 경보에서 보조 기준(python·node 개수)만 넘은 AMBER는 대시보드에만 둔다. 같은 사고가 RED(합계·큰 프로세스)가 되면 그때 새 글이 간다.
    if (opts.alertKind === '프로세스' && opts.level === 'AMBER') return {post: false, reason: '프로세스 개수 기준만 넘음(AMBER)은 대시보드에만'};
    // 겹알림은 감독에게 간 같은 경보의 사본이다(최상위로 올라간 경보가 아니다). alertKind는 알림밀림처럼 스스로 풀리는 종류를 가린다.
    if (opts.overlap === true) return {post: false, reason: '감독에게 간 경보의 겹알림'};
    if (opts.alertKind === '알림밀림' && SELF_RESOLVING_HOLDS.has(opts.holdCode)) return {post: false, reason: `알림밀림(${opts.holdCode})은 5번 뒤 스스로 풀리는 입력 보호`};
    return {post: true};
  }
  // 완전자율이 추천대로 진행한 알림은 kyle이 자리를 비운 동안 일어난 일을 알려 주는 글이라 새 글로 올린다(멘션 없이 조용히: 결정 답·취소와 같은 수준).
  if (kind === 'decision-proceed') return {post: true};
  // Autopilot 요약은 꺼질 때 한 번에 한 통뿐이고 kyle이 나중에 읽으려고 만든 글이다. 새 글로 올린다(멘션은 없다).
  if (kind === 'autopilot-summary') return {post: true};
  if (kind === 'revive') return REVIVE_STOP.test(opts.key ?? '') ? {post: true} : {post: false, reason: '되살리기 소식(조치 필요 없음)'};
  return {post: false, reason: kind ? `${kind}는 새 글 대상이 아님` : '종류 없음(기본 안 보냄)'};
}
