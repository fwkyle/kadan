// Why: 결정 등록·추천대로 진행·완료 저장이 쓰기 잠금을 쥔 채 원장이나 업무 전체를 읽어, 바쁠 때 다른 쓰기가 대기 한도를 넘길 수 있었다
// (KDN-TODO-259). 이제 잠금 전에 읽어 두고 잠금 안에서는 그 뒤에 붙은 줄만 본다. 여기서 보는 것:
// (1) 읽어 둔 뒤 잠금 전에 끼어든 기록이, 명령을 치기 전에 이미 있던 것과 똑같은 결과를 낸다,
// (2) 잠금 안에서 원장을 처음부터 읽거나 훑지 않고, 읽는 줄 수가 원장·업무 크기와 상관없다.
// 자동 전달(automatic-review)의 같은 시험은 tests/automatic-review.test.mjs에 있다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync, StatementSync} from 'node:sqlite';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {appendStream, readStream} from '../src/storage.mjs';
import {CardStore} from '../src/card-store.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {BriefStore} from '../src/human-brief.mjs';
import {DecisionStore, decisionCommand} from '../src/decisions.mjs';
import {autopilotCommand} from '../src/commands/autopilot.mjs';

const SUPER = 'a-슈퍼감독', UP = 't-슈퍼감독', BOSS = 'a-감독', WORKER = 'a-작업자', HEIR = 'a-후임', H = 3_600_000;
const LEDGER = ['ledger.jsonl', 'tasks/events.jsonl', 'mail/events.jsonl', 'system/events.jsonl'];
const WHOLE_TABLE = /^SCAN (events|e)\b/, WHOLE_AREA = /^SEARCH (events|e) USING (COVERING )?INDEX \S+ \(stream=\?\)/;

// fn을 돌리며 첫 쓰기 잠금 직전에 gap을 한 번 부르고, 그 잠금 안에서 events 표에서 넘어온 줄 수와
// 원장 영역(또는 표 전체)을 처음부터 걷는 조회를 모은다(tests/read-ahead.test.mjs의 watchLock과 같은 방식).
function watchLock(t, fn, gap = null) {
  const {exec, prepare} = DatabaseSync.prototype, sqlOf = new WeakMap(), dbOf = new WeakMap();
  const out = {inLock: 0, scans: []};
  let locks = 0, locked = false, muted = false;
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (/^BEGIN IMMEDIATE/.test(sql) && !muted) {
      if (locks === 0 && gap) { muted = true; try { gap(); } finally { muted = false; } }
      const value = exec.call(this, sql);
      locked = ++locks === 1;
      return value;
    }
    if (/^(COMMIT|ROLLBACK)/.test(sql) && !muted) locked = false;
    return exec.call(this, sql);
  });
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql, ...rest) {
    const statement = prepare.call(this, sql, ...rest);
    sqlOf.set(statement, sql); dbOf.set(statement, this);
    return statement;
  });
  const {all, get, iterate} = StatementSync.prototype;
  const seen = (statement, args, count) => {
    const sql = sqlOf.get(statement) ?? '';
    if (!locked || muted || !/\bevents\b/.test(sql)) return;
    out.inLock += count;
    const ledger = LEDGER.some(name => args.includes(name) || sql.includes(name));
    const plan = all.call(prepare.call(dbOf.get(statement), `EXPLAIN QUERY PLAN ${sql}`));
    if (plan.some(({detail}) => WHOLE_TABLE.test(detail) || ledger && WHOLE_AREA.test(detail))) out.scans.push(sql);
  };
  t.mock.method(StatementSync.prototype, 'all', function (...args) {
    const rows = all.apply(this, args); seen(this, args, rows.length); return rows;
  });
  t.mock.method(StatementSync.prototype, 'get', function (...args) {
    const row = get.apply(this, args); seen(this, args, row ? 1 : 0); return row;
  });
  t.mock.method(StatementSync.prototype, 'iterate', function (...args) {
    const rows = [...iterate.apply(this, args)]; seen(this, args, rows.length); return rows[Symbol.iterator]();
  });
  try { out.value = fn(); } catch (error) { out.error = error; } finally { t.mock.restoreAll(); }
  assert.ok(locks > 0, '쓰기 잠금을 지났다');
  return out;
}

