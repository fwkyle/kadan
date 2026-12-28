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
  const w = {entries, cards, minute: 0, pasted: [], printed: [], notified: [], probes: 0, block: () => null,
    unreadable: () => null};
  // unreadable(분) → 그 순회에 읽지 못하는 것: '원장' | '카드' | '세션 목록'. null이면 모두 읽힌다.
  const readable = what => { if (w.unreadable(w.minute) === what) throw new Error(`${what} 읽기 실패(시험)`); };
  // block(분, 역할) → {screen} 화면 / {trust, code} 바닥이 붙여넣기 직전에 거절하는 창 / {hold, forceable} 입력 보호. null이면 열린 창.
  const state = session => w.block(w.minute, session.slice(6)) ?? {};
  const floor = {name: 'fake', alive: session => !(w.minute >= deadFrom && dead.includes(session.slice(6))),
    list: () => (readable('세션 목록'), starts).filter(s => floor.alive(s.session))
      .map(s => ({session: s.session, pid: s.panePid})),
    read: session => state(session).screen ?? IDLE,
    notificationHold: (session, guard) => {
      const {hold, forceable} = state(session);
      return hold && !(guard.force && forceable) ? {code: hold, message: '미룸'} : null;
    }};
  const send = ({session, role, message, notificationGuard}) => {
    const code = state(session).code ?? floor.notificationHold(session, notificationGuard)?.code;
    if (code) throw Object.assign(new Error('전송 보류'), {code, delivery: state(session).delivery ?? 'not-sent'});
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
      readEntries: () => (readable('원장'), entries), readCards: () => (readable('카드'), cards), readWorks: () => [],
      record: e => { w.onRecord?.(e); entries.push({...e, t: stamp(w.minute), minute: w.minute}); },
      print: line => w.printed.push(line), spawn: (bin, args) => {
        if (bin === 'osascript') w.notified.push({minute: w.minute, message: args.join(' ')});
        return {status: 0, stdout: ''};
      },
      sleep: async () => { if (++w.minute >= until) controller.abort(); else w.onMinute?.(w.minute); }});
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

// ---- 12-26 F06: 미뤄 둔 본인 알림이 읽기 실패 순회 한 번에 버려져, 감독은 1단을 못 받고 바로 상위로 올라갔다 ----
const MODE = {hold: 'KADAN_PANE_MODE_UNKNOWN'};
const during = (role, from, to, state) => (minute, who) =>
  (who === role && minute >= from && minute < to ? state : null);
for (const what of ['원장', '카드', '세션 목록']) {
  test(`미뤄 둔 본인 알림은 ${what} 읽기 실패가 이어져도 남고, 읽히는 첫 순회에 한 번 전달한다`, async () => {
    const w = world();
    w.block = during(BOSS, 15, 18, MODE);
    w.unreadable = minute => (minute >= 17 && minute < 22 ? what : null);
    await w.run(29);
    assert.deepEqual(w.rows(NUDGE), [[15, '보류', MODE.hold], [22, '시도'], [22, '전달']], '실패 순회마다 줄이 늘지 않는다');
    assert.deepEqual(w.sent('놀고 있음').map(p => [p.minute, p.role]), [[22, BOSS]]);
  });
}

test('읽기 실패 뒤에도 창이 계속 막혀 있으면 원장 줄은 처음 한 줄뿐이다', async () => {
  const w = world();
  w.block = during(BOSS, 15, 99, MODE);
  w.unreadable = minute => (minute >= 17 && minute < 22 ? '세션 목록' : null);
  await w.run(29);
  assert.deepEqual(w.rows(NUDGE), [[15, '보류', MODE.hold]]);
});

test('읽기 실패 사이에 경보가 사라졌으면 미뤄 둔 본인 알림을 버린다', async () => {
  const w = world();
  w.block = (minute, role) => (role !== BOSS || minute < 15 ? null : minute < 20 ? MODE : {screen: `⏺ 다시 일함\n${IDLE}`});
  w.unreadable = minute => (minute >= 17 && minute < 20 ? '세션 목록' : null);
  await w.run(30);
  assert.deepEqual(w.rows(NUDGE), [[15, '보류', MODE.hold], [20, '해소']]);
  assert.deepEqual(w.sent('놀고 있음'), []);
});

