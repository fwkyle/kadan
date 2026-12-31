import { patchLocation } from "../navigation";
import { useResource } from "../resource";
import type { DecisionNotices, Stamp } from "../types";
import { CardLink, ErrorMessage, Freshness, Loading, Pulse, time } from "../ui";
import { screenText } from "../screen-text";

type Mark = { kind: string; label: string };
type KanbanCard = {
  key: string; title: string; role: string; stateLabel: string; healthLabel: string;
  workTitle: string | null; marks: Mark[]; since: string | null; difficulty?: "hard";
  supervisor?: string; phaseLabel?: string; // 프로젝트별 보기에서만 온다
};
type KanbanLine = { key: string; label: string; count: number; hidden: number; cards: KanbanCard[] };
type KanbanBoard = { owner: string | null; label: string; super: string | null; isSuper: boolean; lines: KanbanLine[] };
type KanbanData = Stamp & DecisionNotices & {
  boards: KanbanBoard[]; owners: string[]; owner: string | null; doneLimit: number; group: "owner" | "project";
  decisionError: string | null; workError: string | null;
};

function Card({ card, line, project }: { card: KanbanCard; line: string; project: boolean }) {
  return (
    <li className={"kb-card kb-line-" + line} data-fresh={`kb:${card.key}:${line}:${card.marks.map((m) => m.label).join("+")}`}>
      <strong className="kb-title"><CardLink row={card} /></strong>
      <small className="kb-meta">
        <Pulse at={card.since} />담당 {card.role || "미배정"} · {screenText(card.stateLabel)} · {card.since ? time(card.since) : "시각 모름"}
      </small>
      {card.workTitle && <small className="kb-meta">업무 {card.workTitle}</small>}
      {project && (
        <span className="kb-marks">
          <span className="kb-mark kb-mark-super">감독 {card.supervisor}</span>
          {card.phaseLabel && <span className="kb-mark kb-mark-phase">{card.phaseLabel}</span>}
          <span className="kb-mark kb-mark-state">{screenText(card.stateLabel)}</span>
        </span>
      )}
      {card.marks.length > 0 && (
        <span className="kb-marks">{card.marks.map((m) => <span key={m.label} className={"kb-mark kb-mark-" + m.kind}>{screenText(m.label)}</span>)}</span>
      )}
    </li>
  );
}

function Board({ board, foldDone, project }: { board: KanbanBoard; foldDone: boolean; project: boolean }) {
  const total = board.lines.reduce((sum, line) => sum + line.count, 0);
  return (
    <section className="kb-board" aria-label={board.label + " 판"} data-fresh={`kbb:${board.label}:${board.lines.map((l) => l.count).join(",")}`}>
      <header className="kb-board-head">
        <h2>{board.label}</h2>
        <span className="kb-board-sub">
          {project ? (board.label === "저장소 모름" ? "저장소를 알 수 없는 카드" : "프로젝트(저장소)") : board.owner === null ? "업무·관계표에 연결되지 않은 카드" : board.isSuper ? "슈퍼감독" : board.super ? `슈퍼감독 ${board.super}` : "감독"} · 카드 {total}장
        </span>
      </header>
      <div className="kb-lines">
        {board.lines.map((line) => {
          const body = (
            <>
              {line.cards.length
                ? <ul>{line.cards.map((card) => <Card key={card.key} card={card} line={line.key} project={project} />)}</ul>
                : <p className="kb-empty">없음</p>}
              {line.hidden > 0 && <p className="kb-more">나머지 {line.hidden}건</p>}
            </>
          );
          const head = <>{line.label}<span className="kb-count">{line.count}</span></>;
          // 전체 보기에서는 완료 줄을 접은 채 시작한다. 펼침 상태는 저장하지 않는다.
          return foldDone && line.key === "done"
            ? <details key={line.key} className={"kb-col kb-col-" + line.key}><summary className="kb-fold">{head}</summary>{body}</details>
            : <div key={line.key} className={"kb-col kb-col-" + line.key}><h3>{head}</h3>{body}</div>;
        })}
      </div>
    </section>
  );
}

