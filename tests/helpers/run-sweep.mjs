// 실행기(tests/run.mjs)가 끝날 때 자기 실행 폴더(runTmp) 아래에서 생긴 tmux 서버·도우미만 끈다.
// 이유: 시험 파일이 만든 격리 tmux 서버(-L kadan-handover-background-… 등)와 출력 기록 자식, kadan-watch가
// 실행 폴더를 지운 뒤에도 부모 1로 남았다(2026-11-04 실측 11개, 오래된 것은 10시간). 폴더가 지워지면 소켓도 사라져 다시 붙을 수 없다.
// 소유 기준은 "내 runTmp 아래" 하나다. 소속을 확인하지 못하면 끄지 않는다. 운영 소켓(-L kadan)은 어떤 경로로도 대상이 아니다.
// 10배 규모: 실행 끝에 한 번, 자기 폴더 아래 파일과 프로세스 목록을 한 번씩 훑는다(주기 작업이 아니다).
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {marked, processes} from './child-cleanup.mjs';

const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const LSTART = String.raw`\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+\s+`;
const OPS_SOCKET = /(^|\s)-L\s*kadan(\s|$)/; // 운영 카단 구획. 명령줄·환경 어디에 runTmp가 있어도 이 줄은 끄지 않는다.

// runTmp가 가질 수 있는 표기: 입력 그대로, realpath, /tmp↔/private/tmp 별칭. 문자열 검색이 아니라 경로 단위로 비교한다.
export function runTmpForms(runTmp) {
  const forms = new Set([path.resolve(runTmp)]);
  try { forms.add(fs.realpathSync(runTmp)); } catch { /* 폴더가 없으면 입력 표기만 */ }
  for (const form of [...forms]) {
    if (form.startsWith('/private/tmp/')) forms.add(form.slice('/private'.length));
    if (form.startsWith('/tmp/')) forms.add(`/private${form}`);
  }
  return [...forms];
}

const within = (value, forms) => forms.some(form => value === form || value.startsWith(`${form}/`));

// cwd는 realpath로 정규화해 경로 단위로 비교한다. 정규화에 실패하면(폴더 없음·권한) 소속이 아니다.
export function cwdOwned(cwd, runTmp) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return false;
  let real;
  try { real = fs.realpathSync(cwd); } catch { return false; }
  return within(real, runTmpForms(runTmp));
}

// 실행 폴더 아래의 유닉스 소켓(tmux-<uid>/<이름> 등)을 모두 찾는다. 링크는 따라가지 않는다.
export function findSockets(root) {
  const found = [], stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, {withFileTypes: true}); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isSocket()) found.push(full);
    }
  }
  return found.sort();
}

// 모든 프로세스의 작업 폴더(cwd)를 한 번에 읽는다(lsof 한 번, 약 0.4초). 실패하면 빈 표 — cwd 근거 없이 판정한다.
// 시간 초과·출력 넘침(ENOBUFS)이면 받은 데까지만 온다. 끝에서 잘린 경로는 다른 폴더로 읽힐 수 있어 앞부분도 쓰지 않는다.
export function lsofCwds(run = spawnSync) {
  const result = run('lsof', ['-a', '-d', 'cwd', '-Fpn'],
    {encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024 * 1024});
  const cwds = new Map();
  if (result.error || result.signal || result.status !== 0) return cwds;
  let pid = null;
  for (const line of (result.stdout ?? '').split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n') && pid) cwds.set(pid, line.slice(1));
  }
  return cwds;
}

// ps 출력은 값 경계를 잃어 소속을 정확히 가릴 수 없다(2026-11-04 검수 P1 두 번).
// cwd의 실제 경로만 소속 근거로 쓴다. 명령줄은 운영 구획 제외와 신원 재대조에만 쓴다.
// 예외는 실행마다 새로 만드는 표지(KADAN_TEST_RUN_OWNER_<uuid>=1) 하나다: 경로가 아니라 겹칠 수 없는 낱말 전체를 비교한다.
// macOS는 sh·sleep 같은 시스템 프로그램의 환경을 보여 주지 않아, 그런 자식은 cwd나 서버 종료로만 끝난다.
export function ownership(row, runTmp, {cwd, marker} = {}) {
  const command = row.identity.replace(new RegExp(`^${LSTART}`), '');
  if (OPS_SOCKET.test(command)) return null;
  if (marker && marked(row, marker)) return 'marker';
  return cwdOwned(cwd, runTmp) ? 'cwd' : null;
}

export function sweepRun(runTmp, {
  list = () => processes(undefined, {timeout: 5000}),
  check = pid => processes(pid, {timeout: 5000}),
  cwds = lsofCwds,
  signal = (pid, sig) => process.kill(pid, sig),
  killServer = socket => {
    console.error(`격리 소켓 kill-server: ${socket}`);
    return spawnSync('tmux', ['-S', socket, 'kill-server'], {stdio: 'ignore', timeout: 3000,
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'TMUX' && key !== 'TMUX_PANE'))});
  },
  sleep = pause,
  self = process.pid,
  marker = null,
  graceMs = 1000,
} = {}) {
  const result = {sockets: [], signaled: [], skipped: []};
  if (!runTmp || !path.isAbsolute(runTmp)) { result.skipped.push('실행 폴더가 절대경로가 아님'); return result; }
  const root = path.resolve(runTmp);
  // 1) 소켓으로 끈다: -S <절대경로>라 운영 이름 소켓(-L kadan)에 닿을 수 없다.
  for (const socket of findSockets(root)) {
    if (!socket.startsWith(`${root}${path.sep}`)) continue;
    killServer(socket);
    result.sockets.push(socket);
  }
  // 2) 남은 프로세스는 cwd가 실행 폴더 아래이거나 이 실행의 표지가 있을 때만 끈다. 둘 다 아니면 그대로 둔다.
  let rows;
  try { rows = list(); } catch (error) { result.skipped.push(`프로세스 조회 실패: ${error.message}`); return result; }
  let cwdOf;
  try { cwdOf = cwds(); } catch { cwdOf = new Map(); }
  const owned = rows.filter(row => row.pid > 1 && row.pid !== self &&
    ownership(row, root, {cwd: cwdOf.get(row.pid), marker}));
  const send = (row, sig) => {
    let current;
    try { current = check(row.pid).find(p => p.pid === row.pid); } catch { return false; }
    if (!current || current.identity !== row.identity) return false; // 번호가 재사용됐으면 건드리지 않는다
    try { signal(row.pid, sig); return true; } catch { return false; }
  };
  for (const row of owned) if (send(row, 'SIGTERM')) result.signaled.push(row.pid);
  if (!result.signaled.length) return result;
  const end = Date.now() + graceMs;
  const alive = () => {
    let now;
    try { now = new Set(list().map(p => `${p.pid} ${p.identity}`)); } catch { return []; }
    return owned.filter(row => now.has(`${row.pid} ${row.identity}`));
  };
  let left = alive();
  while (left.length && Date.now() < end) { sleep(100); left = alive(); }
  for (const row of left) send(row, 'SIGKILL');
  return result;
}
