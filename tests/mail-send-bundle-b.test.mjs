// 보충 글(startReportAt) 뒤 업무 흐름·대기 감시 제외(KDN-TODO-1153)와 인계 직후 살아 있는 후임 표시(KDN-TODO-1154).
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setImmediate, setTimeout as pause} from 'node:timers/promises';
import {buildCardCenter, liveSessionTree} from '../src/card-center.mjs';
import {CardStore} from '../src/card-store.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {readLedgerState} from '../src/ledger-domains.mjs';
import {operationsFlowDetail, operationsFlowIndex, operationsFlowSummaries} from '../src/operations-flow.mjs';
import {createDatabase, storageVersion, writeStorageMarker} from '../src/storage.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {cycleReads} from '../src/watch-reads.mjs';
import {runWatch} from '../src/watch-runner.mjs';
import {buildSupervisorScope, buildWatchScope} from '../src/watch-scope.mjs';
import {watchScopeFacts} from '../src/watch-scope-facts.mjs';
import {planStaleNotices} from '../src/watch-stale-notice.mjs';
import {createWatchStoreReaders} from '../src/watch-store-cache.mjs';
import {observationContext} from '../src/watch-supervisor-health.mjs';
import {startReportBefore} from '../src/work-mail.mjs';
import {WorkStore} from '../src/work-store.mjs';

const newHome = name => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `kadan-bundle-b-${name}-`));
  createDatabase(home);
  writeStorageMarker(home, 'sqlite');
  return home;
};

// ── 업무 흐름 ─────────────────────────────────────────────────────────────
const worker = 'b-작업자', boss = 'b-감독';
function flow() {
  const home = newHome('flow'), works = new WorkStore(home), cards = new CardStore(home);
  works.create({key: 'repo/flow', title: '흐름', goal: '목표', scope: '범위', acceptance: '기준', owner: boss, repoPath: home});
  works.change('repo/flow', 'execute', {title: '실행', body: '본문', phase: 'implementation', round: 1},
    {revision: 1, by: boss, note: '실행 연결'});
  const key = works.get('repo/flow').executions[0].key, id = key.split('/')[1];
  cards.update(key, {role: worker, status: 'assigned', board: 'b', scope: '범위', rallyId: 'r1', rallyTitle: '묶음',
    rallyRound: '1', rallyStep: 'implementation'}, {revision: 1, by: boss, note: '배정'});
  const t0 = Date.now(), at = minutes => new Date(t0 + minutes * 60_000).toISOString();
  const send = (minutes, extra = {}) => appendLedger({kind: 'send', role: worker, session: `kadan-${worker}`, by: boss,
    taskId: id, executionKey: key, workKey: 'repo/flow', t: at(minutes), ...extra}, home);
  const report = activity => cards.update(key, {activity},
    {revision: cards.get(key).revision, by: worker, noteKind: 'progress', note: '보고'}).activityAt;
  // 상세·목록(대시보드)과 요약(단발 CLI·화면 수집)은 원장 줄을 서로 다른 길로 읽는다. 모두 같은 답이어야 한다.
  const seen = () => {
    const detail = operationsFlowDetail(home, 'repo/flow').executions[0], work = works.get('repo/flow');
    const summary = inputs => operationsFlowSummaries(home, [work], inputs).get('repo/flow').followup.state;
    const states = [summary({narrowLedger: true}), summary({ledgerState: readLedgerState(home)}), summary({}),
      operationsFlowIndex(home).works[0].followup.state];
    assert.equal(new Set(states).size, 1, `네 읽기 길이 같다: ${states}`);
    return {...detail, state: states[0]};
  };
  return {home, key, id, at, send, report, seen};
}

for (const activity of ['running', 'waiting']) {
  test(`1153 업무 흐름: 보충 글을 받아도 ${activity} 표시가 남고, 명시 재발령은 초기화한다`, () => {
    const f = flow(), shown = () => { const s = f.seen(); return [s.running, s.waiting, s.state]; };
    const kept = [activity === 'running', activity === 'waiting', activity];
    f.send(-10);
    assert.deepEqual(shown(), [false, false, 'unspecified'], '착수 전');
    const startReportAt = f.report(activity);
    assert.deepEqual(shown(), kept, '착수');
    f.send(10, {startReportAt});
    f.send(11, {startReportAt});
    assert.deepEqual(shown(), kept, '연속 보충 글');
    // 발령 시각·보고 상태·품질·시간 계산은 지금처럼 마지막 전달을 기준으로 한다.
    const {sentAt, reportState, quality, timing} = f.seen();
    assert.deepEqual([sentAt, reportState, quality, timing.dispatchToResultMs, timing.dispatchToDoneMs],
      [f.at(11), 'unreported', null, null, null]);
    f.send(20);
    assert.deepEqual(shown(), [false, false, 'unspecified'], '명시 재발령');
  });
}

