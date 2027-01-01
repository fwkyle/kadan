import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setImmediate} from 'node:timers/promises';
import {runWatch} from '../src/watch-runner.mjs';
import {createMachineMemoryWatch, readMachineMemory, readOngoingMachineAlert} from '../src/watch-machine-memory.mjs';
import {seedAlertState} from '../src/watch-alert-body.mjs';
import {openAlerts} from '../src/dashboard-band.mjs';
import {createDashboardTodayReader} from '../src/dashboard-today.mjs';
import {CardStore} from '../src/card-store.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {createDatabase, openDatabase, writeStorageMarker} from '../src/storage.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {watchLedgerHandle} from '../src/watch-ledger-handle.mjs';
import {QUEUE_BANNER} from '../src/watch-queue-resume.mjs';
import {genericDialog} from './fixtures/choice-dialog-screens.mjs';

// 풀린 경보가 현황에 열린 채 남던 세 곳(점검 오류·기기 메모리·죽음에 흡수)과, 느린 순회를 잠든 시간으로 읽던 곳을 감시 순회로 본다.
// 가짜 시계·가짜 화면·가짜 점검 AI만 쓴다. 역할 이름은 운영 이름이 아닌 가짜다.
const REV = 'q-rev', BOSS = 'q-boss', S = `kadan-${REV}`;
const parents = new Map([[REV, BOSS], [BOSS, '@user']]);
const MIN = 60_000, epoch = Date.parse('2026-12-26T00:00:00Z');
const letters = n => [...String(n)].map(d => 'ghijklmnop'[d]).join(''); // 숫자만 바뀐 화면은 변화로 치지 않는다
const IDLE = '────────\n❯\n────────\nworkspace\nmodel\npermissions';
// 입력창이 보이면 '멈춤'(상태 줄 판정)이, 보이지 않으면 '정체'(화면 지문 판정)가 맡는다.
const STUCK = '멈춘 화면\n마지막 도구 출력', PROMPT = `멈춘 화면\n\n${IDLE}`;
const working = m => `⏺ 작업 ${letters(m)}\n\n✻ Working… (${m}m 0s · esc to interrupt)\n\n${IDLE}`;
const card = (id, extra = {}) => ({id, key: `r/${id}`, role: REV, board: 'q', status: 'assigned', workType: 'execution',
  activity: 'running', activityRole: REV, activityAt: new Date(epoch).toISOString(), at: new Date(epoch).toISOString(), by: REV, ...extra});

// 같은 world로 from을 바꿔 다시 부르면 감시기 재시작이다(원장·카드는 그대로, 감시기 메모리만 새것).
function makeWorld(cards = [card('a')]) {
  const t = new Date(epoch).toISOString();
  return {cards, entries: [
    {kind: 'start', role: REV, session: S, panePid: 1, t}, {kind: 'start', role: BOSS, session: `kadan-${BOSS}`, panePid: 2, t},
    ...cards.map(c => ({kind: 'send', role: REV, session: S, taskId: c.id, executionKey: c.key, by: BOSS, t}))]};
}
// alive·pid·screen(분): 작업자 세션. outcome({source, taskId, minute}) → 'ok' | 'fail': 점검 AI 결과.
// legacyCalls: 호출 기록에 정식 실행 주소가 없던 옛 감시기.
// work(순회)·pause(순회): 그 순회가 일한 시간·쉰 시간(ms). 둘 다 벽시계와 재는 시계를 같이 움직인다(실제 맥과 같다).
async function watch(world, {from = 0, cycles, onCycle = () => {}, alive = () => true, pid = () => 1, screen = working,
  outcome = () => 'ok', work = () => 0, asleep = () => 0, pause = () => MIN, record = () => {}, judge = true, machineMemory = null, legacyCalls = false, ...options}) {
  const controller = new AbortController(), records = [], mails = [], user = [], checks = [];
  let at = epoch + from * MIN, cycle = 0, sleptMs = 0;
  const minute = () => Math.round((at - epoch) / MIN);
  const write = e => { const row = {t: new Date(at).toISOString(), ...e}; records.push({...row, minute: minute()}); world.entries.push(row); record(row); };
  const ai = {reports: {retire: () => {}}, run: async ({source, role, session, taskId, executionKey}) => {
    const ok = outcome({source, taskId, minute: minute()}) === 'ok', requestId = `req-${world.entries.length}`;
    checks.push({minute: minute(), source, taskId, ok});
    write({kind: 'watch-ai-call', by: 'watch', requestId, role, session, source, taskId: taskId ?? null, reason: ok ? 'reported' : 'call-failed',
      ...(executionKey && !legacyCalls ? {executionKey} : {})});
    return {ok, reason: ok ? 'reported' : 'call-failed', requestId, deliveredRecipients: []};
  }};
  const load = os.loadavg; os.loadavg = () => [0, 0, 0];
  try {
    await runWatch({signal: controller.signal, intervalMs: MIN, stallN: 2, stallAfterMs: 5 * MIN, parents, routes: new Map(), superRole: BOSS,
      ...(judge ? {judgeCmd: 'fake', ai} : {}), machineMemory, now: () => at, measure: () => at - epoch, record: write,
      // 순회 도중 잠든 시간(asleep)은 벽시계·재는 시계에만 더해지고 깨어 있던 시계에서는 빠진다.
      awakeNow: () => at - epoch - sleptMs,
      floor: {list: () => { const slept = asleep(cycle); sleptMs += slept; at += slept + work(cycle); return [...(alive(minute()) ? [{session: S, pid: pid(minute())}] : []),
        {session: `kadan-${BOSS}`, pid: 2}]; },
      read: session => session === S ? screen(minute()) : working(minute())},
      readEntries: () => { if (!cycle) onCycle(minute(), world); return [...world.entries]; }, readCards: () => world.cards, readWorks: () => [],
      sendAlert: (role, message) => mails.push({role, message, minute: minute()}), print: () => {},
      spawn: (command, args) => { if (command === 'osascript') user.push({minute: minute(), text: String(args?.[1] ?? '')}); return {status: 0, stdout: ''}; },
      sleep: async () => { await setImmediate(); at += pause(cycle); if (++cycle >= cycles) controller.abort(); else onCycle(minute(), world); },
      ...options});
  } finally { os.loadavg = load; }
  const alerts = records.filter(e => e.kind === 'alert');
  return {records, alerts, mails, user, checks, end: minute(),
    of: kind => alerts.filter(e => e.alertKind === kind).map(e => [e.minute, e.resolved === true ? '닫힘' : '열림'])};
}
const openKinds = world => openAlerts(world.entries).items.map(a => a.kind).sort();

