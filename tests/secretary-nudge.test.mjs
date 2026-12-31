// 비서 1차 응급처치(kadan/work-secretary-first-aid, 2026-12-07 kyle 승인): 사건당 1회 재개와 허용·금지 문서 일치.
// 2라운드: 두 검수자의 재현(감시기와의 경합, 60분 경계, Escape만 누른 시도, 로그인 만료, 미리보기 불일치)을 막는다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { NUDGE_MESSAGE, runNudge } from '../src/claude-nudge.mjs';
import { guardedSend } from '../src/cli-guarded-send.mjs';
import { appendLedger, readLedger, readRecoveryLedger } from '../src/ledger.mjs';
import { createReadAhead } from '../src/read-ahead.mjs';
import { generationStartedAt, isSecretaryCaller, secretaryGuard } from '../src/secretary-nudge.mjs';
import { AutoContinueResume, autoContinueStop, screenFingerprint } from '../src/watch-auto-continue-resume.mjs';
import { collectRoles } from '../src/watch-roles.mjs';
import { sendWatchMessage } from '../src/commands/watch.mjs';
import { sendTmux } from '../src/floor-tmux.mjs';
import { claudeLimitFooter } from '../src/claude-limit-line.mjs';
import { genericDialog } from './fixtures/choice-dialog-screens.mjs';
import { WATCH_ALERT_FOOTER } from '../src/watch-notice-format.mjs';
import { SECRETARY_AID_BOUNDARY, SECRETARY_COPY_NOTE } from '../src/secretary-copy.mjs';

const SESSION = 'kadan-aid-test';
const STOPPED = '⏺ Automatic continue stopped · your login changed or ended · send a prompt to continue\n\n' +
  '────────────\n❯ \n────────────';
const LIMIT = "You've hit your weekly limit · resets Oct 28 at 11pm (Asia/Seoul)\n\n❯ ";
const LIMIT_MENU = "You've hit your weekly limit · resets Oct 28 at 11pm (Asia/Seoul)\n\nWhat do you want to do?\n" +
  '❯ 1. Stop and wait for limit to reset\n' +
  '  2. Wait here, then continue automatically at Oct 28, 11pm\n\nEsc to cancel';
const API_ERROR = '⏺ API Error: Connection error.\n\n✻ Cooked for 12s\n\n────────────\n❯ \n────────────';
const NEW_STOP = `  앞 작업을 이어서 했습니다.\n\n✻ Cooked for 12s\n\n${STOPPED}`;
const EXPIRED = '⏺ Login reached its time limit · Please run /login\n\n────────────\n❯ \n────────────';
const MINUTE = 60_000;
const NOW = Date.parse('2026-12-07T10:00:00Z');
const at = minutesAgo => new Date(NOW - minutesAgo * MINUTE).toISOString();

const start = (extra = {}) => ({ kind: 'start', session: SESSION, role: 'aid-test', panePid: '101',
  cmd: 'claude --model claude-haiku-5-5', harness: 'claude', roleProfile: 'conductor', t: at(600), ...extra });
const watched = (minutesAgo, screen = STOPPED, extra = {}) => ({ kind: 'auto-continue-resume', by: 'watch',
  role: 'aid-test', session: SESSION, pid: '101', startedAt: at(600), fingerprint: screenFingerprint(screen),
  at: NOW - minutesAgo * MINUTE, phase: 'attempt', ...extra });
const nudged = (minutesAgo, extra = {}) => ({ kind: 'send', session: SESSION, role: 'aid-test', nudge: true,
  by: 'fixture-super', t: at(minutesAgo), ...extra });
const attemptsIn = entries => entries.filter(row => row.phase === 'attempt');
const resultsIn = entries => entries.filter(row => row.kind === 'auto-continue-resume' && row.result);

const guardFor = (entries, record = row => entries.push(row)) =>
  secretaryGuard({ by: 'fixture-sec', readRows: () => entries, record });

// 실제 감시기 순회를 이 원장 위에서 돌린다. sent는 감시기가 보낸 횟수다.
function watcherOn(entries) {
  const sent = [];
  const watcher = new AutoContinueResume({ record: row => entries.push(row),
    sender: { hold: () => null, send: () => sent.push('watch') } });
  const tick = screen => watcher.tick({ entries: [...entries], now: NOW, observations: new Map([[SESSION,
    { alive: true, role: 'aid-test', pid: '101', expectedPid: '101', startedAt: at(600), harness: 'claude',
      screen }]]) });
  return { sent, tick };
}

// afterEscape: Escape 뒤 화면. push: 밀어넣기 함수를 바꾼다(전달 불명확 등).
function world(entries, screen = STOPPED, { afterEscape = LIMIT, afterSend = '❯ ', push = null, guard } = {}) {
  const keys = [], sends = [];
  // 메뉴가 안 닫히는 경우의 대기(2초)가 끝나도록 sleep만큼 시계가 간다.
  let current = screen, clock = NOW;
  const floor = { name: 'tmux', list: () => [{ session: SESSION, alive: true }],
    alive: () => true, pid: () => '101', read: () => current,
    send: (session, message) => {
      if (push) return push();
      sends.push({ session, message }); current = afterSend;
      return { keyDelivery: 'sent', inputAcceptance: 'unconfirmed' };
    } };
  const args = { entriesOf: () => entries, floor, self: 'fixture-sec', pendingCards: () => [],
    intervalSec: 0, sleep: ms => { clock += ms; }, now: () => clock,
    guard: guard === undefined ? guardFor(entries) : guard,
    pressKey: (session, key, options) => { options.beforeKey(); keys.push(key); current = afterEscape; },
    send: ({ escaped, ...options }) => guardedSend({ ...options, raw: true,
      readEntries: () => entries, saveBody: () => {},
      record: entry => entries.push({ ...entry, by: 'fixture-sec', nudge: true, t: at(0) }) }) };
  return { args, keys, sends };
}

