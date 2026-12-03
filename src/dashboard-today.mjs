// Why: 외부 화면('오늘' 패널)이 60초마다 부르는 목록 창구다(약속: docs/today-panel-api.md "1. 목록 창구").
// 화면 전체 수집을 타지 않고, 바뀐 것만 다시 읽고 다시 계산한다.
//
// 데이터가 10배면?
//  - 변경 없는 조회: 마지막 사건 번호 한 줄 + 세션 목록 한 번. 업무·카드·원장·결정 줄을 읽지 않고 기억한 집계를 쓴다(자료 크기와 무관).
//  - 감시 주기 사건처럼 업무·카드 흐름이 아닌 사건만 붙은 조회: 새 사건 줄만 읽는다. 업무·카드 판독기를 부르지 않고,
//    카드 상태와 범위 집계를 다시 계산하지 않는다. 다만 공용 원장 증분 판독기가 새 줄을 잇느라 기존 원장 배열을
//    새 배열로 복사한다(원장 길이에 비례하는 메모리 복사. docs/dashboard-read-cost.md).
//  - 업무·카드 흐름이 바뀐 조회: 그 종류의 판독기가 마지막 줄 전체(업무 수 또는 카드 수)를 대조하고 바뀐 흐름의 새 사건만 적용한다.
//    그 뒤 카드 상태(카드 수 + 관련 사건 수)와 범위 집계(업무 수 + 카드 수)를 메모리에서 다시 계산한다. 이 구간은 자료에 비례한다.
//  - 처음·DB 파일 교체·10분 안전망: 전체를 읽는다.
import path from 'node:path';
import {databaseIdentity, storageMode, storageSnapshot} from './storage.mjs';
import {readLedgerIncremental} from './ledger-incremental.mjs';
import {ledgerStreams} from './ledger-domains.mjs';
import {createDashboardStoreReader} from './dashboard-store-reader.mjs';
import {createTreeInputCache} from './dashboard-tree-inputs.mjs';
import {DERIVED_MAX_AGE_MS, nextTimeBoundary} from './wall-snapshot-cache.mjs';
import {DecisionStore} from './decisions.mjs';
import {buildTree} from './cli-tree.mjs';
import {buildCardCenter} from './card-center.mjs';
import {executionBucket} from './dashboard-execution.mjs';
// 해소 전 경보로 세지 않는 종류는 대시보드 띠(openAlerts)와 같은 목록을 쓴다.
import {SILENTLY_CLOSED} from './dashboard-band.mjs';
import {effectiveWorkOwnership, turnState} from './handover-state.mjs';
import {workFactsOf} from './work-list-facts.mjs';
import {listFactsClockHigh} from './card-list-facts.mjs';
import {isEnded} from './status-labels.mjs';
import {isUserActor} from './actors.mjs';
import {sessionName} from './cli-basics.mjs';
import {splitQuestion} from './decision-wall.mjs';
// GitHub PR 주소를 알아보는 규칙은 대시보드 칸반과 같은 정규식을 쓴다.
import {PR_URL} from './dashboard-kanban.mjs';
import {createProjectScope} from './today-project-scope.mjs';
import {compareText, executionFacts, stageOf} from './today-stage.mjs';

export const MAX_TODAY_PROJECTS = 64;
export const TODAY_LIMITS = {decisions: 20, turnWaits: 20, open: 100, done: 50, roles: 16, title: 120, text: 220};
const MAX_SCOPES = 8;
const KST_MS = 9 * 3_600_000, DAY_MS = 24 * 3_600_000;
const LEDGER_STREAMS = new Set(['ledger.jsonl', ...Object.values(ledgerStreams)]);
const DECISION_STREAM = 'decisions/events.jsonl';
// sessionName은 남는 글자가 없으면 프로세스를 끝낸다. 그런 역할 이름은 규칙을 거치지 않고 머리말만 붙인다.
const NAME_CHAR = /[\p{L}\p{N}\p{Extended_Pictographic}_]/u;

// 결정의 merge 표시: 사용자에게 보이는 결정 글 전체(질문·이유·선택지·추천)에 GitHub PR 주소가 있는가.
// 칸반의 머지 요청 판정(질문·이유만 본다)과 주소 규칙은 같고 보는 글의 범위만 넓다. 칸마다 따로 견준다
// (칸의 첫 글자가 주소여도 "문장 처음"으로 인정되게).
const mentionsPr = decision => [decision.question, decision.reason, decision.recommendation,
  ...(decision.options ?? [])].some(text => typeof text === 'string' && text.match(PR_URL) !== null);

