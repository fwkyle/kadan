// Why: 완료(done) 저장은 발령·완료·확정 인계 줄만 보고 원발령을 찾는데, 읽기 검증은 계획·경보·알림 줄의 작업 주소까지
// 넣어 다시 계산했다. 저장은 성공했는데 원장 전체가 '도메인 원장 완료 우편 연결 손상'으로 막혀 거의 모든 명령이 멈출 수 있었다.
// 1) 그 드문 조건을 줄 종류별로 고정한다. 2) 시드를 고정한 무작위 원장으로 두 성질을 지킨다.
//  (가) 저장 함수가 받은 원장은 모든 읽기 길이 받고 결과가 같다.
//  (나) 완료 우편 연결이 실제로 깨진 원장은 모든 읽기 길이 거절한다. 변형은 만드는 방법만으로 깨짐이 정해진다(검증기를 정답으로 쓰지 않는다).
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {appendLedger, readLedger, readMailboxLedger, readSendLedger, readMailboxLedgerNarrow,
  readSendLedgerNarrow, readLinkedLedger} from '../src/ledger.mjs';
import {ledgerStreams, readLedgerState, createTaskCompletionChecker} from '../src/ledger-domains.mjs';
import {readLedgerStateIncremental, readLedgerIncremental, resetIncremental} from '../src/ledger-incremental.mjs';
import {readLedgerViewPage} from '../src/ledger-view.mjs';
import {mailboxLetters} from '../src/mailbox-state.mjs';
import {verifyStorage} from '../src/storage-migration.mjs';
import {appendStream, readStream, storageTransaction} from '../src/storage.mjs';
import {STREAMS, LEGACY, freshHome, build, outcome} from './helpers/ledger-integrity-rig.mjs';

const T = '2026-01-01T00:00:00.000Z';
const {tasks: TASKS, mail: MAIL, system: SYSTEM} = ledgerStreams;
const LINK_BROKEN = '도메인 원장 완료 우편 연결 손상', LINK_ORPHAN = '도메인 원장 완료 사건 없는 우편';
const linkedKinds = entry => ['handover', 'send', 'done'].includes(entry.kind);
const withoutHandover = entry => ['send', 'done'].includes(entry.kind);
const drop = home => fs.rmSync(home, {recursive: true, force: true});
const quiet = () => {};
const viewRows = home => {
  const rows = [];
  let before = null;
  do {
    const page = readLedgerViewPage(home, {before, limit: 200});
    rows.push(...page.items); before = page.next;
  } while (before !== null);
  return rows.reverse();
};
// 완료 우편 연결을 검사하는 읽기 길 전부.
const READS = {
  '전체 읽기': readLedger, '전체 우편함': readMailboxLedger, '전체 전송 길': readSendLedger,
  '좁은 우편함': readMailboxLedgerNarrow, '좁은 전송 길': readSendLedgerNarrow,
  '연결 줄 읽기': home => readLinkedLedger(home, linkedKinds),
  '연결 줄 읽기(인계를 고르지 않음)': home => readLinkedLedger(home, withoutHandover),
  '증분 읽기': home => readLedgerStateIncremental(home, {log: quiet}),
  '조회 캐시': viewRows, '저장소 검사': verifyStorage,
};
const failures = home => Object.entries(READS).flatMap(([name, read]) => {
  const {error} = outcome(() => read(home));
  return error === undefined ? [] : [`${name}: ${error}`];
});
// 인계 책임이 충돌하는 원장은 우편함이 거절한다. 그때는 같은 문구로 거절하는지 본다.
const replyStates = entries => outcome(() => mailboxLetters(entries)
  .map(({mailId, replyStatus, finalReplyId}) => [mailId, replyStatus, finalReplyId]));
