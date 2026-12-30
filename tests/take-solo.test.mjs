// 자유 세션(solo) PR 3: `kadan take --profile solo` — 카단 밖 대화(claude·codex)를 자유 세션으로 들이기.
// 이름·모델·거절은 주입한 값으로 보고, 마지막 시험만 격리 홈·격리 tmux에서 가짜 codex로 실제 CLI를 왕복한다.
// 역할·모델·레포 이름은 모두 가짜다. 실제 AI·운영 홈·로티는 건드리지 않는다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {ADOPT_PROFILES, ADOPT_USAGE, TAKE_PROFILES, runAdopt, soloAdoptPrompt} from '../src/adopt.mjs';
import {acceptTransfer, prepareTransfer, transferStatus} from '../src/adopt-transfer.mjs';
import {notifyAdoption} from '../src/adopt-notice.mjs';
import {TAKE_USAGE, assertSoloTakeAllowed, assertSoloTakeChoice, planTake, resolveTake, soloTakeModel} from '../src/take-plan.mjs';
import {readSettings, settingsPath} from '../src/runner-settings.mjs';
import {readSoloLast, soloLastPath, writeSoloLast} from '../src/solo-last.mjs';
import {appendLedger, ledgerHome, readLedger} from '../src/ledger.mjs';
import {writeClaudeSettings} from '../src/stop-hook-settings.mjs';
import {tmux} from '../src/floor-tmux.mjs';
import {asHome, asSettings} from './helpers/start-as-fixture.mjs';

const usage = (fn, pattern) => assert.throws(fn, error => error.code === ADOPT_USAGE && pattern.test(error.message), String(pattern));
const tmp = name => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `ktsolo-${name}-`)));
const repo = name => {
  const dir = path.join(tmp('dir'), name);
  fs.mkdirSync(dir);
  assert.equal(spawnSync('git', ['-C', dir, 'init', '-q']).status, 0);
  return dir;
};
const settingsOf = (change = () => {}) => { const value = asSettings(); change(value); return readSettings(asHome(value, 'ktsolo-set-')); };
const SETTINGS = settingsOf(), CWD = repo('sample-repo'), HOME = tmp('home');
const started = (role, roleProfile) => ({kind: 'start', role, session: `kadan-${role}`, ...(roleProfile ? {roleProfile} : {})});
const last = choice => { const home = tmp('last'); writeSoloLast(home, choice); return () => readSoloLast(home); };
const CODEX_LAST = {runner: 'codex', model: 'gpt-t-astra', effort: 'medium'};

// cmdTake가 --profile solo에 넘기는 꼴 그대로. plan을 주지 않으므로 슈퍼감독 조회 결과를 읽으면 바로 깨진다.
const solo = (flags = {}, {argv = [], entries = [], alive = () => false, detect = () => assert.fail('감지하지 않는다'), env = {},
  settings = SETTINGS, records = () => ({hierarchy: null, cards: [], works: []}), readLast = () => null, cwd = CWD, home = HOME} = {}) =>
  resolveTake({argv, flags: {profile: 'solo', ...flags}, entries, alive, env, detect, readSettings: () => settings,
    solo: {cwd, home, records, readLast}});
const FROM_CODEX = {resume: 'conv-1', harness: 'codex', model: 'gpt-t-sol'};

test('허용 목록: take만 solo를 받고, 조직 승격 목록과 감독 자동 결정은 solo를 받지 않는다', () => {
  assert.deepEqual(ADOPT_PROFILES, ['conductor', 'super']);
  assert.deepEqual(TAKE_PROFILES, ['conductor', 'super', 'solo']);
  assert.match(TAKE_USAGE, /--profile conductor\|super\|solo/);
  usage(() => planTake({flags: {profile: 'solo'}, plan: {action: 'start', root: '/w/r', role: 'r-슈퍼감독'}}), /자동 결정을 쓰지 않는다/);
  // 승격(원본 solo가 있는 옮기기)의 도착 프로필로는 받지 않는다.
  usage(() => runAdopt({role: 'x', flags: {profile: 'solo', ...FROM_CODEX}, floor: {alive: () => false}, sessionName: r => r,
    start: () => assert.fail('띄우지 않는다'), promotion: {role: 'memo', unread: 0}}), /감독·슈퍼감독으로만/);
});