function fixture({size = 1} = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-lock-reads-'));
  const cards = new CardStore(home), works = new WorkStore(home), say = entry => appendLedger(entry, home);
  const table = path.join(home, 'hierarchy.json');
  fs.writeFileSync(table, JSON.stringify({[SUPER]: UP, [UP]: '@user', [BOSS]: SUPER}));
  say({kind: 'hierarchy-loaded', path: table, hash: 'x', by: 'watch'});
  for (const role of [SUPER, UP]) say({kind: 'start', role, session: `kadan-${role}`, roleProfile: 'super'});
  const makeWork = (id, board = 'p') => works.create({key: `r/${id}`, title: id, goal: 'g', scope: 's', acceptance: 'a',
    owner: BOSS, repoPath: home, board});
  const change = (key, action, fields) =>
    works.change(key, action, fields, {revision: works.get(key).revision, by: BOSS, note: '변경'});
  for (let i = 0; i < size; i++) {
    makeWork(`other-${i}`, 'q');
    change(`r/other-${i}`, 'update', {progress: '무관'});
    say({kind: 'alert', by: 'watch', alertKind: '무관', role: 'q'});
    say({kind: 'send', by: 'q-갑', role: 'q-을', digest: `무관-${i}`, mailId: `무관-${i}`, transport: 'mailbox'});
    say({kind: 'plan', board: 'q', taskId: `무관-${i}`, by: 'q'});
  }
  makeWork('w');
  cards.create({repo: 'r', id: 'loose', repoPath: home, body: '# 업무 밖 카드'});
  cards.update('r/loose', {status: 'assigned', scope: '범위', board: 'p', role: WORKER, rallyId: 'x', rallyTitle: '묶음',
    rallyRound: '1', rallyStep: 'implementation'}, {revision: 1, by: BOSS, note: '배정'});
  const store = new DecisionStore(home, {notify: () => {}, userNotify: () => null, threadNote: () => {}});
  return {home, cards, works, say, table, makeWork, change, store,
    note: (noteKind, extra = {}) => say({kind: 'autopilot-note', by: SUPER, work: 'r/w', noteKind, text: '시험', ...extra})};
}
// 매번 달라지는 값(무작위 ID·시각·임시 홈)만 지우고 비교한다.
const plain = (f, value) => JSON.parse(JSON.stringify(value ?? null).replaceAll(f.home, '<홈>')
  .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, '<ID>').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<시각>'));
const outcome = (f, out) => plain(f, {error: out.error?.message ?? null, code: out.error?.exitCode ?? null, value: out.value,
  decisions: readStream(f.home, 'decisions/events.jsonl', {optional: true}), tasks: readLedger(f.home).filter(e => e.kind !== 'start')});

// 같은 홈 두 벌: 한쪽은 명령 전에 붙이고, 한쪽은 읽어 둔 뒤 첫 쓰기 잠금 직전에 붙인다.
function sameAsBefore(t, {prepare = () => ({}), run}, gap, check) {
  const [before, between] = [true, false].map(first => {
    const f = fixture();
    Object.assign(f, prepare(f));
    if (first) gap(f);
    const out = watchLock(t, () => run(f), first ? null : () => gap(f));
    return {f, out, result: outcome(f, out)};
  });
  assert.deepEqual(between.result, before.result);
  check(between.out, between.f);
}
const ok = out => assert.ifError(out.error);
const refused = pattern => out => assert.match(out.error?.message ?? '(거절하지 않음)', pattern);