// 2단 글의 "본인에게 알렸으나 그대로"는 1단이 실제로 들어갔을 때만 맞다.
const TOLD = /15분 전에 본인에게 알렸으나 그대로/gu, UNTOLD = /본인에게 알린 기록 없음/gu;
const second = w => w.pasted.filter(p => p.role === TOP && p.message.includes('놀고 있음'));
for (const [name, block, told] of [
  ['전달됨', () => null, true],
  ['창에는 들어갔고 영수증만 실패', during(BOSS, 15, 16, {code: 'RECEIPT', delivery: 'sent'}), true],
  ['2단까지 계속 막힘', during(BOSS, 15, 99, MODE), false],
  ['보류가 아닌 전달 실패', during(BOSS, 15, 16, {code: 'PID_MISMATCH'}), false],
  ['계속 막혔고 상위 창도 막혔다 풀림', (minute, role) => (minute >= 15 && (role === BOSS || minute < 33) ? MODE : null), false],
]) {
  test(`2단 상위 글은 1단 본인 알림이 닿았는지를 사실대로 적는다: ${name}`, async () => {
    const w = world();
    w.block = block;
    await w.run(36);
    const [alert, ...more] = second(w);
    assert.deepEqual([alert?.minute, more.length], [name.includes('상위 창도') ? 33 : 30, 0]);
    // 첫 줄 요약과 '근거:' 줄 두 곳에 같은 말이 들어간다.
    assert.equal(alert.message.match(TOLD)?.length ?? 0, told ? 2 : 0, alert.message);
    assert.equal(alert.message.match(UNTOLD)?.length ?? 0, told ? 0 : 2, alert.message);
  });
}

// ---- 12-26 F08: '전달실패'로 올린 뒤에는 같은 경보의 등급·판정이 바뀌어도 다시 알리지 않았다 ----
// 감독 화면을 못 읽다가(모름·AMBER) 6분에 세션이 사라진다(죽음·RED). 경보 id는 같다.
const failedUp = w => w.entries.filter(e => e.id === `delivery-failed:${DEATH}:${TOP}`)
  .map(e => [e.minute, e.level, e.recipient, e.delivered]);
const unsent = (minute, role) => (role === BOSS ? {screen: ''} : role === TOP ? {code: 'PID_MISMATCH'} : null);
const worsening = block => Object.assign(world({dead: [BOSS], deadFrom: 6}), {block});

test('전달실패로 올린 경보도 등급·판정이 바뀐 순회에는 한 번 다시 알리고, 그대로면 되풀이하지 않는다', async () => {
  const w = worsening(unsent);
  await w.run(14);
  const [first, ...rest] = failedUp(w);
  assert.deepEqual(first.slice(1), ['AMBER', '@user', true]);
  assert.deepEqual(rest, [[6, 'RED', '@user', true]]);
  assert.deepEqual(w.rows(DEATH).map(([minute]) => minute), [first[0], 6], '원장도 바뀐 때만 한 줄씩');
  assert.deepEqual(w.notified.filter(n => n.message.includes(`kadan-${BOSS}`)).map(n => n.minute), [first[0], 6]);
});

test('전달실패로 올린 뒤 바뀐 내용이 막힌 창 앞에서 미뤄져도 풀리면 한 번 전달한다', async () => {
  const w = worsening((minute, role) =>
    (role === TOP && minute >= 6 ? (minute < 9 ? MODE : null) : unsent(minute, role)));
  await w.run(14);
  assert.deepEqual(w.rows(DEATH).slice(1), [[6, '보류', MODE.hold], [9, '시도'], [9, '전달']]);
  assert.deepEqual(w.sent('세션 종료 의심').map(p => [p.minute, p.role]), [[9, TOP]]);
});

// KDN-TODO-1060: 보류된 채 감시 대상에서 빠진 경보가 메모리에 남아, 같은 경보가 새로 열릴 때 보류 재시도로 잘못 읽혔다('시도' 줄이 하나 더 남음).
test('보류된 채 감시 대상에서 빠진 경보는 잊는다: 다시 발령받은 뒤 새로 열리면 첫 전달 한 줄뿐이다', async () => {
  const dead = [W], w = world({dead, deadFrom: 1}), [card] = w.cards;
  w.block = during(BOSS, 0, 5, {screen: ''});
  w.onMinute = minute => {
    if (minute === 3) card.status = 'cancelled';
    if (minute === 6) {
      card.status = 'assigned';
      dead.length = 0;
      w.entries.push({kind: 'send', role: W, by: BOSS, taskId: card.id, t: stamp(6)});
    }
    if (minute === 8) dead.push(W);
  };
  await w.run(12);
  assert.deepEqual(w.rows(`death:kadan-${W}`),
    [[1, '보류', 'KADAN_CHOICE_SCREEN_UNREADABLE'], [3, '해소'], [8, '전달']]);
  assert.deepEqual(w.sent(`세션 종료 의심 kadan-${W}`).map(p => [p.minute, p.role]), [[8, BOSS]]);
});
