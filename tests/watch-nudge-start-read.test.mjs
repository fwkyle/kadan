import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sendWatchNudge} from '../src/commands/watch.mjs';
import {CardStore} from '../src/card-store.mjs';
import {runProceedNotices, PROCEED_NOTICE_KIND} from '../src/watch-proceed-notice.mjs';
import {runNotSentNotices, notSentState, NOT_SENT_NOTICE_KIND} from '../src/watch-not-sent-notice.mjs';
import {runStaleNotices, STALE_NOTICE_KIND} from '../src/watch-stale-notice.mjs';

// 시작 기록(원장)을 못 읽어 창에 아무것도 넣지 못한 본인 안내는 '보내지 않음'이다(KDN-TODO-1083).
// 세 안내의 1회를 쓰지 않고 다음 훑기에 다시 보내야 한다. 전송 함수는 운영의 sendWatchNudge이고 붙여넣기·시계만 가짜다.
const BOSS = 'a-감독', SESSION = `kadan-${BOSS}`;
const T0 = Date.parse('2026-12-28T00:00:00Z'), MIN = 60_000;
const iso = ms => new Date(ms).toISOString();
const start = {kind: 'start', role: BOSS, session: SESSION, panePid: 1};
const floor = {name: 'fake', alive: () => true, read: () => '⏺ 끝\n\n❯ \n'};

// 앞의 fails번은 시작 기록 읽기가 실패한다. pasted는 실제로 창에 넣은 글이다.
function nudge(fails) {
  const out = {pasted: [], reads: 0};
  out.send = (role, message) => sendWatchNudge(role, message, {selectedFloor: floor,
    readStart: () => { if (out.reads++ < fails) throw new Error('database is locked'); return start; },
    send: ({message: body}) => { out.pasted.push(body); return {}; }});
  return out;
}

test('시작 기록을 못 읽은 본인 알림은 원래 오류에 delivery not-sent를 붙여 던지고, 붙여넣지 않는다', () => {
  const locked = Object.assign(new Error('database is locked'), {code: 'SQLITE_BUSY'});
  let pasted = 0;
  assert.throws(() => sendWatchNudge(BOSS, '알림', {selectedFloor: floor, readStart: () => { throw locked; }, send: () => { pasted++; }}),
    error => error === locked && error.code === 'SQLITE_BUSY' && error.delivery === 'not-sent');
  assert.equal(pasted, 0);
});

// 각 안내를 한 번 훑는 함수. rows는 남긴 원장 줄이고, 다음 훑기의 원장이 된다.
function proceed(send, rows) {
  const state = {seeded: false, keys: new Set()};
  const decision = {id: 'dec-1', revision: 1, requestedBy: BOSS, question: '갈까요?', recommendation: '예'};
  return now => runProceedNotices({proceedable: [decision], ap: {startedAt: iso(T0)}, parents: new Map([[BOSS, '@user']]),
    liveSessions: new Set([SESSION]), entries: rows, state, send, record: e => rows.push({t: iso(now), ...e}), clock: '00:00', now});
}
function notSent(send, rows) {
  const state = notSentState(), role = 'a-작업자';
  const card = {key: 'repo/e1', id: 'e1', repo: 'repo', status: 'assigned', role, revision: 3, at: iso(T0),
    history: [{status: 'assigned', role, at: iso(T0)}]};
  const works = [{key: 'repo/w1', owner: BOSS, status: 'open', executions: [{key: card.key}]}];
  return now => runNotSentNotices({cards: [card], entries: rows, works, now, send, state,
    record: e => rows.push({t: iso(now), ...e}), liveSessions: new Set([SESSION])});
}
function stale(send, rows) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-nudge-read-')), store = new CardStore(home);
  const cards = [['r1', 'a-검수자', '1'], ['r2', 'a-작업자', '2']].map(([id, role, rallyRound]) => {
    const c = store.create({repo: 'repo', id, repoPath: home, body: `# ${id}`});
    const r = store.update(c.key, {status: 'ready', scope: '범위'}, {revision: 1, note: '승인'});
    return store.update(c.key, {status: 'assigned', role, board: 'b', rallyId: 'w1', rallyTitle: '묶음', rallyRound, rallyStep: 'implementation'},
      {revision: r.revision, note: '배정'});
  });
  const sends = cards.map((c, i) => ({kind: 'send', taskId: c.id, role: c.role, by: BOSS, t: iso(T0 + i * MIN), board: 'b'}));
  return now => runStaleNotices({cards, entries: [...sends, ...rows], works: [], now, send,
    record: e => rows.push({t: iso(now), ...e}), liveSessions: new Set([SESSION])});
}

for (const [kind, sweeper] of [[PROCEED_NOTICE_KIND, proceed], [NOT_SENT_NOTICE_KIND, notSent], [STALE_NOTICE_KIND, stale]]) {
  test(`${kind}: 시작 기록을 한 번 못 읽어도 1회를 쓰지 않고 다음 훑기에 정확히 한 번 보낸다`, () => {
    const n = nudge(1), rows = [], sweep = sweeper(n.send, rows);
    sweep(T0 + 60 * MIN);
    assert.deepEqual([n.reads, n.pasted.length], [1, 0]);
    for (let i = 1; i < 4; i++) sweep(T0 + (60 + i * 10) * MIN);
    assert.deepEqual([n.reads, n.pasted.length], [2, 1]);
    assert.deepEqual(rows.map(r => [r.alertKind, r.attempt === true, r.held === true || r.notSent === true, r.delivered]),
      [[kind, true, false, false], [kind, false, true, false], [kind, true, false, false], [kind, false, false, true]], '시도 → 거둠 → 시도 → 전달');
  });
}
