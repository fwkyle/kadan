// 비서 1차 응급처치(kadan/work-secretary-first-aid, 2026-12-07 kyle 승인)의 재개 보호.
// Why: 단순 멈춤은 비서가 한 번만 깨운다. 감시기와 비서가 서로의 시도를 못 보면 같은 멈춤에 두 번 보내므로,
// 비서의 `claude refresh --nudge`도 감시기와 같은 `auto-continue-resume` 줄(by=비서 역할)을 쓰고 읽는다.
// 같은 멈춤 = 세션 + 시작 세대(PID·세대 첫 start 시각) + 입력창 위 글의 지문. 같은 멈춤은 시간과 무관하게 1회다.
// 비서가 풀어 준 뒤 60분 안에 같은 종류로 다시 뜬 멈춤도 그 사이 새 지시·완료가 없으면 같은 멈춤이다(KDN-TODO-526, stopKind).
// 새 멈춤은 보내되 같은 세션의 시도가 최근 60분에 SESSION_RESUMES_PER_WINDOW번이면 재발로 보고 멈춘다(감시기와 합산).
// 시도 줄을 쓰지 않는 보낸이(슈퍼·사람)의 깨움 영수증은 화면을 모르므로 같은 세대 60분 동안 막는다.
// 원장이 10배면: 처음 판정은 runNudge가 이미 읽은 배열을 훑고, 키 직전 재확인 최대 3번은 이 종류의 줄만 읽는다
// (readRecoveryLedger — 종류 색인 idx_events_system_kind로 골라 그 종류의 행 수에 비례).
import { choiceDialog } from './choice-dialog.mjs';
import { CLAUDE_LOGIN_TIMEOUT, claudeLimitLine } from './claude-limit-line.mjs';
import { claudeLimitMenu, hasLimitMenuText } from './claude-limit-menu.mjs';
import { hasLaunchCmd } from './lifecycle-tail.mjs';
import { SECRETARY } from './mailbox.mjs';
import { superProfiles } from './super-role.mjs';
import { readStatusLine } from './watch-status-line.mjs';
import {
  AUTO_CONTINUE_RESUME_KIND as KIND, RESUME_WINDOW_MS, SESSION_RESUMES_PER_WINDOW, instructedSince, rowAt, sameStop,
  screenFingerprint, secretaryRelease, stopKindOf,
} from './watch-auto-continue-resume.mjs';

export function isSecretaryCaller(entries, role) {
  return Boolean(role) && (role === SECRETARY || superProfiles(entries).get(role) === 'secretary');
}

// 지금 세대를 연 start. 감시기(watch-roles.mjs)와 같이, 살아 있는 세션을 다시 연 start(명령 없음, 같은 PID·역할·바닥)는
// 세대를 새로 열지 않는다. 명령 있는 start는 PID가 같아도 새 세대다.
function generationStart(entries, session) {
  let first = null;
  for (const entry of entries) {
    if (entry?.session !== session) continue;
    if (entry.kind === 'stop') first = null;
    if (entry.kind !== 'start') continue;
    const reused = first && !hasLaunchCmd(entry) && String(entry.panePid ?? '') !== ''
      && String(entry.panePid) === String(first.panePid) && first.role === entry.role
      && (first.floor ?? 'tmux') === (entry.floor ?? 'tmux');
    if (!reused) first = entry;
  }
  return first;
}

export const generationStartedAt = (entries, session) => generationStart(entries, session)?.t ?? null;

const LOGIN_REFUSAL = '로그인 만료(/login 필요) — 비서는 보내지 않음. kyle에게 보고';
const loginExpired = screen => CLAUDE_LOGIN_TIMEOUT.test(claudeLimitLine(screen)?.line ?? '');
const REPORT = ' — 비서는 보내지 않음. 안 풀렸으면 kyle에게 보고';

const SAME_STOP_REFUSAL = `이번 멈춤에 이미 재개 시도 있음(감시기 또는 비서)${REPORT}`;
// 비서가 최근에 풀어 준 같은 종류의 멈춤이고, 그 사이 새 지시·완료가 없었는가. rows는 재개 줄, entries는 발령·완료가 든 원장이다.
const releasedAlready = (rows, entries, base) => {
  const release = secretaryRelease(rows, base, base.stopKind);
  return Boolean(release) && !instructedSince(entries, base.role, rowAt(release));
};

function priorRefusal(entries, base) {
  const mine = entries.filter(entry => entry?.session === base.session);
  const attempts = mine.filter(entry => entry.kind === KIND && entry.phase === 'attempt');
  const left = mine.filter(entry => entry.kind === KIND && entry.afterFingerprint);
  if ([...attempts, ...left].some(row => sameStop(row, base))
    || releasedAlready(mine.filter(entry => entry.kind === KIND), entries, base)) return SAME_STOP_REFUSAL;
  // 시각을 못 읽는 줄은 최근으로 본다(실패 닫힘).
  const recent = row => !(base.at - rowAt(row) >= RESUME_WINDOW_MS);
  if (attempts.filter(recent).length >= SESSION_RESUMES_PER_WINDOW) {
    return `최근 60분에 이 세션 재개 시도 ${SESSION_RESUMES_PER_WINDOW}번(재발)${REPORT}`;
  }
  const opened = entries.indexOf(generationStart(entries, base.session));
  const nudged = entries.slice(opened + 1).some(entry => entry.session === base.session && entry.kind === 'send'
    && entry.nudge === true && entry.by !== base.by && !isSecretaryCaller(entries, entry.by) && recent(entry));
  return nudged ? `이번 사건에 이미 앞선 깨움 있음(최근 60분)${REPORT}` : null;
}