// ── 결정 등록 ────────────────────────────────────────────────────────────────
const ask = (f, extra = {}) => f.store.request('r/loose', {question: '갈까요?', options: ['예', '아니오'], recommendation: '예',
  reason: '- 확인 경로 없음: 시험', ...extra}, SUPER);
const noWork = {run: f => ask(f)}, replyTo = {run: f => ask(f, {work: 'r/w', replyTo: '새-감독'})};
const reversible = {run: f => ask(f, {work: 'r/w', reversible: '브랜치를 지운다', notProhibited: true})};
for (const [name, action, gap, check] of [
  ['업무 없음 · 끼지 않음', noWork, () => {}, refused(/--work로 적으세요: r\/w\. /)],
  ['업무 없음 · 그 카드가 업무에 연결됨', noWork,
    f => f.change('r/w', 'link', {execution: 'r/loose', phase: 'implementation', round: '1'}), ok],
  ['업무 없음 · 같은 판에 업무가 생김', noWork, f => f.makeWork('late'), refused(/: r\/late, r\/w\. /)],
  ['업무 없음 · 막던 업무가 보류됨', noWork, f => f.change('r/w', 'update', {status: 'hold'}), ok],
  ['업무 없음 · 막던 업무가 다른 판으로 감', noWork, f => f.change('r/w', 'update', {board: 'z'}), ok],
  ['업무 없음 · 업무 이력 손상', noWork,
    f => appendStream(f.home, 'works/r/w/events.jsonl', {key: 'r/w', revision: 9, status: 'open'}), refused(/업무 이력 손상/)],
  ['답할 곳 · 끼지 않음', replyTo, () => {}, refused(/알 수 없는 역할: 새-감독/)],
  ['답할 곳 · 그 역할이 시작됨', replyTo, f => f.say({kind: 'start', role: '새-감독', session: 'kadan-새-감독'}), ok],
  ['답할 곳 · 관계표에 오름', replyTo, f => {
    const file = path.join(f.home, 'next.json');
    fs.writeFileSync(file, JSON.stringify({[SUPER]: UP, [UP]: '@user', '새-감독': SUPER}));
    f.say({kind: 'hierarchy-loaded', path: file, hash: 'y', by: 'watch'});
  }, ok],
  ['답할 곳 · 원장 손상', replyTo, f => appendStream(f.home, 'ledger.jsonl', {broken: '손상 줄'}), refused(/원장 손상: 원 질문 감독/)],
  ['되돌리기 · 끼지 않음', reversible, () => {}, ok],
  ['되돌리기 · 보류 기록이 붙음', reversible, f => f.note('hold', {holdKind: '정책'}), refused(/풀리지 않은 보류·관문 거절 기록이 1건/)],
  ['되돌리기 · 원장 손상', reversible, f => appendStream(f.home, 'ledger.jsonl', {broken: '손상 줄'}), refused(/기록을 읽지 못했거나/)],
]) test(`결정 등록 사이에 끼어든 기록: ${name}`, t => sameAsBefore(t, action, gap, check));

// ── 추천대로 진행 ────────────────────────────────────────────────────────────
test('결정 등록: 다른 업무의 현재값만 이력과 어긋난 때는 손상이 아니라 예전 판정이 나온다', () => {
  const f = fixture();
  const db = new DatabaseSync(path.join(f.home, 'kadan.sqlite'));
  try {
    const {changes} = db.prepare("UPDATE heads SET payload = json_set(payload, '$.title', '어긋남') WHERE stream = ?")
      .run('works/r/w/events.jsonl');
    assert.equal(changes, 1);
  } finally { db.close(); }
  assert.throws(() => ask(f), /업무 연결 필요: .*r\/w/);
});

