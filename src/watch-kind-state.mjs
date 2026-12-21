// Why: 감시 소비자가 "이 종류의 사건"을 찾으려고 원장 배열 전체를 훑지 않게, 종류 → 위치 색인을 조회 캐시에 둔다.
// 쓰는 곳은 감시기 하나다. 자기 판·세대·적용 위치를 자기 메타에 두고, 어긋나면 이 두 표만 비우고 다시 만든다
// (조회 캐시 본체·우편 상태·대시보드 상태표의 판과 무관). 통합 조회(views domain '')에 보이는 사건만 넣는다.
// 이 데이터가 10배면? 평소엔 새 사건 수만큼만 읽고 넣는다. 처음 만들 때만 전체를 읽으며, 그때는 limit 행마다 끊어
// 부르는 쪽이 잠금을 풀었다 다시 잡는다(buildWatchKindState). 표 크기는 감시가 찾는 종류의 건수에 비례한다.
import {domainProjector} from './ledger-domains.mjs';
import {readWatchRows} from './watch-ledger-view.mjs';
import {withLedgerView} from './ledger-view.mjs';

export const WATCH_KIND_VERSION = 1;
// 한 쓰기 잠금에서 적용하는 최대 원문 행 수와 원문 묶음 크기(dashboard-state-store.mjs의 HOLD_ROWS·BATCH와 같은 값).
export const WATCH_KIND_HOLD_ROWS = 4000;
const BATCH = 500;

const text = value => typeof value === 'string' ? value : '';
const bySession = entry => text(entry.session);
const none = () => '';
// 종류 → 대표 열쇠 하나. 감시 소비자가 종류로 찾는 사건만 적는다(send·mail-read·plan·watch-cycle·watch-scope는 넣지 않는다).
const KEYS = new Map([
  ['start', bySession], ['stop', bySession], ['revive', entry => text(entry.session ?? entry.target)],
  ['alert', entry => text(entry.id)],
  ['handover', entry => text(entry.handoverId)],
  ['done', entry => text(entry.role)],
  ['rate-limit-retry', entry => text(entry.key)],
  ['queue-resume', entry => text(entry.key)],
  ['auto-continue-resume', bySession],
  ['account-copy', bySession],
  ['watch-mail-reminder', entry => text(entry.mailId)],
  ['watch-mail-held', entry => text(entry.role)],
  ['watch-ai-request', bySession], ['watch-ai-report', bySession], ['watch-ai-retired', bySession],
  ['watch-ai-call', bySession], ['watch-ai-delivery', entry => text(entry.requestId)],
  ['sleeping-question-notice', entry => text(entry.role)],
  ['hierarchy-prune', none], ['autopilot', none], ['ocx-refresh', none],
]);
export const WATCH_KINDS = new Set(KEYS.keys());
export const watchKindKey = entry => KEYS.get(entry?.kind)?.(entry) ?? null;

const schema = `
  CREATE TABLE watch_kind_meta (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
  CREATE TABLE watch_kind_rows (
    kind TEXT NOT NULL, key TEXT NOT NULL, position INTEGER NOT NULL,
    PRIMARY KEY(kind,key,position)
  ) WITHOUT ROWID;
  CREATE INDEX watch_kind_position ON watch_kind_rows(kind,position);
`;
const hasTable = db => Boolean(db.prepare(
  "SELECT 1 FROM sqlite_master WHERE type='table' AND name='watch_kind_meta'"
).get());
export function watchKindMeta(db) {
  if (!hasTable(db)) return null;
  const saved = db.prepare('SELECT value FROM watch_kind_meta WHERE id=1').get();
  try { return saved ? JSON.parse(saved.value) : null; } catch { return null; }
}
const whole = value => Number.isSafeInteger(value) && value >= 0;
export const validWatchKindMeta = (meta, info) => Boolean(meta) && meta.version === WATCH_KIND_VERSION &&
  meta.generation === info.generation && whole(meta.position) && whole(meta.count) && meta.position <= info.position;