test('비서 호출자는 이름 비서 또는 secretary 프로필이고, 사람 셸과 다른 역할은 아니다', () => {
  const entries = [{ kind: 'start', role: 'fixture-sec', session: 'kadan-fixture-sec', roleProfile: 'secretary' },
    start()];
  assert.equal(isSecretaryCaller(entries, '비서'), true);
  assert.equal(isSecretaryCaller(entries, 'fixture-sec'), true);
  for (const role of ['aid-test', 'unknown', '', undefined]) assert.equal(isSecretaryCaller(entries, role), false);
});

test('같은 멈춤의 시도 줄·앞선 깨움이 있으면 시도 줄도 키도 없이 건너뛴다', () => {
  const cases = [[[watched(1)], STOPPED, /이번 멈춤에 이미 재개 시도/u],
    // ee73824c-1: 시간 창이 아니라 화면으로 본다 — 60분이 지나도 같은 멈춤은 다시 보내지 않는다.
    [[watched(61)], STOPPED, /이번 멈춤에 이미 재개 시도/u],
    [[watched(600)], STOPPED, /이번 멈춤에 이미 재개 시도/u],
    [[watched(1, LIMIT_MENU)], LIMIT_MENU, /이번 멈춤에 이미 재개 시도/u],
    [[watched(30, NEW_STOP), watched(5, LIMIT)], STOPPED, /재개 시도 2번\(재발\)/u],
    [[nudged(5)], STOPPED, /앞선 깨움/u], [[nudged(59)], LIMIT_MENU, /앞선 깨움/u],
    [[nudged(0, { t: undefined })], STOPPED, /앞선 깨움/u]];
  for (const [records, screen, reason] of cases) {
    const entries = [start(), ...records];
    const w = world(entries, screen);
    const [result] = runNudge(w.args);
    assert.equal(result.outcome, 'skipped', JSON.stringify(records));
    assert.match(result.reason, reason);
    assert.match(result.reason, /kyle에게 보고/u);
    assert.equal(w.keys.length + w.sends.length, 0);
    assert.equal(entries.length, records.length + 1);
  }
});

test('새 멈춤은 60분 안이어도 보내고, 이전 세대·다른 세션·건너뜀 줄·비서 영수증은 막지 않는다', () => {
  const other = { session: 'kadan-other' };
  for (const entries of [[start()], [start(), watched(1, NEW_STOP)], [start(), nudged(61)],
    [start(), watched(60, NEW_STOP), watched(61, LIMIT)], [start(), nudged(1, { by: 'fixture-sec' })],
    [watched(1, NEW_STOP), nudged(1), start()], [start(), watched(1, STOPPED, { pid: '99' })],
    [start(), watched(1, STOPPED, { startedAt: at(700) })], [start(), watched(1, STOPPED, other), nudged(1, other)],
    [start(), watched(1, STOPPED, { phase: undefined, result: 'skipped', reason: 'switch-off' })],
    [start(), nudged(1, { nudge: undefined })]]) {
    const w = world(entries);
    assert.equal(runNudge(w.args)[0].outcome, 'nudged', JSON.stringify(entries));
    assert.equal(w.sends.length, 1);
  }
});

test('시도 줄을 먼저 쓰고 결과 줄을 남긴다 — 두 번째 호출은 같은 화면에서 거절', () => {
  const entries = [start()];
  assert.equal(runNudge(world(entries).args)[0].outcome, 'nudged');
  assert.deepEqual(entries.slice(1).map(row => row.phase ?? row.result ?? row.kind), ['attempt', 'send', 'sent']);
  const [attempt] = attemptsIn(entries);
  assert.equal(attempt.by, 'fixture-sec');
  assert.equal(attempt.fingerprint, autoContinueStop(STOPPED).fingerprint);
  assert.equal(attempt.startedAt, at(600));
  const again = world(entries);
  assert.match(runNudge(again.args)[0].reason, /이번 멈춤에 이미 재개 시도/u);
  assert.equal(again.sends.length, 0);
});

test('시도 줄을 못 쓰면 Escape도 우편도 없다', () => {
  for (const screen of [STOPPED, LIMIT_MENU]) {
    const entries = [start()];
    const w = world(entries, screen, { guard: guardFor(entries, () => { throw new Error('disk full'); }) });
    assert.match(runNudge(w.args)[0].reason, /시도 기록 실패/u);
    assert.equal(w.keys.length + w.sends.length, 0);
  }
});

// ee73824c-3 = 05ea52ba-1 (watch-between-check-and-send): 비서의 첫 확인 뒤에 감시기 시도 줄이 붙는다.
test('확인과 전송 사이에 감시기 시도 줄이 붙으면 키 직전에 물러난다', () => {
  for (const screen of [STOPPED, LIMIT_MENU]) {
    const entries = [start()];
    const w = world(entries, screen, { guard: guardFor(entries, row => {
      entries.push(row);
      if (row.phase === 'attempt') entries.push(watched(0, screen));
    }) });
    const [result] = runNudge(w.args);
    assert.equal(result.outcome, 'skipped');
    assert.match(result.reason, /다른 재개 시도/u);
    assert.equal(w.keys.length + w.sends.length, 0);
    assert.equal(resultsIn(entries)[0].result, 'skipped');
  }
  // 시도 줄을 쓴 뒤, 밀어넣기 바로 앞에서 붙는 경우(검수 재현과 같은 자리).
  const entries = [start()];
  const w = world(entries);
  const send = w.args.send;
  const [result] = runNudge({ ...w.args, send: options => { entries.push(watched(0)); return send(options); } });
  assert.equal(result.outcome, 'skipped');
  assert.equal(w.sends.length, 0);
  assert.equal(resultsIn(entries)[0].delivery, 'not-sent');
});

