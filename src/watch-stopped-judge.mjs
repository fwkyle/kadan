// Why: "사람을 기다리는 중"과 "할 일이 있는데 멈춘 것"을 가른다. 여기는 한 순회의 자료만 보는 계산이고 파일·원장을 읽지 않는다.
// 이미 있는 판정 함수(결정 대기·사용자 차례·대기 시각·일부러 끔·화면 문구)를 그대로 쓰고 새 기준을 만들지 않는다.
import {boardFromRole} from './board.mjs';
import {joinNoticeRows} from './claude-limit-line.mjs';
import {repoOfKey} from './dashboard/front.mjs';
import {accountSwitchDialog, genericChoiceDialog} from './choice-dialog.mjs';
import {currentResponsibility, userTurnWaitList} from './handover-state.mjs';
import {USER_RECIPIENT} from './hierarchy.mjs';
import {SECRETARY} from './mailbox.mjs';
import {canonicalRoleName} from './cli-basics.mjs';
import {expiredWaitUntil, waitUntilList} from './wait-until.mjs';
import {waitingExcluder} from './watch-supervisor.mjs';
import {withoutWorkingResumeStops} from './watch-status-line.mjs';
import {currentStopPhrases, currentUsageLimit, phraseOfLine} from './watch-stop-phrases.mjs';
import {isTopRole} from './watch-super-first.mjs';
import {writtenWaiting} from './work-waiting.mjs';

export const sessionOf = role => `kadan-${canonicalRoleName(role)}`;
const ACCOUNT_IDS = new Set(['auth-token', 'no-api-key', 'claude-auto-continue-stopped']);
const LOGIN_IDS = new Set(['claude-login-timeout', 'claude-login-expired']);
const LIVE_CARDS = new Set(['draft', 'ready', 'assigned', 'hold']);
const PAUSED_CARDS = ['cancelled', 'hold'];
// 감시기가 보냈거나 기록용으로 저절로 생긴 우편. 멈춘 곳일수록 많이 가므로 할 일로도 활동으로도 세지 않는다.
const automatic = letter => Boolean(letter.notificationOnly || letter.systemGenerated) || letter.by === 'watch';

// 로그인 시간 초과·만료 줄이 `/login`을 안내하는가. 좁은 창에서는 `/login`이 다음 줄로 접혀 있어 이어 붙여 본다.
function asksLogin(screen, line) {
  if (/\/login\b/u.test(line)) return true;
  const rows = screen.split('\n'), at = rows.findLastIndex(row => row.trim() === line);
  return at >= 0 && /\/login\b/u.test(joinNoticeRows(rows, at, {slash: true})?.line ?? '');
}

// 사람이나 초기화를 기다리는 화면인가. recovering: 감시기가 이미 자동으로 이어 주고 있는 세션.
// 로그인 문제인지 계정 문제인지 구분되지 않으면 늘 account다.
export function classifyScreen(screen, {recovering = false} = {}) {
  if (typeof screen !== 'string') return null;
  const lines = [...withoutWorkingResumeStops(screen, currentStopPhrases(screen)).values()];
  const phrases = lines.map(line => ({id: phraseOfLine(line)?.id, line}));
  if (!recovering && phrases.some(p => LOGIN_IDS.has(p.id) && asksLogin(screen, p.line))) {
    return {reason: 'login'};
  }
  // 로그인 만료 줄과 활성 한도 바닥글이 같이 보이면 위의 login이 먼저다(로그인하지 않으면 한도가 풀려도 이어지지 않는다).
  const limit = currentUsageLimit(screen);
  if (limit) return {reason: 'usage-limit', line: limit.line};
  if (accountSwitchDialog(screen)) return {reason: 'account', detail: 'dialog'};
  if (!recovering && phrases.some(p => ACCOUNT_IDS.has(p.id) || LOGIN_IDS.has(p.id))) {
    return {reason: 'account', detail: 'unclear'};
  }
  if (!recovering && phrases.length) return {reason: 'api-error'};
  return genericChoiceDialog(screen) ? {reason: 'unknown'} : null;
}

