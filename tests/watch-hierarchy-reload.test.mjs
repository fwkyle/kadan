// 감시기 대기 중 관계표 즉시 반영(2026-12-11 세션바 지연). 격리 홈·임시 폴더의 관계표만 쓰고 tmux·로티는 부르지 않는다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {runWatch} from '../src/watch-runner.mjs';
import {parseHierarchy} from '../src/hierarchy.mjs';
import {watchHierarchyChanges} from '../src/watch-hierarchy-changes.mjs';
import {watchOverview} from '../src/watch-overview.mjs';

const sha = text => createHash('sha256').update(text).digest('hex');
const DEBOUNCE_MS = 150;

// hierarchy-register.mjs와 같은 방식(임시 파일 쓰기 + 이름 바꿔 끼우기)으로 관계표를 바꾼다.
function replace(file, table) {
  const text = typeof table === 'string' ? table : `${JSON.stringify(table, null, 2)}\n`;
  const temporary = `${file}.register-${process.pid}`;
  fs.writeFileSync(temporary, text);
  fs.renameSync(temporary, file);
  return text;
}

const PROBE = 'watch-ready-probe';

async function until(check, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return true; await wait(20); }
  return check();
}

function start(t, {debounceMs = DEBOUNCE_MS} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-hier-reload-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'hierarchy.json');
  replace(file, {boss: '@user'});
  const ledger = [], printed = [], handles = [];
  const controller = new AbortController();
  const startedAt = new Date(Date.now() - 1000).toISOString();
  let sleeps = 0;
  const done = runWatch({
    floor: {list: () => [], read: () => ''},
    readEntries: () => [...ledger], readCards: () => [],
    intervalMs: 60_000, stallN: 100, parents: new Map(), routes: new Map(), superRole: null,
    hierarchyPath: file,
    loadHierarchy: () => {
      const text = fs.readFileSync(file, 'utf8');
      return {parents: parseHierarchy(JSON.parse(text)), path: file, hash: sha(text)};
    },
    watchHierarchy: f => {
      const h = watchHierarchyChanges(f, {debounceMs, watch: (...args) => {
        const handle = fs.watch(...args);
        const close = handle.close.bind(handle);
        handle.close = () => { handle.closedBySpy = true; close(); };
        handle.on('change', (_type, name) => { if (String(name) === PROBE) handle.sawProbe = true; });
        handles.push(handle);
        return handle;
      }});
      return h;
    },
    record: r => ledger.push({...r, t: new Date().toISOString()}),
    sendAlert: () => {}, print: line => printed.push(line),
    sleep: (ms, signal) => { sleeps++; return wait(ms, undefined, {signal}); },
    spawn: cmd => cmd === 'memory_pressure' ? {status: 0, stdout: 'System-wide memory free percentage: 80%'}
      : cmd === 'sysctl' ? {status: 0, stdout: 'used = 0M'} : {status: 0, stdout: ''},
    signal: controller.signal,
  });
  t.after(() => controller.abort());
  const loaded = () => ledger.filter(e => e.kind === 'hierarchy-loaded');
  return {dir, file, ledger, printed, handles, controller, done, loaded, startedAt, sleeps: () => sleeps};
}

// 첫 주기가 관계표를 읽고 대기에 들어간 뒤, 폴더 감시가 사건을 실제로 받기 시작했는지까지 확인한다.
// macOS FSEvents는 감시를 건 직후(병렬 시험 부하에서 특히) 사건을 놓칠 수 있다. 관계표 이름이 아닌 표시 파일을
// 써서(감시기는 이름으로 걸러 무시한다) 같은 핸들이 그 사건을 받을 때까지 기다린다.
async function ready(w) {
  if (!await until(() => w.loaded().length === 1 && w.sleeps() === 1)) return false;
  const probe = path.join(w.dir, PROBE);
  return until(() => {
    if (w.handles[0]?.sawProbe) return true;
    fs.writeFileSync(probe, String(Date.now()));
    return false;
  });
}

