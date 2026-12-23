// Why: 단발 명령이 한 프로세스 안에서 원장·업무·카드 전체를 여러 번 읽던 것을 없애면서(TODO:KDN-TODO-769 PR 3),
// (1) 읽지 않아도 되는 것을 정말 읽지 않는지 (2) 결과가 전체 읽기와 같은지 (3) 그 사이 관련된 줄이 끼면 예전처럼 다시 읽는지 본다.
// 기준은 언제나 옛 경로다: list().filter, readLedgerState 전체 읽기, 준비값 없이 부른 guardedSend.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync, StatementSync} from 'node:sqlite';
import {appendStream, createDatabase, databaseIdentity, eventsSince, storagePath, storageVersion, writeStorageMarker}
  from '../src/storage.mjs';
import {SEND_UNUSED_KINDS, appendLedger, readSendLedgerNarrow} from '../src/ledger.mjs';
import {hasLegacyCorrupt, readLedgerState} from '../src/ledger-domains.mjs';
import {CardStore} from '../src/card-store.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {Mailbox} from '../src/mailbox.mjs';
import {workCommand} from '../src/work-command.mjs';
import {operationsFlowDetail, operationsFlowIndex, operationsFlowSummaries, readOperationsFlowInputs, stateRows}
  from '../src/operations-flow.mjs';
import {corruptLedger, readLinkedLedgerRows} from '../src/operations-flow-ledger.mjs';
import {createSendSnapshot} from '../src/send-snapshot.mjs';
import {guardedSend} from '../src/cli-guarded-send.mjs';
import {claimTurnReturn, planTurnReturn} from '../src/mail-turn-return.mjs';

function newHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-dup-reads-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  return home;
}
// 정상 저장이 막는 손상을 DB에 직접 넣는다.
function tamper(home, fn) {
  const db = new DatabaseSync(storagePath(home));
  try { db.exec('PRAGMA ignore_check_constraints=1; PRAGMA foreign_keys=OFF;'); return fn(db); } finally { db.close(); }
}
function rawRow(home, stream, payload) {
  tamper(home, db => {
    // 색인이 있으면 깨진 JSON은 넣는 순간 SQLite가 거절한다. 색인이 없던 때 이미 들어온 손상을 흉내 낸다.
    try { JSON.parse(payload); } catch {
      db.exec('DROP INDEX IF EXISTS idx_events_send_mail_id; DROP INDEX IF EXISTS idx_events_system_kind;');
    }
    const seq = (db.prepare('SELECT max(seq) AS s FROM events WHERE stream=?').get(stream).s ?? 0) + 1;
    db.prepare('INSERT INTO events(stream,seq,payload) VALUES(?,?,?)').run(stream, seq, payload);
  });
}
function editHead(home, key, change) {
  tamper(home, db => {
    const stream = `works/${key}/events.jsonl`;
    const value = JSON.parse(db.prepare('SELECT payload FROM heads WHERE stream=?').get(stream).payload);
    db.prepare('UPDATE heads SET payload=? WHERE stream=?').run(JSON.stringify(change(value)), stream);
  });
}
function breakHistory(home, key) {
  tamper(home, db => {
    db.exec('DROP TRIGGER events_no_update');
    db.prepare("UPDATE events SET payload=json_set(payload,'$.revision',9) WHERE stream=? AND seq=1")
      .run(`works/${key}/events.jsonl`);
  });
}
// fn이 도는 동안 문장 인자로 준 이력 스트림을 모은다.
function streamsRead(t, fn) {
  const seen = new Set();
  for (const method of ['all', 'iterate']) {
    const original = StatementSync.prototype[method];
    t.mock.method(StatementSync.prototype, method, function (...args) {
      for (const arg of args) if (typeof arg === 'string' && arg.endsWith('.jsonl')) seen.add(arg);
      return original.apply(this, args);
    });
  }
  try { return {value: fn(), seen}; } finally { t.mock.restoreAll(); }
}

// ── 업무 목록 ──
function worksFixture() {
  const home = newHome(), store = new WorkStore(home);
  const make = (key, owner = 'p-감독') => store.create({key, title: key, goal: 'g', scope: 's', acceptance: 'a', owner, repoPath: home});
  const move = (key, status) => store.change(key, 'update', {status}, {revision: store.get(key).revision, note: '상태'});
  make('r/b-open'); make('r/a-hold'); move('r/a-hold', 'hold'); make('q/open', 'q-감독');
  make('r/z-done'); store.change('r/z-done', 'cancel', {result: '끝'}, {revision: 1, by: '사람', note: '취소'});
  return {home, store, make};
}
const open = work => ['open', 'hold'].includes(work.status);

test('업무 목록: 현재값으로 먼저 거른 결과가 전체를 읽고 거른 결과와 같다', () => {
  const {home, store} = worksFixture();
  const cases = [open, w => w.repo === 'r', w => w.repo === 'r' && open(w), w => w.status === 'cancelled', () => true, () => false];
  for (const match of cases) assert.deepEqual(store.listMatching(match), store.list().filter(match));
  const keys = flags => workCommand(['list'], flags, {home}).map(w => w.key);
  assert.deepEqual(keys({open: true}), ['q/open', 'r/a-hold', 'r/b-open']);
  assert.deepEqual(keys({open: true, repo: 'r'}), ['r/a-hold', 'r/b-open']);
  assert.deepEqual(keys({status: 'cancelled'}), ['r/z-done']);
  assert.deepEqual(keys({}), store.list().map(w => w.key));
  assert.deepEqual(new WorkStore(path.join(home, 'none')).listMatching(open), []);
});

