import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {dashboardFixture} from './helpers/dashboard-fixture.mjs';
import {appendLedger, saveMailBody} from '../src/ledger.mjs';
import {transaction} from '../src/storage.mjs';
import {dashboardData} from '../src/dashboard-api.mjs';
import {createDashboardMailReader} from '../src/dashboard-mail-reader.mjs';
import {createWallServer} from '../src/wall.mjs';
import {stopChild} from './helpers/child-cleanup.mjs';
import {probeDuring, startWall} from './helpers/wall-probe.mjs';

const urlOf = query => new URL('http://local/api/dashboard/mail?' + (query ?? ''));
// 본문을 읽는 순간 DB 묶음이 열려 있었는지 적어 두고, 조회가 끝난 뒤 단언한다. 읽기 함수 안에서 단언하면
// 제품의 bodyOf·readMailBody가 그 예외를 삼켜 시험이 통과해 버린다(KDN-TODO-571).
function bodyReads() {
  const databases = new Set(), reads = [];
  return {databases,
    record:file => reads.push({file:path.basename(String(file)),
      open:[...databases].filter(db => db.isOpen).map(db => db.isTransaction)}),
    check:label => {
      assert.ok(databases.size > 0, `${label}: 지켜본 DB 연결이 없다`);
      for (const db of databases) assert.equal(typeof db.isOpen, 'boolean', label);
      assert.ok(reads.length > 0, `${label}: 본문을 읽지 않았다`);
      assert.deepEqual(reads.filter(read => read.open.some(state => state !== false)), [], `${label} 때 열린 DB snapshot`);
    }};
}
const content = value => Object.fromEntries(Object.entries(value)
  .filter(([key]) => !['collectedAt', 'runtime', 'cursorReset', 'nextCursor', 'previousCursor'].includes(key)));
function fixture() {
  const f = dashboardFixture({count:3});
  saveMailBody('body-a', '검색 전용 원문 Alpha BETA', f.home);
  transaction(f.home, () => {
    for (let i = 0; i < 161; i++) appendLedger({kind:'send', mailId:`mail-${i}`,
      t:'2026-01-01T00:00:00Z', role:`fixture-${i % 3}`, by:i % 4 ? 'fixture-lead' : 'watch',
      taskId:i % 2 ? 'card-1' : 'card-2', executionKey:i % 2 ? 'demo/card-1' : 'demo/card-2',
      workKey:'demo/dashboard', preview:i % 2 ? `미리보기 ${i}` : '', digest:i % 5 ? 'absent' : 'body-a',
      expectReply:i % 3 === 0, deliveredRead:i % 4 === 0}, f.home);
    appendLedger({kind:'mail-read', mailId:'mail-3', role:'fixture-0', by:'fixture-0'}, f.home);
    appendLedger({kind:'mail-cancel', mailId:'mail-6', role:'fixture-0', by:'fixture-lead'}, f.home);
    appendLedger({kind:'mail-resolve', mailId:'mail-9', role:'fixture-0', by:'fixture-0', mode:'manual', reason:'정리'}, f.home);
    appendLedger({kind:'mail-resolve', mailId:'mail-12', role:'fixture-0', by:'fixture-lead', mode:'work-close',
      workKey:'demo/dashboard', workAction:'complete', reason:'업무 완료로 자동 닫힘'}, f.home);
    appendLedger({kind:'handover', phase:'transferred', from:'fixture-2', to:'fixture-next', handoverId:'h'}, f.home);
    appendLedger({kind:'start', role:'fixture-0', session:'kadan-fixture-0', panePid:1}, f.home);
    appendLedger({kind:'start', role:'fixture-0', session:'kadan-fixture-0', panePid:2}, f.home);
  });
  return {...f, read:createDashboardMailReader(f.home)};
}

test('조건·숫자 쪽·통계·역할·원문/대소문자 검색이 기존 화면과 같다', async () => {
  const f = fixture(), snapshot = f.snapshot();
  const cases = ['', 'mailPage=2', 'mailPage=999', 'mailView=waiting', 'mailView=to-reply',
    'mailRole=fixture-next', 'mailRole=fixture-0&mailView=received', 'mailRole=fixture-lead&mailView=sent',
    'mailReply=cancelled', 'mailReply=resolved', 'mailUnread=1', 'mailUnread=previous', 'hideWatch=1',
    'mailCard=card-1', 'mailCard=demo/card-1', 'mailCard=demo/dashboard', 'mailCard=other/card-1',
    'mailQ=beta', 'mailQ=미리보기', 'mailQ=fixture', 'mailQ=fixture&mailPage=999',
    'mailQ=beta&mailUnread=1', 'mailView=unknown', "mailRole=' OR 1=1 --"];
  for (const query of cases) assert.deepEqual(content(await f.read(urlOf(query))),
    content(dashboardData(snapshot, urlOf(query))), query);
});

