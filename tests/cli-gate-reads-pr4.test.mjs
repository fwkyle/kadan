// Why: 머지 판정(merge-check·merge-gate·work show)과 autopilot note가 업무 하나를 보려고 원장 35만 줄과 모든 카드를 읽었다
// (TODO:KDN-TODO-769 PR 4). 읽는 양만 줄이고 판정은 그대로여야 한다. 그래서 언제나 옛 경로(loadCenter·readLedger 전체 읽기)를
// 기준으로 삼아 (1) 판정과 거절이 같은지 (2) 짧은 ID가 겹친 기록이 풀린 것으로 바뀌지 않는지 (3) 정말 덜 읽는지 본다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync, StatementSync} from 'node:sqlite';
import {appendStream, createDatabase, storagePath, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger, readLastAutopilotEvent, readLedger} from '../src/ledger.mjs';
import {CardStore} from '../src/card-store.mjs';
import {DecisionStore} from '../src/decisions.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {workCommand} from '../src/work-command.mjs';
import {judgeWork, latestPassReview, loadCenter, mergeCheck, reviewsFromCenter} from '../src/merge-check.mjs';
import {operationsFlowSummaries} from '../src/operations-flow.mjs';
import {mergeGate} from '../src/merge-gate.mjs';
import {DISMISSED_RESULT, appendDismissal} from '../src/review-dismissal.mjs';
import {POLICY_FILE, setRepoPolicy} from '../src/autopilot-repo-policy.mjs';
import {autopilotCommand} from '../src/commands/autopilot.mjs';
import {autopilotState} from '../src/autopilot.mjs';

const WORK = 'repo/w', OWNER = 'p-감독', GH = 'acme/app', KIND_INDEX = 'idx_events_system_kind';
const A = 'a'.repeat(40), B = 'b'.repeat(40);
const LEGACY = 'ledger.jsonl', SYSTEM = 'system/events.jsonl', MAIL = 'mail/events.jsonl', TASKS = 'tasks/events.jsonl';
const BODY = '# 검수\n\n## 지적\n- 1 | 중요 | src/x.mjs:10 | 호출 경로 없음 | 재현: 없음\n';
// 카드 생성·발령은 지금 시각이 적히므로, 직접 적는 시각은 늘 그 뒤가 되게 먼 미래에서 센다.
const at = seconds => new Date(Date.parse('2099-01-01T00:00:00.000Z') + seconds * 1000).toISOString();

function newHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-gate-reads-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  return home;
}
// 정상 저장이 막는 손상을 DB에 직접 넣는다.
function tamper(home, fn) {
  const db = new DatabaseSync(storagePath(home));
  try { db.exec('PRAGMA ignore_check_constraints=1; PRAGMA foreign_keys=OFF;'); return fn(db); } finally { db.close(); }
}
const dropIndexes = home => tamper(home, db =>
  db.exec(`DROP INDEX IF EXISTS idx_events_send_mail_id; DROP INDEX IF EXISTS ${KIND_INDEX};`));
function rawRow(home, stream, payload) {
  tamper(home, db => {
    const seq = (db.prepare('SELECT max(seq) AS s FROM events WHERE stream=?').get(stream).s ?? 0) + 1;
    db.prepare('INSERT INTO events(stream,seq,payload) VALUES(?,?,?)').run(stream, seq, payload);
  });
}
const lastOrder = home => tamper(home, db => db.prepare(
  "SELECT max(json_extract(payload,'$._ledgerOrder')) AS n FROM events WHERE stream IN (?,?,?)")
    .get(TASKS, MAIL, SYSTEM).n ?? 0);

// 업무 하나와, 그 업무와 무관한 카드·기록이 섞인 홈. 시각은 모두 at()으로 정해 순서를 직접 만든다.
function fixture() {
  const home = newHome(), store = new WorkStore(home), cards = new CardStore(home);
  let round = 0, clock = 0;
  const say = entry => appendLedger({t: at(++clock), by: OWNER, ...entry}, home);
  const start = (role, panePid) => say({kind: 'start', role, session: `kadan-${role}`, panePid});
  store.create({key: WORK, title: '업무', goal: '결과', scope: '범위', acceptance: '조건', owner: OWNER, repoPath: home});
  const link = (key, phase = 'review') => store.change(WORK, 'link', {execution: key, phase, round: String(++round)},
    {revision: store.get(WORK).revision, by: OWNER, note: '연결'});
  const send = (key, role, more = {}) =>
    say({kind: 'send', role, taskId: key, executionKey: key, digest: 'd', ...more});
  const open = (id, role, {repo = 'repo', deliver = true, linked = true, step = 'review'} = {}) => {
    const key = `${repo}/${id}`;
    cards.create({repo, id, repoPath: home, body: `# ${id}`});
    cards.update(key, {status: 'assigned', scope: '범위', board: 'p', role, rallyId: 'w', rallyTitle: '업무',
      rallyRound: '1', rallyStep: step}, {revision: 1, note: '발령'});
    if (linked) link(key, step);
    if (deliver) send(key, role);
    return key;
  };
  // 결과 등록 줄은 시각을 정해 직접 쓴다(card report는 지금 시각을 쓴다).
  const report = (key, outcome, sha) => {
    const file = path.join(home, `${key.replace('/', '-')}.md`), last = cards.get(key, {body: false}).history.at(-1);
    fs.writeFileSync(file, BODY);
    const time = at(++clock), sha256 = createHash('sha256').update(BODY).digest('hex');
    appendStream(home, `cards/${key}/events.jsonl`, {...last, revision: last.revision + 1, at: time, by: last.role,
      result: {path: file, sha256, bytes: Buffer.byteLength(BODY), outcome, reviewedSha: sha ?? null,
        reviewedShaSource: sha ? 'given' : null, at: time, by: last.role}});
    return key;
  };
  const review = (id, role, outcome, sha, more) => report(open(id, role, more), outcome, sha);
  const dismiss = (execution, role) => appendDismissal(home, {kind: 'review-dismiss',
    work: WORK, execution, role, sha: A,
    by: OWNER, note: '', id: 'raw00001', table: {path: '/tmp/t.md', sha256: 'a'.repeat(64)},
    findings: [{id: '1', at: 'src/x.mjs:10'}], at: at(++clock)});
  // 무관한 다른 저장소의 카드·우편·감시 기록.
  open('noise', 'q', {repo: 'other', linked: false});
  say({kind: 'plan', board: 'q', taskId: 'other/noise', executionKey: 'other/noise'});
  say({kind: 'watch-cycle', by: 'watch', roles: 3});
  for (const [role, pid] of [['rv-a', '1'], ['rv-b', '2']]) start(role, pid);
  const work = () => store.get(WORK);
  // 옛 경로: 원장·카드 전체를 읽은 재료로 같은 판정을 한다.
  const full = headSha => {
    const {center, entries} = loadCenter(home);
    return judgeWork({home, workKey: WORK, headSha, work: work(), center, generationRows: () => entries});
  };
  // 두 경로가 같은지 보고 결과 문자열을 낸다.
  const verdict = (head = A) => {
    const narrow = mergeCheck(WORK, {head}, {home});
    assert.deepEqual(narrow, full(head));
    const passed = reviewsFromCenter(loadCenter(home).center, work()).find(r => r.outcome === 'pass') ?? null;
    assert.deepEqual(latestPassReview(home, work()), passed);
    return narrow.result;
  };
  return {home, store, cards, say, start, link, send, open, report, review, dismiss, work, full, verdict};
}