// 역할·업무가 어느 레포의 것인가. 관계표의 최상위 감독 이름으로 정해 `Rottie/…` 업무와 `rottie-슈퍼감독`을 한 레포로 묶는다.
export function repoPlaces(parents, cards, cardRole) {
  const known = new Map(), roleRepo = new Map();
  const topOf = role => {
    const seen = new Set();
    let current = role;
    while (parents.has(current) && !seen.has(current)) {
      if (isTopRole(parents, current)) return current;
      seen.add(current);
      current = parents.get(current);
    }
    return null;
  };
  for (const role of parents.keys()) {
    const top = topOf(role);
    if (!top || role === SECRETARY) continue;
    const repo = boardFromRole(top) ?? top;
    roleRepo.set(role, {repo, top});
    known.set(repo.toLowerCase(), {repo, top});
  }
  const ofKey = key => known.get(repoOfKey(key).toLowerCase()) ?? {repo: repoOfKey(key), top: null};
  // 관계표에 없는 역할은 맡은 실행의 레포로 본다.
  for (const card of cards) {
    if (card?.status !== 'assigned') continue;
    const role = cardRole(card);
    if (role && !roleRepo.has(role)) roleRepo.set(role, ofKey(card.key));
  }
  return {ofKey, ofRole: role => roleRepo.get(role) ?? null,
    of: (role, key) => roleRepo.get(role) ?? ofKey(key)};
}

function closedToUserWorks({works, cards, waits, parents, env, now}) {
  const closed = new Set([...userTurnWaitList(works, cards, env), ...waitUntilList(works, now)].map(w => w.work));
  for (const wait of waits) {
    const ids = wait.ids ?? [];
    // 답할 쪽이 관계표 안의 역할이면(완전자율로 풀린 결정 등) 그 역할의 할 일이지 사용자 대기가 아니다.
    const outside = !parents.has(wait.answerer);
    // 실행을 짚은 대기는 그 실행만 가린다. 같은 업무의 다른 실행이 멈춘 것은 따로 본다.
    if (outside && ids.length && ids.every(id => id.startsWith('work:'))) {
      for (const id of ids) closed.add(id.slice('work:'.length));
    }
  }
  return closed;
}