test('새 우편은 쪽 사이에 끼지 않으며 기존 우편의 상태만 바뀌면 보던 쪽에서 최신 상태를 읽는다', async () => {
  const f = fixture(), first = await f.read(urlOf());
  appendLedger({kind:'send', mailId:'new', role:'fixture-new', by:'fixture-lead'}, f.home);
  const url = urlOf();url.searchParams.set('mailCursor', first.nextCursor);
  const second = await f.read(url);assert.equal(second.page, 2);assert.equal(second.total, first.total);
  const back = urlOf();back.searchParams.set('mailCursor', second.previousCursor);
  assert.deepEqual((await f.read(back)).items, first.items);
  appendLedger({kind:'mail-read', mailId:'mail-1', role:'fixture-1', by:'fixture-1'}, f.home);
  const updated = await f.read(url);
  assert.equal(updated.cursorReset, false);assert.equal(updated.page, 2);
  assert.deepEqual(updated.items.map(m => m.mailId), second.items.map(m => m.mailId));
  // 역할 시작·종료도 상태 번호만 올린다. 보던 쪽의 편지에는 최신 읽음 상태가 실린다.
  const target = second.items.find(m => m.read === false);
  assert.ok(target, '읽음 기록이 없는 편지가 2쪽에 있어야 한다');
  appendLedger({kind:'mail-read', mailId:target.mailId, role:target.currentRecipient || target.role,
    by:target.currentRecipient || target.role}, f.home);
  appendLedger({kind:'start', role:'fixture-other', session:'kadan-fixture-other', panePid:9}, f.home);
  appendLedger({kind:'stop', role:'fixture-other', session:'kadan-fixture-other'}, f.home);
  const latest = await f.read(url);
  assert.equal(latest.cursorReset, false);assert.equal(latest.page, 2);
  assert.equal(latest.items.find(m => m.mailId === target.mailId).read, true);
  const changed = urlOf('mailRole=fixture-next');changed.searchParams.set('mailCursor', first.nextCursor);
  assert.equal((await f.read(changed)).cursorReset, true);
  await assert.rejects(async () => f.read(urlOf('mailCursor=bad')), error => error.status === 400);
});

// ---- 12-26 F03: 상태만 바뀐 커서 ----
const withCursor = (query, cursor) => {
  const url = urlOf(query);url.searchParams.set('mailCursor', cursor);return url;
};
const ids = page => page.items.map(m => m.mailId);
// 조건에 맞는 전체 목록(최신 순). 커서 없이 숫자 쪽만으로 읽는다.
async function whole(f, query) {
  const all = [];
  for (let n = 1, pages = 1; n <= pages; n++) {
    const page = await f.read(urlOf(`${query}&mailPage=${n}`));all.push(...ids(page));pages = page.pages;
  }
  return all;
}
// 쪽 번호·전체 쪽 수·앞뒤 커서가 실제 목록에서 센 값과 같은지 본다.
function checkPlace(page, all, label) {
  const ahead = page.items.length ? all.indexOf(page.items[0].mailId) : 0;
  assert.ok(ahead >= 0, `${label}: 조건에 맞는 편지만 나온다`);
  assert.deepEqual(ids(page), all.slice(ahead, ahead + page.items.length), `${label}: 사이가 비지 않는다`);
  const behind = all.length - ahead - page.items.length;
  assert.equal(page.total, all.length, `${label}: 총수`);
  assert.equal(page.page, Math.ceil(ahead / 50) + 1, `${label}: 쪽 번호`);
  assert.equal(page.pages, page.page + Math.ceil(behind / 50), `${label}: 전체 쪽 수`);
  assert.equal(page.previousCursor === null, ahead === 0, `${label}: 이전 커서`);
  assert.equal(page.nextCursor === null, behind === 0, `${label}: 다음 커서`);
}
// 지금 쪽에서 앞뒤 끝까지 걸으면 겹치거나 빠지는 편지 없이 전체 목록이 된다.
async function walk(f, query, from, all, label) {
  const seen = ids(from);
  for (const [key, step] of [['nextCursor', 1], ['previousCursor', -1]]) {
    let page = from;
    while (page[key]) {
      const moved = await f.read(withCursor(query, page[key]));
      checkPlace(moved, all, `${label} ${key}`);
      assert.equal(moved.page, page.page + step, `${label}: 번호는 1씩 움직인다`);
      if (step > 0) seen.push(...ids(moved));else seen.unshift(...ids(moved));
      page = moved;
    }
    if (step > 0) assert.equal(page.page, page.pages, `${label}: 마지막 쪽`);
    else assert.equal(page.page, 1, `${label}: 첫 쪽`);
  }
  assert.deepEqual(seen, all, `${label}: 겹침·빠짐 없음`);
}
function stateFixture() {
  const f = dashboardFixture({count:2});
  transaction(f.home, () => {
    for (const role of ['state-0', 'state-1', 'state-2'])
      appendLedger({kind:'start', role, session:`kadan-${role}`, panePid:1}, f.home);
    for (let i = 0; i < 390; i++) appendLedger({kind:'send', mailId:`s-${i}`, t:'2026-01-01T00:00:00Z',
      role:`state-${i % 3}`, by:'state-lead', preview:`상태 시험 ${i}`, digest:'absent', expectReply:true}, f.home);
  });
  return {...f, read:createDashboardMailReader(f.home)};
}
const act = (f, list, kind) => transaction(f.home, () => {
  for (const i of list) appendLedger({kind, mailId:`s-${i}`, role:`state-${i % 3}`,
    by:kind === 'mail-read' ? `state-${i % 3}` : 'state-lead'}, f.home);
});
const range = (from, to) => Array.from({length:to - from}, (_, i) => from + i);
const changes = {
  '무관한 역할 시작': f => appendLedger({kind:'start', role:'bystander', session:'kadan-bystander', panePid:7}, f.home),
  '세대 교체': f => appendLedger({kind:'start', role:'state-0', session:'kadan-state-0', panePid:2}, f.home),
  '앞쪽 읽음': f => act(f, range(300, 390), 'mail-read'),
  '드문드문 읽음': f => act(f, range(0, 390).filter(i => i % 7 < 3), 'mail-read'),
  '뒤쪽 읽음': f => act(f, range(0, 200), 'mail-read'),
  '앞쪽 질문 취소': f => act(f, range(250, 390), 'mail-cancel'),
  '뒤쪽 질문 취소': f => act(f, range(0, 260), 'mail-cancel'),
  '전부 읽고 취소': f => {act(f, range(0, 390), 'mail-read');act(f, range(0, 390), 'mail-cancel');},
  '받는 역할 인계': f => appendLedger({kind:'handover', phase:'transferred', from:'state-1', to:'state-2',
    handoverId:'h-state'}, f.home),
};
for (const [name, change] of Object.entries(changes)) {
  test(`F03 상태만 바뀐 커서는 쪽 번호·이동이 실제 목록과 맞는다: ${name}`, async () => {
    const f = stateFixture(), held = [];
    const filters = ['', 'mailUnread=1', 'mailUnread=previous', 'mailView=waiting', 'mailReply=waiting',
      'mailRole=state-0&mailView=to-reply', 'mailRole=state-1', 'mailRole=state-2', 'mailRole=state-lead&mailView=waiting'];
    // 본문 검색(mailQ)은 다른 경로라 같은 조건을 한 번 더 본다. '상태 시험'은 모든 편지의 미리보기에 있다.
    for (const query of [...filters, ...filters.map(q => `${q}&mailQ=상태 시험`)]) {
      let page = await f.read(urlOf(query));
      while (page.nextCursor) {
        held.push([query, 'next', page.nextCursor]);
        page = await f.read(withCursor(query, page.nextCursor));
        held.push([query, 'previous', page.previousCursor]);
      }
    }
    assert.ok(held.length > 60, `쥐고 있던 커서 ${held.length}개`);
    change(f);
    const lists = new Map();
    for (const [index, [query, direction, cursor]] of held.entries()) {
      if (!lists.has(query)) lists.set(query, await whole(f, query));
      const all = lists.get(query), label = `${name} / ${query} / ${direction} ${index}`;
      const page = await f.read(withCursor(query, cursor));
      assert.equal(page.cursorReset, false, label);
      assert.equal(page.items.length > 0, all.length > 0, `${label}: 남은 편지가 있으면 빈 쪽을 주지 않는다`);
      checkPlace(page, all, label);
      if (index % 4 === 0) await walk(f, query, page, all, label);
    }
  });
}

