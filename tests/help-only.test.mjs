import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {parseFlags} from '../src/cli-basics.mjs';
import {readLedger, readMailBody} from '../src/ledger.mjs';
import {CONDUCTOR_USAGE} from '../src/commands/conductor.mjs';
import {limitCommand} from '../src/heavy-limit.mjs';
import {
  RECOVERY, assertHelpOnly, cli, dispatched, env, home, mac, run, runWith, state, tmux, userHome, withHelp,
} from './helpers/help-only-rig.mjs';

// `-h`는 `--help`와 똑같은 도움말이다(TODO-1074). `--` 뒤와 옵션 값 자리의 `-h`는 전처럼 글자 그대로 읽는다.
// start·done·plan·wait에 --help를 붙이면 사용법만 보이고 아무것도 하지 않는다(12-27 F06: 역할이 실제로 뜨고 완료가 확정됐다).
// 쓰기 검사를 지나는 명령·함수를 직접 부르는 시험은 help-only-writes.test.mjs에 있다.

// 대상 없이 치면 나오는 사용법(표준 오류, 앞에 '오류: ')과 종료 코드. --help는 같은 글을 표준 출력에 낸다.
const USAGE_EXIT = {start: 1, done: 2, plan: 2, wait: 1};
const HELP_CASES = {
  start: [['h-역할', '--hidden', '--cmd', 'sleep 20', '--reason', '시험'], ['h-역할'], []],
  done: [['h-작업자', 'card-h', 'ok'], ['h-작업자', 'card-h', 'failed'], ['h-작업자', 'card-h', '--from-screen', '--wait', '1'], []],
  plan: [['h판', 'card-p:제목'], ['h판', '--about', '설명', 'card-p'], []],
  wait: [['h-작업자'], ['h-작업자', '--timeout', '1', '--quiet', '1', '--interval', '1'], []],
};

for (const [command, cases] of Object.entries(HELP_CASES)) {
  test(`kadan ${command} --help·-h는 인자가 있어도 사용법만 표준 출력에 내고 원장·카드·세션을 바꾸지 않는다`, () => {
    // 발령 기록이 있어, --help가 새면 done이 실제로 확정되는 상태다.
    dispatched('h-작업자', 'card-h');
    const bare = run([command]);
    assert.equal(bare.status, USAGE_EXIT[command]);
    assert.equal(bare.stdout, '');
    assert.match(bare.stderr, new RegExp(`^오류: 사용법: kadan ${command} `));
    const usage = bare.stderr.replace('오류: ', '');
    const before = state();
    for (const args of cases) {
      for (const argv of withHelp(args)) {
        const result = run([command, ...argv]);
        const label = `kadan ${command} ${argv.join(' ')}`;
        assert.deepEqual(state(), before, `${label}: 원장·카드·세션이 바뀌었다`);
        assert.equal(result.status, 0, `${label}: ${result.stderr}`);
        assert.equal(result.stdout, usage, label);
        assert.equal(result.stderr, '', label);
      }
    }
  });
}

test('`--` 뒤의 --help·-h는 start·done·plan·wait에서도 stop·restart·wake·sleep처럼 도움말로 보지 않는다', () => {
  // start는 기록 폴더 안에서 거절되므로 세션을 띄우지 않고 "명령 본문까지 갔다"를 확인할 수 있다.
  const inside = path.join(home, 'inside');
  fs.mkdirSync(inside, {recursive: true});
  for (const command of ['stop', 'restart', 'wake', 'sleep', 'start', 'done', 'plan', 'wait']) {
    for (const args of [['h-없음', '--', '-h'], ['h-없음', '--', '--help']]) {
      const result = run([command, ...args], inside);
      assert.doesNotMatch(result.stdout, /사용법/, `kadan ${command} ${args.join(' ')}`);
      if (command !== 'plan') assert.notEqual(result.status, 0, `kadan ${command} ${args.join(' ')}`);
    }
  }
  assert.match(run(['start', 'h-없음', '--', '--help'], inside).stderr, /작업 폴더가 카단 기록 폴더/);
  assert.match(run(['wait', 'h-없음', '--', '--help']).stderr, /세션 없음: kadan-h-없음/);
  assert.deepEqual(readLedger().filter(e => e.kind === 'plan' && e.board === 'h-없음').map(e => e.taskId), ['--', '-h', '--', '--help']);
});