// ee73824c-4: Escape만 누른 시도·전달 불명확·영수증 저장 실패도 기록이 남아 다시 보내지 않는다.
test('Escape만 누른 시도는 메뉴 화면과 Escape 뒤 화면 모두에서 다시 하지 않는다', () => {
  const draft = '⏺ 작업 중이던 응답\n\n────────────\n❯ 남은 글\n────────────';
  for (const afterEscape of [draft, LIMIT_MENU]) {
    const entries = [start()];
    const first = world(entries, LIMIT_MENU, { afterEscape });
    runNudge(first.args);
    assert.deepEqual([first.keys.length, first.sends.length], [1, 0]);
    assert.deepEqual(entries.slice(1).map(row => row.phase ?? row.result),
      afterEscape === draft ? ['attempt', 'escaped', 'skipped'] : ['attempt', 'skipped']);
    // 메뉴가 닫힌 화면에 사람이 남긴 글을 지운 뒤에도, 메뉴가 그대로여도 같은 멈춤이다.
    const next = afterEscape === draft ? draft.replace('남은 글', '') : LIMIT_MENU;
    const again = world(entries, next);
    assert.equal(runNudge(again.args)[0].outcome, 'skipped');
    assert.equal(again.keys.length + again.sends.length, 0);
    assert.equal(attemptsIn(entries).length, 1);
  }
});

test('전달 불명확과 영수증 저장 실패도 시도로 남아 다음 호출은 거절한다', () => {
  const unknown = [start()];
  const lost = world(unknown, STOPPED, { push: () => { throw Object.assign(new Error('tmux'), { delivery: 'unknown' }); } });
  assert.equal(runNudge(lost.args)[0].outcome, 'failed');
  assert.deepEqual([resultsIn(unknown)[0].result, resultsIn(unknown)[0].delivery], ['failed', 'unknown']);
  const receipt = [start()];
  const w = world(receipt);
  const failing = options => guardedSend({ ...options, escaped: undefined, raw: true, readEntries: () => receipt,
    saveBody: () => {}, record: () => { throw new Error('원장 쓰기 실패'); } });
  assert.equal(runNudge({ ...w.args, send: failing })[0].outcome, 'failed');
  assert.deepEqual([resultsIn(receipt)[0].result, resultsIn(receipt)[0].reason], ['sent', 'receipt-failed']);
  for (const entries of [unknown, receipt]) {
    const again = world(entries);
    assert.match(runNudge(again.args)[0].reason, /이번 멈춤에 이미 재개 시도/u);
    assert.equal(again.sends.length, 0);
  }
});

// 안 풀리면 재개 문구 아래 같은 멈춤 줄이 다시 뜬다. 글이 늘어 지문이 달라져도 같은 멈춤이다.
test('보낸 뒤에도 그대로 멈춘 화면은 비서도 감시기도 다시 보내지 않는다', () => {
  const stuck = `❯ ${NUDGE_MESSAGE}\n\n${STOPPED}`;
  assert.notEqual(screenFingerprint(stuck), screenFingerprint(STOPPED));
  assert.ok(autoContinueStop(stuck));
  const entries = [start()];
  assert.equal(runNudge(world(entries, STOPPED, { afterSend: stuck }).args)[0].outcome, 'limited');
  assert.equal(resultsIn(entries)[0].afterFingerprint, screenFingerprint(stuck));
  const second = world(entries, stuck);
  assert.match(runNudge(second.args)[0].reason, /이번 멈춤에 이미 재개 시도/u);
  assert.equal(second.sends.length, 0);
  const watcher = watcherOn(entries);
  watcher.tick(stuck);
  assert.equal(watcher.sent.length, 0);
});

// 1720b83d-1 = 79cfea67-1: Escape로 드러난 멈춤은 메뉴와 지문이 다르지만 같은 멈춤이다.
test('한도 메뉴를 닫아 지문이 바뀌어도 비서와 감시기를 합쳐 한 번만 보낸다', () => {
  assert.notEqual(screenFingerprint(STOPPED), screenFingerprint(LIMIT_MENU));
  // 감시기가 Escape 직후에 먼저 보내면 비서가 물러난다.
  const early = [start()];
  const first = watcherOn(early);
  const w = world(early, LIMIT_MENU, { afterEscape: STOPPED });
  const press = w.args.pressKey;
  const [result] = runNudge({ ...w.args, pressKey: (...args) => { press(...args); first.tick(STOPPED); } });
  assert.deepEqual([first.sent.length, w.sends.length], [1, 0]);
  assert.match(result.reason, /다른 재개 시도/u);
  // 비서가 Escape 뒤 지문을 남긴 다음에 감시기가 보면 감시기가 보내지 않는다.
  const late = [start()];
  const second = watcherOn(late);
  const v = world(late, LIMIT_MENU, { afterEscape: STOPPED });
  const send = v.args.send;
  runNudge({ ...v.args, send: options => { second.tick(STOPPED); return send(options); } });
  assert.deepEqual([second.sent.length, v.sends.length], [0, 1]);
  assert.deepEqual(late.filter(row => row.kind === 'auto-continue-resume').map(row => row.phase ?? row.result),
    ['attempt', 'escaped', 'sent']);
  // 이미 시도한 멈춤이 메뉴 뒤에서 다시 드러나도 보내지 않는다.
  const x = world([start(), watched(61)], LIMIT_MENU, { afterEscape: STOPPED });
  assert.match(runNudge(x.args)[0].reason, /다른 재개 시도/u);
  assert.deepEqual([x.keys.length, x.sends.length], [1, 0]);
  // Escape 뒤 지문을 못 남기면 보내지 않는다.
  const broken = [start()];
  const y = world(broken, LIMIT_MENU, { afterEscape: STOPPED, guard: guardFor(broken, row => {
    if (row.phase === 'escaped') throw new Error('disk full');
    broken.push(row);
  }) });
  assert.match(runNudge(y.args)[0].reason, /disk full/u);
  assert.deepEqual([y.keys.length, y.sends.length], [1, 0]);
});

