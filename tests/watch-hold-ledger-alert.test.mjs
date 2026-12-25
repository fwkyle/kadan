import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {runWatch} from '../src/watch-runner.mjs';
import {createWatchSenders} from '../src/commands/watch.mjs';
import {NotifyHoldTracker, NOTIFY_FORCE_AT} from '../src/watch-notify-hold.mjs';
import * as S from './fixtures/choice-dialog-screens.mjs';
import * as Q from './fixtures/question-dialog-screens.mjs';

// 경보를 받을 창이 계속 막혀 있으면 순회마다 같은 경보를 원장에 2줄(held:false·held:true)씩 쓰던 문제(12-25 F13)의 재현 시험.
// 보내기 묶음은 운영과 같은 createWatchSenders이고, 바닥·붙여넣기·사용자 알림·시계는 가짜다.
const epoch = Date.parse('2026-12-25T04:00:00Z');
const stamp = minute => new Date(epoch + minute * 60_000).toISOString();
const W = 'qa-worker', BOSS = 'qa-boss', TOP = 'qa-top', WORKERS = [W, 'qa-worker2', 'qa-worker3'];
const parents = new Map([...WORKERS.map(role => [role, BOSS]), [BOSS, TOP], [TOP, '@user']]);
const IDLE = '⏺ 끝\n\n❯ \n';
const cardOf = (role, i) => ({id: `t${i + 1}`, key: `qa/t${i + 1}`, role, board: 'qa', status: 'assigned', activity: 'running', workType: 'execution'});
const DEATH = `supervisor-health:kadan-${BOSS}`, NUDGE = `idle:hierarchy:${BOSS}`;

// deadFrom: 작업자 죽음은 한 번 살아 있는 것을 본 뒤에만 경보가 난다.
function world({dead = [], deadFrom = 0, workers = 1} = {}) {
  const active = WORKERS.slice(0, workers), cards = active.map(cardOf);
  const starts = [...active, BOSS, TOP].map((role, i) => ({kind: 'start', role, session: `kadan-${role}`, panePid: i + 1, t: stamp(0)}));
  const entries = [...starts, ...cards.flatMap(c => [{kind: 'send', role: c.role, by: BOSS, taskId: c.id, t: stamp(0)},
    {kind: 'plan', board: 'qa', taskId: c.id, t: stamp(0)}])];
  const w = {entries, minute: 0, pasted: [], printed: [], probes: 0, block: () => null};
  // block(분, 역할) → {screen} 화면 / {trust, code} 바닥이 붙여넣기 직전에 거절하는 창 / {hold, forceable} 입력 보호. null이면 열린 창.
  const state = session => w.block(w.minute, session.slice(6)) ?? {};
  const floor = {name: 'fake', alive: session => !(w.minute >= deadFrom && dead.includes(session.slice(6))),
    list: () => starts.filter(s => floor.alive(s.session)).map(s => ({session: s.session, pid: s.panePid})),
    read: session => state(session).screen ?? IDLE,
    notificationHold: (session, guard) => {
      const {hold, forceable} = state(session);
      return hold && !(guard.force && forceable) ? {code: hold, message: '미룸'} : null;
    }};
  const send = ({session, role, message, notificationGuard}) => {
    const code = state(session).code ?? floor.notificationHold(session, notificationGuard)?.code;
    if (code) throw Object.assign(new Error('전송 보류'), {code, delivery: 'not-sent'});
    if (w.fail) throw w.fail;
    w.pasted.push({minute: w.minute, role, message});
    return {};
  };
  // 감시기 한 번 켜기: until 분까지 돌고 끈다. 다시 부르면 같은 원장으로 재시작한 것이다.
  w.run = async until => {
    const controller = new AbortController(), tracker = new NotifyHoldTracker();
    w.tracker = tracker;
    const senders = createWatchSenders(() => entries, {selectedFloor: floor, tracker, send, readTrust: session => state(session).trust ?? IDLE});
    await runWatch({signal: controller.signal, intervalMs: 60_000, stallN: 100, stallAfterMs: 60 * 60_000, idleMs: 15 * 60_000,
      parents, routes: new Map(), superRole: TOP, now: () => epoch + w.minute * 60_000, floor, holdTracker: tracker, ...senders,
      alertHold: role => { w.probes++; return senders.alertHold(role); },
      readEntries: () => entries, readCards: () => cards, readWorks: () => [],
      record: e => { w.onRecord?.(e); entries.push({...e, t: stamp(w.minute), minute: w.minute}); },
      print: line => w.printed.push(line), spawn: () => ({status: 0, stdout: ''}),
      sleep: async () => { if (++w.minute >= until) controller.abort(); }});
  };
  // 그 경보의 원장 줄: [분, 상태, 보류 사유]
  w.rows = id => entries.filter(e => e.kind === 'alert' && e.id === id)
    .map(e => [e.minute, e.resolved ? '해소' : e.held ? '보류' : e.delivered ? '전달' : '시도', ...(e.held ? [e.heldCode] : [])]);
  w.sent = text => w.pasted.filter(p => p.message.includes(text));
  return w;
}
const only = (role, state) => (_, who) => (who === role ? state : null);

