import './helpers/isolated-home.mjs';
import test, {afterEach, beforeEach, mock} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {appendStream, createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {CardStore} from '../src/card-store.mjs';
import {DecisionStore} from '../src/decisions.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {incrementalCounts, readLedgerIncremental} from '../src/ledger-incremental.mjs';
import {createDashboardStoreReader} from '../src/dashboard-store-reader.mjs';
import {createWallServer} from '../src/wall.mjs';
import {createDashboardReaders} from '../src/commands/tree-wall.mjs';
import {emptyWorkFacts} from '../src/work-list-facts.mjs';
import {createDashboardTodayReader, cut, kstDayStart, sortBy, TODAY_LIMITS} from '../src/dashboard-today.mjs';
import {createProjectScope} from '../src/today-project-scope.mjs';
import {isMergeRequest} from '../src/dashboard-kanban.mjs';
import {STALE_MS} from '../src/dashboard-execution.mjs';
import {TEAM, AUD, EMAIL, HOST, makeKey, sign} from './helpers/access-jwt-fixture.mjs';

// 이 파일의 시계는 멈춰 있고 tick할 때만 간다(저장소가 찍는 시각도 같다). 실제 시계로는 KST 자정 앞뒤에 날짜 경계가 끼어들고,
// 같은 밀리초에 만든 업무의 순서가 바뀌었다(KDN-TODO-043). 정오 KST에서 시작해 시험마다 1분씩 앞으로 간다:
// 제품이 프로세스에서 본 가장 늦은 시각(listFactsClockHigh)을 기억해, 시험끼리 시계가 뒤로 가면 다시 계산한다.
let clockStart = Date.parse('2026-12-02T03:00:00.000Z');
const tick = ms => mock.timers.tick(ms);
beforeEach(() => mock.timers.enable({apis: ['Date'], now: clockStart}));
afterEach(() => { clockStart = Date.now() + 60_000;mock.timers.reset(); });

const tmp = name => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `kadan-today-${name}-`)));
function makeHome() {
  const home = tmp('home');
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  return home;
}
const urlOf = (...projects) => {
  const url = new URL('http://localhost/api/dashboard/today');
  for (const project of projects) url.searchParams.append('project', project);
  return url;
};
const pathOf = (...projects) => { const url = urlOf(...projects);return url.pathname + url.search; };
const bodyOf = value => { const {collectedAt, ...rest} = JSON.parse(JSON.stringify(value));return rest; };
const SUP = 'demo-감독', WORKER = 'demo-작업자', REVIEWER = 'demo-검수자';

// 진짜 저장소에 업무와 실행을 만든다. 실행은 배정하고 원장에 발령(send)을 남긴다.
function addWork(home, repo, id, fields = {}) {
  const works = new WorkStore(home);
  const work = works.create({key: `demo/${id}`, title: `업무 ${id}`, goal: '목표', scope: '범위', acceptance: '조건',
    owner: SUP, repoPath: repo, ...fields});
  return work.key;
}
function patchWork(home, key, action, fields, by = SUP) {
  const works = new WorkStore(home);
  return works.change(key, action, fields, {revision: works.get(key).revision, by, note: '시험'});
}
function addExecution(home, repo, workKey, id, phase, round, {role = WORKER, done = null, outcome = null,
  sentAt = new Date().toISOString()} = {}) {
  const cards = new CardStore(home);
  const card = cards.create({repo: 'demo', id, repoPath: repo, title: `실행 ${id}`, body: '# 실행\n\n## 목표\n시험', by: '사람'});
  cards.update(card.key, {status: 'assigned', scope: '범위', board: 'board', role, rallyId: `rally-${id}`,
    rallyTitle: '묶음', rallyRound: String(round), rallyStep: phase}, {revision: card.revision, by: SUP, note: '배정'});
  if (workKey) patchWork(home, workKey, 'link', {execution: card.key, phase, round});
  appendLedger({kind: 'send', role, by: SUP, taskId: card.key, t: sentAt}, home);
  if (outcome) {
    const current = cards.get(card.key);
    fs.writeFileSync(current.resultPath, '결과');
    cards.report(card.key, {revision: current.revision, outcome, by: role});
  }
  if (done) {
    appendLedger({kind: 'done', role, by: role, taskId: card.key, result: done, t: new Date().toISOString()}, home);
  }
  return card.key;
}
function seed(home, repo, count, from = 0) {
  for (let i = from; i < from + count; i++) {
    const key = addWork(home, repo, `work-${String(i).padStart(3, '0')}`);
    addExecution(home, repo, key, `exec-${String(i).padStart(3, '0')}`, 'implementation', 1);
  }
}
// 판독기마다 부른 횟수를 센다. 업무·카드 판독기는 부를 때마다 마지막 줄(heads) 전체를 대조하므로 0회 = 0줄이다.
function counting(home, options = {}) {
  const works = createDashboardStoreReader(home, 'works', {facts: true});
  const cards = createDashboardStoreReader(home, 'cards', {facts: true});
  const calls = {works: 0, cards: 0, ledger: 0, decisions: 0, sessions: 0};
  const read = createDashboardTodayReader(home, {
    readWorks: () => { calls.works++;return works.readRows(); },
    readCards: () => { calls.cards++;return cards.readRows(); },
    readEntries: () => { calls.ledger++;return readLedgerIncremental(home); },
    readDecisions: () => { calls.decisions++;return new DecisionStore(home).list({dashboard: true}); },
    listSessions: () => { calls.sessions++;return []; },
    ...options});
  // calls: 이 시험이 판독기 바깥에서 직접 센 호출 수. stats: 구현이 스스로 센 값(read.info()).
  // 둘을 다른 칸에 둔다. 같은 이름으로 합치면 한쪽이 다른 쪽을 덮어써, 구현의 자기 보고만 보게 된다.
  const snapshot = () => ({calls: {...calls}, stats: read.info(), applied: works.info().rows + cards.info().rows,
    ledgerFull: incrementalCounts().full});
  const minus = (after, before, names) => Object.fromEntries(names.map(name => [name, after[name] - before[name]]));
  // 한 번 조회하는 동안 늘어난 계측만 돌려준다.
  const measure = url => {
    const before = snapshot(), value = read(url), after = snapshot();
    return {value, delta: {calls: minus(after.calls, before.calls, Object.keys(calls)),
      stats: minus(after.stats, before.stats, STAT_NAMES),
      applied: after.applied - before.applied, ledgerFull: after.ledgerFull - before.ledgerFull}};
  };
  return {read, measure};
}
const STAT_NAMES = ['gate', 'events', 'full', 'works', 'cards', 'ledger', 'decisions', 'centers', 'aggregates'];
// 변경 없는 조회의 계측. 인자로 달라지는 칸만 적는다.
const quiet = (calls = {}, stats = {}, rest = {}) => ({
  calls: {works: 0, cards: 0, ledger: 0, decisions: 0, sessions: 1, ...calls},
  stats: {gate: 1, events: 0, full: 0, works: 0, cards: 0, ledger: 0, decisions: 0, centers: 0, aggregates: 0,
    ...stats},
  applied: 0, ledgerFull: 0, ...rest});

for (const size of [3, 30]) {
  test(`today §6-1 §6-2 §6-3 읽기 계측(업무 ${size}건): 변경 없는 조회 0줄, 감시 주기 한 줄은 새 줄만, 원장은 증분`, () => {
    const home = makeHome(), repo = tmp('repo');
    seed(home, repo, size);
    const {measure} = counting(home), url = urlOf(repo);
    const first = measure(url);
    assert.deepEqual([first.delta.stats.full, first.delta.calls.works, first.delta.calls.cards], [1, 1, 1]);
    assert.equal(first.value.open.count, size);
    assert.equal(first.value.attention.stuck.count, size, '세션이 없는 발령은 모두 확인 필요');
    // §6-1: 변경 없는 조회는 사건 번호 한 줄과 세션 목록 한 번뿐이다. 업무·카드·원장·결정을 읽지 않는다.
    for (let i = 0; i < 3; i++) {
      const again = measure(url);
      assert.deepEqual(again.delta, quiet(), `변경 없는 조회 ${i + 1}`);
      assert.deepEqual(bodyOf(again.value), bodyOf(first.value));
    }
    // §6-2 + 후속(가): 감시 주기 사건 한 줄 뒤에는 새 사건 줄 하나만 읽는다. 업무·카드 판독기를 부르지 않고,
    // 카드 상태와 범위 집계를 다시 계산하지 않는다. §6-3: 원장은 새 줄만 이어 읽는다(전체 다시 읽기 0).
    appendLedger({kind: 'watch-cycle', by: 'watch', pid: 7, hierarchy: '/h.json', judge: true, intervalMs: 60000,
      sessions: 2, supervisorSessions: 1, ok: true, t: new Date().toISOString()}, home);
    const cycle = measure(url);
    assert.deepEqual(cycle.delta, quiet({ledger: 1}, {events: 1, ledger: 1}));
    assert.deepEqual(bodyOf(cycle.value), bodyOf(first.value));
    assert.deepEqual(measure(url).delta, quiet());
    // 업무 한 건이 바뀌면 업무 판독기만 부르고(바뀐 흐름의 새 사건 1줄 적용) 범위 집계만 다시 계산한다.
    patchWork(home, 'demo/work-000', 'update', {nextAction: '다음 행동'});
    const changed = measure(url);
    assert.deepEqual(changed.delta, quiet({works: 1}, {events: 1, works: 1, aggregates: 1}, {applied: 1}));
    assert.equal(changed.value.open.items.find(item => item.key === 'demo/work-000').next, '다음 행동');
    // 결정 한 건: 결정만 다시 읽는다.
    new DecisionStore(home, {notify: () => ({delivered: true})}).request('demo/exec-000',
      {question: '적용할까요?', options: ['적용', '보류'], recommendation: '적용', reason: '이유\n- 확인 경로 없음: 시험'}, 'demo-슈퍼감독');
    const decided = measure(url);
    assert.deepEqual(decided.delta, quiet({decisions: 1}, {events: 1, decisions: 1, aggregates: 1}));
    assert.equal(decided.value.mine.decisions.count, 1);
    assert.deepEqual(measure(url).delta, quiet());
    // 5767797f-5: 카드의 사건 흐름이 아닌 흐름(설명 기록)이 붙어도 카드 판독기를 부르지 않는다.
    appendStream(home, 'cards/demo/exec-000/briefs.jsonl', {at: new Date().toISOString(), text: '설명'});
    assert.deepEqual(measure(url).delta, quiet({}, {events: 1}), '5767797f-5');
  });
}

