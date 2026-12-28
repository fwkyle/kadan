// Why: 감시 순회가 원장을 호출 시점에 읽는 자리를 문서(docs/ledger-read-view.md)에 함수 이름으로 적어 두었는데, 실제와 어긋나 있었다
// (TODO:KDN-TODO-867). 운영과 같은 수집 손잡이로 runWatch를 돌리고, 조회가 열릴 때마다 부른 함수를 적어 이름과 횟수를 고정한다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {WatchReports} from '../src/watch-report.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {watchLedgerQueryStats} from '../src/watch-ledger-query.mjs';
import {QUEUE_BANNER} from '../src/watch-queue-resume.mjs';
import {runWatch} from '../src/watch-runner.mjs';

const BOSS = 'qa-boss', WORKERS = ['qa-w1', 'qa-w2'], MIN = 60_000;
const parents = new Map([...WORKERS.map(role => [role, BOSS]), [BOSS, '@user']]);
const iso = ms => new Date(ms).toISOString();
const LIMIT = '■ exceeded retry limit, last status: 429 Too Many Requests\n\n›\n gpt-6-sol low';

// 조회가 열릴 때마다 부른 함수 이름(안쪽부터)을 준다. 계측값 자체는 그대로 센다.
function traceOpens(onOpen) {
  const limit = Error.stackTraceLimit;
  let opens = watchLedgerQueryStats.opens;
  Error.stackTraceLimit = 40;
  Object.defineProperty(watchLedgerQueryStats, 'opens', {configurable: true, enumerable: true, get: () => opens, set: value => {
    opens = value;
    onOpen(new Error().stack.split('\n').filter(line => line.includes('/src/') && !/watch-ledger-(query|handle)\.mjs/.test(line))
      .map(line => /at (?:async )?(?:Object\.|new )?([\w.$]+) \(/.exec(line)?.[1]).filter(Boolean));
  }});
  return () => {
    Error.stackTraceLimit = limit;
    Object.defineProperty(watchLedgerQueryStats, 'opens', {configurable: true, enumerable: true, writable: true, value: opens});
  };
}

// 순회별 호출 목록. 0번(감시기를 켠 순회)은 복원 조회가 섞이므로 시험은 그 뒤 순회를 본다.
async function cycles({assigned = true, works = true, reports = 0, held = false, freeAt = Infinity, screens = {}, until = 4}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-query-callers-'));
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  let minute = 0;
  const add = entry => appendLedger({t: iso(minute * MIN), ...entry}, home);
  const roles = [BOSS, ...WORKERS];
  roles.forEach((role, i) => add({kind: 'start', role, session: `kadan-${role}`, panePid: i + 1, harness: 'codex', model: 'kimi/k3',
    roleProfile: role === BOSS ? 'conductor' : 'worker'}));
  const cards = WORKERS.map((role, i) => ({id: `t${i}`, key: `qa/t${i}`, role, board: 'qa', status: assigned ? 'assigned' : 'done',
    activity: 'running', workType: 'execution', at: iso(0)}));
  for (const card of cards) add({kind: 'send', role: card.role, session: `kadan-${card.role}`, taskId: card.id, executionKey: card.key, by: BOSS});
  const list = works ? [{key: 'qa/work', owner: BOSS, status: 'open', executions: cards.map(card => ({key: card.key})), at: iso(0), revision: 1}] : [];
  const reader = createWatchMailReader(home, null, {readCards: () => cards, readWorks: () => list, readRoles: () => roles});
  const floor = {name: 'fake', alive: () => true, list: () => roles.map((role, i) => ({session: `kadan-${role}`, pid: i + 1, alive: true})),
    read: session => screens[session.slice(6)] ?? '대기 화면'};
  const hold = Object.assign(new Error('입력 중'), {code: 'KADAN_HUMAN_ACTIVE', delivery: 'not-sent'});
  const watchReports = new WatchReports({home, floor, now: () => minute * MIN, readEntries: reader.readEntries, projectEntries: reader.project,
    readCards: () => cards, readWorks: () => list, record: add,
    send: () => { if (minute < freeAt) throw hold; }, alertHold: () => (minute < freeAt ? {code: hold.code} : null)});
  for (const card of cards.slice(0, reports)) {
    const request = watchReports.request({source: 'progress', role: card.role, taskId: card.id, parents, routes: new Map(), superRole: null});
    const report = watchReports.submit(request.requestId, held ? '정체' : '진행중', '시험 보고');
    assert.deepEqual([report.accepted, report.notify], [true, held]);
  }
  const seen = [], resumes = [], enters = [], controller = new AbortController();
  let current = [];
  const restore = traceOpens(names => current.push(names));
  try {
    await runWatch({signal: controller.signal, intervalMs: MIN, stallN: 100, idleMs: 1e10, routes: new Map(), superRole: BOSS, parents,
      now: () => minute * MIN, floor, readEntries: reader.readEntries, projectEntries: reader.project, readCards: () => cards, readWorks: () => list,
      rememberObservedRoles: () => {}, record: add, ai: {reports: watchReports}, resume429: role => resumes.push([minute, role]),
      sendQueueEnter: role => enters.push([minute, role]),
      sendAlert: () => {}, print: () => {}, spawn: () => ({status: 0, stdout: ''}),
      sleep: async () => { seen.push(current);current = [];if (++minute >= until) controller.abort(); }});
  } finally { restore(); }
  return {seen, resumes, enters};
}
// 문서에 적은 이름으로 줄인다: [순회 단계의 함수, 원장을 읽은 함수].
const summary = calls => calls.map(names => {
  const step = ['WatchReports.retire', 'WatchReports.retryHeld', 'assessSupervisorIdle', 'RateLimitRetry.tick',
    'QueueResume.tick'].find(name => names.includes(name));
  const reader = ['currentRequest', 'WatchReports.heldState', 'WatchReports.receipt', 'endedExecutionKeys', 'lastInput',
    'collectRoles'].find(name => names.includes(name));
  return step && reader ? `${step} → ${reader}` : names.join(' < ');
}).sort();

test('조용한 순회의 호출 시점 조회: 배정된 실행이 없으면 0회, 열린 업무에 있으면 놀고 있음 판정이 실행 수와 무관하게 1회', async () => {
  for (const options of [{assigned: false}, {works: false}]) {
    const {seen} = await cycles(options);
    assert.deepEqual(seen.slice(1).map(summary), [[], [], []], JSON.stringify(options));
  }
  const {seen} = await cycles({});
  assert.deepEqual(seen.slice(1).map(summary), Array(3).fill(['assessSupervisorIdle → endedExecutionKeys']));
});

test('살아 있는 진행 점검 보고가 있으면 보고마다 매 순회 1회 더 읽는다', async () => {
  for (const reports of [1, 2]) {
    const {seen} = await cycles({reports});
    assert.deepEqual(seen.slice(1).map(summary), Array(3).fill([...Array(reports).fill('WatchReports.retire → currentRequest'),
      'assessSupervisorIdle → endedExecutionKeys'].sort()), `보고 ${reports}건`);
  }
});

test('보류된 진행 점검 보고가 계속 밀리면 정리 1회에 재확인 2회가 더해진다', async () => {
  const {seen} = await cycles({reports: 1, held: true});
  assert.deepEqual(seen.slice(1).map(summary), Array(3).fill(['WatchReports.retire → currentRequest',
    'WatchReports.retryHeld → WatchReports.heldState', 'WatchReports.retryHeld → currentRequest',
    'assessSupervisorIdle → endedExecutionKeys'].sort()));
});

test('429 재개를 보내기 직전의 확인은 발령 기록 비교 2회를 읽는다', async () => {
  const {seen, resumes} = await cycles({screens: {[WORKERS[0]]: LIMIT}, until: 3});
  assert.deepEqual(resumes, [[1, WORKERS[0]]]);
  assert.deepEqual(summary(seen[1]), ['RateLimitRetry.tick → lastInput', 'RateLimitRetry.tick → lastInput',
    'assessSupervisorIdle → endedExecutionKeys']);
});

test('보류가 풀려 다시 보내는 순회는 재확인을 두 번(밀림 판단·예약 직전) 하고 전달 기록 확인 1회를 더 읽는다', async () => {
  const {seen} = await cycles({reports: 1, held: true, freeAt: 2});
  assert.deepEqual(summary(seen[2]), ['WatchReports.retire → currentRequest', ...Array(2).fill('WatchReports.retryHeld → WatchReports.heldState'),
    ...Array(2).fill('WatchReports.retryHeld → currentRequest'), 'WatchReports.retryHeld → WatchReports.receipt',
    'assessSupervisorIdle → endedExecutionKeys'].sort());
  assert.deepEqual(summary(seen[3]), ['WatchReports.retire → currentRequest', 'assessSupervisorIdle → endedExecutionKeys'].sort());
});

test('입력 큐에 Enter를 보내기 직전의 확인은 역할 상태를 원장으로 1회 읽는다', async () => {
  const {seen, enters} = await cycles({screens: {[WORKERS[0]]: `${QUEUE_BANNER}\n\n› `}, until: 2});
  assert.equal(enters.length, 1, JSON.stringify(seen.map(summary)));
  assert.equal(summary(seen[enters[0][0]]).filter(name => name === 'QueueResume.tick → collectRoles').length, 1);
});
