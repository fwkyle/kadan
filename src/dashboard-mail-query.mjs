// Why: 우편 조건과 한 쪽만 SQL로 고르고, 본문 검색 파일은 DB snapshot 밖에서 읽는다.
import {withMailboxView, mailboxWaitingCount} from './mail-view.mjs';
import {mailMatchesText} from './dashboard-inbox.mjs';
import {storedMailLetter, mailStateSelect, mailStateFrom, mailStateJoins, previousMailExpression,
  decodeMailValue} from './mail-view-store.mjs';
import {pageQueryKey, decodePageCursor, encodePageCursor, invalidPageCursor} from './dashboard-page-cursor.mjs';
import {isUserActor, userActorNames} from './actors.mjs';

const SIZE = 50;
function filtersOf(url) {
  const p = url.searchParams;
  return {role:p.get('mailRole') || '', view:p.get('mailView') || 'all', reply:p.get('mailReply') || '',
    card:(p.get('mailCard') || '').trim(), text:(p.get('mailQ') || '').trim(),
    unread:p.get('mailUnread') || '', hideWatch:p.get('hideWatch') === '1',
    kind:(p.get('mailKind') || '').trim()};
}
function whereOf(store, filters) {
  const {role, view, reply, card, unread, hideWatch, kind} = filters;
  const clauses = ['m.domain=?'], params = [store.scope];
  // 세대·알림 표는 이전 세대를 가리는 조건에만 쓰인다. 수만 셀 때도 붙이면 우편마다 두 번씩 더 찾고 역할·답 상태 색인도
  // 쓰지 못한다(우편 4만 통 '감시 숨김' 실측 30ms → 5ms, 우편이 10배면 차이도 10배).
  const generations = unread === '1' || unread === 'previous';
  if (role) {
    // 사람 별칭(사람·사용자·@user·KADAN_USER_NAMES) 중 하나면 등록된 별칭 전체를 함께 조회한다.
    const keys = (isUserActor(role) ? [...new Set(userActorNames())] : [role]).map(name => store.key(name));
    const match = column => keys.length === 1 ? `${column}=?` : `${column} IN (${keys.map(() => '?').join(',')})`;
    if (view === 'received' || view === 'to-reply') {clauses.push(match('m.recipient_key'));params.push(...keys);}
    else if (view === 'sent' || view === 'waiting') {clauses.push(match('m.sender_key'));params.push(...keys);}
    else {
      clauses.push(`(${match('m.recipient_key')} OR ${match('m.sender_key')})`);params.push(...keys, ...keys);
    }
  }
  if (view === 'to-reply' || view === 'waiting') clauses.push("m.reply_status='waiting'");
  if (reply) {clauses.push('m.reply_status=?');params.push(reply);}
  if (generations) {
    clauses.push('m.read=0 AND m.notification=0', `(${previousMailExpression})=${unread === '1' ? 0 : 1}`);
  }
  if (hideWatch) clauses.push('m.by_watch=0');
  // 편지 종류는 send 사건 원문(source_rows.payload)에서 SQL로만 대조한다. 문자열이 아닌 값은 거른다.
  if (kind) {
    clauses.push(`EXISTS (SELECT 1 FROM source_rows r WHERE r.position=m.position
      AND json_type(r.payload,'$.mailKind')='text' AND json_extract(r.payload,'$.mailKind')=?)`);
    params.push(kind);
  }
  if (card) {
    clauses.push(`EXISTS (SELECT 1 FROM mail_cards c WHERE c.domain=m.domain AND c.position=m.position
      AND ${card.includes('/') ? 'c.card IN (?,?)' : 'c.short_id=?'})`);
    params.push(...(card.includes('/') ? [card, card.split('/').at(-1)] : [card]));
  }
  return {sql:clauses.join(' AND '), params, simple:clauses.length === 1,
    from:generations ? mailStateFrom : 'FROM mail_current m'};
}

