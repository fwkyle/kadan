// 멈춤만 알리기: 판정 표, 초기화 시각, 이어받기, 읽기 실패, 문구, 읽기 전용 명령, 시드 고정 생성기 불변식.
// 화면은 기존 고정 화면과 합성 화면만 쓴다. 역할·레포 이름은 가짜이고 알림은 받은 글을 모으는 가짜 함수다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {setImmediate} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {rng} from './helpers/history-generator.mjs';
import * as auto from './fixtures/auto-continue-screens.mjs';
import {ACCOUNT_A, genericDialog} from './fixtures/choice-dialog-screens.mjs';
import {createStoppedWatch, staleAfterSec, MAX_UNREADABLE_CARRY_CYCLES, REALERT_EVERY_MS, STOPPED_AFTER_MS,
  WAKE_GRACE_SEC} from '../src/watch-stopped.mjs';
import {readAwakeMs} from '../src/awake-clock.mjs';
import {classifyScreen} from '../src/watch-stopped-judge.mjs';
import {findReset, parseReset, pinReset} from '../src/watch-stopped-reset.mjs';
import {durationText, itemText, noticeText, safeName} from '../src/watch-stopped-text.mjs';
import {STATE_FILE, STATUS_FILE} from '../src/watch-stopped-store.mjs';
import {cmdStopped, STOPPED_USAGE} from '../src/commands/stopped.mjs';
import {CardStore} from '../src/card-store.mjs';
import {createWatchSenders} from '../src/commands/watch.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {createDatabase, storagePath, storageVersion, writeStorageMarker} from '../src/storage.mjs';
import {systemNotify} from '../src/user-notify.mjs';
import {watchLedgerQueryStats} from '../src/watch-ledger-query.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {cycleReads} from '../src/watch-reads.mjs';
import {runWatch} from '../src/watch-runner.mjs';
import {createWatchStoreReaders} from '../src/watch-store-cache.mjs';

const MIN = 60_000, HOUR = 60 * MIN, T0 = Date.UTC(2026, 10, 17, 3, 0, 0); // 한국 시각 12:00
const ZONE = 'Asia/Seoul';
const TOP = 'demo-슈퍼감독', BOSS = 'demo-가-감독', MAKER = 'demo-가-작업자', CHECKER = 'demo-가-검수자';
const OTHER_TOP = 'rottie-슈퍼감독', OTHER_BOSS = 'rottie-나-감독';
const PARENTS = new Map([[TOP, '비서'], [BOSS, TOP], [MAKER, BOSS], [CHECKER, BOSS], ['비서', '@user'],
  [OTHER_TOP, '@user'], [OTHER_BOSS, OTHER_TOP]]);
const at = ms => new Date(ms).toISOString();
const session = role => `kadan-${role}`;

const FOOT = '  ~/Dev/demo[main]';
const claude = (...body) => auto.screen(auto.TOOL, ...body, '', auto.composer(' ', FOOT));
const IDLE = claude(auto.DONE);
const working = sec => claude(auto.WORKING_LINE.replace('32s', `${sec}s`));
const limit = (when = 'resets 3pm (Asia/Seoul)') => claude(`You've hit your session limit · ${when}`);
// 오류 줄 바로 위가 응답 글이면 기존 판정기는 인용으로 본다. 도구 출력 아래에 뜬 오류 모양을 쓴다.
const codex = line => `  └ 이전 도구 출력\n\n${line}\n\n› Ask Codex to do anything\n`;
const LOGIN = claude(auto.STOP_LOGIN), RESUME_FAILED = claude(auto.STOP_AUTO);
const NO_KEY = codex('■ No API key'), TOKEN = codex('■ authentication failed');
const BROKEN = codex('■ stream disconnected before completion');

const work = (key, owner, extra = {}) =>
  ({key, status: 'open', owner, revision: 1, at: at(T0), executions: [], ...extra});
const card = (key, role, extra = {}) => ({key, id: key.split('/')[1], role, status: 'assigned', revision: 1,
  at: at(T0), ...extra});
const letter = (mailId, role, extra = {}) =>
  ({mailId, role, currentRecipient: role, read: false, t: at(T0), ...extra});

function memoryStore() {
  const box = {state: null, status: null, saves: 0};
  return {box, load: () => box.state === null ? null : JSON.parse(box.state),
    save(state, status) { box.state = JSON.stringify(state); box.status = status; box.saves++; }};
}

// 순회를 손으로 돌리는 틀. 화면은 역할 → 글자이고 값이 undefined면 켜져 있지 않은 역할이다.
// 원장 손잡이 자리에는 건드리면 던지는 물건을 넣는다: 이 모듈이 원장을 읽지 않는다는 증거다.
function rig({screens = {}, works = [], cards = [], letters = [], waits = [], store = memoryStore(), ...rest} = {}) {
  const r = {now: T0, sent: [], results: [], store, extra: rest,
    data: {screens, works, cards, letters, waits}};
  const open = () => createStoppedWatch({home: 'unused', store, timeZone: ZONE, env: {},
    notify: message => { r.sent.push({at: r.now, message}); return null; }});
  let watch = open();
  r.restart = () => { watch = open(); };
  r.tick = (minutes = 1, more = {}) => {
    r.now += minutes * MIN;
    const observations = new Map(Object.entries(r.data.screens).filter(([, s]) => s !== undefined)
      .map(([role, screen]) => [session(role), {role, alive: true, screen, startedAt: at(T0 - HOUR)}]));
    const input = {now: r.now, parents: PARENTS, observations, works: r.data.works, cards: r.data.cards,
      letters: r.data.letters, waits: r.data.waits, ...r.extra, ...more};
    Object.defineProperty(input, 'entries', {get() { throw new Error('원장을 읽으면 안 된다'); }});
    const result = watch.tick(input);
    r.results.push(result);
    return result;
  };
  r.run = (count, more) => { for (let i = 0; i < count; i++) r.tick(1, more); return r.items(); };
  r.items = () => r.results.at(-1).status.items;
  // role의 일하는 시계가 매 순회 움직이는 동안 count번 돈다.
  r.sec = 1;
  r.busy = (role, count) => {
    for (let i = 0; i < count; i++) { r.data.screens[role] = working(++r.sec); r.tick(); }
    return r.items();
  };
  return r;
}
// 일은 남았는데 켜진 역할이 하나도 없는 레포 한 순회.
const deadRepo = now => ({now, parents: PARENTS, observations: new Map(), letters: [], waits: [],
  ...running('demo/exec-a', MAKER)});
const running = (key, role, workKey = 'demo/work-a', owner = BOSS) => ({
  works: [work(workKey, owner, {executions: [{key}]})], cards: [card(key, role)]});

test('상수: 30분·2시간·잠에서 깬 뒤 180초·미판독 2회, 오래됨 기준은 순회 간격에 맞춘다', () => {
  assert.deepEqual([STOPPED_AFTER_MS, REALERT_EVERY_MS, WAKE_GRACE_SEC, MAX_UNREADABLE_CARRY_CYCLES],
    [30 * MIN, 2 * HOUR, 180, 2]);
  assert.equal(staleAfterSec(60_000), 600);
  assert.equal(staleAfterSec(120_000), 1200);
});

test('화면 분류: 한도·로그인·계정 두 갈래·오류·모름', () => {
  const reason = (screen, options) => classifyScreen(screen, options)?.reason ?? null;
  assert.equal(reason(limit()), 'usage-limit');
  assert.equal(reason(codex("■ You've hit your usage limit. Try again at Nov 20th, 2026 3:00 PM.")), 'usage-limit');
  assert.equal(reason(LOGIN), 'login');
  assert.deepEqual(classifyScreen(ACCOUNT_A), {reason: 'account', detail: 'dialog'});
  for (const screen of [NO_KEY, TOKEN, RESUME_FAILED]) {
    assert.deepEqual(classifyScreen(screen), {reason: 'account', detail: 'unclear'});
  }
  assert.equal(reason(BROKEN), 'api-error');
  assert.equal(reason(genericDialog()), 'unknown');
  assert.equal(reason(IDLE), null);
  assert.equal(reason(null), null);
  for (const screen of [BROKEN, RESUME_FAILED]) {
    assert.equal(reason(screen, {recovering: true}), null, '감시기가 이어 주는 중이면 멈춤이 아니다');
  }
});

test('초기화 시각: Claude·Codex·agy·Retry-After를 UTC로 읽고, 모르면 null', () => {
  const read = (text, options = {}) => {
    const found = parseReset(text, {now: T0, timeZone: ZONE, ...options});
    return found && at(found.at);
  };
  assert.equal(read("You've hit your session limit · resets 3pm (Asia/Seoul)"), '2026-11-17T06:00:00.000Z');
  assert.equal(read('resets 3pm (America/New_York)'), '2026-11-17T20:00:00.000Z');
  assert.equal(read('resets Nov 17 at 4pm (Asia/Seoul)'), '2026-11-17T07:00:00.000Z');
  assert.equal(read('⚠ Usage limit reached · limit resets 2:30pm'), '2026-11-17T05:30:00.000Z');
  assert.equal(read('Continuing automatically at 2:30pm · Esc to cancel'), '2026-11-17T05:30:00.000Z');
  assert.equal(read('resets 2am'), '2026-11-17T17:00:00.000Z', '이미 지난 시각은 다음 날');
  assert.equal(read('resets 11:55am'), '2026-11-17T02:55:00.000Z', '방금 지난 시각은 오늘');
  assert.equal(read('resets Jan 2 at 9am', {now: Date.UTC(2026, 11, 30)}), '2027-01-02T00:00:00.000Z', '해를 넘김');
  assert.equal(read('Try again at Nov 20th, 2026 3:00 PM.'), '2026-11-20T06:00:00.000Z');
  assert.equal(read('try again in 1 day 2 hours 5 minutes'), at(T0 + 26 * HOUR + 5 * MIN));
  assert.equal(read('⚠ Individual quota reached. Resets in 1h15m59s.'), at(T0 + 75 * MIN + 59_000));
  assert.equal(read('Retry-After: 120'), at(T0 + 2 * MIN));
  assert.equal(read('Retry-After: Tue, 17 Nov 2026 05:00:00 GMT'), '2026-11-17T05:00:00.000Z');
  const unreadable = ["You've hit your usage limit.", 'resets 3', 'resets 25:00', 'resets Feb 31 at 3pm',
    'resets 13pm'];
  for (const text of unreadable) assert.equal(read(text), null, text);
  const split = claude("⎿  You've hit your session limit", '   resets 3pm (Asia/Seoul)');
  assert.equal(at(findReset(split, "⎿  You've hit your session limit", {now: T0, timeZone: ZONE}).at),
    '2026-11-17T06:00:00.000Z', '다음 줄에 적힌 시각');
});

test('초기화 시각: 한 줄에 여럿이면 첫 resets 뒤만 읽고, 그 자리를 못 읽으면 모름이다', () => {
  const read = text => {
    const found = parseReset(text, {now: T0, timeZone: ZONE});
    return found && at(found.at);
  };
  const three = '2026-11-17T06:00:00.000Z';
  for (const text of [
    "You've hit your session limit · resets 3pm (Asia/Seoul) You've hit your weekly limit · resets Nov 20 at 9am",
    'Usage limit reached · continuing automatically at 2:30pm · limit resets 3pm',
    "You've hit your session limit · resets 3pm (Asia/Seoul) Usage limit reached · continuing automatically at 5pm",
    'Retry-After: 120 · resets 3pm', 'try again at 5pm · resets 3pm']) assert.equal(read(text), three, text);
  assert.equal(read('Individual quota reached. Resets in 1h0m. resets 9pm'), at(T0 + HOUR));
  for (const text of ['resets soon · resets 5pm', 'resets soon · continuing automatically at 5pm',
    'resets · Resets in 1h0m.', 'resets later. Retry-After: 120']) assert.equal(read(text), null, text);
  assert.equal(read('Usage limit reached · continuing automatically at 2:30pm'), '2026-11-17T05:30:00.000Z',
    'resets가 없을 때만 자동 계속 시각을 쓴다');
});

// Claude Code 2.1.357부터 알림 줄 머리표가 `∷`이고 창이 좁으면 접힌다. 읽는 규칙은 기존 판독기의 것이다.
test('새 알림 머리표와 접힌 줄: 한도·로그인 시간 초과·자동 계속 멈춤을 읽고 첫 resets 시각을 낸다', () => {
  const limits = {
    '한 줄': ["∷ You've hit your session limit · resets 3pm (Asia/Seoul)"],
    '시각 앞에서 접힘': ["∷ You've hit your session limit · resets", '  3pm (Asia/Seoul)'],
    '세 줄로 접힘': ["∷ You've hit your", '  session limit · resets', '  3pm (Asia/Seoul)'],
    '상세 줄 아래 배너': ["  ⎿  You've hit your session limit · resets 3pm (Asia/Seoul)", '',
      '∷ Usage limit reached · set to continue automatically at 3pm'],
    '접힌 상세 줄 아래 배너': ["  ⎿  You've hit your session limit ·", '     resets 3pm (Asia/Seoul)', '',
      '∷ Usage limit reached · set to continue', '  automatically at 3pm'],
  };
  for (const [name, rows] of Object.entries(limits)) {
    const screen = claude(...rows), found = classifyScreen(screen);
    assert.equal(found?.reason, 'usage-limit', name);
    assert.equal(at(findReset(screen, found.line, {now: T0, timeZone: ZONE}).at), '2026-11-17T06:00:00.000Z', name);
  }
  const stop = 'Automatic continue stopped · your login changed or ended · send a prompt to continue';
  for (const rows of [[`∷ ${stop}`], ['∷ Automatic continue', `  ${stop.slice(19)}`]]) {
    assert.deepEqual(classifyScreen(claude(...rows)), {reason: 'account', detail: 'unclear'}, rows.join('/'));
    assert.equal(classifyScreen(claude(...rows), {recovering: true}), null, '감시기가 이어 주는 중');
  }
  for (const rows of [['∷ Login reached its time limit · Please run /login'],
    ['∷ Login reached its time limit · Please run', '  /login'], ['∷ Login reached its', '  time limit · Please run /login']]) {
    assert.deepEqual(classifyScreen(claude(...rows)), {reason: 'login'}, rows.join('/'));
  }
  const r = rig({screens: {[MAKER]: claude(...limits['세 줄로 접힘']), [BOSS]: IDLE, [TOP]: IDLE},
    ...running('demo/exec-a', MAKER)});
  r.run(31);
  assert.deepEqual(r.sent.map(s => s.message), ['[카단 멈춤] demo · demo-가-작업자 사용 한도 소진 (15:00 초기화)']);
  assert.equal(r.items()[0].resetsAt, '2026-11-17T06:00:00.000Z');
});

