import {watchCardEntries, watchLedgerHandle} from './watch-ledger-handle.mjs';
import {watchScopeFacts, watchSentTasks} from './watch-scope-facts.mjs';
import {taskIdentity} from './task-identity.mjs';
import {taskSend} from './ledger-domains.mjs';
import {activeWaitUntil, expiredWaitUntil} from './wait-until.mjs';
import {shellQuote} from './mail-instructions.mjs';
import {isUserActor} from './actors.mjs';
import {isNotificationHold} from './notification-guard.mjs';
import {addMiss, resting} from './watch-notice-misses.mjs';

// 배정만 되고 전달(send)이 없는 실행 재안내(2026-12-08, kadan/work-assigned-not-sent-alert).
// 12-04 kadan/work-preset-split 검수자-2 발령은 카드가 assigned가 되고 plan만 남은 채 send가 없었다.
// 감시는 send 없는 실행을 "미발령"으로 보고 빼서 4일 동안 아무도 몰랐다. 열린 업무에 걸린 실행이
// 이 상태로 NOT_SENT_MS를 넘기면 그 업무의 책임 감독(owner)에게 실행당 평생 1회 알린다.
// 감시기는 카드·업무를 바꾸지 않는다. 다시 발령할지 카드를 정리할지는 받은 감독이 정한다.
export const NOT_SENT_NOTICE_KIND = '배정미전달';
// 5분: 2026-12-01~22 운영 발령 2,356건 중 99.66%가 배정 뒤 5분 안에 전달됐다(docs/watch-thresholds.md).
export const NOT_SENT_MS = 5 * 60_000;
export const NOT_SENT_LIMIT = 20;

// 이미 안내한 실행 키. 원장에 남은 안내 기록이 원본이라 감시기를 다시 켜도 다시 보내지 않는다(오래된미확정과 같은 규칙).
export const notSentNoticedKeys = (entries, extra = []) => restoreNotices(entries, extra).keys;

// misses에는 보류가 아닌 전송 전 거절(notSent)만 센다(상한은 watch-notice-misses.mjs). 표시가 없던 옛 held 줄은 세지 않는다.
function restoreNotices(entries, extra, now = Date.now()) {
  const keys = new Set(), misses = new Map();
  const alerts = watchLedgerHandle(entries)?.kind(['alert']) ?? entries ?? [];
  for (const group of [alerts, extra]) {
    for (const e of group) {
      if (e?.kind === 'alert' && e.alertKind === NOT_SENT_NOTICE_KIND && Array.isArray(e.executionKeys)) {
        const at = Date.parse(e.t);
        for (const key of e.executionKeys) {
          e.held ? keys.delete(key) : keys.add(key);
          if (e.notSent) addMiss(misses, key, Number.isFinite(at) ? at : now);
        }
      }
    }
  }
  return {keys, misses};
}

// 감시기가 쥐는 상태: keys=이미 안내한 실행, misses=전송 전 거절 횟수, sent=발령을 확인한 실행,
// generation=keys·misses를 읽은 원장 조회의 세대.
// 처음 필요할 때와 세대가 바뀐 때만 원장에서 채우고, 그 뒤에는 원장에 남긴 기록과 함께 메모리만 고친다.
// holding=알림 보류로 거둔 받는 감독(막힌 감독 수만큼). 원장 세대와 상관없이 이어 둔다.
export const notSentState = () =>
  ({seeded: false, generation: null, keys: new Set(), misses: new Map(), sent: new Set(), holding: new Set()});

