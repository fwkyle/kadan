// 인계 뒤 카드에 메모 한 줄을 남겨도 '현재 차례'는 후임이다(발견 F07).
// 메모를 저장할 때 후임 이름이 함께 적힌 것은 새 배정이 아니다. 진짜 재배정·상태 변경은 전처럼 '차례 확인 필요'다.
// 시계만 가짜로 두고 카드 저장소·원장·카드 센터는 진짜를 쓴다. 화면(세션 생존)은 목록으로 준다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {CardStore} from '../src/card-store.mjs';
import {buildCardCenter, liveSessionTree} from '../src/card-center.mjs';
import {cardTurn} from '../src/card-turn.mjs';
import {advanceListFacts} from '../src/card-list-facts.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';

const A = 'ct-worker', B = 'ct-worker-2', C = 'ct-worker-3', D = 'ct-worker-4';
const BASE = Date.parse('2026-01-05T00:00:00Z');
const rally = {rallyId: 'r1', rallyTitle: '묶음', rallyRound: '1', rallyStep: 'implementation'};

// 한 줄 적을 때마다 시계가 1분 간다. 배정(1분) → 발령(2분)까지 해 둔다.
function fixture(t, {dispatch = true} = {}) {
  t.mock.timers.enable({apis: ['Date'], now: BASE});
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-turn-handover-')), store = new CardStore(home);
  const tick = () => t.mock.timers.tick(60_000);
  const at = () => new Date().toISOString();
  const created = store.create({repo: 'repo', id: 'card-a', repoPath: home, body: '# 카드\n', by: '감독'});
  const key = created.key;
  const update = (patch, by = '감독', extra = {}) => { tick(); return store.update(key, patch, {revision: store.get(key).revision, by, note: '메모', ...extra}); };
  const f = {store, key, update,
    memo: () => update({}),
    report: role => update({activity: 'running'}, role, {noteKind: 'progress'}),
    send: role => { tick(); appendLedger({kind: 'send', role, session: `kadan-${role}`, taskId: 'card-a', executionKey: key, by: '감독', t: at()}, home); },
    done: role => { tick(); appendLedger({kind: 'done', role, session: `kadan-${role}`, taskId: 'card-a', executionKey: key, result: 'ok', by: '감독', t: at()}, home); },
    swap: (from, to, phase = 'transferred') => { tick(); appendLedger({kind: 'handover', phase, handoverId: `${from}-${to}`, from, to, taskIds: ['card-a'], by: '감독', t: at()}, home); },
    // 대시보드 목록 행처럼 이력 없이 사실만 든 카드와, 이력에서 만든 카드가 같은 답을 내야 한다.
    turn: () => {
      const card = store.get(key), entries = readLedger(home), now = Date.now();
      const view = source => cardTurn(buildCardCenter({cards: [source], entries, now,
        tree: liveSessionTree([A, B, C, D].map(role => ({role})), new Set([A, B, C, D].map(role => `kadan-${role}`)))}).cards[0], now);
      const {history, ...row} = card;
      let facts = null, previous = null;
      for (const entry of history) { facts = advanceListFacts(facts, previous, entry, now, {bounded: true}); previous = entry; }
      const fromHistory = view(card);
      assert.deepEqual(view({...row, listFacts: facts}), fromHistory, '목록 행과 이력의 답이 같다');
      return fromHistory;
    }};
  update({status: 'assigned', scope: '로컬', role: A, board: 'b', ...rally});
  if (dispatch) f.send(A);
  return f;
}
const isTurnOf = (f, role) => { const turn = f.turn(); assert.equal(turn.owner, role, turn.reason); assert.equal(turn.source, '지시 전달'); };
const isUnknown = f => { const turn = f.turn(); assert.equal(turn.owner, null); assert.equal(turn.label, '차례 확인 필요'); };