const completionsOf = entries => entries.filter(entry => entry?.systemGenerated === 'task-completion');
// 모든 읽기 길이 받고, 좁은·증분·조회 캐시 결과가 전체 읽기와 같고, 완료 우편이 모두 원발령의 답으로 인정된다.
function assertReadable(home, where) {
  assert.deepEqual(failures(home), [], where);
  const all = readLedger(home), state = readLedgerState(home);
  assert.deepEqual(readMailboxLedgerNarrow(home), readMailboxLedger(home), `${where}: 우편함`);
  assert.deepEqual(readSendLedgerNarrow(home), readSendLedger(home), `${where}: 전송 길`);
  assert.deepEqual(readLedgerStateIncremental(home, {log: quiet}), state, `${where}: 증분 상태`);
  assert.deepEqual(readLedgerIncremental(home, {log: quiet}), all, `${where}: 증분 조회`);
  assert.deepEqual(viewRows(home), all, `${where}: 조회 캐시`);
  const linked = readLinkedLedger(home, linkedKinds);
  assert.deepEqual(linked.legacy, state.legacy, `${where}: 연결 줄의 과거 원문`);
  assert.deepEqual(linked.kept.map(({order, entry}) => ({...entry, _ledgerOrder: order})), state.ordered.filter(linkedKinds), `${where}: 연결 줄`);
  assert.deepEqual(readLinkedLedger(home, withoutHandover), {legacy: linked.legacy,
    kept: linked.kept.filter(({entry}) => withoutHandover(entry))}, `${where}: 인계를 고르지 않은 연결 줄`);
  // 답장 판정은 저장된 사건 전부를 기준으로 하고, 중복 완료를 접은 통합 조회와 좁은 우편함도 같은 답을 내야 한다.
  const stored = [...state.legacy, ...state.ordered], accepts = createTaskCompletionChecker(stored);
  const byId = new Map(stored.filter(entry => entry?.mailId && entry.kind === 'send').map(entry => [entry.mailId, entry]));
  for (const mail of completionsOf(stored)) assert.equal(accepts(mail, byId.get(mail.replyTo)), true, `${where}: 완료 답장 판정`);
  for (const [name, rows] of [['전체 읽기', all], ['좁은 우편함', readMailboxLedgerNarrow(home)]]) {
    const check = createTaskCompletionChecker(rows), sent = new Map(rows.filter(row => row.kind === 'send').map(row => [row.mailId, row]));
    for (const mail of completionsOf(rows)) assert.equal(check(mail, sent.get(mail.replyTo)), true, `${where}: ${name} 완료 답장 판정`);
    assert.deepEqual(replyStates(rows), replyStates(stored), `${where}: ${name} 답 대기`);
  }
}

// ── 드문 조건 고정: 짧은 ID 발령 + 같은 짧은 ID를 쓰는 다른 저장소 카드의 줄 + 정식 주소 완료 ──
const request = {t: T, kind: 'send', role: 'fixture-worker', by: 'fixture-lead', taskId: 'x', mailId: 'request', expectReply: true};
const finish = {t: T, kind: 'done', role: 'fixture-worker', taskId: 'r/x', executionKey: 'r/x', rawTaskId: 'x', result: 'ok'};
const NOISE = {
  plan: {kind: 'plan', board: 'other', taskId: 's/x', executionKey: 's/x', by: 'fixture-other'},
  alert: {kind: 'alert', alertKind: 'quiet', role: 'fixture-other', taskId: 's/x', executionKey: 's/x', by: 'watch'},
  'watch-mail-reminder': {kind: 'watch-mail-reminder', action: 'result', delivery: 'sent', mailId: 'request', role: 'fixture-worker', taskId: 's/x', by: 'watch'},
  'watch-ai-call': {kind: 'watch-ai-call', requestId: 'q', taskId: 's/x', executionKey: 's/x', by: 'watch'},
  '확정 전 인계': {kind: 'handover', phase: 'prepared', handoverId: 'h', from: 'fixture-other', to: 'fixture-next', taskId: 's/x', taskIds: ['s/x']},
};
for (const [name, noise] of Object.entries(NOISE)) {
  for (const place of ['새 영역', '과거 원문']) {
    test(`저장이 받은 완료는 다른 저장소의 같은 짧은 ID 줄(${name}, ${place})이 있어도 모든 읽기가 받는다`, () => {
      const home = freshHome();
      if (place === '과거 원문') appendStream(home, LEGACY, {t: T, ...noise});
      appendLedger(request, home);
      if (place === '새 영역') appendLedger({t: T, ...noise}, home);
      // 완료 전에 만들어진 조회 캐시·증분 상태에 이어 붙는 길도 함께 본다.
      viewRows(home); readLedgerStateIncremental(home, {log: quiet});
      appendLedger(finish, home);
      const [mail] = completionsOf(readStream(home, MAIL));
      assert.equal(mail?.replyTo, 'request', '저장 함수가 원발령에 답하는 완료 우편을 만들었다');
      assertReadable(home, `${name} ${place}`);
      drop(home); resetIncremental();
    });
  }
}

