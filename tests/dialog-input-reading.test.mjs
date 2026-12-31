import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {claudeLimitLine} from '../src/claude-limit-line.mjs';
import {accountSwitchDialog, accountCopyConfirm, choiceDialog, genericChoiceDialog, normalPromptAtEnd} from '../src/choice-dialog.mjs';
import {ChoiceDialogWatch} from '../src/watch-choice-dialog.mjs';
import {autoCopyAccount} from '../src/account-copy.mjs';
import {attachWatchLedgerHandle} from '../src/watch-ledger-handle.mjs';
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

// 감시기가 처음 본 화면(observed)과 누르기 직전에 다시 읽은 화면(reread)이 다를 때. 키를 받으면 실제처럼 다음 화면으로 넘어간다.
async function observeThenReread(observed, reread, {prior = [], attempt = null} = {}) {
  const f = {keys: [], records: [], reads: 0, lookups: 0}, entries = [];
  const frames = [reread, S.copyConfirm({marked: 0}), `${RULE}\n❯ \n${RULE}`];
  attachWatchLedgerHandle(entries, {kind: () => { f.lookups++; return prior; }});
  const watch = new ChoiceDialogWatch({home: process.env.KADAN_HOME, sleep: async () => {}, writeSample: () => null,
    record: e => f.records.push(e.phase ?? e.result),
    copy: {read: () => { f.reads++; return frames[Math.min(f.keys.length, 2)]; }, paneLive: () => true,
      key: (_role, name, _pid, verify) => { verify?.(); f.keys.push(name); }}});
  if (attempt) watch.attempts.set('kadan-qa-a', {generation: ':7', outcome: attempt});
  const observations = new Map([['kadan-qa-a', {role: 'qa-a', harness: 'claude', alive: true, pid: 7, screen: observed}]]);
  const {alerts} = await watch.tick({observations, entries});
  return {...f, reasons: alerts.map(a => a.copy?.reason ?? a.dialogReasons?.['qa-a'])};
}
const titleOnly = S.accountDialog().split('\n').slice(0, 2).join('\n');

test('552 처음 본 화면이 불확실하면 다시 읽은 화면이 누를 수 있는 창이어도 읽기·조회·키가 모두 0이다', async () => {
  const clear = S.accountDialog({marked: 2});
  const accepted = [{kind: 'account-copy', session: 'kadan-qa-a', startedAt: null, pid: 7, result: 'accepted',
    from: '<다른 계정>', to: S.NOW, t: '2026-01-01T00:00:00.000Z'}];
  // tmux는 처음 볼 때 줄바꿈을 두고, 다시 읽을 때 접힌 줄을 합친다: 폭 끝의 글 뒤에 붙은 ```가 처음에만 한 줄로 보인다.
  const wrapped = ['````md', 'x'.repeat(120), '```', '````', ''], joined = ['````md', `${'x'.repeat(120)}\`\`\``, '````', ''];
  const cases = [['접힌 줄', under(wrapped, clear), under(joined, clear)]];
  for (const [name, lines] of Object.entries(BLOCKS)) {
    for (const dialog of [clear, S.copyConfirm(), S.rememberConfirm(), titleOnly]) cases.push([name, under(lines, dialog), clear]);
  }
  for (const [name, observed, reread] of cases) {
    assert.equal(choiceDialog(observed).fenceUnsure, true, name);
    assert.equal(accountSwitchDialog(reread).strict, true, name);
    for (const prior of [[], accepted]) {
      assert.deepEqual(await observeThenReread(observed, reread, {prior}),
        {keys: [], records: [], reads: 0, lookups: 0, reasons: ['fence-unsure', 'fence-unsure']}, name);
    }
  }
  const control = await observeThenReread(clear, clear);
  assert.deepEqual([control.keys, control.records], [['Enter', 'Enter'], ['attempt', 'accepted']], '대조: 확실한 창은 전처럼 누른다');
});

test('552 이미 시도한 세대의 불확실한 창은 메모리에 있는 앞 이유를 그대로 알린다', async () => {
  const lines = Object.values(BLOCKS)[0], pair = {from: S.STARTED, to: S.NOW, at: 1};
  for (const [attempt, reason] of [
    [{result: 'failed', reason: 'key-refused', ...pair}, 'key-refused'],
    [{result: 'accepted', reason: 'copied', ...pair}, 'already-attempted'],
    [{result: 'accepted', reason: 'copied', ...pair, from: '<다른 계정>'}, 'fence-unsure'],
  ]) {
    const seen = await observeThenReread(under(lines, S.accountDialog()), S.accountDialog(), {attempt});
    assert.deepEqual(seen, {keys: [], records: [], reads: 0, lookups: 0, reasons: [reason, reason]});
  }
});

