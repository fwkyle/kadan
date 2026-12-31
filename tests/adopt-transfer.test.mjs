import {mailHeaderLine} from '../src/mail-header.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {prepareTransfer, acceptTransfer, transferStatus} from '../src/adopt-transfer.mjs';
import {captureSource, checkLaunchPermissions, sourceAgent, verifySource, processIdentity} from '../src/adopt-process.mjs';
import {createHash} from 'node:crypto';
import {monitorAdoption, startAdoptMonitor} from '../src/adopt-monitor.mjs';
import {runAdopt} from '../src/adopt.mjs';
import {notifyAdoption} from '../src/adopt-notice.mjs';

const identity = (pid, parent = '1') => ({pid: String(pid), parent, started: 'Tue Oct 13 10:00:00 2026',
  executable: '/bin/sh'});
function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-adopt-transfer-'));
  const floor = {alive: () => true, pid: () => '20'};
  const permissions = {args: ['--permission-mode', 'bypassPermissions'], mode: 'bypassPermissions', sessionId: 'old', lastUser: 'original'};
  const source = {terminalId: 'old-tab', bin: '/test/rottie', shell: identity('10'), ai: identity('11', '10')};
  const inspect = pid => identity(pid);
  const transfer = prepareTransfer({home, role: 'new', session: 'kadan-new',
    conversation: {harness: 'claude', id: 'old', cwd: '/project', file: '/old.jsonl'},
    permissions, source, floor, inspect});
  const calls = [];
  const deps = {home, id: transfer.id, flags: {summary: '승인된 로컬 수정을 이어받아 검사한다.'}, floor,
    env: {KADAN_ROLE: 'new', CLAUDE_CODE_SESSION_ID: 'new-conversation'}, inspect,
    lineage: () => [identity('21', '20'), identity('20')],
    locate: () => '/new.jsonl',
    readPermissions: file => file === '/old.jsonl' ? permissions : {...permissions, sessionId: 'new-conversation'},
    verify: () => calls.push('verify'), record: event => calls.push(event.phase),
    close: () => { calls.push('close'); return {closed: true}; },
    remove: () => { calls.push('remove'); return {removed: true}; }};
  return {home, transfer, deps, calls, permissions};
}

test('2026-10-13: only the receiving agent acknowledgement closes/removes source, once', () => {
  const {home, transfer, deps, calls} = fixture();
  assert.equal(transferStatus(home, transfer.id).status, 'awaiting-acceptance');
  assert.deepEqual(calls, [], 'creating a window or echoing the prompt is not acceptance');
  assert.match(transfer.instruction, / take accept /);
  assert.equal(acceptTransfer(deps).source, 'removed');
  assert.deepEqual(calls, ['verify', 'accepted', 'verify', 'close', 'remove', 'finished']);
  assert.equal(acceptTransfer(deps).source, 'removed');
  assert.equal(calls.filter(value => value === 'close').length, 1);
});

test('wrong actor, replaced PID, old conversation, wrong actual permissions and changed source preserve tab', () => {
  for (const modify of [
    d => { d.env.KADAN_ROLE = 'other'; },
    d => { d.lineage = () => [identity('50')]; },
    d => { d.floor.pid = () => '22'; },
    d => { d.inspect = pid => ({...identity(pid), started: 'reused'}); },
    d => { d.env.CLAUDE_CODE_SESSION_ID = 'old'; },
    d => { d.readPermissions = () => ({args: ['--permission-mode', 'manual']}); },
    d => { d.verify = () => { throw new Error('source changed'); }; },
    d => { d.flags.summary = '이어받은 목표·승인 범위와 다음 행동'; },
  ]) {
    const {deps, calls} = fixture(); modify(deps);
    assert.throws(() => acceptTransfer(deps));
    assert.equal(calls.includes('close'), false);
  }
});

