import './helpers/isolated-home.mjs';
import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {stopChild} from './helpers/child-cleanup.mjs';
import {Mailbox, SECRETARY} from '../src/mailbox.mjs';
import {runWatch} from '../src/watch-runner.mjs';
import {ACCOUNT_USER_ALERT_ID} from '../src/watch-choice-dialog.mjs';
import {notifyUser, resetDiscordBlock} from '../src/user-notify.mjs';
import * as S from './fixtures/choice-dialog-screens.mjs';

// 슈퍼 먼저(T1·T2·T4·T6~T10·T16, 감독 카드 exec-edd05caa의 기대값 표). 감시기 한 판을 가짜 시계·가짜 화면으로 돌린다.
// 역할 이름은 가짜다(`kadan-x-…`는 슈퍼 먼저가 걸리는 접두어를 맞춘 것이고, `other-x-…`는 다른 레포 사슬). 디코는 루프백 가짜 웹훅이다.
// 감시기의 superRole은 일부러 다른 레포 슈퍼로 둔다: 운영 값이 그렇고, 슈퍼 먼저는 이 값을 쓰지 않는다.
const helper = new URL('./helpers/fake-webhook.mjs', import.meta.url).pathname;
const live = [];
const saved = {};
const ENV = ['KADAN_NOTIFY', 'KADAN_NOTIFY_ENV_FILE', 'KADAN_HOME'];
afterEach(async () => {
  await Promise.all(live.map(c => stopChild(c)));
  live.length = 0;
  for (const k of ENV) {
    if (!(k in saved)) continue;
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    delete saved[k];
  }
  resetDiscordBlock();
});

const epoch = Date.parse('2026-12-06T04:00:00Z');
const stamp = minute => new Date(epoch + minute * 60_000).toISOString();
const W = 'kadan-x-작업자', BOSS = 'kadan-x-감독', SUP = 'kadan-x-슈퍼감독', OW = 'other-x-작업자', OBOSS = 'other-x-감독';
const parents = new Map([
  [W, BOSS], [BOSS, SUP], [SUP, SECRETARY], [SECRETARY, '@user'], [OW, OBOSS], [OBOSS, '@user'],
]);
const starts = [W, BOSS, SUP, OW, OBOSS].map((role, i) => ({
  kind: 'start', role, session: `kadan-${role}`, panePid: i + 1, harness: 'claude', model: 'm', t: stamp(0),
  ...(role === SUP ? {roleProfile: 'super'} : {}),
}));
const IDLE = '⏺ 결과를 기다립니다.\n\n────────\n❯ \n────────\n  ⏵⏵ bypass permissions on';
const HANDOFF = '슈퍼가 15분 안에 풀지 못해 넘김', GONE = '슈퍼 세션이 없어 넘김';

