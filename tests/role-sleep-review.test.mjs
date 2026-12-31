import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import * as sleepCommand from '../src/commands/sleep.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {stopConversationFields} from '../src/role-conversation.mjs';
import {stopRole} from '../src/role-stop.mjs';
import {reopenSource, reopenRole} from '../src/reopen.mjs';
import {startDigest} from '../src/secretary-resume.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {effectiveWorkOwner} from '../src/handover-state.mjs';
import {ledgerMark, ownedOpenWorksOf, holdWorksForSleep, unholdWorksAfterWake} from '../src/sleep-hold.mjs';
import {planHierarchyPrune} from '../src/hierarchy-prune.mjs';
import {rebuildResumeCommand} from '../src/runner-table.mjs';
import {conversationOf} from '../src/conversation-ref.mjs';
import {commandWords} from '../src/ai-identity.mjs';
import {SHORT_LIST} from '../src/command-help.mjs';
import {settingsWith} from './helpers/runner-table.mjs';
import {chmodDenies} from './helpers/chmod-denied.mjs';
import {defaultStored} from '../src/sleep-check.mjs';

// 잠재우기 PR-1 1라운드 검수(exec-d18167ed·exec-dbf44dde)가 찾은 결함의 재현을 기대 동작으로 뒤집어 옮긴 시험이다.
// 시험 이름 앞의 [검수 실행 앞 8자리-번호]가 판정표의 지적 ID다. 실제 tmux 꼴은 stop-reopen-tmux.test.mjs에 있다.
// 2라운드 재검수(exec-43a1617b·exec-54c77c4b)의 지적 5건은 파일 끝에 있다.
// 가짜 바닥 하나(역할 하나)와 진짜 원장·업무 저장소·끄기 본체(stopRole)·보류(sleep-hold)를 쓴다.
const {sleepOne, sleepDeps} = sleepCommand;
delete process.env.KADAN_ROLE;
const ID = '0197aaaa-1111-4222-8333-444455556666';
const CODEX = 'codex -p lite --model gpt-6-sol -c model_reasoning_effort="low"';
const MODELS = () => new Map([['gpt-6-sol', ['low']]]);
const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const wait = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
let seq = 0;

function world({role = `rv${++seq}`, cwd = process.cwd(), cmd = CODEX} = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sleep-review-'));
  const session = `kadan-${role}`, stopped = [], others = [];
  let pid = '101', alive = true;
  const floor = {
    name: 'tmux',
    alive: value => (alive && value === session) || others.some(other => other.session === value),
    list: () => [...(alive ? [{session, pid, alive: true}] : []), ...others],
    pid: value => (value === session ? pid : others.find(other => other.session === value)?.pid),
    read: () => '›',
    stop: () => { stopped.push(pid); alive = false; },
  };
  const add = value => {
    pid = value;
    alive = true;
    appendLedger({kind: 'start', role, session, panePid: pid, floor: 'tmux', cmd, cwd,
      roleProfile: 'worker', by: 'fixture'}, home);
    return readLedger(home).at(-1);
  };
  const first = add(pid);
  const deps = {
    ...sleepDeps(home, floor),
    settings: () => settingsWith(),
    modelChoices: MODELS,
    lookup: () => ({conversation: ID, conversationStart: startDigest(first)}),
    stored: () => true,
    selfStop: {isSelf: () => false, handoff: () => assert.fail('자기 세션이 아니면 넘기지 않는다')},
  };
  const run = (force = false) => sleepOne({home, role, floor, deps, force, log() {}, warn() {}});
  const last = () => readLedger(home).at(-1);
  const stops = () => readLedger(home).filter(entry => entry.kind === 'stop' && entry.session === session);
  // 평범한 `kadan stop`: 대화 번호를 남기고 끈다.
  const plainStop = () => stopRole({role, session, home, floor, lookup: deps.lookup, log() {}, warn() {}});
  // 시작 기록은 그대로 두고 pane PID만 바꾼다(같은 이름의 다른 프로세스).
  const repid = value => { pid = value; };
  return {role, home, session, floor, deps, first, add, repid, stopped, others, run, last, stops, plainStop};
}
const createWork = (store, key, owner) =>
  store.create({key, title: '시험', goal: '목표', scope: '범위', acceptance: '조건', owner, repoPath: process.cwd()});

