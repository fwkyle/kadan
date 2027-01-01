import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {watchOverview} from '../src/watch-overview.mjs';
import {renderWatchVerdict} from '../src/watch-overview-wall.mjs';
import {runDoctor} from '../src/doctor.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {createWallLedger} from '../src/dashboard-wall-ledger.mjs';
import {advancePruneFacts, pruneStatus} from '../src/watch-cycle.mjs';

// Why: 관계표 자동 정리가 며칠째 거절돼도 원장 한 줄뿐이라 아무도 몰랐다(KDN-TODO-028).
// doctor와 감시 판정이 같은 기록에서 같은 글을 보이는지, 이틀 넘게 이어진 실패만 주의가 되는지 본다.
const HOUR = 3_600_000, NOW = Date.parse('2026-12-20T00:00:00Z'), PID = 42;
const ago = hours => new Date(NOW - hours * HOUR).toISOString();
const CHANGED = '판정 중 원장·카드 변경: 적용하지 않음';
const cycle = (extra = {}) => ({kind: 'watch-cycle', by: 'watch', pid: PID, t: ago(0.02), hierarchy: '/x/parents.json',
  judge: true, ok: true, ...extra});
const good = (hours, extra = {}) => ({kind: 'hierarchy-prune', by: 'watch', t: ago(hours), applied: true, removeCount: 3,
  retainCount: 120, backup: '/b', error: null, ...extra});
const bad = (hours, error = CHANGED) => ({kind: 'hierarchy-prune', by: 'watch', t: ago(hours), applied: false,
  removeCount: null, retainCount: null, backup: null, error});
const broken = () => ({...bad(0), t: 'invalid'});

function homeOf(entries) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-prune-status-'));
  for (const entry of entries) appendLedger(entry, home);
  return home;
}
const overview = entries => watchOverview({center: {runtimeKnown: false, roles: [], boards: []}, entries,
  processes: [{pid: PID, startedAt: ago(200)}], readFile: () => { throw new Error('없음'); }, now: NOW});
function doctorRow(home) {
  const repoRoot = path.join(home, 'no-repo');
  return runDoctor({home, repoRoot, userHome: repoRoot, cli: path.join(repoRoot, 'cli.mjs'), platform: 'linux',
    env: {KADAN_HOME: home, KADAN_SOCKET: 'kadan-prune-test', KADAN_WINDOW: 'none'}, nodeVersion: '24.1.0',
    floorName: 'tmux', run: () => ({status: 0, stdout: 'tmux 3.4\n'}), now: NOW,
    probes: {alive: () => true, watchProfile: () => false, bridgeStatus: () => 'no-secret'}})
    .checks.find(c => c.id === 'hierarchy-prune');
}