// 정식 reducer. db는 조회 캐시(또는 정기 대조의 임시 DB), info는 {generation, position}.
// limit 행을 적용하면 멈추고 done:false를 돌려준다(부르는 쪽이 커밋하고 다시 부른다). 덜 만든 표는 done이 참이 될 때까지 읽지 않는다.
export function applyWatchKindState(db, source, info, {limit = Infinity} = {}) {
  if (!hasTable(db)) db.exec(schema);
  let meta = watchKindMeta(db);
  const rebuilt = !validWatchKindMeta(meta, info);
  if (!rebuilt && meta.position === info.position) return {...meta, applied:0, rebuilt, done:true};
  if (rebuilt) {
    // 판·세대가 바뀐 큰 표를 비우는 동안에도 같은 쓰기 잠금 상한을 지킨다.
    if (Number.isFinite(limit)) {
      const removed = db.prepare(`DELETE FROM watch_kind_rows WHERE (kind,key,position) IN
        (SELECT kind,key,position FROM watch_kind_rows LIMIT ?)`).run(limit).changes;
      if (removed) {
        db.exec('DELETE FROM watch_kind_meta');
        return {applied:0, removed, rebuilt, done:false};
      }
    } else db.exec('DELETE FROM watch_kind_rows');
    meta = {version: WATCH_KIND_VERSION, generation: info.generation, position: 0, count: 0};
  }
  const before = meta.position, insert = db.prepare('INSERT OR IGNORE INTO watch_kind_rows VALUES(?,?,?)');
  const projector = domainProjector(null), store = {source, prepare:sql => db.prepare(sql)};
  let applied = 0, exhausted = false;
  while (applied < limit) {
    const page = readWatchRows(store, projector, meta.position, info.position, Math.min(BATCH, limit - applied));
    if (!page.rows) { exhausted = true; break; }
    for (const [i, entry] of page.entries.entries()) {
      const position = page.positions[i];
      const key = watchKindKey(entry);
      if (key !== null) meta.count += insert.run(entry.kind, key, position).changes;
      meta.position = position;applied++;
    }
  }
  // 남은 보이는 사건이 없으면 캐시 끝까지 적용한 것이다(안 보이는 위치는 건너뛴다).
  if (exhausted) meta.position = info.position;
  const done = meta.position === info.position;
  if (rebuilt || applied || before !== meta.position) {
    db.prepare(`INSERT INTO watch_kind_meta VALUES(1,?)
      ON CONFLICT(id) DO UPDATE SET value=excluded.value`).run(JSON.stringify(meta));
  }
  return {...meta, applied, rebuilt, done};
}

const sleeper = new Int32Array(new SharedArrayBuffer(4));
// 감시기는 잠금 재시도를 자면서 기다리는 다른 연결이 커밋 사이를 놓치지 않게, 첫 조각 뒤와 8조각마다 120ms를 비운다
// (prewarmDashState와 같은 간격). 그 밖의 조각 사이는 2ms.
const pauseBetween = chunks => { Atomics.wait(sleeper, 0, 0, chunks === 1 || chunks % 8 === 0 ? 120 : 2); };

// 처음 만들기·다시 만들기: 조각마다 withLedgerView 한 번(잠금 → 적용 → 커밋 → 닫기)을 쓴다.
// 이 데이터가 10배면? 조각 수만 10배다(조각당 잠금 시간은 같다).
export function buildWatchKindState(home, {holdRows = WATCH_KIND_HOLD_ROWS, pause = pauseBetween, onChunk = null} = {}) {
  if (!Number.isInteger(holdRows) || holdRows < 1 || holdRows > WATCH_KIND_HOLD_ROWS) {
    throw new RangeError('감시 종류 색인 조각 크기 확인 필요');
  }
  let chunks = 0;
  for (;;) {
    const started = performance.now();
    const out = withLedgerView(home, (db, info, source) => db
      ? applyWatchKindState(db, source, info, {limit: holdRows}) : {done: true, applied: 0});
    chunks++;
    try { onChunk?.({chunk: chunks, ms: performance.now() - started, applied: out.applied, done: out.done}); }
    catch { /* 계측으로 생성을 멈추지 않는다. */ }
    if (out.done) return {chunks};
    pause(chunks);
  }
}

// 가벼운 대조용: 기록된 행 수와 실제 행 수.
export function watchKindCounts(db) {
  const meta = watchKindMeta(db);
  if (!meta) return null;
  return {meta: meta.count, rows: db.prepare('SELECT count(*) AS n FROM watch_kind_rows').get().n,
    position: meta.position, generation: meta.generation};
}