// 새 줄은 이력(events)에 남았는데 현재값(heads)만 옛 순번에 머문 손상. 현재값만 보고 이어 읽으면 그 줄을 놓친다.
function staleHead(f, stream, fn) {
  const db = sql => {
    const connection = new DatabaseSync(path.join(f.home, 'kadan.sqlite'));
    try { connection.exec(sql); } finally { connection.close(); }
  };
  db(`CREATE TRIGGER stale_head BEFORE INSERT ON heads WHEN NEW.stream='${stream}' BEGIN SELECT RAISE(IGNORE); END`);
  try { fn(); } finally { db('DROP TRIGGER stale_head'); }
}
for (const [name, early] of [['읽어 둔 뒤', false], ['처음부터', true]]) {
  test(`결정 등록: ${name} 업무의 현재값이 이력보다 뒤처져도 이력으로 판정한다`, t => {
    const f = fixture(), hold = () => staleHead(f, 'works/r/w/events.jsonl',
      () => f.change('r/w', 'update', {status: 'hold'}));
    if (early) hold();
    const out = watchLock(t, () => ask(f), early ? null : hold);
    ok(out); assert.equal(out.value.status, 'open');
  });
  test(`결정 등록: ${name} 원장의 현재값이 뒤처져도 보류 기록을 놓치지 않는다`, t => {
    const f = fixture(), hold = () => staleHead(f, 'system/events.jsonl', () => f.note('hold', {holdKind: '정책'}));
    if (early) hold();
    refused(/풀리지 않은 보류·관문 거절 기록이 1건/)(watchLock(t, () => reversible.run(f), early ? null : hold));
  });
}

const deps = {now: () => Date.now() - 1000, sendMail: () => ({ok: true, mailId: 'm'}), notify: () => {}};
const autopilot = (f, args, flags = {}) => autopilotCommand(args, flags, {home: f.home, by: '사람', deps});
const proceed = {
  prepare: f => {
    autopilot(f, ['on', '밤'], {level: 'full'});
    return {asked: ask(f, {work: 'r/w', reversible: '브랜치를 지운다', notProhibited: true}), by: SUPER};
  },
  run: f => decisionCommand(['proceed', f.asked.id], {revision: 1},
    {home: f.home, by: f.by, now: () => Date.now() + 3 * H, notify: () => {}, userNotify: () => null}),
};
for (const [name, gap, check, extra] of [
  ['끼지 않음', () => {}, out => { ok(out); assert.equal(out.value.decision.revision, 2); }],
  ['무관한 감시 줄', f => f.say({kind: 'alert', by: 'watch', alertKind: '무관', role: 'q'}), ok],
  ['Autopilot을 끔', f => autopilot(f, ['off']), refused(/추천대로 진행할 수 없습니다/)],
  ['업무 보류 기록', f => f.note('hold', {holdKind: '정책'}), refused(/풀리지 않은 보류/)],
  ['사용자가 답함', f => f.store.answer(f.asked.id, {revision: 1, choice: '아니오'}, '사람'), refused(/추천대로 진행할 수 없습니다/)],
  ['상위가 부름 · 관계표에서 빠짐', f => {
    const file = path.join(f.home, 'next.json');
    fs.writeFileSync(file, JSON.stringify({[SUPER]: '@user', [UP]: '@user'}));
    f.say({kind: 'hierarchy-loaded', path: file, hash: 'y', by: 'watch'});
  }, refused(/가장 가까운 슈퍼감독만/), {by: 'z-역할'}],
]) test(`추천대로 진행 사이에 끼어든 기록: ${name}`, t =>
  sameAsBefore(t, {...proceed, prepare: f => ({...proceed.prepare(f), ...extra})}, gap, check));

