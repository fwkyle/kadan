// PR 1b-1 동등성 대조: 슬림 트리 입력(dashboard-ledger-inputs.mjs)과 대시보드 상태표 판 3으로 계산한 역할 트리·카드 센터·
// 오늘 패널(경보·시스템·잠든 역할·업무 소유)이 옛 원장 배열 경로와 같고, 새 경로는 원장 증분 판독기를 올리지 않는다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {createDatabase, writeStorageMarker, appendStream, databaseIdentity, storagePath, storageVersion}
  from '../src/storage.mjs';
import {incrementalCounts, incrementalInfo, readLedgerIncremental, resetIncremental}
  from '../src/ledger-incremental.mjs';
import {ledgerViewPath} from '../src/ledger-view-store.mjs';
import {DASH_STATE_VERSION, prewarmChunks, prewarmDashState, withDashState} from '../src/dashboard-state-store.mjs';
import {createWallLedger} from '../src/dashboard-wall-ledger.mjs';
import {prewarmSlimInputs, readTreeInputs, resetSlimInputs, slimInputsInfo, slimTree, transientTreeInputs}
  from '../src/dashboard-ledger-inputs.mjs';
import {ledgerStreams} from '../src/ledger-domains.mjs';
import {createTreeInputCache} from '../src/dashboard-tree-inputs.mjs';
import {createDashboardStoreReader} from '../src/dashboard-store-reader.mjs';
import {createDashboardTodayReader} from '../src/dashboard-today.mjs';
import {createDashboardSummaryReader} from '../src/dashboard-summary-reader.mjs';
import {mailWaitingLetters, withMailboxView} from '../src/mail-view.mjs';
import {buildTree} from '../src/cli-tree.mjs';
import {buildCardCenter} from '../src/card-center.mjs';
import {currentProgressReport} from '../src/human-brief.mjs';
import {CardStore} from '../src/card-store.mjs';
import {WorkStore} from '../src/work-store.mjs';

const homes = [];
process.once('exit', () => { for (const dir of homes) fs.rmSync(dir, {recursive: true, force: true}); });
function makeHome() {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-slim-inputs-')));
  createDatabase(home);writeStorageMarker(home, 'sqlite');homes.push(home);
  return home;
}
const repoDir = (home, repo) => {
  const dir = path.join(home, `repo-${repo}`);
  fs.mkdirSync(dir, {recursive: true});
  return dir;
};
const at = n => new Date(Date.now() - (200 - n) * 60000).toISOString();
const SUP = 'demo-감독';
// 트리·카드 센터가 갈라질 수 있는 경계를 모두 담은 원장(카드 주소표 포함).
function fill(home) {
  const cards = new CardStore(home);
  const make = (repo, id, role = 'demo-가') => {
    const card = cards.create({repo, id, repoPath: repoDir(home, repo), title: `실행 ${id}`, body: '# 실행\n\n## 목표\n시험',
      by: '사람'});
    cards.update(card.key, {status: 'assigned', scope: '범위', board: 'board', role, rallyId: `rally-${id}`,
      rallyTitle: '묶음', rallyRound: '1', rallyStep: 'implementation'}, {revision: card.revision, by: SUP,
      note: '배정'});
    return card.key;
  };
  const a = make('demo', 'exec-a'), b = make('demo', 'exec-b');
  make('demo', 'dup');make('other', 'dup');
  const works = new WorkStore(home);
  const work = works.create({key: 'demo/work-a', title: '업무', goal: '목표', scope: '범위', acceptance: '조건', owner: SUP,
    repoPath: repoDir(home, 'demo')}).key;
  works.change(work, 'link', {execution: a, phase: 'implementation', round: 1},
    {revision: works.get(work).revision, by: SUP, note: '시험'});
  // 옛 원문 줄(ledger.jsonl)
  appendStream(home, 'ledger.jsonl', {kind: 'start', role: 'demo-옛', session: 'kadan-demo-옛', t: at(0)});
  appendStream(home, 'ledger.jsonl', {kind: 'send', role: 'demo-옛', taskId: 'old-1', t: at(1)});
  for (const role of ['demo-가', 'demo-나', 'demo-다']) {
    appendLedger({kind: 'start', role, session: `kadan-${role}`, model: 'opus', harness: 'claude', window: 'w',
      cmd: 'claude', t: at(2)}, home);
  }
  appendLedger({kind: 'start', role: 'demo-가', session: 'kadan-demo-가', reuseOf: 'x', t: at(3)}, home);
  appendLedger({kind: 'plan', board: 'demo', taskId: b, title: '계획 B', about: '판', by: SUP, t: at(4)}, home);
  appendLedger({kind: 'plan', board: 'demo', taskId: 'plan-only', title: '계획만', by: SUP, t: at(4)}, home);
  // 짧은 ID 별칭, 모호한 충돌, 첫 완료만, 완료 뒤 재발령
  appendLedger({kind: 'send', role: 'demo-가', by: SUP, taskId: 'exec-a', preview: '긴 본문'.repeat(50), t: at(5)}, home);
  appendLedger({kind: 'send', role: 'demo-가', by: SUP, taskId: 'dup', t: at(6)}, home);
  appendLedger({kind: 'done', role: 'demo-가', by: 'demo-가', taskId: a, result: 'ok', t: at(7)}, home);
  appendLedger({kind: 'done', role: 'demo-가', by: 'demo-가', taskId: a, result: 'failed', t: at(8)}, home);
  appendLedger({kind: 'send', role: 'demo-가', by: SUP, taskId: a, executionKey: 'run-2', t: at(9)}, home);
  // 인계 사슬 가→나→다, 인계 앞뒤 발령·완료
  appendLedger({kind: 'handover', phase: 'transferred', handoverId: 'h-1', from: 'demo-가', to: 'demo-나',
    taskIds: [a], t: at(10)}, home);
  appendLedger({kind: 'handover', phase: 'requested', handoverId: 'h-x', from: 'demo-나', to: 'demo-다',
    t: at(10)}, home);
  appendLedger({kind: 'send', role: 'demo-나', by: SUP, taskId: a, t: at(11)}, home);
  appendLedger({kind: 'handover', phase: 'transferred', handoverId: 'h-2', from: 'demo-나', to: 'demo-다',
    taskIds: [a], t: at(12)}, home);
  appendLedger({kind: 'done', role: 'demo-다', by: 'demo-다', taskId: a, result: 'ok', t: at(13)}, home);
  // 우편 경유 발령, 작업 없는 발령, 역할만·세션만, 감시 호출
  appendLedger({kind: 'send', transport: 'mailbox', role: 'demo-다', by: SUP, taskId: b, t: at(14)}, home);
  appendLedger({kind: 'send', mailId: 'm-1', role: 'demo-라', by: SUP, t: at(15)}, home);
  appendLedger({kind: 'send', mailId: 'm-2', role: 'demo-라', by: SUP, t: at(16)}, home);
  appendLedger({kind: 'watch-ai-call', role: 'demo-라', taskId: b, t: at(17)}, home);
  appendLedger({kind: 'mail-read', role: 'demo-마', by: 'demo-마', t: at(18)}, home);
  appendLedger({kind: 'ping', session: 'kadan-demo-바', t: at(19)}, home);
  appendLedger({kind: 'ping', session: 'custom-sess', t: at(20)}, home);
  appendLedger({kind: 'ping', role: 'demo-마', t: at(30)}, home);
  appendLedger({kind: 'ping', role: 'demo-마', t: at(25)}, home);
  // 경보(같은 id 마지막), 시스템, 잠든 역할
  const alert = {kind: 'alert', alertKind: '멈춤', by: 'watch', role: 'demo-가'};
  appendLedger({...alert, id: 'al-1', t: at(21)}, home);
  appendLedger({...alert, id: 'al-2', t: at(22)}, home);
  appendLedger({...alert, id: 'al-1', role: 'demo-다', t: at(23)}, home);
  appendLedger({kind: 'autopilot', phase: 'on', by: '사람', t: at(24)}, home);
  appendLedger({kind: 'watch-cycle', by: 'watch', ok: true, t: at(26)}, home);
  appendLedger({kind: 'stop', role: 'demo-나', session: 'kadan-demo-나', by: '사람', sleep: true, conversation: 'c',
    t: at(27)}, home);
  appendLedger({kind: 'send', mailId: 'q-1', role: 'demo-나', by: SUP, expectReply: true, t: at(28)}, home);
  return {a, b, work};
}
const alive = {'kadan-demo-가': {session: 'kadan-demo-가', alive: true, pid: 1}};
const cardsOf = home => createDashboardStoreReader(home, 'cards', {facts: true}).readRows();
function oldWay(home) {
  const cards = cardsOf(home), entries = createTreeInputCache()(readLedger(home)).entries;
  const tree = buildTree(entries, alive, cards);
  return {tree, center: buildCardCenter({cards, entries, tree, now: Date.parse(at(199))})};
}
function newWay(home) {
  const cards = cardsOf(home), inputs = readTreeInputs(home);
  const tree = slimTree(inputs, alive, cards);
  return {tree, center: buildCardCenter({cards, entries: inputs.entries, tree, now: Date.parse(at(199))})};
}
const sessions = () => [{session: 'kadan-demo-가', alive: true, pid: 1}];
const noTime = ({collectedAt, ...rest}) => JSON.parse(JSON.stringify(rest));
function todayPair(home, extra = {}) {
  const old = createDashboardTodayReader(home, {readEntries: () => readLedgerIncremental(home),
    listSessions: sessions});
  const now = createDashboardTodayReader(home, {listSessions: sessions, ...extra});
  return {old, now};
}
const url = new URL('http://localhost/api/dashboard/today?scope=all');
const workUrl = work => new URL(`http://localhost/api/dashboard/today-work?work=${encodeURIComponent(work)}`);
const outcome = fn => { try { return fn(); } catch (error) { return {error: error.message}; } };
function sameToday(home, pair, work) {
  const project = new URL(`http://localhost/api/dashboard/today?project=${encodeURIComponent(repoDir(home, 'demo'))}`);
  assert.deepEqual(outcome(() => noTime(pair.now(project))), outcome(() => noTime(pair.old(project))));
  assert.deepEqual(outcome(() => noTime(pair.now(url))), outcome(() => noTime(pair.old(url))));
  assert.deepEqual(outcome(() => noTime(pair.now.work(workUrl(work)))),
    outcome(() => noTime(pair.old.work(workUrl(work)))));
}

