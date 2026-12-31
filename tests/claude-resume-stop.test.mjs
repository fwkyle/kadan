import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {assessRoles, screenDisconnects, disconnectKind} from '../src/watch.mjs';
import {changeDigest} from '../src/watch-roles.mjs';
import {assessWaitingStops} from '../src/watch-waiting-stop.mjs';
import {formatAlertBody, recordAlert} from '../src/watch-alert-body.mjs';
import {STOP_PHRASES, WORKER_PHRASES, WORKER_SIGNATURES, SUPERVISOR_ERROR_PATTERN, currentUsageLimit, phraseOfLine, anyStopWordInBottom, resumeHint} from '../src/watch-stop-phrases.mjs';
import {claudeLimitLine} from '../src/claude-limit-line.mjs';
import {classifyScreen} from '../src/watch-stopped-judge.mjs';
import {autoContinueStop, AutoContinueResume} from '../src/watch-auto-continue-resume.mjs';
import {buildPreview, claudeLimitMatch, previewRow} from '../src/claude-refresh.mjs';
import {inputReady, runNudge} from '../src/claude-nudge.mjs';
import {nudgeWakes} from '../src/watch-status-line.mjs';

// "기대 결과 표"를 한 줄씩 고정한다(발령 카드의 표 11행). 화면은 모두 합성이다: 문구와 줄 순서는 실측 화면에서 가져오고
// 바닥글·경로·역할 이름은 가짜 값이다. 실측 화면: `⏺ Automatic continue stopped · your login changed or ended · send a prompt to continue`
// 가 `⏺ Usage limit reached · set to continue automatically at 2:30pm` 배너·턴 끝 줄 아래, 빈 입력창(`❯` + U+00A0) 위에 남았다.
// 로그인 시간 초과 화면은 실측 화면을 찾지 못해 재구성했다: 문구는 TODO 원문(`Login reached its time limit · Please run /login` +
// `Once fixed, resend your message`)이고 줄 모양은 같은 계열의 실측 `⏺ Login expired · Please run /login`(응답 줄 + 턴 끝 줄 + 빈 입력창)을 따랐다.
const RULE = '─'.repeat(40);
const FOOTER = [
  "  ⚠ Usage limit reached · limit resets 2:30pm · clau.de/wrap-up · /usage-credits to keep using Claude Code",
  '  ~/Dev/demo[main]', '  Opus 5.5 | effort:high | 3h 6m left | ctx:25%', '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
].join('\n');
const composer = (typed = ' ') => `${RULE}\n❯${typed}\n${RULE}\n${FOOTER}\n`;
const BANNER = '⏺ Usage limit reached · set to continue automatically at 2:30pm';
const BANNER_CONTINUING = '⏺ Usage limit reached · continuing automatically at 2:30pm';
const DONE = '✻ Cogitated for 25m 25s · done 11:37 AM';
const STOP_AUTO = '⏺ Automatic continue stopped · your login changed or ended · send a prompt to continue';
const STOP_LOGIN = '⏺ Login reached its time limit · Please run /login\n  Once fixed, resend your message';
const TOOL = '⏺ Bash(npm test)\n  ⎿  12 passed\n';
const screen = (...parts) => `${parts.join('\n')}\n`;

const INCIDENT = screen(TOOL, BANNER, '', DONE, '', STOP_AUTO, '', composer());
const LOGIN = screen(TOOL, '', STOP_LOGIN, '', '✻ Churned for 1m 41s · done 12:07 AM', '', composer());
const BANNER_ONLY = screen(TOOL, BANNER, '', composer());
const BANNER_CONTINUING_ONLY = screen(TOOL, BANNER_CONTINUING, '', composer());
const BANNER_THEN_STOP = screen(TOOL, BANNER, '', STOP_AUTO, '', composer());
const STOP_SCREENS = {incident: INCIDENT, login: LOGIN, 'banner-then-stop': BANNER_THEN_STOP};

const ROLE = 'qa-worker', SESSION = `kadan-${ROLE}`;
const observe = text => new Map([[SESSION, {role: ROLE, alive: true, pid: 1, expectedPid: 1, screen: text, digest: changeDigest(text)}]]);
const alertsOf = text => assessRoles(new Map(), observe(text), 60_000, 60_000, 20).alerts;
const stopAlerts = text => alertsOf(text).filter(a => a.kind === '끊김');

// refresh 미리보기용 가짜 바닥(읽기만 한다).
function floorOf(text, role = 'qa-target') {
  const entries = [{kind: 'start', floor: 'tmux', role, session: `kadan-${role}`, cmd: 'claude --model claude-haiku-5-5', panePid: '100', roleProfile: 'worker'}];
  const floor = {name: 'tmux', list: () => [{session: `kadan-${role}`, alive: true}], alive: () => true, pid: () => '100', read: () => text};
  return {entries, floor, role};
}
const previewOf = text => { const w = floorOf(text); return buildPreview({entries: w.entries, floor: w.floor, pendingCards: () => [], self: 'me', select: 'limit'})[0]; };

