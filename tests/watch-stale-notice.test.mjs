import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {CardStore} from '../src/card-store.mjs';
import {buildCardCenter} from '../src/card-center.mjs';
import {executionBucket} from '../src/dashboard-execution.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {Mailbox, SECRETARY} from '../src/mailbox.mjs';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {runWatch} from '../src/watch-runner.mjs';
import {planStaleNotices, runStaleNotices, STALE_NOTICE_KIND, STALE_NOTICE_LIMIT} from '../src/watch-stale-notice.mjs';

const NOW = Date.parse('2026-10-19T06:00:00Z');
const mk = () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-stale-'));
  const store = new CardStore(home);
  const card = (id, role, {round = '1', work = 'w1', status = 'assigned'} = {}) => {
    const c = store.create({repo: 'repo', id, repoPath: home, body: '# ' + id});
    const r = store.update(c.key, {status: 'ready', scope: '범위'}, {revision: 1, note: '승인'});
    return store.update(c.key, {status, role, board: 'b', rallyId: work, rallyTitle: '묶음', rallyRound: round, rallyStep: 'implementation'},
      {revision: r.revision, note: '배정'});
  };
  return {home, store, card};
};
const send = (taskId, role, t, by = '감독-A') => ({kind: 'send', taskId, role, by, t, board: 'b'});
const fail = (taskId, role, t) => ({kind: 'done', taskId, role, by: role, result: 'failed', t, board: 'b'});
const center = (cards, entries) => buildCardCenter({cards, entries, tree: [], runtimeKnown: false, now: NOW}).cards;
const bucketOf = (cs, id) => executionBucket(cs.find(c => c.id === id), NOW);

test('분류: 실패로 끝난 실행의 역할이 다음 카드를 받으면 오래된 미확정, 지금 발령은 계속 지금 막힘', () => {
  const {card} = mk();
  const old = card('old', '작업자-1', {work: 'w1'}), next = card('next', '작업자-1', {work: 'w2'});
  const entries = [send('old', '작업자-1', '2026-10-18T06:00:00Z'), fail('old', '작업자-1', '2026-10-18T07:00:00Z'), send('next', '작업자-1', '2026-10-19T05:00:00Z')];
  const cs = center([old, next], entries);
  assert.equal(cs.find(c => c.id === 'old').movedOn, 'role');
  assert.equal(bucketOf(cs, 'old'), 'stale');
  assert.equal(cs.find(c => c.id === 'next').movedOn, undefined);
  assert.equal(bucketOf(cs, 'next'), 'stuck'); // 신호가 최근이고 시작 보고가 없다 = 진짜 막힘은 숨기지 않는다
});

test('분류: 같은 업무에 뒤 라운드가 있으면 오래된 미확정, 다른 업무 뒤 라운드는 상관없다', () => {
  const {card} = mk();
  const r1 = card('r1', '검수자-1', {round: '1'}), r2 = card('r2', '작업자-2', {round: '2'}), other = card('o1', '작업자-3', {round: '1', work: 'w9'});
  const entries = [send('r1', '검수자-1', '2026-10-19T05:00:00Z'), send('r2', '작업자-2', '2026-10-19T05:30:00Z'), send('o1', '작업자-3', '2026-10-19T05:30:00Z')];
  const cs = center([r1, r2, other], entries);
  assert.equal(cs.find(c => c.id === 'r1').movedOn, 'round');
  assert.equal(bucketOf(cs, 'r1'), 'stale');
  assert.equal(bucketOf(cs, 'o1'), 'stuck');
});

test('분류(발령 순서): 더 큰 라운드가 먼저 발령된 뒤 발령한 작은 라운드는 넘어간 것이 아니다', () => {
  const {card} = mk();
  const big = card('big', '검수자-5', {round: '5'}), small = card('small', '작업자-1', {round: '1'});
  const entries = [send('big', '검수자-5', '2026-10-19T05:00:00Z'), send('small', '작업자-1', '2026-10-19T05:30:00Z')];
  const cs = center([big, small], entries);
  assert.equal(cs.find(c => c.id === 'small').movedOn, undefined);
  assert.equal(bucketOf(cs, 'small'), 'stuck');
  // 재안내 경로: 세션이 사라진 상태여도 방금 발령한 작은 라운드는 안내 대상이 아니다
  assert.deepEqual(planStaleNotices({cards: [big, small], entries, now: NOW, liveSessions: new Set()}), []);
});

test('분류(발령 순서): 라운드 N이 미확정인 채 N+1이 나중에 발령되면 round 표시와 재안내가 유지된다', () => {
  const {card} = mk();
  const r1 = card('r1', '검수자-1', {round: '1'}), r2 = card('r2', '작업자-2', {round: '2'});
  const entries = [send('r1', '검수자-1', '2026-10-19T05:00:00Z'), send('r2', '작업자-2', '2026-10-19T05:30:00Z')];
  const cs = center([r1, r2], entries);
  assert.equal(cs.find(c => c.id === 'r1').movedOn, 'round');
  assert.equal(cs.find(c => c.id === 'r2').movedOn, undefined);
  const plan = planStaleNotices({cards: [r1, r2], entries, now: NOW, liveSessions: new Set()});
  assert.deepEqual(plan.flatMap(p => p.keys), ['repo/r1']);
});

test('분류(발령 순서): 발령 시각을 모르면 라운드로 넘어간 것으로 표시하지 않는다', () => {
  const {card} = mk();
  const r1 = card('r1', '검수자-1', {round: '1'}), r2 = card('r2', '작업자-2', {round: '2'});
  const noTime = center([r1, r2], [{...send('r1', '검수자-1'), t: undefined}, send('r2', '작업자-2', '2026-10-19T05:30:00Z')]);
  assert.equal(noTime.find(c => c.id === 'r1').movedOn, undefined);
  // 큰 라운드 쪽의 발령 시각을 모르면 먼저인지 나중인지 알 수 없으니 이 역시 표시하지 않는다
  const bigNoTime = center([r1, r2], [send('r1', '검수자-1', '2026-10-19T05:00:00Z'), {...send('r2', '작업자-2'), t: undefined}]);
  assert.equal(bigNoTime.find(c => c.id === 'r1').movedOn, undefined);
});