const CASES = [
  ['지운 줄이 있는 성공', [good(3), cycle()], 'ok', '12/20 06:00 성공(지움 3, 남김 120)'],
  ['지울 줄이 없는 성공', [good(3, {applied: false, removeCount: 0, retainCount: 8}), cycle()], 'ok',
    '12/20 06:00 성공(지울 역할 없음, 남김 8)'],
  ['첫날 세 번 실패는 주의가 아니다', [good(28), bad(4), bad(3), bad(2), cycle()], 'ok',
    `12/20 07:00 실패(${CHANGED}), 다음 차례에 다시 시도`],
  ['이틀이 안 된 실패는 주의가 아니다', [good(71), bad(47), bad(23), cycle()], 'ok',
    `12/19 10:00 실패(${CHANGED}), 다음 차례에 다시 시도`],
  ['이틀 넘게 이어진 실패는 주의다', [good(73), bad(49), bad(25), bad(1), cycle()], 'warn',
    `12/20 08:00 실패(${CHANGED}), 2일 넘게 계속 실패`],
  ['이유가 섞여도 이어진 실패다', [bad(75, 'A'), bad(51, 'B'), bad(27, 'C'), bad(3, 'D'), cycle()], 'warn',
    '12/20 06:00 실패(D), 3일 넘게 계속 실패'],
  ['중간에 한 번 성공하면 다시 센다', [bad(97), bad(73), good(49), bad(25), bad(1), cycle()], 'ok',
    `12/20 08:00 실패(${CHANGED}), 다음 차례에 다시 시도`],
  ['한 번 실패한 뒤 감시기가 멈춰 있던 시간은 실패로 세지 않는다', [bad(100), cycle()], 'ok',
    `12/16 05:00 실패(${CHANGED}), 다음 차례에 다시 시도`],
  ['며칠 멈췄다 다시 켠 뒤의 첫 실패는 새로 센다', [bad(100), cycle({t: ago(100)}), bad(0), cycle()], 'ok',
    `12/20 09:00 실패(${CHANGED}), 다음 차례에 다시 시도`],
  ['며칠 꺼 뒀다 다시 켠 뒤의 첫 실패는 새로 센다', [bad(100), cycle({t: ago(99), hierarchyPrune: 'off'}), bad(0), cycle()], 'ok',
    `12/20 09:00 실패(${CHANGED}), 다음 차례에 다시 시도`],
  ['멈췄다 켠 뒤 이틀 넘게 이어지면 그때부터 센 날수다', [bad(200), bad(73), bad(49), bad(25), bad(1), cycle()], 'warn',
    `12/20 08:00 실패(${CHANGED}), 3일 넘게 계속 실패`],
  ['두 실패 사이가 36시간이면 이어진 것이다', [bad(73), bad(37), bad(1), cycle()], 'warn',
    `12/20 08:00 실패(${CHANGED}), 3일 넘게 계속 실패`],
  ['두 실패 사이가 36시간을 넘으면 끊긴 것이다', [bad(73.01), bad(37), bad(0.99), cycle()], 'ok',
    `12/20 08:00 실패(${CHANGED}), 다음 차례에 다시 시도`],
  ['시각이 깨진 첫 실패가 뒤의 실패를 가리지 않는다', [broken(), bad(73), bad(49), bad(25), bad(1), cycle()], 'warn',
    `12/20 08:00 실패(${CHANGED}), 3일 넘게 계속 실패`],
  ['시각이 깨진 실패가 중간과 끝에 있어도 앞의 실패를 잇는다', [bad(73), bad(49), broken(), bad(25), broken(), cycle()], 'warn',
    `시각 모름 실패(${CHANGED}), 3일 넘게 계속 실패`],
  ['성공 뒤 시각이 깨진 실패 하나', [bad(73), bad(49), good(25), broken(), cycle()], 'ok',
    `시각 모름 실패(${CHANGED}), 다음 차례에 다시 시도`],
  ['앞선 실패의 시각이 미래여도 뒤의 실패를 센다', [bad(-9000), bad(73), bad(49), bad(25), bad(1), cycle()], 'warn',
    `12/20 08:00 실패(${CHANGED}), 3일 넘게 계속 실패`],
  ['시각이 깨진 순회의 설정은 쓰지 않는다', [good(3), cycle(), cycle({t: 'invalid', hierarchyPrune: 'off'})], 'ok',
    '12/20 06:00 성공(지움 3, 남김 120)'],
  ['끔', [bad(75), bad(51), bad(27), bad(3), cycle({hierarchyPrune: 'off'})], 'na', '꺼 둠(--hierarchy-prune off)'],
  ['관계표 없음', [good(30), cycle({hierarchy: null})], 'na', '안 함(감시기에 --hierarchy가 없음)'],
  ['기록 없음', [cycle()], 'na', '아직 기록 없음'],
];

for (const [name, entries, level, text] of CASES) {
  test(`doctor와 감시 판정이 같은 글을 보인다: ${name}`, () => {
    const home = homeOf(entries), row = doctorRow(home), m = overview(entries);
    assert.deepEqual([row?.state, row?.reason], [level, text]);
    assert.deepEqual(m.hierarchyPrune, {level, text});
    assert.ok(m.verdict.text.includes(`관계표 자동 정리 ${text}`), m.verdict.text);
    assert.match(renderWatchVerdict({monitoring: m}), /<dt>관계표 자동 정리<\/dt><dd>/);
    // 대시보드는 원장 전체 대신 상태표가 고른 기록만 받는다. 같은 글이어야 한다.
    const ready = createWallLedger(home, {now: () => NOW, log: message => assert.fail(message)}).prepare();
    assert.deepEqual(overview(ready.facts.watchEntries).hierarchyPrune, {level, text});
    assert.deepEqual(overview(readLedger(home)).hierarchyPrune, {level, text});
  });
}

test('기록이 하나씩 붙어도 대시보드 상태표는 전체 기록과 같은 답을 낸다', () => {
  const home = homeOf([cycle({t: ago(400)})]), wall = createWallLedger(home, {now: () => NOW, log: message => assert.fail(message)});
  for (const entry of [broken(), bad(350), bad(326), bad(302), bad(200), broken(), bad(176), bad(152), good(128), broken(),
    bad(104), bad(80), bad(56), broken(), bad(32), bad(8), cycle({t: 'invalid', hierarchy: null}), cycle()]) {
    appendLedger(entry, home);
    const facts = wall.prepare().facts, full = overview(readLedger(home)).hierarchyPrune;
    assert.deepEqual(overview(facts.watchEntries).hierarchyPrune, full, JSON.stringify(entry));
    assert.deepEqual([doctorRow(home).state, doctorRow(home).reason], [full.level, full.text]);
    assert.ok(facts.watchEntries.filter(e => e.kind === 'hierarchy-prune').length <= 3, '기록이 쌓여도 3건까지만 든다');
  }
});

test('첫 실패를 모르는 사실을 넘겨도 예외 없이 답한다', () => {
  for (const facts of [{last: bad(1), firstFailure: null}, {last: bad(1)}]) {
    assert.equal(pruneStatus({facts, cycle: cycle()}, NOW).level, 'ok');
  }
  const end = {...bad(1), sameStreak: true};
  assert.equal(advancePruneFacts(null, end).firstFailure, end, '처음이 없는 끝 기록은 스스로 처음이 된다');
});
