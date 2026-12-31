import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {cmdSend, cmdMail, cmdDispatch} from '../src/commands/send.mjs';
import {cmdAutostart} from '../src/commands/quickstart.mjs';
import {cmdStopHook} from '../src/commands/stop-hook.mjs';
import {cmdSecrets} from '../src/commands/secrets.mjs';
import {cmdNotify} from '../src/commands/notify.mjs';
import {cmdDiscord} from '../src/commands/discord.mjs';
import {recoveryCommand} from '../src/recovery.mjs';
import {RECOVERY, home, mac, runWith, state, tmux, userHome, withHelp} from './helpers/help-only-rig.mjs';

// help-only.test.mjs의 짝이다. 한 파일이면 부하가 높을 때 파일 제한 시간에 가까워 둘로 나눴다(KDN-TODO-1137).
// 나누기 전처럼 세션이 하나 떠 있는 채로 본다: 새면 세션이 늘어나는 것도, 있던 세션이 사라지는 것도 드러난다.
test.before(() => assert.equal(tmux(['new-session', '-d', '-s', 'kadan-h-실행', 'sleep 600']).status, 0));

// ---------- 쓰기 검사(assertWritable)를 지나는 명령(TODO-1075) ----------
// help-only.test.mjs의 홈에는 저장소가 이미 있어 "새로 만들었다"가 드러나지 않는다. 여기서는 부를 때마다 아직 없는 홈을 준다.
const AUTOPILOT_WRITES = [['autopilot', 'on', '시험'], ['autopilot', 'off'], ['autopilot', 'deliver'],
  ['autopilot', 'repo', 'h-저장소', 'on'], ['autopilot', 'wingman', 'h-감독'], ['autopilot', 'wingman', '--clear']];
