// Why: 우편 목록·읽음 한 번에 우편 이력 전체를 다시 읽어 원장이 길수록 느려졌다(TODO:KDN-TODO-783·784·788·103).
// 디스크 우편 보기가 원장과 맞으면 그것만 읽고, 조금이라도 어긋나면 원장을 직접 읽어 우편을 빠뜨리지 않는지 본다.
// 방법: 같은 원장에서 보기로 답한 결과와 원장 전체를 읽어 계산한 결과를 글자까지 견주고, 우편 이력 전체를 훑은 횟수를 센다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync, StatementSync} from 'node:sqlite';
import {appendStream, createDatabase, storagePath, storageTransaction, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger, readLedger, readMailboxLedger, readOneMailLedger, readSendLedgerNarrow} from '../src/ledger.mjs';
import {Mailbox, inboxCommand, mailboxLetters} from '../src/mailbox.mjs';
import {ledgerViewPath} from '../src/ledger-view-store.mjs';
import {withLedgerView} from '../src/ledger-view.mjs';
import {withMailboxView} from '../src/mail-view.mjs';
import {composeRoleInstructions} from '../src/role-instructions.mjs';
import {guardedSend} from '../src/cli.mjs';

const ROLES = ['p-감독', 'p-작업자', 'p-후임', 'p-묶음', 'p-옛', '사람', '비서'];
const [LEAD, WORKER, HEIR, BATCH, OLD] = ROLES;
const MISSING = '00000000-0000-4000-8000-000000000000';

function freshHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-inbox-view-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  return home;
}
const start = (home, role, panePid, extra = {}) =>
  appendLedger({kind: 'start', role, session: `kadan-${role}`, panePid, ...extra}, home);
const reminded = (home, mailId, role) => appendLedger({kind: 'watch-mail-reminder', by: 'watch', action: 'result',
  delivery: 'sent', mailId, role}, home);

// 인계·묶음·답 대기·이전 세대·취소·닫힘·완료 우편·과거 원문이 한 원장에 섞인 자료.
function fixture() {
  const home = freshHome(), send = (role, options) => new Mailbox(home, role).send({by: LEAD, message: '알림', ...options});
  for (const row of [
    {t: '2026-08-01T00:00:00.000Z', kind: 'start', role: OLD, session: 'kadan-old', panePid: 1},
    {t: '2026-08-01T00:01:00.000Z', kind: 'send', role: OLD, by: LEAD, mailId: 'legacy-1', digest: 'd1', transport: 'mailbox'},
    {t: '2026-08-01T00:02:00.000Z', kind: 'send', role: OLD, by: LEAD, digest: 'no-id'},
    {t: '2026-08-01T00:03:00.000Z', kind: 'mail-read', role: OLD, mailId: 'legacy-1', by: OLD},
  ]) appendStream(home, 'ledger.jsonl', row);
  start(home, WORKER, 11); start(home, LEAD, 12); start(home, BATCH, 13);
  const ids = {};
  ids.before = send(WORKER, {message: '이전 세대 앞 우편'}).mailId;
  reminded(home, ids.before, WORKER);
  ids.oldQuestion = send(WORKER, {message: '이전 세대 질문', expectReply: true}).mailId;
  appendLedger({kind: 'stop', role: WORKER, session: `kadan-${WORKER}`, by: '사람'}, home);
  start(home, WORKER, 21, {conversationMode: 'new'});
  ids.waiting = send(WORKER, {message: '답 대기 질문', expectReply: true}).mailId;
  ids.answered = send(WORKER, {message: '답이 온 질문', expectReply: true}).mailId;
  ids.answer = new Mailbox(home, LEAD).send({by: WORKER, message: '답', replyTo: ids.answered, replyFinal: true}).mailId;
  ids.cancelled = send(WORKER, {message: '취소한 질문', expectReply: true}).mailId;
  new Mailbox(home, LEAD).cancel(ids.cancelled, LEAD);
  ids.resolved = send(WORKER, {message: '닫은 질문', expectReply: true}).mailId;
  new Mailbox(home, WORKER).resolve(ids.resolved, WORKER, '구두로 답함');
  ids.read = send(WORKER, {message: '읽은 우편'}).mailId;
  new Mailbox(home, WORKER).acknowledge(ids.read, WORKER);
  ids.batch = send(BATCH, {message: '일괄 우편', batchId: 'batch-1', targetStartDigest: 'fixed'}).mailId;
  start(home, BATCH, 23, {conversationMode: 'new'});
  send('사람', {message: '사용자 앞', category: 'decision', expectReply: true}); send('비서', {message: '비서 앞'});
  appendLedger({kind: 'send', role: WORKER, by: LEAD, taskId: 'r/card', executionKey: 'r/card', digest: 'dd', bytes: 3}, home);
  appendLedger({kind: 'done', role: WORKER, taskId: 'r/card', executionKey: 'r/card', result: 'ok', by: LEAD}, home);
  // 인계: 감독의 우편 책임이 후임에게 넘어가고, 그 뒤 옛 이름으로 온 답장도 후임에게 간다.
  appendLedger({kind: 'handover', phase: 'transferred', handoverId: 'h1', from: LEAD, to: HEIR, by: LEAD, taskIds: ['r/card']}, home);
  start(home, HEIR, 31);
  ids.late = new Mailbox(home, LEAD).send({by: WORKER, message: '늦은 답', replyTo: ids.waiting}).mailId;
  ids.after = send(LEAD, {by: WORKER, message: '인계 뒤 옛 이름 앞'}).mailId;
  return {home, ids};
}
const queries = [];
for (const view of ['received', 'sent', 'to-reply', 'waiting']) {
  for (const all of [false, true]) for (const unread of [false, true]) for (const previousGenerations of [false, true]) {
    queries.push({view, all, unread, previousGenerations});
  }
}
// 이번 변경 전의 목록 계산: 원장 전체를 읽어 만든 우편함에서 고른다.
function direct(entries, role, {view, all, unread, previousGenerations}) {
  const generation = previousGenerations ? 'only' : view === 'received' && !all ? 'exclude' : undefined;
  return mailboxLetters(entries, role, {all: view === 'sent' || all, view, unread, previousGenerations: generation}).reverse();
}
function sameLists(home, label) {
  const entries = readMailboxLedger(home);
  for (const role of ROLES) for (const query of queries) {
    assert.equal(JSON.stringify(new Mailbox(home, role).list(query)), JSON.stringify(direct(entries, role, query)),
      `${label} ${role} ${JSON.stringify(query)}`);
  }
}
// fn이 우편 이력 전체를 훑은 횟수(all)와 그 가운데 쓰기 잠금 안에서 훑은 횟수(locked), 쓰기 잠금 수(locks), 조회 캐시 쓰기 잠금 수(cache).
function countReads(t, fn, {beforeLock = null, afterRead = null} = {}) {
  const {exec, prepare, close} = DatabaseSync.prototype, {iterate} = StatementSync.prototype;
  const sqlOf = new WeakMap(), seen = {all: 0, locked: 0, locks: 0, cache: 0};
  let locked = false, busy = false, finished = false;
  const outside = work => { if (busy || !work) return; busy = true; try { work(seen); } finally { busy = false; } };
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (!busy && /^BEGIN IMMEDIATE/.test(sql)) {
      if (this.location().includes('ledger-view')) seen.cache++;
      else { outside(beforeLock); seen.locks++; locked = true; }
    }
    if (!busy && /^(COMMIT|ROLLBACK)/.test(sql)) locked = false;
    return exec.call(this, sql);
  });
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql, ...rest) {
    const statement = prepare.call(this, sql, ...rest); sqlOf.set(statement, sql); return statement;
  });
  t.mock.method(StatementSync.prototype, 'iterate', function* (...args) {
    const whole = !busy && /FROM events WHERE stream=\? ORDER BY seq/.test(sqlOf.get(this) ?? '')
      && args.includes('mail/events.jsonl');
    if (whole) { seen.all++; if (locked) seen.locked++; }
    yield* iterate.apply(this, args);
    if (whole && !locked) finished = true;
  });
  // 읽기 연결이 닫힌 바로 뒤가 "읽기는 끝났고 아직 잠그지 않은" 때다.
  t.mock.method(DatabaseSync.prototype, 'close', function () {
    close.call(this);
    if (finished && !busy) { finished = false; outside(afterRead); }
  });
  try { seen.value = fn(); } catch (error) { seen.error = error; } finally { t.mock.restoreAll(); }
  return seen;
}
const warm = (home, domain = 'mailbox') => withMailboxView(home, () => {}, {domain});
const list = home => new Mailbox(home, WORKER).list({all: true});