test('[d18167ed-1] 판정 뒤 같은 이름의 새 프로세스가 시작 기록에 붙으면 끄지 않고 pid-mismatch로 거절한다', () => {
  const w = world();
  // 판정 도중(결정 목록을 읽는 자리) 같은 역할이 PID 202로 새로 뜬다.
  w.deps.decisions = () => { w.add('202'); return []; };
  for (const force of [false, true]) {
    const result = w.run(force);
    assert.deepEqual({result: result.result, code: result.code, forceable: result.forceable},
      {result: 'refused', code: 'pid-mismatch', forceable: false}, `force=${force}`);
  }
  assert.deepEqual(w.stopped, [], '새 세대의 프로세스를 끄지 않는다');
  assert.equal(w.stops().length, 0, '옛 세대의 지문으로 잠재움 줄을 쓰지 않는다');
  assert.equal(w.last().kind, 'start');
});

test('[d18167ed-2] 시작 모델이 지금 설정의 모델 목록에 없으면 재우지 않는다 — 살아 있는 역할·꺼진 역할 모두', () => {
  const live = world();
  live.deps.modelChoices = () => new Map([['replacement-model', ['low']]]);
  for (const force of [false, true]) {
    const refused = live.run(force);
    assert.deepEqual({result: refused.result, code: refused.code, forceable: refused.forceable, details: refused.details},
      {result: 'refused', code: 'runner-no-resume', forceable: false,
        details: {runner: 'codex', reason: 'model-missing', model: 'gpt-6-sol'}}, `force=${force}`);
  }
  assert.deepEqual(live.stopped, []);

  const gone = world();
  assert.equal(gone.plainStop().ok, true);
  gone.deps.modelChoices = () => new Map([['replacement-model', ['low']]]);
  const refused = gone.run();
  assert.deepEqual({result: refused.result, code: refused.code, reason: refused.details.reason},
    {result: 'refused', code: 'runner-no-resume', reason: 'model-missing'});
  assert.equal(gone.stops().length, 1, '잠재움으로 옮겨 적지 않는다');
});

test('[d18167ed-2] 모델 목록을 읽지 못하면 "확인 필요"(wake-check-failed, check: runner)로 거절하고 --force로만 재운다', () => {
  const w = world();
  w.deps.modelChoices = () => { throw new Error('모델 목록 손상'); };
  const refused = w.run();
  assert.deepEqual({code: refused.code, forceable: refused.forceable, check: refused.details.check},
    {code: 'wake-check-failed', forceable: true, check: 'runner'});
  assert.deepEqual(w.stopped, []);
  assert.equal(w.run(true).result, 'slept');
  assert.deepEqual(w.last().sleepForced, ['wake-check-failed']);
});

test('[dbf44dde-3] 꺼진 역할: 실행 모델 설정을 읽지 못하거나 없으면 잠재움으로 기록하지 않고 "확인 필요"로 거절한다', () => {
  for (const settings of [() => { throw new Error('실행 모델 설정 손상'); }, () => null]) {
    const w = world();
    assert.equal(w.plainStop().ok, true);
    w.deps.settings = settings;
    // 설정을 못 읽으면 대화 파일이 남았는지도 확인할 수 없다(stored는 불리지 않는다).
    w.deps.stored = () => assert.fail('설정 없이 대화 파일을 확인하지 않는다');
    const refused = w.run();
    assert.deepEqual({result: refused.result, code: refused.code, forceable: refused.forceable, check: refused.details.check},
      {result: 'refused', code: 'wake-check-failed', forceable: true, check: 'runner'});
    assert.equal(w.stops().length, 1, '거절이면 원장이 바뀌지 않는다');
    const forced = w.run(true);
    assert.equal(forced.result, 'recorded');
    assert.deepEqual(w.last().sleepForced, ['wake-check-failed']);
  }
});

test('[d18167ed-3] 살아 있는 역할: 대화 번호는 찾았는데 저장 파일이 없으면 details.reason이 file-missing이다', () => {
  const w = world();
  const spec = {kind: 'open-file', pattern: '/sessions/(review-[a-z]+)\\.jsonl$',
    stored: path.join(w.home, '{conversation}.jsonl')};
  const settings = settingsWith();
  settings.runners.codex.conversation = spec;
  w.deps.settings = () => settings;
  const base = {paneInfo: () => ({panePid: '101'}), processTree: () => [{pid: 101, ppid: 1, args: CODEX}],
    openFiles: () => ['/sessions/review-conversation.jsonl']};
  w.deps.lookup = input => sleepCommand.sleepLookup(input, base);
  const missing = w.run(true);
  assert.deepEqual({code: missing.code, forceable: missing.forceable, details: missing.details},
    {code: 'no-conversation', forceable: false, details: {reason: 'file-missing'}});
  assert.equal(w.floor.alive(w.session), true);
  // 일반 stop이 쓰는 조회의 결과(원장 stop 사건에 적히는 칸)는 그대로다.
  const forStop = stopConversationFields({session: w.session, entries: readLedger(w.home), floorName: 'tmux',
    readSettings: () => settings, deps: base});
  assert.deepEqual(forStop, {conversationMissing: 'undetermined', conversationStart: startDigest(w.first)});
  fs.writeFileSync(path.join(w.home, 'review-conversation.jsonl'), '{}');
  assert.equal(w.run().result, 'slept');
  assert.equal(w.last().conversation, 'review-conversation');
});

