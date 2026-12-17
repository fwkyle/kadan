import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {CardStore} from '../src/card-store.mjs';
import {DecisionStore, decisionSkipWarning} from '../src/decisions.mjs';
import {appendStream} from '../src/storage.mjs';
import {verifyStorage} from '../src/storage-migration.mjs';
import {runWatch} from '../src/watch-runner.mjs';
import {explainAlertRoute} from '../src/watch.mjs';
import {createDashboardSummaryReader} from '../src/dashboard-summary-reader.mjs';
import {loadWallSnapshot} from '../src/commands/tree-wall.mjs';
import {createDashboardTodayReader} from '../src/dashboard-today.mjs';
import {dashboardFixture} from './helpers/dashboard-fixture.mjs';

// KDN-TODO-016: 모르는 꼴의 결정 줄 하나가 목록 전체를 버리지 않는다. 대신 그 결정을 빼고, 뺀 사실을 드러낸다.
const STREAM = 'decisions/events.jsonl';
const BY = '시험-슈퍼감독';
const SECRET = '비밀본문-XYZ';
const input = {question: '나눌까요?', options: ['분리', '유지'], recommendation: '분리',
  reason: '이유\n- 확인 경로 없음: 시험'};

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-partial-'));
  new CardStore(home).create({repo: 'repo', id: 'card-a', repoPath: home, body: '# 시험'});
  const store = new DecisionStore(home, {notify: () => {}, userNotify: () => null, threadNote: () => {}});
  const ask = question => store.request('repo/card-a', {...input, question}, BY);
  return {home, store, ask, append: row => appendStream(home, STREAM, row)};
}
// 앞으로 생길 수 있는 새 꼴들. 본문에 비밀 글자를 넣어 새지 않는지도 본다.
const strange = base => ({
  '모르는 요청자 꼴': {...base, id: 'new-requester', requestedBy: '새이름', requestedProfile: 'boss', question: SECRET},
  '모르는 출처 값': {...base, id: 'new-source', status: 'answered', answer: {text: SECRET, source: 'slack'}},
  '비객체 줄': SECRET,
});

for (const name of Object.keys(strange({}))) {
  test(`${name}이 섞여도 readList는 정상 결정을 모두 주고, list와 쓰는 길은 손상으로 멈춘다`, () => {
    const f = fixture(), a = f.ask('첫째?'), b = f.ask('둘째?');
    f.append(strange(a)[name]);
    const c = {...a, id: 'after', question: '셋째?'};
    f.append(c);
    for (const options of [{}, {dashboard: true}]) {
      const read = f.store.readList(options);
      assert.deepEqual(read.decisions.map(d => d.id), [a.id, b.id, 'after']);
      assert.equal(read.skipped.length, 1);
      assert.deepEqual(Object.keys(read.skipped[0]), ['index', 'id', 'revision', 'reason']);
      assert.equal(read.skipped[0].index, 2);
      assert.doesNotMatch(JSON.stringify(read.skipped) + decisionSkipWarning(read.skipped), new RegExp(SECRET));
    }
    const damaged = {message: '결정 이력 손상'};
    assert.throws(() => f.store.list(), damaged);
    assert.throws(() => f.store.list({dashboard: true}), damaged);
    assert.throws(() => f.store.get(a.id), damaged);
    assert.throws(() => f.ask('넷째?'), damaged);
    assert.throws(() => f.store.answer(a.id, {revision: 1, text: '분리'}, '사람'), damaged);
    assert.throws(() => f.store.cancel(a.id, {revision: 1, reason: '취소'}, BY), damaged);
    assert.throws(() => f.store.proceed(a.id, {revision: 1}, BY, {}), damaged);
    assert.throws(() => f.store.closeChatForWork('repo/w', '끝', 'x'), damaged);
    assert.throws(() => verifyStorage(f.home), damaged);
  });
}

