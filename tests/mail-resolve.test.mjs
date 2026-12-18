import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger, readLedger, readMailLedger, readMailboxLedger} from '../src/ledger.mjs';
import {Mailbox, inboxCommand} from '../src/mailbox.mjs';
import {mailboxLetters, countWaitingReplies, isAnswerWaiting} from '../src/mailbox-state.mjs';
import {readMailboxViewPage, withMailboxView, mailboxWaitingCount, mailWaitingLetters} from '../src/mail-view.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {closeReplyWaits, replyWaitCloseLines} from '../src/work-reply-wait-close.mjs';
import {mailboxAwaitingReply} from '../src/dashboard-home.mjs';
import {hasOpenQuestion} from '../src/watch-status-line.mjs';
import {answerWaitingLetters} from '../src/sleeping-questions.mjs';
import {mailStateSelect, storedMailLetter} from '../src/mail-view-store.mjs';
import {taskIdentity, taskConnectionError} from '../src/task-identity.mjs';
import {CardStore} from '../src/card-store.mjs';
import {parseHierarchy} from '../src/hierarchy.mjs';
import {peerResponsibilities} from '../src/peer-mail.mjs';

// Why: 끝난 업무의 답 대기 표시가 우편함·감시·sleep·대시보드에 계속 쌓였다(2026-12-18, TODO:KDN-TODO-729).
// 받는 쪽의 수동 닫기(inbox resolve)와 업무 마감의 자동 닫기가 '답 없이 닫힘'으로 같은 결과를 내는지,
// 두 계산(우편함 투영·조회 캐시)이 같은 값을 내는지 본다.
const BOSS = '시험감독';
const tick = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-mail-resolve-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  const works = new WorkStore(home);
  const makeWork = key => works.create({key, title:'업무', goal:'결과', scope:'범위', acceptance:'조건',
    owner:BOSS, repoPath:home, board:'시험판'});
  const change = (key, action, fields = {}) => works.change(key, action, fields,
    {revision:works.get(key).revision, by:BOSS, note:'확인'});
  const ask = (to, from, extra = {}) => new Mailbox(home, to).send({by:from, message:`${from} 질문 ${Math.random()}`,
    expectReply:true, ...extra}).mailId;
  const letter = id => mailboxLetters(readMailboxLedger(home)).find(m => m.mailId === id);
  return {home, works, makeWork, change, ask, letter};
}
function viewAll(home, domain = null) {
  const result = [];
  let before = null;
  do {
    const page = readMailboxViewPage(home, {before, limit:7, domain});
    result.push(...page.items); before = page.next;
  } while (before !== null);
  return result.reverse();
}
// 우편함 투영과 조회 캐시(두 영역)가 완전히 같아야 한다.
function sameProjection(home) {
  for (const domain of [null, 'mailbox']) {
    const expected = mailboxLetters(domain ? readMailboxLedger(home) : readLedger(home));
    assert.deepEqual(viewAll(home, domain), expected);
    withMailboxView(home, store => {
      assert.equal(mailboxWaitingCount(store), countWaitingReplies(expected));
      assert.deepEqual(mailWaitingLetters(store), expected.filter(m => m.replyStatus === 'waiting'));
    }, {domain});
  }
}

test('수동 닫기: 받는 쪽이 이유와 함께 닫고, 읽음·답장은 생기지 않으며 두 번째는 멱등이다', () => {
  const {home, ask, letter} = fixture();
  const id = ask('b', 'a');
  const receiver = new Mailbox(home, 'b');
  const before = readMailLedger(home).length;
  const result = receiver.resolve(id, 'b', '  회의에서 답함  ');
  assert.deepEqual(result, {mailId:id, replyStatus:'resolved', resolvedBy:'b', reason:'회의에서 답함'});
  const rows = readMailLedger(home).slice(before);
  assert.equal(rows.length, 1);
  assert.deepEqual({...rows[0], t:undefined, _ledgerOrder:undefined},
    {kind:'mail-resolve', role:'b', mailId:id, by:'b', mode:'manual', reason:'회의에서 답함', t:undefined, _ledgerOrder:undefined});
  const closed = letter(id);
  assert.equal(closed.replyStatus, 'resolved'); assert.equal(closed.cancelled, false);
  assert.equal(closed.resolvedBy, 'b'); assert.equal(closed.resolvedMode, 'manual');
  assert.equal(closed.resolvedReason, '회의에서 답함'); assert.ok(closed.resolvedAt);
  assert.equal(closed.finalReplyId, undefined); assert.equal(closed.read, false);
  assert.ok(!readMailLedger(home).some(e => e.kind === 'send' && e.replyTo === id));
  assert.equal(new Mailbox(home, 'a').list({view:'waiting'}).length, 0);
  assert.equal(receiver.list({view:'to-reply'}).length, 0);
  const again = receiver.resolve(id, '사람', '다시');
  assert.deepEqual(again, {mailId:id, replyStatus:'resolved', already:true, resolvedBy:'b', reason:'회의에서 답함'});
  assert.equal(readMailLedger(home).length, before + 1);
  sameProjection(home);
});

