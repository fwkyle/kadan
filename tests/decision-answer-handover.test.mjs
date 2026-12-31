// KDN-TODO-538: 묻고 나서 일을 넘긴 역할 앞 결정 답변은 옛 이름이 아니라 지금 담당에게 가야 한다.
// 옛 이름 앞 새 우편은 kadan send가 거절하므로, 이름을 바꾸지 않으면 답이 아무에게도 가지 않는다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {appendStream, createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {CardStore} from '../src/card-store.mjs';
import {currentHolder, DecisionStore, decisionCommand, replyHolder} from '../src/decisions.mjs';
import {successorOf} from '../src/commands/send.mjs';

const SUPER = 'p-슈퍼감독', NEXT = 'p-슈퍼감독2', THIRD = 'p-슈퍼감독3', ASKER = 'p-감독', HEIR = 'p-감독2';
const MOVED = /원래 .* 역할: /;

// notify를 주지 않으면 실제 kadan send를 띄운다. 세션은 띄우지 않으므로 우편은 받는 이름의 우편함에 보관된다.
function fixture(t, notify) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-answer-handover-')), saved = {...process.env};
  t.after(() => { process.env = saved; });
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  Object.assign(process.env, {KADAN_NOTIFY: 'off', KADAN_FLOOR: 'tmux', KADAN_WINDOW: 'none', KADAN_SOCKET: path.basename(home)});
  delete process.env.TMUX; delete process.env.TMUX_PANE;
  for (const role of [SUPER, NEXT, THIRD, ASKER, HEIR]) {
    appendLedger({kind: 'start', role, session: `kadan-${role}`, panePid: '4242'}, home);
  }
  new CardStore(home).create({repo: 'repo', id: 'a', repoPath: home, body: '# a'});
  const calls = [];
  const record = notify ?? ((role, message) => { calls.push({role, message}); });
  const store = new DecisionStore(home, {userNotify: () => null, threadNote: () => null, ...(notify === 'real' ? {} : {notify: record})});
  const chat = (question, replyTo) => store.request(null, {question, chat: true, ...(replyTo ? {replyTo} : {})}, SUPER);
  const card = (question, replyTo) => store.request('repo/a', {question, options: ['예', '아니오'], recommendation: '예',
    reason: '이유\n- 확인 경로 없음: 시험', work: '없음', ...(replyTo ? {replyTo} : {})}, SUPER);
  const hand = (from, to, seconds, more = {}) => appendLedger({kind: 'handover', phase: 'transferred', from, to, taskIds: [],
    handoverId: `${from}-${to}-${seconds}`, t: new Date(Date.now() + seconds * 1000).toISOString(), ...more}, home);
  const answer = d => store.answer(d.id, {revision: 1, text: '예'}, '사람');
  // 같은 이름으로 새 대화를 연다(우편 세대의 새 세대).
  const reborn = (role, more = {}) => appendLedger({kind: 'start', role, session: `kadan-${role}`, cmd: 'claude',
    panePid: `new-${role}-${Math.random()}`, ...more}, home);
  // 고치기 전에 옛 이름 그대로 저장된 결정.
  const old = (replyTo, seconds = 0) => store.write({id: `old-${Math.random()}`, revision: 1, card: null, chat: true, work: '', to: '@user',
    requestedBy: SUPER, question: '옛 결정', options: ['예', '아니오'], recommendation: '예', reason: '이유', status: 'open',
    at: new Date(Date.now() + seconds * 1000).toISOString(), replyTo});
  return {home, calls, store, chat, card, hand, answer, reborn, old};
}

test('538: 실제 kadan send — 채팅·카드 결정의 답과 replyTo 통지가 마지막 후임에게 한 통씩 가고, 다시 답해도 더 보내지 않는다', t => {
  const f = fixture(t, 'real');
  const mailed = () => readLedger(f.home).filter(entry => entry.kind === 'send').map(entry => entry.role);
  const chat = f.chat('채팅으로 물음', ASKER), card = f.card('카드로 물음');
  f.hand(SUPER, NEXT, 60); f.hand(NEXT, THIRD, 120); f.hand(ASKER, HEIR, 60);
  const answered = f.answer(chat);
  assert.deepEqual(answered.delivery, {status: 'sent', role: THIRD});
  assert.deepEqual(answered.replyDelivery, {status: 'stored', role: HEIR});
  assert.deepEqual(f.answer(card).delivery, {status: 'sent', role: THIRD});
  assert.deepEqual(mailed(), [THIRD, HEIR, THIRD]);
  f.answer(chat); f.answer(card);
  assert.equal(mailed().length, 3);
});

