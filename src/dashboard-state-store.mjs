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

// 판 2(2026-12-21 2라운드): 손상 구분(SKIP)·종류별 범위 표·주소 색인·O(1) 표식. 판 1 표는 비우고 다시 만든다.
export const DASH_STATE_VERSION = 2;
const LEGACY = 'ledger.jsonl';
const BATCH = 500;
export const HOLD_ROWS = 20000;
// 종류 묶음 번호. dash_rows는 (묶음, 위치)를 기본키로 둬 묶음별로 범위 조회한다(dash_rows 전체를 훑지 않는다).
export const ROW = Object.freeze({
  lifecycle: 1, // start·stop·잠든 역할 질문 알림(잠재움 목록 scanSleeping)
  transferred: 2, // 확정 인계(handover phase=transferred, 업무 책임 감독). 수백 건 규모의 작은 묶음
  work: 4, // 운영 흐름 목록의 후속 판정 재료: 실행 주소가 있는 send·done, handover, watch-ai-call
  mailbox: 8, // 우편함 영역 사건. 행은 두지 않고 표식(마지막 위치·개수)만 센다(잠든 역할 우편 수 재계산 판단)
  mailTransfer: 16, // 우편 이전(isMailTransfer). 운영 흐름 상세가 전부 본다
  watchCall: 32, // watch-ai-call. 운영 흐름 상세가 전부 본다
});
const COUNT_ONLY = ROW.mailbox;
const OPERATION_KINDS = new Set([
  'send', 'done', 'handover', 'watch-ai-call', 'mail-read', 'mail-cancel', 'mail-resolve',
]);
// 운영 흐름 상세가 업무 하나로 좁혀 읽을 때 쓰는 주소 칸(linkedRecords의 조건이 보는 칸 전부).
const ADDRESS_FIELDS = ['workKey', 'executionKey', 'taskId', 'mailId', 'digest', 'replyTo', 'handoverId'];
const projector = domainProjector(null), mailboxProjector = domainProjector('mailbox');
// 전체 읽기에서 빠지는 행(dispatch). null·빈 객체·broken 같은 손상과 구별한다(2라운드 197cb611-1).
const SKIP = Symbol('skip');
const schema = `
  CREATE TABLE dash_state_meta (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
  CREATE TABLE dash_last (name TEXT PRIMARY KEY, position INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE dash_session_start (session TEXT PRIMARY KEY, position INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE dash_role_profile (role TEXT PRIMARY KEY, position INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE dash_rows (bit INTEGER NOT NULL, position INTEGER NOT NULL, legacy_seq INTEGER,
    PRIMARY KEY(bit, position)) WITHOUT ROWID;
  CREATE TABLE dash_addr (addr TEXT NOT NULL, position INTEGER NOT NULL, PRIMARY KEY(addr, position)) WITHOUT ROWID;
  CREATE TABLE dash_legacy (position INTEGER PRIMARY KEY, legacy_seq INTEGER NOT NULL);
`;
const TABLES = ['dash_last', 'dash_session_start', 'dash_role_profile', 'dash_rows', 'dash_addr', 'dash_legacy'];
// super-role.mjs roleOf와 같은 규칙(역할이 없으면 세션 이름에서 kadan- 접두를 뗀다).
const roleOf = e => e.role ?? String(e.session ?? '').replace(/^kadan-/, '');

function readMeta(db) {
  const saved = db.prepare('SELECT value FROM dash_state_meta WHERE id=1').get();
  try { return saved ? JSON.parse(saved.value) : null; } catch { return null; }
}
const writeMeta = (db, meta) => db.prepare(`INSERT INTO dash_state_meta VALUES(1,?)
  ON CONFLICT(id) DO UPDATE SET value=excluded.value`).run(JSON.stringify(meta));

// 원문 행을 원장 전체 읽기(readLedger)와 같은 모양으로 만든다. 전체 읽기에서 빠지는 행(dispatch)은 SKIP.
function project(row, value) {
  const out = row.stream === LEGACY ? projector.legacy([value]) : projector.rows([value]);
  return out.length ? out[0] : SKIP;
}

