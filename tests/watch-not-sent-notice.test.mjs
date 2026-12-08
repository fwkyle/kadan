import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {CardStore} from '../src/card-store.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {
  planNotSentNotices, runNotSentNotices, NOT_SENT_NOTICE_KIND, NOT_SENT_MS, assignedSince,
} from '../src/watch-not-sent-notice.mjs';

const T0 = Date.parse('2026-12-08T00:00:00Z');
const iso = ms => new Date(ms).toISOString();
const min = n => n * 60_000;

// 카드 요약은 감시기가 읽는 모양(열린 카드는 history 포함)을 흉내 낸다. 시각은 history의 at으로 제어한다.
function card(id, {status = 'assigned', role = '검수자-시험', assignedAt = T0, revision = 3} = {}) {
  const key = `repo/${id}`;
  return {key, id, repo: 'repo', status, role, revision, at: iso(assignedAt),
    history: [{status: 'draft', role: null, at: iso(assignedAt - 3000)}, {status, role, at: iso(assignedAt)}]};
}
const work = (key, owner, ids, status = 'open') =>
  ({key: `repo/${key}`, owner, status, executions: ids.map(id => ({key: `repo/${id}`}))});
const W1 = () => [work('w1', '감독-A', ['e1'])];
const send = (id, extra = {}) =>
  ({kind: 'send', taskId: id, executionKey: `repo/${id}`, role: '검수자-시험', t: iso(T0 + 1000), ...extra});

test('N1: 열린 업무·assigned·send 없음·31분 경과 → 책임 감독에게 1통', () => {
  const plans = planNotSentNotices({cards: [card('e1')], entries: [], works: W1(), now: T0 + min(31)});
  assert.equal(plans.length, 1);
  assert.equal(plans[0].recipient, '감독-A');
  assert.deepEqual(plans[0].keys, ['repo/e1']);
  assert.match(plans[0].message, /배정만 되고 전달 안 됨: repo\/e1 → 검수자-시험/);
  assert.match(plans[0].message, /send 없음/);
  assert.ok(!/KADAN:DONE\s+\S+\s+(ok|failed)/.test(plans[0].message), '완성된 DONE 마커 금지');
});

test('N2: 29분이면 알리지 않고, 30분 정각도 넘긴 것이 아니다', () => {
  const args = {cards: [card('e1')], entries: [], works: [work('w1', '감독-A', ['e1'])]};
  assert.deepEqual(planNotSentNotices({...args, now: T0 + min(29)}), []);
  assert.deepEqual(planNotSentNotices({...args, now: T0 + NOT_SENT_MS}), []);
  assert.equal(planNotSentNotices({...args, now: T0 + NOT_SENT_MS + 1}).length, 1);
});

test('N3: assigned 뒤 send가 있으면 알리지 않는다(실행키·짧은 taskId 어느 쪽 기록이든)', () => {
  const args = {cards: [card('e1')], works: [work('w1', '감독-A', ['e1'])], now: T0 + min(90)};
  assert.deepEqual(planNotSentNotices({...args, entries: [send('e1')]}), []);
  assert.deepEqual(planNotSentNotices({...args, entries: [send('e1', {executionKey: undefined})]}), []);
  assert.deepEqual(planNotSentNotices({...args, entries: [{...send('e1'), kind: 'dispatch'}]}), []);
  // 다른 실행의 send는 가려 주지 않는다
  assert.equal(planNotSentNotices({...args, entries: [send('e9')]}).length, 1);
});

test('N4: draft·미배정(역할 없음) 카드는 대상이 아니다', () => {
  const works = [work('w1', '감독-A', ['d1', 'r1', 'n1'])];
  const cards = [card('d1', {status: 'draft'}), card('r1', {status: 'ready'}), card('n1', {role: null})];
  assert.deepEqual(planNotSentNotices({cards, entries: [], works, now: T0 + min(90)}), []);
});

