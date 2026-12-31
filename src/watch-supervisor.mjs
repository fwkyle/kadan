import { watchEntries, watchLedgerHandle } from "./watch-ledger-handle.mjs";
import { workEntries, currentResponsibility, isLeafSupervisor, turnState } from "./handover-state.mjs";
import { expiredWaitUntil } from "./wait-until.mjs";
import { isUserActor } from "./actors.mjs";
import { isDescendant } from "./hierarchy.mjs";
import { boardFromRole, supervisorForBoard } from "./board.mjs";
import { peerResponsibilities } from "./peer-mail.mjs";
import { ownerGenerations, isPreviousOwner } from "./owner-generation.mjs";
import { buildCardCenter } from "./card-center.mjs";
import { isSuperRole } from "./super-role.mjs";
import { shellQuote } from "./mail-instructions.mjs";

function startedAtMs(state) {
  const at = Date.parse(state?.startedAt);
  return Number.isFinite(at) ? at : 0;
}

// 감독 멈춤은 두 단계다(2026-10-05 [kyle] 결정): idleMs 동안 멈추면 본인에게(1단), 그 두 배가 되면 상위에게(2단).
// 두 단계는 다른 id라 1단은 2단이 뜨면 조용히 닫히고, 상위는 2단에서 처음 받는다. 움직이면 둘 다 닫힌다.
function idleAlert(baseId, role, session, openCards, idleFor, idleMs) {
  const stage = idleFor >= idleMs * 2 ? 2 : 1;
  return { id: stage === 2 ? `${baseId}:상위` : baseId, kind: "놀고 있음", level: "AMBER", role, session,
    openCards, idleMinutes: Math.floor(idleFor / 60_000), stage };
}

// 답을 기다리는 일은 묻는 쪽의 할 일이 아니다(2026-10-05 [kyle]). waits: [{ids, answerer}] — ids는 그 일의 실행 ID·카드 주소·
// 소속 워크(work:<키>), answerer는 답할 역할(사용자 결정이면 @user). 감독 role에게서 빼는 조건: 답할 쪽이 role 자신이나
// role 아래가 아니다. 즉 사용자 결정은 모두에게서 빠지고, 감독→슈퍼감독 질문은 묻는 감독에게서만 빠진다(답할 슈퍼감독에게는 할 일).
export function waitingExcluder(waits, parents) {
  const byId = new Map(), mails = new Map();
  for (const w of waits ?? []) for (const id of w.ids ?? []) {
    byId.set(id, [...(byId.get(id) ?? []), w.answerer]);
    if (w.mailId) mails.set(id, [...(mails.get(id) ?? []), { mailId: w.mailId, asker: w.asker, answerer: w.answerer }]);
  }
  const excluded = (taskId, role) => (byId.get(taskId) ?? []).some(a => a !== role && !(parents.has(a) && isDescendant(a, role, parents)));
  // 업무 대기 시각(answerer @wait-until)은 그 업무 자신의 할 일만 가린다. 그 업무에 이은 하위 요청 우편(linkedWorkIds)까지는 가리지 않는다.
  excluded.linked = (taskId, role) => (byId.get(taskId) ?? []).some(a => a !== "@wait-until" && a !== role && !(parents.has(a) && isDescendant(a, role, parents)));
  excluded.userWait = taskId => (byId.get(taskId) ?? []).includes("@user");
  excluded.answers = (taskId, role) => (byId.get(taskId) ?? []).includes(role);
  // role이 답할 질문 우편(우편 ID·질문자). 답 대기가 우편이 아닌 것(사용자 결정 등)이면 비어 있다.
  excluded.questions = (taskId, role) => (mails.get(taskId) ?? []).filter(m => m.answerer === role);
  return excluded;
}

// 카드는 assigned로 남았지만 실제로는 끝났거나 담당이 없는 실행의 카드 키(2026-10-21 절전 중단 사고: 작업자가 원장 done·stop 했는데
// 카드 status가 assigned라 업무를 계속 붙잡았다). 새 판정을 만들지 않고 카드 센터의 판정을 쓴다: 원장 done이 마지막 발령 뒤에 있으면
// doneButOpen, 마지막 발령이 미확정인데 담당 세션이 없으면 orphaned. liveSessions가 null이면 생존을 모르는 것이라 세션 소실은 보지 않는다.
// hold는 감독이 일부러 멈춘 것이라 여기서 다루지 않는다.
// 대상 카드 키와 같은 짧은 id를 공유하는 카드까지 함께 골라 taskIdentity 별칭 충돌 판정을 보존한다.
function selectAliasSafeCards(cards, targetKeys) {
  if (!targetKeys.size) return [];
  const targetIds = new Set();
  for (const card of cards ?? []) {
    if (targetKeys.has(card.key) && card.id) targetIds.add(card.id);
  }
  return (cards ?? []).filter(card => targetKeys.has(card.key) || (card.id && targetIds.has(card.id)));
}