test('초기화 시각 붙잡기: 지나도 그대로, 줄어드는 남은 시간은 처음 값, 새 한도는 새 값', () => {
  const read = (text, now) => parseReset(text, {now, timeZone: ZONE});
  const first = pinReset(null, read('resets 3pm', T0), T0);
  assert.deepEqual(pinReset(first, read('resets 3pm', T0 + 5 * HOUR), T0 + 5 * HOUR), first, '내일로 넘어가지 않는다');
  assert.deepEqual(pinReset(first, null, T0), first);
  assert.equal(pinReset(first, read('resets 9pm', T0 + 4 * HOUR), T0 + 4 * HOUR).resetsAt, '2026-11-17T12:00:00.000Z');
  const left = pinReset(null, read('Resets in 1h0m.', T0), T0);
  const later = pinReset(left, read('Resets in 0h50m.', T0 + 11 * MIN), T0 + 11 * MIN);
  assert.equal(later.resetsAt, left.resetsAt);
  const passed = T0 + 2 * HOUR;
  assert.equal(pinReset(later, read('Resets in 0h50m.', passed), passed).resetsAt, left.resetsAt, '굳은 화면');
  assert.notEqual(pinReset(later, read('Resets in 5h0m.', passed), passed).resetsAt, left.resetsAt);
});

test('사용 한도: 30분 전에는 조용하고, 30분에 한 번 알리고, 시각이 지나도 같은 멈춤이다', () => {
  const r = rig({...running('demo/exec-a', MAKER), screens: {[MAKER]: limit(), [BOSS]: IDLE}});
  assert.deepEqual(r.run(29), []);
  const [item] = r.run(1);
  assert.equal(item.reason, 'usage-limit');
  assert.equal(item.kind, 'repo');
  assert.equal(item.roles[0], MAKER);
  assert.equal(item.resetsAt, '2026-11-17T06:00:00.000Z');
  assert.match(item.id, /^stop:demo:\d+-1$/u);
  assert.deepEqual(r.sent.map(s => s.message), [`[카단 멈춤] demo · ${MAKER} 사용 한도 소진 (15:00 초기화)`]);
  const later = r.run(200);
  assert.equal(later[0].id, item.id);
  assert.equal(later[0].resetsAt, item.resetsAt, '15시가 지나도 내일 15시로 바뀌지 않는다');
  assert.equal(later[0].alertSeq, 2);
  assert.equal(r.sent[1].message, `[카단 멈춤 · 재알림] demo · ${MAKER} 사용 한도 소진 (15:00 초기화) (2시간 30분째)`);
  assert.equal(Object.hasOwn(later[0], 'needsHuman'), false);
  assert.deepEqual(Object.keys(later[0]), ['id', 'repo', 'kind', 'since', 'reason', 'resetsAt', 'roles', 'text',
    'alertSeq', 'alertedAt']);
});

test('로그인·계정 문구: 선택 창이 보일 때만 "계정 선택 필요", 나머지는 "로그인이나 계정 확인 필요"', () => {
  const cases = [[LOGIN, 'login', '재로그인 필요'], [ACCOUNT_A, 'account', '계정 선택 필요'],
    [NO_KEY, 'account', '로그인이나 계정 확인 필요'], [TOKEN, 'account', '로그인이나 계정 확인 필요'],
    [RESUME_FAILED, 'account', '로그인이나 계정 확인 필요']];
  for (const [screen, reason, words] of cases) {
    const r = rig({...running('demo/exec-a', MAKER), screens: {[MAKER]: screen, [BOSS]: IDLE}});
    const [item] = r.run(31);
    assert.equal(item.reason, reason);
    assert.equal(item.text, `demo · ${MAKER} ${words}`);
    assert.equal(r.sent[0].message, `[카단 멈춤] demo · ${MAKER} ${words} (30분 멈춤)`);
  }
});

test('오류·모르는 선택 창·진행 없음·켜진 역할 없음', () => {
  const stop = (screens, more = {}) => {
    const r = rig({...running('demo/exec-a', MAKER), screens});
    return {item: r.run(31, more)[0], sent: r.sent.map(s => s.message)};
  };
  const error = stop({[MAKER]: BROKEN, [BOSS]: IDLE});
  assert.equal(error.item.reason, 'api-error');
  assert.deepEqual(error.sent, [`[카단 멈춤] 1건 — demo: ${MAKER} 오류로 멈춤`]);
  const quiet = stop({[MAKER]: IDLE, [BOSS]: IDLE});
  assert.equal(quiet.item.reason, 'no-progress');
  assert.deepEqual(quiet.sent, [`[카단 멈춤] demo · 진행 없음 — ${quiet.item.roles[0]} 창 확인`]);
  const retried = stop({[MAKER]: BROKEN, [BOSS]: IDLE}, {retrySessions: new Set([session(MAKER)])});
  assert.equal(retried.item.reason, 'no-progress', '자동 재시도 중인 오류는 오류로 알리지 않는다');
  const dialog = stop({[MAKER]: genericDialog(), [BOSS]: IDLE});
  assert.equal(dialog.item.reason, 'unknown');
  assert.deepEqual(dialog.sent, [`[카단 멈춤] demo · 30분째 멈춤 (사유 모름) — ${dialog.item.roles[0]} 창 확인`]);
  const dead = stop({});
  assert.equal(dead.item.reason, 'session-dead');
  assert.deepEqual(dead.sent, ['[카단 멈춤] 1건 — demo: 일이 남았는데 켜진 역할 없음']);
  assert.equal(stop({}, {liveSessions: new Set([session(BOSS)])}).item.reason, 'no-progress', '관찰 밖이어도 켜져 있다');
});

test('일부러 끈 역할·재운 역할만 남았으면 조용하고, 비서·자유 세션은 세지 않는다', () => {
  const base = () => ({...running('demo/exec-a', MAKER), screens: {}});
  assert.deepEqual(rig(base()).run(60, {stoppedOnPurpose: () => true}), []);
  const asleep = new Set([MAKER, BOSS].map(session));
  assert.deepEqual(rig(base()).run(60, {sleepingSessions: asleep}), []);
  const solo = {works: [], cards: [card('demo/exec-s', 'solo-메모')], screens: {'solo-메모': IDLE}};
  assert.deepEqual(rig(solo).run(60, {profiles: new Map([['solo-메모', 'solo']])}), []);
  assert.deepEqual(rig({letters: [letter('m1', '비서')], screens: {비서: IDLE}}).run(60), []);
  const onlyMakerOff = rig({...base(), screens: {[BOSS]: IDLE}});
  const [item] = onlyMakerOff.run(31, {stoppedOnPurpose: name => name === session(MAKER)});
  assert.equal(item.reason, 'no-progress', '작업자를 껐어도 업무는 감독의 할 일로 남는다');
});

test('기다리는 일은 알리지 않는다: 결정·사용자 차례·채팅 결정·hold·대기 시각·--waiting', () => {
  const KEY = 'demo/exec-a', WORK = 'demo/work-a', screens = {[MAKER]: IDLE, [BOSS]: IDLE};
  const ids = [KEY, 'exec-a', `work:${WORK}`];
  const quiet = (name, data, more) => assert.deepEqual(rig({screens, ...data}).run(90, more), [], name);
  quiet('실행 결정', {...running(KEY, MAKER), waits: [{ids, answerer: '@user', kind: 'decision'}]});
  quiet('업무 결정', {...running(KEY, MAKER),
    waits: [{ids: [`work:${WORK}`], answerer: '@user', kind: 'decision'}]});
  quiet('사용자 차례', {works: [work(WORK, BOSS, {turnOwner: '@user', turnAt: at(T0)})]});
  quiet('채팅 결정', {works: [work(WORK, BOSS)]}, {roleWaits: new Set([BOSS])});
  const executions = [{key: KEY}];
  quiet('실행 hold', {works: [work(WORK, BOSS, {executions})], cards: [card(KEY, MAKER, {status: 'hold'})]});
  quiet('업무 hold', {works: [work(WORK, BOSS, {status: 'hold', executions})], cards: [card(KEY, MAKER)]});
  quiet('끝난 업무', {works: [work(WORK, BOSS, {status: 'done'})]});
  quiet('할 일 없음', {works: []});
  // 대기 시각은 실제 판독기(waitUntilList)로도 가려져야 한다: 넘겨받은 waits가 비어 있는 경우다.
  const until = {waitUntil: at(T0 + 2 * HOUR), waitUntilSetAt: at(T0)};
  const timed = rig({screens, works: [work(WORK, BOSS, until)]});
  assert.deepEqual(timed.run(149), [], '대기 시각이 지난 뒤부터 30분을 센다');
  assert.equal(timed.run(3).length, 1);
  const waiting = {kind: 'external', label: '외부 답', since: at(T0)};
  quiet('--waiting', {works: [work(WORK, BOSS, {waiting})]});
  const voided = rig({screens, works: [work(WORK, BOSS, {waiting, executions})], cards: [card(KEY, MAKER)]});
  assert.equal(voided.run(31).length, 1, '실행이 돌고 있으면 --waiting은 가리지 않는다');
  const asked = rig({screens, works: [work(WORK, BOSS, {waiting})],
    waits: [{ids: [`work:${WORK}`], answerer: BOSS, kind: 'mail', mailId: 'q1', asker: MAKER}]});
  assert.equal(asked.run(31).length, 1, '답할 질문이 남아 있으면 알린다');
  const released = rig({screens, ...running(KEY, MAKER), waits: [{ids, answerer: BOSS, kind: 'decision', ref: 'd1'}]});
  assert.equal(released.run(31).length, 1, '완전자율로 풀린 결정은 요청한 역할이 진행할 차례다');
  const toUser = [{ids, answerer: '@user', kind: 'mail', mailId: 'q2', asker: BOSS}];
  quiet('사용자에게 한 질문', {...running(KEY, MAKER), waits: toUser});
});

test('최상위 미확인 우편: 역할 무진행 30분과 우편 30분이 함께 지나야 한다', () => {
  const r = rig({letters: [letter('m1', TOP)], screens: {[TOP]: IDLE}});
  assert.deepEqual(r.run(29), []);
  const [item] = r.run(1);
  assert.equal(item.reason, 'unread-mail');
  assert.equal(r.sent[0].message, `[카단 멈춤] demo · ${TOP} 미확인 우편 30분 넘게 방치`);
  r.data.letters = [];
  assert.deepEqual(r.run(1), [], '읽으면 바로 사라진다');

  const busy = rig({letters: [letter('m1', TOP)], screens: {[TOP]: working(1)}});
  for (let i = 2; i < 92; i++) {
    busy.data.screens[TOP] = working(i);
    assert.deepEqual(busy.run(1), []);
  }
  const skipped = [['하위 역할', {role: BOSS, currentRecipient: BOSS}], ['이전 세대', {previousGeneration: true}],
    ['알림 전용', {notificationOnly: true}], ['감시 우편', {systemGenerated: true}], ['읽음', {read: true}],
    ['끝난 업무', {workKey: 'demo/work-z'}], ['멈춘 업무', {workKey: 'demo/work-h'}]];
  for (const [name, extra] of skipped) {
    const works = [work('demo/work-z', BOSS, {status: 'done'}), work('demo/work-h', BOSS, {status: 'hold'})];
    assert.deepEqual(rig({works, letters: [letter('m1', TOP, extra)], screens: {[TOP]: IDLE}}).run(60), [], name);
  }
});

// 할 일이 없던 최상위 감독에게 60분에 우편이 온다(until은 대기 시각이 60분에 끝난 업무의 우편). 켜진 채 본 감시기·재시작한 감시기·
// 상태 파일 없이 61분에 처음 켠 감시기가 모두 같은 때(60분 + 30분)에 알려야 한다. 반환: 처음 알린 분.
function firstAlert(mode, scenario, {late = 'm1', screen = mode === 'login' ? LOGIN : limit()} = {}) {
  const waiting = {kind: 'external', label: '답', since: at(T0)}, B = 'demo/work-b';
  const own = {hold: {status: 'hold'}, login: {status: 'hold'}, until: {status: 'hold'}, old: {status: 'hold'},
    question: {status: 'hold'}, noMail: {status: 'hold'}, idle: {status: 'hold'},
    waiting: {waiting}, linked: {waiting}}[mode] ?? {};
  const works = mode === 'none' ? [] : [work('demo/work-a', TOP, own)];
  if (mode === 'until') works.push(work(B, BOSS, {waitUntil: at(T0 + HOUR), waitUntilSetAt: at(T0)}));
  const decision = {answerer: '@user', kind: 'decision', ids: ['work:demo/work-a'], ref: 'd', execution: null};
  const r = rig({works, screens: {[TOP]: mode === 'idle' ? IDLE : screen}});
  let last = 0;
  for (const minute of scenario === 'cold' ? [61, 89, 90] : [1, 30, 59, 60, 61, 89, 90]) {
    if (scenario === 'restart' && minute === 61) r.restart();
    const letters = [], waits = mode === 'decision' ? [decision] : [];
    if (mode === 'until') letters.push(letter(late, TOP, {workKey: B}));
    else if (minute >= 60 && mode !== 'noMail') letters.push(letter(late, TOP, {t: at(T0 + HOUR),
      ...(mode === 'linked' ? {workKey: 'demo/work-a'} : {})}));
    if (mode === 'old' && minute >= 30) letters.push(letter('m0', TOP, {t: at(T0 + 30 * MIN)}));
    if (mode === 'question' && minute >= 60) waits.push({answerer: TOP, kind: 'mail', ids: [], ref: late, mailId: late, asker: BOSS});
    Object.assign(r.data, {letters, waits});
    r.tick(minute - last);
    last = minute;
    if (r.sent.length) return minute;
  }
  return null;
}

test('TODO-1142 우편만으로 할 일이 생긴 최상위 감독의 한도·로그인은 처음 켠 감시기도 우편이 온 때부터 30분을 센다', () => {
  const found = {}, want = {};
  for (const mode of ['hold', 'decision', 'waiting', 'until', 'none', 'login', 'question', 'linked', 'idle']) {
    for (const scenario of ['live', 'restart', 'cold']) {
      found[`${mode} ${scenario}`] = firstAlert(mode, scenario);
      want[`${mode} ${scenario}`] = 90;
    }
  }
  assert.deepEqual(found, want);
  for (const scenario of ['live', 'restart', 'cold']) {
    // 이미 30분 넘게 기다린 우편에 새 우편이 더해져도 앞 우편의 기다린 시간은 그대로다.
    assert.ok(firstAlert('old', scenario) <= 61, `앞 우편의 셈 유지: ${scenario}`);
    assert.equal(firstAlert('noMail', scenario), null, `우편이 없으면 조용하다: ${scenario}`);
  }
});