// 검수 changes(2026-11-20): 같은 카드·역할의 재발령이 sentAt을 덮어도 큰 라운드의 첫 발령 시각은 남아야 한다.
const lowHigh = () => {
  const {card} = mk();
  return [card('low', '작업자-1', {round: '1'}), card('high', '검수자-2', {round: '2'})];
};
const noticeKeys = (cards, entries) => planStaleNotices({cards, entries, now: NOW, liveSessions: new Set()}).flatMap(p => p.keys);

test('분류(첫 발령 보존): 먼저 발령된 큰 라운드를 같은 담당에게 재발령해도 작은 라운드는 넘어간 것이 아니다', () => {
  const [low, high] = lowHigh();
  const entries = [send('high', '검수자-2', '2026-10-19T05:00:00Z'), send('low', '작업자-1', '2026-10-19T05:10:00Z'),
    send('high', '검수자-2', '2026-10-19T05:20:00Z')];
  const cs = center([low, high], entries);
  assert.equal(cs.find(c => c.id === 'low').movedOn, undefined);
  assert.equal(bucketOf(cs, 'low'), 'stuck');
  assert.deepEqual(noticeKeys([low, high], entries), []);
  // 마지막 발령(sentAt)의 뜻은 그대로고 첫 발령은 따로 남는다
  const run = cs.find(c => c.id === 'high').runs[0];
  assert.equal(run.sentAt, '2026-10-19T05:20:00Z');
  assert.equal(run.firstSentAt, '2026-10-19T05:00:00Z');
});

test('분류(첫 발령 보존): 큰 라운드의 첫 발령 시각을 모르면 뒤 재발령 시각으로 순서를 지어내지 않는다', () => {
  const [low, high] = lowHigh();
  const entries = [{...send('high', '검수자-2'), t: undefined}, send('low', '작업자-1', '2026-10-19T05:10:00Z'),
    send('high', '검수자-2', '2026-10-19T05:20:00Z')];
  const cs = center([low, high], entries);
  assert.equal(cs.find(c => c.id === 'low').movedOn, undefined);
  assert.equal(bucketOf(cs, 'low'), 'stuck');
  assert.deepEqual(noticeKeys([low, high], entries), []);
});

test('분류(첫 발령 보존): 큰 라운드가 나중에 발령된 뒤 시각 없는 재발령이 와도 round 표시는 유지된다', () => {
  const [low, high] = lowHigh();
  const entries = [send('low', '작업자-1', '2026-10-19T05:10:00Z'), send('high', '검수자-2', '2026-10-19T05:15:00Z'),
    {...send('high', '검수자-2'), t: undefined}];
  const cs = center([low, high], entries);
  assert.equal(cs.find(c => c.id === 'low').movedOn, 'round');
  assert.equal(bucketOf(cs, 'low'), 'stale');
  assert.deepEqual(noticeKeys([low, high], entries), ['repo/low']);
});

// 재검수 changes(2026-11-20): 발령 없이 완료만 기록된 행(수동 완료)은 큰 라운드의 발령 시각 계산에 넣지 않는다.
const manualDone = (taskId, role, t) => ({kind: 'done', taskId, role, by: '감독-A', result: 'ok', t, board: 'b'});

test('분류(완료만 있는 행): 큰 라운드에 다른 역할의 수동 완료가 있어도 확인된 첫 발령으로 round 표시가 유지된다', () => {
  const [low, high] = lowHigh();
  const base = [send('low', '작업자-1', '2026-10-19T05:10:00Z'), send('high', '검수자-2', '2026-10-19T05:15:00Z')];
  for (const [name, extra] of [['완료 없음', []], ['다른 역할의 완료만', [manualDone('high', '다른-역할', '2026-10-19T05:20:00Z')]],
    ['실제 발령 담당의 완료', [manualDone('high', '검수자-2', '2026-10-19T05:20:00Z')]]]) {
    const entries = [...base, ...extra];
    const cs = center([low, high], entries);
    assert.equal(cs.find(c => c.id === 'low').movedOn, 'round', name);
    assert.equal(bucketOf(cs, 'low'), 'stale', name);
    assert.deepEqual(noticeKeys([low, high], entries), ['repo/low'], name);
  }
});

test('분류(완료만 있는 행): 다른 역할의 실제 발령인데 시각을 모르면 여전히 판정하지 않는다', () => {
  const [low, high] = lowHigh();
  const entries = [send('low', '작업자-1', '2026-10-19T05:10:00Z'), send('high', '검수자-2', '2026-10-19T05:15:00Z'),
    {...send('high', '다른-역할'), t: undefined}];
  const cs = center([low, high], entries);
  assert.equal(cs.find(c => c.id === 'low').movedOn, undefined);
  assert.equal(bucketOf(cs, 'low'), 'stuck');
  assert.deepEqual(noticeKeys([low, high], entries), []);
});

test('분류: 취소·일시정지된 옛 실행은 오래된 미확정이 아니라 제 칸에 남고 재안내도 없다', () => {
  const {card, store} = mk();
  const a = card('c1', '작업자-1', {work: 'w1'}), b = card('h1', '작업자-1', {work: 'w3'}), next = card('n1', '작업자-1', {work: 'w2'});
  const cancelled = store.update(a.key, {status: 'cancelled'}, {revision: a.revision, note: '취소'});
  const held = store.update(b.key, {status: 'hold'}, {revision: b.revision, note: '보류'});
  const entries = [send('c1', '작업자-1', '2026-10-17T06:00:00Z'), send('h1', '작업자-1', '2026-10-18T06:00:00Z'), send('n1', '작업자-1', '2026-10-19T05:00:00Z')];
  const cs = center([cancelled, held, next], entries);
  assert.equal(bucketOf(cs, 'c1'), 'closed');
  assert.equal(bucketOf(cs, 'h1'), 'hold');
  assert.deepEqual(planStaleNotices({cards: [cancelled, held, next], entries, now: NOW}), []);
});

