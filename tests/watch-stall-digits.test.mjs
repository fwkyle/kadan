import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {assessRoles, screenDisconnects} from '../src/watch.mjs';
import {anyStopWordInBottom} from '../src/watch-stop-phrases.mjs';
import {changeDigest, shortDigest} from '../src/watch-roles.mjs';
import {terminal429} from '../src/watch-rate-limit.mjs';
import {findDoneMarkers} from '../src/done-marker.mjs';

// 2026-10-17 codex 0.163 429 방치 사고의 실제 화면(감독 사본 내용). 글자는 그대로 둔다.
const screenAt = clock => [
  '  <!-- /kadan:receiver-instructions -->',
  '',
  '',
  `• Reconnecting... 1/5 (${clock} • esc to interrupt)`,
  '  └ Exceeded retry limit, last status: 429 Too Many Requests',
  '  └ Tip: Use /skills to list available skills or ask Codex to use one.',
  '',
  '',
  '› Ask Codex to do anything',
  '',
  '  GPT-6.1-Sol high · ~/Dev/kadan · main · Context 0% used · weekly 97% left',
  '  ? for shortcuts                                                       ⚠ 2 warnings · f2 to view',
].join('\n');

// 오류 낱말이 없는 장면: 한도 줄과 Reconnecting 줄 모두 일반 진행 문구로 바꾼다(Reconnecting은 이제 그 자체로 끊김 경보다).
const quiet = screen => screen.replace('Exceeded retry limit, last status: 429 Too Many Requests', 'Working on it').replace('Reconnecting...', 'Thinking...');
const observe = (screen, over = {}) => new Map([['kadan-worker', {
  role: 'worker', alive: true, pid: 1, expectedPid: 1, screen, digest: changeDigest(screen), ...over,
}]]);
const run = (screens, stallN = 3) => {
  let states = new Map();
  const alerts = [];
  for (const screen of screens) {
    const result = assessRoles(states, observe(screen), 60_000, 60_000, stallN);
    states = result.states;
    alerts.push(result.alerts);
  }
  return {states, alerts};
};

test('(a) 시계만 다른 장면은 같은 지문이고 평소 정체 횟수에서 정체가 난다', () => {
  const clocks = ['14h 03m 22s', '14h 04m 30s', '14h 05m 40s', '14h 06m 50s'];
  assert.equal(changeDigest(screenAt(clocks[0])), changeDigest(screenAt(clocks[1])));
  assert.notEqual(shortDigest(screenAt(clocks[0])), shortDigest(screenAt(clocks[1])));
  const {alerts} = run(clocks.map(screenAt));
  assert.equal(alerts.at(-1).some(a => a.id === 'stall:kadan-worker' || a.kind === '정체'), false,
    '한도 경보가 먼저 나므로 정체는 끊김이 없는 화면에서만 본다');
  assert.equal(run(clocks.map(c => quiet(screenAt(c)))).alerts.at(-1).some(a => a.id === 'stall:kadan-worker'), true);
});

test('(b) 같은 장면에서 한도 끊김 경보가 난다', () => {
  const {alerts} = run([
    quiet(screenAt('1h 00m 00s')),
    screenAt('1h 01m 00s'),
  ]);
  const limit = alerts.at(-1).find(a => a.kind === '한도');
  assert.ok(limit, '한도 경보가 있어야 한다');
  assert.match(limit.line, /429 Too Many Requests/);
});

test('(c) 실제 글이 바뀐 장면은 계속 진행으로 센다', () => {
  const a = quiet(screenAt('14h 03m 22s'));
  const b = a.replace('<!-- /kadan:receiver-instructions -->', 'new output line');
  assert.notEqual(changeDigest(a), changeDigest(b));
  const {states} = run([a, a.replace('14h 03m', '14h 04m'), b, b.replace('14h 03m', '14h 05m')]);
  assert.equal(states.get('kadan-worker').stallCount, 1, '새 글 뒤 횟수가 다시 센다');
});

test('(d) terminal429는 재시도 중 표시가 섞인 이번 장면에서 null이다', () => {
  // 실행기가 아직 차례 중일 수 있어 붙여 넣은 재개 글이 큐에 쌓인다. 경보만 내고 자동 재개는 넓히지 않는다.
  assert.equal(terminal429(screenAt('14h 04m 30s'), 0), null);
});

test('(e) DONE 마커는 숫자만 다른 줄에서도 원래 화면으로 찾는다', () => {
  const screen = 'KADAN:DONE exec-0123abcd-0000-0000-0000-000000000001 ok';
  assert.equal(findDoneMarkers(screen).length, 1);
  assert.equal(changeDigest(screen), changeDigest(screen.replace('0123', '9999')));
  assert.equal(findDoneMarkers(screen.replace('0123', '9999')).length, 1);
});

test('(f) Reconnecting 줄이 있는 14시간 화면은 정체 20분을 기다리지 않고 첫 주기에 끊김 경보가 난다', () => {
  const only = clock => screenAt(clock).replace('  └ Exceeded retry limit, last status: 429 Too Many Requests\n', '');
  const {alerts, states} = run(['14h 03m 22s', '14h 04m 30s', '14h 05m 40s'].map(only));
  assert.equal(alerts[0].some(a => a.kind === '끊김'), true, '처음 본 주기에도 경보');
  const ids = new Set(alerts.flat().filter(a => a.kind === '끊김').map(a => a.id));
  assert.equal(ids.size, 1, '시계만 바뀌어도 같은 경보 하나');
  assert.equal(states.get('kadan-worker').stallCount, 0);
});

