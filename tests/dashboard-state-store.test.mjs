// 대시보드 상태표(dashboard-state-store.mjs) 전환의 동등성 대조: 같은 홈에서 옛 원장 배열 경로(주입·전체 읽기)와
// 새 상태표 경로의 결과가 같고, 새 경로는 원장 증분 판독기(readLedgerIncremental)를 한 번도 올리지 않는다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {appendLedger, readLedger, saveMailBody} from '../src/ledger.mjs';
import {startDigest} from '../src/lifecycle-tail.mjs';
import {createDatabase, writeStorageMarker, appendStream, storagePath, databaseIdentity} from '../src/storage.mjs';
import {readLedgerIncremental, incrementalInfo, resetIncremental} from '../src/ledger-incremental.mjs';
import {readLedgerState} from '../src/ledger-domains.mjs';
import {ledgerViewPath} from '../src/ledger-view-store.mjs';
import {readLedgerViewPage} from '../src/ledger-view.mjs';
import {withDashState, dashFact, ROW, DASH_STATE_VERSION} from '../src/dashboard-state-store.mjs';
import {createDashboardRolesReader} from '../src/dashboard-roles.mjs';
import {createDashboardSleepingReader} from '../src/dashboard-sleeping.mjs';
import {stateRows, operationsFlowDetail, operationsFlowMail, operationsFlowSummaries, readOperationsFlowInputs,
  operationsFlowIndex, handleOperationsFlow} from '../src/operations-flow.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {CardStore} from '../src/card-store.mjs';
import {localSupers} from '../src/board-data.mjs';
import {storageSnapshot, storageTransaction, storageVersion} from '../src/storage.mjs';
import {dashboardFixture} from './helpers/dashboard-fixture.mjs';
import {activeHierarchyPath} from '../src/hierarchy-register.mjs';
import {superProfiles} from '../src/super-role.mjs';
import {isMailTransfer} from '../src/mail-routing.mjs';

const homes = [];
process.once('exit', () => { for (const dir of homes) fs.rmSync(dir, {recursive: true, force: true}); });
function makeHome() {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-dash-state-')));
  createDatabase(home);writeStorageMarker(home, 'sqlite');homes.push(home);
  return home;
}
const minute = n => new Date(Date.UTC(2026, 11, 21, 0, n)).toISOString();
const table = home => {
  const file = path.join(home, 'hierarchy.json');
  fs.writeFileSync(file, JSON.stringify({'app-감독': '@user', 'app-작업자': 'app-감독', 'app-잠꾸러기': 'app-감독'}));
  return file;
};
// 판독기들이 쓰는 종류를 골고루 담은 원장: 옛 원문 줄, 재시작, 재움, 관계표, autopilot, 확정 인계, 우편·완료·감시 호출.
function fill(home) {
  appendStream(home, 'ledger.jsonl', {kind: 'start', role: 'app-옛역할', session: 'kadan-app-옛역할', t: minute(0)});
  appendStream(home, 'ledger.jsonl', {kind: 'send', role: 'app-옛역할', taskId: 'old-1', t: minute(0)});
  appendLedger({kind: 'hierarchy-loaded', path: table(home), by: 'watch', t: minute(1)}, home);
  appendLedger({kind: 'start', role: 'app-감독', session: 'kadan-app-감독', panePid: 10, roleProfile: 'conductor',
    cmd: 'claude --model claude-opus-5-5', cwd: '/work/app', t: minute(2)}, home);
  appendLedger({kind: 'start', role: 'app-작업자', session: 'kadan-app-작업자', panePid: 11, roleProfile: 'worker',
    cmd: 'claude --model claude-sonnet-5-5', cwd: '/work/app', t: minute(3)}, home);
  appendLedger({kind: 'start', role: 'app-작업자', session: 'kadan-app-작업자', panePid: 12, roleProfile: 'worker-hard',
    cmd: 'claude --model claude-opus-5-5', cwd: '/work/app2', t: minute(4)}, home);
  appendLedger({kind: 'start', role: 'app-잠꾸러기', session: 'kadan-app-잠꾸러기', panePid: 13, roleProfile: 'worker',
    cmd: 'claude --model claude-sonnet-5-5', cwd: '/work/app', t: minute(5)}, home);
  appendLedger({kind: 'stop', role: 'app-잠꾸러기', session: 'kadan-app-잠꾸러기', by: '사람', sleep: true,
    conversation: 'conv-1', repoRoot: '/work/app', t: minute(6)}, home);
  appendLedger({kind: 'autopilot', phase: 'on', by: '사람', t: minute(7)}, home);
  appendLedger({kind: 'send', mailId: 'm-1', role: 'app-잠꾸러기', by: 'app-감독', expectReply: true, t: minute(8)}, home);
  appendLedger({kind: 'send', transport: 'mailbox', mailId: 'm-2', role: 'app-잠꾸러기', by: 'app-감독', t: minute(9)}, home);
  appendLedger({kind: 'send', mailId: 'm-3', role: 'app-작업자', by: 'app-감독', taskId: 'card-1', t: minute(10)}, home);
  appendLedger({kind: 'mail-read', mailId: 'm-3', role: 'app-작업자', by: 'app-작업자', t: minute(11)}, home);
  appendLedger({kind: 'done', role: 'app-작업자', session: 'kadan-app-작업자', taskId: 'card-1', result: 'ok',
    t: minute(12)}, home);
  appendLedger({kind: 'handover', phase: 'transferred', handoverId: 'h-1', from: 'app-감독', to: 'app-감독2',
    taskIds: ['card-1'], t: minute(13)}, home);
  appendLedger({kind: 'watch-ai-call', role: 'app-작업자', taskId: 'card-1', t: minute(14)}, home);
  for (let i = 0; i < 5; i++) appendLedger({kind: 'watch-cycle', by: 'watch', t: minute(15 + i)}, home);
}
const sessions = () => [{session: 'kadan-app-감독', alive: true, pid: 10}, {session: 'kadan-app-작업자', alive: true, pid: 12}];
const noTime = ({collectedAt, ...value}) => value;
// 운영 흐름 목록이 쓰는 후속 판정 재료(ROW.work)와 같은 조건.
const WORK = e => ['send', 'done'].includes(e.kind) && (e.executionKey || e.taskId) || e.kind === 'handover' ||
  e.kind === 'watch-ai-call';
