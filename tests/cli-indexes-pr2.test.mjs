// Why: 우편 저장은 잠금을 쥔 채 우편 9만 행을, status·결정 취소는 시스템 11만 행을 훑었다(TODO:KDN-TODO-769, 2026-12-22 실측).
// 원본에 부분 색인 2개를 더해 단건 조회로 바꾼 것이 (1) 제품이 실제로 부르는 문장에서 색인을 타는지 (2) 기존 홈에 안전하게
// 한 번만 생기는지 (3) 색인이 없거나 옛 코드가 섞여도 결과가 같은지 (4) 과거 우편 ID 중복 손상을 막는지(TODO:KDN-TODO-787) 본다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {DatabaseSync, StatementSync} from 'node:sqlite';
import {appendRow, appendStream, createDatabase, storagePath, storageSnapshot, storageVersion, transaction,
  writeStorageMarker} from '../src/storage.mjs';
import {appendLedger, readLedger, readRecoveryLedger, readSendLedgerNarrow, readSessionLatestLifecycle,
  readSystemLedger, readWatchRequest} from '../src/ledger.mjs';
import {rowsAffect} from '../src/ledger-delta.mjs';
import {mailIdExists} from '../src/ledger-domains.mjs';
import {verifyStorage} from '../src/storage-migration.mjs';
import {CHECKPOINT_EVERY, withLedgerView} from '../src/ledger-view.mjs';
import {metaGet} from '../src/ledger-view-store.mjs';
import {withDashState} from '../src/dashboard-state-store.mjs';
import {readMailboxViewPage} from '../src/mail-view.mjs';
import {CardStore} from '../src/card-store.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {Mailbox} from '../src/mailbox.mjs';

const MAIL_INDEX = 'idx_events_send_mail_id', KIND_INDEX = 'idx_events_system_kind';
const MAIL = 'mail/events.jsonl', SYSTEM = 'system/events.jsonl', LEGACY = 'ledger.jsonl';
const OWNER = 'p-감독', WORKER = 'p-작업자', SESSION = `kadan-${WORKER}`;
const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const moduleUrl = name => JSON.stringify(new URL(`../src/${name}`, import.meta.url).href);

function raw(home, fn, readOnly = true) {
  const db = new DatabaseSync(storagePath(home), {readOnly});
  try { return fn(db); } finally { db.close(); }
}
const dropIndexes = home => raw(home, db => {
  db.exec('PRAGMA busy_timeout=15000');
  db.exec(`DROP INDEX IF EXISTS ${MAIL_INDEX}; DROP INDEX IF EXISTS ${KIND_INDEX};`);
}, false);
const indexNames = home => raw(home, db => db.prepare(
  "SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_events_%' ORDER BY name").all().map(row => row.name));
const pragma = (home, name) => raw(home, db => db.prepare(`PRAGMA ${name}`).get()[name]);
// 사건 전 행의 지문. upTo까지만 보면 그 뒤에 붙은 줄과 상관없이 과거가 그대로인지 알 수 있다.
const eventsHash = (home, upTo = Number.MAX_SAFE_INTEGER) => raw(home, db => {
  const hash = createHash('sha256');
  for (const row of db.prepare('SELECT rowid,stream,seq,payload FROM events WHERE rowid<=? ORDER BY rowid').iterate(upTo)) {
    hash.update(JSON.stringify([row.rowid, row.stream, row.seq, row.payload]));
  }
  return hash.digest('hex');
});