test('보기가 원장과 맞으면 목록은 우편 이력을 훑지 않고, 모든 상태·보기 조합의 결과가 글자까지 같다', t => {
  for (const domain of ['mailbox', null]) { // 대시보드가 만든 보기, 감시기가 만든 보기
    const {home} = fixture(); warm(home, domain);
    const seen = countReads(t, () => list(home));
    assert.equal(seen.error, undefined, seen.error?.stack);
    assert.ok(seen.value.length >= 8);
    assert.deepEqual({all: seen.all, cache: seen.cache}, {all: 0, cache: 0}, String(domain));
    sameLists(home, `보기 ${domain}`);
  }
});

test('보기 뒤에 감시 기록만 붙었으면 그대로 쓰고, 우편 상태에 닿는 줄이 하나라도 붙으면 원장을 직접 읽는다', t => {
  const quiet = {
    '감시 순회': home => appendLedger({kind: 'watch-cycle', by: 'watch', roles: 3}, home),
    '경보': home => appendLedger({kind: 'alert', by: 'watch', type: 'quiet', role: WORKER}, home),
    '카드 줄': home => appendStream(home, 'cards/r/a/events.jsonl', {key: 'r/a', id: 'a', revision: 1}),
  };
  const touching = {
    '새 우편': home => new Mailbox(home, WORKER).send({by: LEAD, message: '방금 온 우편'}),
    '읽음': (home, ids) => new Mailbox(home, WORKER).acknowledge(ids.waiting, WORKER),
    '취소': (home, ids) => new Mailbox(home, HEIR).cancel(ids.waiting, HEIR),
    '닫힘': (home, ids) => new Mailbox(home, WORKER).resolve(ids.waiting, WORKER, '구두'),
    '새 세대': home => start(home, WORKER, 41, {conversationMode: 'new'}),
    '종료': home => appendLedger({kind: 'stop', role: WORKER, session: `kadan-${WORKER}`}, home),
    '인계': home => appendLedger({kind: 'handover', phase: 'transferred', handoverId: 'h2', from: WORKER, to: BATCH}, home),
    '넣은 알림': (home, ids) => reminded(home, ids.oldQuestion, WORKER),
    '모르는 종류': home => appendLedger({kind: 'brand-new-kind'}, home),
  };
  for (const [group, cases, whole] of [['quiet', quiet, 0], ['touching', touching, 1]]) {
    for (const [label, add] of Object.entries(cases)) {
      const {home, ids} = fixture(); warm(home); add(home, ids);
      const seen = countReads(t, () => list(home));
      assert.equal(seen.error, undefined, seen.error?.stack);
      assert.equal(seen.all, whole, `${group} ${label}`);
      sameLists(home, label);
    }
  }
});

