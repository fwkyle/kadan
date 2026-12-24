// 세대 판정 불변식: "살아 있는 역할에 kadan start를 다시 친 기록은 같은 세대, stop·PID 변경·바닥 변경 뒤의 start는 새 세대".
// 작은 상태 기계로 역할의 삶(시작·다시 침·끄기·비정상 종료·깨우기·재시작·교대)을 정해진 깊이까지 모두 펼치고, 닿은 상태마다 불변식을 본다.
// 정답은 launchStart를 흉내 내지 않는다: 모형이 프로세스를 띄울 때마다 세대 번호를 새로 매기고 기록 밖(WeakMap)에 적어 둔다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {launchStart, launchStartOf} from '../src/role-conversation.mjs';
import {advanceStart, shownStart} from '../src/lifecycle-tail.mjs';
import {checkpointSecretary, inspectSecretaryCheckpoint, startDigest} from '../src/secretary-resume.mjs';
import {restoreCandidates} from '../src/server-restore.mjs';
import {inspectRecovery} from '../src/recovery.mjs';
import {resolveFrom} from '../src/refresh-plan.mjs';
import {Handover} from '../src/handover.mjs';
import {restartRole} from '../src/restart.mjs';
import {settingsWith} from './helpers/runner-table.mjs';

const DEPTH = 6;
const HOME = fs.realpathSync(fs.mkdtempSync(path.join(process.env.KADAN_HOME, 'generation-')));
const WORK = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-generation-'))), OTHER = path.join(HOME, 'other');
fs.mkdirSync(OTHER);
const ROLE = 'g-감독', SESSION = `kadan-${ROLE}`;
const command = generation => `claude --model model-${generation}`;

// 상태: {entries, live: 지금 떠 있는 세대 또는 null, last: 마지막으로 띄운 세대 또는 null, next: 다음 세대 번호}.
// truth(record) = 그 기록을 남길 때 떠 있던 세대. 명령 없이 띄운 세대는 launch가 null이다.
const truth = new WeakMap();
const initial = {entries: [], live: null, last: null, next: 1, path: []};
const at = state => new Date(Date.UTC(2026, 0, 1) + state.entries.length * 1000).toISOString();

function spawn(state, name, {cmd = true, floor = 'tmux', pid = String(100 + state.next), extra = {}} = {}) {
  const generation = {id: state.next, pid, floor, launch: null};
  const record = {t: at(state), kind: 'start', floor, role: ROLE, session: SESSION, by: '시험', cwd: WORK, panePid: pid,
    roleProfile: 'conductor', ...(cmd ? {cmd: command(state.next)} : {}), ...extra};
  if (cmd) generation.launch = record;
  truth.set(record, generation);
  return {entries: [...state.entries, record], live: generation, last: generation, next: state.next + 1, path: [...state.path, name]};
}
function again(state, name, cwd) {
  const record = {t: at(state), kind: 'start', floor: state.live.floor, role: ROLE, session: SESSION, by: '시험', cwd,
    panePid: state.live.pid, window: 'hidden', roleProfile: 'conductor'};
  truth.set(record, state.live);
  return {...state, entries: [...state.entries, record], path: [...state.path, name]};
}
const stopped = (state, extra = {}) => ({...state, live: null,
  entries: [...state.entries, {t: at(state), kind: 'stop', role: ROLE, session: SESSION, ...extra}]});
const lastRecord = state => state.entries.findLast(e => e.kind === 'start');

// 지금 상태에서 할 수 있는 일. 떠 있을 때와 꺼졌을 때 할 수 있는 일이 다르다(kadan 명령과 같다).
const ACTIONS = {
  '시작': s => !s.live && spawn(s, '시작'),
  '명령 없이 시작': s => !s.live && spawn(s, '명령 없이 시작', {cmd: false}),
  '다시 침(같은 폴더)': s => s.live && again(s, '다시 침(같은 폴더)', WORK),
  '다시 침(다른 폴더)': s => s.live && again(s, '다시 침(다른 폴더)', OTHER),
  '끄기': s => s.live && {...stopped(s), path: [...s.path, '끄기']},
  '비정상 종료': s => s.live && {...s, live: null, path: [...s.path, '비정상 종료']}, // 원장에 아무것도 남지 않는다
  '깨우기': s => !s.live && s.last?.launch && s.entries.at(-1).kind === 'stop' // stop에 대화가 남은 세대만 깨운다
    && spawn(s, '깨우기', {extra: {reopenOf: startDigest(lastRecord(s))}}),
  '재시작': s => s.live?.launch && spawn(stopped(s, {restart: true}), '재시작', {extra: {restartOf: startDigest(lastRecord(s))}}),
  // 교대: 이 이름의 선임은 인계 stop으로 끝난다. 후임은 다른 이름이라 이 세션에는 stop만 남는다.
  '교대로 종료': s => s.live && {...stopped(s, {handoverId: 'h'}), path: [...s.path, '교대로 종료']},
  // 다른 바닥에서 같은 번호의 PID로 명령 없이 뜬 세대. 바닥을 보지 않으면 옛 명령을 빌린다.
  '바닥 바꿔 명령 없이 시작': s => !s.live && s.last
    && spawn(s, '바닥 바꿔 명령 없이 시작', {cmd: false, floor: s.last.floor === 'tmux' ? 'herdr' : 'tmux', pid: s.last.pid}),
};