const workRows = home => withDashState(home, view => view.workRows());
const sleepingReader = (home, readEntries) => createDashboardSleepingReader(home, {
  ...(readEntries ? {readEntries} : {}), listSessions: sessions, settings: () => ({}), now: () => Date.parse(minute(30)),
  modelChoices: () => [], statCwd: () => ({ok: true}), exists: () => false, findPaths: () => [], homeDir: '/home/example'});

function sameEverything(home) {
  resetIncremental();
  const roles = createDashboardRolesReader(home, {listSessions: sessions, now: () => 0})();
  const sleeping = sleepingReader(home)();
  const facts = {
    hierarchy: dashFact(home, v => v.lastHierarchyPath(), () => 'x'),
    autopilot: dashFact(home, v => v.lastAutopilot(), () => 'x'),
    start: dashFact(home, v => v.sessionStart('kadan-app-작업자'), () => 'x'),
    profiles: dashFact(home, v => v.roleProfiles(), () => 'x'),
    transferred: dashFact(home, v => v.rows(ROW.transferred), () => 'x'),
  };
  const operations = workRows(home);
  assert.equal(incrementalInfo(home), null, '상태표 경로는 원장 증분 판독기를 올리지 않는다');

  const entries = readLedger(home);
  assert.deepEqual(noTime(roles), noTime(createDashboardRolesReader(home, {listSessions: sessions, now: () => 0,
    readEntries: () => readLedgerIncremental(home)})()));
  assert.deepEqual(noTime(sleeping), noTime(sleepingReader(home, () => readLedger(home))()));
  assert.deepEqual(facts, {
    hierarchy: activeHierarchyPath(entries),
    autopilot: [...entries].reverse().find(e => e?.kind === 'autopilot') ?? null,
    start: entries.findLast(e => e.kind === 'start' && e.session === 'kadan-app-작업자'),
    profiles: superProfiles(entries),
    transferred: entries.filter(e => e?.kind === 'handover' && e.phase === 'transferred'),
  });
  assert.deepEqual(operations, stateRows(readLedgerState(home)).filter(WORK));
  return {roles, sleeping, operations};
}

test('상태표 경로는 옛 원장 배열 경로와 같은 값을 내고 원장 증분 판독기를 올리지 않는다', () => {
  const home = makeHome();
  fill(home);
  const {roles, sleeping, operations} = sameEverything(home);
  // 값이 실제로 채워졌는지(빈 값끼리 같다는 거짓 통과 방지).
  assert.deepEqual(roles.live.map(r => [r.role, r.profile, r.parent, r.pidState]),
    [['app-감독', 'conductor', '@user', 'match'], ['app-작업자', 'worker-hard', 'app-감독', 'match']]);
  assert.deepEqual(sleeping.sleeping.map(s => [s.role, s.unreadMail, s.waitingQuestions]), [['app-잠꾸러기', 1, 1]]);
  assert.ok(operations.some(e => e.ledgerRef === 'ledger:legacy:2') && operations.some(e => e.kind === 'watch-ai-call'));
  assert.ok(!operations.some(e => e.mailId === 'm-2'), '일반 우편(실행 주소 없음)은 목록 재료에 없다');
  // 새 사건이 붙으면 꼬리만 따라잡는다(깨운 역할은 잠든 목록에서 빠진다).
  appendLedger({kind: 'start', role: 'app-잠꾸러기', session: 'kadan-app-잠꾸러기', panePid: 14, roleProfile: 'worker',
    cmd: 'claude --model claude-sonnet-5-5', cwd: '/work/app', t: minute(40)}, home);
  assert.deepEqual(sameEverything(home).sleeping.sleeping, []);
});

