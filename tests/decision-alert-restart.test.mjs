import './helpers/isolated-home.mjs'; // 날것 실행이 운영 홈·알림에 닿지 않게(2026-11-23 사고)
import test from 'node:test';
import assert from 'node:assert/strict';
import {runWatch} from '../src/watch-runner.mjs';

// 결정 목록 경보 재시작 경계(검수 e910716d 경계 시험을 옮김 + R5~R6): 경보는 앞 경보 복원(seed) 뒤에만 낸다.
const MINUTE = 60_000;
const epoch = Date.parse('2026-12-04T00:00:00Z');
const at = minute => new Date(epoch + minute * MINUTE).toISOString();
const root = 'review-슈퍼감독';
const director = 'review-감독';
const wingman = 'other-슈퍼감독';
const decisionAlert = 'decisions:unreadable';
const ledgerAlert = 'ledger:unreadable';
const parents = new Map([[director, root], [root, '@user'], [wingman, '@user']]);
const broken = () => { throw new Error('결정 이력 손상'); };

async function simulate({first = 0, count, entries = [], decisions = broken,
  ledgerFails = () => false, works = [], cards = [], liveRoot = true, useWingman = false, holdAt = null,
  userRoute = false}) {
  let minute = first;
  let decisionReads = 0;
  const controller = new AbortController();
  const records = [], notices = [], output = [], nudges = [], userNotices = [];
  const live = [director, wingman, ...(liveRoot ? [root] : [])];
  const sessions = live.map((role, index) => ({session: 'kadan-' + role, pid: index + 1}));
  if (entries.length === 0) {
    for (const [i, role] of live.entries()) {
      entries.push({kind: 'start', role, session: 'kadan-' + role, panePid: i + 1, t: at(-10)});
    }
  }
  await runWatch({
    intervalMs: MINUTE, stallN: 2, idleMs: 15 * MINUTE, signal: controller.signal,
    floor: {list: () => sessions, read: () => 'frozen', alive: () => true},
    parents, routes: new Map(), superRole: userRoute ? '@user' : root, now: () => epoch + minute * MINUTE,
    readEntries: () => {
      if (ledgerFails(minute)) throw new Error('격리 원장 읽기 실패');
      return entries;
    },
    readWorks: () => works, readCards: () => cards,
    readDecisions: () => { decisionReads++; return decisions(minute); },
    ...(useWingman ? {readAutopilotWingman: () =>
      ({on: true, level: 'full', wingman, startedAt: at(-20)})} : {}),
    sendAlert: (role, message) => {
      if (minute === holdAt) {
        throw Object.assign(new Error('격리 입력 보호'), {delivery: 'not-sent', code: 'KADAN_HUMAN_ACTIVE'});
      }
      notices.push({minute, role, message});
    },
    sendNudge: (role, message) => nudges.push({minute, role, message}),
    record: event => {
      const entry = {...event, t: at(minute)};
      entries.push(entry);
      records.push({...entry, minute});
    },
    print: text => output.push(text),
    spawn: (bin, args) => {
      if (bin === 'osascript' && args[1].includes('결정 목록')) userNotices.push({minute});
      return {status: 0, stdout: ''};
    },
    sleep: async () => { if (++minute >= first + count) controller.abort(); }
  });
  return {entries, notices, records, decisionReads, output, nudges, userNotices};
}

const transitions = run => run.records
  .filter(r => r.kind === 'alert' && [decisionAlert, ledgerAlert].includes(r.id))
  .map(r => [r.id, r.minute, r.resolved ? 'resolved' : 'opened']);
const sendTimes = run => run.notices.map(({message, minute, role}) =>
  [message.includes("결정 목록") ? decisionAlert : ledgerAlert, minute, role]);

test('최신 기록이 이미 해소라면 새 장애를 3주기부터 센다', async () => {
  const before = await simulate({count: 5, decisions: minute => minute < 3 ? broken() : []});
  assert.deepEqual(transitions(before), [[decisionAlert, 2, 'opened'], [decisionAlert, 3, 'resolved']]);
  const after = await simulate({first: 5, count: 5, entries: before.entries});
  assert.deepEqual(transitions(after), [[decisionAlert, 7, 'opened']]);
  assert.deepEqual(sendTimes(after), [[decisionAlert, 7, root]]);
});

