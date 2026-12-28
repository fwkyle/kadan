import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {runWatch} from './helpers/watch-runner.mjs';
import {runWatch as runRealWatch} from '../src/watch-runner.mjs';
import {runProceedNotices, proceedNoticedKeys, PROCEED_NOTICE_KIND} from '../src/watch-proceed-notice.mjs';
import {createWatchLedgerHandle} from '../src/watch-ledger-handle.mjs';
import {createWatchSenders} from '../src/commands/watch.mjs';
import {NotifyHoldTracker, NOTIFY_FORCE_AT} from '../src/watch-notify-hold.mjs';
import {MULTI_CHOICE} from './fixtures/question-dialog-screens.mjs';

// 자격이 생긴 순간의 본인 안내: 실제 감시 주기(runWatch)를 가짜 시계·가짜 전달로 돈다. 운영 홈·tmux·디코에 닿지 않는다.
const MIN = 60_000;
const REQ = 'a-감독', UP = 'a-슈퍼감독';
const T0 = Date.parse('2026-11-11T00:00:00.000Z');
const parents = new Map([[REQ, UP], [UP, '@user']]);
const startOf = (role, i = 1) => ({kind: 'start', role, session: `kadan-${role}`, panePid: i, t: '2026-11-10T00:00:00.000Z'});
const baseStarts = [startOf(REQ, 1), startOf(UP, 2)];
const decision = (over = {}) => ({id: 'dec-1', status: 'open', revision: 1, requestedBy: REQ, chat: true, work: 'a/w1',
  question: '이 순서로 갈까요?', recommendation: '예', reversible: '브랜치를 지운다', notProhibited: {by: REQ, at: new Date(T0).toISOString()},
  at: new Date(T0).toISOString(), ...over});
const apOf = (over = {}) => ({on: true, level: 'full', startedAt: new Date(T0).toISOString(), decideAfterMs: 30 * MIN, ...over});

// 가짜 시계: 첫 주기는 `startAt`, 이후 1초씩. 화면은 매 주기 바뀐다(일하는 중). 'sleep'이 cycles번 불리면 끝낸다.
async function cycles({cycles: n = 3, startAt, decisions, ap = apOf(), entries = baseStarts, records = [], sent = [], sendNudge, works = [], liveRoles, parentMap = parents}) {
  let cycle = 0;
  const stop = Error('end');
  const sessions = (liveRoles ?? [REQ, UP]).map(role => `kadan-${role}`);
  await assert.rejects(() => runWatch({
    floor: {list: () => sessions.map((session, i) => ({session, pid: i + 1})), read: () => `일하는 중 ${'ghijklmnop'[cycle % 10]}${cycle}`},
    readEntries: () => [...entries, ...records], readCards: () => [], readWorks: () => works, parents: parentMap,
    readDecisions: () => decisions, readAutopilotWingman: () => ap,
    intervalMs: 1000, stallN: 2, routes: {a: REQ}, superRole: UP, processEveryMs: 0,
    now: () => startAt + cycle * 1000, record: e => records.push(e), print: () => {},
    sendAlert: (role, message) => sent.push({role, message}), ...(sendNudge ? {sendNudge} : {}),
    spawn: command => {
      if (command === 'sleep') { if (++cycle === n) throw stop; return {status: 0, stdout: ''}; }
      if (command === 'tmux') return {status: 0, stdout: sessions.map((s, i) => `${i + 100} ${s} ${i + 200}`).join('\n') + '\n'};
      return {status: 0, stdout: ''};
    },
  }), error => error === stop);
  return {sent, records};
}
const notices = sent => sent.filter(m => /대기 시간이 지났습니다\. 진행할 수 있는지 확인하세요/.test(m.message));
const noticeRecords = records => records.filter(r => r.alertKind === PROCEED_NOTICE_KIND);
// 업무 차례 칸이 사용자인 업무(답 대기로 가려지는 경우): 안내는 이것과 무관하게 나간다.
const userTurnWork = {key: 'a/w1', status: 'open', executions: [], owner: REQ, turnOwner: '사람', turnAt: new Date(T0).toISOString(), at: new Date(T0).toISOString()};