test('뒤 줄이 못 읽는 꼴이면 앞 상태로 되살리지 않고 그 결정 전체를 뺀다(정상 꼴의 다음 줄도)', () => {
  const f = fixture(), d1 = f.ask('D1?'), d2 = f.ask('D2?');
  f.append({...d1, revision: 2, status: 'answered', answer: {text: '분리', source: 'slack'}});
  f.append({...d1, revision: 3, status: 'cancelled'});
  const {decisions, skipped} = f.store.readList();
  assert.deepEqual(decisions.map(d => d.id), [d2.id]);
  assert.deepEqual(skipped, [
    {index: 2, id: d1.id, revision: 2, reason: '모르는 칸 꼴'},
    {index: 3, id: d1.id, revision: 3, reason: '앞 줄을 못 읽은 결정'}]);
});

test('대시보드 판독은 바뀌지 않았으면 같은 얼린 결과를 주고, 순번이 어긋난 줄도 건너뜀이다', () => {
  const f = fixture(), a = f.ask('첫째?');
  assert.deepEqual(f.store.readList({dashboard: true}).skipped, []);
  assert.equal(decisionSkipWarning([]), null);
  f.append({...a, revision: 5});
  const read = f.store.readList({dashboard: true});
  assert.equal(f.store.readList({dashboard: true}), read);
  assert.ok(Object.isFrozen(read) && Object.isFrozen(read.decisions) && Object.isFrozen(read.skipped));
  assert.deepEqual([read.decisions, read.skipped[0].reason], [[], '순번 어긋남']);
});

// ── 감시기 ──
const MINUTE = 60_000, epoch = Date.parse('2026-12-04T00:00:00Z'), ALERT = 'decisions:skipped';
const ROOT = 'partial-슈퍼감독', LEAD = 'partial-감독', WORKER = 'partial-작업자';
const at = minute => new Date(epoch + minute * MINUTE).toISOString();
const skip = [{index: 3, id: 'x', revision: 1, reason: '모르는 요청자 꼴'}];
const openDecision = {id: 'd', revision: 1, card: null, chat: true, work: 'repo/w1', to: '@user', requestedBy: ROOT,
  question: SECRET, options: ['예', '보류'], recommendation: '예', reason: SECRET, status: 'open', at: at(0)};
const work = {key: 'repo/w1', id: 'w1', repo: 'repo', status: 'open', owner: ROOT, title: '업무', goal: 'g',
  revision: 1, at: at(0), ownedAt: at(0), history: [],
  executions: [{key: 'repo/t1', phase: 'implementation', round: 1}]};
const doneCard = {id: 't1', key: 'repo/t1', role: WORKER, board: 'partial', status: 'done', activity: 'done',
  workType: 'execution', at: at(0)};
const doneRun = [{kind: 'send', role: WORKER, taskId: 't1', t: at(0)},
  {kind: 'done', role: WORKER, taskId: 't1', result: 'ok', t: at(1)}];

async function simulate({first = 0, until, read, entries, ledgerFails = () => false, works = []}) {
  let minute = first;
  const controller = new AbortController(), sent = [], nudges = [];
  const roles = [ROOT, LEAD, WORKER];
  entries ??= [...roles.map((role, i) =>
    ({kind: 'start', role, session: `kadan-${role}`, panePid: i + 1, t: at(-10)})), ...(works.length ? doneRun : [])];
  await runWatch({
    intervalMs: MINUTE, stallN: 2, idleMs: 15 * MINUTE, signal: controller.signal, now: () => epoch + minute * MINUTE,
    floor: {list: () => roles.map((role, i) => ({session: `kadan-${role}`, pid: i + 1})),
      read: () => 'frozen', alive: () => true},
    parents: new Map([[WORKER, LEAD], [LEAD, ROOT], [ROOT, '@user']]), routes: new Map(), superRole: ROOT,
    readEntries: () => { if (ledgerFails(minute)) throw new Error('원장 읽기 실패'); return entries; },
    readWorks: () => works, readCards: () => (works.length ? [doneCard] : []),
    readDecisions: () => read(minute),
    sendAlert: (role, message) => sent.push({minute, role, message}),
    sendNudge: (role, message) => nudges.push({minute, role, message}),
    record: event => entries.push({...event, t: at(minute)}), print: () => {},
    spawn: () => ({status: 0, stdout: ''}), sleep: async () => { if (++minute >= until) controller.abort(); },
  });
  const rows = entries.filter(e => e.kind === 'alert' && e.id === ALERT)
    .map(e => [(Date.parse(e.t) - epoch) / MINUTE, e.resolved ? '해소' : '발송']);
  return {entries, nudges, rows, sent: sent.filter(s => s.message.includes('건너뜀'))};
}

