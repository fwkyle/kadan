// PR 1b-2 동등성 대조: 대시보드 화면 수집이 원장 전체 배열 대신 상태표 판 4의 사실(dashboard-wall-ledger.mjs)로 계산한
// 트리·카드 센터·계보·감시 개요·경보·활동·책임 감독·세대·업무 우편이 옛 전체 배열 계산과 같고, 원장 증분 판독기를 올리지 않는다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {createDatabase, writeStorageMarker, appendStream} from '../src/storage.mjs';
import {incrementalCounts, incrementalInfo, resetIncremental} from '../src/ledger-incremental.mjs';
import {resetSlimInputs, slimTree} from '../src/dashboard-ledger-inputs.mjs';
import {createWallLedger} from '../src/dashboard-wall-ledger.mjs';
import {createTreeInputCache} from '../src/dashboard-tree-inputs.mjs';
import {createDashboardStoreReader} from '../src/dashboard-store-reader.mjs';
import {buildTree} from '../src/cli-tree.mjs';
import {buildCardCenter} from '../src/card-center.mjs';
import {buildLineage} from '../src/role-lineage.mjs';
import {startDigest} from '../src/secretary-resume.mjs';
import {attachWatchOverview} from '../src/watch-overview.mjs';
import {openAlerts, roleActivity} from '../src/dashboard-band.mjs';
import {isWatchRoutine} from '../src/ledger-table.mjs';
import {superProfiles} from '../src/super-role.mjs';
import {effectiveWorkOwner} from '../src/handover-state.mjs';
import {heldRoles} from '../src/hierarchy-prune.mjs';
import {taskIdentity} from '../src/task-identity.mjs';
import {buildCardWorktimes} from '../src/card-worktime.mjs';
import {previousGenerationExecutions, previousGenerationWorks} from '../src/watch-scope.mjs';
import {createWorkLettersReader} from '../src/work-mail.mjs';
import {mailboxLetters, countWaitingReplies} from '../src/mailbox-state.mjs';
import {activeHierarchyPath} from '../src/hierarchy-register.mjs';
import {CardStore} from '../src/card-store.mjs';
import {WorkStore} from '../src/work-store.mjs';

const homes = [];
process.once('exit', () => { for (const dir of homes) fs.rmSync(dir, {recursive: true, force: true}); });
function makeHome() {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-wall-ledger-')));
  createDatabase(home);writeStorageMarker(home, 'sqlite');homes.push(home);
  return home;
}
const repoDir = (home, repo) => {
  const dir = path.join(home, `repo-${repo}`);
  fs.mkdirSync(dir, {recursive: true});
  return dir;
};
const NOW = Date.now();
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const ago = ms => new Date(NOW - ms).toISOString();
const SUP = 'demo-감독', SUPER = 'demo-슈퍼', GA = 'demo-가', NA = 'demo-나', DA = 'demo-다';
const WATCH_PID = 42;