test('[1b-1] 슬림 트리 입력의 역할 트리·카드 센터는 옛 전체 배열과 같고, 증분 판독기를 올리지 않는다', () => {
  resetIncremental();resetSlimInputs();
  const home = makeHome();
  fill(home);
  const fresh = newWay(home);
  assert.equal(incrementalInfo(home), null);
  assert.ok(Object.values(incrementalCounts()).every(count => count === 0), JSON.stringify(incrementalCounts()));
  assert.deepEqual(fresh, oldWay(home));
  const tree = fresh.tree.flatMap(board => board.roles);
  assert.equal(tree.find(role => role.role === 'demo-라').untrackedSends, 2, 'taskId 없는 발령 수');
  // 슬림 배열에는 큰 칸이 없다(허용 목록).
  const {entries} = readTreeInputs(home);
  assert.ok(entries.every(entry => !('preview' in entry)));
  assert.ok(entries.length < readLedger(home).length);
  // 카드만 늘면 다시 적재하지 않는다(카드 주소는 읽을 때 적용).
  const before = slimInputsInfo(home);
  new CardStore(home).create({repo: 'demo', id: 'exec-new', repoPath: repoDir(home, 'demo'), title: '새', body: '# 실행',
    by: '사람'});
  assert.deepEqual(newWay(home), oldWay(home));
  assert.equal(slimInputsInfo(home).revision, before.revision);
});

