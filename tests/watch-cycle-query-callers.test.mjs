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
import {changeDigest} from '../src/watch-roles.mjs';
import {watchLedgerQueryStats} from '../src/watch-ledger-query.mjs';
import {QUEUE_BANNER} from '../src/watch-queue-resume.mjs';
import {runWatch} from '../src/watch-runner.mjs';

const CHIEF = 'qa-chief', BOSS = 'qa-boss', WORKERS = ['qa-w1', 'qa-w2'], MIN = 60_000;
const parents = new Map([...WORKERS.map(role => [role, BOSS]), [BOSS, CHIEF], [CHIEF, '@user']]);
const iso = ms => new Date(ms).toISOString();
const LIMIT = '■ exceeded retry limit, last status: 429 Too Many Requests\n\n›\n gpt-6-sol low';

// 조회가 열릴 때마다 부른 함수 이름(안쪽부터)을 준다. 계측값 자체는 그대로 센다.
function traceOpens(onOpen) {
  const limit = Error.stackTraceLimit;
  let opens = watchLedgerQueryStats.opens;
  Error.stackTraceLimit = 40;
  const set = value => {
    opens = value;
    onOpen(new Error().stack.split('\n')
      .filter(line => line.includes('/src/') && !/watch-ledger-(query|handle)\.mjs/.test(line))
      .map(line => /at (?:async )?(?:Object\.|new )?([\w.$]+) \(/.exec(line)?.[1]).filter(Boolean));
  };
  const define = how => Object.defineProperty(watchLedgerQueryStats, 'opens',
    {configurable: true, enumerable: true, ...how});
  define({get: () => opens, set});
  return () => {
    Error.stackTraceLimit = limit;
    define({writable: true, value: opens});
  };
}

// 순회별 호출 목록. 0번(감시기를 켠 순회)은 복원 조회가 섞이므로 시험은 그 뒤 순회를 본다.
async function cycles({assigned = true, works = true, reports = 0, held = false, freeAt = Infinity, screens = {},
  extra = [], judged = null, judgeOn = false, step = 1, until = 4}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-query-callers-'));
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  let minute = 0;
  const add = entry => appendLedger({t: iso(minute * MIN), ...entry}, home);
  const roles = [CHIEF, BOSS, ...WORKERS];
  roles.forEach((role, i) => add({kind: 'start', role, session: `kadan-${role}`, panePid: i + 1,
    harness: 'codex', model: 'kimi/k3', roleProfile: WORKERS.includes(role) ? 'worker' : 'conductor'}));
  const cards = WORKERS.map((role, i) => ({id: `t${i}`, key: `qa/t${i}`, role, board: 'qa',
    status: assigned ? 'assigned' : 'done', activity: 'running', workType: 'execution', at: iso(0)}));
  for (const card of cards) add({kind: 'send', role: card.role, session: `kadan-${card.role}`,
    taskId: card.id, executionKey: card.key, by: BOSS});
  for (const entry of extra) add(entry);
  if (judged) {
    const about = {requestId: 'health-1', source: 'supervisor-health', role: CHIEF, session: `kadan-${CHIEF}`};
    add({kind: 'watch-ai-request', ...about, observationDigest: changeDigest('대기 화면')});
    add({kind: 'watch-ai-report', ...about, accepted: true, verdict: judged});
  }
  const list = works ? [{key: 'qa/work', owner: BOSS, status: 'open', at: iso(0), revision: 1,
    executions: cards.map(card => ({key: card.key}))}] : [];
  const readCards = () => cards, readWorks = () => list, now = () => minute * MIN;
  const reader = createWatchMailReader(home, null, {readCards, readWorks, readRoles: () => roles});
  const {readEntries, project: projectEntries} = reader;
  const read = session => {
    const screen = screens[session.slice(6)] ?? '대기 화면';
    return typeof screen === 'function' ? screen(minute) : screen;
  };
  const live = () => roles.map((role, i) => ({session: `kadan-${role}`, pid: i + 1, alive: true}));
  const floor = {name: 'fake', alive: () => true, list: live, read};
  const hold = Object.assign(new Error('입력 중'), {code: 'KADAN_HUMAN_ACTIVE', delivery: 'not-sent'});
  const watchReports = new WatchReports({home, floor, now, readEntries, projectEntries, readCards, readWorks,
    record: add, send: () => { if (minute < freeAt) throw hold; },
    alertHold: () => (minute < freeAt ? {code: hold.code} : null)});
  for (const card of cards.slice(0, reports)) {
    const request = watchReports.request({source: 'progress', role: card.role, taskId: card.id, parents,
      routes: new Map(), superRole: null});
    const report = watchReports.submit(request.requestId, held ? '정체' : '진행중', '시험 보고');
    assert.deepEqual([report.accepted, report.notify], [true, held]);
  }
  const seen = [], resumes = [], enters = [], asked = [], controller = new AbortController();
  let current = [];
  const restore = traceOpens(names => current.push(names));
  try {
    await runWatch({signal: controller.signal, intervalMs: MIN, stallN: 100, idleMs: 1e10, routes: new Map(),
      superRole: BOSS, parents, now, floor, readEntries, projectEntries, readCards, readWorks,
      rememberObservedRoles: () => {}, record: add,
      // judgeOn이면 감시AI(--judge-cmd)를 켠 감시기다. 실제로 부르지 않고 누구를 물었는지만 적는다.
      ...(judgeOn ? {judgeCmd: 'fake-judge'} : {}),
      ai: {reports: watchReports, run: ({source, role}) => {
        asked.push([minute, source, role]);
        return {ok: false, reason: 'timeout'};
      }},
      resume429: role => resumes.push([minute, role]),
      sendQueueEnter: role => enters.push([minute, role]),
      sendAlert: () => {}, print: () => {}, spawn: () => ({status: 0, stdout: ''}),
      // 짧은 대기는 Enter 뒤 화면을 다시 보는 틈이다. 순회 사이의 대기만 센다.
      sleep: async ms => {
        if (ms < MIN / 2) return;
        seen.push(current);current = [];minute += step;
        if (seen.length >= until) controller.abort();
      }});
  } finally { restore(); }
  return {seen, resumes, enters, asked};
}
// 문서에 적은 이름으로 줄인다: [순회 단계의 함수 → 원장을 읽은 함수]. 모르는 자리는 부른 함수 목록이 그대로 나와 시험이 실패한다.
const STEPS = ['WatchReports.retire', 'WatchReports.retryHeld', 'assessSupervisorIdle', 'RateLimitRetry.tick',
  'QueueResume.tick', 'SupervisorHealth.select', 'filterConfirmedCompletions', 'assessMissingStartReports',
  'ProgressWatch.select', 'seedAlertState'];
const READERS = ['currentRequest', 'WatchReports.heldState', 'WatchReports.receipt', 'endedExecutionKeys',
  'lastInput', 'collectRoles', 'handledNow', 'sameAsJudgedNormal'];
const summary = calls => calls.map(names => {
  const step = STEPS.find(name => names.includes(name)), reader = READERS.find(name => names.includes(name));
  return !step ? names.join(' < ') : reader ? `${step} → ${reader}` : step;
}).sort();
const IDLE = 'assessSupervisorIdle → endedExecutionKeys', RETIRE = 'WatchReports.retire → currentRequest';
const later = (seen, expected, message) =>
  assert.deepEqual(seen.slice(1).map(summary), Array(seen.length - 1).fill([...expected].sort()), message);

test('조용한 순회의 호출 시점 조회: 열린 업무에 배정된 실행이 없으면 0회, 있으면 놀고 있음 판정이 실행 수와 무관하게 1회', async () => {
  for (const options of [{assigned: false}, {works: false}])
    later((await cycles(options)).seen, [], JSON.stringify(options));
  later((await cycles({})).seen, [IDLE]);
});

test('살아 있는 진행 점검 보고가 있으면 보고마다 매 순회 1회 더 읽는다', async () => {
  for (const reports of [1, 2])
    later((await cycles({reports})).seen, [IDLE, ...Array(reports).fill(RETIRE)], `보고 ${reports}건`);
});

test('보류된 진행 점검 보고가 계속 밀리면 매 순회 정리 1회에 재확인 2회가 더해진다', async () => {
  later((await cycles({reports: 1, held: true})).seen,
    [IDLE, RETIRE, 'WatchReports.retryHeld → WatchReports.heldState', 'WatchReports.retryHeld → currentRequest']);
});

test('보류가 풀려 다시 보내는 순회는 재확인을 두 번(밀림 판단·예약 직전) 하고 전달 기록 확인 1회를 더 읽는다', async () => {
  const {seen} = await cycles({reports: 1, held: true, freeAt: 2});
  assert.deepEqual(summary(seen[2]), [IDLE, RETIRE, ...Array(2).fill('WatchReports.retryHeld → WatchReports.heldState'),
    ...Array(2).fill('WatchReports.retryHeld → currentRequest'),
    'WatchReports.retryHeld → WatchReports.receipt'].sort());
  assert.deepEqual(summary(seen[3]), [IDLE, RETIRE].sort());
});

// 60분마다의 확인 때가 된 상위 감독(하위 감독이 일을 맡음). 25분씩 나아가 3번 순회(75분)가 첫 확인 때다.
// 10분마다의 재안내 훑기는 다른 자리라 뺀다.
const chiefCheck = async options => {
  const {seen, asked} = await cycles({step: 25, until: 6, ...options});
  return {seen: seen.map(calls => summary(calls.filter(names => !names.includes('runStaleNotices')))),
    asked: asked.filter(([, source, role]) => source === 'supervisor-health' && role === CHIEF).map(([minute]) => minute)};
};

test('감시AI를 끈 감시기는 상위 감독의 확인 때가 지나도 같은 화면인지 읽지 않는다(지난 요청 유무 모두 0회)', async () => {
  for (const judged of [null, '진행중', '입력대기']) {
    const {seen, asked} = await chiefCheck({judged});
    assert.deepEqual(seen.slice(1), Array(5).fill([IDLE]), `지난 판정 ${judged}`);
    assert.deepEqual(asked, []);
  }
});

test('감시AI를 켠 감시기는 확인 때가 된 순회에 같은 화면인지 읽고(지난 요청이 없으면 1회, 있으면 2회), 정상으로 본 같은 화면이면 묻지 않는다', async () => {
  const SAME = 'SupervisorHealth.select → sameAsJudgedNormal';
  // 확인 때(75분)는 하위 감독과 겹치고 한 순회에 한 명만 묻는다. 상위 감독은 다음 순회(100분)에 묻고, 물은 뒤에는 다시 60분을 센다.
  // [지난 판정, 상위 감독을 감시AI에게 물은 시각(분), 순회별 조회 수]
  for (const [judged, askedAt, counts] of [
    [null, [100], [0, 0, 1, 1, 0]],
    ['진행중', [100], [0, 0, 2, 2, 0]],
    ['입력대기', [], [0, 0, 2, 2, 2]],
  ]) {
    const {seen, asked} = await chiefCheck({judged, judgeOn: true});
    assert.deepEqual(seen.slice(1).map(names => names.filter(name => name === SAME).length), counts, `지난 판정 ${judged}`);
    assert.deepEqual(asked, askedAt, `지난 판정 ${judged}`);
  }
});

test('화면의 완료 표시가 확정되지 않은 동안 매 순회 1회에 후보 세션마다 1회를 더 읽는다', async () => {
  const mark = i => `일 끝\nKADAN:DONE qa/t${i} ok\n\n› `, step = 'filterConfirmedCompletions';
  later((await cycles({screens: {[WORKERS[0]]: mark(0)}})).seen, [IDLE, step, step]);
  later((await cycles({screens: {[WORKERS[0]]: mark(0), [WORKERS[1]]: mark(1)}})).seen, [IDLE, step, step, step]);
});

test('우편 방식으로 맡긴 기록이 있는 원장은 시작 보고와 진행 점검 판정이 매 순회 1회씩 읽는다', async () => {
  const extra = [{kind: 'send', role: WORKERS[0], by: BOSS, taskId: 't0', executionKey: 'qa/t0',
    transport: 'mailbox', mailId: 'm-1'}];
  later((await cycles({extra})).seen, [IDLE, 'assessMissingStartReports', 'ProgressWatch.select']);
});

test('429 재개를 보내기 직전의 확인은 발령 기록 비교 2회를 읽는다', async () => {
  const {seen, resumes} = await cycles({screens: {[WORKERS[0]]: LIMIT}, until: 3});
  assert.deepEqual(resumes, [[1, WORKERS[0]]]);
  assert.deepEqual(summary(seen[1]), [IDLE, ...Array(2).fill('RateLimitRetry.tick → lastInput')].sort());
});

test('입력 큐 배너: 이력 확인은 배너가 남은 매 순회 1회, Enter 직전 확인은 1회이고 Enter 뒤에는 읽지 않는다', async () => {
  const banner = text => minute => (minute < 1 ? '대기 화면' : `${QUEUE_BANNER}\n\n› ${text}`);
  const HISTORY = 'QueueResume.tick → handledNow';
  const sent = await cycles({screens: {[WORKERS[0]]: banner('')}});
  assert.deepEqual(sent.enters, [[1, WORKERS[0]]]);
  assert.deepEqual(sent.seen.slice(1).map(summary),
    [[HISTORY, 'QueueResume.tick → collectRoles', IDLE].sort(), [IDLE], [IDLE]]);
  // 쓰던 글이 있어 보내지 않은 배너는 남아 있는 동안 매 순회 이력을 본다.
  const kept = await cycles({screens: {[WORKERS[0]]: banner('쓰던 글')}});
  assert.deepEqual(kept.enters, []);
  later(kept.seen, [HISTORY, IDLE]);
});