// ── 12-26 F02 ──
// 카드 a의 점검이 계속 실패하다가 minute부터 a가 끝나고 b를 맡는다.
const switchCard = minute => (m, world) => {
  if (m < minute || world.switched) return;
  world.switched = true;
  world.cards = [card('a', {status: 'done', activity: 'done'}), card('b')];
  const t = new Date(epoch + m * MIN).toISOString();
  world.entries.push({kind: 'done', role: REV, taskId: 'a', executionKey: 'r/a', result: 'ok', t},
    {kind: 'send', role: REV, session: S, taskId: 'b', executionKey: 'r/b', by: BOSS, t});
};
const failCard = id => ({source, taskId}) => source === 'progress' && taskId === id ? 'fail' : 'ok';

test('F02 끝난 카드의 진행 점검 오류는 작업자가 다음 카드를 맡으면 닫힌다', async () => {
  const world = makeWorld();
  const out = await watch(world, {cycles: 200, onCycle: switchCard(100), outcome: failCard('a')});
  const rows = out.of('감시AI오류');
  assert.equal(rows.length, 2, JSON.stringify(rows));
  assert.ok(rows[0][0] < 100 && rows[0][1] === '열림');
  assert.deepEqual(rows[1], [100, '닫힘']);
  assert.deepEqual(openKinds(world), []);
});

test('F02 실패가 이어지는 지금 카드의 점검 오류는 닫히지 않는다 — 다른 카드를 더 맡거나 그 카드가 대기 표시여도 같다', async () => {
  const same = makeWorld();
  assert.deepEqual((await watch(same, {cycles: 200, outcome: failCard('a')})).of('감시AI오류').map(r => r[1]), ['열림']);
  // 카드 둘을 함께 맡고 a만 실패하다가, a가 대기 표시로 감시 범위에서 잠깐 빠진다. 아직 이 역할의 카드다.
  const two = makeWorld([card('a'), card('b')]);
  const out = await watch(two, {cycles: 200, outcome: failCard('a'), onCycle: (m, w) => {
    if (m === 120) w.cards = [card('a', {activity: 'waiting', activityAt: new Date(epoch + m * MIN).toISOString()}), card('b')];
  }});
  assert.deepEqual(out.of('감시AI오류').map(r => r[1]), ['열림'], JSON.stringify(out.checks));
});

test('F02 감시 범위에서 빠졌어도 아직 점검하는 카드의 오류는 닫았다 다시 울리지 않는다', async () => {
  // 업무는 닫혔지만 카드는 이 역할에 배정된 채 실행 중이다. 진행 점검은 이 카드를 계속 부른다.
  const closed = [{key: 'r/w', status: 'closed', owner: BOSS, executions: [{key: 'r/a'}], history: []}];
  const out = await watch(makeWorld([card('a'), card('b')]), {cycles: 300, outcome: failCard('a'), readWorks: () => closed});
  assert.ok(out.checks.filter(c => c.taskId === 'a').length >= 4, JSON.stringify(out.checks));
  assert.deepEqual(out.of('감시AI오류').map(r => r[1]), ['열림'], JSON.stringify(out.of('감시AI오류')));
});

// 운영 감시기와 같은 판독기로 원장을 읽는다(배열이 아니라 손잡이). mailbox: 우편으로 보낸 발령이 섞이면 저장한 사실을 쓰지 않는 길로 간다.
function stored(world, {mailbox = false, works = []} = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-alert-close-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  for (const e of world.entries) appendLedger(e, home);
  if (mailbox) appendLedger({kind: 'send', role: BOSS, session: `kadan-${BOSS}`, taskId: 'm', transport: 'mailbox', by: REV, t: new Date(epoch).toISOString()}, home);
  const reader = createWatchMailReader(home, null, {readCards: () => world.cards, readWorks: () => works, readRoles: () => []});
  const facts = watchLedgerHandle(reader.readEntries())?.facts;
  assert.ok(facts, '손잡이로 읽는다');
  return {home, options: {record: e => appendLedger(e, home), readEntries: reader.readEntries, projectEntries: reader.project, readWorks: () => works}};
}

test('F02 완료가 기록됐는데 카드만 배정으로 남아도 그 카드의 진행 점검 오류는 닫힌다', async () => {
  for (const result of ['ok', 'failed']) for (const read of ['array', 'stored', 'mailbox']) {
    const world = makeWorld([card('a'), card('b')]), label = `${result} ${read}`;
    const store = read === 'array' ? null : stored(world, {mailbox: read === 'mailbox'});
    const out = await watch(world, {cycles: 140, outcome: failCard('a'), ...store?.options, onCycle: m => {
      if (m !== 100) return;
      const done = {kind: 'done', role: REV, taskId: 'a', executionKey: 'r/a', result, t: new Date(epoch + m * MIN).toISOString()};
      world.entries.push(done); if (store) appendLedger(done, store.home);
    }});
    const rows = out.of('감시AI오류');
    assert.deepEqual(rows.map(r => r[1]), ['열림', '닫힘'], `${label} ${JSON.stringify(rows)}`);
    assert.equal(rows[1][0], 100, label);
    assert.ok(!out.checks.some(c => c.taskId === 'a' && c.minute > 100), label);
  }
});

test('F02 완료 기록이 없는 카드는 판독기로 읽어도 닫지 않는다: 업무가 닫혔거나 대기 표시인 카드', async () => {
  const works = [{key: 'r/w', status: 'closed', owner: BOSS, executions: [{key: 'r/a'}], history: []}];
  for (const mailbox of [false, true]) for (const closed of [false, true]) {
    const world = makeWorld([card('a'), card('b')]), store = stored(world, {mailbox, works: closed ? works : []});
    const out = await watch(world, {cycles: 140, outcome: failCard('a'), ...store.options, onCycle: m => {
      if (m === 100 && !closed) world.cards = [card('a', {activity: 'waiting', activityAt: new Date(epoch + m * MIN).toISOString()}), card('b')];
    }});
    assert.deepEqual(out.of('감시AI오류').map(r => r[1]), ['열림'], JSON.stringify([mailbox, closed, out.of('감시AI오류')]));
  }
});

