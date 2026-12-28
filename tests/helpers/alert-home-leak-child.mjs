// 자식 프로세스 전용: 운영과 같은 환경(시험 표시 없음·KADAN_HOME 없음)에서 감시 알림을 내고, 어느 홈에 적혔는지 부모가 본다.
// 사용: node alert-home-leak-child.mjs <알림이 가야 할 홈>. HOME은 반드시 가짜여야 한다(기본 홈 = <가짜 HOME>/.kadan).
import os from 'node:os';

// 진짜 사용자 폴더면 고치기 전 코드가 운영 우편함에 실제로 쓴다. 어떤 모듈도 부르기 전에 멈춘다.
if (os.homedir() === os.userInfo().homedir) { console.error('가짜 HOME이 필요하다'); process.exit(99); }
if (process.env.KADAN_HOME || process.env.KADAN_TEST_RUN || process.env.NODE_TEST_CONTEXT) {
  console.error('이 자식은 KADAN_HOME·시험 표시 없이 띄워야 한다'); process.exit(98);
}
const home = process.argv[2];
const {runWatch} = await import('../../src/watch-runner.mjs');
const {createWatchSenders, sendWatchMessage} = await import('../../src/commands/watch.mjs');
const {createMachineMemoryWatch} = await import('../../src/watch-machine-memory.mjs');
const {reviveOps} = await import('../../src/commands/quickstart.mjs');

const t = '2026-10-31T00:00:00.000Z';
const parents = new Map([['qa-worker', 'qa-lead'], ['qa-lead', 'qa-top'], ['qa-top', '@user']]);
const starts = [...parents.keys()].map((role, i) => ({kind: 'start', role, session: `kadan-${role}`, panePid: i + 1, t}));
// 합계 13G는 RED, 개수만 넘으면 AMBER, 둘 다 아니면 정상. 순서: 새 글 → 글 고치기 → 해결.
const RED = {nodeMb: 13 * 1024, nodes: 1}, BOTH = {nodeMb: 13 * 1024, nodes: 31}, OK = {nodeMb: 100, nodes: 1};
const samples = [RED, BOTH, BOTH, BOTH, BOTH, OK, OK, OK];
const psFor = ({nodeMb, nodes}) => ['  100     1   2048  05:00:00 /usr/bin/tmux', '  200   100   4096  05:00:00 /bin/zsh',
  ...Array.from({length: nodes}, (_, i) => `  ${300 + i}   200 ${i === 0 ? nodeMb * 1024 : 1024} 01:00 /usr/bin/node`)].join('\n');

let cycle = 0;
const controller = new AbortController();
await runWatch({
  home, signal: controller.signal, intervalMs: 1000, stallN: 2, parents, routes: new Map([['qa', 'qa-lead']]),
  superRole: 'qa-top', userNotify: true, processEveryMs: 0,
  floor: {name: 'fake', alive: () => true, read: () => '정상 작업',
    list: () => starts.map(s => ({session: s.session, pid: s.panePid}))},
  readEntries: () => starts, readCards: () => [], record: () => {}, print: () => {}, sendAlert: () => {},
  now: () => Date.parse(t) + cycle * 1000 + (cycle >= 3 ? 10 * 60_000 : 0),
  spawn: command => {
    if (command === 'tmux') return {status: 0, stdout: '100 s 200\n'};
    if (command === 'ps') return {status: 0, stdout: psFor(samples[cycle])};
    return {status: 0, stdout: ''};
  },
  sleep: async () => { if (++cycle === samples.length) { cycle--; controller.abort(); } },
});

// 두 번째 순회: 세션 둘이 두 번째 주기에 사라진다. qa-worker의 죽음은 감독에게 가고 사용자에게는 겹알림이,
// 맡은 감독이 없는 solo-worker의 죽음은 사용자에게 바로 가고 비서 사본 1통이 남는다.
let turn = 0;
const dying = new Set(['qa-worker', 'solo-worker']);
const roles = [...starts, {kind: 'start', role: 'solo-worker', session: 'kadan-solo-worker', panePid: 9, t}];
const second = new AbortController();
await runWatch({
  home, signal: second.signal, intervalMs: 1000, stallN: 100, routes: {qa: 'qa-lead'}, superRole: '@user', userNotify: true,
  floor: {name: 'fake', alive: () => true, read: () => 'healthy',
    list: () => roles.filter(s => !dying.has(s.role) || turn < 1).map(s => ({session: s.session, pid: s.panePid}))},
  // readCards를 주지 않으면 발령과 상관없이 시작 기록이 있는 역할을 모두 본다.
  readEntries: () => roles, record: () => {}, print: () => {}, sendAlert: () => {},
  now: () => Date.parse(t) + turn * 1000, spawn: () => ({status: 0, stdout: ''}),
  sleep: async () => { if (++turn === 3) second.abort(); },
});

sendWatchMessage('@user', '[감시AI] 직접 전송', {home});
createWatchSenders(() => starts, {home, selectedFloor: {name: 'fake'}}).sendAlert('@user', '[감시AI] 묶음 전송');
createMachineMemoryWatch({home, spawn: () => ({status: 0, stdout: ''}),
  read: () => ({segmentPct: 96, pagePct: 50, pressure: 4, swapUsedMb: 1024})}).tick({now: 1, record: () => {}});
reviveOps(home).notify('되살리기 알림', {ring: true, key: 'revive-capped:qa'});
