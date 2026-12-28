import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTree } from '../src/cli-tree.mjs';
import { centerSummary } from '../src/center-summary.mjs';
import { buildCardCenter } from '../src/card-center.mjs';
import { buildLineage, lineageFor, roleLineage } from '../src/role-lineage.mjs';
import { startDigest } from '../src/secretary-resume.mjs';

// 고정 입력. 시험 역할 이름은 운영 이름을 쓰지 않는다.
const T = (n) => `2036-11-02T00:${String(n).padStart(2, '0')}:00Z`;
const start = (role, n, extra = {}) => ({ kind: 'start', role, session: `kadan-${role}`, panePid: 100 + n, t: T(n), ...extra });

// tree → center → centerSummary까지 실제 경로를 지난 liveRoles 한 칸을 본다.
function live(entries, roles) {
  const alive = Object.fromEntries(roles.map((r, i) => [`kadan-${r}`, { pid: 900 + i, alive: true }]));
  const tree = buildTree(entries, alive, []);
  const center = buildCardCenter({ cards: [], entries, tree });
  const nodes = tree.flatMap((b) => b.roles);
  const built = buildLineage(entries);
  const lineage = lineageFor(built, nodes.filter((r) => r.life.state === 'alive'));
  const flat = nodes.map((r) => ({ ...r, supersedes: lineage.get(r.role) ?? [],
    firstStartedAt: built.firstStartedAt.get(r.role) ?? null }));
  return Object.fromEntries(centerSummary({ ...center, roles: flat }).liveRoles.map((r) => [r.role, r]));
}

test('restart: 새 start의 restartOf로 옛 start를 찾아 panePid·로티 탭·대화를 담는다', () => {
  const old = start('세대-가', 1, { rottieTerminalId: 'term-A', conversationMode: 'resume', conversationRef: 'conv-old' });
  const next = start('세대-가', 5, { restartOf: startDigest(old), restartConversation: 'conv-X' });
  const got = live([old, next], ['세대-가'])['세대-가'].supersedes;
  assert.deepEqual(got, [{ source: 'restart', rottieTerminalId: 'term-A', panePid: '101', conversation: 'conv-X' }]);
});

test('firstStartedAt: 이름이 같으면 새 대화·재시작·복원·재사용 뒤에도 첫 start 시각이다', () => {
  const first = start('시각-가', 1);
  const entries = [first,
    start('시각-나', 2),
    start('시각-가', 3, { conversationMode: 'new' }),
    start('시각-가', 4, { conversationMode: 'fork' }),
    start('시각-가', 5, { conversationMode: 'resume' }),
    start('시각-가', 6, { restartOf: startDigest(first) }),
    start('시각-가', 7, { reopenOf: startDigest(first) }),
    start('시각-가', 8, { reason: 'server-restore' }),
    start('시각-가', 9, { reason: 'rottie-tab-restore' }),
    start('시각-가', 10, { reuseOf: startDigest(first) })];
  const got = live(entries, ['시각-가', '시각-나', '시각-없음']);
  assert.equal(got['시각-가'].firstStartedAt, first.t);
  assert.equal(got['시각-나'].firstStartedAt, T(2));
  assert.equal(got['시각-없음'].firstStartedAt, null);
});

test('firstStartedAt: 첫 start의 t가 없거나 날짜가 아니면 나중 start로 보충하지 않는다', () => {
  for (const t of [undefined, null, '', 'not-a-date', 123]) {
    const got = live([start('시각-잘못', 1, { t }), start('시각-잘못', 2)], ['시각-잘못']);
    assert.equal(got['시각-잘못'].firstStartedAt, null, String(t));
  }
});

test('firstStartedAt: 원장의 첫 사건을 고르고 날짜 문자열은 변환하지 않는다', () => {
  const t = '2036-11-02T09:01:00+09:00';
  const entries = [start('시각-순서', 1, { t }), start('시각-순서', 0)];
  assert.equal(buildLineage(entries).firstStartedAt.get('시각-순서'), t);
});

