import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {pathToFileURL, fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';

delete process.env.TMUX;
delete process.env.TMUX_PANE;
const [root, scenario, mode = 'current'] = process.argv.slice(2);
const calls = [], scans = [], seen = [];
let found = false;
// 손잡이의 호출 시점 조회가 받은 종류 목록(null이면 전체 원장 배열)과, 정리 판정이 실제로 받은 사건의 종류.
globalThis.__pruneScan = kinds => { scans.push(kinds ? [...kinds] : null); };
globalThis.__pruneSeen = entries => seen.push(...new Set(entries.map(e => e.kind)));
globalThis.__pruneCount = () => calls.push('full');
registerHooks({load(url, context, next) {
  const loaded = next(url, context);
  if (!url.startsWith(pathToFileURL(path.join(root, 'src') + '/').href)) return loaded;
  let source = String(loaded.source);
  if (url.endsWith('/ledger-domains.mjs')) {
    const entry = /export function readLedgerState\(home,\{domain=null[^)]*\}=\{\}\) \{/;
    if (!entry.test(source)) throw new Error('readLedgerState counter entry not found');
    source = source.replace(entry, text => `${text} globalThis.__pruneCount();`);
    found = true;
  }
  if (url.endsWith('/hierarchy-prune.mjs')) {
    const before = 'const current = inspect(currentRead());';
    if (!source.includes(before)) throw new Error('locked snapshot entry not found');
    source = source.replace(before,
      `globalThis.__beforePruneRead?.(home);\n    ${before}\n    globalThis.__pruneSeen(current.snapshot.entries);`);
  }
  if (url.endsWith('/watch-ledger-query.mjs')) {
    const before = '    scan: kinds => use(';
    if (!source.includes(before)) throw new Error('scan entry not found');
    source = source.replace(before, '    scan: kinds => (globalThis.__pruneScan(kinds), false) || use(');
  }
  if (url.endsWith('/watch-runner.mjs')) {
    source = 'export async function runWatch(options) { globalThis.__pruneWatchOptions = options; }';
  }
  return {...loaded, source};
}});
const src = name => import(pathToFileURL(path.join(root, 'src', name)).href);
const {appendStream, storageVersion} = await src('storage.mjs');
const {createWatchStoreReaders} = await src('watch-store-cache.mjs');
const {createWatchMailReader} = await src('watch-mail-reader.mjs');
const {cycleReads} = await src('watch-reads.mjs');
const {pruneHierarchy, hierarchyCommand} = await src('hierarchy-prune.mjs');
const {runDailyHierarchyPrune} = await src('watch-prune.mjs');
const {createWatchPruner, cmdWatch} = await src('commands/watch.mjs');
const {floor} = await src('floor.mjs');
const {createWatchReplayMetrics} = await src('watch-replay-metrics.mjs');
const now = Date.parse('2026-11-15T12:00:00Z');
const at = days => new Date(now - days * 86400000).toISOString();
const canonical = result => {
  return {...result, file:'fixture', backup:result.backup ? 'backup' : null};
};

const table = {'fixture-top':'@user', 'fixture-leaf':'fixture-top', 'fixture-heir':'fixture-top'};

async function execute(current) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'prune-reads-'));
  process.env.KADAN_HOME = home;
  process.env.KADAN_NOTIFY = 'off';process.env.KADAN_WINDOW = 'none';
  const file = path.join(home, 'parents.json');
  fs.writeFileSync(file, JSON.stringify(table));
  const events = [{kind:'hierarchy-loaded', path:file, t:at(4)}];
  for (const role of Object.keys(table)) events.push(
    {kind:'start', role, panePid:10, t:at(4)}, {kind:'stop', role, t:at(3)});
  events.push({kind:'watch-cycle', by:'watch', t:at(2), timing:{unused:'large'}});
  events.push({kind:'watch-scope', by:'watch', t:at(2), scope:{unused:true}});
  events.push({kind:'watch-ai-request', by:'watch', role:'fixture-leaf', requestId:'fixture-request', t:at(2)});
  if (scenario === 'recent') events.push({kind:'start', role:'fixture-leaf', panePid:11, t:at(0.5)},
    {kind:'stop', role:'fixture-leaf', t:at(0.25)});
  if (scenario === 'pending') events.push({kind:'send', role:'fixture-leaf', taskId:'fixture/task',
    roleInstructions:{unused:true}, t:at(4)});
  if (scenario === 'broken') events.push({kind:'bad', broken:true, t:at(1)});
  for (const event of events) appendStream(home, 'ledger.jsonl', event);
  if (['open-card', 'pending', 'reopened-card'].includes(scenario)) {
    const card = {key:'fixture/task', id:'task', role:'fixture-leaf', status:'assigned',
      revision:1, at:at(4), title:'fixture', repoPath:root};
    appendStream(home, 'cards/fixture/task/events.jsonl', card);
    if (scenario === 'reopened-card') {
      appendStream(home, 'cards/fixture/task/events.jsonl', {...card, status:'done', revision:2, at:at(3)});
      appendStream(home, 'cards/fixture/task/events.jsonl', {...card, revision:3, at:at(1)});
    }
  }
  const workCases = ['work-handover', 'work-before', 'reassigned', 'reopened', 'fresh-handover'];
  if (workCases.includes(scenario)) {
    const work = {key:'fixture/work', owner:'fixture-leaf', turnOwner:'', status:'open',
      executions:[], mailRefs:[], revision:1, action:'create', at:at(scenario === 'work-before' ? 1 : 4)};
    appendStream(home, 'works/fixture/work/events.jsonl', work);
    appendStream(home, 'works/fixture/work/events.jsonl', {...work, revision:2, at:at(0.5),
      action:scenario === 'reopened' ? 'reopen' : 'update',
      ...(scenario === 'reassigned' ? {ownerAssignedAt:at(1)} : {})});
    if (scenario !== 'fresh-handover') appendStream(home, 'ledger.jsonl', {
      kind:'handover', phase:'transferred', from:'fixture-leaf', to:'fixture-heir', taskIds:[], t:at(2),
    });
  }
  const live = scenario === 'alive' ? [{session:'kadan-fixture-leaf', pid:10}] : [];
  floor.list = () => live;
  const stores = createWatchStoreReaders(home);
  // commands/watch.mjs의 연결과 같다: 수집도 reads를 거쳐 카드·업무를 읽는다.
  const reader = createWatchMailReader(home, null,
    {readCards:() => reads.readCards(), readWorks:() => reads.readWorks()});
  const reads = cycleReads({readEntries:reader.readEntries, readCards:stores.cards.read,
    readWorks:stores.works.read, version:() => storageVersion(home)});
  let warmError;
  let stale;
  try { stale = {entries:reads.readEntries(), cards:reads.readCards(), works:reads.readWorks()}; }
  catch (error) { warmError = error; }
  const supplied = mode === 'stale' ? {readEntries:() => stale.entries,
    readCards:() => stale.cards, readWorks:() => stale.works} : mode === 'latest-only'
      ? {...reads, readWorks:() => reads.readWorks().map(({history, ...work}) => work)} : reads;
  const metrics = createWatchReplayMetrics();
  const records = [];
  let appended = false;
  globalThis.__beforePruneRead = destination => {
    if (!scenario.startsWith('fresh-') || appended || destination !== home) return;
    appended = true;
    const event = scenario === 'fresh-start'
      ? {kind:'start', role:'fixture-leaf', panePid:99, t:new Date(now).toISOString()}
      : {kind:'handover', phase:'transferred', from:'fixture-leaf', to:'fixture-heir',
        taskIds:[], t:new Date(now).toISOString()};
    const child = spawnSync(process.execPath, [fileURLToPath(new URL('./prune-append.mjs', import.meta.url)),
      home, JSON.stringify(event)], {encoding:'utf8', env:process.env});
    assert.equal(child.status, 0, child.stderr);
  };
  calls.length = scans.length = seen.length = 0;
  let result, detail, attempts = 0, nextCycle;
  const legacy = options => pruneHierarchy({...options, home, floor, file, apply:true, now:() => now});
  if (['preview', 'no-file', 'cli'].includes(scenario)) {
    result = hierarchyCommand(['prune'], scenario === 'preview' ? {file} :
      scenario === 'no-file' ? {apply:true} : {apply:true, file}, {home, floor});
  } else {
    const prune = current ? createWatchPruner(supplied, {home, selectedFloor:floor}) : legacy;
    if (current && scenario === 'missing-lists') {
      supplied.readEntries = () => { throw new Error('fixture unavailable'); };
    }
    const daily = (entries, at) => runDailyHierarchyPrune({entries, now:at, file, prune:args => {
      attempts++;
      const value = prune(args);detail = value;return value;
    }, record:row => records.push(row), metrics});
    result = daily([], now);
    // 실패도 기록으로 남아 24시간 시계를 시작한다: 한 시간 뒤 주기는 다시 시도하지 않아야 한다.
    if (scenario === 'broken') {
      nextCycle = daily(records.map(row => ({...row, t:new Date(now).toISOString()})), now + 3600000);
    }
  }
  if (!found) throw new Error('Full-read counter did not find its entry');
  const record = records[0];
  const backup = record?.backup ?? result?.backup;
  const output = {reads:calls.length, scans:[...scans], seen:[...new Set(seen)].sort(),
    result:canonical(result), records:records.map(canonical),
    plan:detail ? canonical(detail) : null,
    backup:backup ? {content:fs.readFileSync(backup, 'utf8'), mode:fs.statSync(backup).mode & 0o777} : null,
    table:JSON.parse(fs.readFileSync(file, 'utf8')), pruneMetric:metrics.snapshot().replay.prune,
    warmError:!!warmError};
  // canonical은 file을 덮고 빈 backup을 null로 바꾼다. 손상 경우는 다듬기 전 값과 홈에 실제로 생긴 백업 파일을 본다.
  if (scenario === 'broken') {
    const backups = fs.readdirSync(home, {recursive:true})
      .filter(name => path.basename(name).startsWith('parents.json.before-prune-'));
    Object.assign(output, {attempts, nextCycle, raw:{file, result, records, backups}});
  }
  // runDaily returns the same event shape; full plan comparison lives in the pure fixture tests.
  return output;
}

