// Why: 이미 완료된 질문 우편이 우편함 좁은 읽기·조회 캐시에서만 '답 대기'로 남으면 감독이 없는 일을 기다린다.
// 원본 저장 사건·전체 읽기·좁은 읽기·증분 읽기·조회 캐시가 답 대기 판정에서 같은 답을 내는지 지킨다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {appendLedger, readLedger, readMailLedger, readMailboxLedger, readMailboxLedgerNarrow,
  readSendLedger, readSendLedgerNarrow, readTaskLedger} from '../src/ledger.mjs';
import {completionRequest, readLedgerState} from '../src/ledger-domains.mjs';
import {readLedgerIncremental, resetIncremental} from '../src/ledger-incremental.mjs';
import {readLedgerViewPage, withLedgerView} from '../src/ledger-view.mjs';
import {withMailboxView} from '../src/mail-view.mjs';
import {buildTree} from '../src/cli-tree.mjs';
import {readTreeInputs, slimTree} from '../src/dashboard-ledger-inputs.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {createLedgerArraySweep} from '../src/watch-sweep.mjs';
import {mailStateSelect, storedMailLetter} from '../src/mail-view-store.mjs';
import {mailboxLetters} from '../src/mailbox-state.mjs';
import {appendStream, readStream} from '../src/storage.mjs';
import {taskConnectionError, taskIdentity} from '../src/task-identity.mjs';
import {LEGACY, freshHome} from './helpers/ledger-integrity-rig.mjs';

const T = '2026-01-01T00:00:00.000Z';
const quiet = () => {};
const CARDS = ['r/x', 's/x', 'r/y', 's/y', 'r/', 's/'].map(key => ({key, id: key.split('/').at(-1)}));
const drop = home => { fs.rmSync(home, {recursive: true, force: true}); resetIncremental(); };

const viewLetters = (home, domain, cards = null) => withMailboxView(home, store => store
  ? store.prepare(`${mailStateSelect} WHERE m.domain=? ORDER BY m.position`).all(store.scope)
    .map(row => storedMailLetter(store, row)) : [], {domain, cards});
const stored = home => { const {legacy, ordered} = readLedgerState(home); return [...legacy, ...ordered]; };
const completionsOf = rows => rows.filter(row => row.systemGenerated === 'task-completion');
const LETTERS = {
  '원본 저장 사건': home => mailboxLetters(stored(home)),
  readLedger: home => mailboxLetters(readLedger(home)),
  readSendLedger: home => mailboxLetters(readSendLedger(home)),
  readSendLedgerNarrow: home => mailboxLetters(readSendLedgerNarrow(home)),
  readMailLedger: home => mailboxLetters(readMailLedger(home)),
  readMailboxLedger: home => mailboxLetters(readMailboxLedger(home)),
  readMailboxLedgerNarrow: home => mailboxLetters(readMailboxLedgerNarrow(home)),
  '증분(통합)': home => mailboxLetters(readLedgerIncremental(home, {log: quiet})),
  '증분(우편함)': home => mailboxLetters(readLedgerIncremental(home, {domain: 'mailbox', log: quiet})),
  '조회 캐시(null)': home => viewLetters(home, null),
  '조회 캐시(mailbox)': home => viewLetters(home, 'mailbox'),
  '조회 캐시(watch)': home => viewLetters(home, 'watch', CARDS),
};
const replies = (home, read) => Object.fromEntries(read(home).map(letter =>
  [letter.mailId, letter.replyStatus]));
const statuses = (home, mailId) => Object.fromEntries(Object.entries(LETTERS)
  .map(([name, read]) => [name, replies(home, read)[mailId]]));
const everywhere = status => Object.fromEntries(Object.keys(LETTERS).map(name => [name, status]));

// old: 과거 원문(ledger.jsonl)에 그대로 둔 줄. warmAt: 이 개수만큼 저장한 뒤 캐시·증분 상태를 만들고 이어 붙인다.
function ledgerOf(events, {old = [], warmAt = null} = {}) {
  const home = freshHome();
  for (const row of old) appendStream(home, LEGACY, {t: T, ...row});
  events.forEach((row, index) => {
    if (index === warmAt) for (const read of Object.values(LETTERS)) read(home);
    appendLedger({t: T, ...row}, home);
  });
  return home;
}

const X = {taskId: 'r/x', executionKey: 'r/x'}, SLASH = {taskId: 'r/', executionKey: 'r/'};
const ask = (mailId, address = X, more = {}) =>
  ({kind: 'send', role: 'w1', by: 'lead', mailId, expectReply: true, ...address, ...more});
const finish = (role = 'w1', address = X) => ({kind: 'done', role, result: 'ok', ...address});
const handover = (taskIds, more = {}) =>
  ({kind: 'handover', phase: 'transferred', handoverId: 'h1', from: 'w1', to: 'w2', taskIds, ...more});

