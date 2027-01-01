// Why: 카단 역할이 멈춘 채 30분이 지나면 그것만 맥 알림으로 알린다. 사용자가 답할 결정이나 일부러 멈춘 일은 알리지 않는다.
// 감시기 순회 끝에 tick(자료)을 한 번 부른다. 자료는 그 순회가 이미 읽은 값뿐이고 여기서 원장·우편·화면을 다시 읽지 않는다.
//
// 10배 비용: 원장 기록이 10배여도 순회당 추가 원장 읽기는 0회다. 판정은 O(열린 업무 + 살아 있는 역할 + 최상위 미확인 우편)이고
// 받은 업무·카드 배열을 메모리에서 몇 번 거르는 일만 전체 카드 수에 비례한다. 쓰기는 수 KB 파일 두 개를 한 번씩 바꾸는 것뿐이다.
//
// 읽지 못한 순회의 방향: 새 멈춤을 만들지도, 있던 멈춤을 풀지도 않는다. 결정 목록을 못 읽은 채 알리면
// 사용자를 기다리는 일이 멈춤으로 나가고, 화면을 못 읽었다고 풀면 같은 멈춤이 새 멈춤으로 다시 울린다.
import {createHash} from 'node:crypto';
import {SECRETARY} from './mailbox.mjs';
import {mailboxLetters} from './mailbox-state.mjs';
import {stableScreenText} from './idle-screen-clock.mjs';
import {changeDigest, missedScreen} from './watch-roles.mjs';
import {anyStopWordInBottom} from './watch-stop-phrases.mjs';
import {statusProgress, workingClockText} from './watch-status-line.mjs';
import {classifyScreen, collectTodos, repoActivity, roleRecords, sessionOf} from './watch-stopped-judge.mjs';
import {findReset, pinReset} from './watch-stopped-reset.mjs';
import {itemText, noticeText} from './watch-stopped-text.mjs';
import {fileStore, isMoment, publicStatus, staleAfterSec, usableState, MAX_UNREADABLE_CARRY_CYCLES, REALERT_EVERY_MS,
  STOP_REASONS, STOPPED_AFTER_MS, STOPPED_VERSION, WAKE_GRACE_SEC} from './watch-stopped-store.mjs';

export {MAX_UNREADABLE_CARRY_CYCLES, REALERT_EVERY_MS, staleAfterSec, STOPPED_AFTER_MS, WAKE_GRACE_SEC}
  from './watch-stopped-store.mjs';

const UNREADABLE_PROBLEM = '감시 자료를 3회 연속 읽지 못해 멈춤 여부를 알 수 없습니다';
// 이 사유의 역할은 화면 글자가 바뀌어도(남은 시간 표시 등) 일한 것으로 치지 않는다.
const FROZEN_REASONS = new Set(['usage-limit', 'login', 'account']);
const rank = reason => STOP_REASONS.indexOf(reason);
const iso = ms => new Date(ms).toISOString();
const isMap = value => value instanceof Map;

const freshState = () => ({version: STOPPED_VERSION, seq: 0, lastAt: null, seeded: false, misses: 0,
  repos: {}, roles: {}, letters: {}, items: []});

// 감시기는 판독기가 추린 우편을 넘긴다. 판독기 없이 부른 순회(시험·부분 조립)만 받은 원장 배열에서 우편을 만든다.
function lettersOf({letters, fallbackEntries = null, errors = {}}) {
  if (Array.isArray(letters)) return letters;
  if (errors.ledger || !Array.isArray(fallbackEntries)) return null;
  try { return mailboxLetters(fallbackEntries); } catch { return null; }
}

function globalProblems(input, watched) {
  const {errors = {}} = input, found = [];
  if (errors.sessions || !isMap(input.observations)) found.push('sessions-unreadable');
  if (errors.ledger || !Array.isArray(input.letters)) found.push('ledger-unreadable');
  if (errors.cards || !Array.isArray(input.cards) || !Array.isArray(input.works)) found.push('cards-unreadable');
  if (errors.decisions || !Array.isArray(input.waits)) found.push('decisions-unreadable');
  if (errors.hierarchy || !isMap(input.parents)) found.push('hierarchy-unreadable');
  if (watched.length && watched.every(([, seen]) => missedScreen(seen))) found.push('screen-unreadable');
  return found;
}