test('1153 업무 흐름: 적힌 착수 시각보다 앞선 보고와 읽을 수 없는 발령 시각은 진행으로 보지 않는다', () => {
  const early = flow();
  early.send(-10);
  early.report('running');
  early.send(10, {startReportAt: early.at(5)});
  assert.equal(early.seen().running, false, '적힌 시각보다 앞선 보고');
  const odd = flow();
  const startReportAt = odd.report('running');
  odd.send(0, {t: '시각 모름', startReportAt});
  assert.equal(operationsFlowDetail(odd.home, 'repo/flow').executions[0].running, false, '발령 시각 모름');
});

test('1153 업무 흐름: 완료 뒤 계산(보고 상태·완료 시간)은 보충 글이 있어도 마지막 전달 기준이다', () => {
  const f = flow();
  f.send(-10);
  f.send(10, {startReportAt: f.report('running')});
  appendLedger({kind: 'done', role: worker, by: boss, taskId: f.id, executionKey: f.key, result: 'ok', t: f.at(30)}, f.home);
  const s = f.seen();
  assert.deepEqual([s.reportState, s.running, s.sentAt, s.timing.dispatchToDoneMs], ['ok', false, f.at(10), 20 * 60_000]);
});

// ── 대기 감시 제외 ────────────────────────────────────────────────────────
const MIN = 60_000, base = Date.parse('2026-12-01T00:00:00Z'), iso = m => new Date(base + m * MIN).toISOString();
const parents = new Map([['w', 'boss'], ['w2', 'boss'], ['boss', '@user']]);
const waitingCard = (extra = {}) => ({key: 'r/c', id: 'c', role: 'w', board: 'b', status: 'assigned', workType: 'execution',
  at: iso(2), by: 'w', activity: 'waiting', activityRole: 'w', activityAt: iso(2), ...extra});
const task = (m, extra = {}) => ({kind: 'send', role: 'w', session: 'kadan-w', by: 'boss', taskId: 'c', executionKey: 'r/c', t: iso(m), ...extra});
const extraNote = (m, reported = 2) => task(m, {startReportAt: iso(reported)});
// 저장한 사실(facts)로 읽는 길과 원장 배열을 직접 훑는 길(폴백)이 같은 답인지 함께 본다.
function scopeOf(card, rows) {
  const cards = [card], home = newHome('scope');
  for (const e of rows) appendLedger(e, home);
  const reader = createWatchMailReader(home, null, {readCards: () => cards, readWorks: () => [], readRoles: () => []});
  const entries = reader.project(reader.readEntries(), cards);
  assert.ok(watchScopeFacts(entries, cards), '저장한 사실로 읽는다');
  assert.equal(watchScopeFacts(rows, cards), null, '배열은 폴백 길이다');
  const pick = source => {
    const {entries: tasks, waitingSessions} = buildWatchScope(cards, source, parents, [], {waiting: true});
    return {watched: tasks.map(e => [e.role, e.t, e.awaitsConfirmation === true]), held: waitingSessions.map(e => [e.role, e.t])};
  };
  const stored = pick(entries);
  assert.deepEqual(stored, pick(rows), '두 길이 같다');
  return stored;
}