const bad = message => Object.assign(new Error(message), {status: 400});
// 상한이 N자인 칸: N자를 넘으면 앞 N−1자 + … (합쳐 N자). 글자는 코드 포인트로 센다.
export function cut(value, limit) {
  const chars = [...String(value ?? '')];
  return chars.length > limit ? `${chars.slice(0, limit - 1).join('')}…` : chars.join('');
}
// 시각은 밀리초까지 든 UTC ISO 글자로만 내보낸다. 읽을 수 없는 값은 모름(null)이다.
const iso = value => {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
};
// 정렬: 키가 null이면 오름차순·내림차순 모두 맨 뒤, 같으면 다음 키(글자)의 오름차순.
export function sortBy(items, timeOf, textOf, direction) {
  return [...items].sort((a, b) => {
    const ta = timeOf(a), tb = timeOf(b);
    if (ta !== tb) {
      if (ta === null) return 1;
      if (tb === null) return -1;
      return ta < tb ? -direction : direction;
    }
    return compareText(textOf(a), textOf(b));
  });
}
const sessionOf = role => (NAME_CHAR.test(role) ? sessionName(role) : `kadan-${role}`);
// KST 달력으로 오늘이 시작한 시각(UTC ms). 서버 기계의 시간대를 쓰지 않는다.
export const kstDayStart = time => Math.floor((time + KST_MS) / DAY_MS) * DAY_MS - KST_MS;

export function parseTodayQuery(url) {
  const projects = url.searchParams.getAll('project');
  if (projects.length > MAX_TODAY_PROJECTS) {
    throw bad(`project는 최대 ${MAX_TODAY_PROJECTS}개까지 줄 수 있습니다: ${projects.length}개`);
  }
  if (projects.some(text => !text || !path.isAbsolute(text))) throw bad('project는 절대경로여야 합니다');
  return projects;
}

const emptyBody = (collectedAt, time) => ({
  collectedAt, scope: {projects: []},
  mine: {decisions: {count: 0, items: []}, turnWaits: {count: 0, items: []}, merges: {count: null}},
  attention: {alerts: {count: 0}, stuck: {count: 0}},
  open: {count: 0, items: []}, paused: {count: 0},
  done: doneSection(time, [], []),
});
function doneSection(time, today, previous) {
  const since = kstDayStart(time);
  const part = (start, items) => ({since: new Date(start).toISOString(), count: items.length,
    items: items.slice(0, TODAY_LIMITS.done)});
  return {timeZone: 'Asia/Seoul', today: part(since, today), previous: part(since - DAY_MS, previous)};
}

