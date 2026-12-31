// Why: 감시기 기록 한 줄만 끼어도 card progress·mail·inbox ack가 쓰기 잠금을 쥔 채 원장 전체를 다시 읽어(2.0~6.7초)
// 다른 명령이 database is locked로 실패했다(2026-12-22 실측, TODO:KDN-TODO-769). 잠금 밖 계산과 잠금 사이에 줄을 하나씩 끼워
// (1) 무관한 줄이면 잠금 안 전체 읽기가 0회이고 (2) 관련된 줄·판정할 수 없는 줄이면 반드시 다시 계산해 옛 판정으로 쓰지 않는지 본다.
// 방법: 첫 BEGIN IMMEDIATE 직전에 줄을 붙이고(제품 코드에 시험용 고리를 두지 않는다), 잠금 안에서 도는 전체 읽기 쿼리를 센다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync, StatementSync} from 'node:sqlite';
import {appendStream, createDatabase, prepareOutsideLock, readStream, storagePath, storageTransaction,
  storageVersion, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {ledgerStreams} from '../src/ledger-domains.mjs';
import {CardStore} from '../src/card-store.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {Mailbox} from '../src/mailbox.mjs';
import {DecisionStore} from '../src/decisions.mjs';
import {claimTurnReturn, planTurnReturn} from '../src/mail-turn-return.mjs';
import {closeReplyWaits} from '../src/work-reply-wait-close.mjs';
import {rowsAffect} from '../src/ledger-delta.mjs';

const OWNER = 'p-감독', WORKER = 'p-작업자', HEIR = 'p-후임', SUPER = 'p-슈퍼감독', CHIEF = 'p-총괄';
const SUPER2 = 'p-슈퍼감독-2', SUPER3 = 'p-슈퍼감독-3';
const FULL = ['ledger.jsonl', 'tasks/events.jsonl', 'mail/events.jsonl', 'system/events.jsonl',
  'decisions/events.jsonl'];

// fn을 돌리는 동안 첫 쓰기 잠금 직전에 gap을 한 번 부르고, 잠금 안에서 돈 전체 읽기 수를 돌려준다.
function withGap(t, gap, fn) {
  const {exec, prepare} = DatabaseSync.prototype, {all, iterate} = StatementSync.prototype;
  const raw = {exec, prepare, all, iterate};
  const sqlOf = new WeakMap();
  let pending = gap, locked = false, fullReads = 0, gaps = 0;
  const count = (statement, args) => {
    const sql = sqlOf.get(statement) ?? '';
    if (locked && (/FROM events WHERE (stream IN \([^)]*\) AND )?stream=\?/.test(sql) && args.some(arg => FULL.includes(arg))
      || /GLOB 'cards\/\*\/\*\/events\.jsonl'|SELECT stream FROM heads ORDER BY stream/.test(sql))) fullReads++;
  };
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (/^BEGIN IMMEDIATE/.test(sql)) {
      if (pending) { const run = pending; pending = null; gaps++; run(); fullReads = 0; }
      const out = raw.exec.call(this, sql); locked = true; return out;
    }
    if (/^(COMMIT|ROLLBACK)/.test(sql)) locked = false;
    return raw.exec.call(this, sql);
  });
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql, ...rest) {
    const statement = raw.prepare.call(this, sql, ...rest); sqlOf.set(statement, sql); return statement;
  });
  t.mock.method(StatementSync.prototype, 'all', function (...args) {
    count(this, args); return raw.all.apply(this, args);
  });
  t.mock.method(StatementSync.prototype, 'iterate', function (...args) {
    count(this, args); return raw.iterate.apply(this, args);
  });
  let value, error = null;
  try { value = fn(); } catch (e) { error = e; } finally { t.mock.restoreAll(); }
  assert.equal(gaps, 1, '줄을 끼울 자리를 한 번 지났다');
  return {value, error, fullReads};
}

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-lock-narrow-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  const cards = new CardStore(home), works = new WorkStore(home);
  const decisions = new DecisionStore(home, {notify: () => {}, userNotify: () => null, threadNote: () => {}});
  const card = (repo, id, role = WORKER) => {
    cards.create({repo, id, repoPath: home, body: `# ${id}`});
    cards.update(`${repo}/${id}`, {status: 'assigned', scope: '범위', board: 'p', role, rallyId: 'r', rallyTitle: '묶음',
      rallyRound: '1', rallyStep: 'implementation'}, {revision: 1, note: '발령'});
  };
  const work = id => works.create({key: `r/${id}`, title: id, goal: 'g', scope: 's', acceptance: 'a',
    owner: OWNER, repoPath: home});
  const change = (id, action, fields) => works.change(`r/${id}`, action, fields,
    {revision: works.get(`r/${id}`).revision, by: OWNER, note: '변경'});
  const link = (id, execution) => change(id, 'link', {execution, phase: 'implementation', round: 1});
  const ask = (extra = {}) => new Mailbox(home, WORKER)
    .send({by: OWNER, message: `질문 ${Math.random()}`, expectReply: true, ...extra}).mailId;
  const rows = kind => readLedger(home).filter(e => e.kind === kind);
  const say = entry => appendLedger(entry, home);
  const handover = (from, to, taskIds = []) =>
    say({kind: 'handover', phase: 'transferred', from, to, taskIds, handoverId: `h-${from}-${to}`});
  card('r', 'a'); card('r', 'other', HEIR); work('w'); work('elsewhere'); link('w', 'r/a');
  say({kind: 'start', role: CHIEF, session: `kadan-${CHIEF}`, panePid: 1, roleProfile: 'super'});
  const stray = new Mailbox(home, 'q-무관').send({by: 'q-보낸이', message: '무관한 우편', expectReply: true}).mailId;
  return {home, cards, works, decisions, card, work, change, link, ask, rows, say, handover, stray};
}

