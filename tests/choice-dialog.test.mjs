import test from 'node:test';
import assert from 'node:assert/strict';
import {accountSwitchDialog, accountCopyConfirm, genericChoiceDialog, choiceDialog, scrubAccount} from '../src/choice-dialog.mjs';
import {claudeLimitMenu} from '../src/claude-limit-menu.mjs';
import {hasTrustPrompt} from '../src/floor-tmux.mjs';
import * as S from './fixtures/choice-dialog-screens.mjs';

test('실측 변형 A·B는 계정 창이다: 계정 줄·선택지·❯ 위치·Copy 줄을 읽는다', () => {
  for (const [name, screen] of [['A', S.ACCOUNT_A], ['B', S.ACCOUNT_B]]) {
    const dialog = accountSwitchDialog(screen);
    assert.ok(dialog, name);
    assert.equal(dialog.differsBy, 'account');
    assert.equal(dialog.started, S.STARTED);
    assert.equal(dialog.nowLabel, 'Logged in as');
    assert.equal(dialog.now, S.NOW);
    assert.deepEqual(dialog.options, ['Exit Claude Code', 'Change login', `Copy to ${S.NOW} and continue`], name);
    assert.equal(dialog.marked, 0);
    assert.deepEqual(dialog.copy, {index: 2, account: S.NOW});
    assert.equal(choiceDialog(screen).kind, 'account');
  }
  // 바닥 줄이 달라도(변형 A·B) 같은 창이면 지문이 같다.
  assert.equal(accountSwitchDialog(S.ACCOUNT_A).fingerprint, accountSwitchDialog(S.ACCOUNT_B).fingerprint);
});

test('계정 창: ❯만 옮겨도 같은 지문이고, 선택지·계정이 다르면 다른 지문이다', () => {
  const base = accountSwitchDialog(S.accountDialog());
  assert.equal(accountSwitchDialog(S.accountDialog({marked: 2})).fingerprint, base.fingerprint);
  assert.equal(accountSwitchDialog(S.accountDialog({marked: 2})).marked, 2);
  assert.notEqual(accountSwitchDialog(S.accountDialog({copyTo: '<계정C>'})).fingerprint, base.fingerprint);
});

test('계정 창 변형: organization 제목, Using 줄, Copy 줄 없음, Copy 줄 둘', () => {
  assert.equal(accountSwitchDialog(S.accountDialog({title: 'This session belongs to another organization'})).differsBy, 'organization');
  const apiKey = accountSwitchDialog(S.accountDialog({nowLine: '  Using         <키 이름>', options: ['Exit Claude Code']}));
  // 선택지가 하나뿐이어도 창이다(코드상 Exit는 항상 있고 나머지는 조건부다).
  assert.equal(apiKey.nowLabel, 'Using');
  assert.equal(apiKey.copy, null);
  const two = accountSwitchDialog(S.accountDialog({options: ['Exit Claude Code', `Copy to ${S.NOW} and continue`, 'Copy to <계정C> and continue']}));
  assert.equal(two.copy, null);
});

test('계정 창이 아닌 화면: 인용(작업자·감독), 코드 인용, 일하는 중, 고른 뒤 입력창이 다시 나온 화면', () => {
  for (const [name, screen] of Object.entries({작업자인용: S.QUOTED_IN_WORKER, 감독인용: S.QUOTED_IN_SUPERVISOR, 코드인용: S.FENCED,
    일하는중: S.WORKING, 고른뒤: S.ACCOUNT_THEN_COMPOSER})) {
    assert.equal(accountSwitchDialog(screen), null, name);
    assert.equal(choiceDialog(screen), null, name);
  }
});

