// Why: Claude Code가 알림 줄의 머리표를 `⏺`에서 `∷`로 바꾸자 한도 뒤 자동 재개가 모두 빠졌다(2026-12-29 밤, KDN-TODO-1131).
// 기호·구분점·따옴표·빈칸·줄바꿈·뒤 안내를 시드로 되풀이할 수 있게 섞어 넣어 "지켜져야 할 성질"을 확인한다.
// - 정답은 화면을 어떻게 만들었는지로만 정한다. 기호 모음도 여기서 따로 적는다(제품 코드에서 가져오지 않는다).
// - 다시 돌리기: KADAN_CASES_SEED=<수> KADAN_CASES_RUNS=<건수> node tests/run.mjs tests/claude-notice-variants.test.mjs
// 화면은 모두 합성이다. 줄 순서만 실제 멈춤 화면에서 가져왔다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {autoContinueStop, enterSafe, isAutoContinueStopLine} from '../src/watch-auto-continue-resume.mjs';
import {claudeLimitLine, isResumeStopLine} from '../src/claude-limit-line.mjs';
import {currentStopPhrases, currentUsageLimit, phraseOfLine} from '../src/watch-stop-phrases.mjs';
import {terminal429, USAGE_LIMIT_LINE} from '../src/watch-rate-limit.mjs';
import {stableScreenText} from '../src/idle-screen-clock.mjs';
import {withoutWorkingResumeStops} from '../src/watch-status-line.mjs';
import {judgeScreen} from '../src/claude-refresh.mjs';
import {CLAUDE_RESPONSE_HEADS, doneMarkerOf, findDoneMarkers} from '../src/done-marker.mjs';
import * as A from './fixtures/auto-continue-screens.mjs';
import * as D from './fixtures/choice-dialog-screens.mjs';

const SEED = Number(process.env.KADAN_CASES_SEED ?? 20261230);
const RUNS = Number(process.env.KADAN_CASES_RUNS ?? 3000);

// 작은 난수 생성기(mulberry32). 같은 시드면 같은 화면이 나온다.
function random(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {int: n => Math.floor(next() * n), pick: list => list[Math.floor(next() * list.length)], chance: p => next() < p};
}

// 처음 보는 기호: 지금 쓰는 `∷`, 비슷한 점 기호, 도형·수학·기술·그림 기호, 글꼴 전용 자리, 아직 배정되지 않은 자리.
const NEW_HEADS = ['∷', '∴', '∵', '⸬', '⁘', '⁙', '⁛', '※', '⁂', '◆', '◇', '★', '☆', '⬢', '⬣', '⧉', '⊙', '⊚', '⌁', '⏣', '⚑', '⚡', '☁', '⟡', '⌘',
  '⛔', '🛑', '🔔', '⏰', '↻', '\uE0B0', '\u{F0E7}', '\u{1FAFF}', '\u{1F6DF}', '\u2E7F'];
const RESPONSE_HEADS = ['⏺', '●'];
// 뜻이 정해져 있어 알림 머리표로 보면 안 되는 기호: 입력·도구 출력·목록·표·인용·제목·울타리·회전 표시·오류 머리표·체크 칸·화살표·글자.
const FIXED_HEADS = ['❯', '›', '>', '⎿', '•', '·', '-', '*', '+', '#', '|', '│', '└', '├', '┃', '▌', '▎', '`', '~', '"', "'", '“', '‘', '「', '(', '[', '{',
  '<', '$', '%', '&', '=', '/', '\\', '!', '?', ':', ';', ',', '.', '@', '^', '_', '—', '–', '…', '■', '✕', '×', '✖', 'ⓘ', 'ℹ', '✻', '✶', '✳', '✢', '✽',
  '▸', '▶', '○', '☐', '☑', '☒', '✓', '✔', '◻', '◼', '→', '←', '➜', 'a', 'Z', '1', '가', '\u2460', '⚠', '⚠\uFE0F', '✗'];
const GAPS = [' ', ' ', '  ', '\u00A0', '\t', '\u202F', '\u3000'];
const DOTS = ['·', '•', '∙', '⋅', '‧', '|'];           // 점 꼴 구분자: 어느 머리표든 같은 알림이다
const LOOSE = ['—', '–', '-', ':', '.', ';', ',', '('];  // 글에도 흔한 구분자: 응답과 헷갈리지 않는 새 머리표에서만 받는다
const TAILS = ['your login changed or ended · send a prompt to continue', 'your session changed', 'press enter to resume',
  'account switched. Type anything to keep going', 'send a prompt to continue (see /help)', 'sign-in ended — say “continue”', '계정이 바뀌었습니다', ''];
const QUOTES = ["'", '’', '‘', 'ʼ', '`', '´', '＇'];
const RULES = [40, 80, 120];
const WORDS = ['Automatic', 'continue', 'stopped'];

// Claude가 알림을 창 너비에 맞춰 접는 꼴: 낱말 사이에서 끊고 다음 줄은 두 칸 들여 쓴다. 머리표는 첫 낱말과 떨어지지 않는다.
function wrap(text, width, indent = '  ') {
  const rows = [];
  let row = '';
  for (const word of text.match(/^\S+\s+\S+|[^ ]+/gu)) {
    if (row && [...row].length + 1 + [...word].length > width) { rows.push(row); row = indent + word; } else row = row ? `${row} ${word}` : word;
  }
  return [...rows, row];
}
const foldedInside = rows => !rows[0].includes('stopped');

