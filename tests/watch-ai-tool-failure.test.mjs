import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setImmediate} from 'node:timers/promises';
import {runWatch} from '../src/watch-runner.mjs';
import {WatchAI} from '../src/watch-ai.mjs';
import {formatAlertBody} from '../src/watch-alert-body.mjs';
import {eventSummary} from '../src/ledger-table.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {createDatabase, writeStorageMarker, storageVersion} from '../src/storage.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {cycleReads} from '../src/watch-reads.mjs';

// 점검 도구 실패가 사람에게 가는지를 감시 주기로 본다. 실제 WatchAI에 점검 프로세스만 가짜로 넣어 호출 기록이 원장에 남는 경로를 탄다.
// 사용자 알림은 감시기가 부르는 시스템 알림 실행(osascript)을 가로채 센다. 가짜 시계·가짜 화면, 역할 이름은 운영 이름이 아닌 가짜다.
// 원장 읽기는 감시 명령(src/commands/watch.mjs)과 같은 배선(우편 읽기 + 주기 읽기)이다.
const REV = 't-rev', BOSS = 't-boss', TOP = 't-top';
const IDLE = '────────\n❯\n────────\nworkspace\nmodel\npermissions';
const letters = n => [...String(n)].map(d => 'ghijklmnop'[d]).join('');
// 대상 셋: 작업 진행 점검(REV, 30분마다)과 감독 응답 점검(BOSS·TOP, 1시간마다).
const PROGRESS = `progress:${REV}:a`, HEALTH_BOSS = `supervisor-health:${BOSS}:`, HEALTH_TOP = `supervisor-health:${TOP}:`;

// top: 최상위 감독 이름. `kadan-`으로 시작하면 슈퍼 먼저 길(슈퍼 → 15분 뒤 사용자)을 탄다.
function setup(top = TOP) {
  const roles = [top, BOSS, REV];
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-tool-fail-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  const epoch = Date.now() + 1_000, t = new Date(epoch).toISOString();
  for (const [i, role] of roles.entries()) appendLedger({kind: 'start', role, session: `kadan-${role}`, panePid: i + 1, t}, home);
  appendLedger({kind: 'send', role: REV, session: `kadan-${REV}`, taskId: 'a', executionKey: 'r/a', by: BOSS, t}, home);
  const cards = [{id: 'a', key: 'r/a', role: REV, board: 't', status: 'assigned', workType: 'execution', activity: 'running', activityRole: REV, activityAt: t, at: t, by: REV}];
  return {home, epoch, cards, roles, tree: new Map([[REV, BOSS], [BOSS, top], [top, '@user']])};
}