test('firstStartedAt: 옛 session 이름도 읽되 supersedes는 role 없는 start를 계속 제외한다', () => {
  const old = start('시각-옛', 1, { role: undefined, rottieTerminalId: 'legacy-tab' });
  const current = start('시각-옛', 3, { restartOf: startDigest(old) });
  const entries = [old, start('시각-명시', 2, { session: 'kadan-시각-다른' }), current];
  const got = live(entries, ['시각-옛', '시각-명시', '시각-다른']);
  assert.equal(got['시각-옛'].firstStartedAt, T(1));
  assert.equal(got['시각-명시'].firstStartedAt, T(2));
  assert.equal(buildLineage(entries).firstStartedAt.has('시각-다른'), false);
  assert.deepEqual(got['시각-옛'].supersedes, []);
  assert.deepEqual(roleLineage(entries), roleLineage(entries.slice(1)));
});

test('restart: 옛 start에 대화가 적혀 있고 restartConversation이 없으면 옛 값, fork 대화는 쓰지 않는다', () => {
  const old = start('세대-나', 1, { conversationMode: 'fork', conversationRef: 'parent' });
  const next = start('세대-나', 5, { restartOf: startDigest(old) });
  assert.deepEqual(roleLineage([old, next]).get('세대-나'),
    [{ source: 'restart', rottieTerminalId: null, panePid: '101', conversation: null }]);
});

test('restart: 못 찾는 지문이면 담지 않는다(추측 금지)', () => {
  const next = start('세대-다', 5, { restartOf: 'deadbeef' });
  assert.deepEqual(live([start('세대-다', 1), next], ['세대-다'])['세대-다'].supersedes, []);
});

test('adopt: accepted의 sourceTerminalId를 받는 역할에 담는다. 값이 없으면 담지 않는다', () => {
  const entries = [
    start('세대-라', 1),
    { kind: 'adopt', phase: 'accepted', role: '세대-라', adoptionId: 'a1', sourceTerminalId: 'term-T', t: T(2) },
    { kind: 'adopt', phase: 'finished', role: '세대-라', adoptionId: 'a1', t: T(3) },
    { kind: 'adopt', phase: 'accepted', role: '세대-마', adoptionId: 'a2', sourceTerminalId: null, t: T(4) },
  ];
  const got = live(entries, ['세대-라', '세대-마']);
  assert.deepEqual(got['세대-라'].supersedes, [{ source: 'adopt', rottieTerminalId: 'term-T', panePid: null, conversation: null }]);
  assert.deepEqual(got['세대-마'].supersedes, []);
});

test('handover: complete면 from의 마지막 start 값을 to에 담고, aborted는 담지 않는다', () => {
  const from = start('세대-바', 1, { rottieTerminalId: 'term-B', conversationMode: 'resume', conversationRef: 'conv-B' });
  const entries = [from, start('세대-사', 2),
    { kind: 'handover', phase: 'transferred', handoverId: 'h1', from: '세대-바', to: '세대-사', t: T(3) },
    { kind: 'handover', phase: 'complete', handoverId: 'h1', from: '세대-바', to: '세대-사', t: T(4) },
    { kind: 'handover', phase: 'aborted', handoverId: 'h2', from: '세대-바', to: '세대-아', t: T(5) }];
  const got = roleLineage(entries);
  assert.deepEqual(got.get('세대-사'), [{ source: 'handover', rottieTerminalId: 'term-B', panePid: '101', conversation: 'conv-B' }]);
  assert.equal(got.has('세대-아'), false);
});

test('두 번 restart: 사슬 2개, 가까운 것부터. 11번째부터는 자른다', () => {
  const s1 = start('세대-자', 1, { rottieTerminalId: 'term-1' });
  const s2 = start('세대-자', 2, { restartOf: startDigest(s1), rottieTerminalId: 'term-2' });
  const s3 = start('세대-자', 3, { restartOf: startDigest(s2) });
  assert.deepEqual(roleLineage([s1, s2, s3]).get('세대-자').map((x) => x.rottieTerminalId), ['term-2', 'term-1']);
  const chain = [start('세대-차', 0, { rottieTerminalId: 't0' })];
  for (let i = 1; i <= 12; i++) chain.push(start('세대-차', i, { restartOf: startDigest(chain.at(-1)), rottieTerminalId: `t${i}` }));
  const got = roleLineage(chain).get('세대-차');
  assert.equal(got.length, 10);
  assert.equal(got[0].rottieTerminalId, 't11');
});

test('교체 없음 → 빈 목록(null 아님)', () => {
  const got = live([start('세대-카', 1)], ['세대-카'])['세대-카'];
  assert.deepEqual(got.supersedes, []);
});

