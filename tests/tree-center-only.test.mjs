import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {dashboardFixture} from './helpers/dashboard-fixture.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {appendStream, storagePath} from '../src/storage.mjs';
import {DatabaseSync} from 'node:sqlite';
import {resetIncremental} from '../src/ledger-incremental.mjs';
import {CardStore} from '../src/card-store.mjs';
import {DecisionStore} from '../src/decisions.mjs';
import {floor} from '../src/floor.mjs';
import {centerSummary} from '../src/center-summary.mjs';
import {loadWallSnapshot} from '../src/commands/tree-wall.mjs';
import {wallCache} from '../src/wall-snapshot-cache.mjs';
import {LIMITS} from '../src/card-list-facts.mjs';
import {startDigest} from '../src/secretary-resume.mjs';

// Why: `kadan tree`(centerOnly)가 요약에 쓰지 않는 읽기를 건너뛰어도 출력은 옛 경로(loadWallSnapshot → centerSummary)와
// 키·구조·값이 같아야 한다(작업 kadan/work-sidebar-latency PR 1).
process.env.KADAN_SOCKET = process.env.KADAN_LITE_SOCKET = 'kadan-test-none-' + process.pid;
const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const T = Date.parse('2036-03-02T00:00:00.000Z');
const at = n => new Date(T + n * 60_000).toISOString();

// 카드·업무·결정·원장(시작·발령·완료·인계·감시 주기)·살아 있는 역할·세대 사슬·한도를 넘는 카드 이력을 고루 갖춘 격리 홈.
function richHome() {
  const fixture = dashboardFixture({count: 6});
  const {home} = fixture;
  fixture.server.close?.();
  process.env.KADAN_HOME = home;
  const cards = new CardStore(home);
  const update = (key, patch, note, options = {}) =>
    cards.update(key, patch, {revision: cards.get(key).revision, note, ...options});
  for (const n of [1, 2, 4]) update(`demo/card-${n}`, {scope: '격리 시험 범위'}, '범위');
  update('demo/card-1', {board: '검증판', role: 'worker', status: 'assigned', rallyId: 'demo-run', rallyTitle: '묶음',
    rallyRound: '1', rallyStep: 'implementation'}, '발령');
  update('demo/card-2', {board: '검증판', role: 'reviewer', status: 'ready'}, '준비');
  update('demo/card-2', {}, '어느 쪽으로 할까요?', {noteKind: 'question'});
  update('demo/card-3', {board: '검증판', status: 'done'}, '완료');
  update('demo/card-4', {board: '다른판', role: 'worker', status: 'assigned', rallyId: 'demo-other', rallyTitle: '다른 묶음',
    rallyRound: '1', rallyStep: 'review'}, '발령');
  update('demo/card-5', {board: '다른판', status: 'hold'}, '보류');
  // 한도(LIMITS.groups)를 넘는 서로 다른 작성자의 진행 보고: 사실 모드가 이력 전체를 다시 들어야 하는 카드다.
  // 진행 보고 명령은 배정 역할만 쓸 수 있어, 옛 기록처럼 사건을 바로 이어 붙인다(읽는 쪽 검증은 그대로 받는다).
  const {history, body, path: _path, resultPath, evidenceDir, ...last} = cards.get('demo/card-6');
  for (let i = 0; i <= LIMITS.groups + 1; i++) {
    appendStream(home, 'cards/demo/card-6/events.jsonl', {...last, revision: last.revision + i + 1, by: `작성자${i}`,
      at: at(i), noteKind: 'progress', note: `진행 ${i}`, activity: 'running', activityRole: `작성자${i}`,
      activityAt: at(i)});
  }
  const first = {t: at(0), kind: 'start', role: 'worker', session: 'kadan-worker', panePid: 201, roleProfile: 'worker',
    rottieTerminalId: 'tab-1'};
  for (const entry of [
    first,
    {...first, panePid: 202, rottieTerminalId: 'tab-2', t: at(1), restartOf: startDigest(first)},
    {kind: 'start', role: 'reviewer', session: 'kadan-reviewer', panePid: 301, roleProfile: 'reviewer', t: at(2),
      by: '감독'},
    {kind: 'plan', taskId: 'card-1', board: '검증판', title: '화면 검증 1', t: at(3), by: '감독'},
    {kind: 'send', role: 'worker', by: '감독', taskId: 'card-1', executionKey: 'demo/card-1', board: '검증판', t: at(4)},
    {kind: 'send', role: 'worker', by: '감독', taskId: 'card-4', executionKey: 'demo/card-4', board: '다른판', t: at(5)},
    {kind: 'done', role: 'worker', by: 'worker', taskId: 'card-4', executionKey: 'demo/card-4', result: 'ok', t: at(6)},
    {kind: 'send', role: 'ghost', by: '감독', taskId: 'unknown-task', t: at(7)},
    {kind: 'watch-cycle', by: 'watch', t: at(8)},
  ]) appendLedger(entry, home);
  fs.mkdirSync(path.join(home, 'out'), {recursive: true});
  fs.writeFileSync(path.join(home, 'out/kadan-worker.wait-1.txt'), 'tail\n');
  return {home, cards};
}

function withLive(t) {
  const list = floor.list;
  floor.list = () => [{session: 'kadan-worker', pid: 202, alive: true},
    {session: 'kadan-reviewer', pid: 999, alive: true}, {session: 'kadan-기록없음', pid: 5, alive: true}];
  t.after(() => {floor.list = list;wallCache.clear();});
}