test('역방향 거절: 카단 역할(solo 포함) 안·--from·--parent. 프로필 없는 기록이나 카단 밖은 통과', () => {
  for (const profile of ['worker', 'reviewer', 'conductor', 'super', 'secretary'])
    usage(() => assertSoloTakeAllowed({caller: 'who', entries: [started('who', profile)]}), new RegExp(`카단 역할 who\\(${profile}\\)`));
  usage(() => assertSoloTakeAllowed({caller: 'memo', entries: [started('memo', 'solo')]}), /이미 자유 세션\(solo\)이다/);
  usage(() => assertSoloTakeAllowed({flags: {from: 'memo'}, entries: [started('memo', 'solo')]}), /--from과 --profile solo는 같이/);
  for (const parent of ['@user', '윗분', true]) usage(() => assertSoloTakeAllowed({flags: {parent}}), /--parent를 받지 않는다/);
  for (const [caller, entries] of [[undefined, []], ['', []], ['none', []], ['plain', [started('plain')]], ['other', [started('who', 'worker')]]])
    assert.doesNotThrow(() => assertSoloTakeAllowed({caller, entries}));
  // 현재 세대(가장 최근 시작 기록)만 본다.
  assert.doesNotThrow(() => assertSoloTakeAllowed({caller: 'who', entries: [started('who', 'worker'), started('who')]}));
  // 이름·모델을 정하는 길도 같은 검사를 거친다(대화를 감지하기 전이다).
  usage(() => solo({}, {env: {KADAN_ROLE: 'who'}, entries: [started('who', 'worker')]}), /카단 역할 who\(worker\)/);
});

test('받는 실행기는 claude·codex뿐: 지정한 agy·omo도, 자동으로 감지된 agy도 이름·모델을 보기 전에 거절', () => {
  const never = {records: () => assert.fail('기록을 읽지 않는다'), readLast: () => assert.fail('직전 선택을 읽지 않는다')};
  for (const harness of ['agy', 'omo'])
    usage(() => solo({harness, resume: 'c', model: 'm'}, never), new RegExp(`${harness} 대화는 자유 세션으로 들이지 않는다.*claude·codex만 지원`));
  usage(() => solo({}, {...never, detect: () => ({harness: 'agy', id: 'c'})}), /agy 대화는 자유 세션으로 들이지 않는다/);
  usage(() => solo({harness: 'gemini'}, never), /--harness는/);
  usage(() => solo({}, {...never, detect: () => null}), /옮길 대화를 모른다/);
});

test('이름: 생략하면 안 쓴 첫 <레포>-solo-N(슈퍼감독 유무와 무관), 상위 칸이 없다', () => {
  const superAlive = [{...started('sample-repo-슈퍼감독', 'super'), cwd: CWD}, {...started('b-슈퍼감독', 'super'), cwd: CWD}];
  const r = solo(FROM_CODEX, {entries: superAlive, alive: session => session.endsWith('슈퍼감독')});
  assert.deepEqual([r.role, r.autoNamed, r.flags.profile, 'parent' in r.flags], ['sample-repo-solo-1', true, 'solo', false]);
  assert.deepEqual(r.conversation, {harness: 'codex', id: 'conv-1'});
  assert.equal(solo(FROM_CODEX, {entries: [started('sample-repo-solo-1', 'solo')], alive: s => s === 'kadan-sample-repo-solo-2'}).role, 'sample-repo-solo-3');
  usage(() => solo(FROM_CODEX, {cwd: repo('my.repo')}), /자동 이름을 지을 수 없다.*kadan take <이름> --profile solo/);
  usage(() => solo(FROM_CODEX, {cwd: HOME}), /카단 기록 폴더/);
  usage(() => solo(FROM_CODEX, {argv: ['memo'], cwd: HOME}), /카단 기록 폴더/);
});