// 화면이 바뀌었는지 보는 지문. 쉬는 화면에서 저절로 바뀌는 바닥글·자동 압축 안내·숫자는 뺀다.
// 안내 줄은 위에 빈 줄을 달고 나타나므로 빈 줄도 뺀다.
const restingDigest = screen => changeDigest(stableScreenText(screen).replace(/\n(?:[^\S\n]*\n)+/gu, '\n'));

// 할 일이 우편뿐인 역할에게 가장 먼저 온 우편의 시각. 그 우편에 답하는 일은 따로 세지 않는다. 다른 할 일이 있으면 0이다.
function firstMailAt(todos, role) {
  const mine = todos.filter(todo => todo.role === role), mails = mine.filter(todo => todo.kind === 'mail');
  const answers = new Set(mails.map(todo => todo.id.replace(/^mail:/u, 'answer:')));
  const onlyMail = mails.length > 0 && mine.every(todo => todo.kind === 'mail' || answers.has(todo.id));
  return onlyMail ? Math.min(...mails.map(todo => todo.at)) : 0;
}

// 역할 한 명의 지난 상태와 이번 화면을 비교한다. 반환값의 progressed는 "이번 순회에 움직였다"이다.
// acted: 화면과 별개로 그 역할이 남긴 기록이 바뀌었다. resetBase: 날짜 없는 초기화 시각을 읽는 기준.
// 막힌 때(since)와 다르면 block에 함께 적어 둔다: 첫 화면에서 시각이 잘려 다음 순회에 읽어도 기준이 같아야 한다.
function advanceRole(prev, seen, {now, delta, seed, blockSeed, resetBase, recovering, timeZone, acted}) {
  const screen = seen.screen, clockText = workingClockText(screen);
  const {status, moving} = statusProgress(screen, prev?.clockSec ?? null);
  const working = status?.kind === 'working' && !anyStopWordInBottom(screen);
  const running = moving || (working && (!prev || clockText !== prev.clockText));
  const digest = restingDigest(screen);
  const found = running ? null : classifyScreen(screen, {recovering});
  // 감시기가 방금 이 창에 글을 넣었으면(absorb) 그 때문에 바뀐 글자는 활동이 아니다.
  const changed = Boolean(prev) && prev.digest !== digest && !prev.absorb;
  const restarted = prev ? prev.startedAt !== (seen.startedAt ?? null) : seed === now;
  const progressed = !FROZEN_REASONS.has(found?.reason) && (running || changed || restarted || acted);
  const next = {digest, clockSec: status?.clockSec ?? null, clockText, startedAt: seen.startedAt ?? null, absorb: false,
    idleMs: progressed ? 0 : prev ? prev.idleMs + delta : now - seed, block: null};
  if (found) {
    const old = prev?.block;
    const block = old ? {...old, ms: old.ms + delta} : {ms: now - blockSeed, since: blockSeed, reset: null,
      ...(resetBase === blockSeed ? {} : {resetBase})};
    if (found.reason === 'usage-limit') {
      const base = isMoment(block.resetBase) ? block.resetBase : block.since;
      block.reset = pinReset(block.reset, findReset(screen, found.line, {now, base, timeZone}), now);
    }
    next.block = {...block, reason: found.reason, detail: found.detail ?? null};
  }
  return {next, progressed};
}