test('수동 닫기 거절: 발신자·제3자·비질문·답변 완료·취소·빈 이유·긴 이유, 닫힌 뒤 답장·취소도 거절', () => {
  const {home, ask} = fixture();
  const id = ask('b', 'a');
  assert.throws(() => new Mailbox(home, 'a').resolve(id, 'a', '이유'), /받는 역할/);
  assert.throws(() => new Mailbox(home, 'c').resolve(id, 'c', '이유'), /우편 없음/);
  assert.throws(() => new Mailbox(home, 'b').resolve(id, 'c', '이유'), /받는 역할/);
  for (const reason of [undefined, true, '', '   ']) {
    assert.throws(() => new Mailbox(home, 'b').resolve(id, 'b', reason), /--reason/);
  }
  assert.throws(() => new Mailbox(home, 'b').resolve(id, 'b', 'x'.repeat(501)), /500자/);
  const plain = new Mailbox(home, 'b').send({by:'a', message:'알림'}).mailId;
  assert.throws(() => new Mailbox(home, 'b').resolve(plain, 'b', '이유'), /답변을 요청한 우편이 아닙니다/);
  const answered = ask('b', 'a');
  new Mailbox(home, 'a').send({by:'b', message:'답', replyTo:answered, replyFinal:true});
  assert.throws(() => new Mailbox(home, 'b').resolve(answered, 'b', '이유'), /최종 답변/);
  const cancelled = ask('b', 'a');
  new Mailbox(home, 'a').cancel(cancelled, 'a');
  assert.throws(() => new Mailbox(home, 'b').resolve(cancelled, 'b', '이유'), /취소/);
  new Mailbox(home, 'b').resolve(id, 'b', '이유');
  assert.throws(() => new Mailbox(home, 'a').send({by:'b', message:'늦은 답', replyTo:id, replyFinal:true}), /닫힌/);
  assert.throws(() => new Mailbox(home, 'a').cancel(id, 'a'), /답 없이 닫힌/);
  // CLI 경로: --reason 값이 없으면(true) 거절, 있으면 닫힌다.
  const cli = ask('b', 'a');
  assert.throws(() => inboxCommand(['resolve', cli], {role:'b', reason:true}, {home, by:'b'}), /--reason/);
  assert.equal(inboxCommand(['resolve', cli], {role:'b', reason:'정리'}, {home, by:'b'}).replyStatus, 'resolved');
  sameProjection(home);
});

test('인계 뒤에는 후임 수신자가 닫고, 원래 수신자는 닫지 못한다', () => {
  const {home, ask, letter} = fixture();
  const id = ask('b', 'a');
  appendLedger({kind:'handover', phase:'transferred', handoverId:'h1', from:'b', to:'b2', by:'b'}, home);
  assert.equal(letter(id).currentRecipient, 'b2');
  assert.throws(() => new Mailbox(home, 'b').resolve(id, 'b', '이유'), /우편 없음/);
  new Mailbox(home, 'b2').resolve(id, 'b2', '후임이 정리');
  assert.equal(letter(id).replyStatus, 'resolved');
  assert.equal(readMailLedger(home).at(-1).role, 'b2');
  sameProjection(home);
});