// fn이 도는 동안 실행한 events 조회(문장·인자)와 읽은 카드 본문을 모은다.
function reads(t, fn) {
  const {prepare} = DatabaseSync.prototype, sqlOf = new WeakMap(), queries = [], bodies = [], prepared = [];
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql, ...rest) {
    const statement = prepare.call(this, sql, ...rest); sqlOf.set(statement, sql); prepared.push(sql);
    return statement;
  });
  for (const name of ['get', 'all', 'iterate']) {
    const original = StatementSync.prototype[name];
    t.mock.method(StatementSync.prototype, name, function (...args) {
      const sql = sqlOf.get(this) ?? '';
      if (/^\s*SELECT\b/.test(sql) && /\bFROM events\b/.test(sql)) queries.push({sql, args});
      return original.apply(this, args);
    });
  }
  const readFile = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...rest) => {
    if (String(file).endsWith('card.md')) bodies.push(String(file));
    return readFile(file, ...rest);
  });
  let value;
  try { value = fn(); } finally { t.mock.restoreAll(); }
  // 원장 영역 하나를 처음부터 끝까지 훑는 문장. 행 하나(seq=?)나 종류 색인으로 찾는 문장은 세지 않는다.
  const scans = stream => queries.filter(({sql, args}) => args[0] === stream
    && /WHERE stream=\? ORDER BY seq$/.test(sql.trim())).length;
  const streams = prefix => queries.flatMap(q => q.args)
    .filter(arg => typeof arg === 'string' && arg.startsWith(prefix));
  return {value, queries, bodies, prepared, scans, streams};
}
const ONE_READ = [1, 1, 1, 1], NO_READ = [0, 0, 0, 0];
const ledgerScans = seen => [LEGACY, TASKS, MAIL, SYSTEM].map(seen.scans);
const planOf = (home, {sql, args}) => tamper(home, db =>
  db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(row => row.detail))
    .filter(line => /\b(SEARCH|SCAN) events\b/.test(line));

// ── merge-check · latestPassReview ──
test('merge-check: 모든 판정이 전체 읽기와 같다', () => {
  const none = fixture();
  assert.equal(none.verdict(), '검수 pass 없음');
  none.open('r1', 'rv-a');
  assert.equal(none.verdict(), '검수 pass 없음');
  none.review('r2', 'rv-a', 'pass');
  assert.equal(none.verdict(), '검수 SHA 없음');
  none.review('r3', 'rv-a', 'pass', A);
  assert.equal(none.verdict(), '같음');
  assert.equal(none.verdict(B), '다름');
  none.review('r4', 'rv-b', 'changes', A);
  assert.equal(none.verdict(), '같은 커밋 검수 changes');
  const two = fixture();
  two.review('r1', 'rv-a', 'pass', `abc1234${'1'.repeat(33)}`);
  two.review('r2', 'rv-a', 'pass', `abc1234${'2'.repeat(33)}`);
  assert.equal(two.verdict('abc1234'), '모호');
});

test('merge-check: 다시 발령돼 낡은 결과, 완료·인계 기록이 있는 검수도 전체 읽기와 같다', () => {
  const f = fixture(), key = f.review('r1', 'rv-a', 'pass', A);
  f.say({kind: 'done', role: 'rv-a', taskId: 'r1', executionKey: key, result: 'ok'});
  assert.equal(f.verdict(), '같음');
  // 짧은 ID로만 적힌 재발령도 그 카드의 것이다(겹치는 카드가 없으므로 풀린다).
  f.say({kind: 'send', role: 'rv-a', taskId: 'r1', digest: 'again'});
  assert.equal(f.verdict(), '검수 pass 없음');
  const g = fixture(), old = g.review('r1', 'rv-a', 'changes', A);
  g.say({kind: 'handover', phase: 'transferred', from: 'rv-a', to: 'rv-b',
    taskIds: ['r1'], handoverId: 'h1', t: at(1e9)});
  g.review('r2', 'rv-b', 'pass', A);
  assert.equal(g.verdict(), '같은 커밋 검수 changes', '인계로 같은 역할이 돼도 다른 담당이 등록한 changes는 덮지 못한다');
  const {review} = mergeCheck(WORK, {head: A}, {home: g.home});
  assert.deepEqual([review.key, review.role, review.reportedRole], [old, 'rv-b', 'rv-a'], '인계 기록을 읽었다');
});

test('merge-check: 기각 길과 세대 경계도 전체 읽기와 같다', () => {
  // 같은 세대에서 두 번 changes를 낸 검수자의 지적을 기각한 기본 장면. between은 두 changes 사이에 낀 기록이다.
  const scene = between => {
    const f = fixture();
    f.review('r1', 'rv-a', 'pass', A);
    f.review('r2', 'rv-b', 'changes', A);
    between(f);
    f.dismiss(f.review('r3', 'rv-b', 'changes', A), 'rv-b');
    return f.verdict();
  };
  assert.equal(scene(() => {}), DISMISSED_RESULT);
  assert.equal(scene(f => f.start('rv-b', '2')), DISMISSED_RESULT, '같은 프로세스 재기록은 경계가 아니다');
  assert.equal(scene(f => f.start('rv-b', '9')), '같은 커밋 검수 changes', '새 프로세스는 새 세대다');
  assert.equal(scene(f => { f.say({kind: 'stop', role: 'rv-b', session: 'kadan-rv-b'}); f.start('rv-b', '2'); }),
    '같은 커밋 검수 changes', '종료 뒤 같은 PID로 다시 시작해도 새 세대다');
  assert.equal(scene(f => f.say({kind: 'start', role: 'rv-b', session: 'kadan-rv-b', t: '시각 아님'})), '같은 커밋 검수 changes');
});