// 대기 표시 실행 한 건.
const waitingEntry = {session: SESSION, role: ROLE, taskId: 'qa-task', executionKey: 'qa/qa-task', by: 'qa-boss',
  card: {activity: 'waiting', activityAt: '2026-11-23T01:00:00Z', at: '2026-11-23T01:00:00Z', noteKind: 'progress', note: '한도 풀리기 대기'}};
const waitingAlerts = text => assessWaitingStops([waitingEntry], observe(text));

test('표 1행: 자동 계속 멈춤 화면(❯ 뒤 U+00A0)은 작업자 정지 경보(끊김, 직속 감독 행동)이고 refresh 미리보기 대상이다', () => {
  const found = screenDisconnects(INCIDENT);
  assert.equal(found.size, 1);
  const line = [...found.values()][0];
  assert.equal(line, STOP_AUTO);
  assert.equal(disconnectKind(line), '끊김');
  const phrase = phraseOfLine(line);
  assert.deepEqual({kind: phrase.kind, action: phrase.action, scope: phrase.scope}, {kind: '끊김', action: 'alert-supervisor', scope: ['worker']});
  const alerts = stopAlerts(INCIDENT);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].role, ROLE);
  assert.equal(alerts[0].line, STOP_AUTO);
  const row = previewOf(INCIDENT);
  assert.equal(row.verdict, 'target');
  assert.match(row.screenTail.join('\n'), /Automatic continue stopped/u);
});

test('표 1행: 경보 본문은 입력 한 번이면 이어간다고 안내하고 한도 교대 안내는 붙이지 않는다(자동 전송 없음)', () => {
  const [alert] = stopAlerts(INCIDENT);
  const body = formatAlertBody(alert);
  assert.match(body, /끊김 kadan-qa-worker \(⏺ Automatic continue stopped/u);
  assert.match(body, /kadan claude refresh --nudge --role qa-worker/u);
  assert.doesNotMatch(body, /교대|fallback|실행기 교체/u);
  assert.equal(alert.fallbackLine, undefined);
});

test('표 2행: 같은 화면에서 작업자 카드가 waiting이면 대기중정지 경보', () => {
  const alerts = waitingAlerts(INCIDENT);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].kind, '대기중정지');
  assert.equal(alerts[0].line, STOP_AUTO);
  assert.match(formatAlertBody(alerts[0]), /kadan claude refresh --nudge --role qa-worker/u);
  // 같은 화면이면 같은 경보 id라 기존 중복 막기가 한 번만 알린다.
  assert.equal(waitingAlerts(INCIDENT)[0].id, alerts[0].id);
});

test('표 3행: 로그인 시간 초과 화면은 위 두 줄(작업자 경보·대기중정지·refresh 대상)과 같다', () => {
  const found = screenDisconnects(LOGIN);
  assert.equal(found.size, 1);
  assert.equal(disconnectKind([...found.values()][0]), '끊김');
  assert.equal(stopAlerts(LOGIN).length, 1);
  assert.match(stopAlerts(LOGIN)[0].line, /^⏺ Login reached its time limit · Please run \/login$/u);
  assert.equal(waitingAlerts(LOGIN).length, 1);
  assert.equal(waitingAlerts(LOGIN)[0].kind, '대기중정지');
  assert.equal(previewOf(LOGIN).verdict, 'target');
});

test('표 4·5행: 자동 재개 배너만 있는 화면은 main과 같다(경보 없음, refresh는 배너를 한도로 보는 기존 판정)', () => {
  for (const [name, text] of Object.entries({banner: BANNER_ONLY, continuing: BANNER_CONTINUING_ONLY})) {
    assert.equal(screenDisconnects(text).size, 0, name);
    assert.equal(stopAlerts(text).length, 0, name);
    assert.equal(waitingAlerts(text).length, 0, name);
    assert.equal(previewOf(text).verdict, 'target', name);
    assert.equal(previewOf(text).reason, '한도로 보임(규칙)', name);
    assert.equal(anyStopWordInBottom(text), false, name);
  }
});

test('표 6행: 배너 + 그 아래 새 정지 줄 + 빈 입력창은 새 줄이 이겨 경보(턴 끝 줄이 끼어도 같다)', () => {
  for (const [name, text] of Object.entries(STOP_SCREENS)) {
    assert.equal(screenDisconnects(text).size, 1, name);
    assert.equal(stopAlerts(text).length, 1, name);
    assert.equal(waitingAlerts(text).length, 1, name);
    assert.equal(previewOf(text).verdict, 'target', name);
  }
  // 배너 줄이 한도 줄로 읽히는 refresh에서도 대상 줄은 입력창 바로 위의 새 줄이다.
  assert.match(previewOf(BANNER_THEN_STOP).screenTail.at(-1), /Automatic continue stopped/u);
});