export default function Kanban({ url }: { url: URL }) {
  const owner = url.searchParams.get("owner") || "";
  // 기본 묶음은 프로젝트별. 감독별은 ?group=owner. 사이드 탭에서 고른 ?repo=는 그 저장소 판만 보인다.
  const project = url.searchParams.get("group") !== "owner";
  const repo = url.searchParams.get("repo") || "";
  const query = [project ? "" : "group=owner", owner ? "owner=" + encodeURIComponent(owner) : "", repo ? "repo=" + encodeURIComponent(repo) : ""].filter(Boolean).join("&");
  const resource = useResource<KanbanData>("kanban" + (query ? "?" + query : "")), data = resource.data;
  return (
    <div className="kb-view" data-view="kanban">
      <header className="kb-lead">
        <h1>{project ? "프로젝트별 칸반" : "감독별 칸반"}</h1>
        <p>{project ? "프로젝트(저장소)마다 실행 카드가 어느 단계에 있는지 보고, 카드마다 맡은 감독과 실행 단계를 배지로 봅니다. 감독을 고르면 그 감독의 카드만 프로젝트로 묶습니다. " : "감독마다 실행 카드가 어느 단계에 있는지 봅니다. "}보기 전용이며, 완료는 최근 24시간만 보입니다. 전체 보기에서는 완료 줄이 접혀 있고 눌러서 펼칩니다(감독 하나를 고르면 펼쳐 보입니다). 열린 결정은 카드가 끝났어도, 실행 카드가 없는 업무여도 보입니다. kyle 앞에 놓인 PR 머지 요청(PR 주소가 있는 결정)은 '머지 요청' 줄에, 그 밖의 결정과 막힘은 'kyle 확인 필요' 줄에 따로 보입니다.</p>
        <div className="kb-pick" role="group" aria-label="묶는 기준">
          {([["owner", "감독별"], ["project", "프로젝트별"]] as const).map(([key, label]) => (
            <button key={key} type="button" className="kb-toggle" aria-pressed={project === (key === "project")}
              onClick={() => patchLocation({ group: key === "owner" ? "owner" : null }, "kanban")}>{label}</button>
          ))}
        </div>
        <label className="kb-pick">감독{" "}
          <select value={owner} onChange={(e) => patchLocation({ owner: e.target.value || null }, "kanban")}>
            <option value="">전체</option>
            {(data?.owners || []).map((name) => <option key={name} value={name}>{name}</option>)}
            {owner && !(data?.owners || []).includes(owner) && <option value={owner}>{owner}</option>}
          </select>
        </label>
      </header>
      <ErrorMessage error={resource.error} retry={() => void resource.refresh(true)} />
      {data?.decisionWarning && <p className="decision-skip" role="status">{data.decisionWarning}</p>}
      {/* 주소에 `?repo=`가 남지 않게 `/`부터 적는다(Status.tsx와 같다). */}
      {data?.unknownRepoDecisions && <p className="unknown-repo-decisions"><a href="/#decisions" data-repo-clear>저장소를 알 수 없는 결정 {data.unknownRepoDecisions}건</a></p>}
      {data?.decisionError && <p className="error" role="alert">결정 기록을 읽지 못해 'kyle 확인 필요' 줄은 막힌 카드만 담았습니다: {data.decisionError}</p>}
      {data?.workError && <p className="error" role="alert">업무 기록을 읽지 못해 판을 관계표로만 나눴습니다: {data.workError}</p>}
      {!data ? <Loading /> : data.boards.length
        ? data.boards.map((board) => <Board key={board.label} board={board} foldDone={!owner} project={project} />)
        : <p className="empty">보여 줄 카드가 없습니다.</p>}
      <Freshness collectedAt={data?.collectedAt} {...resource} />
    </div>
  );
}
