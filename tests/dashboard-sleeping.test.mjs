import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {createDatabase, writeStorageMarker, appendStream, storagePath, databaseIdentity} from '../src/storage.mjs';
import {DatabaseSync} from 'node:sqlite';
import {appendLedger} from '../src/ledger.mjs';
import {readLedgerIncremental} from '../src/ledger-incremental.mjs';
import {createWallServer} from '../src/wall.mjs';
import {createDashboardSleepingReader} from '../src/dashboard-sleeping.mjs';
import {createDashboardTodayReader} from '../src/dashboard-today.mjs';
import {createDashboardReaders} from '../src/commands/tree-wall.mjs';
import {planHierarchyPrune} from '../src/hierarchy-prune.mjs';
import {TEAM, AUD, EMAIL, HOST, makeKey, sign} from './helpers/access-jwt-fixture.mjs';
import {settingsWith} from './helpers/runner-table.mjs';
import {chmodDenies} from './helpers/chmod-denied.mjs';

// 잠재우기 PR-3 기대값 표(exec-81c74bb3 evidence/pr3-expectation-table.md)의 (가)·(나)·(마)를 줄 번호대로 단언한다.
// 시험 이름 앞의 [G1]·[W3]·[C1]·[X5]가 표의 줄이다. 원장·서버는 진짜(격리 홈·빈 포트), 설정·세션·파일 확인은 가짜다.
const T0 = Date.parse('2026-12-02T00:00:00.000Z');
const minute = n => new Date(T0 + n * 60_000).toISOString();
const HOME_DIR = '/home/example';
const CLAUDE = 'claude --model opus-x --effort high --dangerously-skip-permissions';
const CODEX = 'codex -p lite --model gpt-x -c model_reasoning_effort="low"';
const conv = n => `0197aaaa-1111-4222-8333-${String(n).padStart(12, '0')}`;
const storedFile = (n, project = 'app-example') => `${HOME_DIR}/.claude/projects/${project}/${conv(n)}.jsonl`;
const SUP = 'app-감독', TABLE_FILE = '/home/example/hierarchy.json';
const FIELDS = ['role', 'session', 'profile', 'parent', 'sleptAt', 'sleptBy', 'runner', 'model', 'cwd', 'repoRoot',
  'hasConversation', 'wakeable', 'storedChecked', 'wakeBlock', 'forced', 'children', 'unreadMail', 'waitingQuestions',
  'heldWorks', 'leftoverTab'];

function makeHome() {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-sleeping-')));
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  return home;
}
// 역할 하나를 띄우고 재운 기록. n: 대화 번호(저장 파일도 같이 만든다 — file: false면 만들지 않는다).
function nap(w, role, {at = 0, n = 1, cmd = CLAUDE, cwd = '/work/app-example', profile = 'worker', file = true,
  start = {}, stop = {}} = {}) {
  const session = `kadan-${role}`;
  appendLedger({kind: 'start', floor: 'tmux', role, session, panePid: 1, cmd, cwd, roleProfile: profile, by: SUP,
    t: minute(at), ...start}, w.home);
  appendLedger({kind: 'stop', role, session, by: '사람', sleep: true, conversation: conv(n), repoRoot: cwd,
    t: minute(at + 1), ...stop}, w.home);
  if (file) w.files.add(storedFile(n));
}
const question = (w, mailId, to, at, more = {}) => appendLedger(
  {kind: 'send', mailId, role: to, by: SUP, expectReply: true, t: minute(at), ...more}, w.home);
const kept = (w, mailId, to, at, more = {}) => appendLedger(
  {kind: 'send', transport: 'mailbox', mailId, role: to, by: SUP, t: minute(at), ...more}, w.home);
const table = (w, value, at = 0) => {
  w.state.table = value;
  appendLedger({kind: 'hierarchy-loaded', path: TABLE_FILE, by: 'watch', t: minute(at)}, w.home);
};

// 바깥 읽기를 모두 가짜로 끼운 판독기. calls: 이 시험이 바깥에서 센 호출 수, read.info(): 구현이 스스로 센 값.
function world(options = {}) {
  const home = makeHome(), files = new Set();
  const calls = {ledger: 0, sessions: 0, settings: 0, models: 0, hierarchy: 0, cwd: 0, exists: 0, globs: 0};
  const state = {sessions: [], settings: settingsWith(), models: {claude: ['opus-x'], codex: ['gpt-x']}, table: {},
    cwd: {}, existsError: null, globError: null, now: T0 + 3_600_000};
  const fail = value => { if (value instanceof Error) throw value; return value; };
  const read = createDashboardSleepingReader(home, {
    readEntries: () => { calls.ledger++;return readLedgerIncremental(home); },
    listSessions: () => { calls.sessions++;return fail(state.sessions).map(session => ({session, alive: true})); },
    settings: () => { calls.settings++;return fail(state.settings); },
    modelChoices: (_, runner) => { calls.models++;return new Map(fail(state.models[runner]).map(m => [m, []])); },
    readHierarchy: () => { calls.hierarchy++;return fail(state.table); },
    statCwd: folder => {
      calls.cwd++;
      if (state.cwd[folder]) throw Object.assign(new Error(state.cwd[folder]), {code: state.cwd[folder]});
      return {isDirectory: () => true};
    },
    exists: file => { calls.exists++;fail(state.existsError);return files.has(file); },
    findPaths: pattern => {
      calls.globs++;fail(state.globError);
      const quoted = pattern.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'));
      const re = new RegExp(`^${quoted.join('[^/]*')}$`);
      return [...files].filter(file => re.test(file));
    },
    homeDir: HOME_DIR, now: () => state.now, ...options});
  const w = {home, files, calls, state, read};
  w.items = () => read().sleeping;
  w.one = role => read().sleeping.find(item => item.role === role);
  w.wake = role => {
    const {wakeable, storedChecked, wakeBlock} = w.one(role);
    return {wakeable, storedChecked, wakeBlock};
  };
  // 한 번 조회하는 동안 늘어난 호출 수(바깥에서 센 것)와 구현의 셈.
  w.measure = () => {
    const before = {...calls}, info = read.info(), value = read(), after = read.info();
    const delta = (now, was) => Object.fromEntries(Object.keys(was).map(key => [key, now[key] - was[key]]));
    return {value, calls: delta(calls, before), stats: delta(after, info)};
  };
  return w;
}
const stateOf = body => { const {collectedAt, ...rest} = body;return rest; };
const block = (code, details) => ({wakeable: code === 'unknown' ? null : false, code, details});
const blockOf = wake => ({wakeable: wake.wakeable, code: wake.wakeBlock?.code, details: wake.wakeBlock?.details});

test('[G1][C5] 잠든 역할이 없으면 맨 위 칸은 둘뿐이고 설정·관계표·세션·파일을 보지 않는다', () => {
  const w = world();
  appendLedger({kind: 'start', floor: 'tmux', role: 'app-작업자', session: 'kadan-app-작업자', panePid: 1, cmd: CLAUDE,
    cwd: '/work/app-example', by: SUP, t: minute(0)}, w.home);
  appendLedger({kind: 'stop', role: 'app-작업자', session: 'kadan-app-작업자', by: '사람', conversation: conv(1),
    t: minute(1)}, w.home);
  question(w, 'q-1', 'app-작업자', 2);
  const {value, calls, stats} = w.measure();
  assert.deepEqual(Object.keys(value), ['collectedAt', 'sleeping']);
  assert.deepEqual(value.sleeping, []);
  assert.equal(value.collectedAt, new Date(w.state.now).toISOString());
  assert.deepEqual(calls, {ledger: 1, sessions: 0, settings: 0, models: 0, hierarchy: 0, cwd: 0, exists: 0, globs: 0});
  assert.equal(stats.mail, 0, '잠든 역할이 없으면 우편 상태를 만들지 않는다');
});

test('[G2] 잠든 역할 하나: 항목 칸 20개가 모두 있고 값은 잠재움 줄·시작 줄·조회 때 계산에서 온다', () => {
  const w = world();
  table(w, {'app-감독': '@user', 'app-작업자': 'app-감독'});
  nap(w, 'app-작업자', {at: 5, n: 7, stop: {by: 'app-감독', sleepForced: ['busy'],
    sleepHeldWorks: [{key: 'app/work-example', revision: 4}]}});
  const [item] = w.items();
  assert.deepEqual(Object.keys(item), FIELDS, '칸 20개 — 없는 칸이 없다');
  assert.deepEqual(item, {role: 'app-작업자', session: 'kadan-app-작업자', profile: 'worker', parent: 'app-감독',
    sleptAt: minute(6), sleptBy: 'app-감독', runner: 'claude', model: 'opus-x', cwd: '/work/app-example',
    repoRoot: '/work/app-example', hasConversation: true, wakeable: true, storedChecked: true, wakeBlock: null,
    forced: ['busy'], children: {total: 0, live: 0, sleeping: 0}, unreadMail: 0, waitingQuestions: 0,
    heldWorks: [{key: 'app/work-example', revision: 4}], leftoverTab: null});
});

