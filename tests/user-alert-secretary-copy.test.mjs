import './helpers/isolated-home.mjs';
import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {stopChild} from './helpers/child-cleanup.mjs';
import {Mailbox, SECRETARY} from '../src/mailbox.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {MailWatch} from '../src/watch-mail.mjs';
import {notifyUser, resetDiscordBlock} from '../src/user-notify.mjs';
import {shouldCopyToSecretary, SECRETARY_COPY_NOTE, claimCopyKey, stripTodo, COPY_MARK_DIR, COPY_MARK_KEEP_MS} from '../src/secretary-copy.mjs';
import {DatabaseSync} from 'node:sqlite';
import {formatAlertBody} from '../src/watch-alert-body.mjs';
import {createMachineMemoryWatch} from '../src/watch-machine-memory.mjs';
import {sendWatchMessage} from '../src/commands/watch.mjs';
import {WatchReports} from '../src/watch-report.mjs';
import {runWatch} from '../src/watch-runner.mjs';
import {ACCOUNT_USER_ALERT_ID} from '../src/watch-choice-dialog.mjs';
import * as S from './fixtures/choice-dialog-screens.mjs';

// kyle에게 새 경보 알림이 나갈 때마다 비서 우편함에 사본 1통. 기대값 표는 카드 본문과 docs/user-notify.md "비서 우편함 사본".
// 역할 이름은 모두 가짜다. 디코는 루프백 가짜 웹훅만 쓴다(실제 발송 없음).
const helper = new URL('./helpers/fake-webhook.mjs', import.meta.url).pathname;
const live = [];
const saved = {};
const ENV = ['KADAN_NOTIFY', 'KADAN_NOTIFY_ENV_FILE', 'KADAN_HOME', 'KADAN_TEST_NOTIFY_SINK'];
afterEach(async () => {
  await Promise.all(live.map(c => stopChild(c)));
  live.length = 0;
  for (const k of ENV) if (k in saved) { saved[k] === undefined ? delete process.env[k] : process.env[k] = saved[k]; delete saved[k]; }
  resetDiscordBlock();
});

// discord: 'off'(KADAN_NOTIFY=off) | 'none'(설정 없음) | 'webhook'(루프백 가짜 웹훅) | 'broken'(설정 오류)
async function world(discord = 'off', status = 200) {
  resetDiscordBlock();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-secretary-copy-'));
  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  for (const k of ENV) saved[k] = process.env[k];
  process.env.KADAN_HOME = home;
  process.env.KADAN_NOTIFY = discord === 'off' ? 'off' : '';
  process.env.KADAN_TEST_NOTIFY_SINK = path.join(dir, 'system-notify.jsonl'); // off일 때 진짜 osascript 대신 파일에만 적는다
  const envFile = path.join(dir, 'secret.env');
  if (discord === 'webhook') {
    const child = spawn(process.execPath, [helper, path.join(dir, 'requests.jsonl'), JSON.stringify([{status, body: {id: 'M1', channel_id: 'C1'}}])],
      {stdio: ['ignore', 'pipe', 'inherit']});
    live.push(child);
    const port = await new Promise(resolve => child.stdout.once('data', d => resolve(Number(String(d).match(/PORT (\d+)/)[1]))));
    fs.writeFileSync(envFile, `DISCORD_WEBHOOK_URL=http://127.0.0.1:${port}/api/webhooks/111/FAKETOKEN-abc123\nDISCORD_USER_ID="424242424242"\n`);
  } else if (discord === 'broken') {
    fs.writeFileSync(envFile, 'DISCORD_WEBHOOK_URL=not-a-url\n');
  }
  if (discord === 'webhook' || discord === 'broken') process.env.KADAN_NOTIFY_ENV_FILE = envFile;
  else delete process.env.KADAN_NOTIFY_ENV_FILE;
  const mailbox = new Mailbox(home, SECRETARY);
  return {home, copies: () => mailbox.list({all: true}), mailbox};
}

const system = () => { const calls = []; const spawnFake = (...args) => { calls.push(args); return {status: 0, stdout: '', stderr: ''}; }; spawnFake.calls = calls; return spawnFake; };
const ALERT = {kind: 'alert', ring: true, key: 'alert:qa:RED', dedupWindowMs: 600_000};
const TEXT = '[감시sh 18:20] 슈퍼감독 qa-top 한도 도달';

