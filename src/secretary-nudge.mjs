// 비서의 1차 응급처치(`kadan claude refresh --nudge`)를 사건당 1회로 묶는다(kadan/work-secretary-first-aid, 2026-12-07 kyle 승인).
// Why: 감시기 자동 재개나 다른 역할의 깨움이 이미 간 멈춤에 비서가 재개 문구를 또 넣지 않게 한다. 안 풀렸으면 사람이 본다.
// 사건 = 그 세션의 마지막 start 뒤(같은 세대) + 최근 60분(감시기 상한과 같은 창). 그 안에 감시기의 `auto-continue-resume`
// 시도 줄이나 `nudge` 표시가 붙은 send 영수증(보낸이 무관)이 있으면 보내지 않는다. 시각을 모르는 기록은 이번 사건으로 센다.
// 원장은 새로 읽지 않는다: 깨움이 대상마다 직전에 다시 읽은 배열을 한 번 훑는다. 비서가 아닌 호출자에게는 쓰지 않는다.
import { SECRETARY } from './mailbox.mjs';
import { superProfiles } from './super-role.mjs';
import { AUTO_CONTINUE_RESUME_KIND, RESUME_WINDOW_MS } from './watch-auto-continue-resume.mjs';

// 비서 = 이름이 비서이거나 시작 프로필이 secretary(깨움 대상 제외·감시기와 같은 기준). 사람 셸(역할 없음)은 아니다.
export function isSecretaryCaller(entries, role) {
  return Boolean(role) && (role === SECRETARY || superProfiles(entries).get(role) === 'secretary');
}

// 이번 사건에 이미 재개 기록이 있으면 거절 이유 글, 없으면 null.
export function priorResumeRefusal(entries, session, now) {
  const startAt = entries.findLastIndex(entry => entry.kind === 'start' && entry.session === session);
  const pid = String(entries[startAt]?.panePid);
  for (let at = entries.length - 1; at > startAt; at--) {
    const entry = entries[at];
    if (entry.session !== session) continue;
    const watched = entry.kind === AUTO_CONTINUE_RESUME_KIND && entry.phase === 'attempt' && String(entry.pid) === pid;
    if (!watched && !(entry.kind === 'send' && entry.nudge === true)) continue;
    const sentAt = Number.isFinite(entry.at) ? entry.at : Date.parse(entry.t);
    const age = now - sentAt;
    if (age >= RESUME_WINDOW_MS) continue;
    const when = Number.isFinite(age) ? `${Math.max(0, Math.floor(age / 60_000))}분 전` : '시각 모름';
    return `이번 사건에 이미 재개 기록 있음(${watched ? '감시기 자동 재개' : '앞선 깨움'}, ${when}) — ` +
      '비서는 다시 보내지 않음. 안 풀렸으면 kyle에게 보고';
  }
  return null;
}