for (const read of ['array', 'stored']) for (const finisher of [REV, 'q-other']) {
  test(`F02 완료된 카드의 복원한 오류도 닫히고, 다시 발령하면 두 번·30분을 처음부터 센다: ${read}, 완료한 역할 ${finisher}`, async () => {
    const world = makeWorld([card('a'), card('b')]), store = read === 'stored' ? stored(world) : null;
    const add = (minute, row) => {
      const entry = {...row, taskId: 'a', executionKey: 'r/a', t: new Date(epoch + minute * MIN).toISOString()};
      world.entries.push(entry); if (store) appendLedger(entry, store.home);
    };
    const options = {outcome: failCard('a'), ...store?.options};
    await watch(world, {cycles: 80, ...options});
    assert.deepEqual(openKinds(world), ['감시AI오류']);
    // 다른 역할이 완료하는 경우: 카드를 넘겨받아 완료하고, 카드가 다시 이 역할로 돌아온다(checkSend가 허용하는 길).
    if (finisher !== REV) {
      world.cards = [card('a', {role: finisher}), card('b')];
      add(80, {kind: 'send', role: finisher, session: `kadan-${finisher}`, by: BOSS});
    }
    add(80, {kind: 'done', role: finisher, result: 'failed'});
    assert.deepEqual((await watch(world, {from: 80, cycles: 3, ...options})).of('감시AI오류'), [[80, '닫힘']]);
    world.cards = [card('a'), card('b')];
    add(83, {kind: 'send', role: REV, session: S, by: BOSS});
    const again = await watch(world, {from: 83, cycles: 130, ...options});
    const rows = again.of('감시AI오류'), fails = again.checks.filter(c => c.taskId === 'a');
    assert.deepEqual(rows.map(r => r[1]), ['열림'], JSON.stringify([rows, fails]));
    assert.ok(fails.length >= 2 && fails[1].minute - fails[0].minute >= 30, JSON.stringify(fails));
    assert.ok(rows[0][0] >= fails[1].minute, `첫 실패(${fails[0].minute}분)로 열리지 않는다: ${JSON.stringify(rows)}`);
  });
}

// KDN-TODO-1032: 오류가 짧은 ID로 열린 뒤 다른 저장소에 같은 짧은 ID 카드가 생겨 같은 역할이 함께 맡는다.
for (const read of ['array', 'stored']) {
  test(`KDN-TODO-1032: 앞 카드가 끝나면 같은 짧은 ID의 다른 저장소 카드가 열려 있어도 앞 카드의 오류는 닫힌다: ${read}`, async () => {
    const twin = card('a', {key: 'r2/a'}), world = makeWorld(), store = read === 'stored' ? stored(world) : null;
    const add = (minute, row) => {
      const entry = {role: REV, ...row, t: new Date(epoch + minute * MIN).toISOString()};
      world.entries.push(entry); if (store) appendLedger(entry, store.home);
    };
    const out = await watch(world, {cycles: 140, outcome: failCard('a'), ...store?.options, onCycle: (m, w) => {
      if (m === 100) { w.cards = [card('a'), twin]; add(m, {kind: 'send', session: S, taskId: 'r2/a', executionKey: 'r2/a', by: BOSS}); }
      if (m === 105) add(m, {kind: 'done', taskId: 'r/a', executionKey: 'r/a', result: 'ok'});
    }});
    const rows = out.of('감시AI오류');
    assert.deepEqual(rows.map(r => r[1]), ['열림', '닫힘'], JSON.stringify([rows, out.checks]));
    assert.equal(rows[1][0], 105, '앞 카드가 열려 있는 동안(100~104분)은 그대로 둔다');
  });
}

// 오류를 만든 순회(61분)와 바로 다음 순회 사이에 겹쳐도 닫힌다: 오류에는 점검을 고를 때의 정식 주소가 남아 있다.
// 점검 호출 중(60~61분)에 겹치면 담당 지문이 바뀌어 그 결과를 버리므로 경보가 열리지 않는다.
const OVERLAP = {'호출 중': [61, []], '다음 순회 전': [62, [[61, '열림'], [70, '닫힘']]]};
for (const read of ['array', 'stored']) for (const [when, [at, expected]] of Object.entries(OVERLAP)) {
  test(`KDN-TODO-1032: 오류가 생기는 순회 앞뒤에 같은 짧은 ID 카드가 생겨도 앞 카드의 오류가 남지 않는다: ${read}, ${when}`, async () => {
    const twin = card('a', {key: 'r2/a'}), world = makeWorld(), store = read === 'stored' ? stored(world) : null;
    const add = (minute, row) => {
      const entry = {role: REV, ...row, t: new Date(epoch + minute * MIN).toISOString()};
      world.entries.push(entry); if (store) appendLedger(entry, store.home);
    };
    const out = await watch(world, {cycles: 80, outcome: failCard('a'), ...store?.options, onCycle: (m, w) => {
      if (m === at) w.cards = [card('a'), twin];
      if (m === 65) add(m, {kind: 'send', session: S, taskId: 'r2/a', executionKey: 'r2/a', by: BOSS});
      if (m === 70) add(m, {kind: 'done', taskId: 'r/a', executionKey: 'r/a', result: 'ok'});
    }});
    assert.deepEqual(out.of('감시AI오류'), expected, JSON.stringify(out.checks));
    assert.ok(out.records.every(e => e.kind !== 'alert' || e.executionKey === (e.alertKind === '감시AI오류' ? 'r/a' : undefined)),
      '정식 실행 주소는 점검 오류 줄에만 남는다');
  });
}

// KDN-TODO-1108: 겹친 뒤에는 앞 카드의 점검 대상 표기가 `a`에서 `r/a`로 바뀐다. 열린 오류와 실패 횟수는 같은 실행으로 이어져야 한다.
const errorRows = out => out.alerts.filter(e => e.alertKind === '감시AI오류').map(e => [e.id, e.resolved === true ? '닫힘' : '열림']);
const A_ERROR = `ai-call:progress:${REV}:a`, TWIN = card('a', {key: 'r2/a'});
function overlap(read) {
  const world = makeWorld(), store = read === 'stored' ? stored(world) : null;
  const add = (minute, row) => {
    const entry = {role: REV, ...row, t: new Date(epoch + minute * MIN).toISOString()};
    world.entries.push(entry); if (store) appendLedger(entry, store.home);
  };
  const meet = minute => { world.cards = [card('a'), TWIN]; add(minute, {kind: 'send', session: S, taskId: 'r2/a', executionKey: 'r2/a', by: BOSS}); };
  const finish = minute => add(minute, {kind: 'done', taskId: 'r/a', executionKey: 'r/a', result: 'ok'});
  return {world, store, meet, finish};
}
const failBoth = ({source, taskId}) => source === 'progress' && ['a', 'r/a'].includes(taskId) ? 'fail' : 'ok';
for (const read of ['array', 'stored']) {
  test(`KDN-TODO-1108: 겹친 뒤에도 앞 카드가 계속 실패하면 대상 하나로 세고 전체 장애로 올리지 않는다: ${read}`, async () => {
    const {world, store, meet} = overlap(read);
    const out = await watch(world, {cycles: 260, outcome: failBoth, ...store?.options, onCycle: m => { if (m === 100) meet(m); }});
    assert.ok(out.checks.some(c => c.taskId === 'r/a' && !c.ok), JSON.stringify(out.checks));
    assert.deepEqual(errorRows(out), [[A_ERROR, '열림']], JSON.stringify(out.checks));
  });

  test(`KDN-TODO-1108: 겹친 뒤 앞 카드의 점검이 성공하면 겹치기 전에 연 오류가 닫힌다: ${read}`, async () => {
    const {world, store, meet} = overlap(read);
    const out = await watch(world, {cycles: 260, outcome: failCard('a'), ...store?.options, onCycle: m => { if (m === 100) meet(m); }});
    assert.deepEqual(errorRows(out), [[A_ERROR, '열림'], [A_ERROR, '닫힘']], JSON.stringify(out.checks));
  });

  for (const when of ['겹치기 전 재시작', '겹친 뒤 재시작']) {
    test(`KDN-TODO-1108: 재시작해도 앞 카드가 끝나면 그 오류가 닫힌다: ${read}, ${when}`, async () => {
      const {world, store, meet, finish} = overlap(read), options = {outcome: failBoth, ...store?.options};
      const first = await watch(world, {cycles: 80, ...options});
      assert.deepEqual(errorRows(first), [[A_ERROR, '열림']]);
      if (when === '겹친 뒤 재시작') meet(80);
      const out = await watch(world, {from: 80, cycles: 80, ...options, onCycle: m => {
        if (m === 85 && when === '겹치기 전 재시작') meet(m);
        if (m === 90) finish(m);
      }});
      assert.deepEqual(out.of('감시AI오류'), [[90, '닫힘']], JSON.stringify([out.checks, errorRows(out)]));
      assert.deepEqual(openKinds(world), []);
    });
  }
}