// 모든 경로에 똑같이 끼워 보는 무관한 줄.
const unrelated = {
  '감시 순회': f => f.say({kind: 'watch-cycle', by: 'watch', roles: 3}),
  '무관한 경보': f => f.say({kind: 'alert', type: 'quiet', role: 'q-무관', by: 'watch'}),
  '다른 우편의 재알림': f =>
    f.say({kind: 'watch-mail-reminder', action: 'result', delivery: 'sent', mailId: f.stray, role: 'q-무관'}),
  '다른 카드 이력': f => f.cards.update('r/other', {}, {revision: 2, note: '다른 카드 메모'}),
  '다른 업무 이력': f => f.change('elsewhere', 'update', {progress: '다른 업무'}),
  '다른 우편·읽음·취소': f => {
    new Mailbox(f.home, 'q-무관').send({by: 'q-보낸이', message: '또 다른 우편'});
    new Mailbox(f.home, 'q-무관').acknowledge(f.stray, 'q-무관');
    new Mailbox(f.home, 'q-보낸이').cancel(f.stray, 'q-보낸이');
  },
  '다른 카드 발령(send+dispatch)과 계획': f => {
    f.say({kind: 'plan', board: 'q', tasks: ['other']});
    f.say({kind: 'send', role: 'q-무관', by: 'q-보낸이', taskId: 'other', executionKey: 'r/other',
      digest: 'd-other', bytes: 1});
  },
  '설명·감시 원문·카드 설명': f => {
    appendStream(f.home, 'explain-ai.jsonl', {kind: 'explain-call'});
    appendStream(f.home, 'watch-context/abc.jsonl', {kind: 'watch-ai-context'});
    appendStream(f.home, 'cards/r/a/briefs.jsonl', {note: '설명'});
  },
};
// 판정할 수 없어 다시 계산해야 하는 줄.
const unjudgeable = {
  '모르는 종류': f => f.say({kind: 'brand-new-kind'}),
  '모르는 영역': f => appendStream(f.home, 'brand-new/events.jsonl', {kind: 'watch-cycle'}),
  '객체가 아닌 줄': f => appendStream(f.home, 'explain-ai.jsonl', 'text'),
  '순번이 어긋난 다른 카드 줄': f => appendStream(f.home, 'cards/r/zz/events.jsonl', {key: 'r/zz', id: 'zz', revision: 7}),
  'id가 주소와 다른 다른 카드 줄': f => aliasCard(f, 'a'),
  'id가 없는 다른 카드 줄': f => aliasCard(f, undefined),
  '주소 글자가 틀린 카드 줄': f =>
    appendStream(f.home, 'cards/r/z z/events.jsonl', {key: 'r/z z', id: 'z z', revision: 1}),
  '실행 목록이 없는 업무 줄': f =>
    appendStream(f.home, 'works/r/zz/events.jsonl', {key: 'r/zz', revision: 1, mailRefs: []}),
  '실행 목록에 null이 든 업무 줄': f => appendStream(f.home, 'works/r/zz/events.jsonl',
    {key: 'r/zz', revision: 1, mailRefs: [], executions: [null]}),
  '우편 목록이 없는 업무 줄': f =>
    appendStream(f.home, 'works/r/zz/events.jsonl', {key: 'r/zz', revision: 1, executions: []}),
};
// 다른 카드(r/other)의 다음 이력을 id만 바꿔 넣는다.
function aliasCard(f, id) {
  const {history, body, path: file, ...last} = f.cards.get('r/other');
  appendStream(f.home, 'cards/r/other/events.jsonl', {...last, id, revision: last.revision + 1});
}
// 원장을 읽는 경로는 다시 계산하면서 원장 손상으로 거절한다(예전과 같다).
const damaged = {
  '저장 순번이 건너뛴 줄': f => appendStream(f.home, 'system/events.jsonl', {kind: 'watch-cycle', _ledgerOrder: 9999}),
  '저장 순번이 없는 줄': f => appendStream(f.home, 'system/events.jsonl', {kind: 'watch-cycle'}),
  '저장 순번이 거꾸로 간 줄': f => appendStream(f.home, 'system/events.jsonl', {kind: 'watch-cycle', _ledgerOrder: 1}),
  'broken 표시가 있는 줄': f =>
    appendStream(f.home, 'system/events.jsonl', {kind: 'watch-cycle', broken: true, _ledgerOrder: 9999}),
  '짝 없는 발령': f => {
    const last = Math.max(...FULL.slice(1, 4).map(stream => lastOrder(f.home, stream)));
    appendStream(f.home, 'tasks/events.jsonl',
      {kind: 'dispatch', taskId: 'other', mailId: 'm-x', dispatchId: 'm-x', _ledgerOrder: last + 1});
  },
  '우편 없는 자동 완료': f => {
    const last = Math.max(...FULL.slice(1, 4).map(stream => lastOrder(f.home, stream)));
    appendStream(f.home, 'tasks/events.jsonl',
      {kind: 'done', role: 'q', taskId: 'other', result: 'ok', completionMailId: 'none', _ledgerOrder: last + 1});
  },
};
function lastOrder(home, stream) {
  const db = new DatabaseSync(storagePath(home), {readOnly: true});
  try {
    const head = db.prepare('SELECT payload FROM heads WHERE stream=?').get(stream);
    return JSON.parse(head?.payload ?? '{}')._ledgerOrder ?? 0;
  } finally { db.close(); }
}

