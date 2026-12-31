// 2라운드 재검수(중요 4) 뒤 정한 판정 원칙 A~D를 고정하는 시험. 재검수의 재현 사례와, 같은 종류를 한 칸씩 더 넓힌 사례를 함께 둔다.
//   A. 누름은 전체 일치만: 창 덩어리(제목 ~ 화면 끝)의 모든 줄이 아는 종류일 때만 누른다.
//   B. 막기는 넓게: 화면 끝에 계정 창·확인 창 제목이 보이면 구조가 달라도 감시기 전송을 보류한다. 빈 화면은 읽기 실패다.
//   C. 성공은 긍정 근거만: 창 제목이 화면에 없고 화면 끝이 정상 입력창일 때만 accepted.
//   D. 표본 글자는 누를 수 있는 모양(strict)인 덩어리만. 그 밖은 모양만.
// 가짜 화면·가짜 tmux 응답만 쓴다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as dialogs from '../src/choice-dialog.mjs';
import {isClaudeTitleRule} from '../src/claude-limit-line.mjs';
import {createWatchSenders} from '../src/commands/watch.mjs';
import {ChoiceDialogWatch, writeAccountCopySample} from '../src/watch-choice-dialog.mjs';
import {simulatedPane, SESSION, ROLE, PID, COPY, DONE} from './helpers/account-copy-pane.mjs';
import * as S from './fixtures/choice-dialog-screens.mjs';

const {accountCopyConfirm, accountSwitchDialog, choiceDialog} = dialogs;
const HOME = process.env.KADAN_HOME;
const pane = options => simulatedPane({home: HOME, ...options});
const CONFIRM = S.copyConfirm({marked: 0});
const BODY = '  Continuing this conversation in a new account shares its history, including the files that Claude read, with that account.';
// 줄 하나를 다른 줄(들)로 바꾼다. 못 찾으면 시험이 틀린 것이다.
const swap = (screen, line, ...next) => { assert.ok(screen.split('\n').includes(line), `줄 없음: ${line}`); return screen.split('\n').flatMap(l => (l === line ? next : [l])).join('\n'); };

// ---- A ----
const CONFIRM_ODD = {
  '위쪽 같은 칸의 세 번째 선택지(재검수 1)': swap(CONFIRM, '  ❯ Continue', '    Cancel copy', '  ❯ Continue'),
  '아래쪽 같은 칸의 세 번째 선택지': swap(CONFIRM, '    Go Back', '    Go Back', '    Cancel copy'),
  '아래쪽 다른 들여쓰기의 세 번째 줄': swap(CONFIRM, '    Go Back', '    Go Back', '  Cancel copy'),
  '옆으로 더 들여 쓴 세 번째 줄': swap(CONFIRM, '  ❯ Continue', '  ❯ Continue', '        Cancel copy'),
  '두 선택지 사이에 낀 줄': swap(CONFIRM, '    Go Back', '    Maybe later', '    Go Back'),
  '본문 아래 모르는 문장 한 줄': swap(CONFIRM, BODY, BODY, '  This also deletes the original session.'),
  '제목 바로 아래 모르는 줄': swap(CONFIRM, BODY, '  Warning: experimental', BODY),
  '모르는 바닥 줄': swap(CONFIRM, '  Enter to confirm · Esc to cancel', '  Press c to copy without history'),
  '선택지가 하나뿐': swap(CONFIRM, '    Go Back'),
  '같은 선택지가 두 번': swap(CONFIRM, '    Go Back', '    Go Back', '    Go Back'),
  '본문 문장이 다름': swap(CONFIRM, BODY, '  Continuing this conversation in a new account keeps its history private.'),
};

test('A: 확인 창 덩어리에 모르는 줄이 하나라도 있으면(위·아래·옆·사이·본문·바닥 줄) Continue를 누르지 않는다', async () => {
  for (const [name, screen] of Object.entries(CONFIRM_ODD)) {
    assert.ok(!accountCopyConfirm(screen)?.strict, `${name}: strict가 아니어야 한다`);
    const p = pane({afterFirstEnter: screen});
    const outcome = await p.execute();
    assert.deepEqual(p.keys, [['account', 'Enter', COPY]], name);
    assert.deepEqual([outcome.result, outcome.reason], ['failed', 'confirm-unrecognized'], name);
  }
});

test('A: 아는 줄만으로 된 확인 창은 누른다 — 본문이 한 줄·접힌 여러 줄·둘째 문장까지 있어도 같다', async () => {
  const second = "From then on, this conversation's loops and scheduled tasks can run, and remote control, if it's on, can upload the history, even if you type nothing.";
  const wrapped = swap(CONFIRM, BODY, '  Continuing this conversation in a new account shares its history,', '  including the files that Claude read, with that account.');
  const long = swap(CONFIRM, BODY, `${BODY} From then on, this conversation's loops and scheduled`,
    "  tasks can run, and remote control, if it’s on, can upload the history, even if you type nothing.");
  assert.ok(long.includes('From then on') && second.startsWith('From then on'));
  for (const [name, screen] of Object.entries({'한 줄': CONFIRM, '접힘': wrapped, '둘째 문장': long, '순서 반대': S.copyConfirm({options: ['Go Back', 'Continue'], marked: 1}),
    '바닥 줄 없음': S.copyConfirm({marked: 0, footer: []}), '버린 키 표시': S.copyConfirm({marked: 0, footer: ['', ' Not answered yet · wait a second, then press again']})})) {
    assert.equal(accountCopyConfirm(screen)?.strict, true, name);
    const p = pane({afterFirstEnter: screen});
    assert.equal((await p.execute()).result, 'accepted', name);
    assert.deepEqual(p.enters(), [COPY, 'Continue'], name);
  }
});

