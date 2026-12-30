// Why: 이미 맡겼거나 결과가 있는 검수 카드의 담당만 바꾸면 그 카드가 막던 머지나 정식 기각이 열렸다(TODO:KDN-TODO-1145).
// 담당을 쓰는 한 곳(CardStore.update)에서 거절한다. 담당은 새 발령이나 확정 인계(kadan swap)로만 바뀐다.
// 문구는 2026-12-30 설계 확인에서 정한 것이라 구현의 상수를 가져오지 않고 여기 다시 적는다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {Readable} from 'node:stream';
import {DatabaseSync, StatementSync} from 'node:sqlite';
import {appendRow, appendStream, createDatabase, storageTransaction, writeStorageMarker} from '../src/storage.mjs';
import {CardStore} from '../src/card-store.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {cardCommand} from '../src/card-command.mjs';
import {workCommand} from '../src/work-command.mjs';
import {createCenterHandler} from '../src/center-wall.mjs';
import {buildCardCenter} from '../src/card-center.mjs';
import {cardForms} from '../src/dashboard-forms.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {ledgerStreams} from '../src/ledger-domains.mjs';
import {hasTmux, swapRig, until, IDLE} from './helpers/swap-rig.mjs';

delete process.env.TMUX;
delete process.env.TMUX_PANE;

const SUP = 'qa-감독', A = 'qa-검수자', B = 'qa-검수자-2', X = 'qa-검수자-9', WORK = 'qa/work';
const BROKEN = '원장 손상: 발령 확인 불가', WORK_BROKEN = '업무 연결 확인 불가: 업무 이력 손상';
const HEAD = 'a'.repeat(40), RALLY = {rallyId: 'r', rallyTitle: '묶음', rallyRound: '1'};
const READY = key => `이미 맡겼거나 결과가 있는 검수라 설계완료로 되돌릴 수 없다 (${key}). `
  + '잠시 멈추려면 --status hold, 그만두려면 --status cancelled';
const exactly = text => error => { assert.equal(error.message, text); return true; };

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-role-lock-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  const cards = new CardStore(home), works = new WorkStore(home), handler = createCenterHandler(home);
  works.create({key: WORK, title: '업무', goal: '목표', scope: '범위', acceptance: '조건', owner: SUP, repoPath: home,
    board: 'qa'});
  const change = (action, fields) =>
    works.change(WORK, action, fields, {revision: works.get(WORK).revision, by: SUP, note: '시험'});
  const create = (id, repo = 'qa') => cards.create({repo, id, repoPath: home, body: '# ' + id, by: SUP}).key;
  const set = (key, fields) => cards.update(key, fields, {revision: cards.get(key).revision, by: SUP, note: '시험'});
  const ledger = (key, entry) =>
    appendLedger({by: SUP, role: A, taskId: key.split('/')[1], executionKey: key, ...entry}, home);
  const f = {
    home, cards, works, change, create, set, ledger,
    assign: (key, {step = 'review', role = A} = {}) => set(key, {status: 'assigned', scope: '범위', board: 'qa', role,
      rallyId: 'r-' + key.split('/')[1], rallyTitle: '묶음', rallyRound: '1', rallyStep: step}),
    link: (key, phase = 'review', round = 1) => change('link', {execution: key, phase, round}),
    send: (key, extra = {}) => ledger(key, {kind: 'send', digest: 'd', board: 'qa', ...extra}),
    done: key => ledger(key, {kind: 'done', result: 'ok'}),
    hand: (key, from, to) => appendLedger({kind: 'handover', phase: 'transferred', handoverId: `${from}-${to}`,
      from, to, taskIds: [key], by: SUP}, home),
    report(key, outcome = 'pass') {
      fs.writeFileSync(cards.get(key).resultPath, '# 결과');
      return cards.report(key, {revision: cards.get(key).revision, outcome, sha: HEAD, by: A});
    },
    // 배정한 검수 카드. at: 발령(sent)·결과까지(reported)·발령 전(assigned). work: 업무에 검수로 연결한다.
    review(id, {at = 'sent', work = true, step = 'review', outcome = 'pass'} = {}) {
      const key = create(id);
      f.assign(key, {step});
      if (work) f.link(key);
      if (at !== 'assigned') f.send(key);
      if (at === 'reported') f.report(key, outcome);
      return key;
    },
    cli: (key, flags, command = 'update') =>
      cardCommand([command, key], {revision: String(cards.get(key).revision), note: '명령', ...flags}, {home, by: SUP}),
    // 화면이 실제로 채우는 폼 값(담당은 확정 인계를 반영한 지금 담당이다)에서 고친 칸만 바꿔 보낸다.
    async post(key, fields) {
      const entries = readLedger(home), stored = cards.get(key);
      // 원장이 깨지면 화면은 실행 상태를 계산하지 못한다. 그때는 그 전에 열어 둔 화면(저장된 담당)에서 보낸 것으로 본다.
      const card = entries.some(e => e.broken) ? stored
        : buildCardCenter({cards: cards.list(), entries, tree: [], runtimeKnown: false}).cards.find(c => c.key === key);
      const form = cardForms(card).find(item => item.action === '/cards/update');
      const values = Object.fromEntries(form.fields.map(field => [field.name, String(field.value ?? '')]));
      const body = new URLSearchParams({...values, key, revision: String(stored.revision), note: '화면 저장',
        token: handler.token, ...fields});
      const req = Readable.from([Buffer.from(body.toString())]);
      req.method = 'POST';
      req.headers = {accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded'};
      const out = {status: null, body: ''};
      await handler.handle(req, {writeHead(status) { out.status = status; }, end(text = '') { out.body += text; }},
        new URL('http://127.0.0.1/cards/update'));
      return out;
    },
    // 업무에 연결된 카드의 거절 문구.
    linkedText(key, holder = A, round = 1) {
      return `이미 맡겼거나 결과가 있는 검수라 담당을 바꿀 수 없다 (${key}, 담당 ${holder ?? '없음'}). `
        + '다른 검수자에게 맡기려면 새로 발령하고 이 카드는 대체로 닫아라: '
        + `kadan work execute ${WORK} --revision ${works.get(WORK).revision} --phase review --round ${round} `
        + '--title <제목> --body-file <파일> --assign <새 검수자> --dispatch <지시> --note <이유>' + swapText(holder);
    },
    // 업무 밖 카드의 거절 문구. 이미 끝난 카드에는 --supersedes를 붙이지 않는다.
    aloneText: (key, holder = A, {closed = false} = {}) =>
      `이미 맡겼거나 결과가 있는 검수라 담당을 바꿀 수 없다 (${key}, 담당 ${holder ?? '없음'}). 새 카드로 맡겨라: `
        + `kadan card create qa/<새ID> --repo-path '${home}' --source <파일>${closed ? '' : ` --supersedes ${key}`}`
        + swapText(holder),
    // 세 입구(저장소·명령·대시보드 폼)가 같은 글자로 거절하고 카드는 그대로다. fields의 null은 명령·폼에서 빈 글자다.
    async refuses(key, fields, text, label = JSON.stringify(fields)) {
      const before = cards.get(key);
      const typed = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v ?? '']));
      assert.throws(() => set(key, fields), exactly(text), label);
      assert.throws(() => f.cli(key, typed), exactly(text), label);
      const page = await f.post(key, typed);
      assert.deepEqual([page.status, page.body], [409, text], label);
      assert.deepEqual(cards.get(key), before, label);
    },
  };
  return f;
}
const swapText = holder => (holder
  ? ` 담당 세션을 넘기려면 kadan swap ${holder} --to <후임> --at-boundary --hierarchy <관계표> --context <문서>` : '');

