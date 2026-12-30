// 시계 없는 Claude 진행 줄(KDN-TODO-1103), 접힌 취소 줄 아래 들여쓴 진행 줄(1144), 감독 화면의 자동 계속 취소(1146).
// Why: 창이 좁으면 Claude가 진행 줄의 `(시계 · …)`를 통째로 빼서, 일하는 역할이 놀고 있다고 읽혔다.
// 표본은 실제 화면 36장(fixtures/claude-progress-fold-screens.json)이고 나머지는 합성이다. 역할 이름은 가짜다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {readStatusLine, workingClockText, statusProgress, withoutWorkingResumeStops, assessIdleStop, IDLE_STOP_AFTER_MS}
  from '../src/watch-status-line.mjs';
import {claudeLimitFooter, joinNoticeRows} from '../src/claude-limit-line.mjs';
import {currentStopPhrases, currentUsageLimit, phraseOfLine, STOP_PHRASES, SUPERVISOR_ERROR_PATTERN}
  from '../src/watch-stop-phrases.mjs';
import {autoContinueStop} from '../src/watch-auto-continue-resume.mjs';
import {createStoppedWatch, STOPPED_AFTER_MS} from '../src/watch-stopped.mjs';
import {SupervisorHealth, SUPERVISOR_CHECK_MS, SUPERVISOR_ERROR_MS} from '../src/watch-supervisor-health.mjs';
import {buildSupervisorScope} from '../src/watch-scope.mjs';
import {changeDigest} from '../src/watch-roles.mjs';

const FOOT = ['  ~/Dev/demo[main]', '  ⏵⏵ bypass permissions on (shift+tab to cycle)'];
const RULE = '─'.repeat(60);
const DONE = '✻ Baked for 9s · done 1:02 PM';
const box = (rows, {input = '❯ ', rule = RULE, foot = FOOT, lead = '⏺ 앞선 응답 한 줄'} = {}) =>
  [lead, '', ...rows, '', rule, input, rule, ...foot].join('\n');
const WORKING = {kind: 'working', tool: 'claude', clockSec: null};
const IDLE = {kind: 'idle', tool: 'claude', clockSec: null};

// ---- KDN-TODO-1103: 실제 표본 36장 ----
const {screens: SAMPLES} = JSON.parse(fs.readFileSync(
  new URL('./fixtures/claude-progress-fold-screens.json', import.meta.url), 'utf8'));
// 표본에는 진행 줄과 그 아래 3줄만 있다. 그 아래 입력칸까지 실제 화면 순서로 잇는다.
function wholeScreen({width, rows, rest = []}) {
  const rule = '─'.repeat(width), last = rows.at(-1);
  const tail = last.startsWith('❯') ? [rule] : last.startsWith('─') ? ['❯ ', rule] : [...rest, '', rule, '❯ ', rule];
  return ['⏺ Bash(npm test)', '  ⎿  12 passed', '', ...rows, ...tail, ...FOOT].join('\n');
}

test('실제 표본 36장: 진행 줄 24장은 시계가 없거나 접혀도 일하는 중이고, 끝난 턴 8장과 /compact 출력 4장은 아니다', () => {
  assert.deepEqual(['working', 'done', 'compacted'].map(kind => SAMPLES.filter(s => s.expect === kind).length), [24, 8, 4]);
  for (const sample of SAMPLES) {
    const screen = wholeScreen(sample), label = `${sample.n}번 폭 ${sample.width}`;
    assert.deepEqual(readStatusLine(screen), sample.expect === 'working' ? {...WORKING, clockSec: sample.clockSec} : IDLE, label);
    if (sample.clockSec == null) assert.equal(workingClockText(screen), null, label);
    assert.equal(currentStopPhrases(screen).size, 0, label);
    assert.equal(currentUsageLimit(screen), null, label);
  }
  // 바뀌는 것은 시계가 없던 진행 줄 11장뿐이다.
  assert.deepEqual(SAMPLES.filter(s => s.expect === 'working' && s.before === 'idle').map(s => s.n), [1, 2, 4, 6, 10, 16, 22, 27, 28, 30, 33]);
});

