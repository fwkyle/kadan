// help-only 시험 두 파일(help-only·help-only-writes)이 함께 쓰는 격리 홈·소켓과 CLI 실행 함수.
// 한 파일이던 때 부하가 높으면 240초가 걸려 파일 제한(300초)에 가까웠다(KDN-TODO-1137). 파일마다 홈과 소켓은 따로다.
import './isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {appendLedger, ledgerHome} from '../../src/ledger.mjs';

export const cli = fileURLToPath(new URL('../../src/cli.mjs', import.meta.url));
const socket = `h${process.pid}`;
export const home = ledgerHome();
export const env = {...process.env, KADAN_HOME: home, KADAN_SOCKET: socket, KADAN_FLOOR: 'tmux', KADAN_WINDOW: 'none',
  KADAN_NOTIFY: 'off', KADAN_ALT_CHECK_MS: '0'};
for (const name of ['KADAN_ROLE', 'TMUX', 'TMUX_PANE']) delete env[name];
// 도움말 옵션을 맨 뒤와 맨 앞에 붙인 꼴 넷.
export const withHelp = args => ['--help', '-h'].flatMap(help => [[...args, help], [help, ...args]]);
export const run = (args, cwd = process.cwd()) => spawnSync(process.execPath, [cli, ...args], {encoding: 'utf8', cwd, env, timeout: 60_000});
// 완료를 확정할 수 있는 발령 상태(시작·발령 기록)를 격리 원장에 만든다.
export function dispatched(role, taskId) {
  const base = {role, session: `kadan-${role}`, floor: 'tmux', by: 'test'};
  appendLedger({...base, kind: 'start', panePid: '100', cwd: process.cwd(), cmd: 'sleep 20', t: new Date().toISOString()});
  appendLedger({...base, kind: 'send', taskId, t: new Date().toISOString()});
}
export const tmux = args => spawnSync('tmux', ['-L', socket, ...args], {encoding: 'utf8', env});
test.after(() => tmux(['kill-server']));

// 홈 아래 모든 파일의 경로와 내용 지문, 그리고 격리 소켓의 세션 이름.
export function state() {
  const files = fs.readdirSync(home, {recursive: true}).sort().map(name => {
    const file = path.join(home, name);
    return [name, fs.statSync(file).isFile() ? createHash('sha256').update(fs.readFileSync(file)).digest('hex') : 'dir'];
  });
  return {files, sessions: tmux(['list-sessions', '-F', '#{session_name}']).stdout};
}

// 가짜 HOME은 격리 홈 안에 두어 state()가 함께 잡는다.
export const userHome = path.join(home, 'user-home');
fs.mkdirSync(userHome, {recursive: true});
export const runWith = (args, extra = {}, options = {}) =>
  spawnSync(process.execPath, [cli, ...args], {encoding: 'utf8', env: {...env, ...extra}, input: '', timeout: 60_000, ...options});
export function assertHelpOnly(result, before, usage, label) {
  assert.deepEqual(state(), before, `${label}: 원장·카드·세션·파일·설정·창이 바뀌었다`);
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  assert.match(result.stdout, usage, label);
  assert.equal(result.stdout.trimEnd().split('\n').length, 1, `${label}: 사용법 한 줄만 낸다`);
  assert.equal(result.stderr, '', label);
}
export const RECOVERY = /^사용법: kadan recovery inspect\|restore\|report /;
export const mac = process.platform === 'darwin';