test('TODO-1142 우편 말고도 할 일이 있던 최상위 감독은 처음 켠 순회에 지금처럼 마지막 기록부터 센다', () => {
  const r = rig({works: [work('demo/work-a', TOP)], letters: [letter('m1', TOP, {t: at(T0 + HOUR)})],
    screens: {[TOP]: limit()}});
  assert.deepEqual(r.tick(61).status.items.map(item => [item.reason, item.since]), [['usage-limit', at(T0)]]);
});

test('TODO-1142 시작 시각을 우편 때로 늦춰도, 우편보다 먼저 지난 초기화 시각을 내일로 넘기지 않는다', () => {
  // 한국 시각 12:00에 시작, 12:30에 초기화, 13:00에 우편, 13:31에 처음 켠다.
  const r = rig({works: [work('demo/work-a', TOP, {status: 'hold'})], letters: [letter('m1', TOP, {t: at(T0 + HOUR)})],
    screens: {[TOP]: limit('resets 12:30pm (Asia/Seoul)')}});
  assert.deepEqual(r.tick(91).status.items.map(item => item.resetsAt), [at(T0 + 30 * MIN)]);
});

test('TODO-1142 첫 화면에서 초기화 시각이 잘려 다음 순회에 처음 읽어도 같은 기준으로 읽는다', () => {
  // 한국 시각 12:00에 시작, 12:30에 초기화, 13:00에 우편, 13:01에 처음 켠다. 첫 화면은 시각이 잘려 있다.
  const open = store => rig({works: [work('demo/work-a', TOP, {status: 'hold'})], letters: [letter('m1', TOP, {t: at(T0 + HOUR)})],
    screens: {[TOP]: limit('resets 12')}, ...(store ? {store} : {})});
  const resets = r => r.items().map(item => [item.since, item.resetsAt]);
  for (const restart of [false, true]) {
    const r = open();
    r.tick(61);
    if (restart) r.restart();
    r.data.screens[TOP] = limit('resets 12:30pm (Asia/Seoul)');
    r.tick(1);
    if (restart) r.restart();
    r.run(28);
    assert.deepEqual(resets(r), [[at(T0 + HOUR), at(T0 + 30 * MIN)]], `재시작 ${restart}`);
  }
  // 저장된 기준이 없거나(앞 판이 남긴 파일) 깨졌으면 상태를 버리지 않고 막힌 때를 기준으로 읽는다.
  for (const broken of [undefined, null, 'x', 9e15]) {
    const r = open();
    r.tick(61);
    const saved = r.store.load();
    saved.roles[TOP].block.resetBase = broken;
    r.store.save(saved);
    r.restart();
    r.data.screens[TOP] = limit('resets 12:30pm (Asia/Seoul)');
    r.run(29);
    assert.deepEqual(resets(r), [[at(T0 + HOUR), at(T0 + 24 * HOUR + 30 * MIN)]], String(broken));
  }
});

test('레포 귀속: 대문자 업무 키와 최상위 감독을 한 레포로 묶고, 관계표 밖 업무만 키로 가른다', () => {
  const works = [work('Rottie/work-1', OTHER_BOSS), work('Rottie/work-2', '떠난-감독'), work('lost/work-3', '떠난-감독')];
  const r = rig({screens: {[OTHER_TOP]: IDLE}, works});
  const found = r.run(31).map(i => [i.repo, i.reason]).sort();
  assert.deepEqual(found, [['lost', 'session-dead'], ['rottie', 'no-progress']]);
});

test('역할 하나만 막히고 다른 역할이 일하면 role, 모두 멈추면 repo로 커지고, 다시 일하면 줄어든다(id·2시간 셈 유지)', () => {
  const r = rig({...running('demo/exec-a', MAKER), screens: {[MAKER]: limit(), [BOSS]: working(1)}});
  const busy = count => r.busy(BOSS, count);
  const [small] = busy(31);
  assert.deepEqual([small.kind, small.roles, small.alertSeq], ['role', [MAKER], 1]);
  r.data.screens[BOSS] = IDLE;
  const [big] = r.run(35);
  assert.equal(big.kind, 'repo');
  const again = busy(5)[0];
  assert.equal(again.kind, 'role');
  for (const item of [big, again]) {
    assert.deepEqual([item.id, item.since, item.alertSeq, item.alertedAt],
      [small.id, small.since, small.alertSeq, small.alertedAt]);
  }
  assert.equal(r.sent.length, 1);
  busy(80);
  assert.equal(r.sent.length, 2, '처음 알린 때부터 2시간에 다시 알린다');
  assert.equal(r.sent[1].at - r.sent[0].at, REALERT_EVERY_MS);
});

test('막힌 지 30분이 안 된 역할도 이미 알린 레포 멈춤에 들어 있었으면 같은 멈춤이다', () => {
  const r = rig({...running('demo/exec-a', MAKER), screens: {[MAKER]: IDLE, [BOSS]: IDLE}});
  r.run(25);
  r.data.screens[MAKER] = TOKEN; // 화면이 바뀌어 레포 시계가 다시 가지 않게 account 화면으로 막힌다
  const [first] = r.run(10);
  r.busy(BOSS, 60);
  assert.equal(r.items()[0].id, first.id);
  assert.equal(r.items()[0].kind, 'role');
  assert.equal(r.sent.length, 1);
});

test('두 역할이 따로 멈췄다가 합쳐지면 먼저 시작한 항목을 잇고, 쪼개져도 다시 울리지 않는다', () => {
  const works = [work('demo/work-a', BOSS, {executions: [{key: 'demo/exec-a'}, {key: 'demo/exec-b'}]})];
  const r = rig({works, cards: [card('demo/exec-a', MAKER), card('demo/exec-b', CHECKER)],
    screens: {[MAKER]: limit(), [CHECKER]: IDLE, [BOSS]: IDLE}});
  const busy = count => r.busy(BOSS, count);
  busy(10);
  r.data.screens[CHECKER] = LOGIN;
  const pair = busy(35);
  assert.deepEqual(pair.map(i => i.kind), ['role', 'role']);
  assert.equal(r.sent.length, 2);
  r.data.screens[BOSS] = IDLE;
  const [whole] = r.run(35);
  assert.deepEqual([whole.kind, whole.id, whole.since], ['repo', pair[0].id, pair[0].since]);
  const split = busy(3);
  assert.deepEqual(split.map(i => i.kind), ['role', 'role']);
  assert.equal(split.filter(i => i.id === whole.id).length, 1);
  assert.equal(new Set(split.map(i => i.id)).size, 2);
  assert.deepEqual(new Set(split.map(i => i.alertSeq)), new Set([whole.alertSeq]));
  assert.equal(r.sent.length, 2, '합쳐지고 쪼개지는 것만으로는 알리지 않는다');
});

test('사유가 바뀌어도 같은 멈춤이고 글만 바뀐다. 풀렸다 다시 멈추면 새 id다', () => {
  const r = rig({...running('demo/exec-a', MAKER), screens: {[MAKER]: IDLE, [BOSS]: IDLE}});
  const [before] = r.run(31);
  r.data.screens[MAKER] = limit();
  const [after] = r.run(5);
  assert.deepEqual([before.reason, after.reason], ['no-progress', 'usage-limit']);
  assert.deepEqual([after.id, after.since, after.alertSeq, after.alertedAt],
    [before.id, before.since, before.alertSeq, before.alertedAt]);
  assert.notEqual(after.text, before.text);
  assert.equal(r.sent.length, 1);
  r.data.screens[MAKER] = working(1); r.tick();
  r.data.screens[MAKER] = working(9);
  assert.deepEqual(r.run(1), []);
  r.data.screens[MAKER] = IDLE;
  const [next] = r.run(40);
  assert.notEqual(next.id, before.id);
  assert.equal(next.alertSeq, 1);
});

test('절전과 꺼져 있던 시간은 세지 않고, 켜진 채 길어진 순회는 센다', () => {
  const make = () => rig({...running('demo/exec-a', MAKER), screens: {[MAKER]: IDLE, [BOSS]: IDLE}});
  const slept = make();
  slept.run(20);
  slept.tick(8 * 60, {slept: true});
  assert.deepEqual(slept.run(9), []);
  assert.equal(slept.run(3).length, 1);
  slept.tick(8 * 60, {slept: true});
  slept.run(100);
  assert.equal(slept.sent.length, 1, '2시간 재알림도 깨어 있는 시간으로 센다');
  const off = make();
  off.run(20);
  off.restart();
  off.tick(8 * 60);
  assert.deepEqual(off.run(9), []);
  const slow = make();
  for (let i = 0; i < 7; i++) slow.tick(5);
  assert.equal(slow.items().length, 1, '5분짜리 순회가 이어져도 30분을 센다');
});

test('재시작해도 id·알림 횟수·2시간 셈이 이어진다(파일 저장)', t => {
  const home = fs.mkdtempSync(path.join(process.env.KADAN_HOME, 'stopped-'));
  const sent = [];
  const open = () => createStoppedWatch({home, timeZone: ZONE, env: {}, notify: m => { sent.push(m); return null; }});
  const observations = new Map([[session(MAKER), {role: MAKER, alive: true, screen: limit(), startedAt: at(T0)}]]);
  const input = now => ({...deadRepo(now), observations});
  let watch = open(), first = null;
  for (let i = 1; i <= 160; i++) {
    if (i % 7 === 0) watch = open();
    const {status} = watch.tick(input(T0 + i * MIN));
    first ??= status.items[0] ?? null;
  }
  const saved = JSON.parse(fs.readFileSync(path.join(home, STATUS_FILE), 'utf8'));
  assert.equal(saved.items[0].id, first.id);
  assert.equal(saved.items[0].since, first.since);
  assert.equal(saved.items[0].alertSeq, 2);
  assert.equal(sent.length, 2);
  assert.equal(fs.readFileSync(path.join(home, STATUS_FILE), 'utf8').trim().split('\n').length, 1, '한 줄 JSON');
  assert.deepEqual(fs.readdirSync(home).sort(), [STATE_FILE, STATUS_FILE].sort(), '임시 파일이 남지 않는다');
  t.diagnostic(`상태 파일 ${fs.statSync(path.join(home, STATE_FILE)).size}바이트`);
});

test('처음 켰을 때 이미 30분 넘은 멈춤 여러 건은 첫 순회에 한 통으로 알린다', () => {
  const old = at(T0 - 3 * HOUR), startedAt = at(T0 - 5 * HOUR);
  const sent = [];
  const watch = createStoppedWatch({home: 'unused', store: memoryStore(), timeZone: ZONE, env: {},
    notify: m => { sent.push(m); return null; }});
  const observations = new Map([[MAKER, limit()], [OTHER_TOP, IDLE], [TOP, IDLE]]
    .map(([role, screen]) => [session(role), {role, alive: true, screen, startedAt}]));
  const works = [work('demo/work-a', BOSS, {at: old, executions: [{key: 'demo/exec-a'}]}),
    work('rottie/work-b', OTHER_BOSS, {at: old}), work('lost/work-c', '떠난-감독', {at: old}),
    work('young/work-d', '새-감독', {at: at(T0 - 5 * MIN)})];
  const {status} = watch.tick({now: T0, parents: PARENTS, observations, works, letters: [], waits: [],
    cards: [card('demo/exec-a', MAKER, {at: old})]});
  assert.deepEqual(status.items.map(i => i.repo).sort(), ['demo', 'lost', 'rottie']);
  assert.deepEqual(new Set(status.items.map(i => i.alertSeq)), new Set([1]));
  assert.equal(new Set(status.items.map(i => i.alertedAt)).size, 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /^\[카단 멈춤\] 3건 — /u);
});

test('여러 레포가 함께 한도에 걸리면 한도 문구 한 통이다', () => {
  const r = rig({screens: {[MAKER]: limit(), [OTHER_BOSS]: limit()},
    works: [work('demo/work-a', BOSS, {executions: [{key: 'demo/exec-a'}]}), work('rottie/work-b', OTHER_BOSS)],
    cards: [card('demo/exec-a', MAKER)]});
  r.run(31);
  assert.deepEqual(r.sent.map(s => s.message), ['[카단 멈춤] 2개 레포 사용 한도 소진 — demo · rottie (15:00 초기화)']);
});

test('감시기가 넣은 글로 바뀐 화면은 활동이 아니고, 다른 까닭으로 바뀐 화면은 활동이다', () => {
  const nudged = claude('감시 안내가 들어왔다', auto.DONE);
  const make = () => rig({...running('demo/exec-a', MAKER), screens: {[MAKER]: IDLE, [BOSS]: IDLE}});
  const absorbed = make();
  absorbed.run(20);
  absorbed.tick(1, {deliveredRecipients: new Set([MAKER])});
  absorbed.data.screens[MAKER] = nudged;
  assert.equal(absorbed.run(10).length, 1);
  const moved = make();
  moved.run(21);
  moved.data.screens[MAKER] = nudged;
  assert.deepEqual(moved.run(10), []);
});

test('쉬는 화면의 바닥글 숫자(남은 시간·ctx)만 바뀌는 것은 활동이 아니다', () => {
  const resting = i => auto.screen(auto.TOOL, auto.DONE, '', auto.composer(' ', [FOOT,
    `  Opus 5.5 | effort:high | ${3 - Math.floor(i / 60)}h ${59 - i % 60}m left | ctx:${20 + i}%`].join('\n')));
  const r = rig({...running('demo/exec-a', MAKER), screens: {[MAKER]: resting(0), [BOSS]: IDLE}});
  for (let i = 1; i <= 31; i++) { r.data.screens[MAKER] = resting(i); r.tick(); }
  assert.equal(r.items()[0].reason, 'no-progress');
});

