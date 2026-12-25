// Why: 감시 판독기는 원장 사건 배열을 들지 않고 수집 손잡이만 내준다(PR 2b). 손잡이의 호출 시점 조회가
// 배열 기준과 같은 답을 내는지, 드문 길(카드가 바뀐 해석·전송·정리)이 읽은 배열을 붙잡지 않는지 확인한다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {withLedgerView} from '../src/ledger-view.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {watchLedgerHandle} from '../src/watch-ledger-handle.mjs';
import {watchKindCounts} from '../src/watch-kind-state.mjs';
import {taskIdentity, taskConnectionError} from '../src/task-identity.mjs';

// 자식 프로세스(--check-resident)에서는 위 시험들을 다시 등록하지 않는다.
const child = process.argv.includes('--check-resident');
const check = child ? () => {} : test;
const newHome = () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-resident-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  return home;
};
const at = n => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();
const role = 'fixture-worker', session = 'kadan-' + role, lead = 'fixture-lead';
const cards = [{key: 'fixture/task', id: 'task', role, status: 'assigned', at: at(0)},
  {key: 'fixture/other', id: 'other', role: 'fixture-peer', status: 'assigned', at: at(0)}];
const history = [
  {kind: 'start', role, session, panePid: 1},
  {kind: 'plan', taskId: 'task', board: 'fixture'},
  {kind: 'send', role, by: lead, taskId: 'task', executionKey: 'fixture/task'},
  {kind: 'watch-cycle', by: 'watch', ok: true, timing: {cpuMs: 1}},
  {kind: 'send', role: 'fixture-peer', by: lead, taskId: 'other'},
  {kind: 'alert', id: 'fixture-alert', resolved: true},
  {kind: 'handover', phase: 'transferred', from: role, to: 'fixture-next', taskIds: ['task'], handoverId: 'h1'},
  {kind: 'done', role: 'fixture-next', taskId: 'fixture/task', result: 'ok'},
  {kind: 'done', role: 'fixture-next', taskId: 'task', result: 'ok'},
  {kind: 'stop', role, session},
  {kind: 'watch-ai-request', role, session, requestId: 'r1', source: 'progress', evidenceDigest: 'd'},
  {kind: 'start', role, session, panePid: 2},
];
const project = (entries, list) => taskIdentity(list).project(entries).filter(e => !taskConnectionError(e));

// 아래 두 시험은 PR 2a(d902b763)에도 있는 API만 쓴다. 그 코드에서는 단언에서 실패한다.
check('종류 색인 행이 밖에서 지워지면 새 감시기의 첫 읽기가 행 수를 대조해 다시 만든다', () => {
  const home = newHome();
  for (const n of [1, 2, 3]) appendLedger({kind: 'start', role, session, panePid: n, t: at(n)}, home);
  const first = createWatchMailReader(home, null, {readCards: () => []});
  assert.equal(watchLedgerHandle(first.readEntries()).kind(['start']).length, 3);
  withLedgerView(home, db => db.exec(
    'DELETE FROM watch_kind_rows WHERE position=(SELECT max(position) FROM watch_kind_rows)'));
  // 새 프로세스의 감시기(새 판독기)는 기록된 행 수와 실제 행 수가 다른 것을 보고 처음부터 다시 만든다.
  const second = createWatchMailReader(home, null, {readCards: () => []});
  assert.equal(watchLedgerHandle(second.readEntries()).kind(['start']).length, 3);
  const counts = withLedgerView(home, db => watchKindCounts(db));
  assert.deepEqual([counts.meta, counts.rows], [3, 3]);
});

check('종류 색인 리셋은 열쇠를 안 줘도, 메타 값이 깨져 있어도 메타를 비운다', () => {
  const home = newHome();
  appendLedger({kind: 'start', role, session, t: at(1)}, home);
  const reader = createWatchMailReader(home, null, {readCards: () => []});
  reader.readEntries();
  const metaRows = () => withLedgerView(home, db => db.prepare('SELECT count(*) AS n FROM watch_kind_meta').get().n);
  assert.equal(metaRows(), 1);
  reader.sweepAccess.states.reset();
  assert.equal(metaRows(), 0);
  reader.resetIncremental();
  assert.equal(watchLedgerHandle(reader.readEntries()).kind(['start']).length, 1);
  withLedgerView(home, db => db.exec("UPDATE watch_kind_meta SET value='{broken'"));
  reader.sweepAccess.states.reset(['kind-index']);
  assert.equal(metaRows(), 0);
  reader.resetIncremental();
  assert.equal(watchLedgerHandle(reader.readEntries()).kind(['start']).length, 1);
});

