// KDN-TODO-1028: 결정에 답한 뒤 알릴 역할을 찾는 읽기. 원장 전체와 모든 카드를 읽던 때와 받는 역할·실패 판정이 같아야 한다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync, StatementSync} from 'node:sqlite';
import {appendStream, createDatabase, storagePath, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger, readLedger, readSendLedgerNarrow} from '../src/ledger.mjs';
import {CardStore} from '../src/card-store.mjs';
import {DecisionStore} from '../src/decisions.mjs';
import {effectiveCardRole} from '../src/handover-state.mjs';

const LEGACY = 'ledger.jsonl', SYSTEM = 'system/events.jsonl', MAIL = 'mail/events.jsonl', TASKS = 'tasks/events.jsonl';
const SUPER = '시험-슈퍼감독', NEXT = '시험-후임', THIRD = '시험-삼대';
const question = {question: '분리할까요?', options: ['분리', '유지'], recommendation: '분리',
  reason: '이유\n- 확인 경로 없음: 시험'};
const after = (d, seconds) => new Date(Date.parse(d.at) + seconds * 1000).toISOString();

// 카드 repo/a의 결정 하나를 물어 둔 홈. 보낸 우편은 calls에 역할만 남는다.
function fixture({chat = false} = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-answer-reads-')), calls = [];
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  const cards = new CardStore(home), store = new DecisionStore(home, {notify: role => { calls.push(role); }});
  const card = (repo, id) => cards.create({repo, id, repoPath: home, body: `# ${id}`});
  card('repo', 'a'); card('other', 'b');
  appendLedger({kind: 'start', role: SUPER, session: `kadan-${SUPER}`, panePid: 1}, home);
  const d = store.request(chat ? null : 'repo/a', {...question, ...(chat ? {chat: true} : {work: '없음'})}, SUPER);
  const handover = (from, to, taskIds, more = {}) =>
    ({kind: 'handover', phase: 'transferred', from, to, taskIds, t: after(d, 60), ...more});
  const answer = (by = store) => by.answer(d.id, {revision: 1, choice: '분리'}, '사람');
  return {home, cards, store, card, d, calls, answer, handover, say: entry => appendLedger(entry, home)};
}
// 전에 하던 계산: 원장 전체와 모든 카드를 읽어 지금 담당을 찾는다.
const wholeRead = f => effectiveCardRole({key: f.d.card, role: f.d.requestedBy, id: 'a', at: f.d.at},
  readLedger(f.home), new CardStore(f.home).list());

// 셋째 값: 카드의 인계만 따르던 예전 계산의 답. 지금은 카드 결정도 요청한 역할의 인계를 따른다(KDN-TODO-538).
const recipients = {
  '인계 없음': [() => {}, SUPER],
  '정식 주소로 넘김': [f => f.say(f.handover(SUPER, NEXT, ['repo/a'])), NEXT],
  '짧은 ID로 넘김': [f => f.say(f.handover(SUPER, NEXT, ['a'])), NEXT],
  '다른 저장소에도 있는 짧은 ID': [f => { f.card('other', 'a'); f.say(f.handover(SUPER, NEXT, ['a'])); }, NEXT, SUPER],
  '두 번 이어 넘김': [f => {
    f.say(f.handover(SUPER, NEXT, ['repo/a'])); f.say(f.handover(NEXT, THIRD, ['repo/a'], {t: after(f.d, 120)}));
  }, THIRD],
  '과거 원문에 적힌 인계': [f => appendStream(f.home, LEGACY, f.handover(SUPER, NEXT, ['repo/a'])), NEXT],
  '묻기 전에 끝난 인계': [f => f.say(f.handover(SUPER, NEXT, ['repo/a'], {t: after(f.d, -60)})), SUPER],
  '확정되지 않은 인계': [f => f.say(f.handover(SUPER, NEXT, ['repo/a'], {phase: 'prepared'})), SUPER],
  '다른 카드의 인계': [f => f.say(f.handover(SUPER, NEXT, ['other/b'])), NEXT, SUPER],
  '문자열이 아닌 주소가 섞인 인계': [f => f.say(f.handover(SUPER, NEXT, [42, 'repo/a'])), NEXT],
};
for (const [name, [build, expected, byCard = expected]] of Object.entries(recipients)) {
  test(`답을 받을 역할은 원장 전체를 읽던 때와 같다 — ${name}`, () => {
    const f = fixture();
    build(f);
    assert.equal(wholeRead(f), byCard);
    assert.deepEqual(f.answer().delivery, {status: 'sent', role: expected});
    assert.deepEqual(f.calls, [expected]);
  });
}
test('채팅 질문의 답은 물은 역할의 지금 담당이 받는다(KDN-TODO-538)', () => {
  const f = fixture({chat: true});
  f.say(f.handover(SUPER, NEXT, ['repo/a']));
  assert.deepEqual(f.answer().delivery, {status: 'sent', role: NEXT});
});

