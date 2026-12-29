import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {appendStream, createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {CardStore} from '../src/card-store.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {buildCardCenter} from '../src/card-center.mjs';
import {executionBucket, executionHealth} from '../src/dashboard-execution.mjs';
import {heldRoles} from '../src/hierarchy-prune.mjs';
import {taskIdentity} from '../src/task-identity.mjs';
import {planStaleNotices} from '../src/watch-stale-notice.mjs';
import {cardEvents, UNCONFIRMED_GRACE_MS} from '../src/explain-events.mjs';
import {dashboardFixture} from './helpers/dashboard-fixture.mjs';

// Why: 한 번 발령한 카드를 보류(archived)로 바꿔도 옛 실행 기록이 앞서 '실패 확인 필요'·'세션 확인 필요'로 남고
// '오래된 미확정'에 계속 세어졌다(2026-12-28). 저장 결정이 마지막 실행보다 나중이면 보류로 보여야 한다.
// 2026-12-29부터 발령한 카드를 새로 보류로 바꾸는 것은 거절한다(tests/archived-reject-issued-card.test.mjs). 그 전에 저장된
// 옛 보류 카드는 그대로 남아 있으므로, 아래 표시·집계 규칙은 옛 카드를 위해 지킨다.
// 시각은 실제 순서(발령 → 결과 → 보류)의 현재 시각을 쓴다. 같은 밀리초면 순서를 가릴 수 없어 사이를 띄운다.
const BOSS = '시험감독';
const tick = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);

function ops(home) {
  const cards = new CardStore(home);
  const patch = (key, fields, note = '상태 설정') => {
    tick();
    const saved = cards.update(key, fields, {revision: cards.get(key).revision, by: BOSS, note});
    tick();
    return saved;
  };
  const assign = (key, role) => patch(key, {status: 'assigned', scope: '범위', board: '시험판', role,
    rallyId: 'r-' + key.split('/')[1], rallyTitle: '묶음', rallyRound: '1', rallyStep: 'implementation'});
  const ledger = (kind, key, role, extra) => {
    tick();
    const taskId = key.split('/')[1];
    appendLedger({kind, by: kind === 'send' ? BOSS : role, role, taskId, executionKey: key, ...extra}, home);
    tick();
  };
  const send = (key, role) => ledger('send', key, role, {digest: `${role}-${key}`, board: '시험판'});
  const finish = (key, role, result) => ledger('done', key, role, {result});
  // 발령한 카드의 옛 보류: 새 전환은 거절되는 것을 확인하고, 거절이 생기기 전에 저장된 모양을 이력에 직접 적는다.
  const oldArchive = key => {
    assert.throws(() => patch(key, {status: 'archived'}), /^Error: 발령한 카드는 보류\(archived\)로 바꿀 수 없다/);
    const {history, body, path: file, resultPath, evidenceDir, ...last} = cards.get(key), at = new Date().toISOString();
    appendStream(home, `cards/${key}/events.jsonl`, {...last, status: 'archived', statusReason: '상태 설정',
      resolutionOwner: null, nextAction: null, turnOwner: null, turnAt: null, turnBy: null, turnRevision: null,
      revision: last.revision + 1, by: BOSS, at, noteKind: 'decision', note: '상태 설정'});
    tick();
  };
  return {cards, patch, assign, send, finish, oldArchive};
}

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-archived-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  const f = ops(home);
  // 발령까지 마친 카드. result가 없으면 결과 없이 남은 미완료 실행이다.
  const dispatched = (id, role, result) => {
    const {key} = f.cards.create({repo: 'repo', id, repoPath: home, body: '# ' + id, by: BOSS});
    f.assign(key, role);
    f.send(key, role);
    if (result) f.finish(key, role, result);
    return key;
  };
  // runtimeKnown이 참이고 tree가 비면 담당 세션이 없는 것(orphaned), 거짓이면 생존을 모르는 것(unconfirmed)이다.
  const center = (runtimeKnown = true) => buildCardCenter({cards: f.cards.list(), entries: readLedger(home), tree: [], runtimeKnown});
  const view = (key, runtimeKnown) => center(runtimeKnown).cards.find(c => c.key === key);
  return {home, ...f, dispatched, center, view};
}

// [이름, 실행 결과, 세션 생존을 아는가, 보류 전 표시 상태]
const CASES = [
  ['실패한 실행', 'failed', true, 'failed'],
  ['담당 세션이 사라진 미완료 실행', null, true, 'orphaned'],
  ['생존을 모르는 미완료 실행', null, false, 'unconfirmed'],
];

for (const [name, result, known, before] of CASES) {
  test(`표시: ${name}이 있는 카드를 보류로 바꾸면 보류로 보이고 막힘·오래된 미확정에 들지 않는다`, () => {
    const f = fixture(), key = f.dispatched('old', 'A', result);
    // 담당이 다음 일로 넘어가면 '오래된 미확정'에 세어지는 조건까지 갖춘다.
    f.dispatched('next', 'A', null);
    assert.equal(f.view(key, known).displayState, before);
    assert.ok(['stuck', 'stale'].includes(executionBucket(f.view(key, known))));
    f.oldArchive(key);
    const card = f.view(key, known);
    assert.equal(card.displayState, 'archived');
    assert.equal(executionHealth(card).healthLabel, '보류');
    assert.equal(executionBucket(card), 'planned');
    assert.equal(f.center(known).summary.attention, 1, '확인 필요 수에는 아직 도는 다음 카드만 남는다');
  });
}

