import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {runWatch} from './helpers/watch-runner.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {sleepingNoticeTick, sleepingNoticeMessage, NOTICE_ROLES_PER_CYCLE} from '../src/watch-sleeping-notice.mjs';
import {SLEEPING_NOTICE_KIND} from '../src/sleeping-questions.mjs';
import {systemNotify, SYSTEM_NOTIFY_REFUSED} from '../src/user-notify.mjs';
import {autopilotState} from '../src/autopilot.mjs';
import {reopenSource} from '../src/reopen.mjs';
import {classifySleepTarget} from '../src/sleep-check.mjs';
import {sleepStop} from '../src/lifecycle-tail.mjs';
import {startDigest} from '../src/secretary-resume.mjs';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {listOf} from './helpers/watch-entries.mjs';

// Why: 잠든 역할 앞으로 답을 기다리는 질문이 오면 사용자에게 한 번 알린다(맥 알림, 디스코드 아님).
// 번호([N…])는 설계 문서 "PR-2 기대값 표" (라)의 줄이다. 실제 알림은 내지 않는다(가짜 알림 함수·시험 관문).
const at = minutes => new Date(Date.parse('2026-12-01T00:00:00.000Z') + minutes * 60_000).toISOString();
const start = (role, more = {}) => ({kind: 'start', floor: 'tmux', role, session: `kadan-${role}`, panePid: 1,
  cmd: 'claude --model m --effort low', cwd: os.tmpdir(), t: at(0), ...more});
const sleep = (role, more = {}) => ({kind: 'stop', role, session: `kadan-${role}`, by: 'top', sleep: true,
  conversation: '0197aaaa-1111-4222-8333-444455556666', t: at(10), ...more});
const ask = (mailId, to, more = {}) => (
  {kind: 'send', mailId, role: to, by: 'asker', expectReply: true, t: at(20), ...more});

// 메모리 원장: record가 같은 배열에 붙인다(다음 주기가 자기 기록을 되읽는다).
function memory(entries) {
  const sent = [], printed = [];
  const tick = (extra = {}) => sleepingNoticeTick({entries, notify: message => { sent.push(message); return null; },
    record: entry => entries.push({t: at(60), ...entry}), print: line => printed.push(line), ...extra});
  const notices = () => entries.filter(entry => entry.kind === SLEEPING_NOTICE_KIND);
  return {entries, sent, printed, tick, notices};
}

test('[N1][N2][N3] 실제 원장 3주기: 처음 한 번 알리고, 그대로면 조용하고, 새 질문이 오면 한 번 더 알린다', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-notice-'));
  for (const entry of [start('nap'), start('asker'), sleep('nap'), ask('q1', 'nap')]) appendLedger(entry, home);
  const sent = [];
  const cycle = () => sleepingNoticeTick({entries: readLedger(home),
    notify: message => { sent.push(message); return null; },
    record: entry => appendLedger({...entry, t: new Date().toISOString()}, home)});
  // N1: 다음 주기에 1회.
  assert.deepEqual(cycle(), [{role: 'nap', delivered: true}]);
  assert.deepEqual(sent, ['잠든 nap 앞으로 답을 기다리는 질문 1통 — 깨우기: kadan wake nap']);
  const [first] = readLedger(home).filter(entry => entry.kind === SLEEPING_NOTICE_KIND);
  assert.deepEqual({kind: first.kind, by: first.by, role: first.role, session: first.session, count: first.count,
    mailIds: first.mailIds, newMailIds: first.newMailIds, delivered: first.delivered, error: first.error},
  {kind: SLEEPING_NOTICE_KIND, by: 'watch', role: 'nap', session: 'kadan-nap', count: 1, mailIds: ['q1'],
    newMailIds: ['q1'], delivered: true, error: undefined});
  // N2: 자기 기록 줄을 되읽어 같은 질문은 다시 알리지 않는다.
  assert.deepEqual(cycle(), []);
  assert.deepEqual(cycle(), []);
  assert.equal(sent.length, 1);
  assert.equal(readLedger(home).filter(entry => entry.kind === SLEEPING_NOTICE_KIND).length, 1);
  // N3: 새 질문이 오면 1회, 문구에 새 통 수.
  appendLedger(ask('q2', 'nap', {t: at(30)}), home);
  assert.deepEqual(cycle(), [{role: 'nap', delivered: true}]);
  assert.equal(sent[1], '잠든 nap 앞으로 답을 기다리는 질문 2통(새 1통) — 깨우기: kadan wake nap');
  const second = readLedger(home).filter(entry => entry.kind === SLEEPING_NOTICE_KIND).at(-1);
  assert.deepEqual([second.count, second.mailIds, second.newMailIds], [2, ['q1', 'q2'], ['q2']]);
  assert.deepEqual(cycle(), []);
});

