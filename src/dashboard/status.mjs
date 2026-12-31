// 현황 화면과 ?super= 거름망(DS-1-impl: dashboard-api.mjs에서 옮김).
import { showCycleWaits } from "../wait-until.mjs";
import { askRecipient, registeredCenterWorks } from "../center-wall.mjs";
import { isExecution } from "../human-brief.mjs";
import { boardProgressCounts } from "../board-progress.mjs";
import { renderWatchVerdict, renderWatchOverview } from "../watch-overview-wall.mjs";
import { executionBucket, executionHealth } from "../dashboard-execution.mjs";
import { isEnded } from "../status-labels.mjs";
import {
  failureReason,
  recentExecutionEvents,
  staleCleanupRequest,
} from "../dashboard-status.mjs";
import { isWatchRoutine } from "../ledger-table.mjs";
import {
  liveSessions,
  flowSummary,
  openAlerts,
  supervisorSummary,
  roleActivity,
} from "../dashboard-band.mjs";
import { lastRuns } from "./summary.mjs";
import { effectiveWorkOwner, withEffectiveOwner } from "../handover-state.mjs";
import { previousGenerationExecutions, previousGenerationWorks } from "../watch-scope.mjs";
import { isDescendant } from "../hierarchy.mjs";
import { isSuperRole, superProfiles } from "../super-role.mjs";
import { heldRoles } from "../hierarchy-prune.mjs";
import { taskIdentity } from "../task-identity.mjs";
import { nextTimeBoundary } from "../wall-snapshot-cache.mjs";
import { letters, pick, compact, page, pieceFor, earlier, staleBoundary, ledgerEntries, waitingReplies }
  from "./shared.mjs";
import { countWaitingReplies } from "../mailbox-state.mjs";
import { frontStrip } from "./front.mjs";
import { idleRolesSummary } from "../idle-roles-setting.mjs";
import { autopilotStrip, mergeLineInfo, mergeContext } from "./autopilot-view.mjs";
import { sidebarRepos, repoOfRow, repoOfDecision, answeredMergesToday, alertsByRole, alertsOfRepo, unknownRepoDecisions } from "./repo-view.mjs";

// 현황·전략 맵 화면이 읽지 않는 행 칸(gui/src/pages/Status.tsx·StrategyMap.tsx·stopped.ts·strategy-map.ts 기준, 2026-10-14 조사).
// 업무 목록·상세는 자기 주소(workspace·detail)에서 이 칸을 받는다. ?super= 응답은 pick으로 따로 고르므로 영향이 없다.
const UNUSED_ROW_FIELDS = new Set("workKey workType originalTitle stored reportAt modelTitle scope turnReason turnSource flowTitle rallyStep difficulty parentWorkKey workMs workBasis waitMs closeMs reworks modelState reviewLabel".split(" "));
const slimRow = (row) => Object.fromEntries(Object.entries(row).filter(([key]) => !UNUSED_ROW_FIELDS.has(key)));
// 흐름 확인 칸은 앞 20건만 싣고 나머지는 flow-unconfirmed 주소에서 페이지로 받는다.
export const FLOW_PREVIEW = 20;

