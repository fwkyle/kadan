// PR3: Autopilot 상태 띠와 머지 요청 줄 정보. 읽기 전용이다.
// 원장 전체를 다시 읽지 않는다: 대시보드가 이미 증분으로 읽은 snapshot.entries·snapshot.center만 쓴다.
// GitHub를 부르지 않고 카드·온톨로지 파일을 직접 읽지 않는다.
import { autopilotState, storedDecideAfterMs } from "../autopilot.mjs";
import { indexCardsByKey, judgeReviews, reviewsFromCenter } from "../merge-check.mjs";
import { normalizeSha } from "../review-sha.mjs";
import { registeredCenterWorks } from "../center-wall.mjs";
import { prNumbers } from "../dashboard-kanban.mjs";

// 원장 뒤에서부터 마지막 autopilot 사건 하나를 찾는다(복사 없음, watchAutopilotExpiry와 같은 방식).
// autopilotState는 마지막 autopilot 사건만 보므로 그 하나만 넘겨도 결과가 같다.
function lastAutopilotEntry(entries) {
  for (let i = entries.length - 1; i >= 0; i--) if (entries[i]?.kind === "autopilot") return entries[i];
  return null;
}

// Autopilot 상태 띠 재료. on: true/false, 모르면 null(원장·결정 기록을 못 읽음).
export function autopilotStrip(snapshot, now = Date.now()) {
  // 상태표 사실로 수집한 snapshot이면 그 사실이 든 마지막 autopilot 사건 하나를 쓴다(원장 배열 없음).
  if (snapshot.ledgerLines === null || !(snapshot.ledger || Array.isArray(snapshot.entries))) {
    return { on: null, reason: "원장을 읽지 못함" };
  }
  const last = snapshot.ledger ? snapshot.ledger.lastAutopilot : lastAutopilotEntry(snapshot.entries);
  const state = autopilotState(last ? [last] : [], now);
  if (state.on) {
    const s = state.start;
    return { on: true, since: s.t ?? null, until: s.until ?? null, level: s.level ?? null, ...(s.level === "full" ? { decideAfterMs: storedDecideAfterMs(s) } : {}) };
  }
  // 꺼짐. 끝난 기록이 있으면 마지막 시작~끝을 함께 준다(끝 사건이 아직 없는 pending이면 끝 시각만).
  const ended = state.pending
    ? { since: state.start?.t ?? null, endedAt: new Date(state.pending.endedAt).toISOString(), phase: state.pending.phase }
    : last && last.phase !== "on"
      ? { since: last.startedAt ?? null, endedAt: last.endedAt ?? last.t ?? null, phase: last.phase }
      : null;
  return { on: false, last: ended };
}

// ---- 머지 요청 줄 ----
// 업무에 연결된 review 단계 실행 중 낡지 않은 pass·changes 판정(src/merge-check.mjs 순수 함수 공유).
// 카드 목록·원장을 다시 읽지 않고 이미 만든 snapshot.center.cards(Map 1회 색인)로 계산한다.
// 10배 점검: 상주 대시보드 요청 경로다. mergeContext에서 카드 Map을 1회만 만들어 O(N*M) → O(N+M)로 낮춘다.
export function reviewsOfWork(center, work, cardsByKey = null) {
  return reviewsFromCenter(center, work, cardsByKey);
}

// merge-check의 역할별 최신 판정 규칙을 그대로 공유한다.
export function judgeHead(reviews, headSha) {
  return judgeReviews(reviews, headSha).result;
}

// 결정 글에 적힌 PR head: "head: <sha>"·"head SHA <sha>"·"head 커밋: <sha>"·"headRefOid=<sha>" 꼴만. 7~40자리 16진이 아니면 모른다.
// 한글은 \b의 낱말 글자가 아니라 '커밋' 뒤에 \b를 두면 공백·쌍점 앞에서 맞지 않는다. 그래서 \b는 영문 표시 뒤에만 둔다.
const HEAD_PATTERN = /\b(?:head(?:\s*sha)?\b|head\s*커밋|headRefOid\b)[\s:=`'"(]*([0-9a-f]{7,40})\b/i;
export function prHeadOf(decision) {
  const text = `${decision?.question ?? ""}\n${decision?.reason ?? ""}`;
  return normalizeSha(HEAD_PATTERN.exec(text)?.[1]);
}
// 결정 글에 적힌 CI 줄: 'CI'가 든 첫 줄을 그대로(해석하지 않음). 기록 시각과 함께 보이고 현재 상태는 확인하지 않는다.
export function ciLineOf(decision) {
  const text = `${decision?.question ?? ""}\n${decision?.reason ?? ""}`;
  const line = text.split(/\r?\n/).find((l) => /\bCI\b/.test(l));
  return line ? line.trim().slice(0, 160) : null;
}

// 줄에 보일 판정 글. 통과한 검수가 있는데 커밋 없는 changes가 막는 경우만 통과 검수의 커밋 누락과 구분한다(판정은 그대로).
function matchText({ result, review }) {
  return result === "검수 SHA 없음" && review?.outcome === "changes" ? "SHA 없는 changes가 막는 중" : result;
}

// 머지 요청 결정 하나의 줄 정보. work: 결정의 work, 없으면 결정이 걸린 카드를 연결한 업무.
// 연결 업무를 못 찾으면 검수 기록을 모른다고 한다(추측으로 통과를 붙이지 않는다).
export function mergeLineInfo(snapshot, decision, ctx = mergeContext(snapshot)) {
  const workKey = decision.work || ctx.byCard.get(decision.card) || null;
  const work = workKey ? ctx.byKey.get(String(workKey).replace(/^work:/, "")) : null;
  const head = prHeadOf(decision);
  const base = { prs: prNumbers(decision), head, ci: ciLineOf(decision), ciAt: decision.at ?? null };
  if (!work || !snapshot.center) return { ...base, work: workKey ?? null, reviewSha: null, review: "검수 기록 모름", match: null };
  const reviews = reviewsOfWork(snapshot.center, work, ctx.cardsByKey);
  const pass = reviews.find((r) => r.outcome === "pass") ?? null;
  const reviewSha = pass?.sha ?? null;
  const review = !pass ? "검수 pass 없음" : reviewSha ? "pass" : "검수 SHA 없음";
  return { ...base, work: work.key, reviewSha, review, match: head ? matchText(judgeReviews(reviews, head)) : null };
}

// 한 응답 안에서 업무·카드 찾기를 한 번만 만든다.
// cardsByKey는 머지 요청 줄이 실제 연결 업무를 판정할 때만 1회 지연 색인한다(머지 요청 0건 응답 비용 0).
export function mergeContext(snapshot) {
  const works = (() => { try { return registeredCenterWorks(snapshot).works ?? []; } catch { return []; } })();
  const byKey = new Map(works.map((w) => [w.key, w]));
  const byCard = new Map();
  for (const w of works) for (const link of w.executions ?? []) if (!byCard.has(link.key)) byCard.set(link.key, w.key);
  let cachedCardsByKey = null;
  return {
    byKey,
    byCard,
    get cardsByKey() {
      if (!cachedCardsByKey) cachedCardsByKey = indexCardsByKey(snapshot?.center?.cards);
      return cachedCardsByKey;
    },
  };
}
