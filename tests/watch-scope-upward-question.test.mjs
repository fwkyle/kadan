// Why: 발령된 실행이 하나도 없을 때 아래 감독이 직속 상위에게 답을 기다리는 질문을 보내면, 받는 감독이 점검 범위에 없어
// 그 세션이 한도로 멈춰도 경보와 관찰이 없었다(KDN-TODO-1132). 역할 이름·우편 글은 모두 가짜 값이다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {buildSupervisorScope} from '../src/watch-scope.mjs';
import {peerResponsibilities} from '../src/peer-mail.mjs';
import {watchResponsibility} from '../src/watch-report.mjs';
import {runWatch} from '../src/watch-runner.mjs';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {watchLedgerQueryStats} from '../src/watch-ledger-query.mjs';
import {listOf} from './helpers/watch-entries.mjs';

const EPOCH = Date.parse('2026-12-02T03:00:00Z');
const stamp = m => new Date(EPOCH + m * 60_000).toISOString();
const W = 'qa-worker', BOSS = 'qa-boss', TOP = 'qa-top', HEAD = 'qa-head';
const parents = new Map([[W, BOSS], [BOSS, TOP], [TOP, '@user']]);
const start = (role, roleProfile, panePid, m = 0) => ({kind: 'start', role, session: `kadan-${role}`, panePid, harness: 'claude',
  cmd: 'claude --model claude-opus-5-6', ...(roleProfile ? {roleProfile} : {}), t: stamp(m)});
const starts = [start(W, 'worker', 1), start(BOSS, 'conductor', 2), start(TOP, 'super', 3)];
const ask = (by, role, extra = {}) => ({kind: 'send', mailId: 'q1', by, role, session: `kadan-${role}`, transport: 'mailbox',
  expectReply: true, t: stamp(1), ...extra});
const work = {key: 'qa/work-1', owner: BOSS, status: 'open', board: 'qa', executions: [], at: stamp(0)};
const sessions = (entries, {table = parents, works = [work], cards = []} = {}) =>
  [...buildSupervisorScope(cards, entries, table, works).sessions].sort();

test('발령된 실행 0개: 아래 감독이 직속 상위에게 보낸 답 대기 질문이면 받는 감독이 점검 범위에 든다', () => {
  assert.deepEqual(sessions(starts), [], '질문이 없으면 전과 같이 아무도 없다');
  assert.deepEqual(sessions([...starts, ask(BOSS, TOP)]), ['kadan-qa-top']);
  assert.deepEqual(sessions([...starts, ask(BOSS, TOP, {workKey: work.key})]), ['kadan-qa-top'], '열린 업무에 붙인 질문');
  // 시작 기록에 프로필이 없는 옛 역할은 관계표에서 하위를 둔 상위면 감독이다.
  const old = [start(W, null, 1), start(BOSS, null, 2), start(TOP, null, 3)];
  assert.deepEqual(sessions([...old, ask(BOSS, TOP)]), ['kadan-qa-top']);
});

test('받는 감독 위의 상위 사슬도 함께 들고, 비서와 사용자에서 멈춘다', () => {
  const chain = new Map([[W, BOSS], [BOSS, TOP], [TOP, HEAD], [HEAD, '@user']]);
  assert.deepEqual(sessions([...starts, start(HEAD, 'super', 4), ask(BOSS, TOP)], {table: chain}), ['kadan-qa-head', 'kadan-qa-top']);
  const secretary = new Map([[W, BOSS], [BOSS, TOP], [TOP, '비서'], ['비서', '@user']]);
  assert.deepEqual(sessions([...starts, ask(BOSS, TOP)], {table: secretary}), ['kadan-qa-top']);
  assert.deepEqual(sessions([...starts, ask(TOP, '비서')], {table: secretary}), []);
});

test('작업자 질문·직속이 아닌 상위·아래로 보낸 질문·답을 요청하지 않은 우편은 넣지 않는다', () => {
  assert.deepEqual(sessions([...starts, ask(W, BOSS)]), [], '작업자 질문');
  const oldWorker = [start(W, null, 1), start(BOSS, 'conductor', 2), start(TOP, 'super', 3)];
  assert.deepEqual(sessions([...oldWorker, ask(W, BOSS)]), [], '프로필 없는 옛 작업자');
  const chain = new Map([[W, BOSS], [BOSS, TOP], [TOP, HEAD], [HEAD, '@user']]);
  assert.deepEqual(sessions([...starts, ask(BOSS, HEAD)], {table: chain}), [], '한 칸 건너뛴 상위');
  assert.deepEqual(sessions([...starts, ask(TOP, BOSS)]), [], '상위가 아래로 보낸 질문');
  assert.deepEqual(sessions([...starts, ask(BOSS, TOP, {expectReply: undefined})]), [], '답을 요청하지 않은 우편');
  assert.deepEqual(sessions([...starts, ask(BOSS, TOP, {notificationOnly: true})]), [], '기록용 알림');
});

