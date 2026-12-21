// 대시보드 상태표(dashboard-state-store.mjs) 전환의 동등성 대조: 같은 홈에서 옛 원장 배열 경로(주입·전체 읽기)와
// 새 상태표 경로의 결과가 같고, 새 경로는 원장 증분 판독기(readLedgerIncremental)를 한 번도 올리지 않는다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {createDatabase, writeStorageMarker, appendStream, storagePath, databaseIdentity} from '../src/storage.mjs';
import {readLedgerIncremental, incrementalInfo, resetIncremental} from '../src/ledger-incremental.mjs';
import {readLedgerState} from '../src/ledger-domains.mjs';
import {ledgerViewPath} from '../src/ledger-view-store.mjs';
import {readLedgerViewPage} from '../src/ledger-view.mjs';
import {withDashState, dashFact, ROW} from '../src/dashboard-state-store.mjs';
import {createDashboardRolesReader} from '../src/dashboard-roles.mjs';
import {createDashboardSleepingReader} from '../src/dashboard-sleeping.mjs';
import {stateRows, ledgerRows} from '../src/operations-flow.mjs';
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
const OPERATION = e => ['send', 'done', 'handover', 'watch-ai-call', 'mail-read', 'mail-cancel', 'mail-resolve']
  .includes(e.kind) || isMailTransfer(e);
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
  const operations = ledgerRows(home);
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
  assert.deepEqual(operations, stateRows(readLedgerState(home)).filter(OPERATION));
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

test('손상 줄이 있으면 상태표 경로도 옛 경로와 같은 오류(roles 503·잠든 목록 실패·운영 흐름 원장 손상)를 낸다', () => {
  const home = makeHome();
  fill(home);
  sameEverything(home);
  appendStream(home, 'ledger.jsonl', {broken: true, line: 3});
  resetIncremental();
  assert.throws(() => createDashboardRolesReader(home, {listSessions: sessions})(), error => error.status === 503);
  assert.throws(() => sleepingReader(home)(), /원장 손상/);
  // 운영 흐름 행: 손상이면 옛 전체 읽기 경로로 돌아가 같은 손상 줄을 돌려준다(eventReader가 원장 손상으로 거절).
  assert.ok(ledgerRows(home).some(e => e.broken));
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
