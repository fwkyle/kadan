import { useContext, useEffect, useId, useState } from "react";
import { save, useResource } from "./resource";
import type { Row } from "./types";
import { AppContext, time } from "./ui";
import { KIND_LABEL, recipientGone, STATE_LABEL, type Base, type Unit } from "./strategy-map";
import type { LiveSession } from "./status-band";

// 전략 맵 옆 칸의 '슈퍼감독에게 묻기'(2026-10-07 [kyle]). 받는 사람은 서버가 관계표로 정하고(슈퍼감독, 사슬이 없으면 비서),
// 화면은 서버가 현황 응답(askTo)으로 준 값을 그대로 보여 주기만 한다(to — 다시 계산하지 않는다. 모르면 null). 답은 사람 우편함으로 오고 OS 알림이 뜬다. 편지는 유닛과 묶이지 않으므로
// "이 받는 사람에게 보낸 내 질문"을 상태와 함께 보여 준다.
// 받는 사람의 세션이 없다고 확인되면 보내기를 막는다(2026-11-26 [kyle]): 꺼진 역할의 우편함에 쌓이기만 하고 답이 오지 않는다.
// 기준은 고른 유닛이 아니라 실제 받는 사람이다. 세션 상태를 모르면 막지 않는다. 서버(/ask)도 같은 경우 거절한다.
type MailItem = { mailId: string; t: string; role: string; currentRecipient?: string; preview?: string; replyStatus: string };
const REPLY: Record<string, string> = { waiting: "답 기다리는 중", answered: "답 도착", cancelled: "질문 취소", resolved: "답 없이 닫힘" };

// 고른 역할이 지금 지도에 없을 때의 표시. 옆 칸의 한 줄과 질문에 붙는 상태 자리에 같이 쓴다.
export const GONE_LABEL = "지도에서 빠짐";

// gone이면 unit은 마지막으로 본 모습이다. 옛 상태를 지금 상태처럼 보내지 않는다.
export function unitContext(unit: Unit, gone = false) {
  const cards = unit.rows.slice(0, 8).map((row: Row) =>
    `- ${row.key}${row.title ? ` (${row.title})` : ""}${row.healthLabel ? ` · ${row.healthLabel}` : ""}${row.signalAt ? ` · 마지막 신호 ${time(row.signalAt)}` : ""}`);
  return [
    `유닛: ${unit.role} · ${KIND_LABEL[unit.kind]} · ${gone ? GONE_LABEL : STATE_LABEL[unit.state]} · 직속 상위 ${unit.parent ?? "없음"} · 모델 ${unit.model ?? "모름"} · 경보 ${unit.alerts}건`,
    ...(cards.length ? ["진행 카드:", ...cards] : ["진행 카드 없음"]),
  ].join("\n");
}

// 원격 보기(읽기 전용)에서는 질문 보내기를 그리지 않는다.
type AskProps = { unit: Unit; base: Base; gone: boolean; to: string | null; live: LiveSession[] | null };
export default function AskSuper(props: AskProps) {
  return useContext(AppContext).readOnly ? null : <AskSuperInner {...props} />;
}
function AskSuperInner({ unit, base, gone: unitGone, to, live }: AskProps) {
  const { token, notice, draft } = useContext(AppContext), id = useId();
  const [text, setText] = useState(""),
    [withContext, setWithContext] = useState(true),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  // 쓰던 질문이 있으면 다른 메뉴로 옮길 때 이탈 확인을 받는다(ActionForm과 같은 방식).
  const dirty = Boolean(text.trim());
  useEffect(() => {
    draft(id, dirty || busy);
    return () => draft(id, false);
  }, [draft, id, dirty, busy]);
  const gone = recipientGone(to, live);
  const mail = useResource<{ items: MailItem[] }>("mail?mailRole=" + encodeURIComponent("사람") + "&mailView=sent");
  const asked = (mail.data?.items ?? []).filter((m) => (m.currentRecipient || m.role) === to && m.replyStatus !== "not-requested").slice(0, 3);
  return (
    <section className="sm-ask" aria-label="슈퍼감독에게 묻기">
      <h3>{to === "비서" ? "비서에게 묻기" : "슈퍼감독에게 묻기"}</h3>
      <p className="sm-ask-to">받는 사람: <b>{to ?? "모름"}</b>{to === "비서" && !base.super ? " (이 유닛은 슈퍼감독 사슬 밖이라 비서에게 갑니다)" : ""}{gone && <> · <span role="status">꺼져 있음 — 받을 세션 없음</span></>}</p>
      <form onSubmit={async (e) => {
        e.preventDefault();
        if (!text.trim() || busy || gone) return;
        setBusy(true);
        setError("");
        try {
          const result = await save("/ask", { unit: unit.role, text: text.trim(), context: withContext ? unitContext(unit, unitGone) : "" }, token);
          notice(`${result.result.to ?? to ?? "받는 사람"}에게 질문을 보냈습니다. 답이 오면 알림이 뜨고 우편함에서 볼 수 있습니다.`);
          setText("");
        } catch (err) {
          setError((err as Error).message);
        } finally {
          setBusy(false);
        }
      }}>
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={3} maxLength={4000} disabled={gone}
          placeholder={`예: ${unit.state === "dead" ? "이 창이 왜 꺼졌어? 카드는 어떻게 할 거야?" : "지금 뭐 하는 중이야? 막힌 거 있어?"}`} />
        <label className="sm-ask-ctx"><input type="checkbox" checked={withContext} onChange={(e) => setWithContext(e.target.checked)} />이 유닛 정보 같이 보내기(역할·상태·카드·경보)</label>
        <button type="submit" disabled={busy || gone || !token || !text.trim()}>{busy ? "보내는 중…" : "보내기"}</button>
        {error && <small className="sm-ask-error">{error}</small>}
      </form>
      {asked.length > 0 && <ul className="sm-ask-list">
        {asked.map((m) => <li key={m.mailId}>
          <span className={"sm-ask-status sm-ask-" + m.replyStatus}>{REPLY[m.replyStatus] ?? m.replyStatus}</span>
          <span>{(m.preview || "").replace(/^\[대시보드 질문 · [^\]]*\]\s*/, "").slice(0, 60)}</span>
          <small>{time(m.t)}</small>
        </li>)}
      </ul>}
      <a href={"/?mailRole=" + encodeURIComponent("사람") + "&mailView=received#mailbox"}>받은 답 보기(우편함)</a>
    </section>
  );
}
