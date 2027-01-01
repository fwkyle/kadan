// Why: 대시보드 판독기가 "세션별 마지막 start·마지막 관계표 경로·확정 인계 몇 건" 같은 작은 사실을 얻으려고
// 원장 전체(21만 건, 힙 +361MB)를 프로세스에 올리지 않게 한다. 조회 캐시(ledger-view-v3.sqlite) 안에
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
import {createHash, randomUUID} from 'node:crypto';
import {withLedgerView, sourceViewValues} from './ledger-view.mjs';
import {metaGet} from './ledger-view-store.mjs';
import {domainProjector, legacyCorrupt, ledgerStreams} from './ledger-domains.mjs';
import {isMailTransfer} from './mail-routing.mjs';
import {SLEEPING_NOTICE_KIND} from './sleeping-questions.mjs';
import {readLedger} from './ledger.mjs';
import {storageMode, databaseIdentity} from './storage.mjs';
import {isBusy} from './source-tail.mjs';
import {advanceStart, shownStart, startDigest} from './lifecycle-tail.mjs';
import {samePruneStreak} from './watch-cycle.mjs';

// 판 2(2026-12-21 2라운드): 손상 구분(SKIP)·종류별 범위 표·주소 색인·O(1) 표식. 판 1 표는 비우고 다시 만든다.
// 판 3(2026-12-21 PR 1b-1): 오늘 패널·트리 입력용 작업 사건 묶음(task)·세션별 활동 접기(dash_activity)·경보 id별 마지막
// (dash_alert_last)·마지막 감시 주기. 판이 다르면 dash 표 전체를 비우고 위치 0부터 다시 만든다.
// 판 4(2026-12-22 PR 1b-2): 화면 수집(트리·카드 센터·감시 개요·업무 우편)이 원장 배열 없이 읽는 사실을 더한다 —
// 계보 사건(lineage), 감시 주기·감시 요청 위치(watchCycle·watchRequest), 감시 개요용 마지막 값(dash_last의 w: 이름),
// 이름별 최근 경보 3건(dash_watch_alerts), 우편 연결 칸(dash_send), 문자열 아닌 시각 표시(timeOdd).
// 판 5(2026-12-24): 세션별 세대 상태(dash_session_launch) — 다시 친 start 뒤에도 역할 창구가 띄운 기록의 값을 보인다.
// 판 6(2027-01-01): 관계표 자동 정리의 마지막 기록과 이어진 실패의 처음·끝(dash_last의 w:prune·w:prune-first·w:prune-latest).
// 판 7(2027-01-01): 다른 세대를 끈 늦은 stop(stopOf)은 세대 상태를 바꾸지 않는다(KDN-TODO-853). 표의 열 구조는 판 6과 같다.
export const DASH_STATE_VERSION = 7;
const LEGACY = 'ledger.jsonl';
const BATCH = 500;
export const HOLD_ROWS = 4000;
// 종류 묶음 번호. dash_rows는 (묶음, 위치)를 기본키로 둬 묶음별로 범위 조회한다(dash_rows 전체를 훑지 않는다).
export const ROW = Object.freeze({
  lifecycle: 1, // start·stop·잠든 역할 질문 알림(잠재움 목록 scanSleeping)
  transferred: 2, // 확정 인계(handover phase=transferred, 업무 책임 감독). 수백 건 규모의 작은 묶음
  work: 4, // 운영 흐름 목록의 후속 판정 재료: 실행 주소가 있는 send·done, handover, watch-ai-call
  mailbox: 8, // 우편함 영역 사건. 행은 두지 않고 표식(마지막 위치·개수)만 센다(잠든 역할 우편 수 재계산 판단)
  mailTransfer: 16, // 우편 이전(isMailTransfer). 운영 흐름 상세가 전부 본다
  watchCall: 32, // watch-ai-call. 운영 흐름 상세가 전부 본다
  task: 64, // taskId가 있는 plan·send·done. 트리·카드 센터·인계 재작성(workEntries)이 읽는 작업 사건
  lineage: 128, // 계보(buildLineage)가 더 읽는 사건: 받아들인 adopt, 끝난 인계(handover phase=complete)
  watchCycle: 256, // watch-cycle 전부. 감시 개요가 최근 24시간 창만 범위로 읽는다
  watchRequest: 512, // watch-ai-request. 감시 개요의 24시간 호출 수(watch-ai-call은 watchCall 묶음)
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
// 판 3에서 더한 표. 판 2 파일에는 없으므로 따로 만든다(IF NOT EXISTS).
// dash_activity: buildTree가 role/session 사건에서 읽는 것 가운데 작업·수명·확정 인계 사건이 아닌 것(감시 호출·우편 읽음 등)을
// 세션 키마다 접는다. 키·역할은 JSON 글자로 둬 문자열 아닌 값의 Map 키 구분을 지킨다. 원문은 복사하지 않는다.
const schemaV3 = `
  CREATE TABLE IF NOT EXISTS dash_activity (key TEXT PRIMARY KEY, role TEXT NOT NULL,
    first_position INTEGER NOT NULL, last_position INTEGER NOT NULL, max_t TEXT, untracked INTEGER NOT NULL)
    WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS dash_activity_changed ON dash_activity(last_position);
  CREATE TABLE IF NOT EXISTS dash_alert_last (id TEXT PRIMARY KEY, first_position INTEGER NOT NULL,
    position INTEGER NOT NULL) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS dash_alert_changed ON dash_alert_last(position);
`;
// 판 4에서 더한 표. dash_watch_alerts: 이름(역할·수신자)마다 마지막 경보 3건의 위치(watch-overview.mjs RECENT_ALERTS).
// dash_send: send 사건의 연결 칸(SEND_LINK_FIELDS 가운데 원문에 있는 것만)을 JSON 객체 글자로 둔다(자료형·없음 보존).
// 업무 우편 고르기(work-mail.mjs)가 우편 원문 없이 이 칸만으로 같은 규칙을 돌린다.
const schemaV4 = `
  CREATE TABLE IF NOT EXISTS dash_watch_alerts (name TEXT NOT NULL, position INTEGER NOT NULL,
    PRIMARY KEY(name, position)) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS dash_send (position INTEGER PRIMARY KEY, link TEXT NOT NULL);
`;
// 판 5에서 더한 표. 세대 규칙(lifecycle-tail.mjs advanceStart)의 상태를 세션마다 한 행으로 둔다: 마지막 start와 그 세대를
// 띄운 start의 위치, 세대를 가르는 PID·바닥·끔 표시. dash_session_start(글자 그대로 마지막 start)는 그대로 둔다.
const schemaV5 = `
  CREATE TABLE IF NOT EXISTS dash_session_launch (session TEXT PRIMARY KEY, last INTEGER NOT NULL, launch INTEGER,
    pid TEXT, floor TEXT, stopped INTEGER NOT NULL) WITHOUT ROWID;
`;
const launchState = row => (row ? {...row, stopped: Boolean(row.stopped)} : null);
const WATCH_ALERTS = 3;
export const SEND_LINK_FIELDS = ['workKey', 'taskId', 'executionKey', 'mailId', 'digest', 'replyTo', 't'];
const TABLES = ['dash_last', 'dash_session_start', 'dash_role_profile', 'dash_rows', 'dash_addr', 'dash_legacy',
  'dash_activity', 'dash_alert_last', 'dash_watch_alerts', 'dash_send', 'dash_session_launch'];
// 작업·수명·확정 인계 사건은 슬림 트리 입력에 실제 행으로 들어가므로 활동 접기에서 뺀다(한 사건은 둘 중 하나에만 든다).
const isTaskEvent = entry => ['plan', 'send', 'done'].includes(entry.kind) && Boolean(entry.taskId);
const isLineageRow = entry => entry.kind === 'adopt' && entry.phase === 'accepted' ||
  entry.kind === 'handover' && entry.phase === 'complete';
const isRealTreeRow = entry => isTaskEvent(entry) || entry.kind === 'start' || entry.kind === 'stop' ||
  entry.kind === SLEEPING_NOTICE_KIND || entry.kind === 'handover' && entry.phase === 'transferred' ||
  isLineageRow(entry);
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
function statements(db, load) {
  const upsert = table => db.prepare(`INSERT INTO ${table} VALUES(?,?)
    ON CONFLICT DO UPDATE SET position=excluded.position`);
  return {
    digestAt: position => startDigest(load([position])[0]),
    session: upsert('dash_session_start'), profile: upsert('dash_role_profile'), last: upsert('dash_last'),
    row: db.prepare('INSERT OR IGNORE INTO dash_rows VALUES(?,?,?)'),
    addr: db.prepare('INSERT OR IGNORE INTO dash_addr VALUES(?,?)'),
    legacy: db.prepare('INSERT OR IGNORE INTO dash_legacy VALUES(?,?)'),
    activityOf: db.prepare('SELECT max_t FROM dash_activity WHERE key=?'),
    activity: db.prepare(`INSERT INTO dash_activity VALUES(?,?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET
      last_position=excluded.last_position, max_t=excluded.max_t, untracked=untracked+excluded.untracked`),
    alert: db.prepare(`INSERT INTO dash_alert_last VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET
      position=excluded.position`),
    first: db.prepare('INSERT OR IGNORE INTO dash_last VALUES(?,?)'),
    forget: db.prepare('DELETE FROM dash_last WHERE name=?'),
    watchAlert: db.prepare('INSERT OR IGNORE INTO dash_watch_alerts VALUES(?,?)'),
    watchAlertTrim: db.prepare(`DELETE FROM dash_watch_alerts WHERE name=?1 AND position NOT IN (
      SELECT position FROM dash_watch_alerts WHERE name=?1 ORDER BY position DESC LIMIT ${WATCH_ALERTS})`),
    send: db.prepare('INSERT OR IGNORE INTO dash_send VALUES(?,?)'),
    launchOf: db.prepare('SELECT last,launch,pid,floor,stopped FROM dash_session_launch WHERE session=?'),
    launch: db.prepare(`INSERT INTO dash_session_launch VALUES(?,?,?,?,?,?) ON CONFLICT(session) DO UPDATE SET
      last=excluded.last, launch=excluded.launch, pid=excluded.pid, floor=excluded.floor, stopped=excluded.stopped`),
  };
}

// 세션의 세대 상태를 사건 하나만큼 전진시킨다. 바뀌면 참. 데이터가 10배면? 사건마다 기본키 읽기·쓰기 한 번(이력을 되짚지 않는다).
// 지문 칸이 있는 stop은 그 세대를 띄운 start 원문 한 줄을 더 읽는다(digestAt).
function advanceLaunch(sql, entry, position) {
  if (typeof entry.session !== 'string' || !entry.session) return false;
  const before = launchState(sql.launchOf.get(entry.session)), next = advanceStart(before, entry, position, sql.digestAt);
  if (!next || next === before) return false;
  sql.launch.run(entry.session, next.last, next.launch, next.pid, next.floor, Number(next.stopped));
  return true;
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
      advanceLaunch(sql, entry, row.position);
      touched = true;
    }
    if (typeof entry.roleProfile === 'string' && entry.roleProfile) {
      sql.profile.run(roleOf(entry), row.position);touched = true;
    }
    if (touched) meta.rolesRev++;
  } else if (kind === 'stop') {
    // 끔 표시도 역할 창구가 기억하는 값이다: 올리지 않으면 잠금 중 꼬리로 답할 때 꺼진 세대의 명령을 이어받는다.
    if (advanceLaunch(sql, entry, row.position)) meta.rolesRev++;
  } else if (kind === 'hierarchy-loaded' && typeof entry.path === 'string' && entry.path) {
    sql.last.run('hierarchy', row.position);meta.rolesRev++;
  } else if (kind === 'autopilot') {
    sql.last.run('autopilot', row.position);
  } else if (kind === 'watch-cycle') {
    sql.last.run('watch-cycle', row.position);
  } else if (kind === 'alert' && typeof entry.id === 'string' && entry.id) {
    sql.alert.run(entry.id, row.position, row.position);
  }
  // 문자열이 아닌데 시각으로 읽히는 t(숫자 2026, 배열 등): 날짜 색인(filters.date)에는 없고 Date.parse로는 읽힌다.
  // 날짜 창으로 고르는 감시 개요·활동 그래프 재료는 이 표시가 있으면 옛 계산(비상주 전체 읽기)으로 내린다.
  if (entry.t != null && typeof entry.t !== 'string' && Number.isFinite(Date.parse(entry.t))) meta.timeOdd = true;
  watchFacts(sql, meta, row, entry);
  if (kind === 'send') {
    sql.send.run(row.position, JSON.stringify(Object.fromEntries(SEND_LINK_FIELDS
      .filter(field => Object.hasOwn(entry, field)).map(field => [field, entry[field]]))));
  }
  foldActivity(sql, meta, row, entry);
  const bits = [];
  if (kind === 'start' || kind === 'stop' || kind === SLEEPING_NOTICE_KIND) bits.push(ROW.lifecycle);
  if (kind === 'handover' && entry.phase === 'transferred') bits.push(ROW.transferred);
  if ((kind === 'send' || kind === 'done') && (entry.executionKey || entry.taskId) || kind === 'handover' ||
    kind === 'watch-ai-call') bits.push(ROW.work);
  const transfer = isMailTransfer(entry);
  if (transfer) bits.push(ROW.mailTransfer);
  if (kind === 'watch-ai-call') bits.push(ROW.watchCall);
  if (isTaskEvent(entry)) bits.push(ROW.task);
  if (isLineageRow(entry)) bits.push(ROW.lineage);
  if (kind === 'watch-cycle') bits.push(ROW.watchCycle);
  if (kind === 'watch-ai-request') bits.push(ROW.watchRequest);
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

// 감시 개요(watch-overview.mjs buildLedgerIndex·watch-cycle.mjs cycleStatus)가 원장 전체에서 고르는 "마지막 값"들의 위치.
// 이름은 dash_last의 w: 접두로 둔다. 최근 24시간 창의 주기·호출은 묶음(watchCycle·watchRequest·watchCall) 범위로 읽는다.
//  - w:cycle-first: 시각이 읽히는 첫 주기(공백 계산의 시작점). w:cycle:<pid>: 그 pid의 마지막(시각이 읽히는) 주기.
//  - w:prune: 관계표 자동 정리의 마지막 기록. w:prune-first·w:prune-latest: 지금 이어지는 실패의 처음과 끝(성공하면 지운다).
//    이어졌는지는 watch-cycle.mjs advancePruneFacts와 같은 규칙으로 정하고, 앞 실패의 시각은 meta.pruneFailedAt에 둔다.
//  - w:hier:<pid>: 그 pid가 마지막으로 읽은 관계표. w:report:<역할 JSON>: 마지막으로 접수된 감독 응답 점검 보고.
// 데이터가 10배면? 사건마다 기본키 쓰기 1~2번. 표 크기는 감시기 pid 수·역할 수·이름 수×3에 비례한다(이력 길이와 무관).
function watchFacts(sql, meta, row, entry) {
  const kind = entry.kind, pid = Number(entry.pid);
  if (kind === 'watch-cycle' && Number.isFinite(Date.parse(entry.t))) {
    sql.first.run('w:cycle-first', row.position);
    if (Number.isFinite(pid)) sql.last.run(`w:cycle:${pid}`, row.position);
  } else if (kind === 'hierarchy-loaded' && Number.isFinite(pid)) {
    sql.last.run(`w:hier:${pid}`, row.position);
  } else if (kind === 'hierarchy-prune') {
    sql.last.run('w:prune', row.position);
    const t = Date.parse(entry.t);
    if (entry.error == null) {
      sql.forget.run('w:prune-first');sql.forget.run('w:prune-latest');
      meta.pruneFailedAt = null;
    } else if (Number.isFinite(t)) {
      if (!samePruneStreak(meta.pruneFailedAt, t)) sql.last.run('w:prune-first', row.position);
      sql.last.run('w:prune-latest', row.position);
      meta.pruneFailedAt = t;
    }
  } else if (kind === 'watch-ai-report' && entry.source === 'supervisor-health' && entry.accepted) {
    sql.last.run(`w:report:${JSON.stringify(entry.role ?? null)}`, row.position);
  } else if (kind === 'alert') {
    for (const name of new Set([entry.role, entry.recipient])) {
      if (typeof name !== 'string') continue;
      sql.watchAlert.run(name, row.position);
      sql.watchAlertTrim.run(name);
    }
  }
}

// buildTree(cli-tree.mjs:84-101)의 세션 키·역할·활동 시각·무표 send 규칙을 그대로 접는다. 시각 비교는 같은 JS 문자열 비교다.
// 문자열이 아닌 시각(숫자 등)은 비교 순서가 사건 순서에 달려 접을 수 없다: activityOdd로 표시하고 읽는 쪽이 옛 계산으로 내린다.
function foldActivity(sql, meta, row, entry) {
  if (!entry.role && !entry.session) return;
  if (entry.t && typeof entry.t !== 'string') meta.activityOdd = true;
  if (isRealTreeRow(entry) || entry.transport === 'mailbox') return;
  const role = entry.role || roleFromSession(entry.session);
  const key = JSON.stringify(entry.session || `kadan-${role}`);
  const saved = sql.activityOf.get(key);
  let max = saved?.max_t ?? null;
  if (typeof entry.t === 'string' && entry.t && (!max || entry.t > max)) max = entry.t;
  const untracked = entry.kind === 'send' && !entry.taskId ? 1 : 0;
  sql.activity.run(key, JSON.stringify(role), row.position, row.position, max, untracked);
}
// cli-tree.mjs roleFromSession과 같은 규칙(그 모듈을 부르면 순환 import가 된다).
const roleFromSession = session => (typeof session === 'string' && session.startsWith('kadan-')
  ? session.slice('kadan-'.length) : session);

// 저장 위치 뒤의 원문 행을 최대 limit개 적용한다. {done}은 캐시 끝(info.position)까지 따라잡았는지다.
export function applyDashState(db, info, source, limit = HOLD_ROWS) {
  // 표가 하나라도 없으면(처음, 판 1~4 파일, 일부 표 손실) 상태표를 지금 판 모양으로 다시 만든 뒤 위치 0부터
  // 다시 적용한다(조회 캐시의 다른 표·세대는 그대로). 표만 빠지고 메타가 남아도 빈 표로 이어 쓰지 않는다(2라운드 034409a3-3).
  const present = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
  const missing = ['dash_state_meta', ...TABLES].some(table => !present.has(table));
  if (missing) {
    for (const table of ['dash_state_meta', ...TABLES]) db.exec(`DROP TABLE IF EXISTS ${table}`);
    db.exec(schema + schemaV3 + schemaV4 + schemaV5);
  }
  let meta = readMeta(db);
  const valid = !missing && meta && meta.version === DASH_STATE_VERSION && meta.generation === info.generation &&
    typeof meta.build === 'string' && typeof meta.corrupt === 'boolean' && typeof meta.kindless === 'boolean' &&
    typeof meta.activityOdd === 'boolean' && typeof meta.timeOdd === 'boolean' &&
    Number.isSafeInteger(meta.rolesRev) && meta.bits && typeof meta.bits === 'object' &&
    Number.isSafeInteger(meta.legacyCount) && meta.legacyCount >= 0 &&
    Number.isSafeInteger(meta.position) && meta.position >= 0 && meta.position <= info.position;
  if (!valid) {
    if (!missing) for (const table of TABLES) db.exec(`DELETE FROM ${table}`);
    meta = {version: DASH_STATE_VERSION, generation: info.generation, build: randomUUID(), position: 0,
      corrupt: false, kindless: false, activityOdd: false, timeOdd: false, rolesRev: 0, bits: {}, legacyCount: 0,
      pruneFailedAt: null};
    writeMeta(db, meta);
    return {done: meta.position >= info.position, meta, applied: 0};
  }
  const rowsOf = db.prepare(`SELECT position,stream,seq FROM source_rows
    WHERE position>? AND position<=? ORDER BY position LIMIT ?`);
  const sql = statements(db, loader(db, source));
  const bodies = batchBodies(source);
  let applied = 0;
  while (applied < limit) {
    const rows = rowsOf.all(meta.position, info.position, Math.min(BATCH, limit - applied));
    if (!rows.length) break;
    const values = bodies(rows);
    for (const [index, row] of rows.entries()) {
      applyRow(sql, meta, row, values[index]);
      meta.position = row.position;
    }
    applied += rows.length;
  }
  if (applied) writeMeta(db, meta);
  return {done: meta.position >= info.position, meta, applied};
}

// 위치들의 사건을 원문에서 다시 읽는다. raw면 저장 순번(_ledgerOrder)을 남긴 원문, 아니면 전체 읽기와 같은 모양.
// 위치 목록 → 전체 읽기와 같은 모양의 사건. 위치→원문 주소와 원문 본문을 LOAD_BATCH개씩 json_each 일괄 조회로 읽는다
// (행마다 두 번 조회하던 것을 묶음마다 두 번으로). 본문 값은 ledger-view.mjs sourceViewValues와 같다(감시 요청의 큰 칸만 뺌).
// 데이터가 10배면? 읽는 위치 수에 비례하고 조회 횟수는 위치 수/LOAD_BATCH다.
const LOAD_BATCH = 2000;
function batchBodies(source) {
  const bodies = source.prepare(`SELECT w.key AS i, CASE WHEN e.stream=? AND
    json_extract(e.payload,'$.kind')='watch-ai-request' THEN json_remove(e.payload,'$.parents','$.routes')
    ELSE e.payload END AS payload FROM json_each(?) w
    JOIN events e ON e.stream=json_extract(w.value,'$[0]') AND e.seq=json_extract(w.value,'$[1]')`);
  return rows => {
    const addresses = JSON.stringify(rows.map(row => [row.stream, row.seq]));
    const found = bodies.all(ledgerStreams.system, addresses);
    if (found.length !== rows.length) throw new Error('원장 조회 위치의 사건을 찾을 수 없습니다');
    const values = new Array(rows.length);
    for (const row of found) values[row.i] = JSON.parse(row.payload);
    return values;
  };
}
function loader(db, source) {
  const refs = db.prepare(`SELECT w.key AS i,s.stream,s.seq FROM json_each(?) w
    JOIN source_rows s ON s.position=w.value`);
  const bodies = batchBodies(source);
  return (positions, {raw = false} = {}) => {
    const out = [];
    for (let from = 0; from < positions.length; from += LOAD_BATCH) {
      const part = positions.slice(from, from + LOAD_BATCH);
      const rows = part.map(position => ({position}));
      for (const ref of refs.all(JSON.stringify(part))) Object.assign(rows[ref.i], {stream: ref.stream, seq: ref.seq});
      for (const [i, value] of bodies(rows).entries()) out.push(raw ? value : project(rows[i], value));
    }
    return out;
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
    // 문자열이 아닌 시각이 role/session 사건에 있다: 활동 접기를 믿을 수 없어 트리 입력은 옛 계산으로 내린다.
    activityOdd: meta.activityOdd,
    // 다시 만들기(build)마다 바뀐다. 프로세스 기억(슬림 트리 입력 등)이 이 값과 위치로 무효화를 가른다.
    build: meta.build,
    // 운영 흐름의 옛 거절 기준(broken·종류 없음): 손상 또는 빈 종류
    operationsCorrupt: meta.corrupt || meta.kindless,
    position: meta.position,
    // 세션 start·stop·관계표 등록·손상이 바뀔 때만 바뀐다(감시 주기·우편 줄에는 그대로). 역할 창구가 다시 읽을지 가른다.
    rolesRev: `${meta.build}:${meta.rolesRev}`,
    lastHierarchyPath: () => lastOf('hierarchy')?.path ?? null,
    lastAutopilot: () => lastOf('autopilot'),
    lastWatchCycle: () => lastOf('watch-cycle'),
    // 전체 읽기(readLedger)가 돌려줄 사건 수. 조회 캐시가 통합 조회 행 수를 메타에 적어 둔 값이다(행을 세지 않는다).
    lines: () => JSON.parse(metaGet(db, 'counts') ?? '{}')['']?.total ?? 0,
    // 문자열이 아닌데 시각으로 읽히는 t가 있다: 날짜 창으로 고르는 재료(감시 개요·활동 그래프)는 옛 계산으로 내린다.
    timeOdd: meta.timeOdd,
    // 그 날짜들(KST, filters.date) 사건의 가장 앞 위치. 날짜마다 색인 한 번(O(log n))이다. 없으면 null.
    firstPositionOf: dates => {
      const first = db.prepare('SELECT min(position) AS p FROM filters WHERE date=?');
      const found = dates.map(date => first.get(date).p).filter(p => p != null);
      return found.length ? Math.min(...found) : null;
    },
    // 감시 개요가 읽는 사건 위치. pinned: 마지막 값들(첫 주기·pid별 마지막 주기·pid별 관계표·역할별 점검 보고)과 이름별 최근
    // 경보 — 원문 전체를 읽는다. 첫 주기와 pid별 마지막 주기는 따로 검사한다. window: from 위치부터의 주기·호출 — 시각 창
    // 계산에만 쓰므로 읽는 쪽이 작은 칸만 남긴다. from이 null이면 창에 든 사건이 없다.
    // 데이터가 10배면? 마지막 값 수(pid·역할·이름 수) + 창(며칠) 사건 수에 비례한다(이력 길이와 무관).
    watchPositions: from => {
      const named = db.prepare("SELECT name,position FROM dash_last WHERE name>='w:' AND name<'w;'").all();
      const pinned = new Set(named.map(row => row.position));
      const of = name => named.find(row => row.name === name)?.position ?? null;
      for (const row of db.prepare('SELECT position FROM dash_watch_alerts').all()) pinned.add(row.position);
      const window = new Set();
      if (from != null) {
        const ranged = db.prepare('SELECT position FROM dash_rows WHERE bit=? AND position>=?');
        for (const bit of [ROW.watchCycle, ROW.watchRequest, ROW.watchCall]) {
          for (const row of ranged.all(bit, from)) if (!pinned.has(row.position)) window.add(row.position);
        }
      }
      return {pinned: [...pinned], window: [...window],
        // 처음과 끝이 다른 실패 구간의 끝. 읽는 쪽이 사이의 실패 없이도 이어진 구간임을 알게 한다.
        pruneStreakEnd: of('w:prune-first') === of('w:prune-latest') ? null : of('w:prune-latest'),
        firstCycle: of('w:cycle-first'),
        pidCyclePins: named.filter(row => row.name.startsWith('w:cycle:')).map(row => row.position)};
    },
    // 통합 조회(전체 읽기와 같은 행: dispatch·중복 done 제외)에서 감시 정기 기록이 아닌 사건 위치를 after 뒤로 limit개.
    visibleAfter: (after, limit) => db.prepare(`SELECT position FROM views
      WHERE domain='' AND routine=0 AND position>? ORDER BY position LIMIT ?`).all(after, limit)
      .map(row => row.position),
    // after 뒤 send의 연결 칸 객체(kind·position을 얹는다). 우편 원문은 읽지 않는다.
    sendLinksAfter: (after, limit = -1) => db.prepare(`SELECT position,link FROM dash_send WHERE position>?
      ORDER BY position LIMIT ?`).all(after, limit)
      .map(row => ({...JSON.parse(row.link), kind: 'send', position: row.position})),
    // 여러 묶음에서 after 뒤 위치만(합쳐 원장 순서). 묶음마다 기본키 범위 조회다.
    // limit을 주면 묶음마다 SQL LIMIT으로 앞쪽 limit개만 읽는다(청크 예열이 매번 남은 전체를 읽지 않게, 034409a3-5).
    positionsAfter: (bits, after, limit = -1) => {
      const merged = [...new Set(bits.flatMap(bit => db.prepare(
        'SELECT position FROM dash_rows WHERE bit=? AND position>? ORDER BY position LIMIT ?').all(bit, after, limit)
        .map(row => row.position)))].sort((a, b) => a - b);
      return limit < 0 ? merged : merged.slice(0, limit);
    },
    // 위치들의 사건을 전체 읽기와 같은 모양으로 다시 읽는다.
    load: positions => load(positions),
    // after 뒤에 바뀐 세션 활동 접기(처음 위치 순서). 키·역할은 저장한 JSON을 푼 값이다.
    activityAfter: after => db.prepare(`SELECT key,role,first_position,max_t,untracked FROM dash_activity
      WHERE last_position>? ORDER BY first_position`).all(after).map(row => ({session: JSON.parse(row.key),
      role: JSON.parse(row.role), firstPosition: row.first_position, maxT: row.max_t, untracked: row.untracked})),
    // after 뒤에 바뀐 경보 id의 마지막 사건(처음 본 순서 — 옛 Map 삽입 순서와 같다).
    alertsAfter: after => {
      const rows = db.prepare(`SELECT id,position FROM dash_alert_last WHERE position>? ORDER BY first_position`)
        .all(after);
      const entries = load(rows.map(row => row.position));
      return rows.map((row, index) => [row.id, entries[index]]);
    },
    sessionStart: session => {
      const row = db.prepare('SELECT position FROM dash_session_start WHERE session=?').get(session);
      return row ? load([row.position])[0] : null;
    },
    // 세션 → 마지막 start. 세션 수만큼 읽는다.
    sessionStarts: () => new Map(keyed('dash_session_start').map(([row, entry]) => [row.session, entry])),
    // 세션 → 세대 상태(advanceStart 모양). last·launch 자리에는 보여 줄 기록(띄운 start, 모르면 마지막 start)의 사건을 담는다.
    // 데이터가 10배면? 세션마다 사건 한 건만 읽는다(다시 친 횟수·이력 길이와 무관).
    sessionLaunches: () => {
      const rows = db.prepare('SELECT * FROM dash_session_launch').all();
      const entries = load(rows.map(shownStart));
      return new Map(rows.map(({session, ...row}, index) => [session, {...launchState(row), last: entries[index],
        launch: row.launch == null ? null : entries[index]}]));
    },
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
// busyMs: 캐시 쓰기 잠금을 기다릴 한도(기본 15초). 0이면 잠겨 있을 때 바로 SQLITE_BUSY를 던진다(source-tail.mjs isBusy).
export function withDashState(home, read, {holdRows = HOLD_ROWS, busyMs} = {}) {
  for (;;) {
    const out = withLedgerView(home, (db, info, source) => {
      if (!db) return {value: null, done: true};
      const {done, meta} = applyDashState(db, info, source, holdRows);
      return done ? {done, value: read(dashView(db, source, meta), {db, info, source})} : {done};
    }, {busyMs});
    if (out.done) return out.value;
  }
}

// 예열 청크 사이의 양보. 감시기는 SQLite가 잠금 재시도를 위해 자는 동안 짧은 커밋 사이를 놓칠 수 있다.
// 첫 청크 뒤와 이후 8청크마다 120ms를 비워, 쓰기를 기다리는 연결이 그 사이 잠금을 잡을 수 있게 한다.
// setImmediate에는 unref를 쓰지 않는다: 잠든 서버를 깨우지 못해, 요청이 없으면 다른 일이 생길 때까지 예열이 서 있다
// (운영 자료 사본: 청크 17개에 16.3초, 고친 뒤 1.4초). unref한 setTimeout은 제때 깨운다.
export const yieldToWriter = chunks => new Promise(resolve => {
  if (chunks === 1 || chunks % 8 === 0) setTimeout(resolve, 120).unref(); else setImmediate(resolve);
});

// 예열 단계 하나를 청크로 나눠 돈다(상태표·슬림 입력·화면 수집 사실이 같이 쓴다). step()은 청크 하나를 하고 더 남았으면 참을
// 돌린다. 청크마다 pause로 양보하고, stop()이 참이면(서버가 닫힘) 다음 청크 전에 멈춘다.
// step은 캐시를 busyMs 0으로 연다. 기본 15초 대기는 동기라 그대로 기다리면 서버가 통째로 서는데, 감시기 첫 순회는 캐시를
// 수십 번 나눠 쥔다. 잠겨 있으면 0.1초 뒤 다시 하고, 한 청크를 limitMs 동안 못 하면 잠금 오류를 던진다(첫 요청이 만든다).
export async function prewarmChunks(step, {pause = yieldToWriter, stop = () => false, retryMs = 100,
  limitMs = 120_000, now = () => performance.now()} = {}) {
  let chunks = 0, from = now();
  while (!stop()) {
    try {
      const more = step();
      chunks++;
      if (!more) return {chunks};
    } catch (error) {
      if (!isBusy(error) || now() - from >= limitMs) throw error;
      await new Promise(resolve => setTimeout(resolve, retryMs).unref());
      continue;
    }
    await pause(chunks);
    from = now();
  }
  return {chunks, stopped: true};
}

// 서버 시작 예열: 상태표를 holdRows씩 적용하고 청크마다 이벤트 루프에 양보한다(동시 요청·404가 전체 생성 시간 동안
// 막히지 않게). 판독기 경로의 withDashState는 같은 저장 위치에서 남은 청크만 이어 만든다(중복 작업 없음).
// 데이터가 10배면? 청크 수만 10배(청크당 잠금 시간은 같다). 실패는 던진다(부르는 쪽이 한 줄 기록, 첫 요청이 다시 만든다).
export const prewarmDashState = (home, {holdRows = HOLD_ROWS, ...options} = {}) => prewarmChunks(() =>
  withLedgerView(home, (db, info, source) => Boolean(db) && !applyDashState(db, info, source, holdRows).done,
    {busyMs: 0}), options);

// 원본 상태 표식: 파일 식별값·마지막 사건 번호·끝 사건 1줄과 원장 흐름마다 머리 줄의 지문(모두 기본키 조회, 원장 길이와 무관).
// 캐시 잠금 안에서 본 표식과 잠금 밖 snapshot의 표식이 같으면 같은 원본 상태로 본다. 같은 끝 번호 제자리 복원도 잡지만,
// 끝 줄·머리 줄이 모두 같고 중간 줄만 바뀐 복원은 놓친다(운영 흐름 목록·오늘 패널이 같이 쓴다).
export function sourceMark(home, db) {
  const rowid = db.prepare('SELECT max(rowid) AS v FROM events').get().v ?? 0;
  const last = rowid ? db.prepare('SELECT stream,seq,payload FROM events WHERE rowid=?').get(rowid) : null;
  const head = db.prepare('SELECT seq,payload FROM heads WHERE stream=?');
  const heads = [LEGACY, ...Object.values(ledgerStreams)].map(stream => {
    const row = head.get(stream);
    return row ? [stream, row.seq, row.payload] : [stream];
  });
  const sample = JSON.stringify([last && [last.stream, last.seq, last.payload], heads]);
  return [databaseIdentity(home), rowid, createHash('sha256').update(sample).digest('hex')].join(':');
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