test('쉬는 화면의 바닥글 모양·업데이트 문구·자동 압축 안내는 활동이 아니고, 본문 출력과 도는 시계는 활동이다', () => {
  const screen = ({left = '3h 6m left', extra = '', body = []} = {}) => auto.screen(auto.TOOL, auto.DONE, ...body, '',
    auto.composer(' ', `${FOOT}${extra}\n  Opus 5.5 | effort:high | ${left} | ctx:25%`));
  const notice = '⏺ Compacted while idle, before the prompt cache expired · turn off with "idleCompaction": false';
  const same = {'남은 시간 모양': screen({left: '59m left'}),
    '업데이트 문구': screen({extra: '      ✔ Update installed · /restart to apply'}),
    '압축 안내': screen({body: [notice]}), '빈 줄이 붙은 압축 안내': screen({body: ['', notice]})};
  const make = () => rig({...running('demo/exec-a', MAKER), screens: {[MAKER]: screen(), [BOSS]: IDLE}});
  for (const [name, next] of Object.entries(same)) {
    const before = make();
    before.run(20);
    before.data.screens[MAKER] = next;
    assert.equal(before.run(10).length, 1, `${name}: 30분 시계가 이어진다`);
    const after = make();
    const [item] = after.run(31);
    after.data.screens[MAKER] = next;
    assert.equal(after.run(40)[0]?.id, item.id, `${name}: 열린 멈춤이 이어진다`);
    assert.equal(after.sent.length, 1, name);
  }
  for (const [name, next] of [['본문 출력', screen({body: ['⏺ 새 출력']})], ['도는 시계', working(1)]]) {
    const r = make();
    assert.equal(r.run(31).length, 1);
    r.data.screens[MAKER] = next;
    assert.deepEqual(r.run(1), [], name);
  }
  const ticking = make();
  assert.deepEqual(ticking.busy(MAKER, 60), []);
});

test('작업자가 일하는 동안 할 일 없는 감독·슈퍼감독이 한도·로그인·계정으로 막히면 role 멈춤이다', () => {
  const make = (role, screen, extra = {}) =>
    rig({...running('demo/exec-a', MAKER), screens: {[TOP]: IDLE, [BOSS]: IDLE, [role]: screen}, ...extra});
  for (const role of [BOSS, TOP]) {
    const stuck = [[limit(), 'usage-limit'], [LOGIN, 'login'], [ACCOUNT_A, 'account'], [TOKEN, 'account']];
    for (const [screen, reason] of stuck) {
      const r = make(role, screen);
      assert.deepEqual(r.busy(MAKER, 30), [], `${role} ${reason} 30분 전`);
      assert.deepEqual(r.busy(MAKER, 1).map(i => [i.kind, i.roles, i.reason]), [['role', [role], reason]]);
      assert.equal(r.sent.length, 1);
    }
    for (const screen of [BROKEN, genericDialog()]) assert.deepEqual(make(role, screen).busy(MAKER, 60), []);
  }
  assert.deepEqual(rig({screens: {[TOP]: limit()}}).run(60), [], '할 일이 없는 레포는 세지 않는다');
  assert.deepEqual(make(BOSS, limit(), {roleWaits: new Set([BOSS])}).busy(MAKER, 60), [], '채팅 결정을 기다리는 역할');
  const held = make(CHECKER, limit());
  held.data.cards = [...held.data.cards, card('demo/exec-h', CHECKER, {status: 'hold'})];
  assert.deepEqual(held.busy(MAKER, 60), [], 'hold 실행만 맡은 역할');
});

test('감시기가 보낸 우편과 기록용 우편은 활동도 최상위의 할 일도 아니다', () => {
  for (const mark of [{by: 'watch'}, {notificationOnly: true}, {systemGenerated: 'task-completion'}]) {
    const r = rig({screens: {[MAKER]: IDLE, [BOSS]: IDLE, [TOP]: IDLE}, ...running('demo/exec-a', MAKER)});
    r.run(20);
    r.data.letters = [letter('n1', BOSS, mark), letter('n2', TOP, mark)];
    r.run(12);
    assert.deepEqual(r.sent.map(s => s.message), [`[카단 멈춤] demo · 진행 없음 — ${r.items()[0].roles[0]} 창 확인`],
      JSON.stringify(mark));
    const top = rig({screens: {[TOP]: IDLE}, letters: [letter('n3', TOP, mark)]});
    assert.deepEqual(top.run(40), [], JSON.stringify(mark));
  }
});

test('일반 감독이 우편을 읽거나 답하면 진행이라 30분을 다시 센다', () => {
  const base = letter('m1', BOSS, {replyStatus: 'waiting'});
  for (const next of [[{...base, read: true}], [{...base, replyStatus: 'answered'}], []]) {
    const r = rig({...running('demo/exec-a', MAKER), letters: [base], screens: {[MAKER]: IDLE, [BOSS]: IDLE}});
    r.run(20);
    r.data.letters = next;
    assert.deepEqual(r.run(30), []);
    assert.equal(r.run(1).length, 1);
  }
});

test('못 읽은 순회: 코드 여섯 가지를 내고, 1~2회는 이월하고, 3회째에 problem을 채운다', () => {
  const breaks = [['sessions-unreadable', {errors: {sessions: '못 읽음'}}], ['ledger-unreadable', {letters: null}],
    ['cards-unreadable', {cards: null}], ['decisions-unreadable', {waits: null}],
    ['hierarchy-unreadable', {errors: {hierarchy: '못 읽음'}}]];
  for (const [reason, broken] of breaks) {
    const r = rig({...running('demo/exec-a', MAKER), screens: {[MAKER]: IDLE, [BOSS]: IDLE}});
    const [item] = r.run(31);
    for (let i = 1; i <= 3; i++) {
      const {status} = r.tick(1, broken);
      assert.deepEqual(status.unreadable, [{repo: '*', reason}]);
      assert.equal(status.items[0].id, item.id, `${reason} ${i}회째에도 목록이 남는다`);
      assert.equal(status.problem, i <= 2 ? null : '감시 자료를 3회 연속 읽지 못해 멈춤 여부를 알 수 없습니다',
        `${reason} ${i}회째`);
    }
    const {status} = r.tick();
    assert.deepEqual([status.problem, status.unreadable, status.items[0].id], [null, [], item.id]);
    assert.equal(r.sent.length, 1);
  }
  const screens = rig({...running('demo/exec-a', MAKER), screens: {[MAKER]: null}});
  assert.deepEqual(screens.tick().status.unreadable, [{repo: '*', reason: 'screen-unreadable'}]);
});

test('한 역할의 화면만 못 읽으면 그 레포는 새로 알리지도 풀지도 않는다', () => {
  const r = rig({...running('demo/exec-a', MAKER), screens: {[MAKER]: limit(), [BOSS]: IDLE}});
  const [item] = r.run(31);
  r.data.screens[MAKER] = null;
  const {status} = r.tick();
  assert.deepEqual([status.items[0].id, status.unreadable], [item.id, [{repo: 'demo', reason: 'screen-unreadable'}]]);
  r.data.screens[MAKER] = limit();
  assert.equal(r.run(1)[0].id, item.id);
  assert.equal(r.sent.length, 1);
  const never = rig({...running('demo/exec-a', MAKER), screens: {[MAKER]: null, [BOSS]: IDLE}});
  assert.deepEqual(never.run(60), []);
});

test('알림·저장이 실패해도 순회는 이어지고 결과로 알려 준다', () => {
  const store = memoryStore();
  const watch = createStoppedWatch({home: 'unused', timeZone: ZONE, env: {}, notify: () => '알림 실패',
    store: {...store, save() { throw Object.assign(new Error('x'), {code: 'ENOSPC'}); }}});
  const results = Array.from({length: 40}, (_, i) => watch.tick(deadRepo(T0 + i * MIN)));
  assert.equal(results.filter(r => r.message).length, 1, '저장이 안 돼도 켜져 있는 동안 중복 알림은 없다');
  assert.equal(results.find(r => r.message).notifyError, '알림 실패');
  assert.equal(results[0].writeError, 'ENOSPC');
});

test('디스코드·텔레그램 설정이 있는 홈에서도 넘겨받은 알림 함수만 부른다', () => {
  const home = fs.mkdtempSync(path.join(process.env.KADAN_HOME, 'discord-'));
  fs.mkdirSync(path.join(home, 'secrets'));
  const channels = {notify: {channels: ['discord', 'telegram', 'email']}};
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify(channels));
  fs.writeFileSync(path.join(home, 'secrets', 'discord.json'), JSON.stringify({webhook: 'http://127.0.0.1:9/none'}));
  const sent = [], realFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('바깥으로 보내면 안 된다'); };
  try {
    const watch = createStoppedWatch({home, timeZone: ZONE, env: {KADAN_HOME: home},
      notify: m => { sent.push(m); return null; }});
    for (let i = 1; i <= 31; i++) watch.tick(deadRepo(T0 + i * MIN));
  } finally { globalThis.fetch = realFetch; }
  assert.equal(sent.length, 1);
  const names = fs.readdirSync(new URL('../src/', import.meta.url)).filter(n => n.startsWith('watch-stopped'));
  const text = [...names, 'commands/stopped.mjs']
    .map(n => fs.readFileSync(new URL(`../src/${n}`, import.meta.url), 'utf8')).join('\n');
  assert.doesNotMatch(text, /user-notify|notifyUser|watch-system|child_process|discord|telegram|needsHuman/iu);
});

test('잠금 화면 안전: 주소·경로·우편 본문·명령 인자가 글과 파일에 나오지 않는다', () => {
  const mail = ['someone', 'example.com'].join('@'), place = ['', 'Users', 'someone', 'secret'].join('/');
  const secret = '우편본문비밀', flag = '--api-key=abc123';
  const store = memoryStore(), risky = `demo-${mail}-감독`;
  const parents = new Map([...PARENTS, [risky, TOP]]);
  const line = `■ authentication failed ${mail} ${place} ${flag}`;
  const r = rig({store, screens: {[risky]: codex(line), [TOP]: IDLE},
    works: [work('demo/work-a', risky, {title: secret})],
    letters: [letter('m1', TOP, {preview: secret, body: secret})]});
  r.run(31, {parents});
  assert.equal(r.items().length, 1);
  const shown = r.sent.map(s => s.message).join('\n') + r.items().map(i => i.text).join('\n');
  for (const bad of [mail, 'example.com', place, 'secret', secret, flag]) assert.equal(shown.includes(bad), false, bad);
  for (const bad of [place, secret, flag]) {
    assert.equal(store.box.state.includes(bad) || JSON.stringify(store.box.status).includes(bad), false, bad);
  }
  assert.equal(safeName(place), '이름 숨김');
  assert.equal(safeName('demo-감독\n둘째 줄'), 'demo-감독 둘째 줄');
});

test('문구: 진행 없음·사유 모름은 열어 볼 첫 역할의 창을 붙이고, 역할이 없거나 다른 이유면 붙이지 않는다', () => {
  const context = {now: T0, timeZone: ZONE};
  const item = (repo, reason, role, stoppedMs = 31 * MIN) =>
    ({repo, reason, roles: role ? [role, '둘째-역할'] : [], resetsAt: null, stoppedMs});
  const first = x => noticeText([x], [], context), again = x => noticeText([], [x], context), LONG = 150 * MIN;
  const quiet = (...more) => item('shop_app', 'no-progress', 'shop_app-슈퍼감독', ...more);
  const unknown = (...more) => item('blog', 'unknown', 'blog-슈퍼감독-2', ...more);
  assert.equal(first(quiet()), '[카단 멈춤] shop_app · 진행 없음 — shop_app-슈퍼감독 창 확인');
  assert.equal(again(quiet(LONG)), '[카단 멈춤 · 재알림] shop_app · 진행 없음 (2시간 30분째) — shop_app-슈퍼감독 창 확인');
  assert.equal(first(unknown()), '[카단 멈춤] blog · 30분째 멈춤 (사유 모름) — blog-슈퍼감독-2 창 확인');
  assert.equal(again(unknown(LONG)),
    '[카단 멈춤 · 재알림] blog · 멈춤 (사유 모름) (2시간 30분째) — blog-슈퍼감독-2 창 확인');
  assert.equal(itemText(quiet(), context), 'shop_app · 진행 없음 — shop_app-슈퍼감독 창 확인', 'stopped --json의 text');
  assert.equal(noticeText([quiet(), unknown()], [item('c', 'no-progress')], context), '[카단 멈춤] 3건 — '
    + 'shop_app: 진행 없음 — shop_app-슈퍼감독 창 확인 / blog: 멈춤 (사유 모름) — blog-슈퍼감독-2 창 확인 / c: 진행 없음');
  // 역할이 없으면 전과 같은 글이다.
  assert.equal(first(item('a', 'no-progress')), '[카단 멈춤] 1건 — a: 진행 없음');
  assert.equal(again(item('a', 'no-progress', null, LONG)), '[카단 멈춤 · 재알림] a · 진행 없음 (2시간 30분째)');
  assert.equal(first(item('a', 'unknown')), '[카단 멈춤] a · 30분째 멈춤 (사유 모름)');
  assert.equal(again(item('a', 'unknown', null, LONG)), '[카단 멈춤 · 재알림] a · 멈춤 (사유 모름) (2시간 30분째)');
  // 나중에 늘 이유와 이미 역할을 적는 이유에는 붙이지 않는다.
  for (const reason of ['usage-limit', 'login', 'account', 'api-error', 'session-dead', 'unread-mail', 'new-reason']) {
    for (const text of [first(item('a', reason, 'a-감독')), again(item('a', reason, 'a-감독'))]) {
      assert.doesNotMatch(text, /창 확인/u, reason);
    }
  }
  // 잠금 화면에 뜨는 글이라 이름은 safeName을 거친다.
  const place = ['', 'Users', 'someone', 'secret'].join('/');
  assert.equal(first(item('a', 'no-progress', place)), '[카단 멈춤] a · 진행 없음 — 이름 숨김 창 확인');
});

test('문구: 섞인 여러 건은 네 건까지 적고 나머지는 수로, 하루 넘게 남은 초기화는 날짜를 붙인다', () => {
  const context = {now: T0, timeZone: ZONE};
  const item = (repo, reason, extra = {}) =>
    ({repo, reason, roles: [`${repo}-감독`], resetsAt: null, stoppedMs: 31 * MIN, ...extra});
  const many = ['a', 'b', 'c', 'd', 'e', 'f'].map(repo => item(repo, 'no-progress'));
  assert.equal(noticeText(many, [], context),
    '[카단 멈춤] 6건 — a: 진행 없음 — a-감독 창 확인 / b: 진행 없음 — b-감독 창 확인'
    + ' / c: 진행 없음 — c-감독 창 확인 / d: 진행 없음 — d-감독 창 확인 / 외 2건');
  const far = item('a', 'usage-limit', {resetsAt: at(T0 + 72 * HOUR)});
  assert.equal(noticeText([far], [], context), '[카단 멈춤] a · a-감독 사용 한도 소진 (11월 20일 12:00 초기화)');
  assert.equal(noticeText([item('a', 'usage-limit')], [], context),
    '[카단 멈춤] a · a-감독 사용 한도 소진 (초기화 시각 모름)');
  assert.equal(noticeText([], [], context), null);
  assert.deepEqual([31, 60, 95, 150].map(m => durationText(m * MIN)), ['30분', '1시간', '1시간 30분', '2시간 30분']);
});

