import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {reopenRole} from '../src/reopen.mjs';
import {wakeRoles, wakeOne, wakeOrder, wakeExitCode, tabReason, reopenDeps} from '../src/commands/reopen.mjs';
import {startDigest, recoveryLockPath} from '../src/secretary-resume.mjs';
import {generationLog} from './helpers/generation-log.mjs';
import {settingsWith, TABLE} from './helpers/runner-table.mjs';
import {chmodDenies} from './helpers/chmod-denied.mjs';

// Why: `kadan wake`(= reopen)가 이름 여러 개와 `--json`을 받는다(잠재우기 PR-2). 기준은 설계 문서의 "PR-2 기대값 표"다.
// 시험 이름의 [W…]·[R…]·[T…]는 그 표의 줄 번호다. 가짜 바닥으로 순서·항목·코드·종료 코드를 보고,
// 실제 tmux·CLI 왕복은 stop-reopen-tmux.test.mjs가 맡는다.
const MODEL = 'claude-haiku-5-5';
const CLAUDE = `claude --model ${MODEL} --effort low --dangerously-skip-permissions`;
const id = n => `0197aaaa-1111-4222-8333-${String(n).padStart(12, '0')}`;
const ITEM_KEYS = ['role', 'ok', 'result', 'session', 'runner', 'model', 'panePid', 'window', 'rottieTerminalId',
  'rottieTerminalIdReason', 'storedChecked', 'pendingCards', 'watchContinues', 'unheld', 'unheldSkipped'];
const REFUSED_KEYS = ['role', 'ok', 'result', 'code', 'message', 'forceable', 'details', 'also', 'warnings'];

// roles: 이름 목록. 역할마다 start + stop(대화 번호)이 있는 꺼진 역할이다. tweak(role, {start, stop})으로 고친다.
function world(roles = ['s', 'g'], {parents = {s: '@user', g: 's'}, tweak = () => {}, cmd = CLAUDE} = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-wake-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-wake-cwd-'));
  const entries = [], log = [], alive = new Set();
  roles.forEach((role, index) => {
    const session = `kadan-${role}`;
    const start = {kind: 'start', floor: 'tmux', role, session, cmd, cwd, panePid: String(100 + index),
      roleProfile: 'worker', by: 'boss', outputLog: generationLog(session, 1), t: '2026-12-01T00:00:00.000Z'};
    const stop = {kind: 'stop', role, session, by: 'boss', sleep: true, conversation: id(index + 1),
      t: '2026-12-01T01:00:00.000Z'};
    const made = {start, stop, skipStop: false};
    tweak(role, made);
    if (made.stop.conversationStart === undefined && made.stop.conversation) {
      made.stop.conversationStart = startDigest(made.start);
    }
    entries.push(made.start);
    if (!made.skipStop) entries.push(made.stop);
  });
  let pid = 200;
  const floor = {name: 'tmux', alive: session => alive.has(session), pid: () => String(pid),
    attach: session => `tmux attach -t ${session}`,
    stop: session => { log.push(['stop', session]); alive.delete(session); },
    create: options => {
      log.push(['create', options.role]); alive.add(options.session);
      return {panePid: String(++pid)};
    }};
  const deps = {read: () => entries,
    record: entry => { log.push(['record', entry.role]); entries.push({t: '2026-12-01T02:00:00.000Z', ...entry}); },
    modelChoices: () => new Map([[MODEL, ['low']]]),
    windowPolicy: () => ({}),
    openWindow: input => {
      log.push(['window', input.role]);
      return {method: 'manual', rottieTerminalIdReason: 'window-none'};
    },
    register: input => { log.push(['register', input.role]); return {registered: false, reason: '이미 등록됨'}; },
    pendingCards: () => [], exists: () => true, homeDir: home};
  const run = (names, {json = false, hidden = false, settings = () => settingsWith(),
    hierarchy = () => parents} = {}) => {
    const out = [], err = [];
    const done = wakeRoles({home, roles: names, floor, hidden, json, deps, settings, hierarchy,
      out: line => out.push(line), err: line => err.push(line)});
    return {...done, out, err};
  };
  const one = (role, extra = {}) => wakeOne({home, role, floor, settings: settingsWith(), deps, ...extra}).item;
  const starts = () => entries.filter(entry => entry.reopenOf).map(entry => entry.role);
  return {home, cwd, entries, log, alive, floor, deps, run, one, starts};
}