test('보기가 없거나, 손댄 흔적이 있거나, 다른 원장의 것이면 원장을 직접 읽어 같은 결과를 낸다', t => {
  const edit = sql => home => {
    const db = new DatabaseSync(ledgerViewPath(home)); try { db.exec(sql); } finally { db.close(); }
  };
  const source = (home, change) => {
    const db = new DatabaseSync(storagePath(home)); try { change(db); } finally { db.close(); }
  };
  const cases = {
    '보기 없음': home => fs.renameSync(path.dirname(ledgerViewPath(home)), path.join(home, 'moved')),
    '빈 파일': home => fs.writeFileSync(ledgerViewPath(home), ''),
    '깨진 파일': home => fs.writeFileSync(ledgerViewPath(home), 'not a database'.repeat(400)),
    '링크': home => {
      const file = ledgerViewPath(home), to = path.join(home, 'real.sqlite');
      fs.renameSync(file, to); fs.symlinkSync(to, file);
    },
    '우편 상태 행 빠짐': edit("DELETE FROM mail_current WHERE position=(SELECT max(position) FROM mail_current)"),
    '우편 보기 판이 옛것': edit("UPDATE mail_view_meta SET value=json_set(value,'$.version',4)"),
    '세대가 다름': edit("UPDATE mail_view_meta SET value=json_set(value,'$.generation','other')"),
    '덜 적용됨': edit("UPDATE mail_view_meta SET value=json_set(value,'$.position',3)"),
    '원장 주소가 다름': edit("UPDATE meta SET value='1:2:3' WHERE key='identity'"),
    '원장이 보기보다 짧음': edit("UPDATE cursors SET seq=seq+5 WHERE stream='mail/events.jsonl'"),
    '과거 원문이 늘어남': home => appendStream(home, 'ledger.jsonl', {kind: 'send', role: WORKER, by: LEAD, mailId: 'legacy-2', digest: 'x'}),
    '보호 장치를 지웠다 다시 만들고 줄을 바꿈': home => source(home, db => {
      const saved = db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='events_no_update'").get().sql;
      db.exec('DROP TRIGGER events_no_update');
      db.exec("UPDATE events SET payload=json_set(payload,'$.by','남') WHERE stream='mail/events.jsonl' AND seq=2");
      db.exec(saved);
    }),
    '같은 자리에 다른 줄을 덮어씀': home => source(home, db => {
      const row = db.prepare("SELECT payload FROM events WHERE stream='mail/events.jsonl' AND seq=2").get();
      db.prepare("INSERT OR REPLACE INTO events(stream,seq,payload) VALUES('mail/events.jsonl',2,?)")
        .run(JSON.stringify({...JSON.parse(row.payload), by: '남'}));
    }),
  };
  for (const [label, change] of Object.entries(cases)) {
    const {home} = fixture(); warm(home); change(home);
    const seen = countReads(t, () => list(home));
    assert.equal(seen.error, undefined, `${label}: ${seen.error?.stack}`);
    assert.equal(seen.all, 1, label);
    sameLists(home, label);
  }
});

test('사용자 이름 설정이 다른 프로세스가 만든 보기는 쓰지 않는다', t => {
  const {home} = fixture(); warm(home);
  process.env.KADAN_USER_NAMES = `사람,${LEAD}`;
  try {
    assert.equal(countReads(t, () => list(home)).all, 1);
    sameLists(home, '이름 설정');
  } finally { delete process.env.KADAN_USER_NAMES; }
});

test('다른 프로세스가 조회 캐시 쓰기 잠금을 쥐고 있어도 목록은 기다리지 않고, 목록도 그 잠금을 잡지 않는다', t => {
  const {home} = fixture(); warm(home);
  const expected = JSON.stringify(list(home)), holder = new DatabaseSync(ledgerViewPath(home));
  try {
    holder.exec('BEGIN IMMEDIATE');
    const seen = countReads(t, () => list(home));
    assert.equal(JSON.stringify(seen.value), expected);
    assert.deepEqual({all: seen.all, cache: seen.cache}, {all: 0, cache: 0});
    holder.exec('ROLLBACK');
  } finally { holder.close(); }
});

