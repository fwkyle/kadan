// Why: 대시보드에서 업무를 마감한 사람이 닫지 못한 실행 카드·답 대기를 알 수 있어야 한다(2026-11-26 검수,
// 답 대기는 2026-12-18 검수 915a1ace-3). 저장 뒤 알림의 문구와, 그 알림을 '닫기'까지 남길지를 한 곳에서 정한다.
import type { SaveResult } from "./resource";

type CardClose = { closed: number; failed: { key: string; reason: string }[] };
type ReplyWaitClose = { closed: number; failed: { mailId: string | null; reason: string }[] };

const CLOSE_FAILED = "실행 카드 닫기 실패";
const REPLY_FAILED = "답 대기 닫기 실패";
const LIST_MAX = 10;

// 같은 이유는 한 번만 적는다. 알림 창은 줄바꿈 없이 한 문단이다.
function listed(items: { id: string; reason: string }[], unit: string): string {
  const byReason = new Map<string, string[]>();
  for (const { id, reason } of items.slice(0, LIST_MAX)) byReason.set(reason, [...(byReason.get(reason) ?? []), id]);
  const text = [...byReason].map(([reason, ids]) => `${ids.join(", ")} (${reason})`).join(" / ");
  return `${text}${items.length > LIST_MAX ? ` 외 ${items.length - LIST_MAX}${unit}` : ""}`;
}

export function saveNotice(
  result: SaveResult["result"] & { cardClose?: CardClose; replyWaitClose?: ReplyWaitClose },
): string {
  const cards = result.cardClose?.failed ?? [], replies = result.replyWaitClose?.failed ?? [];
  if (!cards.length && !replies.length) return "저장했습니다.";
  const parts = ["업무는 저장했습니다."];
  if (cards.length) {
    parts.push(`${CLOSE_FAILED} ${cards.length}장: ${listed(cards.map(f => ({ id: f.key, reason: f.reason })), "장")}.`
      + " 이유를 확인한 뒤 카드를 정리하세요.");
  }
  if (replies.length) {
    parts.push(`${REPLY_FAILED} ${replies.length}건: ${listed(replies.map(f => ({ id: f.mailId ?? "-", reason: f.reason })), "건")}.`
      + " 필요하면 받는 쪽이 kadan inbox resolve <우편ID> --reason <이유>로 닫으세요.");
  }
  return parts.join(" ");
}

// 닫기 실패 안내는 시간이 지나도 지우지 않는다. 마감 폼은 저장 뒤 사라져 다시 볼 곳이 없다.
export const keepsNotice = (notice: string) => notice.includes(`${CLOSE_FAILED} `) || notice.includes(`${REPLY_FAILED} `);