// 살아 있는 세션 전체를 역할 목록으로 쓴다(카드에 등장하는 역할만 거르지 않는다).
// 실행을 인계받은 역할은 다른 카드에는 담당으로 없을 수 있다. 카드 역할만 보면 살아 있는 인계 역할을
// 없는 것(orphaned)으로 오판해 감독의 할 일로 되돌린다(2026-11-24 감독 승인한 기준 커밋 구멍 수정).
function liveRolesTree(liveSessions) {
  if (liveSessions == null) return [];
  const roles = [...liveSessions]
    .filter(session => typeof session === "string" && session.startsWith("kadan-"))
    .map(session => ({ role: session.slice(6), life: { state: "alive", pidState: "match" } }));
  return [{ roles }];
}

function filterExecutionEntries(entries, cards) {
  const keys = new Set(), ids = new Set();
  for (const card of cards) {
    if (card.key) keys.add(card.key);
    if (card.id) ids.add(card.id);
  }
  const relevant = [];
  // 감시 수집 손잡이면 그 카드들을 가리키는 사건과 확정 인계만 읽는다. 원장이 10배여도 대상 카드의 사건 수만큼이다.
  const handle = watchLedgerHandle(entries);
  for (const entry of handle ? handle.refs([...keys, ...ids], ['handover']) : entries) {
    if (entry?.broken) return null;
    if (entry?.kind === "handover" && entry.phase === "transferred") {
      relevant.push(entry);
    } else if ((entry?.kind === "send" || entry?.kind === "done")
      && (keys.has(entry.executionKey) || ids.has(entry.executionKey)
        || keys.has(entry.taskId) || ids.has(entry.taskId))) {
      relevant.push(entry);
    }
  }
  return relevant;
}

export function endedExecutionKeys({ cards, entries, liveSessions = null, now = Date.now() }) {
  try {
    const assignedKeys = new Set((cards ?? []).filter(c => c.status === "assigned").map(c => c.key));
    if (!assignedKeys.size) return new Set();
    const scopedCards = selectAliasSafeCards(cards, assignedKeys);
    const relevantEntries = filterExecutionEntries(entries, scopedCards);
    if (relevantEntries === null) return new Set();
    const center = buildCardCenter({
      cards: scopedCards.map(c => ({ ...c, history: c.history ?? [] })),
      entries: relevantEntries,
      tree: liveRolesTree(liveSessions),
      runtimeKnown: liveSessions != null,
      now,
    });
    const lastRun = c => [...c.runs].filter(r => r.role === c.role)
      .sort((a, b) => (Date.parse(a.sentAt ?? a.at) || 0) - (Date.parse(b.sentAt ?? b.at) || 0)).at(-1);
    return new Set([
      ...center.doneButOpen.filter(d => d.status === "assigned").map(d => d.key),
      ...center.cards.filter(c => c.status === "assigned" && lastRun(c)?.state === "orphaned").map(c => c.key),
    ]);
  } catch { return new Set(); } // 원장 손상 등 모르면 예전처럼 진행 중으로 둔다
}

// 차례 칸에 관계표 밖 글이 current로 적혀 있어 업무가 책임 감독에게 돌아온 경우의 값(B4b, 2026-10-23). 판정은 바꾸지 않고
// 경보 본문 안내에만 쓴다. 글 내용은 해석하지 않고 공백만 접어 40자에서 자른다. stale·unknown은 값 때문에 돌아온 것이 아니라 제외한다.
const TURN_VALUE_CAP = 40;
function outsideTurnValue(work, parents, cards) {
  const value = typeof work.turnOwner === "string" ? work.turnOwner.replace(/\s+/g, " ").trim() : "";
  if (!value || parents.has(work.turnOwner) || isUserActor(work.turnOwner) || turnState(work, cards) !== "current") return "";
  return value.length > TURN_VALUE_CAP ? `${value.slice(0, TURN_VALUE_CAP)}…` : value;
}

