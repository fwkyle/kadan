import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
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
import {TEAM, AUD, EMAIL, HOST, makeKey, sign} from './helpers/access-jwt-fixture.mjs';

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
function addExecution(home, repo, workKey, id, phase, round, {role = WORKER, done = null, outcome = null} = {}) {
  const cards = new CardStore(home);
  const card = cards.create({repo: 'demo', id, repoPath: repo, title: `실행 ${id}`, body: '# 실행\n\n## 목표\n시험', by: '사람'});
  cards.update(card.key, {status: 'assigned', scope: '범위', board: 'board', role, rallyId: `rally-${id}`,
    rallyTitle: '묶음', rallyRound: String(round), rallyStep: phase}, {revision: card.revision, by: SUP, note: '배정'});
  if (workKey) patchWork(home, workKey, 'link', {execution: card.key, phase, round});
  appendLedger({kind: 'send', role, by: SUP, taskId: card.key, t: new Date().toISOString()}, home);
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
  const snapshot = () => ({...calls, applied: works.info().rows + cards.info().rows, ...read.info(),
    ledgerCounts: incrementalCounts()});
  // 한 번 조회하는 동안 늘어난 계측만 돌려준다.
  const measure = url => {
    const before = snapshot(), value = read(url), after = snapshot();
    const names = Object.keys(calls).concat(['applied', 'gate', 'events', 'full', 'centers', 'aggregates']);
    const delta = Object.fromEntries(names.map(name => [name, after[name] - before[name]]));
    delta.ledgerFull = after.ledgerCounts.full - before.ledgerCounts.full;
    return {value, delta};
  };
  return {read, measure};
}
const QUIET = {works: 0, cards: 0, ledger: 0, decisions: 0, sessions: 1, applied: 0, gate: 1, events: 0, full: 0,
  centers: 0, aggregates: 0, ledgerFull: 0};

for (const size of [3, 30]) {
  test(`today §6-1 §6-2 §6-3 읽기 계측(업무 ${size}건): 변경 없는 조회 0줄, 감시 주기 한 줄은 새 줄만, 원장은 증분`, () => {
    const home = makeHome(), repo = tmp('repo');
    seed(home, repo, size);
    const {measure} = counting(home), url = urlOf(repo);
    const first = measure(url);
    assert.equal(first.delta.full, 1);
    assert.equal(first.value.open.count, size);
    assert.equal(first.value.attention.stuck.count, size, '세션이 없는 발령은 모두 확인 필요');
    // §6-1: 변경 없는 조회는 사건 번호 한 줄과 세션 목록 한 번뿐이다. 업무·카드·원장·결정을 읽지 않는다.
    for (let i = 0; i < 3; i++) {
      const again = measure(url);
      assert.deepEqual(again.delta, QUIET, `변경 없는 조회 ${i + 1}`);
      assert.deepEqual(bodyOf(again.value), bodyOf(first.value));
    }
    // §6-2 + 후속(가): 감시 주기 사건 한 줄 뒤에는 새 사건 줄 하나만 읽는다. 업무·카드 판독기를 부르지 않고,
    // 카드 상태와 범위 집계를 다시 계산하지 않는다. §6-3: 원장은 새 줄만 이어 읽는다(전체 다시 읽기 0).
    appendLedger({kind: 'watch-cycle', by: 'watch', pid: 7, hierarchy: '/h.json', judge: true, intervalMs: 60000,
      sessions: 2, supervisorSessions: 1, ok: true, t: new Date().toISOString()}, home);
    const cycle = measure(url);
    assert.deepEqual(cycle.delta, {...QUIET, events: 1, ledger: 1});
    assert.deepEqual(bodyOf(cycle.value), bodyOf(first.value));
    assert.deepEqual(measure(url).delta, QUIET);
    // 업무 한 건이 바뀌면 업무 판독기만 부르고(바뀐 흐름의 새 사건 1줄 적용) 범위 집계만 다시 계산한다.
    patchWork(home, 'demo/work-000', 'update', {nextAction: '다음 행동'});
    const changed = measure(url);
    assert.deepEqual(changed.delta, {...QUIET, events: 1, works: 1, applied: 1, aggregates: 1});
    assert.equal(changed.value.open.items.find(item => item.key === 'demo/work-000').next, '다음 행동');
    // 결정 한 건: 결정만 다시 읽는다.
    new DecisionStore(home, {notify: () => ({delivered: true})}).request('demo/exec-000',
      {question: '적용할까요?', options: ['적용', '보류'], recommendation: '적용', reason: '이유\n- 확인 경로 없음: 시험'}, 'demo-슈퍼감독');
    const decided = measure(url);
    assert.deepEqual(decided.delta, {...QUIET, events: 1, decisions: 1, aggregates: 1});
    assert.equal(decided.value.mine.decisions.count, 1);
    assert.deepEqual(measure(url).delta, QUIET);
  });
}