test('today 후속(가) 범위 집계는 정규화한 프로젝트 집합으로 기억한다: 순서·중복이 달라도 다시 계산하지 않는다', () => {
  const home = makeHome(), repoA = tmp('a'), repoB = tmp('b');
  seed(home, repoA, 2);
  addWork(home, repoB, 'other');
  const {measure} = counting(home);
  assert.equal(measure(urlOf(repoA)).delta.stats.aggregates, 1);
  assert.equal(measure(urlOf(repoA, repoA)).delta.stats.aggregates, 0);
  assert.equal(measure(urlOf(`${repoA}/`)).delta.stats.aggregates, 0, '끝의 /만 다른 경로는 같은 집합');
  const both = measure(urlOf(repoB, repoA));
  assert.equal(both.delta.stats.aggregates, 1);
  assert.equal(both.value.open.count, 3);
  assert.equal(measure(urlOf(repoA, repoB)).delta.stats.aggregates, 0);
  assert.equal(measure(urlOf(repoA)).delta.stats.aggregates, 0, '앞서 본 집합은 그대로 남아 있다');
  assert.equal(measure(urlOf(repoB)).value.open.count, 1);
});

test('today 후속(나) 시계만 지나도 늦은 값을 내지 않는다: 카드에 적힌 시각을 지나면 카드 상태와 집계를 다시 계산한다', () => {
  const home = makeHome(), repo = tmp('repo');
  seed(home, repo, 2);
  const cards = new CardStore(home), key = 'demo/exec-000';
  // 담당 세션이 살아 있고(시작 기록의 PID와 같음) 진행 보고가 있으면 보고 시각 뒤로는 막힌 것이 아니다.
  appendLedger({kind: 'start', role: WORKER, session: `kadan-${WORKER}`, panePid: 4242,
    t: new Date().toISOString()}, home);
  cards.update(key, {activity: 'running'},
    {revision: cards.get(key).revision, by: WORKER, noteKind: 'progress', note: '시작'});
  const real = Date.now();
  let time = real - 5 * 60_000;
  // 세션 목록을 이 시험의 것으로 바꿔 넣었으므로 세는 칸(sessions)은 늘 0이다.
  const sessions = () => [{session: `kadan-${WORKER}`, pid: 4242, alive: true}], still = quiet({sessions: 0});
  const cached = counting(home, {now: () => time, listSessions: sessions}), url = urlOf(repo);
  const fresh = () => counting(home, {now: () => time, listSessions: sessions}).read(url);
  const early = cached.measure(url);
  assert.deepEqual(bodyOf(early.value), bodyOf(fresh()));
  // 사건은 그대로이고(읽기 0줄) 시계만 4분 58초 지났다: 발령·보고 시각을 지났으므로 다시 계산해야 한다.
  time = real + 2000;
  const late = cached.measure(url);
  assert.deepEqual(late.delta, quiet({sessions: 0}, {centers: 1, aggregates: 1}));
  assert.deepEqual(bodyOf(late.value), bodyOf(fresh()), '새로 만든 판독기와 같은 값');
  assert.deepEqual([early.value.attention.stuck.count, late.value.attention.stuck.count], [2, 1],
    '보고 시각 전에는 두 실행 모두 확인 필요, 뒤에는 보고한 실행이 빠진다');
  // 경계를 다 지난 뒤에는 시계가 가도 다시 계산하지 않는다.
  time += 60_000;
  assert.deepEqual(cached.measure(url).delta, still);
  // f0455ac9-5: 시계가 보고 시각보다 앞으로 돌아가면(같은 날짜 안) 앞 집계를 쓰지 않는다.
  time = real - 60_000;
  const back = cached.measure(url);
  assert.deepEqual(back.delta, quiet({sessions: 0}, {centers: 1, aggregates: 1}), 'f0455ac9-5');
  assert.equal(back.value.attention.stuck.count, 2, '보고 시각 전으로 돌아갔으므로 다시 둘 다 확인 필요');
  assert.deepEqual(bodyOf(back.value), bodyOf(fresh()), '새로 만든 판독기와 같은 값');
  // 되돌아간 뒤 사건 없이 다시 보고 시각을 지나도 늦은 값을 내지 않는다(되돌아간 시각에서 경계를 새로 잡는다).
  time = real + 2000;
  const again = cached.measure(url);
  assert.deepEqual(again.delta, quiet({sessions: 0}, {centers: 1, aggregates: 1}), 'f0455ac9-5 다시 앞으로');
  assert.equal(again.value.attention.stuck.count, 1);
  assert.deepEqual(bodyOf(again.value), bodyOf(fresh()), '새로 만든 판독기와 같은 값');
});

// ── 저장소 없이 판독기에 고정 자료를 넣는 시험 ──
const NOW = Date.parse('2026-12-02T04:17:00.000Z');
const REPO = '/없는/저장소/app';
function fakeWork(id, fields = {}) {
  const {openedAt = '2026-12-01T00:00:00.000Z', closedAt = null, facts = {}, ...rest} = fields;
  return {key: `app/${id}`, repo: 'app', id, repoPath: REPO, title: `업무 ${id}`, owner: 'app-감독', status: 'open',
    executions: [], mailRefs: [], progress: '', nextAction: '', turnOwner: '', revision: 1,
    at: openedAt ?? '2026-12-01T00:00:00.000Z', by: 'app-감독', ...rest,
    workFacts: {...emptyWorkFacts(), n: 1, ownerChange: {at: '2026-12-01T00:00:00.000Z'},
      opened: openedAt ? {at: openedAt} : null, ended: closedAt ? {at: closedAt} : null, ...facts}};
}
function fixed(home, {works = [], cards = [], entries = [], decisions = [], now = () => NOW, ...options} = {}) {
  return createDashboardTodayReader(home, {readWorks: () => works, readCards: () => cards, readEntries: () => entries,
    readDecisions: () => decisions, listSessions: () => [], now, ...options});
}
// 기록의 저장소 폴더가 없으면 적힌 글자 그대로가 기준이다. 보낸 쪽은 풀려야 하므로 진짜 폴더를 쓴다.
const realRepo = tmp('fixed');
const inRepo = (id, fields) => fakeWork(id, {repoPath: realRepo, ...fields});

test('today §6-12 KST 자정 경계: 15:00:00.000Z에 끝난 업무는 today, 1ms 앞은 previous, 서버 시간대와 무관', () => {
  const home = makeHome();
  const works = [
    inRepo('at-midnight', {status: 'done', closedAt: '2026-12-01T15:00:00.000Z'}),
    inRepo('just-before', {status: 'done', closedAt: '2026-12-01T14:59:59.999Z'}),
    inRepo('previous-start', {status: 'done', closedAt: '2026-11-30T15:00:00.000Z'}),
    inRepo('too-old', {status: 'done', closedAt: '2026-11-30T14:59:59.999Z'}),
    inRepo('cancelled', {status: 'cancelled', closedAt: '2026-12-02T01:00:00.000Z'}),
    inRepo('reopened', {status: 'open', closedAt: '2026-12-02T01:00:00.000Z'}),
  ];
  const savedZone = process.env.TZ;
  try {
    for (const zone of ['Asia/Seoul', 'America/Los_Angeles', 'UTC']) {
      process.env.TZ = zone;
      const {done} = fixed(home, {works})(urlOf(realRepo));
      assert.equal(done.timeZone, 'Asia/Seoul');
      assert.equal(done.today.since, '2026-12-01T15:00:00.000Z', zone);
      assert.equal(done.previous.since, '2026-11-30T15:00:00.000Z', zone);
      assert.deepEqual(done.today.items.map(item => item.key), ['app/at-midnight'], zone);
      assert.deepEqual(done.previous.items.map(item => item.key), ['app/just-before', 'app/previous-start'], zone);
      assert.deepEqual([done.today.count, done.previous.count], [1, 2]);
    }
  } finally { if (savedZone === undefined) delete process.env.TZ; else process.env.TZ = savedZone; }
  assert.equal(kstDayStart(Date.parse('2026-12-01T14:59:59.999Z')), Date.parse('2026-11-30T15:00:00.000Z'));
  // 후속(나): 기억한 판독기가 자정을 넘으면 사건이 없어도 묶음을 다시 나눈다.
  let time = Date.parse('2026-12-02T14:59:59.999Z');
  const read = fixed(home, {works, now: () => time});
  assert.deepEqual(read(urlOf(realRepo)).done.today.items.map(item => item.key), ['app/at-midnight']);
  time += 1;
  const next = read(urlOf(realRepo)).done;
  assert.equal(next.today.since, '2026-12-02T15:00:00.000Z');
  assert.deepEqual([next.today.count, next.previous.items.map(item => item.key)], [0, ['app/at-midnight']]);
  assert.equal(read.info().aggregates, 2);
});

