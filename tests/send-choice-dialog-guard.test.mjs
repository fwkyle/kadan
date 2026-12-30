// 일반 우편·발령도 사람 선택 창(Claude 계정 창·일반 선택 목록)에 글과 Enter를 넣지 않는다(KDN-TODO-077·126).
// 붙여넣기 전이면 아무것도 넣지 않고(not-sent, 보관 길), 붙여넣은 뒤 1초 사이에 떴으면 Enter만 누르지 않는다(unknown, 재전송 없음).
// 평소 우편이 막히면 더 큰 문제라, 막지 않아야 하는 화면을 막아야 하는 화면만큼 본다. 가짜 화면·격리 소켓만 쓴다.
import './helpers/isolated-home.mjs';
delete process.env.TMUX; delete process.env.TMUX_PANE;
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {sendTmux} from '../src/floor-tmux.mjs';
import {claudeLimitMenu} from '../src/claude-limit-menu.mjs';
import {choiceDialog, genericChoiceDialog} from '../src/choice-dialog.mjs';
import {isNotificationHold, isStorableMailHold} from '../src/notification-guard.mjs';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {readLedger} from '../src/ledger.mjs';
import * as C from './fixtures/choice-dialog-screens.mjs';
import * as Q from './fixtures/question-dialog-screens.mjs';

const RULE = '─'.repeat(80);
const FOOTER = '  ⏵⏵ bypass permissions on (shift+tab to cycle)';
const claude = (above, draft = ['']) => [...above, '', RULE, `❯ ${draft[0]}`, ...draft.slice(1).map(l => `  ${l}`), RULE, FOOTER].join('\n');
const codex = (above, draft = ['']) => [...above, '', `› ${draft[0]}`, ...draft.slice(1).map(l => `  ${l}`), '', '  gpt-6.1-sol high · 82% left · ~/work'].join('\n');
const NUMBERED = ['❯ 1. 첫째 안', '  2. 둘째 안', '  3. 셋째 안'];

const ACCOUNT_TITLE = 'This session belongs to another account';
const DIALOGS = {
  '계정 창(실측 A)': C.ACCOUNT_A,
  '계정 창(발췌 B)': C.ACCOUNT_B,
  '복사 확인 창': C.copyConfirm(),
  '4번째 선택지 확인 창': C.rememberConfirm(),
  '일반 선택 창': C.genericDialog(),
  // 계정 창으로는 모양이 확인되지 않지만 그 아래 선택 목록은 확인되는 화면(e4c76ce8-2).
  '계정 창 제목 아래 일반 선택 목록': C.genericDialog().replace('⏺ 앞선 응답 한 줄', `  ${ACCOUNT_TITLE}`),
  '한 줄이 빠진 계정 창': C.ACCOUNT_B.split('\n').filter(line => !line.includes('Started as')).join('\n'),
};
// 정상 화면과, 창 문구·번호 목록이 본문에 있는 화면. 모두 지금처럼 보낸다.
const NORMAL = {
  'Claude 빈 입력창': Q.IDLE,
  'Claude 응답 중': claude(['⏺ 살펴보는 중입니다.', '', '✻ Cogitating… (32s · ↓ 1.7k tokens · esc to interrupt)']),
  '응답에 번호 목록': claude(['⏺ 세 가지입니다:', '', ...NUMBERED.map(l => `  ${l}`)]),
  '계정 창 문구를 인용한 화면': C.QUOTED_IN_WORKER,
  '계정 창 문구를 인용한 감독 화면': C.QUOTED_IN_SUPERVISOR,
  '창이 닫히고 입력창이 돌아온 화면': C.ACCOUNT_THEN_COMPOSER,
  'codex 빈 입력창': codex(['• 끝냈습니다.']),
  'codex 응답 중': codex(['• Working (5m 12s • esc to interrupt)']),
  '모르는 선택 창(권한 확인 꼴)': Q.ARROW_OTHER_DIALOG,
  '빈 화면': '',
};
// 우편을 붙여넣은 뒤의 화면: 본문이 입력칸에 그대로 보인다.
const PASTED = {
  'Claude 입력칸에 번호 목록 본문': claude(['⏺ 네.'], ['고를 것:', ...NUMBERED]),
  'Claude 입력칸에 창 제목을 인용한 본문': claude(['⏺ 네.'], ['이 창이 떴다:', 'This session belongs to another account', '확인 바람']),
  'Claude 입력칸에 일반 선택 창을 인용한 본문': claude(['⏺ 네.'], ['이 창이 떴다:', ...C.genericDialog().split('\n')]),
  'Claude 입력칸에 계정 창 제목과 선택 목록을 인용한 본문': claude(['⏺ 네.'], [ACCOUNT_TITLE, ...C.genericDialog().split('\n')]),
  'Claude 입력칸에 질문 창 안내를 인용한 본문': claude(['⏺ 네.'], Q.SINGLE_ARROW.trimEnd().split('\n')),
  'Claude 접힌 붙여넣기': claude(['⏺ 네.'], ['[Pasted text #1 +40 lines]']),
  'codex 입력칸에 번호 목록 본문': codex(['• 네.'], ['고를 것:', ...NUMBERED]),
  'codex 입력칸에 일반 선택 창을 인용한 본문': codex(['• 네.'], ['이 창:', ...C.genericDialog().split('\n')]),
};
const VARIANTS = {
  '일반 우편': {},
  '감시 알림(5번째 강제 차례)': {notificationGuard: {force: true, humanIdleMs: 30_000}},
};

