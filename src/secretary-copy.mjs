// kyle에게 새 경보 알림이 나갈 때 비서 우편함에 남기는 짧은 사본(로티 비서 탭에서 보이게). 규칙·표는 docs/user-notify.md "비서 우편함 사본".
// 기준: 사본 수 = 이번 notifyUser 호출이 kyle에게 실제로 새 경보 알림(디코·맥 대체·시스템 알림)을 낸 횟수. 결과가 duplicate/skipped(정책 비대상)면 0통, 그 밖에는 호출 1번에 1통이다. 중복 억제는 원 알림의 것을 그대로 따르고 사본 쪽에 따로 두지 않는다. 원 경보의 결과·기록은 건드리지 않는다.
import {Mailbox, SECRETARY} from './mailbox.mjs';
import {postPolicy, NO_SECRETARY_COPY_KINDS, NO_SECRETARY_COPY_TOP_KIND} from './notify-policy.mjs';

// 비서가 읽는 경보(kyle 알림 사본·비서에게 직접 온 감시 경보)에 같이 붙는 경계 문장.
export const SECRETARY_AID_BOUNDARY = '단순 멈춤이면 비서 지침의 응급처치 절차' +
  '(사건당 1회 `KADAN_ROLE=비서 kadan claude refresh --nudge --role <역할>`)만 하고, ' +
  '그 밖의 복구·발령은 하지 마세요.';
export const SECRETARY_COPY_NOTE = 'kyle에게 간 경보의 사본입니다. 상태를 확인해 한 줄로 요약하세요. ' +
  SECRETARY_AID_BOUNDARY;
// opts.targetRoles: 경보가 가리키는 역할들(계정 창 묶음은 여럿). 비서만 가리키면 사본이 없다 — kyle이 비서 탭에서 이미 본다.
export function shouldCopyToSecretary(opts, result) {
  if (opts.kind !== 'alert' || result.duplicate || result.skipped) return false;
  // 슈퍼 먼저 경보의 kyle 대체·넘김·재시도 호출: 알림이 어디로도 못 나갔으면(error) 사본을 남기지 않는다.
  // 나중에 다시 보내 실제로 나간 호출이 사본 1통을 남긴다(사본 수 = 실제로 나간 알림 수).
  if (opts.copyOnlyIfSent === true && result.error) return false;
  if (!postPolicy(opts).post) return false;
  if (NO_SECRETARY_COPY_KINDS.has(opts.alertKind)) return false;
  if (opts.alertKind === NO_SECRETARY_COPY_TOP_KIND && opts.topSupervisor === true) return false;
  const roles = opts.targetRoles;
  return !(Array.isArray(roles) && roles.length > 0 && roles.every(role => role === SECRETARY));
}

// 경보 1건당 사본 1건 append(경보 수에 비례). 실패는 던지지 않고 한 줄만 남긴다.
export function copyToSecretary(message, opts, result, {home, warn = line => process.stderr.write(line)} = {}) {
  if (!shouldCopyToSecretary(opts, result)) return;
  try {
    new Mailbox(home, SECRETARY).sendUnlinked({by: 'watch', category: 'report', message: `${message}\n\n${SECRETARY_COPY_NOTE}`});
  } catch (error) {
    try { warn(`kadan: 비서 우편함 사본 실패(${String(error.message).slice(0, 120)})\n`); } catch { /* 출력도 막히면 조용히 */ }
  }
}