function statistics(store) {
  const waiting = mailboxWaitingCount(store);
  // 통계가 없는 새 캐시에서도 전체 우편 대신 미확인 우편의 색인만 순회한다.
  const unread = store.prepare(`SELECT count(*) AS n,sum(${previousMailExpression}) AS previous
    FROM mail_current m INDEXED BY mail_read ${mailStateJoins}
    WHERE m.domain=? AND m.read=0 AND m.notification=0`).get(store.scope);
  const roles = store.prepare(`SELECT value FROM mail_role_counts WHERE domain=? ORDER BY first_rank`)
    .all(store.scope).map(row => decodeMailValue(row.value)).filter(Boolean).sort();
  return {waiting, unread:unread.n - (unread.previous ?? 0), previousGenerationUnread:unread.previous ?? 0, roles};
}

function context(store, info, url) {
  const filters = filtersOf(url), query = pageQueryKey(filters);
  let cursor = decodePageCursor(url.searchParams.get('mailCursor'));
  if (cursor && (!Number.isSafeInteger(cursor.state) || cursor.state < 0)) throw invalidPageCursor();
  // 상태 번호(state)만 다르면 위치를 버리지 않는다: 역할이 하나 켜질 때마다 읽던 쪽을 잃었다(12-26 F03).
  const reset = Boolean(cursor && (cursor.g !== info.mailGeneration || cursor.q !== query));
  if (reset) cursor = null;
  if (cursor && cursor.anchor > info.position) throw invalidPageCursor();
  return {filters, query, cursor, reset, info, anchor:cursor?.anchor ?? info.position,
    wanted:reset ? 1 : Math.max(1, Number.parseInt(url.searchParams.get('mailPage'), 10) || 1),
    edge:cursor?.edge ?? info.position + 1, ascending:cursor?.direction === 'after',
    where:store ? whereOf(store, filters) : null,
    statistics:store ? statistics(store) : {waiting:0, unread:0, previousGenerationUnread:0, roles:[]}};
}

// newer: 이 쪽보다 앞(최신 쪽)에 있는 통수. 상태가 바뀌면 앞쪽 통수가 50의 배수가 아닐 수 있어, 쪽 번호·전체 쪽 수·
// 앞뒤 커서를 커서에 적힌 번호가 아니라 실제 위치에서 센다. 앞쪽이 50의 배수면 ceil(total/50)과 같은 값이다.
function result(ctx, rows, total, newer) {
  const older = total - newer - rows.length;
  const page = Math.ceil(newer / SIZE) + 1, pages = page + Math.ceil(older / SIZE);
  const cursor = (edge, direction, page) => encodePageCursor({v:1, g:ctx.info.mailGeneration, q:ctx.query,
    anchor:ctx.anchor, edge, direction, page, state:ctx.info.mailStateVersion});
  return {...ctx.statistics, page, pages, total, pageSize:SIZE, cursorReset:ctx.reset,
    items:rows.map(row => row.mail),
    previousCursor:newer > 0 ? cursor(rows[0].position, 'after', page - 1) : null,
    nextCursor:older > 0 ? cursor(rows.at(-1).position, 'before', page + 1) : null};
}