test('[W2][W23] 이름이 하나여도 results 배열이고, 성공 항목의 칸은 표의 15개다', () => {
  const w = world(['s']);
  const {results, exitCode, out} = w.run(['s'], {json: true});
  assert.equal(results.length, 1);
  assert.deepEqual(Object.keys(results[0]), ITEM_KEYS);
  assert.deepEqual(results[0], {role: 's', ok: true, result: 'woken', session: 'kadan-s', runner: 'claude',
    model: MODEL,
    panePid: '201', window: 'manual', rottieTerminalId: null, rottieTerminalIdReason: 'window-none',
    storedChecked: true, pendingCards: [], watchContinues: true, unheld: [], unheldSkipped: []});
  assert.equal(exitCode, 0);
  assert.match(out[0],
    /^다시 열림: kadan-s \(claude claude-haiku-5-5, 대화 0197aaaa-1111-4222-8333-000000000001, /);
  assert.equal(out.length, 1, '이름이 하나면 요약 줄이 없다');
  assert.deepEqual(w.starts(), ['s'], '시작 줄 하나');
});

test('[W5][W6][W7] 적은 순서와 상관없이 상위 → 하위로, 앞 역할이 다 끝난 뒤 다음을 연다', () => {
  const w = world(['g', 's']);
  const {results, exitCode, out} = w.run(['g', 's']);
  assert.deepEqual(results.map(item => [item.role, item.result]), [['s', 'woken'], ['g', 'woken']]);
  assert.equal(exitCode, 0);
  // 하나씩: s의 세션 만들기·창·시작 줄·등록이 모두 끝난 뒤에 g를 만든다.
  assert.deepEqual(w.log, [['create', 's'], ['window', 's'], ['record', 's'], ['register', 's'],
    ['create', 'g'], ['window', 'g'], ['record', 'g'], ['register', 'g']]);
  assert.deepEqual(w.starts(), ['s', 'g']);
  assert.equal(out.at(-1), '깨움 2 · 거절 0 · 실패 0');
  assert.match(out[0], /^다시 열림: kadan-s /);
  assert.match(out[1], /^다시 열림: kadan-g /);
});

test('[W6] 순서 세부: 같은 깊이는 적은 순서, 관계표에 없는 이름은 맨 뒤, 다른 나무는 깊이만 비교한다', () => {
  const parents = new Map(Object.entries({s: '@user', g: 's', w: 'g', s2: '@user', g2: 's2'}));
  assert.deepEqual(wakeOrder(['w', 'g', 's'], parents), ['s', 'g', 'w']);
  assert.deepEqual(wakeOrder(['g2', 'g', 's2', 's'], parents), ['s2', 's', 'g2', 'g'], '깊이가 같으면 적은 순서');
  assert.deepEqual(wakeOrder(['x', 'w', 'y', 's'], parents), ['s', 'w', 'x', 'y'], '관계표에 없는 이름은 맨 뒤');
  assert.deepEqual(wakeOrder(['b', 'a'], null), ['b', 'a'], '관계표가 없으면 적은 순서');
});

test('[W8][W10] 상위가 거절돼도 하위는 깨운다 — --json 종료 2, 없으면 1', () => {
  for (const json of [true, false]) {
    const w = world(['s', 'g'], {tweak: (role, made) => { if (role === 's') made.skipStop = true; }});
    const {results, exitCode, err, out} = w.run(['s', 'g'], {json});
    assert.deepEqual(results.map(item => [item.role, item.result, item.code]),
      [['s', 'refused', 'not-stopped'], ['g', 'woken', undefined]]);
    assert.deepEqual(Object.keys(results[0]), REFUSED_KEYS);
    assert.equal(results[0].forceable, false);
    assert.equal(exitCode, json ? 2 : 1);
    assert.match(err.find(line => line.startsWith('깨우지 못함')), /^깨우지 못함: s — kadan-s의 마지막 기록이 stop이 아니다/);
    assert.equal(out.at(-1), '깨움 1 · 거절 1 · 실패 0');
    assert.deepEqual(w.starts(), ['g'], '거절된 역할은 원장 줄이 없다');
  }
});

test('[W9][W10] 한 역할의 실패(start-failed·예상 못 한 예외)가 나머지를 막지 않는다 — 종료 1', () => {
  for (const json of [true, false]) {
    const w = world(['s', 'g', 'x'], {parents: {s: '@user', g: 's', x: 'g'}});
    const create = w.floor.create, alive = w.floor.alive;
    w.floor.create = options => { if (options.role === 's') throw new Error('tmux 오류'); return create(options); };
    w.floor.alive = session => { if (session === 'kadan-g') throw new Error('조회 폭발'); return alive(session); };
    const {results, exitCode, out} = w.run(['s', 'g', 'x'], {json});
    assert.deepEqual(results.map(item => [item.role, item.result, item.code]),
      [['s', 'failed', 'start-failed'], ['g', 'failed', 'internal'], ['x', 'woken', undefined]]);
    assert.deepEqual(results[0].details, {error: 'tmux 오류'});
    assert.deepEqual(results[1].details, {error: '조회 폭발'});
    assert.equal(exitCode, 1);
    assert.equal(out.at(-1), '깨움 1 · 거절 0 · 실패 2');
    assert.deepEqual(w.starts(), ['x']);
  }
});

test('[W10] 종료 코드 합치기: --json은 실패 1 > 거절 2 > 성공 0, 없으면 거절·실패 1', () => {
  const woken = {result: 'woken', unheldSkipped: []}, refused = {result: 'refused'}, failed = {result: 'failed'};
  const stuck = {result: 'woken', unheldSkipped: [{key: 'a/w', reason: 'error'}]};
  const table = [[[woken], 0, 0], [[woken, refused], 2, 1], [[refused, failed, woken], 1, 1], [[failed], 1, 1],
    [[stuck], 1, 1], [[stuck, refused], 1, 1], [[], 0, 0]];
  for (const [results, json, plain] of table) {
    assert.equal(wakeExitCode(results, {json: true}), json);
    assert.equal(wakeExitCode(results, {json: false}), plain);
  }
});

test('[W11] 같은 이름을 두 번 적으면 한 번만 처리한다', () => {
  const w = world(['s']);
  const {results, out} = w.run(['s', 's']);
  assert.equal(results.length, 1);
  assert.deepEqual(w.starts(), ['s']);
  assert.equal(out.some(line => line.startsWith('깨움 ')), false, '이름이 하나로 줄면 요약 줄도 없다');
});

test('[W12] 여러 이름인데 관계표를 읽지 못하면 거절하지 않고 적은 순서로 깨운다', () => {
  const w = world(['g', 's']);
  const {results, exitCode, err} = w.run(['g', 's'], {hierarchy: () => { throw new Error('JSON 깨짐'); }});
  assert.deepEqual(results.map(item => [item.role, item.result]), [['g', 'woken'], ['s', 'woken']]);
  assert.equal(exitCode, 0);
  assert.deepEqual(err, ['관계표를 읽지 못해 적은 순서로 깨운다(JSON 깨짐)']);
  // 이름이 하나면 관계표를 읽지 않는다.
  const single = world(['s']);
  assert.deepEqual(single.run(['s'], {hierarchy: () => assert.fail('읽지 않는다')}).err, []);
});

test('[W14] --hidden은 모든 이름에 적용되고 창 점검은 역할마다 따로 한다', () => {
  const w = world(['s', 'g']);
  const seen = [];
  w.deps.windowPolicy = input => {
    seen.push(input);
    if (seen.length === 1) throw new Error('KADAN_HIDDEN_FORBIDDEN');
    return {};
  };
  const {results} = w.run(['s', 'g'], {json: true, hidden: true});
  assert.deepEqual(seen, [{roleProfile: 'worker', hidden: true}, {roleProfile: 'worker', hidden: true}]);
  assert.deepEqual([results[0].result, results[0].code], ['refused', 'window-refused']);
  assert.deepEqual([results[1].result, results[1].window, results[1].rottieTerminalIdReason],
    ['woken', 'hidden', 'hidden']);
  assert.equal(w.log.some(([kind]) => kind === 'window'), false, '창을 열지 않는다');
});

test('[W15][W16] 이미 살아 있는 역할은 거절(already-alive)이고 나머지는 깨운다 — 재우기의 already-asleep과 다르다', () => {
  for (const json of [true, false]) {
    const w = world(['s', 'g']);
    w.alive.add('kadan-s');
    const {results, exitCode} = w.run(['s', 'g'], {json});
    assert.deepEqual(results.map(item => [item.role, item.ok, item.result, item.code]),
      [['s', false, 'refused', 'already-alive'], ['g', true, 'woken', undefined]]);
    assert.match(results[0].message, /^이미 살아 있다: kadan-s — 살아 있는 역할은 kadan attach로 열고/);
    assert.equal(exitCode, json ? 2 : 1);
    assert.deepEqual(w.starts(), ['g']);
  }
});

test('[W17] 잠재움이 아닌 일반 종료·잠재움에서 종료로 바꾼 역할도 대화 번호가 있으면 깨운다', () => {
  const plain = world(['s'], {tweak: (role, made) => { delete made.stop.sleep; }});
  assert.equal(plain.run(['s']).results[0].result, 'woken');
  const ended = world(['s']);
  const last = ended.entries.at(-1);
  ended.entries.push({kind: 'stop', role: 's', session: 'kadan-s', sessionGone: true, sleepEnded: true,
    conversation: last.conversation, conversationStart: last.conversationStart, t: '2026-12-01T01:30:00.000Z'});
  assert.equal(ended.run(['s']).results[0].result, 'woken');
});

test('[W18][W19][W20][W21][W22] 보류 풀기 결과: unheld·unheldSkipped, 저장 오류면 깨웠어도 종료 1', () => {
  const held = [{key: 'app/a', revision: 3}, {key: 'app/b', revision: 5}];
  const withUnhold = unhold => {
    const w = world(['s'], {tweak: (role, made) => { made.stop.sleepHeldWorks = held; }});
    const seen = [];
    w.deps.unhold = input => { seen.push(input.held); return unhold; };
    return {...w, seen};
  };
  // W18: 그대로면 푼다.
  const all = withUnhold({unheld: ['app/a', 'app/b'], skipped: []});
  const first = all.run(['s'], {json: true});
  assert.deepEqual([first.results[0].unheld, first.results[0].unheldSkipped, first.exitCode],
    [['app/a', 'app/b'], [], 0]);
  assert.deepEqual(all.seen, [held], '잠재움 줄의 목록만 넘긴다');
  assert.ok(first.out.includes('보류 풂: app/a, app/b'));
  // W19: 풀지 않은 업무와 이유. 그 사이 바뀐 업무만 지금 revision을 싣는다.
  const some = withUnhold({unheld: ['app/a'], skipped: [{key: 'app/b', reason: 'changed', revision: 17},
    {key: 'app/c', reason: 'not-held', status: 'done', revision: 2}, {key: 'app/d', reason: 'owner-changed'},
    {key: 'app/e', reason: 'missing'}]});
  const second = some.run(['s'], {json: true});
  assert.deepEqual(second.results[0].unheldSkipped, [{key: 'app/b', reason: 'changed', revision: 17},
    {key: 'app/c', reason: 'not-held'}, {key: 'app/d', reason: 'owner-changed'}, {key: 'app/e', reason: 'missing'}]);
  assert.equal(second.exitCode, 0);
  assert.ok(second.out.includes('풀 것 없음: app/c (보류 아님: done)'));
  // W20: 저장 오류 — ok: true, woken인데 종료 코드는 1(--json 유무와 상관없다).
  for (const json of [true, false]) {
    const broken = withUnhold({unheld: [], skipped: [{key: 'app/a', reason: 'error', revision: 3}]});
    const third = broken.run(['s'], {json});
    assert.deepEqual([third.results[0].ok, third.results[0].result, third.exitCode], [true, 'woken', 1]);
    assert.deepEqual(third.results[0].unheldSkipped, [{key: 'app/a', reason: 'error'}]);
  }
  // W21: 보류한 업무가 없으면 두 칸은 빈 배열이다(null이 아니다).
  const none = world(['s']);
  none.deps.unhold = () => assert.fail('목록이 없으면 부르지 않는다');
  const fourth = none.run(['s'], {json: true}).results[0];
  assert.deepEqual([fourth.unheld, fourth.unheldSkipped], [[], []]);
  // W22: 거절·실패 항목에는 두 칸이 없고 아무것도 풀지 않는다.
  const refusedCase = withUnhold({unheld: ['app/a'], skipped: []});
  refusedCase.alive.add('kadan-s');
  const fifth = refusedCase.run(['s'], {json: true}).results[0];
  assert.equal('unheld' in fifth || 'unheldSkipped' in fifth, false);
  assert.deepEqual(refusedCase.seen, []);
});

// (나) 거절·실패 코드: 던지는 곳마다 한 줄. 문장은 예전 그대로이고(reopen.test.mjs가 고정) 여기서는 분류 칸만 본다.
const denied = file => Object.assign(new Error(`EACCES: permission denied, open '${file}'`), {code: 'EACCES'});
const CASES = [
  ['R1', 'non-tmux', {}, w => { w.floor.name = 'herdr'; }],
  ['R4', 'pid-mismatch', {reason: 'role-collision'}, w => { w.entries[0].role = 's!'; }],
  ['R5', 'already-alive', {}, w => { w.alive.add('kadan-s'); }],
  ['R5', 'already-alive', {}, w => { let asked = 0; w.floor.alive = () => ++asked > 1; }],
  ['R6', 'unknown-role', {}, w => { w.entries.length = 0; }],
  ['R7', 'not-stopped', {}, w => { w.entries.pop(); }],
  ['R8', 'handover-ended', {}, w => { w.entries[1].handoverId = '11111111-1111-4111-8111-111111111111'; }],
  ['R9', 'no-conversation', {reason: 'stop-missing', missing: 'timeout'},
    w => { Object.assign(w.entries[1], {conversation: undefined, conversationMissing: 'timeout'}); }],
  ['R9', 'no-conversation', {reason: 'legacy'}, w => { w.entries[1].conversation = undefined; }],
  ['R10', 'no-conversation', {reason: 'start-missing'}, w => { delete w.entries[0].cmd; }],
  ['R11', 'no-conversation', {reason: 'generation-mismatch'},
    w => { w.entries[1].conversationStart = 'f'.repeat(64); }],
  ['R12', 'non-tmux', {reason: 'start-floor'},
    w => { w.entries[0].floor = 'herdr'; w.entries[1].conversationStart = startDigest(w.entries[0]); }],
  ['R13', 'runner-unregistered', {reason: 'identity-unreadable'},
    w => { w.entries[0].cmd = 'sleep 300'; w.entries[1].conversationStart = startDigest(w.entries[0]); }],
  ['R14', 'runner-unregistered', {reason: 'settings-missing'}, () => {}, {settings: null}],
  ['R15', 'runner-unregistered', {runner: 'claude'}, () => {}, {settings: settingsWith({codex: TABLE.codex})}],
  ['R16', 'runner-no-resume', {runner: 'claude'}, () => {},
    {settings: settingsWith({claude: (({resume, ...rest}) => rest)(TABLE.claude)})}],
  // details.error는 오류 코드나 정해진 낱말 하나다. 운영체제 문장과 경로는 싣지 않는다(KDN-TODO-045).
  ['R17', 'wake-check-failed', {check: 'runner', error: 'error'},
    w => { w.deps.modelChoices = () => { throw new Error('목록 오류'); }; }],
  ['R17-2', 'wake-check-failed', {check: 'runner', error: 'EACCES'},
    w => { w.deps.modelChoices = () => { throw denied('/private/models.json'); }; }],
  ['R18', 'model-unregistered', {runner: 'claude', model: MODEL, reason: 'model-missing'},
    w => { w.deps.modelChoices = () => new Map([['other', []]]); }],
  ['R19', 'runner-no-resume', {runner: 'claude', reason: 'as-not-allowed'}, w => {
    Object.assign(w.entries[0], {launchSource: 'override', overrideKind: 'as',
      runnerChoice: {runner: 'claude', model: MODEL, effort: 'low'}});
    w.entries[1].conversationStart = startDigest(w.entries[0]);
  }, {settings: {...settingsWith(), blocked: [{model: MODEL, reason: '띄운 뒤 막음'}]}}],
  ['R20', 'cwd-missing', 'cwd', w => { fs.rmdirSync(w.cwd); }],
  ['R22', 'conversation-file-missing', {reason: 'file-missing'}, w => { w.deps.exists = () => false; }],
  ['R22-2', 'wake-check-failed', {check: 'stored', error: 'error'},
    w => { w.deps.exists = () => { throw new Error('권한 없음'); }; }],
  ['R22-3', 'wake-check-failed', {check: 'stored', error: 'EACCES'},
    w => { w.deps.exists = () => { throw denied('/private/talk.jsonl'); }; }],
  ['R23', 'runner-no-resume', {runner: 'claude', reason: 'resume-unbuildable'}, w => {
    w.entries[0].cmd = `${CLAUDE} --continue`;
    w.entries[1].conversationStart = startDigest(w.entries[0]);
  }],
  ['R24', 'window-refused', {}, w => { w.deps.windowPolicy = () => { throw new Error('ROTTIE_NOT_CONNECTED'); }; }],
  ['R25', 'pid-mismatch', {reason: 'generation-changed', retryable: true}, w => {
    w.deps.windowPolicy = () => {
      w.entries.push({kind: 'start', floor: 'tmux', role: 's', session: 'kadan-s', cmd: 'sleep 60', cwd: w.cwd,
        panePid: '300', t: '2026-12-01T01:10:00.000Z'},
      {kind: 'stop', role: 's', session: 'kadan-s', conversationMissing: 'not-ai-runner',
        t: '2026-12-01T01:20:00.000Z'});
      return {};
    };
  }],
];

test('[R1][R4]~[R25] 거절 코드: 던지는 곳마다 code·details가 정해지고 forceable은 늘 false, 원장은 바뀌지 않는다', () => {
  for (const [row, code, details, arrange, extra = {}] of CASES) {
    const w = world(['s']);
    arrange(w);
    const before = w.entries.length;
    const item = w.one('s', extra);
    const label = `${row} ${code}`;
    assert.deepEqual(Object.keys(item), REFUSED_KEYS, label);
    assert.deepEqual([item.ok, item.result, item.code, item.forceable, item.also, item.warnings],
      [false, 'refused', code, false, [], []], label);
    assert.deepEqual(item.details, details === 'cwd' ? {cwd: w.cwd} : details, label);
    assert.equal(typeof item.message === 'string' && item.message.length > 0, true, label);
    if (row !== 'R25' && row !== 'R6') assert.equal(w.entries.length, before, `${label}: 원장 줄 없음`);
    assert.equal(w.log.some(([kind]) => kind === 'create'), false, `${label}: 세션을 만들지 않는다`);
    assert.equal(wakeExitCode([item], {json: true}), 2, label);
    assert.equal(wakeExitCode([item], {json: false}), 1, label);
  }
});

test('[R1-2] 정확하지 않은 이름은 그 이름만 거절하고(unknown-role·not-canonical) 나머지는 계속한다', () => {
  const w = world(['s']);
  const {results, exitCode} = w.run(['s!', 's'], {json: true});
  assert.deepEqual(results.map(item => [item.role, item.result, item.code]),
    [['s', 'woken', undefined], ['s!', 'refused', 'unknown-role']]);
  assert.deepEqual(results[1].details, {reason: 'not-canonical', canonical: 's'});
  assert.match(results[1].message, /^역할 이름이 정확하지 않다\('s!'는 정규화하면 's'\)/);
  assert.equal(exitCode, 2);
});

test('[R1-3] 실행 모델 설정을 읽다 오류면 역할마다 wake-check-failed(check: runner)다: error는 오류 코드·낱말만, 문장은 message에', () => {
  const syntax = () => JSON.parse('{깨짐');
  const missing = () => { throw denied('/private/runner-settings.json'); };
  for (const [settings, error, sentence] of [[syntax, 'error', /JSON/], [missing, 'EACCES', /permission denied/]]) {
    const w = world(['s', 'g']);
    const {results, exitCode} = w.run(['s', 'g'], {json: true, settings});
    assert.equal(results.length, 2);
    for (const item of results) {
      assert.deepEqual([item.result, item.code, item.forceable, item.details],
        ['refused', 'wake-check-failed', false, {check: 'runner', error}]);
      assert.match(item.message, /^실행 모델 설정을 읽지 못했다: /);
      assert.match(item.message, sentence, '사람용 문장은 원인을 그대로 알린다');
    }
    assert.equal(exitCode, 2);
    assert.deepEqual(w.starts(), []);
  }
});

test('[R2] 기반 프로세스는 infrastructure 거절이다', () => {
  for (const role of ['비서', '대시보드', '디코', 'watch']) {
    const item = world([role], {parents: {}}).one(role);
    assert.deepEqual([item.result, item.code, item.forceable], ['refused', 'infrastructure', false]);
  }
});

test('[R3] 같은 역할에 다른 깨우기·재우기가 도는 중이면 in-progress(retryAfterMs)다', () => {
  const w = world(['s']);
  fs.mkdirSync(recoveryLockPath(w.home, 'kadan-s'));
  const item = w.one('s');
  assert.deepEqual([item.result, item.code, item.forceable, item.details],
    ['refused', 'in-progress', false, {retryAfterMs: 2000}]);
  assert.match(item.message, /역할 복원이 진행 중입니다/);
  assert.deepEqual(w.starts(), []);
});

test('[R21] 작업 폴더가 카단 홈 안이면 cwd-missing(inside-home)이다', () => {
  const w = world(['s']);
  const inside = path.join(w.home, 'work');
  fs.mkdirSync(inside);
  w.entries[0].cwd = inside;
  w.entries[1].conversationStart = startDigest(w.entries[0]);
  const item = w.one('s');
  assert.deepEqual([item.result, item.code, item.details],
    ['refused', 'cwd-missing', {cwd: inside, reason: 'inside-home'}]);
});

test('[R26][R27][R28] 실패 코드: start-failed · record-failed(sessionClosed 세 값) · internal — 종료 1', () => {
  const created = world(['s']);
  created.floor.create = () => { throw new Error('tmux 오류'); };
  const startFailed = created.one('s');
  assert.deepEqual([startFailed.ok, startFailed.result, startFailed.code, startFailed.forceable, startFailed.details],
    [false, 'failed', 'start-failed', false, {error: 'tmux 오류'}]);
  // R27: 시작 줄을 못 쓰면 방금 만든 세션만 닫는다. 닫음 true · 이번에 만든 것이 아님 false · 확인 못 함 null.
  const variants = [[w => {}, true], [w => { w.floor.pid = () => '999'; }, false],
    [w => { w.floor.pid = () => { throw new Error('조회 실패'); }; }, null]];
  for (const [arrange, sessionClosed] of variants) {
    const w = world(['s']);
    w.deps.record = () => { throw new Error('disk full'); };
    w.deps.openWindow = () => { arrange(w); return {method: 'manual'}; };
    const item = w.one('s');
    assert.deepEqual([item.result, item.code, item.details],
      ['failed', 'record-failed', {sessionClosed, error: 'disk full'}]);
    assert.match(item.message, /^시작 기록 실패 — /);
    assert.deepEqual(w.starts(), [], '원장 줄 없음');
    assert.equal(wakeExitCode([item], {json: true}), 1);
  }
  const broken = world(['s']);
  broken.deps.read = () => { throw new Error('원장 손상'); };
  const internal = broken.one('s');
  assert.deepEqual([internal.result, internal.code, internal.details], ['failed', 'internal', {error: '원장 손상'}]);
  for (const item of [startFailed, internal]) {
    assert.equal(wakeExitCode([item], {json: true}), 1);
    assert.equal(wakeExitCode([item], {json: false}), 1);
  }
});

test('[R29] 관계표 등록 실패·끝나지 않은 카드 세기 실패는 깨우기를 막지 않는다', () => {
  const w = world(['s']);
  w.deps.register = () => { throw new Error('등록 실패'); };
  w.deps.pendingCards = () => { throw new Error('카드 읽기 실패'); };
  const {results, exitCode} = w.run(['s'], {json: true});
  assert.deepEqual([results[0].result, results[0].pendingCards, exitCode], ['woken', [], 0]);
  assert.deepEqual(w.starts(), ['s']);
});

test('거절·실패 문장은 예전 그대로다: reopenRole이 던지는 오류에 분류 칸(wake)만 더해진다', () => {
  const w = world(['s']);
  w.alive.add('kadan-s');
  assert.throws(() => reopenRole({home: w.home, role: 's', session: 'kadan-s', floor: w.floor,
    settings: settingsWith(), deps: w.deps}), error => {
    assert.equal(error.message,
      '이미 살아 있다: kadan-s — 살아 있는 역할은 kadan attach로 열고, 프로그램만 다시 띄우려면 kadan restart를 쓴다');
    assert.deepEqual(error.wake, {result: 'refused', code: 'already-alive', details: {}});
    return true;
  });
});

test('[T1]~[T8] 탭 번호와 이유: 번호가 있으면 이유는 null, 없으면 창 선택과 여는 결과로 정한다', () => {
  const rottie = {kind: 'rottie'}, mac = 'darwin';
  assert.equal(tabReason(rottie, {method: 'rottie', rottieTerminalId: 't-1'}, mac), null, 'T1');
  assert.equal(tabReason(rottie, {method: 'rottie', rottieTerminalId: 't-1', created: false}, mac), null, 'T2');
  assert.equal(tabReason({kind: 'none'}, {method: 'manual'}, mac), 'window-none', 'T4');
  assert.equal(tabReason(rottie, {method: 'manual'}, 'linux'), 'window-none', 'T4: macOS가 아님');
  assert.equal(tabReason({error: 'KADAN_WINDOW_INVALID', value: 'x'}, {method: 'manual'}, mac), 'window-none', 'T5');
  assert.equal(tabReason({kind: 'orca'}, {method: 'orca', orcaTerminalHandle: 'h'}, mac), 'not-rottie', 'T6');
  assert.equal(tabReason({kind: 'orca'}, {method: 'manual'}, mac), 'not-rottie', 'T6: 그 창도 못 엶');
  assert.equal(tabReason(rottie, {method: 'manual', rottieConnect: 'failed', rottieConnectError: 'X'}, mac),
    'rottie-unreachable', 'T7');
  assert.equal(tabReason(rottie, {method: 'manual', rottieConnect: 'ok'}, mac), 'open-failed', 'T8');
  // 항목까지: 창을 연 쪽이 돌려준 번호·이유가 그대로 실리고, 원장 시작 줄에는 이유 칸이 없다.
  const variants = [[{method: 'rottie', rottieTerminalId: 't-9', rottieTerminalIdReason: null}, 'rottie', 't-9', null],
    [{method: 'manual', rottieTerminalIdReason: 'open-failed'}, 'manual', null, 'open-failed'],
    [{method: 'orca', orcaTerminalHandle: 'h', rottieTerminalIdReason: 'not-rottie'}, 'orca', null, 'not-rottie']];
  for (const [opened, window, tab, reason] of variants) {
    const w = world(['s']);
    w.deps.openWindow = () => opened;
    const item = w.run(['s'], {json: true}).results[0];
    assert.deepEqual([item.window, item.rottieTerminalId, item.rottieTerminalIdReason], [window, tab, reason]);
    assert.equal('rottieTerminalIdReason' in w.entries.at(-1), false, '시작 줄의 칸은 그대로다');
    assert.equal(w.entries.at(-1).rottieTerminalId, tab ?? undefined);
  }
  // T3: --hidden이면 창을 열지 않고 이유는 hidden이다.
  const hidden = world(['s']).run(['s'], {json: true, hidden: true}).results[0];
  assert.deepEqual([hidden.window, hidden.rottieTerminalId, hidden.rottieTerminalIdReason],
    ['hidden', null, 'hidden']);
});

test('[T7] 실제 의존성: 탭을 열기 직전 연결 확인이 실패하면 깨어난 채 rottie-unreachable이고 안내 줄은 주입한 통로로 간다', () => {
  const printed = [];
  const deps = reopenDeps(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-wake-deps-')), {choice: {kind: 'rottie'},
    platform: 'darwin', windowDeps: {rottieBin: '/nonexistent/rottie', print: line => printed.push(line),
      spawnFn: () => ({status: 1, stdout: '', stderr: '', error: Object.assign(new Error('없음'), {code: 'ENOENT'})})}});
  const opened = deps.openWindow({session: 'kadan-s', role: 's', cwd: os.tmpdir(), panePid: '1'});
  assert.deepEqual([opened.method, opened.rottieConnect, opened.rottieTerminalIdReason],
    ['manual', 'failed', 'rottie-unreachable']);
  assert.equal(printed.length, 1, '연결 안 됨 안내는 넘겨준 print로만 나간다(--json이면 stderr)');
  // macOS가 아니면 창을 열지 않고 이유는 window-none이다(T4).
  const linux = reopenDeps(os.tmpdir(), {choice: {kind: 'rottie'}, platform: 'linux'});
  assert.deepEqual(linux.openWindow({session: 'kadan-s', role: 's', cwd: os.tmpdir(), panePid: '1'}),
    {method: 'manual', rottieTerminalIdReason: 'window-none'});
});