test('ambiguous close does not remove or retry; an interrupted acknowledgement cannot close twice', () => {
  const {deps, calls} = fixture();
  deps.close = () => { calls.push('close'); return {closed: false, code: 'UNKNOWN'}; };
  assert.equal(acceptTransfer(deps).source, 'close-failed');
  assert.equal(calls.includes('remove'), false);
  acceptTransfer(deps);
  assert.equal(calls.filter(value => value === 'close').length, 1);
  const other = fixture();
  other.deps.close = () => { other.calls.push('close'); throw new Error('interrupted'); };
  assert.throws(() => acceptTransfer(other.deps), /interrupted/);
  assert.equal(transferStatus(other.home, other.transfer.id).status, 'accepted-unfinished');
  const receipt = path.join(other.home, 'adoptions', other.transfer.id, 'accepted.json');
  const before = fs.readFileSync(receipt, 'utf8');
  assert.throws(() => acceptTransfer(other.deps), error => {
    assert.match(error.message, /이미 인수 기록이 있습니다/);
    assert.match(error.message, new RegExp(`kadan take status ${other.transfer.id}`));
    assert.doesNotMatch(error.message, /EEXIST/);
    return true;
  });
  assert.equal(fs.readFileSync(receipt, 'utf8'), before, 'existing receipt is never overwritten');
  assert.equal(other.calls.filter(value => value === 'close').length, 1);
});

test('a non-EEXIST receipt write error (permission) is not rewritten', () => {
  const {home, transfer, deps} = fixture();
  const dir = path.join(home, 'adoptions', transfer.id);
  fs.chmodSync(dir, 0o500);
  try {
    if (process.getuid?.() === 0) return; // root ignores directory modes
    assert.throws(() => acceptTransfer(deps), error => error.code === 'EACCES'
      && !/이미 인수 기록/.test(error.message));
  } finally { fs.chmodSync(dir, 0o700); }
});

test('source tab selection uses ancestor shell PID, not title; secretary resume cannot close secretary tab', () => {
  const rows = {11: {...identity('11', '10'), executable: '/bin/claude'}, 10: identity('10')};
  const options = {conversation: {harness: 'claude', id: 'old'},
    env: {CLAUDE_CODE_SESSION_ID: 'old', KADAN_ROTTIE_BIN: '/test/rottie'},
    lineage: [rows[11], rows[10]], inspect: pid => rows[pid],
    query: () => ({runtime: {bundleId: 'app', build: 'one'}, result: {terminals: [
      {id: 'unrelated', pid: 12, state: 'running', title: 'same title'},
      {id: 'old-tab', pid: 10, state: 'running', title: 'same title'},
    ]}})};
  const source = captureSource(options);
  assert.equal(source.terminalId, 'old-tab');
  assert.throws(() => captureSource({...options, conversation: {harness: 'claude', id: 'other'}}), /프로세스 확인/);
  const verify = {inspect: options.inspect, query: () => ({runtime: source.runtime,
    result: {terminal: {id: 'old-tab', state: 'running', pid: 10}}})};
  verifySource(source, verify);
  assert.throws(() => verifySource(source, {...verify, inspect: pid => ({...rows[pid], started: 'reused'})}));
  assert.throws(() => verifySource(source, {...verify, query: () => ({runtime: {bundleId: 'other', build: 'one'}})}));
});

test('process identity parser handles real macOS ps layout without reading arguments or secrets', () => {
  const parsed = processIdentity(22, (_cmd, _args, options) => {
    assert.equal(options.env.LC_ALL, 'C', '사용자 언어와 관계없이 날짜 형식을 고정한다');
    return {status: 0, stdout: '   10 Tue Oct 13 10:00:00 2026 /bin/claude\n'};
  });
  assert.deepEqual(parsed, {...identity('22', '10'), executable: '/bin/claude'});
});

test('one bounded wait reports delayed acceptance to secretary; successful adoption needs no letter', async () => {
  const letters = []; let now = 0;
  const deps = {status: () => ({status: 'awaiting-acceptance', role: 'new'}),
    now: () => now, sleep: async ms => { now += ms; }, timeout: 2000,
    notify: letter => letters.push(letter)};
  await monitorAdoption('/test', 'id', deps);
  assert.equal(letters.length, 1);
  await monitorAdoption('/test', 'id', {...deps, status: () => ({status: 'accepted', source: 'removed'})});
  assert.equal(letters.length, 1);
});

test('secretary exception reports use existing mailbox and suppress duplicate messages', () => {
  const entries = []; let sends = 0;
  const details = {id: 'id', role: 'new', reason: 'permission notice'};
  const deps = {read: () => entries, send: options => {
    sends++;
    entries.push({kind: 'send', role: '비서', by: options.by, mailId: 'letter',
      digest: createHash('sha256').update(mailHeaderLine({by: options.by, role: '비서'}) + options.message).digest('hex')});
    assert.equal(options.by, 'kadan-adopt');
    return {mailId: 'letter', status: 'stored'};
  }};
  assert.equal(notifyAdoption('/test', details, deps).status, 'stored');
  assert.equal(notifyAdoption('/test', details, deps).duplicate, true);
  assert.equal(sends, 1);
});