// ── 거절 ──
test('KDN-TODO-1145 네 장면: 발령했거나 결과가 있는 검수의 담당은 세 입구 모두 바꾸거나 비울 수 없다', async () => {
  const f = fixture();
  const passed = f.review('passed', {at: 'reported'});
  await f.refuses(passed, {role: X}, f.linkedText(passed), '장면 1: pass 담당 변경');
  const old = f.review('old-pass', {at: 'reported'});
  f.done(old); f.set(old, {status: 'done'});
  await f.refuses(old, {role: X}, f.linkedText(old), '장면 3: 끝난 pass 담당 변경');
  const open = f.review('no-result');
  await f.refuses(open, {role: X}, f.linkedText(open), '장면 4: 결과 없는 카드 담당 변경');
  await f.refuses(open, {role: null}, f.linkedText(open), '배정 상태에서 비우기');
  f.set(open, {status: 'done'});
  await f.refuses(open, {role: null}, f.linkedText(open), '장면 5: 결과 없는 카드 담당 비우기');
});

test('거절: changes·예외 결과, 담당 없이 등록된 결과, 완료 기록만 있는 카드, 업무 밖 카드도 같다', async () => {
  const f = fixture();
  for (const outcome of ['changes', 'exception']) {
    const key = f.review(outcome, {at: 'reported', outcome});
    await f.refuses(key, {role: X}, f.linkedText(key), outcome);
  }
  const unnamed = f.create('unnamed');
  f.link(unnamed, 'review', 2); f.report(unnamed, 'changes');
  await f.refuses(unnamed, {role: X}, f.linkedText(unnamed, null, 2), '담당 없음 → X');
  const finished = f.review('finished', {at: 'assigned'});
  f.done(finished);
  await f.refuses(finished, {role: X}, f.linkedText(finished), '완료 기록만');
  const alone = f.review('alone', {work: false});
  await f.refuses(alone, {role: X}, f.aloneText(alone), '업무 밖');
  for (const status of ['hold', 'done', 'cancelled', 'superseded']) {
    const key = f.review('alone-' + status, {work: false});
    f.set(key, {status, ...(status === 'superseded' ? {replacedByText: '이어받은 일'} : {})});
    await f.refuses(key, {role: X}, f.aloneText(key, A, {closed: status !== 'hold'}), status);
  }
});

test('거절: 카드 단계가 구현·수정이어도 업무에 검수로 연결됐거나 검수 판정이 있으면 검수다', async () => {
  const f = fixture();
  for (const step of ['implementation', 'fix']) {
    const linked = f.review('linked-' + step, {step});
    await f.refuses(linked, {role: X}, f.linkedText(linked), step);
    const judged = f.review('judged-' + step, {step, work: false, at: 'reported', outcome: 'changes'});
    await f.refuses(judged, {role: X}, f.aloneText(judged), step);
  }
  const turning = f.review('turning', {step: 'implementation', work: false});
  const text = exactly(f.aloneText(turning)), {revision} = f.cards.get(turning);
  assert.throws(() => f.set(turning, {role: X, ...RALLY, rallyStep: 'review'}), text);
  assert.throws(() => f.cli(turning, {role: X, 'rally-id': 'r', 'rally-title': '묶음', 'rally-round': '1',
    'rally-step': 'review'}), text);
  const page = await f.post(turning, {role: X, rallyStep: 'review'});
  assert.deepEqual([page.status, page.body, f.cards.get(turning).revision], [409, f.aloneText(turning), revision]);
});

