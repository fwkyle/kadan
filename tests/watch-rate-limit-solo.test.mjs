// 자유 세션(solo)의 일시적 429 자동 재개(2026-12-23 kyle 승인). 카드가 없는 창에 1·2·3분 제한 재개를 주되,
// 사람 입력·새 지시·실제 사용 한도·프로필 변경이면 보내지 않고, 상위 경보를 만들지 않으며, 작업자 재개·큐 재개는 그대로다.
// 가짜 시계·가짜 바닥·격리 홈만 쓴다. 역할 이름은 운영 이름이 아닌 가짜다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {checkFailures} from '../src/watch-cycle-folds.mjs';
import {RateLimitRetry, terminal429} from '../src/watch-rate-limit.mjs';
import {runWatch} from '../src/watch-runner.mjs';
import {createWatchSenders} from '../src/commands/watch.mjs';
import {guardedSend} from '../src/cli-guarded-send.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {watchLedgerHandle, watchEntries} from '../src/watch-ledger-handle.mjs';
import {watchLedgerQueryStats} from '../src/watch-ledger-query.mjs';
import {collectRoles} from '../src/watch-roles.mjs';
import {createWatchStoreReaders} from '../src/watch-store-cache.mjs';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {cmdSoloMail} from '../src/solo-mail.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {sendTmux, notificationHold} from '../src/floor-tmux.mjs';
import {choiceDialog} from '../src/choice-dialog.mjs';
import {autoContinueStop} from '../src/watch-auto-continue-resume.mjs';
import {queuedInputBanner, QUEUE_BANNER} from '../src/watch-queue-resume.mjs';
import * as A from './fixtures/auto-continue-screens.mjs';
import * as S from './fixtures/choice-dialog-screens.mjs';

const SOLO = 'memo-free', SESSION = `kadan-${SOLO}`, WORKER = 'qa-w', BOSS = 'qa-boss';
const failure = '■ exceeded retry limit, last status: 429 Too Many Requests';
const screen = n => `${Array(n).fill(failure).join('\n')}\n\n›\n gpt-6-sol low`;
const iso = ms => new Date(ms).toISOString();
const held = (code = 'KADAN_HUMAN_ACTIVE', delivery = 'not-sent') => Object.assign(new Error('fixture'), {code, delivery});
const TEXT = n => `일시적 429 뒤 제한 재개 ${n}/3입니다. 방금 멈춘 지점만 이어가세요. 이미 완료된 저장·배포·도구 명령은 반복하지 마세요.`;

function fixture() {
  const entries = [], sent = [], scheduled = [];
  const seen = {role: SOLO, alive: true, pid: 1, expectedPid: 1, startedAt: 'start', screen: screen(1)};
  const f = {entries, sent, scheduled, seen, now: 0, solo: new Map([[SESSION, seen]]), observations: new Map(), tasks: [],
    fresh: () => true, resume: (...args) => sent.push(args), alerts: [],
    actions: () => entries.filter(e => e.kind === 'rate-limit-retry').map(e => e.action),
    tick(now = f.now) {
      f.now = now;
      // 매번 새 객체: 감시기를 다시 켜도 원장만으로 이어진다.
      const retry = new RateLimitRetry({record: e => entries.push(e), resume: (...a) => f.resume(...a), onSchedule: e => scheduled.push(e.role)});
      const suppressed = retry.tick({entries, now, tasks: f.tasks, observations: f.observations, soloObservations: f.solo, fresh: (...a) => f.fresh(...a)});
      f.alerts.push(...retry.alerts);
      return suppressed;
    }};
  return f;
}

test('카드 없는 solo: 1·2·3분 뒤 최대 3회, 완료 기록·새 우편으로도 횟수가 돌아가지 않고 소진돼도 상위 경보가 없다', () => {
  const f = fixture();
  assert.deepEqual([...f.tick(0)], [SESSION]);
  assert.deepEqual({...f.entries[0]}, {kind: 'rate-limit-retry', by: 'watch', key: `${SESSION}:start:1:solo`, role: SOLO, session: SESSION,
    pid: 1, at: 0, action: 'scheduled', solo: true, attempt: 1, dueAt: 60_000,
    fingerprint: terminal429(screen(1), 0).fingerprint, errorKey: terminal429(screen(1), 0).errorKey});
  f.tick(59_999); assert.equal(f.sent.length, 0);
  assert.deepEqual([...f.tick(60_000)], [SESSION]);
  assert.deepEqual(f.sent, [[SOLO, TEXT(1), 1, {solo: true}]]);
  f.tick(61_000); assert.equal(f.sent.length, 1, '같은 오류 화면에 다시 보내지 않는다');
  f.entries.push({kind: 'done', role: SOLO, result: 'ok', t: iso(61_500)});
  f.seen.screen = screen(2); f.tick(62_000); assert.equal(f.entries.at(-1).dueAt, 182_000);
  f.tick(182_000); assert.equal(f.sent[1][1], TEXT(2));
  f.seen.screen = screen(3); f.tick(183_000); assert.equal(f.entries.at(-1).dueAt, 363_000);
  f.tick(363_000); assert.equal(f.sent[2][1], TEXT(3));
  f.entries.push({kind: 'done', role: SOLO, result: 'ok', t: iso(364_000)});
  f.seen.screen = screen(4); assert.equal(f.tick(365_000).size, 0);
  assert.equal(f.actions().filter(a => a === 'scheduled').length, 3);
  assert.equal(f.sent.length, 3);
  assert.deepEqual(f.alerts, []);
  assert.ok(f.entries.filter(e => e.kind === 'rate-limit-retry').every(e => e.solo === true && !('taskId' in e)));
  // 다시 띄운 새 세대는 새 예산이다.
  Object.assign(f.seen, {pid: 2, expectedPid: 2, startedAt: 'start-2'});
  f.tick(366_000); assert.equal(f.entries.at(-1).dueAt, 426_000);
  assert.deepEqual(f.scheduled, [SOLO, SOLO, SOLO, SOLO]);
});

test('Retry-After를 따르고, 사용 한도·해석 못 한 Retry-After·입력 중인 화면은 예약하지 않으며 예약 중이면 취소한다(경보 0건)', () => {
  const f = fixture(); f.seen.screen = `${failure}\nRetry-After: 300\n›`; f.tick(0);
  assert.equal(f.entries[0].dueAt, 300_000);
  const excluded = [`${failure}\ndaily quota exceeded\n›`, `${failure}\ninsufficient_quota\n›`, `${failure}\nRetry-After: soon\n›`,
    `${failure}\nRetry-After:\n›`, `${failure}\nRetry-After:   \n›`, `${failure}\nRetry-After:\n90\n›`,
    `${failure}\nweekly quota exceeded\n›`, `${failure}\nWeekly usage limit reached\n›`, `${failure}\n주간 사용 한도 초과\n›`,
    `${failure}\n■ You've hit your weekly limit.\n›`, `${failure}\n■ You've hit your usage limit.\n›`, `${failure}\n› 사람이 쓰는 중`,
    `${failure}\nWorking (1s • esc to interrupt)\n›`];
  for (const text of excluded) {
    const fresh = fixture(); fresh.seen.screen = text; fresh.tick(0);
    assert.deepEqual([fresh.actions(), fresh.alerts], [[], []], text);
    const pending = fixture(); pending.tick(0); pending.seen.screen = text; pending.tick(60_000);
    assert.deepEqual([pending.actions(), pending.sent, pending.alerts], [['scheduled', 'cancelled'], [], []], text);
  }
});

test('예약 뒤 직접 입력은 취소, 우편함 보관은 취소가 아니다', () => {
  for (const [extra, sent] of [[{}, 0], [{notificationOnly: true}, 0], [{transport: 'mailbox'}, 1]]) {
    const f = fixture(); f.tick(0);
    f.entries.push({kind: 'send', role: SOLO, by: '사람', t: iso(1000), ...extra});
    f.tick(60_000);
    assert.equal(f.sent.length, sent, JSON.stringify(extra));
    assert.equal(f.entries.some(e => e.action === 'cancelled' && e.reason === 'input-changed'), !sent, JSON.stringify(extra));
  }
});

