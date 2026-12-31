import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {claudeLimitLine} from '../src/claude-limit-line.mjs';
import {accountSwitchDialog, accountCopyConfirm, choiceDialog, genericChoiceDialog, normalPromptAtEnd} from '../src/choice-dialog.mjs';
import {ChoiceDialogWatch} from '../src/watch-choice-dialog.mjs';
import {formatAlertBody} from '../src/watch-alert-body.mjs';
import {dedupAlerts} from '../src/watch.mjs';
import {HOLD_REASONS} from '../src/dashboard-band.mjs';
import {isNotificationHold} from '../src/notification-guard.mjs';
import * as S from './fixtures/choice-dialog-screens.mjs';

// 창 글자 읽기(KDN-TODO-552·080·1166). 가짜 화면·가짜 역할만 쓴다. 공통 조건: 카단이 스스로 넣는 키와 글은 늘지 않는다.
const RULE = '─'.repeat(60);
const FOOTER = ['  ~/example[main]', '  ⏵⏵ bypass permissions on (shift+tab to cycle)'];
const STOP = '⏺ Automatic continue stopped · your login changed or ended · send a prompt to continue';
const composer = (rule, input, body = ['⏺ 이전 답', '']) => [...body, rule, input, RULE, ...FOOTER].join('\n');

// ---- KDN-TODO-552: 코드 울타리의 짝 ----
const BLOCKS = {
  '네 개짜리 md 블록 안의 세 개짜리 줄': ['⏺ 예시입니다:', '', '````md', '```', '본문', '````', ''],
  '물결 md 블록 안의 세 개짜리 줄': ['⏺ 예시입니다:', '', '~~~md', '```', '본문', '~~~', ''],
  '잘린 닫는 줄 뒤 새 text 블록': ['앞이 잘린 코드', '```', '이어진 설명', '```text', '본문', '```', ''],
};
const under = (lines, dialog) => [...lines, dialog].join('\n');

// 한 역할을 감시기에 cycles번 보인다. 키는 실제로 누르지 않고 이름만 모은다.
async function watchRole(screens, {profile = 'claude'} = {}) {
  const keys = [], records = [], ticks = [];
  let screen = screens[0];
  const watch = new ChoiceDialogWatch({home: process.env.KADAN_HOME, sleep: async () => {}, record: e => records.push(e),
    copy: {read: () => screen, paneLive: () => true, key: (_role, name, _pid, verify) => { verify?.(); keys.push(name); }}});
  for (screen of screens) {
    const observations = new Map([['kadan-qa-a', {role: 'qa-a', harness: profile, alive: true, pid: 7, screen}]]);
    ticks.push(await watch.tick({observations, elapsedMs: 60_000, intervalMs: 60_000}));
  }
  return {keys, records, ticks};
}

test('552 다른 울타리 줄이 든 블록 뒤의 실제 창을 알아본다', () => {
  for (const [name, lines] of Object.entries(BLOCKS)) {
    assert.equal(choiceDialog(under(lines, S.accountDialog()))?.kind, 'account', name);
    assert.ok(accountCopyConfirm(under(lines, S.copyConfirm())), name);
    assert.ok(genericChoiceDialog(under(lines, S.genericDialog())), name);
  }
});

test('552 새로 알아본 계정 창은 알리기만 하고 키를 누르지 않는다', async () => {
  for (const [name, lines] of Object.entries(BLOCKS)) {
    const screen = under(lines, S.accountDialog());
    assert.equal(accountSwitchDialog(screen).strict, false, name);
    assert.equal(accountCopyConfirm(under(lines, S.copyConfirm())).strict, false, name);
    const {keys, records, ticks} = await watchRole([screen, screen, screen]);
    assert.deepEqual([keys, records], [[], []], name);
    for (const tick of ticks) assert.deepEqual(tick.alerts.map(a => a.dialog), ['account', 'account-user'], name);
    assert.match(formatAlertBody(ticks[0].alerts[0]), /자동 선택 안 함: 위쪽 글의 코드 블록이 끝났는지 확실하지 않음/u, name);
  }
  // 대조: 짝이 맞는 블록 뒤의 창은 전처럼 누른다.
  const plain = await watchRole([under(['⏺ 예시입니다:', '', '```text', '본문', '```', ''], S.accountDialog())]);
  assert.ok(plain.keys.length > 0);
});

test('552 새로 알아본 창은 같은 계정 쌍을 다시 누르는 근거(창 없음을 본 시각)를 남기지 않는다', () => {
  const idle = composer(RULE, '❯ '), half = S.accountDialog().split('\n').slice(0, 2).join('\n');
  const seen = screen => ({role: 'qa-a', pid: 7, alive: true, screen});
  for (const [name, lines] of Object.entries(BLOCKS)) {
    for (const dialog of [S.accountDialog(), S.copyConfirm(), half]) {
      const watch = new ChoiceDialogWatch(), screen = under(lines, dialog);
      watch.trackWindow('kadan-qa-a', seen(idle), choiceDialog(idle), 1);
      assert.equal(watch.windows.get('kadan-qa-a').clearedAt, 1);
      assert.equal(choiceDialog(screen).fenceUnsure, true, name);
      watch.trackWindow('kadan-qa-a', seen(screen), choiceDialog(screen), 2);
      assert.equal(watch.windows.has('kadan-qa-a'), false, name);
    }
  }
});