function explore(visit) {
  let frontier = [initial], states = 0;
  const seen = new Set();
  for (let depth = 0; depth <= DEPTH; depth++) {
    const next = [];
    for (const state of frontier) {
      states++;
      state.path.forEach(name => seen.add(name));
      visit(state);
      if (depth < DEPTH) for (const act of Object.values(ACTIONS)) { const made = act(state); if (made) next.push(made); }
    }
    frontier = next;
  }
  return {states, seen};
}
const where = state => state.path.join(' → ') || '(처음)';

test('모형: launchStart는 언제나 마지막 start가 속한 세대를 띄운 기록이고, 다른 세대의 명령을 빌리지 않는다', () => {
  const {states, seen} = explore(state => {
    const last = lastRecord(state), got = launchStart(state.entries);
    assert.equal(got, last ? truth.get(last).launch : null, where(state));
    // 가운데 기록도 같다: 지문으로 찾은 옛 기록에서 그 세대를 띄운 start를 찾는다.
    for (const record of state.entries) {
      if (record.kind === 'start') assert.equal(launchStartOf(state.entries, record), truth.get(record).launch, where(state));
    }
  });
  assert.deepEqual([...seen].sort(), Object.keys(ACTIONS).sort(), '모든 행동이 한 번은 일어났다');
  assert.ok(states > 4000, `펼친 상태 ${states}개`);
});

test('모형: 사건을 하나씩 받는 세대 상태도 같은 답이고, 앞 상태를 고치지 않으며, 위치만 담아도 같다', () => {
  explore(state => {
    let byEntry = null, byIndex = null;
    for (const [index, entry] of state.entries.entries()) {
      const before = byEntry && {...byEntry}, held = byEntry;
      byEntry = advanceStart(byEntry, entry);
      byIndex = advanceStart(byIndex, entry, index);
      assert.deepEqual(held, before, where(state));
    }
    const last = lastRecord(state), launch = last ? truth.get(last).launch : null;
    assert.equal(shownStart(byEntry), launch ?? last ?? null, where(state));
    assert.equal(state.entries[shownStart(byIndex)], launch ?? last, where(state));
    if (last) assert.equal(byEntry.stopped, state.entries.at(-1).kind === 'stop', where(state));
  });
});

test('바닥 칸이 문자열이 아니면 모르는 바닥으로 본다(PID로만 세대를 가른다)', () => {
  const start = extra => ({kind: 'start', session: 'kadan-a', panePid: '1', ...extra});
  for (const floor of [{}, ['tmux'], true, 7, '', null, undefined]) {
    const launched = advanceStart(null, start({floor, cmd: 'claude'}));
    assert.equal(launched.floor, null, String(floor));
    const known = start({floor: 'tmux', cmd: 'claude'}), retyped = advanceStart(advanceStart(null, known), start({floor}));
    assert.deepEqual([retyped.launch, retyped.floor], [known, 'tmux'], String(floor));
  }
});

test('모형: 다시 침은 띄운 기록을 바꾸지 않고, 새로 띄운 start는 언제나 바꾼다', () => {
  explore(state => {
    const before = launchStart(state.entries);
    for (const [name, act] of Object.entries(ACTIONS)) {
      const next = act(state);
      if (!next || next.entries.at(-1)?.kind !== 'start' || next.entries.length === state.entries.length) continue;
      const after = launchStart(next.entries);
      if (name.startsWith('다시 침')) assert.equal(after, before, `${where(state)} → ${name}`);
      else assert.equal(after !== null && after === before, false, `${where(state)} → ${name}`);
    }
  });
});

