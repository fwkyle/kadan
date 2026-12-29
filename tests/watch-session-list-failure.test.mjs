import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {runWatch} from '../src/watch-runner.mjs';
import {tmuxFloor, notificationHold} from '../src/floor-tmux.mjs';
import {createWatchSenders, watchAlertHold, watchWindowHold} from '../src/commands/watch.mjs';
import {explainAlertRoute} from '../src/watch.mjs';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {Mailbox, SECRETARY} from '../src/mailbox.mjs';
import {seedAlertState} from '../src/watch-alert-body.mjs';
import {NotifyHoldTracker, NOTIFY_FORCE_AT} from '../src/watch-notify-hold.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {watchLedgerQueryStats} from '../src/watch-ledger-query.mjs';

// 12-25 F09: tmux 세션 목록 조회가 한 번 실패한 것을 '세션이 하나도 없음'으로 읽어, 살아 있는 역할 모두에
// 종료 의심이 나고 예약한 429 재개가 취소됐다. 세션 목록은 실제 tmux 바닥의 list에 가짜 tmux 결과를 넣어 읽는다.
const MINUTE = 60_000, BOSS = 'x-감독', WORKERS = ['x-작업자', 'x-작업자2'];
const ROLES = [BOSS, ...WORKERS];
const iso = minute => new Date(minute * MINUTE).toISOString();
const ok = {status: 0, stderr: '', stdout: ROLES.map((role, i) => `kadan-${role}\t0\t0\t${i + 1}`).join('\n')};
const FAIL = {
  '권한 오류': {status: 1, stdout: '', stderr: 'error connecting to /tmp/fixture (Permission denied)'},
  '실행 실패': {status: null, stdout: null, stderr: null, error: new Error('spawnSync tmux EAGAIN')},
};
const ABSENT = {status: 1, stdout: '', stderr: 'no server running on /tmp/fixture'};
const SCREEN_429 = '■ exceeded retry limit, last status: 429 Too Many Requests\n\n›\n';

async function watch({until = 6, list = () => ok, screen = () => '작업 중', ledger = () => true, before = [],
  idleMs = 600 * MINUTE, clock = minute => minute * MINUTE, options = {}}) {
  let minute = 0;
  const controller = new AbortController(), sent = [], resumes = [], cycles = [], parents = new Map(
    [...WORKERS.map(role => [role, BOSS]), [BOSS, '@user']]);
  const cards = WORKERS.map(role => ({id: `task-${role}`, key: `fixture/task-${role}`, role, status: 'assigned',
    workType: 'execution', activity: 'running', activityRole: role, activityAt: iso(0), at: iso(0)}));
  const entries = [...ROLES.map((role, i) => ({kind: 'start', role, session: `kadan-${role}`, panePid: i + 1, t: iso(0)})),
    ...cards.map(card => ({kind: 'send', role: card.role, session: `kadan-${card.role}`, by: BOSS, mailId: card.id,
      taskId: card.id, executionKey: card.key, t: iso(0)})), ...before];
  const seeded = entries.length;
  await runWatch({
    floor: {name: 'tmux', list: options => tmuxFloor.list({...options, run: () => list(minute)}),
      read: session => screen(session, minute), alive: () => true},
    readEntries: () => { if (!ledger(minute)) throw new Error('원장 읽기 실패(시험)');return [...entries]; },
    readCards: () => cards, readWorks: () => [], parents, routes: new Map(), superRole: BOSS,
    record: e => { entries.push({...e, t: iso(minute)});if (e.kind === 'watch-cycle') cycles.push({minute, ok: e.ok}); },
    resume429: (...args) => { resumes.push({minute, args});return {}; },
    sendAlert: (role, message) => sent.push({minute, role, message}), sendNudge: () => {}, print: () => {},
    intervalMs: MINUTE, stallN: 100, idleMs, now: () => clock(minute),
    spawn: () => ({status: 0, stdout: ''}), signal: controller.signal,
    sleep: async () => { if (++minute >= until) controller.abort(); }, ...options,
  });
  const rows = entries.slice(seeded).map(e => ({...e, minute: Date.parse(e.t) / MINUTE}));
  const of = (id, resolved) => rows.filter(e => e.kind === 'alert' && e.id === id && Boolean(e.resolved) === resolved)
    .map(e => e.minute);
  return {rows, sent, resumes, cycles, opened: id => of(id, false), closed: id => of(id, true)};
}
const deaths = run => run.rows.filter(e => e.kind === 'alert' && String(e.id).startsWith('death:'));
const UNREADABLE = 'sessions:unreadable';