// after: 붙여넣은 뒤의 화면(안 주면 그대로). Error면 읽기 실패.
function pane(before, after = before) {
  const calls = [];
  let pasted = false;
  const run = args => {
    calls.push(args[0]);
    if (args[0] === 'capture-pane') {
      const screen = pasted ? after : before;
      if (screen instanceof Error) throw screen;
      return screen;
    }
    if (args[0] === 'display-message') return '0\n';
    if (args[0] === 'list-clients' || args[0] === 'show-options') return '';
    if (args[0] === 'paste-buffer') pasted = true;
    return '';
  };
  const count = name => calls.filter(c => c === name).length;
  return {run, calls, count};
}
const send = (p, extra = {}) => sendTmux('kadan-cd', '본문', {run: p.run, spawn: () => ({status: 0}), pid: 1, hrtime: () => 1n, ...extra});
function caught(fn) { try { fn(); } catch (error) { return error; } return null; }

for (const [variant, extra] of Object.entries(VARIANTS)) {
  test(`[077] 붙여넣기 전에 선택 창이 보이면 아무것도 넣지 않는다 (${variant})`, () => {
    for (const [name, screen] of Object.entries(DIALOGS)) {
      const p = pane(screen), error = caught(() => send(p, extra));
      assert.equal(error?.code, 'KADAN_CHOICE_DIALOG', name);
      assert.equal(error.delivery, 'not-sent', name);
      assert.deepEqual(p.calls, ['capture-pane'], `${name}: 화면 읽기 한 번뿐`);
      assert.equal(isNotificationHold(error), true, `${name}: 보류로 읽힌다`);
      assert.equal(isStorableMailHold(error), true, `${name}: 일반 우편은 보관 길로 간다`);
    }
  });

  test(`[126] 붙여넣은 뒤 1초 사이에 창이 뜨면 Enter를 누르지 않고 전달 불명확으로 남긴다 (${variant})`, () => {
    const late = {...DIALOGS, '선택 질문 창': Q.SINGLE_ARROW, '폴더 신뢰 창': C.TRUST_PROMPT};
    for (const [name, screen] of Object.entries(late)) {
      const p = pane(Q.IDLE, screen), error = caught(() => send(p, extra));
      assert.equal(p.count('paste-buffer'), 1, name);
      assert.equal(p.count('send-keys'), 0, `${name}: Enter 0회`);
      assert.equal(error?.delivery, 'unknown', name);
      assert.equal(error.sendStage, 'body-pasted', name);
      assert.match(error.message, /Enter는 보내지 않음/, name);
      assert.equal(isNotificationHold(error), false, `${name}: 다시 보내는 보류가 아니다`);
      assert.equal(isStorableMailHold(error), false, `${name}: 보관해 또 알리지 않는다`);
      // 감시AI 보고는 KADAN_CHOICE_DIALOG를 '아무것도 안 넣음'으로 읽고 다음 상위에 다시 보낸다(watch-report.mjs). 붙은 뒤에는 다른 코드다.
      assert.equal(error.code, 'KADAN_DIALOG_BEFORE_ENTER', name);
    }
  });

  test(`[회귀] 정상 입력창·응답 중·번호 목록 화면은 막지 않는다 (${variant})`, () => {
    for (const [name, screen] of Object.entries(NORMAL)) {
      const p = pane(screen);
      assert.equal(caught(() => send(p, extra)), null, name);
      assert.equal(p.count('paste-buffer'), 1, name);
      assert.equal(p.count('send-keys'), 1, name);
    }
  });

  test(`[회귀] 붙인 본문이 입력칸에 보이는 화면에서 Enter를 누른다 (${variant})`, () => {
    for (const [name, screen] of Object.entries(PASTED)) {
      const p = pane(Q.IDLE, screen);
      assert.equal(caught(() => send(p, extra)), null, name);
      assert.equal(p.count('send-keys'), 1, name);
    }
  });
}