// ── 널 문자가 든 작업 주소(직접 API로만 생긴다) ──
// SQLite의 length·substr은 널 문자에서 글자가 끝난 것으로 보고 JS는 끝까지 본다. 저장이 그런 줄을 후보에서 빠뜨리면 읽기와 갈린다.
const NUL_KEY = 's\u0000/x';
test('널 문자가 든 주소도 저장과 읽기가 똑같이 센다: 다른 카드의 주소면 s/x와 같이 모호해 완료 우편이 없고 모든 읽기가 받는다', () => {
  const note = {t: T, kind: 'send', transport: 'mailbox', role: 'fixture-other', by: 'fixture-lead', mailId: 'note'};
  const conflicts = key => ({
    '작업 ID': {...note, taskId: key},
    '실행 주소': {...note, taskId: 'x', executionKey: key},
    '다른 역할의 완료': {t: T, kind: 'done', role: 'fixture-other', taskId: key, result: 'ok'},
  });
  for (const key of ['s/x', NUL_KEY]) {
    for (const [name, row] of Object.entries(conflicts(key))) {
      for (const place of ['새 영역', '과거 원문']) {
        const home = freshHome(), where = `${JSON.stringify(key)} ${name} ${place}`;
        if (place === '과거 원문') appendStream(home, LEGACY, row);
        appendLedger(request, home);
        if (place === '새 영역') appendLedger(row, home);
        viewRows(home); readLedgerStateIncremental(home, {log: quiet});
        appendLedger(finish, home);
        assert.equal(completionsOf(readStream(home, MAIL)).length, 0, where);
        assertReadable(home, where);
        resetIncremental();
      }
    }
  }
});

// 널 문자 주소로 완료 우편까지 저장된 원장. 저장 함수에 기대지 않으려고 s/x로 만든 줄의 주소만 바꿔 넣는다.
function nulCompleted(place) {
  const home = freshHome(), done = {...finish, taskId: 'x', executionKey: undefined, rawTaskId: undefined};
  appendLedger({...request, mailId: 'unrelated', taskId: 'y'}, home);
  appendLedger({...request, ...(place === '발령' ? {executionKey: 's/x'} : {})}, home);
  if (place === '중간 보관 우편') appendLedger({t: T, kind: 'send', transport: 'mailbox', role: 'fixture-other', by: 'fixture-lead',
    mailId: 'note', taskId: 'x', executionKey: 's/x'}, home);
  appendLedger({...done, ...(place === '완료' ? {executionKey: 's/x'} : {})}, home);
  const rows = inOrder(rowsOf(home)).map(({stream, value}) => ({stream, value: value.executionKey === 's/x' ? {...value, executionKey: NUL_KEY} : value}));
  assert.equal(rows.at(-1).value.replyTo, 'request', `${place}: 마지막 줄이 원발령에 답하는 완료 우편이다`);
  assert.ok(rows.some(({value}) => value.executionKey === NUL_KEY), place);
  return rows;
}
test('널 문자 주소로 이미 완료된 원장은 조회 캐시가 있든 없든 모든 읽기가 받고, 다른 발령에 답하도록 바꾸면 모두 거절한다', () => {
  for (const place of ['발령', '완료', '중간 보관 우편']) {
    const rows = nulCompleted(place), {mail} = completionLinks(rows)[0];
    assertReadable(build(rows), `${place}: 캐시 없음`);
    // 완료 전까지의 조회 캐시·증분 상태에 이어 붙이고, 끝까지 담은 캐시로 한 번 더 읽는다.
    const cached = build(rows.slice(0, -2));
    viewRows(cached); readLedgerStateIncremental(cached, {log: quiet});
    for (const {stream, value} of rows.slice(-2)) appendStream(cached, stream, value);
    assertReadable(cached, `${place}: 이어 쓰는 캐시`);
    assertReadable(cached, `${place}: 끝까지 담은 캐시`);
    // 저장 함수도 같은 원장에 같은 완료 우편을 만든다.
    const saved = build(rows.slice(0, -2)), {_ledgerOrder, completionMailId, ...done} = rows.at(-2).value;
    appendLedger(done, saved);
    const [made] = completionsOf(readStream(saved, MAIL));
    assert.deepEqual([made?.replyTo, made?.executionKey], ['request', mail.executionKey], `${place}: 저장이 만든 완료 우편`);
    assertReadable(saved, `${place}: 저장 함수`);
    const forged = build(change(rows, mail, {replyTo: 'unrelated'}));
    assert.deepEqual(failures(forged), Object.keys(READS).map(read => `${read}: ${LINK_BROKEN}`), `${place}: 다른 발령에 답함`);
    resetIncremental();
  }
});

