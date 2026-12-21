// Why: 대시보드 판독기가 "세션별 마지막 start·마지막 관계표 경로·확정 인계 몇 건" 같은 작은 사실을 얻으려고
// 원장 전체(21만 건, 힙 +361MB)를 프로세스에 올리지 않게 한다. 조회 캐시(ledger-view-v2.sqlite) 안에
// 대시보드 전용 상태표(dash_*)를 두고, 새로 붙은 원문 행 꼬리만 이어 적용한다. 원장 기록은 그대로다.
//
// 상태표는 "어느 사건이 어느 판독기에 필요한가"를 위치(position)로만 적는다. 판독기는 그 위치의 사건만 원문에서 다시
// 읽어 기존 계산 함수(scanSleeping·effectiveWorkOwner·superProfiles 등)에 그대로 넘긴다. 계산은 옛 경로와 같은 함수다.
//
// 혼합 버전 안전: 조회 캐시의 applySource·meta·signature·LEDGER_VIEW_VERSION은 건드리지 않는다.
// 상태표는 자기 판(version)·세대(generation)·적용 위치(position)를 dash_state_meta에 따로 둔다. 이 표를 모르는
// 옛 감시기·옛 대시보드가 조회 캐시를 앞으로 진행시켜도 다음 조회 때 source_rows의 position > 저장 위치만 따라잡는다.
// 세대가 바뀌거나 저장 위치가 캐시 위치보다 앞이면(되감김) dash_* 표만 비우고 처음부터 다시 적용한다.
//
// 잠금: withLedgerView는 조회 캐시 쓰기 잠금(BEGIN IMMEDIATE)을 쥔 채 read를 부른다. 처음 만들 때 21만 행을
// 한 잠금 안에서 적용하면 감시기가 busy_timeout(15초)을 넘겨 기다릴 수 있으므로, 한 번 잠금에 holdRows까지만
// 적용하고 커밋한 뒤 다시 잠근다.
// 데이터가 10배면? 처음 만들기는 행 수에 비례(210만 행을 holdRows씩 나눠 커밋), 평소 조회는 새 꼬리 행 수에만 비례한다.
// 보관하는 것은 위치 숫자뿐이고(세션·역할 수 + 해당 종류 사건 수), 프로세스 힙에 원장 배열을 두지 않는다.
import {randomUUID} from 'node:crypto';
import {withLedgerView, sourceViewValues} from './ledger-view.mjs';
import {domainProjector, legacyCorrupt} from './ledger-domains.mjs';
import {isMailTransfer} from './mail-routing.mjs';
import {SLEEPING_NOTICE_KIND} from './sleeping-questions.mjs';
import {readLedger} from './ledger.mjs';
import {storageMode} from './storage.mjs';

export const DASH_STATE_VERSION = 1;
const LEGACY = 'ledger.jsonl';
const BATCH = 500;
export const HOLD_ROWS = 20000;
// dash_rows.mask 비트: 어느 판독기가 그 사건을 쓰는가.
export const ROW = Object.freeze({
  lifecycle: 1, // start·stop·잠든 역할 질문 알림(잠재움 목록 scanSleeping)
  transferred: 2, // 확정 인계(handover phase=transferred, 업무 책임 감독)
  operations: 4, // 운영 흐름 후속 판정이 고르는 사건(send·done·handover·watch-ai-call·우편 읽음/취소/해결·우편 이전)
  mailbox: 8, // 우편함 영역(readMailboxLedger)에 드는 사건. 잠든 역할의 우편 수를 다시 셀지 가르는 표식으로만 쓴다
});
const OPERATION_KINDS = new Set(['send', 'done', 'handover', 'watch-ai-call', 'mail-read', 'mail-cancel', 'mail-resolve']);
const projector = domainProjector(null), mailboxProjector = domainProjector('mailbox');
const schema = `
  CREATE TABLE dash_state_meta (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
  CREATE TABLE dash_last (name TEXT PRIMARY KEY, position INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE dash_session_start (session TEXT PRIMARY KEY, position INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE dash_role_profile (role TEXT PRIMARY KEY, position INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE dash_rows (position INTEGER PRIMARY KEY, mask INTEGER NOT NULL, legacy_seq INTEGER);
`;
const TABLES = ['dash_last', 'dash_session_start', 'dash_role_profile', 'dash_rows'];
// super-role.mjs roleOf와 같은 규칙(역할이 없으면 세션 이름에서 kadan- 접두를 뗀다).
const roleOf = e => e.role ?? String(e.session ?? '').replace(/^kadan-/, '');