if (scenario === 'connection') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'prune-wire-'));
  process.env.KADAN_HOME = home;process.env.KADAN_WINDOW = 'none';
  const file = path.join(home, 'parents.json');fs.writeFileSync(file, '{}');
  floor.list = () => [];
  const print = console.log;console.log = () => {};
  await cmdWatch([], {hierarchy:file});console.log = print;
  assert.equal(typeof globalThis.__pruneWatchOptions.pruneHierarchy, 'function');
  // 인계 finish가 볼 사본은 이 원문으로 쓴다(KDN-TODO-172).
  assert.equal(globalThis.__pruneWatchOptions.loadHierarchy().text, fs.readFileSync(file, 'utf8'));
  const result = globalThis.__pruneWatchOptions.pruneHierarchy({file, now});
  assert.equal(result.removeCount, 0);assert.equal(calls.length, 0);assert.ok(found);
  console.log(JSON.stringify({connected:true, reads:calls.length}));
} else {
  const legacy = await execute(false);
  const current = await execute(true);
  if (scenario === 'missing-lists') {
    assert.match(current.records[0].error, /unavailable/);
    assert.equal(current.result.applied, false);
    assert.equal(current.reads, 0);
  } else if (scenario === 'broken') {
    // 안전 칸은 정해 둔 값으로 본다: 기록 만들기(runDailyHierarchyPrune)는 두 길이 함께 쓰므로 서로 비교만 하면
    // 그쪽이 틀려도 둘이 똑같이 틀려 통과한다. 오류 문구만 두 길이 달라도 된다(문구로 갈라지는 코드 없음).
    for (const [name, value] of Object.entries({legacy, current})) {
      const failed = {kind:'hierarchy-prune', by:'watch', file:value.raw.file, applied:false,
        removeCount:null, retainCount:null, backup:null};
      const safe = ({error, ...rest}) => {
        assert.ok(typeof error === 'string' && error, `broken error: ${name}`);
        return rest;
      };
      assert.deepEqual(value.raw.records.map(safe), [failed], `broken safe record: ${name}`);
      assert.deepEqual(safe(value.raw.result), failed, `broken safe result: ${name}`);
      assert.deepEqual(value.raw.backups, [], `broken backup files: ${name}`);
      assert.equal(value.plan, null, `broken plan: ${name}`);
      assert.deepEqual(value.table, table, `broken table: ${name}`);
      assert.equal(value.attempts, 1, `broken retry: ${name}`);
      assert.equal(value.nextCycle, null, `broken next cycle: ${name}`);
    }
    // 위에 적지 않은 칸도 비용·오류 문구를 빼고 두 길이 같아야 한다.
    const comparable = ({reads, scans, seen, pruneMetric, result, records, raw, ...rest}) => rest;
    assert.deepEqual(comparable(current), comparable(legacy), 'broken equivalent outcome');
    assert.ok(legacy.reads >= 1);
    assert.equal(current.reads, 0);
  } else {
    const withoutCosts = ({reads, scans, seen, pruneMetric, ...rest}) => rest;
    assert.deepEqual(withoutCosts(current), withoutCosts(legacy), `fresh/equivalent plan: ${scenario}`);
    const manual = ['preview', 'no-file', 'cli'].includes(scenario);
    assert.equal(legacy.reads, scenario === 'preview' ? 1 : 2);
    assert.equal(current.reads, manual ? legacy.reads : 0);
    if (!manual && mode === 'current') {
      // 검수 지적(라운드 14): 감시 정리는 종류를 주지 않는 조회로 원장 전체 배열을 만들지 않는다. 정리 판정이 읽는 종류만 읽는다.
      const kinds = ['start', 'stop', 'alert', 'send', 'done', 'plan', 'handover'];
      assert.deepEqual(current.scans, [kinds], `prune scan kinds: ${scenario}`);
      assert.ok(current.seen.length > 0 && current.seen.every(name => kinds.includes(name)),
        `prune seen: ${current.seen}`);
      for (const name of ['watch-cycle', 'watch-scope', 'watch-ai-request']) {
        assert.ok(legacy.seen.includes(name), name);
      }
    }
  }
  console.log(JSON.stringify({scenario, legacyReads:legacy.reads, currentReads:current.reads,
    table:current.table, metric:current.pruneMetric, records:current.records,
    matched:scenario !== 'missing-lists'}));
}