test('읽음·취소·닫기는 보기가 맞으면 우편 이력을 훑지 않고, 붙는 줄과 거절 문구가 보기 없이 할 때와 같다', t => {
  const commands = (home, ids) => {
    const out = [];
    const run = (label, fn, whole) => {
      const seen = countReads(t, fn);
      out.push([label, seen.value ?? null, seen.error?.message ?? null]);
      if (whole !== undefined) assert.equal(seen.all, whole, `${label}: ${seen.error?.message}`);
    };
    return {out, run};
  };
  const play = warmed => {
    const {home, ids} = fixture(), {out, run} = commands(home, ids);
    const box = role => new Mailbox(home, role), whole = warmed ? 0 : undefined;
    const ready = () => { if (warmed) warm(home); };
    const steps = [
      ['읽음', () => box(WORKER).acknowledge(ids.waiting, WORKER)],
      ['이미 읽음', () => box(WORKER).acknowledge(ids.read, WORKER)],
      ['보낸 쪽의 읽음', () => box(HEIR).acknowledge(ids.waiting, HEIR)],
      ['답이 온 질문 취소', () => box(HEIR).cancel(ids.answered, HEIR)],
      ['닫힌 질문 취소', () => box(HEIR).cancel(ids.resolved, HEIR)],
      ['취소한 질문 닫기', () => box(WORKER).resolve(ids.cancelled, WORKER, '이유')],
      ['다시 닫기', () => box(WORKER).resolve(ids.resolved, WORKER, '이유')],
      ['취소', () => box(HEIR).cancel(ids.waiting, HEIR)],
      ['닫기', () => box(WORKER).resolve(ids.oldQuestion, WORKER, '이유')],
      ['인계 뒤 새 담당의 읽음', () => box(HEIR).acknowledge(ids.answer, HEIR)],
    ];
    for (const [label, step] of steps) { ready(); run(label, step, whole); }
    ready(); run('남의 우편', () => box('비서').acknowledge(ids.waiting, '비서'));
    const name = value => { const at = Object.values(ids).indexOf(value); return at < 0 ? value : Object.keys(ids)[at]; };
    const rows = readLedger(home).filter(e => ['mail-read', 'mail-cancel', 'mail-resolve'].includes(e.kind))
      .map(({t: _t, mailId, ...rest}) => ({...rest, mail: name(mailId)}));
    return {out: out.map(([label, value, error]) => [label, value && {...value, mailId: name(value.mailId)}, error]), rows};
  };
  assert.deepEqual(play(true), play(false));
});

test('우편 읽기는 원장을 한 번만 읽고 예전과 같은 편지·지침을 낸다', t => {
  const {home, ids} = fixture(), entries = readMailboxLedger(home);
  for (const [role, id] of [[WORKER, ids.waiting], [WORKER, ids.before], [HEIR, ids.waiting], [HEIR, ids.answer],
    [WORKER, ids.resolved], [BATCH, ids.batch], [HEIR, ids.after]]) {
    const seen = countReads(t, () => new Mailbox(home, role).read(id));
    const letter = mailboxLetters(entries).find(e => e.mailId === id && [e.currentRecipient, e.currentSender].includes(role));
    if (!letter) { assert.match(seen.error?.message ?? '', /우편 없음/); continue; }
    assert.equal(seen.error, undefined, seen.error?.stack);
    assert.equal(seen.all, 1);
    const {body, receiverInstructions, receiverInstructionsProfile, receiverInstructionsDigest, roleInstructions, ...rest} = seen.value;
    assert.equal(JSON.stringify(rest), JSON.stringify(letter));
    const expected = composeRoleInstructions({home, role: letter.currentRecipient, mailContext: letter, historical: true,
      ...(letter.currentRecipient === '비서' ? {profile: 'secretary'} : {}), entries: readLedger(home)});
    assert.ok(body && receiverInstructionsDigest);
    assert.deepEqual(roleInstructions, expected.metadata);
    assert.equal(receiverInstructionsProfile, expected.metadata.profile);
    assert.ok(receiverInstructions.startsWith(expected.instructions ?? ''));
  }
  // 전송 길 조회로 계산한 편지가 우편함 조회로 계산한 편지와 같다(빠지는 감시 사건은 편지 상태에 쓰이지 않는다).
  assert.equal(JSON.stringify(mailboxLetters(readSendLedgerNarrow(home))), JSON.stringify(mailboxLetters(entries)));
});

test('과거 원문이 손상되면 우편 읽기는 예전과 같은 문구로 거절한다', () => {
  const {home, ids} = fixture();
  appendStream(home, 'ledger.jsonl', {broken: true});
  assert.throws(() => new Mailbox(home, WORKER).read(ids.waiting), {message: '과거 원장 손상: 도메인 조회 불가'});
});

test('없는 우편 번호는 쓰기 잠금을 잡지 않고 거절하고, 확인하는 사이 도착한 우편은 거절하지 않는다', t => {
  const {home} = fixture();
  for (const [label, run] of Object.entries({
    읽음: id => new Mailbox(home, WORKER).acknowledge(id, WORKER),
    취소: id => new Mailbox(home, WORKER).cancel(id, WORKER),
    닫기: id => new Mailbox(home, WORKER).resolve(id, WORKER, '이유'),
  })) {
    const seen = countReads(t, () => run(MISSING));
    assert.equal(seen.error?.message, `${WORKER} 우편 없음`, label);
    assert.equal(seen.locks, 0, label);
  }
  // 첫 확인이 끝난 직후 그 번호의 우편이 도착한다.
  let arrived = false;
  const seen = countReads(t, () => new Mailbox(home, WORKER).acknowledge(MISSING, WORKER), {afterRead: () => {
    if (arrived) return;
    arrived = true;
    const {digest} = readLedger(home).findLast(e => e.kind === 'send' && e.transport === 'mailbox');
    appendLedger({kind: 'send', transport: 'mailbox', role: WORKER, by: LEAD, mailId: MISSING, digest, bytes: 1}, home);
  }});
  assert.equal(seen.error, undefined, seen.error?.stack);
  assert.deepEqual(seen.value, {mailId: MISSING, read: true});
  assert.equal(seen.locked, 0, '도착한 우편도 잠금 밖에서 다시 확인한다');
});

