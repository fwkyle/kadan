// 추가 검수자 목록이 있을 때 동시에 뜨는 검수자끼리(검수자 1 포함) 같은 모델을 고르지 않게 하는 짧은 예약.
// Why: 검수자-2·검수자-3을 동시에 띄우면 둘 다 아직 원장에 없는 서로를 못 봐 같은 모델을 골랐다(2라운드 검수 d604a3d9-1).
// 방식: 원장을 미리 읽고 → 짧은 폴더 잠금 안에서 (그 뒤 붙은 줄만 이어 읽기·쓰는 모델 모으기 + 이 예약 파일의 살아 있는 예약) → 고르기
// → 고른 모델을 예약 → 잠금 해제.
// 창·로티를 띄우는 동안은 잠금을 쥐지 않는다. 예약은 시작 기록(appendLedger)을 남긴 직후 지우고, 프로세스가 죽거나 끝나도
// 30초가 지나거나 예약한 PID가 없으면 무시한다(별도 청소 없이 다음 예약 때 걸러진다).
import fs from 'node:fs';
import path from 'node:path';
import {acquireDirLock} from './dir-lock.mjs';
import {activeReviewerModels, floorIdentityOf, isExtraReviewerRole, reviewerBoard, reviewerLaunch, reviewerLaunchExtra} from './reviewer-launch.mjs';

const FILE = '.extra-reviewer-picks.json';
const LOCK = '.extra-reviewer-pick-lock';
export const PICK_TTL_MS = 30_000;
// 원장 DB 전체 읽기는 잠금 밖에서 끝내고 잠금 안에서는 새로 붙은 줄만 읽는다. 이미 읽은 사건을 메모리에서 훑는 일은 잠금 안에 남아
// 원장 크기에 비례한다. 동시 시작 여럿이 줄을 서도 포기하지 않을 만큼 기다린다.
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

// 저장하다 죽은 프로세스가 남긴 임시 파일을 치운다. 잠금 안에서만 부르고, 이 예약 파일의 임시 이름이면서 PID가 죽은 것만 지운다.
function sweepDeadTemps(home) {
  for (const name of fs.readdirSync(home)) {
    const pid = name.startsWith(`${FILE}.`) && /^\.([1-9]\d*)\.tmp$/u.exec(name.slice(FILE.length))?.[1];
    if (!pid || pidAlive(Number(pid))) continue;
    try { fs.unlinkSync(path.join(home, name)); } catch { /* 못 지우면 다음 예약 때 다시 본다 */ }
  }
}

const held = [];
let exitHooked = false;

// pick(reserved)가 고른 선택({model, …})을 돌려준다. reserved는 같은 판·같은 작업자의 살아 있는 예약 Map(모델 → 역할)이다.
// pick이 던지면 예약하지 않는다.
export function reserveExtraReviewerPick({home, role, workerRole, board, pick, now = Date.now}) {
  return withPickLock(home, () => {
    sweepDeadTemps(home);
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

// `start --for`(--as 없음)의 검수자 고르기. 추가 검수자 목록이 있으면 검수자 1도 둘째 이상과 같은 잠금 안에서 고르고 예약한다:
// 둘을 동시에 띄우면 서로의 시작 기록이 아직 없어 같은 모델을 골랐다(KDN-TODO-090).
// 검수자 1은 함께 뜨는 둘째 이상 검수자의 모델만 피한다: 살아 있는 예약과, 첫 읽기 뒤에 시작 기록을 남기고 예약을 푼 것.
// 첫 읽기 전부터 떠 있던 검수자의 모델은 지금처럼 보지 않는다(차례로 띄울 때의 값이 바뀌지 않는다).
// seen은 명령이 원장을 처음 읽었을 때의 길이다(start.mjs). 여기서 다시 읽기 전에 뜬 검수자도 함께 뜬 것으로 본다. 없으면 여기의 첫 읽기가 기준이다.
// readEntries는 이어 읽는 읽개여야 한다(read-ahead.mjs): 잠금 전에 한 번 읽어 두고 잠금 안에서는 그 뒤에 붙은 줄만 읽는다(KDN-TODO-092).
export function pickReviewerLaunch({home, role, settings, readEntries, floor, workerRole, workerSession, currentPid, preset, seen}) {
  const picking = {settings, workerRole, workerSession, currentPid, preset}, board = reviewerBoard(role);
  const before = readEntries(), known = seen ?? before.length;
  if (!(settings?.extraReviewers?.length > 0)) return reviewerLaunch({...picking, entries: before});
  const active = entries => activeReviewerModels({entries, selfRole: role, board, workerRole, identityOf: floorIdentityOf(floor)});
  return reserveExtraReviewerPick({home, role, workerRole, board, pick: reserved => {
    const entries = readEntries();
    if (!isExtraReviewerRole(role)) {
      const joining = [...active(entries.slice(known)), ...reserved].filter(([, by]) => isExtraReviewerRole(by));
      return reviewerLaunch({...picking, entries, reservedModels: new Map(joining)});
    }
    const usedModels = active(entries);
    for (const [model, by] of reserved) if (!usedModels.has(model)) usedModels.set(model, by);
    return reviewerLaunchExtra({...picking, entries, usedModels});
  }});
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