function withHierarchy(w, child) {
  const file = path.join(w.home, 'hierarchy.json');
  fs.writeFileSync(file, JSON.stringify({[w.role]: '@user', [child]: w.role}));
  appendLedger({kind: 'hierarchy-loaded', path: file, by: 'fixture'}, w.home);
  w.others.push({session: `kadan-${child}`, pid: '303', alive: true});
  return file;
}

test('[d18167ed-4] 등록된 관계표 파일을 읽지 못하면 하위가 없다고 보지 않고 hierarchy-unreadable로 거절한다', () => {
  const w = world(), file = withHierarchy(w, 'rvchild');
  assert.equal(w.run().code, 'live-children', '관계표가 정상이면 살아 있는 하위로 거절한다');
  fs.renameSync(file, `${file}.moved`);
  const refused = w.run();
  assert.deepEqual({result: refused.result, code: refused.code, forceable: refused.forceable},
    {result: 'refused', code: 'hierarchy-unreadable', forceable: true});
  assert.deepEqual(w.stopped, [], '상위를 끄지 않는다');
  assert.equal(w.stops().length, 0);
  // 깨진 JSON도 같다.
  fs.writeFileSync(file, '{');
  assert.equal(w.run().code, 'hierarchy-unreadable');
  const forced = w.run(true);
  assert.equal(forced.result, 'slept');
  assert.deepEqual(w.last().sleepForced, ['hierarchy-unreadable']);
});

test('[d18167ed-4] 관계표가 한 번도 등록되지 않은 홈은 예전처럼 하위 없음으로 본다', () => {
  const w = world();
  assert.equal(w.run().result, 'slept');
});

test('[d18167ed-5] tmux 서버가 없어 세션 목록을 못 읽어도 잠재움 ↔ 꺼짐 전환은 "세션 없음"으로 기록한다', () => {
  const absent = input => stopRole({...input, serverAbsent: () => true});
  const listFails = () => { throw new Error('tmux 세션 목록 조회 실패: 생존 상태 모름'); };
  // 꺼짐 → 잠재움
  const w = world();
  assert.equal(w.plainStop().ok, true);
  w.floor.list = listFails;
  w.deps.stop = absent;
  assert.equal(w.run().result, 'recorded');
  assert.equal(w.last().sleep, true);
  // 잠재움 → 종료
  const ended = stopRole({role: w.role, session: w.session, home: w.home, floor: w.floor, recordGone: true,
    serverAbsent: () => true, log() {}, warn() {}});
  assert.deepEqual({ok: ended.ok, sleepEnded: ended.sleepEnded}, {ok: true, sleepEnded: true});
  assert.equal(w.last().sleepEnded, true);
  // 서버가 없다고 확인되지 않은 목록 실패는 예전처럼 기록하지 않는다.
  w.deps.stop = input => stopRole({...input, serverAbsent: () => false});
  const unsure = w.run();
  assert.deepEqual({result: unsure.result, code: unsure.code}, {result: 'failed', code: 'record-failed'});
  assert.equal(w.last().sleepEnded, true, '원장은 그대로다');
});

test('[d18167ed-5] 잠재움과 무관한 꺼짐 기록(kadan stop <사라진 역할>)은 서버가 없어도 예전 그대로 거절한다', () => {
  const w = world();
  w.floor.stop();
  w.floor.list = () => { throw new Error('tmux 세션 목록 조회 실패: 생존 상태 모름'); };
  const result = stopRole({role: w.role, session: w.session, home: w.home, floor: w.floor, recordGone: true,
    serverAbsent: () => true, log() {}, warn() {}});
  assert.equal(result.ok, false);
  assert.match(result.message, /세션 상태를 확인하지 못해 꺼짐으로 기록하지 않았습니다/);
  assert.equal(w.stops().length, 0);
});