// 조회 캐시를 쓰지 않는 대체 목록(dashboard/mail.mjs mailData)도 같은 커서 규칙을 따른다(KDN-TODO-568).
const fallback = f => async url => dashboardData(f.snapshot(), url);
const place = page => ({ids:ids(page), page:page.page, pages:page.pages, total:page.total, reset:page.cursorReset,
  next:Boolean(page.nextCursor), previous:Boolean(page.previousCursor)});
test('대체 목록의 커서 이동은 상태가 바뀐 뒤에도 조회 캐시 목록과 같은 쪽을 준다', async () => {
  for (const [name, change] of [['그대로', () => {}], ...Object.entries(changes)]) {
    const f = stateFixture(), plain = fallback(f), held = [];
    for (const query of ['', 'mailUnread=1', 'mailRole=state-0&mailView=to-reply', 'mailRole=state-lead&mailView=waiting']) {
      let a = await f.read(urlOf(query)), b = await plain(urlOf(query));
      assert.deepEqual(place(b), place(a), `${name} ${query} 첫 쪽`);
      while (a.nextCursor) {
        const from = [a.nextCursor, b.nextCursor];
        [a, b] = [await f.read(withCursor(query, from[0])), await plain(withCursor(query, from[1]))];
        assert.deepEqual(place(b), place(a), `${name} ${query}`);
        held.push([query, ...from], [query, a.previousCursor, b.previousCursor]);
      }
    }
    assert.ok(held.length > 20);
    change(f);
    appendLedger({kind:'send', mailId:'later', role:'state-0', by:'state-lead', digest:'absent'}, f.home);
    for (const [index, [query, sql, list]] of held.entries()) {
      const [a, b] = [await f.read(withCursor(query, sql)), await plain(withCursor(query, list))];
      assert.deepEqual(place(b), place(a), `${name} ${query} ${index}`);
    }
  }
});

test('대체 목록도 손댄 커서는 400이고 조건·원장이 바뀌면 첫 쪽으로 돌아간다', async () => {
  const f = stateFixture(), plain = fallback(f), first = await plain(urlOf());
  await assert.rejects(plain(withCursor('', 'bad')), error => error.status === 400);
  const parts = JSON.parse(Buffer.from(first.nextCursor, 'base64url').toString('utf8'));
  const forged = change => withCursor('', Buffer.from(JSON.stringify({...parts, ...change})).toString('base64url'));
  for (const change of [{state:-1}, {anchor:parts.anchor + 1_000_000}, {edge:0}]) {
    await assert.rejects(plain(forged(change)), error => error.status === 400, JSON.stringify(change));
  }
  for (const url of [withCursor('mailRole=state-1', first.nextCursor), forged({g:'other'}),
    withCursor('', (await f.read(urlOf())).nextCursor)]) {
    const page = await plain(url);
    assert.equal(page.cursorReset, true);assert.equal(page.page, 1);
  }
  assert.equal((await plain(urlOf('mailQ=없는 글'))).nextCursor, null);
});

test('F03 읽어서 빠지는 목록을 넘겨도 다음 쪽 편지를 건너뛰지 않는다', async () => {
  for (const extra of ['', '&mailQ=상태 시험']) {
    const f = stateFixture(), query = 'mailUnread=1' + extra, all = await whole(f, query);
    const first = await f.read(urlOf(query));
    act(f, range(360, 390), 'mail-read'); // 1쪽에서 30통을 읽음
    const second = await f.read(withCursor(query, first.nextCursor));
    assert.deepEqual(ids(second), all.slice(50, 100));
    assert.equal(second.page, 2);assert.equal(second.total, all.length - 30);
    const back = await f.read(withCursor(query, second.previousCursor));
    assert.deepEqual(ids(back), all.slice(30, 50), '앞쪽에 남은 20통만');
    assert.equal(back.page, 1);assert.equal(back.previousCursor, null);
  }
});