test('새 경보 1건은 비서 우편함에 미확인 일반 우편 1통이고 원 경보 결과는 그대로다', async () => {
  const w = await world('off');
  const spawnFake = system();
  const result = notifyUser(TEXT, spawnFake, {...ALERT, home: w.home});
  assert.equal(result.error, null);
  const [letter, ...rest] = w.copies();
  assert.equal(rest.length, 0);
  assert.equal(letter.by, 'watch');
  assert.equal(letter.read, false, '미확인');
  assert.notEqual(letter.notificationOnly, true, '재안내에서 빠지는 알림 전용이 아니다');
  const body = w.mailbox.read(letter.mailId).body;
  assert.equal(body, `watch → ${SECRETARY}\n\n${TEXT}\n\n${SECRETARY_COPY_NOTE}`, '저장 머리말 + 원 경보 + 한 줄 표지');
  assert.ok(!/할 일:/u.test(body), '감독용 할 일 꼬리 없음');
  assert.ok(body.length < 200, `짧다(${body.length}자)`);
});

test('디코 설정 없음·설정 오류·KADAN_NOTIFY=off에서도 사본은 1통씩이다', async () => {
  for (const mode of ['none', 'broken', 'off']) {
    const w = await world(mode);
    notifyUser(TEXT, system(), {...ALERT, home: w.home});
    assert.equal(w.copies().length, 1, mode);
  }
});

test('디코로 보낸 경보는 1통, 같은 키 10분 창 재발(duplicate)은 사본이 없다', async () => {
  const w = await world('webhook');
  const first = notifyUser(TEXT, system(), {...ALERT, home: w.home});
  assert.equal(first.posted, true);
  assert.equal(w.copies().length, 1);
  const again = notifyUser(TEXT, system(), {...ALERT, home: w.home});
  assert.equal(again.duplicate, true);
  assert.equal(w.copies().length, 1, '중복 막힘이면 사본도 없다');
  notifyUser(TEXT, system(), {...ALERT, key: 'alert:qa:다른키', home: w.home});
  assert.equal(w.copies().length, 2, '다른 키는 새 경보');
});

test('사본이 없는 경우: 겹알림·정책 비대상·alert-update·alert-resolved·alert 아닌 종류', async () => {
  const w = await world('off');
  const none = [
    {...ALERT, overlap: true},
    {...ALERT, alertKind: '프로세스', level: 'AMBER'},
    {...ALERT, alertKind: '알림밀림', holdCode: 'KADAN_HUMAN_ACTIVE'},
    {kind: 'alert-update', decision: {id: 'x', edit: 'y'}},
    {kind: 'alert-resolved', decision: {id: 'x', edit: 'y'}},
    {kind: 'revive', ring: true, key: 'revive-stuck:x'},
    {kind: 'mail'}, {kind: 'handover'}, {kind: 'autopilot-summary'}, {kind: 'decision-request'},
  ];
  for (const opts of none) notifyUser(TEXT, system(), {...opts, home: w.home});
  assert.equal(w.copies().length, 0);
  // 같은 알림밀림이라도 신뢰 승인 화면처럼 사람 조치가 필요한 사유는 새 글이라 사본이 있다.
  notifyUser(TEXT, system(), {...ALERT, alertKind: '알림밀림', holdCode: 'KADAN_TRUST_PROMPT', home: w.home});
  assert.equal(w.copies().length, 1);
});

test('경보 대상이 비서뿐이면 사본이 없고, 비서 말고 다른 역할이 하나라도 있으면 1통이다', () => {
  const copy = targetRoles => shouldCopyToSecretary({...ALERT, targetRoles}, {});
  assert.equal(copy([SECRETARY]), false);
  assert.equal(copy([SECRETARY, SECRETARY]), false);
  assert.equal(copy([SECRETARY, 'qa-worker']), true);
  assert.equal(copy(['qa-worker']), true);
  assert.equal(copy(undefined), true, '대상 모름(기기 메모리)은 사본');
  assert.equal(copy([]), true);
  assert.equal(shouldCopyToSecretary(ALERT, {duplicate: true}), false);
  assert.equal(shouldCopyToSecretary(ALERT, {skipped: true}), false);
});