test('이름: 직접 주면 자유 세션 이름 검사를 모두 거치고, 기록을 못 읽거나 살아 있으면 시작 전 멈춘다', () => {
  assert.deepEqual([solo(FROM_CODEX, {argv: ['memo']}).role, solo(FROM_CODEX, {argv: ['memo']}).autoNamed], ['memo', false]);
  assert.equal(solo(FROM_CODEX, {argv: ['memo'], entries: [started('memo', 'solo')]}).role, 'memo', '끈 자유 세션의 이름은 다시 쓴다');
  const records = extra => () => ({hierarchy: null, cards: [], works: [], ...extra});
  for (const [name, options, pattern] of [
    ['memo-감독', {}, /감독으로 읽힌다/],
    ['p-작업자-1', {}, /작업자·검수자·비서가 들어가면/],
    ['watch', {}, /카단 기반 세션/],
    ['memo', {records: records({hierarchy: {memo: '@user'}})}, /관계표에 상위나 하위/],
    ['memo', {entries: [started('memo', 'worker')]}, /자유 세션이 아닌 프로필로 쓴 적/],
    ['memo', {records: records({cards: [{key: 'r/c', role: 'memo', status: 'assigned'}]})}, /끝나지 않은 카드 r\/c/],
    ['memo', {records: records({works: [{key: 'r/w', owner: 'memo', status: 'open'}]})}, /열린 업무 r\/w/],
    ['memo', {alive: () => true}, /이미 살아 있음: kadan-memo/],
    ['qa.note', {}, /쓸 수 없는 이름/],
    ['memo', {records: () => { throw new Error('깨짐'); }}, /기록을 읽지 못했다\(깨짐\)/],
  ]) usage(() => solo(FROM_CODEX, {argv: [name], ...options}), pattern);
  usage(() => solo(FROM_CODEX, {argv: ['a', 'b']}), /이름은 하나만/);
  usage(() => solo({...FROM_CODEX, 'dry-run': true}), /쓸 수 없는 옵션: --dry-run/);
});

test('모델 생략: 같은 실행기의 직전 선택만 쓰고, 없음·손상·다른 실행기면 --model을 요구한다', () => {
  const pick = {resume: 'c', harness: 'codex'};
  const r = solo(pick, {readLast: last(CODEX_LAST)});
  assert.deepEqual([r.flags.model, r.flags.effort], ['gpt-t-astra', 'medium']);
  const broken = tmp('broken');
  fs.writeFileSync(soloLastPath(broken), '{깨짐');
  for (const readLast of [() => null, () => readSoloLast(broken), last({runner: 'claude', model: 'claude-t-opus', effort: 'high'})])
    usage(() => solo(pick, {readLast}), /codex 자유 세션으로 마지막에 고른 모델이 없다 — --model/);
  // 직접 준 --model은 직전 선택을 읽지 않는다.
  assert.equal(solo(FROM_CODEX, {readLast: () => assert.fail('읽지 않는다')}).flags.model, 'gpt-t-sol');
});

test('강도: --effort → 대화가 밝힌 값 → 직전 선택 순이고, 실제로 띄울 값으로 검사한다', () => {
  const claude = {harness: 'claude', id: 'c'}, readLast = last({runner: 'claude', model: 'claude-t-opus', effort: 'low'});
  const model = (flags, conversation, extra = {}) => soloTakeModel({flags, conversation, readSettings: () => SETTINGS, readLast, ...extra});
  assert.deepEqual(model({}, claude), {model: 'claude-t-opus', effort: 'low'});
  assert.deepEqual(model({}, {...claude, effort: 'high'}), {model: 'claude-t-opus'}, '대화의 강도는 runAdopt가 쓴다');
  assert.deepEqual(model({effort: 'medium'}, {...claude, effort: 'high'}), {model: 'claude-t-opus'});
  usage(() => model({}, {...claude, effort: 'max'}), /지원하지 않는 강도: max.*--effort/);
  usage(() => model({effort: 'max'}, {...claude, effort: 'high'}), /지원하지 않는 강도: max/);
  // 강도를 모르면(직접 준 모델) 목록·차단만 보고 실행기 기본 강도로 연다.
  assert.deepEqual(model({model: 'claude-t-fable'}, claude), {model: 'claude-t-fable'});
});

