// Why: 감시의 우편 후보·답변 대기·최근 문맥을 같은 원장 수집의 상태표에서 읽는다.
// 10배 과거에도 후보 보관은 현재 미확인/답 대기 수와 역할당 12개다. 원장 사건 배열은 들지 않는다:
// readEntries()와 project()는 수집 손잡이(세대·위치·접힌 상태·꼬리 창·호출 시점 조회)만 돌려준다.
import {beginWatchInitial} from './watch-replay-metrics.mjs';
import {withWatchMailboxViews, mailReminderCandidates, mailWaitingLetters,
  mailRecentLetters} from './mail-view.mjs';
import {rememberMailboxQueries} from './mailbox-queries.mjs';
import {taskIdentity, taskConnectionError} from './task-identity.mjs';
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
  WATCH_KIND_HOLD_ROWS, watchKindCounts, hasWatchKindTable} from './watch-kind-state.mjs';
import {emptyWatchPart, advanceWatchPart, sealWatchPart, watchPartDigests, WATCH_WINDOW} from './watch-collection.mjs';
import {decodeMailValue, mailScopeOf} from './mail-view-store.mjs';
import {isWatchLedgerHandle} from './watch-ledger-handle.mjs';
import {createWatchLedgerQuery, emptyWatchLedgerQuery} from './watch-ledger-query.mjs';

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
// 감시 투영 메타(적용 위치·남긴 건수). 주소 해석 뒤 사건 수를 이 값과 맞춰 본다.
const projectionMeta = db => {
  const saved = db.prepare('SELECT value FROM watch_mail_projection WHERE id=1').get();
  return saved ? JSON.parse(saved.value) : null;
};
// 바깥에서 준 배열 또는 손잡이를 배열 판정에 넘길 사건 목록으로. 손잡이는 호출 동안만 전부 읽는다(보관하지 않는다).
const listOf = entries => isWatchLedgerHandle(entries) ? entries.scan(null) : entries;