test('[d18167ed-6·dbf44dde-4] sleep --force → stop → sleep: 보류 목록을 새 잠재움 줄로 옮겨 적어 wake가 푼다', () => {
  const w = world(), works = new WorkStore(w.home), key = 'review/hold';
  createWork(works, key, w.role);
  assert.equal(w.run(true).result, 'slept');
  const held = w.last().sleepHeldWorks;
  assert.deepEqual(held, [{key, revision: 2}]);
  const ended = stopRole({role: w.role, session: w.session, home: w.home, floor: w.floor, recordGone: true,
    log() {}, warn() {}});
  assert.equal(ended.sleepEnded, true);
  assert.deepEqual(w.last().sleepHeldWorks, held);
  const again = w.run();
  assert.equal(again.result, 'recorded');
  assert.deepEqual(again.heldWorks, held, '응답에도 깨울 때 풀 업무가 실린다');
  assert.deepEqual(w.last().sleepHeldWorks, held);
  const source = reopenSource(readLedger(w.home), w.session, w.role);
  assert.deepEqual(source.stop.sleepHeldWorks, held);
  const unheld = unholdWorksAfterWake({home: w.home, role: w.role, held: source.stop.sleepHeldWorks,
    since: ledgerMark(w.home), entries: readLedger(w.home)});
  assert.deepEqual(unheld, {unheld: [key], skipped: []});
  assert.equal(works.get(key).status, 'open');
});

test('[d18167ed-7] 세션은 껐는데 기록에 실패하면 실패 결과에 대화 번호와 같은 대화로 여는 명령을 싣는다', () => {
  const w = world();
  const stop = w.floor.stop;
  let failRecord = false;
  w.floor.stop = (...args) => { stop(...args); failRecord = true; };
  Object.defineProperty(w.floor, 'name', {get() { if (failRecord) throw new Error('기록 단계 실패 주입'); return 'tmux'; }});
  const failed = w.run();
  assert.deepEqual({result: failed.result, code: failed.code, sessionStopped: failed.details.sessionStopped},
    {result: 'failed', code: 'record-failed', sessionStopped: true});
  assert.equal(w.last().kind, 'start', '잠재움 줄은 남지 않았다');
  assert.equal(failed.details.conversation, ID);
  assert.match(failed.message, new RegExp(ID), '사람용 줄에도 대화 번호가 있다');
  // 복구 명령: 같은 실행기·모델로 그 대화를 이어 여는 kadan start다.
  const resume = rebuildResumeCommand(settingsWith(), 'codex', CODEX, ID);
  assert.equal(failed.details.recover,
    `kadan start ${w.role} --cmd '${resume}' --profile worker --reason "잠재움 기록 실패 복구" --no-prompt`);
  assert.deepEqual(conversationOf(resume), {...conversationOf(resume), conversationMode: 'resume', conversationRef: ID});
  assert.ok(failed.message.includes(failed.details.recover), '사람용 줄에 복구 명령이 그대로 있다');
});

test('[d18167ed-8·dbf44dde-8] 보류 업무가 남은 잠든 역할도 관계표 정리 미리보기에서 잠재움으로 센다', () => {
  const w = world(), works = new WorkStore(w.home);
  createWork(works, 'review/heldrole', w.role);
  assert.equal(w.run(true).result, 'slept');
  const result = planHierarchyPrune({table: {[w.role]: '@user'}, entries: readLedger(w.home), cards: [],
    works: works.list(), sessions: [], now: Date.now() + 25 * 60 * 60_000});
  assert.equal(result.remove.length, 0);
  assert.deepEqual(result.reasons, {잠재움: 1});
});

test('[d18167ed-10] 깨우는 도중 인계로 실효 owner가 바뀐 업무는 풀지 않는다 — 풀기 직전에 원장을 다시 읽는다', () => {
  const w = world(), store = new WorkStore(w.home), key = 'review/transfer';
  createWork(store, key, w.role);
  assert.equal(w.run(true).result, 'slept');
  const successor = 'review-successor';
  // 세션을 만드는 자리에서 인계가 확정된다(업무 revision은 그대로, 실효 owner만 바뀐다).
  w.floor.create = () => {
    appendLedger({kind: 'handover', phase: 'transferred', handoverId: 'isolated-transfer', from: w.role, to: successor,
      taskIds: []}, w.home);
    assert.equal(store.get(key).revision, 2);
    return {panePid: '202'};
  };
  const woke = reopenRole({home: w.home, role: w.role, session: w.session, floor: w.floor, hidden: true,
    settings: settingsWith(), deps: {
      read: () => readLedger(w.home), record: entry => appendLedger(entry, w.home),
      modelChoices: MODELS, windowPolicy: () => ({}), register: () => ({}), exists: () => true,
      unhold: input => unholdWorksAfterWake({home: w.home, ...input}),
    }});
  assert.deepEqual(woke.unhold, {unheld: [], skipped: [{key, reason: 'owner-changed', revision: 2}]});
  assert.equal(store.get(key).status, 'hold');
  assert.equal(effectiveWorkOwner(store.get(key), readLedger(w.home)), successor);
});

