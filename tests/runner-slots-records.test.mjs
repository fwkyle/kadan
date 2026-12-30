// 실행 모델 설정 겸용 읽기(PR 1)의 기록 쪽: 감시 AI 호출·시니어 자문·비서 시작 기록(E9), 감시 AI가 실제로 도는 길(E2),
// 감시기 주기 기록과 대시보드 요약에 실리는 "기계 공통 읽기" 단계 표시(E12). 기대값 표의 행 번호를 시험 이름에 넣었다.
// 실제 codex·실행기는 부르지 않는다(가짜 호출). 모델 이름은 모두 가짜다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createDatabase} from '../src/storage.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {WatchAI} from '../src/watch-ai.mjs';
import {readSettings, watchJudgeChain} from '../src/runner-settings.mjs';
import {seniorCommand} from '../src/senior.mjs';
import {CardStore} from '../src/card-store.mjs';
import {secretaryCommandFromSettings} from '../src/secretary-settings.mjs';
import {buildCycleEntry, cycleStatus} from '../src/watch-cycle.mjs';
import {captureRuntimeVersion} from '../src/runtime-version.mjs';
import {createDashboardSummaryReader} from '../src/dashboard-summary-reader.mjs';
import {dashboardFixture} from './helpers/dashboard-fixture.mjs';
import {MACHINE, SECRETARY_CMD, c, homeWith, machineShaped, opsShaped} from './helpers/runner-slots-fixture.mjs';

const parents = new Map([['p-작업자', 'p-감독'], ['p-감독', '@user']]);

// 감시 AI를 실제 호출 함수(WatchAI.run)로 돌린다. 가짜 호출은 늘 시간 초과라 대체 후보 끝까지 내려간다.
async function runWatchAI(settingsHome, more = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-slots-watch-'));
  createDatabase(home);
  fs.writeFileSync(path.join(home, 'storage.json'), JSON.stringify({version: 1, backend: 'sqlite'}));
  for (const [i, role] of ['p-작업자', 'p-감독'].entries()) appendLedger({kind: 'start', role, session: `kadan-${role}`, panePid: i + 1}, home);
  appendLedger({kind: 'send', role: 'p-작업자', taskId: 'a'}, home);
  const cards = [{id: 'a', key: 'r/a', role: 'p-작업자', board: 'p', status: 'assigned', workType: 'execution'}];
  const tried = [], calls = [];
  const ai = new WatchAI({home, readCards: () => cards, readWorks: () => [], send: () => {},
    floor: {list: () => ['p-작업자', 'p-감독'].map((role, i) => ({session: `kadan-${role}`, pid: i + 1}))},
    record: entry => { if (entry.kind === 'watch-ai-call') calls.push(entry); return appendLedger(entry, home); },
    readSettings: () => readSettings(settingsHome),
    spawn: async (_command, options) => {
      tried.push([options.env.KADAN_JUDGE_MODEL, options.env.KADAN_JUDGE_EFFORT]);
      return {status: 124, stdout: '', stderr: 'KADAN_JUDGE_TIMEOUT=1'};
    }});
  const result = await ai.run({source: 'stall', role: 'p-작업자', parents, judgeCmd: 'fake-judge', input: {}, ...more});
  return {tried, calls, result};
}
const settingsCells = call => Object.fromEntries(['judgeSource', 'fallbackIndex', 'settingsRevision', 'settingsPreset', 'settingsScope']
  .filter(key => key in call).map(key => [key, call[key]]));

test('E2·E9 감시 AI 호출(실제 호출 길): machine 있는 파일은 machine 목록 순서로 내려가고 기록에 settingsPreset:null·settingsScope:machine', async () => {
  const {tried, calls} = await runWatchAI(homeWith(machineShaped('B')));
  assert.deepEqual(tried, [['gpt-t-astra', 'high'], ['gpt-t-m3', 'low'], ['gpt-t-luna', 'high']]);
  assert.deepEqual(calls.map(settingsCells), [0, 1, 2].map(fallbackIndex =>
    ({judgeSource: 'settings', fallbackIndex, settingsRevision: 121, settingsPreset: null, settingsScope: 'machine'})));
  // 활성 프리셋을 바꿔도 같은 순서다.
  assert.deepEqual((await runWatchAI(homeWith(machineShaped('B-x')))).tried, tried);
});

