import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {STOP_PHRASES, STOP_ACTIONS, SUPERVISOR_ERROR_PATTERN, WORKER_PHRASES, phraseOfLine, phraseAction,
  agyQuotaLine, currentErrorBlock, currentStopPhrases} from '../src/watch-stop-phrases.mjs';
import {claudeLimitFooter, claudeLimitLine} from '../src/claude-limit-line.mjs';
import {foldedFenceAbove} from './fixtures/choice-dialog-screens.mjs';
import {waitingStopScreen} from '../src/watch-waiting-stop.mjs';
import {screenDisconnects, disconnectKind, DISCONNECT_ALERT_KINDS} from '../src/watch.mjs';

const read = p => fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8');

test('목록 항목은 id가 겹치지 않고 행동이 다섯 중 하나이며 낱말 또는 구조 판정 하나를 가진다', () => {
  const ids = STOP_PHRASES.map(p => p.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const p of STOP_PHRASES) {
    assert.ok(STOP_ACTIONS.includes(p.action), p.id);
    assert.equal(Boolean(p.pattern) !== Boolean(p.detect), true, `${p.id}: pattern 또는 detect 하나`);
    assert.ok(p.scope.length > 0 && p.sample, p.id);
  }
});

test('intervention.md 표가 목록의 모든 id를 참조한다(목록이 원본)', () => {
  const doc = read('skills/kadan-super/references/intervention.md');
  const missing = STOP_PHRASES.filter(p => !doc.includes('`' + p.id + '`')).map(p => p.id);
  assert.deepEqual(missing, [], '표에 없는 목록 id');
  assert.match(doc, /watch-stop-phrases\.mjs/);
});

test('감독 감시의 기존 판정 낱말은 목록으로 옮긴 뒤에도 같은 화면을 잡는다', () => {
  for (const text of ['stream disconnected', 'stream error', 'idle timeout waiting for SSE', 'Error running remote compact task',
    'Reconnecting...', '502 Bad Gateway', 'Provider unreachable', 'rate limit', 'No API key'])
    assert.equal(SUPERVISOR_ERROR_PATTERN.test(`• ${text} x`), true, text);
  for (const text of ['Working (5m 12s)', 'Context 67% used', '정상 대기']) assert.equal(SUPERVISOR_ERROR_PATTERN.test(text), false, text);
});

test('작업자 화면의 낱말 종류: 한도·설정·인증·끊김, 같은 목록을 작업자와 감독이 함께 쓴다', () => {
  const kind = text => disconnectKind(text);
  assert.equal(kind('Exceeded retry limit, last status: 429 Too Many Requests'), '한도');
  assert.equal(kind('No API key found'), '설정');
  assert.equal(kind('oauth/token request failed'), '인증');
  assert.equal(kind('• Reconnecting... 5/5 (1m 02s • esc to interrupt)'), '끊김');
  assert.deepEqual([...DISCONNECT_ALERT_KINDS].sort(), ['끊김', '설정', '인증', '한도']);
  const shared = WORKER_PHRASES.filter(p => p.scope.includes('supervisor')).map(p => p.id);
  for (const id of ['rate-limit-text', 'no-api-key', 'reconnecting', 'stream-error', 'bad-gateway']) assert.ok(shared.includes(id), id);
  assert.equal(phraseAction('설정'), 'replace-runner');
  assert.equal(phraseAction('한도'), 'auto-resume');
  assert.equal(phraseAction('끊김'), 'alert-supervisor');
  assert.equal(phraseOfLine('nothing here'), null);
});

test('시계 숫자만 다른 Reconnecting 줄은 같은 줄로 센다', () => {
  const a = screenDisconnects('x\n• Reconnecting... 2/5 (9m 34s • esc to interrupt)\n› Ask Codex to do anything');
  const b = screenDisconnects('x\n• Reconnecting... 3/5 (10m 34s • esc to interrupt)\n› Ask Codex to do anything');
  assert.deepEqual([...a.keys()], [...b.keys()]);
});

test('일하는 줄에 Working만 있고 오류 낱말이 없으면 잡지 않는다', () => {
  assert.equal(screenDisconnects('• Working (5m 12s • esc to interrupt)\n\n› Ask Codex to do anything\n').size, 0);
});

