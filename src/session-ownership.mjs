// Why: 역할 원본 이름·현재 세대·PID를 함께 대조하여 다른 세션에 입력하거나 종료하지 않는다.
import {canonicalRoleName} from './cli-basics.mjs';
import {lateStopAt} from './lifecycle-tail.mjs';

const deny = (code, message) => {
  const error = new Error(message);
  Object.assign(error, {code, delivery:'not-sent'});
  throw error;
};

// 점·공백이 든 폴더에서 옛 `kadan super`가 정규화하지 않은 이름(`my.app-슈퍼감독`)으로 띄운 슈퍼감독의 원장 이름(2026-12-23).
// 관계표·업무·카드·우편이 모두 그 이름으로 적혀 있어, 다른 이름으로 바꿔 부르지 않고 원장에 적힌 이름을 그대로 쓴다.
// 그 세션의 마지막 시작 기록이 슈퍼감독이고, 받은 이름이 적힌 이름이거나 그 정규화한 이름일 때만 돌려준다. 아니면 null
// (다른 글자의 이름·다른 프로필은 지금처럼 이름 충돌이나 부정확한 이름으로 거절된다). 세션 주소는 sessionOf로 만든다.
export function legacySuperName(entries, role) {
  const canonical = canonicalRoleName(role), session = `kadan-${canonical}`;
  const start = entries.findLast(e => e?.kind === 'start' && e.session === session);
  if (start?.roleProfile !== 'super' || typeof start.role !== 'string' || start.role === canonical) return null;
  return canonicalRoleName(start.role) === canonical && (role === start.role || role === canonical) ? start.role : null;
}
export const sessionOf = role => `kadan-${canonicalRoleName(role)}`;

export function sessionOwner(entries, session, role) {
  let start = null, ended = false, revive = null;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (!revive && e.kind === 'revive' && e.target === role && e.result === 'started') revive = e;
    if (e.session !== session) continue;
    if (e.kind === 'stop' && !lateStopAt(entries, i)) ended = true;
    if (e.kind === 'start') { start = e; break; }
  }
  if (start?.role != null && start.role !== role) {
    deny('KADAN_ROLE_COLLISION',
      `역할 이름 충돌: ${role}의 주소 ${session}은 ${start.role}의 시작 기록입니다. 원본 역할 이름을 확인하세요`);
  }
  return {role, session, start:ended ? null : start, revive:ended ? null : revive};
}

export function assertSessionOwner(owner, currentPid, {infrastructure=false} = {}) {
  const {start, revive, session} = owner;
  const expectedPid = start?.panePid ?? start?.rottiePid;
  // 기반 프로세스는 revive로 살아나 start/PID가 없을 수 있다. stop만 이 예외를 선택한다.
  if (infrastructure && (revive || !expectedPid)) return null;
  assertSessionPid(expectedPid, currentPid, session);
  return String(expectedPid);
}

export function assertSessionPid(expectedPid, currentPid, session) {
  if (expectedPid == null || !/^\d+$/.test(String(expectedPid)) || Number(expectedPid) <= 0) {
    deny('KADAN_PID_MISSING', `시작 PID 기록 없음: ${session} — 시작 기록과 현재 세션을 확인하세요`);
  }
  if (String(currentPid) !== String(expectedPid)) {
    deny('KADAN_PID_MISMATCH',
      `이름은 같은데 다른 프로세스다 (기록 ${expectedPid} / 현재 ${currentPid}). 시작 기록과 현재 세션을 확인하세요`);
  }
}