test('[G2] 칸이 없는 줄: profile·repoRoot는 null, sleptBy는 "모름", forced·heldWorks는 빈 배열, 맨 위 역할의 parent는 @user', () => {
  const w = world();
  table(w, {'app-감독': '@user'});
  nap(w, 'app-감독', {profile: null, stop: {by: undefined, repoRoot: undefined}});
  nap(w, 'app-밖', {at: 2, n: 2});
  const top = w.one('app-감독'), outside = w.one('app-밖');
  assert.deepEqual([top.profile, top.repoRoot, top.sleptBy, top.forced, top.heldWorks, top.parent],
    [null, null, '모름', [], [], '@user']);
  assert.deepEqual([outside.parent, outside.children], [null, {total: 0, live: 0, sleeping: 0}], '[X9] 관계표에 없는 역할');
});

test('[G2] leftoverTab: 재울 때 탭 정리가 끝나지 않았을 때만 싣는다(재우기 응답의 tab과 같은 칸)', () => {
  const w = world();
  nap(w, 'app-남음', {n: 1, stop: {rottieTerminalId: 'tab-1', rottieWindowClosed: false, rottieWindowError: 'timeout',
    rottieWindowMessage: '닫기 시간 초과'}});
  nap(w, 'app-안지움', {n: 2, stop: {rottieTerminalId: 'tab-2', rottieWindowClosed: true, rottieWindowRemoved: false,
    rottieRemoveError: 'busy', rottieRemoveMessage: '지우기 실패'}});
  nap(w, 'app-끝남', {n: 3, stop: {rottieTerminalId: 'tab-3', rottieWindowClosed: true, rottieWindowRemoved: true}});
  nap(w, 'app-탭없음', {n: 4});
  assert.deepEqual(w.one('app-남음').leftoverTab,
    {rottieTerminalId: 'tab-1', closed: false, removed: null, error: 'timeout', message: '닫기 시간 초과'});
  assert.deepEqual(w.one('app-안지움').leftoverTab,
    {rottieTerminalId: 'tab-2', closed: true, removed: false, error: 'busy', message: '지우기 실패'});
  assert.deepEqual([w.one('app-끝남').leftoverTab, w.one('app-탭없음').leftoverTab], [null, null]);
});

test('[G3] 정렬: 잠든 시각 최신 먼저, 같으면 역할 이름 오름차순, 시각이 없거나 못 읽는 항목은 맨 뒤 — 상한 없음', () => {
  const w = world();
  nap(w, 'app-나', {at: 10, n: 1});
  nap(w, 'app-가', {at: 10, n: 2});
  nap(w, 'app-옛', {at: 1, n: 3});
  nap(w, 'app-새', {at: 20, n: 4});
  nap(w, 'app-모름', {at: 30, n: 5, stop: {t: undefined}});
  nap(w, 'app-이상', {at: 30, n: 6, stop: {t: '시각 아님'}});
  assert.deepEqual(w.items().map(item => item.role), ['app-새', 'app-가', 'app-나', 'app-옛', 'app-모름', 'app-이상']);
  assert.deepEqual([w.one('app-모름').sleptAt, w.one('app-이상').sleptAt], [null, '시각 아님']);
  for (let i = 0; i < 30; i++) nap(w, `app-많음${String(i).padStart(2, '0')}`, {at: 40 + i, n: 100 + i});
  assert.equal(w.items().length, 36, '전부 싣는다');
});

test('[G-M1][G-M3][G-M4] 안 읽은 보관 우편: 잠들기 전·뒤 것을 모두 세고, 읽으면 빠지고, 질문 수와 겹쳐도 더하거나 빼지 않는다', () => {
  const w = world();
  appendLedger({kind: 'start', floor: 'tmux', role: 'app-작업자', session: 'kadan-app-작업자', panePid: 1, cmd: CLAUDE,
    cwd: '/work/app-example', by: SUP, t: minute(0)}, w.home);
  kept(w, 'm-before', 'app-작업자', 1);
  appendLedger({kind: 'stop', role: 'app-작업자', session: 'kadan-app-작업자', by: '사람', sleep: true,
    conversation: conv(1), t: minute(2)}, w.home);
  w.files.add(storedFile(1));
  kept(w, 'm-after', 'app-작업자', 3);
  // 바로 전달된 우편(보관 아님)과 다른 역할 앞 보관 우편은 세지 않는다.
  appendLedger({kind: 'send', mailId: 'm-live', role: 'app-작업자', by: SUP, t: minute(4)}, w.home);
  kept(w, 'm-other', 'app-다른역할', 4);
  assert.deepEqual([w.one('app-작업자').unreadMail, w.one('app-작업자').waitingQuestions], [2, 0],
    'G-M3: 잠재움 stop은 우편 세대 경계가 아니라 잠들기 전 것도 남는다');
  // G-M4: 보관된 채 안 읽은 질문 1통은 두 수에 모두 든다.
  kept(w, 'q-kept', 'app-작업자', 5, {expectReply: true});
  assert.deepEqual([w.one('app-작업자').unreadMail, w.one('app-작업자').waitingQuestions], [3, 1]);
  // 읽고 답하지 않은 질문은 질문 수에만 든다.
  appendLedger({kind: 'mail-read', role: 'app-작업자', transport: 'mailbox', mailId: 'q-kept', by: 'app-작업자',
    t: minute(6)}, w.home);
  assert.deepEqual([w.one('app-작업자').unreadMail, w.one('app-작업자').waitingQuestions], [2, 1]);
});

test('[G-M2] 답할 질문 수는 오늘 패널과 같은 셈이다 — 답을 요청한 발령은 세지 않고, 답이 달리면 빠진다', () => {
  const w = world(), repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-sleeping-repo-')));
  nap(w, 'app-작업자', {cwd: repo});
  question(w, 'q-1', 'app-작업자', 5);
  question(w, 'q-2', 'app-작업자', 6);
  question(w, 'd-1', 'app-작업자', 7, {taskId: 'app/exec-example', dispatchId: 'd-1'});
  question(w, 'm-plain', 'app-작업자', 8, {expectReply: false});
  assert.equal(w.one('app-작업자').waitingQuestions, 2);
  // 같은 원장으로 오늘 패널이 내는 수와 같다.
  const today = createDashboardTodayReader(w.home, {listSessions: () => []});
  const url = new URL('http://localhost/api/dashboard/today');
  url.searchParams.append('project', repo);
  assert.deepEqual(today(url).mine.sleepingQuestions.items.map(item => [item.role, item.count]), [['app-작업자', 2]]);
  appendLedger({kind: 'send', mailId: 'a-1', role: SUP, by: 'app-작업자', replyTo: 'q-1', replyFinal: true,
    t: minute(9)}, w.home);
  assert.equal(w.one('app-작업자').waitingQuestions, 1);
});

test('[G-M5][G14] 우편 상태를 만들지 못하면(같은 우편 ID 두 번) 200이고 모든 항목의 두 수만 null이다', () => {
  const twice = {kind: 'send', mailId: 'q-1', role: 'app-작업자', by: SUP, expectReply: true, t: minute(6)};
  let home = null;
  const w = world({readEntries: () => [...readLedgerIncremental(home), twice]});
  home = w.home;
  nap(w, 'app-작업자');
  nap(w, 'app-검수자', {at: 2, n: 2});
  question(w, 'q-1', 'app-작업자', 5);
  const items = w.items();
  assert.deepEqual(items.map(item => [item.unreadMail, item.waitingQuestions]), [[null, null], [null, null]]);
  assert.deepEqual(items.map(item => item.wakeable), [true, true], '다른 칸은 그대로 답한다');
});

test('[W1][W2] 모두 확인되면 wakeable true, 대화 파일을 확인할 수단이 없는 실행기는 true에 storedChecked false', () => {
  const w = world();
  nap(w, 'app-클로드', {n: 1});
  nap(w, 'app-코덱스', {n: 2, cmd: CODEX, file: false});
  assert.deepEqual(w.wake('app-클로드'), {wakeable: true, storedChecked: true, wakeBlock: null});
  assert.deepEqual(w.wake('app-코덱스'), {wakeable: true, storedChecked: false, wakeBlock: null});
  assert.deepEqual([w.one('app-코덱스').runner, w.one('app-코덱스').model], ['codex', 'gpt-x']);
});

