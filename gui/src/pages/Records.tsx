import { useState } from "react";
import { useResource } from "../resource";
import { patchLocation } from "../navigation";
import type { Mail, Paged } from "../types";
import {
  CardLink,
  ErrorMessage,
  Freshness,
  JsonValue,
  Loading,
  Pages,
  time,
} from "../ui";
import { MailBody } from "./Detail";

export function MailItem({ mail }: { mail: Mail }) {
  const [open, setOpen] = useState(false);
  return (
    <details data-fresh={`mail:${mail.mailId ?? mail.digest}:${mail.replyStatus ?? ""}:${mail.status ?? ""}`} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        <time>{time(mail.t)}</time> · {mail.by || "모름"} →{" "}
        {mail.role || "모름"}
        <span className="mail-status">{mail.status}</span>
        <span className="preview">{mail.preview}</span>
        {mail.card && <span className="mail-card"><CardLink row={mail.card} /></span>}
      </summary>
      {open && <MailBody mail={mail} />}
      <small>
        {mail.mailId || mail.digest}
        {mail.replyTo && " · 원본 " + mail.replyTo}
        {mail.resolvedReason && " · 닫힌 이유: " + mail.resolvedReason} · 열람해도 읽음 처리는 하지
        않습니다.
      </small>
    </details>
  );
}
function Filters({
  url,
  fields,
  pageKey,
  resetKeys = [],
}: {
  url: URL;
  fields: {
    name: string;
    label: string;
    options?: [string, string][];
    type?: string;
  }[];
  pageKey: string;
  resetKeys?: string[];
}) {
  return (
    <form
      key={url.search}
      className="toolbar"
      onSubmit={(e) => {
        e.preventDefault();
        const form = new FormData(e.currentTarget);
        patchLocation({
          ...Object.fromEntries(resetKeys.map((key) => [key, null])),
          ...Object.fromEntries(
            fields.map((f) => [f.name, String(form.get(f.name) || "")]),
          ),
          [pageKey]: null,
        });
      }}
    >
      {fields.map((f) => (
        <label key={f.name}>
          {f.label}
          {f.options ? (
            <select
              name={f.name}
              defaultValue={url.searchParams.get(f.name) || ""}
            >
              {f.options.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          ) : (
            <input
              name={f.name}
              type={f.type || "text"}
              defaultValue={url.searchParams.get(f.name) || ""}
            />
          )}
        </label>
      ))}
      <button>조회</button>
    </form>
  );
}
export function Mailbox({ url }: { url: URL }) {
  const resource = useResource<
      Paged<Mail> & {
        roles: string[];
        waiting: number;
        unread: number;
        previousGenerationUnread: number;
        nextCursor?: string | null;
        previousCursor?: string | null;
      }
    >("mail?" + url.searchParams),
    data = resource.data;
  // 자료가 오기 전이나 목록에 없는 역할이어도 주소의 역할은 선택지에 둔다. 없으면 선택칸이 '전체'로 풀려 다음 조회에서 조건이 빠진다.
  const roles = [...new Set([...(data?.roles || []), url.searchParams.get("mailRole") || ""])].filter(Boolean);
  return (
    <section>
      <h1>우편함</h1>
      <p>담당자 사이의 질문·답변과 전달 기록입니다. 내가 답할 요청은 <a href="#decisions">내 결정</a>에서 확인하세요.</p>
      <p className="muted">담당자 간 답변 대기 {data?.waiting ?? "모름"}건 · 이전 세대 미확인{" "}
        {data?.previousGenerationUnread ?? "모름"}건(같은 이름을 새 세션이 다시 쓰기 전 우편, 현재 미확인 수에 넣지 않음)
      </p>
      <Filters
        url={url}
        pageKey="mailPage"
        resetKeys={["mailCursor"]}
        fields={[
          {
            name: "mailRole",
            label: "기준 역할",
            options: [
              ["", "전체"],
              ...roles.map((r) => [r, r] as [string, string]),
            ],
          },
          {
            name: "mailView",
            label: "보기",
            options: [
              ["all", "전체"],
              ["received", "받은 편지"],
              ["sent", "보낸 편지"],
              ["to-reply", "내가 답할 질문"],
              ["waiting", "답변 대기"],
            ],
          },
          {
            name: "mailReply",
            label: "답변",
            options: [
              ["", "전체"],
              ["waiting", "답변 대기"],
              ["answered", "답변 완료"],
              ["cancelled", "질문 취소"],
              ["resolved", "답 없이 닫힘"],
            ],
          },
          { name: "mailCard", label: "카드 주소" },
          { name: "mailQ", label: "내용 검색" },
          {
            name: "mailUnread",
            label: "읽음 상태",
            options: [
              ["", "전체"],
              ["1", "읽음 기록 없음"],
              ["previous", "이전 세대 미확인"],
            ],
          },
          {
            name: "hideWatch",
            label: "감시 우편",
            options: [
              ["", "표시"],
              ["1", "숨김"],
            ],
          },
        ]}
      />
      <ErrorMessage error={resource.error} />
      <Freshness collectedAt={data?.collectedAt} {...resource} />
      {!data ? (
        <Loading />
      ) : (
        <>
          <div className="mail-list">
            {data.items.map((m, i) => (
              <MailItem key={m.mailId || m.digest || i} mail={m} />
            ))}
          </div>
          {!data.items.length && (
            <p className="empty">조건에 맞는 편지가 없습니다.</p>
          )}
          <Pages
            {...data}
            onPage={(page) => patchLocation({
              mailPage: String(page),
              mailCursor: page === 1 ? null : page === data.page + 1
                ? data.nextCursor ?? null : page === data.page - 1 ? data.previousCursor ?? null : null,
            })}
          />
        </>
      )}
    </section>
  );
}
type Event = {
  at: string;
  kind: string;
  label: string;
  summary: string;
  by: string;
  target: string;
  card: string | null;
  original: { text: string; omitted: number };
};
export function Ledger({ url }: { url: URL }) {
  const resource = useResource<Paged<Event> & {
    nextCursor?: string | null;
    previousCursor?: string | null;
  }>("ledger?" + url.searchParams),
    data = resource.data;
  // 새 기록은 맨 위에 끼어들어 화면 순번을 민다. 가장 오래된 기록부터 센 순번은 그대로라 펼친 줄이 유지된다.
  const fromOldest = data ? data.total - (data.page - 1) * (data.pageSize ?? 50) : 0;
  return (
    <section>
      <h1>활동 기록</h1>
      <p>누가 언제 지시·답변·상태 변경을 남겼는지 확인합니다.</p>
      <Filters
        url={url}
        pageKey="logPage"
        resetKeys={["logCursor"]}
        fields={[
          {
            name: "ledgerDomain",
            label: "분류",
            options: [
              ["all", "전체"],
              ["tasks", "작업원장"],
              ["mail", "우편원장"],
              ["system", "시스템원장"],
            ],
          },
          {
            name: "ledgerKind",
            label: "사건 종류",
            options: [
              ["", "전체"],
              ["incident", "사고만"],
            ],
          },
          { name: "ledgerCard", label: "카드 주소" },
          { name: "ledgerRole", label: "역할" },
          { name: "ledgerDate", label: "날짜", type: "date" },
          {
            name: "ledgerRoutine",
            label: "반복 감시",
            options: [
              ["", "숨김"],
              ["1", "표시"],
            ],
          },
        ]}
      />
      <ErrorMessage error={resource.error} />
      <Freshness collectedAt={data?.collectedAt} {...resource} />
      {!data ? (
        <Loading />
      ) : (
        <>
          {data.items.map((event, i) => (
            <details key={[event.at, event.kind, event.target, fromOldest - i].join("|")}>
              <summary>
                {time(event.at)} · {event.label} · {event.by} → {event.target}
                <span className="preview">{event.summary}</span>
              </summary>
              {event.card && (
                <CardLink row={{ key: event.card, title: event.card }} />
              )}
              <pre>{event.original.text}</pre>
            </details>
          ))}
          <Pages
            {...data}
            onPage={(page) => patchLocation({
              logPage: String(page),
              logCursor: page === 1 ? null :
                page > data.page ? data.nextCursor ?? null : data.previousCursor ?? null,
            })}
          />
        </>
      )}
    </section>
  );
}
type Run = {
  stateLabel: string;
  key?: string;
  title?: string;
  role?: string;
  state?: string;
  result?: string;
  at?: string;
  sentAt?: string;
};
export function Runs({ url }: { url: URL }) {
  const resource = useResource<Paged<Run> & { all: number; states: {value: string; label: string; count: number}[] }>("runs?" + url.searchParams),
    data = resource.data;
  return (
    <section>
      <h1>실행 이력</h1>
      <p>실행별 완료·실패 기록과 완료가 확인되지 않은 실행을 찾습니다.</p>
      {data && <Filters
        url={url}
        pageKey="runPage"
        resetKeys={["page"]}
        fields={[
          { name: "runState", label: "상태", options: [
            ["", `전체 ${data.all}`],
            ...data.states.map(({value,label,count}) => [value, `${label} ${count}`] as [string,string]),
          ] },
          { name: "q", label: "검색" },
        ]}
      />}
      <ErrorMessage error={resource.error} />
      <Freshness collectedAt={data?.collectedAt} {...resource} />
      {!data ? (
        <Loading />
      ) : (
        <>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>시각</th>
                  <th>실행</th>
                  <th>역할</th>
                  <th>결과</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((r, i) => (
                  <tr key={i}>
                    <td>{time(r.at || r.sentAt)}</td>
                    <td>
                      {r.key ? (
                        <CardLink
                          row={{ key: r.key, title: r.title || r.key }}
                        />
                      ) : (
                        "카드 미연결"
                      )}
                    </td>
                    <td>{r.role}</td>
                    <td><span className={"run-state run-" + r.state}>{r.stateLabel}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pages
            {...data}
            onPage={(page) => patchLocation({ runPage: String(page), page: null })}
          />
        </>
      )}
    </section>
  );
}