test('merge-check: 과거 원문의 발령·시작 기록도 전체 읽기와 같게 본다', () => {
  const f = fixture(), key = f.review('r1', 'rv-a', 'pass', A);
  for (const row of [
    {kind: 'start', role: 'rv-a', session: 'kadan-rv-a', panePid: '0', t: at(0)}, null, {t: at(0), note: '종류 없음'},
    {kind: 'send', role: 'rv-a', taskId: 'r1', by: OWNER, t: at(0)},
  ]) appendStream(f.home, LEGACY, row);
  assert.equal(f.verdict(), '같음');
  // 다른 역할에게 간 더 늦은 발령(같은 역할이면 뒤에 이어 읽는 새 영역의 발령이 덮는다).
  appendStream(f.home, LEGACY, {kind: 'send', role: 'rv-old', taskId: key, by: OWNER, t: at(1e8)});
  assert.equal(f.verdict(), '검수 pass 없음');
});

test('merge-check: 다른 저장소의 같은 짧은 ID는 업무에 연결되지 않았어도 모호함으로 남는다', () => {
  const again = f => f.say({kind: 'send', role: 'rv-a', taskId: 'same', digest: 'again'}); // 짧은 ID만 적힌 재발령
  const f = fixture();
  f.review('same', 'rv-a', 'pass', A);
  f.cards.create({repo: 'other', id: 'same', repoPath: f.home, body: '# 남의 카드'});
  again(f);
  assert.equal(f.verdict(), '같음', '어느 카드의 발령인지 모르므로 이 결과를 낡았다고 하지 않는다');
  // 겹치는 카드가 없으면 같은 줄이 이 카드의 재발령이라 결과가 낡는다: 주소표를 빠뜨리면 위도 이렇게 뒤집힌다.
  const alone = fixture();
  alone.review('same', 'rv-a', 'pass', A);
  again(alone);
  assert.equal(alone.verdict(), '검수 pass 없음');
});

test('카드 주소 목록은 전체 목록의 주소와 같고 업무·결정 스트림을 섞지 않는다', () => {
  const f = fixture();
  f.open('r1', 'rv-a');
  assert.deepEqual(f.cards.listAddresses(), f.cards.list().map(({key, id}) => ({key, id})));
  assert.deepEqual(new CardStore(path.join(f.home, 'none')).listAddresses(), []);
});

const NOT_ADDRESS = /^카드 주소는 저장소\/카드ID$/;
for (const [name, key] of [['세 칸', 'x/sub/same'], ['빈 저장소', '/same'], ['한 칸', 'same'], ['쓸 수 없는 글자', 'x/sa me']]) {
  test(`카드 주소 모양이 잘못된 스트림은 전체 목록과 똑같이 거절한다 — ${name}`, () => {
    const f = fixture();
    f.review('same', 'rv-a', 'pass', A);
    f.say({kind: 'send', role: 'rv-a', taskId: 'same', digest: 'again'});
    assert.equal(f.verdict(), '검수 pass 없음');
    appendStream(f.home, `cards/${key}/events.jsonl`, {key, id: 'same', revision: 1});
    for (const run of [() => f.cards.list(), () => f.cards.listAddresses(),
      () => mergeCheck(WORK, {head: A}, {home: f.home}),
      () => latestPassReview(f.home, f.work()), () => gate(f)]) {
      assert.throws(run, error => NOT_ADDRESS.test(error.message));
    }
  });
}

// 저장소 칸조차 없는 이름. 예전 GLOB('cards/*/events.jsonl')은 이 줄을 건너뛰어 전체 목록과 답이 달랐다(TODO:KDN-TODO-840).
test('카드 주소 목록은 cards/events.jsonl도 전체 목록과 똑같이 거절하고, 이름이 비슷한 다른 영역은 섞지 않는다', () => {
  const f = fixture();
  f.open('r1', 'rv-a');
  const expected = f.cards.listAddresses();
  for (const stream of ['cardsx/a/b/events.jsonl', 'cards0/a/events.jsonl', 'cards/repo/r1/briefs.jsonl']) {
    appendStream(f.home, stream, {key: 'repo/r1', revision: 1});
  }
  assert.deepEqual(f.cards.listAddresses(), expected);
  assert.deepEqual(f.cards.list().map(({key, id}) => ({key, id})), expected);
  appendStream(f.home, 'cards/events.jsonl', {key: '', id: '', revision: 1});
  for (const run of [() => f.cards.list(), () => f.cards.listAddresses()]) {
    assert.throws(run, error => NOT_ADDRESS.test(error.message));
  }
});

test('카드 주소 목록은 heads의 기본키 색인만 읽는다', t => {
  const f = fixture(), seen = reads(t, () => f.cards.listAddresses());
  const sql = seen.prepared.filter(text => /\bFROM heads\b/.test(text));
  assert.equal(sql.length, 1);
  assert.deepEqual(tamper(f.home, db => db.prepare(`EXPLAIN QUERY PLAN ${sql[0]}`).all().map(row => row.detail)),
    ['SEARCH heads USING COVERING INDEX sqlite_autoindex_heads_1 (stream>? AND stream<?)']);
  assert.equal(seen.queries.length, 0);
});

// 주소 칸이 문자열이 아닌 줄. 순번·종류·짝 검사는 통과하므로 주소 해석이 거절해야 한다.
const badAddresses = {
  number: {kind: 'plan', board: 'q', taskId: 42},
  'bad-execution': {kind: 'plan', board: 'q', taskId: 'unrelated', executionKey: 42},
  'bad-done': {kind: 'done', role: 'q', taskId: 42, result: 'ok'},
  'bad-send': {kind: 'send', role: 'q', taskId: 'unrelated', executionKey: 42, digest: 'd'},
  '다른 종류의 줄': {kind: 'watch-cycle', by: 'watch', taskId: 42},
};
for (const [name, entry] of Object.entries(badAddresses)) {
  test(`merge-check·merge-gate: 무관한 줄의 주소가 문자열이 아니면 전체 읽기와 같은 문구로 거절한다 — ${name}`, () => {
    const f = fixture();
    f.review('r1', 'rv-a', 'pass', A);
    f.say({kind: 'plan', board: 'q', taskId: 'unrelated'});
    assert.equal(f.verdict(), '같음');
    f.say(entry);
    let message;
    try { loadCenter(f.home); } catch (error) { message = error.message; }
    assert.match(message, /includes is not a function/);
    const same = error => error.message === message && error.exitCode === undefined;
    assert.throws(() => mergeCheck(WORK, {head: A}, {home: f.home}), same);
    assert.throws(() => latestPassReview(f.home, f.work()), same);
    assert.throws(() => gate(f), same);
  });
}

