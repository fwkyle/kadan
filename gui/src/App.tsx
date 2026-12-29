import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ErrorInfo, ReactNode } from "react";
import { prime, setReadOnly, useResource } from "./resource";
import {
  navigate,
  setNavigationGuard,
  useLocation,
  viewOf,
} from "./navigation";
import type { Summary } from "./types";
import { autoReloadChunkError } from "./chunk-reload";
import { dropLastStatus } from "./status-resource";
import { AppContext, ErrorMessage, Loading, Roll, time } from "./ui";
import SecretaryNotice from "./SecretaryNotice";
import { useFreshMarks } from "./fresh";
import { usePaneScroll } from "./scroll";
import { readTheme, saveTheme, THEME_LABEL, THEME_ORDER } from "./theme";
import Comms from "./Comms";
import RepoSidebar from "./RepoSidebar";
import { carryRepo, repoHref } from "./repo-nav";
import { keepsNotice } from "./save-notice";
const Status = lazy(() => import("./pages/Status")),
  Workspace = lazy(() => import("./pages/Workspace")),
  Decisions = lazy(() => import("./pages/Decisions")),
  Runners = lazy(() => import("./pages/Runners")),
  Operations = lazy(() => import("./pages/Operations")),
  Create = lazy(() => import("./pages/Create")),
  StrategyMap = lazy(() => import("./pages/StrategyMap")),
  Kanban = lazy(() => import("./pages/Kanban")),
  HowTo = lazy(() => import("./pages/HowTo"));
const Mailbox = lazy(() =>
    import("./pages/Records").then((m) => ({ default: m.Mailbox })),
  ),
  Ledger = lazy(() =>
    import("./pages/Records").then((m) => ({ default: m.Ledger })),
  ),
  Runs = lazy(() =>
    import("./pages/Records").then((m) => ({ default: m.Runs })),
  );
