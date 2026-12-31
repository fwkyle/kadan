// 감독별 칸반(보기 전용, 1단계). 실행 카드 한 장을 감독 판 하나의 세로 줄 하나에 놓는다.
// 같은 개념을 다시 정의하지 않는다: 막힘은 executionBucket의 stuck(현황 '지금 막힌 것'),
// 열린 결정은 결정 화면과 같은 status==='open', 24시간은 RECENT_MS, 상태 묶음은 statusBucket,
// 판 주인(업무 owner)은 effectiveWorkOwner를 부른 쪽에서 넘긴다. 이 파일은 순수 함수라 파일·시계를 읽지 않는다.
import { isSuperRole, nearestSuper } from "./super-role.mjs";
import { statusBucket, statusLabel } from "./status-labels.mjs";
import { RECENT_MS } from "./dashboard-execution.mjs";
import { workPhases } from "./work-store.mjs";

export const KANBAN_LINES = [
  ["decision", "kyle 확인 필요"],
  ["merge", "머지 요청"],
  ["review", "검수"],
  ["working", "작업중"],
  ["before", "발령 전"],
  ["done", "완료"],
];
// 완료 줄은 최신 몇 건만 보이고 나머지는 개수로 말한다(전체 현황의 접힘 규칙과 같은 크기).
export const DONE_LIMIT = 10;
export const UNLINKED = "미연결";
export const UNKNOWN_REPO = "저장소 모름";

const bareWork = (key) => String(key ?? "").replace(/^work:/, "");
const sinceOf = (row) => row.signalAt || row.at || null;
const time = (value) => (Number.isFinite(Date.parse(value)) ? Date.parse(value) : null);
// 끝난 카드의 완료 줄 시각: 마지막 상태·담당 변경(changedAt)과 실행 신호(signalAt) 중 늦은 것이다. 오늘 닫은 옛 카드는 보이고,
// 제목·본문만 고친 옛 카드(at만 새것)는 다시 올라오지 않는다. 둘 다 모를 때만 at을 쓴다.
// 데이터가 10배면? 행마다 시각 두 개를 비교할 뿐이라 행 수에 비례하고, 원장·이력은 더 읽지 않는다.
const endedSince = (row) => {
  const changed = time(row.changedAt), signal = time(row.signalAt);
  if (changed === null && signal === null) return row.at || null;
  return changed !== null && (signal === null || changed > signal) ? row.changedAt : row.signalAt;
};

// 머지 요청 결정: 열린 결정이고, kyle 앞이고, 질문이나 이유에 GitHub PR 주소가 있다.
// 결정 기록에 따로 필드를 두지 않고 이 세 조건으로만 가른다(우편 글에서 추측하지 않는다).
// 호스트는 github.com 또는 www.github.com(대소문자 무시)이고, `/pull/`은 GitHub처럼 소문자만 받는다.
// 앞은 문장 처음·공백·쉼표·여는 괄호·`<`·따옴표, 또는 바로 붙여 쓴 한글·콜론이다(`PR:https://…`, `저장소/w1:github.com/…`).
// 그 바로 뒤에 http(s)://가 올 수 있다. 번호 뒤에 숫자·영문자가 이어지면 PR 주소가 아니다.
// 왼쪽부터 한 번만 훑으며, PR 주소의 나머지와 그 밖의 주소(`//…`)는 끝까지 건너뛰어 그 안에 든 github.com을 PR로 읽지 않는다.
// 주소는 공백·쉼표·여는 괄호·`<`·따옴표에서 끝난 것으로 본다. 앞을 되짚지 않으므로 시간은 글 길이에 비례한다.
// scheme·호스트만 글자마다 대소문자를 함께 적는다. `(?i:…)`는 Node 24.20에서 앞 갈래(`^|…`)와 함께 쓰면 대문자 주소를 놓친다.
const anyCase = (text) => text.replace(/[a-z]/g, (c) => `[${c}${c.toUpperCase()}]`);
const HOST = `(?:${anyCase("https")}?://)?(?:${anyCase("www")}\\.)?${anyCase("github")}\\.${anyCase("com")}`;
const REST = `[^\\s,([<"']*`;
const ADDRESS = new RegExp(
  `(?:^|[\\s,([<"':\\p{Script=Hangul}])${HOST}/[^\\s/]+/[^\\s/]+/pull/(\\d+)(?![0-9A-Za-z])(?:[/?#]${REST})?|//${REST}`, "gu");
// 글 하나에 든 PR 번호(나온 순서, 중복 포함). 칸반과 오늘 패널이 함께 쓴다.
export const prNumbersIn = (text) => [...text.matchAll(ADDRESS)].flatMap((m) => m[1] ?? []);
export function prNumbers(decision) {
  return [...new Set(prNumbersIn(`${decision?.question ?? ""}\n${decision?.reason ?? ""}`))];
}
export const isMergeRequest = (decision) =>
  decision?.status === "open" && decision.to === "@user" && prNumbers(decision).length > 0;