const CLOCKLESS = {
  '한 낱말': ['· Grooving…'],
  '여러 낱말': ['✳ Compacting conversation…'],
  '점 세 개': ['✢ Fixing the login bug...'],
  '줄 끝 빈칸': ['✶ 로그인 오류 고치는 중…   '],
  '두 줄로 접힘': ['· Fixing the login bug in the', '  parser…'],
  '말줄임표가 첫 줄에 남은 접힘': ['✽ Fixing the login bug in the …', '  parser'],
  '세 줄로 접힘': ['✻ Fixing the login bug in the', '  parser and adding regression', '  tests for it…'],
  '팁 한 줄': ['✳ Compacting conversation…', '  ⎿  Tip: Run /doctor'],
  '팁이 접힘': ['✳ Compacting conversation…', '  ⎿  Tip: Run /doctor', '     prompt-audit to tune', '     CLAUDE.md and skills'],
};
test('시계 없는 진행 줄: 기호가 돌아도, 접혀도, 팁이 붙어도, 입력칸에 글이 있어도 일하는 중이고 시계는 모른다', () => {
  for (const [name, rows] of Object.entries(CLOCKLESS)) {
    for (const mark of '✻✶✳✢✽·') {
      const turned = [mark + rows[0].slice(1), ...rows.slice(1)];
      assert.deepEqual(readStatusLine(box(turned)), WORKING, `${name} ${mark}`);
    }
    assert.deepEqual(readStatusLine(box(rows, {input: '❯ 쓰던 글'})), WORKING, name);
    assert.deepEqual(readStatusLine(box(rows, {input: '❯\u00a0'})), WORKING, name);
    for (const rule of ['──── 가짜 제목 ─', '─ 가짜 제목 ─', ' 가짜 긴 제목이 잘린… ─']) {
      assert.deepEqual(readStatusLine(box(rows, {rule})), WORKING, `${name} ${rule}`);
    }
    assert.equal(workingClockText(box(rows)), null, name);
    assert.deepEqual(statusProgress(box(rows), 3), {status: WORKING, moving: false}, name);
  }
  // 시계가 보이는 줄이 있으면 예전처럼 그 시계를 읽는다.
  const running = box(['⏺ Bash(npm test)', '  ⎿  Running… (12s)', '', '· Fixing the login bug…']);
  assert.equal(readStatusLine(running).clockSec, 12);
});

const NOT_WORKING = {
  '끝난 턴': [DONE],
  '끝난 턴이 잘림': ['✻ Baked for 9s · done …'],
  '끝난 턴이 접힘': ['✻ Baked for 1m 9s · done', '  1:02 PM · 3 shells still…'],
  '끝난 턴의 백그라운드 표시': ['✻ Baked for 9s · done 1:02 PM · 3 shells still running'],
  '과거 진행 줄 아래에 끝난 턴': ['· Fixing the login bug…', '', DONE],
  '과거 진행 줄 아래에 응답': ['· Fixing the login bug…', '', '⏺ 다 고쳤다.'],
  '과거 진행 줄 아래에 도구 출력': ['· Fixing the login bug…', '  ⎿  Compacted (ctrl+o to see full summary)'],
  '과거 진행 줄 아래에 들여쓴 글': ['· Fixing the login bug…', '', '  응답이 이어진 글'],
  '팁이 아닌 딸린 줄': ['· Fixing the login bug…', '  ⎿  Tips: 목록'],
  '들여쓴 본문': ['  · Fixing the login bug…'],
  '들여쓴 여러 줄 본문': ['  ✳ Fixing the login bug in the', '  parser…'],
  '꺾쇠 인용': ['> · Fixing the login bug…'],
  '도구 출력 인용': ['  ⎿  ✳ Compacting conversation…'],
  '응답 머리표': ['⏺ 로그인 오류를 고치는 중…'],
  '별표 목록': ['* 로그인 오류 항목…'],
  '줄표 목록': ['- 로그인 오류 항목…'],
  '일반 문장': ['로그인 오류를 고치는 중…'],
  '말줄임표가 없음': ['· Fixing the login bug'],
  '말줄임표 뒤에 글': ['✢ 로그인 오류를 고치는 중… (참고)'],
  '말줄임표만': ['· …'],
  '접힌 줄에 새 머리표': ['· Fixing the login bug in the', '  ⏺ parser…'],
  '한 칸 들여쓴 이음': ['· Fixing the login bug in the', ' parser…'],
  '깊게 들여쓴 이음': ['· Fixing the login bug in the', '      parser…'],
  '낱말에 붙은 말줄임표 아래에 다른 글': ['· Fixing the login bug…', '  다른 글'],
  '긴 문장': [`· ${'고치는 중 '.repeat(40)}…`],
  '끝난 턴이 시간 앞에서 접힘': ['✻ Baked for', '  9s · done …'],
  '우편·입력 글이 접혀 첫 칸에 온 줄': ['❯ qa-top → qa-boss 진행 문구 예시', '· Grooving…'],
  '응답 바로 아래에 붙은 예시': ['⏺ 예시', '· Grooving…'],
  '도구 줄 바로 아래에 붙은 예시': ['⏺ Bash(cat example)', '· Fixing the login bug in the', '  parser…'],
  '코드 울타리 안': ['⏺ 예:', '', '```', '', '· Grooving…'],
};
test('끝난 턴·본문·인용·과거 진행 줄은 시계 없는 진행 줄이 아니다', () => {
  for (const [name, rows] of Object.entries(NOT_WORKING)) {
    assert.deepEqual(readStatusLine(box(rows)), IDLE, name);
    assert.equal(workingClockText(box(rows)), null, name);
  }
});

