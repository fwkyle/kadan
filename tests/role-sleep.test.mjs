import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {ledgerHome, appendLedger, readLedger} from '../src/ledger.mjs';
import {sleepRoles, sleepOne, sleepDeps, sleepOrder, sleepingListBody, describeSleeping,
  SLEEP_USAGE} from '../src/commands/sleep.mjs';
import {createDashboardSleepingReader} from '../src/dashboard-sleeping.mjs';
import {createDatabase, writeStorageMarker, appendStream} from '../src/storage.mjs';
import {stopRole} from '../src/role-stop.mjs';
import {intendedStop, sleepStop, isIntendedStop} from '../src/lifecycle-tail.mjs';
import {canReopen} from '../src/reopen.mjs';
import {startDigest, recoveryLockPath} from '../src/secretary-resume.mjs';
import {holdWorksForSleep, holdNote} from '../src/sleep-hold.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {Mailbox} from '../src/mailbox.mjs';
import {CardStore} from '../src/card-store.mjs';
import {taskIdentity} from '../src/task-identity.mjs';
import {settingsWith} from './helpers/runner-table.mjs';
import {chmodDenies} from './helpers/chmod-denied.mjs';

// kadan sleep의 PR-1 기대값 표(exec-daec9dd4 evidence/pr1-expected-table.md)를 줄 번호대로 단언한다. 시험 이름 앞의 [N]이 표의 줄이다.
// 가짜 바닥(세션 목록·화면·끄기)과 가짜 대화 조회를 쓰고, 원장·업무 저장소·우편함·끄기 본체(stopRole)·보류(sleep-hold)는 진짜다.
// 실제 tmux로 재우고 같은 대화로 깨우는 왕복은 stop-reopen-tmux.test.mjs에 있다.
delete process.env.KADAN_ROLE; // 원장 by가 "사람"으로 적히게(46줄). 역할 세션에서 시험을 돌려도 같다.
const ID = '0197aaaa-1111-4222-8333-444455556666';
const CODEX = 'codex -p lite --model gpt-6-sol -c model_reasoning_effort="low"';
const IDLE = '›', WORKING = '• Working (1s • esc to interrupt)';
const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
let seq = 0;
const name = prefix => `${prefix}${++seq}`;

function world() {
  const home = ledgerHome();
  const alive = new Set(), screens = new Map(), pids = new Map(), stopped = [], failStop = new Set(), missing = new Map();
  const floor = {name: 'tmux', alive: session => alive.has(session), pid: session => pids.get(session) ?? '100',
    stop: session => { if (failStop.has(session)) throw new Error('끄기 실패 주입'); stopped.push(session); alive.delete(session); },
    read: session => screens.get(session) ?? IDLE,
    list: () => [...alive].map(session => ({session, alive: true, pid: '100'}))};
  const out = [], err = [], parents = {};
  const startOf = session => readLedger(home).findLast(entry => entry.kind === 'start' && entry.session === session);
  const deps = {...sleepDeps(home, floor),
    settings: () => settingsWith(),
    // 시험용 설정 표에는 모델 목록이 없다. 깨우기(reopen)와 같은 모델 확인을 통과하게 시작 모델을 넣는다.
    modelChoices: () => new Map([['gpt-6-sol', ['low']]]),
    lookup: ({session}) => (missing.has(session) ? {conversationMissing: missing.get(session), conversationStart: startDigest(startOf(session))}
      : {conversation: ID, conversationStart: startDigest(startOf(session))}),
    statCwd: () => ({isDirectory: () => true}),
    stored: () => true,
    hierarchy: () => (Object.keys(parents).length ? parents : null),
    liveSessions: () => [...alive],
    confirmIdle: (session, screen) => { if (screen === WORKING) throw new Error('working: 응답 생성 중'); },
    handoverOpen: () => false,
    decisions: () => [],
    selfStop: {isSelf: () => false, handoff: () => assert.fail('자기 세션이 아니면 넘기지 않는다')},
    repoRoot: cwd => `${cwd}/realpath`,
    autopilotOn: () => false,
  };
  const add = (prefix = 'w', {parent, profile = 'worker', cwd = '/work/repo'} = {}) => {
    const role = name(prefix), session = `kadan-${role}`;
    appendLedger({kind: 'start', floor: 'tmux', role, session, cmd: CODEX, cwd, panePid: '100', roleProfile: profile, by: 'boss'}, home);
    alive.add(session);
    if (parent) parents[role] = parent;
    return role;
  };
  const run = (roles, {force = false, env = {}} = {}) =>
    sleepRoles({home, roles, floor, force, env, deps, out: line => out.push(line), err: line => err.push(line)});
  const stops = role => readLedger(home).filter(entry => entry.session === `kadan-${role}` && entry.kind === 'stop');
  const work = (owner, extra = {}) => {
    const key = `demo/${name('work-')}`;
    new WorkStore(home).create({key, title: '시험', goal: '목표', scope: '범위', acceptance: '조건', owner, repoPath: os.tmpdir(), ...extra});
    return key;
  };
  const workNow = key => new WorkStore(home).get(key);
  return {home, floor, deps, alive, screens, pids, stopped, failStop, missing, parents, out, err, add, run, stops, work, workNow};
}
const one = result => result.results[0];

test('[1] 살아 있고 든 일이 없으면 재우고 잠재움 줄을 남긴다 — sleep·대화 번호·세대 지문·repoRoot·by', () => {
  const w = world(), role = w.add();
  const result = w.run([role]);
  assert.equal(result.exitCode, 0);
  const item = one(result);
  assert.deepEqual({ok: item.ok, result: item.result, conversation: item.conversation, heldWorks: item.heldWorks, holdSkipped: item.holdSkipped,
    warnings: item.warnings, windowIncomplete: item.windowIncomplete, tab: item.tab},
  {ok: true, result: 'slept', conversation: true, heldWorks: [], holdSkipped: [], warnings: [], windowIncomplete: false, tab: null});
  const [stop] = w.stops(role);
  assert.equal(item.sleptAt, stop.t, '응답의 sleptAt은 원장 줄의 시각과 같다');
  assert.deepEqual({kind: stop.kind, role: stop.role, session: stop.session, by: stop.by, sleep: stop.sleep, conversation: stop.conversation,
    repoRoot: stop.repoRoot},
  {kind: 'stop', role, session: `kadan-${role}`, by: '사람', sleep: true, conversation: ID, repoRoot: '/work/repo/realpath'});
  assert.equal(stop.conversationStart, startDigest(readLedger(w.home).find(e => e.kind === 'start' && e.session === `kadan-${role}`)));
  assert.equal(stop.sleepForced, undefined);
  assert.deepEqual(w.out, [`잠재움: kadan-${role} (codex, 대화 0197aaaa, 깨우기: kadan wake ${role})`]);
  assert.deepEqual(w.stopped, [`kadan-${role}`]);
});

test('[1] 잠재움 줄은 새 칸을 모르는 판독기에게 평범한 "일부러 끈 stop"이다 — 죽음 경보 없음·다시 열 수 있음', () => {
  const w = world(), role = w.add();
  w.run([role]);
  const entries = readLedger(w.home), session = `kadan-${role}`;
  assert.equal(entries.filter(e => e.session === session).at(-1).kind, 'stop', '새 kind를 만들지 않는다');
  assert.equal(intendedStop(entries, session), true, '감시기의 "일부러 끈 세션" 판정이 그대로 참이다');
  assert.equal(canReopen(entries, session, role), true, 'reopen 판정이 마지막 stop의 번호로 연다');
  // 옛 판독기를 흉내 낸다: sleep 계열 칸을 지운 사건도 같은 판정이다.
  const {sleep, repoRoot, ...plain} = w.stops(role)[0];
  assert.equal(isIntendedStop(plain), true);
  assert.equal(sleep, true);
  assert.equal(typeof repoRoot, 'string');
});

test('[2] 경고만 있으면 재우고 warnings에 싣는다 — 묻고 답 대기·열린 결정·안 읽은 보관 우편·대화 파일 확인 불가', () => {
  const w = world(), role = w.add(), other = w.add();
  new Mailbox(w.home, other).send({by: role, message: '이 값이 맞나요?', expectReply: true, category: 'request'});
  w.alive.delete(`kadan-${role}`); // 꺼진 동안 온 우편은 우편함에 보관된다
  new Mailbox(w.home, role).send({by: other, message: '참고만 하세요'});
  w.alive.add(`kadan-${role}`);
  w.deps.decisions = () => [{status: 'open', requestedBy: role}, {status: 'answered', requestedBy: role}];
  w.deps.stored = () => null;
  const result = w.run([role]);
  assert.equal(result.exitCode, 0);
  assert.equal(one(result).result, 'slept');
  assert.deepEqual(one(result).warnings.map(warning => warning.code), ['asked-waiting', 'open-decision', 'unread-mail', 'stored-unchecked']);
  assert.equal(w.out[0].startsWith('잠재움: '), true);
  assert.deepEqual(w.out.slice(1).map(line => line.split(':')[0]),
    ['경고(asked-waiting)', '경고(open-decision)', '경고(unread-mail)', '경고(stored-unchecked)'], '잠재움 줄 뒤에 경고 한 줄씩');
  assert.equal(w.stops(role).length, 1);
});