function newHome(name = 'kadan-indexes-') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), name));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  return home;
}
// 과거 원문·시작·종료·창·발령·우편·잡음이 섞인 홈.
function filledHome() {
  const home = newHome();
  transaction(home, db => {
    appendRow(db, LEGACY, {t: '2026-01-01T00:00:00.000Z', kind: 'start', role: WORKER, session: SESSION, panePid: '1'});
    appendRow(db, LEGACY, {kind: 'stop', role: WORKER, session: SESSION, t: '2026-01-01T00:00:01.000Z'}); // 칸 순서가 다른 줄
    appendRow(db, LEGACY, {t: '2026-01-01T00:00:02.000Z', kind: 'send', role: WORKER, by: OWNER, mailId: 'old-mail'});
  });
  const cards = new CardStore(home);
  cards.create({repo: 'r', id: 'a', repoPath: home, body: '# a'});
  cards.update('r/a', {status: 'assigned', scope: '범위', board: 'p', role: WORKER, rallyId: 'r', rallyTitle: '묶음',
    rallyRound: '1', rallyStep: 'implementation'}, {revision: 1, note: '발령'});
  const say = entry => appendLedger(entry, home);
  for (const panePid of ['10', '20']) {
    say({kind: 'start', role: WORKER, session: SESSION, panePid});
    say({kind: 'start', role: 'q', session: 'kadan-q', panePid: '99'});
    say({kind: 'window', role: WORKER, session: SESSION, panePid, rottieTerminalId: `T${panePid}`});
    say({kind: 'watch-cycle', by: 'watch', roles: 3});
    say({kind: 'alert', type: 'quiet', role: 'q', by: 'watch', note: '"kind":"start"'});
  }
  say({kind: 'stop', role: 'q', session: 'kadan-q'});
  say({kind: 'send', role: WORKER, by: OWNER, taskId: 'a', executionKey: 'r/a', digest: 'd', bytes: 1});
  const mailId = new Mailbox(home, WORKER).send({by: OWNER, message: '질문', expectReply: true}).mailId;
  const other = new Mailbox(home, 'q').send({by: 'q2', message: '무관한 우편'}).mailId;
  return {home, cards, mailId, other};
}

// fn이 도는 동안 제품이 실제로 실행한 events 조회(문장과 인자)를 모은다. SQL을 시험에 옮겨 적지 않으려는 것이다.
function eventReads(t, fn) {
  const {prepare} = DatabaseSync.prototype, sqlOf = new WeakMap(), reads = [];
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql, ...rest) {
    const statement = prepare.call(this, sql, ...rest); sqlOf.set(statement, sql); return statement;
  });
  for (const name of ['get', 'all', 'iterate']) {
    const original = StatementSync.prototype[name];
    t.mock.method(StatementSync.prototype, name, function (...args) {
      const sql = sqlOf.get(this) ?? '';
      if (/^\s*SELECT\b/.test(sql) && /\bFROM events\b/.test(sql)) reads.push({sql, args});
      return original.apply(this, args);
    });
  }
  let value;
  try { value = fn(); } finally { t.mock.restoreAll(); }
  return {value, reads};
}
const planOf = (home, {sql, args}) => raw(home, db =>
  db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(row => row.detail));
const touching = plan => plan.filter(line => /\b(SEARCH|SCAN) events\b/.test(line));
const isMailLookup = ({sql}) => /'\$\.mailId'\)=json_extract\(\?,'\$'\)/.test(sql);
// 새 줄 전부를 판정에 넘긴다(잠금 안 확인과 같은 인자).
const judge = (home, version, needs = {}) => storageSnapshot(home, db => rowsAffect(
  db.prepare('SELECT rowid,stream,seq,payload FROM events WHERE rowid>? ORDER BY rowid').all(version), {db, version}, needs));

test('복원·프로필·세션 수명 조회는 제품이 부르는 문장 그대로 종류 색인만 탄다', t => {
  const {home} = filledHome();
  for (const [label, run, count] of [
    ["종류 하나 ['start']", () => readRecoveryLedger(home, ['start']), 1],
    ["종류 셋 ['start','stop','window']", () => readRecoveryLedger(home), 3],
    ['종류 셋(감시 순회 포함)', () => readRecoveryLedger(home, ['start', 'watch-cycle', 'runner-settings']), 3],
    ['세션 수명', () => readSessionLatestLifecycle(home, SESSION), 1],
  ]) {
    const {value, reads} = eventReads(t, run);
    assert.ok(value.length > 0, label);
    assert.ok(reads.length > 0, label);
    for (const read of reads) {
      const plan = touching(planOf(home, read));
      assert.ok(plan.length >= count || label === '세션 수명', `${label}: ${plan}`);
      for (const line of plan) {
        assert.match(line, new RegExp(`^SEARCH events USING INDEX ${KIND_INDEX} \\(stream=\\? AND <expr>=\\?`), label);
      }
    }
  }
});