const ANSWERED = {
  'A 다른 역할의 s/x 완료(완료 우편 없음)가 짧은 x를 가른다': {mailId: 'A', events: [
    ask('A'), ask('B', {taskId: 'x'}, {expectReply: false}),
    finish('other', {taskId: 's/x', executionKey: 's/x'}), finish()]},
  'B1 인계 뒤 같은 역할·주소로 다시 발령해 완료': {mailId: 'second', events: [
    ask('first'), finish(), handover(['r/x']), ask('second'), finish()]},
  'B2 원발령 없는 첫 완료 뒤 인계·재발령·완료': {mailId: 'second', events: [
    finish(), handover(['r/x']), ask('second'), finish()]},
  'B2 옛 원장의 첫 완료 뒤 인계·재발령·완료': {mailId: 'second', old: [finish()], events: [
    handover(['r/x']), ask('second'), finish()]},
  '옛 원장의 다른 역할 s/x 완료도 짧은 x를 가르는 근거다': {mailId: 'A',
    old: [finish('other', {taskId: 's/x', executionKey: 's/x'})], events: [
      ask('A'), ask('B', {taskId: 'x'}, {expectReply: false}), finish()]},
  '끝이 빗금인 주소도 인계 뒤 재완료를 센다': {mailId: 'second', events: [
    ask('first', SLASH), finish('w1', SLASH), handover(['r/']), ask('second', SLASH), finish('w1', SLASH)]},
  'B3 짧은 ID로 적힌 인계 뒤 재발령·완료': {mailId: 'second', events: [
    ask('first'), finish(), handover(['x']), ask('second'), finish()]},
};
for (const [name, {mailId, events, old}] of Object.entries(ANSWERED)) {
  for (const warmAt of [null, events.length - 1]) {
    test(`답이 온 질문은 모든 읽기에서 answered: ${name}${warmAt === null ? '' : ' (캐시에 이어 붙임)'}`, () => {
      const home = ledgerOf(events, {old, warmAt});
      assert.deepEqual(statuses(home, mailId), everywhere('answered'));
      drop(home);
    });
  }
}

// 반대 방향: 아직 답이 없는 질문은 어느 읽기에서도 answered로 닫히지 않는다.
const S = {taskId: 's/x', executionKey: 's/x'};
const again = (...taskIds) => [ask('first'), finish(), handover(taskIds)];
// 완료 우편처럼 보이지만 저장 함수를 거치지 않은 옛 원장의 줄.
const forgedReply = (replyTo, more = {}) => ({kind: 'send', transport: 'mailbox', mailKind: 'report', replyFinal: true,
  completion: true, systemGenerated: 'task-completion', role: 'lead', by: 'w1', replyTo, completionTaskId: 'r/x',
  executionKey: 'r/x', result: 'ok', ...more});
const WAITING = {
  '같은 짧은 ID의 다른 저장소 카드가 완료됨': {mailId: 'A', events: [ask('A'), finish('w1', S)]},
  '다른 역할이 같은 카드를 완료함': {mailId: 'A', events: [ask('A'), finish('other')]},
  // 짧은 x가 두 카드를 가리키면 감시 투영은 연결 안 된 우편으로 빼 둔다.
  '짧은 주소 질문이 모호함': {mailId: 'A', unlinked: true, events: [
    ask('A', {taskId: 'x'}), finish('other', S), finish()]},
  '같은 역할 재발령의 앞 질문': {mailId: 'first', events: [ask('first'), ask('second'), finish()]},
  '인계 뒤 새 발령이 완료돼도 앞 질문': {mailId: 'first', events: [
    ask('first'), handover(['r/x']), ask('second'), finish()]},
  '다른 실행만 넘긴 인계 뒤 재발령': {mailId: 'second', events: [...again('r/y'), ask('second'), finish()]},
  '확정 전 인계 뒤 재발령': {mailId: 'second', events: [
    ask('first'), finish(), handover(['r/x'], {phase: 'prepared'}), ask('second'), finish()]},
  '인계 뒤 새 발령만 있고 완료 전': {mailId: 'second', events: [...again('r/x'), ask('second')]},
  '인계 뒤 원발령 없는 완료가 먼저 있음': {mailId: 'second', events: [
    ...again('r/x'), finish(), ask('second'), finish()]},
  '옛 원장: 인계 뒤 완료가 이미 있는데 위조된 세 번째 완료': {mailId: 'second', events: [], old: [
    ...again('r/x'), finish(), ask('second'), {...finish(), completionMailId: 'forged'},
    forgedReply('second', {mailId: 'forged'})]},
  '옛 원장: 완료 우편이 없던 시절의 완료': {mailId: 'A', events: [], old: [ask('A'), finish()]},
  ...Object.fromEntries([['없음', undefined], ['null', null], ['빈 글자', ''], ['숫자', 7]].map(([name, id]) =>
    [`옛 원장: ID가 ${name}인 완료와 위조 완료 우편`, {mailId: 'A', events: [], old: [
      ask('A'), {...finish(), completionMailId: id}, forgedReply('A', {mailId: id})]}])),
};
for (const [name, {mailId, events, old, unlinked}] of Object.entries(WAITING)) {
  test(`답이 없는 질문은 모든 읽기에서 waiting: ${name}`, () => {
    const home = ledgerOf(events, {old, warmAt: events.length ? events.length - 1 : null});
    const expected = everywhere('waiting');
    if (unlinked) expected['조회 캐시(watch)'] = undefined;
    assert.deepEqual(statuses(home, mailId), expected);
    drop(home);
  });
}