// 실제 CLI(세션을 만들지 않는 갈래만): stdout이 JSON 한 덩어리인지와 종료 코드.
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const kadan = (args, env = {}) => spawnSync(process.execPath, [cli, ...args], {encoding: 'utf8',
  env: {...process.env, KADAN_WINDOW: 'none', KADAN_FLOOR: 'tmux', KADAN_ROLE: '',
    KADAN_SOCKET: `wake-multi-${process.pid}`, ...env}});
const USAGE = '사용법: kadan wake <역할> [<역할>...] [--hidden] [--json] (옛 이름 kadan reopen)';
// 없는 역할을 깨우는 갈래는 세션이 살아 있는지 tmux에 묻는다. tmux가 없는 기계에서는 건너뛴다.
const skip = spawnSync('tmux', ['-V']).status !== 0;

test('[W13] 이름이 없으면 usage — --json이면 results 없이 객체 하나, 종료 1', () => {
  const plain = kadan(['wake']);
  assert.deepEqual([plain.status, plain.stdout, plain.stderr], [1, '', `오류: ${USAGE}\n`]);
  const json = kadan(['wake', '--json']);
  assert.equal(json.status, 1);
  assert.deepEqual(JSON.parse(json.stdout),
    {ok: false, result: 'failed', code: 'usage', message: USAGE, forceable: false});
  const help = kadan(['wake', '--help']);
  assert.equal(help.stdout, `${USAGE}\n`);
});

