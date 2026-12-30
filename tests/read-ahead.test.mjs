// Why: 감시 보고 저장과 업무 마감이 쓰기 잠금을 쥔 채 원장·카드·업무를 처음부터 읽어, 바쁠 때 다른 쓰기가 대기 한도(15초)를 넘겨
// 실패할 수 있었다(TODO:KDN-TODO-259·484). 이제 잠금 전에 한 번 읽어 두고 잠금 안에서는 그 뒤에 붙은 줄만 읽는다. 여기서 보는 것:
// (1) 잠금 안에서 읽는 이력(events) 줄 수가 원장·카드·업무 크기와 상관없고 그 표를 처음부터 훑는 조회도 없다,
// (2) 읽어 둔 뒤 잠금 전에 끼어든 기록도 처음부터 읽은 것과 같은 판정을 낸다,
// (3) 손상은 예전과 같은 오류이고 아무것도 기록하지 않는다, (4) 곧 거절될 요청은 큰 읽기를 하지 않는다.
// 방법: 제품 코드에 시험용 고리를 두지 않는다. 첫 BEGIN IMMEDIATE 직전에 줄을 붙이고, 잠금 안에서 events 표에서 넘어온 줄을 센다.
// 카드·업무의 현재값(heads)은 카드·업무마다 한 줄씩 읽으므로 그 수에 비례한다. 여기서는 세지 않는다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync, StatementSync} from 'node:sqlite';
import {createDatabase, storagePath, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {incrementalInfo, resetIncremental} from '../src/ledger-incremental.mjs';
import {CardStore} from '../src/card-store.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {Mailbox} from '../src/mailbox.mjs';
import {WatchReports} from '../src/watch-report.mjs';
import {COMMANDS} from '../src/cli.mjs';
import {floor} from '../src/floor.mjs';
import {createReadAhead} from '../src/read-ahead.mjs';

const BOSS = 'p-감독', WORKER = 'p-작업자', HEIR = 'p-후임', TOP = 'p-총괄';
const LEDGER = ['ledger.jsonl', 'tasks/events.jsonl', 'mail/events.jsonl', 'system/events.jsonl'];
const parents = new Map([[WORKER, BOSS], [HEIR, BOSS], [BOSS, TOP], [TOP, '@user']]);
const tick = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3);