test('F07 인계 뒤 메모를 남겨도 후임 차례가 그대로다', t => {
  const f = fixture(t);
  isTurnOf(f, A);
  f.swap(A, B); isTurnOf(f, B);
  f.memo(); isTurnOf(f, B);
  f.memo(); isTurnOf(f, B);
});
// 실행에는 마지막 인계 시각만 남아 앞 줄(A→B)이 인계였는지 재배정이었는지 가릴 수 없다. 모르면 전처럼 확인 필요로 둔다.
test('F07 두 번 인계하고 그 사이에도 메모가 있으면 차례 확인 필요고, 후임의 시작 보고로 풀린다', t => {
  const f = fixture(t);
  f.swap(A, B); f.memo(); isTurnOf(f, B);
  f.swap(B, C); isUnknown(f); f.memo(); isUnknown(f);
  f.report(C); assert.equal(f.turn().owner, C);
});
test('F07 메모 없이 두 번 인계한 뒤 첫 메모도 마지막 후임 차례다', t => {
  const f = fixture(t);
  f.swap(A, B); f.swap(B, C); f.memo(); isTurnOf(f, C);
});
test('F07 후임이 시작 보고를 하면 진행 보고 기준으로 후임 차례다', t => {
  const f = fixture(t);
  f.report(A); f.swap(A, B); f.memo(); isTurnOf(f, B);
  f.report(B);
  assert.equal(f.turn().owner, B); assert.equal(f.turn().source, '진행 보고');
});
for (const phase of ['prepared', 'accepted', 'aborted']) test(`F07 확정 전 인계(${phase})에서는 메모 뒤에도 선임 차례다`, t => {
  const f = fixture(t);
  f.swap(A, B, phase); f.memo(); isTurnOf(f, A);
});

// ---- 전처럼 '차례 확인 필요'로 남아야 하는 경계 ----
test('F07 인계 없는 재배정은 차례 확인 필요다', t => {
  const f = fixture(t);
  f.update({role: B}); isUnknown(f); f.memo(); isUnknown(f);
});
test('F07 인계 뒤 다른 역할로 명시 재배정하면 차례 확인 필요다', t => {
  const f = fixture(t);
  f.swap(A, B); f.update({role: C}); isUnknown(f); f.memo(); isUnknown(f);
});
for (const memo of [false, true]) test(`F07 인계 뒤 B→C→B로 왕복 재배정하면 차례 확인 필요다(중간 메모 ${memo ? '있음' : '없음'})`, t => {
  const f = fixture(t);
  f.swap(A, B); if (memo) f.memo();
  f.update({role: C}); if (memo) f.memo();
  f.update({role: B}); isUnknown(f); f.memo(); isUnknown(f);
});
test('F07 왕복 재배정으로 끊긴 차례는 그 뒤 인계와 메모로 되살아나지 않는다', t => {
  const f = fixture(t);
  f.swap(A, B); f.update({role: C}); f.update({role: B}); isUnknown(f);
  f.swap(B, D); isUnknown(f); f.memo(); isUnknown(f);
});
test('F07 인계 전에 명시로 먼저 후임에게 재배정했으면 차례 확인 필요다', t => {
  const f = fixture(t);
  f.update({role: B}); f.swap(A, B); isUnknown(f); f.memo(); isUnknown(f);
});
test('F07 인계 뒤 상태를 바꾸면(멈췄다 다시 배정) 차례 확인 필요다', t => {
  const f = fixture(t);
  f.swap(A, B); f.update({status: 'hold'}); isUnknown(f);
  f.update({status: 'assigned'}); isUnknown(f); f.memo(); isUnknown(f);
});
test('F07 발령 뒤 상태를 바꿨다 되돌린 카드를 인계하면 메모 앞뒤 모두 차례 확인 필요다', t => {
  const f = fixture(t);
  f.update({status: 'hold'}); f.update({status: 'assigned'}); isUnknown(f);
  f.swap(A, B); isUnknown(f); f.memo(); isUnknown(f);
});
test('F07 답을 기다리는 질문은 인계 뒤 메모로 가려지지 않는다', t => {
  const f = fixture(t);
  f.update({}, A, {noteKind: 'question'}); f.swap(A, B);
  assert.match(f.turn().reason, /답변을 기다리는 질문/);
  f.memo(); assert.match(f.turn().reason, /답변을 기다리는 질문/);
});
test('F07 인계 뒤 새로 발령하면 그 발령 기준이고, 끝난 실행이면 차례 확인 필요다', t => {
  const f = fixture(t);
  f.swap(A, B); f.memo(); f.send(B); isTurnOf(f, B);
  f.done(B); isUnknown(f);
});
test('F07 인계 시각을 모르는 발령은 인정하지 않는다', t => {
  const f = fixture(t);
  f.swap(A, B); f.memo();
  const card = f.store.get(f.key), at = card.history[1].at;
  const run = {role: B, by: '감독', sentAt: at, at, state: 'unconfirmed', sessionState: 'alive'};
  for (const ownedAt of [undefined, null, 'bad', '2099-01-01T00:00:00Z'])
    assert.equal(cardTurn({...card, displayState: 'unconfirmed', runs: [{...run, ...(ownedAt === undefined ? {} : {ownedAt})}]}).owner, null, String(ownedAt));
});
