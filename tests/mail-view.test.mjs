import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {createDatabase, writeStorageMarker, appendStream, storagePath} from '../src/storage.mjs';
import {appendLedger, readLedger, readMailboxLedger} from '../src/ledger.mjs';
import {mailboxLetters} from '../src/mailbox-state.mjs';
import {createMailGenerations} from '../src/mail-generation.mjs';
import {readMailboxViewPage, withMailboxView, mailboxWaitingCount,
  mailReminderCandidates, mailWaitingLetters} from '../src/mail-view.mjs';
import {ledgerViewPath} from '../src/ledger-view-store.mjs';
import {MAIL_VIEW_VERSION} from '../src/mail-view-store.mjs';
import {buildStartLedgerEntry} from '../src/cli-start-support.mjs';

const homeOf = () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-mail-view-'));
  createDatabase(home);writeStorageMarker(home, 'sqlite');return home;
};
const add = (home, event) => appendLedger({t:'2026-01-01T00:00:00Z', ...event}, home);
const legacy = (home, events) => events.forEach(event => appendStream(home, 'ledger.jsonl', event));
function all(home, domain = null) {
  const result = [];
  let before = null;
  do {
    const page = readMailboxViewPage(home, {before, limit:7, domain});
    result.push(...page.items);before = page.next;
    assert.ok(result.length <= page.mailCount);
  } while (before !== null);
  return result.reverse();
}
function equal(home) {
  for (const domain of [null, 'mailbox']) {
    const expected = mailboxLetters(domain ? readMailboxLedger(home) : readLedger(home));
    assert.deepEqual(all(home, domain), expected);
    withMailboxView(home, store => {
      assert.equal(mailboxWaitingCount(store), expected.filter(m => m.replyStatus === 'waiting').length);
      assert.deepEqual(mailReminderCandidates(store), expected.filter(m => m.read === false
        && !m.previousGeneration && m.notificationOnly !== true && m.systemGenerated !== 'task-completion'));
    }, {domain});
  }
}

test('읽음·최초 답장·취소·참조 모호성을 과거 원문 순서대로 보존한다', () => {
  const home = homeOf();
  legacy(home, [
    {kind:'mail-read', mailId:'future', role:'fixture-b', by:'fixture-b'},
    {kind:'send', mailId:'future', role:'fixture-b', by:'fixture-a', expectReply:true, digest:'shared'},
    {kind:'mail-read', mailId:'future', role:'fixture-b', by:'intruder'},
    {kind:'send', mailId:'collision', role:'fixture-b', by:'fixture-a', digest:'shared'},
    {kind:'send', mailId:'ambiguous', role:'fixture-a', by:'fixture-b', replyTo:'shared', replyFinal:true},
    {kind:'send', mailId:'answer', role:'fixture-a', by:'fixture-b', replyTo:'future', replyFinal:true},
    {kind:'mail-cancel', mailId:'future', role:'fixture-b', by:'fixture-a'},
    {kind:'mail-read', mailId:'future', role:'fixture-b', by:'fixture-b'},
    {kind:'send', role:'fixture-c', by:'fixture-a', digest:'without-id'},
    {kind:'send', mailId:'cancelled', role:'fixture-c', by:'fixture-a', expectReply:true, deliveredRead:true},
    {kind:'mail-cancel', mailId:'cancelled', role:'fixture-c', by:'사람'},
    {kind:'send', mailId:'late', role:'fixture-a', by:'fixture-c', replyTo:'cancelled', replyFinal:true},
  ]);
  equal(home);
  const letters = all(home), first = letters.find(m => m.mailId === 'future');
  assert.equal(first.finalReplyId, 'answer');assert.equal(first.readKind, 'recipient-ack');
  assert.equal(letters.find(m => m.mailId === 'cancelled').replyStatus, 'cancelled');
  assert.equal(letters.find(m => m.digest === 'without-id').read, null);
});

