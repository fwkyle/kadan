// Why: 외부 화면('오늘' 패널)이 60초마다 부르는 목록 창구다(약속: docs/today-panel-api.md "1. 목록 창구").
// 화면 전체 수집을 타지 않고, 바뀐 것만 다시 읽고 다시 계산한다.
//
// 데이터가 10배면?
//  - 변경 없는 조회: 마지막 사건 번호 한 줄 + 세션 목록 한 번 + 감시기 프로세스 목록(ps, 15초 재사용이라 그 안에는 0번).
//    업무·카드·원장·결정 줄을 읽지 않고 기억한 집계를 쓴다(자료 크기와 무관). ps 한 번은 프로세스 수에 비례한다.
//    대시보드 서버는 세션 목록과 ps를 비동기로 함께 기다린다(느려도 다른 요청을 막지 않는다). 업무 창구는 ps를 부르지 않는다.
//  - 감시 주기 사건처럼 업무·카드 흐름이 아닌 사건만 붙은 조회: 새 사건 줄만 읽는다. 업무·카드 판독기를 부르지 않고,
//    카드 상태와 범위 집계를 다시 계산하지 않는다. SQLite 기본 경로는 대시보드 상태표의 새 꼬리 행·바뀐 묶음만 읽는다.
//    저장소 없는 홈·readEntries 주입 옛 경로만 공용 원장 증분 판독기가 기존 원장 배열을 새 배열로 복사한다
//    (원장 길이에 비례하는 메모리 복사. docs/dashboard-read-cost.md).
//  - 업무·카드 흐름이 바뀐 조회: 그 종류의 판독기가 마지막 줄 전체(업무 수 또는 카드 수)를 대조하고 바뀐 흐름의 새 사건만 적용한다.
//    그 뒤 카드 상태(카드 수 + 관련 사건 수)와 범위 집계(업무 수 + 카드 수)를 메모리에서 다시 계산한다. 이 구간은 자료에 비례한다.
//  - 처음·DB 파일 교체·10분 안전망: 전체를 읽는다.
//  - 막힘 → 오래됨(마지막 신호 24시간) 경계: 기억한 집계마다 다음 경계 시각 하나만 들고, 조회는 그 숫자 하나와 견준다
//    (자료 크기와 무관). 경계는 집계할 때 끝나지 않은 카드를 한 번 훑어 구하고, 경계에 닿은 조회만 범위 집계를 다시 한다.
//  - 잠든 역할 앞 답 대기 질문(mine.sleepingQuestions): 원장이 바뀐 조회에서 새로 붙은 줄만 훑어 잠든 역할을 가린다.
//    잠든 역할이 하나도 없거나 감시 주기 줄(순회·범위)만 붙었으면 거기서 끝난다(우편을 보지 않는다). 그 밖에는 답 대기
//    우편 목록을 한 번 만든다. SQLite 기본 경로는 조회 캐시의 우편함 상태(새 우편 행만 적용)를 쓰고, 목록 창구만 계산한다
//    (업무 상세는 만들지 않음). 옛 경로의 우편 투영은 원장 길이에 비례한다(가짜 원장 실측 2026-12-04: 7만 줄 약 29ms,
//    70만 줄 약 330ms. 새 줄 훑기는 0.03ms 아래). 같은 원장 배열이면 투영을 다시 쓴다(mailbox-state.mjs).
import {databaseIdentity, readStream, storageMode, storageSnapshot} from './storage.mjs';
import {readLedgerIncremental} from './ledger-incremental.mjs';
import {readLedger} from './ledger.mjs';
import {ROW, sourceMark, withDashState} from './dashboard-state-store.mjs';
import {nextRevision, SLIM_CHUNK, slimTree, slimTreeInputs, transientTreeInputs, warnFallback}
  from './dashboard-ledger-inputs.mjs';
import {mailboxView, mailWaitingLetters} from './mail-view.mjs';
import {ledgerStreams} from './ledger-domains.mjs';
import {createDashboardStoreReader} from './dashboard-store-reader.mjs';
import {createTreeInputCache} from './dashboard-tree-inputs.mjs';
import {DERIVED_MAX_AGE_MS, nextTimeBoundary} from './wall-snapshot-cache.mjs';
import {DecisionStore, decisionSkipWarning} from './decisions.mjs';
import {buildCardCenter} from './card-center.mjs';
import {executionBucket, executionHealth} from './dashboard-execution.mjs';
import {staleBoundary} from './dashboard/shared.mjs';
// 해소 전 경보로 세지 않는 종류는 대시보드 띠(openAlerts)와 같은 목록을 쓴다.
import {SILENTLY_CLOSED} from './dashboard-band.mjs';
import {effectiveWorkOwner, effectiveWorkOwnership, turnState} from './handover-state.mjs';
import {workFactsOf} from './work-list-facts.mjs';
import {listFactsClockHigh} from './card-list-facts.mjs';
import {isEnded} from './status-labels.mjs';
import {isUserActor} from './actors.mjs';
import {sessionName} from './cli-basics.mjs';
import {splitQuestion} from './decision-wall.mjs';
// GitHub PR 주소를 알아보는 규칙은 대시보드 칸반과 같은 정규식을 쓴다.
import {prNumbersIn} from './dashboard-kanban.mjs';
import {createProjectScope} from './today-project-scope.mjs';
import {readReviewResult} from './review-flow.mjs';
import {compareText, executionEndedAt, executionFacts, stageOf} from './today-stage.mjs';
import {
  advanceSystemScan,
  buildAlertItem,
  buildDecisionItem,
  buildPausedItems,
  buildReposSummary,
  buildStuckItems,
  buildSystemStatus,
  buildTodayDecisionBody,
  createMergeInfoBuilder,
  createSystemScan,
  parseTodayDecisionQuery,
  parseTodayQuery,
  PHASE1_LIMITS,
  repoNameOf,
} from './today-details.mjs';
import {workPhases} from './work-store.mjs';
import {writtenWaiting} from './work-waiting.mjs';
import {answerWaitingLetters, emptySleepScan, isSleepingQuestion, scanSleeping, sleepingQuestions,
  sleepingRolesOf} from './sleeping-questions.mjs';

export const MAX_TODAY_PROJECTS = 64;
const pickSleeping = found => found.map(({role, count, oldestAt, basis}) => ({role, count, oldestAt, basis}));
export const TODAY_LIMITS = {decisions: 20, turnWaits: 20, sleepingQuestions: 20, open: 100, done: 50, roles: 16,
  title: 120, text: 220};
export const MAX_TODAY_NOTES = 100;
const MAX_SCOPES = 8, MAX_HISTORIES = 8;
const KST_MS = 9 * 3_600_000, DAY_MS = 24 * 3_600_000;
export const LEDGER_STREAMS = new Set(['ledger.jsonl', ...Object.values(ledgerStreams)]);
const DECISION_STREAM = 'decisions/events.jsonl';
// 감시기가 주기마다 남기는 일상 줄. 우편 상태·역할 수명과 무관해, 이 줄만 붙은 조회는 잠든 역할 질문을 다시 세지 않는다.
export const WATCH_ROUTINE = new Set(['watch-cycle', 'watch-scope']);
// sessionName은 남는 글자가 없으면 프로세스를 끝낸다. 그런 역할 이름은 규칙을 거치지 않고 머리말만 붙인다.
const NAME_CHAR = /[\p{L}\p{N}\p{Extended_Pictographic}_]/u;