// 계보·감시 개요·업무 우편·활동·경보가 갈라질 수 있는 경계를 담은 원장(카드·업무 주소표 포함).
export function fill(home) {
  const cards = new CardStore(home);
  const make = (repo, id, role = GA) => {
    const card = cards.create({repo, id, repoPath: repoDir(home, repo), title: `실행 ${id}`, body: '# 실행\n\n## 목표\n시험',
      by: '사람'});
    cards.update(card.key, {status: 'assigned', scope: '범위', board: 'board', role, rallyId: `rally-${id}`,
      rallyTitle: '묶음', rallyRound: '1', rallyStep: 'implementation'}, {revision: card.revision, by: SUP,
      note: '배정'});
    return card.key;
  };
  const a = make('demo', 'exec-a'), b = make('demo', 'exec-b'), c = make('demo', 'exec-c', NA);
  make('demo', 'dup');make('other', 'dup');
  const works = new WorkStore(home);
  const work = key => works.create({key, title: `업무 ${key}`, goal: '목표', scope: '범위', acceptance: '조건', owner: SUP,
    repoPath: repoDir(home, 'demo')}).key;
  const change = (key, action, fields) => works.change(key, action, fields,
    {revision: works.get(key).revision, by: SUP, note: '시험'});
  const w1 = work('demo/work-1'), w2 = work('demo/work-2');
  change(w1, 'link', {execution: a, phase: 'implementation', round: 1});
  change(w2, 'link', {execution: c, phase: 'implementation', round: 1});
  const hierarchy = path.join(home, 'hierarchy.json');
  const table = JSON.stringify({[GA]: SUP, [NA]: SUP, [DA]: SUP, [SUP]: SUPER, [SUPER]: '@user'});
  fs.writeFileSync(hierarchy, table);
  const hash = createHash('sha256').update(table).digest('hex');
  const put = entry => appendLedger(entry, home);

  // 옛 원문 줄(ledger.jsonl)
  appendStream(home, 'ledger.jsonl', {kind: 'start', role: 'demo-옛', session: 'kadan-demo-옛', t: ago(9 * DAY)});
  appendStream(home, 'ledger.jsonl', {kind: 'send', role: 'demo-옛', taskId: 'old-1', t: ago(9 * DAY)});
  // 수명·프로필·계보(restart·adopt·handover)
  put({kind: 'start', role: SUPER, session: `kadan-${SUPER}`, roleProfile: 'super', cmd: 'claude', model: 'opus',
    harness: 'claude', panePid: 900, t: ago(8 * DAY)});
  put({kind: 'start', role: SUP, session: `kadan-${SUP}`, roleProfile: 'supervisor', cmd: 'claude', panePid: 901,
    t: ago(8 * DAY)});
  for (const [index, role] of [GA, NA, DA].entries()) {
    put({kind: 'start', role, session: `kadan-${role}`, model: 'opus', harness: 'claude', cmd: 'claude --effort low',
      panePid: 100 + index, rottieTerminalId: `term-${index}`, conversationMode: 'new', t: ago(7 * DAY)});
  }
  const firstGa = readLedger(home).find(entry => entry.kind === 'start' && entry.role === GA);
  put({kind: 'stop', role: GA, session: `kadan-${GA}`, by: '사람', t: ago(6 * DAY)});
  put({kind: 'start', role: GA, session: `kadan-${GA}`, cmd: 'claude', panePid: 200, restartOf: startDigest(firstGa),
    restartConversation: 'conv-1', t: ago(6 * DAY - MIN)});
  put({kind: 'adopt', phase: 'requested', role: NA, sourceTerminalId: 'src-0', t: ago(5 * DAY)});
  put({kind: 'adopt', phase: 'accepted', role: NA, session: `kadan-${NA}`, sourceTerminalId: 'src-1', t: ago(5 * DAY)});
  // 작업 사건: 짧은 ID 별칭, 첫 완료만, 인계 사슬 가→나(확정+끝), 끝만 있는 인계 다→가
  put({kind: 'plan', board: 'demo', taskId: b, title: '계획 B', about: '판', by: SUP, t: ago(4 * DAY)});
  put({kind: 'send', role: GA, by: SUP, taskId: 'exec-a', preview: '긴 본문'.repeat(50), t: ago(4 * DAY)});
  put({kind: 'send', role: GA, by: SUP, taskId: 'dup', t: ago(4 * DAY)});
  put({kind: 'done', role: GA, by: GA, taskId: a, result: 'ok', t: ago(3 * DAY)});
  put({kind: 'done', role: GA, by: GA, taskId: a, result: 'failed', t: ago(3 * DAY)});
  put({kind: 'send', role: GA, by: SUP, taskId: a, t: ago(3 * DAY - MIN)});
  put({kind: 'send', role: NA, by: SUP, taskId: c, t: ago(3 * DAY - MIN)});
  put({kind: 'handover', phase: 'requested', handoverId: 'h-x', from: NA, to: DA, t: ago(2 * DAY)});
  put({kind: 'handover', phase: 'transferred', handoverId: 'h-1', from: GA, to: NA, taskIds: [a], t: ago(2 * DAY)});
  put({kind: 'handover', phase: 'complete', handoverId: 'h-1', from: GA, to: NA, t: ago(2 * DAY - MIN)});
  put({kind: 'handover', phase: 'complete', handoverId: 'h-9', from: DA, to: GA, t: ago(2 * DAY - 2 * MIN)});
  put({kind: 'start', role: DA, session: `kadan-${DA}`, cmd: 'claude', panePid: 300, conversationMode: 'new',
    t: ago(2 * DAY - 3 * MIN)});
  // 우편: 업무 연결·실행 주소(정식·짧은 ID)·우편 참조 씨앗, 유일한 답장만 잇기, 다른 업무의 답장 제외, 답 대기
  const mail = (mailId, fields) => put({kind: 'send', mailId, transport: 'mailbox', role: GA, by: SUP,
    t: ago(30 * HOUR), ...fields});
  mail('m-w1', {workKey: w1, t: ago(40 * HOUR)});
  mail('m-e1', {executionKey: a});
  mail('m-e2', {executionKey: c, role: NA});
  mail('m-ref', {digest: 'd-ref'});
  mail('m-dx1', {digest: 'd-x'});
  mail('m-dx2', {digest: 'd-x'});
  mail('same', {digest: 'same'});
  mail('m-r1', {replyTo: 'm-w1', role: SUP, by: GA, workKey: w1});
  mail('m-r2', {replyTo: 'm-r1', workKey: w2, t: ago(20 * HOUR)});
  mail('m-r3', {replyTo: 'd-x'});
  mail('m-r4', {replyTo: 'm-e1', role: SUP, by: GA, executionKey: a});
  mail('m-r5', {replyTo: 'same'});
  mail('m-r6', {replyTo: 'd-ref', t: ago(2 * HOUR)});
  mail('q-1', {role: NA, expectReply: true, workKey: w2});
  mail('q-2', {role: SUP, by: GA, expectReply: true, workKey: w1});
  mail('q-3', {role: SUP, by: NA, expectReply: true});
  mail('q-2-answer', {role: GA, by: SUP, replyTo: 'q-2', replyFinal: true, workKey: w1});
  put({kind: 'mail-read', mailId: 'm-w1', role: GA, by: GA, t: ago(29 * HOUR)});
  change(w1, 'mail', {mail: 'm-ref'});
  // 감시: 관계표 반영(pid별 마지막), 주기(첫 주기는 24시간 밖·다른 pid, 창 안 공백), 요청·호출(24시간 경계), 점검 보고
  put({kind: 'hierarchy-loaded', pid: 7, path: '/old/hierarchy.json', hash: 'old', by: 'watch', t: ago(6 * DAY)});
  put({kind: 'hierarchy-loaded', pid: WATCH_PID, path: '/first/hierarchy.json', hash: 'x', by: 'watch',
    t: ago(26 * HOUR)});
  put({kind: 'hierarchy-loaded', pid: WATCH_PID, path: hierarchy, hash, by: 'watch', t: ago(25 * HOUR)});
  const cycle = (pid, time, extra = {}) => put({kind: 'watch-cycle', by: 'watch', pid, ok: true, t: ago(time),
    hierarchy, judge: true, intervalMs: 5000, profile: 'p', ...extra});
  cycle(7, 5 * DAY);cycle(7, 30 * HOUR);
  cycle(WATCH_PID, 20 * HOUR);cycle(WATCH_PID, 10 * HOUR);cycle(WATCH_PID, 3 * MIN);
  cycle(WATCH_PID, MIN, {routes: {[GA]: SUP}, superRole: SUPER});
  const ai = (kind, role, source, time, extra = {}) => put({kind, role, source, by: 'watch', t: ago(time),
    parents: {big: 'x'.repeat(100)}, ...extra});
  ai('watch-ai-request', GA, 'stall', 2 * HOUR);
  ai('watch-ai-request', GA, 'progress', 23 * HOUR + 59 * MIN);
  ai('watch-ai-request', GA, 'stall', 24 * HOUR + MIN);
  ai('watch-ai-request', NA, 'stall', 5 * DAY);
  ai('watch-ai-request', SUP, 'supervisor-health', 3 * HOUR);
  ai('watch-ai-request', SUP, 'other', 3 * HOUR);
  for (const reason of ['reported', 'timeout', 'call-failed', 'network', 'unknown-reason']) {
    ai('watch-ai-call', GA, 'stall', 2 * HOUR, {reason, taskId: a});
  }
  ai('watch-ai-call', SUP, 'supervisor-health', 26 * HOUR, {reason: 'reported'});
  ai('watch-ai-call', SUP, 'supervisor-health', HOUR, {reason: 'slept'});
  ai('watch-ai-report', SUP, 'supervisor-health', 4 * HOUR, {accepted: true});
  ai('watch-ai-report', SUP, 'supervisor-health', 3 * HOUR, {accepted: true});
  ai('watch-ai-report', SUP, 'supervisor-health', 2 * HOUR, {accepted: false});
  ai('watch-ai-report', GA, 'stall', 2 * HOUR, {accepted: true});
  // 경보: 같은 id의 마지막, 이름(역할·수신자)별 최근 3건, 해소
  const alert = (id, time, extra = {}) => put({kind: 'alert', alertKind: '멈춤', by: 'watch', role: GA, recipient: SUP,
    id, t: ago(time), ...extra});
  alert('al-1', 9 * HOUR);alert('al-2', 8 * HOUR);alert('al-3', 7 * HOUR);alert('al-4', 6 * HOUR);
  alert('al-1', 5 * HOUR, {resolved: true});
  alert('al-5', 4 * HOUR, {role: DA, recipient: GA});
  alert('al-6', 3 * HOUR, {role: NA, recipient: NA, alertKind: '알림밀림', holdCount: 2});
  alert('al-7', 2 * HOUR, {role: undefined, recipient: SUP});
  put({kind: 'autopilot', phase: 'on', by: '사람', t: ago(10 * HOUR)});
  // 활동 그래프: 60분 경계 안팎, 받는 쪽·한 쪽, 감시 정기 기록 제외, 시각 없는 사건
  put({kind: 'ping', role: GA, by: SUP, t: ago(61 * MIN)});
  put({kind: 'ping', role: GA, by: SUP, t: ago(59 * MIN)});
  put({kind: 'ping', role: NA, by: NA, t: ago(30 * MIN)});
  put({kind: 'ping', role: DA, by: 'watch', t: ago(10 * MIN)});
  put({kind: 'ping', role: DA, t: 'not-a-time'});
  put({kind: 'ping', role: GA});
  return {a, b, c, w1, w2, hierarchy};
}