test('[N4][N5] 수가 아니라 우편 ID로 본다: 한 통 답하고 한 통 새로 오면 알리고, 줄기만 하면 조용하다', () => {
  const m = memory([start('nap'), start('asker'), sleep('nap'), ask('q1', 'nap'), ask('q2', 'nap')]);
  m.tick();
  assert.equal(m.sent.length, 1);
  // N5: 답이 달려 줄기만 했다.
  m.entries.push({kind: 'send', mailId: 'a1', role: 'asker', by: 'nap', replyTo: 'q1', replyFinal: true, t: at(25)});
  assert.deepEqual(m.tick(), []);
  // N4: 새 질문 한 통(수는 그대로 2).
  m.entries.push(ask('q3', 'nap', {t: at(40)}));
  assert.deepEqual(m.tick(), [{role: 'nap', delivered: true}]);
  assert.equal(m.sent[1], '잠든 nap 앞으로 답을 기다리는 질문 2통(새 1통) — 깨우기: kadan wake nap');
  assert.deepEqual(m.notices().at(-1).newMailIds, ['q3']);
});

test('[N6] 질문이 이미 있는 채로 재웠어도(--force·recorded) 다음 주기에 한 번 알린다', () => {
  const m = memory([start('nap'), start('asker'), ask('q1', 'nap', {t: at(5)}),
    sleep('nap', {sleepForced: ['waiting-questions']})]);
  assert.deepEqual(m.tick(), [{role: 'nap', delivered: true}]);
  assert.deepEqual(m.tick(), []);
});

test('[N7][N8][N9] 깨우면 조용하고, 같은 질문을 둔 채 다시 재우면 한 번 더 알리고, 종료로 바꾸면 조용하다', () => {
  const m = memory([start('nap'), start('asker'), sleep('nap'), ask('q1', 'nap')]);
  m.tick();
  // N7: 깨움. 앞의 기록 줄은 남는다(지우지 않는다).
  m.entries.push(start('nap', {t: at(70)}));
  assert.deepEqual(m.tick(), []);
  assert.equal(m.notices().length, 1);
  // N8: 다시 재움 — 새 잠재움 줄 뒤에는 기록이 없다.
  m.entries.push(sleep('nap', {t: at(80)}));
  assert.deepEqual(m.tick(), [{role: 'nap', delivered: true}]);
  assert.deepEqual(m.tick(), []);
  // N9: 잠재움 → 종료.
  m.entries.push({kind: 'stop', role: 'nap', session: 'kadan-nap', sessionGone: true, sleepEnded: true, t: at(90)},
    ask('q9', 'nap', {t: at(95)}));
  assert.deepEqual(m.tick(), []);
  assert.equal(m.sent.length, 2);
});

test('[N10] 맥 알림이 실패하면 기록은 남기고(delivered: false) 그 질문으로는 다시 시도하지 않는다', () => {
  const m = memory([start('nap'), start('asker'), sleep('nap'), ask('q1', 'nap')]);
  let calls = 0;
  const failing = {notify: () => { calls++; return '시스템 알림 시간 초과'; }};
  assert.deepEqual(m.tick(failing), [{role: 'nap', delivered: false}]);
  const [notice] = m.notices();
  assert.deepEqual([notice.delivered, notice.error, notice.mailIds], [false, '시스템 알림 시간 초과', ['q1']]);
  assert.match(m.printed[0], /잠든 역할 질문 알림 실패\(nap\): 시스템 알림 시간 초과/);
  assert.deepEqual(m.tick(failing), [], '다시 시도하지 않는다');
  assert.equal(calls, 1);
  // 알림 함수가 던져도 주기는 실패하지 않고 같은 처리다.
  const thrown = memory([start('nap'), start('asker'), sleep('nap'), ask('q1', 'nap')]);
  assert.deepEqual(thrown.tick({notify: () => { throw new Error('boom'); }}), [{role: 'nap', delivered: false}]);
  assert.equal(thrown.notices()[0].error, '알림 호출 오류');
});