// 1720b83d-2 = 79cfea67-3
test('슈퍼감독·사람의 깨움 영수증은 같은 세대를 다시 연 뒤에도 60분 막고, 새 세대에는 걸리지 않는다', () => {
  // 다시 연 start에는 명령이 없다. 명령 있는 start는 stop 없이 같은 PID여도 새 세대라 앞 세대의 영수증에 걸리지 않는다.
  const reopened = world([start(), nudged(10), start({ t: at(5), cmd: undefined, harness: undefined })]);
  assert.match(runNudge(reopened.args)[0].reason, /앞선 깨움/u);
  assert.equal(reopened.sends.length, 0);
  const restarted = world([start(), nudged(10), { kind: 'stop', session: SESSION }, start({ t: at(5) })]);
  assert.equal(runNudge(restarted.args)[0].outcome, 'nudged');
  const relaunched = world([start(), nudged(10), start({ t: at(5) })]);
  assert.equal(runNudge(relaunched.args)[0].outcome, 'nudged');
});

// 79cfea67-2: 실제 tmux 전송 함수(sendTmux)에 가짜 tmux·가짜 1초 대기를 꽂는다. during은 그 1초에 바뀐 화면이다.
function pasting({ screen = STOPPED, during = null, guard } = {}) {
  const entries = [start()];
  const ops = [], given = [];
  let current = screen;
  const w = world(entries, screen, guard === null ? { guard } : {});
  const run = ([op, ...args]) => {
    ops.push(op === 'send-keys' ? `key:${args.at(-1)}` : op);
    if (op === 'capture-pane') return current;
    if (op === 'display-message') return args.at(-1) === '#{pane_in_mode}' ? '0' : '101|0';
    if (op === 'paste-buffer') current = current.replace('❯ ', `❯ ${NUDGE_MESSAGE}`);
    return '';
  };
  w.args.floor.read = () => current;
  w.args.floor.send = (session, body, options) => {
    given.push(options);
    return sendTmux(session, body, { ...options, run, spawn: () => { if (during !== null) current = during; } });
  };
  w.args.pressKey = (session, key, { beforeKey }) => { beforeKey(); current = STOPPED; };
  const [result] = runNudge(w.args);
  return { result, ops, given, entries };
}

test('붙여넣은 뒤 Enter 전에 선택 창·로그인 만료·한도 메뉴가 뜨면 비서는 Enter를 누르지 않는다', () => {
  const changed = { 선택창: genericDialog(), 로그인: EXPIRED, '로그인+글': EXPIRED.replace('❯ ', `❯ ${NUDGE_MESSAGE}`),
    한도메뉴: LIMIT_MENU, 작업중: `✻ Cogitating… (3s · esc to interrupt)\n${STOPPED}`, 못읽음: '' };
  for (const [name, during] of Object.entries(changed)) {
    const r = pasting({ during });
    assert.ok(r.ops.includes('paste-buffer'), name);
    assert.ok(!r.ops.includes('key:Enter'), name);
    assert.equal(r.result.outcome, 'failed', name);
    assert.deepEqual([resultsIn(r.entries)[0].result, resultsIn(r.entries)[0].delivery], ['failed', 'unknown'], name);
  }
});

test('화면이 그대로면 Enter 한 번, 비서 아닌 호출에는 Enter 직전 확인을 넘기지 않는다', () => {
  const ruled = "⎿ You've hit your session limit · resets 3pm\n\n────────────\n❯ \n────────────";
  // 보내기 전부터 있던 한도 바닥글은 Enter를 막지 않는다.
  const footer = `${ruled}\n  ⚠ Usage limit reached · limit resets 3pm\n  Continuing automatically at 3pm · Esc to cancel`;
  assert.ok(claudeLimitFooter(footer));
  for (const screen of [STOPPED, ruled, footer, LIMIT, LIMIT_MENU]) {
    const r = pasting({ screen });
    assert.deepEqual(r.ops.filter(op => op === 'key:Enter'), ['key:Enter'], screen);
  }
  const plain = pasting({ guard: null });
  assert.ok(plain.ops.includes('key:Enter'));
  assert.equal(plain.given[0].beforeEnter, undefined);
  // 비서 아닌 호출도 1초 사이 선택 창이 뜨면 바닥(sendTmux)이 Enter를 누르지 않는다(KDN-TODO-126).
  const covered = pasting({ during: genericDialog(), guard: null });
  assert.ok(covered.ops.includes('paste-buffer'));
  assert.ok(!covered.ops.includes('key:Enter'));
  assert.equal(covered.given[0].beforeEnter, undefined);
});