// 실행이 다 끝났거나 아직 없는 열린 워크는 책임 감독의 할 일이다(2026-10-05 [kyle]: "매번 내가 말해 줘야 다음 걸 한다").
// 진행 중 실행 = 카드가 assigned·hold인 것. draft·ready는 아직 발령 전이라 할 일로 본다.
// 단 assigned라도 endedKeys()에 든 실행(끝났거나 담당 세션이 없음)은 진행 중으로 세지 않는다. endedKeys는 처음 필요할 때 한 번만 계산한다.
// 할 일은 지금 차례(turnOwner)인 역할의 것이다(2026-10-16 [kyle]). 차례가 관계표에 없으면 책임 감독(owner)에게 둔다.
// owner만 보면 하위 감독 차례인 업무가 상위의 할 일로 세어지고 정작 차례인 쪽에는 가지 않았다.
// 대기 시각이 지나 다시 할 일이 된 업무: 멈춤 시작 시각은 대기 종료 시각 이후로 잡고(대기한 시간은 멈춘 시간이 아니다),
// 지난 지 24시간 안이면 본인 창 글에 한 구절을 붙이는 표시(waitedUntil)도 단다. 판정의 다른 기준은 그대로다.
function expiredWaitMark(work, now) {
  const until = expiredWaitUntil(work, now);
  if (until === null) return {};
  return { waitEnd: until, ...(now - until <= 24 * 60 * 60 * 1000 ? { waitedUntil: new Date(until).toISOString() } : {}) };
}
export function idleWorkEntries(works, cards, parents, endedKeys = () => new Set(), now = null, releases = [], profiles = null) {
  const byKey = new Map((cards ?? []).map(c => [c.key, c]));
  const openWorks = (works ?? []).filter(w => w?.status === "open"
    && parents.has(currentResponsibility(w, parents, cards, profiles).role));
  const openAssignedCards = () => {
    const targetKeys = new Set();
    for (const w of openWorks) {
      for (const x of w.executions ?? []) {
        if (byKey.get(x.key)?.status === "assigned") targetKeys.add(x.key);
      }
    }
    return selectAliasSafeCards(cards, targetKeys);
  };
  let ended = null;
  const inProgress = x => {
    const status = byKey.get(x.key)?.status;
    if (!["assigned", "hold"].includes(status)) return false;
    return !(status === "assigned" && (ended ??= endedKeys(openAssignedCards())).has(x.key));
  };
  return openWorks.filter(w => !(w.executions ?? []).some(inProgress))
    // 세대 판정 시각도 귀속한 역할에 맞춘다(currentResponsibility: 관찰 범위와 같은 함수).
    .map(w => { const { role, since } = currentResponsibility(w, parents, cards, profiles);
      // owner든 차례든 하위 없는 감독의 업무는 그 감독 몫이라는 표시. 업무마다 따로 정해 다른 업무의 유무에 흔들리지 않는다.
      const leafSupervisor = isLeafSupervisor(role, parents, profiles);
      const turnValue = outsideTurnValue(w, parents, cards);
      const { waitEnd, ...waited } = expiredWaitMark(w, now);
      // 할 일이 생긴 시각(t)은 기록 시각과 대기 종료 시각 중 늦은 쪽이다. 같은 감독의 다른 업무·카드의 시각은 건드리지 않는다.
      // 답 대기에서 풀린 결정(완전자율)의 풀린 시각도 같은 방식으로 멈춤의 시작이 된다: 그래야 본인 안내(1단)가 2단보다 먼저 간다.
      const released = Math.max(waitEnd ?? -Infinity, ...releases.filter(r => r.work === w.key && Number.isFinite(r.at)).map(r => r.at));
      const start = Number.isFinite(released) && !(Date.parse(w.at) >= released) ? released : undefined;
      const t = start !== undefined ? new Date(start).toISOString() : w.at;
      return { kind: "send", role, taskId: `work:${w.key}`, t, ownedAt: since, ...(leafSupervisor ? { leafSupervisor } : {}), ...(turnValue ? { turnValue, workRevision: w.revision } : {}), ...waited }; });
}