test('kadan conductor의 `--` 뒤의 --help·-h는 도움말이 아니라 사용법 거절이다(종료 2, 표준 오류, 아무것도 안 바뀜)', () => {
  // 새면 새 감독이 뜨는 명령이라, 새더라도 거절되는 기록 폴더 안에서 친다.
  const inside = path.join(home, 'inside');
  fs.mkdirSync(inside, {recursive: true});
  const before = state();
  for (const args of [['--', '-h'], ['--', '--help']]) {
    const result = run(['conductor', ...args], inside);
    assert.deepEqual([result.status, result.stdout, result.stderr], [2, '', `오류: ${CONDUCTOR_USAGE}\n`], args.join(' '));
    assert.deepEqual(state(), before, args.join(' '));
  }
});

test('--help가 없으면 start·done·plan·wait는 전처럼 실행된다', () => {
  assert.equal(run(['plan', 'h판', 'card-q']).status, 0);
  assert.ok(readLedger().some(e => e.kind === 'plan' && e.taskId === 'card-q'));
  dispatched('h-끝', 'card-r');
  const done = run(['done', 'h-끝', 'card-r', 'ok']);
  assert.equal(done.status, 0, done.stderr);
  assert.ok(readLedger().some(e => e.kind === 'done' && e.taskId === 'card-r' && e.result === 'ok'));
  // 뒤 시험이 전후 상태를 견주는 사이에 저절로 끝나지 않게 시험 파일 제한 시간(300초)보다 길게 둔다.
  const start = run(['start', 'h-실행', '--hidden', '--cmd', 'sleep 600', '--reason', '시험']);
  assert.equal(start.status, 0, start.stderr);
  assert.equal(tmux(['has-session', '-t', '=kadan-h-실행']).status, 0);
  const wait = run(['wait', 'h-실행', '--timeout', '1', '--interval', '1']);
  assert.match(wait.stdout, /제한 시간 도달/);
});

// ---------- 나머지 쓰기·창·설정 명령(TODO-1070) ----------
// 우편이 실제로 나가고, 비밀 폴더·설정 파일이 생기고, 자동 시작이 설치·제거되고, 로티 탭이 열리던 명령들이다.
// 가짜 HOME은 격리 홈 안에 두어 state()가 함께 잡는다. restore·attach는 창 없음(none)으로만 부른다(로티에 닿지 않는다).
const fakeSecret = path.join(home, 'fake-secret.env');
fs.writeFileSync(fakeSecret, 'DISCORD_BOT_TOKEN=fake-token\nDISCORD_USER_ID=11\nDISCORD_SECRETARY_CHANNEL_ID=22\n', {mode: 0o600});

const SECRETS = /^사용법: kadan secrets show /;
const NOTIFY = /^사용법: kadan notify show /;
const STOP_HOOK = /^사용법: kadan stop-hook claude-settings \| status /;
const AUTOSTART = /^사용법: kadan autostart show\|status\|install\|remove$/m;
const CONDUCTOR = new RegExp(`^${CONDUCTOR_USAGE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\n$`);
const REST_CASES = [
  {args: ['send', 'h-작업자', '도움말 시험 본문'], usage: /^사용법: kadan send <역할> /, setup: () => dispatched('h-작업자', 'card-h')},
  {args: ['send', '비서', '도움말 시험 본문', '--expect-reply'], usage: /^사용법: kadan send <역할> /},
  {args: ['send'], usage: /^사용법: kadan send <역할> /},
  {args: ['secrets', 'init'], usage: SECRETS},
  {args: ['secrets', 'set', 'explain-ai', '--file', fakeSecret], usage: SECRETS},
  {args: ['secrets', 'unset', 'explain-ai'], usage: SECRETS,
    setup: () => assert.equal(run(['secrets', 'set', 'explain-ai', '--file', fakeSecret]).status, 0)},
  {args: ['stop-hook', 'claude-settings'], usage: STOP_HOOK},
  {args: ['notify', 'set', 'discord', '--env-file', fakeSecret], usage: NOTIFY},
  {args: ['notify', 'unset'], usage: NOTIFY,
    setup: () => assert.equal(run(['secrets', 'set', 'discord', '--file', fakeSecret]).status, 0)},
  // HOME을 격리 홈 안으로 바꿔 실제 ~/Library/LaunchAgents에 닿지 않는다.
  {args: ['autostart', 'install'], usage: AUTOSTART, extra: {HOME: userHome}},
  {args: ['autostart', 'remove'], usage: AUTOSTART, extra: {HOME: userHome}, setup: () => {
    if (mac) assert.equal(runWith(['autostart', 'install'], {HOME: userHome}).status, 0);
  }},
  {args: ['restore'], usage: /^사용법: kadan restore /},
  {args: ['attach', 'h-붙이기'], usage: /^사용법: kadan attach <역할>$/m,
    setup: () => assert.equal(tmux(['new-session', '-d', '-s', 'kadan-h-붙이기', 'sleep 600']).status, 0)},
  {args: ['recovery', 'restore', '--context', '{"session":"kadan-h-되살림"}', '--command', 'codex resume x', '--rottie-bin', '/usr/bin/false'],
    usage: RECOVERY},
  {args: ['recovery', 'inspect', '--batch'], usage: RECOVERY},
  // 인자 없이 치면 실제로 새 감독이 뜨는 명령이다. --help가 새면 세션·원장이 바뀐다.
  {args: ['conductor'], usage: CONDUCTOR},
  {args: ['conductor', '--as', 'fake:m1:high', '--reason', '시험'], usage: CONDUCTOR},
  {args: ['conductor', '추가-인자'], usage: CONDUCTOR},
];
for (const {args, usage, extra, setup} of REST_CASES) {
  test(`kadan ${args.slice(0, 2).join(' ')} … --help·-h는 사용법만 표준 출력에 내고 아무것도 바꾸지 않는다 (${args.length}개 인자)`, () => {
    setup?.();
    const before = state();
    const [command, ...rest] = args;
    for (const argv of withHelp(rest)) {
      assertHelpOnly(runWith([command, ...argv], extra), before, usage, `kadan ${command} ${argv.join(' ')}`);
    }
  });
}