function syncState(state, entries, extra, now) {
  const generation = watchLedgerHandle(entries)?.generation ?? null;
  if (state.seeded && (generation === null || generation === state.generation)) return;
  Object.assign(state, restoreNotices(entries, extra, now));
  state.sent = new Set();
  state.generation = generation;
  state.seeded = true;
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
// draft·보류·닫힌 업무·닫힌 카드·시각 대기(waitUntil) 중인 업무는 제외. 배정 뒤에 끝난 대기는 끝난 시각부터 센다.
// 책임 감독이 사용자 행위자(사람 등)인 업무도 제외: 사용자가 직접 연 업무라 대시보드의 발령 상태로 본다(2026-12-30).
function candidates(cards, works, now) {
  const byKey = new Map(cards.map(c => [c.key, c]));
  const out = [];
  for (const work of works ?? []) {
    if (work.status !== 'open' || isUserActor(work.owner) || activeWaitUntil(work, now) !== null) continue;
    const waited = expiredWaitUntil(work, now) ?? -Infinity;
    for (const link of work.executions ?? []) {
      const card = byKey.get(link.key);
      if (!card || card.status !== 'assigned' || !card.role) continue;
      const since = assignedSince(card);
      if (!Number.isFinite(since) || now - Math.max(since, waited) <= NOT_SENT_MS) continue;
      out.push({card, work, since});
    }
  }
  return out;
}

// 작업 발령인가. 원장이 send를 발령(tasks)과 우편으로 가를 때 쓰는 taskSend를 그대로 쓴다. 실행을 참조만 하는
// 일반 우편(taskId 없음, transport mailbox)·완료 통지는 발령이 아니다. 짝 dispatch 행은 taskId가 있을 때만 센다.
const isDispatch = e => e?.kind === 'dispatch' ? e.taskId != null : e != null && taskSend(e);

// 순서: 카드·업무로 후보 → 수집 때 접어 둔 발령 사실(메모리) → 이미 안내한 키(메모리 상태) → 남은 것만 원장 조회.
// 원장이 10배여도 정상 순회(모두 발령됐거나 이미 안내함)는 원장을 읽지 않는다. 감시기를 켠 뒤 처음과 세대가 바뀐 때만
// 종류 색인의 경보를 한 번 읽는다. state를 안 주는 직접 호출은 매번 원장에서 복원한다.
export function planNotSentNotices({cards, entries, works = [], now = Date.now(), extra = [], state = notSentState()}) {
  const found = candidates(cards, works, now);
  if (!found.length) return [];
  const stored = watchLedgerHandle(entries)?.facts.unusualDispatch ? null
    : watchSentTasks(works, watchScopeFacts(entries, cards));
  const unsent = stored ? found.filter(f => !stored.has(f.card.key)) : found;
  if (!unsent.length) return [];
  syncState(state, entries, extra, now);
  const fresh = unsent.filter(f => !state.keys.has(f.card.key) && !state.sent.has(f.card.key)
    && !resting(state.misses.get(f.card.key), now));
  if (!fresh.length) return [];
  // 저장한 발령 상태를 못 쓰는 경우(특이 발령 기록이 있는 원장): 후보 카드를 가리키는 사건만 읽는다.
  // 원장이 10배여도 그 카드들을 가리키는 사건 수만큼이고, 발령을 확인한 실행은 기억해 다시 읽지 않는다.
  if (!stored) {
    const identity = taskIdentity(cards);
    const wanted = new Map(fresh.map(f => [f.card.key, identity.taskIdFor(f.card)]));
    const taskIds = new Set(wanted.values());
    for (const e of watchCardEntries(entries, fresh.map(f => f.card), []) || []) {
      if (!isDispatch(e)) continue;
      if (wanted.has(e.executionKey)) state.sent.add(e.executionKey);
      else if (taskIds.has(e.taskId)) for (const [key, id] of wanted) if (id === e.taskId) state.sent.add(key);
    }
  }
  const groups = new Map();
  for (const f of fresh) {
    if (state.sent.has(f.card.key)) continue;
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
    `  전달: kadan dispatch ${shellQuote(card.role)} --task ${shellQuote(card.key)} ` +
    `--work ${shellQuote(work.key)} '<지시>'\n` +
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
// 전달되지 않은 것이 확실하면(delivery not-sent: 입력 보류·세션 없음·PID 다름 같은 전송 전 거절) held 기록으로
// 시도를 거둬 다음 훑기에 다시 보낸다. 보류가 아닌 거절은 notSent로 세어 3번까지는 훑기마다, 그 뒤로는 마지막 실패에서
// 하루가 지날 때마다 한 번만 다시 보낸다(오래된미확정·진행자격과 같은 상한). 전달됐거나(sent) 모르면(unknown·표시 없음)
// 1회로 친다 — 창에 이미 들어갔을 수 있는 글을 매 순회 다시 넣는 것보다 한 번 놓치는 편이 덜 나쁘다.
// 받는 감독의 세션이 꺼져 있으면(잠재움 포함) 보내지도 적지도 않고 다음 훑기에 다시 본다 — 1회를 헛되이 쓰지 않는다.
// state.keys는 원장에 실제로 남긴 줄만 따라간다: 시도·받는 쪽 모름을 남기면 더하고, held를 남기면 뺀다.
// 알림 보류로 거둔 감독은 다음 훑기부터 보내기 전에 창을 먼저 보고(hold: 역할 → 막힌 사유 또는 null), 아직 막혔으면
// 보내지도 적지도 않는다(진행자격 watch-proceed-notice.mjs와 같은 규칙). 순회가 10배여도 원장은 늘지 않는다(재시작하면 다시 2줄 남는다).
export function runNotSentNotices({cards, entries, works, now = Date.now(), send, record, liveSessions = null,
  pendingHeld = [], state = notSentState(), hold = null}) {
  const mark = keys => { for (const key of keys) state.keys.add(key); };
  const unmark = keys => { for (const key of keys) state.keys.delete(key); };
  const result = {sent: 0, unknownRecipient: 0, failed: 0, held: 0, offline: 0};
  const extra = [];
  for (const rec of pendingHeld.splice(0)) {
    try { record(rec); extra.push(rec); unmark(rec.executionKeys); } catch { pendingHeld.push(rec); }
  }
  for (const plan of planNotSentNotices({cards, entries, works, now, extra, state})) {
    const base = {
      kind: 'alert', by: 'watch', source: 'not-sent-notice', alertKind: NOT_SENT_NOTICE_KIND, level: 'AMBER',
      recipient: plan.recipient, executionKeys: plan.keys, resolved: true,
    };
    if (!plan.recipient) {
      result.unknownRecipient++;
      record({...base, delivered: false, reason: '받는 쪽 모름'});
      mark(plan.keys);
      continue;
    }
    if (liveSessions && !liveSessions.has(`kadan-${plan.recipient}`)) { result.offline++; continue; }
    if (state.holding.has(plan.recipient)) {
      if (hold?.(plan.recipient)) continue;
      state.holding.delete(plan.recipient);
    }
    try { record({...base, delivered: false, attempt: true, reason: '전달 시도'}); }
    catch { result.failed++; continue; }
    mark(plan.keys);
    try { send(plan.recipient, plan.message); result.sent++; }
    catch (error) {
      if (error?.delivery === 'not-sent') {
        const paused = isNotificationHold(error);
        if (paused) state.holding.add(plan.recipient);
        else for (const key of plan.keys) addMiss(state.misses, key, now);
        // 기록을 못 해 pendingHeld로 넘어가도 하루 대기를 잴 수 있게 실패 시각을 싣는다.
        const rec = {...base, delivered: false, held: true, ...(paused ? {} : {notSent: true, t: new Date(now).toISOString()}),
          reason: `보내지 못함(${error.message})`};
        try { record(rec); result.held++; unmark(plan.keys); }
        catch { pendingHeld.push(rec); result.failed++; }
        continue;
      }
      // 붙여넣기는 됐고 원장 기록만 실패한 경우(delivery sent)는 전달이다.
      const pasted = error?.delivery === 'sent';
      if (pasted) result.sent++; else result.failed++;
      const reason = pasted ? '전달됨(전송 기록 실패)' : `전달 불명확(${error.message})`;
      try { record({...base, delivered: pasted, reason}); } catch {}
      continue;
    }
    try { record({...base, delivered: true}); } catch {}
  }
  return result;
}