// ── 카드로 해석한 완료의 주소(TODO-917) ──
// 해석은 완료의 taskId·executionKey만 바꾸고 완료 우편의 주소는 저장한 그대로 둔다. 저장한 꼴과 카드 수가 달라도 같은 카드면 답이 온 것이다.
const ONE = CARDS.filter(card => card.key === 'r/x'), TWO = CARDS.filter(card => card.id === 'x');
const SHAPES = {
  '정식 주소': X,
  '정식 주소(executionKey 없음)': {taskId: 'r/x'},
  '짧은 ID와 정식 주소': {taskId: 'x', executionKey: 'r/x'},
  '짧은 ID로 줄여 저장(rawTaskId 정식)': {taskId: 'x', executionKey: 'r/x', rawTaskId: 'r/x'},
  '정식 주소로 늘려 저장(rawTaskId 짧음)': {taskId: 'r/x', executionKey: 'r/x', rawTaskId: 'x'},
  '짧은 ID뿐': {taskId: 'x'},
};
const watched = (home, cards, mailId = 'A') => ({
  '조회 캐시(watch)': replies(home, at => viewLetters(at, 'watch', cards))[mailId],
  '주소 투영': replies(home, at => mailboxLetters(taskIdentity(cards).project(readLedger(at))
    .filter(row => !taskConnectionError(row))))[mailId],
});
const bothWatched = status => ({'조회 캐시(watch)': status, '주소 투영': status});
for (const [shape, address] of Object.entries(SHAPES)) for (const [count, cards] of [['한 장', ONE], ['두 장', TWO]]) {
  // 짧은 ID뿐이면 카드 두 장 중 어느 것인지 몰라 감시 투영이 연결 안 된 우편으로 빼 둔다.
  const answered = shape === '짧은 ID뿐' && count === '두 장' ? undefined : 'answered';
  for (const warm of [false, true]) {
    test(`TODO-917 카드 ${count}: ${shape}로 완료한 질문은 감시 우편 보기에서도 answered${warm ? ' (캐시에 이어 붙임)' : ''}`, () => {
      const home = ledgerOf([ask('A', address)]);
      if (warm) assert.deepEqual(watched(home, cards), bothWatched(answered && 'waiting'));
      appendLedger({t: T, ...finish('w1', address)}, home);
      assert.deepEqual(watched(home, cards), bothWatched(answered));
      for (const domain of [null, 'mailbox']) {
        assert.equal(replies(home, at => viewLetters(at, domain)).A, 'answered', `${domain}`);
      }
      drop(home);
    });
  }
}
test('TODO-917 완료 우편에 다른 카드 주소가 적혀 있으면 카드로 해석해도 답으로 보지 않는다', () => {
  for (const wrong of [{completionTaskId: 's/x'}, {completionTaskId: 'y'}, {completionTaskId: undefined},
    {executionKey: 's/x'}]) {
    const home = ledgerOf([], {old: [ask('A'), {...finish(), completionMailId: 'c'},
      forgedReply('A', {mailId: 'c', ...wrong})]});
    for (const cards of [ONE, TWO]) {
      assert.deepEqual(watched(home, cards), bothWatched('waiting'), JSON.stringify(wrong));
    }
    drop(home);
  }
});

// ── 완료의 실행 주소가 문자열이 아님(TODO:KDN-TODO-848, 직접 API로만 생긴다) ──
// 저장은 그런 실행 주소를 받되 완료 우편에는 적지 않는다. 답장 판정도 '없는 것'으로 읽어야 답이 온 질문이 답 대기로 남지 않는다.
const KEYLESS = {'false': false, '0': 0, 'null': null, '없음': undefined};
const SENT = {'없는': {taskId: 'x'}, 'null인': {taskId: 'x', executionKey: null},
  'r/x인': {taskId: 'x', executionKey: 'r/x'}};