test('[3] 로티 탭 정리가 끝나지 않아도 잠들고(ok: true), windowIncomplete·tab에 이유를 싣고 종료 코드는 1이다 — 가짜 로티', () => {
  const w = world(), role = w.add();
  // 가짜 로티: 연결 확인(status)과 탭 조회(terminal show)에는 성공으로 답하고 닫기(terminal close)만 실패한다. 받은 인자를 파일에 남긴다.
  // 자동 붙기를 꺼서 이 기계에 켜진 실제 로티로 넘어가지 않게 한다(실제 로티 탭은 건드리지 않는다).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-fake-rottie-'));
  const bin = path.join(dir, 'rottie'), argvLog = path.join(dir, 'argv.log');
  fs.writeFileSync(bin, `#!/bin/sh
echo "$*" >> ${JSON.stringify(argvLog)}
case "$1 $2" in
  "status --json") echo '{"ok":true,"runtime":{"bundleId":"example.fake-rottie"}}'; exit 0;;
  "terminal show") echo '{"ok":true,"result":{"terminal":{"state":"running"}}}'; exit 0;;
esac
echo '{"error":{"code":"ROTTIE_INTERNAL","message":"failed"}}'
exit 1
`, {mode: 0o755});
  appendLedger({kind: 'start', floor: 'tmux', role, session: `kadan-${role}`, cmd: CODEX, cwd: '/work/repo', panePid: '100', roleProfile: 'worker',
    by: 'boss', window: 'rottie', rottieTerminalId: 'tab-1'}, w.home);
  const before = {bin: process.env.KADAN_ROTTIE_BIN, attach: process.env.KADAN_ROTTIE_AUTO_ATTACH};
  process.env.KADAN_ROTTIE_BIN = bin;
  process.env.KADAN_ROTTIE_AUTO_ATTACH = 'off';
  let result;
  try { result = w.run([role]); } finally {
    for (const [key, value] of [['KADAN_ROTTIE_BIN', before.bin], ['KADAN_ROTTIE_AUTO_ATTACH', before.attach]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
  assert.deepEqual(fs.readFileSync(argvLog, 'utf8').trim().split('\n'),
    ['status --json', 'terminal show --terminal tab-1 --json', 'terminal close --terminal tab-1 --json'], '세 호출 모두 가짜 로티가 받았다');
  const item = one(result);
  assert.equal(result.exitCode, 1);
  assert.deepEqual({ok: item.ok, result: item.result, windowIncomplete: item.windowIncomplete}, {ok: true, result: 'slept', windowIncomplete: true});
  assert.equal(item.tab.rottieTerminalId, 'tab-1');
  assert.deepEqual(item.tab, {rottieTerminalId: 'tab-1', closed: false, removed: null, error: 'ROTTIE_INTERNAL', message: 'failed'});
  const [stop] = w.stops(role);
  assert.equal(stop.sleep, true, '잠재움 줄은 남는다');
  assert.equal(stop.rottieWindowClosed, false);
  assert.equal(stop.rottieWindowError, 'ROTTIE_INTERNAL', '탭 칸에 실패 이유가 남는다');
  assert.match(w.err.join('\n'), /세션은 잠듦: .* · 로티 탭 정리 미완료: tab-1 — /);
});

test('[4] 이미 잠든 역할은 already-asleep — 원장에 아무것도 덧붙이지 않는다', () => {
  const w = world(), role = w.add();
  w.run([role]);
  const count = readLedger(w.home).length;
  w.out.length = 0;
  const result = w.run([role]);
  assert.equal(result.exitCode, 0);
  assert.deepEqual({ok: one(result).ok, result: one(result).result}, {ok: true, result: 'already-asleep'});
  assert.equal(one(result).sleptAt, w.stops(role)[0].t, '처음 재울 때의 시각을 그대로 돌려준다');
  assert.equal(readLedger(w.home).length, count);
  assert.deepEqual(w.out, [`이미 잠들어 있음: ${role}`]);
});

test('[5] 세션이 없고 마지막 stop에 대화 번호가 있으면 잠재움으로 기록만 한다 — 든 일 판정·보류 없음', () => {
  const w = world(), role = w.add();
  const key = w.work(role);
  // 일반 종료(kadan stop과 같은 본체)로 끈다.
  assert.equal(stopRole({role, session: `kadan-${role}`, home: w.home, floor: w.floor, lookup: w.deps.lookup, log() {}, warn() {}}).ok, true);
  const before = w.stops(role)[0];
  const result = w.run([role]);
  assert.equal(result.exitCode, 0);
  assert.deepEqual({ok: one(result).ok, result: one(result).result, heldWorks: one(result).heldWorks}, {ok: true, result: 'recorded', heldWorks: []});
  const stop = w.stops(role)[1];
  assert.equal(one(result).sleptAt, stop.t);
  assert.deepEqual({kind: stop.kind, sessionGone: stop.sessionGone, sleep: stop.sleep, conversation: stop.conversation, conversationStart: stop.conversationStart},
    {kind: 'stop', sessionGone: true, sleep: true, conversation: before.conversation, conversationStart: before.conversationStart});
  assert.equal(w.workNow(key).status, 'open', 'owner인 열린 업무가 있어도 거절·보류하지 않는다');
  assert.deepEqual(w.out, [`잠재움으로 기록: ${role} (세션은 이미 없음)`]);
  assert.equal(sleepStop(readLedger(w.home), `kadan-${role}`).sleep, true);
});

test('[6] 세션이 없고 다시 열 대화 번호도 없으면 no-conversation으로 거절한다', () => {
  const w = world(), role = w.add();
  w.alive.delete(`kadan-${role}`); // 카단이 끈 기록 없이 사라진 세션
  const result = w.run([role], {force: true});
  assert.equal(result.exitCode, 2);
  assert.deepEqual({result: one(result).result, code: one(result).code, forceable: one(result).forceable, reason: one(result).details.reason},
    {result: 'refused', code: 'no-conversation', forceable: false, reason: 'no-stop'});
  assert.equal(w.stops(role).length, 0);
  assert.match(w.out[0], /^거절\(no-conversation\): .*깨울 수 없다/);
});

test('[5·수정-2] 꺼진 역할의 대화 저장 파일이 없다고 확정되면 no-conversation(file-missing)으로 거절하고 --force로도 못 넘는다', () => {
  const w = world(), role = w.add();
  stopRole({role, session: `kadan-${role}`, home: w.home, floor: w.floor, lookup: w.deps.lookup, log() {}, warn() {}});
  w.deps.stored = () => false;
  const result = w.run([role], {force: true});
  assert.equal(result.exitCode, 2);
  assert.deepEqual({code: one(result).code, forceable: one(result).forceable, details: one(result).details},
    {code: 'no-conversation', forceable: false, details: {reason: 'file-missing'}});
  assert.equal(w.stops(role).length, 1, '잠재움 줄을 쓰지 않는다');
});

test('[7] 기반 프로세스(비서·대시보드·디코·watch)는 재울 수 없다', () => {
  const w = world();
  for (const role of ['비서', '대시보드', '디코', 'watch']) {
    const result = w.run([role], {force: true});
    assert.equal(result.exitCode, 2);
    assert.deepEqual({result: one(result).result, code: one(result).code, forceable: one(result).forceable}, {result: 'refused', code: 'infrastructure', forceable: false});
  }
  assert.match(w.out[0], /^거절\(infrastructure\): .*기반 프로세스는 재울 수 없다/);
});

test('[8] 시작 기록이 없는 이름은 unknown-role — stop과 같은 문구', () => {
  const w = world(), role = name('없는역할');
  const result = w.run([role]);
  assert.equal(result.exitCode, 2);
  assert.deepEqual({code: one(result).code, forceable: one(result).forceable, message: one(result).message},
    {code: 'unknown-role', forceable: false, message: `세션 없음: kadan-${role}`});
  // 정규화하면 달라지는 이름도 같은 코드로 거절한다(다른 이름의 세션을 건드리지 않는다).
  assert.equal(one(w.run(['이름 공백'])).code, 'unknown-role');
});

test('[9] tmux 바닥이 아니면 non-tmux로 거절한다', () => {
  const w = world(), role = w.add();
  w.floor.name = 'herdr';
  const result = w.run([role]);
  assert.equal(result.exitCode, 2);
  assert.deepEqual({code: one(result).code, forceable: one(result).forceable}, {code: 'non-tmux', forceable: false});
  assert.equal(w.stops(role).length, 0);
  assert.match(w.out[0], /^거절\(non-tmux\)/);
});

test('[10] 같은 역할에 다른 잠재우기·깨우기가 도는 중이면 in-progress — 기다리지 않고 거절하고 retryAfterMs를 준다', () => {
  const w = world(), role = w.add();
  const lock = recoveryLockPath(w.home, `kadan-${role}`);
  fs.mkdirSync(lock); // kadan reopen·restart가 쥐는 것과 같은 잠금
  try {
    const result = w.run([role], {force: true});
    assert.equal(result.exitCode, 2);
    assert.deepEqual({code: one(result).code, forceable: one(result).forceable, details: one(result).details},
      {code: 'in-progress', forceable: false, details: {retryAfterMs: 2000}});
    assert.equal(w.stops(role).length, 0);
    assert.match(w.out[0], /^거절\(in-progress\): .*잠시 뒤 다시/);
    assert.equal(fs.existsSync(lock), true, '남의 잠금은 지우지 않는다');
  } finally { fs.rmdirSync(lock); }
  assert.equal(one(w.run([role])).result, 'slept');
  assert.equal(fs.existsSync(lock), false, '자기가 쥔 잠금은 놓는다');
});

test('[11] 세션의 프로세스가 시작 기록과 다르면 pid-mismatch — stop과 같은 문구', () => {
  const w = world(), role = w.add();
  w.pids.set(`kadan-${role}`, '999');
  const plain = stopRole({role, session: `kadan-${role}`, home: w.home, floor: w.floor, lookup: w.deps.lookup, log() {}, warn() {}});
  const result = w.run([role], {force: true});
  assert.equal(result.exitCode, 2);
  assert.deepEqual({code: one(result).code, forceable: one(result).forceable, message: one(result).message},
    {code: 'pid-mismatch', forceable: false, message: plain.message});
  assert.deepEqual(w.stopped, []);
});

test('[12] 그 역할이 낀 인계가 진행 중이면 handover-open', () => {
  const w = world(), role = w.add();
  w.deps.handoverOpen = (home, who) => who === role;
  const result = w.run([role], {force: true});
  assert.equal(result.exitCode, 2);
  assert.deepEqual({code: one(result).code, forceable: one(result).forceable}, {code: 'handover-open', forceable: false});
  assert.match(w.out[0], /^거절\(handover-open\)/);
  assert.deepEqual(w.stopped, []);
});

test('[13] 실행기에 이어 열기 틀이 없으면 runner-no-resume — details.runner', () => {
  const w = world(), role = w.add();
  const settings = settingsWith();
  delete settings.runners.codex.resume;
  w.deps.settings = () => settings;
  const result = w.run([role], {force: true});
  assert.equal(result.exitCode, 2);
  assert.deepEqual({code: one(result).code, forceable: one(result).forceable, details: one(result).details},
    {code: 'runner-no-resume', forceable: false, details: {runner: 'codex'}});
  assert.match(w.out[0], new RegExp(`^거절\\(runner-no-resume\\): .*끄려면 kadan stop ${role}`));
});

test('[14] 대화 번호를 확정하지 못하면 no-conversation — 이유 낱말, 다시 시도할 만하면 retryable', () => {
  const w = world(), a = w.add(), b = w.add();
  w.missing.set(`kadan-${a}`, 'timeout');
  w.missing.set(`kadan-${b}`, 'undetermined');
  const first = one(w.run([a], {force: true})), second = one(w.run([b], {force: true}));
  assert.deepEqual({code: first.code, forceable: first.forceable, details: first.details},
    {code: 'no-conversation', forceable: false, details: {reason: 'timeout', retryable: true}});
  assert.deepEqual(second.details, {reason: 'undetermined'});
  assert.match(w.out[0], new RegExp(`^거절\\(no-conversation\\): .*다시 시도하거나, .*끄려면 kadan stop ${a}`));
  assert.deepEqual(w.stopped, []);
});

test('[15] 작업 폴더가 없음이 확정이면 cwd-missing — details.cwd', () => {
  const w = world(), role = w.add('w', {cwd: '/gone/worktree'});
  w.deps.statCwd = () => { throw Object.assign(new Error('없음'), {code: 'ENOENT'}); };
  const result = w.run([role], {force: true});
  assert.equal(result.exitCode, 2);
  assert.deepEqual({code: one(result).code, forceable: one(result).forceable, details: one(result).details},
    {code: 'cwd-missing', forceable: false, details: {cwd: '/gone/worktree'}});
  assert.match(w.out[0], /^거절\(cwd-missing\): .*\/gone\/worktree/);
});

test('[16·17] 대화 번호는 있는데 나머지 확인이 오류로 끝나면 wake-check-failed(forceable) — --force면 재우고 sleepForced에 남긴다', () => {
  const w = world(), role = w.add();
  w.deps.statCwd = () => { throw Object.assign(new Error('권한'), {code: 'EACCES'}); };
  const refused = w.run([role]);
  assert.equal(refused.exitCode, 2);
  assert.deepEqual({code: one(refused).code, forceable: one(refused).forceable, details: one(refused).details},
    {code: 'wake-check-failed', forceable: true, details: {check: 'cwd', error: 'EACCES'}});
  assert.match(w.out[0], /^거절\(wake-check-failed\): .*확인.*--force/);
  assert.equal(w.stops(role).length, 0);
  const forced = w.run([role], {force: true});
  assert.equal(forced.exitCode, 0);
  assert.equal(one(forced).result, 'slept');
  assert.deepEqual(w.stops(role)[0].sleepForced, ['wake-check-failed']);
});

test('[18] 화면이 응답 생성 중이면 busy(forceable)', () => {
  const w = world(), role = w.add();
  w.screens.set(`kadan-${role}`, WORKING);
  const result = w.run([role]);
  assert.equal(result.exitCode, 2);
  assert.deepEqual({code: one(result).code, forceable: one(result).forceable}, {code: 'busy', forceable: true});
  assert.match(w.out[0], /^거절\(busy\): .*--force/);
  assert.deepEqual(w.stopped, []);
});

test('[19] 받았지만 끝내지 않은 카드가 있으면 pending-cards(forceable) — details.cards', () => {
  const w = world(), role = w.add();
  appendLedger({kind: 'send', role, session: `kadan-${role}`, taskId: 'card-a', by: 'boss'}, w.home);
  const result = w.run([role]);
  assert.equal(result.exitCode, 2);
  assert.deepEqual({code: one(result).code, forceable: one(result).forceable, details: one(result).details},
    {code: 'pending-cards', forceable: true, details: {cards: ['card-a']}});
  assert.match(w.out[0], /^거절\(pending-cards\): .*card-a/);
});

test('[20] 이 역할이 답할 차례인 질문이 열려 있으면 waiting-questions(forceable) — details.count', () => {
  const w = world(), role = w.add(), asker = w.add();
  new Mailbox(w.home, role).send({by: asker, message: '이 값이 맞나요?', expectReply: true, category: 'request'});
  const result = w.run([role]);
  assert.equal(result.exitCode, 2);
  assert.deepEqual({code: one(result).code, forceable: one(result).forceable, details: one(result).details},
    {code: 'waiting-questions', forceable: true, details: {count: 1}});
  assert.match(w.out[0], /^거절\(waiting-questions\): .*답할 질문 1통/);
});

test('[20-resolve] 답 없이 닫은 질문(inbox resolve)은 waiting-questions·asked-waiting 어느 쪽도 막거나 경고하지 않는다', () => {
  const w = world(), role = w.add(), asker = w.add();
  const {mailId} = new Mailbox(w.home, role).send({by: asker, message: '이 값이 맞나요?', expectReply: true, category: 'request'});
  new Mailbox(w.home, role).resolve(mailId, role, '회의에서 답함');
  const answerer = w.run([role]);
  assert.equal(answerer.exitCode, 0);
  assert.equal(one(answerer).result, 'slept');
  const asked = w.run([asker]);
  assert.equal(one(asked).result, 'slept');
  assert.ok(!(one(asked).warnings ?? []).some(warning => warning.code === 'asked-waiting'));
});

test('[21] owner인 열린 업무가 있으면 owned-open-works(forceable) — 거절이면 보류하지 않는다', () => {
  const w = world(), role = w.add('sup', {profile: 'supervisor'});
  const key = w.work(role);
  const result = w.run([role]);
  assert.equal(result.exitCode, 2);
  assert.deepEqual({code: one(result).code, forceable: one(result).forceable, details: one(result).details},
    {code: 'owned-open-works', forceable: true, details: {works: [key]}});
  assert.equal(w.workNow(key).status, 'open');
  assert.equal(w.workNow(key).revision, 1, '업무를 건드리지 않는다');
  assert.equal(w.stops(role).length, 0);
  assert.match(w.out[0], /^거절\(owned-open-works\): .* — 넘기거나 --force\(보류로 돌린다\)/);
});

test('[22] 21에 --force면 재우고 그 업무를 hold로 돌린다 — sleepForced·sleepHeldWorks(보류 뒤 revision)·변경 이유', () => {
  const w = world(), role = w.add('sup', {profile: 'supervisor'});
  const a = w.work(role), b = w.work(role), mine = w.work(w.add());
  const result = w.run([role], {force: true});
  assert.equal(result.exitCode, 0);
  const item = one(result), keys = [a, b].sort();
  assert.equal(item.result, 'slept');
  assert.deepEqual(item.heldWorks, keys.map(key => ({key, revision: 2})));
  const [stop] = w.stops(role);
  assert.deepEqual(stop.sleepForced, ['owned-open-works']);
  assert.deepEqual(stop.sleepHeldWorks, keys.map(key => ({key, revision: 2})));
  assert.equal(stop.sleepHoldSkipped, undefined);
  for (const key of keys) {
    assert.equal(w.workNow(key).status, 'hold');
    assert.equal(w.workNow(key).history.at(-1).note, holdNote(role));
  }
  assert.match(holdNote(role), new RegExp(`^잠재움: ${role}`));
  assert.equal(w.workNow(mine).status, 'open', '다른 역할의 업무는 건드리지 않는다');
  assert.deepEqual(w.out.slice(1), [`보류로 돌림: ${keys.join(', ')} (깨우면 다시 열린다)`]);
});

test('[23] 차례가 사용자인 업무는 보류하지 않는다 — holdSkipped user-turn, 업무는 open 그대로', () => {
  const w = world(), role = w.add('sup', {profile: 'supervisor'});
  const held = w.work(role), mineTurn = w.work(role);
  new WorkStore(w.home).change(mineTurn, 'update', {turnOwner: '@user'}, {revision: 1, by: role, note: 'kyle 답 대기'});
  const result = w.run([role], {force: true});
  assert.equal(result.exitCode, 0);
  assert.deepEqual(one(result).heldWorks.map(item => item.key), [held]);
  assert.deepEqual(one(result).holdSkipped, [{key: mineTurn, reason: 'user-turn'}]);
  assert.deepEqual(w.stops(role)[0].sleepHoldSkipped, [{key: mineTurn, reason: 'user-turn'}]);
  assert.equal(w.workNow(mineTurn).status, 'open');
  assert.equal(w.out.includes(`보류하지 않음: ${mineTurn} (kyle 차례)`), true);
});

test('[24] 읽은 뒤 누가 고쳐 보류 저장이 거절되면 holdSkipped changed — 잠들고 종료 코드는 0', () => {
  const w = world(), role = w.add('sup', {profile: 'supervisor'});
  const key = w.work(role);
  const hold = w.deps.hold;
  w.deps.hold = input => { // 판정이 읽은 뒤, 보류 저장 전에 다른 쓰기가 끼어든다
    new WorkStore(w.home).change(key, 'update', {nextAction: '그 사이 고침'}, {revision: 1, by: 'boss', note: '끼어듦'});
    return hold(input);
  };
  const result = w.run([role], {force: true});
  assert.equal(result.exitCode, 0);
  assert.deepEqual({result: one(result).result, heldWorks: one(result).heldWorks, holdSkipped: one(result).holdSkipped},
    {result: 'slept', heldWorks: [], holdSkipped: [{key, reason: 'changed'}]});
  assert.deepEqual(w.stops(role)[0].sleepHoldSkipped, [{key, reason: 'changed'}]);
  assert.equal(w.stops(role)[0].sleepHeldWorks, undefined);
  assert.equal(w.workNow(key).status, 'open');
  assert.equal(w.out.includes(`보류하지 못함: ${key} (그 사이 바뀜)`), true);
});

test('[24-2] 보류 저장이 그 밖의 오류로 실패하면 holdSkipped error — 잠들고(ok: true) 종료 코드는 1', () => {
  const w = world(), role = w.add('sup', {profile: 'supervisor'});
  const key = w.work(role);
  w.deps.hold = input => { // 진짜 저장소를 그대로 두고 쓰기만 실패시킨다
    const store = new WorkStore(w.home);
    store.change = () => { throw new Error('디스크 오류 주입'); };
    return holdWorksForSleep({home: w.home, ...input, store});
  };
  const result = w.run([role], {force: true});
  assert.equal(result.exitCode, 1);
  assert.deepEqual({ok: one(result).ok, result: one(result).result, holdSkipped: one(result).holdSkipped},
    {ok: true, result: 'slept', holdSkipped: [{key, reason: 'error'}]});
  assert.deepEqual(w.stops(role)[0].sleepHoldSkipped, [{key, reason: 'error'}]);
  assert.equal(w.workNow(key).status, 'open');
  assert.equal(w.out.includes(`보류하지 못함: ${key} (저장 오류)`), true);
});

test('[25] 관계표 아래에 살아 있는 하위가 있으면 live-children(forceable) — children·liveChildren·allIdle·roles·command', () => {
  const w = world(), boss = w.add('sup', {profile: 'supervisor', parent: '@user'});
  const child = w.add('w', {parent: boss}), grand = w.add('w', {parent: child});
  w.screens.set(`kadan-${grand}`, WORKING);
  const result = w.run([boss]);
  assert.equal(result.exitCode, 2);
  const item = one(result);
  assert.deepEqual({code: item.code, forceable: item.forceable}, {code: 'live-children', forceable: true});
  assert.deepEqual(item.details.children, [child, grand]);
  assert.deepEqual(item.details.liveChildren, [
    {role: child, session: `kadan-${child}`, profile: 'worker', parent: boss, idle: true, refused: null},
    {role: grand, session: `kadan-${grand}`, profile: 'worker', parent: child, idle: false, refused: null}]);
  assert.equal(item.details.allIdle, false);
  assert.deepEqual(item.details.roles, [boss, child, grand]);
  assert.equal(item.details.command, `kadan sleep ${boss} ${child} ${grand}`);
  assert.equal(w.out[0], `거절(live-children): ${boss} — 살아 있는 하위 2개(${child}, ${grand}) — 함께 재우려면: kadan sleep ${boss} ${child} ${grand} · 이 역할만 재우려면 --force`);
  assert.deepEqual(w.stopped, []);
});

test('[26] 25에 --force면 하위를 두고 재운다 — sleepForced, owner인 열린 업무가 같이 있으면 보류하고 held-with-live-children 경고', () => {
  const w = world(), boss = w.add('sup', {profile: 'supervisor', parent: '@user'}), child = w.add('w', {parent: boss});
  const plain = w.run([boss], {force: true});
  assert.equal(plain.exitCode, 0);
  assert.equal(one(plain).result, 'slept');
  assert.deepEqual(w.stops(boss)[0].sleepForced, ['live-children']);
  assert.deepEqual(one(plain).warnings, []);
  assert.equal(w.alive.has(`kadan-${child}`), true, '하위는 그대로 둔다');
  // 업무가 같이 있는 경우
  const boss2 = w.add('sup', {profile: 'supervisor', parent: '@user'}), child2 = w.add('w', {parent: boss2});
  const key = w.work(boss2);
  const withWork = one(w.run([boss2], {force: true}));
  assert.deepEqual(w.stops(boss2)[0].sleepForced, ['owned-open-works', 'live-children']);
  assert.deepEqual(withWork.heldWorks.map(item => item.key), [key]);
  assert.deepEqual(withWork.warnings.map(warning => ({code: warning.code, works: warning.works, children: warning.children})),
    [{code: 'held-with-live-children', works: [key], children: [child2]}]);
});

test('[27] --force를 붙여도 넘길 수 없는 거절이 섞이면 거절 — code는 먼저 걸린 것, also에 나머지, 보류 없음', () => {
  const w = world(), role = w.add('sup', {profile: 'supervisor'});
  const key = w.work(role);
  w.missing.set(`kadan-${role}`, 'undetermined');
  const result = w.run([role], {force: true});
  assert.equal(result.exitCode, 2);
  const item = one(result);
  assert.deepEqual({result: item.result, code: item.code, forceable: item.forceable, also: item.also.map(other => other.code)},
    {result: 'refused', code: 'no-conversation', forceable: false, also: ['owned-open-works']});
  assert.equal(w.workNow(key).status, 'open');
  assert.equal(w.stops(role).length, 0);
  assert.match(w.out[0], /^거절\(no-conversation\): .* \(함께: owned-open-works\)$/);
});

test('[28] 세션을 끄지 못하면 failed·stop-failed — 원장 줄도 보류도 없다(보류는 끈 뒤에만 한다)', () => {
  const w = world(), role = w.add('sup', {profile: 'supervisor'});
  const key = w.work(role);
  w.failStop.add(`kadan-${role}`);
  const result = w.run([role], {force: true});
  assert.equal(result.exitCode, 1);
  assert.deepEqual({ok: one(result).ok, result: one(result).result, code: one(result).code, forceable: one(result).forceable},
    {ok: false, result: 'failed', code: 'stop-failed', forceable: false});
  assert.equal(w.stops(role).length, 0);
  assert.equal(w.workNow(key).status, 'open');
  assert.equal(w.workNow(key).revision, 1);
  assert.match(w.err[0], /^실패\(stop-failed\): /);
});

test('[29] 세션은 껐는데 stop 사건을 쓰지 못하면 failed·record-failed — sessionStopped: true, 방금 건 보류를 되돌린다', () => {
  const w = world(), role = w.add('sup', {profile: 'supervisor'});
  const key = w.work(role);
  // 끈 뒤의 기록 단계에서 던지게 한다: 바닥 이름을 끈 뒤에만 읽지 못하게 한다(stopRole이 끈 뒤 창 정리에서 읽는다).
  const stop = w.floor.stop;
  let off = false;
  w.floor.stop = session => { stop(session); off = true; };
  Object.defineProperty(w.floor, 'name', {get: () => { if (off) throw new Error('기록 실패 주입'); return 'tmux'; }});
  const result = w.run([role], {force: true});
  assert.equal(result.exitCode, 1);
  const item = one(result);
  assert.deepEqual({ok: item.ok, result: item.result, code: item.code, forceable: item.forceable, sessionStopped: item.details.sessionStopped,
    heldWorks: item.details.heldWorks},
  {ok: false, result: 'failed', code: 'record-failed', forceable: false, sessionStopped: true, heldWorks: []});
  assert.deepEqual(w.stopped, [`kadan-${role}`]);
  assert.equal(w.stops(role).length, 0);
  assert.equal(w.workNow(key).status, 'open', '보류를 되돌렸다');
  assert.equal(w.workNow(key).revision, 3, '보류와 되돌림이 이력에 남는다');
  assert.match(w.err[0], /^실패\(record-failed\): .*세션은 꺼졌으나 기록 실패 — 잠든 것으로 보이지 않는다/);
});

const cli = (args, env = {}) => spawnSync(process.execPath, [CLI, 'sleep', ...args],
  {encoding: 'utf8', env: {...process.env, KADAN_HOME: ledgerHome(), ...env}});

test('[30] 이름을 하나도 주지 않으면 failed·usage — --json이면 results 없이 객체 하나, 종료 코드 1', () => {
  const json = cli(['--json']);
  assert.equal(json.status, 1);
  const body = JSON.parse(json.stdout);
  assert.deepEqual({ok: body.ok, result: body.result, code: body.code, forceable: body.forceable, results: body.results},
    {ok: false, result: 'failed', code: 'usage', forceable: false, results: undefined});
  const plain = cli([]);
  assert.equal(plain.status, 1);
  assert.match(plain.stderr, /^사용법: kadan sleep <역할> \[<역할>\.\.\.\] \[--force\] \[--json\]/);
  assert.equal(plain.stdout, '');
});

test('[30-2] 판정을 시작하기 전에 예상하지 못한 오류로 끝나면 failed·internal — results 없이 객체 하나, 종료 코드 1', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-sleep-bad-home-')), 'not-a-folder');
  fs.writeFileSync(file, '');
  const result = cli(['아무개', '--json'], {KADAN_HOME: file});
  assert.equal(result.status, 1);
  const body = JSON.parse(result.stdout);
  assert.deepEqual({ok: body.ok, result: body.result, code: body.code, forceable: body.forceable, results: body.results},
    {ok: false, result: 'failed', code: 'internal', forceable: false, results: undefined});
  assert.equal(typeof body.message, 'string');
});

test('--json이면 stdout은 {"results": […]} 한 덩어리뿐이고 사람용 줄은 stderr로 간다 · --help는 사용법만', () => {
  const role = name('없는역할');
  const result = cli([role, '--json']);
  assert.equal(result.status, 2);
  const body = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(body), ['results']);
  assert.deepEqual({role: body.results[0].role, result: body.results[0].result, code: body.results[0].code}, {role, result: 'refused', code: 'unknown-role'});
  assert.match(result.stderr, /거절\(unknown-role\)/);
  const plain = cli([role]);
  assert.match(plain.stdout, /거절\(unknown-role\)/);
  const help = cli(['--help']);
  assert.equal(help.status, 0);
  assert.equal(help.stdout.trim(),
    '사용법: kadan sleep <역할> [<역할>...] [--force] [--json] · kadan sleep --list [--json]');
  assert.equal(help.stdout.trim(), SLEEP_USAGE, '[K7] 사용법에 --list가 있다');
});

test('[31·수정-1] 역할이 자기 세션을 재우면 판정 뒤 분리된 프로세스로 넘긴다 — 응답 중이어도(busy 안 봄) handed-off, 원장은 쓰지 않는다', () => {
  const w = world(), role = w.add();
  w.screens.set(`kadan-${role}`, WORKING); // 명령을 치는 화면은 늘 응답 중이다
  const handed = [];
  w.deps.selfStop = {isSelf: () => true, handoff: payload => { handed.push(payload); return {logPath: '/log/self'}; }};
  const result = w.run([role]);
  assert.equal(result.exitCode, 0);
  const item = one(result);
  assert.deepEqual({ok: item.ok, result: item.result, sleptAt: item.sleptAt, heldWorks: item.heldWorks, tab: item.tab},
    {ok: true, result: 'handed-off', sleptAt: null, heldWorks: null, tab: null});
  assert.equal(handed.length, 1);
  assert.equal(handed[0].role, role);
  assert.equal(w.stops(role).length, 0, '부른 명령은 원장에 쓰지 않는다');
  assert.deepEqual(w.stopped, []);
  assert.deepEqual(w.out, ['자기 세션 잠재우기를 분리된 프로세스로 넘김(기록: /log/self — 문제없이 끝나면 지워집니다)']);
});

test('[32·수정-1] 자기 세션이어도 busy가 아닌 거절은 그대로다 — 넘기기 전에 거절한다', () => {
  const w = world(), role = w.add('sup', {profile: 'supervisor', parent: '@user'});
  const child = w.add('w', {parent: role});
  appendLedger({kind: 'send', role, session: `kadan-${role}`, taskId: 'card-self', by: 'boss'}, w.home);
  const key = w.work(role);
  w.screens.set(`kadan-${role}`, WORKING);
  w.deps.selfStop = {isSelf: () => true, handoff: () => assert.fail('거절이면 넘기지 않는다')};
  const result = w.run([role]);
  assert.equal(result.exitCode, 2);
  const item = one(result);
  assert.deepEqual([item.code, ...item.also.map(other => other.code)], ['pending-cards', 'owned-open-works', 'live-children'], 'busy만 빠진다');
  assert.equal(w.stops(role).length, 0);
  assert.equal(w.workNow(key).status, 'open');
  assert.equal(w.alive.has(`kadan-${child}`), true);
  // 깨울 수 없음(확정)도 그대로다.
  const other = w.add();
  w.missing.set(`kadan-${other}`, 'timeout');
  assert.equal(one(w.run([other])).code, 'no-conversation');
});

test('[33] 자기 세션 잠재우기를 넘기지 못하면 failed·handoff-failed — 끄지 않는다', () => {
  const w = world(), role = w.add();
  w.deps.selfStop = {isSelf: () => true, handoff: () => { throw new Error('spawn 실패'); }};
  const result = w.run([role]);
  assert.equal(result.exitCode, 1);
  assert.deepEqual({ok: one(result).ok, result: one(result).result, code: one(result).code, forceable: one(result).forceable},
    {ok: false, result: 'failed', code: 'handoff-failed', forceable: false});
  assert.match(one(result).message, /자기 세션 잠재우기를 넘기지 못했습니다.* — 끄지 않았습니다/);
  assert.deepEqual(w.stopped, []);
  assert.equal(w.stops(role).length, 0);
});

const tail = (w, role, extra = {}) => sleepOne({home: w.home, role, floor: w.floor, deps: w.deps, tail: true, log: line => w.out.push(line),
  warn: line => w.err.push(line), ...extra});

test('[34] 넘겨받은 프로세스가 대화 번호를 끝내 못 찾으면 끄지 않는다 — 판정을 처음부터 다시 한다', () => {
  const w = world(), role = w.add();
  w.missing.set(`kadan-${role}`, 'lookup-failed');
  const item = tail(w, role);
  assert.deepEqual({result: item.result, code: item.code, reason: item.details.reason}, {result: 'refused', code: 'no-conversation', reason: 'lookup-failed'});
  assert.deepEqual(w.stopped, []);
  assert.equal(w.stops(role).length, 0);
  // 찾으면 넘겨받은 쪽이 끄고 잠재움 줄을 쓴다(끄기 직전 확인 beforeStop을 거친다).
  const ok = w.add();
  let checked = 0;
  const slept = tail(w, ok, {beforeStop: () => { checked++; }});
  assert.equal(slept.result, 'slept');
  assert.equal(checked, 1);
  assert.equal(w.stops(ok)[0].sleep, true);
});

test('[수정-1] 숨은 인자(--self-stop-tail)를 사람이 직접 불러도 kadan stop보다 세지 않다 — busy만 안 보고 나머지 거절은 그대로', () => {
  const w = world(), busy = w.add(), loaded = w.add();
  w.screens.set(`kadan-${busy}`, WORKING);
  assert.equal(tail(w, busy).result, 'slept', '응답 중인 역할은 재운다(kadan stop도 응답 중에 끈다)');
  appendLedger({kind: 'send', role: loaded, session: `kadan-${loaded}`, taskId: 'card-b', by: 'boss'}, w.home);
  const refused = tail(w, loaded);
  assert.deepEqual({result: refused.result, code: refused.code}, {result: 'refused', code: 'pending-cards'});
  assert.equal(w.alive.has(`kadan-${loaded}`), true);
  // 명령으로 부른 경우: 앞쪽 프로세스 번호가 올바르지 않으면 아무것도 끄지 않고 1로 끝난다.
  const result = cli([loaded, '--self-stop-tail', JSON.stringify({role: loaded, parentPid: 0})]);
  assert.equal(result.status, 1);
  assert.equal(readLedger(w.home).filter(e => e.session === `kadan-${loaded}` && e.kind === 'stop').length, 0);
});

function family(w) {
  const boss = w.add('S', {profile: 'super', parent: '@user'}), sub = w.add('G', {profile: 'supervisor', parent: boss});
  return {boss, sub};
}

test('[35·36] 여러 이름은 적은 순서와 상관없이 하위 → 상위로 재운다 — results와 원장 줄 모두 하위가 먼저', () => {
  for (const order of [0, 1]) {
    const w = world(), {boss, sub} = family(w);
    const result = w.run(order ? [sub, boss] : [boss, sub]);
    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.results.map(item => [item.role, item.result]), [[sub, 'slept'], [boss, 'slept']]);
    assert.deepEqual(w.stopped, [`kadan-${sub}`, `kadan-${boss}`]);
    const lines = readLedger(w.home).filter(e => e.kind === 'stop' && [boss, sub].includes(e.role));
    assert.deepEqual(lines.map(e => [e.role, e.sleep, e.sleepForced]), [[sub, true, undefined], [boss, true, undefined]]);
    assert.equal(w.out.length, 2, '역할마다 한 줄');
  }
});