test('계정 창 구조가 어긋나면 아니다: 계정 줄 없음, ❯ 없음·둘, Exit 줄 없음, 목록 아래 글 3줄', () => {
  const lines = S.ACCOUNT_B.split('\n');
  const without = text => lines.filter(line => !line.includes(text)).join('\n');
  assert.equal(accountSwitchDialog(without('Started as')), null);
  assert.equal(accountSwitchDialog(without('Logged in as')), null);
  assert.equal(accountSwitchDialog(without('Exit Claude Code')), null);
  assert.equal(accountSwitchDialog(S.ACCOUNT_B.replace('❯', ' ')), null);
  assert.equal(accountSwitchDialog(S.ACCOUNT_B.replace('    Change login', '  ❯ Change login')), null);
  assert.equal(accountSwitchDialog(`${S.ACCOUNT_B}\n다음 글\n또 다음 글`), null);
  assert.equal(accountSwitchDialog(null), null);
});

test('2단계 복사 확인 창: 계정과 선택지 순서·❯ 위치를 읽고, 선택지가 다르면 아니다', () => {
  const confirm = accountCopyConfirm(S.copyConfirm());
  assert.deepEqual(confirm, {account: S.NOW, options: ['Continue', 'Go Back'], marked: 1, strict: true});
  assert.equal(accountCopyConfirm(S.copyConfirm({marked: 0})).marked, 0);
  assert.deepEqual(accountCopyConfirm(S.copyConfirm({options: ['Go Back', 'Continue'], marked: 0})).options, ['Go Back', 'Continue']);
  assert.equal(accountCopyConfirm(S.copyConfirm({options: ['Continue', 'Exit']})), null);
  assert.equal(accountCopyConfirm(S.copyConfirm({options: ['Continue', 'Go Back', 'Other']})), null);
  assert.equal(accountCopyConfirm(S.ACCOUNT_A), null);
  assert.equal(accountCopyConfirm(`${S.copyConfirm()}\n\n❯ \n`), null);
});

test('일반 선택 창: ❯ 목록 + 바닥 줄이 화면 끝일 때만, ❯ 위치가 바뀌면 다른 지문', () => {
  const first = genericChoiceDialog(S.genericDialog());
  assert.ok(first);
  assert.match(first.line, /1\. Default \(recommended\) \/ Enter to confirm · Esc to exit/u);
  assert.equal(choiceDialog(S.genericDialog()).kind, 'generic');
  assert.notEqual(genericChoiceDialog(S.genericDialog({marked: 1})).fingerprint, first.fingerprint);
  assert.ok(genericChoiceDialog(S.genericDialog({footer: '  Enter to confirm · Esc to cancel'})));
  assert.ok(genericChoiceDialog(S.genericDialog({footer: ' Not answered yet · ↓ after a second'})));
  // 바닥 줄 아래에 글이 더 있으면(입력창·응답) 아니다. 바닥 줄이 다른 안내면 아니다.
  assert.equal(genericChoiceDialog(`${S.genericDialog()}\n\n❯ \n`), null);
  assert.equal(genericChoiceDialog(S.genericDialog({footer: '  Esc to cancel · Tab to amend'})), null);
  assert.equal(genericChoiceDialog(S.FENCED_GENERIC), null);
  assert.equal(genericChoiceDialog(S.WORKING_IN_LIST), null);
  // 선택지가 하나뿐이거나 표시가 없는 덩어리는 목록이 아니다.
  assert.equal(genericChoiceDialog('  ❯ 1. Only\n\n  Enter to confirm · Esc to exit'), null);
  assert.equal(genericChoiceDialog('  1. One\n  2. Two\n\n  Enter to confirm · Esc to exit'), null);
});

test('한도 선택 메뉴와 폴더 신뢰 창은 새 판정이 집지 않는다(기존 경로가 맡는다)', () => {
  assert.ok(claudeLimitMenu(S.LIMIT_MENU));
  assert.equal(choiceDialog(S.LIMIT_MENU), null);
  assert.equal(hasTrustPrompt(S.TRUST_PROMPT), true);
  assert.equal(choiceDialog(S.TRUST_PROMPT), null);
});