// 시작·종료 줄은 확정 인계가 있을 때만 한 번 더 읽는다(KDN-TODO-1165).
for (const moved of [false, true]) test(`받는 역할은 필요한 기록만 읽어 찾는다(확정 인계 ${moved ? '있음' : '없음'})`, t => {
  const f = fixture(), asked = [], sqlOf = new WeakMap(), {prepare} = DatabaseSync.prototype;
  f.say(moved ? f.handover(SUPER, NEXT, ['repo/a']) : {...f.handover(SUPER, NEXT, ['repo/a']), phase: 'prepared'});
  t.mock.method(DatabaseSync.prototype, 'prepare', function (...args) {
    const statement = prepare.apply(this, args); sqlOf.set(statement, args[0]); return statement;
  });
  for (const name of ['get', 'all', 'iterate']) {
    const original = StatementSync.prototype[name];
    t.mock.method(StatementSync.prototype, name, function (...args) {
      if (/\bFROM events\b/.test(sqlOf.get(this) ?? '')) asked.push(args);
      return original.apply(this, args);
    });
  }
  const list = t.mock.method(CardStore.prototype, 'list');
  f.answer();
  assert.deepEqual(f.calls, [moved ? NEXT : SUPER]);
  assert.equal(list.mock.callCount(), 0);
  const domains = asked.filter(args => args.some(arg => [TASKS, MAIL, SYSTEM].includes(arg)));
  assert.deepEqual(domains[0], [SYSTEM, 'handover']);
  assert.equal(domains.length, moved ? 2 : 1);
  const kinds = domains.flat().filter(arg => ['handover', 'start', 'stop'].includes(arg));
  assert.deepEqual([...new Set(kinds)].sort(), moved ? ['handover', 'start', 'stop'] : ['handover']);
  assert.ok(!domains.flat().some(arg => [TASKS, MAIL].includes(arg)), '업무·우편 영역은 읽지 않는다');
});
test('무관한 카드의 card.md가 없어도 답을 전한다', () => {
  const f = fixture(), file = path.join(f.home, 'cards/other/b/card.md');
  fs.renameSync(file, `${file}.moved`);
  assert.throws(() => f.cards.list(), /ENOENT/);
  assert.deepEqual(f.answer().delivery, {status: 'sent', role: SUPER});
});

// ── 손상된 원장: 답은 저장되고 전달은 실패로 남는다 ──
// 정상 저장이 막는 손상을 DB에 직접 넣는다.
function tamper(home, fn) {
  const db = new DatabaseSync(storagePath(home));
  try { db.exec('PRAGMA ignore_check_constraints=1; PRAGMA foreign_keys=OFF;'); return fn(db); } finally { db.close(); }
}
const rawRow = (home, stream, entry, step = 1) => tamper(home, db => {
  const {seq} = db.prepare('SELECT coalesce(max(seq),0)+1 AS seq FROM events WHERE stream=?').get(stream);
  const {last} = db.prepare("SELECT coalesce(max(json_extract(payload,'$._ledgerOrder')),0) AS last "
    + 'FROM events WHERE stream IN (?,?,?)')
    .get(TASKS, MAIL, SYSTEM);
  const payload = JSON.stringify({...entry, _ledgerOrder: last + step});
  db.prepare('INSERT INTO events(stream,seq,payload) VALUES(?,?,?)').run(stream, seq, payload);
});
const letter = {kind: 'send', role: 'q', by: 'q2', mailId: 'twice', transport: 'mailbox'};
const damages = {
  '순번 빠짐': [home => rawRow(home, SYSTEM, {kind: 'alert'}, 2), /순번 누락/],
  '영역과 다른 종류': [home => rawRow(home, SYSTEM, {kind: 'done'}), /종류 손상: system/],
  '우편 ID 중복': [home => { appendLedger(letter, home); rawRow(home, MAIL, letter); }, /중복 mailId/],
  '짝 없는 발령': [home => rawRow(home, TASKS, {kind: 'dispatch', role: 'q', taskId: 'noise', mailId: 'm', dispatchId: 'm'}),
    /send\/dispatch 연결 손상/],
  '완료 없는 완료 우편': [home => rawRow(home, MAIL, {...letter, systemGenerated: 'task-completion'}), /완료 사건 없는 우편/],
};
for (const [name, [damage, refusal]] of Object.entries(damages)) for (const chat of [false, true]) {
  // 우편은 실제 kadan send로 보낸다. 원장을 여기서 다 읽지 않아도 그 명령이 같은 손상을 거절해야 한다.
  test(`손상된 원장 위에는 답 우편을 쓰지 않는다 — ${name}${chat ? ', 채팅 질문' : ''}`, () => {
    const f = fixture({chat});
    damage(f.home);
    // 실패가 다른 이유(DB에 직접 넣은 줄과의 번호 충돌 등)로 나도 통과하지 않게, 보내기 전 읽기가 이 손상을 막는지 먼저 본다.
    assert.throws(() => readSendLedgerNarrow(f.home), refusal);
    const count = db => db.prepare('SELECT count(*) AS n FROM events WHERE stream=?').get(MAIL).n;
    const letters = () => tamper(f.home, count), before = letters();
    const saved = f.answer(new DecisionStore(f.home));
    assert.equal(saved.status, 'answered');
    assert.equal(saved.delivery.status, 'failed');
    assert.ok(saved.delivery.error);
    assert.equal(letters(), before);
  });
}
for (const chat of [false, true]) {
  // 살아 있는 세션으로 바로 가는 kadan send는 이 줄을 보지 않는다. 보내기 전에 막아야 한다.
  test(`과거 원문에 깨진 줄이 있으면 우편을 보내 보지도 않는다${chat ? ' — 채팅 질문' : ''}`, () => {
    const f = fixture({chat}), whole = {kind: 'alert', role: 'q'};
    // 깨진 줄은 어디에 있어도 막는다: 앞뒤에 멀쩡한 줄을 둔다.
    for (const row of [whole, {broken: true, raw: '{'}, whole]) appendStream(f.home, LEGACY, row);
    const saved = f.answer();
    assert.deepEqual([saved.status, saved.delivery], ['answered', {status: 'failed', error: '원장 손상'}]);
    assert.deepEqual(f.calls, []);
  });
}
test('정상 원장의 답은 실제 kadan send로 우편 한 통이 된다', () => {
  const f = fixture(), saved = f.answer(new DecisionStore(f.home));
  assert.deepEqual(saved.delivery, {status: 'sent', role: SUPER});
  assert.equal(readLedger(f.home).filter(e => e.kind === 'send' && e.role === SUPER).length, 1);
});