test('자격 시각 직후(15분 전)·화면이 계속 변해도·업무 차례가 사용자여도, 요청한 역할에게 정확히 1회 간다', async () => {
  const d = decision();
  const r = await cycles({startAt: T0 + 30 * MIN + 5000, decisions: [d], works: [userTurnWork]});
  const got = notices(r.sent);
  assert.equal(got.length, 1, JSON.stringify(r.sent.map(m => m.message)));
  assert.equal(got[0].role, REQ);
  assert.match(got[0].message, /질문: 이 순서로 갈까요\?/);
  assert.match(got[0].message, /추천: 예/);
  assert.match(got[0].message, /kadan decision proceed dec-1 --revision 1/);
  assert.ok(!/KADAN:DONE/.test(got[0].message));
  const rec = noticeRecords(r.records);
  assert.deepEqual(rec.map(x => [x.attempt === true, x.delivered]), [[true, false], [false, true]], '시도 → 전달 기록');
  assert.ok(rec.every(x => x.resolved === true && x.recipient === REQ));
});

test('감시기를 다시 켜도(원장 복원) 같은 구간이면 0회, 껐다 켜서 구간 시작이 달라지면 다시 1회', async () => {
  const d = decision();
  const first = await cycles({startAt: T0 + 31 * MIN, decisions: [d]});
  assert.equal(notices(first.sent).length, 1);
  const restarted = await cycles({startAt: T0 + 32 * MIN, decisions: [d], records: [...first.records], sent: []});
  assert.equal(notices(restarted.sent).length, 0, '재시작 뒤 같은 키는 다시 보내지 않는다');
  const newStart = new Date(T0 + 20 * MIN).toISOString();
  const again = await cycles({startAt: T0 + 60 * MIN, decisions: [d], ap: apOf({startedAt: newStart}), records: [...first.records], sent: []});
  assert.equal(notices(again.sent).length, 1, '새 켜짐 구간은 새 키');
});

test('보내지 않는 경우: 대기 시간 전·진행 기록 있음·닫힌 결정·꺼짐·단계 내려감·관계표에 없는 요청자·세션 없음', async () => {
  const cases = {
    '대기 시간 전': {startAt: T0 + 29 * MIN, decisions: [decision()]},
    '진행 기록 있음': {startAt: T0 + 31 * MIN, decisions: [decision({proceeded: {by: UP, at: new Date(T0 + 30 * MIN).toISOString()}})]},
    '이미 답함': {startAt: T0 + 31 * MIN, decisions: [decision({status: 'answered'})]},
    '취소됨': {startAt: T0 + 31 * MIN, decisions: [decision({status: 'cancelled'})]},
    '꺼짐': {startAt: T0 + 31 * MIN, decisions: [decision()], ap: apOf({on: false})},
    '단계 내려감': {startAt: T0 + 31 * MIN, decisions: [decision()], ap: apOf({level: 'autopilot'})},
    '요청자가 관계표에 없음': {startAt: T0 + 31 * MIN, decisions: [decision({requestedBy: '모르는-감독'})]},
    '요청자 세션 없음': {startAt: T0 + 31 * MIN, decisions: [decision()], liveRoles: [UP]},
  };
  for (const [name, input] of Object.entries(cases)) {
    const r = await cycles(input);
    assert.equal(notices(r.sent).length, 0, name);
    assert.equal(noticeRecords(r.records).length, 0, `${name}: 보냈다는 기록도 남기지 않는다`);
  }
});