test('순서 규칙: 깊은 역할부터 · 같은 깊이는 적은 순서 · 관계표에 없는 이름은 맨 앞 · 부르는 역할 자신은 맨 마지막', () => {
  const parents = new Map([['S', '@user'], ['G1', 'S'], ['G2', 'S'], ['W', 'G1']]);
  assert.deepEqual(sleepOrder(['S', 'G2', 'G1', 'W', '밖'], parents), ['밖', 'W', 'G2', 'G1', 'S']);
  assert.deepEqual(sleepOrder(['W', 'S', 'G1'], parents, 'W'), ['G1', 'S', 'W']);
  assert.deepEqual(sleepOrder(['b', 'a'], null), ['b', 'a'], '관계표가 없으면 적은 순서');
});

test('[37·38] 하위가 busy면 하위 거절 → 상위는 live-children(하위 항목에 refused) — --force면 둘 다 재운다', () => {
  const w = world(), {boss, sub} = family(w);
  w.screens.set(`kadan-${sub}`, WORKING);
  const result = w.run([boss, sub]);
  assert.equal(result.exitCode, 2);
  assert.deepEqual(result.results.map(item => [item.role, item.result, item.code, item.forceable]),
    [[sub, 'refused', 'busy', true], [boss, 'refused', 'live-children', true]]);
  assert.deepEqual(result.results[1].details.liveChildren.map(row => [row.role, row.refused]), [[sub, {code: 'busy', forceable: true}]]);
  assert.deepEqual(w.stopped, []);
  assert.equal(w.out.every(line => line.startsWith('거절(')), true);
  const forced = w.run([boss, sub], {force: true});
  assert.equal(forced.exitCode, 0);
  assert.deepEqual(forced.results.map(item => [item.role, item.result]), [[sub, 'slept'], [boss, 'slept']]);
  assert.deepEqual(w.stops(sub)[0].sleepForced, ['busy']);
  assert.equal(w.stops(boss)[0].sleepForced, undefined, '하위가 먼저 잠들어 상위는 넘긴 거절이 없다');
});