function composer(r, {typed = '', foot = null} = {}) {
  const rule = '─'.repeat(r.pick(RULES));
  const top = r.chance(0.2) ? `${'─'.repeat(20)} 가짜 제목 ──` : rule;
  return [top, `❯${typed ? ` ${typed}` : r.pick(['', ' ', '\u00A0'])}`, rule,
    ...(foot ?? r.pick([['  Opus 5.6 · ctx 40%'], ['  ~/Dev/demo[main]', '  ⏵⏵ bypass permissions on (shift+tab to cycle)'], A.footer().split('\n'), []]))];
}
// 멈춤 줄 위에 올 수 있는 화면(실제 순서). 마지막은 화면 맨 위에서 바로 멈춤 줄이 시작하는 경우다.
const above = (r, head) => r.pick([
  [`${head} Usage limit reached again · set to continue automatically at 10:30pm`, "  ⎿  You've hit your 5-hour limit · resets 10:30pm (Asia/Seoul)",
    '     /upgrade or /usage-credits to finish what you’re working on.', ''],
  ['⏺ Bash(npm test)', '  ⎿  12 passed', '', `${head} Usage limit reached · set to continue automatically at 2:30pm`, '', '✻ Cogitated for 25m 25s · done 11:37 AM', ''],
  ['❯ 계속', "  ⎿  You've hit your 5-hour limit · resets 2:10pm (Asia/Seoul)", '     /usage-credits to finish what you’re working on.', '',
    `${head} Usage limit reached · set to continue automatically at 2:10pm`, ''],
  ['❯ 이어서 해 줘', ''], []]);

function stopRows(r, head, last = WORDS[2]) {
  const known = RESPONSE_HEADS.includes(head);
  const mark = known || r.chance(0.6) ? r.pick(DOTS) : r.pick(LOOSE);
  const tail = r.pick(TAILS), gap = r.pick(GAPS);
  const joint = [r.pick([' ', ' ', '\u00A0', '  ']), r.pick([' ', ' ', '\u00A0'])];
  // 응답 머리표는 AI 글과 같은 기호라 점 꼴 구분자가 꼭 있어야 한다. 새 머리표는 문구에서 줄이 끝나도 된다.
  const end = !known && r.chance(0.15) ? '' : `${r.pick([' ', ' ', '', '\u00A0'])}${mark}${tail ? ` ${tail}` : ''}`;
  const text = `${head}${gap}${WORDS[0]}${joint[0]}${WORDS[1]}${joint[1]}${last}${mark === '-' && end ? ` ${end.trimStart()}` : end}`;
  const width = r.pick([200, 120, 100, 80, 60, 45, 34, 28, 24, 20]);
  return {rows: wrap(text, width), mark, width};
}
// 알려진 놓침: 접힌 줄이 목록 점 `•`로 시작하면 AI 글의 목록과 구별되지 않아 읽지 않는다(실제 구분점은 `·`다). 따로 센다.
const bulletRow = rows => rows.slice(1).some(row => /^\s+•/u.test(row));
const show = lines => JSON.stringify(lines.join('\n'));

test('성질 1: 멈춘 화면은 머리표·구분점·빈칸·줄바꿈·뒤 안내가 달라도 자동 재개 대상이고 끊김 경보로 읽힌다', t => {
  const r = random(SEED), seen = {새기호: 0, 응답머리표: 0, 접힘: 0, 문구안에서접힘: 0, 문구에서끝: 0, 화면맨위: 0, 제외_목록점접힘: 0};
  const failed = [];
  for (let n = 0; n < RUNS; n++) {
    const head = r.chance(0.8) ? r.pick(NEW_HEADS) : r.pick(RESPONSE_HEADS);
    const {rows} = stopRows(r, head), before = above(r, head);
    if (bulletRow(rows)) { seen.제외_목록점접힘++; continue; }
    const lines = [...before, ...rows, ...Array(r.int(3)).fill(''), ...composer(r)];
    seen[RESPONSE_HEADS.includes(head) ? '응답머리표' : '새기호']++;
    if (rows.length > 1) seen.접힘++;
    if (foldedInside(rows)) seen.문구안에서접힘++;
    if (/stopped$/u.test(rows.join(''))) seen.문구에서끝++;
    if (!before.length) seen.화면맨위++;
    const text = lines.join('\n'), stop = autoContinueStop(text);
    const phrases = [...currentStopPhrases(text).values()].map(line => phraseOfLine(line)?.id);
    if (!stop || !isAutoContinueStopLine(stop.line) || phrases.join() !== 'claude-auto-continue-stopped' || !enterSafe(text, stop.fingerprint)) failed.push(show(lines));
  }
  t.diagnostic(`시드 ${SEED} 건수 ${RUNS} 실패 ${failed.length} 도달 ${JSON.stringify(seen)}`);
  assert.deepEqual(failed.slice(0, 3), [], `${failed.length}/${RUNS}`);
  for (const [name, count] of Object.entries(seen)) assert.ok(count > 0, name);
});

