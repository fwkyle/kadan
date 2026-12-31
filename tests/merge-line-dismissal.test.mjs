import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {dismissedReviewHome} from './helpers/dismissed-review.mjs';
import {appendStream} from '../src/storage.mjs';
import {readLedger} from '../src/ledger.mjs';
import {buildCardCenter} from '../src/card-center.mjs';
import {mergeCheck} from '../src/merge-check.mjs';
import {appendDismissal, dismissalStream} from '../src/review-dismissal.mjs';
import {mergeContext, mergeLineInfo} from '../src/dashboard/autopilot-view.mjs';
import {createMergeInfoBuilder} from '../src/today-details.mjs';
import {createDashboardTodayReader, kstDayStart} from '../src/dashboard-today.mjs';
import {createDashboardReaders, createWallSnapshotLoader} from '../src/commands/tree-wall.mjs';
import {createWallServer} from '../src/wall.mjs';

// Why: 관문(merge-check)은 기각 기록까지 보고 `같음(기각 있음)`으로 여는데 대시보드·오늘 패널의 머지 요청 줄은 기각을 읽지 않아
// changes로 보였다(TODO:KDN-TODO-054). 두 화면이 같은 판정을 내고, 못 읽으면 통과로 보이지 않아야 한다.
const DISMISSED = '같음(기각 있음)', CHANGES = '같은 커밋 검수 changes';
const STATUS_KEYS = ['prs', 'head', 'ci', 'ciAt', 'work', 'reviewSha', 'review', 'match'];
const TODAY_KEYS = ['prs', 'head', 'ci', 'ciAt', 'reviewSha', 'review', 'match', 'matchLabel'];
const ALL = new URL('http://localhost/api/dashboard/today?scope=all');

function scene({dismiss = true} = {}) {
  const f = dismissedReviewHome(), work = f.addWork('w'), target = f.disputed(work);
  if (dismiss) f.dismiss(work, target);
  const decision = f.askMerge(work);
  const snapshot = (over = {}) => {
    const entries = readLedger(f.home);
    const center = buildCardCenter({cards: f.cards.list(), entries, tree: [], runtimeKnown: false});
    return {center, entries, ledgerLines: entries.length, decisions: [], home: f.home,
      registeredWorks: f.works.list(), ...over};
  };
  const check = () => mergeCheck(work, {head: f.head}, {home: f.home}).result;
  // 업무 찾기(mergeContext)는 온전한 자료로 하고, 판정 재료만 over로 바꾼다.
  const line = (over = {}) => {
    const full = snapshot(), {byKey, byCard} = mergeContext(full), changed = {...full, ...over};
    return mergeLineInfo(changed, decision, Object.defineProperties({}, {
      ...Object.getOwnPropertyDescriptors(mergeContext(changed)), byKey: {value: byKey}, byCard: {value: byCard}}));
  };
  const today = (options = {}) => {
    const {center, entries} = snapshot();
    const build = createMergeInfoBuilder(center, new Map([[work, f.works.get(work)]]),
      {home: f.home, generationRows: () => entries, ...options});
    return build(decision, work);
  };
  return {...f, work, target, decision, snapshot, check, line, today};
}
const matches = f => [f.check(), f.line().match, f.today().match, f.today().matchLabel];

test('재현: 유효한 기각이 있으면 두 화면 모두 merge-check와 같은 판정이고, 칸 이름은 그대로다', () => {
  const f = scene();
  assert.deepEqual(matches(f), [DISMISSED, DISMISSED, 'same', null]);
  assert.deepEqual(Object.keys(f.line()), STATUS_KEYS);
  assert.deepEqual(Object.keys(f.today()), TODAY_KEYS);
  assert.deepEqual([f.line().review, f.line().reviewSha], ['pass', f.head]);
});

test('재현: 실제 서버의 현황·오늘 응답(상태표 사실 경로)도 기각을 반영하고, 기각 직후 오늘 응답이 304나 옛 changes가 아니다', async t => {
  const f = scene({dismiss: false}), before = process.env.KADAN_HOME;
  process.env.KADAN_HOME = f.home;
  const {loadToday} = createDashboardReaders(f.home, {listSessions: () => []});
  const server = createWallServer(createWallSnapshotLoader(null, {summaryBodies: true}),
    {home: f.home, cacheSec: 0, loadToday});
  t.after(() => { server.close();process.env.KADAN_HOME = before; });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const {port} = server.address();
  assert.notEqual(port, 8790);
  const get = (route, headers = {}) => fetch(`http://127.0.0.1:${port}/api/dashboard/${route}`, {headers});
  const status = async () => (await (await get('status')).json()).front.decisions[0].mergeInfo;
  const first = await get('today?scope=all'), etag = first.headers.get('etag');
  const item = body => body.mine.decisions.items[0].mergeInfo;
  assert.equal(item(await first.json()).match, 'changes');
  assert.equal((await status()).match, CHANGES);
  assert.equal((await get('today?scope=all', {'if-none-match': etag})).status, 304);

  f.dismiss(f.work, f.target);
  const next = await get('today?scope=all', {'if-none-match': etag});
  assert.equal(next.status, 200);
  const info = item(await next.json());
  assert.deepEqual([info.match, info.matchLabel, Object.keys(info)], ['same', null, TODAY_KEYS]);
  const line = await status();
  assert.deepEqual([line.match, Object.keys(line)], [DISMISSED, STATUS_KEYS]);
});