export function assessSupervisorIdle(
  entries,
  roleStates,
  now,
  idleMs,
  ledgerError = null,
  parents = new Map(),
  { works = [], cards = [], waits = [], roleWaits = new Set(), decisionReleases = [], peerEntries = entries, ownTurn = null, executionEntries = null, liveRoleSessions = null,
    // 잠든 역할(kadan sleep)의 세션 이름. 화면이 없는 것이 정상이라 "화면 없음" 모름 경보를 내지 않는다(일반 종료는 그대로 낸다).
    sleepingSessions = new Set(),
    // 세션을 일부러 껐는가(kadan stop). 화면 없음 경보의 사유 글만 바꾼다.
    stoppedOnPurpose = () => false,
    // 역할별 시작 프로필(Map 또는 함수). 작업 범위(entries)에는 start가 없어 부르는 쪽이 원장에서 읽어 준다.
    profiles = null,
    // 지금 열려 있는 경보 id(withoutNewOnMissed). 없으면 거르지 않는다.
    openAlertIds = null } = {}
) {
  const excluded = waitingExcluder(waits, parents);
  if (ledgerError) {
    return [
      {
        id: "ledger:unreadable",
        kind: "모름",
        level: "AMBER",
        ledgerError: ledgerError.message,
      },
    ];
  }

  // 감시 범위를 못 만든 주기에는 원장 전체가 온다. 손잡이면 호출 동안만 전부 읽는다(이 드문 길의 읽기 시간이 원장 크기에 비례한다).
  entries = workEntries(watchEntries(entries, null));
  // 명시한 역할은 이름 기반의 옛 판정과 중복하지 않는다.
  const mappedBoards = new Set([...parents.keys()].map(boardFromRole).filter(Boolean));
  const mappedTasks = new Set(entries.filter(entry => parents.has(entry?.role) && entry.taskId).map(entry => entry.taskId));
  const legacyEntries = entries.filter(entry => !parents.has(entry?.role) &&
    !(entry?.kind === "plan" && (mappedBoards.has(entry.board) || mappedTasks.has(entry.taskId))));
  const completed = new Set();
  for (const entry of legacyEntries) {
    const board = boardFromRole(entry?.role);
    if (entry?.kind === "done" && board && entry.taskId) {
      completed.add(`${board}\0${entry.taskId}`);
    }
  }

  const openByBoard = new Map();
  for (const entry of legacyEntries) {
    const board = entry?.kind === "plan" ? entry.board : boardFromRole(entry?.role);
    const at = Date.parse(entry?.t);
    if (!board || !Number.isFinite(at)) continue;
    if (
      (entry.kind === "plan" || entry.kind === "send") &&
      entry.taskId &&
      !completed.has(`${board}\0${entry.taskId}`)
    ) {
      const cards = openByBoard.get(board) ?? new Map();
      const previous = cards.get(entry.taskId);
      cards.set(entry.taskId, previous == null ? at : Math.min(previous, at));
      openByBoard.set(board, cards);
    }
  }

  const alerts = [];
  const liveSessions = [...roleStates.entries()]
    .filter(([, state]) => state?.alive)
    .sort((left, right) => startedAtMs(right[1]) - startedAtMs(left[1]))
    .map(([session]) => session);
  for (const [board, allCards] of openByBoard) {
    const role = supervisorForBoard(board, liveSessions) ?? `${board}-감독`;
    const cards = new Map([...allCards].filter(([taskId]) => !excluded(taskId, role)));
    if (!cards.size) continue;
    const session = `kadan-${role}`;
    const state = roleStates.get(session);
    // 재시작 틈으로 죽음을 한 순회 봐준 세션(assessRoles의 restartGap)은 화면이 없는 것이 당연하다.
    if (state?.deathActive || state?.restartGap) continue;
    if (!state?.alive || state.digest == null) {
      if (sleepingSessions.has(session)) continue;
      alerts.push({
        id: `idle:screen:${board}`,
        kind: "모름",
        level: "AMBER",
        role,
        session,
        openCards: cards.size,
        screenError: state?.screenError ?? "화면 없음",
      });
      continue;
    }
    const openedAt = Math.min(...cards.values());
    const idleFor = Math.min(now - openedAt, state.unchangedMs ?? 0);
    if (idleFor < idleMs) continue;
    alerts.push(idleAlert(`idle:${board}`, role, session, cards.size, idleFor, idleMs));
  }
  const requests = peerResponsibilities(peerEntries, parents, works, cards);
  // roleWaits: 업무·카드 없는 열린 채팅 결정(work:'')을 연 역할(2026-11-23). 그 역할이 답할 질문 우편 가운데 보낼 때 업무·실행 주소를 붙이지 않았고 업무에도 이어지지 않은 것(`mail:<우편ID>`)만
  // 사용자 답 대기로 뺀다. 업무·카드에 걸린 항목, 다른 역할의 항목, 다른 판정(완료후보·정체)은 가리지 않는다.
  const roleWaitsMail = (id, role) => roleWaits.has(role)
    && requests.some(r => r.taskId === id && r.role === role && !r.attached && !r.linkedWorkIds.length);
  const waiting = (id, role) => excluded(id, role) || roleWaitsMail(id, role)
    || requests.find(r => r.taskId === id)?.linkedWorkIds.some(key => excluded.linked(key, role));
  // 묻힌 일의 연결 id(요청 우편이 이은 워크)까지 같은 판정을 쓴다.
  const linked = (id, check) => check(id) || Boolean(requests.find(r => r.taskId === id)?.linkedWorkIds.some(check));
  waiting.userWait = id => linked(id, excluded.userWait);
  waiting.answers = (id, role) => linked(id, key => excluded.answers(key, role));
  waiting.questions = (id, role) => [id, ...(requests.find(r => r.taskId === id)?.linkedWorkIds ?? [])]
    .flatMap(key => excluded.questions(key, role));
  // 이전 세대 소속의 책임은 할 일에서 뺀다(owner-generation.mjs). 답 대기 요청(peerRequest)은 우편 세대 규칙을 따른다.
  // 원장이 10배여도 역할의 마지막 세대 경계 시각은 수집한 표에서 읽는다.
  const generations = watchLedgerHandle(peerEntries)?.facts.bounds ?? ownerGenerations(peerEntries);
  const current = entry => entry.peerRequest || entry.kind !== "send" || !parents.has(entry.role)
    || !isPreviousOwner(generations, entry.role, Object.hasOwn(entry, "ownedAt") ? entry.ownedAt : entry.t);
  // 발령 이력이 있는가는 세대 필터 전 원본 기준이다. 이전 세대 발령을 뺐다고 그 plan을 미발령 할 일로 되살리지 않는다.
  const all = [...entries, ...idleWorkEntries(works, cards, parents,
    // 원장 전체(executionEntries)를 모르면 끝난 실행을 가릴 수 없어 예전처럼 둔다.
    targetCards => (executionEntries
      ? endedExecutionKeys({ cards: targetCards, entries: executionEntries, liveSessions: liveRoleSessions, now })
      : new Set()),
    now, decisionReleases, profiles), ...requests];
  alerts.push(...assessHierarchyIdle(
    all.filter(current),
    roleStates, now, idleMs, parents, waiting,
    new Set(all.filter(e => e.kind === "send" && parents.has(e.role) && e.taskId).map(e => e.taskId)),
    ownTurn,
    sleepingSessions,
    stoppedOnPurpose,
  ));
  return withoutNewOnMissed(alerts, roleStates, openAlertIds);
}