const progress = f => f.cards.update('r/a', {activity: 'running'}, {revision: 2, by: WORKER, note: '시작'});
const reply = (f, replyTo) => new Mailbox(f.home, OWNER).send({by: WORKER, message: '최종 답', replyTo, replyFinal: true});
const finalReply = (f, replyTo) => reply(f, replyTo);
const isDone = pattern => (out, f, ctx) => { assert.match(String(out.error?.message), pattern); };
const fine = out => assert.equal(out.error, null, out.error?.stack);

// 경로마다: 준비(prepare) → 명령(run) → 성공 확인(ok), 그리고 관련된 줄과 그때의 기대 결과(related).
const paths = {
  'card progress': {
    run: progress, ok: (out, f) => assert.equal(f.cards.get('r/a').activity, 'running'),
    related: {
      '확정 인계': [f => f.handover(WORKER, HEIR, ['r/a']), isDone(/배정된 역할에서만/)],
      '이 카드의 새 이력': [f => f.cards.update('r/a', {status: 'hold'}, {revision: 2, note: '보류'}), isDone(/카드가 변경됨/)],
      '새 카드 등록': [f => f.cards.create({repo: 'r2', id: 'a', repoPath: f.home, body: '# 같은 짧은 ID'}), fine],
    },
  },
  'mail 저장(업무·실행 연결)': {
    run: f => new Mailbox(f.home, '비서').send({by: WORKER, message: '보고', workKey: 'r/w', executionKey: 'r/a'}),
    ok: (out, f) => assert.equal(f.rows('send').at(-1).workKey, 'r/w'),
    related: {
      '업무에서 실행이 빠짐': [f => f.change('w', 'unlink', {execution: 'r/a'}), isDone(/해당 업무에 연결된 실행이 아닙니다/)],
      '이 카드의 새 이력': [f => f.cards.update('r/a', {}, {revision: 2, note: '메모'}), fine],
      '확정 인계': [f => f.handover(WORKER, HEIR), fine],
      '역할 시작': [f => f.say({kind: 'start', role: 'q', session: 'kadan-q'}), fine],
      '역할 종료': [f => f.say({kind: 'stop', role: 'q', session: 'kadan-q'}), fine],
    },
    settled: {'다른 저장소의 새 카드 등록': [f => f.card('r2', 'n'), fine]},
  },
  'mail 저장(실행만 연결, 업무는 추론)': {
    prepare: f => { f.card('r', 'solo'); return {}; },
    run: f => new Mailbox(f.home, '비서').send({by: WORKER, message: '보고', executionKey: 'r/solo'}),
    ok: (out, f) => assert.equal(f.rows('send').at(-1).workKey, undefined),
    related: {
      '다른 업무에 그 실행이 새로 연결됨': [f => f.link('elsewhere', 'r/solo'),
        (out, f) => { fine(out); assert.equal(f.rows('send').at(-1).workKey, 'r/elsewhere'); }],
    },
  },
  'mail 최종 답장': {
    prepare: f => ({id: f.ask()}), run: (f, {id}) => reply(f, id),
    ok: (out, f) => assert.equal(f.rows('send').at(-1).replyFinal, true),
    related: {
      '원본 취소': [(f, {id}) => new Mailbox(f.home, OWNER).cancel(id, OWNER), isDone(/취소된 우편/)],
      '원본 닫힘': [(f, {id}) => new Mailbox(f.home, WORKER).resolve(id, WORKER, '구두 답'), isDone(/이미 닫힌 우편/)],
      '원본의 다른 최종 답장': [(f, {id}) => finalReply(f, id), isDone(/이미 최종 답변/)],
      '원본 읽음': [(f, {id}) => new Mailbox(f.home, WORKER).acknowledge(id, WORKER), fine],
      '원본 수신자의 인계': [f => f.handover(WORKER, HEIR), isDone(/현재 책임자 p-후임/)],
      '원본 발신자의 인계': [f => f.handover(OWNER, HEIR),
        (out, f) => { fine(out); assert.equal(out.value.recipient, HEIR); }],
    },
  },
  'mail 답장(지문으로 가리킴)': {
    prepare: f => { const id = f.ask(); return {id, digest: f.rows('send').find(e => e.mailId === id).digest}; },
    run: (f, {digest}) => reply(f, digest),
    ok: (out, f, {digest}) => assert.equal(f.rows('send').at(-1).replyTo, digest),
    related: {
      '같은 지문의 새 우편': [(f, {digest}) =>
        f.say({kind: 'send', transport: 'mailbox', role: 'q', by: 'q2', digest, bytes: 1}),
        isDone(/고유한 원본 우편 ID/)],
      '우편 ID로 붙은 취소': [(f, {id}) => new Mailbox(f.home, OWNER).cancel(id, OWNER), isDone(/취소된 우편/)],
    },
  },
  'inbox ack': {
    prepare: f => ({id: f.ask()}), run: (f, {id}) => new Mailbox(f.home, WORKER).acknowledge(id, WORKER),
    ok: (out, f, {id}) => assert.equal(f.rows('mail-read').filter(e => e.mailId === id).length, 1),
    related: {
      '이미 읽음': [(f, {id}) => new Mailbox(f.home, WORKER).acknowledge(id, WORKER),
        (out, f, {id}) => {
          fine(out); assert.equal(f.rows('mail-read').filter(e => e.mailId === id).length, 1, '읽음은 한 줄');
        }],
      '수신자의 인계': [f => f.handover(WORKER, HEIR), isDone(/우편 없음|수신한 우편만/)],
      '역할 시작': [f => f.say({kind: 'start', role: WORKER, session: `kadan-${WORKER}`}), fine],
      '역할 종료': [f => f.say({kind: 'stop', role: WORKER, session: `kadan-${WORKER}`}), fine],
      '대상을 모르는 읽음': [f => f.say({kind: 'mail-read', role: 'q'}), fine],
    },
  },
  'inbox cancel': {
    prepare: f => ({id: f.ask()}), run: (f, {id}) => new Mailbox(f.home, OWNER).cancel(id, OWNER),
    ok: (out, f, {id}) => assert.equal(f.rows('mail-cancel').filter(e => e.mailId === id).length, 1),
    related: {
      '최종 답장 도착': [(f, {id}) => finalReply(f, id), isDone(/이미 최종 답변/)],
      '닫힘': [(f, {id}) => new Mailbox(f.home, WORKER).resolve(id, WORKER, '구두 답'), isDone(/이미 답 없이 닫힌/)],
    },
  },
  'inbox resolve': {
    prepare: f => ({id: f.ask()}), run: (f, {id}) => new Mailbox(f.home, WORKER).resolve(id, WORKER, '구두 답'),
    ok: (out, f, {id}) => assert.equal(f.rows('mail-resolve').filter(e => e.mailId === id).length, 1),
    related: {
      '취소': [(f, {id}) => new Mailbox(f.home, OWNER).cancel(id, OWNER), isDone(/답변 대기를 취소한/)],
      '최종 답장 도착': [(f, {id}) => finalReply(f, id), isDone(/이미 최종 답변/)],
    },
  },
  '업무 마감 답 대기 닫기': {
    prepare: f => {
      const id = f.ask({workKey: 'r/w'});
      // 마감 기록만 남긴다(마감 명령 전체를 돌리면 답 대기가 먼저 닫힌다).
      const {history, ...last} = f.works.get('r/w');
      appendStream(f.home, 'works/r/w/events.jsonl', {...last, status: 'done', revision: last.revision + 1});
      return {id, revision: last.revision + 1};
    },
    run: (f, {id, revision}) => closeReplyWaits(f.home, {items: [{mailId: id, execution: null}]},
      {workKey: 'r/w', action: 'complete', by: OWNER, closedRevision: revision}),
    ok: (out, f, {id}) => assert.deepEqual(out.value, {closed: [{mailId: id, role: WORKER}], failed: []}),
    related: {
      '답 대기 취소': [(f, {id}) => new Mailbox(f.home, OWNER).cancel(id, OWNER),
        out => assert.deepEqual(out.value.closed, [])],
      '최종 답장 도착': [(f, {id}) => finalReply(f, id), out => assert.deepEqual(out.value.closed, [])],
      '수신자의 인계': [f => f.handover(WORKER, HEIR), out => assert.equal(out.value.closed[0].role, HEIR)],
    },
    settled: { // 업무는 잠금 안에서 최신을 읽으므로 우편함을 다시 읽지 않고도 거절한다
      '업무 다시 열림': [f => f.works.change('r/w', 'reopen', {},
        {revision: f.works.get('r/w').revision, by: '사람', note: '다시'}),
        out => { assert.deepEqual(out.value.closed, []); assert.match(out.value.failed[0].reason, /다시 열려/); }],
      '마감 뒤 업무 판이 바뀜': [(f, {revision}) => {
        const {history, ...last} = f.works.get('r/w');
        appendStream(f.home, 'works/r/w/events.jsonl', {...last, revision: revision + 1});
      }, out => { assert.deepEqual(out.value.closed, []); assert.match(out.value.failed[0].reason, /기록이 바뀌어/); }],
    },
  },
  '차례 반환': {
    prepare: f => {
      f.change('w', 'update', {turnOwner: WORKER});
      const plan = planTurnReturn(f.home, {sender: WORKER, by: WORKER, recipient: OWNER, workKey: 'r/w'});
      return {plan, warnings: []};
    },
    run: (f, {plan, warnings}) => claimTurnReturn(f.home, plan, {warn: line => warnings.push(line)}),
    ok: (out, f) => { assert.ok(out.value); assert.equal(f.works.get('r/w').turnOwner, OWNER); },
    related: {
      '책임자의 인계': [f => f.handover(OWNER, HEIR),
        (out, f) => { assert.equal(out.value, null); assert.equal(f.works.get('r/w').turnOwner, WORKER); }],
    },
    settled: {
      '이 업무의 진행 메모': [f => f.change('w', 'update', {progress: '진행 메모'}), (out, f) => {
        assert.ok(out.value); assert.equal(f.works.get('r/w').turnOwner, OWNER);
        assert.equal(f.works.get('r/w').progress, '진행 메모');
      }],
      '이 업무의 차례가 이미 바뀜': [f => f.change('w', 'update', {turnOwner: HEIR}),
        (out, f) => { assert.equal(out.value, null); assert.equal(f.works.get('r/w').turnOwner, HEIR); }],
    },
    // 손상이면 던지지 않고 차례를 그대로 둔다.
    refused: (out, f) => { assert.equal(out.value, null); assert.equal(f.works.get('r/w').turnOwner, WORKER); },
  },
  'decision cancel(이름 슈퍼)': {
    prepare: f => ({d: f.decisions.request(null, {question: '합칠까요?', chat: true}, SUPER)}),
    run: (f, {d}) => f.decisions.cancel(d.id, {revision: 1, reason: '취소'}, SUPER),
    ok: out => assert.equal(out.value.status, 'cancelled'),
    related: {
      '사용자 답변': [(f, {d}) => f.decisions.answer(d.id, {revision: 1, text: '네'}, '사람'), isDone(/요청 상태\/버전 변경/)],
      '다른 결정 등록': [f => f.decisions.request(null, {question: '다른 질문', chat: true}, SUPER), fine],
    },
    skipDamaged: true, // 원장을 검증하지 않는 경로다(예전과 같다). 다시 읽기만 확인한다.
  },
  'decision cancel(프로필 슈퍼)': {
    prepare: f => ({d: f.decisions.request(null, {question: '합칠까요?', chat: true}, CHIEF)}),
    run: (f, {d}) => f.decisions.cancel(d.id, {revision: 1, reason: '취소'}, CHIEF),
    ok: out => assert.equal(out.value.cancelledProfile, 'super'),
    related: {
      '취소한 쪽의 새 시작(프로필 변경)': [f =>
        f.say({kind: 'start', role: CHIEF, session: `kadan-${CHIEF}`, roleProfile: 'worker'}),
        out => { fine(out); assert.equal(out.value.cancelledProfile, undefined); }],
    },
    skipDamaged: true,
  },
  'decision cancel(넘겨받은 후임 슈퍼)': {
    prepare: f => {
      const d = f.decisions.request(null, {question: '합칠까요?', chat: true}, SUPER);
      f.handover(SUPER, SUPER2);
      return {d};
    },
    run: (f, {d}) => f.decisions.cancel(d.id, {revision: 1, reason: '취소'}, SUPER2),
    ok: out => assert.deepEqual([out.value.status, out.value.cancelledBy], ['cancelled', SUPER2]),
    related: {
      '다음 후임에게 다시 넘김': [f => f.handover(SUPER2, SUPER3), isDone(/요청자 또는 사용자만/)],
      '선임에게 되돌려줌': [f => f.handover(SUPER2, SUPER), isDone(/요청자 또는 사용자만/)],
      '두 갈래가 됨': [f => f.handover(SUPER, SUPER3), isDone(/요청자 또는 사용자만/)],
      '사용자 답변': [(f, {d}) => f.decisions.answer(d.id, {revision: 1, text: '네'}, '사람'), isDone(/요청 상태\/버전 변경|요청자 또는/)],
    },
  },
};