test('표시: 보류 뒤 새 발령이 나가면 일시정지와 똑같이 다시 실행 상태로 보인다', () => {
  for (const status of ['hold', 'archived']) {
    const f = fixture(), key = f.dispatched('again', 'A', 'failed');
    if (status === 'archived') f.oldArchive(key); else f.patch(key, {status});
    f.send(key, 'A');
    assert.equal(f.view(key).displayState, 'orphaned', status);
    assert.equal(f.view(key, false).displayState, 'unconfirmed', status);
  }
});

test('표시: 발령한 적 없는 카드의 보류는 그대로 보류다', () => {
  const f = fixture();
  const {key} = f.cards.create({repo: 'repo', id: 'fresh', repoPath: f.home, body: '# fresh', by: BOSS});
  f.patch(key, {status: 'archived'});
  assert.equal(f.view(key).displayState, 'archived');
  assert.equal(executionHealth(f.view(key)).healthLabel, '보류');
});

test('업무 마감: 실패 뒤 보류한 카드가 있으면 거절하고, 그 카드를 취소하면 마감된다', () => {
  const f = fixture(), works = new WorkStore(f.home);
  works.create({key: 'repo/w', title: '업무', goal: '결과', scope: '범위', acceptance: '조건', owner: BOSS, repoPath: f.home});
  const change = (action, fields) => works.change('repo/w', action, fields,
    {revision: works.get('repo/w').revision, by: BOSS, note: '확인'});
  change('execute', {title: '실행', body: '본문', phase: 'implementation', round: '1'});
  const {key} = works.get('repo/w').executions[0];
  f.assign(key, 'A');
  f.send(key, 'A');
  f.finish(key, 'A', 'failed');
  f.oldArchive(key);
  assert.throws(() => change('complete', {result: '근거'}), error => {
    assert.ok(error.message.startsWith(`끝나지 않은 실행 1건: ${key}(archived)`), error.message);
    return true;
  });
  assert.equal(works.get('repo/w').status, 'open');
  f.patch(key, {status: 'cancelled'});
  assert.equal(change('complete', {result: '근거'}).status, 'done');
});

test('관계표 정리: 실패 뒤 보류한 카드는 그 역할을 더 붙잡지 않는다', () => {
  const f = fixture(), key = f.dispatched('held', 'A', 'failed');
  const held = () => heldRoles({displayed: f.center(false).cards, works: [], entries: readLedger(f.home), identity: taskIdentity(f.cards.list())});
  assert.equal(held().get('A'), '미완료 카드');
  f.oldArchive(key);
  assert.equal(held().has('A'), false);
});

test('오래된 미확정 재안내: 담당이 다음 일로 넘어간 카드라도 보류로 바꾸면 보내지 않는다', () => {
  for (const result of ['failed', null]) {
    const f = fixture(), key = f.dispatched('old', 'A', result);
    f.dispatched('next', 'A', null);
    const keys = () => planStaleNotices({cards: f.cards.list(), entries: readLedger(f.home), liveSessions: new Set()}).flatMap(p => p.keys);
    assert.deepEqual(keys(), [key], '보류 전에는 안내 대상이다');
    f.oldArchive(key);
    assert.equal(f.view(key).movedOn, 'role', '넘어간 카드라는 표시는 남는다');
    assert.deepEqual(keys(), []);
  }
});

for (const [name, result, known, before] of CASES) {
  test(`설명 AI 사건: ${name}이 있는 카드를 보류로 바꾸면 막힘 사건이 없다`, () => {
    const f = fixture(), key = f.dispatched('old', 'A', result), later = Date.now() + 2 * UNCONFIRMED_GRACE_MS;
    const kinds = () => cardEvents(f.view(key, known), [], later).map(e => e.kind);
    assert.ok(kinds().includes('blocked'), `보류 전(${before})에는 막힘 사건이 있다`);
    f.oldArchive(key);
    assert.equal(kinds().includes('blocked'), false);
    assert.ok(kinds().includes('dispatch'), '발령 사건은 그대로다');
  });
}

test('대시보드 현황 응답: 발령 뒤 보류한 카드는 진행 전 보류로 나오고 막힘·오래된 미확정 수에 없다', async t => {
  const d = dashboardFixture({count: 4}), f = ops(d.home);
  t.after(() => d.server.close());
  // card-1·card-2: 발령 뒤 보류. card-3: 같은 실패를 그대로 둔 대조 카드. card-4: 담당 A의 다음 일.
  const dispatch = (n, role, result) => {
    const key = `demo/card-${n}`;
    f.assign(key, role); f.send(key, role);
    if (result) f.finish(key, role, result);
    return key;
  };
  const failed = dispatch(1, 'A', 'failed'), open = dispatch(2, 'A', null), left = dispatch(3, 'A', 'failed'), next = dispatch(4, 'A', null);
  for (const key of [failed, open]) f.oldArchive(key);
  await new Promise(resolve => d.server.listen(0, '127.0.0.1', resolve));
  const response = await fetch(`http://127.0.0.1:${d.server.address().port}/api/dashboard/status`);
  assert.equal(response.status, 200);
  const status = await response.json();
  const row = key => status.rows.find(r => r.key === key);
  for (const key of [failed, open]) assert.deepEqual([row(key)?.bucket, row(key)?.healthLabel], ['planned', '보류'], key);
  const keysOf = bucket => status.rows.filter(r => r.bucket === bucket).map(r => r.key);
  assert.deepEqual(keysOf('stale'), [left]);
  assert.deepEqual(keysOf('stuck'), [next]);
});