// 같은 이름을 새 대화가 다시 쓰기 전에 그 이름에 붙은 열린 업무·발령. 놀고 있음 할 일에서는 빠지지만 여기서 건수로 보인다.
// 관계표나 원장을 모르면 null(모름). 새 세대가 넘겨받으려면 기존 재배정·인계 명령을 쓴다(docs/hierarchy.md).
// 입력(관계표·원장 사건·등록된 업무·카드)이 직전과 같으면 다시 계산하지 않는다. 시각은 읽지 않는다. 실패한 계산은 기억하지 않는다.
function previousGenerationItems(snapshot, m) {
  const piece = pieceFor(snapshot);
  if (!m.hierarchy || snapshot.ledgerLines === null) return null;
  try {
    const entries = ledgerEntries(snapshot), registered = registeredCenterWorks(snapshot).works ?? [];
    return piece("previous-generation", [m.hierarchy, entries, entries.length, registered, m.cards], () => {
      const parents = new Map(Object.entries(m.hierarchy));
      const works = registered.map((w) => withEffectiveOwner(w, entries));
      return [...previousGenerationWorks(works, entries, parents, m.cards), ...previousGenerationExecutions(m.cards, entries, parents, works)];
    });
  } catch { return null; }
}
// 카드를 실행 묶음으로 나누는 계산(오래된 미확정 목록·판 진행 수)이 값을 바꾸는 다음 시각.
// (1) 카드에 적힌 시각이 지금보다 뒤였다가 지나는 때(nextTimeBoundary) (2) 확인 필요 실행의 마지막 신호가 24시간이 되는 때.
// (2)는 행(m.rows)의 signalAt으로 구한다. 행이 계산된 뒤(m.builtAt) 카드 시각 경계를 이미 지났으면 행의 신호가 지금 계산과
// 다를 수 있으므로 기억하지 않는다(같은 수집 결과를 cacheSec 동안 다시 쓰는 요청에서만 생긴다).
const bucketTimes = (m) => ({
  until: (now) => {
    const crossed = nextTimeBoundary(m.cards, m.builtAt);
    if (crossed !== null && crossed <= now) return now;
    return earlier(nextTimeBoundary(m.cards, now), staleBoundary(m.rows, now));
  },
});
const previousSummary = (items) => items && ({
  works: items.filter((i) => i.kind === "work").length, executions: items.filter((i) => i.kind === "execution").length, items: items.slice(0, 20),
});

