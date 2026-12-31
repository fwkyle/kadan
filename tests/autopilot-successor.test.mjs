// 인계를 끝낸 옛 슈퍼감독 이름으로 가던 Autopilot 안내·종료 우편을 지금 담당에게 보낸다(TODO-1155).
// 하나로 정할 수 없으면 보내지 않고 드러낸다. 가짜 시계·임시 홈만 쓰고, 실제 우편 시험은 격리 소켓의 CLI를 부른다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {appendLedger, readLedger, readMailBody} from '../src/ledger.mjs';
import {autopilotCommand} from '../src/commands/autopilot.mjs';
import {DELIVERY_KIND, finishDelivery} from '../src/autopilot-late.mjs';

const T0 = Date.parse('2026-12-31T01:00:00.000Z'), MIN = 60_000;
const iso = ms => new Date(ms).toISOString();
const A = 'a-슈퍼감독', B = 'b-슈퍼감독', A2 = 'a-슈퍼감독-2', A3 = 'a-슈퍼감독-3';

// 관계표에는 옛 이름이 남아 있다. realMail이면 sendMail을 바꿔치지 않아 실제 `kadan mail`이 돈다.
function fixture({realMail = false} = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-ap-heir-'));
  let clock = T0;
  const record = (entry, at = clock) => appendLedger({...entry, t: iso(at)}, home);
  const file = path.join(home, 'hierarchy.json');
  fs.writeFileSync(file, JSON.stringify({[A]: '@user', 'a-감독': A, [B]: '@user', 'b-감독': B}));
  record({kind: 'hierarchy-loaded', path: file, hash: 'x', by: 'watch'}, T0 - 90 * MIN);
  let pid = 100;
  const start = (role, at = clock) => record({kind: 'start', role, session: `kadan-${role}`, panePid: ++pid, roleProfile: 'super'}, at);
  const stop = (role, at = clock) => record({kind: 'stop', role, session: `kadan-${role}`}, at);
  start(A, T0 - 80 * MIN); start(B, T0 - 79 * MIN);
  const works = [
    {key: 'a/w1', status: 'open', owner: 'a-감독', executions: []},
    {key: 'b/w1', status: 'open', owner: 'b-감독', executions: []},
  ];
  const sent = [];
  const deps = {now: () => clock, readWorks: () => works, notify: () => {},
    ...(realMail ? {} : {sendMail: (role, message) => {
      sent.push({role, message});
      return {ok: true, mailId: `mail-${sent.length}`};
    }})};
  return {
    home, works, sent, deps, start, stop,
    move: ms => { clock = T0 + ms; },
    hand: (from, to, at = clock) => record({kind: 'handover', phase: 'transferred', from, to, taskIds: [],
      handoverId: `${from}-${to}`}, at),
    run: (args, flags = {}, by = '사람') => autopilotCommand(args, flags, {home, by, deps}),
    on: () => readLedger(home).findLast(e => e.kind === 'autopilot' && e.phase === 'on'),
    record,
    deliveries: () => readLedger(home).filter(e => e.kind === DELIVERY_KIND).map(e => [e.role, e.delivery]),
    mails: () => readLedger(home).filter(e => e.kind === 'send').map(e => [e.role, readMailBody(e.digest, home)]),
    to: () => sent.map(s => s.role),
  };
}

test('실제 kadan mail: 켜기 전에 인계를 끝낸 옛 이름 대신 후임이 안내·종료 우편을 받는다', () => {
  const f = fixture({realMail: true});
  f.start(A2, T0 - 60 * MIN); f.hand(A, A2, T0 - 50 * MIN);
  const on = f.run(['on', '자리 비움']);
  assert.deepEqual(on.delivered.map(d => [d.role, d.ok, d.delivery]), [[A2, true, undefined], [B, true, undefined]]);
  assert.deepEqual(on.to, [A2, B]);
  assert.deepEqual(f.run(['status']).missing, []);
  f.move(30 * MIN);
  assert.equal(f.run(['off']).warnings, undefined);
  assert.deepEqual(f.mails().map(([role]) => role), [A2, B, A2, B]);
  assert.match(f.mails()[2][1], /\[Autopilot 종료\]/);
});

test('실제 kadan mail: 켠 뒤 인계해도 종료 우편이 후임에게 가고 경고가 없다', () => {
  const f = fixture({realMail: true});
  f.run(['on', '자리 비움']);
  f.move(10 * MIN); f.start(A2); f.hand(A, A2);
  f.move(30 * MIN);
  const off = f.run(['off']);
  assert.equal(off.warnings, undefined, JSON.stringify(off.warnings));
  assert.deepEqual(f.mails().map(([role]) => role), [A, B, A2, B]);
});

test('연쇄 인계는 마지막 담당에게, 두 이름이 한 후임에게 모이면 한 통만 간다', () => {
  const f = fixture();
  f.hand(A, A2, T0 - 50 * MIN); f.hand(A2, A3, T0 - 40 * MIN); f.hand(B, A3, T0 - 30 * MIN);
  const on = f.run(['on', '자리 비움']);
  assert.deepEqual([on.to, f.to()], [[A3], [A3]]);

  const g = fixture();
  g.run(['on', '자리 비움']);
  g.move(10 * MIN); g.hand(A, A3); g.move(11 * MIN); g.hand(B, A3);
  g.move(30 * MIN); g.run(['off']);
  assert.deepEqual(g.to(), [A, B, A3]);
});