// ── KDN-TODO-1160 2라운드: --reply-to가 있어도 확정 인계가 없으면 시작·종료 줄을 읽지 않고, 지금 담당은 한 번만 찾는다 ──
test('회신 대상이 있는 답: 확정 인계가 없으면 handover만 읽고, 있으면 원장 순서대로 start·stop까지 읽는다', t => {
  for (const [label, phase, kinds, expected, searches] of [
    ['인계 없음', null, [['handover']], THIRD, 0],
    ['확정 전 인계뿐', 'prepared', [['handover']], THIRD, 0],
    ['확정 인계', 'transferred', [['handover'], ['handover', 'start', 'stop']], NEXT, 1],
  ]) {
    const f = fixture({chat: true}), asked = [], sqlOf = new WeakMap(), {prepare} = DatabaseSync.prototype;
    const start = (role, panePid) => f.say({kind: 'start', role, session: `kadan-${role}`, panePid, cmd: 'claude'});
    start(THIRD, 1);
    // 앞 인계 → 새 대화 → 다시 인계. 순서가 섞이면 답이 SUPER로 가거나 두 갈래가 된다.
    if (phase) { f.say(f.handover(THIRD, SUPER, [], {phase, handoverId: 'h1'})); start(THIRD, 2); f.say(f.handover(THIRD, NEXT, [], {phase, handoverId: 'h2'})); }
    const d = f.store.write({...f.d, id: 'with-reply', replyTo: THIRD, at: new Date(Date.now() + 60_000).toISOString()});
    t.mock.method(DatabaseSync.prototype, 'prepare', function (...args) {
      const statement = prepare.apply(this, args); sqlOf.set(statement, args[0]); return statement;
    });
    const {all} = StatementSync.prototype;
    t.mock.method(StatementSync.prototype, 'all', function (...args) {
      if (/\bFROM events\b/.test(sqlOf.get(this) ?? '') && args.includes(SYSTEM)) asked.push(args.filter(arg => arg !== SYSTEM));
      return all.apply(this, args);
    });
    // replyHolder는 모든 인계를 보려고 기준 시각 0으로 currentHolder를 한 번 부른다. 그 횟수가 담당을 찾은 횟수다.
    const parse = Date.parse; let holders = 0;
    t.mock.method(Date, 'parse', value => { if (value === '1970-01-01T00:00:00.000Z') holders++; return parse(value); });
    const saved = f.store.answer(d.id, {revision: 1, choice: '분리'}, '사람');
    t.mock.restoreAll();
    assert.equal(saved.replyDelivery.role, expected, label);
    assert.deepEqual(asked, kinds, label);
    assert.equal(holders, searches, label);
  }
});