test('[W3][W4][W5] 확정 거절: 대화 파일 없음·작업 폴더 없음·모델이 목록에 없음 — forceable은 늘 false', () => {
  const w = world();
  nap(w, 'app-파일없음', {n: 1, file: false});
  nap(w, 'app-폴더없음', {n: 2, cwd: '/gone/app-example'});
  nap(w, 'app-폴더아님', {n: 3, cwd: '/file/app-example'});
  nap(w, 'app-모델없음', {n: 4, cmd: CLAUDE.replace('opus-x', 'opus-old')});
  w.state.cwd = {'/gone/app-example': 'ENOENT', '/file/app-example': 'ENOTDIR'};
  assert.deepEqual(w.wake('app-파일없음'), {wakeable: false, storedChecked: true, wakeBlock: {
    code: 'conversation-file-missing', forceable: false, details: {reason: 'file-missing'},
    message: w.wake('app-파일없음').wakeBlock.message}});
  assert.deepEqual(blockOf(w.wake('app-폴더없음')), block('cwd-missing', {cwd: '/gone/app-example'}));
  assert.deepEqual(blockOf(w.wake('app-폴더아님')), block('cwd-missing', {cwd: '/file/app-example'}));
  assert.equal(w.wake('app-폴더없음').storedChecked, true, '대화 파일 확인 결과는 그대로 싣는다');
  assert.deepEqual(blockOf(w.wake('app-모델없음')),
    block('model-unregistered', {runner: 'claude', model: 'opus-old', reason: 'model-missing'}));
  for (const item of w.items()) {
    assert.equal(item.wakeBlock.forceable, false);
    assert.doesNotMatch(item.wakeBlock.message, /--force|kadan stop/, '재우기 판정의 안내 문장을 싣지 않는다');
  }
});

test('[W6][W7][W8] 이어 열 수 없음이 확정이면 runner-no-resume — 틀 없음·--as 막힘·명령을 다시 만들 수 없음', () => {
  const w = world();
  nap(w, 'app-틀없음', {n: 1, cmd: 'devin --model dv-x', file: false});
  nap(w, 'app-빠진실행기', {n: 2, cmd: 'omo --model om-x', file: false});
  nap(w, 'app-이어열기', {n: 3, cmd: `${CLAUDE} --continue`});
  nap(w, 'app-직접지정', {n: 4, start: {overrideKind: 'as',
    runnerChoice: {runner: 'claude', model: 'opus-x', effort: 'high'}}});
  const settings = settingsWith();
  delete settings.runners.devin.resume;
  delete settings.runners.omo;
  settings.blocked = [{model: 'opus-x', reason: '시험'}];
  w.state.settings = settings;
  w.state.models = {...w.state.models, devin: ['dv-x']};
  assert.deepEqual(blockOf(w.wake('app-틀없음')), block('runner-no-resume', {runner: 'devin'}));
  assert.deepEqual(blockOf(w.wake('app-빠진실행기')), block('runner-no-resume', {runner: 'omo'}), 'W6: 설정에서 빠진 실행기');
  assert.deepEqual(blockOf(w.wake('app-이어열기')),
    block('runner-no-resume', {runner: 'claude', reason: 'resume-unbuildable'}));
  assert.deepEqual(blockOf(w.wake('app-직접지정')),
    block('runner-no-resume', {runner: 'claude', reason: 'as-not-allowed'}));
});

test('[W9] 잠재움 줄에 대화 번호가 없거나 시작 줄을 찾지 못하면 no-conversation이고 storedChecked false', () => {
  const w = world();
  nap(w, 'app-번호없음', {n: 1, stop: {conversation: undefined}});
  appendLedger({kind: 'start', floor: 'tmux', role: 'app-시작없음', session: 'kadan-app-시작없음', panePid: 9,
    by: SUP, t: minute(3)}, w.home);
  appendLedger({kind: 'stop', role: 'app-시작없음', session: 'kadan-app-시작없음', by: '사람', sleep: true,
    conversation: conv(2), t: minute(4)}, w.home);
  assert.deepEqual(blockOf(w.wake('app-번호없음')), block('no-conversation', {reason: 'not-recorded'}));
  assert.deepEqual([w.wake('app-번호없음').storedChecked, w.one('app-번호없음').hasConversation], [false, false]);
  assert.deepEqual(blockOf(w.wake('app-시작없음')), block('no-conversation', {reason: 'start-missing'}));
  const missing = w.one('app-시작없음');
  assert.deepEqual([missing.storedChecked, missing.runner, missing.model, missing.cwd, missing.profile],
    [false, null, null, null, null]);
});

test('[W10][G14] 실행 모델 설정이 없거나 읽다 오류면 확정 거절이 없는 모든 항목이 null·unknown(check runner)이다', () => {
  const w = world();
  nap(w, 'app-가', {n: 1});
  nap(w, 'app-나', {n: 2, cwd: '/gone/app-example'});
  w.state.cwd = {'/gone/app-example': 'ENOENT'};
  w.state.settings = null;
  assert.deepEqual(w.wake('app-가'), {wakeable: null, storedChecked: false, wakeBlock: {code: 'unknown',
    forceable: false,
    details: {check: 'runner', error: '설정 없음'}, message: w.wake('app-가').wakeBlock.message}});
  assert.deepEqual(blockOf(w.wake('app-나')), block('cwd-missing', {cwd: '/gone/app-example'}),
    'W14: 확정 거절이 있는 항목은 false다');
  w.state.settings = new Error('실행 모델 설정 손상: 시험');
  assert.deepEqual(blockOf(w.wake('app-가')), block('unknown', {check: 'runner', error: '실행 모델 설정 손상: 시험'}));
  // 시작 명령에서 실행기를 읽지 못한 역할도 같은 낱말이다.
  w.state.settings = settingsWith();
  nap(w, 'app-셸', {at: 5, n: 3, cmd: 'bash', file: false});
  assert.deepEqual(blockOf(w.wake('app-셸')),
    block('unknown', {check: 'runner', error: '시작 명령에서 등록 실행기를 읽지 못함'}));
});

test('[W11][W12][W13] 확인이 오류로 끝나면 null·unknown — 모델 목록(runner)·대화 파일(stored)·작업 폴더(cwd)', () => {
  const w = world();
  nap(w, 'app-가', {n: 1});
  w.state.models = {...w.state.models, claude: new Error('모델 목록 읽기 실패')};
  assert.deepEqual(blockOf(w.wake('app-가')), block('unknown', {check: 'runner', error: '모델 목록 읽기 실패'}));
  assert.equal(w.wake('app-가').storedChecked, true, 'W11: 대화 파일 확인 결과는 그대로');
  w.state.models = {...w.state.models, claude: ['opus-x']};
  w.state.cwd = {'/work/app-example': 'EACCES'};
  assert.deepEqual(blockOf(w.wake('app-가')), block('unknown', {check: 'cwd', error: 'EACCES'}));
  w.state.cwd = {};
  const other = world();
  nap(other, 'app-나', {n: 2});
  other.state.globError = Object.assign(new Error('권한'), {code: 'EACCES'});
  assert.deepEqual(other.wake('app-나'), {wakeable: null, storedChecked: false, wakeBlock: {code: 'unknown',
    forceable: false, details: {check: 'stored', error: 'EACCES'}, message: other.wake('app-나').wakeBlock.message}});
});

test('[W14] 여럿 걸리면 확정이 먼저(이어 열기·모델 → 대화 → 폴더), 확정이 없으면 오류 가운데 runner → cwd → stored', () => {
  const w = world();
  nap(w, 'app-셋', {n: 1, cmd: CLAUDE.replace('opus-x', 'opus-old'), cwd: '/gone/app-example', file: false});
  nap(w, 'app-둘', {n: 2, cwd: '/gone/app-example', file: false});
  w.state.cwd = {'/gone/app-example': 'ENOENT'};
  assert.equal(w.wake('app-셋').wakeBlock.code, 'model-unregistered');
  assert.equal(w.wake('app-둘').wakeBlock.code, 'conversation-file-missing');
  assert.deepEqual(Object.keys(w.wake('app-셋').wakeBlock), ['code', 'message', 'forceable', 'details'], 'also 칸 없음');
  const unsure = world();
  nap(unsure, 'app-모름', {n: 3});
  unsure.state.cwd = {'/work/app-example': 'EIO'};
  unsure.state.globError = Object.assign(new Error('권한'), {code: 'EACCES'});
  assert.deepEqual(blockOf(unsure.wake('app-모름')), block('unknown', {check: 'cwd', error: 'EIO'}));
  unsure.state.models = {...unsure.state.models, claude: new Error('목록 오류')};
  assert.deepEqual(blockOf(unsure.wake('app-모름')), block('unknown', {check: 'runner', error: '목록 오류'}));
  // 확정과 모름이 섞이면 확정이 이긴다.
  nap(unsure, 'app-섞임', {at: 5, n: 4, cwd: '/gone/app-example'});
  unsure.state.cwd = {'/gone/app-example': 'ENOENT'};
  assert.deepEqual(blockOf(unsure.wake('app-섞임')), block('cwd-missing', {cwd: '/gone/app-example'}));
});