test('업무 목록·생성: 걸러진 업무의 이력을 읽지 않는다', t => {
  const {home} = worksFixture();
  const works = seen => [...seen].filter(s => s.startsWith('works/')).sort();
  const listed = streamsRead(t, () => workCommand(['list'], {open: true, repo: 'r'}, {home}));
  assert.deepEqual(works(listed.seen), ['works/r/a-hold/events.jsonl', 'works/r/b-open/events.jsonl']);
  const created = streamsRead(t, () => workCommand(['create', 'q/new'], {title: 't', goal: 'g', scope: 's', acceptance: 'a',
    owner: 'q-감독', 'repo-path': home}, {home, by: '사람'}));
  assert.equal(created.value.ownerOpenWorks, 2);
  assert.deepEqual(works(created.seen), ['works/q/new/events.jsonl', 'works/q/open/events.jsonl']);
});

test('업무 목록: 고른 업무의 이력 손상은 거절하고, 걸러진 업무의 이력 손상에는 멈추지 않는다', () => {
  const {home, store} = worksFixture();
  breakHistory(home, 'r/z-done');
  assert.throws(() => store.list(), /업무 이력 손상/);
  assert.equal(workCommand(['list'], {open: true}, {home}).length, 3);
  assert.throws(() => workCommand(['list'], {repo: 'r'}, {home}), /업무 이력 손상/);
});

const badHeads = {
  '객체가 아님': () => null,
  '주소가 다름': head => ({...head, key: 'r/other'}),
  '주소 모양이 틀림': head => ({...head, key: 'r'}),
  '순번이 다름': head => ({...head, revision: 7}),
  '실행 목록 없음': ({executions, ...head}) => head,
  '우편 목록 없음': ({mailRefs, ...head}) => head,
  '이력의 마지막 줄과 다른 상태': head => ({...head, status: 'done'}),
};
for (const [name, change] of Object.entries(badHeads)) {
  test(`업무 목록: 걸러질 업무라도 현재값 손상은 거절한다 — ${name}`, () => {
    const {home, store} = worksFixture();
    editHead(home, 'r/b-open', change);
    assert.throws(() => store.listMatching(w => w.repo === 'q'), /업무 이력 손상|업무 주소/);
  });
}
test('업무 목록: 이력이 현재값보다 앞서 있으면 거절한다', () => {
  const {home, store} = worksFixture();
  rawRow(home, 'works/r/b-open/events.jsonl', JSON.stringify({...store.get('q/open'), key: 'r/b-open', revision: 2}));
  assert.throws(() => store.listMatching(w => w.repo === 'q'), /업무 이력 손상/);
});

test('업무 목록: 마지막 줄의 내용이 같아도 순번이 현재값과 다르면 거절한다', () => {
  const {home, store} = worksFixture();
  rawRow(home, 'works/r/b-open/events.jsonl', JSON.stringify((({history, ...work}) => work)(store.get('r/b-open'))));
  assert.throws(() => store.list(), /업무 이력 손상/);
  assert.throws(() => store.listMatching(w => w.repo === 'q'), /업무 이력 손상/);
});
test('업무 목록: 업무 주소가 아닌 이름의 영역도 list()처럼 거절한다', () => {
  const {home, store} = worksFixture();
  appendStream(home, 'works/events.jsonl', store.get('q/open'));
  assert.throws(() => store.list());
  for (const match of [() => true, w => w.repo === 'q']) assert.throws(() => store.listMatching(match), /업무 이력 손상/);
});
test('업무 목록: 현재값이 깨진 JSON이면 업무 이력 손상으로 거절한다', () => {
  const {home, store} = worksFixture();
  tamper(home, db => db.prepare("UPDATE heads SET payload='{' WHERE stream='works/r/b-open/events.jsonl'").run());
  assert.throws(() => store.listMatching(w => w.repo === 'q'), /업무 이력 손상/);
});