test('538: 후임이 받는 글에는 원래 역할 이름이 있고, 원래 이름으로 갈 때는 글이 그대로다', t => {
  const f = fixture(t), before = f.chat('넘기기 전', ASKER), after = f.chat('넘긴 뒤', ASKER);
  f.answer(before);
  assert.deepEqual(f.calls.map(call => call.role), [SUPER, ASKER]);
  assert.ok(f.calls.every(call => !MOVED.test(call.message)));
  f.calls.length = 0;
  f.hand(SUPER, NEXT, 60); f.hand(ASKER, HEIR, 60);
  f.answer(after);
  assert.deepEqual(f.calls.map(call => call.role), [NEXT, HEIR]);
  assert.match(f.calls[0].message, /\n원래 요청한 역할: p-슈퍼감독 \(인계되어 지금 담당인 p-슈퍼감독2에게 보냅니다\)$/);
  assert.match(f.calls[1].message, /\n원 질문: 넘긴 뒤\n원래 답을 기다리던 역할: p-감독 \(인계되어 지금 담당인 p-감독2에게 보냅니다\)$/);
});

test('538: 두 통지의 지금 담당이 같으면 한 통만 가고 원래 이름이 둘 다 보인다', t => {
  const f = fixture(t), d = f.card('같은 후임', ASKER);
  f.hand(SUPER, NEXT, 60); f.hand(ASKER, NEXT, 60);
  const saved = f.answer(d);
  assert.deepEqual(f.calls.map(call => call.role), [NEXT]);
  assert.match(f.calls[0].message, /원래 요청한 역할: p-슈퍼감독 .*\n원래 답을 기다리던 역할: p-감독 /);
  assert.equal(saved.replyDelivery.role, NEXT);
});

test('538: 진행 중·취소된 인계는 따르지 않는다', t => {
  const f = fixture(t), d = f.card('아직 안 넘김');
  for (const phase of ['prepared', 'accepted', 'aborted']) f.hand(SUPER, NEXT, 60, {phase, handoverId: 'h'});
  assert.equal(f.answer(d).delivery.role, SUPER);
  assert.ok(!MOVED.test(f.calls[0].message));
});

test('538: 후임을 정할 수 없으면 답은 저장하고 그 통지만 전달 실패로 남긴다', t => {
  const f = fixture(t), d = f.chat('두 갈래', ASKER), other = f.chat('답 대기 쪽만 두 갈래', HEIR);
  f.hand(SUPER, NEXT, 60); f.hand(SUPER, THIRD, 120);
  const saved = f.answer(d);
  assert.equal(saved.status, 'answered'); assert.equal(saved.answer.text, '예');
  assert.equal(saved.delivery.status, 'failed');
  assert.match(saved.delivery.error, /지금 담당을 하나로 정할 수 없습니다/);
  assert.deepEqual(f.calls.map(call => call.role), [ASKER], '다른 통지는 막지 않는다');
  f.hand(HEIR, ASKER, 60); f.hand(HEIR, THIRD, 120);
  const reply = f.answer(other).replyDelivery;
  assert.equal(reply.status, 'failed'); assert.equal(reply.role, HEIR);
  assert.equal(f.calls.length, 1);
});

test('538: 요청 시각이 없거나 같은 인계 ID의 대상이 다르면 답은 저장하고 통지는 0건이다', t => {
  const f = fixture(t), d = f.chat('시각 없음'), {at, ...timeless} = f.store.get(d.id);
  f.store.write({...timeless, revision: 2});
  assert.equal(f.store.get(d.id).at, undefined);
  f.hand(SUPER, NEXT, -3600);
  const saved = f.store.answer(d.id, {revision: 2, text: '예'}, '사람');
  assert.deepEqual([saved.status, saved.delivery.status], ['answered', 'failed']);
  assert.match(saved.delivery.error, /요청 시각 없음/);
  const g = fixture(t), other = g.chat('같은 ID');
  g.hand(SUPER, NEXT, 60, {handoverId: 'h'}); g.hand(SUPER, THIRD, 120, {handoverId: 'h'});
  assert.match(g.answer(other).delivery.error, /같은 인계 ID에 서로 다른 대상/);
  assert.equal(f.calls.length + g.calls.length, 0);
});

