import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {CardStore} from '../src/card-store.mjs';
import {DecisionStore, decisionSkipWarning} from '../src/decisions.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {appendStream} from '../src/storage.mjs';
import {verifyStorage} from '../src/storage-migration.mjs';
import {runWatch} from '../src/watch-runner.mjs';
import {explainAlertRoute} from '../src/watch.mjs';
import {createDashboardSummaryReader} from '../src/dashboard-summary-reader.mjs';
import {loadWallSnapshot} from '../src/commands/tree-wall.mjs';
import {createDashboardTodayReader} from '../src/dashboard-today.mjs';
import {dashboardFixture} from './helpers/dashboard-fixture.mjs';
import {dashboardDecisionsInfo} from '../src/dashboard-decisions.mjs';
import {operationsFlowDetail, operationsFlowIndex, operationsFlowSummaries} from '../src/operations-flow.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {BriefStore, briefInput, buildHumanBrief, readHumanBriefInputs} from '../src/human-brief.mjs';
import {buildExplainInput, decisionsByCard} from '../src/explain-input.mjs';
import {ExplainAI} from '../src/explain-ai.mjs';
import {EXPLAIN_BY} from '../src/actors.mjs';
import {buildCardCenter} from '../src/card-center.mjs';
import {renderCenterWall} from '../src/center-wall.mjs';

// KDN-TODO-016: 모르는 꼴의 결정 줄 하나가 목록 전체를 버리지 않는다. 대신 그 결정을 빼고, 뺀 사실을 드러낸다.
const STREAM = 'decisions/events.jsonl';
const BY = '시험-슈퍼감독';
const SECRET = '비밀본문-XYZ';
const input = {question: '나눌까요?', options: ['분리', '유지'], recommendation: '분리',
  reason: '이유\n- 확인 경로 없음: 시험'};

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-partial-')), cards = new CardStore(home);
  cards.create({repo: 'repo', id: 'card-a', repoPath: home, body: '# 시험'});
  const store = new DecisionStore(home, {notify: () => {}, userNotify: () => null, threadNote: () => {}});
  const ask = question => store.request('repo/card-a', {...input, question}, BY);
  return {home, cards, store, ask, append: row => appendStream(home, STREAM, row)};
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