test('E9 감시 AI 호출 기록(machine 없는 파일): 지금과 같은 칸·값이고 새 칸을 더하지 않는다', async () => {
  const {tried, calls} = await runWatchAI(homeWith(opsShaped('B')));
  assert.deepEqual(tried, [['gpt-t-terra', 'medium'], ['gpt-t-m1', 'max'], ['gpt-t-m2', 'max']]);
  assert.deepEqual(calls.map(settingsCells), [0, 1, 2].map(fallbackIndex =>
    ({judgeSource: 'settings', fallbackIndex, settingsRevision: 121, settingsPreset: 'B'})));
  // origin/main의 호출 기록 칸 목록 그대로다(첫 시도 기준, 둘째부터는 앞 시도 두 칸이 붙는다).
  const KEYS = ['kind', 'by', 'requestId', 'role', 'session', 'source', 'taskId', 'reason', 'exitCode', 'signal', 'durationMs', 'inputDigest',
    'outputDigest', 'outputBytes', 'model', 'evidencePath', 'judgeSource', 'fallbackIndex', 'settingsRevision', 'settingsPreset'];
  assert.deepEqual(Object.keys(calls[0]), KEYS);
  assert.deepEqual(Object.keys(calls[1]), [...KEYS, 'previousRequestId', 'previousReason']);
});

// 시니어 자문(헤드리스 길, 가짜 호출). 헤드리스는 codex 시니어만 부르므로 시니어 한 명(codex)으로 맞춘 파일을 쓴다.
async function askSenior(settings) {
  const home = homeWith(settings, 'kadan-slots-senior-');
  fs.writeFileSync(path.join(home, 'senior-mode'), 'headless\n');
  const repo = path.join(home, 'repo');
  fs.mkdirSync(repo);
  new CardStore(home).create({repo: 'qa', id: 'card-a', repoPath: repo, body: '# 시험 카드\n'});
  const asked = [];
  const spawn = async (_command, options) => {
    asked.push(options.env.KADAN_SENIOR_MODEL);
    fs.writeFileSync(path.join(options.env.KADAN_SENIOR_DIR, 'result.txt'), '결론: 그대로 둔다');
    return {status: 0, stderr: '', stdout: ''};
  };
  await seniorCommand(['qa/card-a'], {question: '바꿀까?'}, {home, by: 'qa-슈퍼감독', env: {PATH: process.env.PATH}, spawn});
  return {asked, advice: readLedger(home).filter(entry => entry.kind === 'advice')};
}

const plainSenior = () => {
  const value = opsShaped('B');
  value.presets.B.roles.senior = [c('codex', 'gpt-t-astra', 'high')];
  return value;
};

test('E9 시니어 자문 기록(machine 없는 파일): 활성 프리셋의 시니어에게 묻고 기록은 지금과 같은 칸·값이다', async () => {
  const plain = await askSenior(plainSenior());
  assert.deepEqual(plain.asked, ['gpt-t-astra']);
  assert.equal(plain.advice.length, 1);
  assert.deepEqual([plain.advice[0].model, plain.advice[0].settingsRevision, plain.advice[0].settingsPreset], ['gpt-t-astra', 121, 'B']);
  assert.equal('settingsScope' in plain.advice[0], false);
});

test('E9 시니어 자문 기록(machine 있는 파일): machine의 시니어에게 묻고 settingsPreset:null·settingsScope:machine', async () => {
  const machine = await askSenior(machineShaped('B', {roles: {...MACHINE.roles, senior: [c('codex', 'gpt-t-terra', 'medium')]}}));
  assert.deepEqual(machine.asked, ['gpt-t-terra']);
  assert.equal(machine.advice.length, 1);
  assert.deepEqual([machine.advice[0].model, machine.advice[0].settingsRevision, machine.advice[0].settingsPreset, machine.advice[0].settingsScope],
    ['gpt-t-terra', 121, null, 'machine']);
  // 새 칸은 machine 쪽에만 하나 더 있다.
  const plain = await askSenior(plainSenior());
  assert.deepEqual(Object.keys(machine.advice[0]).filter(key => !(key in plain.advice[0])), ['settingsScope']);
});

