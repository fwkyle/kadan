// 자동 계속 멈춤 1회 재개의 전송 보호 시험(수정 2라운드 판정표 18fe48ff-1·5·6): 실제 전송 묶음(createWatchSenders)과
// 실제 보호 전송(guardedSend)·실제 tmux 전송 함수(sendTmux)를 잇고, tmux 명령만 가짜로 바꾼다. 화면은 합성이고 역할 이름은 가짜다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {AutoContinueResume, autoContinueStop, AUTO_CONTINUE_RESUME_KIND} from '../src/watch-auto-continue-resume.mjs';
import {createWatchSenders} from '../src/commands/watch.mjs';
import {guardedSend} from '../src/cli-guarded-send.mjs';
import {sendTmux, notificationHold} from '../src/floor-tmux.mjs';
import {NUDGE_MESSAGE} from '../src/claude-nudge.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {appendLedger} from '../src/ledger.mjs';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {recoveryLockPath} from '../src/secretary-resume.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {listOf} from './helpers/watch-entries.mjs';
import * as S from './fixtures/choice-dialog-screens.mjs';
import * as A from './fixtures/auto-continue-screens.mjs';

const EPOCH = Date.parse('2026-12-07T05:00:00Z');
const stamp = ms => new Date(ms).toISOString();
const ROLE = 'qa-worker', SESSION = `kadan-${ROLE}`, PID = '811';
const START = {kind: 'start', floor: 'tmux', role: ROLE, session: SESSION, panePid: PID, harness: 'claude', roleProfile: 'worker', t: stamp(EPOCH)};
const draftScreen = typed => A.screen(A.TOOL, A.BANNER, '', A.DONE, '', A.STOP_AUTO, '', A.composer(typed));

// afterPaste: 붙여넣은 직후의 화면. beforeEnter: 붙여넣기와 Enter 사이 1초(sleep) 동안 바뀐 화면. human(): 사람이 최근 입력했는가.
// ledger를 넘기면 그 배열(Proxy 포함)을 원장으로 쓴다. read·write를 넘기면 그 읽기·쓰기(실제 판독기)를 원장으로 쓴다.
// onSleep(ledger): 붙여넣기와 Enter 사이 1초에 원장에 일어난 일을 흉내 낸다.
function rig({afterPaste = draftScreen(` ${NUDGE_MESSAGE}`), beforeEnter = null, human = () => false, ledger = [START], onRecord = () => {},
  read = () => ledger, write = null, onSleep = () => {}} = {}) {
  let text = A.WORKER_STOP;
  const ops = [];
  const run = ([op, ...args]) => {
    ops.push(op === 'send-keys' ? `key:${args.at(-1)}` : op);
    if (op === 'capture-pane') return text;
    if (op === 'display-message') return args.at(-1) === '#{pane_in_mode}' ? '0' : `${PID}|0`;
    if (op === 'list-clients') return human() ? `1 ${Math.floor(Date.now() / 1000)}` : '';
    if (op === 'paste-buffer') text = afterPaste;
    return '';
  };
  const floor = {name: 'tmux', list: () => [{session: SESSION, pid: PID}], alive: () => true, pid: () => PID, read: () => text,
    notificationHold: (session, guard) => notificationHold(session, guard, {run}),
    send: (session, body, options) => sendTmux(session, body, {...options, run, spawn: () => { if (beforeEnter !== null) text = beforeEnter; onSleep(ledger); }})};
  const record = write ?? (row => { ledger.push({...row, t: stamp(EPOCH)}); onRecord(row, ledger); });
  const sender = createWatchSenders(read, {selectedFloor: floor,
    send: args => guardedSend({...args, saveBody: () => {}, record})}).autoContinueResume;
  const watch = new AutoContinueResume({sender, record});
  const seen = () => new Map([[SESSION, {role: ROLE, pid: PID, expectedPid: PID, startedAt: START.t, alive: true, harness: 'claude', screen: text}]]);
  const rows = () => listOf(read()).filter(e => e.kind === AUTO_CONTINUE_RESUME_KIND);
  return {ops, ledger, sender, watch, rows, keys: () => ops.filter(op => op.startsWith('key:')),
    tick: (minute = 0) => watch.tick({observations: seen(), entries: read(), now: EPOCH + minute * 60_000})};
}