// outcome({key, n, minute}) → 'ok' | 'missing' | 'failed' | 'timeout'. key는 `종류:역할:실행`, n은 그 대상의 몇 번째 점검인지(1부터).
// 같은 env로 from을 바꿔 다시 부르면 감시기 재시작이다.
// settings: {key, n, minute} → 그 점검이 읽을 실행 모델 설정(없으면 WatchAI가 격리 홈을 읽어 설정 없음이 된다).
// spawns에는 점검 프로세스를 부른 대상(key)이 쌓인다.
// machineMemory: 감시기가 순회마다 한 번 재는 기기 메모리(가짜 표본).
async function watch(env, {from = 0, until, outcome = () => 'ok', ai: fakeAI = null, settings = null,
  machineMemory = null}) {
  const {home, epoch, cards, roles: names, tree} = env, controller = new AbortController();
  const userNotes = [], roleMessages = [], prints = [], spawns = [], counts = env.counts ??= new Map();
  let minute = from;
  const clock = () => epoch + minute * 60_000, iso = () => new Date(clock()).toISOString();
  // breakDelivery가 켜진 동안은 보고의 전달과 전달 기록 쓰기가 실패한다(판정 기록은 이미 원장에 남은 뒤다).
  let breakDelivery = false, asked = null;
  const record = entry => {
    if (breakDelivery && entry.kind === 'watch-ai-delivery') throw new Error('전달 기록 쓰기 실패');
    return appendLedger({...entry, t: entry.t ?? iso()}, home);
  };
  let mailRoles = [];
  const mailReader = createWatchMailReader(home, null, {readCards: () => cards, readWorks: () => [], readRoles: () => mailRoles});
  const reads = cycleReads({readEntries: mailReader.readEntries, readCards: () => cards, readWorks: () => [], version: () => storageVersion(home)});
  const floor = {list: () => names.map((role, i) => ({session: `kadan-${role}`, pid: i + 1})),
    // 작업자는 일하는 중(시계가 움직임), 감독은 빈 입력창. 감독 화면은 한 시간마다 글자 하나가 바뀌어 같은 화면 재사용으로 점검을 건너뛰지 않는다.
    read: session => session === `kadan-${REV}` ? `⏺ 작업 ${letters(minute)}\n\n✻ Working… (${minute}m 0s · esc to interrupt)\n\n${IDLE}`
      : `⏺ 기다리는 중 ${letters(Math.floor(minute / 60))}\n\n${IDLE}`};
  const ai = fakeAI ?? new WatchAI({home, now: clock, readCards: () => cards, readWorks: () => [], floor, record,
    ...(settings ? {readSettings: () => settings(asked)} : {}),
    send: (role, message) => {
      if (breakDelivery) throw Object.assign(new Error('전달 실패'), {delivery: 'not-sent'});
      roleMessages.push({role, message, minute});
    },
    spawn: async (_command, options) => {
      const id = options.env.KADAN_JUDGE_REQUEST;
      const request = readLedger(home).find(e => e.kind === 'watch-ai-request' && e.requestId === id);
      const key = `${request.source}:${request.role}:${request.taskId || ''}`, n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      spawns.push(key);
      const result = outcome({key, n, minute});
      // 정상 판정: 일하는 작업자는 진행중, 기다리는 감독은 입력대기.
      if (result === 'ok') { ai.reports.submit(id, request.source === 'progress' ? '진행중' : '입력대기', '정상'); return {status: 0, stdout: ''}; }
      if (result === 'missing') return {status: 0, stdout: '입력대기'}; // 판정은 정했지만 보고 명령이 끝나지 못했다
      // 판정은 원장에 기록됐지만 전달과 전달 기록이 끝나지 못했다. verdict를 주면 그 판정으로, 없으면 입력대기로 보고한다.
      if (result?.undelivered) {
        breakDelivery = true;
        try { ai.reports.submit(id, result.undelivered, '판정 이유'); } catch { /* 전달 기록 실패 */ } finally { breakDelivery = false; }
        return {status: 0, stdout: ''};
      }
      if (result === 'failed') return {status: 1, stdout: ''};
      return {status: null, error: {code: 'ETIMEDOUT'}};
    }});
  if (settings) {
    // 설정은 점검을 부르는 순간 바로 읽는다. 어느 대상의 몇 번째 점검인지 먼저 적어 둔다.
    const run = ai.run.bind(ai), times = new Map();
    ai.run = options => {
      const key = `${options.source}:${options.role}:${options.taskId || ''}`, n = (times.get(key) ?? 0) + 1;
      times.set(key, n);
      asked = {key, n, minute};
      return run(options);
    };
  }
  const load = os.loadavg; os.loadavg = () => [0, 0, 0];
  try {
    await runWatch({
      signal: controller.signal, intervalMs: 60_000, stallN: 5, stallAfterMs: 300_000, parents: tree, routes: new Map(), superRole: names[0],
      judgeCmd: 'fake', ai, now: clock, floor, machineMemory,
      readEntries: reads.readEntries, readMailLetters: mailReader.letters, projectEntries: mailReader.project, reads,
      rememberObservedRoles: roles => { mailRoles = roles; },
      readCards: reads.readCards, readWorks: reads.readWorks, record,
      sendAlert: (role, message) => roleMessages.push({role, message, minute}),
      print: line => prints.push(String(line)),
      spawn: (command, args) => { if (command === 'osascript') userNotes.push({minute, text: String(args?.[1] ?? '')}); return {status: 0, stdout: ''}; },
      sleep: async () => { await setImmediate(); minute += 1; if (minute >= until) controller.abort(); },
    });
  } finally { os.loadavg = load; }
  const ledger = readLedger(home);
  return {userNotes, roleMessages, prints, ledger, spawns,
    calls: ledger.filter(e => e.kind === 'watch-ai-call').map(e => `${e.source}:${e.role}:${e.taskId || ''}=${e.reason}`),
    alerts: ledger.filter(e => e.kind === 'alert' && e.alertKind === '감시AI오류')};
}
const failAt = (target, ...numbers) => ({key, n}) => key === target && numbers.includes(n) ? 'missing' : 'ok';

