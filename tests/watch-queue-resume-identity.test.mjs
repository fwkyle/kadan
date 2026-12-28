import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {QueueResume, QUEUE_BANNER} from '../src/watch-queue-resume.mjs';
import {runWatch} from '../src/watch-runner.mjs';
import {taskConnectionError, taskIdentity} from '../src/task-identity.mjs';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';

// 두 저장소의 카드가 같은 짧은 ID를 쓸 때 큐 재개가 그 실행의 카드를 정확히 찾는가(5번).
const banner = `이전 출력\n\n  ${QUEUE_BANNER}\n\n› \n`;
const card = (repo, activity, role = 'worker') =>
  ({id: 'task', key: `${repo}/task`, role, status: 'assigned', workType: 'execution', activity});

async function tick(cards, task) {
  const sent = [], entries = [];
  const queue = new QueueResume({record: e => entries.push(e), sendEnter: (...args) => { sent.push(args);return {}; },
    readScreen: () => '›\n Thinking…', sleep: async () => {}});
  const seen = {role: 'worker', alive: true, pid: 1, expectedPid: 1, startedAt: 'start', screen: banner};
  await queue.tick({entries, now: 0, tasks: [{role: 'worker', ...task}], cards,
    observations: new Map([['kadan-worker', seen]]), fresh: () => true});
  return sent.length;
}

const tasks = {
  '정식 키만': {taskId: 'repo-b/task'},
  '감시 범위 모양(정식 키 + 실행 키)': {taskId: 'repo-b/task', executionKey: 'repo-b/task'},
  '짧은 ID + 실행 키': {taskId: 'task', executionKey: 'repo-b/task'},
};
for (const [name, task] of Object.entries(tasks)) {
  test(`같은 짧은 ID가 두 저장소에 있어도 맡은 저장소의 카드로 판단한다: ${name}`, async () => {
    const pairs = [['waiting', 'running', 1], ['running', 'waiting', 0]];
    for (const [other, mine, expected] of pairs) {
      const cards = [card('repo-a', other, 'other'), card('repo-b', mine)];
      assert.equal(await tick(cards, task), expected, `다른 저장소 ${other} / 맡은 카드 ${mine}`);
      assert.equal(await tick([...cards].reverse(), task), expected, '카드 순서와 무관하다');
    }
  });
}

test('저장소가 하나면 짧은 ID·정식 키 어느 쪽으로 와도 같은 카드다', async () => {
  for (const task of [{taskId: 'task'}, {taskId: 'repo-b/task'}]) {
    assert.equal(await tick([card('repo-b', 'running')], task), 1);
    assert.equal(await tick([card('repo-b', 'waiting')], task), 0);
  }
});

async function watch({cards, readCards = () => cards}) {
  const controller = new AbortController(), entries = [], enters = [], projected = [], raw = [];
  let now = 0, screen = banner;
  entries.push({kind: 'start', role: 'worker', session: 'kadan-worker', panePid: 1, t: '1970-01-01T00:00:00Z'},
    {kind: 'send', role: 'worker', taskId: 'repo-b/task', executionKey: 'repo-b/task', t: '1970-01-01T00:00:00Z'});
  await runWatch({
    floor: {list: () => [{session: 'kadan-worker', pid: 1, alive: true}], read: () => screen},
    readEntries: () => { const list = [...entries];raw.push(list);return list; },
    projectEntries: (list, current) => {
      projected.push(list);
      return taskIdentity(current).project(list).filter(e => !taskConnectionError(e));
    },
    readCards, readWorks: () => [], record: e => entries.push({...e, t: new Date(now).toISOString()}),
    sendQueueEnter: (role, pid) => { enters.push([role, pid]);screen = '›\n Thinking…';return {}; },
    sendAlert: () => {}, intervalMs: 1000, stallN: 100, routes: new Map(), superRole: null, now: () => now,
    spawn: () => ({status: 0, stdout: ''}), signal: controller.signal, print: () => {},
    sleep: async () => { now += 1000;if (now >= 2000) controller.abort(); },
  });
  return {enters, entries, projected, raw};
}