check('판독기는 배열이 아닌 손잡이만 내주고, 색인에 없는 종류 조회는 조용히 비지 않고 던진다', () => {
  const home = newHome();
  appendLedger({kind: 'send', role, by: lead, taskId: 'task', t: at(1)}, home);
  const reader = createWatchMailReader(home, null, {readCards: () => cards});
  const raw = reader.readEntries(), projected = reader.project(raw, cards);
  for (const value of [raw, projected]) {
    assert.equal(Array.isArray(value), false);
    assert.equal(value.length, undefined);
    assert.equal(watchLedgerHandle(value), value);
    assert.equal(Object.isFrozen(value), true);
    assert.throws(() => value.kind(['send']), /색인에 없는 종류/);
    assert.throws(() => value.kind(['start', 'plan']), /색인에 없는 종류/);
    assert.throws(() => value.lastOf('watch-cycle'), /색인에 없는 종류/);
    assert.throws(() => value.refs(['fixture/task'], ['send']), /색인에 없는 종류/);
    assert.deepEqual(value.scan(['send']).map(e => e.kind), ['send']);
  }
  assert.equal(reader.readEntries(), raw, '변화가 없으면 같은 손잡이');
  assert.equal(reader.project(raw, cards), projected);
});

check('모든 prefix에서 손잡이 조회가 배열 기준과 같고 재시작·리셋 뒤에도 같다', () => {
  const home = newHome();
  const make = () => createWatchMailReader(home, null, {readCards: () => cards});
  let reader = make(), previous = null;
  for (let n = 0; n <= history.length; n++) {
    if (n) appendLedger({...history[n - 1], t: at(n)}, home);
    if (n === 5) { reader = make(); previous = null; }
    if (n === 9) { reader.resetIncremental(); previous = null; }
    const all = readLedger(home), shown = project(all, cards);
    const raw = reader.readEntries(), projected = reader.project(raw, cards);
    // 감시 사건 규칙: 주기 기록은 자리표(종류·기록자·시각)만 남는다.
    const slim = list => list.map(e => e.kind === 'watch-cycle'
      ? {kind: e.kind, by: e.by, t: e.t, ...(Object.hasOwn(e, '_ledgerOrder') ? {_ledgerOrder: e._ledgerOrder} : {})} : e);
    assert.deepEqual(raw.scan(null), slim(all), 'raw ' + n);
    assert.deepEqual(projected.scan(null), slim(shown), 'projected ' + n);
    assert.equal(raw.count, all.length);
    assert.equal(projected.count, shown.length);
    assert.deepEqual(projected.window, slim(shown).slice(-5000));
    assert.deepEqual(raw.tail, previous ? slim(all).slice(previous.count) : []);
    assert.equal(raw.from, previous ? previous.position : null);
    for (const [handle, list] of [[raw, slim(all)], [projected, slim(shown)]]) {
      const only = kinds => list.filter(e => kinds.includes(e.kind));
      assert.deepEqual(handle.kind(['start', 'stop']), only(['start', 'stop']));
      assert.deepEqual(handle.kind(['start'], {key: session}), only(['start']).filter(e => e.session === session));
      assert.deepEqual(handle.kind('done', {key: 'fixture-next'}), only(['done']));
      assert.deepEqual(handle.lastOf('alert'), only(['alert']).at(-1) ?? null);
      assert.deepEqual(handle.lastOf('alert', 'fixture-alert'), only(['alert']).at(-1) ?? null);
      assert.deepEqual(handle.lastOf('alert', 'fixture-missing'), null);
      assert.deepEqual(handle.scan(['send', 'plan', 'done']), only(['send', 'plan', 'done']));
      assert.deepEqual(handle.since(0), list);
      // 카드 주소(정식·짧은 ID)를 가리키는 사건 + 인계.
      const refs = list.filter(e => e.kind === 'handover' ||
        [e.taskId, e.executionKey, e.rawTaskId].some(id => id === 'task' || id === 'fixture/task'));
      assert.deepEqual(handle.refs(['fixture/task', 'task'], ['handover']), refs);
    }
    if (previous) assert.deepEqual(raw.since(previous.position), slim(all).slice(previous.count));
    previous = raw;
  }
});

