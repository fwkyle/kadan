import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import {setImmediate} from 'node:timers/promises';
import {runWatch} from '../src/watch-runner.mjs';
import {hasBackgroundMarker} from '../src/watch-status-line.mjs';

// 백그라운드 셸 표시가 있는 빈 입력창을 감시 주기로 본다. 가짜 시계·가짜 화면, 역할 이름은 운영 이름이 아닌 가짜다.
// 화면 문구는 감시AI 관찰 자료의 실제 화면 아래쪽에서 본문을 지운 것이다.
const WORKER = 'g-worker', BOSS = 'g-boss', TOP = 'g-top', ROLES = [TOP, BOSS, WORKER];
const parents = new Map([[WORKER, BOSS], [BOSS, TOP], [TOP, '@user']]);
const BAR = '───────────────────────────────────────────────';
const claudeBox = shells => [BAR, '❯ ', BAR, '  ~/work[main]', '  model | effort:medium | ctx:19%', `  ⏵⏵ bypass permissions on${shells ? ` · ${shells} shells` : ''}`];
export const claudeBackground = ['⏺ 전체 시험을 백그라운드로 돌렸다.', '', '✻ Churned for 6m 29s · done 10:59 AM · 2 shells still running', '', ...claudeBox(2)].join('\n');
export const claudeIdle = ['⏺ 전체 시험을 백그라운드로 돌렸다.', '', '✻ Churned for 6m 29s', '', ...claudeBox(0)].join('\n');
export const codexBackground = ['─ Worked for 17m 42s ─────────────────', '', '  2 background terminals running · /ps to view · /stop to close', '', '',
  '› Ask Codex to do anything', '', '  model medium · ~/work · main · Context 63% used'].join('\n');
export const codexWaiting = ['• Waiting for background terminal (5m 12s • esc to interrupt) · 1 background terminal running · /ps to view · /stop to close', '', '',
  '› Ask Codex to do anything', '', '  model medium · ~/work · main · Context 63% used'].join('\n');

// screen(분): 작업자 화면. live(분): 작업자 세션이 살아 있는가. 받은 알림을 [분, 받는 역할, 종류]로 돌려준다.
// ai: 가짜 감시 AI를 주면 감시 AI를 켠 상태로 돈다. bossIdle: 감독들도 빈 입력창에서 쉰다(기본은 일하는 중).
// ledger: 앞 실행이 돌려준 원장을 주고 from을 올리면 감시기 재시작이다. hold(분): 그 주기에 작업자 창의 알림이 밀리는 중인가(복사 모드 등).
async function watch({from = 0, until, screen, live = () => true, ai = null, bossIdle = false, ledger = null, hold = null}) {
  const epoch = Date.parse('2026-09-09T00:00:00Z'), t = new Date(epoch).toISOString(), controller = new AbortController();
  const entries = ledger ?? [...ROLES.map((role, i) => ({kind: 'start', role, session: `kadan-${role}`, panePid: i + 1, t})),
    {kind: 'send', role: WORKER, session: `kadan-${WORKER}`, taskId: 'a', executionKey: 'r/a', by: BOSS, t}];
  const cards = [{id: 'a', key: 'r/a', role: WORKER, board: 'g', status: 'assigned', workType: 'execution', activity: 'running', activityRole: WORKER, activityAt: t}];
  const messages = [];
  let minute = from;
  const load = os.loadavg; os.loadavg = () => [0, 0, 0];
  try {
    await runWatch({
      signal: controller.signal, intervalMs: 60_000, stallN: 5, stallAfterMs: 300_000, parents, routes: new Map(), superRole: TOP,
      now: () => epoch + minute * 60_000, ...(ai ? {judgeCmd: 'fake', ai} : {}),
      ...(hold ? {holdTracker: {beginCycle() {}, endCycle() {}, alerts: () => [], isHeld: role => role === WORKER && hold(minute)}} : {}),
      floor: {list: () => ROLES.map((role, i) => ({session: `kadan-${role}`, pid: i + 1})).filter(item => item.session !== `kadan-${WORKER}` || live(minute)),
        // 감독들은 일하는 중(시계가 움직임)이라 감독 쪽 경보는 나지 않는다.
        read: session => session === `kadan-${WORKER}` ? screen(minute)
          : bossIdle ? claudeBox(0).join('\n') : `✻ Working… (${minute}m 0s · esc to interrupt)\n\n${claudeBox(0).join('\n')}`},
      readEntries: () => entries, readCards: () => cards, readWorks: () => [],
      record: entry => entries.push({...entry, t: new Date(epoch + minute * 60_000).toISOString()}),
      sendAlert: (role, message) => messages.push({role, message, minute}), sendNudge: (role, message) => messages.push({role, message, minute}),
      print: () => {}, spawn: () => ({status: 0, stdout: ''}),
      sleep: async () => { await setImmediate(); minute += 1; if (minute >= until) controller.abort(); },
    });
  } finally { os.loadavg = load; }
  const kindOf = m => m.message.includes('일하는 표시 없이 멈춤') ? '멈춤' : m.message.includes('화면이 멈춤') ? '정체' : m.message.includes('세션 종료 의심') ? '죽음'
    : m.message.includes('놀고 있음') ? '놀고 있음' : m.message.includes('해소됨') ? '해소' : '기타';
  return {messages, ledger: entries, sent: messages.map(m => [m.minute, m.role, kindOf(m)]).filter(m => m[2] !== '해소')};
}

