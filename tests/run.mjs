// npm test의 실행기: 공통 격리 환경을 만들고 node --test를 띄운다. 시험 프로세스와 그 자식 프로세스가 이 환경을 물려받는다.
// 이유: 시험이 만든 자식 프로세스가 운영 tmux 소켓·창 설정을 물려받아 운영 창에 입력이 들어갔다(2026-10-16).
// --import 대신 환경만 넘긴다: --import는 시험 프로세스의 실행 인자를 바꿔 프로세스 신원 비교 시험을 깬다.
// 실행별 임시 폴더(TMPDIR)·tmux 소켓 폴더(TMUX_TMPDIR)를 따로 만들고 끝나면 이 실행기가 직접 지운다.
// 이유: 시험 129개 파일이 os.tmpdir() 아래 홈을 만들고 지우지 않아 $TMPDIR에 19GB가 쌓였다(2026-10-16).
// 폴더를 지우기 전에 그 폴더 아래 tmux 서버(소켓 -S 절대경로)와 소속 도우미(kadan-watch 등)를 끈다(tests/helpers/run-sweep.mjs).
// 이유: 시험 파일이 띄운 격리 tmux 서버·출력 기록 자식·kadan-watch가 폴더가 지워진 뒤 부모 1로 남았다(2026-11-04 11개).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {isDefaultOrAccountHome} from '../src/live-floor-guard.mjs';
import {runTestFile} from './helpers/run-file.mjs';
import {startGuardian} from './helpers/run-guardian.mjs';
import {sweepRun} from './helpers/run-sweep.mjs';
import {parseShard, selectShard} from './helpers/shard.mjs';
import {wholeRunRefusal} from './helpers/whole-run.mjs';

// 최장 개별 시험 86.6초(2026-10-29)와 같은 파일의 나머지 시험·병렬 지연에 여유를 둔다.
const FILE_TIMEOUT_MS = 300_000;

const options = [], selected = [];
let concurrency = Math.max(1, os.availableParallelism() - 1);
let all = false; // --all: 카단 역할 세션에서도 파일 없이 전체를 돈다
let shard = null; // --shard=번호/전체: 시험 파일 목록의 한 조각만 돈다(CI 우분투·맥 잡 분할용)
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  if (arg.startsWith('--test-concurrency')) {
    concurrency = Number(arg.includes('=') ? arg.split('=')[1] : process.argv[++i]);
  } else if (arg === '--shard' || arg.startsWith('--shard=')) {
    shard = parseShard(arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : process.argv[++i] ?? '');
  } else if (arg === '--all') {
    all = true;
  } else if (arg.startsWith('-')) {
    options.push(arg);
    if (!arg.includes('=') && /^--test-(name-pattern|skip-pattern|reporter|reporter-destination|timeout)$/.test(arg)) {
      options.push(process.argv[++i]);
    }
  } else selected.push(arg);
}
// 폴더를 만들기 전에 거절한다. 이 프로세스가 물려받은 환경으로 본다(아래에서 KADAN_ROLE을 지우기 전).
const refusal = wholeRunRefusal({env: process.env, files: selected, all});
if (refusal) {
  console.error(refusal);
  process.exit(2);
}

