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
const {createWallServer} = await import('../src/wall.mjs');
const {createDashboardReaders} = await import('../src/commands/tree-wall.mjs');
const {createDashboardLedgerReader} = await import('../src/dashboard-ledger-reader.mjs');
const {DatabaseSync} = await import('node:sqlite');
const {ledgerViewPath} = await import('../src/ledger-view-store.mjs');
const {withLedgerView} = await import('../src/ledger-view.mjs');
const {storagePath} = await import('../src/storage.mjs');
const {withDashState, applyDashState, DASH_STATE_VERSION} = await import('../src/dashboard-state-store.mjs');
const {spawn, execFileSync} = await import('node:child_process');
const {once} = await import('node:events');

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
function collectBoth(home, loader = createWallSnapshotLoader(null, {summaryBodies: true})) {
  process.env.KADAN_HOME = home;
  const fresh = loader.build(readSnapshotData(loader, home));
  const plain = createWallSnapshotLoader(null, {summaryBodies: true});
  const old = plain.build(storageSnapshot(home, () => plain.read()));
  fresh.home = old.home = home;
  // 맥 자원·프로세스 측정은 원장과 무관하고 수집마다 다르다. 같은 측정값으로 맞춘다.
  for (const key of ['resources', 'resourceError', 'processes']) old[key] = fresh[key];
  return {fresh, old};
}
// 시험 한 건의 준비: 고정물·세션 목록 고정·시각 고정(두 수집이 같은 "지금"을 보게 한다 — 감시 개요까지 값이 같아야 한다).
function stage(t, {frozen = true} = {}) {
  resetIncremental();resetSlimInputs();wallCache.clear();
  const home = makeHome(), keys = fill(home);
  const list = floor.list;
  floor.list = () => [{session: `kadan-${GA}`, alive: true, pid: 200}];
  t.after(() => { floor.list = list; });
  t.mock.timers.reset();
  if (frozen) t.mock.timers.enable({apis: ['Date'], now: Date.now() + 1000});
  return {home, keys};
}
// 같은 홈을 새 경로(2단계 읽기)와 옛 경로(원장 배열)로 수집해 전 화면 응답·카드 센터·트리를 견준다.
// facts: 새 경로가 상태표 사실로 답해야 하면 true, 폴백(원장 한 번 읽기)이어야 하면 false.
function sameScreens(home, keys, {facts = true, label = '', loader} = {}) {
  const {fresh, old} = collectBoth(home, loader);
  assert.equal(Boolean(fresh.ledger), facts, `${label} 상태표 사실 경로 여부`);
  assert.equal(Array.isArray(fresh.entries), !facts, `${label} 원장 배열 유무`);
  assert.equal(fresh.ledgerLines, old.ledgerLines, `${label} 줄 수`);
  const routes = routesOf(home, keys), now = respond(fresh, routes), before = respond(old, routes);
  for (const route of routes) assert.deepEqual(now[route], before[route], `${label} ${route}`);
  assert.deepEqual(stable(fresh.center), stable(old.center), `${label} center`);
  assert.deepEqual(stable(fresh.tree), stable(old.tree), `${label} tree`);
  return {fresh, old, now, routes};
}
const noIncremental = home => {
  assert.equal(incrementalInfo(home), null, '원장 증분 판독기가 올라가지 않는다');
  assert.ok(Object.values(incrementalCounts()).every(count => count === 0), JSON.stringify(incrementalCounts()));
};
const answered = ({now, routes}) => assert.deepEqual(
  routes.filter(route => typeof now[route] === 'string').map(route => [route, now[route]]), [], '모든 창구가 답한다');