test('우편 ID 중복 조회(저장·잠금 안 새 줄 확인)는 우편 색인 단건 조회이고, 완료의 인계 조회는 종류 색인을 탄다', t => {
  const {home} = filledHome();
  const lookup = new RegExp(`^SEARCH events USING INDEX ${MAIL_INDEX} \\(<expr>=\\?\\)$`);
  const version = storageVersion(home);
  const saved = eventReads(t, () => appendLedger({kind: 'send', role: 'q', by: 'q2', digest: 'd2', bytes: 1}, home));
  const checked = eventReads(t, () => judge(home, version));
  assert.equal(checked.value, false, '무관한 새 우편이다');
  for (const {reads} of [saved, checked]) {
    const found = reads.filter(isMailLookup);
    assert.equal(found.length, 1);
    const plan = touching(planOf(home, found[0]));
    assert.equal(plan.length, 1); assert.match(plan[0], lookup);
  }
  const done = eventReads(t, () => appendLedger({kind: 'done', role: WORKER, taskId: 'a', executionKey: 'r/a', result: 'ok'}, home));
  const handover = done.reads.filter(({sql}) => /'handover'/.test(sql));
  assert.equal(handover.length, 1);
  // 두 갈래 중 인계 갈래만 이 색인의 몫이다. 작업 주소 갈래는 작업·우편 영역을 기본키로 훑는다(예전 그대로).
  assert.match(touching(planOf(home, handover[0]))[0],
    new RegExp(`^SEARCH events USING INDEX ${KIND_INDEX} \\(stream=\\? AND <expr>=\\?\\)$`));
});

// 감시 보고 한 번이 이 조회를 두 번 한다. 색인이 없던 때는 시스템 영역을 처음부터 훑었다(KDN-TODO-1125).
test('감시 호출 한 건은 종류 색인을 최신 쪽부터 타서 찾고, 색인이 없는 홈에서도 답이 같다', t => {
  const {home} = filledHome();
  const ids = ['req-1', 'req-10', 'req-2'];
  for (const requestId of ids) appendLedger({kind: 'watch-ai-request', by: 'watch', requestId, role: WORKER,
    parents: [[WORKER, OWNER]], routes: [['p', OWNER]]}, home);
  // 요청 번호가 적혀 있어도 호출 기록이 아닌 줄은 고르지 않는다.
  appendLedger({kind: 'watch-ai-report', by: 'watch', requestId: 'req-2', role: WORKER, verdict: '정상'}, home);
  const answers = () => [...ids, 'req', '없음'].map(id => readWatchRequest(home, id));
  const before = answers();
  assert.deepEqual(before.map(row => row?.requestId ?? null), [...ids, null, null]);
  assert.deepEqual(before[0].parents, [[WORKER, OWNER]]);
  const lookup = eventReads(t, () => readWatchRequest(home, 'req-2')).reads.filter(({args}) => args.includes('req-2'));
  assert.equal(lookup.length, 1);
  assert.match(lookup[0].sql, /ORDER BY seq DESC LIMIT 1$/);
  // 정렬용 임시 표가 없다: 색인 순서 그대로 최신부터 읽다가 첫 일치에서 멈춘다.
  assert.deepEqual(planOf(home, lookup[0]), [`SEARCH events USING INDEX ${KIND_INDEX} (stream=? AND <expr>=?)`]);
  dropIndexes(home);
  assert.deepEqual(answers(), before);
});

test('좁은 조회의 줄과 순서는 색인이 있든 없든 전체 읽기에서 고른 것과 같다', () => {
  const {home} = filledHome();
  const pick = kinds => readSystemLedger(home).filter(entry => kinds.includes(entry.kind));
  const sets = [['start'], ['start', 'stop', 'window'], ['window', 'start', 'stop'], ['start', 'start'],
    ['hierarchy-loaded', 'start'], ['start', 'watch-cycle', 'runner-settings'], ['none'], []];
  const all = pick(['start', 'stop', 'window']).filter(entry => entry.session === SESSION);
  const latest = all.slice(all.findLastIndex(entry => entry.kind === 'start'));
  assert.equal(latest.length, 2);
  const check = label => {
    for (const kinds of sets) assert.deepEqual(readRecoveryLedger(home, kinds), pick(kinds), `${label} ${kinds}`);
    assert.deepEqual(readSessionLatestLifecycle(home, SESSION), latest, label);
    assert.equal(readSessionLatestLifecycle(home, 'kadan-없음'), null, label);
  };
  check('색인 있음');
  dropIndexes(home);
  check('색인 없음');
  assert.deepEqual(indexNames(home), [], '읽기는 색인을 만들지 않는다');
});

