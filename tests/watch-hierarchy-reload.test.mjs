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

test('주기가 60초여도 관계표를 바꿔 끼우면 1초 안에 새 해시로 hierarchy-loaded 1회, 감시 개요는 matched', async t => {
  const w = start(t);
  assert.ok(await until(() => w.loaded().length === 1 && w.sleeps() === 1), '첫 주기가 관계표를 읽고 대기에 들어간다');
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
  assert.ok(await until(() => w.loaded().length === 1 && w.sleeps() === 1));
  let last;
  for (let i = 0; i < 5; i++) { last = replace(w.file, {boss: '@user', [`w${i}`]: 'boss'}); await wait(20); }
  assert.ok(await until(() => w.loaded().length >= 2, 1000));
  await wait(DEBOUNCE_MS * 3);
  assert.equal(w.loaded().length, 2, '여러 명이 잇달아 등록해도 한 번만 남긴다');
  assert.equal(w.loaded().at(-1).hash, sha(last));
  replace(w.file, last);
  await wait(DEBOUNCE_MS * 4);
  assert.equal(w.loaded().length, 2, '같은 해시면 다시 남기지 않는다');
  replace(w.file, '{"boss": ');
  await wait(DEBOUNCE_MS * 4);
  assert.equal(w.loaded().length, 2, '깨진 관계표는 기록하지 않는다');
  assert.ok(w.printed.some(line => /관계표 즉시 읽기 실패/.test(line)));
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
  assert.ok(await until(() => w.loaded().length === 1 && w.sleeps() === 1));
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
