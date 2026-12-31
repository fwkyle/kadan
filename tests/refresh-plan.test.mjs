// 감독 교대 앞단(refresh-plan.mjs)과 인계 실행기 --as 지원. 레포·역할·모델 이름은 모두 가짜다.
// 바닥·감시기·원장은 주입한 값만 쓴다(실제 세션·감시기·운영 홈을 읽지 않는다). 인계 본체(handover.mjs)는 부르지 않는다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {isSupervisorActor} from '../src/actors.mjs';
import {readSettings} from '../src/runner-settings.mjs';
import {createHandoverRunner, handoverStartArgs} from '../src/commands/handover.mjs';
import {spawn, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {COMMANDS, LEGACY_ALIASES, WINDOW_NOTICE_COMMANDS} from '../src/cli.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {watchProcessName} from '../src/watch-system.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {adoptCommand} from '../src/adopt.mjs';
import {commandWords} from '../src/ai-identity.mjs';
import {CONTEXT_CANDIDATE_LIMIT, REFRESH_USAGE, collectCandidateContextDocs, createRefreshCommand, freshSessionCommand,
  liveRefreshDeps, pickUnusedSuccessorRole, planRefresh, refreshCommandLine, resolveFrom, resolveLiveWatchHierarchy, resolveRefreshAs} from '../src/refresh-plan.mjs';
import {asHome, asSettings} from './helpers/start-as-fixture.mjs';

const refused = (fn, pattern) => assert.throws(fn, error => error.code === REFRESH_USAGE && error.exitCode === 2 && pattern.test(error.message));
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-refresh-')));
const HOME = '/nonexistent-kadan-home';
const ROOT = '/w/sample-repo';
const fakeRoot = dir => (dir ? dir.replace(/\/sub$/, '') : null);
const SUPER = 'sample-repo-슈퍼감독';
const superStart = (role = SUPER, extra = {}) => ({kind: 'start', role, session: `kadan-${role}`, cwd: ROOT, roleProfile: 'super', cmd: 'claude --model m-1', panePid: 100, ...extra});

// ---- 1. 선임 ----
test('선임 자동: 이 레포의 살아 있는 슈퍼감독 하나(planSuper attach)', () => {
  const r = resolveFrom({cwd: ROOT, home: HOME, entries: [superStart()], alive: s => s === `kadan-${SUPER}`, livePid: () => 100, rootOf: fakeRoot});
  assert.deepEqual([r.from, r.roleProfile], [SUPER, 'super']);
});

test('선임 자동 실패 닫힘: 슈퍼감독 없음·여럿·충돌·기록 폴더 안', () => {
  const base = {cwd: ROOT, home: HOME, livePid: () => 100, rootOf: fakeRoot};
  refused(() => resolveFrom({...base, entries: [], alive: () => false}), /살아 있는 슈퍼감독이 없다/);
  const two = [superStart('a-슈퍼'), superStart('b-슈퍼')];
  refused(() => resolveFrom({...base, entries: two, alive: s => ['kadan-a-슈퍼', 'kadan-b-슈퍼'].includes(s)}), /2개 살아 있다.*a-슈퍼, b-슈퍼/);
  refused(() => resolveFrom({...base, entries: [superStart(SUPER, {cwd: '/w/other'})], alive: s => s === `kadan-${SUPER}`}), /확인되지 않는다\(other-root\)/);
  const home = tmp();
  refused(() => resolveFrom({cwd: path.join(home, 'x'), home, entries: [], alive: () => false}), /카단 기록 폴더/);
});

test('선임 명시: 살아 있어야 하고(--source-ended 제외) start 기록이 있어야 한다', () => {
  const entries = [superStart('윗-감독', {roleProfile: 'conductor'})];
  refused(() => resolveFrom({argv: ['윗-감독'], entries, alive: () => false}), /살아 있지 않다.*--source-ended/);
  assert.equal(resolveFrom({argv: ['윗-감독'], sourceEnded: true, home: tmp(), entries, alive: () => false}).roleProfile, 'conductor');
  refused(() => resolveFrom({argv: ['없는-감독'], entries, alive: () => true}), /start 기록이 없다/);
  refused(() => resolveFrom({argv: ['a', 'b']}), /하나만/);
  refused(() => resolveFrom({argv: ['a b'], alive: () => true}), /쓸 수 없는 선임 이름/);
});

// ---- 2. 후임 이름 ----
test('후임 자동: 끝 -N(2 이상)을 떼고 -2부터, 살아 있음·start 기록·관계표 줄·인계 기록을 건너뛴다', () => {
  const pick = (from, extra = {}) => pickUnusedSuccessorRole({from, ...extra});
  assert.equal(pick('sample-repo-감독'), 'sample-repo-감독-2');
  assert.equal(pick('sample-repo-감독-2'), 'sample-repo-감독-3');
  assert.equal(pick('sample-repo-감독-7'), 'sample-repo-감독-2');
  assert.equal(pick('v-1'), 'v-1-2'); // -1은 세대 번호로 보지 않는다
  assert.equal(pick('sample-repo-감독', {
    alive: s => s === 'kadan-sample-repo-감독-2', entries: [{kind: 'start', role: 'sample-repo-감독-3'}],
    table: {'sample-repo-감독-4': '@user'}, handovers: [{from: 'x', to: 'sample-repo-감독-5'}],
  }), 'sample-repo-감독-6');
});

test('후임: 슈퍼감독 자리는 이름 꼴(…슈퍼감독-N)을 지키고, 명시 --to도 그 꼴이어야 한다', () => {
  for (const from of [SUPER, `${SUPER}-2`, `${SUPER}-9`]) {
    const to = pickUnusedSuccessorRole({from, roleProfile: 'super', entries: [{kind: 'start', role: `${SUPER}-2`}]});
    assert.ok(isSupervisorActor(to) && to !== from, to);
  }
  assert.equal(pickUnusedSuccessorRole({from: SUPER, to: '새-슈퍼감독', roleProfile: 'super'}), '새-슈퍼감독');
  refused(() => pickUnusedSuccessorRole({from: SUPER, to: '새-감독', roleProfile: 'super'}), /…슈퍼감독 또는 …슈퍼감독-숫자/);
  refused(() => pickUnusedSuccessorRole({from: '총괄', roleProfile: 'super'}), /--to <후임>으로 직접/);
  assert.equal(pickUnusedSuccessorRole({from: 'a', to: 'b'}), 'b');
  refused(() => pickUnusedSuccessorRole({from: 'a', to: 'b c'}), /--to에는/);
});

// ---- 3. 관계표 ----
function hierarchyFile(table = {[SUPER]: '@user', 'w-1': SUPER}) {
  const file = path.join(tmp(), 'hierarchy.json');
  fs.writeFileSync(file, JSON.stringify(table));
  return file;
}
const loaded = (file, pid = 4242) => ({kind: 'hierarchy-loaded', path: file, pid, by: 'watch'});

test('관계표: 살아 있는 감시기가 마지막으로 읽은 표이고 선임 줄이 있어야 한다', () => {
  const file = hierarchyFile();
  const ok = {from: SUPER, watchAlive: () => true, watchPids: () => [4242]};
  const r = resolveLiveWatchHierarchy({...ok, entries: [loaded('/old.json', 1), loaded(file)]});
  assert.deepEqual([r.path, r.pid, r.table['w-1']], [file, 4242, SUPER]);
  refused(() => resolveLiveWatchHierarchy({...ok, entries: []}), /hierarchy-loaded\)이 없다/);
  refused(() => resolveLiveWatchHierarchy({...ok, entries: [loaded('rel.json')]}), /절대경로가 아니다/);
  refused(() => resolveLiveWatchHierarchy({...ok, entries: [loaded(file)], watchAlive: () => false}), /살아 있지 않다/);
  refused(() => resolveLiveWatchHierarchy({...ok, entries: [loaded(file)], watchPids: () => [1]}), /감시기 프로세스가 아니다/);
  refused(() => resolveLiveWatchHierarchy({...ok, entries: [loaded(file)], watchPids: () => { throw new Error('ps 실패'); }}), /ps 실패/);
  refused(() => resolveLiveWatchHierarchy({...ok, entries: [loaded(file)], readFile: () => '{깨짐'}), /관계표를 읽지 못했다/);
  refused(() => resolveLiveWatchHierarchy({...ok, from: '없는-역할', entries: [loaded(file)]}), /선임 없는-역할 줄이 없다/);
});