test('감시기: 건너뜀이 3주기 이어지면 1번 알리고, 없어지면 해소한다. 본문에 결정 글이 없다', async () => {
  const run = await simulate({until: 9, read: minute =>
    ({decisions: [openDecision], skipped: minute < 7 ? skip : []})});
  assert.deepEqual(run.rows, [[2, '발송'], [7, '해소']]);
  assert.deepEqual(run.sent.map(s => [s.minute, s.role]), [[2, ROOT]]);
  assert.match(run.sent[0].message, /1줄을 읽지 못해 건너뜀: 모르는 요청자 꼴/);
  assert.match(run.sent[0].message, /재시작/);
  assert.doesNotMatch(run.sent[0].message, new RegExp(SECRET));
  const short = await simulate({until: 6, read: minute => ({decisions: [], skipped: minute < 2 ? skip : []})});
  assert.deepEqual(short.rows, [], '2주기는 조용하다');
});

test('감시기: 건너뛴 줄이 있어도 정상으로 읽힌 열린 결정은 답 대기로 센다', async () => {
  const busy = await simulate({until: 25, works: [work], read: () => ({decisions: [openDecision], skipped: skip})});
  assert.deepEqual(busy.nudges.filter(n => n.role === ROOT), []);
  const idle = await simulate({until: 25, works: [work], read: () => ({decisions: [], skipped: skip})});
  assert.ok(idle.nudges.some(n => n.role === ROOT), '대조: 그 결정이 없으면 놀고 있음이 난다');
});

test('감시기: 재시작해도 다시 보내지 않고, 통째로 못 읽은 주기를 해소로 보지 않는다', async () => {
  const before = await simulate({until: 4, read: () => ({decisions: [], skipped: skip})});
  assert.deepEqual(before.rows, [[2, '발송']]);
  const after = await simulate({first: 4, until: 10, entries: before.entries, read: minute => {
    if (minute < 6) throw new Error('통째로 실패');
    return {decisions: [], skipped: minute < 8 ? skip : []};
  }});
  assert.deepEqual(after.sent, []);
  assert.deepEqual(after.rows, [[2, '발송'], [8, '해소']]);
});

test('감시기: 앞 경보를 복원하기 전(원장을 못 읽는 동안)에는 내지 않는다', async () => {
  const run = await simulate({until: 8, ledgerFails: minute => minute < 5,
    read: () => ({decisions: [], skipped: skip})});
  assert.deepEqual(run.rows, [[5, '발송']]);
});

test('건너뜀 경보의 받는 쪽은 결정 목록·원장 경보와 같다', () => {
  const to = id => explainAlertRoute({id, kind: '모름'}, new Map(), new Set([`kadan-${ROOT}`]), ROOT);
  assert.deepEqual(to(ALERT), to('decisions:unreadable'));
  assert.deepEqual(to(ALERT), to('ledger:unreadable'));
});