test('거절: 단계를 먼저 바꾸고 담당을 바꾸는 두 걸음도 맡긴 때 검수였으면 막는다', async () => {
  for (const at of ['sent', 'reported']) for (const step of ['fix', 'implementation', null]) {
    const f = fixture(), key = f.review('two-step', {at, work: false, outcome: 'exception'});
    f.set(key, step ? {...RALLY, rallyStep: step}
      : {rallyId: null, rallyTitle: null, rallyRound: null, rallyStep: null});
    await f.refuses(key, {role: X}, f.aloneText(key), `${at} → ${step}`);
  }
});

test('거절: 설계완료(ready)로 바꾸면 담당이 비므로 맡긴 검수는 되돌릴 수 없다', async () => {
  const f = fixture();
  const sent = f.review('sent'), reported = f.review('reported', {at: 'reported'});
  const alone = f.review('alone', {work: false});
  for (const key of [sent, reported, alone]) {
    await f.refuses(key, {status: 'ready'}, READY(key));
    await f.refuses(key, {status: 'ready', role: X}, READY(key));
  }
});

test('거절: 인계받은 검수는 지금 담당(후임)이 기준이고, 선임으로 되돌리는 것도 담당 변경이다', async () => {
  const f = fixture(), key = f.review('moved', {at: 'reported'});
  f.hand(key, A, B);
  await f.refuses(key, {role: X}, f.linkedText(key, B), '제3 역할');
  await f.refuses(key, {role: A}, f.linkedText(key, B), '선임으로 되돌리기');
});

test('거절: 끝난 업무의 검수는 업무를 다시 여는 명령부터 안내한다', async () => {
  const f = fixture(), key = f.review('closed', {at: 'reported'});
  f.done(key); f.set(key, {status: 'done'});
  f.works.change(WORK, 'complete', {result: '끝'}, {revision: f.works.get(WORK).revision, by: SUP, note: '마감'});
  const revision = f.works.get(WORK).revision;
  await f.refuses(key, {role: X}, f.linkedText(key)
    .replace('닫아라: ', `닫아라: kadan work reopen ${WORK} --revision ${revision} --note <이유> 다음에 `)
    .replace(`execute ${WORK} --revision ${revision}`, `execute ${WORK} --revision ${revision + 1}`));
});

// 닫힌 카드를 다시 멈춤으로 열면 자유 세션(solo)이 된 이름의 담당을 비운다. 그것도 맡긴 검수의 담당 비우기다.
test('거절: 자유 세션이 된 담당을 비우는 재개도 맡긴 검수에서는 막고, 구현 카드는 전과 같다', () => {
  const f = fixture(), key = f.review('solo');
  const impl = f.review('solo-impl', {work: false, step: 'implementation'});
  for (const target of [key, impl]) f.set(target, {status: 'done'});
  appendLedger({kind: 'start', role: A, session: `kadan-${A}`, panePid: 1, roleProfile: 'solo', by: '사람'}, f.home);
  assert.throws(() => f.set(key, {status: 'hold'}), exactly(f.linkedText(key)));
  assert.equal(f.set(impl, {status: 'hold'}).role, null);
});

// ── 허용 ──
test('허용: 맡기기 전인 검수는 담당 변경·비우기·설계완료가 지금처럼 된다', async () => {
  const f = fixture();
  const events = {'기록 없음': null, plan: {kind: 'plan'}, 'send-failed': {kind: 'send-failed', reason: '세션 없음'},
    '우편함 우편': {kind: 'send', digest: 'd', transport: 'mailbox'},
    '작업 번호 없는 우편': {kind: 'send', digest: 'd', taskId: undefined}};
  for (const [name, entry] of Object.entries(events)) {
    const key = f.review('fresh-' + Object.keys(events).indexOf(name), {at: 'assigned'});
    if (entry) f.ledger(key, entry);
    assert.equal(f.set(key, {role: X}).role, X, name);
    assert.equal(f.cli(key, {role: B}).role, B, name);
    const page = await f.post(key, {role: A});
    assert.notEqual(page.status, 409, page.body);
    assert.equal(f.cards.get(key).role, A, name);
    const back = f.set(key, {status: 'ready'});
    assert.deepEqual([back.status, back.role, back.board], ['ready', null, null], name);
    assert.equal(f.assign(key, {role: X}).role, X, name);
  }
});

test('허용: 비검수 카드(구현·수정·조사)는 발령·결과 뒤에도 담당 변경·비우기·설계완료가 지금처럼 된다', async () => {
  const f = fixture();
  const kinds = [['implementation', 'implemented'], ['fix', 'implemented'], ['implementation', 'exception']];
  for (const [step, outcome] of kinds) {
    for (const work of [false, true]) {
      const key = f.create(`${step}-${outcome}-${work}`);
      f.assign(key, {step});
      if (work) f.link(key, step);
      f.send(key); f.report(key, outcome); f.done(key);
      assert.equal(f.cli(key, {role: X}).role, X);
      assert.equal(f.set(key, {status: 'ready'}).role, null);
      assert.equal(f.assign(key, {step, role: B}).role, B);
      const page = await f.post(key, {role: X, status: 'done'});
      assert.notEqual(page.status, 409, page.body);
      assert.equal(f.set(key, {role: null}).role, null);
    }
  }
  const research = f.create('research');
  f.set(research, {status: 'assigned', scope: '범위', board: 'qa', role: A, ...RALLY, rallyRound: '0',
    rallyStep: 'research'});
  f.send(research);
  assert.equal(f.set(research, {role: X}).role, X);
  // 초안 때 검수였다가 구현으로 고쳐 맡긴 카드는 맡긴 때부터 구현이다.
  const redrawn = f.create('redrawn');
  f.set(redrawn, {...RALLY, rallyStep: 'review'});
  f.assign(redrawn, {step: 'implementation'});
  appendLedger({kind: 'send', role: A, by: SUP, taskId: redrawn, t: new Date(Date.now() + 1000).toISOString()}, f.home);
  assert.equal(f.set(redrawn, {role: X}).role, X);
});