const blocked = {
  '화면을 읽지 못함': [{screen: ''}, 'KADAN_CHOICE_SCREEN_UNREADABLE'],
  '질문 창': [{trust: Q.MULTI_CHOICE, code: 'KADAN_QUESTION_DIALOG'}, 'KADAN_QUESTION_DIALOG'],
  '폴더 신뢰 창': [{trust: S.TRUST_PROMPT, code: 'KADAN_TRUST_PROMPT'}, 'KADAN_TRUST_PROMPT'],
  '강제로도 못 푸는 복사 모드 조회 실패': [{hold: 'KADAN_PANE_MODE_UNKNOWN'}, 'KADAN_PANE_MODE_UNKNOWN'],
};
for (const [name, [state, code]] of Object.entries(blocked)) {
  test(`막힌 창 앞 일반 경보는 처음 한 줄만 남고, 재시작해도 늘지 않으며, 풀리면 한 번 전달한다: ${name}`, async () => {
    const w = world({dead: [BOSS]});
    w.block = only(TOP, state);
    await w.run(10);
    assert.deepEqual(w.rows(DEATH), [[0, '보류', code]]);
    assert.ok(w.tracker.streaks.get(TOP).count >= NOTIFY_FORCE_AT, '밀림 횟수는 그대로 센다');
    await w.run(20);
    assert.deepEqual(w.rows(DEATH), [[0, '보류', code]], '재시작 뒤에도 새 일로 보지 않는다');
    assert.deepEqual(w.pasted, []);
    w.block = () => null;
    await w.run(23);
    assert.deepEqual(w.rows(DEATH), [[0, '보류', code], [20, '시도'], [20, '전달']]);
    await w.run(26);
    assert.deepEqual(w.sent('세션 종료 의심').map(p => [p.minute, p.role]), [[20, TOP]]);
  });

  // 화면을 못 읽는 감독은 놀고 있는지 판정하지 않으므로 본인 알림도 없다.
  if (state.screen === undefined) test(`막힌 창 앞 놀고 있음 본인 알림도 같다: ${name}`, async () => {
    const w = world();
    w.block = (minute, role) => (role === BOSS && minute >= 15 && minute < 26 ? state : null);
    await w.run(29);
    assert.deepEqual(w.rows(NUDGE), [[15, '보류', code], [26, '시도'], [26, '전달']]);
    assert.deepEqual(w.sent('놀고 있음').map(p => [p.minute, p.role]), [[26, BOSS]]);
  });
}

test('막힌 사유가 바뀐 순회에만 한 줄 더 남는다(재시작 사이에 바뀌어도 같다)', async () => {
  const general = world({dead: [BOSS]});
  general.block = (minute, role) => (role !== TOP ? null : minute < 4 ? {screen: ''} : {hold: 'KADAN_PANE_MODE_UNKNOWN'});
  await general.run(9);
  const rows = [[0, '보류', 'KADAN_CHOICE_SCREEN_UNREADABLE'], [4, '보류', 'KADAN_PANE_MODE_UNKNOWN']];
  assert.deepEqual(general.rows(DEATH), rows);
  general.block = only(TOP, {screen: ''});
  await general.run(14);
  assert.deepEqual(general.rows(DEATH), [...rows, [9, '보류', 'KADAN_CHOICE_SCREEN_UNREADABLE']]);
  const nudge = world();
  nudge.block = (minute, role) => (role !== BOSS || minute < 15 ? null : minute < 19 ? blocked['질문 창'][0] : {hold: 'KADAN_PANE_MODE_UNKNOWN'});
  await nudge.run(25);
  assert.deepEqual(nudge.rows(NUDGE), [[15, '보류', 'KADAN_QUESTION_DIALOG'], [19, '보류', 'KADAN_PANE_MODE_UNKNOWN']]);
});

