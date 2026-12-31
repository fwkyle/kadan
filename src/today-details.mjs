// Why: 오늘 패널 1단계 확장(scope=all, 결정 선택지·머지 검수·원문 단건, 막힘/경보/보류 목록, 저장소 요약, 시스템 상태)의
// 순수 계산과 쿼리 검증을 모아 dashboard-today.mjs 길이를 적정선으로 유지한다.
import path from 'node:path';
import {autopilotState, storedDecideAfterMs} from './autopilot.mjs';
import {ciLineOf, judgeWithDismissal, prHeadOf} from './dashboard/autopilot-view.mjs';
import {HOLD_REASONS} from './dashboard-band.mjs';
import {prNumbers} from './dashboard-kanban.mjs';
import {decisionBodyContent} from './decision-body.mjs';
import {indexCardsByKey, reviewsFromCenter} from './merge-check.mjs';
import {compareText} from './today-stage.mjs';
import {cycleStatus} from './watch-cycle.mjs';

export const PHASE1_LIMITS = {
  alerts: 30,
  stuck: 30,
  paused: 50,
  repos: 64,
  options: 8,
  optionText: 200,
  summary: 180,
  reason: 220,
  shortReason: 160,
};

const bad = message => Object.assign(new Error(message), {status: 400});
const DECISION_ID = /^[^\s\p{Cc}]{1,128}$/u;

export function parseTodayQuery(url, maxProjects = 64) {
  const scopes = url.searchParams.getAll('scope');
  const projects = url.searchParams.getAll('project');
  if (scopes.length > 1) throw bad('scope는 하나만 줄 수 있습니다');
  const scopeParam = scopes[0] ?? null;
  if (scopeParam !== null && scopeParam !== 'all') throw bad('scope는 all만 지원합니다');
  if (scopeParam === 'all' && projects.length > 0) throw bad('scope=all과 project는 함께 쓸 수 없습니다');
  if (projects.length > maxProjects) {
    throw bad(`project는 최대 ${maxProjects}개까지 줄 수 있습니다: ${projects.length}개`);
  }
  if (projects.some(text => !text || !path.isAbsolute(text))) throw bad('project는 절대경로여야 합니다');
  return {mode: scopeParam === 'all' ? 'all' : 'projects', projects};
}

export function parseTodayDecisionQuery(url) {
  const ids = url.searchParams.getAll('id');
  if (ids.length !== 1 || !DECISION_ID.test(ids[0]) || ids[0].startsWith('-')) {
    throw bad('id는 결정 ID 하나여야 합니다');
  }
  return ids[0];
}

// 업무·카드 키의 첫 마디(저장소 이름). 없으면 null.
export function repoNameOf(key) {
  const text = String(key ?? '').replace(/^work:/, '');
  if (!text.includes('/')) return null;
  const head = text.split('/')[0].trim();
  return head || null;
}

// merge-check의 판정을 읽기만 한다. 통과한 검수가 있는데 커밋 없는 changes가 막는 경우만 따로 부른다.
const CHANGES_NO_SHA = 'changes-no-sha', CHANGES_NO_SHA_LABEL = 'SHA 없는 changes가 막는 중';
function matchCode({result, review}) {
  if (result === '검수 SHA 없음' && review?.outcome === 'changes') return CHANGES_NO_SHA;
  if (result === '같음' || result === '같음(기각 있음)') return 'same';
  if (result === '다름') return 'different';
  if (result === '같은 커밋 검수 changes') return 'changes';
  if (result === '모호') return 'ambiguous';
  return null;
}