test('kadan stopped: 정상·없음·깨짐·버전 다름은 한 줄 JSON, 모르는 옵션과 인자는 종료 2', () => {
  const home = fs.mkdtempSync(path.join(process.env.KADAN_HOME, 'cli-')), file = path.join(home, STATUS_FILE);
  const json = () => {
    const text = cmdStopped([], {json: true}, {home, env: {}, now: T0});
    assert.equal(text.includes('\n'), false);
    return JSON.parse(text);
  };
  const missing = json();
  assert.ok(missing.problem);
  assert.deepEqual({...missing, problem: null}, {version: 1, problem: null, checkedAt: null, staleAfterSec: 600,
    wakeGraceSec: 180, items: [], unreadable: []});
  const watch = createStoppedWatch({home, timeZone: ZONE, env: {}});
  for (let i = 1; i <= 31; i++) watch.tick(deadRepo(T0 + i * MIN));
  const good = json();
  assert.deepEqual([good.problem, good.items.length, good.items[0].reason], [null, 1, 'session-dead']);
  assert.match(cmdStopped([], {}, {home, env: {}, now: T0 + 31 * MIN}), /demo · 일이 남았는데 켜진 역할 없음/u);
  assert.match(cmdStopped([], {}, {home, env: {}, now: T0 + 3 * HOUR}), /감시기가 켜져 있는지/u);
  assert.equal(cmdStopped([], {json: true}, {env: {KADAN_HOME: home}}), JSON.stringify(good));
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({...saved, needsHuman: true}));
  assert.equal(Object.hasOwn(json(), 'needsHuman'), false);
  const future = [{...saved.items[0], reason: '새-사유'}];
  fs.writeFileSync(file, JSON.stringify({...saved, items: future}));
  assert.deepEqual([json().problem, json().items[0].reason], [null, '새-사유']);
  assert.match(cmdStopped([], {}, {home, env: {}, now: T0}), /demo · 일이 남았는데 켜진 역할 없음/u, '모르는 사유는 text를 보인다');
  for (const text of ['{}', '{"items":[]}', JSON.stringify({...saved, items: [], checkedAt: null, problem: null}),
    JSON.stringify({...saved, version: undefined}), JSON.stringify({...saved, items: [], version: undefined})]) {
    fs.writeFileSync(file, text);
    assert.equal(json().problem, '멈춤 기록 파일이 깨졌습니다', text.slice(0, 30));
  }
  fs.writeFileSync(file, '{"version":2}');
  assert.equal(json().problem, '멈춤 기록 파일의 버전이 다릅니다');
  const bad = ['{', '[]', 'null', '{"version":1}', JSON.stringify({...saved, version: 2}),
    JSON.stringify({...saved, items: [{id: 'x'}]}),
    JSON.stringify({...saved, unreadable: [{repo: '*', reason: '몰라'}]})];
  for (const text of bad) {
    fs.writeFileSync(file, text);
    const value = json();
    assert.ok(value.problem, text.slice(0, 30));
    assert.deepEqual([value.version, value.items, value.unreadable], [1, [], []]);
  }
  for (const [argv, flags] of [[[], {jsno: true}], [['demo'], {}], [['x'], {help: true}]]) {
    assert.throws(() => cmdStopped(argv, flags, {home}), error => error.exitCode === 2);
  }
  assert.equal(cmdStopped([], {help: true}, {home}), STOPPED_USAGE);
  assert.deepEqual(fs.readdirSync(home).sort(), [STATE_FILE, STATUS_FILE].sort(), '명령은 파일을 만들지 않는다');
});

test('최상위 화면만 놓친 순회에 다른 역할이 움직여도 같은 우편 멈춤은 같은 id이고 다시 울리지 않는다', () => {
  for (const missed of [0, 1, 2, 5]) {
    const r = rig({letters: [letter('m1', TOP)], screens: {[TOP]: IDLE, [BOSS]: IDLE}});
    const [item] = r.run(31);
    assert.equal(item.reason, 'unread-mail');
    if (missed) r.data.screens[TOP] = null;
    for (let i = 0; i < missed; i++) assert.deepEqual(r.busy(BOSS, 1).map(x => x.id), [item.id], `${missed}회 중 ${i}`);
    r.data.screens[TOP] = IDLE;
    assert.deepEqual(r.busy(BOSS, 3).map(x => [x.id, x.kind, x.alertSeq]), [[item.id, 'role', 1]], `${missed}회 놓침`);
    assert.equal(r.sent.length, 1);
  }
  // 못 본 순회에는 2시간이 지나도 다시 알리지 않고, 읽힌 순회에 알린다.
  const late = rig({letters: [letter('m1', TOP)], screens: {[TOP]: IDLE, [BOSS]: IDLE}});
  late.run(31);
  late.data.screens[TOP] = null;
  late.busy(BOSS, 125);
  assert.equal(late.sent.length, 1);
  late.data.screens[TOP] = IDLE;
  assert.equal(late.busy(BOSS, 1)[0].alertSeq, 2);
  // 못 본 사이에 우편을 읽었으면 그 순회에 풀린다.
  const read = rig({letters: [letter('m1', TOP)], screens: {[TOP]: IDLE, [BOSS]: IDLE}});
  read.run(31);
  Object.assign(read.data, {letters: [], screens: {[TOP]: null, [BOSS]: IDLE}});
  assert.deepEqual(read.busy(BOSS, 1), []);
  // 한 레포 멈춤에 막힌 작업자도 함께 있었으면 둘 다 같은 알림에서 갈라진다.
  const both = rig({...running('demo/exec-a', MAKER), letters: [letter('m1', TOP)],
    screens: {[TOP]: IDLE, [BOSS]: IDLE, [MAKER]: limit()}});
  const [whole] = both.run(31);
  both.data.screens[TOP] = null;
  both.busy(BOSS, 1);
  both.data.screens[TOP] = IDLE;
  const split = both.busy(BOSS, 2);
  assert.deepEqual(split.map(x => x.roles[0]).sort(), [MAKER, TOP].sort());
  assert.ok(split.some(x => x.id === whole.id));
  assert.equal(both.sent.length, 1);
});

test('최상위가 업무를 갱신하거나 우편을 읽고 답하고 보내면 화면이 그대로여도 나아간 것이다', () => {
  const start = () => rig({screens: {[TOP]: IDLE, [BOSS]: IDLE}, letters: [letter('m1', TOP), letter('m2', TOP)],
    works: [work('demo/work-t', TOP, {by: TOP}), work('demo/work-b', BOSS, {by: BOSS})]});
  const now = r => at(r.now);
  const change = (r, index, extra) => {
    r.data.works = r.data.works.map((w, i) => i === index ? {...w, ...extra} : w);
  };
  const acts = {
    '업무 갱신': r => change(r, 0, {revision: 2, at: now(r)}),
    '남의 업무 갱신': r => change(r, 1, {revision: 2, at: now(r), by: TOP}),
    '차례 넘김': r => change(r, 1, {revision: 2, at: now(r), by: BOSS, turnBy: TOP, turnAt: now(r), turnOwner: BOSS}),
    '실행 기록': r => { r.data.cards = [card('demo/exec-n', MAKER, {by: TOP, at: now(r)})]; },
    '우편 읽음': r => { r.data.letters = r.data.letters.slice(0, 1); },
    '우편 답함': r => { r.data.letters = [r.data.letters[0], {...r.data.letters[1], replyStatus: 'answered'}]; },
    '우편 보냄': r => { r.data.letters = [...r.data.letters, letter('m3', BOSS, {by: TOP, t: now(r)})]; },
  };
  for (const [name, act] of Object.entries(acts)) {
    const r = start();
    r.run(29);
    act(r);
    assert.deepEqual(r.run(29), [], name);
    assert.equal(r.run(3).length, 1, `${name}: 그 뒤로 30분이 지나면 알린다`);
    // 화면을 못 읽은 순회에 남긴 기록도 센다.
    const blind = start();
    blind.run(29);
    act(blind);
    blind.data.screens[TOP] = null;
    blind.run(1);
    blind.data.screens[TOP] = IDLE;
    assert.deepEqual(blind.run(25), [], `${name}: 화면을 놓친 순회`);
  }
  // 다른 역할의 기록과 새로 도착한 우편은 최상위가 나아간 것이 아니다.
  const others = {
    '책임자가 아닌 역할의 갱신': r => change(r, 0, {revision: 2, at: now(r), by: BOSS}),
    '감시기의 갱신': r => change(r, 0, {revision: 2, at: now(r), by: 'watch'}),
    '우편 도착': r => { r.data.letters = [...r.data.letters, letter(`n${r.now}`, TOP, {by: BOSS, t: now(r)})]; },
  };
  for (const [name, act] of Object.entries(others)) {
    const r = start();
    for (let i = 0; i < 30; i++) { r.tick(); if (i % 5 === 3) act(r); }
    r.run(1);
    assert.deepEqual(r.items().map(i => [i.kind, i.reason, i.roles[0]]), [['role', 'unread-mail', TOP]], name);
  }
});

test('레포가 멈췄을 때 기다리는 역할은 사유도 첫 창도 되지 않는다', () => {
  const KEY = 'demo/exec-w', other = work('demo/work-b', BOSS), screens = {[MAKER]: limit(), [BOSS]: IDLE};
  const one = (extra, more) => rig({screens, works: [other], cards: [card(KEY, MAKER)], ...extra}).run(31, more)[0];
  const waiting = {
    hold: one({cards: [card(KEY, MAKER, {status: 'hold'})]}),
    '사용자 결정': one({waits: [{answerer: '@user', kind: 'decision', ids: [KEY, 'exec-w']}]}),
    '채팅 대기': one({}, {roleWaits: new Set([MAKER])}),
  };
  for (const [name, item] of Object.entries(waiting)) {
    assert.deepEqual([item.kind, item.reason, item.roles], ['repo', 'no-progress', [BOSS, TOP]], name);
    assert.equal(item.text, `demo · 진행 없음 — ${BOSS} 창 확인`, name);
  }
  const busy = one({});
  assert.deepEqual([busy.reason, busy.roles[0]], ['usage-limit', MAKER], '기다리지 않으면 그대로 사유다');
  const owns = one({cards: [card(KEY, MAKER), card('demo/exec-h', MAKER, {status: 'hold'})]});
  assert.deepEqual([owns.reason, owns.roles[0]], ['usage-limit', MAKER], '다른 할 일이 있으면 사유다');
  const boss = rig({...running(KEY, MAKER), screens: {[MAKER]: IDLE, [BOSS]: BROKEN}}).run(31)[0];
  assert.deepEqual([boss.reason, boss.roles[0]], ['api-error', BOSS], '할 일 없는 감독의 오류도 레포가 멈춘 까닭이다');
});

test('기다린 시간은 30분에 넣지 않는다: 대기 시각 만료·hold 해제·새로 맡은 일', () => {
  const until = {waitUntil: at(T0 + HOUR), waitUntilSetAt: at(T0)};
  const works = [work('demo/work-a', BOSS, until)];
  for (const [name, screen] of [['쉬는 화면', IDLE], ['한도 화면', limit()]]) {
    const cold = rig({works, screens: {[BOSS]: screen}});
    cold.tick(61);
    assert.deepEqual(cold.items(), [], `${name}: 처음 켠 순회`);
    assert.deepEqual(cold.run(28), [], name);
    assert.equal(cold.run(2).length, 1, name);
    const live = rig({works, screens: {[BOSS]: screen}});
    assert.deepEqual(live.run(89), [], `${name}: 계속 켜 둠`);
    assert.equal(live.run(3).length, 1, name);
  }
  const mail = rig({works, letters: [letter('m1', TOP, {workKey: 'demo/work-a'})], screens: {[TOP]: IDLE}});
  mail.tick(61);
  assert.deepEqual(mail.items(), [], '대기 중이던 업무의 우편');

  const KEY = 'demo/exec-a', held = [card(KEY, MAKER, {status: 'hold'})];
  for (const extra of [[], [work('demo/work-b', BOSS)]]) for (const minutes of [2, 45]) {
    const r = rig({works: extra, cards: [card(KEY, MAKER)], screens: {[MAKER]: limit(), [BOSS]: IDLE}});
    assert.equal(r.run(31).length, 1);
    r.data.cards = held;
    r.run(minutes);
    r.data.cards = [card(KEY, MAKER, {revision: 3})];
    const before = r.sent.length, name = `다른 일 ${extra.length} · hold ${minutes}분`;
    assert.deepEqual(r.run(29), [], name);
    assert.equal(r.sent.length, before, name);
    assert.equal(r.run(3)[0]?.roles[0], MAKER, name);
  }
  // 할 일이 없을 때 뜬 오류 화면도, 일을 받은 때부터 센다.
  const late = rig({...running(KEY, MAKER), screens: {[MAKER]: IDLE, [BOSS]: BROKEN}});
  late.busy(MAKER, 60);
  late.data.works = [...late.data.works, work('demo/work-b', BOSS)];
  assert.deepEqual(late.busy(MAKER, 29), []);
  assert.deepEqual(late.busy(MAKER, 3).map(i => [i.reason, i.roles[0]]), [['api-error', BOSS]]);
});

// 실행 없이 업무에만 걸린 대기. 같은 레포에는 최상위 감독이 맡은 다른 일이 있다. free는 대기가 풀린 뒤의 자료다.
const WORK_WAITS = (() => {
  const KEY = 'demo/exec-w', one = (extra = {}, more = {}) => ({works: [work('demo/work-a', BOSS, extra),
    work('demo/work-b', TOP)], cards: [], waits: [], ...more});
  const ids = ['work:demo/work-a'], executions = [{key: KEY}], free = one({revision: 2});
  return {
    '사용자 결정': [one({}, {waits: [{answerer: '@user', kind: 'decision', ids}]}), one()],
    '사용자 차례': [one({turnOwner: '@user', turnAt: at(T0)}),
      one({revision: 2, turnOwner: BOSS, turnAt: at(T0 + 25 * MIN)})],
    '업무 hold': [one({status: 'hold'}), free],
    '대기 시각': [one({waitUntil: at(T0 + 25 * MIN), waitUntilSetAt: at(T0)}), null],
    '--waiting': [one({waiting: {kind: 'external', label: '답', since: at(T0)}}), free],
    '실행 hold': [one({executions}, {cards: [card(KEY, MAKER, {status: 'hold'})]}),
      one({executions}, {cards: [card(KEY, MAKER, {status: 'done', revision: 2})]})],
  };
})();