test('merge-check·work show: 연결된 카드의 이력만 읽고 card.md는 읽지 않는다', t => {
  const f = fixture(), key = f.review('r1', 'rv-a', 'pass', A);
  f.open('r2', 'rv-a', {linked: false});
  for (const run of [() => mergeCheck(WORK, {head: A}, {home: f.home}), () => latestPassReview(f.home, f.work())]) {
    const seen = reads(t, run);
    assert.deepEqual(seen.streams('cards/'), [`cards/${key}/events.jsonl`]);
    assert.deepEqual(seen.bodies, []);
    assert.deepEqual(ledgerScans(seen), ONE_READ);
  }
  const shown = reads(t, () => workCommand(['show', WORK], {}, {home: f.home}));
  assert.equal(shown.value.latestPassReviewSha.key, key);
  assert.deepEqual([...new Set(shown.streams('cards/'))], [`cards/${key}/events.jsonl`]);
  assert.deepEqual(shown.bodies, []);
});

test('merge-check: start·stop은 기각 길이 열릴 때만 종류 색인으로 읽는다', t => {
  const f = fixture(), kinds = seen => seen.queries.filter(q => q.args.includes('start'));
  f.review('r1', 'rv-a', 'pass', A);
  assert.equal(kinds(reads(t, () => mergeCheck(WORK, {head: A}, {home: f.home}))).length, 0);
  f.review('r2', 'rv-b', 'changes', A);
  const found = kinds(reads(t, () => mergeCheck(WORK, {head: A}, {home: f.home})));
  assert.ok(found.length > 0);
  for (const query of found) for (const line of planOf(f.home, query)) {
    assert.match(line, new RegExp(`^SEARCH events USING INDEX ${KIND_INDEX} `));
  }
});

test('merge-check: 중앙에 없는 실행 키는 건너뛰고, 연결된 카드의 이력 손상은 거절하고, 무관한 카드의 손상에는 멈추지 않는다', () => {
  const f = fixture(), key = f.review('r1', 'rv-a', 'pass', A);
  const work = {...f.work(), executions: [...f.work().executions, {key: 'repo/none', phase: 'review', round: 9}]};
  assert.equal(mergeCheck(WORK, {head: A}, {home: f.home, readWork: () => work}).result, '같음');
  assert.equal(latestPassReview(f.home, work).key, key);
  const breakCard = target => tamper(f.home, db => {
    db.exec('DROP TRIGGER IF EXISTS events_no_update');
    db.prepare("UPDATE events SET payload=json_set(payload,'$.revision',9) WHERE stream=? AND seq=1")
      .run(`cards/${target}/events.jsonl`);
  });
  breakCard('other/noise');
  assert.throws(() => loadCenter(f.home), /카드 이력 손상/);
  assert.equal(mergeCheck(WORK, {head: A}, {home: f.home}).result, '같음');
  breakCard(key);
  assert.throws(() => mergeCheck(WORK, {head: A}, {home: f.home}), /카드 이력 손상/);
});

const damages = {
  '순번 빠짐': home => rawRow(home, SYSTEM, JSON.stringify({kind: 'alert', _ledgerOrder: lastOrder(home) + 2})),
  '영역과 다른 종류': home => rawRow(home, SYSTEM, JSON.stringify({kind: 'done', _ledgerOrder: lastOrder(home) + 1})),
  '우편 ID 중복': home => {
    appendLedger({kind: 'send', role: 'q', by: 'q2', mailId: 'twice', transport: 'mailbox'}, home);
    rawRow(home, MAIL, JSON.stringify({kind: 'send', role: 'q', by: 'q2', mailId: 'twice', transport: 'mailbox',
      _ledgerOrder: lastOrder(home) + 1}));
  },
  '짝 없는 발령': home => rawRow(home, TASKS, JSON.stringify({kind: 'dispatch', role: 'q', taskId: 'noise',
    mailId: 'm', dispatchId: 'm',
    _ledgerOrder: lastOrder(home) + 1})),
  '완료 없는 완료 우편': home => rawRow(home, MAIL, JSON.stringify({kind: 'send', role: 'q', by: 'q2',
    mailId: 'm', transport: 'mailbox',
    systemGenerated: 'task-completion', _ledgerOrder: lastOrder(home) + 1})),
  '과거 원문의 깨진 줄': home => appendStream(home, LEGACY, {broken: true, raw: '{'}),
};
for (const [name, damage] of Object.entries(damages)) {
  test(`merge-check·merge-gate: 무관한 원장 손상도 전체 읽기와 같은 문구로 거절한다 — ${name}`, () => {
    const f = fixture();
    f.review('r1', 'rv-a', 'pass', A);
    damage(f.home);
    let message;
    try { loadCenter(f.home); } catch (error) { message = error.message; }
    assert.ok(message, '전체 읽기가 거절하는 손상이어야 한다');
    const same = error => error.message === message;
    assert.throws(() => mergeCheck(WORK, {head: A}, {home: f.home}), same);
    assert.throws(() => latestPassReview(f.home, f.work()), same);
    assert.throws(() => gate(f), same);
  });
}

