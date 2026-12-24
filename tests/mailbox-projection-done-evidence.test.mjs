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
import {mailStateSelect, storedMailLetter} from '../src/mail-view-store.mjs';
import {mailboxLetters} from '../src/mailbox-state.mjs';
import {appendStream, readStream} from '../src/storage.mjs';
import {taskConnectionError, taskIdentity} from '../src/task-identity.mjs';
import {LEGACY, freshHome} from './helpers/ledger-integrity-rig.mjs';

const T = '2026-01-01T00:00:00.000Z';
const quiet = () => {};
const CARDS = ['r/x', 's/x', 'r/y', 's/y'].map(key => ({key, id: key.split('/').at(-1)}));
const drop = home => { fs.rmSync(home, {recursive: true, force: true}); resetIncremental(); };

const viewLetters = (home, domain, cards = null) => withMailboxView(home, store => store
  ? store.prepare(`${mailStateSelect} WHERE m.domain=? ORDER BY m.position`).all(store.scope)
    .map(row => storedMailLetter(store, row)) : [], {domain, cards});
const stored = home => { const {legacy, ordered} = readLedgerState(home); return [...legacy, ...ordered]; };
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

const X = {taskId: 'r/x', executionKey: 'r/x'};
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

const completionsOf = rows => rows.filter(row => row.systemGenerated === 'task-completion');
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
  return handover([moved ? pick([moved.taskId, moved.executionKey ?? moved.taskId]) : pick([id, key])],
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

test(`무작위 원장 ${CASES}개(시드 ${SEED}~): 모든 읽기의 답장 상태가 원본 저장 사건과 같다`, t => {
  const hit = {완료우편: 0, 옛원장완료우편: 0, 인계뒤재완료: 0, 다른역할동명완료: 0, 중복인계: 0, 확정전인계: 0,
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