for (const [name, failure] of Object.entries(FAIL)) {
  test(`세션 목록 조회 한 번 실패(${name})는 종료 의심도 해소 알림도 만들지 않는다`, async () => {
    const run = await watch({list: minute => (minute === 3 ? failure : ok)});
    assert.deepEqual(deaths(run), []);
    assert.deepEqual(run.sent, [], '아무에게도 알리지 않는다');
  });

  test(`예약한 429 재개는 조회 실패 순회(${name})에 취소되지 않고 다음 순회에 나간다`, async () => {
    const run = await watch({list: minute => (minute === 1 ? failure : ok),
      screen: session => (session === `kadan-${WORKERS[0]}` ? SCREEN_429 : '작업 중')});
    const retries = run.rows.filter(e => e.kind === 'rate-limit-retry').map(e => [e.minute, e.action]);
    assert.deepEqual(retries, [[0, 'scheduled'], [2, 'attempt']]);
    assert.deepEqual(run.resumes.map(r => [r.minute, r.args[0]]), [[2, WORKERS[0]]]);
  });
}

test('tmux 서버가 정말 없으면 예전처럼 그 순회에 종료 의심을 알린다', async () => {
  const run = await watch({list: minute => (minute >= 3 ? ABSENT : ok)});
  assert.deepEqual(WORKERS.map(role => run.opened(`death:kadan-${role}`)), [[3], [3]]);
  assert.deepEqual(run.opened(UNREADABLE), []);
});

test('조회 실패 순회는 이미 열린 종료 의심을 닫지 않는다', async () => {
  const gone = {...ok, stdout: ok.stdout.split('\n').slice(0, 2).join('\n')};
  const id = `death:kadan-${WORKERS[1]}`;
  const run = await watch({until: 8, list: minute => (minute < 2 ? ok : minute === 4 ? FAIL['권한 오류'] : gone)});
  assert.deepEqual([run.opened(id), run.closed(id)], [[2], []]);
});

test('조회 실패가 3순회 이어지면 모름 경보가 한 번 나고, 읽히면 한 번 해소된다', async () => {
  const run = await watch({until: 9, list: minute => (minute >= 2 && minute <= 6 ? FAIL['권한 오류'] : ok)});
  assert.deepEqual([run.opened(UNREADABLE), run.closed(UNREADABLE)], [[4], [7]]);
  assert.deepEqual(deaths(run), []);
  const [alert] = run.sent;
  assert.equal(alert.role, BOSS);
  assert.match(alert.message, /모름 세션 목록 \(연속 조회 실패: error connecting to \/tmp\/fixture \(Permission denied\)\)/);
  const two = await watch({until: 7, list: minute => (minute === 2 || minute === 3 ? FAIL['권한 오류'] : ok)});
  assert.deepEqual(two.opened(UNREADABLE), [], '2순회까지는 조용하다');
});

test('조회 실패가 이어지는 중에 원장까지 못 읽은 순회는 세션 목록 경보를 닫지 않는다', async () => {
  const run = await watch({until: 10, list: minute => (minute >= 1 && minute <= 7 ? FAIL['권한 오류'] : ok),
    ledger: minute => minute !== 5});
  assert.deepEqual([run.opened(UNREADABLE), run.closed(UNREADABLE)], [[3], [8]]);
});

test('감시기를 다시 켠 뒤에도 조회 실패가 이어지면 열린 세션 목록 경보를 닫았다 다시 울리지 않는다', async () => {
  const before = [{kind: 'alert', id: UNREADABLE, alertKind: '모름', level: 'AMBER', delivered: true, recipient: BOSS,
    t: iso(0)}];
  const run = await watch({until: 7, before, list: minute => (minute < 5 ? FAIL['권한 오류'] : ok)});
  assert.deepEqual([run.opened(UNREADABLE), run.closed(UNREADABLE)], [[], [5]]);
});

test('조회 실패 순회에는 놀고 있음을 새로 판정하지 않는다', async () => {
  const run = await watch({until: 12, idleMs: 3 * MINUTE, list: minute => (minute >= 2 ? FAIL['권한 오류'] : ok)});
  assert.deepEqual(run.rows.filter(e => e.kind === 'alert' && e.alertKind === '놀고 있음'), []);
});