test('주기가 60초여도 관계표를 바꿔 끼우면 1초 안에 새 해시로 hierarchy-loaded 1회, 감시 개요는 matched', async t => {
  const w = start(t);
  assert.ok(await ready(w), '첫 주기가 관계표를 읽고 대기에 들어가고, 폴더 감시가 사건을 받는다');
  const before = watchOverview({center: {runtimeKnown: true, roles: [], boards: []}, entries: w.ledger,
    processes: [{pid: process.pid, startedAt: w.startedAt}]});
  assert.equal(before.configuration.state, 'matched');
  const changedAt = Date.now();
  const text = replace(w.file, {boss: '@user', 'new-worker': 'boss'});
  const stale = watchOverview({center: {runtimeKnown: true, roles: [], boards: []}, entries: w.ledger,
    processes: [{pid: process.pid, startedAt: w.startedAt}]});
  assert.equal(stale.configuration.state, 'changed', '반영 전에는 지금처럼 changed');
  assert.ok(await until(() => w.loaded().length === 2, 1000), '1초 안에 반영');
  const latencyMs = Date.now() - changedAt;
  const latest = w.loaded().at(-1);
  assert.equal(latest.hash, sha(text));
  assert.equal(latest.path, w.file);
  assert.equal(latest.by, 'watch');
  assert.equal(latest.pid, process.pid);
  assert.ok(latencyMs < 1000, `반영 지연 ${latencyMs}ms`);
  t.diagnostic(`hierarchy-loaded 반영 지연 ${latencyMs}ms (intervalMs=60000, debounce ${DEBOUNCE_MS}ms)`);
  const after = watchOverview({center: {runtimeKnown: true, roles: [], boards: []}, entries: w.ledger,
    processes: [{pid: process.pid, startedAt: w.startedAt}], now: Date.now() + 1});
  assert.equal(after.configuration.state, 'matched');
  // 즉시 반영은 관계표만 읽는다: 주기 기록(watch-cycle)·대기 횟수가 늘지 않는다.
  assert.equal(w.ledger.filter(e => e.kind === 'watch-cycle').length, 1);
  w.controller.abort();
  await w.done;
});

test('연속 변경은 디바운스로 1회, 같은 내용 재교체는 기록 없음, 깨진 JSON은 기록 없이 옛 관계 유지', async t => {
  const w = start(t);
  assert.ok(await ready(w));
  let last;
  for (let i = 0; i < 5; i++) last = replace(w.file, {boss: '@user', [`w${i}`]: 'boss'}); // 잇달아(기다림 없이) 바꾼다
  assert.ok(await until(() => w.loaded().length >= 2, 1000));
  await wait(DEBOUNCE_MS * 3);
  assert.equal(w.loaded().length, 2, '여러 명이 잇달아 등록해도 한 번만 남긴다');
  assert.equal(w.loaded().at(-1).hash, sha(last));
  replace(w.file, last);
  await wait(DEBOUNCE_MS * 4);
  assert.equal(w.loaded().length, 2, '같은 해시면 다시 남기지 않는다');
  replace(w.file, '{"boss": ');
  // 고정 시간 대신 실패 줄이 찍힐 때까지 기다린다(부하 큰 CI에서도 흔들리지 않게).
  assert.ok(await until(() => w.printed.some(line => /관계표 즉시 읽기 실패/.test(line)), 2000));
  assert.equal(w.loaded().length, 2, '깨진 관계표는 기록하지 않는다');
  const fixed = replace(w.file, {boss: '@user', fixed: 'boss'});
  assert.ok(await until(() => w.loaded().length === 3, 1000), '고친 뒤에는 다시 반영');
  assert.equal(w.loaded().at(-1).hash, sha(fixed));
  // 대기는 여전히 첫 번째 60초 대기 하나 안이다(전체 주기를 다시 돌지 않는다).
  assert.equal(w.ledger.filter(e => e.kind === 'watch-cycle').length, 1);
  w.controller.abort();
  await w.done;
});

