import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {runWatch} from '../src/watch-runner.mjs';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';

// 12-25 F04: 재개 기록이 짧은 카드 ID만 남겨, 다른 저장소에 같은 ID 카드가 생기면 앞 기록이 모호함으로 빠지고
// 횟수가 0으로 돌아갔다. 운영과 같은 SQLite 수집 손잡이와, 배열로 읽는 길을 함께 본다.
const MINUTE = 60_000, ROLE = 'worker', SESSION = 'kadan-worker', T0 = '1970-01-01T00:00:00.000Z';
const KEY = `${SESSION}:${T0}:1:no-success`;
const card = (repo, role = ROLE) => ({id: 'task', key: `${repo}/task`, role, status: 'assigned', workType: 'execution'});
const mine = card('repo-b'), other = card('repo-a', 'other');
const screenOf = count => Array(count).fill('■ exceeded retry limit, last status: 429 Too Many Requests').join('\n') + '\n\n›\n';

// 재개를 보낼 때마다 새 429가 하나씩 쌓이는 화면이다. cardsAt(순회, 보낸 재개 수, 이 순회의 카드 읽기 횟수).
async function watch({sqlite, cardsAt, cycles = 30, old = [], key = KEY}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-429-key-'));
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  const controller = new AbortController(), resumes = [], alerts = [];
  let cycle = 0, reads = 0;
  const readCards = () => cardsAt(cycle, resumes.length, ++reads), readWorks = () => [];
  appendLedger({kind: 'start', role: ROLE, session: SESSION, panePid: 1, t: T0}, home);
  appendLedger({kind: 'send', role: ROLE, session: SESSION, by: 'boss', mailId: 'm', taskId: 'task',
    executionKey: 'repo-b/task', t: T0}, home);
  for (const row of old) appendLedger(row, home);
  const reader = createWatchMailReader(home, null, {readCards, readWorks});
  await runWatch({
    floor: {list: () => [{session: SESSION, pid: 1, alive: true}],
      read: () => screenOf(1 + old.filter(e => e.action === 'attempt').length + resumes.length)},
    readEntries: sqlite ? reader.readEntries : () => readLedger(home),
    ...(sqlite ? {projectEntries: reader.project} : {}),
    readCards, readWorks, record: e => {
      if (e.kind === 'alert') alerts.push({cycle, ...e});
      appendLedger({...e, t: new Date(cycle * MINUTE).toISOString()}, home);
    },
    resume429: (...args) => { resumes.push(args);return {}; }, sendAlert: () => {}, intervalMs: MINUTE, stallN: 100,
    routes: new Map(), superRole: 'boss', now: () => cycle * MINUTE, spawn: () => ({status: 0, stdout: ''}),
    print: () => {}, signal: controller.signal,
    sleep: async ms => { if (ms === MINUTE) { reads = 0;if (++cycle >= cycles) controller.abort(); } },
  });
  return {resumes, alerts: alerts.filter(e => e.id === `rate-limit:${key}`),
    rows: readLedger(home).filter(e => e.kind === 'rate-limit-retry')
      .slice(old.filter(e => e.kind === 'rate-limit-retry').length)};
}
const attempts = run => run.rows.filter(e => e.action === 'attempt').map(e => e.attempt);
// 옛 판이 남긴 줄: 짧은 ID만 있다.
const oldRow = (action, attempt, minute, more = {}) => ({kind: 'rate-limit-retry', by: 'watch', key: KEY, role: ROLE,
  session: SESSION, pid: 1, at: minute * MINUTE, action, taskId: 'task', attempt, fingerprint: `old-${attempt}`,
  t: new Date(0).toISOString(), ...more});
const oldUsed = count => Array.from({length: count}, (_, i) => [oldRow('scheduled', i + 1, 0, {dueAt: 0}),
  oldRow('attempt', i + 1, 0)]).flat();

