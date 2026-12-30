import './helpers/isolated-home.mjs';
import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {stopChild} from './helpers/child-cleanup.mjs';
import {runWatch, alertSendKey, processPostKey} from '../src/watch-runner.mjs';
import {ACCOUNT_USER_ALERT_ID} from '../src/watch-choice-dialog.mjs';
import {resetDiscordBlock, NOTIFY_LOG_FILE} from '../src/user-notify.mjs';
import * as S from './fixtures/choice-dialog-screens.mjs';

// 계정 창 사용자 묶음은 id가 늘 같다. 공통 notifyUser(정책·중복 막기)까지 지나게 하고 루프백 가짜 웹훅이 받은 새 글을 센다.
// 알림 중복 막기는 진짜 시계라 한 시험의 전송은 모두 10분 창 안이다. 역할 이름은 가짜다.
const helper = fileURLToPath(new URL('./helpers/fake-webhook.mjs', import.meta.url));
const live = [];
const saved = {};
const ENV = ['KADAN_NOTIFY', 'KADAN_NOTIFY_ENV_FILE', 'KADAN_HOME'];
afterEach(async () => {
  await Promise.all(live.map(c => stopChild(c)));
  live.length = 0;
  for (const k of ENV) if (k in saved) { saved[k] === undefined ? delete process.env[k] : process.env[k] = saved[k]; delete saved[k]; }
});

const epoch = Date.parse('2026-12-03T04:00:00Z');
const stamp = minute => new Date(epoch + minute * 60_000).toISOString();
const W1 = 'qa-worker', BOSS = 'qa-boss', TOP = 'qa-top', SUP = 'qa-super', SUP2 = 'qa-super2';
const parents = new Map([[W1, BOSS], [BOSS, TOP], [TOP, '@user'], [SUP, '@user'], [SUP2, '@user']]);
const starts = [W1, BOSS, TOP, SUP, SUP2].map((role, i) => ({kind: 'start', role, session: `kadan-${role}`, panePid: i + 1,
  harness: 'claude', model: 'm', t: stamp(0), ...([SUP, SUP2].includes(role) ? {roleProfile: 'super'} : {})}));
const IDLE = '⏺ 결과를 기다립니다.\n\n────────\n❯ \n────────\n  ⏵⏵ bypass permissions on';