test('[1b-2] 화면 수집: 상태표 사실 snapshot의 전 화면 응답이 원장 배열 snapshot과 같고 원장 배열을 들지 않는다', t => {
  const {home, keys} = stage(t);
  const result = sameScreens(home, keys);
  answered(result);
  const {fresh, old} = result;
  assert.equal(fresh.ledgerState, null);
  assert.ok(Array.isArray(old.entries) && !old.ledger, '옛 경로는 원장 배열');
  assert.ok(fresh.center.monitoring.boards.length >= 1 && fresh.center.monitoring.cycle.gaps.length >= 2);
  // 옛 HTML 화면용 사본: 원장을 한 번 읽어 얹고, 수집 결과 자체에는 남기지 않는다.
  const page = fresh.withEntries();
  assert.notEqual(page, fresh);
  assert.deepEqual(page.entries, readLedger(home));
  assert.ok(Array.isArray(page.mailbox));
  assert.equal(fresh.entries, undefined);assert.equal(fresh.mailbox, null);
  assert.equal(old.withEntries(), old, '원장 배열을 든 snapshot은 그대로 쓴다');
  noIncremental(home);
});

test('[1b-2] 꼬리 증분: 사건이 하나씩 붙을 때마다 전 화면 응답이 옛 경로와 같다', t => {
  const {home, keys} = stage(t);
  sameScreens(home, keys, {label: '처음'});
  const at = () => new Date().toISOString();
  const tail = [
    {kind: 'send', mailId: 'tail-1', transport: 'mailbox', role: NA, by: SUP, workKey: keys.w2, expectReply: true},
    {kind: 'send', mailId: 'tail-2', transport: 'mailbox', role: SUP, by: NA, replyTo: 'tail-1', replyFinal: true,
      workKey: keys.w2},
    {kind: 'send', role: DA, by: SUP, taskId: keys.b},
    {kind: 'done', role: DA, by: DA, taskId: keys.b, result: 'ok'},
    {kind: 'alert', id: 'tail-alert', role: GA, recipient: SUP, level: 'warn', text: '꼬리 경보'},
    {kind: 'watch-cycle', by: 'watch', pid: WATCH_PID, ok: true, judge: true, intervalMs: 5000, profile: 'p'},
    {kind: 'watch-ai-request', role: NA, source: 'stall', by: 'watch'},
    {kind: 'watch-ai-call', role: NA, source: 'stall', by: 'watch', reason: '꼬리'},
    {kind: 'ping', role: DA, by: DA},
    {kind: 'autopilot', phase: 'off', by: '사람'},
    {kind: 'stop', role: DA, session: `kadan-${DA}`, by: '사람'},
    {kind: 'start', role: DA, session: `kadan-${DA}`, cmd: 'claude', panePid: 301, conversationMode: 'new'},
    {kind: 'handover', phase: 'transferred', handoverId: 'h-tail', from: NA, to: DA, taskIds: [keys.c]},
    {kind: 'handover', phase: 'complete', handoverId: 'h-tail', from: NA, to: DA},
  ];
  let slimBefore = null;
  for (const [index, entry] of tail.entries()) {
    t.mock.timers.tick(1000);
    appendLedger({...entry, t: at()}, home);
    const {fresh} = sameScreens(home, keys, {label: `꼬리 ${index} ${entry.kind}`});
    // 감시 주기만 붙은 수집은 슬림 입력(트리·카드 센터 재료)이 같은 배열이다(역할이 든 감시 호출은 활동 시각을 바꾼다).
    if (entry.kind === 'watch-cycle') {
      assert.equal(fresh.ledger.slimEntries, slimBefore, `${entry.kind}: 슬림 입력 재사용`);
    }
    slimBefore = fresh.ledger.slimEntries;
  }
  // 사건 없는 다음 수집: 사실 배열이 모두 같은 객체다(그 배열을 열쇠로 쓰는 계산 기억이 유지된다).
  const a = collectBoth(home).fresh.ledger, b = collectBoth(home).fresh.ledger;
  for (const name of ['slimEntries', 'watchEntries', 'alerts', 'activity', 'sends']) {
    assert.equal(b[name], a[name], name);
  }
  noIncremental(home);
});