for (const [name, screen] of [['claude 끝난 턴 요약 줄의 shells still running', claudeBackground], ['codex 단독 줄의 background terminals running', codexBackground],
  ['codex Waiting for background terminal 줄', codexWaiting]]) {
  test(`백그라운드 표시(${name}): 29분까지 경보 0건, 30분에 멈춤 1건과 본문의 표시 시간`, async () => {
    const before = await watch({until: 30, screen: () => screen});
    assert.deepEqual(before.sent, [], '29분째 주기까지 아무 경보도 없다');
    const after = await watch({until: 45, screen: () => screen});
    assert.deepEqual(after.sent, [[30, BOSS, '멈춤']], '30분에 한 번, 그 뒤로 반복하지 않는다');
    assert.match(after.messages[0].message, /백그라운드 셸 표시 30분째/u);
  });
}

test('표시 없는 빈 입력창은 지금과 같다: 4분에 멈춤', async () => {
  const out = await watch({until: 20, screen: () => claudeIdle});
  assert.deepEqual(out.sent, [[4, BOSS, '멈춤']]);
  assert.doesNotMatch(out.messages[0].message, /백그라운드 셸 표시/u);
});

test('표시가 사라지면(셸이 끝남) 그때부터 4분을 센다', async () => {
  const out = await watch({until: 30, screen: minute => minute < 10 ? claudeBackground : claudeIdle});
  assert.deepEqual(out.sent, [[14, BOSS, '멈춤']]);
  assert.doesNotMatch(out.messages[0].message, /백그라운드 셸 표시/u);
});

test('다른 경보는 그대로다: 백그라운드 표시가 있어도 세션 죽음은 바로 알린다', async () => {
  const out = await watch({until: 12, screen: () => claudeBackground, live: minute => minute < 5});
  assert.ok(out.sent.some(m => m[2] === '죽음'), JSON.stringify(out.sent));
});

test('감시 AI를 켠 상태: 유예 30분 동안 화면이 그대로라서 부르는 정체 판정 AI 호출이 없다(표시가 없으면 지금처럼 부른다)', async () => {
  const counter = () => { const calls = []; return {calls, ai: {reports: {retire: () => {}}, run: async options => { calls.push([options.source, options.role]); return {ok: true, reason: 'reported'}; }}}; };
  const held = counter();
  await watch({until: 30, screen: () => claudeBackground, ai: held.ai});
  assert.deepEqual(held.calls.filter(([source, role]) => source === 'stall' && role === WORKER), []);
  // 대조: 일하는 표시도 빈 입력창도 아닌 화면(입력창에 글이 있음)은 멈춤 후보가 아니라 정체 판정으로 간다. 이 경로는 그대로다.
  const typed = counter();
  await watch({until: 30, screen: () => claudeIdle.replace('❯ ', '❯ 쓰다 만 글'), ai: typed.ai});
  assert.ok(typed.calls.some(([source, role]) => source === 'stall' && role === WORKER), JSON.stringify(typed.calls));
});