test('조회 실패 순회에는 시작 보고 누락도 미확인 우편 안내도 내지 않고, 읽히면 그때 낸다', async () => {
  const letter = {kind: 'send', transport: 'mailbox', role: WORKERS[0], by: BOSS, mailId: 'letter', expectReply: true,
    body: '질문', t: iso(2)};
  for (const failing of [false, true]) {
    const mails = [];
    const run = await watch({until: 14, before: [letter], list: minute => (failing && minute >= 1 && minute < 5 ? FAIL['권한 오류'] : ok),
      options: {startReportGraceMs: 2 * MINUTE, mailUnreadGraceMs: 2 * MINUTE,
        readCards: () => WORKERS.map(role => ({id: `task-${role}`, key: `fixture/task-${role}`, role, status: 'assigned',
          workType: 'execution', at: iso(0)})),
        sendMailReminder: role => { mails.push(role);return {}; }}});
    const reports = run.rows.filter(e => e.kind === 'alert' && e.alertKind === '시작보고누락' && !e.resolved);
    assert.ok(reports.length > 0, `읽히는 순회에는 시작 보고 누락이 나간다 (실패 구간 ${failing})`);
    assert.ok(mails.length > 0, '읽히는 순회에는 우편 안내가 나간다');
    if (failing) {
      assert.ok(reports.every(e => e.minute >= 5), '실패 순회에는 내지 않는다');
      assert.ok(run.rows.filter(e => e.kind.startsWith('watch-mail')).every(e => e.minute >= 5));
      assert.deepEqual([...new Set(run.sent.filter(e => e.minute < 5).map(e => /모름 세션 목록/.test(e.message)))], [true],
        '실패 순회에 나간 것은 세션 목록 경보뿐이다');
    }
  }
});

test('세션 목록 경보는 원장 읽기 실패와 같은 받는 사람에게 간다', () => {
  const to = (id, live) => explainAlertRoute({id, kind: '모름', level: 'AMBER'}, new Map(), live, BOSS, new Map());
  for (const live of [null, new Set([`kadan-${BOSS}`]), new Set()]) {
    assert.deepEqual(to(UNREADABLE, live), to('ledger:unreadable', live));
  }
});

// 1라운드 검수 1442fee1-1: 처음 열린 순회에 받는 창이 잠깐 막히면 장애 내내 다시 보내지 않고 미전달로 닫혔다.
// 막힌 분(blocked)에 보내면 입력 보호로 미뤄진다. attempts는 보내 본 분, delivered는 실제로 들어간 분이다.
function blockedSender(blocked, pattern) {
  let minute = 0;
  const attempts = [], delivered = [];
  return {attempts, delivered, at: value => { minute = value; }, sendAlert: (role, message) => {
    if (!pattern.test(message)) return;
    attempts.push(minute);
    if (blocked(minute)) {
      throw Object.assign(new Error('사람이 입력 중'), {code: 'KADAN_HUMAN_ACTIVE', delivery: 'not-sent'});
    }
    delivered.push(minute);
  }};
}
const down = (from, to) => minute => (minute >= from && minute <= to ? FAIL['권한 오류'] : ok);
const rowsOf = (run, id) => run.rows.filter(e => e.kind === 'alert' && e.id === id)
  .map(e => [e.minute, e.resolved ? '해소' : e.held ? '보류' : e.delivered ? '전달' : '기록']);

test('보류된 세션 목록 경보는 조회 실패가 이어지는 다음 순회에 다시 보낸다', async () => {
  const sender = blockedSender(minute => minute === 3, /모름 세션 목록/);
  const run = await watch({until: 10, options: {sendAlert: sender.sendAlert},
    list: minute => { sender.at(minute);return down(1, 7)(minute); }});
  assert.deepEqual([sender.attempts, sender.delivered], [[3, 4], [4]], '한 번 들어간 뒤에는 다시 보내지 않는다');
  assert.deepEqual(rowsOf(run, UNREADABLE), [[3, '보류'], [4, '기록'], [4, '전달'], [8, '해소']]);
});

test('보류된 세션 목록 경보는 원장까지 못 읽는 순회를 건너뛰고 그다음에 다시 보낸다', async () => {
  const sender = blockedSender(minute => minute === 3, /모름 세션 목록/);
  const run = await watch({until: 10, options: {sendAlert: sender.sendAlert},
    // 원장을 못 읽은 순회에는 세션 목록을 보지 않으므로 시각은 원장 읽기에서 잡는다.
    ledger: minute => { sender.at(minute);return minute !== 4; }, list: down(1, 7)});
  assert.deepEqual([sender.attempts, sender.delivered], [[3, 5], [5]]);
  assert.deepEqual([run.opened('ledger:unreadable'), run.closed('ledger:unreadable')], [[4], [5]], '원장 경보는 그대로다');
  assert.deepEqual(run.closed(UNREADABLE), [8]);
});

test('끝까지 막혀 있던 세션 목록 경보는 읽히면 닫히고, 그 뒤에 늦게 보내지 않는다', async () => {
  const sender = blockedSender(minute => minute <= 7, /모름 세션 목록/);
  const run = await watch({until: 11, options: {sendAlert: sender.sendAlert},
    list: minute => { sender.at(minute);return down(1, 7)(minute); }});
  assert.deepEqual([sender.attempts, sender.delivered], [[3, 4, 5, 6, 7], []]);
  assert.deepEqual(run.closed(UNREADABLE), [8]);
});

