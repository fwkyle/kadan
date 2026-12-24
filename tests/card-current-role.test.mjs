// 인계로 담당이 바뀐 카드: card list·card show·일시정지 화면 확인은 떠난 선임이 아니라 지금 담당을 본다(발견 F06).
// 저장된 카드 기록은 고치지 않고 읽는 쪽만 확정된 인계를 얹는다. 카드 저장소와 원장은 진짜, 화면만 가짜다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {CardStore} from '../src/card-store.mjs';
import {cardCommand} from '../src/card-command.mjs';
import {appendLedger} from '../src/ledger.mjs';

const A = 'cr-worker', B = 'cr-worker-2', C = 'cr-worker-3';
const IDLE = '작업을 마쳤습니다.\n❯ \n', WORKING = '✢ Grooving… (1m 15s · ↓ 1.7k tokens)\n❯ \n';
const rally = {rallyId: 'r1', rallyTitle: '묶음', rallyRound: '1', rallyStep: 'implementation'};

function addCard(store, home, repo, role = A) {
  const c = store.create({repo, id: 'card-a', repoPath: home, body: '# 카드\n\n## 읽고 시작할 것\n- /tmp/x\n', by: '감독'});
  return store.update(c.key, {status: 'assigned', scope: '로컬', board: 'b', role, ...rally}, {revision: c.revision, note: '배정', manual: true});
}
function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-current-role-')), store = new CardStore(home);
  const card = addCard(store, home, 'repo');
  const run = (args, flags = {}, floor) => cardCommand(args, flags, {home, by: '감독', floor});
  return {home, store, card, key: card.key, run,
    list: () => run(['list']).find(c => c.key === card.key), show: () => run(['show', card.key]),
    handover: async (phase, from = A, to = B, taskIds = [card.key]) => {
      await delay(3); // 카드 시각과 인계 시각이 같은 밀리초에 겹치지 않게 한다
      appendLedger({kind: 'handover', phase, handoverId: 'h1', from, to, by: '감독', taskIds}, home);
      await delay(3);
    }};
}
// 역할 → 화면. 없는 역할은 세션이 없는 것이다. reads에 실제로 읽은 창이 남는다.
function floorOf(screens) {
  const reads = [];
  return {reads, list: () => Object.keys(screens).map(role => ({session: `kadan-${role}`, alive: true})),
    read: session => { reads.push(session); return screens[session.slice(6)]; }};
}
const hold = (f, floor, extra = {}) => f.run(['update', f.key],
  {revision: f.store.get(f.key).revision, status: 'hold', note: '잠시 멈춤', ...extra}, floor);

// 원장의 인계 자리에 깨진 JSON 줄을 넣어 읽기를 실패시키고, stderr에 나온 경고를 모은다.
// 색인이 있으면 깨진 줄은 들어가지 않으므로 색인을 먼저 뺀다(색인이 없는 옛 홈과 같은 상태).
function breakLedger(t, home) {
  const db = new DatabaseSync(path.join(home, 'kadan.sqlite'));
  try {
    db.exec('DROP INDEX IF EXISTS idx_events_system_kind');
    db.exec('PRAGMA ignore_check_constraints=1');
    const {seq} = db.prepare("SELECT COALESCE(MAX(seq),0) AS seq FROM events WHERE stream='system/events.jsonl'").get();
    db.prepare("INSERT INTO events(stream, seq, payload) VALUES ('system/events.jsonl', ?, ?)").run(seq + 1, '{"kind":"handover"');
  } finally { db.close(); }
  const warnings = [];
  t.mock.method(process.stderr, 'write', text => { warnings.push(String(text)); return true; });
  return warnings;
}