// 가짜 서버가 이 프로세스 안에 있어 자식을 비동기로 띄운다.
async function withFakeDiscord(work) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url.split('?')[0]}`);
    req.resume();
    res.writeHead(400, {'content-type': 'application/json'});
    res.end('{"message":"fake","code":0}');
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const extra = {KADAN_DISCORD_API_BASE: `http://127.0.0.1:${server.address().port}`,
    KADAN_SECRET_DISCORD_FILE: fakeSecret, KADAN_SECRET_DISCORD_BOT_FILE: fakeSecret};
  const call = args => new Promise((done, fail) => {
    const child = spawn(process.execPath, [cli, ...args], {env: {...env, ...extra}, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000});
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', fail);
    child.on('close', status => done({status, stdout, stderr}));
  });
  try { await work({call, hits}); } finally { await new Promise(done => server.close(done)); }
}
for (const args of [['send', '도움말 시험 본문'], ['thread', '33', '--archive'], ['watch', '--once']]) {
  test(`kadan discord ${args[0]} … --help·-h는 디스코드에 요청하지 않고 사용법만 낸다`, () => withFakeDiscord(async ({call, hits}) => {
    const before = state();
    for (const argv of ['--help', '-h'].flatMap(help => [[...args, help], [args[0], help, ...args.slice(1)]])) {
      const label = `kadan discord ${argv.join(' ')}`;
      const result = await call(['discord', ...argv]);
      assert.deepEqual(hits, [], `${label}: 디스코드로 요청이 나갔다`);
      assertHelpOnly(result, before, /^사용법: kadan discord watch /, label);
    }
  }));
}

test('비밀 파일이 없어도 kadan discord --help는 사용법을 낸다', () => {
  const none = {KADAN_SECRET_DISCORD_FILE: path.join(home, '없음.env'), KADAN_SECRET_DISCORD_BOT_FILE: path.join(home, '없음.env')};
  assertHelpOnly(runWith(['discord', '--help'], none), state(), /^사용법: kadan discord watch /, 'kadan discord --help');
});

test('사용법 글은 인자 없이 칠 때 나오던 글과 같다', () => {
  for (const command of ['send', 'attach', 'secrets', 'notify', 'stop-hook', ...(mac ? ['autostart'] : [])]) {
    // autostart는 대상 없이 쳐도 설치 파일 경로를 보므로 HOME을 격리 홈 안으로 바꾼다.
    const bare = runWith([command], {HOME: userHome});
    assert.notEqual(bare.status, 0, command);
    assert.equal(runWith([command, '--help'], {HOME: userHome}).stdout, bare.stderr.replace('오류: ', ''), command);
  }
});