test('혼합 버전: 상태표를 모르는 다른 조회가 캐시를 먼저 진행시켜도 꼬리만 따라잡고, 잠금은 holdRows마다 나눠 쥔다', () => {
  const home = makeHome();
  fill(home);
  sameEverything(home);
  appendLedger({kind: 'hierarchy-loaded', path: table(home), by: 'watch', t: minute(50)}, home);
  appendLedger({kind: 'start', role: 'app-새역할', session: 'kadan-app-새역할', roleProfile: 'reviewer', t: minute(51)}, home);
  // 옛 판독기처럼 상태표를 건드리지 않는 조회가 조회 캐시를 끝까지 진행시킨다.
  readLedgerViewPage(home, {limit: 1});
  sameEverything(home);
  // 처음부터 다시 만들 때 작은 holdRows로 여러 번 나눠 커밋해도 결과가 같다.
  const db = new DatabaseSync(ledgerViewPath(home));
  db.exec('DELETE FROM dash_state_meta');db.close();
  let calls = 0;
  const profiles = withDashState(home, view => { calls++;return view.roleProfiles(); }, {holdRows: 3});
  assert.equal(calls, 1);
  assert.deepEqual(profiles, superProfiles(readLedger(home)));
  sameEverything(home);
});

test('저장 위치가 캐시 끝보다 앞이거나(되감김) 판이 다르면 dash 표만 비우고 다시 만든다', () => {
  const home = makeHome();
  fill(home);
  sameEverything(home);
  for (const patch of [meta => ({...meta, position: meta.position + 999}), meta => ({...meta, version: 99}),
    meta => ({...meta, generation: 'other'})]) {
    const db = new DatabaseSync(ledgerViewPath(home));
    const saved = JSON.parse(db.prepare('SELECT value FROM dash_state_meta WHERE id=1').get().value);
    db.prepare('UPDATE dash_state_meta SET value=? WHERE id=1').run(JSON.stringify(patch(saved)));
    db.exec("INSERT OR REPLACE INTO dash_last VALUES('autopilot', 1)");
    db.close();
    sameEverything(home);
  }
});

test('판 6 상태표가 앞 세대의 늦은 stop으로 끝났다고 적어 둔 세션은 판 7에서 다시 만들어져 살아 있는 세대로 읽힌다', () => {
  const home = makeHome(), role = 'app-작업자', session = `kadan-${role}`;
  for (const panePid of [11, 12]) {
    appendLedger({kind: 'start', role, session, panePid, cmd: 'claude --model claude-opus-5-5', cwd: '/work/app', t: minute(panePid)}, home);
  }
  const [first, second] = readLedger(home);
  // 둘째 세대가 뜬 뒤에야 적힌 첫 세대의 종료.
  appendLedger({kind: 'stop', role, session, stopOf: startDigest(first), t: minute(13)}, home);
  const read = () => withDashState(home, view => {
    const state = view.sessionLaunches().get(session);
    return {build: view.build, stopped: state.stopped, pid: state.launch?.panePid};
  });
  const saveAs = version => {
    const db = new DatabaseSync(ledgerViewPath(home));
    const meta = JSON.parse(db.prepare('SELECT value FROM dash_state_meta WHERE id=1').get().value);
    db.prepare('UPDATE dash_state_meta SET value=? WHERE id=1').run(JSON.stringify({...meta, version}));
    db.prepare('UPDATE dash_session_launch SET stopped=1 WHERE session=?').run(session);
    db.close();
  };
  const fresh = read();
  assert.deepEqual([fresh.stopped, fresh.pid], [false, second.panePid]);
  saveAs(DASH_STATE_VERSION);
  assert.deepEqual(read(), {...fresh, stopped: true}, '판이 같으면 저장된 값을 그대로 쓴다(이 시험이 저장본을 읽는다는 확인)');
  saveAs(6);
  const rebuilt = read();
  assert.notEqual(rebuilt.build, fresh.build, '비우고 다시 만든다');
  assert.deepEqual([rebuilt.stopped, rebuilt.pid], [false, second.panePid]);
});