check('매 주기 도는 판정(접힌 상태·사실)은 원장 조회를 열지 않는다', async () => {
  const {watchLedgerQueryStats} = await import('../src/watch-ledger-query.mjs');
  const {createSleepingScanner} = await import('../src/sleeping-questions.mjs');
  const {hierarchyPruneDue} = await import('../src/watch-prune.mjs');
  const {superProfiles} = await import('../src/super-role.mjs');
  const {intendedStop} = await import('../src/lifecycle-tail.mjs');
  const {buildWatchScope, buildSupervisorScope} = await import('../src/watch-scope.mjs');
  const {alertedStartReports} = await import('../src/watch-start-report.mjs');
  const {waitingLetters} = await import('../src/mailbox-queries.mjs');
  const home = newHome();
  for (const [n, event] of history.entries()) appendLedger({...event, t: at(n + 1)}, home);
  const works = [{key: 'fixture/work', owner: lead, status: 'open', executions: [{key: 'fixture/task'}], at: at(0)}];
  const reader = createWatchMailReader(home, null, {readCards: () => cards, readWorks: () => works,
    readRoles: () => [role]});
  const parents = new Map([[role, lead], [lead, '@user']]), scan = createSleepingScanner();
  const cycle = () => {
    const raw = reader.readEntries(), entries = reader.project(raw, cards);
    reader.letters(raw);
    scan(raw);hierarchyPruneDue(raw, Date.parse(at(100)));superProfiles(raw);intendedStop(entries, session);
    buildWatchScope(cards, entries, parents, works, {waiting: true});
    buildSupervisorScope(cards, entries, parents, works);
    alertedStartReports(entries);waitingLetters(raw);
    for (const name of ['lifecycle', 'transfers', 'profiles', 'last', 'sleeping']) assert.ok(raw.fold(name), name);
    assert.ok(raw.fold('retry'), 'retry');
    for (const name of ['success', 'queue', 'requests', 'startAlerts', 'reports', 'deliveries']) {
      assert.ok(entries.fold(name), name);
    }
  };
  cycle();
  const opened = watchLedgerQueryStats.opens;
  cycle();                                                  // 변화 없는 주기
  appendLedger({kind: 'watch-cycle', by: 'watch', ok: true, t: at(50)}, home);
  cycle();                                                  // 주기 기록 한 줄만 붙은 주기
  assert.equal(watchLedgerQueryStats.opens - opened, 0);
});

check('앞 수집의 손잡이는 뒤 수집이 붙어도 자기 위치까지만 읽고, 세대가 바뀌면 던진다', () => {
  const home = newHome();
  appendLedger({kind: 'start', role, session, t: at(1)}, home);
  const reader = createWatchMailReader(home, null, {readCards: () => cards});
  const before = reader.readEntries();
  appendLedger({kind: 'start', role, session, t: at(2)}, home);
  const after = reader.readEntries();
  assert.notEqual(after, before);
  assert.equal(before.kind(['start']).length, 1);
  assert.equal(before.scan(null).length, 1);
  assert.equal(after.kind(['start']).length, 2);
  assert.equal(before.fold('lifecycle').start.get(session).t, at(1), '앞 손잡이의 접힌 상태는 그대로다');
  assert.equal(after.fold('lifecycle').start.get(session).t, at(2));
  withLedgerView(home, db => db.exec("UPDATE meta SET value='\"fixture-other-generation\"' WHERE key='generation'"));
  assert.throws(() => before.kind(['start']), /세대가 바뀜/);
});

