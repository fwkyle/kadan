import { useContext, useEffect, useRef, useState } from "react";
import { useResource } from "../resource";
import { LastStatusNotice, useStatus } from "../status-resource";
import { useMoves } from "../navigation";
import type { Decision, DecisionNotices, Row, Stamp } from "../types";
import { CardLink, DocumentContent, ErrorMessage, Freshness, Health, AppContext, Facts, Loading, time, Roll, Pulse, Spark, useSkin } from "../ui";
import Radar from "../Radar";
import StatusFront, { FrontLists, type FrontData } from "./StatusFront";
import { AutopilotBand, AutopilotPolicyNotes, OtherGithub, RepoAutopilotHead, useAutopilotRepos } from "../AutopilotParts";
import type { AutopilotStrip } from "../autopilot-repos";
import { radarBlips } from "../radar-blips";
import { ALERT_SHOWN, STOP_SHOWN, alertMore, firstLine, groupAskText, groupStopped, headRest, shortenTurn, type StopGroup } from "../stopped";
import {
  bandChips, isIdleSuper, liveRowLabel, shownSupervisors, supervisorLife, supervisorLine, supervisorRowClass,
  type FlowSummary, type LiveSession, type OpenAlerts, type Supervisors,
} from "../status-band";
import { buildMap } from "../strategy-map";
import { roundLine } from "../round-line";
import { isParallel, screenReason, screenText } from "../screen-text";

// 일을 들고 있는데 stop 기록 없이 세션이 사라진 담당(레이더의 세션 사라짐 점). 일부러 끈 역할은 뺀다. 세션 상태를 모르면 비워 둔다.
function deadRoles(data: { live: { role: string }[] | null; rows: Row[]; stopped?: string[] | null }) {
  if (!data.live) return [];
  const alive = new Set(data.live.map((s) => s.role)), stopped = new Set(data.stopped ?? []);
  return [...new Set(data.rows.flatMap((r) => (r.owner && (r.bucket === "running" || r.bucket === "stuck") && !alive.has(r.owner) && !stopped.has(r.owner) ? [r.owner] : [])))];
}
type FlowItem = {id: string; title: string; label: string; warnings: string[]};
function FlowList({items}: {items: FlowItem[]}) {
  return <ul className="st-flow-list">{items.map(f => <li key={f.id} data-fresh={`flow:${f.id}`} className="st-flow-row"><strong>{f.title}</strong> · {f.label}{f.warnings.length > 0 && <small>{f.warnings.join(" ")}</small>}</li>)}</ul>;
}
// 현황에는 앞 20건만 실린다. 나머지는 펼칠 때 페이지로 받는다(전체 목록의 앞 skip건은 위에 이미 보인다).
function FlowMore({skip}: {skip: number}) {
  const [page, setPage] = useState(1);
  const resource = useResource<Stamp & {items: FlowItem[]; page: number; pages: number; total: number; pageSize: number}>("flow-unconfirmed?page=" + page), data = resource.data;
  const items = data ? data.items.slice(Math.max(0, skip - (page - 1) * data.pageSize)) : [];
  return <>
    <ErrorMessage error={resource.error}/>
    {!data ? <Loading/> : <FlowList items={items}/>}
    {data && data.pages > 1 && <p><button disabled={page <= 1} onClick={() => setPage(page - 1)}>이전</button> {data.page}/{data.pages}쪽 <button disabled={page >= data.pages} onClick={() => setPage(page + 1)}>다음</button></p>}
  </>;
}
type ProcessBig = {pid: number; name: string; rssMb: number};
type ProcessGroup = {session: string; count: number; rssMb: number; kinds: Record<string, number>; leak: number; big: ProcessBig[]};
type ProcessData = {ok: boolean; reason?: string; count?: number; rssMb?: number; kinds?: Record<string, number>; leak?: number;
  sessions?: ProcessGroup[]; exceeded?: string[]; thresholds?: {totalGb: number; processGb: number; python: number; node: number}};