test('receiver death after acceptance recording still preserves original tab', () => {
  const {deps, calls} = fixture();
  deps.floor.alive = () => !calls.includes('accepted');
  assert.throws(() => acceptTransfer(deps), /새 감독 프로세스/);
  assert.equal(calls.includes('close'), false);
});

test('원본 탭 닫기·remove 실패는 code 옆에 정리된 원인 문구(message)를 결과와 원장에 남기고, 성공이면 칸이 없다', () => {
  const long = '로티\n오류 ' + 'x'.repeat(300);
  const closeFailed = fixture();
  closeFailed.deps.close = () => ({closed: false, code: 'ROTTIE_CLOSE_FAILED', message: long});
  const events = []; closeFailed.deps.record = event => events.push(event);
  const result = acceptTransfer(closeFailed.deps);
  assert.equal(result.source, 'close-failed');
  assert.equal(result.code, 'ROTTIE_CLOSE_FAILED');
  assert.ok(result.message.startsWith('로티 오류 xxx') && result.message.endsWith('…'));
  assert.equal([...result.message].length, 201);
  assert.deepEqual(events.at(-1).result, result);
  assert.equal(transferStatus(closeFailed.home, closeFailed.transfer.id).message, result.message);

  const removeFailed = fixture();
  removeFailed.deps.remove = () => ({removed: false, code: 'ROTTIE_REMOVE_FAILED', message: '탭이 목록에 남음'});
  const removed = acceptTransfer(removeFailed.deps);
  assert.deepEqual([removed.source, removed.code, removed.message], ['remove-failed', 'ROTTIE_REMOVE_FAILED', '탭이 목록에 남음']);

  const noMessage = fixture();
  noMessage.deps.close = () => ({closed: false, code: 'ROTTIE_CLOSE_FAILED', message: ' \n '});
  assert.ok(!('message' in acceptTransfer(noMessage.deps)));

  const ok = acceptTransfer(fixture().deps);
  assert.equal(ok.source, 'removed');
  assert.ok(!('message' in ok));
});

// 자유 세션(solo) 승격(PR 4): 인수 요청에 원본 다섯 값을 새 칸으로 적고, 인수를 기록한 뒤에만 원본 정리를 한 번 부른다.
const SOLO_SOURCE = {role: 'memo-free', session: 'kadan-memo-free', startDigest: 'd'.repeat(64), panePid: '100',
  roleProfile: 'solo', conversation: {harness: 'claude', id: 'old'}};
function soloFixture(stopSolo) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-adopt-solo-'));
  const floor = {alive: () => true, pid: () => '20'};
  const permissions = {args: ['--permission-mode', 'bypassPermissions'], mode: 'bypassPermissions', sessionId: 'old', lastUser: 'original'};
  const inspect = pid => identity(pid);
  const transfer = prepareTransfer({home, role: 'new', session: 'kadan-new',
    conversation: {harness: 'claude', id: 'old', cwd: '/project', file: '/old.jsonl'},
    permissions, source: null, soloSource: SOLO_SOURCE, floor, inspect});
  const calls = [];
  const deps = {home, id: transfer.id, flags: {summary: '승인된 로컬 수정을 이어받아 검사한다.'}, floor,
    env: {KADAN_ROLE: 'new', CLAUDE_CODE_SESSION_ID: 'new-conversation'}, inspect,
    lineage: () => [identity('21', '20'), identity('20')],
    locate: () => '/new.jsonl',
    readPermissions: file => file === '/old.jsonl' ? permissions : {...permissions, sessionId: 'new-conversation'},
    verify: () => calls.push('verify'), record: event => calls.push(event.phase),
    close: () => { calls.push('close'); return {closed: true}; },
    remove: () => { calls.push('remove'); return {removed: true}; },
    stopSolo: options => { calls.push('stop-solo'); return stopSolo(options); }};
  return {home, transfer, deps, calls};
}
const STOPPED = {source: 'solo-stopped', soloRole: 'memo-free', message: '감독 new이 이어받았고 원래 창은 닫았습니다'};