// 이번 순회에 보이는 멈춤을 지난 순회의 멈춤과 잇는다. 이어지는 동안 id·시작 시각·알림 횟수·2시간 셈이 유지된다.
// 여럿이 하나로 합쳐지면 가장 먼저 시작한 항목의 값을 쓴다. 하나가 여러 역할로 쪼개지면 첫 역할이 id를 갖고,
// 나머지는 새 id를 받되 시작 시각과 알림 셈은 물려받는다(쪼개졌다고 다시 울리지 않는다).
function inherit(previous, candidates, create) {
  const oldest = [...previous].sort((a, b) => a.startedMs - b.startedMs || a.seq - b.seq);
  const whole = oldest.find(item => item.kind === 'repo');
  const history = item => ({startedMs: item.startedMs, alertSeq: item.alertSeq, alertedAt: item.alertedAt,
    sinceAlertMs: item.sinceAlertMs, stoppedMs: item.stoppedMs});
  const identity = item => ({id: item.id, seq: item.seq, ...history(item)});
  let given = false;
  const ordered = whole
    ? [...candidates].sort((a, b) => Number(b.roles[0] === whole.roles[0]) - Number(a.roles[0] === whole.roles[0]))
    : candidates;
  return ordered.map(found => {
    if (found.kind === 'repo') return oldest.length ? {...found, ...identity(oldest[0])} : create(found);
    const same = oldest.find(item => item.kind === 'role' && item.roles[0] === found.roles[0]);
    if (same) return {...found, ...identity(same)};
    if (!whole) return create(found);
    if (!given) { given = true; return {...found, ...identity(whole)}; }
    return {...create(found, whole.startedMs), ...history(whole)};
  });
}