test('[39] --force여도 하위가 깨울 수 없음이면 하위 거절 → 상위만 재운다(sleepForced live-children), 종료 코드 2', () => {
  const w = world(), {boss, sub} = family(w);
  const key = w.work(boss);
  w.missing.set(`kadan-${sub}`, 'undetermined');
  const result = w.run([boss, sub], {force: true});
  assert.equal(result.exitCode, 2);
  assert.deepEqual(result.results.map(item => [item.role, item.result, item.code ?? null]), [[sub, 'refused', 'no-conversation'], [boss, 'slept', null]]);
  assert.equal(result.results[0].forceable, false);
  assert.deepEqual(w.stops(boss)[0].sleepForced, ['owned-open-works', 'live-children']);
  assert.equal(w.workNow(key).status, 'hold', 'S가 owner인 열린 업무는 22줄처럼 보류한다');
  assert.equal(w.stops(sub).length, 0);
  assert.equal(w.out[0].startsWith('거절(no-conversation)'), true);
});

test('[40] 하위의 세션 끄기가 실패하면 하위 failed → 상위 live-children 거절, 종료 코드는 실패(1)가 거절(2)보다 앞선다', () => {
  const w = world(), {boss, sub} = family(w);
  w.failStop.add(`kadan-${sub}`);
  const result = w.run([boss, sub]);
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.results.map(item => [item.role, item.result, item.code, item.forceable]),
    [[sub, 'failed', 'stop-failed', false], [boss, 'refused', 'live-children', true]]);
  assert.equal(readLedger(w.home).filter(e => e.kind === 'stop' && [boss, sub].includes(e.role)).length, 0);
  assert.match(w.err[0], /^실패\(stop-failed\)/);
  assert.match(w.out[0], /^거절\(live-children\)/);
});

