// 추가 검수자 목록에서 모델을 고를 때 동시에 뜨는 다른 검수자와 같은 모델을 고르지 않게 하는 짧은 예약.
// Why: 검수자-2·검수자-3을 동시에 띄우면 둘 다 아직 원장에 없는 서로를 못 봐 같은 모델을 골랐다(2라운드 검수 d604a3d9-1).
// 방식: 짧은 폴더 잠금 안에서 (원장 읽기·쓰는 모델 모으기 + 이 예약 파일의 살아 있는 예약) → 고르기 → 고른 모델을 예약 → 잠금 해제.
// 창·로티를 띄우는 동안은 잠금을 쥐지 않는다. 예약은 시작 기록(appendLedger)을 남긴 직후 지우고, 프로세스가 죽거나 끝나도
// 30초가 지나거나 예약한 PID가 없으면 무시한다(별도 청소 없이 다음 예약 때 걸러진다).
import fs from 'node:fs';
import path from 'node:path';
import {acquireDirLock} from './dir-lock.mjs';
import {reviewerBoard} from './reviewer-launch.mjs';

const FILE = '.extra-reviewer-picks.json';
const LOCK = '.extra-reviewer-pick-lock';
export const PICK_TTL_MS = 30_000;
// 잠금 안에서 원장을 한 번 읽는다(합성 원장 측정: 1천 줄당 약 2.3ms, 7만 줄이면 약 0.2초). 동시 시작 여럿이 줄을 서도 포기하지 않을 만큼 기다린다.
const LOCK_WAIT_MS = 10_000;
// 이보다 오래 남은 잠금은 쥔 프로세스가 죽은 것이다(정상 보유는 1초 안쪽이라 훨씬 넉넉하게 잡는다).
export const STALE_LOCK_MS = 60_000;

const pidAlive = pid => {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
};

// 잠금은 몇 밀리초만 쥔다. 30초 넘게 남은 잠금은 쥔 프로세스가 죽은 것이라 치우고 다시 얻는다.
function withPickLock(home, fn) {
  const lock = path.join(home, LOCK);
  try {
    if (Date.now() - fs.statSync(lock).mtimeMs > STALE_LOCK_MS) fs.rmdirSync(lock);
  } catch { /* 잠금이 없거나 이미 풀렸다 */ }
  if (!acquireDirLock(lock, {waitMs: LOCK_WAIT_MS})) throw new Error('검수자 시작 거절: 추가 검수자 예약 잠금을 얻지 못했다 — 잠시 뒤 다시 시도');
  try { return fn(); } finally { try { fs.rmdirSync(lock); } catch { /* 이미 없음 */ } }
}

function load(home, now) {
  let list = [];
  try {
    const value = JSON.parse(fs.readFileSync(path.join(home, FILE), 'utf8'));
    if (Array.isArray(value)) list = value;
  } catch { /* 없거나 깨졌으면 예약 없음으로 본다 */ }
  return list.filter(pick => typeof pick?.role === 'string' && typeof pick.model === 'string' && Number.isInteger(pick.pid)
    && Number.isFinite(pick.at) && now - pick.at < PICK_TTL_MS && now >= pick.at - 1000 && pidAlive(pick.pid));
}

function save(home, list) {
  const file = path.join(home, FILE), tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(list));
  fs.renameSync(tmp, file);
}

const held = [];
let exitHooked = false;

// pick(reserved)가 고른 선택({model, …})을 돌려준다. reserved는 같은 판·같은 작업자의 살아 있는 예약 Map(모델 → 역할)이다.
// pick이 던지면 예약하지 않는다.
export function reserveExtraReviewerPick({home, role, workerRole, board, pick, now = Date.now}) {
  return withPickLock(home, () => {
    const at = now();
    const others = load(home, at).filter(item => item.role !== role);
    const reserved = new Map();
    for (const item of others) {
      if ((board && reviewerBoard(item.role) === board) || (workerRole && item.workerRole === workerRole)) {
        if (!reserved.has(item.model)) reserved.set(item.model, item.role);
      }
    }
    const selection = pick(reserved);
    save(home, [...others, {role, workerRole, model: selection.model, pid: process.pid, at}]);
    held.push({home, role});
    if (!exitHooked) { exitHooked = true; process.once('exit', releaseExtraReviewerPicks); }
    return selection;
  });
}

// 이 프로세스가 한 예약을 지운다(시작 기록을 남긴 직후·실패로 끝날 때). 지울 것이 없으면 아무 일도 하지 않는다.
export function releaseExtraReviewerPicks() {
  while (held.length > 0) {
    const {home, role} = held.pop();
    try {
      withPickLock(home, () => {
        const mine = item => item.role === role && item.pid === process.pid;
        let list = [];
        try { list = JSON.parse(fs.readFileSync(path.join(home, FILE), 'utf8')); } catch { return; }
        if (Array.isArray(list)) save(home, list.filter(item => !mine(item)));
      });
    } catch { /* 예약은 30초 뒤 저절로 무시된다 */ }
  }
}
