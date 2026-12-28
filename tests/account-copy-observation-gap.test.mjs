import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {runWatch} from '../src/watch-runner.mjs';
import {accountDialog, copyConfirm, STARTED, NOW} from './fixtures/choice-dialog-screens.mjs';

// 같은 쌍 재허용의 관찰 공백 시험(F1): 감시기가 잠들었거나 원장·카드 조회 실패로 순회를 건너뛴 뒤 처음 본 창은
// "창 없음을 마지막으로 본 시각 C"로 비교한다. 실제 runWatch 경로(조회 실패에서 tick을 건너뛰는 그 코드)와
// 실제 autoCopyAccount로 단언한다. 시계·화면·키는 가짜다. 두 검수자의 재현 시험과 같은 꼴이다.
const role = 'qa-observation';
const session = `kadan-${role}`;
const pid = 101;
const MIN = 60_000;
const epoch = Date.parse('2026-12-01T04:00:00Z');
const iso = time => new Date(time).toISOString();
const IDLE = '⏺ 결과 대기\n\n────────\n❯ \n────────\n  ⏵⏵ bypass permissions on';
const SAFE_KEYS = ['Down', 'Down', 'Enter', 'Up', 'Enter'];

// plan: 주기마다 'clear'(창 없음) | 'window'(같은 쌍 계정 창). cycles: 주기마다의 시각(분). priorMinutes: accepted(T)가 epoch보다 몇 분 앞인가.
// fault: { cycle, what: 'ledger' | 'cards' } — 그 주기에 조회가 던진다(runWatch가 tick을 건너뛴다).
async function replay({plan, cycles, priorMinutes, fault = null}) {
  const startedAt = iso(epoch - 2 * 24 * 60 * MIN);
  const entries = [
    {kind: 'start', role, session, panePid: pid, harness: 'claude', t: startedAt},
    {kind: 'account-copy', role, session, pid, startedAt, result: 'accepted', reason: 'copy-continue',
      keys: SAFE_KEYS, from: STARTED, to: NOW, t: iso(epoch - priorMinutes * MIN)},
  ];
  const records = [], keys = [], readAt = [], faults = [];
  let cycle = 0, stage = 'account', selected = 0, confirm = 1;
  const freshWindow = () => { stage = 'account'; selected = 0; confirm = 1; };
  const screen = () => {
    if (plan[cycle] === 'clear' || stage === 'done') return IDLE;
    if (stage === 'confirm') return copyConfirm({marked: confirm, account: NOW});
    return accountDialog({marked: selected, started: STARTED, now: NOW});
  };
  const accountCopy = {read: screen, paneLive: () => true, sleep: async () => {},
    key: (_role, key, _pid, verify) => {
      verify();
      keys.push(key);
      if (stage === 'account' && key === 'Down') selected++;
      else if (stage === 'account' && key === 'Enter') stage = 'confirm';
      else if (stage === 'confirm' && key === 'Up') confirm--;
      else if (stage === 'confirm' && key === 'Enter') stage = 'done';
      else throw new Error(`unexpected ${stage}/${key}`);
    }};
  const failsNow = what => {
    if (fault?.cycle === cycle && fault.what === what) { faults.push(what); throw new Error(`가짜 ${what} 읽기 실패`); }
  };
  const controller = new AbortController();
  await runWatch({
    home: process.env.KADAN_HOME, floor: {name: 'fake', list: () => [{session, pid}], alive: () => true,
      read: () => { readAt.push(cycles[cycle]); return screen(); }},
    accountCopy,
    readEntries: () => { failsNow('ledger'); return entries; },
    readCards: () => { failsNow('cards'); return []; },
    record: event => records.push(event), signal: controller.signal, intervalMs: MIN, stallN: 2, routes: new Map(),
    sendAlert: () => {}, userNotify: false, spawn: () => ({status: 0, stdout: ''}), print: () => {},
    now: () => epoch + cycles[cycle] * MIN,
    sleep: async () => {
      if (cycle + 1 >= cycles.length) { controller.abort(); return; }
      cycle++;
      if (plan[cycle] === 'window' && plan[cycle - 1] === 'clear') freshWindow();
    },
  });
  const rows = records.filter(event => event.kind === 'account-copy').map(event => event.phase ?? event.result);
  return {keys, rows, faults, readAt: [...new Set(readAt)]};
}
const BLOCKED = {keys: [], rows: []};
const PRESSED = {keys: SAFE_KEYS, rows: ['attempt', 'accepted']};
const outcomeOf = ({keys, rows}) => ({keys, rows});

test('P4 연속 관찰: 창 없음 C가 accepted(T)로부터 정확히 60분이면 다음 주기의 같은 쌍을 다시 누른다', async () => {
  assert.deepEqual(outcomeOf(await replay({plan: ['clear', 'window'], cycles: [0, 1], priorMinutes: 60})), PRESSED);
});

test('P4b 연속 관찰: 창 없음 C가 T+59분이면 다음 주기(T+60분 넘어)의 같은 쌍도 막는다', async () => {
  assert.deepEqual(outcomeOf(await replay({plan: ['clear', 'window'], cycles: [0, 1], priorMinutes: 59})), BLOCKED);
});

test('P16 감시기가 잠든 공백(70분) 뒤 처음 본 같은 쌍은 막는다: 키 0개, 원장 행 0건', async () => {
  const r = await replay({plan: ['clear', 'window'], cycles: [0, 70], priorMinutes: 1});
  assert.deepEqual(r.readAt, [0, 70]);
  assert.deepEqual(outcomeOf(r), BLOCKED);
});

for (const [id, what, readAt] of [['P17', 'ledger', [0, 2]], ['P18', 'cards', [0, 2]]]) {
  test(`${id} ${what === 'ledger' ? '원장' : '카드'} 조회 실패로 순회를 건너뛴 뒤 처음 본 같은 쌍은 막는다`, async () => {
    const fault = {cycle: 1, what};
    const r = await replay({plan: ['clear', 'clear', 'window'], cycles: [0, 1, 2], priorMinutes: 59, fault});
    assert.deepEqual(r.faults, [what]);
    assert.deepEqual(r.readAt, readAt, '건너뛴 주기에는 화면을 읽지 않았다');
    assert.deepEqual(outcomeOf(r), BLOCKED);
  });
}

test('P19 공백 뒤 막힌 창이 사라진 것을 보고 그 C가 T+60분 이상이면 다음 등장은 다시 누른다', async () => {
  const r = await replay({plan: ['clear', 'window', 'clear', 'window'], cycles: [0, 70, 71, 72], priorMinutes: 1});
  assert.deepEqual(outcomeOf(r), PRESSED);
});

test('P23 창 없음 C가 T+60분이면 그 뒤 70분 공백이 있어도 같은 쌍을 다시 누른다', async () => {
  const r = await replay({plan: ['clear', 'window'], cycles: [0, 70], priorMinutes: 60});
  assert.deepEqual(r.readAt, [0, 70]);
  assert.deepEqual(outcomeOf(r), PRESSED);
});
