import './helpers/isolated-home.mjs';
import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn as rawSpawn, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {stopChild} from './helpers/child-cleanup.mjs';

const children = new Set();
const spawn = (...args) => {
  const child = rawSpawn(...args);
  children.add(child);
  child.once('exit', () => children.delete(child));
  return child;
};
// 준비 완료 단언이 실패해도 harness·따라 보기·가짜 부모를 모두 정리한다.
afterEach(async () => { await Promise.all([...children].map(child => stopChild(child))); });
import {seniorCommand} from '../src/senior.mjs';
import {RottieFloorError, assertRottieArgv, runRottie} from '../src/rottie-cli.mjs';
import {OPEN_TABS_DIR, closeKeptTab, closeSeniorTab, listOpenTabs, rememberOpenTab, seniorAttachCommand, sweepOpenTabs, writeTabState} from '../src/senior-tab.mjs';
import {initSettings, setRole} from '../src/runner-settings.mjs';
import {CardStore} from '../src/card-store.mjs';
import {readLedger} from '../src/ledger.mjs';

// 시니어 따라 보기 탭(2026-10-16 [kyle]): 호출 동안만 읽기 전용 로티 탭을 띄운다. 탭은 꾸밈이라 실패해도 자문은 그대로다.
// 이 파일은 실제 로티를 열지 않는다 — 가짜 로티 함수 또는 가짜 로티 실행 파일만 쓴다.
const followScript = fileURLToPath(new URL('../scripts/senior-follow.sh', import.meta.url));
const codexModels = [{slug: 'gpt-6-sol', supported_reasoning_levels: ['low', 'high'].map(effort => ({effort}))}];
const readCodexModels = () => ({models: codexModels});
const FAKE_BIN = '/fake/rottie';
const envOn = (extra = {}) => ({PATH: process.env.PATH, KADAN_WINDOW: 'rottie', KADAN_ROTTIE_BIN: FAKE_BIN,
  KADAN_ALLOW_FAKE_ROTTIE: '1', KADAN_SENIOR_TAB: 'on', ...extra});

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-senior-tab-'));
  fs.writeFileSync(path.join(home, 'senior-mode'), 'headless\n');
  const repo = path.join(home, 'repo'); fs.mkdirSync(repo);
  fs.writeFileSync(path.join(home, 'agent-runners.json'), JSON.stringify({runners: [{id: 'codex', spawn: 'codex --model {model} -c model_reasoning_effort="{effort}"'}]}));
  initSettings(home, {by: 'kyle', reason: '시작', record: () => {}});
  setRole(home, {role: 'senior', runner: 'codex', model: 'gpt-6-sol', effort: 'high', revision: 1, by: 'kyle', reason: '시험', record: () => {}, readCodexModels});
  new CardStore(home).create({repo: 'qa', id: 'card-a', repoPath: repo, body: '# 시험 카드\n'});
  const calls = [];
  // 가짜 로티: 호출을 기록하고 create에는 실행 중 터미널을 돌려준다. show는 lingering이 true일 때만 남아 있다고 답한다.
  const rottieFn = ({lingering = false, createError = null, closeError = null} = {}) => argv => {
    calls.push(argv);
    const verb = argv[1];
    if (verb === 'create') {
      if (createError) throw createError;
      return {ok: true, result: {terminal: {id: 'term-1', state: 'running', pid: 4242, workspaceId: 'ws-1'}}, runtime: {build: 'b1'}};
    }
    if (verb === 'close' && closeError) throw closeError;
    if (verb === 'show' && !lingering) throw new RottieFloorError('없다', {code: 'ROTTIE_TERMINAL_NOT_FOUND', effect: 'none'});
    return {ok: true, result: {}};
  };
  const spawnFn = ({status = 0, error = null, stderr = ''} = {}) => async (command, settings) => {
    if (status === 0 && !error) fs.writeFileSync(path.join(settings.env.KADAN_SENIOR_DIR, 'result.txt'), '결론: 좋다');
    if (error) throw error;
    return {status, stderr, stdout: ''};
  };
  // 이 파일의 주제는 탭이라 시니어 한 명으로 돈다: 결과는 그 한 명의 칸(answers[0])으로 돌려준다.
  const run = async (extra = {}, {env = envOn(), ...more} = {}) => (await seniorCommand(['qa/card-a'], {question: '합칠까?'}, {home, by: 'qa-감독', env, followScript, ...more, ...extra})).answers[0];
  const advices = () => readLedger(home).filter(e => e.kind === 'advice');
  return {home, repo, calls, rottieFn, spawnFn, run, advices};
}
const verbs = calls => calls.map(argv => argv[1]);

test('zsh의 EQUALS 옵션에서도 붙이기 대상이 그대로 전달된다', {skip: !fs.existsSync('/bin/zsh')}, () => {
  const seat = {socket: 'qa-senior-test', session: 'senior-test-session'};
  const command = seniorAttachCommand(seat);
  const script = "setopt EQUALS\nfunction tmux { printf '%s\\n' \"$@\"; }\n" + command;
  const result = spawnSync('/bin/zsh', ['-fc', script], {encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trimEnd().split('\n'), ['-L', seat.socket, 'attach', '-r', '-t', '=' + seat.session]);
});

test('창이 none이거나 스위치가 off이면 로티를 한 번도 부르지 않고 tab: skipped로 남는다', async () => {
  const f = fixture();
  await f.run({spawn: f.spawnFn(), rottie: f.rottieFn()}, {env: envOn({KADAN_WINDOW: 'none'})});
  await f.run({spawn: f.spawnFn(), rottie: f.rottieFn()}, {env: envOn({KADAN_SENIOR_TAB: 'off'})});
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.advices().map(e => [e.tab, e.tabReason, e.reason]), [['skipped', 'window-none', 'ok'], ['skipped', 'tab-off', 'ok']]);
  assert.ok(f.advices().every(e => e.rottieTerminalId === undefined));
});

test('스위치가 없으면 기본은 켬이다(2026-10-16 포커스 실측: 로티가 맨 앞으로 오지 않음)', async () => {
  const f = fixture();
  const r = await f.run({spawn: f.spawnFn(), rottie: f.rottieFn()}, {env: envOn({KADAN_SENIOR_TAB: undefined})});
  assert.equal(r.tab, 'closed'); assert.equal(verbs(f.calls)[0], 'create');
});

test('가짜 로티: create 인자는 역할용이 아니다(KADAN_ROLE·kadan-* 없음) — 제목·workspace·키·따라 보기 명령', async () => {
  const f = fixture();
  const r = await f.run({spawn: f.spawnFn(), rottie: f.rottieFn()});
  assert.equal(r.reason, 'ok'); assert.equal(r.tab, 'closed');
  const [create] = f.calls;
  assert.deepEqual(create.slice(0, 2), ['terminal', 'create']);
  const flag = name => create[create.indexOf(name) + 1];
  assert.equal(flag('--workspace'), f.repo); assert.equal(flag('--title'), '시니어 · qa/card-a');
  assert.match(flag('--idempotency-key'), new RegExp(`^kadan-senior-${r.adviceId}$`));
  const command = flag('--command');
  assert.match(command, new RegExp(`^/bin/bash .*senior-follow\\.sh .*${path.basename(r.evidencePath)} ${process.pid}$`));
  assert.ok(!create.join(' ').includes('KADAN_ROLE') && !command.includes('env '), '역할용 env 접두가 없어야 한다');
  assert.ok(!flag('--title').startsWith('kadan-'), 'kadan-* 세션 이름을 쓰지 않는다');
  assert.match(r.follow, /^tail -F .*diagnostic\.log$/);
  assert.ok(fs.existsSync(path.join(r.evidencePath, 'diagnostic.log')));
});

