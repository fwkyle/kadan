import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {WatchReports} from '../src/watch-report.mjs';
import {MailWatch} from '../src/watch-mail.mjs';
import {MAIL_RULE} from '../src/mail-rule.mjs';
import {QUEUE_BANNER} from '../src/watch-queue-resume.mjs';
import {runWatch} from '../src/watch-runner.mjs';
import {tmuxFloor} from '../src/floor-tmux.mjs';

// 순회 첫 세션 목록은 읽혔는데 전달·재알림·재확인 시점의 조회만 실패하는 경우(KDN-TODO-1012·1017).
// 실제 tmux 바닥의 list에 가짜 tmux 결과를 넣는다. 역할·전달은 모두 가짜다.
const MIN = 60_000, T0 = Date.parse('2026-12-28T00:00:00Z');
const at = minute => new Date(T0 + minute * MIN).toISOString();
const FAIL = {status: 1, stdout: '', stderr: 'error connecting to /tmp/fixture (Permission denied)'};
const ABSENT = {status: 1, stdout: '', stderr: 'no server running on /tmp/fixture'};
const listing = pids => ({status: 0, stderr: '',
  stdout: Object.entries(pids).map(([role, pid]) => `kadan-${role}\t0\t0\t${pid}`).join('\n')});
const floorOf = result => ({name: 'tmux', read: () => '작업 중', alive: () => true,
  list: options => tmuxFloor.list({...options, run: () => result()})});

// ======== KDN-TODO-1012 (1): 감시 AI 보고 전달 ========
const B = 'qa-감독', A = 'qa-상위', TOP = 'qa-최상위';
const W = 'qa-작업자', PARENTS = new Map([[W, B], [B, A], [A, TOP], [TOP, '@user']]);
const ALL = listing({[W]: 9, [B]: 1, [A]: 2, [TOP]: 3});
const CARD = {id: 'task', key: 'qa/task', role: W, status: 'assigned', workType: 'execution', activity: 'running',
  activityRole: W, activityAt: at(0), at: at(0)};
const STARTED = [{kind: 'start', role: W, session: `kadan-${W}`, panePid: 9, t: at(0)},
  {kind: 'send', role: W, session: `kadan-${W}`, by: B, mailId: 'm', taskId: 'task', executionKey: 'qa/task', t: at(0)}];
function reportFixture(options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-report-list-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  const f = {home, sent: [], result: ALL};
  for (const entry of STARTED) appendLedger(entry, home);
  f.reports = new WatchReports({home, readCards: () => [CARD], readWorks: () => [], floor: floorOf(() => f.result),
    send: (role, message) => { f.sent.push([role, message]); }, ...options});
  f.submit = () => f.reports.submit(f.reports.request({source: 'stall', role: W, taskId: 'task',
    parents: PARENTS, superRole: TOP}).requestId, '정체', '멈춘 듯하다');
  f.retry = () => f.reports.retryHeld(readLedger(home), PARENTS);
  f.deliveries = () => readLedger(home).filter(e => e.kind === 'watch-ai-delivery');
  f.to = () => f.sent.map(([role]) => role);
  return f;
}

test('감시 AI 보고: 목록이 읽히면 살아 있는 직속 상위에게, 서버가 정말 없으면 사용자에게 간다', () => {
  const f = reportFixture();
  f.submit();
  assert.deepEqual(f.to(), [B]);
  const g = reportFixture();
  g.result = ABSENT; g.submit();
  assert.deepEqual(g.to(), ['@user']);
});

test('감시 AI 보고: 전달 때 목록 조회만 실패하면 다른 상위로 보내지 않고, 읽히는 순회에 직속 상위에게 한 번 보낸다', () => {
  for (const alertHold of [null, () => null]) {
    const f = reportFixture({alertHold});
    f.result = FAIL;
    const report = f.submit();
    assert.deepEqual(f.to(), [], '못 읽은 때는 아무에게도 보내지 않는다');
    assert.equal(f.reports.receipt(report.requestId).complete, true, '보고 자체는 끝난 것으로 남아 점검 오류가 되지 않는다');
    const rows = readLedger(f.home).length;
    for (let n = 0; n < 5; n++) f.retry();
    assert.equal(readLedger(f.home).length, rows, '실패가 이어지는 순회에는 원장이 늘지 않는다');
    f.result = ALL;
    f.retry(); f.retry();
    assert.deepEqual(f.to(), [B]);
    assert.match(f.sent[0][1], /멈춘 듯하다/);
    assert.equal(f.deliveries().at(-1).delivery, 'sent');
  }
});