// ---- KDN-TODO-555: 접힌 우편 속 열린 코드 울타리가 그 아래 진짜 멈춤 줄을 묻지 않는다(choice-dialog와 같은 규칙) ----
const RULE = '─'.repeat(80);
const CLAUDE_BOX = [RULE, '❯ ', RULE, '  ⏵⏵ bypass permissions on (shift+tab to cycle)'];
const CODEX_BOX = ['› Ask Codex to do anything', '', '  gpt-6.1-sol high · ~/Dev/PROJ'];
const AGY_BOX = [RULE, '>', RULE, '  ? for shortcuts'];
const LIMIT = "⏺ You've hit your 5-hour limit · resets 3:10pm (Asia/Seoul)";
const FOOTER_PAIR = ['  ⚠ Usage limit reached · limit resets 3:10pm', '  Continuing automatically at 3:10pm · Esc to cancel'];
const AGY_LIMIT = '⚠ Individual quota reached. Please try again later. Resets in 1h15m59s.';
const CAPACITY_LINE = '■ Selected model is at capacity. Please try a different model.';
const ids = screen => [...currentStopPhrases(screen).values()].map(line => phraseOfLine(line)?.id);
// 이름 → [화면 아래쪽 줄, 그 화면을 멈춤으로 읽었는가]
const TAILS = {
  'Claude 한도 줄': [[LIMIT, '', ...CLAUDE_BOX], s => Boolean(claudeLimitLine(s, {alert: true})) && ids(s).includes('usage-limit')],
  'Claude 로그인 만료 줄': [['⏺ Login expired · Please run /login', '', ...CLAUDE_BOX], s => ids(s).includes('claude-login-expired')],
  'Claude 한도 바닥글': [[RULE, '❯ ', RULE, ...FOOTER_PAIR], s => Boolean(claudeLimitFooter(s)) && ids(s).includes('usage-limit')],
  '오류 덩어리': [['■ stream error', '', ...CODEX_BOX], s => Boolean(currentErrorBlock(s)) && ids(s).includes('stream-error')],
  '용량 초과': [[CAPACITY_LINE, '', ...CODEX_BOX], s => ids(s).includes('model-capacity')],
  'agy 한도': [[AGY_LIMIT, '', ...AGY_BOX], s => Boolean(agyQuotaLine(s)) && ids(s).includes('usage-limit')],
};
const FOLDED = fence => ['❯ qa-감독 → qa-작업자', '', '  ## 확인 결과', fence, '  결과: 같음', '  … +106 lines', ''];

test('KDN-TODO-555: 접힌 우편 속 열린 코드 울타리 아래의 한도·오류·멈춤 줄을 모두 읽는다', () => {
  for (const [name, [tail, read]] of Object.entries(TAILS)) {
    assert.equal(read(['❯ 계속', '', ...tail].join('\n')), true, `대조: 울타리 없는 ${name}`);
    for (const fence of ['  ```', '  ```text', '  ~~~']) {
      assert.equal(read([...FOLDED(fence), ...tail].join('\n')), true, `${name} ${fence}`);
      assert.equal(read([...FOLDED(fence).with(5, '  … +1 line (ctrl+o to expand)'), ...tail].join('\n')), true, `${name} 한 줄 접힘 ${fence}`);
      // 실측 화면(2026-12-10 계정 창 무경보)의 위쪽을 그대로 쓴다.
      assert.equal(read(foldedFenceAbove(tail.join('\n'), {response: false, fence})), true, `${name} 실측 윗부분 ${fence}`);
    }
  }
});

