// kadan restart --model-from-settings: 마지막 start의 프로필과 지금 활성 프리셋 값으로 모델·강도만 바꿔 같은 대화를 이어 연다.
// 옛 명령에서 모델·강도 자리의 값만 바꾼다. 실행 파일·다른 옵션·낱말 순서는 옛 그대로다(PR #362 재검수 N1 뒤 설계).
// 가짜 바닥·가짜 프로세스만 쓴다(실제 tmux·실행기 없음). 설정도 시험용 가짜 값이다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {restartRole} from '../src/restart.mjs';
import {inspectDispatchRunnerGuard} from '../src/dispatch-runner-guard.mjs';
import {inspectCardSendIdentity, commandWords} from '../src/ai-identity.mjs';
import {adoptCommand} from '../src/adopt.mjs';
import {TABLE, settingsWith} from './helpers/runner-table.mjs';
import {workCommand} from '../src/work-command.mjs';
import {makeCard, workFields} from './helpers/preset-pin-rig.mjs';

const ID = '0197aaaa-1111-4222-8333-444455556666';
const OLD = 'claude --model claude-haiku-5-5 --effort low --dangerously-skip-permissions';
const NEW = 'claude --model claude-sonnet-5-5 --effort high --dangerously-skip-permissions';
const OLD_CODEX = 'codex -p lite --model gpt-6-sol -c model_reasoning_effort="low"';
const ROLLOUT = [`/h/.codex/sessions/2026/10/14/rollout-2026-10-14T16-35-00-${ID}.jsonl`];
const OPTION = {'model-from-settings': true};

// 활성 프리셋 B의 역할 값. 기본은 worker = claude 새 모델·새 강도.
// 설정값으로 쓰는 모델은 그 실행기의 모델 목록에 등록돼 있어야 한다(실제 설정은 저장할 때 검사한다). 시험 자료도 역할 값의 모델을 목록에 넣는다.
function settingsOf(roles = {worker: {runner: 'claude', model: 'claude-sonnet-5-5', effort: 'high'}}) {
  const settings = {...settingsWith(), revision: 7, presets: {B: {roles}}};
  for (const value of Object.values(roles).flat()) {
    const spec = settings.runners[value?.runner];
    if (spec) spec.models = [...(spec.models ?? []), {model: value.model, efforts: ['low', 'medium', 'high', 'xhigh', 'max']}];
  }
  return settings;
}

// 손으로 조립한 설정에 모델을 등록한다(설정값으로 쓰는 모델은 실행기의 모델 목록에 있어야 한다).
function registered(settings, ...values) {
  for (const value of values) {
    const spec = settings.runners[value.runner];
    spec.models = [...(spec.models ?? []), {model: value.model, efforts: ['low', 'medium', 'high', 'xhigh', 'max']}];
  }
  return settings;
}

function fixture({cmd = OLD, role = 'w', profile = 'worker', extra = {}, openFiles = [], processArgs} = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-restart-model-'));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-restart-model-user-'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-restart-model-cwd-'));
  fs.mkdirSync(path.join(homeDir, '.claude/sessions'), {recursive: true});
  fs.mkdirSync(path.join(homeDir, '.claude/projects/-x'), {recursive: true});
  fs.writeFileSync(path.join(homeDir, '.claude/sessions/150.json'), JSON.stringify({sessionId: ID, tmux: 'kadan-w:@3.%3'}));
  fs.writeFileSync(path.join(homeDir, `.claude/projects/-x/${ID}.jsonl`), '{}');
  const session = `kadan-${role}`;
  const entries = [{kind: 'start', floor: 'tmux', role, session, cmd, cwd: dir, panePid: '100', by: 'boss',
    ...(profile ? {roleProfile: profile} : {}), ...extra, t: '2026-11-10T00:00:00Z'}];
  const log = [];
  let pid = '100';
  const floor = {name: 'tmux', alive: () => true, pid: () => pid,
    stop: s => log.push(['stop', s]), create: o => { log.push(['create', o]); pid = '200'; return {panePid: '200'}; }};
  let beforeStop = () => {};
  const deps = {readTable: () => new Map([[process.pid, {ppid: 1}]]), read: () => entries, record: e => { log.push(['record', e.kind]); entries.push({t: new Date().toISOString(), ...e}); },
    pendingCards: () => [], closeWindow: () => ({}), openWindow: () => ({method: 'manual'}),
    paneInfo: () => ({panePid: '100', location: 'kadan-w:@3.%3'}),
    // 살아 있는 프로세스의 인자는 옛 명령 그대로다(설정을 바꿔도 프로세스는 옛 모델).
    processTree: () => [{pid: '100', ppid: '1', args: '-zsh'}, {pid: '150', ppid: '100', args: processArgs ?? cmd}],
    openFiles: () => openFiles, processStartedAt: () => 1000,
    readJson: f => JSON.parse(fs.readFileSync(f, 'utf8')), homeDir,
    beforeStop: s => { log.push(['beforeStop', s]); beforeStop(s); }};
  const run = (flags = OPTION, settings = settingsOf()) => restartRole({home, role, session, flags, floor, settings, deps});
  const stops = () => log.filter(([kind]) => kind === 'stop' || kind === 'create').length;
  return {home, homeDir, entries, log, run, session, role, stops, deps, setBeforeStop: fn => { beforeStop = fn; }};
}

test('옵션 + 설정 모델이 다름: 새 명령의 모델·강도가 설정값이고 같은 대화 resume이며, start에 설정 근거와 이전 값이 남는다', () => {
  const f = fixture();
  const receipt = f.run();
  assert.deepEqual(f.log.map(([kind]) => kind), ['beforeStop', 'stop', 'record', 'create', 'record']);
  const [stop, start] = f.entries.slice(1);
  assert.equal(start.cmd, `${NEW} --resume ${ID}`);
  assert.equal(start.model, 'claude-sonnet-5-5'); assert.equal(start.harness, 'claude');
  assert.equal(start.conversationMode, 'resume'); assert.equal(start.restartConversation, ID);
  assert.equal(start.roleProfile, 'worker');
  // launchSource는 적지 않는다: 명령이 설정 틀 그대로가 아니라 옛 명령에서 값만 바꾼 것이다.
  assert.equal(start.launchSource, undefined); assert.equal(start.modelFromSettings, true);
  assert.equal(start.settingsRevision, 7); assert.equal(start.settingsPreset, 'B');
  assert.deepEqual(start.runnerChoice, {runner: 'claude', model: 'claude-sonnet-5-5', effort: 'high'});
  assert.equal(start.previousModel, 'claude-haiku-5-5'); assert.equal(start.previousEffort, 'low');
  // stop에는 평소 restart 칸만 남는다.
  assert.equal(stop.restart, true);
  for (const key of ['launchSource', 'modelFromSettings', 'settingsRevision', 'previousModel']) assert.equal(stop[key], undefined, key);
  assert.equal(receipt.model, 'claude-sonnet-5-5');
  assert.deepEqual(receipt.modelFromSettings, {changed: true, model: 'claude-sonnet-5-5', effort: 'high',
    previousModel: 'claude-haiku-5-5', previousEffort: 'low', revision: 7, preset: 'B'});
});

test('옵션 없음: 설정이 달라도 원래 모델을 유지하고 설정 칸을 남기지 않는다(회귀)', () => {
  const f = fixture();
  const receipt = f.run({});
  const start = f.entries.at(-1);
  assert.equal(start.cmd, `${OLD} --resume ${ID}`);
  assert.equal(start.model, 'claude-haiku-5-5');
  for (const key of ['launchSource', 'modelFromSettings', 'settingsRevision', 'settingsPreset', 'runnerChoice', 'previousModel', 'previousEffort'])
    assert.equal(start[key], undefined, key);
  assert.equal(receipt.modelFromSettings, undefined);
});

test('프로세스 찾기는 옛 모델 기준이다: 프로세스 인자가 새 모델이면(옛 기록과 다름) 본체를 못 찾아 거절한다', () => {
  const f = fixture({processArgs: NEW});
  assert.throws(() => f.run(), /본체 프로세스를 하나의 사슬로 정할 수 없다/);
  assert.equal(f.stops(), 0);
});