test('성공: 열고 닫은 뒤 advice 사건에 tab·rottieTerminalId가 남고, start·stop 사건과 바닥 목록에는 잡히지 않는다', async () => {
  const f = fixture();
  await f.run({spawn: f.spawnFn(), rottie: f.rottieFn()});
  assert.deepEqual(verbs(f.calls), ['create', 'close', 'show']);
  const [entry] = f.advices();
  assert.equal(entry.tab, 'closed'); assert.equal(entry.rottieTerminalId, 'term-1'); assert.equal(entry.reason, 'ok');
  assert.deepEqual(readLedger(f.home).filter(e => ['start', 'stop'].includes(e.kind)), []);
});

test('닫은 뒤에도 목록에 남아 있으면 자기 탭만 remove한다', async () => {
  const f = fixture();
  const r = await f.run({spawn: f.spawnFn(), rottie: f.rottieFn({lingering: true})});
  assert.deepEqual(verbs(f.calls), ['create', 'close', 'show', 'remove']);
  assert.ok(f.calls.slice(1).every(argv => argv[argv.indexOf('--terminal') + 1] === 'term-1'));
  assert.equal(r.tab, 'closed'); assert.equal(f.advices()[0].tabReason, 'removed-after-close');
});

test('닫기가 실패해도 자문은 ok이고 tab: close-failed가 남는다', async () => {
  const f = fixture();
  const r = await f.run({spawn: f.spawnFn(), rottie: f.rottieFn({closeError: new RottieFloorError('닫기 실패', {code: 'ROTTIE_INTERNAL'})})});
  assert.equal(r.reason, 'ok'); assert.equal(f.advices()[0].tab, 'close-failed'); assert.match(f.advices()[0].tabReason, /ROTTIE_INTERNAL/);
});

test('호출이 실패·시간 초과해도 탭을 닫고, 자문 실패 처리(던짐·원장)는 탭 유무와 같다', async () => {
  const f = fixture();
  await assert.rejects(() => f.run({spawn: f.spawnFn({status: 1}), rottie: f.rottieFn()}), /자문 실패\(call-failed\)/);
  const timeout = Object.assign(new Error('시간 초과'), {code: 'ETIMEDOUT'});
  await assert.rejects(() => f.run({spawn: f.spawnFn({error: timeout}), rottie: f.rottieFn()}), /자문 실패\(timeout\)/);
  assert.deepEqual(verbs(f.calls), ['create', 'close', 'show', 'create', 'close', 'show']);
  assert.deepEqual(f.advices().map(e => [e.reason, e.tab]), [['call-failed', 'closed'], ['timeout', 'closed']]);
});

test('create가 typed 오류(앱 꺼짐·workspace 없음)를 내도 자문은 ok이고 tab: skipped, workspace를 추가하지 않는다', async () => {
  for (const code of ['ROTTIE_APP_NOT_RUNNING', 'ROTTIE_WORKSPACE_NOT_OPEN']) {
    const f = fixture();
    const r = await f.run({spawn: f.spawnFn(), rottie: f.rottieFn({createError: new RottieFloorError('안 됨', {code, effect: 'none'})})});
    assert.equal(r.reason, 'ok'); assert.equal(r.tab, 'skipped'); assert.equal(f.advices()[0].tabReason, code);
    assert.deepEqual(verbs(f.calls), ['create']);
    assert.ok(!f.calls.some(argv => argv[0] === 'workspace'));
    assert.equal(f.advices()[0].rottieTerminalId, undefined);
  }
});

test('기본이 아닌 홈 + rottie는 허용 플래그 없이 거절되어 로티를 부르지 않고, 허용 플래그가 있으면 열린다', async () => {
  const f = fixture();
  const denied = envOn({KADAN_ALLOW_FAKE_ROTTIE: undefined});
  const r = await f.run({spawn: f.spawnFn(), rottie: f.rottieFn()}, {env: denied});
  assert.equal(r.reason, 'ok'); assert.equal(r.tab, 'skipped'); assert.equal(f.advices()[0].tabReason, 'KADAN_LIVE_FLOOR_DENIED');
  assert.deepEqual(f.calls, []);
  await f.run({spawn: f.spawnFn(), rottie: f.rottieFn()}, {env: {...denied, KADAN_ALLOW_LIVE_FLOOR: '1'}});
  assert.equal(verbs(f.calls)[0], 'create');
});

// 가짜 로티 실행 파일: 인자를 한 줄씩 기록하고 JSON 봉투로 답한다. show는 표시 파일이 있을 때만 남아 있다고 답한다.
function fakeRottieBin(dir) {
  const bin = path.join(dir, 'rottie');
  fs.writeFileSync(bin, `#!/bin/bash
printf '%s\\n' "$*" >>"${dir}/calls.log"
case "$2" in
  create) echo '{"ok":true,"result":{"terminal":{"id":"term-bin","state":"running","pid":7,"workspaceId":"ws"}},"runtime":{"build":"b"}}';;
  show) echo '{"ok":false,"error":{"code":"ROTTIE_TERMINAL_NOT_FOUND","message":"없다","effect":"none"}}'; exit 1;;
  *) echo '{"ok":true,"result":{}}';;
esac
`, {mode: 0o755});
  return bin;
}

test('가짜 로티 실행 파일(기본 호출 경로): create·close가 실제 인자로 나가고 SIGTERM에서도 close가 불린다', async () => {
  const f = fixture();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-senior-fakebin-'));
  const bin = fakeRottieBin(dir);
  const env = envOn({KADAN_ROTTIE_BIN: bin});
  await f.run({spawn: f.spawnFn()}, {env});
  const lines = fs.readFileSync(path.join(dir, 'calls.log'), 'utf8').trim().split('\n');
  assert.match(lines[0], /^terminal create --workspace .*repo --title 시니어 · qa\/card-a --command \/bin\/bash .* --idempotency-key kadan-senior-/);
  assert.deepEqual(lines.slice(1).map(l => l.split(' ').slice(0, 2).join(' ')), ['terminal close', 'terminal show']);

  // SIGTERM: 호출이 끝나지 않는 동안 신호를 받으면 탭을 닫고 143으로 나간다.
  fs.rmSync(path.join(dir, 'calls.log'));
  const harness = path.join(dir, 'harness.mjs');
  fs.writeFileSync(harness, `import fs from 'node:fs';
import {seniorCommand} from ${JSON.stringify(new URL('../src/senior.mjs', import.meta.url).href)};
await seniorCommand(['qa/card-a'], {question: '합칠까?'}, {home: ${JSON.stringify(f.home)}, by: 'qa-감독', env: ${JSON.stringify(env)},
  followScript: ${JSON.stringify(followScript)}, spawn: () => { fs.writeFileSync(${JSON.stringify(path.join(dir, 'spawned'))}, '1'); return new Promise(() => setInterval(() => {}, 1000)); }});
`);
  const child = spawn(process.execPath, [harness], {stdio: 'ignore'});
  const exited = new Promise(resolve => child.on('close', (code, signal) => resolve({code, signal})));
  const deadline = Date.now() + 10_000;
  // spawn이 불렸다는 것은 탭이 열리고 신호 처리기가 설치된 뒤라는 뜻이다.
  while (!fs.existsSync(path.join(dir, 'spawned')) && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
  assert.ok(fs.existsSync(path.join(dir, 'spawned')), '탭이 열리지 않았다');
  child.kill('SIGTERM');
  const result = await exited;
  assert.equal(result.code, 143);
  const after = fs.readFileSync(path.join(dir, 'calls.log'), 'utf8').trim().split('\n').map(l => l.split(' ').slice(0, 2).join(' '));
  assert.deepEqual(after, ['terminal create', 'terminal close', 'terminal show']);
});

function followSetup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-senior-follow-'));
  const env = {...process.env, KADAN_SENIOR_FOLLOW_INTERVAL: '0.1'};
  return {dir, env};
}
const waitClose = (child, ms = 15_000) => new Promise((resolve, reject) => {
  let out = '';
  child.stdout.on('data', d => { out += d; });
  const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`따라 보기가 끝나지 않았다: ${out}`)); }, ms);
  child.on('close', code => { clearTimeout(timer); resolve({code, out}); });
});