test('사본 저장이 실패해도 원 경보 결과·시스템 알림 호출은 그대로이고 던지지 않는다', async () => {
  const w = await world('off');
  const spawnFake = system();
  const baseline = notifyUser(TEXT, spawnFake, {...ALERT, home: w.home});
  // 우편 폴더 자리를 파일로 막아 저장을 실패시킨다.
  fs.rmSync(path.join(w.home, 'mail'), {recursive: true, force: true});
  fs.writeFileSync(path.join(w.home, 'mail'), 'blocked');
  const written = [];
  const realWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = chunk => { written.push(String(chunk)); return true; };
  let result;
  try { result = notifyUser(TEXT, spawnFake, {...ALERT, key: 'alert:qa:다른키', home: w.home}); } finally { process.stderr.write = realWrite; }
  assert.deepEqual(result, baseline);
  assert.equal(written.filter(line => /비서 우편함 사본 실패/u.test(line)).length, 1, '한 줄만 남긴다');
  const sink = fs.readFileSync(process.env.KADAN_TEST_NOTIFY_SINK, 'utf8').split('\n').filter(Boolean);
  assert.equal(sink.length, 2, '시스템 알림은 두 경보 모두 그대로 한 번씩 나간다(시험 파일 기록)');
});

test('사본은 감시기의 미확인 우편 재안내 대상이다(기존 일반 우편 유예 그대로)', async () => {
  const w = await world('off');
  appendLedger({kind: 'start', role: SECRETARY, session: `kadan-${SECRETARY}`, panePid: 77, t: new Date(0).toISOString()}, w.home);
  notifyUser(TEXT, system(), {...ALERT, home: w.home});
  const sent = [], records = [];
  const floor = {list: () => [{session: `kadan-${SECRETARY}`, alive: true, pid: 77}], read: () => '›'};
  const grace = 300_000;
  const tickAt = now => {
    const watch = new MailWatch({record: e => { records.push(e); appendLedger({...e, t: new Date(now).toISOString()}, w.home); },
      send: (...args) => sent.push(args), graceMs: grace});
    try {
      watch.tick({entries: readLedger(w.home), cards: [], works: [], now, floor, readEntries: () => readLedger(w.home),
        readCards: () => [], readWorks: () => []});
    } finally { watch.close(); }
  };
  tickAt(Date.now());
  assert.equal(sent.length, 0, '유예 안에서는 안내 없음');
  tickAt(Date.now() + grace + 60_000);
  assert.equal(sent.length, 1, '유예 뒤 비서 창에 미확인 우편 안내');
  assert.equal(sent[0][0], SECRETARY);
});

// ---------- 세 경로 ----------
test('기기 메모리 경보(역할 없음)는 새 경보 1통, 같은 사고의 같은 키 재발은 없다', async () => {
  const w = await world('webhook');
  const sample = {known: true, segmentPct: 95, pagePct: 10, pressure: 1, swapUsedMb: 100, recoveryAllowed: true};
  const records = [];
  const spawnFake = Object.assign(() => ({status: 0, stdout: ''}), {});
  const watch = createMachineMemoryWatch({spawn: spawnFake, read: () => sample,
    notify: (text, spawn, opts) => notifyUser(text, spawn, {...opts, home: w.home})});
  const copiesAtRecord = [];
  watch.tick({now: 1000, record: e => { records.push(e); copiesAtRecord.push(w.copies().length); }});
  assert.deepEqual(copiesAtRecord, [0], '원 경보 기록이 사본 저장보다 먼저다');
  assert.equal(w.copies().length, 1);
  watch.tick({now: 2000, record: e => records.push(e)});
  assert.equal(w.copies().length, 1, '같은 단계는 다시 울리지 않는다');
});

test('감시 AI 직행(@user)은 보고 대상 역할을 넘겨 일반 역할이면 1통, 비서면 없다', async () => {
  const w = await world('off');
  sendWatchMessage('@user', '[감시AI] 응답 장애 의심 · qa-top', {targetRoles: ['qa-top']});
  assert.equal(w.copies().length, 1);
  sendWatchMessage('@user', '[감시AI] 응답 장애 의심 · 비서', {targetRoles: [SECRETARY]});
  assert.equal(w.copies().length, 1, '비서 대상은 사본 없음');
  sendWatchMessage('@user', '[감시AI] RED 겹알림', {overlap: true, targetRoles: ['qa-worker']});
  assert.equal(w.copies().length, 1, '겹알림은 사본 없음');
});