test('codex: 옵션 이름·값이 한 낱말로 붙는 강도 자리도 설정 틀로 찾아 바꾼다', () => {
  const f = fixture({cmd: OLD_CODEX, openFiles: ROLLOUT});
  f.run(OPTION, settingsOf({worker: {runner: 'codex', model: 'gpt-6-1-sol', effort: 'high'}}));
  const start = f.entries.at(-1);
  assert.equal(start.cmd, `codex -p lite --model gpt-6-1-sol -c model_reasoning_effort=high resume ${ID} --no-alt-screen`);
  assert.equal(start.previousModel, 'gpt-6-sol'); assert.equal(start.previousEffort, 'low');
});

test('두 번째 restart: 이전 restart가 붙인 resume 꼬리가 있어도 모델·강도를 바꾼다', () => {
  const f = fixture({cmd: `${OLD} --resume ${ID}`});
  f.run();
  assert.equal(f.entries.at(-1).cmd, `${NEW} --resume ${ID}`);
});

test('거절은 모두 끄기 전이다: 프로필 없음·설정 값 없음·실행기 다름·비교 모드·자리를 정할 수 없음·잘못된 옵션 값', () => {
  const codexWorker = settingsOf({worker: {runner: 'codex', model: 'gpt-6-1-sol', effort: 'high'}});
  const cases = [
    ['프로필 없음', fixture({profile: null}), undefined, /시작 기록에 프로필이 없어/],
    ['설정에 역할 값 없음', fixture(), settingsOf({}), /역할 값이 없다/],
    ['설정 대상이 아닌 프로필', fixture({profile: 'secretary'}), undefined, /역할 값이 없다/],
    ['실행기 다름', fixture(), codexWorker, /실행기\(codex\)가 이 역할의 실행기\(claude\)와 다르다/],
    ['비교 모드 start', fixture({extra: {compareMode: true, settingsPreset: 'B', pickId: 'p1'}}), undefined, /비교 모드/],
    ['다른 대화 지정', fixture({cmd: `${OLD} --continue`}), undefined, /대화 지정/],
    // 모델 자리는 정확히 1번, 읽은 값이 시작 기록의 모델과 같아야 한다. 강도 자리는 많아야 1번이다.
    ['모델 자리 0번(틀과 다른 꼴 --model=값)', fixture({cmd: 'claude --model=claude-haiku-5-5 --effort low'}), undefined, /모델 자리를 0번 찾았다/],
    ['모델 자리 2번', fixture({cmd: `claude --model claude-haiku-5-5 ${OLD.replace(/^claude /, '')}`}), undefined, /모델 자리를 2번 찾았다/],
    ['읽은 값이 시작 기록의 모델과 다름', fixture({cmd: 'claude --model other-model --effort low --model=claude-haiku-5-5'}), undefined,
      /읽은 값\(other-model\)이 시작 기록의 모델\(claude-haiku-5-5\)과 다르다/],
    ['강도 자리 2번', fixture({cmd: `${OLD} --effort high`}), undefined, /강도 자리를 2번 찾았다/],
  ];
  for (const [name, f, settings, pattern] of cases) {
    assert.throws(() => f.run(OPTION, settings ?? settingsOf()), pattern, name);
    assert.deepEqual(f.log, [], name);
    assert.equal(f.entries.length, 1, name);
  }
  const bad = fixture();
  assert.throws(() => bad.run({'model-from-settings': 'x'}), /값을 받지 않는다/);
  assert.deepEqual(bad.log, []);
});

// 비서는 2026-11-19부터 이 옵션을 받는다(실행 모델 설정의 비서 자리 — tests/secretary-runner-setting.test.mjs).
// 여기서는 옵션 때문에 따로 거절되지 않고 비서 길(체크포인트)의 판정을 그대로 따르는 것만 본다: codex가 아닌 비서는 끄기 전에 거절된다.
test('거절: 계정 전환 재시작에는 쓸 수 없고, codex가 아닌 비서는 비서 길에서 거절된다(끄기 0회)', () => {
  const secretary = fixture({role: '비서', profile: 'secretary'});
  assert.throws(() => secretary.run(), /이 비서는 기억 유지 restart를 지원하지 않는다/);
  const refresh = fixture();
  assert.throws(() => refresh.run({...OPTION, accountRefresh: true}), /계정 전환 재시작과 --model-from-settings는 함께 쓸 수 없다/);
  assert.deepEqual([secretary.log, refresh.log], [[], []]);
});

test('손으로 되살린 꼴(절대경로 실행 파일·카단 정지 훅 설정·중간 --resume·순서 다름): 순서·실행 파일은 그대로, 모델·강도만 바뀐다', () => {
  const hand = `/opt/tools/bin/claude --settings '/h/.kadan/stop-hook/claude-settings.json' --resume ${ID} `
    + '--dangerously-skip-permissions --model claude-haiku-5-5 --effort low';
  const f = fixture({cmd: hand});
  f.run();
  const start = f.entries.at(-1);
  // 중간의 --resume만 평소 restart처럼 끝으로 옮겨진다. 나머지 낱말은 옛 순서 그대로다.
  assert.equal(start.cmd, '/opt/tools/bin/claude --settings /h/.kadan/stop-hook/claude-settings.json --dangerously-skip-permissions '
    + `--model claude-sonnet-5-5 --effort high --resume ${ID}`);
  assert.equal(start.previousModel, 'claude-haiku-5-5'); assert.equal(start.previousEffort, 'low');
});

test('설정 모델·강도가 옛 것과 같으면 평소 restart와 같은 명령이고 이전 값 칸이 없다', () => {
  const same = settingsOf({worker: {runner: 'claude', model: 'claude-haiku-5-5', effort: 'low'}});
  const f = fixture(), plain = fixture();
  const receipt = f.run(OPTION, same);
  plain.run({}, same);
  const start = f.entries.at(-1);
  assert.equal(start.cmd, plain.entries.at(-1).cmd);
  assert.equal(start.previousModel, undefined); assert.equal(start.previousEffort, undefined);
  assert.equal(start.settingsRevision, 7); assert.equal(start.launchSource, undefined);
  assert.equal(receipt.modelFromSettings.changed, false);
});

test('강도만 다르면 이전 강도만 남긴다', () => {
  const f = fixture();
  f.run(OPTION, settingsOf({worker: {runner: 'claude', model: 'claude-haiku-5-5', effort: 'high'}}));
  const start = f.entries.at(-1);
  assert.equal(start.cmd, `claude --model claude-haiku-5-5 --effort high --dangerously-skip-permissions --resume ${ID}`);
  assert.equal(start.previousModel, undefined); assert.equal(start.previousEffort, 'low');
});

test('발령 경계: 옵션으로 다시 띄운 worker 세션은 옛 실행기·모델 세션으로 거절되지 않는다', () => {
  const guard = f => {
    const identity = inspectCardSendIdentity({entries: f.entries, session: f.session, currentPid: f.entries.at(-1).panePid});
    return inspectDispatchRunnerGuard({home: f.home, role: f.role, session: f.session, profile: 'worker', identity,
      readSettingsFn: () => settingsOf()});
  };
  const plain = fixture();
  plain.run({});
  assert.equal(guard(plain).code, 'runner-or-model', '대조군: 옵션 없이 다시 띄우면 옛 모델이라 거절');
  const f = fixture();
  f.run();
  const result = guard(f);
  assert.notEqual(result.result, 'reject');
  // 실행기·모델·강도가 같고 대화 이어 열기 인자만 더 붙었다: 경고 없이 통과한다(KDN-TODO-428).
  assert.deepEqual(result, {result: 'pass'});
});

test('안전 지점 확인이 거절하면(응답 중) 옵션이 있어도 끄지 않는다', () => {
  const f = fixture();
  f.setBeforeStop(() => { throw new Error('working: 응답 생성 중'); });
  assert.throws(() => f.run(), /응답 생성 중/);
  assert.equal(f.stops(), 0);
  assert.equal(f.entries.length, 1);
});