test('쓰기 직전 검사: 직접 준 모델도 목록 밖·전역 차단·일부만 푼 전역 차단이면 거절, 역할만의 차단은 통과, 설정이 없으면 멈춘다', () => {
  const check = (model, effort, settings = SETTINGS) => assertSoloTakeChoice({runner: 'codex', model, effort, readSettings: () => settings});
  const partly = settingsOf(value => { value.blocked.push({model: 'gpt-t-astra', roles: ['reviewer'], fromGlobal: true, reason: '일부만 풂'}); });
  for (const effort of ['high', undefined]) {
    usage(() => check('no-such', effort), /고를 수 없는 모델: no-such/);
    usage(() => check('gpt-t-blocked', effort), /시험 차단/);
    usage(() => check('gpt-t-astra', effort, partly), /일부만 풂/);
    assert.doesNotThrow(() => check('gpt-t-revblock', effort));
    usage(() => check('gpt-t-sol', effort, null), /실행 모델 설정이 없어.*runners init/);
  }
  usage(() => assertSoloTakeChoice({runner: 'codex', model: 'gpt-t-sol', readSettings: () => { throw new Error('손상'); }}), /읽지 못했다\(손상\)/);
  usage(() => solo({...FROM_CODEX, model: 'gpt-t-blocked'}), /시험 차단/);
  usage(() => solo({resume: 'c', harness: 'codex'}, {settings: partly, readLast: last(CODEX_LAST)}), /일부만 풂/);
});

// resolveTake가 정한 값으로 같은 옮기기 본체를 돌린다.
function adopt(flags = {}, {transfer = {id: 'T1', instruction: '인수 명령'}} = {}) {
  const resolved = solo({...FROM_CODEX, ...flags});
  const calls = {start: [], send: [], prepare: [], monitor: [], log: []};
  let up = false;
  const out = runAdopt({role: resolved.role, flags: resolved.flags, env: {}, sessionName: r => `kadan-${r}`,
    floor: {alive: () => up, read: () => '› '}, detect: () => resolved.conversation, sleep: () => {},
    start: (argv, seen) => { up = true; calls.start.push({argv, flags: seen}); },
    prepare: options => { calls.prepare.push(options); return transfer; },
    send: m => calls.send.push(m), monitor: id => calls.monitor.push(id), log: line => calls.log.push(line)});
  return {out, calls};
}

test('옮기기 본체: 상위를 넘기지 않고 solo로 띄우며, 첫 안내는 자유 세션 문구 + 인수 명령이다', () => {
  const {out, calls} = adopt({effort: 'high'});
  assert.deepEqual(calls.start, [{argv: ['sample-repo-solo-1'], flags: {profile: 'solo', hidden: false,
    cmd: 'codex fork conv-1 --model gpt-t-sol -c model_reasoning_effort=high', reason: '대화 옮기기(adopt): codex conv-1'}}]);
  assert.deepEqual([out.profile, out.prompt, out.status, 'parent' in out], ['solo', 'sent', 'awaiting-acceptance', false]);
  assert.equal(calls.prepare[0].profile, 'solo');
  assert.deepEqual(calls.monitor, ['T1']);
  const {message, roleProfile} = calls.send[0];
  assert.equal(roleProfile, 'solo');
  assert.equal(message, `${soloAdoptPrompt('sample-repo-solo-1')}\n\n인수 명령`);
  assert.doesNotMatch(message, /kadan-conductor|kadan-super|직속 상위|직접 구현하지|자기 소개|KADAN:DONE/);
  assert.match(message, /원래 대화는 더 지시하지 않습니다\. 원래 탭은 로티에서 찾았을 때만 인수 확인 뒤 닫힙니다/);
  const log = calls.log.join('\n');
  assert.match(log, /원래 탭을 로티에서 찾았을 때만 그 탭을 닫습니다\. 찾지 못하면 그대로 두니/);
  assert.match(log, /자유 세션 창: kadan attach sample-repo-solo-1/);
  assert.doesNotMatch(log, /감독/);
});

