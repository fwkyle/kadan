// 교대할 때 후임과 하위 역할이 받는 안내(KDN-TODO-540·541·551·117·743).
// 바닥만 가짜고 원장(sqlite)·우편함·전송 판정(guardedSend)·원장의 by 덮어쓰기는 운영과 같다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {Handover} from '../src/handover.mjs';
import {effectiveWorkOwner, openTaskIds} from '../src/handover-state.mjs';
import {guardedSend} from '../src/cli.mjs';
import {appendLedger, readLedger, readMailBody, readMailboxLedger, resolveLedgerBy} from '../src/ledger.mjs';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {Mailbox, mailboxLetters} from '../src/mailbox.mjs';
import {mailReminderCandidates, readMailboxViewPage, withMailboxView} from '../src/mail-view.mjs';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const FROM = 'p-감독', TO = 'p-감독-2', CHILD = 'p-작업자', OTHER = 'q-감독';
const session = role => `kadan-${role}`;
const sha = value => createHash('sha256').update(value).digest('hex');
const failure = (code, delivery) => Object.assign(new Error(`시험 실패 ${code}`), {code, delivery});
const HOLD = () => failure('KADAN_HUMAN_ACTIVE', 'not-sent');

// f.fail(역할, 본문): 창에 붙이기 직전에 부른다. 오류를 돌려주면 그 오류로 멈춘다.
// f.onStep(이름): 원장 기록·전송·선임 종료마다 부른다(동시 소유 확인).
function fixture({existing = false} = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-handover-notice-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  const hierarchy = path.join(home, 'parents.json'), context = path.join(home, 'context.md');
  fs.writeFileSync(hierarchy, JSON.stringify({비서: '@user', [FROM]: '@user', [CHILD]: FROM, [OTHER]: '@user'}));
  fs.writeFileSync(context, '승인된 범위');
  const live = new Map(), env = {KADAN_ROLE: '비서', KADAN_HOME: home};
  const f = {home, hierarchy, context, live, env, delivered: [], fail: () => null, onStep: () => {}};
  const start = (role, pid) => {
    live.set(session(role), String(pid));
    appendLedger({kind: 'start', role, session: session(role), panePid: String(pid), floor: 'tmux', cmd: 'cat',
      cwd: home, by: '사람'}, home);
  };
  start(FROM, 10); start(CHILD, 20); start(OTHER, 40);
  if (existing) start(TO, 30);
  appendLedger({kind: 'send', role: FROM, session: session(FROM), taskId: 'card-a', by: '사람'}, home);
  const floor = {name: 'tmux', alive: s => live.has(s), pid: s => live.get(s),
    stop: s => { live.delete(s); f.onStep('선임 종료'); },
    send: (s, message) => {
      const role = s.slice('kadan-'.length), error = f.fail(role, message);
      if (error) throw error;
      f.delivered.push({role, message}); f.onStep(`전송 ${role}`);
    }};
  const h = new Handover({readTable: () => new Map([[process.pid, {ppid: 1}]]), home, floor, env, readEntries: () => readLedger(home), sleep: () => {},
    watchAlive: () => true,
    record: entry => {
      appendLedger({...entry, by: resolveLedgerBy({env: h.env})}, home);
      f.onStep(`기록 ${entry.phase ?? entry.kind}`);
    },
    start: role => start(role, 30),
    send: (role, message, pid) => guardedSend({floor, session: session(role), role, message, env: h.env, home,
      recordedPid: pid ?? readLedger(home).findLast(e => e.kind === 'start' && e.role === role)?.panePid})});
  const box = role => new Mailbox(home, role);
  const ask = (to, by) => box(to).send({by, message: `${by} 질문 ${Math.random()}`, expectReply: true}).mailId;
  const as = (role, run) => {
    const old = h.env;
    h.env = {...old, KADAN_ROLE: role};
    try { return run(); } finally { h.env = old; }
  };
  Object.assign(f, {h, box, ask, start});
  f.begin = () => (f.id = h.begin(FROM, {to: TO, hierarchy, context, atBoundary: true, existing}).id);
  f.accept = () => {
    const receipt = path.join(home, 'receipt.json');
    fs.writeFileSync(receipt, JSON.stringify({taskIds: ['card-a'], evidencePaths: [context], nextAction: '이어서'}));
    return as(TO, () => h.accept(f.id, receipt));
  };
  f.watch = () => appendLedger({kind: 'hierarchy-loaded', path: hierarchy, pid: 100,
    hash: sha(fs.readFileSync(hierarchy)), by: 'watch'}, home);
  f.finish = () => h.finish(f.id, {timeout: 0});
  // 다음 finish가 책임을 넘기고 선임을 끄는 자리까지.
  f.ready = () => { f.begin(); f.accept(); f.finish(); f.watch(); return f; };
  f.to = role => f.delivered.filter(x => x.role === role).map(x => x.message);
  f.rows = kind => readLedger(home).filter(e => e.kind === kind);
  f.letter = id => mailboxLetters(readMailboxLedger(home)).find(m => m.mailId === id);
  return f;
}
const STOPPED = /인계 중단: /;