test('새 입력으로 취소한 429는 같은 화면이 남아 있어도 되살아나지 않고, 새 오류와 send-held만 다시 예약한다(작업자도 같다)', () => {
  const STEP = 30_000;
  for (const solo of [true, false]) for (const reason of ['input-changed', 'pre-send-changed']) {
    const label = `solo=${solo} ${reason}`, f = fixture();
    if (!solo) { f.observations = f.solo; f.solo = new Map(); f.tasks = [{role: SOLO, taskId: 'task'}]; }
    f.tick(0);
    if (reason === 'input-changed') f.entries.push({kind: 'send', role: SOLO, by: '사람', t: iso(1000)});
    else f.fresh = () => false;
    f.tick(60_000);
    f.fresh = () => true;
    const {fingerprint} = terminal429(screen(1), 0);
    assert.deepEqual([f.entries.at(-1).reason, f.entries.at(-1).fingerprint], [reason, fingerprint], label);
    for (let now = 60_000 + STEP; now <= 600_000; now += STEP) f.tick(now);
    assert.deepEqual([f.actions(), f.sent.length], [['scheduled', 'cancelled'], 0], label);
    // 새로 뜬 429는 지문이 달라 정상 예약되고, 취소는 횟수를 쓰지 않았으므로 첫 간격(1분)이다.
    f.seen.screen = screen(2); f.tick(630_000);
    assert.deepEqual([f.entries.at(-1).action, f.entries.at(-1).dueAt], ['scheduled', 690_000], label);
    assert.notEqual(f.entries.at(-1).fingerprint, fingerprint, label);
    f.tick(690_000); assert.equal(f.sent.length, 1, label);
  }
  // 본문을 넣기 전에 멈춘 보류는 새 지시가 아니다: 지문을 남기지 않아 같은 화면을 다시 예약한다.
  const race = fixture(); race.tick(0); race.resume = () => { throw held(); }; race.tick(60_000);
  assert.deepEqual([race.entries.at(-1).reason, 'fingerprint' in race.entries.at(-1)], ['send-held', false]);
  race.resume = (...a) => race.sent.push(a); race.tick(90_000);
  assert.deepEqual([race.entries.at(-1).action, race.entries.at(-1).fingerprint], ['scheduled', race.entries[0].fingerprint]);
  race.tick(210_000); assert.deepEqual(race.sent.map(s => s[1]), [TEXT(2)]);
});

// 한 순회만 보였다 사라지는 화면: 입력창 글자, 작업 중 표시.
const DRAFT = `${failure}\n\n› 새 지시`, BUSY = `${failure}\nWorking (1s • esc to interrupt)\n›`;
test('새 입력과 일시 화면 변경이 겹친 취소도 되살아나지 않고, 입력 없이 화면만 바뀐 취소는 다시 예약한다(작업자도 같다)', () => {
  const {fingerprint} = terminal429(screen(1), 0);
  for (const solo of [true, false]) for (const transient of [DRAFT, BUSY]) for (const input of [true, false]) {
    const label = JSON.stringify({solo, transient, input}), f = fixture();
    if (!solo) { f.observations = f.solo; f.solo = new Map(); f.tasks = [{role: SOLO, taskId: 'task'}]; }
    f.tick(0);
    if (input) f.entries.push({kind: 'send', role: SOLO, by: '사람', t: iso(1000)});
    f.seen.screen = transient; f.tick(30_000);
    assert.deepEqual([f.entries.at(-1).reason, f.entries.at(-1).fingerprint],
      input ? ['input-changed', fingerprint] : ['inactive-or-screen-changed', undefined], label);
    f.seen.screen = screen(1);
    for (let now = 60_000; now <= 600_000; now += 30_000) f.tick(now);
    assert.deepEqual([f.actions(), f.sent.length],
      input ? [['scheduled', 'cancelled'], 0] : [['scheduled', 'cancelled', 'scheduled', 'attempt'], 1], label);
    if (!input) continue;
    f.seen.screen = screen(2); f.tick(630_000); f.tick(690_000);
    assert.equal(f.sent.length, 1, `새 429는 정상 재개한다 ${label}`);
  }
});

test('화면 변경·send-held로 먼저 취소된 뒤 새 입력이 오면 같은 429는 다시 예약하지 않고, 입력이 없거나 새 429면 재개한다', () => {
  const {fingerprint} = terminal429(screen(1), 0), prior = {priorFingerprint: fingerprint, scheduledAt: 0};
  // 입력 보호의 send-held는 solo에만 있다(작업자의 같은 보류는 전달 실패로 닫힌다).
  for (const [solo, reason] of [[true, 'inactive-or-screen-changed'], [false, 'inactive-or-screen-changed'], [true, 'send-held']]) {
    for (const input of ['direct', 'mailbox', null]) {
      const label = JSON.stringify({solo, reason, input}), f = fixture(), sendHeld = reason === 'send-held';
      if (!solo) { f.observations = f.solo; f.solo = new Map(); f.tasks = [{role: SOLO, taskId: 'task'}]; }
      f.tick(0);
      if (sendHeld) f.resume = () => { throw held(); };
      else f.seen.screen = DRAFT;
      const at = sendHeld ? 60_000 : 30_000;
      f.tick(at);
      const {priorFingerprint, scheduledAt, ...last} = f.entries.at(-1);
      assert.deepEqual([last.reason, {priorFingerprint, scheduledAt}, 'fingerprint' in last], [reason, prior, false], label);
      f.resume = (...args) => f.sent.push(args); f.seen.screen = screen(1);
      if (input) {
        f.entries.push({kind: 'send', role: SOLO, by: '사람', t: iso(at + 1000), ...(input === 'mailbox' ? {transport: 'mailbox'} : {})});
      }
      const before = f.actions();
      for (let now = at + 30_000; now <= 600_000; now += 30_000) f.tick(now);
      const added = f.actions().slice(before.length);
      // 보관만 된 우편은 새 지시로 세지 않는다.
      if (input !== 'direct') { assert.deepEqual([added, f.sent.length], [['scheduled', 'attempt'], 1], label); continue; }
      assert.deepEqual([added, f.sent.length], [[], 0], label);
      f.seen.screen = screen(2); f.tick(630_000);
      assert.equal(f.entries.at(-1).action, 'scheduled', label);
      f.tick(f.entries.at(-1).dueAt); assert.equal(f.sent.length, 1, label);
    }
  }
});

// 전송 직전 확인이 던진 오류(원장 잠김 등)는 '상태가 바뀜'이 아니다. 배열 경로: fresh가 오류 값을 돌려준 뒤의 재예약·차단·상한.
test('전송 직전 확인 오류는 지문 없는 취소라 같은 429를 다시 예약하고, 그 뒤 새 입력이 오면 막는다(작업자도 같다)', () => {
  const {fingerprint} = terminal429(screen(1), 0);
  for (const solo of [true, false]) for (const input of ['direct', 'mailbox', null]) {
    const label = JSON.stringify({solo, input}), f = fixture();
    if (!solo) { f.observations = f.solo; f.solo = new Map(); f.tasks = [{role: SOLO, taskId: 'task'}]; }
    f.tick(0); f.fresh = () => 'error'; f.tick(60_000);
    const {action, reason, priorFingerprint, scheduledAt, ...rest} = f.entries.at(-1);
    assert.deepEqual([action, reason, priorFingerprint, scheduledAt, 'fingerprint' in rest],
      ['cancelled', 'pre-send-check-failed', fingerprint, 0, false], label);
    assert.deepEqual([f.sent.length, f.alerts], [0, []], label);
    if (input) f.entries.push({kind: 'send', role: SOLO, by: '사람', t: iso(61_000), ...(input === 'mailbox' ? {transport: 'mailbox'} : {})});
    f.fresh = () => true;
    for (let now = 90_000; now <= 600_000; now += 30_000) f.tick(now);
    if (input !== 'direct') {
      assert.deepEqual([f.actions(), f.sent.length], [['scheduled', 'cancelled', 'scheduled', 'attempt'], 1], label);
      continue;
    }
    assert.deepEqual([f.actions(), f.sent.length], [['scheduled', 'cancelled'], 0], label);
    f.seen.screen = screen(2); f.tick(630_000); f.tick(690_000);
    assert.equal(f.sent.length, 1, `새 429는 정상 재개한다 ${label}`);
  }
});

