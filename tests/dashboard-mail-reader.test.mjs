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

const urlOf = query => new URL('http://local/api/dashboard/mail?' + (query ?? ''));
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

test('조건·숫자 쪽·통계·역할·원문/대소문자 검색이 기존 화면과 같다', () => {
  const f = fixture(), snapshot = f.snapshot();
  const cases = ['', 'mailPage=2', 'mailPage=999', 'mailView=waiting', 'mailView=to-reply',
    'mailRole=fixture-next', 'mailRole=fixture-0&mailView=received', 'mailRole=fixture-lead&mailView=sent',
    'mailReply=cancelled', 'mailReply=resolved', 'mailUnread=1', 'mailUnread=previous', 'hideWatch=1',
    'mailCard=card-1', 'mailCard=demo/card-1', 'mailCard=demo/dashboard', 'mailCard=other/card-1',
    'mailQ=beta', 'mailQ=미리보기', 'mailQ=fixture', 'mailQ=fixture&mailPage=999',
    'mailQ=beta&mailUnread=1', 'mailView=unknown', "mailRole=' OR 1=1 --"];
  for (const query of cases) assert.deepEqual(content(f.read(urlOf(query))),
    content(dashboardData(snapshot, urlOf(query))), query);
});

test('새 우편은 쪽 사이에 끼지 않으며 기존 우편의 상태 변경은 첫 쪽으로 돌아간다', () => {
  const f = fixture(), first = f.read(urlOf());
  appendLedger({kind:'send', mailId:'new', role:'fixture-new', by:'fixture-lead'}, f.home);
  const url = urlOf();url.searchParams.set('mailCursor', first.nextCursor);
  const second = f.read(url);assert.equal(second.page, 2);assert.equal(second.total, first.total);
  const back = urlOf();back.searchParams.set('mailCursor', second.previousCursor);
  assert.deepEqual(f.read(back).items, first.items);
  appendLedger({kind:'mail-read', mailId:'mail-1', role:'fixture-1', by:'fixture-1'}, f.home);
  const updated = f.read(url);assert.equal(updated.cursorReset, true);assert.equal(updated.page, 1);
  assert.deepEqual(updated.items, f.read(urlOf()).items);
  const changed = urlOf('mailRole=fixture-next');changed.searchParams.set('mailCursor', first.nextCursor);
  assert.equal(f.read(changed).cursorReset, true);
  assert.throws(() => f.read(urlOf('mailCursor=bad')), error => error.status === 400);
});

test('본문 검색은 DB 밖에서 읽으며 커서 왕복과 빈 검색·숫자 마지막 쪽도 같다', () => {
  const f = fixture();f.read(urlOf());
  const original = fs.readFileSync, prepare = DatabaseSync.prototype.prepare, databases = new Set();
  DatabaseSync.prototype.prepare = function(sql) {
    assert.equal(typeof this.isOpen, 'boolean');databases.add(this);return prepare.call(this, sql);
  };
  fs.readFileSync = function(file, ...rest) {
    if (String(file).endsWith('/mail/body-a.txt')) {
      for (const db of databases) if (db.isOpen) assert.equal(db.isTransaction, false, '본문 검색 때 열린 DB snapshot');
    }
    return original.call(this, file, ...rest);
  };
  try {
    const first = f.read(urlOf('mailQ=fixture'));
    const next = urlOf('mailQ=fixture');next.searchParams.set('mailCursor', first.nextCursor);
    const second = f.read(next);assert.equal(second.page, 2);
    next.searchParams.set('mailCursor', second.previousCursor);assert.deepEqual(f.read(next).items, first.items);
    assert.equal(f.read(urlOf('mailQ=not-found-anywhere')).total, 0);
    assert.ok(f.read(urlOf('mailQ=beta')).total > 0);
  } finally {fs.readFileSync = original;DatabaseSync.prototype.prepare = prepare;}
});