async function simulate({first = 0, until, read, entries, ledgerFails = () => false, works = [],
  holds = () => false}) {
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
    sendAlert: (role, message) => {
      if (holds(minute)) {
        throw Object.assign(new Error('입력 중'), {code: 'KADAN_HUMAN_ACTIVE', delivery: 'not-sent'});
      }
      sent.push({minute, role, message});
    },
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

// S=일부 건너뜀(주기마다 건수가 1씩 는다), F=통째로 못 읽음, O=정상. 글자 하나가 한 주기다.
const play = (pattern, extra = {}) => simulate({until: pattern.length, ...extra, read: minute => {
  const step = pattern[minute - (extra.first ?? 0)] ?? 'O';
  if (step === 'F') throw new Error('통째로 실패');
  return {decisions: [], skipped: step === 'S' ? Array(minute + 1).fill(skip[0]) : []};
}});

test('감시기: 통째로 못 읽은 주기가 끼면 연속이 끊겨 새 경보를 열지 않고, 이미 연 경보는 그대로 둔다', async () => {
  for (const pattern of ['SSFSO', 'SFSFSO', 'SSFSSO']) {
    const run = await play(pattern);
    assert.deepEqual([run.rows, run.sent], [[], []], pattern);
  }
  assert.deepEqual((await play('SSFSSSO')).rows, [[5, '발송'], [6, '해소']], '끊긴 뒤 다시 3번 이어지면 연다');
  const open = await play('SSSFFSO');
  assert.deepEqual(open.rows, [[2, '발송'], [6, '해소']]);
  assert.equal(open.sent.length, 1);
  // 원장 장애로 못 연 채 3번을 채웠어도, 통째로 못 읽은 주기에 처음 열지 않는다.
  const late = await play('SSSFSO', {ledgerFails: minute => minute < 3});
  assert.deepEqual([late.rows, late.sent], [[], []]);
});

test('감시기: 미룬 건너뜀 경보는 통째로 못 읽은 주기에 보내지 않고, 다음 부분 읽기에서 최신 건수로 1번 보낸다', async () => {
  const run = await play('SSSFFSSO', {holds: minute => minute === 2});
  assert.deepEqual(run.sent.map(s => s.minute), [5]);
  assert.match(run.sent[0].message, /6줄을 읽지 못해 건너뜀: 모르는 요청자 꼴/);
  const gone = await play('SSSFO', {holds: minute => minute === 2});
  assert.deepEqual(gone.sent, [], '보내기 전에 풀리면 보내지 않는다');
  // 미룬 채 재시작해도 같다: 건수·사유를 모르는 글이 나가지 않는다.
  const before = await play('SSS', {holds: minute => minute === 2});
  assert.deepEqual(before.sent, []);
  const after = await play('FFSO', {first: 3, until: 7, entries: before.entries});
  assert.deepEqual(after.sent.map(s => s.minute), [5]);
  assert.match(after.sent[0].message, /6줄을 읽지 못해 건너뜀: 모르는 요청자 꼴/);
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

test('현황·칸반·상세: 건너뛴 사실을 decisionWarning으로 싣고, 없으면 칸이 없다(KDN-TODO-725)', async () => {
  const f = dashboardFixture({count: 3}), root = 'qa-슈퍼감독';
  const file = path.join(f.home, 'hierarchy.json');
  fs.writeFileSync(file, JSON.stringify({감독: root, [root]: '@user'}));
  appendLedger({kind: 'hierarchy-loaded', path: file, by: 'watch', t: new Date().toISOString()}, f.home);
  await new Promise(resolve => f.server.listen(0, '127.0.0.1', resolve));
  const routes = ['status', 'status?repo=demo', `status?super=${encodeURIComponent(root)}`, 'kanban', 'kanban?repo=demo',
    'detail?card=demo/card-1', 'detail?card=work:demo/dashboard'];
  const read = async route => {
    const response = await fetch(`http://127.0.0.1:${f.server.address().port}/api/dashboard/${route}`);
    assert.equal(response.status, 200, route);
    return response.json();
  };
  try {
    for (const route of routes) assert.equal('decisionWarning' in await read(route), false, route);
    const row = f.decisions.list().find(d => d.card === 'demo/card-2');
    appendStream(f.home, STREAM, {...row, revision: 2, status: 'answered', answer: {text: SECRET, source: 'slack'}});
    for (const route of routes) {
      const data = await read(route);
      assert.match(data.decisionWarning, /^결정 기록 1줄을 읽지 못해 건너뜀\(모르는 칸 꼴\)/, route);
      assert.doesNotMatch(JSON.stringify(data), new RegExp(SECRET), route);
    }
    assert.deepEqual([(await read(routes[5])).kind, (await read(routes[6])).kind], ['execution', 'work']);
    assert.deepEqual(f.delivered, [], '알림·우편을 만들지 않는다');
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

test('가벼운 요약은 대시보드 공용 기억을 같이 써서 결정을 따로 다시 읽지 않는다', () => {
  const f = dashboardFixture({count: 3}), store = new DecisionStore(f.home);
  store.readList({dashboard: true});
  const full = dashboardDecisionsInfo().full;
  const read = createDashboardSummaryReader(f.home, {listSessions: () => []});
  assert.deepEqual(read().errors, []);
  assert.equal(dashboardDecisionsInfo().full, full, '이미 읽은 목록을 쓴다');
  const [row] = f.decisions.list();
  appendStream(f.home, STREAM, {...row, revision: 2, requestedProfile: 'boss'});
  assert.equal(read().errors.length, 1);
  assert.equal(dashboardDecisionsInfo().full, full + 1, '바뀌면 요약이 공용 기억을 새로 채운다');
  store.readList({dashboard: true});
  assert.equal(dashboardDecisionsInfo().full, full + 1, '그 뒤 다른 읽기는 다시 읽지 않는다');
});

test('업무 흐름: 못 읽는 결정 줄이 섞여도 후속 판정이 그대로 나오고, 상세 errors에 건너뜀이 보인다', () => {
  const f = dashboardFixture({count: 3}), works = new WorkStore(f.home);
  const empty = works.create({key: 'demo/empty', title: '실행 없는 업무', goal: '목표', scope: '격리', acceptance: '확인',
    owner: '감독', repoPath: f.home}).key;
  const look = key => ({index: operationsFlowIndex(f.home).works.find(w => w.key === key).followup,
    detail: operationsFlowDetail(f.home, key),
    summary: operationsFlowSummaries(f.home, [works.get(key)]).get(key).followup});
  const before = look('demo/dashboard');
  const blank = look(empty);
  assert.equal(blank.index.state, 'unspecified');
  assert.notEqual(before.index.state, 'unknown');
  assert.deepEqual(before.detail.errors, []);
  const other = f.decisions.list().find(d => d.card === 'demo/card-2');
  appendStream(f.home, STREAM, {...other, id: 'new-shape', requestedBy: '새이름', requestedProfile: 'boss'});
  const after = look('demo/dashboard');
  assert.deepEqual([after.index, after.detail.followup, after.summary],
    [before.index, before.detail.followup, before.summary]);
  assert.equal(after.detail.errors.length, 1);
  const warning = /1줄을 읽지 못해 건너뜀\(모르는 요청자 꼴\)/;
  assert.match(after.detail.errors[0], warning);
  const still = look(empty); // 실행이 없는 업무의 판정도 그대로다
  assert.deepEqual([still.index, still.detail.followup, still.summary],
    [blank.index, blank.detail.followup, blank.summary]);
  assert.match(still.detail.errors[0], warning);
});

test('카드 설명: 건너뛴 결정을 설명 AI와 화면이 똑같이 빼서 요약이 숨지 않고, options 꼴이 달라도 던지지 않는다', () => {
  const f = fixture(), key = 'repo/card-a', now = Date.now();
  const card = () => buildCardCenter({cards: [f.cards.get(key)], entries: [], tree: [], runtimeKnown: false, now});
  const kept = f.ask('첫째?');
  // 설명 AI가 감시기에서 받는 결정 목록(readList)으로 만든 지문을 저장한다.
  const asAI = () => briefInput(card().cards[0], decisionsByCard(f.store.readList().decisions).get(key), now);
  const {hash} = asAI();
  new BriefStore(f.home).write(key, {title: '제목', workstream: '묶음', stage: '구현', summary: '지금 상태',
    revision: f.cards.get(key).revision}, EXPLAIN_BY, {inputHash: hash});
  f.append({...kept, id: 'new-requester', requestedBy: '새이름', requestedProfile: 'boss'});
  f.append({...kept, id: 'bad-options', options: '배열 아님'});
  assert.equal(asAI().hash, hash);
  assert.deepEqual(readHumanBriefInputs(f.home, [key]).decisions.get(key).map(d => d.id), [kept.id]);
  const brief = buildHumanBrief(card(), f.home).get(key);
  assert.deepEqual([brief.stale, brief.summary], [false, '지금 상태']);
  assert.deepEqual(buildExplainInput(f.cards.get(key), {decisions: [{status: 'open', options: '배열 아님'}]})
    .decisions[0].options, []);
  // 대기열에서 꺼낼 때와 카드가 바뀌어 다시 쓸 때의 재확인도 같은 지문이어야 한다.
  const ai = new ExplainAI({home: f.home, now: () => now});
  const job = {key, hash, ids: [], revision: f.cards.get(key).revision};
  ai.context = {readEntries: () => [], liveSessions: null};
  assert.equal(ai.freshQueuedJob(job)?.hash, hash);
  assert.deepEqual(ai.write({...job, revision: job.revision - 1}, {title: '제목', workstream: '묶음', stage: '구현'}),
    {outcome: 'written', reason: 'rewrote-at-new-revision'});
});

test('HTML 결정 화면: 경고가 있으면 한 줄 보이고, 없으면 전과 같다', () => {
  const base = {center: null, entries: [], ledgerLines: 0, decisions: []};
  const warning = decisionSkipWarning([{reason: '<모르는 칸 꼴>'}]);
  const plain = renderCenterWall(base), shown = renderCenterWall({...base, decisionWarning: warning});
  const line = `<p role="status">${warning.replace('<', '&lt;').replace('>', '&gt;')}</p>`;
  assert.equal(shown.split(line).length, 2);
  assert.equal(shown.replace(line, ''), plain);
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
  const longId = `d-${'a'.repeat(126)}`; // 단건 조회가 받는 가장 긴 ID(128자)
  appendStream(f.home, STREAM, {...gone, id: longId, revision: 1, requestedProfile: 'boss'});
  assert.throws(() => one(longId), error => error.status === 503);
  const missing = '00000000-0000-4000-8000-000000000000';
  assert.throws(() => one(missing), error => error.status === 404);
});
