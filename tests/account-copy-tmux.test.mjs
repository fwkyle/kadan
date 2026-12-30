// 계정 창 자동 선택의 실제 키 전달을 격리 tmux에서 확인한다: 감시기의 전용 키 길(sendTmuxAccountKey·readTrustScreen)로 보낸 키가
// 가짜 Claude(계정 창 → 복사 확인 창 → 일하는 화면을 그리는 스크립트)에 Down·Up·Enter로 닿는지 본다.
// 실제 Claude Code·운영 세션은 쓰지 않는다. 소켓은 tests/run.mjs가 깐 격리 소켓(KADAN_SOCKET)이다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {createWatchSenders} from '../src/commands/watch.mjs';
import {tmuxFloor} from '../src/floor-tmux.mjs';
import {ChoiceDialogWatch} from '../src/watch-choice-dialog.mjs';
import {accountSwitchDialog} from '../src/choice-dialog.mjs';
import {ACCOUNT_COPY_OFF} from '../src/account-copy.mjs';

const hasTmux = () => spawnSync('tmux', ['-V']).status === 0;
const socket = process.env.KADAN_SOCKET;
const tmux = (...args) => spawnSync('tmux', ['-u', '-L', socket, ...args], {encoding: 'utf8'});
const STARTED = '<계정A>', NOW = '<계정B>';

// 가짜 Claude: 실행 파일(2.1.333)의 계정 창 코드와 같은 순서로 그린다. 기본 선택은 Exit(1단계)·Go Back(2단계)이고,
// Continue는 확인 창이 뜬 뒤 0.5초 동안 눌리지 않는다. Exit에서 Enter면 종료한다(실제 창과 같은 결과).
// late면 화살표를 받은 즉시 기록만 하고, 시험이 놓아 줄 때(log.release 파일)까지 ❯를 옮기지 않는다(늦게 먹는 화살표).
function writeFakeClaude(dir, {late = false} = {}) {
  const log = path.join(dir, 'keys.log'), file = path.join(dir, 'fake-claude.cjs');
  fs.writeFileSync(file, `
const fs = require('fs');
const log = ${JSON.stringify(log)};
let stage = 'account', marked = 0, confirmAt = 0;
const mark = (i, at) => (i === at ? '❯' : ' ');
const draw = () => {
  const lines = stage === 'account' ? ['────────────────', '  This session belongs to another account', '', '  Started as    ${STARTED}', '  Logged in as  ${NOW}', '',
    ...['Exit Claude Code', 'Change login', 'Copy to ${NOW} and continue'].map((label, i) => '  ' + mark(i, marked) + ' ' + label), '', '  Enter to confirm · Esc to exit']
    : stage === 'confirm' ? ['────────────────', '  Copy this session to ${NOW}?', '',
      '  Continuing this conversation in a new account shares its history, including the files that Claude read, with that account.', '',
      ...['Continue', 'Go Back'].map((label, i) => '  ' + mark(i, marked) + ' ' + label), '', '  Enter to confirm · Esc to cancel']
      : ['⏺ 이어서 진행합니다.', '', '────────', '❯ ', '────────'];
  // 지우기와 내용을 한 번에 쓴다: 따로 쓰면 그 사이의 빈 화면을 읽어 screen-changed로 멈춘다.
  process.stdout.write('\\x1bc' + lines.join('\\n') + '\\n');
};
draw();
process.stdin.setRawMode(true);
process.stdin.on('data', chunk => {
  const text = chunk.toString('latin1');
  const name = /^\\x1b(\\[|O)B$/.test(text) ? 'Down' : /^\\x1b(\\[|O)A$/.test(text) ? 'Up' : text === '\\r' ? 'Enter' : JSON.stringify(text);
  fs.appendFileSync(log, name + '@' + stage + ':' + marked + '\\n');
  if (!${late} || name === 'Enter') return apply(name);
  const timer = setInterval(() => {
    if (!fs.existsSync(log + '.release')) return;
    clearInterval(timer);
    fs.unlinkSync(log + '.release');
    apply(name);
  }, 10);
});
const apply = name => {
  const size = stage === 'account' ? 3 : 2;
  if (stage === 'done') return;
  if (name === 'Down') marked = Math.min(size - 1, marked + 1);
  else if (name === 'Up') marked = Math.max(0, marked - 1);
  else if (name === 'Enter' && stage === 'account') {
    if (marked === 0) process.exit(1);
    if (marked === 2) { stage = 'confirm'; marked = 1; confirmAt = Date.now(); }
  } else if (name === 'Enter' && stage === 'confirm') {
    if (marked === 1) { stage = 'account'; marked = 0; }
    else if (Date.now() - confirmAt >= 500) stage = 'done';
  }
  draw();
  fs.appendFileSync(log + '.drawn', '.');
};
setInterval(() => {}, 1000);
`);
  return {log, file};
}
const readKeys = log => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);