test('명령줄: --model-from-settings는 값을 먹지 않는 옵션이고 사용법에 나온다', async () => {
  const {parseFlags} = await import('../src/cli-basics.mjs');
  const {RESTART_USAGE, RESTART_BOOLEANS} = await import('../src/commands/restart.mjs');
  assert.deepEqual(parseFlags(['--model-from-settings', 'w'], {booleans: RESTART_BOOLEANS}), {flags: {'model-from-settings': true}, rest: ['w']});
  assert.match(RESTART_USAGE, /--model-from-settings/);
});

test('설정과 같고 손으로 준 옵션이 있으면 옛 명령을 그대로 유지한다', () => {
  const same = settingsOf({worker: {runner: 'claude', model: 'claude-haiku-5-5', effort: 'low'}});
  const f = fixture({cmd: `${OLD} --add-dir /x`});
  const receipt = f.run(OPTION, same);
  const start = f.entries.at(-1);
  assert.equal(start.cmd, `${OLD} --add-dir /x --resume ${ID}`);
  assert.equal(receipt.modelFromSettings.changed, false);
  assert.equal(start.launchSource, undefined); assert.equal(start.modelFromSettings, true); assert.equal(start.settingsRevision, 7);
});

// PR #362 검수 F1·재검수 N1 뒤의 기대. 앞 라운드에는 "설정 명령에만 있는 옵션·옛 명령에만 있는 옵션·다른 이름의 실행 파일"을
// 낱말 묶음 대조로 거절했다. 그 대조는 어느 값이 어느 옵션에 붙었는지 보지 못했다(N1). 지금은 옛 명령에서 모델·강도 값만 바꾸므로
// 다른 옵션은 구조상 바뀌지 않는다. 그래서 아래 경우는 거절이 아니라 통과이고, 옵션이 옛 그대로인지를 단언한다.
const BARE = 'claude --model claude-haiku-5-5 --effort low';
const SWAPPED = 'claude --model claude-sonnet-5-5 --effort high';
test('권한 옵션이 없던 역할에는 설정 틀에 그 옵션이 있어도 붙지 않는다(모델·강도만 바뀐다)', () => {
  const f = fixture({cmd: BARE});
  f.run();
  assert.equal(f.entries.at(-1).cmd, `${SWAPPED} --resume ${ID}`);
});

test('손으로 준 옵션은 그대로 남고 모델·강도만 바뀐다', () => {
  const f = fixture({cmd: `${OLD} --add-dir /x`});
  f.run();
  assert.equal(f.entries.at(-1).cmd, `${NEW} --add-dir /x --resume ${ID}`);
  const bare = fixture({cmd: `${BARE} --add-dir /x`});
  bare.run();
  assert.equal(bare.entries.at(-1).cmd, `${SWAPPED} --add-dir /x --resume ${ID}`);
});

test('래퍼 실행 파일은 래퍼 그대로다', () => {
  const f = fixture({cmd: OLD.replace(/^claude/, '/opt/bin/kadan-claude'), processArgs: OLD});
  f.run();
  assert.equal(f.entries.at(-1).cmd, `${NEW.replace(/^claude/, '/opt/bin/kadan-claude')} --resume ${ID}`);
});

// 재검수 N1: 옵션에 붙은 값이 설정 틀과 서로 뒤바뀐 꼴. 낱말 묶음으로는 차이가 없어 설정 명령(값이 뒤바뀐 것)으로 다시 띄웠다.
test('N1: 다른 옵션의 값이 설정 틀과 달라도 옛 값 그대로다(허용·금지 도구가 뒤바뀌지 않는다)', () => {
  const spawn = 'claude --model {model} --effort {effort} --allowedTools Edit --disallowedTools Read';
  const settings = {...settingsOf(), runners: {...structuredClone(TABLE),
    claude: {...structuredClone(TABLE.claude), spawn, resume: `${spawn} --resume {conversation}`, fork: undefined}}};
  registered(settings, {runner: 'claude', model: 'claude-sonnet-5-5'});
  const f = fixture({cmd: `${BARE} --allowedTools Read --disallowedTools Edit`});
  f.run(OPTION, settings);
  assert.equal(f.entries.at(-1).cmd, `${SWAPPED} --allowedTools Read --disallowedTools Edit --resume ${ID}`);
});

test('codex: 모델과 강도 값만 바뀌고 다른 -c 이름=값은 그대로다', () => {
  const f = fixture({cmd: `${OLD_CODEX} -c sandbox_mode=read-only`, openFiles: ROLLOUT});
  f.run(OPTION, settingsOf({worker: {runner: 'codex', model: 'gpt-6-1-sol', effort: 'high'}}));
  assert.equal(f.entries.at(-1).cmd,
    `codex -p lite --model gpt-6-1-sol -c model_reasoning_effort=high -c sandbox_mode=read-only resume ${ID} --no-alt-screen`);
});

test('설정과 모델·강도가 같으면 옛 명령 그대로다(설정 틀에만 있는 옵션이 붙지 않는다)', () => {
  const same = settingsOf({worker: {runner: 'claude', model: 'claude-haiku-5-5', effort: 'low'}});
  const f = fixture({cmd: BARE});
  f.run(OPTION, same);
  const start = f.entries.at(-1);
  assert.equal(start.cmd, `${BARE} --resume ${ID}`);
  assert.equal(start.launchSource, undefined); assert.equal(start.modelFromSettings, true);
});

test('강도 자리: 옛 명령에 없으면 모델 자리 뒤에 넣고, 설정에 강도가 없으면 옛 강도를 두고, 틀에 강도 자리가 없으면 넣지 않는다', () => {
  const inserted = fixture({cmd: 'claude --dangerously-skip-permissions --model claude-haiku-5-5 --add-dir /x'});
  inserted.run();
  const start = inserted.entries.at(-1);
  assert.equal(start.cmd, `claude --dangerously-skip-permissions --model claude-sonnet-5-5 --effort high --add-dir /x --resume ${ID}`);
  assert.equal(start.previousModel, 'claude-haiku-5-5'); assert.equal(start.previousEffort, undefined);

  const noEffort = fixture();
  noEffort.run(OPTION, settingsOf({worker: {runner: 'claude', model: 'claude-sonnet-5-5'}}));
  assert.equal(noEffort.entries.at(-1).cmd, `claude --model claude-sonnet-5-5 --effort low --dangerously-skip-permissions --resume ${ID}`);
  assert.equal(noEffort.entries.at(-1).previousEffort, undefined);

  const agyOpen = [];
  const agy = fixture({cmd: 'agy --model gemini-old --dangerously-skip-permissions', openFiles: agyOpen});
  agyOpen.push(`${agy.homeDir}/.gemini/antigravity-cli/presence/${ID}.lock`);
  fs.mkdirSync(path.join(agy.homeDir, '.gemini/antigravity-cli/conversations'), {recursive: true});
  fs.writeFileSync(path.join(agy.homeDir, `.gemini/antigravity-cli/conversations/${ID}.db`), '');
  agy.run(OPTION, settingsOf({worker: {runner: 'agy', model: 'gemini-new', effort: 'high'}}));
  assert.equal(agy.entries.at(-1).cmd, `agy --model gemini-new --dangerously-skip-permissions --conversation ${ID}`);
});

// 재검수 2의 N2: 낱말 모양만 보고 자리를 찾으면 다른 옵션의 값(`--append-system-prompt`의 값 '--effort')을 강도 옵션으로 오인해
// 그 뒤 낱말(`--allowedTools`)을 강도 값으로 덮어썼다. 지금은 옵션 표로 끝까지 걸어 옵션 자리에서만 찾는다.
test('N2: 다른 옵션의 값이 강도 옵션 이름과 같아도 그 값과 뒤 옵션은 그대로이고, 강도는 모델 자리 뒤에 새로 들어간다', () => {
  const f = fixture({cmd: "claude --model claude-haiku-5-5 --append-system-prompt '--effort' --allowedTools Read"});
  const receipt = f.run();
  assert.equal(f.entries.at(-1).cmd,
    `claude --model claude-sonnet-5-5 --effort high --append-system-prompt --effort --allowedTools Read --resume ${ID}`);
  assert.equal(receipt.modelFromSettings.previousEffort, null);
  assert.equal(f.entries.at(-1).previousEffort, undefined);
});