test('Enter 직전 확인(18fe48ff-1, db7fb573-1 = 8e462554-1): 붙여넣은 뒤 1초 사이 선택 창·계정 창·한도 메뉴가 뜨거나 입력창 위 글이 바뀌면 Enter를 누르지 않고 failed로 남긴다', () => {
  const cases = {
    '사람 선택 창': S.genericDialog(),
    '계정 창': `${draftScreen(` ${NUDGE_MESSAGE}`)}\n${S.ACCOUNT_A}`,
    '한도 메뉴': A.screen(A.TOOL, A.BANNER, '', A.DONE, '', A.STOP_AUTO, '', S.LIMIT_MENU),
    '입력창 위 글이 바뀜': A.screen(A.TOOL, A.BANNER, '', A.DONE, '', A.STOP_AUTO, '', '⏺ 다른 응답이 찍혔다.', '', A.composer(` ${NUDGE_MESSAGE}`)),
    '화면을 못 읽음': '',
    // 3라운드(db7fb573-1 = 8e462554-1): 처음 판정이 막는 활성 한도 바닥글·일하는 표시가 붙여넣은 뒤 새로 보인 경우.
    '활성 한도 바닥글(입력창이 비워짐)': A.screen(A.TOOL, A.BANNER, '', A.DONE, '', A.STOP_AUTO, '', A.composer(' ', A.LIMIT_FOOTER)),
    '활성 한도 바닥글(붙여넣은 글이 남음)': A.screen(A.TOOL, A.BANNER, '', A.DONE, '', A.STOP_AUTO, '', A.composer(` ${NUDGE_MESSAGE}`, A.LIMIT_FOOTER)),
    '일하는 표시': A.screen(A.TOOL, A.BANNER, '', A.DONE, '', A.STOP_AUTO, '', A.composer(` ${NUDGE_MESSAGE}`, A.WORKING_LINE)),
  };
  for (const [name, beforeEnter] of Object.entries(cases)) {
    const r = rig({beforeEnter});
    const sent = r.tick();
    assert.ok(r.ops.includes('paste-buffer'), name);
    assert.deepEqual(r.keys(), [], `${name}: Enter를 누르지 않는다`);
    const last = r.rows().at(-1);
    assert.deepEqual([last.result, last.reason, last.delivery], ['failed', 'screen-changed-before-enter', 'unknown'], name);
    assert.equal(sent.size, 0, name);
  }
});

test('Enter 직전 확인: 붙여넣은 글이 한 줄·여러 줄·자리표 어느 꼴로 그려져도 정상 경로는 Enter를 정확히 1번 누른다', () => {
  const forms = {'한 줄': ` ${NUDGE_MESSAGE}`, '여러 줄': ' 멈춘 곳부터\n  이어서 진행하라', '자리표': ' [Pasted text #1 +2 lines]'};
  for (const [name, typed] of Object.entries(forms)) {
    const r = rig({afterPaste: draftScreen(typed)});
    const sent = r.tick();
    assert.deepEqual(r.keys(), ['key:Enter'], name);
    assert.deepEqual(r.rows().map(row => row.phase ?? row.result), ['attempt', 'sent'], name);
    assert.deepEqual([...sent], [SESSION], name);
  }
});