test('전송 직전 확인 오류가 이어지면 0회, 재개마다 오류가 끼어도 합계 3회를 넘지 않는다(작업자도 같다)', () => {
  for (const solo of [true, false]) {
    const make = () => {
      const f = fixture();
      if (!solo) { f.observations = f.solo; f.solo = new Map(); f.tasks = [{role: SOLO, taskId: 'task'}]; }
      return f;
    };
    const stuck = make(); stuck.fresh = () => 'error';
    for (let now = 0; now <= 3_600_000; now += 60_000) stuck.tick(now);
    assert.deepEqual([stuck.sent.length, stuck.actions().includes('attempt')], [0, false], `solo=${solo}`);
    // 3회 연속이면 재예약을 멈춘다: 줄은 예약·취소 3쌍에서 더 늘지 않고, 작업자만 '한도'로 알린다(자유 세션은 경보 0건).
    assert.deepEqual(stuck.actions(), Array(3).fill(['scheduled', 'cancelled']).flat(), `solo=${solo}`);
    const lines = [...new Set(stuck.alerts.map(a => [a.kind, a.line].join(' ')))];
    assert.deepEqual(lines, solo ? [] : ['한도 재개 직전 확인 3회 실패 — 자동 재개 중단'], `solo=${solo}`);
    assert.deepEqual([...stuck.tick(3_660_000)], [], '멈춘 세션의 한도 경보를 더 가리지 않는다');
    // 뒤늦게 확인이 되거나 새 429가 떠도 다시 예약하지 않는다(상한은 넓히지 않는다).
    stuck.fresh = () => true; stuck.seen.screen = screen(2);
    for (let now = 3_720_000; now <= 4_200_000; now += 60_000) stuck.tick(now);
    assert.deepEqual([stuck.sent.length, stuck.entries.length], [0, 6], `solo=${solo}`);
    // 다른 이유의 취소가 끼면 연속이 아니다: 오류 2번 → 상태 변경 취소 → 오류 2번 뒤에도 재개한다. 배열 길·접힌 상태가 같다.
    const broken = make(), results = ['error', 'error', false, 'error', 'error', true];
    broken.fresh = () => results.shift() ?? true;
    for (let now = 0, n = 1; now <= 1_800_000 && !broken.sent.length; now += 60_000) {
      if (broken.entries.at(-1)?.reason === 'pre-send-changed') n = 2;
      broken.seen.screen = screen(n); broken.tick(now);
    }
    assert.deepEqual(broken.entries.filter(e => e.action === 'cancelled').map(e => e.reason), ['pre-send-check-failed',
      'pre-send-check-failed', 'pre-send-changed', 'pre-send-check-failed', 'pre-send-check-failed'], `solo=${solo}`);
    assert.equal(broken.sent.length, 1, `solo=${solo}`);
    assert.equal(broken.entries.filter(e => e.kind === 'rate-limit-retry').reduce(checkFailures, 0), 0);
    // 2회 연속 뒤 보낸 재개가 있으면 연속은 처음부터 다시 센다: 재개마다 2회씩 실패해도 3회 모두 보낸다.
    const twice = make(); let tries = 0;
    twice.fresh = () => (tries++ % 3 < 2 ? 'error' : true);
    for (let now = 0; now <= 7_200_000; now += 60_000) {
      twice.seen.screen = screen(twice.sent.length + 1); twice.tick(now);
    }
    assert.deepEqual(twice.entries.filter(e => e.action === 'attempt').map(e => e.attempt), [1, 2, 3], `solo=${solo}`);
    // 재개할 때마다 첫 확인은 오류, 다음 확인은 통과한다. 보낸 뒤에는 새 429가 뜬다.
    const flaky = make(); let checks = 0;
    flaky.fresh = () => (checks++ % 2 === 0 ? 'error' : true);
    for (let now = 0; now <= 7_200_000; now += 60_000) { flaky.seen.screen = screen(flaky.sent.length + 1); flaky.tick(now); }
    assert.equal(flaky.sent.length, 3, `solo=${solo}`);
    assert.deepEqual(flaky.entries.filter(e => e.action === 'attempt').map(e => e.attempt), [1, 2, 3], `solo=${solo}`);
  }
});

test('solo 대상에서 빠지면 예약을 취소하고, 작업자 예약과 solo 예약은 서로의 정리 규칙에 걸리지 않는다', () => {
  const f = fixture(); f.tick(0); f.solo = new Map(); f.tick(60_000);
  assert.deepEqual([f.entries.at(-1).action, f.entries.at(-1).reason, f.sent.length], ['cancelled', 'no-active-owner', 0]);
  const both = fixture();
  both.observations = new Map([[`kadan-${WORKER}`, {...both.seen, role: WORKER}]]); both.tasks = [{role: WORKER, taskId: 'task'}];
  both.tick(0); both.tick(60_000);
  assert.deepEqual(both.actions(), ['scheduled', 'scheduled', 'attempt', 'attempt']);
  assert.equal(both.sent[0].length, 3, '작업자 재개 인자는 그대로다');
  assert.match(both.sent[0][1], /현재 실행 task의 최신 승인과 저장 영수증부터/);
  assert.equal(both.entries[0].taskId, 'task'); assert.equal('solo' in both.entries[0], false);
  assert.deepEqual(both.sent[1], [SOLO, TEXT(1), 1, {solo: true}]);
});

test('사람 입력 보호: 미리 보이면 기록·횟수 없이 미루고, 전송 순간 걸리면 다시 예약하며, 붙었을 수 있는 실패는 다시 보내지 않는다', () => {
  const waiting = fixture(); waiting.tick(0); waiting.fresh = () => 'held';
  for (const now of [60_000, 120_000]) assert.deepEqual([...waiting.tick(now)], [SESSION]);
  assert.deepEqual([waiting.actions(), waiting.sent], [['scheduled'], []]);
  waiting.fresh = () => true; waiting.tick(180_000);
  assert.deepEqual(waiting.sent.map(s => s[1]), [TEXT(1)]);

  const race = fixture(); race.tick(0); race.resume = () => { throw held(); };
  assert.deepEqual([...race.tick(60_000)], [SESSION], '보류한 주기에도 다른 재개 신호를 막는다');
  assert.deepEqual([race.entries.at(-1).action, race.entries.at(-1).reason, race.entries.at(-1).code], ['cancelled', 'send-held', 'KADAN_HUMAN_ACTIVE']);
  race.resume = (...a) => race.sent.push(a);
  race.tick(120_000); assert.equal(race.entries.at(-1).dueAt, 240_000);
  race.tick(240_000); assert.deepEqual(race.sent.map(s => s[1]), [TEXT(2)]);

  for (const error of [held('KADAN_HUMAN_ACTIVE', 'unknown'), new Error('모호한 실패')]) {
    const lost = fixture(); lost.tick(0); lost.resume = () => { throw error; };
    assert.deepEqual([...lost.tick(60_000)], [SESSION]);
    lost.seen.screen = screen(2); lost.tick(120_000); lost.tick(600_000);
    assert.deepEqual([lost.actions(), lost.alerts], [['scheduled', 'attempt', 'delivery-failed'], []]);
  }
  // 작업자는 지금과 같다: 같은 보류도 전달 실패로 막고 감독에게 알린다.
  const worker = fixture(); worker.observations = worker.solo; worker.solo = new Map(); worker.tasks = [{role: SOLO, taskId: 'task'}];
  worker.tick(0); worker.resume = () => { throw held(); }; worker.tick(60_000); worker.tick(120_000);
  assert.deepEqual([worker.actions(), worker.alerts.length], [['scheduled', 'attempt', 'delivery-failed'], 1]);
});

test('예약은 만든 세대의 것이다: PID가 한 번 어긋나거나 새로 띄우면 그 주기에 취소하고 옛 예약으로 보내지 않는다(작업자도 같다)', () => {
  for (const solo of [true, false]) {
    const make = () => {
      const f = fixture();
      if (!solo) { f.observations = f.solo; f.solo = new Map(); f.tasks = [{role: SOLO, taskId: 'task'}]; }
      f.tick(0);
      return f;
    };
    // 1분에만 실물 PID가 다르다. 2분에 돌아와도 1분에 취소된 예약으로 보내지 않는다.
    const flap = make(); flap.seen.pid = 2; flap.tick(60_000);
    assert.deepEqual([flap.entries.at(-1).action, flap.entries.at(-1).reason], ['cancelled', 'no-active-owner']);
    flap.seen.pid = 1; flap.tick(120_000);
    assert.deepEqual([flap.sent.length, flap.actions()], [0, ['scheduled', 'cancelled']]);
    // 새 세대: PID가 달라도, 같은 PID를 다시 받아도 옛 예약은 취소되고 새 예약이 처음부터 센다.
    for (const pid of [2, 1]) {
      const next = make(); Object.assign(next.seen, {pid, expectedPid: pid, startedAt: 'start-2'}); next.tick(60_000);
      assert.deepEqual(next.actions(), ['scheduled', 'cancelled', 'scheduled'], `solo=${solo} pid=${pid}`);
      assert.deepEqual([next.sent.length, next.entries.at(-1).dueAt], [0, 120_000]);
      next.tick(120_000); assert.equal(next.sent.length, 1);
    }
    const dead = make(); dead.seen.alive = false; dead.tick(60_000);
    assert.equal(dead.entries.at(-1).reason, 'no-active-owner');
  }
});

