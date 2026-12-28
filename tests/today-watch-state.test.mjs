// Why: 오늘 패널이 tmux 세션 이름 kadan-watch만 봐서, 터미널에서 직접 띄운 감시기를 '꺼짐'으로 답했다.
// 현황 화면과 같은 재료(프로세스 목록 + 주기 기록)로 판정하는지, 지연을 오류보다 먼저 보는지 본다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {createDashboardTodayReader} from '../src/dashboard-today.mjs';
import {buildSystemStatus} from '../src/today-details.mjs';
import {createDashboardReaders} from '../src/commands/tree-wall.mjs';
import {watchProcessName} from '../src/watch-system.mjs';
import {CYCLE_STALE_MS, CYCLE_RECORD_MS} from '../src/watch-cycle.mjs';

const URL_ALL = new URL('http://localhost/api/dashboard/today?scope=all');
const MIN = 60_000;
function makeHome() {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-today-watch-')));
  createDatabase(home);
  writeStorageMarker(home, 'sqlite');
  return home;
}
// 감시기 프로세스 하나와 주기 기록 하나를 놓고 오늘 패널의 감시기 칸을 읽는다. ago는 '지금'에서 몇 ms 앞인지다.
function stateOf({processes, cycle = null, sessions = []}) {
  const home = makeHome(), time = Date.now() + 24 * 3_600_000;
  const iso = ago => new Date(time - ago).toISOString();
  if (cycle) appendLedger({kind: 'watch-cycle', by: 'watch', pid: cycle.pid, ok: cycle.ok, t: iso(cycle.ago)}, home);
  const read = createDashboardTodayReader(home, {now: () => time,
    listSessions: () => { if (sessions === null) throw new Error('세션 모름');return sessions; },
    readWatchProcesses: () => {
      if (processes === null) throw new Error('프로세스 목록 조회 실패');
      return processes.map(({pid, startedAgo}) => ({pid, startedAt: iso(startedAgo)}));
    }});
  const {watch} = read(URL_ALL).system;
  return [watch.state, watch.label];
}
const HOUR = 60 * MIN, one = [{pid: 7, startedAgo: HOUR}];
const watchSession = [{session: 'kadan-watch', alive: true, pid: 7}];

test('세션 없이 직접 띄운 감시기: 살아 있으면 주기 기록으로 판정하고, 꺼지면 꺼짐, 조회 실패면 모름이다', () => {
  assert.deepEqual(stateOf({processes: one, cycle: {pid: 7, ok: true, ago: MIN}}), ['ok', '감시기 정상']);
  assert.deepEqual(stateOf({processes: one, cycle: {pid: 7, ok: false, ago: MIN}}), ['error', '감시기 오류']);
  assert.deepEqual(stateOf({processes: one, cycle: {pid: 7, ok: true, ago: CYCLE_STALE_MS + 1000}}),
    ['stale', '감시기 지연']);
  assert.deepEqual(stateOf({processes: [{pid: 7, startedAgo: MIN}]}), ['starting', '감시기 시작 중']);
  assert.deepEqual(stateOf({processes: [], cycle: {pid: 7, ok: true, ago: MIN}}), ['absent', '감시기 꺼짐']);
  assert.deepEqual(stateOf({processes: null, cycle: {pid: 7, ok: true, ago: MIN}}), ['unknown', '감시기 모름']);
  assert.deepEqual(stateOf({processes: null, sessions: watchSession}), ['unknown', '감시기 모름']);
  assert.deepEqual(stateOf({processes: one, sessions: null, cycle: {pid: 7, ok: true, ago: MIN}}),
    ['ok', '감시기 정상'], '세션 목록을 못 읽어도 프로세스로 판정한다');
});

test('마지막 주기가 오류여도 15분이 지나면 오류가 아니라 지연이다(현황 화면과 같은 순서)', () => {
  const old = {pid: 7, ok: false, ago: CYCLE_STALE_MS + 1000};
  assert.deepEqual(stateOf({processes: one, sessions: watchSession, cycle: old}), ['stale', '감시기 지연']);
  assert.deepEqual(stateOf({processes: one, sessions: watchSession, cycle: {...old, ago: CYCLE_STALE_MS - 1000}}),
    ['error', '감시기 오류']);
});

test('방금 다시 띄운 감시기는 앞 감시기의 주기 기록을 자기 것으로 보지 않는다(현황 화면과 같다)', () => {
  const before = {pid: 5, ok: true, ago: 2 * MIN};
  assert.equal(stateOf({processes: [{pid: 7, startedAgo: MIN}], cycle: before})[0], 'starting');
  assert.equal(stateOf({processes: [{pid: 7, startedAgo: CYCLE_RECORD_MS + MIN}], cycle: before})[0], 'unknown');
});