// 2026-11-20 실측(운영): 화면을 열면 autopilot/repos(2.7초)·summary(0.8초)가 먼저 나가 session(0.003초)이 그 뒤에 3.5초 줄을 섰고,
// 본문은 session → 화면 코드 → runners 순서로 하나씩 기다렸다. session은 화면을 그리기 전에 먼저 보내고,
// 실행 모델 설정으로 바로 여는 경우에는 그 화면 코드와 runners도 함께 먼저 보낸다(옵션은 아래 useResource·Runners와 같다).
const SESSION_OPTIONS = { pollMs: 0, staleMs: 300_000 };
prime("session", SESSION_OPTIONS);
if (viewOf(new URL(location.href)) === "runner-settings") {
  prime("runners", { remember: true });
  void import("./pages/Runners");
}
const links = [
  ["status", "전체 현황"],
  ["strategy-map", "전략 맵"],
  ["dashboard", "워크·카드"],
  ["decisions", "내 결정"],
  ["runner-settings", "실행 모델 설정"],
  ["mailbox", "우편함"],
  ["ledger", "기록"],
  ["kanban", "칸반"],
  ["how-to", "길잡이"],
  ["runs", "실행 이력"],
  ["operations-flow", "워크 진행 이력"],
  ["work-create", "새 워크"],
  ["card-create", "카드 추가"],
];
const primaryLinks = links.slice(0, 9);
export default function App() {
  const href = useLocation(),
    url = useMemo(() => new URL(href), [href]),
    view = viewOf(url),
    repo = url.searchParams.get("repo") || null,
    section = ["dashboard", "operations-flow", "work-create", "card-create"].includes(view)
      ? "dashboard" : view === "runs" ? "ledger" : view,
    session = useResource<{ token: string; decisionToken?: string; readOnly?: boolean }>("session", SESSION_OPTIONS),
    summary = useResource<Summary>("summary");
  const readOnly = session.data?.readOnly === true;
  const drafts = useRef(new Set<string>()),
    [notice, setNotice] = useState(""),
    [theme, setTheme] = useState(readTheme);
  const mainScroll = usePaneScroll("page:" + view);
  useFreshMarks(view);
  const draft = useCallback((key: string, dirty: boolean) => {
    if (dirty) drafts.current.add(key);
    else drafts.current.delete(key);
  }, []);
  const context = useMemo(
    () => ({ token: session.data?.token || "", decisionToken: session.data?.decisionToken, readOnly, draft, notice: setNotice }),
    [session.data?.token, session.data?.decisionToken, readOnly, draft],
  );
  useEffect(() => setReadOnly(readOnly), [readOnly]);
  useEffect(() => {
    const guard = () =>
      !drafts.current.size ||
      confirm(
        "저장하지 않은 작성 내용이 있습니다. 이동하면 작성 내용을 버립니다. 계속할까요?",
      );
    setNavigationGuard(guard);
    const before = (e: BeforeUnloadEvent) => {
      if (drafts.current.size) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", before);
    return () => {
      setNavigationGuard(() => true);
      window.removeEventListener("beforeunload", before);
    };
  }, []);
  useEffect(() => {
    document.title =
      (links.find(([key]) => key === view)?.[1] || "작업") + " · 카단";
  }, [view]);
  useEffect(() => {
    if (!notice || keepsNotice(notice)) return;
    const timer = setTimeout(() => setNotice(""), 7000);
    return () => clearTimeout(timer);
  }, [notice]);
  const content =
    view === "status" ? (
      <Status url={url} />
    ) : view === "strategy-map" ? (
      <StrategyMap url={url} />
    ) : view === "dashboard" ? (
      <Workspace url={url} />
    ) : view === "decisions" ? (
      <Decisions url={url} />
    ) : view === "mailbox" ? (
      <Mailbox url={url} />
    ) : view === "ledger" ? (
      <Ledger url={url} />
    ) : view === "runs" ? (
      <Runs url={url} />
    ) : view === "kanban" ? (
      <Kanban url={url} />
    ) : view === "how-to" ? (
      <HowTo />
    ) : view === "runner-settings" ? (
      <Runners ready={Boolean(session.data)} />
    ) : view === "operations-flow" ? (
      <Operations url={url} />
    ) : view === "work-create" || view === "card-create" ? (
      <Create kind={view === "work-create" ? "work" : "execution"} />
    ) : (
      <section>
        <h1>화면을 찾을 수 없습니다.</h1>
        <a href="#status">현황으로</a>
      </section>
    );
  return (
    <AppContext value={context}>
      <div
        className="dw-shell"
        data-view={view}
        onClick={(event) => {
          if (
            event.defaultPrevented ||
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          )
            return;
          const anchor = (event.target as Element).closest("a");
          if (!anchor || anchor.target || anchor.hasAttribute("download"))
            return;
          // 고른 저장소는 화면 안 링크로 옮겨도 유지한다. '전체'(data-repo-clear)만 푼다.
          const target = carryRepo(new URL(anchor.href), repo, anchor.hasAttribute("data-repo-clear"));
          if (
            target.origin === location.origin &&
            target.pathname === "/" &&
            !target.searchParams.has("legacy")
          ) {
            event.preventDefault();
            navigate(target);
          }
        }}
      >
        <a
          className="skip-link"
          href="#main-content"
          onClick={(e) => {
            e.stopPropagation();
            e.preventDefault();
            document.getElementById("main-content")?.focus();
          }}
        >
          본문으로 건너뛰기
        </a>
        <header className="dw-top">
          <a className="dw-brand" href={repoHref("#status", repo)}>카단</a>
          <nav id="app-nav" aria-label="주 메뉴">
            {primaryLinks.map(([key, label]) => (
              <a
                key={key}
                href={repoHref(key === "dashboard" ? "/?collection=work#dashboard" : "#" + key, repo)}
                aria-current={section === key ? "page" : undefined}
              >
                <span>{label}</span>
                {key === "decisions" && <span className="dw-decision-count">{typeof summary.data?.decisions === "number" ? <Roll value={summary.data.decisions} /> : "?"}</span>}
              </a>
            ))}
          </nav>
          <button type="button" className="dw-theme" aria-label="화면 테마 바꾸기" onClick={() => {
            const next = THEME_ORDER[(THEME_ORDER.indexOf(theme) + 1) % THEME_ORDER.length];
            saveTheme(next);
            setTheme(next);
          }}>테마: {THEME_LABEL[theme]}</button>
        </header>
        <RepoSidebar url={url} repo={repo} view={view} repos={summary.data?.sidebar} autopilot={summary.data?.autopilot} failed={Boolean(summary.error) && !summary.data?.sidebar} />
        <main id="main-content" tabIndex={-1} {...mainScroll}>
          {(view === "ledger" || view === "runs") && <nav className="record-tabs" aria-label="기록 종류">
            <a href="#ledger" aria-current={view === "ledger" ? "page" : undefined}>활동 기록</a>
            <a href="#runs" aria-current={view === "runs" ? "page" : undefined}>실행 이력</a>
          </nav>}
          <ErrorMessage
            error={session.error}
            retry={() => void session.refresh(true)}
          />
          {notice && (
            <div className="toast" role="status">
              {notice}
              <button onClick={() => setNotice("")}>닫기</button>
            </div>
          )}
          {readOnly && <div className="dw-secretary" role="status">원격 보기(읽기 전용) — 이 화면에서는 보기만 할 수 있습니다.</div>}
          <SecretaryNotice on={summary.data?.secretary} />
          {/* 실행 모델 설정은 session을 기다리지 않고 runners 자료만으로 먼저 그린다(session 전에는 읽기 전용 표). */}
          {!session.data && view !== "runner-settings" ? (
            <Loading />
          ) : (
            <Boundary key={view}>
              <Suspense fallback={<Loading />}>{content}</Suspense>
            </Boundary>
          )}
        </main>
        {theme === "space" && <Comms />}
        <footer>
          <span>실행 코드 {summary.data?.runtime?.commit?.slice(0, 7) || "모름"} · 시작 {time(summary.data?.runtime?.startedAt)}</span>
          <div id="dashboard-freshness" />
        </footer>
      </div>
    </AppContext>
  );
}
class Boundary extends Component<
  { children: ReactNode },
  { error: string | null }
> {
  state: { error: string | null } = { error: null };
  static getDerivedStateFromError(error: Error) {
    return { error: error.message };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(error, info.componentStack);
    dropLastStatus();
    // 재빌드 뒤 옛 탭의 화면 조각 못 읽음이면 한 번 자동으로 새로 읽는다.
    // 상한 안에 또 실패하면 오류와 '다시 읽기'를 그대로 보인다.
    autoReloadChunkError(error.message);
  }
  render() {
    return this.state.error ? (
      <ErrorMessage
        error={"화면을 표시하지 못했습니다: " + this.state.error}
        retry={() => location.reload()}
      />
    ) : (
      this.props.children
    );
  }
}