// 머지 요청 결정 하나의 검수·CI 요약(GitHub 호출 없음).
// home·generationRows(세대 줄을 내는 함수)는 changes를 기각한 기록이 유효한지 볼 때만 쓴다. 없으면 기각을 인정하지 않는다.
// 세대 줄은 처음 필요할 때 한 번만 start·stop을 걸러 머지 요청들이 같이 쓴다(dashboard/autopilot-view.mjs의 mergeContext와 같다).
// onDismissed: 기각으로 통과한 검수 카드를 받는 함수. 집계를 기억하는 쪽이 그 결과 파일을 다시 확인하는 데 쓴다.
export function createMergeInfoBuilder(center, workByKey, {home, generationRows, onDismissed} = {}) {
  let cardsByKey = null, cachedGenerations = null;
  const generations = () => {
    cachedGenerations ??= generationRows().filter(entry => entry?.kind === 'start' || entry?.kind === 'stop');
    return cachedGenerations;
  };
  return (decision, workKey) => {
    const work = workKey ? workByKey.get(String(workKey).replace(/^work:/, '')) : null;
    const head = prHeadOf(decision);
    const base = {
      prs: prNumbers(decision).map(Number).filter(Number.isFinite),
      head,
      ci: ciLineOf(decision),
      ciAt: typeof decision.at === 'string' ? decision.at : null,
    };
    if (!work || !center) {
      return {...base, reviewSha: null, review: 'unknown', match: null, matchLabel: null};
    }
    cardsByKey ??= indexCardsByKey(center.cards);
    const reviews = reviewsFromCenter(center, work, cardsByKey);
    const pass = reviews.find(item => item.outcome === 'pass') ?? null;
    const reviewSha = pass?.sha ?? null;
    const review = !pass ? 'no-pass' : reviewSha ? 'pass' : 'no-sha';
    const judged = head
      ? judgeWithDismissal({reviews, head, work, cardsByKey, home: () => home, generationRows: generations}) : null;
    for (const {execution} of judged?.dismissed ?? []) onDismissed?.(cardsByKey.get(execution));
    const match = judged ? matchCode(judged) : null;
    return {
      ...base,
      reviewSha,
      review,
      match,
      matchLabel: match === CHANGES_NO_SHA ? CHANGES_NO_SHA_LABEL : null,
    };
  };
}

export function buildDecisionItem(decision, {workKey, repo, merge, mergeInfo, title, at, cut, iso}) {
  const options = Array.isArray(decision.options)
    ? decision.options.filter(item => typeof item === 'string' && item.trim())
      .slice(0, PHASE1_LIMITS.options)
      .map(item => cut(item, PHASE1_LIMITS.optionText))
    : [];
  const recommendation = typeof decision.recommendation === 'string' && decision.recommendation.trim()
    ? cut(decision.recommendation, PHASE1_LIMITS.optionText)
    : null;
  const reason = typeof decision.reason === 'string' && decision.reason.trim()
    ? cut(decision.reason.trim(), PHASE1_LIMITS.reason)
    : null;
  const proceeded = decision.proceeded && typeof decision.proceeded === 'object'
    ? {
      at: iso(decision.proceeded.at),
      by: typeof decision.proceeded.by === 'string' ? decision.proceeded.by : '',
      reversible: typeof decision.reversible === 'string' ? cut(decision.reversible, PHASE1_LIMITS.shortReason) : null,
    }
    : null;
  return {
    id: decision.id,
    title,
    workKey,
    requestedBy: decision.requestedBy ?? null,
    at,
    merge,
    revision: Number.isInteger(decision.revision) ? decision.revision : 1,
    repo,
    chat: decision.chat === true,
    options,
    recommendation,
    reason,
    hasBody: Boolean(decision.body),
    proceeded,
    mergeInfo: merge ? mergeInfo : null,
  };
}

function alertSummaryText(alert, cut) {
  const kind = alert.alertKind || '경보';
  if (kind === '훅신뢰') return cut(alert.hookTrustText || 'Stop 훅 신뢰 확인 필요', PHASE1_LIMITS.summary);
  if (kind === '알림밀림') {
    const why = HOLD_REASONS[alert.holdCode] || alert.holdCode || '전달 보류';
    const count = Number.isFinite(alert.holdCount) ? ` ${alert.holdCount}번` : '';
    return cut(`알림 밀림${count} · ${why}`, PHASE1_LIMITS.summary);
  }
  const actor = alert.role || alert.session || '';
  const to = alert.recipient ? ` → ${alert.recipient}` : '';
  return cut(actor ? `${kind} · ${actor}${to}` : `${kind}${to}`, PHASE1_LIMITS.summary);
}