test('[W15][X8][T4] 그 이름의 세션이 살아 있어도 목록은 원장 기준이라 싣고, wakeable은 그것을 보지 않는다', () => {
  const w = world();
  nap(w, 'app-작업자');
  w.state.sessions = ['kadan-app-작업자'];
  assert.deepEqual(w.wake('app-작업자'), {wakeable: true, storedChecked: true, wakeBlock: null});
});

test('[G2][G14] children: 모든 하위의 수·살아 있는 수·잠든 수. 관계표를 못 읽으면 셋 다 null, 세션을 못 읽으면 live만 null', () => {
  const w = world();
  table(w, {'app-슈퍼': '@user', 'app-감독': 'app-슈퍼', 'app-작업자': 'app-감독', 'app-검수자': 'app-감독',
    'app-다른감독': 'app-슈퍼'});
  nap(w, 'app-슈퍼', {n: 1});
  nap(w, 'app-감독', {at: 2, n: 2});
  nap(w, 'app-검수자', {at: 4, n: 3});
  w.state.sessions = ['kadan-app-작업자', 'kadan-app-다른감독', 'kadan-app-무관'];
  assert.deepEqual(w.one('app-슈퍼').children, {total: 4, live: 2, sleeping: 2}, '직속이 아닌 하위도 센다');
  assert.deepEqual(w.one('app-감독').children, {total: 2, live: 1, sleeping: 1});
  assert.deepEqual(w.one('app-검수자').children, {total: 0, live: 0, sleeping: 0});
  assert.deepEqual([w.one('app-감독').parent, w.one('app-슈퍼').parent], ['app-슈퍼', '@user']);
  w.state.sessions = new Error('세션 조회 실패');
  assert.deepEqual(w.one('app-슈퍼').children, {total: 4, live: null, sleeping: 2});
  assert.deepEqual(w.one('app-검수자').children, {total: 0, live: 0, sleeping: 0}, '하위가 없으면 살아 있는 수도 0으로 확정이다');
  assert.equal(w.one('app-슈퍼').wakeable, true, '다른 칸은 그대로 답한다');
  w.state.sessions = [];
  w.state.table = new Error('관계표 손상');
  assert.deepEqual(w.one('app-슈퍼').children, {total: null, live: null, sleeping: null});
  assert.equal(w.one('app-감독').parent, null);
});

test('[G6][G7] 본문에 "지금"에 따라 변하는 칸이 없다 — 시계를 넘겨도 같고, 값이 바뀔 때만 달라진다', () => {
  const w = world();
  table(w, {'app-감독': '@user', 'app-작업자': 'app-감독'});
  nap(w, 'app-감독');
  const first = w.read();
  w.state.now += 2 * 3_600_000;
  const later = w.read();
  assert.notEqual(later.collectedAt, first.collectedAt);
  assert.deepEqual(stateOf(later), stateOf(first), '1시간 넘게 지나도 collectedAt 밖은 같다');
  assert.doesNotMatch(JSON.stringify(stateOf(later)), /분 전|시간 전|elapsed|ago/);
  const same = () => JSON.stringify(stateOf(w.read()));
  let before = same();
  const changed = (what, act) => { act();const after = same();assert.notEqual(after, before, what);before = after; };
  const unchanged = (what, act) => { act();assert.equal(same(), before, what); };
  unchanged('감시 주기 줄', () => appendLedger({kind: 'watch-cycle', by: 'watch', t: minute(30)}, w.home));
  changed('보관 우편', () => kept(w, 'm-1', 'app-감독', 31));
  changed('답할 질문', () => question(w, 'q-1', 'app-감독', 32));
  changed('대화 파일 사라짐', () => w.files.clear());
  changed('대화 파일 돌아옴', () => w.files.add(storedFile(1)));
  changed('작업 폴더 사라짐', () => { w.state.cwd = {'/work/app-example': 'ENOENT'}; });
  changed('모델 목록 바뀜', () => { w.state.models = {...w.state.models, claude: []}; });
  changed('하위 세션 뜸', () => { w.state.sessions = ['kadan-app-작업자']; });
  changed('관계표 바뀜', () => { w.state.table = {'app-감독': '@user'}; });
  changed('항목이 생김', () => nap(w, 'app-작업자', {at: 40, n: 2}));
});

test('[C1][C7][C9] 원장에 새 줄이 없으면 원장·우편을 다시 보지 않고, 기억한 대화 파일 경로 하나만 다시 확인한다', t => {
  const w = world();
  table(w, {'app-감독': '@user'});
  for (let i = 0; i < 20; i++) nap(w, `app-역할${String(i).padStart(2, '0')}`, {at: i * 2, n: i + 1});
  nap(w, 'app-코덱스', {at: 50, n: 90, cmd: CODEX, file: false});
  const first = w.measure();
  assert.deepEqual(first.calls, {ledger: 1, sessions: 1, settings: 1, models: 2, hierarchy: 1, cwd: 21, exists: 0,
    globs: 20}, 'C8-2 첫 조회: 기억이 비어 있어 claude 역할마다 글롭 1번');
  assert.deepEqual([first.stats.full, first.stats.mail], [1, 1]);
  const quiet = w.measure();
  assert.deepEqual(quiet.calls, {ledger: 0, sessions: 1, settings: 1, models: 2, hierarchy: 1, cwd: 21, exists: 20,
    globs: 0}, '실행기마다 모델 목록 1번, 역할마다 폴더 1번 + 기억한 경로 1번');
  assert.deepEqual([quiet.stats.gate, quiet.stats.events, quiet.stats.full, quiet.stats.ledger, quiet.stats.scanned,
    quiet.stats.mail, quiet.stats.stored, quiet.stats.globs], [1, 0, 0, 0, 0, 0, 20, 0]);
  assert.deepEqual(stateOf(quiet.value), stateOf(first.value));
  // C9: 잠든 역할 21개, 변화 없는 조회 1번의 시간(가짜 파일 확인). 값은 진단 줄로만 남긴다 — 단언하지 않는다.
  const rounds = 200, began = process.hrtime.bigint();
  for (let i = 0; i < rounds; i++) w.read();
  const each = Number(process.hrtime.bigint() - began) / 1e6 / rounds;
  const lines = readLedgerIncremental(w.home).length;
  t.diagnostic(`[C9] 잠든 역할 21개 · 새 줄 없는 조회 1번 평균 ${each.toFixed(3)}ms(${rounds}번, 원장 ${lines}줄)`);
  for (const key of Object.keys(w.calls)) w.calls[key] = 0;
  // C7: 기억한 파일이 사라지면 그 역할만 글롭으로 다시 찾고, 없는 역할은 요청마다 글롭이 남는다.
  w.files.delete(storedFile(1));
  const gone = w.measure();
  assert.deepEqual([gone.calls.exists, gone.calls.globs], [20, 1]);
  assert.equal(gone.value.sleeping.find(item => item.role === 'app-역할00').wakeBlock.code, 'conversation-file-missing');
  assert.deepEqual([w.measure().calls.exists, w.measure().calls.globs], [19, 1]);
  // 다른 프로젝트 폴더로 옮겨져 다시 생기면 글롭이 찾아 새 경로를 기억한다.
  w.files.add(storedFile(1, 'app-moved'));
  assert.equal(w.measure().calls.globs, 1);
  const again = w.measure();
  assert.deepEqual([again.calls.exists, again.calls.globs], [20, 0]);
  assert.equal(again.value.sleeping.every(item => item.wakeable), true);
});

test('[C2][C3] 감시 주기 줄만 붙으면 새 줄만 훑고 우편은 그대로, 그 밖의 줄이 붙으면 우편 상태를 1번 만든다', () => {
  const w = world();
  nap(w, 'app-작업자');
  w.measure();
  appendLedger({kind: 'watch-cycle', by: 'watch', t: minute(10)}, w.home);
  appendLedger({kind: 'watch-scope', by: 'watch', t: minute(10)}, w.home);
  const routine = w.measure();
  assert.deepEqual([routine.calls.ledger, routine.stats.gate, routine.stats.events, routine.stats.scanned,
    routine.stats.mail, routine.stats.full], [1, 1, 2, 2, 0, 0]);
  question(w, 'q-1', 'app-작업자', 11);
  const mail = w.measure();
  assert.deepEqual([mail.calls.ledger, mail.stats.scanned, mail.stats.mail, mail.stats.full], [1, 1, 1, 0]);
  assert.equal(mail.value.sleeping[0].waitingQuestions, 1);
  assert.equal(w.measure().stats.mail, 0, '요청마다가 아니라 줄이 붙은 뒤 첫 요청에만');
});

