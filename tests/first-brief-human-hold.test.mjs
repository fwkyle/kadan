import './helpers/isolated-home.mjs';
// 새 역할 첫 안내가 '사람 최근 입력'(KADAN_HUMAN_ACTIVE)으로 보류된 채 끝나던 문제의 격리 재현 (2026-12-11).
// 실제 pty로 붙은 tmux client에 터미널이 보내는 입력 바이트(포커스 이벤트 `ESC [ I`)가 붙은 다음 초에 들어오면
// client_activity > client_created가 돼 사람 입력으로 세진다. 그 보류 뒤 보호 시간이 지나면 같은 세대에 다시 보내 닿는지,
// 진짜 입력이 이어지면 끝까지 보류하는지를 본다. 운영 소켓으로 새지 않게 npm test가 깐 격리 소켓(kadan-test-*)에서만 돈다.
delete process.env.TMUX; delete process.env.TMUX_PANE;
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {attachHuman} from './helpers/human-client.mjs';
import {checkHumanIdle, sendTmux} from '../src/floor-tmux.mjs';
import {briefStartedRole, latestStartOf, sameGenerationCheck} from '../src/start-brief.mjs';
import {guardedSend} from '../src/cli.mjs';
import {appendLedger, readLedger, readSendLedger, readSendLedgerNarrow} from '../src/ledger.mjs';

const socket = process.env.KADAN_SOCKET ?? '';
const skip = !socket.startsWith('kadan-test-');
const home = process.env.KADAN_HOME;
const FOCUS_IN = '\x1b[I';
// 보호 시간은 운영값(30초)이 아니라 이 시험 바닥에서만 3초로 줄인다. 판정 함수(checkHumanIdle)·재시도 흐름은 운영과 같다.
const TEST_IDLE_MS = 3_000;
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const tmux = (...args) => spawnSync('tmux', ['-L', socket, ...args], {encoding: 'utf8'});
const run = (args, input) => {
  const r = spawnSync('tmux', ['-L', socket, ...args], {encoding: 'utf8', input});
  if (r.status !== 0) throw new Error(`tmux ${args.join(' ')} 실패: ${r.stderr}`);
  return r.stdout;
};

// 시험마다 자기 세션을 끄므로, 마지막 세션이 꺼지면 tmux 서버도 꺼진다. 꺼지는 순간에 다음 시험이 세션을 만들면
// 'server exited unexpectedly'로 실패한다(격리 실측 1,133회 중 11회, 세션을 하나 남기면 2,077회 중 0회). 끝날 때까지 하나를 남겨 둔다.
if (!skip) {
  const keeper = `fbh-keeper-${process.pid}`;
  run(['new-session', '-d', '-s', keeper, 'exec cat']);
  after(() => { tmux('kill-session', '-t', `=${keeper}`); });
}

function world(tag) {
  const role = `fbh-${tag}-${process.pid}`, session = `kadan-${role}`;
  // 받는 쪽은 메아리를 끈 cat이다. 메아리가 켜져 있으면 터미널이 되비추는 글과 cat이 다시 쓰는 글이 한 화면에 섞여, 붙인 본문의 줄이
  // 앞줄 꼬리에 이어 붙거나 중간에 글자가 끼어든다(2026-12-22·23 맥 CI 실패, 격리 재현 36회 중 1회). 끄면 화면에는 cat이 실제로
  // 읽은 글만 차례대로 남는다. ready는 끈 뒤에 찍으므로 화면이 안정된 때(첫 전송)에는 이미 꺼져 있다.
  assert.equal(tmux('new-session', '-d', '-s', session, '-x', '120', '-y', '40', 'stty -echo; echo ready; exec cat').status, 0);
  const panePid = run(['display-message', '-p', '-t', `=${session}:`, '#{pane_pid}']).trim();
  appendLedger({kind: 'start', role, session, panePid, cmd: 'claude', roleProfile: 'worker', conversationMode: 'new', cwd: process.cwd()}, home);
  const floor = {
    name: 'tmux',
    alive: () => tmux('has-session', '-t', `=${session}`).status === 0,
    pid: () => run(['display-message', '-p', '-t', `=${session}:`, '#{pane_pid}']).trim(),
    read: () => run(['capture-pane', '-p', '-t', `=${session}:`]),
    send: (s, m, options) => sendTmux(s, m, {...options, run, humanIdleMs: TEST_IDLE_MS}),
    assertHumanIdle: (s, options) => checkHumanIdle(s, run, {...options, humanIdleMs: TEST_IDLE_MS}),
  };
  const send = ({role: to, session: target, message, roleProfile}) => guardedSend({floor, session: target, role: to, message, roleProfile,
    recordedPid: panePid, env: {KADAN_HOME: home}, readEntries: () => readLedger(home), record: e => appendLedger(e, home), saveBody: () => {}});
  const rows = kind => readLedger(home).filter(e => e.kind === kind && e.role === role);
  const brief = extra => briefStartedRole({role, session, roleProfile: 'worker', cmd: 'claude', reusing: false, floor, send,
    // 운영 start와 같은 세대 확인(마지막 start를 좁게 읽음)을 이 격리 원장에서 그대로 쓴다.
    isCurrent: sameGenerationCheck({floor, session, pinnedPid: panePid, lastStart: latestStartOf}), tries: 3, intervalMs: 50, retryBudgetMs: 8_000, retryPollMs: 500,
    log: () => {}, warn: () => {}, ...extra});
  return {role, session, floor, rows, brief, end: () => tmux('kill-session', '-t', `=${session}`)};
}