test('본문 단건·본문 없음·없는 주소와 HTTP 출처/방법/304 경계가 같다', async () => {
  const f = fixture(), body = new URL('http://local/api/dashboard/mail-body?id=fixture-letter');
  assert.deepEqual(content(f.read(body)), content(dashboardData(f.snapshot(), body)));
  body.searchParams.set('id', 'mail-1');assert.equal(f.read(body).error, '본문 없음 또는 읽기 불가');
  body.searchParams.set('id', 'missing');assert.throws(() => f.read(body), error => error.status === 404);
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

test('일반 첫 쪽은 과거 우편 본문을 모두 해석하거나 OFFSET으로 건너뛰지 않는다', () => {
  const f = fixture();f.read(urlOf());
  const statements = [], prepare = DatabaseSync.prototype.prepare, parse = JSON.parse;
  let decoded = 0;
  DatabaseSync.prototype.prepare = function(sql) {statements.push(sql);return prepare.call(this, sql);};
  JSON.parse = function(value, ...rest) {
    if (typeof value === 'string' && value.includes('"mailId":"mail-')) decoded++;
    return parse(value, ...rest);
  };
  try {f.read(urlOf());} finally {DatabaseSync.prototype.prepare = prepare;JSON.parse = parse;}
  assert.equal(statements.some(sql => /\bOFFSET\b/i.test(sql)), false);
  assert.ok(decoded <= 52, `선택한 50건과 끝 지문만 읽어야 한다: ${decoded}`);
});

test('본문 검색 중 상태가 바뀌면 서로 다른 시점의 결과를 합치지 않는다', () => {
  const f = fixture();f.read(urlOf());
  const original = fs.readFileSync;
  let changed = false;
  fs.readFileSync = function(file, ...rest) {
    if (!changed && String(file).endsWith('/mail/body-a.txt')) {
      changed = true;
      appendLedger({kind:'mail-read', mailId:'mail-1', role:'fixture-1', by:'fixture-1'}, f.home);
    }
    return original.call(this, file, ...rest);
  };
  try {assert.throws(() => f.read(urlOf('mailQ=beta')), /검색 중 우편 상태가 바뀌었습니다/);}
  finally {fs.readFileSync = original;}
  assert.equal(changed, true);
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

test('mailKind 노출·거름과 사람 별칭 통합 조회가 SQL과 기존 화면에서 같다', () => {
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
    for (const query of cases) assert.deepEqual(content(f.read(urlOf(query))),
      content(dashboardData(snapshot, urlOf(query))), query);
    const reports = [], all = [];
    for (let url = urlOf('mailKind=report'); ;) {
      const page = f.read(url);reports.push(...page.items);if (!page.nextCursor) break;
      url = urlOf('mailKind=report');url.searchParams.set('mailCursor', page.nextCursor);
    }
    const expected = Array.from({length:140}, (_, i) => i).filter(i => kindOf(i) === 'report');
    assert.equal(reports.length, expected.length + 1);
    assert.ok(reports.every(m => m.mailKind === 'report'));
    assert.equal(reports.filter(m => m.completionTaskId === 'kind-task').length, 1, '자동 결과 통지');
    for (let url = urlOf(); ;) {
      const page = f.read(url);all.push(...page.items);if (!page.nextCursor) break;
      url = urlOf();url.searchParams.set('mailCursor', page.nextCursor);
    }
    assert.ok(all.some(m => m.mailKind === null) && all.every(m => 'mailKind' in m));
    for (const query of ['mailKind=none', 'mailKind=1', 'mailKind=true', "mailKind=' OR 1=1 --"])
      assert.equal(f.read(urlOf(query)).total, 0, query);
    const body = new URL('http://local/api/dashboard/mail-body?id=kind-1');
    assert.equal(f.read(body).mail.mailKind, 'report');
    assert.deepEqual(content(f.read(body)), content(dashboardData(snapshot, body)));
    // 원장의 비문자열 mailKind(숫자 1·true·false)는 목록·단건, SQL·폴백 모두 null로 나간다.
    const fallback = [];
    for (let n = 1, pages = 1; n <= pages; n++) {
      const page = dashboardData(snapshot, urlOf(`mailPage=${n}`));fallback.push(...page.items);pages = page.pages;
    }
    assert.equal(fallback.length, all.length);
    for (const [id, raw] of [['kind-5', 1], ['kind-6', false], ['kind-13', true]]) {
      assert.equal(kindOf(Number(id.slice(5))), raw, id);
      const single = new URL(`http://local/api/dashboard/mail-body?id=${id}`);
      assert.equal(f.read(single).mail.mailKind, null, id);
      assert.equal(dashboardData(snapshot, single).mail.mailKind, null, id);
      assert.equal(all.find(m => m.mailId === id).mailKind, null, id);
      assert.equal(fallback.find(m => m.mailId === id).mailKind, null, id);
    }
    assert.ok([...all, ...fallback].every(m => m.mailKind === null || typeof m.mailKind === 'string'));
    for (const role of humans) {
      const page = f.read(urlOf(`mailRole=${encodeURIComponent(role)}&mailView=received`));
      assert.equal(page.total, 70, role);
      assert.ok(page.items.every(m => humans.includes(m.currentRecipient || m.role)), role);
    }
    const combo = f.read(urlOf('mailRole=@user&mailView=received&mailKind=report'));
    assert.equal(combo.total, expected.filter(i => i % 2 === 0).length);
    assert.equal(f.read(urlOf('mailRole=fixture-0&mailView=received')).items
      .some(m => humans.includes(m.currentRecipient || m.role)), false);
    const changed = urlOf('mailKind=request');
    changed.searchParams.set('mailCursor', f.read(urlOf('mailKind=report')).nextCursor);
    const reset = f.read(changed);assert.equal(reset.cursorReset, true);assert.equal(reset.page, 1);
  } finally {f.restore();}
});

test('종류 거름 단계는 본문을 열지 않고 한 쪽만 해석하며 선택 쪽 미리보기 채우기만 기존대로 연다', () => {
  const f = kindFixture();
  try {
    f.read(urlOf('mailKind=report'));
    const parse = JSON.parse, read = fs.readFileSync, prepare = DatabaseSync.prototype.prepare;
    const databases = new Set(), opened = [];
    let decoded = 0;
    // 특정 mailId 접두가 아니라 모든 send 원문 해석을 센다(UUID 자동 결과 통지 포함).
    JSON.parse = function(value, ...rest) {
      if (typeof value === 'string' && /"kind":"send"/.test(value)) decoded++;
      return parse(value, ...rest);
    };
    DatabaseSync.prototype.prepare = function(sql) {databases.add(this);return prepare.call(this, sql);};
    fs.readFileSync = function(file, ...rest) {
      if (String(file).includes('/mail/')) {
        opened.push(path.basename(String(file)));
        for (const db of databases) if (db.isOpen) assert.equal(db.isTransaction, false, '미리보기 때 열린 DB snapshot');
      }
      return read.call(this, file, ...rest);
    };
    let page;
    try {page = f.read(urlOf('mailKind=report'));}
    finally {JSON.parse = parse;fs.readFileSync = read;DatabaseSync.prototype.prepare = prepare;}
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

test('종류·사람 별칭과 본문 검색을 함께 써도 본문 파일은 DB snapshot 밖에서 읽는다', () => {
  const f = kindFixture();
  const original = fs.readFileSync, prepare = DatabaseSync.prototype.prepare, databases = new Set();
  let bodies = 0;
  try {
    f.read(urlOf());
    DatabaseSync.prototype.prepare = function(sql) {databases.add(this);return prepare.call(this, sql);};
    fs.readFileSync = function(file, ...rest) {
      if (String(file).endsWith('/mail/body-a.txt')) {
        bodies++;
        for (const db of databases) if (db.isOpen) assert.equal(db.isTransaction, false, '본문 검색 때 열린 DB snapshot');
      }
      return original.call(this, file, ...rest);
    };
    for (const query of ['mailKind=report&mailQ=beta', 'mailRole=@user&mailQ=beta',
      'mailRole=%40user&mailView=received&mailKind=report&mailQ=beta']) {
      assert.ok(f.read(urlOf(query)).total > 0, query);
    }
  } finally {fs.readFileSync = original;DatabaseSync.prototype.prepare = prepare;f.restore();}
  assert.ok(bodies > 0);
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
