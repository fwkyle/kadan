import fs from 'node:fs';
import { isNotificationHold, ROLE_LOCK_BUSY } from './notification-guard.mjs';
import { recoveryLockState } from './secretary-resume.mjs';

// 입력 보호로 알림이 밀린 횟수를 받는 창(역할) 단위로 센다(2026-10-13 [kyle]).
// 3번 연속이면 사용자에게 알리고, 5번 연속이면 넣는다. 보호가 30초인 창은 입력 보호를 건너뛰고,
// 슈퍼감독 창은 마지막 사람 입력 뒤 30초는 기다린다(2026-10-22 [kyle] 결정 B; 규칙은 notification-guard의 forcedIdleMsFor). 카운터는 메모리에만 두며
// 감시기를 다시 시작하면 0부터 센다.
export const NOTIFY_WARN_AT = 3;
export const NOTIFY_FORCE_AT = 5;

export const notifyHeldAlertId = role => `notify-held:${role}`;

// 주인이 살아 있지 않은 역할 잠금이 남아 같은 창의 알림이 이만큼 연속 막히면 직속 상위에게 알린다. 위의 입력 보호 횟수와 따로 센다.
export const LOCK_WARN_AT = 3;
// 남은 잠금의 주인 상태. 잠금이 이미 풀렸으면 null이다(recoveryLockState는 없는 잠금도 'unknown'으로 답한다).
function leftLockState(lock) {
  try { fs.lstatSync(lock); } catch { return null; }
  return recoveryLockState(lock).state;
}

export class NotifyHoldTracker {
  constructor({record = () => {}, lockState = leftLockState} = {}) {
    this.record = record;
    this.lockState = lockState;
    this.lockStreaks = new Map(); // role -> {count, lockPath, state, since}
    this.lockedNow = new Map(); // role -> 이번 주기에 막은 잠금의 경로
    this.cycleEnded = true;
    this.streaks = new Map(); // role -> {count, code, message, since, copyModeStuck?}
    this.heldNow = new Map();
    this.sentNow = new Set();
    this.forcedNow = new Set();
  }

  // 한 주기의 시작. 이번 주기에 밀린 창·전달된 창을 새로 모은다.
  beginCycle() {
    // 끝까지 돌지 못한 주기(관찰 실패 등)가 끼었으면 연속이 아니다: 아직 알리지 않은 잠금 막힘은 처음부터 센다. 이미 알린 것은 둔다.
    if (!this.cycleEnded) for (const [role, s] of this.lockStreaks) if (s.count < LOCK_WARN_AT) this.lockStreaks.delete(role);
    this.cycleEnded = false;
    this.heldNow = new Map();
    this.lockedNow = new Map();
    this.sentNow = new Set();
    this.forcedNow = new Set();
  }

  // 이 창에 알림이 밀리는 중인가(이번 주기에 밀렸거나 이전 주기부터 이어짐). 판정 소비자용 읽기 전용이다.
  isHeld(role) { return this.heldNow.has(role) || this.streaks.has(role); }

  // 이 창은 이미 5번 연속 밀렸다 — 넣을 차례다(입력 보호는 건너뛰거나, 슈퍼감독 창은 30초로 줄인다).
  forced(role) { return (this.streaks.get(role)?.count ?? 0) >= NOTIFY_FORCE_AT; }

  // 붙여넣기 직전 검사에 넘길 값. 강제 차례면 force 표시를 달아 바닥이 forcedIdleMsFor 규칙으로 입력 보호를 줄이거나 건너뛰게 한다.
  // guard를 아예 빼면 바닥이 카드 전송용 검사로 바뀌므로 빼지 않는다. 생존·PID 대조·복사 모드 확인은
  // guardedSend가 그대로 한다. tmux 복사 모드는 바닥 send가 강제 차례에 한해 해제·재확인하고, herdr의 승인 대기·기록보기 확인은 남는다.
  guardFor(role, guard) {
    if (!this.forced(role)) return guard;
    this.forcedNow.add(role);
    return {...guard, force: true};
  }

