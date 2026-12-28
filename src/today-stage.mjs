// Why: '오늘' 패널의 목록 창구와 업무 라운드 창구가 같은 업무에서 늘 같은 라운드·단계를 보이게 한다.
// 두 창구는 이 함수 하나로 `round`·`stage`·`showNotes`를 정한다(약속: docs/today-panel-api.md "라운드와 단계 — 값의 뜻").
// 세션이 살아 있는지와 지금 시각은 보지 않는다. 저장된 사실만 쓴다.
//
// step(업무에 연결된 실행 하나. 배열 순서 = 업무에 연결된 순서):
//   executionKey  실행 키
//   phase         업무의 실행 목록에 적힌 단계
//   round         라운드 번호
//   status        실행 카드에 저장된 상태. 카드를 찾지 못했으면 'unknown'. 원장의 발송 기록으로 바뀐 표시 상태가 아니다
//   result        지금 발령의 완료 표시: 담당 하나라도 failed면 'failed', 모든 담당이 ok면 'ok', 그 밖은 null
//   outcome       지금 발령 뒤에 등록된 판정(implemented·pass·changes·exception·ok·failed) 또는 null
//   resultAt      그 판정을 등록한 시각(없으면 null)
//   role          배정된 역할(인계 반영) 또는 null
//   registeredAt  이 실행이 업무에 처음 연결된 시각 또는 null
import {listFactsOf} from './card-list-facts.mjs';
import {changedSinceReport} from './handover-state.mjs';

const JUDGED_PHASE = new Set(['implementation', 'fix', 'review']);
const NOT_JUDGED_STATUS = new Set(['draft', 'ready', 'cancelled', 'superseded']);
export const NOTES_FROM_ROUND = 4;

// 글자 비교는 유니코드 코드 포인트 순이다(UTF-8 바이트 순과 같다). 언어별 정렬·UTF-16 단위 순을 쓰지 않는다.
export const compareText = (a, b) => Buffer.compare(Buffer.from(String(a)), Buffer.from(String(b)));

export const isJudged = step => JUDGED_PHASE.has(step.phase) && !NOT_JUDGED_STATUS.has(step.status);
const failed = step => step.result === 'failed' || step.outcome === 'exception' || step.outcome === 'failed';
// 판정 등록만으로는 끝난 것이 아니다. 완료 표시까지 있어야 끝이다.
const finished = step => !failed(step) && step.result === 'ok';
const unfinished = step => !failed(step) && !finished(step);
const time = value => {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
};

// 지금 라운드: 판정 대상 실행의 가장 큰 라운드 번호. 판정 대상이 없거나 번호표(100 이상)로 쓴 업무는 없음(null).
// 라운드 번호는 1~99의 정수만 센다. 0·빈 값·소수는 저장소가 만들지 않는 값이라 번호표와 같이 없음으로 둔다.
const isRound = value => Number.isInteger(value) && value >= 1 && value < 100;
export function baseRound(steps) {
  const judged = steps.filter(isJudged);
  if (!judged.length || judged.some(step => !isRound(step.round))) return null;
  return Math.max(...judged.map(step => step.round));
}

// 유효한 검수: 역할마다 가장 늦게 연결된 검수 하나. 그 검수 뒤에 같은 라운드 구현·수정이 연결됐으면 옛 검수라 뺀다.
function validReviews(steps, current) {
  const order = new Map(steps.map((step, index) => [step, index]));
  const sorted = current.filter(step => step.phase === 'review').sort((a, b) => {
    const ta = time(a.registeredAt), tb = time(b.registeredAt);
    if (ta !== tb) return ta === null ? -1 : tb === null ? 1 : ta - tb;
    return compareText(a.executionKey, b.executionKey);
  });
  const latestByRole = new Map();
  // 담당 역할이 없는 검수는 저마다 따로 센다.
  for (const review of sorted) latestByRole.set(review.role ?? Symbol('역할 없음'), review);
  const work = current.filter(step => step.phase !== 'review');
  return [...latestByRole.values()].filter(review => {
    const reviewedAt = time(review.resultAt) ?? time(review.registeredAt);
    return !work.some(step => {
      const linkedAt = time(step.registeredAt);
      // 두 시각 중 하나라도 모르면 업무에 연결된 순서로 비교한다.
      return reviewedAt === null || linkedAt === null ? order.get(step) > order.get(review) : linkedAt > reviewedAt;
    });
  });
}

// {round, stage, showNotes}. round가 null이면 stage도 null이다.
export function stageOf(steps) {
  const round = baseRound(steps);
  if (round === null) return {round: null, stage: null, showNotes: false};
  const current = steps.filter(step => isJudged(step) && step.round === round);
  const work = current.filter(step => step.phase !== 'review');
  const reviews = validReviews(steps, current);
  const out = (verdict, label) => ({round, stage: {verdict, label}, showNotes: round >= NOTES_FROM_ROUND});
  if (current.some(step => step.status === 'unknown')) return out('unconfirmed', '연결 확인 필요');
  if (reviews.some(failed)) return out('exception', '검수 중단');
  if (work.some(failed)) return out('exception', '실행 중단');
  const open = work.filter(unfinished);
  if (open.length) {
    return out('pending', open.every(step => step.phase === 'implementation') ? '구현 진행 중' : '수정 진행 중');
  }
  if (!reviews.length) return out('pending', '검수 대기');
  if (reviews.some(unfinished)) return out('pending', '검수 중');
  if (reviews.some(step => step.outcome === 'changes')) return out('changes', '수정 필요');
  if (reviews.every(step => step.outcome === 'pass')) return out('pass', '최종 검수 통과');
  return out('pending', '검수 판정 미기록');
}

