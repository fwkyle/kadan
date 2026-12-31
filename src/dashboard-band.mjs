import { isSuperRole, nearestSuper } from "./super-role.mjs";
// 현황 상단 띠의 재료. 다섯 질문(지금 도는가·막혔는가·내 결정이 있는가·흐름대로 가는가·어느 모델인가) 중
// 기존 집계(실행 묶음·결정)가 답하지 못하던 세 가지를 계산한다: 살아 있는 담당과 모델, 흐름 연결 확인, 해소 전 감시 경보.
// 판단에 쓰지 않고 화면 답변용으로만 옮긴다. 모르는 것은 null로 둔다(세션 상태 모름·원장 손상).

// 살아 있는 담당 창과 그 창을 시작할 때 기록한 실행기·모델·강도. center.models는 역할별 최근 start 기록이다.
export function liveSessions(center) {
  if (!center || !center.runtimeKnown) return null;
  const models = center.models || {};
  return (center.roles || [])
    .filter((r) => r.life?.state === "alive")
    .map((r) => {
      const m = models[r.role] || {};
      return {
        role: r.role,
        harness: m.harness || null,
        model: m.model || null,
        effort: m.effort || null,
        pidState: r.life?.pidState || null,
        // 전략 맵 옆 칸의 '다시 띄우기' 세대 표시. 서버가 restart 직전 원장의 최근 start PID와 대조한다.
        recordedPid: r.life?.recordedPid ?? null,
        // 실행 모델 설정 화면의 '값의 출처'가 세는 재료: 이 세션의 역할 프로필과 떠 있는 방식(start 사건에 이미 적힌 칸).
        profile: r.roleProfile ?? null,
        launch: r.launch ?? null,
      };
    })
    .sort((a, b) => a.role.localeCompare(b.role, "ko"));
}

// 검수 흐름 중 연결이 깨진 묶음(라운드 누락·구현/검수 카드 미연결·같은 단계 중복). 집계가 unconfirmed인 묶음이다.
export function flowSummary(reviewFlows) {
  const flows = Array.isArray(reviewFlows) ? reviewFlows : [];
  const unconfirmed = flows
    .filter((flow) => flow.verdict === "unconfirmed")
    .map((flow) => ({ id: flow.id, title: flow.title, label: flow.label, warnings: flow.warnings || [] }));
  return { total: flows.length, unconfirmed };
}

// 슈퍼감독(start를 --profile super로 시작한 역할. 프로필 기록이 없는 옛 역할은 상위가 @user인 역할)마다 한 줄. 사용자가 여러 슈퍼감독에게 위임해도 묻지 않고 진행을 보게
// (2026-10-05 [kyle]). 실행·워크·결정·경보를 담당 역할의 사슬 끝(최상위)으로 묶는다. 관계표를 모르면 null.
// 관계표에 없는 담당의 실행은 unassigned로 세어 사각을 드러낸다. 담당이 아직 없는 실행(진행 전·일시정지)은 관계표 문제가
// 아니므로 unowned로 따로 센다(2026-10-05 실측: 운영 73건 중 72건이 담당 없는 초안이라 등록하라는 안내가 헛걸음이었다).
// 역할에서 가장 가까운 슈퍼감독(자기 자신 포함). 관계표에 없거나 끊기거나 순환이면 null.
// profiles(superProfiles)를 주면 프로필 기준, 없으면 예전 기준이다. 가장 가까운 슈퍼감독을 돌려준다(super-role.mjs).
export function supervisorOf(hierarchy, role, profiles = null) {
  return nearestSuper(role, hierarchy, profiles);
}

// stopped: 일부러 끈 역할 이름 목록(dashboard/status.mjs stoppedRoles). 줄마다 stopped 칸으로 싣는다 — 화면이 "세션 사라짐"과 가른다.
// sleeping: 잠든 역할 이름 목록(sleepingRoles). 줄마다 sleeping 칸으로 싣는다(stopped 칸은 그대로 — 잠든 슈퍼감독은 둘 다 참일 수 있다).
export function supervisorSummary({ hierarchy, rows = [], works = [], decisions = null, alerts = null, live = null, profiles = null, stopped = null, sleeping = null }) {
  if (!hierarchy || typeof hierarchy !== "object") return null;
  const parents = new Map(Object.entries(hierarchy));
  const topOf = (role) => supervisorOf(parents, role, profiles);
  const supers = [...parents.keys()].filter((r) => isSuperRole(r, parents, profiles)).sort((a, b) => a.localeCompare(b, "ko"));
  const bySuper = new Map(supers.map((s) => [s, { super: s, repos: new Set(), running: 0, stuck: 0, openWorks: 0,
    decisions: Array.isArray(decisions) ? 0 : null, alerts: alerts ? 0 : null, lastSignal: null }]));
  let unassigned = 0, unowned = 0;
  for (const row of rows) {
    if (!row.owner) { unowned++; continue; }
    const s = bySuper.get(topOf(row.owner));
    if (!s) { unassigned++; continue; }
    if (row.repo) s.repos.add(row.repo);
    // 결과 대기 실행은 실행 묶음(bucket)에서 이미 작업중(running)으로 온다(2026-10-05 [kyle]).
    if (row.bucket === "running") s.running++;
    else if (row.bucket === "stuck" || row.bucket === "stale") s.stuck++;
    const at = Date.parse(row.signalAt);
    if (Number.isFinite(at) && (!s.lastSignal || at > Date.parse(s.lastSignal))) s.lastSignal = row.signalAt;
  }
  for (const w of works) if (w.state === "running") { const s = bySuper.get(topOf(w.owner)); if (s) s.openWorks++; }
  for (const d of decisions ?? []) { const s = bySuper.get(topOf(d.requestedBy)); if (s) s.decisions++; }
  for (const a of alerts?.items ?? []) { const s = bySuper.get(topOf(a.recipient)); if (s) s.alerts++; }
  const items = [...bySuper.values()].map((s) => {
    const session = live === null ? null : live.find((l) => l.role === s.super) ?? null;
    return { ...s, repos: [...s.repos].sort(), alive: live === null ? null : Boolean(session), model: session?.model ?? null,
      stopped: live !== null && !session && (stopped ?? []).includes(s.super),
      sleeping: live !== null && !session && (sleeping ?? []).includes(s.super) };
  });
  return { items, unassigned, unowned };
}