test('KDN-TODO-1108: 겹친 뒤 처음 실패한 카드는 저마다 자기 주소로 오류를 열고 자기 성공으로만 닫는다', async () => {
  const {world, meet} = overlap('array');
  world.cards = [card('a'), TWIN]; meet(0);
  const out = await watch(world, {cycles: 400, onCycle: () => {},
    outcome: ({source, taskId, minute}) => source === 'progress' && taskId === 'r/a' && minute < 250 ? 'fail' : 'ok'});
  assert.deepEqual(errorRows(out), [[`ai-call:progress:${REV}:r/a`, '열림'], [`ai-call:progress:${REV}:r/a`, '닫힘']], JSON.stringify(out.checks));
});

test('KDN-TODO-1108: 업그레이드 전후 — 주소 칸이 없는 옛 줄로 열린 오류도 같은 대상으로 이어지고 성공하면 닫힌다', async () => {
  const world = makeWorld(), fail = {outcome: failCard('a')};
  await watch(world, {cycles: 40, legacyCalls: true, ...fail}); // 옛 감시기에서 한 번 실패
  const upgraded = await watch(world, {from: 40, cycles: 160, ...fail});
  assert.deepEqual(errorRows(upgraded), [[A_ERROR, '열림']], JSON.stringify(upgraded.checks));
  for (const e of world.entries) if (e.kind === 'alert') delete e.executionKey; // 옛 감시기가 남긴 경보 줄
  const later = await watch(world, {from: 200, cycles: 60});
  assert.deepEqual(errorRows(later), [[A_ERROR, '닫힘']], JSON.stringify(later.checks));
});

test('F02 진행 점검 성공으로 닫힌 정체 점검 오류는 한 번 실패로 다시 열리지 않고, 두 번·30분을 채우면 열린다', async () => {
  const world = makeWorld();
  const out = await watch(world, {cycles: 260, screen: m => m < 100 || m >= 170 ? STUCK : working(m),
    outcome: ({source}) => source === 'stall' ? 'fail' : 'ok'});
  const rows = out.of('감시AI오류'), after = out.checks.filter(c => c.source === 'stall' && c.minute >= 170);
  assert.deepEqual(rows.map(r => r[1]), ['열림', '닫힘', '열림'], JSON.stringify([rows, out.checks]));
  assert.ok(after.length >= 2 && after[1].minute - after[0].minute >= 30, JSON.stringify(after));
  assert.ok(rows[2][0] >= after[1].minute, `첫 실패(${after[0].minute}분)로 열리지 않는다: ${JSON.stringify(rows)}`);
});

test('F02 정체 점검 오류는 작업자가 다시 움직여 진행 점검이 성공하면 닫힌다', async () => {
  const world = makeWorld();
  const out = await watch(world, {cycles: 220, screen: m => m < 100 ? STUCK : working(m),
    outcome: ({source}) => source === 'stall' ? 'fail' : 'ok'});
  const rows = out.of('감시AI오류'), first = out.checks.find(c => c.source === 'progress' && c.ok && c.minute >= 100);
  assert.equal(rows.length, 2, JSON.stringify([rows, out.checks]));
  assert.ok(rows[0][0] < 100 && rows[1][1] === '닫힘' && rows[1][0] - first.minute <= 1, JSON.stringify([rows, first]));
  assert.ok(!openKinds(world).includes('감시AI오류'));
});

test('F02 진행 점검이 실패하면 정체 점검 오류를 닫지 않는다', async () => {
  const world = makeWorld();
  const out = await watch(world, {cycles: 130, screen: m => m < 100 ? STUCK : working(m), outcome: () => 'fail'});
  assert.ok(out.alerts.some(a => a.id === `ai-call:stall:${REV}:` && !a.resolved));
  assert.ok(!out.alerts.some(a => a.id === `ai-call:stall:${REV}:` && a.resolved));
});

test('F02 감시기 재시작으로 복원한 점검 오류도 같은 규칙으로 닫히고, 지금 카드의 것은 남는다', async () => {
  const world = makeWorld();
  await watch(world, {cycles: 80, outcome: failCard('a')});
  assert.deepEqual(openKinds(world), ['감시AI오류']);
  // 같은 카드 그대로 재시작: 닫히지도 다시 울리지도 않는다.
  const kept = await watch(world, {from: 80, cycles: 10, outcome: failCard('a')});
  assert.deepEqual(kept.of('감시AI오류'), []);
  // 카드를 바꾼 뒤 재시작: 첫 순회에 닫힌다.
  switchCard(90)(90, world);
  const changed = await watch(world, {from: 90, cycles: 3, outcome: failCard('a')});
  assert.deepEqual(changed.of('감시AI오류'), [[90, '닫힘']]);
  // 정체 점검 오류도 재시작 뒤 진행 점검 성공으로 닫힌다.
  const stalled = makeWorld();
  await watch(stalled, {cycles: 80, screen: () => STUCK, outcome: () => 'fail'});
  assert.ok(openKinds(stalled).includes('감시AI오류'));
  await watch(stalled, {from: 80, cycles: 60});
  assert.ok(!openKinds(stalled).includes('감시AI오류'), JSON.stringify(openKinds(stalled)));
});

