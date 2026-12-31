import './helpers/isolated-home.mjs';
import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {stopChild} from './helpers/child-cleanup.mjs';
import {runWatch} from '../src/watch-runner.mjs';
import {failureEscalation} from '../src/watch.mjs';
import {createWatchSenders, sendWatchMessage} from '../src/commands/watch.mjs';
import {createWatchStoreReaders} from '../src/watch-store-cache.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {cycleReads} from '../src/watch-reads.mjs';
import {storagePath, storageVersion} from '../src/storage.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {DecisionStore} from '../src/decisions.mjs';
import {resetDiscordBlock} from '../src/user-notify.mjs';

// KDN-TODO-017: 원장(kadan.sqlite)을 못 읽는 동안 지정 감독에게 가던 경보가 사람에게 실제로 닿는가.
// 격리 홈의 DB 파일을 실제로 못 쓰게 만들고, 읽기·기록·전송·알림은 운영과 같은 함수를 쓴다(창 붙여넣기만 가짜).
const helper = fileURLToPath(new URL('./helpers/fake-webhook.mjs', import.meta.url));
const MINUTE = 60_000;
const SUPER = 'outage-슈퍼감독';
const ENV = ['KADAN_NOTIFY', 'KADAN_NOTIFY_ENV_FILE', 'KADAN_HOME', 'KADAN_TEST_NOTIFY_SINK'];
const saved = Object.fromEntries(ENV.map(name => [name, process.env[name]]));
const children = [];
afterEach(async () => {
  await Promise.all(children.splice(0).map(child => stopChild(child)));
  for (const name of ENV) {
    if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
  }
  resetDiscordBlock();
});

// 디코 설정이 있으면 루프백 가짜 웹훅으로, 없으면 맥 알림(가짜 osascript)으로 간다.
async function world({discord = false} = {}) {
  resetDiscordBlock();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-outage-')), home = path.join(dir, 'home');
  fs.mkdirSync(home);
  process.env.KADAN_HOME = home;
  process.env.KADAN_NOTIFY = '';
  delete process.env.KADAN_TEST_NOTIFY_SINK;
  delete process.env.KADAN_NOTIFY_ENV_FILE;
  const requests = path.join(dir, 'requests.jsonl');
  if (discord) {
    const reply = JSON.stringify([{status: 200, body: {id: 'M1', channel_id: 'C1'}}]);
    const child = spawn(process.execPath, [helper, requests, reply], {stdio: ['ignore', 'pipe', 'inherit']});
    children.push(child);
    const port = await new Promise(resolve => child.stdout.once('data',
      data => resolve(Number(String(data).match(/PORT (\d+)/)[1]))));
    const envFile = path.join(dir, 'secret.env');
    fs.writeFileSync(envFile, `DISCORD_WEBHOOK_URL=http://127.0.0.1:${port}/api/webhooks/111/FAKETOKEN-abc123\n`
      + 'DISCORD_USER_ID="424242424242"\n');
    process.env.KADAN_NOTIFY_ENV_FILE = envFile;
  }
  const posts = () => (fs.existsSync(requests) ? fs.readFileSync(requests, 'utf8').trim().split('\n') : [])
    .map(line => JSON.parse(JSON.parse(line).body).content);
  return {home, posts};
}

// DB 파일을 옆으로 옮기고 못 읽는 것으로 바꾼다. 돌려주는 함수가 원래 파일을 그대로 되돌린다.
const breakers = {
  손상: home => {
    const file = storagePath(home), names = fs.readdirSync(home).filter(name => name.startsWith(path.basename(file)));
    for (const name of names) fs.renameSync(path.join(home, name), path.join(home, `saved-${name}`));
    fs.writeFileSync(file, 'SQLite가 아닌 내용 '.repeat(500));
    return () => {
      fs.renameSync(file, path.join(home, `broken-${Date.now()}-${Math.random()}`));
      for (const name of names) fs.renameSync(path.join(home, `saved-${name}`), path.join(home, name));
    };
  },
  '읽기 불가': home => {
    fs.chmodSync(storagePath(home), 0o000);
    return () => fs.chmodSync(storagePath(home), 0o600);
  },
};

const KINDS = [['모름 원장', 'ledger'], ['모름 결정 목록', 'decisions'], ['관계표 읽기 실패', 'hierarchy'],
  ['카단 세션 1개', 'process']];