// 12-25 F12: 해결된 경보는 기억(facts.alerts)에 남기지 않는다. 화면 응답은 원장 배열로 계산한 옛 경로와 계속 같다.
test('F12 해결된 경보는 현황 기억에서 빠지고, 닫힘·다시 열림이 바로 다음 수집에 보인다', t => {
  const {home, keys} = stage(t);
  const loader = createWallSnapshotLoader(null, {summaryBodies: true});
  const collect = label => {
    const {fresh, now} = sameScreens(home, keys, {label, loader});
    const held = fresh.ledger.alerts;
    assert.deepEqual(held.filter(entry => entry.resolved === true).map(entry => entry.id), [], `${label}: 해결된 경보 없음`);
    return {held: held.map(entry => entry.id).sort(), shown: now.status.alerts.items.map(item => item.id).sort()};
  };
  const alert = (id, extra = {}) => {
    t.mock.timers.tick(1000);
    appendLedger({kind: 'alert', id, alertKind: '멈춤', by: 'watch', role: GA, recipient: SUP,
      t: new Date().toISOString(), ...extra}, home);
  };
  const base = collect('처음'); // 고정물의 al-1은 처음부터 해결돼 있다
  assert.ok(!base.held.includes('al-1') && base.held.includes('al-2'));
  alert('al-2', {resolved: true});
  const closed = collect('해결 직후');
  assert.ok(!closed.shown.includes('al-2') && !closed.held.includes('al-2'), '첫 수집에서 닫힌다');
  assert.equal(closed.held.length, base.held.length - 1);
  alert('al-2');
  const reopened = collect('다시 열림');
  assert.ok(reopened.shown.includes('al-2'), '같은 ID가 다시 열리면 다시 보인다');
  assert.deepEqual(reopened.held, base.held);
  noIncremental(home);
});

// TODO-996: 처음 읽을 때도 해결된 경보를 잠깐이라도 경보 기억에 넣지 않는다(지난 경보 수만큼 메모리가 튀지 않게).
test('TODO-996 처음 읽기는 해결된 경보를 어떤 Map에도 넣지 않고, 열린 경보는 처음 본 순서와 마지막 사건을 지킨다', t => {
  const {home} = stage(t);
  const alert = (id, extra = {}) => {
    t.mock.timers.tick(1000);
    appendLedger({kind: 'alert', id, alertKind: '멈춤', by: 'watch', role: GA, recipient: SUP,
      t: new Date().toISOString(), ...extra}, home);
  };
  for (const id of ['z-1', 'm-2', 'a-3', 'k-4']) alert(id);
  alert('m-2', {resolved: true});alert('z-1', {level: 'WARN'});alert('k-4', {resolved: true});alert('k-4');
  const put = Map.prototype.set, resolvedPuts = [];
  t.mock.method(Map.prototype, 'set', function (key, value) {
    if (value?.kind === 'alert' && value.resolved === true && value.id === key) resolvedPuts.push(key);
    return put.call(this, key, value);
  });
  const {alerts} = createWallLedger(home).prepare().facts;
  Map.prototype.set.mock.restore();
  const mine = alerts.filter(entry => ['z-1', 'm-2', 'a-3', 'k-4'].includes(entry.id));
  assert.deepEqual(mine.map(entry => [entry.id, entry.level ?? null]), [['z-1', 'WARN'], ['a-3', null], ['k-4', null]]);
  assert.deepEqual(resolvedPuts, []);
});

