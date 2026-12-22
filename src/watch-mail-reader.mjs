// Why: 감시의 우편 후보·답변 대기·최근 문맥을 같은 원장 수집의 상태표에서 읽는다.
// 10배 과거에도 후보 보관은 현재 미확인/답 대기 수와 역할당 12개다. 원장 배열은 아직 남는다.
import {beginWatchInitial} from './watch-replay-metrics.mjs';
import {withWatchMailboxViews, mailReminderCandidates, mailWaitingLetters,
  mailRecentLetters} from './mail-view.mjs';
import {rememberMailboxQueries} from './mailbox-queries.mjs';
import {taskIdentity, taskConnectionError, projectedCompletionKey} from './task-identity.mjs';
import {createWatchLedgerView, readWatchRows} from './watch-ledger-view.mjs';
import {withLedgerView} from './ledger-view.mjs';
import {ledgerViewPath} from './ledger-view-store.mjs';
import {domainProjector} from './ledger-domains.mjs';
import {openDatabase, storageMode} from './storage.mjs';
import {createHash} from 'node:crypto';
import {applyWatchWorkState} from './watch-work-state.mjs';
import {captureWatchScopeFacts, rememberWatchScopeFacts, sameWatchCards} from './watch-scope-facts.mjs';
import {applyWatchRoleState} from './watch-role-state.mjs';
import {captureWatchRoleState, rememberWatchRoleState, sameRoleCards} from './watch-role-facts.mjs';
import {openWatchStateSnapshot, replayWatchStates} from './watch-sweep.mjs';

import {buildWatchKindState, applyWatchKindState, watchKindMeta, validWatchKindMeta,
  WATCH_KIND_HOLD_ROWS, watchKindCounts} from './watch-kind-state.mjs';
import {createCollection, rawKindPositions, watchFolds} from './watch-collection.mjs';
import {decodeMailValue} from './mail-view-store.mjs';
import {attachWatchLedgerHandle} from './watch-ledger-handle.mjs';

function capturedBounds(view, previous, oldKey) {
  const key = stateKey(view?.info);
  if (previous && oldKey === key) return previous;
  const bounds = new Map();
  if (view?.store) {
    const rows = view.store.prepare("SELECT key,value FROM mail_generation WHERE domain=? AND name='bounds'");
    for (const row of rows.iterate(view.store.scope)) bounds.set(row.key, decodeMailValue(row.value)?.time);
  }
  return {isPreviousAt(role, at) {
    const time = bounds.get(typeof role + ':' + JSON.stringify(role));
    const ms = typeof at === 'number' ? at : Date.parse(at);
    return time != null && Number.isFinite(ms) && time > ms;
  }};
}

const stateKey = info => info && JSON.stringify([
  info.mailGeneration, info.mailStateVersion, info.mailCount,
]);
const project = (entries, cards) => taskIdentity(cards).project(entries).filter(e => !taskConnectionError(e));

// SQL 투영 revision이 같고 원문이 이어지면 새 사건만 해석한다(별칭 뒤 최초 완료 규칙 포함).
// 안전한 주소 추가만 SQL revision을 보존한다. 다른 프로세스의 전체 재생도 같은 revision으로 구분한다.
// 앞 수집과 이어짐이 확인되지 않으면 처음부터 다시 해석한다. 결과는 project()와 같다.
function createProjectionMemo() {
  let memo = null;
  const extends_ = (previous, entries) => entries.length >= previous.raw.length &&
    (previous.raw.length === 0 || (entries[0] === previous.raw[0] &&
      entries[previous.raw.length - 1] === previous.raw[previous.raw.length - 1]));
  return (entries, cards, generation, positions) => {
    if (memo && memo.generation === generation && extends_(memo, entries)) {
      if (entries.length === memo.raw.length) {
        // 앞 배열에 붙인 상태표는 그 수집에서만 유효하다.
        return {out:memo.out.slice(), positions:memo.positions};
      }
      const added = [], addedPositions = [], identity = taskIdentity(cards);
      for (let index = memo.raw.length; index < entries.length; index++) {
        const entry = identity.projectEntry(entries[index]), key = projectedCompletionKey(entry);
        if (key !== null) {
          if (memo.seen.has(key)) continue;
          memo.seen.add(key);
        }
        if (!taskConnectionError(entry)) { added.push(entry); addedPositions.push(positions[index]); }
      }
      memo = {generation, raw:entries, seen:memo.seen, out:memo.out.concat(added),
        positions:memo.positions.concat(addedPositions)};
      return memo;
    }
    const identity = taskIdentity(cards), seen = new Set(), out = [], kept = [];
    for (const [index, raw] of entries.entries()) {
      const entry = identity.projectEntry(raw), key = projectedCompletionKey(entry);
      if (key !== null) {
        if (seen.has(key)) continue;
        seen.add(key);
      }
      if (!taskConnectionError(entry)) { out.push(entry); kept.push(positions[index]); }
    }
    memo = {generation, raw:entries, seen, out, positions:kept};
    return memo;
  };
}

