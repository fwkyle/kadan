import './helpers/isolated-home.mjs';
import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {stopChild} from './helpers/child-cleanup.mjs';
import {Mailbox, SECRETARY} from '../src/mailbox.mjs';
import {runWatch} from '../src/watch-runner.mjs';
import {ACCOUNT_USER_ALERT_ID} from '../src/watch-choice-dialog.mjs';
import {notifyUser, resetDiscordBlock} from '../src/user-notify.mjs';
import * as S from './fixtures/choice-dialog-screens.mjs';
import {SECRETARY_COPY_NOTE} from '../src/secretary-copy.mjs';

// 슈퍼 먼저(T1·T2·T4·T6~T10·T16, 감독 카드 exec-edd05caa의 기대값 표). 감시기 한 판을 가짜 시계·가짜 화면으로 돌린다.
// 역할 이름은 가짜다(`kadan-x-…`는 슈퍼 먼저가 걸리는 접두어를 맞춘 것이고, `other-x-…`는 다른 레포 사슬). 디코는 루프백 가짜 웹훅이다.
// 감시기의 superRole은 일부러 다른 레포 슈퍼로 둔다: 운영 값이 그렇고, 슈퍼 먼저는 이 값을 쓰지 않는다.
const helper = fileURLToPath(new URL('./helpers/fake-webhook.mjs', import.meta.url));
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

