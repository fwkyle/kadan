// Why: 끄는 사이 같은 이름의 새 세대가 떴는데 옛 세대를 끈 stop이 늦게 적히면, 새 세대가 꺼진 것으로 읽혔다(KDN-TODO-853).
// stop의 stopOf(끈 세대를 띄운 start의 지문)로 어느 세대를 껐는지 가른다. 지문 없는 옛 stop은 예전 그대로 읽는다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {stopRole} from '../src/role-stop.mjs';
import {sessionOwner} from '../src/session-ownership.mjs';
import {advanceStart, intendedStop, lastLifecycle, lastLifecycleOfRole, lifecycleFold, sleepStop, startDigest, stopOfFor,
  withoutLateStops} from '../src/lifecycle-tail.mjs';
import {buildTree} from '../src/cli-tree.mjs';
import {canReopen, reopenSource} from '../src/reopen.mjs';
import {classifySleepTarget} from '../src/sleep-check.mjs';
import {planHierarchyPrune} from '../src/hierarchy-prune.mjs';
import {soloGeneration} from '../src/solo-mail.mjs';
import {collectRoles} from '../src/watch-roles.mjs';
import {watchRoleState} from '../src/watch-role-facts.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {createDashboardRolesReader} from '../src/dashboard-roles.mjs';
import {withDashState} from '../src/dashboard-state-store.mjs';
import {createMailGenerations} from '../src/mail-generation.mjs';
import {scanSleeping} from '../src/sleeping-questions.mjs';
import {inspectCardSendIdentity} from '../src/ai-identity.mjs';
import {mailboxLetters} from '../src/mailbox-state.mjs';
import {mailReminderCandidates, withMailboxView} from '../src/mail-view.mjs';
import {guardedSend} from '../src/cli-guarded-send.mjs';
import {buildLaunchIndex, modelAt} from '../src/card-worktime.mjs';
import {readSendLedgerNarrow, readRecoveryLedger} from '../src/ledger.mjs';

const role = 'gen-작업자', session = `kadan-${role}`;
const launch = (n, extra = {}) => ({kind: 'start', role, session, floor: 'tmux', panePid: String(n * 111), roleProfile: 'worker',
  cmd: `codex --model m-${n}`, cwd: os.tmpdir(), outputLog: `/qa/gen-${n}/output.log`, by: '감독', ...extra});
const retyped = n => ({kind: 'start', role, session, floor: 'tmux', panePid: String(n * 111), window: 'hidden', by: '감독'});
function fixture(...rows) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-stop-gen-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  for (const row of rows) appendLedger(row, home);
  return home;
}
const conversation = '0197aaaa-1111-4222-8333-444455556666';

// 실제 stopRole: 끄기 직전 마지막 PID 읽기와 끄기 사이에 새 세대가 뜬다(exec-8d076e4e order.test.mjs의 timing='after').
function raceStop() {
  const home = fixture(launch(1));
  let pid = '111', reads = 0;
  const floor = {name: 'tmux', alive: () => true, stop: () => {},
    pid: () => {
      const seen = pid;
      if (++reads === 2) {
        appendLedger({kind: 'stop', role, session, by: '사람'}, home);
        appendLedger(launch(2), home);
        pid = '222';
      }
      return seen;
    }};
  const result = stopRole({role, session, home, floor, log: () => {}, warn: () => {}, lookup: () => ({conversation})});
  assert.equal(result.ok, true, result.message);
  assert.equal(reads, 2);
  const entries = readLedger(home);
  assert.deepEqual(entries.map(e => e.kind), ['start', 'stop', 'start', 'stop']);
  return {home, entries};
}

test('853 재현: 새 세대가 뜬 뒤 늦게 적힌 옛 stop은 새 세대를 끈 것으로 읽지 않는다', () => {
  const {entries} = raceStop();
  assert.equal(sessionOwner(entries, session, role).start?.panePid, '222');
  assert.equal(intendedStop(entries, session), false);
  assert.equal(entries.reduce((state, e) => advanceStart(state, e), null).stopped, false);
  assert.equal(entries.at(-1).stopOf, startDigest(entries[0]), '끄기 전에 확인한 세대를 적는다(끈 뒤의 새 세대가 아니라)');
});