test('[41] 상위·하위 모두 owner인 열린 업무가 있고 --force면 둘 다 보류하고 재운다 — held-with-live-children 경고는 없다', () => {
  const w = world(), {boss, sub} = family(w);
  const bossWork = w.work(boss), subWork = w.work(sub);
  const result = w.run([boss, sub], {force: true});
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.results.map(item => [item.role, item.result, item.heldWorks.map(work => work.key), item.warnings]),
    [[sub, 'slept', [subWork], []], [boss, 'slept', [bossWork], []]]);
  assert.deepEqual(w.stops(sub)[0].sleepHeldWorks, [{key: subWork, revision: 2}]);
  assert.deepEqual(w.stops(boss)[0].sleepHeldWorks, [{key: bossWork, revision: 2}]);
  assert.equal(w.workNow(bossWork).status, 'hold');
  assert.equal(w.workNow(subWork).status, 'hold');
  assert.equal(w.out.filter(line => line.startsWith('보류로 돌림: ')).length, 2);
});

test('[42] 하위가 자기와 상위를 같이 재우면 상위를 먼저 본다 — 상위는 live-children(부른 역할 자신이 하위), 자기는 맨 마지막에 넘긴다', () => {
  const w = world(), {boss, sub} = family(w);
  w.deps.selfStop = {isSelf: pid => pid === '777', handoff: () => ({logPath: '/log/g'})};
  w.pids.set(`kadan-${sub}`, '777');
  appendLedger({kind: 'start', floor: 'tmux', role: sub, session: `kadan-${sub}`, cmd: CODEX, cwd: '/work/repo', panePid: '777', roleProfile: 'supervisor', by: 'boss'}, w.home);
  const result = w.run([boss, sub]);
  assert.equal(result.exitCode, 2);
  assert.deepEqual(result.results.map(item => [item.role, item.result, item.code ?? null]), [[boss, 'refused', 'live-children'], [sub, 'handed-off', null]]);
  assert.match(result.results[0].message, /부른 역할 자신이 하위다/);
  assert.equal(result.results[0].forceable, true);
  assert.deepEqual(w.stopped, [], '부른 명령은 아무것도 끄지 않는다');
});

test('[43] 같은 이름을 두 번 적어도 한 번만 처리한다', () => {
  const w = world(), role = w.add();
  const result = w.run([role, role]);
  assert.equal(result.results.length, 1);
  assert.deepEqual(w.stopped, [`kadan-${role}`]);
  assert.equal(w.stops(role).length, 1);
});

test('[44] Autopilot 켜짐 + 역할 세션 + --force면 적은 모든 이름을 autopilot-force로 거절한다 — 아무것도 판정·변경하지 않는다', () => {
  const w = world(), a = w.add(), b = w.add();
  w.deps.autopilotOn = () => true;
  w.deps.lookup = () => assert.fail('어떤 이름도 판정하지 않는다');
  const result = w.run([a, b], {force: true, env: {KADAN_ROLE: 'kadan-어느-감독'}});
  assert.equal(result.exitCode, 2);
  assert.deepEqual(result.results.map(item => [item.role, item.result, item.code, item.forceable]),
    [[a, 'refused', 'autopilot-force', false], [b, 'refused', 'autopilot-force', false]]);
  assert.match(w.out[0], /Autopilot이 켜져 있어 역할 세션에서는 kadan sleep --force를 쓸 수 없습니다 — --force를 빼거나 kyle이 직접/);
  assert.deepEqual(w.stopped, []);
});

test('[45·46·47] --force가 없거나, 사람 셸(KADAN_ROLE 없음)이거나, Autopilot이 꺼져 있으면 보통 판정이다', () => {
  const cases = [
    {label: '45 켜짐 + 역할 세션, --force 없음', on: true, env: {KADAN_ROLE: 'kadan-어느-감독'}, force: false},
    {label: '46 켜짐 + 사람 셸 + --force', on: true, env: {}, force: true},
    {label: '47 꺼짐 + 역할 세션 + --force', on: false, env: {KADAN_ROLE: 'kadan-어느-감독'}, force: true},
  ];
  for (const item of cases) {
    const w = world(), role = w.add();
    w.deps.autopilotOn = () => item.on;
    const result = w.run([role], {force: item.force, env: item.env});
    assert.equal(result.exitCode, 0, item.label);
    assert.equal(one(result).result, 'slept', item.label);
    if (item.label.startsWith('46')) assert.equal(w.stops(role)[0].by, '사람', '사람 셸이면 원장 by는 "사람"이다');
  }
});

test('[44] 실제 Autopilot 판정에 물린다 — 원장의 켜짐 기록을 읽는다', async () => {
  const {autopilotState} = await import('../src/autopilot.mjs');
  const home = ledgerHome();
  const deps = sleepDeps(home, {name: 'tmux', list: () => []});
  assert.equal(deps.autopilotOn(readLedger(home)), autopilotState(readLedger(home), Date.now()).on === true);
  assert.equal(deps.autopilotOn([]), false);
});

test('[48] kadan stop <잠든 역할>은 잠재움을 종료로 바꾼다 — 대화 번호·sleepHeldWorks를 옮겨 적고 업무는 풀지 않는다', () => {
  const w = world(), role = w.add('sup', {profile: 'supervisor'});
  const key = w.work(role);
  w.run([role], {force: true});
  const slept = w.stops(role)[0], lines = [];
  const result = stopRole({role, session: `kadan-${role}`, home: w.home, floor: w.floor, recordGone: true, log: line => lines.push(line), warn() {}});
  assert.equal(result.ok, true);
  assert.equal(result.sleepEnded, true);
  const ended = w.stops(role)[1];
  assert.deepEqual({kind: ended.kind, sessionGone: ended.sessionGone, sleepEnded: ended.sleepEnded, sleep: ended.sleep, conversation: ended.conversation,
    conversationStart: ended.conversationStart, sleepHeldWorks: ended.sleepHeldWorks},
  {kind: 'stop', sessionGone: true, sleepEnded: true, sleep: undefined, conversation: slept.conversation,
    conversationStart: slept.conversationStart, sleepHeldWorks: [{key, revision: 2}]});
  assert.equal(w.workNow(key).status, 'hold', '풀지 않는다');
  assert.deepEqual(lines, [`잠재움을 끝냄: kadan-${role} — 24시간 뒤 관계표 정리 대상 · 보류로 남는 업무 1개`]);
  assert.equal(sleepStop(readLedger(w.home), `kadan-${role}`), null, '이제 잠든 역할이 아니다');
  assert.equal(canReopen(readLedger(w.home), `kadan-${role}`, role), true, '종료로 바꿔도 같은 대화로 다시 열 수 있다');
  // 한 번 더 치면 지금의 "이미 꺼짐" 안내다.
  assert.equal(stopRole({role, session: `kadan-${role}`, home: w.home, floor: w.floor, recordGone: true, log() {}, warn() {}}).alreadyRecorded, true);
});