// ---- 4. --as ----
const settings = () => readSettings(asHome(asSettings(), 'kadan-refresh-as-'));

test('--as: start --as와 같은 문법·검사, --reason 필수, --reason 단독 거절', () => {
  assert.equal(resolveRefreshAs({flags: {}}), null);
  refused(() => resolveRefreshAs({flags: {reason: '이유'}}), /--reason은 --as와 함께만/);
  refused(() => resolveRefreshAs({flags: {as: 'claude:claude-t-fable:high'}, roleProfile: 'super'}), /--reason <이유>가 꼭/);
  refused(() => resolveRefreshAs({flags: {as: 'claude:claude-t-fable:high', reason: '  '}, roleProfile: 'super'}), /--reason/);
  const r = resolveRefreshAs({flags: {as: 'claude:claude-t-fable:high', reason: ' 새 모델 '}, roleProfile: 'super', readSettings: settings});
  assert.deepEqual([r.asSpec, r.reason, r.choice.model], ['claude:claude-t-fable:high', '새 모델', 'claude-t-fable']);
  refused(() => resolveRefreshAs({flags: {as: 'claude:claude-t-fable:high,codex:gpt-t-sol', reason: 'r'}, roleProfile: 'super', readSettings: settings}), /--as 거절.*쉼표/);
  refused(() => resolveRefreshAs({flags: {as: 'codex:gpt-t-blocked:high', reason: 'r'}, roleProfile: 'super', readSettings: settings}), /정책으로 막은 모델/);
  refused(() => resolveRefreshAs({flags: {as: 'claude:claude-t-fable:high', reason: 'r'}, roleProfile: undefined, readSettings: settings}), /감독·슈퍼감독만/);
  refused(() => resolveRefreshAs({flags: {as: 'claude:claude-t-fable:high', reason: 'r'}, roleProfile: 'super', readSettings: () => null}), /설정이 없다/);
});

// ---- 5. 사람 확인 두 가지는 채우지 않는다 ----
test('참고 문서 후보: 선임 업무의 미완료 카드·선임 카드만, 닫힌 카드 빼고 최대 5건', () => {
  const card = (key, extra = {}) => ({key, title: key, status: 'assigned', path: `/cards/${key}/card.md`, ...extra});
  const cards = [card('r/a'), card('r/b', {status: 'done'}), card('r/c'), ...Array.from({length: 6}, (_, i) => card(`r/m${i}`, {role: SUPER}))];
  const works = [{key: 'r/w', owner: SUPER, status: 'open', executions: [{key: 'r/a'}, {key: 'r/b'}, {key: 'r/없음'}]},
    {key: 'r/x', owner: '남', status: 'open', executions: [{key: 'r/c'}]}, {key: 'r/y', owner: SUPER, status: 'done', executions: [{key: 'r/c'}]}];
  const docs = collectCandidateContextDocs({from: SUPER, works, cards});
  assert.equal(docs.length, CONTEXT_CANDIDATE_LIMIT);
  assert.deepEqual(docs.map(d => d.key), ['r/a', 'r/m0', 'r/m1', 'r/m2', 'r/m3']);
  assert.equal(docs[0].why, '업무 r/w');
});