// 역할·발령 상태표의 행·계수·적용 위치 지문. 무작위 revision과 부모 세대는 제외한다.
function roleStateDigest(db, meta) {
  const hash = createHash('sha256');
  hash.update(JSON.stringify(['version', 'position', 'stateVersion', 'sessionCount', 'dispatchCount',
    'nextRank', 'legacyRequired'].map(field => meta[field])));
  for (const [table, order] of [['watch_role_sessions', 'key'],
    ['watch_role_dispatches', 'session_key,task_key']]) {
    hash.update(table);
    for (const row of db.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).iterate()) {
      hash.update(JSON.stringify(row)).update('\n');
    }
  }
  return hash.digest('hex');
}
const roleMetaOf = db => {
  const saved = db.prepare('SELECT value FROM watch_role_meta WHERE id=1').get();
  return saved ? JSON.parse(saved.value) : null;
};
export function createWatchMailReader(home, readEntries = null,
  {readCards = null, readWorks = null, readRoles = () => [], metrics = null} = {}) {
  const snapshots = new WeakMap();
  const ledger = createWatchLedgerView(metrics);
  let projectMemo = createProjectionMemo(), latestProjected = null;
  let last = null, firstRead = true;
  return {
    readEntries() {
      const finishInitial = firstRead ? beginWatchInitial(metrics) : null;
      firstRead = false;
      try {
        const roles = [...new Set(readRoles())].sort(), roleKey = JSON.stringify(roles);
        // 조회 DB 잠금 다음 원본 snapshot. 실제 전송/OS 조회 전에 두 트랜잭션을 닫는다.
        const indexReady = (db, info, source) => {
          if (!db || readEntries) return true;
          const meta = watchKindMeta(db);
          if (!validWatchKindMeta(meta, info) || info.position - meta.position > WATCH_KIND_HOLD_ROWS) return false;
          return applyWatchKindState(db, source, info, {limit:WATCH_KIND_HOLD_ROWS}).done;
        };
        const collect = () => withWatchMailboxViews(home, ({raw, projected, cards}) => {
          let works = null;
          try { works = readWorks?.() ?? null; } catch { /* 기존 readWorks 오류 경계에서 보고한다. */ }
          const entries = readEntries ? readEntries() : ledger(raw.store, raw.info);
          const snapshot = !readEntries && ledger.peek();
          const index = snapshot && rawKindPositions(raw.store?.db, snapshot, last?.index);
          const rawBounds = snapshot && capturedBounds(raw, last?.rawBounds, last?.key);
          const projectedBounds = snapshot && projected &&
            capturedBounds(projected, last?.projectedBounds, last?.projectedKey);
          const rawCollection = snapshot && createCollection('raw', entries, snapshot.positions, index,
            snapshot.generation, last?.rawCollection, {bounds:rawBounds});
          const roleState = !readEntries && projected &&
            applyWatchRoleState(home, projected.store, projected.info, cards, metrics);
          const roleStateKey = roleState &&
            JSON.stringify([roleState.generation, roleState.revision, roleState.stateVersion]);
          const roleFacts = roleStateKey && last?.roleStateKey === roleStateKey &&
            last.cards === cards && sameRoleCards(last.roleFacts, cards) ? last.roleFacts :
            roleState && !roleState.legacyRequired ? captureWatchRoleState(projected.store, cards) : null;
          const state = !readEntries && projected &&
            applyWatchWorkState(home, projected.store, projected.info, cards, metrics);
          const factsKey = state && JSON.stringify([state.generation, state.revision, state.stateVersion]);
          const scopeFacts = factsKey && last?.factsKey === factsKey &&
            last.cards === cards && last.works === works && sameWatchCards(last.scopeFacts, cards) ? last.scopeFacts :
            state && !state.legacyRequired ? captureWatchScopeFacts(projected.store, cards, works,
              rawCollection.states.get('transfers').list) : null;
          const key = stateKey(raw.info), projectedKey = stateKey(projected?.info);
          const sameRaw = last?.key === key, sameRoles = last?.roleKey === roleKey;
          const queries = (view, previous, same, withRecent = false) =>
            same && (!withRecent || sameRoles) ? previous : {
            waiting:same ? previous.waiting : mailWaitingLetters(view.store),
            recent:new Map(withRecent ? roles.map(role => [role, mailRecentLetters(view.store, role)]) : []),
          };
          return {raw:entries, index, rawBounds, projectedBounds, rawCollection, positions:snapshot?.positions,
            key, projectedKey, cards, works, factsKey, scopeFacts, roleKey, roleStateKey, roleFacts,
            projectionGeneration:projected?.info.generation,
            addresses:cards?.map(card => [card.key, card.id]),
            letters:sameRaw ? last.letters : mailReminderCandidates(raw.store),
            rawQueries:queries(raw, last?.rawQueries, sameRaw, true),
            projectedQueries:projected ? queries(projected, last?.projectedQueries,
              last?.projectedKey === projectedKey && Boolean(last?.projectedQueries)) : null};
        }, readCards, metrics, indexReady);
        let value = collect();
        while (!value) { buildWatchKindState(home); value = collect(); }
        // commit 실패 때는 이전 정상 후보로 대체하지 않는다.
        if (last?.raw === value.raw && last.index === value.index && last.key === value.key && last.projectedKey === value.projectedKey &&
            last.cards === value.cards && last.works === value.works && last.factsKey === value.factsKey &&
            last.scopeFacts === value.scopeFacts && last.roleKey === roleKey &&
            last.roleFacts === value.roleFacts && last.roleStateKey === value.roleStateKey) return last.entries;
        // 이미 내준 수집의 판정은 뒤의 설정·카드 주소 변화로 바꾸지 않는다.
        const entries = snapshots.has(value.raw) ? value.raw.slice() : value.raw;
        attachWatchLedgerHandle(entries, value.rawCollection?.handle);
        rememberMailboxQueries(entries, value.rawQueries);
        last = {...value, entries};snapshots.set(entries, last);
        return entries;
      } finally { finishInitial?.(); }
    },
    // 정기 대조(watch-sweep.mjs)가 쓰는 읽기 전용 접근. 증분 상태를 들여다보고 처음부터 다시 만들 때만 쓴다.
    sweepAccess: {
      // 읽기 전용 연결로 현재 상태를 고정한다. 대조 전에 reducer를 적용해 손상을 숨기지 않는다.
      states: {
        open: () => !readCards || storageMode(home) === 'none' ? null :
          openWatchStateSnapshot(home, ledgerViewPath(home), readCards),
        reset: (keys = []) => withLedgerView(home, db => {
          if (!keys.length || keys.some(key => !['kind-index', 'watch-folds', 'ledger-array'].includes(key))) {
            db?.exec('DELETE FROM watch_mail_projection');
          }
          if (keys.includes('kind-index') && db && watchKindMeta(db)) db.exec('DELETE FROM watch_kind_meta');
        }),
      },
      foldDiffs: snapshot => {
        if (!last?.rawCollection || last.rawCollection.generation !== snapshot.info.generation ||
            last.rawCollection.position !== snapshot.info.position) return [];
        const info = {...snapshot.info, entries:last.raw, positions:last.positions};
        const index = rawKindPositions(snapshot.db, info, null);
        const compare = (view, entries, positions, live) => {
          const rebuilt = createCollection(view, entries, positions, index, live.generation, null, {});
          const left = watchFolds.digests(view, live.states), right = watchFolds.digests(view, rebuilt.states);
          if (view === 'projected') {
            const inputDigest = state => createHash('sha256').update(JSON.stringify(
              [[...state.inputs], state.mailboxTask, state.unusualDispatch])).digest('hex');
            left.inputs = inputDigest(live); right.inputs = inputDigest(rebuilt);
          }
          return Object.keys(left).filter(key => left[key] !== right[key]).map(key => ({
            name:view + '/' + key, live:left[key], replayed:right[key],
          }));
        };
        const diffs = compare('raw', last.raw, last.positions, last.rawCollection);
        if (last.projected && latestProjected) {
          diffs.push(...compare('projected', last.projected, last.projectedPositions, latestProjected));
        }
        if (!diffs.length) return [];
        const fingerprint = createHash('sha256').update(JSON.stringify(diffs)).digest('hex').slice(0,12);
        return [{key:'watch-folds', fingerprint, detail:diffs.map(d => d.name).join(', ')}];
      },
      kindCounts: () => withLedgerView(home, db => db && watchKindCounts(db)),
      peek: () => ledger.peek(),
      newProjector: () => domainProjector(null),
      info: () => withLedgerView(home, (cache, info) => ({generation:info.generation, position:info.position})),
      total: () => withLedgerView(home, cache => {
        const counts = cache?.prepare("SELECT value FROM meta WHERE key='counts'").get()?.value;
        return counts ? JSON.parse(counts)['']?.total ?? 0 : 0;
      }),
      // 전체 재생은 원본을 **하나의 고정 읽기 snapshot**에서 읽는다(독립검수 F5). 조각마다 새 transaction을 열면 그 사이 바뀐 내용이
      // 한 지문에 섞여 실제로 없던 상태가 diff(교체 가능)로 보인다. 원본 읽기 연결 하나가 BEGIN으로 snapshot을 붙잡고, 위치→행 대응은
      // 조회 DB(append-only)에서 읽는다. 긴 읽기 transaction은 WAL 정리(checkpoint)만 늦출 뿐 쓰기를 막지 않는다.
      openSnapshot() {
        if (storageMode(home) === 'none') return null;
        const source = openDatabase(home, {readOnly: true});
        try { source.exec('BEGIN'); source.prepare('SELECT 1 FROM events LIMIT 1').get(); }
        catch (error) { source.close();throw error; }
        return {
          readChunk: (after, upTo, projector, limit) => withLedgerView(home,
            db => readWatchRows({prepare: sql => db.prepare(sql), source},
              projector, after, upTo, limit)),
          close() { try { source.exec('ROLLBACK'); } finally { source.close(); } },
        };
      },
      // 열린 카드 수 불변식: 카드 읽기(증분 캐시)의 열린 카드 수 대 같은 snapshot의 카드 stream 끝 사건 상태 수.
      // '열린 상태' 집합은 watch-store-cache.mjs의 OPEN과 같다(assigned·ready·draft). 카드의 현재 상태는 마지막 사건이라
      // 정식 규칙과 SQL 집계가 갈릴 여지가 없어 넣었다(무작위 prefix 시험: tests/watch-sweep-open-cards.test.mjs).
      openCards: () => !readCards ? null : withLedgerView(home, (cache, info, source) => {
        if (!source) return null;
        const open = new Set(['assigned', 'ready', 'draft']);
        const list = readCards();
        const row = source.prepare(`SELECT count(*) AS n FROM heads WHERE stream GLOB 'cards/*/*/events.jsonl'
          AND json_extract(payload,'$.status') IN ('assigned','ready','draft')`).get();
        return {incremental: list.filter(card => open.has(card.status)).length, sql: row.n};
      }),
      // 역할·발령 상태표 대조(F7). 독자 SQL로 규칙을 다시 쓰지 않고 정식 reducer를 임시 DB에 처음부터 적용해 지문을 비교한다.
      roleState: {
        // 저렴한 대조: 행 수와 기록된 계수. 상태 행 유실을 매 바퀴 가까운 주기로 잡는다.
        counts: () => withWatchMailboxViews(home, ({projected, cards}) => {
          if (!projected || !cards) return null;
          const live = applyWatchRoleState(home, projected.store, projected.info, cards, metrics);
          const db = projected.store;
          const count = table => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
          return live && {sessions: count('watch_role_sessions'), metaSessions: live.sessionCount,
            dispatches: count('watch_role_dispatches'), metaDispatches: live.dispatchCount};
        }, readCards, metrics),
        live: () => withWatchMailboxViews(home, ({projected, cards}) => {
          if (!projected || !cards) return null;
          const live = applyWatchRoleState(home, projected.store, projected.info, cards, metrics);
          const meta = roleMetaOf(projected.store.db);
          return live && meta && {position: meta.position, generation: meta.generation, digest: roleStateDigest(projected.store.db, meta),
            cardsKey: JSON.stringify(cards.map(card => [card.key, card.id])), cards};
        }, readCards, metrics),
        // 기존 접근점도 원본에서 만든 독립 투영으로 재생한다.
        async replay({upTo, cards, chunkPositions = 2000, yieldNow}) {
          const snapshot = openWatchStateSnapshot(home, ledgerViewPath(home), () => cards);
          if (!snapshot) return null;
          try {
            if (snapshot.info.position !== upTo) return null;
            const result = await replayWatchStates(snapshot, chunkPositions,
              yieldNow ?? (() => new Promise(resolve => setImmediate(resolve))));
            return {digest: result['role-state'].digest, position: upTo};
          } finally { snapshot.close(); }
        },
        // 교체: 상태표 메타를 지워 다음 읽기가 처음부터 다시 만들게 한다(원장·조회 DB는 건드리지 않는다).
        reset: () => withWatchMailboxViews(home, ({projected}) => {
          projected?.store.db.exec('DELETE FROM watch_role_meta');
        }, readCards, metrics),
      },
      // 조회 DB가 적용한 영역별 마지막 순번과 원본 stream 끝 순번. 같은 snapshot에서 함께 읽는다.
      streamCursors: () => withLedgerView(home, (cache, info, source) => {
        const cursor = {}, max = {};
        if (!cache) return {cursor, max};
        for (const row of cache.prepare('SELECT stream, seq FROM cursors').all()) cursor[row.stream] = row.seq;
        const head = source.prepare('SELECT seq FROM heads WHERE stream=?');
        for (const stream of Object.keys(cursor)) max[stream] = head.get(stream)?.seq ?? 0;
        return {cursor, max};
      }),
    },
    // 교체: 증분 상태를 버려 다음 읽기가 원본에서 처음부터 다시 만들게 한다.
    resetIncremental() {
      projectMemo = createProjectionMemo();
      latestProjected = null;
      last = null;
      ledger.reset();
    },
    letters(entries) {
      const value = snapshots.get(entries);
      if (!value) throw new Error('감시 우편과 원장 수집 버전이 다릅니다');
      return value.letters;
    },
    project(entries, cards) {
      const value = snapshots.get(entries);
      // 그 사이 카드가 바뀌면 받은 카드로 예전과 똑같이 해석한다. 다른 시점 SQL 상태를 섞지 않는다.
      // 바깥에서 주입한 원문은 SQL 참조 색인이 증명한 자료가 아니므로 전체 해석한다.
      if (readEntries || !value?.projectedQueries || value.cards !== cards ||
          value.addresses.length !== cards.length ||
          !value.addresses.every(([key, id], index) => key === cards[index].key && id === cards[index].id)) {
        return project(entries, cards);
      }
      if (!value.projected) {
        const current = value === last;
        const memo = current ? projectMemo : createProjectionMemo();
        const projection = memo(entries, cards, value.projectionGeneration, value.positions);
        value.projected = projection.out;
        value.projectedPositions = projection.positions;
        const collection = createCollection('projected', projection.out, projection.positions, value.index,
          value.projectionGeneration, current ? latestProjected : null,
          {scope:value.scopeFacts, bounds:value.projectedBounds});
        attachWatchLedgerHandle(value.projected, collection.handle);
        if (current) latestProjected = collection;
        rememberMailboxQueries(value.projected, value.projectedQueries);
        rememberWatchScopeFacts(value.projected, cards, value.scopeFacts);
        rememberWatchRoleState(value.projected, cards, value.roleFacts);
      }
      return value.projected;
    },
  };
}
