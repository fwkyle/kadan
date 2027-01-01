// 폴더 잠금(mkdir). 지금은 senior-session·extra-reviewer-picks·autopilot-repo-policy가 쓴다(저장소 잠금은 SQLite 트랜잭션).
// 남이 쓰는 중이면 잠깐 기다렸다가 다시 얻는다(2026-10-08 [kyle]:
// 감독이 작업자 5명을 동시에 띄우자 즉시 포기한 쪽이 세션만 남고 시작 기록이 빠졌다). 예산 안에 못 얻으면
// 기존처럼 실패한다. 멈춘 잠금은 지우지 않는다 — 원인을 모르는 잠금은 사람이 확인한다.
// 주인을 적는 잠금은 아래 acquireOwnedDirLock이 따로 맡는다(secretary-resume의 복원 잠금, runner-settings의 설정 잠금). acquireDirLock의 동작은 그대로다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {lockOwnerState, processStartToken} from './heavy-limit.mjs';

export const LOCK_WAIT_MS = 5000;
const LOCK_POLL_MS = 25;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// 얻으면 true, 예산 안에 못 얻으면 false. 이미 있음 외의 오류는 그대로 던진다.
export function acquireDirLock(lock, { waitMs = LOCK_WAIT_MS } = {}) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try { fs.mkdirSync(lock); return true; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const left = deadline - Date.now();
      if (left <= 0) return false;
      sleepSync(Math.min(LOCK_POLL_MS, left));
    }
  }
}

// 잠금이 풀릴 때까지 기다린다. 풀렸으면 true, 예산이 끝나면 false.
export function waitDirUnlocked(lock, { waitMs = LOCK_WAIT_MS } = {}) {
  const deadline = Date.now() + waitMs;
  while (fs.existsSync(lock)) {
    const left = deadline - Date.now();
    if (left <= 0) return false;
    sleepSync(Math.min(LOCK_POLL_MS, left));
  }
  return true;
}

// ---- 주인을 적는 잠금(KDN-TODO-150) ----
// 잠금 폴더 안에 owner-<고유 번호>.json({pid, startToken, bootTimeMs, bootId, startedAt}) 한 개를 둔다.
// 재부팅으로 주인이 사라진 잠금만 되찾는다(설정 잠금은 이번 부팅에서 끝난 주인의 것도 — 아래 reclaimEnded).
// 벽시계는 같은 부팅에서도 고쳐지므로(검수 exec-ac6de289 지적 1) 두 가지를 따로 본다.
// (1) 주인: PID가 살아 있으면 시작 표지(heavy-limit.mjs processStartToken)가 다를 때만 다른 프로세스로 본다. 모르면 산 주인이다.
// (2) 부팅: Linux는 부팅 식별값(boot_id)이 다를 때만 지난 부팅이다. macOS는 부팅 시각이 아래 여유보다 더 앞설 때다. 그 밖의 OS는 모른다.
export const BOOT_MARGIN_MS = 60_000;
const OWNER_FILE = /^owner-[0-9a-f-]{36}\.json$/, OWNER_MAX_BYTES = 4096;
const BOOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const bootIdOf = value => (typeof value === 'string' && BOOT_ID.test(value) ? value.toLowerCase() : null);
const tokenBootId = token => (typeof token === 'string' ? bootIdOf(/^linux:([^:]+):\d+$/.exec(token)?.[1]) : null);
const readBootId = () => fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
const attempt = read => { try { return read(); } catch { return null; } };
// reclaimEnded: 기다리는 동안 주인을 다시 보는 간격. 산 주인을 볼 때마다 ps를 부르므로 25ms마다 보지 않는다.
const OWNER_RECHECK_MS = 500;
const positive = value => Number.isFinite(value) && value > 0;

// 이번 부팅 시각(ms, 모르면 NaN).
export function systemBootTime({platform = process.platform, run = spawnSync, now = Date.now(),
  uptime = os.uptime} = {}) {
  if (platform !== 'darwin') return now - uptime() * 1000;
  const result = run('sysctl', ['-n', 'kern.boottime'], {encoding: 'utf8', timeout: 5000});
  const seconds = result.status === 0 && String(result.stdout).match(/\bsec\s*=\s*(\d+)/)?.[1];
  return seconds ? Number(seconds) * 1000 : NaN;
}