// d798ec87-1: 착수 뒤 보충 글(startReportAt)은 오늘 패널에서도 착수와 순서를 바꾸지 않는다. 명시 재발령은 새 기준이다.
test('보충 글을 받은 앞 실행은 오늘 패널에서 막힘이 아니고 뒤 실행도 순서를 지키며, 요약 입력과 전체 입력이 같다', () => {
  for (const mode of ['그대로', '함께 인계']) {
    resetSlimInputs();
    const home = makeHome(), store = new CardStore(home), first = 'demo-가', owner = mode === '그대로' ? first : 'demo-나';
    const tick = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3);
    const put = entry => { tick();appendLedger(entry, home); };
    const make = (id, role, rallyId, rallyRound) => {
      const card = store.create({repo: 'demo', id, repoPath: repoDir(home, 'demo'), title: id, body: '# 실행', by: '사람'});
      store.update(card.key, {status: 'assigned', scope: '범위', board: 'board', role, rallyId, rallyTitle: '묶음', rallyRound,
        rallyStep: 'implementation'}, {revision: card.revision, by: SUP, note: '배정'});
      return card.key;
    };
    const front = make('front', first, 'w1', '1'), queued = make('queued', first, 'w2', '1'), later = make('later', 'demo-다', 'w2', '2');
    const live = [first, 'demo-나', 'demo-다'].map((role, i) => ({session: `kadan-${role}`, alive: true, pid: i + 1}));
    for (const {session, pid} of live) put({kind: 'start', role: session.slice(6), session, cmd: 'claude', panePid: pid});
    const send = (taskId, role, extra = {}) => put({kind: 'send', role, session: `kadan-${role}`, by: SUP, taskId, ...extra});
    const report = () => { tick();store.update(front, {activity: 'running'}, {revision: store.get(front).revision, by: owner, noteKind: 'progress', note: '시작'}); };
    const supplement = () => send(front, owner, {startReportAt: store.get(front).activityAt});
    const today = createDashboardTodayReader(home, {listSessions: () => live});
    const seen = label => {
      const cards = cardsOf(home), byName = Object.fromEntries(live.map(item => [item.session, item])), now = Date.now();
      const center = inputs => buildCardCenter({cards, entries: inputs.entries, tree: slimTree(inputs, byName, cards), now});
      const slim = center(readTreeInputs(home));
      assert.deepEqual(slim, center(transientTreeInputs(readLedger(home))), `${mode} ${label}: 요약 입력과 전체 입력`);
      const buckets = Object.fromEntries(today(url).attention.stuck.items.map(item => [item.executionKey, item.bucket]));
      return [buckets[front], buckets[queued], currentProgressReport(slim.cards.find(card => card.key === front), now).reason];
    };
    send(front, first);send(queued, first);
    if (owner !== first) put({kind: 'handover', phase: 'transferred', handoverId: 'h', from: first, to: owner, taskIds: ['front', 'queued']});
    report();supplement();
    assert.deepEqual(seen('보충'), [undefined, 'stuck', null], `${mode} 보충`);
    supplement();send(later, 'demo-다');
    assert.deepEqual(seen('연속 보충'), [undefined, 'stuck', null], `${mode} 연속 보충과 뒤 라운드`);
    send(front, owner);
    assert.deepEqual(seen('재발령'), ['stuck', 'stale', 'before-dispatch'], `${mode} 명시 재발령`);
    report();supplement();
    assert.deepEqual(seen('재발령 뒤 보충'), [undefined, 'stale', null], `${mode} 재발령 뒤 다시 착수하고 보충`);
  }
});

test('[1b-1] 꼬리 증분: 새 사건이 붙어도 전체와 같고, 바뀐 것이 없으면 같은 배열·같은 revision이다', () => {
  resetSlimInputs();
  const home = makeHome();
  const {a} = fill(home);
  newWay(home);
  const first = readTreeInputs(home), length = first.entries.length;
  assert.equal(readTreeInputs(home).entries, first.entries);
  appendLedger({kind: 'watch-cycle', by: 'watch', t: at(40)}, home);
  assert.equal(readTreeInputs(home).revision, first.revision, '감시 주기만 붙으면 트리 입력 그대로');
  appendLedger({kind: 'ping', role: 'demo-마', t: at(41)}, home);
  appendLedger({kind: 'ping', role: 'demo-새', t: at(42)}, home);
  appendLedger({kind: 'send', role: 'demo-다', by: SUP, taskId: a, t: at(43)}, home);
  appendLedger({kind: 'done', role: 'demo-다', by: 'demo-다', taskId: a, result: 'failed', t: at(44)}, home);
  appendLedger({kind: 'send', role: 'demo-새', by: SUP, t: at(45)}, home);
  const next = readTreeInputs(home);
  assert.notEqual(next.revision, first.revision);
  assert.equal(first.entries.length, length, '옛 배열은 고치지 않았다');
  assert.equal(next.entries.length, length + 2, '새 세션 키 1 + 작업 사건 1(같은 완료는 첫 것만)');
  assert.deepEqual(newWay(home), oldWay(home));
});

test('[1b-1] 오늘 패널(요약·업무 상세): 상태표 경로가 옛 원장 배열 경로와 같고, 사건 20개를 더해도 같다', () => {
  resetIncremental();resetSlimInputs();
  const home = makeHome();
  const {work, a} = fill(home);
  const {old, now} = todayPair(home);
  const before = old(url);
  assert.ok(before.attention.alerts.count > 0 && before.mine.sleepingQuestions.count > 0, '비교 대상이 비어 있지 않다');
  assert.ok(before.system !== null, '시스템 칸(autopilot·감시 주기)');
  sameToday(home, {now, old}, work);
  for (let i = 0; i < 20; i++) {
    const kinds = [
      {kind: 'watch-cycle', by: 'watch', ok: i % 2 === 0},
      {kind: 'alert', id: `al-${i % 3}`, level: 'warn'},
      {kind: 'send', role: 'demo-다', by: SUP, taskId: a},
      {kind: 'ping', role: `demo-${i}`},
      {kind: 'autopilot', phase: i % 2 ? 'on' : 'off', by: '사람'},
    ];
    appendLedger({...kinds[i % kinds.length], t: at(60 + i)}, home);
  }
  sameToday(home, {now, old}, work);
  resetIncremental();
  now(url);now.work(workUrl(work));
  assert.equal(incrementalInfo(home), null, '새 경로는 원장 증분 판독기를 올리지 않는다');
});

test('[1b-1] 손상 원장·문자열 아닌 시각은 비상주 전체 읽기로 내리고(경고 한 줄), 증분 판독기는 그대로 비어 있다', () => {
  for (const bad of [null, {}, {broken: true}, {kind: ''}]) {
    resetIncremental();resetSlimInputs();
    const home = makeHome();
    fill(home);
    appendStream(home, 'ledger.jsonl', bad);
    assert.deepEqual(outcome(() => newWay(home)), outcome(() => oldWay(home)), JSON.stringify(bad));
    const {old, now} = todayPair(home, {log: () => {}});
    assert.deepEqual(outcome(() => noTime(now(url))), outcome(() => noTime(old(url))));
    resetIncremental();
    outcome(() => now(url));
    assert.equal(incrementalInfo(home), null);
  }
  resetIncremental();resetSlimInputs();
  const home = makeHome();
  const {work} = fill(home);
  appendLedger({kind: 'ping', role: 'demo-숫자', t: 12345}, home);
  appendLedger({kind: 'ping', role: 'demo-숫자', t: '2026-12-21T00:00:00.000Z'}, home);
  appendLedger({kind: 'ping', role: 'demo-한글', t: '어제'}, home);
  assert.equal(withDashState(home, view => view.activityOdd), true);
  const logs = [];
  assert.deepEqual(newWay(home), oldWay(home));
  const {old, now} = todayPair(home, {log: line => logs.push(line)});
  sameToday(home, {now, old}, work);
  assert.equal(incrementalInfo(home) !== null, true, '옛 경로(주입)만 증분 판독기를 올렸다');
  resetIncremental();
  now(url);
  assert.equal(incrementalInfo(home), null);
});