const kindOf = text => KINDS.find(([words]) => text.includes(words))?.[1] ?? text;
// 카단 창 아래 프로세스 하나가 gb만큼 메모리를 쓰는 `ps` 출력.
const psFor = gb => ['  100     1   2048  05:00:00 /usr/bin/tmux', '  200   100   4096  05:00:00 /bin/zsh',
  `  300   200 ${gb * 1024 * 1024} 01:00 /usr/bin/node`].join('\n');

// outages: [[시작 분, 끝 분), …]. 그 사이 DB를 못 읽는다. osFails(분, 종류): 맥 알림이 실패하는가. tries에는 시도한 것이 모두 쌓인다.
// hierarchyFails(분): 관계표를 못 읽는가. processGb(분): 카단 창 아래 프로세스의 메모리. superRole: 감시기의 최상위 감독.
async function watch(home, {parents, outages, minutes, how = '손상', sessions = [SUPER], superRole = SUPER,
  osFails = () => false, hierarchyFails = null, processGb = null}) {
  let minute = 0, restore = null;
  const epoch = Date.parse('2026-12-17T00:00:00Z'), controller = new AbortController();
  const system = [], tries = [], pane = [], output = [];
  sessions.forEach((role, i) => appendLedger({kind: 'start', role, session: `kadan-${role}`, panePid: i + 1,
    t: new Date(epoch - MINUTE).toISOString()}, home));
  const apply = () => {
    const down = outages.some(([from, to]) => minute >= from && minute < to);
    if (down && !restore) restore = breakers[how](home);
    if (!down && restore) { restore(); restore = null; }
  };
  const floor = {list: () => sessions.map((role, i) => ({session: `kadan-${role}`, pid: i + 1})),
    read: () => 'frozen', alive: () => true};
  const stores = createWatchStoreReaders(home);
  const mail = createWatchMailReader(home, null,
    {readCards: stores.cards.read, readWorks: stores.works.read, readRoles: () => []});
  const reads = cycleReads({readEntries: mail.readEntries, readCards: stores.cards.read,
    readWorks: stores.works.read, version: () => storageVersion(home)});
  const senders = createWatchSenders(reads.readEntries, {selectedFloor: floor,
    send: ({role, message}) => { pane.push([minute, role, message]); }});
  apply();
  try {
    await runWatch({
      floor, reads, readEntries: reads.readEntries, readCards: reads.readCards, readWorks: reads.readWorks,
      readDecisions: () => new DecisionStore(home).readList(),
      sendAlert: senders.sendAlert, sendNudge: senders.sendNudge, routes: new Map(), superRole, parents,
      ...(processGb ? {processEveryMs: 0} : {}),
      ...(hierarchyFails ? {hierarchyPath: '/qa/h.json', loadHierarchy: () => {
        if (hierarchyFails(minute)) throw new Error('관계표 깨짐(시험)');
        return {parents, hash: 'h', path: '/qa/h.json'};
      }} : {}),
      intervalMs: MINUTE, stallN: 2, idleMs: 600 * MINUTE, signal: controller.signal,
      now: () => epoch + minute * MINUTE,
      record: entry => appendLedger({...entry, t: new Date(epoch + minute * MINUTE).toISOString()}, home),
      print: text => output.push([minute, text]),
      spawn: (bin, args) => {
        if (bin === 'osascript') {
          const kind = kindOf(args[1]);
          tries.push([minute, kind]);
          if (osFails(minute, kind)) return {status: 1, stdout: '', stderr: ''};
          system.push([minute, kind]);
        }
        if (processGb && bin === 'tmux') return {status: 0, stdout: '100 s 200\n', stderr: ''};
        if (processGb && bin === 'ps' && args.join(' ').includes('rss=')) {
          return {status: 0, stdout: psFor(processGb(minute)), stderr: ''};
        }
        return {status: 0, stdout: '', stderr: ''};
      },
      sleep: async () => { if (++minute >= minutes) controller.abort(); else apply(); },
    });
  } finally { restore?.(); }
  const closed = readLedger(home).filter(e => e.kind === 'alert' && e.resolved).map(e => e.id).sort();
  return {system, tries, pane, output, closed};
}

const tables = {
  '관계표 없음': [new Map(), [SUPER]],
  '관계표: 슈퍼 → 사람': [new Map([[SUPER, '@user']]), [SUPER]],
  // 비서 창 전송도 같은 원장 읽기에서 막힌다. 생존을 모르는 주기라 비서를 건너뛰고 사람에게 가야 한다.
  '관계표: 슈퍼 → 비서 → 사람': [new Map([[SUPER, '비서'], ['비서', '@user']]), [SUPER, '비서']],
};