test('원장 읽기 불변: 받은 사건 배열을 한 번만 훑고 다른 것을 읽지 않는다', () => {
  const entries = [start('세대-타', 1), start('세대-타', 2)];
  let walks = 0;
  const counted = new Proxy(entries, { get(target, key, receiver) {
    if (key === 'forEach') walks++;
    if (key === Symbol.iterator || key === 'map' || key === 'filter' || key === 'reduce') walks += 100;
    return Reflect.get(target, key, receiver);
  } });
  roleLineage(counted);
  assert.equal(walks, 1);
});

// ---- 독립 검수(exec-371db54d) 재현 4건 ----
const adoptOf = (role, terminal, n) => ({ kind: 'adopt', phase: 'accepted', role, adoptionId: `a-${role}-${n}`, sourceTerminalId: terminal, t: T(n) });
const liveOf = (role, pid) => ({ role, life: { state: 'alive', currentPid: pid } });

test('F1 이름 재사용: 연결 없는 독립 새 start에는 예전 업무의 교체 기록이 붙지 않는다', () => {
  const entries = [start('세대-파', 1), adoptOf('세대-파', 'term-original-a', 2),
    { kind: 'stop', role: '세대-파', t: T(3) },
    start('세대-파', 4, { cwd: '/repo-b' })];
  assert.deepEqual(roleLineage(entries, [liveOf('세대-파', 104)]).get('세대-파') ?? [], []);
  // 같은 start 뒤(다음 start 전)에 받은 adopt는 계속 붙는다.
  const kept = [start('세대-파', 1), start('세대-파', 4), adoptOf('세대-파', 'term-new', 5)];
  assert.deepEqual(roleLineage(kept).get('세대-파').map((x) => x.rottieTerminalId), ['term-new']);
});

test('F2 현재 값 빼기: 살아 있는 세대와 같은 panePid·terminal id·대화는 내주지 않는다', () => {
  const old = start('세대-하', 1, { panePid: 77, rottieTerminalId: 'term-past', conversationMode: 'resume', conversationRef: 'conv-same' });
  const next = start('세대-하', 2, { panePid: 77, rottieTerminalId: 'term-current', conversationMode: 'resume', conversationRef: 'conv-same',
    restartOf: startDigest(old), restartConversation: 'conv-same' });
  // pid·대화가 현재와 같으면 null, 옛 탭 id는 그대로 남는다.
  assert.deepEqual(roleLineage([old, next], [liveOf('세대-하', 77)]).get('세대-하'),
    [{ source: 'restart', rottieTerminalId: 'term-past', panePid: null, conversation: null }]);
  // 세 값이 모두 현재와 같으면 항목이 빠진다.
  const o2 = start('세대-히', 1, { panePid: 77, rottieTerminalId: 'term-x', conversationMode: 'resume', conversationRef: 'conv-same' });
  const n2 = { ...o2, t: T(2), restartOf: startDigest(o2), restartConversation: 'conv-same' };
  assert.equal(roleLineage([o2, n2], [liveOf('세대-히', 77)]).has('세대-히'), false);
  // 되살아난 source: 다른 살아 있는 역할이 같은 terminal id를 쓰면 target 목록에서 빠진다.
  const from = start('세대-거', 1, { rottieTerminalId: 'term-shared' });
  const to = start('세대-너', 2);
  const revived = start('세대-거', 5, { rottieTerminalId: 'term-shared' });
  const entries = [from, to, { kind: 'handover', phase: 'complete', handoverId: 'h9', from: '세대-거', to: '세대-너', t: T(3) }, revived];
  assert.equal(roleLineage(entries).get('세대-너').length, 1);
  assert.deepEqual(roleLineage(entries, [liveOf('세대-거', 105), liveOf('세대-너', 102)]).get('세대-너'),
    [{ source: 'handover', rottieTerminalId: null, panePid: '101', conversation: null }]);
});

