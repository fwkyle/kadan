// 비서 1차 응급처치(kadan/work-secretary-first-aid, 2026-12-07 kyle 승인): 사건당 1회 재개와 허용·금지 문서 일치.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runNudge } from '../src/claude-nudge.mjs';
import { guardedSend } from '../src/cli-guarded-send.mjs';
import { appendLedger, readLedger } from '../src/ledger.mjs';
import { isSecretaryCaller, priorResumeRefusal } from '../src/secretary-nudge.mjs';
import { SECRETARY_COPY_NOTE } from '../src/secretary-copy.mjs';

const SESSION = 'kadan-aid-test';
const STOPPED = '⏺ Automatic continue stopped · your login changed or ended · send a prompt to continue\n\n' +
  '────────────\n❯ \n────────────';
const LIMIT = "You've hit your weekly limit · resets Oct 28 at 11pm (Asia/Seoul)\n\n❯ ";
const LIMIT_MENU = "You've hit your weekly limit · resets Oct 28 at 11pm (Asia/Seoul)\n\nWhat do you want to do?\n" +
  '❯ 1. Stop and wait for limit to reset\n' +
  '  2. Wait here, then continue automatically at Oct 28, 11pm\n\nEsc to cancel';
const API_ERROR = '⏺ API Error: Connection error.\n\n✻ Cooked for 12s\n\n────────────\n❯ \n────────────';
const MINUTE = 60_000;
const NOW = Date.parse('2026-12-07T10:00:00Z');
const at = minutesAgo => new Date(NOW - minutesAgo * MINUTE).toISOString();

const start = (extra = {}) => ({ kind: 'start', session: SESSION, role: 'aid-test', panePid: '101',
  cmd: 'claude --model claude-haiku-5-5', roleProfile: 'conductor', t: at(600), ...extra });
const watched = (minutesAgo, extra = {}) => ({ kind: 'auto-continue-resume', by: 'watch', role: 'aid-test',
  session: SESSION, pid: '101', startedAt: null, fingerprint: 'f', at: NOW - minutesAgo * MINUTE,
  phase: 'attempt', ...extra });
const nudged = (minutesAgo, extra = {}) => ({ kind: 'send', session: SESSION, role: 'aid-test', nudge: true,
  by: 'fixture-super', t: at(minutesAgo), ...extra });

function world(entries, screen = STOPPED) {
  const keys = [], sends = [];
  let current = screen;
  const floor = { name: 'tmux', list: () => [{ session: SESSION, alive: true }],
    alive: () => true, pid: () => '101', read: () => current,
    send: (session, message) => { sends.push({ session, message }); current = '❯ ';
      return { keyDelivery: 'sent', inputAcceptance: 'unconfirmed' }; } };
  const args = { entriesOf: () => entries, floor, self: 'fixture-sec', pendingCards: () => [],
    intervalSec: 0, sleep: () => {}, now: () => NOW, refuse: priorResumeRefusal,
    pressKey: (session, key, options) => { options.beforeKey(); keys.push(key); current = LIMIT; },
    send: ({ escaped, ...options }) => guardedSend({ ...options, raw: true,
      readEntries: () => entries, saveBody: () => {},
      record: entry => entries.push({ ...entry, nudge: true, t: at(0) }) }) };
  return { args, keys, sends };
}

test('비서 호출자는 이름 비서 또는 secretary 프로필이고, 사람 셸과 다른 역할은 아니다', () => {
  const entries = [{ kind: 'start', role: 'fixture-sec', session: 'kadan-fixture-sec', roleProfile: 'secretary' },
    start()];
  assert.equal(isSecretaryCaller(entries, '비서'), true);
  assert.equal(isSecretaryCaller(entries, 'fixture-sec'), true);
  for (const role of ['aid-test', 'unknown', '', undefined]) assert.equal(isSecretaryCaller(entries, role), false);
});

