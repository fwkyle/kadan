// Why: 리눅스 Claude Code는 응답 머리표로 `⏺` 대신 `●`를 쓴다. 완료 마커·API 오류·이어가기 멈춤 줄을 놓치지 않되,
// 도구 줄에 `●`를 쓰는 agy 화면을 완료·오류·멈춤으로 잘못 읽지 않는지 함께 고정한다. 화면은 모두 합성이다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {doneMarkerOf, findDoneMarkers} from '../src/done-marker.mjs';
import {claudeLimitLine, isResumeStopLine, CLAUDE_AUTO_CONTINUE_STOPPED, CLAUDE_LOGIN_TIMEOUT} from '../src/claude-limit-line.mjs';
import {currentErrorBlock} from '../src/watch-stop-phrases.mjs';
import {screenDisconnects} from '../src/watch.mjs';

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