test('552·080 불확실한 창은 직접 불러도 모두 fence-unsure이고, 확실한 창의 이유는 그대로다', async () => {
  const reasonOf = async screen => {
    const keys = [];
    const outcome = await autoCopyAccount({home: process.env.KADAN_HOME, sleep: async () => {}, read: () => screen,
      paneLive: () => true, key: name => keys.push(name)});
    assert.deepEqual([outcome.result, keys], ['unrecognized', []]);
    return outcome.reason;
  };
  for (const [name, lines] of Object.entries(BLOCKS)) {
    for (const dialog of [S.accountDialog(), S.copyConfirm(), S.rememberConfirm(), titleOnly])
      assert.equal(await reasonOf(under(lines, dialog)), 'fence-unsure', name);
  }
  for (const [screen, reason] of [[S.copyConfirm(), 'confirm-waiting'], [S.rememberConfirm(), 'confirm-waiting'],
    [S.copyConfirm().split('\n').slice(0, 2).join('\n'), 'shape-unknown'], [titleOnly, 'shape-unknown']])
    assert.equal(await reasonOf(screen), reason);
});

test('552 잘린 앞 블록의 닫는 줄 뒤에 아직 열린 블록 안의 창 인용은 창이 아니다', async () => {
  for (const open of ['````md', '~~~md']) {
    for (const dialog of [S.accountDialog(), S.copyConfirm(), S.genericDialog(), titleOnly]) {
      const screen = under(['```', '', open, '```', ''], dialog);
      assert.equal(choiceDialog(screen), null, open);
      assert.deepEqual((await watchRole([screen, screen])).ticks.map(tick => tick.alerts), [[], []], open);
    }
  }
});

// ---- KDN-TODO-1176: 울타리 줄이 짝수여도 짝을 맞추면 아직 열린 블록 ----
const STILL_OPEN = {
  '닫힌 js 뒤 열린 네 개짜리 md': ['```js', '본문', '```', '', '````md', '```', ''],
  '닫힌 js 뒤 열린 물결 md': ['```js', '본문', '```', '', '~~~md', '```', ''],
  '맨 울타리 뒤 열린 네 개짜리': ['```', '본문', '```', '', '````', '```', ''],
  '잘린 닫는 줄 뒤 열린 md 안의 블록': ['```', '', '````md', '```js', '```', ''],
};
const CLOSED = {
  '블록 없음': [], 'js': ['```js', '본문', '```', ''], '네 개짜리 md': ['````md', '본문', '````', ''],
  '물결 md': ['~~~md', '본문', '~~~', ''],
  '맨 울타리': ['```', '본문', '```', ''], '블록 둘': ['```js', '본문', '```', '', '````md', '본문', '````', ''],
  '네 개짜리 안의 온전한 블록': ['````md', '```js', '본문', '```', '````', ''],
};
test('1176 짝을 맞추면 아직 열린 블록 안의 창 인용은 알리기만 하고 읽기·조회·키가 모두 0이다', async () => {
  for (const [name, lines] of Object.entries(STILL_OPEN)) {
    assert.equal(accountSwitchDialog(under(lines, S.accountDialog())).strict, false, name);
    for (const confirm of [S.copyConfirm(), S.rememberConfirm()])
      assert.equal(accountCopyConfirm(under(lines, confirm)).strict, false, name);
    for (const dialog of [S.accountDialog({marked: 2}), S.copyConfirm(), S.rememberConfirm(), titleOnly]) {
      const screen = under(lines, dialog);
      assert.deepEqual([choiceDialog(screen).kind, choiceDialog(screen).fenceUnsure], ['account', true], name);
      assert.deepEqual(await observeThenReread(screen, S.accountDialog({marked: 2})),
        {keys: [], records: [], reads: 0, lookups: 0, reasons: ['fence-unsure', 'fence-unsure']}, name);
    }
  }
});
test('1176 위의 블록이 정상으로 닫힌 진짜 계정 창은 전처럼 자동으로 고른다', async () => {
  for (const [name, lines] of Object.entries(CLOSED)) {
    const screen = under(lines, S.accountDialog({marked: 2}));
    assert.deepEqual([accountSwitchDialog(screen).strict, choiceDialog(screen).fenceUnsure], [true, undefined], name);
    const seen = await observeThenReread(screen, screen);
    assert.deepEqual([seen.keys, seen.records], [['Enter', 'Enter'], ['attempt', 'accepted']], name);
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