test('signal.abort()로 끝내면 감시 핸들이 닫히고 runWatch가 바로 끝난다', async t => {
  const w = start(t);
  assert.ok(await ready(w));
  replace(w.file, {boss: '@user', pending: 'boss'}); // 디바운스 타이머가 걸린 채로 끊는다
  const began = Date.now();
  w.controller.abort();
  await w.done;
  assert.ok(Date.now() - began < 500, `종료 ${Date.now() - began}ms`);
  assert.equal(w.handles.length, 1);
  assert.equal(w.handles[0].closedBySpy, true);
  await wait(DEBOUNCE_MS * 2);
  assert.equal(w.loaded().length, 1, '끝난 뒤 늦은 타이머가 기록하지 않는다');
});

test('watchHierarchyChanges: 폴더가 없으면 null(주기 읽기만), 다른 이름 사건은 무시, close 뒤 콜백 없음', async t => {
  assert.equal(watchHierarchyChanges('/kadan-no-such-dir/hierarchy.json'), null);
  assert.equal(watchHierarchyChanges(null), null);
  let callback, timers = 0, cleared = 0, closed = false;
  const fake = watchHierarchyChanges('/x/hierarchy.json', {
    debounceMs: 10,
    watch: (_dir, options, cb) => {
      assert.equal(options.persistent, false);
      callback = cb;
      return {close: () => { closed = true; }};
    },
    setTimer: (fn, ms) => { timers++; return setTimeout(fn, ms); },
    clearTimer: id => { cleared++; clearTimeout(id); },
  });
  callback('change', 'kadan.sqlite-wal');
  assert.equal(timers, 0, '원장 쓰기 같은 다른 이름은 무시한다');
  callback('rename', 'hierarchy.json.register-1');
  callback('rename', 'hierarchy.json');
  assert.equal(timers, 2);
  assert.equal(cleared, 1, '새 사건이 오면 디바운스를 다시 건다');
  await wait(30);
  let woke = 0;
  const off = fake.onChange(() => woke++);
  assert.equal(woke, 1, '쌓인 바뀜이 있으면 바로 부른다');
  off();
  assert.equal(fake.take(), true);
  assert.equal(fake.take(), false);
  callback('rename', 'hierarchy.json');
  fake.close();
  assert.equal(closed, true);
  assert.equal(cleared, 2, '닫을 때 걸린 타이머를 푼다');
  callback('rename', 'hierarchy.json');
  await wait(30);
  assert.equal(fake.take(), false, '닫힌 뒤에는 쌓지 않는다');
});