test('tree 요약(centerOnly)은 옛 전체 수집의 요약과 키·구조·값이 모두 같다', t => {
  richHome();
  withLive(t);
  // 감시 개요의 checkedAt·카드 상태 판정이 지금 시각을 보므로 두 경로의 시각을 고정한다.
  t.mock.timers.enable({apis: ['Date'], now: T + 3_600_000});
  wallCache.clear();
  const full = loadWallSnapshot();
  assert.equal(full.centerError, null);
  wallCache.clear();
  const lean = loadWallSnapshot(null, {centerOnly: true});
  assert.equal(lean.centerError, null);
  assert.notEqual(lean.center, full.center, '기억한 값을 돌려받은 비교가 아니다');
  const expected = centerSummary(full.center), actual = centerSummary(lean.center);
  assert.deepEqual(actual, expected);
  assert.deepEqual(Object.keys(actual), ['summary', 'executionSummary', 'monitoring', 'boards', 'pendingCards',
    'liveRoles', 'unregisteredRuns']);
  // 비교가 헛돌지 않게 고정 입력이 실제로 값을 만들었는지 본다.
  assert.ok(actual.pendingCards.length >= 4);
  assert.ok(actual.liveRoles.some(r => r.role === 'worker' && r.supersedes.length === 1 && r.executionKind));
  assert.ok(actual.boards.length >= 2);
  assert.equal(actual.unregisteredRuns, 1);
});

test('tree 요약(centerOnly)은 card.md·대기 출력·결정·설명 입력·업무 흐름·자원·프로세스를 읽지 않는다', t => {
  const {home} = richHome();
  withLive(t);
  const touched = [];
  for (const name of ['statSync', 'readFileSync', 'readdirSync', 'existsSync']) {
    const original = fs[name];
    t.mock.method(fs, name, (target, ...rest) => {
      const text = String(target);
      if (text.endsWith('card.md') || text.startsWith(path.join(home, 'out'))) touched.push(`${name} ${text}`);
      return original(target, ...rest);
    });
  }
  let decisions = 0;
  const list = DecisionStore.prototype.readList;
  t.mock.method(DecisionStore.prototype, 'readList', function (...args) { decisions++;return list.apply(this, args); });
  wallCache.clear();
  const lean = loadWallSnapshot(null, {centerOnly: true});
  assert.equal(lean.centerError, null);
  assert.deepEqual(touched, []);
  assert.equal(decisions, 0, '결정 기록을 읽지 않는다');
  assert.equal(lean.briefInputs, null, '설명 입력(readHumanBriefInputs)을 읽지 않는다');
  assert.equal(lean.operationsInputs, null, '업무 흐름 입력(readOperationsFlowInputs)을 읽지 않는다');
  assert.equal('resources' in lean, false, '자원(collectResources)을 모으지 않는다');
  assert.equal(lean.processes, null, '카단 tmux 아래 프로세스(processSnapshot)를 읽지 않는다');
  assert.equal(lean.waitSnapshotsApplied, false, '대기 출력 꼬리(withWaitSnapshots)를 붙이지 않는다');
  assert.equal(lean.mailbox, null);
  assert.ok(lean.center.monitoring, '감시 개요(monitoring)는 요약 칸이라 그대로 붙인다');
  // 비교: 옛 전체 수집은 같은 호출로 card.md와 결정을 읽는다(위 단언이 헛돌지 않음을 보인다).
  wallCache.clear();
  loadWallSnapshot();
  assert.ok(touched.some(line => line.endsWith('card.md')));
  assert.ok(decisions > 0);
});

test('tree 요약(centerOnly)은 card.md가 없어도 사건 행으로 답하고, 원장 손상은 그대로 오류다', t => {
  const {home, cards} = richHome();
  withLive(t);
  fs.renameSync(path.join(cards.dir('demo/card-2'), 'card.md'), path.join(home, 'moved-card.md'));
  wallCache.clear();
  assert.match(loadWallSnapshot().centerError, /ENOENT/, '옛 전체 수집은 본문 파일 stat에서 멈춘다');
  wallCache.clear();
  const lean = loadWallSnapshot(null, {centerOnly: true});
  assert.equal(lean.centerError, null);
  assert.ok(centerSummary(lean.center).pendingCards.some(c => c.key === 'demo/card-2'));
  // 우편 영역에 그 영역이 받지 않는 종류의 줄을 날 SQL로 넣는다: 원장을 0개가 아니라 모름으로 읽어 tree는 오류로 끝나야 한다.
  const db = new DatabaseSync(storagePath(home));
  db.prepare(`INSERT INTO events(stream,seq,payload) VALUES(?,(SELECT max(seq)+1 FROM events WHERE stream=?),?)`)
    .run('mail/events.jsonl', 'mail/events.jsonl', JSON.stringify({kind: '없는종류', t: at(9)}));
  db.close();
  resetIncremental();wallCache.clear();
  const broken = loadWallSnapshot(null, {centerOnly: true});
  assert.match(broken.centerError, /원장을 읽을 수 없어 카드 상태 모름/);
  wallCache.clear();
  assert.equal(loadWallSnapshot(null, {centerOnly: true}).centerError, broken.centerError);
});

test('kadan tree 명령은 centerOnly 요약 JSON을 내고 --legacy는 옛 글 출력 그대로다', () => {
  const {home} = richHome();
  const env = {...process.env, KADAN_HOME: home};
  const run = args => spawnSync(process.execPath, [CLI, ...args], {env, encoding: 'utf8', timeout: 60_000});
  const json = run(['tree']);
  assert.equal(json.status, 0, json.stderr);
  const body = JSON.parse(json.stdout);
  assert.deepEqual(Object.keys(body), ['summary', 'executionSummary', 'monitoring', 'boards', 'pendingCards',
    'liveRoles', 'unregisteredRuns']);
  assert.ok(body.pendingCards.some(c => c.key === 'demo/card-1'));
  const legacy = run(['tree', '--legacy']);
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.throws(() => JSON.parse(legacy.stdout));
});