// runNudge의 보호. claim은 어떤 키보다 먼저 시도 줄을 쓰고(못 쓰면 보내지 않는다), assert는 키 직전에 다시 보고,
// finish는 결과 줄을 남긴다. readRows는 이 종류의 줄을 새로 읽는다.
export function secretaryGuard({ by, readRows, record }) {
  return {
    claim({ entries, session, role, pid, screen, at }) {
      if (loginExpired(screen)) return { refusal: LOGIN_REFUSAL };
      const base = { kind: KIND, by, role, session, pid: String(pid),
        startedAt: generationStartedAt(entries, session), fingerprint: screenFingerprint(screen),
        stopKind: stopKindOf(screen), at };
      const prior = priorRefusal(entries, base);
      if (prior) return { refusal: prior };
      try { record({ ...base, phase: 'attempt' }); }
      catch (error) { return { refusal: `재개 시도 기록 실패 — 보내지 않음: ${error.message}` }; }
      // 같은 멈춤의 시도 줄이 내 것 하나만 보여야 통과한다. 남의 줄이 있으면 누가 그새 맡았고, 내 줄이 없으면 못 읽은
      // 것이다(실패 닫힘). Escape로 화면이 바뀌었으면 지금 화면의 지문도 같은 멈춤이다.
      const own = row => row.by === base.by && row.at === base.at;
      const matching = latest => {
        const keys = [base, { ...base, fingerprint: screenFingerprint(latest) }];
        return readRows().filter(row => row.kind === KIND && (row.phase === 'attempt' || row.afterFingerprint)
          && keys.some(key => sameStop(row, key)));
      };
      // 메뉴를 닫자 다른 종류의 멈춤이 드러났으면 그 종류로도 앞선 비서 시도를 본다(이번 시도의 줄은 뺀다).
      // 발령·완료는 claim이 받은 원장에서 본다: 이 확인 때문에 원장을 더 읽지 않는다.
      const uncovered = latest => {
        const stopKind = stopKindOf(latest);
        return stopKind !== base.stopKind && releasedAlready(readRows().filter(row => row.kind === KIND && !own(row)),
          entries, { ...base, stopKind });
      };
      const claim = {
        assert(latest) {
          const rows = loginExpired(latest) ? null : matching(latest);
          const mine = rows?.filter(row => own(row) && row.phase === 'attempt').length;
          const reason = rows === null ? LOGIN_REFUSAL
            : mine > 1 || rows.some(row => !own(row)) ? `그새 같은 멈춤에 다른 재개 시도가 기록됨${REPORT}`
            : mine < 1 ? `내 재개 시도 줄을 원장에서 다시 읽지 못함${REPORT}`
            : uncovered(latest) ? SAME_STOP_REFUSAL : null;
          if (reason) throw Object.assign(new Error(reason), { delivery: 'not-sent' });
        },
        // Escape로 드러난 화면도 다음 키 전에 같은 멈춤으로 남긴다(감시기가 새 지문으로 따로 보내지 않게). 못 쓰면 던진다.
        // 시도 줄이 아니라서 상한에는 세지 않는다.
        escaped(screen) {
          const after = screenFingerprint(screen);
          if (after !== base.fingerprint) {
            record({ ...base, phase: 'escaped', afterFingerprint: after, stopKind: stopKindOf(screen) });
          }
        },
        // 붙여넣기와 Enter 사이. 선택 창·한도 메뉴·일하는 표시가 떴거나 입력창 위 글이 붙여넣기 직전(ready)과 다르면
        // Enter를 누르지 않는다. 로그인 만료 줄이 뜨면 위 글이 달라진다. 못 읽은 화면도 달라진 것이다.
        beforeEnter(latest, ready) {
          if (choiceDialog(latest) || claudeLimitMenu(latest) || hasLimitMenuText(latest)
            || readStatusLine(latest).kind === 'working' || screenFingerprint(latest) !== screenFingerprint(ready)) {
            throw new Error('Enter 직전 화면 변경');
          }
        },
        finish({ sent, error, reason, leftScreen }) {
          const after = leftScreen == null ? null : screenFingerprint(leftScreen);
          const outcome = sent ? { result: 'sent' }
            : error?.delivery === 'sent' ? { result: 'sent', reason: 'receipt-failed' }
            : { result: error ? 'failed' : 'skipped', reason: String(reason).slice(0, 120),
              ...(error ? { delivery: error.delivery ?? 'not-sent' } : {}) };
          // 결과 줄을 못 써도 시도 줄이 남아 "이미 시도"로 센다.
          const extra = after && after !== base.fingerprint ? { afterFingerprint: after } : {};
          try { record({ ...base, ...outcome, ...extra }); }
          catch { /* 위 주석 */ }
        },
      };
      try { claim.assert(screen); }
      catch (error) {
        claim.finish({ reason: error.message });
        return { refusal: error.message };
      }
      return claim;
    },
  };
}