test('점검 도구 실패 1회: 사람 알림 0건, 원장에는 호출 기록이 남는다', async () => {
  const out = await watch(setup(), {until: 200, outcome: failAt(HEALTH_BOSS, 1)});
  assert.deepEqual(out.userNotes, []);
  assert.deepEqual(out.alerts, [], '경보 기록도 만들지 않는다');
  assert.ok(out.calls.includes(`${HEALTH_BOSS}=report-missing`), '실패는 원장의 호출 기록으로 남는다(대시보드 감시 화면이 이 기록을 센다)');
  assert.ok(out.prints.some(line => line.includes('점검 도구 오류(기록만)') && line.includes(BOSS)), '감시 출력에 한 줄');
  assert.deepEqual(out.roleMessages, [], '역할 창에도 보내지 않는다');
});

test('성공이 끼면 다시 센다: 실패·성공·실패는 알리지 않는다', async () => {
  const out = await watch(setup(), {until: 260, outcome: failAt(HEALTH_BOSS, 1, 3)});
  assert.equal(out.calls.filter(c => c === `${HEALTH_BOSS}=report-missing`).length, 2);
  assert.deepEqual(out.userNotes, []);
});

test('같은 대상에서 연속 2번 실패: 두 번째 실패 때 1회 올리고, 계속 실패해도 다시 올리지 않으며, 성공하면 닫힌다', async () => {
  const reasons = {1: 'missing', 2: 'timeout', 3: 'failed', 4: 'missing'};
  const out = await watch(setup(), {until: 400, outcome: ({key, n}) => key === HEALTH_BOSS && reasons[n] ? reasons[n] : 'ok'});
  assert.equal(out.userNotes.length, 1, JSON.stringify(out.userNotes));
  const [note] = out.userNotes;
  assert.ok(note.minute >= 120 && note.minute <= 125, `두 번째 실패(약 2시간째) 때: ${note.minute}분`);
  for (const part of ['점검 도구 오류 — ', `감시기가 ${BOSS} 응답 상태 점검을 끝내지 못함`, '연속 2회', '대상 상태는 모름(대상이 멈췄다는 뜻이 아님)'])
    assert.ok(note.text.includes(part), `${part} / ${note.text}`);
  assert.ok(!note.text.includes('정상으로 보였음'), '기록된 판정이 없으면 대상 상태를 말하지 않는다');
  // 사유가 바뀌며 네 번 실패했지만 알림은 한 번이고, 다섯 번째 점검이 성공하면 닫힘 기록이 남는다.
  assert.deepEqual(out.alerts.map(a => [a.id, a.resolved === true]), [[`ai-call:${HEALTH_BOSS}`, false], [`ai-call:${HEALTH_BOSS}`, true]]);
});

test('여러 대상이 잇달아 실패(도구 전체 장애): 대상별 횟수와 별개로 1회만 올린다', async () => {
  // 60분부터 모든 점검이 실패한다. 대상마다 한두 번씩만 실패한 시점에 전체 장애로 한 번 올라가고, 대상별 경보는 따로 올리지 않는다.
  const out = await watch(setup(), {until: 200, outcome: ({minute}) => minute >= 60 ? 'failed' : 'ok'});
  assert.equal(out.userNotes.length, 1, JSON.stringify(out.userNotes.map(n => [n.minute, n.text.slice(0, 60)])));
  const [note] = out.userNotes;
  assert.ok(note.minute < 100, `첫 실패 뒤 15분이 지난 다음 실패에서: ${note.minute}분`);
  assert.match(note.text, /점검 도구 오류 — 감시기의 점검이 여러 대상\(\d+개\)에서 잇달아 실패/u);
  assert.deepEqual(out.alerts.map(a => a.id), ['ai-call:all']);
  for (const target of [PROGRESS, HEALTH_BOSS, HEALTH_TOP]) assert.ok(out.calls.includes(`${target}=call-failed`), target);
});