test('허용: 확정 인계 뒤 메모·진행·대시보드 저장·닫기는 후임 담당으로 저장된다', async () => {
  const f = fixture(), key = f.review('moved', {at: 'reported'});
  f.hand(key, A, B);
  const page = await f.post(key, {title: '화면에서 고친 제목'});
  assert.notEqual(page.status, 409, page.body);
  assert.deepEqual([f.cards.get(key).role, f.cards.get(key).title], [B, '화면에서 고친 제목']);
  const memo = f.review('moved-memo', {at: 'reported'});
  f.hand(memo, A, B);
  assert.equal(f.cli(memo, {}, 'note').role, B);
  assert.equal(f.cli(memo, {role: B}).role, B, '지금 담당과 같은 이름은 바꾸는 것이 아니다');
  const flags = {revision: String(f.cards.get(memo).revision), activity: 'waiting', note: '대기'};
  assert.equal(cardCommand(['progress', memo], flags, {home: f.home, by: B}).role, B);
  assert.equal(f.set(memo, {status: 'done'}).role, B);
});

test('허용: 담당이 그대로인 메모·범위·멈춤·닫기는 맡긴 검수에서도 된다', () => {
  for (const status of ['hold', 'done', 'cancelled', 'superseded']) {
    const f = fixture(), key = f.review(status, {at: 'reported'});
    assert.equal(f.cli(key, {}, 'note').role, A);
    assert.equal(f.set(key, {scope: '넓힌 범위', role: A}).role, A);
    const closed = f.set(key, {status, ...(status === 'superseded' ? {replacedByText: '이어받은 일'} : {})});
    assert.deepEqual([closed.status, closed.role], [status, A]);
  }
  const f = fixture(), blank = f.create('blank');
  f.link(blank); f.report(blank, 'changes');
  assert.equal(f.cli(blank, {role: ''}).revision, 3, '담당 없음을 빈 글자로 다시 적는 것은 바꾸는 것이 아니다');
  assert.equal(f.set(blank, {role: null}).role, null);
  assert.equal(f.set(blank, {status: 'ready', scope: '범위'}).status, 'ready', '비울 담당이 없다');
});

// ── 발령 당시의 단계 (검수 지적 230212fc-2) ──
// 시각이 아니라 저장된 순서로 가린다. steps는 [시각(ms), 단계 또는 발령]이고 그 순서대로 저장한다.
const LIVE = (f, key) => f.send(key);
const LEGACY = (f, key, t = new Date().toISOString()) =>
  appendStream(f.home, 'ledger.jsonl', {t, kind: 'send', role: A, taskId: key, by: SUP});
// 옛 파일에서 옮겨 온 줄에는 출처가 적혀 있고, 카드와 원장이 옮겨진 순서는 실제 순서가 아니다.
const imported = (f, stream, value) =>
  storageTransaction(f.home, db => appendRow(db, stream, value, {source: stream, line: 1, raw: JSON.stringify(value)}));
const ORDERS = [
  ['발령 뒤 시계가 거꾸로 간 구현 전환', true, [[0, 'review'], [100, LIVE], [50, 'implementation']]],
  ['같은 ms에 구현으로 고친 뒤 발령', false, [[0, 'review'], [100, 'implementation'], [100, LIVE]]],
  ['같은 ms에 발령한 뒤 구현 전환', true, [[0, 'review'], [100, LIVE], [100, 'implementation']]],
  ['시계가 거꾸로 간 뒤 구현으로 발령', false, [[100, 'review'], [50, 'implementation'], [50, LIVE]]],
  ['구현으로 두 번 발령한 사이의 검수', true,
    [[0, 'implementation'], [10, LIVE], [20, 'review'], [30, 'implementation'], [40, LIVE]]],
  ['옛 원장: 구현으로 고친 뒤 발령', false, [[0, 'review'], [50, 'implementation'], [100, LEGACY]]],
  ['옛 원장: 같은 ms는 검수로 본다', true, [[0, 'review'], [100, 'implementation'], [100, LEGACY]]],
  ['옛 원장: 발령 뒤 시계가 거꾸로 간 구현 전환', true, [[0, 'review'], [100, LEGACY], [50, 'implementation']]],
  ['옛 원장: 카드 시각이 역행', true, [[60, 'review'], [50, 'implementation'], [100, LEGACY]]],
  ['옛 원장: 발령 시각을 모름', true, [[0, 'review'], [50, 'implementation'], [100, (f, key) => LEGACY(f, key, '모름')]]],
];
for (const [name, locked, steps] of ORDERS) {
  test(`발령 당시의 단계: ${name} → ${locked ? '거절' : '허용'}`, t => {
    const start = Date.parse('2026-12-01T00:00:00.000Z');
    t.mock.timers.enable({apis: ['Date'], now: start});
    const f = fixture(), key = f.create('order');
    for (const [at, step] of steps) {
      t.mock.timers.setTime(start + at);
      if (typeof step === 'string') f.assign(key, {step});
      else step(f, key);
    }
    if (locked) assert.throws(() => f.set(key, {role: X}), exactly(f.aloneText(key)));
    else assert.equal(f.set(key, {role: X}).role, X);
  });
}
test('발령 당시의 단계: 옮겨 온 원장이 카드보다 뒤에 저장됐어도 발령을 그 시각의 검수로 본다', () => {
  const f = fixture(), key = f.create('moved-in'), at = ms => new Date(Date.now() + ms).toISOString();
  const {history} = f.cards.get(key), stream = `cards/${key}/events.jsonl`;
  const row = (revision, ms, rallyStep) => ({...history[0], ...RALLY, revision, at: at(ms), status: 'assigned',
    scope: '범위', board: 'qa', role: A, rallyStep});
  imported(f, stream, row(2, 1000, 'review'));
  imported(f, stream, row(3, 3000, 'implementation'));
  imported(f, ledgerStreams.tasks,
    {kind: 'done', role: A, by: A, taskId: key, result: 'ok', t: at(2000), _ledgerOrder: 1});
  assert.throws(() => f.set(key, {role: X}), exactly(f.aloneText(key)));
});