// ── 12-26 F10 ──
const sysctl = pct => ['kern.memorystatus_vm_pressure_level: 1',
  'vm.swapusage: total = 9216.00M  used = 7498.31M  free = 1717.69M  (encrypted)',
  `vm.compressor.segment.total: ${pct * 10}`, 'vm.compressor.segment.limit: 1000',
  'vm.compressor.pages_compressed: 200', 'vm.compressor.pages_compressed_limit: 1000'].join('\n') + '\n';
// 맥 경로: 실제 readMachineMemory를 platform 'darwin'으로 부르고 명령 실행만 가짜로 바꾼다. 부른 명령을 센다.
function mac(samples, watchOptions = {}) {
  const commands = [], notices = [];let n = 0;
  const spawn = command => {
    commands.push(command);
    return command === '/usr/sbin/sysctl' ? {status: 0, stdout: sysctl(samples[Math.min(n++, samples.length - 1)])} : {status: 0, stdout: ''};
  };
  return {commands, notices, machine: createMachineMemoryWatch({spawn, read: () => readMachineMemory(spawn, 'darwin'),
    notify: (text, _spawn, opts) => { notices.push({text, key: opts.key}); return {via: 'system', error: null}; }, ...watchOptions})};
}
// 앞 감시기의 기록을 찾아 주지 않는다(previousAlert 없음): 앞 알림을 확인하지 못한 재시작이다.
const memoryRun = async (world, samples, {watchOptions, ...options} = {}) => {
  const m = mac(samples, watchOptions), out = await watch(world, {cycles: samples.length, judge: false, machineMemory: m.machine, ...options});
  return {...out, ...m, memory: out.of('기기메모리')};
};

test('F10 기기 메모리 경보가 열린 채 재시작해도 정상 관측 2번 뒤 닫힘이 원장에 남는다(맥 경로)', async () => {
  const world = makeWorld();
  assert.deepEqual((await memoryRun(world, [98])).memory, [[0, '열림']]);
  const since = world.entries.find(e => e.id === 'machine:memory').since;
  const after = await memoryRun(world, [40, 40, 40, 40], {from: 5});
  // 첫 측정은 원장을 읽기 전이라 세지 않는다. 이어받은 뒤의 두 번이 회복이다.
  assert.deepEqual(after.memory, [[7, '닫힘']]);
  const closed = after.alerts.find(a => a.id === 'machine:memory');
  assert.deepEqual([closed.since, closed.stage, closed.recipient, closed.delivered], [since, 2, '@user', false], '닫힘은 앞 사고의 것이다');
  assert.deepEqual([after.notices, after.mails, after.user], [[], [], []], '닫힘은 알림을 내지 않는다');
  assert.deepEqual(openKinds(world), []);
  // 이 경보의 판정은 sysctl만 읽는다. vm_stat·memory_pressure는 이 길에 없다.
  assert.deepEqual([...new Set(after.commands)], ['/usr/sbin/sysctl']);
  // 닫힌 뒤 다시 켜면 이어받을 것이 없다.
  assert.deepEqual((await memoryRun(world, [40, 40, 40], {from: 20})).memory, []);
});

for (const pct of [90, 97, 98]) {
  test(`F10 앞 알림을 확인하지 못한 재시작 직후 아직 ${pct}%면 첫 측정에서 한 번만 울리고, 닫혔다 다시 울리지 않는다`, async () => {
    const world = makeWorld();
    await memoryRun(world, [98]);
    const after = await memoryRun(world, [pct, pct, pct, 40, 40], {from: 5});
    assert.deepEqual(after.memory, [[5, '열림'], [9, '닫힘']]);
    assert.equal(after.notices.length, 1);
    assert.equal(after.alerts[0].since, epoch + 5 * MIN, '재시작 뒤 첫 위급은 지금처럼 새 사고다');
    assert.deepEqual(openKinds(world), []);
  });
}

test('F10 앞 알림을 확인하지 못한 재시작 뒤 80~90% 사이에서는 닫지도 울리지도 않고, 다시 90%가 되면 첫 위급으로 한 번 울린다', async () => {
  const world = makeWorld();
  await memoryRun(world, [98]);
  const after = await memoryRun(world, [85, 40, 85, 92, 92, 40, 40], {from: 5});
  assert.deepEqual(after.memory, [[8, '열림'], [11, '닫힘']]);
  assert.deepEqual([after.notices.length, after.alerts[0].stage, after.alerts[0].since], [1, 1, epoch + 8 * MIN]);
  assert.deepEqual(openKinds(world), []);
});

test('F10 열린 기록이 없으면 이어받지 않고, 원장을 늦게 읽어도 그 뒤 정상 관측 2번으로 닫는다', async () => {
  assert.deepEqual((await memoryRun(makeWorld(), [40, 40, 40, 40])).memory, []);
  const world = makeWorld();
  await memoryRun(world, [98]);
  let reads = 0;
  const late = await memoryRun(world, [40, 40, 40, 40], {from: 5,
    readEntries: () => { if (++reads <= 1) throw new Error('원장 읽기 실패'); return [...world.entries]; }});
  assert.deepEqual(late.memory, [[8, '닫힘']]);
});

// ── KDN-TODO-175 ── 앞 감시기가 이미 알린 위급이 이어지면 재시작해도 다시 울리지 않는다. 운영처럼 SQLite 원장에서 앞 기록을 찾는다.
// 가짜 시계의 시각과 견주도록 부팅 시각은 원장의 첫 시각보다 앞으로 둔다.
function memoryHome() {
  const world = makeWorld(), store = stored(world);
  const seek = (now, extra = {}) => readOngoingMachineAlert(store.home, {now, bootedAt: epoch - MIN, ...extra});
  const start = (samples, {from = 0, watchOptions, ...options} = {}) => memoryRun(world, samples,
    {from, ...store.options, ...options, watchOptions: {previousAlert: seek, ...watchOptions}});
  const put = entry => { world.entries.push(entry); appendLedger(entry, store.home); };
  return {world, home: store.home, seek, start, put};
}
const failedNotify = () => ({via: 'system', error: '전달 실패'});

test('KDN-TODO-175 이미 알린 위급이 이어지면 재시작을 되풀이해도 다시 울리지 않고, 회복하면 앞 사고로 한 번 닫힌다', async () => {
  const {world, start} = memoryHome();
  const first = await start([98]);
  assert.deepEqual([first.memory, first.notices.length], [[[0, '열림']], 1]);
  for (const from of [5, 10, 15]) {
    const again = await start([98, 97, 91], {from});
    assert.deepEqual([again.memory, again.notices], [[], []], `${from}분 재시작`);
  }
  const closed = await start([98, 85, 92, 40, 40, 40], {from: 20});
  assert.deepEqual([closed.memory, closed.notices], [[[24, '닫힘']], []], '80~90%를 오가도 같은 사고다');
  const row = closed.alerts.find(a => a.id === 'machine:memory');
  assert.deepEqual([row.since, row.stage, row.delivered], [epoch, 2, false]);
  assert.deepEqual(openKinds(world), []);
});