test('업무에만 걸린 대기: 책임 감독은 풀릴 때까지 멈춤이 아니고, 풀린 뒤 30분을 새로 센다', () => {
  const TOP_BUSY = {[BOSS]: limit(), [TOP]: IDLE};
  for (const [name, [held, free]] of Object.entries(WORK_WAITS)) {
    // 대기 시각은 25분에 끝나므로, 계속 기다리는 경우는 만료를 뒤로 미룬 자료로 본다.
    const long = {...held, works: held.works.map(w => w.waitUntil ? {...w, waitUntil: at(T0 + 20 * HOUR)} : w)};
    const quiet = rig({...long, screens: {...TOP_BUSY}});
    assert.deepEqual(quiet.busy(TOP, 90), [], `${name}: 다른 일이 진행 중`);
    const whole = rig({...long, screens: {...TOP_BUSY}}).run(31);
    assert.deepEqual(whole.map(i => [i.kind, i.reason, i.roles]), [['repo', 'no-progress', [TOP]]],
      `${name}: 다른 일이 멈춤`);

    const r = rig({...held, screens: {...TOP_BUSY}});
    r.busy(TOP, 25);
    Object.assign(r.data, free);
    assert.deepEqual(r.busy(TOP, 29), [], `${name}: 풀린 지 30분 전`);
    assert.deepEqual(r.busy(TOP, 3).map(i => [i.kind, i.reason, i.roles]), [['role', 'usage-limit', [BOSS]]], name);
  }
});

test('업무 하나가 기다려도 다른 일을 맡은 감독은 그대로 본다: 직접 할 일이든 작업자에게 맡긴 업무든', () => {
  const run = running('demo/exec-m', MAKER, 'demo/work-m');
  for (const [name, [held]] of Object.entries(WORK_WAITS)) {
    const works = held.works.map(w => w.waitUntil ? {...w, waitUntil: at(T0 + 20 * HOUR)} : w);
    const own = rig({...held, works: [...works, work('demo/work-c', BOSS)],
      screens: {[BOSS]: limit(), [TOP]: IDLE}});
    assert.deepEqual(own.busy(TOP, 31).map(i => [i.reason, i.roles]), [['usage-limit', [BOSS]]], `${name} · 직접 할 일`);
    const lead = rig({...held, works: [...works, ...run.works], cards: [...held.cards, ...run.cards],
      screens: {[BOSS]: limit(), [MAKER]: IDLE, [TOP]: IDLE}});
    assert.deepEqual(lead.busy(MAKER, 31).map(i => [i.reason, i.roles]), [['usage-limit', [BOSS]]],
      `${name} · 맡긴 업무`);
  }
  const done = rig({works: [work('demo/work-a', BOSS, {status: 'done'}), work('demo/work-b', TOP)],
    screens: {[BOSS]: limit(), [TOP]: IDLE}});
  assert.equal(done.busy(TOP, 31).length, 1, '끝난 업무는 대기가 아니다');
});

test('내부 상태 파일이 일부만 깨져도 던지지 않고 처음 켠 것처럼 다시 시작한다', () => {
  const store = memoryStore();
  const r = rig({store, ...running('demo/exec-a', MAKER), letters: [letter('m1', TOP)],
    screens: {[MAKER]: limit(), [BOSS]: IDLE, [TOP]: IDLE}});
  const [item] = r.run(160), good = store.box.state;
  assert.equal(item.alertSeq, 2);
  const damage = {
    '빈 항목': s => { s.items = [null]; },
    '역할 목록 없음': s => { delete s.items[0].roles; },
    '시작 시각 글자': s => { s.items[0].startedMs = '어제'; },
    '시작 시각 범위 밖': s => { s.items[0].startedMs = 1e300; },
    '모르는 사유': s => { s.items[0].reason = '몰라'; },
    '알림 셈 없음': s => { delete s.items[0].sinceAlertMs; },
    '초기화 시각 깨짐': s => { s.items[0].resetsAt = '곧'; },
    '레포 칸': s => { s.repos.demo = null; },
    '레포 시각 범위 밖': s => { s.repos.demo.since = 1e300; },
    '역할 칸': s => { s.roles[MAKER] = null; },
    '막힘 칸': s => { s.roles[MAKER].block = {}; },
    '막힌 시각 범위 밖': s => { s.roles[MAKER].block.since = 1e300; },
    '붙잡은 초기화 시각': s => { s.roles[MAKER].block.reset = {resetsAt: '곧'}; },
    '우편 셈': s => { s.letters.m1 = '오래'; },
    '못 읽은 횟수': s => { delete s.misses; },
  };
  for (const [name, breakIt] of Object.entries(damage)) {
    const state = JSON.parse(good);
    breakIt(state);
    store.box.state = JSON.stringify(state);
    r.restart();
    const items = r.run(3);
    assert.deepEqual(items.map(i => [i.reason, i.roles[0], i.alertSeq]), [['usage-limit', MAKER, 1]], name);
  }
  store.box.state = good;
  r.restart();
  const [kept] = r.run(1);
  assert.deepEqual([kept.id, kept.alertSeq], [item.id, 2], '멀쩡한 상태는 그대로 잇는다');
});

test('--waiting 업무라도 거기 이어진 우편을 켜진 역할이 읽지 않으면 멈춤이다', () => {
  const WORK = 'demo/work-a', waiting = {kind: 'external', label: '외부 답', since: at(T0)};
  const run = (mail, extra = {}, more = {}) => rig({works: [work(WORK, BOSS, {waiting})],
    screens: {[BOSS]: IDLE, [TOP]: IDLE}, letters: mail ? [letter('m1', BOSS, {workKey: WORK, by: MAKER, ...mail})] : [], ...extra}).run(31, more);
  assert.deepEqual(run({}).map(i => [i.kind, i.reason]), [['repo', 'no-progress']]);
  const done = {cards: [card('demo/exec-a', MAKER, {status: 'done'})]};
  const quiet = {'우편 없음': run(null), '감시기 우편': run({by: 'watch'}), '기록용': run({notificationOnly: true}),
    '읽음': run({read: true}), '이전 세대': run({previousGeneration: true}), '다른 업무': run({workKey: 'demo/work-z'}),
    '사용자 앞': run({role: '@user', currentRecipient: '@user'}),
    '관계표 밖': run({role: '떠난-감독', currentRecipient: '떠난-감독'}),
    '끝난 실행': run({executionKey: 'demo/exec-a'}, done),
    '자유 세션': run({}, {}, {profiles: new Map([[BOSS, 'solo']])}),
    '채팅 대기': run({}, {}, {roleWaits: new Set([BOSS])})};
  for (const [name, items] of Object.entries(quiet)) assert.deepEqual(items, [], name);
  // 방금 온 우편 때문에 오래전에 적은 업무가 처음 켠 순회에 바로 울리지 않는다.
  const fresh = rig({works: [work(WORK, BOSS, {waiting})], screens: {[BOSS]: limit()},
    letters: [letter('m1', BOSS, {workKey: WORK, t: at(T0 + 3 * HOUR)})]});
  fresh.tick(181);
  assert.deepEqual(fresh.items(), []);
});

test('초기화 시각: 이전 안내에서 가져오지 않고, 찌꺼기·너무 큰 값은 모름이다', () => {
  const old = '  └ 도구 출력: limit resets 5pm', options = {now: T0, timeZone: ZONE};
  const reset = (...rows) => {
    const screen = [old, '', ...rows, '', '› Ask Codex to do anything', ''].join('\n'), found = classifyScreen(screen);
    assert.equal(found?.reason, 'usage-limit', rows.join('/'));
    const value = findReset(screen, found.line, options);
    return value && at(value.at);
  };
  const HIT = "■ You've hit your usage limit.", three = '2026-11-17T06:00:00.000Z';
  assert.equal(reset(`${HIT} Try again later.`), null, '현재 줄에 시각이 없다');
  assert.equal(reset(`${HIT} resets soon`), null, '첫 resets를 못 읽었다');
  assert.equal(reset(`${HIT} resets soon`, '  limit resets 5pm'), null, '다음 줄로 넘어가지 않는다');
  assert.equal(reset(`${HIT} resets 3pm`), three);
  assert.equal(reset(`${HIT} resets`, '  3pm'), three, '줄 끝에서 접힌 시각');
  assert.equal(reset(HIT, '  Try again at 3:00 PM.'), three, '바로 이어진 줄');
  const above = claude('  ⚠ Usage limit reached · limit resets 5pm', "∷ You've hit your session limit.");
  assert.equal(findReset(above, "∷ You've hit your session limit.", options), null, '위쪽 안내');

  const read = text => { const value = parseReset(text, options); return value && at(value.at); };
  for (const text of ['Resets in 20m:garbage.', 'Resets in 1h15m:garbage', 'Resets in 1h 20m:garbage',
    'Resets in 20m/5', 'Resets in 9999999999999h', 'Resets in 366d', `Resets in ${'9'.repeat(400)}h`, 'Retry-After: 99999999999999999999',
    'try again in 20m:garbage']) assert.equal(read(text), null, text.slice(0, 40));
  for (const [text, ms] of [['Resets in 365d', 365 * 24 * HOUR], ['Resets in 1h15m59s.', 75 * MIN + 59_000],
    ['Resets in 20m · /upgrade', 20 * MIN], ['Resets in 2 hours, 5 minutes', 125 * MIN]]) {
    assert.equal(read(text), at(T0 + ms), text);
  }
  for (const bad of [NaN, Infinity, 9e15]) {
    assert.equal(pinReset(null, {key: 'x', relative: true, at: bad}, T0), null);
  }
  const r = rig({...running('demo/exec-a', MAKER), screens: {[BOSS]: IDLE,
    [MAKER]: codex(`${HIT} Resets in 9999999999999h`)}});
  assert.equal(r.run(31)[0].resetsAt, null);
  assert.match(r.sent[0].message, /초기화 시각 모름/u);
});

// ---- 시드 고정 생성기 ----
// 판정을 다시 구현해 비교하지 않는다. 알림 기록과 id만 보고 아래 다섯 가지가 깨지지 않는지 본다.
// 멈춤이 이어지는지·풀렸는지는 제품이 준 id가 아니라 생성기가 만든 화면·기록으로 안다.
const SEEDS = 400;
const pick = (r, list) => list[Math.floor(r() * list.length)];
const WAITERS = ['decision', 'user-turn', 'chat', 'hold-card', 'hold-work', 'wait-until', 'waiting'];

function waitingCase(kind, r) {
  const KEY = 'demo/exec-a', WORK = 'demo/work-a';
  const base = running(KEY, MAKER), alone = extra => ({works: [work(WORK, BOSS, extra)], cards: []});
  switch (kind) {
    case 'decision': return {...base, waits: [{answerer: '@user', kind: 'decision',
      ids: r() < 0.5 ? [`work:${WORK}`] : [KEY, 'exec-a', `work:${WORK}`]}]};
    case 'user-turn': return {...base, works: [{...base.works[0], turnOwner: '@user', turnAt: at(T0)}]};
    case 'chat': return {...alone({}), roleWaits: new Set([BOSS])};
    case 'hold-card': return {...base, cards: [card(KEY, MAKER, {status: 'hold'})]};
    case 'hold-work': return {...base, works: [{...base.works[0], status: 'hold'}]};
    case 'wait-until': return {...base,
      works: [{...base.works[0], waitUntil: at(T0 + 23 * HOUR), waitUntilSetAt: at(T0)}]};
    default: return alone({waiting: {kind: 'external', label: '답', since: at(T0)}});
  }
}

test(`생성기 불변식 1: 기다리는 일은 화면·절전·재시작·읽기 실패가 섞여도 알리지 않는다 (${SEEDS} 시드)`, () => {
  for (let seed = 1; seed <= SEEDS; seed++) {
    const r = rng(seed * 31 + 7), kind = WAITERS[seed % WAITERS.length], data = waitingCase(kind, r);
    const g = rig({...data, screens: {}});
    for (let i = 0; i < 60; i++) {
      const screens = [IDLE, limit(), LOGIN, TOKEN, BROKEN, null, undefined];
      for (const role of [MAKER, BOSS, TOP]) g.data.screens[role] = pick(r, screens);
      if (r() < 0.05) g.restart();
      const failures = [{waits: null}, {cards: null}, {letters: null}, {errors: {hierarchy: 'x'}}];
      const broken = r() < 0.1 ? pick(r, failures) : {};
      g.tick(pick(r, [1, 1, 5]), {slept: r() < 0.05, ...broken});
      assert.deepEqual(g.items(), [], `시드 ${seed} ${kind} 순회 ${i}`);
    }
    assert.equal(g.sent.length, 0, `시드 ${seed}`);
  }
});

test(`생성기 불변식 1: 다른 일이 멈춘 레포에서도 기다리는 역할은 탓하지 않고, 풀린 뒤 30분을 새로 센다 (${SEEDS} 시드)`, () => {
  let blamedOthers = 0, afterRelease = 0;
  const KEY = 'demo/exec-a', WORK = 'demo/work-a', other = work('demo/work-b', BOSS);
  const waits = {
    hold: {cards: [card(KEY, MAKER, {status: 'hold'})]},
    decision: {waits: [{answerer: '@user', kind: 'decision', ids: [KEY, 'exec-a']}]},
    chat: {roleWaits: new Set([MAKER])},
    until: {works: [other, work(WORK, BOSS,
      {executions: [{key: KEY}], waitUntil: at(T0 + 20 * HOUR), waitUntilSetAt: at(T0)})]},
  };
  // 실행 없이 업무에만 걸린 대기. 책임자가 곧 기다리는 역할이다.
  const own = (extra = {}, more = {}) => ({works: [other, work(WORK, MAKER, extra)], cards: [], ...more});
  const ownWaits = {
    '업무 결정': own({}, {waits: [{answerer: '@user', kind: 'decision', ids: [`work:${WORK}`]}]}),
    '업무 차례': own({turnOwner: '@user', turnAt: at(T0)}), '업무 hold': own({status: 'hold'}),
    '업무 시각': own({waitUntil: at(T0 + 20 * HOUR), waitUntilSetAt: at(T0)}),
    '업무 waiting': own({waiting: {kind: 'external', label: '답', since: at(T0)}}),
  };
  Object.assign(waits, ownWaits);
  for (let seed = 1; seed <= SEEDS; seed++) {
    const r = rng(seed * 43 + 9), kind = Object.keys(waits)[seed % Object.keys(waits).length];
    const free = ownWaits[kind] ? own({}, {waits: []}) : {works: [work(WORK, BOSS, {executions: [{key: KEY}]}), other], cards: [card(KEY, MAKER)], waits: []};
    const stuck = pick(r, [limit(), LOGIN, TOKEN, BROKEN]);
    const {roleWaits, ...parts} = {...free, ...waits[kind]};
    const g = rig({...parts, screens: {[MAKER]: stuck, [BOSS]: IDLE}}), more = roleWaits ? {roleWaits} : {};
    let sec = 1, bossBusy = false;
    for (let i = 0; i < 50; i++) {
      if (r() < 0.05) bossBusy = !bossBusy;
      g.data.screens[BOSS] = bossBusy ? working(++sec) : IDLE;
      g.data.screens[MAKER] = r() < 0.05 ? null : stuck;
      if (r() < 0.04) g.restart();
      g.tick(pick(r, [1, 2, 3]), {slept: i > 0 && r() < 0.03, ...more});
      for (const item of g.items()) {
        blamedOthers++;
        assert.equal(item.roles.includes(MAKER), false, `시드 ${seed} ${kind} 순회 ${i}`);
      }
    }
    Object.assign(g.data, free);
    g.data.screens[MAKER] = stuck;
    let since = 0;
    while (since < 40) {
      const minutes = pick(r, [1, 2, 3]);
      g.data.screens[BOSS] = bossBusy ? working(++sec) : IDLE;
      g.tick(minutes);
      since += minutes;
      if (since < 30) assert.deepEqual(g.items(), [], `시드 ${seed} ${kind} 풀린 지 ${since}분`);
    }
    if (g.items()[0]?.roles[0] === MAKER) afterRelease++;
  }
  assert.ok(blamedOthers > 1000, `${blamedOthers}`);
  assert.equal(afterRelease, SEEDS, '풀린 뒤 30분이 지나면 그 역할을 알린다');
});