async function world(t, role, {late = false} = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-acct-')));
  const {log, file} = writeFakeClaude(dir, {late});
  const session = `kadan-${role}`;
  assert.equal(tmux('new-session', '-d', '-x', '120', '-y', '40', '-s', session, process.execPath, file).status, 0);
  t.after(() => { tmux('kill-session', '-t', `=${session}`); });
  const panePid = tmux('display-message', '-p', '-t', `=${session}:`, '#{pane_pid}').stdout.trim();
  const startedAt = '2026-12-01T04:00:00.000Z';
  const entries = [{kind: 'start', role, session, panePid, harness: 'claude', t: startedAt}];
  const senders = createWatchSenders(() => entries, {selectedFloor: tmuxFloor, send: () => assert.fail('우편 전송 없음')});
  // 가짜 화면이 그려질 때까지 기다린다.
  let screen = '';
  for (let i = 0; i < 40 && !accountSwitchDialog(screen); i++) { await delay(100); screen = senders.accountCopy.read(role); }
  assert.ok(accountSwitchDialog(screen), '가짜 계정 창이 그려졌다');
  const records = [];
  // 느린 기계에서는 가짜 Claude가 키를 늦게 처리한다. 보낸 키만큼 다 그린 뒤에 다음 화면을 읽게 해, 이 시험은 키가 닿는지만 본다.
  let sent = 0, lastKey = null;
  const copy = {...senders.accountCopy, key: (...args) => {
    const out = senders.accountCopy.key(...args);
    sent += 1;
    lastKey = args[1];
    return out;
  }};
  const drawn = () => (fs.existsSync(`${log}.drawn`) ? fs.statSync(`${log}.drawn`).size : 0);
  // 늦은 장면: 화살표 뒤 첫 기다림(stepMs 300)에는 아직 안 옮겨진 화면을 그대로 읽게 두고, 다시 보내기 전 대기(retryMs 1200)의
  // 0.4초 시점에 놓아 준다(키를 보낸 지 약 0.7초). 시각이 아니라 순서로 정해 느린 기계에서도 같은 장면이 된다.
  const heldScreens = [];
  const sleep = async ms => {
    if (late && lastKey !== 'Enter' && drawn() < sent) {
      if (ms === 300) return delay(ms);
      if (ms === 1200) {
        await delay(400);
        heldScreens.push(senders.accountCopy.read(role).split('\n').find(line => line.includes('❯')).trim());
        fs.writeFileSync(`${log}.release`, '');
        ms -= 400;
      }
    }
    await delay(ms);
    if (drawn() >= sent) return;
    for (let i = 0; i < 100 && drawn() < sent; i++) await delay(50);
    await delay(100); // tmux가 다 그린 화면을 받아 적을 틈
  };
  const watch = new ChoiceDialogWatch({copy, home: process.env.KADAN_HOME, record: e => records.push(e), sleep});
  const observations = () => new Map([[session, {role, alive: true, pid: panePid, expectedPid: panePid, harness: 'claude',
    screen: senders.accountCopy.read(role), startedAt}]]);
  return {log, session, role, senders, watch, records, observations, panePid, heldScreens};
}