test('[1b-2] 역할 활동 그래프: 60분 경계와 문자열 아닌 시각', t => {
  const {home, keys} = stage(t);
  const now = Date.now();
  for (const [index, ms] of [59 * MIN, 60 * MIN - 1, 60 * MIN, 60 * MIN + 1, 64 * MIN, 66 * MIN, 3 * HOUR].entries()) {
    appendLedger({kind: 'ping', role: `demo-경계-${index % 3}`, by: GA, t: new Date(now - ms).toISOString()}, home);
  }
  const first = sameScreens(home, keys, {label: '경계'});
  assert.ok(Object.keys(first.now.status.activity).some(role => role.startsWith('demo-경계')));
  // 시간이 흘러 60분 창 밖으로 밀린 사건은 빠진다(옛 경로와 같은 값).
  for (const minutes of [1, 4, 30, 61]) {
    t.mock.timers.tick(minutes * MIN);
    sameScreens(home, keys, {label: `${minutes}분 뒤`});
  }
  // 문자열이 아닌 시각은 날짜 색인에 없어 상태표 경로를 쓰지 않는다(옛 계산으로 같은 값).
  appendLedger({kind: 'ping', role: 'demo-숫자', by: GA, t: Date.now() - MIN}, home);
  sameScreens(home, keys, {facts: false, label: '숫자 시각'});
  noIncremental(home);
});

test('[1b-2] 서버 전 패널: 요약·오늘·역할·현황·작업 공간·상세·칸반·운영 흐름·옛 HTML을 부른 뒤에도 증분 판독기가 없다',
  async t => {
    const {home, keys} = stage(t, {frozen: false});
    process.env.KADAN_HOME = home;
    const readers = createDashboardReaders(home, {listSessions: () => []});
    const server = createWallServer(createWallSnapshotLoader(null, {summaryBodies: true}), {home, cacheSec: 0,
      loadSummary: readers.loadSummary, loadPresets: readers.loadPresets, loadToday: readers.loadToday,
      loadSleeping: readers.loadSleeping, loadRoles: readers.loadRoles, loadMail: readers.loadMail,
      loadLedger: createDashboardLedgerReader(home),
      loadListSnapshot: createWallSnapshotLoader(null, {listOnly: true, summaryBodies: true})});
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const port = server.address().port, q = encodeURIComponent;
    assert.notEqual(port, 8790);
    const api = ['summary', 'today?scope=all', `today-work?work=${q(keys.w1)}`, 'roles', 'sleeping', 'presets',
      'status', `status?super=${q(SUPER)}`, 'workspace', 'workspace?collection=work&state=all',
      'workspace?collection=executions&state=all', `detail?card=${q(`work:${keys.w1}`)}`, `detail?card=${q(keys.a)}`,
      'kanban', 'worktime', 'sessions', 'runs', 'mail', 'ledger'].map(route => `/api/dashboard/${route}`);
    const others = ['/api/cards', '/api/operations-flow', `/api/operations-flow?work=${q(keys.w1)}`];
    for (let round = 0; round < 2; round++) {
      for (const route of [...api, ...others]) {
        const response = await fetch(`http://127.0.0.1:${port}${route}`, {headers: {accept: 'application/json'}});
        const text = await response.text();
        assert.equal(response.status, 200, `${route}: ${text.slice(0, 200)}`);
        JSON.parse(text);
      }
      noIncremental(home);
    }
    const lines = readLedger(home).length;
    for (const route of ['/', '/?legacy=1']) {
      const response = await fetch(`http://127.0.0.1:${port}${route}`, {headers: {accept: 'text/html'}});
      const html = await response.text();
      assert.equal(response.status, 200, `${route}: ${html.slice(0, 200)}`);
      assert.match(html, /<html|<!doctype/i);
      if (route === '/?legacy=1') assert.ok(html.includes(`${lines}줄`), '옛 화면은 원장 줄 수를 그린다');
    }
    // HTML 요청 뒤에도 증분 판독기는 없고, 다음 JSON 응답도 그대로 답한다.
    noIncremental(home);
    const again = await fetch(`http://127.0.0.1:${port}/api/dashboard/status`);
    assert.equal(again.status, 200);await again.text();
    noIncremental(home);
  });