test('후임이 직접 켜면 자기 자신에게는 보내지 않는다', () => {
  const f = fixture();
  f.start(A2, T0 - 60 * MIN); f.hand(A, A2, T0 - 50 * MIN);
  f.run(['on', '자리 비움'], {quote: '알아서 해'}, A2);
  assert.deepEqual(f.to(), [B]);
});

test('두 갈래 인계: 누구에게도 보내지 않고 not-sent와 이유를 남기며, 나머지 안내와 켜기는 그대로 된다', () => {
  const f = fixture();
  f.hand(A, A2, T0 - 50 * MIN); f.hand(A, A3, T0 - 40 * MIN);
  const on = f.run(['on', '자리 비움']);
  assert.equal(on.on, true);
  assert.deepEqual(f.to(), [B]);
  const [unclear] = on.delivered;
  assert.deepEqual([unclear.role, unclear.ok, unclear.delivery], [A, false, 'not-sent']);
  assert.match(unclear.error, /지금 담당을 하나로 정할 수 없습니다.*두 갈래/);
  assert.deepEqual(f.run(['status']).missing, [A]);
  // 빠진 역할 채우기도, 이름을 직접 준 것도 보내지 않고 이유를 돌려준다.
  for (const args of [['deliver'], ['deliver', A]]) {
    const {delivered: [late]} = f.run(args);
    assert.deepEqual([late.role, late.delivery], [A, 'not-sent']);
    assert.match(late.error, /두 갈래/);
  }
  assert.deepEqual(f.deliveries(), [[A, 'not-sent'], [A, 'not-sent']]);
  f.move(30 * MIN);
  const off = f.run(['off']);
  assert.deepEqual(f.to(), [B, B]);
  assert.equal(off.warnings.length, 1);
  assert.match(off.warnings[0], new RegExp(`종료 우편이 ${A}에게 가지 않았습니다.*두 갈래`));
});

test('두 갈래로 넘긴 슈퍼감독은 명시한 Wingman이 될 수 없고, 켜지 않는다', () => {
  const f = fixture();
  f.hand(A, A2, T0 - 50 * MIN); f.hand(A, A3, T0 - 40 * MIN);
  assert.throws(() => f.run(['on', '자리 비움'], {level: 'autopilot', wingman: A}), /켜지 않았습니다/);
  assert.equal(f.on(), undefined);
  assert.deepEqual(f.to(), []);
});

test('인계를 끝낸 옛 이름은 Wingman이 되지 않고(후임으로 바꾸지도 않고) 지금 담당을 알린다', () => {
  const f = fixture();
  f.hand(A, A2, T0 - 50 * MIN);
  assert.throws(() => f.run(['on', '자리 비움'], {level: 'autopilot', wingman: A}), new RegExp(`지금 담당은 ${A2}\\).*켜지 않았습니다`));
  assert.deepEqual([f.on(), f.to()], [undefined, []]);
});

test('켠 뒤 넘겨받은 후임은 status의 missing에 오르고, deliver가 한 번만 보낸다', () => {
  const f = fixture();
  f.run(['on', '자리 비움']);
  f.move(10 * MIN); f.start(A2); f.hand(A, A2);
  assert.deepEqual(f.run(['status']).missing, [A2]);
  assert.deepEqual(f.run(['deliver']).delivered.map(d => d.role), [A2]);
  assert.deepEqual(f.run(['status']).missing, []);
  assert.deepEqual(f.run(['deliver']).delivered, []);
  // 옛 이름을 직접 줘도 이미 받은 후임에게 다시 보내지 않는다.
  assert.deepEqual(f.run(['deliver', A]), {on: true, delivered: [], skipped: [A2]});
  f.move(30 * MIN); f.run(['off']);
  assert.deepEqual(f.to(), [A, B, A2, A2, B]);
});

test('인계 뒤 같은 이름으로 새 대화를 시작했으면 원래 이름으로 보낸다', () => {
  const f = fixture();
  f.hand(A, A2, T0 - 50 * MIN); f.stop(A, T0 - 45 * MIN); f.start(A, T0 - 40 * MIN);
  const on = f.run(['on', '자리 비움']);
  assert.deepEqual(on.to, [A, B]);
  f.move(30 * MIN); f.run(['off']);
  assert.deepEqual(f.to(), [A, B, A, B]);
});

test('켠 뒤 새 대화로 다시 시작만 한 역할은 원래 이름으로 종료 우편을 받는다', () => {
  const f = fixture();
  f.run(['on', '자리 비움']);
  f.move(10 * MIN); f.stop(A); f.start(A);
  f.move(30 * MIN); f.run(['off']);
  assert.deepEqual(f.to(), [A, B, A, B]);
});

test('켠 뒤 넘긴 이름을 새 대화가 다시 써서 늦게 안내받았으면, 그 새 대화가 종료 우편을 받는다', () => {
  const f = fixture(), C = 'c-슈퍼감독', C2 = 'c-슈퍼감독-2';
  f.start(C, T0 - 60 * MIN);
  f.run(['on', '자리 비움']);
  f.move(5 * MIN); f.hand(C, C2);
  f.move(6 * MIN); f.stop(C); f.start(C);
  f.move(7 * MIN);
  finishDelivery({on: f.on(), role: C, via: 'brief', by: '사람', result: {ok: true}, now: T0 + 7 * MIN, record: f.record});
  f.move(30 * MIN); f.run(['off']);
  assert.deepEqual(f.to().slice(2).sort(), [A, B, C]);
});