for (const [name, [parents, sessions]] of Object.entries(tables)) {
  test(`도는 중 원장 손상(${name}): 원장·결정 목록 경보가 맥 알림으로 1번씩, 복구하면 해소`, async () => {
    const {home} = await world();
    const run = await watch(home, {parents, sessions, outages: [[2, 9]], minutes: 12});
    assert.deepEqual(run.system, [[2, 'ledger'], [4, 'decisions']]);
    assert.deepEqual(run.pane, [], '못 읽는 동안 창에는 아무것도 넣지 않는다');
    assert.deepEqual(run.closed, ['decisions:unreadable', 'ledger:unreadable']);
  });
}

test('도는 중 원장 파일을 읽을 권한이 없어도 같다', {skip: process.getuid?.() === 0}, async () => {
  const {home} = await world();
  const run = await watch(home, {parents: new Map(), outages: [[2, 9]], minutes: 12, how: '읽기 불가'});
  assert.deepEqual(run.system, [[2, 'ledger'], [4, 'decisions']]);
  assert.deepEqual(run.closed, ['decisions:unreadable', 'ledger:unreadable']);
});

test('디코 설정이 있으면 웹훅으로 1번씩 가고 맥 알림은 겹치지 않는다', async () => {
  const {home, posts} = await world({discord: true});
  const run = await watch(home, {parents: new Map(), outages: [[2, 9]], minutes: 12});
  const all = posts(), edited = all.filter(text => text.includes('✅ 해결됨'));
  assert.deepEqual(all.filter(text => !edited.includes(text)).map(kindOf), ['ledger', 'decisions']);
  // 전달실패 문구로 나간 두 글도 풀리면 새 글 없이 그 글만 해결됨으로 고친다(12-26 F08).
  assert.equal(edited.length, 2);
  assert.deepEqual(run.system, []);
  assert.deepEqual(run.closed, ['decisions:unreadable', 'ledger:unreadable']);
});

test('원장이 깨진 채 시작해도 1번 알리고, 복구하면 해소하며, 다음 장애는 새로 알린다', async () => {
  const {home} = await world();
  const run = await watch(home, {parents: new Map(), outages: [[0, 5], [20, 22]], minutes: 24});
  assert.deepEqual(run.system, [[0, 'ledger'], [20, 'ledger']]);
  assert.deepEqual(run.closed, ['ledger:unreadable', 'ledger:unreadable']);
});

test('시작 기록을 못 읽은 전송은 보내지 않음으로 밝히고 창에 넣지 않는다', () => {
  const sent = [];
  assert.throws(() => sendWatchMessage(SUPER, '경보', {selectedFloor: {}, send: args => sent.push(args),
    readStart: () => { throw new Error('원장 읽기 실패'); }}),
  error => error.delivery === 'not-sent' && error.message === '원장 읽기 실패');
  assert.deepEqual(sent, []);
});

test('관계표 밖 최상위 감독의 전달 실패는 자기가 아니라 사람에게 올라간다(다른 계약은 그대로)', () => {
  const live = new Set([`kadan-${SUPER}`]);
  assert.equal(failureEscalation(SUPER, new Map(), live, SUPER), '@user');
  assert.equal(failureEscalation(SUPER, new Map(), null, SUPER), '@user', '생존 모름(원장 장애 주기)');
  assert.equal(failureEscalation('p-감독', new Map(), live, SUPER), SUPER);
  assert.equal(failureEscalation('p-감독', new Map(), null, SUPER), SUPER);
  assert.equal(failureEscalation(SUPER, new Map(), live, null), null);
});

// ---- KDN-TODO-728: 원장 장애 중 사람 알림이 실패하면 다음 순회에 다시 보내되 모두 3번까지만 한다 ----
const DOWN = {parents: new Map(), outages: [[2, 9]], minutes: 12};
const minutesOf = (rows, kind) => rows.filter(row => row[1] === kind).map(row => row[0]);
const routesToUser = {'슈퍼 창에 못 넣어 사람에게 올림': SUPER, '처음부터 사람에게 감': '@user'};

