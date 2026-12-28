import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {runWatch} from '../src/watch-runner.mjs';
import {createWatchSenders} from '../src/commands/watch.mjs';
import {NotifyHoldTracker, NOTIFY_FORCE_AT} from '../src/watch-notify-hold.mjs';
import {runStaleNotices, STALE_NOTICE_KIND} from '../src/watch-stale-notice.mjs';
import {runNotSentNotices, notSentState, NOT_SENT_NOTICE_KIND} from '../src/watch-not-sent-notice.mjs';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {watchLedgerQueryStats} from '../src/watch-ledger-query.mjs';
import {MULTI_CHOICE} from './fixtures/question-dialog-screens.mjs';

// KDN-TODO-999: 받는 감독 창이 막혀 있는 동안 '오래된 미확정'·'배정 미전달' 재안내가 훑을 때마다 원장에 시도·보류 2줄을 쌓던 문제.
// 전송 묶음은 운영과 같은 createWatchSenders이고 바닥·붙여넣기·시계만 가짜다. 1순회 = 1분. 역할 이름은 가짜다.
const MIN = 60_000, epoch = Date.parse('2026-12-28T00:00:00Z'), stamp = minute => new Date(epoch + minute * MIN).toISOString();
const W = 'qa-worker', BOSS = 'qa-boss', TOP = 'qa-top', IDLE = '⏺ 끝\n\n❯ \n';
const parents = new Map([[W, BOSS], [BOSS, TOP], [TOP, '@user']]);
const card = (id, rallyId) => ({id, key: `qa/${id}`, repo: 'qa', role: W, board: 'qa', status: 'assigned', workType: 'execution', revision: 2,
  activity: 'running', at: stamp(-60), rallyId, rallyRound: '1', watchHistorySummary: {changedAt: epoch - 60 * MIN}});
const sent = (taskId, minute) => ({kind: 'send', role: W, session: `kadan-${W}`, by: BOSS, taskId, executionKey: `qa/${taskId}`, t: stamp(minute)});

// every: 재안내가 훑는 간격(순회 수). first: 처음 훑는 순회.
const NOTICES = {
  '오래된 미확정': {kind: STALE_NOTICE_KIND, every: 10, text: '오래된 미확정 실행', cards: [card('old', 'w1'), card('next', 'w2')], works: [],
    rows: [sent('old', -50), {kind: 'done', role: W, taskId: 'old', executionKey: 'qa/old', by: W, result: 'failed', t: stamp(-40)}, sent('next', -30)]},
  '배정 미전달': {kind: NOT_SENT_NOTICE_KIND, every: 1, text: '배정만 되고 전달 안 된 실행', cards: [card('e1', 'w1')],
    works: [{key: 'qa/w', status: 'open', owner: BOSS, at: stamp(-90), executions: [{key: 'qa/e1'}], history: []}], rows: []},
};

function world({kind, text, cards, works, rows}, blockAt) {
  const starts = [W, BOSS, TOP].map((role, i) => ({kind: 'start', role, session: `kadan-${role}`, panePid: i + 1, t: stamp(-80)}));
  const w = {minute: 0, entries: [...starts, ...rows], pasted: []};
  const state = session => (session === `kadan-${BOSS}` ? blockAt(w.minute) : null) ?? {};
  const floor = {name: 'fake', alive: () => true, list: () => starts.map(s => ({session: s.session, pid: s.panePid})), read: () => IDLE,
    notificationHold: (session, guard) => {
      const {hold, forceable} = state(session);
      return hold && !(guard.force && forceable) ? {code: hold, message: '미룸'} : null;
    }};
  const send = ({session, message, notificationGuard}) => {
    const code = state(session).code ?? floor.notificationHold(session, notificationGuard)?.code;
    if (code) throw Object.assign(new Error('전송 보류'), {code, delivery: 'not-sent'});
    if (message.includes(text)) w.pasted.push(w.minute);
    return {};
  };
  // until 분까지 돌고 끈다. 다시 부르면 같은 원장으로 재시작한 것이다.
  w.run = async until => {
    const controller = new AbortController(), tracker = w.tracker = new NotifyHoldTracker(), now = () => epoch + w.minute * MIN;
    const senders = createWatchSenders(() => w.entries, {selectedFloor: floor, tracker, send, readTrust: session => state(session).trust ?? IDLE});
    await runWatch({signal: controller.signal, intervalMs: MIN, stallN: 10_000, stallAfterMs: 1e10, idleMs: 1e10, startReportGraceMs: 1e10,
      parents, routes: new Map(), superRole: TOP, now, floor, holdTracker: tracker, ...senders,
      readEntries: () => w.entries, readCards: () => cards, readWorks: () => works,
      record: e => w.entries.push({...e, t: stamp(w.minute)}), print: () => {}, spawn: () => ({status: 0, stdout: ''}),
      sleep: async () => { if (++w.minute >= until) controller.abort(); }});
  };
  w.rows = () => w.entries.filter(e => e.kind === 'alert' && e.alertKind === kind)
    .map(e => (e.attempt ? '시도' : e.held ? '보류' : e.delivered ? '전달' : '실패'));
  return w;
}
const QUESTION = {trust: MULTI_CHOICE, code: 'KADAN_QUESTION_DIALOG'};