test('WatchReports.deliver는 사용자에게 가는 보고에 요청 역할을 targetRoles로 넘긴다', () => {
  const calls = [];
  const reports = Object.create(WatchReports.prototype);
  Object.assign(reports, {
    send: (...args) => calls.push(args), floor: {list: () => []}, entries: () => [], now: () => 0,
    readAutopilotWingman: () => null, record: () => {}, completed: (request, report) => report,
  });
  const request = {requestId: 'r1', key: 'k', role: 'qa-top', routes: [], superRole: 'qa-top', source: 'supervisor-health', userNotify: false,
    evidencePath: os.tmpdir()};
  try {
    reports.deliver(request, {verdict: '응답장애', level: 'AMBER'}, '메시지', new Map([['qa-top', '@user']]), true);
  } catch { /* 호출 모양만 본다 */ }
  const toUser = calls.filter(([role]) => role === '@user');
  assert.ok(toUser.length >= 1, JSON.stringify(calls));
  assert.deepEqual(toUser[0][2], {targetRoles: ['qa-top']});
});

// 순회 경보(runWatch의 sendAlert 래퍼): 계정 창 묶음의 대상 역할 목록이 notifyUser까지 간다.
const epoch = Date.parse('2026-12-03T04:00:00Z');
const stamp = minute => new Date(epoch + minute * 60_000).toISOString();
const IDLE = '⏺ 결과를 기다립니다.\n\n────────\n❯ \n────────\n  ⏵⏵ bypass permissions on';
async function patrol(stuckRoles, w) {
  const roles = ['qa-worker', 'qa-super', SECRETARY];
  const starts = roles.map((role, i) => ({kind: 'start', role, session: `kadan-${role}`, panePid: i + 1, harness: 'claude', model: 'm', t: stamp(0),
    ...(role === 'qa-worker' ? {} : {roleProfile: role === SECRETARY ? 'secretary' : 'super'})}));
  const parents = new Map([['qa-worker', '@user'], ['qa-super', '@user']]);
  let minute = 0;
  const controller = new AbortController();
  const entries = [...starts];
  await runWatch({signal: controller.signal, intervalMs: 60_000, stallN: 2, stallAfterMs: 300_000, idleMs: 60 * 60_000,
    parents, routes: new Map(), superRole: 'qa-super', now: () => epoch + minute * 60_000, userNotify: true,
    floor: {name: 'fake', list: () => starts.map(s => ({session: s.session, pid: s.panePid})),
      read: session => (stuckRoles.includes(session.slice(6)) ? S.ACCOUNT_A : IDLE), alive: () => true},
    readEntries: () => entries, readCards: () => [], readWorks: () => [],
    resume429: () => {}, sendQueueEnter: () => {}, sendNudge: () => {},
    sendAlert: () => {},
    holdTracker: {beginCycle() {}, endCycle() {}, isHeld: () => false, alerts: () => []},
    record: e => { entries.push({...e, t: stamp(minute)}); },
    spawn: () => ({status: 0, stdout: ''}), print: () => {},
    sleep: async () => { if (++minute >= 3) controller.abort(); }});
  assert.ok(entries.some(e => e.kind === 'alert' && e.id === ACCOUNT_USER_ALERT_ID), '사용자 묶음 경보가 열렸다');
  return w.copies();
}

test('순회 경보: 계정 창 사용자 묶음에 비서 말고 다른 역할도 있으면 1통', async () => {
  const w = await world('off');
  const copies = await patrol(['qa-worker', SECRETARY], w);
  assert.equal(copies.length, 1);
});

test('순회 경보: 계정 창 묶음이 비서 하나뿐이면 사본이 없다', async () => {
  const w = await world('off');
  const copies = await patrol([SECRETARY], w);
  assert.equal(copies.length, 0);
});

// ---------- 2라운드: 검수 발견 수정 ----------
test('같은 키 재발의 사본은 디코 200·401·미설정·off 어느 쪽이든 10분 창 안에서 1통이다', async () => {
  for (const [mode, status] of [['webhook', 200], ['webhook', 401], ['none'], ['off']]) {
    const w = await world(mode, status);
    notifyUser(TEXT, system(), {...ALERT, home: w.home});
    notifyUser(TEXT, system(), {...ALERT, home: w.home});
    assert.equal(w.copies().length, 1, `${mode} ${status ?? ''}`);
    notifyUser(TEXT, system(), {...ALERT, key: 'alert:qa:다른키', home: w.home});
    assert.equal(w.copies().length, 2, '다른 키는 새 경보');
  }
});

