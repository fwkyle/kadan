// 수집 하나의 위치와 종류 색인을 원문·주소 해석 배열에 연결한다.
// 원장이 10배면 최초 색인 읽기는 해당 행 수만큼 늘고, 다음 수집은 새 위치만 더한다.
import {taskSend} from './ledger-domains.mjs';
import {WATCH_KINDS, watchKindKey} from './watch-kind-state.mjs';
import {createWatchFoldSet, createWatchLedgerHandle} from './watch-ledger-handle.mjs';
import {lastFold} from './watch-folds-core.mjs';
import {transfersFold} from './handover-state.mjs';
import {lifecycleFold} from './lifecycle-tail.mjs';
import {profilesFold} from './super-role.mjs';
import {cycleFolds} from './watch-cycle-folds.mjs';

export const watchFolds = createWatchFoldSet([lastFold, transfersFold, lifecycleFold, profilesFold, ...cycleFolds]);

function afterPosition(positions, after) {
  let low = 0, high = positions.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (positions[mid] <= after) low = mid + 1;
    else high = mid;
  }
  return low;
}

export function rawKindPositions(db, snapshot, previous) {
  const {generation, position, entries, positions} = snapshot;
  const extendsPrevious = previous?.generation === generation && previous.position <= position;
  if (extendsPrevious && previous.position === position) return previous;
  const byKind = new Map(extendsPrevious ? previous.byKind : []);
  const changed = new Map();
  const add = (kind, pos) => {
    if (!changed.has(kind)) changed.set(kind, []);
    changed.get(kind).push(pos);
  };
  if (extendsPrevious) {
    for (let i = afterPosition(positions, previous.position); i < entries.length; i++) {
      if (WATCH_KINDS.has(entries[i].kind)) add(entries[i].kind, positions[i]);
    }
  } else if (db) {
    for (const row of db.prepare('SELECT kind,position FROM watch_kind_rows ORDER BY kind,position').iterate()) {
      add(row.kind, row.position);
    }
  }
  for (const [kind, added] of changed) byKind.set(kind, (byKind.get(kind) ?? []).concat(added));
  return {byKind, generation, position};
}

export function createCollection(view, entries, positions, index, generation, previous, facts) {
  const {position, byKind} = index;
  const extendsPrevious = previous?.generation === generation && previous.position <= position;
  const tail = extendsPrevious ? entries.slice(afterPosition(positions, previous.position)) : entries;
  const kind = (names, {after = 0, upTo = position, key = null} = {}) => {
    const selected = [];
    for (const name of new Set(typeof names === 'string' ? [names] : names)) {
      const list = byKind.get(name) ?? [];
      for (let i = afterPosition(list, after); i < list.length && list[i] <= upTo; i++) selected.push(list[i]);
    }
    selected.sort((a, b) => a - b);
    const result = [];
    for (const pos of selected) {
      const i = afterPosition(positions, pos - 1);
      if (positions[i] === pos && (key === null || watchKindKey(entries[i]) === key)) result.push(entries[i]);
    }
    return result;
  };
  const states = extendsPrevious ? watchFolds.advance(previous.states, view, tail)
    : watchFolds.seed(view, kind(watchFolds.kinds(view)));
  // send는 SQL 종류 색인에 넣지 않는다. 입력 시각은 역할별 최대값만 남긴다.
  let inputs = extendsPrevious ? previous.inputs : new Map();
  let mailboxTask = Boolean(extendsPrevious && previous.mailboxTask);
  let unusualDispatch = Boolean(extendsPrevious && previous.unusualDispatch);
  if (view === 'projected') {
    for (const e of tail) {
      if (e.taskId && e.transport === 'mailbox' && ['send','done'].includes(e.kind)) mailboxTask = true;
      if (e.kind === 'dispatch' || (e.kind === 'send' && e.taskId && e.transport !== 'mailbox' &&
          !taskSend(e))) unusualDispatch = true;
      if (e.kind !== 'send' || e.transport === 'mailbox') continue;
      const at = Date.parse(e.t);
      if (Number.isFinite(at) && at > (inputs.get(e.role) ?? -Infinity)) {
        if (inputs === previous?.inputs) inputs = new Map(inputs);
        inputs.set(e.role, at);
      }
    }
  }
  const lastOf = (name, key) => {
    const list = byKind.get(name) ?? [];
    for (let i = list.length - 1; i >= 0; i--) {
      const at = afterPosition(positions, list[i] - 1);
      if (positions[at] === list[i] && (key === null || watchKindKey(entries[at]) === key)) return entries[at];
    }
    return null;
  };
  const query = {kind, lastOf, since: after => entries.slice(afterPosition(positions, after))};
  const handle = createWatchLedgerHandle({view, generation, position, count:entries.length, tail, states,
    facts:{...facts, inputs, mailboxTask, unusualDispatch}, query});
  return {generation, position, states, inputs, mailboxTask, unusualDispatch, handle};
}