test('[1b-2] 잠금 순서: 원본 snapshot 안에서 조회 캐시 잠금을 잡지 않는다', t => {
  const {home, keys} = stage(t);
  const exec = DatabaseSync.prototype.exec, attempts = [];
  let source = 0;
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql, ...rest) {
    const result = exec.call(this, sql, ...rest);
    if (this.location() === storagePath(home)) {
      if (sql === 'BEGIN') source++;
      if (sql === 'COMMIT' || sql === 'ROLLBACK') source--;
    }
    return result;
  });
  const prepareLock = DatabaseSync.prototype.exec;
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql, ...rest) {
    if (sql === 'BEGIN IMMEDIATE' && this.location() === ledgerViewPath(home)) attempts.push(source);
    return prepareLock.call(this, sql, ...rest);
  });
  const {fresh, routes} = sameScreens(home, keys);
  // 상세의 업무 우편(지연 읽기)도 요청 처리 중 — 원본 snapshot 밖 — 에 캐시 잠금을 잡는다.
  respond(fresh, routes);
  assert.ok(attempts.length >= 1, '캐시 잠금을 실제로 잡았다');
  assert.deepEqual(attempts.filter(open => open !== 0), [], '원본 snapshot이 열린 채 캐시 잠금을 시도하지 않는다');
});

test('[1b-2] 조회 캐시 폴더 쓰기 금지(chmod 0500)·잠금 실패·저장 확정 실패면 옛 계산으로 같은 답, 회복 뒤 다시 사실 경로', t => {
  const {home, keys} = stage(t);
  const base = sameScreens(home, keys, {label: '기준'});
  // (1) 폴더 쓰기 금지: 새 사건을 캐시에 적용할 수 없다.
  appendLedger({kind: 'ping', role: 'demo-마', by: GA, t: new Date().toISOString()}, home);
  const cache = path.join(home, '.cache');
  fs.chmodSync(cache, 0o500);
  try { sameScreens(home, keys, {facts: false, label: 'chmod 0500'}); } finally { fs.chmodSync(cache, 0o700); }
  sameScreens(home, keys, {label: 'chmod 회복'});
  // (2) 캐시 쓰기 잠금·저장 확정이 던진다.
  for (const sql of ['BEGIN IMMEDIATE', 'COMMIT']) {
    const exec = DatabaseSync.prototype.exec;
    const mock = t.mock.method(DatabaseSync.prototype, 'exec', function (text, ...rest) {
      if (this.location() === ledgerViewPath(home) && text === sql) throw new Error(`시험 ${sql} 실패`);
      return exec.call(this, text, ...rest);
    });
    appendLedger({kind: 'ping', role: 'demo-바', by: GA, t: new Date().toISOString()}, home);
    try { sameScreens(home, keys, {facts: false, label: sql}); } finally { mock.mock.restore(); }
    const after = sameScreens(home, keys, {label: `${sql} 회복`});
    assert.equal(after.fresh.ledgerLines, readLedger(home).length);
  }
  assert.ok(base.fresh.ledger);
  noIncremental(home);
});

test('[1b-2] 다른 연결이 캐시 쓰기 잠금을 쥐고 있으면 기다렸다가 상태표 사실로 답한다(BEGIN IMMEDIATE 대기)', async t => {
  const {home, keys} = stage(t);
  sameScreens(home, keys, {label: '기준'});
  appendLedger({kind: 'ping', role: 'demo-사', by: GA, t: new Date().toISOString()}, home);
  const holder = spawn(process.execPath, ['-e', `
    const {DatabaseSync} = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1]);
    db.exec('PRAGMA busy_timeout=5000');db.exec('BEGIN IMMEDIATE');console.log('locked');
    setTimeout(() => { db.exec('ROLLBACK');db.close(); }, 700);`, ledgerViewPath(home)],
  {stdio: ['ignore', 'pipe', 'inherit']});
  t.after(() => holder.kill());
  await once(holder.stdout, 'data');
  const started = performance.now();
  const loader = createWallSnapshotLoader(null, {summaryBodies: true});
  const fresh = loader.build(readSnapshotData(loader, home));
  const waited = performance.now() - started;
  assert.ok(fresh.ledger, '기다린 뒤 상태표 사실 경로');
  assert.ok(waited >= 300, `잠금을 기다렸다: ${Math.round(waited)}ms`);
  assert.equal(fresh.ledgerLines, readLedger(home).length);
  if (holder.exitCode === null) await once(holder, 'exit');
  noIncremental(home);
});