test('[W3][W4][R6] 실제 CLI: 없는 역할 — --json 없으면 문장 한 줄·종료 1, 있으면 results·종료 2', {skip}, () => {
  const plain = kadan(['wake', 'nosuch']);
  assert.deepEqual([plain.status, plain.stdout, plain.stderr], [1, '', '오류: kadan-nosuch의 시작 기록이 없다\n']);
  for (const args of [['wake', '--json', 'nosuch', 'nosuch2'], ['reopen', 'nosuch', 'nosuch2', '--json']]) {
    const json = kadan(args);
    assert.equal(json.status, 2, json.stderr);
    const body = JSON.parse(json.stdout);
    assert.deepEqual(body.results.map(item => [item.role, item.ok, item.result, item.code, item.forceable]),
      [['nosuch', false, 'refused', 'unknown-role', false], ['nosuch2', false, 'refused', 'unknown-role', false]]);
    assert.match(json.stderr, /깨우지 못함: nosuch — kadan-nosuch의 시작 기록이 없다/);
    assert.match(json.stderr, /깨움 0 · 거절 2 · 실패 0/);
  }
  // --json 없이 여러 이름: 역할마다 한 줄 + 요약, 거절이 있으면 종료 1.
  const many = kadan(['wake', 'nosuch', 'nosuch2']);
  assert.equal(many.status, 1);
  assert.equal(many.stdout, '깨움 0 · 거절 2 · 실패 0\n');
  assert.match(many.stderr, /깨우지 못함: nosuch2 — /);
});