// ── work show ──
const show = f => workCommand(['show', WORK], {}, {home: f.home});
// 바꾸기 전 계산: 후속 상태와 최근 통과 검수가 원장을 따로 훑는다.
function twoScans(f) {
  const work = f.work(), summary = operationsFlowSummaries(f.home, [work], {narrowLedger: true}).get(WORK);
  return {...work, ...summary, latestPassReviewSha: latestPassReview(f.home, work)};
}
// 찍히는 글자 그대로 견준다. 지금 시각으로 세는 elapsedMs 한 칸만 0으로 맞추고, 거절이면 그 문구를 견준다.
function printed(run) {
  let shown;
  try { shown = run(); } catch (error) { return `거절: ${error.message}`; }
  return JSON.stringify({...shown, timing: {...shown.timing, elapsedMs: 0}});
}
const done = (f, taskId, role = 'rv-a', more = {}) => f.say({kind: 'done', role, taskId, result: 'ok', ...more});
const passed = f => done(f, f.review('r1', 'rv-a', 'pass', A));
const handover = more => ({kind: 'handover', phase: 'transferred', handoverId: 'h1', ...more});
// 이름: [기록 만들기, 최근 통과 검수의 실행, 후속 상태, 지금 책임 감독]
const shownWorks = {
  '실행 없음': [() => {}, null, 'unspecified', OWNER],
  '검수 없음': [f => done(f, f.open('i1', 'wk', {step: 'implementation'}), 'wk'), null, 'review', OWNER],
  '통과한 검수': [passed, 'repo/r1', 'confirm', OWNER],
  '다시 발령해 낡은 통과': [f => { passed(f); f.send('repo/r1', 'rv-a'); }, null, 'unspecified', OWNER],
  '통과 뒤의 changes': [f => { passed(f); done(f, f.review('r2', 'rv-b', 'changes', A), 'rv-b'); },
    'repo/r1', 'fix', OWNER],
  '짧은 ID로 적힌 완료·감시 호출': [f => {
    f.review('r1', 'rv-a', 'pass', A); done(f, 'r1');
    f.say({kind: 'watch-ai-call', role: 'watch-ai', taskId: 'r1'});
  }, 'repo/r1', 'confirm', OWNER],
  '다른 저장소에도 있는 짧은 ID': [f => {
    passed(f); f.cards.create({repo: 'other', id: 'r1', repoPath: f.home, body: '# 남의 카드'});
    f.say({kind: 'send', role: 'rv-a', taskId: 'r1', digest: 'again'});
  }, 'repo/r1', 'unknown', OWNER],
  '책임 감독 인계': [f => { passed(f); f.say(handover({from: OWNER, to: 'p-후임'})); }, 'repo/r1', 'confirm', 'p-후임'],
  '검수 실행 인계': [f => {
    f.review('r1', 'rv-a', 'pass', A); f.say(handover({from: 'rv-a', to: 'rv-b', taskIds: ['r1']}));
    done(f, 'repo/r1', 'rv-b');
  }, 'repo/r1', 'confirm', OWNER],
  '과거 원문의 발령·완료·감시 호출·인계': [f => {
    // 맡긴 검수의 담당은 바꿀 수 없으므로(KDN-TODO-1145) 담당을 정한 뒤에 발령·완료 기록을 심는다.
    const key = f.open('r1', 'rv-a', {deliver: false});
    for (const row of [{kind: 'send', role: 'rv-a', taskId: 'r1', by: OWNER},
      {kind: 'done', role: 'rv-a', taskId: 'r1', result: 'ok', by: 'rv-a'},
      {kind: 'watch-ai-call', role: 'watch-ai', taskId: 'repo/r1'},
      handover({from: OWNER, to: 'p-후임'})]) appendStream(f.home, LEGACY, {t: at(0), ...row});
    f.report(key, 'pass', A);
  }, 'repo/r1', 'confirm', 'p-후임'],
  '과거 원문의 더 늦은 발령': [f => {
    passed(f); appendStream(f.home, LEGACY, {kind: 'send', role: 'rv-old', taskId: 'repo/r1', by: OWNER, t: at(1e8)});
  }, null, 'unspecified', OWNER],
  // other/r1의 발령은 후속 상태만 고르는 줄이다. 검수 쪽에 섞이면 짧은 ID r1이 모호해져 통과한 검수가 사라진다.
  '카드 없는 실행과 짧은 ID가 같은 검수의 인계': [f => {
    f.open('r1', 'rv-a'); done(f, 'repo/r1'); f.report('repo/r1', 'pass', A);
    const {history, ...work} = f.work(), card = f.cards.get('repo/r1', {body: false}).history.at(-1);
    // work link는 카드 없는 실행을 거절하므로 업무 줄을 직접 쓴다.
    appendStream(f.home, `works/${WORK}/events.jsonl`, {...work, revision: work.revision + 1, action: 'link',
      executions: [...work.executions, {key: 'other/r1', phase: 'review', round: 1}]});
    appendStream(f.home, 'cards/repo/r1/events.jsonl', {...card, revision: card.revision + 1, status: 'cancelled'});
    f.send('other/r1', 'x');
    f.say(handover({from: 'rv-a', to: 'rv-b', taskIds: ['r1']}));
    done(f, 'repo/r1');
  }, 'repo/r1', 'unknown', OWNER],
};
for (const [name, [build, pass, state, owner]] of Object.entries(shownWorks)) {
  test(`work show: 원장을 한 번만 훑고 따로 읽던 때와 글자까지 같은 JSON을 낸다 — ${name}`, t => {
    const f = fixture();
    build(f);
    const seen = reads(t, () => show(f)), shown = seen.value;
    assert.deepEqual([shown.latestPassReviewSha?.key ?? null, shown.followup.state, shown.effectiveOwner],
      [pass, state, owner]);
    assert.equal(printed(() => shown), printed(() => twoScans(f)));
    assert.deepEqual(ledgerScans(reads(t, () => twoScans(f))), [2, 2, 2, 2], '따로 읽으면 두 번 훑는다');
    assert.deepEqual(ledgerScans(seen), ONE_READ);
  });
}

// 후속 상태만 못 읽는 손상. 후속 상태는 모름으로 닫고 최근 통과 검수는 그대로 나온다.
const followupDamages = {
  '과거 원문의 종류 없는 줄': home => appendStream(home, LEGACY, {t: at(0), note: '종류 없음'}),
  '과거 원문의 null 줄': home => appendStream(home, LEGACY, null),
  '무관한 카드의 현재값': home => tamper(home, db => db.prepare(
    "UPDATE heads SET payload=json_set(payload,'$.revision',99) WHERE stream='cards/other/noise/events.jsonl'").run()),
};
for (const [name, damage] of Object.entries(followupDamages)) {
  test(`work show: 후속 상태만 모름이 되는 손상도 따로 읽던 때와 같은 JSON을 낸다 — ${name}`, t => {
    const f = fixture();
    passed(f);
    damage(f.home);
    const seen = reads(t, () => show(f)), shown = seen.value;
    assert.deepEqual([shown.latestPassReviewSha.key, shown.followup.state], ['repo/r1', 'unknown']);
    assert.equal(printed(() => shown), printed(() => twoScans(f)));
    assert.deepEqual(ledgerScans(seen), ONE_READ);
  });
}
const showRefusals = [
  ...Object.entries(damages).map(([name, damage]) => [name, f => damage(f.home)]),
  ...Object.entries(badAddresses).map(([name, entry]) => [`무관한 줄의 주소 ${name}`, f => f.say(entry)]),
  ['연결된 완료의 실행 주소가 숫자', f => done(f, 'r1', 'rv-a', {executionKey: 42})],
  ['깨진 JSON', f => { dropIndexes(f.home); rawRow(f.home, SYSTEM, '{"kind":"watch-cycle"'); }],
  ['카드 주소 모양', f => appendStream(f.home, 'cards/x/sub/r1/events.jsonl', {key: 'x/sub/r1', id: 'r1', revision: 1})],
];
for (const [name, damage] of showRefusals) {
  test(`work show: 최근 통과 검수를 못 읽는 손상은 따로 읽던 때와 같은 문구로 거절한다 — ${name}`, () => {
    const f = fixture();
    passed(f);
    damage(f);
    const now = printed(() => show(f));
    assert.match(now, /^거절: /);
    assert.equal(now, printed(() => twoScans(f)));
  });
}

