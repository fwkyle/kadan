import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {
  alertHeadline, alertText, assessProcesses, collectProcesses, exceededSignals, parseEtime, parsePs, processThresholds, DEFAULT_THRESHOLDS, DIRECT_GROUP, createProcessCache,
} from '../src/process-watch.mjs';

const MB = 1024; // ps rss는 KB
const SECRET = '--token=SECRET';

// 서버 100 → 직속 gzip/split(300,301), pane 200(세션 a) → node 210(2GB) · claude 211 · python 212(작고 오래됨)
// pane 400(세션 "b c") → node 410. 서버 밖 launchd(1) 아래 python 900(3GB)은 세지 않는다.
const PS = [
  `  100     1   20480  05:00:00 /opt/homebrew/bin/tmux`,
  `  300   100    1024  05:00:00 /usr/bin/gzip`,
  `  301   100     512  05:00:00 /usr/bin/split`,
  `  200   100    4096  05:00:00 /bin/zsh`,
  `  210   200 ${2048 * MB}  01:00:00 /opt/nvm dir/bin/node`,
  `  211   200 ${300 * MB}  01:00:00 claude`,
  `  212   210    5120  3-02:00:00 /usr/bin/python3.12`,
  `  400   100    4096  05:00:00 /bin/bash`,
  `  410   400 ${100 * MB}  02:00 node`,
  `  900     1 ${3072 * MB}  3-00:00:00 /usr/bin/python3`,
  `이건 깨진 줄`,
].join('\n');
const PANES = '100 a 200\n100 b c 400\n';

const fakeSpawn = (overrides = {}) => (command, args) => {
  if (command === 'tmux') return overrides.tmux ?? {status: 0, stdout: PANES};
  if (command === 'ps') return overrides.ps ?? {status: 0, stdout: PS};
  throw new Error(`예상 밖 호출 ${command}`);
};

test('etime 변환과 comm에 공백이 든 줄 읽기', () => {
  assert.equal(parseEtime('02:03'), 123);
  assert.equal(parseEtime('01:02:03'), 3723);
  assert.equal(parseEtime('3-02:00:00'), 3 * 86400 + 7200);
  assert.equal(parseEtime('이상함'), null);
  const rows = parsePs(PS);
  assert.equal(rows.length, 10);
  assert.equal(rows.find(r => r.pid === 210).name, 'node');
});

test('세션 귀속·서버 직속 묶음·서버 밖 제외·종류별 개수·오래 남은 작은 프로세스', () => {
  const calls = [];
  const result = collectProcesses((c, a) => { calls.push(c); return fakeSpawn()(c, a); }, {socket: 'kadan'});
  assert.deepEqual(calls, ['tmux', 'ps'], 'tmux 1회 + ps 1회');
  assert.equal(result.ok, true);
  const by = Object.fromEntries(result.sessions.map(s => [s.session, s]));
  assert.deepEqual(Object.keys(by).sort(), [DIRECT_GROUP, 'a', 'b c'].sort());
  assert.equal(by.a.count, 4);
  assert.equal(by.a.kinds.node, 1); assert.equal(by.a.kinds.claude, 1); assert.equal(by.a.kinds.python, 1);
  assert.equal(by.a.leak, 1, '3일 넘은 5MB python 하나');
  assert.equal(by.a.big[0].pid, 210);
  assert.equal(by.a.big[0].rssMb, 2048);
  assert.equal(by['b c'].count, 2);
  assert.equal(by[DIRECT_GROUP].kinds.gzip, 1);
  assert.equal(by[DIRECT_GROUP].kinds.split, 1);
  assert.equal(result.count, 9, '서버 밖 python 900은 세지 않는다');
  assert.equal(result.kinds.python, 1);
  assert.equal(result.sessions[0].session, 'a', 'RSS 순');
});

test('tmux·ps를 못 읽으면 0개로 꾸미지 않고 ok:false', () => {
  assert.equal(collectProcesses(fakeSpawn({tmux: {status: 1, stdout: ''}}), {socket: 'x'}).ok, false);
  assert.equal(collectProcesses(fakeSpawn({tmux: {status: 0, stdout: ''}}), {socket: 'x'}).ok, false);
  assert.equal(collectProcesses(fakeSpawn({ps: {status: 1, stdout: ''}}), {socket: 'x'}).ok, false);
});

test('설정 값이 없거나 잘못되면 키별로 시작값', () => {
  assert.deepEqual(processThresholds(null), DEFAULT_THRESHOLDS);
  assert.deepEqual(processThresholds({}), DEFAULT_THRESHOLDS);
  assert.deepEqual(processThresholds({processWatch: 'x'}), DEFAULT_THRESHOLDS);
  assert.deepEqual(processThresholds({processWatch: {totalGb: -1, processGb: 'a', python: 0, node: NaN}}), DEFAULT_THRESHOLDS);
  assert.deepEqual(processThresholds({processWatch: {totalGb: 20, node: 5}}), {...DEFAULT_THRESHOLDS, totalGb: 20, node: 5});
});

const snap = (patch = {}) => ({
  ok: true, count: 10, rssMb: 1000, leak: 0, biggest: [{pid: 1, name: 'node', rssMb: 100, session: 'a'}],
  kinds: {python: 0, node: 0}, sessions: [{session: 'a', count: 10, rssMb: 1000, big: [{pid: 1, name: 'node', rssMb: 100}]}], ...patch,
});

test('경보: 열림 → 같은 기준 집합이면 같은 신호 → 집합 바뀜 → 내려가도 3주기 뒤 닫힘', () => {
  const t = DEFAULT_THRESHOLDS;
  let r = assessProcesses(null, snap(), t);
  assert.deepEqual(r.alerts, []);
  const big = snap({rssMb: 13 * 1024});
  r = assessProcesses(r.state, big, t);
  assert.equal(r.alerts.length, 1);
  assert.equal(r.alerts[0].kind, '프로세스');
  assert.equal(r.alerts[0].level, 'RED');
  assert.deepEqual(r.alerts[0].signals, ['total']);
  const first = r.alerts[0];
  r = assessProcesses(r.state, big, t);
  assert.deepEqual(r.alerts[0].signals, first.signals, '같은 상태');
  const withNode = snap({rssMb: 13 * 1024, kinds: {python: 0, node: 40}});
  r = assessProcesses(r.state, withNode, t);
  assert.deepEqual(r.alerts[0].signals, ['total'], 'node 개수는 10분 지속 전이라 아직 신호가 아님');
  r = assessProcesses(r.state, withNode, t, 10 * 60_000);
  assert.deepEqual(r.alerts[0].signals, ['total', 'node']);
  // 못 읽은 주기는 닫힘으로 세지 않는다
  for (let i = 0; i < 5; i++) r = assessProcesses(r.state, {ok: false}, t);
  assert.equal(r.alerts.length, 1);
  r = assessProcesses(r.state, snap(), t); assert.equal(r.alerts.length, 1);
  r = assessProcesses(r.state, snap(), t); assert.equal(r.alerts.length, 1);
  r = assessProcesses(r.state, snap(), t); assert.equal(r.alerts.length, 0, '3번째 정상 주기에 닫힘');
});