// fn을 돌리며 첫 쓰기 잠금 직전에 gap을 한 번 부른다.
// inLock: 첫 쓰기 잠금 안에서 events 표에서 넘어온 줄 수. whole: 원장 영역 하나를 처음부터 읽은 횟수(잠금 안·밖 따로).
// 업무마다 현재값(heads) 한 줄을 이력 끝줄과 대조하는 조회(work-store.mjs listMatching)는 이력을 넘겨주지 않으므로 current로 따로 센다.
// scans: 그 잠금 안에서 events 표 전체나 원장 영역 하나를 처음부터 걷는 조회. 한 줄만 돌려줘도 원장 크기만큼 걸리므로
// 줄 수로는 보이지 않는다. 영역만으로 찾는 조회는 색인을 써도 그 영역을 모두 걷는다(카드·업무 영역은 짧아 세지 않는다).
// 원장 영역의 끝값(max(seq))이나 앞 몇 줄(LIMIT)만 보는 조회는 걷지 않지만 실행 계획이 같아 함께 잡힌다(지금 잠금 안에는 없다).
const CURRENT = /\bFROM heads h WHERE h\.stream>='works\/'/;
const WHOLE_TABLE = /^SCAN (events|e)\b/, WHOLE_AREA = /^SEARCH (events|e) USING (COVERING )?INDEX \S+ \(stream=\?\)/;
function watchLock(t, fn, gap = null) {
  const {exec, prepare} = DatabaseSync.prototype, {all, iterate, get} = StatementSync.prototype;
  const sqlOf = new WeakMap(), dbOf = new WeakMap();
  const out = {inLock: 0, current: 0, scans: [], whole: {inside: 0, outside: 0}, locks: 0};
  let pending = gap, locked = false, muted = false;
  const seen = (statement, args, rows) => {
    const sql = sqlOf.get(statement) ?? '';
    if (muted || !/\bevents\b/.test(sql)) return;
    if (locked && out.locks === 1) {
      out[CURRENT.test(sql) ? 'current' : 'inLock'] += rows;
      const plan = all.call(prepare.call(dbOf.get(statement), `EXPLAIN QUERY PLAN ${sql}`));
      const ledger = LEDGER.some(name => args.includes(name) || sql.includes(name));
      if (plan.some(({detail}) => WHOLE_TABLE.test(detail) || (ledger && WHOLE_AREA.test(detail)))) out.scans.push(sql);
    }
    if (rows !== null && /FROM events WHERE stream=\? ORDER BY seq/.test(sql) && LEDGER.includes(args.at(-1))) {
      out.whole[locked ? 'inside' : 'outside']++;
    }
  };
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (/^BEGIN IMMEDIATE/.test(sql)) {
      if (pending) { const run = pending; pending = null; muted = true; try { run(); } finally { muted = false; } }
      const value = exec.call(this, sql);
      if (!muted) { locked = true; out.locks++; }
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
  if (gap) assert.equal(pending, null, '끼워 넣을 자리를 지났다');
  return out;
}

// size: 이 일과 무관한 카드·업무·원장 줄의 수. 잠금 안의 읽기가 이 값에 따라 늘면 안 된다.
function fixture({size = 1} = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-read-ahead-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  const cards = new CardStore(home), works = new WorkStore(home);
  const say = entry => appendLedger(entry, home);
  const rows = kind => readLedger(home).filter(e => !kind || e.kind === kind);
  for (const [i, role] of [WORKER, BOSS, HEIR, TOP].entries()) {
    say({kind: 'start', role, session: `kadan-${role}`, panePid: i + 1});
  }
  const patch = (key, fields, by = BOSS) =>
    cards.update(key, fields, {revision: cards.get(key).revision, by, note: '변경'});
  const makeWork = (id, owner = BOSS) => works.create({key: `r/${id}`, title: id, goal: 'g', scope: 's',
    acceptance: 'a', owner, repoPath: home, board: 'p'});
  const change = (key, action, fields = {}, {by = BOSS, ...opts} = {}) =>
    works.change(key, action, fields, {revision: works.get(key).revision, by, note: '변경', ...opts});
  const execution = (work, role = WORKER) => {
    const before = new Set(works.get(work).executions.map(x => x.key));
    change(work, 'execute', {title: '실행', body: '본문', phase: 'implementation', round: '1'});
    const key = works.get(work).executions.find(x => !before.has(x.key)).key;
    patch(key, {status: 'assigned', scope: '범위', board: 'p', role, rallyId: `r-${key.split('/')[1]}`, rallyTitle: '묶음',
      rallyRound: '1', rallyStep: 'implementation'});
    tick();
    return key;
  };
  const send = (key, role = WORKER) => {
    tick();
    say({kind: 'send', by: BOSS, role, taskId: key.split('/')[1], executionKey: key, digest: `${role}-${key}`});
    tick();
  };
  const done = (key, role = WORKER, result = 'ok') => {
    tick(); say({kind: 'done', by: role, role, taskId: key.split('/')[1], executionKey: key, result}); tick();
  };
  for (let i = 0; i < size; i++) {
    makeWork(`other-${i}`, 'q-감독');
    change(`r/other-${i}`, 'update', {progress: '무관한 진행'}, {by: 'q-감독'});
    cards.create({repo: 'r', id: `loose-${i}`, repoPath: home, body: '# 무관한 카드'});
    say({kind: 'alert', by: 'watch', alertKind: '무관', role: 'q-무관'});
    new Mailbox(home, 'q-무관').send({by: 'q-보낸이', message: `무관한 우편 ${i}`});
  }
  makeWork('w');
  const key = execution('r/w'); send(key);
  const f = {home, cards, works, say, rows, patch, makeWork, change, execution, send, done, key, sent: [],
    at: () => Date.now(), live: [WORKER, BOSS, HEIR, TOP]};
  f.options = {home, now: () => f.at(),
    floor: {list: () => f.live.map((role, i) => ({session: `kadan-${role}`, pid: i + 1}))},
    send: (role, message) => f.sent.push({role, message})};
  // 예전 길: 읽개를 주지 않으면 잠금 안에서 원장·카드·업무를 처음부터 읽는다. 새 길: watch-report 명령이 주는 읽개.
  f.before = () => new WatchReports(f.options);
  f.now = () => new WatchReports({...f.options, ...createReadAhead(home)});
  f.request = (extra = {}) => f.before().request({source: 'stall', role: WORKER, parents, ...extra});
  return f;
}

// ── 1. 잠금 안에서 읽는 줄 수 ───────────────────────────────────────────────
const report = (source, verdict) => ({
  prepare: f => { if (source === 'progress') f.patch(f.key, {activity: 'running'}, WORKER);
    f.job = f.request({source, ...(source === 'supervisor-health' ? {role: BOSS} : {}),
      ...(source === 'progress' ? {taskId: f.key.split('/')[1]} : {})}); },
  run: f => f.now().submit(f.job.requestId, verdict, '이유'),
  check: value => assert.equal(value.accepted, true),
});
const ACTIONS = {
  '감시 보고(정상)': report('stall', '진행중'),
  '감시 보고(멈춤)': report('stall', '정체'),
  '감시 보고(진행 점검)': report('progress', '입력대기'),
  '감시 보고(감독 관찰)': report('supervisor-health', '응답장애'),
  '업무 완료': {prepare: f => f.done(f.key), run: f => f.change('r/w', 'complete', {result: '근거'}),
    check: value => assert.equal(value.status, 'done')},
  '업무 취소': {prepare: f => f.done(f.key), run: f => f.change('r/w', 'cancel', {result: '근거'}),
    check: value => assert.equal(value.status, 'cancelled')},
  '업무 다시 열기': {prepare: f => { f.done(f.key); f.change('r/w', 'complete', {result: '근거'}); },
    run: f => f.change('r/w', 'reopen'), check: value => assert.equal(value.status, 'open')},
  '우편 연결': {prepare: f => { f.mail = new Mailbox(f.home, WORKER).send({by: BOSS, message: '연결할 우편'}).mailId; },
    run: f => f.change('r/w', 'mail', {mail: f.mail}), check: (value, f) => assert.deepEqual(value.mailRefs, [f.mail])},
  '실행 만들기': {prepare: () => {}, run: f => f.change('r/w', 'execute',
    {title: '실행', body: '본문', phase: 'review', round: '1'}), check: value => assert.equal(value.executions.length, 2)},
  '실행 연결': {prepare: f => f.cards.create({repo: 'r', id: 'plain', repoPath: f.home, body: '# 연결할 카드'}),
    run: f => f.change('r/w', 'link', {execution: 'r/plain', phase: 'review', round: '1'}),
    check: value => assert.equal(value.executions.length, 2)},
};
for (const [name, {prepare, run, check}] of Object.entries(ACTIONS)) {
  test(`${name}: 쓰기 잠금 안에서 원장을 처음부터 읽지 않고, 읽는 이력 줄 수가 원장·카드·업무 수와 상관없다`, t => {
    const [small, large] = [2, 12].map(size => {
      const works = size + 1, perWork = name === '실행 연결' ? 1 : 0;
      const f = fixture({size});
      prepare(f);
      const out = watchLock(t, () => run(f));
      assert.ifError(out.error);
      check(out.value, f);
      assert.equal(out.whole.inside, 0, '잠금 안에서 원장 영역을 처음부터 읽은 횟수');
      assert.deepEqual(out.scans, [], '잠금 안에서 events 표나 원장 영역을 처음부터 걷는 조회');
      assert.equal(out.current, works * perWork, '업무 현재값은 필요한 변경에서만 업무마다 한 줄');
      return out.inLock;
    });
    assert.equal(large, small);
  });
}

test('읽어 둔 뒤 잠금 전에 붙은 줄은 잠금 안에서 그 줄만 읽는다', t => {
  const counts = [0, 3].map(added => {
    const f = fixture(); f.done(f.key);
    const out = watchLock(t, () => f.change('r/w', 'complete', {result: '근거'}), () => {
      for (let i = 0; i < added; i++) f.say({kind: 'alert', by: 'watch', alertKind: '무관', role: 'q-무관'});
    });
    assert.ifError(out.error);
    assert.equal(out.whole.inside, 0);
    return out.inLock;
  });
  // 붙은 줄 셋과, 이어 읽기가 앞 끝줄이 그대로인지 확인하려고 읽는 한 줄이다.
  assert.equal(counts[1] - counts[0], 4);
});

// ── 2. 읽어 둔 뒤 끼어든 기록 ───────────────────────────────────────────────
// 같은 홈 상태를 두 벌 만들어 예전 길과 새 길에 같은 줄을 끼운다. 판정이 같아야 하고, 기대한 판정이어야 한다.
const result = (out, f) => out.error ? {error: out.error.message}
  : {accepted: out.value.accepted, staleReason: out.value.staleReason ?? null, notify: out.value.notify,
    duplicate: out.value.duplicate, level: out.value.level, consecutive: out.value.consecutive,
    idleWithoutAsk: out.value.idleWithoutAsk ?? false, recipient: out.value.recipient ?? null,
    delivery: out.value.delivery ?? null, sent: f.sent.map(x => x.role),
    reports: f.rows('watch-ai-report').length};
const handover = (f, from, to, taskIds = []) => {
  tick();
  f.say({kind: 'handover', phase: 'transferred', handoverId: `h-${from}-${to}`, from, to, taskIds, by: BOSS});
  tick();
};
const STALE = {accepted: false, notify: false, sent: []};
const REPORT_GAPS = {
  '아무것도 끼지 않음': [() => {}, {accepted: true, notify: true, sent: [BOSS]}],
  '무관한 카드·업무·우편': [f => {
    f.patch('r/loose-0', {status: 'ready', scope: '범위', board: 'q', role: 'q-작업자'}, 'q-감독');
    f.change('r/other-0', 'update', {progress: '또 진행'}, {by: 'q-감독'});
    new Mailbox(f.home, 'q-무관').send({by: 'q-보낸이', message: '끼어든 우편'});
  }, {accepted: true, notify: true, sent: [BOSS]}],
  '작업자를 새로 띄움': [f => { tick(); f.say({kind: 'start', role: WORKER, session: `kadan-${WORKER}`, panePid: 99}); },
    {...STALE, staleReason: 'responsibility-changed'}],
  '같은 실행을 다시 발령': [f => f.send(f.key), {...STALE, staleReason: 'responsibility-changed'}],
  '실행 완료': [f => f.done(f.key), {...STALE, staleReason: 'responsibility-changed'}],
  '확정 인계': [f => handover(f, WORKER, HEIR, [f.key]), {...STALE, staleReason: 'responsibility-changed'}],
  '카드를 손으로 닫음': [f => f.patch(f.key, {status: 'done'}), {...STALE, staleReason: 'responsibility-changed'}],
  '작업자가 대기로 바꿈': [f => f.patch(f.key, {activity: 'waiting'}, WORKER),
    {...STALE, staleReason: 'responsibility-changed'}],
  '업무를 보류로 바꿈': [f => f.change('r/w', 'update', {status: 'hold'}), {...STALE, staleReason: 'responsibility-changed'}],
  '감시기가 호출을 끝냄': [f => f.say({kind: 'watch-ai-call', requestId: f.job.requestId, reason: 'timeout'}),
    {...STALE, staleReason: 'call-recorded'}],
  '같은 대상의 새 호출': [f => f.request(), {...STALE, staleReason: 'superseded-request'}],
  '다른 프로세스가 먼저 보고': [f => new WatchReports({...f.options, send: () => {}}).submit(f.job.requestId, '정체', '먼저'),
    {accepted: true, duplicate: true, sent: []}],
};
for (const [name, [gap, expected]] of Object.entries(REPORT_GAPS)) {
  test(`감시 보고 사이에 끼어든 기록: ${name}`, t => {
    const [old, now] = ['before', 'now'].map(way => {
      const f = fixture();
      f.job = f.request();
      const out = watchLock(t, () => f[way]().submit(f.job.requestId, '정체', '멈춤'), () => gap(f));
      if (way === 'now') assert.equal(out.whole.inside, 0);
      return result(out, f);
    });
    assert.deepEqual(now, old);
    for (const [field, value] of Object.entries(expected)) assert.deepEqual(now[field], value, field);
  });
}

// 진행 점검: 질문을 보내고 기다리는 입력 대기는 정상, 묻지 않은 입력 대기는 감독에게 알린다.
for (const [name, gap, idle] of [
  ['묻지 않음', () => {}, true],
  ['그사이 감독에게 질문함', f => new Mailbox(f.home, BOSS).send({by: WORKER, message: '질문', expectReply: true,
    executionKey: f.key}), false],
]) {
  test(`진행 점검의 입력 대기 판정: ${name}`, t => {
    const [old, now] = ['before', 'now'].map(way => {
      const f = fixture();
      ACTIONS['감시 보고(진행 점검)'].prepare(f);
      const out = watchLock(t, () => f[way]().submit(f.job.requestId, '입력대기', '멈춤'), () => gap(f));
      return result(out, f);
    });
    assert.deepEqual(now, old);
    assert.equal(now.accepted, true);
    assert.equal(now.idleWithoutAsk, idle);
    assert.deepEqual(now.sent, idle ? [BOSS] : []);
  });
}

// 책임 지문은 감시기가 만든 요청과 견주는 값이다. 읽는 방법이 달라도 같아야 한다.
test('책임 지문은 예전 읽기와 새 읽개에서 같다(작업자·진행 점검·감독 관찰, 인계·재배정 뒤)', () => {
  const f = fixture({size: 3}), second = f.execution('r/w', HEIR);
  f.send(second, HEIR); handover(f, WORKER, HEIR, [f.key]); f.patch(f.key, {activity: 'running'}, HEIR);
  f.change('r/w', 'update', {owner: TOP}); handover(f, TOP, BOSS);
  const readers = createReadAhead(f.home);
  for (const [source, role, taskId] of [['stall', HEIR, null], ['progress', HEIR, f.key.split('/')[1]],
    ['supervisor-health', BOSS, null], ['supervisor-health', TOP, null]]) {
    const ask = reports => reports.request({source, role, taskId, parents});
    const old = ask(f.before()), now = ask(new WatchReports({...f.options, ...readers}));
    assert.ok(old?.responsibility, `${source} ${role} 요청이 만들어진다`);
    assert.equal(now?.responsibility, old.responsibility);
  }
});

const closed = f => f.works.get('r/w');
const WORK_GAPS = {
  '무관한 기록': [f => {
    f.say({kind: 'alert', by: 'watch', alertKind: '무관', role: 'q-무관'});
    f.patch('r/loose-0', {});
  }, null],
  '다른 담당에게 새 발령': [f => f.send(f.key, HEIR), /끝나지 않은 실행 1건/],
  '책임 감독 인계': [f => handover(f, BOSS, HEIR), /책임 감독 또는 사용자/],
  '업무 수정': [f => f.change('r/w', 'update', {progress: '그사이 진행'}), /업무가 변경됨/],
  '다른 실행을 연결함': [f => f.execution('r/w'), /업무가 변경됨/],
  '카드를 손으로 닫음': [f => f.patch(f.key, {status: 'done'}), null],
  '카드를 보류로 바꿈': [f => f.patch(f.key, {status: 'hold'}), /끝나지 않은 실행 1건/, 'hold'],
};
for (const [name, [gap, refused, card = 'assigned']] of Object.entries(WORK_GAPS)) {
  test(`업무 마감 사이에 끼어든 기록: ${name} → ${refused ? '거절' : '마감'}`, t => {
    const f = fixture(); f.done(f.key);
    const before = f.works.get('r/w').revision;
    const out = watchLock(t, () => f.change('r/w', 'complete', {result: '근거'}), () => gap(f));
    assert.equal(out.whole.inside, 0);
    if (!refused) {
      assert.ifError(out.error);
      assert.equal(closed(f).status, 'done');
      assert.equal(f.cards.get(f.key).status, 'done');
      assert.deepEqual(out.value.cardClose.failed, []);
      return;
    }
    assert.match(out.error?.message ?? '', refused);
    assert.equal(closed(f).status, 'open');
    assert.ok(closed(f).revision - before <= 1, '마감 기록을 남기지 않는다');
    assert.equal(f.cards.get(f.key).status, card);
  });
}

test('우편 연결: 읽어 둔 뒤에 온 우편도 찾고, 같은 본문이 하나 더 오면 고유하지 않다고 거절한다', t => {
  const f = fixture();
  let mail;
  const found = watchLock(t, () => f.works.change('r/w', 'mail', {get mail() { return mail; }},
    {revision: f.works.get('r/w').revision, by: BOSS, note: '연결'}),
  () => { mail = new Mailbox(f.home, WORKER).send({by: BOSS, message: '늦게 온 우편'}).mailId; });
  assert.ifError(found.error);
  assert.deepEqual(found.value.mailRefs, [mail]);
  const g = fixture(), first = new Mailbox(g.home, WORKER).send({by: BOSS, message: '같은 본문'});
  const digest = g.rows('send').find(e => e.mailId === first.mailId).digest;
  const twice = watchLock(t, () => g.change('r/w', 'mail', {mail: digest}),
    () => new Mailbox(g.home, WORKER).send({by: BOSS, message: '같은 본문'}));
  assert.match(twice.error?.message ?? '', /고유한 우편 ID 필요/);
  assert.deepEqual(g.works.get('r/w').mailRefs, []);
});

test('다시 열기: 읽어 둔 뒤 책임 감독이 인계되면 후임이 차례를 받는다', t => {
  const f = fixture(); f.done(f.key); f.change('r/w', 'complete', {result: '근거'});
  const out = watchLock(t, () => f.change('r/w', 'reopen', {}, {by: '사람'}), () => handover(f, BOSS, HEIR));
  assert.ifError(out.error);
  assert.equal(out.value.turnOwner, HEIR);
});

test('실행 연결: 잠금 전에 다른 업무가 같은 실행을 연결했으면 거절한다', t => {
  const f = fixture();
  f.cards.create({repo: 'r', id: 'plain', repoPath: f.home, body: '# 연결할 카드'});
  const link = work => f.change(work, 'link', {execution: 'r/plain', phase: 'review', round: '1'},
    {by: work === 'r/w' ? BOSS : 'q-감독'});
  const out = watchLock(t, () => link('r/w'), () => link('r/other-0'));
  assert.match(out.error?.message ?? '', /다른 업무에 연결된 실행: r\/other-0/);
  assert.equal(f.works.get('r/w').executions.length, 1);
});

// ── 3. 손상 ────────────────────────────────────────────────────────────────
const raw = (home, run) => {
  const db = new DatabaseSync(storagePath(home));
  try { return run(db); } finally { db.close(); }
};
const damage = (stream, value) => f => raw(f.home, db => {
  const {seq} = db.prepare('SELECT max(seq) AS seq FROM events WHERE stream=?').get(stream);
  const payload = JSON.stringify(typeof value === 'function' ? value(f, seq + 1) : value);
  db.prepare('INSERT INTO events(stream,seq,payload) VALUES(?,?,?)').run(stream, seq + 1, payload);
  db.prepare('UPDATE heads SET seq=?,payload=? WHERE stream=?').run(seq + 1, payload, stream);
});
const DAMAGE = {
  '원장 순번이 건너뜀': damage('system/events.jsonl', {kind: 'alert', role: 'q', _ledgerOrder: 99999}),
  '다른 카드의 이력 순번이 어긋남': damage('cards/r/loose-0/events.jsonl', {key: 'r/loose-0', revision: 9}),
};
for (const [name, harm] of Object.entries(DAMAGE)) for (const when of ['읽어 두기 전', '읽어 둔 뒤']) {
  test(`손상(${name}, ${when})이면 감시 보고와 업무 마감이 예전과 같은 오류를 내고 아무것도 기록하지 않는다`, t => {
    const attempt = (run, prepare) => {
      const f = fixture(); f.done(f.key); prepare?.(f);
      const total = () => raw(f.home, db => db.prepare('SELECT count(*) AS n FROM events').get().n);
      if (when === '읽어 두기 전') harm(f);
      let before = total();
      const out = watchLock(t, () => run(f), when === '읽어 둔 뒤' ? () => { harm(f); before = total(); } : null);
      assert.equal(total(), before, '기록하지 않는다');
      return out.error?.message;
    };
    // 보고: 예전 길(읽개 없음)이 내는 오류가 기준이다.
    const ask = f => { f.send(f.key); f.job = f.request(); };
    const old = attempt(f => f.before().submit(f.job.requestId, '정체', '멈춤'), ask);
    assert.match(old ?? '', /손상|순번 누락/);
    assert.equal(attempt(f => f.now().submit(f.job.requestId, '정체', '멈춤'), ask), old);
    assert.equal(attempt(f => f.change('r/w', 'complete', {result: '근거'})), old, '업무 마감도 같은 오류');
  });
}

test('읽어 둔 뒤 원장 끝 표시가 뒤로 가면(복구) 읽어 둔 것을 버리고 잠금 안에서 처음부터 다시 읽는다', t => {
  resetIncremental();
  const f = fixture({size: 2}), stream = 'mail/events.jsonl';
  f.done(f.key);
  const logged = t.mock.method(console, 'error', () => {});
  const out = watchLock(t, () => f.change('r/w', 'complete', {result: '근거'}), () => raw(f.home, db => {
    const {seq} = db.prepare('SELECT seq FROM heads WHERE stream=?').get(stream);
    const {payload} = db.prepare('SELECT payload FROM events WHERE stream=? AND seq=?').get(stream, seq - 1);
    db.prepare('UPDATE heads SET seq=?,payload=? WHERE stream=?').run(seq - 1, payload, stream);
  }));
  assert.ifError(out.error);
  assert.equal(out.value.status, 'done');
  assert.deepEqual(out.whole, {inside: LEDGER.length, outside: LEDGER.length});
  assert.match(logged.mock.calls.map(call => call.arguments.join(' ')).join('\n'), /전체 다시 읽기: mail\/events/);
  assert.equal(incrementalInfo(f.home), null, '다시 읽은 것도 공용 자리에 남기지 않는다');
});

test('무관한 카드의 본문 파일(card.md)이 없어도 업무를 마감한다. 이력 손상은 그대로 막는다', () => {
  const f = fixture(); f.done(f.key);
  const file = path.join(f.home, 'cards', 'r', 'loose-0', 'card.md');
  fs.renameSync(file, `${file}.moved`);
  assert.equal(f.change('r/w', 'complete', {result: '근거'}).status, 'done');
});

test('이 업무의 실행 카드 본문 파일이 하나라도 없으면 예전처럼 마감하지 않고 아무것도 기록하지 않는다', () => {
  for (const action of ['complete', 'cancel']) for (const missing of [0, 1]) {
    const f = fixture(), keys = [f.key, f.execution('r/w')];
    f.send(keys[1]);
    for (const key of keys) f.done(key);
    const file = path.join(f.home, 'cards', ...keys[missing].split('/'), 'card.md');
    fs.renameSync(file, `${file}.moved`);
    assert.throws(() => f.change('r/w', action, {result: '근거'}), /ENOENT.*card\.md/);
    assert.equal(f.works.get('r/w').status, 'open');
    for (const key of keys) assert.equal(f.cards.get(key, {body: false}).status, 'assigned');
  }
});

test('실행 연결: 이 업무에 이미 연결한 실행은 라운드를 고쳐 다시 연결할 수 있다', () => {
  const f = fixture(), again = f.change('r/w', 'link', {execution: f.key, phase: 'fix', round: '2'});
  assert.deepEqual(again.executions.map(x => [x.key, x.phase, x.round]), [[f.key, 'fix', 2]]);
});

// ── 4. 곧 거절될 요청·오래 사는 프로세스 ────────────────────────────────────
for (const [name, fields, opts, message] of [
  ['업무가 이미 바뀜', {result: '근거'}, {revision: 1}, /업무가 변경됨/],
  ['이유를 적지 않음', {result: '근거'}, {note: ' '}, /변경 이유/],
]) {
  test(`${name}: 원장을 읽지 않고 바로 거절한다`, t => {
    const f = fixture(); f.done(f.key);
    const out = watchLock(t, () => f.change('r/w', 'complete', fields, opts));
    assert.match(out.error?.message ?? '', message);
    assert.deepEqual(out.whole, {inside: 0, outside: 0});
  });
}
test('이미 끝난 업무의 마감과 규약에 맞지 않는 보고도 원장을 읽지 않고 거절한다', t => {
  const f = fixture(); f.done(f.key); f.change('r/w', 'complete', {result: '근거'});
  const again = watchLock(t, () => f.change('r/w', 'complete', {result: '근거'}));
  assert.match(again.error?.message ?? '', /종료한 업무입니다/);
  assert.deepEqual(again.whole, {inside: 0, outside: 0});
  const bad = watchLock(t, () => f.now().submit('없는 요청', '정체', ''));
  assert.match(bad.error?.message ?? '', /판단 이유는/);
  assert.deepEqual(bad.whole, {inside: 0, outside: 0});
});
test('쓰기가 멈춘 홈의 마감은 원장을 읽지 않고 거절한다', t => {
  const f = fixture(); f.done(f.key);
  fs.writeFileSync(path.join(f.home, 'storage-paused.json'), '{}');
  const out = watchLock(t, () => f.change('r/w', 'complete', {result: '근거'}));
  assert.ok(out.error, '거절한다');
  assert.deepEqual(out.whole, {inside: 0, outside: 0});
});
test('열린 업무를 다시 열려는 요청도 잠금 안에서 원장을 처음부터 읽지 않는다', t => {
  const f = fixture();
  const out = watchLock(t, () => f.change('r/w', 'reopen'));
  assert.match(out.error?.message ?? '', /종료한 업무만/);
  assert.equal(out.whole.inside, 0);
});

test('마감이 끝나면 읽어 둔 원장이 프로세스에 남지 않는다(대시보드에서 마감해도 메모리가 그대로다)', t => {
  resetIncremental();
  const f = fixture(); f.done(f.key);
  f.change('r/w', 'complete', {result: '근거'});
  assert.equal(incrementalInfo(f.home), null);
  // 공용 자리가 아닌 곳에 남겨 두었어도 드러난다: 남은 것이 없으면 다음 변경은 다시 처음부터 읽는다.
  const again = watchLock(t, () => f.change('r/w', 'reopen'));
  assert.ifError(again.error);
  assert.deepEqual(again.whole, {inside: 0, outside: LEDGER.length});
});

// ── 5. 알림 전송 ───────────────────────────────────────────────────────────
// 실제 명령 입구(cli.mjs)를 부른다. 바닥만 가짜로 바꾼다.
test('kadan watch-report: 판정부터 알림 전송까지 원장 전체 읽기는 잠금 밖에서 한 번이다', t => {
  // 무관한 카드·업무가 늘어도 잠금 안에서 읽는 이력 줄 수가 같아야 한다. 명령이 카드·업무 읽개를 빠뜨리면 늘어난다.
  const [small, large] = [2, 12].map(size => {
    const f = fixture({size}), job = f.request(), delivered = [], printed = [];
    const fake = {list: f.options.floor.list, alive: () => true, read: () => '⏺ 화면\n\n❯ ', notificationHold: () => null,
      pid: session => f.live.findIndex(role => session === `kadan-${role}`) + 1,
      send: (session, message) => { delivered.push([session, message]); return {keyDelivery: 'sent'}; }};
    const kept = Object.fromEntries(Object.keys(fake).map(name => [name, floor[name]])), home = process.env.KADAN_HOME;
    const log = console.log;
    Object.assign(floor, fake); process.env.KADAN_HOME = f.home; console.log = line => printed.push(line);
    let out;
    try {
      out = watchLock(t, () => COMMANDS['watch-report']([job.requestId], {verdict: '정체', reason: '멈춤'}),
        () => f.say({kind: 'alert', by: 'watch', alertKind: '무관', role: 'q-무관'}));
    } finally { Object.assign(floor, kept); process.env.KADAN_HOME = home; console.log = log; }
    assert.ifError(out.error);
    assert.equal(JSON.parse(printed.join('\n')).delivery, 'sent');
    assert.deepEqual(delivered.map(([session]) => session), [`kadan-${BOSS}`]);
    assert.match(delivered[0][1], /작업 정체 확인 필요/);
    assert.deepEqual(f.rows('watch-ai-delivery').map(e => [e.recipient, e.delivery]), [[BOSS, 'sent']]);
    // 영역 네 개를 한 번씩 읽는 것이 원장 전체 읽기 한 번이다.
    assert.deepEqual(out.whole, {inside: 0, outside: LEDGER.length});
    assert.deepEqual(out.scans, []);
    return out.inLock;
  });
  assert.equal(large, small);
});

// 현재값(heads)이 이력보다 뒤처진 손상을 가리는 것은 켠 쪽(결정·자동 전달)뿐이다. 업무 마감·감시 보고·우편은 예전 그대로다.
test('뒤처진 현재값: checkHeads를 켠 읽개만 가리고, 켜지 않은 읽개는 예전과 같다', () => {
  const f = fixture(), plain = createReadAhead(f.home), strict = createReadAhead(f.home, {checkHeads: true});
  const names = ['readEntries', 'readCards', 'readWorks'];
  const before = names.map(name => plain[name]());
  assert.deepEqual(names.map(name => strict[name]()), before);
  raw(f.home, db => db.exec("CREATE TRIGGER stale BEFORE INSERT ON heads BEGIN SELECT RAISE(IGNORE); END"));
  appendLedger({kind: 'alert', by: 'watch', alertKind: '뒤처짐', role: 'q'}, f.home);
  f.works.change('r/w', 'update', {progress: '뒤처짐'}, {revision: f.works.get('r/w').revision, by: BOSS, note: '변경'});
  assert.deepEqual(names.map(name => plain[name]()), before);
  assert.deepEqual(strict.readEntries(), readLedger(f.home));
  assert.equal(strict.readEntries().at(-1).alertKind, '뒤처짐');
  assert.throws(strict.readWorks, /업무 이력 손상/);
  assert.deepEqual(strict.readCards(), before[1], '카드에는 새 줄이 없다');
});