for (const [name, notice] of Object.entries(NOTICES)) {
  test(`막힌 창 앞에서 50번 훑어도 처음 2줄만 남고, 풀리면 한 번 간다: ${name}`, async () => {
    let open = false;
    const w = world(notice, () => (open ? null : QUESTION)), blockedUntil = 50 * notice.every;
    await w.run(blockedUntil);
    assert.equal(w.rows().length, 2, `막힌 채 50번 훑은 원장 줄 수 ${w.rows().length}`);
    assert.deepEqual([w.rows(), w.pasted], [['시도', '보류'], []]);
    await w.run(blockedUntil + 3 * notice.every);
    assert.deepEqual(w.rows(), ['시도', '보류', '시도', '보류'], '재시작하면 기억이 없어 한 번만 더 남는다');
    open = true;
    await w.run(blockedUntil + 6 * notice.every);
    assert.deepEqual([w.rows().slice(4), w.pasted.length], [['시도', '전달'], 1]);
  });

  test(`감시기를 끄지 않은 채 풀려도 정확히 한 번 간다: ${name}`, async () => {
    const free = 5 * notice.every, w = world(notice, minute => (minute < free ? QUESTION : null));
    await w.run(9 * notice.every);
    assert.deepEqual([w.rows(), w.pasted], [['시도', '보류', '시도', '전달'], [free]]);
  });
}

test('배정 미전달: 강제로 풀 수 있는 사람 입력은 지금처럼 5번 밀린 다음 순회에 넣는다', async () => {
  const w = world(NOTICES['배정 미전달'], () => ({hold: 'KADAN_HUMAN_ACTIVE', forceable: true}));
  await w.run(12);
  assert.deepEqual([w.rows(), w.pasted], [['시도', '보류', '시도', '전달'], [NOTIFY_FORCE_AT]]);
});

// 함수 단위: 보류 줄을 못 써 pendingHeld로 넘어간 경우와, 보류가 아닌 실패.
const RUN = {
  '오래된 미확정': (notice, options) => runStaleNotices({cards: notice.cards, works: notice.works, ...options}),
  '배정 미전달': (notice, options) => runNotSentNotices({cards: notice.cards, works: notice.works, ...options}),
};
function unit(name) {
  const notice = NOTICES[name], log = [], pendingHeld = [], holding = new Set();
  let state = notSentState();
  const w = {log, pendingHeld, sends: 0, blocked: true, error: 'KADAN_HUMAN_ACTIVE', broken: false};
  w.sweep = minute => RUN[name](notice, {entries: [...notice.rows, ...log], now: epoch + minute * MIN, pendingHeld,
    ...(name === '배정 미전달' ? {state} : {holding}), hold: () => (w.blocked ? {code: 'KADAN_HUMAN_ACTIVE'} : null),
    send: () => { w.sends++; if (w.error) throw Object.assign(new Error('거절'), {code: w.error, delivery: 'not-sent'}); },
    record: e => { if (w.broken && (e.held || e.notSent)) throw new Error('잠금');
      log.push({t: stamp(minute), ...e}); }}); // 원장 저장과 같다: 줄에 시각이 있으면 그대로 두고, 없을 때만 쓴 시각을 붙인다
  // 감시기 재시작: 원장만 남고 메모리는 새것이다.
  w.restart = () => { state = notSentState(); holding.clear(); pendingHeld.length = 0; };
  w.delivered = () => log.filter(e => e.delivered).length;
  return w;
}
for (const name of Object.keys(NOTICES)) {
  test(`보류 줄을 못 썼으면 다음 훑기에 그 줄만 다시 쓰고, 풀리면 한 번 보낸다: ${name}`, () => {
    const w = unit(name);
    w.broken = true; w.sweep(0); w.broken = false;
    assert.deepEqual([w.log.length, w.pendingHeld.length, w.sends], [1, 1, 1]);
    for (let n = 1; n < 6; n++) w.sweep(n);
    assert.deepEqual([w.log.length, w.pendingHeld.length, w.sends], [2, 0, 1], '밀린 보류 줄만 쓴다');
    w.blocked = false; w.error = null;
    for (let n = 6; n < 9; n++) w.sweep(n);
    assert.deepEqual([w.sends, w.log.filter(e => e.delivered).length], [2, 1]);
  });

  test(`보류가 아닌 전송 전 거절은 창 확인으로 건너뛰지 않는다: ${name}`, () => {
    const w = unit(name);
    w.error = 'KADAN_SESSION_MISSING';
    for (let n = 0; n < 3; n++) w.sweep(n);
    assert.equal(w.sends, 3);
  });
}

