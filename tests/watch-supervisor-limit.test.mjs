// 감독·슈퍼감독 사용 한도(Claude·Codex·agy) 결정식 판정, 놀고 있음·감독 관찰AI 억제, 재시작 중복 방지 및 실측 표본 회귀 시험.
// 공개 저장소 규칙에 맞춰 운영 역할명·이메일·경로는 가짜 값으로 치환한 고정 표본만 사용한다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {runWatch} from '../src/watch-runner.mjs';
import {
  STOP_PHRASES, SUPERVISOR_ERROR_PATTERN, currentStopPhrases, currentUsageLimit, phraseOfLine,
} from '../src/watch-stop-phrases.mjs';
import {isClaudeTitleRule, claudeLimitFooter} from '../src/claude-limit-line.mjs';
import {SupervisorHealth, SUPERVISOR_CHECK_MS, SUPERVISOR_ERROR_MS, assessSupervisorLimits} from '../src/watch-supervisor-health.mjs';
import {buildSupervisorScope} from '../src/watch-scope.mjs';
import {clockTime, formatAlertBody, seedAlertState} from '../src/watch-alert-body.mjs';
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
    codex: {spawn: 'codex --model {model}'},
    agy: {spawn: 'agy --model {model}'},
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
  bossHarness = 'claude', topHarness = 'claude', copy = null, onAI = null,
} = {}) {
  fs.writeFileSync(settingsPath(ledgerHome()), JSON.stringify(SETTINGS));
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
      list: () => starts.map(s => ({session: s.session, pid: s.panePid})),
      read: s => (screens[s.slice(6)] ?? (() => NORMAL_IDLE))(minute),
      alive: () => true,
    },
    readEntries: () => entries,
    readCards: () => [card],
    readWorks: () => [work],
    resume429: (r, msg) => resumes.push([minute, r, msg]),
    sendAlert: (r, msg) => sent.push({minute, role: r, message: msg}),
    sendNudge: (r, msg) => nudges.push({minute, role: r, message: msg}),
    accountCopy: copy,
    ...(judge ? {
      judgeCmd: 'fake', judgeCooldownMs: 60_000,
      ai: {
        reports: {retire: () => {}},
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