test('이번 사건에 감시기 자동 재개나 앞선 깨움이 있으면 키·우편 없이 건너뛴다', () => {
  for (const [record, source] of [[watched(1), '감시기 자동 재개'], [watched(59), '감시기 자동 재개'],
    [nudged(5), '앞선 깨움'], [nudged(5, { by: 'fixture-sec' }), '앞선 깨움'], [nudged(0, { t: undefined }), '앞선 깨움']]) {
    for (const screen of [STOPPED, LIMIT_MENU]) {
      const w = world([start(), record], screen);
      const [result] = runNudge(w.args);
      assert.equal(result.outcome, 'skipped', JSON.stringify(record));
      assert.match(result.reason, new RegExp(`이미 재개 기록 있음\\(${source}`, 'u'));
      assert.match(result.reason, /kyle에게 보고/u);
      assert.equal(w.keys.length + w.sends.length, 0);
    }
  }
});

test('기록 없음·60분 지남·이전 세대·다른 세션·건너뜀 줄·일반 우편은 막지 않는다', () => {
  const other = { session: 'kadan-other' };
  for (const entries of [[start()], [start(), watched(60)], [start(), nudged(61)],
    [watched(1), nudged(1), start({ panePid: '101' })], [start(), watched(1, { pid: '99' })],
    [start(), watched(1, other), nudged(1, other)],
    [start(), watched(1, { phase: undefined, result: 'skipped', reason: 'switch-off' })],
    [start(), nudged(1, { nudge: undefined })]]) {
    const w = world(entries);
    assert.equal(runNudge(w.args)[0].outcome, 'nudged', JSON.stringify(entries));
    assert.equal(w.sends.length, 1);
  }
});

test('실제 send 영수증이 남으면 같은 세션의 두 번째 비서 깨움은 거절한다', () => {
  const entries = [start()];
  const first = world(entries);
  assert.equal(runNudge(first.args)[0].outcome, 'nudged');
  const second = world(entries);
  assert.match(runNudge(second.args)[0].reason, /앞선 깨움, 0분 전/u);
  assert.equal(second.sends.length, 0);
});

test('비서가 아닌 호출(거절 인자 없음)은 재개 기록이 있어도 지금처럼 보낸다', () => {
  const w = world([start(), watched(1), nudged(1)]);
  assert.equal(runNudge({ ...w.args, refuse: null })[0].outcome, 'nudged');
  assert.equal(w.sends.length, 1);
});

test('대상 화면: 자동 계속 멈춤·한도 문구·한도 메뉴는 대상, API 연결 오류 뒤 빈 입력창은 대상이 아니다', () => {
  for (const screen of [STOPPED, LIMIT, LIMIT_MENU]) {
    const w = world([start()], screen);
    assert.equal(runNudge(w.args)[0].outcome, 'nudged', screen);
    assert.equal(w.sends.length, 1);
  }
  const w = world([start()], API_ERROR);
  const [result] = runNudge(w.args);
  assert.deepEqual([result.outcome, result.reason], ['skipped', '해당 없음']);
  assert.equal(w.keys.length + w.sends.length, 0);
});