test('받는 사람이 바뀌면 새 수신자에게 바로 한 번 보낸다(선택 창에 멈춘 감독은 건너뛴다)', async () => {
  const w = world({dead: [W], deadFrom: 1});
  w.block = (minute, role) => (role !== BOSS ? null : minute < 5 ? {screen: ''} : {screen: S.accountDialog()});
  await w.run(9);
  const id = `death:kadan-${W}`;
  assert.deepEqual(w.rows(id).map(([minute, what]) => [minute, what]), [[1, '보류'], [5, '시도'], [5, '전달']]);
  assert.deepEqual(w.entries.filter(e => e.id === id).map(e => e.recipient), [BOSS, TOP, TOP]);
  assert.equal(w.pasted.filter(p => p.role === BOSS).length, 0);
});

test('보류 줄을 쓰지 못한 순회는 다음 순회에 다시 남긴다(재시작 때 보낸 것으로 읽히지 않는다)', async () => {
  const w = world({dead: [BOSS]});
  w.block = (minute, role) => (role !== TOP ? null : minute < 3 ? {screen: ''} : {hold: 'KADAN_PANE_MODE_UNKNOWN'});
  w.onRecord = e => { if (e.id === DEATH && e.held && w.minute === 3) throw new Error('원장 잠금'); };
  await w.run(8);
  assert.deepEqual(w.rows(DEATH), [[0, '보류', 'KADAN_CHOICE_SCREEN_UNREADABLE'], [4, '보류', 'KADAN_PANE_MODE_UNKNOWN']]);
});

test('강제로 풀 수 있는 입력 보호는 지금처럼 5번 밀린 다음 순회에 전달한다', async () => {
  const w = world({dead: [BOSS]});
  w.block = only(TOP, {hold: 'KADAN_HUMAN_ACTIVE', forceable: true});
  await w.run(8);
  assert.deepEqual(w.rows(DEATH), [[0, '보류', 'KADAN_HUMAN_ACTIVE'], [NOTIFY_FORCE_AT, '시도'], [NOTIFY_FORCE_AT, '전달']]);
});

test('풀린 뒤 전달 결과가 불명확하면 다시 보내지 않고, 보류 줄에 사유 칸이 없는 옛 원장도 이어받는다', async () => {
  const w = world({dead: [BOSS]});
  w.block = only(TOP, {screen: ''});
  await w.run(3);
  for (const e of w.entries) delete e.heldCode;
  await w.run(6);
  assert.equal(w.rows(DEATH).length, 1);
  w.block = () => null;
  w.fail = Object.assign(new Error('응답 유실'), {delivery: 'unknown'});
  await w.run(7);
  w.fail = null;
  await w.run(12);
  assert.equal(w.pasted.filter(p => p.role === TOP && p.message.includes(BOSS)).length, 0);
});

test('같은 창 앞에 밀린 경보가 여럿이어도 창 확인은 순회당 한 번이고, 원장은 경보마다 한 줄이다', async () => {
  const w = world({dead: WORKERS, deadFrom: 1, workers: 3});
  w.block = only(BOSS, {screen: ''});
  await w.run(11);
  for (const role of WORKERS) assert.deepEqual(w.rows(`death:kadan-${role}`), [[1, '보류', 'KADAN_CHOICE_SCREEN_UNREADABLE']]);
  assert.equal(w.probes, 9, '첫 보류(1분) 뒤 순회 9번에 한 번씩');
});

test('창이 풀린 순회에도 같은 받는 사람의 창 확인은 한 번이고, 밀린 경보는 모두 한 번씩 전달한다', async () => {
  const w = world({dead: WORKERS, deadFrom: 1, workers: 3});
  w.block = (minute, role) => (role === BOSS && minute < 5 ? {screen: ''} : null);
  await w.run(7);
  assert.equal(w.probes, 4, '막힌 2·3·4분과 풀린 5분에 한 번씩');
  for (const role of WORKERS) {
    assert.deepEqual(w.rows(`death:kadan-${role}`).map(([minute, what]) => [minute, what]), [[1, '보류'], [5, '시도'], [5, '전달']]);
  }
});