// ── 운영 흐름 ──
function flowFixture() {
  const home = newHome(), cards = new CardStore(home), works = new WorkStore(home);
  const say = entry => appendLedger(entry, home);
  const card = (repo, id, role) => {
    cards.create({repo, id, repoPath: home, body: `# ${id}`});
    cards.update(`${repo}/${id}`, {status: 'assigned', scope: '범위', board: 'p', role, rallyId: 'r', rallyTitle: '묶음',
      rallyRound: '1', rallyStep: 'implementation'}, {revision: 1, note: '발령'});
  };
  const work = (id, ...links) => {
    works.create({key: `r/${id}`, title: id, goal: 'g', scope: 's', acceptance: 'a', owner: 'p-감독', repoPath: home});
    links.forEach((execution, i) => works.change(`r/${id}`, 'link', {execution, phase: 'implementation', round: 1},
      {revision: i + 1, note: '연결'}));
  };
  const send = (role, taskId, extra = {}) => say({kind: 'send', role, by: 'p-감독', taskId, digest: `d-${taskId}`, bytes: 1, ...extra});
  const done = (role, taskId, extra = {}) => say({kind: 'done', role, taskId, result: 'ok', by: role, ...extra});
  // 과거 원문(순번 없는 옛 줄)도 섞는다.
  const past = value => appendStream(home, 'ledger.jsonl', {t: '2026-01-01T00:00:00.000Z', ...value});
  past({kind: 'send', role: '작업1', taskId: 'one', by: 'p-감독'}); past({kind: 'alert', role: 'x'});
  past({kind: 'handover', phase: 'transferred', from: 'z', to: 'y', taskIds: ['one'], handoverId: 'h0'});
  for (const [repo, id, role] of [['r', 'one', '작업1'], ['r', 'two', '작업2'], ['r', 'same', '작업3'], ['q', 'same', '작업4'],
    ['r', 'lone', '작업5']]) card(repo, id, role);
  work('w1', 'r/one', 'r/two'); work('w2', 'r/same'); work('w3'); work('w4', 'r/lone');
  send('작업1', 'one', {executionKey: 'r/one', workKey: 'r/w1'}); send('작업2', 'two');
  send('작업3', 'same'); send('작업3', 'r/same', {executionKey: 'r/same'}); send('작업4', 'same', {executionKey: 'q/same'});
  send('작업5', 'lone', {workKey: 'r/w-딴업무'});
  say({kind: 'send', role: '작업1', by: 'p-감독', message: '일반 우편', digest: 'plain', bytes: 1});
  for (const [taskId, executionKey] of [['one'], ['one', 'r/one'], ['same'], ['same', 'r/same'], ['same', 'q/same'], [undefined, 'r/two'],
    ['r/two'], ['none']]) say({kind: 'watch-ai-call', role: 'watch-ai', taskId, executionKey});
  say({kind: 'watch-cycle', by: 'watch'});
  done('작업1', 'one', {executionKey: 'r/one'}); done('작업1', 'one', {executionKey: 'r/one'}); done('작업3', 'same');
  say({kind: 'handover', phase: 'transferred', from: '작업2', to: '후임2', taskIds: ['r/two'], handoverId: 'h1'});
  say({kind: 'handover', phase: 'transferred', from: 'p-감독', to: 'p-후임감독', handoverId: 'h2'});
  done('후임2', 'two', {executionKey: 'r/two', result: 'failed'});
  return {home, works, say};
}
// 지금 시각에 따라 달라지는 칸 하나만 뺀다.
const plain = summaries => [...summaries].map(([key, {timing: {elapsedMs, ...timing}, ...rest}]) => [key, {...rest, timing}]);
// 옛 경로: 호출자가 원장 상태를 넘기는 길. 읽기 오류도 예전과 같은 자리에서 나게 접근할 때 읽는다.
// 단발 CLI(work list·show)의 길. 연결된 줄만 읽는 것은 여기서만 켠다.
const narrowWay = (home, works) => operationsFlowSummaries(home, works, {narrowLedger: true});
const oldWay = (home, works) => operationsFlowSummaries(home, works, {get ledgerState() { return readLedgerState(home); }});

test('운영 흐름: 연결된 줄만 읽은 결과가 원장 전체를 읽은 결과와 같다', () => {
  const {home, works} = flowFixture(), all = works.list();
  for (const list of [all, ...all.map(work => [work])]) {
    assert.deepEqual(plain(narrowWay(home, list)), plain(oldWay(home, list)));
  }
  const summaries = narrowWay(home, all);
  assert.equal(summaries.get('r/w1').timing.linkedWatchCalls, 3, '정식 주소·유일한 짧은 ID로 이어진 호출만 센다');
  assert.equal(summaries.get('r/w2').followup.state, 'unknown', '짧은 ID가 여러 저장소에 있으면 모름이다');
  assert.equal(summaries.get('r/w1').followup.executions.length, 2);
});

test('운영 흐름: 고른 줄의 순번·주소·순서가 전체 읽기와 같고 일반 우편·무관한 업무는 고르지 않는다', () => {
  const {home, works} = flowFixture(), cards = new CardStore(home).listSummaries();
  const keys = new Set(['r/one', 'r/two']), ids = new Set([...keys, 'one', 'two']);
  const expected = stateRows(readLedgerState(home)).filter(e => e.kind === 'handover'
    || ['send', 'done', 'watch-ai-call'].includes(e.kind) && (ids.has(e.executionKey) || ids.has(e.taskId)));
  const rows = readLinkedLedgerRows(home, [works.get('r/w1')], cards);
  assert.deepEqual(rows, expected);
  assert.ok(rows.some(e => e.ledgerRef.startsWith('ledger:legacy:')) && rows.some(e => e.ledgerRef.startsWith('ledger:new:')));
  assert.equal(readLinkedLedgerRows(home, [works.get('r/w3')], cards).every(e => e.kind === 'handover'), true);
});