test('[1b-1] 캐시를 못 쓰면(BEGIN IMMEDIATE·COMMIT 실패) 비상주 전체 읽기로 같은 답, 다음 조회는 다시 시도한다', t => {
  for (const sql of ['BEGIN IMMEDIATE', 'COMMIT']) {
    resetIncremental();resetSlimInputs();
    const home = makeHome();
    const {work} = fill(home);
    const exec = DatabaseSync.prototype.exec;
    const mock = t.mock.method(DatabaseSync.prototype, 'exec', function (text) {
      if (this.location() === ledgerViewPath(home) && text === sql) throw new Error(`시험 ${sql} 실패`);
      return exec.call(this, text);
    });
    const logs = [];
    const {old, now} = todayPair(home, {log: line => logs.push(line)});
    sameToday(home, {now, old}, work);
    assert.deepEqual(newWay(home), oldWay(home));
    assert.ok(logs.some(line => line.includes('비상주')), logs.join('\n'));
    resetIncremental();
    now(url);
    assert.equal(incrementalInfo(home), null);
    mock.mock.restore();
    sameToday(home, {now, old}, work);
  }
});

test('[1b-1] 원본 표식이 3번 어긋나면 캐시 잠금 안에서 한 번에 읽어 같은 답이다', t => {
  resetSlimInputs();
  const home = makeHome();
  const {work} = fill(home);
  const {old, now} = todayPair(home);
  now(url);
  appendLedger({kind: 'ping', role: 'demo-마', t: at(50)}, home);
  // 캐시 잠금을 풀 때(COMMIT)마다 원장에 사건을 하나 붙여, 준비한 사실의 원본 표식이 다음 snapshot과 어긋나게 한다(3번).
  const exec = DatabaseSync.prototype.exec;
  let bumps = 0, commits = 0;
  t.mock.method(DatabaseSync.prototype, 'exec', function (text) {
    const out = exec.call(this, text);
    if (this.location() === ledgerViewPath(home) && text === 'COMMIT') {
      commits++;
      if (bumps < 3) { bumps++;appendLedger({kind: 'ping', role: 'demo-마', t: at(50 + bumps)}, home); }
    }
    return out;
  });
  now(url);
  assert.equal(bumps, 3);
  assert.ok(commits >= 4, `잠금 안 한 번 읽기까지 ${commits}번`);
  t.mock.restoreAll();
  sameToday(home, {now, old}, work);
});

// 같은 우편 ID 두 번은 쓰기 검사(appendLedger)가 막아 실제 원장에 넣을 수 없다. 흐름에 직접 넣으면 순번 손상이 되고,
// 그때 새 경로도 옛 경로(증분 판독기)와 같은 오류로 답한다(빈 값으로 덮지 않는다).
test('[1b-1] 우편 흐름 순번 손상은 옛 경로와 같은 오류다', () => {
  resetSlimInputs();
  const home = makeHome();
  const {work} = fill(home);
  appendLedger({kind: 'send', mailId: 'same', role: 'demo-나', by: SUP, expectReply: true, t: at(60)}, home);
  appendStream(home, ledgerStreams.mail, {kind: 'send', mailId: 'same', role: 'demo-나', by: SUP, t: at(61)});
  const {old, now} = todayPair(home, {log: () => {}});
  sameToday(home, {now, old}, work);
  assert.ok(outcome(() => now(url)).error);
});

test('[1b-1] 판 2 상태표 파일은 판 3 표를 더해 다시 만들고, 옛 판 2 대시보드가 판 2로 덮어도 같은 답이다(혼합 판)', () => {
  resetSlimInputs();
  const home = makeHome();
  const {work} = fill(home);
  newWay(home);
  const db = new DatabaseSync(ledgerViewPath(home));
  db.exec('DROP TABLE dash_activity');db.exec('DROP TABLE dash_alert_last');
  const meta = JSON.parse(db.prepare('SELECT value FROM dash_state_meta WHERE id=1').get().value);
  delete meta.activityOdd;
  db.prepare('UPDATE dash_state_meta SET value=? WHERE id=1').run(JSON.stringify({...meta, version: 2}));db.close();
  resetSlimInputs();
  assert.deepEqual(newWay(home), oldWay(home));
  const after = new DatabaseSync(ledgerViewPath(home), {readOnly: true});
  assert.equal(JSON.parse(after.prepare('SELECT value FROM dash_state_meta').get().value).version, DASH_STATE_VERSION);
  after.close();
  const {old, now} = todayPair(home);
  sameToday(home, {now, old}, work);
});

test('[1b-1] 예열은 청크마다 양보하고, 그 뒤 첫 조회는 남은 것 없이 같은 답이다', async () => {
  resetSlimInputs();
  const home = makeHome();
  const {work} = fill(home);
  let pauses = 0;
  const {chunks} = await prewarmDashState(home, {holdRows: 5, pause: async () => { pauses++; }});
  assert.ok(chunks > 3, `청크 ${chunks}`);
  assert.equal(pauses, chunks - 1);
  const {old, now} = todayPair(home);
  sameToday(home, {now, old}, work);
  assert.deepEqual(newWay(home), oldWay(home));
});

test('[1b-1] 슬림 입력 예열은 작은 청크로 나눠도 한 번에 읽은 것과 같고, 중간 상태는 판독기에 보이지 않는다', async () => {
  resetSlimInputs();
  const home = makeHome();
  fill(home);
  withDashState(home, () => null);
  let pauses = 0;
  const {chunks} = await prewarmSlimInputs(home, {chunk: 2, pause: async () => {
    pauses++;
    if (pauses === 2) assert.equal(slimInputsInfo(home).rows, 0, '중간 청크는 배열을 만들지 않는다');
  }});
  assert.ok(chunks > 3, `청크 ${chunks}`);
  assert.deepEqual(newWay(home), oldWay(home));
  appendLedger({kind: 'ping', role: 'demo-마', t: at(70)}, home);
  assert.deepEqual(newWay(home), oldWay(home));
});