// N2 인접: 다른 옵션의 값이 '--model'인 꼴은 여기까지 오기 전에 기존 신원 판독(launchIdentityOf)이 모델을 못 읽어 거절한다.
// 끄지 않으므로 그 옵션의 값이 바뀌지 않는다.
test('N2 인접: 다른 옵션의 값이 --model인 명령은 끄기 전에 거절한다(값이 바뀌지 않는다)', () => {
  const f = fixture({cmd: "claude --append-system-prompt '--model' --model claude-haiku-5-5 --effort low"});
  assert.throws(() => f.run(), /등록 실행기·모델을 읽지 못했다/);
  assert.deepEqual(f.log, []);
});

test('끝까지 해석되지 않는 명령은 끄기 전에 거절한다: 모르는 옵션·맨 낱말·`--`', () => {
  const cases = [
    ['모르는 옵션', fixture({cmd: `${OLD} --some-unknown-flag`}), /카단이 모르는 옵션: --some-unknown-flag/],
    // N2 인접: 다른 옵션의 값 '--effort' 뒤의 일반 글자 low는 강도 값이 아니라 맨 낱말이다. 바꾸지 않고 거절한다.
    ['값 뒤의 맨 낱말', fixture({cmd: "claude --append-system-prompt '--effort' low --model claude-haiku-5-5"}),
      /옵션 자리가 아닌 낱말\(하위 명령·첫 프롬프트 등\): low/],
    ['값처럼 보이는 맨 낱말', fixture({cmd: 'claude --append-system-prompt --model X --model claude-haiku-5-5 --effort low'}),
      /옵션 자리가 아닌 낱말\(하위 명령·첫 프롬프트 등\): X/],
    ['첫 프롬프트', fixture({cmd: `${OLD} hello`}), /옵션 자리가 아닌 낱말\(하위 명령·첫 프롬프트 등\): hello/],
    ['`--` 뒤 입력', fixture({cmd: `${OLD} -- hello`}), /`--`/],
  ];
  for (const [name, f, pattern] of cases) {
    assert.throws(() => f.run(), error => {
      assert.match(error.message, pattern, name);
      return true;
    }, name);
    assert.deepEqual(f.log, [], name);
    assert.equal(f.entries.length, 1, name);
  }
  // 모든 거절 문구에 같은 뜻이 붙는다.
  assert.throws(() => fixture({cmd: `${OLD} --some-unknown-flag`}).run(), /모델 자리를 확실히 가릴 수 없어 바꾸지 않는다/);
  // 옵션 표가 없는 실행기는 restart의 대화 다시 열기 자체가 먼저 거절한다. 걷기 함수의 그 갈래는 아래 걷기 함수 시험이 본다.
});

test('표에 있는 옵션은 값에 공백·기호가 있어도 그대로 보존된다', () => {
  const f = fixture({cmd: `${OLD} --add-dir '/work/path with spaces' --append-system-prompt 'literal; text' --allowedTools Read`});
  f.run();
  assert.equal(f.entries.at(-1).cmd,
    `${NEW} --add-dir '/work/path with spaces' --append-system-prompt 'literal; text' --allowedTools Read --resume ${ID}`);
});

test('끝 fork 꼴(갈라 연 역할)도 살아 있는 대화로 resume하며 모델·강도만 바뀐다', () => {
  const f = fixture({cmd: `${OLD} --resume 0197bbbb-1111-4222-8333-444455556666 --fork-session`});
  f.run();
  assert.equal(f.entries.at(-1).cmd, `${NEW} --resume ${ID}`);
});

// adopt로 들어온 감독: 시작 명령이 adoptCommand의 실제 출력이라 fork 꼬리가 앞·중간에 있고 뒤에 모델·강도·권한 옵션이 붙는다.
// 프로세스 인자는 ps가 보이는 모양(따옴표 없음)이고, 살아 있는 대화(ID)는 원본(ORIGIN)과 다르다.
const ORIGIN = '0197cccc-1111-4222-8333-444455556666';
const adoptedClaude = () => fixture({profile: 'conductor',
  cmd: adoptCommand({harness: 'claude', id: ORIGIN, model: 'claude-opus-5-5', effort: 'high', permissionArgs: ['--permission-mode', 'bypassPermissions']}),
  processArgs: `claude --resume ${ORIGIN} --fork-session --model claude-opus-5-5 --effort high --permission-mode bypassPermissions`});

test('adopt 꼴(중간 fork 꼬리 + 권한 옵션): 옵션 없는 restart가 살아 있는 대화로 resume하고 다른 옵션은 그대로다', () => {
  const f = adoptedClaude();
  f.run({});
  assert.deepEqual(f.log.map(([kind]) => kind), ['beforeStop', 'stop', 'record', 'create', 'record']);
  const start = f.entries.at(-1);
  assert.equal(start.cmd, `claude --model claude-opus-5-5 --effort high --permission-mode bypassPermissions --resume ${ID}`);
  assert.equal(start.conversationMode, 'resume'); assert.equal(start.restartConversation, ID);
  assert.equal(start.model, 'claude-opus-5-5'); assert.equal(start.modelFromSettings, undefined);
  assert.ok(!start.cmd.includes(ORIGIN));
});

test('adopt 꼴 + 옵션: 모델·강도만 설정값으로 바뀌고 권한 옵션은 그대로이며 같은 대화 resume이다(claude·codex)', () => {
  const f = adoptedClaude();
  f.run(OPTION, settingsOf({conductor: {runner: 'claude', model: 'claude-sonnet-5-5', effort: 'max'}}));
  const start = f.entries.at(-1);
  assert.equal(start.cmd, `claude --model claude-sonnet-5-5 --effort max --permission-mode bypassPermissions --resume ${ID}`);
  assert.equal(start.conversationMode, 'resume'); assert.equal(start.restartConversation, ID);
  assert.equal(start.previousModel, 'claude-opus-5-5'); assert.equal(start.previousEffort, 'high');
  assert.equal(start.roleProfile, 'conductor');
  // codex: 권한 인자는 `-c 키=값` 쌍이다(src/adopt-permissions.mjs). 강도 자리(-c model_reasoning_effort=…)만 바뀐다.
  const permissions = ['-c', 'approval_policy="never"', '-c', 'sandbox_mode="danger-full-access"'];
  const codex = fixture({profile: 'conductor', openFiles: ROLLOUT,
    cmd: adoptCommand({harness: 'codex', id: ORIGIN, model: 'gpt-6-sol', effort: 'low', permissionArgs: permissions}),
    processArgs: `codex fork ${ORIGIN} --model gpt-6-sol -c model_reasoning_effort=low -c approval_policy="never" -c sandbox_mode="danger-full-access"`});
  codex.run(OPTION, settingsOf({conductor: {runner: 'codex', model: 'gpt-6-astra', effort: 'high'}}));
  const next = codex.entries.at(-1);
  assert.deepEqual(commandWords(next.cmd).filter(word => word !== '--no-alt-screen'),
    ['codex', '--model', 'gpt-6-astra', '-c', 'model_reasoning_effort=high', ...permissions, 'resume', ID], next.cmd);
  assert.equal(next.conversationMode, 'resume'); assert.equal(next.restartConversation, ID);
  assert.equal(next.previousModel, 'gpt-6-sol'); assert.equal(next.previousEffort, 'low');
});