test('552 아직 닫히지 않은 블록 안의 창 인용은 여전히 창이 아니다', () => {
  for (const lines of [['⏺ 예시입니다:', '', '````md', '```', '본문', '```'], ['⏺ 예시입니다:', '', '~~~md', '```'].concat('본문', '```'),
    ['⏺ 예시입니다:', '', '```text']]) {
    for (const dialog of [S.accountDialog(), S.copyConfirm(), S.genericDialog()])
      assert.equal(choiceDialog(under(lines, dialog)), null, lines.join('/'));
  }
});

test('552 한도 줄을 읽는 글 넣기 경로는 그대로다', () => {
  const stopped = lines => claudeLimitLine(composer(RULE, '❯ ', [...lines, '✻ Baked for 9s', '', STOP, '']));
  assert.ok(stopped(['⏺ 이전 답', '']), '대조: 블록이 없으면 멈춤 줄로 읽는다');
  for (const [name, lines] of Object.entries(BLOCKS)) assert.equal(stopped(lines), null, name);
});

// ---- KDN-TODO-080: 사람이 고르는 중인 확인 창 ----
const WAITING = /사람이 고르는 중으로 보임/u, UNKNOWN = /모양을 확인하지 못함/u;
test('080 온전한 확인 창은 사람이 고르는 중으로, 덜 그려진 창은 전처럼 모양 모름으로 알린다', async () => {
  for (const [name, screen, expected] of [
    ['복사 확인', S.copyConfirm(), WAITING], ['계속 확인', S.rememberConfirm(), WAITING],
    ['제목만', S.copyConfirm().split('\n').slice(0, 2).join('\n'), UNKNOWN],
    ['선택지 셋', S.copyConfirm({options: ['Continue', 'Go Back', 'Cancel']}), UNKNOWN],
    ['모르는 줄', S.copyConfirm().replace('  ❯ Go Back', '  ❯ Go Back\n  모르는 줄'), UNKNOWN],
  ]) {
    const {keys, records, ticks} = await watchRole([screen]);
    assert.deepEqual([keys, records], [[], []], name);
    assert.deepEqual(ticks[0].alerts.map(a => a.dialog), ['account', 'account-user'], name);
    for (const alert of ticks[0].alerts) {
      const body = formatAlertBody(alert);
      assert.match(body, expected, `${name} ${alert.dialog}`);
      assert.doesNotMatch(body, expected === WAITING ? UNKNOWN : WAITING, `${name} ${alert.dialog}`);
    }
  }
});

test('080 덜 그려진 창이 온전해져 이유만 바뀌면 다시 알리지 않는다', async () => {
  const half = S.copyConfirm().split('\n').slice(0, 2).join('\n');
  const {ticks} = await watchRole([half, S.copyConfirm(), S.copyConfirm()]);
  const user = tick => tick.alerts.filter(a => a.dialog === 'account-user');
  assert.notDeepEqual(user(ticks[0])[0].dialogReasons, user(ticks[1])[0].dialogReasons);
  assert.deepEqual(dedupAlerts(user(ticks[0]), user(ticks[1])).notify, []);
  assert.deepEqual(dedupAlerts(ticks[1].alerts, ticks[2].alerts).notify, []);
});

// ---- KDN-TODO-1166: herdr 승인 대기 문구 ----
test('1166 승인 대기로 밀린 알림은 곧 넣는다고 말하지 않고, 일하는 중은 전과 같다', () => {
  const body = holdCode => formatAlertBody({kind: '알림밀림', role: 'qa-a', holdCount: 3, holdCode, heldSince: 'T'});
  assert.match(body('KADAN_HERDR_BLOCKED'), /그 창이 승인 대기에 멈춰 있어 답할 때까지 넣지 않음\)$/u);
  assert.doesNotMatch(body('KADAN_HERDR_BLOCKED'), /입력 보호 없이 넣음/u);
  assert.match(body('KADAN_HERDR_NOT_READY'), /5번 밀린 다음 시도에 입력 보호 없이 넣음/u);
  assert.equal(HOLD_REASONS.KADAN_HERDR_BLOCKED, '승인 대기 화면에서 사람 답을 기다리는 중');
  assert.equal(isNotificationHold({delivery: 'not-sent', code: 'KADAN_HERDR_BLOCKED'}), true);
});

// ---- KDN-TODO-509: 고치지 않은 까닭 ----
test('509 여는 울타리가 화면 위로 밀린 인용은 실제 접힌 도구 출력과 글자가 같아 입력창으로 읽지 않는다', () => {
  const folded = ['⏺ Bash(cat notes.md)', '  ⎿  # 메모', '     ```text', '     … +12 lines (ctrl+o to expand)', '', RULE, '❯ ', RULE, ...FOOTER];
  const quoted = ['⏺ 화면 예시입니다:', '', '```', ...folded];
  assert.equal(quoted.slice(-folded.length).join('\n'), folded.join('\n'));
  assert.equal(normalPromptAtEnd(quoted.join('\n')), false);
  assert.equal(normalPromptAtEnd(folded.join('\n')), false);
});
