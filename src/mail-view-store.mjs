// Why: 우편 상태와 적용 위치를 원본과 분리한 재생용 DB에 보관한다.
import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {userActorNames} from './actors.mjs';
import {domainProjector, completionTaskShortId, ledgerStreams} from './ledger-domains.mjs';
import {rowsAffect} from './ledger-delta.mjs';
import {databaseIdentity, storageMode, storageSnapshot} from './storage.mjs';
import {ledgerViewPath, LEDGER_VIEW_VERSION, metaGet} from './ledger-view-store.mjs';
import {sourceViewValues} from './ledger-view.mjs';
import {resolvedFields} from './mailbox-state.mjs';

// 저장 상태 판. 2: mail-resolve(답 없이 닫힘) 반영. 판이 바뀌면 mail-view.mjs가 저장된 상태를 버리고 다시 만든다
// (restart watch·대시보드 뒤 한 번). 표의 열 구조는 판 1과 같다(옛 판독기와 같은 파일을 써도 열이 부딪치지 않는다).
// 3: 역할별 마지막 대화 정체(mail_generation의 conversations)를 함께 저장한다. 다른 대화 번호로 재개한 start를 새 세대로 가르려면
// 과거 start·stop부터 다시 훑어야 해서 저장된 상태를 한 번 버린다. 표의 열 구조는 그대로다.
// 4: 카드로 해석한 완료를 우편의 저장 주소와 같은 카드로 견준다(TODO-917). 옛 판정이 답 대기로 저장한 질문은 새 사건이 없으면
// 다시 계산되지 않으므로 저장된 상태를 한 번 버린다. 표의 열 구조는 그대로다.
// 5: 인계가 낀 완료 요청을 인계 줄의 원래 주소로 찾는다(TODO-1116). 판 4와 같은 이유로 저장된 상태를 한 번 버린다. 열 구조는 그대로다.
export const MAIL_VIEW_VERSION = 5;

const tables = ['mail_current', 'mail_refs', 'mail_ids', 'mail_sender_roles', 'mail_transfers',
  'mail_reminders', 'mail_done_refs', 'mail_generation', 'mail_cards', 'mail_role_counts'];
const schema = `
  CREATE TABLE mail_view_meta (domain TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
  CREATE TABLE mail_current (
    domain TEXT NOT NULL, position INTEGER NOT NULL,
    recipient_key TEXT NOT NULL, recipient_value TEXT NOT NULL, recipient_reminder TEXT NOT NULL,
    sender_key TEXT NOT NULL, sender_value TEXT NOT NULL, since INTEGER NOT NULL,
    ack INTEGER NOT NULL, read INTEGER, expected INTEGER NOT NULL, notification INTEGER NOT NULL,
    exempt_kind INTEGER NOT NULL, exempt_recipient INTEGER NOT NULL,
    direct INTEGER NOT NULL, delivered_time REAL, reminder_id TEXT NOT NULL,
    reply_status TEXT NOT NULL, final_reply INTEGER, by_watch INTEGER NOT NULL, address TEXT NOT NULL,
    PRIMARY KEY(domain, position)
  ) WITHOUT ROWID;
  CREATE INDEX mail_recipient ON mail_current(domain, recipient_key, position);
  CREATE INDEX mail_sender ON mail_current(domain, sender_key, position);
  CREATE INDEX mail_reply ON mail_current(domain, reply_status, position);
  CREATE INDEX mail_read ON mail_current(domain, read, notification, position);
  CREATE INDEX mail_address ON mail_current(domain, address, position);
  CREATE TABLE mail_refs (domain TEXT NOT NULL, key TEXT NOT NULL, position INTEGER,
    PRIMARY KEY(domain, key)) WITHOUT ROWID;
  CREATE TABLE mail_ids (domain TEXT NOT NULL, key TEXT NOT NULL, position INTEGER NOT NULL,
    PRIMARY KEY(domain, key)) WITHOUT ROWID;
  CREATE TABLE mail_sender_roles (domain TEXT NOT NULL, position INTEGER NOT NULL,
    key TEXT NOT NULL, value TEXT NOT NULL, ordinal INTEGER NOT NULL,
    PRIMARY KEY(domain, position, key)) WITHOUT ROWID;
  CREATE TABLE mail_transfers (domain TEXT NOT NULL, key TEXT NOT NULL,
    source TEXT NOT NULL, target TEXT NOT NULL, PRIMARY KEY(domain, key)) WITHOUT ROWID;
  CREATE TABLE mail_reminders (domain TEXT NOT NULL, key TEXT NOT NULL, time REAL NOT NULL,
    PRIMARY KEY(domain, key)) WITHOUT ROWID;
  CREATE TABLE mail_done_refs (domain TEXT NOT NULL, key TEXT NOT NULL, position INTEGER NOT NULL,
    PRIMARY KEY(domain, key)) WITHOUT ROWID;
  CREATE TABLE mail_generation (domain TEXT NOT NULL, name TEXT NOT NULL, key TEXT NOT NULL,
    value TEXT NOT NULL, PRIMARY KEY(domain, name, key)) WITHOUT ROWID;
  CREATE TABLE mail_cards (domain TEXT NOT NULL, position INTEGER NOT NULL, card TEXT NOT NULL,
    short_id TEXT NOT NULL, PRIMARY KEY(domain, position, card)) WITHOUT ROWID;
  CREATE INDEX mail_card_address ON mail_cards(domain, card, position);
  CREATE INDEX mail_card_short ON mail_cards(domain, short_id, position);
  CREATE TABLE mail_role_counts (domain TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
    refs INTEGER NOT NULL, first_rank INTEGER NOT NULL, PRIMARY KEY(domain, key)) WITHOUT ROWID;
`;