test('[49] kadan stop <꺼진 역할, 잠든 것 아님>은 지금 그대로다 — "이미 꺼짐으로 기록됨", 원장 줄 없음', () => {
  const w = world(), role = w.add();
  stopRole({role, session: `kadan-${role}`, home: w.home, floor: w.floor, lookup: w.deps.lookup, log() {}, warn() {}});
  const count = readLedger(w.home).length, lines = [];
  const result = stopRole({role, session: `kadan-${role}`, home: w.home, floor: w.floor, recordGone: true, log: line => lines.push(line), warn() {}});
  assert.deepEqual({ok: result.ok, alreadyRecorded: result.alreadyRecorded}, {ok: true, alreadyRecorded: true});
  assert.equal(readLedger(w.home).length, count);
  assert.match(lines[0], /^이미 꺼짐으로 기록됨: /);
});

test('[31] 자기 세션 넘김: 잠재우기는 `kadan sleep <역할> --self-stop-tail <JSON> [--force]`로 넘기고, stop의 넘김 인자는 그대로다', async () => {
  const {createSelfStop} = await import('../src/self-stop.mjs');
  const home = ledgerHome(), role = name('self'), session = `kadan-${role}`;
  const calls = [];
  const spawnFn = (exe, args) => { calls.push(args); return {pid: 4242, unref() {}, on() {}}; };
  createSelfStop(home, {spawnFn}, {command: 'sleep', extraArgs: ['--force']}).handoff({role, session});
  createSelfStop(home, {spawnFn}, {command: 'sleep'}).handoff({role, session});
  createSelfStop(home, {spawnFn}).handoff({role, session});
  const body = JSON.stringify({role, parentPid: process.pid});
  assert.deepEqual(calls.map(args => args.slice(1)), [
    ['sleep', role, '--self-stop-tail', body, '--force'],
    ['sleep', role, '--self-stop-tail', body],
    ['stop', role, '--self-stop-tail', body]]);
  assert.equal(calls.every(args => args[0] === CLI), true);
});

// PR-2 3라운드(검수 1836ce39-1, 감독 수정-5): 재우기는 답을 요청한 발령도 "답할 질문"으로 센다.
// 맥 알림·오늘 패널은 그 발령을 빼지만(N13) 재우기는 실패 닫힘이 우선이다 — 카드 판독이 실패해 pending-cards에서
// 빠지더라도 거절에 남아야 한다. (2라운드의 감독 결정 B "재우기에서도 뺀다"는 철회됐다.)
test('[1836ce39-1] 답을 요청한 발령만 남은 역할: pending-cards가 먼저이고 also에 waiting-questions도 실린다', () => {
  const w = world(), role = w.add(), asker = w.add();
  appendLedger({kind: 'send', mailId: 'd-1', dispatchId: 'd-1', role, session: `kadan-${role}`, taskId: 'card-a',
    by: 'boss', expectReply: true}, w.home);
  const result = w.run([role]);
  const refused = one(result);
  assert.equal(result.exitCode, 2);
  assert.deepEqual([refused.result, refused.code, ...refused.also.map(other => other.code)],
    ['refused', 'pending-cards', 'waiting-questions']);
  assert.deepEqual([refused.details, refused.also[0].details], [{cards: ['card-a']}, {count: 1}]);
  assert.deepEqual([w.stopped, w.stops(role)], [[], []], '--force 없이 재워지지 않는다');
  // 일반 질문(mail --expect-reply)은 지금처럼 센다: 발령 한 통 + 질문 한 통.
  new Mailbox(w.home, role).send({by: asker, message: '이 값이 맞나요?', expectReply: true, category: 'request'});
  const both = one(w.run([role]));
  assert.deepEqual([both.code, ...both.also.map(other => other.code)], ['pending-cards', 'waiting-questions']);
  assert.deepEqual(both.also[0].details, {count: 2});
});

test('[1836ce39-1] 발령의 짧은 ID가 저장소 사이에서 겹쳐 카드 판독이 모호해도 waiting-questions로 거절된다', () => {
  // 검수 재현: 정식 주소 없이 기록한 발령의 짧은 ID가 뒤에 두 저장소에서 겹치면 pending-cards가 그 카드를 세지 못한다.
  const w = world(), role = w.add(), id = name('amb-');
  const mail = {kind: 'send', mailId: `m-${id}`, dispatchId: `m-${id}`, role, session: `kadan-${role}`, taskId: id,
    by: 'boss', expectReply: true};
  appendLedger(mail, w.home);
  const cards = new CardStore(w.home);
  for (const repo of ['repo1', 'repo2']) {
    const card = cards.create({repo, id, repoPath: w.home, body: '# test'});
    if (repo === 'repo1') {
      cards.update(card.key, {status: 'assigned', role, board: 'test', scope: 'test', rallyId: 'test',
        rallyTitle: 'test', rallyRound: '1', rallyStep: 'implementation'}, {revision: 1, note: 'fixture'});
    }
  }
  assert.equal(taskIdentity(cards.listSummaries()).projectEntry(mail).taskConnection.state, 'ambiguous', '전제');
  const result = w.run([role]);
  const refused = one(result);
  assert.equal(result.exitCode, 2);
  // 4라운드(02924b33-1)부터는 판독이 모호한 발령도 pending-cards가 세므로 순서대로 그것이 먼저 온다.
  assert.deepEqual([refused.result, refused.code, refused.forceable, ...refused.also.map(other => other.code)],
    ['refused', 'pending-cards', true, 'waiting-questions']);
  assert.deepEqual([refused.details, refused.also[0].details], [{cards: [id], ambiguous: [id]}, {count: 1}]);
  assert.deepEqual([w.stopped, w.stops(role)], [[], []], '--force 없이 재워지지 않는다');
});

// PR-2 4라운드(검수 02924b33-1): 재우기는 실패 닫힘이다. 카드 판독이 모호한 발령은 끝났는지 확인할 수 없으므로
// 끝나지 않은 것으로 센다(pending-cards). 공용 카드 판독기는 그대로이고 재우기 판정만 그 결과를 받아 처리한다.
function ambiguousDispatch(w, role, more = {}) {
  const id = name('amb-');
  const mail = {kind: 'send', mailId: `m-${id}`, dispatchId: `m-${id}`, role, session: `kadan-${role}`, taskId: id,
    by: 'boss', ...more};
  appendLedger(mail, w.home);
  const cards = new CardStore(w.home);
  for (const repo of ['repo1', 'repo2']) {
    const card = cards.create({repo, id, repoPath: w.home, body: '# test'});
    if (repo === 'repo1') {
      cards.update(card.key, {status: 'assigned', role, board: 'test', scope: 'test', rallyId: 'test',
        rallyTitle: 'test', rallyRound: '1', rallyStep: 'implementation'}, {revision: 1, note: 'fixture'});
    }
  }
  assert.equal(taskIdentity(cards.listSummaries()).projectEntry(mail).taskConnection.state, 'ambiguous', '전제');
  return id;
}

test('[02924b33-1] 일반 발령의 짧은 ID가 저장소 사이에서 겹쳐 카드 판독이 모호해도 pending-cards로 거절된다', () => {
  const w = world(), role = w.add(), id = ambiguousDispatch(w, role);
  const before = readLedger(w.home).length;
  const result = w.run([role]);
  const refused = one(result);
  assert.equal(result.exitCode, 2);
  assert.deepEqual([refused.result, refused.code, refused.forceable, refused.also],
    ['refused', 'pending-cards', true, []]);
  assert.deepEqual(refused.details, {cards: [id], ambiguous: [id]}, 'details가 판독이 모호한 발령을 구분한다');
  assert.match(w.out.at(-1), new RegExp(`^거절\\(pending-cards\\): .*${id}.*카드 판독이 모호`));
  assert.deepEqual([w.stopped, w.stops(role), readLedger(w.home).length], [[], [], before], '정지 0·원장 무변화');
  // --force면 지금의 규칙대로 재운다(넘긴 코드가 잠재움 줄에 남는다).
  const forced = w.run([role], {force: true});
  assert.deepEqual([forced.exitCode, one(forced).result], [0, 'slept']);
  assert.deepEqual(w.stops(role).at(-1).sleepForced, ['pending-cards']);
});

test('[02924b33-1] 판독이 정상인 발령은 지금과 같고(모호 칸 없음), 판독이 끝난 카드의 완료만 세지 않는다', () => {
  // 카드가 한 저장소에만 있어 판독이 정상이면 pending-cards 거절이고 details에 ambiguous 칸이 없다.
  const w = world(), role = w.add(), id = name('one-');
  const cards = new CardStore(w.home);
  const card = cards.create({repo: 'repo1', id, repoPath: w.home, body: '# test'});
  cards.update(card.key, {status: 'assigned', role, board: 'test', scope: 'test', rallyId: 'test', rallyTitle: 'test',
    rallyRound: '1', rallyStep: 'implementation'}, {revision: 1, note: 'fixture'});
  appendLedger({kind: 'send', mailId: `m-${id}`, dispatchId: `m-${id}`, role, session: `kadan-${role}`, taskId: id,
    by: 'boss'}, w.home);
  const refused = one(w.run([role]));
  assert.deepEqual([refused.code, refused.details.cards.length, 'ambiguous' in refused.details],
    ['pending-cards', 1, false]);
  // 완료 표시가 붙으면 세지 않는다 — 재워진다.
  appendLedger({kind: 'done', role, session: `kadan-${role}`, taskId: id, result: 'ok', by: role}, w.home);
  assert.deepEqual([one(w.run([role])).result, w.stops(role).length], ['slept', 1]);
  // 판독이 모호한 발령은 같은 ID의 완료 표시가 뒤에 있어도 센다: 그 완료 표시도 어느 카드의 것인지 모른다.
  // (같은 짧은 ID로 온 발령이 둘이면 완료 표시 하나로는 둘 다 끝났다고 할 수 없다.)
  const other = w.add(), amb = ambiguousDispatch(w, other);
  appendLedger({kind: 'send', mailId: `m2-${amb}`, dispatchId: `m2-${amb}`, role: other, session: `kadan-${other}`,
    taskId: amb, by: 'boss'}, w.home);
  appendLedger({kind: 'done', role: other, session: `kadan-${other}`, taskId: amb, result: 'ok', by: other}, w.home);
  const still = one(w.run([other]));
  assert.deepEqual([still.result, still.code, still.details],
    ['refused', 'pending-cards', {cards: [amb], ambiguous: [amb]}]);
  assert.deepEqual([w.stopped.includes(`kadan-${other}`), w.stops(other)], [false, []]);
});