// ── KDN-TODO-1160: 묻기 전에 이미 인계를 끝낸 옛 이름을 --reply-to로 적은 결정 ──
const A = ASKER, B = HEIR, C = THIRD;
const decisions = f => f.store.list().length;

test('1160: 인계가 끝난 옛 이름은 지금 담당으로 바꿔 저장하고 한 줄로 알린다', t => {
  for (const [moves, expected] of [[[[A, B]], B], [[[A, B], [B, C]], C]]) {
    const f = fixture(t), lines = [];
    moves.forEach(([from, to], i) => f.hand(from, to, i - 60));
    const d = decisionCommand(['request'], {chat: true, question: '옛 이름으로 물음', 'reply-to': A},
      {home: f.home, by: SUPER, notify: () => {}, userNotify: () => null, warn: line => lines.push(line)});
    assert.equal(d.replyTo, expected);
    assert.equal(f.store.get(d.id).replyTo, expected);
    assert.equal(lines.length, 1);
    assert.ok(lines[0].includes(A) && lines[0].includes(expected) && !lines[0].includes('\n'), lines[0]);
    assert.equal(expected, successorOf(readLedger(f.home), A), 'kadan send가 아는 지금 담당과 같다');
    assert.deepEqual(f.answer(d).replyDelivery, {status: 'sent', role: expected});
  }
});

test('1160: 옛 이름이 아니면 그대로 저장하고 알리지 않는다(인계 없음·확정 전·새 대화·되돌려받음·재접속)', t => {
  const cases = {
    '인계 없음': () => {},
    '확정 전 인계': f => { for (const phase of ['prepared', 'accepted', 'aborted']) f.hand(A, B, -60, {phase}); },
    '인계 뒤 새 대화': f => { f.hand(A, B, -60); f.reborn(A); },
    '두 갈래 인계 뒤 새 대화': f => { f.hand(A, B, -60); f.hand(A, C, -50); f.reborn(A); },
    '새 대화 뒤 같은 인계 재등장': f => {
      f.hand(A, B, -60, {handoverId: 'h'}); f.reborn(A); f.hand(A, B, -60, {handoverId: 'h'});
    },
    '되돌려받음': f => { f.hand(A, B, -60); f.hand(B, A, -50); },
  };
  for (const [name, build] of Object.entries(cases)) {
    const f = fixture(t), lines = [], store = new DecisionStore(f.home, {notify: () => {}, warn: line => lines.push(line)});
    build(f);
    const d = store.request(null, {question: name, chat: true, replyTo: A}, SUPER);
    assert.deepEqual([d.replyTo, lines], [A, []], name);
    assert.equal(successorOf(readLedger(f.home), A), null, name);
  }
  // 살아 있는 세션 재접속은 새 대화가 아니다: 여전히 옛 이름이다.
  const f = fixture(t); f.hand(A, B, -60);
  appendLedger({kind: 'start', role: A, session: `kadan-${A}`, panePid: '4242'}, f.home);
  assert.equal(f.chat('재접속', A).replyTo, B);
});

test('1160: 새 대화가 다시 넘긴 인계와, 중간 이름의 새 대화가 따로 넘긴 인계를 가른다', t => {
  const f = fixture(t);
  f.hand(A, B, -60); f.reborn(A); f.hand(A, C, -30);
  assert.equal(f.chat('새 대화가 다시 넘김', A).replyTo, C);
  const g = fixture(t);
  g.hand(A, B, -60); g.hand(B, C, -50); g.reborn(B); g.hand(B, NEXT, -30);
  assert.equal(g.chat('중간 이름 재사용', A).replyTo, C, 'B의 새 대화가 넘긴 일은 A의 일이 아니다');
  assert.equal(g.chat('재사용한 이름', B).replyTo, NEXT);
});