// 결정의 merge 표시: 사용자에게 보이는 결정 글 전체(질문·이유·선택지·추천)에 GitHub PR 주소가 있는가.
// 칸반의 머지 요청 판정(질문·이유만 본다)과 주소 규칙은 같고 보는 글의 범위만 넓다. 칸마다 따로 견준다
// (칸의 첫 글자가 주소여도 "문장 처음"으로 인정되게).
const mentionsPr = decision => [decision.question, decision.reason, decision.recommendation,
  ...(decision.options ?? [])].some(text => typeof text === 'string' && prNumbersIn(text).length > 0);

const bad = message => Object.assign(new Error(message), {status: 400});
const WORK_KEY = /^[\p{L}\p{N}_-]+\/[\p{L}\p{N}_-]+$/u;
const WORK_STATE = {open: 'running', hold: 'hold', done: 'done', cancelled: 'cancelled'};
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

export {parseTodayDecisionQuery, parseTodayQuery};

export function parseTodayWorkQuery(url) {
  const keys = url.searchParams.getAll('work');
  if (keys.length !== 1 || !WORK_KEY.test(keys[0])) throw bad('work는 업무 키(저장소/업무ID) 하나여야 합니다');
  return keys[0];
}

// 두 창구가 같이 쓰는 업무 한 건의 계산: 책임 감독·연 시각·라운드·단계·'왜' 기준·세션 맞대기용 역할.
// 목록의 open.items[]와 라운드 창구의 work가 이 함수 하나에서 나오므로 같은 자료에서 늘 같은 값이다.
function workView(work, cardByKey, ownerOf) {
  const facts = workFactsOf(work), owner = ownerOf(work);
  const steps = work.executions.map(link => {
    const card = cardByKey.get(link.key) ?? null;
    return {executionKey: link.key, phase: link.phase, round: Number(link.round), card,
      ...executionFacts(card), registeredAt: iso(facts.linkedAt?.[link.key])};
  });
  const roles = [owner];
  const latestFirst = sortBy(steps, step => (step.registeredAt ? Date.parse(step.registeredAt) : null),
    step => step.executionKey, -1);
  for (const step of latestFirst) if (step.role && !roles.includes(step.role)) roles.push(step.role);
  return {facts, owner, steps, ...stageOf(steps), openedAt: iso(facts.opened?.at),
    roles: roles.slice(0, TODAY_LIMITS.roles).map(role => ({role, session: sessionOf(role)}))};
}

// 감독 기록(진행 기록 글)에 적힌 실행 ID를 이 업무의 실행 하나에 잇는다.
// 글에서 exec- 뒤에 16진수 글자나 -가 8자 이상 이어진 토막을 왼쪽부터 본다. 토막 바로 앞이 "저장소/"면 전체 주소라
// 저장소가 같은 실행만 후보이고, 아니면 저장소를 보지 않는다. 후보가 정확히 하나인 첫 토막에 잇는다.
// 후보가 없거나 둘 이상인 토막은 건너뛴다(전체 주소가 맞지 않았다고 저장소를 떼고 다시 맞추지 않는다).
const EXECUTION_TOKEN = /(?:([\p{L}\p{N}_-]+)\/)?(exec-[0-9a-f-]{8,})/gu;
export function matchNote(text, executions) {
  for (const [, repo, token] of text.matchAll(EXECUTION_TOKEN)) {
    const hits = executions.filter(link => {
      const [linkRepo, id] = link.key.split('/');
      return (repo === undefined || linkRepo === repo) && id.startsWith(token);
    });
    if (hits.length === 1) return {link: 'matched', executionKey: hits[0].key, round: Number(hits[0].round)};
  }
  return {link: 'none', executionKey: null, round: null};
}
// 감독 기록이 되는 줄: 업무 이력에서 진행 기록 글이 직전 줄과 달라졌고 비어 있지 않은 줄. at 오름차순(같으면 이력 순서).
// 시각을 읽을 수 없는 줄(at이 null)은 맨 뒤다.
export function notesOf(history, executions) {
  const notes = [];
  let previous = '';
  for (const row of history) {
    const text = typeof row.progress === 'string' ? row.progress : '';
    if (text !== previous && text.trim()) {
      notes.push({at: iso(row.at), by: row.by ?? '', text, ...matchNote(text, executions)});
    }
    previous = text;
  }
  const order = note => (note.at === null ? Infinity : Date.parse(note.at));
  return notes.map((note, index) => [note, index])
    .sort(([a, i], [b, j]) => (order(a) === order(b) ? i - j : order(a) < order(b) ? -1 : 1)).map(([note]) => note);
}
// endedAt − registeredAt. 둘 중 하나를 모르거나 끝난 뒤에 연결한 실행(음수)이면 null이다.
export function durationOf(registeredAt, endedAt) {
  if (registeredAt === null || endedAt === null) return null;
  const length = Date.parse(endedAt) - Date.parse(registeredAt);
  return length >= 0 ? length : null;
}
// 열린 업무가 기다리는 것 한 칸 {kind, label, since} | null. 우선순위: 열린 결정(user-answer) > 감독이 적은 값 > 내 차례(user-turn).
// 새 원장·결정 읽기는 없다: 이미 읽은 업무·카드·결정만 쓴다. 열린 업무가 아니면 null이다.
export const TURN_LABEL = '내 차례';
// mine.turnWaits와 같은 조건(열린 업무, 차례 칸이 사용자, 기록이 현재)이다. 두 곳이 같은 함수를 쓴다.
const isUserTurn = (work, cards) => work.status === 'open' && isUserActor(work.turnOwner)
  && turnState(work, cards) === 'current';
// 열린 결정 색인: 결정 목록을 한 번 훑어 업무 키·카드 키별 묶음을 만든다. 결정이 어느 업무에 걸리는지는 mine.decisions와 같다
// (업무 칸이 먼저, 없으면 카드의 실행 연결). 돌려주는 함수는 업무 하나의 가장 오래된 열린 결정을 user-answer 값으로 준다.
// 그 업무의 후보(업무에 건 결정 + 그 업무의 실행 카드에 건 결정)만 훑는다: 비용은 그 업무의 결정 수에 비례하고 결정 총수와 무관하다.
// 목록을 못 읽었으면(decisions null) 늘 null이다. 프로젝트 거르기는 하지 않는다: 업무가 보이는 곳에서 그 업무의 결정은 늘 센다.
// scan(n): 후보를 n건 훑었다는 계측 호출이다.
export function answerIndex(decisions, scan = () => {}) {
  const byWork = new Map(), byCard = new Map();
  for (const decision of decisions ?? []) {
    if (decision.status !== 'open') continue;
    const map = decision.work ? byWork : byCard, key = decision.work || decision.card;
    if (!key) continue;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(decision);
  }
  return work => {
    const found = [...(byWork.get(work.key) ?? []), ...work.executions.flatMap(link => byCard.get(link.key) ?? [])];
    scan(found.length);
    if (!found.length) return null;
    const [oldest] = sortBy(found.map(decision => ({id: decision.id, since: iso(decision.at),
      label: cut(splitQuestion(decision.question)[0], TODAY_LIMITS.title)})),
    item => (item.since ? Date.parse(item.since) : null), item => item.id, 1);
    return {kind: 'user-answer', label: oldest.label, since: oldest.since};
  };
}
// answerFor: answerIndex가 돌려준 함수. 열린 업무가 아니면 부르지 않는다.
function waitingOf(work, answerFor, cardsOf) {
  if (work.status !== 'open') return null;
  const written = writtenWaiting(work);
  return answerFor(work) ?? (written && {...written, label: cut(written.label, TODAY_LIMITS.title)})
    ?? (isUserTurn(work, cardsOf()) ? {kind: 'user-turn', label: TURN_LABEL, since: iso(work.turnAt)} : null);
}
// 라운드 창구의 본문(collectedAt·notes 제외). view는 workView의 결과, waiting은 waitingOf의 값이다.
function workBody(work, view, waiting) {
  const rounds = new Map();
  for (const step of view.steps) {
    const ended = executionEndedAt(step.card);
    const endedAt = ended === null ? null : new Date(ended).toISOString();
    const phase = Object.hasOwn(workPhases, step.phase) ? step.phase : 'other';
    if (!rounds.has(step.round)) rounds.set(step.round, []);
    rounds.get(step.round).push({executionKey: step.executionKey, phase, phaseLabel: workPhases[phase], role: step.role,
      state: step.card ? step.card.displayState : 'unknown', result: step.result, outcome: step.outcome,
      registeredAt: step.registeredAt, endedAt, durationMs: durationOf(step.registeredAt, endedAt)});
  }
  return {
    work: {key: work.key, title: work.title, state: WORK_STATE[work.status] ?? work.status, owner: view.owner,
      openedAt: view.openedAt, closedAt: ['done', 'cancelled'].includes(work.status) ? iso(view.facts.ended?.at) : null,
      round: view.round, stage: view.stage, executionCount: work.executions.length, roles: view.roles, waiting},
    showNotes: view.showNotes,
    rounds: [...rounds.keys()].sort((a, b) => a - b).map(number => ({number,
      steps: sortBy(rounds.get(number), step => (step.registeredAt ? Date.parse(step.registeredAt) : null),
        step => step.executionKey, 1)})),
  };
}