test('today §6-13 정렬·상한·자르기: null은 맨 뒤, 동률은 다음 키의 코드 포인트 순, 두 번 조회한 바이트가 같다', () => {
  const home = makeHome();
  const same = '2026-12-01T03:00:00.000Z';
  const works = [
    inRepo('b', {openedAt: same}), inRepo('a', {openedAt: same}), inRepo('\u{FF21}', {openedAt: same}),
    inRepo('\u{20000}', {openedAt: same}), inRepo('none-2', {openedAt: null}), inRepo('none-1', {openedAt: null}),
    inRepo('newest', {openedAt: '2026-12-02T00:00:00.000Z'}), inRepo('bad-time', {openedAt: '어제'}),
    inRepo('long', {openedAt: '2026-11-01T00:00:00.000Z', nextAction: '가'.repeat(221), turnOwner: '사람',
      turnAt: '2026-12-01T01:00:00.000Z'}),
    inRepo('exact', {openedAt: '2026-11-01T00:00:00.000Z', nextAction: '😀'.repeat(220), turnOwner: '@user',
      turnAt: '2026-12-01T01:00:00.000Z'}),
    inRepo('held', {status: 'hold'}),
  ];
  const first = fixed(home, {works})(urlOf(realRepo));
  assert.deepEqual(first.open.items.map(item => item.key), ['app/newest', 'app/a', 'app/b', 'app/\u{FF21}',
    'app/\u{20000}', 'app/exact', 'app/long', 'app/bad-time', 'app/none-1', 'app/none-2']);
  assert.equal(first.open.items.at(-1).openedAt, null);
  assert.equal(first.paused.count, 1);
  const long = first.open.items.find(item => item.key === 'app/long');
  const exact = first.open.items.find(item => item.key === 'app/exact');
  assert.equal(long.next, `${'가'.repeat(219)}…`);
  assert.equal([...exact.next].length, 220, '상한과 같은 길이는 자르지 않는다(글자는 코드 포인트로 센다)');
  assert.deepEqual(first.mine.turnWaits.items.map(item => item.workKey), ['app/exact', 'app/long'], '같은 시각이면 업무 키 순');
  // 같은 자료를 섞어 넣은 새 판독기도 바이트가 같다.
  const second = fixed(home, {works: [...works].reverse()})(urlOf(realRepo));
  assert.equal(JSON.stringify(bodyOf(second)), JSON.stringify(bodyOf(first)));
  assert.equal(cut('abc', 3), 'abc');
  assert.equal(cut('abcd', 3), 'ab…');
  assert.deepEqual(sortBy([{t: 2, k: 'b'}, {t: null, k: 'a'}, {t: 2, k: 'a'}, {t: 1, k: 'z'}], x => x.t, x => x.k, 1)
    .map(x => `${x.t}${x.k}`), ['1z', '2a', '2b', 'nulla']);
  // count는 전체 수, items는 상한까지.
  const many = Array.from({length: 101}, (_, i) => inRepo(`w${String(i).padStart(3, '0')}`))
    .concat(Array.from({length: 51},
      (_, i) => inRepo(`d${i}`, {status: 'done', closedAt: '2026-12-02T01:00:00.000Z'})));
  const capped = fixed(home, {works: many})(urlOf(realRepo));
  assert.deepEqual([capped.open.count, capped.open.items.length], [101, TODAY_LIMITS.open]);
  assert.deepEqual([capped.done.today.count, capped.done.today.items.length], [51, TODAY_LIMITS.done]);
});

test('today 프로젝트 거르기: 결정은 업무가 먼저·카드가 다음, 경보는 범위 안 역할만, 기록 폴더가 없으면 적힌 글자 그대로', () => {
  const home = makeHome(), other = tmp('other');
  const works = [inRepo('login', {executions: [{key: 'app/exec-1', phase: 'implementation', round: 1}]}),
    fakeWork('elsewhere', {repoPath: other, owner: 'other-감독'}), fakeWork('gone', {owner: 'gone-감독'})];
  const decision = (id, fields) => ({id, to: '@user', requestedBy: 'app-슈퍼감독', question: `질문 ${id}?\n덧붙임`,
    options: ['가', '나'], recommendation: '가', reason: '이유', status: 'open', at: '2026-12-02T03:00:00.000Z',
    card: null, ...fields});
  const decisions = [
    decision('d-work', {work: 'app/login', card: 'other/exec-9'}),
    decision('d-merge', {work: 'app/login', reason: '머지 요청 https://github.com/example/app/pull/12',
      at: '2026-12-02T02:00:00.000Z'}),
    decision('d-other', {work: 'app/elsewhere'}), decision('d-missing', {work: 'app/없는-업무'}),
    decision('d-card-missing', {card: 'app/exec-없음'}), decision('d-answered', {work: 'app/login', status: 'answered'}),
    decision('d-null-time', {work: 'app/login', at: null}),
  ];
  const alert = (id, fields) => ({kind: 'alert', id, alertKind: '멈춤', by: 'watch', t: '2026-12-02T04:00:00.000Z',
    ...fields});
  const entries = [alert('a1', {role: 'app-감독'}), alert('a2', {recipient: 'app-감독'}), alert('a3', {role: 'other-감독'}),
    alert('a4', {role: 'app-감독'}), alert('a4', {role: 'app-감독', resolved: true}),
    alert('a5', {role: 'app-감독', alertKind: '자원'})];
  const read = fixed(home, {works, decisions, entries});
  const mine = read(urlOf(realRepo));
  assert.deepEqual(mine.scope.projects, [{status: 'matched'}]);
  assert.deepEqual(mine.mine.decisions.items.map(item => [item.id, item.title, item.workKey, item.merge]), [
    ['d-merge', '질문 d-merge?', 'app/login', true], ['d-work', '질문 d-work?', 'app/login', false],
    ['d-null-time', '질문 d-null-time?', 'app/login', false]]);
  assert.equal(mine.mine.decisions.count, 3);
  assert.equal(mine.attention.alerts.count, 2);
  assert.equal(read(urlOf(other)).attention.alerts.count, 1);
  // 등록된 저장소 폴더가 사라진 업무는 보낸 경로로는 잡히지 않는다(보낸 쪽이 풀리지 않는다).
  assert.deepEqual(read(urlOf(REPO)).scope.projects, [{status: 'unresolved'}]);
  assert.deepEqual(read(urlOf(tmp('empty'))).scope.projects, [{status: 'empty'}]);
  // 결정 기록을 못 읽으면 그 수만 모름이다.
  const broken = fixed(home, {works, readDecisions: () => { throw new Error('결정 이력 손상'); }})(urlOf(realRepo));
  assert.deepEqual(broken.mine.decisions, {count: null, items: []});
  assert.equal(broken.open.count, 1);
});

// ── HTTP ──
async function serve(home, options = {}) {
  let collected = 0;
  const loader = () => { collected++;throw new Error('오늘 창구가 화면 수집을 불렀음'); };
  const server = createWallServer(loader, {home, warmAfterMs: 0, ...options});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const call = (target, {method = 'GET', headers = {}} = {}) => new Promise((resolve, reject) => {
    const request = http.request({host: '127.0.0.1', port, method, path: target,
      headers: {host: `127.0.0.1:${port}`, ...headers}}, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({status: response.statusCode, headers: response.headers,
        text: Buffer.concat(chunks).toString('utf8')}));
    });
    request.on('error', reject);
    request.end();
  });
  return {call, collected: () => collected, close: () => server.close()};
}
const withSessions = (home, options = {}) => (
  {loadToday: createDashboardTodayReader(home, {listSessions: () => [], ...options})});

test('today §6-4 scope.projects는 보낸 순서·중복 그대로이고 ETag가 다르다. 같은 요청은 같은 본문·ETag·304, fresh는 200', async () => {
  const home = makeHome(), repo = tmp('repo'), missing = path.join(repo, '없는-폴더');
  seed(home, repo, 1);
  const server = await serve(home, withSessions(home));
  try {
    const a = await server.call(pathOf(repo, missing, repo)), b = await server.call(pathOf(missing, repo));
    assert.deepEqual([a.status, b.status], [200, 200]);
    assert.deepEqual(JSON.parse(a.text).scope.projects,
      [{status: 'matched'}, {status: 'unresolved'}, {status: 'matched'}]);
    assert.deepEqual(JSON.parse(b.text).scope.projects, [{status: 'unresolved'}, {status: 'matched'}]);
    assert.notEqual(a.headers.etag, b.headers.etag);
    assert.match(a.headers.etag, /^W\/"[0-9a-f]{64}"$/);
    assert.equal(a.headers['cache-control'], 'private, no-cache');
    assert.equal(a.headers['content-type'], 'application/json; charset=utf-8');
    assert.equal(a.headers['x-content-type-options'], 'nosniff');
    const {scope: scopeA, collectedAt: atA, ...restA} = JSON.parse(a.text);
    const {scope: scopeB, collectedAt: atB, ...restB} = JSON.parse(b.text);
    assert.deepEqual(restA, restB, '범위 집계는 같다');
    tick(5);
    const again = await server.call(pathOf(repo, missing, repo));
    assert.equal(again.headers.etag, a.headers.etag);
    assert.deepEqual(bodyOf(JSON.parse(again.text)), bodyOf(JSON.parse(a.text)));
    assert.notEqual(JSON.parse(again.text).collectedAt, atA, 'collectedAt은 ETag 계산에서 빠진다');
    const cached = await server.call(pathOf(repo, missing, repo), {headers: {'if-none-match': a.headers.etag}});
    assert.deepEqual([cached.status, cached.text, cached.headers.etag], [304, '', a.headers.etag]);
    const other = await server.call(pathOf(repo, missing, repo), {headers: {'if-none-match': b.headers.etag}});
    assert.equal(other.status, 200);
    const fresh = await server.call(`${pathOf(repo, missing, repo)}&fresh`,
      {headers: {'if-none-match': a.headers.etag}});
    assert.equal(fresh.status, 200);
    assert.equal(server.collected(), 0, '화면 수집을 부르지 않는다');
  } finally { server.close(); }
});