test('손상 줄이 있으면 상태표 경로도 옛 경로와 같은 오류(roles 503·잠든 목록 실패·운영 흐름 원장 손상)를 낸다', () => {
  const home = makeHome();
  fill(home);
  sameEverything(home);
  appendStream(home, 'ledger.jsonl', {broken: true, line: 3});
  resetIncremental();
  assert.throws(() => createDashboardRolesReader(home, {listSessions: sessions})(), error => error.status === 503);
  assert.throws(() => sleepingReader(home)(), /원장 손상/);
  // 운영 흐름: 손상이면 상태표를 쓰지 않고 옛 전체 읽기로 같은 거절을 낸다.
  assert.equal(withDashState(home, view => view.operationsCorrupt), true);
  assert.equal(incrementalInfo(home), null);
});

// 같은 파일·같은 끝 사건 번호로 다른 내용을 덮어쓴 제자리 복원: 조회 캐시 대조가 세대를 바꾸고 dash 표도 다시 만든다.
test('제자리 복원(파일 식별값·끝 사건 번호 같음)에도 상태표가 새 원장과 같은 값을 낸다', () => {
  const home = makeHome(), other = makeHome();
  fill(home);fill(other);
  appendLedger({kind: 'start', role: 'app-작업자', session: 'kadan-app-작업자', panePid: 99, roleProfile: 'reviewer',
    t: minute(30)}, home);
  appendLedger({kind: 'start', role: 'app-감독', session: 'kadan-app-감독', panePid: 98, roleProfile: 'super',
    t: minute(30)}, other);
  sameEverything(home);
  for (const dir of [home, other]) {
    const db = new DatabaseSync(storagePath(dir));db.exec('PRAGMA wal_checkpoint(TRUNCATE)');db.close();
  }
  const id = databaseIdentity(home);
  fs.writeFileSync(storagePath(home), fs.readFileSync(storagePath(other)));
  assert.equal(databaseIdentity(home), id, '파일 식별값이 같은 제자리 복원이다');
  const after = sameEverything(home);
  assert.equal(after.roles.live.find(r => r.role === 'app-감독').profile, 'super');
});

// 우편 수 경계: 이전 세대 앞으로 온 미확인·알림 전용·읽은 우편·직접 전달은 세지 않고, 질문 답 대기는 잠든 역할 것만 센다.
test('잠든 역할 우편 수: 이전 세대·알림 전용·읽음·직접 전달 경계가 옛 경로와 같다', () => {
  const home = makeHome();
  fill(home);
  const role = 'app-잠꾸러기', session = 'kadan-app-잠꾸러기';
  // 이전 세대: 지금 세대(start) 전에 온 미확인. 그 뒤 다시 띄우고 재운다.
  appendLedger({kind: 'send', transport: 'mailbox', mailId: 'p-1', role, by: 'app-감독', t: minute(20)}, home);
  appendLedger({kind: 'start', role, session, panePid: 15, roleProfile: 'worker', cwd: '/work/app', t: minute(21)}, home);
  appendLedger({kind: 'stop', role, session, by: '사람', sleep: true, conversation: 'conv-2', repoRoot: '/work/app',
    t: minute(22)}, home);
  appendLedger({kind: 'send', transport: 'mailbox', mailId: 'n-1', role, by: 'app-감독', notificationOnly: true,
    t: minute(23)}, home);
  appendLedger({kind: 'send', transport: 'mailbox', mailId: 'r-1', role, by: 'app-감독', t: minute(24)}, home);
  appendLedger({kind: 'mail-read', mailId: 'r-1', role, by: role, t: minute(25)}, home);
  appendLedger({kind: 'send', mailId: 'd-1', role, by: 'app-감독', t: minute(26)}, home);
  appendLedger({kind: 'send', transport: 'mailbox', mailId: 'u-1', role, by: 'app-감독', t: minute(27)}, home);
  appendLedger({kind: 'send', mailId: 'q-2', role, by: 'app-감독', expectReply: true, taskId: 'card-9', t: minute(28)}, home);
  const {sleeping} = sameEverything(home);
  const row = sleeping.sleeping.find(s => s.role === role);
  assert.ok(row && row.unreadMail >= 1, '안 읽은 보관 우편이 실제로 세어졌다');
});

// ── 2라운드 회귀(검수 exec-197cb611·exec-c0316db4 반례) ──