test('관련 기록이 겹치면 잠금 밖에서 정해진 횟수만 다시 확인하고, 계속 겹치면 잠금 안에서 확인한다', t => {
  const {home, ids} = fixture();
  let extra = 0;
  const handover = () => appendLedger({kind: 'handover', phase: 'transferred', handoverId: `x${++extra}`,
    from: `남-${extra}`, to: `남-${extra}-후임`}, home);
  const once = countReads(t, () => new Mailbox(home, WORKER).acknowledge(ids.waiting, WORKER),
    {afterRead: seen => { if (seen.all === 1) handover(); }});
  assert.equal(once.error, undefined, once.error?.stack);
  assert.deepEqual({all: once.all, locked: once.locked}, {all: 2, locked: 0});
  const always = countReads(t, () => new Mailbox(home, WORKER).acknowledge(ids.oldQuestion, WORKER), {afterRead: handover});
  assert.equal(always.error, undefined, always.error?.stack);
  assert.deepEqual({all: always.all, locked: always.locked}, {all: 4, locked: 1}, '잠금 밖 3번, 잠금 안 1번');
  // 겹친 기록이 담당을 바꾸면 옛 담당의 읽음을 남기지 않는다(실패 닫힘).
  const lost = countReads(t, () => new Mailbox(home, WORKER).acknowledge(ids.before, WORKER),
    {beforeLock: () => appendLedger({kind: 'handover', phase: 'transferred', handoverId: 'w', from: WORKER, to: OLD}, home)});
  assert.match(lost.error?.message ?? '', /우편 없음/);
  assert.equal(readLedger(home).filter(e => e.kind === 'mail-read' && e.mailId === ids.before).length, 0);
});

test('inbox 명령의 출력이 보기 유무와 무관하게 같다', () => {
  const {home} = fixture();
  const outputs = () => ROLES.flatMap(role => ['list', 'received', 'sent', 'to-reply', 'waiting'].flatMap(op =>
    [{}, {all: true}, {unread: true}, {'previous-generations': true}].map(flags =>
      JSON.stringify(inboxCommand([op], {role, ...flags}, {home, by: role, env: {}})))));
  const cold = outputs(); warm(home);
  assert.deepEqual(outputs(), cold);
  // 보기를 만든 뒤 순회 기록이 이어져도 같다.
  storageTransaction(home, () => { for (let i = 0; i < 50; i++) appendLedger({kind: 'watch-cycle', by: 'watch'}, home); });
  assert.deepEqual(outputs(), cold); withLedgerView(home, () => {}); assert.deepEqual(outputs(), cold);
});

// ── 행 수가 그대로인 조회 캐시 손상(TODO:KDN-TODO-783 R1 검수) ──
// Why: 캐시의 읽음 표시 한 칸만 틀려도 ack가 기록 없이 읽었다고 답했다. 원장에 쓰는 명령은 캐시의 우편 상태를 믿지 않는다.
// 목록은 대시보드와 같은 신뢰 경계라 이 손상을 알아채지 못한다(docs/sqlite-storage.md '우편 명령이 읽는 곳').
const editView = (home, sql) => {
  const db = new DatabaseSync(ledgerViewPath(home)); try { return db.prepare(sql).run().changes; } finally { db.close(); }
};
const roleKey = role => `string:${JSON.stringify(role)}`;
const damages = {
  '읽음 표시': 'UPDATE mail_current SET read=1,ack=1',
  '읽음 표시 지움': 'UPDATE mail_current SET read=0,ack=0 WHERE read=1',
  '답 상태를 취소로': "UPDATE mail_current SET reply_status='cancelled' WHERE reply_status='waiting'",
  '답 상태를 대기로': "UPDATE mail_current SET reply_status='waiting' WHERE reply_status IN ('answered','cancelled','resolved')",
  '받는 역할': `UPDATE mail_current SET recipient_key='${roleKey('남')}' WHERE recipient_key='${roleKey(WORKER)}'`,
  '보낸 역할': `UPDATE mail_current SET sender_key='${roleKey('남')}' WHERE sender_key='${roleKey(HEIR)}'`,
  '마지막 답': 'UPDATE mail_current SET final_reply=final_reply-1 WHERE final_reply IS NOT NULL',
  '편지 원문 사본': "UPDATE source_rows SET payload=json_set(payload,'$.by','남') WHERE payload IS NOT NULL",
  '우편 번호표': 'UPDATE mail_ids SET position=(SELECT min(position) FROM mail_ids)',
};
// 같은 원장에서 보기만 없는 쌍둥이 홈. 여기서 한 결과가 원장을 직접 읽은 기준이다.
function twinOf(home) {
  const twin = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-inbox-twin-'));
  fs.cpSync(home, twin, {recursive: true, filter: from => path.basename(from) !== '.cache'});
  return twin;
}
const stateSteps = ids => [
  ['읽음', () => ['ack', ids.waiting], WORKER], ['이미 읽음', () => ['ack', ids.read], WORKER],
  ['답이 온 질문 취소', () => ['cancel', ids.answered], HEIR], ['취소한 질문 닫기', () => ['resolve', ids.cancelled], WORKER],
  ['다시 닫기', () => ['resolve', ids.resolved], WORKER], ['보낸 쪽의 읽음', () => ['ack', ids.waiting], HEIR],
  ['취소', () => ['cancel', ids.waiting], HEIR], ['닫기', () => ['resolve', ids.oldQuestion], WORKER],
  ['인계 뒤 새 담당의 읽음', () => ['ack', ids.after], HEIR], ['남의 우편', () => ['ack', ids.waiting], BATCH],
];
const attempt = (home, args, role) => {
  try {
    return {value: inboxCommand(args, {role, ...(args[0] === 'resolve' ? {reason: '이유'} : {})}, {home, by: role, env: {}})};
  } catch (error) { return {error: error.message}; }
};
const eventsOf = home => readLedger(home).map(({t: _t, ...rest}) => rest);