// 실행 카드(카드 상태 계산을 거친 것)에서 지금 발령의 완료 표시와 판정을 뽑는다. 두 창구가 같이 쓴다.
// card.runs: 역할별 지금 발령(state: unconfirmed·orphaned·done·failed, sentAt, at). 카드를 찾지 못했으면 card는 null.
// 유효한 지금 발령만 쓴다. 기준은 카드 표시 상태(card-center)·운영 흐름(operations-flow)의 실행 줄과 같다:
//  - 발령 기록이 없거나 발령 시각을 읽을 수 없는 담당이 있으면 완료 표시·판정이 없다(완료 줄만 있는 실행 포함).
//  - 카드 상태를 다시 초안·준비·배정으로 바꾼 뒤(재배정·재개) 새 발령·완료가 없으면 완료 표시·판정이 없다.
//  - 판정은 지금 발령 뒤에 등록됐고, 등록 뒤에 재배정·재개나 범위·역할·저장소 변경이 없을 때만 센다
//    (확정 인계로 바뀐 역할은 변경이 아니다).
//  - 다시 발령하면 그 앞 발령의 실행은 쓰지 않는다: 가장 늦은 발령 시각에 발령된 실행만 지금 발령이다
//    (문서 "끝난 실행을 다시 발령하면 … null"). 앞 발령의 완료·실패가 새 발령 뒤에 늦게 저장돼도 같다.
//    사례 표(tests/today-execution-facts.test.mjs)의 줄에서 기존 계산과 다른 곳은 이것과 첫 줄(발령 기록 없는 완료 줄)이다.
const REOPENED = new Set(['draft', 'ready', 'assigned']);
// 지금 발령의 실행들. 지금 발령이 없으면(위 첫 두 경우) null이다. executionFacts와 executionEndedAt이 같이 쓴다.
function currentDispatch(card) {
  const all = card.runs ?? [];
  if (!all.length || all.some(run => time(run.sentAt) === null)) return null;
  const sentAt = Math.max(...all.map(run => time(run.sentAt)));
  const runs = all.filter(run => time(run.sentAt) === sentAt);
  const facts = listFactsOf(card);
  const reopenedAt = REOPENED.has(card.status) ? time((card.watchHistorySummary ?? facts.center).transition?.at) : null;
  const lastRun = Math.max(...runs.map(run => time(run.at) ?? 0));
  if (reopenedAt !== null && reopenedAt > lastRun) return null;
  return {runs, sentAt, facts, reopenedAt};
}
export function executionFacts(card) {
  if (!card) return {status: 'unknown', role: null, result: null, outcome: null, resultAt: null};
  const none = {status: card.status, role: card.role ?? null, result: null, outcome: null, resultAt: null};
  const current = currentDispatch(card);
  if (!current) return none;
  const {runs, sentAt, facts, reopenedAt} = current;
  const result = runs.some(run => run.state === 'failed') ? 'failed'
    : runs.every(run => run.state === 'done') ? 'ok' : null;
  const reportedAt = time(card.result?.at);
  // 역할은 저장된 값으로 견주고, 다르면 등록 뒤의 확정 인계로 지금 담당(card.role)까지 이어지는지 본다.
  const changed = changedSinceReport({registered: facts.registered, stored: facts.last ?? card, role: card.role,
    runs: card.runs, reportedAt: card.result?.at});
  const counted = card.result?.outcome && reportedAt !== null && reportedAt >= sentAt && !changed
    && !(reopenedAt !== null && reopenedAt > reportedAt);
  return {...none, result, outcome: counted ? card.result.outcome : null, resultAt: counted ? card.result.at : null};
}

// 실행 전체가 끝난 시각(ms). 끝나지 않았으면 null. 완료 표시의 결과(result)와 따로 정한다.
//  - 취소·대체된 실행: 그 상태로 바꾼 시각.
//  - 그 밖: 지금 발령의 모든 담당이 완료 표시를 냈을 때(ok든 실패든) 가장 늦은 완료 표시 시각.
//    아직 내지 않은 담당이 있거나, 지금 발령이 없거나, 완료 표시 없이 상태만 완료로 닫았으면 null.
//    완료 표시의 시각을 읽을 수 없는 담당이 있어도 null이다(그 담당이 언제 끝났는지 모른다).
export function executionEndedAt(card) {
  if (!card) return null;
  if (card.status === 'cancelled' || card.status === 'superseded') {
    return time((card.watchHistorySummary ?? listFactsOf(card).center).transition?.at);
  }
  const runs = currentDispatch(card)?.runs ?? [];
  if (!runs.length || !runs.every(run => run.state === 'done' || run.state === 'failed')) return null;
  const times = runs.map(run => time(run.at));
  return times.includes(null) ? null : Math.max(...times);
}