test('입력칸 바로 위 자리를 확인하지 못하면 시계 없는 줄을 진행 줄로 읽지 않는다', () => {
  const row = '· Fixing the login bug…';
  for (const [name, screen] of Object.entries({
    '입력칸 없음': row, '가로선 없음': `${row}\n\n❯ `, '본문의 꺾쇠': `${row}\n\n${RULE}\n> \n${RULE}`,
    '들여쓴 입력칸(다른 실행기가 인용한 화면)': `  ${row}\n\n  ${RULE}\n  ❯ \n  ${RULE}`, 'codex 입력칸': `${row}\n\n${RULE}\n› `,
  })) assert.notEqual(readStatusLine(screen).kind, 'working', name);
  // 입력칸에 쓰는 중인 글과 사람이 붙여 넣은 화면.
  assert.equal(readStatusLine(box([DONE], {input: `❯ 쓰던 글\n  ${row}`})).kind, 'unknown');
  assert.equal(readStatusLine(box(['❯ 이 화면을 봐 줘', `  ${row}`])).kind, 'idle');
});

test('마지막 입력칸 아래에 새 출력이 있으면 그 위의 진행 줄은 지난 줄이다', () => {
  const past = below => ['· Grooving…', '', RULE, '❯ ', RULE, ...below].join('\n');
  for (const [name, below] of Object.entries({
    '새 응답과 끝난 턴': ['', '⏺ 이어진 응답', '', DONE], '끝난 턴만': ['', DONE], '접힌 끝난 턴': ['', '✻ Baked for', '  9s · done 1:02 PM'],
    '새 알림 줄': ['', '∷ Automatic continue cancelled · note'], '코드 울타리': ['', '```', '  글', '```'],
    '바닥글보다 긴 글': Array.from({length: 9}, (_, i) => `  이어진 글 ${i}`),
    'agy 화면에 인용된 Claude 입력칸': ['  ? for shortcuts', RULE, '>', RULE, '? for shortcuts'],
  })) assert.notEqual(readStatusLine(past(below)).kind, 'working', name);
  // 바닥글과 여러 줄 초안은 새 출력이 아니다.
  const footer = ['  ⚠ 안내', ...FOOT, '  Opus 5.5 | effort:medium | ctx:19%', '      ✔ Update installed · /restart to apply'];
  assert.deepEqual(readStatusLine(past(footer)), WORKING);
  const draft = ['❯ 쓰던 글', ...Array.from({length: 10}, (_, i) => `  이어 쓰는 글 ${i}`)].join('\n');
  assert.deepEqual(readStatusLine(box(['· Grooving…'], {input: draft, foot: ['  ~/Dev/demo[main]']})).kind, 'working');
});