// 197cb611-1·c0316db4-4: 옛 원장의 JSON null 행은 dispatch 생략과 다르다 — 손상으로 남아 옛 경로와 같은 거절이다.
test('[R2-1] 옛 원장 null·빈 객체 행은 손상(roles 503·잠든 목록 실패·운영 흐름 거절)이고 빈 종류는 운영 흐름만 거절한다', () => {
  for (const bad of [null, {}]) {
    const home = makeHome();
    fill(home);
    appendStream(home, 'ledger.jsonl', bad);
    resetIncremental();
    assert.throws(() => createDashboardRolesReader(home, {listSessions: sessions})(), error => error.status === 503);
    assert.throws(() => sleepingReader(home)(), /원장 손상/);
    assert.equal(withDashState(home, view => view.corrupt), true, JSON.stringify(bad));
  }
  const home = makeHome();
  fill(home);
  appendStream(home, 'ledger.jsonl', {kind: '', t: minute(40)});
  resetIncremental();
  // 옛 roles 기준(legacyCorrupt)은 빈 문자열 종류를 손상으로 보지 않는다 — 옛 경로와 같은 값.
  sameEverything(home);
  assert.deepEqual(withDashState(home, view => [view.corrupt, view.operationsCorrupt]), [false, true]);
});

// 판 1 파일(표 모양이 다름)을 만나면 상태표만 지우고 판 2로 다시 만든다.
test('[R2-1b] 판 1 모양의 상태표 파일은 dash 표만 다시 만들고 조회 캐시 세대는 그대로다', () => {
  const home = makeHome();
  fill(home);
  sameEverything(home);
  const db = new DatabaseSync(ledgerViewPath(home));
  const generation = db.prepare("SELECT value FROM meta WHERE key='generation'").get().value;
  db.exec('DROP TABLE dash_addr');db.exec('DROP TABLE dash_legacy');
  db.prepare('UPDATE dash_state_meta SET value=? WHERE id=1').run(JSON.stringify({version: 1}));db.close();
  sameEverything(home);
  const after = new DatabaseSync(ledgerViewPath(home), {readOnly: true});
  assert.equal(after.prepare("SELECT value FROM meta WHERE key='generation'").get().value, generation);
  assert.equal(JSON.parse(after.prepare('SELECT value FROM dash_state_meta').get().value).version, DASH_STATE_VERSION);
  after.close();
});

// 197cb611-5·c0316db4-2: 감시 주기·우편 줄 뒤에는 세션별 start를 다시 읽지 않는다. start가 붙으면 1번 읽는다.
test('[R2-2] roles는 watch-cycle·send 뒤 sessionStarts를 다시 읽지 않고 start·stop 뒤에만 다시 읽는다', () => {
  const home = makeHome();
  fill(home);
  const reader = createDashboardRolesReader(home, {listSessions: sessions, now: () => 0});
  reader();
  const first = reader.stats.dashStarts;
  appendLedger({kind: 'watch-cycle', by: 'watch', t: minute(41)}, home);
  appendLedger({kind: 'send', mailId: 'm-9', role: 'app-작업자', by: 'app-감독', t: minute(42)}, home);
  reader();
  assert.equal(reader.stats.dashStarts, first, '무관한 줄 뒤 재읽기 0회');
  appendLedger({kind: 'start', role: 'app-새역할', session: 'kadan-app-새역할', roleProfile: 'worker', t: minute(43)}, home);
  reader();
  assert.equal(reader.stats.dashStarts, first + 1);
  // stop도 세대를 끝내므로 한 번 다시 읽는다(잠금 중 꼬리로 답할 때 꺼진 세대를 잇지 않게).
  appendLedger({kind: 'stop', role: 'app-새역할', session: 'kadan-app-새역할', t: minute(44)}, home);
  reader();
  assert.equal(reader.stats.dashStarts, first + 2);
  sameEverything(home);
});

const cacheFile = home => ledgerViewPath(home);
// c0316db4-7: 잘못된 업무 키는 캐시를 만들거나 잠그기 전에 400이다.
test('[R2-3] 운영 흐름 상세·원문은 잘못된 키를 조회 캐시를 열기 전에 400으로 거절한다', () => {
  const f = dashboardFixture({count: 2});
  homes.push(f.home);
  assert.equal(fs.existsSync(cacheFile(f.home)), false);
  assert.throws(() => operationsFlowDetail(f.home, 'bad key'), error => error.status === 400);
  assert.throws(() => operationsFlowMail(f.home, 'bad key', 'ledger:new:1'), error => error.status === 400);
  assert.equal(fs.existsSync(cacheFile(f.home)), false, '캐시 파일을 만들지 않았다');
});