test('수신·발신 인계, 늦은 답장과 같은 인계의 재등장을 보존한다', () => {
  const home = homeOf();
  add(home, {kind:'send', mailId:'question', role:'fixture-b', by:'fixture-a', expectReply:true});
  equal(home);
  for (const event of [
    {kind:'handover', phase:'transferred', from:'fixture-a', to:'fixture-next-a', handoverId:'a'},
    {kind:'handover', phase:'transferred', from:'fixture-b', to:'fixture-next-b', handoverId:'b'},
    {kind:'send', mailId:'old-name', role:'fixture-b', by:'fixture-a'},
    {kind:'handover', phase:'transferred', from:'fixture-b', to:'fixture-next-b', handoverId:'b'},
    {kind:'send', mailId:'answer', role:'fixture-a', by:'fixture-next-b', replyTo:'question', replyFinal:true},
  ]) {add(home, event);equal(home);}
  const letters = all(home);
  assert.equal(letters.find(m => m.mailId === 'old-name').currentRecipient, 'fixture-b');
  assert.equal(letters.find(m => m.mailId === 'answer').currentRecipient, 'fixture-next-a');
  assert.deepEqual(letters[0].replyRecipients, ['fixture-a', 'fixture-next-a']);
  assert.equal(letters[0].replyStatus, 'answered');
});

test('오래된 미확인·세대 이어가기·첫 sent 예외와 알림 전용 상태가 같다', () => {
  const home = homeOf(), role = 'fixture-worker', session = 'kadan-fixture-worker';
  const send = (id, fields = {}) => ({kind:'send', mailId:id, role, by:'fixture-lead', transport:'mailbox', ...fields});
  const events = [
    {kind:'start', role, session, panePid:1, t:'2026-01-01T00:00:00Z'},
    send('old'), send('stored', {mailRule:1}), send('before', {mailRule:1}),
    send('direct', {mailRule:1, keyDelivery:'sent', t:'2026-01-01T00:00:00Z'}),
    send('notice', {notificationOnly:true}),
    {kind:'watch-mail-reminder', mailId:'before', role, action:'result', delivery:'sent', t:'2026-01-01T01:00:00Z'},
    {kind:'stop', role, session},
    {kind:'start', role, session, panePid:2, t:'2026-01-02T00:00:00Z'},
    {kind:'watch-mail-reminder', mailId:'stored', role, action:'result', delivery:'sent', t:'2026-01-02T01:00:00Z'},
    {kind:'watch-mail-reminder', mailId:'before', role, action:'result', delivery:'sent', t:'2026-01-03T00:00:00Z'},
    {kind:'start', role, session, panePid:3, inheritMail:true, t:'2026-01-04T00:00:00Z'},
  ];
  for (const event of events) {add(home, event);equal(home);}
  const letters = all(home);
  assert.equal(letters.find(m => m.mailId === 'old').previousGeneration, true);
  assert.equal(letters.find(m => m.mailId === 'stored').previousGeneration, false);
  assert.equal(letters.find(m => m.mailId === 'before').previousGeneration, true);
  assert.equal(letters.find(m => m.mailId === 'direct').previousGeneration, true);
});

test('완료 우편·원발령·작업 인계를 기존 완료 검사기로 판정한다', () => {
  const home = homeOf();
  add(home, {kind:'send', mailId:'request', role:'fixture-worker', by:'fixture-lead',
    taskId:'task', executionKey:'repo/task', workKey:'work/main', expectReply:true});
  equal(home);
  add(home, {kind:'handover', phase:'transferred', from:'fixture-worker', to:'fixture-next',
    taskIds:['repo/task'], handoverId:'transfer'});
  add(home, {kind:'done', role:'fixture-next', taskId:'task', executionKey:'repo/task',
    workKey:'work/main', result:'ok'});
  equal(home);
  const letters = all(home);
  assert.equal(letters[0].replyStatus, 'answered');assert.equal(letters[1].systemGenerated, 'task-completion');
});