// 일부러 끈 역할: 세션이 없고 마지막 수명 사건이 restart 아닌 stop이다. 역할 나무(cli-tree.mjs buildTree)가 원장을 한 번 훑을 때
// 역할마다 챙긴 값(intendedStop)을 읽기만 한다 — 원장을 다시 훑지 않는다. 세션 상태를 모르면 null.
export function stoppedRoles(center, roles) {
  if (!center?.runtimeKnown) return null;
  return (center.roles ?? []).filter((r) => r.intendedStop === true && r.life?.state !== "alive" && roles.has(r.role))
    .map((r) => r.role).sort((a, b) => a.localeCompare(b, "ko"));
}
// 잠든 역할(kadan sleep): 세션이 없고 마지막 수명 사건이 잠재움 stop이다. 역할 나무가 챙긴 값(sleep)을 읽기만 한다.
// stopped와 달리 지도 역할로 좁히지 않는다. 같은 역할이 stopped에도 그대로 나온다(stopped의 뜻·값은 바꾸지 않는다) —
// 화면이 꺼짐과 잠재움을 가를 때는 이 목록을 먼저 본다. 세션 상태를 모르면 null.
export function sleepingRoles(center) {
  if (!center?.runtimeKnown) return null;
  return (center.roles ?? []).filter((r) => r.sleep && r.life?.state !== "alive")
    .map((r) => r.role).sort((a, b) => a.localeCompare(b, "ko"));
}
// 역할이 든 일(미완료 카드·업무·발령)의 이유. 관계표 정리와 같은 함수(hierarchy-prune.mjs heldRoles)라 기준이 갈리지 않는다.
// 비용: 카드·업무 목록 한 번 + 원장 사건 한 번 훑기. 원장·카드·업무 배열이 직전과 같을 때만 다시 계산하지 않는다 —
// 원장 배열은 사건이 붙을 때마다 새 배열이라, 사건이 계속 붙는 운영에서는 수집마다 다시 계산될 수 있다.
// 가짜 원장 실측(2026-11-26): 사건 14만 건 약 46ms, 10배(140만 건) 약 0.4초·임시 메모리 약 150MB. 운영 원장으로는 재지 않았다.
// 정리와 같은 입력·같은 함수를 지키려고 원장을 미리 거르지 않는다. 원장·업무를 못 읽으면 null.
// 열린 경보도 든 일이다(이유 "열린 경보"). 화면이 받는 경보 미리 보기는 앞 20건뿐이라, 그 밖의 경보만 가진 꺼진 역할이
// 지도에서 빠졌다(검수 exec-61aef215 발견 3). 그래서 열린 경보 전체(allAlerts — 이미 계산한 값이라 원장을 다시 훑지 않는다)로 센다.
// 정리(heldRoles)에는 넣지 않는다: 넣으면 죽음 경보가 열린 죽은 역할을 관계표 정리가 영영 빼지 못한다. 경보를 모르면 null.
function heldReasons(snapshot, ledger, roles, allAlerts) {
  const piece = pieceFor(snapshot);
  const works = registeredCenterWorks(snapshot).works, cards = snapshot.center?.cards;
  if (snapshot.ledgerLines === null || !allAlerts || !Array.isArray(works) || !Array.isArray(cards)) return null;
  try {
    const all = piece("held-roles", [ledger, ledger.length, cards, works],
      () => heldRoles({ displayed: cards, works, entries: ledger, identity: taskIdentity(cards) }));
    const held = Object.fromEntries([...all].filter(([role]) => roles.has(role)));
    for (const alert of allAlerts.items) if (alert.role && roles.has(alert.role) && !(alert.role in held)) held[alert.role] = "열린 경보";
    return held;
  } catch { return null; }
}
// '슈퍼감독에게 묻기'의 받는 사람(유닛 → 받는 사람). 질문을 실제로 보내는 /ask와 같은 함수(center-wall.mjs askRecipient)·같은 프로필
// 기준으로 서버가 정하고, 화면은 이 값을 그대로 쓴다 — 화면이 관계표 위치로 따로 계산하자 실제 받는 사람과 다른 세션을 보고
// 막거나 열었다(검수 exec-61aef215 발견 1). 받는 사람의 생존은 화면이 같은 응답의 live로 본다. 관계표를 모르면 null(/ask도 거부한다).
// 비용: 역할마다 상위 사슬을 한 번 오른다(최대 64단). 원장을 읽지 않는다. 관계표는 한 번만 Map으로 바꿔 모든 역할이 같이 쓴다
// (역할마다 바꾸면 역할 수의 제곱이 든다. 데이터가 10배면? 역할 수에 비례).
function askRecipients(hierarchy, profiles, roles) {
  if (!hierarchy) return null;
  try {
    const parents = new Map(Object.entries(hierarchy));
    return Object.fromEntries([...roles].sort((a, b) => a.localeCompare(b, "ko"))
      .map((role) => [role, askRecipient(role, parents, profiles)]));
  } catch { return null; }
}

// ?super= 이름 확인. 서버(wall.mjs)는 수집하기 전에, statusData는 수집한 자료로 같은 함수를 부른다(문구가 갈리지 않게).
export function assertSuperName(name, hierarchy, profiles) {
  const refuse = (message) => { throw Object.assign(new Error(message), { status: 400 }); };
  if (!hierarchy) refuse("관계표를 읽지 못해 슈퍼감독별로 거를 수 없습니다");
  if (!Object.hasOwn(hierarchy, name) || !isSuperRole(name, hierarchy, profiles))
    refuse(`슈퍼감독(--profile super)으로 시작한 역할이 아님: ${name}`);
}