test('표 7행: 응답 문장 중간·`>` 인용·우편 본문·지난 도구 출력·코드 울타리·뒤에 이어진 응답 속 새 문구는 경보 없음', () => {
  const MAIL = ['[감시sh] 미확인 우편 1건 (작업자에게)', `  미리보기: ${STOP_AUTO.slice(2)}`, '이 안내는 새 지시가 아니며 우편 내용과 별개입니다.'].join('\n');
  const negatives = {
    prose_mid: screen('⏺ 로그에 "Automatic continue stopped · your login changed or ended" 가 찍혔습니다.', '', DONE, '', composer()),
    prose_login: screen('⏺ 오류 줄은 Login reached its time limit · Please run /login 입니다.', '', composer()),
    quote: screen(TOOL, '⏺ 우편 인용:', '  > Automatic continue stopped · your login changed or ended · send a prompt to continue', '', composer()),
    tool_output: screen('⏺ Bash(rg "Automatic continue stopped" docs)', `  ⎿  ${STOP_AUTO.slice(2)}`, '', composer()),
    tool_output_old: screen('⏺ Bash(rg "Automatic continue stopped" docs)', `  ⎿  ${STOP_AUTO.slice(2)}`, '', '⏺ 문서에 있습니다.', '', DONE, '', composer()),
    mail_notice: screen(TOOL, MAIL, '', composer()),
    fenced: screen('⏺ 예:', '```text', STOP_AUTO, '```', '', composer()),
    later_response: screen(STOP_AUTO, '', DONE, '', '⏺ 이어서 하겠습니다.', '', composer()),
    no_symbol: screen(DONE, '', STOP_AUTO.slice(2), '', composer()),
  };
  for (const [name, text] of Object.entries(negatives)) {
    assert.equal(screenDisconnects(text).size, 0, name);
    assert.equal(stopAlerts(text).length, 0, name);
    assert.equal(waitingAlerts(text).length, 0, name);
  }
});

test('표 8행: 새 문구가 위에 있어도 그 아래에 일하는 표시(스피너·Running…)가 있으면 경보 없음', () => {
  const working = {
    spinner: screen(STOP_AUTO, '', '✻ Cogitating… (12s · esc to interrupt)', '', composer()),
    running: screen(STOP_AUTO, '', '⏺ Bash(sleep 60)', '  ⎿  Running… (12s)', '', composer()),
    // 2라운드(검수 changes): 정지 줄 아래에 호출 머리줄 없이 들여쓴 `⎿  Running…` 줄만 있고 빈 입력창이 오는 화면.
    // 훑기가 들여쓴 줄을 이어진 본문처럼 건너뛰어 예전 정지 줄을 현재 경보로 읽던 헛경보. main은 경보 0건이다.
    running_indented: screen(STOP_AUTO, '', '  ⎿  Running… (12s)', '', composer()),
    running_indented_tight: screen(STOP_AUTO, '  ⎿  Running… (12s)', '', composer()),
    running_indented_after_banner: screen(BANNER, '', DONE, '', STOP_AUTO, '', '  ⎿  Running… (12s)', '', composer()),
    running_indented_login: screen(STOP_LOGIN, '', '  ⎿  Running… (12s)', '', composer()),
  };
  for (const [name, text] of Object.entries(working)) {
    assert.equal(screenDisconnects(text).size, 0, name);
    assert.equal(stopAlerts(text).length, 0, name);
    assert.equal(waitingAlerts(text).length, 0, name);
    assert.notEqual(previewOf(text).verdict, 'target', name);
  }
});

// 가짜 바닥에서 `--nudge`를 한 번 돌린 결과와 보낸 글.
function run(text) {
  const w = floorOf(text);
  const sends = [];
  w.floor.send = (session, message) => { sends.push({session, message}); return {keyDelivery: 'sent', inputAcceptance: 'unconfirmed'}; };
  let clock = 0;
  const results = runNudge({entriesOf: () => w.entries, floor: w.floor, pendingCards: () => [], self: 'me', intervalSec: 2,
    sleep: ms => { clock += ms; }, now: () => clock, pressKey: () => assert.fail('Escape는 메뉴가 있을 때만'),
    send: ({floor, session, message}) => floor.send(session, message)});
  return {results, sends};
}

test('표 9행: 입력창에 보내지 않은 글자가 있으면 --nudge는 보내지 않고, 빈 입력창이면 한 번만 보내고 화면이 그대로여도 다시 보내지 않는다', () => {
  for (const [name, text] of Object.entries(STOP_SCREENS)) {
    const typed = text.replace('❯ ', '❯ 이 줄을 설명해 줘');
    const blocked = run(typed);
    assert.equal(blocked.sends.length, 0, name);
    assert.notEqual(blocked.results[0].outcome, 'nudged', name);
    const sent = run(text);
    assert.equal(sent.sends.length, 1, name);
    assert.equal(sent.results[0].sent, true, name);
    // 보낸 뒤 같은 화면이 그대로면 재시도하지 않고 그대로 한도(정지) 상태로 보고한다.
    assert.equal(sent.results[0].outcome, 'limited', name);
  }
});

