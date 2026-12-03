// Why: 잠든 역할(kadan sleep) 앞으로 답을 기다리는 질문은 받을 창이 없어 묻는 쪽이 조용히 멈춘다.
// 감시기의 맥 알림(watch-sleeping-notice.mjs)·오늘 패널의 mine.sleepingQuestions(dashboard-today.mjs)·
// 재우기 판정의 waiting-questions(sleep-check.mjs)가 같은 통 수를 내도록 셈을 한곳에 둔다.
//
// 원장을 읽지 않는다. 넘겨받은 원장 배열만 본다.
// 데이터가 10배면? scanSleeping은 넘겨받은 구간의 줄 수에 비례한다(줄마다 종류 비교 한두 번).
//  - 감시기: 주기마다 배열 전체를 한 번 훑는다(감시가 넘기는 배열은 주기마다 다시 만든 것일 수 있어 위치를 기억하지 않는다).
//  - 오늘 패널: 앞 조회에 이어 붙은 줄만 훑는다(dashboard-today.mjs가 이어 붙었는지 확인한다).
//  - 답 대기 우편 목록은 잠든 역할이 하나라도 있을 때만 부르는 쪽이 만들어 넘긴다(우편 투영은 원장 길이에 비례한다).
import {isLifecycle, isSleepStop} from './lifecycle-tail.mjs';
import {waitingLetters} from './mailbox-queries.mjs';

export const SLEEPING_NOTICE_KIND = 'sleeping-question-notice';

// 답을 기다리는 질문 우편: 답을 요청했고 답·취소가 아직 없으며, 그 자체가 마지막 답이 아니고,
// 기록용 알림·자동 생성 우편이 아니고, 답할 사람이 정해진 것. 감시기의 답 대기 목록과 같은 조건이다.
export const isAnswerWaiting = letter => letter?.expectReply === true && letter.replyStatus === 'waiting' &&
  !letter.replyFinal && !letter.notificationOnly && !letter.systemGenerated && Boolean(letter.currentRecipient);

export const answerWaitingLetters = entries => waitingLetters(entries).filter(isAnswerWaiting);

export const emptySleepScan = () => ({last: new Map(), launchCwd: new Map(), notices: new Map(), scanned: 0});

// entries[state.scanned…]를 훑어 세션마다 마지막 수명 사건, 그 세션을 띄운 작업 폴더, 역할마다 알림 기록을 모은다.
// 위치(index)는 넘겨받은 배열 안의 자리다. 같은 배열에 이어 붙은 줄만 넘길 때 state를 다시 쓴다.
export function scanSleeping(entries, state = emptySleepScan()) {
  for (let index = state.scanned; index < entries.length; index++) {
    const entry = entries[index];
    if (isLifecycle(entry) && entry.session) {
      state.last.set(entry.session, {entry, index});
      // 작업 폴더는 그 세대를 띄운 start(실행 명령이 있는 것)의 값이다. 살아 있는 세션을 다시 연 start는 부른 쪽 폴더라 쓰지 않는다.
      if (entry.kind === 'start' && typeof entry.cmd === 'string' && entry.cmd.trim() && entry.cwd) {
        state.launchCwd.set(entry.session, entry.cwd);
      }
    } else if (entry?.kind === SLEEPING_NOTICE_KIND && entry.role) {
      const list = state.notices.get(entry.role) ?? [];
      list.push({index, mailIds: Array.isArray(entry.mailIds) ? entry.mailIds : []});
      state.notices.set(entry.role, list);
    }
  }
  state.scanned = entries.length;
  return state;
}

// 잠든 역할 = 그 세션의 마지막 수명 사건이 잠재움 stop인 역할.
export const sleepingRolesOf = state => [...state.last.values()].filter(({entry}) => isSleepStop(entry) && entry.role);

const letterId = letter => letter.mailId ?? letter.digest ?? `${letter.by ?? ''}@${letter.t ?? ''}`;
const byText = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

// 잠든 역할 가운데 답 대기 질문이 있는 것만, 역할 이름 오름차순으로 돌려준다.
//  - count: 통 수, mailIds: 그 질문들의 우편 ID, oldestAt: 가장 오래된 질문을 보낸 시각(읽지 못하면 null)
//  - noticed: 이번 잠(지금 잠재움 줄 뒤)에 이미 알린 우편 ID 집합
//  - basis: 어느 프로젝트의 역할인지 가리는 경로(잠재움 줄의 repoRoot, 없으면 그 세대를 띄운 작업 폴더, 둘 다 없으면 null)
export function sleepingQuestions(state, letters) {
  const waiting = new Map();
  for (const letter of letters) {
    const list = waiting.get(letter.currentRecipient) ?? [];
    list.push(letter);
    waiting.set(letter.currentRecipient, list);
  }
  const found = [];
  for (const {entry: stop, index} of sleepingRolesOf(state)) {
    const owed = waiting.get(stop.role);
    if (!owed?.length) continue;
    const noticed = new Set();
    for (const notice of state.notices.get(stop.role) ?? []) {
      if (notice.index > index) for (const mailId of notice.mailIds) noticed.add(mailId);
    }
    const times = owed.map(letter => Date.parse(letter.t)).filter(Number.isFinite);
    found.push({role: stop.role, session: stop.session, count: owed.length, mailIds: owed.map(letterId),
      oldestAt: times.length ? new Date(Math.min(...times)).toISOString() : null, noticed,
      basis: stop.repoRoot ?? state.launchCwd.get(stop.session) ?? null});
  }
  return found.sort((left, right) => byText(left.role, right.role));
}

// 한 번에: 원장 배열 전체를 훑고(이미 훑은 state가 있으면 그것을 쓴다), 잠든 역할이 있을 때만 답 대기 우편을 모은다.
export function sleepingQuestionsOf(entries, letters = answerWaitingLetters, state = scanSleeping(entries)) {
  return sleepingRolesOf(state).length ? sleepingQuestions(state, letters(entries)) : [];
}