// 문장은 적용 한 번(applyDashState)에 한 번만 준비한다.
function statements(db) {
  const upsert = table => db.prepare(`INSERT INTO ${table} VALUES(?,?)
    ON CONFLICT DO UPDATE SET position=excluded.position`);
  return {
    session: upsert('dash_session_start'), profile: upsert('dash_role_profile'), last: upsert('dash_last'),
    row: db.prepare('INSERT OR IGNORE INTO dash_rows VALUES(?,?,?)'),
    addr: db.prepare('INSERT OR IGNORE INTO dash_addr VALUES(?,?)'),
    legacy: db.prepare('INSERT OR IGNORE INTO dash_legacy VALUES(?,?)'),
  };
}

function count(meta, bit, position) {
  const [, n = 0] = meta.bits[bit] ?? [];
  meta.bits[bit] = [position, n + 1];
}

function applyRow(sql, meta, row, value) {
  const legacy = row.stream === LEGACY;
  if (legacy) meta.legacyCount++;
  const entry = project(row, value);
  if (entry === SKIP) return; // 전체 읽기·운영 흐름 둘 다 빼는 dispatch
  // 손상: 도메인 조회 기준(legacyCorrupt — 행 없음·종류가 문자열 아님·broken). 운영 흐름은 빈 종류도 거절한다.
  if (legacyCorrupt([entry])) { meta.corrupt = true;meta.rolesRev++;return; }
  if (!entry.kind) meta.kindless = true;
  const kind = entry.kind;
  if (kind === 'start') {
    let touched = false;
    if (typeof entry.session === 'string' && entry.session) {
      sql.session.run(entry.session, row.position);
      touched = true;
    }
    if (typeof entry.roleProfile === 'string' && entry.roleProfile) {
      sql.profile.run(roleOf(entry), row.position);touched = true;
    }
    if (touched) meta.rolesRev++;
  } else if (kind === 'hierarchy-loaded' && typeof entry.path === 'string' && entry.path) {
    sql.last.run('hierarchy', row.position);meta.rolesRev++;
  } else if (kind === 'autopilot') {
    sql.last.run('autopilot', row.position);
  }
  const bits = [];
  if (kind === 'start' || kind === 'stop' || kind === SLEEPING_NOTICE_KIND) bits.push(ROW.lifecycle);
  if (kind === 'handover' && entry.phase === 'transferred') bits.push(ROW.transferred);
  if ((kind === 'send' || kind === 'done') && (entry.executionKey || entry.taskId) || kind === 'handover' ||
    kind === 'watch-ai-call') bits.push(ROW.work);
  const transfer = isMailTransfer(entry);
  if (transfer) bits.push(ROW.mailTransfer);
  if (kind === 'watch-ai-call') bits.push(ROW.watchCall);
  const mailbox = legacy ? mailboxProjector.legacy([value]) : mailboxProjector.rows([value]);
  if (mailbox.length) count(meta, ROW.mailbox, row.position);
  for (const bit of bits) {
    sql.row.run(bit, row.position, legacy ? meta.legacyCount : null);
    count(meta, bit, row.position);
  }
  if (OPERATION_KINDS.has(kind) || transfer) {
    if (legacy) sql.legacy.run(row.position, meta.legacyCount);
    const values = new Set([...ADDRESS_FIELDS.map(field => entry[field]),
      ...(Array.isArray(entry.taskIds) ? entry.taskIds : [])]);
    for (const addr of values) if (typeof addr === 'string' && addr) sql.addr.run(addr, row.position);
  }
}