// ---- 감시 순회: 실제 원장 판독기(수집 손잡이)와 가짜 바닥 ----
const start = (role, roleProfile, pid, extra = {}) => ({kind: 'start', role, session: `kadan-${role}`, panePid: pid, harness: 'codex', model: 'gpt-6-sol',
  roleProfile, t: iso(0), ...extra});
const CARD = {id: 'task', key: 'qa/task', role: WORKER, board: 'qa', status: 'assigned', activity: 'running', workType: 'execution', at: iso(0)};
// pidOf: 바닥이 답하는 그 역할의 PID. null이면 목록에 없다(죽음).
async function simulate({screens = {}, until = 3, onRead = () => {}, hold = () => null, soloExtra = {}, workerExtra = {}, resume = () => {},
  pidOf = (role, pid) => pid, projectWith = cards => cards} = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-solo-429-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  const cards = [CARD], roles = [[SOLO, 1], [WORKER, 2], [BOSS, 3]];
  const add = entry => appendLedger({t: iso(minute * 60_000), ...entry}, home);
  let minute = 0, reads = 0;
  add(start(SOLO, 'solo', 1, soloExtra)); add(start(WORKER, 'worker', 2, workerExtra)); add(start(BOSS, 'conductor', 3));
  add({kind: 'send', role: WORKER, session: `kadan-${WORKER}`, taskId: 'task', executionKey: 'qa/task', by: BOSS});
  const reader = createWatchMailReader(home, null, {readCards: () => cards, readWorks: () => []});
  const resumes = [], alerts = [], enters = [], continues = [], opens = [], controller = new AbortController();
  let opened = watchLedgerQueryStats.opens;
  await runWatch({signal: controller.signal, intervalMs: 60_000, stallN: 100, routes: new Map(), superRole: BOSS,
    parents: new Map([[WORKER, BOSS], [BOSS, '@user']]), now: () => minute * 60_000,
    floor: {name: 'fake', alive: () => true, notificationHold: (session, guard) => hold({session, guard, minute}),
      list: () => roles.map(([role, pid]) => ({session: `kadan-${role}`, pid: pidOf(role, pid), alive: true})).filter(item => item.pid != null),
      read: session => { const read = screens[session.slice(6)]; return read ? read(minute) : '대기 화면'; }},
    readEntries: () => { onRead({minute, nth: ++reads, add}); return reader.readEntries(); }, projectEntries: (raw, list) => reader.project(raw, projectWith(list)),
    readCards: () => cards, readWorks: () => [], record: add,
    resume429: (...args) => { resumes.push([minute, ...args]); return resume(); }, sendQueueEnter: role => enters.push(role),
    autoContinueResume: {hold: () => null, send: role => continues.push([minute, role])},
    sendAlert: (role, message) => alerts.push([role, message]), print: () => {},
    spawn: () => ({status: 0, stdout: ''}), sleep: async () => {
      opens.push(watchLedgerQueryStats.opens - opened); opened = watchLedgerQueryStats.opens;
      reads = 0; if (++minute >= until) controller.abort(); }});
  assert.ok(watchLedgerHandle(reader.readEntries()), '수집 손잡이 길로 돌았다');
  const entries = readLedger(home);
  return {resumes, alerts, enters, continues, opens, entries, retries: entries.filter(e => e.kind === 'rate-limit-retry'),
    limitAlerts: entries.filter(e => e.kind === 'alert' && e.alertKind === '한도')};
}
const solo429 = {[SOLO]: () => screen(1)};
const actions = result => result.retries.map(e => [e.action, e.reason].filter(Boolean).join(':'));

test('감시 순회: 카드 없는 solo에 1분 뒤 1통, 사용 한도·소진·전달 실패에도 한도 경보가 없다(작업자 재개·경보는 그대로)', async () => {
  // onSchedule의 ocx 새로고침은 실제 명령 대신 없는 경로로 돌린다: 기록만 남고 경보는 없다.
  const before = process.env.KADAN_OCX_BIN; process.env.KADAN_OCX_BIN = '/nonexistent/ocx';
  try {
    const plain = await simulate({screens: {...solo429, [WORKER]: () => screen(1)}});
    assert.deepEqual(plain.resumes.map(r => [r[0], r[1], r.length]), [[1, WORKER, 4], [1, SOLO, 5]]);
    assert.deepEqual(plain.resumes[1].slice(1), [SOLO, TEXT(1), 1, {solo: true}]);
    assert.equal(plain.entries.filter(e => e.kind === 'ocx-refresh').at(0)?.outcome, 'missing');
    assert.equal(plain.limitAlerts.some(a => a.role === SOLO), false);
    const soloOnly = await simulate({screens: solo429});
    assert.deepEqual(soloOnly.entries.filter(e => e.kind === 'ocx-refresh').map(e => e.trigger.role), [SOLO]);
    assert.deepEqual([soloOnly.limitAlerts, soloOnly.alerts.filter(([, m]) => m.includes(SOLO))], [[], []]);
    const limit = () => `${failure}\ndaily quota exceeded\n›`;
    const blocked = await simulate({screens: {[SOLO]: limit, [WORKER]: limit}});
    assert.deepEqual(blocked.resumes, []);
    assert.deepEqual([...new Set(blocked.limitAlerts.map(a => a.role))], [WORKER]);
    // 보낸 뒤마다 새 429가 뜬다: 0분 예약→1분, 2분 예약→4분, 5분 예약→8분, 그 뒤는 소진.
    const spent = await simulate({screens: {[SOLO]: minute => screen(minute < 2 ? 1 : minute < 5 ? 2 : minute < 9 ? 3 : 4)}, until: 15});
    assert.deepEqual(spent.resumes.map(r => [r[0], r[2]]), [[1, TEXT(1)], [4, TEXT(2)], [8, TEXT(3)]]);
    const failed = await simulate({screens: {[SOLO]: minute => screen(minute < 2 ? 1 : 2)}, until: 6, resume: () => { throw new Error('모호'); }});
    assert.deepEqual(actions(failed), ['scheduled', 'attempt', 'delivery-failed:not-retried']);
    for (const result of [spent, failed]) {
      assert.deepEqual([result.limitAlerts, result.alerts.filter(([, m]) => m.includes(SOLO))], [[], []]);
    }
  } finally { if (before === undefined) delete process.env.KADAN_OCX_BIN; else process.env.KADAN_OCX_BIN = before; }
});

const OTHER = {model: 'kimi/k3'}; // openai가 아닌 모델: 아래 시험은 ocx를 부르지 않는다.
test('감시 순회: 예약 뒤 새 직접 입력은 처음 읽은 자료로도, 전송 직전 다시 읽은 자료로도 취소한다(보관 우편은 아님)', async () => {
  for (const nth of [1, 2]) for (const mailbox of [false, true]) {
    let added = false;
    const result = await simulate({screens: solo429, until: 2, soloExtra: OTHER, onRead: read => {
      if (added || read.minute !== 1 || read.nth !== nth) return;
      added = true;
      read.add({kind: 'send', role: SOLO, session: SESSION, by: '사람', mailId: 'm', ...(mailbox ? {transport: 'mailbox'} : {})});
    }});
    assert.ok(added);
    assert.equal(result.resumes.length, mailbox ? 1 : 0, `nth=${nth} mailbox=${mailbox}`);
    if (!mailbox) assert.deepEqual(actions(result), ['scheduled', nth === 1 ? 'cancelled:input-changed' : 'cancelled:pre-send-changed']);
  }
});