test('조회 캐시의 값만 틀려도 읽음·취소·닫기의 답과 붙는 사건이 원장을 직접 읽을 때와 같다', async t => {
  const cases = Object.keys(damages).flatMap(label => ['mailbox', null].map(domain => [label, domain]));
  for (const [label, domain] of cases) await t.test(`${label} (${domain ?? '통합'})`, () => {
    const sql = damages[label], {home, ids} = fixture(); warm(home, domain);
    const twin = twinOf(home);
    assert.ok(editView(home, sql) > 0, `${label}: 바뀐 행이 있어야 한다`);
    for (const [step, args, role] of stateSteps(ids)) {
      assert.deepEqual(attempt(home, args(), role), attempt(twin, args(), role), `${label} ${domain} ${step}`);
      assert.deepEqual(eventsOf(home), eventsOf(twin), `${label} ${domain} ${step} 원장`);
    }
  });
});

test('영역 표나 원본 위치 표에서 행이 빠지면 새 우편을 빠뜨리지 않고 원장을 직접 읽는다', t => {
  const latest = "(SELECT max(position) FROM views WHERE domain='mailbox')";
  const cases = {
    '영역 표의 최신 행': [`DELETE FROM views WHERE domain='mailbox' AND position=${latest}`],
    '영역 표의 최신 행이 다른 영역으로': [`UPDATE views SET domain='x' WHERE domain='mailbox' AND position=${latest}`],
    '영역 표의 표시 여부': [`UPDATE views SET routine=1-routine WHERE domain='mailbox' AND position=${latest}`],
    '영역 표의 화면에 안 보이는 행': ["DELETE FROM views WHERE domain='mailbox' AND routine=1"],
    '원본 위치 표의 감시 줄': ['DELETE FROM source_rows WHERE position=1'],
    '저장된 행 수까지 맞춤': [`DELETE FROM views WHERE domain='mailbox' AND position=${latest}`,
      `UPDATE meta SET value=json_set(value,'$.mailbox.total',json_extract(value,'$.mailbox.total')-1,
        '$.mailbox.visible',json_extract(value,'$.mailbox.visible')-1) WHERE key='counts'`],
    '서명': ["UPDATE meta SET value='x' WHERE key='signature'"],
    '체크포인트 지문': [`INSERT INTO prefix_checkpoints VALUES('mail/events.jsonl',1000,'a','b',0)`],
    '저장된 체크포인트 지문': ["INSERT INTO meta VALUES('checkpointsDigest','{}x') ON CONFLICT(key) DO UPDATE SET value='{}x'"],
    '적용 위치 음수': ["UPDATE mail_view_meta SET value=json_set(value,'$.position',-1)"],
    '적용 위치가 끝을 넘음': ["UPDATE mail_view_meta SET value=json_set(value,'$.position',99)"],
    '상태 위치가 적용 위치를 넘음': ["UPDATE mail_view_meta SET value=json_set(value,'$.stateVersion',99)"],
  };
  // 따라잡음: 우편 상태까지 모두 적용된 보기. 뒤처짐: 우편 상태는 첫 우편까지, 원장 보기는 두 번째 우편까지.
  // 뒤늦게 따라잡음: 뒤처진 채 손상된 뒤 우편 상태가 따라잡은 보기.
  for (const [label, edits] of Object.entries(cases)) for (const phase of ['따라잡음', '뒤처짐', '뒤늦게 따라잡음']) {
    const home = freshHome(), read = () => new Mailbox(home, WORKER).list();
    const send = () => new Mailbox(home, WORKER).send({by: LEAD, message: '알림', expectReply: true});
    appendLedger({kind: 'watch-cycle', by: 'watch'}, home); // 위치 1: 우편 목록이 읽지 않는 줄
    reminded(home, send().mailId, WORKER); warm(home); send(); withLedgerView(home, () => {});
    if (phase === '따라잡음') { warm(home); assert.equal(countReads(t, read).all, 0, '손상 전에는 보기로 답한다'); }
    for (const sql of edits) assert.ok(editView(home, sql) > 0, label);
    if (phase === '뒤늦게 따라잡음') try { warm(home); } catch { /* 손상을 알아챈 적용은 거절해도 된다. */ }
    const seen = countReads(t, read);
    assert.equal(seen.error, undefined, seen.error?.stack);
    assert.equal(seen.value.length, 2, `${label} ${phase}`);
    if (phase !== '뒤늦게 따라잡음') assert.equal(seen.all, 1, `${label} ${phase}`);
  }
  // 정상: 우편 상태를 적용한 뒤 감시 줄만 이어졌으면, 원장 보기가 앞서 있어도 보기로 답한다.
  const {home} = fixture(); warm(home);
  for (let i = 0; i < 3; i++) appendLedger({kind: 'watch-cycle', by: 'watch', roles: i}, home);
  withLedgerView(home, () => {});
  appendLedger({kind: 'watch-cycle', by: 'watch', roles: 9}, home);
  assert.equal(countReads(t, () => list(home)).all, 0);
  sameLists(home, '감시 줄만');
});