  // 입력 보호에 걸려 못 넣었다. 보호 때문이 아닌 오류는 밀림으로 세지 않는다.
  held(role, error) {
    if (!role || !error) return;
    const code = error.code ?? 'KADAN_NOTIFY_HOLD';
    this.heldNow.set(role, {code, message: error.message ?? ''});
  }

  // 입력 보호 오류인지 보고 센다. 처리한 오류는 그대로 다시 던지도록 호출자가 맡는다.
  // 역할 잠금을 못 얻은 것은 사람 입력과 무관하다: 여기에 세면 5번째에 입력 보호를 건너뛰게 된다. 따로 세어(endLockCycle) 알리기만 한다.
  heldIfGuard(role, error) {
    if (!isNotificationHold(error)) return;
    if (error.code !== ROLE_LOCK_BUSY) this.held(role, error);
    else if (role && error.lockPath) this.lockedNow.set(role, error.lockPath);
  }

  // 실제 전송이 실패했다. 강제 차례인데도 복사 모드로 거절됐으면 해제가 안 되는 창이다: 사람이 빠져나올 때까지 사전 확인이
  // 보류로 답해, 순회마다 해제를 되풀이하고 원장에 쓰지 않게 한다(KDN-TODO-794).
  sendFailed(role, error) {
    this.heldIfGuard(role, error);
    const streak = this.forcedNow.has(role) && error.code === 'KADAN_PANE_IN_MODE' ? this.streaks.get(role) : null;
    if (streak && error.delivery === 'not-sent') streak.copyModeStuck = true;
  }
  copyModeStuck(role) { return this.streaks.get(role)?.copyModeStuck === true; }
  copyModeLeft(role) { delete this.streaks.get(role)?.copyModeStuck; }

  delivered(role, receipt) {
    if (!role) return;
    this.sentNow.add(role);
    if (this.forcedNow.has(role)) {
      const streak = this.streaks.get(role);
      this.record({kind: 'watch-notify-forced', by: 'watch', role, count: streak?.count ?? NOTIFY_FORCE_AT,
        code: streak?.code ?? null, reason: streak?.message ?? null, since: streak?.since ?? null,
        ...(receipt?.copyModeReleased ? {copyModeReleased: true} : {}), t: new Date().toISOString()});
    }
  }

  // 주기 끝. 이번 주기에 밀렸고 전달은 못 한 창만 +1, 나머지는 0으로 되돌린다.
  endCycle(now) {
    this.cycleEnded = true;
    this.endLockCycle(now);
    for (const [role, held] of this.heldNow) {
      if (this.sentNow.has(role)) { this.streaks.delete(role); continue; }
      const previous = this.streaks.get(role);
      this.streaks.set(role, {count: (previous?.count ?? 0) + 1, code: held.code, message: held.message,
        since: previous?.since ?? new Date(now).toISOString(),
        ...(previous?.copyModeStuck ? {copyModeStuck: true} : {})});
    }
    // 강제로 넣으려다 입력 보호 밖의 이유로 실패했다면 전달도 "보낼 것 없음"도 아니다. 횟수를 유지한다.
    for (const role of [...this.streaks.keys()]) {
      if (!this.heldNow.has(role) && !(this.forcedNow.has(role) && !this.sentNow.has(role))) this.streaks.delete(role);
    }
  }

  // 남은 잠금에 막힌 창만 +1. 산 주인의 잠금은 곧 풀리므로 세지 않는다. 상태는 주기 끝에 본다: 잠깐 지나간 잠금을 남은 것으로 보지 않는다.
  // 이미 알린 창은 보낼 것이 없는 주기에도 그 잠금이 남아 있는 동안 연 채로 둔다(같은 잠금으로 다시 울리지 않게).
  // 원장이 10배여도 읽지 않는다. 막힌 창마다 잠금 기록 하나와 프로세스 확인 한 번이다.
  endLockCycle(now) {
    for (const role of new Set([...this.lockStreaks.keys(), ...this.lockedNow.keys()])) {
      const previous = this.lockStreaks.get(role), blocked = this.lockedNow.has(role);
      const lockPath = this.lockedNow.get(role) ?? previous.lockPath;
      const watching = !this.sentNow.has(role) && (blocked || previous.count >= LOCK_WARN_AT);
      const state = watching ? this.lockState(lockPath) : null;
      if (state == null || state === 'alive') { this.lockStreaks.delete(role); continue; }
      this.lockStreaks.set(role, {count: (previous?.count ?? 0) + (blocked ? 1 : 0), lockPath, state,
        since: previous?.since ?? new Date(now).toISOString()});
    }
  }