test('걷기 함수: 옵션 자리와 값 자리를 가르고, 기존 판정 함수의 결과는 그대로다', async () => {
  const {walkKnownOptions, startConversationCertainty, conversationOf} = await import('../src/conversation-ref.mjs');
  assert.deepEqual(walkKnownOptions("/opt/bin/claude --model m --append-system-prompt '--effort' --verbose --add-dir=/x"), {ok: true,
    harness: 'claude', options: [
      {at: 1, name: '--model', valueAt: 2, inline: false},
      {at: 3, name: '--append-system-prompt', valueAt: 4, inline: false},
      {at: 5, name: '--verbose', valueAt: null, inline: false},
      {at: 6, name: '--add-dir', valueAt: null, inline: true},
    ]});
  assert.deepEqual(walkKnownOptions('claude --model m --resume x'), {ok: false, word: '--resume', reason: 'unknown-option'});
  assert.deepEqual(walkKnownOptions('codex -p lite resume x'), {ok: false, word: 'resume', reason: 'bare-word'});
  assert.deepEqual(walkKnownOptions('omo --model m'), {ok: false, word: 'omo', reason: 'unknown-runner'});
  // 값 낱말이 없는 끝 옵션은 예전처럼 '새 대화로 확실함'이다(판정 불변).
  for (const [cmd, certainty] of [['claude --model m --effort low', 'new'], ['claude --model', 'new'], ['claude --model m hello', 'unknown'],
    ['claude --model m -- x', 'unknown'], ['claude --model m --resume x', 'resume'], ['codex -p lite --model m fork x', 'fork'],
    ['claude --verbose=1', 'unknown'], ['omo --model m', 'unknown'], ['agy --model m --dangerously-skip-permissions', 'new']])
    assert.equal(startConversationCertainty(cmd), certainty, cmd);
  assert.deepEqual(conversationOf('claude --model m --resume x'), {conversationMode: 'resume', conversationRef: 'x'});
});

// PR #362 검수 F2: 역할 말고 낱말이 더 있으면 역할 선택·세션 조회 전에 사용법 오류로 끝난다. 실제 명령줄 경로(cmdRestart)를 지난다.
test('명령줄: 여분 위치 인자는 세션 조회 전에 거절하고, 정상 꼴은 역할을 그대로 고른다', async () => {
  const {floor} = await import('../src/floor.mjs');
  const {parseFlags} = await import('../src/cli-basics.mjs');
  const {cmdRestart, RESTART_BOOLEANS} = await import('../src/commands/restart.mjs');
  const saved = {alive: floor.alive, exit: process.exit, error: console.error};
  const tryRestart = argv => {
    let entered = null;
    const messages = [];
    floor.alive = session => { entered = session; throw new Error('FAKE_SESSION_BOUNDARY'); };
    process.exit = code => { throw new Error(`EXIT ${code}`); };
    console.error = message => messages.push(String(message));
    try {
      const parsed = parseFlags(argv, {booleans: RESTART_BOOLEANS});
      assert.throws(() => cmdRestart(parsed.rest, parsed.flags), /EXIT/);
    } finally { floor.alive = saved.alive; process.exit = saved.exit; console.error = saved.error; }
    return {entered, messages: messages.join('\n')};
  };
  for (const argv of [['w', '--model-from-settings', 'x'], ['--model-from-settings', 'x', 'w'], ['a', 'b']]) {
    const result = tryRestart(argv);
    assert.equal(result.entered, null, argv.join(' '));
    assert.match(result.messages, /역할은 하나만 받는다/, argv.join(' '));
    assert.match(result.messages, /사용법: kadan restart/, argv.join(' '));
  }
  for (const argv of [['--model-from-settings', 'w'], ['w', '--model-from-settings'], ['w']])
    assert.equal(tryRestart(argv).entered, 'kadan-w', argv.join(' '));
});

// 격리 홈에 정지 훅 설정 파일을 만든다(파일이 남으므로 이 파일의 마지막 시험으로 둔다). 운영 홈은 이 파일이 있어
// 설정 명령에 `--settings <파일>`이 붙는다.
test('정지 훅 설정이 있는 홈: 설정 명령의 --settings가 한 번만 붙고, 옛 명령의 같은 인자는 남는 낱말이 아니다', () => {
  const hook = path.join(process.env.KADAN_HOME, 'stop-hook', 'claude-settings.json');
  fs.mkdirSync(path.dirname(hook), {recursive: true});
  fs.writeFileSync(hook, '{}');
  const withHook = cmd => cmd.replace(/^claude/, `claude --settings '${hook}'`);
  const f = fixture({cmd: withHook(OLD)});
  f.run();
  const start = f.entries.at(-1);
  const words = start.cmd.split(' ');
  assert.equal(words.filter(word => word === '--settings').length, 1);
  assert.equal(start.model, 'claude-sonnet-5-5'); assert.equal(start.previousEffort, 'low');
  assert.match(start.cmd, /--effort high /); assert.match(start.cmd, new RegExp(`--resume ${ID}$`));
  assert.equal(start.conversationMode, 'resume');
});

// 난이도 칸 PR 1: 어려운 일 작업자 세션의 시작 기록(difficulty: hard)은 restart가 이어 적는다.
const HARD = 'claude --model claude-opus-5-5 --effort max --dangerously-skip-permissions';
// 앞선 시험이 홈에 정지 훅 설정을 남기면 명령 앞에 --settings가 붙는다. 순서와 무관하게 비교하려고 떼어 본다.
const bare = cmd => cmd.replace(/ --settings '[^']*'/, '');
const hardRoles = () => ({worker: {runner: 'claude', model: 'claude-sonnet-5-5', effort: 'high'},
  'worker-hard': {runner: 'claude', model: 'claude-opus-5-5', effort: 'max'}});

test('난이도: 평소 restart는 앞 시작 기록의 difficulty를 새 시작 기록에 이어 적고, 없으면 칸을 만들지 않는다', () => {
  const hard = fixture({extra: {difficulty: 'hard'}});
  hard.run({});
  assert.equal(hard.entries.at(-1).difficulty, 'hard');
  const plain = fixture();
  plain.run({});
  assert.equal('difficulty' in plain.entries.at(-1), false);
});

test('난이도: --model-from-settings는 어려운 일 세션이면 worker-hard 값을, 보통 세션이면 worker 값을 쓴다', () => {
  const hard = fixture({extra: {difficulty: 'hard'}});
  const receipt = hard.run(OPTION, settingsOf(hardRoles()));
  const start = hard.entries.at(-1);
  assert.equal(bare(start.cmd), `${HARD} --resume ${ID}`);
  assert.equal(start.difficulty, 'hard'); assert.equal(receipt.modelFromSettings.model, 'claude-opus-5-5');
  assert.deepEqual(start.runnerChoice, {runner: 'claude', model: 'claude-opus-5-5', effort: 'max'});
  const plain = fixture();
  plain.run(OPTION, settingsOf(hardRoles()));
  assert.equal(bare(plain.entries.at(-1).cmd), `${NEW} --resume ${ID}`);
});

test('난이도: 어려운 일 자리가 비어 있으면 --model-from-settings는 작업자 값을 쓰고 difficulty는 이어 적는다', () => {
  const f = fixture({extra: {difficulty: 'hard'}});
  f.run(OPTION, settingsOf());
  assert.equal(bare(f.entries.at(-1).cmd), `${NEW} --resume ${ID}`);
  assert.equal(f.entries.at(-1).difficulty, 'hard');
});

test('난이도: 재시작한 어려운 일 세션은 다음 발령 검사를 예외 없이 통과한다', () => {
  const f = fixture({extra: {difficulty: 'hard'}});
  const settings = settingsOf(hardRoles());
  f.run(OPTION, settings);
  const identity = inspectCardSendIdentity({entries: f.entries, session: f.session, currentPid: '200'});
  const verdict = inspectDispatchRunnerGuard({home: f.home, role: f.role, session: f.session, profile: 'worker',
    phaseProfile: 'worker', identity, readSettingsFn: () => settings});
  // 어려운 일 자리와 값이 같고 대화 이어 열기 인자만 더 붙었다: 경고 없이 통과한다(KDN-TODO-428).
  assert.deepEqual(verdict, {result: 'pass'});
});