test('1160: 지금 담당을 하나로 정할 수 없으면 저장하지 않고 이유를 알린다', t => {
  const cases = {
    '두 갈래': [f => { f.hand(A, B, -60); f.hand(A, C, -50); }, /두 갈래/],
    '같은 인계 ID, 다른 대상': [f => { f.hand(A, B, -60, {handoverId: 'h'}); f.hand(A, C, -50, {handoverId: 'h'}); }, /같은 인계 ID/],
    '인계받은 이름 없음': [f => f.hand(A, undefined, -60), /이름 없음/],
    '인계 시각 없음': [f => f.hand(A, B, -60, {t: '모름'}), /시각 없음/],
  };
  for (const [name, [build, why]] of Object.entries(cases)) {
    const f = fixture(t); build(f);
    assert.throws(() => f.chat(name, A), error => why.test(error.message) && error.message.includes(A), name);
    assert.equal(decisions(f), 0, name);
  }
});

test('1160: 같은 질문을 옛 이름과 지금 이름으로 다시 요청해도 한 건이고, 다른 담당이면 거절한다', t => {
  const f = fixture(t); f.hand(A, B, -60);
  const first = f.chat('한 번만', A);
  assert.equal(f.chat('한 번만', B).id, first.id);
  assert.equal(f.chat('한 번만', A).id, first.id);
  assert.throws(() => f.chat('한 번만', C), /같은 질문의 다른 내용/);
  f.hand(B, C, -30); // 등록 뒤 담당이 한 번 더 바뀌어도 같은 요청이다
  assert.equal(f.chat('한 번만', A).id, first.id);
  assert.equal(f.chat('한 번만', C).id, first.id);
  assert.equal(decisions(f), 1);
});

test('1160: 옛 이름으로 이미 저장된 결정의 답도 지금 담당에게 가고, 저장된 요청 줄은 그대로다', t => {
  const f = fixture(t); f.hand(A, B, -60);
  const before = f.old(A), after = f.old(A);
  assert.deepEqual(f.answer(before).replyDelivery, {status: 'sent', role: B});
  assert.match(f.calls.at(-1).message, /원래 답을 기다리던 역할: p-감독 \(인계되어 지금 담당인 p-감독2에게 보냅니다\)$/);
  f.hand(B, C, 60);
  const saved = f.answer(after);
  assert.deepEqual([saved.replyTo, saved.replyDelivery], [A, {status: 'sent', role: C}]);
  assert.deepEqual(f.calls.map(call => call.role), [SUPER, B, SUPER, C]);
});

test('1160: 실제 kadan send — 옛 이름으로 저장된 결정의 답이 후임 우편함에 보관된다', t => {
  const f = fixture(t, 'real'); f.hand(A, B, -60);
  const saved = f.answer(f.old(A));
  assert.deepEqual(saved.replyDelivery, {status: 'stored', role: B});
  assert.deepEqual(readLedger(f.home).filter(entry => entry.kind === 'send').map(entry => entry.role), [SUPER, B]);
});

test('1160: 저장된 옛 결정 — 묻기 전 새 대화면 그 이름, 물은 뒤 새 대화면 넘겨받은 담당에게 간다', t => {
  const f = fixture(t); f.hand(A, B, -60); f.reborn(A);
  assert.equal(f.answer(f.old(A, 30)).replyDelivery.role, A);
  const g = fixture(t); g.hand(A, B, -60);
  const asked = g.old(A); g.reborn(A, {t: new Date(Date.now() + 60_000).toISOString()});
  assert.equal(g.answer(asked).replyDelivery.role, B);
});

test('1160: 저장된 옛 결정의 담당이 모호하면 답은 저장하고 요청자 통지는 보내며 replyDelivery만 실패다', t => {
  const f = fixture(t); f.hand(A, B, -60); f.hand(A, C, -50);
  const saved = f.answer(f.old(A));
  assert.deepEqual([saved.status, saved.delivery], ['answered', {status: 'sent', role: SUPER}]);
  assert.deepEqual([saved.replyDelivery.status, saved.replyDelivery.role], ['failed', A]);
  assert.match(saved.replyDelivery.error, /두 갈래/);
  assert.deepEqual(f.calls.map(call => call.role), [SUPER]);
});