test('[C4] 원장이 10배여도 변화 없는 조회의 셈은 같고, 역할마다 원장을 다시 거르지 않는다', () => {
  const small = world(), big = world();
  for (const [w, lines] of [[small, 50], [big, 500]]) {
    for (let i = 0; i < 20; i++) nap(w, `app-역할${String(i).padStart(2, '0')}`, {at: i * 2, n: i + 1});
    for (let i = 0; i < lines; i++) appendLedger({kind: 'note', by: 'watch', text: `줄 ${i}`, t: minute(100)}, w.home);
    w.measure();
  }
  const a = small.measure(), b = big.measure();
  assert.deepEqual(b.calls, a.calls);
  assert.deepEqual(b.stats, a.stats);
  assert.deepEqual([b.stats.scanned, b.stats.mail, b.stats.ledger], [0, 0, 0]);
});

// 2026-12-11(작업 kadan/work-sidebar-latency): 10분 안전망을 뺐다. 원장 배열은 사건 추가·저장소 파일 교체로만 바뀌고
// 둘 다 사건 번호·파일 식별값으로 잡으므로, 그대로면 시간이 지나도 다시 훑지도 우편 상태를 다시 만들지도 않는다.
test('[C8-2] 사건 번호·파일이 그대로면 10분·하루가 지나도 다시 훑지 않고, 저장소 파일이 바뀌면 전체를 다시 훑는다', () => {
  const w = world();
  nap(w, 'app-작업자');
  kept(w, 'k-1', 'app-작업자', 3);
  w.measure();
  const zero = m => [m.stats.full, m.stats.ledger, m.stats.mail, m.stats.scanned];
  w.state.now += 10 * 60_000;
  assert.deepEqual(zero(w.measure()), [0, 0, 0, 0]);
  w.state.now += 24 * 3_600_000;
  const day = w.measure();
  assert.deepEqual(zero(day), [0, 0, 0, 0]);
  assert.equal(day.value.sleeping[0].unreadMail, 1);
  // 파일 교체(새 식별값): 쓰기 연결로 WAL을 비운 뒤 옮기고 사본을 제자리에 둔다.
  const file = storagePath(w.home), db = new DatabaseSync(file);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');db.close();
  fs.renameSync(file, path.join(w.home, 'previous.sqlite'));
  fs.copyFileSync(path.join(w.home, 'previous.sqlite'), file);
  const replaced = w.measure();
  assert.deepEqual([replaced.stats.full, replaced.stats.mail], [1, 1]);
  assert.deepEqual(replaced.value.sleeping.map(i => [i.role, i.unreadMail]), [['app-작업자', 1]]);
});

// 같은 파일에 같은 끝 사건 번호인 채 다른 내용을 덮어쓴다(sqlite3 .restore와 같은 제자리 복원). 파일 식별값은 그대로다.
function restoreInPlace(home, from) {
  for (const dir of [home, from]) {
    const db = new DatabaseSync(storagePath(dir));db.exec('PRAGMA wal_checkpoint(TRUNCATE)');db.close();
  }
  const state = () => {
    const db = new DatabaseSync(storagePath(home), {readOnly: true});
    try { return [databaseIdentity(home), db.prepare('SELECT max(rowid) AS v FROM events').get().v]; }
    finally { db.close(); }
  };
  const before = state();
  fs.writeFileSync(storagePath(home), fs.readFileSync(storagePath(from)));
  assert.deepEqual(state(), before, '파일 식별값·끝 사건 번호가 같은 제자리 복원이다');
}

// 2026-12-11 검수 exec-595b9e30 지적 1: 사건 번호·파일 식별값만 보면 제자리 복원을 놓친다. 끝 사건·원장 머리 줄 지문으로 바로 잡는다.
test('[C8-3] 같은 파일·같은 끝 사건 번호로 제자리 복원하면 시간이 지나지 않아도 바로 다시 읽고, 손상이면 503이다', async () => {
  const w = world();
  nap(w, 'app-작업자');
  const sleeping = (role, n) => home => {
    appendLedger({kind: 'start', floor: 'tmux', role, session: `kadan-${role}`, panePid: 1, cmd: CLAUDE,
      cwd: '/work/app-example', by: SUP, t: minute(0)}, home);
    appendLedger({kind: 'stop', role, session: `kadan-${role}`, by: '사람', sleep: true, conversation: conv(n),
      t: minute(1)}, home);
  };
  const copy = fill => { const home = makeHome();fill(home);return home; };
  const server = await serve(w.home, {loadSleeping: w.read});
  try {
    const first = await server.call(`${TARGET}?fresh`);
    assert.equal(first.status, 200);
    assert.deepEqual(JSON.parse(first.text).sleeping.map(i => i.role), ['app-작업자']);
    const quiet = w.measure();
    assert.deepEqual([quiet.stats.full, quiet.stats.ledger], [0, 0], '바뀐 것이 없으면 다시 읽지 않는다');
    // 정상 내용으로 바뀐 제자리 복원: 다른 역할이 잠든 원장. 시계를 넘기지 않아도 바로 새 값이다.
    restoreInPlace(w.home, copy(sleeping('app-검수자', 2)));
    w.files.add(storedFile(2));
    const swapped = w.measure();
    assert.deepEqual([swapped.stats.full, swapped.stats.ledger], [1, 1]);
    assert.deepEqual(swapped.value.sleeping.map(i => i.role), ['app-검수자']);
    // 끝 줄이 손상된 사본으로 제자리 복원: 판독기는 던지고 창구는 503이다.
    restoreInPlace(w.home, copy(home => {
      appendLedger({kind: 'start', floor: 'tmux', role: 'app-검수자', session: 'kadan-app-검수자', panePid: 1,
        cmd: CLAUDE, cwd: '/work/app-example', by: SUP, t: minute(0)}, home);
      appendStream(home, 'ledger.jsonl', {broken: true});
    }));
    assert.throws(() => w.read(), /원장 손상/);
    const broken = await server.call(`${TARGET}?fresh`);
    assert.equal(broken.status, 503);
  } finally { server.close(); }
});

// 같은 원장을 처음부터 읽는 판독기의 우편 두 수. 우편 상태 기억을 이어 쓴 판독기와 같아야 한다.
const coldCounts = home => createDashboardSleepingReader(home, {
  listSessions: () => [], settings: () => settingsWith(), modelChoices: () => new Map(), readHierarchy: () => ({}),
  statCwd: () => ({isDirectory: () => true}), exists: () => true, findPaths: () => [], homeDir: HOME_DIR,
  now: () => T0 + 3_600_000})().sleeping.map(i => [i.role, i.unreadMail, i.waitingQuestions]);

test('[C10] 우편과 무관한 사건만 붙으면 우편 상태를 다시 만들지 않고, 우편·답장·읽음·취소·인계·수명·처음 보는 사건은 바로 다시 센다', () => {
  const w = world();
  nap(w, 'app-작업자');
  nap(w, 'app-검수자', {at: 2, n: 2});
  kept(w, 'k-1', 'app-작업자', 5);
  question(w, 'q-1', 'app-작업자', 6);
  question(w, 'q-2', 'app-작업자', 7);
  w.measure();
  const step = (entry, mail) => {
    appendLedger({by: 'watch', t: minute(20), ...entry}, w.home);
    const m = w.measure();
    const counts = m.value.sleeping.map(i => [i.role, i.unreadMail, i.waitingQuestions]);
    assert.equal(m.stats.mail, mail, `${entry.kind}: 우편 상태 ${mail}번`);
    assert.deepEqual(counts, coldCounts(w.home), `${entry.kind}: 처음부터 읽은 값과 같다`);
    return counts;
  };
  // 무관한 종류: 우편 상태를 다시 만들지 않는다.
  step({kind: 'watch-ai-call', role: 'app-작업자'}, 0);
  step({kind: 'alert', role: 'app-작업자', level: 'warn'}, 0);
  step({kind: 'plan', taskId: 'card-9', board: '판', title: '계획'}, 0);
  step({kind: 'hierarchy-loaded', path: TABLE_FILE}, 0);
  // 우편 관련 종류: 바로 다시 세고 값이 바뀐다.
  assert.deepEqual(step({kind: 'send', transport: 'mailbox', mailId: 'k-2', role: 'app-작업자', by: SUP}, 1)[1],
    ['app-작업자', 2, 2]);
  assert.deepEqual(step({kind: 'mail-read', mailId: 'k-1', role: 'app-작업자', by: 'app-작업자'}, 1)[1],
    ['app-작업자', 1, 2]);
  const answer = {kind: 'send', mailId: 'a-1', role: SUP, by: 'app-작업자', replyTo: 'q-1', replyFinal: true};
  assert.deepEqual(step(answer, 1)[1], ['app-작업자', 1, 1]);
  assert.deepEqual(step({kind: 'mail-cancel', mailId: 'q-2', role: 'app-작업자', by: SUP}, 1)[1], ['app-작업자', 1, 0]);
  question(w, 'q-3', 'app-작업자', 21);
  w.measure();
  const moved = step({kind: 'handover', phase: 'transferred', from: 'app-작업자', to: 'app-검수자', handoverId: 'h-1'}, 1);
  assert.deepEqual(moved, [['app-검수자', 1, 1], ['app-작업자', 0, 0]]);
  step({kind: 'done', role: 'app-검수자', taskId: 'card-9', result: 'ok'}, 1);
  step({kind: 'watch-mail-reminder', action: 'result', delivery: 'sent', mailId: 'k-2', role: 'app-검수자'}, 1);
  step({kind: 'note', text: '처음 보는 종류는 다시 센다'}, 1);
  step({kind: 'start', floor: 'tmux', role: 'app-새', session: 'kadan-app-새', panePid: 1, cmd: CLAUDE,
    cwd: '/work/app-example', by: SUP}, 1);
  // 잠든 역할이 모두 깨면 우편 상태를 들지 않고, 다시 잠들면(수명 사건) 처음부터 센다.
  step({kind: 'start', floor: 'tmux', role: 'app-검수자', session: 'kadan-app-검수자', panePid: 2, cmd: CLAUDE,
    cwd: '/work/app-example', by: SUP}, 1);
});