const gb = (mb: number) => (mb / 1024).toFixed(1) + " GB";
function ProcessTable({processes}: {processes?: ProcessData | null}) {
  if (!processes) return <p>프로세스 상태 모름</p>;
  if (!processes.ok) return <p>프로세스 상태 모름 ({processes.reason ?? "읽지 못함"})</p>;
  const sessions = processes.sessions ?? [], kinds = processes.kinds ?? {}, limit = processes.thresholds;
  return <>
    <p className="st-hint">메모리 {gb(processes.rssMb ?? 0)} · 카단 세션 {sessions.filter(group=>group.session!=="서버 직속").length}개 · 그 아래 프로세스 {processes.count}개{limit ? " (기준 합계 "+limit.totalGb+" GB, 한 프로세스 "+limit.processGb+" GB, python "+limit.python+"개, node "+limit.node+"개)" : ""} · 종류별 {Object.entries(kinds).filter(([,n])=>n>0).map(([k,n])=>k+" "+n).join(" · ")} · 24시간 넘게 남은 작은 프로세스 {processes.leak ?? 0}개{processes.exceeded?.length ? " · 기준 넘음: "+processes.exceeded.join(", ") : ""}</p>
    <div className="table-scroll"><table><thead><tr><th>세션</th><th>프로세스 수</th><th>메모리</th><th>큰 프로세스</th><th>오래 남은 작은 것</th></tr></thead><tbody>
      {sessions.map(group=><tr key={group.session}><td>{group.session}</td><td>{group.count}</td><td>{gb(group.rssMb)}</td><td>{group.big.map(proc=>proc.name+"#"+proc.pid+" "+gb(proc.rssMb)).join(", ")}</td><td>{group.leak}</td></tr>)}
    </tbody></table></div>
  </>;
}
// 맥은 `kadan memory`와 같은 판정(src/memory-verdict.mjs의 judgeMemory)이 verdict로 온다. Linux는 verdict 없이 여유율만 온다.
// 숫자는 서버가 서식까지 끝낸 글(shown)로 온다. 화면에서 다시 반올림하면 `kadan memory`와 다른 숫자가 된다.
type MemoryVerdict = {level: string; pressureName: string; shown: {space: string; free: string; swapUsed: string}};
type Resources = {
  current: {memory: string; freePercent: number | null; swapUsed: number | null; load5: number | null;
    verdict?: MemoryVerdict};
  ncpu: number | null;
};
// 시험(gui/tests/resource-facts.test.ts)이 부르려고 내보낸다.
export function resourceFacts({current, ncpu}: Resources): [string, string][] {
  const cpu: [string, string] = ["CPU 5분 부하",
    current.load5 === null ? "모름" : current.load5.toFixed(2) + " / " + (ncpu ?? "모름")];
  const verdict = current.verdict;
  if (!verdict) return [
    ["메모리 여유", current.freePercent === null ? "모름" : current.freePercent + "%"],
    ["스왑 사용", current.swapUsed === null ? "모름" : current.swapUsed.toFixed(1) + " MB"],
    cpu,
  ];
  return [
    ["메모리 판정", verdict.level],
    ["압축 공간", verdict.shown.space],
    ["압박 단계", verdict.pressureName],
    ["여유 메모리", verdict.shown.free],
    ["스왑 사용량(참고)", verdict.shown.swapUsed],
    cpu,
  ];
}
type StatusData = Stamp & DecisionNotices & {
  rows: Row[]; works: Row[]; repo?: string | null; autopilot?: AutopilotStrip; sidebar?: {repo: string}[]; repoView?: {mergedToday: {id: string; prs: number[]; at: string}[] | null}; endedWorks?: {done: number; cancelled: number; total: number; included: boolean}; front?: FrontData; cleanupRequest: string; executionCount: number;
  waitingQuestions: number | null;
  // 쉬는 역할 정리 후보 수(마지막 실행 기준). 모르면 null 또는 없음.
  idleCandidates?: number | null;
  live: LiveSession[] | null; flow: FlowSummary; alerts: OpenAlerts | null; supervisors: Supervisors | null;
  // 전략 맵과 같은 재료: 관계표, 일부러 끈 역할, 역할이 든 일의 이유(모르면 null).
  hierarchy?: Record<string, string> | null; stopped?: string[] | null; held?: Record<string, string> | null;
  sleeping?: string[] | null; // 잠든 역할 이름. 옛 서버는 이 칸이 없다
  boards: {name: string; state: string; total: number; counts: Record<string, number>; watchHtml?: string}[];
  watchHtml: string;
  resources: Resources | null;
  resourceError: string | null; workError: string | null; decisions: Decision[] | null;
  processes?: ProcessData | null;
  recent: {at: string; kind: string; label: string; role: string; card: {key: string; title: string}}[];
  recentCounts: Record<string, number>;
  activity?: Record<string, number[]>;
  previousGeneration?: {works: number; executions: number; items: {kind: string; key: string; role: string}[]} | null;
};
// 서버 bucketGroups와 같은 묶음. 결과 대기는 작업중에, 보류(archived)는 진행 전에 센다(2026-10-05 [kyle]).
const groups = [
  ["running", "작업중"], ["stuck", "지금 막힌 것"],
  ["stale", "오래된 미확정"], ["planned", "진행 전"], ["hold", "일시정지"],
  ["done", "완료"], ["closed", "취소·대체"],
];
const OPEN_WORK_LIMIT = 8;
// 저장소·열린 워크·작업중·막힘·결정·경보가 모두 0인 슈퍼감독 줄(status-band.ts isIdleSuper)은 한 줄로 합친다. 하나라도 있으면 늘 보인다.
const busySupers = (items: Supervisors["items"]) => items.filter(s => !isIdleSuper(s));
const idleSupers = (items: Supervisors["items"]) => items.filter(isIdleSuper);
export default function Status({url}: {url: URL}) {
  const repo = url.searchParams.get("repo") || null;
  const resource = useStatus<StatusData>(repo), data = resource.data;
  const autopilotRes = useAutopilotRepos();
  // '새로 읽기'는 현황을 다 읽은 뒤에 저장소별 정책을 읽는다.
  // 현황의 다시 읽기가 서버에 남은 응답을 이미 비우므로 정책은 보통 조회로 새 값을 받는다(강제로 읽으면 방금 만든 수집까지 버린다).
  const rereadAll = (force?: boolean) => void resource.refresh(force).then(() => autopilotRes.refresh());
  const skin = useSkin(), [flowMore, setFlowMore] = useState(false);
  const context = useContext(AppContext), scrolled = useRef("");
  // 이동 한 번에 한 번만 스크롤한다. 자동 갱신은 순번이 그대로라 다시 하지 않고, 같은 칩을 다시 누르면 순번이 올라 다시 한다.
  const move = useMoves() + url.hash;
  useEffect(() => {
    if (!data || !url.hash.startsWith("#status-") || scrolled.current === move) return;
    const target = document.getElementById(url.hash.slice(1));
    if (target) {
      // '전체 현황 더 보기' 접힘 안의 칸을 가리키는 주소면 접힘도 함께 연다.
      const more = target.closest("details#status-more");
      if (more instanceof HTMLDetailsElement) more.open = true;
      if (target instanceof HTMLDetailsElement) target.open = true;
      target.scrollIntoView({block:"start"});
      scrolled.current = move;
    }
  }, [move, data]);
  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text); context.notice("질문을 복사했습니다. 전달할 곳에 붙여 넣으세요."); }
    catch { context.notice("복사하지 못했습니다. 카드에서 내용을 확인하세요."); }
  };
  const bucket = (key: string) => data?.rows.filter(row => row.bucket === key) || [];
  const stoppedGroups = groupStopped([...bucket("stuck"), ...bucket("stale")]);
  const stoppedCount = bucket("stuck").length + bucket("stale").length;
  const open = data?.works.filter(row => row.state === "running") || [];
  const held = data?.works.filter(row => row.state === "hold") || [];
  const closed = data?.works.filter(row => ["done","cancelled"].includes(row.state)) || [];
  const closedCount = data?.endedWorks && !data.endedWorks.included ? data.endedWorks.total : closed.length;
  // 슈퍼감독 줄은 전략 맵과 같은 계산(buildMap)으로 거른다: 일부러 껐고 지도에도 없는 슈퍼감독은 줄에서 뺀다. 기준을 여기서 다시 만들지 않는다.
  // 잠든 슈퍼감독은 든 일이 없어도 지도에 있으므로 줄에서 빠지지 않는다(sleeping도 같이 넘긴다).
  const onMap = new Set(data && !repo ? buildMap({
    hierarchy: data.hierarchy ?? null, rows: data.rows, live: data.live, alerts: data.alerts,
    stopped: data.stopped, sleeping: data.sleeping, held: data.held,
  }).bases.flatMap(b => b.units.map(u => u.role)) : []);
  const supers = data?.supervisors ? shownSupervisors(data.supervisors.items, onMap) : [];
  const execution = (row: Row) => <article className={row.healthKind === "attention" ? "st-attn-card" : "st-work"} key={row.key}>
    <div className="st-attn-head"><Health row={row}/><strong><CardLink row={row}/></strong></div>
    <p>{screenReason(row.healthReason)}</p>
    {row.failureReason && <p className="st-attn-reason"><strong>이유</strong> {row.failureReason}</p>}
    <p className="st-attn-meta">담당 {row.owner || "미배정"} · {row.board || "판 미지정"} · {row.signalLabel} {row.signalAt && time(row.signalAt)}</p>
    {row.next && <p>다음 행동: {screenReason(row.next, isParallel(row))}</p>}
    {row.healthKind === "attention" && <p><button className="copy-question" onClick={() => void copy(`[대시보드 확인 요청] ${row.key}: ${row.healthLabel}. ${row.failureReason || row.healthReason} 후속 처리 방향과 근거를 확인해주세요.`)}>감독에게 물어볼 문장 복사</button></p>}
  </article>;
  const stopRow = (row: Row, showReason: boolean) => <li className="st-stop-row" key={row.key} data-fresh={`stop:${row.key}:${row.healthKind ?? ""}`}>
    <span className="st-stop-main"><CardLink row={row}/></span>
    <small><Pulse at={row.signalAt}/>담당 {row.owner || "미배정"} · {row.board || "판 미지정"} · 마지막 신호 {row.signalAt ? time(row.signalAt) : "없음"}</small>
    {showReason && row.failureReason
      ? <details className="st-reason-fold"><summary>{firstLine(row.failureReason)}</summary><p>{row.failureReason}</p></details>
      : showReason && row.healthReason ? <p className="st-stop-reason">{screenReason(row.healthReason)}</p> : null}
  </li>;
  const alertRow = (a: OpenAlerts["items"][number]) => <li key={a.id} data-fresh={`alert:${a.id}`} className="st-alert-row"><strong>{a.kind === "알림밀림" ? "알림이 계속 밀림" : a.kind === "훅신뢰" ? (a.trustState === "unknown" ? "Stop 훅 신뢰 확인 불가" : "Stop 훅 신뢰 필요") : a.kind || "경보"}</strong><span>{a.role || a.session || "대상 모름"}</span><small>{a.kind === "훅신뢰" ? `${a.trustText || a.trustState || "상태 모름"} · ` : ""}{a.kind === "알림밀림" ? `${a.holdCount ?? "?"}번 · ${a.holdReason || a.holdCode || "사유 모름"}${a.holdReason && a.holdCode ? ` (${a.holdCode})` : ""}${a.heldSince ? " · " + time(a.heldSince) + "부터" : ""} · ` : ""}{a.level}{a.recipient ? " · 수신 " + a.recipient : ""} · {time(a.at)}</small></li>;
  const stopGroup = (group: StopGroup) => {
    // 앞 STOP_SHOWN장은 이유와 함께 늘 펼쳐 보이고 나머지만 접는다(막힘은 통째로 닫히지 않는다).
    const split = headRest(group.rows, STOP_SHOWN);
    const shown = split.head.map(row => stopRow(row, true)), rest = split.rest.map(row => stopRow(row, false));
    const stale = group.key === "stale";
    return <section key={group.key} id={stale ? "status-stale" : undefined} className={"st-stop-group st-stop-" + group.key.split(":")[0]}>
      <header className="st-stop-head">
        <h3>{screenText(group.label)} <span className="st-cnt">{group.rows.length}건</span></h3>
        {group.firstAt && <small>신호 {time(group.firstAt)}{group.lastAt && group.lastAt !== group.firstAt ? " ~ " + time(group.lastAt) : ""}</small>}
      </header>
      {group.desc && <p className="st-stop-desc">{group.desc} <button className="copy-question" onClick={() => void copy(stale ? (data?.cleanupRequest || "") : groupAskText(group))}>{stale ? "정리 요청 복사" : "감독에게 물어볼 문장 복사"}</button></p>}
      <ul className="st-stop-list">{shown}</ul>
      {rest.length > 0 && <details className="st-fold"><summary>나머지 {rest.length}장</summary><ul className="st-stop-list">{rest}</ul></details>}
    </section>;
  };
  const section = (id: string, title: string, key: string, hint: string) => {
    const rows = bucket(key);
    return <section id={id} className="st-section">
      <header className="st-sec-head"><h2>{title}</h2><span className={"st-cnt"+(key === "stuck" ? " st-cnt-attn" : "")}>{rows.length}건</span><span className="st-hint">{hint}</span></header>
      {rows.length ? <>{rows.slice(0,8).map(execution)}{rows.length>8 && <details className="st-fold"><summary>나머지 {rows.length-8}장</summary>{rows.slice(8).map(execution)}</details>}</> : <p className="st-empty">해당 카드가 없습니다.</p>}
    </section>;
  };
  const work = (row: Row) => <article className="st-work" key={row.key}>
    <div className="st-work-top"><Health row={row}/><span className="st-work-board">{row.board || row.repo} · {screenText(row.flowLabel)}</span><span className="st-work-prog">{screenText(row.flowPhase)}</span></div>
    <h3 className="st-work-title"><CardLink row={row}/></h3>
    {row.roundNow && <p className="st-work-round">{roundLine(row.roundNow)}</p>}
    {row.purpose && <p className="st-work-purpose">{row.purpose}</p>}
    <p>{screenReason(row.healthReason)}</p>
    <dl className="st-work-grid"><dt>지금 차례</dt><dd className="st-turn" title={shortenTurn(row.turnLabel).rest ? row.turnLabel : undefined}>{shortenTurn(row.turnLabel).text}</dd><dt>다음 행동</dt><dd>{screenReason(row.next, isParallel(row))}</dd></dl>
    <div className="st-work-foot"><span>최근 실행 신호 {row.signalLabel || "없음"} {row.signalAt && time(row.signalAt)}</span><span className="st-when">워크 기록 {row.reportLabel}</span>{row.summary && <span className="st-sum">{row.summary}</span>}</div>
  </article>;
  // 저장소 하나를 고른 화면: 나한테 온 결정 → 머지 요청 → 막힌 것 → (접힘) 진행 중 일 · 오늘 머지.
  const repoBody = (d: StatusData) => {
    const today = d.repoView?.mergedToday;
    const alerts = d.alerts;
    return <>
      <p className="st-repo-lead">저장소 <strong>{repo}</strong>의 일만 보고 있습니다. 사이드 탭의 '전체'를 누르면 모든 저장소를 모아 봅니다.</p>
      {/* 주소에 `?repo=`가 남지 않게 `/`부터 적는다. `#decisions`만 적으면 지금 저장소가 그대로 붙는다. */}
      {d.unknownRepoDecisions && <p className="unknown-repo-decisions"><a href="/#decisions" data-repo-clear>저장소를 알 수 없는 결정 {d.unknownRepoDecisions}건</a></p>}
      <AutopilotBand autopilot={d.autopilot}/>
      <RepoAutopilotHead repo={repo!} res={autopilotRes} on={d.autopilot?.on ?? null}/>
      {d.front?.decisions === null && <p className="st-error" role="alert">결정 기록을 읽지 못해 결정·머지 수를 모릅니다.</p>}
      <FrontLists decisions={d.front?.decisions ?? null} showRepo={false}/>
      <section id="status-attention" className="st-section">
        <header className="st-sec-head"><h2>막힌 것</h2><span className={"st-cnt" + (stoppedCount ? " st-cnt-attn" : "")}>{stoppedCount}건</span></header>
        {stoppedCount ? stoppedGroups.map(stopGroup) : <p className="st-empty">이 저장소에 멈춘 카드가 없습니다.</p>}
        {alerts && alerts.count > 0 && <section className="st-alerts"><h3>이 저장소 담당이 받은 감시 경보 <span className="st-cnt st-cnt-attn">{alerts.count}건</span></h3><ul className="st-alert-list">{alerts.items.map(alertRow)}</ul></section>}
      </section>
      <details id="status-repo-more" className="st-fold"><summary>진행 중 일 {open.length}장 · 오늘 머지</summary>
        <section id="status-running" className="st-section"><h3>열린 워크 <span className="st-cnt">{d.workError ? "모름" : open.length + "장"}</span></h3>
          {open.length ? open.map(work) : <p className="st-empty">열린 워크가 없습니다.</p>}
          {held.length > 0 && <><h3>일시정지 중인 워크</h3>{held.map(work)}</>}
        </section>
        <section id="status-merged-today" className="st-section"><h3>오늘 머지</h3>
          {today === null || today === undefined ? <p className="st-empty">기록 없음 — 결정 기록을 읽지 못했습니다.</p>
            : today.length === 0 ? <p className="st-empty">기록 없음 — 오늘 답한 머지 요청이 카단 기록에 없습니다. (GitHub는 조회하지 않습니다)</p>
            : <ul>{today.map(m => <li key={m.id}>오늘 답한 머지 요청 · PR {m.prs.map(p => "#" + p).join(", ")} · {time(m.at)}</li>)}</ul>}
        </section>
      </details>
    </>;
  };
  return <section className="st-view">
    <header className="st-lead"><h1>전체 현황</h1><p>내가 답할 요청과 막힌 일을 먼저 확인합니다. 맡긴 일의 자세한 진행 상황은 <a href="/?collection=work#dashboard">워크</a>에서 봅니다.</p><small>수집 {time(data?.collectedAt)}<LastStatusNotice stored={resource.stored}/></small></header>
    <nav className="inline-nav" aria-label="현황 상세"><a href="#strategy-map">전략 맵(담당 상태)</a></nav>
    <ErrorMessage error={resource.error}/><Freshness collectedAt={data?.collectedAt} {...resource} refresh={rereadAll}/>
    {data?.decisionWarning && <p className="decision-skip" role="status">{data.decisionWarning}</p>}
    {!data ? <Loading/> : repo ? repoBody(data) : <>
      <div className="st-band" role="group" aria-label="지금 내가 볼 것 · 다섯 질문">
        {skin === "space" && <Radar blips={radarBlips({ alerts: data.alerts, rows: data.rows, deadRoles: deadRoles(data) })} />}
        {bandChips({decisions: data.decisions?.length ?? null, stopped: stoppedCount, running: bucket("running").length, alerts: data.alerts, flow: data.flow, live: data.live}).map(chip =>
          <a key={chip.kind} className={"st-chip st-c-" + chip.kind + (chip.on ? " st-on" : " st-off")} href={chip.href} title={chip.title}><span className="st-num">{typeof chip.num === "number" ? <Roll value={chip.num}/> : chip.num}</span><span className="st-lbl">{chip.label}</span></a>)}
      </div>
      <AutopilotBand autopilot={data.autopilot}/>
      <AutopilotPolicyNotes res={autopilotRes}/>
      <StatusFront front={data.front}/>
      <OtherGithub res={autopilotRes} known={(data.sidebar ?? []).map(r => r.repo)} on={data.autopilot?.on ?? null}/>
      <details id="status-more" className="st-fold st-more-fold"><summary>전체 현황 더 보기</summary>
      <p className="st-band-more" role="group" aria-label="나머지 요약">
        {[["#status-running",data.workError ? "모름" : open.length,"열린 워크"],["?mailView=to-reply#mailbox",data.waitingQuestions ?? "모름","답을 기다리는 질문"],["#runner-settings",data.idleCandidates ?? "모름","쉬는 역할 정리 후보"]].map(([href,n,label]) => <a key={href} className="st-mini" href={String(href)}><span className="st-num">{n}</span><span className="st-lbl">{label}</span></a>)}
      </p>
      <details id="status-live" className="st-fold st-live-fold"><summary>살아 있는 담당 {data.live === null ? "모름" : data.live.length + "명"} · 모델 보기</summary>
      <ul id="status-live-list" className="st-live" aria-label="살아 있는 담당과 모델">
        {data.live === null ? <li className="st-live-row"><small>세션 상태 모름</small></li>
          : data.live.length === 0 ? <li className="st-live-row"><small>열린 담당 창이 없습니다.</small></li>
          : data.live.map(s => <li key={s.role} data-fresh={`live:${s.role}:${s.pidState}`} className={"st-live-row" + (s.pidState === "changed" ? " st-live-changed" : "")} title={s.pidState === "changed" ? "PID가 바뀌었습니다. 확인이 필요합니다." : undefined}><strong>{s.role}</strong><small>{liveRowLabel(s)}</small><Spark values={data.activity?.[s.role]} /></li>)}
        <li className="st-live-row"><a href="#strategy-map">전략 맵에서 담당 전체 보기</a></li>
      </ul></details>
      <section id="status-supers" className="st-section">
        <header className="st-sec-head"><h2>슈퍼감독별 현황</h2><span className="st-cnt">{data.supervisors ? supers.length + "명" : "모름"}</span><span className="st-hint">슈퍼감독(--profile super로 시작한 역할)마다 한 줄입니다. 그 아래 감독·담당의 실행을 가장 가까운 슈퍼감독 한 곳에만 묶어 세므로, 묻지 않아도 어디가 돌고 어디가 막혔는지 보입니다.</span></header>
        {data.supervisors === null ? <p className="st-error" role="alert">관계표를 읽지 못해 슈퍼감독별로 묶지 못했습니다. 감시기가 읽는 관계표 파일(원장의 마지막 hierarchy-loaded 기록이 가리키는 경로)을 확인하세요.</p>
          : supers.length === 0 ? <p className="st-empty">슈퍼감독(--profile super)으로 시작한 역할이 관계표에 없습니다.</p>
          : <><ul className="st-sup-list">{busySupers(supers).map(s => <li key={s.super}
              className={supervisorRowClass(s)} data-fresh={`sup:${s.super}:${s.stuck}:${s.alerts ?? 0}`}>
              <strong>{s.super}</strong>
              <span className="st-sup-life">{supervisorLife(s)}</span>
              <small>{supervisorLine(s)} · 마지막 신호 {s.lastSignal ? time(s.lastSignal) : "없음"}</small>
            </li>)}</ul>
            {idleSupers(supers).length > 0 && <details className="st-fold st-sup-idle"><summary>일 없는 슈퍼감독 {idleSupers(supers).length}명</summary><p>{idleSupers(supers).map(s => s.super + " (" + supervisorLife(s) + ")").join(" · ")}</p></details>}</>}
        {data.supervisors && data.supervisors.unassigned > 0 && <p className="st-hint">관계표에 없는 담당의 실행 {data.supervisors.unassigned}건은 어느 슈퍼감독에도 묶이지 않았습니다.</p>}
        {data.previousGeneration && data.previousGeneration.works + data.previousGeneration.executions > 0 && <p className="st-hint" id="status-previous-generation">이전 세대 업무 {data.previousGeneration.works + data.previousGeneration.executions}건(업무 {data.previousGeneration.works} · 발령 {data.previousGeneration.executions})은 같은 이름을 새 대화가 다시 쓰기 전에 붙은 책임이라 "놀고 있음" 할 일에서 뺐습니다. 새 대화가 이어받으려면 업무·발령을 다시 맡기거나 인계하세요.</p>}
        {data.supervisors && (data.supervisors.unowned ?? 0) > 0 && <p className="st-hint">담당이 아직 정해지지 않은 실행(진행 전·일시정지) {data.supervisors.unowned}건은 세지 않았습니다.</p>}
      </section>
      <section id="status-decisions" className="st-section">
        <header className="st-sec-head"><h2>내 결정 대기</h2><span className="st-cnt st-cnt-attn">{data.decisions?.length ?? "모름"}건</span><span className="st-hint">슈퍼감독이 요청한 결정입니다. 답하기를 누르면 결정 화면에서 바로 답합니다.</span></header>
        {data.decisions === null ? <p className="st-error" role="alert">결정 기록을 읽지 못했습니다.</p> : data.decisions.length ? <><ul className="st-decisions">{data.decisions.slice(0,3).map(d => <li className="st-dec-row" key={d.id} data-fresh={`decision:${d.id}`}><span className="st-dec-title">{d.questionTitle ?? d.question.split(/\n/)[0]}</span><small>{d.requestedBy} · 추천 {d.recommendation}</small><a className="st-dec-answer" href={"#decision-"+encodeURIComponent(d.id)}>답하기</a></li>)}</ul><p><a href="#decisions">결정 대기 {data.decisions.length}건 모두 보기</a></p></> : <p className="st-empty">기다리는 결정이 없습니다.</p>}
      </section>
      <section id="status-attention" className="st-section">
        <header className="st-sec-head"><h2>지금 막힌 것</h2><span className={"st-cnt" + (stoppedCount ? " st-cnt-attn" : "")}>{stoppedCount}건</span><span className="st-hint">멈춘 카드를 이유별로 묶었습니다. 실패는 기록 확인, 담당 세션 없음은 감독 재확인, 오래된 미확정은 감독 정리가 필요합니다. <a href="?collection=executions&amp;state=all#dashboard">작업 표에서 보기</a></span></header>
        {stoppedCount ? stoppedGroups.map(stopGroup) : <p className="st-empty">멈춘 카드가 없습니다.</p>}
        {data.alerts === null ? <p className="st-error" role="alert">감시 경보를 읽지 못했습니다(원장 확인 불가).</p>
          : data.alerts.count > 0 && <section className="st-alerts"><h3>해소 전 감시 경보 <span className="st-cnt st-cnt-attn">{data.alerts.count}건</span></h3><p className="st-hint">감시기가 보냈지만 아직 해소 기록이 없는 경보입니다. 수신자가 처리하면 다음 순회에서 닫힙니다.</p><ul className="st-alert-list">{data.alerts.items.slice(0, ALERT_SHOWN).map(alertRow)}</ul>{data.alerts.count > ALERT_SHOWN && <details className="st-fold"><summary>나머지 {alertMore(data.alerts.count, data.alerts.items.length).total}건</summary><ul className="st-alert-list">{data.alerts.items.slice(ALERT_SHOWN).map(alertRow)}</ul>{alertMore(data.alerts.count, data.alerts.items.length).unlisted > 0 && <p className="st-hint">목록에는 최근 {data.alerts.items.length}건만 싣습니다. 오래된 {alertMore(data.alerts.count, data.alerts.items.length).unlisted}건은 목록에 없습니다.</p>}</details>}</section>}
      </section>
      <section id="status-flow" className="st-section">
        <header className="st-sec-head"><h2>흐름 확인</h2><span className={"st-cnt" + (data.flow.unconfirmedCount ? " st-cnt-attn" : "")}>{data.flow.unconfirmedCount}건</span><span className="st-hint">티키타카 묶음 {data.flow.total}개 중 라운드·구현·검수 연결이 깨져 집계되지 않는 묶음입니다. 감독이 카드의 묶음 번호·단계를 고치면 빠집니다.</span></header>
        {data.flow.unconfirmedCount ? <><FlowList items={data.flow.unconfirmed}/>{data.flow.unconfirmedCount > data.flow.unconfirmed.length && <details className="st-fold" onToggle={e => setFlowMore(e.currentTarget.open)}><summary>나머지 {data.flow.unconfirmedCount - data.flow.unconfirmed.length}건</summary>{flowMore && <FlowMore skip={data.flow.unconfirmed.length}/>}</details>}</> : <p className="st-empty">{data.flow.total ? "모든 묶음이 흐름대로 연결돼 있습니다." : "티키타카 묶음이 없습니다."}</p>}
      </section>
      <DocumentContent html={data.watchHtml}/>
      {section("status-executing","작업중인 카드","running","담당이 진행 중이라고 보고했고 담당 창도 살아 있습니다. 검수·답변 같은 다른 결과를 기다린다고 보고한 카드도 여기 셉니다. 보고가 오래돼도 멈춘 것으로 보지 않습니다.")}
      <p className="st-hint">진행 전 {bucket("planned").length}건 · 일시정지 {bucket("hold").length}건 · 보고 시각은 담당이 마지막으로 알린 때입니다. 지금 일하는지를 실시간으로 잡은 값이 아닙니다.</p>
      <section id="status-running" className="st-section"><header className="st-sec-head"><h2>열린 워크</h2><span className="st-cnt">{data.workError ? "모름" : open.length+"장"}</span><span className="st-hint">열린 워크도 카드 준비·작업중·감독 확인 단계일 수 있습니다.</span></header><ErrorMessage error={data.workError}/>{open.length ? <>{open.slice(0, OPEN_WORK_LIMIT).map(work)}{open.length > OPEN_WORK_LIMIT && <details className="st-fold"><summary>나머지 열린 워크 {open.length - OPEN_WORK_LIMIT}장</summary>{open.slice(OPEN_WORK_LIMIT).map(work)}</details>}</> : !data.workError && <p className="st-empty">열린 워크가 없습니다. 위의 카드 목록에서 개별 작업을 확인하세요.</p>}</section>
      {held.length>0 && <section className="st-section"><h2>일시정지 중인 워크</h2>{held.map(work)}</section>}
      <details className="st-fold st-recent-fold"><summary className="st-sec-head"><h2>최근 24시간에 일어난 일</h2><span className="st-cnt">완료 {data.recentCounts.done} · 실패 {data.recentCounts.failed} · 발령 {data.recentCounts.send}</span><span className="st-hint">일을 맡기고, 끝나고, 실패한 시각입니다. 카드 내용을 고친 것은 세지 않습니다.</span></summary>{data.recent.length ? <ul className="st-recent">{data.recent.map((event,i)=><li className={"st-recent-row st-recent-"+event.kind} key={i}><span className="st-recent-time">{time(event.at)}</span><span className="st-recent-kind">{event.label}</span><CardLink row={event.card}/><small>{event.role}</small></li>)}</ul> : <p className="st-empty">최근 24시간에 기록된 발령·완료·실패가 없습니다.</p>}</details>
      <details className="st-fold"><summary>판별 진행 막대 {data.boards.filter(b=>b.state!=="done").length}개 판</summary><p className="st-hint">실제 일을 하는 카드만 한 번씩 셉니다(관리·조율 카드 제외). 위 숫자와 같은 기준입니다.</p>{data.boards.filter(b=>b.state!=="done").map(board=><section className="board-progress" key={board.name}><h3><a href={"/?board="+encodeURIComponent(board.name)+"&collection=executions&state=all#dashboard"}>{board.name}</a></h3><div className="progress-track">{groups.map(([key,label])=><span key={key} className={"progress-"+key} style={{flex:board.counts[key] || 0}} title={label+" "+(board.counts[key] || 0)}/>)}</div><div className="progress-legend">{groups.filter(([key])=>board.counts[key]).map(([key,label])=><span key={key}>{label} {board.counts[key]}</span>)}</div><DocumentContent html={board.watchHtml ?? ""}/></section>)}</details>
      <details className="st-fold"><summary>진행 전 카드 {bucket("planned").length}건</summary>{bucket("planned").map(row=><p key={row.key}><CardLink row={row}/> · {row.owner || "미배정"}</p>)}</details>
      <details className="st-fold"><summary>끝난 판 {data.boards.filter(b=>b.state==="done").length}개 · 끝난 워크 {closedCount}장</summary>{closed.length > 0 ? closed.map(row=><p key={row.key}><CardLink row={row}/> · {screenText(row.stateLabel)}</p>) : closedCount > 0 && <p>완료 {data.endedWorks?.done ?? 0} · 취소 {data.endedWorks?.cancelled ?? 0}건은 응답에 싣지 않았습니다. <a href="/?collection=work&state=all#dashboard">워크 화면에서 상태로 거르기</a></p>}{data.boards.filter(b=>b.state==="done").map(board=><p key={board.name}>{board.name} · 실행 {board.total}장</p>)}</details>
      <details className="st-fold"><summary>자원 사용</summary><ErrorMessage error={data.resourceError}/>{data.resources ? <Facts items={resourceFacts(data.resources)}/> : <p>자원 상태 모름</p>}</details>
      <details className="st-fold"><summary>프로세스·메모리 (카단 세션 아래)</summary><ProcessTable processes={data.processes}/></details>
      <p className="st-footnote">모든 수치는 카드 한 장을 한 번씩 센 값이며 관리·조율 카드는 제외합니다. 제품 완성률이 아닙니다. 상세 비교·정렬은 <a href="?collection=executions#dashboard">작업 표</a>에서 확인하세요.</p>
      </details>
    </>}
  </section>;
}
