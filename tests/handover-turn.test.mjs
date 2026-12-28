// Why: 업무 차례(turnOwner)도 책임 감독(owner)처럼 확정된 인계만 따라간다(12-25 F01). 감시·우편 차례 반환·든 일·다음 행동이
// 같은 값을 읽는지와, 따라가면 안 되는 경우(미확정·중단 인계, 지난 차례, 인계 뒤 재지정)를 표로 고정한다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {currentResponsibility, turnState, withEffectiveOwner} from '../src/handover-state.mjs';
import {workFollowup} from '../src/work-followup.mjs';
import {heldRoles} from '../src/hierarchy-prune.mjs';
import {taskIdentity} from '../src/task-identity.mjs';
import {idleWorkEntries} from '../src/watch-supervisor.mjs';
import {buildSupervisorScope, previousGenerationWorks} from '../src/watch-scope.mjs';
import {workDashboardModel} from '../src/work-dashboard.mjs';
import {claimTurnReturn, planTurnReturn, revertTurnReturn} from '../src/mail-turn-return.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {WorkStore} from '../src/work-store.mjs';

const at = n => new Date(Date.UTC(2026, 11, 1, 0, n)).toISOString();
const [TOP, A, B, C, X] = ['r-상위', 'r-감독', 'r-감독-2', 'r-감독-3', 'r-감독-9'];
const handover = (from, to, n, phase = 'transferred') => ({kind: 'handover', phase, handoverId: `${from}-${to}-${n}`,
  from, to, taskIds: [], ...(n === null ? {} : {t: at(n)})});
const work = (extra = {}) => ({key: 'r/w', title: 't', goal: 'g', status: 'open', owner: TOP, turnOwner: A, turnAt: at(10),
  at: at(12), nextAction: '', revision: 2, history: [{owner: TOP, turnOwner: '', at: at(0)}],
  executions: [{key: 'r/e', phase: 'implementation', round: 1}], ...extra});
const child = n => ({key: 'r/e', id: 'e', status: 'done', role: 'r-작업자', at: at(n), runs: []});
const parents = (...leads) => new Map([[TOP, '@user'], ...leads.map(role => [role, TOP]), ['r-작업자', leads[0]]]);
const UNCONFIRMED = ['preparing', 'prepared', 'accepted', 'routes-pending', 'aborted'];

// [이름, 업무, 인계들, 기대 차례, 기대 책임 시각(차례가 옮겨졌을 때)]
const table = [
  ['인계 없음', work(), [], A, undefined],
  ['차례 뒤 확정 인계', work(), [handover(A, B, 20)], B, at(20)],
  ['연쇄 인계', work(), [handover(A, B, 20), handover(B, C, 30)], C, at(30)],
  ['넘겼다가 되받음', work(), [handover(A, B, 20), handover(B, A, 30)], A, at(30)],
  ['넘겼다가 되받은 뒤 다시 넘김', work(), [handover(A, B, 20), handover(B, A, 30), handover(A, C, 40)], C, at(40)],
  ['되받은 시각을 모름', work(), [handover(A, B, 20), handover(B, A, null)], A, null],
  ['되받은 뒤 다시 같은 이름을 지정', work({turnAt: at(35)}), [handover(A, B, 20), handover(B, A, 30)], A, undefined],
  ['차례를 적기 전 인계', work(), [handover(A, B, 5)], A, undefined],
  ['인계 뒤 다시 선임을 지정', work({turnAt: at(25)}), [handover(A, B, 20)], A, undefined],
  ['인계 뒤 후임이 아닌 역할을 지정', work({turnOwner: X, turnAt: at(25)}), [handover(A, B, 20)], X, undefined],
  ['차례와 인계 사이에 있던 후임의 옛 인계', work(), [handover(B, X, 15), handover(A, B, 20)], B, at(20)],
  ['turnAt이 없으면 업무 시각부터', work({turnAt: undefined}), [handover(A, X, 11), handover(A, B, 20)], B, at(20)],
  ['인계 시각을 모름', work(), [handover(A, B, null)], B, null],
  ['차례 없음', work({turnOwner: ''}), [handover(A, B, 20)], '', undefined],
  ...UNCONFIRMED.map(phase => [`미확정·중단: ${phase}`, work(), [handover(A, B, 20, phase)], A, undefined]),
];
for (const [name, raw, entries, role, since] of table) {
  test(`차례 표: ${name}`, () => {
    const before = structuredClone(raw), once = withEffectiveOwner(raw, entries);
    assert.deepEqual([once.turnOwner, once.turnOwnedAt], [role, since]);
    assert.equal(once.turnAt, raw.turnAt, 'turnAt 원문은 그대로다');
    assert.deepEqual(raw, before, '저장된 업무를 고치지 않는다');
    // 다시 불러도, 얕은 복사본에 다시 불러도 같다.
    for (const again of [withEffectiveOwner(once, entries), withEffectiveOwner({...once}, entries)]) {
      assert.deepEqual([again.turnOwner, again.turnOwnedAt], [role, since]);
    }
    // 다음 행동: 저장된 업무를 넘겨도 이미 인계를 얹은 업무를 넘겨도 같은 담당이다.
    for (const input of [raw, once, {...once}]) {
      const held = workFollowup({...input, status: 'hold'}, [], {transfers: entries});
      assert.equal(held.owner, role || TOP);
    }
    // 든 일: 저장된 업무(관계표 정리)와 인계를 얹은 업무(대시보드 지도)가 같은 답이다.
    for (const works of [[raw], [once]]) {
      const held = heldRoles({displayed: [], works, entries, identity: taskIdentity([])});
      assert.deepEqual([...held.keys()].sort(), [...new Set([TOP, role].filter(Boolean))].sort());
    }
  });
}