test('today §6-5 원장에 손상 줄이 있으면 503, project 0개는 그 상태여도 200 빈 결과. 읽기 실패 뒤에는 기억을 버리고 다시 읽는다', async () => {
  const home = makeHome(), repo = tmp('repo');
  seed(home, repo, 1);
  let broken = true, failWorks = false, sessionCalls = 0;
  const works = createDashboardStoreReader(home, 'works', {facts: true});
  const loadToday = createDashboardTodayReader(home, {
    readEntries: () => (broken
      ? [...readLedgerIncremental(home), {broken: true, line: 3}] : readLedgerIncremental(home)),
    readWorks: () => { if (failWorks) throw new Error('업무 읽기 실패'); return works.readRows(); },
    listSessions: () => { sessionCalls++;return []; }});
  const server = await serve(home, {loadToday});
  try {
    const bad = await server.call(pathOf(repo));
    assert.equal(bad.status, 503);
    assert.match(bad.text, /^저장소 확인 불가: 원장 손상/);
    assert.equal(bad.headers['content-type'], 'text/plain; charset=utf-8');
    assert.equal(bad.headers['cache-control'], 'no-store');
    assert.equal((await server.call(`${pathOf(repo)}&fresh`)).status, 503, 'fresh는 오류 응답을 바꾸지 않는다');
    const none = await server.call('/api/dashboard/today');
    assert.equal(none.status, 200);
    // 5767797f-4: done도 명시값과 대조한다. 기준 시각은 응답의 collectedAt에서 이 시험이 따로 계산한 KST 자정이다.
    const day = 24 * 3_600_000, shift = 9 * 3_600_000;
    const midnight = Math.floor((Date.parse(JSON.parse(none.text).collectedAt) + shift) / day) * day - shift;
    assert.deepEqual(bodyOf(JSON.parse(none.text)), {
      scope: {mode: 'projects', projects: []},
      repos: [],
      system: null,
      mine: {decisions: {count: 0, items: []}, turnWaits: {count: 0, items: []}, merges: {count: 0},
        // 잠재우기 PR-2 + 1단계 확장: 새 칸이 더해졌다. 기존 칸의 기대값은 그대로다.
        sleepingQuestions: {count: 0, items: []}},
      attention: {alerts: {count: 0, items: []}, stuck: {count: 0, items: []}},
      open: {count: 0, items: []},
      paused: {count: 0, items: []},
      done: {timeZone: 'Asia/Seoul',
        today: {since: new Date(midnight).toISOString(), count: 0, items: []},
        previous: {since: new Date(midnight - day).toISOString(), count: 0, items: []}},
    });
    const before = sessionCalls;
    await server.call('/api/dashboard/today');
    assert.equal(sessionCalls, before, 'project 0개는 세션 목록도 읽지 않는다');
    broken = false;
    assert.equal(JSON.parse((await server.call(pathOf(repo))).text).open.count, 1, '손상이 사라지면 다시 읽는다');
    // 업무를 읽지 못하면 빈 목록이 아니라 503이다.
    patchWork(home, 'demo/work-000', 'update', {nextAction: '바뀜'});
    failWorks = true;
    const failed = await server.call(pathOf(repo));
    assert.deepEqual([failed.status, failed.text], [503, '저장소 확인 불가: 업무 읽기 실패']);
    failWorks = false;
    assert.equal(JSON.parse((await server.call(pathOf(repo))).text).open.items[0].next, '바뀜');
  } finally { server.close(); }
});

test('today §6-6 세션 목록을 못 읽으면 200이고 막힌 것 수만 모름(null)이다. 다른 칸은 그대로 계산한다', async () => {
  const home = makeHome(), repo = tmp('repo');
  seed(home, repo, 2);
  let fail = true;
  const listSessions = () => { if (fail) throw new Error('tmux 조회 실패'); return []; };
  const server = await serve(home, withSessions(home, {listSessions}));
  // 판독기를 넘기지 않은 서버(기본값)는 세션 목록을 조회하지 않는다: 하위 프로세스 없이 모름으로 답한다.
  const plain = await serve(home);
  try {
    const unknown = JSON.parse((await server.call(pathOf(repo))).text);
    assert.equal(unknown.attention.stuck.count, null);
    assert.deepEqual([unknown.open.count, unknown.attention.alerts.count, unknown.mine.decisions.count], [2, 0, 0]);
    assert.deepEqual(unknown.open.items.map(item => item.stage), Array(2).fill({verdict: 'pending', label: '구현 진행 중'}));
    fail = false;
    const known = JSON.parse((await server.call(pathOf(repo))).text);
    assert.equal(known.attention.stuck.count, 2);
    assert.deepEqual(known.open, unknown.open, 'round·stage는 세션 생존과 무관하다');
    const byDefault = await plain.call(pathOf(repo));
    assert.equal(byDefault.status, 200);
    assert.equal(JSON.parse(byDefault.text).attention.stuck.count, null);
  } finally { server.close();plain.close(); }
});

