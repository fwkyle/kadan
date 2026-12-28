// Why: 감시 수집 손잡이의 드문 조회(종류·범위·카드 주소)를 상주 배열 없이 답한다.
// 호출마다 읽기 전용 연결 두 개(조회 캐시·원본)를 열어 그 수집의 위치까지만 읽고 닫는다. 조회 캐시 쓰기 잠금은 잡지 않는다.
// 이 데이터가 10배면? 종류·카드 조회는 해당 행 수만큼, scan(색인 없는 종류)만 한 번 흘려 읽는 시간이 10배다. 상주는 0이다.
import {DatabaseSync} from 'node:sqlite';
import {openDatabase} from './storage.mjs';
import {ledgerViewPath, metaGet} from './ledger-view-store.mjs';
import {domainProjector} from './ledger-domains.mjs';
import {loadWatchRows, readWatchRows} from './watch-ledger-view.mjs';
import {WATCH_KINDS, watchKindMeta, WATCH_KIND_VERSION} from './watch-kind-state.mjs';

const CHUNK = 256;
// 다른 프로세스가 조회 캐시를 여닫는 짧은 순간(마지막 연결 닫기·WAL 복구)에는 읽기도 잠긴다. 곧바로 실패하지 않고 이만큼 기다린다.
// 쓰는 쪽(openLedgerView)과 원본(openDatabase)의 대기와 같은 값이다. 최악 지연은 docs/watch-thresholds.md에 있다.
export const WATCH_QUERY_BUSY_MS = 15_000;

// 수집 뒤에 조회 캐시가 다시 만들어져 옛 손잡이로는 답할 수 없다는 오류. 다음 수집의 새 손잡이는 정상이라
// 감시기는 잠금 오류처럼 그 주기만 건너뛴다(watch-runner.mjs). 조회 위치 손상처럼 원인을 모르는 오류에는 붙이지 않는다.
const VIEW_CHANGED = 'KADAN_WATCH_VIEW_CHANGED';
const viewChanged = why => Object.assign(new Error(`감시 수집 손잡이: ${why}`), {code: VIEW_CHANGED});
export const isWatchViewChanged = error => error?.code === VIEW_CHANGED;

// 호출 시점 조회 횟수(진단·시험용). 변화 없는 주기에는 늘지 않아야 한다.
export const watchLedgerQueryStats = {opens: 0};

export const emptyWatchLedgerQuery = {kind: () => [], lastOf: () => null, since: () => [], scan: () => [], refs: () => []};