const setup = () => {
  const {card, store} = mk();
  const old1 = card('old1', '작업자-1', {work: 'w1'}), old2 = card('old2', '작업자-2', {work: 'w1', round: '1'});
  const next1 = card('next1', '작업자-1', {work: 'w2'}), later = card('later', '작업자-9', {work: 'w1', round: '2'});
  const entries = [
    send('old1', '작업자-1', '2026-10-18T06:00:00Z', '감독-A'), fail('old1', '작업자-1', '2026-10-18T07:00:00Z'), send('old2', '작업자-2', '2026-10-18T06:10:00Z', '감독-B'),
    send('next1', '작업자-1', '2026-10-19T05:00:00Z', '감독-A'), send('later', '작업자-9', '2026-10-19T05:10:00Z', '감독-A'),
  ];
  return {cards: [old1, old2, next1, later], entries, store};
};

test('재안내: 감독별로 한 통에 묶고, 판정 명령 뼈대는 있되 DONE 마커는 넣지 않는다', () => {
  const {cards, entries} = setup();
  const plans = planStaleNotices({cards, entries, now: NOW});
  assert.deepEqual(plans.map(p => p.recipient).sort(), ['감독-A', '감독-B']);
  const a = plans.find(p => p.recipient === '감독-A');
  assert.deepEqual(a.keys, ['repo/old1']);
  assert.match(a.message, /^\[감시sh 06:00Z\] 오래된 미확정 실행 1개/);
  assert.doesNotMatch(a.message, /kadan done/); // 실패한 실행에는 결과 확정 명령을 주지 않는다
  assert.match(plans.find(p => p.recipient === '감독-B').message, /kadan done 작업자-2 repo\/old2 <ok\|failed>/);
  assert.match(a.message, /--status superseded --replaced-by/);
  assert.match(a.message, /--status cancelled/);
  assert.doesNotMatch(a.message, /KADAN:DONE/);
});

test('재안내: 실행당 평생 1회(원장 기준이라 재시작 뒤에도), 실제 전달은 가짜 콜백으로만', () => {
  const {cards, entries} = setup();
  const log = [], sent = [];
  const record = e => log.push(e);
  const first = runStaleNotices({cards, entries, now: NOW, send: (r, m) => sent.push([r, m]), record});
  assert.equal(first.sent, 2);
  assert.equal(sent.length, 2);
  assert.ok(log.every(e => e.alertKind === STALE_NOTICE_KIND && e.resolved === true && !e.id));
  assert.equal(log.filter(e => e.delivered === true).length, 2);
  assert.equal(log.filter(e => e.attempt).length, 2); // 보내기 전에 시도부터 남긴다
  const again = runStaleNotices({cards, entries: [...entries, ...log], now: NOW, send: (r, m) => sent.push([r, m]), record});
  assert.deepEqual(again, {sent: 0, unknownRecipient: 0, failed: 0, held: 0});
  assert.equal(sent.length, 2);
});

test('재안내: 알림 보류면 시도를 거두고 다음에 다시, 판정된 실행은 목록에서 빠진다', () => {
  const {cards, entries, store} = setup();
  const held = Object.assign(new Error('입력 중'), {delivery: 'not-sent', code: 'KADAN_HUMAN_ACTIVE'});
  const log = [];
  const out = runStaleNotices({cards, entries, now: NOW, record: e => log.push(e), send: () => { throw held; }});
  assert.deepEqual(out, {sent: 0, unknownRecipient: 0, failed: 0, held: 2});
  assert.ok(planStaleNotices({cards, entries: [...entries, ...log], now: NOW}).length === 2); // 안 보냈으니 다시 시도
  const cancelled = store.update(cards[0].key, {status: 'cancelled'}, {revision: cards[0].revision, note: '판정'});
  assert.ok(!planStaleNotices({cards: [cancelled, ...cards.slice(1)], entries, now: NOW}).some(p => p.keys.includes('repo/old1')));
});

test('재안내: 보낸 뒤 결과 기록이 실패해도 다시 보내지 않고, 시도 기록이 실패하면 보내지 않는다', () => {
  const {cards, entries} = setup();
  const log = [], sent = [];
  // 시도 기록만 성공하고 뒤 기록은 실패
  let n = 0;
  const flaky = e => { if (n++ % 2) throw new Error('잠금'); log.push(e); };
  runStaleNotices({cards, entries, now: NOW, send: (r, m) => sent.push(r), record: flaky});
  assert.equal(sent.length, 2);
  assert.equal(planStaleNotices({cards, entries: [...entries, ...log], now: NOW}).length, 0);
  // 시도 기록이 실패하면 보내지 않는다
  const none = [];
  const out = runStaleNotices({cards, entries, now: NOW, send: r => none.push(r), record: () => { throw new Error('잠금'); }});
  assert.equal(none.length, 0);
  assert.equal(out.failed, 2);
});

const notSent = () => { throw Object.assign(new Error('세션 없음'), {delivery: 'not-sent'}); };
test('재안내: 확실히 안 보낸 실패는 평생 1회를 쓰지 않고, 보냈거나 모르는 결과는 쓴다', () => {
  const {cards, entries} = setup();
  const log = [];
  const run = send => runStaleNotices({cards, entries: [...entries, ...log], now: NOW, record: e => log.push(e), send});
  assert.equal(run(notSent).failed, 2);
  assert.ok(log.some(e => /전달 실패\(세션 없음\)/.test(e.reason)), '실패 사유는 원장에 남는다');
  assert.equal(run(() => {}).sent, 2);
  assert.equal(run(() => {}).sent, 0, '실제로 보낸 뒤에는 다시 보내지 않는다');
  for (const delivery of ['unknown', 'sent', undefined]) {
    const other = setup(), rows = [];
    const out = runStaleNotices({cards: other.cards, entries: other.entries, now: NOW, record: e => rows.push(e),
      send: () => { throw Object.assign(new Error('영수증 없음'), {delivery}); }});
    assert.equal(out.failed, 2, String(delivery));
    assert.equal(planStaleNotices({cards: other.cards, entries: [...other.entries, ...rows], now: NOW}).length, 0, String(delivery));
  }
});