test('격리 tmux: 전용 키 길로 Down·Down·Enter·Up·Enter가 닿아 계정 창과 확인 창을 지나고 accepted를 남긴다', async t => {
  if (!hasTmux()) return t.skip('tmux 없음');
  const w = await world(t, 'qa-acct-a');
  const out = await w.watch.tick({observations: w.observations(), entries: []});
  assert.deepEqual(out.alerts, []);
  // 가짜 Claude가 실제로 받은 키와 그때의 창·❯ 위치: Exit·Change login·Go Back 줄에서는 Enter가 없다.
  assert.deepEqual(readKeys(w.log), ['Down@account:0', 'Down@account:1', 'Enter@account:2', 'Up@confirm:1', 'Enter@confirm:0']);
  assert.deepEqual(w.records.map(e => e.phase ?? `${e.result}:${e.reason}`), ['attempt', 'accepted:copy-continue']);
  assert.deepEqual([w.records[1].from, w.records[1].to, w.records[1].keys.length], [STARTED, NOW, 5]);
  assert.match(w.senders.accountCopy.read(w.role), /이어서 진행합니다/u);
  assert.equal(w.senders.accountCopy.paneLive(w.role, w.panePid), true);
  // 같은 세대에 다시 돌려도 키는 더 가지 않는다.
  await w.watch.tick({observations: w.observations(), entries: []});
  assert.equal(readKeys(w.log).length, 5);
});

test('격리 tmux: 화살표가 0.3초 넘어 늦게 먹어도 다시 보내지 않고 계정 창과 확인 창을 지나 accepted를 남긴다', async t => {
  if (!hasTmux()) return t.skip('tmux 없음');
  const w = await world(t, 'qa-acct-late', {late: true});
  const out = await w.watch.tick({observations: w.observations(), entries: []});
  // 화살표마다 한 번만 닿았고(재전송 없음) Exit·Change login·Go Back 줄에서는 Enter가 없다.
  assert.deepEqual(readKeys(w.log), ['Down@account:0', 'Down@account:1', 'Enter@account:2', 'Up@confirm:1', 'Enter@confirm:0']);
  assert.deepEqual(w.records.map(e => e.phase ?? `${e.result}:${e.reason}`), ['attempt', 'accepted:copy-continue']);
  assert.equal(w.records[1].keys.length, 5);
  assert.deepEqual(out.alerts, []);
  // 세 화살표 모두 다시 보내기 전 대기에 들어간 뒤에 먹었다(놓기 직전 ❯는 아직 앞 줄이었다).
  assert.deepEqual(w.heldScreens, ['❯ Exit Claude Code', '❯ Change login', '❯ Go Back']);
});

test('격리 tmux: 끄기 파일이 있으면 키가 하나도 가지 않고 창이 그대로 남는다', async t => {
  if (!hasTmux()) return t.skip('tmux 없음');
  const off = path.join(process.env.KADAN_HOME, ACCOUNT_COPY_OFF);
  fs.writeFileSync(off, '');
  t.after(() => fs.rmSync(off, {force: true}));
  const w = await world(t, 'qa-acct-b');
  const out = await w.watch.tick({observations: w.observations(), entries: []});
  assert.deepEqual(readKeys(w.log), []);
  assert.deepEqual(out.alerts.map(a => [a.dialog, a.copy?.reason]), [['account', 'switch-off'], ['account-user', undefined]]);
  assert.ok(accountSwitchDialog(w.senders.accountCopy.read(w.role)));
  // 감시기의 다른 전송(경보)은 이 창에 들어가지 않는다.
  assert.throws(() => w.senders.sendAlert(w.role, '[감시sh 13:00] 경보'), {code: 'KADAN_CHOICE_DIALOG'});
  assert.deepEqual(readKeys(w.log), []);
});

test('격리 tmux: 세션이 없는 수신자에게 보내면 화면 읽기 보류가 아니라 기존 "세션 없음" 실패가 난다', async t => {
  if (!hasTmux()) return t.skip('tmux 없음');
  const role = 'qa-acct-gone', session = `kadan-${role}`;
  // 띄운 적 없는(또는 이미 끝난) 세션: 화면 읽기는 실패하지만 선택 창 확인의 보류로 바꾸지 않는다.
  assert.ok(!tmuxFloor.read(session), 'tmux 바닥은 없는 세션의 화면을 빈 값으로 준다');
  const senders = createWatchSenders(() => [{kind: 'start', role, session, panePid: '4242', harness: 'claude', t: '2026-12-01T04:00:00.000Z'}],
    {selectedFloor: tmuxFloor});
  for (const call of [() => senders.sendAlert(role, '[감시sh 13:00] 경보'), () => senders.sendMailReminder(role, 'inbox 확인', '4242')]) {
    assert.throws(call, error => error.code === 'KADAN_SESSION_MISSING' && error.delivery === 'not-sent', '세션 없음으로 실패한다');
  }
});