// PR-2 5라운드(검수 849e11a1-1): 판독이 모호한 발령은 인계로 넘어간 후임에게서도 센다.
// 공용 셈(workEntries)은 판독이 모호한 발령을 인계로 옮기지 않으므로 재우기 판정이 인계를 따로 따라간다.
const handover = (w, from, to, taskIds, more = {}) => appendLedger({kind: 'handover', phase: 'transferred',
  handoverId: name('h-'), from, to, taskIds, by: 'boss', ...more}, w.home);
const pendingOf = (w, role) => {
  const item = one(w.run([role]));
  return [item.result, item.code ?? null, item.details?.ambiguous ?? null];
};

test('[849e11a1-1] 옛 역할 앞 모호 발령을 확정 인계로 넘기면 새 역할의 재우기도 pending-cards로 거절된다', () => {
  const w = world(), old = w.add(), next = w.add(), third = w.add(), outsider = w.add();
  const id = ambiguousDispatch(w, old);
  handover(w, old, next, [id]);
  const result = w.run([next]);
  const refused = one(result);
  assert.equal(result.exitCode, 2);
  assert.deepEqual([refused.result, refused.code, refused.forceable, refused.details],
    ['refused', 'pending-cards', true, {cards: [id], ambiguous: [id]}]);
  assert.deepEqual([w.stopped, w.stops(next)], [[], []], '--force 없이 재워지지 않는다');
  // 옛 역할도 거절된다(실패 닫힘: 판독이 모호해 누구의 일인지 확정할 수 없으니 양쪽에서 센다).
  assert.deepEqual(pendingOf(w, old), ['refused', 'pending-cards', [id]]);
  // 인계가 이어지면(새 역할 → 그다음 역할) 그 후임에게서도 센다. 인계와 무관한 역할은 세지 않는다.
  handover(w, next, third, [id]);
  assert.deepEqual(pendingOf(w, third), ['refused', 'pending-cards', [id]]);
  assert.deepEqual(pendingOf(w, outsider), ['slept', null, null]);
});

test('[849e11a1-1] 인계가 확정되지 않았거나 그 발령을 담지 않았으면 후임에게 세지 않고, 원래 역할에는 남는다', () => {
  const w = world(), old = w.add(), requested = w.add(), unrelated = w.add();
  const id = ambiguousDispatch(w, old);
  handover(w, old, requested, [id], {phase: 'requested'});
  handover(w, old, unrelated, ['다른-카드']);
  assert.deepEqual(pendingOf(w, requested), ['slept', null, null], '진행 중인 인계');
  assert.deepEqual(pendingOf(w, unrelated), ['slept', null, null], '그 발령을 담지 않은 인계');
  assert.deepEqual(pendingOf(w, old), ['refused', 'pending-cards', [id]]);
});

test('[849e11a1-1] 판독이 정상인 발령의 인계는 지금과 같다: 후임만 거절되고(모호 칸 없음) 원래 역할은 재워진다', () => {
  const w = world(), old = w.add(), next = w.add(), id = name('one-');
  const cards = new CardStore(w.home);
  const card = cards.create({repo: 'repo1', id, repoPath: w.home, body: '# test'});
  cards.update(card.key, {status: 'assigned', role: old, board: 'test', scope: 'test', rallyId: 'test',
    rallyTitle: 'test', rallyRound: '1', rallyStep: 'implementation'}, {revision: 1, note: 'fixture'});
  appendLedger({kind: 'send', mailId: `m-${id}`, dispatchId: `m-${id}`, role: old, session: `kadan-${old}`, taskId: id,
    by: 'boss'}, w.home);
  handover(w, old, next, [id]);
  const refused = one(w.run([next]));
  assert.deepEqual([refused.code, refused.details.cards.length, 'ambiguous' in refused.details],
    ['pending-cards', 1, false]);
  assert.deepEqual(pendingOf(w, old), ['slept', null, null]);
});

test('[02924b33-1] 판독 실패의 다른 꼴(없는 정식 주소)도 끝나지 않은 카드로 센다', () => {
  const w = world(), role = w.add(), id = `repo-none/${name('gone-')}`;
  appendLedger({kind: 'send', mailId: `m-${id}`, dispatchId: `m-${id}`, role, session: `kadan-${role}`, taskId: id,
    by: 'boss'}, w.home);
  const mail = readLedger(w.home).find(entry => entry.mailId === `m-${id}`);
  const state = taskIdentity(new CardStore(w.home).listSummaries()).projectEntry(mail).taskConnection.state;
  assert.equal(state, 'missing-address', '전제');
  assert.deepEqual(pendingOf(w, role), ['refused', 'pending-cards', [id]]);
});

// PR-2 6라운드. (A) 0cce9d72-1: 판정과 끄기 사이에 든 일이 생기면 끄지 않는다(끄기 직전 든 일 재판정).
// (B) 9a187939-1: 판독이 모호한 발령의 인계 따라가기는 원장 순서에 기대지 않는다.
// 대화 번호 조회(판정 안의 느린 단계)가 도는 사이에 같은 역할로 새 카드가 발령되는 경합을 만든다.
function lateDispatch(w, role) {
  const lookup = w.deps.lookup, id = name('late-');
  let done = false;
  w.deps.lookup = input => {
    if (!done && input.session === `kadan-${role}`) {
      done = true;
      appendLedger({kind: 'send', mailId: `m-${id}`, dispatchId: `m-${id}`, role, session: `kadan-${role}`, taskId: id,
        by: 'boss'}, w.home);
    }
    return lookup(input);
  };
  return id;
}

test('[0cce9d72-1] 판정 뒤·끄기 전에 같은 역할로 새 카드가 발령되면 끄지 않고 pending-cards로 거절한다', () => {
  const w = world(), role = w.add(), id = lateDispatch(w, role);
  const result = w.run([role]);
  const refused = one(result);
  assert.equal(result.exitCode, 2);
  assert.deepEqual([refused.result, refused.code, refused.forceable, refused.details],
    ['refused', 'pending-cards', true, {cards: [id]}]);
  assert.deepEqual([w.stopped, w.stops(role), w.alive.has(`kadan-${role}`)], [[], [], true], '원장에 stop 없음·세션 살아 있음');
  // 그 뒤 다시 치면 처음 판정에서 같은 거절이다. --force면 지금의 규칙대로 재운다.
  assert.equal(one(w.run([role])).code, 'pending-cards');
  const other = world(), forcedRole = other.add();
  lateDispatch(other, forcedRole);
  const forced = other.run([forcedRole], {force: true});
  assert.deepEqual([forced.exitCode, one(forced).result, other.stops(forcedRole).length], [0, 'slept', 1]);
});

test('[0cce9d72-1] 자기 세션 재우기를 넘겨받은 쪽도 끄기 직전 재판정으로 거절한다', () => {
  const w = world(), role = w.add(), id = lateDispatch(w, role);
  const item = sleepOne({home: w.home, role, floor: w.floor, deps: w.deps, tail: true, log: () => {}, warn: () => {}});
  assert.deepEqual([item.result, item.code, item.details], ['refused', 'pending-cards', {cards: [id]}]);
  assert.deepEqual([w.stopped, w.stops(role)], [[], []]);
});

test('[9a187939-1] 확정 인계가 발령보다 원장에서 먼저 와도 판독이 모호한 발령은 후임에게서 센다(이어진 인계 포함)', () => {
  const w = world(), old = w.add(), next = w.add(), third = w.add(), id = name('amb-');
  // 인계 두 건(이어진 것이 먼저)이 발령보다 앞에 적힌 원장.
  handover(w, next, third, [id]);
  handover(w, old, next, [id]);
  const mail = {kind: 'send', mailId: `m-${id}`, dispatchId: `m-${id}`, role: old, session: `kadan-${old}`, taskId: id,
    by: 'boss'};
  appendLedger(mail, w.home);
  const cards = new CardStore(w.home);
  for (const repo of ['repo1', 'repo2']) cards.create({repo, id, repoPath: w.home, body: '# test'});
  assert.equal(taskIdentity(cards.listSummaries()).projectEntry(mail).taskConnection.state, 'ambiguous', '전제');
  for (const role of [next, third, old]) assert.deepEqual(pendingOf(w, role), ['refused', 'pending-cards', [id]], role);
});

// 잠재우기 PR-3 기대값 표 (다): `kadan sleep --list [--json]`. [K…]가 표의 줄이다.
// 명령을 실제로 띄우는 시험은 빈 격리 홈이거나(잠든 역할 없음) 실행 모델 설정이 없는 격리 홈이라 사용자 홈의 파일을 보지 않는다.
const listDeps = (w, more = {}) => ({listSessions: () => [...w.alive].map(session => ({session, alive: true})),
  settings: () => settingsWith(), modelChoices: () => new Map([['gpt-6-sol', ['low']]]),
  statCwd: () => ({isDirectory: () => true}), ...more});
function freshHome() {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-sleep-list-')));
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  return home;
}
const napLine = (home, role, minute, more = {}) => {
  const session = `kadan-${role}`, t = n => `2026-12-02T00:${String(n).padStart(2, '0')}:00.000Z`;
  appendLedger({kind: 'start', floor: 'tmux', role, session, panePid: '100', cmd: CODEX, cwd: '/gone/app-example',
    roleProfile: 'worker', by: 'boss', t: t(minute)}, home);
  appendLedger({kind: 'stop', role, session, by: '사람', sleep: true, conversation: ID, t: t(minute + 1), ...more}, home);
};

test('[K1][K3][K8] 잠든 역할이 없으면 --json은 빈 목록 본문, 사람용은 "잠든 역할 없음" — 서버 없이 종료 코드 0', () => {
  const home = freshHome();
  const json = cli(['--list', '--json'], {KADAN_HOME: home});
  assert.deepEqual([json.status, json.stderr], [0, '']);
  const body = JSON.parse(json.stdout);
  assert.deepEqual(Object.keys(body), ['collectedAt', 'sleeping']);
  assert.deepEqual(body.sleeping, []);
  assert.equal(Number.isFinite(Date.parse(body.collectedAt)), true);
  assert.equal(json.stdout.endsWith('}\n'), true, '한 덩어리와 줄바꿈');
  const plain = cli(['--list'], {KADAN_HOME: home});
  assert.deepEqual([plain.status, plain.stdout, plain.stderr], [0, '잠든 역할 없음\n', '']);
  assert.deepEqual(describeSleeping({sleeping: []}), ['잠든 역할 없음']);
});

