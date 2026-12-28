import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CardStore } from '../src/card-store.mjs';
import { buildTree, renderTree } from '../src/cli-tree.mjs';
import { buildCardCenter } from '../src/card-center.mjs';
import { centerSummary } from '../src/center-summary.mjs';
import { executionKindByRole } from '../src/role-execution-kind.mjs';
import { createWallSnapshotLoader } from '../src/commands/tree-wall.mjs';

// 격리 홈, 고정 입력. 시험 역할 이름은 운영 이름을 쓰지 않는다.
// 카드 수정 시각(지금)보다 뒤여야 카드 센터가 실행 기록을 최신으로 본다.
const T = (n) => `2036-11-02T00:${String(n).padStart(2, '0')}:00Z`;
const alive = (...roles) => Object.fromEntries(roles.map((r, i) => [`kadan-${r}`, { pid: 100 + i, alive: true }]));
const start = (role, n, extra = {}) => ({ kind: 'start', role, session: `kadan-${role}`, panePid: 100, t: T(n), ...extra });

// 카드 하나를 role에 배정한다. 반환: { cards, taskId }
function assigned(store, home, id, role, step, boardName = 'b') {
  const c = store.create({ repo: 'repo', id, repoPath: home, body: `# ${id}` });
  const r = store.update(c.key, { status: 'ready', scope: '범위' }, { revision: 1, note: '승인' });
  return store.update(c.key, { status: 'assigned', role, board: boardName, rallyId: 'w', rallyTitle: 'w', rallyRound: '1', rallyStep: step },
    { revision: r.revision, note: '배정' });
}
const send = (role, taskId, n) => ({ kind: 'send', role, taskId, board: 'b', t: T(n) });
const done = (role, taskId, n) => ({ kind: 'done', role, taskId, result: 'ok', t: T(n) });
const home = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-badge-'));

function liveRolesOf({ entries, cards, works = [], aliveRoles }) {
  const tree = buildTree(entries, alive(...aliveRoles), cards);
  const cached = buildCardCenter({ cards, entries, tree });
  const kinds = executionKindByRole(cached.cards, works);
  const roles = tree.flatMap((b) => b.roles).map((r) => ({ ...r, executionKind: kinds.get(r.role) ?? null }));
  return Object.fromEntries(centerSummary({ ...cached, roles }).liveRoles.map((r) => [r.role, r]));
}

test('roleProfile: 마지막 start 값, 옛 start·start 없음은 null', () => {
  const entries = [start('배지-검수', 1, { roleProfile: 'reviewer' }), start('배지-옛', 2), start('배지-기반', 3, { roleProfile: undefined })];
  const live = liveRolesOf({ entries, cards: [], aliveRoles: ['배지-검수', '배지-옛', '배지-기반', '배지-없음'] });
  assert.equal(live['배지-검수'].roleProfile, 'reviewer');
  assert.equal(live['배지-옛'].roleProfile, null);
  assert.equal(live['배지-기반'].roleProfile, null);
  assert.equal(live['배지-없음'].roleProfile, null);
  assert.equal(live['배지-검수'].executionKind, null);
});

test('roleProfile: 같은 세션이 다른 프로필로 다시 시작되면 마지막 값', () => {
  const entries = [start('배지-작업', 1, { roleProfile: 'worker' }), start('배지-작업', 5, { roleProfile: 'reviewer' })];
  assert.equal(liveRolesOf({ entries, cards: [], aliveRoles: ['배지-작업'] })['배지-작업'].roleProfile, 'reviewer');
});

test('executionKind: 미완료 배정 review면 review, done이면 null', () => {
  const h = home(), store = new CardStore(h);
  const card = assigned(store, h, 'k-review', '배지-검수', 'review');
  const base = [start('배지-검수', 1, { roleProfile: 'reviewer' }), { kind: 'plan', taskId: 'k-review', board: 'b', t: T(2) }, send('배지-검수', 'k-review', 3)];
  assert.equal(liveRolesOf({ entries: base, cards: [card], aliveRoles: ['배지-검수'] })['배지-검수'].executionKind, 'review');
  const finished = [...base, done('배지-검수', 'k-review', 4)];
  assert.equal(liveRolesOf({ entries: finished, cards: [card], aliveRoles: ['배지-검수'] })['배지-검수'].executionKind, null);
});

