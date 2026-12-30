// 폴더 잠금(mkdir). 지금은 runner-settings·secretary-resume·watch-report가 쓴다(저장소 잠금은 SQLite 트랜잭션). 남이 쓰는 중이면 잠깐 기다렸다가 다시 얻는다(2026-10-08 [kyle]:
// 감독이 작업자 5명을 동시에 띄우자 즉시 포기한 쪽이 세션만 남고 시작 기록이 빠졌다). 예산 안에 못 얻으면
// 기존처럼 실패한다. 멈춘 잠금은 지우지 않는다 — 원인을 모르는 잠금은 사람이 확인한다.
// 주인을 적는 잠금은 아래 acquireOwnedDirLock이 따로 맡는다(복원 잠금만 쓴다). acquireDirLock의 동작은 그대로다.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {pidAlive, pidReused} from './pid-alive.mjs';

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
// 잠금 폴더 안에 owner-<고유 번호>.json({pid, bootTimeMs, startedAt}) 한 개를 둔다. 재부팅으로 주인이 사라진 잠금만 되찾는다.
// 부팅 시각은 조금씩 흔들린다(Linux는 지금 시각 - 켜진 시간, macOS도 시계를 고치면 바뀐다). 이만큼보다 더 앞설 때만 지난 부팅으로 본다.
export const BOOT_MARGIN_MS = 60_000;
const OWNER_FILE = /^owner-[0-9a-f-]{36}\.json$/;

// 잠금에 적힌 주인이 지난 부팅의 것이 확실하면 그 주인 파일의 경로, 아니면 null.
// 주인 없음(옛 빈 폴더)·깨짐·다른 파일이 섞임·부팅 시각 모름·같은 부팅·미래·산 프로세스는 모두 null이다.
function deadBootOwner(lock, bootTimeMs) {
  try {
    const names = fs.readdirSync(lock);
    if (names.length !== 1 || !OWNER_FILE.test(names[0])) return null;
    const file = path.join(lock, names[0]);
    const {pid, bootTimeMs: ownerBoot, startedAt} = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(ownerBoot) || !Number.isFinite(bootTimeMs)
      || ownerBoot + BOOT_MARGIN_MS >= bootTimeMs) return null;
    return pidAlive(pid) && !pidReused(pid, startedAt) ? null : file;
  } catch { return null; }
}

// 얻으면 푸는 함수, 예산 안에 못 얻으면 null.
// bootTime(): 이번 부팅 시각(ms, 모르면 NaN). discard(파일, 원래 이름): 그 파일을 휴지통으로 옮긴다. 못 옮기면 던진다.
// 되찾기는 폴더가 아니라 주인 파일의 이름을 바꾸는 것(rename)으로 겨룬다. 파일 이름이 잠금마다 달라서, 판단한 뒤 다른 쪽이 먼저 되찾아
// 새로 잡았으면 바꿀 파일이 없어 실패한다 — 새 주인의 잠금을 건드릴 길이 없다. 이긴 쪽만 옛 기록을 옮기고 비워진 폴더를 그대로 이어받는다.
// 지우기(unlink)로 겨루지 않는다: macOS는 같은 파일을 동시에 지운 여럿에게 모두 성공을 준다(2026-12-31 실측, 300판 중 299판).
// 옮기지 못하면 원래 이름으로 되돌린다. 이 사이에 죽으면 모르는 파일이 든 잠금으로 남아 사람이 확인한다.
export function acquireOwnedDirLock(lock, { waitMs = LOCK_WAIT_MS, bootTime, discard }) {
  let bootTimeMs = NaN;
  try { bootTimeMs = bootTime(); } catch { /* 모름: 되찾지 않고, 이 잠금도 되찾을 수 없는 것으로 남는다 */ }
  const takeOver = () => {
    const stale = deadBootOwner(lock, bootTimeMs);
    if (!stale) return false;
    const claimed = path.join(lock, `claimed-${randomUUID()}.json`);
    try { fs.renameSync(stale, claimed); } catch { return false; }
    try { discard(claimed, path.basename(stale)); return true; }
    catch { try { fs.renameSync(claimed, stale); } catch { /* 모르는 파일이 든 잠금으로 남는다 */ } return false; }
  };
  if (!acquireDirLock(lock, { waitMs: 0 }) && !takeOver() && !acquireDirLock(lock, { waitMs })) return null;
  const owner = path.join(lock, `owner-${randomUUID()}.json`);
  const release = () => {
    // 자기 주인 파일이 없으면 사람이 치웠거나 남의 잠금이다. 폴더를 건드리지 않는다.
    try { fs.unlinkSync(owner); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    fs.rmdirSync(lock);
  };
  try {
    const body = JSON.stringify({ pid: process.pid, bootTimeMs, startedAt: Date.now() }) + '\n';
    fs.writeFileSync(owner, body, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    try { release(); } catch { /* 원래 오류를 알린다 */ }
    throw error;
  }
  return release;
}