for (const [name, executionKey] of Object.entries(KEYLESS)) {
  for (const [sent, address] of Object.entries(SENT)) {
    for (const warm of [false, true]) {
      const how = warm ? ' (캐시에 이어 붙임)' : '';
      test(`TODO-848 완료의 executionKey가 ${name}, 발령은 ${sent} 경우: 모든 읽기에서 answered${how}`, () => {
        const events = [ask('A', address), finish('w1', {taskId: 'x', executionKey})];
        const home = ledgerOf(events, {warmAt: warm ? 1 : null});
        const [mail] = completionsOf(stored(home));
        // 저장하는 줄은 그대로다: 완료가 false·0이면 발령의 주소도 적지 않는다.
        const kept = executionKey == null && address.executionKey ? 'r/x' : undefined;
        assert.deepEqual([mail.replyTo, mail.executionKey, Object.hasOwn(mail, 'executionKey')],
          ['A', kept, kept !== undefined]);
        assert.deepEqual(watched(home, ONE), bothWatched('answered'));
        const expected = everywhere('answered');
        // 카드 두 장이면 짧은 x가 모호하다: 감시 투영은 짧은 발령을 빼 두고, 짧은 완료로는 정식 발령을 닫지 않는다.
        expected['조회 캐시(watch)'] = address.executionKey ? 'waiting' : undefined;
        assert.deepEqual(statuses(home, 'A'), expected);
        drop(home);
      });
    }
  }
}
test('TODO-848 완료 우편에 저장이 적지 않을 실행 주소가 있으면 완료의 executionKey가 false·0이어도 답으로 보지 않는다', () => {
  for (const executionKey of [false, 0]) for (const wrong of ['r/x', 's/x', false, 0, null, '']) {
    const home = ledgerOf([], {old: [ask('A', {taskId: 'x'}),
      {...finish('w1', {taskId: 'x', executionKey}), completionMailId: 'c'},
      forgedReply('A', {mailId: 'c', completionTaskId: 'x', executionKey: wrong})]});
    assert.equal(statuses(home, 'A')['원본 저장 사건'], 'waiting', JSON.stringify([executionKey, wrong]));
    drop(home);
  }
});
// 빈 글자는 문자열이라 이 규칙 밖이다. 지금 동작(카드로 해석하지 않은 읽기는 답 대기)을 그대로 고정한다.
test('TODO-848 완료의 executionKey가 빈 글자인 완료의 판정은 그대로다', () => {
  for (const address of [{taskId: 'x'}, {taskId: 'x', executionKey: 'r/x'}]) {
    const home = ledgerOf([ask('A', address), finish('w1', {taskId: 'x', executionKey: ''})]);
    assert.deepEqual(statuses(home, 'A'), {...everywhere('waiting'),
      '조회 캐시(watch)': address.executionKey ? 'waiting' : undefined});
    assert.deepEqual(watched(home, ONE), bothWatched('answered'));
    drop(home);
  }
});

// ── 인계 줄에 문자열이 아닌 작업 주소가 섞임(TODO-921) ──
const ODD = [123, null, {}, ['r/x'], true];
for (const [where, split] of [['새 원장', 0], ['과거 원장', 3]]) {
  test(`TODO-921 ${where}: 인계의 문자열이 아닌 주소는 건너뛰고 나머지 주소로 판정한다`, () => {
    const rows = [ask('first'), finish(), handover([...ODD, 'r/x']), ask('second'), finish()];
    const home = ledgerOf(rows.slice(split), {old: rows.slice(0, split), warmAt: 1});
    assert.deepEqual(statuses(home, 'second'), everywhere('answered'));
    assertProjectTwice(readLedger(home), where);
    drop(home);
    // 문자열 주소가 없으면 넘긴 실행도 없다: 같은 역할의 재완료는 답이 아니다.
    const none = [ask('first'), finish(), handover(ODD), ask('second'), finish()];
    const kept = ledgerOf(none.slice(split), {old: none.slice(0, split), warmAt: 1});
    assert.deepEqual(statuses(kept, 'second'), everywhere('waiting'));
    drop(kept);
  });
}

// ── 카드 한 장(r/x)과 카드 없는 같은 이름의 s/x를 함께 넘김(TODO-1116) ──
// 감시 투영은 인계의 r/x를 x로 줄인다. 줄인 주소로 원발령을 찾으면 x가 r/x인지 s/x인지 몰라 답이 온 질문이 답 대기로 남는다.
const MOVED = {
  'r/x와 s/x': [['r/x', 's/x'], 'answered'], 's/x와 r/x': [['s/x', 'r/x'], 'answered'],
  '문자열이 아닌 주소가 섞임': [[...ODD, 'r/x', 's/x'], 'answered'],
  // 넘기지 않은 r/x의 재완료는 여전히 답이 아니다.
  's/x만': [['s/x'], 'waiting'],
};
for (const [name, [taskIds, status]] of Object.entries(MOVED)) for (const warm of [false, true]) {
  test(`TODO-1116 카드 한 장, 인계 ${name}: 재완료한 질문은 모든 읽기에서 ${status}${warm ? ' (캐시에 이어 붙임)' : ''}`, () => {
    const home = ledgerOf([...again(...taskIds), ask('second')], {warmAt: warm ? 3 : null});
    if (warm) assert.deepEqual(watched(home, ONE, 'second'), bothWatched('waiting'));
    appendLedger({t: T, ...finish()}, home);
    // 카드 묶음이 다른 읽기(statuses)가 먼저 돌면 이어 붙인 캐시를 보지 못할 수 있어 감시 쪽을 먼저 읽는다.
    assert.deepEqual(watched(home, ONE, 'second'), bothWatched(status));
    assert.deepEqual(statuses(home, 'second'), everywhere(status));
    drop(home);
  });
}

test('인계 뒤 다시 발령하지 않고 완료하면 두 번째 완료 우편은 없다', () => {
  const home = ledgerOf([...again('r/x'), finish()]);
  assert.equal(completionsOf(stored(home)).length, 1);
  assert.deepEqual(statuses(home, 'first'), everywhere('answered'));
  drop(home);
});