const alive = {[`kadan-${GA}`]: {session: `kadan-${GA}`, alive: true, pid: 200}};
const cardsOf = home => createDashboardStoreReader(home, 'cards', {facts: true}).readRows();
const worksOf = home => createDashboardStoreReader(home, 'works', {facts: true}).read();
const processes = () => [{pid: WATCH_PID, startedAt: ago(27 * HOUR)}];
const plain = value => JSON.parse(JSON.stringify(value, (key, item) => (item instanceof Map ? [...item] : item)));
const attempt = fn => { try { return fn(); } catch (error) { return {error: error.message}; } };

// 옛 계산(entries)과 새 계산(사실 객체)에 같은 함수를 돌린다. full은 옛 전체 배열일 때만 있다.
function compute(home, {slim, slimEntries, watchEntries, alerts, activity, hierarchyPath, waitingCount, lettersOf}) {
  const cards = cardsOf(home), works = worksOf(home), identity = taskIdentity(cards);
  const tree = slim.untracked ? slimTree(slim, alive, cards) : buildTree(slim.entries, alive, cards);
  const base = buildCardCenter({cards, entries: slim.entries, tree, runtimeKnown: true, now: NOW});
  const lineage = buildLineage(slim.entries);
  const center = attachWatchOverview(base, watchEntries, {works, readProcesses: processes, now: NOW});
  const parents = new Map(Object.entries(JSON.parse(fs.readFileSync(hierarchyPath, 'utf8'))));
  // 실행 상세의 가짜 업무(dashboard/detail.mjs)와, 여러 통이 같은 지문·ID와 지문이 같은 우편을 참조로 든 업무.
  const pseudo = [...cards.map(card => ({key: `execution:${card.key}`, executions: [{key: card.key}], mailRefs: []})),
    {key: 'demo/none', executions: [], mailRefs: ['d-x', 'same', 'd-ref', 'missing']}];
  return plain({tree, center, lineage: [lineage.chains, lineage.current, lineage.firstStartedAt],
    alerts: openAlerts(alerts, {limit: Infinity}),
    activity: roleActivity(activity, {now: NOW, skip: isWatchRoutine}),
    profiles: superProfiles(slimEntries),
    owners: works.map(work => effectiveWorkOwner(work, slimEntries)),
    held: heldRoles({displayed: center.cards, works, entries: slimEntries, identity}),
    previous: [previousGenerationExecutions(center.cards, slimEntries, parents, works),
      previousGenerationWorks(works, slimEntries, parents, center.cards)],
    worktimes: buildCardWorktimes(center.cards, slimEntries),
    hierarchyPath, waitingCount,
    letters: [...works, ...pseudo].map(work => attempt(() => lettersOf(work, cards))),
    at: works.map(work => Math.max(0, ...lettersOf(work, cards).map(letter => Date.parse(letter.t) || 0)))});
}
function oldWay(home) {
  const entries = readLedger(home), inputs = createTreeInputCache()(entries);
  return compute(home, {slim: {entries: inputs.entries}, slimEntries: entries, watchEntries: entries, alerts: entries,
    activity: entries, hierarchyPath: activeHierarchyPath(entries),
    waitingCount: countWaitingReplies(mailboxLetters(entries)),
    lettersOf: (work, cards) => createWorkLettersReader(entries, cards)(work)});
}
function newWay(home, ledger = createWallLedger(home, {now: () => NOW})) {
  const prepared = ledger.prepare();
  assert.equal(prepared.transient, undefined, '상태표 경로로 읽어야 한다');
  const facts = prepared.facts;
  return {facts, value: compute(home, {...facts, lettersOf: facts.workLetters})};
}

