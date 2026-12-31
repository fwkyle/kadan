import {watchEntries, watchLedgerHandle} from './watch-ledger-handle.mjs';
import {taskIdentity,taskConnectionError} from './task-identity.mjs';
import {effectiveCardRole, workEntries, responsibilityTargets} from './handover-state.mjs';
import {peerResponsibilities} from './peer-mail.mjs';
import {ownerGenerations,isPreviousOwner} from './owner-generation.mjs';
import {watchScopeFacts, watchScopeGenerations, watchSentTasks} from './watch-scope-facts.mjs';
import {isDescendant} from './hierarchy.mjs';
import {isUserActor} from './actors.mjs';
import {SECRETARY} from './mailbox.mjs';
import {waitingLetters} from './mailbox-queries.mjs';
import {isAnswerWaiting} from './mailbox-state.mjs';
import {superProfiles} from './super-role.mjs';
import {reportFloor} from './card-center.mjs';

// 이번 발령의 대기 보고와 결과 등록을 인정하기 시작하는 시각. 착수한 뒤 온 보충 글(startReportAt)은 이 기준을 뒤로 밀지 않고,
// 명시 재발령은 민다. 대기와 결과가 같은 기준을 써야 보충 글이 결과 앞에 오든 뒤에 오든 확정 대기 표시가 빠지지 않는다.
// 담당의 결과가 그 착수 보고보다 앞서면 마지막 전달 시각을 쓴다: 결과를 등록하고 대기 메모로 끝낸 실행인지 재발령 전의 옛 결과인지
// 마지막 발령 줄만으로는 가를 수 없어 감시에 남긴다. 발령 시각을 읽을 수 없으면 NaN이라 역시 감시에 남는다.
function dispatchFloor(card, role, sent) {
  const at = Date.parse(sent?.t);
  if (!Number.isFinite(at)) return at;
  const floor = reportFloor({sentAt: sent.t, startReportAt: sent.startReportAt});
  return card.result?.by === role && !(Date.parse(card.result.at) >= floor) ? at : floor;
}

// 담당이 이번 발령 뒤에 결과를 등록했고 원장 done은 아직 없는 실행인가. 결과를 등록한 실행의 '대기 중'은
// 답을 기다리는 것이 아니라 감독의 확정을 기다리는 것이라, 대기 표시로 감시에서 빼지 않는다.
// 종료 메모를 '대기 중'으로 남긴 실행이 감시 범위에서 빠져 완료후보·놀고 있음이 둘 다 나지 않던 구멍을 메운다.
// 결과 등록 뒤 그 실행을 처리할 사람(handled: 발령한 역할·상위 감독·업무 책임 감독·사용자)이 카드를 고쳤으면 이미 본 것이라
// 예전처럼 대기로 둔다. 그 밖의 역할이 남긴 기록은 감독의 처리가 아니므로 감시에 남긴다(누군지 모르면 알리는 쪽).
// 카드의 마지막 기록 하나만 보므로, 감독이 고친 뒤 담당이 다시 기록하면 다시 확정 대기로 센다(알리는 쪽으로 틀린다).
export function resultAwaitsConfirmation(card, role, sent, handled = () => false) {
  if (!resultOfDispatch(card, role, sent)) return false;
  return card.by === role || !(Date.parse(card.at) > Date.parse(card.result.at)) || !handled(card.by);
}

// 지금 담당이 이번 발령 뒤에 등록한 결과인가. 재발령 전의 결과와 다른 담당이 등록한 결과는 지금 결과가 아니다.
// 감시 범위 판정과 감시 AI 입력이 같은 기준을 쓴다.
export function resultOfDispatch(card, role, sent) {
  const at = Date.parse(card.result?.at);
  return card.result?.by === role && at >= dispatchFloor(card, role, sent);
}