// 순회 중 await(입력 큐 Enter 뒤 800ms 확인 세 번) 사이에 관계표가 바뀌는 경우(검수 d2789567-2·-4).
// 작업자 화면에 입력 큐 배너를 두고, Enter 뒤 800ms 확인 세 번 중 0주기 두 번째 확인에 들어갈 때 관계표를 바꾼다.
// Enter를 보내는 순간(감시를 건 직후 이벤트 루프를 한 번도 돌지 않은 t≈0)에 바꾸면 병렬 부하 아래 macOS FSEvents가
// 그 사건을 놓쳐 다음 주기에야 읽힌다(전체 npm test 3,915ms 실패). 두 번째 확인 시점은 약 800ms 뒤이고 0주기에
// 아직 1,600ms가 남아 디바운스 뒤 같은 주기 안에서 기록되어야 한다. 검수 실행 evidence의 watch-contract를 옮겨 왔다.
function busyCycle(t, {midCycle, intervalMs = 1500, maxCycles = 2}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-hier-cycle-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'hierarchy.json');
  const live = ['worker', 'boss', 'boss2'];
  replace(file, {worker: 'boss', boss: '@user', boss2: '@user'});
  const rows = [], sent = [];
  const controller = new AbortController();
  const guard = setTimeout(() => controller.abort(), 15_000);
  t.after(() => { clearTimeout(guard); controller.abort(); });
  const at = new Date().toISOString();
  const entries = [...live.map(role => ({kind: 'start', role, session: `kadan-${role}`, panePid: 1, t: at})),
    {kind: 'send', role: 'worker', taskId: 'task', t: at}];
  const card = {id: 'task', key: 'repo/task', role: 'worker', status: 'assigned', activity: 'running',
    workType: 'execution'};
  const state = {cycle: 0, probes: 0, changedAt: null, loadedAt: [], abortedAt: null};
  const done = runWatch({
    floor: {list: () => live.map(role => ({session: `kadan-${role}`, pid: 1, alive: true})),
      read: s => s === 'kadan-worker' ? 'Press Enter to send queued messages now' : 'healthy'},
    readCards: () => [card], readEntries: () => [...entries, ...rows],
    record: e => {
      rows.push({...e, cycle: state.cycle, t: new Date().toISOString()});
      if (e.kind === 'hierarchy-loaded') state.loadedAt.push(Date.now());
    },
    sendAlert: (role, message) => {
      sent.push({cycle: state.cycle, role, message: String(message)});
      return {ok: true};
    },
    sendQueueEnter: () => ({keyDelivery: 'sent'}),
    hierarchyPath: file, watchHierarchy: f => watchHierarchyChanges(f, {debounceMs: DEBOUNCE_MS}),
    loadHierarchy: () => {
      const text = fs.readFileSync(file, 'utf8');
      return {parents: parseHierarchy(JSON.parse(text)), path: file, hash: sha(text)};
    },
    intervalMs, stallN: 100, routes: new Map(), superRole: null,
    spawn: () => ({status: 0, stdout: ''}), signal: controller.signal, print: () => {},
    sleep: (ms, signal) => {
      if (ms !== 800 && ++state.cycle >= maxCycles) controller.abort();
      if (ms === 800 && state.cycle === 0 && ++state.probes === 2) midCycle?.({state, file, controller});
      return wait(ms, undefined, {signal});
    },
  });
  const loaded = () => rows.filter(e => e.kind === 'hierarchy-loaded');
  return {done, rows, sent, state, loaded};
}

test('순회 중 await 사이에 바뀌면 1초 안에 기록하고, 진행 중 주기는 옛 관계·다음 주기부터 새 관계', async t => {
  const w = busyCycle(t, {midCycle: ({state, file}) => {
    state.changedAt = Date.now();
    replace(file, {worker: 'boss2', boss: '@user', boss2: '@user'});
  }});
  await w.done;
  assert.equal(w.loaded().length, 2);
  const latency = w.state.loadedAt[1] - w.state.changedAt;
  t.diagnostic(`순회 중 변경 → hierarchy-loaded ${latency}ms`);
  assert.ok(latency < 1000, `순회 중 반영 ${latency}ms`);
  assert.equal(w.loaded()[1].cycle, 0, '그 주기 안에서 기록했다(대기까지 미루지 않음)');
  const queueAlert = w.sent.find(m => m.cycle === 0 && /입력 큐 대기/.test(m.message));
  assert.equal(queueAlert?.role, 'boss', '진행 중 주기의 경보는 그 주기 시작 때 관계(옛 상위)로 간다');
  const scopes = w.rows.filter(e => e.kind === 'watch-scope');
  assert.deepEqual(scopes.map(e => [e.cycle, e.supervisorSessions]),
    [[0, ['kadan-boss']], [1, ['kadan-boss2']]], '다음 주기부터 새 관계');
  // KDN-TODO-576: 주기 기록의 지문은 그 주기가 실제로 쓴 관계표의 것이다(순회 중 바뀐 새 지문이 아니다).
  // 주기 기록은 간격을 두고 남아 이 짧은 시험에는 첫 주기 것만 있다.
  const [before, after] = w.loaded().map(e => e.hash);
  assert.notEqual(before, after);
  assert.deepEqual(w.rows.filter(e => e.kind === 'watch-cycle').map(e => [e.cycle, e.hierarchyHash]), [[0, before]]);
});