// 우편 상태의 저장 구획(scope). 사용자 이름 묶음(KADAN_USER_NAMES)이 다르면 읽음·답장 판정이 달라 구획을 따로 둔다.
// 한 칸만 두면 이름이 다른 감시기와 대시보드가 서로의 상태를 번갈아 지우고 처음부터 다시 만든다(2026-12-26 발견).
// 기본 이름의 구획은 영역 이름 그대로라 옛 캐시를 다시 만들지 않고 이어 쓴다. views·원본 행은 이름과 무관해 영역으로만 나눈다.
// 데이터가 10배면? 구획 하나의 크기는 우편 수에 비례하고, 영역마다 최근에 쓴 MAIL_SCOPE_LIMIT개까지만 둔다(디스크 최대 4배).
// 이름이 같은 보통 설치는 구획이 하나라 비용이 그대로다. 메모리에는 구획을 올리지 않는다.
export const MAIL_SCOPE_LIMIT = 4;
// 최근 사용 시각을 다시 적는 간격. 구획이 둘 이상일 때만 적어, 새 사건 없는 조회가 매번 쓰지 않게 한다.
const USED_STAMP_MS = 10 * 60_000;
const SCOPE_SEPARATOR = '\0';
export const mailActors = (names = userActorNames()) => JSON.stringify([...new Set(names)].sort());
const defaultActors = mailActors(userActorNames({}));
export const mailScopeOf = (domain, actors = mailActors()) => actors === defaultActors ? domain ?? ''
  : (domain ?? '') + SCOPE_SEPARATOR + createHash('sha256').update(actors).digest('hex').slice(0, 16);

export const encodeMailValue = value => JSON.stringify({value});
export const decodeMailValue = value => JSON.parse(value).value;