// ── KDN-TODO-540 ──
const UNTIL = {
  prepared: f => f.begin(),
  accepted: f => { f.begin(); f.accept(); },
  'routes-pending': f => { f.begin(); f.accept(); f.finish(); },
};
for (const existing of [false, true]) for (const [phase, reach] of Object.entries(UNTIL)) {
  test(`540: ${phase}에서 abort하면 살아 있는 ${existing ? '기존 세션 ' : ''}후임에게 중단을 한 번 알리고, 다시 불러도 더 보내지 않는다`, () => {
    const f = fixture({existing}); reach(f);
    assert.equal(f.h.status(f.id).phase, phase);
    let recorded = null;
    f.onStep = step => { if (step === `전송 ${TO}`) recorded = f.rows('handover').at(-1).phase; };
    const result = f.h.abort(f.id);
    const notices = f.to(TO).filter(m => STOPPED.test(m));
    assert.equal(notices.length, 1);
    assert.ok(notices[0].includes(f.id)); assert.ok(notices[0].includes(FROM));
    assert.equal(recorded, 'aborted', '중단을 기록한 뒤에 알린다');
    assert.equal(result.phase, 'aborted');
    assert.deepEqual(f.h.status(f.id).successorNotice, {role: TO, sent: true});
    assert.match(result.warning, /후임 p-감독-2에게 중단을 알렸다/);
    f.h.abort(f.id);
    assert.equal(f.to(TO).filter(m => STOPPED.test(m)).length, 1);
    assert.ok(f.live.has(session(FROM)) && f.live.has(session(TO)), '양쪽 세션은 그대로다');
  });
}
const UNSENT = {
  '후임 세션 없음': [f => { f.live.delete(session(TO)); }, /세션 없음/],
  '후임이 다른 PID로 다시 뜸': [f => { f.start(TO, 31); }, /PID/],
  '창이 막힘(입력 보호)': [f => { f.fail = () => HOLD(); }, /KADAN_HUMAN_ACTIVE/],
  '전송 결과 불명': [f => { f.fail = () => failure('KADAN_SEND_LOST', 'unknown'); }, /KADAN_SEND_LOST/],
};
for (const [name, [arrange, reason]] of Object.entries(UNSENT))
  test(`540: 못 알려도 abort는 닫히고 이유가 상태와 출력에 남는다 — ${name}`, () => {
  const f = fixture(); f.begin(); f.accept(); arrange(f);
  const result = f.h.abort(f.id), saved = f.h.status(f.id);
  assert.equal(saved.phase, 'aborted');
  assert.equal(f.rows('handover').at(-1).phase, 'aborted');
  assert.equal(f.to(TO).filter(m => STOPPED.test(m)).length, 0);
  assert.equal(saved.successorNotice.sent, false);
  assert.match(saved.successorNotice.error, reason);
  assert.match(result.warning, /후임 p-감독-2에게 중단을 알리지 못했다/);
  assert.match(result.warning, reason);
  assert.equal(f.box(TO).list({all: true}).filter(m => m.transport === 'mailbox').length, 0, '우편함 보관으로 바꾸지 않는다');
});
test('540: 준비가 끝나기 전에 멈춘 인계와 후임 없이 닫는 인계는 중단을 보내지 않는다', () => {
  const f = fixture();
  f.h.start = () => { throw new Error('후임 시작 실패'); };
  assert.throws(f.begin, /선임 보존/);
  f.id = fs.readdirSync(path.join(f.home, 'handovers')).find(n => n.endsWith('.json')).slice(0, -5);
  f.h.abort(f.id);
  assert.equal(f.delivered.length, 0);
  assert.equal(f.h.status(f.id).successorNotice.sent, false);
  const g = fixture().ready();
  g.fail = role => role === TO ? HOLD() : null;
  assert.throws(g.finish); g.fail = () => null;
  g.live.delete(session(TO));
  const before = g.delivered.length, closed = g.h.abort(g.id);
  assert.ok(closed.closedWithoutSuccessor);
  assert.equal(g.delivered.length, before);
  assert.equal(closed.successorNotice, undefined);
});