test('위조·손상 닫기 줄은 두 계산 모두 무시한다', () => {
  const {home, ask, letter} = fixture();
  const ids = Array.from({length:8}, () => ask('b', 'a', {}));
  const resolve = (mailId, extra) => appendLedger({kind:'mail-resolve', role:'b', mailId, by:'b', mode:'manual',
    reason:'이유', ...extra}, home);
  resolve(ids[0], {role:'a'});                      // 수신자가 아닌 role
  resolve(ids[1], {reason:'  '});                   // 빈 이유
  resolve(ids[2], {by:'a'});                        // 발신자가 manual로 닫음
  resolve(ids[3], {mode:'work-close', workKey:'r/w', workAction:'reopen'});
  resolve(ids[4], {mode:'unknown'});
  resolve(ids[5], {mode:'work-close', workAction:'complete'}); // workKey 없음
  new Mailbox(home, 'a').cancel(ids[6], 'a'); resolve(ids[6]);  // 취소 뒤
  resolve('missing-id');
  for (const id of ids.slice(0, 6)) assert.equal(letter(id).replyStatus, 'waiting', id);
  assert.equal(letter(ids[6]).replyStatus, 'cancelled');
  resolve(ids[7], {by:'사람'});                    // 사용자는 manual로 닫을 수 있다
  assert.equal(letter(ids[7]).replyStatus, 'resolved');
  // 먼저 온 확정만 인정한다: 닫힌 뒤 늦은 최종 답장 줄은 상태를 바꾸지 않는다.
  appendLedger({kind:'send', role:'a', by:'b', mailId:'late-final', replyTo:ids[7], replyFinal:true}, home);
  assert.equal(letter(ids[7]).replyStatus, 'resolved');
  sameProjection(home);
});

test('업무 완료·취소는 그 업무의 답 대기만 닫고, 열린·보류·다른 업무와 미연결·이미 끝난 질문은 그대로 둔다', () => {
  const {home, makeWork, change, ask, letter} = fixture();
  for (const key of ['r/done', 'r/cancel', 'r/open', 'r/hold']) makeWork(key);
  change('r/hold', 'update', {status:'hold'});
  const done = ask('b', 'a', {workKey:'r/done'}), done2 = ask('c', BOSS, {workKey:'r/done'});
  const answered = ask('b', 'a', {workKey:'r/done'});
  new Mailbox(home, 'a').send({by:'b', message:'답', replyTo:answered, replyFinal:true});
  const cancelled = ask('b', 'a', {workKey:'r/done'}); new Mailbox(home, 'a').cancel(cancelled, 'a');
  const cancel = ask('b', 'a', {workKey:'r/cancel'});
  const open = ask('b', 'a', {workKey:'r/open'}), hold = ask('b', 'a', {workKey:'r/hold'});
  const loose = ask('b', 'a');
  appendLedger({kind:'handover', phase:'transferred', handoverId:'h2', from:'c', to:'c2', by:'c'}, home);
  const finished = change('r/done', 'complete', {result:'끝'});
  assert.deepEqual(finished.replyWaitClose, {closed:[{mailId:done, role:'b'}, {mailId:done2, role:'c2'}], failed:[]});
  const auto = readMailLedger(home).filter(e => e.kind === 'mail-resolve');
  assert.deepEqual(auto.map(({mailId, role, by, mode, workKey, workAction, reason}) =>
    ({mailId, role, by, mode, workKey, workAction, reason})), [
    {mailId:done, role:'b', by:BOSS, mode:'work-close', workKey:'r/done', workAction:'complete', reason:'업무 완료로 자동 닫힘'},
    {mailId:done2, role:'c2', by:BOSS, mode:'work-close', workKey:'r/done', workAction:'complete', reason:'업무 완료로 자동 닫힘'}]);
  const cancelledWork = change('r/cancel', 'cancel', {result:'취소'});
  assert.equal(cancelledWork.replyWaitClose.closed.length, 1);
  assert.equal(letter(cancel).resolvedWorkAction, 'cancel');
  assert.equal(letter(cancel).resolvedReason, '업무 취소로 자동 닫힘');
  for (const id of [done, done2, cancel]) {
    assert.equal(letter(id).replyStatus, 'resolved'); assert.equal(letter(id).finalReplyId, undefined);
  }
  assert.equal(letter(done).resolvedWorkKey, 'r/done');
  assert.equal(letter(answered).replyStatus, 'answered'); assert.equal(letter(cancelled).replyStatus, 'cancelled');
  for (const id of [open, hold, loose]) assert.equal(letter(id).replyStatus, 'waiting');
  // 답 대기가 없는 업무를 마감하면 우편 줄을 쓰지 않는다.
  makeWork('r/empty');
  const count = readMailLedger(home).length;
  assert.deepEqual(change('r/empty', 'complete', {result:'끝'}).replyWaitClose, {closed:[], failed:[]});
  assert.equal(readMailLedger(home).length, count);
  sameProjection(home);
});