test('F3 A→B→C 두 번 인계하면 A도 C의 목록에 가까운 것부터 이어진다', () => {
  const entries = [start('세대-에이', 1, { rottieTerminalId: 'term-A' }), start('세대-비', 2, { rottieTerminalId: 'term-B' }),
    { kind: 'handover', phase: 'complete', handoverId: 'h1', from: '세대-에이', to: '세대-비', t: T(3) },
    start('세대-씨', 4, { rottieTerminalId: 'term-C' }),
    { kind: 'handover', phase: 'complete', handoverId: 'h2', from: '세대-비', to: '세대-씨', t: T(5) }];
  const got = roleLineage(entries, [liveOf('세대-씨', 104)]).get('세대-씨');
  assert.deepEqual(got.map((x) => [x.source, x.rottieTerminalId]), [['handover', 'term-B'], ['handover', 'term-A']]);
  // 아직 C에게 넘기지 않은 B는 A만 안다.
  assert.deepEqual(roleLineage(entries.slice(0, 3)).get('세대-비').map((x) => x.rottieTerminalId), ['term-A']);
});

test('F4 비용: 긴 restart 사슬에서도 배열을 복사·뒤집지 않고 상한 10에서 멈춘다', () => {
  const chain = [start('세대-길', 0)];
  for (let i = 1; i < 2000; i++) chain.push(start('세대-길', i, { restartOf: startDigest(chain.at(-1)) }));
  const reverse = Array.prototype.reverse;
  let reversed = 0;
  Array.prototype.reverse = function patched(...args) { reversed++; return reverse.apply(this, args); };
  let got;
  try { got = roleLineage(chain).get('세대-길'); } finally { Array.prototype.reverse = reverse; }
  assert.equal(reversed, 0);
  assert.equal(got.length, 10);
  assert.equal(got[0].panePid, String(100 + 1998));
});

test('N1 비용: 같은 이름을 여러 세대가 재사용해도 내부 탐색이 사건 수에 비례한다', () => {
  // 세대마다 start(원본) → adopt → start(새 후임) → handover(원본→후임). 이름은 세대마다 다시 쓴다.
  const build = (generations) => {
    const entries = [];
    for (let g = 0; g < generations; g++) {
      entries.push(start('세대-원', g * 4), adoptOf('세대-원', `term-${g}`, g * 4 + 1), start(`세대-후${g}`, g * 4 + 2),
        { kind: 'handover', phase: 'complete', handoverId: `h${g}`, from: '세대-원', to: `세대-후${g}`, t: T(g % 60) });
    }
    return entries;
  };
  // 배열 반복자가 내준 원소 수 = 내부 목록 탐색량. 실측 시간은 단언하지 않는다.
  const visited = (entries) => {
    const original = Array.prototype[Symbol.iterator];
    let count = 0;
    Array.prototype[Symbol.iterator] = function patched() {
      const it = original.call(this);
      return { next() { const r = it.next(); if (!r.done) count++; return r; }, [Symbol.iterator]() { return this; } };
    };
    let got;
    try { got = roleLineage(entries); } finally { Array.prototype[Symbol.iterator] = original; }
    return { count, got };
  };
  const small = build(20);
  const large = build(200);
  const a = visited(small);
  const b = visited(large);
  // 사건 80→800: 훑는 양도 대략 10배(제곱이면 약 100배). 사건당 상수 배 이내로 묶는다.
  assert.ok(b.count <= large.length * 4, `탐색 ${b.count}회, 사건 ${large.length}건`);
  assert.ok(b.count <= a.count * 12, `${a.count} → ${b.count}`);
  // 결과는 그대로: 후임의 사슬은 원본 start와 그 세대 adopt 2개.
  assert.equal(b.got.get('세대-후199').length, 2);
});

// ---- 살아 있는 역할에 kadan start를 다시 친 기록 (2026-12-26 F16) ----
// 다시 친 기록은 명령이 없고 PID·바닥이 같다. lifecycle-tail.mjs의 세대 규칙처럼 새 세대로 세지 않는다.
const launch = (role, n, extra = {}) => start(role, n, { cmd: `claude --model m${n}`, floor: 'tmux', ...extra });
const again = (launched, n, extra = {}) => start(launched.role, n, { floor: 'tmux', panePid: launched.panePid, ...extra });
const stop = (role, n, extra = {}) => ({ kind: 'stop', role, session: `kadan-${role}`, t: T(n), ...extra });
const terminals = (entries, role, lives) => (roleLineage(entries, lives).get(role) ?? []).map((x) => x.rottieTerminalId);