test('따라 보기: diagnostic.log가 늦게 생겨도 보여 주고, exit-code.txt가 생기면 종료 코드와 답변 경로를 보이며 끝난다', async () => {
  const {dir, env} = followSetup();
  const parent = spawn('sleep', ['60']);
  const child = spawn('/bin/bash', [followScript, dir, String(parent.pid)], {env});
  const done = waitClose(child);
  await new Promise(r => setTimeout(r, 300));
  fs.writeFileSync(path.join(dir, 'diagnostic.log'), '첫 줄\n둘째 줄\n');
  await new Promise(r => setTimeout(r, 2000));
  fs.writeFileSync(path.join(dir, 'exit-code.txt'), '0\n');
  const {code, out} = await done;
  parent.kill();
  assert.equal(code, 0); assert.match(out, /첫 줄\n둘째 줄/); assert.match(out, /시니어 호출 끝: 종료 코드 0, 답변: .*result\.txt/);
});

test('따라 보기: exit-code.txt가 없어도 부모 프로세스가 사라지면 끝난다(TERM으로 죽은 kadan senior)', async () => {
  const {dir, env} = followSetup();
  fs.writeFileSync(path.join(dir, 'diagnostic.log'), '진행\n');
  const parent = spawn('sleep', ['60']);
  const child = spawn('/bin/bash', [followScript, dir, String(parent.pid)], {env});
  const done = waitClose(child);
  await new Promise(r => setTimeout(r, 400));
  parent.kill('SIGKILL');
  const {code, out} = await done;
  assert.equal(code, 0); assert.match(out, /진행/); assert.match(out, /kadan senior가 사라졌다/);
});

test('따라 보기: 인자 오류는 거절하고 입력을 받지 않는다', () => {
  assert.equal(spawnSync('/bin/bash', [followScript], {encoding: 'utf8'}).status !== 0, true);
  assert.equal(spawnSync('/bin/bash', [followScript, os.tmpdir(), 'abc'], {encoding: 'utf8'}).status, 2);
  assert.equal(spawnSync('/bin/bash', [followScript, '/없는/폴더', '1'], {encoding: 'utf8'}).status, 2);
});

test('F2: close 뒤 show가 NOT_FOUND면 사라짐(remove 없음), 그 밖의 오류면 자기 id를 remove하고 실패하면 close-failed', async () => {
  const run = showError => {
    const calls = [];
    const out = closeSeniorTab({rottieTerminalId: 'own', call: argv => {
      calls.push(argv[1]);
      if (argv[1] === 'show') throw showError;
      if (argv[1] === 'remove' && showError.removeFails) throw new RottieFloorError('x', {code: 'ROTTIE_INTERNAL'});
      return {ok: true};
    }});
    return {out, calls};
  };
  assert.deepEqual(run(new RottieFloorError('없다', {code: 'ROTTIE_TERMINAL_NOT_FOUND', effect: 'none'})), {out: {tab: 'closed'}, calls: ['close', 'show']});
  const other = run(new RottieFloorError('내부', {code: 'ROTTIE_INTERNAL'}));
  assert.deepEqual(other.calls, ['close', 'show', 'remove']);
  assert.equal(other.out.tab, 'closed'); assert.match(other.out.tabReason, /^removed-after-show-error: ROTTIE_INTERNAL/);
  const bad = run(Object.assign(new RottieFloorError('내부', {code: 'ROTTIE_INTERNAL'}), {removeFails: true}));
  assert.deepEqual(bad.calls, ['close', 'show', 'remove']); assert.equal(bad.out.tab, 'close-failed'); assert.match(bad.out.tabReason, /remove/);
});

test('닫기 실패는 오류 코드와 가린 문구를 함께 남겨 원인을 가를 수 있고, 다시 닫는 횟수는 그대로다(KDN-TODO-013)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-tab-why-'));
  const env = {KADAN_ROTTIE_BIN: FAKE_BIN, KADAN_ALLOW_FAKE_ROTTIE: '1', KADAN_WINDOW: 'none'};
  let seq = 0;
  const fail = (error, verb = 'close') => {
    const dir = path.join(home, 'advice', `ask-${++seq}`, '1-codex-m'), calls = [];
    fs.mkdirSync(dir, {recursive: true});
    writeTabState(dir, {state: 'opened', rottieTerminalId: 't-1'});
    const rottie = argv => { calls.push(argv[1]); if (argv[1] === verb) throw error; return {ok: true}; };
    const out = closeKeptTab({home, env, dir, rottie});
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'tab.json'), 'utf8'));
    assert.deepEqual([out.tab, saved.state, saved.reason, saved.rottieTerminalId],
      ['close-failed', 'close-failed', out.tabReason, 't-1']);
    return {reason: out.tabReason, calls};
  };
  const unknown = message => new RottieFloorError(message, {code: 'ROTTIE_EFFECT_UNKNOWN'});
  // 같은 코드라도 서버의 닫기 실패인지 CLI 응답 없음인지 문구로 가른다. 코드는 한 번만 적는다.
  assert.deepEqual(fail(unknown('server close failed')),
    {reason: 'ROTTIE_EFFECT_UNKNOWN: server close failed', calls: ['close']});
  assert.equal(fail(unknown('no response within 15s')).reason, 'ROTTIE_EFFECT_UNKNOWN: no response within 15s');
  assert.deepEqual(fail(unknown('socket closed'), 'remove'),
    {reason: 'remove: ROTTIE_EFFECT_UNKNOWN: socket closed', calls: ['close', 'show', 'remove']});
  assert.equal(fail(Object.assign(new Error('spawnSync ETIMEDOUT'), {code: 'ETIMEDOUT'})).reason,
    'ETIMEDOUT: spawnSync ETIMEDOUT');
  assert.equal(fail(new Error('코드 없음')).reason, '코드 없음');
  assert.equal(fail(Object.assign(new Error(''), {code: 'ROTTIE_X'})).reason, 'ROTTIE_X');
  // 여러 줄 문구는 한 줄로, 긴 문구는 잘라 정리 줄과 원장 한 칸에 들어가게 한다.
  assert.equal(fail(unknown('first\n  second')).reason, 'ROTTIE_EFFECT_UNKNOWN: first second');
  assert.ok(fail(unknown('x'.repeat(5000))).reason.length <= 301);
  // 비밀값: 자르기 전에 가리므로 잘린 자리에 걸친 값도 남지 않는다.
  const secret = 'A1b2C3d4'.repeat(6);
  for (const text of [`Bearer ${secret}`, `ghp_${secret}`, `sk-${secret}`,
    `https://discord.com/api/webhooks/123/${secret}`, `https://discord.com/api/v10/webhooks/123/${secret}`,
    `xoxb-123456789012-123456789012-${secret}`, `xoxp-${secret}`,
    `${'y'.repeat(255)} Bearer ${secret}`]) {
    for (const verb of ['close', 'remove']) {
      const {reason} = fail(unknown(`stderr: ${text}`), verb);
      assert.ok(!reason.includes(secret.slice(0, 8)), reason);
      assert.match(reason, /ROTTIE_EFFECT_UNKNOWN: stderr: /);
    }
  }
});

test('F1: create 응답이 유실되면(effect unknown·형식 오류) tab: unknown과 키만 남기고 목록을 뒤지지 않는다', async () => {
  const f = fixture();
  for (const make of [() => argv => { f.calls.push(argv); throw new RottieFloorError('모름', {code: 'ROTTIE_JSON_PARSE', effect: 'unknown'}); },
    () => argv => { f.calls.push(argv); return {ok: true, result: {terminal: {id: 'x', state: 'exited'}}}; }]) {
    const r = await f.run({spawn: f.spawnFn(), rottie: make()});
    assert.equal(r.reason, 'ok'); assert.equal(r.tab, 'unknown');
  }
  const entries = f.advices();
  assert.ok(entries.every(e => e.tab === 'unknown' && /^kadan-senior-/.test(e.tabKey) && e.tabKey.endsWith(e.adviceId) && e.rottieTerminalId === undefined));
  assert.deepEqual(verbs(f.calls), ['create', 'create']);
});

