import './helpers/isolated-home.mjs';
import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {setImmediate} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {stopChild} from './helpers/child-cleanup.mjs';
import {runWatch} from '../src/watch-runner.mjs';
import {NOTIFY_LOG_FILE, resetDiscordBlock} from '../src/user-notify.mjs';
import {setDecision} from '../src/notify-threads.mjs';
import {closedPostText, resolvedBody} from '../src/watch-alert-body.mjs';

// 12-27 F10 · TODO-1040: 사용자에게 간 경보가 풀리지 않고 닫힐 때(감시제외·흡수) 디스코드 글을 고치는지 감시 순회로 본다.
// 가짜 시계·가짜 화면·루프백 가짜 웹훅만 쓴다. 역할 이름은 운영 이름이 아닌 가짜다.
const helper = fileURLToPath(new URL('./helpers/fake-webhook.mjs', import.meta.url));
const ENV = ['KADAN_NOTIFY', 'KADAN_NOTIFY_ENV_FILE', 'KADAN_HOME'], saved = {}, live = [];
afterEach(async () => {
  await Promise.all(live.splice(0).map(child => stopChild(child)));
  for (const k of Object.keys(saved)) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    delete saved[k];
  }
  resetDiscordBlock();
});

const REV = 'q-rev', S = `kadan-${REV}`, MIN = 60_000, epoch = Date.parse('2026-12-27T00:00:00Z');
const iso = m => new Date(epoch + m * MIN).toISOString();
const letters = n => [...String(n)].map(d => 'ghijklmnop'[d]).join(''); // 숫자만 바뀐 화면은 변화로 치지 않는다
const INPUT = '────────\n❯\n────────\nworkspace\nmodel\npermissions';
const working = m => `⏺ 작업 ${letters(m)}\n\n✻ Working… (${m}m 0s · esc to interrupt)\n\n${INPUT}`;
const cut = '• Reconnecting... 2/5 (9m 34s • esc to interrupt)\n\n› ';
const card = (extra = {}) => ({id: 'a', key: 'r/a', role: REV, board: 'q', status: 'assigned', workType: 'execution',
  activity: 'running', activityRole: REV, activityAt: iso(0), at: iso(0), by: REV, ...extra});
const start = (m, pid) => ({kind: 'start', role: REV, session: S, panePid: pid, t: iso(m)});
const send = m => ({kind: 'send', role: REV, session: S, taskId: 'a', executionKey: 'r/a', by: '사람', t: iso(m)});