test('[C11] 관계표 파일은 지문이 같으면 다시 읽지 않고, 고치면(같은 크기 포함) 바로 새 parent·children을 낸다', t => {
  const home = makeHome();
  const file = path.join(home, 'hierarchy.json');
  const write = (value, bump) => {
    fs.writeFileSync(file, JSON.stringify(value));
    if (bump) fs.utimesSync(file, new Date(T0 + bump), new Date(T0 + bump));
  };
  write({'app-감독': '@user', 'app-팀장': '@user', 'app-작업자': 'app-감독'});
  appendLedger({kind: 'hierarchy-loaded', path: file, by: 'watch', t: minute(0)}, home);
  appendLedger({kind: 'start', floor: 'tmux', role: 'app-작업자', session: 'kadan-app-작업자', panePid: 1, cmd: 'bash',
    cwd: home, by: SUP, t: minute(1)}, home);
  appendLedger({kind: 'stop', role: 'app-작업자', session: 'kadan-app-작업자', by: '사람', sleep: true,
    conversation: conv(1), t: minute(2)}, home);
  let reads = 0;
  const original = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (target, ...rest) => {
    if (String(target) === file) reads++;
    return original(target, ...rest);
  });
  const read = createDashboardSleepingReader(home, {listSessions: () => [], now: () => T0 + 3_600_000});
  const parent = () => read().sleeping[0].parent;
  assert.equal(parent(), 'app-감독');
  assert.equal(parent(), 'app-감독');
  assert.equal(reads, 1, '지문이 같으면 다시 읽지 않는다');
  assert.equal(read.info().hierarchy, 2, '요청마다 관계표 확인은 한다');
  // 같은 크기(감독↔팀장은 UTF-8 바이트 수가 같다)로 고쳐도 수정 시각이 바뀌면 새 값이다.
  write({'app-감독': '@user', 'app-팀장': '@user', 'app-작업자': 'app-팀장'}, 5_000);
  assert.equal(parent(), 'app-팀장');
  assert.equal(reads, 2);
  // 못 읽으면 기억하지 않는다: 그동안 null이고, 고치면 바로 다시 읽는다.
  fs.writeFileSync(file, '{망가짐');
  assert.deepEqual([parent(), read().sleeping[0].children], [null, {total: null, live: null, sleeping: null}]);
  write({'app-감독': '@user', 'app-작업자': 'app-감독', 'app-하위': 'app-작업자'}, 10_000);
  assert.deepEqual([parent(), read().sleeping[0].children], ['app-감독', {total: 1, live: 0, sleeping: 0}]);
});

test('[X1][X2][X4][X5][X6][X7] 재우면 나타나고, 깨우거나 종료로 바꾸거나 새로 시작하면 다음 조회부터 빠진다', () => {
  const w = world();
  const roles = () => w.items().map(item => item.role).sort();
  nap(w, 'app-가', {n: 1});
  nap(w, 'app-나', {at: 2, n: 2});
  nap(w, 'app-다', {at: 4, n: 3});
  // X2: 세션 없는 역할을 잠재움으로 기록만 한 줄(sessionGone) — 시각은 그 기록의 것, leftoverTab null, 옮겨 적은 heldWorks.
  appendLedger({kind: 'start', floor: 'tmux', role: 'app-라', session: 'kadan-app-라', panePid: 1, cmd: CLAUDE,
    cwd: '/work/app-example', by: SUP, t: minute(6)}, w.home);
  appendLedger({kind: 'stop', role: 'app-라', session: 'kadan-app-라', by: '사람', conversation: conv(4),
    rottieTerminalId: 'tab-4', rottieWindowClosed: true, rottieWindowRemoved: true, t: minute(7)}, w.home);
  // X4: 재우기가 줄을 쓰지 못한 역할(start만 있고 세션이 사라짐)과 일반 종료한 역할은 없다.
  appendLedger({kind: 'start', floor: 'tmux', role: 'app-기록실패', session: 'kadan-app-기록실패', panePid: 5,
    cmd: CLAUDE, cwd: '/work/app-example', by: SUP, t: minute(6)}, w.home);
  assert.deepEqual(roles(), ['app-가', 'app-나', 'app-다'], 'X4: 잠재움 줄이 없는 꺼진 역할은 없다');
  appendLedger({kind: 'stop', role: 'app-라', session: 'kadan-app-라', by: '사람', sleep: true, sessionGone: true,
    conversation: conv(4), sleepHeldWorks: [{key: 'app/work-example', revision: 2}], t: minute(8)}, w.home);
  w.files.add(storedFile(4));
  const recorded = w.one('app-라');
  assert.deepEqual([recorded.sleptAt, recorded.leftoverTab, recorded.heldWorks, recorded.wakeable],
    [minute(8), null, [{key: 'app/work-example', revision: 2}], true]);
  // X5 깨움(이어 여는 start) · X6 종료로 바꿈(sleepEnded) · X7 새 대화로 시작.
  appendLedger({kind: 'start', floor: 'tmux', role: 'app-가', session: 'kadan-app-가', panePid: 2,
    cmd: `${CLAUDE} --resume ${conv(1)}`, cwd: '/work/app-example', by: '사람', t: minute(10)}, w.home);
  assert.deepEqual(roles(), ['app-나', 'app-다', 'app-라']);
  // X12: 잠재움 줄 뒤에 해소되지 않은 죽음 경보가 붙어도 목록은 그대로 싣는다(정리 쪽 갈래는 PR-3에서 고치지 않는다).
  appendLedger({kind: 'alert', alertKind: '죽음', role: 'app-라', by: 'watch', t: minute(10)}, w.home);
  assert.deepEqual(roles(), ['app-나', 'app-다', 'app-라']);
  appendLedger({kind: 'stop', role: 'app-나', session: 'kadan-app-나', by: '사람', sessionGone: true, sleepEnded: true,
    conversation: conv(2), t: minute(11)}, w.home);
  assert.deepEqual(roles(), ['app-다', 'app-라']);
  appendLedger({kind: 'start', floor: 'tmux', role: 'app-다', session: 'kadan-app-다', panePid: 3, cmd: CLAUDE,
    cwd: '/work/app-example', by: '사람', t: minute(12)}, w.home);
  assert.deepEqual(roles(), ['app-라']);
});

test('[X10][X11] 목록에 있고 관계표에도 있는 역할은 관계표 정리가 지우지 않는다 — 이유는 잠재움(시각이 이상하면 다른 이유)', () => {
  const w = world();
  const tableValue = {'app-감독': '@user', 'app-작업자': 'app-감독', 'app-검수자': 'app-감독', 'app-이상': 'app-감독'};
  table(w, tableValue);
  nap(w, 'app-작업자', {n: 1});
  nap(w, 'app-검수자', {at: 2, n: 2});
  nap(w, 'app-이상', {at: 4, n: 3, stop: {t: undefined}});
  const listed = w.items().map(item => item.role);
  assert.deepEqual(listed, ['app-검수자', 'app-작업자', 'app-이상'], 'X11: 시각 없는 항목은 맨 뒤');
  assert.equal(w.one('app-이상').sleptAt, null);
  const plan = planHierarchyPrune({table: tableValue, entries: readLedgerIncremental(w.home), cards: [], works: [],
    sessions: [], now: T0 + 30 * 24 * 3_600_000});
  const reasons = new Map(plan.retain.map(item => [item.role, item.reason]));
  for (const role of listed) assert.equal(reasons.has(role), true, `${role}은 남는다`);
  assert.deepEqual([reasons.get('app-작업자'), reasons.get('app-검수자')], ['잠재움', '잠재움']);
  assert.notEqual(reasons.get('app-이상'), '잠재움');
  assert.deepEqual(plan.remove.filter(item => listed.includes(item.role)), []);
});