test('표 10행: 감독 화면에 새 문구가 보여도 main과 같다(감독 오류 패턴에 들어가지 않는다)', () => {
  for (const text of Object.values(STOP_SCREENS)) assert.equal(SUPERVISOR_ERROR_PATTERN.test(text.split('\n').slice(-20).join('\n')), false);
  for (const id of ['claude-auto-continue-stopped', 'claude-login-timeout']) {
    const entry = STOP_PHRASES.find(p => p.id === id);
    assert.deepEqual([entry.kind, entry.action, entry.scope], ['끊김', 'alert-supervisor', ['worker']], id);
    assert.ok(WORKER_PHRASES.includes(entry), id);
  }
  assert.notEqual(phraseOfLine(STOP_AUTO)?.id, 'usage-limit');
});

test('표 11행: 표에 없는 문구로 waiting 중이면 main과 같다(대기중정지 없음)', () => {
  const unknown = screen(TOOL, BANNER, '', DONE, '', '⏺ Automatic continue paused · something else entirely', '', composer());
  assert.equal(waitingAlerts(unknown).length, 0);
  assert.equal(stopAlerts(unknown).length, 0);
});

test('새 정지 줄은 일하는 중 거부(넓은 검사)에 들어가지 않는다: 화면 아래에 보여도 정체 경로로 새지 않는다', () => {
  for (const text of Object.values(STOP_SCREENS)) assert.equal(anyStopWordInBottom(text), false);
  assert.equal(previewRow({...floorOf(INCIDENT), pendingCards: () => [], session: 'kadan-qa-target', self: 'me', select: 'limit'}).verdict, 'target');
});

// ---- KDN-TODO-1139: 인용된 `⏺`·`●` 멈춤 문구는 경보도 `--nudge`도 자동 재개도 아니다 ----
const MAIL_TOP = ['⏺ 대기 중이다.', '', '❯ watch → qa-boss', '', '  [감시sh 12:18] 끊김 kadan-qa-worker'];
test('우편 미리보기·들여쓴 줄·접힌 입력 안의 멈춤 문구는 경보 0건, --nudge 전송 0건, 자동 재개 없음', () => {
  const phrases = {
    stopped: ['Automatic continue stopped · your login changed', ['Automatic continue', 'stopped · your login changed']],
    login: ['Login reached its time limit · Please run /login', ['Login reached its', 'time limit · Please run /login']],
  };
  for (const head of ['⏺', '●']) for (const [name, [line, [first, rest]]] of Object.entries(phrases)) {
    const quoted = {
      우편: [...MAIL_TOP, `  ${head} ${line}`, '  할 일: 확인하라.'],
      우편_접힘: [...MAIL_TOP, `  ${head} ${first}`, `    ${rest}`, '  할 일: 확인하라.'],
      들여쓴줄: [DONE, '', `  ${head} ${line}`],
      접힌입력: ['❯ 이 화면을 봐 줘', `${head} ${line}`],
      접힌입력_접힘: ['❯ 이 화면을 봐 줘', `${head} ${first}`, `  ${rest}`],
    };
    for (const [kind, rows] of Object.entries(quoted)) {
      const text = screen(...rows, '', composer()), label = `${head} ${name} ${kind}`;
      assert.equal(claudeLimitLine(text), null, label);
      assert.equal(screenDisconnects(text).size, 0, label);
      assert.equal(stopAlerts(text).length + waitingAlerts(text).length, 0, label);
      assert.equal(autoContinueStop(text), null, label);
      assert.notEqual(previewOf(text).verdict, 'target', label);
      assert.equal(run(text).sends.length, 0, label);
    }
    const real = screen('❯ 계속', '', `${head} ${line}`, '', composer());
    assert.equal(claudeLimitLine(real)?.line, `${head} ${line}`);
    assert.equal(stopAlerts(real).length, 1);
    assert.equal(run(real).sends.length, 1);
  }
});

test('한도 줄은 예전처럼 들여쓴 `⎿`·`⚠`·`✗`·`⏺` 머리표로도 읽는다', () => {
  for (const head of ['⎿ ', '⚠', '✗', '⏺']) {
    const text = screen('❯ 계속', '', `  ${head} You've hit your session limit · resets 3pm (Asia/Seoul)`, '', composer());
    assert.ok(claudeLimitLine(text), head);
    assert.ok(currentUsageLimit(text), head);
  }
});

// ---- KDN-TODO-1138: 자동 계속 취소 줄은 경보만 낸다 ----
// 2026-12-30 실측 줄(뒤 안내는 화면에서 잘려 있었다). 위쪽 줄 순서도 그 화면과 같다.
const CANCELLED = 'Automatic continue cancelled · Claude Code relaunched during the wait, so the task will not resume on its own when the usage limit resets';
const RELAUNCHED = head => screen("  ⎿  You've hit your Fable limit · resets 4pm (Asia/Seoul)", '     /usage-credits to finish what you’re working on.', '',
  `${head} Usage limit reached · set to continue automatically at 4pm`, '', '❯ /model', '  ⎿  Kept model as Fable 5.2', '', `${head} ${CANCELLED}`, '', composer());