// ── KDN-TODO-541 ──
test('541: 인수 문서에 업무·우편·결정을 보는 명령이 있고, 그 명령은 실제 CLI가 받는다', () => {
  const f = fixture(); f.begin();
  const packet = fs.readFileSync(f.h.status(f.id).packet, 'utf8');
  const commands = ['kadan work list --open', `kadan inbox to-reply --role ${FROM}`,
    'kadan decision list --status open'];
  for (const command of commands) assert.ok(packet.includes(command), command);
  assert.ok(packet.includes(`--role ${TO}`), '전환 뒤에는 후임 이름으로 본다');
  f.ask(FROM, OTHER);
  const env = {...process.env, KADAN_HOME: f.home, KADAN_WINDOW: 'none'};
  for (const command of commands) {
    const r = spawnSync(process.execPath, [CLI, ...command.split(' ').slice(1)], {env, encoding: 'utf8'});
    assert.equal(r.status, 0, `${command}: ${r.stderr}`);
    assert.ok(Array.isArray(JSON.parse(r.stdout)), command);
    if (command.includes('to-reply')) assert.equal(JSON.parse(r.stdout).length, 1);
  }
});

// ── KDN-TODO-551 ──
const reminded = f => withMailboxView(f.home,
  store => mailReminderCandidates(store).map(m => [m.currentRecipient, m.mailId]));
test('551: 하위 창이 보류면 수신자 변경 안내를 하위 우편함에 보관하고, 감시기의 미확인 우편 목록에 보인다', () => {
  const f = fixture().ready();
  f.fail = role => role === CHILD ? HOLD() : null;
  assert.equal(f.finish().phase, 'complete');
  const [notice, ...more] = f.h.status(f.id).childNotices;
  assert.equal(more.length, 0);
  assert.equal(notice.role, CHILD); assert.equal(notice.sent, false); assert.equal(notice.status, 'stored');
  const letter = f.box(CHILD).read(notice.mailId);
  assert.match(letter.body, /직속 감독 인계: p-감독 → p-감독-2/);
  assert.equal(letter.by, '비서'); assert.equal(letter.mailKind, 'report'); assert.equal(letter.read, false);
  assert.ok(reminded(f).some(([role, id]) => role === CHILD && id === notice.mailId));
  // 닫힌 뒤 다시 불러도 보관이 늘지 않는다.
  f.finish();
  assert.equal(f.box(CHILD).list({all: true}).length, 1);
});
test('551: 창이 비어 있으면 지금처럼 바로 넣고 모양도 그대로다', () => {
  const f = fixture().ready(); f.finish();
  assert.deepEqual(f.h.status(f.id).childNotices, [{role: CHILD, sent: true}]);
  assert.equal(f.rows('send').filter(e => e.transport === 'mailbox').length, 0);
});
const NOT_STORED = {
  'PID 불일치': f => { f.live.set(session(CHILD), '21'); },
  '세션 없음(보내는 순간)': f => { f.fail = role => role === CHILD ? failure('KADAN_SESSION_MISSING', 'not-sent') : null; },
  '전달 불명확': f => { f.fail = role => role === CHILD ? failure('KADAN_HUMAN_ACTIVE', 'unknown') : null; },
};
for (const [name, arrange] of Object.entries(NOT_STORED)) test(`551: ${name}은 보관으로 우회하지 않는다`, () => {
  const f = fixture().ready(); arrange(f);
  assert.equal(f.finish().phase, 'complete');
  const [notice] = f.h.status(f.id).childNotices;
  assert.equal(notice.sent, false); assert.ok(notice.error); assert.equal(notice.status, undefined);
  assert.equal(f.box(CHILD).list({all: true}).length, 0);
});

