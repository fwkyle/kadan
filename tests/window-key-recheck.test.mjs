// KDN-TODO-469: 창 키(신뢰 창·계정 창)는 사람 입력을 확인하는 사이 창 프로세스가 바뀌었으면 보내지 않는다.
// KDN-TODO-556: 사람 입력 보류가 일반 창 입력(client) 때문인지 로티 중계(relay) 때문인지 오류와 send-failed 기록에 남긴다.
// 가짜 tmux 응답과 격리 홈만 쓴다.
import './helpers/isolated-home.mjs';
delete process.env.TMUX; delete process.env.TMUX_PANE;
import test from 'node:test';
import assert from 'node:assert/strict';
import {checkHumanIdle, sendTmux, sendTmuxAccountKey, sendTmuxTrustKey} from '../src/floor-tmux.mjs';
import {guardedSend} from '../src/cli.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';

const NOW = 1_800_000_000; // 초
// 사람 입력 조회(list-clients)가 끝나면 창 상태가 after로 바뀐다.
function pane({after = '100|0', at = 'list-clients'} = {}) {
  let state = '100|0';
  const calls = [];
  const run = args => {
    calls.push(args[0]);
    if (args[0] === 'display-message') return args.at(-1) === '#{pane_in_mode}' ? '0' : state;
    if (args[0] === at) state = after;
    return '';
  };
  return {run, keys: () => calls.filter(c => c === 'send-keys').length};
}

const KEYS = {
  '신뢰 창 Enter': (run, extra) => sendTmuxTrustKey('kadan-k', 'Enter', {expectedPid: '100', run, ...extra}),
  '신뢰 창 Down': (run, extra) => sendTmuxTrustKey('kadan-k', 'Down', {expectedPid: '100', run, ...extra}),
  '계정 창 Enter': (run, extra) => sendTmuxAccountKey('kadan-k', 'Enter', {expectedPid: '100', run, beforeKey: () => {}, ...extra}),
};
for (const [name, press] of Object.entries(KEYS)) {
  test(`[469] ${name}: 사람 입력 조회 중 창 프로세스가 바뀌거나 죽으면 키 0회`, () => {
    for (const after of ['200|0', '100|1', '']) {
      const p = pane({after});
      assert.throws(() => press(p.run), /pane PID 불일치 또는 죽은 화면/, after);
      assert.equal(p.keys(), 0, after);
    }
  });
  test(`[469] ${name}: 그대로면 한 번 보낸다`, () => {
    const p = pane();
    assert.equal(press(p.run).keyDelivery, 'sent');
    assert.equal(p.keys(), 1);
  });
}

// 붙은 client의 (생성, 활동)과 중계 표시 값.
const human = ({client = null, relay = ''}) => args => {
  if (args[0] === 'display-message') return '0';
  if (args[0] === 'list-clients') return client ?? '';
  if (args[0] === 'show-options') return relay;
  return '';
};
const CASES = {
  client: human({client: `${NOW - 60} ${NOW - 1}`}),
  relay: human({client: `${NOW - 60} ${NOW - 60}`, relay: String(NOW - 1)}),
};
test('[556] 사람 입력 보류는 코드·문구가 같고 humanSource로만 갈린다', () => {
  const errors = Object.entries(CASES).map(([source, run]) => {
    try { checkHumanIdle('kadan-h', run, {now: NOW * 1000}); } catch (error) { return [source, error]; }
    return [source, null];
  });
  for (const [source, error] of errors) {
    assert.equal(error?.code, 'KADAN_HUMAN_ACTIVE');
    assert.equal(error.humanSource, source);
  }
  assert.equal(errors[0][1].message, errors[1][1].message, '사용자 문구는 그대로');
  // 둘 다면 먼저 보는 일반 창 입력으로 적는다. 입력 시각을 모르면 출처를 적지 않는다.
  assert.throws(() => checkHumanIdle('kadan-h', human({client: `${NOW - 60} ${NOW - 1}`, relay: String(NOW - 1)}), {now: NOW * 1000}),
    e => e.humanSource === 'client');
  assert.throws(() => checkHumanIdle('kadan-h', human({client: '깨진 값'}), {now: NOW * 1000}),
    e => e.code === 'KADAN_HUMAN_ACTIVITY_UNKNOWN' && !('humanSource' in e));
  assert.doesNotThrow(() => checkHumanIdle('kadan-h', human({}), {now: NOW * 1000}));
});

