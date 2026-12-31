import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {ledgerHome, appendLedger, readLedger} from '../src/ledger.mjs';
import {sleepRoles, sleepDeps} from '../src/commands/sleep.mjs';
import {reopenRole} from '../src/reopen.mjs';
import {describeUnhold} from '../src/commands/reopen.mjs';
import {stopRole} from '../src/role-stop.mjs';
import {ledgerMark, unholdWorksAfterWake, unholdNote, ownedOpenWorksOf, holdWorksForSleep, revertHolds} from '../src/sleep-hold.mjs';
import {startDigest} from '../src/secretary-resume.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {settingsWith} from './helpers/runner-table.mjs';

// 재울 때 보류 → 깨울 때 풀기(PR-1 기대값 표 50~54줄). 시험 이름 앞의 [N]이 표의 줄이다.
// 원장·업무 저장소·끄기(stopRole)·다시 열기(reopenRole)·보류/풀기(sleep-hold)는 진짜이고, 바닥(세션)과 대화 조회만 가짜다.
// 실효 owner는 진짜 원장의 start → 잠재움 stop → reopen start 흐름에서 계산된다.
delete process.env.KADAN_ROLE;
const ID = '0197aaaa-1111-4222-8333-444455556666';
const CODEX = 'codex -p lite --model gpt-6-sol -c model_reasoning_effort="low"';
let seq = 0;

function world() {
  const home = ledgerHome(), role = `sup${++seq}`, session = `kadan-${role}`;
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-sleep-hold-cwd-'));
  let alive = true, pid = '100';
  const floor = {name: 'tmux', alive: () => alive, pid: () => pid, stop: () => { alive = false; }, read: () => '›',
    list: () => (alive ? [{session, alive: true, pid}] : []),
    create: () => { alive = true; pid = '200'; return {panePid: '200'}; }};
  appendLedger({kind: 'start', floor: 'tmux', role, session, cmd: CODEX, cwd, panePid: '100', roleProfile: 'supervisor', by: 'boss'}, home);
  const startOf = () => readLedger(home).findLast(entry => entry.kind === 'start' && entry.session === session);
  const sleepWith = {...sleepDeps(home, floor), settings: () => settingsWith(),
    modelChoices: () => new Map([['gpt-6-sol', ['low']]]),
    lookup: () => ({conversation: ID, conversationStart: startDigest(startOf())}),
    statCwd: () => ({isDirectory: () => true}), stored: () => true, hierarchy: () => null, liveSessions: () => (alive ? [session] : []),
    confirmIdle: () => {}, handoverOpen: () => false, decisions: () => [], selfStop: {isSelf: () => false}, repoRoot: folder => folder,
    autopilotOn: () => false};
  const unholdCalls = [];
  const wakeWith = {read: () => readLedger(home), record: entry => appendLedger(entry, home),
    modelChoices: () => new Map([['gpt-6-sol', ['low']]]), windowPolicy: () => ({}), openWindow: () => ({method: 'manual'}),
    register: () => ({registered: false, reason: '이미 등록됨'}), pendingCards: () => [], exists: () => true, homeDir: home,
    unhold: input => { unholdCalls.push(input); return unholdWorksAfterWake({home, ...input}); }};
  const store = new WorkStore(home);
  const work = () => {
    const key = `demo/hold-${++seq}`;
    store.create({key, title: '시험', goal: '목표', scope: '범위', acceptance: '조건', owner: role, repoPath: os.tmpdir()});
    return key;
  };
  const sleep = () => sleepRoles({home, roles: [role], floor, force: true, env: {}, deps: sleepWith, out() {}, err() {}});
  const wake = () => reopenRole({home, role, session, floor, settings: settingsWith(), deps: wakeWith});
  const stops = () => readLedger(home).filter(entry => entry.session === session && entry.kind === 'stop');
  const now = key => new WorkStore(home).get(key);
  const say = unhold => { const out = [], err = []; const failed = describeUnhold(unhold, {out: line => out.push(line), err: line => err.push(line)}); return {out, err, failed}; };
  return {home, role, session, floor, store, work, sleep, wake, stops, now, say, wakeWith, unholdCalls, setAlive: value => { alive = value; }};
}