test('[회귀] 제목 글자만 있고 창 모양이 확인되지 않는 화면은 지금처럼 보낸다', () => {
  const p = pane(['⏺ 앞 응답', '', '  This session belongs to another account', '  그리다 만 줄'].join('\n'));
  assert.equal(caught(() => send(p)), null);
  assert.equal(p.count('send-keys'), 1);
});

test('[회귀] 계정 창 제목 아래가 한도 선택 메뉴면 지금처럼 보낸다', () => {
  const screen = [`  ${ACCOUNT_TITLE}`, '', 'What do you want to do?', '', '❯ 1. Stop and wait for limit to reset',
    '  2. Wait here, then continue automatically at Oct 28, 11pm', '', 'Enter to confirm · Esc to cancel'].join('\n');
  // 이 표본이 한도 메뉴 제외를 실제로 지나는지 먼저 본다.
  assert.ok(claudeLimitMenu(screen) && genericChoiceDialog(screen) && choiceDialog(screen)?.kind === 'account');
  const p = pane(screen);
  assert.equal(caught(() => send(p)), null);
  assert.equal(p.count('send-keys'), 1);
});

test('[회귀] 화면을 읽지 못하면 앞·뒤 어느 쪽이든 지금처럼 보낸다', () => {
  for (const [before, after] of [[new Error('읽기 실패'), Q.IDLE], [Q.IDLE, new Error('읽기 실패')]]) {
    const p = pane(before, after);
    assert.equal(caught(() => send(p)), null);
    assert.equal(p.count('send-keys'), 1);
  }
});

test('[회귀] 부르는 쪽의 Enter 직전 확인(beforeEnter)이 먼저 답한다', () => {
  const p = pane(Q.IDLE, C.genericDialog());
  const error = caught(() => send(p, {beforeEnter: () => { throw Object.assign(new Error('Enter 직전 화면 변경'), {code: 'screen-changed-before-enter'}); }}));
  assert.equal(error.code, 'screen-changed-before-enter');
  assert.equal(error.delivery, 'unknown');
});

test('격리 실제 tmux: 선택 창에 멈춘 역할에 보낸 일반 우편은 창에 닿지 않고 보관된다', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-cd-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  const role = `cd-receiver-${process.pid}`, socket = `kadan-cd-${process.pid}`, received = path.join(home, 'received');
  const env = {...process.env, KADAN_HOME: home, KADAN_SOCKET: socket, KADAN_FLOOR: 'tmux', KADAN_WINDOW: 'none'};
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const command = (...args) => spawnSync(process.execPath, [cli, ...args], {env, encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe']});
  const receiver = path.join(home, 'receiver.mjs');
  // 메아리를 끄고 선택 창을 그린 뒤, 받은 바이트를 그대로 적는다.
  fs.writeFileSync(receiver, `import fs from 'node:fs';process.stdin.setRawMode(true);
process.stdout.write(${JSON.stringify(C.genericDialog().replaceAll('\n', '\r\n'))});
process.stdin.on('data', d => fs.appendFileSync(${JSON.stringify(received)}, d));`);
  let started = false;
  try {
    const begun = command('start', role, '--cmd', `'${process.execPath}' '${receiver}'`);
    assert.equal(begun.status, 0, begun.stderr); started = true;
    const shown = () => spawnSync('tmux', ['-L', socket, 'capture-pane', '-p', '-t', `=kadan-${role}:`], {env, encoding: 'utf8'}).stdout;
    for (const end = Date.now() + 5000; Date.now() < end && !/Enter to confirm/.test(shown());) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
    const sent = command('mail', role, '선택 창에 닿으면 안 되는 글');
    assert.equal(sent.status, 0, sent.stderr);
    assert.match(sent.stderr, /전송 보류: .*선택 창/);
    assert.equal(JSON.parse(sent.stdout).status, 'stored');
    assert.equal(fs.existsSync(received), false, '창에 한 글자도 들어가지 않는다');
    const row = readLedger(home).filter(e => e.kind === 'send').at(-1);
    assert.equal(row.transport, 'mailbox');
  } finally {
    if (started) command('stop', role);
    spawnSync('tmux', ['-L', socket, 'kill-server'], {env});
  }
});