test('창이 지나면 같은 키도 새 경보이고, 창 없는 사고 키는 계속 막는다(가짜 시계)', async () => {
  const w = await world('off');
  const t0 = Date.parse('2026-12-03T09:00:00Z'), at = minutes => () => t0 + minutes * 60_000;
  notifyUser(TEXT, system(), {...ALERT, home: w.home, now: at(0)});
  notifyUser(TEXT, system(), {...ALERT, home: w.home, now: at(9)});
  assert.equal(w.copies().length, 1, '9분 뒤는 같은 창');
  notifyUser(TEXT, system(), {...ALERT, home: w.home, now: at(11)});
  assert.equal(w.copies().length, 2, '11분 뒤는 새 경보');
  const episode = {kind: 'alert', ring: true, key: 'alert:process:memory:t0'};
  notifyUser(TEXT, system(), {...episode, home: w.home, now: at(0)});
  notifyUser(TEXT, system(), {...episode, home: w.home, now: at(600)});
  assert.equal(w.copies().length, 3, '창 없는 키는 몇 시간 뒤에도 한 번뿐');
  notifyUser(TEXT, system(), {kind: 'alert', ring: true, home: w.home});
  notifyUser(TEXT, system(), {kind: 'alert', ring: true, home: w.home});
  assert.equal(w.copies().length, 5, '키 없는 경보(감시 AI 직행)는 호출마다 — 억제는 원 경보 쪽(report.notify) 몫');
});

test('사본 표시는 파일 하나로 두 프로세스가 함께 써도 한쪽만 이기고, 오래된 표시는 새 표시를 만들 때 치운다', async () => {
  const w = await world('off');
  assert.deepEqual([claimCopyKey(w.home, 'k1', 600_000), claimCopyKey(w.home, 'k1', 600_000)], [true, false]);
  const dir = path.join(w.home, COPY_MARK_DIR);
  const [mark] = fs.readdirSync(dir);
  const old = new Date(Date.now() - COPY_MARK_KEEP_MS - 60_000);
  fs.utimesSync(path.join(dir, mark), old, old);
  assert.equal(claimCopyKey(w.home, 'k2', 600_000), true);
  assert.deepEqual(fs.readdirSync(dir).includes(mark), false, '7일 지난 표시는 치운다');
});

test('사본 저장은 우편함·원장을 읽는 조회 없이 끝 줄(heads)만 보고 한 건을 붙인다', async () => {
  const w = await world('off');
  new Mailbox(w.home, SECRETARY).sendUnlinked({by: 'watch', message: '준비'});
  const record = fn => {
    const sql = [], original = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function prepare(text, ...rest) { sql.push(String(text)); return original.call(this, text, ...rest); };
    try { fn(); } finally { DatabaseSync.prototype.prepare = original; }
    return sql;
  };
  const streamScan = sql => /FROM events WHERE stream=\? ORDER BY seq/u.test(sql);
  const copy = record(() => notifyUser(TEXT, system(), {...ALERT, key: 'alert:qa:narrow', home: w.home}));
  assert.ok(copy.some(sql => /FROM heads/u.test(sql)), '끝 줄 읽기는 있다');
  assert.deepEqual(copy.filter(streamScan), [], '영역 전체 훑기 없음');
  const control = record(() => new Mailbox(w.home, SECRETARY).send({by: 'watch', message: '대조군'}));
  assert.ok(control.some(streamScan), '대조군: 일반 우편 전송은 영역을 훑는다');
  assert.equal(w.copies().length, 3);
  // 우편 원장 모양은 일반 전송과 같다.
  const letters = w.copies();
  for (const letter of letters) {
    assert.equal(letter.transport, 'mailbox');
    assert.equal(letter.read, false);
  }
});

test('감시 AI 직행·전달 실패 상신 모두 원 경보 대상 역할을 적용한다(비서 0·일반 1)', async () => {
  const w = await world('off');
  const records = [];
  function sendReport(role, escalate) {
    const parent = 'qa-parent';
    const reports = new WatchReports({home: w.home, floor: {list: () => [{session: `kadan-${parent}`}]},
      send: (recipient, message, options) => {
        if (recipient === parent) throw Object.assign(new Error('fixture delivery absent'), {delivery: 'not-sent'});
        sendWatchMessage(recipient, message, options);
      },
      record: record => records.push(record)});
    const request = {requestId: `${role}:${escalate}`, key: `qa:${role}`, role, routes: [], superRole: parent, source: 'supervisor-health',
      userNotify: false, evidencePath: w.home};
    return reports.deliver(request, {verdict: '응답장애', level: 'AMBER'}, '격리 경보',
      new Map([[role, escalate ? parent : '@user'], [parent, '@user']]), true);
  }
  assert.equal(sendReport(SECRETARY, false).delivery, 'sent');
  assert.equal(w.copies().length, 0, '비서 직행');
  assert.equal(sendReport('qa-role', false).delivery, 'sent');
  assert.equal(w.copies().length, 1, '일반 직행');
  assert.deepEqual(sendReport('qa-role', true).escalation, {recipient: '@user', delivery: 'sent'});
  assert.equal(w.copies().length, 2, '일반 상신');
  assert.deepEqual(sendReport(SECRETARY, true).escalation, {recipient: '@user', delivery: 'sent'});
  assert.equal(w.copies().length, 2, '비서 상신은 사본 없음');
});