test('추천대로 진행: 끈 기록이 이력에만 남고 현재값이 뒤처져도 거절하고 저장하지 않는다', t => {
  const f = fixture();
  Object.assign(f, proceed.prepare(f));
  const turnOff = () => staleHead(f, 'system/events.jsonl', () => autopilot(f, ['off']));
  const out = watchLock(t, () => proceed.run(f), turnOff);
  refused(/Autopilot이 꺼져 있습니다/)(out);
  assert.deepEqual(f.store.list().map(d => [d.revision, 'proceeded' in d]), [[1, false]]);
});
test('추천대로 진행: 명령을 받은 뒤 Autopilot이 꺼졌다 다시 켜지면 거절한다', t => {
  const f = fixture();
  Object.assign(f, proceed.prepare(f));
  const out = watchLock(t, () => proceed.run(f), () => {
    autopilot(f, ['off']);
    autopilotCommand(['on', '다시'], {level: 'full'}, {home: f.home, by: '사람', deps: {...deps, now: () => Date.now()}});
  });
  refused(/켜짐 구간이 바뀌었습니다/)(out);
  assert.equal(f.store.get(f.asked.id).revision, 1);
});

// ── 완료 저장 ────────────────────────────────────────────────────────────────
const dispatch = (f, mailId, extra = {}) => f.say({kind: 'send', by: BOSS, role: WORKER, taskId: 'loose', executionKey: 'r/loose',
  digest: mailId, mailId, ...extra});
const handover = (f, from, to) => f.say({kind: 'handover', phase: 'transferred', handoverId: `${from}-${to}`, from, to,
  taskIds: ['r/loose'], by: BOSS});
const farHandover = f => f.say({kind: 'handover', phase: 'transferred', handoverId: '무관', from: 'q-갑', to: 'q-을',
  taskIds: ['q/far'], by: 'q'});
const finish = {
  prepare: f => { dispatch(f, 'first'); return {role: WORKER}; },
  run: f => f.say({kind: 'done', role: f.role, by: f.role, taskId: 'loose', executionKey: 'r/loose', result: 'ok'}),
};
const repliedTo = mailId => (out, f) => {
  ok(out);
  assert.deepEqual(readLedger(f.home).filter(e => e.systemGenerated === 'task-completion').map(e => e.replyTo), mailId ? [mailId] : []);
};
for (const [name, gap, check, role = WORKER] of [
  ['끼지 않음', () => {}, repliedTo('first')],
  ['무관한 발령·우편·감시 줄', f => {
    dispatch(f, 'far', {role: 'q-을', taskId: 'far', executionKey: 'q/far'});
    f.say({kind: 'send', by: 'q-갑', role: 'q-을', digest: 'm', mailId: 'm', transport: 'mailbox'});
    f.say({kind: 'alert', by: 'watch', alertKind: '무관', role: 'q'});
  }, repliedTo('first')],
  ['같은 실행을 다시 발령', f => dispatch(f, 'second'), repliedTo('second')],
  ['정식 주소로 다시 발령', f => dispatch(f, 'second', {taskId: 'r/loose', executionKey: undefined}), repliedTo('second')],
  ['다른 저장소의 같은 짧은 ID', f => dispatch(f, 'second', {taskId: 'q/loose', executionKey: undefined}), (out, f) => ok(out, f)],
  ['후임에게 인계', f => handover(f, WORKER, HEIR), repliedTo('first'), HEIR],
  ['인계하고 다시 발령', f => { handover(f, WORKER, HEIR); dispatch(f, 'second', {role: HEIR}); }, repliedTo('second'), HEIR],
  ['같은 완료가 먼저 저장됨', f => finish.run(f), (out, f) => ok(out, f)],
  ['널 문자가 든 줄', f => dispatch(f, 'second', {taskId: 'x\u0000/loose', executionKey: undefined}), (out, f) => ok(out, f)],
  ['무관한 카드의 확정 인계', f => farHandover(f), repliedTo('first')],
  ['무관한 인계와 다시 발령', f => { farHandover(f); dispatch(f, 'second'); }, repliedTo('second')],
]) test(`완료 저장 사이에 끼어든 기록: ${name}`, t =>
  sameAsBefore(t, {...finish, prepare: f => ({...finish.prepare(f), role})}, gap, (out, f) => {
    check(out, f);
    assert.deepEqual(out.scans, [], '잠금 안에서는 새로 붙은 줄만 읽는다');
  }));

