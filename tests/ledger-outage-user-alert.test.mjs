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

const kindOf = text => (text.includes('모름 원장') ? 'ledger' : text.includes('모름 결정 목록') ? 'decisions' : text);

// outages: [[시작 분, 끝 분), …]. 그 사이 DB를 못 읽는다.
async function watch(home, {parents, outages, minutes, how = '손상', sessions = [SUPER]}) {
  let minute = 0, restore = null;
  const epoch = Date.parse('2026-12-17T00:00:00Z'), controller = new AbortController();
  const system = [], pane = [], output = [];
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
      sendAlert: senders.sendAlert, sendNudge: senders.sendNudge, routes: new Map(), superRole: SUPER, parents,
      intervalMs: MINUTE, stallN: 2, idleMs: 600 * MINUTE, signal: controller.signal,
      now: () => epoch + minute * MINUTE,
      record: entry => appendLedger({...entry, t: new Date(epoch + minute * MINUTE).toISOString()}, home),
      print: text => output.push([minute, text]),
      spawn: (bin, args) => {
        if (bin === 'osascript') system.push([minute, kindOf(args[1])]);
        return {status: 0, stdout: '', stderr: ''};
      },
      sleep: async () => { if (++minute >= minutes) controller.abort(); else apply(); },
    });
  } finally { restore?.(); }
  const closed = readLedger(home).filter(e => e.kind === 'alert' && e.resolved).map(e => e.id).sort();
  return {system, pane, output, closed};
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