test('우편 하나만 읽은 상태는 전체를 읽어 계산한 상태와 같고, 정할 수 없는 우편은 전체 읽기에 맡긴다', () => {
  const {home, ids} = fixture();
  // 본문 지문으로 가리킨 답장, 자동 완료 우편의 답은 전체를 봐야 정해진다.
  const digestAsked = new Mailbox(home, WORKER).send({by: LEAD, message: '지문으로 답할 질문', expectReply: true}).mailId;
  const {digest} = readLedger(home).find(e => e.mailId === digestAsked);
  appendLedger({kind: 'send', role: LEAD, by: WORKER, mailId: '11111111-1111-4111-8111-111111111111', digest: 'a'.repeat(64),
    transport: 'mailbox', replyTo: digest, replyFinal: true}, home);
  const letters = mailboxLetters(readMailboxLedger(home));
  let decided = 0;
  for (const {previousGeneration: _unknown, ...expected} of letters.filter(e => e.mailId)) {
    const entries = readOneMailLedger(home, expected.mailId);
    if (!entries) continue;
    decided++;
    const {previousGeneration: _ignored, ...actual} = mailboxLetters(entries).find(e => e.mailId === expected.mailId);
    assert.deepEqual(actual, expected);
  }
  for (const id of Object.values(ids)) assert.ok(readOneMailLedger(home, id), id);
  assert.ok(decided >= Object.keys(ids).length);
  for (const id of ['legacy-1', digestAsked, MISSING]) assert.equal(readOneMailLedger(home, id), null, id);
});

// ── 창으로 보낸 우편(본문 지문 12자리) ──
// Why: 보통 우편·답장·발령은 지문이 12자리(cli-basics.mjs digest)인데 64자리만 받아, 읽음 한 번에 우편 이력 전체를 다시 읽었다.
// 실제 전송 함수(guardedSend)로 보내 원장 줄·본문 파일·발령 짝이 운영과 같은 모양이다. 바닥만 가짜다.
function paneFixture() {
  const home = freshHome(), pids = {[LEAD]: 51, [WORKER]: 52, [HEIR]: 53};
  for (const [role, pid] of Object.entries(pids)) start(home, role, pid, {floor: 'tmux', cmd: 'codex --model test-model'});
  const floor = {name: 'tmux', alive: () => true, pid: name => pids[name.slice('kadan-'.length)],
    send: () => ({keyDelivery: 'sent'})};
  const send = (role, by, message, {taskId, raw, ...mailContext} = {}) => guardedSend({floor, role,
    session: `kadan-${role}`, message, taskId, raw, mailContext, home, recordedPid: pids[role],
    env: {KADAN_HOME: home, KADAN_ROLE: by}}).mailId;
  const done = taskId => appendLedger({kind: 'done', role: WORKER, taskId, result: 'ok', by: LEAD}, home);
  const ids = {};
  ids.plain = send(WORKER, LEAD, '보통 우편');
  ids.raw = send(WORKER, LEAD, '원문 그대로', {raw: true});
  ids.question = send(WORKER, LEAD, '답 대기 질문', {expectReply: true});
  ids.toClose = send(WORKER, LEAD, '닫을 질문', {expectReply: true});
  ids.answered = send(WORKER, LEAD, '답이 온 질문', {expectReply: true});
  ids.answer = send(LEAD, WORKER, '답', {replyTo: ids.answered, replyFinal: true});
  ids.task = send(WORKER, LEAD, '발령', {taskId: 'card-a'});
  ids.askTask = send(WORKER, LEAD, '답도 달라는 발령', {taskId: 'card-b', expectReply: true});
  ids.doneTask = send(WORKER, LEAD, '끝난 발령', {taskId: 'card-c'}); done('card-c');
  ids.doneAsk = send(WORKER, LEAD, '끝나서 답이 된 발령', {taskId: 'card-d', expectReply: true}); done('card-d');
  appendLedger({kind: 'handover', phase: 'transferred', handoverId: 'p1', from: LEAD, to: HEIR, by: LEAD, taskIds: ['card-a']}, home);
  ids.late = send(HEIR, WORKER, '인계 뒤 답', {replyTo: ids.question});
  return {home, ids, send};
}
const mailRow = (home, mailId) => readLedger(home).find(e => e.kind === 'send' && e.mailId === mailId);