test('[1b-2] 우편 상태 읽기가 SAVEPOINT 안에서 던지면 되돌리고 옛 계산으로 같은 답이다(답 대기·업무 우편)', t => {
  const {home, keys} = stage(t);
  sameScreens(home, keys, {label: '기준'});
  const failIn = name => {
    const exec = DatabaseSync.prototype.exec, prepare = DatabaseSync.prototype.prepare;
    let inside = false, thrown = 0;
    const a = t.mock.method(DatabaseSync.prototype, 'exec', function (sql, ...rest) {
      if (this.location() === ledgerViewPath(home)) {
        if (sql === `SAVEPOINT ${name}`) inside = true;
        if (sql.startsWith(`ROLLBACK TO SAVEPOINT ${name}`) || sql === `RELEASE SAVEPOINT ${name}`) inside = false;
      }
      return exec.call(this, sql, ...rest);
    });
    const b = t.mock.method(DatabaseSync.prototype, 'prepare', function (sql, ...rest) {
      if (inside && this.location() === ledgerViewPath(home)) { thrown++;throw new Error(`시험 ${name} 실패`); }
      return prepare.call(this, sql, ...rest);
    });
    return {restore: () => { a.mock.restore();b.mock.restore(); }, thrown: () => thrown};
  };
  // (1) 답 대기 우편: 새 질문이 와 우편 상태를 다시 읽어야 할 때 실패한다.
  appendLedger({kind: 'send', mailId: 'q-new', transport: 'mailbox', role: NA, by: SUP, expectReply: true,
    workKey: keys.w1, t: new Date().toISOString()}, home);
  let failure = failIn('wall_mail');
  try { sameScreens(home, keys, {facts: false, label: '답 대기 우편 실패'}); } finally { failure.restore(); }
  assert.ok(failure.thrown() >= 1, '주입한 실패가 실제로 났다');
  const recovered = sameScreens(home, keys, {label: '답 대기 우편 회복'});
  assert.equal(recovered.now.summary.waiting, countWaitingReplies(mailboxLetters(readLedger(home))));
  // (2) 업무 우편(상세의 지연 읽기): 그 요청만 원장을 한 번 읽어 같은 답을 낸다.
  appendLedger({kind: 'send', mailId: 'detail-new', transport: 'mailbox', role: NA, by: SUP, workKey: keys.w1}, home);
  const {fresh, old} = collectBoth(home);
  const detail = `detail?card=${encodeURIComponent(`work:${keys.w1}`)}`;
  failure = failIn('wall_letters');
  let failed;
  try { failed = respond(fresh, [detail])[detail]; } finally { failure.restore(); }
  assert.ok(failure.thrown() >= 1, '주입한 실패가 실제로 났다');
  assert.deepEqual(failed, respond(old, [detail])[detail]);
  assert.ok(failed.mailTotal >= 3 || failed.work?.mailTotal >= 3 || JSON.stringify(failed).includes('q-new'));
  // 실패 뒤에도 우편 상태표는 온전하다: 다음 수집이 사실 경로로 같은 답을 낸다.
  sameScreens(home, keys, {label: '업무 우편 회복'});
  noIncremental(home);
});