test('시계 없는 진행 줄: 4분 멈춤은 내지 않고, 글이 그대로인 채 30분이면 멈춤으로 잡힌다', () => {
  const PARENTS = new Map([['qa-top', '@user'], ['qa-boss', 'qa-top'], ['qa-worker', 'qa-boss']]);
  const start = Date.UTC(2026, 11, 30, 3), iso = ms => new Date(ms).toISOString(), minute = 60_000;
  const works = [{key: 'qa/work-a', status: 'open', owner: 'qa-boss', revision: 1, at: iso(start), executions: [{key: 'qa/exec-a'}]}];
  const cards = [{key: 'qa/exec-a', id: 'exec-a', role: 'qa-worker', status: 'assigned', revision: 1, at: iso(start)}];
  const run = screenAt => {
    let saved = null;
    const sent = [], stops = [];
    const watch = createStoppedWatch({home: 'unused', env: {}, timeZone: 'Asia/Seoul', notify: text => { sent.push(text); return null; },
      store: {load: () => saved && JSON.parse(saved), save: state => { saved = JSON.stringify(state); }}});
    let states = new Map(), idle = 0;
    for (let n = 0; n <= 40; n++) {
      const now = start + n * minute, screen = screenAt(n);
      const seen = {role: 'qa-worker', session: 'kadan-qa-worker', alive: true, screen, digest: changeDigest(screen), doneMarker: null,
        startedAt: iso(start - minute)};
      const observations = new Map([['kadan-qa-worker', seen]]);
      const {status} = watch.tick({now, parents: PARENTS, observations, works, cards, letters: [], waits: []});
      if (status.items.length) stops.push(n);
      const result = assessIdleStop(states, observations, {elapsedMs: minute, intervalMs: minute, entries: [],
        tasks: [{role: 'qa-worker', taskId: 'exec-a', t: iso(start)}]});
      states = result.states;
      idle += result.alerts.length;
    }
    return {stops, sent: sent.length, idle};
  };
  assert.ok(IDLE_STOP_AFTER_MS < STOPPED_AFTER_MS);
  for (const [name, rows] of Object.entries(CLOCKLESS)) {
    const frozen = run(() => box(rows));
    assert.deepEqual([frozen.idle, frozen.sent, frozen.stops[0]], [0, 1, STOPPED_AFTER_MS / minute], name);
  }
  // 회전 기호가 도는 화면은 바뀐 화면이라 30분 멈춤이 아니다(살아서 일하는 좁은 창). 기호까지 얼어붙은 위 화면만 잡힌다.
  const spun = run(n => box([`${'✻✶✳✢✽·'[n % 6]} Fixing the login bug…`]));
  assert.deepEqual([spun.idle, spun.sent, spun.stops], [0, 0, []]);
  // 시계가 보이다가 좁아져 사라진 채 얼어붙으면 사라진 순회부터 30분이다.
  assert.equal(run(n => box([n < 5 ? `· Grooving… (${n + 1}s)` : '· Grooving…'])).stops[0], 5 + STOPPED_AFTER_MS / minute);
  // 진행 글이 바뀌면 일하는 중이라 30분을 다시 센다.
  assert.deepEqual(run(n => box([`· Fixing part ${'abcdefgh'[Math.floor(n / 10)]}…`])).stops, []);
});

test('한도 바닥글: 입력칸 위가 시계 없는 진행 줄이면 시계 있는 줄과 같이 한도가 아니다', () => {
  const foot = ['  ⚠ Usage limit reached · limit resets 3:10pm', '  Continuing automatically at 3:10pm · Esc to cancel'];
  for (const [name, rows] of Object.entries(CLOCKLESS)) assert.equal(claudeLimitFooter(box(rows, {foot})), null, name);
  // 울타리가 열린 채인 화면은 입력칸도 인용이라 바닥글 판정이 먼저 거른다.
  for (const [name, rows] of Object.entries(NOT_WORKING)) if (name !== '코드 울타리 안') assert.ok(claudeLimitFooter(box(rows, {foot})), name);
});

// ---- KDN-TODO-1144: 접힌 취소·멈춤 줄 바로 아래의 들여쓴 진행 줄 ----
// 알림 줄은 끝난 턴 뒤에 뜬다. 응답 바로 아래의 같은 줄은 인용으로 보는 기존 규칙이 있어 앞 줄을 바꾼다.
const after = (rows, more = {}) => box(rows, {lead: DONE, ...more});
const HEADS = ['∷', '⏺', '●', '◈'];
const PROGRESS = ['Baking… (4s)', 'Baking… (1m 4s · ↓ 2k tokens)', 'Baking... (4s · esc to interrupt)', 'Baking…', 'Compacting conversation… (12s)',
  'Compacting conversation…'];