test('[1b-2] 상태표 사실로 계산한 화면 재료는 옛 전체 배열과 같고, 증분 판독기를 올리지 않는다', () => {
  resetIncremental();resetSlimInputs();
  const home = makeHome();
  fill(home);
  const fresh = newWay(home);
  assert.equal(incrementalInfo(home), null);
  assert.ok(Object.values(incrementalCounts()).every(count => count === 0), JSON.stringify(incrementalCounts()));
  const old = oldWay(home);
  for (const key of Object.keys(old)) assert.deepEqual(fresh.value[key], old[key], key);
  // 고정물이 실제로 경계를 지나는지 확인한다(빈 값끼리 같은 것이 아니다).
  const monitoring = old.center.monitoring;
  assert.equal(monitoring.cycle.state, 'ok');
  assert.equal(monitoring.configuration.state, 'matched');
  assert.ok(monitoring.cycle.gaps.length >= 2, '24시간 창 안 공백');
  assert.ok(monitoring.boards.some(board => board.recentAlerts?.length === 3), '이름별 최근 경보 3건');
  assert.ok(monitoring.boards.some(board => board.aiActivity.some(row => row.requests > 0)));
  assert.ok(old.lineage[0].length >= 2, '계보 사슬');
  assert.ok(old.letters.some(list => list.length >= 4), '업무 우편');
  assert.ok(old.waitingCount >= 2);
  assert.ok(Object.keys(old.activity).length >= 2);
  // 사실 배열은 원장 전체보다 작고 큰 칸이 없다.
  const all = readLedger(home);
  assert.ok(fresh.facts.watchEntries.length < all.length);
  assert.ok(fresh.facts.watchEntries.every(entry => !('parents' in entry) || entry.kind === 'watch-ai-report'));
});

