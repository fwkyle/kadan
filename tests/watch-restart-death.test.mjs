import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate} from 'node:timers/promises';
import {runWatch} from '../src/watch-runner.mjs';

// 감시기를 다시 켠 뒤의 작업자 `죽음`(KDN-TODO-1085). 앞 감시기가 연 죽음은 실제로 풀릴 때까지 이어 둔다.
// 실제 감시 주기(runWatch)를 가짜 바닥·시계·전달로 돈다. 1주기 = 1분. 원장은 재시작 사이에 그대로 이어진다.
const W = 'qa-worker', BOSS = 'qa-감독', SESSION = `kadan-${W}`, ID = `death:${SESSION}`, KEY = 'qa/t1';
const T0 = Date.parse('2026-12-28T00:00:00Z'), MIN = 60_000;
const stamp = minute => new Date(T0 + minute * MIN).toISOString();
const parents = new Map([[W, BOSS], [BOSS, '@user']]);

function world() {
  const start = (role, panePid) => ({kind: 'start', role, session: `kadan-${role}`, panePid, harness: 'codex', t: stamp(0)});
  const w = {minute: 0, sent: [], pid: 1,
    card: {id: 't1', key: KEY, role: W, board: 'qa', status: 'assigned', workType: 'execution', activity: 'running',
      activityRole: W, activityAt: stamp(0), at: stamp(0), by: W},
    entries: [start(W, 1), start(BOSS, 2), {kind: 'send', role: W, session: SESSION, taskId: 't1', executionKey: KEY, by: BOSS, t: stamp(0)}]};
  const floor = {name: 'fake',
    list: () => [...(w.pid ? [{session: SESSION, pid: w.pid}] : []), {session: `kadan-${BOSS}`, pid: 2}],
    read: session => `${session} 화면 ${'abcdefghij'[w.minute % 10]}`};
  // 감시기 한 번 켜기: n주기를 돌고 끈다. 다시 부르면 같은 원장으로 재시작한 것이다. step(이번 켜짐의 몇 번째 주기)은 관찰 앞에 부른다.
  w.run = async (n, step = () => {}) => {
    const controller = new AbortController();
    let cycle = 0;
    step(0);
    await runWatch({signal: controller.signal, intervalMs: MIN, stallN: 100, stallAfterMs: 1e9, idleMs: 1e9, floor, parents,
      routes: new Map(), superRole: null, now: () => T0 + w.minute * MIN,
      readEntries: () => w.entries, readCards: () => [w.card], readWorks: () => [], readDecisions: () => [],
      sendAlert: (role, message) => w.sent.push({role, message}), sendNudge: () => {}, print: () => {},
      record: e => w.entries.push({...e, t: stamp(w.minute)}), spawn: () => ({status: 0, stdout: ''}),
      sleep: async () => { await setImmediate(); w.minute++; if (++cycle >= n) controller.abort(); else step(cycle); }});
  };
  w.rows = () => w.entries.filter(e => e.kind === 'alert' && e.id === ID).map(e => (e.resolved ? `${e.alertKind}:해소` : e.alertKind));
  w.mails = () => w.sent.filter(m => m.message.includes('세션 종료 의심')).length;
  return w;
}
// 살아 있는 것을 본 뒤 바꿔 `죽음`을 연다. pid: null이면 세션 없음, 다른 번호면 카단 밖에서 다시 열린 세션이다.
async function opened(pid) {
  const w = world();
  await w.run(3, cycle => { if (cycle === 1) w.pid = pid; });
  assert.deepEqual([w.rows(), w.mails()], [['죽음'], 1], '전제: 재시작 전에 죽음이 한 번 열리고 감독에게 갔다');
  return w;
}

for (const [name, pid] of [['세션이 없음', null], ['PID가 어긋남', 99]]) {
  test(`재시작 전에 열린 죽음은 여전히 ${name}이면 해소로 닫히지도, 다시 알리지도 않는다(원장 줄도 늘지 않는다)`, async () => {
    const w = await opened(pid);
    for (let restart = 0; restart < 3; restart++) await w.run(5);
    assert.deepEqual([w.rows(), w.mails()], [['죽음'], 1]);
  });
}

test('이어받은 죽음은 역할이 기록된 PID로 다시 살아 있으면 첫 순회에 해소된다', async () => {
  const w = await opened(null);
  w.pid = 1;
  await w.run(1);
  assert.deepEqual([w.rows(), w.mails()], [['죽음', '죽음:해소'], 1]);
  await w.run(3, cycle => { if (cycle === 1) w.pid = null; });
  assert.deepEqual([w.rows(), w.mails()], [['죽음', '죽음:해소', '죽음'], 2], '해소된 뒤 다시 사라지면 새로 알린다');
});

for (const [name, extra] of [['kadan stop', {}], ['kadan sleep', {sleep: true, conversation: '0197aaaa-1111-4222-8333-444455556666'}]]) {
  test(`이어받은 죽음은 감시기가 꺼져 있는 사이 ${name}이 기록됐으면 첫 순회에 해소된다`, async () => {
    const w = await opened(null);
    w.entries.push({kind: 'stop', role: W, session: SESSION, by: BOSS, t: stamp(w.minute), ...extra});
    await w.run(1);
    assert.deepEqual([w.rows(), w.mails()], [['죽음', '죽음:해소'], 1]);
  });
}

test('이어받은 죽음은 그 카드가 끝나 감시 대상에서 빠지면 첫 순회에 닫힌다', async () => {
  const w = await opened(null);
  w.entries.push({kind: 'done', role: W, taskId: 't1', executionKey: KEY, result: 'ok', by: BOSS, t: stamp(w.minute)});
  w.card = {...w.card, status: 'done'};
  await w.run(1);
  assert.deepEqual([w.rows(), w.mails()], [['죽음', '감시제외:해소'], 1]);
  await w.run(3);
  assert.equal(w.rows().length, 2);
});

// 일부러 남긴 사각이다(2026-12-28 결정): 앞 감시기가 죽음을 열지 못한 채 첫 순회부터 이미 죽어 있는 작업자는 `죽음`이 열리지 않는다.
// `죽음`은 살아 있는 것을 본 뒤 사라질 때만 열린다. 이 뜻을 바꾸면 이 시험을 함께 고친다.
for (const [name, pid] of [['세션이 없는', null], ['PID가 어긋난', 99]]) {
  test(`[남긴 사각] 이어받을 죽음이 없으면 첫 순회부터 ${name} 작업자에게 죽음을 열지 않는다`, async () => {
    const w = world();
    w.pid = pid;
    await w.run(6);
    assert.deepEqual([w.rows(), w.mails()], [[], 0]);
  });
}