test('마감 뒤 다시 열린 업무는 닫지 않고 실패로 드러낸다(마감 자체는 그대로)', () => {
  const {home, makeWork, change, ask, letter} = fixture();
  makeWork('r/w');
  const id = ask('b', 'a', {workKey:'r/w'});
  change('r/w', 'complete', {result:'끝'});
  // 자동 닫기가 이미 닫았으므로 새 질문으로 경합을 만든다: 마감 → 다시 열기 → 늦은 닫기.
  const late = ask('b', 'a', {workKey:'r/w'});
  assert.equal(letter(id).replyStatus, 'resolved');
  change('r/w', 'reopen', {});
  const result = closeReplyWaits(home, {items:[{mailId:late, execution:null}]}, {workKey:'r/w', action:'complete', by:BOSS});
  assert.equal(result.closed.length, 0);
  assert.match(result.failed[0].reason, /다시 열려/);
  assert.equal(letter(late).replyStatus, 'waiting');
  assert.ok(replyWaitCloseLines(result).some(line => line.includes('inbox resolve')));
  // 고르기 실패도 던지지 않고 실패로 돌려준다.
  assert.match(closeReplyWaits(home, {items:[], error:'원장 손상'}, {workKey:'r/w', action:'complete', by:BOSS})
    .failed[0].reason, /원장 손상/);
});

test('닫힌 뒤 감시·sleep·대시보드의 답 대기 셈이 함께 준다', () => {
  const {home, ask} = fixture();
  const first = ask('b', 'a'); ask('b', 'a');
  const before = readLedger(home);
  assert.equal(mailboxAwaitingReply(before, before.length), 2);
  assert.equal(answerWaitingLetters(before).length, 2);
  assert.equal(hasOpenQuestion(before, 'a', '2000-01-01T00:00:00Z'), true);
  new Mailbox(home, 'b').resolve(first, 'b', '정리');
  const after = readLedger(home);
  assert.equal(mailboxAwaitingReply(after, after.length), 1);
  assert.equal(answerWaitingLetters(after).length, 1);
  assert.equal(mailboxLetters(after).filter(isAnswerWaiting).length, 1);
  withMailboxView(home, store => assert.equal(mailboxWaitingCount(store), 1));
  new Mailbox(home, 'b').resolve(mailboxLetters(after).find(m => m.replyStatus === 'waiting').mailId, 'b', '정리');
  const none = readLedger(home);
  assert.equal(hasOpenQuestion(none, 'a', '2000-01-01T00:00:00Z'), false);
  sameProjection(home);
});

test('조회 캐시는 판 1에서 판 2로 한 번 다시 만들고, 그 뒤에는 다시 만들지 않는다', () => {
  const {home, ask} = fixture();
  const id = ask('b', 'a');
  readMailboxViewPage(home);
  new Mailbox(home, 'b').resolve(id, 'b', '정리');
  // 옛 판독기가 남긴 판 1 상태를 흉내 낸다(열 구조는 같다).
  withMailboxView(home, store => {
    const meta = store.metadata(); store.save({...meta, version:1});
  });
  const rebuilt = readMailboxViewPage(home);
  assert.equal(rebuilt.mailRebuilt, true);
  assert.equal(rebuilt.items[0].replyStatus, 'resolved');
  assert.equal(rebuilt.items[0].resolvedReason, '정리');
  const next = readMailboxViewPage(home);
  assert.equal(next.mailRebuilt, false);
  sameProjection(home);
});