test('원인 재현: 붙은 직후는 통과, 다음 초에 터미널 입력 바이트(포커스 이벤트)가 들어오면 KADAN_HUMAN_ACTIVE', {skip}, () => {
  const w = world('cause');
  let human;
  try {
    human = attachHuman('tmux', socket, `=${w.session}`);
    const [created, activity] = human.clients().split(' ').map(Number);
    assert.equal(activity, created, '붙기만 한 client는 활동 시각이 생성 시각과 같다');
    assert.doesNotThrow(() => checkHumanIdle(w.session, run), '붙은 직후는 사람 입력이 아니다');
    human.type(FOCUS_IN, 1_200);
    const [c2, a2] = human.clients().split(' ').map(Number);
    assert.ok(a2 > c2, `터미널 입력 바이트로 활동 시각이 생성 시각보다 뒤가 된다: ${human.clients()}`);
    assert.throws(() => checkHumanIdle(w.session, run), e => e.code === 'KADAN_HUMAN_ACTIVE');
  } finally { human?.kill(); w.end(); }
});

test('보류 → 보호 시간 뒤 재시도로 첫 안내가 실제로 닿는다(send-failed 1건 reason=KADAN_HUMAN_ACTIVE 뒤 send 성공)', {skip}, () => {
  const w = world('ok');
  let human;
  try {
    human = attachHuman('tmux', socket, `=${w.session}`);
    human.type(FOCUS_IN, 1_200);
    const started = Date.now();
    assert.equal(w.brief(), 'sent');
    const waited = Date.now() - started;
    const failed = w.rows('send-failed'), sent = w.rows('send');
    assert.equal(failed.length, 1, '기다리는 동안 send-failed를 쌓지 않는다');
    assert.deepEqual([failed[0].reason, failed[0].keyDelivery, failed[0].instructions.reason], ['KADAN_HUMAN_ACTIVE', 'not-sent', 'generation-first']);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].keyDelivery, 'sent');
    assert.ok(waited >= 1_000 && waited < 8_000, `보호 시간이 지난 뒤·상한 안에서 보냈다: ${waited}ms`);
    // 본문이 길어 앞부분은 화면 위로 밀린다. 끝에 붙는 이 우편의 읽음 확인 줄(우편 ID)로 본문이 창에 들어갔는지 본다.
    const ackLine = `kadan inbox ack '${sent[0].mailId}'`;
    // 확인 줄은 창 폭(붙은 client의 80칸)에 꼭 차서, 역할 이름의 PID가 한 자리만 길어도 접힌다. 접힌 줄은 이어서(-J) 읽는다.
    // 이미 찍혔으면 기다리지 않는다. 상한은 바쁜 기계(병렬 CI)용이라 넉넉히 둔다(5초로는 맥 CI에서 1회 모자랐다, 2026-12-23).
    const capture = () => run(['capture-pane', '-p', '-J', '-t', `=${w.session}:`]);
    const deadline = Date.now() + 15_000;
    let screen = capture();
    while (!screen.includes(ackLine) && Date.now() < deadline) { sleep(100); screen = capture(); }
    assert.ok(screen.includes(ackLine), `첫 안내 본문이 창에 들어갔다: ${ackLine}`);
  } finally { human?.kill(); w.end(); }
});

test('진짜 사람 입력이 이어지면 상한까지 보류하고 보내지 않는다(강제 전송 없음)', {skip}, () => {
  const w = world('busy');
  let human;
  try {
    human = attachHuman('tmux', socket, `=${w.session}`);
    human.type('a', 1_200);
    // 보류 재시도로 기다리는 틈(500ms 간격)마다 사람이 계속 친다. 화면 안정 대기(50ms)에는 치지 않는다(화면이 안정돼야 첫 전송을 한다).
    const typing = ms => { if (ms >= 500) human.child.stdin.write('b'); sleep(ms); };
    assert.equal(w.brief({sleep: typing, retryBudgetMs: 4_000}), 'failed');
    assert.equal(w.rows('send-failed').length, 1);
    assert.equal(w.rows('send').length, 0, '보내지 않았다');
  } finally { human?.kill(); w.end(); }
});

test('중계 경로: 제어 client만 붙고 @kadan_human_input이 방금 찍혀도 같은 보류가 나고, 보호 시간 뒤 재시도로 닿는다', {skip}, () => {
  const w = world('relay');
  try {
    // 로티 연동 탭은 제어 client라 client_activity가 안 바뀌고, 사람 바이트는 세션 옵션 @kadan_human_input(epoch 초)로 남는다.
    run(['set-option', '-t', `=${w.session}:`, '@kadan_human_input', String(Math.floor(Date.now() / 1000))]);
    assert.throws(() => checkHumanIdle(w.session, run), e => e.code === 'KADAN_HUMAN_ACTIVE');
    assert.equal(w.brief(), 'sent');
    assert.deepEqual(w.rows('send-failed').map(e => e.reason), ['KADAN_HUMAN_ACTIVE']);
    assert.equal(w.rows('send').length, 1);
  } finally { w.end(); }
});

test('send-failed의 reason 칸은 전송 길 좁은 읽기와 전체 읽기에서 같다', () => {
  const role = `fbh-narrow-${process.pid}`;
  appendLedger({kind: 'send-failed', role, session: `kadan-${role}`, keyDelivery: 'not-sent', reason: 'KADAN_HUMAN_ACTIVE', floor: 'tmux'}, home);
  const pick = rows => rows.filter(e => e.kind === 'send-failed' && e.role === role);
  const narrow = pick(readSendLedgerNarrow(home)), full = pick(readSendLedger(home));
  assert.equal(narrow.length, 1);
  assert.deepEqual(narrow, full);
  assert.equal(narrow[0].reason, 'KADAN_HUMAN_ACTIVE');
});