test('solo 승격: 요청 기록에 원본 다섯 값을 새 칸으로 적고(로티 탭 칸은 null), 인수 안내가 조건부 종료를 말한다', () => {
  const {home, transfer} = soloFixture(() => STOPPED);
  const request = JSON.parse(fs.readFileSync(path.join(home, 'adoptions', transfer.id, 'request.json'), 'utf8'));
  assert.deepEqual(request.soloSource, SOLO_SOURCE);
  assert.equal(request.source, null);
  assert.match(transfer.instruction, /원래 자유 세션 창 'memo-free'은 쉬고 있음이 확인된 경우에만 꺼집니다/u);
  assert.doesNotMatch(transfer.instruction, /원본 Rottie 탭이 닫힐 수 있습니다/u);
  // 평소의 take 요청에는 새 칸이 없다.
  const plain = fixture();
  assert.equal('soloSource' in JSON.parse(fs.readFileSync(path.join(plain.home, 'adoptions', plain.transfer.id, 'request.json'), 'utf8')), false);
  assert.match(plain.transfer.instruction, /원본 Rottie 탭이 닫힐 수 있습니다/u);
});

test('solo 승격: 인수를 기록한 뒤에만 원본 정리를 한 번 부르고, 결과 셋을 그대로 남긴다', () => {
  const {home, transfer, deps, calls} = soloFixture(({request, floor}) => {
    assert.equal(fs.existsSync(path.join(home, 'adoptions', request.id, 'accepted.json')), true, '인수 기록이 먼저다');
    assert.deepEqual(request.soloSource, SOLO_SOURCE);
    assert.equal(typeof floor.alive, 'function');
    return STOPPED;
  });
  const result = acceptTransfer(deps);
  assert.deepEqual(result, {id: transfer.id, status: 'accepted', ...STOPPED});
  assert.deepEqual(calls, ['accepted', 'stop-solo', 'finished'], '로티 탭 직접 닫기(verify·close·remove)는 쓰지 않는다');
  assert.deepEqual(acceptTransfer(deps), result, '다시 불러도 저장된 결과만 돌려준다');
  assert.equal(calls.filter(value => value === 'stop-solo').length, 1, '원본 정리는 한 번뿐이다');
  assert.equal(transferStatus(home, transfer.id).source, 'solo-stopped');
  for (const partial of [
    {source: 'solo-retained', soloRole: 'memo-free', reason: 'working: 응답 생성 중', message: '남김'},
    {source: 'solo-window-incomplete', soloRole: 'memo-free', rottieTerminalId: 'tab-9', message: '정리 미완료'},
  ]) {
    const other = soloFixture(() => partial);
    assert.deepEqual(acceptTransfer(other.deps), {id: other.transfer.id, status: 'accepted', ...partial});
  }
});

test('solo 승격: 인수 검사가 하나라도 실패하면 원본 정리를 부르지 않고, 인수 뒤 재확인·정리 오류는 원본을 남긴 결과가 된다', () => {
  for (const modify of [
    d => { d.env.KADAN_ROLE = 'other'; },
    d => { d.lineage = () => [identity('50')]; },
    d => { d.floor.pid = () => '22'; },
    d => { d.env.CLAUDE_CODE_SESSION_ID = 'old'; },
    d => { d.readPermissions = () => ({args: ['--permission-mode', 'manual']}); },
    d => { d.flags.summary = '이어받은 목표·승인 범위와 다음 행동'; },
  ]) {
    const {deps, calls} = soloFixture(() => STOPPED); modify(deps);
    assert.throws(() => acceptTransfer(deps));
    assert.equal(calls.includes('stop-solo'), false);
  }
  // 인수를 기록한 뒤 새 감독 프로세스가 바뀌었다: 원본을 끄지 않고 남긴다(인수는 되돌리지 않는다).
  const changed = soloFixture(() => STOPPED);
  let pidReads = 0;
  changed.deps.floor.pid = () => (++pidReads > 1 ? '22' : '20');
  const kept = acceptTransfer(changed.deps);
  assert.deepEqual([kept.status, kept.source, kept.soloRole], ['accepted', 'solo-retained', 'memo-free']);
  assert.match(kept.message, /^감독 new이 이어받았습니다\. 원래 창 memo-free은 그대로 두었습니다\(.+\)\. 확인한 뒤 직접 끄세요$/u);
  assert.equal(changed.calls.includes('stop-solo'), false);
  // 원본 정리 함수가 연결되지 않은 호출(기본값)은 끄지 않고 남긴다.
  const unwired = soloFixture(() => STOPPED);
  delete unwired.deps.stopSolo;
  assert.deepEqual([acceptTransfer(unwired.deps).source, acceptTransfer(unwired.deps).reason], ['solo-retained', '원본을 끄는 확인 절차가 연결되지 않음']);
  // 원본 정리가 던져도 인수 결과는 남는다. 다시 불러도 정리를 다시 하지 않는다.
  const broken = soloFixture(() => { throw new Error('정리 오류'); });
  assert.deepEqual([acceptTransfer(broken.deps).source, acceptTransfer(broken.deps).reason], ['solo-retained', '정리 오류']);
  assert.equal(broken.calls.filter(value => value === 'stop-solo').length, 1);
  // 인수 기록 뒤 프로세스가 끊겨 결과를 못 남긴 경우: 다음 호출은 인수 기록을 덮어쓰지 못해 멈추고, 원본 정리를 다시 하지 않는다.
  const cut = soloFixture(() => STOPPED);
  fs.writeFileSync(path.join(cut.home, 'adoptions', cut.transfer.id, 'accepted.json'), '{}');
  assert.throws(() => acceptTransfer(cut.deps), /이미 인수 기록이 있습니다/u);
  assert.equal(cut.calls.includes('stop-solo'), false);
});