// 실제 CLI 왕복(가짜 tmux): 호출자 판정 → 실제 원장 영수증 → 두 번째 호출 거절까지.
test('격리 CLI: 비서의 깨움은 1회뿐이고 비서 아닌 역할은 그대로다', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'secretary-nudge-'));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  const screenFile = path.join(home, 'screen');
  fs.writeFileSync(path.join(bin, 'tmux'), `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const home = process.env.KADAN_HOME;
const args = process.argv.slice(2);
const commands = ['list-sessions', 'has-session', 'display-message', 'list-clients',
  'show-options', 'capture-pane', 'load-buffer', 'paste-buffer', 'send-keys'];
const command = args[args.findIndex(value => commands.includes(value))];
if (!command) process.exit(9);
if (command === 'list-sessions') process.stdout.write('${SESSION}\\t0\\t1\\t101\\n');
if (command === 'display-message') {
  const field = args.at(-1);
  process.stdout.write(field === '#{pane_pid}' ? '101' : field === '#{pane_pid}|#{pane_dead}' ? '101|0' : '0');
}
if (command === 'capture-pane') process.stdout.write(fs.readFileSync(path.join(home, 'screen'), 'utf8'));
if (command === 'send-keys') fs.writeFileSync(path.join(home, 'screen'), '❯ ');
`, { mode: 0o755 });
  appendLedger(start({ t: undefined }), home);
  appendLedger({ kind: 'start', session: 'kadan-fixture-sec', role: 'fixture-sec', panePid: '5',
    cmd: 'agy', roleProfile: 'secretary' }, home);
  const cli = new URL('../src/cli.mjs', import.meta.url).pathname;
  const call = role => {
    fs.writeFileSync(screenFile, STOPPED);
    const run = spawnSync(process.execPath, [cli, 'claude', 'refresh', '--nudge', '--role', 'aid-test',
      '--interval', '0', '--json'], { encoding: 'utf8', timeout: 15000,
      env: { ...process.env, KADAN_HOME: home, KADAN_ROLE: role,
        PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout).results[0];
  };
  const sends = () => readLedger(home).filter(entry => entry.kind === 'send' && entry.nudge === true);
  assert.equal(call('fixture-sec').outcome, 'nudged');
  const again = call('fixture-sec');
  assert.equal(again.outcome, 'skipped');
  assert.match(again.reason, /앞선 깨움/u);
  assert.equal(sends().length, 1);
  assert.equal(call('fixture-super').outcome, 'nudged');
  assert.equal(sends().length, 2);
});

test('사본 안내 문구: 진단·요약 + 사건당 1회 응급처치만, 그 밖의 복구·발령은 하지 않는다', () => {
  for (const text of ['한 줄로 요약', '응급처치', '사건당 1회', '`KADAN_ROLE=비서 kadan claude refresh --nudge --role <역할>`',
    '그 밖의 복구·발령은 하지 마세요']) assert.ok(SECRETARY_COPY_NOTE.includes(text), text);
  assert.ok(!SECRETARY_COPY_NOTE.includes('깨우거나 고치지'));
});

test('금지 목록: 원본(secretary-details)과 지침 본문·요약이 같은 항목을 적는다', () => {
  const read = file => fs.readFileSync(new URL(`../skills/kadan-conductor/references/role-templates/${file}`,
    import.meta.url), 'utf8');
  const source = read('reference/secretary-details.md').split('### 하지 않는 것 (원본)')[1] ?? '';
  const items = source.split('\n').filter(line => line.startsWith('- ')).map(line => line.slice(2));
  assert.deepEqual(items, ['작업자·검수자 발령', '업무 결정·`work complete`', '`kadan stop`·`restart --force`',
    '코드 수정', '계정 전환·한도 조작']);
  for (const file of ['secretary.md', 'secretary-summary.md']) {
    const body = read(file);
    assert.ok(body.includes(items.join(', ')), `${file}의 금지 목록이 원본과 다름`);
  }
});

// 호출자 판정은 KADAN_ROLE로 한다. 비서가 베껴 치는 명령에 그 값이 빠지면 사건당 1회 거절이 걸리지 않는다.
test('비서 지침의 깨움 명령은 모두 KADAN_ROLE=비서를 붙여 적는다', () => {
  for (const file of ['secretary.md', 'secretary-summary.md', 'reference/secretary-details.md']) {
    const body = fs.readFileSync(new URL(`../skills/kadan-conductor/references/role-templates/${file}`,
      import.meta.url), 'utf8');
    const commands = body.match(/`[^`\n]*kadan claude refresh --nudge --role[^`\n]*`/gu) ?? [];
    assert.ok(commands.length > 0, file);
    for (const command of commands) assert.ok(command.startsWith('`KADAN_ROLE=비서 '), `${file}: ${command}`);
  }
});