// 화면 수집 전체: 같은 홈을 옛 경로(원장 배열을 읽은 snapshot)와 새 경로(상태표 사실 snapshot)로 수집해 화면 창구 응답을 견준다.
const {createWallSnapshotLoader, loadWallSnapshot} = await import('../src/commands/tree-wall.mjs');
const {readSnapshotData} = await import('../src/wall.mjs');
const {dashboardData} = await import('../src/dashboard-api.mjs');
const {storageSnapshot} = await import('../src/storage.mjs');
const {wallCache} = await import('../src/wall-snapshot-cache.mjs');
const {floor} = await import('../src/floor.mjs');

// 수집 시각처럼 수집마다 달라지는 값만 뺀다.
const VOLATILE = /^(collectedAt|checkedAt|ageMs|generatedAt|runtime)$/;
const stable = value => JSON.parse(JSON.stringify(value, (key, item) => (VOLATILE.test(key) ? undefined : item)));
function routesOf(home, {a, c, w1, w2}) {
  const q = encodeURIComponent;
  return ['summary', 'status', `status?super=${q(SUPER)}`, 'workspace', 'workspace?collection=work',
    'workspace?collection=executions', 'kanban', 'worktime', 'sessions', 'runs', 'flow-unconfirmed',
    `detail?card=${q(`work:${w1}`)}`, `detail?card=${q(`work:${w2}`)}`, `detail?card=${q(a)}`, `detail?card=${q(c)}`];
}
const respond = (snapshot, routes) => Object.fromEntries(routes.map(route => {
  try { return [route, stable(dashboardData(snapshot, new URL(`http://x/api/dashboard/${route}`)))]; }
  catch (error) { return [route, `오류:${error.message}`]; }
}));
function collectBoth(home) {
  process.env.KADAN_HOME = home;
  const loader = createWallSnapshotLoader(null, {summaryBodies: true});
  const fresh = loader.build(readSnapshotData(loader, home));
  const old = loader.build(storageSnapshot(home, () => loader.read()));
  fresh.home = old.home = home;
  // 맥 자원·프로세스 측정은 원장과 무관하고 수집마다 다르다. 같은 측정값으로 맞춘다.
  for (const key of ['resources', 'resourceError', 'processes']) old[key] = fresh[key];
  return {fresh, old};
}

