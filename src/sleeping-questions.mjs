import {watchLedgerFold} from './watch-ledger-handle.mjs';
// Why: 잠든 역할(kadan sleep) 앞으로 답을 기다리는 질문은 받을 창이 없어 묻는 쪽이 조용히 멈춘다.
// 감시기의 맥 알림(watch-sleeping-notice.mjs)·오늘 패널의 mine.sleepingQuestions(dashboard-today.mjs)·
// 재우기 판정의 waiting-questions(sleep-check.mjs)가 같은 통 수를 내도록 셈을 한곳에 둔다.
// 예외 하나: 답을 요청한 발령은 알림·패널에서는 빼고 재우기 판정에서는 센다(아래 isSleepingQuestion).
//
// 원장을 읽지 않는다. 넘겨받은 원장 배열만 본다.
// 데이터가 10배면? scanSleeping은 넘겨받은 구간의 줄 수에 비례한다(줄마다 종류 비교 한두 번).
//  - 감시기: 세대와 앞부분이 같으면 직전 위치 뒤만 훑는다.
//  - 오늘 패널: 앞 조회에 이어 붙은 줄만 훑는다(dashboard-today.mjs가 이어 붙었는지 확인한다).
//  - 답 대기 우편 목록은 잠든 역할이 하나라도 있을 때만 부르는 쪽이 만들어 넘긴다(우편 투영은 원장 길이에 비례한다).
import {isLateStop, isLifecycle, isSleepStop} from './lifecycle-tail.mjs';
import {waitingLetters} from './mailbox-queries.mjs';

export const SLEEPING_NOTICE_KIND = 'sleeping-question-notice';

// 답을 기다리는 질문 우편의 조건은 mailbox-state.mjs 한 곳에 있다(감시기·sleep·idle-roles가 같은 것을 쓴다).
import {isAnswerWaiting} from './mailbox-state.mjs';
export {isAnswerWaiting};

// 잠든 역할 앞 "질문"에는 발령을 넣지 않는다: 답을 요청한 발령(send --task --expect-reply, taskId가 있는 우편)도
// 카드 발령이다. 알림과 오늘 패널이 이 조건을 쓴다. 재우기 판정(waiting-questions)과 감시기의 답 대기 목록은
// 위 조건(isAnswerWaiting) 그대로라 그 발령도 센다 — 재우기는 실패 닫힘이 우선이다(카드 판독이 실패해 pending-cards에서
// 빠져도 거절에 남는다).
export const isSleepingQuestion = letter => isAnswerWaiting(letter) && letter.taskId == null;

export const answerWaitingLetters = entries => waitingLetters(entries).filter(isSleepingQuestion);

export const emptySleepScan = () => ({last: new Map(), launchCwd: new Map(), launchPid: new Map(), ended: new Set(),
  launch: new Map(), seq: new Map(), notices: new Map(), scanned: 0});
const pidOf = entry => entry?.panePid ?? entry?.rottiePid;

// entries[state.scanned…]를 훑어 세션마다 마지막 수명 사건, 지금 세대를 띄운 작업 폴더와 시작 줄, 역할마다 알림 기록을 모은다.
// launch: 그 세대를 띄운 start 줄(실행 명령·작업 폴더·프로필). 잠재움 목록(dashboard-sleeping.mjs)이 역할마다 원장을 다시 거르지 않고 쓴다.
// 위치(index)는 넘겨받은 배열 안의 자리다. 같은 배열에 이어 붙은 줄만 넘길 때 state를 다시 쓴다.
// seq: 그 세션의 수명 사건 가운데 몇 번째인가. 잠재움 줄의 내용이 같아도(같은 시각 등) 다른 잠을 가른다.
export function scanSleeping(entries, state = emptySleepScan()) {
  // 감시 수집 손잡이는 접어 둔 상태를 그대로 읽는다(읽기 전용으로 쓴다).
  const folded = watchLedgerFold(entries, 'sleeping');
  if (folded) return folded;
  for (let index = state.scanned; index < entries.length; index++) applySleepEntry(state, entries[index], index);
  state.scanned = entries.length;
  return state;
}
function applySleepEntry(state, entry, index) {
  {
    if (isLifecycle(entry) && entry.session) {
      const before = state.last.get(entry.session)?.entry;
      if (isLateStop(entry, [state.launch.get(entry.session), before?.kind === 'start' ? before : null])) return;
      const seq = (state.seq.get(entry.session) ?? 0) + 1;
      state.seq.set(entry.session, seq);
      state.last.set(entry.session, {entry, index, seq});
      // 작업 폴더는 지금 세대를 띄운 start(실행 명령이 있는 것)의 값이다(role-conversation.mjs launchStart와 같은 판정).
      // 살아 있는 세션을 다시 연 start(명령 없음, 같은 pane PID)는 부른 쪽 폴더라 쓰지 않고 띄운 start의 값을 그대로 둔다.
      // 새 세대가 폴더 없이 떴거나 그 세대를 띄운 start를 모르면(종료 뒤 또는 다른 PID의 명령 없는 start) 과거 값을 지운다.
      if (entry.kind === 'stop') state.ended.add(entry.session);
      else {
        const launched = typeof entry.cmd === 'string' && entry.cmd.trim(), pid = pidOf(entry);
        const samePane = pid != null && String(pid) === String(state.launchPid.get(entry.session));
        if (launched) {
          state.launchPid.set(entry.session, pid);state.launch.set(entry.session, entry);
          if (entry.cwd) state.launchCwd.set(entry.session, entry.cwd);
          else state.launchCwd.delete(entry.session);
        } else if (state.ended.has(entry.session) || !samePane) {
          state.launchCwd.delete(entry.session);state.launchPid.delete(entry.session);
          state.launch.delete(entry.session);
        }
        state.ended.delete(entry.session);
      }
    } else if (entry?.kind === SLEEPING_NOTICE_KIND && entry.role) {
      const list = state.notices.get(entry.role) ?? [];
      list.push({sleepSeq: entry.sleepSeq, mailIds: Array.isArray(entry.mailIds) ? entry.mailIds : []});
      state.notices.set(entry.role, list);
    }
  }
}