test('유지: 기각하지 않았거나 기록이 무효면 두 화면 모두 changes다', () => {
  const none = scene({dismiss: false});
  assert.deepEqual(matches(none), [CHANGES, CHANGES, 'changes', null]);
  // 다른 커밋을 가리키는 기록, 판정표가 없는 기록
  const row = {kind: 'review-dismiss', work: none.work, execution: none.target, role: 'rv-b', by: '감독', note: '',
    id: 'raw00001',
    findings: [{id: '1', at: 'src/x.mjs:3'}], at: new Date().toISOString()};
  appendDismissal(none.home, {...row, sha: 'f'.repeat(40), table: {path: '/tmp/t.md', sha256: 'a'.repeat(64)}});
  appendDismissal(none.home, {...row, sha: none.head});
  assert.deepEqual(matches(none), [CHANGES, CHANGES, 'changes', null]);
  // 기각한 뒤 같은 검수자가 새 changes를 내면 옛 기록은 쓰이지 않는다.
  const again = scene();
  again.run(again.work, 'review', 'rv-b', 'changes', again.head);
  assert.deepEqual(matches(again), [CHANGES, CHANGES, 'changes', null]);
  // 등록 뒤 결과 파일이 바뀌면 지적을 읽지 못한다.
  const edited = scene();
  fs.appendFileSync(edited.cards.get(edited.target).resultPath, '\n바뀐 파일');
  assert.deepEqual(matches(edited), [CHANGES, CHANGES, 'changes', null]);
});

test('실패 닫힘: 홈·원장·세대·기각 기록을 읽지 못하면 던지지 않고 changes다', () => {
  const f = scene();
  for (const [name, over] of Object.entries({
    '홈 없음': {home: undefined},
    '원장 모름': {ledgerLines: null},
    '원장 사건 없음': {entries: undefined},
    '세대 자료 비어 있음': {entries: []},
  })) assert.equal(f.line(over).match, CHANGES, name);
  const broken = f.snapshot();
  Object.defineProperty(broken, 'entries', {get() { throw new Error('원장 읽기 실패'); }});
  assert.equal(mergeLineInfo(broken, f.decision).match, CHANGES, '원장 읽기 예외');
  for (const [name, options] of Object.entries({
    '홈 없음': {home: undefined},
    '세대 읽기 없음': {generationRows: undefined},
    '세대 읽기 실패': {generationRows: () => { throw new Error('원장 읽기 실패'); }},
    '세대 자료 비어 있음': {generationRows: () => []},
  })) assert.deepEqual([f.today(options).match, f.today(options).matchLabel], ['changes', null], name);
  // 기각 기록 줄이 손상돼 읽을 수 없다(merge-check는 던진다).
  appendStream(f.home, dismissalStream(f.work), {kind: 'review-dismiss', execution: f.target, sha: f.head, findings: 5,
    table: {path: '/tmp/t.md', sha256: 'a'.repeat(64)}});
  assert.throws(() => f.check());
  assert.deepEqual([f.line().match, f.today().match], [CHANGES, 'changes']);
});