// c0316db4-1·c0316db4-5: 단발 CLI(work list/show, board)와 화면 수집 경로는 조회 캐시를 열지 않는다(.cache 쓰기 불가에도 동작).
test('[R2-4] work 요약·localSupers·snapshot 안 readOperationsFlowInputs는 조회 캐시를 열거나 만들지 않는다', () => {
  const f = dashboardFixture({count: 2});
  homes.push(f.home);
  const works = f.works.list();
  fs.mkdirSync(path.join(f.home, '.cache'), {mode: 0o500});
  try {
    const summaries = operationsFlowSummaries(f.home, works);
    for (const value of summaries.values()) assert.doesNotMatch(String(value.followup.next ?? ''), /후속 근거 조회 실패/);
    assert.deepEqual(localSupers(f.home), []);
    const inputs = storageSnapshot(f.home, () => readOperationsFlowInputs(f.home, works,
      {cards: f.cards.list(), decisions: [], decisionError: null}));
    assert.equal(inputs.sources.error, null);
    assert.equal(fs.existsSync(cacheFile(f.home)), false);
  } finally { fs.chmodSync(path.join(f.home, '.cache'), 0o700); }
});

// 197cb611-6: 운영 흐름 목록 재료는 실행 주소가 있는 사건만이고, 상세는 업무 하나의 주소에 닿는 사건만 읽는다.
test('[R2-5] 상세는 업무 주소로 좁혀 읽어도 전체 행으로 거른 결과와 같은 연결 기록을 고른다', () => {
  const home = makeHome();
  fill(home);
  appendLedger({kind: 'send', mailId: 'r-2', replyTo: 'm-3', role: 'app-감독', by: 'app-작업자', t: minute(44)}, home);
  appendLedger({kind: 'send', mailId: 'x-1', role: 'app-감독', by: 'app-잠꾸러기', t: minute(45)}, home);
  const all = stateRows(readLedgerState(home));
  const narrowed = withDashState(home, view => view.linkedRows(['card-1']));
  const pick = rows => rows.filter(e => ['send', 'done', 'mail-read', 'handover'].includes(e.kind))
    .map(e => e.ledgerRef);
  // card-1 주소 → m-3(발령)·done·인계 → m-3의 답장 r-2·읽음까지 닿고, 무관한 x-1은 읽지 않는다.
  assert.ok(pick(narrowed).includes(all.find(e => e.mailId === 'r-2').ledgerRef));
  assert.ok(!narrowed.some(e => e.mailId === 'x-1'));
  for (const e of narrowed) assert.deepEqual(e, all.find(x => x.ledgerRef === e.ledgerRef));
});

// 검수 exec-197cb611 evidence/review.test.mjs·http-lock.test.mjs의 시점·잠금 반례를 상시 시험으로 옮긴 것.
// 캐시 COMMIT 직후(판독기가 캐시 잠금을 놓는 순간) 원본에 사건·업무 변경을 끼워 넣어도 한 응답은 한 시점이어야 한다.
const injectAfterCacheCommit = (t, home, inject) => {
  const exec = DatabaseSync.prototype.exec;
  const state = {done: false};
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql, ...rest) {
    const out = exec.call(this, sql, ...rest);
    if (!state.done && sql === 'COMMIT' && this.location() === ledgerViewPath(home)) { state.done = true;inject(); }
    return out;
  });
  return state;
};
const freshSqlite = () => makeHome(); // makeHome이 SQLite 저장소를 만든다
const sampleWork = home => {
  const store = new WorkStore(home);
  store.create({key: 'qa/sample', title: 'test', goal: 'check', scope: 'local', acceptance: 'qa', owner: 'qa', repoPath: home});
  return store;
};

test('[R2-6] 상세는 캐시 잠금을 놓는 순간 우편·업무가 함께 전진해도 한 시점 값이다', t => {
  const home = freshSqlite(), store = sampleWork(home);
  const read = () => { const d = operationsFlowDetail(home, 'qa/sample');return [d.work.revision, d.mail.total, d.errors.length]; };
  const before = read();
  const state = injectAfterCacheCommit(t, home, () => storageTransaction(home, () => {
    appendLedger({kind: 'send', role: 'qa-r', by: 'qa-b', transport: 'mailbox', mailId: 's1', workKey: 'qa/sample'}, home);
    store.change('qa/sample', 'update', {progress: 'updated'}, {revision: 1, by: 'qa', note: 'fixture'});
  }));
  const during = read(), after = read();
  assert.equal(state.done, true);
  assert.deepEqual(before, [1, 0, 0]);
  assert.ok([JSON.stringify(before), JSON.stringify(after)].includes(JSON.stringify(during)), JSON.stringify(during));
  assert.deepEqual(after, [2, 1, 0]);
});