// 감시 수집의 접힌 상태. 같은 판정(applySleepEntry)을 새 사건에만 적용한다. 위치(index)는 이 상태가 받은 사건의 순번이다
// (배열 자리와 숫자는 다르지만 읽는 곳이 없고 순서는 같다). 내준 상태는 읽기 전용으로 쓴다.
// 이 데이터가 10배면? 상태는 세션·역할 수에 비례하고, 새 수명 사건이 있을 때만 표를 복사한다.
export const sleepingFold = {
  name: 'sleeping', view: 'raw', kinds: ['start', 'stop', SLEEPING_NOTICE_KIND],
  init: emptySleepScan,
  clone: state => ({last: new Map(state.last), launchCwd: new Map(state.launchCwd), launchPid: new Map(state.launchPid),
    ended: new Set(state.ended), launch: new Map(state.launch), seq: new Map(state.seq),
    notices: new Map([...state.notices].map(([role, list]) => [role, list.slice()])), scanned: state.scanned}),
  apply(state, entry) { applySleepEntry(state, entry, state.scanned);state.scanned++; },
  dump: state => [[...state.last].map(([session, row]) => [session, row.seq, row.entry]), [...state.launchCwd],
    [...state.launchPid], [...state.ended], [...state.launch], [...state.seq], [...state.notices]],
};

// 손잡이면 접힌 상태를 그대로 읽고(원장을 훑지 않는다), 평범한 배열이면 예전처럼 처음부터 훑는다.
export function createSleepingScanner() {
  return entries => watchLedgerFold(entries, 'sleeping') ?? scanSleeping(entries);
}

// 잠든 역할 = 그 세션의 마지막 수명 사건이 잠재움 stop인 역할.
export const sleepingRolesOf = state => [...state.last.values()].filter(({entry}) => isSleepStop(entry) && entry.role);

const letterId = letter => letter.mailId ?? letter.digest ?? `${letter.by ?? ''}@${letter.t ?? ''}`;
const byText = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

// 잠든 역할 가운데 답 대기 질문이 있는 것만, 역할 이름 오름차순으로 돌려준다.
//  - count: 통 수, mailIds: 그 질문들의 우편 ID, oldestAt: 가장 오래된 질문을 보낸 시각(읽지 못하면 null)
//  - sleepSeq·sleepAt: 지금 잠재움 줄(그 세션의 수명 사건 순번과 시각). 알림 기록이 어느 잠을 보고 보냈는지 남긴다
//  - noticed: 이번 잠을 보고 보낸 알림 기록(sleepSeq가 같은 것)에 든 우편 ID 집합. 다른 잠의 기록은 세지 않는다 —
//    알림을 보낸 뒤 기록하기 전에 깨웠다 다시 재우면 그 기록은 앞 잠의 것이다
//  - basis: 어느 프로젝트의 역할인지 가리는 경로(잠재움 줄의 repoRoot, 없으면 지금 세대를 띄운 작업 폴더, 둘 다 없으면 null)
export function sleepingQuestions(state, letters) {
  const waiting = new Map();
  for (const letter of letters) {
    const list = waiting.get(letter.currentRecipient) ?? [];
    list.push(letter);
    waiting.set(letter.currentRecipient, list);
  }
  const found = [];
  for (const {entry: stop, seq} of sleepingRolesOf(state)) {
    const owed = waiting.get(stop.role);
    if (!owed?.length) continue;
    const noticed = new Set();
    for (const notice of state.notices.get(stop.role) ?? []) {
      if (notice.sleepSeq === seq) for (const mailId of notice.mailIds) noticed.add(mailId);
    }
    const times = owed.map(letter => Date.parse(letter.t)).filter(Number.isFinite);
    found.push({role: stop.role, session: stop.session, count: owed.length, mailIds: owed.map(letterId),
      oldestAt: times.length ? new Date(Math.min(...times)).toISOString() : null, noticed,
      sleepSeq: seq, sleepAt: stop.t ?? null,
      basis: stop.repoRoot ?? state.launchCwd.get(stop.session) ?? null});
  }
  return found.sort((left, right) => byText(left.role, right.role));
}

// 한 번에: 원장 배열 전체를 훑고(이미 훑은 state가 있으면 그것을 쓴다), 잠든 역할이 있을 때만 답 대기 우편을 모은다.
export function sleepingQuestionsOf(entries, letters = answerWaitingLetters, state = scanSleeping(entries)) {
  return sleepingRolesOf(state).length ? sleepingQuestions(state, letters(entries)) : [];
}