test('[R1][R1-2] 실제 CLI: tmux 바닥이 아니면 --json 없이도 종료 2, 이름이 정확하지 않으면 예전 문장·종료 1', () => {
  const plain = kadan(['wake', 'a', 'b'], {KADAN_FLOOR: 'herdr'});
  assert.deepEqual([plain.status, plain.stdout, plain.stderr], [2, '', '오류: wake는 tmux 바닥에서만 쓴다\n']);
  const json = kadan(['wake', 'a', 'b', '--json'], {KADAN_FLOOR: 'herdr'});
  assert.equal(json.status, 2);
  assert.deepEqual(JSON.parse(json.stdout).results.map(item => [item.role, item.result, item.code]),
    [['a', 'refused', 'non-tmux'], ['b', 'refused', 'non-tmux']]);
  const bad = kadan(['wake', 'a!']);
  assert.deepEqual([bad.status, bad.stderr],
    [1, "오류: 역할 이름이 정확하지 않다('a!'는 정규화하면 'a') — 정확한 이름으로 다시 실행한다\n"]);
});

test('[감독 수정-3] 실제 CLI: 창 설정이 틀리면 --json은 이름마다 window-refused(window-setting)·종료 2, 없으면 예전 그대로', () => {
  const plain = kadan(['wake', 'a'], {KADAN_WINDOW: 'bogus'});
  assert.deepEqual([plain.status, plain.stdout], [2, '']);
  assert.equal(plain.stderr, '오류: KADAN_WINDOW_INVALID: KADAN_WINDOW=bogus (orca|rottie|none만 허용)\n');
  const json = kadan(['wake', 'a', 'b', '--json'], {KADAN_WINDOW: 'bogus'});
  assert.equal(json.status, 2);
  assert.deepEqual(JSON.parse(json.stdout).results.map(item => [item.role, item.result, item.code, item.details]),
    [['a', 'refused', 'window-refused', {reason: 'window-setting'}],
      ['b', 'refused', 'window-refused', {reason: 'window-setting'}]]);
});