test('성질 1: 같은 멈춤을 다른 너비로 접어도 지문이 같다(같은 멈춤에 두 번 보내지 않는다)', () => {
  const r = random(SEED + 1);
  for (let n = 0; n < 300; n++) {
    const head = r.pick(NEW_HEADS), text = `${head} Automatic continue stopped · ${r.pick(TAILS.filter(Boolean))}`;
    const prints = [200, 60, 34, 24, 20].map(width => autoContinueStop([...wrap(text, width), '', ...composer(r)].join('\n'))?.fingerprint);
    assert.equal(new Set(prints).size, 1, `${text} ${prints}`);
    assert.ok(prints[0], text);
  }
});

test('성질 1: 사용 한도 화면도 머리표·따옴표·빈칸·줄바꿈이 달라도 같은 한도로 읽는다', t => {
  const r = random(SEED + 2), seen = {상세줄접힘: 0, 배너짝: 0, 배너짝_상세접힘: 0, 배너짝_새머리표상세: 0, 배너짝_다른구분점: 0, 배너짝_안내줄: 0, 배너짝_안내줄접힘: 0, 배너짝_안내줄_상세접힘: 0, 제외_목록점접힘: 0};
  const failed = [];
  for (let n = 0; n < RUNS; n++) {
    const head = r.chance(0.7) ? r.pick(NEW_HEADS) : r.pick([...RESPONSE_HEADS, '✗']);
    const time = r.pick(['3pm', '10:30pm', '12:40am']), kind = r.pick(['5-hour', 'session', 'weekly', 'Fable', 'usage']);
    const dot = r.chance(0.5) ? '·' : r.pick(DOTS);
    const detail = `You${r.pick(QUOTES)}ve hit your ${kind} limit ${dot} resets ${time} (Asia/Seoul)`;
    const underTool = width => wrap(`⎿__${detail}`, width, '     ').map(row => row.replace('⎿__', '  ⎿  '));
    const width = r.pick([200, 80, 50, 40, 30]);
    let lines;
    if (r.chance(0.35)) { // 상세 줄 → (`/` 안내 줄) → 배너 → 입력창
      const banner = wrap(`${head} Usage limit reached · set to continue automatically at ${time}`, width);
      const fresh = r.chance(0.4), rows = fresh ? wrap(`${r.pick(NEW_HEADS)} ${detail}`, width) : underTool(width);
      if (bulletRow(rows)) { seen.제외_목록점접힘++; continue; }
      const hint = r.pick([[], ['     /usage-credits to finish what you’re working on.'], ['  /upgrade to increase your usage limit.'],
        ['     /upgrade to increase your usage limit.', '     /usage-credits to finish what you’re working on.'],
        ['     /upgrade or /usage-credits to finish what you’re working on.']])
        .flatMap(row => wrap(row.trim(), width - 5, '').map(part => `${/^\s+/u.exec(row)[0]}${part}`));
      if (hint.some(row => !/^\s+\//u.test(row))) seen.배너짝_안내줄접힘++;
      lines = [...rows, ...hint, '', ...banner, ''];
      if (hint.length) seen.배너짝_안내줄++;
      if (hint.length && rows.length > 1) seen.배너짝_안내줄_상세접힘++;
      seen.배너짝++;
      if (rows.length > 1) seen.배너짝_상세접힘++;
      if (fresh) seen.배너짝_새머리표상세++;
      if (dot !== '·') seen.배너짝_다른구분점++;
    } else {
      const rows = r.chance(0.5) ? underTool(width) : wrap(`${head} ${detail}`, width);
      if (bulletRow(rows)) { seen.제외_목록점접힘++; continue; }
      if (rows.length > 1) seen.상세줄접힘++;
      lines = [...(r.chance(0.5) ? ['❯ 계속', ''] : []), ...rows, ...(r.chance(0.5) ? ['     /upgrade or /usage-credits to finish what you’re working on.'] : []), ''];
    }
    const text = [...lines, ...composer(r)].join('\n');
    if (!currentUsageLimit(text) || autoContinueStop(text)) failed.push(JSON.stringify(text));
  }
  t.diagnostic(`시드 ${SEED + 2} 건수 ${RUNS} 실패 ${failed.length} 도달 ${JSON.stringify(seen)}`);
  assert.deepEqual(failed.slice(0, 3), [], `${failed.length}/${RUNS}`);
  for (const [name, count] of Object.entries(seen)) assert.ok(count > 0, name);
});

test('성질 1: 로그인 시간 초과 줄은 머리표·뒤 안내·줄바꿈이 달라도 끊김 경보이고, 어떤 꼴에서도 자동으로 글을 넣지 않는다', () => {
  const r = random(SEED + 6);
  let count = 0;
  for (const head of [...NEW_HEADS, ...RESPONSE_HEADS]) for (const width of [200, 60, 40, 30, 24]) {
    const tail = RESPONSE_HEADS.includes(head) ? 'Please run /login' : r.pick(['Please run /login', 'run /login again', 'sign in again', '']);
    const text = [...wrap(`${head} Login reached its time limit${tail ? ` · ${tail}` : ''}`, width), '', ...composer(r)].join('\n');
    assert.deepEqual([...currentStopPhrases(text).values()].map(line => phraseOfLine(line)?.id), ['claude-login-timeout'], text);
    assert.equal(autoContinueStop(text), null, text);
    count++;
  }
  assert.equal(count, (NEW_HEADS.length + RESPONSE_HEADS.length) * 5);
});

test('알려진 놓침: 한 줄 응답 바로 아래의 멈춤 줄과 터미널이 글자 단위로 접은 줄은 읽지 않는다(글을 넣지 않는 쪽)', () => {
  const r = random(SEED + 7), stop = head => `${head} Automatic continue stopped · your login changed or ended · send a prompt to continue`;
  for (const head of [...NEW_HEADS, ...RESPONSE_HEADS]) {
    assert.equal(autoContinueStop(['⏺ 짧은 답이다.', '', stop(head), '', ...composer(r)].join('\n')), null, head);
    assert.equal(autoContinueStop([stop(head).slice(0, 40), stop(head).slice(40), '', ...composer(r)].join('\n')), null, head);
  }
});

test('일하는 표시: 멈춤 줄이 한 줄이든 접혔든 그 아래에 회전 표시가 있으면 지난 멈춤이라 경보에서 뺀다', () => {
  const r = random(SEED + 8), spinner = '✻ Cogitating… (12s · esc to interrupt)';
  for (const head of [...NEW_HEADS, ...RESPONSE_HEADS]) for (const width of [200, 60, 34, 24, 20]) {
    const rows = wrap(`${head} Automatic continue stopped · your login changed or ended · send a prompt to continue`, width);
    const left = foot => { const text = [...rows, '', ...composer(r, {foot})].join('\n'); return withoutWorkingResumeStops(text, currentStopPhrases(text)).size; };
    assert.deepEqual([left([spinner]), left(['  Opus 5.6 · ctx 40%'])], [0, 1], rows.join('\n'));
  }
});

// 멈춤 문구를 남의 글로 넣는 자리. 어느 것도 자동으로 글을 넣으면 안 된다.
const QUOTED = {
  우편미리보기: (r, rows) => ['⏺ 대기 중이다.', '', '❯ watch → qa-boss', '', '  [감시sh 12:18] 끊김 kadan-qa-worker', ...rows.map(x => `  ${x}`), ...(r.chance(0.5) ? ['  할 일: 확인하라.'] : [])],
  들여쓴글: (r, rows) => ['⏺ 화면 끝에 이런 줄이 있었다', '', ...rows.map(x => `${r.pick([' ', '  ', '    ', '\t'])}${x}`)],
  들여쓴글만: (r, rows) => [...rows.map(x => `${r.pick([' ', '  ', '    ', '\t', '\u00A0'])}${x}`)],
  도구출력첫줄: (r, rows) => ['⏺ Bash(tail -n 3 screen.log)', `  ⎿  ${rows[0]}`, ...rows.slice(1).map(x => `     ${x}`)],
  도구출력뒷줄: (r, rows) => ['⏺ Bash(tail -n 9 screen.log)', '  ⎿  첫 줄', ...rows.map(x => `     ${x}`)],
  인용표시: (r, rows) => { const q = r.pick(['> ', '│ ', '| ', '▌ ', '▎ ', '"', '“', '`', '- ', '* ', '# ', '$ ', '❯ ', '› ', '1. ']); return ['❯ 봐 줘', '', ...rows.map(x => `${q}${x}`)]; },
  울타리: (r, rows) => { const f = r.pick(['```', '~~~', '```text']); return ['⏺ 예시:', '', f, ...rows, f.slice(0, 3)]; },
  열린울타리: (r, rows) => ['⏺ 예시:', '```', ...rows],
  위쪽지난대화: (r, rows) => [...rows, '', r.pick(['⏺ 이어서 진행했다.', '❯ 계속해', '∷ Conversation compacted', '● 끝냈다.', '첫 칸에서 시작한 다른 글']), ...(r.chance(0.5) ? ['', '✻ Baked for 8m 22s · done 6:12 PM'] : [])],
  턴끝줄아래: (r, rows) => ['❯ 오류가 뭐였지?', '', ...rows, '', '✻ Baked for 12s · done 6:12 PM'],
  문장중간: (r, rows) => [`${r.pick(['⏺', '●', '∷'])} 로그에 ${rows.join(' ')} 가 찍혔다`],
  입력글이접힘: (r, rows) => ['❯ 이 화면에서 마지막 줄이 무엇인지 봐 줘. 줄은 이렇다', ...rows],
  우편글이접힘: (r, rows) => ['❯ watch → qa-boss', '', '  [감시sh 12:18] 끊김 kadan-qa-worker 화면 끝 줄은', ...rows],
  응답글이접힘: (r, rows) => ['⏺ 화면 끝에 남은 줄은 다음과 같다고 기록되어 있다', ...rows],
};

// 새 머리표·뜻이 정해진 기호로 시작한 남의 글은 어느 판독기도 읽지 않는다. 자동 재개만 보면 경보·`refresh --nudge` 쪽 오탐을 놓친다.
// 응답 머리표 `⏺`·`●`도 같다(KDN-TODO-1139. 전에는 들여쓴 줄·접힌 입력의 한 줄 문구를 경보·`--nudge` 대상으로 읽었다).
const readBy = text => [['자동 재개', autoContinueStop(text)], ['한도 줄', claudeLimitLine(text)], ['멈춤 경보', currentStopPhrases(text).size],
  ['사용 한도', currentUsageLimit(text)]].filter(([, hit]) => hit).map(([name]) => name);

test('성질 2: 같은 문구가 남의 글(우편·들여쓰기·도구 출력·인용·울타리·지난 대화·접힌 입력) 안에 있으면 자동으로 글을 넣지 않고 경보로도 읽지 않는다', t => {
  const r = random(SEED + 3), seen = {}, wrong = [];
  const kinds = Object.keys(QUOTED), total = RUNS * 2;
  for (let n = 0; n < total; n++) {
    const kind = kinds[n % kinds.length], head = r.chance(0.7) ? r.pick(NEW_HEADS) : r.pick(RESPONSE_HEADS);
    const {rows} = stopRows(r, head);
    const lines = [...QUOTED[kind](r, rows), ...Array(r.int(3)).fill(''), ...composer(r)];
    seen[kind] = (seen[kind] ?? 0) + 1;
    const ownStop = kind === '턴끝줄아래';
    // 턴 끝 줄 위에서 목록 점으로 접힌 꼴(성질 1에서도 제외)은 자동 재개만 본다.
    const resumeOnly = ownStop && bulletRow(rows);
    const read = readBy(lines.join('\n')).filter(name => name === '자동 재개' || !resumeOnly);
    // 턴 끝 줄이 아래에 온 멈춤 줄은 남의 글이 아니라 Claude가 쓴 줄이다. 전부터 경보로는 읽고 글은 넣지 않는다.
    const alarm = ownStop && !resumeOnly ? '한도 줄,멈춤 경보' : '';
    if (alarm) seen.턴끝줄아래_경보 = (seen.턴끝줄아래_경보 ?? 0) + 1;
    if (read.join() !== alarm) wrong.push(`${kind} ${read} ${show(lines)}`);
  }
  for (const head of FIXED_HEADS) for (const kind of kinds) {
    const lines = [...QUOTED[kind](r, stopRows(r, head).rows), '', ...composer(r)], read = readBy(lines.join('\n'));
    seen.정해진기호인용 = (seen.정해진기호인용 ?? 0) + 1;
    if (read.length) wrong.push(`${kind} ${read} ${show(lines)}`);
  }
  // 입력창 안의 글과 뜻이 정해진 기호로 시작하는 줄.
  for (const typed of ['∷ Automatic continue stopped · your login changed', '이 줄을 설명해 줘']) {
    const lines = ['❯ 계속', '', ...composer(r, {typed})];
    if (autoContinueStop(lines.join('\n'))) wrong.push(show(lines));
  }
  for (const head of FIXED_HEADS) for (const gap of [' ', '  ', '\u00A0', '']) {
    const lines = [`${head}${gap}Automatic continue stopped · your login changed or ended · send a prompt to continue`, '', ...composer(r)];
    seen.뜻이정해진기호 = (seen.뜻이정해진기호 ?? 0) + 1;
    const read = readBy(lines.join('\n'));
    if (read.length || isResumeStopLine(lines[0])) wrong.push(`${read} ${show(lines)}`);
  }
  const count = Object.values(seen).reduce((a, b) => a + b, 2) - seen.턴끝줄아래_경보;
  t.diagnostic(`시드 ${SEED + 3} 음성 ${count}건 중 잘못 읽음 ${wrong.length} 자리별 ${JSON.stringify(seen)}`);
  assert.deepEqual(wrong.slice(0, 5), [], `${wrong.length}/${count}`);
});

test('취소 줄(Automatic continue cancelled): 머리표·줄바꿈이 달라도 끊김 경보만 나고, 자동 재개·--nudge·미리보기 대상은 아니다', t => {
  const r = random(SEED + 10), seen = {새기호: 0, 응답머리표: 0, 접힘: 0, 인용: 0, 일하는중: 0, 제외_목록점접힘: 0}, wrong = [];
  const kinds = Object.keys(QUOTED);
  const idsOf = text => [...withoutWorkingResumeStops(text, currentStopPhrases(text)).values()].map(line => phraseOfLine(line)?.id).join();
  const touched = text => Boolean(autoContinueStop(text) || claudeLimitLine(text) || judgeScreen(text, 'limit').verdict === 'target');
  for (let n = 0; n < RUNS; n++) {
    const head = r.chance(0.7) ? r.pick(NEW_HEADS) : r.pick(RESPONSE_HEADS);
    const {rows} = stopRows(r, head, 'cancelled');
    if (bulletRow(rows)) { seen.제외_목록점접힘++; continue; }
    seen[RESPONSE_HEADS.includes(head) ? '응답머리표' : '새기호']++;
    if (rows.length > 1) seen.접힘++;
    const real = [...above(r, head), ...rows, '', ...composer(r)].join('\n');
    if (idsOf(real) !== 'claude-auto-continue-cancelled' || touched(real)) wrong.push(`놓침 ${JSON.stringify(real)}`);
    const busy = [...rows, '', r.pick(['  ⎿  Running… (12s)', '✻ Cogitating… (12s · esc to interrupt)']), '', ...composer(r)].join('\n');
    if (idsOf(busy) || touched(busy)) wrong.push(`일하는 중 ${JSON.stringify(busy)}`);
    seen.일하는중++;
    const kind = kinds[n % kinds.length], quoted = [...QUOTED[kind](r, rows), '', ...composer(r)].join('\n');
    // 턴 끝 줄이 아래에 온 줄은 Claude가 쓴 줄이라 멈춤 줄과 같이 경보로 읽는다.
    if (idsOf(quoted) !== (kind === '턴끝줄아래' ? 'claude-auto-continue-cancelled' : '') || touched(quoted)) wrong.push(`${kind} ${JSON.stringify(quoted)}`);
    seen.인용++;
  }
  t.diagnostic(`시드 ${SEED + 10} 건수 ${RUNS} 실패 ${wrong.length} 도달 ${JSON.stringify(seen)}`);
  assert.deepEqual(wrong.slice(0, 3), [], `${wrong.length}/${RUNS}`);
  for (const [name, count] of Object.entries(seen)) assert.ok(count > 0, name);
});

test('성질 2: 초기화 시각까지 끝난 한도 상세 줄에 붙은 다른 글의 시각은 배너와 짝짓지 않고, 접힌 시간대 표기는 계속 잇는다', () => {
  const r = random(SEED + 11), zones = ['(Asia/Seoul)', '(America/New_York)', '(UTC)', 'UTC', 'KST', 'UTC+9', 'GMT+09:00'];
  let count = 0;
  for (const head of [...NEW_HEADS, ...RESPONSE_HEADS]) for (let n = 0; n < 40; n++) {
    const [own, other] = r.pick([['11pm', '4pm'], ['3:30am', '10:30pm'], ['12:40am', '12am']]), zone = r.pick(zones);
    const lead = `  ⎿  You${r.pick(QUOTES)}ve hit your ${r.pick(['5-hour', 'Fable', 'weekly'])} limit · resets`;
    const hint = r.pick([[], ['     /usage-credits to finish what you’re working on.']]);
    const screen = (first, rows, at) => [first, ...rows, ...hint, '', `${head} Usage limit reached · continuing automatically at ${at} · esc to cancel`, '', ...composer(r)].join('\n');
    const talk = `     ${r.pick(['다음 일정은', 'next run at', 'Meeting moved to', '-', '회의'])} ${other}`;
    const done = r.pick([[`${lead} ${own}`], [`${lead} ${own} ${zone}`], [`${lead} ${own}`, `     ${zone}`], [`${lead} Nov 17 at`, `     ${own} ${zone}`]]);
    const quoted = screen('⏺ Bash(cat archived-example.txt)', [...done, talk], other);
    assert.deepEqual(readBy(quoted).filter(name => name !== '한도 줄'), [], quoted);
    const real = screen('❯ 계속', done, own);
    assert.ok(currentUsageLimit(real), real);
    assert.equal(autoContinueStop(real), null, real);
    count++;
  }
  assert.equal(count, (NEW_HEADS.length + RESPONSE_HEADS.length) * 40);
});

test('성질 2: 들여쓴 멈춤 줄이 문구 안에서 접혀 있으면 어느 머리표든 이어 붙여 첫 칸 줄로 읽지 않는다', () => {
  const r = random(SEED + 9);
  for (const head of [...NEW_HEADS, ...RESPONSE_HEADS, ...FIXED_HEADS]) for (const indent of [' ', '  ', '\t']) {
    const rows = [`${indent}${head} Automatic continue`, `${indent}  stopped · your login changed or ended`];
    assert.deepEqual(readBy(['❯ watch → qa-boss', '', '  [감시sh 12:18] 끊김', ...rows, '', ...composer(r)].join('\n')), [], rows[0]);
  }
});

test('성질 2: 뜻이 다른 문구와 이어 쓴 글은 멈춤 문구가 아니다', () => {
  const r = random(SEED + 4);
  const others = ['Automatic continue cancelled · Claude Code relaunched during the wait', 'Automatic continue paused · something else', 'Automatic continue resumed · ok',
    'Automatic continue stopped working yesterday', 'Automatic continue stoppedx · a', 'Automatic continue stopped" 문구', 'Automatic continue 문구 stopped · a',
    'Conversation compacted · ctrl+o to see full summary', 'Compacted while idle, before the prompt cache expired', 'Login reached its time limit · Please run /login',
    'Login expired · Please run /login', 'Usage limit reached · set to continue automatically at 4pm', 'KADAN:DONE card-a ok'];
  let count = 0;
  for (const head of [...NEW_HEADS, ...RESPONSE_HEADS]) for (const other of others) for (const width of [200, 40, 24]) {
    const text = [...wrap(`${head} ${other}`, width), '', ...composer(r)].join('\n');
    assert.equal(autoContinueStop(text), null, text);
    count++;
  }
  // 응답 머리표로 시작하는 설명 글: 점 꼴 구분자가 없으면 AI 글로 본다.
  for (const head of RESPONSE_HEADS) for (const rest of [' 문구를 판독기가 읽는다.', ': 화면 끝 문구다', ' — 계정이 바뀌면 나온다', '.', '']) {
    assert.equal(autoContinueStop([`${head} Automatic continue stopped${rest}`, '', ...composer(r)].join('\n')), null, head + rest);
    count++;
  }
  assert.ok(count > 1000);
});

test('성질 3: 입력창 글자·일하는 표시·선택 창·한도 메뉴·활성 한도 바닥글이 있으면 자동으로 글을 넣지 않는다', t => {
  const r = random(SEED + 5), seen = {}, wrong = [];
  const active = [A.LIMIT_FOOTER.split('\n'), ['  ⚠ Usage limit reached · limit resets', '  2:30pm', '  Continuing automatically at', '  2:30pm · Esc to cancel'],
    ['  ∷ Usage limit reached — limit resets 2:30pm', '  Continuing automatically shortly'], ['  Continuing\u00A0automatically at 2:30pm | Esc to cancel']];
  const working = ['✻ Cogitating… (32s · ↓ 1.7k tokens · esc to interrupt)', '✢ Compacting conversation… (12s · ↓ 0 tokens)', '  ⎿  Running… (12s)', '∷ Cogitating… (32s · ↓ 1.7k tokens)'];
  const dialogs = [D.ACCOUNT_A, D.ACCOUNT_B, D.genericDialog(), D.LIMIT_MENU, D.TRUST_PROMPT];
  const blocks = {
    입력창글자: rows => [...rows, '', ...composer(r, {typed: r.pick(['지금 고치는 중', 'a', '/model', '∷'])})],
    일하는표시: rows => [...rows, ...(r.chance(0.5) ? [''] : []), r.pick(working), '', ...composer(r)],
    활성한도바닥글: rows => [...rows, '', ...composer(r, {foot: r.pick(active)})],
    선택창: rows => [...rows, '', ...r.pick(dialogs).split('\n')],
    입력창아래선택창: rows => [...rows, '', ...composer(r), ...r.pick(dialogs).split('\n')],
    입력창아래새출력: rows => [...rows, '', ...composer(r), '', `${r.pick([...NEW_HEADS, ...RESPONSE_HEADS])} 새로 나온 줄`],
    입력창없음: rows => [...rows, ''],
  };
  const kinds = Object.keys(blocks), total = RUNS;
  for (let n = 0; n < total; n++) {
    const kind = kinds[n % kinds.length], head = r.chance(0.7) ? r.pick(NEW_HEADS) : r.pick(RESPONSE_HEADS);
    const {rows} = stopRows(r, head), before = above(r, head), text = [...before, ...blocks[kind](rows)].join('\n');
    seen[kind] = (seen[kind] ?? 0) + 1;
    if (autoContinueStop(text)) wrong.push(`${kind} ${JSON.stringify(text)}`);
    // 처음 판정 뒤 Enter 직전에 활성 한도 바닥글이 나타나도 누르지 않는다.
    if (kind === '활성한도바닥글') {
      const calm = autoContinueStop([...before, ...rows, '', ...composer(r)].join('\n'));
      if (calm && enterSafe(text, calm.fingerprint)) wrong.push(`Enter ${JSON.stringify(text)}`);
    }
  }
  t.diagnostic(`시드 ${SEED + 5} 음성 ${total}건 중 잘못 읽음 ${wrong.length} 자리별 ${JSON.stringify(seen)}`);
  assert.deepEqual(wrong.slice(0, 5), [], `${wrong.length}/${total}`);
});

test('완료 표시와 응답 머리표는 그대로다: 새 기호로 시작한 KADAN:DONE은 완료가 아니다', () => {
  assert.equal(CLAUDE_RESPONSE_HEADS, '⏺●');
  for (const head of NEW_HEADS) {
    assert.equal(doneMarkerOf(`${head} KADAN:DONE card-a ok`), null, head);
    assert.deepEqual(findDoneMarkers(`${head} KADAN:DONE card-a ok\n\n${A.composer()}`), [], head);
  }
});

test('쉬는 화면·429: 새 기호로 시작하는 자동 압축 안내는 지문에서 빠지고, 새 기호의 사용 한도 줄 아래에서는 지난 429를 재개하지 않는다', () => {
  const tail = A.composer(), base = stableScreenText(`⏺ 끝냈습니다.\n${tail}`);
  const notice = 'Compacted while idle, before the prompt cache expired · turn off with "idleCompaction": false in settings.json';
  for (const head of NEW_HEADS) {
    assert.equal(stableScreenText(`⏺ 끝냈습니다.\n${head} ${notice}\n${tail}`), base, head);
    assert.notEqual(stableScreenText(`⏺ 끝냈습니다.\n  ${head} ${notice}\n${tail}`), base, `들여쓴 ${head}`);
    const codex = line => `■ Exceeded retry limit, last status: 429 Too Many Requests\n${line}\n\n› \n`;
    assert.equal(terminal429(codex(''), 0)?.blocked, false);
    assert.equal(terminal429(codex(`${head} You've hit your usage limit.`), 0), null, head);
    assert.equal(USAGE_LIMIT_LINE.test(`  ${head} You've hit your usage limit.`), false, `들여쓴 ${head}`);
  }
  assert.equal(USAGE_LIMIT_LINE.test("  ⚠ You've hit your usage limit."), true, '예전부터 읽던 기호는 들여써도 읽는다');
});

test('성질 5: 아주 긴 줄에서도 걸리는 시간이 길이에 비례한다', t => {
  const pieces = {빈칸: ' ', 고정빈칸: '\u00A0', 구분점: '·', 섞임: ' ·', 글자: 'a', 낱말: 'Automatic ', 기호: '∷', 기호빈칸: '∷ '};
  const heads = ['∷ ', '⏺ ', '∷ Automatic continue', '∷ Automatic continue stopped', "∷ You've hit your ", '  ⎿  You’ve hit your 5-hour limit · resets ', '∷ Usage limit reached', '∷ Login reached its time limit',
    '⚠ Usage limit reached · limit resets ', '∷ Automatic continue cancelled', '⏺ Automatic continue cancelled ·', ''];
  const run = text => {
    const start = process.hrtime.bigint();
    autoContinueStop(text); withoutWorkingResumeStops(text, currentStopPhrases(text)); claudeLimitLine(text); stableScreenText(text); terminal429(`■ 429 Too Many Requests\n${text}`, 0);
    return Number(process.hrtime.bigint() - start) / 1e6;
  };
  const best = text => Math.min(run(text), run(text), run(text));
  let worst = {ratio: 0}, longest = 0;
  for (const head of heads) for (const [name, piece] of Object.entries(pieces)) for (const end of ['끝', '·', '(']) {
    const screen = size => `${head}${piece.repeat(Math.ceil(size / piece.length))}${end}\n\n${A.composer()}`;
    // 제곱 시간이면 짧은 줄에서 먼저 걸러 시험이 몇 분씩 멈추지 않게 한다.
    const [short, middle] = [best(screen(1_000)), best(screen(4_000))];
    assert.ok(middle / Math.max(short, 1) < 10, `${head}+${name}+${end} ${short.toFixed(1)}→${middle.toFixed(1)}ms`);
    let small = best(screen(25_000)), large = best(screen(100_000));
    // 다른 일로 느려진 한 번에 속지 않게, 비율이 크면 다시 재서 가장 빠른 값을 쓴다.
    for (let again = 0; again < 3 && large / Math.max(small, 1) > 6; again++) large = Math.min(large, best(screen(100_000)));
    longest = Math.max(longest, large);
    // 4배 길이: 비례하면 4배, 제곱이면 16배다. 아주 짧은 시간의 흔들림은 밑값 1ms로 누른다.
    const ratio = large / Math.max(small, 1);
    if (ratio > worst.ratio) worst = {ratio, head, name: `${name}+${end}`, small, large};
  }
  // 배너 위 상세 줄·접힌 안내 줄 자리의 긴 줄(초기화 시각·시간대·안내 문장 식)도 같다.
  const paired = (row, size) => ["  ⎿  You've hit your 5-hour limit · resets 4pm", row(size), '', '∷ Usage limit reached · set to continue automatically at 4pm', '', A.composer()].join('\n');
  for (const [name, piece] of Object.entries({...pieces, 숫자빈칸: '1 ', 숫자: '1', 안내: '/upgrade or '})) for (const start of ['     ', '     /usage-credits to ', '     /usage-credits to finish\n     ', '     (', '     다음 일정은 ']) {
    const row = size => `${start}${piece.repeat(Math.ceil(size / piece.length))}끝`;
    const [short, middle] = [best(paired(row, 1_000)), best(paired(row, 4_000))];
    assert.ok(middle / Math.max(short, 1) < 10, `${start}+${name} ${short.toFixed(1)}→${middle.toFixed(1)}ms`);
    const small = best(paired(row, 25_000));
    let large = best(paired(row, 100_000));
    for (let again = 0; again < 3 && large / Math.max(small, 1) > 6; again++) large = Math.min(large, best(paired(row, 100_000)));
    longest = Math.max(longest, large);
    const ratio = large / Math.max(small, 1);
    if (ratio > worst.ratio) worst = {ratio, head: start, name, small, large};
  }
  // 접힌 줄이 아주 많은 화면(이어 붙이기)도 같다.
  const many = count => `${'∷ Automatic continue\n'.repeat(count)}${'  이어진 줄\n'.repeat(count)}\n${A.composer()}`;
  const rows = best(many(20_000)) / Math.max(best(many(5_000)), 1);
  t.diagnostic(`가장 큰 비율 ${worst.ratio.toFixed(1)}배(${worst.head}+${worst.name} ${worst.small.toFixed(1)}→${worst.large.toFixed(1)}ms) 10만 자 최대 ${longest.toFixed(1)}ms 줄 수 4배 ${rows.toFixed(1)}배`);
  assert.ok(worst.ratio < 10, JSON.stringify(worst));
  assert.ok(rows < 10, String(rows));
});
