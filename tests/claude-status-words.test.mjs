import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {ledgerHome, appendLedger, readLedger} from '../src/ledger.mjs';
import {tmuxFloor, tmux} from '../src/floor-tmux.mjs';
import {settingsWith} from './helpers/runner-table.mjs';
import {changeDigest} from '../src/watch-roles.mjs';
import {readStatusLine, statusProgress, workingClockText, assessIdleStop, IDLE_STOP_AFTER_MS} from '../src/watch-status-line.mjs';
import {claudeLimitFooter} from '../src/claude-limit-line.mjs';
import {accountSwitchDialog, accountCopyConfirm, genericChoiceDialog} from '../src/choice-dialog.mjs';
import {readToolTimeout} from '../src/watch-tool-timeout.mjs';
import * as S from './fixtures/choice-dialog-screens.mjs';

// 말줄임표 앞 낱말이 둘 이상인 Claude 진행 줄(12-27 F12). 일하는 역할을 입력 대기로 읽어 restart·sleep이 껐다.
// 저장소의 같은 모양 표본은 tests/supervisor-health.test.mjs의 압축 줄 하나이고, 나머지는 그 모양에 낱말·시계만 바꾼 합성이다.
const RULE = '─'.repeat(40);
const box = (line, input = '❯ ') => ['⏺ 앞선 응답 한 줄', '', line, '', RULE, input, RULE, '  ? for shortcuts'].join('\n');
const PHRASES = [
  ['✢ Compacting conversation… (12s · ↓ 0 tokens)', 12, '12s'],
  ['✢ Fixing the login bug… (2m 4s · ↓ 6.7k tokens)', 124, '2m 4s'],
  ['✻ Compacting conversation… (32s)', 32, '32s'],
  ['· Fixing the login bug... (1h 2m 3s · ↓ 6.7k tokens)', 3723, '1h 2m 3s'],
  ['✶ 로그인 오류 고치는 중… (5m 12s · ↓ 1.7k tokens · thought for 1s)', 312, '5m 12s'],
  ['✽ Fixing parse() in a.mjs… (9s · esc to interrupt)', 9, '9s'],
  // 초 없이 분만 보이는 시계는 한 낱말 줄과 같이 일하는 중이되 초를 모른다.
  ['✳ Fixing the login bug… (2h 06m · ↓ 6.7k tokens)', null, '2h 06m'],
  // 시계의 나머지 조합(시 → 분 → 초 순서만).
  ['✢ Fixing the login bug… (2m)', null, '2m'],
  ['✢ Fixing the login bug… (1h · ↓ 6.7k tokens)', null, '1h'],
  ['✢ Fixing the login bug… (1h 2m)', null, '1h 2m'],
  ['✢ Fixing the login bug… (1h 2s · ↓ 6.7k tokens)', 3602, '1h 2s'],
];
// 여러 낱말 줄과 비슷하지만 일하는 표시가 아닌 줄.
const LONG = 5000;
const NOT_WORKING = {
  '끝난 턴': '✻ Cogitated for 3m 44s',
  '끝난 턴 시각': '✻ Brewed for 11s · done 1:48 AM',
  '시계 아닌 괄호': '✢ 로그인 오류를 고치는 중… (참고)',
  '시계로 시작하지만 다른 말': '✢ 로그인 오류를 고치는 중… (2m 4s 예상)',
  '괄호 뒤에 글이 이어짐': '· 시험 묶음 하나를 돌렸다… (12s) 그리고 다음으로 갔다',
  '가운뎃점 괄호 뒤에 글이 이어짐': '· 시험 묶음 하나를 돌렸다… (12s · 실패 0) 그리고 다음으로 갔다',
  '진행 줄을 옮겨 적은 글': '✢ Fixing the login bug… (2m 4s · ↓ 6.7k tokens) 같은 줄이 보이면 오탐이다',
  '닫히지 않은 괄호': '· 시험 묶음 하나를 돌렸다… (12s · 실패 0',
  '겹친 괄호': '· 시험 묶음 하나를 돌렸다… (12s · 실패 (0))',
  '시계 순서 초분': '· 작업 시간 비교… (12s 3m)',
  '시계 분 두 번': '· 거리 하나 측정… (5m 10m)',
  '시계 초 세 번': '· 거리 하나 측정… (1s 2s 3s)',
  '시계 순서 시초분': '· 거리 하나 측정… (1h 2s 3m · 끝)',
  '줄표 목록': '- 로그인 오류 항목… (12s)',
  '별표 목록': '* 로그인 오류 항목… (12s)',
  '응답 머리표': '⏺ 로그인 오류를 고치는 중… (12s)',
  '들여쓴 본문 인용': '  ✢ Fixing the login bug… (2m 4s · ↓ 6.7k tokens)',
  '꺾쇠 인용': '> ✢ Fixing the login bug… (2m 4s · ↓ 6.7k tokens)',
  '도구 출력 인용': '  ⎿  ✢ Fixing the login bug… (2m 4s · ↓ 6.7k tokens)',
  '아주 긴 문장': `✢ ${'고치는 중 '.repeat(LONG)}… (32s)`,
  '아주 긴 낱말': `✢ ${'가'.repeat(LONG)}… (32s)`,
  '121자 낱말': `✢ ${'가'.repeat(121)}… (32s)`,
  '긴 주소 별표 목록': `* https://example.invalid/${'a'.repeat(120)}… (참고)`,
};
// 네 곳이 똑같이 일하는 줄로 받는 가장 긴 한 낱말.
const LONGEST_WORD = `✢ ${'가'.repeat(120)}… (32s)`;