// 여기는 시작 기록에 펼쳐지는 칸 묶음까지 본다. 실제로 다시 띄운 최종 start 기록(실물 CLI·격리 tmux·격리 원장)은
// tests/secretary-restart-tmux.test.mjs의 5)·6) 단계가 본다(machine 파일: settingsPreset null·settingsScope machine, 옛 파일: 지금 칸 그대로).
test('E9 비서 시작 기록에 실리는 칸: machine 있는 파일은 settingsPreset:null·settingsScope:machine, 없는 파일은 지금과 같다', () => {
  const machine = secretaryCommandFromSettings({home: homeWith(machineShaped('B')), command: SECRETARY_CMD});
  assert.deepEqual(machine.extra, {modelFromSettings: true, settingsRevision: 121, settingsPreset: null, settingsScope: 'machine',
    runnerChoice: {runner: 'codex', model: 'gpt-t-m3', effort: 'low'}, previousModel: 'gpt-t-old', previousEffort: 'max'});
  assert.deepEqual([machine.applied.preset, machine.applied.scope, machine.pinned.preset, machine.pinned.scope], [null, 'machine', null, 'machine']);
  const plain = secretaryCommandFromSettings({home: homeWith(opsShaped('B')), command: SECRETARY_CMD});
  assert.deepEqual(plain.extra, {modelFromSettings: true, settingsRevision: 121, settingsPreset: 'B',
    runnerChoice: {runner: 'codex', model: 'gpt-t-luna', effort: 'medium'}, previousModel: 'gpt-t-old', previousEffort: 'max'});
  assert.deepEqual(plain.applied, {changed: true, model: 'gpt-t-luna', effort: 'medium', previousModel: 'gpt-t-old', previousEffort: 'max',
    revision: 121, preset: 'B'});
  assert.deepEqual(Object.keys(plain.pinned), ['slot', 'revision', 'preset', 'settings']);
});

const now = Date.parse('2026-12-03T11:00:00Z');
const at = minutesAgo => new Date(now - minutesAgo * 60_000).toISOString();

test('E12 감시기 주기 기록: 새 코드의 기록에는 "기계 공통 읽기" 단계가 숫자로 실려 주기 상태 읽기로 나오고, 옛 기록은 표시 없음으로 읽힌다', async () => {
  const runtime = captureRuntimeVersion();
  // F13(PR 2): 기계 공통 쓰기와 옛 화면의 다섯 자리 저장 거절이 붙어 단계가 2가 됐고, S17(PR 3b): 화면 저장 줄이 붙어 3이 됐다.
  assert.equal(runtime.runnerSlots, 3);
  const {RUNNER_SLOTS_LEVEL, slotsLevelOf} = await import('../src/runner-slots.mjs');
  assert.equal(RUNNER_SLOTS_LEVEL, 3);
  const worker = {pid: 7, startedAt: at(600)};
  // 감시기가 실제로 쓰는 길: 시작 때 잡은 runtime을 주기 기록에 싣고(buildCycleEntry), 상태 읽기(cycleStatus)가 허용 칸으로 낸다.
  const fresh = cycleStatus([{...buildCycleEntry({runtime, pid: 7, hierarchyPath: '/h.json', judge: true}), t: at(2)}], worker, now);
  assert.equal(fresh.settings.runtime.runnerSlots, 3);
  assert.equal(slotsLevelOf(fresh.settings.runtime), 3);
  // 옛 코드가 남긴 기록: 시작 커밋 묶음에 단계 칸이 없거나, 묶음 자체가 없다.
  const oldRuntime = {commit: 'a'.repeat(40), dirty: false, startedAt: at(600)};
  const old = cycleStatus([{...buildCycleEntry({runtime: oldRuntime, pid: 7, hierarchyPath: '/h.json', judge: true}), t: at(2)}], worker, now);
  assert.equal(old.settings.runtime.runnerSlots, undefined);
  assert.equal(slotsLevelOf(old.settings.runtime), 0);
  const older = cycleStatus([{...buildCycleEntry({pid: 7, hierarchyPath: '/h.json', judge: true}), t: at(2)}], worker, now);
  assert.equal(slotsLevelOf(older.settings.runtime), 0);
  // 참/거짓이나 글자는 단계로 치지 않는다(숫자 단계만).
  for (const value of [true, '1', 1.5, -1, null]) assert.equal(slotsLevelOf({runnerSlots: value}), 0, String(value));
  assert.equal(slotsLevelOf({runnerSlots: 3}), 3);
});