const ACCOUNT = S.accountDialog({marked: 2});
const ACCOUNT_ODD = {
  '위쪽 네 번째 선택지': swap(ACCOUNT, '    Exit Claude Code', '    Delete this session', '    Exit Claude Code'),
  '아래쪽 네 번째 선택지': swap(ACCOUNT, `  ❯ ${COPY}`, `  ❯ ${COPY}`, '    Copy and delete the original'),
  '옆으로 들여 쓴 줄': swap(ACCOUNT, '    Change login', '    Change login', '        Something else'),
  '계정 줄 아래 모르는 설명 줄': swap(ACCOUNT, `  Logged in as  ${S.NOW}`, `  Logged in as  ${S.NOW}`, '  This account is managed by another organization.'),
  '모르는 바닥 줄': swap(ACCOUNT, ' Not answered yet · ↓ after a second', '  Press x to exit without saving'),
  'Change login이 없음': swap(ACCOUNT, '    Change login'),
  '선택지 순서가 다름': swap(swap(ACCOUNT, '    Change login'), '    Exit Claude Code', '    Change login', '    Exit Claude Code'),
};

test('A: 계정 창도 같다 — 선택지가 정확히 Exit·Change login·Copy 셋이 아니거나 모르는 줄이 있으면 알리되 누르지 않는다', async () => {
  for (const [name, screen] of Object.entries(ACCOUNT_ODD)) {
    assert.ok(!accountSwitchDialog(screen)?.strict, `${name}: strict가 아니어야 한다`);
    const p = pane({initial: screen});
    const outcome = await p.execute();
    assert.deepEqual(p.keys, [], name);
    // 계정 창 구조로도 읽히지 않는 화면은 원칙 E 뒤로 null(사라짐)이 아니라 'unrecognized'(모양 모름 — 알림 쪽)다.
    assert.ok(['skipped', 'unrecognized'].includes(outcome?.result), `${name}: ${outcome?.result}`);
    // 누르지 않아도 조용히 넘어가지 않는다: 선택 창으로 잡혀 경보·전송 보류 대상이다.
    assert.ok(choiceDialog(screen), `${name}: 선택 창으로는 잡힌다`);
  }
  for (const screen of [S.ACCOUNT_A, S.ACCOUNT_B, ACCOUNT]) assert.equal(accountSwitchDialog(screen)?.strict, true);
});

// ---- B ----
const senderCalls = read => {
  const calls = [], blocked = [];
  const entries = [{kind: 'start', role: ROLE, session: SESSION, panePid: PID}];
  const senders = createWatchSenders(() => entries, {selectedFloor: {name: 'fake', alive: () => true, read, sendEnter: () => calls.push('queue-enter')}, send: () => calls.push('watch-send')});
  for (const action of [() => senders.sendAlert(ROLE, 'test'), () => senders.sendNudge(ROLE, 'test'), () => senders.sendMailReminder(ROLE, 'test', PID),
    () => senders.resume429(ROLE, 'test', PID), () => senders.sendQueueEnter(ROLE, PID)]) {
    try { action(); } catch (error) { blocked.push(error.code); }
  }
  return {calls, blocked};
};
const TITLE_CONFIRM = `  Copy this session to ${S.NOW}?`, TITLE_ACCOUNT = '  This session belongs to another account';

test('B: 화면 끝에 계정 창·확인 창 제목이 보이면 구조가 맞지 않아도 감시기 전송 5가지를 모두 보류한다', () => {
  const screens = {
    '확인 창 선택지 3개·바닥 줄 없음(재검수 2)': S.copyConfirm({marked: 1, options: ['Continue', 'Go Back', 'Cancel copy'], footer: []}),
    '확인 창 선택지 1개': S.copyConfirm({marked: 0, options: ['Continue'], footer: []}),
    '확인 창 제목만': `⏺ 앞선 글\n\n${TITLE_CONFIRM}`,
    '확인 창 제목 + 모르는 글': `${TITLE_CONFIRM}\n\n  Preparing…\n  Something unexpected`,
    '계정 창 제목만': `⏺ 앞선 글\n\n────────\n${TITLE_ACCOUNT}`,
    '계정 창 제목 + 계정 줄 없음 + 선택지': `${TITLE_ACCOUNT}\n\n  ❯ Exit Claude Code\n    Change login`,
    '계정 창 선택지 4개': ACCOUNT_ODD['아래쪽 네 번째 선택지'],
    '도구 출력 안의 인용이 화면 끝': ['⏺ 출력 예시', '  ⎿  예시:', ...S.ACCOUNT_B.split('\n').map(line => `     ${line}`)].join('\n'),
  };
  for (const [name, screen] of Object.entries(screens)) {
    assert.ok(choiceDialog(screen), `${name}: 선택 창으로 본다`);
    const {calls, blocked} = senderCalls(() => screen);
    assert.deepEqual(calls, [], name);
    assert.deepEqual(blocked, Array(5).fill('KADAN_CHOICE_DIALOG'), name);
  }
  // 대조: 제목이 보여도 그 아래 정상 입력창이 다시 나왔으면(지나간 글·인용) 막지 않는다. 코드 인용 안도 막지 않는다.
  for (const screen of [S.QUOTED_IN_WORKER, S.QUOTED_IN_SUPERVISOR, S.ACCOUNT_THEN_COMPOSER, S.WORKING, `${TITLE_CONFIRM}\n\n${DONE}`]) {
    assert.equal(choiceDialog(screen), null);
    assert.equal(senderCalls(() => screen).calls.length, 5);
  }
});

test('B: 계정 창으로 본 뒤 다시 읽은 화면이 비었거나 공백뿐이면 "창 사라짐"이 아니라 읽기 실패다 — 키 0개, 그 주기에 경보', async () => {
  for (const blank of [' \n ', '', '\n\n\n']) {
    const watch = new ChoiceDialogWatch({home: HOME, sleep: async () => {}, record: () => assert.fail('원장 기록 없음'),
      copy: {read: () => blank, key: () => assert.fail('빈 화면에 키를 보내면 안 된다'), paneLive: () => true}});
    const observed = new Map([[SESSION, {role: ROLE, harness: 'claude', alive: true, pid: PID, screen: S.accountDialog()}]]);
    for (let tick = 0; tick < 2; tick++) {
      const view = await watch.tick({observations: observed});
      assert.deepEqual(view.alerts.map(a => [a.dialog, a.copy?.reason]), [['account', 'screen-unreadable'], ['account-user', undefined]], JSON.stringify(blank));
    }
    // 전송 쪽도 같다: 살아 있는 세션의 빈 화면에는 보내지 않는다.
    assert.deepEqual(senderCalls(() => blank).blocked, Array(5).fill('KADAN_CHOICE_SCREEN_UNREADABLE'));
  }
});