// ── 확인할 수 없을 때 ──
test('확인 불가: 깨진 원장 줄은 결과가 있으면 정한 문구로, 없으면 확인하지 못했다고 거절한다', async () => {
  const f = fixture();
  const reported = f.review('reported', {at: 'reported'}), sent = f.review('sent');
  const fresh = f.review('fresh', {at: 'assigned'});
  const impl = f.create('impl'); f.assign(impl, {step: 'implementation'}); f.send(impl);
  const twoStep = f.review('two-step', {at: 'assigned', work: false});
  f.set(twoStep, {...RALLY, rallyStep: 'fix'});
  appendStream(f.home, 'ledger.jsonl', {broken: true, raw: '{'});
  await f.refuses(reported, {role: X}, f.linkedText(reported), '결과 있음');
  await f.refuses(sent, {role: X}, f.linkedText(sent), '보이는 발령');
  await f.refuses(fresh, {role: X}, BROKEN, '발령이 보이지 않음');
  await f.refuses(fresh, {status: 'ready'}, BROKEN);
  await f.refuses(twoStep, {role: X}, BROKEN, '검수였던 때 맡겼는지 모름');
  assert.equal(f.set(fresh, {status: 'hold'}).status, 'hold', '담당을 바꾸지 않으면 저장된다');
  assert.equal(f.set(impl, {role: X}).role, X, '검수였던 적이 없는 카드는 지금처럼 바뀐다');
});

test('확인 불가: 짧은 ID가 여러 저장소에 있으면 결과가 없는 카드만 확인하지 못했다고 거절한다', async () => {
  const f = fixture(), key = f.review('same', {at: 'assigned'}), twin = f.create('same', 'elsewhere');
  const reported = f.review('both', {at: 'assigned'}); f.create('both', 'elsewhere'); f.report(reported);
  for (const id of ['same', 'both']) {
    appendStream(f.home, 'ledger.jsonl', {t: new Date().toISOString(), kind: 'send', role: A, taskId: id, by: SUP});
  }
  await f.refuses(key, {role: X}, '발령 확인 불가: 짧은 카드 ID(same)가 여러 저장소에 있어 발령 기록을 가릴 수 없다');
  await f.refuses(reported, {role: X}, f.linkedText(reported), '결과 있음');
  assert.equal(f.set(twin, {role: X}).role, X, '검수가 아닌 쌍둥이 카드');
  // 정식 주소로 적힌 발령은 이름이 같아도 가려진다.
  const g = fixture(), mine = g.review('named', {at: 'assigned'}), theirs = g.create('named', 'elsewhere');
  g.ledger(theirs, {kind: 'send', digest: 'd', taskId: theirs});
  assert.equal(g.set(mine, {role: X}).role, X);
});

test('확인 불가: 업무 기록을 읽지 못하면 이미 맡겼다고 하지 않고 업무 연결을 확인하지 못했다고 거절한다', async () => {
  const f = fixture(), sent = f.review('sent', {step: 'implementation'});
  const reported = f.review('reported', {at: 'reported'});
  const fresh = f.review('fresh', {at: 'assigned'});
  appendStream(f.home, 'works/qa/bad/events.jsonl', {key: 'qa/bad', revision: 9, executions: [], mailRefs: []});
  await f.refuses(sent, {role: X}, WORK_BROKEN, '검수인지 알 수 없는 발령 카드');
  await f.refuses(reported, {role: X}, WORK_BROKEN, '안내할 명령을 정할 수 없는 결과');
  assert.equal(f.set(reported, {status: 'done'}).status, 'done', '담당을 바꾸지 않으면 업무를 읽지 않는다');
  assert.equal(f.set(fresh, {role: X}).role, X, '맡긴 적이 없으면 업무를 읽지 않는다');
});