test('창으로 보낸 우편·답장·발령도 읽음·취소·닫기가 우편 이력을 훑지 않고, 답과 붙는 사건이 원장을 직접 읽을 때와 같다', t => {
  for (const domain of ['mailbox', null]) {
    const {home, ids} = paneFixture();
    for (const id of Object.values(ids)) assert.match(mailRow(home, id).digest, /^[a-f0-9]{12}$/);
    assert.equal(mailRow(home, ids.task).dispatchId, ids.task, '발령 짝이 있는 줄이다');
    warm(home, domain);
    const twin = twinOf(home);
    // [이름, 명령, 역할, 우편 이력 전체를 훑는 횟수]
    const steps = [
      ['읽음', ['ack', ids.plain], WORKER, 0], ['다시 읽음', ['ack', ids.plain], WORKER, 0],
      ['창 전달로 읽은 우편', ['ack', ids.raw], WORKER, 0], ['보낸 쪽의 읽음', ['ack', ids.plain], HEIR, 0],
      ['답을 청하지 않은 우편 취소', ['cancel', ids.plain], HEIR, 0], ['질문 읽음', ['ack', ids.question], WORKER, 0],
      ['질문 취소', ['cancel', ids.question], HEIR, 0], ['취소한 질문 닫기', ['resolve', ids.question], WORKER, 0],
      ['질문 닫기', ['resolve', ids.toClose], WORKER, 0], ['다시 닫기', ['resolve', ids.toClose], WORKER, 0],
      ['답이 온 질문 취소', ['cancel', ids.answered], HEIR, 0], ['답이 온 질문 닫기', ['resolve', ids.answered], WORKER, 0],
      ['인계 뒤 새 담당이 답장 읽음', ['ack', ids.answer], HEIR, 0], ['인계 뒤 온 답장 읽음', ['ack', ids.late], HEIR, 0],
      ['옛 담당의 답장 읽음', ['ack', ids.answer], LEAD, 0],
      ['발령 읽음', ['ack', ids.task], WORKER, 0], ['답을 청한 발령 읽음', ['ack', ids.askTask], WORKER, 0],
      ['답을 청한 발령 취소', ['cancel', ids.askTask], HEIR, 0],
      // 완료 우편이 답한 발령은 원발령을 다시 계산해야 해서 전체를 읽는다.
      ['끝난 발령 읽음', ['ack', ids.doneTask], WORKER, 1], ['완료가 답한 발령 취소', ['cancel', ids.doneAsk], HEIR, 1],
    ];
    for (const [step, args, role, whole] of steps) {
      const label = `${domain} ${step}`, seen = countReads(t, () => attempt(home, args, role));
      assert.deepEqual(seen.value, attempt(twin, args, role), label);
      assert.deepEqual(eventsOf(home), eventsOf(twin), `${label} 원장`);
      assert.equal(seen.all, whole, label);
      warm(home, domain);
    }
  }
});

test('12자리 지문이 다른 줄에 우연히 들어 있어도 그 줄은 쓰지 않고, 상태는 전체 읽기와 같다', t => {
  const {home, ids, send} = paneFixture(), {digest} = mailRow(home, ids.question);
  // 우편 번호 끝 12자리, 미리보기, 64자리 지문, 묶음 번호가 우연히 겹친 다른 우편과 그 우편의 읽음·답·취소. 같은 지문의 다른 우편도 둔다.
  const other = `00000000-0000-4000-8000-${digest}`;
  appendLedger({kind: 'send', role: WORKER, by: HEIR, mailId: other, digest: digest + 'a'.repeat(52), expectReply: true,
    preview: `지문 ${digest} 확인`, batchId: digest}, home);
  appendLedger({kind: 'mail-read', role: WORKER, by: WORKER, mailId: other}, home);
  appendLedger({kind: 'send', role: HEIR, by: WORKER, digest: 'b'.repeat(12), replyTo: other, replyFinal: true}, home);
  appendLedger({kind: 'mail-cancel', role: WORKER, by: HEIR, mailId: other}, home);
  appendLedger({kind: 'send', role: WORKER, by: HEIR, digest}, home);
  const reply = send(HEIR, WORKER, '진짜 답', {replyTo: ids.question});
  const used = readOneMailLedger(home, ids.question).filter(e => e.kind !== 'handover').map(e => e.mailId);
  assert.deepEqual(used, [ids.question, ids.late, reply]);
  const {previousGeneration: _unknown, ...expected} = mailboxLetters(readMailboxLedger(home)).find(e => e.mailId === ids.question);
  assert.equal(expected.replyStatus, 'waiting');
  const {previousGeneration: _ignored, ...actual} = mailboxLetters(readOneMailLedger(home, ids.question))
    .find(e => e.mailId === ids.question);
  assert.deepEqual(actual, expected);
  warm(home);
  const twin = twinOf(home), args = ['cancel', ids.question], seen = countReads(t, () => attempt(home, args, HEIR));
  assert.equal(seen.all, 0);
  assert.deepEqual(seen.value, {value: {mailId: ids.question, replyStatus: 'cancelled'}});
  assert.deepEqual(seen.value, attempt(twin, args, HEIR));
  assert.deepEqual(eventsOf(home), eventsOf(twin));
});

test('12자리 지문으로 가리킨 답장과 모르는 모양의 지문은 원장을 직접 읽는다', t => {
  const {home, ids} = paneFixture(), {digest} = mailRow(home, ids.toClose);
  appendLedger({kind: 'send', role: HEIR, by: WORKER, digest: 'c'.repeat(12), replyTo: digest, replyFinal: true}, home);
  assert.equal(readOneMailLedger(home, ids.toClose), null);
  warm(home);
  const seen = countReads(t, () => attempt(home, ['cancel', ids.toClose], HEIR));
  assert.deepEqual({all: seen.all, value: seen.value}, {all: 1, value: {error: '이미 최종 답변이 도착한 우편입니다'}});
  for (const [shape, value] of Object.entries({'11자리': 'a'.repeat(11), '13자리': 'a'.repeat(13), '63자리': 'a'.repeat(63),
    '65자리': 'a'.repeat(65), 대문자: 'A'.repeat(12), '16진수 아님': 'g'.repeat(12), 없음: undefined})) {
    const {mailId} = JSON.parse(appendLedger({kind: 'send', role: WORKER, by: LEAD, digest: value}, home));
    assert.equal(readOneMailLedger(home, mailId), null, shape);
  }
});