test('재안내: 안 보낸 실패가 이어지면 세 번까지는 훑기마다, 그 뒤로는 하루에 한 번만 다시 시도해 원장이 훑기 수만큼 늘지 않는다', () => {
  const {cards, entries} = setup();
  const log = [], EVERY = 10 * 60_000, DAY = 24 * 60 * 60_000;
  const sweep = (now, send) => runStaleNotices({cards, entries: [...entries, ...log], now, send,
    record: e => log.push({...e, t: new Date(now).toISOString()})});
  let now = NOW;
  for (let n = 0; n < 100; n++, now += EVERY) sweep(now, notSent);
  assert.equal(log.length, 3 * 2 * 2, '감독 2명 × 시도·실패 2줄 × 3번');
  assert.equal(sweep(now, () => {}).sent, 0);
  assert.equal(sweep(NOW + 2 * EVERY + DAY, () => {}).sent, 2, '하루 뒤에는 다시 보낸다');
  assert.equal(sweep(NOW + 9 * DAY, () => {}).sent, 0);
});

test('재안내: 세 번째 실패 기록이 한 번 안 써져 다음 훑기에 다시 써도 하루 대기는 풀리지 않는다', () => {
  const {cards, entries} = setup();
  const log = [], pendingHeld = [], EVERY = 10 * 60_000, DAY = 24 * 60 * 60_000;
  let sends = 0, broken = false;
  const sweep = now => runStaleNotices({cards, entries: [...entries, ...log], now, pendingHeld,
    send: () => { sends++; notSent(); },
    // 운영 기록처럼 쓰는 순간의 시각을 찍는다.
    record: e => { if (broken && e.notSent) throw new Error('잠금'); log.push({...e, t: new Date(now).toISOString()}); }});
  sweep(NOW); sweep(NOW + EVERY);
  broken = true; sweep(NOW + 2 * EVERY); broken = false;
  assert.deepEqual([sends, pendingHeld.length], [6, 2], '감독 2명 × 3번, 못 쓴 기록 2줄');
  sweep(NOW + 3 * EVERY);
  assert.deepEqual([sends, pendingHeld.length], [6, 0], '밀린 기록만 쓰고 다시 보내지 않는다');
  sweep(NOW + 4 * EVERY);
  assert.equal(sends, 6);
  sweep(NOW + 3 * EVERY + DAY);
  assert.equal(sends, 8, '하루 뒤에는 다시 시도한다');
});

test('재안내: 사용자가 직접 발령한 실행은 사용자 알림 길로 가고, 이름이 달라도 한 통으로 묶는다', () => {
  const {cards, entries} = setup();
  const byUser = entries.map(e => (e.kind !== 'send' ? e : {...e, by: e.taskId === 'old2' ? '사용자' : '사람'}));
  const log = [], sent = [];
  const run = send => runStaleNotices({cards, entries: [...byUser, ...log], now: NOW, record: e => log.push(e), send, liveSessions: new Set()});
  assert.equal(run(() => { throw Object.assign(new Error('사용자 알림 실패'), {delivery: 'not-sent'}); }).failed, 1);
  assert.equal(run((role, message) => sent.push([role, message])).sent, 1);
  assert.equal(run((role, message) => sent.push([role, message])).sent, 0);
  assert.deepEqual(sent.map(([role]) => role), ['@user']);
  assert.match(sent[0][1], /오래된 미확정 실행 2개/);
  assert.ok(log.every(e => e.recipient === '@user'));
});

// 감시 순회 전체를 가짜 바닥·가짜 알림으로 돌린다. 사용자 알림은 가짜 spawn이 받아 적기만 한다.
async function watchUserDispatch({failUntil = 0, until}) {
  const {cards, entries} = setup();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-stale-user-'));
  const rows = entries.map(e => (e.kind === 'send' ? {...e, by: '사람'} : e));
  const notices = [], roles = [], controller = new AbortController();
  let n = 0;
  const at = () => NOW + n * 10 * 60_000;
  await runWatch({home, signal: controller.signal, intervalMs: 600_000, stallN: 100, routes: new Map(), parents: new Map(), now: at,
    floor: {name: 'fake', list: () => [], read: () => '', alive: () => false},
    readEntries: () => rows, readCards: () => cards, readWorks: () => [],
    sendAlert: role => roles.push(role), sendNudge: role => { roles.push(role); throw Object.assign(new Error('세션 없음: kadan-' + role), {delivery: 'not-sent'}); },
    record: e => rows.push({...e, t: new Date(at()).toISOString()}), print: () => {},
    spawn: (cmd, args) => {
      if (cmd !== 'osascript' || !args.join(' ').includes('오래된 미확정')) return {status: 0, stdout: ''};
      if (n < failUntil) return {status: 1, stdout: '', stderr: 'fixture failure'};
      notices.push(n);
      return {status: 0, stdout: ''};
    },
    sleep: async () => { if (++n >= until) controller.abort(); }});
  const mailbox = new Mailbox(home, SECRETARY);
  const copies = mailbox.list({all: true}).filter(m => mailbox.read(m.mailId).body.includes('오래된 미확정'));
  return {notices, roles, copies, stale: rows.filter(e => e.alertKind === STALE_NOTICE_KIND)};
}

test('감시 순회: 사람이 발령한 실행의 재안내는 세션을 찾지 않고 사용자 알림으로 한 번 나간다', async () => {
  const ok = await watchUserDispatch({until: 4});
  assert.deepEqual([ok.notices, ok.roles.filter(r => r === '사람')], [[0], []]);
  assert.deepEqual(ok.stale.map(e => [e.recipient, e.delivered]), [['@user', false], ['@user', true]]);
  const late = await watchUserDispatch({failUntil: 2, until: 6});
  assert.deepEqual(late.notices, [2], '실패한 두 번은 1회로 치지 않고, 나간 뒤에는 다시 보내지 않는다');
  const never = await watchUserDispatch({failUntil: 9, until: 6});
  assert.deepEqual([ok, late, never].map(r => [r.notices.length, r.copies.length]), [[1, 1], [1, 1], [0, 0]],
    '비서 사본 수는 실제로 나간 알림 수와 같다');
});