test('today §6-7 대표 사례와 응답 모양: 4라운드 수정 진행 중(왜 보임), 검수 통과, 실행 없는 업무', async () => {
  const home = makeHome(), repo = tmp('repo');
  // 목록은 연 시각의 내림차순이고 같은 시각이면 이름순이다. 1초씩 벌려 만든 순서가 드러나게 한다.
  const open = id => { tick(1000);return addWork(home, repo, id); };
  const login = open('work-login'), search = open('work-search'), docs = open('work-docs');
  addExecution(home, repo, login, 'exec-impl', 'implementation', 3, {done: 'ok', outcome: 'implemented'});
  addExecution(home, repo, login, 'exec-review', 'review', 3, {role: REVIEWER, done: 'ok', outcome: 'changes'});
  addExecution(home, repo, login, 'exec-fix', 'fix', 4);
  // 초안으로 연결만 한 5라운드 실행은 세지 않는다.
  const draft = new CardStore(home).create({repo: 'demo', id: 'exec-draft', repoPath: repo, title: '초안',
    body: '# 초안', by: '사람'});
  patchWork(home, login, 'link', {execution: draft.key, phase: 'fix', round: 5});
  patchWork(home, login, 'update', {progress: '수정 발령, 범위는 판정표 3건', nextAction: '수정 완료 통지 뒤 재검수 연결'});
  addExecution(home, repo, search, 'exec-s-impl', 'implementation', 1, {done: 'ok', outcome: 'implemented'});
  addExecution(home, repo, search, 'exec-s-review', 'review', 1, {role: REVIEWER, done: 'ok', outcome: 'pass'});
  patchWork(home, search, 'update', {progress: '통과', turnOwner: '사람'});
  patchWork(home, docs, 'complete', {result: '끝냄'});
  const held = open('work-held');
  patchWork(home, held, 'update', {status: 'hold'});
  open('work-empty');
  appendLedger({kind: 'alert', id: 'alert-1', alertKind: '멈춤', by: 'watch', role: WORKER,
    t: new Date().toISOString()}, home);
  new DecisionStore(home, {notify: () => ({delivered: true})}).request('demo/exec-fix',
    {question: '로그인 문구 A/B?', options: ['A', 'B'], recommendation: 'A', reason: '이유\n- 확인 경로 없음: 시험'}, 'demo-슈퍼감독');
  const server = await serve(home, withSessions(home));
  try {
    const response = await server.call(pathOf(repo)), body = JSON.parse(response.text);
    assert.equal(response.status, 200);
    assert.deepEqual(Object.keys(body),
      ['collectedAt', 'scope', 'system', 'repos', 'mine', 'attention', 'open', 'paused', 'done']);
    assert.match(body.collectedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    const byKey = Object.fromEntries(body.open.items.map(item => [item.key, item]));
    assert.deepEqual(body.open.items.map(item => item.key), ['demo/work-empty', 'demo/work-search', 'demo/work-login']);
    const item = byKey[login];
    assert.deepEqual(Object.keys(item),
      ['key', 'repo', 'title', 'state', 'owner', 'openedAt', 'round', 'stage', 'next', 'waiting', 'note', 'roles']);
    assert.deepEqual([item.round, item.stage, item.state, item.owner, item.next],
      [4, {verdict: 'pending', label: '수정 진행 중'}, 'running', SUP, '수정 완료 통지 뒤 재검수 연결']);
    assert.deepEqual([item.note.text, item.note.by], ['수정 발령, 범위는 판정표 3건', SUP]);
    assert.match(item.note.at, /\.\d{3}Z$/);
    assert.deepEqual(item.roles, [{role: SUP, session: `kadan-${SUP}`}, {role: WORKER, session: `kadan-${WORKER}`},
      {role: REVIEWER, session: `kadan-${REVIEWER}`}]);
    // 검수 통과: 1라운드라 '왜'는 싣지 않는다.
    assert.deepEqual([byKey[search].round, byKey[search].stage, byKey[search].note],
      [1, {verdict: 'pass', label: '최종 검수 통과'}, null]);
    assert.deepEqual(byKey['demo/work-empty'], {key: 'demo/work-empty', repo: 'demo', title: '업무 work-empty',
      state: 'running', owner: SUP, openedAt: byKey['demo/work-empty'].openedAt, round: null, stage: null, next: '',
      waiting: null, note: null, roles: [{role: SUP, session: `kadan-${SUP}`}]});
    assert.deepEqual(body.mine.turnWaits.items.map(wait => Object.keys(wait)), [['workKey', 'title', 'since']]);
    assert.equal(body.mine.turnWaits.items[0].workKey, search);
    assert.deepEqual(body.mine.merges, {count: 0});
    const [decision] = body.mine.decisions.items;
    assert.deepEqual(Object.keys(decision), [
      'id', 'title', 'workKey', 'requestedBy', 'at', 'merge',
      'revision', 'repo', 'chat', 'options', 'recommendation', 'reason', 'hasBody', 'proceeded', 'mergeInfo',
    ]);
    assert.deepEqual(
      [decision.title, decision.workKey, decision.requestedBy, decision.merge, body.mine.decisions.count],
      ['로그인 문구 A/B?', login, 'demo-슈퍼감독', false, 1]);
    assert.equal(body.attention.alerts.count, 1);
    assert.equal(body.attention.alerts.items.length, 1);
    assert.equal(body.attention.stuck.count, 1);
    assert.equal(body.attention.stuck.items.length, 1);
    assert.equal(body.paused.count, 1);
    assert.equal(body.paused.items.length, 1);
    assert.equal(body.paused.items[0].key, held);
    assert.deepEqual([body.open.count, body.done.today.count, body.done.previous.count], [3, 1, 0]);
    assert.deepEqual(Object.keys(body.done.today.items[0]), ['key', 'title', 'closedAt']);
    assert.equal(body.done.today.items[0].key, docs);
    assert.ok(!response.text.includes(repo), '응답에 저장소 경로를 싣지 않는다');
  } finally { server.close(); }
});

test('today §6-11 이 기계 밖 요청은 403, GET이 아니면 405, 다른 사이트 출처는 403, 잘못된 쿼리는 400, 저장소 없으면 503', async () => {
  const key = makeKey();
  const certs = http.createServer((request, response) => {
    response.writeHead(200, {'content-type': 'application/json'});response.end(JSON.stringify({keys: [key.jwk]}));
  });
  await new Promise(resolve => certs.listen(0, '127.0.0.1', resolve));
  const home = makeHome(), repo = tmp('repo');
  seed(home, repo, 1);
  let reads = 0;
  const today = createDashboardTodayReader(home, {listSessions: () => []});
  const server = await serve(home, {loadToday: url => { reads++;return today(url); },
    remote: {host: HOST, team: TEAM, aud: AUD, email: EMAIL},
    remoteOptions: {certsUrl: `http://127.0.0.1:${certs.address().port}/cdn-cgi/access/certs`}});
  const bare = createWallServer(() => { throw new Error('수집 금지'); }, {});
  await new Promise(resolve => bare.listen(0, '127.0.0.1', resolve));
  try {
    const target = pathOf(repo);
    assert.equal((await server.call(target)).status, 200);
    // 인증을 통과한 원격 요청: 프리셋 창구는 받지만 이 창구는 거절한다.
    const remote = {host: HOST, 'cf-access-jwt-assertion': sign(key)};
    assert.equal((await server.call('/api/dashboard/presets', {headers: remote})).status, 200);
    const denied = await server.call(target, {headers: remote});
    assert.deepEqual([denied.status, denied.text], [403, '이 창구는 이 기계에서만 조회할 수 있습니다']);
    assert.deepEqual([denied.headers['content-type'], denied.headers['cache-control']],
      ['text/plain; charset=utf-8', 'no-store']);
    assert.equal((await server.call('/api/dashboard/today', {headers: remote})).status, 403, 'project 0개보다 403이 먼저');
    assert.equal((await server.call(target, {headers: {host: HOST}})).status, 403, '인증 없는 외부 주소');
    const before = reads;
    const post = await server.call(target, {method: 'POST'});
    assert.deepEqual([post.status, post.headers.allow], [405, 'GET']);
    assert.equal((await server.call(target, {headers: {'sec-fetch-site': 'cross-site'}})).status, 403);
    assert.equal((await server.call(target, {headers: {origin: 'https://evil.example.com'}})).status, 403);
    assert.equal(reads, before, '거절한 요청은 판독기를 부르지 않는다');
    for (const [query, message] of [['?project=', 'project는 절대경로여야 합니다'],
      ['?project=relative%2Fpath', 'project는 절대경로여야 합니다'],
      [`?${Array(65).fill('project=%2Fa').join('&')}`, 'project는 최대 64개까지 줄 수 있습니다: 65개']]) {
      const bad = await server.call(`/api/dashboard/today${query}`);
      assert.deepEqual([bad.status, bad.text, bad.headers['content-type'], bad.headers['cache-control']],
        [400, message, 'text/plain; charset=utf-8', 'no-store'], query);
      assert.equal((await server.call(`/api/dashboard/today${query}&fresh`)).status, 400);
    }
    assert.equal((await server.call(`/api/dashboard/today?${Array(64).fill('project=%2Fa').join('&')}`)).status, 200);
    const port = bare.address().port;
    const none = await new Promise((resolve, reject) => http.get({host: '127.0.0.1', port, path: target}, response => {
      response.resume();response.on('end', () => resolve(response.statusCode));
    }).on('error', reject));
    assert.equal(none, 503);
  } finally { server.close();certs.close();bare.close(); }
});

test('today §6-2 실제 서버 연결: 요약 창구와 카드·업무·트리 입력 기억을 함께 써도 감시 주기 한 줄로 다시 계산하지 않는다', () => {
  const home = makeHome(), repo = tmp('repo');
  seed(home, repo, 2);
  const {loadToday, loadSummary} = createDashboardReaders(home, {listSessions: () => []});
  const url = urlOf(repo);
  const first = loadToday(url);
  assert.equal(first.attention.stuck.count, 2);
  loadSummary();
  loadToday(url);
  const before = loadToday.info();
  appendLedger({kind: 'watch-cycle', by: 'watch', pid: 7, hierarchy: '/h.json', judge: true, intervalMs: 60000,
    sessions: 2, supervisorSessions: 1, ok: true, t: new Date().toISOString()}, home);
  // 요약 창구가 먼저 새 사건을 읽고, 그 뒤에 오늘 창구가 읽는다. 순서를 바꿔 한 번 더.
  loadSummary();
  assert.deepEqual(bodyOf(loadToday(url)), bodyOf(first));
  appendLedger({kind: 'watch-cycle', by: 'watch', pid: 7, ok: true, t: new Date().toISOString()}, home);
  loadToday(url);
  loadSummary();
  loadToday(url);
  const after = loadToday.info();
  assert.deepEqual([after.centers, after.aggregates, after.works, after.cards, after.full],
    [before.centers, before.aggregates, before.works, before.cards, before.full]);
  assert.equal(after.events - before.events, 2, '새 사건 두 줄만 읽었다');
});

// ── 8라운드 판정표 ──
test('today f0455ac9-4 merge 표시는 대시보드 칸반과 같은 PR 주소 판정이다(www 주소는 참, 번호 뒤 영문자는 거짓)', async () => {
  const all = [
    ['https://www.github.com/example/project/pull/7', true],
    ['https://github.com/example/project/pull/7abc', false],
    ['https://github.com/example/project/pull/7', true],
    ['PR:https://github.com/example/project/pull/7', true],
    ['PR:github.com/example/project/pull/7', true],
    ['확인https://github.com/example/project/pull/7', true],
    ['확인github.com/example/project/pull/7', true],
    ['HTTPS://GITHUB.COM/example/project/pull/7', true],
    ['https://github.com/example/project/PULL/7', false],
    ['https://github.com/example/project/Pull/7', false],
    ['https://evil.com/https://github.com/example/project/pull/7', false],
    ['repo/w1:https://github.com/example/project/pull/7', true],
    ['repo/w1:github.com/example/project/pull/7', true],
    ['검토/확인https://github.com/example/project/pull/7', true],
    ['검토/확인github.com/example/project/pull/7', true],
    ['https://example.test/a,PR:https://github.com/example/project/pull/7', true],
    ['PR:https://github.com/example/project/pull/7,PR:https://github.com/example/project/pull/8', true],
    ['https://evil.com/확인https://github.com/example/project/pull/7', false],
    ['https://evil.com/a:github.com/example/project/pull/7', false],
    ['https://github.com/example/project/pull/7,확인https://github.com/example/project/pull/8', true],
    ['//github.com/example/project/pull/7', false],
    ['PR://github.com/example/project/pull/7', false],
    ['https://evil.com/github.com/example/project/pull/7', false],
    ['https://user:github.com/example/project/pull/7', false],
    ['https://evil.com/?next=https://github.com/example/project/pull/7', false],
    ['notgithub.com/example/project/pull/7', false],
    ['sub.github.com/example/project/pull/7', false],
  ];
  // 응답은 결정을 20건(TODAY_LIMITS.decisions)까지만 실으므로 나눠서 묻는다.
  for (let at = 0; at < all.length; at += 20) {
    const cases = all.slice(at, at + 20);
    const home = makeHome(), repo = tmp('repo');
    const work = addWork(home, repo, 'work-merge');
    const store = new DecisionStore(home, {notify: () => ({delivered: true})});
    const ask = address => store.request(null, {chat: true, work, question: `머지할까요? ${address}`,
      options: ['머지', '보류'], recommendation: '머지', reason: '이유\n- 확인 경로 없음: 시험'}, 'demo-슈퍼감독');
    const ids = cases.map(([address]) => ask(address).id);
    const server = await serve(home, withSessions(home));
    try {
      const {mine} = JSON.parse((await server.call(pathOf(repo))).text);
      const byId = new Map(mine.decisions.items.map(item => [item.id, item]));
      assert.deepEqual(ids.map(id => byId.get(id).merge), cases.map(([, expected]) => expected));
      // 칸반이 같은 결정을 머지 요청으로 보는지와 하나씩 같다.
      const stored = new Map(store.list({dashboard: true}).map(decision => [decision.id, decision]));
      assert.deepEqual(ids.map(id => isMergeRequest(stored.get(id))), cases.map(([, expected]) => expected));
    } finally { server.close(); }
  }
});

test('today 5767797f-6 경보의 역할 집합은 막힌 것과 같이 조율 카드를 뺀다', () => {
  const home = makeHome(), repo = tmp('repo');
  const cards = new CardStore(home);
  const card = cards.create({repo: 'demo', id: 'coord-1', repoPath: repo, title: '조율', body: '# 조율', by: '사람',
    workType: 'coordination'});
  cards.update(card.key, {status: 'assigned', scope: '범위', board: 'board', role: 'demo-조율자'},
    {revision: card.revision, by: SUP, note: '배정'});
  appendLedger({kind: 'send', role: 'demo-조율자', by: SUP, taskId: card.key, t: new Date().toISOString()}, home);
  const alert = (id, role) => appendLedger({kind: 'alert', id, alertKind: '멈춤', by: 'watch', role,
    t: new Date().toISOString()}, home);
  alert('alert-coord', 'demo-조율자');
  const {read} = counting(home);
  const only = read(urlOf(repo));
  assert.deepEqual([only.attention.alerts.count, only.attention.stuck.count], [0, 0], '조율 카드만 있으면 둘 다 세지 않는다');
  // 대조군: 같은 저장소의 실행 카드 담당 앞 경보는 센다.
  const work = addWork(home, repo, 'work-a');
  addExecution(home, repo, work, 'exec-a', 'implementation', 1);
  alert('alert-worker', WORKER);
  const both = read(urlOf(repo));
  assert.deepEqual([both.attention.alerts.count, both.attention.stuck.count], [1, 1]);
});

// 12-25 F12: 해결된 경보는 기억에 남기지 않는다. 세 읽기 경로(상태표·원장 배열·비상주 폴백)가 같아야 한다.
for (const [name, prepare] of [
  ['상태표', home => createDashboardTodayReader(home, {listSessions: () => []})],
  ['원장 배열', home => counting(home).read],
  ['비상주 폴백', home => {
    appendLedger({kind: 'ping', role: WORKER, by: SUP, t: Date.now()}, home); // 문자열 아닌 시각이면 상태표를 쓰지 않는다
    return createDashboardTodayReader(home, {listSessions: () => [], log: () => {}});
  }],
]) {
  test(`today F12 해결된 경보는 기억에서 빠지고, 닫힘·다시 열림이 바로 다음 조회에 보인다(${name})`, () => {
    const home = makeHome(), repo = tmp('repo');
    seed(home, repo, 1);
    const alert = (id, extra = {}) => appendLedger({kind: 'alert', id, alertKind: '멈춤', by: 'watch', role: WORKER,
      t: new Date().toISOString(), ...extra}, home);
    for (const id of ['old-1', 'old-2', 'old-3']) { alert(id);alert(id, {resolved: true}); }
    alert('live-1');alert('live-2');
    const read = prepare(home);
    const shown = () => read(urlOf(repo)).attention.alerts.items.map(item => item.id).sort();
    assert.deepEqual(shown(), ['live-1', 'live-2']);
    assert.equal(read.info().alertsHeld, 2, '처음 읽을 때 이미 해결된 경보는 들지 않는다');
    alert('live-1', {resolved: true});
    assert.deepEqual(shown(), ['live-2'], '해결 직후 첫 조회에서 닫힌다');
    assert.equal(read.info().alertsHeld, 1, '해결된 경보를 기억에서 뺀다');
    alert('live-1');
    assert.deepEqual(shown(), ['live-1', 'live-2'], '같은 ID가 다시 열리면 다시 보인다');
    assert.equal(read.info().alertsHeld, 2);
    alert('live-1', {resolved: true});alert('live-2', {resolved: true});
    assert.deepEqual(shown(), []);
    assert.equal(read.info().alertsHeld, 0);
  });
}

test('today f0455ac9-3 기록 경로가 기억에서 밀렸다가 다른 프로젝트로 다시 풀리면 앞서 계산한 집계도 다시 만든다', () => {
  const home = makeHome(), base = tmp('evict');
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(name => {
    const dir = path.join(base, name);
    fs.mkdirSync(dir);
    return dir;
  });
  const alias = path.join(base, 'alias');
  fs.symlinkSync(a, alias);
  // 기록 경로 셋(alias → a, c, d)에 기억 상한 2: 집계 한 번에 기록 경로가 밀려난다(제품 기본 상한은 4,096).
  const works = [fakeWork('moved', {repoPath: alias}), fakeWork('in-c', {repoPath: c}),
    fakeWork('in-d', {repoPath: d})];
  const make = () => fixed(home, {works, scope: createProjectScope({maxEntries: 2})});
  const read = make();
  const stateOf = body => [body.scope.projects[0].status, body.open.count];
  const state = project => stateOf(read(urlOf(project)));
  const freshState = project => stateOf(make()(urlOf(project)));
  assert.deepEqual([state(a), state(b)], [['matched', 1], ['empty', 0]]);
  // 링크를 b로 돌린 뒤 다른 프로젝트를 조회하면 그 집계가 alias를 다시 푼다(→ b).
  fs.renameSync(alias, path.join(base, 'alias-old'));
  fs.symlinkSync(b, alias);
  assert.deepEqual(state(c), ['matched', 1]);
  // 원장·업무·날짜는 그대로지만, 앞서 계산한 a·b의 집계는 옛 풀이로 만든 것이라 다시 만들어야 한다.
  assert.deepEqual([state(a), state(b)], [['empty', 0], ['matched', 1]]);
  assert.deepEqual([state(a), state(b)], [freshState(a), freshState(b)], '새로 만든 판독기와 같은 값');
});

// 실행 횟수를 파일에 남기는 가짜 tmux·git을 PATH 맨 앞에 둔다(실제 하위 프로세스 수를 잰다).
function fakeBinaries() {
  const dir = tmp('bin'), log = path.join(dir, 'calls.log');
  fs.writeFileSync(path.join(dir, 'tmux'), `#!/bin/sh
echo "tmux $*" >> "$FAKE_BIN_LOG"
case "$FAKE_TMUX_MODE" in
  empty) exit 0;;
  missing) echo "no server running on /tmp/fake-socket" >&2; exit 1;;
  *) echo "open terminal failed: not a terminal" >&2; exit 1;;
esac
`, {mode: 0o755});
  fs.writeFileSync(path.join(dir, 'git'), '#!/bin/sh\necho "git $*" >> "$FAKE_BIN_LOG"\nexit 0\n', {mode: 0o755});
  fs.writeFileSync(log, '');
  const count = name => fs.readFileSync(log, 'utf8').split('\n').filter(line => line.startsWith(`${name} `)).length;
  return {dir, log, count, reset: () => fs.writeFileSync(log, '')};
}

test('today f0455ac9-6 요청당 세션 목록 하위 프로세스는 1회다(정상·서버 없음·조회 실패 모두), git은 0회', async () => {
  const home = makeHome(), repo = tmp('repo');
  seed(home, repo, 1);
  const bin = fakeBinaries();
  const saved = {PATH: process.env.PATH, log: process.env.FAKE_BIN_LOG, mode: process.env.FAKE_TMUX_MODE};
  process.env.PATH = `${bin.dir}${path.delimiter}${saved.PATH}`;
  process.env.FAKE_BIN_LOG = bin.log;
  try {
    // 세션 목록 조회를 바꿔 넣지 않는다: 대시보드 서버가 쓰는 실제 조회(tmux 실행)를 그대로 탄다.
    // 대기 한도를 보는 시험이 아니다: 가짜 tmux가 처음 뜨는 데만 1초 안팎이 걸려 기본 한도(1.5초)를 넘길 수 있다.
    const {loadToday} = createDashboardReaders(home, {sessionWaitMs: 10_000});
    const url = urlOf(repo);
    for (const [mode, stuck] of [['empty', 1], ['missing', 1], ['fail', null], ['empty', 1]]) {
      bin.reset();
      process.env.FAKE_TMUX_MODE = mode;
      assert.equal((await loadToday(url)).attention.stuck.count, stuck, mode);
      assert.deepEqual([bin.count('tmux'), bin.count('git')], [1, 0], `${mode}: tmux 1회, git 0회`);
      // 변경 없는 다음 조회도 같다.
      bin.reset();
      assert.equal((await loadToday(url)).attention.stuck.count, stuck, mode);
      assert.deepEqual([bin.count('tmux'), bin.count('git')], [1, 0], `${mode} 두 번째`);
    }
    // project 0개는 하위 프로세스가 없다.
    bin.reset();
    await loadToday(urlOf());
    assert.deepEqual([bin.count('tmux'), bin.count('git')], [0, 0]);
  } finally {
    process.env.PATH = saved.PATH;
    for (const [name, value] of [['FAKE_BIN_LOG', saved.log], ['FAKE_TMUX_MODE', saved.mode]]) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});

test('today f0455ac9-3 검수 재현 그대로(상한 2, 기록 경로 하나): 보낸 경로가 기록 경로의 풀이를 밀어내지 않는다', () => {
  const home = makeHome(), base = tmp('evict-one');
  const [a, b, c] = ['a', 'b', 'c'].map(name => {
    const dir = path.join(base, name);
    fs.mkdirSync(dir);
    return dir;
  });
  const alias = path.join(base, 'alias');
  fs.symlinkSync(a, alias);
  const works = [fakeWork('moved', {repoPath: alias})];
  let time = NOW;
  const scope = createProjectScope({maxEntries: 2, now: () => time});
  const read = fixed(home, {works, scope, now: () => time});
  const stateOf = body => [body.scope.projects[0].status, body.open.count];
  const state = project => stateOf(read(urlOf(project)));
  assert.deepEqual([state(a), state(b)], [['matched', 1], ['empty', 0]]);
  // 링크를 b로 돌리고 c를 조회한다. 보낸 경로 a가 기억에서 밀려나지만 기록 경로 alias의 풀이는 그대로다.
  fs.renameSync(alias, path.join(base, 'alias-old'));
  fs.symlinkSync(b, alias);
  const checksBefore = scope.info().checks;
  assert.deepEqual(state(c), ['empty', 0]);
  assert.equal(scope.info().checks - checksBefore, 1, 'c만 새로 풀었다. alias는 다시 풀지 않았다');
  assert.equal(scope.epoch(), 0);
  // 기억하는 동안(10분)은 모든 집계가 같은 풀이(alias → a)를 쓴다. 한 집계만 새 풀이를 보는 일은 없다.
  assert.deepEqual([state(a), state(b)], [['matched', 1], ['empty', 0]]);
  // 10분 뒤 다시 확인하면 세대가 올라 모든 집계가 새 풀이를 쓰고, 새로 만든 판독기와 같다.
  time += 10 * 60_000;
  assert.deepEqual([state(a), state(b)], [['empty', 0], ['matched', 1]]);
  assert.equal(scope.epoch(), 1);
  const fresh = project => stateOf(fixed(home, {works, now: () => time})(urlOf(project)));
  assert.deepEqual([state(a), state(b), state(c)], [fresh(a), fresh(b), fresh(c)]);
});

// ── 9라운드 판정표 ──
test('today 30dda702-2 merge 표시는 사용자에게 보이는 결정 글 전체를 본다(선택지·추천에만 PR 주소가 있어도 참)', async () => {
  const home = makeHome(), repo = tmp('repo');
  const work = addWork(home, repo, 'work-merge');
  const store = new DecisionStore(home, {notify: () => ({delivered: true})});
  const address = 'https://github.com/example/project/pull/9', plain = '이유\n- 확인 경로 없음: 시험';
  // 질문에는 주소를 넣지 않는다. 저장소가 같은 질문의 다른 요청을 받지 않으므로 사례 이름만 붙인다.
  const ask = (name, fields) => store.request(null, {chat: true, work, question: `어떻게 할까요? (${name})`,
    options: ['머지', '보류'], recommendation: '보류', reason: plain, ...fields}, 'demo-슈퍼감독').id;
  const cases = [
    ['추천하지 않은 선택지에만', {options: [`머지 ${address}`, '보류'], recommendation: '보류'}, true, false],
    ['추천한 선택지에만', {options: [`머지 ${address}`, '보류'], recommendation: `머지 ${address}`}, true, false],
    ['이유에(대조군)', {reason: `머지 ${address}\n- 확인 경로 없음: 시험`}, true, true],
    ['선택지가 주소로 시작', {options: [address, '보류']}, true, false],
    ['번호 뒤 영문자(주소 아님)', {options: [`머지 ${address}abc`, '보류']}, false, false],
    ['어디에도 없음(대조군)', {}, false, false],
  ];
  const ids = cases.map(([name, fields]) => ask(name, fields));
  const server = await serve(home, withSessions(home));
  try {
    const {mine} = JSON.parse((await server.call(pathOf(repo))).text);
    const byId = new Map(mine.decisions.items.map(item => [item.id, item]));
    assert.deepEqual(cases.map(([name], i) => [name, byId.get(ids[i]).merge]),
      cases.map(([name, , merge]) => [name, merge]));
    // 칸반의 머지 요청 판정(질문·이유만 본다)은 그대로다.
    const stored = new Map(store.list({dashboard: true}).map(decision => [decision.id, decision]));
    assert.deepEqual(cases.map(([name], i) => [name, isMergeRequest(stored.get(ids[i]))]),
      cases.map(([name, , , kanban]) => [name, kanban]));
  } finally { server.close(); }
});

// 잠재우기 PR-2 (마): mine.sleepingQuestions — 잠든 역할 앞으로 답을 기다리는 질문.
// 번호([P…])는 설계 문서 "PR-2 기대값 표"의 줄이다. 계약: docs/today-panel-api.md.
const T0 = Date.parse('2026-12-02T00:00:00.000Z');
const minute = n => new Date(T0 + n * 60_000).toISOString();
function nap(home, role, cwd, {repoRoot = cwd, at = 0} = {}) {
  const session = `kadan-${role}`;
  appendLedger({kind: 'start', floor: 'tmux', role, session, panePid: 1, cmd: 'claude --model m', cwd, by: '사람',
    t: minute(at)}, home);
  appendLedger({kind: 'stop', role, session, by: '사람', sleep: true, conversation: 'c',
    ...(repoRoot ? {repoRoot} : {}), t: minute(at + 1)}, home);
}
const question = (home, mailId, to, at, more = {}) => appendLedger(
  {kind: 'send', mailId, role: to, by: SUP, expectReply: true, t: minute(at), ...more}, home);
const mineOf = (read, ...projects) => read(urlOf(...projects)).mine;

test('today [P1][P4] sleepingQuestions: 잠든 역할이 없거나 질문이 없으면 0, 있으면 통 수 합과 역할별 칸(오래 기다린 순)', () => {
  const home = makeHome(), repo = tmp('repo'), other = tmp('other'), plain = tmp('plain');
  seed(home, repo, 1);
  const {read} = counting(home);
  assert.deepEqual(mineOf(read, repo).sleepingQuestions, {count: 0, items: []}, 'P1: 잠든 역할 없음');
  nap(home, 'demo-잠든A', repo);
  assert.deepEqual(mineOf(read, repo).sleepingQuestions, {count: 0, items: []}, 'P1: 잠들었지만 질문 없음');
  nap(home, 'demo-잠든B', repo);
  nap(home, 'other-잠든', other);
  // repoRoot가 없는 잠재움 줄(git 저장소 밖): 그 세대를 띄운 작업 폴더가 기준이다.
  nap(home, 'plain-잠든', plain, {repoRoot: null});
  question(home, 'q-a1', 'demo-잠든A', 30);
  question(home, 'q-a2', 'demo-잠든A', 10);
  question(home, 'q-b1', 'demo-잠든B', 5);
  question(home, 'q-o1', 'other-잠든', 1);
  question(home, 'q-p1', 'plain-잠든', 2);
  // 답 대기 질문만 센다: 일반 우편·살아 있는 역할 앞 질문은 세지 않는다.
  question(home, 'm-a3', 'demo-잠든A', 3, {expectReply: false});
  question(home, 'q-live', WORKER, 4);
  const body = mineOf(read, repo);
  assert.deepEqual(body.sleepingQuestions, {count: 3, items: [
    {role: 'demo-잠든B', count: 1, oldestAt: minute(5)}, {role: 'demo-잠든A', count: 2, oldestAt: minute(10)}]});
  assert.deepEqual(body.sleepingQuestions.items.map(item => Object.keys(item)),
    Array(2).fill(['role', 'count', 'oldestAt']));
  assert.deepEqual(Object.keys(body), ['decisions', 'turnWaits', 'merges', 'sleepingQuestions'], '칸 추가만');
  // 범위: 다른 저장소의 잠든 역할은 그 프로젝트를 보낼 때만, repoRoot 없는 역할은 작업 폴더로 맞춘다.
  assert.deepEqual(mineOf(read, other).sleepingQuestions,
    {count: 1, items: [{role: 'other-잠든', count: 1, oldestAt: minute(1)}]});
  assert.deepEqual(mineOf(read, plain).sleepingQuestions,
    {count: 1, items: [{role: 'plain-잠든', count: 1, oldestAt: minute(2)}]});
  assert.equal(mineOf(read, repo, other, plain).sleepingQuestions.count, 5);
  assert.deepEqual(mineOf(read, repo, other, plain).sleepingQuestions.items.map(item => item.role),
    ['other-잠든', 'plain-잠든', 'demo-잠든B', 'demo-잠든A'], 'oldestAt 오름차순');
});

test('today [P5] sleepingQuestions: 잠든 역할이 20개를 넘으면 count는 전체 합이고 items는 앞 20개, 같은 시각은 역할 이름 순', () => {
  const home = makeHome(), repo = tmp('repo');
  seed(home, repo, 1);
  const names = Array.from({length: 22}, (_, i) => `demo-잠${String(21 - i).padStart(2, '0')}`);
  for (const [index, role] of names.entries()) {
    nap(home, role, repo);
    question(home, `q-${index}`, role, 5);
    question(home, `r-${index}`, role, 5);
  }
  const {sleepingQuestions} = mineOf(counting(home).read, repo);
  assert.equal(sleepingQuestions.count, 44, '통 수의 합이다(역할 수가 아니다)');
  assert.equal(sleepingQuestions.items.length, TODAY_LIMITS.sleepingQuestions);
  assert.deepEqual(sleepingQuestions.items.map(item => item.role), [...names].sort().slice(0, 20));
});

test('today [P6][P7] sleepingQuestions: 깨우거나 종료로 바꾸거나 답하면 다음 조회부터 빠지고, 알림 기록 줄은 값을 바꾸지 않는다', () => {
  const home = makeHome(), repo = tmp('repo');
  seed(home, repo, 1);
  nap(home, 'demo-잠든A', repo);
  nap(home, 'demo-잠든B', repo);
  nap(home, 'demo-잠든C', repo);
  question(home, 'q-a', 'demo-잠든A', 5);
  question(home, 'q-b', 'demo-잠든B', 6);
  question(home, 'q-c', 'demo-잠든C', 7);
  const {read, measure} = counting(home), url = urlOf(repo);
  const roles = () => read(url).mine.sleepingQuestions.items.map(item => item.role);
  assert.deepEqual(roles(), ['demo-잠든A', 'demo-잠든B', 'demo-잠든C']);
  // P7: 맥 알림을 했든 못 했든(알림 기록 줄) 값은 같다. 알림 성공 여부를 보지 않는다.
  const before = JSON.stringify(read(url).mine);
  appendLedger({kind: 'sleeping-question-notice', by: 'watch', role: 'demo-잠든A', session: 'kadan-demo-잠든A', count: 1,
    mailIds: ['q-a'], newMailIds: ['q-a'], delivered: false, error: '시스템 알림 시간 초과', t: minute(8)}, home);
  assert.equal(JSON.stringify(read(url).mine), before);
  // 잠든 역할과 질문이 있어도, 감시 주기 줄만 붙은 조회는 범위 집계를 다시 계산하지 않는다(값이 바뀔 때만 버전이 오른다).
  appendLedger({kind: 'watch-cycle', by: 'watch', t: minute(9)}, home);
  const after = measure(url);
  assert.equal(JSON.stringify(after.value.mine), before);
  assert.deepEqual([after.delta.stats.aggregates, after.delta.stats.centers], [0, 0]);
  // P6: 깨움(start) · 종료 전환(sleep 없는 stop) · 답이 달림.
  appendLedger({kind: 'start', floor: 'tmux', role: 'demo-잠든A', session: 'kadan-demo-잠든A', panePid: 2,
    cmd: 'claude --model m --resume c', cwd: repo, by: '사람', t: minute(10)}, home);
  assert.deepEqual(roles(), ['demo-잠든B', 'demo-잠든C']);
  appendLedger({kind: 'stop', role: 'demo-잠든B', session: 'kadan-demo-잠든B', by: '사람', sessionGone: true,
    sleepEnded: true, t: minute(11)}, home);
  assert.deepEqual(roles(), ['demo-잠든C']);
  appendLedger({kind: 'send', mailId: 'a-c', role: SUP, by: 'demo-잠든C', replyTo: 'q-c', replyFinal: true,
    t: minute(12)}, home);
  assert.deepEqual(read(url).mine.sleepingQuestions, {count: 0, items: []});
});

test('today [P8] sleepingQuestions: 이 칸의 값이 바뀌면 ETag가 바뀌고, 그대로면 304다', async () => {
  const home = makeHome(), repo = tmp('repo');
  seed(home, repo, 1);
  nap(home, 'demo-잠든A', repo);
  const server = await serve(home, withSessions(home));
  try {
    const first = await server.call(pathOf(repo));
    assert.deepEqual(JSON.parse(first.text).mine.sleepingQuestions, {count: 0, items: []});
    question(home, 'q-a', 'demo-잠든A', 5);
    const second = await server.call(pathOf(repo), {headers: {'if-none-match': first.headers.etag}});
    assert.equal(second.status, 200);
    assert.notEqual(second.headers.etag, first.headers.etag);
    assert.deepEqual(JSON.parse(second.text).mine.sleepingQuestions,
      {count: 1, items: [{role: 'demo-잠든A', count: 1, oldestAt: minute(5)}]});
    const third = await server.call(pathOf(repo), {headers: {'if-none-match': second.headers.etag}});
    assert.equal(third.status, 304);
  } finally { server.close(); }
});

test('today [감독 수정-4] 같은 우편 ID가 두 번 있는 원장: 이 칸만 모름(null)이고 200, 기존 칸은 그대로다', async () => {
  const home = makeHome(), repo = tmp('repo');
  seed(home, repo, 2);
  nap(home, 'demo-잠든A', repo);
  question(home, 'q-a', 'demo-잠든A', 5);
  const twice = {kind: 'send', mailId: 'q-a', role: 'demo-잠든A', by: SUP, expectReply: true, t: minute(6)};
  const strip = ({sleepingQuestions, ...rest}) => rest;
  const clean = counting(home).read(urlOf(repo));
  const dirty = counting(home, {readEntries: () => [...readLedgerIncremental(home), twice]}).read(urlOf(repo));
  assert.deepEqual(clean.mine.sleepingQuestions,
    {count: 1, items: [{role: 'demo-잠든A', count: 1, oldestAt: minute(5)}]});
  assert.deepEqual(dirty.mine.sleepingQuestions, {count: null, items: []}, 'null은 모름이다(0이 아니다)');
  assert.deepEqual(strip(dirty.mine), strip(clean.mine), '기존 mine 칸은 같은 값이다');
  for (const key of ['scope', 'attention', 'open', 'paused', 'done']) assert.deepEqual(dirty[key], clean[key], key);
  // 실제 서버 응답도 503이 아니라 200이다.
  const server = await serve(home, withSessions(home, {readEntries: () => [...readLedgerIncremental(home), twice]}));
  try {
    const response = await server.call(pathOf(repo));
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.text).mine.sleepingQuestions, {count: null, items: []});
  } finally { server.close(); }
  // 잠든 역할이 없으면 우편 상태를 보지 않으므로 같은 원장이어도 0이다.
  const awake = makeHome();
  seed(awake, repo, 1);
  const noNap = counting(awake, {readEntries: () => [...readLedgerIncremental(awake), twice, twice]}).read(urlOf(repo));
  assert.deepEqual(noNap.mine.sleepingQuestions, {count: 0, items: []});
});