async function world() {
  resetDiscordBlock();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-leave-post-')), home = path.join(dir, 'home');
  const log = path.join(dir, 'requests.jsonl'), envFile = path.join(dir, 'secret.env');
  fs.mkdirSync(home);
  const reply = JSON.stringify(['M1', 'M2', 'M3', 'M4', 'M5', 'M6', 'M7', 'M8'].map(id => ({status: 200, body: {id, channel_id: 'C1'}})));
  const child = spawn(process.execPath, [helper, log, reply], {stdio: ['ignore', 'pipe', 'inherit']});
  live.push(child);
  const port = await new Promise(resolve => child.stdout.once('data', d => resolve(Number(String(d).match(/PORT (\d+)/)[1]))));
  fs.writeFileSync(envFile, `DISCORD_WEBHOOK_URL=http://127.0.0.1:${port}/api/webhooks/111/FAKETOKEN-abc123\nDISCORD_USER_ID="424242424242"\n`);
  for (const k of ENV) saved[k] = process.env[k];
  Object.assign(process.env, {KADAN_NOTIFY: '', KADAN_HOME: home, KADAN_NOTIFY_ENV_FILE: envFile});
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [])
    .map(q => ({edit: /\/messages\//u.test(q.url) ? q.url.split('?')[0].split('/').at(-1) : null, text: JSON.parse(q.body).content}));
  return {home, calls, posts: () => calls().filter(c => !c.edit), edits: () => calls().filter(c => c.edit),
    entries: [start(0, 1), send(0)], cards: [card()]};
}

// steps[분]: 그 분 순회 직전에 world를 바꾼다. alive·pid·screen(분): 작업자 세션. 상위가 없어 경보는 사용자에게 간다.
async function watch(w, {until, steps = {}, alive = () => true, pid = () => 1, screen = working, boss = null, ...options}) {
  const controller = new AbortController(), records = [], printed = [];
  let minute = 0;
  await runWatch({signal: controller.signal, intervalMs: MIN, stallN: 100, stallAfterMs: 60 * MIN, home: w.home,
    parents: new Map([[REV, '@user']]), routes: new Map(), superRole: null, now: () => epoch + minute * MIN,
    floor: {list: () => [...(alive(minute) ? [{session: S, pid: pid(minute)}] : []), ...(boss ? [{session: boss, pid: 2}] : [])],
      read: session => session === S ? screen(minute) : working(minute)},
    readEntries: () => [...w.entries], readCards: () => w.cards, readWorks: () => [],
    record: e => { const row = {t: iso(minute), ...e}; records.push({...row, minute}); w.entries.push(row); },
    sendAlert: () => assert.fail('역할에게 가는 우편은 없다'), print: line => printed.push(line),
    spawn: () => ({status: 0, stdout: ''}),
    sleep: async () => { await setImmediate(); if (++minute >= until) controller.abort(); else steps[minute]?.(w); }, ...options});
  return {printed, rows: records.filter(e => e.kind === 'alert').map(e => [e.minute, e.alertKind, e.resolved === true])};
}
// 같은 경보 10분 중복 막기는 실제 시계로 센다. 가짜 시계가 그만큼 지난 것처럼 보낸 기록을 비운다.
const windowPassed = w => fs.writeFileSync(path.join(w.home, NOTIFY_LOG_FILE), '');
const clean = text => { assert.doesNotMatch(text, /✅|해소됨|해결됨/u); };
const stamp = m => { const d = new Date(epoch + m * MIN); return `[감시sh ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}]`; };

const cancel = w => { w.cards = [card({status: 'cancelled', at: iso(6)})]; };
// 새 발령 없이 다시 띄우기만 한다: 새 세대라 옛 발령은 감시 대상이 아니다.
const restart = w => { w.entries.push(start(6, 11)); };
for (const [name, step, back] of [['카드 취소', cancel, false], ['다시 띄우기만', restart, true]]) {
  test(`12-27 F10 감시 대상에서 빠지면(${name}) 새 글 없이 올라간 글만 고친다`, async () => {
    const w = await world();
    const out = await watch(w, {until: 12, steps: {6: step}, alive: m => m < 3 || (back && m >= 6), pid: m => m >= 6 ? 11 : 1});
    assert.deepEqual(out.rows, [[3, '죽음', false], [6, '감시제외', true]]);
    assert.equal(w.posts().length, 1, JSON.stringify(w.calls()));
    assert.match(w.posts()[0].text, /세션 종료 의심/u);
    assert.deepEqual(w.edits(), [{edit: 'M1', text: `${stamp(6)} 감시 대상에서 빠짐 — 세션 종료 의심 ${S}`}]);
    clean(w.edits()[0].text);
  });
}

test('12-27 F10 고친 글의 연결을 지운다: 같은 경보가 다시 열렸다 풀리면 새 글만 해결됨으로 고친다', async () => {
  const w = await world();
  // 3분 죽음 → 6분 취소 → 30분 다시 띄우고 재발령 → 33분 다시 죽음 → 36분 재발령으로 풀림.
  const again = (m, pid) => x => { windowPassed(x); x.cards = [card({activityAt: iso(m), at: iso(m)})]; x.entries.push(start(m, pid), send(m)); };
  await watch(w, {until: 40, steps: {6: cancel, 30: again(30, 11), 36: again(36, 12)},
    alive: m => m < 3 || (m >= 30 && m < 33) || m >= 36, pid: m => m >= 36 ? 12 : m >= 30 ? 11 : 1});
  assert.equal(w.posts().length, 2, JSON.stringify(w.calls()));
  assert.equal(w.edits().filter(c => c.edit === 'M1').length, 1, '첫 글은 한 번만 고친다');
  assert.match(w.edits()[0].text, /감시 대상에서 빠짐/u);
  assert.equal(w.edits().length, 2);
  assert.notEqual(w.edits()[1].edit, 'M1');
  assert.equal(w.edits()[1].text, `${stamp(36)} ✅ 해결됨 — 세션 종료 의심 - 해소됨 ${S}`);
});

test('TODO-1040 세션 죽음에 흡수된 경보의 글은 세션 종료 경보로 넘어갔다고 고치고 연결을 지운다', async () => {
  const w = await world();
  // 2분 끊김 → 5분 죽음(흡수) → 30분 돌아와 풀림 → 32분 끊김 → 34분 정상.
  const out = await watch(w, {until: 38, alive: m => m < 5 || m >= 30, pid: m => m >= 30 ? 11 : 1,
    screen: m => (m >= 2 && m < 5) || (m >= 32 && m < 34) ? cut : working(m), steps: {30: x => { windowPassed(x); x.entries.push(start(30, 11), send(30)); }}});
  assert.deepEqual(out.rows, [[2, '끊김', false], [5, '죽음', false], [5, '끊김', true], [30, '죽음', true], [32, '끊김', false], [34, '끊김', true]]);
  assert.equal(w.posts().length, 3, JSON.stringify(w.calls()));
  const edits = w.edits();
  assert.deepEqual(edits[0], {edit: 'M1', text: `${stamp(5)} 세션 종료 경보로 넘어감 — 끊김 ${S}`});
  clean(edits[0].text);
  assert.equal(edits.filter(c => c.edit === 'M1').length, 1, '흡수된 글은 다시 고치지 않는다');
  assert.deepEqual(edits.slice(1).map(c => /✅ 해결됨/u.test(c.text)), [true, true]);
  assert.ok(!out.printed.some(line => line.includes('넘어감')), '감시 출력은 지금처럼 흡수를 찍지 않는다');
});

test('12-27 F10 재시작 뒤에도 원장에 남은 넘김 글을 찾아 고치고, 글 기록이 없으면 아무것도 보내지 않는다', async () => {
  for (const known of [true, false]) {
    const w = await world(), id = `ai-call:progress:${REV}:a`, post = `alert:${id}:handoff:1`;
    if (known) setDecision(w.home, post, {threadId: null, messageId: 'M9', forum: false, resolved: false});
    w.entries.push({kind: 'alert', id, alertKind: '감시AI오류', level: 'AMBER', role: REV, session: S, taskId: 'a', reason: 'call-failed',
      recipient: '@user', delivered: true, by: 'watch', route: {recipient: '@user', basis: 'super-handoff', skipped: [], post}, t: iso(0)});
    const out = await watch(w, {until: 5, steps: {2: cancel}, judgeCmd: 'fake',
      ai: {reports: {retire: () => {}}, run: async () => ({ok: false, reason: 'call-failed', requestId: 'r', deliveredRecipients: []})}});
    assert.deepEqual(out.rows.filter(row => row[2]), [[2, '감시제외', true]], JSON.stringify(out.rows));
    assert.deepEqual(w.calls(), known ? [{edit: 'M9', text: `${stamp(2)} 감시 대상에서 빠짐 — 감시AI오류 ${S}`}] : []);
  }
});

test('역할에게만 간 경보가 빠지거나 흡수되면 사용자 글도 우편도 새로 나가지 않는다', async () => {
  const w = await world(), BOSS = 'q-boss', B = `kadan-${BOSS}`, mails = [];
  w.entries.unshift({kind: 'start', role: BOSS, session: B, panePid: 2, t: iso(0)});
  const out = await watch(w, {until: 10, steps: {7: cancel}, boss: B, alive: m => m < 5, screen: m => m >= 2 ? cut : working(m),
    parents: new Map([[REV, BOSS], [BOSS, '@user']]), sendAlert: role => mails.push(role)});
  assert.deepEqual(out.rows, [[2, '끊김', false], [5, '죽음', false], [5, '끊김', true], [7, '감시제외', true]]);
  assert.deepEqual(mails, [BOSS, BOSS]);
  assert.deepEqual(w.calls(), []);
});

test('닫힌 글 문구에는 해결을 뜻하는 말이 없고, 해결 문구는 그대로다', () => {
  const alert = {kind: '죽음', id: `death:${S}`, session: S};
  assert.equal(closedPostText(alert, '감시제외'), `감시 대상에서 빠짐 — 세션 종료 의심 ${S}`);
  assert.equal(closedPostText({kind: '시작보고누락', role: REV, taskId: 'a', session: S}, `death:${S}`), `세션 종료 경보로 넘어감 — 시작 보고 누락 ${REV} / a`);
  assert.equal(closedPostText({kind: '모름', session: S}, `death:${S}`), `세션 종료 경보로 넘어감 — 상태 확인 필요 ${S}`);
  assert.equal(closedPostText({kind: '놀고 있음', session: S}, `idle:${S}:상위`), `상위 경보로 넘어감 — 놀고 있음 ${S}`);
  assert.equal(resolvedBody(alert), `세션 종료 의심 - 해소됨 ${S}`);
});

// KDN-TODO-1041: 상위 창에 못 보내 사용자에게 올린 '전달실패' 글에는 중복 막기 키가 없어, 등급이 오갈 때마다 새 글이 나갔다.
// 감독이 1분마다 세션 없음(죽음·RED)과 PID 어긋남(모름·AMBER)을 오간다. 사용자에게 바로 가는 같은 경보는 등급마다 10분에 한 통이다.
for (const [name, direct] of [['상위 전달 실패로 올린 경보', false], ['대조: 사용자에게 바로 가는 경보', true]]) {
  test(`등급이 짧게 오가도 사용자 글은 등급마다 한 통이다 — ${name}`, async () => {
    const w = await world(), BOSS = 'q-boss', TOP = 'q-top';
    w.entries.unshift({kind: 'start', role: BOSS, session: `kadan-${BOSS}`, panePid: 2, t: iso(0)},
      {kind: 'start', role: TOP, session: `kadan-${TOP}`, panePid: 3, t: iso(0)});
    let minute = 0;
    const bossPid = () => (minute < 2 ? 2 : minute % 2 ? 99 : null);
    const out = await watch(w, {until: 10, superRole: direct ? null : TOP,
      steps: Object.fromEntries(Array.from({length: 10}, (_, m) => [m, () => { minute = m; }])),
      parents: new Map([[REV, BOSS], [BOSS, direct ? '@user' : TOP], ...(direct ? [] : [[TOP, '@user']])]),
      sendAlert: () => { throw Object.assign(new Error('전달 실패(시험)'), {delivery: 'not-sent'}); },
      floor: {read: () => working(minute), list: () => [{session: S, pid: 1}, {session: `kadan-${TOP}`, pid: 3},
        ...(bossPid() ? [{session: `kadan-${BOSS}`, pid: bossPid()}] : [])]}});
    assert.equal(out.rows.filter(([, kind]) => kind === '죽음' || kind === '모름').length, 8, '전제: 등급이 8번 바뀌었다');
    const posts = w.posts().map(c => c.text);
    assert.equal(posts.length, 2, posts.join('\n---\n'));
    assert.match(posts[0], /세션 종료 의심/u);
    assert.match(posts[1], /상태 확인 필요/u);
  });
}