test('다른 프로세스에서 새 부분만 적용하고 실패/강제 종료는 위치와 상태를 되돌린다', () => {
  const home = homeOf();
  add(home, {kind:'send', mailId:'request', role:'fixture-b', by:'fixture-a', expectReply:true});
  const before = readMailboxViewPage(home);
  add(home, {kind:'mail-read', mailId:'request', role:'fixture-b', by:'fixture-b'});
  assert.throws(() => withMailboxView(home, () => {throw new Error('caller failed');}), /caller failed/);
  const script = `import {readMailboxViewPage} from './src/mail-view.mjs';
    console.log(JSON.stringify(readMailboxViewPage(process.argv[1])));`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, home],
    {cwd:path.resolve(import.meta.dirname, '..'), encoding:'utf8'});
  assert.equal(child.status, 0, child.stderr);
  const after = JSON.parse(child.stdout);
  assert.equal(after.mailGeneration, before.mailGeneration);assert.equal(after.mailApplied, 1);
  assert.equal(after.items[0].read, true);
  add(home, {kind:'mail-cancel', mailId:'request', role:'fixture-b', by:'fixture-a'});
  const crash = `import {DatabaseSync} from 'node:sqlite';import {readMailboxViewPage} from './src/mail-view.mjs';
    const exec=DatabaseSync.prototype.exec;DatabaseSync.prototype.exec=function(sql){
      if(sql==='COMMIT'&&this.prepare('PRAGMA application_id').get().application_id===1262767154)
        process.kill(process.pid,'SIGKILL');return exec.call(this,sql);};readMailboxViewPage(process.argv[1]);`;
  const killed = spawnSync(process.execPath, ['--input-type=module', '-e', crash, home],
    {cwd:path.resolve(import.meta.dirname, '..'), encoding:'utf8', timeout:10000});
  assert.equal(killed.signal, 'SIGKILL', killed.stderr);
  const resumed = readMailboxViewPage(home);
  assert.equal(resumed.mailApplied, 1);assert.equal(resumed.items[0].replyStatus, 'cancelled');equal(home);
});

test('원본 교체·캐시 행 누락·사용자 이름 설정 변경은 재생하고 원본은 보존한다', () => {
  const home = homeOf();
  add(home, {kind:'send', mailId:'request', role:'fixture-b', by:'fixture-a'});
  add(home, {kind:'mail-read', mailId:'request', role:'fixture-b', by:'fixture-user'});
  const original = process.env.KADAN_USER_NAMES;
  try {
    process.env.KADAN_USER_NAMES = '';
    const before = readMailboxViewPage(home);assert.equal(before.items[0].read, false);
    process.env.KADAN_USER_NAMES = 'fixture-user';
    const after = readMailboxViewPage(home);assert.equal(after.items[0].read, true);
    assert.notEqual(before.mailGeneration, after.mailGeneration);
  } finally {
    if (original === undefined) delete process.env.KADAN_USER_NAMES;else process.env.KADAN_USER_NAMES = original;
  }
  const db = new DatabaseSync(ledgerViewPath(home));
  db.exec('DELETE FROM mail_current');db.close();
  const script = `import {readMailboxViewPage} from './src/mail-view.mjs';
    console.log(JSON.stringify(readMailboxViewPage(process.argv[1])));`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, home],
    {cwd:path.resolve(import.meta.dirname, '..'), encoding:'utf8'});
  assert.equal(child.status, 0, child.stderr);assert.equal(JSON.parse(child.stdout).mailRebuilt, true);
  const other = homeOf();add(other, {kind:'send', mailId:'other', role:'fixture-c', by:'fixture-a'});
  fs.renameSync(storagePath(home), path.join(home, 'preserved.sqlite'));
  fs.copyFileSync(storagePath(other), storagePath(home));
  assert.equal(readMailboxViewPage(home).items[0].mailId, 'other');equal(home);
});

test('없는 홈·중복 우편·손상된 인계는 기존처럼 빈 상태 또는 오류다', () => {
  const absent = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-mail-empty-')), 'absent');
  assert.deepEqual(readMailboxViewPage(absent).items, []);assert.equal(fs.existsSync(absent), false);
  const home = homeOf();legacy(home, [{kind:'send', mailId:'dup'}, {kind:'send', mailId:'dup'}]);
  assert.throws(() => readMailboxViewPage(home), /중복 mailId/);
  const other = homeOf();
  for (const to of ['fixture-b', 'fixture-c']) add(other,
    {kind:'handover', phase:'transferred', from:'fixture-a', to, handoverId:'dup'});
  assert.throws(() => readMailboxViewPage(other), /인계 책임 충돌/);
});