// ── 경합 ──
// 준비(잠금 밖 읽기)를 마치고 쓰기 잠금을 잡기 직전에 다른 프로세스가 적는 경우를 만든다.
const raced = (f, key, write, fields = {role: X}) => {
  const store = new CardStore(f.home), {revision} = f.cards.get(key);
  store.locked = fn => { write(); return CardStore.prototype.locked.call(store, fn); };
  return store.update(key, fields, {revision, by: SUP, note: '경합'});
};
test('경합: 준비한 뒤 붙은 발령·완료·업무 연결도 놓치지 않고, 무관한 줄이면 그대로 바뀐다', () => {
  const cases = [['send', {role: X}, null], ['done', {role: X}, null], ['send', {status: 'ready'}, READY]];
  for (const [kind, fields, text] of cases) {
    const f = fixture(), key = f.review('race', {at: 'assigned'}), before = f.cards.get(key);
    assert.throws(() => raced(f, key, () => f[kind](key), fields), exactly(text ? text(key) : f.linkedText(key)), kind);
    assert.deepEqual(f.cards.get(key), before);
  }
  const f = fixture(), linked = f.review('linked', {step: 'implementation', work: false}), before = f.cards.get(linked);
  let text;
  const attach = () => { f.link(linked); text = f.linkedText(linked); };
  assert.throws(() => raced(f, linked, attach), error => error.message === text);
  assert.deepEqual(f.cards.get(linked), before);
  const calm = f.review('calm', {at: 'assigned'}), other = f.review('other', {at: 'assigned'});
  assert.equal(raced(f, calm, () => f.send(other)).role, X);
});
test('경합: 준비한 뒤 결과가 등록되면 옛 revision이라 거절하고, 새로 읽고 다시 저장해도 거절한다', () => {
  const f = fixture(), key = f.review('race', {at: 'assigned'});
  assert.throws(() => raced(f, key, () => f.report(key)), /카드가 변경됨/);
  assert.deepEqual([f.cards.get(key).role, f.cards.get(key).result.outcome], [A, 'pass']);
  assert.throws(() => f.set(key, {role: X}), exactly(f.linkedText(key)));
});

// ── 조회 횟수 ──
// 저장 한 번이 만드는 SQL 문장(sql), 원장 작업 영역을 처음부터 읽은 횟수(ledger), 업무 저장소를 부른 횟수(works)를 센다.
function countReads(t, act) {
  const {prepare} = DatabaseSync.prototype, {iterate} = StatementSync.prototype, out = {sql: [], ledger: 0, works: 0};
  const spies = [t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    out.sql.push(sql);
    return prepare.call(this, sql);
  }),
    t.mock.method(StatementSync.prototype, 'iterate', function (...args) {
      if (args[0] === ledgerStreams.tasks) out.ledger++;
      return iterate.apply(this, args);
    })];
  const store = ['list', 'listLatest', 'listMatching'].map(name => t.mock.method(WorkStore.prototype, name));
  try { act(); } finally { for (const spy of [...spies, ...store]) spy.mock.restore(); }
  out.works = store.reduce((sum, spy) => sum + spy.mock.callCount(), 0);
  return out;
}
test('조회 횟수: 담당이 그대로인 저장은 업무·원장을 더 읽지 않고, 담당이 바뀔 때만 업무를 한 번 읽는다', t => {
  const same = {
    메모: {}, 진행: {activity: 'waiting'}, '화면처럼 같은 담당': {role: A, scope: '범위'},
    hold: {status: 'hold'}, done: {status: 'done'}, cancelled: {status: 'cancelled'},
    superseded: {status: 'superseded', replacedByText: '이어받은 일'},
  };
  for (const [name, fields] of Object.entries(same)) {
    const f = fixture();
    // 대조: 검수가 아니고 맡긴 적도 없는 카드의 같은 저장. 문장 하나하나가 같아야 한다.
    const review = f.review('review', {at: 'reported'});
    const plain = f.review('plain', {at: 'assigned', work: false, step: 'implementation'});
    const save = key => {
      const {revision} = f.cards.get(key);
      return countReads(t, () => f.cards.update(key, fields, {revision, by: A, note: name}));
    };
    const [locked, free] = [save(review), save(plain)];
    assert.deepEqual([locked.works, locked.ledger], [0, 1], name);
    assert.deepEqual(locked.sql, free.sql, name);
  }
  const f = fixture(), sent = f.review('sent'), fresh = f.review('fresh', {at: 'assigned'});
  const change = key => {
    const {works, ledger} = countReads(t, () => { try { f.set(key, {role: X}); } catch { /* 거절 */ } });
    return [works, ledger];
  };
  assert.deepEqual(change(sent), [1, 1], '맡긴 카드의 담당 변경: 업무 한 번, 원장은 그대로 한 번');
  assert.deepEqual(change(fresh), [0, 1], '맡긴 적 없는 카드의 담당 변경');
});

// ── 거절 문구의 명령을 그대로 친다 ──
// 문구에서 명령 하나를 떼어 자리표시자만 채운 인자로 만든다. 못 채운 자리표시자가 남으면 실패한다.
function typed(text, start, end, values) {
  const from = text.indexOf(`kadan ${start}`), to = end ? text.indexOf(end, from) + end.length : text.length;
  assert.ok(from >= 0 && to > from, `${start}: ${text}`);
  const filled = (_, name) => { assert.ok(Object.hasOwn(values, name), `모르는 자리: ${name}`); return values[name]; };
  return text.slice(from + 'kadan '.length, to).match(/'[^']*'|(?:[^\s<]|<[^>]*>)+/g)
    .map(token => token.replace(/^'(.*)'$/, '$1').replace(/<([^>]*)>/g, filled));
}
function cliRig(parents) {
  const rig = swapRig({parents, by: SUP}), body = path.join(rig.home, 'body.md');
  fs.writeFileSync(body, `# 검수\n\n## 읽고 시작할 것\n- ${rig.context} — 기준\n`);
  rig.body = body;
  // 감시기가 새 관계표를 읽었다는 기록(swap-rig.mjs prepareSwap과 같은 줄).
  rig.loaded = () => appendLedger({kind: 'hierarchy-loaded', path: rig.graph,
    hash: createHash('sha256').update(fs.readFileSync(rig.graph)).digest('hex'), pid: process.pid}, rig.home);
  rig.update = (key, ...flags) =>
    ['card', 'update', key, '--revision', String(rig.card(key).revision), '--note', '시험', ...flags];
  // 거절된 명령의 오류 문구. 카드가 그대로인지도 본다.
  rig.refused = (key, ...flags) => {
    const before = rig.card(key), out = rig.raw(rig.update(key, ...flags));
    assert.notEqual(out.status, 0, out.stdout);
    assert.deepEqual(rig.card(key), before);
    return out.stderr.split('\n').find(line => line.includes('이미 맡겼거나'));
  };
  rig.fill = {제목: '재검수', 파일: body, '새 검수자': B, 지시: '새로 맡기는 검수', 이유: '검수자 교체', 후임: B,
    관계표: rig.graph, 문서: rig.context, 새ID: 'card-next'};
  return rig;
}