for (const [name, spec] of Object.entries(paths)) {
  const attempt = (t, gap) => {
    const f = fixture(), context = spec.prepare?.(f) ?? {};
    return {f, context, out: withGap(t, () => gap(f, context), () => spec.run(f, context))};
  };
  test(`${name}: 무관한 줄이 끼면 잠금 안 전체 읽기 0회로 그대로 기록한다`, t => {
    for (const [label, gap] of Object.entries(unrelated)) {
      const {f, context, out} = attempt(t, gap);
      assert.equal(out.error, null, `${label}: ${out.error?.stack}`);
      assert.equal(out.fullReads, 0, label);
      spec.ok(out, f, context);
    }
  });
  test(`${name}: 관련된 줄이 끼면 다시 계산하고 옛 판정으로 쓰지 않는다`, t => {
    for (const [label, [gap, check]] of Object.entries(spec.related)) {
      const {f, context, out} = attempt(t, gap);
      assert.ok(out.fullReads > 0, `${label}: 다시 읽었다`);
      check(out, f, context);
    }
  });
  if (spec.settled) test(`${name}: 잠금 안에서 최신을 따로 읽는 것의 새 줄에는 원장을 다시 읽지 않는다`, t => {
    for (const [label, [gap, check]] of Object.entries(spec.settled)) {
      const {f, context, out} = attempt(t, gap);
      assert.equal(out.fullReads, 0, label);
      check(out, f, context);
    }
  });
  test(`${name}: 판정할 수 없는 줄이 끼면 다시 계산한다`, t => {
    for (const [label, gap] of Object.entries(unjudgeable)) {
      assert.ok(attempt(t, gap).out.fullReads > 0, label);
    }
    for (const [label, gap] of Object.entries(damaged)) {
      const {f, context, out} = attempt(t, gap);
      assert.ok(out.fullReads > 0, label);
      if (spec.skipDamaged) fine(out);
      else if (spec.refused) spec.refused(out, f, context);
      else assert.match(String(out.error?.message ?? out.value?.failed?.[0]?.reason), /손상|누락/, label);
    }
  });
}