// 1단: 감독 본인에게. 예전 --wake(30분 타이머에 고정 점검 목록)를 대신한다 — 근거(할 일 수·멈춘 시간)가 있는
// 문구만 보내고, 멈추지 않았으면 아무것도 보내지 않는다. 15분 더 멈추면 2단으로 상위에게 간다고 미리 알린다.
export function buildIdleNudge(alert) {
  return `놀고 있음 ${alert.session} (${idleCountsText(alert)}, ${alert.idleMinutes}분간 화면 변화 없음) — 판을 확인하고 다음 행동을 정하라. 이대로 ${alert.idleMinutes}분 더 멈추면 상위에게 알린다.${idleOwnText(alert) && ` ${idleOwnText(alert)}`}`;
}

// 감독 화면을 못 읽은 순회에는 놀고 있음을 새로 열지 않는다.
// 1단이 열려 있는데 2단이 될 차례면 1단을 그대로 둔다(닫으면 풀린 것으로 읽힌다).
function withoutNewOnMissed(alerts, states, openAlertIds) {
  if (!openAlertIds) return alerts;
  return alerts.flatMap(alert => {
    const missed = alert.kind === "놀고 있음" && states.get(alert.session)?.screenMissed;
    if (!missed || openAlertIds.has(alert.id)) return [alert];
    const first = alert.id.replace(/:상위$/u, "");
    return openAlertIds.has(first) ? [{ ...alert, id: first, stage: 1 }] : [];
  });
}

// 센 항목을 세 가지로 가른다: 본인 차례 / 하위 역할 차례 / 사용자 답 대기. 앞의 하나만 재촉의 근거이고 나머지는 참고다.
export function idleCountsText(alert) {
  const parts = [`본인 차례 ${alert.openCards}건`];
  for (const [role, n] of Object.entries(alert.lower ?? {})) parts.push(`하위 ${role} 차례 ${n}건`);
  if (alert.userWait) parts.push(`사용자 답 대기 ${alert.userWait}건`);
  return parts.join(" / ");
}

const ITEM_CAP = 20;