test('[50] 깨우면 잠재울 때 보류한 업무만 다시 연다 — 변경 이유 "깨움: X", 원래 보류였던 업무는 그대로, start 줄은 지금 그대로', () => {
  const w = world();
  const a = w.work(), b = w.work(), wasHeld = w.work();
  w.store.change(wasHeld, 'update', {status: 'hold'}, {revision: 1, by: w.role, note: '외부 대기'});
  assert.deepEqual(ownedOpenWorksOf({home: w.home, role: w.role, entries: readLedger(w.home)}).map(item => item.key), [a, b].sort());
  assert.equal(w.sleep().exitCode, 0);
  assert.deepEqual(w.stops()[0].sleepHeldWorks, [a, b].sort().map(key => ({key, revision: 2})), '원래 보류였던 업무는 목록에 없다');
  assert.equal(w.now(a).status, 'hold');
  const result = w.wake();
  assert.deepEqual(result.unhold, {unheld: [a, b].sort(), skipped: []});
  for (const key of [a, b]) {
    assert.equal(w.now(key).status, 'open');
    assert.equal(w.now(key).history.at(-1).note, unholdNote(w.role));
  }
  assert.match(unholdNote(w.role), new RegExp(`^깨움: ${w.role}`));
  assert.equal(w.now(wasHeld).status, 'hold', '재우기 전부터 보류였던 업무는 건드리지 않는다');
  assert.equal(w.now(wasHeld).revision, 2);
  const started = readLedger(w.home).findLast(entry => entry.kind === 'start' && entry.session === w.session);
  assert.equal(started.reopenConversation, ID);
  assert.equal(started.reopenStopAt, w.stops()[0].t);
  assert.equal(Object.keys(started).some(key => /hold|sleep/i.test(key)), false, '푼 기록은 start 줄이 아니라 업무 이력에 남는다');
  const said = w.say(result.unhold);
  assert.deepEqual(said, {out: [`보류 풂: ${[a, b].sort().join(', ')}`], err: [], failed: false});
  // 실효 owner: start → 잠재움 stop → reopen start를 거쳐도 그 역할이 owner다(다시 재우면 다시 보류된다).
  assert.equal(w.sleep().exitCode, 0);
  assert.deepEqual(w.stops().at(-1).sleepHeldWorks.map(item => item.key), [a, b].sort());
});

test('[51] 그 사이 revision이 달라진 업무는 풀지 않는다 — hold 그대로, "보류 유지 … 그 사이 바뀜, 지금 rN"과 푸는 명령', () => {
  const w = world();
  const changed = w.work(), plain = w.work();
  w.sleep();
  w.store.change(changed, 'update', {nextAction: '잠든 사이 감독이 고침'}, {revision: 2, by: 'boss', note: '메모'});
  const result = w.wake();
  assert.deepEqual(result.unhold, {unheld: [plain], skipped: [{key: changed, reason: 'changed', revision: 3}]});
  assert.equal(w.now(changed).status, 'hold');
  assert.equal(w.now(changed).revision, 3);
  assert.equal(w.now(plain).status, 'open');
  const said = w.say(result.unhold);
  assert.deepEqual(said.out, [`보류 풂: ${plain}`]);
  assert.deepEqual(said.err, [`보류 유지: ${changed} (그 사이 바뀜, 지금 r3) — 풀려면 kadan work update ${changed} --revision 3 --status open --note '<이유>'`]);
  assert.equal(said.failed, false, '종료 코드는 0이다');
});