test('KDN-TODO-175 이미 알린 90%가 재시작 뒤 97%로 오르면 같은 사고로 한 번 더 울리고, 그 뒤 재시작에는 조용하다', async () => {
  const {start} = memoryHome();
  await start([92]);
  const raised = await start([93, 97, 98], {from: 5});
  assert.deepEqual(raised.memory, [[6, '열림']]);
  assert.deepEqual([raised.notices.length, raised.alerts[0].stage, raised.alerts[0].since], [1, 2, epoch]);
  const direct = memoryHome();
  await direct.start([92]);
  const first = await direct.start([97], {from: 5});
  assert.deepEqual([first.notices.length, first.alerts[0].since], [1, epoch], '재시작 첫 측정에서 올라도 바로 울린다');
  assert.deepEqual((await start([98], {from: 10})).notices, []);
});

test('KDN-TODO-175 회복이 기록된 뒤 다시 위급해지면 재시작 첫 측정에서 새 사고로 울린다', async () => {
  const {start} = memoryHome();
  assert.deepEqual((await start([98, 40, 40])).memory, [[0, '열림'], [2, '닫힘']]);
  const next = await start([90], {from: 5});
  assert.deepEqual([next.memory, next.notices.length, next.alerts[0].since], [[[5, '열림']], 1, epoch + 5 * MIN]);
});

test('KDN-TODO-175 앞 알림을 확인하지 못하면 지금처럼 울린다', async () => {
  const cases = {
    '전달 실패': async m => { await m.start([98], {watchOptions: {notify: failedNotify}}); },
    '기록 없음': async () => {},
    '단계 없음': async m => { m.put({kind: 'alert', id: 'machine:memory', alertKind: '기기메모리', level: 'RED', by: 'watch',
      recipient: '@user', since: epoch, delivered: true, t: new Date(epoch).toISOString()}); },
    '원장 읽기 실패': async m => { await m.start([98]); return {previousAlert: () => { throw new Error('database is locked'); }}; },
    '재부팅 뒤': async m => { await m.start([98]); return {previousAlert: now => m.seek(now, {bootedAt: epoch + MIN})}; },
  };
  for (const [label, prepare] of Object.entries(cases)) {
    const m = memoryHome(), watchOptions = await prepare(m) ?? {};
    const out = await m.start([98], {from: 5, watchOptions});
    assert.deepEqual([out.memory, out.notices.length], [[[5, '열림']], 1], label);
  }
});

test('KDN-TODO-175 감시가 15분 넘게 끊겼으면 그 사이를 모르므로 울리고, 최근까지 돌았으면 오래된 알림도 이어진다', async () => {
  const stopped = memoryHome();
  await stopped.start([98]);
  assert.equal((await stopped.start([98], {from: 16})).notices.length, 1);
  const running = memoryHome();
  await running.start(Array(120).fill(98)); // 2시간 전에 한 번 울리고 5분마다 순회 기록만 남았다
  assert.deepEqual((await running.start([98], {from: 125})).notices, []);
});

test('KDN-TODO-175 한 번 15분 넘게 끊긴 사고는 그 뒤 순회 기록이 생겨도 다시 이어지지 않는다 (986dce8a-1)', async () => {
  const early = memoryHome();
  await early.start([98]);
  assert.deepEqual((await early.start([85], {from: 16})).notices, []);
  assert.deepEqual([early.seek(epoch + 17 * MIN), (await early.start([98], {from: 17})).notices.length], [null, 1]);
  const middle = memoryHome();
  await middle.start(Array(6).fill(98)); // 0분에 울리고 0·5분에 순회 기록
  await middle.start([85], {from: 22});
  assert.deepEqual([middle.seek(epoch + 23 * MIN), (await middle.start([98], {from: 23})).notices.length], [null, 1]);
  // 다시 울린 뒤에는 그 알림이 새 기준이라 재시작에 조용하다.
  assert.deepEqual((await middle.start([98], {from: 28})).notices, []);
});

test('KDN-TODO-175 순회 기록의 시각을 읽지 못하면 이어졌는지 모르므로 없음으로 본다 (986dce8a-1)', async () => {
  const m = memoryHome();
  await m.start([98]);
  m.put({kind: 'watch-cycle', by: 'watch', t: '깨진 시각'});
  m.put({kind: 'watch-cycle', by: 'watch', t: new Date(epoch + 5 * MIN).toISOString()});
  assert.equal(m.seek(epoch + 6 * MIN), null);
});

test('KDN-TODO-175 시각이 거꾸로 기록됐으면 이어졌다는 증거가 아니므로 울리고, 같은 시각과 15분 경계는 이어진다 (603a8bb3-1)', async () => {
  const at = minute => new Date(epoch + minute * MIN).toISOString();
  const prepare = (alertAt, cycles) => {
    const m = memoryHome();
    m.put({kind: 'alert', id: 'machine:memory', alertKind: '기기메모리', level: 'RED', by: 'watch', recipient: '@user',
      since: epoch, stage: 2, delivered: true, t: at(alertAt)});
    for (const minute of cycles) m.put({kind: 'watch-cycle', by: 'watch', t: at(minute)});
    return m;
  };
  const cases = [
    ['알림·순회 60분 → 현재 1분', 60, [60], 1, 1],
    ['알림·순회 60분 → 순회 0분 → 현재 1분', 60, [60, 0], 1, 1],
    ['알림 0분 → 순회 10분 → 5분 → 현재 11분', 0, [10, 5], 11, 1],
    ['모두 같은 시각', 0, [0, 0], 0, 0],
    ['정확히 15분 간격', 0, [15, 30], 45, 0],
  ];
  const seen = [];
  for (const [label, alertAt, cycles, now] of cases) {
    const m = prepare(alertAt, cycles), found = m.seek(epoch + now * MIN);
    seen.push([label, found, (await m.start([98], {from: now})).notices.length]);
  }
  assert.deepEqual(seen, cases.map(([label, , , , rings]) => [label, rings ? null : {since: epoch, stage: 2}, rings]));
});

test('KDN-TODO-175 부팅 시각의 기본값도 넘겨받은 now에서 잰다 (16c55f78-3)', () => {
  const {home, put} = memoryHome(), old = Date.parse('2020-01-01T00:00:00Z');
  put({kind: 'alert', id: 'machine:memory', alertKind: '기기메모리', level: 'RED', by: 'watch', recipient: '@user',
    since: old, stage: 2, delivered: true, t: new Date(old).toISOString()});
  assert.deepEqual(readOngoingMachineAlert(home, {now: old + 1000}), {since: old, stage: 2});
});

