import test from 'node:test';
import assert from 'node:assert/strict';
import {answerWaitingLetters, emptySleepScan, isAnswerWaiting, scanSleeping, sleepingQuestions,
  sleepingQuestionsOf, sleepingRolesOf, SLEEPING_NOTICE_KIND} from '../src/sleeping-questions.mjs';
import {mailboxLetters} from '../src/mailbox-state.mjs';
import {launchStart} from '../src/role-conversation.mjs';

// Why: 잠든 역할 앞 답 대기 질문의 셈은 하나다. 감시기 알림·오늘 패널·재우기 판정이 같은 통 수를 낸다
// (예외 하나: 답을 요청한 발령은 알림·패널에서만 뺀다 — 재우기 판정은 tests/role-sleep.test.mjs).
// 번호([N…]·[P…])는 설계 문서 "PR-2 기대값 표"의 줄이다.
const at = minutes => new Date(Date.parse('2026-12-01T00:00:00.000Z') + minutes * 60_000).toISOString();
const start = (role, more = {}) => ({kind: 'start', role, session: `kadan-${role}`, panePid: 1, cmd: 'claude --model m',
  cwd: `/work/${role}`, t: at(0), ...more});
const sleep = (role, more = {}) => ({kind: 'stop', role, session: `kadan-${role}`, by: 'top', sleep: true,
  conversation: 'c', repoRoot: '/repo/app', t: at(10), ...more});
const ask = (mailId, to, more = {}) => (
  {kind: 'send', mailId, role: to, by: 'asker', expectReply: true, t: at(20), ...more});
const view = entries => sleepingQuestionsOf(entries).map(({noticed, ...item}) => ({...item, noticed: [...noticed]}));

test('잠든 역할 앞 답 대기 질문을 역할마다 모은다: 통 수·우편 ID·가장 오래된 시각·범위 경로', () => {
  const entries = [start('nap'), start('asker'), sleep('nap'), ask('q2', 'nap', {t: at(30)}), ask('q1', 'nap')];
  // sleepSeq: 그 세션의 수명 사건 순번(start 1, 잠재움 stop 2), sleepAt: 그 잠재움 줄의 시각.
  assert.deepEqual(view(entries), [{role: 'nap', session: 'kadan-nap', count: 2, mailIds: ['q2', 'q1'],
    oldestAt: at(20), noticed: [], sleepSeq: 2, sleepAt: at(10), basis: '/repo/app'}]);
  // 살아 있는 역할 앞 질문은 세지 않는다.
  assert.deepEqual(view([start('nap'), ask('q1', 'nap')]), []);
});

test('[P4] 범위 경로: 잠재움 줄에 repoRoot가 없으면 그 세대를 띄운 작업 폴더를 쓴다(다시 연 start의 폴더는 쓰지 않는다)', () => {
  const reuse = {kind: 'start', role: 'nap', session: 'kadan-nap', panePid: 1, cwd: '/somewhere/else', t: at(5)};
  const entries = [start('nap'), reuse, sleep('nap', {repoRoot: undefined}), ask('q1', 'nap')];
  assert.equal(view(entries)[0].basis, '/work/nap');
  const bare = [{...start('nap'), cwd: undefined}, sleep('nap', {repoRoot: undefined}), ask('q1', 'nap')];
  assert.equal(view(bare)[0].basis, null, '둘 다 없으면 null');
});

test('[N7][N9][P6] 깨우거나(start) 종료로 바꾸면(sleep 없는 stop) 잠든 역할이 아니다', () => {
  const base = [start('nap'), sleep('nap'), ask('q1', 'nap')];
  assert.equal(view(base).length, 1);
  assert.deepEqual(view([...base, start('nap', {t: at(40)})]), []);
  assert.deepEqual(view([...base, {kind: 'stop', role: 'nap', session: 'kadan-nap', sessionGone: true,
    sleepEnded: true, t: at(40)}]), []);
  // restart: true인 stop은 수명 사건이지만 잠재움이 아니다.
  assert.deepEqual(view([start('nap'), {...sleep('nap'), restart: true}, ask('q1', 'nap')]), []);
});

