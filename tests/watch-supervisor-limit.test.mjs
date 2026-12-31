// 감독·슈퍼감독 사용 한도(Claude·Codex·agy) 결정식 판정, 놀고 있음·감독 관찰AI 억제, 재시작 중복 방지 및 실측 표본 회귀 시험.
// 공개 저장소 규칙에 맞춰 운영 역할명·이메일·경로는 가짜 값으로 치환한 고정 표본만 사용한다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {runWatch} from '../src/watch-runner.mjs';
import {WatchReports} from '../src/watch-report.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {
  STOP_PHRASES, SUPERVISOR_ERROR_PATTERN, currentStopPhrases, currentUsageLimit, phraseOfLine,
} from '../src/watch-stop-phrases.mjs';
import {isClaudeTitleRule, claudeLimitLine, claudeLimitFooter} from '../src/claude-limit-line.mjs';
import {SupervisorHealth, SUPERVISOR_CHECK_MS, SUPERVISOR_ERROR_MS, MAX_LIMIT_CARRY_CYCLES, assessSupervisorLimits} from '../src/watch-supervisor-health.mjs';
import {buildSupervisorScope} from '../src/watch-scope.mjs';
import {clockTime, formatAlertBody, seedAlertState} from '../src/watch-alert-body.mjs';
import {classifyScreen} from '../src/watch-stopped-judge.mjs';
import {screenDisconnects} from '../src/watch.mjs';
import {accountSwitchDialog, choiceDialog, dialogSample, normalPromptAtEnd} from '../src/choice-dialog.mjs';
import {autoCopyAccount} from '../src/account-copy.mjs';
import {ledgerHome} from '../src/ledger.mjs';
import {settingsPath} from '../src/runner-settings.mjs';
import * as S from './fixtures/choice-dialog-screens.mjs';

const RULE = '─'.repeat(120);
const TITLE_RULE = '──── qa-top → qa-boss 당신은 카단 감독 `qa-boss`(conductor)입니다. 설치된 스킬을 읽고(/qa (Branch) ─';
const TITLE_OVERFLOW = ' qa-boss → qa-worker 당신은 카단 작업자 `qa-worker`(worker)입니다. 이어서 받는… ─';
const LIMIT_FOOTER_5 = [
  '  ⚠ Usage limit reached · limit resets 3:10pm',
  '    Continuing automatically at 3:10pm · Esc to cancel · /usage-credits to continue now',
  '  ~/Dev/demo[main]                                       ✔ Update installed · /restart to apply',
  '  Opus 5.5 | effort:medium | ctx:19%',
  '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2 agents',
].join('\n');
const LIMIT_FOOTER_6 = [
  '  ⚠ Usage limit reached · limit resets 3:10pm',
  '    Continuing automatically at 3:10pm · Esc to cancel · /usage-credits to continue now',
  '  ~/Dev/demo[main]',
  '  Opus 5.5 | effort:high | ctx:49%',
  '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2 agents',
  '                                                ✔ Update installed · /restart to apply',
].join('\n');

// 2026-12-02 실측 3건 구조 재현(역할명·경로·ID는 가짜 값):
// (1) 최상위 슈퍼감독(peerResponsibilities로 질문 대기 중 5-hour 한도)
const SAMPLE_SUPER_TOP = [
  '❯ watch → qa-top',
  '',
  '  [감시sh 12:37] 놀고 있음 kadan-qa-top (본인 차례 1건, 15분간 화면 변화 없음)',
  '  할 일: 판을 확인하고 다음 행동을 정하라.',
  '',
  '⏺ Usage limit reached again · set to continue automatically at 3:10pm',
  "  ⎿ \u00a0You've hit your 5-hour limit · resets 3:10pm (Asia/Seoul)",
  '',
  RULE,
  '❯\u00a0',
  RULE,
  LIMIT_FOOTER_5,
].join('\n');

// (2) 슈퍼감독(상세 줄 아래 `Usage limit reached · set to continue automatically at 3:10pm` 배너)
const SAMPLE_SUPER_BANNER = [
  '❯ watch → qa-top',
  '',
  '  [감독 관찰AI] 응답 장애 의심 · qa-boss: 입력창 아래 사용량 한도 지속',
  '  할 일: 행동 전 지금 상태를 확인하라.',
  "  ⎿ \u00a0You've hit your 5-hour limit · resets 3:10pm (Asia/Seoul)",
  '',
  '⏺ Usage limit reached · set to continue automatically at 3:10pm',
  '',
  RULE,
  '❯\u00a0',
  RULE,
  LIMIT_FOOTER_5,
].join('\n');

// (3) 일반감독(`❯` 바로 위 Claude 세션 제목 가로선 + 5~6줄 바닥글)
const SAMPLE_CONDUCTOR_TITLED = [
  '❯ watch → qa-boss',
  '',
  '  [감시sh 12:18] 끝난 것 같음 kadan-qa-worker (exec-1 ok, 감독 확인 필요)',
  '  할 일: 행동 전 지금 상태를 확인하라.',
  '',
  '⏺ Usage limit reached again · set to continue automatically at 3:10pm',
  "  ⎿ \u00a0You've hit your 5-hour limit · resets 3:10pm (Asia/Seoul)",
  '',
  TITLE_RULE,
  '❯\u00a0',
  RULE,
  LIMIT_FOOTER_6,
].join('\n');

// (4) 연속 배너 2줄(`acct-dialog-sample` 앞부분 실측 꼴)
const SAMPLE_DOUBLE_BANNER = [
  "  ⎿ \u00a0You've hit your 5-hour limit · resets 3:10pm (Asia/Seoul)",
  '',
  '⏺ Usage limit reached · set to continue automatically at 3:10pm',
  '⏺ Usage limit reached · set to continue automatically at 3:10pm',
  '',
  RULE,
  '❯\u00a0',
  RULE,
  LIMIT_FOOTER_5,
].join('\n');

// (5) 상세 줄이 스크롤 밖으로 밀려 바닥글 2줄 짝만 남은 Claude 2.1.334 한도 화면
const SAMPLE_FOOTER_ONLY = [
  '⏺ 이전 응답을 정리했습니다.',
  '',
  TITLE_RULE,
  '❯\u00a0',
  RULE,
  LIMIT_FOOTER_6,
].join('\n');

const CODEX_SUPERVISOR_LIMIT = [
  '• 이전 작업을 확인했습니다.',
  '',
  "■ You've hit your usage limit. Try again at Dec 2nd, 2026 3:10 PM.",
  '',
  '› Ask Codex to do anything',
  '',
  '  gpt-6.1-sol high · ~/Dev/demo · Context 20% used',
].join('\n');

const AGY_QUOTA_LINE = '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h15m59s.';
const AGY_SUPERVISOR_LIMIT = [
  '● Ran (kadan status) (ctrl+o to expand)',
  '',
  AGY_QUOTA_LINE,
  'Error ID: 00000000-0000-0000-0000-000000000000-313',
  '',
  RULE,
  '>',
  RULE,
  '? for shortcuts                                                       Gemini 4 Neon · high',
].join('\n');

const NORMAL_IDLE = [
  '⏺ 하위 결과를 기다립니다.',
  '',
  '✻ Worked for 55s · done 11:34 AM',
  '',
  RULE,
  '❯\u00a0',
  RULE,
  '  ~/Dev/demo[main]',
  '  Opus 5.5 | effort:medium | ctx:37%',
  '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
].join('\n');

