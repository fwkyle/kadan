// 원장이 10배여도 주기마다 재개·경보·우편 이력 전체를 훑지 않고 새 꼬리만 반영한다.
import {firstReminderSent, reminderKey} from './mail-rule.mjs';

function mapFold(name, kinds, apply, view = 'projected') {
  return {name, kinds, view, init:() => new Map(), clone:m => new Map(m), apply, dump:m => [...m]};
}

// 고른 뒤 전송 직전 다시 읽기에서 대상이 아니게 되어(업무 hold·PID 변경·중단·읽음) 보내지 않은 결과의 고정 사유.
export const STATE_CHANGED = 'state-changed';

// 전송을 시작하기 전의 다시 읽기(원장·카드·업무·세션)가 실패해 보내지 않은 결과의 고정 사유. 오류 문장은 detail 칸에 둔다.
// 전송을 시작한 뒤의 오류 문장이 우연히 이 낱말이어도 갈리도록, 전송 전 실패에는 preSend 표지를 함께 적고 둘 다 있어야 인정한다.
export const REREAD_FAILED = 'reread-failed';
// 보내지 않은 것이 확실해 다음 순회에 다시 볼 결과인가. 원장에 이 결과가 마지막이면 재시도가 같은 줄을 되풀이하지 않는다.
export const isUnsentRetry = ({delivery, reason, preSend}) => delivery === 'not-sent'
  && (reason === STATE_CHANGED || (reason === REREAD_FAILED && preSend === true));

// 옛 규칙 우편의 예약을 푸는 결과인가: 입력 보호 보류(held)와 전송 시작 전에 멈춘 state-changed·reread-failed뿐이다.
// sent·unknown·전송을 시작한 뒤의 오류와 결과 없는 reserved는 영구 예약이다. 접힌 상태와 watch-mail의 폴백·메모리가 이 판정 하나를 쓴다.
export const releasesReservation = e => e.action === 'result'
  && (e.held === true || isUnsentRetry(e));

// 429 재개를 보내기 직전 확인이 연속으로 오류로 끝난 횟수. 예약(scheduled)은 세지도 끊지도 않고, 재개나 다른 이유의 취소가
// 끼면 0부터 다시 센다. 상한이면 재예약을 멈춘다(watch-rate-limit.mjs).
export const checkFailures = (count, e) => e.action === 'scheduled' ? count
  : e.action === 'cancelled' && e.reason === 'pre-send-check-failed' ? count + 1 : 0;

// 시작 보고 누락이 해소(감시제외 포함)로 끝났는가. 세션 죽음에 흡수돼 닫힌 것(escalatedTo)은 해소가 아니라서 역할이 돌아오면 다시 본다.
export const startReportSettled = e => e.resolved === true && !e.escalatedTo;

export const cycleFolds = [
  // 주소 해석 전 원문으로 접는다: 짧은 카드 ID만 남긴 옛 줄은 같은 ID의 다른 저장소 카드가 생기면 해석한 조회에서 빠져
  // 횟수가 0으로 돌아갔다. 열쇠가 세션 세대라 카드 주소와 상관없이 센다(watch-rate-limit.mjs가 retryEntries로 받는다).
  mapFold('retry', ['rate-limit-retry'], (m, e) => {
    const prev = m.get(e.key);
    m.set(e.key, {last:e, used:(prev?.used ?? 0) + Number(e.action === 'attempt'),
      failed:checkFailures(prev?.failed ?? 0, e)});
  }, 'raw'),
  mapFold('success', ['done'], (m, e) => { if (e.result === 'ok') m.set(e.role, e); }),
  mapFold('queue', ['queue-resume'], (m, e) => {
    const prev = m.get(e.key);
    const cleared = e.action === 'transition' && ['cleared', 'progress'].includes(e.transition);
    const pending = e.action === 'sent' ? e : cleared ? null : prev?.pending;
    m.set(e.key, {last:e, pending});
  }),
  mapFold('requests', ['watch-ai-request'], (m, e) => {
    const at = Date.parse(e.t);
    if (!Number.isFinite(at) || e.source === 'supervisor-health' || !e.evidenceDigest) return;
    const previous = m.get(e.session);
    if (!previous || at > Date.parse(previous.t)) m.set(e.session, e);
  }),
  mapFold('startAlerts', ['alert'], (m, e) => {
    if (typeof e.id === 'string' && e.id.startsWith('start-report:')) m.set(e.id, startReportSettled(e));
  }),
  mapFold('reminders', ['watch-mail-reminder'], (m, e) => {
    if (!e.mailId || !e.role) return;
    const key = reminderKey(e.mailId, e.role);
    const prev = m.get(key), stages = {...prev?.stages};
    const stage = e.stage ?? 'initial';
    if (e.action === 'reserved') stages[stage] = {result:null};
    else if (e.action === 'result') stages[stage] = {result:e.held === true ? 'not-sent' : e.delivery,
      t:e.t, reason:e.reason, held:e.held === true, preSend:e.preSend === true};
    m.set(key, {stages, first:prev?.first ?? firstReminderSent([e]).get(key),
      reserved:stage === 'escalate' ? prev?.reserved : !releasesReservation(e)});
  }, 'raw'),
  // 감시AI의 지금 살아 있는 보고(열쇠별 마지막 수락 보고, 퇴역하면 뺀다). latestWatchReports의 배열 계산과 같은 순서로 같은 연산을 한다.
  mapFold('reports', ['watch-ai-report', 'watch-ai-retired'], (m, e) => {
    if (e.kind === 'watch-ai-report' && e.accepted) m.set(e.key, e);
    if (e.kind === 'watch-ai-retired') m.delete(e.key);
  }, 'both'),
  // 요청별 마지막 전달 기록 가운데 보류(held)인 것만 사건을 든다. 아닌 요청은 순서를 지키는 빈 칸(null)만 남긴다.
  // 빈 칸을 지우지(delete) 않는 이유: 보류 재시도(retryHeld)는 같은 요청에 보류 해제(held:false 예약) 뒤 다시 보류를 남긴다.
  // 지웠다 다시 넣으면 그 요청이 Map 맨 뒤로 가서, 처음 나온 순서를 지키는 배열 계산(new Map(pairs))과 재전송 순서가 달라진다.
  // 이 데이터가 10배면? 빈 칸은 요청 수만큼(열쇠 문자열 하나씩) 남는다. 사건 본문은 보류 중인 것만 든다.
  mapFold('deliveries', ['watch-ai-delivery'], (m, e) => { m.set(e.requestId, e.held ? e : null); }, 'both'),
];