test('여러 낱말 진행 줄을 일하는 중과 정확한 시계로 읽는다', () => {
  for (const [line, clockSec, clock] of PHRASES) {
    const screen = box(line);
    assert.deepEqual(readStatusLine(screen), {kind: 'working', tool: 'claude', clockSec}, line);
    assert.equal(workingClockText(screen), clock, line);
    assert.deepEqual(statusProgress(screen, 1), {status: {kind: 'working', tool: 'claude', clockSec}, moving: clockSec != null}, line);
    if (clockSec != null) assert.equal(statusProgress(screen, clockSec).moving, false, `같은 시계: ${line}`);
  }
});

test('한 낱말 진행 줄은 120자까지 예전 그대로다(들여쓰기·괄호 안 모양을 더 따지지 않는다)', () => {
  for (const line of ['✢ Grooving… (32s · ↓ 1.7k tokens)', '  ✻ Working… (32s)', '⏺ Grooving… (32s · ↓ 1.7k tokens)', LONGEST_WORD]) {
    assert.deepEqual(readStatusLine(box(line)), {kind: 'working', tool: 'claude', clockSec: 32}, line);
  }
  assert.deepEqual(readStatusLine(box('✢ Grooving… (soon)')), {kind: 'working', tool: 'claude', clockSec: null});
});

test('끝난 턴·본문·인용·목록·아주 긴 줄은 일하는 중이 아니다', () => {
  for (const [name, line] of Object.entries(NOT_WORKING)) {
    assert.deepEqual(readStatusLine(box(line)), {kind: 'idle', tool: 'claude', clockSec: null}, name);
    assert.equal(workingClockText(box(line)), null, name);
  }
});

test('입력칸에 쓰던 글은 진행 줄 모양이어도 일하는 중이 아니다', () => {
  const done = '✻ Cogitated for 3m 44s · done 1:16 PM';
  for (const input of ['❯ 쓰던 글', '❯ ✢ Fixing the login bug… (32s)', '❯ 쓰던 글\n  ✢ Fixing the login bug… (32s)']) {
    assert.equal(readStatusLine(box(done, input)).kind, 'unknown', input);
  }
  // 진행 줄이 실제로 떠 있으면 입력칸에 글이 있어도 일하는 중이다(한 낱말 줄과 같다).
  assert.equal(readStatusLine(box(PHRASES[1][0], '❯ 쓰던 글')).kind, 'working');
});

test('진행 줄이 되지 못하는 긴 줄에서도 판정이 바로 끝난다', () => {
  const n = 200_000;
  const lines = [`✢${' '.repeat(n)}`, `✢ ${'a '.repeat(n)}`, `✢ ${'… '.repeat(n)}(`, `✢ ${'…('.repeat(n)}`, `✢ a b…${' '.repeat(n)}x`,
    `✢ a b… (${'1h '.repeat(n)}`, `✢ a b… (${'1'.repeat(n)}`, `✢ a b… (12s)${' '.repeat(n)}x`,
    `✢ a b… (12s ·${' '.repeat(n)}x`, `✢ a b… (12s${' '.repeat(n)}x`, `✢ a b… (12s · ${'a'.repeat(n)}`, `✢ a b… (12s · ${'('.repeat(n)}`,
    `✢ a b… (12s · ${'·'.repeat(n)}`, `✢ ${'… (12s · '.repeat(n)}`, `✢ a b… (12s · 0)${' '.repeat(n)}x`];
  const started = process.hrtime.bigint();
  for (const line of lines) assert.equal(readStatusLine(box(line)).kind, 'idle', line.slice(0, 20));
  // 제곱으로 늘면 이 길이에서 수십 초가 걸린다. 부하가 높은 기계에서도 넉넉한 값이다.
  assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 2000);
});