test('세대는 저장 순번·가장 늦은 경계 시각·전체 횟수를 별개로 보존한다', () => {
  const generations = createMailGenerations(), role = 'fixture-worker', session = 'kadan-fixture-worker';
  assert.equal(generations.isPrevious(role, -100), false);
  assert.equal(generations.resumedAfter(role, -100), false);
  generations.apply({kind:'start', role, session, panePid:1, t:'2026-01-01'}, 0);
  generations.apply({kind:'start', role, session, panePid:2, t:'2026-01-05'}, 1);
  generations.apply({kind:'start', role, session, panePid:3, t:'invalid'}, 2);
  generations.apply({kind:'start', role, session, panePid:4, t:'2026-01-02'}, 3);
  assert.equal(generations.generationOf(role), 3);
  assert.equal(generations.isPrevious(role, 2), true);
  assert.equal(generations.isPreviousAt(role, '2026-01-04'), true);
  assert.equal(generations.isPreviousAt(role, '2026-01-06'), false);
});

test('아직 없는 우편의 읽음과 자기 답장 참조 충돌은 상태를 바꾸지 않는다', () => {
  const home = homeOf();
  legacy(home, [
    false, 0,
    {kind:'mail-read', mailId:'future', role:'fixture-b', by:'fixture-b'},
    {kind:'send', mailId:'future', role:'fixture-b', by:'fixture-a', expectReply:true},
    {kind:'send', mailId:'answer', digest:'future', role:'fixture-a', by:'fixture-b',
      replyTo:'future', replyFinal:true},
  ]);
  assert.deepEqual(all(home), mailboxLetters(readLedger(home)));
  assert.equal(all(home)[0].read, false);assert.equal(all(home)[0].replyStatus, 'waiting');
  assert.throws(() => readMailboxViewPage(home, {domain:'mailbox'}), /과거 원장 손상/);
});

test('동시 첫 우편 조회도 한 번만 적용하고 같은 상태를 반환한다', async () => {
  const home = homeOf();
  add(home, {kind:'send', mailId:'request', role:'fixture-b', by:'fixture-a', expectReply:true});
  add(home, {kind:'mail-read', mailId:'request', role:'fixture-b', by:'fixture-b'});
  const run = () => new Promise((resolve, reject) => {
    const script = `import {readMailboxViewPage} from './src/mail-view.mjs';
      console.log(JSON.stringify(readMailboxViewPage(process.argv[1])));`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, home],
      {cwd:path.resolve(import.meta.dirname, '..'), stdio:['ignore', 'pipe', 'pipe']});
    let output = '', error = '';
    child.stdout.on('data', data => output += data);child.stderr.on('data', data => error += data);
    child.on('error', reject);
    child.on('exit', code => code === 0 ? resolve(JSON.parse(output)) : reject(new Error(error)));
  });
  const results = await Promise.all([run(), run(), run()]);
  assert.equal(new Set(results.map(result => result.mailGeneration)).size, 1);
  assert.equal(results.reduce((sum, result) => sum + result.mailApplied, 0), 2);
  assert.ok(results.every(result => result.items[0].read));equal(home);
});

test('답변 대기·미확인 재알림 조회는 영역 전체가 아니라 색인으로 읽는다', () => {
  const home = homeOf();
  for (let n = 0; n < 20; n++) add(home, {kind:'send', mailId:`old-${n}`, role:'r', by:'lead', expectReply:true, deliveredRead:true});
  add(home, {kind:'send', mailId:'open', role:'r', by:'lead', expectReply:true});
  withMailboxView(home, store => {
    const plans = [];
    const original = store.prepare.bind(store);
    store.prepare = sql => {
      if (/FROM mail_current m/u.test(sql)) plans.push(original(`EXPLAIN QUERY PLAN ${sql}`).all(store.scope).map(row => row.detail).join(' '));
      return original(sql);
    };
    assert.equal(mailWaitingLetters(store).length, 21);
    assert.ok(mailReminderCandidates(store).length >= 1);
    assert.equal(plans.length, 2);
    assert.match(plans[0] + plans[1], /INDEX mail_read/u);
    assert.match(plans[0] + plans[1], /INDEX mail_reply/u);
    for (const plan of plans) assert.doesNotMatch(plan, /SEARCH m USING PRIMARY KEY/u);
  });
});