// ee73824c-2 = 05ea52ba-2: 로그인 만료는 사람이 /login 해야 한다.
test('로그인 만료 화면은 비서가 처음 판정과 Escape 뒤 모두 보내지 않고, 비서 아닌 호출은 그대로다', () => {
  const entries = [start()];
  const w = world(entries, EXPIRED);
  const [result] = runNudge(w.args);
  assert.equal(result.outcome, 'skipped');
  assert.match(result.reason, /로그인 만료/u);
  assert.equal(w.sends.length + w.keys.length + entries.length - 1, 0);
  const escaped = [start()];
  const menu = world(escaped, LIMIT_MENU, { afterEscape: EXPIRED });
  assert.match(runNudge(menu.args)[0].reason, /로그인 만료/u);
  assert.deepEqual([menu.keys.length, menu.sends.length], [1, 0]);
  const plain = world([start()], EXPIRED, { guard: null });
  assert.equal(runNudge(plain.args)[0].outcome !== 'skipped', true);
  assert.equal(plain.sends.length, 1);
});

// 실제 왕복: 재사용 start가 낀 원장에서 감시기(collectRoles + tick)와 비서가 서로의 줄을 같은 멈춤으로 읽는다.
test('감시기와 비서는 서로의 시도 줄을 같은 멈춤으로 읽는다(떠 있는 감시기 포함)', () => {
  const floorOf = sent => ({ name: 'tmux', list: () => [{ session: SESSION, alive: true, pid: '101' }],
    alive: () => true, pid: () => '101', read: () => STOPPED,
    send: () => { sent.push('x'); return { keyDelivery: 'sent' }; } });
  // 살아 있는 세션에 다시 친 start에는 명령·실행기가 없다(commands/start.mjs). 명령이 있으면 새로 띄운 세대다.
  const reopened = [start(), start({ t: at(300), reused: true, cmd: undefined, harness: undefined })];
  assert.equal(generationStartedAt(reopened, SESSION), at(600));
  assert.equal(generationStartedAt([start(), { kind: 'stop', session: SESSION }, start({ t: at(1) })], SESSION), at(1));
  // stop 없이 사라진 뒤 같은 PID로 새로 띄운 세션: 감시기와 비서가 모두 두 번째 시각을 세대로 읽고, 다시 쳐도 그대로다.
  const relaunched = [start(), start({ t: at(200) })];
  const retyped = [...relaunched, start({ t: at(100), reused: true, cmd: undefined, harness: undefined })];
  for (const rows of [relaunched, retyped]) {
    assert.equal(generationStartedAt(rows, SESSION), at(200));
    assert.equal(collectRoles(floorOf([]), rows).observations.get(SESSION).startedAt, at(200));
  }
  const observe = entries => collectRoles(floorOf([]), entries).observations;
  const watcherOver = (entries, sent) => new AutoContinueResume({ record: row => entries.push(row),
    sender: { hold: () => null, send: () => sent.push('watch') } });

  // 비서가 먼저: 이미 한 번 돈 감시기(원장 줄을 모아 둔 상태)도 뒤늦게 붙은 비서 줄을 본다.
  const entries = [...reopened];
  const sent = [];
  const watcher = watcherOver(entries, sent);
  const idle = new Map([[SESSION, { ...observe(entries).get(SESSION), screen: NEW_STOP }]]);
  watcher.tick({ observations: idle, entries: [...entries], now: NOW });
  assert.equal(sent.length, 1);
  const w = world(entries);
  assert.equal(runNudge(w.args)[0].outcome, 'nudged');
  watcher.tick({ observations: observe(entries), entries: [...entries], now: NOW });
  assert.equal(sent.length, 1);
  // 상한이 아니라 같은 멈춤으로 걸렸다(상한이면 session-hourly-cap 건너뜀 줄이 남는다).
  assert.ok(!entries.some(row => row.reason === 'session-hourly-cap'));

  // 감시기가 먼저: 비서가 거절한다.
  const other = [...reopened];
  const first = [];
  watcherOver(other, first).tick({ observations: observe(other), entries: [...other], now: NOW });
  assert.equal(first.length, 1);
  const later = world(other);
  assert.match(runNudge(later.args)[0].reason, /이번 멈춤에 이미 재개 시도/u);
  assert.equal(later.sends.length, 0);
});

// KDN-TODO-526: 비서가 풀어 준 뒤 60분 안에 같은 종류로 다시 뜬 멈춤. 화면이 달라져 지문은 다르다.
const LIMIT_AGAIN = `  앞 작업을 이어서 했습니다.\n\n${LIMIT}`;
const shift = (rows, minutes) => rows.map(row => ({ ...row, ...(Number.isFinite(row.at) ? { at: row.at - minutes * MINUTE } : {}),
  ...(row.kind === 'start' ? {} : row.t ? { t: new Date(Date.parse(row.t) - minutes * MINUTE).toISOString() } : {}) }));
// 비서가 minutes분 전에 screen 멈춤을 풀어 준 원장.
function releasedBefore(minutes, screen = STOPPED, options = {}) {
  const entries = [start()];
  runNudge(world(entries, screen, options).args);
  return shift(entries, minutes);
}
const said = (minutesAgo, extra = {}) => ({ kind: 'send', session: SESSION, role: 'aid-test', by: 'fixture-super', t: at(minutesAgo), ...extra });