// 감시 순회의 멈춤 판정: 같은 화면을 1분 간격으로 6번 본다.
const idleAlerts = screen => {
  const observe = new Map([['kadan-worker', {role: 'worker', session: 'kadan-worker', alive: true, screen,
    digest: changeDigest(screen), doneMarker: null}]]);
  let states = new Map();
  const alerts = [];
  for (let minute = 0; minute <= IDLE_STOP_AFTER_MS / 60_000 + 1; minute++) {
    const result = assessIdleStop(states, observe, {elapsedMs: 60_000, intervalMs: 60_000, entries: [],
      tasks: [{role: 'worker', taskId: 'card-1', t: '2026-12-27T00:00:00.000Z'}]});
    states = result.states;
    alerts.push(...result.alerts);
  }
  return alerts;
};
test('감시: 여러 낱말 진행 줄은 4분이 지나도 멈춤을 내지 않고, 끝난 턴은 지금처럼 낸다', () => {
  for (const [line] of PHRASES) assert.deepEqual(idleAlerts(box(line)), [], line);
  assert.equal(idleAlerts(box(NOT_WORKING['끝난 턴']))[0]?.kind, '멈춤');
  assert.equal(idleAlerts(box(NOT_WORKING['시계 아닌 괄호']))[0]?.kind, '멈춤');
});

// ---- 같은 진행 줄을 읽는 다른 세 곳 ----
test('한도 바닥글: 입력칸 위가 여러 낱말 진행 줄이면 한도가 아니고, 비슷한 본문이면 지금처럼 한도다', () => {
  const limited = line => [line, '', RULE, '❯ ', RULE, '  ⚠ Usage limit reached · limit resets 3:10pm',
    '  Continuing automatically at 3:10pm · Esc to cancel'].join('\n');
  for (const line of [...PHRASES.map(([text]) => text), LONGEST_WORD]) assert.equal(claudeLimitFooter(limited(line)), null, line);
  for (const [name, line] of Object.entries(NOT_WORKING)) {
    assert.equal(claudeLimitFooter(limited(line)), '⚠ Usage limit reached · limit resets 3:10pm', name);
  }
});

// 선택 창 세 판정이 진행 줄이 아니라 다른 이유로 거절하는 줄: 응답·도구 머리표(TRANSCRIPT_HEAD)와 두 번째 선택 표시(`>`).
const OTHER_REFUSAL = new Set(['응답 머리표', '도구 출력 인용', '꺾쇠 인용']);
const DIALOGS = {
  '일반 선택 창': [genericChoiceDialog, line =>
    [RULE, '  Select model', line, '  ❯ 1. Default', '    2. Fable', '', '  Enter to confirm · Esc to exit'].join('\n')],
  '계정 창': [accountSwitchDialog, line => S.accountDialog({nowLine: `  Logged in as  ${S.NOW}\n${line}`})],
  '복사 확인 창': [accountCopyConfirm, line => S.copyConfirm().replace('with that account.', () => `with that account.\n${line}`)],
};
for (const [kind, [read, dialog]] of Object.entries(DIALOGS)) {
  test(`${kind}: 창 안에 여러 낱말 진행 줄이 있으면 창이 아니고, 비슷한 설명 줄이면 지금처럼 창이다`, () => {
    for (const line of [...PHRASES.map(([text]) => text), LONGEST_WORD]) assert.equal(read(dialog(line)), null, line);
    for (const [name, line] of Object.entries(NOT_WORKING)) {
      if (!OTHER_REFUSAL.has(name)) assert.ok(read(dialog(line)), name);
    }
  });
}