// KDN-TODO-1107: 받는 세션이 전송 직전에 꺼지거나 PID가 바뀐 거절(보류 아님)이 이어지면 배정 미전달만 훑을 때마다 2줄씩 쌓이던 문제.
const DAY = 24 * 60;
for (const name of Object.keys(NOTICES)) for (const restart of [false, true]) {
  const how = `${name}, ${restart ? '훑을 때마다 재시작' : '감시기 유지'}`;
  test(`KDN-TODO-1107: 보류가 아닌 전송 전 거절은 50번 훑어도 3번·6줄에서 멈추고 하루마다 한 번 다시 보낸다: ${how}`, () => {
    const w = unit(name), sweep = minute => { if (restart) w.restart(); w.sweep(minute); };
    Object.assign(w, {error: 'KADAN_SESSION_MISSING', blocked: false});
    for (let n = 0; n < 50; n++) sweep(n);
    assert.deepEqual([w.sends, w.log.length], [3, 6], '전송 수·원장 줄 수');
    sweep(2 + DAY - 1);
    assert.equal(w.sends, 3, '마지막 실패(2분) 뒤 하루가 지나기 전');
    for (let n = 0; n < 50; n++) sweep(2 + DAY + n);
    assert.deepEqual([w.sends, w.log.length], [4, 8], '하루 뒤 한 번 더');
    w.error = null;
    for (let n = 0; n < 50; n++) sweep(2 + 2 * DAY + n);
    assert.deepEqual([w.sends, w.delivered()], [5, 1], '풀리면 한 번 간다');
  });

  test(`KDN-TODO-1107: 입력 보류는 횟수로 세지 않고, 보류가 풀린 뒤의 거절만 3번까지 센다: ${how}`, () => {
    const w = unit(name);
    for (let n = 0; n < 4; n++) { if (restart) w.restart(); w.sweep(n); }
    const held = restart ? 4 : 1; // 재시작하면 기억이 없어 보류마다 한 번 더 시도한다
    assert.deepEqual([w.sends, w.log.length], [held, held * 2]);
    Object.assign(w, {error: 'KADAN_PID_MISMATCH', blocked: false});
    for (let n = 4; n < 50; n++) { if (restart) w.restart(); w.sweep(n); }
    assert.deepEqual([w.sends, w.log.length], [held + 3, (held + 3) * 2]);
  });
}
for (const name of Object.keys(NOTICES)) {
  test(`KDN-TODO-1107: 거둠 줄을 못 쓴 거절도 한 번으로 세고, 밀린 줄은 한 번만 다시 쓴다: ${name}`, () => {
    const w = unit(name);
    Object.assign(w, {error: 'KADAN_SESSION_MISSING', blocked: false});
    w.sweep(0); w.broken = true; w.sweep(1); w.sweep(2); w.broken = false;
    assert.deepEqual([w.sends, w.log.length, w.pendingHeld.length], [2, 3, 1]);
    for (let n = 3; n < 50; n++) w.sweep(n);
    assert.deepEqual([w.sends, w.log.length, w.pendingHeld.length], [3, 6, 0]);
    w.restart(); w.sweep(50);
    assert.equal(w.sends, 3, '재시작해도 원장에서 같은 횟수를 센다');
  });

  for (const restart of [false, true]) {
    const how = `${name}, ${restart ? '재시작' : '감시기 유지'}`;
    test(`KDN-TODO-1107: 늦게 쓴 거둠 줄에도 실패한 시각이 남고, 하루는 쓴 시각이 아니라 그 시각부터 센다: ${how}`, () => {
      const w = unit(name);
      Object.assign(w, {error: 'KADAN_SESSION_MISSING', blocked: false});
      w.sweep(0); w.sweep(1);
      w.broken = true; for (let n = 2; n < 30; n++) w.sweep(n); // 3번째 거절(2분)의 거둠 줄을 30분에야 쓴다
      w.broken = false; w.sweep(30);
      assert.deepEqual([w.sends, w.log.length, w.pendingHeld.length], [3, 6, 0]);
      assert.deepEqual(w.log.filter(e => e.notSent).map(e => e.t), [0, 1, 2].map(stamp), '실패한 시각');
      if (restart) w.restart();
      w.sweep(2 + DAY - 1);
      assert.equal(w.sends, 3, '실패(2분) 뒤 하루가 지나기 전');
      w.sweep(2 + DAY);
      assert.deepEqual([w.sends, w.log.length], [4, 8], '쓴 시각(30분)으로 세면 아직 쉬는 때다');
    });
  }
}
test('KDN-TODO-1107: 감시 순회에서도 배정 미전달 거절은 3번에서 멈추고, 재시작해도 이어 센다', async () => {
  const w = world(NOTICES['배정 미전달'], () => ({code: 'KADAN_SESSION_MISSING'}));
  await w.run(50);
  assert.deepEqual([w.rows(), w.pasted], [['시도', '보류', '시도', '보류', '시도', '보류'], []]);
  await w.run(60);
  assert.equal(w.rows().length, 6);
});