// ======== KDN-TODO-1012 (2): 우편 재알림 ========
const letter = {kind: 'send', mailId: '00000000-0000-4000-8000-000000000001', role: B, by: 'qa-보낸이', t: at(0), expectReply: true};
function mailFixture(mail, failAt) {
  const entries = [[B, 1], [A, 2]].map(([role, pid]) => ({kind: 'start', role, session: `kadan-${role}`, panePid: pid, t: at(-60)}));
  entries.push(mail);
  const f = {sent: [], records: [], minute: 0, calls: 0, entries};
  const watch = new MailWatch({record: e => { f.records.push({...e, minute: f.minute}); entries.push(e); },
    send: role => f.sent.push([f.minute, role])});
  f.tick = minute => {
    f.minute = minute; f.calls = 0;
    watch.tick({entries: [...entries], cards: [], works: [], now: T0 + minute * MIN, parents: PARENTS,
      floor: floorOf(() => (failAt(minute, ++f.calls) ? FAIL : listing({[B]: 1, [A]: 2}))),
      readEntries: () => [...entries], readCards: () => [], readWorks: () => []});
  };
  return f;
}
const modern = {...letter, transport: 'mailbox', mailRule: MAIL_RULE};
for (const nth of [1, 2]) {
  test(`우편 재알림: ${nth}번째 목록 조회만 실패한 순회는 미루고, 다음 순회에 같은 수신자에게 한 번 보낸다`, () => {
    for (const [name, mail, due] of [['옛 규칙', letter, 5], ['새 규칙', modern, 0]]) {
      const f = mailFixture(mail, (minute, call) => minute === due && call >= nth);
      f.tick(due); f.tick(due + 1); f.tick(due + 2);
      assert.deepEqual(f.sent, [[due + 1, B]], name);
    }
  });
  test(`상위 알림(escalate): ${nth}번째 목록 조회만 실패해도 버리거나 다른 상위로 보내지 않고 다음 순회에 직속 상위에게 한 번 보낸다`, () => {
    const f = mailFixture(modern, (minute, call) => minute === 20 && call >= nth);
    f.tick(0); f.tick(5); f.tick(20); f.tick(21); f.tick(22);
    assert.deepEqual(f.sent, [[0, B], [5, B], [21, A]]);
  });
}

// ======== KDN-TODO-1017: 입력 큐 재개의 전송 직전 재확인 ========
async function queue({failures}) {
  const controller = new AbortController(), banner = `이전 출력\n\n  ${QUEUE_BANNER}\n\n› \n`;
  let minute = 0, seen = -1, calls = 0, failed = 0, screen = banner;
  const entries = [...STARTED];
  const rows = [], enters = [], sent = [];
  const list = () => {
    if (seen !== minute) { seen = minute; calls = 0; }
    if (++calls === 1 || failed >= failures) return listing({[W]: 9});
    failed++;
    return FAIL;
  };
  await runWatch({floor: {...floorOf(list), read: () => screen}, readEntries: () => [...entries], readCards: () => [CARD], readWorks: () => [],
    record: e => { entries.push({...e, t: at(minute)}); rows.push({...e, minute}); },
    sendQueueEnter: () => { enters.push(minute); screen = '›\n Thinking…'; return {}; }, sendAlert: (role, message) => sent.push([minute, message]),
    intervalMs: MIN, stallN: 100, routes: new Map(), superRole: null, now: () => T0 + minute * MIN, print: () => {},
    spawn: () => ({status: 0, stdout: ''}), signal: controller.signal,
    sleep: async ms => { if (ms === MIN && ++minute >= 5) controller.abort(); }});
  return {enters, sent, queue: rows.filter(e => e.kind === 'queue-resume').map(e => [e.minute, e.action, e.reason ?? e.transition ?? null]),
    alerts: rows.filter(e => e.kind === 'alert').map(e => [e.minute, e.alertKind, Boolean(e.resolved)])};
}
test('입력 큐 재개: 전송 직전 목록 조회 실패는 취소 줄을 남기지 않고 다음 순회에 한 번 보낸다. 경보는 3회 이어질 때만 하나 연다', async () => {
  const steps = from => [[from, 'attempt', null], [from, 'sent', null], [from, 'transition', 'progress']];
  assert.deepEqual(await queue({failures: 0}), {enters: [0], sent: [], queue: steps(0), alerts: []});
  assert.deepEqual(await queue({failures: 1}), {enters: [1], sent: [], queue: steps(1), alerts: []});
  assert.deepEqual(await queue({failures: 2}), {enters: [2], sent: [], queue: steps(2), alerts: []});
  // 3회째(2분)에 입력큐 경보를 열고, 확인이 되면 Enter를 한 번 보내고 닫는다.
  assert.deepEqual(await queue({failures: 3}), {enters: [3], sent: [], queue: steps(3),
    alerts: [[2, '입력큐', false], [3, '입력큐', true]]});
  // 계속 실패하면 Enter 없이 그 경보 하나를 열어 둔다. 같은 창에 '멈춤'을 겹쳐 올리지 않는다.
  assert.deepEqual(await queue({failures: Infinity}), {enters: [], sent: [], queue: [], alerts: [[2, '입력큐', false]]});
});