test('세대 대조(18fe48ff-5): 관찰 뒤 같은 PID로 새 세대가 시작되면 보내지 않고 실패(세대 변경)로 남긴다', () => {
  // 시도 줄을 쓴 직후(전송 직전)에 같은 PID로 stop → start가 붙는다.
  const later = stamp(EPOCH + 1000);
  const r = rig({onRecord: (row, ledger) => {
    if (row.phase === 'attempt') ledger.push({kind: 'stop', role: ROLE, session: SESSION, t: later}, {...START, t: later});
  }});
  r.tick();
  assert.equal(r.ops.includes('paste-buffer'), false, '새 세대 화면에 붙여넣지 않는다');
  const last = r.rows().at(-1);
  assert.deepEqual([last.result, last.delivery, last.startedAt], ['failed', 'not-sent', START.t]);
  assert.match(last.reason, /세대 변경/u);
  // 관찰과 보류 확인 사이에 붙은 start도 같다. 기준(관찰 때의 원장 길이)이 없거나 원장이 그보다 짧으면 보류한다.
  const stop = autoContinueStop(A.WORKER_STOP);
  const verify = screen => autoContinueStop(screen)?.fingerprint === stop.fingerprint;
  const cycle = snapshot => ({generation: `${PID}:${START.t}`, snapshot, verifyEnter: () => true});
  const other = rig({ledger: [START, {...START, t: later}]});
  assert.equal(other.sender.hold(ROLE, PID, verify, cycle(1)), 'generation-changed');
  assert.equal(other.sender.hold(ROLE, PID, verify, cycle(3)), 'generation-changed');
  assert.equal(other.sender.hold(ROLE, PID, verify), 'generation-changed');
  // 관찰 전에 같은 PID로 다시 연 기록(같은 세대)은 막지 않는다.
  assert.equal(other.sender.hold(ROLE, PID, verify, cycle(2)), null);
  assert.equal(other.sender.hold(ROLE, '999', verify, cycle(2)), 'generation-changed');
});

test('비용(18fe48ff-6 = b9d44758-5): 보류가 이어지는 주기에는 원장 배열을 다시 훑지 않는다 — 200행과 2,000행의 방문 수가 같다', () => {
  const visitsBySize = {};
  for (const size of [200, 2000]) {
    let visits = 0, held = true;
    const base = [...Array.from({length: size}, (_, i) => ({kind: 'watch-cycle', by: 'watch', cycle: i})), START];
    const ledger = new Proxy(base, {get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/u.test(key)) visits += 1;   // 색인으로 읽은 행 수(배열 메서드의 내부 읽기도 센다)
      return Reflect.get(target, key, receiver);
    }});
    const r = rig({ledger, human: () => held});
    const counts = [];
    for (let minute = 0; minute < 8; minute += 1) {
      base.push({kind: 'watch-cycle', by: 'watch', cycle: size + minute});   // 운영처럼 주기마다 원장이 자란다
      visits = 0;
      r.tick(minute);
      counts.push(visits);
    }
    assert.deepEqual(r.rows(), [], '사람 입력 보류 중에는 기록도 전송도 없다');
    assert.ok(counts[0] > size, `처음 본 주기는 한 번씩 훑는다(${counts[0]})`);
    assert.ok(counts.slice(1).every(count => count <= 2), `보류가 이어진 주기의 방문 ${counts.slice(1)}`);
    held = false; visits = 0;
    r.tick(9);
    assert.deepEqual(r.keys(), ['key:Enter']);
    visitsBySize[size] = {held: counts.slice(1), firstSeen: counts[0], send: visits};
  }
  assert.deepEqual(visitsBySize[200].held, visitsBySize[2000].held);
  // 전송 주기는 기존 보호 전송의 훑기 한 번(행 수 + 고정 몇 행)뿐이다: Enter 직전 세대 재대조가 전체 훑기를 더하지 않는다.
  assert.equal(visitsBySize[200].send - 200, visitsBySize[2000].send - 2000);
  assert.ok(visitsBySize[200].send < 2 * 200, `전송 주기 방문 ${visitsBySize[200].send}`);
  console.log('ledger visits', JSON.stringify(visitsBySize));
});