// ── HTTP ──
async function serve(home, options = {}) {
  let collected = 0;
  const loader = () => { collected++;throw new Error('잠재움 목록 창구가 화면 수집을 불렀음'); };
  const server = createWallServer(loader, {home, warmAfterMs: 0, ...options});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  assert.notEqual(port, 8790, '운영 대시보드 포트로 시험하지 않는다');
  const call = (target, {method = 'GET', headers = {}} = {}) => new Promise((resolve, reject) => {
    const request = http.request({host: '127.0.0.1', port, method, path: target,
      headers: {host: `127.0.0.1:${port}`, ...headers}}, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({status: response.statusCode, headers: response.headers,
        text: Buffer.concat(chunks).toString('utf8')}));
    });
    request.on('error', reject);
    request.end();
  });
  return {call, collected: () => collected, close: () => server.close()};
}
const TARGET = '/api/dashboard/sleeping';

test('[G4][G5][G8][G15] 같은 상태면 304, fresh는 200, 모르는 쿼리는 무시 — 화면 수집·10초 응답 캐시를 타지 않는다', async () => {
  const w = world();
  nap(w, 'app-작업자');
  let reads = 0;
  const server = await serve(w.home, {loadSleeping: () => { reads++;return w.read(); }});
  try {
    const first = await server.call(TARGET);
    assert.equal(first.status, 200);
    assert.deepEqual([first.headers['content-type'], first.headers['cache-control']],
      ['application/json; charset=utf-8', 'private, no-cache']);
    assert.match(first.headers.etag, /^W\/"[0-9a-f]{64}"$/);
    assert.deepEqual(Object.keys(JSON.parse(first.text)), ['collectedAt', 'sleeping']);
    const tag = first.headers.etag;
    for (const supplied of [tag, tag.slice(2), `"other", ${tag}`, '*']) {
      const cached = await server.call(TARGET, {headers: {'if-none-match': supplied}});
      assert.deepEqual([cached.status, cached.text, cached.headers.etag], [304, '', tag], supplied);
    }
    assert.equal(reads, 5, '[C8] 304도 본문을 만들어 해시를 낸다 — 아끼는 것은 전송이다');
    const fresh = await server.call(`${TARGET}?fresh`, {headers: {'if-none-match': tag}});
    assert.deepEqual([fresh.status, fresh.headers.etag], [200, tag]);
    // G8: 받는 쿼리는 fresh 하나다. 다른 키는 본문·ETag에 영향이 없고 400이 나지 않는다.
    const odd = await server.call(`${TARGET}?project=relative&x=1`);
    assert.deepEqual([odd.status, odd.headers.etag], [200, tag]);
    // G15: 기본 10초 응답 캐시가 켜져 있어도 원장 변화가 바로 다음 조회에 보인다.
    question(w, 'q-1', 'app-작업자', 5);
    const next = await server.call(TARGET, {headers: {'if-none-match': tag}});
    assert.equal(next.status, 200);
    assert.notEqual(next.headers.etag, tag);
    assert.equal(JSON.parse(next.text).sleeping[0].waitingQuestions, 1);
    assert.equal(server.collected(), 0, '화면 수집(스냅숏)을 부르지 않는다');
  } finally { server.close(); }
});

test('[G12] 원장에 손상된 줄이 있거나 읽지 못하면 503이다(빈 목록이 아니다) — 그 뒤에는 기억을 버리고 다시 읽는다', async () => {
  const home = makeHome();
  let mode = 'broken';
  const read = createDashboardSleepingReader(home, {
    readEntries: () => {
      if (mode === 'throw') throw new Error('원장 읽기 실패');
      const entries = readLedgerIncremental(home);
      return mode === 'broken' ? [...entries, {broken: true, line: 3}] : entries;
    }, listSessions: () => []});
  const server = await serve(home, {loadSleeping: read});
  try {
    const bad = await server.call(TARGET);
    assert.equal(bad.status, 503);
    assert.match(bad.text, /^저장소 확인 불가: 원장 손상/);
    assert.deepEqual([bad.headers['content-type'], bad.headers['cache-control']],
      ['text/plain; charset=utf-8', 'no-store']);
    assert.equal((await server.call(`${TARGET}?fresh`)).status, 503, 'fresh는 오류 응답을 바꾸지 않는다');
    mode = 'throw';
    const failed = await server.call(TARGET);
    assert.deepEqual([failed.status, failed.text], [503, '저장소 확인 불가: 원장 읽기 실패']);
    mode = 'ok';
    const ok = await server.call(TARGET);
    assert.deepEqual([ok.status, JSON.parse(ok.text).sleeping], [200, []]);
  } finally { server.close(); }
});

test('[G9][G10][G11][G13] 이 기계 밖 요청은 403, 다른 사이트 출처는 403, GET이 아니면 405, 저장소가 없으면 503', async () => {
  const key = makeKey();
  const certs = http.createServer((request, response) => {
    response.writeHead(200, {'content-type': 'application/json'});response.end(JSON.stringify({keys: [key.jwk]}));
  });
  await new Promise(resolve => certs.listen(0, '127.0.0.1', resolve));
  const w = world();
  nap(w, 'app-작업자');
  let reads = 0;
  const server = await serve(w.home, {loadSleeping: () => { reads++;return w.read(); },
    remote: {host: HOST, team: TEAM, aud: AUD, email: EMAIL},
    remoteOptions: {certsUrl: `http://127.0.0.1:${certs.address().port}/cdn-cgi/access/certs`}});
  const bare = createWallServer(() => { throw new Error('수집 금지'); }, {});
  await new Promise(resolve => bare.listen(0, '127.0.0.1', resolve));
  try {
    assert.equal((await server.call(TARGET)).status, 200);
    const before = reads;
    const denied = await server.call(TARGET, {headers: {host: HOST, 'cf-access-jwt-assertion': sign(key)}});
    assert.deepEqual([denied.status, denied.text], [403, '이 창구는 이 기계에서만 조회할 수 있습니다']);
    assert.deepEqual([denied.headers['content-type'], denied.headers['cache-control']],
      ['text/plain; charset=utf-8', 'no-store']);
    for (const headers of [{'sec-fetch-site': 'cross-site'}, {origin: 'https://evil.example.com'}]) {
      const cross = await server.call(TARGET, {headers});
      assert.deepEqual([cross.status, cross.text], [403, '다른 사이트에서 조회할 수 없습니다']);
    }
    for (const method of ['POST', 'HEAD', 'DELETE']) {
      const refused = await server.call(TARGET, {method});
      assert.deepEqual([refused.status, refused.headers.allow], [405, 'GET'], method);
    }
    assert.equal((await server.call(TARGET, {method: 'POST'})).text, '조회만 지원합니다');
    assert.equal(reads, before, '거절한 요청은 판독기를 부르지 않는다');
    const port = bare.address().port;
    const none = await new Promise((resolve, reject) => http.get({host: '127.0.0.1', port, path: TARGET}, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve([response.statusCode, Buffer.concat(chunks).toString('utf8')]));
    }).on('error', reject));
    assert.deepEqual(none, [503, '대시보드 저장소 없음']);
  } finally { server.close();certs.close();bare.close(); }
});

test('[G15] 넘겨받지 않은 서버의 기본 판독기도 답한다 — 세션 목록을 조회하지 않아 children.live만 모름이다', async () => {
  const home = makeHome();
  const file = path.join(home, 'hierarchy.json');
  fs.writeFileSync(file, JSON.stringify({'app-감독': '@user', 'app-작업자': 'app-감독'}));
  appendLedger({kind: 'hierarchy-loaded', path: file, by: 'watch', t: minute(0)}, home);
  appendLedger({kind: 'start', floor: 'tmux', role: 'app-감독', session: 'kadan-app-감독', panePid: 1, cmd: 'bash',
    cwd: home, by: SUP, t: minute(1)}, home);
  appendLedger({kind: 'stop', role: 'app-감독', session: 'kadan-app-감독', by: '사람', sleep: true,
    conversation: conv(1), t: minute(2)}, home);
  const server = await serve(home);
  try {
    const response = await server.call(TARGET);
    assert.equal(response.status, 200);
    const [item] = JSON.parse(response.text).sleeping;
    assert.deepEqual(Object.keys(item), FIELDS);
    assert.deepEqual([item.role, item.parent, item.children], ['app-감독', '@user', {total: 1, live: null, sleeping: 0}]);
    assert.deepEqual([item.wakeable, item.wakeBlock.code], [null, 'unknown'], '격리 홈에는 실행 모델 설정이 없다');
  } finally { server.close(); }
});