// PR 표시는 머지 요청으로 판정된 결정에서만 만든다(kyle 앞이 아닌 결정의 주소는 표시하지 않는다).
const prMarks = (list) => [...new Set(list.filter(isMergeRequest).flatMap(prNumbers))].map((n) => ({ kind: "merge", label: `PR #${n}` }));

// 먼저 맞는 줄. 열린 결정 > (끝나지 않은 카드의) 막힘 > 검수 > 작업중 > 발령 전 > 완료.
// 열린 결정은 상태·24시간·완료 상한보다 먼저다. 끝난 카드에 걸려도 kyle 확인 필요에 둔다(2라운드 F1).
// 결정 묶음(buildKanban의 연결 요소)의 결정이 모두 머지 요청(mergeOnly)이면 kyle 확인 필요 대신 머지 요청 줄이다.
export function kanbanLine(row, { decided = false, mergeOnly = false, now = Date.now() } = {}) {
  const bucket = statusBucket(row.state);
  if (decided) return mergeOnly ? "merge" : "decision";
  if (bucket === "end") {
    const at = time(endedSince(row));
    return at !== null && at <= now && now - at <= RECENT_MS ? "done" : null;
  }
  if (row.bucket === "stuck") return "decision";
  if (bucket === "before") return "before";
  const review = row.rallyStep === "review" || row.profile === "reviewer";
  return review && row.state !== "hold" ? "review" : "working";
}

function marksOf(row, { byCard, byWork }) {
  const marks = [];
  // 카드 결정과 업무 결정이 겹치면 두 표시를 모두 보인다(어느 결정이 걸렸는지 숨기지 않는다).
  if (byCard) marks.push({ kind: "decision", label: "결정 대기(카드)" });
  if (byWork) marks.push({ kind: "decision", label: "결정 대기(업무)" });
  if (row.bucket === "stuck") marks.push({ kind: "stuck", label: "막힘" });
  if (row.bucket === "stale") marks.push({ kind: "stale", label: "오래된 미확정" });
  if (row.state === "hold") marks.push({ kind: "hold", label: "일시정지" });
  if (row.state === "archived") marks.push({ kind: "archived", label: "보류" });
  if (row.difficulty === "hard") marks.push({ kind: "hard", label: "어려움" });
  return marks;
}

