// Why: 실행이 모두 끝났는데 닫지 않은 업무가 몇 주씩 남아도 보이지 않았다(KDN-TODO-216).
// work list(표준 오류)와 doctor가 같은 판정으로 한 줄만 보인다. 우편·경보를 보내지 않고 업무도 닫지 않는다.
//
// 비용: 사람이 부르는 단발 명령에서만 돈다. work list는 후속 상태를 내려고 이미 읽은 자료를 그대로 쓴다. doctor는 후보
// 업무가 있을 때만 연결된 원장 줄을 한 번 읽는다. 원장이 10배면 그 한 번 훑는 시간이 10배고, 남기는 줄은 후보 업무의 몫뿐이다.
import {buildCardCenter} from './card-center.mjs';
import {currentRuns} from './card-list-facts.mjs';
import {withEffectiveOwner} from './handover-state.mjs';
import {isMailTransfer} from './mail-routing.mjs';
import {readOperationsFlowInputs} from './operations-flow.mjs';
import {storageSnapshot} from './storage.mjs';
import {WorkStore, closableExecution} from './work-store.mjs';

const DAY_MS = 24 * 60 * 60_000;
export const STALE_OPEN_MS = 3 * DAY_MS;
const SHOWN = 5;

// 기다림 기한이 남은 업무와 일부러 멈춘(hold) 업무, 실행이 없는 업무는 보지 않는다.
const isCandidate = (work, now) => work.status === 'open' && work.executions.length > 0
  && !(Date.parse(work.waitUntil) > now);

// 끝난 카드의 종료 시각(ms). 지금 담당의 완료·실패 기록이 있으면 그 시각이고, 기록 없이 닫은 카드는 상태를 바꾼 시각이다.
// 앞 담당의 기록이나 다시 열기 전의 기록은 지금 끝난 근거가 아니다(카드 표시 상태와 같은 기준, card-center.mjs).
// 취소·대체는 둘 중 늦은 쪽이다. 모르면 NaN이고, 그 업무는 세지 않는다.
function endedAt(card) {
  const {reopenMax, center} = card.listFacts;
  const finished = currentRuns(card).filter(run => ['done', 'failed'].includes(run.state))
    .map(run => Date.parse(run.at)).filter(at => !(at < reopenMax));
  const changed = Date.parse(center.transition?.at);
  if (!finished.length) return changed;
  const closed = ['cancelled', 'superseded'].includes(card.displayState) && Number.isFinite(changed);
  return Math.max(...finished, ...(closed ? [changed] : []));
}

// 카드 이력이 처음부터 빠짐없이 이어져 현재값에서 끝나는가(operations-flow.mjs completeEntries와 같은 조건).
const intact = (facts, card) => Boolean(facts?.n && facts.n === card.revision && facts.contiguous
  && facts.keyConsistent && facts.firstKey === card.key);

// inputs: readOperationsFlowInputs의 결과(한 시점의 업무·카드·연결된 원장 줄).
// 반환: 오래된 것부터 [{key, owner, days}]. 원장을 못 읽었으면 null(없음과 구분한다).
export function staleOpenWorks({works, sources, histories, transfers}, now) {
  const candidates = works.filter(work => isCandidate(work, now));
  if (!candidates.length) return [];
  if (!sources.ledgerRows) return null;
  const wanted = new Set(candidates.flatMap(work => work.executions.map(link => link.key)));
  // 이력을 확인하지 못한 카드는 빼 둔다. 그 실행을 든 업무는 아래에서 '모두 끝남'이 되지 않는다.
  const cards = sources.cards.filter(card => wanted.has(card.key) && intact(histories.get(card.key)?.facts, card))
    .map(card => ({...card, listFacts: histories.get(card.key).facts}));
  // 후보 카드의 발령·완료와 확정 인계만 넘긴다. 짧은 ID로 적힌 줄도 남겨 주소가 모호한 카드를 그대로 가린다.
  const addresses = new Set([...wanted, ...sources.cards.filter(card => wanted.has(card.key)).map(card => card.id)]);
  const entries = sources.ledgerRows.filter(entry => isMailTransfer(entry)
    || ['send', 'done'].includes(entry.kind) && (addresses.has(entry.executionKey) || addresses.has(entry.taskId)));
  // 업무 마감(work-store.mjs)과 같은 판정이다: 카드가 있고, 연결이 분명하고, 닫을 수 있는 상태.
  const shown = new Map(buildCardCenter({cards, entries, tree: [], runtimeKnown: false, now,
    identityCards: sources.cards}).cards.map(card => [card.key, card]));
  return candidates.flatMap(work => {
    const linked = work.executions.map(link => shown.get(link.key));
    if (linked.some(card => !card || card.ambiguous || !closableExecution(card))) return [];
    const age = now - Math.max(...linked.map(endedAt));
    return age > STALE_OPEN_MS
      ? [{key: work.key, owner: withEffectiveOwner(work, transfers).owner, days: Math.floor(age / DAY_MS), age}] : [];
  }).sort((a, b) => b.age - a.age).map(({age, ...row}) => row);
}

export function readStaleOpenWorks(home, now) {
  return storageSnapshot(home, () => {
    const works = new WorkStore(home).listMatching(work => isCandidate(work, now));
    return works.length ? staleOpenWorks(readOperationsFlowInputs(home, works, {narrowLedger: true}), now) : [];
  });
}

// 이름에 줄바꿈·제어 글자가 있어도 안내는 늘 한 줄이다.
const oneLine = text => String(text).replace(/[\s\p{Cc}]+/gu, ' ').trim();
export function staleOpenLine(rows) {
  const shown = rows.slice(0, SHOWN).map(({key, owner, days}) => `${oneLine(key)}(${oneLine(owner)}, ${days}일째)`).join(' · ');
  return `실행이 모두 끝난 지 3일 넘은 열린 업무 ${rows.length}건 — ${shown}`
    + (rows.length > SHOWN ? ` 외 ${rows.length - SHOWN}건` : '');
}