// 지금 누군가 해야 할 일의 목록. 기다리는 것이 정당한 일(결정·사용자 차례·hold·대기 시각 등)은 처음부터 넣지 않는다.
// offDuty(role): 비서·자유 세션·일부러 끈 역할·재운 역할. 그 역할의 실행은 업무 책임자의 일로 넘어간다.
// 반환: {todos: [{id, repo, top, role, kind, at}], places, waitingRoles: 채팅 결정이나 맡은 실행·업무가 답·hold·시각을 기다리는 역할}
export function collectTodos({parents, works, cards, letters, waits, roleWaits, now, env, offDuty, cardRole}) {
  const places = repoPlaces(parents, cards, cardRole);
  const excluded = waitingExcluder(waits, parents);
  const closed = closedToUserWorks({works, cards, waits, parents, env, now});
  const workByKey = new Map(works.map(work => [work.key, work])), workOfCard = new Map();
  for (const work of works) for (const run of work.executions ?? []) workOfCard.set(run.key, work);
  const cardByKey = new Map(cards.map(card => [card.key, card]));
  const shut = work => Boolean(work) && (work.status !== 'open' || closed.has(work.key));
  const cardWaits = (card, role) => excluded(card.key, role) || excluded(card.id, role) || roleWaits.has(role);
  const todos = [], held = new Set(), taken = new Set(), assigned = new Set();
  const waitingRoles = new Set(roleWaits);
  // at: 이 일이 시작된 시각. 대기 시각이 막 지난 업무는 그때부터다(기다린 시간은 멈춘 시간이 아니다).
  const add = (id, role, key, kind, at, work = null) => todos.push({id, role, kind, ...places.of(role, key),
    at: Math.max(Date.parse(at ?? '') || 0, work ? expiredWaitUntil(work, now) ?? 0 : 0)});
  // 우편·질문이 이어진 업무가 끝났거나 멈춰 있거나 사람을 기다리면 그 우편도 지금 할 일이 아니다.
  const idle = ({work, card}, role) => shut(work) || PAUSED_CARDS.includes(card?.status)
    || (card && (excluded(card.key, role) || excluded(card.id, role)))
    || (work && excluded(`work:${work.key}`, role));
  // 켜져 있어야 할 역할이 아직 읽지 않은 우편. 끝난 실행의 우편은 감독이 이미 정리한 일이다.
  const unread = letters.flatMap(letter => {
    const role = letter.currentRecipient ?? letter.role;
    if (letter.read !== false || letter.previousGeneration || automatic(letter)) return [];
    if (!parents.has(role) || role === USER_RECIPIENT || offDuty(role) || roleWaits.has(role)) return [];
    const card = cardByKey.get(letter.executionKey);
    const work = workByKey.get(letter.workKey) ?? workOfCard.get(card?.key);
    return card?.status === 'done' || idle({card, work}, role) ? [] : [{letter, role, work}];
  });
  const mailed = new Map();
  for (const {letter, work} of unread) {
    if (work) mailed.set(work.key, Math.max(mailed.get(work.key) ?? 0, Date.parse(letter.t) || 0));
  }

  for (const card of cards) {
    if (!['assigned', 'hold'].includes(card.status)) continue;
    const work = workOfCard.get(card.key), role = cardRole(card);
    if (card.status === 'hold') { held.add(work?.key); waitingRoles.add(role); continue; }
    if (card.workType === 'coordination') continue;
    assigned.add(work?.key);
    if (shut(work)) { waitingRoles.add(role); continue; }
    if (cardWaits(card, role)) { held.add(work?.key); waitingRoles.add(role); continue; }
    if (offDuty(role)) continue;
    taken.add(work?.key);
    add(`card:${card.key}`, role, card.key, 'card', card.at, work);
  }
  // resting: 맡은 업무가 기다리는 책임자. leading: 작업자가 지금 하고 있는 업무의 책임자(결과를 받아야 하므로 쉬는 것이 아니다).
  const resting = new Set(), leading = new Set();
  for (const work of works) {
    if (!['open', 'hold'].includes(work.status)) continue;
    const holder = currentResponsibility(work, parents, cards).role;
    const role = holder === USER_RECIPIENT ? work.owner : holder;
    if (!role || role === USER_RECIPIENT) continue;
    if (taken.has(work.key)) { leading.add(role); continue; }
    // 기다린다고 적은 업무는 맡긴 실행도 안 읽은 우편도 없을 때만 뺀다. 우편 때문에 남은 일은 그 우편이 온 때부터다.
    const waiting = writtenWaiting(work) && !assigned.has(work.key);
    if (shut(work) || held.has(work.key) || excluded(`work:${work.key}`, role) || (waiting && !mailed.has(work.key))) {
      resting.add(role);
      continue;
    }
    if (holder === USER_RECIPIENT || offDuty(role) || roleWaits.has(role)) continue;
    const at = waiting ? Math.max(Date.parse(work.at) || 0, mailed.get(work.key)) : null;
    add(`work:${work.key}`, role, work.key, 'work', at ? new Date(at).toISOString() : work.at, work);
  }
  for (const role of resting) if (!leading.has(role)) waitingRoles.add(role);
  // 답할 질문과, 완전자율로 풀려 요청한 역할이 진행할 차례가 된 결정.
  for (const wait of waits) {
    const role = wait.answerer;
    if (!['mail', 'decision'].includes(wait.kind) || !parents.has(role)) continue;
    if (offDuty(role) || roleWaits.has(role)) continue;
    const ids = wait.ids ?? [], card = ids.map(id => cardByKey.get(id)).find(Boolean);
    const workId = ids.find(id => id.startsWith('work:'))?.slice('work:'.length);
    if (idle({card, work: workByKey.get(workId) ?? workOfCard.get(card?.key)}, role)) continue;
    add(`answer:${wait.mailId ?? wait.ref}`, role, card?.key ?? workId, 'answer', null);
  }
  // 우편만으로 멈춤이 되는 것은 최상위 감독뿐이다.
  for (const {letter, role, work} of unread) {
    if (isTopRole(parents, role)) add(`mail:${letter.mailId}`, role, letter.workKey, 'mail', letter.t, work);
  }
  return {todos, places, waitingRoles};
}