const emptyBody = (collectedAt, time) => ({
  collectedAt,
  scope: {mode: 'projects', projects: []},
  repos: [],
  system: null,
  mine: {
    decisions: {count: 0, items: []},
    turnWaits: {count: 0, items: []},
    merges: {count: 0},
    sleepingQuestions: {count: 0, items: []},
  },
  attention: {alerts: {count: 0, items: []}, stuck: {count: 0, items: []}},
  open: {count: 0, items: []},
  paused: {count: 0, items: []},
  done: doneSection(time, [], []),
});
function doneSection(time, today, previous) {
  const since = kstDayStart(time);
  const part = (start, items) => ({since: new Date(start).toISOString(), count: items.length,
    items: items.slice(0, TODAY_LIMITS.done)});
  return {timeZone: 'Asia/Seoul', today: part(since, today), previous: part(since - DAY_MS, previous)};
}

// 범위(본 저장소 뿌리의 집합 또는 전체) 하나의 집계. 요청 순서·중복과 무관한 값만 든다.
// sleeping: 잠든 역할 앞 답 대기 질문 [{role, count, oldestAt, basis}]. 우편 상태를 읽지 못했으면 null(모름).
function aggregate({home, works, center, alerts, decisions, answerFor, entries, runtimeKnown, roots, allScope, scope,
  time, sleeping}) {
  const inScope = text => allScope || (typeof text === 'string' && roots.has(scope.record(text)));
  const cardByKey = new Map(center.cards.map(card => [card.key, card]));
  const ownerOf = work => effectiveWorkOwnership(work, entries).owner;
  const workViewOf = work => workView(work, cardByKey, ownerOf);
  const workByKey = new Map(), workOfExecution = new Map(), matchedRoots = new Set();
  for (const work of works) {
    workByKey.set(work.key, work);
    for (const link of work.executions) workOfExecution.set(link.key, work.key);
    if (!allScope && typeof work.repoPath === 'string') {
      const root = scope.record(work.repoPath);
      if (roots.has(root)) matchedRoots.add(root);
    }
  }
  const scoped = allScope ? works : works.filter(work => inScope(work.repoPath));
  const linkedCards = work => work.executions.map(link => cardByKey.get(link.key)).filter(Boolean);

  const open = sortBy(scoped.filter(work => work.status === 'open').map(work => {
    const {facts, owner, openedAt, round, stage, showNotes, roles} = workViewOf(work);
    const progress = typeof work.progress === 'string' ? work.progress : '';
    const noteAt = iso(facts.progressChange?.at) ?? iso(work.at);
    return {key: work.key, repo: repoNameOf(work.key), title: work.title, state: 'running', owner, openedAt, round,
      stage, next: cut(work.nextAction, TODAY_LIMITS.text),
      waiting: waitingOf(work, answerFor, () => linkedCards(work)),
      note: showNotes && progress.trim() && noteAt
        ? {text: cut(progress, TODAY_LIMITS.text), at: noteAt, by: facts.progressChange?.by ?? work.by ?? ''} : null,
      roles};
  }), item => (item.openedAt ? Date.parse(item.openedAt) : null), item => item.key, -1);

  const paused = buildPausedItems(scoped.filter(work => work.status === 'hold'), {workViewOf, iso, cut, sortBy});

  const waits = sortBy(scoped.filter(work => isUserTurn(work, linkedCards(work)))
    .map(work => ({workKey: work.key, title: work.title, since: iso(work.turnAt)})),
  item => Date.parse(item.since), item => item.workKey, 1);

  const since = kstDayStart(time);
  const closed = sortBy(scoped.filter(work => work.status === 'done')
    .map(work => ({key: work.key, title: work.title, closedAt: iso(workFactsOf(work).ended?.at)}))
    .filter(item => item.closedAt && Date.parse(item.closedAt) >= since - DAY_MS),
  item => Date.parse(item.closedAt), item => item.key, -1);

  // 결정: project 모드에서는 결정이 막고 있는 업무→카드 순으로 경로를 맞춘다.
  // scope=all에서는 업무·카드 없는 채팅 결정도 포함한다.
  let mineDecisions = {count: null, items: []}, mineMerges = {count: null}, allDecisionRows = null;
  const dismissedReviews = []; // 기각으로 통과한 검수 카드. 이 집계를 다시 쓰기 전에 결과 파일을 확인한다.
  if (decisions) {
    const mergeInfoOf = createMergeInfoBuilder(center, workByKey, {home, generationRows: () => entries,
      onDismissed: card => dismissedReviews.push(card)});
    const items = [];
    for (const decision of decisions) {
      if (decision.status !== 'open') continue;
      let basis = null, workKey = null;
      if (decision.work) {
        basis = workByKey.get(decision.work)?.repoPath ?? null;workKey = decision.work;
      } else if (decision.card) {
        basis = cardByKey.get(decision.card)?.repoPath ?? null;workKey = workOfExecution.get(decision.card) ?? null;
      }
      if (!allScope && (basis === null || !inScope(basis))) continue;
      const repo = repoNameOf(workKey ?? decision.card);
      const merge = decision.to === '@user' && mentionsPr(decision);
      const mergeInfo = merge ? mergeInfoOf(decision, workKey) : null;
      items.push(buildDecisionItem(decision, {
        workKey, repo, merge, mergeInfo,
        title: cut(splitQuestion(decision.question)[0], TODAY_LIMITS.title),
        at: iso(decision.at), cut, iso,
      }));
    }
    allDecisionRows = sortBy(items, item => (item.at ? Date.parse(item.at) : null), item => item.id, 1);
    mineDecisions = {count: allDecisionRows.length, items: allDecisionRows.slice(0, TODAY_LIMITS.decisions)};
    mineMerges = {count: allDecisionRows.filter(item => item.merge).length};
  }

  // 경보에는 저장소가 없다: 범위 안의 끝나지 않은 업무의 책임 감독과 끝나지 않은 실행의 담당 역할로 거른다(scope=all은 전체).
  const live = center.cards.filter(card => card.workType !== 'coordination' && inScope(card.repoPath)
    && !isEnded(card.displayState));
  const roleContext = new Map();
  for (const work of scoped) {
    if (!['open', 'hold'].includes(work.status)) continue;
    const owner = ownerOf(work);
    if (owner && !roleContext.has(owner)) roleContext.set(owner, {workKey: work.key, repo: repoNameOf(work.key)});
  }
  for (const card of live) {
    if (!card.role) continue;
    const wk = workOfExecution.get(card.key) ?? null;
    if (!roleContext.has(card.role)) roleContext.set(card.role, {workKey: wk, repo: repoNameOf(wk ?? card.key)});
  }
  // 경보를 받은 감독이 그 뒤 인계했으면 지금 책임 감독의 몫이다(현황 화면 dashboard/status.mjs의 holderOf와 같은 기준).
  // 여기 경보는 원장 원문이라 시각이 t다. 화면에 보이는 수신자는 받은 그대로다. 10배여도 열린 경보 수 × 확정 인계 수다.
  const holderOf = alert => effectiveWorkOwner({owner: alert.recipient, at: alert.t}, entries);
  const alertRowsRaw = [];
  for (const alert of alerts.values()) {
    if (alert.resolved === true || SILENTLY_CLOSED.has(alert.alertKind)) continue;
    const found = roleContext.get(alert.role) ?? roleContext.get(holderOf(alert));
    if (!allScope && !found) continue;
    const ctx = found ?? {workKey: null, repo: null};
    alertRowsRaw.push(buildAlertItem(alert, {workKey: ctx.workKey, repo: ctx.repo, sessionOf, iso, cut}));
  }
  const alertRows = sortBy(alertRowsRaw, item => (item.at ? Date.parse(item.at) : null), item => item.id, -1);
  // 실행 상태는 카드마다 한 번만 계산해 막힘 목록·저장소별 수·다음 경계가 같이 쓴다. 세션 상태를 모르면 계산하지 않는다.
  const states = runtimeKnown ? live.map(card => {
    const health = executionHealth(card, time);
    return {card, health, bucket: executionBucket({...card, ...health}, time)};
  }) : null;
  const stuckResult = states
    ? buildStuckItems(states, {workOfExecution, sessionOf, iso, cut, sortBy})
    : {count: null, items: []};
  // repos 요약에는 잘리지 않은 전체 보류·막힘을 센다.
  const stuckForRepos = states
    ? states.filter(({bucket}) => ['stuck', 'stale'].includes(bucket))
      .map(({card}) => ({repo: repoNameOf(workOfExecution.get(card.key) ?? card.key)}))
    : null;
  const pausedForRepos = scoped.filter(work => work.status === 'hold').map(work => ({repo: repoNameOf(work.key)}));
  const repos = buildReposSummary({
    decisions: allDecisionRows,
    alerts: alertRows,
    stuck: stuckForRepos,
    open,
    paused: pausedForRepos,
  });

  // 잠든 역할 앞 답 대기 질문: 그 역할의 경로가 범위 안일 때만 센다(scope=all은 전체).
  let sleepingQuestions = {count: null, items: []};
  if (sleeping) {
    const rows = sortBy(allScope ? sleeping : sleeping.filter(item => inScope(item.basis)),
      item => (item.oldestAt ? Date.parse(item.oldestAt) : null), item => item.role, 1)
      .map(({role, count, oldestAt}) => ({role, count, oldestAt}));
    sleepingQuestions = {count: rows.reduce((sum, item) => sum + item.count, 0),
      items: rows.slice(0, TODAY_LIMITS.sleepingQuestions)};
  }

  // 막힘이 오래됨으로 바뀌는 다음 시각. 화면에 싣는 30건이 아니라 범위 안 전부에서 구한다. 세션 상태를 모르면 묶음을 세지 않는다.
  const staleAt = (states ? staleBoundary(states.map(({health}) => health), time) : null) ?? Infinity;

  return {matchedRoots, staleAt, dismissedReviews,
    sections: {
      repos,
      mine: {decisions: mineDecisions,
        turnWaits: {count: waits.length, items: waits.slice(0, TODAY_LIMITS.turnWaits)}, merges: mineMerges,
        sleepingQuestions},
      attention: {alerts: {count: alertRows.length, items: alertRows.slice(0, PHASE1_LIMITS.alerts)},
        stuck: stuckResult},
      open: {count: open.length, items: open.slice(0, TODAY_LIMITS.open)},
      paused,
      done: doneSection(time, closed.filter(item => Date.parse(item.closedAt) >= since),
        closed.filter(item => Date.parse(item.closedAt) < since)),
    }};
}

