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
import {classifyScreen} from '../src/watch-stopped-judge.mjs';
import {findReset, parseReset, pinReset} from '../src/watch-stopped-reset.mjs';
import {durationText, noticeText, safeName} from '../src/watch-stopped-text.mjs';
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
  assert.deepEqual(quiet.sent, ['[카단 멈춤] 1건 — demo: 진행 없음']);
  const retried = stop({[MAKER]: BROKEN, [BOSS]: IDLE}, {retrySessions: new Set([session(MAKER)])});
  assert.equal(retried.item.reason, 'no-progress', '자동 재시도 중인 오류는 오류로 알리지 않는다');
  const dialog = stop({[MAKER]: genericDialog(), [BOSS]: IDLE});
  assert.equal(dialog.item.reason, 'unknown');
  assert.deepEqual(dialog.sent, ['[카단 멈춤] demo · 30분째 멈춤 (사유 모름)']);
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
    assert.deepEqual(r.sent.map(s => s.message), ['[카단 멈춤] 1건 — demo: 진행 없음'], JSON.stringify(mark));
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
      assert.equal(status.problem === null, i <= 2, `${reason} ${i}회째`);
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

test('문구: 섞인 여러 건은 네 건까지 적고 나머지는 수로, 하루 넘게 남은 초기화는 날짜를 붙인다', () => {
  const context = {now: T0, timeZone: ZONE};
  const item = (repo, reason, extra = {}) =>
    ({repo, reason, roles: [`${repo}-감독`], resetsAt: null, stoppedMs: 31 * MIN, ...extra});
  const many = ['a', 'b', 'c', 'd', 'e', 'f'].map(repo => item(repo, 'no-progress'));
  assert.equal(noticeText(many, [], context),
    '[카단 멈춤] 6건 — a: 진행 없음 / b: 진행 없음 / c: 진행 없음 / d: 진행 없음 / 외 2건');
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

// ---- 시드 고정 생성기 ----
// 판정을 다시 구현해 비교하지 않는다. 알림 기록과 id만 보고 아래 다섯 가지가 깨지지 않는지 본다.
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

test(`생성기 불변식 2·3·4: 이어지는 멈춤은 2시간 안에 다시 울리지 않고 먼저 시작한 값을 잇는다 (${SEEDS} 시드)`, () => {
  let alerts = 0, merges = 0, splits = 0, renewed = 0, restarts = 0;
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
        else if (before.length === 0) {
          assert.equal(seen.has(item.id), false, `${where} 풀린 id를 다시 씀`);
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
      if (before.length === 1 && before[0].kind === 'repo' && items.length && items[0].kind === 'role') {
        splits++;
        assert.ok(items.some(x => x.id === before[0].id), `${where} 줄어들며 id를 잃음`);
        assert.ok(items.every(x => x.alertSeq >= before[0].alertSeq && x.since === before[0].since), where);
      }
      before = items;
    }
  }
  // 생성기가 실제로 그 경우들을 만들었는지 확인한다(빈 시험 방지).
  for (const [name, count] of Object.entries({alerts, merges, splits, renewed, restarts})) {
    assert.ok(count > 20, `${name} ${count}번뿐`);
  }
});

test(`생성기 불변식 5: 최상위 역할이 일하는 중이면 우편이 오래 쌓여도 멈춤이 아니다 (${SEEDS} 시드)`, () => {
  let quiet = 0;
  for (let seed = 1; seed <= SEEDS; seed++) {
    const r = rng(seed * 57 + 11), g = rig({letters: [letter('m0', TOP)], screens: {[TOP]: working(1)}});
    let sec = 1, still = 0;
    for (let i = 0; i < 70; i++) {
      if (r() < 0.1) g.data.letters = [...g.data.letters, letter(`m${i + 1}`, TOP, {t: at(g.now)})];
      // 일하는 화면 사이에 최대 25분까지 조용한 구간을 섞는다.
      const minutes = pick(r, [1, 2, 3]);
      if (still + minutes <= 25 && r() < 0.6) { still += minutes; g.data.screens[TOP] = IDLE; quiet++; }
      else { still = 0; g.data.screens[TOP] = working(++sec); }
      if (r() < 0.03) g.restart();
      g.tick(minutes);
      assert.deepEqual(g.items(), [], `시드 ${seed} 순회 ${i}`);
    }
  }
  assert.ok(quiet > 1000);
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
async function liveWatch(home, {cycles, stoppedWatch}) {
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
    readCards: reads.readCards, readWorks: reads.readWorks, readDecisions: () => [],
    record: entry => appendLedger({...entry, t: at(epoch + minute * MIN)}, home),
    print: line => printed.push(line),
    spawn: () => ({status: 0, stdout: '', stderr: ''}),
    sleep: async () => { await setImmediate(); if (++minute >= cycles) controller.abort(); }, stoppedWatch,
  });
  return {costs, printed, delivered};
}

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
  assert.match(source, /stoppedWatch: createStoppedWatch\(\{home: ledgerHome\(\), intervalMs: intervalSeconds \* 1000,\s+notify: message => systemNotify\(message, spawnSync\)\}\),/u);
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