// 잠금 폴더의 주인 상태(읽기만 한다). 되찾기와 doctor가 같은 판정을 쓴다. {state, pid, file, purpose}
//   alive: 주인이 살아 있다(다른 프로세스라고 증명하지 못한 것 포함) · past-boot: 지난 부팅의 주인이고 지금 없다
//   ended: 이번 부팅의 주인인데 끝났다 · unknown: 그 밖의 전부(주인 없음·깨짐·너무 큼·시각이 서로 맞지 않음·부팅을 모름)
export function ownedLockState(lock, {platform = process.platform, bootTime, bootId = readBootId,
  startToken = processStartToken}) {
  const unknown = {state: 'unknown'};
  let file, owner;
  try {
    // 잠금 자리가 링크면 가리킨 폴더의 기록을 읽지도 옮기지도 않는다.
    if (!fs.lstatSync(lock).isDirectory()) return unknown;
    const names = fs.readdirSync(lock);
    if (names.length !== 1 || !OWNER_FILE.test(names[0])) return unknown;
    file = path.join(lock, names[0]);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > OWNER_MAX_BYTES) return unknown;
    owner = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { return unknown; }
  const pid = owner?.pid;
  if (!Number.isInteger(pid) || pid <= 0) return unknown;
  const {purpose} = owner;
  if (lockOwnerState(owner, {startToken}) === 'alive') return {state: 'alive', pid, file, purpose};
  // 부팅 → 잡음 → 지금 차례가 맞아야 믿는다. 부팅 시각을 먼저 읽고 잡은 시각을 적으며,
  // macOS의 부팅 시각은 초 아래를 버린 값이라 봐줄 오차가 없다.
  const boot = attempt(bootTime), {bootTimeMs, startedAt} = owner, now = Date.now();
  if (![boot, bootTimeMs, startedAt].every(positive) || startedAt < bootTimeMs || startedAt > now || boot > now) return unknown;
  let past = null;   // true 지난 부팅 · false 이번 부팅 · null 모름
  if (platform === 'linux') {
    // 시작 표지에도 부팅 식별값이 들어 있다. 표지가 있는데 기록의 식별값과 다르거나 깨졌으면 믿지 않는다.
    const current = bootIdOf(attempt(bootId)), owned = bootIdOf(owner.bootId);
    const agrees = owner.startToken == null || tokenBootId(owner.startToken) === owned;
    if (current && owned && agrees) past = current !== owned;
  } else if (platform === 'darwin') {
    if (bootTimeMs + BOOT_MARGIN_MS < boot) past = true;
    else if (bootTimeMs <= boot + BOOT_MARGIN_MS) past = false;
  }
  if (past === false) return {state: 'ended', pid, file, purpose};
  return past && startedAt <= boot ? {state: 'past-boot', pid, file, purpose} : unknown;
}