test('인계가 없는 중복 완료는 지금처럼 첫 줄만 남고, 인계 뒤 새 완료는 조회에 남는다', () => {
  const doneIn = rows => rows.filter(row => row.kind === 'done').length;
  const count = home => [readLedger(home), readMailboxLedgerNarrow(home), readMailLedger(home),
    readLedgerIncremental(home, {log: quiet}), taskIdentity(CARDS).project(readLedger(home))].map(doneIn);
  const plain = ledgerOf([ask('first'), finish(), finish(), handover(['r/y']), finish()]);
  assert.deepEqual(count(plain), [1, 1, 1, 1, 1]);
  drop(plain);
  const moved = ledgerOf([...again('r/x'), ask('second'), finish(), finish()]);
  assert.deepEqual(count(moved), [2, 2, 2, 2, 2]);
  drop(moved);
});

test('인계로 푼 완료 기억: 조회 캐시의 영역별 줄이 전체 읽기와 같고, 감시 투영이 센 완료 수가 표와 같다', () => {
  const home = ledgerOf([...again('r/x'), ask('second'), finish(), finish()], {warmAt: 2});
  viewLetters(home, 'watch', CARDS);
  // 작업 영역에는 인계 줄이 없어 풀지 않는다. 캐시가 영역을 섞어 풀면 여기서 갈린다.
  for (const [domain, read, dones] of [[null, readLedger, 2], ['tasks', readTaskLedger, 1], ['mail', readMailLedger, 2],
    ['mailbox', readMailboxLedger, 2]]) {
    const rows = readLedgerViewPage(home, {domain, limit: 200}).items.reverse();
    assert.deepEqual(rows, read(home), `${domain}`);
    assert.equal(rows.filter(row => row.kind === 'done').length, dones, `${domain}`);
  }
  // 수가 어긋나면 감시기를 다시 켤 때마다 투영을 처음부터 만든다.
  const [rows, saved] = withLedgerView(home, db => [db.prepare('SELECT count(*) AS n FROM watch_mail_completions').get().n,
    JSON.parse(db.prepare('SELECT value FROM watch_mail_projection').get().value).completed]);
  assert.deepEqual([rows, saved], [1, 1]);
  drop(home);
});

// ── 완료 줄 자체: 인계로 넘긴 그 실행만 다시 센다 ──
// 두 번째 줄이 조회에 남으면 트리의 실행 결과가 ok에서 failed로 덮인다(2026-12-24 검수 fc909ec8).
const doneOf = (rows, key) => rows.filter(row => row?.kind === 'done' && (row.executionKey ?? row.taskId) === key).map(row => row.result);
const pageOf = (home, domain) => readLedgerViewPage(home, {domain, limit: 200}).items.reverse();
const watchRows = home => withMailboxView(home, store => store.prepare('SELECT position FROM views WHERE domain=? ORDER BY position')
  .all(store.viewDomain).map(({position}) => store.load(position)), {domain: 'watch', cards: CARDS});
const DONES = {
  readLedger, readMailLedger, readMailboxLedgerNarrow, readSendLedgerNarrow,
  '증분(통합)': home => readLedgerIncremental(home, {log: quiet}),
  '증분(우편함)': home => readLedgerIncremental(home, {domain: 'mailbox', log: quiet}),
  '조회 캐시(null)': home => pageOf(home, null), '조회 캐시(mailbox)': home => pageOf(home, 'mailbox'),
  '주소 투영': home => taskIdentity(CARDS).project(readLedger(home)), '조회 캐시(watch)': watchRows,
};
const doneEverywhere = (home, key) => Object.fromEntries(Object.entries(DONES).map(([name, read]) => [name, doneOf(read(home), key)]));
const sameDone = results => Object.fromEntries(Object.keys(DONES).map(name => [name, results]));
const alive = {'kadan-w1': {alive: true, pid: 11}, 'kadan-w2': {alive: true, pid: 12}};
const cardIn = (tree, key) => tree.flatMap(board => board.roles).flatMap(({role, cards}) =>
  cards.filter(card => card.taskId === key).map(({state, result}) => [role, state, result]));