test('[dbf44dde-1] 인계받은 업무: 갱신된 뒤에도 후임의 업무로 세고, 보류한 뒤 깨우면 풀린다', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sleep-review-'));
  const store = new WorkStore(home), updated = 'demo/w1', untouched = 'demo/w2';
  createWork(store, updated, 'supA');
  createWork(store, untouched, 'supA');
  wait(5);
  appendLedger({kind: 'handover', phase: 'transferred', handoverId: 'h1', from: 'supA', to: 'supB', taskIds: []}, home);
  wait(5);
  // 인계 뒤에 업무를 한 번 갱신한다(최근 수정 시각이 인계 시각보다 늦어진다).
  store.change(updated, 'update', {progress: '후임이 진행 중'}, {revision: 1, by: 'supB', note: '진행 기록'});
  const entries = readLedger(home);
  const owned = ownedOpenWorksOf({home, role: 'supB', entries});
  assert.deepEqual(owned.map(work => work.key), [updated, untouched], '갱신된 인계 업무도 후임의 것이다');
  assert.deepEqual(ownedOpenWorksOf({home, role: 'supA', entries}), []);
  // 보류 저장이 업무의 최근 수정 시각을 인계 뒤로 밀어도 깨울 때 owner 바뀜으로 오판하지 않는다.
  const {held, skipped} = holdWorksForSleep({home, role: 'supB', works: owned, entries});
  assert.deepEqual(skipped, []);
  const result = unholdWorksAfterWake({home, role: 'supB', held, since: ledgerMark(home), entries: readLedger(home)});
  assert.deepEqual(result, {unheld: [updated, untouched], skipped: []});
  assert.equal(store.get(untouched).status, 'open');
});