const idsOf = screen => [...withoutWorkingResumeStops(screen, currentStopPhrases(screen)).values()].map(line => phraseOfLine(line)?.id);
test('접힌 취소·멈춤 줄 바로 아래의 들여쓴 `·`·`*` 진행 줄은 본문에 잇지 않아 경보도 자동 재개도 없다', () => {
  for (const head of HEADS) for (const [word, id] of [['cancelled', 'claude-auto-continue-cancelled'], ['stopped', 'claude-auto-continue-stopped']]) {
    const fold = [`${head} Automatic continue`, `  ${word} · Claude Code relaunched during the wait`];
    assert.deepEqual(idsOf(after(fold)), [id], `${head} ${word}`);
    for (const mark of ['·', '*', '✻', '✽']) for (const progress of PROGRESS) {
      const rows = [...fold, `  ${mark} ${progress}`], label = `${head} ${word} ${mark} ${progress}`;
      assert.deepEqual(idsOf(after(rows)), [], label);
      assert.equal(autoContinueStop(after(rows)), null, label);
      assert.equal(joinNoticeRows(rows, 0, {slash: true}).end, 1, label);
    }
  }
});

test('들여쓴 진행 줄이 두 줄로 접히거나 한 줄짜리 알림 아래에 와도 경보·자동 재개·5분 점검이 없다', () => {
  const folds = [['Fixing the login bug in the', 'parser…'], ['Fixing the login bug in the …', 'parser'], ['Fixing the login bug in the', 'parser… (4s)'],
    ['Fixing the login bug in the', 'parser and adding regression', 'tests for it… (1m 4s · ↓ 2k tokens)'], ['Grooving…'], ['Grooving… (4s)'],
    // 접힌 뒷부분이 경로라 `/`로 시작해도 진행 줄이다.
    ['Fixing the login bug in the', '/parser…'], ['Fixing the login bug in the', '/parser… (4s)'], ['Fixing the login bug in the …', '/parser']];
  for (const head of HEADS) for (const word of ['cancelled', 'stopped']) {
    const note = `${word} · Claude Code relaunched during the wait`;
    for (const notice of [[`${head} Automatic continue ${note}`], [`${head} Automatic continue`, `  ${note}`]]) {
      assert.deepEqual(idsOf(after(notice)), [`claude-auto-continue-${word}`], `${notice}`);
      for (const mark of ['·', '*', '✻', '✽']) for (const [first, ...rest] of folds) {
        const rows = [...notice, `  ${mark} ${first}`, ...rest.map(row => `    ${row}`)], label = rows.join(' / ');
        // 이어진 줄이 기호와 같은 깊이여도 말줄임표가 낱말에 붙어 끝나면 진행 줄이다(한 줄짜리와 같은 기준).
        if (/\S…/u.test(rest.at(-1) ?? '')) assert.deepEqual(idsOf(after([...notice, `  ${mark} ${first}`, ...rest.map(row => `  ${row}`)])), [], label);
        assert.deepEqual(idsOf(after(rows)), [], label);
        assert.equal(autoContinueStop(after(rows)), null, label);
        if (word === 'cancelled' && head === '∷') assert.deepEqual(checks('qa-boss', () => after(rows), HALF_HOUR), [], label);
      }
    }
  }
});