test('보류된 채 감시기를 다시 켜도 조회 실패가 이어지면 세션 목록 경보를 다시 보낸다', async () => {
  const before = [{kind: 'alert', id: UNREADABLE, alertKind: '모름', level: 'AMBER', held: true, delivered: false,
    recipient: BOSS, t: iso(0)}];
  const sender = blockedSender(() => false, /모름 세션 목록/);
  const run = await watch({until: 6, before, options: {sendAlert: sender.sendAlert},
    list: minute => { sender.at(minute);return down(0, 3)(minute); }});
  assert.deepEqual([sender.delivered, run.closed(UNREADABLE)], [[0], [4]]);
});

test('조회 실패가 이어져도 막힌 창은 보내기 전에 확인해 원장 줄을 늘리지 않고, 풀린 순회에 보낸다', async () => {
  const sender = blockedSender(minute => minute <= 5, /모름 세션 목록/), checks = [];
  let minute = 0;
  const run = await watch({until: 10, list: now => { minute = now;sender.at(now);return down(1, 7)(now); },
    options: {sendAlert: sender.sendAlert, alertHold: role => {
      checks.push([minute, role]);
      return minute <= 5 ? {code: 'KADAN_HUMAN_ACTIVE', message: '사람이 입력 중'} : null;
    }}});
  // 재전송 전 확인과 'tmux 전체 실패' 확인(KDN-TODO-1016)이 순회당 한 번의 답을 같이 쓴다. 읽히는 순회(8분~)에는 부르지 않는다.
  assert.deepEqual(checks, [1, 2, 3, 4, 5, 6, 7].map(at => [at, BOSS]));
  assert.deepEqual([sender.attempts, sender.delivered], [[3, 6], [6]]);
  assert.deepEqual(rowsOf(run, UNREADABLE), [[3, '보류'], [6, '기록'], [6, '전달'], [8, '해소']]);
});

test('tmux가 통째로 실패해도 감시기의 창 확인은 던지지 않고 보류로 답한다', () => {
  const run = () => { throw new Error('tmux 실패(시험)'); };
  const selectedFloor = {name: 'tmux', read: () => '작업 중',
    notificationHold: (session, guard) => notificationHold(session, guard, {run})};
  const held = watchAlertHold(BOSS, {selectedFloor, readStart: () => null, readTrust: () => ''});
  assert.equal(held.code, 'KADAN_PANE_MODE_UNKNOWN');
  assert.equal(watchAlertHold(BOSS, {selectedFloor: {...selectedFloor, notificationHold: run}, readStart: () => null,
    readTrust: () => ''}), null);
});

test('보류된 카드 읽기 실패 경보도 카드를 못 읽는 다음 순회에 다시 보낸다', async () => {
  const sender = blockedSender(minute => minute === 2, /모름/);
  let minute = 0;
  const run = await watch({until: 7, options: {sendAlert: sender.sendAlert,
    readCards: () => { if (minute >= 2 && minute <= 4) throw new Error('카드 읽기 실패(시험)');return []; }},
  ledger: now => { minute = now;sender.at(now);return true; }});
  assert.deepEqual([sender.attempts, sender.delivered], [[2, 3], [3]]);
  assert.deepEqual(run.closed('cards:unreadable'), [5]);
});

test('조회 실패 순회에 보류된 역할 경보는 다시 보내지 않고, 읽히는 순회에 보낸다', async () => {
  const gone = {...ok, stdout: ok.stdout.split('\n').slice(0, 2).join('\n')};
  const sender = blockedSender(minute => minute === 2, /x-작업자2/);
  await watch({until: 9, options: {sendAlert: sender.sendAlert},
    list: minute => { sender.at(minute);return minute < 2 ? ok : minute <= 5 && minute >= 3 ? FAIL['권한 오류'] : gone; }});
  assert.deepEqual([sender.attempts, sender.delivered], [[2, 6], [6]]);
});