test('538: 지금 담당 찾기 — 되돌려받기·같은 인계 재등장·묻기 전 인계·깨진 줄', () => {
  const at = '2026-01-01T00:00:00Z', move = (from, to, minute, more = {}) => ({kind: 'handover', phase: 'transferred', from, to,
    handoverId: `${from}${to}${minute}`, t: `2026-01-01T00:${String(minute).padStart(2, '0')}:00Z`, ...more});
  const holder = (...rows) => currentHolder('a', at, rows);
  assert.equal(holder(), 'a');
  assert.equal(holder(move('a', 'b', 1), move('b', 'a', 2)), 'a');
  assert.equal(holder(move('a', 'b', 1), move('b', 'a', 2), move('a', 'c', 3)), 'c');
  assert.equal(holder(move('a', 'b', 1), move('a', 'b', 1), move('b', 'c', 2)), 'c');
  assert.equal(holder(move('a', 'b', 1, {t: '2025-12-31T00:00:00Z'})), 'a');
  assert.equal(holder(move('x', undefined, 1)), 'a', '무관한 역할의 깨진 줄은 보지 않는다');
  for (const to of [undefined, '', 42]) assert.throws(() => holder(move('a', to, 1)), /이름 없음/);
  assert.throws(() => holder(move('a', 'b', 1, {t: undefined})), /시각 없음/);
  assert.throws(() => holder(move('a', 'b', 1), move('a', 'c', 2)), /두 갈래/);
  for (const other of [move('a', 'c', 2, {handoverId: 'h'}), move('b', 'c', 2, {handoverId: 'h'}), move('x', 'c', 2, {handoverId: 'h'})]) {
    assert.throws(() => holder(move('a', 'b', 1, {handoverId: 'h'}), other), /같은 인계 ID에 서로 다른 대상/);
  }
  assert.throws(() => holder(move('x', 'c', 1, {handoverId: 'h'}), move('a', 'b', 2, {handoverId: 'h'})), /같은 인계 ID/, '줄 순서와 상관없다');
  assert.equal(holder(move('x', 'y', 1, {handoverId: 'h'}), move('x', 'z', 2, {handoverId: 'h'})), 'a', '무관한 역할의 충돌은 보지 않는다');
  for (const asked of [undefined, null, '', '모름']) {
    assert.throws(() => currentHolder('a', asked, [move('a', 'b', 1)]), /요청 시각 없음/);
    assert.equal(currentHolder('a', asked, [move('x', 'y', 1)]), 'a', '넘긴 적이 없으면 시각을 몰라도 원래 이름이다');
  }
  assert.equal(holder(move('a', 'b', 1), move('a', 'b', 2)), 'b', '도착한 이름이 같으면 두 갈래가 아니다');
});

// ── 1160 2라운드: 정규화하면 바뀌는 글자(점·슬래시)가 든 옛 이름. kadan send처럼 양쪽을 정규화해 견주고, 이름은 원문으로 돌려준다 ──
for (const OLD of ['qa.app-슈퍼감독', 'rev/감독']) {
  test(`1160: ${OLD} — 묻기 전·물은 뒤 인계, 두 갈래, 새 대화를 정규화한 이름으로 견준다`, t => {
    const world = () => { const f = fixture(t); f.reborn(OLD); return f; };
    const f = world();
    const kept = f.chat('넘기기 전', OLD);
    assert.equal(kept.replyTo, OLD, '넘긴 적이 없으면 적은 이름 그대로다');
    f.hand(OLD, B, 60); f.hand(B, C, 61);
    assert.equal(f.answer(kept).replyDelivery.role, C, '물은 뒤 인계');
    assert.equal(f.chat('넘긴 뒤', OLD).replyTo, C, '묻기 전 인계');
    assert.equal(f.answer(f.old(OLD, 120)).replyDelivery.role, C, '옛 이름으로 저장된 결정');
    assert.equal(successorOf(readLedger(f.home), OLD), C);
    f.reborn(OLD);
    assert.equal(f.chat('새 대화', OLD).replyTo, OLD);
    const g = world(), asked = g.chat('두 갈래 전', OLD);
    g.hand(OLD, B, 60); g.hand(OLD, C, 61);
    assert.throws(() => g.chat('두 갈래', OLD), /두 갈래/);
    assert.match(g.answer(asked).replyDelivery.error, /두 갈래/);
    // 돌려받는 쪽·중간 이름도 같은 기준이다. 돌려주는 값은 인계에 적힌 원문이다.
    const h = world();
    h.hand(A, OLD, -60);
    assert.equal(h.chat('원문 이름으로 저장', A).replyTo, OLD);
    h.hand(OLD, B, -50);
    assert.equal(h.chat('중간 이름', A).replyTo, B);
    h.reborn(OLD); h.hand(OLD, C, -30);
    assert.equal(h.chat('중간 이름의 새 대화', A).replyTo, B);
  });
}