test('비용: 머지 요청이 없거나 changes가 아니면 홈·세대를 읽지 않고, changes가 여럿이어도 세대는 한 번만 거른다', () => {
  const f = scene(), clean = f.addWork('clean');
  f.run(clean, 'review', 'rv-a', 'pass', f.head);
  const passing = f.askMerge(clean, 8);
  const reads = {home: 0, entries: 0};
  const base = f.snapshot({registeredWorks: f.works.list()}), {home, entries} = base;
  const counted = Object.defineProperties({...base}, {
    home: {get() { reads.home++;return home; }}, entries: {get() { reads.entries++;return entries; }},
  });
  const ctx = mergeContext(counted);
  assert.equal(reads.entries, 0, '머지 요청 0건');
  reads.home = 0; // 등록 업무를 찾는 데 쓴 홈 읽기는 기각과 무관하다(전부터 있던 읽기)
  assert.equal(mergeLineInfo(counted, passing, ctx).match, '같음');
  assert.equal(mergeLineInfo(counted, {...f.decision, question: '머지할까요?'}, ctx).match, null, 'head 모름');
  assert.deepEqual(reads, {home: 0, entries: 0}, 'changes가 아닌 머지 요청');
  for (let i = 0; i < 2; i++) assert.equal(mergeLineInfo(counted, f.decision, ctx).match, DISMISSED);
  const once = reads.entries;
  mergeLineInfo(counted, f.decision, ctx);
  assert.equal(reads.entries, once, '세대 자료는 응답 하나에서 한 번만 읽는다');

  let calls = 0;
  const byKey = new Map(f.works.list().map(work => [work.key, work]));
  const build = createMergeInfoBuilder(base.center, byKey, {home, generationRows: () => { calls++;return entries; }});
  assert.equal(calls, 0);
  assert.equal(build(passing, clean).match, 'same');
  assert.equal(calls, 0);
  assert.equal(build(f.decision, f.work).match, 'same');
  assert.equal(calls, 1);
});

// 옮기는 시계의 출발점: 모레 KST 정오. 실제 시각이 언제든 (1) 적힌 기록보다 늘 뒤이고(시계 역행으로 읽히면 기억을 쓰지 않는다)
// (2) 11분을 옮겨도 같은 KST 날이며(자정을 넘으면 집계를 다시 한다, KDN-TODO-1172) (3) 막힘이 오래됨으로 바뀌는 24시간 경계도 이미 지났다.
const DAY_MS = 24 * 3_600_000;
const laterNoon = () => kstDayStart(Date.now()) + 2 * DAY_MS + DAY_MS / 2;

test('오늘 창구 기억: 기각 기록이 붙은 조회만 집계를 다시 하고, 전체 다시 읽기(10분) 사이에 붙은 기각도 놓치지 않는다', () => {
  const f = scene({dismiss: false});
  let time = laterNoon();
  const read = createDashboardTodayReader(f.home, {listSessions: () => [], now: () => time});
  const match = () => read(ALL).mine.decisions.items[0].mergeInfo.match;
  assert.equal(match(), 'changes');
  assert.equal(match(), 'changes');
  const {aggregates} = read.info();
  match();
  assert.equal(read.info().aggregates, aggregates, '바뀐 것이 없으면 기억한 집계를 쓴다');
  time += 10 * 60_000 + 1;
  match();
  assert.equal(read.info().aggregates, aggregates, '전체 다시 읽기여도 바뀐 것이 없으면 기억한 집계를 쓴다');
  f.dismiss(f.work, f.target);
  assert.equal(match(), 'same');
  assert.equal(read.info().aggregates, aggregates + 1);
  assert.equal(match(), 'same');
  assert.equal(read.info().aggregates, aggregates + 1);
  // 새 사건을 훑지 않는 전체 다시 읽기 갈래에서도 그 사이 붙은 기각을 본다.
  const g = scene({dismiss: false});
  let later = laterNoon();
  const readLater = createDashboardTodayReader(g.home, {listSessions: () => [], now: () => later});
  const matchLater = () => readLater(ALL).mine.decisions.items[0].mergeInfo.match;
  assert.equal(matchLater(), 'changes');
  g.dismiss(g.work, g.target);
  later += 10 * 60_000 + 1;
  assert.equal(matchLater(), 'same');
});

test('오늘 창구 기억: KST 날짜가 바뀐 첫 조회만 집계를 다시 하고 판정은 그대로다(KDN-TODO-1172)', () => {
  const f = scene(), midnight = kstDayStart(Date.now()) + 3 * DAY_MS;
  let time = midnight - 60_000;
  const read = createDashboardTodayReader(f.home, {listSessions: () => [], now: () => time});
  const look = at => {
    time = at;
    const {match} = read(ALL).mine.decisions.items[0].mergeInfo;
    return [match, read.info().aggregates];
  };
  const [, first] = look(midnight - 60_000);
  assert.deepEqual(look(midnight - 1), ['same', first], '자정 1ms 전은 기억을 쓴다');
  assert.deepEqual(look(midnight), ['same', first + 1], '자정에 다시 집계한다');
  assert.deepEqual(look(midnight + 60_000), ['same', first + 1], '새 날짜 안에서는 다시 기억을 쓴다');
});

