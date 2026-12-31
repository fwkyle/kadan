// 살아 있는 역할에 `kadan start <역할>`을 다시 치면 명령이 없고 작업 폴더·시각이 다시 친 쪽의 것인 start가 원장 끝에 붙는다.
// 그 뒤에도 재시작·교대·로티 탭 복원·비서 복원·서버 손실 복원·복구 조사가 "띄운 기록"에서 명령·폴더를 읽고,
// 세대 대조는 "마지막 기록"으로 하는지 본다. 가짜 바닥·가짜 프로세스만 쓴다(실제 왕복은 relaunch-records-tmux.test.mjs).
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {restartRole} from '../src/restart.mjs';
import {Handover} from '../src/handover.mjs';
import {planRefresh, resolveFrom} from '../src/refresh-plan.mjs';
import {inspectRecovery, restoreRecovery, recoveryErrorKind} from '../src/recovery.mjs';
import {checkpointSecretary, inspectSecretaryCheckpoint, resumeSecretary, savedSecretaryCommand, startDigest} from '../src/secretary-resume.mjs';
import {prepareServerRestore, finishServerRestore, restoreCandidates} from '../src/server-restore.mjs';
import {launchServerRole, restoreStartDigest} from '../src/server-restore-runtime.mjs';
import {writeServerSessions} from '../src/server-sessions.mjs';
import {buildStartLedgerEntry} from '../src/cli-start-support.mjs';
import {reopenSource} from '../src/reopen.mjs';
import {commandWords} from '../src/ai-identity.mjs';
import {settingsWith} from './helpers/runner-table.mjs';
import {relaunchRecord} from './helpers/relaunch-record.mjs';
import {currentRottieWindow} from '../src/restore.mjs';
import {sessionOf} from '../src/session-ownership.mjs';

const ID = '0197aaaa-1111-4222-8333-444455556666';
const CLAUDE = 'claude --model claude-test --effort low --dangerously-skip-permissions';
const CODEX = 'codex --model test-model -c model_reasoning_effort="high" --dangerously-bypass-approvals-and-sandbox';
const tmp = name => fs.realpathSync(fs.mkdtempSync(path.join(process.env.KADAN_HOME, `relaunch-${name}-`)));
const digest = startDigest;

// ---- 1. 재시작 ----
function restartFixture({cmd = CLAUDE, extra = {}, role = 'w'} = {}) {
  const home = tmp('home'), userHome = tmp('user'), work = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-relaunch-work-')), other = tmp('other');
  const session = `kadan-${role}`;
  fs.mkdirSync(path.join(userHome, '.claude/sessions'), {recursive: true});
  fs.mkdirSync(path.join(userHome, '.claude/projects/-x'), {recursive: true});
  fs.writeFileSync(path.join(userHome, '.claude/sessions/150.json'), JSON.stringify({sessionId: ID, tmux: 'loc'}));
  fs.writeFileSync(path.join(userHome, `.claude/projects/-x/${ID}.jsonl`), '{}');
  const entries = [{kind: 'start', floor: 'tmux', role, session, cmd, cwd: work, panePid: '100', roleProfile: 'worker',
    by: 'boss', t: '2026-10-14T00:00:00Z', ...extra}];
  const calls = [];
  let pid = '100';
  const floor = {name: 'tmux', alive: () => true, pid: () => pid, stop: () => calls.push('stop'),
    create: options => { calls.push(options); pid = '200'; return {panePid: '200'}; }};
  const deps = {read: () => entries, record: e => entries.push({t: '2026-12-02T00:00:00Z', ...e}), pendingCards: () => [],
    closeWindow: () => ({}), openWindow: () => ({method: 'manual'}), paneInfo: () => ({panePid: '100', location: 'loc'}),
    processTree: () => [{pid: '100', ppid: '1', args: '-zsh'}, {pid: '150', ppid: '100', args: cmd}], openFiles: () => [],
    processStartedAt: () => 1000, readJson: f => JSON.parse(fs.readFileSync(f, 'utf8')), homeDir: userHome,
    beforeStop: () => calls.push('beforeStop')};
  const relaunch = (cwd = other) => entries.push(relaunchRecord(entries, session, {cwd}));
  const run = (flags = {}) => restartRole({home, role, session, flags, floor, settings: settingsWith(), deps});
  return {home, work, other, session, role, entries, calls, floor, deps, relaunch, run};
}

test('1 재시작: 다시 친 start가 여러 번 있어도 띄운 기록의 명령·폴더·시작 속성으로 뜨고 세대 연결은 마지막 기록이다', () => {
  for (const profile of ['worker', 'solo']) {
    const f = restartFixture({extra: {roleProfile: profile, ...(profile === 'worker'
      ? {difficulty: 'hard', presetSource: 'work', settingsPreset: 'C', presetWorkKey: 'r/w-1'} : {})}});
    f.relaunch(); f.relaunch(f.work); f.relaunch();
    const [launched, last] = [f.entries[0], f.entries.at(-1)];
    assert.equal(f.run().conversation, ID);
    const created = f.calls.find(c => typeof c === 'object');
    assert.equal(created.cwd, f.work);
    assert.equal(created.roleProfile, profile);
    assert.deepEqual(commandWords(created.cmd).slice(-2), ['--resume', ID]);
    const stop = f.entries.findLast(e => e.kind === 'stop'), start = f.entries.at(-1);
    assert.equal(start.cwd, f.work);
    assert.equal(start.roleProfile, profile);
    assert.equal(start.restartOf, digest(last), '세대 연결은 마지막 start 기록이다');
    assert.equal(stop.conversationStart, digest(launched), '대화가 속한 세대는 띄운 start다(kadan stop과 같은 뜻)');
    if (profile === 'worker') assert.deepEqual([start.difficulty, start.presetSource, start.settingsPreset, start.presetWorkKey],
      ['hard', 'work', 'C', 'r/w-1']);
  }
});