test('[G15] 대시보드 명령이 쓰는 판독기 묶음(createDashboardReaders)의 목록 판독기는 넘겨받은 세션 목록으로 live를 센다', () => {
  const home = makeHome();
  const file = path.join(home, 'hierarchy.json');
  fs.writeFileSync(file, JSON.stringify({'app-감독': '@user', 'app-작업자': 'app-감독', 'app-검수자': 'app-감독'}));
  appendLedger({kind: 'hierarchy-loaded', path: file, by: 'watch', t: minute(0)}, home);
  appendLedger({kind: 'start', floor: 'tmux', role: 'app-감독', session: 'kadan-app-감독', panePid: 1, cmd: 'bash',
    cwd: home, by: SUP, t: minute(1)}, home);
  appendLedger({kind: 'stop', role: 'app-감독', session: 'kadan-app-감독', by: '사람', sleep: true,
    conversation: conv(1), t: minute(2)}, home);
  let listed = 0;
  const {loadSleeping} = createDashboardReaders(home, {now: () => T0 + 3_600_000,
    listSessions: () => { listed++;return [{session: 'kadan-app-작업자', alive: true}]; }});
  const body = loadSleeping();
  assert.equal(body.collectedAt, new Date(T0 + 3_600_000).toISOString());
  assert.deepEqual(body.sleeping.map(item => [item.role, item.children]),
    [['app-감독', {total: 2, live: 1, sleeping: 0}]]);
  assert.equal(listed, 1);
});

// ── 2라운드 수정(exec-1bef2edf)의 기대값 표 F1~F7. 시험 이름 앞의 [F1]·[F3]이 그 표의 줄이다 ──
// F1은 가짜 함수가 아니라 실제 임시 폴더의 권한으로 한다: 대화 파일 찾기·존재 확인·작업 폴더 확인이 기본값 그대로다.
function realStore() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-sleeping-store-')));
  const projects = path.join(root, 'projects'), project = path.join(projects, 'app-example');
  const cwd = path.join(root, 'work'), file = path.join(project, `${conv(1)}.jsonl`);
  fs.mkdirSync(project, {recursive: true});
  fs.mkdirSync(cwd);
  fs.writeFileSync(file, '{}\n');
  const settings = settingsWith();
  settings.runners.claude.conversation.stored = path.join(projects, '*', '{conversation}.jsonl');
  return {root, projects, project, cwd, file, settings};
}
const wakeShape = item => ({wakeable: item.wakeable, storedChecked: item.storedChecked,
  code: item.wakeBlock?.code ?? null, forceable: item.wakeBlock?.forceable ?? null,
  details: item.wakeBlock?.details ?? null});
const AWAKE = {wakeable: true, storedChecked: true, code: null, forceable: null, details: null};

test('[F1][F1-2][F1-3] 대화 파일이 든 폴더에 권한이 없으면 "없음"이 아니라 확인 필요다 — 권한이 돌아오면 true, 옮겨지면 false', async t => {
  const store = realStore();
  if (!chmodDenies(store.project)) return t.skip('권한 000이 막지 않는 환경이다(root)');
  const home = makeHome();
  nap({home, files: new Set()}, 'app-작업자', {cwd: store.cwd});
  const read = createDashboardSleepingReader(home, {listSessions: () => [], settings: () => store.settings,
    modelChoices: () => new Map([['opus-x', []]]), now: () => T0 + 3_600_000});
  const server = await serve(home, {loadSleeping: read});
  const item = async () => {
    const response = await server.call(TARGET);
    assert.equal(response.status, 200);
    return JSON.parse(response.text).sleeping[0];
  };
  try {
    assert.deepEqual(wakeShape(await item()), AWAKE, '권한이 있을 때');
    assert.equal(read.info().globs, 1, '첫 조회에 글롭으로 찾아 경로를 기억한다');
    // 파일이 든 폴더(기억한 경로의 존재 확인이 막힌다)와 그 위 나열 폴더(글롭의 폴더 나열이 막힌다) 둘 다 본다.
    for (const dir of [store.project, store.projects]) {
      fs.chmodSync(dir, 0);
      let denied;
      try { denied = await item(); } finally { fs.chmodSync(dir, 0o700); }
      assert.deepEqual(wakeShape(denied), {wakeable: null, storedChecked: false, code: 'unknown', forceable: false,
        details: {check: 'stored', error: 'EACCES'}}, `F1 ${path.basename(dir)}`);
      assert.match(denied.wakeBlock.message, /^깨울 수 있는지 확인하지 못했다\(stored: EACCES\)$/);
      const globs = read.info().globs;
      assert.deepEqual(wakeShape(await item()), AWAKE, `F1-2 ${path.basename(dir)}: 권한을 되돌리면 깨울 수 있다`);
      assert.equal(read.info().globs, globs, 'F1-2: 기억한 경로만 다시 본다(글롭으로 다시 찾지 않는다)');
    }
    fs.renameSync(store.file, path.join(store.root, 'moved.jsonl'));
    assert.deepEqual(wakeShape(await item()), {wakeable: false, storedChecked: true, code: 'conversation-file-missing',
      forceable: false, details: {reason: 'file-missing'}}, 'F1-3: 없음이 확정이면 지금처럼 거절이다');
  } finally {
    for (const dir of [store.projects, store.project]) fs.chmodSync(dir, 0o700);
    server.close();
  }
});

test('[F3][F3-2] 옛 원장 영역에 종류(kind) 없는 줄이 있으면 손상이다 — 살아 있는 판독기도 503, broken 줄과 같은 판정', async () => {
  for (const row of [{t: '2026-12-01T00:06:00Z'}, {broken: true, line: 7}]) {
    const w = world();
    nap(w, 'app-작업자');
    const server = await serve(w.home, {loadSleeping: w.read});
    try {
      const ok = await server.call(TARGET);
      assert.deepEqual([ok.status, JSON.parse(ok.text).sleeping.length], [200, 1]);
      // F3-2: 종류가 있는 옛 줄은 정상이다 — 응답도 ETag도 그대로다.
      appendStream(w.home, 'ledger.jsonl', {kind: 'note', by: 'watch', text: '옛 줄', t: '2026-12-01T00:05:00Z'});
      const same = await server.call(TARGET, {headers: {'if-none-match': ok.headers.etag}});
      assert.deepEqual([same.status, same.headers.etag], [304, ok.headers.etag], JSON.stringify(row));
      appendStream(w.home, 'ledger.jsonl', row);
      const bad = await server.call(TARGET);
      assert.deepEqual([bad.status, bad.headers['cache-control']], [503, 'no-store'], JSON.stringify(row));
      assert.match(bad.text, /^저장소 확인 불가: 원장 손상/);
      assert.equal((await server.call(`${TARGET}?fresh`)).status, 503, '다시 물어도 손상이다');
    } finally { server.close(); }
  }
});

test('[F4] 같은 시각이면 이름은 JS 기본 문자열 비교(UTF-16 코드 단위) 오름차순이다 — 이모지가 전각 글자보다 먼저', () => {
  const wide = 'app-Ａ', emoji = 'app-\u{1F600}';
  const w = world();
  nap(w, wide, {at: 10, n: 1});
  nap(w, emoji, {at: 10, n: 2});
  nap(w, 'app-a', {at: 10, n: 3});
  assert.deepEqual(w.items().map(item => item.role), ['app-a', emoji, wide]);
  // 코드 포인트 순이면 U+FF21이 U+1F600보다 먼저다. 약속한 순서는 그것이 아니라 코드 단위(D83D < FF21) 순이다.
  assert.equal(wide.codePointAt(4) < emoji.codePointAt(4), true);
  assert.equal(emoji < wide, true);
});

test('[F7][X9] 관계표가 등록된 적 없으면 하위 없음이 확정이라 세 수가 0이다 — 세션 목록을 읽지 못해도 같다', () => {
  const w = world();
  nap(w, 'app-작업자');
  assert.deepEqual([w.one('app-작업자').parent, w.one('app-작업자').children], [null, {total: 0, live: 0, sleeping: 0}]);
  w.state.sessions = new Error('세션 조회 실패');
  assert.deepEqual(w.one('app-작업자').children, {total: 0, live: 0, sleeping: 0}, 'F7: 세션 목록 실패와 무관하다');
  assert.equal(w.calls.hierarchy, 0, '등록된 관계표가 없으면 관계표 파일을 읽지 않는다');
  // X9: 관계표는 등록됐는데 그 표에 없는 잠든 역할 — parent는 null, children은 셋 다 0.
  const x = world();
  table(x, {'app-감독': '@user', 'app-작업자': 'app-감독'});
  nap(x, 'app-밖', {n: 2});
  x.state.sessions = ['kadan-app-작업자'];
  const none = [null, {total: 0, live: 0, sleeping: 0}];
  assert.deepEqual([x.one('app-밖').parent, x.one('app-밖').children], none);
  x.state.sessions = new Error('세션 조회 실패');
  assert.deepEqual([x.one('app-밖').parent, x.one('app-밖').children], none, 'KDN-TODO-045: 세션 목록 실패와 무관하다');
});