// ---- C ----
test('C: 마지막 Enter 뒤 창 제목이 화면에 남아 있거나 화면 끝이 정상 입력창도 일하는 표시도 아니면 성공으로 닫지 않는다', async () => {
  const cases = {
    '제목 위에 옛 작업 표시(재검수 3)': ['✻ Working… (2s)', '', TITLE_CONFIRM].join('\n'),
    '제목 일부 + 아래에 작업 표시': [TITLE_CONFIRM, '', '✻ Working… (2s)'].join('\n'),
    '제목이 남은 채 입력창이 그려짐': `${TITLE_CONFIRM}\n\n${DONE}`,
    '계정 창 제목이 남은 채 입력창': `${TITLE_ACCOUNT}\n\n${DONE}`,
    '입력창 없이 글만': '⏺ 복사를 준비합니다.',
    '입력창 줄은 있으나 가로선 사이가 아님': '⏺ 이어서 진행합니다.\n\n❯ ',
    '입력창 아래에 또 다른 글': `${DONE}\n\n⏺ 추가 출력\n  계속되는 글`,
  };
  for (const [name, after] of Object.entries(cases)) {
    const p = pane({afterSecondEnter: after});
    const outcome = await p.execute();
    assert.equal(outcome.result, 'failed', name);
    assert.ok(['result-unconfirmed', 'prompt-remains'].includes(outcome.reason), `${name}: ${outcome.reason}`);
    assert.deepEqual(p.enters(), [COPY, 'Continue'], `${name}: 더 누르지 않는다`);
  }
});

test('C: 창 제목이 없고 화면 끝이 정상 입력창이거나 일하는 표시(입력창이 안 그려졌어도)면 accepted — 입력창에 추천 문구가 보여도 같다', async () => {
  const cases = {
    '빈 입력창': DONE,
    '일하는 표시 + 입력창': '⏺ 이어서 진행합니다.\n\n✻ Cogitating… (3s · ↓ 12 tokens)\n\n────────\n❯ \n────────\n  ⏵⏵ bypass permissions on',
    '입력창에 추천 문구': '⏺ 이어서 진행합니다.\n\n────────\n❯ Try "fix lint errors"\n────────\n  ? for shortcuts',
    '바닥글 없는 입력창': '⏺ 이어서 진행합니다.\n\n────────\n❯ \n────────',
    // 복사한 세션이 곧바로 일을 이어 가면 입력창 없이 응답 생성 줄만 보일 수 있다(12-03).
    '일하는 표시만 있고 입력창 없음': '⏺ 이어서 진행합니다.\n\n✻ Working… (2s)',
  };
  for (const [name, after] of Object.entries(cases)) assert.equal((await pane({afterSecondEnter: after}).execute()).result, 'accepted', name);
});

// ---- D ----
const SECRET = 'SYNTHETIC_REVIEW_SECRET=outside-dialog';
const noSecret = (text, name) => assert.ok(!text.includes('SYNTHETIC_REVIEW_SECRET') && !text.includes('outside-dialog'), `${name}: 글자가 남음\n${text}`);

test('D: 누르기를 거절한 창(모르는 바닥 줄·본문 줄·선택지)은 표본에 글자가 남지 않고 모양만 남는다', async () => {
  const loose = {
    '모르는 바닥 줄(재검수 4)': S.copyConfirm({marked: 0, footer: [`  ${SECRET}`]}),
    '본문에 모르는 줄': swap(CONFIRM, BODY, BODY, `  ${SECRET}`),
    '제목 아래 모르는 줄': swap(CONFIRM, BODY, `  ${SECRET}`, BODY),
    '세 번째 선택지': swap(CONFIRM, '    Go Back', '    Go Back', `    ${SECRET}`),
  };
  for (const [name, confirm] of Object.entries(loose)) {
    assert.ok(!accountCopyConfirm(confirm)?.strict, name);
    const p = pane({afterFirstEnter: `${SECRET}\n\n${confirm}`});
    const outcome = await p.execute();
    assert.equal(outcome.reason, 'confirm-unrecognized', name);
    const file = writeAccountCopySample(fs.mkdtempSync(path.join(HOME, 'sample-')), {session: SESSION, at: 1, outcome});
    const saved = fs.readFileSync(file, 'utf8');
    noSecret(saved, name);
    // 모양은 남는다: 아는 문구(제목 자리·선택지)는 고정 글자로.
    assert.match(saved, /===== confirm[\s\S]*Copy this session to <계정>\?[\s\S]*Continue/u, name);
  }
  // 거절한 계정 창도 같다(표본 함수 직접).
  for (const [name, screen] of Object.entries({'설명 줄': swap(ACCOUNT, `  Logged in as  ${S.NOW}`, `  Logged in as  ${S.NOW}`, `  ${SECRET}`),
    '바닥 줄': swap(ACCOUNT, ' Not answered yet · ↓ after a second', `  ${SECRET}`), '네 번째 선택지': swap(ACCOUNT, '    Change login', '    Change login', `    ${SECRET}`)})) {
    const shape = dialogs.dialogSample?.(`${SECRET}\n\n${screen}`) ?? screen;
    noSecret(shape, name);
    assert.match(shape, /This session belongs to another account/u, name);
  }
});

test('D: 누를 수 있는 모양(strict)인 창만 글자가 남고, 그때도 창 밖 글은 없고 메일 주소 꼴은 가려진다', () => {
  const mail = 'someone@example.test';
  const account = `${SECRET}\n\n${ACCOUNT.replaceAll(S.NOW, mail)}`;
  const confirm = `${SECRET}\n\n${S.copyConfirm({marked: 0, account: mail})}`;
  for (const [name, screen, expected] of [['계정 창', account, /Started as[\s\S]*Logged in as\s+<계정>[\s\S]*Copy to <계정> and continue/u],
    ['확인 창', confirm, /Copy this session to <계정>\?[\s\S]*shares its history[\s\S]*Continue[\s\S]*Go Back/u]]) {
    const sample = dialogs.dialogSample?.(screen) ?? screen;
    noSecret(sample, name);
    assert.ok(!sample.includes('@'), name);
    assert.match(sample, expected, name);
  }
});