const system = 'system/events.jsonl', legacy = 'ledger.jsonl';
// 이미 저장된 줄을 바꾸거나(값을 돌려주면) 뺀다(null). 정상 저장으로는 만들 수 없는 손상이다.
function rewrite(home, stream, find, change) {
  tamper(home, db => {
    db.exec('DROP TRIGGER events_no_update; DROP TRIGGER events_no_delete;');
    const rows = db.prepare('SELECT seq,payload FROM events WHERE stream=? ORDER BY seq').all(stream);
    const row = rows.find(item => find(JSON.parse(item.payload)));
    assert.ok(row, '바꿀 줄이 있다');
    const next = change(JSON.parse(row.payload));
    if (next === null) db.prepare('DELETE FROM events WHERE stream=? AND seq=?').run(stream, row.seq);
    else db.prepare('UPDATE events SET payload=? WHERE stream=? AND seq=?').run(JSON.stringify(next), stream, row.seq);
  });
}
const tasks = 'tasks/events.jsonl', mail = 'mail/events.jsonl';
const lastOrder = home => readLedgerState(home).ordered.at(-1)._ledgerOrder;
const add = (stream, make) => home => rawRow(home, stream, JSON.stringify(make(lastOrder(home) + 1, home)));
// 줄 하나만 봐서는 모르는 손상. 업무에 연결된 줄과 무관한 줄을 섞었다.
const brokenLinks = {
  '순번 빠짐': add('system/events.jsonl', next => ({kind: 'watch-cycle', _ledgerOrder: next + 5})),
  '순번 중복': add(tasks, next => ({kind: 'plan', _ledgerOrder: next - 1})),
  '영역 안 순번 역전': add('system/events.jsonl', () => ({kind: 'watch-cycle', _ledgerOrder: 1})),
  '다른 영역의 감시 줄': add(tasks, next => ({kind: 'watch-cycle', _ledgerOrder: next})),
  '무관한 우편의 우편 ID 없음': add(mail, next => ({kind: 'send', role: 'x', _ledgerOrder: next})),
  '무관한 우편의 우편 ID가 문자열이 아님': add(mail, next => ({kind: 'send', role: 'x', mailId: 3, _ledgerOrder: next})),
  '우편 ID 중복': add(mail, (next, home) => ({kind: 'send', role: 'x', _ledgerOrder: next,
    mailId: readLedgerState(home).ordered.find(e => e.kind === 'send').mailId})),
  '짝 없는 발령': add(mail, next => ({kind: 'send', role: 'x', taskId: 'z', mailId: 'm', dispatchId: 'm', _ledgerOrder: next})),
  '없는 완료 우편을 가리키는 무관한 완료': add(tasks, next => ({kind: 'done', role: 'x', taskId: 'z', completionMailId: 'm', _ledgerOrder: next})),
  '완료 없는 완료 우편': add(mail, next => ({kind: 'send', role: 'x', mailId: 'm', systemGenerated: 'task-completion', _ledgerOrder: next})),
  '발령 기록 빠짐': home => rewrite(home, tasks, e => e.kind === 'dispatch' && e.taskId === 'one', () => null),
  '발령 기록의 받는 역할이 다름': home => rewrite(home, tasks, e => e.kind === 'dispatch' && e.taskId === 'two', e => ({...e, role: 'x'})),
  '발령 기록에만 null 칸이 있음': home => rewrite(home, tasks, e => e.kind === 'dispatch' && e.taskId === 'two', e => ({...e, board: null})),
  '완료 우편 빠짐': home => rewrite(home, mail, e => e.completion === true, () => null),
  '완료 우편의 결과가 다름': home => rewrite(home, mail, e => e.completion === true, e => ({...e, result: 'failed'})),
  '완료 우편이 다른 우편에 답함': home => rewrite(home, mail, e => e.completion === true, (e) => ({...e, replyTo: 'none'})),
};
for (const [name, damageHome] of Object.entries(brokenLinks)) {
  test(`운영 흐름: 줄 사이의 연결이 깨진 원장도 예전처럼 모름으로 닫는다 — ${name}`, () => {
    const {home, works} = flowFixture(), all = works.list();
    damageHome(home);
    assert.throws(() => readLedgerState(home), /도메인 원장/);
    assert.throws(() => readLinkedLedgerRows(home, all, []), error => error.message === corruptLedger && error.status === 503);
    assert.deepEqual(plain(narrowWay(home, all)), plain(oldWay(home, all)));
    for (const work of workCommand(['list'], {}, {home})) assert.equal(work.followup.state, 'unknown', work.key);
    // show는 이어지는 머지 확인이 원장 전체를 따로 읽어 예전부터 오류로 멈춘다.
    assert.throws(() => workCommand(['show', 'r/w1'], {}, {home}), /도메인 원장/);
  });
}

test('운영 흐름: 대시보드 목록·상세와 화면 수집은 좁은 읽기를 쓰지 않고, 원장이 손상되면 같이 모름이 된다', () => {
  const {home, works} = flowFixture(), all = works.list();
  brokenLinks['순번 빠짐'](home);
  for (const row of operationsFlowIndex(home).works) assert.equal(row.followup.state, 'unknown', row.key);
  assert.equal(operationsFlowDetail(home, 'r/w1').followup.state, 'unknown');
  // null: 화면 수집이 이미 읽기에 실패했다는 뜻. 다시 읽지 않는다. 주지 않으면 전체를 읽는다.
  for (const given of [{ledgerState: null}, {ledgerState: null, narrowLedger: true}, {ledgerState: undefined}, {}]) {
    const {sources} = readOperationsFlowInputs(home, all, {cards: [], decisions: [], decisionError: null, ...given});
    assert.match(sources.error, /후속 근거 조회 실패/);
    assert.equal(sources.ledgerRows, null);
  }
});
test('운영 흐름: 정상 원장에서 ledgerState를 주지 않으면 전체 읽기를 쓴다', () => {
  const {home, works} = flowFixture(), inputs = readOperationsFlowInputs(home, works.list(), {ledgerState: undefined});
  assert.equal(inputs.sources.error, null);
  assert.ok(inputs.sources.ledgerState.ordered.length);
  assert.equal(inputs.sources.ledgerRows, null);
  // null이면 원장이 멀쩡해도 다시 읽지 않는다(화면 수집이 이미 실패를 알렸다).
  const failed = readOperationsFlowInputs(home, works.list(), {ledgerState: null}).sources;
  assert.match(failed.error, /후속 근거 조회 실패/);
  assert.equal(failed.ledgerState, null);
});