test('비서가 풀어 준 뒤 60분 안에 같은 종류로 다시 멈추면 비서도 감시기도 다시 보내지 않는다', () => {
  assert.notEqual(screenFingerprint(NEW_STOP), screenFingerprint(STOPPED));
  const quiet = [[], [said(5, { transport: 'mailbox' })], [nudged(5, { by: 'fixture-sec' })],
    [said(5, { role: 'other', session: 'kadan-other' })], [said(20)], [{ kind: 'done', role: 'aid-test', taskId: 'x', result: 'ok', t: at(20) }]];
  for (const more of quiet) {
    for (const minutes of [10, 15]) {
      const entries = [...releasedBefore(minutes), ...more];
      const w = world(entries, NEW_STOP);
      assert.match(runNudge(w.args)[0].reason,
        /^이번 멈춤에 이미 재개 시도 있음\(감시기 또는 비서\) — 비서는 보내지 않음\. 안 풀렸으면 kyle에게 보고$/u, JSON.stringify(more));
      assert.equal(w.keys.length + w.sends.length, 0);
      const watcher = watcherOn(entries);
      watcher.tick(NEW_STOP);
      assert.equal(watcher.sent.length, 0, JSON.stringify(more));
      watcher.tick(NEW_STOP);
      const skipped = entries.filter(row => row.by === 'watch');
      assert.deepEqual(skipped.map(row => [row.result, row.reason]), [['skipped', 'secretary-same-stop']], '건너뜀 줄은 한 번만');
    }
  }
  // 한도 문구와 한도 메뉴는 같은 종류다. 전달이 불명확했던 시도도 보낸 것으로 본다.
  assert.match(runNudge(world(releasedBefore(10, LIMIT_MENU), LIMIT_AGAIN).args)[0].reason, /이번 멈춤에 이미 재개 시도/u);
  const lost = releasedBefore(10, STOPPED, { push: () => { throw Object.assign(new Error('tmux'), { delivery: 'unknown' }); } });
  assert.match(runNudge(world(lost, NEW_STOP).args)[0].reason, /이번 멈춤에 이미 재개 시도/u);
  // 메뉴를 닫자 드러난 자동 계속 멈춤을 풀어 줬으면 그 종류로도 센다.
  const uncovered = releasedBefore(10, LIMIT_MENU, { afterEscape: STOPPED });
  const watcher = watcherOn(uncovered);
  watcher.tick(NEW_STOP);
  assert.equal(watcher.sent.length, 0);
});

test('비서가 풀어 준 뒤라도 새 지시·완료·다른 종류·60분 경과·못 보낸 시도 뒤의 멈춤은 지금처럼 다룬다', () => {
  const allowed = { '새 지시': [...releasedBefore(10), said(5)], 완료: [...releasedBefore(10), { kind: 'done', role: 'aid-test', taskId: 'x', result: 'failed', t: at(5) }],
    '60분 경과': releasedBefore(60), '다른 종류': releasedBefore(10, LIMIT),
    '못 보낸 시도': releasedBefore(10, STOPPED, { push: () => { throw Object.assign(new Error('막힘'), { delivery: 'not-sent' }); } }),
    '이전 세대': [...releasedBefore(10), { kind: 'stop', session: SESSION }, start({ t: at(8) })] };
  for (const [name, entries] of Object.entries(allowed)) {
    const w = world([...entries], NEW_STOP);
    assert.equal(runNudge(w.args)[0].outcome, 'nudged', name);
    if (name === '이전 세대') continue; // 감시기 화면 관찰의 시작 시각은 watcherOn이 고정한다
    const watcher = watcherOn([...entries]);
    watcher.tick(NEW_STOP);
    assert.equal(watcher.sent.length, 1, name);
  }
  // 60분에 두 번 상한은 그대로다: 새 지시가 있어도 세 번째는 보내지 않는다.
  const capped = [...releasedBefore(30), ...releasedBefore(20, LIMIT).slice(1), said(5)];
  assert.match(runNudge(world(capped, NEW_STOP).args)[0].reason, /재개 시도 2번\(재발\)/u);
});

// 실제 원장 판독기(readRecoveryLedger)로 키 직전 재확인을 본다.
test('키 직전 재확인: 실제 원장에 감시기 줄이 끼면 거절하고, 내 줄을 못 읽어도 보내지 않는다', () => {
  const read = home => readRecoveryLedger(home, ['auto-continue-resume']);
  const run = (readRows, between = () => {}) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'secretary-claim-'));
    const w = world([start()], STOPPED, { guard: secretaryGuard({ by: 'fixture-sec',
      readRows: () => readRows(home),
      record: row => {
        appendLedger(row, home);
        if (row.phase === 'attempt') between(home);
      } }) });
    return [runNudge(w.args)[0], w.sends.length];
  };
  const [ok, sent] = run(read);
  assert.deepEqual([ok.outcome, sent], ['nudged', 1]);
  const [raced, racedSends] = run(read, home => appendLedger(watched(0), home));
  assert.match(raced.reason, /다른 재개 시도/u);
  assert.equal(racedSends, 0);
  const [blind, blindSends] = run(() => []);
  assert.match(blind.reason, /다시 읽지 못함/u);
  assert.equal(blindSends, 0);
});

// KDN-TODO-526: 명령(src/commands/claude.mjs)과 같은 두 판독기로 본다. 멈춤 종류 칸이 원장을 거쳐도 남고,
// 키 직전 재확인은 이 종류의 줄만 읽지만 claim이 허용한 새 지시 뒤 재시도를 되막지 않는다.
test('비서가 풀어 준 뒤 다시 뜬 멈춤: 실제 원장 판독기에서도 새 지시가 없으면 거절하고 있으면 보낸다', () => {
  for (const [name, more, outcome] of [['새 지시 없음', [], 'skipped'], ['새 지시', [said(5)], 'nudged']]) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'secretary-release-'));
    for (const row of [...releasedBefore(10), ...more]) appendLedger(row, home);
    const kinds = readRecoveryLedger(home, ['auto-continue-resume']).map(row => row.stopKind);
    assert.deepEqual(kinds, ['auto-continue', 'auto-continue'], name);
    const { readEntries } = createReadAhead(home);
    const w = world([], NEW_STOP, { guard: secretaryGuard({ by: 'fixture-sec',
      readRows: () => readRecoveryLedger(home, ['auto-continue-resume']), record: row => appendLedger(row, home) }) });
    const [result] = runNudge({ ...w.args, entriesOf: readEntries,
      send: ({ floor, session, message }) => floor.send(session, message, {}) });
    assert.deepEqual([result.outcome, w.sends.length], [outcome, outcome === 'nudged' ? 1 : 0], `${name}: ${result.reason}`);
  }
});