test('F03 보던 쪽이 통째로 비면 가장 가까운 남은 쪽을 보인다', async () => {
  for (const extra of ['', '&mailQ=상태 시험']) {
    const f = stateFixture(), query = 'mailRole=state-lead&mailView=waiting' + extra;
    const first = await f.read(urlOf(query)), second = await f.read(withCursor(query, first.nextCursor));
    act(f, range(0, 300), 'mail-cancel'); // 2쪽 중간부터 뒤가 모두 빠져 3쪽이 없어진다
    const left = await whole(f, query);
    assert.ok(left.length > 50 && left.length < 100, `남은 ${left.length}통`);
    const gone = await f.read(withCursor(query, second.nextCursor));
    assert.deepEqual(ids(gone), left.slice(-50), '뒤쪽이 없으면 남은 마지막 편지들');
    assert.equal(gone.page, gone.pages);assert.equal(gone.nextCursor, null);
    const g = stateFixture();
    const one = await g.read(urlOf(query)), two = await g.read(withCursor(query, one.nextCursor));
    act(g, range(290, 390), 'mail-cancel'); // 1쪽과 2쪽이 모두 빠진다
    const top = await g.read(withCursor(query, two.previousCursor)), rest = await whole(g, query);
    assert.deepEqual(ids(top), rest.slice(0, 50), '앞쪽이 없으면 남은 첫 편지들');
    assert.equal(top.page, 1);assert.equal(top.previousCursor, null);
  }
});

test('F03 손댄 커서는 400이고 조회 세대·조건이 바뀌면 첫 쪽으로 돌아간다', async () => {
  const f = stateFixture(), first = await f.read(urlOf());
  const parts = JSON.parse(Buffer.from(first.nextCursor, 'base64url').toString('utf8'));
  const forged = change => withCursor('', Buffer.from(JSON.stringify({...parts, ...change})).toString('base64url'));
  for (const change of [{state:-1}, {state:'1'}, {state:1.5}, {state:null}, {state:undefined},
    {anchor:parts.anchor + 1_000_000}, {edge:parts.anchor + 2}, {edge:0}, {page:0}, {page:1.5}, {direction:'up'}, {v:2}]) {
    await assert.rejects(async () => f.read(forged(change)), error => error.status === 400, JSON.stringify(change));
  }
  // 커서의 쪽 번호는 믿지 않고 실제 위치에서 센다.
  assert.equal((await f.read(forged({page:9}))).page, 2);
  for (const url of [forged({g:'다른-세대'}), withCursor('mailUnread=1', first.nextCursor)]) {
    const reset = await f.read(url);
    assert.equal(reset.cursorReset, true);assert.equal(reset.page, 1);
    assert.deepEqual(ids(reset), ids(await f.read(new URL(url.href.replace(/&?mailCursor=[^&]*/, '')))));
  }
});

test('본문 검색은 DB 밖에서 읽으며 커서 왕복과 빈 검색·숫자 마지막 쪽도 같다', async () => {
  const f = fixture();await f.read(urlOf());
  const original = fs.readFileSync, prepare = DatabaseSync.prototype.prepare, seen = bodyReads();
  DatabaseSync.prototype.prepare = function(sql) {seen.databases.add(this);return prepare.call(this, sql);};
  fs.readFileSync = function(file, ...rest) {
    if (String(file).endsWith('/mail/body-a.txt')) seen.record(file);
    return original.call(this, file, ...rest);
  };
  try {
    const first = await f.read(urlOf('mailQ=fixture'));
    const next = urlOf('mailQ=fixture');next.searchParams.set('mailCursor', first.nextCursor);
    const second = await f.read(next);assert.equal(second.page, 2);
    next.searchParams.set('mailCursor', second.previousCursor);assert.deepEqual((await f.read(next)).items, first.items);
    assert.equal((await f.read(urlOf('mailQ=not-found-anywhere'))).total, 0);
    assert.ok((await f.read(urlOf('mailQ=beta'))).total > 0);
  } finally {fs.readFileSync = original;DatabaseSync.prototype.prepare = prepare;}
  seen.check('본문 검색');
});

