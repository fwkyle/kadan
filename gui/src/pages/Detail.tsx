import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { usePaneScroll } from "../scroll";
import { useResource } from "../resource";
import type { DetailData, HistoryEntry, Mail } from "../types";
import {
  ActionForm,
  AppContext,
  CardLink,
  DocumentContent,
  ErrorMessage,
  Facts,
  Freshness,
  Health,
  Loading,
  time,
} from "../ui";
import { navigate, patchLocation, workFlowUrl } from "../navigation";
import { ReviewFlow } from "../ReviewFlow";
import { isParallel, screenReason, screenText } from "../screen-text";

export function MailBody({ mail }: { mail: Mail }) {
  const resource = useResource<{ body: string | null; error?: string }>(
    "mail-body?id=" + encodeURIComponent(mail.mailId || mail.digest || ""),
    { pollMs: 0, staleMs: 60_000 },
  );
  return (
    <>
      <ErrorMessage error={resource.error || resource.data?.error || null} />
      {resource.data ? (
        <pre>{resource.data.body || "본문 없음"}</pre>
      ) : (
        <Loading />
      )}
    </>
  );
}
// 변경 이력 줄의 key. 새 기록은 위에 쌓이고, 다시 발령하면 가운데 '지시 전달' 줄이 빠지기도 해 전체 순번은 밀린다.
// 그래서 기록 내용으로 가르고, 시각·종류·기록자가 같은 줄끼리만 오래된 것부터 센다.
function historyKeys(history: HistoryEntry[]) {
  const seen = new Map<string, number>();
  return [...history].reverse().map((h) => {
    const id = [h.at, h.kind || h.action, h.by].join("|"), nth = (seen.get(id) ?? 0) + 1;
    seen.set(id, nth);
    return id + "|" + nth;
  }).reverse();
}
// 서버가 만든 칸만 화면 이름으로 바꾼다. 나머지(목표·완료 조건·진척·원본 제목 등)는 사람이 적은 원문이다.
function screenFacts({ facts, row }: DetailData): DetailData["facts"] {
  return facts.map(([label, value]) => {
    if (!value) return [screenText(label), value];
    if (label === "실행 종료" || label === "실행 상태") return [screenText(label), screenText(value)];
    return [label, label === "다음 행동" ? screenReason(value, isParallel(row)) : value];
  });
}
export default function Detail({ card, url, onDraft }: {
  card: string;
  url: URL;
  // '기록 남기기' 양식마다 쓰던 글이 있는지 알린다.
  onDraft: (form: string, dirty: boolean) => void;
}) {
  const { readOnly } = useContext(AppContext);
  const params = url.searchParams,
    tab = params.get("tab");
  const scroll = usePaneScroll("detail:" + card),
    panel = useRef<HTMLElement | null>(null);
  const resource = useResource<DetailData>(
    "detail?card=" + encodeURIComponent(card),
  );
  const [query, setQuery] = useState("");
  const documentView = params.get("detailView") === "document",
    expanded = params.get("expanded") === "1";
  const updateView = useCallback((key: string, value: string | null) => {
    const next = new URL(location.href);
    if (value === null) next.searchParams.delete(key);
    else next.searchParams.set(key, value);
    // 같은 카드와 작성 폼을 유지하는 보기 변경은 이탈이 아니다.
    navigate(next, true, true);
  }, []);
  const close = useCallback(() => patchLocation({
    detail: "0", expanded: null, card: null,
    ...(new URL(location.href).searchParams.get("layout") === "split" ? {layout: "table"} : {}),
  }, "dashboard"), []);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.repeat) return;
      if (event.target instanceof Element && event.target.closest('select,[role="combobox"],dialog[open]')) return;
      event.preventDefault();
      if (expanded) updateView("expanded", null);
      else close();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [expanded, close, updateView]);
  const data = resource.data;
  const rowKeys = historyKeys(data?.history ?? []);
  useEffect(() => {
    if (!data || !tab) return;
    const target = panel.current?.querySelector<HTMLDetailsElement>(
      `details[data-section="${tab.replace(/[^a-z-]/g, "")}"]`,
    );
    if (target) target.open = true;
  }, [data?.key, tab]);
  return (
    <aside
      ref={(element) => {
        panel.current = element;
        scroll.ref(element);
      }}
      onScroll={scroll.onScroll}
      className={"detail-panel" + (expanded ? " expanded" : "")}
      aria-label="카드 상세"
      onClick={(event) => {
        const button = (event.target as Element).closest("[data-read-tab]");
        const section = button?.getAttribute("data-read-tab");
        if (section) {
          const target = event.currentTarget.querySelector<HTMLDetailsElement>(
            `details[data-section="${section}"]`,
          );
          if (target) {
            target.open = true;
            target.scrollIntoView({ block: "nearest" });
          }
        }
      }}
    >
      <div className="detail-actions">
        <button onClick={close}>
          목록으로
        </button>
        <button onClick={() => updateView("expanded", expanded ? null : "1")}>
          {expanded ? "나란히 보기" : "상세 확대"}
        </button>
        <button
          aria-pressed={documentView}
          onClick={() => updateView("detailView", documentView ? "table" : "document")}
        >
          {documentView ? "표형으로 보기" : "문서형으로 보기"}
        </button>
      </div>
      <ErrorMessage
        error={resource.error}
        retry={() => void resource.refresh(true)}
      />
      {data?.decisionWarning && <p className="decision-skip" role="status">{data.decisionWarning}</p>}
      {!data ? (
        <Loading />
      ) : (
        <article className={documentView ? "document-view" : ""}>
          <div className="eyebrow">
            {data.kind === "work" ? "워크" : "카드"} ·{" "}
            {data.row.board || data.row.repo} · 버전 {data.revision}
          </div>
          <h2>{data.title}</h2>
          <Health row={data.row} />{data.row.difficulty === "hard" && <> <span className="kb-mark">어려움</span></>}
          <p>{screenReason(data.row.healthReason)}</p>
          <Freshness collectedAt={data.collectedAt} {...resource} footer={false} />
          {data.reviewFlow && <ReviewFlow key={data.reviewFlow.id} flow={data.reviewFlow} selected={data.key} />}
          {data.kind === "execution" && data.row.workType !== "coordination" && !data.reviewFlow && <p className="muted">티키타카 연결 전 · 다른 구현·검수 카드와의 연결이 없어 전체 왕복 횟수는 알 수 없습니다.</p>}
          {data.reviewFlows && data.reviewFlows.length > 0 && <details>
            <summary>작업별 티키타카 · {data.reviewFlows.length}묶음</summary>
            {data.reviewFlows.map(flow => <ReviewFlow key={flow.id} flow={flow} compact />)}
          </details>}
          <nav className="inline-nav">
            {(data.kind === "work" || data.row.parentWorkKey) && <a
              href={workFlowUrl(data.kind === "work" ? data.key : data.row.parentWorkKey!)}
            >
              {data.kind === "work" ? "진행 이력" : "연결된 워크의 진행 이력"}
            </a>}
            <a href={"/?mailCard=" + encodeURIComponent(data.key) + "#mailbox"}>
              이 카드의 우편 {data.mailTotal}건
            </a>
            <a
              href={
                "/?ledgerCard=" +
                encodeURIComponent(data.key) +
                "&ledgerRoutine=1#ledger"
              }
            >
              이 카드의 활동 기록
            </a>
          </nav>
          <Facts
            items={[
              ["현재 차례", data.row.turnLabel],
              ["다음 행동", screenReason(data.row.next, isParallel(data.row))],
              [
                "최근 실행 신호",
                `${data.row.signalLabel || "없음"} · ${time(data.row.signalAt)}`,
              ],
            ]}
          />
          {data.summaryHtml && <DocumentContent html={data.summaryHtml} />}
          <details open={documentView} data-section="work">
            <summary>작업 내용·완료 조건</summary>
            {data.instructions ? (
              <>
                <label>
                  작업 지시 검색
                  <input
                    type="search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                </label>
                <DocumentContent html={data.instructions.prefixHtml} />
                {data.instructions.sections
                  .filter((s) =>
                    (s.title + s.content)
                      .toLowerCase()
                      .includes(query.toLowerCase()),
                  )
                  .map((s, i) => (
                    <details key={s.title + i} open={documentView || undefined}>
                      <summary>{s.label}</summary>
                      <DocumentContent html={s.html} />
                    </details>
                  ))}
                <details>
                  <summary>지시문 원문</summary>
                  <pre>{data.instructions.body}</pre>
                </details>
              </>
            ) : (
              <Facts items={screenFacts(data)} />
            )}
          </details>
          {!readOnly && <details>
            <summary>기록 남기기</summary>
            {data.forms.map((form) => (
              <details key={form.action}>
                <summary>{form.title}</summary>
                <ActionForm
                  spec={form}
                  entityKey={data.key}
                  revision={data.revision}
                  onDirtyChange={(dirty) => onDraft(form.action, dirty)}
                />
              </details>
            ))}
          </details>}
          {data.report && (
            <details data-section="evidence">
              <summary>결과·검수</summary>
              <h3>작업자 보고</h3>
              <p>
                {data.report.state === "reported"
                  ? `${data.report.by} · ${time(data.report.at)}`
                  : data.report.state === "unknown"
                    ? "보고 확인 불가"
                    : "현재 발령 이후의 보고 없음"}
              </p>
              {data.report.state === "reported" && (
                <DocumentContent html={data.report.html} />
              )}
              <h3>역할별 실행 결과</h3>
              {data.runs?.map((r, i) => (
                <p key={i}>
                  {r.role} · {r.state} · {time(r.at)}
                </p>
              ))}
              <p className="muted">
                실행 완료는 검수 통과나 배포 완료를 뜻하지 않습니다.
              </p>
            </details>
          )}
          {data.executions && (
            <details>
              <summary>워크 안의 카드 {data.executions.length}장</summary>
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>라운드</th>
                      <th>단계</th>
                      <th>카드</th>
                      <th>상태</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.executions.map((execution, i) => (
                      <tr key={execution.key + i}>
                        <td>{execution.round}</td>
                        <td>{execution.phase}</td>
                        <td>
                          <CardLink
                            row={{
                              key: execution.key,
                              title: execution.row?.title || execution.key,
                            }}
                          />
                        </td>
                        <td>
                          {execution.row ? (
                            <Health row={execution.row} />
                          ) : (
                            "상태 모름"
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          )}
          <details>
            <summary>인박스 · 최근 {data.mail.length}통</summary>
            {data.mail.map((mail, i) => (
              <DetailMail key={mail.mailId || mail.digest || i} mail={mail} />
            ))}
            <a href={"/?mailCard=" + encodeURIComponent(data.key) + "#mailbox"}>
              연결된 편지 모두 보기
            </a>
          </details>
          <details data-section="history">
            <summary>기술 정보·변경 이력</summary>
            <Facts items={screenFacts(data)} />
            {data.related && !data.reviewFlow && (
              <details>
                <summary>티키타카 연결 기록</summary>
                {data.related.map((c) => (
                  <p key={c.key}>
                    <CardLink row={c} /> · {c.rallyRound}라운드 · {c.rallyStep}{" "}
                    · {c.displayState}
                  </p>
                ))}
              </details>
            )}
            {data.history.map((h, i) => (
              <details key={rowKeys[i]}>
                <summary>
                  {time(h.at)} · {h.kind || h.action || "기록"} ·{" "}
                  {h.by || "모름"}
                </summary>
                {h.transition && <p>{h.transition}</p>}
                {h.turn && <p>{h.turn}</p>}
                <pre>
                  {[h.note, h.progress, h.nextAction, h.result]
                    .filter(Boolean)
                    .join("\n")}
                </pre>
              </details>
            ))}
          </details>
        </article>
      )}
    </aside>
  );
}
function DetailMail({ mail }: { mail: Mail }) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        {time(mail.t)} · {mail.by} → {mail.role}
        <span className="mail-status">{mail.status}</span>
        <span className="muted">{mail.preview}</span>
        {mail.card && <span className="mail-card"><CardLink row={mail.card} /></span>}
      </summary>
      {open && <MailBody mail={mail} />}
    </details>
  );
}