test('기존 홈: 동시에 몰린 첫 쓰기 6개가 색인을 한 번만 만들고 모두 성공하며 사건은 그대로다', async () => {
  const home = newHome();
  transaction(home, db => {
    for (let i = 1; i <= 20_000; i++) appendRow(db, SYSTEM, {t: '2026-01-01T00:00:00.000Z', kind: 'watch-cycle', _ledgerOrder: i});
  });
  dropIndexes(home);
  const rows = storageVersion(home), hash = eventsHash(home), schema = pragma(home, 'schema_version');
  const start = String(Date.now() + 600);
  const code = `import {appendLedger} from ${moduleUrl('ledger.mjs')};
const [home,start,n]=process.argv.slice(1);
const wait=Number(start)-Date.now(); if(wait>0)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,wait);
appendLedger({kind:'send',role:'q',by:'q'+n,mailId:'m'+n,digest:'d'+n,bytes:1},home);console.log('ok');`;
  const results = await Promise.all(Array.from({length: 6}, (_, n) => new Promise(resolve => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code, home, start, String(n)]);
    let out = '', err = '';
    child.stdout.on('data', part => { out += part; }); child.stderr.on('data', part => { err += part; });
    child.on('close', status => resolve({status, out: out.trim(), err}));
  })));
  for (const result of results) assert.deepEqual([result.status, result.out], [0, 'ok'], result.err);
  assert.deepEqual(indexNames(home), [MAIL_INDEX, KIND_INDEX]);
  assert.equal(pragma(home, 'schema_version'), schema + 2, '색인마다 한 번씩만 만들었다');
  assert.equal(pragma(home, 'user_version'), 1);
  assert.equal(storageVersion(home), rows + 6);
  assert.equal(eventsHash(home, rows), hash, '과거 사건은 한 글자도 바뀌지 않는다');
  assert.deepEqual(readLedger(home).filter(e => e.kind === 'send').map(e => e.mailId).sort(), ['m0', 'm1', 'm2', 'm3', 'm4', 'm5']);
});

test('색인 만들기가 실패하면 쓰기도 실패하고 아무것도 남지 않으며, 다음 쓰기가 마저 만든다', t => {
  const {home} = filledHome();
  dropIndexes(home);
  const version = storageVersion(home), {exec} = DatabaseSync.prototype;
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (!/CREATE INDEX/.test(sql)) return exec.call(this, sql);
    exec.call(this, sql.slice(0, sql.indexOf(';') + 1)); // 하나만 만든 뒤 끊긴다
    throw new Error('만들다 실패');
  });
  assert.throws(() => appendLedger({kind: 'watch-cycle'}, home), /만들다 실패/);
  t.mock.restoreAll();
  assert.deepEqual(indexNames(home), []); assert.equal(storageVersion(home), version);
  appendLedger({kind: 'watch-cycle'}, home);
  assert.deepEqual(indexNames(home), [MAIL_INDEX, KIND_INDEX]);
});

test('깨진 JSON 행이 이미 있는 홈: 색인을 만들 수 없어 쓰기가 멈추고, 색인이 있으면 그런 행은 들어오지 못한다', () => {
  const {home} = filledHome();
  const insertBroken = () => raw(home, db => {
    db.exec('PRAGMA ignore_check_constraints=1');
    db.prepare('INSERT INTO events(stream,seq,payload) VALUES(?,?,?)').run(SYSTEM, 9999, '{"kind":"watch-cycle"');
  }, false);
  assert.throws(insertBroken, /malformed JSON/);
  dropIndexes(home); insertBroken();
  const version = storageVersion(home);
  assert.throws(() => appendLedger({kind: 'watch-cycle'}, home), /malformed JSON/);
  assert.deepEqual([indexNames(home), storageVersion(home)], [[], version], '반쯤 된 색인도 새 줄도 남지 않는다');
  assert.throws(() => readLedger(home), /JSON/);
});