test('본문 단건·본문 없음·없는 주소와 HTTP 출처/방법/304 경계가 같다', async () => {
  const f = fixture(), body = new URL('http://local/api/dashboard/mail-body?id=fixture-letter');
  assert.deepEqual(content(await f.read(body)), content(dashboardData(f.snapshot(), body)));
  body.searchParams.set('id', 'mail-1');assert.equal((await f.read(body)).error, '본문 없음 또는 읽기 불가');
  body.searchParams.set('id', 'missing');await assert.rejects(async () => f.read(body), error => error.status === 404);
  let heavy = 0;
  const server = createWallServer(() => {heavy++;throw new Error('전체 수집 금지');}, {home:f.home, loadMail:f.read});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/dashboard/mail`;
  try {
    const first = await fetch(base);assert.equal(first.status, 200);await first.json();
    const cached = await fetch(base, {headers:{'if-none-match':first.headers.get('etag')}});
    assert.equal(cached.status, 304);
    const fresh = await fetch(base + '?fresh=1', {headers:{'if-none-match':first.headers.get('etag')}});
    assert.equal(fresh.status, 200);await fresh.json();
    assert.equal((await fetch(base, {headers:{origin:'https://bad.invalid'}})).status, 403);
    assert.equal((await fetch(base, {method:'POST'})).status, 405);
    assert.equal(heavy, 0);
  } finally {await new Promise(resolve => server.close(resolve));}
});

test('이전 세대를 가리지 않는 조건의 수 세기와 쪽 찾기는 세대·알림 표를 붙이지 않는다', async () => {
  const f = fixture();await f.read(urlOf());
  const prepare = DatabaseSync.prototype.prepare;
  const joined = async query => {
    const statements = [];
    DatabaseSync.prototype.prepare = function(sql) {statements.push(sql);return prepare.call(this, sql);};
    try {await f.read(urlOf(query));} finally {DatabaseSync.prototype.prepare = prepare;}
    const seeks = statements.filter(sql => /AS newer|SELECT m\.position FROM/.test(sql));
    assert.equal(seeks.length, 2, query);
    return seeks.filter(sql => sql.includes('mail_generation')).length;
  };
  for (const query of ['hideWatch=1', 'mailRole=fixture-lead', 'mailCard=card-1'])
    assert.equal(await joined(`${query}&mailPage=2`), 0, query);
  assert.equal(await joined('mailUnread=1&mailPage=2'), 2, '이전 세대를 가려야 하는 조건은 그대로 붙인다');
});

test('일반 첫 쪽은 과거 우편 본문을 모두 해석하거나 OFFSET으로 건너뛰지 않는다', async () => {
  const f = fixture();await f.read(urlOf());
  const statements = [], prepare = DatabaseSync.prototype.prepare, parse = JSON.parse;
  let decoded = 0;
  DatabaseSync.prototype.prepare = function(sql) {statements.push(sql);return prepare.call(this, sql);};
  JSON.parse = function(value, ...rest) {
    if (typeof value === 'string' && value.includes('"mailId":"mail-')) decoded++;
    return parse(value, ...rest);
  };
  try {await f.read(urlOf());} finally {DatabaseSync.prototype.prepare = prepare;JSON.parse = parse;}
  assert.equal(statements.some(sql => /\bOFFSET\b/i.test(sql)), false);
  assert.ok(decoded <= 52, `선택한 50건과 끝 지문만 읽어야 한다: ${decoded}`);
});

test('본문 검색 중 상태가 바뀌면 서로 다른 시점의 결과를 합치지 않는다', async () => {
  const f = fixture();await f.read(urlOf());
  const original = fs.readFileSync;
  let changed = false;
  fs.readFileSync = function(file, ...rest) {
    if (!changed && String(file).endsWith('/mail/body-a.txt')) {
      changed = true;
      appendLedger({kind:'mail-read', mailId:'mail-1', role:'fixture-1', by:'fixture-1'}, f.home);
    }
    return original.call(this, file, ...rest);
  };
  try {await assert.rejects(async () => f.read(urlOf('mailQ=beta')), /검색 중 우편 상태가 바뀌었습니다/);}
  finally {fs.readFileSync = original;}
  assert.equal(changed, true);
});

// ---- 12-26 F11: 내용 검색은 256통 묶음마다 다른 요청에 양보한다 ----
function searchFixture(count = 700) {
  const f = dashboardFixture({count:2});
  saveMailBody('body-search', `${'본문 채우기 '.repeat(200)} Needle`, f.home);
  transaction(f.home, () => {
    for (let i = 0; i < count; i++) appendLedger({kind:'send', mailId:`q-${i}`, t:'2026-01-01T00:00:00Z',
      role:`search-${i % 3}`, by:'search-lead', preview:`검색 시험 ${i}`, digest:i % 3 ? 'body-search' : 'absent',
      expectReply:i % 4 === 0}, f.home);
  });
  return {...f, read:createDashboardMailReader(f.home)};
}
// 본문 파일을 연 횟수. 검색이 몇 번 돌았는지 센다.
function countBodies() {
  const original = fs.readFileSync, seen = {count:0};
  fs.readFileSync = function(file, ...rest) {
    if (String(file).endsWith('/mail/body-search.txt')) seen.count++;
    return original.call(this, file, ...rest);
  };
  return Object.assign(seen, {restore:() => {fs.readFileSync = original;}});
}

test('F11 내용 검색은 묶음마다 이벤트 루프에 양보하고 결과는 기존 화면과 같다', async () => {
  const f = searchFixture();
  let turns = 0, running = true;
  const tick = () => {if (running) {turns++;setImmediate(tick);}};
  setImmediate(tick);
  await f.read(urlOf('mailQ=needle'));running = false;
  assert.ok(turns >= 2, `검색 중 이벤트 루프 ${turns}회(후보 700통 = 묶음 3개)`);
  const snapshot = f.snapshot();
  for (const query of ['mailQ=needle', 'mailQ=needle&mailPage=2', 'mailQ=needle&mailPage=10', 'mailQ=needle&mailPage=999',
    'mailQ=검색 시험&mailView=waiting', 'mailQ=NEEDLE&mailRole=search-1', 'mailQ=없는 말']) {
    assert.deepEqual(content(await f.read(urlOf(query))), content(dashboardData(snapshot, urlOf(query))), query);
  }
});

test('F11 양보하는 사이 기존 우편 상태가 바뀌면 오류이고, 새 편지만 오면 시작할 때의 범위로 끝난다', async () => {
  for (const change of [
    f => appendLedger({kind:'mail-read', mailId:'q-1', role:'search-1', by:'search-1'}, f.home),
    f => appendLedger({kind:'start', role:'search-9', session:'kadan-search-9', panePid:3}, f.home),
  ]) {
    const f = searchFixture();await f.read(urlOf());
    const search = (async () => f.read(urlOf('mailQ=needle')))(); // 첫 묶음까지만 돌고 양보한 상태
    change(f);
    await assert.rejects(search, /검색 중 우편 상태가 바뀌었습니다/);
    assert.ok((await f.read(urlOf('mailQ=needle'))).total > 0, '다시 조회하면 새 상태로 답한다');
  }
  const f = searchFixture(), before = await f.read(urlOf('mailQ=needle'));
  const search = f.read(urlOf('mailQ=needle'));
  appendLedger({kind:'send', mailId:'q-new', role:'search-1', by:'search-lead', digest:'body-search', preview:'새 편지'}, f.home);
  assert.deepEqual(ids(await search), ids(before));
  assert.equal((await f.read(urlOf('mailQ=needle'))).total, before.total + 1);
});

test('F11 같은 검색이 겹치면 도는 검색 하나를 같이 기다리고 끝나면 새로 읽는다', async () => {
  const f = searchFixture(), bodies = countBodies();
  try {
    await f.read(urlOf('mailQ=needle'));
    const once = bodies.count;bodies.count = 0;
    const same = await Promise.all([1, 2, 3].map(() => f.read(urlOf('mailQ=needle'))));
    assert.equal(bodies.count, once, '세 요청이 본문을 한 번만 훑는다');
    assert.deepEqual(same.map(content), [same[0], same[0], same[0]].map(content));
    bodies.count = 0;await f.read(urlOf('mailQ=needle'));
    assert.equal(bodies.count, once, '끝난 검색은 재사용하지 않는다');
    // 다른 쪽·다른 말은 같은 검색이 아니다.
    const [first, second] = await Promise.all([f.read(urlOf('mailQ=needle')), f.read(urlOf('mailQ=needle&mailPage=2'))]);
    assert.equal(first.page, 1);assert.equal(second.page, 2);
    // 도는 사이 상태가 바뀌면 옛 검색은 곧 오류로 끝난다. 그 뒤에 온 요청은 합류하지 않고 새 상태로 답한다.
    const old = assert.rejects(f.read(urlOf('mailQ=needle')), /검색 중 우편 상태가 바뀌었습니다/);
    appendLedger({kind:'mail-read', mailId:'q-1', role:'search-1', by:'search-1'}, f.home);
    assert.equal((await f.read(urlOf('mailQ=needle'))).total, first.total);await old;
    // 새로 읽기(fresh)는 그 사이 온 편지를 빠뜨리지 않는다.
    const running = f.read(urlOf('mailQ=needle'));
    appendLedger({kind:'send', mailId:'q-new', role:'search-1', by:'search-lead', digest:'body-search', preview:'새 편지'}, f.home);
    assert.equal((await f.read(urlOf('mailQ=needle&fresh=1'))).total, first.total + 1);
    assert.equal((await running).total, first.total);
  } finally {bodies.restore();}
});

test('F11 화면이 끊고 같은 검색을 거듭 요청해도 검색이 쌓이지 않는다', async () => {
  const f = searchFixture(6000), bodies = countBodies();
  const server = createWallServer(() => {throw new Error('전체 수집 금지');}, {home:f.home, loadMail:f.read});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/dashboard/mail?mailQ=needle`;
  try {
    const plain = await (await fetch(url)).json(), once = bodies.count;
    bodies.count = 0;
    for (let i = 0; i < 5; i++) {
      const arrived = new Promise(resolve => server.once('request', resolve)), controller = new AbortController();
      const dropped = assert.rejects(fetch(url, {signal:controller.signal}), {name:'AbortError'});
      await arrived;controller.abort();await dropped;
    }
    const last = await fetch(url);assert.equal(last.status, 200);
    assert.deepEqual(content(await last.json()), content(plain));
    console.log(`# F11 끊긴 요청 5번 + 1번: 본문 ${bodies.count}회 / 검색 한 번 ${once}회`);
    assert.ok(bodies.count <= once * 2, `본문 ${bodies.count}회, 한 번 검색 ${once}회`);
  } finally {
    bodies.restore();server.closeAllConnections();await new Promise(resolve => server.close(resolve));
  }
});

