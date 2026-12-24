// Why: 리눅스 Claude Code는 응답 머리표로 `⏺` 대신 `●`를 쓴다. 완료 마커·API 오류·이어가기 멈춤 줄을 놓치지 않되,
// 도구 줄에 `●`를 쓰는 agy 화면을 완료·오류·멈춤으로 잘못 읽지 않는지 함께 고정한다. 화면은 모두 합성이다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {doneMarkerOf, findDoneMarkers} from '../src/done-marker.mjs';
import {claudeLimitLine, claudeLimitFooter, isResumeStopLine, CLAUDE_AUTO_CONTINUE_STOPPED, CLAUDE_LOGIN_TIMEOUT} from '../src/claude-limit-line.mjs';
import {currentErrorBlock, currentUsageLimit} from '../src/watch-stop-phrases.mjs';
import {screenDisconnects} from '../src/watch.mjs';
import {autoContinueStop} from '../src/watch-auto-continue-resume.mjs';
import {stableScreenText} from '../src/idle-screen-clock.mjs';
import {accountSwitchDialog, choiceDialog, normalPromptAtEnd} from '../src/choice-dialog.mjs';
import {assertNoChoiceDialog} from '../src/commands/watch.mjs';
import * as D from './fixtures/choice-dialog-screens.mjs';

const RULE = '─'.repeat(40);
const CLAUDE = `${RULE}\n❯ \n${RULE}\n  ⏵⏵ bypass permissions on (shift+tab to cycle)\n`;
const AGY = `${RULE}\n>\n${RULE}\n? for shortcuts                    fixture-model\n`;
const TURN = '✻ Baked for 8m 22s · done 6:12 PM';
const SLEEP = 'API Error: Your computer went to sleep mid-response. Retry to continue.';
const AUTO = 'Automatic continue stopped · your login changed or ended · send a prompt to continue';
const LOGIN = 'Login reached its time limit · Please run /login';
const screen = (...rows) => rows.join('\n');
const stops = text => [...screenDisconnects(text).values()];

test('● 완료 마커: ⏺·• 와 똑같이 읽는다', () => {
  for (const head of ['●', '⏺', '•']) {
    assert.deepEqual(doneMarkerOf(`${head} KADAN:DONE card-a ok`), {taskId: 'card-a', result: 'ok'}, head);
  }
  assert.deepEqual(findDoneMarkers(screen('● 끝냈습니다.', '● KADAN:DONE card-a failed', '', CLAUDE)),
    [{taskId: 'card-a', result: 'failed'}]);
});

test('● API Error(절전 중단): 현재 오류 덩어리로 읽고 멈춤으로 알린다', () => {
  for (const head of ['●', '⏺']) {
    const text = screen('❯ 이어서 해 줘', '', `${head} ${SLEEP}`, '', TURN, '', CLAUDE);
    assert.equal(currentErrorBlock(text, {claudeHead: true})?.head, `${head} ${SLEEP}`, head);
    assert.equal(stops(text).length, 1, head);
  }
});

test('● 자동 계속 멈춤·로그인 시간 초과: 이어가기 멈춤 줄로 읽는다', () => {
  for (const head of ['●', '⏺']) {
    assert.match(`${head} ${AUTO}`, CLAUDE_AUTO_CONTINUE_STOPPED);
    assert.match(`${head} ${LOGIN}`, CLAUDE_LOGIN_TIMEOUT);
    for (const line of [AUTO, LOGIN]) {
      const text = screen('❯ 이어서 해 줘', '', TURN, '', `${head} ${line}`, '', CLAUDE);
      assert.equal(claudeLimitLine(text)?.line, `${head} ${line}`);
      assert.deepEqual(stops(text), [`${head} ${line}`]);
    }
  }
});

test('Claude 전용 줄은 codex 머리표(•)로 넓히지 않는다', () => {
  assert.equal(isResumeStopLine(`• ${AUTO}`), false);
  assert.equal(isResumeStopLine(`• ${LOGIN}`), false);
  assert.equal(currentErrorBlock(screen('❯ 이어서', '', `• ${SLEEP}`, '', TURN, '', CLAUDE), {claudeHead: true}), null);
});

