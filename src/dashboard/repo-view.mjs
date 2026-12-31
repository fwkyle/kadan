// 저장소 선택(PR2): status 응답을 `?repo=<저장소>`로 거르고 사이드 탭 재료를 만든다.
// 저장소 키는 카드·워크·결정 키의 첫 마디 하나뿐이다(front.mjs의 repoOfKey). 새 API·GitHub 호출 없음.
import { isMergeRequest, prNumbers } from "../dashboard-kanban.mjs";
import { repoOfKey, UNKNOWN_REPO } from "./front.mjs";

export const repoOfRow = (row) => row.repo || repoOfKey(row.key);
export const repoOfDecision = (d) => repoOfKey(d.card ?? d.work);

// 특정 저장소를 고른 화면에 알릴 '저장소를 알 수 없는 열린 결정' 건수 칸(업무·카드 없는 채팅 결정 등). 그 저장소 목록에는 끼워 넣지 않는다.
// 전체 보기·'저장소 모름' 탭·0건·결정을 못 읽은 때(null)는 칸을 싣지 않는다. 이미 읽은 목록만 센다.
// '저장소 모름' 탭의 현황 목록에는 그 결정이 이미 보인다. 칸반은 업무도 카드도 없는 채팅 결정을 어느 탭에서도 카드로 그리지 않는다.
export function unknownRepoDecisions(decisions, repo) {
  if (!repo || repo === UNKNOWN_REPO) return {};
  const count = (decisions ?? []).filter((d) => d.status === "open" && repoOfDecision(d) === UNKNOWN_REPO).length;
  return count ? { unknownRepoDecisions: count } : {};
}

// 사이드 탭 목록: 행(워크·카드, 끝난 것 포함)과 열린 결정 키의 첫 마디 합집합.
// decisions가 null(결정 기록을 못 읽음)이면 결정·머지 수는 0이 아니라 모름(null)이다.
// 슈퍼감독 이름은 관계표를 아는 경우에 그 저장소 행을 가진 슈퍼감독만 적고, 모르면 null이다(추측 없음).
export function sidebarRepos({ rows, decisions, supervisors }) {
  const map = new Map();
  const slot = (repo) => {
    if (!map.has(repo)) map.set(repo, { repo, decisions: decisions === null ? null : 0, merges: decisions === null ? null : 0, super: null });
    return map.get(repo);
  };
  for (const row of rows) slot(repoOfRow(row));
  for (const d of decisions ?? []) slot(repoOfDecision(d))[isMergeRequest(d) ? "merges" : "decisions"] += 1;
  for (const item of supervisors?.items ?? [])
    for (const repo of item.repos ?? []) {
      const entry = map.get(repo);
      if (entry) entry.super = entry.super ? `${entry.super}, ${item.super}` : item.super;
    }
  return [...map.values()].sort((a, b) =>
    (a.repo === UNKNOWN_REPO) - (b.repo === UNKNOWN_REPO) || a.repo.localeCompare(b.repo, "ko"));
}

const sameDay = (iso, now) => {
  const t = Date.parse(iso);
  return Number.isFinite(t) && new Date(t).toDateString() === new Date(now).toDateString();
};
// '오늘 머지': GitHub를 부르지 않는다. 카단 기록으로 알 수 있는 것은 "오늘 답한 머지 요청 결정"뿐이다(PR 주소가 든 사용자 결정).
export function answeredMergesToday(decisions, repo, now = Date.now()) {
  if (decisions === null) return null;
  return decisions
    .filter((d) => d.status === "answered" && d.to === "@user" && prNumbers(d).length > 0 && repoOfDecision(d) === repo && sameDay(d.answer?.at, now))
    .map((d) => ({ id: d.id, prs: prNumbers(d), at: d.answer.at }));
}

// 역할마다 열린 경보 수. 화면은 경보를 앞 20건만 받으므로, 세는 일은 자르기 전 목록을 가진 서버가 한다(KDN-TODO-494).
// 데이터가 10배면? 이미 모은 열린 경보를 한 번 훑고, 응답은 경보를 가진 역할 수만큼만 는다(원장을 다시 읽지 않는다).
export function alertsByRole(items) {
  const counts = new Map();
  for (const { role } of items) if (role) counts.set(role, (counts.get(role) ?? 0) + 1);
  return Object.fromEntries(counts);
}
// 경보는 저장소 칸이 없다. 그 저장소의 워크·카드를 맡은 역할이 받은 경보만 그 저장소 것으로 본다.
export function alertsOfRepo(allAlerts, owners) {
  if (allAlerts === null) return null;
  const items = allAlerts.items.filter((a) => owners.has(a.role) || owners.has(a.recipient));
  return { count: items.length, items: items.slice(0, 20), byRole: alertsByRole(items) };
}