// 070290e3-4: 한도 메뉴를 Escape로 닫아 드러난 멈춤도 그 종류로 앞선 비서 시도를 다시 본다.
test('메뉴를 닫자 드러난 멈춤이 비서가 이미 풀어 준 종류면 붙여넣지 않고, 다른 종류거나 새 지시 뒤면 보낸다', () => {
  const again = /이번 멈춤에 이미 재개 시도 있음\(감시기 또는 비서\) — 비서는 보내지 않음\. 안 풀렸으면 kyle에게 보고$/u;
  const cases = [['menu-auto', NEW_STOP, [], again], ['menu-auto 우편함 보관만', NEW_STOP, [said(5, { transport: 'mailbox' })], again],
    ['menu-exact', STOPPED, [], /다른 재개 시도가 기록됨/u], ['menu-limit', LIMIT, [], null], ['menu-auto 새 지시 뒤', NEW_STOP, [said(5)], null]];
  for (const [name, afterEscape, more, refusal] of cases) {
    const entries = [...releasedBefore(10), ...more];
    // 명령처럼 키 직전 재확인은 재개 줄만 읽는다(발령·완료는 claim이 받은 원장에서 본다).
    const guard = secretaryGuard({ by: 'fixture-sec', record: row => entries.push(row),
      readRows: () => entries.filter(row => row.kind === 'auto-continue-resume') });
    const w = world(entries, LIMIT_MENU, { afterEscape, guard });
    const [result] = runNudge(w.args);
    assert.deepEqual(w.keys, ['Escape'], name);
    assert.deepEqual([result.outcome, w.sends.length], refusal ? ['skipped', 0] : ['nudged', 1], `${name}: ${result.reason}`);
    if (!refusal) continue;
    assert.match(result.reason, refusal, name);
    assert.deepEqual([resultsIn(entries).at(-1).result, resultsIn(entries).at(-1).delivery], ['failed', 'not-sent'], name);
    const watcher = watcherOn(entries);
    watcher.tick(afterEscape);
    assert.equal(watcher.sent.length, 0, `${name}: 감시기도 이어 보내지 않는다`);
  }
});

// ee73824c-6 = 05ea52ba-5
test('비서에게 직접 가는 감시 경보는 감독용 안내 대신 비서 경계를 붙인다', () => {
  const calls = [];
  const options = profile => ({ send: args => { calls.push(args.message); return {}; }, selectedFloor: {},
    readStart: () => ({ session: SESSION, panePid: '101', roleProfile: profile }) });
  sendWatchMessage('비서', '[감시sh] 멈춤', options());
  sendWatchMessage('fixture-sec', '[감시sh] 멈춤\n할 일: 재발령 판단', options('secretary'));
  sendWatchMessage('aid-test', '[감시sh] 멈춤', options('conductor'));
  assert.ok(calls[0].endsWith(`할 일: 행동 전 지금 상태를 확인하라. ${SECRETARY_AID_BOUNDARY}`));
  assert.ok(!calls[0].includes(WATCH_ALERT_FOOTER));
  assert.ok(calls[1].endsWith(`비서 경계: 행동 전 지금 상태를 확인하라. ${SECRETARY_AID_BOUNDARY}`));
  assert.equal(calls[2], `[감시sh] 멈춤\n할 일: ${WATCH_ALERT_FOOTER}`);
  assert.ok(SECRETARY_COPY_NOTE.endsWith(SECRETARY_AID_BOUNDARY));
});

test('비서가 아닌 호출(보호 인자 없음)은 재개 기록이 있어도 지금처럼 보낸다', () => {
  const entries = [start(), watched(1), nudged(1)];
  const w = world(entries, STOPPED, { guard: null });
  assert.equal(runNudge(w.args)[0].outcome, 'nudged');
  assert.equal(w.sends.length, 1);
  assert.equal(attemptsIn(entries).length, 1);
});

test('대상 화면: 자동 계속 멈춤·한도 문구·한도 메뉴는 대상, API 연결 오류 뒤 빈 입력창은 대상이 아니다', () => {
  for (const screen of [STOPPED, LIMIT, LIMIT_MENU]) {
    const w = world([start()], screen);
    assert.equal(runNudge(w.args)[0].outcome, 'nudged', screen);
    assert.equal(w.sends.length, 1);
  }
  const w = world([start()], API_ERROR);
  const [result] = runNudge(w.args);
  assert.deepEqual([result.outcome, result.reason], ['skipped', '해당 없음']);
  assert.equal(w.keys.length + w.sends.length, 0);
});