function readMeta(db) {
  const saved = db.prepare('SELECT value FROM dash_state_meta WHERE id=1').get();
  try { return saved ? JSON.parse(saved.value) : null; } catch { return null; }
}
const writeMeta = (db, meta) => db.prepare(`INSERT INTO dash_state_meta VALUES(1,?)
  ON CONFLICT(id) DO UPDATE SET value=excluded.value`).run(JSON.stringify(meta));

// 원문 행을 원장 전체 읽기(readLedger)와 같은 모양으로 만든다. dispatch처럼 전체 읽기에서 빠지는 행은 null.
function project(row, value) {
  const out = row.stream === LEGACY ? projector.legacy([value]) : projector.rows([value]);
  return out.length ? out[0] : null;
}

function applyRow(db, meta, row, value) {
  const legacy = row.stream === LEGACY;
  if (legacy) meta.legacyCount++;
  const entry = project(row, value);
  if (entry === null) return; // 전체 읽기·운영 흐름 둘 다 빼는 dispatch
  if (entry == null || legacyCorrupt([entry])) { meta.corrupt = true; return; }
  const upsert = table => db.prepare(`INSERT INTO ${table} VALUES(?,?)
    ON CONFLICT DO UPDATE SET position=excluded.position`);
  const kind = entry.kind;
  if (kind === 'start') {
    if (typeof entry.session === 'string' && entry.session) upsert('dash_session_start').run(entry.session, row.position);
    if (typeof entry.roleProfile === 'string' && entry.roleProfile) upsert('dash_role_profile').run(roleOf(entry), row.position);
  } else if (kind === 'hierarchy-loaded' && typeof entry.path === 'string' && entry.path) {
    upsert('dash_last').run('hierarchy', row.position);
  } else if (kind === 'autopilot') {
    upsert('dash_last').run('autopilot', row.position);
  }
  let mask = 0;
  if (kind === 'start' || kind === 'stop' || kind === SLEEPING_NOTICE_KIND) mask |= ROW.lifecycle;
  if (kind === 'handover' && entry.phase === 'transferred') mask |= ROW.transferred;
  if (OPERATION_KINDS.has(kind) || isMailTransfer(entry)) mask |= ROW.operations;
  if ((legacy ? mailboxProjector.legacy([value]) : mailboxProjector.rows([value])).length) mask |= ROW.mailbox;
  if (mask) db.prepare('INSERT INTO dash_rows VALUES(?,?,?)').run(row.position, mask, legacy ? meta.legacyCount : null);
}

// 저장 위치 뒤의 원문 행을 최대 limit개 적용한다. {done}은 캐시 끝(info.position)까지 따라잡았는지다.
export function applyDashState(db, info, source, limit = HOLD_ROWS) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='dash_state_meta'").get()) db.exec(schema);
  let meta = readMeta(db);
  const valid = meta && meta.version === DASH_STATE_VERSION && meta.generation === info.generation &&
    typeof meta.revision === 'string' && typeof meta.build === 'string' && typeof meta.corrupt === 'boolean' &&
    Number.isSafeInteger(meta.legacyCount) && meta.legacyCount >= 0 &&
    Number.isSafeInteger(meta.position) && meta.position >= 0 && meta.position <= info.position;
  if (!valid) {
    for (const table of TABLES) db.exec(`DELETE FROM ${table}`);
    meta = {version: DASH_STATE_VERSION, generation: info.generation, revision: randomUUID(), build: randomUUID(),
      position: 0, corrupt: false, legacyCount: 0};
  }
  const rowsOf = db.prepare(`SELECT position,stream,seq FROM source_rows
    WHERE position>? AND position<=? ORDER BY position LIMIT ?`);
  let applied = 0;
  while (applied < limit) {
    const rows = rowsOf.all(meta.position, info.position, Math.min(BATCH, limit - applied));
    if (!rows.length) break;
    const values = sourceViewValues(source, rows);
    for (const [index, row] of rows.entries()) {
      applyRow(db, meta, row, values[index]);
      meta.position = row.position;
    }
    applied += rows.length;
  }
  if (applied) meta.revision = randomUUID();
  if (applied || !valid) writeMeta(db, meta);
  return {done: meta.position >= info.position, meta, applied};
}

// 위치들의 사건을 원문에서 다시 읽는다. raw면 저장 순번(_ledgerOrder)을 남긴 원문, 아니면 전체 읽기와 같은 모양.
function loader(db, source) {
  const at = db.prepare('SELECT stream,seq FROM source_rows WHERE position=?');
  return (positions, {raw = false} = {}) => {
    const rows = positions.map(position => ({...at.get(position), position}));
    const values = sourceViewValues(source, rows);
    return rows.map((row, index) => (raw ? values[index] : project(row, values[index])));
  };
}