test('card progress는 완료 사건과 자동 결과 우편의 연결이 깨진 원장을 여전히 거절한다', () => {
  for (const label of ['우편 없는 자동 완료', '완료 없는 결과 우편']) {
    const f = fixture();
    if (label === '우편 없는 자동 완료') damaged[label](f);
    else {
      const last = Math.max(...FULL.slice(1, 4).map(stream => lastOrder(f.home, stream)));
      appendStream(f.home, 'mail/events.jsonl', {kind: 'send', transport: 'mailbox', mailId: 'm-lost',
        role: OWNER, by: WORKER, replyTo: 'x', completion: true, replyFinal: true,
        systemGenerated: 'task-completion', completionTaskId: 'a', result: 'ok', _ledgerOrder: last + 1});
    }
    assert.throws(() => progress(f), /완료 우편 연결 손상|완료 사건 없는 우편/, label);
    assert.equal(f.cards.get('r/a').revision, 2, label);
  }
});

test('저장소가 바뀌거나 번호가 거꾸로 가거나 판정이 실패하면 미리 한 계산을 쓰지 않는다', () => {
  const make = extra => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-lock-swap-'));
    createDatabase(home); writeStorageMarker(home, 'sqlite');
    for (let i = 0; i < extra; i++) appendLedger({kind: 'watch-cycle'}, home);
    return home;
  };
  const reuse = {affects: () => false};
  const swap = (home, from) => { // 다른 DB 파일로 통째로 교체한다(옛 파일은 이름만 바꿔 둔다)
    fs.renameSync(storagePath(home), `${storagePath(home)}.old`); fs.renameSync(storagePath(from), storagePath(home));
  };
  for (const [label, other] of [['번호가 같은 다른 DB', 3], ['번호가 더 큰 다른 DB', 5], ['번호가 더 작은 다른 DB', 1]]) {
    const home = make(3); let calls = 0;
    const current = prepareOutsideLock(home, () => ++calls, reuse);
    swap(home, make(other));
    assert.equal(storageTransaction(home, () => current()), 2, label);
  }
  const home = make(3);
  const once = affects => {
    let calls = 0;
    const current = prepareOutsideLock(home, () => ++calls, {affects});
    appendLedger({kind: 'watch-cycle'}, home);
    return storageTransaction(home, () => current());
  };
  assert.equal(once(() => false), 1, '무관하다고 답하면 그대로 쓴다');
  assert.equal(once(() => true), 2);
  assert.equal(once(() => undefined), 2, '정확히 false가 아니면 다시 계산한다');
  assert.equal(once(() => { throw new Error('판정 실패'); }), 2);
  assert.equal(once(null), 2, '판정이 없으면 예전처럼 무엇이든 다시 계산한다');
  // 새 줄이 너무 많으면 판정하지 않는다.
  let calls = 0, judged = 0;
  const current = prepareOutsideLock(home, () => ++calls, {affects: () => { judged++; return false; }});
  storageTransaction(home, () => { for (let i = 0; i < 1001; i++) appendStream(home, 'explain-ai.jsonl', {i}); });
  assert.equal(storageTransaction(home, () => current()), 2); assert.equal(judged, 0);
});