test('`·` 구분자에서 접힌 줄은 그대로 잇는다: 취소·멈춤·한도 줄', () => {
  // 알림 자체의 이어진 줄은 기호와 같은 깊이다. 더 깊게 들여쓴 줄만 진행 줄의 접힌 줄로 본다.
  for (const head of HEADS) for (const word of ['cancelled', 'stopped']) for (const rest of [['  · your login changed or', '  ended …'],
    ['  · your login changed …', '  · send a prompt …', '  to continue'], ['  · resets 3pm …', '  (Asia/Seoul)']]) {
    const rows = [`${head} Automatic continue`, `  ${word} · note`, ...rest];
    assert.deepEqual(idsOf(after(rows)), [`claude-auto-continue-${word}`], rows.join(' / '));
    assert.equal(joinNoticeRows(rows, 0, {slash: true}).end, rows.length - 1, rows.join(' / '));
  }
  const hinted = ["∷ You've hit your 5-hour limit", '  · resets 3pm …', '     /upgrade to increase your usage limit.'];
  assert.equal(joinNoticeRows(hinted, 0).end, 1);
  // 명령 안내(`/login`·`/upgrade`·`/usage-credits`)는 더 깊게 들여써도 경로가 아니다.
  for (const hint of ['/login', '/upgrade to increase your usage limit.', '/usage-credits to finish what you’re working on.']) {
    for (const word of ['cancelled', 'stopped']) {
      const rows = ['∷ Automatic continue', `  ${word} · note`, '  · resets 3pm …', `     ${hint}`];
      assert.deepEqual(idsOf(after(rows)), [`claude-auto-continue-${word}`], rows.join(' / '));
      assert.equal(joinNoticeRows(rows, 0, {slash: true}).end, 3, rows.join(' / '));
    }
  }
  const tails = ['· your login changed or ended', '· send a prompt to continue', '· Claude Code relaunched …', '· your login changed …',
    '· resets 3pm …', '· 3 tasks (4s)', '· see… (docs)', '* send a prompt to continue'];
  for (const head of HEADS) for (const tail of tails) for (const word of ['cancelled', 'stopped']) {
    const rows = [`${head} Automatic continue`, `  ${word} · note`, `  ${tail}`];
    assert.deepEqual(idsOf(after(rows)), [`claude-auto-continue-${word}`], `${head} ${word} ${tail}`);
    assert.equal(joinNoticeRows(rows, 0, {slash: true}).end, 2, `${head} ${word} ${tail}`);
  }
  for (const lead of ['  ⎿  ', '∷ ']) {
    const rows = [`${lead}You've hit your 5-hour limit`, '     · resets 3pm (Asia/Seoul)', '     /upgrade to increase your usage limit.'];
    assert.match(currentUsageLimit(after(['❯ 계속', '', ...rows]))?.line ?? '', /limit · resets 3pm \(Asia\/Seoul\)$/u, lead);
  }
});

// ---- KDN-TODO-1146: 감독·슈퍼감독 화면의 자동 계속 취소 ----
const CANCELLED = 'Automatic continue cancelled · Claude Code relaunched during the wait, so the task will not resume on its own';
const T = '2026-12-30T00:00:00.000Z', EPOCH = Date.parse(T);
const PARENTS = new Map([['qa-worker', 'qa-boss'], ['qa-boss', 'qa-top'], ['qa-top', '@user']]);
const CARD = {id: 'task', key: 'qa/task', role: 'qa-worker', status: 'assigned', workType: 'execution', title: '시험', activity: 'running', board: 'qa'};
const ENTRIES = [...['qa-worker', 'qa-boss', 'qa-top'].map((role, i) => ({kind: 'start', role, session: `kadan-${role}`, panePid: i + 1, t: T})),
  {kind: 'send', role: 'qa-worker', taskId: 'task', t: T}];
// 한 감독의 화면만 읽히게 하고 다른 감독은 평범한 화면이다. 후보가 난 순회의 [ms, 종류]를 모은다.
function checks(role, screenAt, untilMs) {
  const health = new SupervisorHealth(), scope = buildSupervisorScope([CARD], ENTRIES, PARENTS), found = [], alerts = [];
  for (let ms = 0; ms <= untilMs; ms += 60_000) {
    const observations = new Map(['qa-boss', 'qa-top'].map((name, i) => [`kadan-${name}`, {role: name, alive: true, pid: i + 2, expectedPid: i + 2,
      screen: name === role ? screenAt(ms) : after([DONE]), startedAt: T}]));
    const result = health.select({scope, observations, entries: ENTRIES, cards: [CARD], now: EPOCH + ms, enabled: true});
    alerts.push(...result.alerts);
    if (!result.candidate) continue;
    // 한 순회에 한 명씩 고르므로 다른 감독의 정기 확인도 시작 처리해야 차례가 돌아온다.
    health.started(result.candidate.session, result.candidate.input.current, EPOCH + ms);
    if (result.candidate.role === role) found.push([ms, result.candidate.input.check]);
  }
  assert.deepEqual(alerts, [], '점검은 후보만 내고 스스로 경보를 만들지 않는다');
  return found;
}
const HALF_HOUR = 30 * 60_000;