test('저장이 세는 줄(우편의 작업 주소·다른 역할의 완료·확정 인계)은 읽기도 계속 센다: 주소가 모호하면 완료 우편이 없다', () => {
  const evidence = {
    '발령 아닌 우편': {kind: 'send', transport: 'mailbox', role: 'fixture-other', by: 'fixture-lead', taskId: 's/x', mailId: 'note'},
    '다른 역할의 완료': {kind: 'done', role: 'fixture-other', taskId: 's/x', executionKey: 's/x', result: 'ok'},
    '확정 인계의 실행 목록': {kind: 'handover', phase: 'transferred', handoverId: 'h', from: 'fixture-other', to: 'fixture-next', taskIds: ['s/x']},
    '확정 인계 줄 자체의 주소': {kind: 'handover', phase: 'transferred', handoverId: 'h', from: 'fixture-other', to: 'fixture-next', taskId: 's/x', taskIds: []},
  };
  for (const [name, row] of Object.entries(evidence)) {
    const home = freshHome();
    appendLedger(request, home); appendLedger({t: T, ...row}, home); appendLedger(finish, home);
    assert.equal(completionsOf(readStream(home, MAIL)).length, 0, name);
    assertReadable(home, name);
    // 같은 줄이 있는데 완료 우편이 저장돼 있으면 연결이 깨진 원장이다(그 줄 없이 만든 완료 앞에 그 줄을 끼운다).
    const clean = freshHome();
    appendLedger(request, clean); appendLedger(finish, clean);
    const rows = inOrder(rowsOf(clean)), stream = {send: MAIL, done: TASKS, handover: SYSTEM}[row.kind];
    const broken = build(insertBefore(rows, rows.find(({value}) => value.kind === 'done').value, [[stream, row]]));
    assert.deepEqual(failures(broken), Object.keys(READS).map(read => `${read}: ${LINK_BROKEN}`), name);
    for (const each of [home, clean, broken]) drop(each);
    resetIncremental();
  }
});

// ── 연결 줄 읽기가 인계를 고르지 않음(TODO:KDN-TODO-849) ──
test('인계받은 역할이 완료한 정상 원장은 부르는 쪽이 인계를 고르지 않아도 받고, 돌려주는 줄에는 인계가 섞이지 않는다', () => {
  const home = freshHome();
  appendLedger(request, home);
  appendLedger({t: T, kind: 'handover', phase: 'transferred', handoverId: 'h',
    from: 'fixture-worker', to: 'fixture-next', taskIds: ['x']}, home);
  appendLedger({...finish, role: 'fixture-next'}, home);
  const [mail] = completionsOf(readStream(home, MAIL));
  assert.equal(mail?.replyTo, 'request', '인계를 세어야만 원발령을 찾는 완료다');
  const read = wanted => readLinkedLedger(home, wanted).kept.map(({order, entry}) => [order, entry.kind]);
  assert.deepEqual(read(linkedKinds), [[1, 'send'], [2, 'handover'], [3, 'done'], [4, 'send']]);
  assert.deepEqual(read(withoutHandover), [[1, 'send'], [3, 'done'], [4, 'send']]);
  assert.deepEqual(read(entry => entry.kind === 'done'), [[3, 'done']]);
  assert.deepEqual(read(() => false), []);
  assertReadable(home, '인계를 고르지 않음');
  drop(home); resetIncremental();
});