  // 남은 잠금에 3번 이상 연속 막힌 창의 열린 경보. 직속 상위에게만 가고 사용자에게는 가지 않는다(watch.mjs explainAlertRoute).
  // 내기 직전에 다시 본다: 지난 주기 뒤로 전달됐거나 잠금이 비었거나 산 주인이 잡았으면 횟수를 지우고 내지 않는다.
  lockAlerts() {
    for (const [role, s] of this.lockStreaks) {
      if (s.count < LOCK_WARN_AT) continue;
      const state = this.sentNow.has(role) ? null : this.lockState(s.lockPath);
      if (state == null || state === 'alive') this.lockStreaks.delete(role); else s.state = state;
    }
    return [...this.lockStreaks].filter(([, s]) => s.count >= LOCK_WARN_AT).map(([role, s]) => ({
      id: `lock-blocked:${role}`, kind: '잠금막힘', level: 'AMBER', role,
      holdCount: s.count, holdCode: ROLE_LOCK_BUSY, heldSince: s.since, lockPath: s.lockPath, lockState: s.state,
    }));
  }

  // 감시기를 다시 켰을 때 원장에 열려 있던 잠금막힘을 잇는다. 잠금이 풀렸으면 위 lockAlerts가 지워 평소처럼 닫힌다.
  adoptLockAlert({role, lockPath, lockState, holdCount, heldSince}) {
    if (!role || !lockPath) return;
    const count = Math.max(holdCount ?? 0, LOCK_WARN_AT);
    this.lockStreaks.set(role, {count, lockPath, state: lockState, since: heldSince});
  }

  // 잠금막힘 경보를 보낼 때 쓰는 셈. 받는 상위 창의 입력 보호 횟수에 더하지도, 그 창에 강제로 넣지도 않는다: 이 경보 하나 때문에
  // 사용자 알림(알림밀림)이나 복사 모드 해제가 생기지 않게 한다. 상위 창 자신의 잠금에 막힌 것은 그대로 센다.
  lockAlertView() {
    const lockOnly = (role, error) => { if (error.code === ROLE_LOCK_BUSY) this.heldIfGuard(role, error); };
    return {guardFor: (_role, guard) => guard, forced: () => false, copyModeStuck: () => false, copyModeLeft() {}, delivered() {},
      heldIfGuard: lockOnly, sendFailed: lockOnly};
  }
  // 일반 알림이 강제로 들어갈 차례인 창이면 그 보류 사유. 잠금막힘은 그 차례에 끼지 않고 일반 알림이 들어간 뒤에 간다
  // (강제 없이 또 확인하면 herdr의 화면 안정 기록이 지워져 그 강제 차례가 밀린다).
  forcedHold(role) {
    if (!this.forced(role)) return null;
    const {code, message} = this.streaks.get(role);
    return Object.assign(new Error(message), {code, delivery: 'not-sent'});
  }

  // 3번 이상 이어진 창의 열린 경보. 사용자에게만 간다. 같은 연속 구간에서는 id가 같아 한 번만 울린다.
  // session을 달지 않는다 — 달면 작업 감시 범위 밖 역할(감독·카드 없는 창)의 경보를 감시 제외로 닫아 매 주기 다시 울린다.
  // excluded(role): 경보만 빼는 역할(자유 세션 solo — 사람이 계속 치는 창이라 자주 밀린다). 연속 횟수와 5번째의 강제 넣기는 그대로다.
  alerts(excluded = () => false) {
    return [...this.streaks].filter(([role, s]) => s.count >= NOTIFY_WARN_AT && !excluded(role)).map(([role, s]) => ({
      id: notifyHeldAlertId(role), kind: '알림밀림', level: 'AMBER', role,
      holdCount: s.count, holdCode: s.code, heldSince: s.since,
    }));
  }
}