test('[556] send-failed 기록에 출처가 남고, 사람 입력이 아닌 실패에는 칸이 없다', () => {
  const home = process.env.KADAN_HOME, realNow = Date.now;
  const attempt = (tag, run) => {
    const role = `hs-${tag}`, session = `kadan-${role}`;
    appendLedger({kind: 'start', role, session, panePid: '100', cmd: 'claude', roleProfile: 'worker', conversationMode: 'new', cwd: process.cwd()}, home);
    const floor = {name: 'tmux', alive: () => true, pid: () => '100', read: () => '',
      send: (s, m) => {
        Date.now = () => NOW * 1000;
        try { return sendTmux(s, m, {run, spawn: () => ({status: 0})}); } finally { Date.now = realNow; }
      }};
    assert.throws(() => guardedSend({floor, session, role, message: '안내', roleProfile: 'worker', recordedPid: '100', env: {KADAN_HOME: home},
      readEntries: () => readLedger(home), record: e => appendLedger(e, home), saveBody: () => {}}));
    return readLedger(home).filter(e => e.kind === 'send-failed' && e.role === role);
  };
  for (const [source, run] of Object.entries(CASES)) {
    const rows = attempt(source, run);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].reason, 'KADAN_HUMAN_ACTIVE');
    assert.equal(rows[0].humanSource, source);
  }
  const copyMode = args => (args[0] === 'display-message' ? '1' : '');
  const [other] = attempt('copy', copyMode);
  assert.equal(other.reason, 'KADAN_PANE_IN_MODE');
  assert.equal('humanSource' in other, false);
});

// e4c76ce8-1: Enter 직전 화면 읽기(선택 창 검사)도 창이 바뀔 수 있는 틈이다. 읽은 뒤 창 PID·생존을 다시 본다.
test('[우편] Enter 직전 화면을 읽는 사이 창 프로세스가 바뀌거나 죽으면 Enter 0회, 전달 불명확', () => {
  const variants = {'일반 우편': {}, '감시 알림': {notificationGuard: {humanIdleMs: 30_000}},
    '강제 알림': {notificationGuard: {force: true, humanIdleMs: 30_000}}, '부르는 쪽 확인이 있는 전송': {beforeEnter: () => {}}};
  for (const [name, extra] of Object.entries(variants)) {
    for (const [after, code] of [['202|0', 'KADAN_PID_MISMATCH'], ['101|1', 'KADAN_PANE_DEAD'], ['101|0', null]]) {
      const calls = [];
      let state = '101|0', reads = 0;
      const run = args => {
        calls.push(args[0]);
        if (args[0] === 'capture-pane') { if (++reads === 2) state = after; return '❯ 본문'; }
        if (args[0] === 'display-message') return args.at(-1) === '#{pane_in_mode}' ? '0' : state;
        return '';
      };
      let error = null;
      try { sendTmux('kadan-w', '본문', {run, spawn: () => ({status: 0}), pid: 1, hrtime: () => 1n, expectedPid: '101', ...extra}); }
      catch (caught) { error = caught; }
      const at = `${name} ${after}`;
      assert.equal(reads, 2, at);
      assert.equal(calls.filter(c => c === 'paste-buffer').length, 1, at);
      assert.equal(error?.code ?? null, code, at);
      assert.equal(calls.filter(c => c === 'send-keys').length, code ? 0 : 1, at);
      if (code) assert.deepEqual([error.delivery, error.sendStage, error.enterWithheld], ['unknown', 'body-pasted', true], at);
    }
  }
});