// 가장 흔한 꼴: 숨김으로 띄운 역할을 화면으로 보려고 다시 친다. 로티 탭은 다시 친 기록에만 있다.
test('1 재시작·복구: 로티 탭이 다시 친 기록에만 있어도 그 탭을 닫고, 그 탭으로 원래 명령·폴더를 찾는다', () => {
  const f = restartFixture({extra: {window: 'hidden'}});
  f.entries.push(relaunchRecord(f.entries, f.session, {cwd: f.other, window: 'rottie', rottieTerminalId: 'seen'}));
  const last = f.entries.at(-1), closed = [];
  const context = inspectRecovery({terminal: 'seen'}, {home: f.home, entries: f.entries, livePane: () => null});
  assert.deepEqual([context.cwd, context.model, context.startDigest], [f.work, 'claude-test', digest(last)]);
  f.deps.closeWindow = (entries, session) => { closed.push(currentRottieWindow(entries, session)?.rottieTerminalId); return {}; };
  f.run();
  assert.deepEqual(closed, ['seen']);
  assert.equal(f.calls.find(c => typeof c === 'object').cwd, f.work);
});

test('1 재시작: 끈 뒤 새 세션을 못 만들어도 kadan wake가 같은 대화를 찾는다', () => {
  const f = restartFixture();
  f.relaunch();
  f.floor.create = () => { throw new Error('시험: 만들기 실패'); };
  assert.throws(() => f.run(), /새 세션을 만들지 못했다/);
  const source = reopenSource(f.entries, f.session, f.role);
  assert.deepEqual([source.conversation, source.start], [ID, f.entries[0]]);
});

test('1 재시작: 직접 지정(--as)·추가 검수자 표시를 띄운 기록에서 잇고, 비교 모드 거절도 띄운 기록으로 판정한다', () => {
  const f = restartFixture({extra: {roleProfile: 'reviewer', extraReviewerIndex: 1, reviewFor: {role: 'maker'}}});
  f.relaunch(); f.run();
  assert.deepEqual([f.entries.at(-1).extraReviewerIndex, f.entries.at(-1).reviewFor], [1, {role: 'maker'}]);
  const g = restartFixture({extra: {compareMode: true}});
  g.relaunch();
  assert.throws(() => g.run({'model-from-settings': true}), /비교 모드/);
  // 막힌 --as 모델은 다시 친 뒤에도 끄기 전에 거절한다(다시 친 기록에는 직접 지정 표시가 없어 그냥 지나갈 수 있었다).
  const h = restartFixture({extra: {launchSource: 'override', overrideKind: 'as',
    runnerChoice: {runner: 'claude', model: 'claude-test', effort: 'low'}}});
  h.relaunch();
  assert.throws(() => h.run(), /직접 지정\(--as\) 값/);
  assert.deepEqual([g.calls, h.calls], [[], []]);
});

test('1 재시작: stop 뒤·PID가 바뀐 뒤의 명령 없는 start는 옛 세대 명령을 빌리지 않고 끄기 전에 거절한다', () => {
  for (const kind of ['stop', 'pid']) {
    const f = restartFixture();
    f.relaunch();
    const next = f.entries.pop();
    if (kind === 'stop') f.entries.push({kind: 'stop', role: f.role, session: f.session});
    else { next.panePid = '101'; f.floor.pid = () => '101'; }
    f.entries.push(next);
    assert.throws(() => f.run(), /등록 실행기·모델을 읽지 못했다/);
    assert.deepEqual(f.calls, []);
  }
});

test('1 재시작: 대화를 확인하는 사이 다시 친 start가 끼어들면 마지막 기록이 달라져 거절한다', () => {
  const f = restartFixture();
  const original = f.deps.readJson;
  let done = false;
  f.deps.readJson = file => { if (!done) { done = true; f.relaunch(); } return original(file); };
  assert.throws(() => f.run(), /세대가 바뀌었습니다/);
  assert.deepEqual(f.calls, []);
});

// ---- 1. 교대 ----
function handoverFixture({cmd = `claude --resume ${ID} --model claude-test`, profile = 'conductor', from = 'p-감독', to = 'p-감독-2'} = {}) {
  const home = tmp('handover'), work = tmp('work'), other = tmp('other');
  const hierarchy = path.join(home, 'parents.json'), context = path.join(home, 'context.md');
  fs.writeFileSync(hierarchy, JSON.stringify({[from]: '@user', 'p-작업자': from}));
  fs.writeFileSync(context, '승인 범위');
  const session = sessionOf(from), reads = [];
  const entries = [{kind: 'start', role: from, session, panePid: '10', floor: 'tmux', cmd, cwd: work, roleProfile: profile, t: '2026-10-14T00:00:00Z'},
    {kind: 'hierarchy-loaded', path: hierarchy, pid: 4242}];
  const live = new Map([[session, '10']]), started = [];
  const h = new Handover({readTable: () => new Map([[process.pid, {ppid: 1}]]), home, env: {KADAN_ROLE: '비서'}, readEntries: () => { reads.push(entries.length); return entries; },
    record: e => entries.push(e), sleep: () => {},
    floor: {name: 'tmux', alive: s => live.has(s), pid: s => live.get(s), stop: s => live.delete(s)}, send: () => {},
    start: (role, command, cwd, roleProfile) => { started.push({role, command, cwd, roleProfile}); live.set(`kadan-${role}`, '30');
      entries.push({kind: 'start', role, session: `kadan-${role}`, panePid: '30', cmd: command, cwd, roleProfile}); }});
  const begin = (extra = {}) => h.begin(from, {to, hierarchy, context, atBoundary: true, ...extra});
  const relaunch = () => entries.push(relaunchRecord(entries, session, {cwd: other}));
  const plan = () => planRefresh({argv: [from], flags: {'at-boundary': true, context}, commandName: 'refresh', deps: {home, entries,
    alive: s => live.has(s), livePid: s => live.get(s), watchAlive: () => true, watchPids: () => [4242]}}).plan;
  return {home, work, other, from, session, entries, live, started, reads, begin, relaunch, plan};
}