test('[1b-2] 준비 뒤 원본이 3번 연달아 바뀌면 캐시 잠금 안에서 한 번에 읽어 같은 답이다', t => {
  const {home, keys} = stage(t);
  sameScreens(home, keys, {label: '기준'});
  const loader = createWallSnapshotLoader(null, {summaryBodies: true});
  let prepares = 0, locked = 0;
  const racing = {...loader,
    prepare() {
      const pre = loader.prepare();
      prepares++;
      appendLedger({kind: 'ping', role: `demo-경합-${prepares}`, by: GA, t: new Date().toISOString()}, home);
      return pre;
    },
    readLocked() { locked++;return loader.readLocked(); }};
  const {fresh} = sameScreens(home, keys, {label: '3번 어긋남', loader: racing});
  assert.equal(prepares, 3);assert.equal(locked, 1);
  assert.equal(fresh.ledgerLines, readLedger(home).length, '세 번째 뒤 사건까지 본다');
  // 한 번만 어긋나면 두 번째 시도에서 사실 경로로 끝난다(잠금 안 읽기 없음).
  prepares = 0;locked = 0;
  const once2 = {...loader,
    prepare() {
      const pre = loader.prepare();
      if (prepares++ === 0) appendLedger({kind: 'ping', role: 'demo-한번', by: GA, t: new Date().toISOString()}, home);
      return pre;
    },
    readLocked() { locked++;return loader.readLocked(); }};
  sameScreens(home, keys, {label: '1번 어긋남', loader: once2});
  assert.equal(prepares, 2);assert.equal(locked, 0);
  noIncremental(home);
});

test('[1b-2] 판 3·4·5·6 파일 승급·판이 다른 서버와 번갈아 열기·옛 감시기 공존에서도 같은 답이다', t => {
  const {home, keys} = stage(t);
  sameScreens(home, keys, {label: '기준'});
  const metaOf = () => {
    const db = new DatabaseSync(ledgerViewPath(home), {readOnly: true});
    try { return JSON.parse(db.prepare('SELECT value FROM dash_state_meta WHERE id=1').get().value); }
    finally { db.close(); }
  };
  const downgrade = (version, {dropNew}) => {
    const db = new DatabaseSync(ledgerViewPath(home));
    try {
      if (dropNew && version < 5) db.exec('DROP TABLE dash_session_launch');
      if (dropNew && version < 4) db.exec('DROP TABLE dash_watch_alerts; DROP TABLE dash_send');
      db.prepare('UPDATE dash_state_meta SET value=? WHERE id=1').run(JSON.stringify({...metaOf(), version}));
    } finally { db.close(); }
  };
  assert.equal(metaOf().version, DASH_STATE_VERSION);assert.equal(DASH_STATE_VERSION, 7);
  let build = metaOf().build;
  // (1) 판 3·판 4 파일(그 뒤에 더한 표 없음) → 지금 판으로 다시 만든다.
  // (2) 판 6·5·4·3·2 서버가 다녀간 파일(표는 남고 판만 다름) → 다시 만든다.
  for (const [version, dropNew] of [[6, false], [5, false], [4, true], [4, false], [3, true], [3, false], [2, false], [4, true], [3, true]]) {
    downgrade(version, {dropNew});
    const chunk = () => withLedgerView(home, (db, info, source) => applyDashState(db, info, source, 10));
    const init = chunk();
    assert.deepEqual([init.done, init.applied, metaOf().position], [false, 0, 0]);
    assert.equal(chunk().applied, 10);
    appendLedger({kind: 'ping', role: `demo-판-${version}`, by: GA, t: new Date().toISOString()}, home);
    sameScreens(home, keys, {label: `판 ${version}${dropNew ? ' 표 없음' : ''}`});
    const meta = metaOf();
    assert.equal(meta.version, DASH_STATE_VERSION);
    assert.notEqual(meta.build, build, '상태표를 다시 만들었다');
    build = meta.build;
  }
  // (3) 옛 감시기: 상태표를 모르고 조회 캐시만 앞으로 민다. 다시 만들지 않고 뒤만 따라잡는다.
  for (let i = 0; i < 3; i++) {
    appendLedger({kind: 'watch-cycle', by: 'watch', pid: WATCH_PID, ok: true, t: new Date().toISOString()}, home);
    appendLedger({kind: 'send', mailId: `old-watch-${i}`, transport: 'mailbox', role: GA, by: SUP, workKey: keys.w1,
      t: new Date().toISOString()}, home);
    withLedgerView(home, () => null);
    t.mock.timers.tick(1000);
    sameScreens(home, keys, {label: `옛 감시기 ${i}`});
    assert.equal(metaOf().build, build, '다시 만들지 않는다');
  }
  assert.equal(withDashState(home, view => view.build), build);
  noIncremental(home);
});