export function buildAlertItem(alert, {workKey, repo, sessionOf, iso, cut}) {
  const role = typeof alert.role === 'string' && alert.role ? alert.role : null;
  const session = typeof alert.session === 'string' && alert.session
    ? alert.session
    : role ? sessionOf(role) : null;
  return {
    id: alert.id,
    kind: alert.alertKind || '',
    role,
    session,
    recipient: typeof alert.recipient === 'string' && alert.recipient ? alert.recipient : null,
    workKey: workKey ?? null,
    repo: repo ?? null,
    summary: alertSummaryText(alert, cut),
    at: iso(alert.t),
  };
}

// states: 끝나지 않은 실행마다 {card, health, bucket}(상태 계산은 부르는 쪽이 카드당 한 번 한다).
export function buildStuckItems(states, {workOfExecution, sessionOf, iso, cut, sortBy}) {
  const rows = [];
  for (const {card, health, bucket} of states) {
    if (bucket !== 'stuck' && bucket !== 'stale') continue;
    const workKey = workOfExecution.get(card.key) ?? null;
    const role = typeof card.role === 'string' && card.role ? card.role : null;
    rows.push({
      executionKey: card.key,
      workKey,
      repo: repoNameOf(workKey ?? card.key),
      title: cut(card.title || card.key, 120),
      role,
      session: role ? sessionOf(role) : null,
      bucket,
      reason: cut(health.healthReason || health.healthLabel || '확인 필요', PHASE1_LIMITS.shortReason),
      since: iso(health.signalAt) ?? iso(card.at),
    });
  }
  const sorted = sortBy(
    rows,
    item => (item.since ? Date.parse(item.since) : null),
    item => item.executionKey,
    1,
  );
  return {count: sorted.length, items: sorted.slice(0, PHASE1_LIMITS.stuck)};
}

export function buildPausedItems(heldWorks, {workViewOf, iso, cut, sortBy}) {
  const rows = heldWorks.map(work => {
    const view = workViewOf(work);
    const reasonText = (typeof work.statusReason === 'string' && work.statusReason.trim())
      || (typeof work.nextAction === 'string' && work.nextAction.trim())
      || '';
    return {
      key: work.key,
      repo: repoNameOf(work.key),
      title: work.title,
      owner: view.owner,
      pausedAt: iso(work.at),
      reason: cut(reasonText, PHASE1_LIMITS.shortReason),
      round: view.round,
      stage: view.stage,
    };
  });
  const sorted = sortBy(
    rows,
    item => (item.pausedAt ? Date.parse(item.pausedAt) : null),
    item => item.key,
    -1,
  );
  return {count: sorted.length, items: sorted.slice(0, PHASE1_LIMITS.paused)};
}

export function buildReposSummary({decisions, alerts, stuck, open, paused}) {
  const map = new Map();
  const touch = repo => {
    const key = repo ?? '';
    if (!map.has(key)) {
      map.set(key, {
        repo: repo ?? null,
        decisions: decisions === null ? null : 0,
        merges: decisions === null ? null : 0,
        alerts: 0,
        stuck: stuck === null ? null : 0,
        open: 0,
        paused: 0,
      });
    }
    return map.get(key);
  };
  for (const item of decisions ?? []) {
    const slot = touch(item.repo);
    slot.decisions += 1;
    if (item.merge) slot.merges += 1;
  }
  for (const item of alerts) touch(item.repo).alerts += 1;
  for (const item of stuck ?? []) touch(item.repo).stuck += 1;
  for (const item of open) touch(item.repo).open += 1;
  for (const item of paused) touch(item.repo).paused += 1;

  const urgency = item => (item.decisions ?? 0) + item.alerts + (item.stuck ?? 0);
  return [...map.values()]
    .sort((a, b) => {
      if (a.repo === null && b.repo !== null) return 1;
      if (a.repo !== null && b.repo === null) return -1;
      const diff = urgency(b) - urgency(a) || b.open - a.open;
      return diff !== 0 ? diff : compareText(a.repo ?? '', b.repo ?? '');
    })
    .slice(0, PHASE1_LIMITS.repos);
}

// 시스템 상태(Autopilot · 비서 · 감시기)의 증분 추적 상태. 원장 끝의 새 줄만 훑는다.
export function createSystemScan() {
  return {length: 0, last: undefined, lastAutopilot: null, lastWatchCycle: null};
}