async function world() {
  resetDiscordBlock();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-account-bundle-'));
  const home = path.join(dir, 'home'), logFile = path.join(dir, 'requests.jsonl');
  fs.mkdirSync(home);
  const child = spawn(process.execPath, [helper, logFile, JSON.stringify([{status: 200, body: {id: 'M1', channel_id: 'C1'}}])],
    {stdio: ['ignore', 'pipe', 'inherit']});
  live.push(child);
  const port = await new Promise(resolve => child.stdout.once('data', d => resolve(Number(String(d).match(/PORT (\d+)/)[1]))));
  const envFile = path.join(dir, 'secret.env');
  fs.writeFileSync(envFile, `DISCORD_WEBHOOK_URL=http://127.0.0.1:${port}/api/webhooks/111/FAKETOKEN-abc123\nDISCORD_USER_ID="424242424242"\n`);
  for (const k of ENV) saved[k] = process.env[k];
  process.env.KADAN_NOTIFY = ''; process.env.KADAN_NOTIFY_ENV_FILE = envFile; process.env.KADAN_HOME = home;
  const lines = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
  // 묶음 새 글만 본문으로 고른다(고치기 요청은 뺀다). 멘션 여부도 함께 본다.
  const bundlePosts = () => lines(logFile).filter(q => !/\/messages\//u.test(q.url)).map(q => JSON.parse(q.body))
    .filter(body => /Claude 계정 창에서 멈춘 역할/u.test(body.content));
  const log = () => lines(path.join(home, NOTIFY_LOG_FILE));
  return {bundlePosts, log};
}

// stuck: 분 → 계정 창에 멈춘 역할들. 자동 선택은 없다(accountCopy 없음 = 사람이 골라야 풀린다).
async function run(stuck, {until, entries = [...starts], holdAlerts = () => []}) {
  let minute = 0;
  const records = [], sent = [];
  const controller = new AbortController();
  await runWatch({signal: controller.signal, intervalMs: 60_000, stallN: 2, stallAfterMs: 300_000, idleMs: 60 * 60_000,
    parents, routes: new Map(), superRole: TOP, now: () => epoch + minute * 60_000, userNotify: true,
    floor: {name: 'fake', list: () => starts.map(s => ({session: s.session, pid: s.panePid})),
      read: session => (stuck(minute).includes(session.slice(6)) ? S.ACCOUNT_A : IDLE), alive: () => true},
    readEntries: () => entries, readCards: () => [], readWorks: () => [],
    resume429: () => {}, sendQueueEnter: () => {}, sendNudge: () => {},
    sendAlert: (role, message) => sent.push({role, message}),
    holdTracker: {beginCycle() {}, endCycle() {}, isHeld: () => false, alerts: () => holdAlerts(minute)},
    record: e => { records.push({...e, minute}); entries.push({...e, t: stamp(minute)}); },
    spawn: () => ({status: 0, stdout: ''}), print: () => {},
    sleep: async () => { if (++minute >= until) controller.abort(); }});
  const bundle = records.filter(e => e.kind === 'alert' && e.id === ACCOUNT_USER_ALERT_ID && !e.resolved);
  return {records, sent, entries, bundle};
}

test('묶음을 보낸 뒤 10분 안에 새 슈퍼감독이 계정 창에 멈추면 디스코드에 새로 올린다', async () => {
  const w = await world();
  const r = await run(minute => (minute < 3 ? [W1] : [W1, SUP]), {until: 8});
  assert.deepEqual(r.bundle.map(e => [e.minute, e.delivered, e.dialogRoles]), [[0, true, [W1]], [3, true, [SUP, W1]]]);
  const posts = w.bundlePosts();
  assert.equal(posts.length, 2);
  assert.match(posts[1].content, /qa-super/u);
  assert.deepEqual(posts.map(p => p.allowed_mentions.users), [['424242424242'], ['424242424242']], '둘 다 울린다');
});

test('같은 역할 집합은 여러 주기·감시기 재시작·줄었다 돌아오기에도 다시 올리지 않는다', async () => {
  const w = await world();
  const first = await run(() => [SUP, SUP2], {until: 8});
  assert.equal(w.bundlePosts().length, 1);
  // 재시작: 같은 원장에서 같은 화면을 이어 본다.
  const again = await run(() => [SUP, SUP2], {until: 5, entries: first.entries});
  assert.deepEqual(again.bundle, []);
  assert.equal(w.bundlePosts().length, 1);
  // 하나가 빠졌다가 10분 안에 돌아오면 감시기는 새로 늘었다고 보지만, 같은 집합의 글이 이미 있어 올리지 않는다(화면 깜빡임 반복 막기).
  const flap = await run(minute => (minute % 2 === 1 ? [SUP] : [SUP, SUP2]), {until: 6, entries: again.entries});
  assert.ok(flap.bundle.length >= 1, '감시기 경로는 실제로 지났다');
  assert.equal(w.bundlePosts().length, 1);
});

test('작업자 계정 창의 역할별 경보와 다른 사용자 경보의 전송 키는 그대로다', async () => {
  const w = await world();
  const held = {id: `notify-held:${TOP}`, kind: '알림밀림', level: 'AMBER', role: TOP, holdCount: 3,
    holdCode: 'KADAN_CHOICE_DIALOG', heldSince: stamp(0)};
  const r = await run(() => [W1], {until: 4, holdAlerts: () => [held]});
  const own = r.records.filter(e => e.kind === 'alert' && e.id.startsWith(`choice-dialog:kadan-${W1}:account:`) && !e.resolved);
  assert.deepEqual(own.map(e => [e.recipient, e.delivered]), [[BOSS, true]]);
  assert.equal(r.sent.filter(m => m.role === BOSS && /계정 창/u.test(m.message)).length, 1);
  const keys = w.log().map(e => e.key).filter(Boolean);
  assert.ok(keys.includes(`alert:${held.id}:AMBER`), keys.join(' '));
  assert.deepEqual(keys.filter(k => k.includes(`kadan-${W1}`)), [], '역할별 경보는 디스코드로 가지 않는다');
});

test('전송 키: 묶음만 역할 구성 지문이 붙고(순서 무관), 다른 경보 키는 id와 등급 그대로다', () => {
  const bundle = roles => ({id: ACCOUNT_USER_ALERT_ID, kind: '선택창', level: 'AMBER', dialogRoles: roles});
  const roles = [W1, SUP];
  const key = alertSendKey(bundle(roles));
  assert.match(key, /^alert:choice-dialog:account:user:AMBER:[0-9a-f]{12}$/u);
  assert.deepEqual(roles, [W1, SUP], '입력 목록은 바꾸지 않는다');
  assert.equal(alertSendKey(bundle([SUP, W1])), key);
  assert.notEqual(alertSendKey(bundle([W1, SUP, SUP2])), key);
  assert.notEqual(alertSendKey(bundle([W1])), key);
  for (const alert of [
    {id: `choice-dialog:kadan-${W1}:account:abc`, kind: '선택창', level: 'AMBER'},
    {id: `notify-held:${TOP}`, kind: '알림밀림', level: 'AMBER'},
    {id: `death:kadan-${W1}`, kind: '죽음', level: 'RED'},
  ]) assert.equal(alertSendKey(alert), `alert:${alert.id}:${alert.level}`);
  const processAlert = {id: 'process:memory', kind: '프로세스', level: 'RED', since: stamp(0)};
  assert.equal(alertSendKey(processAlert), processPostKey(processAlert));
});