test('[1b-1] 조회 캐시 폴더 쓰기 금지(chmod 0500)면 비상주 전체 읽기로 같은 답이다', t => {
  resetIncremental();resetSlimInputs();
  const home = makeHome();
  const {work} = fill(home);
  newWay(home);
  resetSlimInputs();
  appendLedger({kind: 'ping', role: 'demo-마', t: at(71)}, home);
  const cache = path.join(home, '.cache');
  fs.chmodSync(cache, 0o500);
  t.after(() => fs.chmodSync(cache, 0o700));
  const logs = [];
  const {old, now} = todayPair(home, {log: line => logs.push(line)});
  sameToday(home, {now, old}, work);
  assert.ok(logs.some(line => line.includes('비상주')), logs.join('\n'));
  resetIncremental();
  now(url);
  assert.equal(incrementalInfo(home), null);
});

// 같은 우편 ID 두 번 → 잠든 역할 칸만 null인 분기는 판독기에 배열을 주입한 옛 시험만 닿는다. 실제 저장소에서는 옛 원문 흐름에
// 넣어도 원장 읽기 전체가 같은 오류로 멈추고, 새 경로도 그 오류를 그대로 낸다(빈 값으로 덮지 않는다).
test('[1b-1] 옛 원문 흐름에 같은 우편 ID가 한 번 더 있으면 옛 경로와 같은 오류다', () => {
  resetIncremental();resetSlimInputs();
  const home = makeHome();
  const {work} = fill(home);
  appendStream(home, 'ledger.jsonl', {kind: 'send', mailId: 'q-1', role: 'demo-나', by: SUP, expectReply: true,
    t: at(29)});
  const {old, now} = todayPair(home, {log: () => {}});
  sameToday(home, {now, old}, work);
  const got = outcome(() => now(url));
  assert.equal(got.error, '도메인 원장 중복 mailId');
});

// ── 2라운드: 1라운드 두 검수자의 반례를 상시 회귀 시험으로(exec-034409a3 A~N, exec-775ee668 재현) ──
const R2 = '2026-12-21T01:00:00.000Z';
const probeRole = 'probe-abc', probeSession = `kadan-${probeRole}`;
const sleepy = {kind: 'stop', role: probeRole, session: probeSession, sleep: true, t: R2};
const letter = {kind: 'send', role: probeRole, by: 'probe-owner', mailId: 'q1', expectReply: true, t: R2};
const one = new URL('http://localhost/api/dashboard/today-work?work=probe/work');
const probeWorks = [{key: 'probe/work', title: 'demo', status: 'open', owner: probeRole, executions: [], revision: 1,
  at: R2}];
const probeReader = (home, options) => createDashboardTodayReader(home, {listSessions: () => [],
  readWorks: () => probeWorks, readCards: () => [], readHistory: () => [], readDecisions: () => [],
  now: () => Date.parse(R2), log: () => {}, ...options});
const sleepingCount = read => read(url).mine.sleepingQuestions.count;
const probeTask = (id = 'x') => ({kind: 'send', role: probeRole, session: probeSession, taskId: id, t: R2,
  by: 'probe-owner'});
// 조회 캐시에서 sql이 맞는 첫 준비 한 번만 던진다.
function failOnce(t, home, pattern) {
  const prepare = DatabaseSync.prototype.prepare;
  let hits = 0;
  const mock = t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    if (this.location() === ledgerViewPath(home) && pattern.test(sql) && ++hits === 1) throw new Error('one-shot');
    return prepare.call(this, sql);
  });
  return () => { mock.mock.restore();assert.equal(hits, 1); };
}
const sameTree = home => assert.deepEqual(slimTree(readTreeInputs(home), {}, []), buildTree(readLedger(home), {}, []));
const noPause = async () => {};

test('[R2 A·I] 슬림 입력 적재 중 캐시 조회가 한 번 실패해도 다음 조회는 작업·인계를 빠뜨리지 않는다', t => {
  resetSlimInputs();
  const home = makeHome();
  appendLedger(probeTask('a'), home);
  readTreeInputs(home);
  appendLedger(probeTask('b'), home);
  const end = failOnce(t, home, /FROM dash_activity\s+WHERE last_position/);
  const during = readTreeInputs(home);
  end();
  const ids = input => input.entries.map(entry => entry.taskId);
  assert.deepEqual(ids(during), ['a', 'b'], '이번 조회는 비상주 폴백');
  assert.deepEqual(ids(readTreeInputs(home)), ['a', 'b']);
  // 업무 소유(인계)도 같은 경로로 확인한다.
  const owner = read => read.work(one).work.owner;
  const read = probeReader(home);
  assert.equal(owner(read), probeRole);
  appendLedger({kind: 'handover', phase: 'transferred', from: probeRole, to: 'probe-b', taskIds: ['a'], t: R2}, home);
  appendLedger({kind: 'handover', phase: 'transferred', from: probeRole, to: 'probe-b', taskIds: ['x'], t: R2}, home);
  const again = failOnce(t, home, /FROM dash_activity\s+WHERE last_position/);
  const values = [owner(read)];
  again();
  values.push(owner(read));
  appendLedger({kind: 'watch-cycle', ok: true, t: R2}, home);
  values.push(owner(read), owner(probeReader(home, {readEntries: () => readLedger(home)})));
  resetSlimInputs();
  values.push(owner(probeReader(home)));
  assert.deepEqual(values, Array(5).fill(owner(probeReader(home, {readEntries: () => readLedger(home)}))));
});

test('[R2 B·J] 우편 상태 쓰기가 실패하면 되돌린다: 같은 칸만 null, 우편함·요약은 그 뒤에도 정상', t => {
  const patterns = [/SELECT value FROM mail_view_meta/, /INSERT INTO mail_view_meta/, /INSERT INTO mail_current/];
  for (const pattern of patterns) {
    resetSlimInputs();
    const home = makeHome();
    appendLedger(sleepy, home);
    const read = probeReader(home);
    const summary = createDashboardSummaryReader(home, {listSessions: () => [], readWorks: () => [],
      readCards: () => []});
    assert.equal(sleepingCount(read), 0);
    assert.equal(summary().waiting, 0);
    appendLedger(letter, home);
    appendLedger({...letter, mailId: 'q2'}, home);
    const end = failOnce(t, home, pattern);
    assert.equal(sleepingCount(read), null, String(pattern));
    end();
    assert.equal(withMailboxView(home, store => mailWaitingLetters(store).length, {domain: 'mailbox'}), 2);
    assert.equal(summary().waiting, 2);
    assert.equal(sleepingCount(read), 2, '같은 사건 번호에서도 null이면 다시 해 본다');
  }
});