// ── KDN-TODO-117 ──
test('117-1: --existing=값은 종료 코드 2로 거절되고 아무것도 남기지 않는다', () => {
  const f = fixture(), before = readLedger(f.home).length;
  for (const command of ['swap', 'handover']) {
    const r = spawnSync(process.execPath, [CLI, command, FROM, '--to', TO, '--at-boundary', '--existing=x',
      '--hierarchy', f.hierarchy, '--context', f.context],
    {env: {...process.env, KADAN_HOME: f.home, KADAN_WINDOW: 'none'}, encoding: 'utf8'});
    assert.equal(r.status, 2, r.stderr); assert.match(r.stderr, /--existing=값 형태는 받지 않습니다/);
  }
  assert.equal(readLedger(f.home).length, before);
  assert.equal(fs.existsSync(path.join(f.home, 'handovers')), false);
});
// 우편함 계산과 디스크 우편 보기(두 영역)가 같은 답을 낸다.
function sameView(home) {
  for (const domain of [null, 'mailbox']) {
    const items = readMailboxViewPage(home, {domain, limit: 200}).items.reverse();
    assert.deepEqual(items, mailboxLetters(domain ? readMailboxLedger(home) : readLedger(home)));
  }
}
test('117-2: 인계로 묻는 쪽과 답할 쪽이 같은 후임이 된 질문만 닫고, 우편함 계산과 디스크 보기가 같다', () => {
  for (const warm of [true, false]) {
    const f = fixture({existing: true});
    const down = f.ask(TO, FROM), up = f.ask(FROM, TO);
    const outside = f.ask(FROM, OTHER), asked = f.ask(OTHER, FROM), foreign = f.ask(CHILD, OTHER);
    const self = f.ask(FROM, FROM), own = f.ask(TO, TO);
    const answered = f.ask(TO, FROM); f.box(FROM).send({by: TO, message: '답', replyTo: answered, replyFinal: true});
    if (warm) sameView(f.home); // 인계 전에 만든 보기를 이어 쓰는 길. 아니면 처음부터 만드는 길
    f.ready();
    for (const id of [down, up]) assert.equal(f.letter(id).replyStatus, 'waiting', '책임을 넘기기 전에는 닫지 않는다');
    assert.equal(f.finish().phase, 'complete');
    for (const id of [down, up]) {
      const letter = f.letter(id);
      assert.equal(letter.replyStatus, 'resolved'); assert.equal(letter.resolvedReason, '인계로 같은 담당이 됨');
      assert.equal(letter.resolvedMode, 'handover'); assert.equal(letter.resolvedBy, '비서');
      assert.equal(letter.finalReplyId, undefined);
    }
    for (const id of [outside, asked, foreign, self, own]) assert.equal(f.letter(id).replyStatus, 'waiting');
    assert.equal(f.letter(answered).replyStatus, 'answered');
    sameView(f.home);
    assert.deepEqual(f.h.status(f.id).replyWaitClose, {closed: [down, up], failed: []});
    const rows = readLedger(f.home), at = kind => rows.findIndex(kind);
    assert.ok(at(e => e.kind === 'mail-resolve') > at(e => e.kind === 'handover' && e.phase === 'transferred'));
    // 후임의 할 일 목록에서도 빠진다(보기가 최신일 때와 아닐 때 모두).
    assert.deepEqual(f.box(TO).list({view: 'to-reply'}).map(m => m.mailId).sort(), [outside, self, own].sort());
    const count = rows.length; f.finish();
    assert.equal(readLedger(f.home).length, count, '다시 불러도 닫는 줄이 늘지 않는다');
  }
});
test('117-2: 닫을 질문이 없으면 상태와 원장에 아무것도 더하지 않는다', () => {
  for (const arrange of [() => {}, f => f.ask(FROM, OTHER)]) {
    const f = fixture(); arrange(f); f.ready(); f.finish();
    const s = f.h.status(f.id);
    for (const key of ['replyWaitClose', 'questionsBetween']) assert.equal(key in s, false, key);
    assert.equal(f.rows('mail-resolve').length, 0);
  }
});
test('551: 보내기 전에 이미 꺼져 있던 하위는 건너뛰고 오류로도 남기지 않는다', () => {
  const f = fixture().ready(); f.live.delete(session(CHILD));
  assert.equal(f.finish().phase, 'complete');
  assert.deepEqual(f.h.status(f.id).childNotices, []);
  assert.equal(f.box(CHILD).list({all: true}).length, 0);
});
test('117-2: 책임이 넘어가기 전이거나 담당이 다르거나 근거가 빠진 닫기 줄은 두 계산 모두 무시한다', () => {
  const f = fixture({existing: true}), id = f.ask(TO, FROM), other = f.ask(OTHER, FROM);
  const close = extra => appendLedger({kind: 'mail-resolve', role: TO, mailId: id, by: '비서', mode: 'handover',
    handoverId: 'h', reason: '이유', ...extra}, f.home);
  close(); close({mailId: other, role: OTHER});
  appendLedger({kind: 'handover', phase: 'transferred', from: FROM, to: TO, handoverId: 'h', taskIds: [],
    by: '비서'}, f.home);
  const bad = [{mailId: other, role: OTHER}, {handoverId: ''}, {reason: ' '}, {role: FROM}, {by: ''}];
  for (const extra of bad) close(extra);
  for (const x of [id, other]) assert.equal(f.letter(x).replyStatus, 'waiting');
  sameView(f.home);
  close(); assert.equal(f.letter(id).replyStatus, 'resolved');
  sameView(f.home);
});
// 확정 기록 바로 앞에 끼워 넣는다: finish의 마지막 원장 읽기는 이미 끝난 뒤다.
function beforeTransfer(f, fn) {
  const record = f.h.record;
  f.h.record = entry => { if (entry.phase === 'transferred') fn(); return record(entry); };
}
test('117-2: 마지막으로 읽은 뒤 확정 직전에 들어온 질문도 닫고, 확정 전에 온 취소·최종 답장은 그대로 둔다', () => {
  const f = fixture({existing: true}).ready();
  const [first, cancelled, answered] = [f.ask(TO, FROM), f.ask(FROM, TO), f.ask(TO, FROM)];
  let late;
  beforeTransfer(f, () => {
    late = f.ask(FROM, TO);
    f.box(TO).cancel(cancelled, TO);
    f.box(FROM).send({by: TO, message: '답', replyTo: answered, replyFinal: true});
  });
  const s = f.finish();
  assert.equal(s.phase, 'complete');
  assert.deepEqual(s.replyWaitClose, {closed: [first, late], failed: []});
  assert.deepEqual([first, late, cancelled, answered].map(id => f.letter(id).replyStatus),
    ['resolved', 'resolved', 'cancelled', 'answered']);
  sameView(f.home);
});
test('117-2: 확정 뒤 닫기 전에 취소된 질문은 닫지 않는다', () => {
  const f = fixture({existing: true}).ready(), id = f.ask(TO, FROM);
  f.onStep = step => { if (step === '선임 종료') f.box(TO).cancel(id, TO); };
  assert.equal(f.finish().replyWaitClose, undefined);
  assert.equal(f.letter(id).replyStatus, 'cancelled');
});
test('117-2: 마지막 대조와 확정 기록 사이에 질문을 고르지 않는다(원장 읽기 바로 다음이 확정 기록이다)', () => {
  const f = fixture({existing: true}).ready(), steps = []; f.ask(TO, FROM);
  const {readEntries, record} = f.h, close = f.h.closeSelfQuestions.bind(f.h);
  f.h.readEntries = () => { steps.push('읽기'); return readEntries(); };
  f.h.record = entry => { steps.push(entry.phase ?? entry.kind); return record(entry); };
  f.h.closeSelfQuestions = s => { steps.push('고르기'); return close(s); };
  f.finish();
  assert.equal(steps[steps.indexOf('transferred') - 1], '읽기');
  assert.ok(steps.indexOf('고르기') > steps.indexOf('stop'), steps.join(' '));
  assert.equal(f.h.status(f.id).questionsBetween, undefined);
});
test('117-2: 원장에서 이 인계의 확정을 찾지 못하면 이유만 남기고 아무것도 닫지 않으며 인계는 끝난다', () => {
  const f = fixture({existing: true}).ready(), id = f.ask(TO, FROM), record = f.h.record;
  f.h.record = entry => record(entry.phase === 'transferred' ? {...entry, handoverId: 'other'} : entry);
  assert.equal(f.finish().phase, 'complete');
  assert.equal(f.letter(id).replyStatus, 'waiting');
  const {closed, failed: [failed, ...more]} = f.h.status(f.id).replyWaitClose;
  assert.deepEqual([closed, more, failed.mailId], [[], [], null]);
  assert.match(failed.reason, /책임 이전 기록을 찾지 못함/);
});
test('117-2: 둘째 줄을 쓰다 실패하면 첫 줄도 남지 않고 인계는 끝난다', () => {
  const f = fixture({existing: true}).ready(), ids = [f.ask(TO, FROM), f.ask(FROM, TO)], record = f.h.record;
  f.h.record = entry => {
    if (entry.kind === 'mail-resolve' && entry.mailId === ids[1]) throw new Error('둘째 줄 실패');
    return record(entry);
  };
  assert.equal(f.finish().phase, 'complete');
  assert.equal(f.rows('mail-resolve').length, 0);
  assert.deepEqual(ids.map(id => f.letter(id).replyStatus), ['waiting', 'waiting']);
  assert.deepEqual(f.h.status(f.id).replyWaitClose, {closed: [], failed: [{mailId: null, reason: '둘째 줄 실패'}]});
});

