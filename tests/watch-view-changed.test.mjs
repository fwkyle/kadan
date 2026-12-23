// Why: 주기 도중 감시 투영·조회 캐시 세대·종류 색인이 다시 만들어지면 그 주기의 손잡이는 던진다. 예전에는 그 오류가
// 그대로 올라가 감시기가 끝났다(TODO:KDN-TODO-825 2번). 그 주기만 건너뛰고 다음 주기의 새 손잡이로 이어 가야 한다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {runWatch} from './helpers/watch-runner.mjs';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {ledgerViewPath} from '../src/ledger-view-store.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {resetWatchSweep} from '../src/watch-sweep.mjs';

const CODE = 'KADAN_WATCH_VIEW_CHANGED', T0 = Date.UTC(2026, 0, 1);
const CARD = {key: 'fixture/c1', id: 'c1', status: 'draft', revision: 1};

// 원장이 이미 가리키는 카드 c1이 뒤늦게 등록되면 감시 투영을 처음부터 다시 만든다(revision이 바뀐다).
function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-view-changed-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  appendLedger({kind: 'start', role: 'fixture-worker', session: 'kadan-fixture-worker', panePid: 1,
    t: new Date(T0).toISOString()}, home);
  appendLedger({kind: 'plan', board: 'fixture', tasks: ['c1'], t: new Date(T0 + 1000).toISOString()}, home);
  appendLedger({kind: 'send', role: 'fixture-worker', by: 'boss', taskId: 'c1',
    t: new Date(T0 + 2000).toISOString()}, home);
  const f = {home, cards: []};
  f.reader = createWatchMailReader(home, null, {readCards: () => f.cards});
  f.projected = () => f.reader.project(f.reader.readEntries(), f.cards);
  return f;
}
const CHANGES = {
  '감시 투영': {view: 'projected', change(f) { f.cards = f.cards.length ? [] : [CARD]; f.reader.readEntries(); }},
  '조회 캐시 세대': {view: 'raw', change(f) {
    const db = new DatabaseSync(ledgerViewPath(f.home));
    try { db.prepare("UPDATE meta SET value=value||'x' WHERE key='generation'").run(); } finally { db.close(); }
  }},
  '종류 색인': {view: 'raw', change(f) { resetWatchSweep(f.reader, ['kind-index']); }},
};
const read = (f, view) => view === 'projected' ? f.projected() : f.reader.readEntries();

for (const [name, {view, change}] of Object.entries(CHANGES)) {
  test(`바뀐 것이 ${name}: 옛 손잡이 조회는 고정 코드로 던지고, 다시 읽은 손잡이는 답한다`, () => {
    const f = fixture(), old = read(f, view);
    assert.equal(old.kind(['start']).length, 1);
    change(f);
    assert.throws(() => old.kind(['start']), {code: CODE});
    assert.equal(read(f, view).kind(['start']).length, 1, '다음 수집은 새 손잡이');
  });

  // 매 주기 새 손잡이를 받은 뒤 plan이 'change'면 그 손잡이로 묻기 전에 바꾼다. 묻는 자리는 오류를 삼키지 않는 sweepTick이다.
  const run = async plan => {
    const f = fixture(), printed = [], answers = [], stop = new Error('시험 끝');
    let cycle = 0;
    const result = await runWatch({
      floor: {list: () => [], read: () => ''}, readEntries: () => f.reader.readEntries(), sendAlert: () => {},
      sweepTick: () => {
        const handle = read(f, view);
        if (plan[cycle] === 'change') change(f);
        answers.push(handle.kind(['start']).length);
        return {holding: false, alerts: []};
      },
      intervalMs: 1000, stallN: 100, routes: {}, superRole: null, record: () => {}, processEveryMs: 1e12,
      now: () => T0 + 60_000 + cycle * 1000, print: line => printed.push(line),
      spawn: command => {
        if (command === 'sleep' && ++cycle === plan.length) throw stop;
        return {status: 0, stdout: ''};
      },
    }).then(() => 'done', error => error === stop ? '끝까지 돎' : error);
    return {result, answers, cycle, skips: printed.filter(line => line.includes('이번 주기를 건너뜀'))};
  };
  test(`주기 도중 바뀐 것이 ${name}: 그 주기만 건너뛰고, 3주기 연속이면 멈춘다`, async () => {
    const ok = await run(['change', 'ok', 'change', 'change', 'ok']);
    assert.equal(ok.result, '끝까지 돎', String(ok.result?.message));
    assert.deepEqual(ok.answers, [1, 1], '정상 주기는 새 손잡이로 답을 받는다');
    assert.deepEqual(ok.skips.map(line => line.match(/\((\d)\/3\)/)?.[1]), ['1', '1', '2']);
    assert.ok(ok.skips.every(line => !line.includes('원장 잠금')), '잠금이 아닌 이유로 적는다');
    const stopped = await run(['change', 'change', 'change', 'ok']);
    assert.equal(stopped.result?.code, CODE);
    assert.equal(stopped.cycle, 2, '세 번째 주기에서 멈춘다');
  });
}

test('바뀜이 아닌 손잡이 오류는 지금처럼 바로 올린다', async () => {
  let cycles = 0;
  await assert.rejects(runWatch({
    floor: {list: () => [], read: () => ''}, readEntries: () => [], sendAlert: () => {},
    sweepTick: () => { cycles++; throw new Error('감시 수집 손잡이: 조회 위치 손상'); },
    intervalMs: 1000, stallN: 100, routes: {}, superRole: null, record: () => {}, now: () => T0, print: () => {},
    spawn: () => ({status: 0, stdout: ''}),
  }), /조회 위치 손상/);
  assert.equal(cycles, 1);
});