test('1160: currentHolder도 정규화한 이름으로 견준다(요청자 통지)', () => {
  const at = '2026-01-01T00:00:00Z', move = (from, to, minute) => ({kind: 'handover', phase: 'transferred', from, to,
    handoverId: `${from}${to}${minute}`, t: `2026-01-01T00:0${minute}:00Z`});
  assert.equal(currentHolder('q.a', at, [move('q.a', 'b', 1)]), 'b');
  assert.equal(currentHolder('q-a', at, [move('q.a', 'x.y', 1)]), 'x.y', '원문 이름을 돌려준다');
  assert.equal(currentHolder('q.a', at, [move('q.a', 'b', 1), move('b', 'q-a', 2)]), 'q-a');
  assert.throws(() => currentHolder('q.a', at, [move('q-a', 'b', 1), move('q.a', 'c', 2)]), /두 갈래/);
  assert.equal(currentHolder('q.a', at, [move('qa', 'b', 1)]), 'q.a', '비슷할 뿐인 이름은 다르다');
});

test('1160: 시각이 없는 과거 start도 요청할 때는 새 대화로 본다(successorOf와 같다)', t => {
  const f = fixture(t);
  const legacy = entry => appendStream(f.home, 'ledger.jsonl', entry);
  const start = pid => ({kind: 'start', role: 'old-a', session: 'kadan-old-a', cmd: 'claude', panePid: pid});
  legacy({...start('1'), t: '2025-01-01T00:00:00Z'});
  legacy({kind: 'handover', phase: 'transferred', from: 'old-a', to: 'old-b', taskIds: [], handoverId: 'h', t: '2025-01-02T00:00:00Z'});
  legacy(start('2'));
  const rows = readLedger(f.home);
  assert.equal(successorOf(rows, 'old-a'), null);
  assert.equal(replyHolder('old-a', Infinity, rows), 'old-a');
  assert.equal(f.chat('시각 없는 새 대화', 'old-a').replyTo, 'old-a');
});

// ── 1160 3라운드: 2라운드 수정이 만든 오배송 2건 ──
test('1160: 인계·시작 기록을 다 읽지 못하면 옛 후임에게 보내지 않고 두 통지 모두 실패로 남긴다(실제 kadan send)', t => {
  for (const [fault, sent] of [['없음', [SUPER, ASKER]], ['인계 조회', []], ['시작·종료를 더한 조회', []]]) {
    const f = fixture(t, 'real');
    f.reborn(ASKER); f.hand(ASKER, HEIR, -60); f.reborn(ASKER);
    const d = f.chat('새 대화가 기다림', ASKER);
    assert.equal(d.replyTo, ASKER);
    const {prepare} = DatabaseSync.prototype;
    let failed = 0;
    t.mock.method(DatabaseSync.prototype, 'prepare', function (sql, ...rest) {
      if (/^SELECT seq,payload FROM events WHERE stream IN .* AND stream=\? AND .*kind/s.test(sql)
        && fault === (sql.includes('UNION ALL') ? '시작·종료를 더한 조회' : '인계 조회')) { failed++; throw new Error('조회 실패'); }
      return prepare.call(this, sql, ...rest);
    });
    const saved = f.answer(d);
    t.mock.restoreAll();
    assert.equal(failed, fault === '없음' ? 0 : 1, fault);
    assert.deepEqual(readLedger(f.home).filter(e => e.kind === 'send').map(e => e.role), sent, fault);
    assert.equal(saved.status, 'answered', fault);
    if (fault === '없음') continue;
    assert.deepEqual([saved.delivery.status, saved.replyDelivery.status, saved.replyDelivery.role], ['failed', 'failed', ASKER], fault);
    assert.match(saved.replyDelivery.error, /인계 기록을 읽지 못해/, fault);
  }
});