// 1라운드 검수 1442fee1-2: 실패 순회마다 놀고 있음 판정이 원장을 통째로 읽고 결과를 버렸다(원장이 10배면 그 읽기도 10배).
for (const what of ['세션 목록', '카드']) {
  test(`${what} 조회 실패 순회에도 원장을 따로 읽지 않는다`, async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-session-scan-'));
    createDatabase(home);writeStorageMarker(home, 'sqlite');
    for (const [i, role] of ROLES.entries()) {
      appendLedger({kind: 'start', role, session: `kadan-${role}`, panePid: i + 1, t: iso(0)}, home);
    }
    const cards = [], reader = createWatchMailReader(home, null, {readCards: () => cards, readWorks: () => []});
    const opens = [], failing = now => now >= 2 && now <= 5;
    let minute = 0, mark = watchLedgerQueryStats.opens;
    const controller = new AbortController();
    await watch({options: {
      readEntries: reader.readEntries, projectEntries: reader.project,
      readCards: () => { if (what === '카드' && failing(minute)) throw new Error('카드 읽기 실패(시험)');return cards; },
      floor: {name: 'tmux', read: () => '작업 중', alive: () => true, list: options => tmuxFloor.list({...options,
        run: () => (what === '세션 목록' && failing(minute) ? FAIL['권한 오류'] : ok)})},
      record: e => appendLedger({...e, t: iso(minute)}, home), now: () => minute * MINUTE, signal: controller.signal,
      sleep: async () => {
        opens.push(watchLedgerQueryStats.opens - mark);mark = watchLedgerQueryStats.opens;
        if (++minute >= 8) controller.abort();
      }}});
    assert.deepEqual(opens.slice(1), [0, 0, 0, 0, 0, 0, 0]);
  });
}

// 1라운드 검수 1442fee1-3
test('tmux 실패 이유 한 줄은 오류 글·실행 오류·신호·종료 코드 순으로 고른다', () => {
  const why = result => {
    try { tmuxFloor.list({strict: true, run: () => ({stdout: '', stderr: '', ...result})}); }
    catch (error) { return [error.why, error.serverAbsent]; }
    return null;
  };
  assert.deepEqual(why({status: null, signal: 'SIGKILL'}), ['신호 SIGKILL로 끝남', false]);
  assert.deepEqual(why({status: 1}), ['종료 코드 1', false]);
  assert.deepEqual(why({status: null, signal: 'SIGTERM', error: new Error('spawnSync tmux ETIMEDOUT')}),
    ['spawnSync tmux ETIMEDOUT', false]);
  assert.deepEqual(why({status: 1, stderr: 'boom\n둘째 줄'}), ['boom', false]);
});

// 1라운드 검수 4509f7a8-1: 순회 첫 목록은 읽혔는데 전송 직전 다시 읽을 때만 실패하는 경우.
test('429 재개 직전 확인에서 세션 목록을 못 읽으면 보내지 않고 다시 예약하며, 3번 이어지면 멈추고 알린다', async () => {
  const run = async broken => {
    let at = -1, calls = 0, failures = 0;
    return watch({until: 12, screen: session => (session === `kadan-${WORKERS[0]}` ? SCREEN_429 : '작업 중'),
      list: minute => {
        if (minute !== at) { at = minute;calls = 0; }
        if (++calls === 1 || failures >= broken) return ok;
        failures++;
        return FAIL['권한 오류'];
      }});
  };
  const steps = result => result.rows.filter(e => e.kind === 'rate-limit-retry').map(e => e.reason ?? e.action);
  const failed = ['scheduled', 'pre-send-check-failed'];
  const once = await run(1);
  assert.deepEqual(steps(once), [...failed, 'scheduled', 'attempt'], '한 번 실패는 횟수를 쓰지 않고 다시 예약한다');
  assert.equal(once.resumes.length, 1);
  const always = await run(Infinity);
  assert.deepEqual(steps(always), [...failed, ...failed, ...failed]);
  assert.equal(always.resumes.length, 0);
  assert.deepEqual(always.sent.map(e => /재개 직전 확인 3회 실패/.test(e.message)), [true]);
});