test('[dbf44dde-2] repoRoot는 git 저장소일 때만 구한다 — .git 폴더·worktree·심볼릭 링크·저장소 아님', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sleep-repo-')));
  const repo = path.join(root, 'repo'), sub = path.join(repo, 'packages/app');
  fs.mkdirSync(path.join(repo, '.git/worktrees/wt'), {recursive: true});
  fs.mkdirSync(sub, {recursive: true});
  const gitRepoRootOf = folder => sleepCommand.gitRepoRootOf(folder);
  assert.equal(gitRepoRootOf(repo), repo);
  assert.equal(gitRepoRootOf(sub), repo, '하위 폴더도 저장소 꼭대기다');
  // worktree: .git은 "gitdir: …" 파일이고 그 git 폴더의 commondir가 주 저장소의 .git을 가리킨다.
  const worktree = path.join(root, 'worktrees/wt');
  fs.mkdirSync(worktree, {recursive: true});
  fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(repo, '.git/worktrees/wt')}\n`);
  fs.writeFileSync(path.join(repo, '.git/worktrees/wt/commondir'), '../..\n');
  assert.equal(gitRepoRootOf(worktree), repo, 'worktree면 주 저장소 쪽이다');
  const link = path.join(root, 'link');
  fs.symlinkSync(sub, link);
  assert.equal(gitRepoRootOf(link), repo, '심볼릭 링크는 풀어서 본다');
  const plain = path.join(root, 'plain');
  fs.mkdirSync(plain);
  assert.equal(gitRepoRootOf(plain), undefined, 'git 저장소가 아니면 값이 없다');
  assert.throws(() => gitRepoRootOf(path.join(root, 'none')), '없는 폴더는 던진다(부르는 쪽이 칸을 싣지 않는다)');

  // 명령 수준: 저장소 밖의 작업 폴더면 stop 사건에 repoRoot 칸이 없고, 저장소 안이면 꼭대기 실제 경로다.
  const outside = world({cwd: plain});
  assert.equal(outside.run().result, 'slept');
  assert.equal(Object.hasOwn(outside.last(), 'repoRoot'), false);
  const inside = world({cwd: link});
  assert.equal(inside.run().result, 'slept');
  assert.equal(inside.last().repoRoot, repo);
});

test('[dbf44dde-5] --self-stop-tail은 정확하지 않은 역할 이름을 거절하고 KADAN_HOME 밖에 기록 파일을 만들지 않는다', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sleep-escape-'));
  const home = path.join(base, 'a/b/home');
  fs.mkdirSync(home, {recursive: true});
  const role = '/../../../outside/escaped';
  const result = spawnSync(process.execPath, [CLI, 'sleep', role, '--self-stop-tail',
    JSON.stringify({role, parentPid: 999999})], {encoding: 'utf8',
    env: {...process.env, KADAN_HOME: home, KADAN_FLOOR: 'tmux', KADAN_WINDOW: 'none', KADAN_ROLE: ''}});
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /역할 이름이 정확하지 않다/);
  const listed = fs.readdirSync(base, {recursive: true}).map(String);
  assert.deepEqual(listed.filter(name => name.includes('escaped')), [], '홈 밖에 기록 파일이 없다');
  assert.equal(fs.existsSync(path.join(home, 'diagnostics')), false, '홈 안에도 기록 폴더를 만들지 않는다');
});

test('[dbf44dde-6] 살아 있는 하위가 자기 이름 없이 상위만 재우면 "부른 역할 자신이 하위다"로 알린다', () => {
  const w = world();
  withHierarchy(w, 'rvself');
  // 이 명령을 부른 프로세스는 하위(rvself, pane PID 303)의 창 안에 있다.
  w.deps.selfStop = {isSelf: pid => String(pid) === '303', handoff: () => assert.fail('상위는 넘기지 않는다')};
  const refused = w.run();
  assert.equal(refused.code, 'live-children');
  assert.match(refused.message, /부른 역할 자신이 하위다/);
  assert.doesNotMatch(refused.message, /함께 재우려면/, '따라 치면 자기만 꺼지는 명령을 안내하지 않는다');
  assert.deepEqual(w.stopped, []);
});

test('[d18167ed-9·dbf44dde-7] 문서: 명령 표의 sleep·wake 줄은 3열이고 README에 sleep·wake 안내가 있다', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const rows = fs.readFileSync(path.join(root, 'docs/commands.md'), 'utf8').split('\n')
    .filter(line => /^\| `kadan (sleep|wake) /.test(line));
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.split(/(?<!\\)\|/).length, 5, `3열이어야 한다: ${row.slice(0, 40)}…`);
  }
  const readme = fs.readFileSync(path.join(root, 'README.ko.md'), 'utf8');
  assert.match(readme, /`kadan sleep <역할>/);
  assert.match(readme, /`kadan wake <역할>`/);
  const english = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  assert.match(english, /`kadan sleep <role>`/);
  assert.match(english, /`kadan wake <role>`/);
});

// ── 2라운드 재검수(exec-43a1617b·exec-54c77c4b) ──────────────────────────────────────────────
test('[43a1617b-1] 기록 실패 때 안내하는 복구 명령은 --reason을 싣는다(설정과 다른 명령이라 start가 이유를 요구한다)', () => {
  const w = world();
  const stop = w.floor.stop;
  let failRecord = false;
  w.floor.stop = (...args) => { stop(...args); failRecord = true; };
  Object.defineProperty(w.floor, 'name', {get() {
    if (failRecord) throw new Error('기록 단계 실패 주입');
    return 'tmux';
  }});
  const failed = w.run();
  assert.equal(failed.code, 'record-failed');
  const words = commandWords(failed.details.recover);
  const at = words.indexOf('--reason');
  assert.ok(at > 0, failed.details.recover);
  assert.equal(words[at + 1], '잠재움 기록 실패 복구', '이유는 낱말 하나로 읽힌다');
  assert.ok(failed.message.includes(failed.details.recover), '사람용 줄의 명령도 같다');
});

test('[43a1617b-2] 시작 명령을 이어 열기로 재구성할 수 없는 역할(--continue)은 재우지 않는다 — 살아 있는 역할·꺼진 역할', () => {
  const AGY = 'agy --model test-agy --continue';
  const models = () => new Map([['test-agy', ['low']]]);
  // 깨우기(reopen)가 이 시작 명령을 거절한다는 사실부터 확인한다(같은 함수).
  assert.throws(() => rebuildResumeCommand(settingsWith(), 'agy', AGY, ID), /대화 지정.*resume 꼬리와 다르다/);
  const live = world({cmd: AGY});
  live.deps.modelChoices = models;
  for (const force of [false, true]) {
    const refused = live.run(force);
    const {result, code, forceable, details} = refused;
    assert.deepEqual({result, code, forceable, details}, {result: 'refused', code: 'runner-no-resume',
      forceable: false, details: {runner: 'agy', reason: 'resume-unbuildable'}}, `force=${force}`);
  }
  assert.deepEqual(live.stopped, [], '세션을 끄지 않는다');
  assert.equal(live.last().kind, 'start', '원장에 아무것도 쓰지 않는다');
  // 꺼진 역할(평범한 stop이 대화 번호를 남겼다)도 잠재움으로 바꿔 적지 않는다.
  const gone = world({cmd: AGY});
  gone.deps.modelChoices = models;
  assert.equal(gone.plainStop().ok, true);
  for (const force of [false, true]) {
    const refused = gone.run(force);
    assert.deepEqual({result: refused.result, code: refused.code, forceable: refused.forceable,
      reason: refused.details.reason}, {result: 'refused', code: 'runner-no-resume', forceable: false,
      reason: 'resume-unbuildable'}, `force=${force}`);
  }
  assert.equal(gone.stops().length, 1);
  assert.equal(gone.last().sleep, undefined, '꺼짐 기록은 그대로다');
  // 대조: 재구성할 수 있는 보통 역할은 지금과 같이 잠든다.
  const plain = world({cmd: 'agy --model test-agy --dangerously-skip-permissions'});
  plain.deps.modelChoices = models;
  assert.equal(plain.run().result, 'slept');
  assert.equal(world().run().result, 'slept');
});

test('[43a1617b-3] .git 파일이 없는 관리 폴더를 가리키면 저장소가 아니다 — repoRoot를 싣지 않는다', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sleep-dangling-')));
  const gitRepoRootOf = folder => sleepCommand.gitRepoRootOf(folder);
  // 꼴 1: 지워진 관리 폴더(상대 경로).
  const broken = path.join(root, 'worktree-metadata-removed');
  fs.mkdirSync(broken);
  fs.writeFileSync(path.join(broken, '.git'), 'gitdir: ../removed-admin-directory\n');
  assert.equal(gitRepoRootOf(broken), undefined);
  // 꼴 2: 주 저장소 폴더는 남았는데 그 안의 .git(관리 폴더)만 지워졌다.
  const survivor = path.join(root, 'main-repo'), orphan = path.join(root, 'orphan');
  fs.mkdirSync(survivor);
  fs.mkdirSync(orphan);
  fs.writeFileSync(path.join(orphan, '.git'), `gitdir: ${path.join(survivor, '.git')}\n`);
  assert.equal(gitRepoRootOf(orphan), undefined, '남은 부모 폴더를 저장소 꼭대기로 적지 않는다');
  // 하위 폴더에서 불러도 같다.
  fs.mkdirSync(path.join(orphan, 'src'));
  assert.equal(gitRepoRootOf(path.join(orphan, 'src')), undefined);
  // 대조: 관리 폴더가 있는 worktree는 그대로 주 저장소 쪽이다.
  const repo = path.join(root, 'repo'), worktree = path.join(root, 'wt');
  fs.mkdirSync(path.join(repo, '.git/worktrees/wt'), {recursive: true});
  fs.mkdirSync(worktree);
  fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(repo, '.git/worktrees/wt')}\n`);
  fs.writeFileSync(path.join(repo, '.git/worktrees/wt/commondir'), '../..\n');
  assert.equal(gitRepoRootOf(worktree), repo);
  // 명령 수준: 잠재움 줄에 repoRoot 칸이 없다.
  const w = world({cwd: broken});
  assert.equal(w.run().result, 'slept');
  assert.equal(Object.hasOwn(w.last(), 'repoRoot'), false);
});