// ── 원장에는 확정이 있는데 상태 파일 저장이 실패한 인계(e70731dc-1) ──
function splitState() {
  const f = fixture({existing: true}).ready(), save = f.h.save;
  f.h.save = function (s) { if (s.phase === 'transferred') throw new Error('상태 저장 실패'); save.call(this, s); };
  assert.throws(f.finish, /상태 저장 실패/);
  f.h.save = save;
  assert.equal(f.h.status(f.id).phase, 'routes-pending');
  f.table = fs.readFileSync(f.hierarchy, 'utf8');
  return f;
}
const untouched = f => {
  assert.equal(fs.readFileSync(f.hierarchy, 'utf8'), f.table, '관계표를 되돌리지 않는다');
  assert.ok(!f.to(TO).some(message => STOPPED.test(message)), '책임이 안 넘어왔다고 알리지 않는다');
  assert.deepEqual(openTaskIds(readLedger(f.home), TO), ['card-a']);
};
test('확정 뒤 상태 저장이 실패해도 abort는 책임 이전 뒤로 다룬다: 되돌리지 않고 finish로 이어진다', () => {
  const f = splitState();
  assert.throws(() => f.h.abort(f.id, {sourceGone: true}), /--source-gone은 책임 이전 전에만 쓴다\(지금 transferred\)/);
  assert.throws(() => f.h.abort(f.id), /책임 이전 후 abort 불가.*finish로 이어가라/);
  assert.ok(f.live.has(session(FROM))); untouched(f);
  assert.equal(f.finish().phase, 'complete');
  assert.ok(!f.live.has(session(FROM))); untouched(f);
  assert.equal(f.rows('handover').filter(e => e.phase === 'transferred').length, 1);
  assert.equal(f.rows('handover').filter(e => e.phase === 'aborted').length, 0);
});
test('확정 뒤 상태 저장이 실패했으면 abort 없이 finish만 불러도 이어지고 확정을 다시 적지 않는다', () => {
  const f = splitState();
  assert.equal(f.finish().phase, 'complete'); untouched(f);
  assert.equal(f.rows('handover').filter(e => e.phase === 'transferred').length, 1);
  assert.equal(f.to(TO).filter(message => message.includes('인계 전환 완료')).length, 1);
});
test('확정 뒤 상태 저장이 실패하고 후임도 없으면 abort는 후임 없이 닫는다', () => {
  const f = splitState(); f.live.delete(session(TO));
  assert.match(f.h.abort(f.id).warning, /후임 없이 닫음/); untouched(f);
  assert.equal(f.rows('handover').at(-1).withoutSuccessor, true);
});
test('routes-pending 앞 단계인데 원장에 이 인계의 확정이 있으면 abort를 거절한다. 다른 인계의 확정은 상관없다', () => {
  for (const step of ['prepared', 'accepted']) {
    const f = fixture(); f.begin(); if (step === 'accepted') f.accept();
    const transferred = extra => appendLedger({kind: 'handover', phase: 'transferred', handoverId: f.id, from: FROM,
      to: TO, taskIds: [], by: '비서', ...extra}, f.home);
    transferred({});
    const before = readLedger(f.home).length;
    for (const sourceGone of [false, true])
      assert.throws(() => f.h.abort(f.id, {sourceGone}), new RegExp(`이미 ${TO}에게 넘어갔는데 인계 상태는 ${step}`));
    assert.equal(f.h.status(f.id).phase, step);
    assert.equal(readLedger(f.home).length, before);
  }
  const f = fixture(); f.begin();
  appendLedger({kind: 'handover', phase: 'transferred', handoverId: 'other', from: OTHER, to: 'q-감독-2', taskIds: [],
    by: '비서'}, f.home);
  assert.equal(f.h.abort(f.id).phase, 'aborted');
});

