import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {appendStream, createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {CardStore} from '../src/card-store.mjs';
import {cardCommand} from '../src/card-command.mjs';
import {createCenterHandler} from '../src/center-wall.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {plantReassign} from './helpers/old-reassign.mjs';

// Why: 보류(archived)는 시작 전 카드를 미뤄 두는 상태인데 발령한 카드에도 걸 수 있어, 끝난 판이 진행 전으로 돌아가 보였다
// (TODO:KDN-TODO-1079·1099). 발령 이력이 있는 카드의 보류 전환만 거절한다. 문구는 2026-12-29 [kyle]이 정한 글자 그대로라
// 상수를 가져오지 않고 여기 다시 적는다.
const REFUSED = '발령한 카드는 보류(archived)로 바꿀 수 없다 — 잠시 멈추려면 --status hold, 그만두려면 --status cancelled를 써라';
const BROKEN = '원장 손상: 발령 확인 불가';
const BOSS = '시험감독', ROLE = '시험작업자';
const exactly = text => error => { assert.equal(error.message, text); return true; };

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-archive-refuse-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  const cards = new CardStore(home), handler = createCenterHandler(home);
  const create = (id, repo = 'repo') => cards.create({repo, id, repoPath: home, body: '# ' + id, by: BOSS}).key;
  const set = (key, fields, note = '상태 설정') =>
    cards.update(key, fields, {revision: cards.get(key).revision, by: BOSS, note});
  const assign = (key, step = 'implementation') => set(key, {status: 'assigned', scope: '범위', board: '시험판', role: ROLE,
    rallyId: 'r-' + key.split('/')[1], rallyTitle: '묶음', rallyRound: '1', rallyStep: step});
  const ledger = (key, entry) => appendLedger({by: BOSS, role: ROLE, taskId: key.split('/')[1], executionKey: key, ...entry}, home);
  const send = (key, extra = {}) => ledger(key, {kind: 'send', digest: 'd', board: '시험판', ...extra});
  const done = (key, result = 'ok') => ledger(key, {kind: 'done', result});
  // 대시보드 폼은 저장할 때마다 상태·범위·담당을 모두 보낸다.
  const post = async (key, fields) => {
    const c = cards.get(key);
    const form = {key, revision: String(c.revision), noteKind: 'decision', note: '화면 저장', title: c.title, status: c.status,
      scope: c.scope, board: c.board ?? '', role: c.role ?? '', token: handler.token, ...fields};
    const req = Readable.from([Buffer.from(new URLSearchParams(form).toString())]);
    req.method = 'POST';
    req.headers = {accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded'};
    const out = {status: null, body: ''};
    await handler.handle(req, {writeHead(status) { out.status = status; }, end(text = '') { out.body += text; }},
      new URL('http://127.0.0.1/cards/update'));
    return out;
  };
  const cli = (key, flags, command = 'update') =>
    cardCommand([command, key], {revision: String(cards.get(key).revision), note: '명령', ...flags}, {home, by: BOSS});
  // 원장 발령·완료 없이 결과만 등록한다(우편함으로 맡긴 검수 등).
  const report = (key, outcome = 'pass') => {
    fs.writeFileSync(cards.get(key).resultPath, '# 결과');
    return cli(key, {outcome, sha: 'a'.repeat(40)}, 'report');
  };
  // 이 규칙 전에 발령(또는 결과 등록) 뒤 보류로 저장된 옛 카드. 지금은 저장소가 거절하므로 이력에 직접 적는다.
  const oldArchived = (id, {reported = false} = {}) => {
    const key = create(id);
    assign(key);
    if (reported) report(key); else { send(key); done(key, 'failed'); }
    const {history, body, path: file, resultPath, evidenceDir, ...last} = cards.get(key);
    appendStream(home, `cards/${key}/events.jsonl`, {...last, status: 'archived', revision: last.revision + 1,
      at: new Date().toISOString(), note: '옛 보류'});
    return key;
  };
  // 세 입구(저장소·CLI·대시보드 폼)가 모두 같은 글자로 거절하고 카드는 그대로다.
  const refusesEverywhere = async (key, label, text = REFUSED) => {
    const before = cards.get(key);
    assert.throws(() => set(key, {status: 'archived'}), exactly(text), label);
    assert.throws(() => cli(key, {status: 'archived'}), exactly(text), label);
    const page = await post(key, {status: 'archived'});
    assert.deepEqual([page.status, page.body], [409, text], label);
    const after = cards.get(key);
    assert.deepEqual([after.status, after.revision], [before.status, before.revision], label);
  };
  return {home, cards, create, set, assign, ledger, send, done, post, cli, report, oldArchived, refusesEverywhere};
}

test('거절: 발령한 카드는 지금 어떤 상태든 저장소·CLI·대시보드 모두 정한 문구로 거절하고 카드는 그대로다', async () => {
  const f = fixture();
  for (const status of ['assigned', 'hold', 'done', 'cancelled', 'superseded', 'ready', 'draft']) {
    const key = f.create('sent-' + status);
    f.assign(key); f.send(key);
    if (status !== 'assigned') f.set(key, {status, ...(status === 'superseded' ? {replacedByText: '이어받은 일'} : {})});
    assert.equal(f.cards.get(key).status, status);
    await f.refusesEverywhere(key, status);
  }
});

test('거절: 인계 뒤, 완료 기록만 있는 카드, 짧은 ID로만 적힌 옛 발령도 발령 이력이다', async () => {
  const f = fixture();
  const moved = f.create('moved');
  f.assign(moved); f.send(moved);
  appendLedger({kind: 'handover', phase: 'transferred', handoverId: 'h1', from: ROLE, to: '후임', taskIds: [moved], by: BOSS}, f.home);
  await f.refusesEverywhere(moved, '인계');
  const finished = f.create('finished');
  f.assign(finished); f.done(finished);
  await f.refusesEverywhere(finished, '완료만');
  const short = f.create('short');
  f.assign(short); f.send(short, {executionKey: undefined});
  await f.refusesEverywhere(short, '짧은 ID');
  const legacy = f.create('legacy');
  appendStream(f.home, 'ledger.jsonl', {t: '2026-01-01T00:00:00Z', kind: 'send', role: ROLE, taskId: 'legacy', by: BOSS});
  await f.refusesEverywhere(legacy, '과거 원문');
});

test('허용: 발령한 적이 없으면 어떤 상태든 지금처럼 보류로 바뀐다', () => {
  const f = fixture(), archives = (key, label) => assert.equal(f.set(key, {status: 'archived'}).status, 'archived', label);
  // 다른 카드의 발령, 이름이 같은 다른 저장소 카드의 발령은 이 카드의 이력이 아니다.
  const other = f.create('other'), twin = f.create('same', 'elsewhere');
  for (const key of [other, twin]) { f.assign(key); f.send(key); }
  archives(f.create('same'), '이름이 같은 다른 저장소 카드');
  archives(f.create('draft'), 'draft');
  const ready = f.create('ready');
  f.set(ready, {status: 'ready', scope: '범위'});
  archives(ready, 'ready');
  const assigned = f.create('assigned');
  f.assign(assigned);
  archives(assigned, '전달 없는 assigned');
  const cancelled = f.create('cancelled');
  f.set(cancelled, {status: 'cancelled'});
  archives(cancelled, '발령 없는 cancelled');
  const events = {
    plan: {kind: 'plan', board: '시험판'},
    'send-failed': {kind: 'send-failed', reason: '세션 없음'},
    '우편함 우편': {kind: 'send', digest: 'd', transport: 'mailbox'},
    '작업 번호 없는 우편': {kind: 'send', digest: 'd', taskId: undefined},
  };
  for (const [name, entry] of Object.entries(events)) {
    const key = f.create('only-' + entry.kind + Object.keys(events).indexOf(name));
    f.assign(key); f.ledger(key, entry);
    archives(key, name);
  }
});

test('옛 보류 카드: 보류를 유지한 메모·칸 저장은 되고, 다른 상태로 바꾼 뒤 다시 보류로는 못 바꾼다', async () => {
  for (const next of ['hold', 'cancelled', 'done']) {
    const f = fixture(), key = f.oldArchived('old');
    assert.equal(f.cli(key, {}, 'note').status, 'archived');
    assert.equal(f.set(key, {scope: '넓힌 범위'}).status, 'archived');
    assert.equal(f.cli(key, {status: 'archived', title: '새 제목'}).title, '새 제목');
    const page = await f.post(key, {note: '화면 메모'});
    assert.notEqual(page.status, 409, page.body);
    const kept = f.cards.get(key);
    assert.deepEqual([kept.status, kept.scope, kept.note], ['archived', '넓힌 범위', '화면 메모']);
    assert.equal(f.set(key, {status: next}).status, next);
    await f.refusesEverywhere(key, next);
  }
});

test('원장에 깨진 줄이 있으면 발령 이력을 확인할 수 없어 보류 전환만 거절한다', async () => {
  const f = fixture(), fresh = f.create('fresh'), old = f.oldArchived('old');
  const sent = f.create('sent');
  f.assign(sent); f.send(sent);
  appendStream(f.home, 'ledger.jsonl', {broken: true, raw: '{'});
  await f.refusesEverywhere(fresh, '발령 기록이 보이지 않는 카드', BROKEN);
  await f.refusesEverywhere(sent, '발령 기록이 보이는 카드');
  assert.equal(f.set(old, {scope: '메모'}).status, 'archived', '이미 보류인 카드의 저장은 막지 않는다');
  assert.equal(f.set(fresh, {status: 'cancelled'}).status, 'cancelled', '다른 상태로는 바꿀 수 있다');
});

// 준비(원장 읽기)를 마치고 쓰기 잠금을 잡기 직전에 다른 프로세스가 원장에 적는 경우를 만든다.
const raced = (f, write) => {
  const store = new CardStore(f.home);
  store.locked = fn => { write(); return CardStore.prototype.locked.call(store, fn); };
  return key => store.update(key, {status: 'archived'}, {revision: f.cards.get(key).revision, by: BOSS, note: '보류'});
};

test('경합: 원장을 읽은 뒤 잠금 전에 붙은 발령·완료도 놓치지 않고, 무관한 줄이면 그대로 보류가 된다', () => {
  for (const kind of ['send', 'done']) {
    const f = fixture(), key = f.create('race');
    f.assign(key);
    const before = f.cards.get(key).revision;
    assert.throws(() => raced(f, () => f[kind](key))(key), exactly(REFUSED), kind);
    assert.deepEqual([f.cards.get(key).status, f.cards.get(key).revision], ['assigned', before]);
  }
  const f = fixture(), key = f.create('calm'), other = f.create('other');
  f.assign(key); f.assign(other);
  assert.equal(raced(f, () => f.send(other))(key).status, 'archived');
});

test('1099: 구현 완료 뒤 pass로 끝난 검수 카드를 보류로 바꾸는 길이 없어 "구현 done + 보류한 검수 pass"가 새로 생기지 않는다', async () => {
  const f = fixture(), impl = f.create('impl'), review = f.create('review');
  f.assign(impl); f.send(impl); f.done(impl); f.set(impl, {status: 'done'});
  f.assign(review, 'review'); f.send(review);
  fs.writeFileSync(f.cards.get(review).resultPath, '# 합격');
  f.cli(review, {outcome: 'pass', sha: 'a'.repeat(40)}, 'report');
  await f.refusesEverywhere(review, '결과 등록 뒤');
  f.done(review); f.set(review, {status: 'done'});
  await f.refusesEverywhere(review, '카드 완료 뒤');
  const kept = f.cards.get(review);
  assert.deepEqual([kept.status, kept.result.outcome, kept.result.reviewedSha], ['done', 'pass', 'a'.repeat(40)]);
});

// ---- 결과만 등록된 카드(TODO:KDN-TODO-1122) ----
// Why: 원장에 발령·완료가 없어도 결과가 등록됐으면 맡아서 끝낸 카드다. 보류한 검수의 pass가 머지 판정에 새로 세지는 틈을 막는다.
test('1122 거절: 발령·완료 기록 없이 결과만 등록된 카드도 판정·상태와 상관없이 세 입구 모두 거절한다', async () => {
  const f = fixture();
  for (const outcome of ['implemented', 'pass', 'changes', 'exception', 'ok', 'failed']) {
    const key = f.create('reported-' + outcome);
    f.assign(key, 'review'); f.report(key, outcome);
    await f.refusesEverywhere(key, outcome);
    assert.equal(f.cards.get(key).result.outcome, outcome);
  }
  for (const status of ['draft', 'ready', 'hold', 'done', 'cancelled', 'superseded']) {
    const key = f.create('reported-then-' + status);
    f.assign(key, 'review'); f.report(key);
    // 결과가 있는 검수를 초안·설계완료로 되돌리는 것은 저장소가 막는다(KDN-TODO-1147). 그 전에 되돌린 옛 카드를 심는다.
    if (['draft', 'ready'].includes(status)) {
      plantReassign(f.home, key, {status, ...(status === 'ready' ? {board: null, role: null} : {})}, {by: BOSS});
    }
    else f.set(key, {status, ...(status === 'superseded' ? {replacedByText: '이어받은 일'} : {})});
    await f.refusesEverywhere(key, status);
  }
  const unassigned = f.create('reported-draft');
  f.report(unassigned);
  await f.refusesEverywhere(unassigned, '배정 없이 결과만');
});

test('1122 경합: 잠금 직전에 등록된 결과도 놓치지 않고 정한 문구로 거절한다', () => {
  const f = fixture(), key = f.create('race');
  f.assign(key, 'review');
  assert.throws(() => raced(f, () => f.report(key))(key), exactly(REFUSED));
  const kept = f.cards.get(key);
  assert.deepEqual([kept.status, kept.result.outcome], ['assigned', 'pass']);
});

test('1122 원장 손상: 결과가 등록된 카드는 발령 확인 불가가 아니라 정한 문구로 거절한다', async () => {
  const f = fixture(), reported = f.create('reported'), fresh = f.create('fresh');
  f.assign(reported, 'review'); f.report(reported);
  appendStream(f.home, 'ledger.jsonl', {broken: true, raw: '{'});
  await f.refusesEverywhere(reported, '결과 등록');
  await f.refusesEverywhere(fresh, '결과·발령 없음', BROKEN);
});

test('1122 옛 보류: 결과 등록 뒤 보류된 옛 카드는 메모·칸 저장이 되고, 다른 상태로 바꾼 뒤 다시 보류로는 못 바꾼다', async () => {
  for (const next of ['hold', 'cancelled', 'done']) {
    const f = fixture(), key = f.oldArchived('old', {reported: true});
    assert.equal(f.cards.get(key).result.outcome, 'pass');
    assert.equal(f.cli(key, {}, 'note').status, 'archived');
    assert.equal(f.cli(key, {status: 'archived', title: '고친 제목'}).title, '고친 제목');
    // 결과가 있는 검수의 범위는 옛 보류 카드에서도 못 바꾼다(KDN-TODO-1147).
    assert.throws(() => f.cli(key, {status: 'archived', scope: '넓힌 범위'}),
      /^Error: 이미 맡겼거나 결과가 있는 검수는 범위를 바꿀 수 없다/);
    const page = await f.post(key, {note: '화면 메모'});
    assert.notEqual(page.status, 409, page.body);
    assert.deepEqual([f.cards.get(key).status, f.cards.get(key).note], ['archived', '화면 메모']);
    assert.equal(f.set(key, {status: next}).status, next);
    await f.refusesEverywhere(key, next);
  }
});