// ── 대시보드 ──
test('대시보드: 정상 결정을 계속 보이면서 건너뛴 사실을 경고로 싣고, 없으면 칸이 없다', async () => {
  const f = dashboardFixture({count: 3});
  await new Promise(resolve => f.server.listen(0, '127.0.0.1', resolve));
  const get = async route => {
    const response = await fetch(`http://127.0.0.1:${f.server.address().port}/api/dashboard/${route}`);
    return {status: response.status, body: response.ok ? await response.json() : await response.text()};
  };
  try {
    const before = {list: (await get('decisions')).body, summary: (await get('summary')).body};
    assert.equal('warning' in before.list, false);
    const [gone, ...kept] = before.list.items.map(d => d.id);
    const row = f.decisions.list().find(d => d.id === gone);
    appendStream(f.home, STREAM, {...row, revision: 2, status: 'answered', answer: {text: SECRET, source: 'slack'}});
    const warning = /결정 기록 1줄을 읽지 못해 건너뜀\(모르는 칸 꼴\)/;
    const list = (await get('decisions')).body;
    assert.deepEqual(list.items.map(d => d.id), kept);
    assert.ok(kept.length > 0);
    assert.match(list.warning, warning);
    const one = (await get(`decisions?id=${gone}`)).body;
    assert.equal(one.item, null);
    assert.match(one.warning, warning);
    assert.match((await get('decisions?past=1')).body.warning, warning);
    for (let i = 0; i < 2; i++) { // 두 번째는 기억한 목록으로 답해도 경고가 남는다
      const summary = (await get('summary')).body;
      assert.equal(summary.decisions, before.summary.decisions - 1);
      assert.match(summary.errors.join('\n'), warning);
      assert.doesNotMatch(JSON.stringify(summary), new RegExp(SECRET));
    }
  } finally { f.server.close(); }
});

test('가벼운 요약과 전체 수집도 같은 경고를 싣고, 통째로 못 읽으면 지금처럼 오류다', t => {
  const f = dashboardFixture({count: 3}), [gone] = f.decisions.list();
  const home = process.env.KADAN_HOME;
  process.env.KADAN_HOME = f.home;
  t.after(() => { process.env.KADAN_HOME = home; });
  const read = createDashboardSummaryReader(f.home, {listSessions: () => []});
  const open = read().decisions;
  appendStream(f.home, STREAM, {...gone, revision: 2, requestedProfile: 'boss'});
  const full = loadWallSnapshot();
  assert.equal(full.decisionError, null);
  for (let i = 0; i < 2; i++) { // 두 번째는 기억한 목록이다
    const summary = read();
    assert.equal(summary.decisions, open - 1);
    assert.deepEqual(summary.errors, [full.decisionWarning]);
  }
  t.mock.method(DecisionStore.prototype, 'readList', () => { throw new Error('통째로 실패'); });
  const broken = createDashboardSummaryReader(f.home, {listSessions: () => []})();
  assert.deepEqual([broken.decisions, broken.errors], [null, ['통째로 실패']]);
});

test('오늘 창구: 정상 결정은 그대로, 건너뛴 사실은 warnings로, 건너뛴 결정 단건은 503이다', () => {
  const f = dashboardFixture({count: 3});
  const read = createDashboardTodayReader(f.home, {listSessions: () => []});
  const all = new URL('http://local/api/dashboard/today?scope=all');
  const before = read(all);
  assert.equal('warnings' in before, false);
  const [gone] = f.decisions.list();
  appendStream(f.home, STREAM, {...gone, revision: 2, requestedProfile: 'boss'});
  const after = read(all);
  assert.equal(after.mine.decisions.count, before.mine.decisions.count - 1);
  assert.match(after.warnings[0], /1줄을 읽지 못해 건너뜀\(모르는 요청자 꼴\)/);
  const one = id => read.decision(new URL(`http://local/api/dashboard/today-decision?id=${id}`));
  assert.throws(() => one(gone.id), error => error.status === 503 && /읽지 못함/.test(error.message));
  const missing = '00000000-0000-4000-8000-000000000000';
  assert.throws(() => one(missing), error => error.status === 404);
});