test('감시 영역(주소 해석 뒤) 조회 캐시도 수동·업무 마감 닫기를 같은 값으로 반영한다', () => {
  const {home, makeWork, change} = fixture();
  makeWork('fixture/work');
  const Q1 = '11111111-1111-4111-8111-111111111111', Q2 = '22222222-2222-4222-8222-222222222222';
  const cards = [{key:'fixture/task', id:'task', repo:'fixture'}];
  // 감시가 실제로 쓰는 꼴: 짧은 작업 주소(taskId)로 묻는 질문 두 통.
  for (const mailId of [Q1, Q2]) appendLedger({kind:'send', mailId, role:'fixture-worker',
    by:'fixture-supervisor', taskId:'task', workKey:'fixture/work', expectReply:true}, home);
  const read = () => withMailboxView(home, store => ({
    letters:store.prepare(`${mailStateSelect} WHERE m.domain=? ORDER BY m.position`).all(store.scope)
      .map(row => storedMailLetter(store, row)), waiting:mailWaitingLetters(store).map(m => m.mailId)}),
  {domain:'watch', cards});
  const expected = () => mailboxLetters(taskIdentity(cards).project(readLedger(home))
    .filter(entry => !taskConnectionError(entry)));
  assert.deepEqual(read().waiting, [Q1, Q2]);
  new Mailbox(home, 'fixture-worker').resolve(Q1, 'fixture-worker', '정리');
  assert.deepEqual(read().waiting, [Q2]);
  change('fixture/work', 'complete', {result:'끝'});
  const after = read();
  assert.deepEqual(after.waiting, []);
  assert.deepEqual(after.letters, expected());
  assert.deepEqual(after.letters.map(m => [m.mailId, m.replyStatus, m.resolvedMode]),
    [[Q1, 'resolved', 'manual'], [Q2, 'resolved', 'work-close']]);
});

// 1라운드 검수(96404b6d-1~3·915a1ace-1): work mail로 참조만 건 우편은 그 업무의 소유가 아니다.
test('work mail 참조만 건 질문(본문 지문·두 업무 공유·다른 업무 실행·동료 슈퍼 요청)은 마감해도 닫지 않는다', () => {
  const {home, makeWork, change, ask, letter, works} = fixture();
  for (const key of ['r/digest', 'r/a', 'r/b', 'r/c', 'r/d', 'k/w2']) makeWork(key);
  // 본문 지문으로 연결한 뒤 같은 본문의 미연결 질문이 하나 더 온다.
  const message = '한 번 더 확인';
  const first = new Mailbox(home, 'b').send({by:'a', message, expectReply:true}).mailId;
  change('r/digest', 'mail', {mail:letter(first).digest});
  const second = new Mailbox(home, 'b').send({by:'a', message, expectReply:true}).mailId;
  // 한 질문을 두 업무에 공유한다(한쪽은 보류).
  const shared = ask('b', 'a');
  for (const key of ['r/a', 'r/b']) change(key, 'mail', {mail:shared});
  change('r/b', 'update', {status:'hold'});
  // 실행 주소만 있는 질문의 실행은 r/d 소속인데 질문 ID는 r/c에 참조로 건다.
  const card = new CardStore(home).create({repo:'r', id:'item', repoPath:home, title:'실행', body:'확인', by:BOSS});
  const foreign = ask('b', 'a', {executionKey:card.key});
  change('r/d', 'link', {execution:card.key, phase:'implementation', round:1});
  change('r/c', 'mail', {mail:foreign});
  // 동료 슈퍼·비서의 외부 요청(업무 주소 없음)을 받는 쪽 업무에 참조로 건다.
  const peerParents = parseHierarchy({'r-super':'@user', 'k-super':'@user', 'k-boss':'k-super'});
  const peer = ask('k-super', 'r-super'), secretary = ask('k-super', '비서');
  for (const id of [peer, secretary]) change('k/w2', 'mail', {mail:id});
  const peerBefore = peerResponsibilities(readLedger(home), peerParents).length;
  const before = readMailLedger(home).length;
  for (const [key, action] of [['r/digest', 'complete'], ['r/a', 'cancel'], ['r/c', 'complete'], ['k/w2', 'complete']]) {
    assert.deepEqual(change(key, action, {result:'끝'}).replyWaitClose, {closed:[], failed:[]}, key);
  }
  assert.equal(readMailLedger(home).length, before, '닫기 줄을 쓰지 않는다');
  for (const id of [first, second, shared, foreign, peer, secretary]) assert.equal(letter(id).replyStatus, 'waiting', id);
  assert.equal(works.get('r/b').status, 'hold');
  assert.equal(peerResponsibilities(readLedger(home), peerParents).length, peerBefore);
  assert.ok(peerBefore >= 1);
  // 받는 쪽은 여전히 최종 답장으로 끝낼 수 있다.
  new Mailbox(home, 'r-super').send({by:'k-super', message:'결과', replyTo:peer, replyFinal:true});
  assert.equal(letter(peer).replyStatus, 'answered');
  sameProjection(home);
});