// 옛 단언(선임 명령 그대로)을 KDN-TODO-876으로 바꿨다: 직접 교대도 refresh처럼 대화 지정(--resume)만 떼고 나머지 명령을 잇는다.
test('1 교대(swap): 다시 친 뒤에도 후임은 선임을 띄운 명령(대화 지정만 뗌)·폴더·프로필로 뜨고 선임 PID는 마지막 기록이다', () => {
  for (const profile of ['conductor', 'solo']) {
    const f = handoverFixture({profile});
    f.relaunch();
    const state = f.begin();
    assert.deepEqual(f.started, [{role: 'p-감독-2', command: 'claude --model claude-test', cwd: f.work, roleProfile: profile}]);
    assert.equal(state.oldPid, '10');
  }
});

test('1 교대(swap): stop·PID 변경 너머의 옛 명령은 빌리지 않고, --cmd를 직접 주면 지금처럼 된다', () => {
  for (const kind of ['stop', 'pid']) {
    const f = handoverFixture();
    f.relaunch();
    const next = f.entries.pop();
    if (kind === 'stop') f.entries.push({kind: 'stop', role: f.from, session: f.session});
    else { next.panePid = '11'; f.live.set(f.session, '11'); }
    f.entries.push(next);
    assert.throws(() => f.begin(), /--cmd 필요/);
    assert.equal(f.begin({cmd: 'codex --model x'}).cwd, f.other, '명령 없는 세대의 폴더는 그 기록 값 그대로다');
  }
});

test('1 교대(refresh): 이어 연 선임(take 출신)을 다시 친 뒤에도 후임 명령에서 대화 지정이 떨어진다', () => {
  for (const [cmd, want] of [[`claude --resume ${ID} --model claude-test`, 'claude --model claude-test'],
    [`claude --resume ${ID} --fork-session --model claude-test`, 'claude --model claude-test'],
    [`codex --model test-model resume ${ID}`, 'codex --model test-model']]) {
    const f = handoverFixture({cmd});
    f.relaunch(); f.relaunch();
    const plan = f.plan();
    assert.equal(plan.previousCmd, cmd);
    assert.equal(plan.freshCmd, want);
    assert.equal(plan.roleProfile, 'conductor');
    f.begin({cmd: plan.freshCmd});
    assert.equal(f.started[0].command, want);
    assert.equal(f.started[0].cwd, f.work);
  }
  // stop 너머의 옛 명령은 선임 명령으로 보이지 않는다.
  const g = handoverFixture();
  g.entries.push({kind: 'stop', role: g.from, session: g.session}, relaunchRecord(g.entries, g.session, {cwd: g.other}));
  assert.equal(resolveFrom({argv: [g.from], home: g.home, entries: g.entries, alive: () => true}).previousCmd, undefined);
});

test('1 교대: 선임 판정은 원장을 한 번만 읽어 같은 시점의 기록으로 한다(후임을 띄운 뒤 확인만 다시 읽는다)', () => {
  // 이 PR 전 일반 begin은 4번(선임·후임·미완료 카드·띄운 뒤), 옛 이름 슈퍼감독은 5번 읽었다.
  for (const names of [{}, {from: 'qa.app-슈퍼감독', to: 'qa-app-슈퍼감독-2', profile: 'super'}]) {
    const f = handoverFixture(names);
    f.relaunch();
    f.begin();
    assert.equal(f.reads.length, 2, `${f.from}: ${f.reads.length}번`);
    assert.ok(f.reads[1] > f.reads[0], '마지막 읽기는 후임의 시작 기록을 본다');
  }
});

test('1 교대: 정규화하지 않은 옛 이름 슈퍼감독도 다시 친 뒤 원래 명령·폴더로 swap·refresh한다', () => {
  const f = handoverFixture({from: 'qa.app-슈퍼감독', to: 'qa-app-슈퍼감독-2', profile: 'super'});
  f.relaunch(); f.relaunch();
  assert.deepEqual([f.session, f.entries.at(-1).role], ['kadan-qa-app-슈퍼감독', 'qa.app-슈퍼감독']);
  for (const name of ['qa.app-슈퍼감독', 'qa-app-슈퍼감독']) {
    const found = resolveFrom({argv: [name], home: f.home, entries: f.entries, alive: s => f.live.has(s)});
    assert.deepEqual([found.from, found.previousCmd, found.roleProfile], ['qa.app-슈퍼감독', f.entries[0].cmd, 'super'], name);
  }
  const plan = f.plan();
  assert.deepEqual([plan.from, plan.to, plan.freshCmd], ['qa.app-슈퍼감독', 'qa-app-슈퍼감독-2', 'claude --model claude-test']);
  const state = f.begin({cmd: plan.freshCmd});
  assert.deepEqual(f.started, [{role: 'qa-app-슈퍼감독-2', command: plan.freshCmd, cwd: f.work, roleProfile: 'super'}]);
  assert.equal(state.oldPid, '10');
  // 끈 뒤의 명령 없는 시작은 옛 이름이어도 옛 세대의 명령을 빌리지 않는다.
  const g = handoverFixture({from: 'qa.app-슈퍼감독', to: 'qa-app-슈퍼감독-2', profile: 'super'});
  g.entries.push({kind: 'stop', role: g.from, session: g.session}, relaunchRecord(g.entries, g.session, {cwd: g.other}));
  assert.throws(() => g.begin(), /--cmd 필요/);
});