test('[52] 이미 hold가 아니거나 owner가 바뀐 업무는 건드리지 않는다 — "풀 것 없음 (이미 열림)" / "보류 유지 (owner 바뀜)"', () => {
  const w = world();
  const opened = w.work(), moved = w.work();
  w.sleep();
  w.store.change(opened, 'update', {status: 'open'}, {revision: 2, by: 'boss', note: '감독이 직접 풂'});
  w.store.change(moved, 'update', {owner: 'other-감독'}, {revision: 2, by: 'boss', note: '담당 바꿈'});
  const result = w.wake();
  assert.deepEqual(result.unhold.unheld, []);
  assert.deepEqual(result.unhold.skipped.map(item => [item.key, item.reason]).sort(),
    [[opened, 'not-held'], [moved, 'owner-changed']].sort());
  assert.equal(w.now(opened).revision, 3, '건드리지 않는다');
  assert.equal(w.now(moved).status, 'hold');
  assert.equal(w.now(moved).revision, 3);
  const said = w.say(result.unhold);
  assert.deepEqual(said.out, [`풀 것 없음: ${opened} (이미 열림)`]);
  assert.deepEqual(said.err, [`보류 유지: ${moved} (owner 바뀜)`]);
  assert.equal(said.failed, false);
});

test('[52-2] 푸는 저장이 오류로 실패해도 깨우기는 성공이다 — 그 업무는 hold 그대로, 종료 코드 1과 푸는 명령', () => {
  const w = world();
  const key = w.work();
  w.sleep();
  w.wakeWith.unhold = input => { // 진짜 저장소를 그대로 두고 쓰기만 실패시킨다
    const store = new WorkStore(w.home);
    store.change = () => { throw new Error('디스크 오류 주입'); };
    return unholdWorksAfterWake({home: w.home, ...input, store});
  };
  const result = w.wake();
  assert.equal(w.floor.alive(w.session), true, '세션은 떴다');
  assert.deepEqual(result.unhold, {unheld: [], skipped: [{key, reason: 'error', revision: 2}]});
  assert.equal(w.now(key).status, 'hold');
  const said = w.say(result.unhold);
  assert.deepEqual(said.err, [`보류 유지: ${key} (풀기 저장 오류) — 풀려면 kadan work update ${key} --revision 2 --status open --note '<이유>'`]);
  assert.equal(said.failed, true, '명령은 종료 코드 1로 끝난다');
  // 훅이 던져도 깨우기를 실패로 만들지 않는다.
  const w2 = world(), key2 = w2.work();
  w2.sleep();
  w2.wakeWith.unhold = () => { throw new Error('예상 밖'); };
  assert.deepEqual(w2.wake().unhold, {unheld: [], skipped: [{key: key2, reason: 'error'}]});
});

test('[52-3] 찾지 못한 업무는 건드리지 않고 알린다 — "풀 것 없음 (찾지 못함)", 종료 코드 0', () => {
  const w = world();
  const result = unholdWorksAfterWake({home: w.home, role: w.role, held: [{key: 'demo/없는-업무', revision: 2}], since: ledgerMark(w.home), entries: readLedger(w.home)});
  assert.deepEqual(result, {unheld: [], skipped: [{key: 'demo/없는-업무', reason: 'missing'}]});
  assert.deepEqual(w.say(result), {out: ['풀 것 없음: demo/없는-업무 (찾지 못함)'], err: [], failed: false});
  // 목록이 깨졌거나 비었으면 아무것도 하지 않는다.
  assert.deepEqual(unholdWorksAfterWake({home: w.home, role: w.role, held: null, entries: []}), {unheld: [], skipped: []});
  assert.deepEqual(unholdWorksAfterWake({home: w.home, role: w.role, held: [{revision: 1}, 'x'], entries: []}), {unheld: [], skipped: []});
});