test(`생성기 불변식 2·3·4: 이어지는 멈춤은 2시간 안에 다시 울리지 않고 먼저 시작한 값을 잇는다 (${SEEDS} 시드)`, () => {
  let alerts = 0, merges = 0, splits = 0, grown = 0, renewed = 0, restarts = 0;
  for (let seed = 1; seed <= SEEDS; seed++) {
    const r = rng(seed * 101 + 3);
    const works = [work('demo/work-a', BOSS, {executions: [{key: 'demo/exec-a'}, {key: 'demo/exec-b'}]})];
    const g = rig({works, cards: [card('demo/exec-a', MAKER), card('demo/exec-b', CHECKER)],
      screens: {[MAKER]: pick(r, [limit(), LOGIN, TOKEN]), [CHECKER]: IDLE, [BOSS]: IDLE}});
    let sec = 1, bossBusy = false, awake = 0, before = [], started = false;
    const alertedAt = new Map(), seen = new Set(); // id → 마지막 알림 때의 깨어 있던 시간
    for (let i = 0; i < 90; i++) {
      if (r() < 0.08) bossBusy = !bossBusy;
      if (r() < 0.06) g.data.screens[MAKER] = pick(r, [limit(), LOGIN, TOKEN, IDLE, working(++sec)]);
      if (r() < 0.06) g.data.screens[CHECKER] = pick(r, [limit(), LOGIN, TOKEN, IDLE]);
      g.data.screens[BOSS] = bossBusy ? working(++sec) : r() < 0.03 ? null : IDLE;
      if (r() < 0.04) { g.restart(); restarts++; }
      // 처음 켠 순회는 기록 시각으로 세므로(콜드 스타트) 절전은 한 번 읽은 뒤부터 섞는다.
      const slept = r() < 0.05 && started, minutes = slept ? 400 : pick(r, [1, 2, 3]);
      const broken = r() < 0.04 ? {cards: null} : {};
      const {status: {items}, alerted} = g.tick(minutes, {slept, ...broken});
      const where = `시드 ${seed} 순회 ${i}`;
      started ||= broken.cards === undefined;
      if (!slept) awake += minutes * MIN;
      assert.equal(new Set(items.map(x => x.id)).size, items.length, `${where} 같은 id 둘`);
      for (const id of alerted) {
        alerts++;
        if (alertedAt.has(id)) assert.ok(awake - alertedAt.get(id) >= REALERT_EVERY_MS, `${where} 2시간 안 중복`);
        alertedAt.set(id, awake);
      }
      const opened = items.filter(x => alerted.includes(x.id) && x.alertSeq === 1);
      if (slept) assert.deepEqual(opened, [], `${where} 잠든 시간으로 새 멈춤을 만듦`);
      const old = new Map(before.map(x => [x.id, x]));
      for (const item of items) {
        const same = old.get(item.id);
        if (same) assert.equal(item.since, same.since, `${where} 시작 시각이 바뀜`);
        else assert.equal(seen.has(item.id), false, `${where} 풀린 id를 다시 씀`);
        if (!same && before.length === 0) {
          assert.equal(item.alertSeq, 1, where);
          if (seen.size) renewed++;
        }
        seen.add(item.id);
      }
      if (before.length > 1 && items.length === 1 && items[0].kind === 'repo') {
        merges++;
        assert.equal(items[0].id, before[0].id, `${where} 먼저 시작한 항목을 잇지 않음`);
        assert.ok(!alerted.length || items[0].alertSeq === before[0].alertSeq + 1, where);
      }
      if (before.length === 1 && before[0].kind === 'role' && items.length === 1 && items[0].kind === 'repo') {
        grown++;
        assert.equal(items[0].id, before[0].id, `${where} 역할 멈춤이 레포로 커지며 id가 바뀜`);
      }
      if (before.length === 1 && before[0].kind === 'repo' && items.length && items[0].kind === 'role') {
        splits++;
        assert.ok(items.some(x => x.id === before[0].id), `${where} 줄어들며 id를 잃음`);
        assert.ok(items.every(x => x.alertSeq >= before[0].alertSeq && x.since === before[0].since), where);
      }
      before = items;
    }
  }
  // 생성기가 실제로 그 경우들을 만들었는지 확인한다(빈 시험 방지).
  for (const [name, count] of Object.entries({alerts, merges, splits, grown, renewed, restarts})) {
    assert.ok(count > 20, `${name} ${count}번뿐`);
  }
});

// 한 역할의 멈춤이 끊기지 않고 이어지는 동안만 본다. 그래서 id와 무관하게 "같은 멈춤"을 시험이 안다.
test(`생성기 불변식 2·4: 끊기지 않은 멈춤 하나는 화면을 놓쳐도 id가 하나이고, 실제로 풀리면 바로 사라진다 (${SEEDS} 시드)`, () => {
  let reminded = 0, missed = 0, freed = 0, moves = 0;
  for (let seed = 1; seed <= SEEDS; seed++) {
    const r = rng(seed * 73 + 5), byMail = seed % 2 === 0, stuck = byMail ? TOP : MAKER;
    const shown = byMail ? IDLE : pick(r, [limit(), LOGIN, TOKEN]);
    const base = byMail ? {letters: [letter('m1', TOP)]} : running('demo/exec-a', MAKER);
    const g = rig({...base, screens: {[stuck]: shown, [BOSS]: IDLE}});
    let sec = 1, bossBusy = false, awake = 0, last = null, id = null, kind = null;
    g.tick();
    for (let i = 0; i < 110; i++) {
      if (r() < 0.12) bossBusy = !bossBusy;
      g.data.screens[BOSS] = bossBusy ? working(++sec) : IDLE;
      g.data.screens[stuck] = r() < 0.12 ? null : shown;
      if (g.data.screens[stuck] === null) missed++;
      if (r() < 0.04) g.restart();
      const minutes = pick(r, [1, 2, 3]), where = `시드 ${seed} 순회 ${i}`;
      const {status: {items}, alerted} = g.tick(minutes, r() < 0.04 ? {works: null} : {});
      awake += minutes * MIN;
      if (alerted.length) {
        assert.equal(alerted.length, 1, where);
        if (last !== null) { reminded++; assert.ok(awake - last >= REALERT_EVERY_MS, `${where} 2시간 안 중복`); }
        last = awake;
      }
      if (id === null && !items.length) continue;
      id ??= items[0].id;
      assert.deepEqual(items.map(x => x.id), [id], `${where} 이어지는 멈춤이 사라지거나 id가 바뀜`);
      if (kind && kind !== items[0].kind) moves++;
      kind = items[0].kind;
    }
    assert.ok(id, `시드 ${seed} 멈춤을 잡지 못함`);
    // 실제로 풀린다: 우편을 읽거나 막힌 역할이 다시 일한다. 다른 역할의 화면은 놓쳐도 된다.
    g.data.screens[stuck] = byMail ? shown : working(++sec);
    if (byMail) g.data.letters = [];
    g.data.screens[BOSS] = pick(r, [IDLE, null, working(++sec)]);
    assert.deepEqual(g.tick().status.items, [], `시드 ${seed} 풀렸는데 남음`);
    freed++;
    Object.assign(g.data, {letters: byMail ? [letter('m2', TOP, {t: at(g.now)})] : []});
    Object.assign(g.data.screens, {[stuck]: shown, [BOSS]: IDLE});
    assert.deepEqual(g.run(29), [], `시드 ${seed} 풀린 뒤 30분 전`);
    assert.notEqual(g.run(3)[0].id, id, `시드 ${seed} 풀린 id를 다시 씀`);
  }
  for (const [name, count] of Object.entries({reminded, missed, freed, moves})) {
    assert.ok(count > 100, `${name} ${count}번뿐`);
  }
});

test(`생성기 불변식 5: 최상위 역할이 일하는 중이면 우편이 오래 쌓여도 멈춤이 아니다 (${SEEDS} 시드)`, () => {
  let quiet = 0;
  const did = {screen: 0, work: 0, read: 0, send: 0, blind: 0};
  for (let seed = 1; seed <= SEEDS; seed++) {
    const r = rng(seed * 57 + 11), g = rig({letters: [letter('m0', TOP)], screens: {[TOP]: working(1), [BOSS]: IDLE},
      works: seed % 2 ? [work('demo/work-t', TOP, {by: TOP})] : []});
    let sec = 1, still = 0;
    for (let i = 0; i < 70; i++) {
      if (r() < 0.1) g.data.letters = [...g.data.letters, letter(`m${i + 1}`, TOP, {t: at(g.now)})];
      // 일하는 화면 사이에 최대 25분까지 조용한 구간을 섞는다.
      const minutes = pick(r, [1, 2, 3]);
      if (still + minutes <= 25 && r() < 0.6) { still += minutes; g.data.screens[TOP] = IDLE; quiet++; }
      else {
        still = 0;
        // 나아간 증거는 일하는 화면이거나, 화면은 그대로인 채 남긴 업무·우편 기록이다. 그 순회의 화면은 놓칠 수도 있다.
        const mine = g.data.letters.filter(l => l.role === TOP);
        const act = pick(r, ['screen', 'send', ...(seed % 2 ? ['work'] : []), ...(mine.length > 1 && i ? ['read'] : [])]);
        did[act]++;
        g.data.screens[TOP] = act === 'screen' ? working(++sec) : i && r() < 0.2 ? (did.blind++, null) : IDLE;
        if (act === 'work') g.data.works = [work('demo/work-t', TOP, {by: TOP, revision: i + 2, at: at(g.now + MIN)})];
        if (act === 'read') g.data.letters = g.data.letters.filter(l => l !== mine[0]);
        if (act === 'send') g.data.letters = [...g.data.letters, letter(`s${i}`, BOSS, {by: TOP, t: at(g.now + MIN)})];
      }
      if (r() < 0.03) g.restart();
      g.tick(minutes);
      assert.deepEqual(g.items(), [], `시드 ${seed} 순회 ${i}`);
    }
  }
  assert.ok(quiet > 1000);
  for (const [name, count] of Object.entries(did)) assert.ok(count > 200, `${name} ${count}번뿐`);
});

// ---- 감시기·명령 연결 ----
// 실제 원장(SQLite)·카드·업무 저장소와 감시기의 판독기를 그대로 쓰고, 화면·시계만 가짜다.
const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const ROLES = [TOP, BOSS, MAKER, OTHER_TOP];

function liveHome(name) {
  const home = fs.mkdtempSync(path.join(process.env.KADAN_HOME, `${name}-`)), t = new Date().toISOString();
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  ROLES.forEach((role, i) => appendLedger({kind: 'start', role, session: session(role), panePid: i + 1, t}, home));
  const works = new WorkStore(home), cards = new CardStore(home), KEY = 'demo/exec-1', WORK = 'demo/w1';
  works.create({key: WORK, title: '업무', goal: '결과', scope: '범위', acceptance: '기준', owner: BOSS, repoPath: home,
    board: 'demo', by: BOSS});
  cards.create({repo: 'demo', id: 'exec-1', repoPath: home, body: '# exec-1', by: BOSS});
  works.change(WORK, 'link', {execution: KEY, phase: 'implementation', round: 1}, {revision: 1, by: BOSS, note: '연결'});
  const ready = cards.update(KEY, {status: 'ready', scope: '범위'}, {revision: 1, by: BOSS, note: '승인'});
  cards.update(KEY, {status: 'assigned', role: MAKER, board: 'demo', rallyId: 'w1', rallyTitle: '묶음', rallyRound: '1',
    rallyStep: 'implementation'}, {revision: ready.revision, by: BOSS, note: '발령'});
  appendLedger({kind: 'send', role: MAKER, session: session(MAKER), taskId: 'exec-1', executionKey: KEY, by: BOSS, t}, home);
  // 다른 레포에는 최상위 감독이 읽지 않은 편지만 있다.
  appendLedger({kind: 'send', mailId: 'm1', role: OTHER_TOP, by: '비서', transport: 'mailbox', message: '본문비밀', t}, home);
  return home;
}

// 1분 순회를 cycles번 돈다. 순회마다 전체 읽기 횟수와 원장 조회 연결 수를 모은다.
async function liveWatch(home, {cycles, stoppedWatch, readDecisions = () => []}) {
  const stores = createWatchStoreReaders(home), controller = new AbortController(), epoch = Date.now() + 1_000;
  const mail = createWatchMailReader(home, null,
    {readCards: stores.cards.read, readWorks: stores.works.read, readRoles: () => []});
  const reads = cycleReads({readEntries: mail.readEntries, readCards: stores.cards.read, readWorks: stores.works.read,
    version: () => storageVersion(home)});
  const screens = {[MAKER]: claude("∷ You've hit your session limit · resets", '  3pm (Asia/Seoul)')};
  const costs = [], printed = [], delivered = [];
  // 경보·본인 알림은 운영 전송기로 보내 원장에 우편으로 남긴다. 창에 붙여 넣는 끝만 가짜다.
  const floor = {name: 'fake', alive: () => true, list: () => ROLES.map((role, i) => ({session: session(role), pid: i + 1})),
    read: name => screens[name.slice(6)] ?? IDLE};
  const senders = createWatchSenders(reads.readEntries, {selectedFloor: floor, home,
    send: ({role, message, notificationOnly}) => {
      delivered.push(role);
      appendLedger({kind: 'send', mailId: `w${delivered.length}`, role, session: session(role), by: 'watch', message,
        notificationOnly, t: at(epoch + minute * MIN)}, home);
    }});
  let minute = 0, opens = watchLedgerQueryStats.opens;
  const end = reads.end;
  reads.end = () => {
    costs.push({...reads.stats(), opens: watchLedgerQueryStats.opens - opens});
    opens = watchLedgerQueryStats.opens;
    end();
  };
  await runWatch({
    home, signal: controller.signal, intervalMs: MIN, stallN: 5, stallAfterMs: 5 * MIN, parents: PARENTS,
    routes: new Map(), superRole: TOP, now: () => epoch + minute * MIN,
    floor, sendAlert: senders.sendAlert, sendNudge: senders.sendNudge,
    readEntries: reads.readEntries, readMailLetters: mail.letters, projectEntries: mail.project, reads,
    readCards: reads.readCards, readWorks: reads.readWorks, readDecisions,
    record: entry => appendLedger({...entry, t: at(epoch + minute * MIN)}, home),
    print: line => printed.push(line),
    spawn: () => ({status: 0, stdout: '', stderr: ''}),
    sleep: async () => { await setImmediate(); if (++minute >= cycles) controller.abort(); }, stoppedWatch,
  });
  return {costs, printed, delivered};
}