test('● 응답 안의 인용은 ⏺ 와 같이 멈춤으로 읽지 않는다', () => {
  for (const head of ['●', '⏺']) {
    assert.deepEqual(stops(screen(`${head} 아래는 화면 예시다`, '', `${head} ${AUTO}`, '', CLAUDE)), [], `${head} 멈춤 줄`);
    assert.deepEqual(stops(screen(`${head} 아래는 화면 예시다`, `${head} ${SLEEP}`, '', TURN, '', CLAUDE)), [], `${head} 오류 줄`);
  }
});

// agy는 도구 줄을 `● Ran (명령)`·`● Read(파일)` 꼴로 쓴다. 낱말이 도구 줄 안에 있거나 그 출력(들여쓴 줄)에 있어도 판정이 생기면 안 된다.
const TOOL_LINES = [
  '● Bash(echo KADAN:DONE card-a ok)', '● Ran (echo "KADAN:DONE card-a ok") (ctrl+o to expand)', '● Read(KADAN:DONE card-a ok.md)',
  `● Bash(echo '${SLEEP}')`, `● Ran (rg "${AUTO}")`, `● Read(${LOGIN})`, '● Explored 1 file (AGENTS.md) (ctrl+o to expand)',
];
test('agy 도구 줄: 완료 마커·오류·이어가기 멈춤으로 읽지 않는다', () => {
  for (const line of TOOL_LINES) {
    assert.equal(doneMarkerOf(line), null, line);
    assert.equal(isResumeStopLine(line), false, line);
    for (const composer of [AGY, CLAUDE]) {
      const text = screen('> 확인해 줘', '', line, '', composer);
      assert.deepEqual(findDoneMarkers(text), [], line);
      assert.equal(currentErrorBlock(text, {claudeHead: true}), null, line);
      assert.equal(claudeLimitLine(text), null, line);
      assert.deepEqual(stops(text), [], line);
    }
  }
});
test('agy 도구 출력: 도구 줄 아래 들여쓴 오류·멈춤 문구는 판정하지 않는다', () => {
  for (const line of [SLEEP, AUTO, LOGIN, `● ${AUTO}`, `● ${LOGIN}`, `● ${SLEEP}`]) {
    for (const composer of [AGY, CLAUDE]) {
      const text = screen('> 확인해 줘', '', '● Ran (cat screen.log) (ctrl+o to expand)', `  ${line}`, '', composer);
      assert.equal(currentErrorBlock(text, {claudeHead: true}), null, line);
      assert.equal(claudeLimitLine(text), null, line);
      assert.deepEqual(stops(text), [], line);
    }
  }
});

test('agy 도구 출력: 들여쓴 `● KADAN:DONE`은 완료가 아니고, 줄 맨 앞 머리표와 머리표 없는 들여쓴 줄은 그대로 읽는다', () => {
  for (const head of ['●', '⏺', '•']) {
    for (const indent of ['  ', '    ', '\t']) {
      assert.equal(doneMarkerOf(`${indent}${head} KADAN:DONE card-a ok`), null, `${JSON.stringify(indent)}${head}`);
    }
  }
  assert.deepEqual(doneMarkerOf('  KADAN:DONE card-a ok'), {taskId: 'card-a', result: 'ok'});
  for (const composer of [AGY, CLAUDE]) {
    const text = screen('> 확인해 줘', '', '● Ran (cat screen.log) (ctrl+o to expand)', '  ● KADAN:DONE card-a ok', '', composer);
    assert.deepEqual(findDoneMarkers(text), []);
    // 같은 화면에 진짜 응답이 있으면 그 줄만 읽는다.
    assert.deepEqual(findDoneMarkers(`${text}● KADAN:DONE card-b failed\n`), [{taskId: 'card-b', result: 'failed'}]);
  }
});

// ---- 자동 재개·쉬는 화면·선택 창·한도 줄의 나머지 자리(TODO:KDN-TODO-873) ----
const linux = text => text.replaceAll('⏺', '●');