// 판독기마다 "이 역할이 꺼진 것으로 읽는가"(참=꺼짐). 실제 원장에 적고 각 판독기의 실제 읽기 길로 읽는다.
function readsOff(home) {
  const entries = readLedger(home), last = lastLifecycle(entries, session);
  const pid = '222', sessions = [{session, pid, alive: true}];
  const floor = {name: 'tmux', alive: () => false, pid: () => pid, list: () => sessions, read: () => ''};
  const fold = entries.filter(e => ['start', 'stop'].includes(e.kind)).reduce((state, e) => (lifecycleFold.apply(state, e), state), lifecycleFold.init());
  const mail = createMailGenerations();
  // 늦은 stop이 세대를 끊으면 뒤에 온 같은 PID의 다시 연 start가 새 세대(경계)로 세어진다.
  entries.forEach((e, i) => mail.apply(e, i));
  const count = mail.generationOf(role);
  mail.apply(retyped(2), entries.length);
  const cards = [], reader = createWatchMailReader(home, null, {readCards: () => cards});
  const watched = reader.project(reader.readEntries(), cards);
  const now = Date.parse('2030-01-01T00:00:00Z');
  const pruned = planHierarchyPrune({table: {[role]: '@user'}, entries, cards: [], works: [], sessions: [], now});
  const target = classifySleepTarget({role, session, floor, entries});
  const reads = {
    sessionOwner: sessionOwner(entries, session, role).start === null,
    narrowOwner: sessionOwner(readSendLedgerNarrow(home), session, role).start === null,
    recoveryOwner: sessionOwner(readRecoveryLedger(home, ['start', 'stop']), session, role).start === null,
    intendedStop: intendedStop(entries, session),
    sleepStop: sleepStop(entries, session) !== null,
    lastOfRole: lastLifecycleOfRole(entries, session, role).kind === 'stop',
    advanceStart: entries.reduce((state, e) => advanceStart(state, e), null).stopped,
    fold: fold.session.get(session).entry.kind === 'stop' && fold.role.get(role).entry.kind === 'stop' && fold.launch.get(session).stopped,
    lastIsStop: last.kind === 'stop',
    watchRoles: !generationSeen(entries),
    watchRoleState: !watchRoleState(watched, cards).generations.has(session),
    tree: buildTree(entries, {}).flatMap(board => board.roles).find(item => item.role === role).intendedStop,
    mailGeneration: mail.generationOf(role) !== count,
    reopen: canReopen(entries, session, role),
    sleepTarget: target.kind === 'asleep',
    prune: pruned.removeCount === 1 || pruned.retain.some(item => item.reason === '잠재움'),
    dashState: withDashState(home, view => view.sessionLaunches().get(session).stopped),
    solo: soloGeneration(entries, session).state !== 'on',
    sleeping: scanSleeping(entries).last.get(session).entry.kind === 'stop',
    identity: !inspectCardSendIdentity({entries, session, currentPid: pid}).ok,
  };
  // 역할 창구는 끔 표시를 직접 보이지 않는다: 세대가 끊겼으면 다시 연 start 뒤에 띄운 기록의 모델을 잃는다.
  appendLedger(retyped(2), home);
  for (const [name, options] of [['역할창구(상태표)', {}], ['역할창구(배열)', {readEntries: () => readLedger(home)}]]) {
    const live = createDashboardRolesReader(home, {listSessions: () => sessions, ...options})().live;
    reads[name] = live.find(item => item.role === role).model !== 'm-2';
  }
  return reads;
}
// watch-roles.mjs의 배열 길: 지금 세대에 보낸 발령만 관찰에 남는다. 세대가 비면 뒤에 보낸 발령이 붙지 않는다.
function generationSeen(entries) {
  const sent = {kind: 'send', role, session, taskId: 'task', mailId: 'probe', baselineMarkers: [], t: '2029-01-01T00:00:00Z'};
  const floor = {list: () => [{session, pid: '222'}], read: () => 'KADAN:DONE task ok\n'};
  const {observations: observed} = collectRoles(floor, [...entries, sent], null, null, {hookHome: os.tmpdir()});
  return observed.get(session).completionDispatches.size > 0;
}
const sleepOf = (start, extra = {}) => ({kind: 'stop', role, session, by: '사람', sleep: true, conversation,
  conversationStart: startDigest(start), ...extra});