for (const [signal, code] of [['SIGTERM', 143], ['SIGINT', 130]]) {
  test(`F1: create 응답을 기다리는 중 ${signal}를 받아도 응답 뒤 자기 탭을 close·show·remove하고 ${code}로 끝난다`, async () => {
    const f = fixture();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-senior-sig-'));
    const bin = path.join(dir, 'rottie'), log = path.join(dir, 'calls.log'), ready = path.join(dir, 'creating');
    // 가짜 로티: create는 표시를 남기고 0.8초 뒤에 답한다. show는 남아 있다고 답해 remove까지 가게 한다.
    fs.writeFileSync(bin, `#!/bin/bash
echo "$2" >>"${log}"
case "$2" in
  create) touch "${ready}"; sleep 0.8; echo '{"ok":true,"result":{"terminal":{"id":"term-sig","state":"running","pid":7,"workspaceId":"ws"}},"runtime":{"build":"b"}}';;
  *) echo '{"ok":true,"result":{}}';;
esac
`, {mode: 0o755});
    const harness = path.join(dir, 'harness.mjs');
    fs.writeFileSync(harness, `import {seniorCommand} from ${JSON.stringify(new URL('../src/senior.mjs', import.meta.url).href)};
await seniorCommand(['qa/card-a'], {question: '합칠까?'}, {home: ${JSON.stringify(f.home)}, by: 'qa-감독', env: ${JSON.stringify(envOn({KADAN_ROTTIE_BIN: bin}))},
  followScript: ${JSON.stringify(followScript)}, spawn: () => new Promise(() => setInterval(() => {}, 1000))});
`);
    const child = spawn(process.execPath, [harness], {stdio: 'ignore'});
    const exited = new Promise(resolve => child.on('close', (c, s) => resolve({code: c, signal: s})));
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(ready) && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
    assert.ok(fs.existsSync(ready), 'create가 시작되지 않았다');
    child.kill(signal);
    assert.equal((await exited).code, code);
    assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['create', 'close', 'show', 'remove']);
  });
}

// 라운드 2: 생성 응답이 유실돼도 키를 잃지 않는다 — 호출 폴더 tab.json과 interrupted 사건이 복구 근거다.
const tabJson = home => {
  // 증거 폴더는 advice/<askId>/<n>-<실행기>-<모델>이고, 탭 키는 adviceId로 만든다.
  const [ask] = fs.readdirSync(path.join(home, 'advice')), [sub] = fs.readdirSync(path.join(home, 'advice', ask));
  const dir = path.join(home, 'advice', ask, sub), state = JSON.parse(fs.readFileSync(path.join(dir, 'tab.json'), 'utf8'));
  return {id: state.key.replace('kadan-senior-', ''), dir, state};
};

