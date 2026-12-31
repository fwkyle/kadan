// Why: 점·공백이 든 폴더에서 옛 `kadan super`는 정규화하지 않은 이름(`qa.app-슈퍼감독`)으로 역할을 띄웠다. 그 뒤로 옛 이름은
// "정확하지 않은 이름"으로, 정규화한 이름은 "역할 이름 충돌"로 거절되어 같은 대화로 재우고 깨울 수 없었다.
// 새로 띄울 때는 정규화한 이름을 쓰고, 이미 옛 이름으로 적힌 슈퍼감독은 원장에 적힌 그 이름으로 계속 다룬다.
// 실제 왕복은 격리 홈·격리 tmux 소켓과 가짜 실행기만 쓴다(운영 이름·운영 소켓 없음).
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {planSuper} from '../src/commands/super.mjs';
import {planTake} from '../src/take-plan.mjs';
import {canonicalRoleName} from '../src/cli-basics.mjs';
import {ledgerHome, appendLedger, readLedger} from '../src/ledger.mjs';
import {tmuxFloor, tmux} from '../src/floor-tmux.mjs';
import {resolveFrom, pickUnusedSuccessorRole, planRefresh, createRefreshCommand, REFRESH_USAGE} from '../src/refresh-plan.mjs';
import {Handover} from '../src/handover.mjs';
import {HandoverRunner, isSource} from '../src/handover-runner.mjs';
import {settingsWith} from './helpers/runner-table.mjs';

const OLD = 'qa.app-슈퍼감독', NEW = 'qa-app-슈퍼감독', SESSION = `kadan-${NEW}`;
const start = (role, cwd, extra = {}) => ({kind: 'start', floor: 'tmux', role, session: `kadan-${canonicalRoleName(role)}`, cwd,
  roleProfile: 'super', cmd: 'claude --model m-1', panePid: 100, ...extra});
const plan = (cwd, entries = [], alive = []) => planSuper({cwd, home: '/nonexistent-kadan-home', entries,
  alive: name => alive.includes(name), livePid: () => 100, rootOf: dir => dir});

test('super: 점·공백이 든 폴더는 정규화한 이름으로 새로 띄운다', () => {
  for (const [folder, role] of [['qa.app', NEW], ['qa app', NEW], ['qa-app', NEW], ['qa_app', 'qa_app-슈퍼감독'], ['...', '슈퍼감독']]) {
    const r = plan(`/w/${folder}`);
    assert.deepEqual([r.action, r.role], ['start', role], folder);
    assert.equal(canonicalRoleName(r.role), r.role, folder);
    assert.equal(planTake({plan: r}).role, role, `같은 판정을 쓰는 kadan take: ${folder}`);
  }
});

test('super: 옛 이름으로 띄운 기록이 있으면 살아 있을 때 붙고, 꺼졌으면 그 이름으로 다시 띄운다', () => {
  const entries = [start(OLD, '/w/qa.app')];
  const live = plan('/w/qa.app', entries, [SESSION]);
  assert.deepEqual([live.action, live.target.role], ['attach', OLD]);
  const dead = plan('/w/qa.app', [...entries, {kind: 'stop', role: OLD, session: SESSION}]);
  assert.deepEqual([dead.action, dead.role], ['start', OLD], '정규화한 이름으로 띄우면 시작이 이름 충돌로 막힌다');
});

test('super: 이름이 다른 폴더(qa-app)는 옛 qa.app의 이름을 물려받지 않는다', () => {
  const entries = [start(OLD, '/w/qa.app')];
  assert.equal(plan('/w/qa-app', entries).role, NEW);
  assert.deepEqual([plan('/w/qa-app', entries, [SESSION]).action, plan('/w/qa-app', entries, [SESSION]).reason], ['conflict', 'other-root']);
});

// ---- 실제 CLI + 격리 tmux ----
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const ID = '0197aaaa-1111-4222-8333-444455556666';
const wait = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const until = (check, what) => { for (let i = 0; i < 400 && !check(); i++) wait(50); assert.ok(check(), `기다렸지만 되지 않음: ${what}`); };
const skip = spawnSync('tmux', ['-V']).status !== 0;