test('감시 AI를 켠 60분: 유예 30분 동안 정체 판정도 진행 점검도 부르지 않고, 유예가 끝나면 진행 점검은 지금처럼 불린다', async () => {
  const calls = [];
  let minuteNow = 0;
  const ai = {reports: {retire: () => {}}, run: async options => { calls.push([options.source, options.role, minuteNow]); return {ok: true, reason: 'reported'}; }};
  const out = await watch({until: 61, screen: minute => { minuteNow = minute; return claudeBackground; }, ai});
  assert.deepEqual(calls.filter(([source]) => source === 'stall'), []);
  const progress = calls.filter(([source, role]) => source === 'progress' && role === WORKER).map(([, , minute]) => minute);
  assert.deepEqual(progress.filter(minute => minute < 30), [], `유예 안의 진행 점검: ${JSON.stringify(progress)}`);
  assert.ok(progress.some(minute => minute >= 30), `유예 뒤의 진행 점검: ${JSON.stringify(progress)}`);
  assert.deepEqual(out.sent, [[30, BOSS, '멈춤']]);
});

// 아래 둘은 이번 변경이 바꾸지 않는 것을 그대로 적어 둔다.

test('감독도 빈 입력창에서 쉬면 놀고 있음은 그대로 간다: 15분 감독 본인, 30분 상위(유예와 무관)', async () => {
  const out = await watch({until: 61, screen: () => claudeBackground, bossIdle: true});
  assert.deepEqual(out.sent, [[15, BOSS, '놀고 있음'], [30, BOSS, '멈춤'], [30, TOP, '놀고 있음']]);
});

test('감시기 재시작: 표시가 이어진 시간을 0부터 다시 세어, 이미 나간 멈춤은 닫혔다가 재시작 30분 뒤 한 번 더 난다', async () => {
  const first = await watch({until: 35, screen: () => claudeBackground});
  assert.deepEqual(first.sent, [[30, BOSS, '멈춤']]);
  const second = await watch({from: 35, until: 100, screen: () => claudeBackground, ledger: first.ledger});
  assert.deepEqual(second.sent, [[65, BOSS, '멈춤']]);
  assert.match(second.messages[0].message, /백그라운드 셸 표시 30분째/u);
});

// 검수 지적 F1: 유예 30분 동안에는 감시 AI의 진행 점검도 그 세션을 부르지 않는다(정상 대기를 "카드 미완인데 입력 대기"로 올리지 않게).
// 작업자가 25분까지 일하다가 백그라운드 표시가 있는 빈 입력창으로 돌아온다. 진행 점검의 30분 주기는 표시의 시작과 무관하게 돈다.
test('F1: 유예 중인 세션은 진행 점검 AI도 부르지 않고, 유예가 끝나면 지금처럼 부른다', async () => {
  const calls = [];
  let minuteNow = 0;
  const working = minute => `✻ Working… (${minute}m 0s · esc to interrupt)\n\n${claudeBox(0).join('\n')}`;
  const tracked = {reports: {retire: () => {}}, run: async options => { calls.push([options.source, options.role, minuteNow]); return {ok: true, reason: 'reported'}; }};
  const out = await watch({until: 70, screen: minute => { minuteNow = minute; return minute < 25 ? working(minute) : claudeBackground; }, ai: tracked});
  const progress = calls.filter(([source, role]) => source === 'progress' && role === WORKER).map(([, , minute]) => minute);
  assert.deepEqual(progress.filter(minute => minute >= 25 && minute < 55), [], `유예(25~55분) 안의 진행 점검 호출: ${JSON.stringify(progress)}`);
  assert.ok(progress.some(minute => minute >= 55), `유예가 끝난 뒤에는 부른다: ${JSON.stringify(progress)}`);
  assert.deepEqual(out.sent, [[55, BOSS, '멈춤']]);
});

