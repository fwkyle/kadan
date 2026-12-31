import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useResource } from "../resource";
import { cardUrl, navigate, patchLocation } from "../navigation";
import type { Row, Paged, Stamp, Summary } from "../types";
import {
  CardLink,
  ErrorMessage,
  Freshness,
  Health,
  Loading,
  Pages,
  time,
  Pulse,
} from "../ui";
import RelationMap from "./RelationMap";
import WorktimeSummary from "./WorktimeSummary";
import { durationLabel, workTitle } from "../worktime";
import { usePaneScroll } from "../scroll";
import { shortenTurn } from "../stopped";
import { roundLine } from "../round-line";
import { isParallel, screenReason, screenText } from "../screen-text";
import { collectionHint, collectionSwitchPatch, columnLabel, filterResetPatch, showDoneButOpen } from "../workspace-labels";
const Detail = lazy(() => import("./Detail"));
// 상태 필터 이름. 서버 status-labels.mjs의 exactStatusLabel과 같게 둔다(2026-10-05 [kyle]).
// 결과 대기는 요약에서 작업중이지만, 필터에서는 칸 두 개가 같은 글자로 보이지 않게 '작업중 · 기다림'으로 적는다.
const stateLabels: Record<string, string> = {
  running: "작업중",
  waiting: "작업중 · 기다림",
  unconfirmed: "발령됨",
  orphaned: "세션 확인 필요",
  failed: "실패",
  hold: "일시정지",
  draft: "초안",
  ready: "설계완료",
  assigned: "작업대기",
  done: "완료",
  cancelled: "취소",
  superseded: "대체",
  archived: "보류",
};
type WorkspaceData = Stamp &
  Omit<Paged<Row>, "items"> & {
    rows: Row[];
    facets: Record<string, string[]>;
    presets: Record<string, number>;
    hierarchy: Record<string, string> | null;
    workRows?: Row[];
    doneButOpen: { key: string; title: string; revision: number }[];
  };
type Column = {
  key: string;
  label: string;
  render: (row: Row) => React.ReactNode;
};
const baseColumns: Column[] = [
  {
    key: "title",
    label: "카드 · 목적",
    render: (row) => (
      <>
        <CardLink row={row} />{row.difficulty === "hard" && <> <span className="kb-mark">어려움</span></>}
        <small title={row.purpose || row.summary}>{row.id || row.key}</small>
        {row.roundNow && <small>{roundLine(row.roundNow)}</small>}
      </>
    ),
  },
  {
    key: "healthLabel",
    label: "실행 흐름",
    render: (row) => <Health row={row} />,
  },
  {
    key: "signalAt",
    label: "최근 실행 신호",
    render: (row) => <span title={row.signalLabel}><Pulse at={row.signalAt} />{time(row.signalAt)}</span>,
  },
  { key: "flowLabel", label: "티키타카", render: (row) => <span title={row.flowTitle}>{row.reviewLabel || screenText(row.flowLabel)}{row.reviewLabel && <small>{screenText(row.flowLabel)}</small>}</span> },
  {
    key: "turnLabel",
    label: "현재 차례",
    render: (row) => {
      const short = shortenTurn(row.turnLabel);
      return (
        <span
          title={
            short.rest
              ? [row.turnLabel, screenReason(row.turnReason, isParallel(row))].filter(Boolean).join("\n")
              : screenReason(row.turnReason, isParallel(row))
          }
        >
          {short.text}
        </span>
      );
    },
  },
  {
    key: "model",
    label: "모델(강도)",
    render: (row) => (
      <span className="cell-stack" title={row.modelTitle}>
        {row.model || (row.modelState === "unknown" ? "모름" : "—")}
        {row.effort && <small>강도 {row.effort}</small>}
      </span>
    ),
  },
  {
    key: "workMs",
    label: "작업 시간",
    render: (row) => (
      <span className="cell-stack" title={workTitle(row)}>
        {durationLabel(row.workMs)}
        {row.workMs != null && row.workBasis === "assigned" && <small>배정 기준</small>}
        {row.workMs != null && row.reworks ? <small>재작업 {row.reworks}회</small> : null}
      </span>
    ),
  },
];
type ColumnPrefs = {
  order: string[];
  hidden: string[];
  widths: Record<string, number>;
};
function readColumns(): ColumnPrefs {
  try {
    const value = JSON.parse(
      localStorage.getItem("kadan.react.columns") || "null",
    );
    if (
      Array.isArray(value?.order) &&
      Array.isArray(value.hidden) &&
      value.widths &&
      typeof value.widths === "object"
    )
      return value;
  } catch {}
  return { order: [], hidden: [], widths: {} };
}