test('세션이 죽어 있다가 살아나면 그때 1회 간다(죽어 있는 동안은 기록 없이 다음 주기에 다시 본다)', async () => {
  const d = decision(), sent = [], records = [];
  await cycles({startAt: T0 + 31 * MIN, decisions: [d], liveRoles: [UP], sent, records});
  assert.equal(notices(sent).length, 0);
  await cycles({startAt: T0 + 32 * MIN, decisions: [d], sent, records});
  assert.equal(notices(sent).length, 1);
});

test('최상위 슈퍼감독이 요청자인 결정도 간다', async () => {
  const r = await cycles({startAt: T0 + 31 * MIN, decisions: [decision({requestedBy: UP})]});
  const got = notices(r.sent);
  assert.equal(got.length, 1);
  assert.equal(got[0].role, UP);
});

test('사람이 그 창에서 입력 중이라 미룬 안내는 기록으로 거두고 다음 주기에 다시 보낸다', async () => {
  const hold = Object.assign(new Error('입력 중'), {delivery: 'not-sent', code: 'KADAN_HUMAN_ACTIVE'});
  const d = decision(), sent = [];
  let blocked = true;
  const sendNudge = (role, message) => { if (blocked) throw hold; sent.push({role, message}); };
  const records = [];
  await cycles({startAt: T0 + 31 * MIN, decisions: [d], sendNudge, records, cycles: 2});
  assert.equal(notices(sent).length, 0);
  assert.equal(proceedNoticedKeys(records).size, 0, '미룬 시도는 이미 안내한 것으로 세지 않는다');
  blocked = false;
  await cycles({startAt: T0 + 33 * MIN, decisions: [d], sendNudge, records, cycles: 2});
  assert.equal(notices(sent).length, 1);
});

test('후보가 없는 주기는 원장 대조도 하지 않는다(열린 결정이 있어도 자격 전이면 entries를 읽지 않는다)', () => {
  let touched = 0;
  const entries = new Proxy([], {get(target, prop) { if (prop === Symbol.iterator) touched++; return Reflect.get(target, prop); }});
  const state = {seeded: false, keys: new Set()};
  const out = runProceedNotices({proceedable: [], ap: apOf(), parents, liveSessions: new Set(), entries, state, send() {}, record() {}, clock: '00:00'});
  assert.deepEqual(out, {sent: 0, held: 0, failed: 0, skipped: 0});
  assert.equal(touched, 0);
  assert.equal(state.seeded, false);
});

test('첫 복원 읽기가 한 번 실패해도 이미 안내한 결정을 다시 보내지 않는다(TODO:KDN-TODO-825 3번)', () => {
  const d = decision(), ap = apOf(), sent = [], records = [];
  const noticed = {kind: 'alert', alertKind: PROCEED_NOTICE_KIND,
    noticeKeys: [`${d.id}@${ap.startedAt}`], delivered: true};
  let reads = 0;
  const entries = createWatchLedgerHandle({view: 'raw', generation: 1, position: 1, count: 1, states: new Map(),
    query: {kind: () => { if (++reads === 1) throw new Error('읽기 실패'); return [noticed]; }}});
  const state = {seeded: false, keys: new Set()};
  const run = () => runProceedNotices({proceedable: [d], ap, parents, liveSessions: new Set([`kadan-${REQ}`]),
    entries, state, send: (...args) => sent.push(args), record: e => records.push(e), clock: '00:00'});
  assert.throws(run, /읽기 실패/);
  for (let i = 0; i < 3; i++) run();
  assert.equal(sent.length, 0, '이미 안내한 결정');
  assert.equal(records.length, 0);
  assert.equal(reads, 2, '복원에 성공한 뒤에는 원장을 다시 읽지 않는다');
});

// --- 전송 전 거절(delivery not-sent)과 횟수 상한 (12-28 F01) ---
const refusal = (code, delivery = 'not-sent') =>
  Object.assign(new Error('보내기 전 거절'), {code, ...(delivery ? {delivery} : {})});