test('N5: 업무가 done·cancelled·hold면 알리지 않는다', () => {
  for (const status of ['done', 'cancelled', 'hold']) {
    const works = [work('w1', '감독-A', ['e1'], status)];
    const plans = planNotSentNotices({cards: [card('e1')], entries: [], works, now: T0 + min(90)});
    assert.deepEqual(plans, [], status);
  }
  // 업무에 연결되지 않은 카드는 책임 감독을 알 수 없어 대상이 아니다
  assert.deepEqual(planNotSentNotices({cards: [card('e1')], entries: [], works: [], now: T0 + min(90)}), []);
});

test('N6: 카드가 done·cancelled 등 assigned가 아니면 알리지 않는다', () => {
  for (const status of ['done', 'cancelled', 'superseded', 'waiting']) {
    const cards = [card('e1', {status})];
    const plans = planNotSentNotices({cards, entries: [], works: W1(), now: T0 + min(90)});
    assert.deepEqual(plans, [], status);
  }
});

function ledger() {
  const entries = [];
  return {entries, record: e => { entries.push(e); }};
}

test('N7: 알린 뒤 감시기를 다시 켜도(원장 복원) 다시 보내지 않는다', () => {
  const l = ledger();
  const sent = [];
  const args = {cards: [card('e1')], works: W1(), record: l.record, send: (role, text) => sent.push([role, text])};
  const first = runNotSentNotices({...args, entries: l.entries, now: T0 + min(31)});
  assert.equal(first.sent, 1);
  assert.equal(sent.length, 1);
  assert.ok(l.entries.some(e =>
    e.alertKind === NOT_SENT_NOTICE_KIND && e.delivered === true && e.executionKeys.includes('repo/e1')));
  // 재시작: 새 실행 상태(pendingHeld 새 배열)에서 원장 사건만으로 복원한다
  const again = runNotSentNotices({...args, entries: [...l.entries], now: T0 + min(120), pendingHeld: []});
  assert.equal(again.sent, 0);
  assert.equal(sent.length, 1);
});

test('N8: 알린 뒤 send가 생기면 더 알리지 않고, 다시 열리지도 않는다', () => {
  const l = ledger();
  const sent = [];
  const args = {cards: [card('e1')], works: W1(), record: l.record, send: (r, t) => sent.push(t)};
  runNotSentNotices({...args, entries: l.entries, now: T0 + min(31)});
  const withSend = [...l.entries, send('e1')];
  runNotSentNotices({...args, entries: withSend, now: T0 + min(60)});
  // 그 뒤 카드가 다시 assigned로 돌아와 send가 없는 모양이 되어도 같은 실행에는 평생 1회라 다시 보내지 않는다
  runNotSentNotices({...args, entries: l.entries, now: T0 + min(600)});
  assert.equal(sent.length, 1);
});

test('N9: 같은 업무의 실행 둘이 모두 미전달이면 한 감독에게 한 통에 둘 다 싣고, 실행마다 평생 1회로 센다', () => {
  const l = ledger();
  const sent = [];
  const cards = [card('e1'), card('e2', {assignedAt: T0 + min(1)})];
  const args = {cards, works: [work('w1', '감독-A', ['e1', 'e2'])], record: l.record, send: (r, t) => sent.push([r, t])};
  const out = runNotSentNotices({...args, entries: l.entries, now: T0 + min(40)});
  assert.equal(out.sent, 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0][1], /repo\/e1/);
  assert.match(sent[0][1], /repo\/e2/);
  assert.deepEqual(l.entries.find(e => e.delivered === true).executionKeys.sort(), ['repo/e1', 'repo/e2']);
  // 늦게 문턱을 넘은 실행만 따로 한 번 더 알리고, 이미 알린 실행은 빼고 센다
  const later = [card('e1'), card('e2', {assignedAt: T0 + min(1)}), card('e3', {assignedAt: T0 + min(50)})];
  const works3 = [work('w1', '감독-A', ['e1', 'e2', 'e3'])];
  const out2 = runNotSentNotices({...args, cards: later, works: works3, entries: l.entries, now: T0 + min(90)});
  assert.equal(out2.sent, 1);
  assert.deepEqual(l.entries.filter(e => e.delivered === true).at(-1).executionKeys, ['repo/e3']);
});