export default function Workspace({ url }: { url: URL }) {
  const summary = useResource<Summary>("summary");
  const params = url.searchParams,
    collection =
      params.get("collection") ||
      (params.get("card")?.startsWith("work:") ? "work" : "executions"),
    layout = params.get("layout") || "table";
  const request = new URLSearchParams(params);
  request.set("collection", collection);
  for (const k of [
    "card",
    "detail",
    "tab",
    "detailView",
    "expanded",
    "fresh",
    "decisionSort",
  ])
    request.delete(k);
  const tableScroll = usePaneScroll("workspace:" + request.toString());
  const resource = useResource<WorkspaceData>(
      "workspace?" + request.toString(),
    ),
    data = resource.data;
  const [query, setQuery] = useState(params.get("q") || ""),
    [filtersOpen, setFiltersOpen] = useState(false),
    [columns, setColumns] = useState(readColumns),
    [splitWidth, setSplitWidth] = useState(45);
  const resizing = useRef<{ key: string; x: number; width: number } | null>(
    null,
  );
  useEffect(() => {
    const timer = setTimeout(() => {
      try {
        localStorage.setItem("kadan.react.columns", JSON.stringify(columns));
      } catch {}
    }, 200);
    return () => clearTimeout(timer);
  }, [columns]);
  useEffect(() => {
    setQuery(params.get("q") || "");
  }, [params.get("q")]);
  useEffect(() => {
    if (query === (params.get("q") || "")) return;
    const timer = setTimeout(
      () => patchLocation({ q: query, page: null }, undefined, true),
      180,
    );
    return () => clearTimeout(timer);
  }, [query, params.get("q")]);
  const patch = (values: Record<string, string | null>) =>
    patchLocation({ bucket: null, ...values, page: null });
  // 목록·상세 보기에서 저절로 열린 카드. 목록에 있는 동안은 갱신으로 첫 줄이 바뀌어도 그대로 둔다.
  // 쓰던 글이 있으면 목록에서 사라져도 그대로 둔다. 조건을 바꾼 이동은 이미 버리기를 확인받았으므로 여기서 빼 둔다.
  const listKey = request.toString(),
    autoOpened = useRef({ key: "", listKey: "" }),
    drafts = useRef(new Set<string>());
  const onDraft = useCallback((form: string, dirty: boolean) => {
    if (dirty) drafts.current.add(form);
    else drafts.current.delete(form);
  }, []);
  const selected = params.get("card") || "",
    opened = Boolean(selected) && params.get("detail") !== "0",
    auto = layout === "split" && !selected,
    { key: autoKey, listKey: autoList } = autoOpened.current,
    keepsAuto = Boolean(autoKey) &&
      ((drafts.current.size > 0 && autoList === listKey) || data?.rows.some((row) => row.key === autoKey)),
    detailKey = opened || (layout === "split" && selected)
      ? selected
      : auto && data
        ? keepsAuto ? autoKey : data.rows[0]?.key || ""
        : "";
  useEffect(() => {
    // 자료를 읽는 중에는 기억을 지우지 않는다.
    if (!auto) autoOpened.current = { key: "", listKey: "" };
    else if (data) autoOpened.current = { key: detailKey, listKey };
  }, [auto, data, detailKey, listKey]);
  const available =
    collection === "work"
      ? baseColumns.filter((c) => c.key !== "workMs").map((c) =>
          c.key === "signalAt"
            ? {
                key: "stateLabel",
                label: "워크 상태",
                render: (r: Row) => screenText(r.stateLabel),
              }
            : { ...c, label: columnLabel(c.key, c.label, collection) },
        )
      : baseColumns;
  const ordered = [...available].sort(
    (a, b) =>
      (columns.order.indexOf(a.key) < 0 ? 99 : columns.order.indexOf(a.key)) -
      (columns.order.indexOf(b.key) < 0 ? 99 : columns.order.indexOf(b.key)),
  );
  const visible = ordered.filter(
    (c) => (c.key === "title" || !columns.hidden.includes(c.key)) && (c.key !== "model" || data?.rows.some(row => row.model || row.modelState === "unknown")) &&
      (c.key !== "workMs" || data?.rows.some(row => row.workMs != null)),
  );
  const width = (key: string) =>
    Math.max(
      120,
      Math.min(
        900,
        Number(columns.widths[key]) || ({title:290,healthLabel:145,signalAt:135,flowLabel:170,turnLabel:140,model:110,workMs:110,stateLabel:105}[key] ?? 140),
      ),
    );
  const move = (key: string, to: number) => {
    const keys = ordered.map((c) => c.key),
      from = keys.indexOf(key);
    if (from < 0) return;
    keys.splice(from, 1);
    keys.splice(Math.max(0, Math.min(keys.length, to)), 0, key);
    setColumns({ ...columns, order: keys });
  };
  const sort = (key: string) =>
    patch({
      sort: key,
      dir:
        params.get("sort") === key && params.get("dir") === "asc"
          ? "desc"
          : "asc",
    });
  return (
    <section className="workspace" data-detail-open={Boolean(detailKey)} data-filters-open={filtersOpen}>
      <div className="page-heading">
        <div>
          <h1>{collection === "work" ? "워크" : "카드"}</h1>
          <p>{collection === "work" ? "맡긴 일의 목표·진행 상황·다음 행동을 확인합니다." : "AI 담당에게 맡긴 카드를 한 장씩 확인합니다. 워크 미연결은 상위 워크가 없는 카드입니다."}</p>
        </div>
        <a href={collection === "work" ? "#work-create" : "#card-create"} className="button">
          {collection === "work" ? "새 워크" : "카드 추가"}
        </a>
      </div>
      <div className="segmented" aria-label="작업 종류">
        {[
          ["executions", "카드"],
          ["work", "워크"],
        ].map(([key, label]) => (
          <button
            key={key}
            aria-pressed={key === "work" ? collection === "work" : collection !== "work"}
            onClick={() =>
              patch(collectionSwitchPatch(key))
            }
          >
            {label} <span className="count">{summary.data?.counts[key === "executions" ? "executions" : "work"] ?? "?"}</span>
          </button>
        ))}
        <small className="segmented-hint">{collectionHint(summary.data?.counts)}</small>
      </div>
      <div className="toolbar">
        {collection !== "work" && <label data-filter="connection">
          워크 연결
          <select value={collection} onChange={(e) => patch({collection: e.target.value, card: null, detail: "0"})}>
            <option value="executions">모든 카드</option>
            <option value="unlinked">워크 미연결 ({summary.data?.counts.unlinked ?? "?"})</option>
          </select>
        </label>}
        <button className="mobile-filter-toggle" aria-expanded={filtersOpen} onClick={() => setFiltersOpen(!filtersOpen)}>
          {filtersOpen ? "필터·보기 접기" : "필터·보기"}{["board", "repo", "health", "rally"].some(key => params.get(key)) && " · 필터 적용 중"}
        </button>
        <label className="search">
          검색
          <input
            type="search"
            placeholder="제목·담당·다음 행동"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        {[
          ["board", "판", "board"],
          ["repo", "저장소", "repo"],
          ["health", "실행 흐름", "healthLabel"],
          ["rally", "묶음", "flowTitle"],
        ].map(([key, label, facet]) => (
          <label key={key} data-filter={key}>
            {columnLabel(facet, label, collection)}
            <select
              value={params.get(key) || ""}
              onChange={(e) => patch({ [key]: e.target.value })}
            >
              <option value="">전체</option>
              {key === "health" && <option value="stuck">지금 막힌 것</option>}
              {data?.facets[facet]?.map((value) => (
                <option key={value} value={value}>{key === "health" ? screenText(value) : value}</option>
              ))}
            </select>
          </label>
        ))}
        <button
          onClick={() =>
            patch(filterResetPatch())
          }
        >
          초기화
        </button>
          <details className="state-filter">
            <summary>상태 선택</summary>
            {Object.entries(stateLabels).map(([value, label]) => {
              const selectedStates =
                params.get("state") === "all"
                  ? Object.keys(stateLabels)
                  : (
                      params.get("state") ||
                      "running,waiting,unconfirmed,orphaned,failed,hold,draft,ready,assigned"
                    ).split(",");
              return (
                <label className="check" key={value}>
                  <input
                    type="checkbox"
                    checked={selectedStates.includes(value)}
                    onChange={(e) =>
                      patch({
                        state:
                          (e.target.checked
                            ? [...selectedStates, value]
                            : selectedStates.filter((x) => x !== value)
                          ).join(",") || "none",
                      })
                    }
                  />
                  {label}
                </label>
              );
            })}
          </details>
        <div className="segmented dw-layout" aria-label="보기">
          {[
            ["table", "표 보기"],
            ["split", "목록·상세"],
            ["wall", "카드 월"],
            ["map", "관계도"],
          ].map(([value, label]) => (
            <button
              key={value}
              aria-pressed={layout === value}
              onClick={() => patch({ layout: value })}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className="workspace-tools">
        <div className="segmented" aria-label="상태">
          {[
            ["", "미완료"],
            ["running,waiting", "작업중"],
            ["draft,ready,archived", "진행 전"],
            ["assigned,unconfirmed,orphaned,failed", "확인 필요"],
            ["done", "완료"],
            ["all", "전체"],
          ].map(([state, label]) => (
            <button
              key={state}
              aria-pressed={(params.get("state") || "") === state}
              onClick={() => patch({ state })}
            >
              {label} <span className="count">{data?.presets[state] ?? "?"}</span>
            </button>
          ))}

        </div>

      </div>
      <ErrorMessage
        error={resource.error}
        retry={() => void resource.refresh(true)}
      />
      <Freshness collectedAt={data?.collectedAt} {...resource} />
      {collection !== "work" && <WorktimeSummary />}
      {!data ? (
        <Loading />
      ) : (
        <>
          <div
            className="workspace-panes"
            style={
              detailKey
                ? {
                    gridTemplateColumns: `minmax(250px, ${splitWidth}fr) minmax(320px, ${100 - splitWidth}fr)`,
                  }
                : undefined
            }
            data-detail-open={Boolean(detailKey)}
          >
            <div className="workspace-list">
              {(layout === "table" || layout === "split") && (
                <>
                  <div className="column-tools">
                    <details>
                      <summary>표 열</summary>
                      {ordered.map((c, i) => (
                        <div key={c.key} className="column-choice">
                          <label className="check">
                            <input
                              type="checkbox"
                              checked={visible.includes(c)}
                              disabled={c.key === "title"}
                              onChange={(e) =>
                                setColumns({
                                  ...columns,
                                  hidden: e.target.checked
                                    ? columns.hidden.filter((k) => k !== c.key)
                                    : [...columns.hidden, c.key],
                                })
                              }
                            />
                            {c.label}
                          </label>
                          <button
                            aria-label={c.label + " 열 앞으로"}
                            disabled={i === 0}
                            onClick={() => move(c.key, i - 1)}
                          >
                            ←
                          </button>
                          <button
                            aria-label={c.label + " 열 뒤로"}
                            disabled={i === ordered.length - 1}
                            onClick={() => move(c.key, i + 1)}
                          >
                            →
                          </button>
                        </div>
                      ))}
                      <button
                        onClick={() =>
                          setColumns({ order: [], hidden: [], widths: {} })
                        }
                      >
                        열 초기화
                      </button>
                    </details>
                    {detailKey && (
                      <label>
                        목록 너비
                        <input
                          type="range"
                          min="25"
                          max="65"
                          value={splitWidth}
                          onChange={(e) =>
                            setSplitWidth(Number(e.target.value))
                          }
                        />
                      </label>
                    )}
                  </div>
                  <div className="table-scroll" {...tableScroll}>
                    <table
                      className="workspace-table"
                      style={{
                        tableLayout: "fixed",
                        minWidth: "100%",
                        width: visible.reduce(
                          (sum, c) => sum + width(c.key),
                          0,
                        ),
                      }}
                    >
                      <colgroup>
                        {visible.map((c) => (
                          <col key={c.key} style={{ width: width(c.key) }} />
                        ))}
                      </colgroup>
                      <thead>
                        <tr>
                          {visible.map((c) => (
                            <th
                              key={c.key}
                              onDragOver={(e) => e.preventDefault()}
                              onDrop={(e) => {
                                e.preventDefault();
                                move(
                                  e.dataTransfer.getData("text/plain"),
                                  ordered.indexOf(c),
                                );
                              }}
                              aria-sort={
                                params.get("sort") === c.key
                                  ? params.get("dir") === "asc"
                                    ? "ascending"
                                    : "descending"
                                  : "none"
                              }
                            >
                              <button
                                draggable
                                onDragStart={(e) =>
                                  e.dataTransfer.setData("text/plain", c.key)
                                }
                                onKeyDown={(e) => {
                                  if (
                                    e.altKey &&
                                    [
                                      "ArrowLeft",
                                      "ArrowRight",
                                      "Home",
                                      "End",
                                    ].includes(e.key)
                                  ) {
                                    e.preventDefault();
                                    move(
                                      c.key,
                                      e.key === "Home"
                                        ? 0
                                        : e.key === "End"
                                          ? ordered.length - 1
                                          : ordered.indexOf(c) +
                                            (e.key === "ArrowLeft" ? -1 : 1),
                                    );
                                  }
                                }}
                                onClick={() => sort(c.key)}
                              >
                                {c.label}
                                {params.get("sort") === c.key
                                  ? params.get("dir") === "asc"
                                    ? " ↑"
                                    : " ↓"
                                  : ""}
                              </button>
                              <span
                                className="column-resize"
                                role="separator"
                                tabIndex={0}
                                aria-label={c.label + " 너비"}
                                aria-orientation="vertical"
                                aria-valuemin={120}
                                aria-valuemax={900}
                                aria-valuenow={width(c.key)}
                                onPointerDown={(e) => {
                                  e.preventDefault();
                                  e.currentTarget.setPointerCapture(
                                    e.pointerId,
                                  );
                                  resizing.current = {
                                    key: c.key,
                                    x: e.clientX,
                                    width: width(c.key),
                                  };
                                }}
                                onPointerMove={(e) => {
                                  const start = resizing.current;
                                  if (start?.key === c.key)
                                    setColumns((old) => ({
                                      ...old,
                                      widths: {
                                        ...old.widths,
                                        [c.key]: Math.max(
                                          120,
                                          Math.min(
                                            900,
                                            start.width + e.clientX - start.x,
                                          ),
                                        ),
                                      },
                                    }));
                                }}
                                onPointerUp={() => {
                                  resizing.current = null;
                                }}
                                onPointerCancel={() => {
                                  resizing.current = null;
                                }}
                                onKeyDown={(e) => {
                                  if (
                                    ["ArrowLeft", "ArrowRight"].includes(e.key)
                                  ) {
                                    e.preventDefault();
                                    setColumns({
                                      ...columns,
                                      widths: {
                                        ...columns.widths,
                                        [c.key]:
                                          width(c.key) +
                                          (e.key === "ArrowLeft" ? -20 : 20),
                                      },
                                    });
                                  }
                                }}
                                onDoubleClick={() =>
                                  setColumns({
                                    ...columns,
                                    widths: { ...columns.widths, [c.key]: 0 },
                                  })
                                }
                              />
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {data.rows.map((row) => (
                          <tr
                            key={row.key}
                            data-fresh={`row:${row.key}:${row.state}:${row.healthKind ?? ""}`}
                            className={detailKey === row.key ? "selected" : ""}
                            onClick={(event) => {
                              if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                              if ((event.target as Element).closest('a,button,input,select,textarea,summary,[contenteditable="true"]') || window.getSelection()?.toString()) return;
                              navigate(cardUrl(row.key));
                            }}
                          >
                            {visible.map((c) => (
                              <td key={c.key}>{c.render(row)}</td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <Pages
                    {...data}
                    onPage={(page) => patchLocation({ page: String(page) })}
                  />
                </>
              )}
              {layout === "wall" && (
                <>
                  <label>
                    묶는 기준
                    <select
                      value={params.get("axis") || "status"}
                      onChange={(e) => patch({ axis: e.target.value })}
                    >
                      <option value="status">상태</option>
                      <option value="step">연결 단계</option>
                    </select>
                  </label>
                  <Grouped
                    rows={data.rows}
                    field={
                      params.get("axis") === "step" ? "rallyStep" : "stateLabel"
                    }
                  />
                </>
              )}
              {layout === "map" && (
                <>
                  <label>
                    관계도 기준
                    <select
                      value={params.get("root") || "work"}
                      onChange={(e) => patch({ root: e.target.value })}
                    >
                      <option value="work">워크별</option>
                      <option value="role">담당별</option>
                    </select>
                  </label>
                  <RelationMap
                    rows={data.rows}
                    works={data.workRows || []}
                    parents={data.hierarchy}
                    byRole={params.get("root") === "role"}
                  />
                </>
              )}
              {!data.rows.length && (
                <p className="empty">조건에 맞는 카드가 없습니다.</p>
              )}
            </div>
            {detailKey && (
              <Suspense fallback={<Loading />}>
                <Detail key={detailKey} card={detailKey} url={url} onDraft={onDraft} />
              </Suspense>
            )}
          </div>
          {showDoneButOpen(collection, data.doneButOpen.length) && (
            <details>
              <summary>닫을 카드 {data.doneButOpen.length}장 (실행 끝·카드 열림)</summary>
              <p>후속 실행이 없는지 감독이 확인한 뒤 닫습니다.</p>
              {data.doneButOpen.map((c) => (
                <p key={c.key}>
                  <CardLink row={c} />
                  <code>{`kadan card update ${c.key} --revision ${c.revision} --status done --note "실행 완료 확정 뒤 카드 닫음"`}</code>
                </p>
              ))}
            </details>
          )}
        </>
      )}
    </section>
  );
}
function Grouped({
  rows,
  field,
}: {
  rows: Row[];
  field: "rallyStep" | "stateLabel" | "owner" | "parentWorkKey";
}) {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const key = row[field] || "미연결";
    groups.set(key, [...(groups.get(key) || []), row]);
  }
  return (
    <div className="board-columns">
      {[...groups].map(([key, group]) => (
        <section key={key} className="board-column">
          <h2>
            {screenText(key)} <small>{group.length}</small>
          </h2>
          {group.map((row) => (
            <article className="work-tile" key={row.key} data-fresh={`tile:${row.key}:${row.state}:${row.healthKind ?? ""}`}>
              <Health row={row} />
              <h3>
                <a href={cardUrl(row.key)}>{row.title}</a>{row.difficulty === "hard" && <> <span className="kb-mark">어려움</span></>}
              </h3>
              {row.roundNow && <p>{roundLine(row.roundNow)}</p>}
              <p>{row.turnLabel}</p>
              <small>{row.reviewLabel || screenText(row.flowLabel)}</small>
              {row.model && <small className="tile-model" title={row.modelTitle}>{row.owner ? row.owner + " · " : ""}{row.model}{row.effort ? " · " + row.effort : ""}</small>}
            </article>
          ))}
        </section>
      ))}
    </div>
  );
}