test('참고 문서 후보: 확정된 인계(handover/transferred)로 owner가 선임에게 넘어온 열린 업무도 잡는다', () => {
  const cards = [{key: 'r/a', status: 'assigned', path: '/cards/r/a/card.md'}];
  const works = [{key: 'r/w', owner: '옛-슈퍼감독', status: 'open', at: '2026-12-01T00:00:00.000Z', executions: [{key: 'r/a'}]}];
  const entries = [{kind: 'handover', phase: 'transferred', from: '옛-슈퍼감독', to: SUPER, t: '2026-12-02T00:00:00.000Z'}];
  assert.deepEqual(collectCandidateContextDocs({from: SUPER, works, cards}), []);
  assert.deepEqual(collectCandidateContextDocs({from: SUPER, works, cards, entries}).map(d => d.key), ['r/a']);
  assert.deepEqual(collectCandidateContextDocs({from: '옛-슈퍼감독', works, cards, entries}), []);
});

function deps(extra = {}) {
  const file = hierarchyFile();
  return {cwd: ROOT, home: tmp(), entries: [superStart(), loaded(file)], alive: s => s === `kadan-${SUPER}`, livePid: () => 100, rootOf: fakeRoot,
    watchAlive: () => true, watchPids: () => [4242], readSettings: settings,
    cards: () => [{key: 'r/a', status: 'assigned', role: SUPER, path: '/cards/r/a/card.md'}], openTasks: () => 3, ...extra, file};
}

test('--at-boundary·--context가 빠지면 인계하지 않고 미리보기만 — 후보가 있어도 문서를 고르지 않는다', () => {
  const d = deps();
  const r = planRefresh({flags: {as: 'claude:claude-t-fable:high', reason: '새 모델'}, commandName: 'refresh', deps: d});
  assert.equal(r.ready, false);
  assert.deepEqual(r.missing, ['--at-boundary', '--context']);
  assert.equal(r.plan.context, undefined);
  assert.deepEqual([r.plan.from, r.plan.to, r.plan.hierarchy.path, r.plan.openTasks], [SUPER, `${SUPER}-2`, d.file, 3]);
  for (const text of [`선임: ${SUPER}`, `후임: ${SUPER}-2`, `관계표: ${d.file}`, 'claude · claude-t-fable · high', '미완료 카드: 3건',
    '/cards/r/a/card.md', `kadan refresh '${SUPER}' --to '${SUPER}-2' --as 'claude:claude-t-fable:high' --reason '새 모델' --at-boundary --context <확인한`])
    assert.ok(r.preview.includes(text), `${text}\n${r.preview}`);
  // 이름은 넘겨받은 commandName을 쓴다(결정 전 이름 독립).
  assert.match(planRefresh({flags: {'at-boundary': true}, commandName: 'renew', deps: deps()}).preview, /빠진 것: --context[\s\S]*kadan renew /);
  const context = path.join(tmp(), 'context.md');
  fs.writeFileSync(context, '# 승인');
  assert.deepEqual(planRefresh({flags: {context}, deps: deps()}).missing, ['--at-boundary']);
});

test('둘 다 사람이 주면 ready — --context는 있는 절대 파일이어야 하고 --at-boundary는 값이 없어야 한다', () => {
  const context = path.join(tmp(), 'context.md');
  fs.writeFileSync(context, '# 승인');
  const r = planRefresh({flags: {'at-boundary': true, context}, deps: deps()});
  assert.equal(r.ready, true);
  assert.equal(r.plan.context, context);
  assert.equal(r.plan.as, null);
  refused(() => planRefresh({flags: {'at-boundary': true, context: 'context.md'}, deps: deps()}), /있는 파일의 절대경로/);
  refused(() => planRefresh({flags: {'at-boundary': true, context: path.join(tmp(), '없음.md')}, deps: deps()}), /있는 파일의 절대경로/);
  refused(() => planRefresh({flags: {'at-boundary': 'yes', context}, deps: deps()}), /--at-boundary는 값 없는 옵션/);
  refused(() => planRefresh({flags: {'source-ended': 'x'}, deps: deps()}), /--source-ended는 값 없는/);
  for (const name of ['hierarchy', 'cmd', 'cwd', 'existing'])
    refused(() => planRefresh({flags: {[name]: '/x'}, deps: deps()}), new RegExp(`쓸 수 없는 옵션: --${name}`));
});

// ---- 6. 명령 팩토리(CLI 미연결) ----
test('createRefreshCommand: 미리보기면 종료 코드 2로 인계를 만들지 않고, ready면 정한 값으로 begin을 부른다', (t) => {
  t.after(() => { process.exitCode = 0; });
  const logs = [], calls = [];
  const fakeRunner = opts => {
    calls.push(['runner', opts]);
    return {h: {begin: (from, options) => { calls.push(['begin', from, options]); return {id: 'h-1'}; }},
      prepare: () => { throw new Error('수동 시험에서는 부르지 않는다'); }, status: id => ({id, phase: 'prepared'})};
  };
  const d = deps();
  const command = createRefreshCommand({commandName: 'refresh', deps: () => d, createRunner: fakeRunner, log: line => logs.push(line),
    handover: (argv, flags) => calls.push(['swap', argv, flags])});
  command([], {});
  assert.equal(process.exitCode, 2);
  assert.equal(calls.length, 0);
  assert.match(logs[0], /인계 시작 안 함/);
  process.exitCode = 0;
  const context = path.join(tmp(), 'context.md');
  fs.writeFileSync(context, '# 승인');
  command([], {manual: true, 'at-boundary': true, context, as: 'claude:claude-t-fable:high', reason: '새 모델'});
  assert.deepEqual(calls[0], ['runner', {asSpec: 'claude:claude-t-fable:high', reason: '새 모델'}]);
  const asCmd = calls[1][2].cmd;
  assert.match(asCmd, /claude-t-fable/);
  assert.deepEqual(calls[1], ['begin', SUPER, {to: `${SUPER}-2`, hierarchy: d.file, context, atBoundary: true, sourceEnded: false, cmd: asCmd}]);
  assert.deepEqual(JSON.parse(logs.at(-1)), {id: 'h-1', phase: 'prepared'});
  // --as가 없으면 begin에 cmd를 넘기지 않는다(선임 실행 명령을 그대로 쓴다).
  command([], {manual: true, 'at-boundary': true, context});
  assert.deepEqual(calls.slice(2, 4), [['runner', {}], ['begin', SUPER, {to: `${SUPER}-2`, hierarchy: d.file, context, atBoundary: true, sourceEnded: false}]]);
  for (const sub of ['accept', 'finish', 'status', 'abort']) command([sub, 'id-1'], {});
  assert.deepEqual(calls.slice(4).map(call => call[1][0]), ['accept', 'finish', 'status', 'abort']);
  assert.throws(() => createRefreshCommand({}), /이름이 필요하다/);
});