test('다른 대화 번호로 재개하면 저장된 보기도 새 세대로 가른다 — 중간에 저장한 상태에서 이어 계산한다', () => {
  const role = 'fixture-solo', session = 'kadan-fixture-solo';
  const scenario = (second, stopped = {}) => {
    const home = homeOf();
    add(home, {kind:'start', role, session, panePid:1, cmd:'claude --resume conv-a'});
    add(home, {kind:'send', mailId:'kept', role, by:'lead', mailRule:1, keyDelivery:'sent'});
    add(home, {kind:'stop', role, session, ...stopped});
    // 여기서 한 번 읽어 저장한다. 다음 start는 저장된 대화 기억(conversations)만 보고 판정해야 한다.
    equal(home);
    const saved = withMailboxView(home, store => ({version:store.metadata().version, candidates:mailReminderCandidates(store).length}));
    assert.deepEqual(saved, {version:MAIL_VIEW_VERSION, candidates:1});
    add(home, {kind:'start', role, session, panePid:2, cmd:second});
    equal(home);
    return withMailboxView(home, store => mailReminderCandidates(store).length);
  };
  assert.equal(scenario('claude --resume conv-b'), 0, '다른 대화 번호');
  assert.equal(scenario('codex resume conv-a'), 0, '다른 실행기');
  assert.equal(scenario('claude --resume conv-a'), 1, '같은 대화');
  // 끌 때 찾은 번호(stop)가 처음 친 번호와 달라도 두 번호 모두 같은 대화다. 둘 다 아닌 번호만 가른다.
  const moved = {conversation:'conv-b'};
  assert.deepEqual(['conv-a', 'conv-b', 'conv-c'].map(id => scenario(`claude --resume ${id}`, moved)), [1, 1, 0]);
});

const STALE = [['TODO-917 판 3이', 3, null], ['TODO-1116 판 4가', 4, ['r/x', 's/x']], ['TODO-117 판 5가', 5, null]];
for (const [name, old, moved] of STALE) {
  test(`${name} 답 대기로 저장한 질문은 새 사건이 없어도 판 6이 한 번 다시 만들어 answered로 읽는다`, () => {
    assert.equal(MAIL_VIEW_VERSION, 6);
    const home = homeOf(), address = {taskId:'r/x', executionKey:'r/x'};
    const scope = {domain:'watch', cards:[{key:'r/x', id:'x'}]};
    const done = {kind:'done', role:'fixture-b', result:'ok', ...address};
    if (moved) {
      add(home, done);
      add(home, {kind:'handover', phase:'transferred', handoverId:'h1', from:'fixture-b', to:'fixture-c', taskIds:moved});
    }
    add(home, {kind:'send', mailId:'asked', role:'fixture-b', by:'fixture-a', expectReply:true, ...address});
    add(home, done);
    const read = () => withMailboxView(home, (store, info) => [info.mailRebuilt, store.metadata().version,
      store.prepare('SELECT reply_status FROM mail_current WHERE domain=? ORDER BY position')
        .get(store.scope).reply_status], scope);
    assert.deepEqual(read(), [true, 6, 'answered']);
    // 옛 판정이 남긴 저장 상태: 완료까지 다 읽은 위치에서 답 대기로 멈춰 있다.
    const saveAs = version => {
      const db = new DatabaseSync(ledgerViewPath(home));
      try {
        const meta = JSON.parse(db.prepare("SELECT value FROM mail_view_meta WHERE domain='watch'").get().value);
        db.prepare("UPDATE mail_view_meta SET value=? WHERE domain='watch'").run(JSON.stringify({...meta, version}));
        db.exec(`UPDATE mail_current SET reply_status='waiting',final_reply=NULL
          WHERE domain='watch' AND reply_status='answered'`);
      } finally { db.close(); }
    };
    saveAs(6);
    assert.deepEqual(read(), [false, 6, 'waiting'], '같은 판이면 저장된 상태를 믿는다 — 판을 올려야 하는 이유');
    saveAs(old);
    assert.deepEqual(read(), [true, 6, 'answered']);
    assert.deepEqual(read(), [false, 6, 'answered'], '다시 만드는 것은 한 번뿐이다');
  });
}