test('today 후속(가) 범위 집계는 정규화한 프로젝트 집합으로 기억한다: 순서·중복이 달라도 다시 계산하지 않는다', () => {
  const home = makeHome(), repoA = tmp('a'), repoB = tmp('b');
  seed(home, repoA, 2);
  addWork(home, repoB, 'other');
  const {measure} = counting(home);
  assert.equal(measure(urlOf(repoA)).delta.aggregates, 1);
  assert.equal(measure(urlOf(repoA, repoA)).delta.aggregates, 0);
  assert.equal(measure(urlOf(`${repoA}/`)).delta.aggregates, 0, '끝의 /만 다른 경로는 같은 집합');
  const both = measure(urlOf(repoB, repoA));
  assert.equal(both.delta.aggregates, 1);
  assert.equal(both.value.open.count, 3);
  assert.equal(measure(urlOf(repoA, repoB)).delta.aggregates, 0);
  assert.equal(measure(urlOf(repoA)).delta.aggregates, 0, '앞서 본 집합은 그대로 남아 있다');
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
  const sessions = () => [{session: `kadan-${WORKER}`, pid: 4242, alive: true}], quiet = {...QUIET, sessions: 0};
  const cached = counting(home, {now: () => time, listSessions: sessions}), url = urlOf(repo);
  const fresh = () => counting(home, {now: () => time, listSessions: sessions}).read(url);
  const early = cached.measure(url);
  assert.deepEqual(bodyOf(early.value), bodyOf(fresh()));
  // 사건은 그대로이고(읽기 0줄) 시계만 4분 58초 지났다: 발령·보고 시각을 지났으므로 다시 계산해야 한다.
  time = real + 2000;
  const late = cached.measure(url);
  assert.deepEqual({...late.delta, centers: 0, aggregates: 0}, quiet);
  assert.equal(late.delta.centers, 1);
  assert.equal(late.delta.aggregates, 1);
  assert.deepEqual(bodyOf(late.value), bodyOf(fresh()), '새로 만든 판독기와 같은 값');
  assert.deepEqual([early.value.attention.stuck.count, late.value.attention.stuck.count], [2, 1],
    '보고 시각 전에는 두 실행 모두 확인 필요, 뒤에는 보고한 실행이 빠진다');
  // 경계를 다 지난 뒤에는 시계가 가도 다시 계산하지 않는다.
  time += 60_000;
  assert.deepEqual(cached.measure(url).delta, quiet);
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
    await new Promise(resolve => setTimeout(resolve, 5));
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
    assert.deepEqual(bodyOf(JSON.parse(none.text)), {scope: {projects: []},
      mine: {decisions: {count: 0, items: []}, turnWaits: {count: 0, items: []}, merges: {count: null}},
      attention: {alerts: {count: 0}, stuck: {count: 0}}, open: {count: 0, items: []}, paused: {count: 0},
      done: bodyOf(JSON.parse(none.text)).done});
    assert.deepEqual(Object.keys(JSON.parse(none.text).done.today), ['since', 'count', 'items']);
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
  const login = addWork(home, repo, 'work-login'), search = addWork(home, repo, 'work-search');
  const docs = addWork(home, repo, 'work-docs');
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
  const held = addWork(home, repo, 'work-held');
  patchWork(home, held, 'update', {status: 'hold'});
  addWork(home, repo, 'work-empty');
  appendLedger({kind: 'alert', id: 'alert-1', alertKind: '멈춤', by: 'watch', role: WORKER,
    t: new Date().toISOString()}, home);
  new DecisionStore(home, {notify: () => ({delivered: true})}).request('demo/exec-fix',
    {question: '로그인 문구 A/B?', options: ['A', 'B'], recommendation: 'A', reason: '이유\n- 확인 경로 없음: 시험'}, 'demo-슈퍼감독');
  const server = await serve(home, withSessions(home));
  try {
    const response = await server.call(pathOf(repo)), body = JSON.parse(response.text);
    assert.equal(response.status, 200);
    assert.deepEqual(Object.keys(body), ['collectedAt', 'scope', 'mine', 'attention', 'open', 'paused', 'done']);
    assert.match(body.collectedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    const byKey = Object.fromEntries(body.open.items.map(item => [item.key, item]));
    assert.deepEqual(body.open.items.map(item => item.key), ['demo/work-empty', 'demo/work-search', 'demo/work-login']);
    const item = byKey[login];
    assert.deepEqual(Object.keys(item),
      ['key', 'title', 'state', 'owner', 'openedAt', 'round', 'stage', 'next', 'note', 'roles']);
    assert.deepEqual([item.round, item.stage, item.state, item.owner, item.next],
      [4, {verdict: 'pending', label: '수정 진행 중'}, 'running', SUP, '수정 완료 통지 뒤 재검수 연결']);
    assert.deepEqual([item.note.text, item.note.by], ['수정 발령, 범위는 판정표 3건', SUP]);
    assert.match(item.note.at, /\.\d{3}Z$/);
    assert.deepEqual(item.roles, [{role: SUP, session: `kadan-${SUP}`}, {role: WORKER, session: `kadan-${WORKER}`},
      {role: REVIEWER, session: `kadan-${REVIEWER}`}]);
    // 검수 통과: 1라운드라 '왜'는 싣지 않는다.
    assert.deepEqual([byKey[search].round, byKey[search].stage, byKey[search].note],
      [1, {verdict: 'pass', label: '최종 검수 통과'}, null]);
    assert.deepEqual(byKey['demo/work-empty'], {key: 'demo/work-empty', title: '업무 work-empty', state: 'running',
      owner: SUP, openedAt: byKey['demo/work-empty'].openedAt, round: null, stage: null, next: '', note: null,
      roles: [{role: SUP, session: `kadan-${SUP}`}]});
    assert.deepEqual(body.mine.turnWaits.items.map(wait => Object.keys(wait)), [['workKey', 'title', 'since']]);
    assert.equal(body.mine.turnWaits.items[0].workKey, search);
    assert.deepEqual(body.mine.merges, {count: null});
    const [decision] = body.mine.decisions.items;
    assert.deepEqual(Object.keys(decision), ['id', 'title', 'workKey', 'requestedBy', 'at', 'merge']);
    assert.deepEqual(
      [decision.title, decision.workKey, decision.requestedBy, decision.merge, body.mine.decisions.count],
      ['로그인 문구 A/B?', login, 'demo-슈퍼감독', false, 1]);
    assert.deepEqual(body.attention, {alerts: {count: 1}, stuck: {count: 1}});
    assert.deepEqual(body.paused, {count: 1});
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