// KDN-TODO-290: 원본 대화의 권한 값과 입력 기록(lastUser)을 가른다. 권한이 바뀌면 거절, 새 입력만 있으면 인수하고 원본을 남긴다.
const CLAUDE_POLICY = {args: ['--permission-mode', 'plan'], mode: 'plan', sessionId: 'old', lastUser: 'original'};
const CODEX_POLICY = {args: ['-c', 'approval_policy="on-request"', '-c', 'sandbox_mode="read-only"'],
  approval: 'on-request', sandbox: {type: 'read-only'}, lastUser: 'original'};
function policyFixture(harness, {source = true, soloSource = null, stopSolo} = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-adopt-policy-'));
  const floor = {alive: () => true, pid: () => '20'};
  const permissions = harness === 'claude' ? CLAUDE_POLICY : CODEX_POLICY;
  const inspect = pid => identity(pid);
  const transfer = prepareTransfer({home, role: 'new', session: 'kadan-new',
    conversation: {harness, id: 'old', cwd: '/project', file: '/old.jsonl'}, permissions,
    source: source ? {terminalId: 'old-tab', bin: '/test/rottie', shell: identity('10'), ai: identity('11', '10')} : null,
    soloSource, floor, inspect});
  const calls = [], events = [];
  const state = {original: permissions, current: {...permissions, ...(harness === 'claude' ? {sessionId: 'new-conversation'} : {})}};
  const deps = {home, id: transfer.id, flags: {summary: '승인된 로컬 수정을 이어받아 검사한다.'}, floor, inspect,
    env: {KADAN_ROLE: 'new', [harness === 'claude' ? 'CLAUDE_CODE_SESSION_ID' : 'CODEX_THREAD_ID']: 'new-conversation'},
    lineage: () => [identity('21', '20'), identity('20')], locate: () => '/new.jsonl',
    readPermissions: file => file === '/old.jsonl' ? state.original : state.current,
    verify: () => calls.push('verify'), record: event => { calls.push(event.phase); events.push(event); },
    close: () => { calls.push('close'); return {closed: true}; },
    remove: () => { calls.push('remove'); return {removed: true}; },
    stopSolo: options => { calls.push('stop-solo'); return stopSolo?.(options); }};
  const accepted = () => fs.existsSync(path.join(home, 'adoptions', transfer.id, 'accepted.json'));
  return {home, transfer, deps, calls, events, state, accepted};
}

test('KDN-TODO-290: 원본에 새 입력만 생기면 인수를 기록하고 원본 탭은 닫지 않으며, 다시 불러도 같은 결과다', () => {
  for (const harness of ['claude', 'codex']) {
    const {home, transfer, deps, calls, events, state, accepted} = policyFixture(harness);
    state.original = {...state.original, lastUser: 'new-instruction'};
    const result = acceptTransfer(deps);
    assert.deepEqual([result.status, result.source], ['accepted', 'retained'], harness);
    assert.match(result.reason, /새 입력/, harness);
    assert.equal(accepted(), true, harness);
    assert.ok(!calls.includes('close') && !calls.includes('remove'), harness);
    assert.deepEqual(events.map(event => event.phase), ['accepted', 'finished'], harness);
    assert.deepEqual(events.at(-1).result, result, harness);
    assert.deepEqual(acceptTransfer(deps), result, '저장된 결과를 돌려준다');
    assert.equal(events.length, 2, '원장 기록을 되풀이하지 않는다');
    assert.equal(transferStatus(home, transfer.id).source, 'retained');
  }
});