// ---- 경계 더 넓히기(자문 뒤 추가) ----
test('B: 창 문구를 출력·인용한 다른 실행기 화면(제목 아래에 응답 줄·codex 입력창)은 선택 창이 아니다 — 전송이 그대로 간다', () => {
  const codex = ['• Ran kadan card show qa/exec-1', '  └ 변형 B — 발췌:', ...S.ACCOUNT_B.split('\n').map(line => `    ${line}`), '',
    '• 카드 내용을 확인했습니다. 계정 창 판정을 구현합니다.', '', '› Ask Codex to do anything', '', '  gpt-fixture high · ~/Dev/PROJ · main'].join('\n');
  const codexIdle = [...S.ACCOUNT_B.split('\n'), '', '› ', '', '  gpt-fixture high'].join('\n');
  const agy = [...S.ACCOUNT_B.split('\n'), '', '──────────────', '>', '──────────────', '? for shortcuts'].join('\n');
  const long = [S.ACCOUNT_B.split('\n')[0], ...Array.from({length: 25}, (_, i) => `  line ${i}`)].join('\n');
  for (const [name, screen] of Object.entries({codex, codexIdle, agy, long})) {
    assert.equal(choiceDialog(screen), null, name);
    assert.equal(senderCalls(() => screen).calls.length, 5, name);
  }
});

test('C: 잘린 제목이나 선택지 줄만 남은 채 입력창이 그려진 화면도 성공으로 닫지 않는다', async () => {
  const cases = {
    '뒤가 잘린 확인 창 제목': `  Copy this session to\n\n${DONE}`,
    '뒤가 잘린 계정 창 제목': `  This session belongs to another\n\n${DONE}`,
    '선택지 줄만 남음': `  ❯ Continue\n    Go Back\n\n${DONE}`,
    'Go Back 한 줄만 남음': `    Go Back\n\n${DONE}`,
    '계정 줄만 남음': `  Logged in as  ${S.NOW}\n\n${DONE}`,
    '계정 창 선택지만 남음': `    Change login\n  ❯ ${COPY}\n\n${DONE}`,
  };
  for (const [name, after] of Object.entries(cases)) {
    const outcome = await pane({afterSecondEnter: after}).execute();
    assert.equal(outcome.result, 'failed', name);
    assert.ok(['result-unconfirmed', 'prompt-remains'].includes(outcome.reason), `${name}: ${outcome.reason}`);
  }
  // 잘린 제목이 화면 끝이면(입력창 없음) 막는 쪽에서도 선택 창이다.
  assert.ok(choiceDialog('⏺ 앞선 글\n\n  Copy this session to'));
});

test('D: 누를 수 있는 창의 표본도 값 자리는 고정 글자다 — 메일 주소 꼴이 아닌 계정 이름, 버린 키 표시의 낱말이 남지 않는다', () => {
  const MARK = 'SYNTHETIC_REVIEW_SECRET';
  // 계정 이름이 메일 주소 꼴이 아니어도 남지 않는다.
  const named = ACCOUNT.replaceAll(S.NOW, MARK).replaceAll(S.STARTED, `${MARK}-old`);
  assert.equal(accountSwitchDialog(named)?.strict, true);
  const sample = dialogs.dialogSample?.(named) ?? named;
  assert.ok(!sample.includes(MARK), sample);
  assert.match(sample, /Started as <계정>\n\s+Logged in as <계정>[\s\S]*❯ Copy to <계정> and continue/u);
  const confirm = dialogs.dialogSample?.(S.copyConfirm({marked: 0, account: MARK})) ?? MARK;
  assert.ok(!confirm.includes(MARK), confirm);
  // 버린 키 표시의 기호 자리에 다른 낱말이 있으면 아는 바닥 줄이 아니다: 누르지 않고, 표본에도 그 낱말이 남지 않는다.
  const odd = swap(ACCOUNT, ' Not answered yet · ↓ after a second', ` Not answered yet · ${MARK} after a second`);
  assert.ok(!accountSwitchDialog(odd)?.strict);
  assert.ok(!(dialogs.dialogSample?.(odd) ?? odd).includes(MARK));
});

// ---- E. 계정 창 종류는 제목으로, 사라짐은 긍정 근거로 (3라운드 재검수 뒤) ----
// 화면 끝 덩어리에 계정 창·확인 창 제목이 보이면 구조가 덜 그려졌어도 계정 창 종류다: 첫 주기에 직속 감독 경보 + 사용자 묶음.
// 누르는 쪽에서 다시 읽은 화면이 계정 창이 아닐 때 "창이 사라짐"으로 치는 것은 창의 흔적이 없고 정상 입력창이 돌아온 때뿐이다.
const FULL = S.accountDialog();
const TITLE_ONLY = FULL.split('\n').slice(0, 2).join('\n');
const MISSING_FIELD = S.accountDialog({options: ['Exit Claude Code', 'Change login']}).replace(/^  Started as.*\n/mu, '');
const NO_OPTIONS = FULL.split('\n').slice(0, 5).join('\n');
const CONFIRM_TITLE_ONLY = `────────────────\n${TITLE_CONFIRM}`;
// 관찰 화면(screen)과 누르는 쪽이 다시 읽은 화면(capture)을 따로 준다. 세 주기 동안의 경보 종류와 보낸 키 수.
async function threeTicks(screen, capture, {autoAllowed = true} = {}) {
  let keys = 0;
  const watch = new ChoiceDialogWatch({home: HOME, sleep: async () => {}, record: () => {},
    copy: {read: () => capture, key: () => { keys += 1; }, paneLive: () => true}});
  const ticks = [];
  for (let i = 0; i < 3; i++) {
    const observations = new Map([[SESSION, {role: ROLE, harness: 'claude', alive: true, pid: PID, screen}]]);
    const view = await watch.tick({observations, elapsedMs: 60_000, intervalMs: 60_000, autoAllowed});
    ticks.push({held: view.sessions.has(SESSION), handled: view.handled.has(SESSION), alerts: view.alerts.map(a => a.dialog), reason: view.alerts[0]?.copy?.reason});
  }
  return {keys, ticks};
}
const ACCOUNT_ALERTS = ['account', 'account-user'];

