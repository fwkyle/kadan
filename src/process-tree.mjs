// Why: 역할 pane이 연 파일·프로세스를 찾을 때는 pane PID 자신이 아니라 그 자손 전체를 봐야 한다
// (래퍼 `kadan-claude`가 실행기를 exec하거나 자식을 낳는다). 비서 복원과 restart가 같은 걸음을 쓴다.
import {spawnSync} from 'node:child_process';

// Unix 시각(ms). lstart는 초 단위이며 로케일을 고정해 날짜 해석이 환경에 따라 달라지지 않게 한다.
export function processStartedAt(pid, run = spawnSync) {
  if (!/^[1-9]\d*$/.test(String(pid))) throw new Error('프로세스 시작 시각 조회 실패');
  const result = run('ps', ['-o', 'lstart=', '-p', String(pid)], {
    encoding: 'utf8', timeout: 2000, env: {...process.env, LC_ALL: 'C'},
  });
  const startedAt = Date.parse(result.stdout?.trim() ?? '');
  if (result.status !== 0 || !Number.isFinite(startedAt)) {
    throw new Error('프로세스 시작 시각 조회 실패');
  }
  return startedAt;
}

// panePid와 그 모든 자손 PID(문자열). ps를 못 읽으면 던진다 — 추측해서 일부만 돌려주지 않는다.
export function descendantPids(panePid, run = spawnSync) {
  const ps = run('ps', ['-axo', 'pid=,ppid='], {encoding: 'utf8', timeout: 2000});
  if (ps.status !== 0) throw new Error('프로세스 조회 실패');
  const rows = ps.stdout.trim().split('\n').map(line => line.trim().split(/\s+/));
  const pids = new Set([String(panePid)]);
  for (let i = 0; i < rows.length; i++) {
    let changed = false;
    for (const [pid, parent] of rows) {
      if (pids.has(parent) && !pids.has(pid)) { pids.add(pid); changed = true; }
    }
    if (!changed) break;
  }
  return [...pids];
}

// lsof는 물은 PID 중 하나만 사이에 끝나도 나머지를 다 읽고 1로 끝난다. 출력에 없는 PID가 모두 실제로 끝났을 때만(좀비 포함)
// 정상 조회로 본다. 살아 있는데 못 읽은 PID가 있거나 오류 진단(stderr)이 섞였으면 대화 파일을 빠뜨렸을 수 있으므로 실패다.
// PID가 끝난 것만으로는 lsof·ps 모두 stderr에 아무것도 쓰지 않는다(macOS 실측 2026-12-22).
const cleanOutput = result => typeof result.stdout === 'string' && result.stderr === '' && !result.error;
function onlyExitedMissing(pids, result, run) {
  if (result.status !== 1 || !cleanOutput(result) || !/^n./m.test(result.stdout)) return false;
  const seen = new Set(result.stdout.split('\n').filter(line => /^p\d+$/.test(line)).map(line => line.slice(1)));
  const missing = pids.map(String).filter(pid => !seen.has(pid));
  if (!seen.size || !missing.length) return false;
  const ps = run('ps', ['-o', 'stat=', '-p', missing.join(',')], {encoding: 'utf8', timeout: 2000});
  if (!cleanOutput(ps) || ![0, 1].includes(ps.status)) return false;
  return ps.stdout.split('\n').every(line => !line.trim() || line.trim().startsWith('Z'));
}

// 그 PID들이 열어 둔 파일 경로(중복 없이). lsof 실패는 던진다(사이에 끝난 PID만 빠진 것은 실패가 아니다).
export function openFilesOf(pids, run = spawnSync) {
  const result = run('lsof', ['-p', pids.join(','), '-Fn'], {encoding: 'utf8', timeout: 3000});
  if (typeof result.stdout !== 'string' || (result.status !== 0 && !onlyExitedMissing(pids, result, run))) {
    throw new Error('열린 파일 조회 실패');
  }
  return [...new Set(result.stdout.split('\n').filter(line => line.startsWith('n')).map(line => line.slice(1)))];
}

// panePid와 자손의 {pid, ppid, args}. 어느 프로세스가 실행기 본체인지 args로 가리기 위해 쓴다(대화 파일의 주인 확인).
export function processTree(panePid, run = spawnSync) {
  const ps = run('ps', ['-axo', 'pid=,ppid=,args='], {encoding: 'utf8', timeout: 2000, maxBuffer: 16 << 20});
  if (ps.status !== 0) throw new Error('프로세스 조회 실패');
  const rows = ps.stdout.split('\n').map(line => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean)
    .map(([, pid, ppid, args]) => ({pid, ppid, args}));
  const wanted = new Set([String(panePid)]);
  for (let i = 0; i < rows.length; i++) {
    let changed = false;
    for (const row of rows) if (wanted.has(row.ppid) && !wanted.has(row.pid)) { wanted.add(row.pid); changed = true; }
    if (!changed) break;
  }
  return rows.filter(row => wanted.has(row.pid)).map(({pid, ppid, args}) => ({pid, ppid, args}));
}

// 실행기 본체 사슬: matches(args)가 참인 프로세스 중 조상에 참인 것이 없는 "뿌리"가 정확히 1개이고,
// 뿌리 아래로 참인 프로세스가 하나씩만 이어져야 한다(래퍼→실제 바이너리). 뿌리가 0·2개 이상이거나 사슬이 갈리면 null.
// 같은 실행기의 하위 에이전트(자식 프로세스)가 본체와 구분되지 않는 채 섞이는 것을 막는다.
export function executorChain(tree, matches) {
  const byPid = new Map(tree.map(p => [p.pid, p]));
  const hit = new Set(tree.filter(p => matches(p.args)).map(p => p.pid));
  const nearest = pid => { let at = byPid.get(pid)?.ppid; for (let i = 0; at && byPid.has(at) && i < 64; i++) { if (hit.has(at)) return at; at = byPid.get(at).ppid; } return null; };
  const roots = [...hit].filter(pid => nearest(pid) === null);
  if (roots.length !== 1) return null;
  const children = new Map();
  for (const pid of hit) { const parent = nearest(pid); if (parent) children.set(parent, [...(children.get(parent) ?? []), pid]); }
  if ([...children.values()].some(list => list.length > 1)) return null;
  return {root: roots[0], pids: [...hit]};
}