test('업무 실행의 우편(업무 주소 없이 작업 주소만)은 그 업무 마감 때 닫고, 업무 주소가 같아도 다른 업무 실행이면 두다', () => {
  const {home, makeWork, change, ask, letter} = fixture();
  makeWork('r/own'); makeWork('r/other');
  const cards = new CardStore(home);
  const mine = cards.create({repo:'r', id:'mine', repoPath:home, title:'실행', body:'확인', by:BOSS});
  const theirs = cards.create({repo:'r', id:'theirs', repoPath:home, title:'실행', body:'확인', by:BOSS});
  change('r/own', 'link', {execution:mine.key, phase:'implementation', round:1});
  change('r/other', 'link', {execution:theirs.key, phase:'implementation', round:1});
  const byExecution = ask('b', 'a', {executionKey:mine.key});
  // 실행 주소 없이 짧은 작업 주소만 적힌 옛 꼴.
  const byTask = '33333333-3333-4333-8333-333333333333';
  appendLedger({kind:'send', mailId:byTask, role:'b', by:'a', taskId:'mine', expectReply:true}, home);
  const mixed = '44444444-4444-4444-8444-444444444444';
  appendLedger({kind:'send', mailId:mixed, role:'b', by:'a', workKey:'r/own', executionKey:theirs.key, expectReply:true}, home);
  for (const key of [mine.key, theirs.key]) cards.update(key, {status:'done'}, {revision:cards.get(key).revision, by:BOSS, note:'끝'});
  const result = change('r/own', 'complete', {result:'끝'});
  assert.deepEqual(result.replyWaitClose.closed.map(c => c.mailId), [byExecution, byTask]);
  assert.equal(letter(mixed).replyStatus, 'waiting');
  sameProjection(home);
});

// 실제 마감의 흔한 꼴: 같은 마감이 실행 카드를 닫고(closeWorkCards) 그 실행의 질문도 닫는다. 카드 닫기가 업무 기록 판을
// 바꾸면 판 재확인이 늘 거절하게 되므로 둘 다 실제로 닫히는지 본다.
test('한 번의 마감이 실행 카드 닫기와 그 실행의 답 대기 닫기를 함께 한다', () => {
  const {home, works, makeWork, change, letter} = fixture();
  makeWork('r/w');
  const cards = new CardStore(home);
  change('r/w', 'execute', {title:'실행', body:'본문', phase:'implementation', round:'1'});
  const key = works.get('r/w').executions[0].key, id = key.split('/')[1];
  cards.update(key, {status:'assigned', scope:'범위', board:'시험판', role:'A', rallyId:'r', rallyTitle:'묶음',
    rallyRound:'1', rallyStep:'implementation'}, {revision:cards.get(key).revision, by:BOSS, note:'배정'});
  const viaWork = new Mailbox(home, BOSS).send({by:'A', message:'실행 질문', expectReply:true, executionKey:key}).mailId;
  const viaTask = '55555555-5555-4555-8555-555555555555';
  // 작업 주소가 든 send는 카드 센터가 그 역할의 실행으로 센다. 감독 → A 질문이면 뒤의 발령·완료로 A 실행이 끝난다.
  appendLedger({kind:'send', mailId:viaTask, role:'A', by:BOSS, taskId:id, expectReply:true}, home);
  // 원장 시각은 실제 순서(질문 → 발령 → 완료)대로 벌린다(work-close-cards 시험과 같은 이유).
  tick();
  appendLedger({kind:'send', by:BOSS, role:'A', taskId:id, executionKey:key, digest:`A-${id}`}, home);
  tick();
  appendLedger({kind:'done', by:'A', role:'A', taskId:id, executionKey:key, result:'ok'}, home);
  tick();
  const done = change('r/w', 'complete', {result:'근거'});
  assert.equal(cards.get(key).status, 'done');
  assert.deepEqual(done.cardClose.closed.map(c => c.key), [key]);
  assert.deepEqual(done.replyWaitClose, {closed:[{mailId:viaWork, role:BOSS}, {mailId:viaTask, role:'A'}], failed:[]});
  assert.equal(letter(viaWork).workKey, 'r/w');
  sameProjection(home);
});