const env = {...process.env};
env.KADAN_SOCKET = `kadan-test-${process.pid}-${Date.now().toString(36)}`;
env.KADAN_WINDOW = 'none';
env.KADAN_NOTIFY = 'off';
env.KADAN_ROTTIE_AUTO_ATTACH = 'off'; // 켜진 로티가 하나면 거기에 붙는 동작을 끈다. 그 동작을 보는 시험은 자식 env에 'on'을 직접 준다(tests/rottie-stop-path.test.mjs)
env.KADAN_TEST_RUN = '1'; // 웹훅은 루프백 주소로만 나간다(src/user-notify.mjs postDiscordWebhook). 제한만 하는 표시
delete env.KADAN_TEST_NOTIFY_SINK; // 시험 파일이 필요할 때 스스로 넣는다
env.KADAN_MEMORY_CHECK = 'off'; // 무거운 명령의 메모리 보호(kadan limit run의 시작 전 확인·실행 중 보호)를 끈다: 시험이 실제 맥 측정값에 걸려 멈추지 않게. 운영 기본은 켜짐(tests/heavy-limit.test.mjs)
env.KADAN_ALT_CHECK_MS ??= '0'; // 시작 뒤 풀스크린 확인의 기다림을 끈다(전용 시험만 켠다)
for (const name of ['KADAN_ROLE', 'KADAN_ROTTIE_BIN', 'KADAN_TRASH_DIR', 'KADAN_LITE_SOCKET', 'KADAN_LITE_HOME',
  'KADAN_ALLOW_LIVE_FLOOR', 'KADAN_ALLOW_FAKE_ROTTIE', 'KADAN_PANE_SOCKET', 'TMUX', 'TMUX_PANE',
  'CARGO_BUILD_JOBS']) { // kadan limit run rust는 이미 있는 값을 존중해, 셸 값이 있으면 heavy-limit 시험이 떨어졌다
  delete env[name];
}
// 이 실행의 표지. 소켓이 실행 폴더 밖(/tmp/kr-* 등)인 tmux 서버와 cwd가 저장소인 도우미도 끝에 가려낸다.
const runMarker = `KADAN_TEST_RUN_OWNER_${randomUUID().replaceAll('-', '')}`;
env[runMarker] = '1';
// 실행별 폴더: 이 실행기가 만든 절대경로 하나만 지운다. 다시 만들 수 있는 캐시라 삭제 예외에 해당한다.
// 짧은 /tmp 아래에 둔다: 유닉스 소켓 경로 한도(약 104자)가 있어, 기본 $TMPDIR(약 50자) 아래에 한 겹 더 만들면
// herdr 시험의 소켓 경로가 넘쳐 멈췄다(2026-10-16). tmux 소켓은 그 안의 tmux 폴더에 둔다.
let runTmp = null;
let cleaned = false;
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  // 자기 소켓의 tmux 서버만 끈다. 운영(-L kadan)은 건드리지 않는다.
  console.error(`격리 소켓 kill-server: ${env.TMUX_TMPDIR ?? '(시작 전)'}/${env.KADAN_SOCKET}`);
  spawnSync('tmux', ['-L', env.KADAN_SOCKET, 'kill-server'], {env, stdio: 'ignore'});
  if (runTmp) {
    // 정리 실패가 폴더 삭제를 막지 않는다. 소속을 확인 못 한 것은 끄지 않고 이유만 알린다.
    try {
      const swept = sweepRun(runTmp, {marker: runMarker});
      if (swept.sockets.length || swept.signaled.length) {
        console.error(`실행기 정리: tmux 소켓 ${swept.sockets.length}개 종료, 남은 소속 프로세스 ${swept.signaled.length}개 종료`);
      }
      for (const reason of swept.skipped) console.error(`실행기 정리 건너뜀: ${reason}`);
    } catch (error) { console.error(`실행기 정리 실패: ${error.message}`); }
    // tmux 소켓 폴더도 이 안에 있다. 재시도 값의 이유는 isolated-home.mjs에 있다.
    fs.rmSync(runTmp, {recursive: true, force: true, maxRetries: 3, retryDelay: 1000});
  }
}
// 폴더를 만들기 전에 정리 처리기를 먼저 등록한다: 만든 직후 시작 단계에서 예외가 나도 폴더가 남지 않는다.
process.on('exit', cleanup);
runTmp = fs.mkdtempSync('/tmp/kadan-run-');
runTmp = fs.realpathSync(runTmp);
startGuardian(runTmp, runMarker); // 이 실행기가 SIGKILL로 죽으면 대신 정리한다
const tmuxTmp = path.join(runTmp, 'tmux');
fs.mkdirSync(tmuxTmp);
env.TMPDIR = runTmp;
env.TMUX_TMPDIR = tmuxTmp;
// 홈이 없거나 운영 기본 홈이면 실행별 임시 홈으로 고정한다. 지우기만 하면 홈을 빠뜨린 자식이 ~/.kadan으로 풀려
// 가짜 경보 사본이 운영 비서 우편함에 들어갈 수 있다(2026-12-24). 따로 준 임시 홈은 그대로 둔다.
// 고정했으면 시험 파일마다 이 안의 번호 폴더를 준다: 홈을 안 만드는 시험끼리 원장을 함께 쓰지 않게(2026-12-24 6개 파일).
let homes = null;
if (isDefaultOrAccountHome(env.KADAN_HOME)) {
  env.KADAN_HOME = path.join(runTmp, 'default-home');
  fs.mkdirSync(env.KADAN_HOME, {mode: 0o700});
  homes = env.KADAN_HOME;
}