test('E: 계정 창 제목이 보이는데 구조가 덜 그려진 화면도 첫 주기에 계정 경보(직속 감독 + 사용자 묶음)가 난다 — 키 0개, 전송 보류', async () => {
  const cases = {
    '제목만(재검수)': TITLE_ONLY,
    '계정 줄 하나 빠짐(재검수)': MISSING_FIELD,
    '선택지가 아직 안 그려짐': NO_OPTIONS,
    '확인 창 제목만': CONFIRM_TITLE_ONLY,
    '확인 창이 그대로 남아 있음': S.copyConfirm(),
    '확인 창 선택지 3개': S.copyConfirm({marked: 1, options: ['Continue', 'Go Back', 'Cancel copy'], footer: []}),
  };
  for (const [name, screen] of Object.entries(cases)) {
    assert.equal(choiceDialog(screen)?.kind, 'account', name);
    const {keys, ticks} = await threeTicks(screen, screen);
    assert.equal(keys, 0, name);
    const reason = name === '확인 창이 그대로 남아 있음' ? 'confirm-waiting' : 'shape-unknown';
    for (const tick of ticks) assert.deepEqual([tick.alerts, tick.held, tick.handled, tick.reason], [ACCOUNT_ALERTS, true, true, reason], name);
    assert.deepEqual(senderCalls(() => screen).blocked, Array(5).fill('KADAN_CHOICE_DIALOG'), name);
  }
});

test('E: 완전한 계정 창을 관찰한 뒤 다시 읽은 화면이 계정 창이 아닐 때 — 창의 흔적이 없고 정상 입력창이 돌아온 때만 "사라짐"이다', async () => {
  const alerting = {
    '다시 읽으니 제목만(재검수)': [TITLE_ONLY, 'shape-unknown'],
    '다시 읽으니 계정 줄이 빠짐': [MISSING_FIELD, 'shape-unknown'],
    '다시 읽으니 확인 창': [S.copyConfirm(), 'confirm-waiting'],
    '제목이 남은 채 입력창이 그려짐': [`${TITLE_ACCOUNT}\n\n${DONE}`, 'shape-unknown'],
    '선택지 줄만 남은 채 입력창': [`  ❯ Exit Claude Code\n    Change login\n\n${DONE}`, 'shape-unknown'],
    '입력창 없이 모르는 글': ['⏺ 무언가 진행 중', 'shape-unknown'],
    '공백 화면': [' \n ', 'screen-unreadable'],
  };
  for (const [name, [capture, reason]] of Object.entries(alerting)) {
    const {keys, ticks} = await threeTicks(FULL, capture);
    assert.equal(keys, 0, name);
    for (const tick of ticks) assert.deepEqual([tick.alerts, tick.reason], [ACCOUNT_ALERTS, reason], name);
  }
  // 대조: 정상 입력창이 돌아왔으면(창의 흔적 없음) 사라진 것이다 — 경보 0건, 키 0개.
  for (const capture of [DONE, '────────\n❯ \n────────\n  ⏵⏵ bypass permissions on']) {
    const {keys, ticks} = await threeTicks(FULL, capture);
    assert.equal(keys, 0);
    for (const tick of ticks) assert.deepEqual(tick.alerts, []);
  }
  // 대조: 구조가 완전하지만 자동 선택이 보류된 경우는 지금처럼 첫 주기 계정 경보다.
  assert.deepEqual((await threeTicks(FULL, FULL, {autoAllowed: false})).ticks[0].alerts, ACCOUNT_ALERTS);
});

test('E: 여러 역할이 같은 주기에 제목만 보이는 계정 창이어도 사용자 묶음은 한 건이고, 본문에 계정이 없다', async () => {
  const {formatAlertBody} = await import('../src/watch-alert-body.mjs');
  const roles = ['qa-a', 'qa-b', 'qa-c'];
  const watch = new ChoiceDialogWatch({home: HOME, sleep: async () => {}, record: () => {},
    copy: {read: () => TITLE_ONLY, key: () => assert.fail('키 없음'), paneLive: () => true}});
  const observations = new Map(roles.map((role, i) => [`kadan-${role}`, {role, harness: 'claude', alive: true, pid: i + 1, screen: i === 0 ? TITLE_ONLY : i === 1 ? MISSING_FIELD : CONFIRM_TITLE_ONLY}]));
  const view = await watch.tick({observations, elapsedMs: 60_000, intervalMs: 60_000});
  assert.deepEqual(view.alerts.map(a => a.dialog), ['account', 'account', 'account', 'account-user']);
  assert.deepEqual(view.alerts.at(-1).dialogRoles, roles);
  for (const alert of view.alerts) {
    const body = formatAlertBody(alert);
    assert.doesNotMatch(body, /<계정[AB]>|@/u);
    if (alert.dialog === 'account') assert.match(body, /Claude 계정 창에서 멈춤 .*자동 선택 안 함: 계정 창이 보이지만 모양을 확인하지 못함/u);
  }
});

// ---- F. Claude 2.1.334 세션 제목 가로선(borderText) 대응(계정 창 바닥 아래·복사 뒤 입력창 위) ----
const TITLE_DASH = '──── qa-top → qa-boss 당신은 카단 감독 `qa-boss`(conductor)입니다. (Branch) ─';
const TITLE_LONG_DASH = '──────── qa-top → qa-boss 당신은 카단 감독 `qa-boss`(conductor)입니다. (Branch) ─';
const TITLE_OVERFLOW = ' qa-boss → qa-worker 당신은 카단 작업자 `qa-worker`(worker)입니다. 이어서 받는… ─';
const BOTTOM_RULE = '─'.repeat(80);
const AFTER_FOOTER = [
  '  ~/Dev/demo[main]',
  '  Opus 5.5 | effort:high | ctx:28%',
  '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2 agents',
  '                                                ✔ Update installed · /restart to apply',
].join('\n');