// 어려운 일 작업자 자리의 대체 후보로 띄운 세션(difficulty: hard + launchSource: fallback)도 작업자 폴백 세션과 같은 방식으로 다룬다.
const withFallback = fallback => ({...settingsOf(hardRoles()), presets: {B: {roles: hardRoles(), fallback}}});
const haiku = {runner: 'claude', model: 'claude-haiku-5-5', effort: 'low'};
const guardOf = (f, settings) => inspectDispatchRunnerGuard({home: f.home, role: f.role, session: f.session, profile: 'worker',
  phaseProfile: 'worker', identity: inspectCardSendIdentity({entries: f.entries, session: f.session, currentPid: '200'}),
  readSettingsFn: () => settings});

test('난이도 폴백: 평소 restart는 명령·difficulty를 그대로 잇고, 다음 발령은 어려운 일 폴백 경고로 통과한다(작업자 폴백 세션과 같은 모양)', () => {
  const hard = fixture({extra: {difficulty: 'hard', launchSource: 'fallback', fallbackIndex: 1}});
  const settings = withFallback({'worker-hard': [haiku]});
  hard.run({}, settings);
  const start = hard.entries.at(-1);
  assert.equal(start.difficulty, 'hard');
  assert.match(start.cmd, /--model claude-haiku-5-5/);
  const verdict = guardOf(hard, settings);
  assert.deepEqual([verdict.result, verdict.code], ['warn', 'fallback'], JSON.stringify(verdict));
  assert.match(verdict.warning, /어려운 일 작업자 자리 폴백 1번/);
  // 대조군: 작업자 폴백 세션도 같은 방식(difficulty 칸 없음, 작업자 폴백 경고).
  const plain = fixture({extra: {launchSource: 'fallback', fallbackIndex: 1}});
  const plainSettings = withFallback({worker: [haiku]});
  plain.run({}, plainSettings);
  assert.equal('difficulty' in plain.entries.at(-1), false);
  const plainVerdict = guardOf(plain, plainSettings);
  assert.deepEqual([plainVerdict.result, plainVerdict.code], ['warn', 'fallback']);
  assert.match(plainVerdict.warning, /worker 폴백 1번/);
});

test('난이도 폴백: --model-from-settings는 어려운 일 폴백 세션을 어려운 일 자리 1순위 값으로 바꾸고 difficulty를 잇는다', () => {
  const hard = fixture({extra: {difficulty: 'hard', launchSource: 'fallback', fallbackIndex: 1}});
  const settings = withFallback({'worker-hard': [haiku]});
  const receipt = hard.run(OPTION, settings);
  const start = hard.entries.at(-1);
  assert.equal(bare(start.cmd), `${HARD} --resume ${ID}`);
  assert.equal(start.difficulty, 'hard');
  assert.equal(receipt.modelFromSettings.model, 'claude-opus-5-5');
  assert.equal(receipt.modelFromSettings.previousModel, 'claude-haiku-5-5');
});

test('난이도 폴백: 보통 세션이 어려운 일 폴백 모델이면 발령은 거절된다(목록을 섞지 않는다)', () => {
  const plain = fixture();
  const settings = withFallback({'worker-hard': [haiku]});
  plain.run({}, settings);
  const verdict = guardOf(plain, settings);
  assert.deepEqual([verdict.result, verdict.code], ['reject', 'runner-or-model'], JSON.stringify(verdict));
});

// 기대값 표 E8(설계 13절 55e8198a-8): 슈퍼감독 자리는 machine 칸이 있으면 기계 공통에서 읽는다.
const superValue = {runner: 'claude', model: 'claude-sonnet-5-5', effort: 'high'};
const pinnedSuper = () => fixture({profile: 'super', extra: {launchSource: 'settings', presetSource: 'preset', settingsPreset: 'Old'}});

test('E8 machine 있는 파일: 프리셋 출처 칸이 남은 슈퍼감독도 그 프리셋이 없어진 뒤 기계 공통 값으로 다시 뜬다', () => {
  const f = pinnedSuper();
  const settings = registered({...settingsOf({}), machine: {roles: {super: superValue}}}, superValue);
  assert.equal(Object.hasOwn(settings.presets, 'Old'), false);
  const receipt = f.run(OPTION, settings);
  const start = f.entries.at(-1);
  assert.equal(bare(start.cmd), `${NEW} --resume ${ID}`);
  assert.equal(start.roleProfile, 'super');
  assert.equal(start.modelFromSettings, true);
  assert.deepEqual([start.settingsRevision, start.settingsPreset, start.settingsScope], [7, null, 'machine']);
  assert.equal('settingsPreset' in start, true, 'settingsPreset 칸은 null로 적힌다');
  // 기계 공통에서 읽은 재시작은 옛 프리셋 출처 칸을 잇지 않는다.
  assert.equal('presetSource' in start, false);
  assert.equal('presetWorkKey' in start, false);
  assert.deepEqual(start.runnerChoice, superValue);
  assert.deepEqual(receipt.modelFromSettings, {changed: true, model: 'claude-sonnet-5-5', effort: 'high',
    previousModel: 'claude-haiku-5-5', previousEffort: 'low', revision: 7, preset: null, scope: 'machine'});
  // 활성 프리셋에 남은 옛 슈퍼감독 값은 쓰지 않는다.
  const g = pinnedSuper();
  g.run(OPTION, registered({...settingsOf({super: {runner: 'claude', model: 'claude-opus-5-5', effort: 'low'}}), machine: {roles: {super: superValue}}}, superValue));
  assert.equal(bare(g.entries.at(-1).cmd), `${NEW} --resume ${ID}`);
});

test('E8 machine 있는 파일: 기계 공통에 슈퍼감독 값이 없으면 끄기 전에 "기계 공통" 꼴로 거절한다', () => {
  const f = pinnedSuper();
  assert.throws(() => f.run(OPTION, {...settingsOf({super: superValue}), machine: {roles: {}}}),
    /실행 모델 설정\(기계 공통\)에 super 역할 값이 없다/);
  assert.equal(f.stops(), 0);
});

test('E8 machine 없는 파일: 지정 프리셋이 없어진 슈퍼감독은 지금처럼 거절하고, 지정 프리셋이 있으면 지금처럼 그 값·칸으로 뜬다', () => {
  const f = pinnedSuper();
  assert.throws(() => f.run(OPTION, settingsOf({super: superValue})), /실행 모델 설정에 지정 프리셋\(Old\)이 없다/);
  assert.equal(f.stops(), 0);
  // 지정 프리셋이 있으면 지금처럼 그 프리셋 값·칸으로 뜬다(새 칸 없음).
  const g = pinnedSuper();
  const settings = registered({...settingsOf({}), presets: {B: {roles: {}}, Old: {roles: {super: superValue}}}}, superValue);
  const receipt = g.run(OPTION, settings);
  const start = g.entries.at(-1);
  assert.deepEqual([start.settingsPreset, start.presetSource], ['Old', 'preset']);
  assert.equal('settingsScope' in start, false);
  assert.deepEqual(receipt.modelFromSettings, {changed: true, model: 'claude-sonnet-5-5', effort: 'high',
    previousModel: 'claude-haiku-5-5', previousEffort: 'low', revision: 7, preset: 'Old'});
});

// 프리셋 분리 PR A: `--as`(띄울 때 직접 지정)로 뜬 세션의 재시작. 기대값 표 A13·A14.
const AS_CHOICE = {runner: 'claude', model: 'claude-haiku-5-5', effort: 'low'};
const AS_REVIEW_FOR = {role: 'wk', model: 'gpt-6-sol', family: 'gpt'};
const asExtra = (more = {}) => ({launchSource: 'override', overrideKind: 'as', runnerChoice: AS_CHOICE, settingsRevision: 5,
  overrideReason: '둘째 검수자', reviewFor: AS_REVIEW_FOR, ...more});
// 발령 검사의 --as 재검사는 등록 모델 목록을 본다.
const asSettingsOf = roles => {
  const settings = settingsOf(roles);
  settings.runners.claude.models = [{model: 'claude-haiku-5-5', efforts: ['low', 'high']}, {model: 'claude-sonnet-5-5', efforts: ['high']}];
  return settings;
};
const AS_CELLS = ['launchSource', 'overrideKind', 'runnerChoice', 'overrideReason', 'reviewFor', 'presetSource', 'settingsPreset', 'presetWorkKey'];
const pick = (entry, keys) => Object.fromEntries(keys.filter(key => key in entry).map(key => [key, entry[key]]));