test('--no-prompt: 첫 안내·3분 감시가 없고, 원래 탭이 저절로 닫히지 않는다고 알린다', () => {
  const {out, calls} = adopt({'no-prompt': true});
  assert.equal(out.prompt, 'skipped');
  assert.deepEqual([calls.send, calls.monitor], [[], []]);
  assert.match(calls.log.join('\n'), /인수 확인도 없습니다\. 원래 탭은 저절로 닫히지 않으니 직접 닫으세요/);
});

// 인수 확인: 원래 탭을 찾았을 때(source 있음)만 닫고, 못 찾았으면 인수만 기록한다.
for (const [name, source, expected, closes] of [
  ['찾음', {terminalId: 'tab', bin: '/test/rottie', shell: {pid: '10'}, ai: {pid: '11'}}, 'removed', 1],
  ['못 찾음', null, 'retained', 0],
]) {
  test(`인수 확인(원래 탭 ${name}): source ${expected}, 닫기 ${closes}번, 안내는 조건부 문구`, () => {
    const home = tmp('accept'), role = 'memo', session = 'kadan-memo';
    const inspect = pid => ({pid: String(pid), parent: '1', started: 's', executable: '/x'});
    const floor = {alive: () => true, pid: () => '20'};
    const permissions = {args: [], approval: 'never', sandbox: {type: 'read-only'}, lastUser: 'u'};
    const transfer = prepareTransfer({home, role, session, floor, inspect, source, permissions, profile: 'solo',
      conversation: {harness: 'codex', id: 'old', cwd: '/w', file: '/old'}});
    assert.match(transfer.instruction, new RegExp(`take accept ${transfer.id} --summary`));
    assert.match(transfer.instruction, /removed면 "원래 탭을 닫았습니다", retained면 "원래 탭은 그대로 두었습니다 — 직접 닫으세요"/);
    assert.doesNotMatch(transfer.instruction, /감독/);
    assert.equal(transferStatus(home, transfer.id).profile, 'solo');
    let closed = 0;
    const result = acceptTransfer({home, id: transfer.id, flags: {summary: '하던 대화를 이어간다'}, floor, inspect,
      env: {KADAN_ROLE: role, CODEX_THREAD_ID: 'new'}, lineage: () => [inspect('20')], locate: () => '/new', readPermissions: () => permissions,
      verify: () => {}, record: () => {}, close: () => { closed++; return {closed: true}; }, remove: () => ({removed: true})});
    assert.deepEqual([result.status, result.source, closed], ['accepted', expected, closes]);
  });
}

test('비서 확인 요청은 자유 세션을 새 감독이라고 부르지 않고, 감독으로 옮길 때의 문구는 그대로다', () => {
  const text = profile => { let body; notifyAdoption('/x', {id: 'T', role: 'memo', reason: '새 감독의 첫 안내 입력 대기.', profile},
    {read: () => [], send: ({message}) => { body = message; }}); return body; };
  assert.doesNotMatch(text('solo'), /감독/);
  assert.match(text('solo'), /새 자유 세션: memo/);
  assert.match(text(undefined), /새 감독: memo/);
});

// ---- 실물 CLI ----
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const wait = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const A = '0197aaaa-1111-4222-8333-444455556666', B = '0197bbbb-1111-4222-8333-444455556666';