test('감시 순회: 직접 입력으로 취소한 뒤 여러 순회가 지나도 같은 화면은 0회, 새 429만 다시 재개한다', async () => {
  for (const nth of [1, 2]) for (const fresh429 of [false, true]) {
    let added = false;
    const result = await simulate({screens: {[SOLO]: minute => screen(fresh429 && minute >= 5 ? 2 : 1)}, until: 8,
      soloExtra: OTHER, onRead: read => {
        if (added || read.minute !== 1 || read.nth !== nth) return;
        added = true;
        read.add({kind: 'send', role: SOLO, session: SESSION, by: '사람', mailId: 'm'});
      }});
    const cancelled = nth === 1 ? 'cancelled:input-changed' : 'cancelled:pre-send-changed';
    assert.ok(added);
    assert.deepEqual([result.resumes.map(r => [r[0], r[2]]), actions(result)], fresh429
      ? [[[6, TEXT(1)]], ['scheduled', cancelled, 'scheduled', 'attempt']]
      : [[], ['scheduled', cancelled]], `nth=${nth} fresh429=${fresh429}`);
  }
});

// 접힌 원장(수집 손잡이) 경로. nth 2는 그 순회의 두 번째 원장 읽기, 곧 전송 직전 재확인이다.
const locked = () => { throw Object.assign(new Error('database is locked'), {code: 'ERR_SQLITE_ERROR'}); };
test('감시 순회: 전송 직전 원장 읽기가 한 번 실패해도 같은 429를 다시 예약해 재개하고, 그 뒤 새 입력이 오면 막는다(작업자도 같다)', async () => {
  for (const role of [SOLO, WORKER]) for (const input of [false, true]) {
    const label = `${role} input=${input}`;
    let failed = 0, added = !input;
    const result = await simulate({screens: {[role]: () => screen(1)}, until: 8, soloExtra: OTHER, workerExtra: OTHER, onRead: read => {
      if (read.minute === 1 && read.nth === 2) { failed++; locked(); }
      if (added || read.minute !== 2) return;
      added = true;
      read.add({kind: 'send', role, session: `kadan-${role}`, by: '사람', mailId: 'm'});
    }});
    assert.deepEqual([failed, added], [1, true], label);
    assert.deepEqual([result.resumes.map(r => [r[0], r[1]]), actions(result)], input
      ? [[], ['scheduled', 'cancelled:pre-send-check-failed']]
      : [[[3, role]], ['scheduled', 'cancelled:pre-send-check-failed', 'scheduled', 'attempt']], label);
  }
});

test('감시 순회: 전송 직전 읽기 실패가 이어지면 0회, 재개마다 한 번씩 실패해도 합계 3회다(작업자도 같다)', async () => {
  for (const role of [SOLO, WORKER]) {
    const stuck = await simulate({screens: {[role]: () => screen(1)}, until: 30, soloExtra: OTHER, workerExtra: OTHER,
      onRead: read => { if (read.nth === 2) locked(); }});
    assert.deepEqual([stuck.resumes, stuck.retries.some(e => e.action === 'attempt')], [[], false], role);
    assert.deepEqual(actions(stuck), Array(3).fill(['scheduled', 'cancelled:pre-send-check-failed']).flat(), role);
    // 작업자는 감독에게 '한도' 한 통, 자유 세션은 경보가 없다.
    const told = stuck.alerts.filter(([, m]) => m.includes('자동 재개 중단')).map(([to]) => to);
    assert.deepEqual([stuck.limitAlerts.map(a => [a.role, Boolean(a.resolved)]), told],
      role === WORKER ? [[[WORKER, false]], [BOSS]] : [[], []], role);
    // 보낸 다음 순회부터 새 429를 보이고, 재개마다 첫 재확인(1·6·13분, 간격 1·2·3분)만 실패시킨다. 3회 뒤의 새 429는 예약도 없다.
    let sent = 0;
    const flaky = await simulate({screens: {[role]: () => screen(sent + 1)}, until: 40, soloExtra: OTHER, workerExtra: OTHER,
      resume: () => { sent++; }, onRead: read => { if (read.nth === 2 && [1, 6, 13].includes(read.minute)) locked(); }});
    assert.deepEqual(flaky.resumes.map(r => r[0]), [3, 9, 17], role);
    assert.deepEqual(flaky.retries.filter(e => e.action === 'attempt').map(e => e.attempt), [1, 2, 3], role);
    assert.deepEqual(flaky.retries.filter(e => e.reason === 'pre-send-check-failed').map(e => e.at / 60_000), [1, 6, 13], role);
    assert.equal(flaky.retries.at(-1).action, 'attempt', role);
  }
});

// 전송 직전 재확인(그 순회의 두 번째 원장 읽기 바로 뒤)의 화면 읽기만 한 번 실패시킨다. tmux는 실패를 빈 글자로 돌려준다.
const UNREADABLE = ['throw', null, '', '  \n'];
function brokenRecheck(role, minutes, value, normal = () => screen(1)) {
  const state = {armed: false, broken: 0};
  return {state, onRead: read => { if (read.nth === 2 && minutes.includes(read.minute)) state.armed = true; },
    screens: {[role]: minute => {
      if (!state.armed) return normal(minute);
      state.armed = false; state.broken++;
      if (value === 'throw') throw new Error('capture failed');
      return value;
    }}};
}
test('감시 순회: 전송 직전 화면 읽기가 한 번 실패해도(던짐·null·빈 화면) 다시 예약해 재개하고, 그 뒤 새 입력이 오면 막는다(작업자도 같다)', async () => {
  for (const role of [SOLO, WORKER]) for (const value of UNREADABLE) for (const input of [false, true]) {
    const label = JSON.stringify({role, value, input}), broken = brokenRecheck(role, [1], value);
    let added = !input;
    const result = await simulate({screens: broken.screens, until: 8, soloExtra: OTHER, workerExtra: OTHER, onRead: read => {
      broken.onRead(read);
      if (added || read.minute !== 2) return;
      added = true;
      read.add({kind: 'send', role, session: `kadan-${role}`, by: '사람', mailId: 'm'});
    }});
    assert.deepEqual([broken.state.broken, added], [1, true], label);
    assert.deepEqual([result.resumes.map(r => [r[0], r[1]]), actions(result)], input
      ? [[], ['scheduled', 'cancelled:pre-send-check-failed']]
      : [[[3, role]], ['scheduled', 'cancelled:pre-send-check-failed', 'scheduled', 'attempt']], label);
  }
});

test('감시 순회: 재개마다 전송 직전 화면 읽기가 한 번씩 실패해도 합계 3회를 넘지 않는다(작업자도 같다)', async () => {
  for (const role of [SOLO, WORKER]) for (const value of ['throw', '']) {
    let sent = 0;
    const label = JSON.stringify({role, value}), broken = brokenRecheck(role, [1, 6, 13], value, () => screen(sent + 1));
    const result = await simulate({screens: broken.screens, until: 40, soloExtra: OTHER, workerExtra: OTHER,
      resume: () => { sent++; }, onRead: broken.onRead});
    assert.deepEqual([broken.state.broken, result.resumes.map(r => r[0])], [3, [3, 9, 17]], label);
    assert.deepEqual(result.retries.filter(e => e.action === 'attempt').map(e => e.attempt), [1, 2, 3], label);
    assert.equal(result.retries.at(-1).action, 'attempt', label);
  }
});

test('감시 순회: 전송 직전 세션이 죽었거나 PID·시작 시각이 바뀌었으면 화면을 못 읽어도 상태 변경이라 다시 예약하지 않는다(작업자도 같다)', async () => {
  for (const [role, pid, profile] of [[SOLO, 1, 'solo'], [WORKER, 2, 'worker']]) for (const change of ['dead', 'pid', 'generation']) {
    const label = `${role} ${change}`, broken = brokenRecheck(role, [1], '');
    const result = await simulate({screens: broken.screens, until: 6, soloExtra: OTHER, workerExtra: OTHER,
      // 재확인 때(화면 읽기 직전의 목록 조회)만 다른 값을 답하고 돌아온다.
      pidOf: (name, own) => {
        if (name !== role || !broken.state.armed || change === 'generation') return own;
        if (change === 'pid') return 99;
        broken.state.armed = false; broken.state.broken++;
        return null;
      },
      onRead: read => {
        if (change === 'generation' && read.minute === 1 && read.nth === 2) {
          read.add({kind: 'stop', role, session: `kadan-${role}`});
          read.add(start(role, profile, pid, {...OTHER, t: iso(60_000), ...(role === WORKER ? {restartOf: iso(0)} : {})}));
        }
        broken.onRead(read);
      }});
    assert.equal(broken.state.broken, 1, label);
    const cancelled = result.retries.find(e => e.action === 'cancelled');
    assert.deepEqual([cancelled.reason, typeof cancelled.fingerprint], ['pre-send-changed', 'string'], label);
    // 새 세대는 새 열쇠로 처음부터 세므로 옛 세대의 열쇠로 다시 예약·전송이 없는지만 본다.
    assert.deepEqual(result.retries.filter(e => e.key === cancelled.key).map(e => e.action), ['scheduled', 'cancelled'], label);
    if (change !== 'generation') assert.deepEqual(result.resumes, [], label);
  }
});