test('1153 대기 감시 제외: 보충 글 뒤에도 남고, 명시 재발령은 감시를 되살린다', () => {
  const card = waitingCard();
  assert.deepEqual(scopeOf(card, [task(0)]), {watched: [], held: [['w', iso(0)]]}, '보충 전');
  assert.deepEqual(scopeOf(card, [task(0), extraNote(10)]), {watched: [], held: [['w', iso(10)]]}, '보충 글');
  assert.deepEqual(scopeOf(card, [task(0), extraNote(10), extraNote(12)]), {watched: [], held: [['w', iso(12)]]}, '연속 보충 글');
  assert.deepEqual(scopeOf(card, [task(0), task(10)]), {watched: [['w', iso(10), false]], held: []}, '명시 재발령');
  assert.deepEqual(scopeOf(card, [task(0), extraNote(10), task(20)]), {watched: [['w', iso(20), false]], held: []}, '보충 뒤 재발령');
  assert.deepEqual(scopeOf(waitingCard({activityAt: iso(1)}), [task(0), extraNote(10)]),
    {watched: [['w', iso(10), false]], held: []}, '적힌 시각보다 앞선 대기 보고');
  assert.deepEqual(scopeOf(waitingCard({activity: 'running'}), [task(0), extraNote(10)]),
    {watched: [['w', iso(10), false]], held: []}, '실행 중은 지금처럼 감시한다');
  const moved = {kind: 'handover', phase: 'transferred', handoverId: 'h', from: 'w', to: 'w2', taskIds: ['c'], t: iso(15)};
  assert.deepEqual(scopeOf(card, [task(0), extraNote(10), moved]), {watched: [['w2', iso(10), false]], held: []}, '인계 뒤 선임의 대기');
});

test('1153 확정 대기: 이번 발령의 결과를 등록한 실행은 보충 글이 앞에 오든 뒤에 오든 확정 대기로 감시에 남는다', () => {
  const result = (m, by = 'w') => ({at: iso(m), by, outcome: 'implemented'});
  const waited = (activity, reported, by) => waitingCard({activityAt: iso(activity), at: iso(Math.max(activity, reported)), result: result(reported, by)});
  const confirm = m => ({watched: [['w', iso(m), true]], held: []}), held = m => ({watched: [], held: [['w', iso(m)]]});
  for (const [name, card, rows, expected] of [
    ['대기 → 결과(보충 글 없음)', waited(2, 12), [task(0)], confirm(0)],
    ['대기 → 보충 글 → 대기 재기록 → 결과', waited(11, 12), [task(0), extraNote(10)], confirm(10)],
    ['대기 → 보충 글 → 결과', waited(2, 12), [task(0), extraNote(10)], confirm(10)],
    ['대기 → 결과 → 보충 글', waited(2, 5), [task(0), extraNote(10)], confirm(10)],
    ['대기 → 결과 → 연속 보충 글', waited(2, 5), [task(0), extraNote(10), extraNote(12)], confirm(12)],
    ['남이 등록한 결과', waited(2, 5, 'boss'), [task(0), extraNote(10)], held(10)],
    ['옛 결과 → 명시 재발령 → 새 대기', waited(22, 5), [task(0), task(20)], held(20)],
    // 결과를 등록하고 대기 메모로 끝낸 실행. 재발령 전의 옛 결과와 가를 수 없어 확정 대기 표시 없이 감시에 남긴다.
    ['결과 → 대기 메모(보충 글 없음)', waited(6, 5), [task(0)], confirm(0)],
    ['결과 → 대기 메모 → 보충 글', waited(6, 5), [task(0), extraNote(10, 6)], {watched: [['w', iso(10), false]], held: []}],
  ]) assert.deepEqual(scopeOf(card, rows), expected, name);
  // 감시 AI 입력도 같은 기준이다: 확정 대기로 표시한 실행에는 결과를 등록한 시각이 실린다.
  const cards = [{...waited(2, 5), title: 't'}], rows = [task(0), extraNote(10)];
  for (const [role, scope] of [['w', buildWatchScope(cards, rows, parents)], ['boss', buildSupervisorScope(cards, rows, parents)]]) {
    const context = observationContext(role, {screen: '', alive: true}, rows, cards, scope.entries);
    assert.equal(context.tasks[0]?.resultReportedAt, iso(5), role);
  }
});