test('도구 전체 장애 경보는 성공한 점검이 하나 오면 닫히고, 그 뒤의 한 번 실패는 다시 조용하다', async () => {
  const out = await watch(setup(), {until: 330, outcome: ({key, minute}) => minute >= 60 && minute < 130 || key === HEALTH_TOP && minute >= 290 ? 'failed' : 'ok'});
  assert.equal(out.userNotes.length, 1);
  assert.deepEqual(out.alerts.map(a => [a.id, a.resolved === true]), [['ai-call:all', false], ['ai-call:all', true]]);
});

test('보류된 채 재시작해 이어받은 점검 오류 경보는 한 번만 가고, 전달된 기록에 보류 표시가 남지 않아 또 재시작해도 다시 가지 않는다', async () => {
  const env = setup(), outcome = failAt(PROGRESS, 1, 2, 3, 4, 5, 6, 7, 8);
  const sent = await watch(env, {until: 70, outcome});
  assert.equal(sent.userNotes.length, 1);
  // 앞 감시기가 남긴 마지막 기록이 보류였던 원장(슈퍼감독 창이 입력 보호로 막혔을 때의 모양).
  const {t: _t, ...row} = sent.alerts.at(-1);
  appendLedger({...row, recipient: TOP, delivered: false, held: true, heldCode: 'KADAN_HUMAN_ACTIVE',
    t: new Date(env.epoch + 70 * 60_000).toISOString()}, env.home);
  const second = await watch(env, {from: 71, until: 74, outcome});
  assert.deepEqual([second.userNotes.length, second.alerts.at(-1).delivered, second.alerts.at(-1).held], [1, true, undefined]);
  const third = await watch(env, {from: 74, until: 77, outcome});
  assert.deepEqual([third.userNotes, third.alerts.length], [[], second.alerts.length]);
});

test('감시기 재시작: 이미 올린 경보는 열린 채 복원되어 계속 실패해도 다시 알리지 않고, 횟수는 원장에서 이어 센다', async () => {
  // 재시작 전에 한 번 실패(알림 없음) → 재시작 뒤 두 번째 실패에서 올라간다: 횟수가 원장에서 이어진다.
  const counted = setup(), boss = failAt(HEALTH_BOSS, 1, 2, 3);
  assert.deepEqual((await watch(counted, {until: 90, outcome: boss})).userNotes, []);
  const after = await watch(counted, {from: 90, until: 200, outcome: boss});
  assert.equal(after.userNotes.length, 1);
  assert.match(after.userNotes[0].text, /연속 2회/u);
  // 올린 뒤 재시작해도 같은 경보를 다시 알리지 않는다(세 번째 실패).
  const again = await watch(counted, {from: 200, until: 330, outcome: boss});
  assert.equal(again.calls.filter(c => c === `${HEALTH_BOSS}=report-missing`).length, 3);
  assert.deepEqual(again.userNotes, []);
  assert.deepEqual(again.alerts.filter(a => !a.resolved).map(a => a.id), [`ai-call:${HEALTH_BOSS}`], '열린 경보는 하나 그대로');
});

test('전달 기록이 없는 문제 판정은 도구 실패만이 아니므로 한 번이어도 바로 알린다', async () => {
  let called = false;
  const ai = {reports: {retire: () => {}}, run: async options => {
    if (options.source !== 'supervisor-health' || options.role !== BOSS || called) return {ok: true, reason: 'reported'};
    called = true;
    return {ok: false, reason: 'report-incomplete', requestId: 'req-1', verdict: '정체', deliveredRecipients: []};
  }};
  const out = await watch(setup(), {until: 90, ai});
  assert.equal(out.userNotes.length, 1);
  assert.match(out.userNotes[0].text, /기록된 판정: 정체\(판정은 기록됐지만 따로 전달됐는지는 확인 안 됨\)/u);
});

test('호출 기록을 남기지 못한 실패(준비·저장 단계 오류)도 같은 기록으로 남겨 같은 기준으로 센다', async () => {
  let n = 0;
  const ai = {reports: {retire: () => {}}, run: async options => {
    if (options.source !== 'supervisor-health' || options.role !== BOSS) return {ok: true, reason: 'reported'};
    n += 1;
    if (n <= 2) throw new Error('저장 실패');
    return {ok: true, reason: 'reported'};
  }};
  const out = await watch(setup(), {until: 200, ai});
  assert.deepEqual(out.calls.filter(c => c.startsWith(HEALTH_BOSS)), [`${HEALTH_BOSS}=report-error`, `${HEALTH_BOSS}=report-error`]);
  assert.equal(out.userNotes.length, 1, '두 번째 실패에서 한 번');
});