test('자동 재개 판정: 줄 맨 앞 ●·⏺ 멈춤 줄만 대상이고, 들여쓴 줄·codex 머리표·agy 도구 줄은 아니다', () => {
  const stopScreen = (line, ...below) => screen('❯ 이어서 해 줘', '', TURN, '', line, '', ...below, CLAUDE);
  for (const head of ['●', '⏺']) {
    assert.equal(autoContinueStop(stopScreen(`${head} ${AUTO}`))?.line, `${head} ${AUTO}`, head);
    assert.equal(autoContinueStop(stopScreen(`  ${head} ${AUTO}`)), null, `들여쓴 ${head}`);
    assert.equal(autoContinueStop(stopScreen(`${head} ${LOGIN}`)), null, `${head} 로그인 시간 초과`);
    for (const below of [`${head} 이어서 진행했다.`, `${head} Grooving… (32s · ↓ 1.7k tokens)`, '  ⎿  Running… (4s)', TURN]) {
      assert.equal(autoContinueStop(stopScreen(`${head} ${AUTO}`, below, '')), null, `${head} 아래 ${below}`);
    }
  }
  assert.equal(autoContinueStop(stopScreen(`• ${AUTO}`)), null);
  for (const line of TOOL_LINES) {
    for (const composer of [AGY, CLAUDE]) assert.equal(autoContinueStop(screen('> 확인해 줘', '', line, '', composer)), null, line);
  }
});

test('쉬는 화면 지문: 자동 압축 안내 줄은 ●도 빼고, agy 도구 줄은 남긴다', () => {
  const notice = 'Compacted while idle, before the prompt cache expired · turn off with "idleCompaction": false in settings.json';
  const base = stableScreenText(screen('● 끝냈습니다.', '', CLAUDE));
  for (const head of ['●', '⏺']) assert.equal(stableScreenText(screen('● 끝냈습니다.', `${head} ${notice}`, '', CLAUDE)), base, head);
  const tool = `● Ran (rg "${notice}")`;
  assert.ok(stableScreenText(screen('● 끝냈습니다.', tool, '', CLAUDE)).includes(tool));
});

test('선택 창: 리눅스 화면도 접힌 우편 울타리 뒤 새 응답(●)이 이어지면 화면 끝의 실제 창을 알아본다', () => {
  for (const text of [D.ACCOUNT_AFTER_FOLDED_FENCE, linux(D.ACCOUNT_AFTER_FOLDED_FENCE)]) assert.equal(accountSwitchDialog(text)?.strict, true);
  // 우편이 아닌 응답 안의 들여쓴 울타리: 접힘 줄로는 닫히지 않고 다음 응답 머리표에서만 닫힌다.
  const afterReply = head => screen(`${head} 예시입니다:`, '  ```', '  결과: 같음', `${head} 이어서 진행합니다.`, '', D.accountDialog());
  for (const head of ['●', '⏺']) assert.equal(accountSwitchDialog(afterReply(head))?.strict, true, head);
  assert.equal(accountSwitchDialog(linux(D.FENCED)), null, '울타리 안 인용은 창이 아니다');
});

test('선택 창: 여는 울타리가 화면 밖으로 밀려 닫는 울타리만 남아도, 그 아래 ● 응답에서 풀려 창을 알아보고 감시기 전송을 보류한다', () => {
  const held = text => {
    try { assertNoChoiceDialog({read: () => text, alive: () => true}, 'kadan-qa-worker'); return null; } catch (error) { return error.code; }
  };
  const scrolled = (head, dialog) => screen('  const x = 1;', '  ```', '', `${head} 이어서 진행합니다.`, '', dialog);
  for (const head of ['●', '⏺']) {
    for (const [kind, dialog] of [['account', D.accountDialog()], ['generic', D.genericDialog()]]) {
      assert.equal(choiceDialog(scrolled(head, dialog))?.kind, kind, `${head} ${kind}`);
      assert.equal(held(scrolled(head, dialog)), 'KADAN_CHOICE_DIALOG', `${head} ${kind} 전송 보류`);
    }
  }
  // agy가 창 문구를 읽어 찍은 화면은 창이 아니라 보류하지 않는다.
  const quoted = D.accountDialog().split('\n').map(line => `  ${line}`);
  for (const tail of [['● Ran (npm test) (ctrl+o to expand)', '', AGY], [AGY]]) {
    const text = screen('● Ran (cat screen.log) (ctrl+o to expand)', '  ```', ...quoted, '', ...tail);
    assert.equal(choiceDialog(text), null);
    assert.equal(held(text), null);
  }
});