test('재안내: 받는 감독의 세션이 없으면 시도도 적지 않고, 돌아온 뒤 훑기에 한 번 보낸다', () => {
  const {cards, entries} = setup();
  const log = [], sent = [];
  const run = roles => runStaleNotices({cards, entries: [...entries, ...log], now: NOW, record: e => log.push(e),
    send: role => sent.push(role), liveSessions: new Set(roles.map(role => `kadan-${role}`))});
  const recipients = planStaleNotices({cards, entries, now: NOW}).map(p => p.recipient);
  for (let i = 0; i < 3; i++) assert.deepEqual(run([]), {sent: 0, unknownRecipient: 0, failed: 0, held: 0});
  assert.deepEqual([log, sent], [[], []], '꺼진 동안 원장도 늘지 않는다');
  assert.equal(run(recipients).sent, recipients.length);
  assert.equal(run(recipients).sent, 0);
  assert.deepEqual(sent, recipients);
});

test('재안내: 받는 쪽을 모르면 보내지 않고 기록만 남기며 업무 owner가 있으면 그쪽으로 간다', () => {
  const {card} = mk();
  const old = card('x1', '작업자-1', {work: 'w1'}), next = card('x2', '작업자-1', {work: 'w2'});
  const entries = [send('x1', '작업자-1', '2026-10-18T06:00:00Z', '모름'), fail('x1', '작업자-1', '2026-10-18T07:00:00Z'), send('x2', '작업자-1', '2026-10-19T05:00:00Z', '모름')];
  const log = [], sent = [];
  const out = runStaleNotices({cards: [old, next], entries, now: NOW, send: (r) => sent.push(r), record: e => log.push(e)});
  assert.equal(out.unknownRecipient, 1);
  assert.equal(sent.length, 0);
  assert.equal(log[0].delivered, false);
  assert.equal(log[0].recipient, null);
  const works = [{owner: '업무-감독', executions: [{key: 'repo/x1'}]}];
  assert.equal(planStaleNotices({cards: [old, next], entries, works, now: NOW})[0].recipient, '업무-감독');
});