function sqlPage(store, ctx) {
  if (!store) return result(ctx, [], 0, 0);
  const {where, anchor, ascending} = ctx;
  // 기준 범위의 총수와, 그중 position이 above보다 큰(최신) 통수.
  const count = above => {
    if (!where.simple) return store.prepare(`SELECT count(*) AS n,coalesce(sum(m.position>?),0) AS newer
      ${where.from} WHERE ${where.sql} AND m.position<=?`).get(above, ...where.params, anchor);
    const after = store.prepare('SELECT count(*) AS n FROM mail_current WHERE domain=? AND position>?');
    const late = after.get(store.scope, anchor).n;
    return {n:ctx.info.mailCount - late, newer:above >= anchor ? 0 : after.get(store.scope, above).n - late};
  };
  const read = (ascending, edge) => {
    const rows = store.prepare(`${mailStateSelect} WHERE ${where.sql}
      AND m.position<=? AND m.position${ascending ? '>' : '<'}?
      ORDER BY m.position ${ascending ? 'ASC' : 'DESC'} LIMIT ?`).all(...where.params, anchor, edge, SIZE);
    return ascending ? rows.reverse() : rows;
  };
  const finish = (rows, total, newer) =>
    result(ctx, rows.map(row => ({position:row.position, mail:storedMailLetter(store, row)})), total, newer);
  if (ctx.cursor) {
    let rows = read(ascending, ctx.edge);
    // 가던 쪽이 상태 변경으로 통째로 비었으면 경계의 반대쪽, 곧 가장 가까운 남은 쪽을 보인다.
    if (!rows.length) rows = read(!ascending, ctx.edge + (ascending ? 1 : -1));
    const {n, newer} = count(rows[0]?.position ?? anchor);
    return finish(rows, n, newer);
  }
  const total = count(anchor).n, page = Math.min(ctx.wanted, Math.max(1, Math.ceil(total / SIZE)));
  let edge = ctx.edge;
  if (page > 1) {
    let remaining = (page - 1) * SIZE;
    for (const row of store.prepare(`SELECT m.position ${where.from} WHERE ${where.sql}
      AND m.position<=? ORDER BY m.position DESC`).iterate(...where.params, anchor)) {
      edge = row.position;if (--remaining === 0) break;
    }
  }
  return finish(read(false, edge), total, (page - 1) * SIZE);
}

// 조회 캐시 없이 이미 읽은 편지 목록에서 한 쪽을 고른다(대체 경로 dashboard/mail.mjs). 커서 규칙은 sqlPage와 같다.
// 위치는 저장 순서의 번호(1부터)다. 원장은 뒤에만 붙으므로 같은 원장(generation)이면 같은 편지를 가리킨다.
export function listPage(all, url, {generation, matches}) {
  const ctx = context(null, {mailGeneration:generation, mailStateVersion:0, position:all.length}, url);
  const rows = all.map((mail, index) => ({position:index + 1, mail}))
    .filter(row => row.position <= ctx.anchor && matches(row.mail)).reverse();
  if (!ctx.cursor) {
    const start = (Math.min(ctx.wanted, Math.max(1, Math.ceil(rows.length / SIZE))) - 1) * SIZE;
    return result(ctx, rows.slice(start, start + SIZE), rows.length, start);
  }
  // 커서 경계보다 앞(최신)에 있는 통수. 가던 쪽이 통째로 비었으면 가장 가까운 남은 쪽을 보인다.
  const ahead = rows.filter(row => ctx.ascending ? row.position > ctx.edge : row.position >= ctx.edge).length;
  const start = ctx.ascending || ahead === rows.length ? Math.max(0, ahead - SIZE) : ahead;
  const end = ctx.ascending && ahead ? ahead : start + SIZE;
  return result(ctx, rows.slice(start, end), rows.length, start);
}

const sameState = (ctx, info) =>
  ctx.info.mailGeneration === info.mailGeneration && ctx.info.mailStateVersion === info.mailStateVersion;