test('F06 인계된 카드의 hold는 후임 창을 확인한다: 떠난 창이 쉬고 있어도 후임이 일하면 작업 중이다', async () => {
  const f = fixture();
  await f.handover('transferred');
  const floor = floorOf({[A]: IDLE, [B]: WORKING}), out = hold(f, floor);
  assert.deepEqual(floor.reads, [`kadan-${B}`]);
  assert.equal(out.holdCheck, '미확인(아직 작업 중)');
  assert.match(out.note, /화면 확인: 미확인\(아직 작업 중\)$/);
  assert.equal(out.status, 'hold');
});
test('F06 떠난 창이 없어도 후임이 쉬고 있으면 멈춤 확인이다', async () => {
  const f = fixture();
  await f.handover('transferred');
  assert.equal(hold(f, floorOf({[B]: IDLE})).holdCheck, '멈춤 확인');
});
test('F06 card list·card show는 후임을 담당으로 보이고 저장 기록은 그대로다', async () => {
  const f = fixture();
  const before = f.store.get(f.key);
  await f.handover('transferred');
  assert.equal(f.list().role, B);
  assert.equal(f.show().role, B);
  assert.deepEqual(f.store.get(f.key), before, '읽기는 카드 기록을 쓰지 않는다');
  assert.deepEqual({...f.show(), role: before.role}, before, '담당 말고는 전과 같은 출력이다');
});
test('F06 연속 인계는 마지막 후임이고, 인계 뒤 명시 재배정은 그 역할이다', async () => {
  const f = fixture();
  await f.handover('transferred'); await f.handover('transferred', B, C);
  assert.equal(f.list().role, C); assert.equal(f.show().role, C);
  f.run(['update', f.key], {revision: f.store.get(f.key).revision, role: 'cr-other', note: '재배정'});
  assert.equal(f.list().role, 'cr-other'); assert.equal(f.show().role, 'cr-other');
});
for (const phase of ['prepared', 'accepted', 'aborted']) test(`F06 확정 전 인계(${phase})에서는 선임이 담당이다`, async () => {
  const f = fixture();
  await f.handover(phase);
  assert.equal(f.list().role, A); assert.equal(f.show().role, A);
  const floor = floorOf({[A]: IDLE, [B]: WORKING});
  assert.equal(hold(f, floor).holdCheck, '멈춤 확인');
  assert.deepEqual(floor.reads, [`kadan-${A}`]);
});
test('F06 hold와 --role을 함께 주면 바꾸기 전 지금 담당의 창을 본다', async () => {
  const f = fixture();
  await f.handover('transferred');
  const floor = floorOf({[A]: IDLE, [B]: WORKING, [C]: IDLE}), out = hold(f, floor, {role: C});
  assert.deepEqual(floor.reads, [`kadan-${B}`]);
  assert.equal(out.holdCheck, '미확인(아직 작업 중)'); assert.equal(out.role, C);
});
test('F06 같은 짧은 ID의 다른 저장소 카드는 남의 인계를 따라가지 않는다', async () => {
  const f = fixture();
  const other = addCard(f.store, f.home, 'other');
  await f.handover('transferred');
  const roles = Object.fromEntries(f.run(['list']).map(c => [c.key, c.role]));
  assert.deepEqual(roles, {[f.key]: B, [other.key]: A});
  assert.equal(f.run(['show', other.key]).role, A);
});
test('F06 담당이 없는 초안과 인계가 하나도 없는 원장은 전과 같다', () => {
  const f = fixture();
  const draft = f.store.create({repo: 'repo', id: 'draft-1', repoPath: f.home, body: '# 초안', by: '감독'});
  assert.equal(f.run(['show', draft.key]).role, null);
  assert.equal(f.run(['list']).find(c => c.key === draft.key).role, null);
  assert.equal(f.list().role, A); assert.deepEqual(f.show(), f.store.get(f.key));
});
test('F06 확정된 인계가 없거나 담당이 없으면 주소표를 만들지 않고, 있으면 한 번만 만든다', async t => {
  const f = fixture();
  const draft = f.store.create({repo: 'repo', id: 'draft-1', repoPath: f.home, body: '# 초안', by: '감독'});
  const addresses = t.mock.method(CardStore.prototype, 'listAddresses');
  const calls = run => { addresses.mock.resetCalls(); run(); return addresses.mock.callCount(); };
  assert.equal(calls(() => assert.equal(f.show().role, A)), 0, '인계 줄이 없다');
  await f.handover('prepared');
  assert.equal(calls(() => assert.equal(f.show().role, A)), 0, '확정 전 인계뿐이다');
  await f.handover('transferred');
  assert.equal(calls(() => assert.equal(f.show().role, B)), 1);
  assert.equal(calls(() => assert.equal(f.run(['show', draft.key]).role, null)), 0, '담당이 없다');
});
test('F06 담당이 없는 카드의 card show는 원장을 읽지 않는다', t => {
  const f = fixture();
  const draft = f.store.create({repo: 'repo', id: 'draft-1', repoPath: f.home, body: '# 초안', by: '감독'});
  const warnings = breakLedger(t, f.home);
  assert.equal(f.run(['show', draft.key]).role, null);
  assert.deepEqual(warnings, [], '읽었다면 경고가 났을 원장이다');
  assert.equal(f.show().role, A); assert.equal(warnings.length, 1);
});
test('F06 원장을 읽지 못하면 카드 조회는 막지 않고 저장된 담당을 보이며 그 사실을 알린다', async t => {
  const f = fixture();
  await f.handover('transferred');
  const warnings = breakLedger(t, f.home);
  const shown = f.show(), listed = f.list();
  assert.equal(shown.role, A); assert.equal(listed.role, A);
  assert.equal(warnings.length, 2);
  for (const text of warnings) assert.match(text, /저장된 담당/);
});