// 본인 차례인 이유: 답할 질문(우편이 걸림) > 미발령 계획 > 내 차례. 판정(mine)은 바꾸지 않고 이유만 붙인다.
// 질문은 전체 우편 ID와 질문자를 짝으로 남긴다(닫는 답장은 우편마다 그 질문자에게 가야 한다).
function ownReason(entry, role, answers, questions) {
  const id = entry.taskId;
  if (entry.peerRequest) {
    return { id, reason: "답할 질문", questions: [{ mailId: entry.mailId, asker: entry.asker ?? null }] };
  }
  if (answers(id, role)) {
    const asked = questions(id, role).slice(0, 3);
    return { id, reason: "답할 질문", ...(asked.length ? { questions: asked.map(m => ({ mailId: m.mailId, asker: m.asker ?? null })) } : {}) };
  }
  return { id, reason: entry.kind === "plan" ? "미발령 계획" : "내 차례", ...(entry.turnValue ? { turnValue: entry.turnValue, workRevision: entry.workRevision } : {}), ...(entry.waitedUntil ? { waitedUntil: entry.waitedUntil } : {}) };
}

const BODY_ITEMS = 5;

// 알림 본문에 붙일 본인 차례 항목과 이유(최대 5개, 넘으면 `외 N건`). 원장에 이유가 없는 옛 기록이면 빈 글자다.
// 질문마다 `전체 우편ID ← 질문자`와 그 질문자에게 가는 닫는 명령을 적는다.
export function idleOwnText(alert) {
  const why = alert.idleItems?.ownWhy;
  if (!why?.length) return "";
  const shown = why.slice(0, BODY_ITEMS);
  const names = shown.map(w => `${w.id} (${w.reason}${w.questions?.length ? ` ${w.questions.map(q => `${q.mailId} ← ${q.asker ?? "질문자 미상"}`).join(", ")}` : ""})`);
  const rest = (alert.openCards ?? why.length) - shown.length;
  // 같은 질문이 업무 항목과 동료 요청 항목에 함께 걸릴 수 있다. (질문자, 우편ID)가 같으면 명령도 같으므로 한 번만 적는다.
  const closes = [...new Set(shown.flatMap(w => w.questions ?? [])
    .map(q => `kadan send ${q.asker ?? "<질문자>"} --reply-to ${q.mailId} --reply-final '답'`))];
  const hint = closes.length ? ` 답했으면 질문마다 닫는다: ${closes.join(" ; ")}` : "";
  return `본인 차례: ${names.join(", ")}${rest > 0 ? ` 외 ${rest}건` : ""}.${hint}`;
}

// 차례 칸의 관계표 밖 글 값 안내 두 줄(B4b). 첫 항목 하나만 안내한다. 값은 이미 40자에서 잘려 있다.
export function idleTurnHint(alert) {
  const waited = alert?.idleItems?.ownWhy?.find(w => w.waitedUntil && w.id?.startsWith("work:"));
  const lines = waited ? [`대기 시각(${hhmmLocal(waited.waitedUntil)})이 지나 ${waited.id.slice(5)} 업무가 다시 할 일이 되었습니다.`] : [];
  return [...lines, ...idleTurnValueHint(alert)];
}
const hhmmLocal = iso => new Date(iso).toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", hour12: false });
function idleTurnValueHint(alert) {
  const item = alert?.idleItems?.ownWhy?.find(w => w.turnValue && w.id?.startsWith("work:"));
  if (!item) return [];
  const work = shellQuote(item.id.slice(5));
  // 저장소는 오래된 화면의 쓰기를 거절하므로(revision 검사) 감시기가 아는 현재 revision을 명령에 채운다. 그 사이 바뀌면 거절되어 work show로 새 값을 본다.
  const revision = Number.isInteger(item.workRevision) ? item.workRevision : "<revision>";
  return [`차례 칸 값 '${item.turnValue}'는 관계표에 없어 책임 감독에게 계속 갑니다.`,
    `사용자 답을 기다리면 \`--turn-owner @user\`, 밖에서 기다리면 \`kadan work update ${work} --revision ${revision} --status hold --next-action '…' --note '외부 대기'\`로 멈추세요. 거절되면 \`kadan work show ${work}\`로 새 revision을 보세요. 시각이 정해진 대기(24시간 안)는 \`--wait-until <ISO 시각>\`으로 그때까지만 조용히 둘 수 있습니다(보류는 끝나는 시각이 없는 멈춤).`];
}