test('감시 순회: 새 입력 없이 입력창 글자·작업 중 표시만 잠깐 보였다 사라지면 같은 화면을 다시 예약해 재개한다', async () => {
  for (const transient of [DRAFT, BUSY]) {
    const result = await simulate({screens: {[SOLO]: minute => (minute === 1 ? transient : screen(1))}, until: 6, soloExtra: OTHER});
    assert.deepEqual([result.resumes.map(r => r[0]), actions(result)],
      [[3], ['scheduled', 'cancelled:inactive-or-screen-changed', 'scheduled', 'attempt']], transient);
  }
});

test('감시 순회: send-held로 취소된 뒤 새 직접 입력이 오면 같은 429는 0회, 입력이 없거나 새 429면 재개한다', async () => {
  for (const [input, fresh429, resumedAt] of [[true, false, []], [false, false, [4]], [true, true, [7]]]) {
    let failed = false, added = !input;
    const result = await simulate({screens: {[SOLO]: minute => screen(fresh429 && minute >= 5 ? 2 : 1)}, until: 9, soloExtra: OTHER,
      resume: () => { if (!failed) { failed = true; throw held(); } },
      onRead: read => {
        if (added || read.minute !== 2) return;
        added = true;
        read.add({kind: 'send', role: SOLO, session: SESSION, by: '사람', mailId: 'm'});
      }});
    const label = JSON.stringify({input, fresh429});
    assert.ok(failed && added, label);
    assert.deepEqual([result.resumes.slice(1).map(r => r[0]), actions(result)],
      [resumedAt, ['scheduled', 'attempt', 'cancelled:send-held', ...(resumedAt.length ? ['scheduled', 'attempt'] : [])]], label);
  }
});

// 실제 우편(일괄 solo mail, single이면 단건)·보관 우편 알림·429 재개를 한 감시 순회에서 함께 돌린다. 30초 간격, mailAt번째 순회 직전에 보낸다.
async function mailTimeline(t, {direct = false, single = false, blockReminder = false, mailAt = 1, screenAt = () => screen(1)}) {
  const STEP = 30_000, base = Date.parse('2026-12-23T00:00:00.000Z');
  const before = process.env.KADAN_HOME, home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-solo-429-mail-'));
  t.mock.timers.enable({apis: ['Date'], now: base});
  process.env.KADAN_HOME = home;
  try {
    createDatabase(home); writeStorageMarker(home, 'sqlite');
    appendLedger(start(SOLO, 'solo', '1', {...OTHER, cmd: 'codex', t: iso(base)}), home);
    const sent = [], controller = new AbortController();
    let tick = 0;
    const floor = {name: 'fake', alive: () => true, pid: () => '1', list: () => [{session: SESSION, pid: '1', alive: true}],
      read: () => screenAt(tick), notificationHold: () => null,
      send: (session, text, options) => {
        options?.beforeEnter?.();
        sent.push([tick * 30, text.includes('일시적 429') ? '재개' : '우편']);
        return {keyDelivery: 'sent', inputAcceptance: 'unknown'};
      }};
    const reader = createWatchMailReader(home, null, {readCards: () => [], readWorks: () => []});
    const made = createWatchSenders(reader.readEntries, {selectedFloor: floor});
    const env = {KADAN_HOME: home};
    const sendMail = () => {
      if (single) return guardedSend({role: SOLO, session: SESSION, floor, recordedPid: '1', message: '새 지시', busyMail: true, env});
      const {results} = cmdSoloMail(['새 지시'], {all: true}, {home, floor, env, conflict: () => false,
        out: () => {}, ...(direct ? {} : {send: () => { throw held(); }})});
      assert.equal(results[0].outcome, direct ? 'delivered' : 'stored');
    };
    await runWatch({signal: controller.signal, intervalMs: STEP, stallN: 100, routes: new Map(), superRole: BOSS,
      parents: new Map(), now: () => base + tick * STEP, floor, readEntries: reader.readEntries, projectEntries: reader.project,
      readMailLetters: reader.letters, readCards: () => [], readWorks: () => [], resume429: made.resume429,
      sendMailReminder: made.sendMailReminder, mailHold: blockReminder ? () => ({code: 'KADAN_HUMAN_ACTIVE'}) : made.mailHold,
      record: e => appendLedger(e, home), sendAlert: () => {}, print: () => {}, spawn: () => ({status: 0, stdout: ''}),
      sleep: async () => {
        tick++; t.mock.timers.tick(STEP);
        if (tick === mailAt) sendMail();
        if (tick === 12) controller.abort();
      }});
    return {sent, retries: readLedger(home).filter(e => e.kind === 'rate-limit-retry')};
  } finally {
    process.env.KADAN_HOME = before;
    t.mock.timers.reset();
  }
}

test('우편과 함께: 바로 전달·보관 알림 뒤에는 5분 넘게 같은 429를 재개하지 않고, 알림이 보류된 보관은 취소하지 않는다', async t => {
  const cancelled = ['scheduled', 'cancelled:input-changed'], again = [...cancelled, 'scheduled', 'attempt'];
  const footer = tick => screen(1) + (tick < 2 ? '' : '  82% left');
  // 새 입력이 감시에 처음 잡히는 순회(바로 전달은 30초, 보관 알림은 60초)에만 다른 화면이 보였다가 돌아온다.
  const flash = (at, transient) => tick => (tick === at ? transient : screen(1));
  // 화면 변경 취소(30초)가 먼저이고 새 입력이 그 뒤인 순서. 보관 알림은 취소한 바로 그 순회의 끝에 나간다.
  const screenFirst = ['scheduled', 'cancelled:inactive-or-screen-changed'];
  for (const [label, options, resumedAt, expected] of [
    ['바로 전달', {direct: true}, [], cancelled],
    ['보관 뒤 알림', {}, [], cancelled],
    ['알림 뒤 화면 하단만 바뀜', {screenAt: footer}, [], cancelled],
    ['알림 뒤 새 429', {screenAt: tick => screen(tick < 5 ? 1 : 2)}, [210], again],
    ['보관만 되고 알림 보류', {blockReminder: true}, [60], ['scheduled', 'attempt']],
    ['단건 우편', {single: true}, [], cancelled],
    ...[DRAFT, BUSY].flatMap(transient => [
      ['바로 전달과 겹침', {direct: true, screenAt: flash(1, transient)}, [], cancelled],
      ['단건 우편과 겹침', {single: true, screenAt: flash(1, transient)}, [], cancelled],
      ['보관 알림과 겹침', {screenAt: flash(2, transient)}, [], cancelled],
      ['겹친 뒤 새 429', {direct: true, screenAt: tick => (tick < 5 ? flash(1, transient)(tick) : screen(2))}, [210], again],
      ['화면 변경 취소 뒤 바로 전달', {direct: true, mailAt: 2, screenAt: flash(1, transient)}, [], screenFirst],
      ['화면 변경 취소 뒤 단건 우편', {single: true, mailAt: 2, screenAt: flash(1, transient)}, [], screenFirst],
      ['화면 변경 취소 순회에 보관 알림', {screenAt: flash(1, transient)}, [], screenFirst],
      ['화면 변경 취소 뒤 보관만', {blockReminder: true, screenAt: flash(1, transient)}, [120], [...screenFirst, 'scheduled', 'attempt']],
    ]),
  ]) {
    const result = await mailTimeline(t, options);
    assert.deepEqual([result.sent.filter(([, kind]) => kind === '재개').map(([at]) => at), actions(result)],
      [resumedAt, expected], label);
    assert.equal(result.sent.some(([, kind]) => kind === '우편'), !options.blockReminder, label);
  }
});

test('감시 순회: 예약 뒤 solo가 다른 프로필이 되면 취소한다(주기 처음·전송 직전 모두)', async () => {
  for (const nth of [1, 2]) {
    let added = false;
    const result = await simulate({screens: solo429, until: 2, soloExtra: OTHER, onRead: read => {
      if (added || read.minute !== 1 || read.nth !== nth) return;
      added = true;
      read.add(start(SOLO, 'conductor', 1, {...OTHER, reused: true, t: iso(60_000)}));
    }});
    assert.ok(added);
    assert.deepEqual([result.resumes, actions(result)],
      [[], ['scheduled', nth === 1 ? 'cancelled:no-active-owner' : 'cancelled:pre-send-changed']], `nth=${nth}`);
  }
});