test('[54c77c4b-1] 시작 기록은 그대로인데 pane PID만 바뀌면 두 대조 시점 모두 pid-mismatch로 거절한다', () => {
  const expected = {result: 'refused', code: 'pid-mismatch', forceable: false};
  const shape = result => ({result: result.result, code: result.code, forceable: result.forceable});
  // 시점 A: 판정 도중(결정 목록을 읽는 자리)에 바뀐다 — 끄기 본체의 첫 대조가 잡는다.
  const a = world();
  a.deps.decisions = () => { a.repid('202'); return []; };
  for (const force of [false, true]) assert.deepEqual(shape(a.run(force)), expected, `A force=${force}`);
  assert.deepEqual(a.stopped, []);
  assert.equal(a.last().kind, 'start');
  // 시점 B: 첫 대조를 지난 뒤 끄기 바로 앞에서 바뀐다 — 끄기 직전 대조가 잡는다.
  const b = world();
  const late = force => sleepOne({home: b.home, role: b.role, floor: b.floor, deps: b.deps, force,
    beforeStop: () => b.repid('202'), log() {}, warn() {}});
  for (const force of [false, true]) {
    b.repid('101');
    assert.deepEqual(shape(late(force)), expected, `B force=${force}`);
  }
  assert.deepEqual(b.stopped, []);
  assert.equal(b.last().kind, 'start');
  // 대조: PID가 그대로면 잠든다.
  assert.equal(world().run().result, 'slept');
});