test('순회 중 바뀐 뒤 디바운스 전에 끝내면 hierarchy-loaded를 더 남기지 않는다', async t => {
  const w = busyCycle(t, {midCycle: ({state, file, controller}) => {
    state.changedAt = Date.now();
    replace(file, {worker: 'boss2', boss: '@user', boss2: '@user'});
    setTimeout(() => controller.abort(), 30);
  }});
  await w.done;
  await wait(DEBOUNCE_MS * 3);
  assert.equal(w.loaded().length, 1, '끝내라는 신호 뒤에는 기록하지 않는다');
});

test('hierarchy-loaded 기록이 원장 잠금(SQLITE_BUSY)이면 관계표 경보 없이 이 주기만 건너뛰고 다음 주기에 기록', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-hier-busy-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'hierarchy.json');
  const first = replace(file, {boss: '@user'});
  const rows = [], printed = [];
  let attempts = 0, sleeps = 0, changed;
  const controller = new AbortController();
  await runWatch({
    floor: {list: () => [], read: () => ''}, readEntries: () => [...rows], readCards: () => [],
    intervalMs: 50, stallN: 100, parents: new Map(), routes: new Map(), superRole: null,
    hierarchyPath: file,
    loadHierarchy: () => {
      const text = fs.readFileSync(file, 'utf8');
      return {parents: parseHierarchy(JSON.parse(text)), path: file, hash: sha(text)};
    },
    record: e => {
      if (e.kind === 'hierarchy-loaded' && ++attempts === 2) {
        throw Object.assign(new Error('database is locked'), {code: 'SQLITE_BUSY'});
      }
      rows.push({...e, t: new Date().toISOString()});
    },
    sendAlert: () => ({ok: true}), print: line => printed.push(line),
    spawn: () => ({status: 0, stdout: ''}), signal: controller.signal,
    sleep: (ms, signal) => {
      if (++sleeps === 1) changed = replace(file, {boss: '@user', added: 'boss'});
      if (sleeps >= 4) controller.abort();
      return wait(ms, undefined, {signal});
    },
  });
  assert.equal(attempts, 3);
  assert.deepEqual(rows.filter(e => e.kind === 'hierarchy-loaded').map(e => e.hash), [sha(first), sha(changed)],
    '잠금으로 못 남긴 지문은 앞서 바꾸지 않고 다음 주기에 한 번 남긴다');
  assert.equal(rows.filter(e => e.id === 'hierarchy:unreadable').length, 0, '관계표 읽기 실패 경보가 없다');
  assert.ok(printed.some(line => /원장 잠금으로 이번 주기를 건너뜀 \(1\/3\)/.test(line)));
});

test('관계표가 정말 깨지면 hierarchy:unreadable 원장 줄 reason과 보낸 본문에 실패 이유가 남는다', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-hier-bad-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'hierarchy.json');
  const top = 'kadan-t-super';
  replace(file, {[top]: '@user', 'kadan-t-boss': top});
  const rows = [], sent = [];
  let sleeps = 0;
  const controller = new AbortController();
  const at = new Date().toISOString();
  await runWatch({
    floor: {list: () => [{session: `kadan-${top}`, pid: 1, alive: true}], read: () => 'healthy'},
    readEntries: () => [{kind: 'start', role: top, session: `kadan-${top}`, panePid: 1, t: at}, ...rows],
    readCards: () => [],
    intervalMs: 50, stallN: 100, parents: new Map(), routes: new Map(), superRole: null,
    hierarchyPath: file,
    loadHierarchy: () => {
      const text = fs.readFileSync(file, 'utf8');
      return {parents: parseHierarchy(JSON.parse(text)), path: file, hash: sha(text)};
    },
    record: e => rows.push({...e, t: new Date().toISOString()}),
    sendAlert: (role, message) => { sent.push({role, message: String(message)}); return {ok: true}; },
    print: () => {}, spawn: () => ({status: 0, stdout: ''}), signal: controller.signal,
    sleep: (ms, signal) => {
      // 실제 관계표처럼 여러 줄로 깨뜨린다. V8 JSON 오류는 파일 일부를 줄바꿈째 싣는다.
      if (++sleeps === 1) replace(file, '{\n  "kadan-t-super": tru\n}\n');
      if (sleeps >= 3) controller.abort();
      return wait(ms, undefined, {signal});
    },
  });
  const alert = rows.find(e => e.kind === 'alert' && e.id === 'hierarchy:unreadable');
  assert.ok(alert, '경보 줄이 남는다');
  assert.match(alert.reason, /JSON/, `reason: ${alert.reason}`);
  assert.doesNotMatch(alert.reason, /\n/, '원장 reason은 한 줄로 줄인다');
  const body = sent.find(m => /관계표 읽기 실패/.test(m.message));
  assert.equal(body?.role, top);
  assert.ok(body.message.includes(`관계표 읽기 실패(${alert.reason})`), body.message);
});

