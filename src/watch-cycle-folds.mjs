// 원장이 10배여도 주기마다 재개·경보·우편 이력 전체를 훑지 않고 새 꼬리만 반영한다.
import {firstReminderSent, reminderKey} from './mail-rule.mjs';

function mapFold(name, kinds, apply, view = 'projected') {
  return {name, kinds, view, init:() => new Map(), clone:m => new Map(m), apply, dump:m => [...m]};
}

export const cycleFolds = [
  mapFold('retry', ['rate-limit-retry'], (m, e) => {
    m.set(e.key, {last:e, used:(m.get(e.key)?.used ?? 0) + Number(e.action === 'attempt')});
  }),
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
    if (typeof e.id === 'string' && e.id.startsWith('start-report:')) m.set(e.id, e.resolved === true);
  }),
  mapFold('reminders', ['watch-mail-reminder'], (m, e) => {
    if (!e.mailId || !e.role) return;
    const key = reminderKey(e.mailId, e.role);
    const prev = m.get(key), stages = {...prev?.stages};
    const stage = e.stage ?? 'initial';
    if (e.action === 'reserved') stages[stage] = {result:null};
    else if (e.action === 'result') stages[stage] = {result:e.held === true ? 'not-sent' : e.delivery,
      t:e.t, reason:e.reason, held:e.held === true};
    m.set(key, {stages, first:prev?.first ?? firstReminderSent([e]).get(key),
      reserved:stage === 'escalate' ? prev?.reserved : !(e.action === 'result' && e.held === true)});
  }, 'raw'),
  // 감시AI의 지금 살아 있는 보고(열쇠별 마지막 수락 보고, 퇴역하면 뺀다). latestWatchReports의 배열 계산과 같은 순서로 같은 연산을 한다.
  mapFold('reports', ['watch-ai-report', 'watch-ai-retired'], (m, e) => {
    if (e.kind === 'watch-ai-report' && e.accepted) m.set(e.key, e);
    if (e.kind === 'watch-ai-retired') m.delete(e.key);
  }, 'both'),
  // 요청별 마지막 전달 기록 가운데 보류(held)인 것만 사건을 든다. 아닌 요청은 순서를 지키는 빈 칸(null)만 남긴다.
  mapFold('deliveries', ['watch-ai-delivery'], (m, e) => { m.set(e.requestId, e.held ? e : null); }, 'both'),
];
