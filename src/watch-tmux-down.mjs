// Why: tmux가 통째로 실패하면 역할 창으로는 아무것도 전할 수 없어, 감독도 사용자도 장애를 모른 채 지나갔다(KDN-TODO-1016).
// 세션 목록 조회와 받는 창 확인이 함께 실패한 시간을 세어, 10분이 되면 사용자에게 장애당 한 번 알리게 한다.
// 이 데이터가 10배면? 원장을 읽지 않는다. 상태는 값 두 개다.
export const TMUX_DOWN_MS = 10 * 60_000;
export const TMUX_DOWN_BASIS = 'tmux-down';
export const TMUX_DOWN_TEXT = 'tmux 조회가 10분째 실패 중입니다 — 감시기가 역할 상태를 읽지 못하고 있습니다. 확인: kadan doctor';

// 받는 창 확인 자체가 실패했다는 보류 사유. 사람 입력·선택 창·기록보기 같은 나머지 사유는 창이 답한 것이라 조회 성공이다.
const WINDOW_UNREAD = new Set(['KADAN_PANE_MODE_UNKNOWN', 'KADAN_CHOICE_SCREEN_UNREADABLE']);
export const windowUnread = held => WINDOW_UNREAD.has(held?.code);

export class TmuxDown {
  constructor() { this.reset(); }
  // 목록이든 창이든 한 번 읽혔다: 장애가 끝났다.
  reset() { this.ms = null; this.told = false; }
  // 둘 다 실패한 순회. 첫 순회는 0에서 시작하고, 맥이 잠든 공백(slept)은 더하지 않는다. 지금 알릴 차례면 true다.
  failed(elapsedMs, slept) {
    this.ms = this.ms === null ? 0 : this.ms + (slept ? 0 : elapsedMs);
    return !this.told && this.ms >= TMUX_DOWN_MS;
  }
}