test('hierarchy-loaded 기록이 잠금 아닌 오류면 감시기는 죽지 않고 한 줄만 남긴 뒤 다음 주기에 기록', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-hier-recfail-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'hierarchy.json');
  const first = replace(file, {boss: '@user'});
  const rows = [], printed = [];
  let attempts = 0, sleeps = 0, changed;
  const controller = new AbortController();
  await runWatch({
    floor: {list: () => [], read: () => ''}, readEntries: () => [...rows], readCards: () => [],
    intervalMs: 50, stallN: 100, parents: new Map(), routes: new Map(), superRole: null,
    hierarchyPath: file,
    loadHierarchy: () => {
      const text = fs.readFileSync(file, 'utf8');
      return {parents: parseHierarchy(JSON.parse(text)), path: file, hash: sha(text)};
    },
    record: e => {
      if (e.kind === 'hierarchy-loaded' && ++attempts === 2) throw new Error('disk I/O error');
      rows.push({...e, t: new Date().toISOString()});
    },
    sendAlert: () => ({ok: true}), print: line => printed.push(line),
    spawn: () => ({status: 0, stdout: ''}), signal: controller.signal,
    sleep: (ms, signal) => {
      if (++sleeps === 1) changed = replace(file, {boss: '@user', added: 'boss'});
      if (sleeps >= 4) controller.abort();
      return wait(ms, undefined, {signal});
    },
  });
  assert.equal(attempts, 3);
  assert.deepEqual(rows.filter(e => e.kind === 'hierarchy-loaded').map(e => e.hash), [sha(first), sha(changed)]);
  assert.equal(rows.filter(e => e.id === 'hierarchy:unreadable').length, 0);
  assert.ok(printed.some(line => /hierarchy-loaded 기록 실패\(다음 주기에 다시 본다\): disk I\/O error/.test(line)));
});

// 감시기가 마지막으로 읽은 관계표 원문(KDN-TODO-172). 인계 finish가 읽는 이름과 같다(tests/handover.test.mjs).
const SNAPSHOT = 'watch-hierarchy-snapshot.json';