test('F: 계정 창·복사 확인 창 바닥 줄 아래에 Claude 세션 제목 가로선이 붙어도 strict:true로 자동 선택하고 표본에서 제목을 가린다', async () => {
  for (const [name, titleRule] of [['가로선 제목', TITLE_DASH], ['긴 가로선 제목', TITLE_LONG_DASH], ['폭 초과 제목', TITLE_OVERFLOW]]) {
    const account = `${S.accountDialog({marked: 0, footer: ['', '  Enter to confirm · Esc to exit']})}\n${titleRule}`;
    const confirm = `${S.copyConfirm({marked: 0})}\n${titleRule}`;
    assert.equal(accountSwitchDialog(account)?.strict, true, `${name} account`);
    assert.equal(accountCopyConfirm(confirm)?.strict, true, `${name} confirm`);
    assert.equal(accountCopyConfirm(`${S.copyConfirm({marked: 1})}\n${titleRule}`)?.strict, true, `${name} confirm marked 1`);
    // 표본에는 세션 제목 원문·비밀·메일이 남지 않고 고정 자리표시자로 가려진다.
    const secretTitle = `──── ${SECRET} secret@example.test ─`;
    const sampleAcct = dialogs.dialogSample(`${S.accountDialog({marked: 2, footer: ['', '  Enter to confirm · Esc to exit']})}\n${secretTitle}`);
    noSecret(sampleAcct, `${name} sampleAcct`);
    assert.ok(!sampleAcct.includes('@') && sampleAcct.includes('──── <세션제목> ─'), sampleAcct);
    const sampleConfirm = dialogs.dialogSample(`${S.copyConfirm({marked: 0})}\n${secretTitle}`);
    noSecret(sampleConfirm, `${name} sampleConfirm`);
    assert.ok(!sampleConfirm.includes('@') && sampleConfirm.includes('──── <세션제목> ─'), sampleConfirm);
    // 실제 1·2단계 자동 선택이 accepted로 끝난다.
    const afterTitled = ['⏺ 이어서 진행합니다.', '', '✽ Working… (2s · ↓ 100 tokens)', '', titleRule, '❯', BOTTOM_RULE, AFTER_FOOTER].join('\n');
    const p = pane({initial: `${S.accountDialog({marked: 2, footer: ['', '  Enter to confirm · Esc to exit']})}\n${titleRule}`, afterFirstEnter: confirm, afterSecondEnter: afterTitled});
    const outcome = await p.execute();
    assert.deepEqual([outcome.result, outcome.reason], ['accepted', 'copy-continue'], name);
    assert.deepEqual(p.enters(), [COPY, 'Continue'], name);
  }
});

test('F: 복사 완료 뒤 정상 입력창(❯) 바로 위가 Claude 세션 제목 가로선(가로선·폭 초과 3건 꼴)이면 normalPromptAtEnd가 true다', () => {
  for (const [name, titleRule] of [['가로선', TITLE_DASH], ['긴 가로선', TITLE_LONG_DASH], ['폭 초과', TITLE_OVERFLOW]]) {
    const screen = ['⏺ 이어서 진행합니다.', '', '· Swirling… (4s · ↓ 200 tokens)', '', titleRule, '❯', BOTTOM_RULE, AFTER_FOOTER].join('\n');
    assert.equal(dialogs.normalPromptAtEnd(screen), true, name);
  }
});

// 제목이 길어 폭을 채우면 제목 가로선이 앞 가로선 1칸(`─ 제목 ─`)이 된다(2026-12-03 실측: 두 사고 역할). 가짜 제목, 글자 수·모양만 실측과 같다.
const TITLE_ONE_DASH = '─ qa-top → qa-boss 가짜 세션 제목입니다 · fake/repo-branch 설명이 길어 폭을 꽉 채우는 제목 줄 ─';
const IDLE_BOX = ['❯', BOTTOM_RULE, AFTER_FOOTER];

test('F: 앞 가로선 1칸 제목(`─ 제목 ─`)이 입력창 바로 위에 있어도 정상 입력창이다 — 빈 입력창·응답 생성 중 모두, 공용 isClaudeTitleRule은 그대로 거절', async () => {
  // (a) 빈 입력창
  const idle = ['⏺ 이어서 진행합니다.', '', TITLE_ONE_DASH, ...IDLE_BOX].join('\n');
  assert.equal(dialogs.normalPromptAtEnd(idle), true);
  // (b) 응답 생성 중(입력창도 같이 그려진 화면)
  const working = ['⏺ 이어서 진행합니다.', '', '✻ Puzzling… (4s · ↓ 200 tokens)', '', TITLE_ONE_DASH, ...IDLE_BOX].join('\n');
  assert.equal(dialogs.normalPromptAtEnd(working), true);
  for (const [name, after] of Object.entries({'빈 입력창': idle, '응답 생성 중': working})) {
    const p = pane({afterSecondEnter: after});
    const outcome = await p.execute();
    assert.deepEqual([outcome.result, outcome.reason], ['accepted', 'copy-continue'], name);
  }
  // 공용 함수는 바꾸지 않았다(한도 감지와 같이 쓴다).
  assert.equal(isClaudeTitleRule(TITLE_ONE_DASH), false);
  // 옛 창 제목이 위에 남아 있어도 그 아래 정상 입력창이 다시 그려졌으면 지금 열린 창이 아니다(2칸 제목과 같은 취급).
  assert.equal(dialogs.choiceDialog([S.accountDialog({marked: 0}), '', TITLE_ONE_DASH, ...IDLE_BOX].join('\n')), null);
});