test('저장된 보기도 실행기를 명령에서 정규화해 읽고, 다시 붙은 start의 실행기를 저장된 live에서 이어받는다', () => {
  const role = 'fixture-solo', session = 'kadan-fixture-solo';
  const launch = (home, pid, cmd) => add(home, buildStartLedgerEntry({floorName:'tmux', role, session,
    evidence:{panePid:pid}, window:'hidden', cmd, cwd:'/tmp', env:{}}));
  // 읽을 때마다 저장하고 메모리 계산과 대조한다.
  const candidates = home => { equal(home); return withMailboxView(home, store => mailReminderCandidates(store).length); };
  const letter = {kind:'send', mailId:'kept', role, by:'lead', mailRule:1, keyDelivery:'sent'};
  const wrapped = (first, second) => {
    const home = homeOf();
    launch(home, '1', first);add(home, letter);add(home, {kind:'stop', role, session});
    assert.equal(candidates(home), 1);
    launch(home, '2', second);
    return candidates(home);
  };
  assert.equal(wrapped('env FOO=1 codex resume conv-a', 'env FOO=1 claude --resume conv-a'), 0, 'env 교차');
  assert.equal(wrapped('codex resume conv-a', 'env FOO=1 codex resume conv-a'), 1, 'env 추가');
  const reused = second => {
    const home = homeOf();
    launch(home, '1', 'codex --model x');add(home, letter);launch(home, '1', undefined);
    // 다시 붙은 뒤·끄기 전에 저장한다. stop은 저장됐다 다시 읽힌 live의 실행기로 대화 정체를 남겨야 한다.
    assert.equal(candidates(home), 1);
    add(home, {kind:'stop', role, session, conversation:'conv-a'});
    assert.equal(candidates(home), 1);
    assert.deepEqual(withMailboxView(home, store => store.map('conversations').get(role)), {harness:'codex', ref:'conv-a'});
    launch(home, '2', second);
    return candidates(home);
  };
  assert.equal(reused('claude --resume conv-a'), 0, '다른 실행기');
  assert.equal(reused('codex resume conv-a'), 1, '같은 실행기');
});

// 12-26 발견 F04: 감시기와 대시보드의 KADAN_USER_NAMES가 다르면 한 칸뿐인 우편 상태를 번갈아 지우고 처음부터 다시 만들었다.
function withNames(names, run) {
  const saved = process.env.KADAN_USER_NAMES;
  process.env.KADAN_USER_NAMES = names;
  try { return run(); }
  finally { if (saved === undefined) delete process.env.KADAN_USER_NAMES;else process.env.KADAN_USER_NAMES = saved; }
}
const viewOf = {'':null, mailbox:'mailbox', watch:'watch'};
const readView = (home, view) => withMailboxView(home, (store, info) => ({info,
  read:store.prepare('SELECT position,read FROM mail_current WHERE domain=? ORDER BY position').all(store.scope)
    .map(row => row.read)}), {domain:viewOf[view], cards:[]});
const mailTables = ['mail_view_meta', 'mail_current', 'mail_refs', 'mail_ids', 'mail_sender_roles', 'mail_transfers',
  'mail_reminders', 'mail_done_refs', 'mail_generation', 'mail_cards', 'mail_role_counts'];
function inCache(home, run) {
  const db = new DatabaseSync(ledgerViewPath(home));
  try { return run(db); } finally { db.close(); }
}
const partitions = (home, table = 'mail_view_meta') => inCache(home, db =>
  db.prepare(`SELECT DISTINCT domain FROM ${table} ORDER BY domain`).all().map(row => row.domain));
const letter = (home, id, reader) => {
  add(home, {kind:'send', mailId:id, role:'fixture-b', by:'fixture-a', expectReply:true});
  if (reader) add(home, {kind:'mail-read', mailId:id, role:'fixture-b', by:reader});
};