// 띄운 기록을 읽는 네 곳이 모형의 정답과 같은 값을 내는지 본다. 명령 없이 띄운 세대는 마지막 기록 그대로다.
test('모형: 복구 조회·교대·서버 복원은 정답 세대의 명령·폴더를, 세대 대조는 마지막 기록을 쓴다', () => {
  const snapshot = {sessions: [SESSION], observedAt: '2025-01-01T00:00:00Z'};
  explore(state => {
    const last = lastRecord(state);
    if (!last) return;
    const generation = truth.get(last), want = generation.launch ?? last;
    const stoppedAfter = state.entries.at(-1).kind === 'stop';
    // 서버 복원 후보(끈 기록은 무시하고 어느 세대를 고르는지만 본다)
    const [item] = restoreCandidates(state.entries, {}, snapshot, {ignoreStops: true});
    if (last.floor === 'tmux') assert.deepEqual([item.start, item.lastStart], [want, last], where(state));
    // 교대의 선임
    const from = resolveFrom({argv: [ROLE], home: HOME, entries: state.entries, sourceEnded: !state.live, alive: () => Boolean(state.live)});
    assert.equal(from.previousCmd, want.cmd, where(state));
    // 로티 탭 복원 조회
    if (stoppedAfter || last.floor !== 'tmux') return;
    const deps = {home: HOME, entries: [...state.entries, {kind: 'window', role: ROLE, session: SESSION, panePid: last.panePid, rottieTerminalId: 'tab'}],
      livePane: () => null};
    const context = inspectRecovery({terminal: 'tab'}, deps);
    assert.deepEqual([context.cwd, context.model, context.startDigest, context.panePid],
      [want.cwd, generation.launch ? `model-${generation.id}` : undefined, startDigest(last), last.panePid], where(state));
  });
});

test('모형: 재시작·인계는 명령을 아는 산 세대만 정답 명령으로 이어 가고, 모르는 세대는 끄기 전에 거절한다', () => {
  const hierarchy = path.join(HOME, 'parents.json'), context = path.join(HOME, 'context.md');
  fs.writeFileSync(hierarchy, JSON.stringify({[ROLE]: '@user'}));
  fs.writeFileSync(context, '승인 범위');
  const done = new Set();
  explore(state => {
    if (!state.live || state.live.floor !== 'tmux' || state.path.length > 3) return; // 파일을 쓰는 시험이라 얕은 상태만 본다
    const {live} = state, last = lastRecord(state), key = where(state);
    done.add(live.launch ? '명령 앎' : '명령 모름');
    const calls = [], recorded = [];
    const floor = {name: 'tmux', alive: () => true, pid: () => live.pid, stop: () => calls.push('stop'),
      create: options => { calls.push(options); return {panePid: '999'}; }};
    const settings = settingsWith({claude: {spawn: 'claude --model {model}', resume: 'claude --model {model} --resume {conversation}',
      conversation: {kind: 'open-file', pattern: '/talk-([a-z0-9]+)$'}}});
    const restart = () => restartRole({home: HOME, role: ROLE, session: SESSION, flags: {}, floor, settings, deps: {
      read: () => state.entries, record: e => recorded.push(e), pendingCards: () => [], closeWindow: () => ({}), openWindow: () => ({}),
      paneInfo: () => ({panePid: live.pid}), openFiles: () => ['/talk-abc1'], beforeStop: () => {},
      processTree: () => [{pid: live.pid, ppid: '1', args: '-zsh'}, {pid: '150', ppid: live.pid, args: live.launch?.cmd ?? 'claude'}]}});
    const started = [];
    const alive = new Set([SESSION]);
    const rows = [...state.entries];
    const swap = () => new Handover({home: fs.mkdtempSync(path.join(HOME, 'swap-')), env: {}, readEntries: () => rows, record: () => {}, send: () => {},
      floor: {name: 'tmux', alive: s => alive.has(s), pid: s => (s === SESSION ? live.pid : '30')},
      start: (role, cmd, cwd) => { started.push([cmd, cwd]); alive.add(`kadan-${role}`);
        rows.push({kind: 'start', role, session: `kadan-${role}`, panePid: '30', cmd, cwd}); }})
      .begin(ROLE, {to: '후임', hierarchy, context, atBoundary: true});
    if (!live.launch) {
      assert.throws(restart, /실행 명령 기록이 없다/, key);
      assert.throws(swap, /--cmd 필요/, key);
      assert.deepEqual([calls, started], [[], []], key);
      return;
    }
    restart();
    assert.equal(calls[1].cwd, WORK, key);
    assert.ok(calls[1].cmd.startsWith(`${live.launch.cmd} --resume abc1`), key);
    assert.equal(recorded[1].restartOf, startDigest(last), key);
    assert.equal(swap().oldPid, live.pid, key);
    assert.deepEqual(started, [[live.launch.cmd, WORK]], key);
  });
  assert.deepEqual([...done].sort(), ['명령 모름', '명령 앎']);
});