function world(t, tag) {
  const home = ledgerHome(), saved = {};
  const work = fs.realpathSync(fs.mkdtempSync('/tmp/kls-')), repo = path.join(work, 'qa.app');
  fs.mkdirSync(repo);
  fs.mkdirSync(path.join(work, 'qa-app'));
  for (const [key, value] of Object.entries({KADAN_SOCKET: `kls${process.pid}${tag}`, TMUX_TMPDIR: work, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8'})) {
    saved[key] = process.env[key]; process.env[key] = value;
  }
  t.after(() => {
    console.error(`격리 tmux 소켓 종료: ${process.env.KADAN_SOCKET}`);
    tmux(['kill-server']);
    fs.rmSync(work, {recursive: true, force: true, maxRetries: 20, retryDelay: 100});
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  });
  const sessions = path.join(work, 'c/sessions'), locks = path.join(work, 'c/thread-writer-locks'), ready = path.join(work, 'ready');
  for (const dir of [sessions, locks]) fs.mkdirSync(dir, {recursive: true});
  const files = [path.join(sessions, `rollout-2026-11-10T16-35-00-${ID}.jsonl`), path.join(locks, `${ID}.lock`)];
  for (const file of files) fs.writeFileSync(file, '{}');
  // 가짜 codex: 대화 파일을 열어 둔 채 빈 입력창을 보이고, 받은 인자와 KADAN_ROLE을 남긴다. 창이 닫히면 스스로 끝난다.
  const fake = path.join(work, 'codex');
  fs.writeFileSync(fake, `#!${process.execPath}
const fs=require('fs');for(const f of ${JSON.stringify(files)})fs.openSync(f,'r');
console.log('›');fs.writeFileSync(${JSON.stringify(ready)},JSON.stringify({argv:process.argv.slice(2),role:process.env.KADAN_ROLE}));
const ask=${JSON.stringify(ready + '.ask')};
const pp=process.ppid;setInterval(()=>{try{process.kill(pp,0)}catch{process.exit(0)}
if(fs.existsSync(ask)){const a=JSON.parse(fs.readFileSync(ask,'utf8'));fs.unlinkSync(ask);
const r=require('child_process').spawnSync(process.execPath,[${JSON.stringify(cli)},...a.args],{encoding:'utf8',env:{...process.env,...a.env}});
fs.writeFileSync(ask+'.out',JSON.stringify({status:r.status,stderr:r.stderr}));}},200);`, {mode: 0o700});
  fs.writeFileSync(path.join(home, 'runner-settings.json'), JSON.stringify(settingsWith({codex: {
    spawn: `${fake} --model {model} -c e={effort}`, resume: `${fake} --model {model} -c e={effort} resume {conversation}`,
    models: [{model: 'test-model', efforts: ['low']}],
    conversation: {kind: 'open-file', pattern: '/sessions/rollout-[0-9T-]+-([0-9a-f-]{36})\\.jsonl$', evidence: ['/thread-writer-locks/([0-9a-f-]{36})\\.lock$']}}})));
  const cmd = `${fake} --model test-model -c e=low`;
  const launch = (role, profile = 'super') => {
    const session = `kadan-${canonicalRoleName(role)}`;
    const made = tmuxFloor.create({session, role, cwd: repo, cmd});
    appendLedger({kind: 'start', floor: 'tmux', role, session, cwd: repo, cmd, roleProfile: profile, by: 'test', ...made});
    until(() => fs.existsSync(ready), '가짜 실행기가 떴다');
    return session;
  };
  const kadan = (...args) => kadanAs('', ...args);
  const kadanAs = (caller, ...args) => kadanIn(repo, caller, ...args);
  const kadanIn = (cwd, caller, ...args) => {
    fs.rmSync(ready, {force: true});
    const r = spawnSync(process.execPath, [cli, ...args], {cwd, encoding: 'utf8', timeout: 60000,
      env: {...process.env, KADAN_WINDOW: 'none', KADAN_FLOOR: 'tmux', KADAN_ROLE: caller, KADAN_NOTIFY: 'off', KADAN_ALT_CHECK_MS: '0'}});
    return {...r, all: r.stdout + r.stderr};
  };
  // 그 역할의 세션 안에서 명령을 친다(KADAN_ROLE은 caller).
  const inPane = (caller, ...args) => {
    const env = Object.fromEntries(['KADAN_HOME', 'KADAN_SOCKET', 'TMUX_TMPDIR', 'PATH', 'KADAN_TEST_RUN'].filter(k => process.env[k]).map(k => [k, process.env[k]]));
    fs.rmSync(`${ready}.ask.out`, {force: true});
    fs.writeFileSync(`${ready}.tmp`, JSON.stringify({args, env: {...env, KADAN_WINDOW: 'none', KADAN_FLOOR: 'tmux', KADAN_NOTIFY: 'off', KADAN_ROLE: caller}}));
    fs.renameSync(`${ready}.tmp`, `${ready}.ask`);
    until(() => fs.existsSync(`${ready}.ask.out`) && fs.readFileSync(`${ready}.ask.out`, 'utf8'), '세션 안 명령의 결과');
    return JSON.parse(fs.readFileSync(`${ready}.ask.out`, 'utf8'));
  };
  const seen = () => { until(() => fs.existsSync(ready) && fs.readFileSync(ready, 'utf8'), '다시 뜬 가짜 실행기'); return JSON.parse(fs.readFileSync(ready, 'utf8')); };
  const rows = session => readLedger(home).filter(e => e.session === session && (e.kind === 'start' || e.kind === 'stop'));
  const other = (...args) => kadanIn(path.join(work, 'qa-app'), '', ...args); // 정규화하면 같은 이름이 되는 다른 폴더
  return {launch, kadan, kadanAs, inPane, other, seen, rows};
}

for (const [tag, given] of [['old', OLD], ['new', NEW]]) {
  test(`실제 CLI(${given}로 부름): 옛 이름 슈퍼감독의 restart → sleep → wake가 같은 대화로 이어지고 원장 이름이 갈라지지 않는다`, {skip}, t => {
    const w = world(t, tag);
    w.launch(OLD);
    const restarted = w.kadan('restart', given);
    assert.equal(restarted.status, 0, restarted.all);
    assert.equal(w.seen().argv.includes(ID), true);
    const slept = w.kadan('sleep', given);
    assert.equal(slept.status, 0, slept.all);
    assert.equal(tmuxFloor.alive(SESSION), false);
    assert.equal(w.rows(SESSION).at(-1).sleep, true);
    const woken = w.kadan('wake', given);
    assert.equal(woken.status, 0, woken.all);
    const again = w.seen();
    // 세션 안의 KADAN_ROLE은 예전부터 세션 이름에서 만든다(floor-tmux.mjs). 그래서 옛 이름 역할도 정규화한 값을 받는다.
    assert.deepEqual([again.argv.includes(ID), again.role], [true, NEW]);
    assert.deepEqual([...new Set(w.rows(SESSION).map(e => e.role))], [OLD]);
    // 꺼진 뒤 다시 `kadan super`: 이름 충돌 없이 새 세션이 뜬다.
    assert.equal(w.kadan('stop', OLD).status, 0);
    const reborn = w.kadan('super', '--as', 'codex:test-model:low');
    assert.equal(reborn.status, 0, reborn.all);
    assert.equal(tmuxFloor.alive(SESSION), true);
    assert.equal(w.rows(SESSION).at(-1).role, OLD);
  });
}

test('실제 CLI: 슈퍼감독이 아닌 역할의 다른 이름은 지금처럼 거절하고 세션을 건드리지 않는다', {skip}, t => {
  const w = world(t, 'other');
  const session = w.launch('qa.b', 'worker');
  for (const name of ['qa.b', 'qa-b', 'qa b']) {
    for (const command of ['restart', 'sleep', 'wake']) assert.notEqual(w.kadan(command, name).status, 0, `${command} ${name}`);
  }
  assert.equal(tmuxFloor.alive(session), true);
  assert.equal(w.rows(session).length, 1);
  // 옛 슈퍼감독 자리도 원장에 적힌 이름·정규화한 이름 말고 다른 글자(qa app)는 받지 않는다.
  w.launch(OLD);
  const before = w.rows(SESSION).length; // 이 파일의 시험은 격리 원장 하나를 함께 쓴다
  for (const command of ['restart', 'sleep', 'wake']) assert.notEqual(w.kadan(command, 'qa app-슈퍼감독').status, 0, command);
  assert.equal(w.rows(SESSION).length, before);
});

test('실제 CLI: qa.app에서 띄워 재운 슈퍼감독은 qa-app의 kadan super가 덮어쓰지 못하고, 그대로 깨어난다', {skip}, t => {
  const w = world(t, 'back'), fresh = ['super', '--as', 'codex:test-model:low'];
  if (w.rows(SESSION).at(-1)?.role === OLD) w.launch(NEW); // 앞 시험들이 같은 격리 원장에 남긴 옛 이름 세대를 새 이름 세대로 잇는다
  else assert.equal(w.kadan(...fresh).status, 0);
  assert.equal(w.seen().role, NEW);
  const slept = w.kadan('sleep', NEW);
  assert.equal(slept.status, 0, slept.all);
  const before = w.rows(SESSION).length;
  const refusedStart = w.other(...fresh);
  assert.notEqual(refusedStart.status, 0, refusedStart.all);
  assert.match(refusedStart.stderr, /꺼져 있는 kadan-qa-app-슈퍼감독과 겹친다[\s\S]*kadan wake qa-app-슈퍼감독/);
  assert.equal(w.rows(SESSION).length, before, '새 시작 기록이 없다');
  const woken = w.kadan('wake', NEW);
  assert.equal(woken.status, 0, woken.all);
  assert.equal(w.seen().argv.includes(ID), true, '같은 대화로 깨어난다');
});

test('실제 CLI: 자기 세션 잠재우기를 넘겨받은 프로세스는 옛 슈퍼감독만 받고 모르는 이름은 그대로 거절한다', {skip}, t => {
  const w = world(t, 'tail');
  w.launch(OLD);
  const body = role => JSON.stringify({role, parentPid: 999999});
  const refusedTail = w.kadan('sleep', '../../x', '--self-stop-tail', body('../../x'));
  assert.notEqual(refusedTail.status, 0);
  assert.match(refusedTail.stderr, /끄지 않았다/);
  const slept = w.kadan('sleep', OLD, '--self-stop-tail', body(OLD));
  assert.equal(slept.status, 0, slept.all);
  assert.equal(w.rows(SESSION).at(-1).sleep, true);
  // 가짜 실행기는 대화 파일을 확인할 수 없어 경고가 남으므로 기록 파일을 지우지 않는다(KDN-TODO-464). 파일 이름은 정규화한 세션 이름이다.
  const dir = path.join(ledgerHome(), 'diagnostics'), logs = fs.readdirSync(dir).filter(name => name.startsWith('self-stop-'));
  assert.deepEqual(logs, [`self-stop-${SESSION}-999999.log`]);
  assert.match(fs.readFileSync(path.join(dir, logs[0]), 'utf8'), /"step":"out","text":"경고\(stored-unchecked\)/);
});

test('실제 CLI: 옛 이름 슈퍼감독도 자기 세션 안에서는 restart할 수 없고, KADAN_ROLE만 같은 바깥 명령은 막지 않는다', {skip}, t => {
  const w = world(t, 'self');
  w.launch(OLD);
  const before = w.rows(SESSION).length;
  for (const given of [OLD, NEW]) for (const caller of [NEW, '다른-역할']) {
    const r = w.inPane(caller, 'restart', given);
    assert.notEqual(r.status, 0, `${caller} → ${given}`);
    assert.match(r.stderr, /자기 자신은 restart할 수 없다/);
  }
  assert.equal(tmuxFloor.alive(SESSION), true);
  assert.equal(w.rows(SESSION).length, before);
  const outside = w.kadanAs(NEW, 'restart', OLD);
  assert.equal(outside.status, 0, outside.all);
  assert.equal(w.seen().argv.includes(ID), true);
});

// ---- 교대(refresh)와 인계 본체 ----
test('refresh: 옛 이름 슈퍼감독을 선임으로 받고(자동·옛 이름·정규화한 이름) 후임은 정규화한 이름이다', () => {
  const base = {cwd: '/w/qa.app', home: '/nonexistent-kadan-home', entries: [start(OLD, '/w/qa.app')], alive: name => name === SESSION,
    livePid: () => 100, rootOf: dir => dir};
  for (const argv of [[], [OLD], [NEW]]) assert.equal(resolveFrom({...base, argv}).from, OLD, JSON.stringify(argv));
  assert.equal(pickUnusedSuccessorRole({from: OLD, roleProfile: 'super', entries: base.entries}), `${NEW}-2`);
  const worker = {...base, entries: [start(OLD, '/w/qa.app', {roleProfile: 'worker'})]};
  assert.throws(() => resolveFrom({...worker, argv: [OLD]}), error => error.code === REFRESH_USAGE && /쓸 수 없는 선임 이름/.test(error.message));
});

function handoverWorld(profile = 'super') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-legacy-handover-'));
  const hierarchy = path.join(home, 'parents.json'), context = path.join(home, 'context.md');
  fs.writeFileSync(hierarchy, JSON.stringify({[OLD]: '@user', 'qa-작업자': OLD}));
  fs.writeFileSync(context, '기준');
  const rows = [start(OLD, home, {panePid: 10, roleProfile: profile, cmd: 'codex'})], live = new Map([[SESSION, 10]]), stops = [], env = {};
  const h = new Handover({readTable: () => new Map([[process.pid, {ppid: 1}]]), home, env, readEntries: () => rows, record: e => rows.push(e), sleep: () => {}, watchAlive: () => true, send: () => {},
    floor: {name: 'tmux', alive: s => live.has(s), pid: s => live.get(s), stop: s => { stops.push(s); live.delete(s); }},
    start: (role, cmd, cwd) => { live.set(`kadan-${role}`, 30); rows.push({kind: 'start', role, session: `kadan-${role}`, panePid: 30, cmd, cwd}); }});
  const begin = (from, to) => h.begin(from, {to, hierarchy, context, atBoundary: true});
  return {home, hierarchy, context, rows, live, stops, env, h, begin};
}

test('인계 본체: 옛 이름 슈퍼감독에서 정규화한 후임으로 끝까지 넘기고, 끄는 세션은 실제 세션이다', () => {
  const w = handoverWorld(), to = `${NEW}-2`;
  const s = w.begin(OLD, to);
  assert.equal(s.phase, 'prepared');
  w.env.KADAN_ROLE = to;
  const receipt = path.join(w.home, 'receipt.json');
  fs.writeFileSync(receipt, JSON.stringify({taskIds: s.taskIds, evidencePaths: [w.context], nextAction: '이어서 진행'}));
  w.h.accept(s.id, receipt);
  w.env.KADAN_ROLE = '비서'; // 이름이 아니라 실제 세션(선임 pane PID 10)으로 판단한다
  w.h.readTable = () => new Map([[process.pid, {ppid: 10}], [10, {ppid: 1}]]);
  assert.throws(() => w.h.finish(s.id, {timeout: 0}), /선임 자기 종료 금지/);
  w.h.readTable = () => new Map([[process.pid, {ppid: 1}]]);
  assert.deepEqual(w.stops, []);
  w.env.KADAN_ROLE = '비서';
  const loaded = () => w.rows.push({kind: 'hierarchy-loaded', path: w.hierarchy, pid: 100, hash: w.h.graph(w.hierarchy).hash});
  loaded();
  w.h.finish(s.id, {timeout: 0});
  loaded();
  assert.equal(w.h.finish(s.id, {timeout: 0}).phase, 'complete');
  assert.deepEqual(w.stops, [SESSION]);
  assert.deepEqual(JSON.parse(fs.readFileSync(w.hierarchy, 'utf8')), {[to]: '@user', 'qa-작업자': to});
  const stop = w.rows.findLast(e => e.kind === 'stop');
  assert.deepEqual([stop.role, stop.session], [OLD, SESSION]);
});

test('refresh 전체 계획 → 인계: 옛 이름 선임의 계획(관계표 줄·후임 이름)이 그대로 인계 시작까지 이어진다', () => {
  for (const argv of [[], [OLD], [NEW]]) {
    const w = handoverWorld();
    w.rows.push({kind: 'hierarchy-loaded', path: w.hierarchy, pid: 100, by: 'watch'});
    const deps = {cwd: w.home, home: '/nonexistent-kadan-home', entries: w.rows, alive: name => w.live.has(name), livePid: name => w.live.get(name),
      rootOf: () => '/w/qa.app', watchAlive: () => true, watchPids: () => [100], readSettings: () => null, cards: () => [], openTasks: () => 0};
    const seen = planRefresh({argv, flags: {}, commandName: 'refresh', deps});
    assert.match(seen.preview, new RegExp(`${OLD}[\\s\\S]*${NEW}-2`));
    const {ready, plan: made} = planRefresh({argv, flags: {'at-boundary': true, context: w.context}, commandName: 'refresh', deps});
    assert.deepEqual([ready, made.from, made.to, made.roleProfile, made.hierarchy.path], [true, OLD, `${NEW}-2`, 'super', w.hierarchy]);
    assert.equal(w.h.begin(made.from, {to: made.to, hierarchy: made.hierarchy.path, context: made.context, atBoundary: true}).phase, 'prepared');
  }
});

test('swap 자동 교대: 옛 이름 선임이 자기 세션에서 준비·시작하면 후임을 띄우기 전에 거절하고, 다른 역할은 그대로 된다', () => {
  for (const [caller, refusedToStart] of [[OLD, true], [NEW, true], ['qa-app-감독', false], ['', false]]) {
    const w = handoverWorld(), spawned = [];
    const runner = new HandoverRunner(w.h, {notify: () => {}, spawnProcess: (...args) => { spawned.push(args); return {pid: 1, on() {}, unref() {}}; }});
    w.env.KADAN_ROLE = caller;
    if (refusedToStart) {
      assert.throws(() => runner.prepare(OLD, {notify: '비서'}), /선임 자기 종료 금지/, caller);
      // 준비를 건너뛴 설정이 와도 시작에서 막는다.
      const s = w.begin(OLD, `${NEW}-2`);
      assert.throws(() => runner.start(s.id, {initiator: caller, target: {role: '비서', transport: 'mailbox'}}), /선임 자기 종료 금지/, caller);
      assert.deepEqual(spawned, []);
    } else assert.equal(runner.prepare(OLD, {notify: '비서'}).initiator, caller);
    assert.deepEqual(w.stops, []);
  }
});

test('swap의 선임 자신 판정은 공용 이름 정규화와 같은 규칙이다', () => {
  const names = [OLD, NEW, 'qa app-슈퍼감독', 'qa_app-슈퍼감독', ' qa-app-슈퍼감독 ', '-qa-app-슈퍼감독-', 'qa🙂-감독', 'qa/../x', '...', 'x'];
  for (const a of names) for (const b of names) {
    assert.equal(isSource(a, b), canonicalRoleName(a) === canonicalRoleName(b), `${a} / ${b}`);
  }
  for (const caller of ['', undefined]) assert.equal(isSource(caller, OLD), false);
});

test('refresh 명령: 옛 이름 선임이 자기 창에서 자동 교대를 시작하면 후임을 띄우기 전에 거절하고, --manual은 받는다', t => {
  const w = handoverWorld(), begun = [];
  w.rows.push({kind: 'hierarchy-loaded', path: w.hierarchy, pid: 100, by: 'watch'});
  const deps = () => ({cwd: w.home, home: '/nonexistent-kadan-home', entries: w.rows, alive: name => w.live.has(name), livePid: name => w.live.get(name),
    rootOf: () => '/w/qa.app', watchAlive: () => true, watchPids: () => [100], readSettings: () => null, cards: () => [], openTasks: () => 0});
  // 거절은 실제 인계 실행기의 prepare가 한다. 후임을 띄우는 begin과 그 뒤만 가짜다.
  const createRunner = () => {
    const h = {env: process.env, now: () => 0, begin: from => { begun.push(from); return {id: 'x'}; }};
    return Object.assign(new HandoverRunner(h), {start: () => ({}), status: () => ({})});
  };
  const run = createRefreshCommand({commandName: 'refresh', deps, createRunner, log: () => {}});
  const saved = process.env.KADAN_ROLE;
  t.after(() => { if (saved === undefined) delete process.env.KADAN_ROLE; else process.env.KADAN_ROLE = saved; });
  process.env.KADAN_ROLE = NEW;
  const flags = {'at-boundary': true, context: w.context};
  assert.throws(() => run([], flags), /선임 자기 종료 금지/);
  assert.deepEqual(begun, []);
  run([], {...flags, manual: true});
  process.env.KADAN_ROLE = '비서';
  run([], flags);
  assert.deepEqual(begun, [OLD, OLD]);
});

test('인계 본체: 슈퍼감독 기록이 아닌 옛 이름·기록 없는 이름·정규화하지 않은 후임은 그대로 거절한다', () => {
  const refuse = (w, from, to) => { assert.throws(() => w.begin(from, to), /유효 역할명/); assert.deepEqual(w.stops, []); };
  refuse(handoverWorld('worker'), OLD, `${NEW}-2`);
  refuse(handoverWorld(), 'qa app-슈퍼감독', `${NEW}-2`);
  refuse(handoverWorld(), OLD, 'qa.app-슈퍼감독-2');
});