test('감시기가 둘 떠 있으면 지금처럼 마지막 주기 기록으로 보이고 새 상태를 만들지 않는다', () => {
  const two = [{pid: 7, startedAgo: HOUR}, {pid: 8, startedAgo: MIN}];
  for (const pid of [7, 8]) {
    const at = cycle => stateOf({processes: two, sessions: watchSession, cycle: {pid, ...cycle}})[0];
    assert.equal(at({ok: true, ago: 2 * MIN}), 'ok');
    assert.equal(at({ok: false, ago: 2 * MIN}), 'error');
    assert.equal(at({ok: true, ago: CYCLE_STALE_MS + 1000}), 'stale');
  }
  assert.equal(stateOf({processes: two, sessions: watchSession})[0], 'starting');
});

// 주기 기록 하나를 그대로 넣어 판정만 본다. session: 감시기 세션이 살아 있음(true)·없음(false)·세션 목록 못 읽음(null).
function judge({processes, session, cycle}) {
  const time = Date.now();
  const lastWatchCycle = cycle && {kind: 'watch-cycle', ...cycle,
    t: typeof cycle.t === 'number' ? new Date(time + cycle.t).toISOString() : cycle.t};
  return buildSystemStatus({scan: {lastAutopilot: null, lastWatchCycle}, time, runtimeKnown: session !== null,
    aliveBySession: session ? {'kadan-watch': {alive: true}} : {}, watchProcesses: processes}).watch.state;
}
const two = [7, 8].map(pid => ({pid, startedAt: new Date(Date.now() - HOUR).toISOString()}));

test('pid가 없거나 숫자가 아닌 주기 기록: 프로세스를 하나로 못 가리면 기록의 시각과 결과로 판정한다', () => {
  for (const pid of [undefined, null, 'x', 7]) {
    for (const seen of [{processes: undefined, session: true}, {processes: undefined, session: null},
      {processes: two, session: true}, {processes: two, session: null}]) {
      const at = cycle => judge({...seen, cycle: {pid, ...cycle}});
      const label = `pid ${pid}, 세션 ${seen.session}, 프로세스 ${seen.processes?.length}`;
      assert.equal(at({ok: true, t: -MIN}), 'ok', label);
      assert.equal(at({ok: false, t: -MIN}), 'error', label);
      assert.equal(at({ok: true, t: -CYCLE_STALE_MS - 1000}), 'stale', label);
      assert.equal(at({ok: false, t: -CYCLE_STALE_MS - 1000}), 'stale', label);
    }
  }
  // 프로세스가 하나면 지금처럼 자기 pid의 기록만 자기 것이다.
  const single = pid => judge({processes: two.slice(0, 1), session: true, cycle: {pid, ok: true, t: -MIN}});
  assert.deepEqual([single(7), single(8), single(undefined)], ['ok', 'unknown', 'unknown']);
});

test('세션 목록도 못 읽고 쓸 만한 주기 기록도 없으면 시작 중으로 꾸미지 않고 모름이다', () => {
  const unusable = [null, ...['not-a-date', undefined, MIN].flatMap(t => [{pid: 7, ok: true, t}, {ok: false, t}])];
  for (const cycle of unusable) {
    const label = JSON.stringify(cycle);
    assert.equal(judge({processes: undefined, session: null, cycle}), 'unknown', label);
    assert.equal(judge({processes: undefined, session: false, cycle}), 'absent', label);
    assert.equal(judge({processes: undefined, session: true, cycle}), 'starting', `세션은 살아 있다: ${label}`);
  }
});

// 대시보드 서버가 쓰는 실제 연결: 가짜 tmux(세션 없음)와 가짜 ps(이 홈의 감시기 이름 한 줄)만 PATH 앞에 둔다.
test('대시보드 판독기 묶음: tmux 세션이 없어도 ps에 있는 이 홈의 감시기를 살아 있는 것으로 본다', async t => {
  const home = makeHome(), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-today-watch-bin-'));
  const old = process.env.PATH;
  fs.writeFileSync(path.join(dir, 'tmux'), "#!/bin/sh\necho 'no server running on /tmp/fake' >&2\nexit 1\n",
    {mode: 0o755});
  fs.writeFileSync(path.join(dir, 'ps'),
    `#!/bin/sh\necho ' 4321 Thu Jan  1 00:00:00 2026 ${watchProcessName(home)}'\n`, {mode: 0o755});
  process.env.PATH = `${dir}${path.delimiter}${old}`;
  t.after(() => { process.env.PATH = old; });
  const t0 = new Date(Date.now() - 1000).toISOString();
  appendLedger({kind: 'watch-cycle', by: 'watch', pid: 4321, ok: true, t: t0}, home);
  const {loadToday} = createDashboardReaders(home, {sessionWaitMs: 10_000});
  assert.equal((await loadToday(URL_ALL)).system.watch.state, 'ok');
});