// KDN-TODO-1016: tmux가 통째로 실패하면 역할 창으로는 알릴 길이 없다. 목록과 받는 창 확인이 함께 10분 실패하면 사용자에게 한 번 알린다.
// 전송·창 확인은 실제 감시기 코드(createWatchSenders)이고, tmux의 답만 가짜다. 맥 알림은 가짜 spawn이 받는다.
const TMUX_DOWN = 'tmux 조회가 10분째 실패 중입니다 — 감시기가 역할 상태를 읽지 못하고 있습니다. 확인: kadan doctor';
const span = (from, to) => minute => minute >= from && minute <= to;
async function outage({until = 30, listDown = span(1, 99), windowDown = listDown, typing = () => false, popupFails = () => false,
  tracker = null, bossProfile, ...rest}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-tmux-down-'));
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  let minute = 0;
  const popups = [], typed = [], starts = ROLES.map((role, i) => ({kind: 'start', role, session: `kadan-${role}`, panePid: i + 1, t: iso(0),
    ...(role === BOSS && bossProfile ? {roleProfile: bossProfile} : {})}));
  const pid = session => String(ROLES.indexOf(session.slice(6)) + 1);
  const tmuxAnswer = args => {
    if (windowDown(minute)) throw new Error('tmux 실패(시험)');
    if (args[0] === 'list-clients') return typing(minute) ? `1 ${Math.floor(Date.now() / 1000)}\n` : '';
    return args.includes('#{pane_in_mode}') ? '0\n' : '';
  };
  const selectedFloor = {name: 'tmux', read: () => (windowDown(minute) ? null : '작업 중'), alive: () => !windowDown(minute),
    pid: session => (windowDown(minute) ? null : pid(session)),
    notificationHold: (session, guard) => notificationHold(session, guard, {run: tmuxAnswer}),
    send: (session, body) => { typed.push([minute, session, body.split('\n')[0]]);return {}; }};
  const senders = createWatchSenders(() => starts, {selectedFloor, home, tracker, readTrust: () => tmuxAnswer(['capture-pane'])});
  const run = await watch({until, ...rest, list: now => { minute = now;return listDown(now) ? FAIL['권한 오류'] : ok; },
    options: {home, ...(tracker ? {holdTracker: tracker} : {}), sendAlert: (role, message) => senders.sendAlert(role, message), alertHold: senders.alertHold,
      spawn: (bin, args = []) => {
        if (!/osascript/.test(bin)) return {status: 0, stdout: ''};
        const text = JSON.parse(args[1].match(/^display notification (".*") with title/su)[1]);
        popups.push([minute, text]);
        return {status: popupFails(minute) ? 1 : 0, stdout: ''};
      }, ...rest.options}});
  return {...run, home, popups, typed, told: popups.filter(([, text]) => text === TMUX_DOWN).map(([at]) => at)};
}

test('목록과 받는 창 확인이 함께 10분 실패하면 사용자에게 정해진 글을 한 번만 알리고, 복구는 알리지 않는다', async () => {
  const run = await outage({until: 45, listDown: span(1, 40)});
  assert.deepEqual(run.told, [11], '1분에 시작한 장애는 11분에 한 번');
  assert.deepEqual(run.popups.filter(([at]) => at > 11), [], '그 뒤로도, 풀린 뒤에도 알림이 없다');
  assert.deepEqual(run.typed, [], '장애 내내 역할 창에는 아무것도 들어가지 않는다');
  assert.deepEqual([run.opened(UNREADABLE)[0], run.closed(UNREADABLE)], [3, [41]], '기존 경보의 열림·닫힘은 그대로다');
  const short = await outage({until: 20, listDown: span(1, 10)});
  assert.deepEqual(short.told, [], '10분이 되기 전에 풀리면 알리지 않는다');
});

test('보류로 막힌 경보도 같다: 창 확인이 보류 사유로 답하는 장애', async () => {
  const hold = {code: 'KADAN_PANE_MODE_UNKNOWN', message: '기록보기 모드 조회 실패'};
  const run = await outage({options: {alertHold: () => hold,
    sendAlert: () => { throw Object.assign(new Error(hold.message), {code: hold.code, delivery: 'not-sent'}); }}});
  assert.deepEqual(run.told, [11]);
  assert.deepEqual(run.rows.filter(e => e.id === UNREADABLE).map(e => [e.minute, e.recipient, e.held === true]),
    [[3, BOSS, true], [11, '@user', false]], '알림 뒤에 같은 보류 줄이 또 쌓이지 않는다');
});

test('중간에 목록이든 받는 창이든 한 번 읽히면 0부터 다시 센다', async () => {
  const except = (at, down) => minute => down(minute) && minute !== at;
  assert.deepEqual((await outage({until: 25, listDown: except(8, span(1, 99)), windowDown: span(1, 99)})).told, [19], '목록');
  assert.deepEqual((await outage({until: 25, listDown: span(1, 99), windowDown: except(8, span(1, 99))})).told, [19], '받는 창');
  assert.deepEqual((await outage({until: 45, listDown: except(20, span(1, 99)), windowDown: span(1, 99)})).told, [11, 31],
    '풀렸다 다시 10분 이어지면 새 장애다');
});

test('받는 창이 답하면 목록만 실패해도 알리지 않는다', async () => {
  const none = () => false;
  assert.deepEqual((await outage({windowDown: none})).told, [], '창이 비어 있다');
  assert.deepEqual((await outage({windowDown: none, typing: () => true})).told, [], '사람이 입력 중이라 보류된다');
});

test('맥이 잠든 시간과 원장을 못 읽은 순회는 세지 않는다', async () => {
  const slept = await outage({clock: minute => (minute + (minute >= 5 ? 60 : 0)) * MINUTE});
  assert.deepEqual(slept.told, [12], '잠든 순회 한 번만큼 늦다');
  const blind = await outage({ledger: minute => minute !== 5});
  assert.deepEqual(blind.told, [12]);
});