test('KDN-TODO-290: 자유 세션 승격도 새 입력만 생기면 원본 창을 끄지 않고 남긴 이유를 알린다', () => {
  const {deps, calls, state} = policyFixture('claude', {source: false, soloSource: SOLO_SOURCE, stopSolo: () => STOPPED});
  state.original = {...state.original, lastUser: 'new-instruction'};
  const result = acceptTransfer(deps);
  assert.deepEqual([result.status, result.source, result.soloRole], ['accepted', 'solo-retained', 'memo-free']);
  assert.match(result.reason, /새 입력/);
  assert.match(result.message, /^감독 new이 이어받았습니다\. 원래 창 memo-free은 그대로 두었습니다\(.*새 입력.*\)\. 확인한 뒤 직접 끄세요$/u);
  assert.deepEqual(calls, ['accepted', 'finished'], '원본 끄기를 부르지 않는다');
  assert.deepEqual(acceptTransfer(deps), result);
});

test('KDN-TODO-290: 원본 권한 값이 하나라도 바뀌면 새 입력이 있든 없든 거절하고 인수 기록·원본 종료가 없다', () => {
  const changes = {
    claude: [{args: ['--permission-mode', 'bypassPermissions']}, {mode: 'bypassPermissions'}, {sessionId: 'other'}],
    codex: [{args: ['-c', 'approval_policy="never"']}, {approval: 'never'}, {sandbox: {type: 'danger-full-access'}}],
  };
  for (const [harness, list] of Object.entries(changes)) for (const change of list)
    for (const lastUser of ['original', 'new-instruction']) for (const soloSource of [null, SOLO_SOURCE]) {
      const label = `${harness} ${Object.keys(change)[0]} ${lastUser} ${soloSource ? 'solo' : 'tab'}`;
      const {deps, calls, state, accepted} = policyFixture(harness, {source: !soloSource, soloSource, stopSolo: () => STOPPED});
      state.original = {...state.original, ...change, lastUser};
      assert.throws(() => acceptTransfer(deps), /권한이 바뀌었습니다/, label);
      assert.equal(accepted(), false, label);
      assert.deepEqual(calls, [], label);
    }
});

test('KDN-TODO-290: 새 감독의 실제 권한이 원본과 다르면 새 입력만 생긴 경우에도 계속 거절한다', () => {
  for (const harness of ['claude', 'codex']) {
    const {deps, calls, state, accepted} = policyFixture(harness);
    state.original = {...state.original, lastUser: 'new-instruction'};
    state.current = {...state.current, args: ['wider']};
    assert.throws(() => acceptTransfer(deps), /실제 권한이 원본과 다릅니다/, harness);
    assert.equal(accepted(), false, harness);
    assert.deepEqual(calls, [], harness);
  }
});

// KDN-TODO-288: 비서가 --resume으로 대신 승격할 때 명령을 실행한 쪽의 조상(비서 자신)을 원본으로 고르지 않는다.
const PROXY_ROWS = {
  50: {...identity('50', '40'), executable: '/bin/claude'}, 40: identity('40'),   // 비서 AI와 비서 탭의 셸
  11: {...identity('11', '10'), executable: '/bin/claude'}, 10: identity('10'),   // 원본 AI와 원본 탭의 셸
};
const proxyOptions = pids => ({conversation: {harness: 'claude', id: 'old', file: '/old.jsonl'},
  env: {CLAUDE_CODE_SESSION_ID: 'secretary', KADAN_ROTTIE_BIN: '/test/rottie'},
  lineage: [PROXY_ROWS[50], PROXY_ROWS[40]], inspect: pid => PROXY_ROWS[pid],
  run: () => ({status: 0, stdout: pids.join('\n') + '\n'}),
  query: () => ({runtime: {bundleId: 'app', build: 'one'}, result: {terminals: [
    {id: 'secretary-tab', pid: 40, state: 'running'}, {id: 'old-tab', pid: 10, state: 'running'}]}})});