for (const sqlite of [true, false]) {
  const how = sqlite ? '수집 손잡이' : '배열';

  test(`${how}: 같은 짧은 ID의 다른 저장소 카드가 언제 생기거나 없어져도 재개는 합계 3번이고 소진 경보가 닫히지 않는다`, async () => {
    const plans = {
      '한 저장소뿐': () => [mine],
      '처음부터 겹침': () => [mine, other],
      '1번 재개한 뒤 생김': (cycle, sent) => (sent >= 1 ? [mine, other] : [mine]),
      '3번 소진한 뒤 생김': cycle => (cycle >= 15 ? [mine, other] : [mine]),
      '소진한 뒤 없어짐': cycle => (cycle >= 15 ? [mine] : [mine, other]),
    };
    for (const [name, cardsAt] of Object.entries(plans)) {
      const run = await watch({sqlite, cardsAt});
      assert.deepEqual(attempts(run), [1, 2, 3], name);
      assert.equal(run.resumes.length, 3, name);
      assert.deepEqual(run.alerts.map(e => Boolean(e.resolved)), [false], `${name}: 소진 경보는 한 번 열린 채다`);
      assert.ok(run.rows.every(e => e.action !== 'cancelled'), `${name}: 예약이 취소되지 않는다`);
    }
  });

  test(`${how}: 예약해 둔 사이나 보내기 직전에 겹치는 카드가 생겨도 같은 실행이면 취소하지 않고 보낸다`, async () => {
    const plans = {'예약 다음 순회': cycle => (cycle >= 1 ? [mine, other] : [mine]),
      '전송 직전 재확인': (cycle, sent, read) => (cycle > 1 || (cycle === 1 && read > 1) ? [mine, other] : [mine])};
    for (const [name, cardsAt] of Object.entries(plans)) {
      const run = await watch({sqlite, cardsAt, cycles: 2});
      assert.deepEqual(run.rows.map(e => e.action), ['scheduled', 'attempt'], name);
    }
  });

  test(`${how}: 옛 판이 짧은 ID로 남긴 재개 횟수를 카드가 겹친 뒤에도 이어 센다`, async () => {
    for (const cardsAt of [() => [mine], () => [mine, other], cycle => (cycle >= 2 ? [mine, other] : [mine])]) {
      for (const used of [1, 2, 3]) {
        const run = await watch({sqlite, cardsAt, old: oldUsed(used)});
        assert.deepEqual(attempts(run), [1, 2, 3].slice(used), `이미 ${used}번`);
        assert.deepEqual(run.alerts.map(e => Boolean(e.resolved)), [false], `이미 ${used}번`);
      }
    }
  });

  test(`${how}: 옛 판이 짧은 ID로 남긴 예약도 겹친 뒤에 취소하지 않고 이어 보낸다`, async () => {
    const probe = await watch({sqlite, cardsAt: () => [mine], cycles: 1});
    const {fingerprint} = probe.rows.find(e => e.action === 'scheduled');
    for (const cardsAt of [() => [mine], () => [mine, other]]) {
      const run = await watch({sqlite, cardsAt, cycles: 1, old: [oldRow('scheduled', 1, 0, {dueAt: 0, fingerprint})]});
      assert.deepEqual(run.rows.map(e => e.action), ['attempt']);
    }
  });

  test(`${how}: 예약한 실행이 아닌 다른 저장소의 같은 짧은 ID를 맡게 되면 그 예약으로 보내지 않는다`, async () => {
    const swapped = [{...mine, status: 'done'}, card('repo-a')];
    const run = await watch({sqlite, cardsAt: cycle => (cycle >= 1 ? swapped : [mine]), cycles: 3});
    assert.equal(run.resumes.length, 0);
    assert.ok(run.rows.some(e => e.action === 'cancelled'));
  });
}

// KDN-TODO-1013: 카드를 등록하지 않은 짧은 ID로 발령해 완료하면 done 줄에 실행 키가 없다(cli-wait-done.mjs confirmDone).
// 그 뒤 같은 짧은 ID 카드가 두 저장소에 생기면 그 완료가 모호함으로 빠져, 재개 횟수의 기준(마지막 성공)이 뒤로 갔다.
for (const sqlite of [true, false]) {
  test(`${sqlite ? '수집 손잡이' : '배열'}: 실행 키 없는 완료의 짧은 ID가 뒤에 겹쳐도 재개는 합계 3번이고 소진 경보가 닫히지 않는다`, async () => {
    const foo = repo => ({id: 'foo', key: `${repo}/foo`, role: 'other', status: 'done', workType: 'execution'});
    for (const at of ['1970-01-01T00:00:00.500Z', T0]) for (const [when, minute] of Object.entries({'재개 도중': 3, '소진한 뒤': 15})) {
      const name = `${when}, 완료 ${at}`, key = KEY.replace('no-success', at);
      const old = [{kind: 'done', role: ROLE, session: SESSION, by: 'boss', taskId: 'foo', result: 'ok', t: at}];
      const run = await watch({sqlite, old, key, cardsAt: cycle => (cycle >= minute ? [mine, foo('repo-a'), foo('repo-c')] : [mine])});
      assert.deepEqual(attempts(run), [1, 2, 3], name);
      assert.ok(run.rows.every(e => e.key === key), name);
      assert.deepEqual(run.alerts.map(e => Boolean(e.resolved)), [false], `${name}: 소진 경보는 한 번 열린 채다`);
    }
  });

  test(`${sqlite ? '수집 손잡이' : '배열'}: 새 성공 완료가 있으면 지금처럼 새 횟수로 센다`, async () => {
    const later = {kind: 'done', role: ROLE, session: SESSION, by: 'boss', taskId: 'bar', result: 'ok', t: '1970-01-01T00:00:01.000Z'};
    const run = await watch({sqlite, cardsAt: () => [mine], old: [...oldUsed(3), later], key: KEY.replace('no-success', later.t)});
    assert.deepEqual(attempts(run), [1, 2, 3]);
  });
}

test('새 기록은 실행 키로 남기고, 재개 문구에는 예전처럼 화면용 카드 ID를 쓴다', async () => {
  const run = await watch({sqlite: true, cardsAt: () => [mine], cycles: 3});
  assert.ok(run.rows.length > 0 && run.rows.every(e => e.action === 'cancelled' || e.taskId === 'repo-b/task'));
  assert.match(run.resumes[0][1], /현재 실행 task의 최신 승인/);
});