const damage = {
  '깨진 JSON': [system, '{"kind":"watch-cycle"'],
  '종류 없음': [system, '{"_ledgerOrder":9999}'],
  '빈 종류': [system, '{"kind":"","_ledgerOrder":9999}'],
  '종류가 문자열이 아님': [system, '{"kind":3,"_ledgerOrder":9999}'],
  '객체가 아님': ['mail/events.jsonl', '"text"'],
  'broken 표시': [system, '{"kind":"watch-cycle","broken":"x","_ledgerOrder":9999}'],
  '저장 순번 없음': ['tasks/events.jsonl', '{"kind":"plan"}'],
  '과거 원문의 깨진 JSON': [legacy, '{'],
  '과거 원문의 종류 없음': [legacy, '{"role":"x"}'],
  '과거 원문의 broken': [legacy, '{"kind":"send","broken":"x"}'],
};
for (const [name, [stream, payload]] of Object.entries(damage)) {
  test(`운영 흐름: 업무와 무관한 줄이라도 원장 손상은 예전처럼 거절한다 — ${name}`, () => {
    const {home, works} = flowFixture(), all = works.list();
    rawRow(home, stream, payload);
    assert.throws(() => readLinkedLedgerRows(home, all, []), error => error.message === corruptLedger && error.status === 503);
    const now = plain(narrowWay(home, all));
    assert.deepEqual(now, plain(oldWay(home, all)));
    assert.ok(now.every(([, value]) => value.followup.state === 'unknown'), '모름으로 보인다');
  });
}

test('운영 흐름: work list·show는 조회 캐시를 만들지도 열지도 않는다', () => {
  const {home} = flowFixture(), cache = path.join(home, '.cache', 'ledger-view-v2.sqlite');
  workCommand(['list'], {}, {home}); workCommand(['show', 'r/w1'], {}, {home});
  assert.equal(fs.existsSync(path.join(home, '.cache')), false);
  // 열면 실패하는 파일을 놓아도 결과가 나오고 파일은 그대로다.
  fs.mkdirSync(path.dirname(cache)); fs.writeFileSync(cache, 'not a database');
  assert.equal(workCommand(['list'], {}, {home}).length, 4);
  assert.equal(fs.readFileSync(cache, 'utf8'), 'not a database');
  assert.deepEqual(fs.readdirSync(path.dirname(cache)), ['ledger-view-v2.sqlite']);
});

// ── 전송: 첫 읽기와 전송 사이에 끼어든 줄 ──
const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const startOf = (role, pid = '11') => ({kind: 'start', role, session: `kadan-${role}`, panePid: pid, cmd: 'claude --model opus',
  roleProfile: 'worker'});
function sendFixture() {
  const home = newHome(), cards = new CardStore(home), works = new WorkStore(home);
  const say = entry => appendLedger(entry, home);
  for (const role of ['받는이', '보낸이', '후임']) say(startOf(role));
  works.create({key: 'r/w', title: 'w', goal: 'g', scope: 's', acceptance: 'a', owner: '받는이', repoPath: home});
  cards.create({repo: 'r', id: 'c', repoPath: home, body: '# c'});
  const question = new Mailbox(home, '보낸이').send({by: '받는이', message: '질문', expectReply: true}).mailId;
  return {home, cards, works, say, question};
}
// 준비 읽기 → gap → guardedSend. reuse가 거짓이면 준비값 없이 부른다(예전 경로 = 기준).
function sendWithGap(gap, {reuse, context = {}, atFloor = null}) {
  const f = sendFixture(), {home} = f;
  let reads = 0;
  const readEntries = () => { reads++; return readSendLedgerNarrow(home); };
  const snapshot = createSendSnapshot(home, {readEntries});
  if (reuse) { snapshot.entries; snapshot.cards; snapshot.works; }
  gap?.(f);
  const sent = [], floor = {name: 'tmux', alive: () => true, pid: () => '11',
    send: (_session, message) => { sent.push(message); atFloor?.(f); return {keyDelivery: 'sent'}; }};
  const extra = Object.keys(context).length ? {mailContext: {...context, replyTo: f.question}} : {mailContext: {workKey: 'r/w'}};
  let outcome;
  try {
    const entry = guardedSend({floor, session: 'kadan-받는이', role: '받는이', message: '본문', ...extra, busyMail: true,
      env: {KADAN_HOME: home, KADAN_ROLE: '보낸이'}, ...(reuse ? {snapshot} : {readEntries})});
    outcome = {sent: sent[0], mode: entry.instructions?.reason ?? null, final: entry.replyFinal ?? null};
  } catch (error) { outcome = {sent: sent[0] ?? null, code: error.code ?? null, delivery: error.delivery, message: error.message}; }
  const clean = JSON.parse(JSON.stringify(outcome).replaceAll(home, '<home>').replace(uuid, '<id>'));
  return {outcome: clean, reads};
}
const reply = {replyFinal: true};
const damagedRow = payload => f => rawRow(f.home, system, payload);
// 같은 내용의 다른 파일로 바꾼 뒤 그 파일에만 종료 기록을 더한다.
function swapDatabase(f) {
  const file = storagePath(f.home), copy = `${f.home}-copy`;
  fs.mkdirSync(copy);
  tamper(f.home, db => db.prepare('VACUUM INTO ?').run(path.join(copy, 'kadan.sqlite')));
  tamper(copy, db => db.exec('PRAGMA journal_mode=WAL'));
  writeStorageMarker(copy, 'sqlite');
  for (const tail of ['-wal', '-shm']) fs.rmSync(file + tail, {force: true});
  fs.renameSync(path.join(copy, 'kadan.sqlite'), file);
}