export function createMailViewStore(db, source, domain,
  {projector = domainProjector(domain), projectEntry = entry => entry, actors = mailActors()} = {}) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mail_view_meta'").get()) db.exec(schema);
  const viewDomain = domain ?? '', scope = mailScopeOf(domain, actors);
  const statements = new Map(), objects = new Map(), positions = new WeakMap();
  const objectKeys = new WeakMap(), project = projector;
  let unknown = 0;
  const prepare = sql => {
    if (!statements.has(sql)) statements.set(sql, db.prepare(sql));
    return statements.get(sql);
  };
  const remember = (position, entry) => {
    objects.set(position, entry);
    if (entry && typeof entry === 'object') {
      positions.set(entry, position);
      for (const [field, value] of Object.entries(entry)) {
        if (value && typeof value === 'object') objectKeys.set(value, `${position}:${field}`);
      }
    }
    return entry;
  };
  const key = value => {
    if (value && typeof value === 'object') {
      if (!objectKeys.has(value)) objectKeys.set(value, `unknown:${++unknown}`);
      return `object:${objectKeys.get(value)}`;
    }
    return `${typeof value}:${JSON.stringify(value)}`;
  };
  const load = position => {
    if (objects.has(position)) return objects.get(position);
    const row = prepare('SELECT stream,seq,payload FROM source_rows WHERE position=?').get(position);
    if (!row) throw new Error('우편 조회 위치 손상');
    const value = row.payload === null ? sourceViewValues(source, [row])[0] : JSON.parse(row.payload);
    const entry = projectEntry(
      (row.stream === 'ledger.jsonl' ? project.legacy([value]) : project.rows([value]))[0]);
    return remember(position, entry);
  };
  const map = name => ({
    get(value) {
      const row = prepare('SELECT value FROM mail_generation WHERE domain=? AND name=? AND key=?')
        .get(scope, name, key(value));
      return row ? decodeMailValue(row.value) : undefined;
    },
    has:value => Boolean(prepare('SELECT 1 FROM mail_generation WHERE domain=? AND name=? AND key=?')
      .get(scope, name, key(value))),
    set:(value, data) => prepare(`INSERT INTO mail_generation VALUES(?,?,?,?) ON CONFLICT(domain,name,key)
      DO UPDATE SET value=excluded.value`).run(scope, name, key(value), encodeMailValue(data)),
    delete:value => prepare('DELETE FROM mail_generation WHERE domain=? AND name=? AND key=?')
      .run(scope, name, key(value)),
    add:value => prepare('INSERT OR IGNORE INTO mail_generation VALUES(?,?,?,?)')
      .run(scope, name, key(value), encodeMailValue(true)),
  });
  const ref = (table, value) => prepare(`SELECT position FROM ${table} WHERE domain=? AND key=?`)
    .get(scope, key(value))?.position;
  const state = position => prepare('SELECT * FROM mail_current WHERE domain=? AND position=?').get(scope, position);
  const clearScope = name => {
    for (const table of tables) prepare(`DELETE FROM ${table} WHERE domain=?`).run(name);
  };
  const dropScope = name => {
    clearScope(name);prepare('DELETE FROM mail_view_meta WHERE domain=?').run(name);
  };
  // 같은 영역에 있는 다른 이름 묶음의 구획. 행은 영역 3개 × 상한이라 늘 몇 개뿐이다.
  const siblings = () => prepare('SELECT domain,value FROM mail_view_meta').all()
    .filter(row => row.domain !== scope && row.domain.split(SCOPE_SEPARATOR)[0] === viewDomain)
    .map(row => {
      let meta = null;
      try { meta = JSON.parse(row.value); } catch { /* 손상된 남의 구획은 가장 오래된 것으로 본다. */ }
      return {scope: row.domain, meta, usedAt: Number(meta?.usedAt) || 0};
    });
  // viewDomain은 views·원본 행의 영역, scope는 우편 상태 표의 구획이다. 감시 상태표(watch-ledger-view·watch-role-state·
  // watch-work-state)는 우편 상태 표를 읽지 않으므로 viewDomain으로 확인한다.
  return {
    db, source, scope, viewDomain, prepare, key, load, remember, map, ref, state,
    position:entry => positions.get(entry), clear:() => objects.clear(),
    metadata() {
      const row = prepare('SELECT value FROM mail_view_meta WHERE domain=?').get(scope);
      return row ? JSON.parse(row.value) : null;
    },
    siblings,
    // 옛 코드가 한 칸에 쓰던 다른 이름의 상태와, 상한을 넘겨 가장 오래 안 쓴 구획을 치운다. 자기 구획은 지우지 않는다.
    prune(others = siblings()) {
      const kept = others.filter(({scope: name, meta}) => {
        const stale = name === viewDomain && typeof meta?.actors === 'string' && meta.actors !== defaultActors;
        if (stale) dropScope(name);
        return !stale;
      }).sort((a, b) => b.usedAt - a.usedAt);
      for (const old of kept.splice(MAIL_SCOPE_LIMIT - 1)) dropScope(old.scope);
      return kept;
    },
    needsStamp: (meta, others) => others.length > 0 && !(Math.abs(Date.now() - meta.usedAt) < USED_STAMP_MS),
    save(meta, others = []) {
      if (others.length) meta.usedAt = Date.now();
      prepare(`INSERT INTO mail_view_meta VALUES(?,?) ON CONFLICT(domain)
        DO UPDATE SET value=excluded.value`).run(scope, JSON.stringify(meta));
    },
    reset(generation) {
      clearScope(scope);
      return {version:MAIL_VIEW_VERSION, generation, actors, revision:randomUUID(), position:0, count:0, stateVersion:0};
    },
    lookup:{
      positions:{get:entry => positions.get(entry)},
      doneByMail:{get(value) {
        const position = ref('mail_done_refs', value);
        return position ? load(position) : undefined;
      }},
      before(done) {
        const end = positions.get(done), task = completionTaskShortId(done);
        return prepare(`SELECT r.position FROM source_rows r JOIN views v USING(position)
          WHERE v.domain=? AND r.short_task=? AND r.position<?
          UNION ALL SELECT r.position FROM source_rows r JOIN views v USING(position)
          WHERE v.domain=? AND r.transfer=1 AND r.position<? ORDER BY position`)
          .all(viewDomain, task, end, viewDomain, end).map(row => load(row.position));
      },
    },
  };
}