test('실측 표본 3종·연속 배너·6줄 바닥글·바닥글 2줄 짝·Codex·agy 감독 한도 화면이 모두 currentUsageLimit으로 잡히고 감독 5분 오류 패턴에는 안 걸린다', () => {
  for (const [name, screen, expected] of [
    ['슈퍼감독(peer질문)', SAMPLE_SUPER_TOP, /You've hit your 5-hour limit · resets 3:10pm \(Asia\/Seoul\)/u],
    ['슈퍼감독(set to continue 배너)', SAMPLE_SUPER_BANNER, /You've hit your 5-hour limit · resets 3:10pm \(Asia\/Seoul\)/u],
    ['일반감독(제목 가로선+6줄 바닥글)', SAMPLE_CONDUCTOR_TITLED, /You've hit your 5-hour limit · resets 3:10pm \(Asia\/Seoul\)/u],
    ['연속 배너 2줄', SAMPLE_DOUBLE_BANNER, /You've hit your 5-hour limit · resets 3:10pm \(Asia\/Seoul\)/u],
    ['바닥글 2줄 짝만 남음', SAMPLE_FOOTER_ONLY, /⚠ Usage limit reached · limit resets 3:10pm/u],
    ['바닥글 shortly 변형', SAMPLE_FOOTER_ONLY.replace('at 3:10pm', 'shortly'), /⚠ Usage limit reached · limit resets 3:10pm/u],
    ['Codex 감독', CODEX_SUPERVISOR_LIMIT, /You've hit your usage limit/u],
    ['agy 감독', AGY_SUPERVISOR_LIMIT, /Individual quota reached.*Resets in 1h15m59s/u],
  ]) {
    const hit = currentUsageLimit(screen);
    assert.ok(hit, `${name}: 한도 감지`);
    assert.match(hit.line, expected, name);
    assert.equal(phraseOfLine(hit.line)?.id, 'usage-limit', name);
    assert.equal(SUPERVISOR_ERROR_PATTERN.test(screen.split('\n').slice(-20).join('\n')), false, `${name}: SUPERVISOR_ERROR_PATTERN false`);
  }
  assert.equal(isClaudeTitleRule(TITLE_RULE), true);
  assert.equal(isClaudeTitleRule(TITLE_OVERFLOW), true);
  assert.equal(claudeLimitFooter(SAMPLE_FOOTER_ONLY), '⚠ Usage limit reached · limit resets 3:10pm');
});

test('인용·우편·하위 작업자 한도 경보를 화면에 띄운 정상 감독 화면과 작업 중 화면은 감독 한도로 오탐되지 않는다', () => {
  const workerAlertMail = [
    '❯ watch → qa-boss',
    '',
    "  [감시sh 12:10] 한도 kadan-qa-worker (⎿  You've hit your 5-hour limit · resets 3:10pm (Asia/Seoul)) · 대체 후보 1번 있음",
    '  대상: kadan-qa-worker',
    '  상태: 한도',
    '  할 일: 행동 전 지금 상태를 확인하라.',
    '',
    RULE,
    '❯\u00a0',
    RULE,
    '  ~/Dev/demo[main]',
  ].join('\n');
  const agyWorkerAlertMail = [
    '❯ watch → qa-boss',
    '',
    `  [감시sh 12:10] 한도 kadan-qa-worker (${AGY_QUOTA_LINE}) · 풀리는 시각(대략) 13:26`,
    '  대상: kadan-qa-worker',
    '  상태: 한도',
    '',
    RULE,
    '❯\u00a0',
    RULE,
  ].join('\n');
  const quotedInTool = [
    '⏺ Bash(kadan read qa-worker)',
    "  ⎿  You've hit your 5-hour limit · resets 3:10pm (Asia/Seoul)",
    '     ⚠ Usage limit reached · limit resets 3:10pm',
    '',
    RULE,
    '❯\u00a0',
    RULE,
    '  ~/Dev/demo[main]',
  ].join('\n');
  const fenced = [
    '⏺ 예시:',
    '```text',
    "You've hit your 5-hour limit · resets 3:10pm (Asia/Seoul)",
    '⚠ Usage limit reached · limit resets 3:10pm',
    '```',
    '',
    RULE,
    '❯\u00a0',
    RULE,
  ].join('\n');
  const workingWithFooter = [
    '✻ Crafting… (12s · ↓ 1.2k tokens)',
    '',
    RULE,
    '❯\u00a0',
    RULE,
    LIMIT_FOOTER_5,
  ].join('\n');
  const autoContinueStopped = [
    '⏺ Automatic continue stopped · your login changed or ended · send a prompt to continue',
    '',
    RULE,
    '❯\u00a0',
    RULE,
    '  ~/Dev/demo[main]',
  ].join('\n');
  const codex429 = [
    '■ Exceeded retry limit, last status: 429 Too Many Requests',
    '',
    '› Ask Codex to do anything',
  ].join('\n');
  for (const [name, screen] of Object.entries({
    workerAlertMail, agyWorkerAlertMail, quotedInTool, fenced, workingWithFooter, autoContinueStopped, codex429, NORMAL_IDLE,
  })) {
    assert.equal(currentUsageLimit(screen), null, `${name}: 감독 한도 아님`);
    if (name !== 'codex429') {
      assert.equal(SUPERVISOR_ERROR_PATTERN.test(screen.split('\n').slice(-20).join('\n')), false, `${name}: 감독 5분 오류 아님`);
    }
  }
  // 비서는 assessSupervisorLimits 대상에서 제외된다.
  const secObs = new Map([['kadan-비서', {role: '비서', alive: true, pid: 1, expectedPid: 1, screen: SAMPLE_SUPER_TOP}]]);
  assert.deepEqual(assessSupervisorLimits(new Set(['kadan-비서']), secObs), []);
});

test('SupervisorHealth: 한도 제외된 감독이 다른 건강한 감독의 1시간 점검 자리를 막지 않는다', () => {
  const t = '2026-12-02T03:00:00.000Z', base = Date.parse(t);
  const parents = new Map([['qa-worker', 'qa-boss'], ['qa-boss', 'qa-top'], ['qa-top', '@user']]);
  const card = {id: 'exec-1', key: 'qa/exec-1', role: 'qa-worker', status: 'assigned', workType: 'execution', activity: 'running', board: 'qa'};
  const entries = [
    {kind: 'start', role: 'qa-worker', session: 'kadan-qa-worker', panePid: 1, t},
    {kind: 'start', role: 'qa-boss', session: 'kadan-qa-boss', panePid: 2, t},
    {kind: 'start', role: 'qa-top', session: 'kadan-qa-top', panePid: 3, t},
    {kind: 'send', role: 'qa-worker', taskId: 'exec-1', executionKey: 'qa/exec-1', t},
  ];
  const scope = buildSupervisorScope([card], entries, parents);
  const health = new SupervisorHealth();
  const obs = new Map([
    ['kadan-qa-boss', {role: 'qa-boss', alive: true, pid: 2, expectedPid: 2, screen: SAMPLE_CONDUCTOR_TITLED, digest: 'd1', startedAt: t}],
    ['kadan-qa-top', {role: 'qa-top', alive: true, pid: 3, expectedPid: 3, screen: NORMAL_IDLE, digest: 'd2', startedAt: t}],
  ]);
  const excluded = new Set(['kadan-qa-boss']);
  health.select({scope, observations: obs, entries, cards: [card], now: base, enabled: true, excludedSessions: excluded});
  const due = health.select({scope, observations: obs, entries, cards: [card], now: base + SUPERVISOR_CHECK_MS, enabled: true, excludedSessions: excluded});
  assert.equal(due.candidate?.role, 'qa-top', '한도인 qa-boss를 건너뛰고 qa-top이 선택된다');
  // 5분 오류 경로도 한도 제외 중에는 작동하지 않는다.
  const errAndLimit = `Reconnecting... 1/2\n${SAMPLE_CONDUCTOR_TITLED}`;
  const obsErr = new Map([
    ['kadan-qa-boss', {role: 'qa-boss', alive: true, pid: 2, expectedPid: 2, screen: errAndLimit, digest: 'd3', startedAt: t}],
    ['kadan-qa-top', {role: 'qa-top', alive: true, pid: 3, expectedPid: 3, screen: NORMAL_IDLE, digest: 'd2', startedAt: t}],
  ]);
  assert.equal(health.select({scope, observations: obsErr, entries, cards: [card], now: base + SUPERVISOR_ERROR_MS, enabled: true, excludedSessions: excluded}).candidate, undefined);
});

// ---- runWatch 통합 시험 ----
const EPOCH = Date.parse('2026-12-02T03:00:00Z');
const stamp = m => new Date(EPOCH + m * 60_000).toISOString();
const SETTINGS = {
  version: 1, revision: 6, activePreset: 'main',
  runners: {
    claude: {spawn: 'claude --model {model} --effort {effort}'},
    codex: {spawn: 'codex --model {model}', models: [{model: 'gpt-6-astra'}]},
    agy: {spawn: 'agy --model {model}', models: [{model: 'google/gemini-4-neon'}]},
  },
  presets: {
    main: {
      roles: {worker: {runner: 'claude', model: 'claude-sonnet-5-5', effort: 'high'}},
      fallback: {worker: [{runner: 'codex', model: 'gpt-6-astra'}]},
    },
  },
};

async function runSupervisorWatch({
  screens, until = 70, seed = [], extraEntries = [], judge = true,
  bossHarness = 'claude', topHarness = 'claude', copy = null, onAI = null, list = null, reports = null,
  settings = SETTINGS, onSend = null,
} = {}) {
  fs.writeFileSync(settingsPath(ledgerHome()), JSON.stringify(settings));
  const W = 'qa-worker', BOSS = 'qa-boss', TOP = 'qa-top';
  const parents = new Map([[W, BOSS], [BOSS, TOP], [TOP, '@user']]);
  const cmdOf = h => (h === 'codex' ? 'codex --model gpt-6.1-sol' : h === 'agy' ? 'agy --model google/gemini-4-neon' : 'claude --model claude-opus-5-5 --effort high');
  const starts = [
    {kind: 'start', role: W, session: `kadan-${W}`, panePid: 1, harness: 'claude', cmd: cmdOf('claude'), roleProfile: 'worker', t: stamp(0)},
    {kind: 'start', role: BOSS, session: `kadan-${BOSS}`, panePid: 2, harness: bossHarness, cmd: cmdOf(bossHarness), roleProfile: 'conductor', t: stamp(0)},
    {kind: 'start', role: TOP, session: `kadan-${TOP}`, panePid: 3, harness: topHarness, cmd: cmdOf(topHarness), roleProfile: 'super', t: stamp(0)},
  ];
  const card = {id: 'exec-1', key: 'qa/exec-1', role: W, board: 'qa', status: 'assigned', workType: 'execution', activity: 'running', activityRole: W, activityAt: stamp(0), at: stamp(0)};
  const work = {key: 'qa/work-1', owner: BOSS, status: 'open', board: 'qa', executions: [{key: 'qa/exec-1'}], at: stamp(0)};
  const entries = [
    ...starts,
    {kind: 'send', role: W, session: `kadan-${W}`, taskId: 'exec-1', executionKey: 'qa/exec-1', workKey: 'qa/work-1', by: BOSS, t: stamp(0)},
    ...extraEntries,
    ...seed,
  ];
  const records = [], sent = [], nudges = [], resumes = [], userNotices = [], aiCalls = [];
  let minute = 0;
  const controller = new AbortController();
  await runWatch({
    signal: controller.signal, intervalMs: 60_000, stallN: 5, stallAfterMs: 300_000, idleMs: 15 * 60_000,
    parents, routes: new Map(), superRole: TOP, now: () => EPOCH + minute * 60_000, userNotify: true,
    floor: {
      name: 'fake',
      list: () => (list ? list(minute, starts) : starts.map(s => ({session: s.session, pid: s.panePid}))),
      read: s => (screens[s.slice(6)] ?? (() => NORMAL_IDLE))(minute),
      alive: s => (list ? list(minute, starts).some(p => p.session === s) : true),
    },
    readEntries: () => entries,
    readCards: () => [card],
    readWorks: () => [work],
    resume429: (r, msg) => resumes.push([minute, r, msg]),
    sendAlert: (r, msg) => { onSend?.(r, msg, minute); sent.push({minute, role: r, message: msg}); },
    sendNudge: (r, msg) => nudges.push({minute, role: r, message: msg}),
    accountCopy: copy,
    ...(judge ? {
      judgeCmd: 'fake', judgeCooldownMs: 60_000,
      ai: {
        reports: reports ?? {retire: () => {}},
        run: args => {
          aiCalls.push({minute, source: args.source, role: args.role, check: args.input?.check});
          return onAI ? onAI(args, minute) : {ok: true};
        },
      },
    } : {}),
    record: e => { records.push({...e, minute}); entries.push({...e, t: stamp(minute)}); },
    spawn: (cmd, args) => { if (cmd === 'osascript') userNotices.push({minute, text: args.join(' ')}); return {status: 0, stdout: ''}; },
    print: () => {},
    sleep: async () => { if (++minute >= until) controller.abort(); },
  });
  return {records, sent, nudges, resumes, userNotices, aiCalls, entries};
}

test('runWatch 실물 시나리오 1 (rottie-슈퍼감독 꼴): 하위 질문 대기 중 최상위 슈퍼감독 한도 → @user 한도 경보 1회, 놀고 있음(1·2단)·감독 관찰AI 0회, 해소 후 정상 복귀', async () => {
  // qa-boss가 qa-top에게 --expect-reply 질문을 보낸 상태(peerResponsibilities → qa-top 본인 차례).
  const question = {
    kind: 'send', mailId: 'mail-q1', by: 'qa-boss', role: 'qa-top', session: 'kadan-qa-top',
    executionKey: 'qa/exec-1', workKey: 'qa/work-1', expectReply: true, replyStatus: 'waiting', replyFinal: false, t: stamp(0),
  };
  const r = await runSupervisorWatch({
    extraEntries: [question],
    until: 135,
    screens: {
      // 하위 작업자도 멈춰 있어야(unchangedMs 증가) 슈퍼감독의 놀고 있음 1·2단 억제와 해소 뒤 복귀가 진짜로 검증된다.
      'qa-worker': () => NORMAL_IDLE,
      'qa-boss': () => NORMAL_IDLE,
      // 0~69분 동안 한도, 70분부터 한도 해소(정상 화면 복귀 → 85분 놀고 있음 1단, 130분 감독 관찰AI 정상 복귀)
      'qa-top': m => (m < 70 ? SAMPLE_SUPER_TOP : NORMAL_IDLE),
    },
  });
  const topLimitAlerts = r.records.filter(e => e.kind === 'alert' && e.alertKind === '한도' && e.role === 'qa-top' && !e.resolved);
  assert.equal(topLimitAlerts.length, 1, '슈퍼감독 한도 경보 정확히 1회');
  assert.deepEqual([topLimitAlerts[0].recipient, topLimitAlerts[0].delivered, topLimitAlerts[0].minute], ['@user', true, 0]);
  const duringLimitNotices = r.userNotices.filter(n => n.minute < 70);
  assert.equal(duringLimitNotices.length, 1, '한도 유지 중 사용자 알림 1회(놀고 있음 2단·반복 경보 없음)');
  assert.match(duringLimitNotices[0].text, /한도 kadan-qa-top.*5-hour limit · resets 3:10pm \(Asia\/Seoul\)/u);
  assert.doesNotMatch(duringLimitNotices[0].text, /대체 후보|fallback/u);
  // 한도 유지 구간(0~69분) 동안 놀고 있음(1단·2단) 0회, 감독 관찰AI 0회, 자동 재개·재시작 0회.
  assert.deepEqual(r.nudges.filter(n => n.role === 'qa-top' && n.minute < 70), [], '한도 중 1단 놀고 있음 없음');
  assert.deepEqual(r.records.filter(e => e.kind === 'alert' && e.alertKind === '놀고 있음' && e.role === 'qa-top' && e.minute < 70), [], '한도 중 놀고 있음 기록 없음');
  assert.deepEqual(r.aiCalls.filter(c => c.source === 'supervisor-health' && c.role === 'qa-top' && c.minute < 70), [], '한도 중 감독 관찰AI 없음');
  assert.deepEqual(r.resumes, [], '자동 재개 없음');
  assert.deepEqual(r.records.filter(e => e.kind === 'ocx-refresh'), [], 'ocx-refresh 없음');
  // 70분에 한도가 사라지면 해소 기록이 남고, 이후 정상 감시(감독 관찰AI·놀고 있음)로 복귀한다.
  const resolved = r.records.filter(e => e.kind === 'alert' && e.alertKind === '한도' && e.role === 'qa-top' && e.resolved);
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].minute, 70);
  assert.ok(r.aiCalls.some(c => c.source === 'supervisor-health' && c.role === 'qa-top' && c.minute >= 70), '해소 뒤 감독 관찰AI 복귀');
  assert.ok(r.nudges.some(n => n.role === 'qa-top' && n.minute >= 85), '해소 뒤 15분 이상 유휴면 놀고 있음 복귀');
});

test('runWatch 실물 시나리오 2 (kadan-비서실행기-감독 꼴): 제목 가로선+6줄 바닥글 일반감독 한도 → 슈퍼감독에게 1회, 놀고 있음·관찰AI 억제', async () => {
  const r = await runSupervisorWatch({
    until: 90,
    screens: {
      // 하위 작업자도 정지 화면이어야 일반감독 놀고 있음 억제가 진짜로 검증된다.
      'qa-worker': () => NORMAL_IDLE,
      'qa-boss': m => (m < 65 ? SAMPLE_CONDUCTOR_TITLED : NORMAL_IDLE),
      'qa-top': () => NORMAL_IDLE,
    },
  });
  const bossLimits = r.records.filter(e => e.kind === 'alert' && e.alertKind === '한도' && e.role === 'qa-boss' && !e.resolved);
  assert.equal(bossLimits.length, 1);
  assert.deepEqual([bossLimits[0].recipient, bossLimits[0].delivered, bossLimits[0].minute], ['qa-top', true, 0]);
  const toTop = r.sent.filter(s => s.role === 'qa-top' && /한도 kadan-qa-boss/u.test(s.message));
  assert.equal(toTop.length, 1);
  assert.match(toTop[0].message, /5-hour limit · resets 3:10pm \(Asia\/Seoul\)/u);
  assert.doesNotMatch(toTop[0].message, /대체 후보|fallback/u);
  assert.deepEqual(r.nudges.filter(n => n.role === 'qa-boss' && n.minute < 65), [], '한도 중 일반감독 놀고 있음 1단 없음');
  assert.deepEqual(r.records.filter(e => e.kind === 'alert' && e.alertKind === '놀고 있음' && e.role === 'qa-boss' && e.minute < 65), [], '한도 중 일반감독 놀고 있음 2단 없음');
  assert.deepEqual(r.aiCalls.filter(c => c.source === 'supervisor-health' && c.role === 'qa-boss' && c.minute < 65), []);
  assert.ok(r.records.some(e => e.kind === 'alert' && e.alertKind === '한도' && e.role === 'qa-boss' && e.resolved && e.minute === 65));
  assert.ok(r.nudges.some(n => n.role === 'qa-boss' && n.minute >= 80), '해소 뒤 15분 유휴면 일반감독 놀고 있음 복귀');
});

test('runWatch Codex·agy 감독 한도: 각 1회 경보(agy는 대략 해제 시각 포함), 교대 명령·자동 재개·ocx 없음', async () => {
  for (const [name, harness, screen, match] of [
    ['codex', 'codex', CODEX_SUPERVISOR_LIMIT, /You've hit your usage limit\. Try again at/u],
    ['agy', 'agy', AGY_SUPERVISOR_LIMIT, /Individual quota reached.*풀리는 시각\(대략\)/u],
  ]) {
    const r = await runSupervisorWatch({
      until: 5, judge: false, bossHarness: harness,
      screens: {'qa-worker': () => NORMAL_IDLE, 'qa-boss': () => screen, 'qa-top': () => NORMAL_IDLE},
    });
    const toTop = r.sent.filter(s => s.role === 'qa-top' && /한도 kadan-qa-boss/u.test(s.message));
    assert.equal(toTop.length, 1, name);
    assert.match(toTop[0].message, match, name);
    assert.doesNotMatch(toTop[0].message, /대체 후보|fallback/u, name);
    assert.deepEqual(r.resumes, [], name);
    assert.deepEqual(r.records.filter(e => e.kind === 'ocx-refresh'), [], name);
    if (name === 'agy') {
      const expectedClock = clockTime(Math.round((EPOCH + (1 * 3600 + 15 * 60 + 59) * 1000) / 60_000) * 60_000);
      assert.ok(toTop[0].message.includes(`풀리는 시각(대략) ${expectedClock}`), toTop[0].message);
    }
  }
});

// 감독·슈퍼감독 교대 명령 한 줄(kadan/work-conductor-fallback): 후보 목록이 있으면 한도 경보에 `kadan swap` 한 줄이 붙고, 감시기는 자동 교대·ocx 새로고침을 하지 않는다.
const SWAP_SETTINGS = {
  ...SETTINGS, revision: 7,
  presets: {main: {
    roles: {worker: {runner: 'claude', model: 'claude-sonnet-5-5', effort: 'high'}},
    fallback: {conductor: [{runner: 'codex', model: 'gpt-6-astra'}]},
  }},
  machine: {roles: {super: {runner: 'claude', model: 'claude-opus-5-5', effort: 'high'}}, fallback: {super: [{runner: 'agy', model: 'google/gemini-4-neon'}]}},
};

test('runWatch 감독·슈퍼감독 한도: 후보 목록이 있으면 경보에 kadan swap 한 줄, 자동 교대·ocx 새로고침·자동 재개 없음', async () => {
  const r = await runSupervisorWatch({
    until: 5, judge: false, settings: SWAP_SETTINGS,
    screens: {'qa-worker': () => NORMAL_IDLE, 'qa-boss': () => SAMPLE_CONDUCTOR_TITLED, 'qa-top': () => SAMPLE_SUPER_TOP},
  });
  const toTop = r.sent.filter(s => s.role === 'qa-top' && /한도 kadan-qa-boss/u.test(s.message));
  assert.equal(toTop.length, 1);
  assert.match(toTop[0].message, /대체 후보 1번 있음 .*kadan swap qa-boss --to <새 이름> --at-boundary --hierarchy <관계표 절대경로> --context <인계 기준 문서 절대경로> --cmd 'codex --model gpt-6-astra'/u);
  const toUser = r.userNotices.filter(n => /한도 kadan-qa-top/u.test(n.text));
  assert.equal(toUser.length, 1);
  assert.match(toUser[0].text, /kadan swap qa-top --to <새 이름> .* --cmd 'agy --model google\/gemini-4-neon'/u);
  assert.deepEqual(r.resumes, []);
  assert.deepEqual(r.records.filter(e => e.kind === 'ocx-refresh' || e.kind === 'start' || e.kind === 'stop'), [], '감시기는 세션을 바꾸지 않는다');
});

test('runWatch 감독 한도: 입력 보호로 보류됐다가 다음 순회에 다시 보내도 swap 한 줄이 유지되고 한 번만 전달된다', async () => {
  let held = 0;
  const hold = Object.assign(new Error('사람이 입력 중'), {delivery: 'not-sent', code: 'KADAN_HUMAN_ACTIVE'});
  const r = await runSupervisorWatch({
    until: 6, judge: false, settings: SWAP_SETTINGS,
    screens: {'qa-worker': () => NORMAL_IDLE, 'qa-boss': () => SAMPLE_CONDUCTOR_TITLED, 'qa-top': () => NORMAL_IDLE},
    onSend: (recipient, message) => { if (recipient === 'qa-top' && /한도 kadan-qa-boss/u.test(message) && held++ === 0) throw hold; },
  });
  assert.ok(held >= 2, `보류 뒤 재전송이 있어야 한다(전송 시도 ${held}회)`);
  const delivered = r.sent.filter(s => s.role === 'qa-top' && /한도 kadan-qa-boss/u.test(s.message));
  // 첫 시도는 던져서 sent에 쌓이지 않고, 재전송 한 번만 쌓인다.
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].message, /kadan swap qa-boss --to /u, '재전송에도 교대 줄 유지');
  assert.deepEqual(r.records.filter(e => e.kind === 'ocx-refresh'), []);
});

test('runWatch 감독 한도: 후보 목록이 없으면 지금처럼 한도 문구만 나간다', async () => {
  const r = await runSupervisorWatch({
    until: 3, judge: false,
    screens: {'qa-worker': () => NORMAL_IDLE, 'qa-boss': () => SAMPLE_CONDUCTOR_TITLED, 'qa-top': () => NORMAL_IDLE},
  });
  const toTop = r.sent.filter(s => s.role === 'qa-top' && /한도 kadan-qa-boss/u.test(s.message));
  assert.equal(toTop.length, 1);
  assert.doesNotMatch(toTop[0].message, /kadan swap|대체 후보/u);
});

test('runWatch 재시작 복원(seedAlertState): 감시기 재시작 뒤에도 감독·슈퍼감독 한도 경보가 중복 발송되지 않는다', async () => {
  const first = await runSupervisorWatch({
    until: 3, judge: false,
    screens: {'qa-worker': () => NORMAL_IDLE, 'qa-boss': () => SAMPLE_CONDUCTOR_TITLED, 'qa-top': () => SAMPLE_SUPER_TOP},
  });
  const seed = first.records.filter(e => e.kind === 'alert' && e.alertKind === '한도').map(e => ({...e, t: stamp(0)}));
  assert.equal(seed.length, 2);
  assert.equal(seedAlertState(seed).active.length, 2);
  const restarted = await runSupervisorWatch({
    until: 4, judge: false, seed,
    screens: {'qa-worker': () => NORMAL_IDLE, 'qa-boss': () => SAMPLE_CONDUCTOR_TITLED, 'qa-top': () => SAMPLE_SUPER_TOP},
  });
  assert.deepEqual(restarted.sent.filter(s => /한도/u.test(s.message)), [], '재시작 뒤 중복 경보 없음');
  assert.deepEqual(restarted.userNotices, [], '재시작 뒤 @user 중복 알림 없음');
  assert.deepEqual(restarted.records.filter(e => e.kind === 'alert' && e.alertKind === '한도' && e.resolved), [], '유지 중 조기 해소 없음');
});

test('runWatch 대기열 억제: 이미 queuedAI에 들어간 감독 관찰AI 작업도 실행 전 한도가 감지되면 취소된다', async () => {
  // 60분에 qa-boss가 activeAI로 들어가 62분까지 점유하는 사이 61분에 qa-top이 queuedAI에 들어가고,
  // 62분에 qa-top이 한도 화면으로 바뀐 뒤 63분에 activeAI가 끝나면 대기열에 있던 qa-top 관찰AI는 실행되지 않는다.
  let releaseFirst = () => {};
  const firstBlocked = new Promise(resolve => { releaseFirst = resolve; });
  const r = await runSupervisorWatch({
    until: 65,
    screens: {
      'qa-worker': m => `✢ Crafting… (${m}m 10s · ↓ 1.2k tokens)\n\n${RULE}\n❯\u00a0\n${RULE}`,
      'qa-boss': () => NORMAL_IDLE,
      'qa-top': m => {
        if (m === 62) releaseFirst();
        return m >= 62 ? SAMPLE_SUPER_TOP : NORMAL_IDLE;
      },
    },
    onAI: (args, minute) => {
      if (args.role === 'qa-boss' && minute === 60) {
        args.signal?.addEventListener('abort', () => releaseFirst(), {once: true});
        return firstBlocked.then(() => ({ok: true}));
      }
      return {ok: true};
    },
  });
  assert.ok(r.aiCalls.some(c => c.role === 'qa-boss' && c.minute === 60), 'qa-boss가 60분에 실행됨');
  assert.deepEqual(r.aiCalls.filter(c => c.role === 'qa-top'), [], '대기열에 있던 qa-top 관찰AI는 한도 감지 뒤 취소됨');
});

test('실물 시나리오 3: 계정 창 아래 Claude 제목 줄 + 복사 뒤 폭 초과 제목 줄 입력창에서 autoCopyAccount가 accepted로 완료된다', async () => {
  const acctWithTitle = [
    '⏺ Automatic continue stopped · your login changed or ended · send a prompt to continue',
    '',
    S.accountDialog({marked: 0, footer: ['', '  Enter to confirm · Esc to exit']}),
    TITLE_RULE,
  ].join('\n');
  const confirmWithTitle = `${S.copyConfirm({marked: 1})}\n${TITLE_RULE}`;
  const afterOverflow = [
    '⏺ 복사된 세션에서 작업을 이어갑니다.',
    '',
    '· Swirling… (2s · ↓ 120 tokens)',
    '',
    TITLE_OVERFLOW,
    '❯',
    RULE,
    '  ~/Dev/demo[main]',
    '  Opus 5.5 | effort:high | ctx:28%',
    '  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt · ← 2 agents',
  ].join('\n');

  assert.equal(accountSwitchDialog(acctWithTitle)?.strict, true);
  assert.equal(choiceDialog(acctWithTitle)?.kind, 'account');
  assert.equal(normalPromptAtEnd(afterOverflow), true);
  assert.ok(dialogSample(acctWithTitle).includes('──── <세션제목> ─'));
  assert.ok(!dialogSample(acctWithTitle).includes('qa-boss'));

  let stage = 'account', marked = 0, confirmMarked = 1;
  const screen = () => (stage === 'account'
    ? `${S.accountDialog({marked, footer: ['', '  Enter to confirm · Esc to exit']})}\n${TITLE_RULE}`
    : stage === 'confirm' ? `${S.copyConfirm({marked: confirmMarked})}\n${TITLE_RULE}` : afterOverflow);
  const entered = [];
  const res = await autoCopyAccount({
    home: ledgerHome(), sleep: async () => {}, now: () => 10_000, read: screen, paneLive: () => true,
    key: (name, verify) => {
      verify();
      const list = stage === 'account' ? ['Exit Claude Code', 'Change login', `Copy to ${S.NOW} and continue`] : ['Continue', 'Go Back'];
      if (stage === 'account') {
        if (name === 'Down') marked = Math.min(list.length - 1, marked + 1);
        else if (name === 'Enter') { entered.push(list[marked]); stage = 'confirm'; }
      } else if (stage === 'confirm') {
        if (name === 'Up') confirmMarked = Math.max(0, confirmMarked - 1);
        else if (name === 'Enter') { entered.push(list[confirmMarked]); stage = 'done'; }
      }
    },
  });
  assert.deepEqual([res.result, res.reason, res.keys], ['accepted', 'copy-continue', ['Down', 'Down', 'Enter', 'Up', 'Enter']]);
  assert.deepEqual(entered, [`Copy to ${S.NOW} and continue`, 'Continue']);
  assert.equal(STOP_PHRASES.find(p => p.id === 'usage-limit').scope.includes('supervisor'), true);
  assert.match(formatAlertBody({kind: '한도', session: 'kadan-qa-top', line: "⎿  You've hit your 5-hour limit · resets 3:10pm (Asia/Seoul)"}), /resets 3:10pm/);
});

test('2라운드 회귀(e154d62b-3): ❯ 사용자 입력·우편 줄바꿈 안 기호 없는 들여쓰기 한도 문구는 오탐하지 않고 실제 한도는 유지한다', () => {
  const mailWrapped = [
    '❯ qa-감시 → qa-boss',
    '  [한도] kadan-qa-worker',
    "  You've hit your 5-hour limit · resets 3:10pm (Asia/Seoul)",
    '',
    RULE,
    '❯ ',
    RULE,
    '  ~/Dev/demo  main',
  ].join('\n');
  assert.equal(claudeLimitLine(mailWrapped), null);
  assert.equal(currentUsageLimit(mailWrapped), null);

  // 대조: ❯ 바로 아래라도 기호(⎿·⏺)가 있거나 빈 줄 뒤에 나온 한도 줄은 정상 탐지한다.
  const symbolAfterUser = [
    '❯ 이어서 진행해 주세요',
    "  ⎿  You've hit your 5-hour limit · resets 3:10pm (Asia/Seoul)",
    RULE,
    '❯ ',
    RULE,
  ].join('\n');
  assert.ok(currentUsageLimit(symbolAfterUser), '기호 있는 한도 줄은 정상 탐지');
  const blankAfterUser = [
    '❯ 이어서 진행해 주세요',
    '',
    "  You've hit your 5-hour limit · resets 3:10pm (Asia/Seoul)",
    RULE,
    '❯ ',
    RULE,
  ].join('\n');
  assert.ok(currentUsageLimit(blankAfterUser), '빈 줄 뒤 한도 줄은 정상 탐지');
});

test('2라운드 회귀(e154d62b-2·1f31c7c1-3): Claude 상세→바닥글 전환과 agy 카운트다운 단위 변동·재시작 뒤에도 감독 한도 경보 1건만 유지된다', async () => {
  // 1) Claude 상세 줄(0~4분) → 바닥글 2줄 짝(5~9분)
  const rClaude = await runSupervisorWatch({
    until: 10, judge: false,
    screens: {
      'qa-worker': () => NORMAL_IDLE,
      'qa-boss': m => (m < 5 ? SAMPLE_CONDUCTOR_TITLED : SAMPLE_FOOTER_ONLY),
      'qa-top': () => NORMAL_IDLE,
    },
  });
  const claudeAlerts = rClaude.records.filter(e => e.kind === 'alert' && e.alertKind === '한도' && e.role === 'qa-boss');
  assert.deepEqual(claudeAlerts.map(e => [e.minute, e.id, Boolean(e.resolved)]), [[0, 'supervisor-limit:kadan-qa-boss', false]]);
  assert.equal(rClaude.sent.filter(s => s.role === 'qa-top' && /한도 kadan-qa-boss/u.test(s.message)).length, 1);

  // 감시기 재시작 뒤 바닥글 꼴만 보여도 중복 발송·해소 없음
  const seedClaude = claudeAlerts.map(e => ({...e, t: stamp(0)}));
  const rClaudeRestart = await runSupervisorWatch({
    until: 4, judge: false, seed: seedClaude,
    screens: {'qa-worker': () => NORMAL_IDLE, 'qa-boss': () => SAMPLE_FOOTER_ONLY, 'qa-top': () => NORMAL_IDLE},
  });
  assert.deepEqual(rClaudeRestart.records.filter(e => e.kind === 'alert' && e.alertKind === '한도'), []);
  assert.deepEqual(rClaudeRestart.sent.filter(s => /한도/u.test(s.message)), []);

  // 2) agy 카운트다운 단위 변동(1h15m59s → 59m59s → 59m)
  const agyOf = left => [
    '─'.repeat(70),
    `⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in ${left}.`,
    'Error ID: agy-err-2026',
    '─'.repeat(70),
    '> ',
    '─'.repeat(70),
    '  ? for shortcuts',
  ].join('\n');
  const rAgy = await runSupervisorWatch({
    until: 9, judge: false, bossHarness: 'agy',
    screens: {
      'qa-worker': () => NORMAL_IDLE,
      'qa-boss': m => agyOf(m < 3 ? '1h15m59s' : m < 6 ? '59m59s' : '59m'),
      'qa-top': () => NORMAL_IDLE,
    },
  });
  const agyAlerts = rAgy.records.filter(e => e.kind === 'alert' && e.alertKind === '한도' && e.role === 'qa-boss');
  assert.deepEqual(agyAlerts.map(e => [e.minute, e.id, Boolean(e.resolved)]), [[0, 'supervisor-limit:kadan-qa-boss', false]]);
  assert.equal(rAgy.sent.filter(s => s.role === 'qa-top' && /한도 kadan-qa-boss/u.test(s.message)).length, 1);

  // 재시작 뒤 단위 바뀐 화면에서도 중복 없음
  const seedAgy = agyAlerts.map(e => ({...e, t: stamp(0)}));
  const rAgyRestart = await runSupervisorWatch({
    until: 3, judge: false, bossHarness: 'agy', seed: seedAgy,
    screens: {'qa-worker': () => NORMAL_IDLE, 'qa-boss': () => agyOf('12m'), 'qa-top': () => NORMAL_IDLE},
  });
  assert.deepEqual(rAgyRestart.records.filter(e => e.kind === 'alert' && e.alertKind === '한도'), []);
});

test('2라운드 회귀(1f31c7c1-4): 살아 있는 감독의 일시 화면 읽기 실패·PID 불일치에서는 열린 한도 경보를 이월하고, 정상 복귀·세션 사망 시 해소한다', async () => {
  // 1) 한도(0분) → 일시 화면 읽기 실패(1분) → PID 불일치(2분) → 한도(3분) → 정상 화면(4분)
  const rRecover = await runSupervisorWatch({
    until: 6, judge: false,
    list: (m, starts) => starts.map(s => ({session: s.session, pid: s.role === 'qa-boss' && m === 2 ? 999 : s.panePid})),
    screens: {
      'qa-worker': () => NORMAL_IDLE,
      'qa-boss': m => {
        if (m === 1) throw new Error('transient capture-pane failure');
        return m < 4 ? SAMPLE_CONDUCTOR_TITLED : NORMAL_IDLE;
      },
      'qa-top': () => NORMAL_IDLE,
    },
  });
  const bossLimits = rRecover.records.filter(e => e.kind === 'alert' && e.alertKind === '한도' && e.role === 'qa-boss');
  assert.deepEqual(bossLimits.map(e => [e.minute, Boolean(e.resolved)]), [[0, false], [4, true]], '읽기 실패·PID 불일치 중 해소/재발송 없고 정상 복귀(4분)에서만 해소');
  assert.deepEqual(rRecover.records.filter(e => e.kind === 'alert' && e.alertKind === '모름' && e.role === 'qa-boss'), [], '한도 이월 중 모름 경보 없음');
  assert.equal(rRecover.sent.filter(s => s.role === 'qa-top' && /한도 kadan-qa-boss/u.test(s.message)).length, 1);

  // 2) 한도(0분) → 세션 사망(alive: false, 2분) → 한도 해소 + 죽음 경보 발생
  const rDead = await runSupervisorWatch({
    until: 4, judge: false,
    list: (m, starts) => starts.filter(s => !(s.role === 'qa-boss' && m >= 2)).map(s => ({session: s.session, pid: s.panePid})),
    screens: {'qa-worker': () => NORMAL_IDLE, 'qa-boss': () => SAMPLE_CONDUCTOR_TITLED, 'qa-top': () => NORMAL_IDLE},
  });
  const deadLimits = rDead.records.filter(e => e.kind === 'alert' && e.alertKind === '한도' && e.role === 'qa-boss');
  assert.deepEqual(deadLimits.map(e => [e.minute, Boolean(e.resolved)]), [[0, false], [2, true]], '세션 사망 시 한도 해소');
  assert.ok(rDead.records.some(e => e.kind === 'alert' && e.alertKind === '죽음' && e.role === 'qa-boss' && e.minute === 2 && !e.resolved), '세션 사망 시 죽음 경보 발생');
});

test('2라운드 회귀(1f31c7c1-2·e154d62b-5): 관찰AI 실행 중 감독이 한도에 진입하면 즉시 abort되고 뒤늦은 미전달 오류가 감시AI오류로 열리지 않는다', async () => {
  let releaseObserver = () => {};
  const pendingObserver = new Promise(resolve => { releaseObserver = resolve; });
  let abortedAtMinute = null;
  let observerSignal = null;

  const r = await runSupervisorWatch({
    until: 67,
    screens: {
      'qa-worker': m => `✢ Crafting… (${m}m 10s · ↓ 1.2k tokens)\n\n${RULE}\n❯\u00a0\n${RULE}`,
      // 0~60분 정상 → 60분에 감독 관찰AI 시작 → 61분에 한도 진입 → 63분에 미전달 오류 결과 반환(abort 무시 가정)
      'qa-boss': m => {
        if (m === 63) releaseObserver({ok: false, verdict: '응답장애', reason: 'delivery-failed', deliveredRecipients: []});
        return m >= 61 ? SAMPLE_CONDUCTOR_TITLED : NORMAL_IDLE;
      },
      'qa-top': () => NORMAL_IDLE,
    },
    onAI: (args, minute) => {
      if (args.source === 'supervisor-health' && args.role === 'qa-boss' && minute === 60) {
        observerSignal = args.signal;
        args.signal?.addEventListener('abort', () => { abortedAtMinute = minute; }, {once: true});
        return pendingObserver;
      }
      return {ok: true};
    },
  });
  assert.ok(r.aiCalls.some(c => c.source === 'supervisor-health' && c.role === 'qa-boss' && c.minute === 60), '60분에 감독 관찰AI 시작');
  assert.equal(observerSignal?.aborted, true, '한도 진입 시 실행 중 activeAI.controller.abort() 호출');
  assert.ok(abortedAtMinute != null, 'abort 이벤트 수신');
  assert.deepEqual(r.records.filter(e => e.kind === 'alert' && e.alertKind === '감시AI오류' && e.role === 'qa-boss'), [], '뒤늦은 미전달 오류도 감시AI오류로 열리지 않음');
  const bossLimits = r.records.filter(e => e.kind === 'alert' && e.alertKind === '한도' && e.role === 'qa-boss' && !e.resolved);
  assert.equal(bossLimits.length, 1, '감독 한도 경보는 1건만 열림');

  // 2) 한도 진입 전에 이미 열려 있던 supervisor-health 감시AI오류도 한도 진입 시 억제(해소)된다.
  const preExistingFail = {
    kind: 'alert', id: 'ai-call:supervisor-health:qa-boss', alertKind: '감시AI오류',
    role: 'qa-boss', session: 'kadan-qa-boss', recipient: 'qa-top', delivered: true, t: stamp(0),
  };
  const rPre = await runSupervisorWatch({
    until: 3, judge: true, seed: [preExistingFail],
    screens: {'qa-worker': () => NORMAL_IDLE, 'qa-boss': () => SAMPLE_CONDUCTOR_TITLED, 'qa-top': () => NORMAL_IDLE},
  });
  assert.ok(
    rPre.records.some(e => e.kind === 'alert' && e.id === 'ai-call:supervisor-health:qa-boss' && e.resolved && e.minute === 0),
    '기존 supervisor-health 감시AI오류는 한도 진입 즉시 정리·해소됨',
  );
});

test('3라운드 회귀(1f31c7c1-4): 빈 문자열("")·공백 전용(" \\n") 일시 읽기 실패(1~2순회)에서 한도 경보를 이월하고 정상 복귀 시 해소한다', async () => {
  assert.equal(MAX_LIMIT_CARRY_CYCLES, 2);
  // 0분 한도 → 1분 빈 문자열("") → 2분 공백 전용(" \n  \n") → 3분 한도 → 4분 정상 화면
  const r = await runSupervisorWatch({
    until: 6, judge: false,
    screens: {
      'qa-worker': () => NORMAL_IDLE,
      'qa-boss': m => (m === 1 ? '' : m === 2 ? ' \n  \n' : m < 4 ? SAMPLE_CONDUCTOR_TITLED : NORMAL_IDLE),
      'qa-top': () => NORMAL_IDLE,
    },
  });
  const bossLimits = r.records.filter(e => e.kind === 'alert' && e.alertKind === '한도' && e.role === 'qa-boss');
  assert.deepEqual(bossLimits.map(e => [e.minute, Boolean(e.resolved)]), [[0, false], [4, true]], '빈 화면·공백 2순회는 이월, 정상 복귀(4분)에서만 해소');
  assert.equal(r.sent.filter(s => s.role === 'qa-top' && /한도 kadan-qa-boss/u.test(s.message)).length, 1);
  assert.deepEqual(r.records.filter(e => e.kind === 'alert' && e.alertKind === '모름' && e.role === 'qa-boss'), []);
});

test('3라운드 회귀(24676343-1): PID 불일치·읽기 실패가 연속 3순회 이상 지속되면 한도 경보를 해소하고 모름 경보로 전환한다', async () => {
  // 1) PID 불일치 지속: 0분 한도 → 1~2분 이월 유지 → 3분(연속 3순회) 한도 해소 + 모름 경보 열림
  const rPid = await runSupervisorWatch({
    until: 6, judge: false,
    list: (m, starts) => starts.map(s => ({session: s.session, pid: s.role === 'qa-boss' && m >= 1 ? 999 : s.panePid})),
    screens: {'qa-worker': () => NORMAL_IDLE, 'qa-boss': () => SAMPLE_CONDUCTOR_TITLED, 'qa-top': () => NORMAL_IDLE},
  });
  const pidLimits = rPid.records.filter(e => e.kind === 'alert' && e.alertKind === '한도' && e.role === 'qa-boss');
  assert.deepEqual(pidLimits.map(e => [e.minute, Boolean(e.resolved)]), [[0, false], [3, true]], '1~2분은 이월 유지, 3분(3순회 연속)에 한도 해소');
  const pidUnknown = rPid.records.filter(e => e.kind === 'alert' && e.alertKind === '모름' && e.role === 'qa-boss' && !e.resolved);
  assert.deepEqual(pidUnknown.map(e => [e.minute, e.id]), [[3, 'supervisor-health:kadan-qa-boss']], '3분에 supervisor-health 모름 경보로 전환');

  // 2) 화면 읽기 실패(예외) 지속: 0분 한도 → 1~2분 이월 유지 → 3분 한도 해소 + 모름 경보 전환
  const rErr = await runSupervisorWatch({
    until: 6, judge: false,
    screens: {
      'qa-worker': () => NORMAL_IDLE,
      'qa-boss': m => { if (m >= 1) throw new Error('persistent capture failure'); return SAMPLE_CONDUCTOR_TITLED; },
      'qa-top': () => NORMAL_IDLE,
    },
  });
  const errLimits = rErr.records.filter(e => e.kind === 'alert' && e.alertKind === '한도' && e.role === 'qa-boss');
  assert.deepEqual(errLimits.map(e => [e.minute, Boolean(e.resolved)]), [[0, false], [3, true]], '읽기 실패 3순회 연속 시 한도 해소');
  const errUnknown = rErr.records.filter(e => e.kind === 'alert' && e.alertKind === '모름' && e.role === 'qa-boss' && !e.resolved);
  assert.deepEqual(errUnknown.map(e => [e.minute, e.id]), [[3, 'supervisor-health:kadan-qa-boss']], '읽기 실패 3순회 연속 시 모름 경보 전환');

  // 3) 빈 화면("")·공백 전용(" \n") 3순회 지속 시 1~2분은 이월 유지, 3분에 한도 해소 + 모름 경보 전환(24676343-1)
  for (const [label, blank] of [['빈 문자열', ''], ['공백 전용', ' \n  \n']]) {
    const rEmpty = await runSupervisorWatch({
      until: 5, judge: false,
      screens: {'qa-worker': () => NORMAL_IDLE, 'qa-boss': m => (m >= 1 ? blank : SAMPLE_CONDUCTOR_TITLED), 'qa-top': () => NORMAL_IDLE},
    });
    const emptyLimits = rEmpty.records.filter(e => e.kind === 'alert' && e.alertKind === '한도' && e.role === 'qa-boss');
    assert.deepEqual(emptyLimits.map(e => [e.minute, Boolean(e.resolved)]), [[0, false], [3, true]], `${label} 3순회 연속 시 한도 해소`);
    const emptyUnknown = rEmpty.records.filter(e => e.kind === 'alert' && e.alertKind === '모름' && e.role === 'qa-boss' && !e.resolved);
    assert.deepEqual(emptyUnknown.map(e => [e.minute, e.id]), [[3, 'supervisor-health:kadan-qa-boss']], `${label} 3순회 연속 시 3분에 모름 경보 전환(1~2분 0건)`);
  }
});

test('3라운드 회귀(a22bc32e-1): 보류된 supervisor-health 보고가 있을 때 대상 감독이 이미 한도 화면이면 보류 보고를 취소하고 한도 경보만 발송한다', async () => {
  const runHeldCase = async ({bossScreen}) => {
    const repHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-held-sup-'));
    const parents = new Map([['qa-worker', 'qa-boss'], ['qa-boss', 'qa-top'], ['qa-top', '@user']]);
    const live = [
      {session: 'kadan-qa-worker', pid: 1},
      {session: 'kadan-qa-boss', pid: 2},
      {session: 'kadan-qa-top', pid: 3},
    ];
    const card = {id: 'exec-1', key: 'qa/exec-1', role: 'qa-worker', board: 'qa', status: 'assigned', workType: 'execution', activity: 'running', activityRole: 'qa-worker', activityAt: stamp(0), at: stamp(0)};
    const work = {key: 'qa/work-1', owner: 'qa-boss', status: 'open', board: 'qa', executions: [{key: 'qa/exec-1'}], at: stamp(0)};
    appendLedger({kind: 'start', role: 'qa-worker', session: 'kadan-qa-worker', panePid: 1, harness: 'claude', t: stamp(0)}, repHome);
    appendLedger({kind: 'start', role: 'qa-boss', session: 'kadan-qa-boss', panePid: 2, harness: 'claude', t: stamp(0)}, repHome);
    appendLedger({kind: 'start', role: 'qa-top', session: 'kadan-qa-top', panePid: 3, harness: 'claude', t: stamp(0)}, repHome);
    appendLedger({kind: 'send', role: 'qa-worker', session: 'kadan-qa-worker', taskId: 'exec-1', executionKey: 'qa/exec-1', workKey: 'qa/work-1', by: 'qa-boss', t: stamp(0)}, repHome);

    let holdFirst = true;
    const reportSent = [];
    const reports = new WatchReports({
      home: repHome,
      now: () => EPOCH + 60_000,
      readCards: () => [card],
      readWorks: () => [work],
      floor: {list: () => live},
      send: (role, message) => {
        if (holdFirst) {
          holdFirst = false;
          throw Object.assign(new Error('human active'), {code: 'KADAN_HUMAN_ACTIVE', delivery: 'not-sent'});
        }
        reportSent.push({role, message});
      },
    });
    const req = reports.request({source: 'supervisor-health', role: 'qa-boss', parents, routes: new Map(), superRole: 'qa-top'});
    const sub = reports.submit(req.requestId, '응답장애', '이전 순회 응답장애 보류 보고');
    assert.equal(sub.delivery, 'not-sent');
    const preRows = readLedger(repHome);
    assert.equal(preRows.findLast(e => e.kind === 'watch-ai-delivery' && e.requestId === req.requestId)?.held, true, '보고가 보류 상태로 기록됨');

    const r = await runSupervisorWatch({
      until: 2, judge: true, reports,
      extraEntries: preRows.filter(e => e.kind.startsWith('watch-ai-')),
      screens: {'qa-worker': () => NORMAL_IDLE, 'qa-boss': () => bossScreen, 'qa-top': () => NORMAL_IDLE},
    });
    const finalDelivery = readLedger(repHome).findLast(e => e.kind === 'watch-ai-delivery' && e.requestId === req.requestId);
    return {r, repHome, parents, reports, req, reportSent, finalDelivery};
  };

  // 1) 대상 감독이 이미 한도 화면이면: 보류된 과거 응답장애 보고는 취소·퇴역되고 한도 경보만 발송된다.
  const limited = await runHeldCase({bossScreen: SAMPLE_CONDUCTOR_TITLED});
  assert.equal(limited.reportSent.length, 0, '한도 중인 감독의 보류 보고는 재발송하지 않는다');
  assert.deepEqual([limited.finalDelivery?.held, limited.finalDelivery?.delivery], [false, 'cancelled']);
  assert.equal(limited.r.sent.filter(s => s.role === 'qa-top' && /한도 kadan-qa-boss/u.test(s.message)).length, 1, '한도 경보만 1회 발송');
  const retiredRows = readLedger(limited.repHome).filter(e => e.kind === 'watch-ai-retired' && e.requestId === limited.req.requestId);
  assert.equal(retiredRows.length, 1, '취소된 최신 보류 보고에 watch-ai-retired 1건 기록(29482fe9-1)');
  assert.equal(retiredRows[0].reason, 'suppressed-by-limit');
  assert.ok(
    readLedger(limited.repHome).some(e => e.kind === 'alert' && e.requestId === limited.req.requestId && e.resolved && e.resolution === 'suppressed-by-limit'),
    '대응 watch-ai alert 해소 기록 남김',
  );
  // 멱등성: 이미 취소된 뒤 retryHeld를 다시 불러도 watch-ai-retired가 중복 기록되지 않는다.
  limited.reports.retryHeld(readLedger(limited.repHome), limited.parents, {suppressedSupervisorSessions: new Set(['kadan-qa-boss'])});
  assert.equal(readLedger(limited.repHome).filter(e => e.kind === 'watch-ai-retired' && e.requestId === limited.req.requestId).length, 1);

  // 한도 해소 뒤 같은 책임에서 새 응답장애 보고를 제출하면 중복(notify:false)으로 누락되지 않고 상위에 정상 전달된다(29482fe9-1).
  const nextReq = limited.reports.request({source: 'supervisor-health', role: 'qa-boss', parents: limited.parents, routes: new Map(), superRole: 'qa-top'});
  const nextSub = limited.reports.submit(nextReq.requestId, '응답장애', '한도 해소 뒤 새로 관측된 응답장애');
  assert.deepEqual([nextSub.accepted, nextSub.notify, nextSub.delivery], [true, true, 'sent']);
  assert.equal(limited.reportSent.length, 1, '한도 해소 뒤 새 응답장애가 qa-top에 정상 전달됨');
  assert.equal(limited.reportSent[0].role, 'qa-top');

  // 2) 대조: 대상 감독이 정상 화면이면 보류된 보고가 정상 재발송된다.
  const normal = await runHeldCase({bossScreen: NORMAL_IDLE});
  assert.equal(normal.reportSent.length, 1, '정상 화면 감독은 보류 보고가 정상 재발송된다');
  assert.equal(normal.reportSent[0].role, 'qa-top');
  assert.equal(normal.finalDelivery?.delivery, 'sent');

  // 3) 보류 보고 A(notify:true, held) 뒤 같은 문제 재확인 B(notify:false)가 낀 상태에서 감독이 한도에 진입해도
  //    sameActiveBundle로 A가 취소·퇴역되어 한도 해소 뒤 새 응답장애 C가 notify:true로 정상 전달된다.
  const repHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-held-recheck-'));
  const parents = new Map([['qa-worker', 'qa-boss'], ['qa-boss', 'qa-top'], ['qa-top', '@user']]);
  const live = [{session: 'kadan-qa-worker', pid: 1}, {session: 'kadan-qa-boss', pid: 2}, {session: 'kadan-qa-top', pid: 3}];
  const card = {id: 'exec-1', key: 'qa/exec-1', role: 'qa-worker', board: 'qa', status: 'assigned', workType: 'execution', activity: 'running', activityRole: 'qa-worker', activityAt: stamp(0), at: stamp(0)};
  const work = {key: 'qa/work-1', owner: 'qa-boss', status: 'open', board: 'qa', executions: [{key: 'qa/exec-1'}], at: stamp(0)};
  appendLedger({kind: 'start', role: 'qa-worker', session: 'kadan-qa-worker', panePid: 1, harness: 'claude', t: stamp(0)}, repHome);
  appendLedger({kind: 'start', role: 'qa-boss', session: 'kadan-qa-boss', panePid: 2, harness: 'claude', t: stamp(0)}, repHome);
  appendLedger({kind: 'start', role: 'qa-top', session: 'kadan-qa-top', panePid: 3, harness: 'claude', t: stamp(0)}, repHome);
  appendLedger({kind: 'send', role: 'qa-worker', session: 'kadan-qa-worker', taskId: 'exec-1', executionKey: 'qa/exec-1', workKey: 'qa/work-1', by: 'qa-boss', t: stamp(0)}, repHome);
  let holdFirst = true;
  const recheckSent = [];
  const reports = new WatchReports({
    home: repHome, now: () => EPOCH + 60_000, readCards: () => [card], readWorks: () => [work], floor: {list: () => live},
    send: (role, message) => {
      if (holdFirst) { holdFirst = false; throw Object.assign(new Error('human active'), {code: 'KADAN_HUMAN_ACTIVE', delivery: 'not-sent'}); }
      recheckSent.push({role, message});
    },
  });
  // A: 최초 응답장애(notify:true, held)
  const reqA = reports.request({source: 'supervisor-health', role: 'qa-boss', parents, routes: new Map(), superRole: 'qa-top'});
  const subA = reports.submit(reqA.requestId, '응답장애', '최초 응답장애 A');
  assert.deepEqual([subA.accepted, subA.notify, subA.delivery], [true, true, 'not-sent']);
  // B: 같은 문제 재확인(notify:false)
  const reqB = reports.request({source: 'supervisor-health', role: 'qa-boss', parents, routes: new Map(), superRole: 'qa-top'});
  const subB = reports.submit(reqB.requestId, '응답장애', '같은 문제 재확인 B');
  assert.deepEqual([subB.accepted, subB.notify], [true, false]);
  // 한도 진입 → retryHeld가 A 취소 + watch-ai-retired 기록
  reports.retryHeld(readLedger(repHome), parents, {suppressedSupervisorSessions: new Set(['kadan-qa-boss'])});
  assert.equal(recheckSent.length, 0);
  const rowsAfter = readLedger(repHome);
  assert.equal(rowsAfter.findLast(e => e.kind === 'watch-ai-delivery' && e.requestId === reqA.requestId)?.delivery, 'cancelled');
  assert.equal(rowsAfter.filter(e => e.kind === 'watch-ai-retired' && e.requestId === reqA.requestId && e.reason === 'suppressed-by-limit').length, 1);
  // 한도 해소 뒤 새 응답장애 C → notify:true로 정상 전달
  const reqC = reports.request({source: 'supervisor-health', role: 'qa-boss', parents, routes: new Map(), superRole: 'qa-top'});
  const subC = reports.submit(reqC.requestId, '응답장애', '한도 해소 뒤 새 응답장애 C');
  assert.deepEqual([subC.accepted, subC.notify, subC.delivery], [true, true, 'sent']);
  assert.equal(recheckSent.length, 1);
  assert.equal(recheckSent[0].role, 'qa-top');
});

test('5라운드 회귀(e1f34a3b-1·24676343-1): 정상 감독의 1~2순회 일시 빈 화면은 모름 헛경보가 없고, 3순회 이상 지속 및 한도 이월 종료 직후(혼합 포함)에는 모름으로 전환·유지된다', async () => {
  // 1) 한도 없는 정상 감독에 1순회·2순회 일시 "" / " \n" → 모름 0건, 상위 수신 0통
  for (const [label, blankAt] of [['1순회 빈 화면', [3]], ['2순회 연속 빈·공백 화면', [3, 4]]]) {
    const r = await runSupervisorWatch({
      until: 7, judge: false,
      screens: {
        'qa-worker': () => NORMAL_IDLE,
        'qa-boss': m => (blankAt.includes(m) ? (m % 2 === 0 ? ' \n' : '') : NORMAL_IDLE),
        'qa-top': () => NORMAL_IDLE,
      },
    });
    assert.deepEqual(r.records.filter(e => e.kind === 'alert' && e.alertKind === '모름' && e.role === 'qa-boss'), [], `${label}: 모름 0건`);
    assert.deepEqual(r.sent.filter(s => s.role === 'qa-top'), [], `${label}: 상위 수신 0통`);
  }

  // 대조: 한도 없는 정상 감독에 1순회 읽기 예외(throw)는 기존처럼 즉시 모름 1건
  const rThrow = await runSupervisorWatch({
    until: 5, judge: false,
    screens: {
      'qa-worker': () => NORMAL_IDLE,
      'qa-boss': m => { if (m === 2) throw new Error('capture failed'); return NORMAL_IDLE; },
      'qa-top': () => NORMAL_IDLE,
    },
  });
  const throwUnknown = rThrow.records.filter(e => e.kind === 'alert' && e.alertKind === '모름' && e.role === 'qa-boss');
  assert.deepEqual(throwUnknown.map(e => [e.minute, Boolean(e.resolved)]), [[2, false], [3, true]], '1순회 읽기 예외는 즉시 모름 열리고 복귀 시 해소');

  // 2) 한도 없는 감독에 3순회 이상 연속 "" → 3순회(minute 4)에 모름 열림·5분 유지·6분 정상 복귀 시 해소
  const rLongBlank = await runSupervisorWatch({
    until: 8, judge: false,
    screens: {
      'qa-worker': () => NORMAL_IDLE,
      'qa-boss': m => (m >= 2 && m <= 5 ? '' : NORMAL_IDLE),
      'qa-top': () => NORMAL_IDLE,
    },
  });
  const longUnknown = rLongBlank.records.filter(e => e.kind === 'alert' && e.alertKind === '모름' && e.role === 'qa-boss');
  assert.deepEqual(longUnknown.map(e => [e.minute, Boolean(e.resolved)]), [[4, false], [6, true]], '연속 3순회(2·3·4분) 빈 화면 → 4분 모름 열림·5분 유지·6분 해소');

  // 3) 한도 감독에 혼합 미판독(1분 예외 → 2분 PID불일치 → 3~4분 "" → 5분 정상 복귀):
  //    1~2분 한도 이월 유지(모름 0), 3분 한도 해소 + 모름 즉시 열림, 4분 모름 유지(깜빡임 없음), 5분 모름 해소
  const rMixed = await runSupervisorWatch({
    until: 7, judge: false,
    list: (m, starts) => starts.map(s => ({session: s.session, pid: s.role === 'qa-boss' && m === 2 ? 999 : s.panePid})),
    screens: {
      'qa-worker': () => NORMAL_IDLE,
      'qa-boss': m => {
        if (m === 0) return SAMPLE_CONDUCTOR_TITLED;
        if (m === 1) throw new Error('transient capture failure');
        if (m === 2) return SAMPLE_CONDUCTOR_TITLED;
        if (m === 3 || m === 4) return '';
        return NORMAL_IDLE;
      },
      'qa-top': () => NORMAL_IDLE,
    },
  });
  const mixedLimits = rMixed.records.filter(e => e.kind === 'alert' && e.alertKind === '한도' && e.role === 'qa-boss');
  assert.deepEqual(mixedLimits.map(e => [e.minute, Boolean(e.resolved)]), [[0, false], [3, true]], '혼합 미판독 1~2분 이월, 3분 한도 해소');
  const mixedUnknown = rMixed.records.filter(e => e.kind === 'alert' && e.alertKind === '모름' && e.role === 'qa-boss');
  assert.deepEqual(mixedUnknown.map(e => [e.minute, Boolean(e.resolved)]), [[3, false], [5, true]], '3분 모름 즉시 열림·4분 유지·5분 정상 복귀 시 해소');
});

test('6라운드 회귀(2542118b-1·27eb947f-1): 비제외 hardUnreadable(예외·PID 불일치) 뒤 이어지는 빈 화면에서도 모름이 해제·재열림 없이 유지된다', async () => {
  // 1) 한도 없는 감독: 3분 예외 → 4~6분 "" → 7분 정상 ([3, false], [7, true], 상위 1통)
  const rNoLimit = await runSupervisorWatch({
    until: 9, judge: false,
    screens: {
      'qa-worker': () => NORMAL_IDLE,
      'qa-boss': m => {
        if (m === 3) throw new Error('capture failed');
        if (m >= 4 && m <= 6) return '';
        return NORMAL_IDLE;
      },
      'qa-top': () => NORMAL_IDLE,
    },
  });
  const noLimitUnknown = rNoLimit.records.filter(
    e => e.kind === 'alert' && e.alertKind === '모름' && e.role === 'qa-boss',
  );
  assert.deepEqual(
    noLimitUnknown.map(e => [e.minute, Boolean(e.resolved)]),
    [[3, false], [7, true]],
    '한도 없는 감독: 3분 예외 뒤 4~6분 빈 화면에서 모름 유지 후 7분 해소',
  );
  assert.equal(rNoLimit.sent.filter(s => s.role === 'qa-top').length, 1, '한도 없는 감독: 상위 통지 1통');

  // 2) 한도 감독(3순회 예외 및 3순회 PID 불일치 각각):
  //    0분 한도 → 1~2분 "" → 3분 예외/PID 불일치 → 4~6분 "" → 7분 정상
  for (const mode of ['exception', 'pid-mismatch']) {
    const rCarryEnd = await runSupervisorWatch({
      until: 9, judge: false,
      list: mode === 'pid-mismatch'
        ? (m, starts) => starts.map(s => ({session: s.session, pid: s.role === 'qa-boss' && m === 3 ? 999 : s.panePid}))
        : undefined,
      screens: {
        'qa-worker': () => NORMAL_IDLE,
        'qa-boss': m => {
          if (m === 0) return SAMPLE_CONDUCTOR_TITLED;
          if (m === 1 || m === 2) return '';
          if (m === 3) {
            if (mode === 'exception') throw new Error('capture failed at cycle 3');
            return SAMPLE_CONDUCTOR_TITLED;
          }
          if (m >= 4 && m <= 6) return '';
          return NORMAL_IDLE;
        },
        'qa-top': () => NORMAL_IDLE,
      },
    });
    const limits = rCarryEnd.records.filter(e => e.kind === 'alert' && e.alertKind === '한도' && e.role === 'qa-boss');
    assert.deepEqual(limits.map(e => [e.minute, Boolean(e.resolved)]), [[0, false], [3, true]], `${mode}: 한도 0분 열림·3분 해소`);
    const unknowns = rCarryEnd.records.filter(e => e.kind === 'alert' && e.alertKind === '모름' && e.role === 'qa-boss');
    assert.deepEqual(unknowns.map(e => [e.minute, Boolean(e.resolved)]), [[3, false], [7, true]], `${mode}: 3분 모름 열림·4~6분 유지·7분 해소`);
    assert.equal(rCarryEnd.sent.filter(s => s.role === 'qa-top').length, 2, `${mode}: 상위 통지 2통(한도 1 + 모름 1)`);
  }

  // 3) 한도 감독(이미 모름 열린 뒤 4분 예외 낀 경우):
  //    0분 한도 → 1~3분 "" → 4분 예외 → 5~6분 "" → 7분 정상
  const rAfterOpen = await runSupervisorWatch({
    until: 9, judge: false,
    screens: {
      'qa-worker': () => NORMAL_IDLE,
      'qa-boss': m => {
        if (m === 0) return SAMPLE_CONDUCTOR_TITLED;
        if (m >= 1 && m <= 3) return '';
        if (m === 4) throw new Error('capture failed after unknown open');
        if (m === 5 || m === 6) return '';
        return NORMAL_IDLE;
      },
      'qa-top': () => NORMAL_IDLE,
    },
  });
  const afterLimits = rAfterOpen.records.filter(e => e.kind === 'alert' && e.alertKind === '한도' && e.role === 'qa-boss');
  assert.deepEqual(afterLimits.map(e => [e.minute, Boolean(e.resolved)]), [[0, false], [3, true]], '이미 모름 열린 뒤 예외: 한도 0분 열림·3분 해소');
  const afterUnknown = rAfterOpen.records.filter(e => e.kind === 'alert' && e.alertKind === '모름' && e.role === 'qa-boss');
  assert.deepEqual(afterUnknown.map(e => [e.minute, Boolean(e.resolved)]), [[3, false], [7, true]], '이미 모름 열린 뒤 예외·빈 화면 연속에도 중간 해제 없이 7분 해소');
  assert.equal(rAfterOpen.sent.filter(s => s.role === 'qa-top').length, 2, '이미 모름 열린 뒤 예외: 상위 통지 2통(한도 1 + 모름 1)');
});

// ---- 검수 74a82ac8-1: 로그인 만료 줄이 같이 보여도 감독의 활성 한도 바닥글을 놓치지 않는다 ----
test('로그인 만료 줄 + 활성 한도 바닥글: 감독·슈퍼감독은 한도 1건, 작업자는 끊김 1건, stopped는 login이다', () => {
  const box = ['', RULE, '❯ ', RULE], footer = ['  ⚠ Usage limit reached · limit resets 4pm', '  Continuing automatically at 4pm · Esc to cancel'];
  const limits = (role, screen) => assessSupervisorLimits(new Set([`kadan-${role}`]),
    new Map([[`kadan-${role}`, {role, alive: true, pid: 1, expectedPid: 1, screen}]]));
  for (const mark of ['', '⏺', '●', '∷']) {
    const expired = mark ? `${mark} Login expired · Please run /login` : '';
    const screen = ['❯ 계속', '', expired, ...box, ...footer].join('\n');
    for (const role of ['qa-boss', 'qa-top'])
      assert.deepEqual(limits(role, screen).map(a => [a.kind, a.line]), [['한도', footer[0].trim()]], `${role} ${mark}`);
    assert.deepEqual([...screenDisconnects(screen).values()], [expired || footer[0].trim()], `작업자 ${mark}`);
    assert.equal(classifyScreen(screen)?.reason, mark ? 'login' : 'usage-limit', `stopped ${mark}`);
    if (!mark) continue;
    // 바닥글이 없거나 한도가 풀려 다시 일하는 화면은 감독 한도가 아니다.
    assert.deepEqual(limits('qa-boss', ['❯ 계속', '', expired, ...box].join('\n')), [], `바닥글 없음 ${mark}`);
    assert.deepEqual(limits('qa-boss', ['❯ 계속', '', expired, '', '✻ Cogitating… (12s · esc to interrupt)', ...box, ...footer].join('\n')), [], `일하는 중 ${mark}`);
  }
});