const harmless = {
  '아무것도 안 붙음': null,
  '감시 순회': f => f.say({kind: 'watch-cycle', by: 'watch'}),
  '감시 호출 기록': f => f.say({kind: 'watch-ai-call', role: 'watch-ai'}),
  '차례 반환이 쓴 업무 한 줄': f => f.works.change('r/w', 'update', {turnOwner: '받는이'}, {revision: 1, by: '보낸이', note: '차례'}),
  '카드 이력': f => f.cards.update('r/c', {}, {revision: 1, note: '메모'}),
  '새 업무': f => f.works.create({key: 'r/x', title: 'x', goal: 'g', scope: 's', acceptance: 'a', owner: '받는이', repoPath: f.home}),
  '감시 순회 1,000줄': f => bulk(f.home, 1000),
};
function bulk(home, count) {
  tamper(home, db => {
    const order = Math.max(...db.prepare(`SELECT json_extract(payload,'$._ledgerOrder') AS n FROM heads
      WHERE stream IN ('system/events.jsonl','mail/events.jsonl','tasks/events.jsonl')`).all().map(row => row.n));
    const seq = db.prepare('SELECT max(seq) AS s FROM events WHERE stream=?').get(system).s;
    const insert = db.prepare('INSERT INTO events(stream,seq,payload) VALUES(?,?,?)');
    db.exec('BEGIN');
    for (let i = 1; i <= count; i++) insert.run(system, seq + i, JSON.stringify({kind: 'watch-cycle', _ledgerOrder: order + i}));
    db.prepare('UPDATE heads SET seq=?,payload=(SELECT payload FROM events WHERE stream=? AND seq=?) WHERE stream=?')
      .run(seq + count, system, seq + count, system);
    db.exec('COMMIT');
  });
}
for (const [name, gap] of Object.entries(harmless)) {
  for (const [kind, context] of [['일반', {}], ['최종 답장', reply]]) {
    test(`전송(${kind}): 원장과 무관한 줄이 끼면 원장을 다시 읽지 않고 결과는 예전과 같다 — ${name}`, () => {
      const now = sendWithGap(gap, {reuse: true, context}), before = sendWithGap(gap, {reuse: false, context});
      assert.deepEqual(now.outcome, before.outcome);
      assert.ok(now.outcome.sent, '전달됐다');
      assert.equal(now.reads, 1);
    });
  }
}