test('A13 평소 restart는 --as 표시와 프리셋 출처 칸을 이어 적고, 다시 띄운 뒤에도(두 번째도) 발령이 as-choice 경고로 통과한다', () => {
  const settings = asSettingsOf();
  const f = fixture({extra: asExtra({presetSource: 'review-for', settingsPreset: 'P', presetWorkKey: 'repo/w1'})});
  f.run({}, settings);
  const start = f.entries.at(-1);
  assert.equal(bare(start.cmd), `${OLD} --resume ${ID}`);
  assert.deepEqual(pick(start, AS_CELLS), {launchSource: 'override', overrideKind: 'as', runnerChoice: AS_CHOICE, overrideReason: '둘째 검수자',
    reviewFor: AS_REVIEW_FOR, presetSource: 'review-for', settingsPreset: 'P', presetWorkKey: 'repo/w1'});
  assert.equal('modelFromSettings' in start, false);
  const verdict = guardOf(f, settings);
  assert.deepEqual([verdict.result, verdict.code], ['warn', 'as-choice'], JSON.stringify(verdict));
  // 이미 한 번 다시 띄운 세션(시작 기록에 restartOf, 명령에 resume 꼬리)을 또 다시 띄워도 같다.
  const again = fixture({cmd: `${OLD} --resume ${ID}`, extra: asExtra({restartOf: 'earlier', settingsPreset: 'Q'})});
  again.run({}, settings);
  const second = again.entries.at(-1);
  // 비교 작업자에 붙인 검수자는 presetSource 없이 settingsPreset만 있다. 그것도 잇는다.
  assert.deepEqual(pick(second, AS_CELLS), {launchSource: 'override', overrideKind: 'as', runnerChoice: AS_CHOICE, overrideReason: '둘째 검수자',
    reviewFor: AS_REVIEW_FOR, settingsPreset: 'Q'});
  assert.deepEqual([guardOf(again, settings).result, guardOf(again, settings).code], ['warn', 'as-choice']);
});

test('KDN-TODO-240-(5): --as가 아닌 세션의 평소 restart는 비교 군 정보만 잇고, --model-from-settings는 옛 값을 잇지 않는다', () => {
  const extra = {launchSource: 'settings', runnerChoice: AS_CHOICE, settingsPreset: 'B', reviewFor: AS_REVIEW_FOR, settingsCmd: NEW, compareMode: undefined};
  const kept = {launchSource: 'settings', runnerChoice: AS_CHOICE, reviewFor: AS_REVIEW_FOR, settingsPreset: 'B'};
  const f = fixture({extra});
  f.run({});
  assert.deepEqual(pick(f.entries.at(-1), [...AS_CELLS, 'settingsCmd']), kept);
  // 두 번째 재시작에서도 그대로다.
  const again = fixture({cmd: `${OLD} --resume ${ID}`, extra: {...extra, restartOf: 'earlier'}});
  again.run({});
  assert.deepEqual(pick(again.entries.at(-1), AS_CELLS), kept);
  // 설정값으로 바꾸는 재시작은 새 조합을 적고 옛 launchSource·검수 대상은 잇지 않는다(지금 동작).
  const swapped = fixture({extra});
  swapped.run(OPTION, asSettingsOf());
  assert.deepEqual(pick(swapped.entries.at(-1), [...AS_CELLS, 'modelFromSettings']),
    {runnerChoice: {runner: 'claude', model: 'claude-sonnet-5-5', effort: 'high'}, settingsPreset: 'B', modelFromSettings: true});
});

test('A14 restart --model-from-settings: --as 세션은 설정값으로 뜨고 --as 표시가 지워지며 결과에 직접 지정 해제가 실린다', async () => {
  const f = fixture({extra: asExtra()});
  const receipt = f.run(OPTION, asSettingsOf());
  const start = f.entries.at(-1);
  assert.equal(bare(start.cmd), `${NEW} --resume ${ID}`);
  assert.deepEqual(pick(start, [...AS_CELLS, 'modelFromSettings']), {runnerChoice: {runner: 'claude', model: 'claude-sonnet-5-5', effort: 'high'},
    settingsPreset: 'B', modelFromSettings: true});
  assert.equal(receipt.modelFromSettings.asCleared, true);
  // 설정값과 같은 모델이었어도(바뀐 것 없음) 설정값 세션이 되므로 표시는 지워진다.
  const same = fixture({cmd: NEW, extra: asExtra({runnerChoice: {runner: 'claude', model: 'claude-sonnet-5-5', effort: 'high'}})});
  const sameReceipt = same.run(OPTION, asSettingsOf());
  assert.equal('overrideKind' in same.entries.at(-1), false);
  assert.deepEqual([sameReceipt.modelFromSettings.changed, sameReceipt.modelFromSettings.asCleared], [false, true]);
  // --as가 아닌 세션의 결과에는 그 칸이 없다.
  assert.equal('asCleared' in fixture().run().modelFromSettings, false);
  // 사람이 읽는 결과 글.
  const {modelFromSettingsLine} = await import('../src/commands/restart.mjs');
  assert.match(modelFromSettingsLine(receipt.modelFromSettings), /^설정 반영: claude-haiku-5-5 · low → claude-sonnet-5-5 · high \(설정 revision 7, 프리셋 B\) — 직접 지정\(--as\) 해제$/);
  assert.match(modelFromSettingsLine(sameReceipt.modelFromSettings), /^설정과 같음: 바뀐 것 없음 — claude-sonnet-5-5 · high \(설정 revision 7, 프리셋 B\) — 직접 지정\(--as\) 해제$/);
  assert.equal(modelFromSettingsLine(fixture().run().modelFromSettings),
    '설정 반영: claude-haiku-5-5 · low → claude-sonnet-5-5 · high (설정 revision 7, 프리셋 B)');
});

// PR A 1라운드 수정(기대값 표 B2): --as 세션의 모델이 막혔거나 목록에서 빠졌으면 모델을 유지하는 재시작은 끄기 전에 거절한다.
test('B2 restart: --as 세션의 모델이 막혔거나 목록에서 빠졌으면 끄기 전에 거절하고 --model-from-settings를 안내한다', () => {
  const blocked = asSettingsOf(); blocked.blocked = [{model: 'claude-haiku-5-5', reason: '띄운 뒤 막음'}];
  const removed = asSettingsOf(); removed.runners.claude.models = removed.runners.claude.models.filter(m => m.model !== 'claude-haiku-5-5');
  for (const [name, settings, pattern] of [['막힘', blocked, /정책으로 막은 모델: claude-haiku-5-5/], ['목록에서 빠짐', removed, /고를 수 없는 모델: claude-haiku-5-5/]]) {
    const f = fixture({extra: asExtra()});
    assert.throws(() => f.run({}, settings), error => pattern.test(error.message)
      && /직접 지정\(--as\)/.test(error.message) && /kadan restart w --model-from-settings/.test(error.message), name);
    assert.equal(f.stops(), 0, name);
    // 안내대로 --model-from-settings를 쓰면 설정값으로 다시 뜬다.
    const receipt = f.run(OPTION, settings);
    assert.equal(receipt.modelFromSettings.asCleared, true, name);
    assert.equal('overrideKind' in f.entries.at(-1), false, name);
  }
  // 막히지 않았으면 지금처럼 다시 띄운다. --as가 아닌 세션은 모델이 막혀 있어도 지금처럼 다시 뜬다(재검사 대상이 아니다).
  const ok = fixture({extra: asExtra()});
  ok.run({}, asSettingsOf());
  assert.equal(ok.entries.at(-1).overrideKind, 'as');
  const plain = fixture();
  plain.run({}, blocked);
  assert.equal(plain.stops(), 2);
});