// 감시기의 살아 있는 상태표와, 원본을 처음부터 다시 적용한 상태표를 대조한다.
async function assertSweep(home, where) {
  const reader = createWatchMailReader(home, null, {readCards: () => CARDS.map(card => ({...card, role: 'w1', status: 'assigned'}))});
  reader.readEntries();
  const found = await createLedgerArraySweep({access: reader.sweepAccess, chunkRows: 2}).full();
  assert.equal(found.status, 'match', `${where}: ${JSON.stringify(found)}`);
}
const started = {kind: 'start', role: 'w1', session: 'kadan-w1', panePid: 11};
const work = (mailId, address) => ask(mailId, address, {session: 'kadan-w1'});
const failed = address => ({...finish('w1', address), result: 'failed'});
const SHORT = {taskId: 'x'};
// [완료 줄을 볼 실행, 모든 조회에 남을 결과, 트리의 결과(null이면 안 봄), 사건, 감시 조회만 다를 때 그 결과]
// CARDS에는 x가 두 장이라, 저장소 없이 적은 줄은 감시 조회가 연결 안 된 줄로 빼 둔다.
const RELEASES = {
  'r/x를 넘겨도 같은 역할의 s/x 완료는 그대로다': ['s/x', ['ok'], [['w1', 'done', 'ok']], [
    work('A', S), finish('w1', S), handover(['r/x']), failed(S)]],
  's/x를 다시 발령한 뒤 r/x를 넘겨도 s/x는 풀리지 않는다': ['s/x', ['ok'], [['w1', 'sent', undefined]], [
    work('A', S), finish('w1', S), work('B', S), handover(['r/x']), failed(S)]],
  '두 카드가 있는 짧은 x 인계는 아무것도 풀지 않는다': ['r/x', ['ok'], [['w1', 'done', 'ok']], [
    work('A', X), work('B', S), finish(), handover(['x']), failed(X)]],
  '저장소 없이 적은 완료는 r/x 인계로 풀린다': ['x', ['ok', 'failed'], null, [
    work('A', SHORT), finish('w1', SHORT), handover(['r/x']), work('B', SHORT), failed(SHORT)], {watch: []}],
  '같은 인계가 다시 저장돼도 한 번만 푼다': ['r/x', ['ok', 'ok'], [['w2', 'done', 'ok']], [
    work('A', X), finish(), handover(['r/x']), work('B', X), finish(), handover(['r/x']), failed(X)]],
  'ID 없는 같은 인계도 한 번만 푼다': ['r/x', ['ok', 'ok'], [['w2', 'done', 'ok']], [
    work('A', X), finish(), handover(['r/x'], {handoverId: undefined}), work('B', X), finish(),
    handover(['r/x'], {handoverId: undefined}), failed(X)]],
  '인계 뒤 재발령·재완료': ['r/x', ['ok', 'failed'], [['w1', 'done', 'failed'], ['w2', 'done', 'ok']], [
    work('A', X), finish(), handover(['r/x']), work('B', X), failed(X)]],
  // 뒤에 나온 s/x가 앞선 인계의 해석을 바꾸면, 한꺼번에 읽는 조회와 이어 읽는 조회가 갈린다.
  '인계 뒤에 나온 s/x는 앞선 짧은 x 인계를 바꾸지 않는다': ['r/x', ['ok', 'ok'], null, [
    work('A', X), finish(), handover(['x']), work('B', X), finish(), work('C', S)]],
};
for (const [name, [key, results, treeCard, events, {watch = results} = {}]] of Object.entries(RELEASES)) {
  for (const warmAt of [null, 3, events.length]) {
    test(`완료 줄: ${name}${warmAt === null ? '' : ` (사건 ${warmAt}개 뒤 캐시)`}`, async () => {
      const home = ledgerOf([started, ...events], {warmAt});
      assert.deepEqual(doneEverywhere(home, key), {...sameDone(results), '조회 캐시(watch)': watch});
      const tree = buildTree(readLedger(home), alive, CARDS);
      if (treeCard) assert.deepEqual(cardIn(tree, key), treeCard);
      assert.deepEqual(slimTree(readTreeInputs(home), alive, CARDS), tree, '슬림 트리 입력');
      await assertSweep(home, name);
      drop(home);
    });
  }
}

// 카드 센터·감시 보고는 이미 투영한 줄을 다시 투영한다. 첫 투영이 인계의 r/x를 x로 줄여도 같은 완료가 남아야 한다.
const PROJECTIONS = [CARDS, CARDS.filter(card => card.key.startsWith('r/')), []].map(taskIdentity);
function assertProjectTwice(rows, where) {
  for (const [index, identity] of PROJECTIONS.entries()) {
    const once = identity.project(rows), linked = once.filter(row => !taskConnectionError(row));
    assert.deepEqual(identity.project(once), once, `${where}: 두 번 투영(카드 ${index})`);
    assert.deepEqual(identity.project(linked), linked, `${where}: 거른 뒤 두 번 투영(카드 ${index})`);
    // 감시 보고는 카드 하나를 가리키는 줄과 모든 인계만 골라 다시 투영한다(watchCardEntries).
    for (const {key, id} of CARDS) {
      const part = linked.filter(row => row.kind === 'handover' || [row.taskId, row.rawTaskId, row.executionKey].some(at => at === key || at === id));
      assert.deepEqual(identity.project(part), part, `${where}: ${key} 줄만 두 번 투영(카드 ${index})`);
    }
  }
}
for (const [name, first, moved] of [['카드 없는 s/x 발령이 원장에 있음', [work('S', S)], ['r/x']], ['r/x와 s/x를 함께 넘김', [], ['r/x', 's/x']]]) {
  test(`두 번 투영해도 인계 뒤 재완료가 남는다: ${name}`, () => {
    const home = ledgerOf([...first, work('A', X), finish(), handover(moved), work('B', X), failed(X)]);
    assert.deepEqual(doneOf(readLedger(home), 'r/x'), ['ok', 'failed']);
    assertProjectTwice(readLedger(home), name);
    drop(home);
  });
}