test('[N13][N14] 답 대기 질문만 센다: 일반 우편·발령·기록용 알림·자동 생성 우편·역할이 묻는 질문은 세지 않는다', () => {
  const entries = [start('nap'), start('asker'), sleep('nap'),
    ask('plain', 'nap', {expectReply: false}),
    {kind: 'send', mailId: 'task', role: 'nap', by: 'asker', taskId: 'card-1', t: at(21)},
    ask('note', 'nap', {notificationOnly: true}),
    ask('auto', 'nap', {systemGenerated: 'task-completion'}),
    ask('mine', 'asker', {by: 'nap'}),
    ask('real', 'nap')];
  assert.deepEqual(view(entries).map(item => [item.role, item.count, item.mailIds]), [['nap', 1, ['real']]]);
});

test('[N4][N5] 답이 달리거나 취소된 질문은 빠진다', () => {
  const entries = [start('nap'), start('asker'), sleep('nap'), ask('q1', 'nap'), ask('q2', 'nap'), ask('q3', 'nap'),
    {kind: 'send', mailId: 'a1', role: 'asker', by: 'nap', replyTo: 'q1', replyFinal: true, t: at(25)},
    {kind: 'mail-cancel', mailId: 'q2', role: 'nap', by: 'asker', t: at(26)}];
  assert.deepEqual(view(entries)[0].mailIds, ['q3']);
});

test('이번 잠에 이미 알린 우편 ID: 이번 잠을 보고 보낸 알림 기록(sleepSeq가 같은 것)만 모은다', () => {
  const notice = (mailIds, more = {}) => ({kind: SLEEPING_NOTICE_KIND, by: 'watch', role: 'nap', session: 'kadan-nap',
    sleepSeq: 2, count: mailIds.length, mailIds, newMailIds: mailIds, delivered: true, t: at(22), ...more});
  const first = [start('nap'), sleep('nap'), ask('q1', 'nap'), notice(['q1'])];
  assert.deepEqual(view(first)[0].noticed, ['q1']);
  assert.deepEqual(view([...first, ask('q2', 'nap'), notice(['q1', 'q2'])])[0].noticed, ['q1', 'q2']);
  // 깨웠다 다시 재우면 앞 기록은 지난 것이다(새 잠은 그 세션의 네 번째 수명 사건이다).
  const again = [...first, start('nap', {t: at(40)}), sleep('nap', {t: at(50)})];
  assert.deepEqual([view(again)[0].sleepSeq, view(again)[0].noticed], [4, []]);
  // 앞 잠을 보고 보낸 기록이 새 잠재움 줄 뒤에 적혀도(보낸 뒤 기록 전에 깨웠다 재움) 새 잠의 것이 아니다.
  assert.deepEqual(view([...again, notice(['q1'])])[0].noticed, []);
  assert.deepEqual(view([...again, notice(['q1'], {sleepSeq: 4})])[0].noticed, ['q1']);
  // 어느 잠인지 적지 않은 기록은 이번 잠의 것으로 치지 않는다.
  const unmarked = [start('nap'), sleep('nap'), ask('q1', 'nap'), notice(['q1'], {sleepSeq: undefined})];
  assert.deepEqual(view(unmarked)[0].noticed, []);
  // 다른 역할의 기록은 섞이지 않는다.
  const foreign = [start('nap'), sleep('nap'), ask('q1', 'nap'), notice(['q1'], {role: 'other'})];
  assert.deepEqual(view(foreign)[0].noticed, []);
});

test('역할 이름 오름차순으로 돌려준다', () => {
  const entries = ['b', 'c', 'a'].flatMap(role => [start(role), sleep(role), ask(`q-${role}`, role)]);
  assert.deepEqual(view(entries).map(item => item.role), ['a', 'b', 'c']);
});