async function world() {
  resetDiscordBlock();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-super-first-'));
  const home = path.join(dir, 'home'), logFile = path.join(dir, 'requests.jsonl');
  fs.mkdirSync(home);
  const reply = JSON.stringify([{status: 200, body: {id: 'M1', channel_id: 'C1'}}]);
  const child = spawn(process.execPath, [helper, logFile, reply], {stdio: ['ignore', 'pipe', 'inherit']});
  live.push(child);
  const port = await new Promise(resolve => {
    child.stdout.once('data', d => resolve(Number(String(d).match(/PORT (\d+)/)[1])));
  });
  const envFile = path.join(dir, 'secret.env');
  const hook = `http://127.0.0.1:${port}/api/webhooks/111/FAKETOKEN-abc123`;
  fs.writeFileSync(envFile, `DISCORD_WEBHOOK_URL=${hook}\nDISCORD_USER_ID="424242424242"\n`);
  for (const k of ENV) saved[k] = process.env[k];
  process.env.KADAN_NOTIFY = ''; process.env.KADAN_NOTIFY_ENV_FILE = envFile; process.env.KADAN_HOME = home;
  const requests = () => (fs.existsSync(logFile)
    ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
  // kyle에게 새로 올라간 글(고치기 제외)과 고쳐 쓴 글.
  const posts = () => requests().filter(q => !/\/messages\//u.test(q.url)).map(q => JSON.parse(q.body).content);
  const edits = () => requests().filter(q => /\/messages\//u.test(q.url)).map(q => JSON.parse(q.body).content);
  const mailbox = new Mailbox(home, SECRETARY);
  const copies = () => mailbox.list({all: true});
  return {posts, edits, copies, mailbox, entries: [...starts]};
}

// stuck(minute): 그 분에 계정 창에 멈춘 역할들. dead(minute): 그 분에 세션이 없는 역할들. generic(minute): 일반 선택 창에 멈춘 역할들.
async function run(w, opts) {
  const {from = 0, until, hierarchy = null, tree = parents} = opts;
  const {stuck = () => [], dead = () => [], generic = () => [], failSuper = false} = opts;
  let minute = from;
  const records = [], sent = [];
  const controller = new AbortController();
  const alive = m => starts.filter(s => !dead(m).includes(s.role));
  await runWatch({signal: controller.signal, intervalMs: 60_000, stallN: 100, stallAfterMs: 3_600_000,
    idleMs: 600 * 60_000,
    parents: tree, routes: new Map(), superRole: 'other-x-슈퍼감독', now: () => epoch + minute * 60_000, userNotify: true,
    ...(hierarchy ? {loadHierarchy: () => hierarchy(minute), hierarchyPath: '/qa/hierarchy.json'} : {}),
    floor: {name: 'fake', list: () => alive(minute).map(s => ({session: s.session, pid: s.panePid})),
      read: session => {
        const role = session.slice(6);
        if (stuck(minute).includes(role)) return S.ACCOUNT_A;
        if (generic(minute).includes(role)) return S.genericDialog();
        return IDLE;
      }, alive: session => alive(minute).some(s => s.session === session)},
    readEntries: () => w.entries, readCards: () => [], readWorks: () => [],
    resume429: () => {}, sendQueueEnter: () => {}, sendNudge: () => {},
    sendAlert: (role, message) => {
      // failSuper: 슈퍼 창에 글을 넣지 못하는 상황(받는 쪽이 확실히 못 받음).
      if (failSuper && role === SUP) throw Object.assign(new Error('전달 실패(시험)'), {delivery: 'not-sent'});
      sent.push({role, message, minute});
    },
    holdTracker: {beginCycle() {}, endCycle() {}, isHeld: () => false, alerts: () => []},
    record: e => { records.push({...e, minute}); w.entries.push({...e, t: stamp(minute)}); },
    spawn: () => ({status: 0, stdout: ''}), print: () => {},
    sleep: async () => { if (++minute >= until) controller.abort(); }});
  const bundle = records.filter(e => e.kind === 'alert' && e.id === ACCOUNT_USER_ALERT_ID);
  const toSuper = sent.filter(m => m.role === SUP && /계정 창에서 멈춘 역할/u.test(m.message));
  return {records, sent, bundle, toSuper};
}
const bundlePosts = w => w.posts().filter(text => /Claude 계정 창에서 멈춘 역할/u.test(text));

test('T1 계정 창 묶음이 전부 kadan 사슬이고 슈퍼가 살아 있으면 슈퍼에게 1통, kyle·비서 사본 0', async () => {
  const w = await world();
  const r = await run(w, {until: 6, stuck: () => [W, BOSS]});
  assert.equal(r.toSuper.length, 1);
  assert.match(r.toSuper[0].message, new RegExp(`대상: ${W}, ${BOSS}|대상: ${BOSS}, ${W}`, 'u'));
  const rows = r.bundle.filter(e => !e.resolved).map(e => [e.recipient, e.route.basis, e.delivered]);
  assert.deepEqual(rows, [[SUP, 'super-first', true]]);
  assert.deepEqual(bundlePosts(w), []);
  assert.equal(w.copies().length, 0);
});

test('T2 묶음에 다른 레포 역할이나 슈퍼 자신이 섞이면 지금처럼 kyle + 비서 사본', async () => {
  const mixed = await world();
  const a = await run(mixed, {until: 4, stuck: () => [W, OW]});
  assert.deepEqual(a.toSuper, []);
  assert.equal(bundlePosts(mixed).length, 1);
  assert.equal(mixed.copies().length, 1);
  const own = await world();
  const b = await run(own, {until: 4, stuck: () => [W, SUP]});
  assert.deepEqual(b.toSuper, []);
  assert.equal(bundlePosts(own).length, 1);
  assert.equal(own.copies().length, 1);
});

test('T4 슈퍼가 죽었거나 슈퍼 창이 선택창에 멈췄으면 지금처럼 kyle + 비서 사본', async () => {
  const dead = await world();
  const a = await run(dead, {until: 4, stuck: () => [W, BOSS], dead: () => [SUP]});
  assert.deepEqual(a.toSuper, []);
  assert.equal(bundlePosts(dead).length, 1);
  assert.equal(dead.copies().length, 1);
  const stuck = await world();
  const b = await run(stuck, {until: 4, stuck: () => [W, BOSS], generic: () => [SUP]});
  assert.deepEqual(b.toSuper, []);
  assert.equal(bundlePosts(stuck).length, 1);
  assert.equal(stuck.copies().length, 1);
});

test('T7 슈퍼에게 간 경보가 15분 안에 풀리면 넘김 0', async () => {
  const w = await world();
  const r = await run(w, {until: 30, stuck: m => (m < 14 ? [W, BOSS] : [])});
  assert.equal(r.toSuper.length, 1);
  assert.deepEqual(r.records.filter(e => e.route?.basis === 'super-handoff'), []);
  assert.deepEqual(bundlePosts(w), []);
  assert.equal(w.copies().length, 0);
});

test('T8·T9 15분 넘게 남으면 kyle + 비서 사본 1회·본문 한 줄, 더 남아도 추가 0, 풀리면 kyle 글이 ✅ 해결됨', async () => {
  const w = await world();
  const r = await run(w, {until: 40, stuck: m => (m < 30 ? [W, BOSS] : [])});
  assert.equal(r.toSuper.length, 1);
  const posts = bundlePosts(w);
  assert.equal(posts.length, 1, '넘김은 경보 하나의 수명에 한 번');
  assert.ok(posts[0].includes(HANDOFF), posts[0]);
  const handoff = r.records.filter(e => e.route?.basis === 'super-handoff');
  assert.deepEqual(handoff.map(e => [e.minute, e.recipient]), [[15, '@user']]);
  assert.equal(w.copies().length, 1);
  assert.match(w.mailbox.read(w.copies()[0].mailId).body, new RegExp(HANDOFF, 'u'));
  assert.ok(w.edits().some(text => /✅ 해결됨/u.test(text)), w.edits().join('\n'));
});

test('T10 넘기기 전에 슈퍼가 죽으면 다음 주기에 kyle + 비서 사본으로 넘긴다', async () => {
  const w = await world();
  const r = await run(w, {until: 12, stuck: () => [W, BOSS], dead: m => (m >= 5 ? [SUP] : [])});
  const handoff = r.records.filter(e => e.route?.basis === 'super-handoff');
  assert.equal(handoff.length, 1);
  assert.ok(handoff[0].minute >= 5 && handoff[0].minute <= 6, `넘김 시각 ${handoff[0].minute}분`);
  const posts = bundlePosts(w);
  assert.equal(posts.length, 1);
  assert.ok(posts[0].includes(GONE) && !posts[0].includes(HANDOFF), posts[0]);
  assert.equal(w.copies().length, 1);
});

test('T16 재시작: 넘김 전이면 원장의 첫 전달 시각으로 15분을 이어 세고, 넘김 뒤면 다시 넘기지 않는다', async () => {
  const w = await world();
  const first = await run(w, {until: 10, stuck: () => [W, BOSS]});
  assert.equal(first.toSuper.length, 1);
  // 재시작: 같은 원장·같은 화면. 새로 센다면 25분째에 넘기지만, 이어받으면 15분째다.
  const second = await run(w, {from: 10, until: 18, stuck: () => [W, BOSS]});
  assert.deepEqual(second.toSuper, [], '복원했으니 슈퍼에게 다시 보내지 않는다');
  assert.deepEqual(second.records.filter(e => e.route?.basis === 'super-handoff').map(e => e.minute), [15]);
  assert.equal(bundlePosts(w).length, 1);
  // 넘김 뒤 재시작: 더 이어져도 추가 0.
  const third = await run(w, {from: 18, until: 40, stuck: () => [W, BOSS]});
  assert.deepEqual(third.records.filter(e => e.route?.basis === 'super-handoff'), []);
  assert.equal(bundlePosts(w).length, 1);
  assert.equal(w.copies().length, 1);
});

// 관계표를 못 읽는 주기: 0~2분은 정상, 3분부터 읽기 실패.
const unreadable = tree => minute => {
  if (minute >= 3) throw new Error('관계표 읽기 실패(시험)');
  return {path: '/qa/hierarchy.json', hash: 'h1', parents: tree};
};

test('T6 관계표를 못 읽으면 직전에 읽은 표에서 kadan 슈퍼가 하나일 때 슈퍼에게, 아니면 kyle + 사본', async () => {
  const ok = await world();
  const a = await run(ok, {until: 6, hierarchy: unreadable(parents)});
  assert.equal(a.sent.filter(m => m.role === SUP && /관계표 읽기 실패/u.test(m.message)).length, 1);
  assert.deepEqual(ok.posts().filter(text => /관계표 읽기 실패/u.test(text)), []);
  assert.equal(ok.copies().length, 0);
  // 슈퍼가 죽었으면 kyle + 사본.
  const dead = await world();
  const b = await run(dead, {until: 6, dead: () => [SUP], hierarchy: unreadable(parents)});
  assert.equal(b.sent.filter(m => /관계표 읽기 실패/u.test(m.message)).length, 0);
  assert.equal(dead.posts().filter(text => /관계표 읽기 실패/u.test(text)).length, 1);
  assert.equal(dead.copies().length, 1);
  // 후보가 둘이면 고르지 않는다.
  const two = new Map([...parents, ['kadan-y-슈퍼감독', SECRETARY]]);
  const many = await world();
  const c = await run(many, {until: 6, tree: two, hierarchy: unreadable(two)});
  assert.equal(c.sent.filter(m => /관계표 읽기 실패/u.test(m.message)).length, 0);
  assert.equal(many.posts().filter(text => /관계표 읽기 실패/u.test(text)).length, 1);
});

test('T12 슈퍼 먼저 전달이 확실히 실패하면 비서를 거치지 않고 kyle + 비서 사본으로 올리고, 슈퍼로 되돌리지 않는다', async () => {
  const w = await world();
  // 작업자 하나만 멈춘다: 감독 창은 살아 있어 역할별 경보는 감독에게 가고, 묶음만 슈퍼로 가려다 실패한다.
  const r = await run(w, {until: 20, stuck: () => [W], failSuper: true});
  assert.deepEqual(r.toSuper, []);
  const failures = w.posts().filter(text => /전달실패/u.test(text));
  assert.equal(failures.length, 1, w.posts().join('\n---\n'));
  assert.equal(w.copies().length, 1);
  assert.deepEqual(r.records.filter(e => e.route?.basis === 'super-handoff'), [], '슈퍼에게 간 것이 아니라 15분 넘김도 없다');
  assert.equal(w.posts().length, 1, '그 뒤 더 올리지 않는다');
});

test('슈퍼에게 가 있던 경보가 다른 길로 kyle에게 이미 갔으면 15분에 두 번째 글을 내지 않는다', async () => {
  const w = await world();
  // 0~2분: 전부 kadan 사슬이라 슈퍼에게. 3분부터 다른 레포 역할이 묶음에 섞여 같은 경보가 kyle에게 간다.
  const r = await run(w, {until: 25, stuck: m => (m < 3 ? [W, BOSS] : [W, BOSS, OW])});
  assert.equal(r.toSuper.length, 1);
  assert.equal(bundlePosts(w).length, 1, '섞인 묶음의 글 한 통뿐');
  assert.ok(!bundlePosts(w)[0].includes(HANDOFF));
  assert.deepEqual(r.records.filter(e => e.route?.basis === 'super-handoff'), []);
});

test('T14 비서 사본: 프로세스·자원·놀고 있음은 kyle 알림 그대로 사본 0, 그 밖의 경보는 사본 1(실제 notifyUser 길)', async () => {
  const w = await world();
  const fake = () => ({status: 0, stdout: ''});
  const send = (alertKind, key, extra = {}) => notifyUser(`[감시sh] ${alertKind}`, fake,
    {kind: 'alert', alertKind, level: 'RED', ring: true, key, home: process.env.KADAN_HOME, ...extra});
  for (const kind of ['프로세스', '자원', '기기메모리', '놀고 있음']) send(kind, `alert:${kind}:1`);
  assert.equal(w.posts().length, 4, 'kyle 알림은 그대로 나간다');
  assert.equal(w.copies().length, 0);
  send('훅신뢰', 'alert:stop-hook:1');
  send('선택창', 'alert:choice:1', {targetRoles: [W]});
  assert.equal(w.posts().length, 6);
  assert.equal(w.copies().length, 2);
});