// ── 새 안내가 끼어도 두 역할이 같은 일을 동시에 맡는 틈은 없다 ──
test('불변식: 원장 기록·전송·선임 종료의 모든 순간에 카드와 업무의 담당은 정확히 한 역할이고, 선임은 넘긴 뒤에만 꺼진다', () => {
  const work = {key: 'p/work', owner: FROM, at: '2020-01-01T00:00:00.000Z'};
  const scenarios = {
    '끝까지 인계': [f => { f.ready(); f.finish(); }, TO],
    '하위 창 보류': [f => { f.ready(); f.fail = role => role === CHILD ? HOLD() : null; f.finish(); }, TO],
    '전환 편지 보류 뒤 이어감': [f => {
      f.ready(); f.fail = role => role === TO ? HOLD() : null;
      assert.throws(f.finish); f.fail = () => null; f.finish();
    }, TO],
    'prepared에서 중단': [f => { f.begin(); f.h.abort(f.id); }, FROM],
    'routes-pending에서 중단': [f => { f.begin(); f.accept(); f.finish(); f.h.abort(f.id); }, FROM],
    '중단 통지 실패': [f => { f.begin(); f.fail = () => HOLD(); f.h.abort(f.id); }, FROM],
  };
  for (const existing of [false, true]) for (const [name, [run, last]] of Object.entries(scenarios)) {
    const f = fixture({existing}), steps = [];
    f.ask(TO, FROM);
    f.onStep = step => {
      const rows = readLedger(f.home), owners = [FROM, TO].filter(role => openTaskIds(rows, role).includes('card-a'));
      const moved = rows.some(e => e.kind === 'handover' && e.phase === 'transferred');
      assert.deepEqual(owners, [moved ? TO : FROM], `${name}: ${step}`);
      assert.equal(effectiveWorkOwner(work, rows), moved ? TO : FROM, `${name}: ${step}`);
      assert.ok(moved || f.live.has(session(FROM)), `${name}: ${step} — 넘기기 전에 선임이 꺼졌다`);
      if (step === `전송 ${TO}` && f.to(TO).at(-1).includes('인계 전환 완료'))
        assert.ok(!f.live.has(session(FROM)), '선임이 꺼진 뒤에만 이어가라고 한다');
      steps.push(step);
    };
    run(f);
    assert.ok(steps.length > 1, name);
    assert.deepEqual(openTaskIds(readLedger(f.home), last), ['card-a'], name);
  }
});

// ── KDN-TODO-743 ──
test('743: 슈퍼감독 후임 거절 문구는 막힌 take가 아니라 되는 방법을 안내한다', () => {
  const f = fixture({existing: true});
  fs.writeFileSync(path.join(f.home, 'role-instructions.json'), JSON.stringify({version: 1, roles: {[FROM]: 'super'}}));
  assert.throws(f.begin, error => {
    assert.match(error.message, /kadan start <이름> --profile super --cmd <명령> --reason <이유>/);
    assert.match(error.message, /kadan refresh/);
    assert.match(error.message, /살아 있는 슈퍼감독이 없을 때만 kadan take <이름> --profile super/);
    return true;
  });
});
test('전송 본문은 저장된 우편으로도 읽힌다(중단 안내)', () => {
  const f = fixture(); f.begin(); f.h.abort(f.id);
  const row = f.rows('send').findLast(e => e.role === TO);
  assert.match(readMailBody(row.digest, f.home), STOPPED);
});