// rows: 실행 카드 행(model().rows 중 실행) + changedAt(마지막 상태·담당 변경 시각, dashboard/kanban.mjs가 붙인다)
// works: 업무(owner는 이미 현재 책임 감독) · decisions: 결정 목록 또는 null
// hierarchy: 역할 → 상위 역할 · profiles: superProfiles() 결과 또는 null
// lookup: 판에 올리지 않지만 결정의 출처 카드를 찾는 데 쓰는 행(조율 카드 포함). 모르면 rows만 쓴다.
// group: "owner"(기본, 감독별) | "project"(저장소별). 줄·묶음은 판을 나누기 전에 전체에서 정하고, 판 나누기 키만 바꾼다.
// project에서만 카드에 감독 배지(supervisor)와 단계(phase)를 더한다. only: project 보기에서 그 감독 판의 카드만 올린다.
export function buildKanban({ rows = [], works = [], decisions = [], hierarchy = null, profiles = null, now = Date.now(), lookup = rows, group = "owner", only = null }) {
  const project = group === "project";
  const supervisors = new Set(); // project 보기의 감독 고르기 목록(only로 거르기 전 전체)
  const workOf = new Map();
  for (const w of works ?? []) for (const e of w.executions ?? []) workOf.set(e.key, w);
  const open = decisions === null ? [] : decisions.filter((d) => d.status === "open");
  const decidedCards = new Set(open.map((d) => d.card).filter(Boolean));
  const decidedWorks = new Set(open.map((d) => (d.work ? bareWork(d.work) : "")).filter(Boolean));
  const parents = hierarchy && typeof hierarchy === "object" ? new Map(Object.entries(hierarchy)) : null;

  const boards = new Map();
  const boardFor = (owner, repo = "") => {
    const id = project ? repo || UNKNOWN_REPO : owner || UNLINKED;
    if (!boards.has(id)) {
      boards.set(id, {
        owner: project ? null : owner || null,
        label: id,
        super: !project && owner && parents ? nearestSuper(owner, parents, profiles) : null,
        isSuper: Boolean(!project && owner && parents && isSuperRole(owner, parents, profiles)),
        lines: Object.fromEntries(KANBAN_LINES.map(([key]) => [key, []])),
      });
    }
    return boards.get(id);
  };

  // 업무에 열린 결정이 걸렸는데 끝나지 않은 카드가 없으면, 가장 최근 실행 1장을 올려 판에 나타나게 한다.
  const rowsOfWork = new Map();
  for (const row of rows) {
    const w = workOf.get(row.key);
    if (w) rowsOfWork.set(w.key, [...(rowsOfWork.get(w.key) ?? []), row]);
  }
  const elevated = new Set();
  for (const [key, list] of rowsOfWork) {
    if (!decidedWorks.has(bareWork(key)) || list.some((r) => statusBucket(r.state) !== "end")) continue;
    elevated.add([...list].sort((a, b) => (time(sinceOf(b)) ?? 0) - (time(sinceOf(a)) ?? 0))[0].key);
  }

  // 프로젝트별 보기의 배지. 감독 배지는 감독별 보기에서 그 카드가 들어갈 판의 주인이다.
  // 단계는 업무 실행 기록(없으면 카드의 rallyStep)에서 알려진 값만 쓰고, 없으면 만들지 않는다.
  const phaseOf = (work, row) => {
    const phase = work?.executions?.find((e) => e.key === row.key)?.phase ?? row.rallyStep;
    return Object.hasOwn(workPhases, phase) ? phase : null;
  };
  const projectBadges = (owner, phase) => ({
    supervisor: owner || UNLINKED,
    ...(phase ? { phase, phaseLabel: workPhases[phase] } : {}),
  });

  // 카드 한 장에 걸린 열린 결정(카드 결정 + 끌어올려진 업무 결정)
  const attachedOf = (row) => {
    const work = workOf.get(row.key) ?? null;
    const ended = statusBucket(row.state) === "end";
    const workDecided = work !== null && decidedWorks.has(bareWork(work.key)) && (!ended || elevated.has(row.key));
    const byCard = decidedCards.has(row.key);
    const attached = open.filter((d) => d.card === row.key || (workDecided && bareWork(d.work) === bareWork(work.key)));
    return { work, workDecided, byCard, attached };
  };
  // 대신 보이는 카드(업무 자체·출처 카드·자리표시)의 키. 카드에 걸린 결정이면 null.
  const shown = new Set(rows.map((r) => r.key));
  const workByKey = new Map((works ?? []).map((w) => [bareWork(w.key), w]));
  const standKeyOf = (d) => {
    const w = d.work ? workByKey.get(bareWork(d.work)) ?? null : null;
    if (shown.has(d.card) || (w && rowsOfWork.has(w.key))) return null;
    return w ? "work:" + bareWork(w.key) : d.card;
  };
  // 줄은 결정 묶음 단위로 정한다. 한 카드에 함께 걸린 결정들(업무 결정이 여러 카드로 퍼진 것 포함)을 이어 붙인 연결 요소가
  // 한 묶음이다. 묶음의 결정이 모두 머지 요청이면 묶음의 모든 카드가 머지 요청, 하나라도 아니면 모두 kyle 확인 필요다.
  // 그래야 결정 ID 하나가 두 줄에 갈라져 나오지 않는다.
  const parentOf = new Map(open.map((d) => [d.id, d.id]));
  const rootOf = (id) => (parentOf.get(id) === id ? id : (parentOf.set(id, rootOf(parentOf.get(id))), parentOf.get(id)));
  const joinAll = (list) => { for (const d of list) parentOf.set(rootOf(d.id), rootOf(list[0].id)); };
  const standGroups = new Map();
  for (const d of open) {
    const key = standKeyOf(d);
    if (key !== null) standGroups.set(key, [...(standGroups.get(key) ?? []), d]);
  }
  for (const row of rows) joinAll(attachedOf(row).attached);
  for (const list of standGroups.values()) joinAll(list);
  const mergeBundle = new Map();
  for (const d of open) mergeBundle.set(rootOf(d.id), (mergeBundle.get(rootOf(d.id)) ?? true) && isMergeRequest(d));
  const bundleIsMerge = (list) => list.length > 0 && mergeBundle.get(rootOf(list[0].id)) === true;

  for (const row of rows) {
    const { work, workDecided, byCard, attached } = attachedOf(row);
    const decided = byCard || workDecided;
    const line = kanbanLine(row, { decided, mergeOnly: bundleIsMerge(attached), now });
    if (line === null) continue;
    // 판: 연결된 업무의 owner → 담당 역할의 관계표 부모 → 미연결. 조용히 빼지 않는다.
    const parent = row.owner && parents ? parents.get(row.owner) : null;
    const owner = work?.owner || (parent && parent !== "@user" ? parent : null);
    supervisors.add(owner || UNLINKED);
    if (project && only !== null && (owner || UNLINKED) !== only) continue;
    const phase = project ? phaseOf(work, row) : null;
    boardFor(owner, row.repo).lines[line].push({
      key: row.key,
      title: row.title,
      role: row.owner || "",
      repo: row.repo || "",
      board: row.board || "",
      state: row.state,
      stateLabel: statusLabel(row.state),
      healthLabel: row.healthLabel || "",
      ...(row.difficulty === "hard" ? { difficulty: "hard" } : {}),
      workKey: work?.key ?? null,
      workTitle: work?.title ?? null,
      marks: [...marksOf(row, { byCard, byWork: workDecided }), ...prMarks(attached)],
      decisionIds: attached.map((d) => d.id),
      signalAt: row.signalAt || null,
      at: row.at || null,
      since: line === "done" ? endedSince(row) : sinceOf(row),
      ...(project ? projectBadges(owner, phase) : {}),
    });
  }

  // 불변식: 열린 결정은 칸반에 최소 한 장으로 보인다. 위에서 어떤 카드에도 걸리지 않은 결정은 대신 보이는 카드를 만든다.
  //  - 업무가 있으면 업무 자체(제목=업무 제목, 담당=owner, 경과=결정 요청 시각, 판=owner).
  //  - 업무가 없으면 출처 카드(조율 카드 포함)를 카드 판 규칙(관계표 부모 → 미연결)으로. 출처도 못 찾으면 키만 가진 자리표시 카드.
  const lookupByKey = new Map(lookup.map((r) => [r.key, r]));
  const stand = new Map();
  for (const d of open) {
    const key = standKeyOf(d);
    if (key === null) continue;
    const w = d.work ? workByKey.get(bareWork(d.work)) ?? null : null;
    const src = lookupByKey.get(d.card) ?? null;
    if (!stand.has(key)) {
      const parent = src?.owner && parents ? parents.get(src.owner) : null;
      const owner = w ? w.owner || null : parent && parent !== "@user" ? parent : null;
      // 프로젝트 판 키. 업무가 있으면 업무의 repo만 보고(비면 저장소 모름), 업무가 없을 때만 출처 카드의 repo를 본다.
      // 카드 칸(repo)은 main과 같게 출처 카드 값을 그대로 둔다.
      stand.set(key, {
        owner,
        projectRepo: w ? w.repo || "" : src?.repo || "",
        card: {
          key,
          title: w ? w.title || bareWork(w.key) : src?.title || d.card || bareWork(d.work),
          role: w ? w.owner || "" : src?.owner || "",
          repo: src?.repo || "",
          board: src?.board || "",
          state: w ? "work" : src?.state ?? "",
          stateLabel: w ? "업무" : src ? statusLabel(src.state) : "카드 기록 없음",
          healthLabel: "",
          workKey: w?.key ?? null,
          workTitle: w?.title ?? null,
          marks: [{ kind: "decision", label: w ? "결정 대기(업무)" : "결정 대기(카드)" }],
          decisionIds: [],
          signalAt: null,
          at: d.at || null,
          since: d.at || null,
          ...(project ? projectBadges(owner, null) : {}),
        },
        decided: [],
      });
    }
    const entry = stand.get(key);
    entry.card.decisionIds.push(d.id);
    entry.decided.push(d);
    if (time(d.at) !== null && (time(entry.card.since) === null || time(d.at) > time(entry.card.since))) entry.card.since = entry.card.at = d.at;
  }
  for (const { owner, projectRepo, card, decided } of stand.values()) {
    card.marks.push(...prMarks(decided));
    supervisors.add(owner || UNLINKED);
    if (project && only !== null && (owner || UNLINKED) !== only) continue;
    boardFor(owner, projectRepo).lines[bundleIsMerge(decided) ? "merge" : "decision"].push(card);
  }

  const newest = (a, b) => (time(b.since) ?? 0) - (time(a.since) ?? 0);
  const result = [...boards.values()].map((board) => {
    const lines = KANBAN_LINES.map(([key, label]) => {
      const all = board.lines[key].sort(newest);
      const cap = key === "done" ? DONE_LIMIT : Infinity;
      return { key, label, count: all.length, hidden: Math.max(0, all.length - cap), cards: all.slice(0, cap) };
    });
    return { owner: board.owner, label: board.label, super: board.super, isSuper: board.isSuper, lines };
  });
  // 감독(저장소) 이름순, 미연결(저장소 모름)은 맨 아래.
  const last = project ? UNKNOWN_REPO : UNLINKED;
  result.sort((a, b) => (a.label === last) - (b.label === last) || a.label.localeCompare(b.label, "ko"));
  return { group: project ? "project" : "owner", supervisors: [...supervisors].sort((a, b) => a.localeCompare(b, "ko")), boards: result, lines: KANBAN_LINES.map(([key, label]) => ({ key, label })), doneWindowMs: RECENT_MS, doneLimit: DONE_LIMIT };
}