// 검수 쪽을 먼저 계산하므로 문구는 따로 읽던 때와 다를 수 있다. 거절하는 것은 같다.
test('work show: 연결된 감시 호출의 실행 주소가 숫자여도 따로 읽던 때처럼 거절한다', () => {
  const f = fixture();
  passed(f);
  f.say({kind: 'watch-ai-call', role: 'watch-ai', taskId: 'r1', executionKey: 42});
  assert.match(printed(() => show(f)), /^거절: /);
  assert.match(printed(() => twoScans(f)), /^거절: /);
});

test('work show: 읽는 사이에 다른 연결이 쓴 기록은 두 값 어느 쪽에도 섞이지 않고 다음 조회에 함께 보인다', t => {
  // 과거 원문의 이 한 줄이 두 값을 모두 바꾼다: 통과가 낡고, 후속 상태는 확인 대기에서 발령 뒤로 돌아간다.
  const late = JSON.stringify({kind: 'send', role: 'rv-old', taskId: 'repo/r1', by: OWNER, t: at(1e8)});
  // 업무를 읽은 바로 뒤, 그리고 후속 상태의 마지막 읽기(결정) 바로 뒤에 끼어든다.
  for (const [target, name] of [[WorkStore.prototype, 'get'], [DecisionStore.prototype, 'readList']]) {
    const f = fixture(), original = target[name];
    const values = () => { const s = show(f); return [s.latestPassReviewSha?.key ?? null, s.followup.state]; };
    passed(f);
    let calls = 0;
    t.mock.method(target, name, function (...args) {
      const value = original.apply(this, args);
      if (++calls === 1) rawRow(f.home, LEGACY, late);
      return value;
    });
    const during = values();
    t.mock.restoreAll();
    assert.deepEqual([calls, during], [1, ['repo/r1', 'confirm']], name);
    assert.deepEqual(values(), [null, 'unspecified'], name);
  }
});