test('이어 붙은 줄만 훑어도(오늘 패널) 처음부터 훑은 것과 같다', () => {
  const entries = [start('nap'), sleep('nap'), ask('q1', 'nap')];
  const state = scanSleeping(entries, emptySleepScan());
  assert.equal(sleepingRolesOf(state).length, 1);
  const more = [...entries, ask('q2', 'nap'), start('nap', {t: at(40)}), sleep('nap', {t: at(50)}), ask('q3', 'nap')];
  scanSleeping(more, state);
  assert.equal(state.scanned, more.length);
  const strip = list => list.map(({noticed, ...item}) => item);
  assert.deepEqual(strip(sleepingQuestions(state, answerWaitingLetters(more))), strip(sleepingQuestionsOf(more)));
  // 잠든 역할이 없으면 우편 목록을 만들지 않는다.
  assert.deepEqual(sleepingQuestionsOf([start('nap'), ask('q1', 'nap')], () => assert.fail('부르지 않는다')), []);
});

test('세 곳이 같은 통 수를 낸다(발령이 없는 원장): 감시기 조건(isAnswerWaiting)과 재우기 판정의 옛 조건은 한 경우만 다르다', () => {
  const entries = [start('nap'), start('asker'), ask('q1', 'nap'), ask('q2', 'nap', {notificationOnly: true}),
    ask('q3', 'nap', {systemGenerated: 'task-completion'}), ask('q4', 'nap', {expectReply: false}),
    {kind: 'send', mailId: 'a1', role: 'asker', by: 'nap', replyTo: 'q1', replyFinal: true, t: at(25)},
    ask('q5', 'nap')];
  // 재우기 판정이 PR-1에서 쓰던 조건(sleep-check.mjs): 답 대기 보기에서 기록용 알림·자동 생성 우편만 뺀다.
  const legacy = list => mailboxLetters(list, undefined, {view: 'waiting'})
    .filter(letter => !letter.notificationOnly && !letter.systemGenerated).map(letter => letter.mailId);
  assert.deepEqual(answerWaitingLetters(entries).map(letter => letter.mailId), legacy(entries));
  assert.deepEqual(legacy(entries), ['q5']);
  // 다른 한 경우: 답을 요청하면서 그 자체가 마지막 답인 우편. 감시기는 답 대기로 세지 않는다(새 조건은 감시기를 따른다).
  const both = [...entries, ask('q6', 'nap', {replyFinal: true})];
  assert.deepEqual(legacy(both), ['q5', 'q6']);
  assert.deepEqual(answerWaitingLetters(both).map(letter => letter.mailId), ['q5']);
  assert.equal(isAnswerWaiting({expectReply: true, replyStatus: 'waiting', currentRecipient: 'nap'}), true);
  assert.equal(isAnswerWaiting({expectReply: true, replyStatus: 'answered', currentRecipient: 'nap'}), false);
  assert.equal(isAnswerWaiting({expectReply: true, replyStatus: 'waiting', currentRecipient: ''}), false);
});

// ── 2라운드(검수 exec-12ae6ec4) ───────────────────────────────────────────────────────────────
test('[12ae6ec4-3] 답을 요청한 발령(taskId가 있는 우편)은 잠든 역할 앞 질문으로 세지 않는다', () => {
  const dispatch = {kind: 'send', mailId: 'd1', dispatchId: 'd1', role: 'nap', by: 'asker', taskId: 'card-1',
    expectReply: true, t: at(21)};
  assert.deepEqual(view([start('nap'), start('asker'), sleep('nap'), dispatch]), []);
  assert.deepEqual(view([start('nap'), start('asker'), sleep('nap'), dispatch, ask('q1', 'nap')])
    .map(item => [item.count, item.mailIds]), [[1, ['q1']]], '일반 질문은 그대로 센다');
});