// ── 시드를 고정한 무작위 원장 ──
const SEED = 20261223, CASES = 240;
// mulberry32: 같은 시드면 같은 원장이다. 실패하면 문구에 적힌 시드 하나로 다시 만든다.
function randomOf(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = a + 0x6D2B79F5 >>> 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
  const pick = list => list[Math.floor(next() * list.length)];
  return {pick, chance: p => next() < p, int: n => Math.floor(next() * n)};
}
const ROLES = ['w1', 'w2'], LEADS = ['lead', 'lead2'], IDS = ['x', 'y'], REPOS = ['r', 's'];
const short = id => id.split('/').at(-1);
const EVIDENCE = new Set(['send', 'dispatch', 'done']);
const isTransfer = entry => entry.kind === 'handover' && entry.phase === 'transferred';
const keyOf = entry => entry.executionKey || (entry.taskId?.includes('/') ? entry.taskId : null);

// 같은 카드를 가리키는 네 꼴의 주소. 두 저장소가 같은 짧은 ID를 쓴다.
function address({pick}) {
  const id = pick(IDS), key = `${pick(REPOS)}/${id}`;
  return pick([{taskId: id}, {taskId: id}, {taskId: id, executionKey: key}, {taskId: key}, {taskId: key, executionKey: key, rawTaskId: id}]);
}
// past: 앞서 만든 줄. 인계의 절반은 그 가운데 발령 하나를 골라 실제로 넘긴다(아무 주소나 고르면 인계 뒤 완료에 거의 닿지 않는다).
function randomEvent(random, serial, legacy, past) {
  const {pick, chance} = random;
  const role = pick(ROLES), by = pick(LEADS);
  const kind = pick(['send', 'send', 'send', 'done', 'done', 'done', 'done', 'handover', 'handover', 'plan', 'alert', 'watch-mail-reminder', 'note', 'other']);
  if (kind === 'send') return {kind, role, by: chance(0.05) ? '모름' : by, mailId: `${legacy ? 'old' : 'mail'}-${serial}`, ...address(random),
    ...(chance(0.3) ? {workKey: 'r/work'} : {}), ...(chance(0.5) ? {expectReply: true} : {})};
  // 작업 주소가 적힌 보관 우편: 발령은 아니지만 저장 함수가 주소로 센다.
  if (kind === 'note') return {kind: 'send', transport: 'mailbox', role, by, mailId: `${legacy ? 'old' : 'mail'}-${serial}`, ...(chance(0.3) ? address(random) : {})};
  if (kind === 'done') return {kind, role, by, result: pick(['ok', 'ok', 'failed']), ...address(random)};
  if (kind === 'handover') {
    const sent = past.filter(entry => entry.kind === 'send' && entry.taskId && !entry.transport), moved = sent.length && chance(0.5) ? pick(sent) : null;
    const from = moved?.role ?? pick(ROLES), to = ROLES.find(name => name !== from);
    const {taskId, executionKey} = moved ?? address(random);
    return {kind, phase: pick(['transferred', 'transferred', 'prepared', 'complete']), from, to, handoverId: `h-${chance(0.15) ? 'same' : serial}`,
      ...(chance(0.9) ? {taskIds: [executionKey ?? taskId]} : {}), ...(chance(0.1) ? {taskId} : {})};
  }
  if (kind === 'plan') return {kind, board: 'p', by, ...address(random)};
  if (kind === 'alert') return {kind, alertKind: 'quiet', role, by: 'watch', ...address(random)};
  if (kind === 'watch-mail-reminder') return {kind, action: 'result', delivery: pick(['sent', 'not-sent']), mailId: `mail-${random.int(serial + 1)}`, role, by: 'watch', ...address(random)};
  return {kind: pick(['start', 'stop', 'watch-cycle', 'watch-ai-call', 'progress-judgment']), role, session: `kadan-${role}`, by: 'watch', ...(chance(0.5) ? address(random) : {})};
}
// 한 원장: 과거 원문 0~4줄 + 저장 함수로 넣은 8~19줄. 가운데서 한 번 읽어 조회 캐시·증분 상태를 만들어 두고 나머지를 붙인다.
function randomLedger(seed) {
  const random = randomOf(seed), home = freshHome();
  const old = [], fresh = [], oldCount = random.int(5), freshCount = 8 + random.int(12);
  for (let i = 0; i < oldCount; i++) old.push({t: T, ...randomEvent(random, i, true, old)});
  for (let i = 0; i < freshCount; i++) fresh.push({t: T, ...randomEvent(random, i, false, [...old, ...fresh])});
  const half = random.int(fresh.length);
  storageTransaction(home, () => { for (const row of old) appendStream(home, LEGACY, row); for (const row of fresh.slice(0, half)) appendLedger(row, home); });
  const early = [outcome(() => viewRows(home)), outcome(() => readLedgerStateIncremental(home, {log: quiet}))].find(result => result.error);
  assert.equal(early?.error, undefined, `시드 ${seed}: 앞부분 읽기`);
  storageTransaction(home, () => { for (const row of fresh.slice(half)) appendLedger(row, home); });
  return home;
}
const rowsOf = home => [LEGACY, ...STREAMS].flatMap(stream => readStream(home, stream, {optional: true}).map(value => ({stream, value})));
const inOrder = rows => [...rows.filter(row => row.stream === LEGACY),
  ...rows.filter(row => row.stream !== LEGACY).sort((a, b) => a.value._ledgerOrder - b.value._ledgerOrder)];