// ── 잠재우기 PR-2 2라운드(검수 exec-12ae6ec4) ─────────────────────────────────────────────────
test('today [12ae6ec4-2] 업무 라운드 창구(today-work)는 우편 상태를 만들지 않는다 — 원장이 10배여도 추가 순회 0', () => {
  const repo = tmp('repo'), at = minute(0);
  const work = {key: 'probe/work', title: 'probe', status: 'open', owner: 'higher', repoPath: repo, executions: [],
    revision: 1, at};
  const probe = history => {
    const entries = Array.from({length: history}, () => ({kind: 'watch-cycle', t: at}));
    entries.push({kind: 'start', floor: 'tmux', role: 'nap', session: 'kadan-nap', panePid: 1, cmd: 'claude --model m',
      cwd: repo, t: at}, {kind: 'stop', role: 'nap', session: 'kadan-nap', sleep: true, repoRoot: repo, t: at},
    {kind: 'send', mailId: 'q', role: 'nap', by: SUP, expectReply: true, t: at});
    // 우편 상태를 만드는 함수(mailboxLetters)가 이 원장 배열을 훑은 줄 수를 센다.
    let mailboxRows = 0;
    entries.some = function (predicate) {
      const mailbox = new Error().stack.includes('mailboxLetters');
      return Array.prototype.some.call(this, (entry, index, array) => {
        if (mailbox) mailboxRows++;
        return predicate(entry, index, array);
      });
    };
    const read = createDashboardTodayReader(tmp('nostore'), {readEntries: () => entries, readWorks: () => [work],
      readCards: () => [], readDecisions: () => [], readHistory: () => [], listSessions: () => [], now: () => T0});
    const body = read.work(new URL('http://localhost/api/dashboard/today-work?work=probe/work'));
    const afterWork = mailboxRows;
    const list = read(urlOf(repo));
    return {afterWork, afterList: mailboxRows, key: body.work.key, count: list.mine.sleepingQuestions.count};
  };
  const small = probe(10), large = probe(100);
  assert.deepEqual([small.afterWork, large.afterWork], [0, 0], '새 칸이 없는 창구는 우편 상태를 만들지 않는다');
  assert.deepEqual([small.key, large.key], ['probe/work', 'probe/work']);
  // 대조: 새 칸을 돌려주는 목록 창구만 계산한다(같은 판독기, 같은 원장).
  assert.deepEqual([small.count, large.count], [1, 1]);
  assert.ok(small.afterList > 0 && large.afterList > small.afterList);
});