// 저장된 값의 자료형을 보존한다. 원문에 없는 속성을 null로 바꾸지 않는다.
export function storedMailLetter(store, row) {
  const entry = store.load(row.position);
  const senderRoles = store.prepare(`SELECT value FROM mail_sender_roles
    WHERE domain=? AND position=? ORDER BY ordinal`).all(store.scope, row.position);
  return {...entry, currentRecipient:decodeMailValue(row.recipient_value),
    currentSender:decodeMailValue(row.sender_value), replyRecipients:senderRoles.map(r => decodeMailValue(r.value)),
    previousGeneration:Boolean(row.previous), read:row.read === null ? null : Boolean(row.read),
    readKind:row.ack ? 'recipient-ack' : entry.mailId && entry.deliveredRead === true ? 'delivered-read' : null,
    expectReply:entry.expectReply === true, replyFinal:entry.replyFinal === true,
    replyStatus:row.reply_status, cancelled:row.reply_status === 'cancelled',
    ...(row.reply_status === 'answered' ? {finalReplyId:store.load(row.final_reply).mailId} : {}),
    ...(row.reply_status === 'resolved' ? resolvedFields(store.load(row.final_reply)) : {}),
  };
}

export const mailStateJoins = `LEFT JOIN mail_generation g
    ON g.domain=m.domain AND g.name='bounds' AND g.key=m.recipient_key
  LEFT JOIN mail_reminders reminder ON reminder.domain=m.domain
    AND reminder.key='[' || m.reminder_id || ',' || m.recipient_reminder || ']'`;
export const mailStateFrom = `FROM mail_current m ${mailStateJoins}`;
export const previousMailExpression = `COALESCE(json_extract(g.value,'$.value.index')>m.since,0)
  AND NOT (m.exempt_kind=1 AND m.exempt_recipient=1 AND (
    CASE WHEN m.direct=1 THEN m.delivered_time ELSE reminder.time END IS NULL
    OR json_extract(g.value,'$.value.time') IS NULL
    OR json_extract(g.value,'$.value.time') <=
      CASE WHEN m.direct=1 THEN m.delivered_time ELSE reminder.time END))`;
export const mailStateSelect = `SELECT m.*,(${previousMailExpression}) AS previous ${mailStateFrom}`;

// 일회성 우편 명령(inbox·ack 등)이 감시기·대시보드가 만들어 둔 보기를 읽기 전용으로 본다. 만들거나 고치지 않으므로 조회 캐시의
// 쓰기 잠금을 잡지도 기다리지도 않는다. 원장과 맞는지 확인하지 못하면 모두 null이고, 부르는 쪽이 원장을 직접 읽는다
// (우편을 빠뜨리는 것보다 느린 것이 낫다).
// 데이터가 10배면? 행 번호 합 확인(색인만 훑는다)과 우편 수 세기가 10배고, 편지 원문은 고른 것만 읽는다.
const LEGACY = 'ledger.jsonl';
const TAIL_MAX = 1000;
// 우편함 계산이 읽지 않는 원장 줄. 여기 없는 종류가 보기 뒤에 하나라도 붙었으면 목록은 보기를 쓰지 않는다.
const UNREAD_KINDS = ['watch-cycle', 'watch-scope', 'watch-ai-request', 'watch-ai-call', 'watch-ai-report',
  'watch-ai-retired', 'watch-ai-delivery', 'watch-mail-held', 'alert', 'hierarchy-loaded', 'autopilot-note'];