// 완료 우편 하나하나의 [완료, 우편, 원발령]과 그 앞의 줄.
function completionLinks(rows) {
  const ordered = inOrder(rows), values = ordered.map(row => row.value);
  return values.filter(value => value.completionMailId).map(done => {
    const mail = values.find(value => value.mailId === done.completionMailId);
    return {done, mail, request: values.find(value => value.kind === 'send' && value.mailId === mail.replyTo),
      requestStream: ordered.find(row => row.value.kind === 'send' && row.value.mailId === mail.replyTo).stream,
      before: values.slice(0, values.indexOf(done))};
  });
}

test(`무작위 원장 ${CASES}개(시드 ${SEED}~): 저장 함수가 받은 원장은 모든 읽기 길이 받고 결과가 같다`, t => {
  const started = performance.now();
  const hit = {완료우편: 0, 짧은ID발령: 0, 정식주소발령: 0, 동명카드: 0, 과거원문발령: 0, 확정인계로넘어온완료: 0, 섞인계획경보알림: 0, 판정이갈리던원장: 0};
  for (let seed = SEED; seed < SEED + CASES; seed++) {
    const home = randomLedger(seed);
    assertReadable(home, `시드 ${seed}`);
    let split = false;
    for (const {done, request: asked, requestStream, before} of completionLinks(rowsOf(home))) {
      const same = before.filter(row => typeof row.taskId === 'string' && short(row.taskId) === short(done.taskId));
      const counted = row => EVIDENCE.has(row.kind) || isTransfer(row);
      const keys = rows => new Set(rows.flatMap(row => [keyOf(row), ...(isTransfer(row) ? row.taskIds ?? [] : [])])
        .filter(key => key?.includes('/') && short(key) === short(done.taskId)));
      const known = keys([done, ...before.filter(counted)]), others = same.filter(row => !counted(row));
      hit.완료우편++;
      hit[keyOf(asked) ? '정식주소발령' : '짧은ID발령']++;
      if (known.size > 1) hit.동명카드++;
      if (requestStream === LEGACY) hit.과거원문발령++;
      if (asked.role !== done.role) hit.확정인계로넘어온완료++;
      if (others.length) hit.섞인계획경보알림++;
      // 계획·경보 줄까지 세면 짧은 ID가 여러 카드를 가리키게 되는 완료: 고치기 전에 읽기가 막히던 조건이다.
      if (!(keyOf(asked) && keyOf(done)) && known.size < 2 && keys([done, ...before.filter(counted), ...others]).size > 1) split = true;
    }
    if (split) hit.판정이갈리던원장++;
    drop(home); resetIncremental();
  }
  t.diagnostic(`시드 ${SEED}~${SEED + CASES - 1}, 원장 ${CASES}개, ${Math.round(performance.now() - started)}ms, 경계 도달 ${JSON.stringify(hit)}`);
  for (const [name, count] of Object.entries(hit)) assert.ok(count >= 5, `경계 조건 '${name}'에 ${count}번만 닿았다`);
});