test('감시 순회: 전송 직전 stop 뒤 같은 PID로 새로 뜬 세션에는 이전 세대의 재개를 보내지 않는다(solo·작업자)', async () => {
  for (const [role, pid, profile] of [[SOLO, 1, 'solo'], [WORKER, 2, 'worker']]) {
    let added = false;
    const result = await simulate({screens: {[role]: () => screen(1)}, until: 2, soloExtra: OTHER, workerExtra: OTHER, onRead: read => {
      if (added || read.minute !== 1 || read.nth !== 2) return;
      added = true;
      read.add({kind: 'stop', role, session: `kadan-${role}`});
      // PID·화면·프로필은 그대로다. 작업자는 재시작(restartOf)이라 맡은 카드까지 이어진다. 다른 것은 시작 시각뿐이다.
      read.add(start(role, profile, pid, {...OTHER, t: iso(60_000), ...(role === WORKER ? {restartOf: iso(0)} : {})}));
    }});
    assert.ok(added);
    assert.deepEqual([result.resumes, actions(result)], [[], ['scheduled', 'cancelled:pre-send-changed']], role);
  }
});

test('감시 순회: 보류가 아닌 확인 실패는 끝없이 미루지 않고 보내 본 결과로 닫는다', async () => {
  for (const code of ['KADAN_AI_PROCESS_UNVERIFIED', 'KADAN_HERDR_CONNECTION', 'KADAN_NOTIFY_CHECK_FAILED']) {
    const result = await simulate({screens: solo429, until: 4, soloExtra: OTHER, hold: () => ({code, message: 'fixture'}),
      resume: () => { throw held(code); }});
    assert.deepEqual(actions(result), ['scheduled', 'attempt', 'delivery-failed:not-retried'], code);
    assert.deepEqual(result.limitAlerts, []);
  }
});

test('감시 순회: 사람이 그 창을 쓰는 동안 미루고(30초 기준) 손을 떼면 보낸다. 작업자 재개는 이 사전 확인을 거치지 않는다', async () => {
  const guards = [];
  const result = await simulate({screens: {...solo429, [WORKER]: () => screen(1)}, until: 5, soloExtra: OTHER, hold: ({session, guard, minute}) => {
    guards.push([session, guard.humanIdleMs]);
    return minute < 3 ? {code: 'KADAN_HUMAN_ACTIVE', message: 'fixture'} : null;
  }});
  assert.deepEqual(result.resumes.map(r => [r[0], r[1]]), [[1, WORKER], [3, SOLO]]);
  assert.deepEqual(guards, Array(3).fill([SESSION, 30_000]));
  assert.deepEqual(result.retries.filter(e => e.solo).map(e => e.action), ['scheduled', 'attempt']);
});

test('감시 순회: 선택 창이 함께 보이는 화면·큐 배너 화면의 solo에는 429 재개도 큐 Enter도 넣지 않는다', async () => {
  // 일반 선택 창은 solo의 '선택창' 경보에서만 빠진다. 재개 대상에서는 계정 창과 똑같이 뺀다(시도 횟수를 쓰지 않는다).
  const generic = `${'─'.repeat(32)}\n  Select model\n\n  ❯ 1. Default\n    2. Fable\n\n  Enter to confirm · Esc to cancel`;
  for (const box of [S.accountDialog(), generic]) {
    const dialog = `${failure}\n›\n${box}`;
    assert.ok(terminal429(dialog, 0) && choiceDialog(dialog), '두 판정이 모두 걸리는 화면이어야 한다');
    const shown = await simulate({screens: {[SOLO]: minute => minute < 1 ? screen(1) : dialog}, soloExtra: OTHER});
    assert.deepEqual([shown.resumes, actions(shown)], [[], ['scheduled', 'cancelled:no-active-owner']], box);
  }
  const queued = `• 출력\n${QUEUE_BANNER}\n›`;
  assert.equal(queuedInputBanner(queued)?.unsafe, null);
  const result = await simulate({screens: {[SOLO]: () => queued, [WORKER]: () => queued}, until: 3, soloExtra: OTHER});
  assert.ok(result.enters.includes(WORKER), '작업자 큐 재개는 그대로다');
  assert.equal(result.enters.includes(SOLO), false);
});

test('감시 순회: 429 재개가 걸린 solo에는 같은 주기에 자동 계속 재개를 보내지 않는다', async () => {
  const both = `${failure}\n›\n${A.screen(A.STOP_AUTO, '', A.composer())}`;
  assert.ok(terminal429(both, 0) && autoContinueStop(both), '두 판정이 모두 걸리는 화면이어야 한다');
  const result = await simulate({screens: {[SOLO]: () => both}, until: 2, soloExtra: {...OTHER, harness: 'claude'}});
  assert.deepEqual([result.resumes.map(r => r[0]), result.continues], [[1], []]);
});

// ---- 실제 전송 길: createWatchSenders → guardedSend → tmux 바닥의 입력 검사(가짜 tmux 명령) ----
function senders({human = null, screenText = screen(1), pastedScreen = screenText, onPaste = () => {}} = {}) {
  const calls = [], kinds = [];
  const run = args => {
    calls.push(args[0]);
    if (args[0] === 'paste-buffer') onPaste();
    if (args[0] === 'display-message') return args.at(-1) === '#{pane_in_mode}' ? '0' : '1|0';
    if (args[0] === 'show-options') return human === null ? '' : String(human);
    return '';
  };
  const floor = {name: 'tmux', alive: () => true, pid: () => '1', list: () => [],
    read: () => (calls.includes('paste-buffer') ? pastedScreen : screenText),
    notificationHold: (session, guard) => notificationHold(session, guard, {run}),
    send: (session, text, options) => { floor.sent = {text, options}; return sendTmux(session, text, {...options, run, spawn: () => ({status: 0, stdout: ''})}); }};
  const home = process.env.KADAN_HOME;
  const reader = createWatchMailReader(home, null, {readCards: () => [], readWorks: () => []});
  const made = createWatchSenders(reader.readEntries, {selectedFloor: floor, send: args => {
    const readEntries = () => { const rows = args.readEntries(); kinds.push(...new Set(rows.map(e => e.kind))); return rows; };
    return guardedSend({...args, readEntries});
  }});
  return {resume429: made.resume429, floor, calls, kinds, last: () => readLedger(home).at(-1)};
}
test('실제 전송: solo 재개는 수명 3종만 읽고 지침·읽음 안내 없이 가며, @kadan_human_input이 최근이면 본문을 넣기 전에 멈춘다', () => {
  const home = process.env.KADAN_HOME;
  appendLedger(start(SOLO, 'solo', '1'), home);
  appendLedger({kind: 'send', role: SOLO, session: SESSION, by: '사람', message: '이전 지시'}, home);
  const ok = senders();
  ok.resume429(SOLO, TEXT(1), '1', {solo: true});
  assert.deepEqual([...new Set(ok.kinds)], ['start'], '전송 기록(send)은 읽지 않는다');
  assert.ok(ok.floor.sent.text.endsWith(TEXT(1)), ok.floor.sent.text);
  assert.deepEqual(ok.floor.sent.options.notificationGuard, {humanIdleMs: 30_000});
  assert.deepEqual([ok.last().kind, ok.last().notificationOnly, ok.last().by], ['send', true, 'watch']);
  const typing = senders({human: Math.floor(Date.now() / 1000)});
  assert.equal(typing.floor.notificationHold(SESSION, {humanIdleMs: 30_000}).code, 'KADAN_HUMAN_ACTIVE');
  assert.throws(() => typing.resume429(SOLO, TEXT(1), '1', {solo: true}), e => e.code === 'KADAN_HUMAN_ACTIVE' && e.delivery === 'not-sent');
  assert.ok(!typing.calls.includes('paste-buffer') && !typing.calls.includes('send-keys'));
  const dialog = senders({screenText: S.ACCOUNT_A});
  assert.throws(() => dialog.resume429(SOLO, TEXT(1), '1', {solo: true}), {code: 'KADAN_CHOICE_DIALOG'});
  assert.equal(dialog.calls.length, 0);
  // solo 표시가 없는 재개(작업자·검수자)는 지금처럼 지침용 종류까지 읽고 읽음 안내를 붙인다.
  const worker = senders(); worker.resume429(SOLO, TEXT(1), '1');
  assert.ok(worker.kinds.includes('send'));
  assert.match(worker.floor.sent.text, /inbox ack/);
});

