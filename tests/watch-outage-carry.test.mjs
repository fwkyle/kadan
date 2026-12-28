import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {runWatch} from '../src/watch-runner.mjs';
import {claudeSettingsPath} from '../src/stop-hook-settings.mjs';

// 원장·카드를 한 주기 못 읽었을 때, 그 주기에 판정하지 않은 세션 없는 경보가 '해결됨'으로 닫혔다가
// 다음 주기에 다시 울리던 문제(3번)의 재현 시험. 그 주기에도 실제로 판정한 경보는 그 판정을 따른다.
const epoch = Date.parse('2026-12-22T00:00:00Z');
const MINUTE = 60_000;
const BOSS = 'x-감독';

// Stop 훅 빠른 길을 켠 기계인데 codex 훅이 없는 상태를 만든다('훅신뢰' 경보가 매 정상 주기에 난다).
const settings = claudeSettingsPath(process.env.KADAN_HOME);
fs.mkdirSync(path.dirname(settings), {recursive: true});
fs.writeFileSync(settings, '{}');
process.env.CODEX_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-carry-codex-'));

const HELD = {id: `notify-held:${BOSS}`, kind: '알림밀림', level: 'AMBER', role: BOSS, holdCount: 3,
  holdCode: 'KADAN_HUMAN_ACTIVE', heldSince: '2026-12-22T00:00:00Z'};
const SWEEP = [{id: 'sweep-hold:ledger-array', kind: '모름', level: 'AMBER', message: '보류'},
  {id: 'sweep-repeat:ledger-array:f', kind: '모름', level: 'RED', message: '반복'}];
const UNJUDGED = [HELD.id, 'stop-hook:no-hooks-file', 'watch-ai:store'];
const SWEEPS = SWEEP.map(alert => alert.id);

const psFor = gb => ['  100     1   2048  05:00:00 /usr/bin/tmux', '  200   100   4096  05:00:00 /bin/zsh',
  `  300   200 ${gb * 1024 * 1024} 01:00 /usr/bin/node`].join('\n');

// outage(분): 'ledger' | 'card' | null. 나머지 함수도 분을 받는다.
async function watch({until = 8, outage = () => null, held = () => true, sweep = () => true, storeFails = () => true,
  hierarchyFails = () => false, decisionsFail = () => false, processGb = () => 0.1}) {
  let minute = 0;
  const records = [], controller = new AbortController();
  const parents = new Map([[BOSS, '@user']]);
  const entries = [{kind: 'start', role: BOSS, session: `kadan-${BOSS}`, panePid: 1, t: new Date(epoch).toISOString()}];
  await runWatch({
    floor: {list: () => [{session: `kadan-${BOSS}`, pid: 1}], read: () => '작업 중', alive: () => true},
    readEntries: () => { if (outage(minute) === 'ledger') throw new Error('원장 읽기 실패(시험)');return entries; },
    readCards: () => { if (outage(minute) === 'card') throw new Error('카드 읽기 실패(시험)');return []; },
    readWorks: () => [], parents, routes: new Map(), superRole: BOSS,
    readDecisions: () => { if (decisionsFail(minute)) throw new Error('결정 읽기 실패(시험)');return []; },
    loadHierarchy: () => {
      if (hierarchyFails(minute)) throw new Error('관계표 깨짐(시험)');
      return {parents, hash: 'h', path: '/qa/h.json'};
    },
    hierarchyPath: '/qa/h.json',
    holdTracker: {beginCycle() {}, endCycle() {}, isHeld: () => false, alerts: () => (held(minute) ? [HELD] : [])},
    sweepTick: () => ({holding: false, alerts: sweep(minute) ? SWEEP : []}),
    ai: {reports: {retire: () => { if (storeFails(minute)) throw new Error('저장소 실패(시험)'); }}, run: () => ({ok: true})},
    intervalMs: MINUTE, stallN: 100, idleMs: 600 * MINUTE, processEveryMs: 0,
    now: () => epoch + minute * MINUTE, sendAlert: () => {}, sendNudge: () => {}, print: () => {},
    record: e => { if (e.kind === 'alert') records.push({minute, id: e.id, resolved: e.resolved === true}); },
    spawn: (command, args) => {
      if (command === 'tmux') return {status: 0, stdout: '100 s 200\n'};
      if (command === 'ps') return {status: 0, stdout: args.join(' ').includes('rss=') ? psFor(processGb(minute)) : ''};
      return {status: 0, stdout: ''};
    },
    signal: controller.signal, sleep: async () => { if (++minute >= until) controller.abort(); },
  });
  const of = (id, resolved) => records.filter(row => row.id === id && row.resolved === resolved).map(row => row.minute);
  return {records, opened: id => of(id, false), closed: id => of(id, true)};
}

for (const how of ['ledger', 'card']) {
  test(`${how} 읽기 실패 한 주기: 판정하지 않은 세션 없는 경보는 거짓 해결도 재울림도 없다`, async () => {
    const run = await watch({outage: minute => (minute === 5 ? how : null)});
    for (const id of [...UNJUDGED, ...SWEEPS]) {
      assert.equal(run.opened(id).length, 1, `${id} 한 번만 울린다: ${JSON.stringify(run.opened(id))}`);
      assert.deepEqual(run.closed(id), [], `${id} 해결 기록 없음`);
    }
  });

  test(`${how} 읽기 실패 뒤 정상 주기에 실제로 풀려 있으면 그때 한 번 닫힌다`, async () => {
    const before = minute => minute < 5;
    const run = await watch({outage: minute => (minute === 5 ? how : null),
      held: before, sweep: before, storeFails: before});
    for (const id of UNJUDGED.filter(id => !id.startsWith('stop-hook'))) assert.deepEqual(run.closed(id), [6], id);
    // 카드만 못 읽은 주기에는 정기 대조를 실제로 봤으므로 그 주기에 닫힌다.
    for (const id of SWEEPS) assert.deepEqual(run.closed(id), [how === 'ledger' ? 6 : 5], id);
  });

  test(`${how} 읽기 실패 주기에도 실제로 판정한 경보는 그 주기에 닫힌다`, async () => {
    const down = minute => minute >= 5 && minute <= 9;
    const run = await watch({until: 12, outage: minute => (down(minute) ? how : null),
      hierarchyFails: minute => minute < 5, decisionsFail: minute => minute < 5,
      processGb: minute => (minute < 5 ? 13 : 0.1)});
    assert.deepEqual(run.closed('hierarchy:unreadable'), [5]);
    assert.deepEqual(run.closed('decisions:unreadable'), [5]);
    assert.equal(run.closed('process:memory').length, 1);
    assert.ok(down(run.closed('process:memory')[0]), `프로세스 경보 닫힘 ${run.closed('process:memory')}`);
    const own = how === 'ledger' ? 'ledger:unreadable' : 'cards:unreadable';
    assert.deepEqual([run.opened(own), run.closed(own)], [[5], [10]]);
  });
}

test('카드를 못 읽던 중 원장까지 못 읽은 주기는 카드 읽기 실패 경보를 닫지 않는다', async () => {
  const run = await watch({outage: minute => ({3: 'card', 4: 'ledger', 5: 'card'})[minute] ?? null});
  assert.deepEqual([run.opened('cards:unreadable'), run.closed('cards:unreadable')], [[3], [6]]);
  assert.deepEqual([run.opened('ledger:unreadable'), run.closed('ledger:unreadable')], [[4], [5]]);
});