test('계정을 모르는 제목의 계정 창은 일반 선택 창으로 읽히고 경보 줄에 계정 주소가 남지 않는다', () => {
  const screen = S.accountDialog({title: 'This session is owned by someone else', marked: 2, footer: ['', '  Enter to confirm · Esc to exit'],
    copyTo: 'someone@example.test'});
  const dialog = choiceDialog(screen);
  assert.equal(dialog.kind, 'generic');
  assert.doesNotMatch(dialog.line, /@/u);
  assert.equal(scrubAccount('Copy to a.b@example.test and continue'), 'Copy to <계정> and continue');
});

// 2026-12-10 실측: 위쪽 우편 본문의 열린 코드 울타리를 Claude가 `… +N lines`로 접어 닫는 울타리가 화면에 없다. 그 뒤 새 응답
// (`⏺`, 줄 맨 앞)이 이어졌으면 그 울타리는 이미 지난 글이다 — 화면 끝의 실제 창을 인용으로 보지 않는다.
test('접힌 열린 울타리 뒤 새 응답이 이어진 화면 끝의 창은 실제 창이다(계정 창·확인 창·일반 창·제목만)', () => {
  const account = accountSwitchDialog(S.ACCOUNT_AFTER_FOLDED_FENCE);
  assert.ok(account, '계정 창');
  assert.equal(account.strict, true);
  assert.equal(choiceDialog(S.ACCOUNT_AFTER_FOLDED_FENCE)?.kind, 'account');
  const copy = accountCopyConfirm(S.foldedFenceAbove(S.copyConfirm()));
  assert.ok(copy && copy.strict, '복사 확인 창');
  const remember = accountCopyConfirm(S.foldedFenceAbove(S.rememberConfirm()));
  assert.ok(remember && remember.strict, '4번째 선택지 확인 창');
  assert.ok(genericChoiceDialog(S.foldedFenceAbove(S.genericDialog())), '일반 선택 창');
  assert.equal(choiceDialog(S.foldedFenceAbove(S.genericDialog()))?.kind, 'generic');
  const titleOnly = S.foldedFenceAbove(S.accountDialog().replace(/^ {2}Started as.*\n/mu, ''));
  assert.equal(accountSwitchDialog(titleOnly), null);
  assert.match(choiceDialog(titleOnly)?.line ?? '', /모양 확인 안 됨/u);
});

test('진짜 코드 울타리 안의 창은 위에 접힘 표시가 있어도 여전히 거절한다', () => {
  const dialog = S.accountDialog();
  const rejected = {
    '새 응답이 울타리 앞에 있음': ['⏺ 이렇게 보입니다:', '', '  ```', '  … +20 lines', '', dialog],
    '울타리 바로 뒤': ['⏺ 이렇게 보입니다:', '', '```', dialog],
    '들여쓴 ⏺는 응답 줄이 아니라 울타리 안 글': ['⏺ 이렇게 보입니다:', '```', '  ⏺ 인용한 줄', dialog],
    '도구 줄(⎿)은 새 응답이 아님': ['⏺ Bash(x)', '  ```', '  ⎿  … +20 lines', dialog],
  };
  for (const [name, lines] of Object.entries(rejected)) {
    const screen = lines.join('\n');
    assert.equal(accountSwitchDialog(screen), null, name);
    assert.equal(choiceDialog(screen), null, name);
    assert.equal(accountCopyConfirm(lines.slice(0, -1).concat(S.copyConfirm()).join('\n')), null, `${name} 확인 창`);
  }
  assert.equal(genericChoiceDialog(S.FENCED_GENERIC), null);
  // 울타리 뒤 새 응답이 이어져도 그 아래에 입력창이 다시 나온 화면은 창이 아니다.
  assert.equal(accountSwitchDialog(`${S.ACCOUNT_AFTER_FOLDED_FENCE}\n\n❯ \n${'─'.repeat(80)}`), null);
});