// 순회 경보의 전달 실패 상신: 직속 감독에게 확실히 못 넣으면 상위(여기서는 사용자)로 올린다.
async function patrolEscalation(role, {screen = () => IDLE, gone = () => false}) {
  const w = await world('off');
  const roles = ['qa-boss', role];
  const starts = roles.map((name, i) => ({kind: 'start', role: name, session: `kadan-${name}`, panePid: i + 1, harness: 'claude', model: 'm',
    t: stamp(0), ...(name === SECRETARY ? {roleProfile: 'secretary'} : {})}));
  const parents = new Map([[role, 'qa-boss'], ['qa-boss', '@user']]);
  let minute = 0;
  const controller = new AbortController();
  const entries = [...starts], sent = [];
  await runWatch({signal: controller.signal, intervalMs: 60_000, stallN: 2, stallAfterMs: 300_000, idleMs: 60 * 60_000,
    parents, routes: new Map(), superRole: 'qa-boss', now: () => epoch + minute * 60_000, userNotify: true,
    floor: {name: 'fake', list: () => starts.filter(s => !gone(minute, s.role)).map(s => ({session: s.session, pid: s.panePid})),
      read: session => screen(minute, session.slice(6)), alive: () => true},
    readEntries: () => entries, readCards: () => [], readWorks: () => [],
    resume429: () => {}, sendQueueEnter: () => {}, sendNudge: () => {},
    sendAlert: (to, message) => {
      sent.push(to);
      if (to === 'qa-boss') throw Object.assign(new Error('fixture delivery absent'), {delivery: 'not-sent'});
    },
    holdTracker: {beginCycle() {}, endCycle() {}, isHeld: () => false, alerts: () => []},
    record: e => { entries.push({...e, t: stamp(minute)}); },
    spawn: () => ({status: 0, stdout: ''}), print: () => {},
    sleep: async () => { if (++minute >= 5) controller.abort(); }});
  return {copies: w.copies(), sent, entries};
}
const GENERIC = '  ❯ 1. Default\n    2. Fable\n\n  Enter to confirm · Esc to exit';

test('순회 경보 전달 실패 상신: 일반 역할 대상이면 사용자 상신 사본 1통', async () => {
  const normal = await patrolEscalation('qa-worker', {screen: (minute, role) => (role === 'qa-worker' ? GENERIC : IDLE)});
  assert.ok(normal.entries.some(e => e.kind === 'alert' && String(e.id).startsWith('delivery-failed:') && e.recipient === '@user' && e.delivered),
    `상신이 사용자에게 갔다: ${JSON.stringify(normal.entries.filter(e => e.kind === 'alert').map(e => [e.id, e.recipient, e.delivered]))}`);
  assert.equal(normal.copies.length, 1);
  // 비서는 순회 감시 범위 밖이라(계정 창 사용자 묶음만 낸다) 순회 상신의 비서 대상은 만들 수 없다. 같은 판정은 위 shouldCopyToSecretary 표와 감시 AI 상신 시험이 지킨다.
});

test('사본 본문에서 할 일 구절은 빠지고 원 사용자 알림 본문은 그대로다', async () => {
  const w = await world('off');
  const spawnFake = system();
  const body = formatAlertBody({id: 'watch-ai:store', kind: '감시AI오류'});
  assert.match(body, /할 일:/u, '원 경보 본문에는 있다');
  notifyUser(body, spawnFake, {...ALERT, home: w.home});
  const [letter] = w.copies();
  const stored = w.mailbox.read(letter.mailId).body;
  assert.doesNotMatch(stored, /할 일:/u);
  assert.match(stored, /점검 도구 오류/u);
  assert.equal(stripTodo('프로세스 경보 · 할 일: 정리\n다음 줄'), '프로세스 경보\n다음 줄');
  const sink = fs.readFileSync(process.env.KADAN_TEST_NOTIFY_SINK, 'utf8');
  assert.match(sink, /할 일:/u, '맥 알림 본문은 그대로');
});