test('파일 식별값을 두 번 다 못 읽으면 번호가 같은 다른 DB로 바뀌었을 수 있으므로 다시 계산한다', t => {
  for (const failing of [[], [1], [2], [1, 2]]) {
    const [home, other] = ['A', 'B'].map(name => {
      const made = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-lock-identity-'));
      createDatabase(made); writeStorageMarker(made, 'sqlite'); appendStream(made, 'explain-ai.jsonl', {name});
      return made;
    });
    const file = storagePath(home), stat = fs.statSync;
    let asked = 0, reads = 0;
    t.mock.method(fs, 'statSync', function (target, ...rest) {
      if (target === file && failing.includes(++asked)) throw new Error('식별 실패');
      return stat.call(this, target, ...rest);
    });
    const current = prepareOutsideLock(home, () => { reads++; return readStream(home, 'explain-ai.jsonl')[0].name; },
      {affects: () => false});
    fs.renameSync(file, `${file}.old`); fs.renameSync(storagePath(other), file);
    const value = storageTransaction(home, () => current());
    t.mock.restoreAll();
    assert.equal(value, 'B', `식별 실패 순서 ${failing}`); assert.equal(reads, 2);
  }
});

test('다른 카드·업무 줄의 모양이 깨졌으면 먼저 들어온 경우와 똑같이 거절한다', t => {
  // 짧은 주소 a로 인계한 뒤 r/other의 id가 a로 바뀌면 a가 모호해져 인계가 r/a에 걸리지 않는다.
  const alias = fixture();
  alias.handover(WORKER, HEIR, ['a']);
  const byHeir = () => alias.cards.update('r/a', {activity: 'running'}, {revision: 2, by: HEIR, note: '시작'});
  const card = withGap(t, () => aliasCard(alias, 'a'), byHeir);
  assert.ok(card.fullReads > 0); assert.match(String(card.error?.message), /배정된 역할에서만/);
  assert.equal(alias.cards.get('r/a').revision, 2);
  // 연결 업무를 확인하는 우편은 다른 업무의 손상도 전체 읽기와 같이 거절한다.
  const refs = fixture(), before = refs.rows('send').length;
  const mail = withGap(t, () => unjudgeable['우편 목록이 없는 업무 줄'](refs),
    () => new Mailbox(refs.home, '비서').send({by: WORKER, message: '보고', workKey: 'r/w'}));
  assert.match(String(mail.error?.message), /업무 이력 손상/); assert.equal(refs.rows('send').length, before);
});