test('[R2-7] 잠든 역할을 깨우는 start와 새 우편이 캐시 잠금 직후 붙어도 잠든 목록은 한 시점 값이다', t => {
  const home = freshSqlite(), role = 'qa-sleeper', session = `kadan-${role}`;
  const start = {kind: 'start', role, session, panePid: 1, roleProfile: 'worker'};
  appendLedger(start, home);
  appendLedger({kind: 'stop', role, session, sleep: true, by: '사람'}, home);
  const read = createDashboardSleepingReader(home, {listSessions: () => [], now: () => 0, settings: () => ({}),
    modelChoices: () => [], statCwd: () => ({ok: true}), exists: () => false, findPaths: () => [], homeDir: '/fixture'});
  const summary = () => read().sleeping.map(row => row.unreadMail);
  const before = summary();
  appendLedger({kind: 'send', by: 'qa-a', role, mailId: 'trigger', deliveredRead: true}, home);
  const state = injectAfterCacheCommit(t, home, () => storageTransaction(home, () => {
    appendLedger({...start, panePid: 2}, home);
    appendLedger({kind: 'send', role, by: 'qa-a', mailId: 'new', transport: 'mailbox'}, home);
  }));
  const during = summary(), after = summary();
  assert.equal(state.done, true);
  // 깬 역할(목록에서 빠짐)과 그 뒤 우편(미읽음 1)이 섞인 값은 나오지 않는다.
  assert.ok([JSON.stringify(before), '[]'].includes(JSON.stringify(during)), JSON.stringify(during));
  assert.deepEqual(after, []);
});

test('[R2-8] 운영 흐름 목록은 캐시 잠금을 원본 snapshot 안에서 잡지 않고, 캐시를 못 쓰면 원본만 읽어 값을 낸다', t => {
  const home = freshSqlite();
  sampleWork(home);
  const expected = operationsFlowIndex(home).works.map(w => [w.key, w.followup.state]);
  const exec = DatabaseSync.prototype.exec, attempts = [];
  let source = false;
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql, ...rest) {
    if (this.location() === storagePath(home)) {
      if (sql === 'BEGIN') source = true;
      if (sql === 'COMMIT' || sql === 'ROLLBACK') source = false;
    }
    if (sql === 'BEGIN IMMEDIATE' && this.location() === ledgerViewPath(home)) {
      attempts.push(source);
      throw new Error('fixture busy');
    }
    return exec.call(this, sql, ...rest);
  });
  assert.deepEqual(operationsFlowIndex(home).works.map(w => [w.key, w.followup.state]), expected);
  assert.ok(attempts.length >= 1);
  assert.deepEqual(attempts.filter(Boolean), [], '원본 snapshot 안에서 캐시 잠금을 시도하지 않는다');
  assert.equal(operationsFlowDetail(home, 'qa/sample').work.key, 'qa/sample');
});

// 3라운드(검수 exec-a5bb3986 반례 1): 목록이 잠금 밖에서 본문을 읽기 직전 원본이 바뀌는 세 경우.
// 같은 끝 사건 번호로 덮어쓴 제자리 복원도 원본 표식(끝 줄·흐름 머리 지문)으로 잡아 옛 주소를 버려야 한다.
const flushWal = home => {
  const db = new DatabaseSync(storagePath(home));
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.close();
};
for (const mode of ['append', 'rename', 'in-place']) {
  test(`[R3-1] 목록 잠금 밖 읽기 직전 원본 변경(${mode})에도 한 시점 값이고 실패 실행을 놓치지 않는다`, t => {
    const a = makeHome(), b = makeHome(), role = 'qa-r';
    const store = new WorkStore(a);
    store.create({key: 'qa/sample', title: 'shared', goal: 'fixture', scope: 'local', acceptance: 'qa', owner: 'qa',
      repoPath: a});
    store.change('qa/sample', 'execute', {title: 'test', body: 'local fixture', phase: 'implementation', round: 1},
      {revision: 1, by: 'qa', note: 'fixture'});
    const executionKey = store.get('qa/sample').executions[0].key, taskId = executionKey.split('/')[1];
    new CardStore(a).update(executionKey, {role, status: 'assigned', board: 'fixtures', scope: 'only test',
      rallyId: 'r1', rallyTitle: 'test', rallyRound: '1', rallyStep: 'implementation'},
      {revision: 1, by: 'qa', note: 'fixture'});
    const t0 = Date.now() + 60000;
    appendLedger({kind: 'send', role, by: 'qa', workKey: 'qa/sample', executionKey, taskId,
      t: new Date(t0).toISOString()}, a);
    flushWal(a);flushWal(b);
    fs.writeFileSync(storagePath(b), fs.readFileSync(storagePath(a)));
    const finish = home => storageTransaction(home, () => {
      appendLedger({kind: 'done', role, taskId, result: 'failed', t: new Date(t0 + 1000).toISOString()}, home);
      new WorkStore(home).change('qa/sample', 'update', {progress: 'after'}, {revision: 2, by: 'qa', note: 'fixture'});
    });
    // 제자리 복원·파일 교체는 a의 끝 사건 번호를 b와 같게 맞춘다(번호만으로는 구별 못 하는 경우).
    if (mode !== 'append') for (let i = 0; i < 3; i++) appendLedger({kind: 'watch-cycle', by: 'watch'}, a);
    finish(b);
    const select = data => data.works.map(w => [w.key, w.revision, w.followup.state]);
    const before = select(operationsFlowIndex(a)), reference = select(operationsFlowIndex(b));
    assert.equal(reference[0][2], 'exception');
    flushWal(a);flushWal(b);
    const premise = {};
    const state = injectAfterCacheCommit(t, a, () => {
      if (mode !== 'append') premise.versions = [storageVersion(a), storageVersion(b)];
      if (mode === 'append') finish(a);
      else if (mode === 'rename') {
        fs.renameSync(storagePath(a), path.join(a, 'old.sqlite'));
        fs.renameSync(storagePath(b), storagePath(a));
      } else {
        premise.identityBefore = databaseIdentity(a);
        fs.writeFileSync(storagePath(a), fs.readFileSync(storagePath(b)));
        premise.identityAfter = databaseIdentity(a);
      }
    });
    const during = select(operationsFlowIndex(a));
    assert.equal(state.done, true);
    // 전제(985f99ea-1): 교체·제자리 복원은 끝 사건 번호가 같고, 제자리 복원은 파일 식별값도 그대로다.
    if (mode !== 'append') assert.equal(premise.versions[0], premise.versions[1]);
    if (mode === 'in-place') assert.equal(premise.identityAfter, premise.identityBefore);
    assert.ok([before, reference].some(x => JSON.stringify(x) === JSON.stringify(during)), JSON.stringify(during));
    assert.deepEqual(select(operationsFlowIndex(a)), reference);
  });
}