test('같은 배정 구간이 이어진 시각을 시작으로 본다(진행 기록이 늘어도 시계가 리셋되지 않는다, 역할이 바뀌면 새로 센다)', () => {
  const c = {key: 'repo/e1', id: 'e1', role: 'B', at: iso(T0 + min(50)), history: [
    {status: 'assigned', role: 'A', at: iso(T0)}, {status: 'assigned', role: 'B', at: iso(T0 + min(10))},
    {status: 'assigned', role: 'B', at: iso(T0 + min(50))}]};
  assert.equal(assignedSince(c), T0 + min(10));
  assert.equal(assignedSince({key: 'x', id: 'x', role: 'B', at: iso(T0 + min(7))}), T0 + min(7), '이력이 없으면 마지막 수정 시각');
});

test('받는 쪽(owner)을 모르면 보내지 않고 기록만 남기며, 사람 입력 보류는 시도를 거둬 다시 보낸다', () => {
  const l = ledger();
  const noOwner = {cards: [card('e1')], works: [work('w1', '', ['e1'])], entries: l.entries, record: l.record};
  const none = runNotSentNotices({...noOwner, send: () => assert.fail('보내면 안 됨'), now: T0 + min(40)});
  assert.equal(none.unknownRecipient, 1);
  const l2 = ledger();
  let attempts = 0;
  const hold = () => {
    attempts++;
    if (attempts === 1) throw Object.assign(new Error('사람 입력 중'), {code: 'KADAN_PANE_IN_MODE', delivery: 'not-sent'});
  };
  const args = {cards: [card('e1')], works: W1(), record: l2.record, send: hold, pendingHeld: []};
  const first = runNotSentNotices({...args, entries: l2.entries, now: T0 + min(40)});
  assert.deepEqual([first.held, first.sent], [1, 0]);
  const second = runNotSentNotices({...args, entries: [...l2.entries], now: T0 + min(46)});
  assert.deepEqual([second.held, second.sent], [0, 1]);
  const third = runNotSentNotices({...args, entries: [...l2.entries], now: T0 + min(52)});
  assert.equal(third.sent, 0);
  assert.equal(attempts, 2);
});

const cli = new URL('../src/cli.mjs', import.meta.url).pathname;
const hasTmux = spawnSync('tmux', ['-V']).status === 0;

test('N10: 발령(--dispatch) 전달이 거절되면 종료 코드 1과 거른 출력에도 걸리는 `오류: 발령 전달 실패` 줄', {skip: !hasTmux}, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-not-sent-'));
  createDatabase(home);
  writeStorageMarker(home, 'sqlite');
  const env = {...process.env, KADAN_HOME: home, KADAN_SOCKET: path.basename(home), KADAN_WINDOW: 'none',
    KADAN_FLOOR: 'tmux', KADAN_ROLE: '감독-시험', KADAN_NOTIFY: 'off'};
  delete env.TMUX; delete env.TMUX_PANE;
  const work1 = new WorkStore(home).create({key: 'repo/w1', title: '시험 업무', goal: '목표', scope: '범위', acceptance: '기준',
    owner: '감독-시험', repoPath: home, board: '시험판', by: '감독-시험'});
  const body = path.join(home, 'body.md');
  fs.writeFileSync(body, '# 지시\n\n## 읽고 시작할 것\n- /abs/AGENTS.md — 규칙\n');
  const argv = [cli, 'work', 'execute', work1.key, '--revision', String(work1.revision), '--phase', 'review',
    '--round', '1', '--title', '검수', '--body-file', body, '--note', '시험', '--assign', '검수자-없음', '--dispatch', '검수하라'];
  const run = spawnSync(process.execPath, argv, {env, cwd: os.tmpdir(), encoding: 'utf8', input: '', timeout: 15000});
  assert.notEqual(run.status, 0, run.stdout);
  assert.match(run.stderr, /오류: 발령 전달 실패/);
  const filtered = run.stderr.split('\n').filter(line => /error|오류|preview/.test(line));
  assert.ok(filtered.some(line => line.includes('발령 전달 실패')), '감독이 쓰는 거름(rg error|오류|preview)에 걸려야 한다');
  assert.match(run.stderr, /send 없음/);
  const left = new CardStore(home).list().find(c => c.status === 'assigned');
  assert.ok(left, '카드는 assigned로 남는다(이 모양이 감시 경보 대상이 된다)');
});