// 저장 위치 뒤의 원문 행을 최대 limit개 적용한다. {done}은 캐시 끝(info.position)까지 따라잡았는지다.
export function applyDashState(db, info, source, limit = HOLD_ROWS) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='dash_state_meta'").get()) db.exec(schema);
  else if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='dash_addr'").get()) {
    // 판 1 파일: 표 모양이 다르다. 상태표만 지우고 판 2로 다시 만든다(조회 캐시의 다른 표는 그대로).
    for (const table of ['dash_state_meta', 'dash_last', 'dash_session_start', 'dash_role_profile', 'dash_rows']) {
      db.exec(`DROP TABLE IF EXISTS ${table}`);
    }
    db.exec(schema);
  }
  let meta = readMeta(db);
  const valid = meta && meta.version === DASH_STATE_VERSION && meta.generation === info.generation &&
    typeof meta.build === 'string' && typeof meta.corrupt === 'boolean' && typeof meta.kindless === 'boolean' &&
    Number.isSafeInteger(meta.rolesRev) && meta.bits && typeof meta.bits === 'object' &&
    Number.isSafeInteger(meta.legacyCount) && meta.legacyCount >= 0 &&
    Number.isSafeInteger(meta.position) && meta.position >= 0 && meta.position <= info.position;
  if (!valid) {
    for (const table of TABLES) db.exec(`DELETE FROM ${table}`);
    meta = {version: DASH_STATE_VERSION, generation: info.generation, build: randomUUID(), position: 0,
      corrupt: false, kindless: false, rolesRev: 0, bits: {}, legacyCount: 0};
  }
  const rowsOf = db.prepare(`SELECT position,stream,seq FROM source_rows
    WHERE position>? AND position<=? ORDER BY position LIMIT ?`);
  const sql = statements(db);
  let applied = 0;
  while (applied < limit) {
    const rows = rowsOf.all(meta.position, info.position, Math.min(BATCH, limit - applied));
    if (!rows.length) break;
    const values = sourceViewValues(source, rows);
    for (const [index, row] of rows.entries()) {
      applyRow(sql, meta, row, values[index]);
      meta.position = row.position;
    }
    applied += rows.length;
  }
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

// 주소 붙이기: 위치 목록({position,stream,seq,legacy_seq})의 원문을 source에서 읽어 operations-flow.mjs eventReader와 같은
// 주소(seq·ledgerRef)를 붙인다. source는 캐시 잠금 안의 원본이거나, 잠금 밖에서 같은 원본 상태임을 확인한 snapshot이다.
export function addressRows(source, refs, legacyCount) {
  const values = sourceViewValues(source, refs);
  return refs.map((ref, index) => {
    const value = values[index];
    if (ref.legacy_seq != null) return {...value, seq: ref.legacy_seq, ledgerRef: `ledger:legacy:${ref.legacy_seq}`};
    return {...value, seq: legacyCount + value._ledgerOrder, ledgerRef: `ledger:new:${value._ledgerOrder}`};
  });
}