// 마지막 그물: 가짜 osascript를 PATH 맨 앞에 둔다. 자식이 KADAN_NOTIFY를 지운 env로 돌아도 PATH는 물려받으므로
// 실제 맥 알림 대신 여기에 걸려 기록이 남고, 시험이 끝난 뒤 기록이 있으면 실행을 실패시킨다(2026-10-23 시험이 kyle 맥에 알림을 띄웠다).
const netDir = path.join(runTmp, 'osascript-net');
const netLog = path.join(netDir, 'calls.log');
fs.mkdirSync(netDir);
fs.writeFileSync(netLog, '');
fs.writeFileSync(path.join(netDir, 'osascript'),
  `#!/bin/sh\nprintf '%s\\n' "$*" >> '${netLog}'\nexit 1\n`, {mode: 0o755});
env.PATH = `${netDir}${path.delimiter}${env.PATH ?? ''}`;
// 기록이 있으면 첫 몇 줄과 개수를 출력하고 true. 절대경로(/usr/bin/osascript)로 부르는 길은 이 그물에 걸리지 않는다(src에는 없음을 rg로 확인).
function reportNetHits() {
  const lines = fs.readFileSync(netLog, 'utf8').split('\n').filter(Boolean);
  if (!lines.length) return false;
  console.error(`osascript 호출이 ${lines.length}번 있었다 — 시험이 실제 알림을 시도함`);
  for (const line of lines.slice(0, 5)) console.error(`  osascript ${line.slice(0, 200)}`);
  return true;
}

const dir = new URL('./', import.meta.url);
if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error('시험 동시 개수는 양의 정수여야 합니다');
const allFiles = selected.length ? selected
  : fs.readdirSync(dir).filter(f => f.endsWith('.test.mjs')).sort().map(f => `tests/${f}`);
const files = shard ? selectShard(allFiles, shard) : allFiles;
if (shard) console.error(`시험 조각 ${shard.index}/${shard.total}: 전체 ${allFiles.length}개 중 ${files.length}개`);
if (shard && files.length === 0) {
  // 조각 설정이 틀렸는데 아무 시험도 안 돌고 초록이 되면 시험이 조용히 빠진다.
  console.error(`시험 조각 ${shard.index}/${shard.total}에 고른 시험 파일이 0개입니다. 시험을 돌리지 않고 실패합니다.`);
  process.exit(1);
}
const controller = new AbortController();
let interrupted = null; // 중단 신호를 받으면 시험 쪽 종료 코드와 상관없이 128+신호 번호로 끝낸다
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
  process.on(signal, () => {
    interrupted = code;
    controller.abort();
  });
}
let next = 0, failed = 0, completed = 0;
await Promise.all(Array.from({length: Math.min(concurrency, files.length)}, async () => {
  while (!controller.signal.aborted && next < files.length) {
    const file = files[next++];
    const fileEnv = homes ? {...env, KADAN_HOME: path.join(homes, String(next))} : env;
    if (homes) fs.mkdirSync(fileEnv.KADAN_HOME, {mode: 0o700});
    const code = await runTestFile(file,
      {env: fileEnv, timeoutMs: FILE_TIMEOUT_MS, args: options, signal: controller.signal});
    completed++;
    if (code !== 0) { failed++; console.error(`실패한 시험 파일: ${file} (exit ${code})`); }
  }
}));
const leaked = reportNetHits();
console.error(`시험 파일: 완료 ${completed}/${files.length}, 실패 ${failed}`);
cleanup();
process.exit(interrupted ?? (failed || leaked ? 1 : 0));
