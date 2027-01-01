import {watchLedgerHandle, watchEntries} from './watch-ledger-handle.mjs';
import {createHash} from 'node:crypto';
import {isNotificationHold, ROLE_LOCK_BUSY} from './notification-guard.mjs';
import {checkFailures} from './watch-cycle-folds.mjs';
import {agyInputBelow, APOSTROPHE, LIMIT_FOOTER_ROW, NOTICE_HEAD} from './claude-limit-line.mjs';

export const RETRY_DELAYS = [60_000, 120_000, 180_000];
const hardLimit = /insufficient_quota|billing_hard_limit|(?:daily|weekly).{0,30}(quota|limit)|individual quota reached|requests per day|\bRPD\b|credit.{0,20}(exhausted|insufficient)|잔액 부족|(?:일일|주간).{0,10}한도/iu;

// 실제 사용 한도 줄(일일·주간·세션·사용·agy 개인 한도·Claude 2.1.334 한도 바닥글).
// 낱말표의 usage-limit이 이 식을 그대로 쓴다(watch-stop-phrases.mjs) — 줄 맨 앞(표시 기호 하나 허용)만 본다.
// 아는 기호는 들여써도 받고, 처음 보는 알림 머리표(NOTICE_HEAD)는 첫 칸에서만 받는다. 많이 읽을수록 429 자동 재개는 줄어든다.
export const USAGE_LIMIT_LINE = new RegExp(
  `^(?:(?:${NOTICE_HEAD}\\s+|\\s*(?:[■✕×⏺⎿●✗⚠]\\s+)?)`
  + `(?:You${APOSTROPHE}ve\\s+hit\\s+your\\s+(?:[\\w-]+\\s+){0,2}limit\\b|Individual\\s+quota\\s+reached\\b)`
  + `|${LIMIT_FOOTER_ROW})`,
  "iu"
);

const FINAL_429 = /^\s*[■✕×]\s*.*(?:exceeded retry limit|429 Too Many Requests)/iu;
const last429 = lines => lines.findLastIndex(line => FINAL_429.test(line));

// 429 줄과 입력창 사이에 AI의 확실한 새 응답이 있는가(KDN-TODO-034). 있으면 이미 회복된 화면이다.
// 확실한 응답 = 첫 칸 `• ` 뒤가 한글로 시작하거나 끝난 문장이 있는 문단(2칸 들여 이어지는 줄까지 — 창이 좁으면 접힌다). codex는 도구 실행·상태 안내에도 `•`를 쓰므로
// 아는 머리말과 바로 아래에 `└`·`│`·`⎿`가 붙은 줄은 뺀다. 우편 안내 블록 안의 줄, 뒤에 다른 오류 줄이 있는 화면도 확실하지 않다.
// 확실하지 않으면 모두 지금처럼 429로 본다.
const CODEX_STATUS = new RegExp('^•\\s+(?:Ran|Running|Explor(?:ed|ing)|Edited|Added|Deleted|Updated|Proposed'
  + '|Call(?:ed|ing)|Search(?:ed|ing)|Open(?:ed|ing)|Brows(?:ed|ing)|View(?:ed|ing)|Generated|Wait(?:ed|ing)|Interacted|Spawned'
  + '|Work(?:ed|ing)|Reconnecting|Context|Model|Fast|Permissions'
  + '|You\\s+(?:ran|approved|canceled|denied|granted|persisted|did\\s+not\\s+(?:approve|grant)))\\b', 'u');
// 문장 끝은 문단 안 어디든 본다: 줄 끝만 보면 창 너비에 따라 판정이 바뀐다(cbebeb53-1).
const AI_REPLY = /^•\s+(?:\p{Script=Hangul}|\S.*[.!?](?:\s|$))/u;
const REPLY_CONTINUES = /^  (?![└│⎿■✕×ⓘ›❯•\s]|\[감시sh\])\S/u;
function repliedAfter(lines, index) {
  let replied = false, notice = false;
  for (let at = index + 1; at < lines.length && !/^\s*›/u.test(lines[at]); at++) {
    const line = lines[at];
    if (/^\s*\[감시sh\]/u.test(line)) notice = true;
    if (notice) { if (/별개입니다\.?\s*$/u.test(line)) notice = false; continue; }
    if (/^\s*[■✕×ⓘ]/u.test(line)) replied = false;
    if (!line.startsWith('•')) continue;
    let text = line;
    while (REPLY_CONTINUES.test(lines[at + 1] ?? '')) text += ` ${lines[++at].trim()}`;
    if (AI_REPLY.test(text) && !CODEX_STATUS.test(text) && !/^\s*[└│⎿]/u.test(lines[at + 1] ?? '')) replied = true;
  }
  return replied;
}
const recovered429 = screen => {
  const lines = typeof screen === 'string' ? screen.split('\n') : [], index = last429(lines);
  return index >= 0 && repliedAfter(lines, index);
};

