// 수집 하나의 조회별 상태(접힌 상태·투영 사실·꼬리 창)를 새 사건 조각으로 전진시킨다. 사건 배열은 들지 않는다.
// 원장이 10배면 처음 읽는 조각 수만 10배고, 남는 것은 접힌 상태(열쇠 수)와 고정 길이 꼬리 창뿐이다.
import {taskSend} from './ledger-domains.mjs';
import {createWatchFoldSet, createWatchLedgerHandle} from './watch-ledger-handle.mjs';
import {lastFold} from './watch-folds-core.mjs';
import {transfersFold} from './handover-state.mjs';
import {lifecycleFold} from './lifecycle-tail.mjs';
import {profilesFold} from './super-role.mjs';
import {cycleFolds} from './watch-cycle-folds.mjs';
import {sleepingFold} from './sleeping-questions.mjs';

export const watchFolds = createWatchFoldSet([lastFold, transfersFold, lifecycleFold, profilesFold, sleepingFold,
  ...cycleFolds]);
// ExplainAI가 보는 "마지막 5,000건"(주소 해석 뒤 사건 기준, 자리표 포함). 손잡이가 이 길이까지만 든다.
export const WATCH_WINDOW = 5000;

// 조회 하나(raw·projected)의 상태. shared=false면 아직 어느 손잡이에도 내주지 않아 제자리에서 고친다(처음 읽기).
export function emptyWatchPart(view) {
  return {view, states: watchFolds.seed(view, []), count: 0, window: [], tail: [], shared: false,
    ...(view === 'projected' ? {inputs: new Map(), mailboxTask: false, unusualDispatch: false} : {})};
}

// send는 종류 색인에 넣지 않는다. 입력 시각은 역할별 최대값만, 우편 발령·특이 발령은 있었는지만 남긴다.
function absorbFacts(part, entries, owned) {
  let {inputs, mailboxTask, unusualDispatch} = part;
  for (const e of entries) {
    if (e.taskId && e.transport === 'mailbox' && ['send', 'done'].includes(e.kind)) mailboxTask = true;
    if (e.kind === 'dispatch' || (e.kind === 'send' && e.taskId && e.transport !== 'mailbox' &&
        !taskSend(e))) unusualDispatch = true;
    if (e.kind !== 'send' || e.transport === 'mailbox') continue;
    const at = Date.parse(e.t);
    if (Number.isFinite(at) && at > (inputs.get(e.role) ?? -Infinity)) {
      if (!owned && inputs === part.inputs) inputs = new Map(inputs);
      inputs.set(e.role, at);
    }
  }
  return {inputs, mailboxTask, unusualDispatch};
}

// 조각 하나를 받아 다음 상태를 돌려준다. 내준 적 있는 상태(shared)는 바뀌는 것만 복사한다(앞 손잡이는 그대로다).
export function advanceWatchPart(part, entries) {
  if (!entries.length) return part;
  const owned = !part.shared, projected = part.view === 'projected';
  const states = owned ? watchFolds.absorb(part.states, part.view, entries)
    : watchFolds.advance(part.states, part.view, entries);
  let window = part.window;
  if (projected) {
    if (owned) {
      window.push(...entries);
      if (window.length > WATCH_WINDOW * 2) window.splice(0, window.length - WATCH_WINDOW);
    } else window = window.concat(entries).slice(-WATCH_WINDOW);
  }
  return {...part, states, window, count: part.count + entries.length,
    tail: owned ? part.tail : part.tail.concat(entries),
    ...(projected ? absorbFacts(part, entries, owned) : {})};
}

// 수집을 마칠 때: 꼬리 창을 고정 길이로 자르고 손잡이를 만든다. 다음 수집은 이 상태를 shared로 이어 받는다.
// 꼬리는 (from, position] 사이에 붙은 사건이다. 처음 읽은 수집(from=null)과, 새 사건 없이 카드·업무·역할 사실만 바뀌어
// 같은 위치에서 다시 만든 수집(from=position)은 빈 꼬리다(조각이 든 직전 증분을 다시 내주지 않는다).
export function sealWatchPart(part, {generation, position, from, facts = {}, query}) {
  const window = part.window.length > WATCH_WINDOW ? part.window.slice(-WATCH_WINDOW) : part.window;
  const sealed = {...part, window, shared: true, tail: []};
  const extra = part.view === 'projected'
    ? {inputs: part.inputs, mailboxTask: part.mailboxTask, unusualDispatch: part.unusualDispatch} : {};
  const tail = from === null || from === position ? [] : part.tail;
  const handle = createWatchLedgerHandle({view: part.view, generation, position, count: part.count, from,
    tail, window, states: part.states, facts: {...facts, ...extra}, query});
  return {part: sealed, handle};
}

// 정기 대조용: 접힌 상태와 투영 사실의 지문.
export function watchPartDigests(part, hashOf) {
  const digests = watchFolds.digests(part.view, part.states);
  if (part.view === 'projected') {
    digests.inputs = hashOf(JSON.stringify([[...part.inputs], part.mailboxTask, part.unusualDispatch]));
  }
  return digests;
}