for (const stream of [LEGACY, SYSTEM]) {
  test(`색인이 없는 홈의 ${stream}: 찾지 않는 종류의 깨진 JSON 줄도 건너뛰지 않고 실패로 닫는다`, () => {
    const start = {t: '2026-01-01T00:00:00.000Z', kind: 'start', role: WORKER, session: SESSION};
    // 앞머리는 정상이고 끝만 잘린 감시 순회 줄. 앞머리만 보던 예전 조회는 건너뛰었다.
    const broken = JSON.stringify({t: '2026-01-01T00:00:01.000Z', kind: 'watch-cycle', by: 'watch'}).slice(0, -1);
    const homeWith = payloads => {
      const home = newHome(); dropIndexes(home);
      raw(home, db => {
        db.exec('PRAGMA ignore_check_constraints=1');
        const insert = db.prepare('INSERT INTO events(stream,seq,payload) VALUES(?,?,?)');
        payloads.forEach((payload, i) => insert.run(stream, i + 1, payload));
      }, false);
      return home;
    };
    const line = JSON.stringify(start), sound = homeWith([line]);
    assert.deepEqual([readRecoveryLedger(sound).length, readSessionLatestLifecycle(sound, SESSION).length], [1, 1]);
    const after = homeWith([line, broken]), before = homeWith([broken, line]);
    for (const home of [after, before]) {
      for (const kinds of [['start'], undefined]) assert.throws(() => readRecoveryLedger(home, kinds), /malformed JSON/);
      assert.deepEqual(indexNames(home), []);
    }
    assert.equal(readSessionLatestLifecycle(after, SESSION), null, '호출한 쪽이 전체 검증으로 넘어간다');
    assert.throws(() => readSystemLedger(after), /JSON/, '그 전체 검증도 거절한다');
    assert.equal(readSessionLatestLifecycle(before, SESSION).length, 1, '마지막 시작보다 앞은 읽지 않는다');
    // 감시 호출 한 건은 시스템 영역만 최신부터 본다.
    const request = JSON.stringify({t: start.t, kind: 'watch-ai-request', by: 'watch', requestId: 'req-1'});
    const early = homeWith([broken, request]), late = homeWith([request, broken]);
    if (stream === SYSTEM) {
      assert.equal(readWatchRequest(early, 'req-1').requestId, 'req-1', '찾는 기록보다 앞은 읽지 않는다');
      assert.throws(() => readWatchRequest(late, 'req-1'), /malformed JSON/);
      assert.throws(() => readWatchRequest(early, '없음'), /malformed JSON/);
    } else assert.equal(readWatchRequest(late, 'req-1'), null, '과거 원문에서는 찾지 않는다');
  });
}

test('색인이 없는 기존 홈: 읽기 전용 명령은 색인을 만들지 않고 정상으로 답한다', t => {
  const {home} = filledHome();
  new WorkStore(home).create({key: 'r/w', title: 'w', goal: 'g', scope: 's', acceptance: 'a', owner: OWNER, repoPath: home});
  // status는 세션이 있어야 원장을 읽는다. 다른 시험 파일의 세션이 섞이지 않게 소켓을 따로 쓴다.
  const socket = `kadan-indexes-${process.pid}`, env = {...process.env, KADAN_HOME: home, KADAN_SOCKET: socket,
    KADAN_FLOOR: 'tmux', KADAN_WINDOW: 'none', KADAN_NOTIFY: 'off'};
  for (const name of ['TMUX', 'TMUX_PANE']) delete env[name];
  const tmux = (...args) => spawnSync('tmux', ['-L', socket, '-f', '/dev/null', ...args], {env, encoding: 'utf8'});
  t.after(() => tmux('kill-server'));
  assert.equal(tmux('new-session', '-d', '-s', SESSION, 'cat').status, 0);
  const cli = (...args) => {
    const out = spawnSync(process.execPath, [CLI, ...args], {env, encoding: 'utf8'});
    assert.equal(out.status, 0, `${args}: ${out.stderr}`);
    return out.stdout.replace(/"elapsedMs": \d+/g, '"elapsedMs": 0'); // 부른 때까지 흐른 시간만 매번 다르다
  };
  const commands = [['status'], ['work', 'list'], ['work', 'list', '--open'], ['inbox', '--role', WORKER], ['card', 'show', 'r/a'],
    ['storage', 'verify']];
  const before = commands.map(args => cli(...args));
  assert.match(before[0], new RegExp(`^${SESSION} .*PID변경\\(20→\\d+\\).*\\n$`), '원장에서 마지막 시작을 읽었다');
  assert.match(before[1], /r\/w/);
  dropIndexes(home);
  const schema = pragma(home, 'schema_version'), version = storageVersion(home);
  assert.deepEqual(commands.map(args => cli(...args)), before);
  assert.deepEqual(indexNames(home), []);
  assert.deepEqual([pragma(home, 'schema_version'), storageVersion(home)], [schema, version]);
});