export function createWatchMailReader(home, readEntries = null,
  {readCards = null, readWorks = null, readRoles = () => [], metrics = null} = {}) {
  const snapshots = new WeakMap();
  const ledger = createWatchLedgerView(metrics);
  let last = null, firstRead = true, kindChecked = null;
  // 정기 대조가 볼 우편 상태 구획: 이 감시기가 마지막으로 읽은 구획이다. 읽은 적이 없으면 지금 이름 묶음의 구획이다.
  const activeMailScope = () => last?.mailScope ?? mailScopeOf('watch');
  // 새 조각을 조회별 상태(접힌 상태·투영 사실·꼬리 창)에 반영한다. 감시 투영에 남은 위치만 주소 해석해 projected에 넣는다.
  // 원장이 10배면 처음 읽기의 조각 수만 10배다. 조각은 반영한 뒤 버린다.
  const advance = (raw, view, cards) => {
    const projected = view?.store ? view : null;
    const revision = projected?.info.generation ?? null, before = ledger.peek()?.extra ?? null;
    // 주소 해석기와 소속 조회는 새 사건이 있을 때만 만든다(변화 없는 주기에 카드 수만큼 일하지 않는다).
    let identity = null, member = null;
    const led = ledger(raw.store?.viewStore ?? null, raw.info, {
      // 감시 투영이 다시 만들어졌으면(주소 충돌 등) 주소 해석 뒤 상태를 이어 쓸 수 없다. 처음부터 다시 접는다.
      restart: before && before.revision !== revision ? 'reset' : null,
      start: previous => previous
        ? {revision, raw: {...previous.raw, shared: true, tail: []},
          projected: previous.projected && {...previous.projected, shared: true, tail: []}}
        : {revision, raw: emptyWatchPart('raw'), projected: projected ? emptyWatchPart('projected') : null},
      step(acc, entries, positions) {
        const next = {...acc, raw: advanceWatchPart(acc.raw, entries)};
        if (!acc.projected) return next;
        identity ??= taskIdentity(cards);
        member ??= raw.store.prepare(
          "SELECT position FROM views WHERE domain='watch' AND position>=? AND position<=?");
        const kept = new Set(member.all(positions[0], positions.at(-1)).map(row => row.position)), shown = [];
        for (const [index, entry] of entries.entries()) {
          if (kept.has(positions[index])) shown.push(identity.projectEntry(entry));
        }
        next.projected = advanceWatchPart(acc.projected, shown);
        return next;
      },
    });
    const part = led.extra?.projected;
    if (part && led.changed) {
      if (!part.shared && part.window.length > WATCH_WINDOW) part.window.splice(0, part.window.length - WATCH_WINDOW);
      if (part.count !== projectionMeta(raw.store.db)?.count) {
        ledger.reset();
        throw new Error('감시 투영 사건 개수 불일치');
      }
    }
    return led;
  };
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
          // 프로세스가 그 세대의 색인을 처음 볼 때만 실제 행 수를 기록과 맞춰 본다(밖에서 지워진 행을 첫 읽기에서 다시 만든다).
          const out = applyWatchKindState(db, source, info, {limit:WATCH_KIND_HOLD_ROWS,
            cold:kindChecked !== info.generation});
          if (out.done) kindChecked = info.generation;
          return out.done;
        };
        const collect = () => withWatchMailboxViews(home, ({raw, projected, cards}) => {
          let works = null;
          try { works = readWorks?.() ?? null; } catch { /* 기존 readWorks 오류 경계에서 보고한다. */ }
          const injected = readEntries ? readEntries() : null;
          const led = readEntries ? null : advance(raw, projected, cards);
          const rawBounds = led && capturedBounds(raw, last?.rawBounds, last?.key);
          const projectedBounds = led && projected &&
            capturedBounds(projected, last?.projectedBounds, last?.projectedKey);
          const roleState = !readEntries && projected &&
            applyWatchRoleState(home, projected.store?.viewStore, projected.info, cards, metrics);
          const roleStateKey = roleState &&
            JSON.stringify([roleState.generation, roleState.revision, roleState.stateVersion]);
          const roleFacts = roleStateKey && last?.roleStateKey === roleStateKey &&
            last.cards === cards && sameRoleCards(last.roleFacts, cards) ? last.roleFacts :
            roleState && !roleState.legacyRequired ? captureWatchRoleState(projected.store, cards) : null;
          const state = !readEntries && projected &&
            applyWatchWorkState(home, projected.store?.viewStore, projected.info, cards, metrics);
          const factsKey = state && JSON.stringify([state.generation, state.revision, state.stateVersion]);
          const scopeFacts = factsKey && last?.factsKey === factsKey &&
            last.cards === cards && last.works === works && sameWatchCards(last.scopeFacts, cards) ? last.scopeFacts :
            state && !state.legacyRequired ? captureWatchScopeFacts(projected.store, cards, works,
              led.extra.raw.states.get('transfers').list) : null;
          const key = stateKey(raw.info), projectedKey = stateKey(projected?.info);
          const sameRaw = last?.key === key, sameRoles = last?.roleKey === roleKey;
          const queries = (view, previous, same, withRecent = false) =>
            same && (!withRecent || sameRoles) ? previous : {
            waiting:same ? previous.waiting : mailWaitingLetters(view.store),
            recent:new Map(withRecent ? roles.map(role => [role, mailRecentLetters(view.store, role)]) : []),
          };
          return {injected, led, extra:led?.extra ?? null, stored:Boolean(raw.store), rawBounds, projectedBounds,
            generation:raw.info.generation, mailScope:projected?.store?.scope ?? null,
            key, projectedKey, cards, works, factsKey, scopeFacts,
            roleKey, roleStateKey, roleFacts, projectionGeneration:projected?.info.generation,
            addresses:cards?.map(card => [card.key, card.id]),
            letters:sameRaw ? last.letters : mailReminderCandidates(raw.store),
            rawQueries:queries(raw, last?.rawQueries, sameRaw, true),
            projectedQueries:projected ? queries(projected, last?.projectedQueries,
              last?.projectedKey === projectedKey && Boolean(last?.projectedQueries)) : null};
        }, readCards, metrics, indexReady);
        let value = collect();
        while (!value) { buildWatchKindState(home); value = collect(); }
        // commit 실패 때는 이전 정상 후보로 대체하지 않는다.
        if (last && last.injected === value.injected && last.extra === value.extra && last.key === value.key &&
            last.projectedKey === value.projectedKey &&
            last.cards === value.cards && last.works === value.works && last.factsKey === value.factsKey &&
            last.scopeFacts === value.scopeFacts && last.roleKey === roleKey &&
            last.roleFacts === value.roleFacts && last.roleStateKey === value.roleStateKey) return last.entries;
        let entries;
        if (readEntries) {
          // 바깥에서 준 배열(시험·CLI): 이미 내준 수집의 판정은 뒤의 설정·카드 주소 변화로 바꾸지 않는다.
          // 그래서 같은 배열을 다시 받으면 부르는 쪽 배열의 참조 사본을 새 수집의 열쇠로 쓴다(감시기 경로가 아니다).
          entries = snapshots.has(value.injected) ? [...value.injected] : value.injected;
        } else {
          // 같은 사건이어도 카드·업무·역할 사실이 바뀌면 새 손잡이다(앞 손잡이의 판정은 그대로 둔다).
          const {led} = value, fresh = led.changed && !led.continued;
          const sameEvents = last?.extra === value.extra;
          entries = value.handle = sealWatchPart(value.extra.raw, {generation:led.generation, position:led.position,
            from:sameEvents ? led.position : fresh ? null : led.from, facts:{bounds:value.rawBounds},
            query:value.stored ? createWatchLedgerQuery(home, {view:'raw', generation:led.generation,
              position:led.position}) : emptyWatchLedgerQuery}).handle;
          value.from = sameEvents ? led.position : fresh ? null : led.from;
          value.position = led.position;
        }
        delete value.led;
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
          openWatchStateSnapshot(home, ledgerViewPath(home), readCards, activeMailScope),
        // 열쇠를 안 주면 전부 비운다. 종류 색인 메타는 값이 깨져 있어도(읽지 못해도) 표가 있으면 지운다.
        reset: (keys = []) => withLedgerView(home, db => {
          if (!keys.length || keys.some(key => !['kind-index', 'watch-folds', 'ledger-array'].includes(key))) {
            db?.exec('DELETE FROM watch_mail_projection');
          }
          if ((!keys.length || keys.includes('kind-index')) && db && hasWatchKindTable(db)) {
            db.exec('DELETE FROM watch_kind_meta');
          }
        }),
      },
      // 접힌 상태·투영 사실·건수를 고정 snapshot의 원본에서 처음부터 다시 접어 지금 상태와 비교한다(감시기 RAM의 것은 쓰지 않는다).
      // 꼬리 창 자체는 지문에 넣지 않는다(watchPartDigests). 받은 사건의 대조는 구간 지문(ledger-array)이 맡는다.
      // 원장이 10배면 다시 접는 시간이 10배다. 조각마다 pause로 양보한다.
      foldDiffs: async (snapshot, pause = async () => {}, chunkRows = 500) => {
        const live = ledger.peek();
        if (!live?.extra || !last?.handle || live.generation !== snapshot.info.generation ||
            live.position !== snapshot.info.position) return [];
        const store = {source:snapshot.source, prepare:sql => snapshot.db.prepare(sql)};
        const projector = domainProjector(null), identity = taskIdentity(snapshot.cards);
        const member = snapshot.db.prepare(
          "SELECT position FROM views WHERE domain='watch' AND position>=? AND position<=?");
        let raw = emptyWatchPart('raw'), projected = live.extra.projected ? emptyWatchPart('projected') : null;
        for (let at = 0; ;) {
          const chunk = readWatchRows(store, projector, at, live.position, chunkRows);
          if (!chunk.rows) break;
          raw = advanceWatchPart(raw, chunk.entries);
          if (projected) {
            const kept = new Set(member.all(chunk.positions[0], chunk.positions.at(-1)).map(row => row.position));
            projected = advanceWatchPart(projected, chunk.entries.filter((entry, index) => kept.has(chunk.positions[index]))
              .map(entry => identity.projectEntry(entry)));
          }
          at = chunk.last;
          await pause();
        }
        const hashOf = text => createHash('sha256').update(text).digest('hex');
        const diffs = [];
        for (const [view, left, right] of [['raw', live.extra.raw, raw], ['projected', live.extra.projected, projected]]) {
          if (!left) continue;
          const a = watchPartDigests(left, hashOf), b = watchPartDigests(right, hashOf);
          a.count = String(left.count); b.count = String(right.count);
          for (const name of Object.keys(a)) {
            if (a[name] !== b[name]) diffs.push({name:view + '/' + name, live:a[name], replayed:b[name]});
          }
          await pause();
        }
        if (!diffs.length) return [];
        const fingerprint = createHash('sha256').update(JSON.stringify(diffs)).digest('hex').slice(0,12);
        return [{key:'watch-folds', fingerprint, detail:diffs.map(d => d.name).join(', ')}];
      },
      kindCounts: () => withLedgerView(home, db => db && watchKindCounts(db)),
      // 증분 상태(세대·위치·누적 건수)만 내준다. 사건 배열은 없다.
      peek: () => {
        const live = ledger.peek();
        return live && {generation:live.generation, position:live.position, count:live.count, skipped:live.skipped};
      },
      // 구간 지문 대조: 지난 대조 뒤로 꼬리로 받은 구간의 지문을 고정해 내주고, 일치하면 구간 시작을 옮긴다.
      segment: () => ledger.segment(),
      confirmSegment: mark => ledger.confirmSegment(mark),
      newProjector: () => domainProjector(null),
      info: () => withLedgerView(home, (cache, info) => ({generation:info.generation, position:info.position})),
      // 가벼운 대조용: 적용 위치와 그 위치까지의 총건수를 같은 읽기에서 함께 준다.
      positionAndTotal: () => withLedgerView(home, (cache, info) => {
        const counts = cache?.prepare("SELECT value FROM meta WHERE key='counts'").get()?.value;
        return {position:info.position, total:counts ? JSON.parse(counts)['']?.total ?? 0 : 0};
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
          const live = applyWatchRoleState(home, projected.store?.viewStore, projected.info, cards, metrics);
          const db = projected.store;
          const count = table => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
          return live && {sessions: count('watch_role_sessions'), metaSessions: live.sessionCount,
            dispatches: count('watch_role_dispatches'), metaDispatches: live.dispatchCount};
        }, readCards, metrics),
        live: () => withWatchMailboxViews(home, ({projected, cards}) => {
          if (!projected || !cards) return null;
          const live = applyWatchRoleState(home, projected.store?.viewStore, projected.info, cards, metrics);
          const meta = roleMetaOf(projected.store.db);
          return live && meta && {position: meta.position, generation: meta.generation, digest: roleStateDigest(projected.store.db, meta),
            cardsKey: JSON.stringify(cards.map(card => [card.key, card.id])), cards};
        }, readCards, metrics),
        // 기존 접근점도 원본에서 만든 독립 투영으로 재생한다.
        async replay({upTo, cards, chunkPositions = 2000, yieldNow}) {
          const snapshot = openWatchStateSnapshot(home, ledgerViewPath(home), () => cards, activeMailScope);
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
    // 옛 손잡이·접힌 상태·구간 지문·꼬리 창을 여기서 먼저 놓는다(다시 읽는 동안 옛 것과 새 것이 겹치지 않는다).
    resetIncremental() {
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
      // 이 길은 호출 동안만 원문 전체를 읽어 평범한 배열을 돌려준다(그 주기가 끝나면 놓인다). 원장이 10배면 이 읽기가 10배다.
      if (readEntries || !value?.projectedQueries || !value.extra?.projected || value.cards !== cards ||
          value.addresses.length !== cards.length ||
          !value.addresses.every(([key, id], index) => key === cards[index].key && id === cards[index].id)) {
        return project(listOf(entries), cards);
      }
      if (!value.projected) {
        const identity = taskIdentity(cards);
        value.projected = sealWatchPart(value.extra.projected, {generation:value.projectionGeneration,
          position:value.position, from:value.from, facts:{scope:value.scopeFacts, bounds:value.projectedBounds},
          query:value.stored ? createWatchLedgerQuery(home, {view:'projected', generation:value.generation,
            position:value.position, revision:value.projectionGeneration,
            projectEntry:identity.projectEntry}) : emptyWatchLedgerQuery}).handle;
        rememberMailboxQueries(value.projected, value.projectedQueries);
        rememberWatchScopeFacts(value.projected, cards, value.scopeFacts);
        rememberWatchRoleState(value.projected, cards, value.roleFacts);
      }
      return value.projected;
    },
  };
}
