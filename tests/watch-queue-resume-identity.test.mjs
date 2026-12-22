import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {QueueResume, QUEUE_BANNER} from '../src/watch-queue-resume.mjs';
import {runWatch} from '../src/watch-runner.mjs';
import {taskConnectionError, taskIdentity} from '../src/task-identity.mjs';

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