test('[53] 깨우기가 거절·실패하면 아무것도 풀지 않는다', () => {
  const w = world();
  const key = w.work();
  w.sleep();
  w.setAlive(true); // 이미 살아 있는 세션: reopen이 거절한다
  assert.throws(() => w.wake(), /이미 살아 있다/);
  assert.equal(w.now(key).status, 'hold');
  assert.equal(w.now(key).revision, 2);
  assert.deepEqual(w.unholdCalls, []);
  // 시작 기록을 쓰지 못한 경우도 같다.
  w.setAlive(false);
  w.wakeWith.record = () => { throw new Error('원장 쓰기 실패 주입'); };
  assert.throws(() => w.wake(), /시작 기록 실패/);
  assert.equal(w.now(key).status, 'hold');
  assert.deepEqual(w.unholdCalls, []);
});

test('[54] 마지막 stop에 sleepHeldWorks가 없으면(일반 종료·보류 없이 재움) 지금 그대로다 — 풀기를 부르지 않는다', () => {
  // 보류 없이 재움
  const w = world();
  w.sleep();
  assert.equal(w.stops()[0].sleepHeldWorks, undefined);
  const result = w.wake();
  assert.equal(result.unhold, null);
  assert.deepEqual(w.unholdCalls, []);
  assert.deepEqual(w.say(result.unhold), {out: [], err: [], failed: false});
  // 일반 종료: 이 역할이 owner인 보류 업무가 있어도 건드리지 않는다
  const w2 = world();
  const held = w2.work();
  w2.store.change(held, 'update', {status: 'hold'}, {revision: 1, by: w2.role, note: '외부 대기'});
  assert.equal(stopRole({role: w2.role, session: w2.session, home: w2.home, floor: w2.floor, log() {}, warn() {},
    lookup: () => ({conversation: ID, conversationStart: startDigest(readLedger(w2.home).findLast(e => e.kind === 'start' && e.session === w2.session))})}).ok, true);
  assert.equal(w2.wake().unhold, null);
  assert.deepEqual(w2.unholdCalls, []);
  assert.equal(w2.now(held).status, 'hold');
  assert.equal(w2.now(held).revision, 2);
});

test('[48→50] 잠재움을 종료로 바꾼 뒤 다시 열어도 옮겨 적은 목록으로 푼다', () => {
  const w = world();
  const key = w.work();
  w.sleep();
  assert.equal(stopRole({role: w.role, session: w.session, home: w.home, floor: w.floor, recordGone: true, log() {}, warn() {}}).sleepEnded, true);
  assert.equal(w.now(key).status, 'hold', '종료로 바꿀 때는 풀지 않는다');
  assert.deepEqual(w.wake().unhold, {unheld: [key], skipped: []});
  assert.equal(w.now(key).status, 'open');
});

// ---- 기다리는 것(--waiting)·대기 시각(--wait-until) 되살리기 (2026-12-26 F15) ----
// 업무가 open을 벗어나면 저장소가 두 칸을 비운다. 재울 때 목록에 적어 둔 값으로 깨울 때·되돌릴 때 되살린다.
const later = (minutes = 60) => new Date(Date.now() + minutes * 60000).toISOString();
const cells = work => ({waiting: work.waiting ? `${work.waiting.kind}:${work.waiting.label}` : null, waitUntil: work.waitUntil ?? null});
const NONE = {waiting: null, waitUntil: null};
const heldOf = (w, key) => w.stops().at(-1).sleepHeldWorks.find(item => item.key === key);

test('대기 칸: 재웠다 깨우면 기다리는 것과 대기 시각이 돌아오고, 둘 중 하나만·없던 업무도 그대로다', () => {
  const w = world(), until = later();
  const both = w.work(), onlyWaiting = w.work(), onlyUntil = w.work(), none = w.work();
  const put = (key, fields) => w.store.change(key, 'update', fields, {revision: 1, by: w.role, note: '대기'});
  put(both, {waiting: 'merge:PR 12: 합류', waitUntil: until});
  put(onlyWaiting, {waiting: 'deploy:배포 확인'});
  put(onlyUntil, {waitUntil: until});
  assert.equal(w.sleep().exitCode, 0);
  for (const key of [both, onlyWaiting, onlyUntil]) assert.deepEqual(cells(w.now(key)), NONE, '보류하면 비운다는 저장소 규칙은 그대로다');
  assert.deepEqual(heldOf(w, none), {key: none, revision: 2}, '적을 값이 없으면 예전 꼴 그대로다');
  assert.deepEqual(w.wake().unhold.skipped, []);
  assert.deepEqual(cells(w.now(both)), {waiting: 'merge:PR 12: 합류', waitUntil: until});
  assert.deepEqual(cells(w.now(onlyWaiting)), {waiting: 'deploy:배포 확인', waitUntil: null});
  assert.deepEqual(cells(w.now(onlyUntil)), {waiting: null, waitUntil: until});
  assert.deepEqual(cells(w.now(none)), NONE);
  for (const key of [both, onlyWaiting, onlyUntil]) assert.equal(w.now(key).revision, 4, '다시 열기는 저장 한 번이다');
});