test('실물: 거절은 아무것도 만들지 않고, 들이면 관계표·Stop 훅 없이 뜨며 새 창의 인수까지 기록된다',
  {skip: spawnSync('tmux', ['-V']).status !== 0}, t => {
    const home = ledgerHome(), cwd = repo('sample-repo'), bin = tmp('bin'), userHome = tmp('user');
    const prior = {KADAN_SOCKET: process.env.KADAN_SOCKET, TMUX_TMPDIR: process.env.TMUX_TMPDIR};
    process.env.KADAN_SOCKET = `s${process.pid}tsolo`;
    // 실행 폴더 안에 둬 강제 종료 때도 함께 치운다(소켓 경로 한도 104바이트보다 짧다).
    const sockDir = fs.mkdtempSync(path.join(process.env.TMUX_TMPDIR || '/tmp', 'ks-'));
    process.env.TMUX_TMPDIR = sockDir;
    // 3분 인수 감시는 분리된 프로세스다. 인수가 기록되면 스스로 끝나고, 시험이 실패해도 격리 홈보다 오래 남지 않게 한다.
    const monitors = () => spawnSync('pgrep', ['-f', `adopt-monitor.mjs ${home}`], {encoding: 'utf8'}).stdout.split('\n').filter(Boolean);
    t.after(() => {
      for (const pid of monitors()) process.kill(Number(pid));
      tmux(['kill-server']);
      fs.rmSync(sockDir, {recursive: true, force: true});
      for (const [key, value] of Object.entries(prior)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    });
    // 원본(A)과 복제본(B)의 가짜 codex 대화 기록.
    const sessions = path.join(userHome, '.codex', 'sessions');
    fs.mkdirSync(sessions, {recursive: true});
    for (const id of [A, B]) fs.writeFileSync(path.join(sessions, `rollout-2026-11-10T01-02-03-${id}.jsonl`),
      [{type: 'session_meta', payload: {id, cwd}}, {type: 'turn_context', payload: {approval_policy: 'never', sandbox_policy: {type: 'danger-full-access'}}}]
        .map(line => JSON.stringify(line)).join('\n') + '\n');
    // 가짜 codex: 인자를 남기고, 받은 첫 안내의 인수 명령을 새 대화 B로 한 번 실행한다.
    const seen = path.join(home, 'codex-seen.json'), accepted = path.join(home, 'accepted.json');
    fs.writeFileSync(path.join(bin, 'codex'), `#!${process.execPath}
const fs = require('fs'), {spawnSync} = require('child_process');
fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({argv: process.argv.slice(2), profile: process.env.KADAN_ROLE_PROFILE ?? null}));
process.stdout.write('› ');
let text = '', done = false;
process.stdin.on('data', b => {
  text += b;
  const id = text.match(/take accept ([0-9a-f-]{36})/)?.[1];
  if (!id || done) return;
  done = true;
  const r = spawnSync(process.execPath, [${JSON.stringify(cli)}, 'take', 'accept', id, '--summary', '하던 대화를 이어간다'],
    {encoding: 'utf8', env: {...process.env, CODEX_THREAD_ID: '${B}'}});
  fs.writeFileSync(${JSON.stringify(accepted)}, JSON.stringify({status: r.status, out: r.stdout, err: r.stderr, text}));
});
`, {mode: 0o755});
    fs.writeFileSync(settingsPath(home), JSON.stringify(asSettings()));
    writeClaudeSettings(home);
    const hierarchy = path.join(home, 'parents.json');
    fs.writeFileSync(hierarchy, JSON.stringify({'p-lead': '@user'}));
    appendLedger({kind: 'hierarchy-loaded', path: hierarchy, hash: createHash('sha256').update(fs.readFileSync(hierarchy)).digest('hex'), pid: 100}, home);
    appendLedger(started('p-worker', 'worker'), home);
    const env = {...process.env, KADAN_HOME: home, KADAN_FLOOR: 'tmux', KADAN_WINDOW: 'none', KADAN_ALT_CHECK_MS: '0', HOME: userHome,
      PATH: `${bin}:${process.env.PATH}`};
    for (const name of ['TMUX', 'TMUX_PANE', 'KADAN_ROLE', 'KADAN_ROLE_PROFILE', 'KADAN_ROTTIE_BIN', 'CODEX_HOME', 'CODEX_THREAD_ID',
      'CLAUDE_CODE_SESSION_ID', 'CLAUDE_EFFORT']) delete env[name];
    const call = (args, extra = {}) => spawnSync(process.execPath, [cli, 'take', '--profile', 'solo', ...args],
      {env: {...env, ...extra}, cwd, encoding: 'utf8', timeout: 60000});
    const from = ['--resume', A, '--harness', 'codex'], model = ['--model', 'gpt-t-sol'];

    const before = readLedger(home).length;
    for (const [args, pattern, extra] of [
      [[...from, ...model, '--parent', '@user'], /--parent를 받지 않는다/],
      [[...from, ...model, '--from', 'memo'], /--from과 --profile solo는 같이/],
      [[...from, ...model], /카단 역할 p-worker\(worker\) 안에서는/, {KADAN_ROLE: 'p-worker'}],
      [['--resume', A, '--harness', 'agy', ...model], /agy 대화는 자유 세션으로 들이지 않는다/],
      [from, /codex 자유 세션으로 마지막에 고른 모델이 없다/],
      [[...from, '--model', 'gpt-t-blocked'], /시험 차단/],
      [['p-lead', ...from, ...model], /관계표에 상위나 하위/],
    ]) {
      const r = call(args, extra);
      assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
      assert.match(r.stderr, pattern);
      assert.doesNotMatch(r.stdout, /비서 우편함/);
    }
    assert.equal(readLedger(home).length, before, '거절은 원장에 아무것도 남기지 않는다(시작·비서 우편 없음)');
    assert.notEqual(tmux(['list-sessions']).status, 0, '세션을 만들지 않는다');

    // 슈퍼감독 이름이 확인되지 않은 채 살아 있으면 평소의 take는 멈추지만, 자유 세션은 슈퍼감독을 조회하지 않아 그대로 된다.
    const bare = spawnSync('tmux', ['-L', process.env.KADAN_SOCKET, 'new-session', '-d', '-s', 'kadan-sample-repo-슈퍼감독', 'sleep 600'], {env, cwd});
    assert.equal(bare.status, 0, String(bare.stderr));
    const plain = spawnSync(process.execPath, [cli, 'take', ...from, ...model], {env, cwd, encoding: 'utf8', timeout: 60000});
    assert.equal(plain.status, 2);
    assert.match(plain.stderr, /슈퍼감독으로 확인되지 않는다/);

    const table = fs.readFileSync(hierarchy, 'utf8');
    const r = call([...from, ...model, '--effort', 'high', '--hidden']);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    for (let i = 0; i < 400 && !fs.existsSync(accepted); i++) wait(50);
    const start = readLedger(home).filter(e => e.kind === 'start' && e.role === 'sample-repo-solo-1');
    assert.equal(start.length, 1);
    assert.equal(start[0].roleProfile, 'solo');
    assert.match(start[0].cmd, new RegExp(`^codex fork ${A} --model gpt-t-sol`));
    assert.equal(JSON.parse(fs.readFileSync(seen, 'utf8')).profile, 'solo');
    assert.equal(fs.readFileSync(hierarchy, 'utf8'), table, '@user 직속으로도 관계표에 오르지 않는다');
    assert.doesNotMatch(r.stdout + r.stderr, /감시 등록/);
    assert.equal(fs.existsSync(soloLastPath(home)), false, '들이기는 직전 선택으로 기억하지 않는다');
    const reply = JSON.parse(fs.readFileSync(accepted, 'utf8'));
    assert.equal(reply.status, 0, reply.err);
    assert.equal(JSON.parse(reply.out).source, 'retained', '로티에서 찾지 못한 원래 탭은 남긴다');
    assert.match(reply.text, /자유 세션 'sample-repo-solo-1'/);
    assert.doesNotMatch(reply.text, /kadan-conductor|직속 상위/);
    for (let i = 0; i < 100 && monitors().length; i++) wait(50);
    assert.deepEqual(monitors(), [], '인수가 끝나면 3분 감시도 끝난다');
  });

test('cmdTake 배선: solo도 살아 있는 자유 세션의 대화 대조를 거치고, 만들기 직전 재검사·새로 만들기 전용으로 띄운다', () => {
  const source = fs.readFileSync(new URL('../src/commands/quickstart.mjs', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('export function cmdTake('), source.indexOf('export function cmdAutostart('));
  assert.match(body, /const outside = promoted \? null : soloTakeOutsideRefusal\(/);
  assert.match(body, /assertSoloTakeChoice\([^\n]+\n\s+try \{ return cmdStart\(startArgv, startFlags, \{createOnly: true, unusedOnly: resolved\.autoNamed\}\)/);
  assert.ok(body.indexOf('assertSoloTakeAllowed(') < body.indexOf('promoteRequest('), '승격 판정보다 먼저 거절한다');
});