test('색인이 생긴 홈에서 색인을 모르는 옛 문장과 조회 캐시가 그대로 돌고, 지운 뒤에도 읽기와 검증이 된다', () => {
  const {home} = filledHome();
  const readAll = () => ({
    ledger: readLedger(home), send: readSendLedgerNarrow(home), verified: verifyStorage(home).integrity,
    dash: withDashState(home, view => Boolean(view)), mails: readMailboxViewPage(home).items.map(item => item.mailId),
  });
  const before = readAll();
  assert.equal(before.verified, 'ok'); assert.equal(before.dash, true); assert.ok(before.mails.length > 0);
  // 옛 코드의 쓰기와 중복 확인 문장(2026-12-22 main 그대로).
  raw(home, db => {
    db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
    const seq = db.prepare('SELECT seq FROM heads WHERE stream=?').get(SYSTEM).seq + 1;
    const order = Math.max(...db.prepare("SELECT payload FROM heads WHERE stream IN ('tasks/events.jsonl',?,?)")
      .all(MAIL, SYSTEM).map(row => JSON.parse(row.payload)._ledgerOrder)) + 1;
    const payload = JSON.stringify({t: '2026-01-02T00:00:00.000Z', kind: 'stop', role: WORKER, session: SESSION, _ledgerOrder: order});
    db.prepare('INSERT INTO events(stream,seq,payload,source,source_line,raw) VALUES(?,?,?,?,?,?)')
      .run(SYSTEM, seq, payload, null, null, null);
    db.prepare('UPDATE heads SET seq=?,payload=? WHERE stream=?').run(seq, payload, SYSTEM);
    db.exec('COMMIT');
    const old = db.prepare("SELECT 1 FROM events WHERE stream IN ('ledger.jsonl','mail/events.jsonl') AND "
      + "json_extract(payload,'$.kind')='send' AND json_extract(payload,'$.mailId')=? LIMIT 1");
    assert.ok(old.get('old-mail')); assert.equal(old.get('없음'), undefined);
  }, false);
  const after = readAll();
  assert.deepEqual(after.ledger.slice(0, -1), before.ledger); assert.equal(after.ledger.at(-1).kind, 'stop');
  assert.equal(readRecoveryLedger(home).at(-1).kind, 'stop', '옛 코드가 넣은 줄도 색인에 든다');
  dropIndexes(home);
  assert.deepEqual(readAll(), after);
  assert.deepEqual(indexNames(home), []);
  // 새 코드의 다음 쓰기는 색인을 다시 만든다: 되돌릴 때는 코드를 먼저 되돌린다(docs/sqlite-storage.md).
  appendLedger({kind: 'watch-cycle'}, home);
  assert.deepEqual(indexNames(home), [MAIL_INDEX, KIND_INDEX]);
});

// 정상 저장이 막는 겹친 우편 ID를 DB에 직접 넣는다. 순번과 모양은 맞아서 앞선 우편과 맞대야만 드러난다.
function injectMail(home, mailId) {
  raw(home, db => {
    const last = Math.max(...db.prepare("SELECT payload FROM heads WHERE stream IN ('tasks/events.jsonl',?,?)")
      .all(MAIL, SYSTEM).map(row => JSON.parse(row.payload)._ledgerOrder));
    db.exec('BEGIN IMMEDIATE');
    appendRow(db, MAIL, {t: '2026-01-02T00:00:00.000Z', kind: 'send', role: 'q', by: 'q2', mailId, digest: 'dx', bytes: 1,
      _ledgerOrder: last + 1});
    db.exec('COMMIT');
  }, false);
}
// 색인 확인을 지난 뒤 제품이 쓰기 잠금을 잡기 직전에 gap을 한 번 끼운다. 그 뒤의 우편 ID 조회 수를 센다.
function withGap(t, gap, fn) {
  const {exec, prepare} = DatabaseSync.prototype;
  let pending = gap, armed = false, lookups = 0, error = null;
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (pending && /^BEGIN IMMEDIATE$/.test(sql)) { const run = pending; pending = null; run(); armed = true; }
    return exec.call(this, sql);
  });
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql, ...rest) {
    if (armed && isMailLookup({sql})) lookups++;
    return prepare.call(this, sql, ...rest);
  });
  try { fn(); } catch (e) { error = e; } finally { t.mock.restoreAll(); }
  assert.equal(pending, null, '줄을 끼울 자리를 지났다');
  return {error, lookups};
}
const writers = {
  'card progress': ({cards}) => cards.update('r/a', {activity: 'running'}, {revision: 2, by: WORKER, note: '시작'}),
  'inbox ack': ({home, mailId}) => new Mailbox(home, WORKER).acknowledge(mailId, WORKER),
};