test('다시 친 start: 재시작한 역할의 supersedes가 비지 않는다(여러 번 쳐도, tree 경로에서도)', () => {
  const old = launch('다시-가', 1, { rottieTerminalId: 'term-old' });
  const next = launch('다시-가', 3, { restartOf: startDigest(old), restartConversation: 'conv', rottieTerminalId: 'term-now' });
  const entries = [old, stop('다시-가', 2, { restart: true }), next];
  const before = live(entries, ['다시-가'])['다시-가'].supersedes;
  assert.deepEqual(before.map((x) => x.rottieTerminalId), ['term-old']);
  const after = live([...entries, again(next, 4), again(next, 5, { rottieTerminalId: 'term-new' })], ['다시-가'])['다시-가'].supersedes;
  assert.deepEqual(after, before);
});

test('다시 친 start: 인계 중 살아 있는 선임의 탭·PID는 후임의 supersedes에 들어가지 않는다', () => {
  const from = launch('다시-나', 1, { rottieTerminalId: 'term-live', conversationMode: 'resume', conversationRef: 'conv-live' });
  const entries = [from, launch('다시-다', 2),
    { kind: 'handover', phase: 'transferred', handoverId: 'h1', from: '다시-나', to: '다시-다', t: T(3) }];
  const lives = [liveOf('다시-나', 101), liveOf('다시-다', 102)];
  assert.deepEqual(terminals(entries, '다시-다', lives), []);
  // 다시 친 기록의 탭: 비어 있음 / 새 탭 / 인계 앞에 친 경우. 띄운 기록의 탭과 다시 친 기록의 탭 모두 살아 있는 세대의 것이다.
  assert.deepEqual(roleLineage([...entries, again(from, 4)], lives).get('다시-다') ?? [], []);
  assert.deepEqual(roleLineage([...entries, again(from, 4, { rottieTerminalId: 'term-2' })], lives).get('다시-다') ?? [], []);
  const early = [from, again(from, 2, { rottieTerminalId: 'term-2' }), again(from, 3), ...entries.slice(1)];
  assert.deepEqual(roleLineage(early, lives).get('다시-다') ?? [], []);
  // 선임이 끝나면 그 세대의 마지막 탭이 옛 탭으로 나온다.
  assert.deepEqual(terminals(early, '다시-다', [liveOf('다시-다', 102)]), ['term-2']);
});

test('다시 친 start 뒤의 재시작: restartOf가 다시 친 기록을 가리켜도 사슬이 이어진다', () => {
  const s1 = launch('다시-라', 1, { rottieTerminalId: 'term-1' });
  const s2 = launch('다시-라', 2, { restartOf: startDigest(s1) });
  const typed = again(s2, 3, { rottieTerminalId: 'term-2' });
  const typedAgain = again(s2, 4);
  const s3 = launch('다시-라', 5, { restartOf: startDigest(typedAgain), rottieTerminalId: 'term-3' });
  const entries = [s1, stop('다시-라', 2), s2, typed, typedAgain, stop('다시-라', 5), s3];
  assert.deepEqual(roleLineage(entries, [liveOf('다시-라', 105)]).get('다시-라'), [
    { source: 'restart', rottieTerminalId: 'term-2', panePid: '102', conversation: null },
    { source: 'restart', rottieTerminalId: 'term-1', panePid: '101', conversation: null }]);
});

test('다시 친 start: 그 앞에서 받은 adopt도 같은 세대의 것이라 남는다', () => {
  const s1 = launch('다시-마', 1);
  assert.deepEqual(terminals([s1, adoptOf('다시-마', 'term-src', 2), again(s1, 3)], '다시-마', [liveOf('다시-마', 101)]), ['term-src']);
});

test('명령 없는 새 세대: stop 뒤·PID가 다른·바닥이 다른 start는 새 세대라 앞 사슬을 잇지 않는다', () => {
  const s1 = launch('다시-바', 1, { rottieTerminalId: 'term-1' });
  const s2 = launch('다시-바', 2, { restartOf: startDigest(s1), rottieTerminalId: 'term-2' });
  const cases = [[stop('다시-바', 3), again(s2, 4)], [again(s2, 4, { panePid: 999 })], [again(s2, 4, { floor: 'herdr' })]];
  for (const tail of cases) {
    assert.deepEqual(terminals([s1, s2, ...tail], '다시-바', []), []);
  }
});