test('감독·슈퍼감독 화면이 자동 계속 취소로 멈추면 5분 오류 점검이 한 번 잡는다(머리표·접힘이 달라도 같다)', () => {
  for (const role of ['qa-boss', 'qa-top']) for (const head of HEADS) {
    for (const rows of [[`${head} ${CANCELLED}`], [`${head} Automatic continue`, '  cancelled · Claude Code relaunched', '  during the wait'],
      ["  ⎿  You've hit your Fable limit · resets 4pm (Asia/Seoul)", '', `${head} Usage limit reached · set to continue automatically at 4pm`, '',
        '❯ /model', '  ⎿  Kept model as Fable 5.2', '', `${head} ${CANCELLED}`]]) {
      assert.deepEqual(checks(role, () => after(rows), HALF_HOUR), [[SUPERVISOR_ERROR_MS, 'persistent-error']], `${role} ${rows.join('/')}`);
    }
  }
  // 5분이 되기 전에 다시 일을 시작하면 부르지 않는다.
  const resumed = ms => after(ms < SUPERVISOR_ERROR_MS - 60_000 ? [`∷ ${CANCELLED}`] : [`∷ ${CANCELLED}`, '', '❯ 계속', '', `✢ Baking… (${ms / 1000}s)`]);
  assert.deepEqual(checks('qa-boss', resumed, HALF_HOUR), []);
});

test('취소 문구가 우편·입력·도구 출력·응답 안에 있거나 일하는 중이면 5분 점검이 반응하지 않는다', () => {
  // 이번 일을 맡긴 우편처럼, 상위가 보낸 글 안에 취소 문구가 여러 꼴로 들어 있는 화면(역할 이름은 가짜).
  const mail = ['❯ qa-top → qa-boss · qa/work-progress-line', '', '  감독·슈퍼감독 화면의 `Automatic continue cancelled`도 5분 오류 점검이 본다.',
    '  실측 줄:', '', `  ∷ ${CANCELLED}`, '', '  ∷ Automatic continue', '    cancelled · Claude Code relaunched', '',
    '  인용된 글에는 반응하지 않는다.'];
  const quiet = {
    '맡김 우편': mail,
    '우편 끝이 취소 줄': [...mail.slice(0, 6)],
    '우편을 읽고 끝난 턴': [...mail, '', '⏺ 맡았다. 작업자에게 넘겼다.', '', DONE],
    '우편이 접혀 첫 칸에 온 줄': ['❯ qa-top → qa-boss 화면 끝에 이 줄이 있었다', `∷ ${CANCELLED}`],
    '도구 출력': ['⏺ Bash(kadan inbox read)', `  ⎿  ∷ ${CANCELLED}`],
    '도구 출력 뒷줄': ['⏺ Bash(kadan inbox read)', '  ⎿  본문', `     ∷ ${CANCELLED}`],
    '응답 속 인용': [`⏺ 화면에 "${CANCELLED}" 줄이 있었다.`],
    '응답 아래 들여쓴 줄': ['⏺ 이런 줄이다.', '', `  ∷ ${CANCELLED}`],
    '코드 울타리': ['⏺ 예:', '', '```', `∷ ${CANCELLED}`, '```'],
    '지난 취소 줄 아래 새 응답': [`∷ ${CANCELLED}`, '', '⏺ 이어서 했다.'],
    '지난 취소 줄 아래 끝난 도구': [`∷ ${CANCELLED}`, '', '❯ 계속', '', '⏺ 다 했다.', '', DONE],
    '응답 첫 줄로 인용하고 끝난 턴': ['❯ 어떤 문구였어?', '', `⏺ ${CANCELLED}`, '', DONE],
    '접힌 인용과 끝난 턴': ['❯ 어떤 문구였어?', '', '⏺ Automatic continue', '  cancelled · Claude Code relaunched', '', DONE],
    '일하는 중': [`∷ ${CANCELLED}`, '', '✢ Baking… (12s)'],
    '시계 없는 진행 줄': [`∷ ${CANCELLED}`, '', '· Fixing the login bug…'],
    '도구가 도는 중': [`∷ ${CANCELLED}`, '  ⎿  Running… (12s)'],
  };
  for (const role of ['qa-boss', 'qa-top']) {
    for (const [name, rows] of Object.entries(quiet)) assert.deepEqual(checks(role, () => after(rows), HALF_HOUR), [], `${role} ${name}`);
    for (const input of [`❯ ∷ ${CANCELLED}`, `❯ 이 줄을 봐 줘\n  ∷ ${CANCELLED}`]) {
      assert.deepEqual(checks(role, () => after([DONE], {input}), HALF_HOUR), [], `${role} ${input}`);
    }
    // 활성 한도 바닥글이 함께 보이면 한도 경보가 맡는다.
    const foot = ['  ⚠ Usage limit reached · limit resets 4pm', '  Continuing automatically at 4pm · Esc to cancel'];
    assert.deepEqual(checks(role, () => after([`∷ ${CANCELLED}`], {foot}), HALF_HOUR), [], role);
  }
});