test('대기 칸: 잠재움을 종료로 바꾼 뒤 깨워도 되살아난다', () => {
  const w = world(), key = w.work(), until = later();
  w.store.change(key, 'update', {waiting: 'external:답 기다림', waitUntil: until}, {revision: 1, by: w.role, note: '대기'});
  w.sleep();
  assert.equal(stopRole({role: w.role, session: w.session, home: w.home, floor: w.floor, recordGone: true, log() {}, warn() {}}).sleepEnded, true);
  w.wake();
  assert.deepEqual(cells(w.now(key)), {waiting: 'external:답 기다림', waitUntil: until});
});

test('대기 칸: 잠재움 기록에 실패해 보류를 되돌릴 때도 되살아난다', () => {
  const w = world(), key = w.work(), until = later();
  w.store.change(key, 'update', {waiting: 'verify:검수', waitUntil: until}, {revision: 1, by: w.role, note: '대기'});
  const entries = readLedger(w.home);
  const {held} = holdWorksForSleep({home: w.home, role: w.role, entries, works: ownedOpenWorksOf({home: w.home, role: w.role, entries})});
  assert.equal(w.now(key).status, 'hold');
  assert.deepEqual(revertHolds({home: w.home, role: w.role, held}), []);
  assert.equal(w.now(key).status, 'open');
  assert.deepEqual(cells(w.now(key)), {waiting: 'verify:검수', waitUntil: until});
});

test('대기 칸: 지난 대기 시각·읽을 수 없는 값은 버리고 업무는 연다 — 저장 직전에 지나도 보류에 갇히지 않는다', () => {
  const past = new Date(Date.now() - 1000).toISOString(), waiting = {kind: 'merge', label: '합류'};
  const cases = [
    ['이미 지남', {waiting, waitUntil: past}, {}, {waiting: 'merge:합류', waitUntil: null}],
    // 부르는 쪽 시계로는 아직인데 저장소가 볼 때는 지난 경우(만료 직전 경계)
    ['저장 직전에 지남', {waiting, waitUntil: past}, {now: Date.parse(past) - 1}, {waiting: 'merge:합류', waitUntil: null}],
    ['24시간보다 멂', {waiting, waitUntil: later(25 * 60)}, {}, {waiting: 'merge:합류', waitUntil: null}],
    ['모양이 깨짐', {waiting: 'merge', waitUntil: 7}, {}, NONE],
    ['모르는 종류', {waiting: {kind: 'user-turn', label: 'x'}, waitUntil: '내일'}, {}, NONE],
    ['옛 꼴(두 값 없음)', {}, {}, NONE],
  ];
  for (const [name, saved, extra, want] of cases) {
    for (const how of ['깨우기', '되돌리기']) {
      const w = world(), key = w.work();
      w.store.change(key, 'update', {status: 'hold'}, {revision: 1, by: w.role, note: '보류'});
      const input = {home: w.home, role: w.role, held: [{key, revision: 2, ...saved}], ...extra};
      if (how === '깨우기') assert.deepEqual(unholdWorksAfterWake({...input, since: ledgerMark(w.home), entries: readLedger(w.home)}), {unheld: [key], skipped: []}, name);
      else assert.deepEqual(revertHolds(input), [], name);
      assert.equal(w.now(key).status, 'open', `${name} ${how}`);
      assert.equal(w.now(key).revision, 3, `${name} ${how}`);
      assert.deepEqual(cells(w.now(key)), want, `${name} ${how}`);
    }
  }
});