const FRESH_CASES = [
  {args: ['mail'], usage: /^사용법: kadan mail <역할> /},
  {args: ['mail', '비서', '도움말 시험 본문', '--expect-reply'], usage: /^사용법: kadan mail <역할> /},
  {args: ['dispatch'], usage: /^사용법: kadan dispatch <역할> /},
  {args: ['dispatch', 'h-작업자', '--task', 'card-h', '지시'], usage: /^사용법: kadan dispatch <역할> /},
  {args: ['init', '--runner', 'codex'], usage: /^사용법: kadan init /},
  {args: ['up', '--hidden'], usage: /^사용법: kadan up /},
  {args: ['up', '--auto'], usage: /^사용법: kadan up /},
  {args: ['card'], usage: /^"kadan card list \| show /},
  {args: ['card', 'create', 'r/c'], usage: /^"kadan card list \| show /},
  {args: ['decision'], usage: /^"kadan decision request /},
  {args: ['decision', 'request', 'r/c'], usage: /^"kadan decision request /},
  {args: ['swap'], usage: /\nkadan swap <선임> /},
  {args: ['swap', 'accept', 'x'], usage: /\nkadan swap <선임> /},
  {args: ['handover', 'h-선임', '--to', 'h-후임', '--at-boundary'], usage: /\nkadan swap <선임> /},
  {args: ['refresh', 'accept', 'x'], usage: /\nkadan swap <선임> /},
  {args: ['claude', 'refresh', '--yes'], usage: /^사용법: kadan claude refresh /},
  {args: ['watch-report'], usage: /^"kadan watch-report /},
  {args: ['watch-report', 'h-호출', '--verdict', '모름', '--reason', '시험'], usage: /^"kadan watch-report /},
  ...AUTOPILOT_WRITES.map(args => ({args, usage: /kadan autopilot on /})),
];
let freshCount = 0;
for (const {args, usage} of FRESH_CASES) {
  test(`새 홈에서 kadan ${args.join(' ')} --help·-h는 저장소를 만들지 않고, 쓰기 제한 중에도 사용법을 낸다`, () => {
    const [command, ...rest] = args;
    for (const argv of withHelp(rest)) {
      const label = `kadan ${command} ${argv.join(' ')}`;
      const fresh = path.join(home, `fresh-${++freshCount}`);
      const check = result => {
        assert.deepEqual([result.status, result.stderr], [0, ''], label);
        assert.match(result.stdout, usage, label);
      };
      const sessions = state().sessions;
      check(runWith([command, ...argv], {KADAN_HOME: fresh, HOME: userHome}));
      assert.equal(fs.existsSync(fresh), false, `${label}: 홈을 만들었다`);
      assert.equal(state().sessions, sessions, `${label}: 세션이 바뀌었다`);
      // 저장 전환 중(쓰기 제한) 표시가 있는 홈: 전에는 사용법 대신 거절됐다.
      fs.mkdirSync(fresh);
      fs.writeFileSync(path.join(fresh, 'storage-paused.json'), '{}');
      check(runWith([command, ...argv], {KADAN_HOME: fresh, HOME: userHome}));
      assert.deepEqual(fs.readdirSync(fresh), ['storage-paused.json'], label);
    }
  });
}

// 값 없이 쓰는 옵션 바로 뒤의 -h. 공용 해석기가 모르는 옵션은 뒤 낱말을 값으로 삼켜, --help와 달리 명령이 실행되거나 거절됐다.
const SWITCH_CASES = [
  {args: ['runners', 'set', 'worker-hard', '--clear'], usage: /kadan runners show/},
  {args: ['runners', 'model', 'claude', 'm', '--remove'], usage: /kadan runners show/},
  {args: ['runners', 'import', '/없음', '--replace'], usage: /kadan runners show/},
  {args: ['runners', 'migrate', '--undo'], usage: /kadan runners show/},
  {args: ['runners', 'migrate', '--dry-run'], usage: /kadan runners show/},
  {args: ['runners', 'report', '--json'], usage: /kadan runners show/},
  {args: ['autopilot', 'wingman', '--clear'], usage: /kadan autopilot on /},
  {args: ['swap', 'h-선임', '--to', 'h-후임', '--existing'], usage: /\nkadan swap <선임> /},
  {args: ['swap', 'finish', 'x', '--activation-confirmed'], usage: /\nkadan swap <선임> /},
  {args: ['swap', 'abort', 'x', '--source-gone'], usage: /\nkadan swap <선임> /},
  {args: ['refresh', 'finish', 'x', '--activation-confirmed'], usage: /\nkadan swap <선임> /},
  {args: ['refresh', 'abort', 'x', '--source-gone'], usage: /\nkadan swap <선임> /},
  {args: ['claude', 'refresh', '--nudge'], usage: /^사용법: kadan claude refresh /},
  {args: ['claude', 'refresh', '--switch'], usage: /^사용법: kadan claude refresh /},
  {args: ['slot', 'acquire', '/없음', '--no-wait'], usage: /kadan slot acquire /},
  {args: ['slot', 'acquire', '/없음', '--temporary'], usage: /kadan slot acquire /},
  {args: ['init', '--no-skills'], usage: /^사용법: kadan init /},
  {args: ['agy', 'accounts', '--close-seniors'], usage: /kadan agy accounts/},
  {args: ['doctor', '--json'], usage: /kadan doctor/},
  {args: ['recovery', 'inspect', '--batch'], usage: RECOVERY},
  {args: ['discord', 'watch', '--to-mail'], usage: /^사용법: kadan discord watch /},
  {args: ['start', 'h-역할', '--hidden'], usage: /^사용법: kadan start /},
  {args: ['memory', '--json'], usage: /kadan memory/},
  {args: ['sleep', '--list'], usage: /kadan sleep /},
  {args: ['work', 'complete', 'r/w', '--keep-roles'], usage: /kadan work create /},
];
for (const {args, usage} of SWITCH_CASES) {
  test(`값 없는 옵션 바로 뒤의 -h도 도움말이다: kadan ${args.join(' ')} -h`, () => {
    const fresh = path.join(home, `fresh-${++freshCount}`);
    const [short, long] = ['-h', '--help'].map(help => runWith([...args, help], {KADAN_HOME: fresh, HOME: userHome}));
    assert.deepEqual([short.status, short.stderr], [0, '']);
    assert.match(short.stdout, usage);
    assert.equal(short.stdout, long.stdout);
    assert.equal(fs.existsSync(fresh), false, '홈을 만들었다');
  });
}

test('--clear가 값을 받는 autopilot repo에서는 바로 뒤의 -h가 전처럼 값이고, 값 없는 옵션 뒤의 다른 낱말은 전처럼 거절된다', () => {
  const fresh = {KADAN_HOME: path.join(home, `fresh-${++freshCount}`), HOME: userHome};
  const repo = runWith(['autopilot', 'repo', 'h-저장소', '--clear', '-h'], fresh);
  assert.notEqual(repo.status, 0);
  assert.equal(repo.stdout, '');
  assert.match(runWith(['runners', 'set', 'worker-hard', '--clear', '값'], fresh).stderr, /--clear는 값 없이 쓴다/);
  assert.match(runWith(['claude', 'refresh', '--nudge', '값'], fresh).stderr, /--nudge는 값 없이 쓴다/);
});

test('--help가 없으면 같은 명령은 전처럼 쓰기 검사를 지난다', () => {
  const paused = path.join(home, 'paused');
  fs.mkdirSync(paused);
  fs.writeFileSync(path.join(paused, 'storage-paused.json'), '{}');
  for (const args of [['mail', '비서', '본문'], ['mail', '비서', '--', '--help'], ['mail', '비서', '--', '-h'], ['dispatch', 'h-작업자', '--task', 'c', '지시'],
    ['init'], ['up'], ['card', 'create', 'r/c'], ['decision', 'request', 'r/c'], ['swap', 'accept', 'x'], ['refresh', 'accept', 'x'],
    ['claude', 'refresh', '--yes'], ['watch-report', 'h-호출', '--verdict', '모름', '--reason', '시험'], ...AUTOPILOT_WRITES]) {
    const result = runWith(args, {KADAN_HOME: paused, HOME: userHome});
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, /저장 전환 중: 쓰기와 외부 실행이 중지되었습니다/, args.join(' '));
  }
  // 읽기 하위 명령은 새 홈에서도 전처럼 저장소를 만들지 않고 읽는다.
  const fresh = path.join(home, 'fresh-read');
  for (const args of [['card', 'list'], ['decision', 'list'], ['work', 'list']]) {
    assert.equal(runWith(args, {KADAN_HOME: fresh}).status, 0, args.join(' '));
    assert.equal(fs.existsSync(path.join(fresh, 'kadan.sqlite')), false, args.join(' '));
  }
});

test('Autopilot이 켜진 역할 세션에서 막는 autopilot 쓰기는 --help나 -h를 붙여도 전처럼 거절된다', () => {
  const on = path.join(home, 'autopilot-on');
  fs.mkdirSync(on);
  appendLedger({kind: 'autopilot', phase: 'on', by: '사람', text: '시험', viaChat: false, to: [], delivered: [],
    until: new Date(Date.now() + 3_600_000).toISOString(), t: new Date().toISOString()}, on);
  for (const args of [['on', '시험', '--level', 'full'], ['repo', 'h-저장소', 'on'], ['wingman', 'h-감독'], ['wingman', '--clear']]) {
    for (const argv of [args, [...args, '--help'], [...args, '-h']]) {
      const result = runWith(['autopilot', ...argv], {KADAN_HOME: on, KADAN_ROLE: 'h-감독'});
      assert.deepEqual([result.status, result.stdout], [2, ''], argv.join(' '));
      assert.match(result.stderr, /Autopilot이 켜져 있어/, argv.join(' '));
    }
  }
  assert.equal(readLedger(on).length, 1);
});

// ---------- CLI 밖에서 함수를 직접 부를 때(TODO-1073) ----------
// process.exit·출력을 가로채고 HOME을 격리 홈 안으로 바꾼 채 부른다. 돌려주는 값은 출력 줄과 종료 코드다.
async function direct(work) {
  const keep = {exit: process.exit, log: console.log, error: console.error, HOME: process.env.HOME, exitCode: process.exitCode};
  const lines = [];
  let exit = null;
  process.exit = code => { throw Object.assign(new Error('종료'), {exit: code}); };
  console.log = console.error = line => lines.push(line);
  process.env.HOME = userHome;
  try { await work(); } catch (error) {
    if (error.exit === undefined) throw error;
    exit = error.exit;
  } finally {
    Object.assign(process, {exit: keep.exit, exitCode: keep.exitCode});
    Object.assign(console, {log: keep.log, error: keep.error});
    process.env.HOME = keep.HOME;
  }
  return {lines, exit};
}

test('명령 함수를 flags 없이 직접 불러도 TypeError가 아니라 평소 거절·사용법으로 끝난다', async () => {
  const before = state();
  const none = {KADAN_SECRET_DISCORD_FILE: path.join(home, '없음.env'), KADAN_SECRET_DISCORD_BOT_FILE: path.join(home, '없음.env')};
  for (const [name, call, expected] of [
    ['cmdAutostart', () => cmdAutostart([]), mac ? /^오류: 사용법: kadan autostart / : /macOS/],
    ['cmdStopHook', () => cmdStopHook([]), /^오류: 사용법: kadan stop-hook /],
    ['cmdSecrets', () => cmdSecrets([]), /^오류: 사용법: kadan secrets /],
    ['cmdNotify', () => cmdNotify([]), /^오류: 사용법: kadan notify /],
    ['cmdDiscord', () => cmdDiscord([], undefined, {env: none}), /^오류: /],
    ['recoveryCommand', () => recoveryCommand([]), /recovery inspect\|restore\|report가 필요합니다/],
    ['cmdSend', () => cmdSend([]), /^오류: 사용법: kadan send /],
    ['cmdMail', () => cmdMail([]), /^오류: 사용법: kadan mail /],
    ['cmdDispatch', () => cmdDispatch([]), /^오류: 사용법: kadan dispatch /],
  ]) {
    const {lines} = await direct(call);
    assert.equal(lines.length, 1, name);
    assert.match(lines[0], expected, name);
  }
  assert.deepEqual(state(), before);
});

test('cmdSend·cmdMail·cmdDispatch를 {help: true}로 직접 불러도 우편을 저장하지 않고 사용법만 낸다', async () => {
  const before = state();
  for (const [name, fn] of [['send', cmdSend], ['mail', cmdMail], ['dispatch', cmdDispatch]]) {
    for (const argv of [['비서', '도움말 시험 본문'], []]) {
      const {lines, exit} = await direct(() => fn(argv, {help: true}));
      assert.deepEqual(state(), before, `${name}: 우편이 저장됐다`);
      assert.equal(exit, null, name);
      assert.equal(lines.length, 1, name);
      assert.match(lines[0], new RegExp(`^사용법: kadan ${name} <역할> `), name);
    }
  }
});
