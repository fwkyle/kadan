// Why: 감시 종류 색인이 다루는 종류와 열쇠 규칙. 다른 모듈을 불러오지 않는 잎 모듈이라
// 감시 수집 손잡이(watch-ledger-handle.mjs)가 색인 모듈의 의존(조회 캐시·원장)을 끌어오지 않고 종류만 확인할 수 있다.
// 이 데이터가 10배면? 종류 수는 고정이다.
const text = value => typeof value === 'string' ? value : '';
const bySession = entry => text(entry.session);
const none = () => '';
// 종류 → 대표 열쇠 하나. 감시 소비자가 종류로 찾는 사건만 적는다(send·mail-read·plan·watch-cycle·watch-scope는 넣지 않는다).
const KEYS = new Map([
  ['start', bySession], ['stop', bySession], ['revive', entry => text(entry.session ?? entry.target)],
  ['alert', entry => text(entry.id)],
  ['handover', entry => text(entry.handoverId)],
  ['done', entry => text(entry.role)],
  ['rate-limit-retry', entry => text(entry.key)],
  ['queue-resume', entry => text(entry.key)],
  ['auto-continue-resume', bySession],
  ['account-copy', bySession],
  ['watch-mail-reminder', entry => text(entry.mailId)],
  ['watch-mail-held', entry => text(entry.role)],
  ['watch-ai-request', bySession], ['watch-ai-report', bySession], ['watch-ai-retired', bySession],
  ['watch-ai-call', bySession], ['watch-ai-delivery', entry => text(entry.requestId)],
  ['sleeping-question-notice', entry => text(entry.role)],
  ['hierarchy-prune', none], ['autopilot', none], ['ocx-refresh', none],
]);
export const WATCH_KINDS = new Set(KEYS.keys());
export const watchKindKey = entry => KEYS.get(entry?.kind)?.(entry) ?? null;