test('실행 목록에 객체가 아닌 값이 든 다른 업무 줄은 먼저 들어온 경우와 같은 결과를 낸다', t => {
  const send = f => new Mailbox(f.home, '비서').send({by: WORKER, message: '보고', executionKey: 'r/solo'});
  const row = executions => f => appendStream(f.home, 'works/r/zz/events.jsonl',
    {key: 'r/zz', revision: 1, mailRefs: [], executions});
  const ready = () => { const f = fixture(); f.card('r', 'solo'); return {f, sent: f.rows('send').length}; };
  for (const bad of [null, 'r/solo', 7, ['r/solo']]) {
    const early = ready(), late = ready(), label = JSON.stringify(bad);
    row([bad])(early.f);
    let expected = null;
    try { send(early.f); } catch (error) { expected = error.message; }
    const out = withGap(t, () => row([bad])(late.f), () => send(late.f));
    assert.ok(out.fullReads > 0, `${label}: 다시 읽었다`);
    assert.equal(out.error?.message ?? null, expected, label);
    const added = [early, late].map(({f, sent}) => f.rows('send').length - sent);
    assert.equal(added[1], added[0], label);
    if (bad === null) { assert.ok(expected, '전체 계산이 거절한다'); assert.deepEqual(added, [0, 0]); }
  }
  for (const good of [[], [{key: 'r/other', phase: 'implementation', round: 1}]]) {
    const {f, sent} = ready(), out = withGap(t, () => row(good)(f), () => send(f));
    assert.equal(out.error, null, out.error?.stack); assert.equal(out.fullReads, 0, JSON.stringify(good));
    assert.equal(f.rows('send').length, sent + 1);
  }
});

test('결정 취소: 잠금 안 프로필 읽기는 많아야 한 번이고, 잠금 밖만 실패하면 슈퍼 표지를 남긴다', t => {
  const never = () => false, outside = locked => !locked, always = () => true;
  for (const [label, fails, startBetween, inner, stamp] of [
    ['정상', never, false, 0, 'super'],
    ['정상 + 시작이 끼어듦', never, true, 1, 'super'],
    ['잠금 밖만 실패', outside, false, 1, 'super'],
    ['잠금 밖만 실패 + 시작이 끼어듦', outside, true, 1, 'super'],
    ['계속 실패', always, false, 1, undefined],
    ['계속 실패 + 시작이 끼어듦', always, true, 1, undefined],
  ]) {
    const f = fixture(), d = f.decisions.request(null, {question: '합칠까요?', chat: true}, CHIEF);
    const {prepare, exec} = DatabaseSync.prototype, reads = {outside: 0, inside: 0};
    let locked = false, pending = startBetween;
    t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
      if (!/^BEGIN IMMEDIATE/.test(sql)) return exec.call(this, sql);
      if (pending) { pending = false; f.say({kind: 'start', role: 'q', session: 'kadan-q'}); }
      const out = exec.call(this, sql); locked = true; return out;
    });
    t.mock.method(DatabaseSync.prototype, 'prepare', function (sql, ...rest) {
      if (/^SELECT seq,payload FROM events WHERE stream IN \([^)]*\) AND stream=\? AND .*kind/s.test(sql)) {
        reads[locked ? 'inside' : 'outside']++;
        if (fails(locked)) throw new Error('프로필 읽기 실패');
      }
      return prepare.call(this, sql, ...rest);
    });
    // 끼어든 시작도 잠금을 잡으므로 그 뒤에 다시 잠금 밖으로 돌린다.
    const say = f.say; f.say = entry => { say(entry); locked = false; };
    let done;
    try { done = f.decisions.cancel(d.id, {revision: 1, reason: '취소'}, CHIEF); } finally { t.mock.restoreAll(); }
    assert.equal(pending, false, label);
    assert.deepEqual(reads, {outside: 1, inside: inner}, label);
    assert.equal(done.status, 'cancelled', label); assert.equal(done.cancelledProfile, stamp, label);
  }
});

test('결정 취소: 잠금 밖 프로필 읽기만 실패한 프로필 슈퍼 후임은 잠금 안에서 한 번 다시 읽고 판정한다', t => {
  const outside = locked => !locked, always = () => true, never = () => false;
  for (const [label, fails, profile, gap, inner, status] of [
    ['정상', never, 'super', null, 0, 'cancelled'],
    ['잠금 밖만 실패', outside, 'super', null, 1, 'cancelled'],
    ['잠금 밖만 실패 + 시작이 끼어듦', outside, 'super', f => f.say({kind: 'start', role: 'q', session: 'kadan-q'}), 1, 'cancelled'],
    ['잠금 밖만 실패 + 다시 넘김', outside, 'super', f => f.handover(CHIEF, SUPER2), 1, 'open'],
    ['잠금 밖만 실패 + 슈퍼가 아님', outside, 'worker', null, 1, 'open'],
    ['계속 실패', always, 'super', null, 1, 'open'],
  ]) {
    const f = fixture(), d = f.decisions.request(null, {question: '합칠까요?', chat: true}, SUPER);
    f.say({kind: 'start', role: CHIEF, session: `kadan-${CHIEF}`, panePid: 1, roleProfile: profile});
    f.handover(SUPER, CHIEF);
    const {prepare, exec} = DatabaseSync.prototype, reads = {outside: 0, inside: 0};
    let locked = false, pending = gap;
    t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
      if (!/^BEGIN IMMEDIATE/.test(sql)) return exec.call(this, sql);
      if (pending) { const run = pending; pending = null; run(f); }
      const out = exec.call(this, sql); locked = true; return out;
    });
    t.mock.method(DatabaseSync.prototype, 'prepare', function (sql, ...rest) {
      if (/^SELECT seq,payload FROM events WHERE stream IN \([^)]*\) AND stream=\? AND .*kind/s.test(sql)) {
        reads[locked ? 'inside' : 'outside']++;
        if (fails(locked)) throw new Error('프로필 읽기 실패');
      }
      return prepare.call(this, sql, ...rest);
    });
    for (const name of ['say', 'handover']) { const run = f[name]; f[name] = (...args) => { run(...args); locked = false; }; }
    let error = null;
    try { f.decisions.cancel(d.id, {revision: 1, reason: '취소'}, CHIEF); } catch (e) { error = e; } finally { t.mock.restoreAll(); }
    const row = f.decisions.get(d.id);
    assert.deepEqual([row.status, reads], [status, {outside: 1, inside: inner}], label);
    if (status === 'open') assert.match(error.message, /요청자 또는 사용자만/, label);
    else assert.deepEqual([row.cancelledBy, row.cancelledProfile], [CHIEF, 'super'], label);
  }
});