// 저장된 우편 본문. 파일 앞에는 머리글이 붙으므로 원장에 적힌 본문 길이만큼 뒤에서 읽는다.
function storedBody(result) {
  const {mailId} = JSON.parse(result.stdout);
  const entry = readLedger().find(e => e.kind === 'send' && e.mailId === mailId);
  return Buffer.from(readMailBody(entry.digest, home)).subarray(-entry.bytes).toString();
}
test('send 본문 안의 --help·-h는 도움말이 아니라 본문이다: `--` 뒤·따옴표 글 안·표준 입력·파일 — mail과 같다', () => {
  const bodyFile = path.join(home, 'body.txt');
  fs.writeFileSync(bodyFile, '첫 줄\n--help\n파일 본문\n');
  const cases = [
    {args: ['--', '-h'], body: '-- -h'},
    {args: ['kadan start -h 를 쳐 보세요'], body: 'kadan start -h 를 쳐 보세요'},
    {args: [], input: '-h\n', body: '-h'},
    {args: ['--', '--help'], body: '-- --help'},
    {args: ['--', 'kadan', 'start', '--help'], body: '-- kadan start --help'},
    {args: ['kadan start --help 를 쳐 보세요'], body: 'kadan start --help 를 쳐 보세요'},
    {args: [], input: '--help\n', body: '--help'},
    {args: [], file: true, body: '첫 줄\n--help\n파일 본문'},
  ];
  for (const {args, input, file, body} of cases) {
    for (const command of ['send', 'mail']) {
      const label = `kadan ${command} 비서 ${args.join(' ')}`;
      const fd = file ? fs.openSync(bodyFile, 'r') : null;
      const result = runWith([command, '비서', ...args], {}, file ? {input: undefined, stdio: [fd, 'pipe', 'pipe']} : {input: input ?? ''});
      if (fd !== null) fs.closeSync(fd);
      assert.equal(result.status, 0, `${label}: ${result.stderr}`);
      assert.doesNotMatch(result.stdout, /사용법/, label);
      assert.equal(storedBody(result), body, label);
    }
  }
});

test('kadan send·mail <역할> -h는 우편을 보내지 않고 사용법만 낸다', () => {
  const before = state();
  for (const [command, usage] of [['send', /^사용법: kadan send <역할> /], ['mail', /^사용법: kadan mail <역할> /]]) {
    for (const args of [['비서', '-h'], ['-h'], ['비서', '--expect-reply', '-h'], ['비서', '본문', '-h', '더']])
      assertHelpOnly(runWith([command, ...args]), before, usage, `kadan ${command} ${args.join(' ')}`);
  }
});

test('kadan -h는 kadan --help와 같다', () => {
  const [short, long] = ['-h', '--help'].map(help => runWith([help]));
  assert.deepEqual([short.status, short.stdout, short.stderr], [0, long.stdout, '']);
  assert.match(short.stdout, /kadan help --all/);
});

test('limitCommand를 직접 불러도 -h는 --help와 같은 사용법이다', async () => {
  const [short, long] = await Promise.all(['-h', '--help'].map(help => limitCommand([help], {home})));
  assert.match(short, /kadan limit run/);
  assert.equal(short, long);
});

test('옵션 값 자리의 -h는 도움말이 아니라 값이다', () => {
  assert.deepEqual(parseFlags(['역할', '--reason', '-h', '--note', '-h', '끝']), {flags: {reason: '-h', note: '-h'}, rest: ['역할', '끝']});
  assert.deepEqual(parseFlags(['--reason', '-h', '-h']), {flags: {reason: '-h', help: true}, rest: []});
  assert.deepEqual(parseFlags(['run', '--', 'ls', '-h']), {flags: {}, rest: ['run', '--', 'ls', '-h']});
  // 실물: 판 설명이 -h로 저장된다.
  assert.equal(runWith(['plan', 'h-값', 'card-v', '--about', '-h']).status, 0);
  assert.equal(readLedger().findLast(e => e.kind === 'plan' && e.board === 'h-값').about, '-h');
});

test('--help가 없으면 나머지 명령은 전처럼 실행된다', () => {
  assert.equal(storedBody(runWith(['send', '비서', '평소 본문'])), '평소 본문');
  assert.match(runWith(['secrets', 'init']).stdout, /비밀 폴더를 만들었다|이미 있다/);
  assert.ok(fs.existsSync(path.join(home, 'secrets')));
  assert.match(runWith(['stop-hook', 'claude-settings']).stdout, /^(만들었다|이미 같은 내용이다): /);
  assert.match(runWith(['notify', 'set', 'discord', '--env-file', fakeSecret]).stdout, /^알림 설정을 고정했다/);
  assert.match(runWith(['notify', 'unset']).stdout, /^알림 설정을 지웠다/);
  assert.match(runWith(['recovery', 'restore']).stdout, /"ok":false.*카단 복원 역할 주소가 필요합니다/);
  assert.match(runWith(['restore']).stderr, /restore는 KADAN_WINDOW=rottie에서만 쓴다/);
  assert.match(runWith(['attach', 'h-없음']).stderr, /세션 없음: kadan-h-없음/);
});