test('최종 답장·취소·닫기로 질문이 닫히면 바로 빠지고, 중간 답장으로는 남는다', () => {
  const base = [...starts, ask(BOSS, TOP)];
  const reply = extra => ({kind: 'send', mailId: 'a1', by: TOP, role: BOSS, transport: 'mailbox', replyTo: 'q1', t: stamp(2), ...extra});
  assert.deepEqual(sessions([...base, reply()]), ['kadan-qa-top'], '중간 답장');
  assert.deepEqual(sessions([...base, reply({replyFinal: true})]), [], '최종 답장');
  assert.deepEqual(sessions([...base, {kind: 'mail-cancel', mailId: 'q1', by: BOSS, role: TOP, t: stamp(2)}]), [], '취소');
  assert.deepEqual(sessions([...base, {kind: 'mail-resolve', mailId: 'q1', by: '사람', role: TOP, mode: 'manual',
    reason: '이미 처리함', t: stamp(2)}]), [], '닫기');
});

test('붙인 업무가 닫혔거나 일시정지면 빼고, 질문을 받아 만든 업무가 일시정지여도 뺀다', () => {
  for (const status of ['done', 'cancelled', 'hold']) {
    assert.deepEqual(sessions([...starts, ask(BOSS, TOP, {workKey: work.key})], {works: [{...work, status}]}), [], status);
    const byExecution = {...work, status, executions: [{key: 'qa/exec-1'}]};
    assert.deepEqual(sessions([...starts, ask(BOSS, TOP, {executionKey: 'qa/exec-1'})], {works: [byExecution]}), [], `실행으로 연결 ${status}`);
  }
  const linked = status => [work, {...work, key: 'qa/work-2', mailRefs: ['q1'], status}];
  assert.deepEqual(sessions([...starts, ask(BOSS, TOP)], {works: linked('hold')}), []);
  // 질문을 받아 만든 업무가 끝났는데 답장이 없으면 답할 일은 남아 있다(슈퍼 간 질문과 같은 기준).
  assert.deepEqual(sessions([...starts, ask(BOSS, TOP)], {works: linked('done')}), ['kadan-qa-top']);
});

test('받는 이름의 이전 세대에게 간 질문은 새 세대의 점검 근거가 아니다', () => {
  const next = [...starts, ask(BOSS, TOP), {kind: 'stop', role: TOP, session: `kadan-${TOP}`, t: stamp(2)}, start(TOP, 'super', 9, 3)];
  assert.deepEqual(sessions(next), []);
  assert.deepEqual(sessions([...next, ask(BOSS, TOP, {mailId: 'q2', t: stamp(4)})]), ['kadan-qa-top'], '새 세대에게 다시 물은 질문');
});

test('이미 점검 범위에 있는 감독에게는 항목을 더하지 않아 책임 지문과 슈퍼 간·비서 질문의 항목이 그대로다', () => {
  const card = {id: 'exec-1', key: 'qa/exec-1', role: W, board: 'qa', status: 'assigned', workType: 'execution', at: stamp(0)};
  const base = [...starts, {kind: 'send', role: W, by: BOSS, taskId: 'exec-1', executionKey: card.key, t: stamp(0)}];
  const scope = list => buildSupervisorScope([card], list, parents, [work]).entries;
  assert.deepEqual(scope([...base, ask(BOSS, TOP)]), scope(base));
  const print = list => watchResponsibility(TOP, [card], list, parents, 'supervisor-health', [work]);
  assert.equal(print([...base, ask(BOSS, TOP)]), print(base));
  // 상위와 아래가 모두 슈퍼감독이면 슈퍼 간 질문이 이미 잡는다.
  const supers = [start(BOSS, 'super', 2), start(TOP, 'super', 3), ask(BOSS, TOP)];
  assert.equal(peerResponsibilities(supers, parents, [work]).length, 1);
  assert.deepEqual(buildSupervisorScope([], supers, parents, [work]).entries.map(e => [e.role, e.taskId]), [[TOP, 'mail:q1']]);
  const secretary = [...starts, ask('비서', TOP), ask(BOSS, TOP, {mailId: 'q2'})];
  assert.deepEqual(buildSupervisorScope([], secretary, parents, [work]).entries.map(e => e.taskId), ['mail:q1']);
  // 새 질문은 답할 책임(놀고 있음의 할 일) 목록에 들어가지 않는다.
  assert.deepEqual(peerResponsibilities([...starts, ask(BOSS, TOP)], parents, [work]), []);
});

test('감시 수집 손잡이에서도 배열과 같은 답이고 매 주기 원장 조회를 새로 열지 않는다', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-upward-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  for (const entry of [...starts, ask(BOSS, TOP)]) appendLedger(entry, home);
  const works = [work], cards = [];
  const reader = createWatchMailReader(home, null, {readCards: () => cards, readWorks: () => works, readRoles: () => [TOP]});
  const cycle = () => {
    const raw = reader.readEntries(), entries = reader.project(raw, cards);
    reader.letters(raw);
    return {entries, scope: buildSupervisorScope(cards, entries, parents, works)};
  };
  const first = cycle();
  assert.deepEqual([...first.scope.sessions], ['kadan-qa-top']);
  assert.deepEqual(first.scope, buildSupervisorScope(cards, listOf(first.entries), parents, works));
  const opened = watchLedgerQueryStats.opens;
  cycle();
  appendLedger({kind: 'watch-cycle', by: 'watch', ok: true, t: stamp(5)}, home);
  assert.deepEqual([...cycle().scope.sessions], ['kadan-qa-top']);
  assert.equal(watchLedgerQueryStats.opens - opened, 0);
});