// 보기가 지금 원장의 앞부분을 그대로 담고 있으면 그 뒤에 붙은 원장 줄, 아니면 null.
function rowsAfterView(home, cache, source) {
  const pragma = (db, name) => db.prepare(`PRAGMA ${name}`).get()[name];
  if (pragma(cache, 'user_version') !== LEDGER_VIEW_VERSION || metaGet(cache, 'identity') !== databaseIdentity(home) ||
    metaGet(cache, 'legacyBad') || metaGet(cache, 'mailboxError') ||
    metaGet(cache, 'sourceSchema') !== String(pragma(source, 'schema_version'))) return null;
  // 원장 줄은 이 두 보호 장치 때문에 고치거나 지울 수 없다. 지웠다 다시 만들면 schema_version이 달라진다.
  // 보호 장치를 거치지 않는 덮어쓰기(INSERT OR REPLACE)는 새 행 번호를 받으므로 합이 달라진다.
  const guards = source.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type='trigger' AND tbl_name='events'
    AND name IN ('events_no_update','events_no_delete') AND sql LIKE '%RAISE(ABORT,%'`).get().n;
  if (guards !== 2) return null;
  const saved = cache.prepare(`SELECT seq,hash,rowid_sum+(SELECT COALESCE(sum(p.rowid_sum),0)
    FROM prefix_checkpoints p WHERE p.stream=c.stream) AS sum FROM cursors c WHERE stream=?`);
  const actual = source.prepare('SELECT COALESCE(sum(rowid),0) AS sum FROM events WHERE stream=? AND seq<=?');
  const payload = source.prepare('SELECT payload FROM events WHERE stream=? AND seq=?');
  const added = source.prepare('SELECT stream,seq,payload FROM events WHERE stream=? AND seq>? ORDER BY seq LIMIT ?');
  const tail = [];
  for (const stream of [LEGACY, ...Object.values(ledgerStreams)]) {
    const cursor = saved.get(stream);
    if (!cursor || cursor.sum !== actual.get(stream, cursor.seq).sum) return null;
    const last = payload.get(stream, cursor.seq)?.payload;
    if (cursor.seq && (last === undefined || createHash('sha256').update(last).digest('hex') !== cursor.hash)) return null;
    const rows = added.all(stream, cursor.seq, TAIL_MAX + 1);
    if (rows.length > TAIL_MAX || rows.length && stream === LEGACY) return null;
    tail.push(...rows);
  }
  return tail;
}

// 우편 상태가 보기의 원장 위치까지 모두 적용됐는가. 뒤에 이 영역의 줄이 없으면 위치가 뒤여도 같은 상태다.
function appliedMail(cache, store) {
  const meta = store.metadata();
  return meta?.version === MAIL_VIEW_VERSION && meta.generation === metaGet(cache, 'generation') &&
    meta.actors === mailActors() && Number.isSafeInteger(meta.position) &&
    !store.prepare('SELECT 1 FROM views WHERE domain=? AND position>? LIMIT 1').get(store.viewDomain, meta.position) &&
    store.prepare('SELECT count(*) AS n FROM mail_current WHERE domain=?').get(store.scope).n === meta.count;
}

// read(store, unaffected)의 값. unaffected(needs)는 보기 뒤에 붙은 줄이 모두 무관한가(ledger-delta.mjs)다.
function readCurrentView(home, read) {
  let cache;
  try {
    const file = ledgerViewPath(home);
    if (storageMode(home) === 'none' ||
      [path.dirname(file), file].some(at => fs.lstatSync(at).isSymbolicLink())) return null;
    cache = new DatabaseSync(file, {readOnly: true});
    cache.exec('BEGIN');
    metaGet(cache, 'generation'); // 보기의 시점을 먼저 고정한다. 원장이 앞서는 것은 붙은 줄로 가린다.
    return storageSnapshot(home, source => {
      const tail = rowsAfterView(home, cache, source);
      if (!tail) return null;
      // 대시보드는 'mailbox' 영역을, 감시기는 통합 영역을 갱신한다. 편지 상태는 둘이 같다.
      const store = ['mailbox', null].map(domain => createMailViewStore(cache, source, domain))
        .find(found => appliedMail(cache, found));
      return store ? read(store, needs => rowsAffect(tail, {db: source}, needs) === false) : null;
    });
  } catch { return null; } finally { cache?.close(); }
}

// 한 역할이 받은(sent면 보낸) 편지를 저장 순서대로. wanted는 편지 원문을 읽기 전에 상태 행으로 먼저 거른다.
export const currentMailLetters = (home, role, {sent = false, wanted = () => true} = {}) =>
  readCurrentView(home, (store, unaffected) => {
    if (!unaffected({only: UNREAD_KINDS})) return null;
    return store.prepare(`${mailStateSelect} WHERE m.domain=? AND m.${sent ? 'sender' : 'recipient'}_key=?
      ORDER BY m.position`).all(store.scope, store.key(role)).filter(wanted).map(row => storedMailLetter(store, row));
  });

// 우편 하나의 상태. 보기에 없거나 그 우편·담당에 닿는 줄이 붙었으면 null이다.
// 넣은 알림(watch-mail-reminder)만 붙었으면 previousGeneration이 뒤처질 수 있다. 읽음·취소·닫기는 그 값을 보지 않는다.
export const currentMailLetter = (home, mailId) => readCurrentView(home, (store, unaffected) => {
  const row = store.prepare(`${mailStateSelect} WHERE m.domain=? AND m.position=?`)
    .get(store.scope, store.ref('mail_ids', mailId) ?? null);
  const letter = row && storedMailLetter(store, row);
  return letter && unaffected({mails: [mailId, letter.digest]}) ? letter : null;
});