test('[12ae6ec4-4] 저장소 뿌리가 없고 지금 세대의 작업 폴더도 모르면 범위 경로는 null이다 — 과거 세대의 폴더를 쓰지 않는다', () => {
  const bare = sleep('nap', {repoRoot: undefined});
  const ended = {kind: 'stop', role: 'nap', session: 'kadan-nap', by: 'top', t: at(3)};
  // 작업 폴더가 있는 과거 세대 → 종료 → 작업 폴더를 모르는 새 세대 → 저장소 뿌리 없는 잠재움.
  const unknown = [start('nap'), ended, {...start('nap', {t: at(5), panePid: 2}), cwd: undefined}, bare,
    ask('q1', 'nap')];
  assert.equal(view(unknown)[0].basis, null);
  // 새 세대를 띄운 기록에 실행 명령도 없으면(그 세대를 띄운 start를 모름) 마찬가지다.
  const nameless = [start('nap'), ended, {kind: 'start', role: 'nap', session: 'kadan-nap', panePid: 2, t: at(5)},
    bare, ask('q1', 'nap')];
  assert.equal(view(nameless)[0].basis, null);
  // 대조: 지금 세대의 작업 폴더를 알면 그 폴더다(과거 세대의 것이 아니다).
  const known = [start('nap'), ended, start('nap', {t: at(5), panePid: 2, cwd: '/work/new'}), bare, ask('q1', 'nap')];
  assert.equal(view(known)[0].basis, '/work/new');
  // 대조: 세션이 사라진 뒤 잠재움으로 기록만 한 역할(stop이 두 번 이어짐)은 그 세대의 폴더를 그대로 쓴다.
  const recorded = [start('nap'), ended, {...bare, sessionGone: true}, ask('q1', 'nap')];
  assert.equal(view(recorded)[0].basis, '/work/nap');
  // stop 없이 사라진 세대 뒤에 다른 pane의 명령 없는 start가 붙으면 그 세대를 띄운 start를 모른다.
  const orphan = [start('nap'), {kind: 'start', role: 'nap', session: 'kadan-nap', panePid: 9, cwd: '/x', t: at(5)},
    bare, ask('q1', 'nap')];
  assert.equal(view(orphan)[0].basis, null);
  // 깨우기가 쓰는 판정(launchStart)과 같은 답이다: 그 세대를 띄운 start의 작업 폴더, 모르면 null.
  const reuse = {kind: 'start', role: 'nap', session: 'kadan-nap', panePid: 1, cwd: '/somewhere/else', t: at(4)};
  for (const rows of [unknown, nameless, known, recorded, orphan, [start('nap'), reuse, bare, ask('q1', 'nap')]]) {
    const events = rows.filter(entry => entry.session === 'kadan-nap');
    const stopAt = events.findLastIndex(entry => entry.kind === 'stop');
    assert.equal(view(rows)[0].basis, launchStart(events.slice(0, stopAt))?.cwd ?? null);
  }
});

test('[PR-3] 훑기가 세션마다 그 세대를 띄운 시작 줄을 챙긴다 — 깨우기가 쓰는 판정(launchStart)과 같다', () => {
  const again = start('nap', {cmd: undefined, cwd: '/caller', t: at(5)}); // 살아 있는 세션을 다시 연 start
  const entries = [start('nap', {roleProfile: 'worker'}), again, sleep('nap'),
    start('other', {panePid: 7}), {...start('other', {panePid: 8, cmd: undefined}), t: at(6)}, sleep('other'),
    start('back', {t: at(1)}), sleep('back', {t: at(2)}), start('back', {cmd: 'claude --model n', t: at(3)}),
    sleep('back', {t: at(4)})];
  const state = scanSleeping(entries);
  const expected = role => launchStart(entries.filter(entry => entry.session === `kadan-${role}`).slice(0, -1));
  assert.equal(state.launch.get('kadan-nap'), entries[0], '다시 연 start가 아니라 띄운 start');
  assert.equal(state.launch.get('kadan-nap').roleProfile, 'worker');
  assert.equal(state.launch.get('kadan-other') ?? null, null, '다른 PID의 명령 없는 start 뒤에는 모른다');
  assert.equal(state.launch.get('kadan-back').cmd, 'claude --model n', '새 세대의 것');
  for (const role of ['nap', 'other', 'back']) assert.equal(state.launch.get(`kadan-${role}`) ?? null, expected(role), role);
  // 이어 훑어도 같다.
  const stepped = emptySleepScan();
  for (let i = 1; i <= entries.length; i++) scanSleeping(entries.slice(0, i), stepped);
  assert.deepEqual([...stepped.launch], [...state.launch]);
});