test('[K2][K8][K9] 깨울 수 없는 항목이 있어도 종료 코드 0 — Autopilot 중 역할 세션에서도 읽고 원장에 쓰지 않는다', async () => {
  const home = freshHome();
  napLine(home, 'app-작업자', 1);
  appendLedger({kind: 'autopilot', phase: 'on', by: '사람', t: '2026-12-02T00:05:00.000Z'}, home);
  const {autopilotState} = await import('../src/autopilot.mjs');
  assert.equal(autopilotState(readLedger(home), Date.now()).on, true, 'Autopilot이 켜진 원장이다');
  const before = readLedger(home).length;
  const json = cli(['--list', '--json'], {KADAN_HOME: home, KADAN_ROLE: 'app-감독'});
  assert.equal(json.status, 0, json.stderr);
  const [item] = JSON.parse(json.stdout).sleeping;
  assert.deepEqual([item.role, item.wakeable, item.wakeBlock.code, item.sleptAt],
    ['app-작업자', false, 'cwd-missing', '2026-12-02T00:02:00.000Z']);
  assert.equal(Object.keys(item).length, 20);
  const plain = cli(['--list'], {KADAN_HOME: home});
  assert.equal(plain.status, 0);
  assert.match(plain.stdout, /^잠든 역할 1개\n {2}app-작업자 · \d\d-\d\d \d\d:\d\d · codex · 깨우기 불가\(cwd-missing\)\n깨우기: kadan wake <역할>\n$/);
  assert.equal(readLedger(home).length, before, '원장에 아무것도 쓰지 않는다');
});

test('[K2] --json 본문은 GET /api/dashboard/sleeping과 같은 함수가 만든다 — 같은 원장·같은 바깥 값이면 같은 본문', () => {
  const w = world(), parent = w.add('sup', {profile: 'conductor'}), child = w.add('w', {parent});
  w.parents[parent] = '@user';
  assert.equal(w.run([child, parent]).exitCode, 0);
  const now = () => Date.parse('2026-12-03T00:00:00.000Z');
  const deps = listDeps(w, {now, findPaths: () => assert.fail('codex는 대화 파일 확인 수단이 없다')});
  const mine = body => ({...body, sleeping: body.sleeping.filter(item => [child, parent].includes(item.role))});
  const listed = mine(sleepingListBody(w.home, deps));
  const served = mine(createDashboardSleepingReader(w.home, {...deps, readEntries: () => readLedger(w.home)})());
  assert.deepEqual(listed, served);
  assert.deepEqual(listed.sleeping.map(item => [item.role, item.wakeable, item.storedChecked, item.profile]),
    [[parent, true, false, 'conductor'], [child, true, false, 'worker']], '최신 먼저: 상위가 나중에 잠들었다');
  assert.equal(listed.collectedAt, '2026-12-03T00:00:00.000Z');
});

test('[K4] 사람용 줄: 역할마다 한 줄(이름·잠든 시각·실행기·깨우기), 0이 아닌 수만 붙이고 모르는 수는 ?로 적는다', () => {
  const item = (role, more = {}) => ({role, sleptAt: '2026-12-02T03:04:00.000Z', runner: 'claude', wakeable: true,
    wakeBlock: null, unreadMail: 0, waitingQuestions: 0, heldWorks: [], leftoverTab: null, ...more});
  const stamp = new Date('2026-12-02T03:04:00.000Z');
  const local = [stamp.getMonth() + 1, stamp.getDate()].map(n => String(n).padStart(2, '0')).join('-') + ' ' +
    [stamp.getHours(), stamp.getMinutes()].map(n => String(n).padStart(2, '0')).join(':');
  const lines = describeSleeping({sleeping: [
    item('app-가'),
    item('app-나', {wakeable: false, wakeBlock: {code: 'cwd-missing'}, unreadMail: 2, waitingQuestions: 1,
      heldWorks: [{key: 'app/work-example', revision: 3}], leftoverTab: {rottieTerminalId: 'tab-7'}}),
    item('app-다', {wakeable: null, wakeBlock: {code: 'unknown'}, runner: null, sleptAt: null, unreadMail: null,
      waitingQuestions: null}),
  ]});
  assert.deepEqual(lines, ['잠든 역할 3개',
    `  app-가 · ${local} · claude · 깨우기 가능`,
    `  app-나 · ${local} · claude · 깨우기 불가(cwd-missing) · 안 읽은 우편 2 · 답할 질문 1 · 보류 업무 1 · 남은 탭 tab-7`,
    '  app-다 · 시각 모름 · 실행기 모름 · 깨우기 확인 필요 · 안 읽은 우편 ? · 답할 질문 ?',
    '깨우기: kadan wake <역할>']);
});

test('[K5] 원장을 읽지 못하면 빈 목록이 아니라 실패다 — --json은 internal 객체 하나, 종료 코드 1', () => {
  const w = world();
  assert.throws(() => sleepingListBody(w.home, listDeps(w, {readEntries: () => { throw new Error('원장 읽기 실패'); }})),
    /원장 읽기 실패/);
  assert.throws(() => sleepingListBody(w.home, listDeps(w, {readEntries: () => [{broken: true, line: 1}]})), /원장 손상/);
  // 명령으로: 본 파일 없이 -wal만 남은 홈은 저장소 확인 오류다(tests/storage-init-race.test.mjs와 같은 꼴).
  const file = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-sleep-bad-'));
  fs.writeFileSync(path.join(file, 'kadan.sqlite-wal'), '');
  const json = cli(['--list', '--json'], {KADAN_HOME: file});
  assert.equal(json.status, 1);
  const body = JSON.parse(json.stdout);
  assert.deepEqual({ok: body.ok, result: body.result, code: body.code, forceable: body.forceable, sleeping: body.sleeping},
    {ok: false, result: 'failed', code: 'internal', forceable: false, sleeping: undefined});
  const plain = cli(['--list'], {KADAN_HOME: file});
  assert.deepEqual([plain.status, plain.stdout], [1, '']);
  assert.match(plain.stderr, /^오류: /);
});

test('[K6] --list에 역할 이름이나 --force를 같이 주면 usage — 아무도 재우지 않는다(이름을 --list의 값으로 삼키지 않는다)', () => {
  const w = world(), role = w.add();
  for (const args of [['--list', role], [role, '--list'], ['--list', '--force'], ['--list', role, '--force']]) {
    const json = cli([...args, '--json']);
    assert.equal(json.status, 1, args.join(' '));
    assert.deepEqual({code: JSON.parse(json.stdout).code, results: JSON.parse(json.stdout).results},
      {code: 'usage', results: undefined}, args.join(' '));
  }
  const plain = cli(['--list', role]);
  assert.deepEqual([plain.status, plain.stdout, plain.stderr.trim()], [1, '', SLEEP_USAGE]);
  assert.equal(w.stops(role).length, 0, '재우지 않았다');
});

test('[K10] 세션 목록을 읽지 못해도 본문은 같고 children.live만 null이다', () => {
  const w = world(), parent = w.add('sup', {profile: 'conductor'}), child = w.add('w', {parent});
  w.parents[parent] = '@user';
  assert.equal(w.run([parent], {force: true}).exitCode, 0);
  const file = path.join(w.home, `hierarchy-${parent}.json`);
  fs.writeFileSync(file, JSON.stringify({[parent]: '@user', [child]: parent}));
  appendLedger({kind: 'hierarchy-loaded', path: file, by: 'watch'}, w.home);
  const of = deps => sleepingListBody(w.home, deps).sleeping.find(item => item.role === parent);
  const known = of(listDeps(w));
  assert.deepEqual(known.children, {total: 1, live: 1, sleeping: 0});
  const unknown = of(listDeps(w, {listSessions: () => { throw new Error('tmux 응답 없음'); }}));
  assert.deepEqual(unknown, {...known, children: {total: 1, live: null, sleeping: 0}});
});

// 2라운드 수정(exec-1bef2edf) 기대값 표 F1·F3의 명령 쪽. 실제 명령을 격리 홈으로 띄운다.
test('[F1][F1-2][F1-3] 명령으로: 대화 파일이 든 폴더에 권한이 없으면 깨우기 확인 필요(unknown·stored)다', t => {
  const home = freshHome();
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-sleep-list-store-')));
  const project = path.join(root, 'projects', 'app-example'), cwd = path.join(root, 'work');
  fs.mkdirSync(project, {recursive: true});
  fs.mkdirSync(cwd);
  if (!chmodDenies(project)) return t.skip('권한 000이 막지 않는 환경이다(root)');
  const file = path.join(project, `${ID}.jsonl`);
  fs.writeFileSync(file, '{}\n');
  const settings = settingsWith();
  settings.runners.claude.models = [{model: 'opus-x', efforts: ['high']}];
  settings.runners.claude.conversation.stored = path.join(root, 'projects', '*', '{conversation}.jsonl');
  fs.writeFileSync(path.join(home, 'runner-settings.json'), JSON.stringify(settings));
  const role = 'app-작업자', session = `kadan-${role}`;
  appendLedger({kind: 'start', floor: 'tmux', role, session, panePid: '100', roleProfile: 'worker', by: 'boss',
    cmd: 'claude --model opus-x --effort high --dangerously-skip-permissions', cwd,
    t: '2026-12-02T00:01:00.000Z'}, home);
  appendLedger({kind: 'stop', role, session, by: '사람', sleep: true, conversation: ID,
    t: '2026-12-02T00:02:00.000Z'}, home);
  const wake = () => {
    const run = cli(['--list', '--json'], {KADAN_HOME: home});
    assert.equal(run.status, 0, run.stderr);
    const [item] = JSON.parse(run.stdout).sleeping;
    return [item.wakeable, item.storedChecked, item.wakeBlock?.code ?? null, item.wakeBlock?.details ?? null];
  };
  try {
    assert.deepEqual(wake(), [true, true, null, null], '권한이 있을 때');
    fs.chmodSync(project, 0);
    assert.deepEqual(wake(), [null, false, 'unknown', {check: 'stored', error: 'EACCES'}], 'F1');
    assert.match(cli(['--list'], {KADAN_HOME: home}).stdout, /app-작업자 · .* · claude · 깨우기 확인 필요\n/);
    fs.chmodSync(project, 0o700);
    assert.deepEqual(wake(), [true, true, null, null], 'F1-2: 권한을 되돌리면 깨울 수 있다');
    fs.renameSync(file, path.join(root, 'moved.jsonl'));
    assert.deepEqual(wake(), [false, true, 'conversation-file-missing', {reason: 'file-missing'}], 'F1-3');
  } finally { fs.chmodSync(project, 0o700); }
});

test('[F3] 명령으로: 옛 원장 영역에 종류(kind) 없는 줄이 있으면 목록이 아니라 실패다 — internal, 종료 코드 1', () => {
  for (const row of [{t: '2026-12-01T00:06:00Z'}, {broken: true, line: 7}]) {
    const home = freshHome();
    napLine(home, 'app-작업자', 1);
    assert.equal(cli(['--list', '--json'], {KADAN_HOME: home}).status, 0);
    appendStream(home, 'ledger.jsonl', row);
    const json = cli(['--list', '--json'], {KADAN_HOME: home});
    assert.equal(json.status, 1, JSON.stringify(row));
    const body = JSON.parse(json.stdout);
    assert.deepEqual({ok: body.ok, result: body.result, code: body.code, forceable: body.forceable,
      sleeping: body.sleeping}, {ok: false, result: 'failed', code: 'internal', forceable: false, sleeping: undefined});
    assert.match(body.message, /^원장 손상/);
    const plain = cli(['--list'], {KADAN_HOME: home});
    assert.deepEqual([plain.status, plain.stdout], [1, '']);
    assert.match(plain.stderr, /^오류: 원장 손상/);
  }
});
