import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {appendLedger, ledgerHome, readLedger} from '../src/ledger.mjs';

// start·done·plan·wait에 --help를 붙이면 사용법만 보이고 아무것도 하지 않는다(12-27 F06: 역할이 실제로 뜨고 완료가 확정됐다).
const cli = new URL('../src/cli.mjs', import.meta.url).pathname;
const socket = `h${process.pid}`;
const home = ledgerHome();
const env = {...process.env, KADAN_HOME: home, KADAN_SOCKET: socket, KADAN_FLOOR: 'tmux', KADAN_WINDOW: 'none',
  KADAN_NOTIFY: 'off', KADAN_ALT_CHECK_MS: '0'};
for (const name of ['KADAN_ROLE', 'TMUX', 'TMUX_PANE']) delete env[name];
const run = (args, cwd = process.cwd()) => spawnSync(process.execPath, [cli, ...args], {encoding: 'utf8', cwd, env, timeout: 60_000});
// 완료를 확정할 수 있는 발령 상태(시작·발령 기록)를 격리 원장에 만든다.
function dispatched(role, taskId) {
  const base = {role, session: `kadan-${role}`, floor: 'tmux', by: 'test'};
  appendLedger({...base, kind: 'start', panePid: '100', cwd: process.cwd(), cmd: 'sleep 20', t: new Date().toISOString()});
  appendLedger({...base, kind: 'send', taskId, t: new Date().toISOString()});
}
const tmux = args => spawnSync('tmux', ['-L', socket, ...args], {encoding: 'utf8', env});
test.after(() => tmux(['kill-server']));

// 홈 아래 모든 파일의 경로와 내용 지문, 그리고 격리 소켓의 세션 이름.
function state() {
  const files = fs.readdirSync(home, {recursive: true}).sort().map(name => {
    const file = path.join(home, name);
    return [name, fs.statSync(file).isFile() ? createHash('sha256').update(fs.readFileSync(file)).digest('hex') : 'dir'];
  });
  return {files, sessions: tmux(['list-sessions', '-F', '#{session_name}']).stdout};
}

// 대상 없이 치면 나오는 사용법(표준 오류, 앞에 '오류: ')과 종료 코드. --help는 같은 글을 표준 출력에 낸다.
const USAGE_EXIT = {start: 1, done: 2, plan: 2, wait: 1};
const HELP_CASES = {
  start: [['h-역할', '--hidden', '--cmd', 'sleep 20', '--reason', '시험'], ['h-역할'], []],
  done: [['h-작업자', 'card-h', 'ok'], ['h-작업자', 'card-h', 'failed'], ['h-작업자', 'card-h', '--from-screen', '--wait', '1'], []],
  plan: [['h판', 'card-p:제목'], ['h판', '--about', '설명', 'card-p'], []],
  wait: [['h-작업자'], ['h-작업자', '--timeout', '1', '--quiet', '1', '--interval', '1'], []],
};

for (const [command, cases] of Object.entries(HELP_CASES)) {
  test(`kadan ${command} --help는 인자가 있어도 사용법만 표준 출력에 내고 원장·카드·세션을 바꾸지 않는다`, () => {
    // 발령 기록이 있어, --help가 새면 done이 실제로 확정되는 상태다.
    dispatched('h-작업자', 'card-h');
    const bare = run([command]);
    assert.equal(bare.status, USAGE_EXIT[command]);
    assert.equal(bare.stdout, '');
    assert.match(bare.stderr, new RegExp(`^오류: 사용법: kadan ${command} `));
    const usage = bare.stderr.replace('오류: ', '');
    const before = state();
    for (const args of cases) {
      for (const argv of [[...args, '--help'], ['--help', ...args]]) {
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

test('-h와 `--` 뒤의 --help는 start·done·plan·wait에서도 stop·restart·wake·sleep처럼 도움말로 보지 않는다', () => {
  // start는 기록 폴더 안에서 거절되므로 세션을 띄우지 않고 "명령 본문까지 갔다"를 확인할 수 있다.
  const inside = path.join(home, 'inside');
  fs.mkdirSync(inside, {recursive: true});
  for (const command of ['stop', 'restart', 'wake', 'sleep', 'start', 'done', 'plan', 'wait']) {
    for (const args of [['h-없음', '-h'], ['h-없음', '--', '--help']]) {
      const result = run([command, ...args], inside);
      assert.doesNotMatch(result.stdout, /사용법/, `kadan ${command} ${args.join(' ')}`);
      if (command !== 'plan') assert.notEqual(result.status, 0, `kadan ${command} ${args.join(' ')}`);
    }
  }
  assert.match(run(['start', 'h-없음', '--', '--help'], inside).stderr, /작업 폴더가 카단 기록 폴더/);
  assert.match(run(['wait', 'h-없음', '--', '--help']).stderr, /세션 없음: kadan-h-없음/);
  assert.deepEqual(readLedger().filter(e => e.kind === 'plan' && e.board === 'h-없음').map(e => e.taskId), ['-h', '--', '--help']);
});

test('--help가 없으면 start·done·plan·wait는 전처럼 실행된다', () => {
  assert.equal(run(['plan', 'h판', 'card-q']).status, 0);
  assert.ok(readLedger().some(e => e.kind === 'plan' && e.taskId === 'card-q'));
  dispatched('h-끝', 'card-r');
  const done = run(['done', 'h-끝', 'card-r', 'ok']);
  assert.equal(done.status, 0, done.stderr);
  assert.ok(readLedger().some(e => e.kind === 'done' && e.taskId === 'card-r' && e.result === 'ok'));
  const start = run(['start', 'h-실행', '--hidden', '--cmd', 'sleep 20', '--reason', '시험']);
  assert.equal(start.status, 0, start.stderr);
  assert.equal(tmux(['has-session', '-t', '=kadan-h-실행']).status, 0);
  const wait = run(['wait', 'h-실행', '--timeout', '1', '--interval', '1']);
  assert.match(wait.stdout, /제한 시간 도달/);
});