test('대기 칸: kind나 label이 글자가 아닌 깨진 값은 글로 바꿔 되살리지 않고 버리며, 업무는 연다', () => {
  const restored = [];
  for (const waiting of [{kind: 'merge'}, {kind: 'merge', label: null}, {kind: 'merge', label: 123}, {kind: 123, label: 'x'}, null]) {
    for (const how of ['깨우기', '되돌리기']) {
      const w = world(), key = w.work();
      w.store.change(key, 'update', {status: 'hold'}, {revision: 1, by: w.role, note: '보류'});
      const input = {home: w.home, role: w.role, held: [{key, revision: 2, waiting}]};
      if (how === '깨우기') assert.deepEqual(unholdWorksAfterWake({...input, since: ledgerMark(w.home), entries: readLedger(w.home)}), {unheld: [key], skipped: []});
      else assert.deepEqual(revertHolds(input), []);
      assert.equal(w.now(key).status, 'open');
      if (w.now(key).waiting) restored.push(`${how} ${JSON.stringify(waiting)} → ${cells(w.now(key)).waiting}`);
    }
  }
  assert.deepEqual(restored, []);
});

test('대기 칸: 형식 문제가 아닌 저장 오류는 다시 시도하지 않는다', () => {
  const w = world(), key = w.work();
  w.store.change(key, 'update', {waitUntil: later()}, {revision: 1, by: w.role, note: '대기'});
  w.sleep();
  const store = new WorkStore(w.home);
  let tries = 0;
  store.change = () => { tries++; throw new Error('디스크 오류 주입'); };
  const {skipped} = unholdWorksAfterWake({home: w.home, role: w.role, held: w.stops()[0].sleepHeldWorks, since: ledgerMark(w.home), entries: readLedger(w.home), store});
  assert.deepEqual([tries, skipped], [1, [{key, reason: 'error', revision: 3}]]);
});

test('대기 칸: 재운 사이 새로 적힌 대기 칸은 덮어쓰지 않는다', () => {
  const w = world(), key = w.work(), fresh = later(30);
  w.store.change(key, 'update', {waiting: 'merge:옛 이유', waitUntil: later(90)}, {revision: 1, by: w.role, note: '대기'});
  w.sleep();
  w.store.change(key, 'update', {status: 'open', waiting: 'deploy:새 이유', waitUntil: fresh}, {revision: 3, by: 'boss', note: '직접 풂'});
  assert.deepEqual(w.wake().unhold, {unheld: [], skipped: [{key, reason: 'not-held', revision: 4, status: 'open'}]});
  assert.deepEqual(cells(w.now(key)), {waiting: 'deploy:새 이유', waitUntil: fresh});
  assert.equal(w.now(key).revision, 4);
});

// KDN-TODO-039: 원장을 읽고 업무를 저장하는 사이에 인계가 확정되는 틈. 인계는 업무 revision을 올리지 않는다.
const transferTo = (w, to) => appendLedger({kind: 'handover', phase: 'transferred', handoverId: `gap-${++seq}`,
  from: w.role, to, taskIds: []}, w.home);
// 판정 재료(업무 목록)를 읽은 바로 뒤에 끼어드는 저장소. 부르는 쪽의 원장 읽기는 이미 끝나 있다.
const storeWith = (w, afterList) => Object.assign(new WorkStore(w.home), {listWatch() {
  const works = WorkStore.prototype.listWatch.call(this); afterList(); return works;
}});