for (const [name, run] of Object.entries(writers)) {
  test(`${name}: 계산하는 사이 과거와 겹친 우편 ID가 직접 끼면 거절한다(색인이 없어도 같다)`, t => {
    for (const [label, past] of [['새 영역의 우편', null], ['과거 원문의 우편', 'old-mail']]) {
      for (const indexed of [true, false]) {
        const f = filledHome(), where = `${label}, 색인 ${indexed ? '있음' : '없음'}`;
        let version;
        const out = withGap(t, () => {
          injectMail(f.home, past ?? f.other);
          if (!indexed) dropIndexes(f.home);
          version = storageVersion(f.home);
        }, () => run(f));
        assert.match(String(out.error?.message), /도메인 원장 중복 mailId/, where);
        assert.equal(out.lookups, 1, where);
        assert.equal(storageVersion(f.home), version, `${where}: 아무것도 쓰지 않았다`);
      }
    }
  });
  test(`${name}: 우편이 아닌 줄만 끼면 우편 ID 조회 0회, 새 우편이 끼면 우편마다 1회로 그대로 기록한다`, t => {
    for (const [gap, lookups] of [
      [home => appendLedger({kind: 'watch-cycle', by: 'watch'}, home), 0],
      [home => { injectMail(home, 'fresh-1'); injectMail(home, 'fresh-2'); }, 2],
    ]) {
      const f = filledHome(), out = withGap(t, () => gap(f.home), () => run(f));
      assert.equal(out.error, null, out.error?.stack); assert.equal(out.lookups, lookups);
    }
  });
}

// 짝 없는 서로게이트는 문자열 그대로 SQLite에 넘기면 U+FFFD로 바뀐다. 저장값과 맞고 U+FFFD와는 갈려야 한다.
const ODD_IDS = ['\uD800', '\uDC00x', '\uFFFD', '한글', '🔥'];
test('우편 저장은 특이한 글자의 ID도 정확히 구분해 겹친 것만 거절하고, 조회는 우편 색인을 탄다', t => {
  const {home} = filledHome(), save = mailId => appendLedger({kind: 'send', role: 'q', by: 'q2', mailId, digest: 'd', bytes: 1}, home);
  for (const id of ODD_IDS) {
    const {reads} = eventReads(t, () => save(id)), found = reads.filter(isMailLookup);
    assert.equal(found.length, 1);
    assert.deepEqual(touching(planOf(home, found[0])), [`SEARCH events USING INDEX ${MAIL_INDEX} (<expr>=?)`]);
  }
  const version = storageVersion(home);
  for (const id of ODD_IDS) assert.throws(() => save(id), /도메인 원장 중복 mailId/, JSON.stringify(id));
  assert.equal(storageVersion(home), version);
  assert.deepEqual(readLedger(home).filter(entry => ODD_IDS.includes(entry.mailId)).map(entry => entry.mailId), ODD_IDS);
  const check = () => raw(home, db => {
    for (const id of ODD_IDS) assert.equal(mailIdExists(db, id), true, JSON.stringify(id));
    for (const id of ['\uD801', '\uDC00', '한', '🔥🔥']) assert.equal(mailIdExists(db, id), false, JSON.stringify(id));
  });
  check(); dropIndexes(home); check();
});
// 우편 ID는 문자열뿐이다. JSON 글자로 견주므로 객체·배열은 같은 글자의 문자열 ID와 맞아 버리고, undefined는 SQLite가 던진다.
test('우편 ID 조회에 문자열이 아닌 값을 직접 넘기면 던지지 않고 없다고 답한다(색인이 없어도 같다)', () => {
  const {home} = filledHome(), saved = ['{"a":1}', '[1]', '1', 'true', 'null', 'undefined'];
  for (const mailId of saved) appendLedger({kind: 'send', role: 'q', by: 'q2', mailId, digest: 'd', bytes: 1}, home);
  const check = label => raw(home, db => {
    for (const before of [null, Number.MAX_SAFE_INTEGER]) {
      for (const id of saved) assert.equal(mailIdExists(db, id, before), true, `${label} 문자열 ${id}`);
      for (const id of [undefined, null, 0, 1, true, false, {a: 1}, [1], {}, []]) {
        assert.equal(mailIdExists(db, id, before), false, `${label} ${typeof id} ${JSON.stringify(id)}`);
      }
    }
  });
  check('색인 있음'); dropIndexes(home); check('색인 없음');
});
for (const [name, run] of Object.entries(writers)) {
  test(`${name}: 짝 없는 서로게이트 우편 ID가 겹쳐 끼면 거절하고, U+FFFD와는 구분한다(색인이 없어도 같다)`, t => {
    for (const [past, added, same] of [['\uD800', '\uD800', true], ['\uFFFD', '\uFFFD', true], ['\uD800', '\uFFFD', false],
      ['\uFFFD', '\uD800', false]]) {
      for (const indexed of [true, false]) {
        const f = filledHome(), where = `${JSON.stringify([past, added])}, 색인 ${indexed ? '있음' : '없음'}`;
        injectMail(f.home, past);
        let version;
        const out = withGap(t, () => {
          injectMail(f.home, added);
          if (!indexed) dropIndexes(f.home);
          version = storageVersion(f.home);
        }, () => run(f));
        assert.equal(out.lookups, 1, where);
        if (same) assert.match(String(out.error?.message), /도메인 원장 중복 mailId/, where);
        else assert.equal(out.error, null, `${where}: ${out.error?.stack}`);
        assert.equal(storageVersion(f.home) > version, !same, where);
      }
    }
  });
}