// previous를 주면 이전 세대 소속이라 거른 발령을 거기 담는다(대시보드 "이전 세대 업무" 건수, owner-generation.mjs).
// held를 주면 대기 표시라서 뺀 실행을 거기 담는다(같은 한 번의 훑기. 정지 화면 검사 전용: watch-waiting-stop.mjs).
// 원장이 10배여도 정상 수집은 읽을 때 확인한 손상 여부와 배정 카드의 상태를 쓴다.
function activeExecutions(cards, entries, parents, works, excludeWaiting, previous = null, held = null) {
  if (!watchLedgerHandle(entries)?.brokenChecked && entries.some(entry => entry?.broken)) throw new Error('감시 대상 원장 읽기 실패');
  const identity=taskIdentity(cards);
  const facts = watchScopeFacts(entries, cards);
  // 저장한 사실이 없을 때만(옛 자료·원문 조회로 부른 경우) 원장을 읽는다. 손잡이는 호출 동안만 전부 읽고 놓는다.
  // 이 데이터가 10배면? 이 드문 길의 읽기 시간이 10배다. 정상 주기는 저장한 사실만 쓴다.
  const projected = facts ? [] : workEntries(watchEntries(entries, null),identity);
  const pending = new Map();
  for (const entry of projected) {
    if (!entry.role || !entry.taskId || entry.transport === 'mailbox' || taskConnectionError(entry)) continue;
    const key = `${entry.role}\0${entry.taskId}`;
    if (entry.kind === 'send') pending.set(key, entry);
    if (entry.kind === 'done') pending.delete(key);
  }
  const tasks = [];
  const generations = watchScopeGenerations(entries, facts);
  const supervisors = new Set(parents.values());
  const inactive = new Set(works.filter(w => w.status !== 'open').flatMap(w => w.executions.map(e => e.key)));
  // 결과 등록 뒤 카드를 고친 사람이 그 실행을 처리할 사람인가: 발령한 역할, 담당의 상위 감독(관계표), 그 실행이 속한 업무의 책임 감독, 사용자.
  // 이미 받은 관계표·발령 기록·업무 목록만 본다. 업무 책임 감독 표는 필요할 때 한 번만 만든다.
  let owners = null;
  const handledBy = (card, role, sent) => by => by === sent.by || isUserActor(by) || (parents.has(role) && isDescendant(role, by, parents))
    || by === (owners ??= new Map(works.flatMap(w => w.executions.map(e => [e.key, w.owner])))).get(card.key);
  for (const card of cards) {
    if (card.status !== 'assigned' || card.workType === 'coordination' || inactive.has(card.key)) continue;
    const value = facts?.cards.get(card);
    const role = value ? value.role : effectiveCardRole(card, entries,identity);
    // 이름을 추측하지 않고 실제 하위 역할을 관리하는 상위를 제외한다.
    if (!role || role === '@user' || supervisors.has(role)) continue;
    const sent = value ? value.sent : pending.get(`${role}\0${identity.taskIdFor(card)}`);
    if (!sent || !['resolved','unregistered'].includes(sent.taskConnection?.state)) continue;
    // 새 세대가 시작되기 전에 이 이름에 붙은 책임은 새 세션의 할 일이 아니다. 인계·재배정으로 새 세대 뒤에 붙었으면 현재 세대다.
    if (isPreviousOwner(generations, role, Object.hasOwn(sent, 'ownedAt') ? sent.ownedAt : sent.t)) { previous?.push({kind:'execution', key:card.key, role}); continue; }
    const waiting = card.activity === 'waiting' && card.activityRole === role && Date.parse(card.activityAt) >= dispatchFloor(card, role, sent);
    const awaitsConfirmation = waiting && resultAwaitsConfirmation(card, role, sent, handledBy(card, role, sent));
    if (excludeWaiting && waiting && !awaitsConfirmation) {
      held?.push({role, taskId:identity.taskIdFor(card), ...(card.key?{executionKey:card.key}:{}), by:sent.by ?? null, t:sent.t, card});
      continue;
    }
    tasks.push({kind:'send', role, taskId:identity.taskIdFor(card), ...(card.key?{executionKey:card.key}:{}), t:sent.t, ...(Object.hasOwn(sent,'ownedAt')?{ownedAt:sent.ownedAt}:{}),
      ...(sent.startReportAt===undefined?{}:{startReportAt:sent.startReportAt}),
      ...(awaitsConfirmation?{awaitsConfirmation:true}:{})});
  }
  return tasks;
}