test('감시 순회: 짧은 ID가 겹쳐도 큐 배너에 Enter를 보내고, 전송 직전 재확인도 주소 해석을 거친다', async () => {
  const run = await watch({cards: [card('repo-a', 'waiting', 'other'), card('repo-b', 'running')]});
  assert.deepEqual(run.enters, [['worker', 1]]);
  // 순회마다 읽은 원장과 전송 직전에 다시 읽은 원장이 모두 projectEntries를 거친다.
  assert.equal(run.projected.length, run.raw.length);
});

test('전송 직전 재확인: 같은 짧은 ID의 다른 저장소 카드가 그 사이 등록돼도 같은 실행이면 보낸다', async () => {
  let reads = 0;
  const mine = card('repo-b', 'running'), other = card('repo-a', 'waiting', 'other');
  const run = await watch({readCards: () => (++reads === 1 ? [mine] : [mine, other])});
  assert.deepEqual(run.enters, [['worker', 1]]);
});

// Enter를 보낸 뒤에도 배너가 그대로인 순회를 여러 번 돌린다. cardsAt(순회, 화면을 읽은 횟수)이 그때의 카드 목록이다.
// screenAt(순회)을 주면 그 순회의 화면을 바꾼다.
// sqlite면 운영과 같은 수집 손잡이(증분 조회·접힌 큐 이력)로, 아니면 배열로 읽는다. old: 이미 원장에 있던 큐 재개 기록.
async function persistent({sqlite, cardsAt, cycles = 3, old = [], screenAt = () => banner}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-queue-key-'));
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  const t = '1970-01-01T00:00:00.000Z', controller = new AbortController();
  let cycle = 0, screens = 0, enters = 0;
  const readCards = () => cardsAt(cycle, screens), readWorks = () => [];
  appendLedger({kind: 'start', role: 'worker', session: 'kadan-worker', panePid: 1, t}, home);
  appendLedger({kind: 'send', role: 'worker', by: 'boss', mailId: 'm', taskId: 'task', executionKey: 'repo-b/task',
    t}, home);
  for (const row of old) appendLedger(row, home);
  const reader = createWatchMailReader(home, null, {readCards, readWorks});
  const alerts = [];
  await runWatch({
    floor: {list: () => [{session: 'kadan-worker', pid: 1, alive: true}],
      read: () => { screens++;return screenAt(cycle); }},
    readEntries: sqlite ? reader.readEntries : () => readLedger(home),
    ...(sqlite ? {projectEntries: reader.project} : {}),
    readCards, readWorks, record: e => { if (e.kind === 'alert') alerts.push(e);appendLedger(e, home); },
    sendQueueEnter: () => { enters++;return {}; }, sendAlert: () => {}, intervalMs: 1000, stallN: 100,
    routes: new Map(), superRole: null, now: () => cycle * 1000, spawn: () => ({status: 0, stdout: ''}), print: () => {},
    signal: controller.signal, sleep: async ms => { if (ms === 1000 && ++cycle >= cycles) controller.abort(); },
  });
  return {enters, rows: readLedger(home).filter(e => e.kind === 'queue-resume'), alerts};
}
const mine = card('repo-b', 'running'), other = card('repo-a', 'waiting', 'other');