test('executionKind: 업무 연결의 phase가 있으면 그 값(release·other 포함), 미완료 둘이면 가장 최근 발령', () => {
  const h = home(), store = new CardStore(h);
  const older = assigned(store, h, 'k-old', '배지-작업', 'implementation');
  const newer = assigned(store, h, 'k-new', '배지-작업', 'implementation');
  const entries = [start('배지-작업', 1, { roleProfile: 'worker' }),
    { kind: 'plan', taskId: 'k-old', board: 'b', t: T(2) }, send('배지-작업', 'k-old', 3),
    { kind: 'plan', taskId: 'k-new', board: 'b', t: T(4) }, send('배지-작업', 'k-new', 5)];
  const works = [{ key: 'repo/w', executions: [{ key: older.key, phase: 'implementation', round: 1 }, { key: newer.key, phase: 'release', round: 1 }] }];
  assert.equal(liveRolesOf({ entries, cards: [older, newer], works, aliveRoles: ['배지-작업'] })['배지-작업'].executionKind, 'release');
  // 최근 것이 끝나면 남은 미완료(오래된 것)가 나온다.
  const after = [...entries, done('배지-작업', 'k-new', 6)];
  assert.equal(liveRolesOf({ entries: after, cards: [older, newer], works, aliveRoles: ['배지-작업'] })['배지-작업'].executionKind, 'implementation');
});

const kindOf = (cards, role = '배지-작업', works = [], year = 2036) => executionKindByRole(buildCardCenter({ cards, entries: sends(cards, role, year), tree: [] }).cards, works).get(role) ?? null;
// 카드마다 발령(plan+send)을 순서대로 적는다. 발령 시각은 T(10 + 순번*2)다.
function sends(cards, role, year) {
  const at = (n) => T(n).replace('2036', String(year));
  return cards.flatMap((c, i) => [{ kind: 'plan', taskId: c.id, board: 'b', t: at(10 + i * 2) }, { ...send(role, c.id, 11 + i * 2), t: at(11 + i * 2) }]);
}

test('executionKind F1: 일시정지(hold) 카드는 현재 실행이 아니다', () => {
  const h = home(), store = new CardStore(h);
  const card = assigned(store, h, 'k-hold', '배지-작업', 'review');
  const held = store.update(card.key, { status: 'hold' }, { revision: card.revision, note: '멈춤' });
  assert.equal(kindOf([held]), null);
});

test('executionKind F5: 저장 상태가 보관·완료·취소·대체면 과거 발령이 있어도 현재 실행이 아니다', () => {
  for (const status of ['archived', 'done', 'cancelled', 'superseded']) {
    const h = home(), store = new CardStore(h);
    const card = assigned(store, h, `k-${status}`, '배지-작업', 'review');
    // 발령(send)이 저장 결정보다 뒤인 입력: 표시 상태는 확인 필요로 계산되지만 저장 상태가 끝이다.
    const patch = status === 'superseded' ? { status, replacedByText: '후속 작업' } : { status };
    const closed = store.update(card.key, patch,{ revision: card.revision, note: '끝' });
    assert.equal(kindOf([closed]), null, status);
  }
});

test('executionKind F2: 오래된 카드의 제목 수정이 가장 최근 발령을 덮지 않는다', () => {
  const h = home(), store = new CardStore(h);
  const old = assigned(store, h, 'k-f2-old', '배지-작업', 'implementation');
  const recent = assigned(store, h, 'k-f2-new', '배지-작업', 'review');
  const edited = store.update(old.key, { title: '제목만 고침' }, { revision: old.revision, note: '제목' });
  // 발령은 과거(2020), 제목 수정은 지금이라 수정 시각이 발령보다 늦다.
  assert.equal(kindOf([edited, recent], '배지-작업', [], 2020), 'review');
});

test('executionKind F3: 가장 최근 발령 실행에 종류가 없으면 과거 종류를 쓰지 않고 null', () => {
  const h = home(), store = new CardStore(h);
  const old = assigned(store, h, 'k-f3-old', '배지-작업', 'review');
  const recent = assigned(store, h, 'k-f3-new', '배지-작업', 'review');
  const blank = store.update(recent.key, { rallyId: null, rallyTitle: null, rallyRound: null, rallyStep: null }, { revision: recent.revision, note: '묶음 지움' });
  assert.equal(kindOf([old, blank]), null);
});

test('executionKind F4: 관리 카드(coordination)는 실행으로 세지 않는다', () => {
  const h = home(), store = new CardStore(h);
  const card = assigned(store, h, 'k-coord', '배지-작업', 'review');
  const coord = store.update(card.key, { workType: 'coordination' }, { revision: card.revision, note: '관리 카드' });
  assert.equal(kindOf([coord]), null);
});

test('원장·카드·업무 읽기 횟수는 두 칸을 더해도 한 번씩이다', () => {
  const h = home();
  process.env.KADAN_HOME = h;
  try {
    const loader = createWallSnapshotLoader(null, { listOnly: true });
    let reads = 0;
    const data = loader.read();
    reads += 1;
    const snapshot = loader.build(data);
    assert.equal(reads, 1);
    const summary = centerSummary(snapshot.center);
    assert.ok(Array.isArray(summary.liveRoles));
    for (const role of summary.liveRoles) assert.ok('roleProfile' in role && 'executionKind' in role);
  } finally {
    delete process.env.KADAN_HOME;
  }
});