export function advanceSystemScan(scan, entries) {
  const appended = entries.length >= scan.length
    && (!scan.length || entries[scan.length - 1] === scan.last);
  const start = appended ? scan.length : 0;
  if (!appended) {
    scan.lastAutopilot = null;
    scan.lastWatchCycle = null;
  }
  for (let i = start; i < entries.length; i++) {
    const entry = entries[i];
    if (entry?.kind === 'autopilot') scan.lastAutopilot = entry;
    else if (entry?.kind === 'watch-cycle') scan.lastWatchCycle = entry;
  }
  scan.length = entries.length;
  scan.last = entries.at(-1);
  return scan;
}

const WATCH_LABELS = {
  ok: '감시기 정상',
  stale: '감시기 지연',
  absent: '감시기 꺼짐',
  starting: '감시기 시작 중',
  error: '감시기 오류',
  unknown: '감시기 모름',
};

// 감시기 칸. 현황 화면과 같은 재료(프로세스 목록)와 같은 주기 판정(cycleStatus: 지연을 오류보다 먼저 본다)을 쓴다.
// processes: 이 홈의 감시기 프로세스 목록, null이면 조회 실패(모름), undefined면 넘기지 않은 호출자(세션 이름으로 본다).
function watchStateOf({processes, watchSession, cycle, time}) {
  if (processes === null) return 'unknown';
  if (processes === undefined ? watchSession === false : !processes.length) return 'absent';
  if (processes?.length === 1) return cycleStatus(cycle ? [cycle] : [], processes[0], time).state;
  // 어느 프로세스의 기록인지 가릴 수 없으면(세션만 봄·감시기가 둘) 기록의 pid를 따지지 않고 시각과 결과만 본다.
  const {state} = cycleStatus(cycle ? [{...cycle, pid: 0}] : [], {pid: 0, startedAt: null}, time);
  // 여기서 '시작 중'은 쓸 만한 기록이 없다는 뜻이다. 세션도 못 읽었으면 감시기가 떠 있는지조차 모른다.
  return state === 'starting' && processes === undefined && watchSession === null ? 'unknown' : state;
}

export function buildSystemStatus({scan, aliveBySession, runtimeKnown, watchProcesses, time}) {
  const ap = autopilotState(scan.lastAutopilot ? [scan.lastAutopilot] : [], time);
  const autopilot = ap.on
    ? {
      on: true,
      level: ap.start?.level ?? null,
      since: ap.start?.t ?? null,
      until: ap.start?.until ?? null,
      ...(ap.start?.level === 'full' ? {decideAfterMs: storedDecideAfterMs(ap.start)} : {}),
    }
    : {on: false, level: null, since: null, until: null};

  const secretary = {
    alive: runtimeKnown ? Boolean(aliveBySession['kadan-비서']) : null,
    session: 'kadan-비서',
  };

  const watchSession = runtimeKnown ? Boolean(aliveBySession['kadan-watch']) : null;
  const watchState = watchStateOf({processes: watchProcesses, watchSession, cycle: scan.lastWatchCycle, time});
  return {
    autopilot,
    secretary,
    watch: {state: watchState, label: WATCH_LABELS[watchState]},
  };
}

export function buildTodayDecisionBody(home, decision, collectedAt, iso) {
  const body = decisionBodyContent(home, decision);
  return {
    collectedAt,
    decision: {
      id: decision.id,
      revision: Number.isInteger(decision.revision) ? decision.revision : 1,
      status: decision.status,
      workKey: decision.work || null,
      cardKey: decision.card || null,
      repo: repoNameOf(decision.work || decision.card),
      chat: decision.chat === true,
      requestedBy: decision.requestedBy ?? null,
      at: iso(decision.at),
      question: typeof decision.question === 'string' ? decision.question : '',
      reason: typeof decision.reason === 'string' ? decision.reason : '',
      options: Array.isArray(decision.options) ? decision.options : [],
      recommendation: typeof decision.recommendation === 'string' ? decision.recommendation : null,
      replyTo: typeof decision.replyTo === 'string' && decision.replyTo ? decision.replyTo : null,
      bodyText: typeof body.bodyText === 'string' ? body.bodyText : null,
      bodyError: typeof body.bodyError === 'string' ? body.bodyError : null,
    },
  };
}