test('[039] 원장을 읽은 뒤 저장 직전에 인계가 확정되면 남의 업무를 열지 않고 owner-changed로 알린다', () => {
  const w = world(), key = w.work(); w.sleep();
  const result = unholdWorksAfterWake({home: w.home, role: w.role, held: w.stops()[0].sleepHeldWorks,
    since: ledgerMark(w.home), entries: readLedger(w.home), store: storeWith(w, () => transferTo(w, 'gap-successor'))});
  assert.deepEqual(result, {unheld: [], skipped: [{key, reason: 'owner-changed', revision: 2}]});
  assert.equal(w.now(key).status, 'hold');
  assert.equal(w.now(key).revision, 2, '업무에 아무것도 쓰지 않았다');
});

test('[039] 깨우기 전체 흐름: 마지막 원장 읽기가 끝난 바로 뒤의 인계도 잡는다', () => {
  const w = world(), key = w.work(); w.sleep();
  const read = w.wakeWith.read; let woken = false;
  const record = w.wakeWith.record;
  w.wakeWith.record = entry => { record(entry); woken = true; };
  w.wakeWith.read = () => { const entries = read(); if (woken) transferTo(w, 'gap-successor'); return entries; };
  assert.deepEqual(w.wake().unhold, {unheld: [], skipped: [{key, reason: 'owner-changed', revision: 2}]});
  assert.equal(w.now(key).status, 'hold');
});

test('[039] 그 사이 붙은 무관한 기록·다른 역할의 인계는 풀기를 막지 않는다', () => {
  const w = world(), key = w.work(); w.sleep();
  const result = unholdWorksAfterWake({home: w.home, role: w.role, held: w.stops()[0].sleepHeldWorks,
    since: ledgerMark(w.home), entries: readLedger(w.home), store: storeWith(w, () => {
      appendLedger({kind: 'watch-cycle', by: 'watch'}, w.home);
      appendLedger({kind: 'handover', phase: 'transferred', handoverId: 'gap-other', from: 'gap-a', to: 'gap-b', taskIds: []}, w.home);
      appendLedger({kind: 'handover', phase: 'accepted', handoverId: 'gap-accepted', from: w.role, to: 'gap-c'}, w.home);
    })});
  assert.deepEqual(result, {unheld: [key], skipped: []});
  assert.equal(w.now(key).status, 'open');
});

test('[039] 새로 붙은 줄이 너무 많아 가릴 수 없으면 열지 않고 저장 오류로 알린다', () => {
  const w = world(), key = w.work(); w.sleep();
  const result = unholdWorksAfterWake({home: w.home, role: w.role, held: w.stops()[0].sleepHeldWorks,
    entries: readLedger(w.home), since: {identity: null, version: null}});
  assert.deepEqual(result, {unheld: [], skipped: [{key, reason: 'error', revision: 2}]});
  assert.equal(w.now(key).status, 'hold');
});

test('[039] 확인과 저장은 인계 기록과 같은 쓰기 잠금 안이다: 그동안 다른 프로세스의 인계 확정은 끼어들지 못하고, 인계 잠금은 기다리지 않는다', () => {
  const w = world(), key = w.work(); w.sleep();
  // 진행 중인 인계가 자기 잠금을 쥐고 있어도 풀기는 그것을 잡거나 기다리지 않는다(서로 기다리는 길이 없다).
  fs.mkdirSync(path.join(w.home, 'handovers', '.lock'), {recursive: true});
  const ledger = new URL('../src/ledger.mjs', import.meta.url).href;
  const code = `const {appendLedger}=await import(${JSON.stringify(ledger)});
appendLedger({kind:'handover',phase:'transferred',handoverId:'gap-lock',from:${JSON.stringify(w.role)},to:'gap-d',taskIds:[]},${JSON.stringify(w.home)});`;
  const other = () => spawnSync(process.execPath, ['--input-type=module', '-e', code],
    {encoding: 'utf8', timeout: 20_000, env: {...process.env, KADAN_BUSY_TIMEOUT_MS: '100'}});
  const store = new WorkStore(w.home); let during = null;
  const change = store.change.bind(store);
  store.change = (k, action, fields, opts) => change(k, action, fields,
    {...opts, check: work => { opts.check(work); during = other(); }});
  const result = unholdWorksAfterWake({home: w.home, role: w.role, held: w.stops()[0].sleepHeldWorks,
    since: ledgerMark(w.home), entries: readLedger(w.home), store});
  assert.deepEqual(result, {unheld: [key], skipped: []});
  assert.notEqual(during.status, 0);
  assert.match(during.stderr, /database is locked/);
  assert.equal(other().status, 0, '저장이 끝나면 인계가 이어서 확정된다');
});

