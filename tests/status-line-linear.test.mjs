import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {isDeepStrictEqual} from 'node:util';
import {readStatusLine, workingClockText, backgroundMarker, lastInputLine} from '../src/watch-status-line.mjs';
import {CLAUDE_WORKING_WORDS, claudeLimitFooter, isClaudeTitleRule} from '../src/claude-limit-line.mjs';
import {choiceDialog, dialogSample, genericChoiceDialog, scrubAccount} from '../src/choice-dialog.mjs';
import {readToolTimeout} from '../src/watch-tool-timeout.mjs';
import {currentStopPhrases} from '../src/watch-stop-phrases.mjs';

// 화면 한 줄에 빈칸이 아주 길면 상태 줄 판정이 제곱 시간으로 느려졌다(KDN-TODO-1053). 이웃한 두 반복이 같은 빈칸을 나눠 갖던 식을
// 선형으로 바꾸되 판정은 그대로여야 한다. 아래 OLD는 바꾸기 전 식 그대로이고, 제품 판정과 짧은 줄 전부를 대조하는 기준이다.
const OLD = {
  codexWorking: /^\s*•\s*Working\s*\(([^()•]*?)\s*•[^()]*esc to interrupt/iu,
  claudeWorking: /^\s*[✻✶✳✢✽·*⏺]\s+\S{1,120}(?:…|\.\.\.)\s*\(([^()·]*?)\s*(?:·|\))/u,
  toolRunning: /^\s*⎿\s+Running(?:…|\.\.\.)\s*\(([^()·]*?)\s*(?:·|\))/u,
  codexInput: /^\s*›\s*(?:Ask Codex to do anything)?\s*$/u,
  background: /^[✻✶✳✢✽]\s+\S+\s+for\s+[^·]+·\s*done\s[^·]*·\s*(\d+)\s+shells?\s+still\s+running\s*$/u,
  titleDash: /^[─━]{2,}\s+(\S.*?)\s+[─━]+\s*$/u,
  titleOverflow: /^ (\S.*?…)\s+[─━]+\s*$/u,
  limitFooter: /^\s*⚠\s+Usage limit reached\s+·\s+limit resets\s+[^·()]{1,40}\s*$/u,
  choiceMark: /^(\s*)([❯❭›>])\s+(\S.*?)\s*$/u,
  email: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu, // KDN-TODO-1102
};
const RULE = '─'.repeat(40);
const screenOf = line => [line, '', RULE, '❯ ', RULE].join('\n');
const footerOf = line => ['글', '', RULE, '❯ ', RULE, line,
  '  Continuing automatically at 3pm · Esc to cancel'].join('\n');

// head 뒤에 조각을 0~depth개 붙인 모든 줄.
function* linesOf(heads, parts, depth) {
  for (const head of heads) {
    let level = [head];
    for (let n = 0; ; n++) {
      yield* level;
      if (n === depth) break;
      level = level.flatMap(text => parts.map(part => text + part));
    }
  }
}
// 두 판정이 다른 줄을 모은다. 한쪽으로만 나오는 대조(전부 거절 등)는 대조가 아니므로 받은 줄과 거절한 줄이 모두 있어야 한다.
function same(lines, expected, actual) {
  const seen = {hit: 0, miss: 0}, different = [];
  for (const line of lines) {
    const want = expected(line);
    seen[want == null || want === false ? 'miss' : 'hit']++;
    const got = actual(line);
    if (!isDeepStrictEqual(got, want) && different.length < 5) different.push([line, want, got]);
  }
  assert.deepEqual(different, []);
  assert.ok(seen.hit > 0 && seen.miss > 0, JSON.stringify(seen));
}

test('일하는 줄 판정과 시계 글자는 식을 바꾸기 전과 같다', () => {
  const old = line => (OLD.codexWorking.exec(line) ?? OLD.claudeWorking.exec(line) ?? CLAUDE_WORKING_WORDS.exec(line)
    ?? OLD.toolRunning.exec(line))?.[1].trim() ?? null;
  same(linesOf(['• Working ('], [' ', '\u00a0', '(', ')', '•', '5s', 'esc to interrupt'], 5), old, workingClockText);
  same(linesOf(['✢ Grooving… (', '✢ '], [' ', '\t', '(', ')', '·', '5s', '…'], 5), old, workingClockText);
  same(linesOf(['  ⎿  Running… (', '  ⎿  Running...'], [' ', '\u00a0', '(', ')', '·', '5s'], 5), old, workingClockText);
  // 실제 모양의 줄에서 종류·도구·시계까지 정확한 값.
  for (const [line, want] of [
    ['• Working (5m 12s • esc to interrupt)', {kind: 'working', tool: 'codex', clockSec: 312}],
    ['✢ Grooving… (32s · ↓ 1.7k tokens)', {kind: 'working', tool: 'claude', clockSec: 32}],
    ['✢ Grooving… (  32s   )', {kind: 'working', tool: 'claude', clockSec: 32}],
    ['  ⎿  Running… (4s)', {kind: 'working', tool: 'claude', clockSec: 4}],
    ['  ⎿  Running… (4s · timeout 4m)', {kind: 'working', tool: 'claude', clockSec: 4}],
    ['✻ Cogitated for 3m 44s', {kind: 'idle', tool: 'claude', clockSec: null}],
  ]) assert.deepEqual(readStatusLine(screenOf(line)), want, line);
});

test('빈 입력 줄·백그라운드 표시 판정은 식을 바꾸기 전과 같다', () => {
  same(linesOf(['›', ' › '], [' ', '\u00a0', '›', 'x', 'Ask Codex to do anything'], 5),
    line => OLD.codexInput.test(line), line => lastInputLine(line).empty);
  same(linesOf(['✻ Cooked for', '✻ Cooked'], [' ', '\t', '·', 'x', ' for', '· done 1 · 3 shells still running'], 5),
    line => { const hit = OLD.background.exec(line); return hit && {line: line.trim(), count: Number(hit[1])}; },
    line => backgroundMarker(`${line}\n${RULE}\n❯ `));
});

test('제목 가로선·한도 바닥글·선택 표시 판정은 식을 바꾸기 전과 같다', () => {
  const badStart = /^(?:[❯›>⏺•⎿]|```|~~~|\d+[.)]\s|Enter to confirm\b|Not answered yet\b)/u;
  same(linesOf(['──', '── a', ' a…'], [' ', '\u00a0', '─', '━', 'a', '…'], 6), line => {
    const hit = OLD.titleDash.exec(line) ?? OLD.titleOverflow.exec(line);
    return Boolean(hit && !badStart.test(hit[1]) && /[^\s─━…]/u.test(hit[1]));
  }, isClaudeTitleRule);

  const head = '  ⚠ Usage limit reached · limit resets';
  const old = line => OLD.limitFooter.test(line) ? line.trim() : null;
  const read = line => claudeLimitFooter(footerOf(line));
  same(linesOf([head], [' ', '\u00a0', '3pm', '·', '('], 6), old, read);
  // 해제 시각 글자는 40자까지다. 앞뒤 빈칸은 세지 않는다.
  const long = [];
  for (const size of [1, 2, 38, 39, 40, 41, 42]) for (const middle of ['a', ' ']) {
    const time = size > 1 ? `a${middle.repeat(size - 2)}a` : 'a';
    for (const before of [1, 2, 45]) for (const after of [0, 1, 45]) {
      long.push(head + ' '.repeat(before) + time + ' '.repeat(after));
    }
  }
  same(long, old, read);

  // 창 판정에 쓰는 값은 고른 글자다. 표시 줄이 아니면 창이 아니다(형제 선택지 한 줄과 바닥 줄은 늘 있다).
  same(linesOf(['❯ 1. a', '❯'], [' ', '\u00a0', 'a', '·', '❯'], 6), line => {
    const hit = OLD.choiceMark.exec(line.trimEnd());
    const shown = hit && [hit[1].length, line.indexOf(hit[3], hit[1].length + 1)].includes(2);
    return shown ? `${hit[3]} / Enter to confirm · Esc to exit` : null;
  }, line => genericChoiceDialog([line, '  2. b', '', 'Enter to confirm · Esc to exit'].join('\n'))?.line ?? null);
});

test('메일 주소 꼴을 가리는 자리는 식을 바꾸기 전과 같다', () => {
  // 가릴 주소가 없는 줄은 null(거절)로 세어, 가린 줄과 그대로 둔 줄을 모두 대조한다.
  const old = (line, mask) => (line.search(OLD.email) < 0 ? null : line.replace(OLD.email, mask));
  const changed = (line, shown) => (shown === line ? null : shown);
  // 주소 바로 뒤에 붙은 글자에서 다음 주소가 시작하는 줄(a@b.cc1@d.ee)까지 나오게 조각을 고른다.
  const letters = ['a', '1', '@', '.', '-', '_', ' '], pieces = ['a@b.cc', '1', '@', '.', '-', 'a', 'dd', '%', ' ', '가'];
  for (const [parts, depth] of [[letters, 6], [pieces, 5]]) {
    same(linesOf([''], parts, depth), line => old(line, '<계정>'), line => changed(line, scrubAccount(line)));
  }
  assert.equal(scrubAccount('a@b.cc1@d.ee'), '<계정><계정>');
  assert.equal(scrubAccount('a@b.cc@d.ee'), '<계정>@d.ee');

  // 표본: 창이 아닌 화면은 주소를 가린 뒤 글자를 지운 모양만 남긴다. 뒤 빈칸은 원래 잘라 낸다.
  const shape = (line, text) => text?.replace(/[\p{L}\p{N}]/gu, 'x').replace(/\u0000/gu, '<계정>') ?? null;
  const masked = shown => (shown.includes('<계정>') ? shown : null);
  same(linesOf(['', '  '], pieces, 4), line => shape(line, old(line.trimEnd(), '\u0000')), line => masked(dialogSample(line)));

  // 창 판정: 경보에 싣는 줄(고른 글자)도 같은 꼴로 가린다.
  const footer = 'Enter to confirm · Esc to exit';
  same(linesOf(['❯ 1. x'], pieces, 4), line => old(`${line.trimEnd().slice(2)} / ${footer}`, '<계정>'),
    line => masked(choiceDialog([line, '  2. b', '', footer].join('\n'))?.line ?? ''));
});

// 빈칸이 2배면 시간도 2배쯤이어야 한다. 제곱이면 4배다. 절대 시간은 단언하지 않는다: 한 번은 너무 짧아 잡음에 묻히므로
// 짧은 줄이 BATCH_MS쯤 걸리는 횟수를 먼저 정하고, 두 길이를 같은 횟수로 묶어 번갈아 잰 가장 빠른 값끼리 견준다.
// 잡음은 시간을 늘리기만 하므로 가장 빠른 값은 잴수록 참값에 가까워진다. ROUNDS번 재서 3배 이상이면 바로 실패로 보지 않고
// 잰 시간이 MORE_MS가 될 때까지 더 잰다(공용 CI 실행기에서 2배짜리가 3.02배로 나왔다, KDN-TODO-1111). 제곱이면 더 재도 4배 근처다.
// 시간은 벽시계가 아니라 이 스레드가 쓴 CPU 시간이다. 바쁜 기계에서는 오래 도는 긴 쪽만 매번 중간에 밀려나, 벽시계로는
// 여러 번 재도 11.7ms와 90.2ms가 나왔다(KDN-TODO-1137). 밀려나 기다린 시간은 CPU 시간에 들지 않고, 제곱 계산은 그대로 든다.
const BATCH_MS = 8, ROUNDS = 5, MORE_MS = 3000;
const elapsed = (run, times) => {
  const started = process.threadCpuUsage();
  for (let n = 0; n < times; n++) run();
  const {user, system} = process.threadCpuUsage(started);
  return (user + system) / 1000;
};
// 같은 횟수로 ROUNDS번 재서 모두 BATCH_MS 이상일 때만 정한다. 한 번만 재면 첫 호출의 컴파일 비용이 8ms를 넘을 때 1번으로
// 정해지고, CPU 시간이 1ms 눈금인 우분투 CI에서는 그 뒤가 전부 0.0ms였다(PR #767). 모자란 값이 하나 나오면 바로 두 배로 간다.
function timesOf(run) {
  for (let times = 1; ; times *= 2) {
    let enough = 0;
    while (enough < ROUNDS && elapsed(run, times) >= BATCH_MS) enough++;
    if (enough === ROUNDS) return times;
  }
}
function growthOf(run, short, long) {
  const times = timesOf(() => run(short));
  let small = Infinity, big = Infinity, rounds = 0, spent = 0;
  while (rounds < ROUNDS || (big / small >= 3 && spent < MORE_MS)) {
    const pair = [short, long].map(text => elapsed(() => run(text), times));
    small = Math.min(small, pair[0]);
    big = Math.min(big, pair[1]);
    spent += pair[0] + pair[1];
    rounds++;
  }
  return {times, rounds, small, big};
}
const GAPS = {
  'codex 일하는 줄': [readStatusLine, gap => `• Working (${gap}x`],
  'claude 일하는 줄': [readStatusLine, gap => screenOf(`✢ a… (${gap}x`)],
  '시계 없는 진행 줄': [readStatusLine, gap => screenOf(`✢ a b${gap}x…`)],
  '시계 없는 진행 줄의 접힌 줄': [readStatusLine, gap => screenOf(`✢ a b\n  c${gap}x…`)],
  '시계 없는 진행 줄의 끝 빈칸': [readStatusLine, gap => screenOf(`✢ a b…${gap}`)],
  '진행 줄 아래 팁': [readStatusLine, gap => screenOf(`✢ a b…\n  ⎿ ${gap}Tip:${gap}x`)],
  '진행 줄 위 입력칸 가로선': [readStatusLine, gap => `✢ a b…\n\n──${gap}─\n❯ \n${RULE}`],
  '접힌 알림 아래 진행 줄': [currentStopPhrases, gap => screenOf(`∷ Automatic continue\n  cancelled\n  · a…${gap}x`)],
  '접힌 알림 아래 접힌 진행 줄': [currentStopPhrases, gap => screenOf(`∷ Automatic continue\n  cancelled\n  · a b${gap}x\n    c…${gap}x`)],
  '알림 아래 진행 줄 첫 줄 끝의 말줄임표': [currentStopPhrases, gap => screenOf(`∷ Automatic continue cancelled\n  · a …${gap}x\n    b`)],
  '진행 줄 아래 입력칸의 초안': [readStatusLine, gap => `✢ a b…\n\n${RULE}\n❯ a\n  ${gap}x\n${RULE}\n  ${gap}x`],
  '도구 실행 줄': [readStatusLine, gap => screenOf(`  ⎿  Running… (${gap}x`)],
  'codex 입력 줄': [readStatusLine, gap => `›${gap}x`],
  '백그라운드 표시 줄': [backgroundMarker, gap => screenOf(`✻ Cooked for${gap}x`)],
  '제목 가로선': [isClaudeTitleRule, gap => `── a${gap}x`],
  '한도 바닥글': [claudeLimitFooter, gap => footerOf(`  ⚠ Usage limit reached · limit resets${gap}x·`)],
  '선택 창 화면 줄': [genericChoiceDialog, gap => `a${gap}x`],
  '선택 표시 줄': [genericChoiceDialog, gap => `❯ 1. a${gap}x\n  2. b\n\nEnter to confirm · Esc to exit`],
  '도구 timeout 줄': [readToolTimeout, gap => `  ⎿  Running… (${gap}x\n\n${screenOf('✢ a… (3s)')}`],
};
// 메일 주소 꼴은 빈칸이 아니라 글자·숫자·점이 길게 이어진 줄에서 느렸다(KDN-TODO-1102). 위와 같은 방법으로 잰다.
const letters = gap => 'a'.repeat(gap.length);
Object.assign(GAPS, {
  '창 표본: 글자@글자': [dialogSample, gap => `${letters(gap)}@${letters(gap)}`],
  '계정 창 판정: 글자만': [choiceDialog, gap => `This session belongs to another account\n${letters(gap)}`],
  '계정 가리기: 글자만': [scrubAccount, letters],
  '계정 가리기: 한 글자 도메인 반복': [scrubAccount, gap => `a@${'b.'.repeat(gap.length / 2)}`],
  '계정 가리기: 점 없는 도메인': [scrubAccount, gap => `a@${letters(gap)}1`],
  '계정 가리기: 점으로 시작하는 도메인': [scrubAccount, gap => `a@.${letters(gap)}`],
});
for (const [name, [read, screen]] of Object.entries(GAPS)) {
  test(`긴 줄에서도 시간이 길이에 비례한다: ${name}`, t => {
    const [short, long] = [4000, 8000].map(size => screen(' '.repeat(size)));
    const {times, rounds, small, big} = growthOf(read, short, long);
    t.diagnostic(`${times}번씩 ${rounds}회 ${small.toFixed(1)}ms → ${big.toFixed(1)}ms (${(big / small).toFixed(2)}배)`);
    assert.ok(big / small < 3, `길이 4000 ${small.toFixed(2)}ms → 8000 ${big.toFixed(2)}ms (${times}번씩 ${rounds}회)`);
  });
}
