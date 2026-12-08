import {taskIdentity} from './task-identity.mjs';
import {isNotificationHold} from './notification-guard.mjs';

// 배정만 되고 전달(send)이 없는 실행 재안내(2026-12-08, kadan/work-assigned-not-sent-alert).
// 12-04 kadan/work-preset-split 검수자-2 발령은 카드가 assigned가 되고 plan만 남은 채 send가 없었다.
// 감시는 send 없는 실행을 "미발령"으로 보고 빼서 4일 동안 아무도 몰랐다. 열린 업무에 걸린 실행이
// 이 상태로 NOT_SENT_MS를 넘기면 그 업무의 책임 감독(owner)에게 실행당 평생 1회 알린다.
// 감시기는 카드·업무를 바꾸지 않는다. 다시 발령할지 카드를 정리할지는 받은 감독이 정한다.
export const NOT_SENT_NOTICE_KIND = '배정미전달';
export const NOT_SENT_MS = 30 * 60_000;
export const NOT_SENT_EVERY_MS = 5 * 60_000;
export const NOT_SENT_LIMIT = 20;

// 이미 안내한 실행 키. 원장에 남은 안내 기록이 원본이라 감시기를 다시 켜도 다시 보내지 않는다(오래된미확정과 같은 규칙).
export function notSentNoticedKeys(entries) {
  const keys = new Set();
  for (const e of entries || []) {
    if (e?.kind === 'alert' && e.alertKind === NOT_SENT_NOTICE_KIND && Array.isArray(e.executionKeys)) {
      for (const key of e.executionKeys) e.held ? keys.delete(key) : keys.add(key);
    }
  }
  return keys;
}

// 지금 배정(같은 역할로 assigned가 이어진 구간)이 시작된 시각. 운영 감시기의 카드(watch-store-cache)는 이력 대신
// watchHistorySummary.changedAt(마지막 상태·담당 변경 시각)을 싣는다. 이력만 있으면 거기서 찾고, 둘 다 없으면 마지막 수정 시각.
export function assignedSince(card) {
  const changedAt = card.watchHistorySummary?.changedAt;
  if (changedAt > 0) return changedAt;
  const history = Array.isArray(card.history) ? card.history : [];
  let since = null;
  for (let i = history.length - 1; i >= 0; i--) {
    const h = history[i];
    if (h.status !== 'assigned' || h.role !== card.role) break;
    since = h.at;
  }
  return Date.parse(since ?? card.at);
}

// 이번 훑기의 후보. 카드·업무만 보고 가린다.
// 대상: 열린(open) 업무에 연결된 실행 중 assigned + 담당 역할 있음 + 배정 뒤 NOT_SENT_MS 초과.
// draft·보류·닫힌 업무·닫힌 카드는 제외.
function candidates(cards, works, now) {
  const byKey = new Map(cards.map(c => [c.key, c]));
  const out = [];
  for (const work of works ?? []) {
    if (work.status !== 'open') continue;
    for (const link of work.executions ?? []) {
      const card = byKey.get(link.key);
      if (!card || card.status !== 'assigned' || !card.role) continue;
      const since = assignedSince(card);
      if (!Number.isFinite(since) || now - since <= NOT_SENT_MS) continue;
      out.push({card, work, since});
    }
  }
  return out;
}

export function planNotSentNotices({cards, entries, works = [], now = Date.now()}) {
  const found = candidates(cards, works, now);
  if (!found.length) return [];
  const noticed = notSentNoticedKeys(entries);
  const fresh = found.filter(f => !noticed.has(f.card.key));
  if (!fresh.length) return [];
  const identity = taskIdentity(cards);
  const wanted = new Map(fresh.map(f => [f.card.key, identity.taskIdFor(f.card)]));
  const taskIds = new Set(wanted.values());
  const sent = new Set();
  for (const e of entries || []) {
    if (e?.kind !== 'send' && e?.kind !== 'dispatch') continue;
    if (wanted.has(e.executionKey)) sent.add(e.executionKey);
    else if (taskIds.has(e.taskId)) for (const [key, id] of wanted) if (id === e.taskId) sent.add(key);
  }
  const groups = new Map();
  for (const f of fresh) {
    if (sent.has(f.card.key)) continue;
    const recipient = f.work.owner || null;
    if (!groups.has(recipient)) groups.set(recipient, []);
    groups.get(recipient).push(f);
  }
  return [...groups].map(([recipient, list]) => ({
    recipient,
    keys: list.map(f => f.card.key),
    message: recipient ? noticeMessage(list, now) : null,
  }));
}