test('[R2 C] 업무 상세는 우편 상태를 만들지 않고, 목록은 한 번 만든다', t => {
  resetSlimInputs();
  const home = makeHome();
  appendLedger(sleepy, home);appendLedger(letter, home);
  const read = probeReader(home);
  const prepare = DatabaseSync.prototype.prepare;
  let saves = 0;
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    if (this.location() === ledgerViewPath(home) && sql.includes('INSERT INTO mail_view_meta')) saves++;
    return prepare.call(this, sql);
  });
  assert.equal(read.work(one).work.key, 'probe/work');
  assert.equal(saves, 0);
  assert.equal(sleepingCount(read), 1);
  assert.equal(saves, 1);
  assert.equal(read.work(one).work.key, 'probe/work');
  assert.equal(sleepingCount(read), 1);
  assert.equal(saves, 1);
});

test('[R2 D] 옛 원문 흐름에만 같은 우편 ID 두 번: SQLite에서도 잠든 역할 칸만 null(옛 경로와 같음)', () => {
  resetSlimInputs();
  const home = makeHome();
  for (const row of [sleepy, letter, letter]) appendStream(home, 'ledger.jsonl', row);
  const values = [sleepingCount(probeReader(home)),
    sleepingCount(probeReader(home, {readEntries: () => readLedger(home)}))];
  assert.deepEqual(values, [null, null]);
});

test('[R2 E] 새 사건 한 줄: 실제로 훑은 줄 수와 stats.events가 같다(준비하러 물러나도 다시 훑지 않음)', t => {
  resetSlimInputs();
  const home = makeHome();
  appendLedger(probeTask(), home);
  const read = probeReader(home);
  read(url);
  const before = read.info().events;
  appendLedger({kind: 'watch-cycle', ok: true, by: 'watch', t: R2}, home);
  const prepare = DatabaseSync.prototype.prepare;
  let scans = 0, rows = 0;
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    const statement = prepare.call(this, sql);
    if (sql !== 'SELECT stream FROM events WHERE rowid>?') return statement;
    return {* iterate(...args) { scans++;for (const row of statement.iterate(...args)) { rows++;yield row; } }};
  });
  read(url);
  assert.deepEqual([scans, rows, read.info().events - before], [1, 1, 1]);
});

test('[R2 F] 저장소가 없거나 손상·이상 시각이 든 홈의 슬림 예열은 바로 끝난다(무한 반복 없음)', async () => {
  const empty = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-slim-empty-')));
  homes.push(empty);
  const corrupt = makeHome(), odd = makeHome();
  appendStream(corrupt, 'ledger.jsonl', {broken: true});
  appendLedger({kind: 'ping', role: 'demo-숫자', t: 12345}, odd);
  for (const home of [empty, corrupt, odd]) {
    let pauses = 0;
    const out = await prewarmSlimInputs(home, {pause: async () => { if (++pauses >= 3) throw new Error('무한 반복'); }});
    assert.deepEqual([pauses, out.chunks], [0, 1]);
  }
});

test('[R2 G·N] 비ASCII·이모지·사용자 영역 시각도 JS 문자열 비교라 옛 트리와 같다(activityOdd 아님)', () => {
  resetSlimInputs();
  const home = makeHome();
  appendLedger({kind: 'ping', role: probeRole, t: '어제'}, home);
  assert.equal(withDashState(home, view => view.activityOdd), false);
  sameTree(home);
  const rows = [{kind: 'ping', session: 'other', t: '어제'}, {kind: 'ping', role: probeRole, t: '\uE000'},
    {kind: 'ping', session: 'other', role: 'any', t: '오늘'}, {kind: 'ping', role: probeRole, t: '😀'}, letter];
  for (const row of rows) {
    appendLedger(row, home);
    sameTree(home);
  }
  assert.equal(incrementalInfo(home), null);
});

test('[R2 H] 청크 1 예열 사이 늦은 조회·첫 완료·인계 사슬·옛 배열 불변', async () => {
  resetSlimInputs();
  const home = makeHome();
  const rows = [probeTask(), {kind: 'done', role: probeRole, taskId: 'x', result: 'ok', t: R2},
    {kind: 'done', role: probeRole, taskId: 'x', result: 'failed', t: R2},
    {kind: 'handover', phase: 'transferred', from: probeRole, to: 'probe-b', taskIds: ['x'], t: R2},
    {kind: 'handover', phase: 'transferred', from: 'probe-b', to: 'probe-c', taskIds: ['x'], t: R2}];
  for (const row of rows) appendLedger(row, home);
  let seen;
  await prewarmSlimInputs(home, {chunk: 1, pause: async () => { seen = readTreeInputs(home);sameTree(home); }});
  const read = probeReader(home);
  assert.equal(read.work(one).work.owner, 'probe-c');
  const old = structuredClone(seen.entries);
  appendLedger({kind: 'handover', phase: 'transferred', from: 'probe-c', to: 'probe-d', taskIds: ['x'], t: R2}, home);
  assert.equal(read.work(one).work.owner, 'probe-d');
  assert.deepEqual(seen.entries, old);
  assert.equal(incrementalInfo(home), null);
});

test('[R2 K] 판 3 메타가 남고 경보 표만 빠지면 상태표를 위치 0부터 다시 만든다', () => {
  resetSlimInputs();
  const home = makeHome();
  appendLedger({kind: 'alert', id: 'a1', role: probeRole, alertKind: 'warn', t: R2}, home);
  const total = read => read(url).attention.alerts.count;
  assert.equal(total(probeReader(home)), 1);
  const db = new DatabaseSync(ledgerViewPath(home));
  db.exec('ALTER TABLE dash_alert_last RENAME TO isolated_alert_backup');
  db.close();
  assert.deepEqual([total(probeReader(home)), total(probeReader(home, {readEntries: () => readLedger(home)}))], [1, 1]);
});

test('[R2 L] 청크 예열은 SQL LIMIT으로 앞쪽만 읽는다(선형): 200행·청크 20에서 반환 누적 ≤ 250', async t => {
  resetSlimInputs();
  for (const [count, chunk, chunks, bound] of [[8, 2, 4, 20], [200, 20, 10, 250]]) {
    resetSlimInputs();
    const home = makeHome();
    for (let i = 0; i < count; i++) appendLedger(probeTask(`x${i}`), home);
    withDashState(home, () => true);
    const prepare = DatabaseSync.prototype.prepare;
    let returned = 0;
    const mock = t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
      const statement = prepare.call(this, sql);
      if (!sql.startsWith('SELECT position FROM dash_rows WHERE bit=? AND position>?')) return statement;
      return {all: (...args) => { const values = statement.all(...args);returned += values.length;return values; }};
    });
    const out = await prewarmSlimInputs(home, {chunk, pause: noPause});
    mock.mock.restore();
    assert.equal(out.chunks, chunks);
    assert.ok(returned <= bound, `반환 ${returned}`);
    sameTree(home);
  }
});