test('도구 줄 timeout: 여러 낱말 진행 줄 위의 도구 줄을 읽고, 비슷한 본문 위면 읽지 않는다', () => {
  const tool = line => ['⏺ Bash(sleep 100)', '  ⎿  Running… (7s · timeout 4m)', '', line, '', RULE, '❯ ', RULE, '  ? for shortcuts'].join('\n');
  for (const line of [...PHRASES.map(([text]) => text), LONGEST_WORD]) assert.equal(readToolTimeout(tool(line))?.timeoutMs, 240_000, line);
  for (const [name, line] of Object.entries(NOT_WORKING)) {
    assert.equal(readToolTimeout(tool(line)), null, name);
  }
});

// ---- 실제 CLI + 격리 tmux + 가짜 claude ----
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const ID = '0197aaaa-1111-4222-8333-444455556666';
const skip = spawnSync('tmux', ['-V']).status !== 0;
const wait = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function fakeClaude(t, name, line) {
  const home = ledgerHome();
  const prior = {KADAN_SOCKET: process.env.KADAN_SOCKET, TMUX_TMPDIR: process.env.TMUX_TMPDIR};
  const work = fs.mkdtempSync('/tmp/kw-'); // 소켓 경로가 길면 tmux가 거절한다. 역할의 작업 폴더로도 쓴다(홈 밖이어야 한다).
  process.env.KADAN_SOCKET = `w${process.pid}${name}`;
  process.env.TMUX_TMPDIR = work;
  t.after(() => {
    tmux(['kill-server']); // tmux()는 위 격리 소켓(-L KADAN_SOCKET)에만 건다.
    fs.rmSync(work, {recursive: true, force: true});
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const dir = path.join(home, name), saved = path.join(dir, `chat-${ID}.jsonl`), fake = path.join(dir, 'claude');
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(saved, '{}');
  // 대화 파일을 연 채 화면을 그리고, 창이 사라지면 스스로 끝난다.
  fs.writeFileSync(fake, `#!${process.execPath}
const fs=require('fs');fs.openSync(${JSON.stringify(saved)},'r');
process.stdout.write(${JSON.stringify(box(line).replaceAll('\n', '\r\n'))});
const pp=process.ppid;setInterval(()=>{try{process.kill(pp,0)}catch{process.exit(0)}},200);`, {mode: 0o700});
  fs.writeFileSync(path.join(home, 'runner-settings.json'), JSON.stringify(settingsWith({claude: {
    spawn: `${fake} --model {model} --effort {effort}`, resume: `${fake} --model {model} --effort {effort} --resume {conversation}`,
    models: [{model: 'test-model', efforts: ['low']}],
    conversation: {kind: 'open-file', pattern: '/chat-([0-9a-f-]{36})\\.jsonl$'}}})));
  const role = `${name}case`, session = `kadan-${role}`, cmd = `${fake} --model test-model --effort low`;
  const created = tmuxFloor.create({session, role, cwd: work, cmd});
  appendLedger({kind: 'start', floor: 'tmux', role, session, cwd: work, cmd, roleProfile: 'worker', by: 'test', ...created});
  for (let i = 0; i < 400 && !tmuxFloor.read(session).includes('? for shortcuts'); i++) wait(50);
  assert.match(tmuxFloor.read(session), /\? for shortcuts/, '가짜 claude가 화면을 그렸다');
  const kadan = command => spawnSync(process.execPath, [cli, command, role], {encoding: 'utf8',
    env: {...process.env, KADAN_WINDOW: 'none', KADAN_FLOOR: 'tmux', KADAN_ROLE: ''}});
  const stops = () => readLedger().filter(e => e.session === session && e.kind === 'stop').length;
  return {session, created, kadan, stops};
}

for (const [command, refused] of [['restart', /working: 응답 생성 중/], ['sleep', /거절\(busy\)/]]) {
  test(`실제 CLI: kadan ${command}은 여러 낱말 진행 줄의 역할을 --force 없이 끄지 않는다`, {skip}, t => {
    const {session, created, kadan, stops} = fakeClaude(t, command, '✢ Fixing the login bug… (2m 4s · ↓ 6.7k tokens)');
    const result = kadan(command);
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, refused);
    assert.equal(tmuxFloor.alive(session), true);
    assert.equal(String(tmuxFloor.pid(session)), String(created.panePid));
    assert.equal(stops(), 0);
  });
  test(`실제 CLI: kadan ${command}은 끝난 턴 화면의 역할은 지금처럼 끈다`, {skip}, t => {
    const {kadan, stops} = fakeClaude(t, `${command}done`, '✻ Cogitated for 3m 44s · done 1:16 PM');
    const result = kadan(command);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(stops(), 1);
  });
}