// ── 시드를 고정한 무작위 순서 ──
const SEED = 20261224, CASES = 200;
function randomOf(seed) { // mulberry32
  let a = seed >>> 0;
  const next = () => {
    a = a + 0x6D2B79F5 >>> 0;
    let v = Math.imul(a ^ a >>> 15, 1 | a);
    v = v + Math.imul(v ^ v >>> 7, 61 | v) ^ v;
    return ((v ^ v >>> 14) >>> 0) / 4294967296;
  };
  return {pick: list => list[Math.floor(next() * list.length)], chance: p => next() < p, int: n => Math.floor(next() * n)};
}
const ROLES = ['w1', 'w2', 'w3'];
function randomRow({pick, chance}, serial, past) {
  const id = pick(['x', 'x', 'y']), key = `${pick(['r', 'r', 's'])}/${id}`;
  const address = pick([{taskId: id}, {taskId: key}, {taskId: id, executionKey: key}, {taskId: key, executionKey: key}]);
  // 인계 → 같은 역할 재발령 → 완료가 이어지는 순서를 자주 만든다. 고르게 섞기만 하면 이 경계에 거의 닿지 않는다.
  const last = past.at(-1), addressOf = ({taskId, executionKey}) => ({taskId, ...(executionKey ? {executionKey} : {})});
  if (last?.phase === 'transferred' && chance(0.6)) {
    const done = past.filter(row => row.kind === 'done' && row.role === last.from).at(-1);
    if (done) return ask(`m${serial}`, addressOf(done), {role: last.from});
  }
  if (last?.kind === 'send' && last.taskId && chance(0.4)) return finish(last.role, addressOf(last));
  const kind = pick(['send', 'send', 'send', 'done', 'done', 'done', 'handover', 'handover', 'cancel']);
  if (kind === 'send') return ask(`m${serial}`, address, {role: pick(ROLES), by: pick(['lead', 'lead2']), expectReply: chance(0.8)});
  if (kind === 'done') return {...finish(pick(ROLES), address), result: pick(['ok', 'failed'])};
  if (kind === 'cancel') {
    const target = past.filter(row => row.expectReply).at(-1);
    return target ? {kind: 'mail-cancel', mailId: target.mailId, role: target.role, by: target.by} : finish(pick(ROLES), address);
  }
  const before = past.filter(row => row.kind === 'handover');
  if (before.length && chance(0.15)) return {...pick(before)}; // 같은 확정 사건이 다시 저장됨
  // 앞선 완료를 실제로 넘겨야 '인계 뒤 같은 역할의 재완료'에 닿는다.
  const done = past.filter(row => row.kind === 'done').at(-1), moved = done && chance(0.7) ? done : null;
  const from = moved?.role ?? pick(ROLES), to = pick(ROLES.filter(role => role !== from));
  // 같은 이름의 다른 저장소 카드만 넘기는 인계도 섞는다. 앞선 완료를 풀면 안 된다.
  const otherRepo = moved && `${(moved.executionKey ?? moved.taskId).startsWith('s/') ? 'r' : 's'}/${moved.taskId.split('/').at(-1)}`;
  return handover([moved ? pick([moved.taskId, moved.executionKey ?? moved.taskId, otherRepo]) : pick([id, key])],
    {handoverId: `h${serial}`, from, to, phase: pick(['transferred', 'transferred', 'transferred', 'prepared'])});
}
// 옛 원장의 완료에도 저장 함수와 같은 규칙으로 완료 우편을 달아 과거 원문의 답장까지 다룬다.
function oldRows(random, count) {
  const rows = [];
  for (let i = 0; i < count; i++) {
    const row = randomRow(random, `old${i}`, rows), request = row.kind === 'done' && random.chance(0.6)
      ? completionRequest(row, rows) : null;
    if (!request) { rows.push(row); continue; }
    rows.push({...row, completionMailId: `c${i}`}, forgedReply(request.mailId, {mailId: `c${i}`, role: request.by, by: row.role,
      completionTaskId: row.taskId, executionKey: row.executionKey ?? request.executionKey, result: row.result}));
  }
  return rows;
}
const byId = letters => Object.fromEntries(letters.map(({mailId, replyStatus, finalReplyId, cancelled}) =>
  [mailId, {replyStatus, finalReplyId, cancelled}]));