for (const sqlite of [true, false]) {
  const how = sqlite ? '수집 손잡이' : '배열';
  test(`${how}: 배너가 남은 채 같은 짧은 ID의 다른 저장소 카드가 생기거나 없어져도 Enter는 한 번이다`, async () => {
    const both = [mine, other];
    for (const cardsAt of [() => [mine], () => both, c => (c ? both : [mine]), c => (c ? [mine] : both)]) {
      const run = await persistent({sqlite, cardsAt});
      assert.equal(run.enters, 1);
      assert.equal(new Set(run.rows.map(e => e.key)).size, 1, '이력 열쇠가 바뀌지 않는다');
    }
  });

  test(`${how}: 옛 판이 짧은 ID 열쇠로 남긴 Enter 이력도 이어 받아 다시 보내지 않는다`, async () => {
    const before = await persistent({sqlite, cardsAt: () => [mine], cycles: 1});
    const old = before.rows.map(row => ({...row, key: row.key.replace('repo-b/task', 'task'),
      ...(row.taskId ? {taskId: 'task'} : {})}));
    assert.ok(old.some(e => e.action === 'sent' && e.key.endsWith(':task')));
    assert.equal((await persistent({sqlite, cardsAt: () => [mine], old})).enters, 0);
    // 옛 Enter가 열려 있으면 배너가 사라질 때 옛 열쇠로 닫고, 그 뒤 새로 뜬 배너는 실행 키로 한 번만 보낸다.
    const fresh = `${banner}\n새 배너`;
    const open = old.filter(e => e.action !== 'transition');
    const run = await persistent({sqlite, cardsAt: c => (c > 2 ? [mine, other] : [mine]), old: open, cycles: 5,
      screenAt: c => [banner, '› \n', fresh][Math.min(c, 2)]});
    assert.equal(run.enters, 1);
    const added = run.rows.slice(open.length).map(e => [e.key.endsWith(':task'), e.action, e.transition ?? null]);
    assert.deepEqual(added, [[true, 'transition', 'cleared'], [false, 'attempt', null], [false, 'sent', null],
      [false, 'transition', 'none']]);
  });

  test(`${how}: 옛 열쇠의 이력이 이미 끝난 일이면 새 배너는 실행 키로 기록해, 같은 짧은 ID가 생겨도 한 번만 보낸다`, async () => {
    const past = {kind: 'queue-resume', by: 'watch', role: 'worker', session: 'kadan-worker', pid: 1,
      key: 'kadan-worker:1970-01-01T00:00:00.000Z:1:task', fingerprint: 'other-screen', t: '1970-01-01T00:00:00.000Z'};
    const ended = {
      '배너가 사라짐': [{...past, action: 'sent', taskId: 'task'},
        {...past, action: 'transition', taskId: 'task', transition: 'cleared'}],
      '다른 화면에서 보내지 않음': [{...past, action: 'not-sent', reason: '전송 직전 상태 변경'}],
      '다른 화면에서 전달 실패': [{...past, action: 'delivery-failed', taskId: 'task', reason: 'Enter 전달 실패'}],
    };
    for (const [name, old] of Object.entries(ended)) {
      for (const cardsAt of [() => [mine], c => (c ? [mine, other] : [mine])]) {
        const run = await persistent({sqlite, cardsAt, old});
        assert.equal(run.enters, 1, name);
        assert.ok(run.rows.slice(old.length).every(e => e.key.endsWith(':repo-b/task')), name);
      }
    }
  });

  test(`${how}: 옛 판이 보내지 않기로 한 화면이 다른 배너 뒤에 다시 떠도 보내지 않는다`, async () => {
    const probe = await persistent({sqlite, cardsAt: () => [mine], cycles: 1});
    const {key, fingerprint} = probe.rows.find(e => e.action === 'sent');
    const old = [{kind: 'queue-resume', by: 'watch', role: 'worker', session: 'kadan-worker', pid: 1,
      action: 'not-sent', key: key.replace('repo-b/task', 'task'), fingerprint,
      reason: '전송 직전 상태 변경', t: '1970-01-01T00:00:00.000Z'}];
    const run = await persistent({sqlite, cardsAt: () => [mine], old, cycles: 5,
      screenAt: c => [banner, `${banner}\n새 배너`, '› \n', banner][Math.min(c, 3)]});
    assert.equal(run.enters, 1, '새 배너에만 보낸다');
    assert.deepEqual(run.rows.filter(e => e.action === 'sent').map(e => e.fingerprint === fingerprint), [false]);
  });

  test(`${how}: 전송 직전에 카드가 실행 중이 아니게 바뀌었으면 Enter를 보내지 않는다`, async () => {
    const at = '1970-01-01T00:00:00.000Z', by = {by: 'worker', activityRole: 'worker', activityAt: at, at};
    const changes = {
      '모름': {...mine, activity: 'unknown', ...by},
      '결과를 등록하고 확인 대기': {...mine, activity: 'waiting', ...by, result: {by: 'worker', at}},
      '결과 없는 대기': {...mine, activity: 'waiting', ...by},
    };
    for (const [name, changed] of Object.entries(changes)) {
      // 순회가 화면을 읽은 뒤(전송 직전 재확인 때) 카드가 바뀐 것으로 보인다.
      const run = await persistent({sqlite, cardsAt: (cycle, screens) => [screens ? changed : mine]});
      assert.equal(run.enters, 0, name);
      assert.equal(run.rows.some(e => e.action === 'attempt'), false, name);
    }
  });
}