// [끼우는 줄, 우편 종류, 기대하는 결과]. 결과를 직접 적어 두 경로가 함께 틀리는 것도 잡는다.
const related = {
  '받는 역할 재시작(다른 PID)': [f => f.say(startOf('받는이', '22')), {}, o => assert.equal(o.code, 'KADAN_PID_MISMATCH')],
  '받는 역할 종료': [f => f.say({kind: 'stop', role: '받는이', session: 'kadan-받는이'}), {}, o => assert.equal(o.code, 'KADAN_PID_MISSING')],
  '답장 받을 책임자 인계': [f => f.say({kind: 'handover', phase: 'transferred', from: '받는이', to: '후임', taskIds: [], handoverId: 'h'}),
    reply, o => assert.equal(o.code, 'KADAN_MAIL_RECIPIENT_CHANGED')],
  '질문 취소': [f => new Mailbox(f.home, '받는이').cancel(f.question, '받는이'), reply, o => assert.match(o.message, /취소된 우편/)],
  '질문 닫힘': [f => new Mailbox(f.home, '보낸이').resolve(f.question, '보낸이', '끝'), reply, o => assert.match(o.message, /답 없이 닫힘/)],
  '다른 최종 답장': [f => new Mailbox(f.home, '받는이').send({by: '보낸이', message: '답', replyTo: f.question, replyFinal: true}), reply,
    o => assert.match(o.message, /이미 최종 답변/)],
  '전문 지침이 든 다른 우편': [f => f.say({kind: 'send', role: '받는이', by: 'x', digest: 'd', bytes: 1, keyDelivery: 'sent',
    instructions: {mode: 'full', profile: 'conductor', templateDigest: 'x'}}), {}, o => assert.equal(o.mode, 'profile-changed')],
  '모르는 종류': [f => f.say({kind: 'brand-new'}), {}, o => assert.ok(o.sent)],
  '모르는 영역': [f => appendStream(f.home, 'brand-new/events.jsonl', {kind: 'watch-cycle'}), {}, o => assert.ok(o.sent)],
  '깨진 JSON': [damagedRow('{'), {}, o => assert.equal(o.sent, null)],
  '깨진 JSON(답장)': [damagedRow('{'), reply, o => assert.equal(o.message, '원장 손상: 우편 연결 확인 불가')],
  '과거 원문의 종류 없는 줄(답장)': [f => rawRow(f.home, legacy, '{"role":"x"}'), reply, o => assert.equal(o.sent, null)],
  '저장 순번이 건너뛴 줄': [damagedRow('{"kind":"watch-cycle","_ledgerOrder":9999}'), {}, o => assert.equal(o.sent, null)],
  '1,001줄': [f => bulk(f.home, 1001), {}, o => assert.ok(o.sent)],
  'DB 교체': [f => { swapDatabase(f); f.say({kind: 'stop', role: '받는이', session: 'kadan-받는이'}); }, {},
    o => assert.equal(o.code, 'KADAN_PID_MISSING')],
};
for (const [name, [gap, context, check]] of Object.entries(related)) {
  test(`전송: 관련됐거나 판정할 수 없는 줄이 끼면 전체를 다시 읽고 예전과 똑같이 반영한다 — ${name}`, () => {
    const now = sendWithGap(gap, {reuse: true, context}), before = sendWithGap(gap, {reuse: false, context});
    assert.deepEqual(now.outcome, before.outcome);
    check(now.outcome);
    assert.equal(now.reads, 2, '처음과 다시 읽기, 두 번뿐이다');
  });
}

test('최종 답장: 화면에 넣는 사이 질문이 취소되면 저장 직전에 다시 읽고 최종 답변으로 인정하지 않는다', () => {
  const atFloor = f => new Mailbox(f.home, '받는이').cancel(f.question, '받는이');
  const now = sendWithGap(null, {reuse: true, context: reply, atFloor}), before = sendWithGap(null, {reuse: false, context: reply, atFloor});
  assert.deepEqual(now.outcome, before.outcome);
  assert.match(now.outcome.message, /취소된 우편/);
  assert.equal(now.outcome.delivery, 'sent');
  assert.equal(now.reads, 2);
});

// 전송 길 조회가 버리는 과거 줄(감시 6종, 접히는 중복 완료)에 붙은 손상. 결과 배열만 봐서는 보이지 않는다.
const hiddenDamage = [...SEND_UNUSED_KINDS.map(kind => [kind, [{kind, broken: 'bad'}]]),
  ['중복 완료의 둘째 줄', [{kind: 'done', role: 'x', taskId: 'old', result: 'ok'},
    {kind: 'done', role: 'x', taskId: 'old', result: 'ok', broken: 'bad'}]]];
for (const [name, rows] of hiddenDamage) {
  test(`최종 답장·보관: 조회에서 빠지는 과거 줄의 손상도 거절한다 — ${name}`, () => {
    const hurt = f => { for (const row of rows) appendStream(f.home, legacy, row); };
    const now = sendWithGap(hurt, {reuse: true, context: reply}), before = sendWithGap(hurt, {reuse: false, context: reply});
    assert.deepEqual(now.outcome, before.outcome);
    assert.equal(now.outcome.sent, null, '창에 넣지 않았다');
    assert.match(now.outcome.message, /과거 원장 손상/);
    // 첫 읽기 전부터 손상돼 있던 경우와 읽은 뒤 붙은 경우.
    for (const early of [true, false]) {
      const f = sendFixture(), snapshot = createSendSnapshot(f.home);
      if (early) hurt(f);
      snapshot.entries;
      if (!early) hurt(f);
      assert.throws(() => new Mailbox(f.home, '받는이').send({by: '보낸이', message: '답', replyTo: f.question, replyFinal: true},
        {snapshot}), /과거 원장 손상/);
      assert.ok(!readLedgerState(f.home).ordered.some(e => e.replyFinal), '저장되지 않았다');
    }
  });
}

test('읽은 값 묶음: 새 줄이 없으면 업무 목록도 원장 배열도 훑지 않는다', () => {
  const f = sendFixture(), snapshot = createSendSnapshot(f.home);
  const refuse = () => { throw new Error('전체를 훑었다'); };
  for (const list of [snapshot.entries, snapshot.works]) {
    for (const method of ['map', 'some', 'filter', Symbol.iterator]) Object.defineProperty(list, method, {value: refuse});
  }
  assert.notEqual(snapshot.refresh(), null);
  f.say({kind: 'watch-cycle', by: 'watch'});
  assert.notEqual(snapshot.refresh(), null);
  assert.equal(hasLegacyCorrupt(snapshot.entries), false);
});
test('과거 손상 표지: 표지가 없는 배열은 배열 자체를 본다', () => {
  assert.equal(hasLegacyCorrupt([{kind: 'send'}]), false);
  assert.equal(hasLegacyCorrupt([{kind: 'send', broken: 'x'}]), true);
});