// 마지막 번호를 읽은 뒤 후보를 찾기 전에 붙은 줄은 미리 찾은 후보와 새 줄 양쪽에 나온다. 한 번만 세야 한다.
test('완료 저장: 번호를 읽고 후보를 찾는 사이에 붙은 줄을 두 번 세지 않는다', t => {
  const f = fixture(), {prepare, close} = DatabaseSync.prototype, {all} = StatementSync.prototype, found = [];
  Object.assign(f, finish.prepare(f));
  let state = 'idle';
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql, ...rest) {
    if (state === 'idle' && /max\(rowid\)/.test(sql)) state = 'armed';
    return prepare.call(this, sql, ...rest);
  });
  t.mock.method(DatabaseSync.prototype, 'close', function () {
    close.call(this);
    if (state === 'armed') { state = 'done'; farHandover(f); dispatch(f, 'second'); }
  });
  t.mock.method(StatementSync.prototype, 'all', function (...args) {
    const rows = all.apply(this, args);
    if (/ORDER BY stream,seq/.test(this.sourceSQL) && this.sourceSQL.includes('$.phase')) found.push(rows.length);
    return rows;
  });
  const parsed = new Map(), {parse} = JSON;
  t.mock.method(JSON, 'parse', (text, ...rest) => {
    if (found.length === 2 && /"mailId":"second"/.test(text)) parsed.set(text, (parsed.get(text) ?? 0) + 1);
    return parse(text, ...rest);
  });
  finish.run(f);
  t.mock.restoreAll();
  assert.equal(state, 'done');
  assert.equal(found.length, 2, '잠금 밖에서 한 번, 잠금 안에서 새 줄만 한 번');
  assert.ok(found[1] > 0, '새 줄 조회에도 같은 줄이 나온다');
  assert.ok(parsed.size > 0 && [...parsed.values()].every(count => count === 1), '같은 줄을 한 번만 센다');
  repliedTo('second')({}, f);
});

// 옛 원장(ledger.jsonl)에 줄이 붙었으면 합치지 않고 잠금 안에서 처음부터 찾는다.
test('완료 저장 사이에 옛 원장에 줄이 붙으면 후보를 처음부터 다시 찾는다', t => {
  const legacy = f => appendStream(f.home, 'ledger.jsonl', {t: new Date().toISOString(), kind: 'handover',
    phase: 'transferred', handoverId: '옛', from: 'q-갑', to: 'q-을', taskIds: ['q/far'], by: 'q'});
  sameAsBefore(t, finish, legacy, (out, f) => {
    repliedTo('first')(out, f);
    assert.equal(out.scans.length, 1);
  });
});

// ── 잠금 안에서 읽는 양 ──────────────────────────────────────────────────────
for (const [name, action] of Object.entries({
  '결정 등록(업무 없음)': {...noWork, prepare: f => { f.change('r/w', 'link', {execution: 'r/loose', phase: 'implementation', round: '1'}); }},
  '결정 등록(답할 곳)': {run: f => ask(f, {work: 'r/w', replyTo: SUPER})},
  '결정 등록(되돌리기)': reversible, '추천대로 진행': proceed, '완료 저장': finish,
  // 설명 저장은 카드 한 장의 이력과 본문만 읽는다. 카드 본문 파일은 사건 없이 바뀔 수 있어 잠금 안에서 읽어야 한다.
  '카드 설명 저장': {run: f => new BriefStore(f.home).write('r/loose', {revision: 2, title: '제목', workstream: '묶음'}, BOSS)},
})) test(`${name}: 쓰기 잠금 안에서 원장을 훑지 않고, 읽는 줄 수가 원장·업무 수와 상관없다`, t => {
  const [small, large] = [2, 14].map(size => {
    const f = fixture({size});
    Object.assign(f, action.prepare?.(f));
    const out = watchLock(t, () => action.run(f));
    ok(out);
    assert.deepEqual(out.scans, []);
    return out.inLock;
  });
  assert.equal(large, small);
});