test('실제 전송: 문구를 붙인 뒤 뜬 선택 창·바뀐 세대에는 Enter를 누르지 않고 다시 보내지 않을 실패로 닫는다', () => {
  const home = process.env.KADAN_HOME;
  appendLedger(start(SOLO, 'solo', '1'), home);
  const generic = `${'─'.repeat(32)}\n  Select model\n\n  ❯ 1. Default\n    2. Fable\n\n  Enter to confirm · Esc to cancel`;
  for (const [code, options] of [
    ['KADAN_CHOICE_DIALOG', {pastedScreen: `${screen(1)}\n${generic}`}],
    ['KADAN_CHOICE_DIALOG', {pastedScreen: `${screen(1)}\n${S.accountDialog()}`}],
    ['KADAN_CHOICE_SCREEN_UNREADABLE', {pastedScreen: ''}],
    ['generation-changed-before-enter', {onPaste: () => {
      appendLedger({kind: 'stop', role: SOLO, session: SESSION}, home);
      appendLedger(start(SOLO, 'solo', '1', {t: iso(1000)}), home);
    }}],
  ]) {
    const late = senders(options);
    assert.throws(() => late.resume429(SOLO, TEXT(1), '1', {solo: true}), e => e.code === code && e.delivery === 'unknown', code);
    assert.deepEqual([late.calls.includes('paste-buffer'), late.calls.includes('send-keys')], [true, false], code);
  }
  const plain = senders(); plain.resume429(SOLO, TEXT(1), '1', {solo: true});
  assert.ok(plain.calls.includes('send-keys'));
  // 작업자·검수자 재개에는 이 확인을 얹지 않는다(지금 동작 그대로).
  const worker = senders(); worker.resume429(SOLO, TEXT(1), '1');
  assert.equal(worker.floor.sent.options.beforeEnter, undefined);
});

// TODO:KDN-TODO-878. 전송 직전 재확인이 이번 수집에 붙은 역할 상태를 쓰면 원장을 한 번 덜 훑는다.
// 재개가 나간 순회(1분)와 예약만 있는 순회(0분 뒤 같은 화면)의 차이가 재확인이 쓴 조회 횟수다.
test('감시 순회: 전송 직전 재확인의 호출 시점 조회는 발령 기록 비교 2회뿐이다(작업자도 같다)', async t => {
  for (const role of [SOLO, WORKER]) {
    const run = screens => simulate({screens, until: 2, soloExtra: OTHER, workerExtra: OTHER});
    const [resumed, quiet] = [await run({[role]: () => screen(1)}), await run({})];
    assert.deepEqual([resumed.resumes.map(r => [r[0], r[1]]), quiet.resumes], [[[1, role]], []], role);
    const extra = resumed.opens[1] - quiet.opens[1];
    t.diagnostic(`${role}: 재개 순회 ${resumed.opens[1]}회, 조용한 순회 ${quiet.opens[1]}회, 재확인 몫 ${extra}회`);
    assert.equal(extra, 2, role);
  }
});

test('감시 순회: 카드 목록 배열이 수집 때와 다르면 저장한 역할 상태를 쓰지 않고 원장으로 확인하며 판정은 같다(작업자도 같다)', async () => {
  for (const role of [SOLO, WORKER]) {
    // 내용이 같은 다른 배열로 해석한다: 저장한 상태의 열쇠(같은 배열)가 맞지 않는다.
    const result = await simulate({screens: {[role]: () => screen(1)}, until: 3, soloExtra: OTHER, workerExtra: OTHER,
      projectWith: cards => [...cards]});
    assert.deepEqual(result.resumes.map(r => [r[0], r[1]]), [[1, role]], role);
  }
});

// 재확인이 읽는 칸만 비교한다. doneMarker·발령 목록은 카드 목록 유무로 뜻이 달라 재확인이 쓰지 않는다.
test('재확인이 읽는 관찰값은 원장을 훑을 때(cards=null)와 저장한 상태를 쓸 때가 같다: 시작·재사용·재시작·멈춤·새 세대·카드 변경', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-solo-429-same-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  let cards = [CARD], pids = new Map([[SOLO, 1], [WORKER, 2]]);
  const reader = createWatchMailReader(home, null, {readCards: () => cards, readWorks: () => []});
  const floor = {list: () => [...pids].map(([role, pid]) => ({session: `kadan-${role}`, pid, alive: true})),
    read: session => (session === SESSION ? screen(1) : '대기 화면')};
  const fields = ['alive', 'pid', 'expectedPid', 'startedAt', 'screen', 'screenError'];
  const at = minute => ({t: iso(minute * 60_000)});
  const steps = {
    '시작': [start(SOLO, 'solo', 1), start(WORKER, 'worker', 2),
      {kind: 'send', role: WORKER, session: `kadan-${WORKER}`, taskId: 'task', executionKey: 'qa/task', by: BOSS, ...at(0)}],
    '살아 있는 세션을 다시 연 기록(같은 세대)': [WORKER, SOLO].map(role => ({kind: 'start', role, session: `kadan-${role}`, panePid: pids.get(role), ...at(1)})),
    '멈춤': [SOLO, WORKER].map(role => ({kind: 'stop', role, session: `kadan-${role}`, ...at(2)})),
    '같은 PID의 새 세대': [start(SOLO, 'solo', 1, {cmd: 'codex', ...at(3)}), start(WORKER, 'worker', 2, {cmd: 'codex', ...at(3)})],
    '재시작(다른 PID)': [start(SOLO, 'solo', 11, {cmd: 'codex', restartOf: iso(180_000), ...at(4)}),
      start(WORKER, 'worker', 12, {cmd: 'codex', restartOf: iso(180_000), ...at(4)})],
  };
  const seen = new Map();
  const same = label => {
    const raw = reader.readEntries(), entries = reader.project(raw, cards);
    for (const role of [SOLO, WORKER]) {
      const session = `kadan-${role}`, only = new Set([session]);
      const pick = (list, given) => {
        const found = collectRoles(floor, list, only, given, {hookHome: home}).observations.get(session);
        return found && Object.fromEntries(fields.map(name => [name, found[name]]));
      };
      const before = watchLedgerQueryStats.opens, cached = pick(entries, cards);
      assert.equal(watchLedgerQueryStats.opens - before, 0, `${label} ${role}: 저장한 상태를 썼다`);
      const scanned = pick(entries, null);
      assert.equal(watchLedgerQueryStats.opens - before, 1, `${label} ${role}: 대조는 원장을 훑었다`);
      assert.ok(scanned, `${label} ${role}`);
      assert.deepEqual(cached, scanned, `${label} ${role}`);
      assert.deepEqual(pick(watchEntries(entries, null), cards), scanned, `${label} ${role}: 배열 길`);
      seen.set(role, [...(seen.get(role) ?? []), `${cached.expectedPid}@${cached.startedAt}`]);
    }
  };
  for (const [label, rows] of Object.entries(steps)) {
    for (const row of rows) appendLedger(row, home);
    if (label.startsWith('재시작')) pids = new Map([[SOLO, 11], [WORKER, 12]]);
    same(label);
  }
  cards = [CARD, {...CARD, id: 'other', key: 'qa/other', status: 'hold'}]; same('카드 추가');
  cards = [{...CARD, status: 'done'}]; same('카드 상태 변경');
  // 값이 실제로 갈렸는지: 첫 세대, 멈춘 뒤(마지막 시작 기록), 같은 PID의 새 세대, 재시작. 같은 값만 되풀이해 통과한 시험이 아니다.
  assert.equal(new Set(seen.get(SOLO)).size, 4, JSON.stringify(seen.get(SOLO)));
});

test('운영 조립의 카드 읽기는 바뀐 것이 없으면 같은 배열을 돌려준다(저장한 역할 상태의 열쇠)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-solo-429-cards-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  appendLedger(start(SOLO, 'solo', 1), home);
  const {cards} = createWatchStoreReaders(home, null), first = cards.read();
  appendLedger({kind: 'send', role: SOLO, session: SESSION, by: '사람', t: iso(1)}, home);
  assert.equal(cards.read(), first);
});
