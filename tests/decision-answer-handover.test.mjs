// KDN-TODO-538: 묻고 나서 일을 넘긴 역할 앞 결정 답변은 옛 이름이 아니라 지금 담당에게 가야 한다.
// 옛 이름 앞 새 우편은 kadan send가 거절하므로, 이름을 바꾸지 않으면 답이 아무에게도 가지 않는다. 실제 kadan send로 확인한다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {DecisionStore} from '../src/decisions.mjs';

const SUPER = 'p-슈퍼감독', NEXT = 'p-슈퍼감독2', THIRD = 'p-슈퍼감독3', ASKER = 'p-감독', HEIR = 'p-감독2';

test('538: 채팅 결정의 답은 물은 역할과 답을 기다리는 역할의 지금 담당에게 간다(연쇄 인계 포함, 묻기 전 인계 제외)', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-answer-handover-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  const saved = {...process.env};
  t.after(() => { process.env = saved; });
  Object.assign(process.env, {KADAN_NOTIFY: 'off', KADAN_FLOOR: 'tmux', KADAN_WINDOW: 'none', KADAN_SOCKET: path.basename(home)});
  delete process.env.TMUX; delete process.env.TMUX_PANE;
  // 세션은 띄우지 않는다: 우편은 받는 이름의 우편함에 보관된다.
  for (const role of [SUPER, NEXT, THIRD, ASKER, HEIR]) {
    appendLedger({kind: 'start', role, session: `kadan-${role}`, panePid: '4242'}, home);
  }
  const store = new DecisionStore(home, {userNotify: () => null, threadNote: () => null});
  const ask = question => store.request(null, {question, chat: true, replyTo: ASKER}, SUPER);
  const mailed = () => readLedger(home).filter(entry => entry.kind === 'send').map(entry => entry.role);
  const hand = (from, to, seconds) => appendLedger({kind: 'handover', phase: 'transferred', from, to, taskIds: [],
    handoverId: `${from}-${to}`, t: new Date(Date.now() + seconds * 1000).toISOString()}, home);

  const before = store.answer(ask('넘기기 전 답').id, {revision: 1, text: '합치세요'}, '사람');
  assert.deepEqual([before.delivery.role, before.replyDelivery.role], [SUPER, ASKER]);

  const d = ask('넘긴 뒤 답');
  hand(SUPER, NEXT, 60); hand(NEXT, THIRD, 120); hand(ASKER, HEIR, 60);
  const after = store.answer(d.id, {revision: 1, text: '합치세요'}, '사람');
  assert.deepEqual(after.delivery, {status: 'sent', role: THIRD});
  assert.deepEqual(after.replyDelivery, {status: 'stored', role: HEIR});
  assert.deepEqual(mailed(), [SUPER, ASKER, THIRD, HEIR]);
});
