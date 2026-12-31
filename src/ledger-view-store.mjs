// Why: 재생 가능한 조회 상태와 적용 위치만 별도 DB에 둔다. 사건 원본은 이 파일에서 쓰지 않는다.
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {assertTestHome} from './test-home-guard.mjs';
import {completionTaskShortId} from './ledger-domains.mjs';
import {isMailTransfer} from './mail-routing.mjs';
import {enableWal} from './storage.mjs';

const APP_ID = 1262767154;
const checked = new Map();
// v2: 접두 체크포인트 표가 생겼다. 파일 이름을 바꿔 v1 파일(옛 코드의 감시기가 쓰는 중일 수 있음)은 건드리지 않는다.
// v3: 완료 우편이 없는 완료도 우편 영역에 담고, 확정 인계 뒤의 새 완료를 중복으로 접지 않는다. 저장된 views·done_seen이 달라져
// 새 파일로 한 번 다시 만든다. 옛 코드의 감시기가 재시작 전까지 쓰는 v2 파일은 건드리지 않는다.
export const LEDGER_VIEW_VERSION = 3;
export const ledgerViewPath = home => path.join(home, '.cache', `ledger-view-v${LEDGER_VIEW_VERSION}.sqlite`);
export const viewDomains = [null, 'tasks', 'mail', 'mailbox', 'system'];
const schema = `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
  CREATE TABLE cursors (stream TEXT PRIMARY KEY, seq INTEGER NOT NULL, hash TEXT,
    prefix_hash TEXT NOT NULL, rowid_sum INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
  CREATE TABLE source_rows (
    position INTEGER PRIMARY KEY, stream TEXT NOT NULL, seq INTEGER NOT NULL,
    payload TEXT CHECK(payload IS NULL OR json_valid(payload)), short_task TEXT, transfer INTEGER NOT NULL,
    UNIQUE(stream, seq)
  );
  CREATE INDEX source_task ON source_rows(short_task, position);
  CREATE INDEX source_transfer ON source_rows(transfer, position);
  CREATE TABLE mail_index (key TEXT PRIMARY KEY, position INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE seen_mail (key TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TABLE completions (key TEXT PRIMARY KEY, position INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE last_orders (key TEXT PRIMARY KEY, value INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE done_seen (domain TEXT NOT NULL, key TEXT NOT NULL, role TEXT NOT NULL, short_task TEXT,
    full_key TEXT NOT NULL,
    PRIMARY KEY(domain, key)) WITHOUT ROWID;
  CREATE INDEX done_seen_transfer ON done_seen(domain, role, short_task);
  CREATE TABLE views (domain TEXT NOT NULL, position INTEGER NOT NULL, routine INTEGER NOT NULL,
    PRIMARY KEY(domain, position)) WITHOUT ROWID;
  CREATE INDEX view_visible ON views(domain, routine, position);
  CREATE TABLE filters (position INTEGER PRIMARY KEY, incident INTEGER NOT NULL,
    routine INTEGER NOT NULL, date TEXT);
  CREATE INDEX filter_date ON filters(date, position);
  CREATE INDEX filter_incident ON filters(incident, position);
  CREATE TABLE roles (role TEXT NOT NULL, position INTEGER NOT NULL, PRIMARY KEY(role, position)) WITHOUT ROWID;
  CREATE TABLE card_refs (card TEXT NOT NULL, position INTEGER NOT NULL, PRIMARY KEY(card, position)) WITHOUT ROWID;
  CREATE TABLE short_refs (card TEXT NOT NULL, position INTEGER NOT NULL, PRIMARY KEY(card, position)) WITHOUT ROWID;
  CREATE TABLE transfers (key TEXT PRIMARY KEY, source TEXT NOT NULL, target TEXT NOT NULL) WITHOUT ROWID;
  CREATE TABLE prefix_checkpoints (stream TEXT NOT NULL, seq INTEGER NOT NULL, hash TEXT NOT NULL,
    prefix_hash TEXT NOT NULL, rowid_sum INTEGER NOT NULL, PRIMARY KEY(stream, seq)) WITHOUT ROWID;
  PRAGMA application_id=${APP_ID};
  PRAGMA user_version=${LEDGER_VIEW_VERSION};
`;

export const metaGet = (db, key) => db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value;
export const metaSet = (db, key, value) => db.prepare(
  'INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
).run(key, String(value));