// ---- 1. 로티 탭 복원(recovery) ----
function recoveryFixture({role = 'w', cmd = 'claude --model claude-test --effort high', extra = {}} = {}) {
  const home = tmp('recovery'), work = tmp('work'), other = tmp('other'), session = `kadan-${role}`;
  const entries = [{kind: 'start', floor: 'tmux', role, session, t: '2026-10-14T00:00:00Z', cwd: work, cmd, panePid: '20',
    roleProfile: 'worker', by: 'lead', rottieTerminalId: 'old', ...extra}];
  let pane = {pid: '20', dead: false, created: '1'}, next = 30, tabs = 0;
  const created = [];
  const deps = {home, entries, read: () => entries, livePane: () => pane, warn: () => {},
    create: options => { created.push(options); const pid = String(next++); pane = {pid, dead: false, created: pid}; return {panePid: pid}; },
    record: e => entries.push({...e, t: '2026-12-02T00:00:00Z'}),
    spawn: () => ({status: 0, stdout: JSON.stringify({ok: true, result: {terminal: {id: `new-${++tabs}`}}})})};
  const relaunch = () => entries.push(relaunchRecord(entries, session, {cwd: other, window: 'rottie',
    rottieTerminalId: entries.findLast(e => e.rottieTerminalId).rottieTerminalId}));
  const inspect = (terminal, more = {}) => inspectRecovery({terminal, cwd: work, ...more}, deps);
  const restore = (context, command) => { pane = null;
    return restoreRecovery({context: JSON.stringify(context), command, 'rottie-bin': '/fixture/rottie'}, deps); };
  return {home, work, other, session, entries, created, deps, relaunch, inspect, restore, setPane: v => { pane = v; }};
}

test('1 복구 조회·복원: 다른 폴더에서 다시 친 뒤에도 원래 폴더·모델·강도로 답하고 같은 속성으로 복원한다', () => {
  for (const profile of ['worker', 'solo']) {
    const f = recoveryFixture({extra: {roleProfile: profile, difficulty: 'hard'}});
    f.relaunch();
    const last = f.entries.at(-1);
    const context = f.inspect('old', {'pane-pid': '20', session: f.session});
    assert.deepEqual([context.cwd, context.model, context.effort, context.panePid], [f.work, 'claude-test', 'high', '20']);
    assert.equal(context.startDigest, digest(last), '세대 대조 지문은 마지막 기록이다');
    f.restore(context, `claude --resume ${ID} --model claude-test --effort high`);
    const start = f.entries.findLast(e => e.kind === 'start');
    assert.deepEqual([f.created[0].cwd, f.created[0].roleProfile, start.cwd, start.roleProfile, start.difficulty, start.by],
      [f.work, profile, f.work, profile, 'hard', 'lead']);
  }
});

test('1 복구: 잘못된 실행 파일·명령은 원장을 읽기 전에 거절한다', () => {
  for (const role of ['w', '비서']) {
    const f = recoveryFixture({role});
    const context = JSON.stringify(f.inspect('old')), read = () => assert.fail('원장을 읽었다');
    const good = {context, command: `claude --resume ${ID} --model claude-test --effort high`, 'rottie-bin': '/fixture/rottie'};
    for (const bad of [{'rottie-bin': 'rottie'}, {command: ' '}, {command: undefined}]) {
      assert.throws(() => restoreRecovery({...good, ...bad}, {...f.deps, read}), /정확한 대화 복원 명령과 Rottie 실행 파일/, role);
    }
  }
});

test('1 복구: 강도를 잃은 복원 세대도 다시 친 기록을 가리키는 지문으로 원본 강도를 찾는다', () => {
  const f = recoveryFixture();
  f.relaunch();
  const source = digest(f.entries.at(-1));
  // 강도 옵션이 빠진 옛 복원 기록: recoverySource가 다시 친 기록(명령 없음·다른 폴더)을 가리킨다.
  f.entries.push({...f.entries[0], t: '2026-12-02T00:00:00Z', cmd: `claude --resume ${ID} --model claude-test`, panePid: '21',
    rottieTerminalId: 'next', restoredFrom: 'gone', recoverySource: source});
  assert.equal(f.inspect('next').effort, 'high');
});

test('1 복구: 강도 없는 역할을 다시 친 뒤 복원해도 새 세대 조회가 거절되지 않는다', () => {
  const f = recoveryFixture({cmd: 'claude --model claude-test'});
  f.relaunch();
  const receipt = f.restore(f.inspect('old'), `claude --resume ${ID} --model claude-test`);
  assert.equal(receipt.context.cwd, f.work);
  f.relaunch();
  assert.equal(f.inspect('new-1').cwd, f.work);
});