export function statusData(snapshot, url, stamp, m) {
  // 읽지 못해 건너뛴 결정이 있으면 그 사실을 함께 싣는다(없으면 칸도 없다). ?super= 응답도 같다.
  const base = snapshot.decisionWarning ? { ...stamp, decisionWarning: snapshot.decisionWarning } : stamp;
  const piece = pieceFor(snapshot);
  const recent = recentExecutionEvents(m.cards);
  // 워크 owner는 확정된 역할 인계를 따라 지금 책임 감독으로 센다(옛 감독 이름이면 슈퍼감독별 현황·?super=에서 빠졌다, PR #99 검수 2).
  const currentOwner = new Map((registeredCenterWorks(snapshot).works ?? [])
    .map((w) => [`work:${w.key}`, effectiveWorkOwner(w, ledgerEntries(snapshot))]));
  const statusWorks = m.rows.filter((r) => r.kind === "work").map(compact).map((w) => (currentOwner.has(w.key) ? { ...w, owner: currentOwner.get(w.key) } : w));
  const openDecisions = snapshot.decisionError ? null : (snapshot.decisions || []).filter((d) => d.status === "open");
  // 상단 띠의 나머지 세 질문. 세션 상태·원장을 모르면 null이다(dashboard-band.mjs).
  const live = liveSessions(snapshot.center);
  // 화면에는 최근 20건만 보이지만 슈퍼감독별 묶기는 열린 경보 전부로 센다.
  // 열린 경보·슈퍼감독 프로필·답을 기다리는 질문 수는 원장 사건 배열만 읽는다(시각 없음). 배열이 같으면 다시 훑지 않는다.
  // 상태표 사실로 수집한 snapshot이면 원장 배열 대신 슬림 입력(프로필·든 일)과 경보 id별 마지막 사건 목록을 쓴다.
  const ledger = ledgerEntries(snapshot), alertEntries = snapshot.ledger?.alerts ?? ledger;
  const allAlerts = snapshot.ledgerLines === null ? null
    : piece("open-alerts", [alertEntries, alertEntries.length], () => openAlerts(alertEntries, { limit: Infinity }));
  const alerts = allAlerts && { count: allAlerts.count, items: allAlerts.items.slice(0, 20), byRole: alertsByRole(allAlerts.items) };
  // 경보를 받은 감독이 그 뒤 인계했으면 지금 책임 감독의 몫으로 센다. 화면에 보이는 수신자는 받은 그대로다.
  // 경보가 그대로여도 인계는 뒤에 붙으므로 원장 배열도 열쇠에 넣는다. 원장을 다시 읽지 않고, 10배여도 열린 경보 수 × 확정 인계 수다.
  const holderOf = (a) => effectiveWorkOwner({ owner: a.recipient, at: a.at }, ledger);
  const heldAlerts = allAlerts && piece("held-alerts", [allAlerts, ledger, ledger.length], () => ({ ...allAlerts,
    items: allAlerts.items.map((a) => ({ ...a, recipient: holderOf(a) })) }));
  const received = new Map((allAlerts?.items ?? []).map((a) => [a.id, a]));
  const asReceived = (items) => items.map((a) => received.get(a.id));
  const statusRows = m.rows
    .filter(
      (r) =>
        r.kind !== "work" &&
        isExecution(r) &&
        // 보류(archived)는 진행 전으로 남긴다. HTML 현황·판 막대와 같은 기준(2026-10-05 [kyle]).
        !isEnded(r.state),
    )
    .map((r) =>
      r.bucket === "stuck" || r.bucket === "stale"
        ? { ...r, failureReason: failureReason(m.byKey.get(r.key) || {}) }
        : r,
    )
    .map(compact);
  // 원장을 못 읽으면 프로필을 모르므로 예전 기준(상위가 @user)으로 돌아간다(super-role.mjs).
  const profiles = snapshot.ledgerLines === null ? null
    : piece("super-profiles", [ledger, ledger.length], () => superProfiles(ledger));
  // 꺼진 역할 재료(2026-11-26): 지도·슈퍼감독 줄이 "정상 종료"와 "세션만 사라짐"을 가르는 데 쓴다. 화면은 다시 판정하지 않는다.
  // 대상은 지도에 오를 수 있는 역할(관계표·열린 실행 담당·경보 대상)로 좁힌다 — 원장의 모든 과거 역할을 싣지 않는다.
  const mapRoles = new Set([...Object.keys(m.hierarchy ?? {}), ...statusRows.map((r) => r.owner).filter(Boolean), ...(allAlerts?.items ?? []).map((a) => a.role)]);
  const stopped = stoppedRoles(snapshot.center, mapRoles);
  const sleeping = sleepingRoles(snapshot.center);
  const supervisors = supervisorSummary({ hierarchy: m.hierarchy, rows: statusRows, works: statusWorks, decisions: openDecisions, alerts: heldAlerts, live, profiles, stopped, sleeping });
  // ?super=<역할>: 그 슈퍼감독 몫만. 감독(AI)이 경보를 받고 행동 전에 자기 판의 지금 상태를 작게 읽는 용도(2026-10-05 [kyle]).
  // 사람 화면과 같은 계산을 쓰고, 담당·요청자·수신자를 사슬 끝으로 올려 거른다.
  const previousItems = previousGenerationItems(snapshot, m);
  const superFilter = url.searchParams.get("super");
  if (superFilter) {
    assertSuperName(superFilter, supervisors && m.hierarchy, profiles);
    const parents = new Map(Object.entries(m.hierarchy));
    const item = supervisors.items.find((s) => s.super === superFilter);
    // 요약 목록의 행은 가장 가까운 슈퍼 조상에 한 번만 묶지만, ?super=는 X 자신과 X 아래 전부(하위 슈퍼감독의 몫 포함)를 돌려준다.
    const mine = (role) => isDescendant(role, superFilter, parents);
    const myAlerts = asReceived((heldAlerts?.items ?? []).filter((a) => mine(a.recipient)));
    // 사용자 대기로 뺀 업무도 같은 범위(업무 담당이 이 슈퍼감독 아래)만 싣는다. 다른 판 목록은 내보내지 않는다(PR #254 수정 2).
    const myWorkKeys = new Set(statusWorks.filter((w) => mine(w.owner)).map((w) => String(w.key).replace(/^work:/, "")));
    const myUserTurnWaits = showCycleWaits(snapshot.center?.monitoring?.cycle?.settings?.userTurnWaits).filter((x) => myWorkKeys.has(x.work));
    return {
      ...base,
      super: superFilter,
      supervisor: item,
      // 감독 AI가 경보마다 읽으므로 작게 준다(PR #99 검수 3: 거른 뒤에도 행 32 × 칸 47로 약 81KB였다).
      // 지금 손댈 실행(작업중·막힘)만 판단에 필요한 칸으로, 나머지(오래된 미확정·진행 전·일시정지)는 수만. 결과 대기는 작업중에 합쳐 센다(#102).
      counts: Object.fromEntries(["running", "stuck", "stale", "planned", "hold"].map((b) => [b, statusRows.filter((r) => mine(r.owner) && r.bucket === b).length])),
      rows: statusRows.filter((r) => mine(r.owner) && ["running", "stuck"].includes(r.bucket))
        .map((r) => pick(r, ["key", "title", "owner", "bucket", "healthLabel", "signalAt", "failureReason", "next"])),
      works: statusWorks.filter((w) => mine(w.owner) && ["running", "hold"].includes(w.state))
        .map((w) => ({ ...pick(w, ["key", "title", "owner", "state", "turnLabel", "next"]), ...(w.roundNow && { roundNow: w.roundNow }) })),
      decisions: openDecisions === null ? null : openDecisions.filter((d) => mine(d.requestedBy)),
      userTurnWaits: myUserTurnWaits,
      previousGeneration: previousSummary(previousItems?.filter((i) => mine(i.role)) ?? null),
      alerts: allAlerts === null ? null : { count: myAlerts.length, items: myAlerts.slice(0, 20), byRole: alertsByRole(myAlerts) },
      recent: recent.filter((e) => mine(e.role)).slice(0, 20).map((e) => ({ ...pick(e, ["at", "kind", "label", "role"]), card: pick(e.card, ["key", "title"]) })),
    };
  }
  // ?repo=<저장소>(PR2 사이드 탭): 행·워크·결정·경보·최근·첫 화면 띠를 그 저장소로 거른다. ?super=가 있으면 위에서 이미 돌려줬으므로 무시된다.
  // 사이드 탭 목록(sidebar)은 거르기 전 전체로 만든다(저장소를 고른 뒤에도 다른 저장소로 옮길 수 있어야 한다).
  const repo = url.searchParams.get("repo") || null;
  // ?super= 응답(감독 AI가 경보마다 읽는다)은 held를 쓰지 않으므로 그 반환 뒤에서 계산한다.
  const held = heldReasons(snapshot, ledger, mapRoles, allAlerts);
  // 지도에 오를 수 있는 이름 전부(관계표·열린 실행 담당·경보 대상·살아 있는 역할)에 받는 사람을 싣는다.
  const askTo = askRecipients(m.hierarchy, profiles, new Set([...mapRoles, ...(live ?? []).map((s) => s.role)]));
  const mergeCtx = mergeContext(snapshot);
  const boards = snapshot.center.boards;
  const staleCards = piece("stale-cards", [m.cards, m.rows],
    // 정리 요청 글이 읽는 마지막 신호(signalAt)는 카드에 없고 실행 상태 계산에만 있어 함께 붙인다.
    () => m.cards.filter((c) => isExecution(c) && executionBucket(c) === "stale")
      .map((c) => ({ ...c, ...executionHealth(c) })), bucketTimes(m));
  // 판마다 읽는 것은 그 판의 카드 배열뿐이다(판 객체는 수집마다 새로 만들지만 카드 배열은 카드 상태와 함께 유지된다).
  const boardCounts = piece("board-counts", [m.cards, m.rows, ...boards.map((b) => b.cards)],
    () => boards.map((b) => boardProgressCounts(b, { buckets: true })), bucketTimes(m));
  const sidebar = sidebarRepos({ rows: m.rows, decisions: openDecisions, supervisors });
  const inRepo = (r) => !repo || repoOfRow(r) === repo;
  const repoRows = statusRows.filter(inRepo), repoWorksAll = statusWorks.filter(inRepo);
  const repoDecisions = !repo || openDecisions === null ? openDecisions : openDecisions.filter((d) => repoOfDecision(d) === repo);
  const repoOwners = new Set([...repoRows, ...repoWorksAll].map((r) => r.owner).filter(Boolean));
  const repoAlerts = repo ? alertsOfRepo(heldAlerts, repoOwners) : null;
  // 끝난 워크(done·cancelled) 본문은 싣지 않고 건수만 준다(PR1). 본문이 필요한 호출자는 ?works=all.
  const allWorks = url.searchParams.get("works") === "all";
  const endedWorks = { done: 0, cancelled: 0 };
  const shownWorks = repoWorksAll.filter((w) => {
    if (w.state !== "done" && w.state !== "cancelled") return true;
    endedWorks[w.state] += 1;
    return allWorks;
  });
  return {
    ...base,
    works: shownWorks.map(slimRow),
    endedWorks: { ...endedWorks, total: endedWorks.done + endedWorks.cancelled, included: allWorks },
    // 첫 화면 '내 앞' 띠: 저장소별 결정·머지 요청·막힘 수와 열린 결정 첫 줄.
    front: frontStrip({ decisions: repoDecisions, stoppedRows: repoRows.filter((r) => r.bucket === "stuck" || r.bucket === "stale"), mergeInfo: (d) => mergeLineInfo(snapshot, d, mergeCtx) }),
    // Autopilot 상태 띠(PR3): 이미 읽은 원장 사건·결정만 쓴다(원장 전체를 다시 읽지 않음).
    autopilot: autopilotStrip(snapshot),
    repo,
    sidebar,
    ...unknownRepoDecisions(openDecisions, repo),
    ...(repo ? { repoView: { mergedToday: answeredMergesToday(snapshot.decisionError ? null : snapshot.decisions ?? [], repo) } } : {}),
    cleanupRequest: staleCleanupRequest(staleCards.filter(inRepo)),
    rows: repoRows.map(slimRow),
    resources: snapshot.resources,
    resourceError: snapshot.resourceError,
    processes: snapshot.processes ?? null,
    workError: m.workError,
    // 차례 칸 때문에 사용자 대기로 뺀 업무(최근 감시 주기 기준). 새 키만 더한다(2026-10-23 놀고 있음 PR-1 수정 1).
    userTurnWaits: showCycleWaits(snapshot.center?.monitoring?.cycle?.settings?.userTurnWaits),
    executionCount: m.cards.filter(isExecution).length,
    // 쉬는 역할 정리 후보 수(마지막 실행 기준, 작은 상태 파일 하나만 읽는다). 모르면 null.
    idleCandidates: (() => { try { return idleRolesSummary(snapshot.home).candidates; } catch { return null; } })(),
    waitingQuestions: (() => {
      try {
        if (snapshot.ledger) return waitingReplies(snapshot);
        return piece("waiting-questions", [snapshot.entries, snapshot.entries?.length, snapshot.ledgerLines === null],
          () => countWaitingReplies(letters(snapshot)));
      }
      catch { return null; }
    })(),
    boards: boards.map((b, i) => ({
      name: b.name,
      state: b.state,
      ...boardCounts[i],
      // 끝난 판은 이름과 건수만 보인다(Status.tsx). 감시 영역 HTML은 열린 판에만 싣는다.
      ...(b.state === "done" ? {} : { watchHtml: renderWatchOverview(snapshot.center, b) }),
    })),
    watchHtml: renderWatchVerdict(snapshot.center, {
      runtime: snapshot.runtime,
    }),
    decisions: repoDecisions,
    previousGeneration: previousSummary(previousItems),
    live,
    // 일부러 끈 역할 이름(세션이 없는 역할만)과 역할이 든 일의 이유. 모르면 null — 화면은 모를 때 숨기지 않는다.
    stopped,
    // 잠든 역할 이름(kadan sleep, 세션이 없는 것만). stopped와 겹칠 수 있다. 모르면 null.
    sleeping,
    held,
    // 유닛마다 '슈퍼감독에게 묻기'가 실제로 갈 곳. 관계표를 모르면 null.
    askTo,
    lastRuns: lastRuns(snapshot.center, { hierarchy: m.hierarchy, alerts: allAlerts, sleeping }),
    flow: (({ total, unconfirmed }) => ({ total, unconfirmedCount: unconfirmed.length, unconfirmed: unconfirmed.slice(0, FLOW_PREVIEW) }))(flowSummary(m.reviewFlows)),
    alerts: repo ? repoAlerts && { ...repoAlerts, items: asReceived(repoAlerts.items) } : alerts,
    // 슈퍼감독마다 한 줄(관계표 기준). 관계표를 모르면 null.
    supervisors,
    // 전략 맵이 역할을 슈퍼감독 기지로 묶는 데 쓴다(2026-10-05). 관계표를 모르면 null.
    hierarchy: m.hierarchy ?? null,
    // 담당별 최근 1시간 활동(5분 칸 12개). 활동 그래프 재료(2026-10-07).
    // 사실 경로: 최근 1시간 남짓의 {t, role, by}만 든 목록(감시 정기 기록은 이미 빠져 있다).
    activity: roleActivity(snapshot.ledger?.activity ?? snapshot.entries, { skip: isWatchRoutine }),
    recentCounts: Object.fromEntries(["done", "failed", "send"].map(kind => [kind, recent.filter(event => event.kind === kind).length])),
    recent: recent
      .filter((e) => !repo || (e.card?.key && repoOfDecision({ card: e.card.key }) === repo))
      .slice(0, 50)
      .map((e) => ({
        ...pick(e, ["at", "kind", "label", "role"]),
        card: pick(e.card, ["key", "title"]),
      })),
  };
}

// 흐름 확인 전체 목록(현황 화면의 "나머지" 펼침). 기존 페이지 방식(page)을 쓴다.
export function flowUnconfirmedData(snapshot, url, stamp, m) {
  return { ...stamp, ...page(flowSummary(m.reviewFlows).unconfirmed, url) };
}