test('연결 오류와 자동 계속 취소는 따로 5분을 센다', () => {
  const minute = 60_000, broken = '• Reconnecting... 2/5 (9m 34s • esc to interrupt)', cancelled = after([`∷ ${CANCELLED}`]);
  const from = at => ms => ms < at * minute ? broken : cancelled;
  for (const role of ['qa-boss', 'qa-top']) {
    // 4분에 취소로 바뀌면 1분 만에 부르지 않고, 5분 점검 뒤에 바뀌어도 취소가 5분 이어지면 다시 부른다.
    assert.deepEqual(checks(role, from(4), HALF_HOUR), [[9 * minute, 'persistent-error']], role);
    assert.deepEqual(checks(role, from(6), HALF_HOUR), [[5 * minute, 'persistent-error'], [11 * minute, 'persistent-error']], role);
    // 반대 방향(취소 뒤 연결 오류)도 같고, 같은 종류가 이어지면 예전처럼 한 번이다.
    assert.deepEqual(checks(role, ms => ms < 6 * minute ? cancelled : broken, HALF_HOUR),
      [[5 * minute, 'persistent-error'], [11 * minute, 'persistent-error']], role);
    assert.deepEqual(checks(role, () => broken, HALF_HOUR), [[5 * minute, 'persistent-error']], role);
    // 앞 오류 줄이 새 취소 줄 위에 남아 있어도 취소로 바뀐 때부터 센다. 취소 줄 아래에 새 오류가 뜨면 다시 오류로 센다.
    for (const old of ['⏺ API Error: Your computer went to sleep mid-response', '• Reconnecting... 2/5', '502 Bad Gateway']) {
      const left = after([old, '', '❯ 계속', '', `∷ ${CANCELLED}`]), next = after([`∷ ${CANCELLED}`, '', old]);
      assert.deepEqual(checks(role, ms => ms < 4 * minute ? after([old]) : left, HALF_HOUR), [[9 * minute, 'persistent-error']], old);
      assert.deepEqual(checks(role, ms => ms < 6 * minute ? after([old]) : left, HALF_HOUR),
        [[5 * minute, 'persistent-error'], [11 * minute, 'persistent-error']], old);
      assert.deepEqual(checks(role, ms => ms < 4 * minute ? left : next, HALF_HOUR), [[9 * minute, 'persistent-error']], old);
    }
  }
});

test('취소 줄은 감독 낱말 검사에 섞지 않고, 5분 확인 뒤에는 예전처럼 1시간마다만 다시 본다', () => {
  const entry = STOP_PHRASES.find(phrase => phrase.id === 'claude-auto-continue-cancelled');
  assert.deepEqual([entry.scope, entry.action, entry.resume], [['worker', 'supervisor'], 'alert-supervisor', undefined]);
  for (const text of [`∷ ${CANCELLED}`, `x\n∷ ${CANCELLED}\n`]) assert.equal(SUPERVISOR_ERROR_PATTERN.test(text), false);
  assert.deepEqual(checks('qa-boss', () => after([`∷ ${CANCELLED}`]), SUPERVISOR_ERROR_MS + 2 * SUPERVISOR_CHECK_MS),
    [[SUPERVISOR_ERROR_MS, 'persistent-error'], [SUPERVISOR_ERROR_MS + SUPERVISOR_CHECK_MS, 'hourly'], [SUPERVISOR_ERROR_MS + 2 * SUPERVISOR_CHECK_MS, 'hourly']]);
});