const assertSameState = (ctx, info) => {
  if (!sameState(ctx, info)) throw new Error('검색 중 우편 상태가 바뀌었습니다. 다시 조회해 주세요');
};
// 데이터가 10배면? 검색 시간은 후보 통수에 비례해 10배가 되지만, 서버를 붙잡는 시간은 묶음 하나(256통)로 그대로다.
async function textPage(home, ctx, bodyOf) {
  let before = ctx.anchor + 1, total = 0, selected = [], tail = [], newer = 0;
  const head = [];
  const start = (ctx.wanted - 1) * SIZE;
  while (true) {
    const batch = withMailboxView(home, (store, info) => {
      assertSameState(ctx, info);
      if (!store) return [];
      const where = whereOf(store, ctx.filters);
      return store.prepare(`${mailStateSelect} WHERE ${where.sql} AND m.position<?
        ORDER BY m.position DESC LIMIT 256`).all(...where.params, before)
        .map(row => ({position:row.position, mail:storedMailLetter(store, row)}));
    });
    if (!batch.length) break;
    before = batch.at(-1).position;
    // 파일 검색은 트랜잭션을 닫은 뒤 실행한다. 선택/마지막 쪽 외의 과거 객체는 보관하지 않는다.
    for (const row of batch) {
      if (!mailMatchesText(row.mail, ctx.filters.text, bodyOf)) continue;
      if (head.length < SIZE) head.push(row);
      tail.push(row);if (tail.length > SIZE) tail.shift();
      if (ctx.cursor && !ctx.ascending && row.position >= ctx.edge) newer++;
      if (!ctx.cursor && total >= start && total < start + SIZE) selected.push(row);
      if (ctx.cursor && (ctx.ascending ? row.position > ctx.edge : row.position < ctx.edge)) {
        if (ctx.ascending) {selected.push(row);if (selected.length > SIZE) {selected.shift();newer++;}}
        else if (selected.length < SIZE) selected.push(row);
      }
      total++;
    }
    // 묶음마다 다른 요청에 양보한다. 그 사이 우편 상태가 바뀌면 다음 묶음의 assertSameState가 멈춘다.
    await new Promise(resolve => setImmediate(resolve));
  }
  if (!ctx.cursor) {
    newer = Math.min(start, Math.max(0, Math.ceil(total / SIZE) - 1) * SIZE);
    if (newer < start) selected = tail.slice(newer - total);
  } else if (!selected.length) {
    // SQL 쪽과 같은 규칙: 가던 쪽이 통째로 비었으면 가장 가까운 남은 쪽을 보인다.
    selected = ctx.ascending ? head : tail;newer = ctx.ascending ? 0 : total - tail.length;
  }
  return result(ctx, selected, total, newer);
}

// searches: 도는 내용 검색(부르는 판독기가 든다). 화면이 끊고 다시 물어도 같은 검색은 하나만 돈다.
export async function queryDashboardMail(home, url, {bodyOf, readCards, searches}) {
  let ctx, cards;
  const page = withMailboxView(home, (store, info) => {
    ctx = context(store, info, url);
    if (ctx.filters.text) return null;
    const value = sqlPage(store, ctx);cards = readCards();return value;
  });
  if (page) return {page, cards};
  const key = JSON.stringify([ctx.query, ctx.cursor, ctx.wanted, ctx.reset]), running = searches.get(key);
  // 시작 뒤 우편 상태가 바뀐 검색은 곧 오류로 끝나므로 합류하지 않는다. 새로 읽기(fresh)는 그 뒤에 온 편지도 봐야 한다.
  if (running && sameState(running.ctx, ctx.info) &&
    (!url.searchParams.has('fresh') || running.ctx.info.position === ctx.info.position)) return running.done;
  const search = async () => {
    const found = await textPage(home, ctx, bodyOf);
    return withMailboxView(home, (_store, info) => {assertSameState(ctx, info);return {page:found, cards:readCards()};});
  };
  const entry = {ctx, done:search()};
  searches.set(key, entry);
  try {return await entry.done;}
  finally {if (searches.get(key) === entry) searches.delete(key);}
}

export function queryDashboardMailBody(home, url, readCards) {
  return withMailboxView(home, (store) => {
    const row = store?.prepare(`${mailStateSelect} WHERE m.domain=? AND m.address=?
      ORDER BY m.position LIMIT 1`).get(store.scope, store.key(url.searchParams.get('id')));
    if (!row) throw Object.assign(new Error('편지를 찾을 수 없습니다'), {status:404});
    return {mail:storedMailLetter(store, row), cards:readCards()};
  });
}