test('감시기를 다시 켜도 같은 장애로 두 번 알리지 않고, 풀렸다 다시 난 장애는 알린다', async () => {
  for (const held of [false, true]) {
    const hold = {code: 'KADAN_PANE_MODE_UNKNOWN', message: '기록보기 모드 조회 실패'};
    const options = held ? {alertHold: () => hold,
      sendAlert: () => { throw Object.assign(new Error(hold.message), {code: hold.code, delivery: 'not-sent'}); }} : {};
    const rows = run => run.rows.filter(e => e.kind === 'alert').map(({minute, ...e}) => ({...e, t: iso(0)}));
    const first = await outage({until: 14, options});
    assert.deepEqual(first.told, [11]);
    const second = await outage({until: 25, listDown: () => true, before: rows(first), options});
    assert.deepEqual(second.told, [], `한 번 다시 켬(보류 ${held})`);
    const before = [...rows(first), ...rows(second)];
    assert.deepEqual((await outage({until: 25, listDown: () => true, before, options})).told, [], '두 번 다시 켬');
    assert.deepEqual((await outage({until: 25, listDown: span(3, 99), before, options})).told, [13], '풀린 뒤 새 장애');
  }
});

test('사용자 알림이 실패하면 다음 순회에 다시 시도하고, 원장에는 전달된 한 줄만 기존 칸으로 남는다', async () => {
  const run = await outage({popupFails: minute => minute === 11 || minute === 12});
  assert.deepEqual(run.told, [11, 12, 13]);
  const user = run.rows.filter(e => e.id === UNREADABLE && e.recipient === '@user');
  assert.deepEqual(user.map(e => [e.minute, e.delivered]), [[13, true]]);
  // 3분의 사본은 원래 있던 '전달실패' 상신의 것이다(첫 전송이 '세션 없음'으로 끝나 상위인 사용자에게 간다).
  const mailbox = new Mailbox(run.home, SECRETARY);
  const copies = mailbox.list({all: true}).map(letter => mailbox.read(letter.mailId).body)
    .map(body => (body.includes(TMUX_DOWN) ? 'tmux 전체 실패' : /전달실패 모름 세션 목록/u.test(body) ? '전달실패' : body));
  assert.deepEqual(copies.sort(), ['tmux 전체 실패', '전달실패'], '못 나간 11·12분에는 비서 사본이 없다');
  const known = new Set(['kind', 'id', 'alertKind', 'level', 'role', 'session', 'taskId', 'recipient', 'route', 'delivered', 'held',
    'heldCode', 'by', 'resolved', 't', 'minute']);
  for (const row of run.rows.filter(e => e.id === UNREADABLE)) assert.deepEqual(Object.keys(row).filter(key => !known.has(key)), []);
});

// 1라운드 검수 지적 4건(620a0a44-1·2·3, 508e3df7-1)의 회귀 시험.
const carried = run => run.rows.filter(e => e.kind === 'alert').map(({minute, ...e}) => ({...e, t: iso(0)}));
const tmuxFails = () => { throw new Error('tmux 실패(시험)'); };
function forcedTracker() {
  const tracker = new NotifyHoldTracker();
  for (let i = 0; i < NOTIFY_FORCE_AT; i++) {
    tracker.beginCycle();
    tracker.held(BOSS, {code: 'KADAN_HUMAN_ACTIVE', message: '사람이 입력 중'});
    tracker.endCycle(i * MINUTE);
  }
  assert.equal(tracker.forced(BOSS), true);
  return tracker;
}

test('강제 차례에 든 슈퍼감독 창도 tmux가 통째로 실패하면 창 확인 실패로 답하고, 10분 알림이 나간다', async () => {
  for (const bossProfile of ['super', undefined]) {
    const hold = (run, tracker = forcedTracker()) => watchAlertHold(BOSS, {tracker, readTrust: () => '',
      readStart: () => ({roleProfile: bossProfile}), selectedFloor: {name: 'tmux', read: () => '작업 중',
        notificationHold: (session, guard) => notificationHold(session, guard, {run})}});
    assert.equal(hold(tmuxFails)?.code, 'KADAN_PANE_MODE_UNKNOWN', `${bossProfile}`);
    const run = await outage({until: 20, listDown: () => true, tracker: forcedTracker(), bossProfile});
    assert.deepEqual(run.told, [10], `${bossProfile}`);
  }
});