// ── merge-gate ──
const gateInput = (over = {}) => JSON.stringify({
  pr: {url: `https://github.com/${GH}/pull/7`, number: 7, state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN', headRefOid: A, baseRefName: 'main', changedFiles: 1, ...over},
  files: [{filename: 'src/a.mjs', status: 'modified'}],
    requiredChecks: [{name: 'ci', state: 'SUCCESS', bucket: 'pass'}],
  repo: {mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: true}});
function gate(f, over, deps = {}, nightMerge = '허용') {
  setRepoPolicy(f.home, {repo: GH, deployBranch: '없음', nightMerge,
    mergeGate: 'strict', by: 't', record: () => {}});
  return mergeGate(WORK, gateInput(over),
    {home: f.home, by: '슈퍼', deps: {origin: () => GH, record: () => {}, ...deps}});
}
const autopilot = (phase, more = {}) =>
  ({kind: 'autopilot', phase, by: '사람', text: '위임', to: [], delivered: [], ...more});

test('merge-gate: 업무·원장을 한 번만 읽고 무관한 카드는 읽지 않는다', t => {
  const f = fixture(), key = f.review('r1', 'rv-a', 'pass', A);
  f.say(autopilot('on'));
  const seen = reads(t, () => gate(f));
  assert.equal(seen.value.verdict, 'pass', seen.value.reasons.join(' | '));
  assert.equal(seen.value.autopilotOn, true);
  const last = seen.queries.filter(({args}) => args.includes('autopilot'));
  assert.equal(last.length, 1, 'Autopilot은 마지막 한 건만 따로 본다');
  assert.match(planOf(f.home, last[0]).join(), new RegExp(`^SEARCH events USING INDEX ${KIND_INDEX} `));
  assert.deepEqual(seen.streams(`works/${WORK}/events.jsonl`), [`works/${WORK}/events.jsonl`]);
  assert.deepEqual(ledgerScans(seen), ONE_READ);
  assert.deepEqual(seen.streams('cards/'), [`cards/${key}/events.jsonl`]);
  assert.deepEqual(seen.bodies, []);
});

test('merge-gate: 검수를 대조한 뒤 바뀐 Autopilot을 정책에 반영한다(off-during·on-during)', () => {
  const on = autopilot('on', {allow: [GH]});
  const scene = (first, during) => {
    const f = fixture(), records = [];
    f.review('r1', 'rv-a', 'pass', A);
    first.forEach(f.say);
    // origin 확인은 검수 대조(5번) 뒤, 정책 적용(7번) 앞이다.
    const result = gate(f, {}, {origin: () => { during.forEach(f.say); return GH; },
      record: entry => records.push(entry)}, '금지');
    return [result.verdict, result.autopilotOn, result.allowApplied, records.length];
  };
  const allowed = ['pass', true, 'night-merge-forbidden', 1], refused = ['reject', false, null, 0];
  assert.deepEqual(scene([on], []), allowed);
  assert.deepEqual(scene([on, autopilot('off')], []), refused);
  assert.deepEqual(scene([on], [autopilot('off')]), refused, '그사이 끈 Autopilot의 허용을 쓰지 않는다');
  assert.deepEqual(scene([on, autopilot('off')], [on]), allowed);
});

test('merge-gate: 검수 대조 전에 연결된 changes를 빠뜨리지 않는다(linked-during)', t => {
  const f = fixture(), readFile = fs.readFileSync;
  f.review('r1', 'rv-a', 'pass', A);
  const late = f.review('r2', 'rv-b', 'changes', A, {linked: false});
  assert.equal(gate(f).verdict, 'pass');
  let linked = false;
  // 저장소 정책 파일은 관문이 시작된 뒤, 검수 대조 앞에서 읽는다. 업무를 먼저 읽어 두면 이 연결을 놓친다.
  // gate()의 정책 저장이 아니라 관문의 읽기에만 끼어들려고, 관문이 처음 부르는 now에서 가로채기를 켠다.
  const result = gate(f, {}, {now: () => {
    t.mock.method(fs, 'readFileSync', (file, ...rest) => {
      if (!linked && String(file).endsWith(POLICY_FILE)) { linked = true; f.link(late); }
      return readFile(file, ...rest);
    });
    return Date.now();
  }});
  t.mock.restoreAll();
  assert.equal(linked, true);
  assert.deepEqual([result.verdict, result.reviewResult], ['reject', '같은 커밋 검수 changes']);
});

test('merge-check·merge-gate: 업무를 읽은 뒤 다른 연결이 쓴 기록은 같은 판정에 섞이지 않는다(업무 조회 1회)', t => {
  for (const run of [f => mergeCheck(WORK, {head: A}, {home: f.home}).result, f => gate(f).reviewResult]) {
    const f = fixture(), key = f.review('r1', 'rv-a', 'pass', A), {get} = WorkStore.prototype;
    const last = f.cards.get(key, {body: false}).history.at(-1);
    const changed = {...last, revision: last.revision + 1, result: {...last.result, outcome: 'changes'}};
    let calls = 0;
    t.mock.method(WorkStore.prototype, 'get', function (...args) {
      const work = get.apply(this, args);
      if (++calls === 1) rawRow(f.home, `cards/${key}/events.jsonl`, JSON.stringify(changed));
      return work;
    });
    const result = run(f);
    t.mock.restoreAll();
    assert.deepEqual([result, calls], ['같음', 1], '업무를 읽은 시점의 검수로 판정한다');
    assert.equal(mergeCheck(WORK, {head: A}, {home: f.home}).result, '검수 pass 없음', '다음 판정에는 보인다');
  }
});

test('merge-gate: 업무나 저장소를 읽지 못하면 head 형식과 상관없이 입력 오류(종료 2)다', () => {
  const f = fixture(), empty = path.join(os.tmpdir(), 'kadan-gate-reads-none');
  const broken = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-gate-reads-'));
  writeStorageMarker(broken, 'sqlite'); // 표시만 있고 DB 파일이 없는 홈
  for (const [home, key] of [[f.home, 'repo/none'], [empty, WORK], [broken, WORK]]) {
    let cause;
    try { new WorkStore(home).get(key); } catch (error) { cause = error.message; }
    for (const headRefOid of [A, A.slice(0, 12)]) {
      assert.throws(() => mergeGate(key, gateInput({headRefOid}), {home, deps: {origin: () => GH}}),
        error => error.exitCode === 2 && error.message.startsWith(`업무를 찾지 못했습니다: ${key} (${cause})`));
    }
  }
});

test('merge-gate: Autopilot 상태는 전체 원장에서 구한 것과 같다(40자리 head·형식이 틀린 head 모두)', () => {
  const allow = {allow: [GH], quote: '허용'};
  for (const rows of [[], [autopilot('on', allow)], [autopilot('on'), autopilot('off')],
    [autopilot('on'), autopilot('expired')],
    [autopilot('on', {until: '2000-01-01T00:00:00.000Z'})], [autopilot('on', {until: '내일'})],
    [autopilot('off'), autopilot('on', {until: '2999-01-01T00:00:00.000Z'})]]) {
    const f = fixture();
    f.review('r1', 'rv-a', 'pass', A);
    rows.forEach(f.say);
    for (const over of [{}, {headRefOid: A.slice(0, 12)}]) {
      const now = gate(f, over), before = gate(f, over, {readEntries: () => readLedger(f.home)});
      assert.deepEqual(now, before);
      assert.equal(now.autopilotOn, autopilotState(readLedger(f.home), Date.now()).on);
    }
  }
});

test('merge-gate: 과거 원문에만 있는 켬 기록도 전체 원장과 같게 보고, 새 영역의 끔 기록이 있으면 그것을 따른다', () => {
  for (const ended of [false, true]) {
    const f = fixture();
    f.review('r1', 'rv-a', 'pass', A);
    appendStream(f.home, LEGACY, {t: at(1), ...autopilot('on')});
    if (ended) f.say(autopilot('off'));
    for (const over of [{}, {headRefOid: A.slice(0, 12)}]) {
      const now = gate(f, over);
      assert.deepEqual(now, gate(f, over, {readEntries: () => readLedger(f.home)}));
      assert.equal(now.autopilotOn, !ended);
    }
  }
});

test('merge-gate: head 형식이 틀리면 원장을 훑지 않고 마지막 autopilot 한 건만 찾는다', t => {
  const f = fixture();
  f.review('r1', 'rv-a', 'pass', A);
  f.say(autopilot('on'));
  const seen = reads(t, () => gate(f, {headRefOid: 'A'.repeat(40)}));
  assert.deepEqual(seen.value.reasons, [`PR head가 소문자 40자리 커밋이 아님(${JSON.stringify('A'.repeat(40))})`]);
  assert.equal(seen.value.recorded, true);
  assert.deepEqual(ledgerScans(seen), NO_READ);
});

test('merge-gate: 주입한 원장(deps.readEntries)이 있으면 저장된 Autopilot 대신 그것을 한 번 쓴다', () => {
  const f = fixture();
  f.review('r1', 'rv-a', 'pass', A);
  f.say(autopilot('on'));
  let calls = 0;
  const result = gate(f, {}, {readEntries: () => { calls++; return []; }});
  assert.deepEqual([result.verdict, result.autopilotOn, calls], ['pass', false, 1]);
});

// ── autopilot note ──
const NOW = Date.parse('2026-12-10T00:00:00.000Z'), HOUR = 3_600_000;
const until = ms => ({until: new Date(NOW + ms).toISOString()});
const L = row => [LEGACY, row], S = row => [SYSTEM, row];
// [이름, 기록들, 켜짐인가]
const states = [
  ['켠 적 없음', [], false],
  ['on, 끝 없음', [S(autopilot('on'))], true],
  ['on, 끝이 미래', [S(autopilot('on', until(HOUR)))], true],
  ['on, 끝이 지남', [S(autopilot('on', until(-HOUR)))], false],
  ['on, 끝이 바로 지금', [S(autopilot('on', until(0)))], false],
  ['on, 끝 시각이 깨짐', [S(autopilot('on', {until: '내일 아침'}))], false],
  ['on → off', [S(autopilot('on')), S(autopilot('off'))], false],
  ['on → expired', [S(autopilot('on')), S(autopilot('expired'))], false],
  ['off → on', [S(autopilot('off')), S(autopilot('on'))], true],
  ['과거 원문 on → 새 영역 off', [L(autopilot('on')), S(autopilot('off'))], false],
  ['과거 원문 off → 새 영역 on', [L(autopilot('off')), S(autopilot('on'))], true],
  ['과거 원문 on뿐', [L(autopilot('on'))], true],
  ['과거 원문 on → off', [L(autopilot('on')), L(autopilot('off'))], false],
];
function noteHome(rows) {
  const home = newHome();
  appendLedger({kind: 'start', role: 'q', session: 'kadan-q', note: '"kind":"autopilot"'}, home);
  for (const [stream, row] of rows) {
    if (stream === LEGACY) appendStream(home, LEGACY, {t: at(1), ...row});
    else appendLedger({t: at(2), ...row}, home);
    appendLedger({kind: 'watch-cycle', by: 'watch', roles: 1}, home);
  }
  return home;
}
const note = (home, deps = {}) =>
  autopilotCommand(['note', 'decision', '정한 것'], {}, {home, by: 'q', deps: {now: () => NOW, ...deps}});
const notes = home => readLedger(home).filter(entry => entry.kind === 'autopilot-note').length;
const off = error => error.exitCode === 2 && error.message === 'Autopilot이 켜져 있을 때만 기록할 수 있습니다';

test('autopilot note: 켜짐 판정이 전체 원장과 같고, 색인이 없어도 같다', () => {
  for (const [name, rows, on] of states) for (const indexed of [true, false]) {
    const home = noteHome(rows), label = `${name}${indexed ? '' : ' (색인 없음)'}`;
    if (!indexed) dropIndexes(home);
    const entries = readLedger(home), last = readLastAutopilotEvent(home);
    assert.deepEqual(last, entries.findLast(entry => entry.kind === 'autopilot') ?? null, label);
    assert.deepEqual(autopilotState([last], NOW), autopilotState(entries, NOW), label);
    if (on) assert.match(note(home), /정한 것/, label);
    else assert.throws(() => note(home), off, label);
    assert.equal(notes(home), on ? 1 : 0, label);
  }
  assert.equal(readLastAutopilotEvent(path.join(os.tmpdir(), 'kadan-gate-reads-none')), null);
});

test('autopilot note: 제품이 부르는 문장이 종류 색인만 타고 원장을 훑지 않는다', t => {
  for (const rows of [[S(autopilot('on'))], [L(autopilot('on'))]]) {
    const home = noteHome(rows), seen = reads(t, () => note(home));
    assert.equal(seen.queries.length, rows[0][0] === SYSTEM ? 1 : 2, '새 영역에 있으면 과거 원문은 찾지 않는다');
    for (const query of seen.queries) {
      const plan = planOf(home, query);
      assert.equal(plan.length, 1);
      assert.match(plan[0], new RegExp(`^SEARCH events USING INDEX ${KIND_INDEX} \\(stream=\\? AND <expr>=\\?\\)$`));
    }
    assert.deepEqual(ledgerScans(seen), NO_READ);
  }
});

test('autopilot note: 주입한 원장(deps.readEntries)이 있으면 저장된 기록 대신 그것을 쓴다', () => {
  const home = noteHome([S(autopilot('on'))]);
  assert.throws(() => note(home, {readEntries: () => []}), off);
  assert.match(note(noteHome([]), {readEntries: () => [autopilot('on')]}), /정한 것/);
});

test('autopilot note·merge-gate: 주입한 원장이 null·undefined를 내도 저장된 기록으로 넘어가지 않는다', () => {
  for (const value of [null, undefined]) {
    const f = fixture(), readEntries = () => value;
    f.review('r1', 'rv-a', 'pass', A);
    f.say(autopilot('on'));
    let message;
    try { autopilotState(value, NOW); } catch (error) { message = error.message; }
    assert.ok(message, '빈 원장이 아니라 잘못된 주입이므로 상태 판정이 던진다');
    assert.throws(() => note(f.home, {readEntries}), error => error.message === message);
    assert.throws(() => gate(f, {}, {readEntries}), error => error.message === message);
    assert.equal(notes(f.home), 0);
  }
});

test('autopilot note: 마지막 autopilot 줄이 깨졌으면 앞의 on으로 넘어가지 않고 멈추며 아무것도 남기지 않는다', () => {
  const count = home => tamper(home, db => db.prepare('SELECT count(*) AS n FROM events').get().n);
  const refuse = (stream, payload, pattern, before = [S(autopilot('on'))]) => {
    const home = noteHome(before);
    if (pattern.source.includes('malformed')) dropIndexes(home); // 색인이 있으면 깨진 JSON은 들어가지도 않는다
    rawRow(home, stream, payload);
    const rows = count(home);
    assert.throws(() => note(home), pattern);
    assert.equal(count(home), rows);
  };
  refuse(SYSTEM, '{"kind":"autopilot","phase":"on"', /malformed JSON/);
  refuse(SYSTEM, JSON.stringify({...autopilot('on'), broken: true, _ledgerOrder: 99}), /도메인 원장 종류 손상/);
  refuse(SYSTEM, JSON.stringify(autopilot('on')), /도메인 원장 순번 손상/);
  refuse(LEGACY, JSON.stringify({...autopilot('on'), broken: true}), /과거 원장 손상/, [L(autopilot('on'))]);
});

// KDN-TODO-539: 지금 책임자(effectiveOwner)는 목록 요약이 이미 계산한 값을 쓴다. 업무가 늘어도 원장을 더 훑지 않는다.
test('work list: 인계를 따라간 effectiveOwner를 보이고, 업무 수와 상관없이 원장 읽기 횟수가 같다', t => {
  const f = fixture();
  f.say(handover({from: OWNER, to: 'next-owner', taskIds: []}));
  const list = () => reads(t, () => workCommand(['list'], {}, {home: f.home}));
  // 전체 훑기뿐 아니라 한 줄 조회까지, 원장 네 영역에 간 문장을 모두 센다.
  const ledgerQueries = seen => seen.queries.filter(({args}) => [LEGACY, TASKS, MAIL, SYSTEM].includes(args[0])).length;
  const one = list();
  assert.deepEqual(one.value.map(w => [w.owner, w.effectiveOwner]), [[OWNER, 'next-owner']]);
  // 인계보다 먼저 맡은 업무로 만들려고 첫 업무의 줄을 주소만 바꿔 복제한다.
  const [first] = f.work().history;
  for (let i = 2; i <= 6; i++) {
    appendStream(f.home, `works/repo/w${i}/events.jsonl`, {...first, key: `repo/w${i}`, repo: 'repo', id: `w${i}`});
  }
  const many = list();
  assert.equal(many.value.length, 6);
  for (const w of many.value) assert.deepEqual([w.owner, w.effectiveOwner], [OWNER, 'next-owner'], w.key);
  assert.deepEqual([ledgerScans(one), ledgerScans(many)], [ONE_READ, ONE_READ]);
  assert.equal(ledgerQueries(many), ledgerQueries(one));
});