test('F11 실제 서버에서 검색이 도는 동안 가벼운 조회는 검색이 끝나기를 기다리지 않는다', async () => {
  const f = searchFixture(9000);
  const wall = await startWall(f.home);
  try {
    assert.notEqual(wall.port, 8790);
    const search = async () => {
      const response = await fetch(`${wall.base}/api/dashboard/mail?mailQ=needle`);
      return {status:response.status, body:await response.json()};
    };
    assert.equal((await search()).body.total, 6000); // 조회 DB 첫 생성은 재지 않는다
    const out = await probeDuring(wall.base, search);
    console.log(`# F11 검색 ${Math.round(out.ms)}ms, 가벼운 조회 최장 ${Math.round(out.longest)}ms (${out.probes}회)`);
    assert.equal(out.value.status, 200);
    // 막히면 검색 앞뒤로 한 번씩만 답한다. 양보하면 묶음(36개) 사이마다 답할 수 있다.
    assert.ok(out.probes >= 8, `검색 ${out.ms}ms 동안 가벼운 조회 ${out.probes}번, 최장 ${out.longest}ms`);
  } finally {await stopChild(wall.child);}
});

// 편지 종류(mailKind)·사람 별칭 조회. 종류가 있는 편지는 미리보기를 둬서 목록이 본문 파일을 열 이유가 없게 한다.
const kindOf = i => i % 7 === 0 ? 'request' : i % 7 === 3 ? 'decision' : i % 7 === 5 ? 1
  : i % 7 === 6 ? i % 2 === 1 : i % 11 === 0 ? undefined : 'report';