// 유예 도중 한 주기만 멈춤 후보에서 빠져도(알림이 밀리는 창 등) 밀려 있던 진행 점검·정체 판정이 유예 안에서 나가지 않는다.
test('F1: 유예 도중 한 주기만 멈춤 후보에서 빠져도 진행 점검·정체 판정을 부르지 않는다', async () => {
  const calls = [];
  let minuteNow = 0;
  const working = minute => `✻ Working… (${minute}m 0s · esc to interrupt)\n\n${claudeBox(0).join('\n')}`;
  const tracked = {reports: {retire: () => {}}, run: async options => { calls.push([options.source, options.role, minuteNow]); return {ok: true, reason: 'reported'}; }};
  const out = await watch({until: 70, ai: tracked, hold: minute => minute === 40,
    screen: minute => { minuteNow = minute; return minute < 25 ? working(minute) : claudeBackground; }});
  const inGrace = calls.filter(([, role, minute]) => role === WORKER && minute >= 25 && minute < 55);
  assert.deepEqual(inGrace, [], `유예(25~55분) 안의 감시 AI 호출: ${JSON.stringify(inGrace)}`);
  assert.ok(calls.some(([source, role, minute]) => source === 'progress' && role === WORKER && minute >= 55), '유예가 끝난 뒤에는 부른다');
  assert.deepEqual(out.sent.filter(([, , kind]) => kind !== '기타'), [[55, BOSS, '멈춤']]);
});

// 검수 지적 F2: 대화 본문에 인용된 표시 문구는 실행기 상태 줄이 아니다. 실제로 멈춘 역할의 멈춤을 늦추지 않는다.
const codexBox = ['', '', '› Ask Codex to do anything', '', '  model medium · ~/work · main · Context 63% used'];
const quoted = line => ['• 답을 마쳤다.', line, ...codexBox].join('\n');
for (const [name, screen] of [
  ['codex 답 본문의 문장 중간', quoted('  문서 인용 · 2 background terminals running 문자열을 예로 설명했다.')],
  ['codex 답 본문의 글머리 줄', quoted('• 상태 줄에는 · 2 background terminals running 처럼 보인다.')],
  ['codex 답 본문의 마지막 줄에 상태 줄 전체를 이어 적음', quoted('  2 background terminals running · /ps to view · /stop to close')],
  ['codex 답의 마지막 문단에 상태 줄 앞부분만 옮김', ['• 답을 마쳤다.', '', '  2 background terminals running · /ps 로 본다.', ...codexBox].join('\n')],
  ['claude 답 본문에 들여 쓴 요약 줄', ['⏺ 예를 들면 이렇게 보인다.', '  ✻ Churned for 6m 29s · done 10:59 AM · 2 shells still running', '', '✻ Cogitated for 12s · done 11:02 AM', '', ...claudeBox(0)].join('\n')],
  ['claude 요약 줄 아래에 답 본문이 더 있음', ['✻ Churned for 6m 29s · done 10:59 AM · 2 shells still running', '', '⏺ 백그라운드 작업이 끝나 결과를 정리했다.', '', ...claudeBox(0)].join('\n')],
]) {
  test(`F2: 표시가 아닌 글(${name})은 멈춤을 늦추지 않는다 — 지금처럼 4분`, async () => {
    const out = await watch({until: 20, screen: () => screen});
    assert.deepEqual(out.sent, [[4, BOSS, '멈춤']]);
    assert.doesNotMatch(out.messages[0].message, /백그라운드 셸 표시/u);
  });
}

// KDN-TODO-377: claude가 화면 감시(monitor)를 켜 두고 턴을 끝낸 줄. 문구는 실제 화면 그대로다.
const MONITOR_LINE = '✻ Churned for 2m 9s · done 11:26 AM · 1 monitor still running';
const monitorScreen = (line = MONITOR_LINE) => ['⏺ 시험이 끝나는지 지켜본다.', '', line, '', ...claudeBox(0)].join('\n');
for (const line of [MONITOR_LINE, MONITOR_LINE.replace('1 monitor', '2 monitors')]) {
  test(`KDN-TODO-377: 끝난 턴 줄의 "${line.split(' · ').at(-1)}"도 셸 대기와 같다: 29분까지 0건, 30분에 멈춤 1건`, async () => {
    assert.deepEqual((await watch({until: 30, screen: () => monitorScreen(line)})).sent, []);
    const after = await watch({until: 45, screen: () => monitorScreen(line)});
    assert.deepEqual(after.sent, [[30, BOSS, '멈춤']]);
    assert.equal(hasBackgroundMarker(monitorScreen(line)), true);
  });
}