test('KDN-TODO-555: 실제로 열린 코드 블록 안의 인용은 위에 접힘 줄이 있어도 계속 거른다', () => {
  for (const [name, [tail, read]] of Object.entries(TAILS)) {
    const quoted = {
      '맨 앞 울타리': ['⏺ 화면은 이렇게 보입니다', '', '```'],
      '맨 앞 언어 지정 울타리': ['• 화면은 이렇게 보입니다', '', '```text'],
      '맨 앞 울타리 + 접힘 줄': ['⏺ 화면은 이렇게 보입니다', '', '```', '… +20 lines'],
      '우편 뒤 맨 앞 울타리 + 접힘 줄': ['❯ qa-감독 → qa-작업자', '```', '  … +20 lines'],
      '응답 안 들여쓴 울타리': ['⏺ 화면은 이렇게 보입니다', '', '  ```'],
      '응답 안 들여쓴 울타리 + 접힘 줄': ['⏺ 화면은 이렇게 보입니다', '', '  ```', '  … +20 lines'],
      '도구 출력 안 울타리 + 접힘 줄': ['⏺ Bash(cat screen.txt)', '  ```', '  ⎿  … +20 lines'],
      '접히지 않은 우편의 열린 울타리': ['❯ qa-감독 → qa-작업자', '', '  ```', '  화면 예시'],
      // 들여쓴 울타리 안에 첫 칸 대화 예시를 붙여 넣은 모양: 그 기호로 닫힌 것으로 보지 않는다(검수 74a82ac8-2).
      '들여쓴 울타리 안 첫 칸 ⏺': ['• 예시입니다', '  ```text', '⏺ example'],
      '들여쓴 울타리 안 첫 칸 ❯': ['• 예시입니다', '  ```text', '❯ previous input'],
      '들여쓴 울타리 안 첫 칸 ✻': ['• 예시입니다', '  ```text', '✻ Cooked for 9s'],
      '들여쓴 울타리 안 첫 칸 ❯ + 접힘 줄': ['⏺ 예시입니다', '  ```text', '❯ previous input', '  … +20 lines'],
      '접힌 우편 뒤 새로 연 울타리': [...FOLDED('  ```'), '⏺ 예시입니다', '```'],
    };
    for (const [how, above] of Object.entries(quoted)) assert.equal(read([...above, '', ...tail].join('\n')), false, `${name}: ${how}`);
  }
});

test('검수 74a82ac8-2: 들여쓴 코드 블록 안에 첫 칸 대화 기호가 있어도 닫는 줄 짝이 뒤집히지 않아 그 아래 진짜 멈춤을 읽는다', () => {
  const heads = ['  ⏺ example', '⏺ example', '● example', '❯ example', '✻ example'];
  for (const mid of heads) for (const indent of ['', '  ']) {
    const block = ['• example', `${indent}\`\`\`text`, mid, `${indent}\`\`\``];
    const screen = [...block, '', '■ Rate limit exceeded', '', '› '].join('\n');
    assert.deepEqual([screenDisconnects(screen).size, Boolean(waitingStopScreen(screen))], [1, true], `${indent.length}칸 ${mid}`);
    for (const [name, [tail, read]] of Object.entries(TAILS))
      assert.equal(read([...block, '', '❯ 계속', '', ...tail].join('\n')), true, `${name}: ${indent.length}칸 ${mid}`);
  }
});

test('검수 cf06955c-2: 우편 속 닫힌 코드 블록이 `… +N lines`를 인용해도 그 아래 진짜 멈춤을 읽는다', () => {
  const quote = (row, more = []) => ['❯ qa mail', '', '  ```text', '  command output', row, '  ```', ...more, ''];
  for (const row of ['  ordinary', '  … +106 lines', '     … +12 lines (ctrl+o to expand)']) {
    const heads = {
      '바로 아래': quote(row), '새 입력 뒤': [...quote(row), '❯ 계속', ''],
      '블록 두 개': quote(row, ['', '  ```', row, '  ```']),
      '뒤 블록은 접힘': quote(row, ['', '  ```', '  결과', '  … +20 lines']),
      '앞 블록은 접힘, 뒤 블록은 보임': ['❯ qa mail', '', '  ```', '  … +20 lines', '  ```text', row, '  ```', ''],
    };
    for (const [where, head] of Object.entries(heads)) {
      for (const [name, [tail, read]] of Object.entries(TAILS))
        assert.equal(read([...head, ...tail].join('\n')), true, `${name}: ${where} ${row}`);
      const error = [...head, '■ Rate limit exceeded', '', '› '].join('\n');
      assert.deepEqual([screenDisconnects(error).size, Boolean(waitingStopScreen(error))], [1, true], `${where} ${row}`);
    }
    // 닫는 줄이 없는 인용 안의 멈춤 글은 접힘 줄이 있어도 새로 연 울타리면 그대로 거른다.
    for (const [name, [tail, read]] of Object.entries(TAILS)) {
      if (name === 'Claude 한도 바닥글') continue; // 입력창 아래 줄이라 위쪽 울타리와 무관하다
      assert.equal(read([...quote(row), '⏺ 예시', '', '  ```text', ...tail].join('\n')), false, `${name}: 새로 연 인용 ${row}`);
    }
  }
});