test('R2: 터미널 Ctrl-C처럼 프로세스 그룹 전체가 SIGINT를 받아 로티 CLI도 죽어도 tab.json 키·unknown·interrupted 사건이 남고 remove는 0회', async () => {
  const f = fixture();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-senior-grp-'));
  const bin = path.join(dir, 'rottie'), log = path.join(dir, 'calls.log'), ready = path.join(dir, 'creating');
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs');
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, argv[1] + '\\n');
if (argv[1] === 'create') { process.on('SIGINT', () => process.exit(130)); fs.writeFileSync(${JSON.stringify(ready)}, '1'); setTimeout(() => {}, 3000); }
else console.log('{"ok":true,"result":{}}');
`, {mode: 0o755});
  const harness = path.join(dir, 'harness.mjs');
  fs.writeFileSync(harness, `import {seniorCommand} from ${JSON.stringify(new URL('../src/senior.mjs', import.meta.url).href)};
await seniorCommand(['qa/card-a'], {question: '합칠까?'}, {home: ${JSON.stringify(f.home)}, by: 'qa-감독', env: ${JSON.stringify(envOn({KADAN_ROTTIE_BIN: bin}))},
  followScript: ${JSON.stringify(followScript)}, spawn: () => new Promise(() => setInterval(() => {}, 1000))});
`);
  const child = spawn(process.execPath, [harness], {detached: true, stdio: 'ignore'});
  const exited = new Promise(resolve => child.on('close', (c, s) => resolve({code: c, signal: s})));
  const deadline = Date.now() + 10_000;
  while (!fs.existsSync(ready) && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
  assert.ok(fs.existsSync(ready), 'create가 시작되지 않았다');
  process.kill(-child.pid, 'SIGINT');
  assert.equal((await exited).code, 130);
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['create']);
  const {id, dir: evidenceDir, state} = tabJson(f.home);
  assert.equal(state.key, `kadan-senior-${id}`); assert.equal(state.state, 'unknown');
  const [entry] = f.advices();
  assert.equal(entry.reason, 'interrupted'); assert.equal(entry.tab, 'unknown'); assert.equal(entry.tabKey, state.key);
  assert.equal(entry.evidencePath, evidenceDir); assert.equal(entry.rottieTerminalId, undefined);
});

test('R2: 로티 CLI가 JSON 없이 비정상 종료(130·신호)해도 skipped가 아니라 unknown이고 키가 남으며 remove·목록 조회가 없다', async () => {
  for (const body of ['process.exit(130);', 'process.kill(process.pid, "SIGKILL");', 'console.log("not json"); process.exit(0);']) {
    const f = fixture();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-senior-nojson-'));
    const bin = path.join(dir, 'rottie'), log = path.join(dir, 'calls.log');
    fs.writeFileSync(bin, `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(log)}, process.argv[3] + '\\n');\n${body}\n`, {mode: 0o755});
    const r = await f.run({spawn: f.spawnFn()}, {env: envOn({KADAN_ROTTIE_BIN: bin})});
    assert.equal(r.reason, 'ok'); assert.equal(r.tab, 'unknown');
    const {id, state} = tabJson(f.home);
    assert.equal(state.state, 'unknown'); assert.equal(f.advices()[0].tabKey, `kadan-senior-${id}`);
    assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['create']);
  }
});

test('R2: tab.json은 create 전에 creating으로 쓰이고 열림·닫힘으로 갱신된다, skipped(생성 없음 확실)는 키 없이 tab: skipped', async () => {
  const f = fixture();
  let seenBeforeCreate = null;
  const r = await f.run({spawn: f.spawnFn(), rottie: argv => {
    if (argv[1] === 'create') { const t = tabJson(f.home); seenBeforeCreate = t.state; }
    return f.rottieFn()(argv);
  }});
  assert.equal(seenBeforeCreate.state, 'creating'); assert.equal(seenBeforeCreate.key, `kadan-senior-${r.adviceId}`);
  assert.equal(JSON.parse(fs.readFileSync(path.join(r.evidencePath, 'tab.json'), 'utf8')).state, 'closed');
  const g = fixture();
  const s = await g.run({spawn: g.spawnFn(), rottie: g.rottieFn({createError: new RottieFloorError('안 됨', {code: 'ROTTIE_APP_NOT_RUNNING', effect: 'none'})})});
  assert.equal(s.tab, 'skipped'); assert.equal(g.advices()[0].tabKey, undefined);
});

test('R3: 로티 실행 파일 첫 인자 가드 — status|workspace|terminal|recovery가 아니면 spawn 0회와 ROTTIE_ARGV_REJECTED(effect none)', () => {
  const bin = process.env.KADAN_ROTTIE_BIN, allow = process.env.KADAN_ALLOW_FAKE_ROTTIE;
  process.env.KADAN_ROTTIE_BIN = '/fake/rottie'; process.env.KADAN_ALLOW_FAKE_ROTTIE = '1';
  try {
    let spawns = 0;
    const fake = () => { spawns++; return {status: 0, stdout: '{"ok":true,"result":{}}', stderr: ''}; };
    for (const argv of [[], ['--version'], ['statu'], [''], ['Status'], [['terminal']], null, undefined]) {
      assert.throws(() => runRottie(argv, fake), error => error.code === 'ROTTIE_ARGV_REJECTED' && error.effect === 'none');
      assert.throws(() => assertRottieArgv(argv), /ROTTIE_ARGV_REJECTED/);
    }
    assert.equal(spawns, 0);
    for (const argv of [['status', '--json'], ['terminal', 'create', '--json'], ['workspace', 'add', '--json'], ['recovery', 'relaunch', '--json']]) runRottie(argv, fake);
    assert.equal(spawns, 4);
  } finally {
    if (bin === undefined) delete process.env.KADAN_ROTTIE_BIN; else process.env.KADAN_ROTTIE_BIN = bin;
    if (allow === undefined) delete process.env.KADAN_ALLOW_FAKE_ROTTIE; else process.env.KADAN_ALLOW_FAKE_ROTTIE = allow;
  }
});

test('R3: JSON으로 못 쓰는 첫 인자(BigInt·순환 객체·toJSON 예외)도 TypeError가 아니라 ROTTIE_ARGV_REJECTED 안내 문구다', () => {
  const selfRef = {name: 'loop'}; selfRef.self = selfRef;
  const badJson = {toJSON() { throw new Error('toJSON 실패'); }};
  const rejected = error => error instanceof RottieFloorError && error.code === 'ROTTIE_ARGV_REJECTED'
    && error.effect === 'none' && error.exitCode === 2 && error.message.includes('받은 값: ');
  const unjsonable = [[[10n], '10n'], [[selfRef], '[Circular'], [[badJson], 'toJSON'], [[Symbol('s')], 'Symbol(s)']];
  for (const [argv, shown] of unjsonable) {
    assert.throws(() => assertRottieArgv(argv), error => rejected(error) && error.message.includes(shown));
  }
  // 기존 표시는 그대로다.
  for (const [argv, shown] of [[['statu'], '"statu"'], [[null], 'null'], [[], 'null']]) {
    assert.throws(
      () => assertRottieArgv(argv),
      error => rejected(error) && error.message.includes(`받은 값: ${shown})`),
    );
  }
  const bin = process.env.KADAN_ROTTIE_BIN, allow = process.env.KADAN_ALLOW_FAKE_ROTTIE;
  process.env.KADAN_ROTTIE_BIN = '/fake/rottie'; process.env.KADAN_ALLOW_FAKE_ROTTIE = '1';
  try {
    let spawns = 0;
    const fake = () => { spawns++; return {status: 0, stdout: '{"ok":true,"result":{}}', stderr: ''}; };
    for (const argv of [[10n], [selfRef]]) assert.throws(() => runRottie(argv, fake), rejected);
    assert.equal(spawns, 0);
  } finally {
    if (bin === undefined) delete process.env.KADAN_ROTTIE_BIN; else process.env.KADAN_ROTTIE_BIN = bin;
    if (allow === undefined) delete process.env.KADAN_ALLOW_FAKE_ROTTIE;
    else process.env.KADAN_ALLOW_FAKE_ROTTIE = allow;
  }
});

test('R3: 가드를 붙인 다른 호출 곳(adopt rottieQuery)도 잘못된 첫 인자는 실행하지 않는다', async () => {
  const {rottieQuery} = await import('../src/adopt-process.mjs');
  let spawns = 0;
  const run = () => { spawns++; return {status: 0, stdout: '{}'}; };
  for (const args of [[], ['--version'], ['termnal', 'list']]) assert.throws(() => rottieQuery('/fake/rottie', args, run), /ROTTIE_ARGV_REJECTED/);
  assert.equal(spawns, 0);
});

// 2026-11-19 검수 발견 2: 내보낼 때 닫지 못한 탭을 세션 없이도 다시 찾으려고 홈에 탭마다 표지 파일을 둔다.
test('닫을 탭 표지: 표지는 실마리일 뿐이다 — 이 홈의 호출 폴더이고 탭 기록의 id와 같을 때만 닫고, 믿을 수 없는 표지는 닫지 않고 이유를 보인다. 미리보기는 아무것도 바꾸지 않는다', () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kso-')));
  const folder = path.join(home, OPEN_TABS_DIR);
  const call = (ask, state, socket = 'sock-a') => {
    const dir = path.join(home, 'advice', ask, '1-codex-m');
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(path.join(dir, 'tab.json'), JSON.stringify(state));
    if (socket) fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify({session: `senior-${ask}`, socket, dir}));
    return dir;
  };
  const good = call('ask-good', {state: 'opened', rottieTerminalId: 't-good'}), failed = call('ask-failed', {state: 'close-failed', rottieTerminalId: 't-failed'});
  const differs = call('ask-differs', {state: 'opened', rottieTerminalId: 't-real'}), closed = call('ask-closed', {state: 'closed', rottieTerminalId: 't-closed'});
  const live = call('ask-live', {state: 'opened', rottieTerminalId: 't-live'});
  // 다른 소켓에서 뜬 호출의 탭과, 세션 기록이 없는 호출의 탭: 그 세션이 살아 있을 수 있어 닫지 않는다.
  const elsewhere = call('ask-elsewhere', {state: 'opened', rottieTerminalId: 't-elsewhere'}, 'sock-b');
  const unknown = call('ask-unknown', {state: 'opened', rottieTerminalId: 't-unknown'}, null);
  rememberOpenTab(home, elsewhere, 't-elsewhere'); rememberOpenTab(home, unknown, 't-unknown');
  rememberOpenTab(home, good, 't-good'); rememberOpenTab(home, failed, 't-failed'); rememberOpenTab(home, differs, 't-other');
  rememberOpenTab(home, closed, 't-closed'); rememberOpenTab(home, live, 't-live');
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'kso-out-'));
  fs.writeFileSync(path.join(outside, 'tab.json'), JSON.stringify({state: 'opened', rottieTerminalId: 't-outside'}));
  fs.writeFileSync(path.join(folder, 'x--outside.json'), JSON.stringify({dir: outside, rottieTerminalId: 't-outside'}));
  fs.writeFileSync(path.join(folder, 'broken.json'), '{깨진 표지');
  // 이름이 그 호출 폴더에서 나온 이름이 아닌 표지(다른 표지를 베낀 것)도 믿지 않는다.
  fs.writeFileSync(path.join(folder, 'copied--name.json'), JSON.stringify({dir: good, rottieTerminalId: 't-good'}));
  assert.deepEqual(Object.fromEntries(listOpenTabs(home).map(row => [path.basename(row.file), row.status === 'invalid' ? row.why : row.status])), {
    'ask-good--1-codex-m.json': 'pending', 'ask-failed--1-codex-m.json': 'pending', 'ask-live--1-codex-m.json': 'pending', 'ask-closed--1-codex-m.json': 'stale',
    'ask-elsewhere--1-codex-m.json': 'pending', 'ask-unknown--1-codex-m.json': 'pending',
    'ask-differs--1-codex-m.json': 'tab-id-differs', 'x--outside.json': 'marker-outside-home', 'broken.json': 'marker-unreadable', 'copied--name.json': 'marker-name-differs'});
  const calls = [];
  const rottie = argv => { calls.push([argv[1], argv[argv.indexOf('--terminal') + 1]]); if (argv[1] === 'show') throw new RottieFloorError('없다', {code: 'ROTTIE_TERMINAL_NOT_FOUND', effect: 'none'}); return {ok: true, result: {}}; };
  const env = {KADAN_ROTTIE_BIN: '/fake/rottie', KADAN_ALLOW_FAKE_ROTTIE: '1', KADAN_SENIOR_TAB: 'off', KADAN_WINDOW: 'none'};
  const seen = new Set([live]); // 살아 있는 세션의 탭은 건드리지 않는다
  const summary = rows => rows.map(row => [path.basename(path.dirname(row.dir ?? '/?/?')), row.action, row.why]).sort();
  // 미리보기: 닫을 것만 보이고 표지·탭 기록·로티 어느 것도 건드리지 않는다(낡은 표지도 지우지 않는다).
  const before = fs.readdirSync(folder).sort();
  // 세션 유무 판정(제품에서는 기록의 세션 이름으로 같은 소켓에 직접 조회한다): 여기서는 소켓 sock-a의 정리를 흉내 낸다.
  const presenceOf = socket => dir => dir === unknown ? {state: 'unknown', why: 'session-record-missing'}
    : (dir === elsewhere ? 'sock-b' : 'sock-a') !== socket ? {state: 'unknown', why: 'other-socket'} : {state: 'gone'};
  const dry = sweepOpenTabs({home, env, rottie, seen, presence: presenceOf('sock-a'), dryRun: true});
  assert.deepEqual(summary(dry), [['?', 'tab-left', 'marker-unreadable'], ['ask-differs', 'tab-left', 'tab-id-differs'], ['ask-failed', 'tab-would-close', undefined],
    ['ask-elsewhere', 'tab-left', 'other-socket'], ['ask-unknown', 'tab-left', 'session-record-missing'],
    ['ask-good', 'tab-left', 'marker-name-differs'], ['ask-good', 'tab-would-close', undefined], [path.basename(path.dirname(outside)), 'tab-left', 'marker-outside-home']].sort());
  assert.deepEqual(calls, []); assert.deepEqual(fs.readdirSync(folder).sort(), before);
  // 본 실행: 믿을 수 있는 두 탭만 자기 id로 닫는다(닫기에 실패했던 탭 포함). 스위치 off·창 none이어도 닫는다. 낡은 표지는 지우고, 믿을 수 없는 표지는 남긴다.
  const done = sweepOpenTabs({home, env, rottie, seen, presence: presenceOf('sock-a')});
  assert.deepEqual(calls.filter(([verb]) => verb === 'close').map(([, id]) => id).sort(), ['t-failed', 't-good']);
  assert.deepEqual(done.filter(row => row.action === 'tab-closed').length, 2);
  assert.deepEqual(fs.readdirSync(folder).sort(), ['ask-differs--1-codex-m.json', 'ask-elsewhere--1-codex-m.json', 'ask-live--1-codex-m.json', 'ask-unknown--1-codex-m.json',
    'broken.json', 'copied--name.json', 'x--outside.json']);
  // 같은 홈을 다른 소켓으로 정리하면 그 소켓의 호출(ask-elsewhere)만 세션 없는 탭으로 닫는다. 살아 있다고 본 세션(ask-live)은 sock-a의 것이라 건드리지 않는다.
  const other = sweepOpenTabs({home, env, rottie, seen: new Set(), presence: presenceOf('sock-b')});
  assert.deepEqual(other.filter(row => row.action === 'tab-closed').map(row => row.id), ['t-elsewhere']);
  assert.ok(!calls.some(([, id]) => id === 't-live'), '다른 소켓의 정리가 살아 있는 세션의 탭을 닫지 않는다');
  assert.equal(other.find(row => row.id === 't-live').why, 'other-socket');
  assert.equal(JSON.parse(fs.readFileSync(path.join(outside, 'tab.json'), 'utf8')).state, 'opened', '다른 홈의 탭 기록은 그대로다');
  // 로티 실행 파일이 없으면 닫지 않고 표지를 만든다(표지 없이 남아 있던 탭도 다음에 찾는다). 운영 로티 보호에 걸려도 같다.
  const lone = call('ask-lone', {state: 'opened', rottieTerminalId: 't-lone'});
  assert.deepEqual(closeKeptTab({home, env: {}, dir: lone, rottie}), {tab: 'close-skipped', tabReason: 'rottie-bin-missing'});
  assert.ok(fs.existsSync(path.join(folder, 'ask-lone--1-codex-m.json')));
  assert.deepEqual(closeKeptTab({home, env: {KADAN_ROTTIE_BIN: '/fake/rottie', KADAN_WINDOW: 'none'}, dir: lone, rottie}), {tab: 'close-skipped', tabReason: 'KADAN_LIVE_FLOOR_DENIED'});
  assert.ok(!calls.some(([, id]) => id === 't-lone'), '보호에 걸리면 로티 호출 0회');
  assert.deepEqual(closeKeptTab({home, env, dir: lone, rottie}), {tab: 'closed'});
  assert.equal(fs.existsSync(path.join(folder, 'ask-lone--1-codex-m.json')), false);
  assert.equal(closeKeptTab({home, env, dir: lone, rottie}), null, '닫힌 탭은 다시 닫지 않는다');
  // 사람이 로티에서 그 탭을 이미 닫았다(close가 '그런 탭 없음'으로 던진다): 닫힌 것으로 치고 표지를 지운다. 다른 오류는 실패로 남아 다시 시도한다.
  const manual = call('ask-manual', {state: 'opened', rottieTerminalId: 't-manual'});
  rememberOpenTab(home, manual, 't-manual');
  const throwing = code => argv => { throw new RottieFloorError('닫기 오류(주입)', {code, effect: 'none'}); };
  assert.deepEqual(closeKeptTab({home, env, dir: manual, rottie: throwing('ROTTIE_INTERNAL')}),
    {tab: 'close-failed', tabReason: 'ROTTIE_INTERNAL: 닫기 오류(주입)'});
  assert.ok(fs.existsSync(path.join(folder, 'ask-manual--1-codex-m.json')));
  assert.deepEqual(closeKeptTab({home, env, dir: manual, rottie: throwing('ROTTIE_TERMINAL_NOT_FOUND')}), {tab: 'closed', tabReason: 'already-gone'});
  assert.equal(fs.existsSync(path.join(folder, 'ask-manual--1-codex-m.json')), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(manual, 'tab.json'), 'utf8')).state, 'closed');
});

// 2026-11-19 재검수 발견 1·2와 파일 안전: '모름'을 '끝남'으로 읽지 않는다 — 확실히 확인한 경우에만 탭을 닫고 표지를 지운다.
test('닫을 탭 표지의 판정: 세션이 있거나 모르면 탭을 두고, 탭 기록을 읽지 못하면 표지를 지우지 않으며, 링크로 된 표지·탭 기록·표지 폴더는 읽지도 쓰지도 않는다', t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kso-')));
  const folder = path.join(home, OPEN_TABS_DIR);
  const call = (ask, state) => { const dir = path.join(home, 'advice', ask, '1-codex-m'); fs.mkdirSync(dir, {recursive: true}); fs.writeFileSync(path.join(dir, 'tab.json'), JSON.stringify(state)); return dir; };
  const calls = [];
  const rottie = argv => { calls.push([argv[1], argv[argv.indexOf('--terminal') + 1]]); if (argv[1] === 'show') throw new RottieFloorError('없다', {code: 'ROTTIE_TERMINAL_NOT_FOUND', effect: 'none'}); return {ok: true, result: {}}; };
  const env = {KADAN_ROTTIE_BIN: '/fake/rottie', KADAN_ALLOW_FAKE_ROTTIE: '1'};
  const markers = () => fs.readdirSync(folder).sort();
  const status = () => Object.fromEntries(listOpenTabs(home).map(row => [path.basename(row.file), row.status === 'invalid' ? row.why : row.status]));
  const sweep = (presence, more = {}) => sweepOpenTabs({home, env, rottie, seen: new Set(), presence, ...more}).map(row => [row.id, row.action, row.why]);
  // (1) 세션 유무: 없음이 확정됐을 때만 닫는다. 그 이름의 세션이 있거나(present) 모르면(unknown·판정이 던짐) 탭을 두고 이유를 보인다.
  const one = call('ask-one', {state: 'opened', rottieTerminalId: 't-one'});
  rememberOpenTab(home, one, 't-one');
  assert.deepEqual(sweep(() => ({state: 'present'})), [['t-one', 'tab-left', 'session-present']]);
  assert.deepEqual(sweep(() => ({state: 'unknown', why: 'query-failed'})), [['t-one', 'tab-left', 'query-failed']]);
  assert.deepEqual(sweep(() => { throw new Error('조회가 던짐'); }), [['t-one', 'tab-left', 'query-failed']]);
  assert.deepEqual(sweep(() => undefined), [['t-one', 'tab-left', 'query-failed']]);
  assert.deepEqual(calls, [], '없음이 확정되지 않으면 로티 호출 0회'); assert.deepEqual(markers(), ['ask-one--1-codex-m.json']);
  // (2) 탭 기록을 읽지 못함(깨진 글·모양 오류·없음): 닫힌 탭과 다르다 — 표지를 지우지 않고 이유를 보인다. 되돌리면 다시 닫을 수 있다.
  const tabFile = path.join(one, 'tab.json'), good = fs.readFileSync(tabFile, 'utf8');
  for (const [text, why] of [['{', 'tab-record-bad-json'], ['[1]', 'tab-record-bad-shape'], ['{"rottieTerminalId":"t-one"}', 'tab-record-bad-shape'], [null, 'tab-record-missing']]) {
    if (text == null) fs.unlinkSync(tabFile); else fs.writeFileSync(tabFile, text);
    assert.deepEqual(status(), {'ask-one--1-codex-m.json': why});
    assert.deepEqual(sweep(() => ({state: 'gone'})), [['t-one', 'tab-left', why]]);
    assert.deepEqual(markers(), ['ask-one--1-codex-m.json'], `${why}: 표지를 지우지 않는다`);
    if (text != null) assert.deepEqual(closeKeptTab({home, env, dir: one, rottie}), {tab: 'close-skipped', tabReason: why});
  }
  assert.deepEqual(calls, []);
  // 열지 않은 상태(skipped 등)의 기록도 '닫힘'이 아니다: 표지를 두고 이유를 보인다. 정상으로 읽은 '닫힘'만 표지를 지운다.
  fs.writeFileSync(tabFile, JSON.stringify({state: 'skipped', rottieTerminalId: 't-one'}));
  assert.deepEqual(sweep(() => ({state: 'gone'})), [['t-one', 'tab-left', 'tab-state-not-open']]); assert.equal(markers().length, 1);
  fs.writeFileSync(tabFile, good);
  assert.deepEqual(sweep(() => ({state: 'gone'})), [['t-one', 'tab-closed', undefined]]);
  assert.deepEqual(calls, [['close', 't-one'], ['show', 't-one']]); assert.deepEqual(markers(), []);
  rememberOpenTab(home, one, 't-one');
  assert.deepEqual(status(), {'ask-one--1-codex-m.json': 'stale'}, '정상으로 읽었고 이미 닫힘');
  assert.deepEqual(sweep(() => ({state: 'gone'}), {dryRun: true}), []); assert.equal(markers().length, 1, '미리보기는 낡은 표지도 지우지 않는다');
  assert.deepEqual(sweep(() => ({state: 'gone'})), []); assert.deepEqual(markers(), []);
  // (3) 링크로 된 탭 기록: 따라가 읽지 않고(닫지 않음) 따라가 쓰지도 않는다.
  const linked = call('ask-linked', {state: 'opened', rottieTerminalId: 't-linked'});
  const target = path.join(home, 'elsewhere-tab.json');
  fs.renameSync(path.join(linked, 'tab.json'), target); fs.symlinkSync(target, path.join(linked, 'tab.json'));
  rememberOpenTab(home, linked, 't-linked');
  const before = calls.length, targetText = fs.readFileSync(target, 'utf8');
  assert.deepEqual(status(), {'ask-linked--1-codex-m.json': 'tab-record-not-regular'});
  assert.deepEqual(sweep(() => ({state: 'gone'})), [['t-linked', 'tab-left', 'tab-record-not-regular']]);
  assert.deepEqual(closeKeptTab({home, env, dir: linked, rottie}), {tab: 'close-skipped', tabReason: 'tab-record-not-regular'});
  writeTabState(linked, {state: 'closed'});
  assert.equal(fs.readFileSync(target, 'utf8'), targetText, '링크 너머의 파일을 고치지 않는다');
  assert.ok(fs.lstatSync(path.join(linked, 'tab.json')).isSymbolicLink()); assert.equal(calls.length, before);
  // (4) 링크로 된 표지: 따라가 읽지 않고(그 표지로는 닫지 않는다), 그 자리에 표지를 쓰지도 않는다(링크는 그대로 남고 링크 너머도 그대로다).
  const real = call('ask-real', {state: 'opened', rottieTerminalId: 't-real'});
  const decoy = path.join(home, 'decoy-marker.json'), decoyText = JSON.stringify({dir: real, rottieTerminalId: 't-real'});
  fs.writeFileSync(decoy, decoyText); fs.symlinkSync(decoy, path.join(folder, 'ask-real--1-codex-m.json'));
  assert.equal(status()['ask-real--1-codex-m.json'], 'marker-not-regular');
  assert.ok(sweep(() => ({state: 'gone'})).some(row => row[1] === 'tab-left' && row[2] === 'marker-not-regular'));
  assert.equal(calls.length, before, '링크 표지로는 닫지 않는다');
  rememberOpenTab(home, real, 't-real');
  assert.equal(fs.readFileSync(decoy, 'utf8'), decoyText, '링크 너머의 파일을 고치지 않는다');
  assert.ok(fs.lstatSync(path.join(folder, 'ask-real--1-codex-m.json')).isSymbolicLink(), '링크 자리에는 쓰지 않는다');
  assert.equal(status()['ask-real--1-codex-m.json'], 'marker-not-regular');
  // 표지 자리가 폴더여도 쓰지 않고, 임시 파일을 남기지 않는다.
  const blocked = call('ask-blocked', {state: 'opened', rottieTerminalId: 't-blocked'});
  fs.mkdirSync(path.join(folder, 'ask-blocked--1-codex-m.json'));
  rememberOpenTab(home, blocked, 't-blocked');
  assert.ok(fs.lstatSync(path.join(folder, 'ask-blocked--1-codex-m.json')).isDirectory());
  assert.equal(status()['ask-blocked--1-codex-m.json'], 'marker-not-regular');
  assert.deepEqual(fs.readdirSync(folder).filter(name => name.endsWith('.tmp')), [], '임시 파일이 남지 않는다');
  // 정규 파일 표지는 덮어쓴다(같은 탭을 다시 기억해도 하나다).
  rememberOpenTab(home, one, 't-one'); rememberOpenTab(home, one, 't-one');
  assert.ok(fs.lstatSync(path.join(folder, 'ask-one--1-codex-m.json')).isFile());
  fs.unlinkSync(path.join(folder, 'ask-one--1-codex-m.json'));
  // (5) 호출 폴더가 링크를 거쳐 이 홈의 advice/ 밖을 가리키면(글자로는 안쪽) 실제 경로로 보고 거절한다.
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kso-out-')));
  fs.mkdirSync(path.join(outside, '1-codex-m')); fs.writeFileSync(path.join(outside, '1-codex-m', 'tab.json'), JSON.stringify({state: 'opened', rottieTerminalId: 't-out'}));
  fs.symlinkSync(outside, path.join(home, 'advice', 'ask-out'));
  rememberOpenTab(home, path.join(home, 'advice', 'ask-out', '1-codex-m'), 't-out');
  assert.equal(status()['ask-out--1-codex-m.json'], 'marker-outside-home');
  assert.ok(!sweep(() => ({state: 'gone'})).some(row => row[0] === 't-out' && row[1] !== 'tab-left'));
  assert.ok(!calls.some(([, id]) => id === 't-out'));
  // (6) 표지 폴더가 링크면 읽지도 쓰지도 않는다.
  const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kso-')));
  const away = fs.mkdtempSync(path.join(os.tmpdir(), 'kso-away-'));
  fs.symlinkSync(away, path.join(other, OPEN_TABS_DIR));
  const dir = path.join(other, 'advice', 'ask-x', '1-codex-m'); fs.mkdirSync(dir, {recursive: true});
  rememberOpenTab(other, dir, 't-x');
  assert.deepEqual(fs.readdirSync(away), [], '링크 너머 폴더에 표지를 쓰지 않는다');
  assert.deepEqual(listOpenTabs(other).map(row => row.why), ['marker-folder-not-directory']);
  // 표지 폴더를 두 호출이 동시에 처음 만드는 경우: 늦은 쪽이 '이미 있음'을 받아도 표지를 쓴다(조용히 잃지 않는다).
  const racing = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kso-')));
  const first = path.join(racing, 'advice', 'ask-a', '1-codex-m'), second = path.join(racing, 'advice', 'ask-b', '1-codex-m');
  const mkdir = fs.mkdirSync;
  t.mock.method(fs, 'mkdirSync', (target, options) => {
    // 폴더가 없다고 본 직후 다른 호출이 먼저 만들었다.
    if (target === path.join(racing, OPEN_TABS_DIR)) { mkdir(target, options); rememberOpenTab(racing, second, 't-b'); throw Object.assign(new Error('이미 있다'), {code: 'EEXIST'}); }
    return mkdir(target, options);
  });
  rememberOpenTab(racing, first, 't-a');
  t.mock.restoreAll();
  assert.deepEqual(fs.readdirSync(path.join(racing, OPEN_TABS_DIR)).sort(), ['ask-a--1-codex-m.json', 'ask-b--1-codex-m.json']);
});

// 2026-11-19 재검수 2: 닫힘 기록이기만 하면 표지를 지웠다. 표지를 지우는 근거는 "정상으로 읽은, 바로 그 탭의 닫힘"뿐이다.
test('닫힘 기록의 탭 id 대조: 기록의 탭 id가 없거나 형식이 틀리거나 표지와 다르면 표지를 남기고 이유를 보인다 — 같은 id의 닫힘만 로티 호출 없이 표지를 지운다', () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kso-')));
  const folder = path.join(home, OPEN_TABS_DIR);
  const dir = path.join(home, 'advice', 'ask-one', '1-codex-m');
  fs.mkdirSync(dir, {recursive: true});
  const tabFile = path.join(dir, 'tab.json'), write = value => fs.writeFileSync(tabFile, JSON.stringify(value));
  const calls = [];
  const rottie = argv => { calls.push([argv[1], argv[argv.indexOf('--terminal') + 1]]); if (argv[1] === 'show') throw new RottieFloorError('없다', {code: 'ROTTIE_TERMINAL_NOT_FOUND', effect: 'none'}); return {ok: true, result: {}}; };
  const env = {KADAN_ROTTIE_BIN: '/fake/rottie', KADAN_ALLOW_FAKE_ROTTIE: '1'};
  const markers = () => fs.readdirSync(folder).sort();
  const sweep = (more = {}) => sweepOpenTabs({home, env, rottie, seen: new Set(), presence: () => ({state: 'gone'}), ...more}).map(row => [row.id, row.action, row.why]);
  write({state: 'opened', rottieTerminalId: 't-one'});
  rememberOpenTab(home, dir, 't-one');
  const cases = [
    [{state: 'closed'}, 'tab-id-missing'], [{state: 'closed', rottieTerminalId: null}, 'tab-id-missing'],
    [{state: 'closed', rottieTerminalId: ['t-one']}, 'tab-id-bad-shape'], [{state: 'closed', rottieTerminalId: ''}, 'tab-id-bad-shape'],
    [{state: 'closed', rottieTerminalId: 7}, 'tab-id-bad-shape'], [{state: 'closed', rottieTerminalId: 't-other'}, 'tab-id-differs'],
  ];
  for (const [sample, why] of cases) {
    write(sample);
    // 표지 훑기(미리보기·본 실행)와 세션 줄에서 바로 정리하는 길(closeKeptTab) 모두 표지를 남기고 같은 이유를 낸다.
    assert.deepEqual(listOpenTabs(home).map(row => [row.status, row.why]), [['invalid', why]], JSON.stringify(sample));
    assert.deepEqual(sweep({dryRun: true}), [['t-one', 'tab-left', why]]);
    assert.deepEqual(sweep(), [['t-one', 'tab-left', why]]);
    assert.deepEqual(closeKeptTab({home, env, dir, rottie}), {tab: 'close-skipped', tabReason: why});
    assert.deepEqual(markers(), ['ask-one--1-codex-m.json'], `${why}: 표지를 지우지 않는다`);
  }
  assert.deepEqual(calls, [], '닫힘 기록으로는 로티를 부르지 않는다');
  // 열린 기록인데 탭 id가 없거나 틀려도 같다(다른 탭을 닫지 않는다).
  write({state: 'opened', rottieTerminalId: 't-other'});
  assert.deepEqual(sweep(), [['t-one', 'tab-left', 'tab-id-differs']]);
  write({state: 'opened'});
  assert.deepEqual(sweep(), [['t-one', 'tab-left', 'tab-id-missing']]);
  assert.deepEqual(calls, []); assert.equal(markers().length, 1);
  // 원래 기록을 되돌리면 그 탭을 닫고 표지를 지운다.
  write({state: 'opened', rottieTerminalId: 't-one'});
  assert.deepEqual(sweep(), [['t-one', 'tab-closed', undefined]]);
  assert.deepEqual(calls, [['close', 't-one'], ['show', 't-one']]); assert.deepEqual(markers(), []);
  // 반대 대조: 표지와 같은 id의 닫힘은 로티를 부르지 않고 표지를 지운다 — 훑기와 바로 정리하는 길 모두.
  rememberOpenTab(home, dir, 't-one');
  assert.deepEqual(listOpenTabs(home).map(row => row.status), ['stale']);
  assert.deepEqual(sweep({dryRun: true}), []); assert.equal(markers().length, 1, '미리보기는 지우지 않는다');
  assert.deepEqual(sweep(), []); assert.deepEqual(markers(), []);
  rememberOpenTab(home, dir, 't-one');
  assert.equal(closeKeptTab({home, env, dir, rottie}), null); assert.deepEqual(markers(), []);
  assert.equal(calls.length, 2, '같은 id의 닫힘에는 로티 호출이 늘지 않는다');
  // 닫기에 성공했을 때도 표지가 닫은 탭의 것일 때만 지운다: 다른 탭 id의 표지는 남기고, 닫기에 실패해도 그 표지를 덮어쓰지 않는다.
  write({state: 'opened', rottieTerminalId: 't-new'});
  rememberOpenTab(home, dir, 't-old');
  assert.deepEqual(closeKeptTab({home, env, dir, rottie}), {tab: 'closed'});
  assert.equal(JSON.parse(fs.readFileSync(path.join(folder, 'ask-one--1-codex-m.json'), 'utf8')).rottieTerminalId, 't-old', '다른 탭의 표지는 그대로다');
  write({state: 'opened', rottieTerminalId: 't-new'});
  const failing = argv => { throw new RottieFloorError('닫기 오류(주입)', {code: 'ROTTIE_INTERNAL', effect: 'none'}); };
  assert.deepEqual(closeKeptTab({home, env, dir, rottie: failing}),
    {tab: 'close-failed', tabReason: 'ROTTIE_INTERNAL: 닫기 오류(주입)',
    manualClose: {why: 'tab-id-differs', rottieTerminalId: 't-new', dir}}, '다음 정리가 이 탭을 다시 닫지 않는다는 것을 함께 알린다');
  assert.equal(JSON.parse(fs.readFileSync(path.join(folder, 'ask-one--1-codex-m.json'), 'utf8')).rottieTerminalId, 't-old', '실패해도 다른 탭의 표지를 덮어쓰지 않는다');
});