// 1단 본인 창 글에만 붙는 등록 명령 꼴(2026-10-22). 말로만 기다리면 감시가 답 대기로 못 알아보고 '놀고 있음'을 되풀이한다.
// 판정은 바꾸지 않는다. 꼴은 역할 프로필로 고른다(isSuperRole): 슈퍼감독은 kyle 결정(decision request)이고, 직속 상위가
// 역할이면 상위에게 묻는 우편 꼴을 덧붙인다. 일반감독은 상위 역할에게 보내는 우편 꼴만 있고, 상위가 @user이거나 모르면
// 실행하지 못할 명령이라 안내하지 않는다. 첫 항목이 '답할 질문'이어도 안내하지 않는다.
// 실행 카드 항목은 --execution(전체 카드 주소)을 넣어야 그 카드가 대기에서 빠진다. 아는 값만 채우고 인용한다.
// ctx: { parents, profiles, cards, works }
export function idleRegisterHint(alert, ctx = {}) {
  const parents = ctx.parents instanceof Map ? ctx.parents : new Map(Object.entries(ctx.parents ?? {}));
  const up = parents.get(alert?.role);
  const item = alert?.idleItems?.ownWhy?.[0];
  if (!item || item.reason === "답할 질문") return "";
  const sup = isSuperRole(alert.role, parents, ctx.profiles ?? null);
  const toRole = up && up !== "@user" ? up : null;
  if (!sup && !toRole) return "";
  let work = null, exec = null;
  if (item.id.startsWith("work:")) work = item.id.slice(5);
  else {
    const hits = (ctx.cards ?? []).filter(c => c.key === item.id || c.id === item.id);
    exec = hits.length === 1 ? hits[0].key : null;
    if (exec) work = (ctx.works ?? []).find(w => (w.executions ?? []).some(x => x.key === exec))?.key ?? null;
  }
  const workArg = work ? shellQuote(work) : "<업무주소>";
  const decision = `kadan decision request ${exec ? shellQuote(exec) : "<카드키>"} --work ${workArg} --question '<질문>' --option '<선택1>' --option '<선택2>' --recommend '<추천>' --reason '<이유>'`;
  const target = work && !exec ? ` --work ${shellQuote(work)}`
    : ` --execution ${exec ? shellQuote(exec) : "<실행키>"}${work ? ` --work ${shellQuote(work)}` : ""}`;
  const mail = toRole ? `kadan mail ${shellQuote(toRole)}${target} --expect-reply '<질문>'` : "";
  const tail = "멈춘 것이면 등록하지 말고 다음 행동을 한다.";
  if (sup && mail) return `상위·kyle의 답을 실제로 기다리는 중일 때만 등록한다. kyle 결정을 기다리면: ${decision}. 상위(${toRole})의 답을 기다리면: ${mail}. ${tail}`;
  return `상위·kyle의 답을 실제로 기다리는 중일 때만 등록한다: ${sup ? decision : mail}. ${tail}`;
}

// 일부러 끈 감독이 남긴 본인 차례 일의 수. 이미 모은 항목만 센다(원장을 다시 읽지 않는다). 질문은 우편 ID로 한 번만 세고,
// 업무(work:)와 미발령 계획은 실행이 아니므로 세지 않는다.
function leftBehind(cards, role, dutyOf, answers, questions) {
  const runs = new Set(), asked = new Set();
  for (const entry of cards) {
    if (entry.peerRequest) { asked.add(entry.mailId ?? entry.taskId); continue; }
    if (entry.kind === "send" && dutyOf(entry) === role && !entry.taskId.startsWith("work:")) runs.add(entry.taskId);
    if (!answers(entry.taskId, role)) continue;
    const mails = questions(entry.taskId, role);
    for (const id of mails.length ? mails.map(m => m.mailId) : [entry.taskId]) asked.add(id);
  }
  return { runs: runs.size, questions: asked.size };
}