const all = value => reads => assert.deepEqual(reads, Object.fromEntries(Object.keys(reads).map(name => [name, value])));

test('853: 늦은 옛 stop 뒤에도 모든 판독기가 새 세대를 켜진 것으로 읽는다', () => {
  for (const middle of [[], [retyped(2)]]) {
    const home = fixture(launch(1), launch(2), ...middle);
    const first = readLedger(home)[0];
    appendLedger(sleepOf(first, stopOfFor([first], session)), home);
    assert.throws(() => reopenSource(readLedger(home), session, role), /마지막 기록이 stop이 아니다/u);
    all(false)(readsOff(home));
  }
});

test('853: 정상 stop·다시 연 start 뒤 stop·지문 없는 옛 stop은 모든 판독기가 예전처럼 꺼진 것으로 읽는다', () => {
  const cases = {
    정상: [[launch(2)], true], '다시 연 뒤': [[launch(2), retyped(2)], true], '옛 stop': [[launch(1), launch(2)], false],
    '옛 stop, 다시 연 뒤': [[launch(1), launch(2), retyped(2)], false],
    '앞 세대가 있는 정상': [[launch(1), launch(2), retyped(2)], true],
  };
  for (const [name, [rows, stamped]] of Object.entries(cases)) {
    const home = fixture(...rows), entries = readLedger(home);
    const launched = entries.findLast(e => e.cmd);
    if (stamped) assert.equal(stopOfFor(entries, session).stopOf, startDigest(launched), name);
    appendLedger(sleepOf(launched, stamped ? stopOfFor(entries, session) : {}), home);
    assert.equal(withoutLateStops(readLedger(home)).length, entries.length + 1, name);
    all(true)(readsOff(home));
  }
});

test('853: 명령을 모르는 세대(명령 없이 시작)도 자기 stop은 그 세대의 종료로 읽는다', () => {
  const bare = {kind: 'start', role, session, floor: 'tmux', panePid: '333', by: '감독'};
  for (const rows of [[bare], [bare, bare], [launch(1), bare]]) {
    const home = fixture(...rows), entries = readLedger(home);
    appendLedger({kind: 'stop', role, session, by: '사람', ...stopOfFor(entries, session)}, home);
    const after = readLedger(home);
    assert.equal(intendedStop(after, session), true);
    assert.equal(sessionOwner(after, session, role).start, null);
    assert.equal(withDashState(home, view => view.sessionLaunches().get(session).stopped), true);
  }
});

test('853: 저장된 상태에 한 줄씩 이어 적용해도 처음부터 읽은 것과 같다(대시보드·감시·우편)', () => {
  const home = fixture(launch(1));
  const cards = [], reader = createWatchMailReader(home, null, {readCards: () => cards});
  const seen = () => [withDashState(home, view => view.sessionLaunches().get(session).stopped),
    !watchRoleState(reader.project(reader.readEntries(), cards), cards).generations.has(session)];
  assert.deepEqual(seen(), [false, false]);
  const first = readLedger(home)[0], late = sleepOf(first, stopOfFor([first], session));
  appendLedger(launch(2), home);
  assert.deepEqual(seen(), [false, false]);
  appendLedger(late, home);
  assert.deepEqual(seen(), [false, false], '늦은 stop 한 줄만 이어 적용');
  appendLedger({kind: 'stop', role, session, by: '사람', ...stopOfFor(readLedger(home), session)}, home);
  assert.deepEqual(seen(), [true, true], '자기 stop');
});