// ── 2라운드(검수 exec-12ae6ec4) ───────────────────────────────────────────────────────────────
test('[12ae6ec4-6] 깊이 65인 직선 관계표에서도 상위 → 하위 순서가 지켜진다', () => {
  const tree = Object.fromEntries(Array.from({length: 66}, (_, i) => [`d${i}`, i === 0 ? '@user' : `d${i - 1}`]));
  const parents = new Map(Object.entries(tree));
  assert.deepEqual(wakeOrder(['d64', 'd63'], parents), ['d63', 'd64']);
  assert.deepEqual(wakeOrder(['d65', 'd64', 'd63'], parents), ['d63', 'd64', 'd65']);
  // 순환하는 표가 넘어와도 끝난다(관계표 검증이 막지만 순서 계산이 멈추지 않게).
  assert.deepEqual(wakeOrder(['a', 'b'], new Map([['a', 'b'], ['b', 'a']])).sort(), ['a', 'b']);
});

test('[12ae6ec4-7] 실제 CLI: 공백뿐인 이름도 그 자리의 항목으로 나오고, 단독이면 예전처럼 부적합한 이름 오류다', {skip}, () => {
  const json = kadan(['wake', '--json', ' ', 'absent']);
  assert.equal(json.status, 2, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout).results.map(item => [item.role, item.result, item.code, item.details]), [
    [' ', 'refused', 'unknown-role', {reason: 'not-canonical', canonical: ''}],
    ['absent', 'refused', 'unknown-role', {}]]);
  const plain = kadan(['wake', ' ']);
  assert.deepEqual([plain.status, plain.stdout, plain.stderr], [1, '', '오류: 역할 이름이 비어 있거나 부적합하다\n']);
  // 빈 글자는 예전처럼 이름이 아니다(사용법).
  assert.equal(kadan(['wake', '']).stderr, `오류: ${USAGE}\n`);
});