// 작업자 화면 감시와 감독의 정기 응답 점검은 대기 조건이 다르다.
// waiting:true면 대기 표시로 감시에서 뺀 실행을 waitingSessions로 함께 돌려준다(세션·역할·실행 키·발령한 역할·발령 시각·카드).
// sessions·entries는 그대로라 자동 재개·큐 재개·정체 판정·감시 AI는 대기 세션을 보지 않는다. 감시 중인 다른 실행이 있는
// 역할의 세션은 이미 sessions에 있으므로 waitingSessions에 넣지 않는다(같은 화면을 두 길로 보지 않는다).
export function buildWatchScope(cards, entries, parents = new Map(), works = [], {waiting = false} = {}) {
  const held = waiting ? [] : null;
  const tasks = activeExecutions(cards, entries, parents, works, true, null, held);
  const sessions = new Set(tasks.map(e => `kadan-${e.role}`));
  if (!held) return {sessions, entries:tasks};
  return {sessions, entries:tasks,
    waitingSessions:held.map(e => ({session:`kadan-${e.role}`, ...e})).filter(e => !sessions.has(e.session))};
}

// 아래 감독이 직속 상위에게 보내 아직 답을 못 받은 질문. 발령된 실행이 하나도 없어도 그 상위는 답할 수 있어야 한다(KDN-TODO-1132:
// 답할 최상위 감독이 한도로 멈췄는데 점검 범위 밖이라 14시간 동안 경보가 없었다). 점검 범위에만 쓴다: 답할 책임 목록(peerResponsibilities)과
// 놀고 있음 규칙은 바꾸지 않는다(업무에 붙인 질문은 원래 상위의 할 일이라, 범위에 들면 그 규칙이 그대로 적용된다).
// 감독인지는 시작 기록의 프로필로 보고, 프로필이 없는 옛 역할만 관계표에서 하위를 둔 상위인지로 본다.
// 업무 조건은 슈퍼 간 질문과 같다: 붙인 업무가 열려 있지 않거나, 이 우편을 받아 만든 업무가 일시정지면 뺀다.
// 이 데이터가 10배면? 수집 때 준비한 답 대기 우편과 접힌 프로필 표만 읽는다. 남은 질문 수 × 업무 수만큼 비교하고 지난 우편 수와는 무관하다.
function upwardQuestions(entries, parents, works) {
  const asked = waitingLetters(entries).filter(q => isAnswerWaiting(q) && q.mailId && q.previousGeneration !== true
    && parents.get(q.currentSender) === q.currentRecipient);
  if (!asked.length) return [];
  const profiles = superProfiles(entries), managers = new Set(parents.values());
  return asked.filter(q => {
    const profile = profiles.get(q.currentSender);
    if (profile ? !['conductor', 'super'].includes(profile) : !managers.has(q.currentSender)) return false;
    const original = works.find(w => w.key === q.workKey
      || (q.executionKey && w.executions?.some(e => e.key === q.executionKey)));
    return !(original && original.status !== 'open')
      && !works.some(w => w.status === 'hold' && w.mailRefs?.some(ref => ref === q.mailId || ref === q.digest));
  }).map(q => ({kind:'send', role:q.currentRecipient, taskId:`mail:${q.mailId}`, t:q.t,
    mailId:q.mailId, asker:q.currentSender}));
}