test('안내 명령: 업무에 연결된 검수는 work execute로 새 검수자에게 맡기고 옛 카드를 대체로 닫는다. 끝난 업무는 reopen부터',
  {skip: !hasTmux, timeout: 180_000}, async () => {
    const rig = cliRig({[A]: SUP, [B]: SUP, [SUP]: '@user'});
    try {
      for (const role of [SUP, A, B]) await rig.start(role, IDLE, role === SUP ? 'conductor' : 'reviewer');
      rig.json(['work', 'create', WORK, '--title', '업무', '--goal', '목표', '--scope', '범위', '--acceptance', '조건',
        '--owner', SUP, '--repo-path', rig.home, '--board', 'qa']);
      const first = rig.json(['work', 'execute', WORK, '--revision', '1', '--phase', 'review', '--round', '1',
        '--title', '검수', '--body-file', rig.body, '--assign', A, '--dispatch', '검수하라', '--note', '첫 검수']).card.key;
      const text = rig.refused(first, '--role', B);
      const next = rig.json(typed(text, 'work execute', '--note <이유>', rig.fill));
      assert.deepEqual([next.card.role, next.card.status, next.card.rallyStep], [B, 'assigned', 'review']);
      await until(() => rig.received(B).includes('새로 맡기는 검수'), '새 검수자가 받은 지시');
      const closed = rig.json(rig.update(first, '--status', 'superseded', '--replaced-by', next.card.key));
      assert.deepEqual([closed.status, closed.role], ['superseded', A]);
      // 끝난 업무
      rig.json(rig.update(next.card.key, '--status', 'cancelled'));
      const {revision} = rig.json(['work', 'show', WORK]);
      rig.json(['work', 'cancel', WORK, '--revision', String(revision), '--result', '그만둠', '--note', '취소']);
      const later = rig.refused(first, '--role', B);
      assert.equal(rig.json(typed(later, 'work reopen', '--note <이유>', rig.fill)).status, 'open');
      assert.equal(rig.json(typed(later, 'work execute', '--note <이유>', rig.fill)).card.role, B);
    } finally { rig.cleanup(); }
  });

// 판이 없거나 판 이름에 쓸 수 없는 글자가 있으면 work execute가 배정을 거절한다. 판부터 적는 명령을 안내한다(지적 65af694a-1).
const BOARDS = [['blank', '', false], ['odd', 'my board', false], ['blank-closed', '', true]];
const boardText = (work, revision, closed) => '다른 검수자에게 맡기려면 새로 발령하고 이 카드는 대체로 닫아라: '
  + (closed ? `kadan work reopen ${work} --revision ${revision} --note <이유> 다음에 ` : '')
  + `kadan work update ${work} --revision ${revision + closed} --board <판> --note <이유> 다음에 `
  + `kadan work execute ${work} --revision ${revision + closed + 1} --phase review --round 1 --title <제목> `
  + '--body-file <파일> --assign <새 검수자> --dispatch <지시> --note <이유>';
test('안내 명령: 판이 없거나 쓸 수 없는 업무는 판부터 적고 새로 맡긴다. 끝난 업무는 reopen이 먼저다',
  {skip: !hasTmux, timeout: 240_000}, async () => {
    const rig = cliRig({[A]: SUP, [B]: SUP, [SUP]: '@user'});
    try {
      for (const role of [SUP, B]) await rig.start(role, IDLE, role === SUP ? 'conductor' : 'reviewer');
      for (const [id, board, closed] of BOARDS) {
        const work = `qa/${id}`, revision = () => String(rig.json(['work', 'show', work]).revision);
        rig.json(['work', 'create', work, '--title', '업무', '--goal', '목표', '--scope', '범위', '--acceptance', '조건',
          '--owner', SUP, '--repo-path', rig.home, ...(board ? ['--board', board] : [])]);
        const {key, resultPath} = rig.json(['card', 'create', `qa/card-${id}`, '--repo-path', rig.home,
          '--source', rig.body]);
        rig.json(rig.update(key, '--status', 'assigned', '--scope', '범위', '--board', 'qa', '--role', A,
          '--rally-id', 'r1', '--rally-title', '묶음', '--rally-round', '1', '--rally-step', 'review'));
        rig.json(['work', 'link', work, '--execution', key, '--phase', 'review', '--round', '1', '--revision', '1',
          '--note', '연결']);
        fs.writeFileSync(resultPath, '# 결과');
        rig.json(['card', 'report', key, '--revision', '2', '--outcome', 'pass', '--sha', HEAD], A);
        if (closed) {
          rig.json(rig.update(key, '--status', 'done'));
          rig.json(['work', 'cancel', work, '--revision', revision(), '--result', '그만둠', '--note', '취소']);
        }
        const text = rig.refused(key, '--role', B);
        assert.ok(text.includes(boardText(work, Number(revision()), closed)), text);
        const fill = {...rig.fill, 판: 'qa'};
        if (closed) assert.equal(rig.json(typed(text, 'work reopen', '--note <이유>', fill)).status, 'open');
        assert.equal(rig.json(typed(text, 'work update', '--note <이유>', fill)).board, 'qa');
        const {card} = rig.json(typed(text, 'work execute', '--note <이유>', fill));
        assert.deepEqual([card.role, card.status, card.board], [B, 'assigned', 'qa'], id);
      }
    } finally { rig.cleanup(); }
  });