// 해소 전 감시 경보. 같은 id의 마지막 기록이 resolved가 아니면 열린 경보다(watch-runner seedAlertState와 같은 규칙).
// id가 없는 옛 기록은 복원 재료가 없어 세지 않는다.
// 자원·전달실패 경보는 감시기가 해소 기록을 남기지 않고 조용히 닫는다(deliverResolution의 자원 분기, 해소 루프의
// 전달실패 continue). 원장만 보면 영원히 열린 것으로 보이므로 세지 않는다.
export const SILENTLY_CLOSED = new Set(["자원", "전달실패"]);
// limit은 화면에 보여 줄 항목 수다(count는 전체). 슈퍼감독별 묶기처럼 전부 필요하면 Infinity를 준다.
// 알림밀림 사유 코드를 쉬운 말로. 모르는 코드는 원문만 보인다.
export const HOLD_REASONS = {
  KADAN_HUMAN_ACTIVE: "사람이 방금 입력함", KADAN_HUMAN_ACTIVITY_UNKNOWN: "사람 입력 시각을 알 수 없음",
  // 옛 기록 표시용: 화면 모양 판정을 없앤 2026-10-17 전 원장에 남은 코드다.
  KADAN_PANE_INPUT_PENDING: "입력창에 쓰다 만 글이 있음", KADAN_PANE_INPUT_UNKNOWN: "입력창 상태를 알 수 없음",
  KADAN_PANE_STATE_UNKNOWN: "창 상태를 알 수 없음", KADAN_HERDR_NOT_READY: "입력 대기 상태가 아님",
  KADAN_HERDR_INPUT_UNKNOWN: "입력창 상태를 알 수 없음", KADAN_HERDR_SCROLLED: "과거 기록을 보는 중",
  KADAN_HERDR_BLOCKED: "승인 대기 화면에서 사람 답을 기다리는 중",
  KADAN_HERDR_TRUST_PROMPT: "승인(신뢰) 확인 화면", KADAN_TRUST_PROMPT: "폴더 신뢰 확인 창",
  KADAN_QUESTION_DIALOG: "선택 질문 창에서 사람 답을 기다리는 중",
  KADAN_CHOICE_DIALOG: "선택 창(계정 선택 등)에서 사람 선택을 기다리는 중",
  KADAN_CHOICE_SCREEN_UNREADABLE: "받는 화면을 읽지 못해 선택 창인지 확인 못 함",
  KADAN_PANE_IN_MODE: "복사 모드(스크롤) 중", KADAN_PANE_MODE_UNKNOWN: "복사 모드 여부를 알 수 없음",
};
export function openAlerts(entries, { limit = 20 } = {}) {
  if (!Array.isArray(entries) || entries.some((e) => e?.broken)) return null;
  const latest = new Map();
  for (const e of entries) {
    if (e?.kind !== "alert" || typeof e.id !== "string" || !e.id) continue;
    latest.set(e.id, e);
  }
  const items = [...latest.values()]
    .filter((e) => e.resolved !== true && !SILENTLY_CLOSED.has(e.alertKind))
    .map((e) => ({ id: e.id, kind: e.alertKind || "", level: e.level || "", role: e.role || "", session: e.session || "", recipient: e.recipient || "", at: e.t || "",
      ...(e.alertKind === "훅신뢰" ? { trustState: e.hookTrustState ?? "", trustText: e.hookTrustText ?? "" } : {}),
      ...(e.alertKind === "알림밀림" ? { holdCount: e.holdCount ?? null, holdCode: e.holdCode ?? "", holdReason: HOLD_REASONS[e.holdCode] ?? "", heldSince: e.heldSince ?? "" } : {}) }))
    .sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
  return { count: items.length, items: items.slice(0, limit) };
}

// 담당별 최근 활동(2026-10-07 [kyle] 활동 그래프). 최근 1시간을 5분 칸 12개로 나눠 그 역할이 받거나(role) 한(by) 사건 수를 센다.
// 감시기의 정기 기록은 활동이 아니므로 뺀다. 화면의 작은 선 그래프 재료일 뿐 판단에 쓰지 않는다.
export function roleActivity(entries, { now = Date.now(), buckets = 12, bucketMs = 5 * 60_000, skip = () => false } = {}) {
  const start = now - buckets * bucketMs, out = {};
  const add = (role, slot) => { if (!role || role === 'watch' || role === '사람' || role === '모름') return; (out[role] ??= Array(buckets).fill(0))[slot]++; };
  for (const e of entries ?? []) {
    const t = Date.parse(e?.t);
    if (!Number.isFinite(t) || t < start || t > now || skip(e)) continue;
    const slot = Math.min(buckets - 1, Math.floor((t - start) / bucketMs));
    add(e.role, slot);
    if (e.by !== e.role) add(e.by, slot);
  }
  return out;
}