// 앞의 fails번은 error를 던지고 그 뒤는 보낸다. calls는 실제로 보내려 한 횟수다.
const flakySend = (error, fails, sent = []) => {
  const out = {sent, calls: 0, sendNudge: (role, message) => {
    if (!/대기 시간이 지났습니다/.test(message)) return;
    if (out.calls++ < fails) throw error;
    sent.push({role, message});
  }};
  return out;
};
const DAY = 24 * 60 * MIN;

for (const code of ['KADAN_SESSION_MISSING', 'KADAN_PID_MISMATCH']) {
  test(`12-28 F01: 전송 전 거절(${code})은 시도를 거두고 다음 순회에 1회 간다`, async () => {
    const s = flakySend(refusal(code), 1), records = [];
    await cycles({cycles: 4, startAt: T0 + 31 * MIN, decisions: [decision()], sendNudge: s.sendNudge, records});
    assert.equal(notices(s.sent).length, 1);
    assert.deepEqual(noticeRecords(records).map(r => [r.attempt === true, r.held === true, r.delivered]),
      [[true, false, false], [false, true, false], [true, false, false], [false, false, true]], '시도 → 거둠 → 시도 → 전달');
  });
}

test('12-28 F01: 거둔 시도는 감시기를 다시 켜도 안 보낸 것으로 복원돼 다시 간다', async () => {
  const s = flakySend(refusal('KADAN_SESSION_MISSING'), 1), records = [];
  await cycles({cycles: 1, startAt: T0 + 31 * MIN, decisions: [decision()], sendNudge: s.sendNudge, records});
  assert.deepEqual([s.calls, proceedNoticedKeys(records).size], [1, 0]);
  await cycles({cycles: 2, startAt: T0 + 32 * MIN, decisions: [decision()], sendNudge: s.sendNudge, records});
  assert.equal(notices(s.sent).length, 1);
});

test('12-28 F01: 거절이 이어지면 3번 뒤 하루를 쉰다. 재시작해도 원장 줄이 더 늘지 않는다', async () => {
  const s = flakySend(refusal('KADAN_PID_MISMATCH'), 4), records = [];
  const run = (startAt, n) => cycles({cycles: n, startAt, decisions: [decision()], sendNudge: s.sendNudge, records});
  await run(T0 + 31 * MIN, 12);
  assert.deepEqual([s.calls, noticeRecords(records).length], [3, 6], '한 번에 시도·거둠 2줄, 3번까지');
  await run(T0 + 40 * MIN, 12);
  assert.deepEqual([s.calls, noticeRecords(records).length], [3, 6], '재시작 뒤에도 상한을 잇는다');
  await run(T0 + 32 * MIN + DAY, 12);
  assert.deepEqual([s.calls, noticeRecords(records).length], [4, 8], '하루 뒤 한 번만 더 해 보고 다시 쉰다');
  await run(T0 + 40 * MIN + 2 * DAY, 3);
  assert.deepEqual([s.calls, notices(s.sent).length], [5, 1], '풀리면 1회 간다');
});

// 거둠 기록이 실패하는 원장. failHeld(n): n번째 거둠 기록을 실패시키는가.
function direct({failHeld, error}) {
  const rows = [], state = {seeded: false, keys: new Set()}, pendingHeld = [];
  let held = 0, calls = 0;
  const step = i => runProceedNotices({proceedable: [decision()], ap: apOf(), parents,
    liveSessions: new Set([`kadan-${REQ}`]), entries: [], state, pendingHeld, clock: '00:00', now: T0 + i * MIN,
    send: () => { calls++; throw error; },
    record: e => { if (e.held && failHeld(held++)) throw new Error('쓰기 실패'); rows.push(e); }});
  return {rows, step, pendingHeld, calls: () => calls};
}