// 실제 CLI 왕복(가짜 tmux): 호출자 판정 → 실제 원장 영수증 → 두 번째 호출 거절까지.
test('격리 CLI: 비서의 깨움은 1회뿐이고 비서 아닌 역할은 그대로다', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'secretary-nudge-'));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  const screenFile = path.join(home, 'screen');
  fs.writeFileSync(path.join(bin, 'tmux'), `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const home = process.env.KADAN_HOME;
const args = process.argv.slice(2);
const commands = ['list-sessions', 'has-session', 'display-message', 'list-clients',
  'show-options', 'capture-pane', 'load-buffer', 'paste-buffer', 'send-keys'];
const command = args[args.findIndex(value => commands.includes(value))];
if (!command) process.exit(9);
if (command === 'list-sessions') process.stdout.write('${SESSION}\\t0\\t1\\t101\\n');
if (command === 'display-message') {
  const field = args.at(-1);
  process.stdout.write(field === '#{pane_pid}' ? '101' : field === '#{pane_pid}|#{pane_dead}' ? '101|0' : '0');
}
if (command === 'capture-pane') process.stdout.write(fs.readFileSync(path.join(home, 'screen'), 'utf8'));
if (command === 'send-keys') fs.writeFileSync(path.join(home, 'screen'), '❯ ');
`, { mode: 0o755 });
  appendLedger(start({ t: undefined }), home);
  appendLedger({ kind: 'start', session: 'kadan-fixture-sec', role: 'fixture-sec', panePid: '5',
    cmd: 'agy', roleProfile: 'secretary' }, home);
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const refresh = (role, screen, args) => {
    fs.writeFileSync(screenFile, screen);
    const run = spawnSync(process.execPath, [cli, 'claude', 'refresh', ...args, '--role', 'aid-test', '--json'],
      { encoding: 'utf8', timeout: 15000, env: { ...process.env, KADAN_HOME: home, KADAN_ROLE: role,
        PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout);
  };
  const call = role => refresh(role, STOPPED, ['--nudge', '--interval', '0']).results[0];
  const sends = () => readLedger(home).filter(entry => entry.kind === 'send' && entry.nudge === true);
  assert.equal(call('fixture-sec').outcome, 'nudged');
  const again = call('fixture-sec');
  assert.equal(again.outcome, 'skipped');
  assert.match(again.reason, /이번 멈춤에 이미 재개 시도/u);
  assert.equal(sends().length, 1);
  const rows = readLedger(home).filter(entry => entry.kind === 'auto-continue-resume');
  assert.deepEqual(rows.map(row => [row.by, row.phase ?? row.result]),
    [['fixture-sec', 'attempt'], ['fixture-sec', 'sent']]);
  // 05ea52ba-3: 지침의 진단 명령(--select limit)은 깨움과 같은 대상 판정이다.
  const preview = screen => refresh('fixture-sec', screen, ['--no-accounts', '--select', 'limit']);
  for (const [screen, target] of [[LIMIT_MENU, true], [STOPPED, true], [API_ERROR, false]]) {
    const [row] = preview(screen).rows;
    assert.equal(row.verdict === 'target', target, `${screen}: ${row.verdict} ${row.reason}`);
  }
  assert.equal(call('fixture-super').outcome, 'nudged');
  assert.equal(sends().length, 2);
});

test('사본 안내 문구: 진단·요약 + 사건당 1회 응급처치만, 그 밖의 복구·발령은 하지 않는다', () => {
  for (const text of ['한 줄로 요약', '응급처치', '사건당 1회', '`KADAN_ROLE=비서 kadan claude refresh --nudge --role <역할>`',
    '그 밖의 복구·발령은 하지 마세요']) assert.ok(SECRETARY_COPY_NOTE.includes(text), text);
  assert.ok(!SECRETARY_COPY_NOTE.includes('깨우거나 고치지'));
});

test('금지 목록: 원본(secretary-details)과 지침 본문·요약이 같은 항목을 적는다', () => {
  const read = file => fs.readFileSync(new URL(`../skills/kadan-conductor/references/role-templates/${file}`,
    import.meta.url), 'utf8');
  const source = read('reference/secretary-details.md').split('### 하지 않는 것 (원본)')[1] ?? '';
  const items = source.split('\n').filter(line => line.startsWith('- ')).map(line => line.slice(2));
  assert.deepEqual(items, ['작업자·검수자 발령', '업무 결정·`work complete`', '`kadan stop`·`restart --force`',
    '코드 수정', '계정 전환·한도 조작']);
  for (const file of ['secretary.md', 'secretary-summary.md']) {
    const body = read(file);
    assert.ok(body.includes(items.join(', ')), `${file}의 금지 목록이 원본과 다름`);
  }
});

// 호출자 판정은 KADAN_ROLE로 한다. 비서가 베껴 치는 명령에 그 값이 빠지면 사건당 1회 거절이 걸리지 않는다.
test('비서 지침의 깨움 명령은 모두 KADAN_ROLE=비서를 붙여 적는다', () => {
  const templates = '../skills/kadan-conductor/references/role-templates/';
  for (const file of [`${templates}secretary.md`, `${templates}secretary-summary.md`,
    `${templates}reference/secretary-details.md`, '../docs/flows.md']) {
    const body = fs.readFileSync(new URL(file, import.meta.url), 'utf8');
    const commands = body.match(/`[^`\n]*kadan claude refresh --nudge --role[^`\n]*`/gu) ?? [];
    assert.ok(commands.length > 0, file);
    for (const command of commands) assert.ok(command.startsWith('`KADAN_ROLE=비서 '), `${file}: ${command}`);
  }
  const details = fs.readFileSync(new URL(`${templates}reference/secretary-details.md`, import.meta.url), 'utf8');
  const previews = details.match(/`[^`\n]*kadan claude refresh --no-accounts[^`\n]*`/gu) ?? [];
  assert.ok(previews.some(command => command.includes('--select limit --role')), previews.join(' '));
  assert.ok(previews.every(command => !command.includes('--role') || command.includes('--select limit')));
});