// 3라운드(검수 exec-a5bb3986 반례 2): 조회 캐시만 실패(잠금 시작·저장 확정)하면 목록·상세·원문 모두 원본만 읽어 같은 값.
// 읽기 자체의 400(잘못된 키)·404(연결 안 된 원문)·503(없는 업무)은 그대로다.
const flowRequest = (home, route) => {
  let code, value;
  const res = {writeHead(c) { code = c; }, end(body) { value = JSON.parse(body); }};
  assert.ok(handleOperationsFlow(home, {method: 'GET', headers: {}}, res,
    new URL(`http://127.0.0.1/api/operations-flow${route}`)));
  return [code, value?.mail?.total ?? value?.body ?? value?.works?.length ?? value?.error];
};
for (const at of ['BEGIN IMMEDIATE', 'COMMIT']) {
  test(`[R3-2] 조회 캐시 ${at} 실패에도 운영 흐름 목록·상세·원문은 200이고 400·404는 그대로다`, t => {
    const home = freshSqlite();
    sampleWork(home);
    const digest = 'a'.repeat(12);
    saveMailBody(digest, 'test mail', home);
    appendLedger({kind: 'send', role: 'qa-r', by: 'qa-b', transport: 'mailbox', mailId: 's1', workKey: 'qa/sample',
      digest}, home);
    const routes = ['', '?work=qa/sample', '/mail?work=qa/sample&ref=ledger:new:1', '?work=bad key',
      '/mail?work=qa/sample&ref=ledger:new:99', '?work=qa/none'];
    const check = () => routes.map(route => flowRequest(home, route));
    const before = check();
    assert.deepEqual(before.map(x => x[0]), [200, 200, 200, 400, 404, 503]);
    appendLedger({kind: 'watch-cycle', by: 'watch'}, home);
    const exec = DatabaseSync.prototype.exec;
    let hits = 0;
    t.mock.method(DatabaseSync.prototype, 'exec', function (sql, ...rest) {
      if (this.location() === ledgerViewPath(home) && sql === at) {
        hits++;
        throw new Error('fixture cache-only failure');
      }
      return exec.call(this, sql, ...rest);
    });
    assert.deepEqual(check(), before);
    assert.ok(hits >= 3, String(hits));
  });
}

test('[R3-2b] 조회 캐시 COMMIT 실패에도 원장 손상은 옛 경로와 같은 응답이다', t => {
  const home = freshSqlite();
  sampleWork(home);
  appendStream(home, 'ledger.jsonl', {broken: true});
  const routes = ['', '?work=qa/sample'];
  const check = () => routes.map(route => flowRequest(home, route));
  const before = check();
  const exec = DatabaseSync.prototype.exec;
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql, ...rest) {
    if (this.location() === ledgerViewPath(home) && sql === 'COMMIT') throw new Error('fixture cache-only failure');
    return exec.call(this, sql, ...rest);
  });
  assert.deepEqual(check(), before);
});