// 조회 캐시 쓰기 잠금을 기다리는 기본 한도(ms). 감시기와 대부분의 창구가 쓴다.
// 역할·잠재움 창구와 대시보드 예열 청크만 0으로 부른다.
export const CACHE_BUSY_MS = 15000;

export function openLedgerView(home, {afterFirstRead, busyMs = CACHE_BUSY_MS} = {}) {
  assertTestHome(home);
  if (!Number.isInteger(busyMs) || busyMs < 0 || busyMs > 0x7fffffff) {
    throw new RangeError('조회 캐시 잠금 대기 시간은 0 이상의 정수(ms)여야 합니다');
  }
  const file = ledgerViewPath(home), dir = path.dirname(file);
  fs.mkdirSync(dir, {recursive:true, mode:0o700});
  let fileStat;
  try {fileStat = fs.lstatSync(file);} catch (error) {if (error.code !== 'ENOENT') throw error;}
  if (fs.lstatSync(dir).isSymbolicLink() || fileStat?.isSymbolicLink()) {
    throw new Error('조회 캐시 링크는 지원하지 않습니다');
  }
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA busy_timeout=${busyMs}; PRAGMA synchronous=FULL;`);
    // 잠금 전 검사는 WAL 전환 전에 명백히 남의 파일을 거르는 용도이며, 판정의 원본은 잠금 안 검사다.
    // 표 개수와 표식을 한 문장(한 스냅샷)으로 읽어 두 읽기 사이에 다른 열기가 끼는 경합을 없앤다.
    // 알려진 한계: 이 검사와 enableWal 사이에는 잠금 없는 틈이 있다. SQLite는 트랜잭션 안에서 WAL로 바꿀 수 없지만,
    // 이 틈은 locking_mode=EXCLUSIVE + BEGIN EXCLUSIVE로 확인하고 COMMIT(잠금 유지)한 뒤 WAL 전환, close/reopen하면 없앨 수 있다.
    // 동시 첫 열기에서 다른 열기의 읽기까지 막는 비용 때문에 하지 않았다(확인 검수 exec-d17a1db7이 반례를 재현).
    // 그 틈에 남의 표가 생기면 아래 잠금 안 판정이 거절·롤백해 ID·표·값은 지키지만 그 남의 파일의 저널 모드는 WAL로 남을 수 있다.
    // 처음부터 남의 파일은 이 검사에서 WAL 전에 거절되어 저널 모드도 그대로다.
    const first = db.prepare('SELECT (SELECT count(*) FROM sqlite_master) AS n, ' +
      '(SELECT application_id FROM pragma_application_id) AS id').get();
    afterFirstRead?.();
    if ((first.id !== 0 && first.id !== APP_ID) || (first.id === 0 && first.n !== 0)) {
      throw new Error('다른 종류의 조회 캐시입니다');
    }
    // enableWal은 busy_timeout과 별개로 15초까지 다시 시도한다. 짧게 부른 쪽은 WAL이 아닐 때 한 번만 해 본다.
    if (busyMs >= CACHE_BUSY_MS) enableWal(db);
    else if (db.prepare('PRAGMA journal_mode').get().journal_mode !== 'wal') db.exec('PRAGMA journal_mode=WAL');
    db.exec('BEGIN IMMEDIATE');
    // 잠금 안에서 다시 읽은 값이 원본이다. 첫 검사 뒤 다른 열기·다른 작성자가 끼었을 수 있다.
    const mark = db.prepare('PRAGMA application_id').get().application_id;
    if (mark === 0) {
      if (db.prepare('SELECT count(*) AS n FROM sqlite_master').get().n !== 0) {
        throw new Error('다른 종류의 조회 캐시입니다');
      }
      db.exec(schema);
    } else if (mark !== APP_ID) throw new Error('다른 종류의 조회 캐시입니다');
    if (db.prepare('PRAGMA application_id').get().application_id !== APP_ID ||
      db.prepare('PRAGMA user_version').get().user_version !== LEDGER_VIEW_VERSION) throw new Error('조회 캐시 버전 확인 필요');
    const stat = fs.statSync(file), identity = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
    if (checked.get(file) !== identity) {
      if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('조회 캐시 손상');
      checked.delete(file);checked.set(file, identity);
      while (checked.size > 8) checked.delete(checked.keys().next().value);
    }
    fs.chmodSync(file, 0o600);
    return db;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    db.close();throw error;
  }
}

export function resetLedgerView(db, identity) {
  // 원본 events와 무관한 재생용 표만 초기화한다. 세대·상태·cursor는 같은 commit에 속한다.
  for (const table of ['meta', 'cursors', 'source_rows', 'mail_index', 'seen_mail',
    'completions', 'last_orders', 'done_seen', 'views', 'filters', 'roles', 'card_refs',
    'short_refs', 'transfers', 'prefix_checkpoints']) db.exec(`DELETE FROM ${table}`);
  metaSet(db, 'identity', identity);
  metaSet(db, 'generation', randomUUID());
  metaSet(db, 'expected', 1);
  metaSet(db, 'position', 0);
}

export function storedValidatorState(db) {
  // 한 묶음의 객체만 공유한다. 완료 검증의 === 의미도 원본 위치별 동일 객체로 보존한다.
  const objects = new Map(), positions = new WeakMap(), objectKeys = new WeakMap();
  const statements = new Map();
  const prepare = sql => {
    if (!statements.has(sql)) statements.set(sql, db.prepare(sql));
    return statements.get(sql);
  };
  let unknownKey = 0;
  const remember = (position, value) => {
    objects.set(position, value);
    if (value && typeof value === 'object') {
      positions.set(value, position);
      if (value.mailId && typeof value.mailId === 'object') objectKeys.set(value.mailId, `mail:${position}`);
      if (value.handoverId && typeof value.handoverId === 'object') {
        objectKeys.set(value.handoverId, `transfer:${position}`);
      }
    }
    return value;
  };
  const load = position => {
    if (objects.has(position)) return objects.get(position);
    const row = prepare('SELECT payload FROM source_rows WHERE position=?').get(position);
    if (!row || row.payload === null) throw new Error('조회 캐시 사건 연결 손상');
    return remember(position, JSON.parse(row.payload));
  };
  const key = value => {
    if (value && typeof value === 'object') {
      if (!objectKeys.has(value)) objectKeys.set(value, `unknown:${++unknownKey}`);
      return `object:${objectKeys.get(value)}`;
    }
    return `${typeof value}:${JSON.stringify(value)}`;
  };
  const referenceMap = table => ({
    get(value) {
      const row = prepare(`SELECT position FROM ${table} WHERE key=?`).get(key(value));
      return row ? load(row.position) : undefined;
    },
    has: value => Boolean(prepare(`SELECT 1 FROM ${table} WHERE key=?`).get(key(value))),
    set(value, entry) {
      const position = positions.get(entry);
      if (!position) throw new Error('조회 캐시 사건 위치 없음');
      prepare(`INSERT INTO ${table} VALUES(?,?) ON CONFLICT(key)
        DO UPDATE SET position=excluded.position`).run(key(value), position);
    },
  });
  return {
    expected:Number(metaGet(db, 'expected')),
    remember, load, key, prepare,
    clearObjects: () => objects.clear(),
    mailIds:{
      has: value => Boolean(prepare('SELECT 1 FROM seen_mail WHERE key=?').get(key(value))),
      add: value => prepare('INSERT OR IGNORE INTO seen_mail VALUES(?)').run(key(value)),
    },
    mails:referenceMap('mail_index'), completions:referenceMap('completions'),
    lastByStream:{
      get: stream => prepare('SELECT value FROM last_orders WHERE key=?').get(stream)?.value,
      set: (stream, value) => prepare(`INSERT INTO last_orders VALUES(?,?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(stream, value),
    },
    lookup:{
      add() {}, // source_rows가 먼저 같은 트랜잭션 안에 들어 있다.
      before(done) {
        const at = positions.get(done), task = completionTaskShortId(done);
        return prepare(`SELECT position FROM source_rows WHERE short_task=? AND position<?
          UNION ALL SELECT position FROM source_rows WHERE transfer=1 AND position<?
          ORDER BY position`).all(task, at, at).map(row => load(row.position));
      },
    },
  };
}

export function storeSourceRow(db, state, position, source) {
  const {stream, seq, value} = source;
  const transfer = isMailTransfer(value) && Array.isArray(value.taskIds);
  const task = transfer ? null : completionTaskShortId(value);
  // 과거 연결 검증이 쓰는 우편·실행·인계만 복사한다. 화면 원문은 원본의 (stream,seq)에서 읽는다.
  const payload = value?.kind === 'send' || transfer || task !== null ? JSON.stringify(value) : null;
  state.prepare('INSERT INTO source_rows VALUES(?,?,?,?,?,?)').run(position, stream, seq,
    payload, task, Number(transfer));
  state.remember(position, value);
}