test('12-28 F01: 거둠 기록이 실패하면 그 기록을 남길 때까지 다시 보내지 않고, 늦게 남겨도 상한은 같다', () => {
  const broken = direct({failHeld: () => true, error: refusal('KADAN_SESSION_MISSING')});
  for (let i = 0; i < 10; i++) broken.step(i);
  assert.deepEqual([broken.calls(), broken.rows.length, broken.pendingHeld.length], [1, 1, 1]);
  const late = direct({failHeld: n => n % 2 === 0, error: refusal('KADAN_SESSION_MISSING')});
  for (let i = 0; i < 20; i++) late.step(i);
  assert.deepEqual([late.calls(), late.rows.length, late.pendingHeld.length], [3, 6, 0]);
  assert.equal(proceedNoticedKeys(late.rows).size, 0);
});

test('12-28 F01: 보냈거나(sent) 모르는 실패(unknown·표시 없음)는 지금처럼 1회로 친다', async () => {
  for (const delivery of ['sent', 'unknown', null]) {
    const s = flakySend(refusal('KADAN_SEND_FAILED', delivery), 1), records = [];
    await cycles({cycles: 4, startAt: T0 + 31 * MIN, decisions: [decision()], sendNudge: s.sendNudge, records});
    await cycles({cycles: 2, startAt: T0 + 33 * MIN, decisions: [decision()], sendNudge: s.sendNudge, records});
    assert.deepEqual([s.calls, noticeRecords(records).length], [1, 2], String(delivery));
  }
});

test('12-28 F01: 입력 보류는 횟수 상한 없이 지금처럼 매 순회 다시 본다', async () => {
  const s = flakySend(refusal('KADAN_HUMAN_ACTIVE'), 6), records = [];
  await cycles({cycles: 8, startAt: T0 + 31 * MIN, decisions: [decision()], sendNudge: s.sendNudge, records});
  assert.deepEqual([s.calls, notices(s.sent).length], [7, 1]);
  assert.ok(noticeRecords(records).every(r => r.notSent === undefined && r.t === undefined), '보류 기록의 모양은 그대로다');
});

test('misses가 없는 상태를 직접 넘겨도 던지지 않고, 전송 전 거절은 같은 상한으로 묶인다', () => {
  const state = {seeded: true, keys: new Set()}, rows = [];
  let calls = 0;
  const step = (i, send) => runProceedNotices({proceedable: [decision()], ap: apOf(), parents,
    liveSessions: new Set([`kadan-${REQ}`]), entries: [], state, send, record: e => rows.push(e),
    clock: '00:00', now: T0 + i * MIN});
  for (let i = 0; i < 10; i++) step(i, () => { calls++; throw refusal('KADAN_SESSION_MISSING'); });
  assert.deepEqual([calls, rows.length], [3, 6]);
  assert.equal(step(2 + DAY / MIN, () => {}).sent, 1, '마지막 실패 뒤 하루가 지나면 다시 간다');
});