test('선택 창: 줄 맨 앞 ● 줄(응답·agy 도구 줄)은 대화 글이고, 들여쓴 ●는 창·바닥글의 표시로 둔다', () => {
  const title = 'This session belongs to another account';
  for (const line of ['● 이어서 진행합니다.', '● Ran (npm test) (ctrl+o to expand)']) {
    assert.equal(choiceDialog(screen(title, '', line)), null, line);
    assert.equal(choiceDialog(screen('  ❯ 1. Default', line, '', '  Enter to confirm · Esc to exit')), null, line);
    assert.equal(normalPromptAtEnd(`${CLAUDE}\n${line}\n`), false, `입력창 아래 ${line}`);
  }
  assert.equal(normalPromptAtEnd(`${CLAUDE}              ● high · /effort\n`), true, '바닥글의 강도 표시');
  assert.equal(normalPromptAtEnd(screen('● How is Claude doing this session? (optional)', '  1: Bad    2: Fine   3: Good   0: Dismiss', '', CLAUDE)), true);
});

test('한도 줄: agy가 인용한 Claude 한도 화면 뒤에 도구 줄이 이어지면 한도가 아니고, 바닥글의 들여쓴 ●는 한도를 가리지 않는다', () => {
  const limit = "You've hit your session limit · resets 12:40pm (Asia/Seoul)";
  const quoted = ['● Ran (kadan read qa-worker) (ctrl+o to expand)', '  ❯ 이어서 해 줘', `    ⎿  ${limit}`, '', `  ${RULE}`, '  ❯ ', `  ${RULE}`, ''];
  const later = screen(...quoted, '● Ran (npm test) (ctrl+o to expand)', '', AGY);
  assert.equal(claudeLimitLine(later), null);
  assert.deepEqual(stops(later), []);
  const real = `${screen('❯ 이어서 해 줘', `  ⎿  ${limit}`, '', CLAUDE)}              ● high · /effort\n`;
  assert.equal(claudeLimitLine(real)?.line, `⎿  ${limit}`);
});

// agy가 인용할 Claude 화면 다섯 꼴(들여쓰지 않으면 Claude 자신의 멈춤이다).
const CLAUDE_LIMIT = "You've hit your session limit · resets 12:40pm (Asia/Seoul)";
const inner = '─'.repeat(30);
const LIMIT_FOOTER = ['⚠ Usage limit reached · limit resets 12:40pm',
  'Continuing automatically at 12:40pm · Esc to cancel'];