// 얻으면 푸는 함수, 예산 안에 못 얻으면 null.
// bootTime(): 이번 부팅 시각(ms, 모르면 NaN). platform·bootId()·startToken(pid): 판정 근거(시험 주입).
// discard(파일, 원래 이름): 그 파일을 휴지통으로 옮긴다. 못 옮기면 던진다.
// 되찾기는 폴더가 아니라 주인 파일의 이름을 바꾸는 것(rename)으로 겨룬다. 파일 이름이 잠금마다 달라서, 판단한 뒤 다른 쪽이 먼저 되찾아
// 새로 잡았으면 바꿀 파일이 없어 실패한다 — 새 주인의 잠금을 건드릴 길이 없다. 이긴 쪽만 옛 기록을 옮기고 비워진 폴더를 그대로 이어받는다.
// 지우기(unlink)로 겨루지 않는다: macOS는 같은 파일을 동시에 지운 여럿에게 모두 성공을 준다(2026-12-31 실측, 300판 중 299판).
// 옮기지 못하면 원래 이름으로 되돌리고, 다시 해도 같으므로 기다리지 않고 끝낸다. 이 사이에 죽으면 모르는 파일이 든 잠금으로 남아 사람이 확인한다.
// reclaimEnded(기본 꺼짐): 이번 부팅에서 끝난 주인의 잠금도 되찾고, 기다리는 동안 주인이 죽는 것도 본다.
// purpose: 주인 기록에 적는 쓰임새. 'send'(글 보내기)가 남긴 잠금은 그 주인이 끝났으면 누가 잡든 되찾는다: 전송은 역할의 세션을
//   바꾸지 않아 이어서 확인할 것이 없고, 자주 돌아 도중에 끊긴 하나가 그 역할의 전송·재우기를 계속 막게 된다.
// releaseByRename(기본 꺼짐): 풀 때 폴더 이름부터 바꾼다. 이름이 바뀌는 순간 풀리므로 도중에 죽어도 빈 잠금이 남지 않고,
//   옮긴 폴더(.released-*)는 못 지워도 해제는 성공이다.
export function acquireOwnedDirLock(lock, { waitMs = LOCK_WAIT_MS, discard, platform = process.platform, bootTime,
  bootId = readBootId, startToken = processStartToken, reclaimEnded = false, releaseByRename = false, purpose }) {
  // 폴더를 만들기 전에 읽는다: 만든 뒤에 ps·sysctl을 부르면 그사이 끊겼을 때 주인 없는 잠금이 남아 아무도 되찾지 못한다.
  // 읽지 못한 값은 null로 남긴다: 부팅을 모르면 되찾지 못하고, 시작 표지를 모르면 그 PID가 살아 있는 한 산 주인으로 본다.
  const self = { pid: process.pid, startToken: attempt(() => startToken(process.pid)),
    bootTimeMs: attempt(bootTime), ...(platform === 'linux' ? { bootId: attempt(bootId) } : {}) };
  const owner = path.join(lock, `owner-${randomUUID()}.json`);
  let stuck = false;   // 옛 주인 기록을 휴지통으로 옮기지 못했다
  const takeOver = () => {
    const {state, file: stale, purpose: left} = ownedLockState(lock, { platform, bootTime, bootId, startToken });
    if (state !== 'past-boot' && !((reclaimEnded || left === 'send') && state === 'ended')) return false;
    const claimed = path.join(lock, `claimed-${randomUUID()}.json`);
    try { fs.renameSync(stale, claimed); } catch { return false; }
    try { discard(claimed, path.basename(stale), state); return true; }
    catch {
      stuck = true;
      try { fs.renameSync(claimed, stale); } catch { /* 모르는 파일이 든 잠금으로 남는다 */ }
      return false;
    }
  };
  const waitOrTakeOver = () => {
    if (stuck) return false;
    if (!reclaimEnded) return acquireDirLock(lock, { waitMs });
    const deadline = Date.now() + waitMs;
    while (!stuck) {
      const left = Math.max(0, deadline - Date.now());
      if (acquireDirLock(lock, { waitMs: Math.min(OWNER_RECHECK_MS, left) }) || takeOver()) return true;
      if (!left) return false;
    }
    return false;
  };
  if (!acquireDirLock(lock, { waitMs: 0 }) && !takeOver() && !waitOrTakeOver()) return null;
  const release = () => {
    if (releaseByRename) {
      if (!fs.existsSync(owner)) return;
      const released = `${lock}.released-${randomUUID()}`;
      fs.renameSync(lock, released);
      try {
        fs.unlinkSync(path.join(released, path.basename(owner)));
        fs.rmdirSync(released);
      } catch { /* 풀린 폴더가 남을 뿐이다 */ }
      return;
    }
    // 자기 주인 파일이 없으면 사람이 치웠거나 남의 잠금이다. 폴더를 건드리지 않는다.
    try { fs.unlinkSync(owner); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    fs.rmdirSync(lock);
  };
  try {
    // 잡은 시각은 여기서 적는다. 부팅 시각을 먼저 읽었으므로 부팅 → 잡음 차례가 지켜진다.
    const body = JSON.stringify({ ...self, startedAt: Date.now(), ...(purpose ? { purpose } : {}) }) + '\n';
    fs.writeFileSync(owner, body, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    // 주인 파일이 생기기 전에 실패했으면 방금 얻은 폴더는 비어 있다. rmdir은 빈 폴더만 지운다.
    try { if (fs.existsSync(owner)) release(); else fs.rmdirSync(lock); } catch { /* 원래 오류를 알린다 */ }
    throw error;
  }
  return release;
}