// 감시 AI 후보 둘이 있는 설정. blocked({key, n, minute})가 참인 점검에서는 둘 다 정책으로 막혀 있다.
const ALL_BLOCKED = '감시 AI 후보가 모두 막힘';
const watchSettings = blocked => call => ({version: 1, revision: 1, activePreset: 'main',
  presets: {main: {roles: {watch: {runner: 'codex', model: 'gpt-t-1', effort: 'low'}},
    fallback: {watch: [{runner: 'codex', model: 'gpt-t-2', effort: 'low'}]}}},
  blocked: blocked(call) ? ['gpt-t-1', 'gpt-t-2'].map(model => ({model, roles: ['watch'], reason: '시험 차단'})) : []});
const blockedCall = `${HEALTH_BOSS}=all-blocked`;

test('TODO-943 감시 AI 후보가 모두 막힌 점검 1회: 아무것도 부르지 않고 기록만 남긴다', async () => {
  const out = await watch(setup(), {until: 200, settings: watchSettings(({key, n}) => key === HEALTH_BOSS && n === 1)});
  assert.deepEqual([out.userNotes, out.alerts, out.roleMessages], [[], [], []]);
  const own = out.calls.filter(call => call.startsWith(HEALTH_BOSS));
  assert.equal(own.filter(call => call === blockedCall).length, 1);
  assert.equal(out.spawns.filter(key => key === HEALTH_BOSS).length, own.length - 1, '막힌 점검은 프로세스를 부르지 않는다');
  assert.ok(out.prints.some(line => line.includes('점검 도구 오류(기록만)') && line.includes(BOSS)), '감시 출력에 한 줄');
});

test('TODO-943 같은 대상이 연속으로 막히면 두 번째에 1회만 올리고, 차단이 풀려 점검이 되면 닫는다', async () => {
  const out = await watch(setup(), {until: 400, settings: watchSettings(({key, n}) => key === HEALTH_BOSS && n <= 4)});
  assert.equal(out.calls.filter(call => call === blockedCall).length, 4);
  assert.equal(out.userNotes.length, 1, JSON.stringify(out.userNotes));
  const [note] = out.userNotes;
  assert.ok(note.minute >= 120 && note.minute <= 125, `두 번째 실패(약 2시간째) 때: ${note.minute}분`);
  assert.ok(note.text.includes(`점검을 끝내지 못함(${ALL_BLOCKED}, 연속 2회`), note.text);
  assert.deepEqual(out.alerts.map(a => [a.id, a.resolved === true]), [[`ai-call:${HEALTH_BOSS}`, false], [`ai-call:${HEALTH_BOSS}`, true]]);
});