test('자동 계속 취소 줄: 작업자·대기중정지 끊김 경보 1건이고 --nudge 안내·전송·자동 재개·미리보기 대상은 없다', () => {
  for (const head of ['∷', '⏺', '●', '◈']) {
    const screens = {
      실측: RELAUNCHED(head),
      배너아래: screen(TOOL, `${head} Usage limit reached · set to continue automatically at 4pm`, '', `${head} ${CANCELLED}`, '', composer()),
      접힘: screen('❯ 계속', '', `${head} Automatic continue`, '  cancelled · Claude Code relaunched', '  during the wait', '', composer()),
      두번: screen('❯ 계속', '', `${head} ${CANCELLED}`, '', `${head} ${CANCELLED}`, '', composer()),
    };
    for (const [name, text] of Object.entries(screens)) {
      const label = `${head} ${name}`, alerts = [...stopAlerts(text), ...waitingAlerts(text)];
      assert.deepEqual(alerts.map(a => a.kind), ['끊김', '대기중정지'], label);
      assert.match(formatAlertBody(alerts[0]), /^끊김 kadan-qa-worker \(\S Automatic continue cancelled · /u, label);
      assert.match(formatAlertBody(alerts[1]), /^대기 표시 중 오류 화면으로 멈춤 kadan-qa-worker .*Automatic continue cancelled/u, label);
      for (const alert of alerts) assert.doesNotMatch(formatAlertBody(alert), /--nudge|이어감|교대/u, label);
      assert.equal(claudeLimitLine(text), null, label);
      assert.equal(autoContinueStop(text), null, label);
      assert.notEqual(previewOf(text).verdict, 'target', label);
      assert.equal(run(text).sends.length, 0, label);
    }
  }
});

// 메뉴를 닫으면(Escape) 빈 입력창이 나오는 가짜 바닥. 누른 키와 보낸 글을 센다.
function runOnMenu(text) {
  const w = floorOf(text), keys = [], sends = [];
  let current = text, clock = 0;
  w.floor.read = () => current;
  runNudge({entriesOf: () => w.entries, floor: w.floor, pendingCards: () => [], self: 'me', intervalSec: 2,
    sleep: ms => { clock += ms; }, now: () => clock,
    pressKey: (session, key, options) => { options.beforeKey(); keys.push(key); current = screen(composer()); },
    send: ({message}) => { sends.push(message); return {keyDelivery: 'sent', inputAcceptance: 'unconfirmed'}; }});
  return [keys.length, sends.length];
}

// 메뉴 앞에서는 마지막 한 줄만 본다. 접힌 줄을 이어 읽으면 상세 줄 아래의 일반 글까지 한도로 읽어 메뉴를 닫고 글을 보낸다.
test('한도 메뉴 명령 위에서 접힌 상세 줄 아래에 일반 글이 붙으면 한도로 읽지 않고, Escape도 전송도 없다', () => {
  const real = JSON.parse(fs.readFileSync(new URL('./fixtures/claude-real-limit-menu.json', import.meta.url), 'utf8'));
  for (const key of ['threeOptions', 'fourOptions']) {
    const menu = real[key].slice(real[key].indexOf('❯ /rate-limit-options'));
    const prose = screen("  ⎿  You've hit", '     your weekly limit · resets 4pm', '     다음 일정은 5pm', '', menu);
    assert.equal(claudeLimitLine(prose), null, key);
    assert.equal(currentUsageLimit(prose), null, key);
    assert.deepEqual(runOnMenu(prose), [0, 0], key);
    assert.deepEqual(runOnMenu(screen("  ⎿  You've hit your weekly limit · resets 4pm", '', menu)), [1, 1], `${key}: 한 줄 상세는 그대로 깨운다`);
  }
});

test('자동 계속 취소 줄: 접힌 줄 바로 아래에 들여쓴 회전 표시가 붙으면 일하는 중이라 경보가 없다', () => {
  for (const head of ['∷', '⏺', '●', '◈']) {
    const fold = ['❯ 계속', '', `${head} Automatic continue`, '  cancelled · Claude Code relaunched during the wait'];
    assert.equal(stopAlerts(screen(...fold, '', composer())).length, 1, head);
    for (const mark of '✻✶✳✢✽') {
      const text = screen(...fold, `  ${mark} Baking… (4s)`, '', composer());
      assert.equal(stopAlerts(text).length + waitingAlerts(text).length, 0, `${head} ${mark}`);
    }
  }
});

test('자동 계속 취소 줄: 일하는 중이거나 남의 글이면 경보가 없다', () => {
  for (const head of ['∷', '⏺', '●']) {
    const line = `${head} ${CANCELLED}`;
    const quiet = {
      running: [line, '', '  ⎿  Running… (12s)'], running_tight: [line, '  ⎿  Running… (12s)'], spinner: [line, '', '✻ Cogitating… (12s · esc to interrupt)'],
      mail: [...MAIL_TOP, `  ${line}`, '  할 일: 확인하라.'], indented: [`  ${line}`], wrapped_input: ['❯ 이 화면을 봐 줘', line],
      tool_output: ['⏺ Bash(tail screen.log)', `  ⎿  ${line}`], fenced: ['⏺ 예:', '', '```', line, '```'],
      later_response: [line, '', '⏺ 이어서 했다.'], prose: [`⏺ 화면에 "${CANCELLED}" 줄이 있었다.`],
    };
    for (const [name, rows] of Object.entries(quiet)) {
      const text = screen(...rows, '', composer());
      assert.equal(stopAlerts(text).length + waitingAlerts(text).length, 0, `${head} ${name}`);
      assert.equal(run(text).sends.length, 0, `${head} ${name}`);
    }
  }
});

test('자동 계속 취소 줄: 감독 오류 낱말·일하는 중 거부에 들어가지 않고, 활성 한도 바닥글이 같이 보이면 예전처럼 한도 1건이다', () => {
  const text = RELAUNCHED('∷'), entry = STOP_PHRASES.find(p => p.id === 'claude-auto-continue-cancelled');
  assert.deepEqual([entry.kind, entry.action, entry.scope, entry.resume], ['끊김', 'alert-supervisor', ['worker', 'supervisor'], undefined]);
  assert.equal(SUPERVISOR_ERROR_PATTERN.test(text), false);
  assert.equal(new RegExp(WORKER_SIGNATURES.source, 'iu').test(`∷ ${CANCELLED}`), false);
  assert.equal(anyStopWordInBottom(text), false);
  const active = ['❯ 계속', '', `∷ ${CANCELLED}`, '', RULE, '❯ ', RULE, '  ⚠ Usage limit reached · limit resets 4pm', '  Continuing automatically at 4pm · Esc to cancel'].join('\n');
  assert.deepEqual([...screenDisconnects(active).values()], ['⚠ Usage limit reached · limit resets 4pm']);
});

// ---- KDN-TODO-489: 로그인 만료 줄은 로그인 시간 초과와 같은 종류의 멈춤이지만, 자동으로 글을 넣는 대상은 아니다 ----
const EXPIRED = 'Login expired · Please run /login';
const EXPIRED_HEADS = ['⏺', '●', '∷', '◈'];

test('로그인 만료 줄: 작업자·대기중정지 끊김 경보 1건, 멈춤 목록 사유는 login이고 --nudge 안내·전송·자동 재개·미리보기 대상은 없다', () => {
  for (const head of EXPIRED_HEADS) {
    const screens = {
      실측꼴: screen(TOOL, `${head} ${EXPIRED}`, '', '✻ Churned for 1m 41s · done 12:07 AM', '', composer()),
      입력아래: screen('❯ 계속', '', `${head} ${EXPIRED}`, '', composer()),
      접힘: screen('❯ 계속', '', `${head} Login expired · Please run`, '  /login', '', composer()),
      더좁게접힘: screen('❯ 계속', '', `${head} Login`, '  expired · Please', '  run /login', '', composer()),
      두번: screen('❯ 계속', '', `${head} ${EXPIRED}`, '', `${head} ${EXPIRED}`, '', composer()),
      취소줄아래: screen('❯ 계속', '', `${head} ${CANCELLED}`, '', `${head} ${EXPIRED}`, '', composer()),
    };
    for (const [name, text] of Object.entries(screens)) {
      const label = `${head} ${name}`, alerts = [...stopAlerts(text), ...waitingAlerts(text)];
      assert.deepEqual(alerts.map(a => a.kind), ['끊김', '대기중정지'], label);
      for (const alert of alerts) {
        // `∷` 줄은 첫 줄만으로 알아보므로 접히면 경보에 첫 줄만 실린다(로그인 시간 초과 줄과 같은 동작). 사유 판정은 아래처럼 이어 읽는다.
        assert.ok(`${head} ${EXPIRED}`.startsWith(alert.line) && alert.line.includes('Login expired'), label);
        assert.doesNotMatch(formatAlertBody(alert), /--nudge|이어감|교대/u, label);
      }
      assert.deepEqual(classifyScreen(text), {reason: 'login'}, label);
      assert.equal(claudeLimitLine(text), null, label);
      assert.equal(claudeLimitMatch(text), null, label);
      assert.equal(resumeHint(`${head} ${EXPIRED}`, ROLE), null, label);
      assert.equal(autoContinueStop(text), null, label);
      assert.notEqual(previewOf(text).verdict, 'target', label);
      assert.equal(run(text).sends.length, 0, label);
    }
  }
});

test('로그인 만료 줄: 감시기의 자동 재개(AutoContinueResume)가 아무것도 보내지 않는다. 자동 계속 멈춤 줄은 그대로 한 번 보낸다', () => {
  const tick = text => {
    const sent = [];
    const seen = {...observe(text).get(SESSION), harness: 'claude', startedAt: '2026-11-23T00:00:00Z'};
    new AutoContinueResume({sender: {hold: () => null, send: role => sent.push(role)}}).tick(
      {observations: new Map([[SESSION, seen]]), entries: [], now: Date.parse('2026-11-23T02:00:00Z')});
    return sent;
  };
  for (const head of EXPIRED_HEADS) assert.deepEqual(tick(screen('❯ 계속', '', `${head} ${EXPIRED}`, '', composer())), [], head);
  assert.deepEqual(tick(screen('❯ 계속', '', STOP_AUTO, '', composer())), [ROLE], '대조: 이 시험의 전송 길은 살아 있다');
});

test('로그인 만료 줄: 일하는 중이거나 남의 글·인용이면 경보도 멈춤 사유도 없다', () => {
  for (const head of ['∷', '⏺', '●']) {
    const line = `${head} ${EXPIRED}`;
    const quiet = {
      running: [line, '', '  ⎿  Running… (12s)'], running_tight: [line, '  ⎿  Running… (12s)'], spinner: [line, '', '✻ Cogitating… (12s · esc to interrupt)'],
      mail: [...MAIL_TOP, `  ${line}`, '  할 일: 확인하라.'], indented: [`  ${line}`], wrapped_input: ['❯ 이 화면을 봐 줘', line],
      tool_output: ['⏺ Bash(tail screen.log)', `  ⎿  ${line}`], fenced: ['⏺ 예:', '', '```', line, '```'],
      later_response: [line, '', '⏺ 로그인 뒤 이어서 했다.'], prose: [`⏺ 화면에 "${EXPIRED}" 줄이 있었다.`], after_login: [line, '', '❯ /login', '  ⎿  Login successful'],
      no_symbol: [EXPIRED],
    };
    for (const [name, rows] of Object.entries(quiet)) {
      const text = screen(...rows, '', composer());
      assert.equal(stopAlerts(text).length + waitingAlerts(text).length, 0, `${head} ${name}`);
      assert.equal(classifyScreen(text), null, `${head} ${name}`);
      assert.equal(run(text).sends.length, 0, `${head} ${name}`);
    }
  }
  // 응답 머리표로 시작하는 설명 글(구분자·`/login` 안내가 없음)은 AI 글이다.
  for (const prose of ['⏺ Login expired 문구를 판독기가 읽는다.', '⏺ Login expired · 이 줄을 설명합니다.', '● Login expired: 화면 끝 문구다'])
    assert.equal(stopAlerts(screen('❯ 계속', '', prose, '', composer())).length, 0, prose);
});

test('로그인 만료 줄: 목록 항목은 로그인 시간 초과와 같은 종류이고 넓은 낱말 검사(감독 오류·일하는 중 거부)에 들어가지 않는다', () => {
  const [expired, timeout] = ['claude-login-expired', 'claude-login-timeout'].map(id => STOP_PHRASES.find(p => p.id === id));
  for (const key of ['kind', 'action', 'scope', 'notice']) assert.deepEqual(expired[key], timeout[key], key);
  assert.deepEqual([expired.resume, timeout.resume], [undefined, true]);
  // 활성 한도 바닥글이 같이 보이면 로그인 시간 초과와 같이 새 줄이 이긴다(로그인하지 않으면 한도가 풀려도 이어지지 않는다). 전송은 0건이다.
  const footer = [RULE, '❯ ', RULE, '  ⚠ Usage limit reached · limit resets 4pm', '  Continuing automatically at 4pm · Esc to cancel'];
  for (const line of [EXPIRED, 'Login reached its time limit · Please run /login']) {
    const both = ['❯ 계속', '', `⏺ ${line}`, '', ...footer].join('\n');
    assert.deepEqual([...screenDisconnects(both).values()], [`⏺ ${line}`]);
    assert.equal(line === EXPIRED ? run(both).sends.length : 0, 0);
  }
  const text = screen(TOOL, `⏺ ${EXPIRED}`, '', composer());
  assert.equal(SUPERVISOR_ERROR_PATTERN.test(text), false);
  assert.equal(new RegExp(WORKER_SIGNATURES.source, 'iu').test(text), false);
  assert.equal(anyStopWordInBottom(text), false);
});

// ---- KDN-TODO-1157: 경보의 `--nudge` 안내는 실제 `--nudge`가 깨울 수 있는 화면에만 붙는다 ----
const mailThen = (body, stop) => screen('❯ qa-boss → qa-worker', '', ...body, '', stop, '', composer());
const foldedMail = (stop, fence = '  ```text') => mailThen([fence, '  result', '  … +106 lines'], stop);

for (const [name, stop] of Object.entries({'자동 계속 멈춤': STOP_AUTO, '로그인 시간 초과': STOP_LOGIN})) {
  test(`접힌 우편 아래 ${name}: 경보 1건, --nudge 안내 없음, --nudge 대상·전송 0건`, () => {
    for (const fence of ['  ```', '  ```text']) {
      const text = foldedMail(stop, fence);
      for (const alerts of [alertsOf(text), waitingAlerts(text)]) {
        assert.equal(alerts.length, 1, fence);
        assert.doesNotMatch(formatAlertBody(alerts[0]), /--nudge|이어감/u, fence);
        assert.match(formatAlertBody(alerts[0]), /Automatic continue stopped|Login reached its time limit/u);
      }
      assert.notEqual(previewOf(text).verdict, 'target');
      const {results, sends} = run(text);
      assert.deepEqual([results[0].outcome, sends.length], ['skipped', 0]);
    }
  });
}

test('--nudge 안내가 붙는 화면과 --nudge 미리보기 대상 화면이 같다', () => {
  const plain = {...STOP_SCREENS, '울타리 없음': mailThen(['  result', '  … +106 lines'], STOP_AUTO),
    '울타리가 닫힘': mailThen(['  ```text', '  result', '  ```'], STOP_AUTO)};
  const folded = {'접힌 우편': foldedMail(STOP_AUTO), '접힌 우편·로그인': foldedMail(STOP_LOGIN)};
  for (const [name, text] of Object.entries({...plain, ...folded})) {
    const target = previewOf(text).verdict === 'target';
    assert.equal(target, Object.hasOwn(plain, name), name);
    for (const alerts of [alertsOf(text), waitingAlerts(text)]) {
      assert.equal(alerts.length, 1, name);
      assert.equal(/--nudge --role qa-worker/u.test(formatAlertBody(alerts[0])), target, name);
    }
  }
});

test('--nudge가 보내기 직전에 거절하는 화면(메뉴 일부·빈 입력창 아님)에는 안내가 없고, 일반 화면은 안내와 전송이 각 1번이다', () => {
  const under = text => INCIDENT.replace(FOOTER, text);
  const cases = {'일반': [INCIDENT, 1], '로그인': [LOGIN, 1],
    '메뉴 일부': [under('  1. Stop and wait for limit to reset'), 0], '입력창 아래 다른 입력 줄': [under('  > placeholder'), 0]};
  for (const [name, [text, sent]] of Object.entries(cases)) {
    for (const alerts of [alertsOf(text), waitingAlerts(text)]) {
      assert.equal(alerts.length, 1, name);
      assert.equal(/--nudge --role/u.test(formatAlertBody(alerts[0])), sent === 1, name);
    }
    assert.equal(previewOf(text).verdict, 'target', name);
    assert.equal(run(text).sends.length, sent, name);
  }
});

// 안내 조건(watch-status-line.mjs)은 전송 쪽 모듈을 불러오지 않고 같은 검사를 한다. 두 판정이 갈리면 여기서 걸린다.
test('안내 조건은 실제 --nudge의 대상 판정과 보내기 직전 검사(inputReady)를 합친 것과 같다', () => {
  const texts = [...Object.values(STOP_SCREENS), BANNER_ONLY, BANNER_CONTINUING_ONLY, foldedMail(STOP_AUTO),
    foldedMail(STOP_LOGIN), screen(TOOL, '', composer()), INCIDENT.replace('❯ \n', '❯ 쓰는 중\n'),
    `${INCIDENT}\n✻ Working… (3s · esc to interrupt)\n`, '', null];
  for (const footer of ['', '  1. Stop and wait for limit to reset', '  > placeholder', '>', '❯ ']) {
    texts.push(...Object.values(STOP_SCREENS).map(text => text.replace(FOOTER, footer)));
  }
  const both = text => typeof text === 'string' && previewOf(text).verdict === 'target' && inputReady(text);
  const answers = texts.map(both);
  assert.deepEqual(texts.map(nudgeWakes), answers);
  assert.ok(answers.includes(true) && answers.includes(false));
});

test('화면을 못 읽은 순회에도 앞 순회의 안내 판정을 잇고, 원장 줄에는 새 칸이 없다', () => {
  for (const [text, hinted] of [[foldedMail(STOP_AUTO), false], [INCIDENT, true]]) {
    const first = assessRoles(new Map(), observe(text), 60_000, 60_000, 20);
    const blind = new Map([[SESSION, {role: ROLE, alive: true, pid: 1, expectedPid: 1, screen: null, digest: null}]]);
    const second = assessRoles(first.states, blind, 60_000, 60_000, 20);
    const [alert] = second.alerts.filter(a => a.kind === '끊김');
    assert.equal(alert.line, STOP_AUTO);
    assert.equal(/--nudge/u.test(formatAlertBody(alert)), hinted);
    const rows = [];
    for (const a of [first.alerts[0], waitingAlerts(text)[0]]) recordAlert(row => rows.push(row), a, 'qa-boss', true);
    for (const row of rows) {
      assert.deepEqual(Object.keys(row).filter(key => /nudge/iu.test(key)), []);
      assert.doesNotMatch(JSON.stringify(row), /nudge/iu);
    }
  }
});