test('KDN-TODO-288: 대리 승격은 호출자 자신의 조상을 원본 후보에서 빼고, 남은 하나만 원본으로 쓴다', () => {
  assert.throws(() => sourceAgent(proxyOptions(['50'])), /프로세스 확인이 필요/, '비서 자신만 파일을 열고 있으면 원본을 모른다');
  assert.throws(() => captureSource(proxyOptions(['50'])), /프로세스 확인이 필요/);
  assert.equal(sourceAgent(proxyOptions(['50', '11'])).pid, '11');
  assert.equal(captureSource(proxyOptions(['50', '11'])).terminalId, 'old-tab');
});

test('KDN-TODO-288: 원본 AI가 호출자와 같은 탭 아래면 그 탭(호출자 조상)을 원본 탭으로 고르지 않는다', () => {
  const rows = {...PROXY_ROWS, 11: {...PROXY_ROWS[11], parent: '40'}};
  assert.throws(() => captureSource({...proxyOptions(['11']), inspect: pid => rows[pid]}), /원본 Rottie 탭을 찾지 못했습니다/);
});

test('KDN-TODO-288: 본인 대화 안에서의 승격은 자기 조상 탭을 그대로 원본으로 쓴다', () => {
  const own = proxyOptions(['50']);
  own.env.CLAUDE_CODE_SESSION_ID = 'old';
  assert.equal(captureSource(own).terminalId, 'secretary-tab');
});

test('KDN-TODO-544: 비서 알림의 명령 이름은 take다(보내는 이름 kadan-adopt는 그대로)', () => {
  let sent;
  notifyAdoption('/test', {id: 'id', role: 'new', reason: 'r'}, {read: () => [], send: options => { sent = options; return {}; }});
  assert.match(sent.message, /kadan take status id/);
  assert.match(sent.message, /새 감독이 take accept로 확인합니다/);
  assert.doesNotMatch(sent.message, /adopt (?:status|accept)/);
  assert.equal(sent.by, 'kadan-adopt');
});

// 1라운드 검수 2639d641-1: 호출자 조상만 대화 파일을 열고 있으면 원본의 실행 권한 옵션을 볼 수 없다. 검사를 건너뛰지 않고 시작 전에 거절한다.
test('KDN-TODO-288: 호출자 조상만 대화 파일을 열고 있으면 실행 권한 검사를 건너뛰지 않고 새 감독을 띄우기 전에 거절한다', () => {
  const take = (pids, env, reply = {}) => {
    const calls = [];
    const options = {...proxyOptions(pids), ...reply, env: {...env, KADAN_ROTTIE_BIN: '/test/rottie'}};
    // src/commands/quickstart.mjs의 inherit과 같은 순서: 원본 프로세스를 찾아 실행 권한 옵션을 본 다음에만 시작한다.
    const run = () => runAdopt({role: 'new', flags: {model: 'opus', resume: 'old', harness: 'claude'}, env: options.env,
      sessionName: role => `kadan-${role}`, floor: {alive: () => false, read: () => 'ready'}, sleep: () => {}, log: () => {},
      findTranscript: () => ({ok: true}), send: () => calls.push('send'), start: () => { calls.push('start'); },
      inherit: () => {
        checkLaunchPermissions(sourceAgent(options), () => { calls.push('check'); return {status: 0, stdout: 'claude --model opus'}; });
        return {permissions: {args: []}};
      }});
    return {run, calls};
  };
  for (const env of [{}, {CLAUDE_CODE_SESSION_ID: 'secretary'}]) {
    const {run, calls} = take(['50'], env);
    assert.throws(run, /원본 대화 프로세스 확인이 필요합니다.*실행 권한 옵션/u);
    assert.deepEqual(calls, [], '시작도 발송도 없다');
  }
  const own = take(['50'], {CLAUDE_CODE_SESSION_ID: 'old'}); own.run();
  assert.deepEqual(own.calls, ['check', 'start', 'send'], '본인 대화면 자기 조상을 검사하고 연다');
  const other = take(['50', '11'], {}); other.run();
  assert.deepEqual(other.calls, ['check', 'start', 'send'], '원본이 따로 있으면 그 프로세스를 검사하고 연다');
  // 아무도 파일을 열고 있지 않은 평소의 대리 승격은 지금처럼 원본 모름(null)으로 이어 간다.
  assert.equal(sourceAgent({...proxyOptions([]), run: () => ({status: 1, stdout: ''})}), null);
  // 파일을 연 조상이 그 실행기가 아니면(셸·편집기 등) 원본 후보가 아니므로 거절할 까닭도 아니다.
  assert.equal(sourceAgent(proxyOptions(['40'])), null);
  // Codex는 실행 옵션 검사가 없다(권한은 대화 기록에서 읽는다). 지금처럼 원본 모름으로 두고 원본 탭만 보존한다.
  const codex = {...proxyOptions(['50']), conversation: {harness: 'codex', id: 'old', file: '/old.jsonl'},
    inspect: pid => ({...PROXY_ROWS[pid], executable: '/bin/codex'})};
  assert.equal(sourceAgent(codex), null);
});