// ── 실제로 깨진 연결 ──
// 줄을 빼거나 끼운 뒤 순번을 1부터 다시 매긴다. 순번 빠짐이 아니라 연결 자체로 거절되는지 보기 위해서다.
function renumber(rows) {
  let order = 0, last = null;
  return inOrder(rows).map(row => {
    if (row.stream === LEGACY) return row;
    if (row.value._ledgerOrder !== last) { last = row.value._ledgerOrder; order++; }
    return {stream: row.stream, value: {...row.value, _ledgerOrder: order}};
  });
}
const change = (rows, value, next) => rows.map(row => row.value === value ? {stream: row.stream, value: {...value, ...next}} : row);
const without = (value, key) => { const {[key]: removed, ...rest} = value; return rest; };
// 완료 바로 앞에 끼운다. 순번은 소수로 두고 renumber가 정수로 바꾼다.
const insertBefore = (rows, done, added) => renumber([...rows, ...added.map(([stream, value, at], i) =>
  ({stream, value: {t: T, ...value, _ledgerOrder: done._ledgerOrder - 0.5 + (at ?? i) / 100}}))]);
// [만드는 법, 기대 문구]. null을 돌려주면 그 완료에는 만들 수 없는 변형이다.
const DAMAGE = {
  '원발령 누락': [(rows, {request: asked}) => renumber(rows.filter(row => row.value.mailId !== asked.mailId || !['send', 'dispatch'].includes(row.value.kind))), LINK_BROKEN],
  '완료 우편 누락': [(rows, {mail}) => renumber(rows.filter(row => row.value !== mail)), LINK_BROKEN],
  '없는 우편에 답함': [(rows, {mail}) => change(rows, mail, {replyTo: 'no-such-mail'}), LINK_BROKEN],
  '다른 우편에 답함': [(rows, {mail, request: asked}) => {
    const other = rows.find(({value}) => value.kind === 'send' && value !== mail && value !== asked);
    return other ? change(rows, mail, {replyTo: other.value.mailId}) : null;
  }, LINK_BROKEN],
  '보낸 역할이 다름': [(rows, {mail}) => change(rows, mail, {by: 'nobody'}), LINK_BROKEN],
  '받는 역할이 다름': [(rows, {mail}) => change(rows, mail, {role: 'nobody'}), LINK_BROKEN],
  '결과가 다름': [(rows, {mail}) => change(rows, mail, {result: mail.result === 'ok' ? 'failed' : 'ok'}), LINK_BROKEN],
  '완료한 실행이 다름': [(rows, {mail}) => change(rows, mail, {completionTaskId: 'nothing'}), LINK_BROKEN],
  '완료 우편에 작업 ID': [(rows, {mail, done}) => change(rows, mail, {taskId: done.taskId}), LINK_BROKEN],
  '완료 표지 빠짐': [(rows, {mail}) => rows.map(row => row.value === mail ? {stream: row.stream, value: without(mail, 'completion')} : row), LINK_BROKEN],
  '완료가 다른 역할의 것': [(rows, {done}) => change(rows, done, {role: 'nobody'}), LINK_BROKEN],
  '같은 완료 우편 두 통': [(rows, {mail}) => [...rows, {stream: MAIL, value: {...mail, mailId: 'copy',
    _ledgerOrder: Math.max(...rows.map(row => row.value._ledgerOrder ?? 0)) + 1}}], LINK_ORPHAN],
  '인계 누락': [(rows, {done, request: asked}) => asked.role === done.role ? null : renumber(rows.filter(row => !isTransfer(row.value))), LINK_BROKEN],
  '발령 주소가 다른 카드': [(rows, {request: asked}) => rows.map(row => {
    if (row.value.mailId !== asked.mailId || !['send', 'dispatch'].includes(row.value.kind)) return row;
    const {executionKey, rawTaskId, ...rest} = row.value;
    return {stream: row.stream, value: {...rest, taskId: 'z/elsewhere'}};
  }), LINK_BROKEN],
  '앞선 완료가 있음': [(rows, {done}) => insertBefore(rows, done, [[TASKS, without(without(done, 'completionMailId'), '_ledgerOrder')]]), LINK_BROKEN],
  '더 늦은 발령이 있음': [(rows, {done}) => {
    const {taskId, executionKey, role} = done;
    const sent = {role, taskId, ...(executionKey ? {executionKey} : {}), by: 'lead', mailId: 'later', dispatchId: 'later'};
    return insertBefore(rows, done, [[MAIL, {kind: 'send', ...sent}, 0], [TASKS, {kind: 'dispatch', ...sent}, 0]]);
  }, LINK_BROKEN],
  // 저장이 세는 줄(다른 역할의 완료)로 같은 짧은 ID의 카드가 둘 더 생기면 짧은 주소는 어느 카드인지 알 수 없다.
  '짧은 주소가 모호함': [(rows, {done, request: asked}) => keyOf(done) && keyOf(asked) ? null
    : insertBefore(rows, done, ['z1', 'z2'].map(repo => [TASKS, {kind: 'done', role: 'nobody', taskId: `${repo}/${short(done.taskId)}`, result: 'ok'}])), LINK_BROKEN],
};