test('today [12ae6ec4-3][12ae6ec4-4] sleepingQuestions: 답을 요청한 발령은 세지 않고, 범위 경로를 모르는 역할도 세지 않는다', () => {
  const home = makeHome(), repo = tmp('repo');
  seed(home, repo, 1);
  // (3) 잠든 역할 앞의 발령(taskId)은 답을 요청했어도 질문이 아니다. 일반 질문만 센다.
  nap(home, 'demo-잠든A', repo);
  question(home, 'd-a', 'demo-잠든A', 5, {taskId: 'demo/exec-000', dispatchId: 'd-a'});
  const {read} = counting(home);
  assert.deepEqual(mineOf(read, repo).sleepingQuestions, {count: 0, items: []});
  question(home, 'q-a', 'demo-잠든A', 6);
  assert.deepEqual(mineOf(read, repo).sleepingQuestions,
    {count: 1, items: [{role: 'demo-잠든A', count: 1, oldestAt: minute(6)}]});
  // (4) 과거 세대는 이 저장소에서 떴지만, 지금 세대의 작업 폴더를 모르고 저장소 뿌리도 없으면 어느 프로젝트에도 세지 않는다.
  const session = 'kadan-demo-잠든B';
  appendLedger({kind: 'start', floor: 'tmux', role: 'demo-잠든B', session, panePid: 1, cmd: 'claude --model m',
    cwd: repo, by: '사람', t: minute(1)}, home);
  appendLedger({kind: 'stop', role: 'demo-잠든B', session, by: '사람', t: minute(2)}, home);
  appendLedger({kind: 'start', floor: 'tmux', role: 'demo-잠든B', session, panePid: 2, cmd: 'claude --model m',
    by: '사람', t: minute(3)}, home);
  appendLedger({kind: 'stop', role: 'demo-잠든B', session, by: '사람', sleep: true, conversation: 'c', t: minute(4)}, home);
  question(home, 'q-b', 'demo-잠든B', 7);
  assert.deepEqual(mineOf(read, repo).sleepingQuestions.items.map(item => item.role), ['demo-잠든A']);
});