test('CLI: refresh는 정식 최상위 명령, swap·handover는 그대로', () => {
  assert.equal(typeof COMMANDS.refresh, 'function');
  assert.equal(LEGACY_ALIASES.refresh, undefined);
  assert.ok(WINDOW_NOTICE_COMMANDS.includes('refresh'));
  assert.equal(typeof COMMANDS.swap, 'function');
  assert.equal(LEGACY_ALIASES.handover, 'swap');
  assert.equal(COMMANDS.renew, undefined);
});

// ---- 실물 CLI(격리 홈·가짜 레포·창 없음). 인계는 시작하지 않는다 ----
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
function sandbox() {
  const base = tmp();
  const repo = path.join(base, 'sample-repo');
  fs.mkdirSync(repo);
  spawnSync('git', ['-C', repo, 'init', '-q']);
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  return {repo, home};
}
function runCli({repo, home}, args) {
  const env = {...process.env, KADAN_HOME: home, KADAN_SOCKET: `t-refresh-${process.pid}-${Math.random().toString(36).slice(2)}`,
    KADAN_WINDOW: 'none', KADAN_NOTIFY: 'off'};
  for (const key of ['KADAN_ROLE', 'KADAN_ROTTIE_BIN', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_EFFORT', 'TMUX', 'TMUX_PANE']) delete env[key];
  return spawnSync(process.execPath, [cli, ...args], {cwd: repo, env, encoding: 'utf8', timeout: 20000});
}
const COMPARE = [/kadan refresh\s+원장 유지, 새 세션으로 감독 교대/, /kadan claude refresh\s+같은 대화 유지 재시작·한도 화면 깨움/];

test('CLI: refresh --help·claude --help는 종료 0이고 두 refresh를 나란히 한 줄씩 보인다', () => {
  const box = sandbox();
  for (const args of [['refresh', '--help'], ['claude', '--help'], ['claude', 'refresh', '--help']]) {
    const run = runCli(box, args);
    assert.equal(run.status, 0, `${args.join(' ')}: ${run.stderr}`);
    for (const line of COMPARE) assert.match(run.stdout, line, args.join(' '));
  }
  const usage = runCli(box, ['refresh', '--help']).stdout.split('\n')[0];
  assert.match(usage, /^kadan refresh \[선임\]/);
  // swap에 맡기는 네 하위 명령과 그 확인 옵션이 사용법 줄에 보인다.
  for (const part of ['accept <id>', 'finish <id> [--activation-confirmed]', 'status <id>', 'abort <id> [--source-gone]'])
    assert.ok(usage.split(' | ').includes(part), `${part}\n${usage}`);
  assert.match(runCli(box, ['claude', '--help']).stdout, /^사용법: kadan claude refresh/);
});

// 감시기 흉내: 이 홈의 감시기 프로세스 이름(watchProcessName)으로 잠깐 떠 있는 node. 시험 끝에 끈다.
function fakeWatch(t, home) {
  const child = spawn(process.execPath, ['-e', `process.title=${JSON.stringify(watchProcessName(home))};setInterval(()=>{},1000)`], {stdio: 'ignore'});
  t.after(() => child.kill());
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const ps = spawnSync('ps', ['-o', 'command=', '-p', String(child.pid)], {encoding: 'utf8'});
    if (ps.stdout.trim() === watchProcessName(home)) return child.pid;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  throw new Error('가짜 감시기 이름이 ps에 안 보인다');
}
function seedLeader(t, box) {
  const pid = fakeWatch(t, box.home);
  const file = path.join(box.home, 'hierarchy.json');
  fs.writeFileSync(file, JSON.stringify({[SUPER]: '@user'}));
  appendLedger({kind: 'start', role: SUPER, session: `kadan-${SUPER}`, cwd: box.repo, roleProfile: 'super', cmd: 'claude --model m-1', panePid: 1, t: new Date().toISOString()}, box.home);
  appendLedger({kind: 'hierarchy-loaded', path: file, pid, by: 'watch', t: new Date().toISOString()}, box.home);
  return file;
}

test('CLI 미리보기: 선임 없음은 멈추고, 선임 있음(살아 있는 감시기)은 인계 없이 미리보기·종료 2', (t) => {
  const box = sandbox();
  const none = runCli(box, ['refresh']);
  assert.equal(none.status, 2, none.stderr);
  assert.match(none.stderr, /살아 있는 슈퍼감독이 없다/);
  const file = seedLeader(t, box);
  const preview = runCli(box, ['refresh', SUPER, '--source-ended']);
  assert.equal(preview.status, 2, preview.stderr);
  for (const text of ['인계 시작 안 함', `후임: ${SUPER}-2`, `관계표: ${file}`, `kadan refresh '${SUPER}' --to '${SUPER}-2' --source-ended --at-boundary --context <`])
    assert.ok(preview.stdout.includes(text), `${text}\n${preview.stdout}`);
  assert.equal(fs.existsSync(path.join(box.home, 'handovers')), false);
});

test('CLI 저장 전환 중: --help·status·미리보기는 막지 않고 인계·accept·finish·abort는 막는다', (t) => {
  const box = sandbox();
  seedLeader(t, box);
  fs.writeFileSync(path.join(box.home, 'storage-paused.json'), '{}');
  const context = path.join(box.home, 'context.md');
  fs.writeFileSync(context, '# 승인');
  for (const args of [['--help'], ['status', '00000000-0000-0000-0000-000000000000'], [SUPER, '--source-ended']]) {
    const run = runCli(box, ['refresh', ...args]);
    assert.doesNotMatch(run.stderr, /저장 전환 중/, args.join(' '));
  }
  for (const args of [['accept', 'x'], ['finish', 'x'], ['abort', 'x'], [SUPER, '--source-ended', '--at-boundary', '--context', context]]) {
    const run = runCli(box, ['refresh', ...args]);
    assert.notEqual(run.status, 0, args.join(' '));
    assert.match(run.stderr, /저장 전환 중/, args.join(' '));
  }
  assert.equal(fs.existsSync(path.join(box.home, 'handovers')), false);
});

// ---- createHandoverRunner --as ----
test('handoverStartArgs: --as가 없으면 옛 인자와 글자까지 같고, 있으면 --cmd 대신 --as·--profile·--reason', () => {
  assert.deepEqual(handoverStartArgs({role: 'r-2', command: 'claude --model m', roleProfile: 'super'}),
    ['start', 'r-2', '--cmd', 'claude --model m', '--profile', 'super', '--reason', '인계: 선임 실행 명령 유지']);
  assert.deepEqual(handoverStartArgs({role: 'r-2', command: 'claude --model m'}),
    ['start', 'r-2', '--cmd', 'claude --model m', '--reason', '인계: 선임 실행 명령 유지']);
  assert.deepEqual(handoverStartArgs({role: 'r-2', command: 'claude --model m', roleProfile: 'super', asSpec: 'claude:claude-t-fable:high', reason: '새 모델'}),
    ['start', 'r-2', '--as', 'claude:claude-t-fable:high', '--profile', 'super', '--reason', '새 모델']);
});

test('createHandoverRunner: 인자 없으면 그대로 만들어지고, --as에 이유가 없으면 거절', () => {
  assert.equal(typeof createHandoverRunner().h.begin, 'function');
  assert.equal(typeof createHandoverRunner({}).h.begin, 'function');
  assert.throws(() => createHandoverRunner({asSpec: 'claude:m'}), /--reason/);
  assert.throws(() => createHandoverRunner({asSpec: ' ', reason: 'r'}), /실행기:모델/);
  assert.equal(typeof createHandoverRunner({asSpec: 'claude:m', reason: 'r'}).h.begin, 'function');
});

// ---- 2라운드 지적 회귀(exec-2ba5e991·exec-21f9466a) ----
test('[2ba5e991-1] 대화 지정 명령(take 출신)은 대화 낱말만 떼고 나머지 옵션·권한은 그대로 새 세션 명령으로', () => {
  assert.equal(freshSessionCommand('claude --model m-1'), null);
  assert.equal(freshSessionCommand(undefined), null);
  const cases = [
    ['agy --conversation sample-conversation --model test-model', 'agy --model test-model', ['--conversation', 'sample-conversation']],
    ['claude --resume conv-1 --fork-session --model claude-t-opus --effort high --permission-mode plan',
      'claude --model claude-t-opus --effort high --permission-mode plan', ['--resume', 'conv-1', '--fork-session']],
    ['claude --resume=conv-1 --permission-mode acceptEdits --model m-1', 'claude --permission-mode acceptEdits --model m-1', ['--resume=conv-1']],
    ['claude -c --model m-1', 'claude --model m-1', ['-c']],
    ['omo --fork conv-1 --model p/m-1:high', 'omo --model p/m-1:high', ['--fork', 'conv-1']],
    ['codex resume conv-1 --model gpt-t-sol', 'codex --model gpt-t-sol', ['resume', 'conv-1']],
    ["env FOO='a b' claude --resume conv-1 --model m-1", "env FOO='a b' claude --model m-1", ['--resume', 'conv-1']],
    ["claude --resume conv-1 --model m-1 --append-system-prompt '두 낱말 값'", "claude --model m-1 --append-system-prompt '두 낱말 값'",
      ['--resume', 'conv-1']],
  ];
  for (const [before, cmd, dropped] of cases) assert.deepEqual(freshSessionCommand(before), {cmd, dropped}, before);
  refused(() => freshSessionCommand('cd /w && agy --conversation c-1 --model m-1'), /셸 연산.*--as <실행기:모델/);
  refused(() => freshSessionCommand('omo --fork --model p/m-1'), /값 없는 omo/);
  assert.equal(freshSessionCommand('cd /w && claude --model m-1'), null); // 대화 지정 낱말이 없으면 예전처럼 그대로 쓴다
});

test('[2ba5e991-1] take가 실제로 조립한 명령(권한 옵션 포함)도 대화 ID만 떼고 권한·모델 낱말은 그대로', () => {
  const ID = 'conv-1234';
  const codexArgs = ['-c', 'approval_policy="on-request"', '-c', 'sandbox_mode="workspace-write"',
    '-c', 'sandbox_workspace_write.writable_roots=["/w/my repo"]', '-c', 'sandbox_workspace_write.network_access=false'];
  const built = [
    adoptCommand({harness: 'claude', id: ID, model: 'claude-t-opus', effort: 'high', permissionArgs: ['--permission-mode', 'plan']}),
    adoptCommand({harness: 'codex', id: ID, model: 'gpt-t-sol', effort: 'high', permissionArgs: codexArgs}),
    adoptCommand({harness: 'agy', id: ID, model: 'gem-t-high'}),
    adoptCommand({harness: 'omo', id: ID, model: 'openai/gpt-t:high'}),
  ];
  for (const before of built) {
    const fresh = freshSessionCommand(before);
    assert.ok(fresh, `대화 지정을 찾아야 한다: ${before}`);
    const words = commandWords(fresh.cmd);
    assert.ok(!words.includes(ID), fresh.cmd);
    const kept = commandWords(before).filter(word => !fresh.dropped.includes(word));
    assert.deepEqual(words, kept, before);
  }
  assert.ok(commandWords(freshSessionCommand(built[0]).cmd).join(' ').includes('--permission-mode plan'));
  assert.ok(commandWords(freshSessionCommand(built[1]).cmd).includes('sandbox_workspace_write.writable_roots=["/w/my repo"]'));
});

test('[2ba5e991-1] 기본 refresh: 미리보기는 요약만, begin에는 대화 지정을 뗀 명령을 넘긴다(--as면 --as 명령)', (t) => {
  t.after(() => { process.exitCode = 0; });
  const takeCmd = 'agy --conversation sample-conversation --model test-model';
  const d = deps({entries: [superStart(SUPER, {cmd: takeCmd}), loaded(hierarchyFile())]});
  const preview = planRefresh({flags: {}, commandName: 'refresh', deps: d});
  assert.equal(preview.plan.freshCmd, 'agy --model test-model');
  assert.match(preview.preview, /대화 지정을 떼고 새 세션으로 \(실행기 agy · 모델 test-model/);
  assert.doesNotMatch(preview.preview, /sample-conversation|--model test-model/);
  const calls = [];
  const fakeRunner = () => ({h: {begin: (from, options) => { calls.push(options); return {id: 'h-1'}; }},
    status: id => ({id, phase: 'prepared'})});
  const context = path.join(tmp(), 'context.md');
  fs.writeFileSync(context, '# 승인');
  const command = createRefreshCommand({commandName: 'refresh', deps: () => d, createRunner: fakeRunner, log: () => {}});
  command([], {manual: true, 'at-boundary': true, context});
  assert.equal(calls[0].cmd, 'agy --model test-model');
  command([], {manual: true, 'at-boundary': true, context, as: 'claude:claude-t-fable:high', reason: '새 모델'});
  assert.match(calls[1].cmd, /claude-t-fable/);
  const bad = deps({entries: [superStart(SUPER, {cmd: 'cd /w && agy --conversation c-1 --model m-1'}), loaded(hierarchyFile())]});
  refused(() => planRefresh({flags: {}, deps: bad}), /대화 지정을 떼지 못했다/);
  assert.equal(planRefresh({flags: {as: 'claude:claude-t-fable:high', reason: 'r'}, deps: bad}).ready, false);
});

test('[2ba5e991-4·21f9466a-7] --context 형식 검사와 미리보기 줄의 --manual·--notify·--wait-timeout·--context 보존', () => {
  for (const context of [true, ['/a', '/b'], '  '])
    refused(() => planRefresh({flags: {'at-boundary': true, context}, deps: deps()}), /--context에는 문서 절대경로 하나/);
  refused(() => planRefresh({flags: {notify: true}, deps: deps()}), /--notify에는 수신자/);
  for (const wait of [true, '-1', 'abc', '1e3']) refused(() => planRefresh({flags: {'wait-timeout': wait}, deps: deps()}), /--wait-timeout/);
  refused(() => planRefresh({flags: {manual: true, notify: '윗분'}, deps: deps()}), /--manual은 --wait-timeout/);
  refused(() => planRefresh({flags: {manual: 'x'}, deps: deps()}), /--manual은 값 없는/);
  const context = path.join(tmp(), 'context.md');
  fs.writeFileSync(context, '# 승인');
  const manual = planRefresh({flags: {manual: true, context}, commandName: 'refresh', deps: deps()});
  assert.deepEqual(manual.missing, ['--at-boundary']);
  assert.ok(manual.preview.endsWith(`kadan refresh '${SUPER}' --to '${SUPER}-2' --manual --at-boundary --context '${context}'`), manual.preview);
  const auto = planRefresh({flags: {notify: '윗분', 'wait-timeout': '12'}, commandName: 'refresh', deps: deps()});
  assert.match(auto.preview, /--wait-timeout '12' --notify '윗분' --at-boundary --context <확인한/);
  assert.equal(refreshCommandLine('refresh', {from: 'a', to: 'b'}), "kadan refresh 'a' --to 'b' --at-boundary --context <확인한 승인·기준 문서 절대경로>");
});

test('[2ba5e991-4] createRefreshCommand: --notify·--wait-timeout은 검사한 값 그대로 prepare에 넘긴다', (t) => {
  t.after(() => { process.exitCode = 0; });
  const prepared = [];
  const fakeRunner = () => ({h: {begin: () => ({id: 'h-1'})}, prepare: (from, config) => { prepared.push(config); return config; },
    start: id => ({id, phase: 'prepared'})});
  const context = path.join(tmp(), 'context.md');
  fs.writeFileSync(context, '# 승인');
  const command = createRefreshCommand({commandName: 'refresh', deps: () => deps(), createRunner: fakeRunner, log: () => {}});
  command([], {'at-boundary': true, context, notify: '윗분', 'wait-timeout': '12'});
  command([], {'at-boundary': true, context});
  assert.deepEqual(prepared, [{waitTimeout: 12, notify: '윗분'}, {waitTimeout: 1800, notify: undefined}]);
});

test('[2ba5e991-5] 실제 업무 저장소: 인계 뒤 진행 갱신이 쌓여도 새 책임 감독의 업무 문서가 후보에 남는다', () => {
  const home = tmp();
  const repoPath = tmp();
  const store = new WorkStore(home);
  store.create({key: 'r/w', title: '업무', goal: '결과', scope: '범위', acceptance: '조건', owner: '옛-감독', repoPath});
  // 검수자 재현 순서: 1) 업무 등록 2) 책임 인계 3) 진행 갱신. 인계 시각은 등록과 갱신 사이다.
  const created = Date.parse(store.get('r/w').at);
  const t1 = new Date(created + 1).toISOString();
  const entries = [{kind: 'handover', phase: 'transferred', from: '옛-감독', to: SUPER, t: t1}];
  while (Date.now() <= created + 5) { /* 갱신 시각이 인계 뒤가 되게 몇 ms 기다린다 */ }
  store.change('r/w', 'update', {progress: '인계 뒤 진행'}, {revision: 1, note: '진행 갱신'});
  assert.ok(Date.parse(store.get('r/w').at) > Date.parse(t1));
  const cards = [{key: 'r/a', status: 'assigned', path: '/cards/r/a/card.md'}];
  const withRun = list => list.map(work => ({...work, executions: [{key: 'r/a'}]}));
  const candidates = works => collectCandidateContextDocs({from: SUPER, works: withRun(works), cards, entries}).map(d => d.key);
  assert.deepEqual(candidates(store.listLatest()), [], '이력을 뗀 조회는 인계를 놓친다(1라운드 결함 재현)');
  const works = liveRefreshDeps(home).works();
  assert.ok(Array.isArray(works[0].history), '업무 이력이 있어야 인계를 따라간다');
  assert.deepEqual(candidates(works), ['r/a']);
});

test('[21f9466a-3] 역할 이름: `-` 하나·앞뒤 하이픈은 선임·--to 모두 종료 2로 거절', () => {
  for (const name of ['-', '-sample-repo-감독-', '감독-', '-감독']) {
    refused(() => resolveFrom({argv: [name], entries: [superStart(name)], alive: () => true}), /쓸 수 없는 선임 이름/);
    refused(() => pickUnusedSuccessorRole({from: 'sample-repo-감독', to: name, roleProfile: 'conductor'}), /--to에는 쓸 수 있는 역할 이름/);
  }
});

test('[21f9466a-4] --as는 감독·슈퍼감독만: 검수자·작업자는 begin 전에 멈추고 새로 띄우는 방법을 안내', () => {
  for (const roleProfile of ['reviewer', 'worker', undefined])
    refused(() => resolveRefreshAs({flags: {as: 'claude:claude-t-fable:high', reason: 'r'}, roleProfile, readSettings: settings}),
      /감독·슈퍼감독만.*--profile reviewer --for <작업자>/);
  assert.equal(resolveRefreshAs({flags: {as: 'claude:claude-t-fable:high', reason: 'r'}, roleProfile: 'conductor', readSettings: settings})
    .choice.model, 'claude-t-fable');
});

test('[21f9466a-8] 명시 --to 충돌과 --source-ended 생존은 미리보기 전에 멈춘다(끝난 인계는 막지 않음)', () => {
  const from = 'sample-repo-감독';
  const pick = extra => pickUnusedSuccessorRole({from, to: '새-감독', roleProfile: 'conductor', ...extra});
  refused(() => pickUnusedSuccessorRole({from, to: from, roleProfile: 'conductor'}), /선임과 같다/);
  refused(() => pick({alive: s => s === 'kadan-새-감독'}), /이미 살아 있다/);
  refused(() => pick({entries: [{kind: 'start', role: '새-감독'}]}), /start 기록이 있는/);
  refused(() => pick({table: {'새-감독': from}}), /이미 관계표에/);
  refused(() => pick({handovers: [{from: '다른', to: '새-감독', phase: 'prepared'}]}), /진행 중인 인계.*prepared/);
  refused(() => pick({handovers: [{from: '다른', to: '새-감독'}]}), /단계 모름/);
  assert.equal(pick({handovers: [{from: '다른', to: '새-감독', phase: 'aborted'}]}), '새-감독');
  const entries = [superStart('윗-감독', {roleProfile: 'conductor'})];
  refused(() => resolveFrom({argv: ['윗-감독'], sourceEnded: true, entries, alive: () => true}), /아직 살아 있다.*--source-ended/);
});

test('[보너스] 감시기 pid 0·-1은 살아 있다고 읽지 않는다(기본 pidAlive)', () => {
  const file = hierarchyFile();
  for (const pid of [0, -1, '0'])
    refused(() => resolveLiveWatchHierarchy({entries: [loaded(file, pid)], from: SUPER, watchPids: () => [pid]}), /살아 있지 않다/);
});

test('[2ba5e991-6] CLI 저장 전환 중: 쓰는 조합에 --help를 붙이면 막지 않고 도움말(종료 0)', (t) => {
  const box = sandbox();
  seedLeader(t, box);
  fs.writeFileSync(path.join(box.home, 'storage-paused.json'), '{}');
  const context = path.join(box.home, 'context.md');
  fs.writeFileSync(context, '# 승인');
  for (const args of [['accept', 'x', '--help'], [SUPER, '--source-ended', '--at-boundary', '--context', context, '--help']]) {
    const run = runCli(box, ['refresh', ...args]);
    assert.equal(run.status, 0, `${args.join(' ')}\n${run.stderr}`);
    assert.doesNotMatch(run.stderr, /저장 전환 중/, args.join(' '));
  }
  const blocked = runCli(box, ['refresh', 'accept', 'x']);
  assert.match(blocked.stderr, /저장 전환 중/);
});

test('[21f9466a-3] 실물 CLI: refresh - 는 강제 종료(1)가 아니라 사용법 오류(2)', () => {
  const box = sandbox();
  for (const args of [['-'], ['-감독-', '--source-ended']]) {
    const run = runCli(box, ['refresh', ...args]);
    assert.equal(run.status, 2, `${args.join(' ')}\n${run.stderr}`);
    assert.match(run.stderr, /쓸 수 없는 선임 이름/);
  }
});

// ---- 3라운드 지적 회귀(exec-ea1d8725) ----
test('[ea1d8725-1] codex 붙여쓰기 짧은 옵션 뒤의 fork·resume은 추측하지 않고 멈춘다', () => {
  for (const cmd of ['codex -cfoo=bar fork demo --model m-1', 'codex -cfoo=bar resume demo --model m-1'])
    refused(() => freshSessionCommand(cmd), /codex 대화 지정 위치를 안전하게 확인할 수 없음/);
  assert.equal(freshSessionCommand('codex --model m-1 -- fork'), null); // -- 뒤는 프롬프트라 대화 지정이 아니다
});

test('[ea1d8725-2] codex resume --last처럼 하위 옵션이 최상위에 남으면 멈춘다', () => {
  for (const cmd of ['codex resume --last --model m-1', 'codex resume --all demo --model m-1'])
    refused(() => freshSessionCommand(cmd), /codex 대화 하위 옵션이 남음|대화 지정/);
  refused(() => freshSessionCommand('codex resume --last --model m-1'), /codex 대화 하위 옵션이 남음/);
});

test('[ea1d8725-3] omo --fork=·--resume= 빈 인라인 값은 값 없는 꼴과 같이 멈춘다', () => {
  for (const cmd of ['omo --fork= --model p/m-1', 'omo --resume= --model p/m-1'])
    refused(() => freshSessionCommand(cmd), /값 없는 omo/);
  assert.deepEqual(freshSessionCommand('omo --fork=conv-1 --model p/m-1'), {cmd: 'omo --model p/m-1', dropped: ['--fork=conv-1']});
});

test('[ea1d8725-4] 미리보기에 대화 ID·환경 변수·프롬프트 원문이 나오지 않고 begin에는 원문을 넘긴다', (t) => {
  t.after(() => { process.exitCode = 0; });
  const secretCmd = "env SAMPLE_TOKEN=fake-secret-123 claude --resume conv-secret-9 --model claude-t-opus -- '비밀 프롬프트'";
  const d = deps({entries: [superStart(SUPER, {cmd: secretCmd}), loaded(hierarchyFile())]});
  const r = planRefresh({flags: {}, commandName: 'refresh', deps: d});
  for (const secret of ['conv-secret-9', 'fake-secret-123', 'SAMPLE_TOKEN', '비밀 프롬프트'])
    assert.ok(!r.preview.includes(secret), `${secret}\n${r.preview}`);
  assert.match(r.preview, /대화 지정을 떼고 새 세션으로 \(실행기 claude · 모델 claude-t-opus/);
  assert.equal(r.plan.freshDropped, undefined);
  const calls = [];
  const context = path.join(tmp(), 'context.md');
  fs.writeFileSync(context, '# 승인');
  const command = createRefreshCommand({commandName: 'refresh', deps: () => d, log: () => {},
    createRunner: () => ({h: {begin: (from, options) => { calls.push(options); return {id: 'h-1'}; }}, status: id => ({id})})});
  command([], {manual: true, 'at-boundary': true, context});
  assert.equal(calls[0].cmd, "env SAMPLE_TOKEN=fake-secret-123 claude --model claude-t-opus -- '비밀 프롬프트'");
});

test('[ea1d8725-5] --wait-timeout 0은 인계 실행기처럼 거절(0보다 큰 초)', () => {
  for (const wait of ['0', '0.0']) refused(() => planRefresh({flags: {'wait-timeout': wait}, deps: deps()}), /0보다 큰 초/);
  assert.equal(planRefresh({flags: {'wait-timeout': '0.5'}, deps: deps()}).plan.run.waitTimeout, '0.5');
});

test('[ea1d8725-6] 이모지 등 인계 본체가 거절할 글자는 선임·--to 모두 미리보기 전에 종료 2', () => {
  refused(() => resolveFrom({argv: ['sample-🐾'], entries: [superStart('sample-🐾')], alive: () => true}), /쓸 수 없는 선임 이름/);
  refused(() => pickUnusedSuccessorRole({from: 'sample-repo-감독', to: 'sample-🐾', roleProfile: 'conductor'}),
    /--to에는 쓸 수 있는 역할 이름/);
});

test('TODO-564: codex 아는 옵션의 값이 resume·fork여도 대화 지정으로 보지 않는다', () => {
  for (const cmd of ['codex --model gpt-6 --profile resume', 'codex --model gpt-6 -p fork', 'codex -p resume --model gpt-6',
    'codex --profile fork --model gpt-6 --no-alt-screen', 'codex --profile=resume --model gpt-6', "codex -p resume --model gpt-6 '첫 입력'"])
    assert.equal(freshSessionCommand(cmd), null, cmd);
  // 모르는 옵션 뒤와 다른 하위 명령 뒤는 추측하지 않고 계속 멈춘다.
  for (const cmd of ['codex -cfoo=bar resume id', 'codex -p resume -cfoo=bar resume id', 'codex -i a.png -p resume', 'codex exec resume id',
    'codex -p resume exec resume id'])
    refused(() => freshSessionCommand(cmd), /codex 대화 지정 위치를 안전하게 확인할 수 없음/);
  // 진짜 하위 명령은 예전처럼 대화 지정만 뗀다.
  for (const word of ['resume', 'fork'])
    assert.deepEqual(freshSessionCommand(`codex -p resume ${word} id --model gpt-6`), {cmd: 'codex -p resume --model gpt-6', dropped: [word, 'id']});
});

test('e4a4fa6f-1: 작은따옴표가 든 아는 옵션 값 뒤의 --profile resume도 교대를 멈추지 않는다', () => {
  for (const cmd of [`codex "--cd=/tmp/o'neil" --profile resume`, `codex --config="k='v'" --profile resume`,
    `codex --cd "/tmp/o'neil" --search -p fork`])
    assert.equal(freshSessionCommand(cmd), null, cmd);
  for (const cmd of ['codex -cfoo=bar resume abc', `codex "--cd=/tmp/o'neil" -cfoo=bar resume abc`, 'codex --search=x resume abc',
    'codex --unknown=x -p resume', 'codex -p=x resume abc'])
    refused(() => freshSessionCommand(cmd), /codex 대화 지정 위치를 안전하게 확인할 수 없음/);
});