test('TODO-943 여러 대상이 잇달아 막히면 기존 도구 전체 장애 경보 하나로 올리고, 점검이 되면 닫는다', async () => {
  const out = await watch(setup(), {until: 330, settings: watchSettings(({minute}) => minute >= 60 && minute < 200)});
  assert.equal(out.userNotes.length, 1, JSON.stringify(out.userNotes));
  assert.match(out.userNotes[0].text, /여러 대상\(\d+개\)에서 잇달아 실패\(마지막: 감시 AI 후보가 모두 막힘, 연속 \d+회/u);
  assert.deepEqual(out.alerts.map(a => [a.id, a.resolved === true]), [['ai-call:all', false], ['ai-call:all', true]]);
  assert.equal(out.spawns.length, out.calls.filter(call => !call.endsWith('=all-blocked')).length);
});

test('TODO-943 대상별 경보 본문과 원장 한 줄 보기에 정해진 문구가 글자 그대로 들어간다', () => {
  const body = formatAlertBody({id: `ai-call:${HEALTH_BOSS}`, kind: '감시AI오류', role: BOSS, source: 'supervisor-health',
    reason: 'all-blocked', failCount: 2, failMinutes: 60});
  assert.ok(body.includes(`점검을 끝내지 못함(${ALL_BLOCKED}, 연속 2회·60분째)`), body);
  assert.ok(eventSummary({kind: 'watch-ai-call', reason: 'all-blocked'}).includes(ALL_BLOCKED));
});

test('감시 보고 저장소 정리 실패는 한 주기면 조용하고 3주기 연속이면 올린다', async () => {
  const failing = minutes => { let cycle = 0; return {reports: {retire: () => { cycle += 1; if (minutes.includes(cycle)) throw new Error('잠금'); }}, run: async () => ({ok: true, reason: 'reported'})}; };
  assert.deepEqual((await watch(setup(), {until: 20, ai: failing([3, 7, 8])})).userNotes, []);
  const out = await watch(setup(), {until: 20, ai: failing([3, 4, 5])});
  assert.equal(out.userNotes.length, 1);
  assert.match(out.userNotes[0].text, /점검 도구 오류 — 감시 보고 저장소 정리가 연속으로 실패/u);
});

// 검수 지적: 판정 낱말은 정상(입력대기)이어도, 진행 중 카드의 담당이 묻지 않고 입력 대기면 보고 저장소가 '알릴 문제'로 기록한다.
// 그 전달 기록이 끝나지 못한 것은 도구 실패만이 아니다: 문제 판정이 아무에게도 안 갔을 수 있어 한 번이어도 바로 올린다.
test('알리라고 기록된 판정(입력대기 + 질문 없음)의 전달 기록이 미완이면 한 번이어도 바로 올리고, 정상으로 보였다고 쓰지 않는다', async () => {
  const out = await watch(setup(), {until: 45, outcome: ({key, n}) => key === PROGRESS && n === 1 ? {undelivered: '입력대기'} : 'ok'});
  const report = out.ledger.find(e => e.kind === 'watch-ai-report' && e.role === REV);
  assert.equal(report.verdict, '입력대기');
  assert.equal(report.notify, true, '보고 저장소가 알릴 문제로 기록했다');
  assert.equal(report.idleWithoutAsk, true);
  assert.ok(out.calls.includes(`${PROGRESS}=report-incomplete`), JSON.stringify(out.calls));
  assert.equal(out.userNotes.length, 1, JSON.stringify(out.userNotes));
  const [note] = out.userNotes;
  assert.match(note.text, /점검 도구 오류 — /u);
  assert.match(note.text, /기록된 판정: 입력대기 — 알릴 문제로 기록됨\(판정은 기록됐지만 따로 전달됐는지는 확인 안 됨\)/u);
  assert.ok(!note.text.includes('정상으로 보였음') && !note.text.includes('대상 상태는 모름'), note.text);
});

test('대조: 같은 실패에서 판정이 정체여도 바로 올린다(기존 예외 경로)', async () => {
  const out = await watch(setup(), {until: 45, outcome: ({key, n}) => key === PROGRESS && n === 1 ? {undelivered: '정체'} : 'ok'});
  assert.equal(out.userNotes.length, 1);
  assert.match(out.userNotes[0].text, /기록된 판정: 정체\(판정은 기록됐지만 따로 전달됐는지는 확인 안 됨\)/u);
});

test('KDN-TODO-1108: 진행 점검의 호출·경보 줄에는 정식 실행 주소가 남고, 감독 점검 줄의 모양은 그대로다', async () => {
  const env = setup(), out = await watch(env, {until: 130, outcome: ({key}) => key === PROGRESS ? 'missing' : 'ok'});
  const calls = out.ledger.filter(e => e.kind === 'watch-ai-call');
  assert.ok(calls.some(e => e.source === 'progress') && calls.some(e => e.source === 'supervisor-health'));
  for (const e of calls) assert.equal(e.executionKey, e.source === 'progress' ? 'r/a' : undefined);
  assert.deepEqual(out.alerts.map(e => [e.id, e.taskId, e.executionKey]), [[`ai-call:${PROGRESS}`, 'a', 'r/a']]);
  // 호출 기록을 남기지 못한 실패는 감시기가 같은 모양으로 남긴다.
  const broken = {reports: {retire: () => {}}, run: async ({source}) => {
    if (source === 'progress') throw new Error('저장 실패');
    return {ok: true, reason: 'reported'};
  }};
  const own = (await watch(setup(), {until: 40, ai: broken})).ledger.filter(e => e.kind === 'watch-ai-call');
  assert.deepEqual(own.map(e => [e.reason, e.taskId, e.executionKey]), [['report-error', 'a', 'r/a']]);
});

// ---- KDN-TODO-484: 보고 누락 알림에는 감시기가 이미 잰 기기 메모리만 싣는다(새로 재지 않는다) ----
const PRESSED = {known: true, segmentPct: 61.24, pagePct: 40, pressure: 2, swapUsedMb: 3482, recoveryAllowed: true};
async function missingNote(sample, outcome = failAt(HEALTH_BOSS, 1, 2)) {
  let ticks = 0;
  const env = setup(), until = 130;
  const machineMemory = sample === undefined ? null : {tick: () => { ticks += 1; return sample; }, adopt() {}};
  const out = await watch(env, {until, outcome, machineMemory});
  if (machineMemory) assert.equal(ticks, until, '재는 횟수는 순회당 한 번 그대로다');
  assert.equal(out.userNotes.length, 1, JSON.stringify(out.userNotes));
  return {text: out.userNotes[0].text, out};
}

test('보고 누락 알림에 감시기가 이미 잰 압축 공간·스왑·압박 단계를 덧붙이고 원장 줄 모양은 그대로다', async () => {
  const plain = await missingNote(undefined), pressed = await missingNote(PRESSED);
  assert.match(plain.text, /점검 결과가 기록되지 않음/u);
  assert.doesNotMatch(plain.text, /맥 메모리/u);
  assert.match(pressed.text, / · 할 일: 점검 기록 폴더와 점검 AI 설정 확인 · 처음 경보가 뜬 순회의 맥 메모리: 압축 공간 61\.2% 사용, 스왑 3\.4G, 압박 단계 경고/u);
  const keys = out => out.alerts.map(row => Object.keys(row).sort());
  assert.deepEqual(keys(pressed.out), keys(plain.out));
});

test('잰 값을 못 읽었으면 기존 문구 그대로이고, 일부만 읽었으면 읽은 값만 싣는다', async () => {
  const strip = text => text.replace(/감시sh \d\d:\d\d/u, '감시sh');
  const plain = strip((await missingNote(undefined)).text);
  assert.equal(strip((await missingNote({known: false, reason: 'timeout'})).text), plain);
  const some = {known: false, segmentPct: null, pagePct: 12, pressure: null, swapUsedMb: null};
  const partial = (await missingNote(some)).text;
  assert.match(partial, /처음 경보가 뜬 순회의 맥 메모리: 압축 공간 12\.0% 사용(?!,)/u);
});

test('슈퍼가 받고 15분 뒤 사용자에게 넘길 때도 처음 경보가 뜬 순회의 값과 그 시점을 같은 글로 적는다', async () => {
  let tick = -1;
  // 순회마다 값이 달라 어느 순회의 표본인지 드러난다.
  const machineMemory = {tick: () => ({...PRESSED, segmentPct: ++tick % 100, pagePct: 0}), adopt() {}};
  const out = await watch(setup('kadan-t-top'), {until: 145, outcome: failAt(HEALTH_BOSS, 1, 2), machineMemory});
  const note = text => text.match(/처음 경보가 뜬 순회의 맥 메모리: [^\n"→]*?압박 단계 경고/u)?.[0];
  const [first] = out.roleMessages.filter(row => row.message.includes('점검 도구 오류'));
  const [handed] = out.userNotes;
  assert.ok(first && handed, JSON.stringify([out.roleMessages, out.userNotes]).slice(0, 800));
  assert.equal(handed.minute - first.minute, 15);
  assert.match(note(first.message), new RegExp(`압축 공간 ${first.minute % 100}\\.0% 사용`, 'u'));
  assert.equal(note(handed.text), note(first.message));
  assert.equal(tick + 1, 145, '재는 횟수는 순회당 한 번 그대로다');
});

test('보고 누락이 아닌 점검 실패에는 기기 메모리를 싣지 않는다', async () => {
  const {text} = await missingNote(PRESSED, ({key}) => (key === HEALTH_BOSS ? 'failed' : 'ok'));
  assert.match(text, /점검 AI를 부르지 못함/u);
  assert.doesNotMatch(text, /맥 메모리/u);
});