// reload: 'signal'은 파일 바뀜 신호로 바로 읽는 길, 'cycle'은 주기마다 읽는 길만 쓴다.
async function snapshotRun(t, {reload, withText = true, blocked = false, freshHome = false}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-hier-snap-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const home = path.join(dir, 'home'), file = path.join(dir, 'hierarchy.json'), kept = path.join(home, SNAPSHOT);
  if (!freshHome) fs.mkdirSync(home);
  if (blocked) fs.mkdirSync(path.join(kept, 'x'), {recursive: true}); // 폴더 위로는 바꿔 끼울 수 없다
  const first = replace(file, {boss: '@user'});
  const rows = [], printed = [], controller = new AbortController();
  const loaded = () => rows.filter(e => e.kind === 'hierarchy-loaded').map(e => e.hash);
  let sleeps = 0, changed, firstKept = null, fire = null, changedFlag = false;
  await runWatch({
    home, floor: {list: () => [], read: () => ''}, readEntries: () => [...rows], readCards: () => [],
    intervalMs: 20, stallN: 100, parents: new Map(), routes: new Map(), superRole: null, hierarchyPath: file,
    loadHierarchy: () => {
      const text = fs.readFileSync(file, 'utf8');
      return {parents: parseHierarchy(JSON.parse(text)), path: file, hash: sha(text), ...(withText ? {text} : {})};
    },
    watchHierarchy: reload === 'signal'
      ? () => ({onChange: fn => { fire = fn; }, take: () => changedFlag, close: () => {}}) : null,
    record: e => rows.push({...e, t: new Date().toISOString()}),
    sendAlert: () => ({ok: true}), print: line => printed.push(line),
    spawn: () => ({status: 0, stdout: ''}), signal: controller.signal,
    sleep: async () => {
      if (++sleeps === 1) {
        if (!blocked && fs.existsSync(kept)) firstKept = fs.readFileSync(kept, 'utf8');
        changed = replace(file, {boss: '@user', added: 'boss'});
        if (reload === 'signal') { changedFlag = true; fire(); controller.abort(); }
      } else controller.abort();
    },
  });
  return {home, kept, first, changed, firstKept, printed, loaded: loaded(), rows};
}

for (const reload of ['signal', 'cycle']) {
  test(`감시기는 관계표를 읽을 때마다 읽은 원문 하나만 0600 파일로 남긴다(${reload})`, async t => {
    const w = await snapshotRun(t, {reload});
    assert.deepEqual(w.loaded, [sha(w.first), sha(w.changed)]);
    assert.equal(w.firstKept, w.first);
    assert.equal(fs.readFileSync(w.kept, 'utf8'), w.changed);
    assert.equal(sha(fs.readFileSync(w.kept, 'utf8')), w.loaded.at(-1), '사본 지문은 마지막 사건의 지문과 같다');
    assert.equal(fs.statSync(w.kept).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(w.home).filter(n => n.startsWith(SNAPSHOT)), [SNAPSHOT], '임시 파일이 남지 않는다');
    assert.ok(w.rows.every(e => !('text' in e)), '원문은 원장에 적지 않는다');
  });

  test(`사본을 못 써도 감시기는 관계표 기록과 순회를 이어간다(${reload})`, async t => {
    const w = await snapshotRun(t, {reload, blocked: true});
    assert.deepEqual(w.loaded, [sha(w.first), sha(w.changed)]);
    assert.equal(w.rows.filter(e => e.id === 'hierarchy:unreadable').length, 0);
    assert.equal(w.printed.filter(line => /관계표 사본 저장 실패/.test(line)).length, 2);
    assert.deepEqual(fs.readdirSync(w.home).filter(n => n.startsWith(SNAPSHOT)), [SNAPSHOT], '실패해도 임시 파일이 남지 않는다');
  });

  test(`홈 폴더가 아직 없어도 첫 읽기부터 사본을 남긴다(${reload})`, async t => {
    const w = await snapshotRun(t, {reload, freshHome: true});
    assert.equal(w.firstKept, w.first);
    assert.equal(fs.readFileSync(w.kept, 'utf8'), w.changed);
    assert.equal(fs.statSync(w.home).mode & 0o777, 0o700);
    assert.equal(w.printed.filter(line => /사본/.test(line)).length, 0);
  });

  test(`원문을 주지 않는 loadHierarchy면 사본을 쓰지 않는다(${reload})`, async t => {
    const w = await snapshotRun(t, {reload, withText: false});
    assert.deepEqual(w.loaded, [sha(w.first), sha(w.changed)]);
    assert.equal(fs.existsSync(w.kept), false);
    assert.equal(w.printed.filter(line => /사본/.test(line)).length, 0);
  });
}