// 오류 열쇠(`<429 오류 수>:<본문 해시>`)로 같은 오류인지 본다. 재예약을 막는 데만 쓴다(KDN-TODO-1171).
// 본문이 같고 수가 늘지 않았으면 같은 오류다(위쪽 옛 오류가 화면 밖으로 밀려 줄어든 것 포함). 수가 늘었으면 새 429다.
const sameError = (saved, now) => {
  const [count, body] = String(saved ?? '').split(':'), [nowCount, nowBody] = now.split(':');
  return body === nowBody && Number(nowCount) <= Number(count);
};

// Only a terminal CLI error followed by an empty prompt; tool/API output is not a resume signal.
export function terminal429(screen, now) {
  if (typeof screen !== 'string') return null;
  const lines = screen.split('\n');
  const index = last429(lines);
  if (index < 0 || repliedAfter(lines, index)) return null;
  // 그 429보다 아래(더 최근)에 사용 한도 줄이 있으면 지금의 오류는 사용 한도다 — 지난 429를 다시 재개하지 않는다(재개해도 같은 한도에 걸린다).
  if (lines.slice(index + 1).some(line => USAGE_LIMIT_LINE.test(line))) return null;
  const tail = lines.slice(index).join('\n');
  if (!/429|Too Many Requests/iu.test(tail)) return null;
  if (/Working\s*\(|esc to interrupt|Reconnecting|Retrying|Messages to be submitted|KADAN:DONE/iu.test(tail)) return null;
  if (!/^\s*›\s*(?:Ask Codex to do anything)?\s*$/mu.test(tail)) return null;
  if (lines.slice(index).some(line => /^\s*›\s*\S/u.test(line) && !/^\s*›\s*Ask Codex to do anything\s*$/u.test(line))) return null;
  // 그 입력창 아래에 agy 입력칸이 있으면 agy가 도구 출력으로 인용한 Codex 화면이다(Claude 한도 줄과 같은 기준).
  if (agyInputBelow(lines, lines.findLastIndex(line => /^\s*›/u.test(line)))) return null;
  const error = tail.split(/^\s*›/mu)[0].trim();
  // 헤더 줄이 있는데 값이 비어 있으면(다음 줄은 값이 아니다) 해석 불가로 막는다. 헤더가 없을 때만 기본 간격을 쓴다.
  const retry = error.match(/Retry-After[^\S\n]*:([^\n]*)/iu)?.[1].trim();
  let afterMs = 0;
  if (retry !== undefined) {
    afterMs = /^\d+(?:\.\d+)?$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - now;
    // 값을 못 읽으면 재개하지 않는다. 명시 한도 문구가 함께 있을 때만 실제 한도다(KDN-TODO-035).
    if (!Number.isFinite(afterMs)) return hardLimit.test(error) ? {blocked: true} : {blocked: true, unreadRetry: true};
  }
  // Include preceding error occurrences to distinguish a new failure from retained scrollback.
  const heads = lines.slice(0,index + 1).filter(line => /^\s*[■✕×]/u.test(line));
  const fingerprint = createHash('sha256').update(heads.join('\n') + error).digest('hex');
  // 지문은 줄이 접히면 바뀐다. 열쇠는 위에서 읽은 오류 본문에서 공백만 빼므로 접혀도 같고, 본문 값이 바뀌면 달라진다.
  const body = createHash('sha256').update(error.replace(/\s+/gu, '')).digest('hex').slice(0, 16);
  // 429 오류 수도 줄이 아니라 공백을 뺀 글에서 센다: 위쪽 다른 429 줄이 접혔다 펴져도 수가 그대로다.
  const count = (lines.slice(0,index).join('') + error).replace(/\s+/gu, '')
    .match(/[■✕×][^■✕×]*?(?:exceededretrylimit|429TooManyRequests)/giu)?.length ?? 0;
  return {blocked: hardLimit.test(error), afterMs: Math.max(0, afterMs), fingerprint, errorKey: `${count}:${body}`};
}

// 재개 기록의 카드는 실행 키다. taskId는 표시용이라 다른 저장소에 같은 짧은 ID가 생기면 표기가 바뀐다.
const executionOf = task => task.executionKey ?? task.taskId;
// 그 기록이 이 실행의 것인가. 옛 판이 짧은 ID로 남긴 줄은 어느 저장소인지 적혀 있지 않아 끝 조각으로 맞춘다
// (세션·PID·시작 시각이 같은 세대의 기록만 여기까지 온다).
const sameExecution = (last, task) => {
  const saved = executionOf(last), key = executionOf(task);
  return saved === key || (!saved?.includes('/') && saved === key?.split('/').at(-1));
};

// 원장이 10배여도 현재 재개 키·역할별 마지막 성공과 입력 시각으로 판정한다.
// 자유 세션(solo, 2026-12-23 kyle 승인)은 soloObservations로 따로 받는다. 카드가 없어 기록에 taskId 대신 solo:true를 남기고,
// 키가 세대에 고정이라 어떤 사건으로도 횟수가 초기화되지 않으며(세대당 최대 3회), 상위 경보를 만들지 않는다.
export class RateLimitRetry {
  constructor({record, resume, onSchedule}) { this.record = record; this.resume = resume; this.onSchedule = onSchedule; }

  // entries: 카드 주소를 해석한 조회(완료·입력 판정). retryEntries: 같은 순회의 해석 전 원문(재개 기록). 안 주면 entries다.
  tick({observations, soloObservations = new Map(), tasks, entries, retryEntries = entries, now, fresh}) {
    const suppressed = new Set();
    this.alerts = [];
    if (!this.resume) return suppressed;
    const handle = watchLedgerHandle(entries);
    const retries = watchLedgerHandle(retryEntries)?.fold('retry'), successes = handle?.fold('success');
    // 접힌 상태가 없는 조회(원문 손잡이)·평범한 배열은 예전 배열 계산이다. 손잡이는 읽는 종류만 호출 동안 읽는다.
    // 원장이 10배면 이 폴백이 읽는 발령·완료·재시도 건수가 10배다(감시기 주기는 접힌 상태를 쓴다).
    if (!retries) retryEntries = watchEntries(retryEntries, ['rate-limit-retry']);
    if (!successes) entries = watchEntries(entries, ['done', 'send']);
    const latest = retries ? Array.from(retries.values(), row => row.last)
      : new Map(retryEntries.filter(e=>e.kind==='rate-limit-retry').map(e=>[e.key,e]));
    // 예약은 만든 그 세대의 것이다. 이름이 같아도 PID가 어긋났거나 새로 띄운 세션이면 그 주기에 바로 취소한다.
    const sameGeneration = (seen, last) => Boolean(seen?.alive && seen.pid) && String(seen.pid) === String(seen.expectedPid)
      && String(last.key).startsWith(`${last.session}:${seen.startedAt}:${seen.pid}:`);
    // 세션 → 이 세대의 재개 기록이 기준으로 쓴 마지막 성공 시각. 성공 기준은 세대 안에서 뒤로 가지 않는다: 카드를 등록하지 않은 짧은 ID의
    // 완료는 실행 키가 없어, 뒤에 같은 ID 카드가 두 저장소에 생기면 해석한 조회에서 빠지고 횟수가 0부터 다시 세졌다.
    const bases = new Map();
    for(const last of latest.values()) {
      const seen = (last.solo ? soloObservations : observations).get(last.session), current = sameGeneration(seen, last);
      const base = current && !last.solo ? last.key.slice(`${last.session}:${seen.startedAt}:${seen.pid}:`.length) : null;
      const at = Date.parse(base), prev = Date.parse(bases.get(last.session));
      if (Number.isFinite(at) && !(at <= prev)) bases.set(last.session, base);
      const owned = current
        && (last.solo || tasks.some(t=>t.role===last.role&&sameExecution(last,t)));
      if(last.action==='scheduled' && !owned)
        this.record({...last, action:'cancelled', at:now, scheduledAt:last.at, reason:'no-active-owner'});
    }
    const targets = [...Array.from(observations, ([session, seen]) => [session, seen, false]),
      ...Array.from(soloObservations, ([session, seen]) => [session, seen, true])];
    for (const [session, seen, solo] of targets) {
      const assigned = solo ? [] : tasks.filter(task => task.role === seen.role);
      const eligible = solo || assigned.length === 1;
      if (!seen.alive || !seen.pid || String(seen.pid) !== String(seen.expectedPid)) continue;
      const success = solo ? null : successes ? successes.get(seen.role)
        : entries.findLast(e=>e.kind==='done'&&e.role===seen.role&&e.result==='ok');
      const base = solo ? null : bases.get(session);
      const successAt = base && !(Date.parse(success?.t) >= Date.parse(base)) ? base : success?.t;
      const key = `${session}:${seen.startedAt}:${seen.pid}:${solo ? 'solo' : successAt ?? 'no-success'}`;
      const history = retries ? [] : retryEntries.filter(e => e.kind === 'rate-limit-retry' && e.key === key);
      const last = retries ? retries.get(key)?.last : history.at(-1);
      const used = retries ? retries.get(key)?.used ?? 0 : history.filter(e => e.action === 'attempt').length;
      // 전송 직전 확인이 연속으로 오류로 끝난 횟수. 접힌 상태(watch-cycle-folds.mjs)와 같은 계산이다.
      const failed = retries ? retries.get(key)?.failed ?? 0 : history.reduce(checkFailures, 0);
      const error = terminal429(seen.screen, now);
      const emit = (action, more = {}) => this.record({kind:'rate-limit-retry', by:'watch', key, role:seen.role,
        session, pid:seen.pid, at:now, action, ...(solo ? {solo:true} : {}), ...more});
      const pending = last?.action === 'scheduled';
      const notify = (reason, id = 'rate-limit') => solo || this.alerts.push({id:`${id}:${key}`,kind:'한도',level:'AMBER',
        role:seen.role,session,line:reason});
      // 읽지 못한 Retry-After는 한도인지 모른다. id를 달리해 교대 명령이 붙지 않고(watch-limit-fallback.mjs는 `rate-limit:`만 본다)
      // 같은 세대에 실제 한도가 뒤따르면 그 경보가 중복으로 가려지지 않는다.
      if(eligible && error?.unreadRetry) {
        notify('다시 시도할 시각을 읽지 못함 — 사용 한도인지는 모름. 자동 재개하지 않으니 창을 확인하세요', 'rate-limit-unread');
      }
      else if(eligible && error?.blocked)notify('명시 한도/재시도 시각 확인 필요 — 자동 재개 제외');
      const inputAfter = since => (handle?.view === 'projected' ? handle.facts.inputs.get(seen.role) > since
        : entries.some(e => e.kind === 'send' && e.transport !== 'mailbox' && e.role === seen.role && Date.parse(e.t) > since));
      const newInput = pending && inputAfter(last.at);
      // 원래 오류 지문을 남긴다: 새 지시 뒤에도 같은 오류 화면이 남아 있으면 아래 '같은 오류' 검사가 다시 예약하지 않는다.
      // 줄이 접혀 지문만 바뀐 같은 오류도 막도록, 취소마다 예약 때의 오류 열쇠와 예약 시각을 함께 남긴다(KDN-TODO-1171).
      // blockedKey: 새 지시로 이미 막은 앞 오류. 그 뒤의 새 429 예약이 취소되고 앞 오류만 다시 보여도 재개하지 않게 이어 적는다.
      const scheduled = () => ({scheduledAt:last.at, ...(last.errorKey ? {errorKey:last.errorKey} : {}),
        ...(last.blockedKey ? {blockedKey:last.blockedKey} : {})});
      const cancelForInput = () => emit('cancelled',
        {reason:'input-changed', fingerprint:last.fingerprint, ...scheduled()});
      // 새 지시가 아닌 취소(화면 변경·send-held·전송 직전 확인 오류)는 지문 칸을 비워 다시 예약할 수 있게 한다.
      // 대신 이 값들을 남겨, 그 예약 뒤에 새 지시가 들어왔으면 아래 예약 직전 검사가 같은 오류를 막는다.
      const prior = () => ({priorFingerprint:last.fingerprint, ...scheduled()});
      if (!eligible || !error || error.blocked) {
        // 새 지시와 화면 변경(입력창 글자·작업 중 표시)이 겹치면 새 지시로 본다.
        // 회복된 화면(새 응답)이면 지문을 남긴다: 같은 429 화면이 다시 보여도 다시 예약하지 않는다(재개를 늘리지 않는다).
        if (newInput) cancelForInput();
        else if (pending) emit('cancelled', {reason:'inactive-or-screen-changed',
          ...(eligible && recovered429(seen.screen) ? {fingerprint:last.fingerprint, ...scheduled()} : prior())});
        continue;
      }
      const taskId = assigned[0]?.taskId, execution = solo ? undefined : executionOf(assigned[0]);
      const owner = solo ? {} : {taskId:execution};
      if (pending) {
        if ((!solo && !sameExecution(last, assigned[0])) || error.fingerprint !== last.fingerprint || newInput) {
          cancelForInput(); continue;
        }
        suppressed.add(session);
        if (now < last.dueAt) continue;
        // Final fresh scope/screen check immediately before the guarded send.
        const ready = fresh(session, seen, execution, error.fingerprint);
        // solo만: 사람이 그 창을 쓰는 중이면 기록·횟수 소모 없이 예약을 남기고 다음 주기에 처음부터 다시 확인한다.
        if (ready === 'held') continue;
        // 확인하다 난 오류(원장 잠김 등)는 상태가 바뀐 것이 아니다: 보내지 않고 취소하되 지문 칸을 비워 다음 순회에 다시 예약한다.
        // 이어서 3번이면 아래에서 재예약을 멈추고 알린다.
        if (ready === 'error') { emit('cancelled', {reason:'pre-send-check-failed', ...prior()}); continue; }
        if (!ready) {
          emit('cancelled', {reason:'pre-send-changed', fingerprint:last.fingerprint, ...scheduled()}); continue;
        }
        emit('attempt', {...owner, attempt:used + 1, fingerprint:error.fingerprint});
        try {
          if (solo) this.resume(seen.role, `일시적 429 뒤 제한 재개 ${used + 1}/3입니다. 방금 멈춘 지점만 이어가세요. 이미 완료된 저장·배포·도구 명령은 반복하지 마세요.`, seen.pid, {solo:true});
          else this.resume(seen.role, `일시적 429 뒤 제한 재개 ${used + 1}/3입니다. 현재 실행 ${taskId}의 최신 승인과 저장 영수증부터 확인하고 미완료 지점만 이어가세요. 완료된 DB 저장·배포·도구 명령은 반복하지 마세요. 사용자 중지/상한/계정·모델을 유지하세요.`, seen.pid);
        } catch (error) {
          // solo: 확인과 전송 사이에 사람이 치기 시작한 보류는 본문을 넣기 전이라(not-sent) 다시 예약할 수 있게 지문 없는 취소로 남긴다.
          // 이미 붙었을 수 있는 실패(unknown)는 작업자와 같이 다시 보내지 않는다. 어느 쪽도 이번 주기의 다른 재개 신호는 막는다.
          // 역할 잠금을 못 얻은 것(다른 전송·재우기가 잠깐 쥠)은 작업자도 다시 예약한다: 확실히 안 갔고 금방 풀린다(KDN-TODO-015).
          if (error?.code === ROLE_LOCK_BUSY || (solo && isNotificationHold(error))) emit('cancelled', {reason:'send-held', code:error.code, ...prior()});
          else emit('delivery-failed', {...owner, reason:'not-retried'});
          if (!solo) suppressed.delete(session);
        }
        continue;
      }
      if (used >= RETRY_DELAYS.length || last?.action === 'delivery-failed') {
        notify(last?.action==='delivery-failed'?'재개 전달 실패 — 중복 전송하지 않음':'429 제한 재개 3회 소진');
        continue;
      }
      // 확인 오류가 이어지면 재개도 경보도 없이 예약·취소 줄만 쌓인다. 재개 상한과 같은 수에서 멈추고 작업자는 감독에게 알린다.
      if (failed >= RETRY_DELAYS.length) { notify('재개 직전 확인 3회 실패 — 자동 재개 중단'); continue; }
      if (last?.fingerprint === error.fingerprint) continue;
      const inputCame = last?.action === 'cancelled' && inputAfter(last.scheduledAt);
      if (inputCame
        && (last.priorFingerprint === error.fingerprint || sameError(last.errorKey, error.errorKey))) continue;
      if (sameError(last?.blockedKey, error.errorKey)) continue;
      const blockedKey = (inputCame && last.errorKey) || last?.blockedKey;
      // No new task may reset this session's retry count.
      const dueAt = now + Math.max(RETRY_DELAYS[used], error.afterMs);
      emit('scheduled', {...owner, attempt:used + 1, dueAt, fingerprint:error.fingerprint, errorKey:error.errorKey,
        ...(blockedKey ? {blockedKey} : {})});
      // 예약을 만든 바로 이 순간이 첫 한도다. 새로고침 실패는 재개 예약에 영향을 주지 않는다.
      try { this.onSchedule?.({role:seen.role, session, entries, now}); } catch { /* 재개 계약 불변 */ }
      suppressed.add(session);
    }
    return suppressed;
  }
}