test('재현: 기각으로 same이 된 뒤 결과 파일이 바뀌거나 읽히지 않으면 기억한 집계를 쓰지 않고 changes다(0e3e529c-2)', t => {
  const damage = {
    '결과 파일에 한 줄 추가': file => fs.appendFileSync(file, '\n바뀐 파일'),
    '결과 파일 읽기 실패': file => {
      fs.chmodSync(file, 0o000);
      t.after(() => fs.chmodSync(file, 0o600));
    },
  };
  for (const [name, spoil] of Object.entries(damage)) for (const wait of [0, 601_000]) {
    const f = scene();
    let time = laterNoon();
    const read = createDashboardTodayReader(f.home, {listSessions: () => [], now: () => time});
    const match = () => read(ALL).mine.decisions.items[0].mergeInfo.match;
    assert.equal(match(), 'same');
    const {aggregates} = read.info();
    assert.equal(match(), 'same');
    assert.equal(read.info().aggregates, aggregates, '파일이 그대로면 기억한 집계를 쓴다');
    spoil(f.cards.get(f.target).resultPath);
    time += wait;
    assert.deepEqual([match(), f.check()], ['changes', CHANGES], `${name}, ${wait}ms 뒤`);
    assert.equal(match(), 'changes');
    assert.equal(read.info().aggregates, aggregates + 1, '판정이 바뀐 조회만 다시 집계한다');
  }
});

test('재현: 결과 파일이 바뀐 뒤 실제 오늘 응답은 304가 아니라 200과 changes다(0e3e529c-2)', async t => {
  const f = scene(), before = process.env.KADAN_HOME;
  process.env.KADAN_HOME = f.home;
  const {loadToday} = createDashboardReaders(f.home, {listSessions: () => []});
  const server = createWallServer(createWallSnapshotLoader(null, {summaryBodies: true}),
    {home: f.home, cacheSec: 0, loadToday});
  t.after(() => { server.close();process.env.KADAN_HOME = before; });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const {port} = server.address();
  assert.notEqual(port, 8790);
  const get = (headers = {}) => fetch(`http://127.0.0.1:${port}/api/dashboard/today?scope=all`, {headers});
  const first = await get(), headers = {'if-none-match': first.headers.get('etag')};
  const matchOf = async response => (await response.json()).mine.decisions.items[0].mergeInfo.match;
  assert.equal(await matchOf(first), 'same');
  assert.equal((await get(headers)).status, 304);
  fs.appendFileSync(f.cards.get(f.target).resultPath, '\n바뀐 파일');
  const next = await get(headers);
  assert.deepEqual([next.status, await matchOf(next)], [200, 'changes']);
});

test('비용: 기각으로 통과한 머지 요청이 없으면 오늘 조회가 결과 파일을 열지 않고, 있으면 그 근거 파일만 다시 본다', t => {
  const stat = fs.lstatSync, opened = [];
  t.mock.method(fs, 'lstatSync', (file, ...rest) => { opened.push(String(file));return stat(file, ...rest); });
  const reads = f => {
    const read = createDashboardTodayReader(f.home, {listSessions: () => []});
    const results = new Set(f.cards.list().map(card => card.resultPath));
    const count = () => { opened.length = 0;read(ALL);return opened.filter(file => results.has(file)); };
    return [count(), count(), count()];
  };
  const clean = scene({dismiss: false});
  assert.deepEqual(reads(clean), [[], [], []], '기각하지 않은 changes');
  const passing = dismissedReviewHome(), work = passing.addWork('w');
  passing.run(work, 'review', 'rv-a', 'pass', passing.head);
  passing.askMerge(work);
  assert.deepEqual(reads(passing), [[], [], []], '검수가 통과한 머지 요청');
  const f = scene(), file = f.cards.get(f.target).resultPath;
  assert.deepEqual(reads(f), [[file], [file], [file]], '기각으로 통과한 머지 요청 1건');
});

test('재현: 기각한 changes 머지 요청이 여럿이어도 오늘 패널은 원장을 한 번만 거른다(7d1e73e9-1)', () => {
  const f = scene(), clean = f.addWork('clean');
  f.run(clean, 'review', 'rv-a', 'pass', f.head);
  const asks = [[f.decision, f.work]], passing = f.askMerge(clean, 8);
  for (const id of ['w2', 'w3']) {
    const work = f.addWork(id);
    f.dismiss(work, f.disputed(work));
    asks.push([f.askMerge(work, 9), work]);
  }
  const {center, entries} = f.snapshot(), byKey = new Map(f.works.list().map(work => [work.key, work]));
  let calls = 0;
  const generationRows = () => { calls++;return entries; };
  const build = createMergeInfoBuilder(center, byKey, {home: f.home, generationRows});
  assert.equal(build(passing, clean).match, 'same');
  assert.equal(calls, 0, '머지 요청이 없거나 changes가 아니면 0회');
  assert.deepEqual(asks.map(([decision, work]) => build(decision, work).match), ['same', 'same', 'same']);
  assert.equal(calls, 1);
});