test('새 줄끼리 우편 ID가 겹쳐도 거절하고, 무관한 우편 뒤의 과거 중복도 찾는다', () => {
  for (const ids of [['twin', 'twin'], ['fresh', 'old-mail']]) {
    const {home} = filledHome(), version = storageVersion(home);
    for (const id of ids) injectMail(home, id);
    assert.throws(() => judge(home, version), /중복 mailId/, String(ids));
  }
  const {home} = filledHome(), version = storageVersion(home);
  appendStream(home, 'explain-ai.jsonl', {kind: 'explain-call'});
  assert.equal(judge(home, version), false);
});

// 색인을 되돌린 뒤 상주 프로세스를 하나씩 다시 띄우는 상황(TODO:KDN-TODO-811). 새 프로세스의 첫 열기가 만든 SHA-256 수로
// 전체 대조(원장 행 수 이상)와 체크포인트 빠른 길(CHECKPOINT_EVERY 미만)을 가른다.
function openInNewProcess(home) {
  const code = `import crypto from 'node:crypto';
import {syncBuiltinESMExports} from 'node:module';
const create=crypto.createHash;let hashes=0;
crypto.createHash=(...args)=>{hashes++;return create(...args);};
syncBuiltinESMExports();
const {withLedgerView}=await import(${moduleUrl('ledger-view.mjs')});
const {metaGet}=await import(${moduleUrl('ledger-view-store.mjs')});
console.log(JSON.stringify(withLedgerView(process.argv[1],
  (db,info)=>({...info,sourceSchema:metaGet(db,'sourceSchema'),hashes}))));`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', code, home], {encoding: 'utf8'});
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}
test('색인을 지운 뒤 새 프로세스의 첫 열기는 재생 없이 스키마 확인값만 고치고, 다음 새 프로세스는 빠른 길로 돌아온다', () => {
  const home = newHome(), rows = CHECKPOINT_EVERY * 2 + 500;
  transaction(home, db => {
    for (let i = 1; i <= rows; i++) {
      appendRow(db, SYSTEM, {t: '2026-01-01T00:00:00.000Z', kind: 'watch-cycle', _ledgerOrder: i});
    }
  });
  const saved = () => withLedgerView(home, (db, info) => ({...info, sourceSchema: metaGet(db, 'sourceSchema')}));
  const built = saved(), schema = () => String(pragma(home, 'schema_version')), before = schema();
  assert.deepEqual([built.rebuilt, built.position, built.sourceSchema], [true, rows, before]);
  assert.deepEqual(indexNames(home), [MAIL_INDEX, KIND_INDEX], '지울 색인이 있다');
  dropIndexes(home);
  const after = schema();
  assert.notEqual(after, before, '색인을 지우면 원본 스키마 번호가 바뀐다');
  assert.equal(saved().sourceSchema, before, '떠 있던 프로세스는 확인값을 고치지 않는다');

  const first = openInNewProcess(home), second = openInNewProcess(home);
  for (const [label, opened] of [['첫째', first], ['둘째', second]]) {
    assert.deepEqual([opened.rebuilt, opened.applied, opened.generation, opened.position, opened.sourceSchema],
      [false, 0, built.generation, rows, after], `${label} 프로세스`);
  }
  assert.ok(first.hashes >= rows, `첫째는 전체를 대조한다: SHA ${first.hashes}회`);
  assert.ok(second.hashes < CHECKPOINT_EVERY, `둘째는 마지막 체크포인트 뒤만 대조한다: SHA ${second.hashes}회`);
  assert.deepEqual([indexNames(home), schema()], [[], after], '조회는 색인을 다시 만들지 않는다');
});