// 검수 4d6e9549-1: 새 명령으로 띄운 세대가 우연히 같은 PID를 받아도 앞 세대의 재사용이 아니다.
test('853: 같은 PID로 새 명령을 띄운 세대는 옛 AI 신원과 옛 우편을 물려받지 않는다', () => {
  const letter = {kind: 'send', mailId: 'old', mailRule: 1, keyDelivery: 'sent', role, session, by: '감독'};
  for (const [name, middle, last] of [['종료 먼저', 'stop', null], ['늦은 종료', null, 'stop'], ['종료 기록 없음', null, null]]) {
    const home = fixture(launch(1)), first = readLedger(home)[0], stop = {kind: 'stop', role, session, stopOf: startDigest(first)};
    appendLedger(letter, home);
    // 저장된 보기를 앞 세대까지 만들어 두고 그 뒤를 이어 적용한다.
    const stored = () => withMailboxView(home, store => mailReminderCandidates(store).length);
    assert.equal(stored(), 1, name);
    if (middle) appendLedger(stop, home);
    appendLedger(launch(2, {panePid: '111'}), home);
    if (last) appendLedger(stop, home);
    const entries = readLedger(home);
    assert.equal(inspectCardSendIdentity({entries, session, currentPid: '111'}).model, 'm-2', name);
    assert.deepEqual(mailboxLetters(entries, role).map(e => e.previousGeneration), [true], name);
    assert.equal(stored(), 0, `${name}: 저장된 보기도 같다`);
    // 명령 없이 다시 연 것은 그대로 같은 세대다.
    appendLedger({...retyped(2), panePid: '111'}, home);
    appendLedger({...letter, mailId: 'new'}, home);
    assert.equal(inspectCardSendIdentity({entries: readLedger(home), session, currentPid: '111'}).model, 'm-2', name);
    assert.equal(stored(), 1, name);
    assert.deepEqual(mailboxLetters(readLedger(home), role).map(e => e.previousGeneration), [true, false], name);
  }
});

// 검수 4d6e9549-2·da242b52-2
test('853: 늦은 stop 뒤에도 새 세대의 시작 프로필로 역할 지침을 붙인다', () => {
  const sendTo = home => guardedSend({floor: {name: 'tmux', alive: () => true, pid: () => '222', read: () => '', send: () => ({})},
    session, role, message: '안녕', home, env: {KADAN_HOME: home}});
  for (const late of [false, true]) {
    const home = fixture(launch(1, {roleProfile: 'reviewer'}), launch(2, {roleProfile: 'reviewer'}));
    if (late) appendLedger({kind: 'stop', role, session, stopOf: startDigest(readLedger(home)[0])}, home);
    const sent = sendTo(home);
    assert.deepEqual([sent.roleInstructions.status, sent.roleProfile], ['applied', 'reviewer'], `늦은 stop ${late}`);
  }
});

// 검수 4d6e9549-5·da242b52-4
test('853: 늦은 stop은 새 세대의 작업 시간 구간을 닫지 않고, 자기 stop은 닫는다', () => {
  const t = n => new Date(Date.UTC(2026, 11, 31, 0, n)).toISOString();
  const first = launch(1, {t: t(0)}), old = {kind: 'stop', role, session, t: t(1)}, second = launch(2, {t: t(2)});
  const late = {kind: 'stop', role, session, stopOf: startDigest(first), t: t(3)};
  const at = Date.parse(t(4)), rows = [first, old, second];
  assert.equal(modelAt(buildLaunchIndex(rows), role, at).model, 'm-2');
  assert.equal(modelAt(buildLaunchIndex([...rows, late]), role, at).model, 'm-2');
  for (const own of [{...late, stopOf: startDigest(second)}, {...late, stopOf: undefined}]) {
    assert.equal(modelAt(buildLaunchIndex([...rows, own]), role, at).reason, 'no-launch');
  }
});