// KDN-TODO-486: 시간 상한이 적힌 도구 줄(`Running… (… · timeout T)`)이 보이는 동안의 정체. 도구 줄은 실측 화면이다.
const TOOL = JSON.parse(fs.readFileSync(new URL('./fixtures/waiting-cap-screens.json', import.meta.url), 'utf8')).claudeLimiterWait;
// 화면들을 1분 간격으로 넣고 정체가 난 순회(분)를 돌려준다. over(분): 그 순회의 관찰값을 바꾼다.
const stallsAt = (screenOf, until, {over = () => ({}), elapsed = () => 60_000} = {}) => {
  let states = new Map();
  const at = [];
  for (let minute = 0; minute < until; minute++) {
    const result = assessRoles(states, observe(screenOf(minute), over(minute)), elapsed(minute), 60_000, 5);
    states = result.states;
    if (result.alerts.some(a => a.kind === '정체')) at.push(minute);
  }
  return at;
};

test('486: 스피너 시계가 멈춰도 적힌 상한 + 1분까지는 정체가 아니고, 지나면 바로 정체다', () => {
  assert.equal(stallsAt(() => TOOL, 30)[0], 11);
  assert.equal(stallsAt(() => TOOL.replace('timeout 10m', 'timeout 4m'), 30)[0], 5);
  assert.equal(stallsAt(() => TOOL.replace('timeout 10m', 'timeout 5h'), 90)[0], 61, '상한은 최대 60분만 믿는다');
});

test('486: 도구 시간은 처음 본 때부터 센다(시계가 돌거나 글이 새로 나온 시간 포함). 도구 줄이 사라지면 다시 센다', () => {
  const clock = minute => TOOL.replace('31m 36s', `${31 + Math.min(minute, 8)}m 36s`);
  assert.equal(stallsAt(clock, 30)[0], 13, '8분에 시계가 멈추고 정체 5회를 채운 때');
  const output = minute => minute < 8 ? TOOL : TOOL.replace('Bash(cd <REPO>;', 'Bash(cd <OTHER>;');
  assert.equal(stallsAt(output, 30)[0], 13, '8분에 글이 바뀌고 정체 5회를 채운 때(상한 11분은 이미 지남)');
  const again = minute => minute === 8 ? TOOL.replace(/^.*⎿.*Running….*$/mu, '  ⎿  끝남') : TOOL;
  assert.equal(stallsAt(again, 40)[0], 20);
});

test('486: 같은 상한의 도구라도 PID가 바뀐 뒤에는 0부터 다시 센다(같은 PID에서 글만 바뀌면 이어 센다)', () => {
  const output = minute => minute < 8 ? TOOL : TOOL.replace('Bash(cd <REPO>;', 'Bash(cd <OTHER>;');
  const restarted = minute => (minute < 8 ? {} : {pid: 5, expectedPid: 5});
  assert.deepEqual([stallsAt(output, 40)[0], stallsAt(output, 40, {over: restarted})[0]], [13, 19]);
});

test('486: 시간 상한이 없거나 못 읽는 도구 줄, 인용한 도구 줄은 지금처럼 5회에 정체다', () => {
  assert.equal(stallsAt(() => TOOL.replace(' · timeout 10m', ''), 12)[0], 5);
  assert.equal(stallsAt(() => TOOL.replace('timeout 10m', 'timeout soon'), 12)[0], 5);
  const quoted = TOOL.replace(/^.*⎿.*Running…/mu, line => `    ${line}`);
  assert.notEqual(quoted, TOOL);
  assert.equal(stallsAt(() => quoted, 12)[0], 5);
});

test('486: 오류·끊김 화면은 도구 시간으로 가리지 않는다', () => {
  const broken = TOOL.replace('     (ctrl+b ctrl+b (twice) to run in background)', '  ⎿  API Error: Connection error.');
  assert.equal(run([broken]).alerts[0].some(a => a.kind !== '정체'), screenDisconnects(broken).size > 0);
  // 오류 낱말이 화면 아래쪽에 있지만 현재 오류로는 읽히지 않는 화면: 억제하지 않는다.
  const footer = TOOL.replace('~/Dev/PROJ[BRANCH]', '~/Dev/PROJ[BRANCH] · stream disconnected');
  assert.ok(anyStopWordInBottom(footer) && screenDisconnects(footer).size === 0);
  assert.equal(stallsAt(() => footer, 12)[0], 5);
});

test('486: 화면을 한 번 못 읽어도 도구 시간 셈은 이어진다', () => {
  const blind = minute => (minute === 3 ? {screen: null, digest: null, screenError: '읽기 실패'} : {});
  assert.equal(stallsAt(() => TOOL, 30, {over: blind})[0], 11);
});

test('486: 화면이 그대로인 시간(감독의 놀고 있음·시작 보고가 쓰는 unchangedMs)은 바꾸지 않는다', () => {
  let states = new Map();
  for (let minute = 0; minute < 9; minute++) ({states} = assessRoles(states, observe(TOOL), 60_000, 60_000, 5));
  assert.equal(states.get('kadan-worker').unchangedMs, 8 * 60_000);
});