test('1160: 시각이 없는 과거 start 뒤의 요청·재요청·답이 모두 같은 이름을 고른다', t => {
  for (const dated of [true, false]) {
    const f = fixture(t), legacy = entry => appendStream(f.home, 'ledger.jsonl', entry);
    const start = (pid, day) => legacy({kind: 'start', role: 'old-a', session: 'kadan-old-a', cmd: 'claude', panePid: pid,
      ...(day ? {t: `2025-01-0${day}T00:00:00Z`} : {})});
    start('1', 1);
    legacy({kind: 'handover', phase: 'transferred', from: 'old-a', to: HEIR, taskIds: [], handoverId: 'h', t: '2025-01-02T00:00:00Z'});
    start('2', dated ? 3 : 0);
    assert.equal(successorOf(readLedger(f.home), 'old-a'), null);
    const d = f.chat('누가 받나', 'old-a');
    assert.equal(d.replyTo, 'old-a');
    assert.equal(f.chat('누가 받나', 'old-a').id, d.id, `재요청, 시각 있음=${dated}`);
    assert.equal(f.answer(d).replyDelivery.role, 'old-a', `답, 시각 있음=${dated}`);
    assert.deepEqual(f.calls.map(call => call.role), [SUPER, 'old-a']);
  }
});

test('1160: 시각이 없는 start는 앞줄이 물은 시각보다 뒤면 묻기 전의 새 대화로 보지 않는다', () => {
  const at = '2026-01-01T00:05:00Z', day = minute => `2026-01-01T00:0${minute}:00Z`;
  const start = (panePid, t, role = 'a') => ({kind: 'start', role, session: `kadan-${role}`, cmd: 'claude', panePid, ...(t ? {t} : {})});
  const hand = (from, to, t) => ({kind: 'handover', phase: 'transferred', from, to, handoverId: from + to, t});
  const early = [start(1, day(1)), hand('a', 'b', day(2))];
  assert.equal(replyHolder('a', at, [...early, start(2)]), 'a', '물은 시각 뒤의 줄이 없다');
  assert.equal(replyHolder('a', at, [...early, start(2), start(9, day(6), 'c')]), 'a', '뒤따르는 줄의 시각은 보지 않는다');
  assert.equal(replyHolder('a', at, [start(1, day(1)), hand('a', 'b', day(6)), start(2)]), 'b', '물은 뒤 넘긴 일은 후임이 받는다');
  assert.equal(replyHolder('a', at, [...early, start(9, day(6), 'c'), start(2)]), 'b', '무관한 역할의 줄도 앞선 시각으로 친다');
  assert.equal(replyHolder('a', at, [...early, start(9, day(6), 'c'), start(8, day(3), 'd'), start(2)]), 'b', '시각이 뒤섞이면 가장 늦은 것');
  // 물은 시각이 없으면 인계가 있을 때 정하지 않고 던진다(538).
  for (const missing of [undefined, null, '']) assert.throws(() => replyHolder('a', missing, [...early, start(2)]), /요청 시각 없음/);
});

// ── KDN-TODO-1165: 중간 이름이 새 대화로 다시 쓰인 뒤 넘긴 일은 요청자의 일이 아니다 ──
test('1165: S→B→C 뒤 B의 새 대화가 P에게 넘겨도 --reply-to 없는 답은 C에게 간다', t => {
  for (const kind of ['chat', 'card']) {
    const f = fixture(t), d = f[kind](`${kind}로 물음`);
    f.hand(SUPER, NEXT, 60); f.hand(NEXT, THIRD, 61);
    f.reborn(NEXT, {t: new Date(Date.now() + 62000).toISOString()});
    f.hand(NEXT, HEIR, 63);
    assert.deepEqual(f.answer(d).delivery, {status: 'sent', role: THIRD}, kind);
    assert.deepEqual(f.calls.map(call => call.role), [THIRD]);
  }
  // 새 대화 없이 같은 이름이 두 번 넘겼으면 지금처럼 정하지 않는다.
  const g = fixture(t), asked = g.chat('두 갈래');
  g.hand(SUPER, NEXT, 60); g.hand(NEXT, THIRD, 61); g.hand(NEXT, HEIR, 63);
  assert.match(g.answer(asked).delivery.error, /두 갈래/);
});