const humans = ['사람', '사용자', '@user', '시험-사람'];
function kindFixture() {
  const saved = process.env.KADAN_USER_NAMES;process.env.KADAN_USER_NAMES = '시험-사람';
  const f = fixture();
  saveMailBody('body-filtered-out', '거름에서 빠지는 편지 본문', f.home);
  const quick = spawnSync(process.execPath, ['-e', "const s=require('node:net').createServer();"
    + "s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>console.log(p));});"], {encoding:'utf8'});
  const closed = Number(quick.stdout);
  assert.ok(closed > 0 && closed !== 8790, `닫힌 포트: ${closed}`);
  fs.writeFileSync(path.join(f.home, 'quickstart.json'), JSON.stringify({port:closed}));
  transaction(f.home, () => {
    for (let i = 0; i < 140; i++) {
      const human = humans[i % 4], ai = `fixture-${i % 3}`, toHuman = i % 2 === 0, kind = kindOf(i);
      appendLedger({kind:'send', mailId:`kind-${i}`, t:'2026-01-02T00:00:00Z',
        role:toHuman ? human : ai, by:toHuman ? ai : human, preview:`종류 미리보기 ${i}`, digest:'body-a',
        expectReply:i % 5 === 0, ...(kind === undefined ? {} : {mailKind:kind})}, f.home);
    }
    // 종류 거름에서 빠지는 미리보기 없는 편지. mailKind=report 조회 중 이 본문은 열리면 안 된다.
    appendLedger({kind:'send', mailId:'kind-filtered-out', role:'fixture-0', by:'fixture-lead',
      preview:'', digest:'body-filtered-out', mailKind:'request'}, f.home);
    // 완료 사건이 만드는 자동 결과 통지(mailKind:'report')도 같은 SQL 거름에 잡혀야 한다.
    appendLedger({kind:'send', mailId:'kind-order', role:'fixture-worker', by:'fixture-lead',
      taskId:'kind-task', executionKey:'demo/kind-task', expectReply:true, preview:'발령'}, f.home);
    appendLedger({kind:'done', role:'fixture-worker', taskId:'kind-task', executionKey:'demo/kind-task',
      result:'ok'}, f.home);
  });
  return {...f, closed, restore() {
    if (saved === undefined) delete process.env.KADAN_USER_NAMES;else process.env.KADAN_USER_NAMES = saved;
  }};
}

test('mailKind 노출·거름과 사람 별칭 통합 조회가 SQL과 기존 화면에서 같다', async () => {
  const f = kindFixture();
  try {
    const snapshot = f.snapshot(), cases = ['mailKind=report', 'mailKind=request', 'mailKind=decision',
      'mailKind=', 'mailKind=%20', 'mailKind=none', 'mailKind=1', 'mailKind=true', "mailKind=' OR 1=1 --",
      'mailKind=report&mailPage=2', 'mailKind=report&mailPage=999', 'mailKind=report&hideWatch=1',
      'mailKind=report&mailQ=beta', 'mailKind=request&mailQ=종류', 'mailRole=@user&mailQ=beta',
      'mailRole=@user&mailView=received&mailKind=report'];
    for (const role of [...humans, 'fixture-0'])
      for (const view of ['all', 'received', 'sent', 'to-reply', 'waiting'])
        cases.push(`mailRole=${encodeURIComponent(role)}&mailView=${view}`);
    for (const query of cases) assert.deepEqual(content(await f.read(urlOf(query))),
      content(dashboardData(snapshot, urlOf(query))), query);
    const reports = [], all = [];
    for (let url = urlOf('mailKind=report'); ;) {
      const page = await f.read(url);reports.push(...page.items);if (!page.nextCursor) break;
      url = urlOf('mailKind=report');url.searchParams.set('mailCursor', page.nextCursor);
    }
    const expected = Array.from({length:140}, (_, i) => i).filter(i => kindOf(i) === 'report');
    assert.equal(reports.length, expected.length + 1);
    assert.ok(reports.every(m => m.mailKind === 'report'));
    assert.equal(reports.filter(m => m.completionTaskId === 'kind-task').length, 1, '자동 결과 통지');
    for (let url = urlOf(); ;) {
      const page = await f.read(url);all.push(...page.items);if (!page.nextCursor) break;
      url = urlOf();url.searchParams.set('mailCursor', page.nextCursor);
    }
    assert.ok(all.some(m => m.mailKind === null) && all.every(m => 'mailKind' in m));
    for (const query of ['mailKind=none', 'mailKind=1', 'mailKind=true', "mailKind=' OR 1=1 --"])
      assert.equal((await f.read(urlOf(query))).total, 0, query);
    const body = new URL('http://local/api/dashboard/mail-body?id=kind-1');
    assert.equal((await f.read(body)).mail.mailKind, 'report');
    assert.deepEqual(content(await f.read(body)), content(dashboardData(snapshot, body)));
    // 원장의 비문자열 mailKind(숫자 1·true·false)는 목록·단건, SQL·폴백 모두 null로 나간다.
    const fallback = [];
    for (let n = 1, pages = 1; n <= pages; n++) {
      const page = dashboardData(snapshot, urlOf(`mailPage=${n}`));fallback.push(...page.items);pages = page.pages;
    }
    assert.equal(fallback.length, all.length);
    for (const [id, raw] of [['kind-5', 1], ['kind-6', false], ['kind-13', true]]) {
      assert.equal(kindOf(Number(id.slice(5))), raw, id);
      const single = new URL(`http://local/api/dashboard/mail-body?id=${id}`);
      assert.equal((await f.read(single)).mail.mailKind, null, id);
      assert.equal(dashboardData(snapshot, single).mail.mailKind, null, id);
      assert.equal(all.find(m => m.mailId === id).mailKind, null, id);
      assert.equal(fallback.find(m => m.mailId === id).mailKind, null, id);
    }
    assert.ok([...all, ...fallback].every(m => m.mailKind === null || typeof m.mailKind === 'string'));
    for (const role of humans) {
      const page = await f.read(urlOf(`mailRole=${encodeURIComponent(role)}&mailView=received`));
      assert.equal(page.total, 70, role);
      assert.ok(page.items.every(m => humans.includes(m.currentRecipient || m.role)), role);
    }
    const combo = await f.read(urlOf('mailRole=@user&mailView=received&mailKind=report'));
    assert.equal(combo.total, expected.filter(i => i % 2 === 0).length);
    assert.equal((await f.read(urlOf('mailRole=fixture-0&mailView=received'))).items
      .some(m => humans.includes(m.currentRecipient || m.role)), false);
    const changed = urlOf('mailKind=request');
    changed.searchParams.set('mailCursor', (await f.read(urlOf('mailKind=report'))).nextCursor);
    const reset = await f.read(changed);assert.equal(reset.cursorReset, true);assert.equal(reset.page, 1);
  } finally {f.restore();}
});