test('재안내: 한 통은 목록 상한까지만 싣고 나머지는 외 N개로 적는다', () => {
  const {card} = mk();
  const cards = [], entries = [];
  const total = STALE_NOTICE_LIMIT + 5;
  for (let i = 0; i < total; i++) {
    cards.push(card('b' + i, '작업자-' + i, {work: 'w' + i}));
    entries.push(send('b' + i, '작업자-' + i, '2026-10-18T06:00:00Z'), fail('b' + i, '작업자-' + i, '2026-10-18T07:00:00Z'));
  }
  cards.push(card('nx', '작업자-0', {work: 'wz'}));
  // 모든 역할이 다음 일을 받게 한다
  for (let i = 0; i < total; i++) { cards.push(card('c' + i, '작업자-' + i, {work: 'wc' + i})); entries.push(send('c' + i, '작업자-' + i, '2026-10-19T05:00:00Z')); }
  const [plan] = planStaleNotices({cards, entries, now: NOW});
  assert.equal(plan.keys.length, total);
  assert.equal((plan.message.match(/^- repo\//gm) || []).length, STALE_NOTICE_LIMIT);
  assert.match(plan.message, /외 5개/);
});

// 검수 boundary-probe 경계(2026-10-19 1라운드): 숨기면 안 되는 지금 막힘이 stuck으로 남는지 본다.
const bucketsOf = (specs, entries) => {
  const {card} = mk();
  const cards = specs.map(([id, role, opts, patch]) => ({...card(id, role, opts), ...(patch ?? {})}));
  return {cards, cs: center(cards, entries)};
};

test('경계: 같은 실행 재발령·발령 시각 같음·시각 없음은 지금 막힘', () => {
  let {cs} = bucketsOf([['a', 'w']], [send('a', 'w', '2026-10-19T05:00:00Z'), send('a', 'w', '2026-10-19T05:30:00Z')]);
  assert.equal(bucketOf(cs, 'a'), 'stuck');
  ({cs} = bucketsOf([['a', 'w', {work: 'x'}], ['b', 'w', {work: 'y'}]], [fail('a', 'w', '2026-10-19T05:10:00Z'),
    send('a', 'w', '2026-10-19T05:00:00Z'), send('b', 'w', '2026-10-19T05:00:00Z')]));
  assert.equal(bucketOf(cs, 'a'), 'stuck');
  ({cs} = bucketsOf([['a', 'w', {work: 'x'}], ['b', 'w', {work: 'y'}]], [{...send('a', 'w'), t: undefined}, fail('a', 'w', '2026-10-19T05:10:00Z'),
    send('b', 'w', '2026-10-19T05:00:00Z')]));
  assert.equal(bucketOf(cs, 'a'), 'stuck');
});

test('경계: 같은 라운드·업무 없음·다른 저장소 같은 업무·같은 ID 다른 저장소는 지금 막힘', () => {
  const {card} = mk();
  const a = card('a', 'w', {round: '1'}), b = card('b', 'r', {round: '1'});
  assert.equal(bucketOf(center([a, b], [send('a', 'w', '2026-10-19T05:00:00Z'), send('b', 'r', '2026-10-19T05:10:00Z')]), 'a'), 'stuck');
  const noWork = {...a, rallyId: undefined}, later = {...card('c', 'r', {round: '2'}), rallyId: undefined};
  assert.equal(bucketOf(center([noWork, later], [send('a', 'w', '2026-10-19T05:00:00Z'), send('c', 'r', '2026-10-19T05:10:00Z')]), 'a'), 'stuck');
  const other = {...card('d', 'r', {round: '2'}), repo: 'other', key: 'other/d'};
  assert.equal(bucketOf(center([a, other], [send('a', 'w', '2026-10-19T05:00:00Z'), send('other/d', 'r', '2026-10-19T05:10:00Z')]), 'a'), 'stuck');
  const sameId = {...card('e', 'r'), id: 'a', repo: 'other', key: 'other/a'};
  assert.equal(bucketOf(center([a, sameId], [send('a', 'w', '2026-10-19T05:00:00Z'), send('other/a', 'r', '2026-10-19T05:10:00Z')]), 'a'), 'stuck');
});

test('경계(F1): 인계받은 실행은 새 담당의 과거 발령에 밀려나지 않는다', () => {
  const {card} = mk();
  const a = {...card('a', 'old', {work: 'x'}), at: '2026-10-19T04:00:00Z'}, b = card('b', 'new', {work: 'y'});
  const entries = [send('a', 'old', '2026-10-19T05:00:00Z'), fail('a', 'old', '2026-10-19T05:10:00Z'),
    send('b', 'new', '2026-10-19T05:20:00Z'),
    {kind: 'handover', phase: 'transferred', from: 'old', to: 'new', taskIds: ['a'], handoverId: 'h1', t: '2026-10-19T05:40:00Z'}];
  const cs = center([a, b], entries);
  assert.equal(cs.find(c => c.id === 'a').role, 'new');
  assert.equal(cs.find(c => c.id === 'a').movedOn, undefined);
  assert.equal(bucketOf(cs, 'a'), 'stuck');
});

test('경계(F1): 같은 역할의 동시 발령은 결과 없이 진행 중인 쪽을 넘기지 않고, 실패로 끝난 뒤의 새 발령만 넘긴다', () => {
  const {card} = mk();
  const a = card('a', 'w', {work: 'x'}), b = card('b', 'w', {work: 'y'});
  const concurrent = center([a, b], [send('a', 'w', '2026-10-19T05:00:00Z'), send('b', 'w', '2026-10-19T05:20:00Z')]);
  assert.equal(bucketOf(concurrent, 'a'), 'stuck');
  const failed = center([a, b], [send('a', 'w', '2026-10-19T05:00:00Z'), fail('a', 'w', '2026-10-19T05:10:00Z'), send('b', 'w', '2026-10-19T05:20:00Z')]);
  assert.equal(failed.find(c => c.id === 'a').movedOn, 'role');
});

test('경계(F2): 발령하지 않은 뒤 라운드(준비·취소·초안·보류)는 근거가 아니다', () => {
  const {card, store} = mk();
  for (const status of ['ready', 'cancelled', 'draft', 'hold', 'archived']) {
    const a = card('a' + status, 'w', {round: '1', work: 'u' + status});
    const made = card('b' + status, 'r', {round: '2', work: 'u' + status});
    const b = status === 'ready' || status === 'cancelled' || status === 'hold' || status === 'archived'
      ? store.update(made.key, {status}, {revision: made.revision, note: status}) : {...made, status};
    const cs = center([a, b], [send('a' + status, 'w', '2026-10-19T05:00:00Z')]);
    assert.equal(bucketOf(cs, 'a' + status), 'stuck', status);
  }
  // 발령은 됐지만 취소된 뒤 라운드도 근거가 아니다
  const a = card('ax', 'w', {round: '1', work: 'ux'}), made = card('bx', 'r', {round: '2', work: 'ux'});
  const b = store.update(made.key, {status: 'cancelled'}, {revision: made.revision, note: '취소'});
  assert.equal(bucketOf(center([a, b], [send('ax', 'w', '2026-10-19T05:00:00Z'), send('bx', 'r', '2026-10-19T05:10:00Z')]), 'ax'), 'stuck');
});

// KDN-TODO-168: 같은 검수자에게 "앞 검수 뒤 시작"으로 발령한 실행은 같은 업무에 뒤 라운드가 생겨도 순서를 기다리는 중이다.
const queueSetup = () => {
  const {card, store} = mk();
  const front = card('front', '검수자-1', {work: 'w1'}), queued = card('queued', '검수자-1', {work: 'w2', round: '1'});
  const later = card('later', '작업자-2', {work: 'w2', round: '2'});
  const entries = [send('front', '검수자-1', '2026-10-19T04:00:00Z'), send('queued', '검수자-1', '2026-10-19T04:10:00Z'),
    send('later', '작업자-2', '2026-10-19T05:00:00Z')];
  return {store, front, queued, later, entries};
};
const ALIVE = new Set(['kadan-검수자-1', 'kadan-작업자-2']);
const noticed = (cards, entries, liveSessions = ALIVE) => planStaleNotices({cards, entries, now: NOW, liveSessions}).flatMap(p => p.keys);
const running = (c, at) => ({...c, activity: 'running', activityRole: c.role, activityAt: at});

test('순서 대기(168): 담당이 앞서 받은 실행을 하는 중이면 뒤 라운드가 있어도 넘어간 실행으로 안내하지 않는다', () => {
  const {front, queued, later, entries} = queueSetup();
  for (const first of [front, running(front, '2026-10-19T04:05:00Z')]) {
    assert.deepEqual(noticed([first, queued, later], entries), []);
    assert.equal(center([first, queued, later], entries).find(c => c.id === 'queued').movedOn, undefined);
  }
  // 같은 업무 안에서 앞 라운드 검수를 하는 중이어도 같다(앞 검수도 뒤 라운드에 걸리지만 시작 보고가 있다).
  const {card} = mk();
  const r1 = running(card('r1', '검수자-1', {round: '1'}), '2026-10-19T04:05:00Z'), r2 = card('r2', '검수자-1', {round: '2'});
  const r3 = card('r3', '작업자-2', {round: '3'});
  assert.deepEqual(noticed([r1, r2, r3], [send('r1', '검수자-1', '2026-10-19T04:00:00Z'), send('r2', '검수자-1', '2026-10-19T04:10:00Z'),
    send('r3', '작업자-2', '2026-10-19T05:00:00Z')]), []);
});

test('순서 대기(168): 앞 실행이 끝났거나 세션이 사라졌거나 앞 실행도 잊혔으면 지금처럼 안내한다', () => {
  const {store, front, queued, later, entries} = queueSetup(), cards = [front, queued, later];
  const done = {kind: 'done', taskId: 'front', role: '검수자-1', by: '감독-A', result: 'ok', t: '2026-10-19T05:10:00Z', board: 'b'};
  assert.deepEqual(noticed(cards, [...entries, done]), ['repo/queued'], '앞 실행 완료');
  assert.ok(noticed(cards, entries, new Set(['kadan-작업자-2'])).includes('repo/queued'), '세션 소실');
  assert.deepEqual(noticed([{...front, result: {by: '검수자-1', at: '2026-10-19T04:50:00Z', outcome: 'pass'}}, queued, later], entries),
    ['repo/queued'], '앞 실행 결과 등록');
  const held = store.update(front.key, {status: 'hold'}, {revision: front.revision, note: '보류'});
  assert.deepEqual(noticed([held, queued, later], entries), ['repo/queued'], '앞 실행 보류');
  // 앞 실행이 나중에 발령됐거나 다른 담당의 것이면 순서를 기다리는 것이 아니다.
  const swapped = [send('queued', '검수자-1', '2026-10-19T04:00:00Z'), send('front', '검수자-1', '2026-10-19T04:10:00Z'), entries[2]];
  assert.deepEqual(noticed(cards, swapped), ['repo/queued'], '뒤에 받은 실행');
  // 시작 보고도 없이 뒤 라운드에 밀린 실행은 앞 실행으로 치지 않는다: 둘 다 잊힌 것이다.
  const {card} = mk();
  const a = card('a', '검수자-1', {round: '1'}), b = card('b', '검수자-1', {round: '2'}), c = card('c', '작업자-2', {round: '3'});
  assert.deepEqual(noticed([a, b, c], [send('a', '검수자-1', '2026-10-19T04:00:00Z'), send('b', '검수자-1', '2026-10-19T04:10:00Z'),
    send('c', '작업자-2', '2026-10-19T05:00:00Z')]).sort(), ['repo/a', 'repo/b']);
});

const startOf = (role, t, panePid, extra = {}) => ({kind: 'start', role, session: `kadan-${role}`, cmd: 'claude', conversationMode: 'new', panePid, t, ...extra});
const byTime = rows => rows.toSorted((a, b) => a.t.localeCompare(b.t));

test('순서 대기(168, 57657629-1): 이전 세대가 두고 간 열린 실행은 새 대화의 실행을 가리지 않고, 이어 연 세션이면 지금처럼 가린다', () => {
  const {front, queued, later, entries} = queueSetup(), cards = [front, queued, later];
  const restarted = extra => byTime([startOf('검수자-1', '2026-10-19T03:50:00Z', 1), ...entries,
    {kind: 'stop', role: '검수자-1', session: 'kadan-검수자-1', t: '2026-10-19T04:04:00Z'},
    startOf('검수자-1', '2026-10-19T04:05:00Z', 2, extra)]);
  for (const [name, extra, expected] of [['새 대화', {}, ['repo/queued']], ['우편 이어받기', {inheritMail: true}, []],
    ['재개', {conversationMode: 'resume'}, []]]) {
    const rows = restarted(extra);
    assert.deepEqual(noticed(cards, rows), expected, name);
    assert.equal(center(cards, rows).find(c => c.id === 'queued').movedOn, expected.length ? 'round' : undefined, `${name} 대시보드`);
    // 감시기는 배열이 아니라 수집 손잡이를 넘긴다. 실제 원장을 거친 답도 같아야 한다.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-stale-handle-'));
    createDatabase(home); writeStorageMarker(home, 'sqlite');
    for (const row of rows) appendLedger(row, home);
    const reader = createWatchMailReader(home, null, {readCards: () => cards});
    const raw = reader.readEntries();
    assert.equal(Array.isArray(raw), false);
    assert.deepEqual(noticed(cards, raw), expected, `${name} 손잡이`);
    assert.deepEqual(noticed(cards, reader.project(raw, cards)), expected, `${name} 해석한 손잡이`);
  }
});

test('순서 대기(168, 57657629-2): 앞뒤 실행을 한 번에 넘겨받은 후임이 앞 실행을 하는 중이면 안내하지 않고, 끝나면 안내한다', () => {
  const {front, queued, later, entries} = queueSetup();
  const swap = {kind: 'handover', phase: 'transferred', from: '검수자-1', to: '검수자-2', taskIds: ['front', 'queued'], handoverId: 'h1', t: '2026-10-19T04:20:00Z'};
  const live = new Set(['kadan-검수자-2', 'kadan-작업자-2']);
  const old = c => ({...c, at: '2026-10-19T03:50:00Z'});
  const active = {...running({...front, role: '검수자-2'}, '2026-10-19T04:30:00Z'), at: '2026-10-19T04:30:00Z'};
  const cards = [active, old(queued), old(later)], rows = byTime([...entries, swap]);
  assert.deepEqual(noticed(cards, rows, live), []);
  const done = {kind: 'done', taskId: 'front', role: '검수자-2', by: '감독-A', result: 'ok', t: '2026-10-19T05:10:00Z', board: 'b'};
  assert.deepEqual(noticed(cards, [...rows, done], live), ['repo/queued'], '앞 실행 완료');
  // 뒤에 발령된 실행을 하는 중이면 먼저 발령된 실행은 순서를 기다리는 것이 아니다.
  const reversed = byTime([send('queued', '검수자-1', '2026-10-19T04:00:00Z'), send('front', '검수자-1', '2026-10-19T04:10:00Z'), entries[2], swap]);
  assert.deepEqual(noticed(cards, reversed, live), ['repo/queued'], '발령 순서가 반대');
});

test('순서 대기(168, 57657629-3): 앞 실행에 보낸 보충 글은 착수와 순서를 바꾸지 않고, 명시 재발령은 새 기준이다', () => {
  const {front, queued, later, entries} = queueSetup();
  const cards = [running(front, '2026-10-19T04:05:00Z'), queued, later];
  const extra = (t, more) => ({...send('front', '검수자-1', t), ...more}), note = {startReportAt: '2026-10-19T04:05:00Z'};
  const supplemented = byTime([...entries, extra('2026-10-19T04:20:00Z', note), extra('2026-10-19T04:30:00Z', note)]);
  const tree = [{roles: [{role: '검수자-1', life: {state: 'alive', pidState: 'match'}}]}];
  const stateOf = rows => buildCardCenter({cards, entries: rows, tree, now: NOW}).cards.find(c => c.id === 'front').displayState;
  assert.equal(stateOf(supplemented), 'running');
  assert.deepEqual(noticed(cards, supplemented), []);
  const again = [...supplemented, extra('2026-10-19T04:40:00Z')].toSorted((a, b) => a.t.localeCompare(b.t));
  assert.equal(stateOf(again), 'unconfirmed');
  assert.deepEqual(noticed(cards, again), ['repo/queued'], '명시 재발령');
  // 재발령 뒤에 새로 착수하고 받은 보충 글은 그 재발령의 순서를 따른다.
  const restarted = [running(front, '2026-10-19T04:45:00Z'), queued, later];
  const after = byTime([...again, extra('2026-10-19T04:50:00Z', {startReportAt: '2026-10-19T04:45:00Z'})]);
  assert.deepEqual(noticed(restarted, after), ['repo/queued'], '재발령 뒤 보충 글');
  // 두 실행을 함께 넘긴 뒤 후임에게 온 보충 글도 원 발령 순서를 지킨다.
  const swap = {kind: 'handover', phase: 'transferred', from: '검수자-1', to: '검수자-2', taskIds: ['front', 'queued'], handoverId: 'h1', t: '2026-10-19T04:20:00Z'};
  const heir = {...running({...front, role: '검수자-2'}, '2026-10-19T04:30:00Z'), at: '2026-10-19T04:30:00Z'};
  const moved = byTime([...entries, swap, {...send('front', '검수자-2', '2026-10-19T04:35:00Z'), startReportAt: '2026-10-19T04:30:00Z'}]);
  assert.deepEqual(noticed([heir, ...[queued, later].map(c => ({...c, at: '2026-10-19T03:50:00Z'}))], moved,
    new Set(['kadan-검수자-2', 'kadan-작업자-2'])), [], '인계 뒤 보충 글');
});

test('경계: 10/19 새 발령 직후 현재 실행은 지금 막힘으로 남는다', () => {
  const {card} = mk();
  const older = card('older', 'impl-3', {work: 'x'}), cur = card('cur', 'impl-3', {work: 'y'});
  const cs = center([older, cur], [send('older', 'impl-3', '2026-10-19T03:00:00Z'), fail('older', 'impl-3', '2026-10-19T03:30:00Z'),
    send('cur', 'impl-3', '2026-10-19T03:58:00Z')]);
  assert.equal(bucketOf(cs, 'cur'), 'stuck');
});

test('재안내(R2-F1): 세션이 사라진 옛 실행도 대시보드와 같은 생존 근거로 재안내 대상이 된다', () => {
  const {card} = mk();
  const a = card('orph-a', '작업자-9', {work: 'w1'}), b = card('orph-b', '작업자-9', {work: 'w2'});
  const entries = [send('orph-a', '작업자-9', '2026-10-19T05:00:00Z'), send('orph-b', '작업자-9', '2026-10-19T05:30:00Z')];
  const dash = buildCardCenter({cards: [a, b], entries, tree: [{roles: [{role: '작업자-9', life: {state: 'absent'}}]}], runtimeKnown: true, now: NOW}).cards;
  assert.equal(dash.find(c => c.id === 'orph-a').displayState, 'orphaned');
  assert.equal(bucketOf(dash, 'orph-a'), 'stale');
  const plan = planStaleNotices({cards: [a, b], entries, now: NOW, liveSessions: new Set()});
  assert.deepEqual(plan.flatMap(p => p.keys), ['repo/orph-a']);
  // 세션이 살아 있으면 둘 다 아니다
  assert.deepEqual(planStaleNotices({cards: [a, b], entries, now: NOW, liveSessions: new Set(['kadan-작업자-9'])}), []);
  // 생존을 모르면(관찰 실패) 보내지 않는다
  assert.deepEqual(planStaleNotices({cards: [a, b], entries, now: NOW}), []);
});

test('재안내(R2-F2): 보류 기록이 실패하면 held가 아니라 실패로 알리고 다음 훑기에 기록을 다시 쓰며, 불확실 시도는 다시 보내지 않는다', () => {
  const {cards, entries} = setup();
  const held = Object.assign(new Error('입력 중'), {delivery: 'not-sent', code: 'KADAN_HUMAN_ACTIVE'});
  const log = [], sent = [], pending = [];
  let failHeld = true;
  const record = e => { if (e.held && failHeld) throw new Error('잠금'); log.push(e); };
  const first = runStaleNotices({cards, entries, now: NOW, record, pendingHeld: pending, send: () => { throw held; }});
  assert.deepEqual(first, {sent: 0, unknownRecipient: 0, failed: 2, held: 0});
  assert.equal(pending.length, 2);
  failHeld = false;
  const second = runStaleNotices({cards, entries: [...entries, ...log], now: NOW, record, pendingHeld: pending, send: r => sent.push(r)});
  assert.equal(second.sent, 2);
  assert.equal(pending.length, 0);
  // 재시작(pendingHeld 소실): 시도만 남은 실행은 다시 보내지 않는다(한계)
  const attemptOnly = log.filter(e => e.attempt);
  assert.equal(planStaleNotices({cards, entries: [...entries, ...attemptOnly], now: NOW}).length, 0);
});