// 실제 카드·업무 저장소와 감시 주기(가짜 시계·가짜 화면)로 결과를 등록한 실행의 완료후보를 본다. 모두 사용자 결정이 열린 상태다.
async function candidates(order, {decided = true} = {}) {
  const home = newHome('confirm'), cards = new CardStore(home), works = new WorkStore(home), key = 'repo/exec-1';
  const now = () => new Date().toISOString(), roles = ['top', 'boss', 'w'];
  const upper = new Map([['w', 'boss'], ['boss', 'top'], ['top', '@user']]);
  roles.forEach((role, i) => appendLedger({kind: 'start', role, session: `kadan-${role}`, panePid: i + 1, t: now()}, home));
  works.create({key: 'repo/w1', title: '업무', goal: '결과', scope: '범위', acceptance: '기준', owner: 'boss', repoPath: home, board: 'p', by: 'boss'});
  cards.create({repo: 'repo', id: 'exec-1', repoPath: home, body: '# exec-1', by: 'boss'});
  works.change('repo/w1', 'link', {execution: key, phase: 'review', round: 1}, {revision: 1, by: 'boss', note: '연결'});
  cards.update(key, {status: 'assigned', scope: '범위', role: 'w', board: 'p', rallyId: 'w1', rallyTitle: '묶음', rallyRound: '1', rallyStep: 'review'},
    {revision: 1, by: 'boss', note: '발령'});
  const send = extra => appendLedger({kind: 'send', role: 'w', session: 'kadan-w', by: 'boss', taskId: 'exec-1', executionKey: key, workKey: 'repo/w1', t: now(), ...extra}, home);
  const steps = {
    대기: () => cards.update(key, {activity: 'waiting'}, {revision: cards.get(key).revision, by: 'w', noteKind: 'progress', note: '대기'}),
    보충: () => {
      const startReportAt = startReportBefore(home, {executionKey: key, role: 'w', taskId: 'exec-1'});
      assert.equal(startReportAt, cards.get(key).activityAt);
      send({startReportAt});
    },
    결과: () => {
      fs.writeFileSync(cards.get(key).resultPath, '# 결과\n');
      cards.report(key, {revision: cards.get(key).revision, outcome: 'changes', by: 'w'});
    },
  };
  send();
  for (const step of order) { await pause(3); steps[step](); }
  // 감시에서 빠져도 완료후보는 0건이므로, 확정 대기로 감시에 남아 있는지 먼저 본다.
  const {entries: watched} = buildWatchScope(cards.listSummaries(), readLedger(home), upper, works.listLatest());
  assert.deepEqual(watched.map(e => [e.role, e.awaitsConfirmation === true]), [['w', true]], order.join(' → '));
  const stores = createWatchStoreReaders(home), controller = new AbortController(), epoch = Date.now() + 1_000, alerts = [];
  let observed = [], minute = 0;
  const mail = createWatchMailReader(home, null, {readCards: stores.cards.read, readWorks: stores.works.read, readRoles: () => observed});
  const reads = cycleReads({readEntries: mail.readEntries, readCards: stores.cards.read, readWorks: stores.works.read, version: () => storageVersion(home)});
  const idle = '────────\n❯\n────────\nworkspace\nmodel\npermissions';
  const decision = {id: 'd', status: 'open', card: key, requestedBy: 'boss', question: '진행 여부', options: ['예', '아니오'], at: now()};
  const note = (role, message) => { if (message.includes('끝난 것 같음')) alerts.push([minute, role]); };
  const load = os.loadavg;
  os.loadavg = () => [0, 0, 0];
  try {
    await runWatch({signal: controller.signal, intervalMs: MIN, stallN: 5, stallAfterMs: 5 * MIN, parents: upper, routes: new Map(), superRole: 'top',
      now: () => epoch + minute * MIN,
      floor: {list: () => roles.map((role, i) => ({session: `kadan-${role}`, pid: i + 1})),
        read: session => session === 'kadan-w' ? `⏺ 결과를 등록했다.\n\nKADAN:DONE exec-1 failed\n\n✻ Finished\n\n${idle}` : idle},
      readEntries: reads.readEntries, readMailLetters: mail.letters, projectEntries: mail.project, reads,
      rememberObservedRoles: list => { observed = list; }, readCards: reads.readCards, readWorks: reads.readWorks,
      readDecisions: () => decided ? [decision] : [],
      record: entry => appendLedger({...entry, t: new Date(epoch + minute * MIN).toISOString()}, home),
      sendAlert: note, sendNudge: note, print: () => {}, spawn: () => ({status: 0, stdout: ''}),
      sleep: async () => { await setImmediate(); if (++minute >= 20) controller.abort(); }});
  } finally { os.loadavg = load; }
  return alerts;
}