test('보관: 준비값을 받아도 그 뒤 붙은 줄을 확인하고, 관련된 줄이면 다시 계산한다', () => {
  const put = (gap, reuse) => {
    const f = sendFixture(), snapshot = createSendSnapshot(f.home);
    snapshot.entries; snapshot.cards; snapshot.works; gap(f);
    try {
      return new Mailbox(f.home, '받는이').send({by: '보낸이', message: '답', replyTo: f.question, replyFinal: true}, reuse ? {snapshot} : {}).status;
    } catch (error) { return error.message; }
  };
  for (const gap of [() => {}, f => f.say({kind: 'send-failed', role: '받는이'}),
    f => f.works.change('r/w', 'update', {turnOwner: 'x'}, {revision: 1, note: 'n'}),
    f => new Mailbox(f.home, '받는이').cancel(f.question, '받는이'),
    f => f.say({kind: 'handover', phase: 'transferred', from: '보낸이', to: '후임', taskIds: [], handoverId: 'h'}),
    f => rawRow(f.home, legacy, '{"role":"x"}')]) {
    assert.equal(put(gap, true), put(gap, false));
  }
  assert.match(put(f => new Mailbox(f.home, '받는이').cancel(f.question, '받는이'), true), /취소된 우편/);
  assert.match(put(f => rawRow(f.home, legacy, '{"role":"x"}'), true), /과거 원장 손상/);
});

test('읽은 값 묶음: 바뀐 업무만 새 값이 되고 카드 목록은 카드 줄이 붙었을 때만 다시 읽는다', () => {
  const f = sendFixture(), snapshot = createSendSnapshot(f.home);
  const [entries, cards] = [snapshot.entries, snapshot.cards]; snapshot.works;
  f.works.change('r/w', 'update', {progress: '새 진행'}, {revision: 1, note: 'n'});
  assert.notEqual(snapshot.refresh(), null);
  assert.equal(snapshot.entries, entries); assert.equal(snapshot.cards, cards);
  assert.deepEqual(snapshot.works, f.works.listLatest());
  f.cards.update('r/c', {}, {revision: 1, note: '메모'}); snapshot.refresh();
  assert.equal(snapshot.entries, entries);
  assert.deepEqual(snapshot.cards, f.cards.listSummaries());
  // 이번 용도에만 무시한 줄은 다음 확인이 다시 본다.
  f.say({kind: 'send-failed', role: '받는이'});
  assert.notEqual(snapshot.refresh({ignore: ['send-failed']}), null);
  assert.equal(snapshot.entries, entries);
  assert.equal(snapshot.refresh(), null);
  assert.equal(snapshot.entries.at(-1).kind, 'send-failed');
});

test('읽은 값 묶음: 그 사이 새로 생긴 업무와 카드도 반영한다', () => {
  const f = sendFixture(), snapshot = createSendSnapshot(f.home);
  snapshot.entries; snapshot.cards; snapshot.works;
  f.works.create({key: 'r/new', title: 'n', goal: 'g', scope: 's', acceptance: 'a', owner: '받는이', repoPath: f.home});
  f.cards.create({repo: 'r', id: 'new', repoPath: f.home, body: '# new'});
  assert.notEqual(snapshot.refresh(), null);
  assert.deepEqual(snapshot.works, f.works.listLatest());
  assert.deepEqual(snapshot.cards, f.cards.listSummaries());
});

test('새 줄 읽기: 번호가 비어 있으면(지워진 줄) 판정하지 않는다', () => {
  const f = sendFixture(), at = {identity: databaseIdentity(f.home), version: storageVersion(f.home)};
  for (let i = 0; i < 3; i++) f.say({kind: 'watch-cycle', by: 'watch'});
  assert.equal(eventsSince(f.home, at).rows.length, 3);
  tamper(f.home, db => { db.exec('DROP TRIGGER events_no_delete'); db.prepare('DELETE FROM events WHERE rowid=?').run(at.version + 1); });
  assert.equal(eventsSince(f.home, at), null);
});

test('차례 반환: 넘겨받은 원장 뒤에 인계가 붙으면 잠금 안에서 다시 읽고, 무관한 줄이면 읽지 않는다', () => {
  const claim = gap => {
    const f = sendFixture(), snapshot = createSendSnapshot(f.home);
    f.works.change('r/w', 'update', {turnOwner: '보낸이'}, {revision: 1, note: '맡김'});
    const plan = planTurnReturn(f.home, {sender: '보낸이', by: '보낸이', recipient: '받는이', workKey: 'r/w'},
      {readEntries: () => snapshot.entries});
    assert.ok(plan);
    const initial = snapshot.initial(() => snapshot.entries);
    gap(f);
    let reads = 0;
    const claimed = claimTurnReturn(f.home, plan, {initial, warn: () => {},
      readEntries: () => { reads++; return readSendLedgerNarrow(f.home); }});
    return {claimed: Boolean(claimed), reads, turnOwner: f.works.get('r/w').turnOwner};
  };
  assert.deepEqual(claim(f => f.say({kind: 'watch-cycle', by: 'watch'})), {claimed: true, reads: 0, turnOwner: '받는이'});
  assert.deepEqual(claim(f => f.say({kind: 'handover', phase: 'transferred', from: '받는이', to: '후임', taskIds: [], handoverId: 'h'})),
    {claimed: false, reads: 1, turnOwner: '보낸이'});
});