export function assessHierarchyIdle(entries, states, now, idleMs, parents, excluded = () => false, assignedTaskIds = null, ownTurn = null,
  sleepingSessions = new Set(), stoppedOnPurpose = () => false) {
  const userWaiting = excluded.userWait ?? (() => false), answers = excluded.answers ?? (() => false);
  const questions = excluded.questions ?? (() => []);
  const pending = new Map();
  for (const entry of entries) {
    if (!parents.has(entry?.role) || !entry.taskId) continue;
    const key = `${entry.role}\0${entry.taskId}`;
    if (entry.kind === "send") pending.set(key, entry);
    if (entry.kind === "done") pending.delete(key);
  }
  const supervisors = new Set([...parents.values()].filter(role => parents.has(role)));
  for (const entry of entries) if (entry.peerRequest) supervisors.add(entry.role);
  // 아직 미발령인 plan은 같은 판의 직속 감독 한 명에게만 귀속한다.
  const assigned = assignedTaskIds ?? new Set(entries.filter(entry => parents.has(entry?.role) && entry.taskId && entry.kind === "send").map(entry => entry.taskId));
  for (const entry of entries) {
    if (entry?.kind !== "plan" || assigned.has(entry.taskId)) continue;
    const candidates = [...supervisors].filter(role => boardFromRole(role) === entry.board);
    const owners = candidates.filter(role => !candidates.some(other => other !== role && isDescendant(other, role, parents)));
    if (owners.length === 1) pending.set(`plan\0${entry.board}\0${entry.taskId}`, { ...entry, role: owners[0] });
  }
  // 하위가 아직 없는 감독의 업무는 그 업무만 본인 몫이다. 발령·계획의 귀속(supervisors)은 바꾸지 않는다.
  // 점검 범위 밖이라 상태가 없는 감독이면 그 경보가 버려지므로(watch-runner의 observedSessions) 지금처럼 상위 몫으로 둔다.
  const isLeafWork = entry => entry.leafSupervisor === true && states.has(`kadan-${entry.role}`);
  // 그 일을 책임지는 감독: 감독 역할이 받은 일은 그 감독, 작업자가 받은 일은 작업자의 직속 상위.
  const dutyOf = entry => supervisors.has(entry.role) || isLeafWork(entry) ? entry.role : parents.get(entry.role);
  const alerts = [];
  for (const role of new Set([...supervisors, ...entries.filter(isLeafWork).map(entry => entry.role)])) {
    const below = [...pending.values()].filter(entry => isDescendant(entry.role, role, parents)
      && (supervisors.has(role) || isLeafWork(entry)));
    const open = below.filter(entry => !excluded(entry.taskId, role));
    // 재촉의 근거는 본인 차례 일뿐이다(2026-10-16 [kyle]). 하위 감독 차례 일은 그 감독의 1단 → 2단(상위) 경로로 올라온다.
    // 내가 답할 차례인 질문이 걸린 일도 본인 차례다(감독 → 슈퍼감독 질문은 답할 슈퍼감독의 할 일).
    const mine = entry => dutyOf(entry) === role || answers(entry.taskId, role);
    const cards = open.filter(mine);
    if (!cards.length) continue;
    ownTurn?.add(role); // 시간 기준(idleMs) 전에 센다 — 감독 정기 확인이 같은 계산을 재사용한다.
    const lower = {};
    for (const entry of open) if (!mine(entry)) lower[dutyOf(entry)] = (lower[dutyOf(entry)] ?? 0) + 1;
    const waitIds = [...new Set(below.filter(entry => userWaiting(entry.taskId)).map(entry => entry.taskId))];
    const items = {
      own: cards.map(entry => entry.taskId).slice(0, ITEM_CAP),
      lower: open.filter(entry => !mine(entry)).map(entry => entry.taskId).slice(0, ITEM_CAP),
      userWait: waitIds.slice(0, ITEM_CAP),
      // 본인 차례인 이유(own과 같은 순서·같은 20개 상한). 글자는 키·고정 낱말·ID뿐이고, 관계표 밖 차례 값(turnValue)만 40자로 자른 원문이다.
      ownWhy: cards.slice(0, ITEM_CAP).map(entry => ownReason(entry, role, answers, questions)),
    };
    const extra = { lower, userWait: waitIds.length, idleItems: items };
    const session = `kadan-${role}`;
    const state = states.get(session);
    if (state?.deathActive || state?.restartGap) continue;
    if (!state?.alive || state.digest == null) {
      // 잠든 감독은 본인 차례 일이 남아 있어도 화면이 없는 것이 정상이다(재운 사람이 알고 넘겼다). 깨우면 다시 본다.
      if (sleepingSessions.has(session)) continue;
      alerts.push({ id: `idle:hierarchy:screen:${role}`, kind: "모름", level: "AMBER",
        role, session, openCards: cards.length, screenError: state?.screenError ?? "화면 없음",
        ...(stoppedOnPurpose(session) ? { stoppedLeft: leftBehind(cards, role, dutyOf, answers, questions) } : {}) });
      continue;
    }
    // 하위 담당자가 실제로 진행하면 상위의 조용한 대기는 이상이 아니다. 화면을 못 읽은 하위도 마지막에 센 시간으로 함께 본다.
    const active = [state, ...cards.flatMap(entry => [entry.role, ...(entry.activityRoles ?? [])]
      .map(role => states.get(`kadan-${role}`)))]
      .filter(item => item?.alive);
    const openedAt = Math.min(...cards.map(entry => Date.parse(entry.t)).filter(Number.isFinite));
    const idleFor = Math.min(now - openedAt, ...active.map(item => item.unchangedMs ?? 0));
    if (idleFor < idleMs) continue;
    alerts.push({ ...idleAlert(`idle:hierarchy:${role}`, role, session, cards.length, idleFor, idleMs), ...extra });
  }
  return alerts;
}