test('[1b-2] 화면 수집: 상태표 사실 snapshot의 전 화면 응답이 원장 배열 snapshot과 같고 원장 배열을 들지 않는다',
  () => {
    resetIncremental();resetSlimInputs();wallCache.clear();
    const home = makeHome(), keys = fill(home);
    const list = floor.list;
    floor.list = () => [{session: `kadan-${GA}`, alive: true, pid: 200}];
    try {
      const {fresh, old} = collectBoth(home);
      assert.ok(fresh.ledger, '새 경로는 상태표 사실을 든다');
      assert.equal(fresh.entries, undefined, '새 경로 snapshot에는 원장 배열이 없다');
      assert.equal(fresh.ledgerState, null);
      assert.ok(Array.isArray(old.entries) && !old.ledger, '옛 경로는 원장 배열');
      assert.equal(fresh.ledgerLines, old.entries.length);
      const routes = routesOf(home, keys), now = respond(fresh, routes), before = respond(old, routes);
      for (const route of routes) assert.deepEqual(now[route], before[route], route);
      assert.deepEqual(routes.filter(route => typeof now[route] === 'string').map(route => [route, now[route]]), [],
        '모든 창구가 실제로 답한다');
      // 감시 개요는 지금 시각(24시간 창)에 달려 두 수집의 값이 ms 단위로 다르다. 고정 시각 대조는 위 시험이 한다.
      const noWatch = value => JSON.parse(JSON.stringify(value, (key, item) => (key === 'monitoring' ? undefined : item)));
      assert.deepEqual(noWatch(stable(fresh.center)), noWatch(stable(old.center)));
      assert.deepEqual(fresh.center.monitoring.boards.map(board => [board.name, board.state, board.roles]),
        old.center.monitoring.boards.map(board => [board.name, board.state, board.roles]));
      assert.deepEqual(stable(fresh.tree), stable(old.tree));
      assert.equal(incrementalInfo(home), null);
      assert.ok(Object.values(incrementalCounts()).every(count => count === 0), JSON.stringify(incrementalCounts()));
    } finally { floor.list = list; }
  });