test('이름 묶음이 다른 두 판독이 번갈아 읽어도 서로의 우편 상태를 버리지 않고 새 사건만 반영한다', () => {
  for (const [one, two] of [['', 'fixture-kyle'], ['fixture-kyle', 'fixture-other']]) {
    const home = homeOf();
    letter(home, 'm0', 'fixture-kyle');
    const first = {};
    for (const names of [one, two]) for (const view of Object.keys(viewOf)) {
      first[names + view] = withNames(names, () => readView(home, view)).info.mailGeneration;
    }
    for (let round = 1; round <= 3; round++) {
      letter(home, `m${round}`, ['fixture-kyle', 'fixture-other', null][round % 3]);
      for (const names of [one, two, one, two]) for (const view of Object.keys(viewOf)) {
        const label = `이름 '${names}' 영역 '${view}' ${round}회`;
        const {info, read} = withNames(names, () => readView(home, view));
        assert.equal(info.mailRebuilt, false, label);
        assert.equal(info.mailGeneration, first[names + view], label);
        assert.ok(info.mailApplied <= 2, `${label}: 새 사건만 반영`);
        assert.equal(info.mailCount, round + 1, label);
        // 읽음 판정은 자기 이름 묶음으로 한다: 다른 구획의 값이 섞이지 않는다.
        const readers = ['fixture-kyle', ...Array.from({length:round}, (_, i) =>
          ['fixture-kyle', 'fixture-other', null][(i + 1) % 3])];
        assert.deepEqual(read, readers.map(by => Number(by !== null && by === names)), label);
      }
    }
    for (const names of [one, two]) withNames(names, () => equal(home));
  }
});

test('이름 묶음이 다른 실제 두 프로세스가 번갈아 우편 목록과 감시 우편을 읽어도 다시 만들지 않는다', () => {
  const home = homeOf();
  letter(home, 'p0', 'fixture-kyle');
  const script = `import {readMailboxViewPage, withWatchMailboxViews} from './src/mail-view.mjs';
    const page = readMailboxViewPage(process.argv[1], {domain:'mailbox'});
    const watch = withWatchMailboxViews(process.argv[1], ({raw, projected}) => [raw.info, projected.info], () => []);
    console.log(JSON.stringify([page, ...watch].map(v =>
      ({rebuilt:v.mailRebuilt, applied:v.mailApplied, count:v.mailCount}))));`;
  const child = names => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, home], {encoding:'utf8',
      cwd:path.resolve(import.meta.dirname, '..'), env:{...process.env, KADAN_USER_NAMES:names}});
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  child('');child('fixture-kyle');
  let rebuilt = 0;
  for (let round = 1; round <= 3; round++) {
    letter(home, `p${round}`, null);
    for (const names of ['', 'fixture-kyle']) {
      const seen = child(names);
      console.log(`F04 ${round}회 이름='${names}' [우편함, 원문, 감시]`, JSON.stringify(seen));
      rebuilt += seen.filter(v => v.rebuilt).length;
      assert.ok(seen.every(v => v.count === round + 1));
    }
  }
  console.log(`F04 다시 만든 횟수 ${rebuilt}`);
  assert.equal(rebuilt, 0);
});

test('한쪽만 쓰다가 이름을 바꾸면 새로 만들고, 되돌리면 남은 상태를 이어 쓴다', () => {
  const home = homeOf();
  letter(home, 'c0', 'fixture-kyle');
  const before = withNames('fixture-kyle', () => readView(home, 'mailbox')).info;
  const changed = withNames('fixture-other', () => readView(home, 'mailbox')).info;
  assert.equal(changed.mailRebuilt, true);
  assert.notEqual(changed.mailGeneration, before.mailGeneration);
  const back = withNames('fixture-kyle', () => readView(home, 'mailbox')).info;
  assert.deepEqual([back.mailRebuilt, back.mailGeneration], [false, before.mailGeneration]);
  // 순서·중복만 다른 설정은 같은 묶음이다.
  const same = withNames('fixture-kyle, fixture-kyle,사람', () => readView(home, 'mailbox')).info;
  assert.deepEqual([same.mailRebuilt, same.mailGeneration], [false, before.mailGeneration]);
});