test('실제 감시 판독기(createWatchMailReader)의 원장으로도 세대 대조가 헛보류하지 않는다: 보류 1주기 → 줄이 붙은 뒤 1통', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-auto-continue-guards-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  appendLedger(START, home);
  const reader = createWatchMailReader(home);
  let held = true;
  const r = rig({read: () => reader.readEntries(), write: row => appendLedger(row, home), human: () => held});
  r.tick(0);
  assert.deepEqual([r.rows(), r.keys()], [[], []], '사람 입력 보류');
  // 다음 주기 전에 다른 줄이 붙는다(감시 주기 줄·다른 역할의 시작 줄). 이 세션의 세대는 그대로다.
  appendLedger({kind: 'watch-cycle', by: 'watch', cycle: 1}, home);
  appendLedger({...START, role: 'qa-other', session: 'kadan-qa-other', panePid: '900'}, home);
  held = false;
  r.tick(1);
  assert.deepEqual(r.keys(), ['key:Enter']);
  assert.deepEqual(r.rows().map(row => row.phase ?? row.result), ['attempt', 'sent']);
  // 같은 판독기에서 이 세션이 같은 PID로 다시 시작되면(stop → start) 그 뒤 호출은 세대 변경으로 본다.
  const stop = autoContinueStop(A.WORKER_STOP);
  const verify = screen => autoContinueStop(screen)?.fingerprint === stop.fingerprint;
  // 순회가 본 원장 시점: 판독기의 수집 손잡이는 길이 대신 조회 위치로 표시한다(감시기의 자동 재개와 같은 값).
  const snapshot = reader.readEntries().position;
  assert.equal(Number.isInteger(snapshot) && snapshot > 0, true);
  appendLedger({kind: 'stop', role: ROLE, session: SESSION}, home);
  appendLedger({...START, t: stamp(EPOCH + 5000)}, home);
  assert.equal(r.sender.hold(ROLE, PID, verify, {generation: `${PID}:${START.t}`, snapshot, verifyEnter: () => true}), 'generation-changed');
});

test('Enter 직전 세대 대조(db7fb573-2 = 8e462554-2): 붙여넣은 뒤 1초 사이 같은 PID로 새 세대가 시작되면 Enter를 누르지 않는다', () => {
  const later = stamp(EPOCH + 1500);
  const r = rig({onSleep: ledger => ledger.push({kind: 'stop', role: ROLE, session: SESSION, t: stamp(EPOCH + 1000)}, {...START, t: later})});
  const sent = r.tick();
  assert.ok(r.ops.includes('paste-buffer'), '화면은 그대로라 붙여넣기까지는 간다');
  assert.deepEqual(r.keys(), [], 'Enter를 누르지 않는다');
  const last = r.rows().at(-1);
  assert.deepEqual([last.result, last.reason, last.delivery, last.startedAt], ['failed', 'generation-changed-before-enter', 'unknown', START.t]);
  assert.equal(sent.size, 0);
  // 그 사이 다른 세션의 줄만 붙으면 지금처럼 Enter 1회.
  const other = rig({onSleep: ledger => ledger.push({...START, role: 'qa-other', session: 'kadan-qa-other', panePid: '900', t: later})});
  other.tick();
  assert.deepEqual(other.keys(), ['key:Enter']);
});

// 검수 da242b52-1(KDN-TODO-015)
test('다른 작업이 역할 잠금을 쥐고 있으면 기록 없이 넘기고, 풀린 순회에 한 번 보낸다', () => {
  const r = rig(), lock = recoveryLockPath(process.env.KADAN_HOME, SESSION);
  fs.mkdirSync(lock);
  try {
    for (const minute of [0, 1, 2]) assert.equal(r.tick(minute).size, 0);
    assert.deepEqual([r.rows(), r.keys()], [[], []], '시도·실패 줄도, 시간당 횟수도 남지 않는다');
  } finally { fs.rmdirSync(lock); }
  assert.deepEqual([...r.tick(3)], [SESSION]);
  assert.deepEqual(r.rows().map(row => row.phase ?? row.result), ['attempt', 'sent']);
  assert.equal(fs.existsSync(lock), false, '보낸 뒤 잠금을 푼다');
  assert.equal(r.tick(4).size, 0, '같은 멈춤에는 한 번뿐이다');
});