test('[R2 M] 원본 표식 3번 어긋남: 캐시 커밋 4번(4번째 준비 없음)이고 경보는 모두 보인다', t => {
  resetSlimInputs();
  const home = makeHome();
  appendLedger(probeTask(), home);
  const read = probeReader(home);
  read(url);
  const add = i => appendLedger({kind: 'alert', id: `a${i}`, role: probeRole, alertKind: 'warn', t: R2}, home);
  add(0);
  const exec = DatabaseSync.prototype.exec;
  let commits = 0;
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    const value = exec.call(this, sql);
    if (this.location() === ledgerViewPath(home) && sql === 'COMMIT' && ++commits <= 3) add(commits);
    return value;
  });
  assert.equal(read(url).attention.alerts.count, 4);
  assert.equal(commits, 4);
});

test('[R2 775ee668-7] 잠금 안 한 번 읽기에서 난 업무 저장소 오류는 그대로 던지고 두 번 읽지 않는다', t => {
  resetSlimInputs();
  const home = makeHome();
  appendLedger(probeTask(), home);
  let calls = 0, broken = false;
  const logs = [];
  const read = probeReader(home, {log: line => logs.push(line),
    readWorks: () => { calls++;if (broken) throw new Error('WORK_STORE_BROKEN');return probeWorks; }});
  read(url);
  appendLedger({kind: 'watch-cycle', ok: true, t: R2}, home);
  appendLedger({kind: 'cards-touch', role: probeRole, t: R2}, home);
  // 업무 흐름을 건드리는 사건이 없으므로 업무 판독기는 전체 읽기 때만 불린다. 10분 안전망을 넘겨 전체 읽기로 만든다.
  const exec = DatabaseSync.prototype.exec;
  let commits = 0;
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    const value = exec.call(this, sql);
    if (this.location() === ledgerViewPath(home) && sql === 'COMMIT' && ++commits <= 3) {
      appendLedger({kind: 'watch-cycle', ok: true, t: R2}, home);
    }
    return value;
  });
  broken = true;calls = 0;
  const reader2 = probeReader(home, {log: line => logs.push(line),
    readWorks: () => { calls++;throw new Error('WORK_STORE_BROKEN'); }});
  assert.throws(() => reader2(url), /WORK_STORE_BROKEN/);
  assert.equal(calls, 1);
  assert.ok(!logs.some(line => line.includes('조회 캐시를 쓸 수 없음')), logs.join('\n'));
});

test('[R2 775ee668-2] 예열은 stop이 참이면 다음 청크 전에 멈춘다(닫힌 서버)', async () => {
  resetSlimInputs();
  const home = makeHome();
  for (let i = 0; i < 6; i++) appendLedger(probeTask(`s${i}`), home);
  let open = true;
  const dash = await prewarmDashState(home, {holdRows: 2, pause: async () => { open = false; }, stop: () => !open});
  assert.equal(dash.stopped, true);
  open = true;
  withDashState(home, () => true);
  const slim = await prewarmSlimInputs(home, {chunk: 1, pause: async () => { open = false; }, stop: () => !open});
  assert.deepEqual([slim.stopped, slim.chunks], [true, 1]);
  sameTree(home);
});