test('옛 단일 칸에서 올라올 때 기본 이름은 재생 0회, 다른 이름은 1회만 새로 만들고 옛 칸을 치운다', () => {
  const actors = JSON.stringify(['@user', 'fixture-kyle', '사람', '사용자'].sort());
  // 옛 코드는 이름과 무관하게 구획 이름이 영역 그대로인 한 칸에 썼다.
  const legacySlot = home => inCache(home, db => db.prepare(`UPDATE mail_view_meta SET
    value=json_set(value,'$.actors',?) WHERE domain IN ('','mailbox','watch')`).run(actors));
  const home = homeOf();
  letter(home, 'u0', 'fixture-kyle');
  for (const view of Object.keys(viewOf)) withNames('', () => readView(home, view));
  assert.deepEqual(partitions(home), ['', 'mailbox', 'watch'], '기본 이름의 구획 이름은 옛 칸과 같다');
  assert.equal(withNames('', () => readView(home, '')).info.mailRebuilt, false);
  legacySlot(home);
  for (const view of Object.keys(viewOf)) {
    const result = withNames('fixture-kyle', () => [readView(home, view), readView(home, view), readView(home, view)]);
    assert.deepEqual(result.map(v => v.info.mailRebuilt), [true, false, false], view);
    assert.deepEqual(result[2].read, [1]);
  }
  for (const table of mailTables) assert.ok(partitions(home, table).every(name => name.includes('\0')), table);
  // 재시작 순서가 엇갈려 옛 프로세스가 옛 칸을 다시 만들어도, 다음 새 프로세스의 첫 조회가 치우고 자기 구획은 그대로 쓴다.
  withNames('', () => readView(home, ''));legacySlot(home);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import {readMailboxViewPage} from './src/mail-view.mjs';
    console.log(readMailboxViewPage(process.argv[1]).mailRebuilt);`, home], {encoding:'utf8',
    cwd:path.resolve(import.meta.dirname, '..'), env:{...process.env, KADAN_USER_NAMES:'fixture-kyle'}});
  assert.equal(child.stdout.trim(), 'false', child.stderr);
  assert.ok(partitions(home).every(name => name.includes('\0')));
});

test('쓰지 않는 이름 묶음은 영역마다 최근 4개만 남고, 지금 쓰는 구획과 다른 영역은 지우지 않는다', t => {
  const home = homeOf();
  letter(home, 'l0', 'fixture-kyle');
  t.mock.timers.enable({apis:['Date'], now:Date.parse('2026-01-02T00:00:00Z')});
  const read = (names, view = 'mailbox') => {
    t.mock.timers.tick(11 * 60_000);
    return withNames(names, () => readView(home, view)).info.mailRebuilt;
  };
  read('');read('', '');read('n1');read('n2');read('n3');
  assert.equal(partitions(home).filter(name => name.startsWith('mailbox')).length, 4);
  assert.equal(read(''), false, '새 사건이 없어도 읽으면 최근에 쓴 것으로 남는다');
  assert.equal(read('n4'), true);
  assert.equal(partitions(home).filter(name => name.startsWith('mailbox')).length, 4);
  for (const table of mailTables) {
    assert.ok(partitions(home, table).every(name => partitions(home).includes(name)), `${table}에 남은 행 없음`);
  }
  assert.ok(partitions(home).includes(''), '다른 영역은 그대로');
  assert.deepEqual(['', 'n2', 'n3', 'n4'].map(names => read(names)), [false, false, false, false]);
  assert.equal(read('n1'), true, '가장 오래 안 쓴 구획만 치웠다');
});

test('구획이 여럿이어도 새 사건 없는 조회는 10분에 한 번만 쓰고, 하나뿐이면 쓰지 않는다', t => {
  const home = homeOf();
  letter(home, 'w0', null);
  t.mock.timers.enable({apis:['Date'], now:Date.parse('2026-01-02T00:00:00Z')});
  let saves = 0;
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    if (sql.includes('INSERT INTO mail_view_meta')) saves++;
    return prepare.call(this, sql);
  });
  const count = run => { saves = 0;run();return saves; };
  const read = names => withNames(names, () => readView(home, 'mailbox'));
  read('');
  t.mock.timers.tick(3_600_000);
  assert.equal(count(() => read('')), 0, '구획 하나');
  read('fixture-kyle');read('');
  assert.equal(count(() => { for (let i = 0; i < 5; i++) { read('');read('fixture-kyle'); } }), 0);
  t.mock.timers.tick(11 * 60_000);
  assert.equal(count(() => { for (let i = 0; i < 5; i++) { read('');read('fixture-kyle'); } }), 2);
});