// readCards·readWorks: 대시보드 서버는 요약·프리셋 창구와 같은 카드·업무 기억을 넘긴다. 없으면 자기 증분 읽기를 만든다.
// listSessions: 살아 있는 세션 목록. 읽지 못하면 던져야 한다(빈 목록은 "세션 없음"으로 확인된 것이다).
// listSessions·readWatchProcesses가 하나라도 Promise를 주면 두 창구의 답도 Promise이고, 둘 다 동기면 바로 값이다.
export function createDashboardTodayReader(home, {
  readCards = createDashboardStoreReader(home, 'cards', {facts: true}).readRows,
  readWorks = createDashboardStoreReader(home, 'works', {facts: true}).readRows,
  // 주입하면 옛 원장 배열 경로(시험·옛 호출자). 주입하지 않으면 SQLite 홈은 대시보드 상태표, 저장소 없는 홈은 증분 판독기.
  readEntries = null,
  // 배열(전부 읽힘) 또는 {decisions, skipped}(못 읽은 결정만 건너뜀).
  readDecisions = () => new DecisionStore(home).readList({dashboard: true}),
  // readHistory: 업무 하나의 이력 흐름(줄마다 그 revision의 업무 기록). 라운드 창구의 감독 기록이 쓴다.
  readHistory = key => readStream(home, `works/${key}/events.jsonl`),
  listSessions = () => { throw new Error('세션 목록 조회 없음'); },
  // 이 홈의 감시기 프로세스 목록. 읽지 못하면 던져야 한다. 넘기지 않으면 감시기를 세션 이름으로만 본다.
  readWatchProcesses = null,
  treeInputs = createTreeInputCache(), scope = createProjectScope(), now = Date.now, log = console.error,
} = {}) {
  const entriesOf = readEntries ?? (() => readLedgerIncremental(home));
  // base: 저장소에서 읽은 재료와 그것을 읽은 사건 번호. 읽기에 실패하면 버린다.
  let base = null, center = null, alertState = null, sleepState = null;
  let systemScan = createSystemScan();
  // dismissals: 검수 기각 기록(works/<업무>/dismissals.jsonl)이 붙은 조회마다 올린다. 머지 요청 줄이 그 기록을 읽는다.
  const versions = {works: 0, center: 0, alerts: 0, decisions: 0, sleeping: 0, dismissals: 0};
  const scopes = new Map(), refs = {works: undefined, decisions: undefined};
  // histories: 업무 키 → 그 업무의 감독 기록(최근 본 업무 몇 개). index: 업무·카드를 키로 찾는 표(재료가 바뀔 때만 다시 만든다).
  const histories = new Map(), index = {works: null, byKey: null, center: null, cards: null};
  // gate: 사건 번호 확인 횟수, events: 새 사건을 찾으며 읽은 줄, works·cards·ledger·decisions: 그 판독기를 부른 횟수,
  // centers: 카드 상태를 계산한 횟수, aggregates: 범위 집계를 계산한 횟수, decisionIndexes: 열린 결정 색인을 만든 횟수,
  // decisionScans: 업무 하나의 waiting을 정하며 훑은 결정 수. 응답에는 싣지 않는다.
  const stats = {gate: 0, events: 0, full: 0, works: 0, cards: 0, ledger: 0, decisions: 0, centers: 0, aggregates: 0,
    decisionIndexes: 0, decisionScans: 0, histories: 0};

  const tryDecisions = () => {
    stats.decisions++;
    try {
      const read = readDecisions();
      if (read === null || Array.isArray(read)) return {decisions: read, decisionWarning: null};
      return {decisions: read.decisions, decisionWarning: decisionSkipWarning(read.skipped)};
    } catch { return {decisions: null, decisionWarning: null}; }
  };
  const warningsOf = data => (data.decisionWarning ? {warnings: [data.decisionWarning]} : {});
  function readAll(identity, rowid, ledger) {
    stats.full++;stats.works++;stats.cards++;stats.ledger++;
    // 전체를 다시 읽는 때(처음·DB 파일 교체·사건 번호 감소·시계 역행·10분 안전망)에는 감독 기록 기억도 버린다.
    // 업무 키와 revision이 같아도 다른 원장의 이력일 수 있다.
    histories.clear();
    return {identity, rowid, fullAt: now(), works: readWorks(), cards: readCards(), ...ledger,
      ...tryDecisions()};
  }
  // 원본 snapshot 안의 한 걸음. ledgerOf(db)는 원장 몫({entries} 또는 {ledger})이고, 아직 준비되지 않았으면 null이다.
  // 그러면 저장소를 더 읽지 않고 null을 돌려 부르는 쪽이 캐시 잠금 안에서 준비한 뒤 다시 부른다.
  // ctx: 한 번의 sync 동안 같이 쓰는 값. 새 사건 흐름 이름은 같은 구간(앞 사건 번호 → 지금 사건 번호)이면 다시 훑지 않는다
  // (준비하러 물러났다 다시 와도 실제로 읽은 줄 수 = stats.events, 034409a3-8).
  // 잠든 역할 칸이 필요한 조회(목록)인데 기억에 그 값이 없거나 모름(null)이면 사건 번호가 같아도 원장 몫을 다시 만든다(034409a3-7).
  const sleepMissing = (ctx, ledger) => ctx.needSleeping && ledger && (ledger.sleeping === undefined ||
    ledger.sleeping === null);
  function step(db, ledgerOf, ctx) {
    const identity = databaseIdentity(home);
    stats.gate++;
    const rowid = db.prepare('SELECT max(rowid) AS v FROM events').get().v ?? 0;
    let next;
    const age = base ? now() - base.fullAt : 0;
    // 시계가 전체 읽기 시각보다 뒤로 가도(age < 0) 전체를 다시 읽는다.
    if (!base || base.identity !== identity || rowid < base.rowid || age < 0 || age >= DERIVED_MAX_AGE_MS) {
      const part = ledgerOf(db);
      if (!part) return null;
      // 같은 저장소를 이어 읽은 때는 그 사이 기각 기록이 붙었는지만 보고, 이어 읽은 것이 아니면 붙은 것으로 본다.
      const continued = base?.identity === identity && rowid >= base.rowid;
      if (!continued || db.prepare(
        "SELECT 1 FROM events WHERE rowid>? AND stream LIKE 'works/%/dismissals.jsonl' LIMIT 1").get(base.rowid)) {
        versions.dismissals++;
      }
      next = readAll(identity, rowid, part);
    } else if (rowid === base.rowid) {
      next = base;
      if (sleepMissing(ctx, base.ledger)) {
        const part = ledgerOf(db);
        if (!part) return null;
        stats.ledger++;
        next = {...base, ...part};
      }
      // 결정 기록을 읽지 못했던 조회 뒤에는 바뀐 것이 없어도 다시 읽어 본다(잠든 칸을 채웠든 아니든, 03c024ac-1).
      if (base.decisions === null) next = {...next, ...tryDecisions()};
    } else {
      // 새 사건이 가리킨 흐름 이름만 모아, 그 종류의 판독기만 부른다.
      // 양 끝 번호가 같아도 원본 표식이 바뀌었으면(같은 번호 제자리 복원) 다시 훑는다(03c024ac-2).
      const mark = readEntries ? null : sourceMark(home, db);
      if (ctx.scan?.from !== base.rowid || ctx.scan.to !== rowid || ctx.scan.mark !== mark) {
        const names = new Set();
        for (const row of db.prepare('SELECT stream FROM events WHERE rowid>?').iterate(base.rowid)) {
          stats.events++;names.add(row.stream);
        }
        ctx.scan = {from: base.rowid, to: rowid, mark, names};
      }
      const names = ctx.scan.names;
      let part = null;
      if ([...names].some(name => LEDGER_STREAMS.has(name)) || sleepMissing(ctx, base.ledger)) {
        part = ledgerOf(db, mark);
        if (!part) return null;
      }
      const touched = kind => [...names].some(name => name.startsWith(`${kind}/`) && name.endsWith('/events.jsonl'));
      next = {...base, rowid};
      if (touched('works')) { stats.works++;next.works = readWorks(); }
      if (touched('cards')) { stats.cards++;next.cards = readCards(); }
      if (part) { stats.ledger++;Object.assign(next, part); }
      if ([...names].some(name => name.startsWith('works/') && name.endsWith('/dismissals.jsonl'))) {
        versions.dismissals++;
      }
      if (names.has(DECISION_STREAM) || base.decisions === null) Object.assign(next, tryDecisions());
    }
    if (databaseIdentity(home) !== identity) throw new Error('조회 중 저장소 파일 교체: 다시 읽어야 합니다');
    return next;
  }
  // 저장소가 SQLite이고 원장 판독기를 주입하지 않았으면(대시보드 서버 기본) 원장 배열 대신 조회 캐시의 대시보드 상태표를 쓴다.
  // 잠금 순서: 원본 snapshot 안에서 캐시 잠금을 잡지 않는다. 변경 없는 조회와 카드·업무만 바뀐 조회는 원본 사건 번호 확인뿐이고,
  // 원장 흐름이 바뀌었을 때만 snapshot을 닫고 prepare(캐시 잠금 → 같은 원본 시점에서 사실·표식 수집)한 뒤 새 snapshot에서
  // 표식이 같을 때만 쓴다. 3번 어긋나면 4번째 캐시 잠금 안에서 한 번에 읽는다(운영 흐름 목록과 같은 방식, 커밋 4번).
  // 그 안에서 난 원본·업무·카드 읽기 오류는 캐시 오류와 구별해 그대로 던진다(비상주 읽기로 두 번 돌지 않음, 775ee668-7).
  // 손상 원장·문자열 아닌 시각의 비상주 전체 읽기는 캐시 잠금 밖에서 돈다.
  // needSleeping: 목록(read)만 참. 업무 상세(read.work)는 우편 상태·잠든 질문을 만들지 않는다(034409a3-6).
  // 데이터가 10배면? 변경 없는 조회는 사건 번호 한 줄, 원장이 바뀐 조회는 캐시 잠금 1번 + 새 꼬리 행 + 바뀐 묶음 수에 비례한다.
  // 슬림 입력이 덜 적재된 처음·예열 중 조회는 SLIM_CHUNK마다 잠금을 따로 쥐고 커밋한다(긴 쓰기 잠금 하나를 쥐지 않음).
  function sync({needSleeping}) {
    const ctx = {needSleeping, scan: null};
    const arrayPart = () => ({entries: entriesOf()});
    if (storageMode(home) === 'none') return readAll('none', 0, arrayPart());
    if (readEntries) return storageSnapshot(home, db => step(db, arrayPart, ctx));
    let pre = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      const next = storageSnapshot(home, db => step(db, (source, mark) => ledgerPart(source, pre, ctx, mark), ctx));
      if (next) return next;
      if (attempt < 3) pre = prepare(ctx);
    }
    let readError = null, out = null;
    try {
      out = withDashState(home, (view, context) => {
        if (view.corrupt || view.activityOdd) return null;
        const facts = ledgerFacts(view, context, needSleeping);
        try { return {next: storageSnapshot(home, db => step(db, () => ({ledger: facts}), ctx))}; }
        catch (error) { readError = error;throw error; }
      });
    } catch (error) {
      if (readError) throw readError;
      warnFallback(`조회 캐시를 쓸 수 없음: ${error.message}`, log);
    }
    if (out) return out.next;
    return storageSnapshot(home, db => step(db, () => ({ledger: transientFacts(needSleeping)}), ctx));
  }
  function ledgerPart(db, pre, ctx, mark = sourceMark(home, db)) {
    if (!pre) return null;
    if (pre.transient) return {ledger: transientFacts(ctx.needSleeping)};
    return mark === pre.mark ? {ledger: pre.ledger} : null;
  }
  function prepare(ctx) {
    try {
      for (;;) {
        const got = withDashState(home, (view, context) => {
          if (view.corrupt || view.activityOdd) return {reason: view.corrupt ? '원장 손상 줄' : '문자열이 아닌 시각'};
          const tree = slimTreeInputs(home, view, {limit: SLIM_CHUNK});
          if (!tree) return {more: true};
          return {mark: sourceMark(home, context.source), ledger: ledgerFacts(view, context, ctx.needSleeping, tree)};
        });
        if (got.more) continue;
        if (!got.reason) return got;
        warnFallback(got.reason, log);
        break;
      }
    } catch (error) { warnFallback(`조회 캐시를 쓸 수 없음: ${error.message}`, log); }
    return {transient: true};
  }
  // 캐시 잠금 안(같은 원본 시점)에서 오늘 패널이 쓰는 원장 사실을 모은다. 경보·잠든 역할 기억은 이 판독기 것이고,
  // 슬림 트리 입력은 같은 프로세스의 다른 판독기(요약 예외 경로)와 공용이다.
  let alertMemo = null, sleepMemo = null;
  function ledgerFacts(view, {db, info, source}, needSleeping, tree = slimTreeInputs(home, view)) {
    if (alertMemo?.build !== view.build || view.position < alertMemo.position) {
      alertMemo = {build: view.build, position: -1, map: new Map(), key: nextRevision()};
    }
    if (alertMemo.position !== view.position) {
      const changed = view.alertsAfter(alertMemo.position);
      // 마지막 사건으로 바꾸고 해결된 경보는 뺀다. 해결뿐이어도 key를 바꿔 다음 조회가 바로 닫힌 값을 낸다.
      if (changed.length) {
        const map = new Map(alertMemo.map);
        for (const [, entry] of changed) keepOpenAlert(map, entry);
        alertMemo = {...alertMemo, map, key: nextRevision()};
      }
      alertMemo.position = view.position;
    }
    const life = view.stamp(ROW.lifecycle), mail = view.stamp(ROW.mailbox);
    // 잠든 역할 칸: 목록 조회만 계산한다. 업무 상세는 기억이 지금 값(수명·우편 표식이 같음)일 때만 옮겨 담고, 아니면 비워 둔다
    // (undefined — 다음 목록 조회가 계산한다).
    let sleeping;
    if (needSleeping || sleepMemo?.life === life) {
      if (sleepMemo?.life !== life) {
        sleepMemo = {life, state: scanSleeping(view.rows(ROW.lifecycle), emptySleepScan()), mail: null, value: []};
      }
      if (!sleepingRolesOf(sleepMemo.state).length) sleepMemo = {...sleepMemo, mail, value: []};
      else if (sleepMemo.mail !== mail && needSleeping) {
        const letters = sleepingLetters(db, info, source);
        sleepMemo = letters === null ? {...sleepMemo, mail: null, value: null}
          : {...sleepMemo, mail, value: pickSleeping(sleepingQuestions(sleepMemo.state, letters))};
      }
      sleeping = sleepMemo.mail === mail || needSleeping ? sleepMemo.value : undefined;
    }
    return {tree, alerts: alertMemo.map, alertsKey: alertMemo.key, lastAutopilot: view.lastAutopilot(),
      lastWatchCycle: view.lastWatchCycle(), sleeping, sleepingKey: JSON.stringify(sleeping ?? null)};
  }
  // 답 대기 우편. 우편 상태를 만들다 던지면(같은 우편 ID 두 번 등) 이 칸만 모름(null)이고 다음 목록 조회에서 다시 해 본다.
  // 캐시 쓰기 트랜잭션 안이므로 SAVEPOINT로 감싸 실패한 우편 상태 쓰기를 되돌린다 — 일부만 커밋되면 다른 창구의 우편함 읽기가
  // 영구히 깨진다(2라운드 034409a3-2·775ee668-1).
  function sleepingLetters(db, info, source) {
    db.exec('SAVEPOINT today_mail');
    try {
      const letters = mailWaitingLetters(mailboxView(home, db, info, source, 'mailbox', null, null).store)
        .filter(isSleepingQuestion);
      db.exec('RELEASE SAVEPOINT today_mail');
      return letters;
    } catch {
      db.exec('ROLLBACK TO SAVEPOINT today_mail');db.exec('RELEASE SAVEPOINT today_mail');
      return null;
    }
  }
  // 비상주 폴백(캐시를 못 씀·손상 원장·문자열 아닌 시각): 원장을 한 번 읽어 옛 계산과 같은 함수로 사실을 만들고 배열은 버린다.
  // 이 조회가 끝나면 기억(base)도 버려 다음 조회가 다시 읽는다(전체 배열·트리 입력을 들고 있지 않는다).
  function transientFacts(needSleeping) {
    const entries = readLedger(home);
    const alerts = new Map();
    let broken = false;
    for (const entry of entries) {
      if (entry?.broken) broken = true;
      keepOpenAlert(alerts, entry);
    }
    if (broken) throw new Error('원장 손상: 손상된 줄이 있어 현황을 계산할 수 없습니다');
    const scan = advanceSystemScan(createSystemScan(), entries);
    let sleeping;
    if (needSleeping) {
      const state = scanSleeping(entries, emptySleepScan());
      sleeping = [];
      if (sleepingRolesOf(state).length) {
        try { sleeping = pickSleeping(sleepingQuestions(state, answerWaitingLetters(entries))); }
        catch { sleeping = null; }
      }
    }
    return {transient: true, tree: transientTreeInputs(entries), alerts, alertsKey: nextRevision(),
      lastAutopilot: scan.lastAutopilot, lastWatchCycle: scan.lastWatchCycle, sleeping,
      sleepingKey: JSON.stringify(sleeping ?? null)};
  }
  // 원장 사실을 오늘 패널 기억에 맞춘다(경보·시스템). 값이 바뀔 때만 버전을 올린다.
  function applyLedger(ledger) {
    if (alertState?.key !== ledger.alertsKey) {
      alertState = {latest: ledger.alerts, key: ledger.alertsKey};versions.alerts++;
    }
    systemScan.lastAutopilot = ledger.lastAutopilot;systemScan.lastWatchCycle = ledger.lastWatchCycle;
    return ledger.tree;
  }
  function applySleeping(ledger) {
    if (sleepState?.key !== ledger.sleepingKey) {
      sleepState = {key: ledger.sleepingKey, value: ledger.sleeping};versions.sleeping++;
    }
  }
  // 경보 사건 하나를 기억에 맞춘다: 해결이면 빼고 아니면 마지막 사건으로 둔다. 경보 사건이면 true(해결도 바뀐 것이다).
  function keepOpenAlert(latest, entry) {
    if (entry?.kind !== 'alert' || typeof entry.id !== 'string' || !entry.id) return false;
    if (entry.resolved === true) latest.delete(entry.id);
    else latest.set(entry.id, entry);
    return true;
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
      if (keepOpenAlert(alertState.latest, entry)) changed = true;
    }
    if (changed) versions.alerts++;
    alertState.length = entries.length;alertState.last = entries.at(-1);
    if (alertState.broken) throw new Error('원장 손상: 손상된 줄이 있어 현황을 계산할 수 없습니다');
  }
  // 잠든 역할 앞 답 대기 질문을 원장에서 이어 센다(경보와 같은 방식: 이어 붙은 줄만 훑는다).
  // 값이 실제로 바뀔 때만 버전을 올려, 감시 주기 사건 같은 무관한 줄로는 범위 집계를 다시 계산하지 않는다.
  // 우편 상태를 만들다 던지면(같은 우편 ID가 두 번 있는 원장 등) 이 칸만 모름(null)이고 다른 칸은 그대로 답한다.
  function syncSleeping(entries) {
    const appended = sleepState && entries.length >= sleepState.length
      && (!sleepState.length || entries[sleepState.length - 1] === sleepState.last);
    if (!appended) {
      sleepState = {scan: emptySleepScan(), length: 0, last: undefined, key: null, value: []};
      versions.sleeping++;
    } else if (entries.length === sleepState.length) return;
    // 감시기가 주기마다 남기는 줄(순회·범위)만 붙었으면 우편도 수명도 바뀌지 않았다: 앞 값을 그대로 둔다.
    let changed = !appended;
    for (let i = sleepState.length; i < entries.length && !changed; i++) changed = !WATCH_ROUTINE.has(entries[i]?.kind);
    scanSleeping(entries, sleepState.scan);
    sleepState.length = entries.length;sleepState.last = entries.at(-1);
    if (!changed) return;
    let value = [];
    if (sleepingRolesOf(sleepState.scan).length) {
      try {
        value = pickSleeping(sleepingQuestions(sleepState.scan, answerWaitingLetters(entries)));
      } catch { value = null; }
    }
    const key = JSON.stringify(value);
    if (key !== sleepState.key) {
      if (sleepState.key !== null) versions.sleeping++;
      sleepState.key = key;sleepState.value = value;
    }
  }
  // 카드 사실의 "앞날 시각" 목록은 사건을 적용하던 시계 기준이다. 시계가 그 최고점보다 뒤에 있는 동안에는
  // 다음 시각 경계를 믿을 수 없으므로 기억을 쓰지 않고 매번 계산한다(dashboard/shared.mjs의 조각 기억과 같은 규칙).
  const rewound = time => time < listFactsClockHigh();
  // sessions: 살아 있는 세션 목록, null이면 조회 실패(0개가 아니라 모름).
  function syncCenter(cards, inputs, time, sessions) {
    const runtimeKnown = sessions !== null;
    const aliveBySession = Object.fromEntries((sessions ?? []).map(item => [item.session, item]));
    const aliveKey = JSON.stringify(Object.keys(aliveBySession).sort()
      .map(name => [name, aliveBySession[name].pid ?? null]));
    // 카드 상태는 카드·카드에 닿는 원장 사건·세션 생존이 같으면 같다. 카드에 적힌 다음 시각 경계가 지나면 다시 계산한다.
    // 시계가 앞 계산 시각보다 뒤로 가도 다시 계산한다(지나간 것으로 본 보고·발령 시각이 다시 앞날이 될 수 있다).
    if (!center || center.cards !== cards || center.revision !== inputs.revision || center.runtimeKnown !== runtimeKnown
        || center.aliveKey !== aliveKey || time >= center.boundary || time < center.at || rewound(time)) {
      stats.centers++;versions.center++;
      const tree = slimTree(inputs, aliveBySession, cards);
      const value = buildCardCenter({cards, entries: inputs.entries, tree, runtimeKnown, now: time});
      center = {cards, revision: inputs.revision, runtimeKnown, aliveKey, value, at: time,
        boundary: nextTimeBoundary(value.cards, time) ?? Infinity};
    }
    return {value: center.value, runtimeKnown, aliveBySession};
  }

  // OS 조회(세션 목록·감시기 프로세스 목록)를 함께 시작하고, 끝나면 finish를 부른다. 실패는 null(모름)이다.
  // 저장소 읽기와 계산은 모두 finish 안에서 한 번에 동기로 돈다: 기다리는 사이에 끼어든 다른 요청이 공유 기억을 바꿔도
  // 섞이지 않고, 각 응답은 자기 OS 조회가 끝난 뒤 스스로 읽은 한 시점의 자료다.
  function afterOs(reads, finish) {
    const results = reads.map(read => {
      try {
        const value = read();
        return typeof value?.then === 'function' ? value.then(found => found, () => null) : value;
      } catch { return null; }
    });
    return results.some(value => typeof value?.then === 'function')
      ? Promise.all(results).then(values => finish(...values)) : finish(...results);
  }
  const aliveOf = sessions => (Array.isArray(sessions) ? sessions.filter(item => item.alive !== false) : null);

  // 두 창구가 같이 쓰는 읽기 앞단: 저장소 재료·경보·카드 상태를 맞춘다. 실패하면 기억을 버리고 던진다.
  function load(time, sessions, {needSleeping}) {
    try {
      const data = base = sync({needSleeping});
      if (base.works !== refs.works) { refs.works = base.works;versions.works++; }
      if (base.decisions !== refs.decisions) { refs.decisions = base.decisions;versions.decisions++; }
      let inputs;
      if (data.ledger) inputs = applyLedger(data.ledger);
      else {
        syncAlerts(data.entries);
        advanceSystemScan(systemScan, data.entries);
        inputs = treeInputs(data.entries);
      }
      return {data, inputs, live: syncCenter(data.cards, inputs, time, aliveOf(sessions))};
    } catch (error) {
      base = null;center = null;alertState = null;sleepState = null;systemScan = createSystemScan();scopes.clear();
      refs.works = refs.decisions = undefined;
      histories.clear();
      throw error;
    }
  }
  // 열린 결정 색인은 결정 판독 결과 하나만 붙든다: 같은 결과(참조)이면 그대로 쓰고, 바뀌면 갈아 끼운다(쌓지 않는다).
  // 데이터가 10배면? 색인은 결정 목록이 바뀔 때만 결정 수에 비례해 다시 만든다. 조회 한 번(304 포함)은 그 업무의 결정 수만 훑는다.
  let answers = null;
  function answerForDecisions(decisions) {
    if (answers === null || answers.ref !== decisions) {
      stats.decisionIndexes++;
      answers = {ref: decisions, answerFor: answerIndex(decisions, count => { stats.decisionScans += count; })};
    }
    return answers.answerFor;
  }
  // 업무 하나의 감독 기록. 그 업무의 이력 흐름 하나만 읽고, 업무가 바뀌지 않았으면(같은 revision) 다시 읽지 않는다.
  // 데이터가 10배면? 읽는 줄 수는 그 업무의 이력 길이에 비례하고 업무·카드 수와는 무관하다.
  function notesFor(work) {
    let hit = histories.get(work.key);
    if (hit?.revision !== work.revision) {
      stats.histories++;
      const rows = readHistory(work.key).filter(row => row.revision <= work.revision);
      hit = {revision: work.revision, notes: notesOf(rows, work.executions)};
    }
    histories.delete(work.key);histories.set(work.key, hit);
    const extra = Math.max(0, histories.size - MAX_HISTORIES);
    for (const old of [...histories.keys()].slice(0, extra)) histories.delete(old);
    return hit.notes;
  }

  const read = url => {
    const {mode, projects: requested} = parseTodayQuery(url, MAX_TODAY_PROJECTS);
    const allScope = mode === 'all';
    // project 모드에서 project가 0개면 저장소도 OS도 읽지 않는다. 읽기 실패·원장 손상보다 먼저다.
    if (!allScope && !requested.length) {
      const time = now();
      return emptyBody(new Date(time).toISOString(), time);
    }
    // 감시기 프로세스 목록: null이면 조회 실패(모름), undefined면 넘기지 않은 호출자다.
    return afterOs([listSessions, readWatchProcesses ?? (() => undefined)],
      (sessions, watchProcesses) => listBody({mode, requested, allScope, sessions, watchProcesses}));
  };
  function listBody({mode, requested, allScope, sessions, watchProcesses}) {
    const time = now(), collectedAt = new Date(time).toISOString();
    if (!allScope) scope.refresh();
    const requestRoots = allScope ? [] : requested.map(text => scope.request(text));
    const roots = allScope ? null : new Set(requestRoots.filter(root => root !== null));
    const {data, live, inputs} = load(time, sessions, {needSleeping: true});
    // 비상주 폴백으로 읽은 조회는 기억을 남기지 않는다(다음 조회가 다시 읽는다).
    if (data.ledger?.transient) base = null;
    // 잠든 역할 앞 질문은 이 창구만 돌려준다. 업무 라운드 창구(read.work)는 세지 않는다(우편 상태를 만들지 않는다).
    if (data.ledger) applySleeping(data.ledger);
    else syncSleeping(data.entries);
    // 범위 집계는 사건 번호가 아니라 파생 버전 조합이 같으면 다시 계산하지 않는다(감시 주기 사건 한 줄로는 바뀌지 않는다).
    const setKey = allScope ? '__all__' : JSON.stringify([...roots].sort(compareText));
    const key = [versions.works, versions.center, versions.alerts, versions.decisions, versions.sleeping,
      versions.dismissals, kstDayStart(time), allScope ? 0 : scope.epoch(), setKey].join('|');
    let hit = scopes.get(setKey);
    // 시계가 이 집계를 계산한 시각보다 뒤로 갔을 때도, 막힘이 오래됨으로 바뀌는 시각이 됐을 때도 다시 계산한다.
    // 기각으로 통과한 머지 요청은 검수 결과 파일에 기댄다. 파일만 바뀌면 사건이 없으므로, 그런 카드가 있을 때만 지문을 다시 본다.
    // 데이터가 10배면? 기각으로 통과한 열린 머지 요청 수만큼 1MB 이하 파일을 읽는다. 없으면 0회다.
    if (hit?.key !== key || time < hit.at || time >= hit.staleAt || rewound(time)
        || hit.dismissedReviews.some(card => readReviewResult(card).error)) {
      stats.aggregates++;
      hit = {key, at: time, ...aggregate({home, works: data.works, center: live.value, alerts: alertState.latest,
        decisions: data.decisions, answerFor: answerForDecisions(data.decisions), entries: inputs.entries,
        runtimeKnown: live.runtimeKnown, roots, allScope, scope, time, sleeping: sleepState.value})};
    }
    scopes.delete(setKey);scopes.set(setKey, hit);
    for (const old of [...scopes.keys()].slice(0, Math.max(0, scopes.size - MAX_SCOPES))) scopes.delete(old);
    const system = buildSystemStatus({
      scan: systemScan,
      aliveBySession: live.aliveBySession,
      runtimeKnown: live.runtimeKnown,
      watchProcesses,
      // 원장을 읽은 뒤의 시각으로 판정한다. time은 읽기 전에 재서, 그 사이 쓰인 주기 기록이 앞날로 걸러진다.
      time: now(),
    });
    // scope.projects는 요청마다 보낸 순서·중복 그대로 만든다.
    return {
      collectedAt,
      scope: {
        mode,
        projects: requestRoots.map(root => ({
          status: root === null ? 'unresolved' : hit.matchedRoots.has(root) ? 'matched' : 'empty',
        })),
      },
      system,
      ...hit.sections,
      ...warningsOf(data),
    };
  }
  // 결정 원문 단건 조회: 결정 목록 판독기만 써서 세션·업무·카드를 읽지 않는다.
  read.decision = url => {
    const id = parseTodayDecisionQuery(url), time = now(), collectedAt = new Date(time).toISOString();
    const resolve = () => {
      const raw = readDecisions(), list = Array.isArray(raw) ? raw : raw?.decisions;
      const found = (list ?? []).find(item => item.id === id);
      // 건너뛴 결정은 없는 것이 아니라 못 읽은 것이다.
      if (!found && raw?.skipped?.some(item => item.id === id)) {
        throw Object.assign(new Error(`결정 기록을 읽지 못함: ${id}`), {status: 503});
      }
      if (!found) throw Object.assign(new Error(`없는 결정: ${id}`), {status: 404});
      return buildTodayDecisionBody(home, found, collectedAt, iso);
    };
    return storageMode(home) === 'none' ? resolve() : storageSnapshot(home, resolve);
  };
  // 라운드 창구: 누른 업무 하나. 프로젝트로 거르지 않고 끝난 업무도 답한다.
  read.work = url => {
    const key = parseTodayWorkQuery(url);
    return afterOs([listSessions], sessions => roundBody(key, sessions));
  };
  function roundBody(key, sessions) {
    const time = now();
    const {data, live, inputs} = load(time, sessions, {needSleeping: false});
    // 비상주 폴백으로 읽은 조회는 기억을 남기지 않는다(다음 조회가 다시 읽는다).
    if (data.ledger?.transient) base = null;
    if (index.works !== data.works) {
      index.works = data.works;index.byKey = new Map(data.works.map(work => [work.key, work]));
    }
    const work = index.byKey.get(key);
    if (!work) throw Object.assign(new Error(`없는 업무: ${key}`), {status: 404});
    if (index.center !== live.value) {
      index.center = live.value;index.cards = new Map(live.value.cards.map(card => [card.key, card]));
    }
    const view = workView(work, index.cards, item => effectiveWorkOwnership(item, inputs.entries).owner);
    const notes = notesFor(work);
    // 열린 업무가 아니면 waitingOf가 바로 null을 주므로 색인을 만들거나 바꾸지 않는다(결정 전체를 훑지 않는다).
    const waiting = waitingOf(work, item => answerForDecisions(data.decisions)(item),
      () => work.executions.map(link => index.cards.get(link.key)).filter(Boolean));
    return {collectedAt: new Date(time).toISOString(), ...workBody(work, view, waiting),
      notes: notes.slice(-MAX_TODAY_NOTES), notesTotal: notes.length, ...warningsOf(data)};
  }
  // alertsHeld: 지금 기억에 든 경보 수(열린 경보만 들어야 한다).
  read.info = () => ({...stats, scopes: scopes.size, alertsHeld: alertState?.latest.size ?? 0, paths: scope.info()});
  return read;
}