test('종류 거름 단계는 본문을 열지 않고 한 쪽만 해석하며 선택 쪽 미리보기 채우기만 기존대로 연다', async () => {
  const f = kindFixture();
  try {
    await f.read(urlOf('mailKind=report'));
    const parse = JSON.parse, read = fs.readFileSync, prepare = DatabaseSync.prototype.prepare;
    const seen = bodyReads(), opened = [];
    let decoded = 0;
    // 특정 mailId 접두가 아니라 모든 send 원문 해석을 센다(UUID 자동 결과 통지 포함).
    JSON.parse = function(value, ...rest) {
      if (typeof value === 'string' && /"kind":"send"/.test(value)) decoded++;
      return parse(value, ...rest);
    };
    DatabaseSync.prototype.prepare = function(sql) {seen.databases.add(this);return prepare.call(this, sql);};
    fs.readFileSync = function(file, ...rest) {
      if (String(file).includes('/mail/')) {opened.push(path.basename(String(file)));seen.record(file);}
      return read.call(this, file, ...rest);
    };
    let page;
    try {page = await f.read(urlOf('mailKind=report'));}
    finally {JSON.parse = parse;fs.readFileSync = read;DatabaseSync.prototype.prepare = prepare;}
    seen.check('미리보기');
    assert.equal(page.items.length, 50);
    assert.equal(page.total, Array.from({length:140}, (_, i) => kindOf(i)).filter(k => k === 'report').length + 1);
    // 거름에서 빠진 편지 본문은 0회. 선택 쪽의 미리보기 없는 자동 결과 통지 1통만 DB를 닫은 뒤 연다.
    assert.equal(opened.filter(name => name === 'body-filtered-out.txt').length, 0);
    const notice = page.items.find(m => m.completionTaskId === 'kind-task');
    assert.ok(notice, '자동 결과 통지가 첫 쪽에 있어야 한다');
    assert.deepEqual(opened, [`${notice.digest}.txt`]);
    assert.ok(decoded >= page.items.length && decoded <= 52, `선택한 한 쪽과 끝 지문만 읽어야 한다: ${decoded}`);
    console.log(`# mailKind=report 단독: total=${page.total} decoded=${decoded} bodies=${opened.length}`);
  } finally {f.restore();}
});

test('종류·사람 별칭과 본문 검색을 함께 써도 본문 파일은 DB snapshot 밖에서 읽는다', async () => {
  const f = kindFixture();
  const original = fs.readFileSync, prepare = DatabaseSync.prototype.prepare, seen = bodyReads();
  try {
    await f.read(urlOf());
    DatabaseSync.prototype.prepare = function(sql) {seen.databases.add(this);return prepare.call(this, sql);};
    fs.readFileSync = function(file, ...rest) {
      if (String(file).endsWith('/mail/body-a.txt')) seen.record(file);
      return original.call(this, file, ...rest);
    };
    for (const query of ['mailKind=report&mailQ=beta', 'mailRole=@user&mailQ=beta',
      'mailRole=%40user&mailView=received&mailKind=report&mailQ=beta']) {
      assert.ok((await f.read(urlOf(query))).total > 0, query);
    }
  } finally {fs.readFileSync = original;DatabaseSync.prototype.prepare = prepare;f.restore();}
  seen.check('종류·별칭 본문 검색');
});

test('실물 HTTP 우편 목록이 mailKind·종류 거름·사람 별칭을 싣는다(운영 8790 아님)', async () => {
  const f = kindFixture();
  const server = createWallServer(() => {throw new Error('전체 수집 금지');}, {home:f.home, loadMail:f.read});
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const {port, address} = server.address();
    assert.equal(address, '127.0.0.1');assert.notEqual(port, 8790);assert.notEqual(port, f.closed);
    const get = async query => {
      const response = await fetch(`http://127.0.0.1:${port}/api/dashboard/mail?${query}`);
      assert.equal(response.status, 200);return response.json();
    };
    const report = await get('mailKind=report');
    assert.ok(report.items.length > 0 && report.items.every(m => m.mailKind === 'report'));
    const human = await get('mailRole=%40user&mailView=received&mailKind=report');
    assert.ok(human.items.every(m => humans.includes(m.currentRecipient || m.role) && m.mailKind === 'report'));
    assert.ok(new Set(human.items.map(m => m.currentRecipient || m.role)).size > 1);
    console.log(`# HTTP 127.0.0.1:${port} pid=${process.pid} report=${report.total} human=${human.total}`);
  } finally {await new Promise(resolve => server.close(resolve));f.restore();}
  assert.equal(server.listening, false);
});