// 수집 하나에 묶인 조회 묶음. view 'projected'는 감시 투영에 남은 위치만 읽고 projectEntry(그 수집의 카드 주소 해석)를 적용한다.
// 세대(와 투영 revision)가 그 수집과 다르면 다른 원장을 읽게 되므로 던진다(실패 닫힘, 다음 주기의 새 손잡이가 다시 읽는다).
export function createWatchLedgerQuery(home, {view, generation, position, revision = null, projectEntry = null}) {
  const domain = view === 'projected' ? 'watch' : '';
  const project = entry => projectEntry ? projectEntry(entry) : entry;
  const use = read => {
    watchLedgerQueryStats.opens++;
    const db = new DatabaseSync(ledgerViewPath(home), {readOnly: true, timeout: WATCH_QUERY_BUSY_MS});
    let source;
    try {
      db.exec('BEGIN');
      if (metaGet(db, 'generation') !== generation) throw viewChanged('조회 캐시 세대가 바뀜');
      if (view === 'projected') {
        const saved = db.prepare('SELECT value FROM watch_mail_projection WHERE id=1').get();
        if (!saved || JSON.parse(saved.value).revision !== revision) throw viewChanged('감시 투영이 바뀜');
      }
      source = openDatabase(home, {readOnly: true});
      source.exec('BEGIN');
      return read(db, source);
    } finally {
      try { source?.close(); } finally { db.close(); }
    }
  };
  const projector = domainProjector(null);
  // 카드 참조 색인에는 조회에 안 보이는 원본 줄도 있어, 그 조회(통합·감시 투영)에 남은 위치만 읽는다.
  const member = db => {
    const query = db.prepare('SELECT 1 FROM views WHERE domain=? AND position=?');
    return {get: pos => query.get(domain, pos)};
  };
  const load = (db, source, positions) => {
    const row = db.prepare('SELECT position,stream,seq FROM source_rows WHERE position=?');
    const inView = member(db), result = [];
    for (let at = 0; at < positions.length; at += CHUNK) {
      const rows = positions.slice(at, at + CHUNK).filter(pos => inView.get(pos)).map(pos => {
        const found = row.get(pos);
        if (!found) throw new Error('감시 수집 손잡이: 조회 위치 손상');
        return found;
      });
      for (const entry of loadWatchRows(source, projector, rows)) result.push(project(entry));
    }
    return result;
  };
  // 종류 색인이 이 수집의 위치까지 적용돼 있어야 한다. 같은 세대에서 색인은 앞으로만 가고, 뒤처지는 것은
  // 정기 대조가 색인을 비워 다시 만들게 한 때뿐이다(다음 수집이 다시 만든다).
  const indexReady = db => {
    const meta = watchKindMeta(db);
    if (!meta || meta.version !== WATCH_KIND_VERSION || meta.generation !== generation || !(meta.position >= position)) {
      throw viewChanged('종류 색인이 이 수집보다 뒤처짐');
    }
  };
  const kindPositions = (db, names, {after = 0, upTo = position, key = null} = {}) => {
    indexReady(db);
    const end = Math.min(upTo, position), found = [];
    const query = db.prepare(`SELECT position FROM watch_kind_rows
      WHERE kind=? AND position>? AND position<=? ${key === null ? '' : 'AND key=?'} ORDER BY position`);
    for (const name of names) {
      for (const row of query.iterate(...(key === null ? [name, after, end] : [name, after, end, key]))) found.push(row.position);
    }
    return names.length > 1 ? found.sort((a, b) => a - b) : found;
  };
  const stream = (db, source, keep, after = 0) => {
    const store = {source, prepare: sql => db.prepare(sql)}, result = [];
    let at = after;
    while (true) {
      const chunk = readWatchRows(store, projector, at, position, CHUNK, domain);
      if (!chunk.rows) break;
      for (const entry of chunk.entries) {
        const shown = project(entry);
        if (!keep || keep.has(shown?.kind)) result.push(shown);
      }
      at = chunk.last;
    }
    return result;
  };
  return {
    kind: (names, range) => use((db, source) => load(db, source, kindPositions(db, names, range))),
    lastOf: (name, key) => use((db, source) => {
      indexReady(db);
      const inView = member(db);
      const rows = db.prepare(`SELECT position FROM watch_kind_rows WHERE kind=? AND position<=?
        ${key === null ? '' : 'AND key=?'} ORDER BY position DESC`);
      for (const row of rows.iterate(...(key === null ? [name, position] : [name, position, key]))) {
        if (inView.get(row.position)) return load(db, source, [row.position])[0] ?? null;
      }
      return null;
    }),
    since: after => use((db, source) => stream(db, source, null, after)),
    scan: kinds => use((db, source) => kinds && kinds.every(name => WATCH_KINDS.has(name))
      ? load(db, source, kindPositions(db, kinds)) : stream(db, source, kinds && new Set(kinds))),
    refs: (cards, extra) => use((db, source) => {
      const found = new Set(extra.length ? kindPositions(db, extra) : []);
      const full = db.prepare('SELECT position FROM card_refs WHERE card=? AND position<=?');
      const short = db.prepare('SELECT position FROM short_refs WHERE card=? AND position<=?');
      for (const card of new Set(cards)) {
        if (typeof card !== 'string' || !card) continue;
        for (const row of full.iterate(card, position)) found.add(row.position);
        for (const row of short.iterate(card.split('/').at(-1), position)) found.add(row.position);
      }
      return load(db, source, [...found].sort((a, b) => a - b));
    }),
  };
}