test('보조 기준만 넘으면 AMBER, 큰 프로세스 1GB는 RED', () => {
  const t = DEFAULT_THRESHOLDS;
  const py = snap({kinds: {python: 31, node: 0}});
  assert.deepEqual(assessProcesses(null, py, t, 0).alerts, [], '개수는 순간값으로 울리지 않음');
  assert.equal(assessProcesses(assessProcesses(null, py, t, 0).state, py, t, 10 * 60_000).alerts[0].level, 'AMBER');
  // 큰 프로세스는 같은 PID가 10분 이어질 때만(아래 '지속 시간' 시험이 전체를 다룬다)
  const proc = {pid: 9, name: 'node', rssMb: 1100, session: 'a'};
  const one = assessProcesses(assessProcesses(null, snap({biggest: [proc]}), t, 0).state, snap({biggest: [proc]}), t, 600_000);
  assert.equal(one.alerts[0].level, 'RED');
  assert.deepEqual(one.alerts[0].signals, ['process']);
});

test('명령줄 전체는 요청하지 않고, 수집 결과·경보 본문 어디에도 없다', () => {
  // 가짜 ps는 args/command 열을 요청받았을 때만 비밀이 든 명령줄을 돌려준다.
  const seen = [];
  const spawn = (command, args) => {
    if (command !== 'ps') return fakeSpawn()(command, args);
    seen.push(args.join(' '));
    const asked = args.some(a => /^(args|command)=?/.test(a)) || /(^| )-o?\s?(args|command)/.test(args.join(' '));
    return {status: 0, stdout: asked ? PS.replace('/opt/nvm dir/bin/node', `/opt/nvm dir/bin/node ${SECRET}`) : PS};
  };
  const result = collectProcesses(spawn, {socket: 'kadan'});
  assert(seen.length === 1 && !/args|command/.test(seen[0]) && seen[0].includes('comm='), seen.join('|'));
  const alert = assessProcesses(null, result, {...DEFAULT_THRESHOLDS, totalGb: 0.001}).alerts[0];
  assert(alert, '낮춘 기준이라 경보가 난다');
  assert(alert.text.includes('node#210'), 'PID·이름·RSS는 담긴다');
  assert(!JSON.stringify(result).includes('SECRET'));
  assert(!alert.text.includes('SECRET') && !alert.text.includes('--token'));
});

test('6천 줄 입력(10배)을 파싱·트리하는 시간이 1초 안이다 (고정 문자열, 실제 프로세스 안 늘림)', () => {
  const lines = ['    1     0   1000  10:00:00 /opt/tmux'];
  const panes = [];
  for (let s = 0; s < 20; s++) {
    lines.push(`${10 + s} 1 4096 10:00 /bin/zsh`);
    panes.push(`1 s${s} ${10 + s}`);
  }
  for (let i = 0; i < 6000; i++) lines.push(`${1000 + i} ${10 + (i % 20)} ${1 + (i % 50) * 1024} ${i % 7}-01:00:00 /usr/bin/node`);
  const started = performance.now();
  const result = collectProcesses(fakeSpawn({tmux: {status: 0, stdout: panes.join('\n')}, ps: {status: 0, stdout: lines.join('\n')}}), {socket: 'k'});
  const ms = performance.now() - started;
  assert.equal(result.count, 6021);
  assert(ms < 1000, `측정 ${ms.toFixed(1)}ms`);
  if (process.env.PROCESS_WATCH_PRINT_COST) console.log(`cost 6021 lines: ${ms.toFixed(1)}ms`);
});

test('대시보드 재사용 캐시: TTL 안에서는 수집 1회', () => {
  let t = 0, n = 0;
  const get = createProcessCache(() => ({ok: true, n: ++n}), {ttlMs: 15_000, now: () => t});
  get(); t = 14_000; get();
  assert.equal(n, 1);
  t = 15_000; assert.equal(get().n, 2);
  const failing = createProcessCache(() => { throw new Error('boom'); }, {now: () => 0});
  assert.equal(failing().ok, false);
});

test('F1: tmux가 준 서버 PID 행이 ps에 없으면 0개 정상이 아니라 ok:false이고 열린 경보는 닫히지 않는다', () => {
  const t = DEFAULT_THRESHOLDS;
  for (const ps of ['', '이건 깨진 줄\n', '  999     1   2048  05:00:00 /usr/bin/other\n']) {
    const bad = collectProcesses(fakeSpawn({ps: {status: 0, stdout: ps}}), {socket: 'x'});
    assert.equal(bad.ok, false, JSON.stringify(ps));
  }
  let r = assessProcesses(null, snap({rssMb: 13 * 1024}), t);
  assert.equal(r.alerts.length, 1);
  for (let i = 0; i < 5; i++) r = assessProcesses(r.state, collectProcesses(fakeSpawn({ps: {status: 0, stdout: ''}}), {socket: 'x'}), t);
  assert.equal(r.alerts.length, 1, '빈 ps 5번에도 경보 유지');
});

test('F3: 정상 → 수집 실패 → 정상 → 실패 → 정상은 정상 연속이 끊겨 닫히지 않고, 연속 3번 정상만 닫는다', () => {
  const t = DEFAULT_THRESHOLDS, fail = {ok: false};
  let r = assessProcesses(null, snap({rssMb: 13 * 1024}), t);
  for (const sample of [snap(), fail, snap(), fail, snap()]) r = assessProcesses(r.state, sample, t);
  assert.equal(r.alerts.length, 1, '정상 1,실패,정상 1,실패,정상 1');
  assert.equal(r.state.normalCycles, 1);
  r = assessProcesses(r.state, snap(), t); assert.equal(r.alerts.length, 1);
  r = assessProcesses(r.state, snap(), t); assert.equal(r.alerts.length, 0, '이어진 3번째 정상');
});

test('사고 시작 시각(since)은 열린 동안 등급·기준 집합이 바뀌어도 같고, 닫혔다 다시 열리면 새 시각이다', () => {
  const t = DEFAULT_THRESHOLDS;
  const A = snap({rssMb: 13 * 1024}), B = snap({rssMb: 13 * 1024, kinds: {python: 0, node: 40}}), C = snap({kinds: {python: 0, node: 40}});
  let r = assessProcesses(null, A, t, 1000);
  const seen = [[r.alerts[0].level, r.alerts[0].signals.join('+'), r.alerts[0].since]];
  const step = (sample, at) => { r = assessProcesses(r.state, sample, t, at); seen.push([r.alerts[0].level, r.alerts[0].signals.join('+'), r.alerts[0].since]); };
  step(A, 2000);
  step(B, 3000); // node 개수는 10분 지속 뒤에야 신호가 된다
  const T = 3000 + 10 * 60_000;
  step(B, T); step(C, T + 1000); step(B, T + 2000); step(C, T + 3000);
  assert.deepEqual(seen, [['RED', 'total', 1000], ['RED', 'total', 1000], ['RED', 'total', 1000], ['RED', 'total+node', 1000],
    ['AMBER', 'node', 1000], ['RED', 'total+node', 1000], ['AMBER', 'node', 1000]], 'RED↔AMBER를 오가도 같은 사고');
  for (let i = 1; i <= 3; i++) r = assessProcesses(r.state, snap(), t, T + 3000 + i * 1000);
  assert.deepEqual(r.alerts, [], '정상 3주기 뒤 닫힘');
  r = assessProcesses(r.state, A, t, T + 9000);
  assert.equal(r.alerts[0].since, T + 9000, '닫힌 뒤 다시 열리면 새 사고');
});