test('F: 앞 가로선 1칸 제목은 입력창 바로 위 한 줄일 때만 쓴다 — 본문 중간의 `─ … ─`·대화 머리표·입력 기호·끝 가로선 없음·입력창 아래 가로선 없음은 거절', () => {
  const box = [BOTTOM_RULE, AFTER_FOOTER];
  const cases = {
    '본문 중간의 ─ 무엇 ─ 줄 + 본문 줄 + 입력창': ['─ 무엇 ─', '  본문 줄', '❯', ...box],
    '제목 줄과 입력창 사이에 빈 줄': ['─ 무엇 ─', '', '❯', ...box],
    '가로선 안 대화 머리표': ['─ ⏺ 모르는 응답 ─', '❯', ...box],
    '가로선 안 입력 기호': ['─ ❯ 1. Yes ─', '❯', ...box],
    '가로선 안 번호 선택지': ['─ 1. Option ─', '❯', ...box],
    '끝 가로선 없음': ['─ 가짜 제목입니다', '❯', ...box],
    '제목 글자 없음': ['─ ─', '❯', ...box],
    '입력창 아래 가로선 없음': [TITLE_ONE_DASH, '❯', AFTER_FOOTER],
  };
  for (const [name, lines] of Object.entries(cases)) assert.equal(dialogs.normalPromptAtEnd(lines.join('\n')), false, name);
});