// 잠재우기 PR-3 2라운드(exec-1bef2edf) F2: 깨우기의 대화 파일 확인을 실제 폴더 권한으로 본다(deps.exists를 끼우지 않는다).
test('[F2] 깨우기: 대화 저장 폴더에 권한이 없으면 conversation-file-missing이 아니라 wake-check-failed(stored)다', t => {
  const w = world(['s']);
  const project = path.join(w.home, '.claude', 'projects', 'app-example');
  fs.mkdirSync(project, {recursive: true});
  if (!chmodDenies(project)) return t.skip('권한 000이 막지 않는 환경이다(root)');
  const file = path.join(project, `${id(1)}.jsonl`);
  fs.writeFileSync(file, '{}\n');
  delete w.deps.exists;
  const before = w.entries.length;
  fs.chmodSync(project, 0);
  let denied;
  try { denied = w.one('s'); } finally { fs.chmodSync(project, 0o700); }
  assert.deepEqual([denied.result, denied.code, denied.forceable, denied.details.check],
    ['refused', 'wake-check-failed', false, 'stored']);
  assert.equal(denied.details.error, 'EACCES', '오류 코드만 싣는다');
  assert.equal(w.entries.length, before, '거절이면 원장 줄 없음');
  // 없음이 확정(파일을 옮김)이면 지금처럼 conversation-file-missing이다.
  fs.renameSync(file, path.join(w.home, 'moved.jsonl'));
  const missing = w.one('s');
  assert.deepEqual([missing.code, missing.details], ['conversation-file-missing', {reason: 'file-missing'}]);
  fs.renameSync(path.join(w.home, 'moved.jsonl'), file);
  assert.equal(w.one('s').result, 'woken', '파일이 있고 권한이 있으면 깨운다');
});