test('KDN-TODO-175 앞 기록은 종류 색인으로 마지막 줄만 찾고, 저장소가 없거나 잠겨 있으면 짧게 끝나며 없음으로 본다', async () => {
  const {home, start, seek, put} = memoryHome();
  await start([98]);
  for (let n = 0; n < 50; n++) put({kind: 'alert', id: `other:${n}`, alertKind: '정체', text: 'machine:memory', t: new Date(epoch).toISOString()});
  assert.deepEqual(seek(epoch + 5 * MIN), {since: epoch, stage: 2});
  assert.equal(readOngoingMachineAlert(path.join(home, 'none'), {now: epoch, bootedAt: 0}), null);
  const lock = openDatabase(home);
  try {
    lock.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');
    const began = performance.now();
    assert.throws(() => seek(epoch + 5 * MIN, {timeoutMs: 50}), /locked/);
    assert.ok(performance.now() - began < 5000);
  } finally { lock.close(); }
});

// ── 12-25 F13 ──
const cut = `• Reconnecting... 2/5 (9m 34s • esc to interrupt)\n\n› `;
test('F13 세션 죽음에 흡수된 경보는 escalatedTo 닫힘 한 줄을 남기고, 역할이 돌아오면 열린 경보가 없다', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-absorb-')), repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-absorb-repo-')));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  const world = makeWorld();
  // 오늘 패널은 역할이 맡은 살아 있는 실행 카드로 경보를 고른다. 같은 홈에 카드를 하나 둔다.
  const cards = new CardStore(home), made = cards.create({repo: 'r', id: 'a', repoPath: repo, title: '실행', body: '# 실행', by: '사람'});
  cards.update(made.key, {status: 'assigned', scope: '범위', board: 'q', role: REV, rallyId: 'q', rallyTitle: '묶음',
    rallyRound: '1', rallyStep: 'implementation'}, {revision: made.revision, by: BOSS, note: '배정'});
  for (const e of world.entries) appendLedger(e, home);
  const url = new URL('http://localhost/api/dashboard/today'); url.searchParams.append('project', repo);
  const today = () => createDashboardTodayReader(home, {listSessions: () => []})(url).attention.alerts.items.map(a => a.id);
  const seen = {};
  // 2~4분 끊김, 5~8분 세션 없음, 9분에 다시 띄워 정상.
  const out = await watch(world, {cycles: 14, judge: false, record: e => appendLedger(e, home), alive: m => m < 5 || m > 8, pid: m => m > 8 ? 11 : 1,
    screen: m => m >= 2 && m < 5 ? cut : working(m), onCycle: (m, w) => {
      if (m === 5) seen.cut = today();
      if (m === 8) seen.dead = today();
      if (m !== 9) return;
      // 역할을 다시 띄우고 같은 카드를 다시 발령한다.
      const t = new Date(epoch + m * MIN).toISOString();
      for (const row of [{kind: 'start', role: REV, session: S, panePid: 11, t},
        {kind: 'send', role: REV, session: S, taskId: 'a', executionKey: 'r/a', by: BOSS, t}]) { w.entries.push(row); appendLedger(row, home); }
    }});
  const id = out.alerts.find(a => a.alertKind === '끊김').id, death = `death:${S}`;
  assert.deepEqual(out.of('끊김'), [[2, '열림'], [5, '닫힘']], '흡수된 경보마다 닫힘은 한 줄이다');
  assert.deepEqual(out.of('죽음'), [[5, '열림'], [9, '닫힘']]);
  const closed = out.alerts.find(a => a.id === id && a.resolved);
  assert.deepEqual([closed.escalatedTo, closed.recipient, closed.delivered], [death, null, false]);
  // 새 종류·새 칸이 없다: 칸은 놀고 있음 1단 승격의 닫힘 줄이 쓰는 것뿐이다.
  assert.deepEqual(Object.keys(closed).filter(k => k !== 'minute' && closed[k] !== undefined).sort(),
    ['alertKind', 'by', 'delivered', 'escalatedTo', 'id', 'kind', 'level', 'recipient', 'resolved', 'role', 'session', 't']);
  assert.deepEqual([seen.cut, seen.dead], [[id], [death]], '오늘 패널: 죽어 있는 동안에는 종료 의심만 열려 있다');
  assert.deepEqual([openKinds(world), today(), seedAlertState(world.entries).active], [[], [], []]);
  assert.deepEqual(openAlerts(readLedger(home)).items, []);
  // 흡수는 새 알림이 아니다: 받은 우편은 끊김·종료 의심 각 1통.
  assert.deepEqual(out.mails.map(m => m.minute), [2, 5]);
  // 다시 켜도 되살아나거나 다시 닫지 않는다.
  assert.deepEqual((await watch(world, {from: 14, cycles: 3, judge: false, pid: () => 11})).alerts, []);
});

test('F13 사용자에게 갔던 경보가 죽음에 흡수될 때, 디스코드에 올라간 글이 없으면 흡수된 경보로는 아무것도 나가지 않는다', async () => {
  // 올라간 글이 있을 때 그 글만 고치는 것은 watch-alert-leave-post.test.mjs가 본다(TODO-1040).
  // 상위가 없는 관계표라 경보가 사용자에게 간다. 알림 정책이 기록하는 가짜 받는 곳(KADAN_TEST_NOTIFY_SINK)으로 종류를 센다.
  const sink = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-absorb-sink-')), 'notify.jsonl');
  const before = process.env.KADAN_TEST_NOTIFY_SINK; process.env.KADAN_TEST_NOTIFY_SINK = sink;
  const lines = () => { try { return fs.readFileSync(sink, 'utf8').trim().split('\n').map(l => JSON.parse(l).message); } catch { return []; } };
  const world = makeWorld(), counts = {};
  try {
    const out = await watch(world, {cycles: 8, judge: false, parents: new Map([[REV, '@user']]), superRole: null, alive: m => m < 5,
      screen: m => m >= 2 ? cut : working(m), onCycle: m => { counts[m] = lines(); }});
    assert.deepEqual(out.of('끊김'), [[2, '열림'], [5, '닫힘']]);
    assert.equal(counts[5].filter(m => m.includes('끊김')).length, 1, JSON.stringify(counts[5]));
    const added = lines().slice(counts[5].length);
    assert.ok(added.length > 0 && added.every(m => m.includes('세션 종료 의심')), JSON.stringify(added));
    assert.ok(!lines().some(m => m.includes('해결됨')), '해결됨으로 고치지 않는다');
  } finally { if (before === undefined) delete process.env.KADAN_TEST_NOTIFY_SINK; else process.env.KADAN_TEST_NOTIFY_SINK = before; }
});

