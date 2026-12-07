// Why: 사람이 계정·한도를 조정한 뒤 한도에 멈춘 세션만 재시작 없이 이어간다.
import { buildPreview, previewRow, judgeScreen, claudeLimitMatch, screenEnd, scrubText } from './claude-refresh.mjs';
import { claudeLimitMenu, hasLimitMenuText } from './claude-limit-menu.mjs';
import { readStatusLine } from './watch-status-line.mjs';

export const NUDGE_MESSAGE = 'Claude 계정·한도 상태 변경을 확인하기 위한 재개 요청이다. ' +
  '멈춘 곳부터 이어서 진행하라. 현재 카드의 최신 승인부터 확인하라.';

function identity(entries, session) {
  return entries.findLast(entry => entry.kind === 'start' && entry.session === session)?.panePid;
}

// 감시기의 자동 계속 멈춤 재개(watch-auto-continue-resume.mjs)도 아래 두 검사를 그대로 쓴다.
export function assertAlive(floor, session, pid) {
  if (!pid || !floor.alive(session) || String(floor.pid(session)) !== String(pid)) {
    throw new Error('생존 확인 실패: 세션 없음 또는 pane PID 불일치');
  }
}

export function inputReady(screen) {
  if (typeof screen !== 'string') return false;
  const composer = screen.split('\n').findLast(line => /^\s*[❯>]/u.test(line));
  if (!composer || !/^\s*[❯>]\s*$/u.test(composer)) return false;
  return !claudeLimitMenu(screen) && !hasLimitMenuText(screen) &&
    judgeScreen(screen, 'all').verdict === 'target' && readStatusLine(screen).kind !== 'working';
}

function waitForMenuClose({ floor, session, pid, sleep, now }) {
  const deadline = now() + 2000;
  for (;;) {
    assertAlive(floor, session, pid);
    const screen = floor.read(session);
    if (!claudeLimitMenu(screen) && !hasLimitMenuText(screen)) return screen;
    const remaining = deadline - now();
    if (remaining <= 0) return screen;
    sleep(Math.min(200, remaining));
  }
}

export function runNudge({ entriesOf, floor, pendingCards, send, pressKey, roles = null,
  self = process.env.KADAN_ROLE, intervalSec = 8, sleep, now = Date.now, guard = null }) {
  if (floor.name !== 'tmux') throw new Error('claude refresh는 tmux 바닥에서만 쓴다');
  const initial = entriesOf();
  const screens = new Map();
  const reader = { ...floor, read: session => {
    const screen = floor.read(session);
    screens.set(session, screen);
    return screen;
  } };
  let rows = buildPreview({ entries: initial, floor: reader, pendingCards, self, select: 'limit' });
  if (roles) rows = roles.map(role => rows.find(row => row.role === role) ??
    { role, verdict: 'skip', reason: '살아 있는 역할이 아님' });
  const results = [];
  for (const row of rows) {
    const result = { role: row.role, outcome: 'skipped', reason: row.reason, escaped: false };
    results.push(result);
    if (row.verdict !== 'target') continue;
    const { session, role } = row;
    const pid = identity(initial, session);
    const before = screens.get(session);
    let claim = null;
    let failure = null;
    let ready = null;
    let leftScreen = null; // 이번 시도가 남긴 같은 멈춤의 다른 화면(Escape 뒤, 보낸 뒤에도 그대로 한도)
    try {
      const entries = entriesOf();
      const fresh = previewRow({ entries, floor: reader, pendingCards, session, self, select: 'limit' });
      const current = screens.get(session);
      if (fresh.verdict !== 'target' || current !== before || String(identity(entries, session)) !== String(pid)) {
        result.reason = '직전 재확인에서 화면 또는 세대 변경';
        continue;
      }
      assertAlive(floor, session, pid);
      // 호출자별 보호(비서의 사건당 1회, secretary-nudge.mjs): 어떤 키보다 먼저 거절·시도 기록을 끝낸다.
      claim = guard?.claim({ entries, session, role, pid, screen: current, at: now() }) ?? null;
      if (claim?.refusal) {
        result.reason = claim.refusal;
        claim = null;
        continue;
      }
      ready = current;
      if (claudeLimitMenu(current)) {
        pressKey(session, 'Escape', { expectedPid: pid, beforeKey: () => {
          const latest = floor.read(session);
          if (latest !== current || !claudeLimitMenu(latest)) throw new Error('Escape 직전 화면 변경');
          claim?.assert(latest);
        } });
        result.escaped = true;
        ready = waitForMenuClose({ floor, session, pid, sleep, now });
        leftScreen = ready;
        claim?.escaped(ready);
        if (claudeLimitMenu(ready) || hasLimitMenuText(ready)) {
          result.outcome = 'limited';
          result.reason = 'Escape 뒤에도 한도 메뉴가 남음 — 우편 안 보냄';
          continue;
        }
      }
      if (!inputReady(ready)) {
        result.reason = '빈 입력창 확인 불가 — 우편 안 보냄';
        continue;
      }
      // guardedSend가 지침을 붙이는 동안 화면이 바뀌어도 실제 밀어넣기 바로 앞에서 막는다.
      const guardedFloor = { ...floor, send: (target, body, options) => {
        const latest = floor.read(session);
        if (latest !== ready || !inputReady(latest)) throw new Error('전송 직전 화면 변경');
        assertAlive(floor, session, pid);
        claim?.assert(latest);
        // 보호 호출자(비서)만 붙여넣기 뒤 Enter 직전에 화면을 한 번 더 본다.
        return floor.send(target, body, claim
          ? { ...options, beforeEnter: () => claim.beforeEnter(floor.read(session), ready) } : options);
      } };
      send({ floor: guardedFloor, session, role, message: NUDGE_MESSAGE,
        recordedPid: pid, escaped: result.escaped });
      result.sent = true;
      sleep(intervalSec * 1000);
      assertAlive(floor, session, pid);
      const after = floor.read(session);
      result.screenEnd = screenEnd(after);
      const remaining = claudeLimitMatch(after);
      if (remaining || hasLimitMenuText(after)) {
        leftScreen = after;
        result.outcome = 'limited';
        result.reason = remaining?.resumeStop ? '재확인 화면에 같은 멈춤 줄이 남음 — 다시 보내지 않음(로그인이 끝났을 수 있음)' : '재확인 화면에 한도가 남음';
      } else if (readStatusLine(after).kind !== 'unknown') {
        result.outcome = 'nudged';
        result.reason = '재확인 화면 끝에서 한도 줄·메뉴가 사라짐(계정 미확인)';
      } else {
        result.reason = '우편 전송 뒤 화면 판정 불가';
      }
    } catch (error) {
      failure = error;
      result.reason = scrubText(String(error?.message ?? error)).slice(0, 300);
      if (result.sent) result.outcome = 'sent-unconfirmed';
      // 전달 불명확도 재시도하지 않는다.
      else if (error.delivery === 'unknown' || error.delivery === 'sent') result.outcome = 'failed';
    } finally {
      claim?.finish({ sent: result.sent, error: result.sent ? null : failure, reason: result.reason, leftScreen });
    }
  }
  return results;
}

export function formatNudgeResult(results) {
  const labels = { nudged: '깨움', skipped: '건너뜀', limited: '그대로 한도', failed: '실패',
    'sent-unconfirmed': '우편 보냄·재확인 실패' };
  return ['한도 깨움 결과', '역할\t결과\tEscape\t이유', ...results.map(row =>
    `${row.role}\t${labels[row.outcome]}\t${row.escaped ? '1' : '0'}\t${row.reason}`)].join('\n');
}