// ---- 표: 기록 순서 → 띄운 기록 ----
const L = (n, extra = {}) => ({kind: 'start', session: 's', floor: 'tmux', cmd: `run-${n}`, panePid: '1', n, ...extra});
const R = (extra = {}) => ({kind: 'start', session: 's', floor: 'tmux', panePid: '1', ...extra});
const S = (extra = {}) => ({kind: 'stop', session: 's', ...extra});
const TABLE = [
  ['시작만', [L(1)], 1],
  ['다시 침 한 번·여러 번', [L(1), R(), R({cwd: '/other'}), R()], 1],
  ['끈 뒤 마지막 세대', [L(1), R(), S()], 1],
  ['끈 뒤 명령 없는 시작(PID가 우연히 같음)', [L(1), S(), R()], null],
  ['비정상 종료 뒤 명령 없는 시작(PID 다름)', [L(1), R({panePid: '2'})], null],
  ['명령 없는 새 세대를 다시 침', [L(1), R({panePid: '2'}), R({panePid: '2'})], null],
  ['재시작(stop restart) 뒤 새 세대를 다시 침', [L(1), R(), S({restart: true}), L(2, {panePid: '2'}), R({panePid: '2'})], 2],
  ['깨운 세대를 다시 침', [L(1), S(), L(2, {panePid: '2', reopenOf: 'x'}), R({panePid: '2'})], 2],
  ['다른 바닥의 같은 번호 PID', [L(1), R({floor: 'herdr'})], null],
  ['바닥 칸이 없는 옛 기록', [L(1, {floor: undefined}), R()], 1],
  ['바닥 칸이 없는 기록 뒤 다른 바닥', [L(1, {floor: undefined}), R(), R({floor: undefined}), R({floor: 'herdr'})], null],
  ['PID를 모르는 다시 침', [L(1), R({panePid: undefined})], null],
  ['PID 글자·숫자 차이', [L(1, {panePid: 1}), R()], 1],
  ['stop 없는 소멸 뒤 PID가 우연히 같은 새 시작', [L(1), R(), L(2), R()], 2],
  ['두 번 끈 뒤 마지막 세대', [L(1), R(), S(), S()], 1],
  ['사이에 낀 창·우편 기록', [L(1), {kind: 'window', session: 's'}, R(), {kind: 'send', session: 's'}], 1],
  ['기록 없음', [], null],
];
for (const [name, events, want] of TABLE) {
  test(`표: ${name} → ${want === null ? '띄운 기록 없음' : `run-${want}`}`, () => assert.equal(launchStart(events)?.n ?? null, want));
}

// ---- 자유 세션(solo)·비서 ----
test('solo: 다시 친 뒤에도 복구 조회·교대·서버 복원이 프로필을 solo로 읽는다(재시작은 relaunch-records.test.mjs)', () => {
  const launched = {t: '2026-01-01T00:00:00Z', kind: 'start', floor: 'tmux', role: '자유', session: 'kadan-자유', cwd: WORK, panePid: '1',
    cmd: 'claude --model m', roleProfile: 'solo', rottieTerminalId: 'tab'};
  // 다시 친 기록이 프로필 칸을 잃어도(옛 카단이 남긴 기록) 띄운 기록의 프로필을 쓴다.
  for (const extra of [{roleProfile: 'solo'}, {}]) {
    const entries = [launched, {t: '2026-01-02T00:00:00Z', kind: 'start', floor: 'tmux', role: '자유', session: 'kadan-자유', cwd: OTHER,
      panePid: '1', rottieTerminalId: 'tab', ...extra}];
    assert.equal(resolveFrom({argv: ['자유'], home: HOME, entries, alive: () => true}).roleProfile, 'solo');
    assert.deepEqual(restoreCandidates(entries, {자유: '@user', 하위: '자유'}, {sessions: ['kadan-자유'], observedAt: '2026-01-03T00:00:00Z'}), []);
    assert.equal(inspectRecovery({terminal: 'tab', cwd: WORK}, {home: HOME, entries, livePane: () => null}).cwd, WORK);
  }
});

test('비서: 명령 없이 시작한 세대는 다시 쳐도 체크포인트 대상이 아니다', () => {
  const start = {kind: 'start', floor: 'tmux', role: '비서', session: 'kadan-비서', cwd: WORK, panePid: '1'};
  const entries = [start, {...start, cwd: OTHER}];
  assert.equal(checkpointSecretary({home: HOME, floor: {name: 'tmux', pid: () => '1'}, read: () => entries}), null);
  assert.equal(inspectSecretaryCheckpoint({home: HOME, entries}).kind, 'unsupported');
});