test(`무작위 원장의 완료 우편 연결을 실제로 깨면(변형 ${Object.keys(DAMAGE).length}가지) 모든 읽기 길이 거절한다`, t => {
  const started = performance.now(), made = Object.fromEntries(Object.keys(DAMAGE).map(name => [name, 0]));
  let ledgers = 0;
  // 변형마다 충분히 만들어질 때까지 시드를 차례로 쓴다. 원장마다 완료 하나를 골라 가능한 변형을 모두 만든다.
  for (let seed = SEED; seed < SEED + 3 * CASES && Object.values(made).some(count => count < 8); seed++) {
    const home = randomLedger(seed), rows = inOrder(rowsOf(home)), links = completionLinks(rows);
    drop(home); resetIncremental();
    if (!links.length) continue;
    ledgers++;
    const link = links.find(({done, request: asked}) => asked.role !== done.role) ?? links[seed % links.length]; // 드문 인계 완료를 먼저 고른다
    for (const [name, [make, expected]] of Object.entries(DAMAGE)) {
      const damaged = made[name] < 8 ? make(rows, link) : null;
      if (!damaged) continue;
      made[name]++;
      const broken = build(damaged), where = `시드 ${seed} ${name}`;
      assert.deepEqual(failures(broken), Object.keys(READS).map(read => `${read}: ${expected}`), where);
      // 답장 판정도 깨진 우편을 원발령의 답으로 인정하지 않는다.
      const entries = damaged.map(row => row.value), accepts = createTaskCompletionChecker(entries);
      const mail = entries.find(entry => entry.mailId === (name === '같은 완료 우편 두 통' ? 'copy' : link.mail.mailId));
      const asked = mail && entries.find(entry => entry.kind === 'send' && entry.mailId === mail.replyTo);
      if (mail) assert.equal(accepts(mail, asked), false, `${where}: 완료 답장 판정`);
      drop(broken); resetIncremental();
    }
  }
  t.diagnostic(`시드 ${SEED}~, 원장 ${ledgers}개에서 변형 ${JSON.stringify(made)}, ${Math.round(performance.now() - started)}ms`);
  for (const [name, count] of Object.entries(made)) assert.ok(count >= 8, `변형 '${name}'이 ${count}번만 만들어졌다`);
});