test('changeTurnOwner를 미리 읽을 것 없이 부르면 새 줄 확인을 하지 않는다', t => {
  const f = fixture(), {prepare} = DatabaseSync.prototype;
  let versions = 0;
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql, ...rest) {
    if (/max\(rowid\)/.test(sql)) versions++;
    return prepare.call(this, sql, ...rest);
  });
  const turn = {turnOwner: WORKER, by: OWNER, note: '넘김'};
  f.works.changeTurnOwner('r/w', () => turn);
  assert.equal(versions, 0);
  f.works.changeTurnOwner('r/w', () => ({...turn, turnOwner: OWNER}), () => []);
  t.mock.restoreAll();
  assert.ok(versions > 0, '미리 읽을 것이 있으면 확인한다(계수 대조)');
});

test('새 줄 판정은 과거에 원장이 아닌 줄이 길게 쌓여 있어도 앞 줄을 훑지 않는다', () => {
  const schema = fs.readFileSync(new URL('../src/storage.mjs', import.meta.url), 'utf8')
    .match(/CREATE TABLE IF NOT EXISTS events [^;]+;/)[0];
  const best = {};
  for (const past of [10, 400_000]) {
    const db = new DatabaseSync(':memory:'), asked = [];
    db.exec(schema);
    const put = db.prepare('INSERT INTO events(stream,seq,payload) VALUES(?,?,?)');
    const {tasks, mail, system} = ledgerStreams;
    const row = (order, value = {kind: 'watch-cycle'}) => JSON.stringify({...value, _ledgerOrder: order});
    put.run(tasks, 1, row(1, {kind: 'plan'}));
    put.run(mail, 1, row(2, {kind: 'mail-read', mailId: 'm'}));
    put.run(system, 1, row(3));
    db.prepare(`WITH RECURSIVE c(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM c WHERE n<?)
      INSERT INTO events(stream,seq,payload) SELECT 'explain-ai.jsonl',n,'{}' FROM c`).run(past);
    const spy = {prepare: sql => { asked.push(sql); return db.prepare(sql); }};
    const added = (stream, seq, order, value) => ({stream, seq, payload: row(order, value)});
    const judge = rows => rowsAffect(rows, {db: spy}, {});
    assert.equal(judge([added(system, 2, 4)]), false);
    const read = added(mail, 2, 5, {kind: 'mail-read', mailId: 'x'});
    assert.equal(judge([added(system, 2, 4), read, added(system, 3, 6)]), false);
    // 순번이 빠지거나 겹치거나 거꾸로 가거나, 저장 번호가 이어지지 않으면 던진다(부르는 쪽이 다시 계산한다).
    for (const rows of [[added(system, 2, 5)], [added(system, 2, 3)], [added(system, 2, 5), added(system, 3, 4)]]) {
      assert.throws(() => judge(rows), /순번|순서/);
    }
    for (const rows of [[added(system, 3, 4)], [added(system, 3, 4), added(system, 2, 5)]]) {
      assert.throws(() => judge(rows), /저장 번호 손상/);
    }
    assert.throws(() => judge([added(tasks, 2, 4, {kind: 'dispatch', taskId: 't', mailId: 'm', dispatchId: 'm'})]),
      /send\/dispatch 연결 손상/);
    const plans = [...new Set(asked)].map(sql => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(system, 2)
      .map(step => step.detail).join(' '));
    assert.equal(plans.length, 1);
    assert.match(plans[0], /^SEARCH events USING INDEX sqlite_autoindex_events_1 \(stream=\? AND seq<\?\)$/);
    best[past] = Math.min(...Array.from({length: 20}, () => {
      const start = performance.now(); judge([added(system, 2, 4)]); return performance.now() - start;
    }));
    db.close();
  }
  // 예전의 역순 rowid 훑기는 40만 줄에서 16ms 안팎이었다. 가장 빠른 값끼리 비교해 부하의 영향을 줄인다.
  assert.ok(best[400_000] < best[10] + 3, JSON.stringify(best));
});

test('새 줄 읽기는 rowid 범위만 찾는다', () => {
  const f = fixture(), version = storageVersion(f.home);
  f.say({kind: 'watch-cycle'});
  const db = new DatabaseSync(storagePath(f.home), {readOnly: true});
  try {
    const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT stream,seq,payload FROM events NOT INDEXED
      WHERE rowid>? ORDER BY rowid`).all(version);
    assert.match(plan.map(row => row.detail).join(' '), /SEARCH events USING INTEGER PRIMARY KEY \(rowid>\?\)/);
    const rows = db.prepare('SELECT stream,seq,payload FROM events NOT INDEXED WHERE rowid>?').all(version);
    assert.equal(rowsAffect(rows, {db}, {}), false);
  } finally { db.close(); }
});