test('옛 이름 슈퍼감독의 정규화한 이름: 순서와 중복을 정하기 전에 원장 이름으로 푼다', () => {
  const OLD = 'qa.app-슈퍼감독', NEW = 'qa-app-슈퍼감독', CHILD = 'qa-child';
  const build = () => world([CHILD, OLD], {parents: {[OLD]: '@user', [CHILD]: OLD}, tweak: (role, {start, stop}) => {
    if (role !== OLD) return;
    start.roleProfile = 'super';
    start.session = stop.session = `kadan-${NEW}`;
    start.outputLog = generationLog(start.session, 1);
  }});
  for (const names of [[CHILD, OLD], [CHILD, NEW], [NEW, CHILD]]) {
    const w = build();
    const {results, exitCode} = w.run(names);
    assert.deepEqual(results.map(item => [item.role, item.result]), [[OLD, 'woken'], [CHILD, 'woken']], names.join(','));
    assert.deepEqual(w.log.filter(([kind]) => kind === 'create').map(([, role]) => role), [OLD, CHILD], names.join(','));
    assert.equal(exitCode, 0);
  }
  for (const names of [[OLD, NEW], [NEW, OLD]]) {
    const w = build();
    const {results, exitCode} = w.run(names, {json: true});
    assert.deepEqual(results.map(item => [item.role, item.result]), [[OLD, 'woken']], '같은 세션은 한 번만 처리한다');
    assert.equal(exitCode, 0);
    assert.deepEqual(w.starts(), [OLD]);
  }
});