// 대시보드가 쓰는 작은 사실들. 원장 배열을 만들지 않는다. 손상 줄이 하나라도 있으면 corrupt가 참이다.
export function dashView(db, source, meta) {
  const load = loader(db, source);
  const lastOf = name => {
    const row = db.prepare('SELECT position FROM dash_last WHERE name=?').get(name);
    return row ? load([row.position])[0] : null;
  };
  const keyed = table => {
    const rows = db.prepare(`SELECT * FROM ${table} ORDER BY position`).all();
    const entries = load(rows.map(row => row.position));
    return rows.map((row, index) => [row, entries[index]]);
  };
  // 위치 목록 → 원문 주소(stream·seq)와 옛 순번. SQL 한 번(json_each 조인)으로 모은다(행마다 조회하지 않음).
  const refsOf = positions => db.prepare(`SELECT s.position,s.stream,s.seq,l.legacy_seq FROM json_each(?) w
    JOIN source_rows s ON s.position=w.value LEFT JOIN dash_legacy l ON l.position=s.position ORDER BY s.position`)
    .all(JSON.stringify(positions));
  const addressed = positions => addressRows(source, refsOf(positions), meta.legacyCount);
  const positionsOf = bit => db.prepare('SELECT position FROM dash_rows WHERE bit=? ORDER BY position').all(bit)
    .map(row => row.position);
  return {
    corrupt: meta.corrupt,
    // 운영 흐름의 옛 거절 기준(broken·종류 없음): 손상 또는 빈 종류
    operationsCorrupt: meta.corrupt || meta.kindless,
    position: meta.position,
    // 세션 start·관계표 등록·손상이 바뀔 때만 바뀐다(감시 주기·우편 줄에는 그대로). 역할 창구가 다시 읽을지 가른다.
    rolesRev: `${meta.build}:${meta.rolesRev}`,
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
    // 그 종류 묶음의 표식(O(1), 메타에 든 마지막 위치·개수). 다시 만들기(build)가 같고 둘이 같으면 묶음이 그대로다.
    stamp: bit => `${meta.build}:${(meta.bits[bit] ?? [0, 0]).join(':')}`,
    // 그 종류의 사건만 원장 순서대로(전체 읽기와 같은 모양). 묶음 범위만 읽는다.
    rows: bit => {
      if (bit === COUNT_ONLY) throw new Error('개수만 세는 묶음');
      return load(positionsOf(bit));
    },
    legacyCount: meta.legacyCount,
    // 운영 흐름 목록: 후속 판정 재료(ROW.work)의 원문 주소만 SQL 한 번으로 모은다(일반 우편은 고르지 않는다).
    // 본문은 부르는 쪽이 addressRows로 읽는다(잠금 밖에서 같은 원본 상태를 확인하고 읽을 수 있게).
    workRefs: () => db.prepare(`SELECT d.position,s.stream,s.seq,d.legacy_seq FROM dash_rows d
      JOIN source_rows s ON s.position=d.position WHERE d.bit=? ORDER BY d.position`).all(ROW.work),
    workRows: () => addressed(positionsOf(ROW.work)),
    // 운영 흐름 상세·원문: 업무 하나의 주소(업무 키·실행 주소·카드 ID·우편 참조)에서 출발해, 읽은 사건의 우편 ID·
    // 원문 해시·인계 ID로 닿는 사건을 더 읽는다. 우편 이전·감시 호출은 상세가 전부 보므로 함께 넣는다.
    // linkedRecords의 조건은 모두 이 주소 칸 가운데 하나가 같을 때만 참이라, 이 묶음으로 거른 결과가 전체로 거른 결과와 같다.
    linkedRows: seeds => {
      const byAddr = db.prepare('SELECT position FROM dash_addr WHERE addr=?');
      const found = new Set([...positionsOf(ROW.mailTransfer), ...positionsOf(ROW.watchCall)]);
      const seen = new Set();
      let queue = [...new Set(seeds.filter(addr => typeof addr === 'string' && addr))];
      while (queue.length) {
        const fresh = [];
        for (const addr of queue) {
          seen.add(addr);
          for (const {position} of byAddr.all(addr)) {
            if (!found.has(position)) { found.add(position);fresh.push(position); }
          }
        }
        queue = [];
        for (const value of load(fresh, {raw: true})) {
          for (const addr of [value.mailId, value.digest, value.handoverId]) {
            if (typeof addr === 'string' && addr && !seen.has(addr)) { seen.add(addr);queue.push(addr); }
          }
        }
      }
      return addressed([...found].sort((a, b) => a - b));
    },
  };
}

// 상태표를 따라잡은 뒤 read(view)를 부른다. 저장소가 없는 홈이면 null을 돌려 부르는 쪽이 옛 경로를 쓰게 한다.
// 처음 만들 때는 holdRows마다 커밋하고 다시 잠근다(감시기 쓰기 잠금 대기를 짧게 유지).
// read(view, {db, info, source})는 같은 캐시 잠금·같은 원본 시점에서 불린다. 그 안에서 storageSnapshot·mailboxView를 부르면
// 같은 원본 시점을 다시 쓴다(한 시점 읽기). 원본 snapshot 안에서 이 함수를 부르지 않는다(바깥의 낡은 원본으로 캐시를 판정한다).
export function withDashState(home, read, {holdRows = HOLD_ROWS} = {}) {
  for (;;) {
    const out = withLedgerView(home, (db, info, source) => {
      if (!db) return {value: null, done: true};
      const {done, meta} = applyDashState(db, info, source, holdRows);
      return done ? {done, value: read(dashView(db, source, meta), {db, info, source})} : {done};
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