// --- 막힌 창 앞에서 원장이 늘지 않는다 (KDN-TODO-1082) ---
// 전송 묶음은 운영과 같은 createWatchSenders이고, 바닥·붙여넣기·시계만 가짜다. 1주기 = 1분.
// blockAt(분) → {trust, code} 붙여넣기 직전에 거절되는 창 / {hold, forceable} 입력 보호 / null 열린 창.
function heldWorld({decisions = [decision()], blockAt, superWindow = false}) {
  const starts = [{...startOf(REQ, 1), ...(superWindow ? {roleProfile: 'super'} : {})}, startOf(UP, 2)];
  const w = {minute: 0, entries: [...starts], pasted: []};
  const IDLE = '⏺ 끝\n\n❯ \n', now = () => T0 + (60 + w.minute) * MIN;
  const state = session => (session === `kadan-${REQ}` ? blockAt(w.minute) : null) ?? {};
  const floor = {name: 'fake', alive: () => true, list: () => starts.map(s => ({session: s.session, pid: s.panePid})), read: () => IDLE,
    notificationHold: (session, guard) => {
      const {hold, forceable} = state(session);
      return hold && !(guard.force && forceable) ? {code: hold, message: '미룸'} : null;
    }};
  const send = ({session, message, notificationGuard}) => {
    const code = state(session).code ?? floor.notificationHold(session, notificationGuard)?.code;
    if (code) throw refusal(code);
    if (/대기 시간이 지났습니다/.test(message)) w.pasted.push(w.minute);
    return {};
  };
  // until 분까지 돌고 끈다. 다시 부르면 같은 원장으로 재시작한 것이다.
  w.run = async until => {
    const controller = new AbortController(), tracker = w.tracker = new NotifyHoldTracker();
    const senders = createWatchSenders(() => w.entries, {selectedFloor: floor, tracker, send, readTrust: session => state(session).trust ?? IDLE});
    await runRealWatch({signal: controller.signal, intervalMs: MIN, stallN: 100, stallAfterMs: DAY, idleMs: DAY,
      parents, routes: new Map(), superRole: UP, now, floor, holdTracker: tracker, ...senders,
      readEntries: () => w.entries, readCards: () => [], readWorks: () => [], readDecisions: () => decisions, readAutopilotWingman: () => apOf(),
      record: e => w.entries.push({...e, t: new Date(now()).toISOString()}), print: () => {}, spawn: () => ({status: 0, stdout: ''}),
      sleep: async () => { if (++w.minute >= until) controller.abort(); }});
  };
  w.rows = () => noticeRecords(w.entries).map(r => (r.attempt ? '시도' : r.held ? '보류' : r.delivered ? '전달' : '실패'));
  return w;
}
const QUESTION = {trust: MULTI_CHOICE, code: 'KADAN_QUESTION_DIALOG'};

for (const [name, block, options] of [['질문 창', QUESTION, {}],
  ['강제 차례에도 막히는 슈퍼감독 창의 사람 입력', {hold: 'KADAN_HUMAN_ACTIVE'}, {superWindow: true}]]) {
  test(`KDN-TODO-1082: 보류가 이어져도 처음 2줄만 남고, 풀리면 그 순회에 한 번 간다: ${name}`, async () => {
    let open = false;
    const w = heldWorld({...options, blockAt: () => (open ? null : block)});
    await w.run(40);
    assert.deepEqual([w.rows(), w.pasted], [['시도', '보류'], []]);
    assert.ok(w.tracker.streaks.get(REQ).count >= NOTIFY_FORCE_AT, '밀림 횟수는 그대로 센다(알림밀림·강제 넣기가 이 값을 본다)');
    await w.run(60);
    assert.deepEqual(w.rows(), ['시도', '보류', '시도', '보류'], '재시작하면 기억이 없어 한 번만 더 남는다');
    open = true;
    await w.run(65);
    assert.deepEqual([w.rows().slice(4), w.pasted], [['시도', '전달'], [60]]);
  });
}

test('KDN-TODO-1082: 같은 감독의 결정이 여럿이어도 보류 중 원장은 늘지 않고, 풀리면 결정마다 한 번 간다', async () => {
  const w = heldWorld({decisions: ['a', 'b', 'c'].map(id => decision({id})), blockAt: minute => (minute < 20 ? QUESTION : null)});
  await w.run(25);
  assert.deepEqual(w.rows(), ['시도', '보류', ...Array(3).fill(['시도', '전달']).flat()]);
  assert.deepEqual(w.pasted, [20, 20, 20]);
});

test('KDN-TODO-1082: 일반 감독 창의 사람 입력은 지금처럼 5번 밀린 다음 순회에 넣는다', async () => {
  const w = heldWorld({blockAt: () => ({hold: 'KADAN_HUMAN_ACTIVE', forceable: true})});
  await w.run(12);
  assert.deepEqual([w.rows(), w.pasted], [['시도', '보류', '시도', '전달'], [NOTIFY_FORCE_AT]]);
});