export function createStoppedWatch({home, intervalMs = 60_000, notify = () => null, env = process.env,
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone, store = fileStore(home)}) {
  let state = null, firstTick = true, lastAwakeAt = null;

  // awakeAt: 이 순회를 시작할 때의 깨어 있던 시계. 앞뒤로 읽혔으면 그 차이가 깨어 있던 시간이라, 잠과 일이 섞인 간격(slept)도
  // 통째로 버리지 않고 깨어 있던 만큼만 센다.
  function passedMs(now, slept, awakeAt) {
    const gap = state.lastAt === null ? 0 : now - state.lastAt;
    const awake = Number.isFinite(awakeAt) && Number.isFinite(lastAwakeAt) ? Math.max(0, awakeAt - lastAwakeAt) : null;
    lastAwakeAt = awakeAt;
    if (gap < 0) return 0;
    if (awake !== null) return Math.min(gap, awake);
    // 시계를 못 읽었으면 잠이 섞인 간격과 꺼져 있던 간격은 버리고, 켜진 채 길어진 순회는 다 센다(진짜 멈춤을 놓치지 않는 쪽).
    return slept === true || (firstTick && gap > intervalMs * 3) ? 0 : gap;
  }

  // 전역 실패: 항목은 그대로 두고 알리지 않는다. 다음에 읽힌 순회에서 이어 판정한다.
  function carryAll(reasons, delivered, now, delta) {
    state.misses += 1;
    for (const item of state.items) item.sinceAlertMs += delta;
    for (const role of delivered) if (state.roles[role]) state.roles[role].absorb = true;
    return finish(now, reasons.map(reason => ({repo: '*', reason})), null, []);
  }

  function finish(now, unreadable, message, alerted) {
    state.lastAt = now;
    firstTick = false;
    const problem = state.misses > MAX_UNREADABLE_CARRY_CYCLES ? UNREADABLE_PROBLEM : null;
    const items = [...state.items].sort((a, b) => a.startedMs - b.startedMs || a.seq - b.seq)
      .map(item => ({...item, since: iso(item.startedMs), text: itemText(item, {now, timeZone})}));
    const status = publicStatus({problem, checkedAt: iso(now), staleAfterSec: staleAfterSec(intervalMs),
      wakeGraceSec: WAKE_GRACE_SEC, items, unreadable});
    let writeError = null, notifyError = null;
    // 먼저 저장하고 알린다. 저장 직후 꺼지면 알림 한 번을 놓칠 수 있지만 재시작 뒤 같은 알림이 두 번 나가지는 않는다.
    try { store.save(state, status); } catch (error) { writeError = error?.code ?? '저장 실패'; }
    if (message) {
      try { notifyError = notify(message) ?? null; } catch (error) { notifyError = error?.code ?? '알림 실패'; }
    }
    return {status, message, alerted, writeError, notifyError};
  }

  // 역할·레포의 마지막 기록 시각. 처음 켰을 때 "이미 30분 넘게 멈춰 있었나"를 여기서 센다.
  function seedTimes({todos, activity, places, watched, cards, cardRole, records}, now) {
    const roles = new Map();
    const note = (role, time) => { if (time <= now && time > (roles.get(role) ?? 0)) roles.set(role, time); };
    for (const [, seen] of watched) {
      note(seen.role, Date.parse(seen.startedAt ?? '') || 0);
      note(seen.role, records(seen.role).recordAt);
    }
    for (const todo of todos) if (todo.kind !== 'mail') note(todo.role, todo.at || 0);
    for (const card of cards) {
      if (card.status === 'assigned') note(cardRole(card), Date.parse(card.activityAt ?? '') || 0);
    }
    const repos = new Map([...activity].map(([repo, row]) => [repo, Math.min(now, row.at)]));
    for (const [role, time] of roles) {
      const repo = places.ofRole(role)?.repo;
      if (repo) repos.set(repo, Math.max(repos.get(repo) ?? 0, time));
    }
    // 시각을 하나도 모르면 지금부터 센다.
    return {role: role => roles.get(role) || now, repo: repo => repos.get(repo) || now};
  }

  function tick(input) {
    const {now, slept = false, awakeAt = null, parents, observations, liveSessions = null, profiles = new Map(), waits,
      roleWaits = new Set(), sleepingSessions = new Set(), stoppedOnPurpose = () => false,
      retrySessions = new Set(), resumedSessions = new Set(), deliveredRecipients = new Set(),
      cardRole = card => card.role, works, cards} = input;
    const letters = lettersOf(input);
    state ??= usableState(store.load()) ?? freshState();
    const delta = passedMs(now, slept, awakeAt);
    const solo = role => role === SECRETARY || profiles.get(role) === 'solo';
    const watched = isMap(observations)
      ? [...observations].filter(([, seen]) => seen?.role && seen.alive !== false && !solo(seen.role)) : [];
    const failed = globalProblems({...input, letters}, watched);
    if (failed.length) return carryAll(failed, deliveredRecipients, now, delta);
    state.misses = 0;

    const offDuty = role => {
      const session = sessionOf(role);
      return solo(role) || sleepingSessions.has(session) || stoppedOnPurpose(session);
    };
    const {todos, places, waitingRoles} = collectTodos(
      {parents, works, cards, letters, waits, roleWaits, now, env, offDuty, cardRole});
    const activity = repoActivity({works, cards, letters, places, cardRole, now});
    const records = roleRecords({works, cards, letters, now});
    const cold = !state.seeded;
    const seeds = cold ? seedTimes({todos, activity, places, watched, cards, cardRole, records}, now) : null;

    const live = new Set(watched.map(([, seen]) => seen.role)), missed = new Set(), moved = new Set(), roles = {};
    // 관찰 대상이 아니어도 켜져 있는 역할은 "켜진 역할 없음"에서 뺀다.
    for (const role of liveSessions ? parents.keys() : []) {
      if (!solo(role) && liveSessions.has(sessionOf(role))) live.add(role);
    }
    const todoRoles = new Set(todos.map(todo => todo.role)), byRepo = Map.groupBy(todos, todo => todo.repo);
    // 이 역할이 막힌 것을 멈춤으로 세는가. 한도·로그인·계정으로 막힌 역할은 자기 할 일이 없어도 곧 일을 받지 못한다.
    // 결정·hold를 기다리거나 레포에 할 일이 없는 동안은 세지 않고, 막힌 시간도 쌓지 않는다.
    const blockCounts = (role, reason) => todoRoles.has(role) || (FROZEN_REASONS.has(reason)
      && !waitingRoles.has(role) && byRepo.has(places.ofRole(role)?.repo));
    for (const [session, seen] of watched) {
      const {role} = seen, prev = state.roles[role], {recordAt, inbox} = records(role);
      // 새 기록을 남겼거나, 지난 순회에 있던 우편을 읽거나 답했다.
      const unread = new Set(inbox);
      const acted = Boolean(prev) && (recordAt > prev.recordAt || prev.inbox.some(id => !unread.has(id)));
      if (missedScreen(seen)) {
        missed.add(role);
        if (!prev) continue;
        const moves = acted && !FROZEN_REASONS.has(prev.block?.reason);
        if (moves) moved.add(places.ofRole(role)?.repo);
        roles[role] = {...prev, idleMs: moves ? 0 : prev.idleMs, recordAt, inbox,
          absorb: prev.absorb || deliveredRecipients.has(role)};
        continue;
      }
      const recovering = retrySessions.has(session) || resumedSessions.has(session);
      const seed = cold ? seeds.role(role) : now;
      // 자기 할 일이 없는 역할은 세션을 켠 시각밖에 모른다. 언제 막혔는지 알 수 없으니 처음 본 때부터 센다.
      const resetBase = todoRoles.has(role) ? seed : now;
      // 처음 켠 순회에 할 일이 우편뿐이면 그 우편이 온 때부터 센다. 그 전에 막혀 있던 시간은 멈춘 시간이 아니다.
      const blockSeed = cold ? Math.max(resetBase, Math.min(now, firstMailAt(todos, role))) : resetBase;
      const {next, progressed} = advanceRole(prev, seen,
        {now, delta, seed, blockSeed, resetBase, recovering, timeZone, acted});
      if (progressed) moved.add(places.ofRole(role)?.repo);
      roles[role] = {...next, recordAt, inbox, absorb: deliveredRecipients.has(role)};
    }
    for (const [role, row] of Object.entries(roles)) {
      if (!row.block) continue;
      // paused: 지난 순회까지 세지 않았다. 풀린 순회도 0에서 시작해 기다린 시간이 섞이지 않게 한다.
      const paused = !blockCounts(role, row.block.reason);
      if (paused || row.block.paused) row.block = {...row.block, ms: 0, since: now, resetBase: undefined, paused};
    }
    state.roles = roles;

    const mailAges = {};
    for (const todo of todos) {
      if (todo.kind !== 'mail') continue;
      const before = state.letters[todo.id];
      mailAges[todo.id] = before !== undefined ? before + delta : cold && todo.at ? Math.max(0, now - todo.at) : 0;
    }
    state.letters = mailAges;

    const missedRepos = new Set([...missed].map(role => places.ofRole(role)?.repo));
    const repos = {}, items = [];
    const create = (found, startedMs = found.startedMs) => {
      const seq = ++state.seq;
      return {...found, id: `stop:${found.repo}:${startedMs}-${seq}`, seq, startedMs, alertSeq: 0, alertedAt: null,
        sinceAlertMs: 0};
    };
    for (const [repo, list] of byRepo) {
      const marks = [...(activity.get(repo)?.marks ?? []), ...list.map(todo => `t ${todo.id}`)].sort();
      const sign = createHash('sha256').update(marks.join('\n')).digest('hex').slice(0, 32);
      const before = state.repos[repo], blind = missedRepos.has(repo);
      const progressed = moved.has(repo) || (before ? before.sign !== sign : !cold);
      const since = progressed ? now : before?.since ?? seeds.repo(repo);
      const idleMs = progressed ? 0 : before ? before.idleMs + (blind ? 0 : delta) : now - since;
      repos[repo] = {sign, since, idleMs};
      const previous = state.items.filter(item => item.repo === repo);
      const here = [...live].filter(role => places.ofRole(role)?.repo === repo);
      const found = candidates(
        {repo, list, here, missed, blind, idleMs, since, previous, progressed, mailAges, waitingRoles, blockCounts,
          now});
      const kept = found.carried.map(item => ({...item, sinceAlertMs: item.sinceAlertMs + delta, carried: true}));
      const rest = previous.filter(item => !found.carried.includes(item))
        .map(item => ({...item, stoppedMs: item.stoppedMs + delta, sinceAlertMs: item.sinceAlertMs + delta}));
      items.push(...kept, ...inherit(rest, found.list, create));
    }
    state.repos = repos;
    state.seeded = true;

    const context = {now, timeZone};
    const fresh = items.filter(item => item.alertSeq === 0);
    const again = items.filter(item => item.alertSeq > 0 && !item.carried && item.sinceAlertMs >= REALERT_EVERY_MS);
    for (const item of [...fresh, ...again]) {
      Object.assign(item, {alertSeq: item.alertSeq + 1, alertedAt: iso(now), sinceAlertMs: 0});
    }
    state.items = items.map(({carried, ...item}) => item);
    const unreadable = [...missedRepos].filter(Boolean).sort().map(repo => ({repo, reason: 'screen-unreadable'}));
    return finish(now, unreadable, noticeText(fresh, again, context), [...fresh, ...again].map(item => item.id));
  }

  // 한 레포의 멈춤 후보. 레포 전체가 멈췄으면 하나, 다른 역할이 일하는 중이면 막힌 역할마다 하나다.
  function candidates({repo, list, here, missed, blind, idleMs, since, previous, progressed, mailAges,
    waitingRoles, blockCounts, now}) {
    const whole = previous.find(item => item.kind === 'repo');
    // 화면을 못 읽은 역할이 있으면 레포가 멈췄다고도 풀렸다고도 말하지 않는다. 다른 근거로 움직인 것이 보이면 푼다.
    if (blind && whole && !progressed) return {list: [], carried: previous};
    // 이미 알린 멈춤에 들어 있던 역할은 막힌 지 30분이 안 됐어도, 이번에 화면을 못 읽었어도 같은 멈춤이다
    // (풀렸다가 새로 울리지 않게). 못 읽은 역할은 지난 순회의 상태로 본다.
    const known = role => previous.some(
      item => item.kind === 'repo' ? item.roles.includes(role) : item.roles[0] === role);
    const owners = new Set(list.map(todo => todo.role)), top = list.find(todo => todo.top)?.top ?? null;
    const stopped = !blind && idleMs >= STOPPED_AFTER_MS;
    // 결정·hold·채팅 답을 기다릴 뿐 다른 할 일은 없는 역할.
    const waits = role => waitingRoles.has(role) && !owners.has(role);
    const reasons = new Map();
    const note = (role, reason, stoppedMs, startedMs, block = null) => {
      const old = reasons.get(role);
      if (!old || rank(reason) < rank(old.reason)) reasons.set(role, {role, reason, stoppedMs, startedMs, block});
    };
    for (const role of here) {
      const block = state.roles[role]?.block;
      if (!block || waits(role) || (missed.has(role) && !known(role))) continue;
      const long = blockCounts(role, block.reason) && (known(role) || block.ms >= STOPPED_AFTER_MS);
      if (stopped || long) note(role, block.reason, block.ms, block.since, block);
    }
    for (const todo of list) {
      if (todo.kind !== 'mail' || (missed.has(todo.role) && !known(todo.role))) continue;
      const age = mailAges[todo.id], role = state.roles[todo.role];
      const idle = role ? role.idleMs : here.includes(todo.role) ? 0 : age;
      if (age < STOPPED_AFTER_MS || idle < STOPPED_AFTER_MS) continue;
      note(todo.role, 'unread-mail', Math.min(age, idle), now - Math.min(age, idle));
    }
    const asItem = ({role, reason, stoppedMs, startedMs, block}) => ({repo, kind: 'role', roles: [role], reason,
      detail: block?.detail ?? null, resetsAt: reason === 'usage-limit' ? block.reset?.resetsAt ?? null : null,
      stoppedMs, startedMs, carried: missed.has(role)});
    const ranked = [...reasons.values()].sort((a, b) => rank(a.reason) - rank(b.reason) || (a.role < b.role ? -1 : 1));
    if (!stopped) return {list: ranked.map(asItem), carried: []};

    const everyone = [...new Set([top, ...owners])].filter(Boolean);
    const awake = everyone.filter(role => here.includes(role));
    const plain = [...owners].some(role => !state.roles[role]?.block);
    const rest = !here.length ? 'session-dead' : plain ? 'no-progress' : 'unknown';
    const first = ranked[0] && rank(ranked[0].reason) <= rank(rest) ? asItem(ranked[0]) : null;
    // 로티가 여는 첫 역할: 막힌 역할 → 우편을 안 읽은 최상위 → 최상위 감독 → 그 밖에 살아 있는 역할.
    // 기다리기만 하는 역할은 이 멈춤의 관련 역할이 아니다.
    const roles = [...new Set([...(first ? ranked.map(row => row.role) : []), ...awake, ...here, ...everyone])]
      .filter(role => !waits(role));
    return {list: [{repo, kind: 'repo', roles, reason: first?.reason ?? rest, detail: first?.detail ?? null,
      resetsAt: first?.resetsAt ?? null, stoppedMs: idleMs, startedMs: since}], carried: []};
  }

  return {tick};
}