test('KDN-TODO-1156: 대화 파일을 연 Claude 후보가 둘 이상이면 실행 권한 검사를 건너뛰지 않고 거절한다', () => {
  const rows = {...PROXY_ROWS, 12: {...identity('12', '10'), executable: '/bin/claude'}};
  const options = (pids, more = {}) => ({...proxyOptions(pids), inspect: pid => rows[pid], ...more});
  const many = /원본 대화 프로세스 확인이 필요합니다.*둘 이상.*실행 권한 옵션/u;
  assert.throws(() => sourceAgent(options(['11', '12'])), many);
  assert.throws(() => sourceAgent(options(['50', '11', '12'])), many, '호출자 조상을 빼고도 둘이면 거절한다');
  assert.throws(() => captureSource(options(['11', '12'])), many);
  // 같은 PID가 두 번 나오거나 다른 실행기가 함께 연 것은 후보 둘이 아니다.
  assert.equal(sourceAgent(options(['11', '11'])).pid, '11');
  assert.equal(sourceAgent(options(['11', '40'])).pid, '11');
  // Codex는 실행 옵션 검사가 없다. 지금처럼 원본 모름(null)으로 둔다.
  const codex = options(['11', '12'], {conversation: {harness: 'codex', id: 'old', file: '/old.jsonl'},
    inspect: pid => ({...rows[pid], executable: '/bin/codex'})});
  assert.equal(sourceAgent(codex), null);
});

// 1라운드 검수 2639d641-2: 모르는 권한 항목이나 빠진 권한 값이 있으면 같다고 보지 않는다.
test('KDN-TODO-290: 모르는 권한 항목이나 빠진 권한 값이 있으면 인수를 기록하지 않고 원본도 닫지 않는다', () => {
  const required = {claude: ['args', 'mode', 'sessionId'], codex: ['args', 'approval', 'sandbox']};
  for (const harness of ['claude', 'codex']) {
    const refuse = (label, change) => {
      const {home, transfer, deps, calls, state, accepted} = policyFixture(harness);
      const file = path.join(home, 'adoptions', transfer.id, 'request.json');
      const request = JSON.parse(fs.readFileSync(file, 'utf8'));
      change(request.permissions, state);
      fs.writeFileSync(file, JSON.stringify(request));
      assert.throws(() => acceptTransfer(deps), /권한/, `${harness} ${label}`);
      assert.equal(accepted(), false, `${harness} ${label}`);
      assert.deepEqual(calls, [], `${harness} ${label}`);
    };
    refuse('요청에만 모르는 항목', permissions => { permissions.extraRestriction = true; });
    refuse('원본에만 모르는 항목', (_, state) => { state.original = {...state.original, extraRestriction: true}; });
    for (const key of required[harness]) refuse(`양쪽 ${key} 누락`, (permissions, state) => {
      delete permissions[key];
      state.original = {...state.original}; delete state.original[key];
      if (key === 'args') { state.current = {...state.current}; delete state.current.args; }
    });
  }
});

// 1라운드 검수 2639d641-5: 감시 자식의 비동기 시작 오류에도 인수 ID가 남는다. 실행 파일 경로를 없는 곳으로 바꿔 실제 감시는 뜨지 않는다.
test('KDN-TODO-339: 인수 감시 자식이 비동기로 시작에 실패하면 경고에 인수 ID가 든 확인 명령이 나온다', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-adopt-monitor-'));
  fs.mkdirSync(path.join(home, 'adoptions', 'fake-id'), {recursive: true});
  const {execPath} = process, {error} = console, lines = [];
  try {
    process.execPath = path.join(home, 'no-such-node');
    console.error = (...parts) => lines.push(parts.join(' '));
    startAdoptMonitor(home, 'fake-id');
    for (let i = 0; i < 100 && !lines.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
  } finally { process.execPath = execPath; console.error = error; }
  assert.equal(lines.length, 1);
  assert.match(lines[0], /kadan take status fake-id/);
});