test('1 복구: 조회 뒤 다시 친 start가 끼면 마지막 기록이 달라져 옛 복원 정보를 받지 않고, stop·PID 변경 너머는 빌리지 않는다', () => {
  const f = recoveryFixture();
  const stale = f.inspect('old');
  f.relaunch();
  assert.throws(() => f.restore(stale, `claude --resume ${ID} --model claude-test --effort high`), /교체되거나/);
  assert.equal(f.created.length, 0);
  for (const kind of ['stop', 'pid']) {
    const g = recoveryFixture();
    g.relaunch();
    const next = g.entries.pop();
    if (kind === 'stop') g.entries.push({kind: 'stop', session: g.session}); else next.panePid = '21';
    g.entries.push(next);
    g.setPane({pid: next.panePid, dead: false, created: '1'});
    const context = inspectRecovery({terminal: 'old'}, g.deps);
    assert.deepEqual([context.cwd, context.model, context.effort], [g.other, undefined, undefined]);
    assert.throws(() => g.inspect('old'), error => recoveryErrorKind(error) === 'refused' && /작업 폴더가 다릅니다/.test(error.message));
  }
});

// ---- 2. 비서 ----
function secretaryFixture({kind = 'codex'} = {}) {
  const home = tmp('secretary'), userHome = tmp('user'), other = tmp('other'), session = 'kadan-비서';
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-relaunch-secretary-')));
  const transcript = path.join(home, 'rollout-exact.jsonl');
  fs.writeFileSync(transcript, JSON.stringify({type: 'session_meta', payload: {id: ID, cwd: work}}) + '\n');
  fs.mkdirSync(path.join(userHome, '.claude/sessions'), {recursive: true});
  fs.mkdirSync(path.join(userHome, '.claude/projects/-x'), {recursive: true});
  fs.writeFileSync(path.join(userHome, '.claude/sessions/25.json'), JSON.stringify({sessionId: ID}));
  fs.writeFileSync(path.join(userHome, `.claude/projects/-x/${ID}.jsonl`), '{}');
  const cmd = kind === 'codex' ? CODEX : CLAUDE;
  const entries = [{kind: 'start', floor: 'tmux', role: '비서', session, panePid: '20', cwd: work, roleProfile: 'secretary',
    rottieTerminalId: 'old', cmd, by: '사람', t: '2026-10-14T00:00:00Z'}];
  let pane = {pid: '20', dead: false, created: '1'}, next = 30, tabs = 0;
  const created = [];
  const floor = {name: 'tmux', alive: () => Boolean(pane), pid: () => pane?.pid, stop: () => { pane = null; },
    create: options => { created.push(options); const pid = String(next++); pane = {pid, dead: false, created: pid}; return {panePid: pid}; }};
  const settings = settingsWith();
  const lookup = {paneInfo: () => ({panePid: pane?.pid, location: 'loc'}), openFiles: () => [], processStartedAt: () => 1000,
    processTree: () => [{pid: pane?.pid, ppid: '1', args: '-zsh'}, {pid: '25', ppid: pane?.pid, args: entries.findLast(e => e.cmd).cmd}],
    readJson: f => JSON.parse(fs.readFileSync(f, 'utf8')), homeDir: userHome};
  const deps = {home, floor, read: () => entries, record: e => entries.push({t: '2026-12-02T00:00:00Z', ...e}), lookup,
    readSettings: () => settings, findTranscript: () => transcript, startNew: () => assert.fail('새 비서를 만들었다')};
  const restartDeps = {...lookup, read: deps.read, record: deps.record, readSettings: deps.readSettings, findTranscript: deps.findTranscript,
    pendingCards: () => [], closeWindow: () => ({}), openWindow: () => ({method: 'manual'}), beforeStop: () => {}};
  const recoveryDeps = {home, entries, read: deps.read, record: deps.record, livePane: () => pane, create: floor.create, warn: () => {},
    secretaryConversation: () => ID,
    spawn: () => ({status: 0, stdout: JSON.stringify({ok: true, result: {terminal: {id: `new-${++tabs}`}}})})};
  const saved = () => JSON.parse(fs.readFileSync(path.join(home, 'secretary-resume.json'), 'utf8'));
  const doctor = () => inspectSecretaryCheckpoint({home, entries, readSettings: deps.readSettings});
  const relaunch = () => { const tab = entries.findLast(e => e.rottieTerminalId)?.rottieTerminalId;
    entries.push(relaunchRecord(entries, session, {cwd: other, window: 'rottie', rottieTerminalId: tab})); };
  const resumeCommand = kind === 'codex' ? `codex resume ${ID} --model test-model` : `claude --resume ${ID} --model claude-test --effort low`;
  return {home, work, session, entries, created, floor, deps, restartDeps, recoveryDeps, saved, doctor, relaunch, resumeCommand, settings,
    die: () => { pane = null; }};
}