test('KDN-TODO-377: 좁은 창에서 접힌 monitor 줄도 재시작의 끄기 직전 확인이 읽는다', () => {
  const folded = ['✻ Churned for 2m 9s · done 11:26 AM ·', '1 monitor still running'].join('\n');
  assert.equal(hasBackgroundMarker(monitorScreen(folded)), true);
});

for (const [name, screen] of [
  ['답 본문', ['⏺ 화면에는 · 1 monitor still running 이라고 보인다.', '', ...claudeBox(0)].join('\n')],
  ['들여 쓴 인용', ['⏺ 예를 들면 이렇다.', `  ${MONITOR_LINE}`, '', '✻ Cogitated for 12s · done 11:30 AM', '', ...claudeBox(0)].join('\n')],
  ['지난 턴의 줄', [MONITOR_LINE, '', '⏺ 감시가 끝나 결과를 정리했다.', '', ...claudeBox(0)].join('\n')],
  ['꼬리가 더 붙은 줄', monitorScreen(`${MONITOR_LINE} 이라고 적혀 있다`)],
]) {
  test(`KDN-TODO-377: monitor 문구가 상태 줄 자리에 없으면(${name}) 지금처럼 4분에 멈춤이다`, async () => {
    assert.deepEqual((await watch({until: 20, screen: () => screen})).sent, [[4, BOSS, '멈춤']]);
    assert.equal(hasBackgroundMarker(screen), false);
  });
}

// KDN-TODO-486: 시간 상한이 적힌 긴 도구를 돌리는 동안 스피너 시계가 멈춘 화면. 도구 줄은 실측 화면, 멈춘 시계는 합성이다.
const TOOL_SCREEN = JSON.parse(fs.readFileSync(new URL('./fixtures/waiting-cap-screens.json', import.meta.url), 'utf8')).claudeLimiterWait;
test('KDN-TODO-486: 도구 시간 상한(10분) + 1분까지는 정체 알림도 정체 판정 AI도 없고, 지나면 정체다', async () => {
  const calls = [];
  let at = 0;
  const ai = {reports: {retire: () => {}}, run: async o => { calls.push([o.source, o.role, at]); return {ok: true, reason: 'reported'}; }};
  const plain = await watch({until: 25, screen: () => TOOL_SCREEN});
  assert.deepEqual(plain.sent, [[11, BOSS, '정체']]);
  await watch({until: 25, ai, screen: minute => { at = minute; return TOOL_SCREEN; }});
  const stalls = calls.filter(([source, role]) => source === 'stall' && role === WORKER).map(([, , minute]) => minute);
  assert.equal(stalls[0], 11, JSON.stringify(calls));
});

// 멈춤 본문은 기다리는 대상을 그대로 말한다: 화면 감시(monitor)를 백그라운드 셸이라고 적지 않는다.
test('30분 넘긴 대기의 본문은 모니터와 셸을 가려 적고, 원장 줄 모양은 같다', async () => {
  const text = [MONITOR_LINE, '', ...claudeBox(0)].join('\n');
  const monitor = await watch({until: 32, screen: () => text});
  assert.deepEqual(monitor.sent, [[30, BOSS, '멈춤']]);
  assert.match(monitor.messages[0].message, /모니터\(화면 감시\) 표시 30분째\(1개 — 끝나지 않는 모니터일 수 있음\)/u);
  assert.doesNotMatch(monitor.messages[0].message, /셸/u);
  const shell = await watch({until: 32, screen: () => claudeBackground});
  assert.match(shell.messages[0].message, /백그라운드 셸 표시 30분째\(2개 — 끝나지 않는 백그라운드일 수 있음\)/u);
  assert.doesNotMatch(shell.messages[0].message, /모니터/u);
  const keys = out => Object.keys(out.ledger.find(e => e.kind === 'alert' && e.alertKind === '멈춤')).sort();
  assert.deepEqual(keys(monitor), keys(shell));
});