test('F13 흡수된 시작 보고 누락은 해소가 아니다: 같은 발령·같은 세션이 돌아와 다시 멈추면 지금처럼 다시 알린다', async () => {
  const world = makeWorld([card('a', {activity: undefined, activityAt: undefined, activityRole: undefined})]);
  const out = await watch(world, {cycles: 40, judge: false, startReportGraceMs: 5 * MIN, alive: m => m < 15 || m > 17, screen: () => STUCK});
  const rows = out.of('시작보고누락');
  assert.deepEqual(rows.map(r => r[1]), ['열림', '닫힘', '열림'], JSON.stringify(rows));
  assert.equal(rows[1][0], 15);
});

// ── 12-25 F14 ──
const frozen = () => STUCK, prompt = () => PROMPT;
const has = (out, kind) => out.alerts.some(a => a.alertKind === kind && !a.resolved);
test('F14 순회가 일하느라 간격의 3배를 넘긴 것은 잠든 시간이 아니다: 정체·멈춤 시간이 쌓인다', async () => {
  // 순회마다 3분 일하고 1분 쉰다(시작 사이 4분 > 간격 1분의 3배).
  const slow = await watch(makeWorld(), {cycles: 8, judge: false, screen: frozen, work: () => 3 * MIN});
  assert.ok(has(slow, '정체'), JSON.stringify(slow.alerts.map(a => [a.minute, a.alertKind])));
  const idle = await watch(makeWorld(), {cycles: 5, judge: false, screen: prompt, work: () => 3 * MIN});
  assert.ok(has(idle, '멈춤'), JSON.stringify(idle.alerts.map(a => [a.minute, a.alertKind])));
  // 느린 순회가 한 번만 끼어도 쌓인 시간을 버리지 않는다: 끼지 않은 때와 같은 순회에 울린다.
  const once = await watch(makeWorld(), {cycles: 5, judge: false, screen: frozen, work: c => c === 1 ? 4 * MIN : 0});
  assert.ok(has(once, '정체'), JSON.stringify(once.alerts.map(a => [a.minute, a.alertKind])));
});

test('F14 같은 값을 쓰는 큐 대기·대기 시간 상한·선택 창도 느린 순회에서 쌓이고, 매번 잠들면 쌓이지 않는다', async () => {
  const asleep = {work: () => 0, pause: () => 10 * MIN}, slow = {work: () => 3 * MIN};
  const waiting = () => makeWorld([card('a', {activity: 'waiting', activityAt: new Date(epoch + 1).toISOString(), note: '답 대기'})]);
  for (const [kind, world, cycles, screen] of [
    ['큐대기', makeWorld, 6, () => `이전 출력\n❭ ${QUEUE_BANNER}\n`],
    ['대기중장기정지', waiting, 20, () => STUCK],
    ['선택창', makeWorld, 2, () => genericDialog()]]) {
    const run = timing => watch(world(), {cycles, judge: false, screen, ...timing});
    const out = await run(slow);
    assert.ok(has(out, kind), `${kind} ${JSON.stringify(out.alerts.map(x => [x.minute, x.alertKind]))}`);
    assert.ok(!has(await run(asleep), kind), kind);
  }
});

test('F14 순회 사이에 오래 멈춘 것(맥북 덮개)은 지금처럼 잠든 시간이다: 느린 순회와 겹쳐도 세지 않는다', async () => {
  for (const work of [() => 0, () => 3 * MIN]) for (const screen of [frozen, prompt]) {
    const slept = await watch(makeWorld(), {cycles: 6, judge: false, screen, work, pause: () => 10 * MIN});
    assert.deepEqual(slept.alerts.filter(a => ['정체', '멈춤'].includes(a.alertKind)), [], '매번 잠들면 쌓이지 않는다');
  }
  // 경계: 쉰 시간이 간격의 딱 3배면 잠이 아니고, 넘으면 잠이다.
  const edge = extra => watch(makeWorld(), {cycles: 5, judge: false, screen: frozen, work: () => 2 * MIN, pause: () => 3 * MIN + extra});
  assert.ok(has(await edge(0), '정체'));
  assert.ok(!has(await edge(1), '정체'));
});

// 둘째 순회에 21분을 끼워 넣는다. 깨어 있던 시간이 기준(정체 5분·멈춤 4분)보다 짧은 동안 울리면 안 된다.
test('KDN-TODO-1031 순회 도중 맥이 잠든 시간은 일한 시간이 아니다: 정체·멈춤이 울리지 않고, 깨어서 일한 21분은 울린다', async () => {
  const mid = c => c === 1 ? 21 * MIN : 0;
  for (const [kind, screen] of [['정체', frozen], ['멈춤', prompt]]) {
    const run = more => watch(makeWorld(), {cycles: 4, judge: false, screen, ...more});
    assert.ok(!has(await run({}), kind), `${kind} 잠들지 않음`);
    assert.ok(!has(await run({asleep: mid}), kind), `${kind} 순회 도중 21분 잠듦`);
    assert.ok(has(await run({work: mid}), kind), `${kind} 깨어서 21분 일함`);
    assert.ok(has(await run({asleep: mid, awakeNow: () => null}), kind), `${kind} 시계를 못 읽으면 예전처럼 센다`);
    assert.ok(has(await run({asleep: mid, cycles: 12}), kind), `${kind} 잠든 뒤에도 진짜 멈춰 있으면 울린다`);
  }
});

test('KDN-TODO-1031 원장 잠금으로 건너뛴 순회 도중에 잠들어도 일한 시간으로 세지 않는다', async () => {
  const busy = Object.assign(new Error('database is locked'), {errcode: 5});
  for (const [timing, expected] of [['asleep', false], ['work', true]]) {
    let n = 0;
    const out = await watch(makeWorld(), {cycles: 4, judge: false, screen: frozen,
      [timing]: c => c === 1 ? 21 * MIN : 0,
      readDecisions: () => { if (n++ === 1) throw busy; return []; }});
    assert.equal(has(out, '정체'), expected, timing);
  }
});

test('F14 원장 잠금으로 건너뛴 느린 순회도 일한 시간으로 뺀다', async () => {
  const busy = Object.assign(new Error('database is locked'), {errcode: 5}), world = makeWorld();
  let n = 0;
  // 셋째 순회는 화면 목록을 읽느라 4분을 쓴 뒤 원장 잠금으로 버려진다.
  const out = await watch(world, {cycles: 6, judge: false, screen: frozen, work: c => c === 2 ? 4 * MIN : 0,
    readDecisions: () => { if (n++ === 2) throw busy; return []; }});
  assert.ok(has(out, '정체'), JSON.stringify(out.alerts.map(a => [a.minute, a.alertKind])));
});