test('요청이 하나도 없는 서버에서도 예열이 청크 사이에서 멈추지 않는다', () => {
  const home = makeHome();
  for (let i = 0; i < 6; i++) appendLedger(probeTask(`s${i}`), home);
  const src = name => JSON.stringify(new URL(`../src/${name}`, import.meta.url).href);
  // 시험 프로세스는 다른 일이 이벤트 루프를 깨우므로, 서버 하나만 떠 있는 프로세스에서 본다.
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import http from 'node:http';
    import {prewarmSlimInputs} from ${src('dashboard-ledger-inputs.mjs')};
    import {prewarmDashState} from ${src('dashboard-state-store.mjs')};
    import {createWallLedger} from ${src('dashboard-wall-ledger.mjs')};
    http.createServer().listen(0, '127.0.0.1', async () => {
      const home = ${JSON.stringify(home)}, dash = await prewarmDashState(home, {holdRows: 2});
      const slim = await prewarmSlimInputs(home, {chunk: 1}), wall = await createWallLedger(home).prewarm();
      console.log([dash, slim, wall].every(step => step.chunks > 2));
      process.exit(0);
    });`], {encoding: 'utf8', timeout: 20_000});
  assert.equal(child.stdout.trim(), 'true', `${child.signal} ${child.stderr}`);
});

// 예열 세 단계를 기본값 그대로(또는 준 옵션으로) 차례로 돌린다. 단계마다 청크가 둘 이상 나온다.
const prewarmSteps = home => [
  ['상태표', options => prewarmDashState(home, {holdRows: 2, ...options})],
  ['슬림 입력', options => prewarmSlimInputs(home, {chunk: 1, ...options})],
  ['화면 수집 사실', options => createWallLedger(home).prewarm(options)],
];

test('예열은 단계마다 첫 청크 뒤와 8청크마다, 쓰기 잠금을 기다리는 다른 프로세스가 끼어들 틈을 준다', async t => {
  const home = makeHome(), gaps = [], real = globalThis.setTimeout;
  for (let i = 0; i < 20; i++) appendLedger(probeTask(`s${i}`), home);
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => { gaps.push(ms);return real(fn, 0); });
  for (const [name, run] of prewarmSteps(home)) {
    const {chunks} = await run(), got = gaps.splice(0);
    assert.ok(chunks > 1, `${name}: ${chunks}청크`);
    assert.equal(got.length, 1 + Math.floor((chunks - 1) / 8), `${name}: ${chunks}청크에 틈 ${got.length}번`);
    assert.ok(got.every(ms => ms > 100), `${name}: SQLite 재시도 간격(최대 100ms)보다 길게 비운다 ${got}`);
  }
});

test('예열 단계는 다른 프로세스가 조회 캐시를 쥐고 있으면 서버를 세우지 않고, 풀린 뒤 이어서 한다', async () => {
  const home = makeHome();
  for (let i = 0; i < 6; i++) appendLedger(probeTask(`s${i}`), home);
  for (const [name, run] of prewarmSteps(home)) {
    let held = 0, stood = 0;
    // 첫 청크 뒤에 쥔 잠금은 이벤트 루프가 돌아야 풀린다. 서버를 세운 채 기다리면 캐시의 기본 한도 15초를 다 쓴다.
    const pause = async () => {
      if (held++) return;
      const other = new DatabaseSync(ledgerViewPath(home)), from = performance.now();
      other.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
      setTimeout(() => { stood = performance.now() - from;other.exec('ROLLBACK');other.close(); }, 30);
    };
    const out = await run({pause, retryMs: 5});
    assert.ok(out.chunks > 1 && !out.stopped, `${name}: ${JSON.stringify(out)}`);
    assert.equal(held, out.chunks - 1, `${name}: 잠겨서 못 한 시도는 청크로 세지 않는다`);
    assert.ok(stood > 0 && stood < 5000, `${name}: 잠긴 동안 서버가 ${Math.round(stood)}ms 섰다`);
  }
  sameTree(home);
});

test('예열 청크는 잠금만 한도까지 다시 하고, 다른 오류면 바로 던지고, 서버가 닫히면 그만둔다', async () => {
  const busy = Object.assign(new Error('database is locked'), {errcode: 5}), broken = new Error('손상');
  const run = async (results, options) => {
    let tries = 0;
    const pauses = [];
    // 한 번 해 볼 때마다 시계가 1씩 간다. 한도 3은 한 청크를 세 번째 못 하는 때다.
    const step = () => { const out = results[tries++];if (out instanceof Error) throw out;return out; };
    const out = await prewarmChunks(step, {retryMs: 1, limitMs: 3, now: () => tries,
      pause: async n => { pauses.push(n); }, ...options}).catch(error => ({error}));
    return {...out, tries, pauses};
  };
  assert.deepEqual(await run([busy, busy, true, busy, busy, false]), {chunks: 2, tries: 6, pauses: [1]},
    '한도는 청크마다 새로 센다');
  assert.deepEqual(await run([busy, busy, busy, false]), {error: busy, tries: 3, pauses: []}, '한도를 넘으면 잠금 오류');
  assert.deepEqual(await run([true, broken, false]), {error: broken, tries: 2, pauses: [1]});
  let looks = 0;
  assert.deepEqual(await run([busy, busy, false], {stop: () => ++looks > 2}),
    {chunks: 0, stopped: true, tries: 2, pauses: []});
});

// ── 3라운드: 2라운드 직전 수정 회귀(exec-03c024ac O·P·T·U·V)를 상시 회귀 시험으로 ──
const decisionOnce = () => {
  let calls = 0;
  return () => {
    if (++calls === 1) throw new Error('temporary failure');
    return [{id: 'd1', work: 'probe/work', question: 'Pick', status: 'open', at: R2, to: '@user'}];
  };
};

test('[R3 O·P·V] 결정 읽기 실패 뒤 같은 사건 번호의 목록은 잠든 칸을 채우면서 결정도 다시 읽는다', () => {
  resetSlimInputs();
  const home = makeHome();
  appendLedger(sleepy, home);
  appendLedger(letter, home);
  // (1) 업무 상세에서 결정 읽기 1회 실패 → 다음 목록이 잠든 질문과 결정(사용자 답 대기)을 함께 복구한다.
  const read = probeReader(home, {readDecisions: decisionOnce()});
  read.work(one);
  const got = read(url);
  assert.deepEqual([got.mine.sleepingQuestions.count, got.mine.decisions.count], [1, 1]);
  assert.equal(got.open.items[0].waiting?.kind, 'user-answer');
  // (2) 옛 원문 흐름 중복 우편으로 잠든 칸이 계속 null이어도 결정 재시도는 건너뛰지 않는다.
  const dup = makeHome();
  for (const row of [sleepy, letter, letter]) appendStream(dup, 'ledger.jsonl', row);
  let calls = 0;
  const again = probeReader(dup, {readDecisions: () => (++calls === 1 ? null : [])});
  const counts = Array.from({length: 3}, () => {
    const {decisions, sleepingQuestions} = again(url).mine;
    return [decisions.count, sleepingQuestions.count];
  });
  assert.deepEqual(counts, [[null, null], [0, null], [0, null]]);
});

test('[R3 T] 같은 사건 번호에서 잠든 칸 때문에 원장 몫을 다시 만들면 stats.ledger가 1 오른다', () => {
  resetSlimInputs();
  const home = makeHome();
  appendLedger(sleepy, home);
  appendLedger(letter, home);
  const read = probeReader(home);
  read.work(one);
  const before = read.info().ledger;
  assert.equal(sleepingCount(read), 1);
  assert.equal(read.info().ledger - before, 1);
});

test('[R3 U] 캐시 커밋 직후 같은 끝 번호로 제자리 복원해도 새 흐름을 다시 훑어 보류 업무·경보가 보인다', t => {
  resetSlimInputs();
  const [a, b] = [makeHome(), makeHome()];
  const flush = home => {
    const db = new DatabaseSync(storagePath(home));
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
  };
  new WorkStore(a).create({key: 'probe/work', title: 'shared', goal: 'fixture', scope: 'local', acceptance: 'qa',
    owner: 'qa', repoPath: a});
  const tick = {kind: 'watch-cycle', by: 'watch', t: R2};
  appendLedger(tick, a);
  flush(a);
  fs.writeFileSync(storagePath(b), fs.readFileSync(storagePath(a)));
  const counts = read => { const x = read(url);return [x.open.count, x.paused.count, x.attention.alerts.count]; };
  const mk = home => createDashboardTodayReader(home, {listSessions: () => [], log: () => {}});
  const read = mk(a);
  assert.deepEqual(counts(read), [1, 0, 0]);
  new WorkStore(b).change('probe/work', 'update', {status: 'hold', nextAction: 'test'},
    {revision: 1, by: 'qa', note: 'fixture'});
  appendLedger({kind: 'alert', id: 'a', alertKind: 'warn', role: probeRole, t: R2}, b);
  while (storageVersion(a) < storageVersion(b)) appendLedger(tick, a);
  assert.equal(storageVersion(a), storageVersion(b));
  flush(a);
  flush(b);
  const identity = databaseIdentity(a);
  const exec = DatabaseSync.prototype.exec;
  let injected = false;
  const hook = t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    const result = exec.call(this, sql);
    if (this.location() === ledgerViewPath(a) && sql === 'COMMIT' && !injected) {
      injected = true;
      fs.writeFileSync(storagePath(a), fs.readFileSync(storagePath(b)));
    }
    return result;
  });
  const during = counts(read);
  hook.mock.restore();
  assert.deepEqual([injected, databaseIdentity(a)], [true, identity]);
  assert.deepEqual([during, counts(read), counts(mk(a))], [[0, 1, 1], [0, 1, 1], [0, 1, 1]]);
});