// 레포마다 "무엇이 움직였나"를 가르는 표지. 열린 업무·실행·우편만 담고 감시기가 만든 우편은 뺀다.
// 반환: Map(repo → {marks: [글자], at: 가장 늦은 기록 시각(ms)})
export function repoActivity({works, cards, letters, places, cardRole, now}) {
  const found = new Map();
  const mark = (repo, text, ...times) => {
    const row = found.get(repo) ?? {marks: [], at: 0};
    row.marks.push(text);
    for (const time of times) row.at = Math.max(row.at, Date.parse(time ?? '') || 0);
    found.set(repo, row);
  };
  for (const work of works) {
    if (work.status !== 'open') continue;
    const repo = places.of(work.owner, work.key).repo, expired = expiredWaitUntil(work, now);
    mark(repo, `w ${work.key} ${work.revision ?? ''} ${work.at ?? ''}`, work.at,
      expired === null ? null : new Date(expired).toISOString());
  }
  for (const card of cards) {
    if (!LIVE_CARDS.has(card.status)) continue;
    const text = `c ${card.key} ${card.revision ?? ''} ${card.status} ${card.activityAt ?? ''}`;
    mark(places.of(cardRole(card), card.key).repo, text, card.at, card.activityAt);
  }
  for (const letter of letters) {
    if (automatic(letter)) continue;
    const place = places.ofRole(letter.currentRecipient ?? letter.role);
    // 우편을 읽거나 답한 것도 진행이다. 읽은 우편이 목록에서 빠지는 경우는 표지가 사라져 같은 결과가 된다.
    const state = `${letter.read ? 1 : 0} ${letter.replyStatus ?? ''}`;
    if (place) mark(place.repo, `m ${letter.mailId} ${state}`, letter.t);
  }
  return found;
}

// 역할마다 "그 역할이 직접 남긴 것". 화면이 그대로여도 여기가 바뀌면 나아간 것이다.
// recordAt: 그 역할 이름으로 적힌 마지막 업무·실행 기록이나 보낸 우편의 시각. inbox: 아직 읽거나 답하지 않은 우편.
// 새 우편이 온 것은 받는 역할이 한 일이 아니므로, 부르는 쪽은 inbox에서 사라진 것만 활동으로 본다.
export function roleRecords({works, cards, letters, now}) {
  const found = new Map();
  const of = role => found.get(role) ?? found.set(role, {recordAt: 0, inbox: []}).get(role);
  const note = (role, time) => {
    const at = role ? Date.parse(time ?? '') : NaN;
    if (at <= now && at > of(role).recordAt) of(role).recordAt = at;
  };
  for (const work of works) { note(work.by ?? work.owner, work.at); note(work.turnBy, work.turnAt); }
  for (const card of cards) { note(card.by, card.at); note(card.activityRole, card.activityAt); }
  for (const letter of letters) {
    if (automatic(letter)) continue;
    note(letter.by, letter.t);
    const role = letter.currentRecipient ?? letter.role;
    if (role && letter.read === false && letter.replyStatus !== 'answered') of(role).inbox.push(String(letter.mailId));
  }
  return role => found.get(role) ?? {recordAt: 0, inbox: []};
}