test('마감 뒤 다시 열고 다시 마감하면 첫 마감의 닫기는 판이 달라 닫지 않는다', () => {
  const {home, makeWork, change, ask, letter, works} = fixture();
  makeWork('r/w');
  const firstClose = change('r/w', 'complete', {result:'끝'}).revision;
  change('r/w', 'reopen', {});
  change('r/w', 'complete', {result:'다시 끝'});
  const late = ask('b', 'a', {workKey:'r/w'});
  const plan = {items:[{mailId:late, execution:null}]};
  const stale = closeReplyWaits(home, plan, {workKey:'r/w', action:'complete', by:BOSS, closedRevision:firstClose});
  assert.equal(stale.closed.length, 0);
  assert.match(stale.failed[0].reason, /기록이 바뀌어/);
  assert.equal(letter(late).replyStatus, 'waiting');
  const fresh = closeReplyWaits(home, plan, {workKey:'r/w', action:'complete', by:BOSS,
    closedRevision:works.get('r/w').revision});
  assert.deepEqual(fresh.closed, [{mailId:late, role:'b'}]);
});

test('답 대기 후보 고르기는 업무 기록 쓰기 잠금(this.locked) 밖에서 부른다', () => {
  const source = fs.readFileSync(new URL('../src/work-store.mjs', import.meta.url), 'utf8');
  const change = source.slice(source.indexOf(' change(key,action,fields,opts={}){'), source.indexOf(' #change('));
  const locked = change.indexOf('this.locked('), lockEnd = change.indexOf('if(!close)return saved;', locked);
  assert.ok(locked > 0 && lockEnd > locked);
  assert.ok(change.indexOf('planReplyWaitClose(') > lockEnd, '잠금이 끝난 뒤에 부른다');
  const inner = source.slice(source.indexOf(' #change('));
  assert.ok(!inner.includes('planReplyWaitClose('), '#change(잠금 안)에서는 부르지 않는다');
});

test('inbox resolve는 모르는 옵션·여분 인자·제어문자만 든 이유를 쓰기 전에 거절하고, 위조 줄도 무시한다', () => {
  const {home, ask, letter} = fixture();
  const id = ask('b', 'a');
  const before = readMailLedger(home).length;
  assert.throws(() => inboxCommand(['resolve', id], {role:'b', reason:'미리보기', 'dry-run':true}, {home, by:'b'}),
    /받지 않는 옵션: --dry-run/);
  assert.throws(() => inboxCommand(['resolve', id, 'oops'], {role:'b', reason:'이유'}, {home, by:'b'}), /여분 인자: oops/);
  for (const reason of ['\u0007', ' \u0007\t\n ', '\x7f']) {
    assert.throws(() => inboxCommand(['resolve', id], {role:'b', reason}, {home, by:'b'}), /--reason/);
  }
  assert.equal(readMailLedger(home).length, before, '원장에 쓰지 않았다');
  appendLedger({kind:'mail-resolve', role:'b', mailId:id, by:'b', mode:'manual', reason:'\u0007\u0007'}, home);
  assert.equal(letter(id).replyStatus, 'waiting');
  sameProjection(home);
  // 줄바꿈 같은 제어문자는 빈칸으로 바꿔 저장한다.
  const ok = inboxCommand(['resolve', id], {role:'b', reason:'첫 줄\n둘째 줄'}, {home, by:'b'});
  assert.equal(ok.reason, '첫 줄 둘째 줄');
  assert.equal(letter(id).resolvedReason, '첫 줄 둘째 줄');
  sameProjection(home);
});