// replies: 웹훅 답을 순서대로 직접 줄 때(거절 등). 없으면 messageIds가 모두 성공이다.
async function world({discord = true, messageIds = ['M1'], replies = null} = {}) {
  resetDiscordBlock();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-super-first-'));
  const home = path.join(dir, 'home'), logFile = path.join(dir, 'requests.jsonl');
  fs.mkdirSync(home);
  const reply = JSON.stringify(replies ?? messageIds.map(id => ({status: 200, body: {id, channel_id: 'C1'}})));
  const child = spawn(process.execPath, [helper, logFile, reply], {stdio: ['ignore', 'pipe', 'inherit']});
  live.push(child);
  const port = await new Promise(resolve => {
    child.stdout.once('data', d => resolve(Number(String(d).match(/PORT (\d+)/)[1])));
  });
  const envFile = path.join(dir, 'secret.env');
  const hook = `http://127.0.0.1:${port}/api/webhooks/111/FAKETOKEN-abc123`;
  fs.writeFileSync(envFile, `DISCORD_WEBHOOK_URL=${hook}\nDISCORD_USER_ID="424242424242"\n`);
  for (const k of ENV) saved[k] = process.env[k];
  process.env.KADAN_NOTIFY = ''; process.env.KADAN_HOME = home;
  // discord=false: 디코 설정이 없어 맥 시스템 알림(osascript 가짜)으로만 간다.
  process.env.KADAN_NOTIFY_ENV_FILE = discord ? envFile : path.join(dir, 'missing.env');
  const requests = () => (fs.existsSync(logFile)
    ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
  // kyle에게 새로 올라간 글(고치기 제외)과 고쳐 쓴 글.
  const posts = () => requests().filter(q => !/\/messages\//u.test(q.url)).map(q => JSON.parse(q.body).content);
  const edits = () => requests().filter(q => /\/messages\//u.test(q.url)).map(q => JSON.parse(q.body).content);
  const mailbox = new Mailbox(home, SECRETARY);
  const copies = () => mailbox.list({all: true});
  const editedIds = () => requests().filter(q => /\/messages\//u.test(q.url)).map(q => q.url.split('/').at(-1));
  return {posts, edits, editedIds, copies, mailbox, entries: [...starts], attempts: [], system: [], copyAt: {}, home};
}

// stuck(minute): 그 분에 계정 창에 멈춘 역할들. dead(minute): 그 분에 세션이 없는 역할들. generic(minute): 일반 선택 창에 멈춘 역할들.
// failSuper: 슈퍼 창에 글을 못 넣음(true거나 분을 받는 함수). receiptFail: 슈퍼 창에는 들어갔고 영수증만 실패. preSendThrow: 전송 전 검사가 던짐.
// ledgerFail(minute): 그 분에 원장을 못 읽음. osFails(minute, message): 맥 알림 실패. stampOffset(row): 원장 시각이 순회 시각보다 늦게 찍힘(ms).
// failRecord(row): 그 행의 원장 쓰기 실패. beforeMinute(분): 그 분 순회 직전 훅(사본 저장소 막기 등). w.copyAt[분]: 그 분 끝의 사본 수.
async function run(w, opts) {
  const {from = 0, until, hierarchy = null, tree = parents} = opts;
  const {stuck = () => [], dead = () => [], generic = () => [], failSuper = false, receiptFail = false} = opts;
  const {preSendThrow = () => false, ledgerFail = () => false, osFails = () => false} = opts;
  const {stampOffset = () => 0, failRecord = () => false, beforeMinute = () => {}} = opts;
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
    readEntries: () => {
      if (ledgerFail(minute)) throw new Error('원장 읽기 실패(시험)');
      return w.entries;
    },
    readCards: () => [], readWorks: () => [],
    resume429: () => {}, sendQueueEnter: () => {}, sendNudge: () => {},
    sendAlert: (role, message) => {
      // failSuper: 슈퍼 창에 글을 넣지 못하는 상황(받는 쪽이 확실히 못 받음).
      if (role === SUP && preSendThrow(minute)) throw new Error('전송 전 원장 조회 실패(시험)');
      if (role === SUP && (typeof failSuper === 'function' ? failSuper(minute, message) : failSuper)) {
        throw Object.assign(new Error('전달 실패(시험)'), {delivery: 'not-sent'});
      }
      sent.push({role, message, minute});
      if (role === SUP && receiptFail) throw Object.assign(new Error('영수증 실패(시험)'), {delivery: 'sent'});
    },
    holdTracker: {beginCycle() {}, endCycle() {}, isHeld: () => false, alerts: () => []},
    record: e => {
      if (failRecord(e)) throw new Error('원장 쓰기 실패(시험)');
      records.push({...e, minute});
      w.entries.push({...e, t: new Date(Date.parse(stamp(minute)) + stampOffset(e)).toISOString()});
    },
    spawn: (bin, args) => {
      if (bin === 'osascript') {
        const message = args.join(' ');
        w.attempts.push({minute, message});
        if (osFails(minute, message)) return {status: 1, stdout: ''};
        w.system.push({minute, message});
      }
      return {status: 0, stdout: ''};
    },
    print: () => {},
    sleep: async () => {
      // 사본 저장소를 막아 둔 분에는 읽을 수 없어 앞 분의 값을 이어 쓴다.
      try { w.copyAt[minute] = w.copies().length; } catch { w.copyAt[minute] = w.copyAt[minute - 1] ?? 0; }
      if (++minute >= until) controller.abort();
      beforeMinute(minute);
    }});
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
  // 넘김 글도 kyle 경보 사본과 같은 길이라 비서 응급처치 경계가 붙는다.
  assert.ok(w.mailbox.read(w.copies()[0].mailId).body.endsWith(SECRETARY_COPY_NOTE));
  assert.ok(w.edits().some(text => /✅ 해결됨/u.test(text)), w.edits().join('\n'));
});

test('T10 넘기기 전에 슈퍼가 죽으면 다음 주기에 kyle + 비서 사본으로 넘긴다', async () => {
  const w = await world();
  const r = await run(w, {until: 12, stuck: () => [W, BOSS], dead: m => (m >= 5 ? [SUP] : [])});
  const handoff = r.records.filter(e => e.route?.basis === 'super-gone');
  assert.equal(handoff.length, 1);
  assert.deepEqual(r.records.filter(e => e.route?.basis === 'super-handoff'), [], '15분 경과로 적히지 않는다');
  assert.ok(handoff[0].minute >= 5 && handoff[0].minute <= 6, `넘김 시각 ${handoff[0].minute}분`);
  const posts = bundlePosts(w);
  assert.equal(posts.length, 1);
  assert.ok(posts[0].includes(GONE) && !posts[0].includes(HANDOFF), posts[0]);
  assert.equal(w.copies().length, 1);
  assert.ok(w.mailbox.read(w.copies()[0].mailId).body.endsWith(SECRETARY_COPY_NOTE));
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

test('T14 비서 사본: 프로세스·자원·기기 메모리·최상위 놀고 있음은 kyle 알림 그대로 사본 0, 그 밖은 사본 1(실제 notifyUser 길)', async () => {
  const w = await world();
  const fake = () => ({status: 0, stdout: ''});
  const send = (alertKind, key, extra = {}) => notifyUser(`[감시sh] ${alertKind}`, fake,
    {kind: 'alert', alertKind, level: 'RED', ring: true, key, home: process.env.KADAN_HOME, ...extra});
  for (const kind of ['프로세스', '자원', '기기메모리']) send(kind, `alert:${kind}:1`);
  send('놀고 있음', 'alert:idle:top', {targetRoles: [SUP], topSupervisor: true});
  assert.equal(w.posts().length, 4, 'kyle 알림은 그대로 나간다');
  assert.equal(w.copies().length, 0);
  send('훅신뢰', 'alert:stop-hook:1');
  send('선택창', 'alert:choice:1', {targetRoles: [W]});
  send('놀고 있음', 'alert:idle:general', {targetRoles: [BOSS]});
  assert.equal(w.posts().length, 7);
  assert.equal(w.copies().length, 3);
});

// ---- 1라운드 수정(감독 카드 exec-801541a8): 검수 둘이 재현한 넘김 누락·중복·지연, 해결 표시, 사본 범위 ----
const handoffRows = r => r.records.filter(e => e.route?.basis === 'super-handoff' || e.route?.basis === 'super-gone');
const hierPosts = w => w.posts().filter(text => /관계표 읽기 실패/u.test(text));

test('R1 슈퍼 화면에 들어간 뒤 영수증만 실패해도 전달로 보고 15분에 kyle + 사본 1회, 재시작해도 이어 센다', async () => {
  const w = await world();
  const first = await run(w, {until: 10, stuck: () => [W, BOSS], receiptFail: true});
  assert.equal(first.toSuper.length, 1);
  const rows = first.bundle.filter(e => !e.resolved).map(e => [e.recipient, e.route.basis, e.delivered]);
  assert.deepEqual(rows, [[SUP, 'super-first', true]], '영수증 실패도 전달 행으로 남긴다(재시작 복원 재료)');
  assert.deepEqual(bundlePosts(w), []);
  // 재시작: 원장의 첫 전달 시각으로 15분을 이어 센다.
  const second = await run(w, {from: 10, until: 22, stuck: () => [W, BOSS], receiptFail: true});
  assert.deepEqual(handoffRows(second).map(e => [e.minute, e.recipient]), [[15, '@user']]);
  assert.equal(bundlePosts(w).length, 1);
  assert.ok(bundlePosts(w)[0].includes(HANDOFF));
  assert.equal(w.copies().length, 1);
});

test('R2 관계표·원장이 같은 주기에 실패하고 다음 주기에 원장만 회복해도 경보가 사라지지 않는다', async () => {
  const w = await world();
  // 3분: 관계표와 원장 둘 다 못 읽음 + 슈퍼 쪽 전송 전 검사가 던진다. 4분부터 원장 회복.
  const r = await run(w, {until: 25, hierarchy: unreadable(parents), ledgerFail: m => m === 3,
    preSendThrow: m => m === 3});
  const toSuper = r.sent.filter(m => m.role === SUP && /관계표 읽기 실패/u.test(m.message)).length;
  const toKyle = w.posts().filter(text => /전달실패/u.test(text) || /관계표 읽기 실패/u.test(text)).length;
  assert.equal(toSuper + toKyle, 1, `슈퍼 ${toSuper}통 · kyle ${toKyle}통`);
  assert.equal(w.copies().length, toKyle);
});

test('R2b 슈퍼 먼저 전송이 전송 전에 던지면 kyle + 비서 사본으로 올리고 15분 넘김은 더 없다', async () => {
  const w = await world();
  const r = await run(w, {until: 25, stuck: () => [W, BOSS], preSendThrow: () => true});
  assert.deepEqual(r.toSuper, []);
  assert.equal(w.posts().filter(text => /전달실패/u.test(text)).length, 1);
  assert.equal(w.copies().length, 1);
  assert.deepEqual(handoffRows(r), []);
});

test('R3 15분 시점에 원장을 못 읽어도 관찰한 경보는 제때 넘기고, 이월한 경보는 넘기지 않는다', async () => {
  // 관계표 못 읽음 경보: 3분에 슈퍼에게, 원장은 17~21분 실패. 관계표 경보는 매 주기 관찰되므로 18분에 넘긴다.
  const w = await world();
  const r = await run(w, {until: 24, hierarchy: unreadable(parents), ledgerFail: m => m >= 17 && m <= 21});
  assert.deepEqual(handoffRows(r).map(e => [e.minute, e.recipient]), [[18, '@user']]);
  assert.equal(hierPosts(w).length, 1);
  assert.ok(hierPosts(w)[0].includes(HANDOFF));
  assert.equal(w.copies().length, 1);
  // 계정 창 묶음은 원장을 못 읽는 동안 이월한 것이라 관찰이 아니다: 그동안은 넘기지 않고 읽히는 첫 주기에 넘긴다.
  const carried = await world();
  const c = await run(carried, {until: 24, stuck: () => [W, BOSS], ledgerFail: m => m >= 14 && m <= 17});
  assert.deepEqual(handoffRows(c).map(e => [e.minute, e.recipient]), [[18, '@user']]);
  assert.equal(bundlePosts(carried).length, 1);
});

test('R4 슈퍼 재전송이 실패해 kyle에게 이미 올렸으면 15분 넘김은 0, kyle 글·사본은 1개', async () => {
  const w = await world();
  // 0분 묶음 [W]가 슈퍼에게 간다. 3분에 [W, BOSS]로 커져 다시 슈퍼에게 보내려는데 실패해 kyle에게 상신한다.
  const r = await run(w, {until: 25, stuck: m => (m < 3 ? [W] : [W, BOSS]),
    failSuper: (m, message) => m >= 3 && /계정 창에서 멈춘 역할/u.test(message)});
  assert.equal(r.toSuper.length, 1, '첫 전달 하나');
  assert.equal(w.posts().length, 1, w.posts().join('\n---\n'));
  assert.equal(w.copies().length, 1);
  assert.deepEqual(handoffRows(r), []);
  // 재시작해도 원장 행의 상신 표시로 15분 넘김을 다시 하지 않는다.
  const second = await run(w, {from: 25, until: 45, stuck: () => [W, BOSS],
    failSuper: (m, message) => /계정 창에서 멈춘 역할/u.test(message)});
  assert.deepEqual(handoffRows(second), []);
  assert.equal(w.posts().length, 1);
  assert.equal(w.copies().length, 1);
});

test('R5 사고 1이 풀린 뒤 10분 안에 같은 구성의 사고 2가 열려 슈퍼가 다시 없어져도 사고마다 kyle 글 1개, 원장과 글 수가 같다', async () => {
  const w = await world();
  const incident = m => (m < 4 || (m >= 6 && m < 12) ? [W, BOSS] : []);
  const r = await run(w, {until: 14, stuck: incident, dead: m => ([2, 3, 8, 9].includes(m) ? [SUP] : [])});
  const rows = handoffRows(r);
  assert.equal(rows.length, 2, JSON.stringify(rows.map(e => [e.minute, e.route.basis])));
  assert.equal(bundlePosts(w).length, 2, w.posts().join('\n---\n'));
  assert.equal(w.copies().length, 2);
  assert.equal(rows.length, bundlePosts(w).length, '원장 넘김 행과 실제 글 수가 같다');
});

test('R6 넘김 뒤 감시기를 재시작해도 경보가 풀리면 kyle 글이 해결됨으로 고쳐진다', async () => {
  const w = await world();
  const first = await run(w, {until: 17, stuck: () => [W, BOSS]});
  assert.equal(handoffRows(first).length, 1);
  assert.ok(handoffRows(first)[0].route.post.startsWith(`alert:${ACCOUNT_USER_ALERT_ID}:handoff:`));
  assert.deepEqual(w.edits(), []);
  // 재시작(메모리의 글 연결이 없다) 뒤 20분에 풀린다.
  const second = await run(w, {from: 17, until: 24, stuck: m => (m < 20 ? [W, BOSS] : [])});
  assert.deepEqual(handoffRows(second), [], '재시작 뒤 다시 넘기지 않는다');
  assert.ok(w.edits().some(text => /✅ 해결됨/u.test(text)), w.edits().join('\n'));
  assert.equal(bundlePosts(w).length, 1);
});

// 놀고 있음 2단(상위로 올리는 단)이 kyle까지 가는 두 모양. 일반 감독은 상위가 죽어 건너뛰어 kyle까지 가고, 최상위 감독은 상위가 kyle이다.
async function runIdle(w, {tree, worker, list}) {
  const epochIdle = Date.parse('2026-09-09T00:00:00Z');
  let minute = 0;
  const controller = new AbortController();
  const at = m => new Date(epochIdle + m * 60_000).toISOString();
  const entries = list.map((r, i) => ({kind: 'start', role: r, session: `kadan-${r}`, panePid: i + 1, t: at(0)}));
  entries.push({kind: 'send', role: worker, taskId: 't1', t: at(0)});
  entries.push({kind: 'plan', board: 'p', taskId: 't1', t: at(0)});
  const card = {id: 't1', key: 'repo/t1', role: worker, board: 'p', status: 'assigned', activity: 'running',
    workType: 'execution'};
  await runWatch({signal: controller.signal, intervalMs: 60_000, stallN: 2, stallAfterMs: 300_000, idleMs: 15 * 60_000,
    parents: tree, routes: new Map(), superRole: 'p-슈퍼감독', now: () => epochIdle + minute * 60_000,
    floor: {list: () => list.map((r, i) => ({session: `kadan-${r}`, pid: i + 1})), read: () => 'frozen screen',
      alive: session => list.includes(session.slice(6))},
    readEntries: () => entries, readCards: () => [card], readWorks: () => [], readDecisions: () => [],
    sendAlert: () => {}, sendNudge: () => {}, record: e => entries.push({...e, t: at(minute)}),
    print: () => {}, spawn: () => ({status: 0, stdout: ''}),
    sleep: async () => { if (++minute >= 40) controller.abort(); }});
}

test('R7 상위 부재로 kyle까지 간 일반 감독의 놀고 있음은 사본 1, 최상위 감독의 놀고 있음은 사본 0', async () => {
  const w = await world();
  const idlePosts = () => w.posts().filter(text => /놀고 있음/u.test(text));
  // 일반 감독 p-감독: 상위 p-슈퍼감독의 세션이 없어 건너뛰고 kyle까지 간다. 관계표 상위가 비서·@user가 아니므로 사본이 있다.
  const general = new Map([['p-작업자', 'p-감독'], ['p-감독', 'p-슈퍼감독'], ['p-슈퍼감독', '@user']]);
  await runIdle(w, {tree: general, worker: 'p-작업자', list: ['p-작업자', 'p-감독']});
  assert.equal(idlePosts().length, 1, w.posts().join('\n---\n'));
  const generalCopies = w.copies().filter(c => /놀고 있음/u.test(w.mailbox.read(c.mailId).body));
  assert.equal(generalCopies.length, 1);
  // 최상위 감독 p-감독: 관계표 상위가 @user. kyle 알림은 그대로 나가고 사본만 없다.
  const top = new Map([['q-작업자', 'q-감독'], ['q-감독', '@user']]);
  await runIdle(w, {tree: top, worker: 'q-작업자', list: ['q-작업자', 'q-감독']});
  assert.equal(idlePosts().length, 2, 'kyle 알림은 그대로');
  const copies = w.copies().filter(c => /놀고 있음/u.test(w.mailbox.read(c.mailId).body));
  assert.equal(copies.length, 1, '최상위 감독의 놀고 있음은 사본이 늘지 않는다');
});

// ---- 2라운드 수정(감독 카드 exec-e8b14aa1): 3중 실패 유실, 묶음이 커진 뒤 해결 표시, 넘김 키 시각 ----
const hierSystem = w => w.system.filter(item => item.message.includes('관계표 읽기 실패'));
const hierTries = w => w.attempts.filter(item => item.message.includes('관계표 읽기 실패')).map(item => item.minute);
const hierMessage = m => m.includes('관계표 읽기 실패');

test('Q1 관계표·원장 동시 실패에 슈퍼 전송 전 검사와 kyle 대체 알림까지 실패해도 회복 주기에 kyle + 사본 정확히 1통', async () => {
  const w = await world({discord: false});
  const r = await run(w, {until: 25, hierarchy: unreadable(parents), ledgerFail: m => m === 3,
    preSendThrow: m => m === 3, osFails: (m, message) => m === 3 && hierMessage(message)});
  assert.deepEqual(hierTries(w), [3, 4], '3분 실패, 회복한 4분에 다시 보내고 더 시도하지 않는다');
  assert.equal(hierSystem(w).length, 1);
  assert.equal(r.sent.filter(m => m.role === SUP && hierMessage(m.message)).length, 0);
  assert.equal(w.copies().length, 1);
  // 사본은 kyle 알림이 실제로 나간 회복 주기(4분)에 생긴다: 실패 주기(3분)엔 0.
  assert.equal(w.copyAt[3], 0, '실패한 주기에는 사본 없음');
  assert.equal(w.copyAt[4], 1, '회복 주기에 사본 1');
  assert.deepEqual(hierSystem(w).map(item => item.minute), [4]);
});

test('Q5 Q1 + 실패 주기에 사본 저장소도 막혀 있어도 회복 주기에 kyle 1·사본 1, 최종 사본 1', async () => {
  const w = await world({discord: false});
  const mail = path.join(w.home, 'mail');
  const aside = `${mail}.aside`;
  const r = await run(w, {until: 25, hierarchy: unreadable(parents), ledgerFail: m => m === 3,
    preSendThrow: m => m === 3, osFails: (m, message) => m === 3 && hierMessage(message),
    beforeMinute: m => {
      // 3분 동안만 우편 폴더 자리를 파일로 막는다(사본 저장 실패 주입).
      if (m === 3) {
        fs.mkdirSync(mail, {recursive: true});
        fs.renameSync(mail, aside);
        fs.writeFileSync(mail, 'blocked');
      }
      if (m === 4) { fs.unlinkSync(mail); fs.renameSync(aside, mail); }
    }});
  assert.deepEqual(hierSystem(w).map(item => item.minute), [4]);
  assert.equal(w.copyAt[3], 0);
  assert.equal(w.copyAt[4], 1);
  assert.equal(w.copies().length, 1);
  assert.equal(r.sent.filter(m => m.role === SUP && hierMessage(m.message)).length, 0);
});

test('Q1b 대체 알림은 처음 1번과 재시도 2번까지만 보내고, 실패하는 동안 원장 기록은 늘지 않는다(KDN-TODO-728)', async () => {
  const w = await world({discord: false});
  const failing = until => ({until: 12, hierarchy: unreadable(parents), ledgerFail: m => m === 3,
    preSendThrow: m => m === 3, osFails: (m, message) => m >= 3 && m < until && hierMessage(message)});
  const r = await run(w, failing(5));
  assert.deepEqual(hierTries(w), [3, 4, 5], '세 번째 시도에 나간다');
  assert.equal(hierSystem(w).length, 1);
  assert.equal(w.copies().length, 1);
  const rowsOf = out => out.records
    .filter(e => e.id?.startsWith('delivery-failed:') || e.id === 'hierarchy:unreadable');
  // 첫 주기의 실패 기록(상신 행·원 경보 행)과 성공 때의 두 행뿐이다: 실패가 이어진 주기에는 기록이 늘지 않는다.
  assert.deepEqual(rowsOf(r).map(e => e.minute), [3, 3, 5, 5]);
  const never = await world({discord: false});
  const lost = await run(never, failing(99));
  assert.deepEqual(hierTries(never), [3, 4, 5], '네 번째는 보내지 않는다');
  assert.deepEqual(rowsOf(lost).map(e => e.minute), [3, 3]);
});

// 슈퍼 먼저가 아니라 처음부터 kyle에게 가는 경보(관계표에 kadan- 슈퍼가 없음)도 원장을 못 읽는 동안에는 다시 보낸다.
test('Q1c 원장을 못 읽는 동안 kyle에게 바로 간 경보도 실패하면 3번까지 다시 보내고, 비서 사본은 끝내 못 나가도 1통이다', async () => {
  const tree = new Map([[OW, OBOSS], [OBOSS, '@user']]);
  const down = (from, until) => ({until: 14, tree, hierarchy: m => {
    if (m >= from) throw new Error('관계표 깨짐(시험)');
    return {parents: tree, hash: 'h', path: '/qa/hierarchy.json'};
  }, osFails: (m, message) => m < until && hierMessage(message)});
  const w = await world({discord: false});
  const r = await run(w, {...down(3, 5), ledgerFail: m => m >= 3 && m < 8});
  assert.deepEqual([hierTries(w), hierSystem(w).map(item => item.minute), w.copies().length], [[3, 4, 5], [5], 1]);
  const rows = r.records.filter(e => e.id === 'hierarchy:unreadable');
  assert.deepEqual(rows.map(e => [e.minute, e.recipient, e.delivered]), [[3, '@user', false], [5, '@user', true]]);
  assert.deepEqual(Object.keys(rows[0]).sort(), Object.keys(rows[1]).sort(), '원장 줄 모양은 같다');
  const never = await world({discord: false});
  await run(never, {...down(3, 99), ledgerFail: m => m >= 3 && m < 8});
  assert.deepEqual([hierTries(never), never.copies().length], [[3, 4, 5], 1]);
  // 원장이 읽히는 순회의 실패는 예전 그대로 한 번뿐이다(재시도를 넓히지 않는다).
  const readable = await world({discord: false});
  await run(readable, down(3, 99));
  assert.deepEqual(hierTries(readable), [3]);
});

const cohort = (w, ids) => ids.every(id => w.editedIds().includes(id));

test('Q2 넘김 글 M1 뒤 묶음 역할이 늘어 새 글 M2가 올라가도 해소 때 M1·M2 둘 다 해결됨으로 고쳐진다(재시작 없음)', async () => {
  const w = await world({messageIds: ['M1', 'M2', 'M3']});
  const r = await run(w, {until: 28, stuck: m => (m < 18 ? [W] : m < 23 ? [W, BOSS] : [])});
  assert.deepEqual(handoffRows(r).map(e => e.minute), [15]);
  assert.equal(bundlePosts(w).length, 2, w.posts().join('\n---\n'));
  assert.ok(cohort(w, ['M1', 'M2']), `고친 글: ${w.editedIds()}`);
  assert.equal(w.editedIds().filter(id => id === 'M1').length, 1, '같은 글은 한 번만');
});

test('Q2b 같은 경우를 재시작을 끼워도 M1·M2 둘 다 고쳐진다', async () => {
  const w = await world({messageIds: ['M1', 'M2', 'M3']});
  const first = await run(w, {until: 18, stuck: () => [W]});
  assert.deepEqual(handoffRows(first).map(e => e.minute), [15]);
  const second = await run(w, {from: 18, until: 28, stuck: m => (m < 23 ? [W, BOSS] : [])});
  assert.deepEqual(handoffRows(second), []);
  assert.equal(bundlePosts(w).length, 2);
  assert.ok(cohort(w, ['M1', 'M2']), `고친 글: ${w.editedIds()}`);
});

test('Q3 첫 슈퍼 경보 행 시각이 순회 시작보다 늦게 저장되고 넘김 행 저장만 실패해도 재시작 뒤 글·사본 각 1개', async () => {
  const w = await world();
  const keys = [];
  await run(w, {until: 18, stuck: () => [W],
    stampOffset: row => (row.id === ACCOUNT_USER_ALERT_ID && row.route?.basis === 'super-first' ? 250 : 0),
    failRecord: row => {
      if (row.route?.basis !== 'super-handoff') return false;
      keys.push(row.route.post);
      return true;
    }});
  assert.equal(bundlePosts(w).length, 1);
  assert.equal(w.copies().length, 1);
  const r = await run(w, {from: 18, until: 24, stuck: () => [W]});
  assert.equal(bundlePosts(w).length, 1, '같은 사고는 재시작 뒤에도 중복 키로 막힌다');
  assert.equal(w.copies().length, 1);
  assert.deepEqual(r.bundle.filter(row => row.route?.basis === 'super-handoff'), [],
    '새 글이 나가지 않았으니 넘김 행을 쓰지 않는다');
  assert.equal(keys.length, 1);
});

test('Q2c 묶음이 두 번 커져 글이 셋이 되어도 해소 때 M1·M2·M3 모두 고쳐진다', async () => {
  const w = await world({messageIds: ['M1', 'M2', 'M3', 'M4']});
  const stuck = m => (m < 18 ? [W] : m < 21 ? [W, BOSS] : m < 24 ? [W, BOSS, SUP] : []);
  await run(w, {until: 30, stuck});
  const posted = bundlePosts(w).length;
  assert.equal(posted, 3, w.posts().join('\n---\n'));
  assert.ok(cohort(w, ['M1', 'M2', 'M3']), `고친 글: ${w.editedIds()}`);
});

const kyleBundle = w => w.system.filter(item => /Claude 계정 창에서 멈춘 역할/u.test(item.message));
const bundleMessage = message => /계정 창에서 멈춘 역할/u.test(message);

// 0분 슈퍼 전달 → grow분에 묶음이 커져 슈퍼 재전송 실패 → 첫 kyle 대체(전달실패 문구)만 실패. 15분에는 넘김도 도착한다.
async function overlap(growAt, until = 30) {
  const w = await world({discord: false});
  let failed = false;
  const r = await run(w, {until, stuck: m => (m < growAt ? [W] : [W, BOSS]),
    failSuper: (m, message) => m >= growAt && bundleMessage(message),
    osFails: (m, message) => {
      if (failed || m < growAt || !bundleMessage(message) || !message.includes('전달실패')) return false;
      failed = true;
      return true;
    }});
  return {w, r};
}

test('Q6 대체 재시도가 걸린 채 15분 넘김이 같은 주기에 성공해도 경보 수명당 kyle 1·사본 1, 그 뒤 추가 0', async () => {
  const {w, r} = await overlap(15);
  assert.equal(kyleBundle(w).length, 1, JSON.stringify(kyleBundle(w).map(x => [x.minute, x.message.slice(0, 60)])));
  assert.deepEqual(handoffRows(r).map(e => e.minute), [15]);
  assert.equal(w.copies().length, 1);
  assert.equal(w.copyAt[15], 1);
  assert.equal(w.copyAt[29], 1);
});

test('Q6b 대체 재시도가 15분 전에 성공하면 넘김은 0, kyle 1·사본 1이고 그 뒤 추가 0', async () => {
  const {w, r} = await overlap(12);
  assert.deepEqual(kyleBundle(w).map(x => x.minute), [13]);
  assert.deepEqual(handoffRows(r), []);
  assert.equal(w.copies().length, 1);
  assert.equal(w.copyAt[12], 0, '실패한 12분에는 사본 없음');
  assert.equal(w.copyAt[13], 1);
  assert.equal(w.copyAt[29], 1);
});

// ---- 12-26 F08: '전달실패'로 kyle에게 올린 묶음은 역할이 늘어도 다시 알리지 않았고, 그 글은 풀려도 해결됨으로 바뀌지 않았다 ----
// 묶음만 못 들어간다(감독의 역할별 경보는 슈퍼에게 그대로 간다).
const failBundle = (_, message) => bundleMessage(message);
test('F08 전달실패로 kyle에게 올린 묶음도 역할이 늘면 새 글이 한 번 나가고, 그대로면 되풀이하지 않는다', async () => {
  const w = await world({messageIds: ['M1', 'M2', 'M3']});
  const r = await run(w, {until: 20, stuck: m => (m < 3 ? [W] : [W, BOSS]), failSuper: failBundle});
  const posts = bundlePosts(w);
  assert.equal(posts.length, 2, posts.join('\n---\n'));
  assert.deepEqual(posts.map(text => text.includes(BOSS)), [false, true], '둘째 글에 늘어난 역할이 있다');
  assert.deepEqual([...new Set(r.bundle.map(e => e.minute))], [0, 3], '원장도 바뀐 때만 늘어난다');
  assert.equal(w.copies().length, 2, '비서 사본은 kyle에게 간 글 수와 같다');
});

test('F08 전달실패 문구로 나간 글도 경보가 풀리면 뒤에 나간 글과 함께 해결됨으로 고쳐진다', async () => {
  const w = await world({messageIds: ['M1', 'M2', 'M3']});
  await run(w, {until: 12, stuck: m => (m < 3 ? [W] : m < 8 ? [W, BOSS] : []),
    failSuper: failBundle});
  assert.deepEqual(w.editedIds().sort(), ['M1', 'M2']);
  assert.ok(w.edits().every(text => /✅ 해결됨/u.test(text)), w.edits().join('\n---\n'));
});

test('F08 첫 상신이 실패해 다음 순회에 다시 보낸 전달실패 글도 풀리면 해결됨으로 고쳐진다', async () => {
  const w = await world({replies: [{status: 400, body: {}}, {status: 200, body: {id: 'M1', channel_id: 'C1'}}]});
  await run(w, {until: 8, stuck: m => (m < 5 ? [W] : []), failSuper: true, osFails: m => m === 0});
  assert.equal(w.posts().length, 2, '0분 거절 + 1분 성공');
  assert.deepEqual(w.editedIds(), ['M1']);
});