for (const kind of ['codex', 'claude']) {
  test(`2 비서(${kind}): 다시 친 뒤에도 복원 정보를 갱신하고 doctor가 ok이며, 종료 뒤 같은 대화로 복원한다`, () => {
    const f = secretaryFixture({kind});
    checkpointSecretary(f.deps);
    f.relaunch();
    assert.equal(f.doctor().kind, 'ok', '다시 치기 전에 저장한 복원 정보가 그대로 유효하다');
    const checkpoint = checkpointSecretary(f.deps);
    assert.deepEqual([checkpoint?.cwd, checkpoint?.conversation, checkpoint?.startDigest], [f.work, ID, digest(f.entries[0])]);
    assert.equal(f.doctor().kind, 'ok');
    f.die();
    assert.equal(resumeSecretary(f.deps), 'restored');
    assert.equal(f.created[0].cwd, f.work);
    assert.equal(f.saved().startDigest, digest(f.entries.at(-1)));
    // 복원된 비서를 또 다시 쳐도 같다.
    f.relaunch(); f.relaunch();
    assert.equal(f.doctor().kind, 'ok');
    f.die();
    assert.equal(resumeSecretary(f.deps), 'restored');
    assert.equal(f.created.length, 2);
  });

  test(`2 비서(${kind}): 다시 친 뒤 kadan restart 비서가 같은 대화·폴더로 뜬다`, () => {
    const f = secretaryFixture({kind});
    f.relaunch();
    const last = f.entries.at(-1);
    const receipt = restartRole({home: f.home, role: '비서', session: f.session, flags: {}, floor: f.floor, settings: f.settings, deps: f.restartDeps});
    assert.equal(receipt.conversation, ID);
    assert.equal(f.created[0].cwd, f.work);
    assert.equal(f.entries.at(-1).restartOf, digest(last));
  });

  test(`2 비서(${kind}): 다시 친 뒤 로티 탭 복원이 저장된 복원 정보를 쓰고 새 세대로 넘긴다`, () => {
    const f = secretaryFixture({kind});
    checkpointSecretary(f.deps);
    f.relaunch();
    const context = inspectRecovery({terminal: 'old'}, f.recoveryDeps);
    assert.equal(context.cwd, f.work);
    const expected = kind === 'codex' && savedSecretaryCommand(f.home, {...context, startDigest: digest(f.entries[0])}, f.resumeCommand);
    f.die();
    restoreRecovery({context: JSON.stringify(context), command: f.resumeCommand, 'rottie-bin': '/fixture/rottie'}, f.recoveryDeps);
    // codex는 저장된 복원 정보의 명령 그대로 뜬다. 일반 역할의 옵션 잇기(optionCarry)로 메운 것이 아니다.
    if (kind === 'codex') {
      assert.equal(f.created[0].cmd, expected);
      assert.equal('optionCarry' in f.entries.findLast(e => e.kind === 'start'), false);
    }
    assert.equal(f.created[0].cwd, f.work);
    assert.equal(f.saved().startDigest, digest(f.entries.findLast(e => e.kind === 'start')));
    assert.equal(f.doctor().kind, 'ok');
  });

  test(`2 비서(${kind}): 자동 재개된 비서가 탭 연결 전에 사라져도 로티 복원이 복원 정보를 새 세대로 넘긴다`, () => {
    for (const when of ['none', 'before', 'after', 'both']) {
      const f = secretaryFixture({kind});
      checkpointSecretary(f.deps);
      if (when === 'before' || when === 'both') f.relaunch();
      const context = inspectRecovery({terminal: 'old'}, f.recoveryDeps);
      f.die();
      assert.equal(resumeSecretary(f.deps), 'restored');
      if (when === 'after' || when === 'both') f.relaunch();
      f.die();
      const receipt = restoreRecovery({context: JSON.stringify(context), command: f.resumeCommand, 'rottie-bin': '/fixture/rottie'}, f.recoveryDeps);
      assert.equal(receipt.context.panePid, '31', when);
      assert.equal(f.saved().startDigest, digest(f.entries.findLast(e => e.kind === 'start')), when);
      assert.equal(f.doctor().kind, 'ok', when);
      f.die();
      assert.equal(resumeSecretary(f.deps), 'restored', `${when}: 다음 자동 재개도 된다`);
      assert.equal(f.created.length, 3, when);
    }
  });

  test(`2 비서(${kind}): 자동 재개 앞뒤로 다시 친 기록이 있어도 로티가 같은 비서에 붙는다`, () => {
    for (const when of ['before', 'after', 'both']) {
      const f = secretaryFixture({kind});
      checkpointSecretary(f.deps);
      if (when !== 'after') f.relaunch();
      const context = inspectRecovery({terminal: 'old'}, f.recoveryDeps);
      f.die();
      resumeSecretary(f.deps);
      if (when !== 'before') f.relaunch();
      const receipt = restoreRecovery({context: JSON.stringify(context), command: f.resumeCommand, 'rottie-bin': '/fixture/rottie'}, f.recoveryDeps);
      assert.equal(receipt.context.panePid, '30', when);
      assert.equal(f.created.length, 1, '비서는 하나뿐이다');
    }
  });
}

test('2 비서: stop·PID 변경 뒤의 명령 없는 start는 옛 세대로 복원하지 않고 doctor는 대상 아님으로 본다', () => {
  for (const kind of ['stop', 'pid']) {
    const f = secretaryFixture();
    checkpointSecretary(f.deps);
    f.relaunch();
    const next = f.entries.pop();
    if (kind === 'stop') f.entries.push({kind: 'stop', role: '비서', session: f.session}); else next.panePid = '21';
    f.entries.push(next);
    assert.equal(f.doctor().kind, 'unsupported');
    assert.equal(checkpointSecretary(f.deps), null);
    f.die();
    assert.throws(() => resumeSecretary(f.deps), /현재 역할 기록이 다릅니다/);
    assert.equal(f.created.length, 0);
  }
});

// ---- 3. 서버 손실 복원 ----
const RESTORE_ID = '0197dddd-1111-4222-8333-444455556666';
const NOW = Date.parse('2026-12-10T00:00:00Z');
function serverFixture(starts) {
  const home = tmp('server'), work = tmp('repo'), other = tmp('other'), projectsDir = tmp('projects');
  const entries = starts.map(({role, ...extra}, i) => ({kind: 'start', t: new Date(NOW - 600_000).toISOString(), role, session: `kadan-${role}`,
    floor: 'tmux', roleProfile: 'conductor', cwd: work, panePid: String(10 + i), ...extra}));
  writeServerSessions(home, entries.map(e => e.session), NOW - 1000);
  const relaunch = (session, more = {}) => entries.push(relaunchRecord(entries, session, {cwd: other, t: new Date(NOW - 60_000).toISOString(), ...more}));
  const loss = {};
  const prepare = () => prepareServerRestore({home, now: NOW, id: RESTORE_ID, projectsDir, read: () => entries, hierarchy: () => ({}),
    bootTime: () => NOW - 3600_000, loss});
  const records = [], started = [];
  const finish = startRole => finishServerRestore(prepare(), {startRole: startRole ?? (item => { started.push(item); return {hidden: true}; }),
    send: () => {}, notify: () => {}, record: e => records.push(e)});
  return {home, work, other, projectsDir, entries, relaunch, prepare, finish, started, records, loss};
}
const CLAUDE_LEAD = {role: 'c-감독', cmd: `claude --resume ${ID} --model claude-test`};
const CODEX_LEAD = {role: 'x-감독', cmd: `codex resume ${ID} --model test-model`};