test('E12 대시보드 요약 응답의 runtime에도 같은 단계 칸이 나온다', () => {
  const f = dashboardFixture({count: 3});
  const runtime = captureRuntimeVersion();
  const summary = createDashboardSummaryReader(f.home, {runtime, listSessions: () => []})();
  assert.equal(summary.runtime.runnerSlots, 3);
  assert.equal(summary.runtime.commit, runtime.commit);
});

// 정책으로 막은 감시 AI 후보(2026-12-24 F28).
const blockedWatch = models => ({...opsShaped('B'), blocked: models.map(model => ({model, roles: ['watch'], reason: '시험 차단'}))});

test('감시 AI는 막은 후보를 부르지 않고 건너뛴다. fallbackIndex는 목록의 원래 번호(0이 1순위)다', async () => {
  const {tried, calls} = await runWatchAI(homeWith(blockedWatch(['gpt-t-terra'])));
  assert.equal(tried.some(([model]) => model === 'gpt-t-terra'), false);
  assert.deepEqual(tried.slice(0, 2), [['gpt-t-m1', 'max'], ['gpt-t-m2', 'max']]);
  assert.deepEqual(calls.slice(0, 2).map(call => call.fallbackIndex), [1, 2]);
  const middle = await runWatchAI(homeWith(blockedWatch(['gpt-t-m1'])));
  assert.deepEqual(middle.tried.slice(0, 2), [['gpt-t-terra', 'medium'], ['gpt-t-m2', 'max']]);
  assert.deepEqual(middle.calls.slice(0, 2).map(call => call.fallbackIndex), [0, 2]);
});

test('TODO-943 감시 AI 후보가 모두 막히면 순서는 빈 목록이고, 아무 모델도 부르지 않은 채 호출 실패 한 줄만 남긴다', async () => {
  const value = opsShaped('B');
  const every = [value.presets.B.roles.watch, ...value.presets.B.fallback.watch].map(item => item.model);
  const settings = blockedWatch(every);
  assert.deepEqual(watchJudgeChain(settings), []);
  const {tried, calls, result} = await runWatchAI(homeWith(settings));
  assert.deepEqual(tried, [], '프로필의 KADAN_JUDGE_MODEL도 부르지 않는다');
  assert.deepEqual([result.ok, result.reason, result.deliveredRecipients], [false, 'all-blocked', []]);
  assert.deepEqual(calls.map(call => [call.reason, call.requestId, call.exitCode, call.model]),
    [['all-blocked', result.requestId, null, null]]);
  assert.deepEqual(calls.map(settingsCells), [{judgeSource: 'settings'}]);
  // 새 칸을 만들지 않는다: 부른 호출의 줄에 있던 칸만 쓴다.
  const normal = await runWatchAI(homeWith(opsShaped('B')));
  assert.deepEqual(Object.keys(calls[0]).filter(key => !(key in normal.calls[0])), []);
  // 책임이 사라져 점검할 것이 없으면 실패로 남기지 않고 지금처럼 건너뛴다.
  const gone = await runWatchAI(homeWith(settings), {role: '없는-역할'});
  assert.deepEqual([gone.result.skipped, gone.calls, gone.tried], [true, [], []]);
});

test('TODO-943 감시 AI 설정이 없거나 자리가 비었으면 지금처럼 감시 프로필 길 한 번이다', async () => {
  const empty = opsShaped('B');
  delete empty.presets.B.roles.watch;
  assert.equal(watchJudgeChain(empty), null);
  const none = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-slots-none-'));
  for (const home of [homeWith(empty), none]) {
    const {tried, calls} = await runWatchAI(home);
    assert.equal(tried.length, 1);
    assert.deepEqual(calls.map(settingsCells), [{judgeSource: 'profile'}]);
  }
});