test('안내 명령: kadan swap은 적힌 그대로 담당 세션을 넘기고, 넘긴 뒤 메모·닫기가 된다',
  {skip: !hasTmux, timeout: 180_000}, async () => {
    const rig = cliRig({[A]: SUP, [SUP]: '@user'});
    let id = null;
    try {
      for (const role of [SUP, A]) await rig.start(role, IDLE, role === SUP ? 'conductor' : 'reviewer');
      const key = rig.assign('card-review', A);
      rig.json(rig.update(key, '--rally-id', 'r1', '--rally-title', '묶음', '--rally-round', '1',
        '--rally-step', 'review'));
      fs.writeFileSync(path.join(rig.home, 'screens', `${B}.txt`), IDLE);
      const s = rig.json(typed(rig.refused(key, '--role', B), 'swap', null, rig.fill));
      id = s.id;
      await rig.screen(B, IDLE);
      const receipt = path.join(rig.home, 'receipt.json');
      fs.writeFileSync(receipt,
        JSON.stringify({taskIds: s.taskIds, evidencePaths: [rig.context], nextAction: '이어서 진행'}));
      rig.json(['swap', 'accept', id, '--receipt', receipt], B);
      const status = () => rig.json(['swap', 'status', id]);
      await until(() => status().phase === 'routes-pending', '관계표 반영 대기', 30_000);
      rig.loaded();
      await until(() => status().phase === 'complete' && !status().runner.pidAlive, '자동 인계 완료', 60_000);
      assert.equal(rig.card(key).role, B);
      assert.equal(rig.json(rig.update(key, '--title', '인계 뒤 고친 제목')).role, B);
      assert.match(rig.refused(key, '--role', A), new RegExp(`담당 ${B}\\)`));
      assert.equal(rig.json(rig.update(key, '--status', 'done')).status, 'done');
    } finally {
      // 자동 인계 프로그램이 남아 있으면 인계를 접어 스스로 끝나게 한다.
      if (id && rig.json(['swap', 'status', id]).runner?.pidAlive) rig.raw(['swap', 'abort', id]);
      rig.cleanup();
    }
  });

test('안내 명령: 업무 밖 검수는 card create로 새로 맡기고, 되돌리기 거절은 hold·cancelled로 이어진다',
  {skip: !hasTmux, timeout: 120_000}, () => {
    const rig = cliRig({[A]: SUP, [SUP]: '@user'});
    try {
      // 발령 대신 결과 등록으로 맡긴 카드를 만든다(세션이 필요 없다).
      const review = id => {
        const {key, resultPath} = rig.json(['card', 'create', `qa/${id}`, '--repo-path', rig.home,
          '--source', rig.body]);
        rig.json(rig.update(key, '--status', 'assigned', '--scope', '범위', '--board', 'qa', '--role', A,
          '--rally-id', 'r1', '--rally-title', '묶음', '--rally-round', '1', '--rally-step', 'review'));
        fs.writeFileSync(resultPath, '# 결과');
        rig.json(['card', 'report', key, '--revision', '2', '--outcome', 'pass', '--sha', HEAD], A);
        return key;
      };
      const open = review('card-open');
      const made = rig.json(typed(rig.refused(open, '--role', B), 'card create', `--supersedes ${open}`, rig.fill));
      assert.deepEqual([made.key, made.superseded.key, made.superseded.status], ['qa/card-next', open, 'superseded']);
      const ended = review('card-ended');
      rig.json(rig.update(ended, '--status', 'done'));
      const text = rig.refused(ended, '--role', B);
      assert.ok(!text.includes('--supersedes'), text);
      const after = typed(text, 'card create', '--source <파일>', {...rig.fill, 새ID: 'card-after'});
      assert.equal(rig.json(after).key, 'qa/card-after');
      const back = review('card-back');
      assert.ok(rig.refused(back, '--status', 'ready').endsWith(READY(back)));
      assert.equal(rig.json(rig.update(back, '--status', 'hold')).status, 'hold');
      assert.equal(rig.json(rig.update(back, '--status', 'cancelled')).status, 'cancelled');
    } finally { rig.cleanup(); }
  });

// 명령을 만드는 쪽(work-command)이 받는 옵션이 바뀌면 안내도 고쳐야 한다. 화면 없이도 모르는 옵션이 없는지 본다.
test('안내 명령: tmux가 없어도 work execute는 적힌 옵션으로 새 실행을 만든다', () => {
  const f = fixture(), key = f.review('linked'), body = path.join(f.home, 'body.md'), sent = [];
  fs.writeFileSync(body, `# 검수\n\n## 읽고 시작할 것\n- ${f.home}/AGENTS.md — 규칙\n`);
  let text;
  try { f.set(key, {role: X}); } catch (error) { text = error.message; }
  const [, , work, ...rest] = typed(text, 'work execute', '--note <이유>',
    {제목: '재검수', 파일: body, '새 검수자': B, 지시: '검수하라', 이유: '교체'});
  const flags = {};
  for (let i = 0; i < rest.length; i += 2) flags[rest[i].slice(2)] = rest[i + 1];
  const send = mail => { sent.push(mail.role); return {}; };
  const made = workCommand(['execute', work], flags, {home: f.home, by: SUP, send});
  assert.deepEqual([made.card.role, made.card.rallyStep, sent], [B, 'review', [B]]);
});