test('3 서버 복원: claude·codex 감독을 다른 폴더에서 다시 쳐도 띄운 명령·폴더로 자동 복원한다', () => {
  const f = serverFixture([CLAUDE_LEAD, CODEX_LEAD]);
  for (const session of ['kadan-c-감독', 'kadan-x-감독', 'kadan-c-감독']) f.relaunch(session);
  const event = f.finish();
  assert.deepEqual(event.results.map(r => [r.role, r.result]), [['c-감독', 'started'], ['x-감독', 'started']]);
  assert.deepEqual(f.started.map(item => [item.command, item.start.cwd]),
    [[`claude --resume ${ID} --model claude-test`, f.work], [`codex resume ${ID} --model test-model`, f.work]]);
  assert.deepEqual(f.loss.supervisorSessions, ['kadan-c-감독', 'kadan-x-감독']);
});

test('3 서버 복원: 대화 ID 없는 claude 감독은 띄운 기록의 폴더·시작 시각으로 대화 파일을 찾는다', () => {
  const f = serverFixture([{role: 'c-감독', cmd: 'claude --model claude-test'}]);
  f.relaunch('kadan-c-감독');
  const dir = path.join(f.projectsDir, f.work.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(dir, {recursive: true});
  const file = path.join(dir, `${ID}.jsonl`);
  fs.writeFileSync(file, '수신 역할: c-감독; 안내');
  fs.utimesSync(file, (NOW - 300_000) / 1000, (NOW - 300_000) / 1000); // 다시 친 시각보다 앞, 띄운 시각보다 뒤
  f.finish();
  assert.equal(f.started[0]?.command, `claude --resume ${ID} --model claude-test`);
});

test('3 서버 복원: 시작이 실패했을 때의 수동 안내에도 띄운 명령과 원래 폴더가 나온다', () => {
  const f = serverFixture([CLAUDE_LEAD, CODEX_LEAD]);
  f.relaunch('kadan-c-감독'); f.relaunch('kadan-x-감독');
  const event = f.finish(() => { throw new Error('시험: 시작 실패'); });
  for (const [i, lead] of [CLAUDE_LEAD, CODEX_LEAD].entries()) {
    assert.ok(event.results[i].manual.includes(`cd '${f.work}' && kadan start '${lead.role}'`), event.results[i].manual);
    assert.ok(event.results[i].manual.includes(ID));
  }
});

test('3 서버 복원: 시작 직전 세대 대조와 연결 지문은 마지막 기록이고, 그 사이 다시 치면 거절한다', () => {
  const run = changed => {
    const f = serverFixture([CLAUDE_LEAD]);
    f.relaunch('kadan-c-감독');
    const [item] = f.prepare().items, last = f.entries.at(-1);
    if (changed) f.relaunch('kadan-c-감독', {t: new Date(NOW - 500).toISOString()});
    let cwd;
    const launch = () => launchServerRole({home: f.home, item, id: RESTORE_ID, read: () => f.entries, window: () => null,
      run: (_node, _args, options) => { cwd = options.cwd;
        f.entries.push(buildStartLedgerEntry({floorName: 'tmux', role: item.role, session: item.session, evidence: {panePid: '99'},
          window: 'hidden', cmd: item.command, cwd, env: options.env}));
        return {status: 0}; }});
    return {f, launch, last, cwd: () => cwd};
  };
  const ok = run(false);
  assert.deepEqual(ok.launch(), {hidden: true});
  assert.equal(ok.cwd(), ok.f.work);
  assert.equal(ok.f.entries.at(-1).serverRestoreOf, restoreStartDigest(ok.last));
  assert.throws(run(true).launch, /역할 상태 변경/);
});

test('3 서버 복원: stop·PID 변경 너머의 옛 명령은 빌리지 않고, 다시 친 자유 세션(solo)은 감독으로 복원하지 않는다', () => {
  for (const kind of ['stop', 'pid']) {
    const f = serverFixture([CLAUDE_LEAD]);
    if (kind === 'stop') f.entries.push({kind: 'stop', role: 'c-감독', session: 'kadan-c-감독', t: new Date(NOW - 120_000).toISOString()});
    f.relaunch('kadan-c-감독');
    if (kind === 'pid') f.entries.at(-1).panePid = '99';
    const event = f.finish();
    assert.deepEqual([event.results[0].result, f.started.length], ['skipped', 0], kind);
    assert.equal(event.results[0].manual.includes(ID), false, '옛 세대의 대화를 안내하지 않는다');
    assert.deepEqual(f.loss.supervisorSessions, ['kadan-c-감독']);
  }
  // 관찰 뒤에 끈 감독은 복원하지 않지만 직전 생존 목록에는 남는다(기존 규칙 그대로).
  const late = serverFixture([CLAUDE_LEAD, CODEX_LEAD]);
  late.relaunch('kadan-c-감독');
  late.entries.push({kind: 'stop', role: 'c-감독', session: 'kadan-c-감독', t: new Date(NOW - 500).toISOString()});
  late.finish();
  assert.deepEqual(late.started.map(item => item.role), ['x-감독']);
  assert.deepEqual(late.loss.supervisorSessions, ['kadan-c-감독', 'kadan-x-감독']);
  const s = serverFixture([{...CLAUDE_LEAD, role: '자유', roleProfile: 'solo'}]);
  s.relaunch('kadan-자유');
  assert.deepEqual(restoreCandidates(s.entries, {자유: '@user'}, {sessions: ['kadan-자유'], observedAt: new Date(NOW - 1000).toISOString()}), []);
});

// ---- 4. 복구 조사 스크립트 ----
test('4 복구 조사: 다시 친 역할은 띄운 명령·폴더로 복구 줄을 내고, stop·PID 변경 너머는 빌리지 않는다', () => {
  const root = tmp('script'), home = path.join(root, 'home'), kadan = path.join(root, 'kadan'), bin = path.join(root, 'bin');
  const work = path.join(root, 'work'), other = path.join(root, 'other');
  for (const dir of [path.join(home, '.codex/sessions'), kadan, bin, work, other]) fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(bin, 'tmux'), '#!/bin/sh\nexit 1\n', {mode: 0o700});
  // 대화 ID가 명령에 없는 역할은 띄운 시각·폴더로 대화 파일을 찾는다.
  const NEW = '0197cccc-1111-4222-8333-444455556666';
  fs.writeFileSync(path.join(home, '.codex/sessions/a.jsonl'),
    JSON.stringify({type: 'session_meta', payload: {id: NEW, cwd: work, timestamp: '2026-12-01T00:00:05Z'}}) + '\n');
  const start = (role, cmd) => ({t: '2026-12-01T00:00:00Z', kind: 'start', floor: 'tmux', role, session: `kadan-${role}`, cmd, cwd: work, panePid: '1'});
  const entries = [];
  const again = (role, panePid = '1') => entries.push({...relaunchRecord(entries, `kadan-${role}`, {cwd: other, t: '2026-12-03T00:00:00Z'}), panePid});
  entries.push(start('이어연역할', `codex resume ${ID} --model test-model`)); again('이어연역할'); again('이어연역할');
  entries.push(start('새역할', 'codex --model test-model')); again('새역할');
  entries.push(start('끈역할', `codex resume ${ID} --model test-model`),
    {t: '2026-12-02T00:00:00Z', kind: 'stop', role: '끈역할', session: 'kadan-끈역할'}); again('끈역할');
  entries.push(start('죽은역할', `codex resume ${ID} --model test-model`)); again('죽은역할', '2');
  // 시계가 되돌아가 stop의 시각이 뒤 start보다 늦게 적혔다. 세대는 저장 순서로 가른다.
  entries.push(start('시각역전', `codex resume ${ID} --model test-model`),
    {t: '2026-12-04T00:00:00Z', kind: 'stop', role: '시각역전', session: 'kadan-시각역전'}); again('시각역전');
  // 폴더+시각으로 같은 대화에 닿는 두 역할은 다시 친 뒤에도 둘 다 보류한다(띄운 폴더·시각으로 겹침을 센다).
  const SAME = '0197eeee-1111-4222-8333-444455556666', shared = path.join(root, 'shared');
  fs.mkdirSync(shared);
  fs.writeFileSync(path.join(home, '.codex/sessions/b.jsonl'),
    JSON.stringify({type: 'session_meta', payload: {id: SAME, cwd: shared, timestamp: '2026-12-01T00:00:05Z'}}) + '\n');
  for (const role of ['겹침하나', '겹침둘']) { entries.push({...start(role, 'codex --model test-model'), cwd: shared}); again(role); }
  const db = new DatabaseSync(path.join(kadan, 'kadan.sqlite'));
  db.exec('CREATE TABLE events (payload TEXT NOT NULL)');
  for (const e of entries) db.prepare('INSERT INTO events (payload) VALUES (?)').run(JSON.stringify(e));
  db.close();
  const run = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/recover-sessions.mjs', import.meta.url)), '--show-commands', ...args],
    {encoding: 'utf8', timeout: 10000, env: {...process.env, HOME: home, KADAN_HOME: kadan, PATH: `${bin}:${process.env.PATH}`}}).stdout;
  const block = (out, role) => out.split('\n\n').find(part => part.includes(`] ${role}  (`)) ?? '';
  const out = run();
  assert.ok(block(out, '이어연역할').includes(`복구> cd '${work}' && kadan start '이어연역할'`), out);
  assert.ok(block(out, '새역할').includes(`복구> cd '${work}'`) && block(out, '새역할').includes(NEW), out);
  for (const role of ['끈역할', '죽은역할', '시각역전']) {
    assert.match(block(out, role), /복구 명령 보류/, role);
    assert.equal(block(out, role).includes(ID), false, `${role}: 옛 세대의 대화를 빌리지 않는다`);
  }
  for (const [role, rival] of [['겹침하나', '겹침둘'], ['겹침둘', '겹침하나']]) {
    assert.ok(block(out, role).includes(`같은 대화를 다른 역할도 가리킴(${rival})`) && block(out, role).includes(`후보 ${SAME}`), out);
    assert.equal(block(out, role).includes('복구>'), false, role);
  }
  // --since는 지금처럼 마지막 기록 시각으로 거른다: 오래전에 띄우고 최근에 다시 친 역할이 목록에서 사라지지 않는다.
  assert.ok(block(run('--since', '2026-12-02'), '이어연역할'));
});