// 대시보드가 쓰는 작은 사실들. 원장 배열을 만들지 않는다. 손상 줄이 하나라도 있으면 corrupt가 참이다.
export function dashView(db, source, meta) {
  const load = loader(db, source);
  const positionsOf = (sql, ...args) => db.prepare(sql).all(...args);
  const lastOf = name => {
    const row = db.prepare('SELECT position FROM dash_last WHERE name=?').get(name);
    return row ? load([row.position])[0] : null;
  };
  const keyed = table => {
    const rows = positionsOf(`SELECT * FROM ${table} ORDER BY position`);
    const entries = load(rows.map(row => row.position));
    return rows.map((row, index) => [row, entries[index]]);
  };
  return {
    corrupt: meta.corrupt,
    revision: meta.revision,
    position: meta.position,
    lastHierarchyPath: () => lastOf('hierarchy')?.path ?? null,
    lastAutopilot: () => lastOf('autopilot'),
    sessionStart: session => {
      const row = db.prepare('SELECT position FROM dash_session_start WHERE session=?').get(session);
      return row ? load([row.position])[0] : null;
    },
    // 세션 → 마지막 start. 세션 수만큼 읽는다.
    sessionStarts: () => new Map(keyed('dash_session_start').map(([row, entry]) => [row.session, entry])),
    // super-role.mjs superProfiles와 같은 값: 역할 → 프로필을 기록한 가장 최근 start의 roleProfile.
    roleProfiles: () => new Map(keyed('dash_role_profile').map(([row, entry]) => [row.role, entry.roleProfile])),
    // 그 종류 사건 묶음의 표식: 다시 만들기(build)·마지막 위치·개수가 같으면 묶음이 그대로다(원장은 덧붙기만 한다).
    stamp: bit => {
      const row = db.prepare('SELECT max(position) AS last,count(*) AS n FROM dash_rows WHERE mask&?<>0').get(bit);
      return `${meta.build}:${row.last ?? 0}:${row.n}`;
    },
    // 그 판독기가 쓰는 종류의 사건만 원장 순서대로(전체 읽기와 같은 모양).
    rows: bit => load(positionsOf('SELECT position FROM dash_rows WHERE mask&?<>0 ORDER BY position', bit)
      .map(row => row.position)),
    // 운영 흐름용: operations-flow.mjs eventReader와 같은 주소(seq·ledgerRef)를 붙인 원문 사건.
    operationRows: () => {
      const rows = positionsOf('SELECT position,legacy_seq FROM dash_rows WHERE mask&?<>0 ORDER BY position',
        ROW.operations);
      const values = load(rows.map(row => row.position), {raw: true});
      return rows.map((row, index) => {
        const value = values[index];
        if (row.legacy_seq != null) return {...value, seq: row.legacy_seq, ledgerRef: `ledger:legacy:${row.legacy_seq}`};
        return {...value, seq: meta.legacyCount + value._ledgerOrder, ledgerRef: `ledger:new:${value._ledgerOrder}`};
      });
    },
  };
}

// 상태표를 따라잡은 뒤 read(view)를 부른다. 저장소가 없는 홈이면 null을 돌려 부르는 쪽이 옛 경로를 쓰게 한다.
// 처음 만들 때는 holdRows마다 커밋하고 다시 잠근다(감시기 쓰기 잠금 대기를 짧게 유지).
export function withDashState(home, read, {holdRows = HOLD_ROWS} = {}) {
  for (;;) {
    const out = withLedgerView(home, (db, info, source) => {
      if (!db) return {value: null, done: true};
      const {done, meta} = applyDashState(db, info, source, holdRows);
      return done ? {done, value: read(dashView(db, source, meta))} : {done};
    });
    if (out.done) return out.value;
  }
}

// 작은 사실 하나를 상태표에서 고른다. 저장소가 없는 홈이거나 손상 줄이 있으면 옛 계산(fromEntries)을
// 비상주 전체 읽기(readLedger, 프로세스에 남기지 않음)에 그대로 돌려 같은 값·같은 오류를 낸다.
// 데이터가 10배면? 정상 경로는 새 꼬리 행 수에만 비례. 손상 원장일 때만 전체 읽기 1번(옛 경로와 같은 비용, 상주 없음).
export function dashFact(home, select, fromEntries) {
  if (storageMode(home) !== 'none') {
    const out = withDashState(home, view => (view.corrupt ? {corrupt: true} : {value: select(view)}));
    if (out && !out.corrupt) return out.value;
  }
  return fromEntries(readLedger(home));
}