// ---- runWatch 통합 시험: 발령된 실행 0개 ----
const RULE = '─'.repeat(80);
const PROMPT = ['', RULE, '❯ ', RULE, '  ~/Dev/demo[main]', '  Opus 5.6 | effort:high | ctx:40%'];
const IDLE = ['⏺ 확인을 마쳤습니다.', ...PROMPT].join('\n');
const limitScreen = head => [`${head} Usage limit reached again · set to continue automatically at 10:30pm`,
  "  ⎿  You've hit your 5-hour limit · resets 10:30pm (Asia/Seoul)", ...PROMPT].join('\n');

async function watch({question, topScreen, until = 45}) {
  const entries = [...starts, ...(question ? [ask(BOSS, TOP, question === true ? {} : question)] : [])];
  const records = [], userNotices = [], nudges = [], sent = [];
  let minute = 2;
  const controller = new AbortController();
  await runWatch({
    signal: controller.signal, intervalMs: 60_000, stallN: 5, stallAfterMs: 300_000, idleMs: 15 * 60_000,
    parents, routes: new Map(), superRole: TOP, now: () => EPOCH + minute * 60_000, userNotify: true,
    floor: {name: 'fake', list: () => starts.map(s => ({session: s.session, pid: s.panePid})),
      read: s => (s === `kadan-${TOP}` ? topScreen : IDLE), alive: () => true},
    readEntries: () => entries, readCards: () => [], readWorks: () => [work],
    resume429: () => assert.fail('자동 재개 없음'),
    sendAlert: (role, message) => sent.push({role, message}),
    sendNudge: (role, message) => nudges.push({role, message}),
    record: e => { records.push({...e, minute}); entries.push({...e, t: stamp(minute)}); },
    spawn: (cmd, args) => { if (cmd === 'osascript') userNotices.push(args.join(' ')); return {status: 0, stdout: ''}; },
    print: () => {},
    sleep: async () => { if (++minute >= until) controller.abort(); },
  });
  return {userNotices, nudges, sent, alerts: records.filter(e => e.kind === 'alert' && !e.resolved)};
}

test('runWatch: 질문을 안은 최상위 감독이 한도 화면이면 사용자에게 한도 경보가 한 번 나간다', async () => {
  for (const head of ['⏺', '∷']) {
    const r = await watch({question: true, topScreen: limitScreen(head)});
    const limits = r.alerts.filter(e => e.alertKind === '한도');
    assert.deepEqual(limits.map(e => [e.role, e.recipient, e.delivered]), [[TOP, '@user', true]], head);
    assert.equal(r.userNotices.filter(text => /한도 kadan-qa-top/u.test(text)).length, 1, head);
  }
  const without = await watch({question: false, topScreen: limitScreen('⏺')});
  assert.deepEqual(without.alerts, [], '질문이 없으면 전과 같이 점검 밖이다');
});

test('runWatch: 평소 화면이면 업무에 붙이지 않은 질문은 놀고 있음과 새 알림을 만들지 않는다', async () => {
  const r = await watch({question: true, topScreen: IDLE});
  assert.deepEqual([r.alerts, r.nudges, r.userNotices, r.sent], [[], [], [], []]);
});

// 놀고 있음은 원래 업무에 붙인 질문을 답할 상위의 할 일로 센다. 점검 범위에 들어 화면 시간을 재게 되면서, 발령 이력이 있는 업무와
// 같은 기존 규칙(15분 본인, 30분 상위)이 발령 전 업무에도 적용된다(2026-12-30 감독 결정). 관찰은 2분에 시작한다.
test('runWatch: 업무에 붙인 질문이면 기존 놀고 있음 규칙대로 15분에 본인, 30분에 상위에게 알리고, 한도 화면이면 한도만 알린다', async () => {
  const question = {workKey: work.key};
  const idle = await watch({question, topScreen: IDLE});
  assert.deepEqual(idle.alerts.map(e => [e.minute - 2, e.alertKind, e.role, e.recipient]),
    [[15, '놀고 있음', TOP, TOP], [30, '놀고 있음', TOP, '@user']]);
  assert.deepEqual(idle.nudges.map(n => n.role), [TOP]);
  assert.equal(idle.userNotices.length, 1);
  const limited = await watch({question, topScreen: limitScreen('⏺')});
  assert.deepEqual(limited.alerts.map(e => [e.alertKind, e.role, e.recipient]), [['한도', TOP, '@user']]);
  assert.deepEqual(limited.nudges, []);
  assert.equal(limited.userNotices.length, 1);
});