for (const [name, superRole] of Object.entries(routesToUser)) {
  test(`원장 장애 중 맥 알림이 두 번 실패해도 세 번째 시도에 닿고 한 통뿐이다: ${name}`, async () => {
    const {home} = await world();
    const run = await watch(home, {...DOWN, superRole, osFails: (minute, kind) => kind === 'ledger' && minute < 4});
    assert.deepEqual(minutesOf(run.tries, 'ledger'), [2, 3, 4]);
    assert.deepEqual(minutesOf(run.system, 'ledger'), [4]);
    assert.deepEqual(minutesOf(run.system, 'decisions'), [4], '다른 경보는 그대로다');
    assert.deepEqual(run.closed, ['decisions:unreadable', 'ledger:unreadable']);
  });

  test(`계속 실패하면 처음 1번과 재시도 2번에서 멈추고, 새 알림 종류는 없다: ${name}`, async () => {
    const {home} = await world();
    const run = await watch(home, {...DOWN, superRole, osFails: (minute, kind) => kind === 'ledger'});
    assert.deepEqual(minutesOf(run.tries, 'ledger'), [2, 3, 4]);
    assert.deepEqual([...new Set(run.tries.map(row => row[1]))], ['ledger', 'decisions']);
    assert.equal(run.output.filter(([, text]) => text.includes('사용자 알림 3번 실패')).length, 1);
    assert.deepEqual(run.closed, ['decisions:unreadable', 'ledger:unreadable']);
  });
}

test('두 번째 장애는 앞 장애의 횟수를 이어받지 않는다', async () => {
  const {home} = await world();
  const run = await watch(home, {parents: new Map(), outages: [[2, 7], [15, 20]], minutes: 22,
    osFails: (minute, kind) => kind === 'ledger' && minute < 17});
  assert.deepEqual(minutesOf(run.tries, 'ledger'), [2, 3, 4, 15, 16, 17]);
  assert.deepEqual(minutesOf(run.system, 'ledger'), [17]);
});

// ---- KDN-TODO-728: 원장과 다른 장애가 함께 시작한 뒤 원장이 읽히면 그 다른 장애의 경보도 이어진다 ----
const KSUPER = 'kadan-outage-슈퍼감독';
const together = {
  '사람에게 바로 감': {parents: new Map()},
  '슈퍼 창에 못 넣어 사람에게 올림': {parents: new Map([[KSUPER, '@user']]), sessions: [KSUPER], superRole: KSUPER},
};
for (const [name, options] of Object.entries(together)) {
  test(`원장·관계표가 깨진 채 시작하고 원장만 복구되면 관계표 경보를 다시 보내지 않고 풀릴 때 닫는다: ${name}`, async () => {
    const {home} = await world();
    const run = await watch(home, {...options, outages: [[0, 5]], minutes: 20,
      hierarchyFails: minute => minute < 9 || (minute >= 14 && minute < 16)});
    assert.deepEqual(minutesOf(run.system, 'ledger'), [0]);
    // 14분은 새 장애다. 원장이 읽히는 순회라 kadan- 슈퍼가 있으면 그 창으로 가고, 없으면 사람에게 간다.
    const again = [...minutesOf(run.system, 'hierarchy'),
      ...run.pane.filter(row => row[2].includes('관계표 읽기 실패')).map(row => row[0])];
    assert.deepEqual(again, [0, 14], '5분에 되풀이하지 않고 새 장애는 알린다');
    assert.deepEqual(run.tries.length, options.superRole ? 2 : 3, JSON.stringify(run.tries));
    assert.deepEqual(run.closed, ['hierarchy:unreadable', 'hierarchy:unreadable', 'ledger:unreadable']);
  });
}

test('원장·관계표가 같은 순회에 복구돼도 두 글 모두 해결됨으로 고친다', async () => {
  const {home, posts} = await world({discord: true});
  const run = await watch(home, {parents: new Map(), outages: [[0, 5]], minutes: 8,
    hierarchyFails: minute => minute < 5});
  assert.deepEqual(run.closed, ['hierarchy:unreadable', 'ledger:unreadable']);
  const all = posts();
  assert.equal(all.filter(text => text.includes('✅ 해결됨')).length, 2, all.join('\n---\n'));
  assert.equal(all.length, 4);
});

test('원장과 함께 열린 프로세스 메모리 경보도 원장이 읽힐 때 되풀이하지 않고 풀리면 닫힌다', async () => {
  const {home} = await world();
  const run = await watch(home, {parents: new Map(), outages: [[0, 5]], minutes: 14,
    processGb: minute => (minute < 9 ? 13 : 0.1)});
  assert.deepEqual(minutesOf(run.system, 'process'), [0]);
  assert.deepEqual(run.closed, ['ledger:unreadable', 'process:memory']);
});