// 범위(본 저장소 뿌리의 집합) 하나의 집계. 요청 순서·중복과 무관한 값만 든다.
function aggregate({works, center, alerts, decisions, entries, runtimeKnown, roots, scope, time}) {
  const inScope = text => typeof text === 'string' && roots.has(scope.record(text));
  const cardByKey = new Map(center.cards.map(card => [card.key, card]));
  const ownerOf = work => effectiveWorkOwnership(work, entries).owner;
  const workByKey = new Map(), workOfExecution = new Map(), matchedRoots = new Set();
  for (const work of works) {
    workByKey.set(work.key, work);
    for (const link of work.executions) workOfExecution.set(link.key, work.key);
    if (typeof work.repoPath === 'string') {
      const root = scope.record(work.repoPath);
      if (roots.has(root)) matchedRoots.add(root);
    }
  }
  const scoped = works.filter(work => inScope(work.repoPath));
  const linkedCards = work => work.executions.map(link => cardByKey.get(link.key)).filter(Boolean);

  const open = sortBy(scoped.filter(work => work.status === 'open').map(work => {
    const facts = workFactsOf(work), owner = ownerOf(work);
    const steps = work.executions.map(link => ({executionKey: link.key, phase: link.phase, round: Number(link.round),
      ...executionFacts(cardByKey.get(link.key) ?? null), registeredAt: iso(facts.linkedAt?.[link.key])}));
    const {round, stage, showNotes} = stageOf(steps);
    const progress = typeof work.progress === 'string' ? work.progress : '';
    const noteAt = iso(facts.progressChange?.at) ?? iso(work.at);
    const roles = [owner];
    const latestFirst = sortBy(steps, step => (step.registeredAt ? Date.parse(step.registeredAt) : null),
      step => step.executionKey, -1);
    for (const step of latestFirst) if (step.role && !roles.includes(step.role)) roles.push(step.role);
    return {key: work.key, title: work.title, state: 'running', owner, openedAt: iso(facts.opened?.at), round, stage,
      next: cut(work.nextAction, TODAY_LIMITS.text),
      note: showNotes && progress.trim() && noteAt
        ? {text: cut(progress, TODAY_LIMITS.text), at: noteAt, by: facts.progressChange?.by ?? work.by ?? ''} : null,
      roles: roles.slice(0, TODAY_LIMITS.roles).map(role => ({role, session: sessionOf(role)}))};
  }), item => (item.openedAt ? Date.parse(item.openedAt) : null), item => item.key, -1);

  const waits = sortBy(scoped.filter(work => work.status === 'open' && isUserActor(work.turnOwner)
    && turnState(work, linkedCards(work)) === 'current')
    .map(work => ({workKey: work.key, title: work.title, since: iso(work.turnAt)})),
  item => Date.parse(item.since), item => item.workKey, 1);

  const since = kstDayStart(time);
  const closed = sortBy(scoped.filter(work => work.status === 'done')
    .map(work => ({key: work.key, title: work.title, closedAt: iso(workFactsOf(work).ended?.at)}))
    .filter(item => item.closedAt && Date.parse(item.closedAt) >= since - DAY_MS),
  item => Date.parse(item.closedAt), item => item.key, -1);

  // 결정: 결정이 막고 있는 업무가 먼저, 없으면 카드. 둘 다 없거나 찾지 못하면 세지 않는다.
  let mineDecisions = {count: null, items: []};
  if (decisions) {
    const items = [];
    for (const decision of decisions) {
      if (decision.status !== 'open') continue;
      let basis = null, workKey = null;
      if (decision.work) {
        basis = workByKey.get(decision.work)?.repoPath ?? null;workKey = decision.work;
      } else if (decision.card) {
        basis = cardByKey.get(decision.card)?.repoPath ?? null;workKey = workOfExecution.get(decision.card) ?? null;
      }
      if (basis === null || !inScope(basis)) continue;
      items.push({id: decision.id, title: cut(splitQuestion(decision.question)[0], TODAY_LIMITS.title), workKey,
        requestedBy: decision.requestedBy ?? null, at: iso(decision.at),
        merge: decision.to === '@user' && mentionsPr(decision)});
    }
    const sorted = sortBy(items, item => (item.at ? Date.parse(item.at) : null), item => item.id, 1);
    mineDecisions = {count: sorted.length, items: sorted.slice(0, TODAY_LIMITS.decisions)};
  }

  // 경보에는 저장소가 없다: 범위 안의 끝나지 않은 업무의 책임 감독과 끝나지 않은 실행의 담당 역할이 대상이면 센다.
  // 끝나지 않은 실행: 조율 카드는 실행이 아니라 뺀다(막힌 것 수와 경보의 역할 집합이 같은 카드를 본다).
  const live = center.cards.filter(card => card.workType !== 'coordination' && inScope(card.repoPath)
    && !isEnded(card.displayState));
  const roles = new Set([...scoped.filter(work => ['open', 'hold'].includes(work.status)).map(ownerOf),
    ...live.map(card => card.role).filter(Boolean)]);
  let alertCount = 0;
  for (const alert of alerts.values()) {
    if (alert.resolved !== true && !SILENTLY_CLOSED.has(alert.alertKind)
        && (roles.has(alert.role) || roles.has(alert.recipient))) alertCount++;
  }
  const stuck = runtimeKnown
    ? live.filter(card => ['stuck', 'stale'].includes(executionBucket(card, time))).length : null;

  return {matchedRoots,
    sections: {
      mine: {decisions: mineDecisions,
        turnWaits: {count: waits.length, items: waits.slice(0, TODAY_LIMITS.turnWaits)}, merges: {count: null}},
      attention: {alerts: {count: alertCount}, stuck: {count: stuck}},
      open: {count: open.length, items: open.slice(0, TODAY_LIMITS.open)},
      paused: {count: scoped.filter(work => work.status === 'hold').length},
      done: doneSection(time, closed.filter(item => Date.parse(item.closedAt) >= since),
        closed.filter(item => Date.parse(item.closedAt) < since)),
    }};
}