test('결론 한 줄: 신호별로 숫자/기준으로 시작하고 세션 수와 프로세스 수를 나눠 적는다', () => {
  const t = DEFAULT_THRESHOLDS;
  const sessions = [
    {session: 'kadan-a', count: 200, rssMb: 9 * 1024, kinds: {python: 0, node: 34}, big: [{pid: 7, name: 'node', rssMb: 2150}]},
    {session: 'kadan-b', count: 60, rssMb: 4 * 1024, kinds: {python: 2, node: 3}, big: [{pid: 8, name: 'claude', rssMb: 400}]},
    {session: DIRECT_GROUP, count: 4, rssMb: 512, kinds: {python: 0, node: 0}, big: []},
  ];
  const base = {count: 264, rssMb: 13.5 * 1024, leak: 0, kinds: {python: 2, node: 37}, sessions, biggest: [{pid: 7, name: 'node', rssMb: 2150, session: 'kadan-a'}]};
  const total = alertHeadline(base, ['total', 'node'], t);
  assert.match(total, /^메모리 13\.5G \/ 기준 12G \(카단 세션 2개 · 그 아래 프로세스 264개\) · 가장 큰 세션 kadan-a 9\.0G · 함께 넘은 기준: node 프로세스 수 · 할 일: /);
  const proc = alertHeadline(base, ['process'], t, [{pid: 7, name: 'node', rssMb: 2150, session: 'kadan-a', minutes: 12}, {pid: 9, name: 'node', rssMb: 1100, session: 'kadan-b', minutes: 10}]);
  assert.match(proc, /^프로세스 node#7 2\.1G 외 1개 \/ 기준 1G \(12분째\) · 세션 kadan-a · 할 일: /);
  const count = alertHeadline(base, ['node'], t);
  assert.match(count, /^카단 세션 2개 · 그 아래 node 프로세스 37개 \/ 기준 30개 · 가장 많은 세션 kadan-a 34개 · 할 일: /);
  const detail = alertText(base, ['total', 'node']);
  assert.match(detail, /^메모리 13\.5G · 카단 세션 2개 · 그 아래 프로세스 264개 · 넘은 기준: 합계, node 프로세스 수 · 상위 세션 kadan-a 9\.0G\(프로세스 200개: node#7 2\.1G\)/);
  for (const line of [total, proc, count, detail]) {
    assert(!/tmux 프로세스/.test(line), line);
    assert(!line.includes('\n'), '한 줄');
  }
  for (const line of [total, proc, count]) assert.match(line, /kadan stop/, '할 일은 구체 행동');
});

test('경보에는 결론 한 줄(headline)과 세부(text)가 따로 있고, 큰 프로세스 결론에는 넘은 시간이 들어간다', () => {
  const proc = {pid: 9, name: 'node', rssMb: 1100, session: 'a'};
  const s = snap({biggest: [proc]});
  const r = assessProcesses(assessProcesses(null, s, DEFAULT_THRESHOLDS, 0).state, s, DEFAULT_THRESHOLDS, 12 * 60_000);
  assert.match(r.alerts[0].headline, /^프로세스 node#9 1\.1G \/ 기준 1G \(12분째\) · 세션 a · 할 일: /);
  assert.match(r.alerts[0].text, /상위 세션 a 1\.0G\(프로세스 10개: node#1 0\.1G\)/);
});

test('F4: since가 원장 줄에 적히고 복원되며, 같은 표본 재평가에도 같은 since·같은 알림 키 재료', async () => {
  const {recordAlert, seedAlertState} = await import('../src/watch-alert-body.mjs');
  const t = DEFAULT_THRESHOLDS, A = snap({rssMb: 13 * 1024});
  const first = assessProcesses(null, A, t, 123456).alerts[0];
  const lines = [];
  recordAlert(e => lines.push({t: '2026-10-31T00:00:00.000Z', ...e}), first, '@user', true);
  assert.equal(lines[0].since, 123456);
  const restored = seedAlertState(lines).active.find(a => a.id === 'process:memory');
  assert.equal(restored.since, 123456);
  const again = assessProcesses({processAlert: restored, normalCycles: 0}, A, t, 987654).alerts[0];
  assert.equal(again.since, 123456, '재시작 뒤 같은 표본 재평가에도 since 유지');
  // since 없는 옛 줄은 지금처럼 동작한다(복원 undefined, 재평가가 새 시각을 매김)
  const old = seedAlertState([{t: 'x', kind: 'alert', id: 'process:memory', alertKind: '프로세스', level: 'RED', signals: ['total'], text: 't'}])
    .active.find(a => a.id === 'process:memory');
  assert.equal('since' in old, false);
  assert.equal(assessProcesses({processAlert: old, normalCycles: 0}, A, t, 555).alerts[0].since, 555);
});

// ── 큰 프로세스 경보: 같은 PID가 오래 넘을 때만 ──
const MIN = 60_000;
const P = (pid, rssMb = 1500, ageSec) => ({pid, name: 'node', rssMb, ageSec, session: 'a'});
const withBig = (...procs) => snap({biggest: [...procs].sort((a, b) => b.rssMb - a.rssMb), bigAll: procs});
// 60초 간격 수집으로 표본 목록을 흘려 보낸다. 마지막 결과와 모든 경보를 돌려준다.
function run(samples, { state = null, start = 0, thresholds = DEFAULT_THRESHOLDS } = {}) {
  let r = {state, alerts: []};
  const all = [];
  samples.forEach((sample, i) => { r = assessProcesses(r.state, sample, thresholds, start + i * MIN); all.push(r.alerts); });
  return { ...r, all };
}

test('processSustainMin 시작값은 10분이고 잘못된 값은 시작값으로 돈다', () => {
  assert.equal(DEFAULT_THRESHOLDS.processSustainMin, 10);
  assert.equal(processThresholds({processWatch: {processSustainMin: 0}}).processSustainMin, 10);
  assert.equal(processThresholds({processWatch: {processSustainMin: 3}}).processSustainMin, 3);
});

test('(a) 짧게 사는 PID가 차례로 1G를 넘어도 어느 것도 10분이 안 되면 경보 0건', () => {
  const samples = [
    ...Array(6).fill(withBig(P(11))), ...Array(2).fill(withBig(P(12, 3000))), ...Array(4).fill(withBig(P(13, 2400))),
    snap(), snap(),
  ];
  const r = run(samples);
  assert.deepEqual(r.all.flat(), []);
});

test('(b) 같은 PID가 10분 넘게 1G 이상이면 RED 경보가 열려 있다(수정 전후 모두 통과)', () => {
  const r = run(Array(12).fill(withBig(P(21))));
  assert.equal(r.all[11].length, 1);
  assert.equal(r.all[11][0].level, 'RED');
  assert.deepEqual(r.all[11][0].signals, ['process']);
});

test('(b2) 큰 프로세스 경보는 10분이 되는 수집에서 열린다', () => {
  const r = run(Array(12).fill(withBig(P(21))));
  assert.deepEqual(r.all.slice(0, 10).map((a) => a.length), Array(10).fill(0), '0~9분');
  assert.equal(r.all[10].length, 1, '10분');
  assert.equal('pids' in r.all[10][0], false, '원장에 따로 적을 PID 목록은 없다');
  assert.equal(r.all[10][0].since, 10 * MIN);
});

test('(c) PID가 9분 넘다가 사라지고 새 PID가 나타나면 시계가 이어지지 않는다', () => {
  const r = run([...Array(10).fill(withBig(P(31))), ...Array(10).fill(withBig(P(32)))]);
  assert.deepEqual(r.all.flat(), [], '새 PID는 처음부터 다시 잰다(19분 지나도 9분)');
  // 같은 PID가 한 번 기준 아래로 내려갔다 다시 넘어도 처음부터 다시 잰다
  const dip = run([...Array(9).fill(withBig(P(33))), snap(), ...Array(9).fill(withBig(P(33)))]);
  assert.deepEqual(dip.all.flat(), []);
});

test('(d) 합계 12G 이상은 지속 시간 없이 바로 RED', () => {
  const r = run([snap({rssMb: 13 * 1024})]);
  assert.equal(r.all[0].length, 1);
  assert.equal(r.all[0][0].level, 'RED');
  assert.deepEqual(r.all[0][0].signals, ['total']);
});

test('(e) 1G 넘는 PID가 여럿이면 짧은 큰 것보다 오래 붙은 작은 것이 10분이 될 때 울린다', () => {
  const samples = Array.from({length: 12}, (_, i) => withBig(P(41, 1200), P(100 + i, 3000)));
  const r = run(samples);
  assert.deepEqual(r.all.slice(0, 10).flat(), []);
  assert.equal(r.all[10].length, 1, '매번 바뀌는 3G 쪽이 아니라 오래 붙은 1.2G 때문에 10분에 열린다');
});

test('수집 실패는 PID 시계를 지우지 않는다(9분 뒤 한 번 못 읽어도 다음 수집에서 10분)', () => {
  const r = run([...Array(10).fill(withBig(P(51))), {ok: false}, withBig(P(51))]);
  assert.equal(r.all[10].length, 0, '실패 주기에는 경보 없음');
  assert.equal(r.all[11].length, 1, '시계가 이어져 11분째 열림');
});

test('경보가 열린 뒤 PID가 사라지면 3주기 정상 뒤 닫히고, 문구 키(since)는 PID 목록으로 바뀌지 않는다', () => {
  const open = run(Array(12).fill(withBig(P(61))));
  const since = open.all[10][0].since;
  assert.equal(open.all[11][0].since, since);
  const swapped = run([withBig(P(61), P(62))], {state: open.state, start: 12 * MIN});
  assert.equal(swapped.all[0][0].since, since, '오래 붙은 PID가 하나 더 늘어도 같은 키');
  const closed = run([snap(), snap(), snap()], {state: open.state, start: 12 * MIN});
  assert.deepEqual(closed.all.map((a) => a.length), [1, 1, 0]);
});

// 재시작 복원: 첫 성공 수집에서만, 열린 경보에 process 신호가 있으면 프로세스 나이로 시계를 채운다.
const openAlert = (extra = {}) => ({id: 'process:memory', kind: '프로세스', level: 'RED', signals: ['process'], text: 'x', since: 5 * MIN, ...extra});
const restart = (alert) => ({processAlert: alert, normalCycles: 0}); // 재시작 직후: 표 없음

test('재시작: 지금도 큰 PID의 나이가 지속 시간 이상이면 채워서 해소·재경보 없이 이어진다', () => {
  const r = run(Array(5).fill(withBig(P(71, 1500, 13 * 60))), {state: restart(openAlert()), start: 20 * MIN});
  assert.equal(r.all.every((a) => a.length === 1 && a[0].since === 5 * MIN), true);
});

test('재시작: 어린 PID(3분)·나이를 못 읽은 PID는 채우지 않아 평소대로 3주기 뒤 닫힌다', () => {
  for (const age of [3 * 60, undefined]) {
    const r = run(Array(5).fill(withBig(P(72, 3000, age))), {state: restart(openAlert()), start: 20 * MIN});
    assert.deepEqual(r.all.map((a) => a.length), [1, 1, 0, 0, 0], String(age));
  }
});

test('재시작: 복원한 경보가 없거나 process 신호가 없으면 채우지 않는다', () => {
  const none = run([withBig(P(73, 1500, 3600))], {state: restart(null), start: 20 * MIN});
  assert.deepEqual(none.all.flat(), []);
  const total = run([withBig(P(73, 1500, 3600))], {state: restart(openAlert({signals: ['total']})), start: 20 * MIN});
  assert.equal(total.all[0].some((a) => a.signals.includes('process')), false);
});

test('재시작: 채우기는 한 번뿐이다(평소 순회에서는 나이로 시계를 당기지 않는다)', () => {
  const r = run([withBig(P(74, 1500, 60))], {state: null, start: 0});
  const next = run([withBig(P(75, 1500, 3600))], {state: r.state, start: MIN});
  assert.deepEqual(next.all.flat(), []);
});

test('재시작: 지속 시간 설정이 20분이면 나이 15분은 채우지 않고 25분은 채운다', () => {
  const t = {...DEFAULT_THRESHOLDS, processSustainMin: 20};
  const young = run([withBig(P(76, 1500, 15 * 60)), withBig(P(76, 1500, 15 * 60)), withBig(P(76, 1500, 15 * 60))], {state: restart(openAlert()), thresholds: t});
  assert.equal(young.all[2].length, 0, '3주기 정상 뒤 닫힘');
  const old = run([withBig(P(77, 1500, 25 * 60)), withBig(P(77, 1500, 25 * 60)), withBig(P(77, 1500, 25 * 60))], {state: restart(openAlert()), thresholds: t});
  assert.deepEqual(old.all.map((a) => a.length), [1, 1, 1]);
});

test('bigAll은 세션별 상위 3개·전체 상위 5개 자르기와 상관없이 기준 이상 PID를 모두 담는다', () => {
  const lines = ['  100     1   2048  05:00:00 tmux', '  200   100   4096  05:00:00 zsh'];
  for (let i = 0; i < 8; i++) lines.push(`  ${300 + i}   200 ${1100 * MB}  01:00 node`);
  lines.push(`  400   200 ${900 * MB}  01:00 node`);
  const r = collectProcesses(fakeSpawn({tmux: {status: 0, stdout: '100 s 200\n'}, ps: {status: 0, stdout: lines.join('\n')}}), {socket: 'k'});
  assert(r.biggest.length <= 5 && r.biggest.length < r.bigAll.length, '상위 N개만 남는 기존 목록');
  assert.equal(r.bigAll.length, 8);
  assert(r.bigAll.every((proc) => proc.rssMb >= 1024 && proc.ageSec === 60), 'ageSec(etime)를 함께 담는다');
});

// ── 개수 경보(python·node): 종류별로 10분 넘게 이어질 때만 ──
const withNodes = (node, python = 0) => snap({kinds: {python, node}});

test('개수 (1) node 40개를 5분 → 20개로 내려가면 0건', () => {
  const r = run([...Array(6).fill(withNodes(40)), withNodes(20), withNodes(20)]);
  assert.deepEqual(r.all.flat(), []);
  assert.deepEqual(r.state.countSince, {});
});

test('개수 (2) node 40개를 11분 유지하면 10분이 되는 수집에서 AMBER 1건(신호 node)', () => {
  const r = run(Array(12).fill(withNodes(40)));
  assert.deepEqual(r.all.slice(0, 10).flat(), []);
  assert.equal(r.all[10].length, 1);
  assert.equal(r.all[10][0].level, 'AMBER');
  assert.deepEqual(r.all[10][0].signals, ['node']);
});

test('개수 (3) 넘음 7분 → 한 번 내려감 → 다시 넘음 7분이면 시계가 초기화되어 0건', () => {
  const r = run([...Array(8).fill(withNodes(40)), withNodes(10), ...Array(8).fill(withNodes(40))]);
  assert.deepEqual(r.all.flat(), []);
});

test('개수 (4) 못 읽은 주기가 끼어도 시계가 유지된다', () => {
  const r = run([...Array(6).fill(withNodes(40)), {ok: false}, ...Array(5).fill(withNodes(40))]);
  assert.deepEqual(r.all.slice(0, 10).flat(), []);
  assert.deepEqual(r.all[10].map((a) => a.signals), [['node']], '처음 넘은 뒤 10분째 수집에서 열림');
});

test('개수 (5) 재시작: 열린 경보에 node 신호가 있고 countSince가 없으면 첫 수집에서 바로 유지', () => {
  const open = run([...Array(11).fill(withNodes(40))]).alerts[0];
  const restored = assessProcesses({processAlert: open, normalCycles: 0}, withNodes(40), DEFAULT_THRESHOLDS, 5 * MIN);
  assert.deepEqual(restored.alerts[0].signals, ['node']);
  assert.equal(restored.state.countSince.node, 5 * MIN - 10 * MIN);
  // 한 번 채운 뒤에도 같은 기준이면 닫혔다 열리는 깜빡임 없이 이어진다
  assert.equal(assessProcesses(restored.state, withNodes(40), DEFAULT_THRESHOLDS, 6 * MIN).alerts[0].since, restored.alerts[0].since);
});

test('개수 (5b) 재시작: 복원한 경보에 그 신호가 없으면 지금부터 잰다(python 신호만 복원했으면 node는 새로 잼)', () => {
  const total = assessProcesses(null, snap({rssMb: 13 * 1024}), DEFAULT_THRESHOLDS, 0).alerts[0];
  const r = assessProcesses({processAlert: total, normalCycles: 0}, withNodes(40), DEFAULT_THRESHOLDS, 100 * MIN);
  assert.equal(r.state.countSince.node, 100 * MIN);
  assert.equal(r.alerts[0] ? r.alerts[0].signals.includes('node') : false, false);
});

test('개수 (6) 합계 12G는 즉시, 개수 지속과 따로 돈다. 대시보드 경로(sustainedKinds 없음)는 순간값', () => {
  const r = run([snap({rssMb: 13 * 1024, kinds: {python: 0, node: 40}})]);
  assert.deepEqual(r.all[0][0].signals, ['total']);
  const instant = exceededSignals(withNodes(40, 31), DEFAULT_THRESHOLDS);
  assert.deepEqual(instant, ['python', 'node']);
  assert.deepEqual(exceededSignals(withNodes(40, 31), DEFAULT_THRESHOLDS, [], ['python']), ['python']);
});

test('개수 (7) 종류별로 따로 잰다: python이 먼저 넘고 node는 나중에 넘으면 node 시계는 따로 시작', () => {
  const r = run([...Array(6).fill(withNodes(0, 31)), ...Array(6).fill(withNodes(40, 31))]);
  assert.deepEqual(r.all[10].map((a) => a.signals), [['python']]);
  assert.deepEqual(r.all[11].map((a) => a.signals), [['python']], 'node는 6분째라 아직');
});

// 지속 조건(10분)은 새로 여는 데만 건다. 열린 경보의 신호는 지금 기준 이상이면 시계와 상관없이 유지한다.
const nodes = (n) => snap({kinds: {python: 0, node: n}});
const opened = (t) => {
  let r = assessProcesses(null, nodes(31), t, 0);
  r = assessProcesses(r.state, nodes(31), t, 10 * MIN);
  assert.deepEqual(r.alerts[0].signals, ['node']);
  return r;
};

test('열린 node 경보: 한 번 하락 뒤 다시 넘어도 닫히지 않고 since가 같다', () => {
  const t = DEFAULT_THRESHOLDS;
  let r = opened(t);
  const since = r.alerts[0].since;
  r = assessProcesses(r.state, nodes(29), t, 11 * MIN);
  assert.equal(r.alerts.length, 1, '하락 1회는 정상 1회째');
  for (const [minute, expectedNormal] of [[12, 0], [13, 0], [14, 0]]) {
    r = assessProcesses(r.state, nodes(31), t, minute * MIN);
    assert.equal(r.state.normalCycles, expectedNormal, '기준 이상 수집은 정상으로 세지 않는다');
    assert.deepEqual(r.alerts[0].signals, ['node']);
    assert.equal(r.alerts[0].since, since, 'since 불변');
  }
});

test('열린 node 경보: 3주기 연속 기준 미만이면 닫히고, 닫힌 뒤 다시 넘으면 10분 뒤에 열린다', () => {
  const t = DEFAULT_THRESHOLDS;
  let r = opened(t);
  for (const minute of [11, 12]) { r = assessProcesses(r.state, nodes(29), t, minute * MIN); assert.equal(r.alerts.length, 1); }
  r = assessProcesses(r.state, nodes(29), t, 13 * MIN);
  assert.equal(r.alerts.length, 0, '3번째 기준 미만에 닫힘');
  r = assessProcesses(r.state, nodes(31), t, 14 * MIN);
  assert.equal(r.alerts.length, 0, '닫힌 뒤 넘음은 새로 잰다');
  r = assessProcesses(r.state, nodes(31), t, 23 * MIN);
  assert.equal(r.alerts.length, 0, '9분');
  r = assessProcesses(r.state, nodes(31), t, 24 * MIN);
  assert.deepEqual(r.alerts[0]?.signals, ['node'], '10분');
});

test('경보가 없을 때 짧게 넘으면 0건(새로 여는 데는 지속 조건)', () => {
  const t = DEFAULT_THRESHOLDS;
  let r = assessProcesses(null, nodes(31), t, 0);
  r = assessProcesses(r.state, nodes(31), t, 5 * MIN);
  r = assessProcesses(r.state, nodes(29), t, 6 * MIN);
  r = assessProcesses(r.state, nodes(31), t, 12 * MIN);
  assert.deepEqual(r.alerts, []);
});

// ── 12-27 F03 ── Linux의 Node 24는 comm이 node가 아니라 MainThread(뒤 버전은 node-MainThread)로 나온다.
// 실행 파일은 늘 가짜로 준다(Linux CI에서 가짜 PID로 실제 /proc을 읽지 않게).
const threadPs = (names) => [`100 1 1000 05:00:00 /usr/bin/tmux`, `200 100 1000 05:00:00 bash`,
  ...names.map((name, i) => `${1000 + i} 200 1000 05:00:00 ${name}`)].join('\n');
const collectThreads = (names, options) => collectProcesses(
  fakeSpawn({tmux: {status: 0, stdout: '100 s 200\n'}, ps: {status: 0, stdout: threadPs(names)}}), {socket: 'k', ...options});
const linux = (exe) => ({platform: 'linux', readExe: typeof exe === 'function' ? exe : () => exe});

test('12-27 F03 Linux에서 MainThread로 나온 Node 프로세스를 node로 세고 개수 경보가 열린다', () => {
  for (const exe of ['/home/u/.nvm/versions/node/v24.1.0/bin/node', '/usr/bin/node (deleted)']) {
    const snapshot = collectThreads(['MainThread', 'node-MainThread', 'node', 'MainThread'], linux(exe));
    assert.equal(snapshot.kinds.node, 4, exe);
    assert.ok(snapshot.sessions[0].big.every(proc => ['node', 'bash'].includes(proc.name)), JSON.stringify(snapshot.sessions[0].big));
    const limits = {...DEFAULT_THRESHOLDS, node: 3};
    const first = assessProcesses(null, snapshot, limits, 0);
    const later = assessProcesses(first.state, snapshot, limits, limits.processSustainMin * 60_000);
    assert.deepEqual(later.alerts.map(a => a.signals), [['node']]);
    assert.match(later.alerts[0].headline, /그 아래 node 프로세스 4개 \/ 기준 3개/);
  }
});

// Debian·Ubuntu 패키지의 실행 파일 이름은 nodejs다(KDN-TODO-1062).
test('Linux에서 실행 파일 이름이 nodejs인 MainThread도 node로 센다(bun·deno는 아니다)', () => {
  for (const exe of ['/usr/bin/nodejs', '/usr/bin/nodejs (deleted)']) {
    const snapshot = collectThreads(['MainThread', 'node-MainThread'], linux(exe));
    assert.equal(snapshot.kinds.node, 2, exe);
    assert.deepEqual(snapshot.sessions[0].big.map(proc => proc.name).sort(), ['bash', 'node', 'node'], exe);
  }
  for (const exe of ['/usr/bin/bun', '/usr/bin/deno', '/usr/bin/nodejs18', '/usr/bin/nodejs-doc',
    '/usr/lib/nodejs/other']) {
    const {kinds} = collectThreads(['MainThread', 'node-MainThread'], linux(exe));
    assert.deepEqual([kinds.node, kinds['기타']], [0, 3], exe); // tmux 하나 + 두 행
  }
  const mac = collectThreads(['MainThread', 'node-MainThread'], {platform: 'darwin', readExe: () => '/usr/bin/nodejs'});
  assert.deepEqual([mac.kinds.node, mac.kinds['기타']], [0, 3]);
});

test('12-27 F03 node가 아닌 프로그램의 MainThread는 node로 세지 않는다', () => {
  for (const exe of ['/usr/bin/python3.14', '/opt/app/node/bin/other', '/opt/nodemon'])
    assert.equal(collectThreads(['MainThread', 'node-MainThread'], linux(exe)).kinds.node, 0, exe);
  // 실행 파일을 못 읽으면(끝난 프로세스·권한) 이름에 node가 적힌 것만 센다. 못 읽어도 수집은 실패하지 않는다.
  const unreadable = linux(() => { throw Object.assign(new Error('EACCES'), {code: 'EACCES'}); });
  const snapshot = collectThreads(['MainThread', 'node-MainThread'], unreadable);
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.kinds.node, 1);
  assert.deepEqual(snapshot.sessions[0].big.map(proc => proc.name).sort(), ['MainThread', 'bash', 'node']);
});

test('12-27 F03 실행 파일은 Linux의 MainThread 행에만 읽고, macOS에서는 읽지 않고 분류도 그대로다', () => {
  const read = [];
  const readExe = pid => { read.push(pid); return '/usr/bin/node'; };
  collectThreads(['node', 'MainThread', 'claude', 'node-MainThread'], {platform: 'linux', readExe});
  assert.deepEqual(read, [1001, 1003]);
  read.length = 0;
  const mac = collectThreads(['/opt/homebrew/bin/node', 'MainThread', 'node-MainThread'], {platform: 'darwin', readExe});
  assert.deepEqual([mac.kinds.node, mac.kinds['기타'], read], [1, 3, []]);
});

test('12-27 F03 실제 Linux에서 지금 이 node 프로세스가 node로 잡힌다', {skip: process.platform !== 'linux' && 'Linux 전용'}, () => {
  const panes = `${process.pid} s ${process.pid}\n`;
  const snapshot = collectProcesses((command, args, options) => (command === 'tmux'
    ? {status: 0, stdout: panes} : spawnSync(command, args, options)), {socket: 'k'});
  assert.equal(snapshot.ok, true, snapshot.reason);
  assert.ok(snapshot.kinds.node >= 1, JSON.stringify(snapshot.kinds));
  assert.ok(snapshot.sessions[0].big.some(proc => proc.pid === process.pid && proc.name === 'node'), JSON.stringify(snapshot.sessions));
});

// ── KDN-TODO-407 ── 서버 직속의 화면 기록 도우미(pipe-pane)만 '오래 남은 작은 프로세스' 수에서 뺀다.
// 모두 이틀 된 작은 프로세스다. pane은 200(세션 s) 하나다.
const oldRows = (...rows) => ['100 1 2048 2-00:00:00 /usr/bin/tmux', '200 100 2048 01:00 /bin/zsh',
  ...rows.map(([pid, ppid, name]) => pid + ' ' + ppid + ' 1024 2-00:00:00 ' + name)].join('\n');
const leakOf = (rows, panes = '100 s 200\n') => collectProcesses(
  fakeSpawn({tmux: {status: 0, stdout: panes}, ps: {status: 0, stdout: oldRows(...rows)}}), {socket: 'k'});
const SERVER_LEAK = 1; // tmux 서버 자신(이틀 된 2MB)은 전부터 세던 것이라 그대로다.

test('KDN-TODO-407: 서버 직속 기록 도우미(bash → gzip·split, 홀로 선 gzip·split)는 누수로 세지 않는다', () => {
  const helpers = [[300, 100, '/bin/bash'], [301, 300, 'gzip'], [302, 300, '/usr/bin/split'],
    [310, 100, '/bin/sh'], [311, 310, 'gzip'], [312, 310, 'split'], [320, 100, 'gzip'], [321, 100, 'split']];
  const result = leakOf(helpers);
  assert.equal(result.leak, SERVER_LEAK);
  assert.equal(result.sessions.find(s => s.session === DIRECT_GROUP).leak, SERVER_LEAK);
  // 누수 수만 바뀐다. 개수·메모리·종류는 도우미까지 센 그대로다.
  assert.equal(result.count, 2 + helpers.length);
  assert.equal(result.rssMb, 12); // 서버 직속 10MB(반올림) + 세션 s 2MB
  assert.deepEqual([result.kinds.bash, result.kinds.gzip, result.kinds.split], [1, 3, 3]);
});

test('KDN-TODO-407: 기록 도우미로 확인되지 않는 오래된 작은 프로세스는 지금처럼 누수로 센다', () => {
  const cases = {
    'pane 아래 bash·gzip·split': [[300, 200, 'bash'], [301, 300, 'gzip'], [302, 300, 'split']],
    '자식 없는 서버 직속 bash': [[300, 100, 'bash']],
    'node 자식을 둔 서버 직속 bash': [[300, 100, 'bash'], [301, 300, 'node']],
    'gzip 옆에 python도 있는 서버 직속 bash': [[300, 100, 'bash'], [301, 300, 'gzip'], [302, 300, 'python3']],
    '손자까지 있는 gzip': [[300, 100, 'bash'], [301, 300, 'gzip'], [302, 301, 'split']],
    '다른 서버 직속 프로세스 아래 gzip·split': [[300, 100, 'node'], [301, 300, 'gzip'], [302, 300, 'split']],
    '서버 직속 node·python·cat': [[300, 100, 'node'], [301, 100, 'python3'], [302, 100, 'cat']],
  };
  for (const [label, rows] of Object.entries(cases)) assert.equal(leakOf(rows).leak, SERVER_LEAK + rows.length, label);
});

test('KDN-TODO-407: pane 자신이 bash·gzip이면 서버 직속이어도 기록 도우미가 아니다', () => {
  const rows = [[300, 100, 'bash'], [301, 300, 'gzip'], [310, 100, 'gzip']];
  assert.equal(leakOf(rows, '100 s 200\n100 t 300\n100 u 310\n').leak, SERVER_LEAK + 3);
});

test('KDN-TODO-407: 셸의 자식이 pane으로 적힌 묶음은 기록 도우미로 확정하지 않고 모두 센다 (986dce8a-4)', () => {
  const rows = [[300, 100, 'bash'], [301, 300, 'gzip'], [302, 300, 'split']];
  assert.equal(leakOf(rows, '100 s 200\n100 g 301\n').leak, SERVER_LEAK + 3);
});

// ── KDN-TODO-415·410 ── 큰 프로세스는 PID와 시작 시각으로 구별한다.
const T1 = Date.UTC(2026, 11, 31, 1, 0, 0), T2 = T1 + 3_600_000;
const born = (pid, startedAt, rssMb = 1500) => ({...P(pid, rssMb), startedAt});
const big = (pid, startedAt) => withBig(born(pid, startedAt));

test('ps의 시작 시각(lstart)을 읽고, 시작 시각이 없는 옛 다섯 열도 그대로 읽는다', () => {
  const rows = parsePs([
    '  210   200 2048  01:00:00 Thu Dec 31 01:00:00 2026     /opt/nvm dir/bin/node',
    '  211   200 2048  01:00:00 Fri Jan  1 09:08:07 2027 claude',
    '  212   200 2048  01:00:00 /opt/nvm dir/bin/node',
    '  213   200 2048  01:00:00 Thu Dec 31 01:00:00 2026',
  ].join('\n'), {platform: 'darwin'});
  assert.deepEqual(rows.map(r => [r.pid, r.name, r.kind, r.startedAt]), [
    [210, 'node', 'node', T1], [211, 'claude', 'claude', Date.UTC(2027, 0, 1, 9, 8, 7)], [212, 'node', 'node', null],
  ], '이름이 빈 줄은 전처럼 버린다');
});

test('수집은 시작 시각을 영어·UTC로 요청하고 bigAll에 싣는다(명령줄은 요청하지 않는다)', () => {
  const calls = [];
  const ps = '  100 1 2048 05:00:00 Thu Dec 31 00:00:00 2026 tmux\n  300 100 ' + 1500 * MB + ' 05:00 Thu Dec 31 01:00:00 2026 node\n';
  const result = collectProcesses((command, args, options) => {
    if (command === 'ps') calls.push({args: args.join(' '), env: options.env});
    return fakeSpawn({tmux: {status: 0, stdout: '100 s 300\n'}, ps: {status: 0, stdout: ps}})(command, args);
  }, {socket: 'k'});
  assert.equal(calls.length, 1);
  assert.match(calls[0].args, /lstart=/);
  assert.doesNotMatch(calls[0].args, /args|command/);
  assert.deepEqual([calls[0].env.LC_ALL, calls[0].env.TZ, calls[0].env.PATH], ['C', 'UTC', process.env.PATH]);
  assert.deepEqual(result.bigAll.map(p => [p.pid, p.name, p.startedAt]), [[300, 'node', T1]]);
});

test('KDN-TODO-415: 지속 중인 프로세스가 한 주기만 내려갔다 돌아오면 경보가 닫히지 않고 since도 같다', () => {
  const open = run(Array(12).fill(big(81, T1)));
  const since = open.all[10][0].since;
  const r = run([snap(), ...Array(6).fill(big(81, T1))], {state: open.state, start: 12 * MIN});
  assert.deepEqual(r.all.map(a => a.length), Array(7).fill(1));
  assert.ok(r.all.every(a => a[0].since === since));
  assert.match(r.all[1][0].headline, /node#81 .*\(13분째\)/, '시계도 이어진다');
  // 한 번 내려감을 되풀이해도 이어진다(연속 두 번이 아니다).
  const again = run([snap(), big(81, T1), snap(), big(81, T1)], {state: r.state, start: 19 * MIN});
  assert.ok(again.all.every(a => a.length === 1 && a[0].since === since));
});

test('KDN-TODO-415: 두 주기 이어서 내려가면 시계를 버려 전처럼 3주기에 닫히고, 다시 넘으면 10분을 새로 잰다', () => {
  const open = run(Array(12).fill(big(82, T1)));
  const down = run([snap(), snap()], {state: open.state, start: 12 * MIN});
  assert.deepEqual(down.all.map(a => a.length), [1, 1]);
  assert.deepEqual(down.state.bigSince, {}, '끝난 PID가 쌓이지 않는다');
  const back = run(Array(12).fill(big(82, T1)), {state: down.state, start: 14 * MIN});
  assert.deepEqual(back.all.map(a => a.length), [...Array(10).fill(0), 1, 1], '첫 복귀 주기가 3번째 정상이라 닫히고 10분 뒤 새로 열린다');
  assert.equal(back.all[10][0].since, 24 * MIN);
  assert.deepEqual(run([snap(), snap(), snap()], {state: open.state, start: 12 * MIN}).all.map(a => a.length), [1, 1, 0]);
});

test('KDN-TODO-415: 새로 여는 10분은 전처럼 이어져야 한다 — 열리기 전 하락은 한 번이라도 처음부터 잰다', () => {
  const r = run([...Array(10).fill(big(83, T1)), snap(), ...Array(12).fill(big(83, T1))]);
  assert.deepEqual(r.all.slice(0, 21).flat(), []);
  assert.equal(r.all[21].length, 1, '복귀(11분) 뒤 10분');
});

test('KDN-TODO-410: 같은 PID라도 시작 시각이 다르면 다른 프로세스라 지속을 새로 잰다', () => {
  const fresh = run([...Array(9).fill(big(84, T1)), ...Array(12).fill(big(84, T2))]);
  assert.deepEqual(fresh.all.slice(0, 19).flat(), [], '앞 프로세스의 9분을 물려받지 않는다');
  assert.equal(fresh.all[19].length, 1, '새 프로세스도 10분이면 울린다');
  // 열린 뒤 바뀌어도, 한 주기 하락 사이에 바뀌어도 유지로 보지 않는다.
  const open = run(Array(12).fill(big(84, T1)));
  for (const plan of [Array(3).fill(big(84, T2)), [snap(), big(84, T2), big(84, T2)]]) {
    assert.deepEqual(run(plan, {state: open.state, start: 12 * MIN}).all.map(a => a.length), [1, 1, 0]);
  }
  // Linux의 ps는 같은 프로세스의 시작 시각을 1초 다르게 낼 때가 있다.
  const jitter = run(Array.from({length: 12}, (_, i) => big(85, T1 + (i % 2) * 1000)));
  assert.equal(jitter.all[10].length, 1);
});

test('KDN-TODO-415: 하락 뒤 수집이 오래 끊기면 유지하지 않는다(10분 상한), 짧은 실패는 이어진다', () => {
  const open = run(Array(12).fill(big(86, T1)));
  const step = (state, sample, minute) => assessProcesses(state, sample, DEFAULT_THRESHOLDS, minute * MIN);
  const after = minute => {
    let r = step(open.state, snap(), 12);
    r = step(r.state, {ok: false}, 13);
    return step(r.state, big(86, T1), minute);
  };
  assert.equal(after(21).state.bigSince[86].since, 0, '마지막으로 넘은 11분에서 10분까지');
  assert.equal(after(22).state.bigSince[86].since, 22 * MIN, '10분을 넘으면 처음부터');
});

test('KDN-TODO-415: 10분을 못 채운 시계는 수집이 10분 넘게 끊기면 버린다 — 실패한 시간은 지속이 아니다 (986dce8a-2)', () => {
  const failed = n => Array(n).fill({ok: false});
  const r = run([big(91, T1), ...failed(11), ...Array(11).fill(big(91, T1))]);
  assert.deepEqual(r.all.slice(0, 22).flat(), [], '표본 두 개로 12분째 경보를 내지 않는다');
  assert.equal(r.all[22].length, 1, '돌아온 12분부터 10분을 새로 잰다');
  assert.equal(r.all[22][0].since, 22 * MIN);
  const edge = run([big(91, T1), ...failed(9), big(91, T1)]);
  assert.equal(edge.all[10].length, 1, '10분까지의 공백은 전처럼 이어진다');
});

test('KDN-TODO-415: 이미 열린 경보는 수집이 오래 끊겨도 같은 프로세스가 계속 크면 닫혔다 다시 울리지 않는다 (986dce8a-2)', () => {
  const open = run(Array(12).fill(big(92, T1)));
  const since = open.all[11][0].since;
  const r = run([...Array(12).fill({ok: false}), ...Array(14).fill(big(92, T1))], {state: open.state, start: 12 * MIN});
  assert.ok(r.all.every(a => a.length === 1 && a[0].since === since));
  // 그 사이 다른 프로세스로 바뀌었으면 이어 주지 않는다.
  const other = run([...Array(12).fill({ok: false}), ...Array(3).fill(big(92, T2))],
    {state: open.state, start: 12 * MIN});
  assert.deepEqual(other.all.slice(12).map(a => a.length), [1, 1, 0]);
});

test('KDN-TODO-410: 시작 시각을 못 읽으면 지금처럼 PID로만 이어지고 한 번 내려가면 처음부터 잰다', () => {
  const open = run(Array(12).fill(withBig(P(87))));
  assert.equal(open.all[10].length, 1);
  const dip = run([snap(), ...Array(3).fill(withBig(P(87)))], {state: open.state, start: 12 * MIN});
  assert.deepEqual(dip.all.map(a => a.length), [1, 1, 0, 0]);
  // 중간 한 주기만 못 읽어도 같은 PID가 계속 넘고 있으면 이어지고, 알던 시작 시각은 남는다.
  const gap = run([...Array(5).fill(big(88, T1)), withBig(P(88)), ...Array(5).fill(big(88, T1))]);
  assert.equal(gap.all[10].length, 1);
  const swapped = run([...Array(5).fill(big(89, T1)), withBig(P(89)), ...Array(5).fill(big(89, T2))]);
  assert.deepEqual(swapped.all.flat(), []);
});

test('합계 12G는 하락 유지와 상관없이 즉시 RED이고, 유지 중에도 합계가 넘으면 바로 신호가 된다', () => {
  assert.deepEqual(run([snap({rssMb: 12 * 1024})]).all[0].map(a => [a.level, a.signals]), [['RED', ['total']]]);
  const open = run(Array(12).fill(big(90, T1)));
  const r = run([snap({rssMb: 12 * 1024})], {state: open.state, start: 12 * MIN});
  assert.deepEqual(r.all[0].map(a => [a.level, a.signals]), [['RED', ['total']]]);
});

// ── KDN-TODO-575 ── 동기 수집도 비동기 수집(collectProcessesAsync)과 같이 운영 바닥 보호를 거친다.
// 실제 spawnSync를 쓰되 PATH에는 부른 것만 적는 가짜 tmux·ps뿐이라, 보호가 없어도 운영 tmux에 닿지 않는다.
function withFakeBin(scripts, body) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-575-')), log = path.join(bin, 'calls.log');
  for (const name of ['tmux', 'ps']) {
    const answer = scripts[name]?.(bin) ?? 'exit 1';
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho ${name} >> '${log}'\n${answer}\n`, {mode: 0o755});
  }
  const keys = ['KADAN_HOME', 'KADAN_SOCKET', 'KADAN_LITE_SOCKET', 'PATH'];
  const saved = keys.map(key => [key, process.env[key]]);
  try {
    process.env.PATH = bin;
    process.env.KADAN_HOME = path.join(bin, 'home');
    body({bin, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '')});
  } finally {
    for (const [key, value] of saved) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
}

test('KDN-TODO-575: 격리 홈에서 소켓이 기본값이면 동기 수집도 tmux를 부르기 전에 거절한다', () => {
  withFakeBin({}, ({calls}) => {
    process.env.KADAN_SOCKET = 'kadan-575-none';
    assert.equal(collectProcesses(spawnSync, {socket: 'kadan-575-none'}).ok, false, '격리 소켓이면 전처럼 읽어 본다');
    assert.equal(calls(), 'tmux\n');
    delete process.env.KADAN_SOCKET; delete process.env.KADAN_LITE_SOCKET;
    assert.throws(() => collectProcesses(spawnSync, {socket: 'kadan'}), {code: 'KADAN_LIVE_FLOOR_DENIED'});
    assert.equal(calls(), 'tmux\n', '거절한 수집은 명령을 부르지 않는다');
  });
});

test('KDN-TODO-575: 바닥 보호는 환경값이 아니라 실제로 부를 소켓으로 판정한다 (16c55f78-2)', () => {
  withFakeBin({}, ({calls}) => {
    process.env.KADAN_SOCKET = 'kadan-575-none';
    assert.throws(() => collectProcesses(spawnSync, {socket: 'kadan'}), {code: 'KADAN_LIVE_FLOOR_DENIED'});
    assert.equal(calls(), '', '환경이 격리여도 운영 소켓은 부르지 않는다');
  });
  withFakeBin({}, ({calls}) => {
    delete process.env.KADAN_SOCKET; delete process.env.KADAN_LITE_SOCKET;
    assert.equal(collectProcesses(spawnSync, {socket: 'kadan-575-arg'}).ok, false);
    assert.equal(calls(), 'tmux\n', '환경이 비어도 격리 소켓이면 읽어 본다');
  });
});

test('ps 출력이 1 MiB를 넘어도(프로세스 약 1만 개) 동기 수집이 읽는다 (16c55f78-1)', () => {
  const row = pid => `${pid} 100 1024 01:00 Thu Dec 31 01:00:00 2026 /usr/local/${'x'.repeat(60)}/node`;
  const rows = ['100 1 2048 01:00 Thu Dec 31 01:00:00 2026 tmux',
    ...Array.from({length: 12_000}, (_, i) => row(1000 + i))];
  const text = rows.join('\n');
  assert.ok(text.length > 1 << 20);
  withFakeBin({tmux: () => "echo '100 s 1000'", ps: bin => `/bin/cat '${bin}/ps.txt'`}, ({bin}) => {
    fs.writeFileSync(path.join(bin, 'ps.txt'), text);
    process.env.KADAN_SOCKET = 'kadan-575-none';
    const result = collectProcesses(spawnSync, {socket: 'kadan-575-none'});
    assert.deepEqual([result.ok, result.count], [true, rows.length]);
  });
});