// 잠재우기 PR-3 기대값 표 (라): 역할 나무의 sleep 칸과 `kadan tree --legacy` 글자. [T…]가 표의 줄이다.
const CONVERSATION = '0197aaaa-1111-4222-8333-444455556666';
const stop = (role, n, extra = {}) => ({ kind: 'stop', role, session: `kadan-${role}`, by: '사람', t: T(n), ...extra });
const rolesOf = (entries, ...aliveRoles) => Object.fromEntries(
  buildTree(entries, alive(...aliveRoles), []).flatMap((b) => b.roles).map((r) => [r.role, r]));

test('[T1][T2][T3] 잠든 역할은 sleep 칸이 생기고 기존 칸(life·intendedStop)은 그대로다 — 그 밖의 역할은 null', () => {
  const entries = [
    start('잠-잠든', 1, { roleProfile: 'worker' }), stop('잠-잠든', 2, { sleep: true, conversation: CONVERSATION, by: '잠-감독' }),
    start('잠-꺼짐', 1), stop('잠-꺼짐', 2),
    start('잠-사라짐', 1), start('잠-살아', 1),
    start('잠-끝냄', 1), stop('잠-끝냄', 2, { sleep: true, conversation: CONVERSATION }), stop('잠-끝냄', 3, { sleepEnded: true }),
    start('잠-깨움', 1), stop('잠-깨움', 2, { sleep: true, conversation: CONVERSATION }), start('잠-깨움', 3),
    start('잠-번호없음', 1), stop('잠-번호없음', 2, { sleep: true, by: undefined }),
  ];
  const roles = rolesOf(entries, '잠-살아');
  assert.deepEqual(roles['잠-잠든'].sleep, { at: T(2), by: '잠-감독', hasConversation: true });
  assert.deepEqual([roles['잠-잠든'].life, roles['잠-잠든'].intendedStop, roles['잠-잠든'].roleProfile],
    [{ state: 'dead', stoppedAt: T(2) }, true, 'worker'], 'T3: 기존 칸은 일부러 끈 역할 그대로');
  for (const role of ['잠-꺼짐', '잠-사라짐', '잠-살아', '잠-끝냄', '잠-깨움']) assert.equal(roles[role].sleep, null, role);
  assert.deepEqual(roles['잠-번호없음'].sleep, { at: T(2), by: '모름', hasConversation: false });
  // 칸은 더하기만 한다: sleep을 빼면 잠재움 칸을 모르는 판독기가 보던 모양과 같다.
  const plain = rolesOf(entries.map(({ sleep, ...entry }) => entry), '잠-살아');
  for (const role of ['잠-잠든', '잠-꺼짐', '잠-살아']) {
    const { sleep, ...rest } = roles[role], { sleep: none, ...before } = plain[role];
    assert.deepEqual(rest, before, role);
  }
});

test('[T4][T11][T12][T13] --legacy 글자: 잠든 역할은 잠재움(시각), 꺼진 역할은 죽음(stop), 세션이 살아 있으면 살아있음', () => {
  const entries = [
    start('잠-잠든', 1), stop('잠-잠든', 2, { sleep: true, conversation: CONVERSATION }),
    start('잠-꺼짐', 1), stop('잠-꺼짐', 2),
    start('잠-밖에서뜸', 1), stop('잠-밖에서뜸', 2, { sleep: true, conversation: CONVERSATION }),
  ];
  const tree = buildTree(entries, alive('잠-밖에서뜸'), []);
  const lines = renderTree(tree).split('\n'), line = (role) => lines.find((text) => text.includes(`역할 ${role} `));
  const clock = (value) => { const d = new Date(value); return [d.getHours(), d.getMinutes()].map((n) => String(n).padStart(2, '0')).join(':'); };
  assert.ok(line('잠-잠든').includes(`잠재움(${clock(T(2))})`), line('잠-잠든'));
  assert.ok(!line('잠-잠든').includes('죽음'));
  assert.ok(line('잠-꺼짐').includes(`죽음(stop ${clock(T(2))})`), line('잠-꺼짐'));
  assert.ok(line('잠-밖에서뜸').includes('살아있음'), line('잠-밖에서뜸'));
  const outside = tree.flatMap((b) => b.roles).find((r) => r.role === '잠-밖에서뜸');
  assert.deepEqual([outside.life.state, outside.sleep?.at], ['alive', T(2)], 'T4: 나무는 원장과 세션을 섞어 판정하지 않는다');
});

test('[T14] 기본 kadan tree(요약)의 역할 칸은 그대로다 — 잠든 역할은 살아 있는 역할 목록에 없고 sleep 칸도 싣지 않는다', () => {
  const entries = [start('잠-살아', 1, { roleProfile: 'worker' }), start('잠-잠든', 1),
    stop('잠-잠든', 2, { sleep: true, conversation: CONVERSATION })];
  const live = liveRolesOf({ entries, cards: [], aliveRoles: ['잠-살아'] });
  assert.deepEqual(Object.keys(live), ['잠-살아']);
  assert.equal('sleep' in live['잠-살아'], false);
});