test('[N10] 실제 알림 함수의 시험 관문: 알림을 끈 환경에서는 거절 글자가 기록되고, 받는 파일이 있으면 그 파일에만 쓴다', () => {
  const refused = memory([start('nap'), start('asker'), sleep('nap'), ask('q1', 'nap')]);
  refused.tick({notify: message => systemNotify(message, spawnSync, {KADAN_NOTIFY: 'off'})});
  assert.deepEqual([refused.notices()[0].delivered, refused.notices()[0].error], [false, SYSTEM_NOTIFY_REFUSED]);
  const sink = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-notice-sink-')), 'notify.jsonl');
  const ok = memory([start('nap'), start('asker'), sleep('nap'), ask('q1', 'nap')]);
  ok.tick({notify: message => systemNotify(message, spawnSync, {KADAN_NOTIFY: 'off', KADAN_TEST_NOTIFY_SINK: sink})});
  assert.equal(ok.notices()[0].delivered, true);
  const lines = fs.readFileSync(sink, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(lines.map(line => [line.title, line.message]),
    [['kadan watch', '잠든 nap 앞으로 답을 기다리는 질문 1통 — 깨우기: kadan wake nap']]);
});

test('[N11] 기록 줄을 쓰지 못하면 알림은 나갔고 다음 주기에 한 번 더 나갈 수 있다', () => {
  const m = memory([start('nap'), start('asker'), sleep('nap'), ask('q1', 'nap')]);
  assert.deepEqual(m.tick({record: () => { throw new Error('disk full'); }}), [{role: 'nap', delivered: true}]);
  assert.match(m.printed[0], /잠든 역할 질문 알림 기록 실패\(nap\): disk full/);
  assert.equal(m.notices().length, 0);
  assert.deepEqual(m.tick(), [{role: 'nap', delivered: true}], '기록이 없으니 다음 주기에 다시 알린다');
  assert.deepEqual(m.tick(), []);
  assert.equal(m.sent.length, 2);
});

test('[N12] 잠든 역할 여럿: 역할마다 한 통, 이름 오름차순으로 한 주기에 3개까지, 나머지는 다음 주기', () => {
  const roles = ['e', 'c', 'a', 'd', 'b'];
  const m = memory([start('asker'), ...roles.flatMap(role => [start(role), sleep(role), ask(`q-${role}`, role)])]);
  assert.equal(NOTICE_ROLES_PER_CYCLE, 3);
  assert.deepEqual(m.tick().map(item => item.role), ['a', 'b', 'c']);
  assert.deepEqual(m.tick().map(item => item.role), ['d', 'e']);
  assert.deepEqual(m.tick(), []);
  assert.deepEqual(m.sent.map(message => message.split(' ')[1]), ['a', 'b', 'c', 'd', 'e']);
  assert.equal(m.notices().length, 5);
});

test('[N13][N14] 일반 우편·발령·기록용 알림과 잠든 역할이 묻는 질문은 알리지 않는다', () => {
  const m = memory([start('nap'), start('asker'), sleep('nap'), ask('plain', 'nap', {expectReply: false}),
    {kind: 'send', mailId: 'task', role: 'nap', by: 'asker', taskId: 'card-1', t: at(21)},
    ask('note', 'nap', {notificationOnly: true}), ask('mine', 'asker', {by: 'nap'})]);
  assert.deepEqual(m.tick(), []);
  assert.deepEqual([m.sent, m.notices()], [[], []]);
});

test('[N16] Autopilot이 켜져 있어도 같은 알림을 낸다(자동으로 깨우지 않는다)', () => {
  const on = {kind: 'autopilot', phase: 'on', by: '사람', text: '밤', viaChat: false, t: at(1),
    until: at(8 * 60), to: [], delivered: []};
  const m = memory([start('nap'), start('asker'), on, sleep('nap'), ask('q1', 'nap')]);
  assert.equal(autopilotState(m.entries, Date.parse(at(30))).on, true);
  assert.deepEqual(m.tick(), [{role: 'nap', delivered: true}]);
  assert.equal(m.entries.some(entry => entry.kind === 'start' && entry.reopenOf), false, '깨우지 않는다');
});

test('알림 문구: 새 질문이 전부면 새 통 수를 붙이지 않는다', () => {
  assert.equal(sleepingNoticeMessage({role: 'x', count: 2, fresh: 2}),
    '잠든 x 앞으로 답을 기다리는 질문 2통 — 깨우기: kadan wake x');
  assert.equal(sleepingNoticeMessage({role: 'x', count: 3, fresh: 1}),
    '잠든 x 앞으로 답을 기다리는 질문 3통(새 1통) — 깨우기: kadan wake x');
});

// 감시기 한 주기에 실제로 걸려 있는지: 세 번 돌려 알림 한 번, 사용자 알림 통로(sendAlert·디스코드)는 쓰지 않는다.
async function watched(extra, {notify} = {}) {
  const epoch = Date.parse(at(0));
  const starts = ['asker', 'top'].map((role, i) => (
    {kind: 'start', role, session: `kadan-${role}`, panePid: i + 1, t: at(0)}));
  const rows = [...starts, ...extra], records = [], alerts = [], sent = [];
  let cycle = 0;
  const end = Error('end'), load = os.loadavg;
  os.loadavg = () => [0, 0, 0];
  try {
    await assert.rejects(() => runWatch({
      floor: {list: () => starts.map(s => ({session: s.session, pid: s.panePid})), read: () => '정상 대기'},
      readEntries: () => rows, readCards: () => [], readWorks: () => [],
      parents: new Map([['asker', 'top'], ['nap', 'top'], ['top', '@user']]), superRole: 'old', routes: new Map(),
      intervalMs: 60000, stallN: 2, now: () => epoch + cycle * 60000,
      sendAlert: (...args) => alerts.push(args), record: e => { records.push(e); rows.push(e); }, print: () => {},
      sleepingNotify: notify ?? (message => { sent.push(message); return null; }),
      spawn: cmd => {
        if (cmd === 'sleep' && ++cycle === 3) throw end;
        return {status: 0, stdout: cmd === 'memory_pressure' ? 'System-wide memory free percentage: 80%'
          : cmd === 'sysctl' ? 'used = 0M' : ''};
      },
    }), e => e === end);
  } finally { os.loadavg = load; }
  return {records, alerts, sent, rows};
}

test('[N1][N2][N15] 감시기 주기: 세 번 돌아도 맥 알림은 한 번이고 사용자 알림 통로(디스코드 길)는 타지 않는다', async () => {
  const {records, alerts, sent} = await watched([start('nap'), sleep('nap'), ask('q1', 'nap')]);
  assert.deepEqual(sent, ['잠든 nap 앞으로 답을 기다리는 질문 1통 — 깨우기: kadan wake nap']);
  assert.equal(records.filter(entry => entry.kind === SLEEPING_NOTICE_KIND).length, 1);
  assert.deepEqual(alerts.filter(([role]) => role === '@user'), [], '사용자 알림 통로로는 보내지 않는다');
  // 잠든 역할이 없으면 알림 함수를 부르지 않는다.
  const quiet = await watched([start('nap'), ask('q1', 'nap')], {notify: () => assert.fail('부르지 않는다')});
  assert.equal(quiet.records.some(entry => entry.kind === SLEEPING_NOTICE_KIND), false);
});

test('회귀: 알림 기록 줄(role·session이 실린다)이 잠재움 줄 뒤에 끼어도 깨우기·재우기 판정은 그대로다', () => {
  const begin = start('nap'), session = 'kadan-nap';
  const m = memory([begin, start('asker'), sleep('nap', {conversationStart: startDigest(begin)}), ask('q1', 'nap')]);
  m.tick();
  assert.equal(m.entries.at(-1).kind, SLEEPING_NOTICE_KIND);
  assert.equal(reopenSource(m.entries, session, 'nap').conversation, '0197aaaa-1111-4222-8333-444455556666');
  assert.notEqual(sleepStop(m.entries, session), null, '여전히 잠든 역할이다');
  const floor = {name: 'tmux', alive: () => false};
  assert.equal(classifySleepTarget({role: 'nap', session, floor, entries: m.entries}).kind, 'asleep');
});

test('[N1][N15] 배선: 감시 명령은 맥 알림 함수를 직접 부르고(사용자 알림 통로 아님) spawnSync를 그대로 넘긴다', () => {
  // 시험 관문(KADAN_NOTIFY=off)은 넘겨받은 함수가 진짜 spawnSync인지로 알아본다. 감싸 넘기면 시험에서 실제 알림이 뜬다.
  const source = fs.readFileSync(new URL('../src/commands/watch.mjs', import.meta.url), 'utf8');
  assert.match(source, /sleepingNotify: message => systemNotify\(message, spawnSync\),/);
  assert.match(source, /import \{ systemNotify \} from "\.\.\/user-notify\.mjs";/);
  const notice = fs.readFileSync(new URL('../src/watch-sleeping-notice.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(notice, /notifyUser|discord/i, '디스코드 경로를 타지 않는다');
});

test('[N1][N2] 운영 경로: 감시기의 원장 판독기(저장소의 우편 상태표)로 읽어도 한 번만 알리고 자기 기록을 되읽는다', () => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-notice-sql-')));
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  for (const entry of [start('nap'), start('asker'), sleep('nap'), ask('q1', 'nap'),
    ask('plain', 'nap', {expectReply: false})]) appendLedger(entry, home);
  const reader = createWatchMailReader(home, null, {readCards: () => [], readWorks: () => []});
  const sent = [];
  const cycle = () => sleepingNoticeTick({entries: reader.readEntries(),
    notify: message => { sent.push(message); return null; },
    record: entry => appendLedger({...entry, t: new Date().toISOString()}, home)});
  assert.deepEqual(cycle(), [{role: 'nap', delivered: true}]);
  assert.deepEqual(sent, ['잠든 nap 앞으로 답을 기다리는 질문 1통 — 깨우기: kadan wake nap']);
  // 다음 주기: 같은 판독기로 다시 읽은 원장에 잠재움 칸과 알림 기록 줄이 그대로 남아 있어야 조용하다.
  const again = listOf(reader.readEntries());
  const notice = again.find(entry => entry.kind === SLEEPING_NOTICE_KIND);
  assert.deepEqual([notice.role, notice.mailIds, notice.delivered], ['nap', ['q1'], true]);
  assert.equal(again.find(entry => entry.kind === 'stop' && entry.role === 'nap').sleep, true);
  assert.deepEqual(cycle(), []);
  appendLedger(ask('q2', 'nap', {t: at(30)}), home);
  assert.deepEqual(cycle(), [{role: 'nap', delivered: true}]);
  assert.equal(sent.at(-1), '잠든 nap 앞으로 답을 기다리는 질문 2통(새 1통) — 깨우기: kadan wake nap');
  assert.deepEqual(cycle(), []);
});

test('같은 우편 ID가 두 번 있는 원장(우편 상태를 만들 수 없음): 감시기는 세 주기를 끝까지 돌고 알림은 0건이다', async () => {
  // 이 원장은 감시기의 앞 단계(카드·우편 읽기)에서 먼저 "읽기 실패"로 잡혀 알림 단계까지 오지 않는다.
  // 알림 단계 자체도 던지면 한 줄만 남기고 주기를 이어 가게 감싸 두었다(watch-runner.mjs).
  const twice = [ask('q1', 'nap'), ask('q1', 'nap', {t: at(21)})];
  const {records, sent} = await watched([start('nap'), sleep('nap'), ...twice]);
  assert.deepEqual(sent, []);
  assert.equal(records.some(entry => entry.kind === SLEEPING_NOTICE_KIND), false);
});

// ── 2라운드(검수 exec-12ae6ec4) ───────────────────────────────────────────────────────────────
test('[12ae6ec4-1] 알림을 보낸 뒤 기록 전에 깨웠다 다시 재우면, 두 번째 잠의 같은 질문을 다음 주기에 다시 1회 알린다', () => {
  // 두 잠재움 줄의 내용(시각 포함)이 똑같아도 다른 잠이다: 기록은 어느 잠의 stop을 보고 보냈는지를 담는다.
  const rows = [start('nap'), start('asker'), sleep('nap'), ask('q1', 'nap')];
  let sent = 0;
  const record = entry => rows.push({t: at(60), ...entry});
  // 첫 알림을 내는 사이(기록 전)에 깨웠다가 같은 질문을 둔 채 다시 재운다.
  const first = sleepingNoticeTick({entries: rows, record,
    notify: () => { sent++; rows.push(start('nap', {panePid: 2}), sleep('nap')); return null; }});
  assert.deepEqual(first, [{role: 'nap', delivered: true}]);
  const notify = () => { sent++; return null; };
  assert.deepEqual(sleepingNoticeTick({entries: rows, notify, record}), [{role: 'nap', delivered: true}],
    '첫 잠을 보고 보낸 기록은 두 번째 잠의 "이미 알림"이 아니다');
  assert.deepEqual(sleepingNoticeTick({entries: rows, notify, record}), [], '그 뒤로는 조용하다');
  assert.equal(sent, 2);
  const notices = rows.filter(entry => entry.kind === SLEEPING_NOTICE_KIND);
  assert.equal(notices.length, 2);
  assert.notEqual(notices[0].sleepSeq, notices[1].sleepSeq, '두 기록은 서로 다른 잠을 가리킨다');
  assert.deepEqual(notices.map(notice => [typeof notice.sleepSeq, notice.sleepAt]),
    [['number', at(10)], ['number', at(10)]]);
});

test('[12ae6ec4-3] 답을 요청한 발령(taskId + expectReply)은 알리지 않고, 일반 질문(mail --expect-reply)은 그대로 알린다', () => {
  const dispatch = more => ({kind: 'send', mailId: 'd1', dispatchId: 'd1', role: 'nap', by: 'asker', taskId: 'card-1',
    t: at(21), ...more});
  const only = memory([start('nap'), start('asker'), sleep('nap'), dispatch({expectReply: true})]);
  assert.deepEqual(only.tick(), []);
  assert.deepEqual([only.sent, only.notices()], [[], []]);
  // 일반 질문이 같이 있으면 그 한 통만 센다.
  const mixed = memory([start('nap'), start('asker'), sleep('nap'), dispatch({expectReply: true}), ask('q1', 'nap')]);
  assert.deepEqual(mixed.tick(), [{role: 'nap', delivered: true}]);
  assert.deepEqual(mixed.sent, ['잠든 nap 앞으로 답을 기다리는 질문 1통 — 깨우기: kadan wake nap']);
  assert.deepEqual(mixed.notices()[0].mailIds, ['q1']);
});

test('[12ae6ec4-3] 운영 경로(저장소의 우편 상태표)에서도 답을 요청한 발령은 세지 않는다', () => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-notice-sql-task-')));
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  for (const entry of [start('nap'), start('asker'), sleep('nap'),
    {kind: 'send', mailId: 'd1', dispatchId: 'd1', role: 'nap', by: 'asker', taskId: 'card-1', expectReply: true,
      t: at(21)}]) appendLedger(entry, home);
  const reader = createWatchMailReader(home, null, {readCards: () => [], readWorks: () => []});
  const sent = [];
  const cycle = () => sleepingNoticeTick({entries: reader.readEntries(),
    notify: message => { sent.push(message); return null; },
    record: entry => appendLedger({...entry, t: new Date().toISOString()}, home)});
  assert.deepEqual(cycle(), []);
  appendLedger(ask('q1', 'nap'), home);
  assert.deepEqual(cycle(), [{role: 'nap', delivered: true}]);
  assert.deepEqual(sent, ['잠든 nap 앞으로 답을 기다리는 질문 1통 — 깨우기: kadan wake nap']);
});
