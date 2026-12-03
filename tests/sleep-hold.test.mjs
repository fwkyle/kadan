import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ledgerHome, appendLedger, readLedger} from '../src/ledger.mjs';
import {sleepRoles, sleepDeps} from '../src/commands/sleep.mjs';
import {reopenRole} from '../src/reopen.mjs';
import {describeUnhold} from '../src/commands/reopen.mjs';
import {stopRole} from '../src/role-stop.mjs';
import {unholdWorksAfterWake, unholdNote, ownedOpenWorksOf} from '../src/sleep-hold.mjs';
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
  const result = unholdWorksAfterWake({home: w.home, role: w.role, held: [{key: 'demo/없는-업무', revision: 2}], entries: readLedger(w.home)});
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