test('[54c77c4b-2] README 명령 표의 앞 9줄은 kadan help의 짧은 목록과 같은 순서다 — sleep·wake는 그 아래', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const lines = fs.readFileSync(path.join(root, 'README.ko.md'), 'utf8').split('\n');
  const from = lines.findIndex(line => line.startsWith(`| \`${SHORT_LIST[0][0]}\` |`));
  assert.ok(from >= 0);
  const until = lines.findIndex((line, i) => i > from && !line.startsWith('| `'));
  const rows = lines.slice(from, until);
  assert.deepEqual(rows.slice(0, SHORT_LIST.length),
    SHORT_LIST.map(([command, text]) => `| \`${command}\` | ${text} |`));
  assert.match(lines[until + 1] ?? '', /^앞 9줄은 `kadan help`와 같습니다/);
  for (const name of ['sleep', 'wake']) {
    assert.ok(rows.findIndex(row => row.startsWith(`| \`kadan ${name} <역할>\` |`)) >= SHORT_LIST.length, name);
  }
});

// PR-3 2라운드(exec-1bef2edf) F2: 대화 저장 폴더의 권한 오류는 "저장 파일 없음"이 아니라 "확인 필요"다. 실제 폴더 권한으로 본다.
test('[F2] 살아 있는 역할·꺼진 역할: 대화 저장 폴더에 권한이 없으면 file-missing이 아니라 wake-check-failed(stored)다', t => {
  const w = world();
  const store = path.join(w.home, 'store');
  fs.mkdirSync(store);
  if (!chmodDenies(store)) return t.skip('권한 000이 막지 않는 환경이다(root)');
  fs.writeFileSync(path.join(store, 'review-conversation.jsonl'), '{}');
  const settings = settingsWith();
  settings.runners.codex.conversation = {kind: 'open-file', pattern: '/sessions/(review-[a-z]+)\\.jsonl$',
    stored: path.join(store, '{conversation}.jsonl')};
  w.deps.settings = () => settings;
  const base = {paneInfo: () => ({panePid: '101'}), processTree: () => [{pid: 101, ppid: 1, args: CODEX}],
    openFiles: () => ['/sessions/review-conversation.jsonl']};
  // 조회와 저장 확인 모두 명령이 쓰는 실제 함수다(sleepDeps의 기본값과 같다).
  w.deps.lookup = input => sleepCommand.sleepLookup(input, base);
  w.deps.stored = defaultStored;
  const shape = item => ({result: item.result, code: item.code, forceable: item.forceable, details: item.details});
  const unsure = {result: 'refused', code: 'wake-check-failed', forceable: true,
    details: {check: 'stored', error: 'EACCES'}};
  fs.chmodSync(store, 0);
  try {
    assert.deepEqual(shape(w.run()), unsure, '살아 있는 역할: 번호는 찾았고 저장 확인만 못 했다');
    assert.equal(w.floor.alive(w.session), true, '거절이면 끄지 않는다');
    assert.equal(w.stops().length, 0);
    // 일반 stop이 쓰는 조회(느슨한 기본)의 결과는 그대로다.
    const forStop = stopConversationFields({session: w.session, entries: readLedger(w.home), floorName: 'tmux',
      readSettings: () => settings, deps: base});
    assert.deepEqual(forStop, {conversationMissing: 'undetermined', conversationStart: startDigest(w.first)});
    const forced = w.run(true);
    assert.equal(forced.result, 'slept', '확인 필요는 지금 규칙대로 --force로 넘는다');
    assert.deepEqual([w.last().conversation, w.last().sleepForced], ['review-conversation', ['wake-check-failed']]);
    // 꺼진 역할(잠재움으로 기록만): 같은 저장 확인이 같은 분류를 낸다.
    const gone = world();
    assert.equal(gone.plainStop().ok, true);
    gone.deps.settings = () => settings;
    gone.deps.stored = defaultStored;
    assert.deepEqual(shape(gone.run()), unsure, '꺼진 역할');
    assert.equal(gone.stops().length, 1, '거절이면 원장이 바뀌지 않는다');
  } finally { fs.chmodSync(store, 0o700); }
  // 없음이 확정(저장 파일 없음)인 쪽은 위 [d18167ed-3]이 그대로 본다(no-conversation·file-missing).
});