test('미해소 결정 경보와 미해소 원장 경보를 복원한 뒤 각각의 성공에서만 닫는다', async () => {
  const before = await simulate({count: 4, ledgerFails: minute => minute >= 1});
  assert.deepEqual(transitions(before), [[ledgerAlert, 1, 'opened'], [decisionAlert, 2, 'opened']]);
  const after = await simulate({first: 4, count: 5, entries: before.entries,
    decisions: minute => minute < 6 ? broken() : []});
  assert.deepEqual(transitions(after), [[ledgerAlert, 4, 'resolved'], [decisionAlert, 6, 'resolved']]);
  assert.deepEqual(sendTimes(after), []);
});

test('원장 경보만 복원하면 새 결정 목록 장애는 3주기를 기다린다', async () => {
  const before = await simulate({count: 4, decisions: () => [], ledgerFails: minute => minute >= 1});
  assert.deepEqual(transitions(before), [[ledgerAlert, 1, 'opened']]);
  const after = await simulate({first: 4, count: 5, entries: before.entries});
  assert.deepEqual(transitions(after), [[ledgerAlert, 4, 'resolved'], [decisionAlert, 6, 'opened']]);
  assert.deepEqual(sendTimes(after), [[decisionAlert, 6, root]]);
});

test('재시작 후 처음 2주기 원장이 안 읽혀도 복원하면 결정 경보를 이어받는다', async () => {
  const before = await simulate({count: 4});
  const after = await simulate({first: 4, count: 6, entries: before.entries,
    ledgerFails: minute => minute < 6, decisions: minute => minute < 8 ? broken() : []});
  assert.deepEqual(transitions(after), [
    [ledgerAlert, 4, 'opened'], [ledgerAlert, 6, 'resolved'], [decisionAlert, 8, 'resolved']
  ]);
  assert.deepEqual(sendTimes(after), [[ledgerAlert, 4, root]]);
});

test('R5: 사용자 직행 경보는 재시작 후 첫 원장 읽기가 3주기 넘게 실패해도 중복 발송하지 않는다', async () => {
  const before = await simulate({count: 4, userRoute: true});
  assert.deepEqual(transitions(before), [[decisionAlert, 2, 'opened']]);
  assert.deepEqual(before.userNotices.map(n => n.minute), [2]);
  const after = await simulate({first: 4, count: 7, entries: before.entries, userRoute: true,
    ledgerFails: minute => minute < 8, decisions: minute => minute < 9 ? broken() : []});
  assert.deepEqual({
    events: transitions(after),
    userNotifications: after.userNotices.map(n => n.minute)
  }, {
    events: [[ledgerAlert, 4, 'opened'], [ledgerAlert, 8, 'resolved'], [decisionAlert, 9, 'resolved']],
    userNotifications: []
  });
});

test('R6: 앞 경보 없이 시작해 원장·결정 목록이 함께 3주기 넘게 실패하다 원장만 회복하면 그 주기에 1회 발송한다', async () => {
  const run = await simulate({count: 9, userRoute: true, ledgerFails: minute => minute < 5});
  const opened = transitions(run).filter(([id, , kind]) => id === decisionAlert && kind === 'opened');
  assert.deepEqual(opened, [[decisionAlert, 5, 'opened']], '복원이 끝난(원장 회복) 5분에 1회');
  assert.deepEqual(run.userNotices.map(n => n.minute), [5]);
});

test('R7: 원장은 읽히고 결정 목록만 실패하는 평소 경우는 3주기째(2분)에 1회 발송한다', async () => {
  const run = await simulate({count: 8});
  assert.deepEqual(transitions(run), [[decisionAlert, 2, 'opened']]);
  assert.deepEqual(sendTimes(run), [[decisionAlert, 2, root]]);
});