test('뒤에 붙은 인계도 이어서 따라간다: 이미 얹은 업무와 그 복사본', () => {
  const first = [handover(A, B, 20)], more = [...first, handover(B, C, 30)];
  const once = withEffectiveOwner(work(), first);
  for (const input of [once, {...once}]) assert.equal(withEffectiveOwner(input, more).turnOwner, C);
});

test('감시 책임: 후임이 차례를 받고 책임 시각은 인계 시각이라 새 세대 후임이 빠지지 않는다', () => {
  const start = (role, n) => ({kind: 'start', role, session: `kadan-${role}`, panePid: n, t: at(n)});
  // 후임 세션은 차례를 적은(10분) 뒤, 인계 확정(20분) 전에 떴다.
  const entries = [start(TOP, 0), start(A, 1), {kind: 'send', role: 'r-작업자', taskId: 'r/e', t: at(2)},
    {kind: 'done', role: 'r-작업자', taskId: 'r/e', result: 'ok', t: at(3)}, start(B, 15), handover(A, B, 20)];
  const cards = [child(3)], table = parents(B), works = [withEffectiveOwner(work(), entries)];
  assert.deepEqual(currentResponsibility(works[0], table, cards), {role: B, since: at(20)});
  const [idle] = idleWorkEntries(works, cards, table);
  assert.deepEqual([idle.role, idle.ownedAt, idle.turnValue], [B, at(20), undefined]);
  assert.ok(buildSupervisorScope(cards, entries, table, works).sessions.has(`kadan-${B}`));
  assert.deepEqual(previousGenerationWorks(works, entries, table, cards), []);
});

test('지난 차례(stale)는 인계 뒤에도 지난 차례이고 책임 감독에게 돌아간다', () => {
  const entries = [handover(A, B, 20)], cards = [child(15)], moved = withEffectiveOwner(work(), entries);
  assert.equal(turnState(work(), cards), 'stale');assert.equal(turnState(moved, cards), 'stale');
  assert.equal(currentResponsibility(moved, parents(B), cards).role, TOP);
});

test('차례와 책임이 같은 감독이면 인계 뒤에도 한 사람 몫이고 시각은 인계 시각이다', () => {
  const same = work({owner: A, history: [{owner: A, at: at(0)}]}), entries = [handover(A, B, 20)];
  assert.deepEqual(currentResponsibility(withEffectiveOwner(same, entries), parents(B), [child(15)]), {role: B, since: at(20)});
});

test('대시보드 업무 모델의 차례는 화면에 보이는 차례와 같은 이름이다: 폼이 이 값을 채운다', () => {
  const entries = [handover(A, B, 20)], cards = [child(3)];
  const [model] = workDashboardModel([work({mailRefs: []})], {cards}, entries);
  assert.deepEqual([model.turnOwner, model.turnLabel], [B, B]);
});

function store() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-handover-turn-'));
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  const works = new WorkStore(home);
  works.create({key: 'r/w', title: 't', goal: 'g', scope: 's', acceptance: 'a', owner: TOP, repoPath: home});
  works.change('r/w', 'update', {turnOwner: A}, {revision: 1, by: TOP, note: '맡김'});
  const transfer = (from, to, phase = 'transferred') => appendLedger({...handover(from, to, null, phase), t: new Date().toISOString()}, home);
  const letter = sender => ({sender, by: sender, recipient: TOP, workKey: 'r/w'});
  return {home, works, transfer, letter};
}

test('결과 우편: 연쇄 인계의 마지막 후임이 차례를 돌려주고, 전송 실패면 떠난 선임이 아니라 후임에게 돌아온다', () => {
  const f = store();f.transfer(A, B);f.transfer(B, C);
  for (const left of [A, B]) assert.equal(planTurnReturn(f.home, f.letter(left)), null, `${left}는 떠났다`);
  const plan = planTurnReturn(f.home, f.letter(C));
  assert.deepEqual(plan, {workKey: 'r/w', sender: C, owner: TOP});
  const claim = claimTurnReturn(f.home, plan, {warn: line => assert.fail(line)});
  assert.equal(f.works.get('r/w').turnOwner, TOP);
  assert.equal(revertTurnReturn(f.home, claim), true);
  assert.equal(f.works.get('r/w').turnOwner, C);
  assert.ok(planTurnReturn(f.home, f.letter(C)), '되돌린 뒤 다시 보낼 수 있다');
});

test('결과 우편: 미확정·중단 인계에서는 선임만 차례를 돌려준다', () => {
  for (const phase of UNCONFIRMED) {
    const f = store();f.transfer(A, B, phase);
    assert.equal(planTurnReturn(f.home, f.letter(B)), null, phase);
    assert.ok(planTurnReturn(f.home, f.letter(A)), phase);
  }
});

test('결과 우편: 판정 뒤 쓰기 전에 인계가 확정되면 떠난 선임의 차례 반환은 쓰지 않는다', () => {
  const f = store(), plan = planTurnReturn(f.home, f.letter(A)), warned = [];
  f.transfer(A, B);
  assert.equal(claimTurnReturn(f.home, plan, {warn: line => warned.push(line)}), null);
  assert.equal(f.works.get('r/w').turnOwner, A);
  assert.match(warned[0], /차례 반환 건너뜀/);
});