test('강제 차례의 다른 답은 그대로다: 사람 입력은 보류, 창은 읽히는데 입력 시각만 못 읽으면 보류가 아니다', () => {
  const floorWith = run => ({name: 'tmux', read: () => '작업 중',
    notificationHold: (session, guard) => notificationHold(session, guard, {run})});
  const options = run => ({tracker: forcedTracker(), readTrust: () => '', readStart: () => ({roleProfile: 'super'}),
    selectedFloor: floorWith(run)});
  const answer = clients => args => (args[0] === 'list-clients' ? clients() : args.includes('#{pane_in_mode}') ? '0\n' : '');
  const typing = answer(() => `1 ${Math.floor(Date.now() / 1000)}\n`);
  assert.equal(watchAlertHold(BOSS, options(typing)).code, 'KADAN_HUMAN_ACTIVE');
  assert.equal(watchAlertHold(BOSS, options(answer(() => ''))), null, '비어 있는 창은 강제로 넣는다');
  assert.equal(watchAlertHold(BOSS, options(answer(tmuxFails))), null);
  assert.equal(watchWindowHold(BOSS, options(answer(tmuxFails))).code, 'KADAN_NOTIFY_CHECK_FAILED', '우편 쪽 답은 예전과 같다');
});

test('순회 간격이 길어 3순회 전에 알린 장애도, 목록이 읽히면 닫히고 다음 장애를 다시 알린다', async () => {
  const slow = {intervalMs: 10 * MINUTE}, clock = cycle => cycle * 10 * MINUTE;
  const two = minute => span(1, 2)(minute) || span(6, 7)(minute);
  const run = await outage({until: 10, listDown: two, clock, options: slow});
  assert.deepEqual([run.told, run.closed(UNREADABLE)], [[2, 7], [3, 8]]);
  const seeded = seedAlertState(run.rows);
  assert.deepEqual([seeded.active.filter(a => a.id === UNREADABLE), [...seeded.toldUser]], [[], []]);
  assert.deepEqual(run.typed, [], '복구를 알리지 않는다');
  const again = await outage({until: 10, listDown: span(1, 2), clock, options: slow, before: carried(run)});
  assert.deepEqual(again.told, [2], '다시 켠 뒤의 새 장애도 알린다');
  const three = await outage({until: 8, listDown: span(1, 3), clock, options: slow});
  assert.deepEqual([three.told, three.closed(UNREADABLE)], [[2], [4]], '3순회를 채운 장애는 한 번만 닫힌다');
});

test('보류 중 알림 직후에 다시 켜도 보류를 이어받아, 받는 창이 먼저 풀리면 원래 경보를 보낸다', async () => {
  const hold = {code: 'KADAN_PANE_MODE_UNKNOWN', message: '기록보기 모드 조회 실패'};
  const first = await outage({until: 12, options: {alertHold: () => hold,
    sendAlert: () => { throw Object.assign(new Error(hold.message), {code: hold.code, delivery: 'not-sent'}); }}});
  assert.deepEqual([first.told, first.rows.findLast(e => e.id === UNREADABLE).recipient], [[11], '@user']);
  const seeded = seedAlertState(carried(first));
  assert.equal(seeded.active.find(a => a.id === UNREADABLE).held, true);
  assert.deepEqual([...seeded.held], [[UNREADABLE, {recipient: BOSS, code: hold.code}]]);
  assert.deepEqual([...seeded.toldUser], [UNREADABLE]);
  const second = await outage({until: 8, listDown: () => true, windowDown: span(0, 2), before: carried(first)});
  assert.deepEqual(second.typed.map(([at, session]) => [at, session]), [[3, `kadan-${BOSS}`]]);
  assert.deepEqual(second.rows.filter(e => e.id === UNREADABLE && e.delivered).map(e => [e.minute, e.recipient]), [[3, BOSS]],
    '들어간 글은 원래 세션 목록 경보다');
  assert.deepEqual(second.told, []);
});

test('재시작이 이어받는 "이미 알림"은 tmux 전체 실패 줄뿐이다: 다른 길로 간 사용자 경보는 세지 않는다', async () => {
  const row = (basis, more = {}) => ({kind: 'alert', id: UNREADABLE, alertKind: '모름', level: 'AMBER', delivered: true,
    recipient: '@user', route: {recipient: '@user', basis}, t: iso(0), ...more});
  const told = (...rows) => [...seedAlertState(rows).toldUser];
  assert.deepEqual(told(row('parent')), []);
  assert.deepEqual(told({...row('parent'), route: undefined}), []);
  assert.deepEqual(told(row('tmux-down')), [UNREADABLE]);
  assert.deepEqual(told(row('tmux-down'), row('parent')), [UNREADABLE]);
  assert.deepEqual(told(row('tmux-down'), row('tmux-down', {delivered: false, resolved: true})), []);
  const run = await outage({until: 14, listDown: () => true, before: [row('parent')]});
  assert.deepEqual(run.told, [10]);
});