test('today 24시간 경계: 사건이 없어도 마지막 신호가 24시간이 되면 막힘이 오래됨으로 바뀌고, 집계는 경계마다 한 번만 다시 한다', () => {
  const home = makeHome(), repo = tmp('repo');
  // 경계는 내일 KST 정오다: 가짜 시계가 실제 시계보다 늘 앞이고(시계 역행 구간이 아님) 자정과 겹치지 않는다.
  const boundary = kstDayStart(Date.now()) + STALE_MS + 12 * 3_600_000, second = boundary + 60_000;
  const sent = ms => new Date(ms - STALE_MS).toISOString();
  // 업무와 담당을 나눈다: 같은 담당·같은 업무의 뒤 라운드가 있으면 24시간과 무관하게 오래됨이 된다.
  addExecution(home, repo, addWork(home, repo, 'work-a'), 'exec-a', 'implementation', 1, {sentAt: sent(boundary)});
  addExecution(home, repo, addWork(home, repo, 'work-b'), 'exec-b', 'implementation', 1,
    {role: REVIEWER, sentAt: sent(second)});
  let time = boundary - 2000;
  const {measure} = counting(home, {now: () => time}), url = urlOf(repo);
  assert.equal(kstDayStart(time), kstDayStart(second), '모두 같은 KST 날짜라 자정으로는 다시 계산하지 않는다');
  const look = at => {
    time = at;
    const {value, delta} = measure(url);
    assert.deepEqual(bodyOf(value), bodyOf(counting(home, {now: () => time}).read(url)), '새로 만든 판독기와 같은 값');
    const buckets = Object.fromEntries(value.attention.stuck.items.map(item => [item.executionKey.slice(-1), item.bucket]));
    return [buckets.a, buckets.b, delta.stats.aggregates];
  };
  assert.deepEqual(look(boundary - 2000), ['stuck', 'stuck', 1], '첫 조회');
  assert.deepEqual(look(boundary - 1), ['stuck', 'stuck', 0], '경계 1ms 전은 기억을 쓴다');
  assert.deepEqual(look(boundary), ['stale', 'stuck', 1], '정확히 24시간에 바뀐다');
  assert.deepEqual(look(second - 1), ['stale', 'stuck', 0], '다음 경계 전에는 다시 집계하지 않는다');
  assert.deepEqual(look(second), ['stale', 'stale', 1], '다음 실행의 경계도 지킨다');
  assert.deepEqual(look(second + 3_600_000), ['stale', 'stale', 0], '남은 경계가 없으면 다시 집계하지 않는다');
});