const CLAUDE_STOPS = {
  '한도 줄': ['❯ 이어서 해 줘', `  ⎿  ${CLAUDE_LIMIT}`, '', inner, '❯ ', inner],
  '한도 줄 + 상태 줄': ['❯ 이어서 해 줘', `  ⎿  ${CLAUDE_LIMIT}`, '', inner, '❯ ', inner, '  Opus 5.6 | ctx:28%'],
  '바닥글 짝': ['⏺ 끝냈습니다.', '', inner, '❯ ', inner, ...LIMIT_FOOTER.map(line => `  ${line}`)],
  '자동 계속 멈춤': ['❯ 이어서 해 줘', '', TURN, '', `⏺ ${AUTO}`, '', inner, '❯ ', inner],
  '로그인 시간 초과': ['❯ 이어서 해 줘', '', TURN, '', `● ${LOGIN}`, '', inner, '❯ ', inner],
};
test('한도 줄: agy가 인용한 Claude 한도·바닥글·멈춤 화면 뒤에 agy 입력칸만 있어도 한도가 아니고, 같은 화면의 Claude 자신은 한도다', () => {
  const typing = AGY.replace('\n>\n', '\n> 이어서 확인\n  둘째 줄\n');
  const working = AGY.replace('? for shortcuts', 'esc to cancel');
  for (const [name, rows] of Object.entries(CLAUDE_STOPS)) {
    // 대조군: 들여쓰지 않은 같은 화면은 Claude 자신의 멈춤이다.
    assert.equal(stops(screen(...rows, '')).length, 1, `${name} 자기 화면`);
    for (const [box, composer] of Object.entries({AGY, typing, working}))
    for (const gap of [[''], [], ['', '  화면을 확인했습니다.', '']]) {
      const quoted = screen('> 확인해 줘', '', '● Ran (kadan read qa-worker) (ctrl+o to expand)',
        ...rows.map(line => `  ${line}`), ...gap, composer);
      const label = `${name} ${box} ${JSON.stringify(gap)}`;
      assert.equal(claudeLimitLine(quoted), null, label);
      assert.equal(claudeLimitFooter(quoted), null, label);
      assert.deepEqual(stops(quoted), [], label);
      assert.equal(currentUsageLimit(quoted), null, label);
    }
  }
});

test('한도 줄: Claude 바닥글에 `>`로 시작하는 줄이 있어도 가로선으로 닫힌 입력칸이 아니면 진짜 한도를 놓치지 않는다', () => {
  const limit = "You've hit your session limit · resets 12:40pm (Asia/Seoul)";
  for (const line of ['> custom status', '  > main', '>']) {
    const real = screen('❯ 이어서 해 줘', `  ⎿  ${limit}`, '', RULE, '❯ ', RULE, line, '  ⏵⏵ bypass permissions on', '');
    assert.equal(claudeLimitLine(real)?.line, `⎿  ${limit}`, line);
  }
});

test('TODO-978 한도 줄: agy 입력칸이 화면 밖으로 밀려 보이지 않아도 들여써 인용한 Claude 화면은 한도가 아니다(합성 화면)', () => {
  const tool = '● Ran (kadan read qa-worker) (ctrl+o to expand)';
  for (const [name, rows] of Object.entries(CLAUDE_STOPS)) {
    assert.equal(stops(screen(...rows, '')).length, 1, `${name} 자기 화면`);
    const quoted = rows.map(line => `  ${line}`);
    // 위: 도구 줄까지 보임 / 도구 줄도 밀려 나감. 아래: 인용이 화면 끝 / agy 입력칸의 윗줄만 보임.
    for (const above of [['> 확인해 줘', '', tool], []]) for (const below of [[], ['', RULE], ['', RULE, '>']]) {
      const text = screen(...above, ...quoted, ...below), label = `${name} ${above.length} ${below.length}`;
      assert.equal(claudeLimitLine(text), null, label);
      assert.equal(claudeLimitFooter(text), null, label);
      assert.deepEqual(stops(text), [], label);
      assert.equal(currentUsageLimit(text), null, label);
      assert.equal(autoContinueStop(text), null, label);
    }
  }
});

test('TODO-978 한도 줄: 고정본의 실제·합성 Claude 화면은 입력창이 모두 첫 칸이라 판정이 그대로다', () => {
  const files = ['claude-limit-screens.json', 'claude-limit-incident-screens.json'];
  let limits = 0;
  for (const file of files) {
    const screens = JSON.parse(fs.readFileSync(new URL(`./fixtures/${file}`, import.meta.url), 'utf8'));
    for (const [name, text] of Object.entries(screens)) {
      if (!name.startsWith('pos-') && !name.startsWith('real-')) continue;
      limits++;
      assert.ok(claudeLimitLine(text) || claudeLimitFooter(text), `${file} ${name}`);
    }
  }
  assert.ok(limits >= 12, `확인한 한도 화면 ${limits}개`);
});