test('1153 확정 대기: 사용자 결정이 열려 있으면 보충 글이 결과 앞에 오든 뒤에 오든 완료후보를 보내지 않는다', async () => {
  assert.deepEqual(await candidates(['대기', '보충', '결과'], {decided: false}), [[15, 'boss']], '대조: 결정이 없으면 15분에 완료후보가 간다');
  for (const order of [['대기', '결과'], ['대기', '보충', '대기', '결과'], ['대기', '보충', '결과'], ['대기', '결과', '보충']]) {
    assert.deepEqual(await candidates(order), [], order.join(' → '));
  }
});

// ── 인계 직후 후임 ────────────────────────────────────────────────────────
// 앞뒤 실행을 함께 넘겨받은 후임이 아직 보고하지 않아 어느 카드의 담당 칸에도 없다(PR #734 검수의 swap-before-progress).
function swapBeforeProgress() {
  const card = (id, role, rallyId, rallyRound = '1') => ({key: `r/${id}`, id, role, repo: 'r', board: 'b', status: 'assigned',
    workType: 'execution', rallyId, rallyRound, at: iso(0), history: []});
  const cards = [card('a', 'old', 'w1'), card('b', 'old', 'w2'), card('c', 'other', 'w2', '2')];
  const start = (role, m, panePid) => ({kind: 'start', role, session: `kadan-${role}`, panePid, cmd: 'claude', conversationMode: 'new', t: iso(m)});
  const send = (item, m) => ({kind: 'send', by: 'boss', role: item.role, taskId: item.id, executionKey: item.key, t: iso(m)});
  const entries = [start('old', 0, 1), send(cards[0], 1), start('heir', 3, 2), send(cards[1], 4),
    {kind: 'handover', phase: 'transferred', handoverId: 'swap', from: 'old', to: 'heir', taskIds: ['a', 'b'], t: iso(5)},
    {kind: 'stop', role: 'old', session: 'kadan-old', t: iso(6)}, send(cards[2], 9)];
  return {cards, entries, now: base + 45 * MIN};
}
const sessions = (...roles) => new Set(roles.map(role => `kadan-${role}`));

test('1154 인계 직후: 살아 있는 후임은 orphaned가 아니고 오래된 미확정으로 안내하지 않는다. 세션이 없으면 지금처럼 orphaned다', () => {
  const {cards, entries, now} = swapBeforeProgress();
  const states = live => Object.fromEntries(buildCardCenter({cards, entries, now, tree: liveSessionTree(cards, live)}).cards
    .map(c => [c.id, [c.role, c.displayState, c.runs[0].sessionState]]));
  const noticed = live => planStaleNotices({cards, entries, now, liveSessions: live}).flatMap(p => p.keys).sort();
  const alive = sessions('heir', 'other');
  assert.deepEqual(states(alive), {a: ['heir', 'unconfirmed', 'alive'], b: ['heir', 'unconfirmed', 'alive'], c: ['other', 'unconfirmed', 'alive']});
  assert.deepEqual(noticed(alive), []);
  const gone = sessions('other');
  assert.deepEqual([states(gone).a, states(gone).b], [['heir', 'orphaned', 'absent'], ['heir', 'orphaned', 'absent']]);
  assert.deepEqual(noticed(gone), ['r/b'], '후임 세션이 없으면 지금처럼 안내한다');
});

test('1154 liveSessionTree: 생존을 모르면 비우고, 카드 담당은 없음까지, 카드에 없는 역할은 살아 있을 때만 싣는다', () => {
  const cards = [{role: 'w'}, {role: 'gone'}, {role: null}];
  assert.deepEqual(liveSessionTree(cards, null), []);
  assert.deepEqual(liveSessionTree(cards, undefined), []);
  const tree = liveSessionTree(cards, new Set(['kadan-w', 'kadan-heir', '개인세션']));
  assert.deepEqual(tree[0].roles.map(r => [r.role, r.life.state]), [['w', 'alive'], ['gone', 'absent'], ['heir', 'alive']]);
  // 생존을 모르면 세션 소실로 판정하지 않는다.
  const {cards: swapped, entries, now} = swapBeforeProgress();
  const unknown = buildCardCenter({cards: swapped, entries, now, tree: liveSessionTree(swapped, null), runtimeKnown: false}).cards;
  assert.deepEqual([...new Set(unknown.map(c => c.displayState))], ['unconfirmed']);
});