// KDN-TODO-998: 재시작 첫 순회가 보류 경보마다 마지막 기록을 원장에서 다시 찾던 조회. 운영과 같은 SQLite 수집 손잡이로 센다.
async function restartOpens(heldCount) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-held-seed-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  const roles = [BOSS, ...Array.from({length: 5}, (_, i) => `qa-w${i}`)];
  const starts = roles.map((role, i) => ({kind: 'start', role, session: `kadan-${role}`, panePid: i + 1, t: stamp(-80)}));
  for (const entry of starts) appendLedger(entry, home);
  for (let i = 0; i < heldCount; i++) appendLedger({kind: 'alert', id: `death:kadan-qa-w${i}`, alertKind: '죽음', level: 'RED', role: `qa-w${i}`,
    session: `kadan-qa-w${i}`, recipient: BOSS, delivered: false, held: true, heldCode: 'KADAN_HUMAN_ACTIVE', by: 'watch', t: stamp(-10)}, home);
  const reader = createWatchMailReader(home, null, {readCards: () => [], readWorks: () => [], readRoles: () => []});
  const controller = new AbortController(), before = watchLedgerQueryStats.opens;
  await runWatch({signal: controller.signal, intervalMs: MIN, stallN: 100, idleMs: 1e10, parents, routes: new Map(), superRole: BOSS, now: () => epoch,
    floor: {name: 'fake', alive: () => true, list: () => starts.map(s => ({session: s.session, pid: s.panePid})), read: () => IDLE},
    readEntries: reader.readEntries, projectEntries: reader.project, readCards: () => [], readWorks: () => [], record: e => appendLedger(e, home),
    sendAlert: () => {}, print: () => {}, spawn: () => ({status: 0, stdout: ''}), sleep: async () => controller.abort()});
  return watchLedgerQueryStats.opens - before;
}
test('KDN-TODO-998: 재시작 첫 순회의 원장 조회 수는 보류 경보 수에 따라 늘지 않는다', async () => {
  const [one, five] = [await restartOpens(1), await restartOpens(5)];
  assert.equal(five - one, 0, `보류 1건 ${one}회, 5건 ${five}회`);
});