export function noticeMessage(list, now = Date.now()) {
  const shown = list.slice(0, NOT_SENT_LIMIT);
  const lines = shown.map(({card, work, since}) =>
    `- 배정만 되고 전달 안 됨: ${card.key} → ${card.role}, assigned ${new Date(since).toISOString()} 뒤 send 없음 ` +
    `(업무 ${work.key}) — 다시 dispatch하거나 카드를 정리하세요\n` +
    `  정리: kadan card update ${card.key} --revision ${card.revision} --status cancelled --note "<이유>"`);
  const rest = list.length - shown.length;
  return [
    `[감시sh ${new Date(now).toISOString().slice(11, 16)}Z] 배정만 되고 전달 안 된 실행 ${list.length}개 ` +
      '— 확인해 주세요(실행당 1회만 안내).',
    '발령 명령이 카드를 배정한 뒤 send(전달)를 못 남겼을 수 있습니다. 역할이 일을 받지 못한 채 멈춰 있습니다. ' +
      '감시기는 카드·업무를 바꾸지 않습니다.',
    ...lines,
    ...(rest > 0 ? [`- 외 ${rest}개는 kadan card list에서 확인`] : []),
  ].join('\n');
}

// 한 번 훑는다. 보내기 전에 시도를 원장에 남기고(남기지 못하면 보내지 않는다), 보낸 뒤 결과를 덧붙인다.
// 사람 입력 때문에 미룬 것은 held 기록으로 시도를 거둬 다음 훑기에 다시 보낸다(오래된미확정과 같은 규칙).
// 받는 감독의 세션이 꺼져 있으면(잠재움 포함) 보내지도 적지도 않고 다음 훑기에 다시 본다 — 1회를 헛되이 쓰지 않는다.
export function runNotSentNotices({cards, entries, works, now = Date.now(), send, record, liveSessions = null,
  pendingHeld = []}) {
  const result = {sent: 0, unknownRecipient: 0, failed: 0, held: 0, offline: 0};
  let current = entries;
  for (const rec of pendingHeld.splice(0)) {
    try { record(rec); current = [...current, rec]; } catch { pendingHeld.push(rec); }
  }
  for (const plan of planNotSentNotices({cards, entries: current, works, now})) {
    const base = {
      kind: 'alert', by: 'watch', source: 'not-sent-notice', alertKind: NOT_SENT_NOTICE_KIND, level: 'AMBER',
      recipient: plan.recipient, executionKeys: plan.keys, resolved: true,
    };
    if (!plan.recipient) {
      result.unknownRecipient++;
      record({...base, delivered: false, reason: '받는 쪽 모름'});
      continue;
    }
    if (liveSessions && !liveSessions.has(`kadan-${plan.recipient}`)) { result.offline++; continue; }
    try { record({...base, delivered: false, attempt: true, reason: '전달 시도'}); }
    catch { result.failed++; continue; }
    try { send(plan.recipient, plan.message); result.sent++; }
    catch (error) {
      if (isNotificationHold(error)) {
        const rec = {...base, delivered: false, held: true, reason: '알림 보류'};
        try { record(rec); result.held++; }
        catch { pendingHeld.push(rec); result.failed++; }
        continue;
      }
      result.failed++;
      try { record({...base, delivered: false, reason: `전달 실패(${error.message})`}); } catch {}
      continue;
    }
    try { record({...base, delivered: true}); } catch {}
  }
  return result;
}