export function buildSupervisorScope(cards, entries, parents = new Map(), works = []) {
  const active = activeExecutions(cards, entries, parents, works, false);
  const tasks = [];
  const facts = watchScopeFacts(entries, cards);
  const generations = watchScopeGenerations(entries, facts);
  // 사슬의 끝(상위가 @user인 최상위 감독)까지 포함한다. 최상위를 빼면 그 세션의 죽음·정체는 누구도
  // 알리지 않는 사각이 된다(2026-10-05 점검). 활성 실행이 아래에 있을 때만 대상인 규칙은 다른 감독과 같다.
  // 하위 없는 새 감독의 차례를 가릴 때만 프로필을 한 번 읽는다(감시 손잡이면 접힌 표, 배열이면 start 훑기 한 번).
  let profiles = null;
  const profilesOf = () => profiles ??= superProfiles(entries);
  const complete = new Set(); // 상위 사슬을 끝까지 넣은 역할
  // top: 사슬 끝의 최상위까지 넣는가. 프로필만으로 책임자가 된 새 감독 때문에 최상위를 새로 점검하지는 않는다(kyle 알림이 늘지 않게).
  const add = (role, entry, {top = true} = {}) => {
    const visited = new Set();
    // 비서는 감시 대상이 아니다(docs/flows.md, peer-mail·watch-mail과 같은 기준). 비서로 올라가는 단계에서 멈춘다.
    while (role && role !== '@user' && role !== SECRETARY && !visited.has(role)) {
      visited.add(role);
      const parent = parents.get(role);
      if (!parent) break; // 관계를 모르면 옛 전역 슈퍼감독을 임의로 붙이지 않는다.
      if (parent === '@user' && !top) break;
      tasks.push({...entry, subject:entry.role, role});
      if (top) complete.add(role);
      if (parent === '@user') break;
      role = parent;
    }
  };
  for (const entry of active) add(parents.get(entry.role), entry);
  for (const request of peerResponsibilities(entries, parents, works, cards)) add(request.role, request);
  const sent = watchSentTasks(works, facts) ?? new Set(workEntries(watchEntries(entries, null),cards)
    .filter(e => e.kind === 'send' && e.taskId && e.transport !== 'mailbox' && !taskConnectionError(e))
    .map(e => e.executionKey || e.taskId));
  for (const work of works) {
    if (work.status !== 'open' || !work.executions.some(e => sent.has(e.key))) continue;
    // 실행을 모두 끝내도 업무 최종 확인이 남으면 책임 감독은 응답 가능해야 한다.
    const opened = work.history?.findLast(e => e.action === 'reopen' || e.action === 'create');
    // 책임 대상(역할, 시각)은 이전 세대 목록과 같은 responsibilityTargets로 구한다.
    for (const {role, since, byProfile} of responsibilityTargets(work, parents, cards, profilesOf)) {
      if (since && isPreviousOwner(generations, role, since)) continue;
      add(role, {role, taskId:`work:${work.key}`, t:opened?.at ?? null, workKey:work.key}, {top:!byProfile});
    }
  }
  // 받는 감독이 다른 일로 이미 범위에 들었으면 더하지 않는다(그때는 상위 사슬도 이미 들어 있다).
  // 더하면 질문이 오갈 때마다 책임 지문(watchResponsibility)이 바뀌어 진행 중인 관찰이 버려진다.
  // 새 감독의 차례로만 든 역할은 최상위가 빠져 있다. 그 역할의 항목은 그대로 두고, 아직 빠진 윗사슬부터 이어 넣는다.
  const listed = new Set(tasks.map(e => e.role)), covered = new Set(complete);
  for (const question of upwardQuestions(entries, parents, works)) {
    let role = question.role;
    while (listed.has(role) && !covered.has(role)) role = parents.get(role);
    if (!covered.has(role)) add(role, question);
  }
  return {sessions:new Set(tasks.map(e => `kadan-${e.role}`)), entries:tasks};
}

// 이전 세대 소속이라 할 일 계산에서 빠진 발령(대시보드에 건수로 보인다). 원장·카드는 그대로다.
export function previousGenerationExecutions(cards, entries, parents = new Map(), works = []) {
  const previous = [];
  activeExecutions(cards, entries, parents, works, false, previous);
  return previous;
}

// 이전 세대 소속이라 할 일에서 빠진 열린 업무. works는 withEffectiveOwner로 현재 책임과 ownedAt을 얹은 것이다.
// 감시 범위와 같은 책임 대상 목록을 쓴다: 대상이 모두 이전 세대일 때만 여기에 나오고, 하나라도 현재면 감시 범위에 남는다.
export function previousGenerationWorks(works, entries, parents = new Map(), cards = null) {
  const generations = ownerGenerations(entries);
  let profiles = null;
  const profilesOf = () => profiles ??= superProfiles(entries);
  return (works ?? []).filter(w => {
    if (w?.status !== 'open') return false;
    const targets = responsibilityTargets(w, parents, cards, profilesOf).filter(t => parents.has(t.role));
    return targets.length > 0 && targets.every(t => t.since && isPreviousOwner(generations, t.role, t.since));
  }).map(w => ({kind: 'work', key: w.key, role: w.owner}));
}