test('첫 감시기 PID가 5분 간격으로 5번 보고하면 상태표로 같은 감시 개요를 만든다', () => {
  const home = makeHome();
  const cycle = minutes => appendLedger({kind: 'watch-cycle', pid: WATCH_PID, ok: true, t: ago(minutes * MIN)}, home);
  for (const minutes of [25, 20, 15, 10, 5]) cycle(minutes);
  const reasons = [];
  const reader = createWallLedger(home, {now: () => NOW, log: message => reasons.push(message)});
  const ready = reader.prepare();
  assert.ok(ready.facts && !ready.transient);
  const center = buildCardCenter({cards: [], entries: [], tree: [], runtimeKnown: true, now: NOW});
  const overview = entries => attachWatchOverview(center, entries,
    {works: [], readProcesses: processes, now: NOW});
  assert.deepEqual(overview(ready.facts.watchEntries), overview(readLedger(home)));
  cycle(12);
  assert.equal(reader.prepare().transient, true);
  assert.match(reasons.at(-1), /거꾸로/);
});

test('폴백 현황을 읽고 회복한 뒤에는 원장 배열과 상태가 수거된다', t => {
  const {home} = stage(t);
  execFileSync(process.execPath, ['--expose-gc', 'tests/helpers/wall-fallback-gc.mjs'], {
    env: {...process.env, KADAN_HOME: home}, stdio: 'inherit',
  });
});

test('[1b-2] 손상 원장(null·빈 객체·broken·빈 종류)은 옛 계산으로 내려 같은 답·같은 오류다', t => {
  for (const bad of [null, {}, {broken: true}, {kind: ''}]) {
    const {home, keys} = stage(t);
    sameScreens(home, keys, {label: '기준'});
    appendStream(home, 'ledger.jsonl', bad);
    const {fresh, old} = collectBoth(home);
    assert.equal(fresh.ledger ?? null, null, `${JSON.stringify(bad)}: 상태표 사실을 쓰지 않는다`);
    const routes = routesOf(home, keys);
    const strip = value => JSON.parse(JSON.stringify(value, (key, item) => (key === 'monitoring' ? undefined : item)));
    assert.deepEqual(strip(respond(fresh, routes)), strip(respond(old, routes)), JSON.stringify(bad));
    assert.deepEqual([fresh.error, fresh.centerError], [old.error, old.centerError]);
    noIncremental(home);
  }
});

test('KDN-TODO-1135 마지막 주기였던 줄은 다음 주기가 오면 새로 켠 것처럼 작은 칸만 남는다', () => {
  const home = makeHome();
  const cycle = minutes => appendLedger({kind: 'watch-cycle', pid: WATCH_PID, ok: true, t: ago(minutes * MIN),
    detail: '원문에만 있는 칸'}, home);
  const reader = createWallLedger(home, {now: () => NOW});
  const read = () => reader.prepare().facts.watchEntries.filter(entry => entry.kind === 'watch-cycle');
  // 같은 판독기로 주기가 하나씩 붙을 때마다 읽는다(처음 읽을 때 마지막 주기라 원문으로 들어온다).
  for (const minutes of [25, 20, 15, 10]) { cycle(minutes);read(); }
  const kept = read();
  assert.deepEqual(kept.map(entry => 'detail' in entry), [true, false, false, true], '첫 주기와 마지막 주기만 원문');
  assert.deepEqual(kept.slice(1, 3), [20, 15].map(minutes => ({kind: 'watch-cycle', t: ago(minutes * MIN), pid: WATCH_PID})));
  const fresh = createWallLedger(home, {now: () => NOW}).prepare().facts.watchEntries;
  assert.deepEqual(reader.prepare().facts.watchEntries, fresh, '새로 켠 판독기와 같은 값');
});