// PR A 2라운드 수정(기대값 표 C2): --model-from-settings는 설정값 모델이 막혔거나 목록에 없으면 끄기 전에 거절한다(--as 세션이든 아니든).
test('C2 restart --model-from-settings: 설정값 모델이 막혔거나 목록에 없으면 끄기 전에 거절하고 실행 모델 설정을 바꾸라고 안내한다', () => {
  const blocked = settingsOf(); blocked.blocked = [{model: 'claude-sonnet-5-5', reason: '정책'}];
  const unlisted = settingsOf(); unlisted.runners.claude.models = [];
  const reviewerOnly = settingsOf(); reviewerOnly.blocked = [{model: 'claude-sonnet-5-5', roles: ['reviewer'], reason: '검수자만'}];
  for (const [name, settings, pattern] of [['막힘', blocked, /정책으로 막은 모델/], ['목록에 없음', unlisted, /모델 목록에 없다/]]) {
    const f = fixture();
    assert.throws(() => f.run(OPTION, settings), error => /설정값 모델\(claude · claude-sonnet-5-5\)/.test(error.message) && pattern.test(error.message)
      && /실행 모델 설정을 바꾸세요/.test(error.message), name);
    assert.equal(f.stops(), 0, name);
  }
  // 다른 역할에만 막은 모델은 그대로 쓴다. 막히지 않았으면 지금처럼 다시 뜬다.
  const ok = fixture();
  ok.run(OPTION, reviewerOnly);
  assert.equal(ok.entries.at(-1).modelFromSettings, true);
});

test('C2 --as 세션: 설정값이 같은 막힌 모델이면 --model-from-settings도 거절하고, 모델 유지 재시작의 거절 안내도 설정을 바꾸라는 문구가 된다', () => {
  // 직접 지정 값도 설정값도 haiku이고, 띄운 뒤 haiku를 막았다.
  const settings = asSettingsOf({worker: AS_CHOICE});
  settings.blocked = [{model: 'claude-haiku-5-5', reason: '띄운 뒤 막음'}];
  const viaSettings = fixture({extra: asExtra()});
  assert.throws(() => viaSettings.run(OPTION, settings), /설정값 모델\(claude · claude-haiku-5-5\).*정책으로 막은 모델.*실행 모델 설정을 바꾸세요/);
  assert.equal(viaSettings.stops(), 0);
  const keep = fixture({extra: asExtra()});
  assert.throws(() => keep.run({}, settings), error => /직접 지정\(--as\)/.test(error.message) && /설정값 모델도 막혀 있습니다/.test(error.message)
    && /실행 모델 설정을 바꾸세요/.test(error.message) && !/--model-from-settings로 설정값으로 다시 띄우세요/.test(error.message));
  assert.equal(keep.stops(), 0);
  // 설정값이 멀쩡하면 지금처럼 --model-from-settings를 안내한다(B2).
  const other = asSettingsOf(); other.blocked = [{model: 'claude-haiku-5-5', reason: '띄운 뒤 막음'}];
  const hinted = fixture({extra: asExtra()});
  assert.throws(() => hinted.run({}, other), /kadan restart w --model-from-settings로 설정값으로 다시 띄우세요/);
});

// ── KDN-TODO-497: 시작 기록에 지정 프리셋이 없으면 지금 맡은 열린 업무의 고정 프리셋을 본다.
test('KDN-TODO-497 --model-from-settings: 맡은 열린 업무의 고정 프리셋, 서로 다르면 끄기 전 거절, 없으면 기본 프리셋', () => {
  const value = model => ({runner: 'claude', model, effort: 'high'});
  const settings = () => {
    const s = settingsOf({worker: value('claude-sonnet-5-5'), conductor: value('claude-sonnet-5-5')});
    s.presets.A = {roles: {worker: value('claude-opus-5-5'), conductor: value('claude-opus-5-5')}};
    return registered(s, value('claude-opus-5-5'));
  };
  const work = (id, preset, {status = 'open', role = 'w', owner = 'boss'} = {}) => ({
    work: {key: `r/${id}`, status, owner, ...(preset ? {preset} : {}), executions: [{key: `r/c-${id}`}]},
    card: {key: `r/c-${id}`, id: `c-${id}`, role, status: 'assigned'}});
  const go = (items, opts = {}) => {
    const f = fixture(opts);
    f.deps.assignments = () => { if (items === 'broken') throw new Error('업무 저장소 읽기 실패'); return {works: items.map(i => i.work), cards: items.map(i => i.card)}; };
    let error = null; try { f.run(OPTION, settings()); } catch (e) { error = e.message; }
    return {f, error, model: f.entries.at(-1).model, preset: f.entries.at(-1).settingsPreset};
  };
  const pick = r => [r.error, r.model, r.preset];
  assert.deepEqual(pick(go([work('one', 'A')])), [null, 'claude-opus-5-5', 'A'], '업무 1개 + 고정 프리셋');
  assert.deepEqual(pick(go([])), [null, 'claude-sonnet-5-5', 'B'], '맡은 업무 없음 → 기본');
  assert.deepEqual(pick(go([work('one')])), [null, 'claude-sonnet-5-5', 'B'], '고정 프리셋이 없는 업무 → 기본');
  assert.deepEqual(pick(go([work('x', 'A', {role: 'other'}), work('done', 'A', {status: 'done'}), work('hold', 'A', {status: 'hold'})])), [null, 'claude-sonnet-5-5', 'B'], '남의 업무·끝난 업무·보류 업무는 보지 않는다');
  assert.deepEqual(pick(go([work('one'), work('two')])), [null, 'claude-sonnet-5-5', 'B'], '모두 고정 없음 → 기본');
  assert.deepEqual(pick(go([work('one', 'A'), work('two', 'A')])), [null, 'claude-opus-5-5', 'A'], '여럿이어도 같은 프리셋');
  for (const [items, second] of [[[work('one', 'A'), work('two', 'B')], 'B'], [[work('one', 'A'), work('two')], '고정 없음']]) {
    const {f, error} = go(items);
    assert.match(error ?? '(거절 없음)', new RegExp(`프리셋이 서로 달라.*r/one → A.*r/two → ${second}`));
    assert.equal(f.stops(), 0, '끄기 전에 거절');
  }
  assert.match(go('broken').error ?? '(거절 없음)', /맡은 업무를 확인하지 못해/);
  // 시작 기록에 지정 프리셋이 있으면 업무를 보지 않는다.
  assert.deepEqual(pick(go('broken', {extra: {presetSource: 'preset', settingsPreset: 'A'}})), [null, 'claude-opus-5-5', 'A']);
  // 감독은 지금 그대로 기본 프리셋이다(업무를 읽지도 않는다).
  for (const items of [[work('own', 'A', {role: 'x', owner: 'w'})], 'broken'])
    assert.deepEqual(pick(go(items, {profile: 'conductor'})), [null, 'claude-sonnet-5-5', 'B']);
});
test('KDN-TODO-497 실제 업무·카드 저장소: 맡은 업무의 프리셋으로 다시 뜬 세션은 그 업무의 발령 검사를 통과한다', () => {
  const settings = registered(settingsOf(), {runner: 'claude', model: 'claude-opus-5-5', effort: 'high'});
  settings.presets.A = {roles: {worker: {runner: 'claude', model: 'claude-opus-5-5', effort: 'high'}}};
  const go = pinned => {
    const f = fixture(), repo = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-restart-model-repo-'));
    fs.writeFileSync(path.join(f.home, 'runner-settings.json'), JSON.stringify(settings));
    if (pinned) {
      workCommand(['create', 'pin/w'], {...workFields(repo), preset: 'A'}, {home: f.home, by: 'boss'});
      makeCard(f.home, repo, 'c1', 'w', 'implementation', 'pin/w');
    }
    f.run(OPTION, settings);
    return inspectDispatchRunnerGuard({home: f.home, role: f.role, session: f.session, profile: 'worker', phaseProfile: 'worker',
      identity: inspectCardSendIdentity({entries: f.entries, session: f.session, currentPid: '200'}),
      readSettingsFn: () => settings, workPreset: 'A', hasWork: true});
  };
  assert.equal(go(false).code, 'runner-or-model', '대조군: 업무를 모르면 기본 프리셋으로 떠서 그 업무의 발령이 거절된다');
  assert.equal(go(true).result, 'pass');
});