test('깨어 있던 시계: 맥은 커널 절대 시계를 ms로 읽고, 출력이 다르거나 실패하면 모름이다', () => {
  const read = (stdout, status = 0) => readAwakeMs(() => ({status, stdout}), 'darwin');
  assert.equal(read('24000000\n28766797353332 69344742000000\n'), 2889364250);
  assert.equal(read('1000000000\n5 7000000\n'), 7);
  for (const bad of ['', undefined, '24000000\n', '0\n1 2\n', '24000000\n1\n'])
    assert.equal(read(bad), null, String(bad));
  assert.equal(read('24000000\n1 2\n', 1), null);
  assert.equal(readAwakeMs(() => { throw new Error('없음'); }, 'darwin'), null);
  assert.ok(readAwakeMs(() => assert.fail('리눅스는 외부 명령을 부르지 않는다'), 'linux') > 0);
  assert.ok(readAwakeMs() > 0, '이 기계에서 실제로 읽힌다');
});

// 순회 도중 맥이 잠들면 잠든 시간도 순회가 일한 시간처럼 보인다(KDN-TODO-1031). 벽시계·재는 시계는 잠든 동안에도 가고,
// 깨어 있던 시계(awakeNow)만 멈춘다. 9분 쉬던 역할의 순회에 21분을 끼워 넣고, 첫 알림이 몇 분에 나가는지 본다.
async function firstNotice({asleep = 0, busy = 0, awakeNow = clock => clock.awake}) {
  const controller = new AbortController(), clock = {wall: 0, awake: 0}, sent = [];
  const pass = (ms, awake = ms) => { clock.wall += ms;clock.awake += awake; };
  const watch = createStoppedWatch({home: 'unused', store: memoryStore(), intervalMs: MIN, timeZone: ZONE, env: {},
    notify: () => { sent.push(clock.wall / MIN);return null; }});
  const data = running('demo/exec-a', MAKER);
  let cycle = 0;
  await runWatch({
    signal: controller.signal, intervalMs: MIN, stallN: 5, stallAfterMs: 5 * MIN, parents: PARENTS, routes: new Map(),
    superRole: TOP, now: () => T0 + clock.wall, measure: () => clock.wall, awakeNow: () => awakeNow(clock),
    floor: {name: 'fake', alive: () => true, read: () => IDLE, list: () => {
      if (cycle === 9) { pass(asleep * MIN, 0);pass(busy * MIN); }
      return [MAKER, BOSS].map((role, i) => ({session: session(role), pid: i + 1}));
    }},
    readEntries: () => [], readCards: () => data.cards, readWorks: () => data.works, sendAlert: () => {},
    record: () => {}, print: () => {}, spawn: () => ({status: 0, stdout: '', stderr: ''}), stoppedWatch: watch,
    sleep: async () => { await setImmediate();pass(MIN);if (++cycle >= 60 || sent.length) controller.abort(); }});
  return sent[0];
}

test('순회 도중 맥이 잠든 시간은 멈춘 시간에 더하지 않고, 오래 일한 순회와 진짜 멈춤은 그대로 센다(KDN-TODO-1031)', async () => {
  assert.equal(await firstNotice({}), 30, '잠들지 않음');
  assert.equal(await firstNotice({busy: 21}), 31, '깨어서 21분 일한 순회는 센다');
  assert.equal(await firstNotice({asleep: 21}), 51, '잠든 21분을 뺀 30분에 알린다');
  assert.equal(await firstNotice({asleep: 21, busy: 10}), 51, '한 순회에 섞여 있으면 잠든 만큼만 뺀다');
  // 깨어 있던 시계를 못 읽으면 예전처럼 다 센다. 진짜 멈춤을 놓치지 않는 쪽이다.
  assert.equal(await firstNotice({asleep: 21, awakeNow: () => null}), 31, '시계를 못 읽음');
  let reads = 0;
  assert.equal(await firstNotice({awakeNow: clock => ++reads % 3 ? clock.awake : null}), 30, '읽다 말다 해도 늦지 않는다');
});

// slept는 "이 간격에 잠이 섞였다"만 알려 준다. 깨어 있던 시계가 있으면 간격을 통째로 버리지 않고 깨어 있던 만큼만 센다.
test('잠든 간격도 깨어 있던 시계가 있으면 깨어 있던 시간은 센다. 시계가 없으면 예전처럼 버린다(KDN-TODO-1031)', () => {
  // 20분 쉰 뒤 480분 간격이 하나 끼고, 그 뒤 몇 순회(분) 만에 알리는지 본다.
  const after = awakeInGap => {
    const r = rig({...running('demo/exec-a', MAKER), screens: {[MAKER]: IDLE, [BOSS]: IDLE}});
    let awake = 0, more = 0;
    const clock = minutes => awakeInGap === null ? {} : {awakeAt: awake += minutes * MIN};
    for (let i = 0; i < 20; i++) r.tick(1, clock(1));
    r.tick(480, {slept: true, ...clock(awakeInGap)});
    while (!r.sent.length && more < 40) { r.tick(1, clock(1)); more++; }
    return more;
  };
  const without = after(null);
  assert.equal(after(0), without, '내내 잠든 간격은 버린다');
  assert.equal(after(1), without - 1, '순회 사이 잠자기: 깨어 있던 1분만 센다');
  assert.equal(after(6), without - 6, '잠과 6분 일이 섞인 간격: 6분을 잃지 않는다');
});

test('감시기 연결: 실제 판독기로 순회하면 기록 파일과 맥 알림 한 통이 나오고 원장을 더 읽지 않는다', async t => {
  const cycles = 33, plain = await liveWatch(liveHome('plain'), {cycles, stoppedWatch: null});
  const home = liveHome('wired'), sink = path.join(home, 'sink.jsonl'), env = {KADAN_NOTIFY: 'off', KADAN_TEST_NOTIFY_SINK: sink};
  const watch = createStoppedWatch({home, intervalMs: MIN, timeZone: ZONE, notify: m => systemNotify(m, spawnSync, env)});
  const results = [];
  const wired = await liveWatch(home, {cycles, stoppedWatch: {tick(input) {
    const result = watch.tick(input);
    results.push(result.status);
    return result;
  }}});
  assert.deepEqual(wired.printed.filter(line => line.includes('멈춤 판정') || line.includes('멈춤 알림')), []);
  assert.equal(results.length, cycles);
  for (const status of results) assert.deepEqual([status.problem, status.unreadable], [null, []]);
  assert.equal(wired.costs.length, cycles);
  assert.ok(wired.delivered.includes(BOSS), '멈춘 동안 감시기 우편이 실제로 원장에 쌓였다');
  assert.deepEqual(wired.delivered, plain.delivered);
  const total = ({costs}) => costs.reduce((sum, row) => {
    for (const [name, count] of Object.entries(row)) sum[name] = (sum[name] ?? 0) + count;
    return sum;
  }, {});
  t.diagnostic(`${cycles}순회 읽기 합계 연결 전 ${JSON.stringify(total(plain))} 연결 뒤 ${JSON.stringify(total(wired))}`);
  assert.ok(total(plain).entries > 0, '읽기 횟수를 실제로 셌다');
  assert.deepEqual(wired.costs, plain.costs, '순회마다 전체 읽기·원장 조회 연결 수가 연결 전과 같다');

  const sent = fs.readFileSync(sink, 'utf8').trim().split('\n').map(line => JSON.parse(line).message);
  assert.deepEqual(sent, ['[카단 멈춤] 2건 — demo: demo-가-작업자 사용 한도 소진 (15:00 초기화)'
    + ' / rottie: rottie-슈퍼감독 미확인 우편 방치']);
  assert.equal(fs.existsSync(path.join(home, 'notify-log.jsonl')), false, '사용자 알림 통로를 타지 않는다');

  const out = spawnSync(process.execPath, [CLI, 'stopped', '--json'], {encoding: 'utf8',
    env: {...process.env, KADAN_HOME: home, KADAN_WINDOW: ''}});
  assert.deepEqual([out.status, out.stderr, out.stdout.trimEnd().includes('\n')], [0, '', false]);
  const status = JSON.parse(out.stdout);
  assert.deepEqual(status, JSON.parse(fs.readFileSync(path.join(home, STATUS_FILE), 'utf8')));
  assert.deepEqual(status.items.map(i => [i.repo, i.kind, i.reason, i.roles[0], i.alertSeq]).sort(),
    [['demo', 'repo', 'usage-limit', MAKER, 1], ['rottie', 'repo', 'unread-mail', OTHER_TOP, 1]]);
  assert.match(status.items.find(i => i.repo === 'demo').resetsAt, /T06:00:00\.000Z$/u);
  assert.equal(out.stdout.includes('본문비밀'), false);
});

test('감시기 연결: 판정이 던지거나 저장·알림이 실패해도 순회는 이어지고 한 줄로 남긴다', async () => {
  const home = liveHome('broken');
  let calls = 0;
  const {printed, costs} = await liveWatch(home, {cycles: 3, stoppedWatch: {tick() {
    if (++calls === 1) throw new Error('시험 오류');
    return calls === 2 ? {writeError: 'ENOSPC', notifyError: '시스템 알림 시간 초과'} : {writeError: null, notifyError: null};
  }}});
  assert.deepEqual([calls, costs.length], [3, 3]);
  assert.deepEqual(printed.filter(line => line.includes('멈춤 판정') || line.includes('멈춤 알림')),
    ['[watch] 멈춤 판정 실패(다음 주기에 다시 본다): 시험 오류', '[watch] 멈춤 알림 실패: 기록 ENOSPC, 알림 시스템 알림 시간 초과']);
});

test('감시기 연결: 못 읽어 건너뛴 결정이 있으면 멈춤으로 알리지 않고 결정을 못 읽었다고 적는다', async () => {
  const home = liveHome('skipped'), sent = [], unreadable = [];
  const watch = createStoppedWatch({home, intervalMs: MIN, timeZone: ZONE,
    notify: m => { sent.push(m); return null; }});
  const skipped = [{index: 0, id: 'd-open', revision: 1, reason: '모르는 칸 꼴'}];
  await liveWatch(home, {cycles: 33, readDecisions: () => ({decisions: [], skipped}), stoppedWatch: {tick(input) {
    const result = watch.tick(input);
    unreadable.push(...result.status.unreadable);
    return result;
  }}});
  assert.deepEqual(sent, []);
  assert.deepEqual([...new Set(unreadable.map(row => row.reason))], ['decisions-unreadable']);
});

test('우편 판독기 없이 부른 순회는 받은 원장 배열에서 우편을 만들고, 손상되면 못 읽은 것으로 본다', () => {
  const mail = {kind: 'send', mailId: 'm1', role: TOP, by: '비서', transport: 'mailbox', t: at(T0)};
  const r = rig({screens: {[TOP]: IDLE}});
  r.run(31, {letters: null, fallbackEntries: [mail]});
  assert.deepEqual(r.items().map(i => i.reason), ['unread-mail']);
  for (const more of [{fallbackEntries: [{broken: true}]}, {fallbackEntries: null},
    {fallbackEntries: [mail], errors: {ledger: new Error('x')}}]) {
    assert.deepEqual(r.tick(1, {letters: null, ...more}).status.unreadable, [{repo: '*', reason: 'ledger-unreadable'}]);
  }
});

test('배선: 감시 명령은 맥 알림 함수만 넘기고 spawnSync를 감싸지 않는다', () => {
  const source = fs.readFileSync(new URL('../src/commands/watch.mjs', import.meta.url), 'utf8');
  assert.match(source, /stoppedWatch: createStoppedWatch\(\{home: ledgerHome\(\), intervalMs: intervalSeconds \* 1000,\s+notify: message => systemNotify\(message, spawnSync\)\}\),\s+awakeNow: \(\) => readAwakeMs\(\),/u);
});

test('kadan stopped 실물: 홈이 없어도 한 줄 JSON·종료 0이고, 도움말도 조회도 홈을 만들지 않는다', () => {
  const run = (home, ...args) => spawnSync(process.execPath, [CLI, 'stopped', ...args], {encoding: 'utf8',
    env: {...process.env, KADAN_HOME: home, KADAN_WINDOW: ''}});
  const none = path.join(process.env.KADAN_HOME, 'no-such-home');
  const json = run(none, '--json');
  assert.deepEqual([json.status, json.stderr], [0, '']);
  assert.match(json.stdout, /^\{[^\n]+\}\n$/u);
  assert.match(JSON.parse(json.stdout).problem, /감시기가 켜져 있는지/u);
  for (const help of ['--help', '-h']) {
    const shown = run(none, help);
    assert.deepEqual([shown.status, shown.stderr, shown.stdout], [0, '', `${STOPPED_USAGE}\n`], help);
  }
  const typo = run(none, '--jsno');
  assert.deepEqual([typo.status, typo.stdout], [2, '']);
  assert.equal(fs.existsSync(none), false, '홈을 만들지 않는다');
  // 창 설정과 원장이 깨져 있어도 열지 않으므로 경고·오류·새 파일이 없다.
  const home = fs.mkdtempSync(path.join(process.env.KADAN_HOME, 'window-'));
  fs.writeFileSync(path.join(home, 'window-setting.json'), '{');
  fs.writeFileSync(storagePath(home), 'SQLite가 아닌 내용');
  const before = fs.readdirSync(home), blind = run(home, '--json');
  assert.deepEqual([blind.status, blind.stderr, blind.stdout], [0, '', json.stdout]);
  assert.deepEqual(fs.readdirSync(home), before);
});