test('[039] 읽기 전 위치(since)를 넘기지 않으면 열지 않는다: 읽은 뒤의 위치를 대신 잡아 틈을 다시 열지 않는다', () => {
  const w = world(), key = w.work(); w.sleep();
  const input = {home: w.home, role: w.role, held: w.stops()[0].sleepHeldWorks, entries: readLedger(w.home)};
  transferTo(w, 'gap-successor'); // 읽은 뒤 부르기 전에 확정됐다
  for (const since of [undefined, null, {}]) {
    assert.deepEqual(unholdWorksAfterWake({...input, ...(since === undefined ? {} : {since})}),
      {unheld: [], skipped: [{key, reason: 'error', revision: 2}]});
  }
  assert.equal(w.now(key).status, 'hold');
});

test('[039] 이어진 인계도 순서대로 따라간다: 되받은 뒤 다시 넘김·한 번에 여러 단계·넘겼다 되받음', () => {
  const pass = (w, from, to) => appendLedger({kind: 'handover', phase: 'transferred', handoverId: `gap-${++seq}`, from, to, taskIds: []}, w.home);
  const cases = [
    ['되받은 업무를 다시 넘김', w => { pass(w, w.role, 'b'); pass(w, 'b', w.role); }, w => pass(w, w.role, 'c'), 'owner-changed'],
    ['여러 단계', () => {}, w => { pass(w, w.role, 'b'); pass(w, 'b', 'c'); }, 'owner-changed'],
    ['넘겼다 되받음', () => {}, w => { pass(w, w.role, 'b'); pass(w, 'b', w.role); }, null],
  ];
  for (const [name, before, after, reason] of cases) {
    const w = world(), key = w.work(); w.sleep(); before(w);
    const result = unholdWorksAfterWake({home: w.home, role: w.role, held: w.stops()[0].sleepHeldWorks,
      since: ledgerMark(w.home), entries: readLedger(w.home), store: storeWith(w, () => after(w))});
    assert.deepEqual(result, reason ? {unheld: [], skipped: [{key, reason, revision: 2}]} : {unheld: [key], skipped: []}, name);
  }
});

test('[039] 저장 잠금 안에서는 지난 인계를 다시 훑지 않는다: 100건이든 1000건이든 읽는 횟수 0', () => {
  for (const count of [100, 1000]) {
    const w = world(), key = w.work(); w.sleep();
    let locked = false, reads = 0;
    const past = Array.from({length: count}, (_, i) => ({kind: 'handover', phase: 'transferred', to: `past-${i}`,
      t: '2026-01-01T00:00:00.000Z', get from() { if (locked) reads++; return `old-${i}`; }}));
    const store = storeWith(w, () => appendLedger({kind: 'handover', phase: 'transferred', handoverId: `gap-${++seq}`,
      from: 'gap-a', to: 'gap-b', taskIds: []}, w.home));
    const change = store.change.bind(store);
    store.change = (k, action, fields, opts) => change(k, action, fields,
      {...opts, check: work => { locked = true; try { opts.check(work); } finally { locked = false; } }});
    const result = unholdWorksAfterWake({home: w.home, role: w.role, held: w.stops()[0].sleepHeldWorks,
      since: ledgerMark(w.home), entries: [...readLedger(w.home), ...past], store});
    assert.deepEqual(result, {unheld: [key], skipped: []});
    assert.equal(reads, 0, `지난 인계 ${count}건`);
  }
});