// readCards·readWorks: 대시보드 서버는 요약·프리셋 창구와 같은 카드·업무 기억을 넘긴다. 없으면 자기 증분 읽기를 만든다.
// listSessions: 살아 있는 세션 목록. 읽지 못하면 던져야 한다(빈 목록은 "세션 없음"으로 확인된 것이다).
export function createDashboardTodayReader(home, {
  readCards = createDashboardStoreReader(home, 'cards', {facts: true}).readRows,
  readWorks = createDashboardStoreReader(home, 'works', {facts: true}).readRows,
  readEntries = () => readLedgerIncremental(home),
  readDecisions = () => new DecisionStore(home).list({dashboard: true}),
  listSessions = () => { throw new Error('세션 목록 조회 없음'); },
  treeInputs = createTreeInputCache(), scope = createProjectScope(), now = Date.now,
} = {}) {
  // base: 저장소에서 읽은 재료와 그것을 읽은 사건 번호. 읽기에 실패하면 버린다.
  let base = null, center = null, alertState = null;
  const versions = {works: 0, center: 0, alerts: 0, decisions: 0};
  const scopes = new Map(), refs = {works: undefined, decisions: undefined};
  // gate: 사건 번호 확인 횟수, events: 새 사건을 찾으며 읽은 줄, works·cards·ledger·decisions: 그 판독기를 부른 횟수,
  // centers: 카드 상태를 계산한 횟수, aggregates: 범위 집계를 계산한 횟수. 응답에는 싣지 않는다.
  const stats = {gate: 0, events: 0, full: 0, works: 0, cards: 0, ledger: 0, decisions: 0, centers: 0, aggregates: 0};

  const tryDecisions = () => {
    stats.decisions++;
    try { return readDecisions(); } catch { return null; }
  };
  function readAll(identity, rowid) {
    stats.full++;stats.works++;stats.cards++;stats.ledger++;
    return {identity, rowid, fullAt: now(), works: readWorks(), cards: readCards(), entries: readEntries(),
      decisions: tryDecisions()};
  }
  function sync() {
    if (storageMode(home) === 'none') return readAll('none', 0);
    return storageSnapshot(home, db => {
      const identity = databaseIdentity(home);
      stats.gate++;
      const rowid = db.prepare('SELECT max(rowid) AS v FROM events').get().v ?? 0;
      let next;
      const age = base ? now() - base.fullAt : 0;
      // 시계가 전체 읽기 시각보다 뒤로 가도(age < 0) 전체를 다시 읽는다.
      if (!base || base.identity !== identity || rowid < base.rowid || age < 0 || age >= DERIVED_MAX_AGE_MS) {
        next = readAll(identity, rowid);
      } else if (rowid === base.rowid) {
        // 결정 기록을 읽지 못했던 조회 뒤에는 바뀐 것이 없어도 다시 읽어 본다.
        next = base.decisions === null ? {...base, decisions: tryDecisions()} : base;
      } else {
        // 새 사건이 가리킨 흐름 이름만 모아, 그 종류의 판독기만 부른다.
        const names = new Set();
        for (const row of db.prepare('SELECT stream FROM events WHERE rowid>?').iterate(base.rowid)) {
          stats.events++;names.add(row.stream);
        }
        const touched = kind => [...names].some(name => name.startsWith(`${kind}/`) && name.endsWith('/events.jsonl'));
        next = {...base, rowid};
        if (touched('works')) { stats.works++;next.works = readWorks(); }
        if (touched('cards')) { stats.cards++;next.cards = readCards(); }
        if ([...names].some(name => LEDGER_STREAMS.has(name))) { stats.ledger++;next.entries = readEntries(); }
        if (names.has(DECISION_STREAM) || base.decisions === null) next.decisions = tryDecisions();
      }
      if (databaseIdentity(home) !== identity) throw new Error('조회 중 저장소 파일 교체: 다시 읽어야 합니다');
      return next;
    });
  }
  // 해소 전 경보를 원장에서 이어 센다. 원장 배열이 이어 붙은 것이 아니면(교체·복구) 처음부터 다시 센다.
  function syncAlerts(entries) {
    const appended = alertState && entries.length >= alertState.length
      && (!alertState.length || entries[alertState.length - 1] === alertState.last);
    if (!appended) { alertState = {latest: new Map(), length: 0, last: undefined, broken: false};versions.alerts++; }
    let changed = false;
    for (let i = alertState.length; i < entries.length; i++) {
      const entry = entries[i];
      if (entry?.broken) alertState.broken = true;
      if (entry?.kind === 'alert' && typeof entry.id === 'string' && entry.id) {
        alertState.latest.set(entry.id, entry);changed = true;
      }
    }
    if (changed) versions.alerts++;
    alertState.length = entries.length;alertState.last = entries.at(-1);
    if (alertState.broken) throw new Error('원장 손상: 손상된 줄이 있어 현황을 계산할 수 없습니다');
  }
  // 카드 사실의 "앞날 시각" 목록은 사건을 적용하던 시계 기준이다. 시계가 그 최고점보다 뒤에 있는 동안에는
  // 다음 시각 경계를 믿을 수 없으므로 기억을 쓰지 않고 매번 계산한다(dashboard/shared.mjs의 조각 기억과 같은 규칙).
  const rewound = time => time < listFactsClockHigh();
  function syncCenter(cards, inputs, time) {
    let sessions = null;
    try { sessions = listSessions().filter(item => item.alive !== false); } catch { sessions = null; }
    const runtimeKnown = sessions !== null;
    const aliveBySession = Object.fromEntries((sessions ?? []).map(item => [item.session, item]));
    const aliveKey = JSON.stringify(Object.keys(aliveBySession).sort()
      .map(name => [name, aliveBySession[name].pid ?? null]));
    // 카드 상태는 카드·카드에 닿는 원장 사건·세션 생존이 같으면 같다. 카드에 적힌 다음 시각 경계가 지나면 다시 계산한다.
    // 시계가 앞 계산 시각보다 뒤로 가도 다시 계산한다(지나간 것으로 본 보고·발령 시각이 다시 앞날이 될 수 있다).
    if (!center || center.cards !== cards || center.revision !== inputs.revision || center.runtimeKnown !== runtimeKnown
        || center.aliveKey !== aliveKey || time >= center.boundary || time < center.at || rewound(time)) {
      stats.centers++;versions.center++;
      const tree = buildTree(inputs.entries, aliveBySession, cards);
      const value = buildCardCenter({cards, entries: inputs.entries, tree, runtimeKnown, now: time});
      center = {cards, revision: inputs.revision, runtimeKnown, aliveKey, value, at: time,
        boundary: nextTimeBoundary(value.cards, time) ?? Infinity};
    }
    return {value: center.value, runtimeKnown};
  }

  const read = url => {
    const requested = parseTodayQuery(url), time = now(), collectedAt = new Date(time).toISOString();
    // project가 0개면 저장소를 읽지 않는다. 읽기 실패·원장 손상보다 먼저다.
    if (!requested.length) return emptyBody(collectedAt, time);
    scope.refresh();
    const requestRoots = requested.map(text => scope.request(text));
    const roots = new Set(requestRoots.filter(root => root !== null));
    let data, live, inputs;
    try {
      base = data = sync();
      if (base.works !== refs.works) { refs.works = base.works;versions.works++; }
      if (base.decisions !== refs.decisions) { refs.decisions = base.decisions;versions.decisions++; }
      syncAlerts(data.entries);
      inputs = treeInputs(data.entries);
      live = syncCenter(data.cards, inputs, time);
    } catch (error) {
      base = null;center = null;alertState = null;scopes.clear();refs.works = refs.decisions = undefined;
      throw error;
    }
    // 범위 집계는 사건 번호가 아니라 파생 버전 조합이 같으면 다시 계산하지 않는다(감시 주기 사건 한 줄로는 바뀌지 않는다).
    const setKey = JSON.stringify([...roots].sort(compareText));
    const key = [versions.works, versions.center, versions.alerts, versions.decisions, kstDayStart(time),
      scope.epoch(), setKey].join('|');
    let hit = scopes.get(setKey);
    // 시계가 이 집계를 계산한 시각보다 뒤로 갔을 때도 다시 계산한다.
    if (hit?.key !== key || time < hit.at || rewound(time)) {
      stats.aggregates++;
      hit = {key, at: time, ...aggregate({works: data.works, center: live.value, alerts: alertState.latest,
        decisions: data.decisions, entries: inputs.entries, runtimeKnown: live.runtimeKnown, roots, scope, time})};
    }
    scopes.delete(setKey);scopes.set(setKey, hit);
    for (const old of [...scopes.keys()].slice(0, Math.max(0, scopes.size - MAX_SCOPES))) scopes.delete(old);
    // scope.projects는 요청마다 보낸 순서·중복 그대로 만든다.
    return {collectedAt,
      scope: {projects: requestRoots.map(root => ({
        status: root === null ? 'unresolved' : hit.matchedRoots.has(root) ? 'matched' : 'empty'}))},
      ...hit.sections};
  };
  read.info = () => ({...stats, scopes: scopes.size, paths: scope.info()});
  return read;
}