test('F: 제목 줄 안전 경계 — 바닥 위 제목 줄·제목 줄 2개·일반 모르는 줄·창 잔존·아래 가로선 없음은 계속 거절한다', async () => {
  // 바닥 줄 위에 낀 제목 줄·제목 줄 2개·임의 모르는 줄은 strict가 아니다.
  const badDialogs = {
    '바닥 줄 위 제목 줄': `${S.accountDialog({marked: 2, footer: ['', TITLE_DASH, '  Enter to confirm · Esc to exit']})}`,
    '제목 줄 2줄': `${S.accountDialog({marked: 2, footer: ['', '  Enter to confirm · Esc to exit']})}\n${TITLE_DASH}\n${TITLE_DASH}`,
    '2칸 들여쓴 임의 줄 + ─': `${S.accountDialog({marked: 2, footer: ['', '  Enter to confirm · Esc to exit']})}\n  Cancel copy ─`,
    '바닥 줄 뒤 모르는 줄': `${S.accountDialog({marked: 2, footer: ['', '  Enter to confirm · Esc to exit']})}\n  Press x to exit`,
    '1칸 들여쓴 모르는 안내 줄 + ─ (말줄임표 없음)': `${S.accountDialog({marked: 2, footer: ['', '  Enter to confirm · Esc to exit']})}\n 모르는 안내 줄 ─`,
    '1칸 들여쓴 번호 선택지 + ─': `${S.accountDialog({marked: 2, footer: ['', '  Enter to confirm · Esc to exit']})}\n 4. Delete local history ─`,
    '1칸 들여쓴 번호 선택지 + … ─': `${S.accountDialog({marked: 2, footer: ['', '  Enter to confirm · Esc to exit']})}\n 4. Delete local history… ─`,
    '가로선 안 대화 머리표': `${S.accountDialog({marked: 2, footer: ['', '  Enter to confirm · Esc to exit']})}\n── ⏺ 모르는 응답 ─`,
    '가로선 안 입력 기호': `${S.accountDialog({marked: 2, footer: ['', '  Enter to confirm · Esc to exit']})}\n──── ❯ 1. Yes ─`,
    '바닥 줄 없이 제목 줄 단독': `${S.accountDialog({marked: 2, footer: []})}\n${TITLE_DASH}`,
  };
  for (const [name, screen] of Object.entries(badDialogs)) {
    assert.ok(!accountSwitchDialog(screen)?.strict, `${name}: strict=false`);
    const p = pane({initial: screen});
    const out = await p.execute();
    assert.deepEqual(p.keys, [], name);
    assert.ok(['skipped', 'unrecognized'].includes(out?.result), name);
  }
  // 2단계 확인 창에서도 1칸 들여쓴 모르는 줄 + ─와 바닥 줄 없는 제목 줄 단독은 strict=false다.
  assert.equal(accountCopyConfirm(`${S.copyConfirm({marked: 0})}\n 모르는 안내 줄 ─`)?.strict, false);
  assert.equal(accountCopyConfirm(`${S.copyConfirm({marked: 0, footer: []})}\n${TITLE_DASH}`)?.strict, false);
  // isClaudeTitleRule 직접 단위 경계 확인(2라운드 지적 e154d62b-1·1f31c7c1-1).
  for (const bad of [
    ' 모르는 안내 줄 ─', ' 4. Delete local history ─', ' 4. Delete local history… ─',
    ' Enter to confirm · Esc to exit ─', ' Enter to confirm · Esc to exit… ─',
    ' Not answered yet · wait a second… ─', '── ⏺ 응답 ─', '──── ❯ 1. Yes ─',
    '── • 항목 ─', '── 1. Option ─', '─ 한개 가로선 ─', ' ───… ─', ' 응답 글의 마지막 줄입니다 ─',
  ]) {
    assert.equal(isClaudeTitleRule(bad), false, `거절돼야 함: ${bad}`);
  }
  for (const good of [TITLE_DASH, TITLE_LONG_DASH, TITLE_OVERFLOW]) {
    assert.equal(isClaudeTitleRule(good), true, `허용돼야 함: ${good}`);
  }
  // 복사 뒤 화면에서도 창 흔적 잔존·아래 가로선 누락·일반 문장·코드 블록 인용 입력창은 거절한다(1f31c7c1-5, a22bc32e-2).
  // 뷰포트 잘림 경계(CommonMark 4.5):
  //   - 닫힌 코드 블록(맨 ```·언어 지정 ```text 모두)은 바닥글 FENCE 검사로 거절한다.
  //   - 닫히지 않은 명시적 시작 울타리(```text, ~~~md 등 정보 문자열 포함)는 위쪽 탐색으로 거절한다.
  //   - 반면 정보 문자열 없는 맨 ```가 위쪽에만 있고 바닥글에 닫는 울타리가 없으면, 스크롤로 시작 울타리가
  //     잘린 뒤 닫는 맨 울타리만 남은 정상 화면과 구별할 수 없어 정상 입력창 쪽을 우선한다.
  const badAfter = {
    '계정 창 제목 잔존 + 제목 입력창': `${TITLE_ACCOUNT}\n\n${TITLE_OVERFLOW}\n❯\n${BOTTOM_RULE}\n${AFTER_FOOTER}`,
    '확인 창 제목 잔존 + 제목 입력창': `${TITLE_CONFIRM}\n\n${TITLE_DASH}\n❯\n${BOTTOM_RULE}\n${AFTER_FOOTER}`,
    '아래 가로선 없음': `${TITLE_OVERFLOW}\n❯\n  일반 글`,
    '일반 문장 위 ❯': `⏺ 이어서 진행합니다.\n❯\n${BOTTOM_RULE}\n${AFTER_FOOTER}`,
    '들여쓴 문장 + ─ 위 ❯': `  일반 문장 ─\n❯\n${BOTTOM_RULE}\n${AFTER_FOOTER}`,
    '1칸 들여쓴 일반 문장 + ─ 위 ❯': ` 응답 글의 마지막 줄입니다 ─\n❯\n${BOTTOM_RULE}\n${AFTER_FOOTER}`,
    '가로선 대화 머리표 위 ❯': `── ⏺ 응답 ─\n❯\n${BOTTOM_RULE}\n${AFTER_FOOTER}`,
    '열린 언어 지정 코드 울타리(```text) 안 인용 입력창': `⏺ 예시입니다:\n\`\`\`text\n${TITLE_DASH}\n❯\n${BOTTOM_RULE}\n${AFTER_FOOTER}`,
    '열린 언어 지정 코드 울타리(~~~md) 안 인용 입력창': `⏺ 예시입니다:\n~~~md\n${TITLE_DASH}\n❯\n${BOTTOM_RULE}\n${AFTER_FOOTER}`,
    '열린 언어 지정 코드 울타리 안 접힘 표시(복수) 인용 입력창(902669db-1)': `⏺ 예시입니다:\n\`\`\`text\n… +20 lines (ctrl+o to expand)\n${TITLE_DASH}\n❯\n${BOTTOM_RULE}\n${AFTER_FOOTER}`,
    '열린 언어 지정 코드 울타리 안 접힘 표시(단수) 인용 입력창(902669db-1)': `⏺ 예시입니다:\n\`\`\`text\n… +1 line (ctrl+o to expand)\n${TITLE_DASH}\n❯\n${BOTTOM_RULE}\n${AFTER_FOOTER}`,
    '닫힌 맨 코드 울타리 안 인용 입력창': `⏺ 예시입니다:\n\`\`\`\n${TITLE_DASH}\n❯\n${BOTTOM_RULE}\n\`\`\``,
    '닫힌 언어 지정 코드 울타리 안 인용 입력창': `⏺ 예시입니다:\n\`\`\`text\n${TITLE_DASH}\n❯\n${BOTTOM_RULE}\n\`\`\``,
    '시작 잘린 닫힌 코드 울타리 안 인용 입력창': `${TITLE_DASH}\n❯\n${BOTTOM_RULE}\n\`\`\``,
    '바닥글 안 코드 울타리': `${TITLE_DASH}\n❯\n${BOTTOM_RULE}\n\`\`\`\n  ~/Dev/demo[main]`,
  };
  for (const [name, after] of Object.entries(badAfter)) {
    assert.equal(dialogs.normalPromptAtEnd(after), false, name);
  }
  // 대조: 닫힌 코드 블록 뒤 정상 입력창 + 시작 울타리가 뷰포트 위로 잘려 닫는 맨 울타리(```)만 남은 정상 입력창(a22bc32e-2).
  const goodAfterCases = {
    '닫힌 코드 블록 뒤 진짜 제목 입력창': ['⏺ 예시:', '```', 'const x = 1;', '```', '', TITLE_DASH, '❯', BOTTOM_RULE, AFTER_FOOTER].join('\n'),
    '뷰포트 잘림: 닫는 맨 울타리만 위쪽에 남은 정상 입력창': ['const scrolledOut = true;', '```', '⏺ 이어서 진행합니다.', '', TITLE_DASH, '❯', BOTTOM_RULE, AFTER_FOOTER].join('\n'),
    '뷰포트 잘림: 닫는 맨 울타리 + 완성 코드 블록(언어 지정) + 정상 입력창': [
      'const scrolledOut = true;', '```', '⏺ 수정 결과:', '```js', 'export const ok = true;', '```', '', TITLE_OVERFLOW, '❯', BOTTOM_RULE, AFTER_FOOTER,
    ].join('\n'),
    '뷰포트 잘림: 닫는 맨 울타리 + 완성 맨 코드 블록 + 정상 입력창': [
      'const scrolledOut = true;', '```', '⏺ 로그:', '```', 'ok', '```', '', TITLE_DASH, '❯', BOTTOM_RULE, AFTER_FOOTER,
    ].join('\n'),
  };
  for (const [name, after] of Object.entries(goodAfterCases)) {
    assert.equal(dialogs.normalPromptAtEnd(after), true, name);
    const p = pane({
      initial: S.accountDialog({marked: 2, footer: ['', '  Enter to confirm · Esc to exit']}),
      afterFirstEnter: S.copyConfirm({marked: 0}),
      afterSecondEnter: after,
    });
    const out = await p.execute();
    assert.deepEqual([out.result, out.reason], ['accepted', 'copy-continue'], name);
  }
  // 실제 autoCopyAccount에서 2단계 Enter 뒤 닫힌 울타리·열린 언어 지정 울타리(접힘 표시 인용 포함) 안 인용 입력창은 accepted로 오판하지 않는다.
  for (const key of [
    '닫힌 맨 코드 울타리 안 인용 입력창',
    '닫힌 언어 지정 코드 울타리 안 인용 입력창',
    '열린 언어 지정 코드 울타리(```text) 안 인용 입력창',
    '열린 언어 지정 코드 울타리 안 접힘 표시(복수) 인용 입력창(902669db-1)',
    '열린 언어 지정 코드 울타리 안 접힘 표시(단수) 인용 입력창(902669db-1)',
  ]) {
    const quotedFinish = pane({
      initial: S.accountDialog({marked: 2, footer: ['', '  Enter to confirm · Esc to exit']}),
      afterFirstEnter: S.copyConfirm({marked: 0}),
      afterSecondEnter: badAfter[key],
    });
    const quotedOut = await quotedFinish.execute();
    assert.deepEqual([quotedOut.result, quotedOut.reason], ['failed', 'result-unconfirmed'], key);
  }
});