// 호출 시점 조회와 폴백 길의 임시 배열, 처음 읽은 사건이 감시기에 남지 않는다.
// 이 원장이 10배면? 조회 한 번의 임시 배열은 10배가 되지만, 호출이 끝나면 전부 회수돼 상주 힙은 그대로다.
async function checkResident() {
  const {createWatchSenders} = await import('../src/commands/watch.mjs');
  const {runStaleNotices} = await import('../src/watch-stale-notice.mjs');
  const home = newHome();
  const body = 'x'.repeat(2000), total = 3001;
  appendLedger({kind: 'start', role, session, panePid: 1, t: at(0)}, home);
  for (let n = 1; n < total; n++) {
    appendLedger(n % 3 ? {kind: 'send', role, by: lead, taskId: 'task', body, t: at(n)}
      : {kind: 'alert', id: 'fixture-' + n, body, resolved: true, t: at(n)}, home);
  }
  const settle = async () => {
    for (let i = 0; i < 3; i++) { await new Promise(resolve => setImmediate(resolve)); global.gc(); }
  };
  await settle();
  const base = process.memoryUsage().heapUsed;
  const reader = createWatchMailReader(home, null, {readCards: () => cards, readWorks: () => []});
  const refs = [];
  const drop = (name, list) => {
    assert.ok(Array.isArray(list) && list.length > 0, name);
    refs.push([name, new WeakRef(list)], [name + '[0]', new WeakRef(list[0])], [name + '[-1]', new WeakRef(list.at(-1))]);
  };
  // 변수에 붙잡힌 배열이 시험 자신 때문에 살아남지 않게 안쪽 함수에서만 만진다.
  const touch = () => {
    const raw = reader.readEntries(), projected = reader.project(raw, cards);
    assert.equal(raw.count, total);
    // 1) 호출 시점 조회가 돌려준 배열
    drop('scan', raw.scan(null));
    drop('scan-kinds', projected.scan(['send']));
    drop('kind', raw.kind(['alert']));
    drop('refs', projected.refs(['task', 'fixture/task'], []));
    drop('since', raw.since(0));
    // 2) 카드가 바뀐 해석은 판독기에 남지 않는 평범한 임시 배열이다.
    const plain = reader.project(raw, [{...cards[0]}, cards[1]]);
    assert.equal(Array.isArray(plain), true);
    drop('other-cards', plain);
    // 3) 전송 길: 전송 함수(guardedSend 자리)가 호출 동안만 받는 원장 배열
    let sent = 0;
    const senders = createWatchSenders(reader.readEntries, {
      selectedFloor: {name: 'fixture', alive: () => true, pid: () => 1, read: () => '›', list: () => []},
      send: args => { sent++; drop('send', args.readEntries()); }});
    senders.resume429(role, 'fixture', 1);
    assert.equal(sent, 1);
    // 4) 오래된 미확정 재안내: 카드 주소로 좁혀 읽는다.
    runStaleNotices({cards, entries: raw, works: [], now: Date.parse(at(total)), record: () => {},
      send: () => ({delivery: 'sent'})});
  };
  touch();
  await settle();
  const alive = refs.filter(([, ref]) => ref.deref() !== undefined).map(([name]) => name);
  assert.deepEqual(alive, [], '폴백 길의 임시 배열이 남았다');
  // 판독기가 살아 있어도 리셋 뒤에는 사건이 남지 않는다(원문 약 6MB).
  const held = process.memoryUsage().heapUsed - base;
  reader.resetIncremental();
  await settle();
  const afterReset = process.memoryUsage().heapUsed - base;
  assert.ok(afterReset < 3 * 1048576, `리셋 뒤 남은 힙 ${Math.round(afterReset / 1024)}KB(리셋 전 ${Math.round(held / 1024)}KB)`);
  assert.equal(reader.readEntries().count, total);
}
check('새 사건 없이 역할 목록만 바뀐 새 손잡이는 직전 꼬리를 다시 주지 않는다', () => {
  const home = newHome();
  let roles = [role];
  const reader = createWatchMailReader(home, null, {readCards: () => cards, readWorks: () => [],
    readRoles: () => roles});
  for (const [n, event] of history.slice(0, 3).entries()) appendLedger({...event, t: at(n + 1)}, home);
  reader.project(reader.readEntries(), cards);
  appendLedger({kind: 'stop', role, session, t: at(10)}, home);
  appendLedger({kind: 'start', role, session, panePid: 2, t: at(11)}, home);
  const raw = reader.readEntries(), projected = reader.project(raw, cards);
  const kindsOf = (...handles) => handles.map(handle => handle.tail.map(e => e.kind));
  assert.deepEqual(kindsOf(raw, projected), [['stop', 'start'], ['stop', 'start']]);
  // 원장은 그대로 두고 역할 목록만 바꾼다: 수집 위치가 같은 새 손잡이다.
  roles = [role, lead];
  const next = reader.readEntries(), shown = reader.project(next, cards);
  assert.notEqual(next, raw);
  assert.notEqual(shown, projected);
  for (const handle of [next, shown]) {
    assert.equal(handle.from, handle.position);
    assert.equal(handle.position, raw.position);
    assert.deepEqual(handle.tail, []);
    assert.deepEqual(handle.since(handle.from), []);
  }
  // 앞 손잡이는 그대로다.
  assert.deepEqual(kindsOf(raw, projected), [['stop', 'start'], ['stop', 'start']]);
  // 그 뒤에 붙은 사건은 다음 손잡이의 꼬리에 그 한 건만 나온다.
  appendLedger({kind: 'stop', role, session, t: at(12)}, home);
  const after = reader.readEntries(), afterShown = reader.project(after, cards);
  assert.equal(after.from, next.position);
  assert.deepEqual([after.tail, afterShown.tail].map(tail => tail.map(e => [e.kind, e.t])),
    [[['stop', at(12)]], [['stop', at(12)]]]);
});
if (child) await checkResident();
else test('호출 시점 조회·폴백 길의 임시 배열을 GC가 회수하고 리셋 뒤 사건이 남지 않는다', () => {
  const p = spawnSync(process.execPath, ['--expose-gc', import.meta.filename, '--check-resident'], {encoding: 'utf8'});
  assert.equal(p.status, 0, p.stderr);
});