// 남아야 할 완료 줄을 규칙 문장 그대로 다시 센다: 같은 완료가 앞에 남아 있으면, 그 뒤 처음 나온 확정 인계가 그 실행을 넘겼을 때만 남는다.
// 주소는 원발령 판정처럼 taskIdentity로 푼다(제품의 해제 규칙 코드를 쓰지 않는다).
function keptDones(rows, hit) {
  const kept = [], short = id => id.split('/').at(-1), same = (a, b) =>
    a.role === b.role && a.taskId === b.taskId && (a.executionKey ?? '') === (b.executionKey ?? '');
  const moves = (at, done) => {
    const {from, taskIds, handoverId} = rows[at];
    if (from !== done.role) return false;
    if (rows.slice(0, at).some(row => row.phase === 'transferred' && row.handoverId === handoverId)) { hit.중복인계무시++; return false; }
    const keys = new Set(rows.slice(0, at + 1).filter(row => row.kind !== 'handover' || row.phase === 'transferred')
      .flatMap(row => row.taskIds ?? [row.executionKey ?? row.taskId]).filter(key => key?.includes('/')));
    const identity = taskIdentity([...keys].map(key => ({key, id: short(key)})));
    const own = done.executionKey ?? done.taskId;
    return taskIds.some(id => {
      const found = identity.resolve(id);
      if (found.state === 'ambiguous') { if (short(id) === short(own)) hit.모호한인계++; return false; }
      if (found.key && found.key !== own && short(id) === short(own) && own.includes('/')) hit.다른저장소인계++;
      return own.includes('/') ? found.key === own : short(id) === own;
    });
  };
  for (const [at, done] of rows.entries()) {
    if (done.kind !== 'done') continue;
    const last = kept.findLast(index => same(rows[index], done));
    if (last === undefined || rows.some((row, index) => index > last && index < at && row.phase === 'transferred' && moves(index, done))) kept.push(at);
  }
  return kept.map(at => rows[at]);
}
const doneFacts = rows => rows.filter(row => row.kind === 'done').map(({role, taskId, executionKey, result, completionMailId}) =>
  ({role, taskId, executionKey, result, completionMailId}));

test(`무작위 원장 ${CASES}개(시드 ${SEED}~): 모든 읽기의 답장 상태와 완료 줄이 원본 저장 사건과 같다`, async t => {
  const hit = {완료우편: 0, 옛원장완료우편: 0, 인계뒤재완료: 0, 다른역할동명완료: 0, 중복인계: 0, 확정전인계: 0,
    중복인계무시: 0, 모호한인계: 0, 다른저장소인계: 0,
    답대기: 0, 답도착: 0, 취소: 0, 감시투영답도착: 0};
  for (let seed = SEED; seed < SEED + CASES; seed++) {
    const random = randomOf(seed), where = `시드 ${seed}`, old = oldRows(random, random.int(7)), events = [];
    for (let i = 0, count = 8 + random.int(14); i < count; i++) events.push(randomRow(random, i, [...old, ...events]));
    const home = ledgerOf(events, {old, warmAt: random.int(events.length)});
    const rows = stored(home), expected = byId(mailboxLetters(rows));
    for (const [name, read] of Object.entries(LETTERS)) {
      if (name !== '조회 캐시(watch)') assert.deepEqual(byId(read(home)), expected, `${where}: ${name}`);
    }
    const identity = taskIdentity(CARDS), projected = identity.project(readLedger(home)).filter(row => !taskConnectionError(row));
    const watched = byId(viewLetters(home, 'watch', CARDS));
    assert.deepEqual(watched, byId(mailboxLetters(projected)), `${where}: 감시 투영`);
    const dones = doneFacts(keptDones(rows, hit));
    for (const [name, read] of Object.entries(DONES)) {
      if (!['주소 투영', '조회 캐시(watch)'].includes(name)) assert.deepEqual(doneFacts(read(home)), dones, `${where}: 완료 줄 ${name}`);
    }
    assert.deepEqual(doneFacts(watchRows(home)), doneFacts(projected), `${where}: 완료 줄 감시 투영`);
    assert.deepEqual(slimTree(readTreeInputs(home), alive, CARDS), buildTree(readLedger(home), alive, CARDS), `${where}: 슬림 트리`);
    assertProjectTwice(readLedger(home), where);
    if (seed % 10 === 0) await assertSweep(home, where);

    for (const {replyStatus} of Object.values(expected)) {
      if (replyStatus === 'waiting') hit.답대기++;
      if (replyStatus === 'answered') hit.답도착++;
      if (replyStatus === 'cancelled') hit.취소++;
    }
    hit.감시투영답도착 += Object.values(watched).filter(letter => letter.replyStatus === 'answered').length;
    hit.확정전인계 += rows.filter(row => row.phase === 'prepared').length;
    const transfers = rows.filter(row => row.phase === 'transferred').map(row => row.handoverId);
    hit.중복인계 += transfers.length - new Set(transfers).size;
    hit.옛원장완료우편 += completionsOf(readStream(home, LEGACY, {optional: true})).length;
    for (const [at, done] of rows.entries()) {
      if (!done.completionMailId) continue;
      const earlier = rows.slice(0, at).filter(row => row.kind === 'done');
      const short = row => row.taskId.split('/').at(-1), repo = row => (row.executionKey ?? row.taskId).split('/').at(-2);
      hit.완료우편++;
      if (earlier.some(row => row.role === done.role && row.taskId === done.taskId && row.executionKey === done.executionKey)) hit.인계뒤재완료++;
      if (earlier.some(row => !row.completionMailId && row.role !== done.role && short(row) === short(done) &&
        repo(row) && repo(row) !== repo(done))) hit.다른역할동명완료++;
    }
    drop(home);
  }
  t.diagnostic(`시드 ${SEED}~${SEED + CASES - 1}, 경계 도달 ${JSON.stringify(hit)}`);
  for (const [name, count] of Object.entries(hit)) assert.ok(count >= 5, `경계 조건 '${name}'에 ${count}번만 닿았다`);
});
