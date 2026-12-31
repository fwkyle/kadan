// Why: `kadan sleep`은 "끄되 같은 대화로 되살릴 수 있게" 재운다. 그래서 `kadan stop`과 달리 깨울 수 없으면 끄지 않고,
// 하던 일이 있으면 거절한다. 이 파일은 한 역할을 지금 재워도 되는지 **끄기 전에** 끝까지 보고 걸린 것을 모두 돌려준다.
// 거절되면 아무것도 바뀌지 않는다(여기서는 읽기만 한다).
// 판정 순서(앞의 것이 응답의 code, 나머지는 also다. `--force`로 못 넘는 것이 늘 앞에 온다):
//   1 대상 아님: infrastructure → unknown-role → non-tmux          (classifySleepTarget — 여기서 걸리면 뒤는 보지 않는다)
//   2 이미 그 상태: 이미 잠듦(성공) · 세션 없음(잠재움으로 기록만 하거나 no-conversation)
//   3 다른 요청과 겹침: in-progress                                 (역할 잠금, commands/sleep.mjs)
//   4 소유 확인: pid-mismatch · handover-open
//   5 깨울 수 없음이 확정(--force 불가): runner-no-resume → no-conversation → cwd-missing
//   5-1 결정 기록 확인 못 함(--force 불가): decision-unreadable    (못 읽은 결정이 이 역할의 것이거나 누구 것인지 모름)
//   5-2 깨울 수 있는지 확인 못 함(--force 가능): wake-check-failed  (대화 번호는 찾았는데 나머지 확인이 오류로 끝남)
//   6 든 일(--force 가능): busy → pending-cards → owned-open-works → waiting-questions → live-children
//     (등록된 관계표 파일을 읽지 못하면 live-children 자리에 hierarchy-unreadable — 하위가 없다고 보지 않는다)
//   7 경고(재운다): asked-waiting · open-decision · unread-mail · stored-unchecked
// 세션이 이미 없는 역할(잠재움으로 기록만)은 5번 묶음만 본다. 결정 기록(5-1)과 든 일(6)은 보지 않는다 — 세션이 없어 끊을 일이 없다.
// 자기 세션을 재울 때는 busy를 보지 않는다: 명령을 치는 순간 그 화면은 늘 응답 중이다(2026-12-03 감독 수정-1).
// 비용: 역할 하나에 대화 번호 조회(프로세스 조회, 상한 3초) 1번 + 카드 요약·업무·결정 목록 읽기 1번씩 + 살아 있는 하위마다 화면 읽기 1번.
// 원장은 부르는 쪽이 읽은 것을 받는다. 한 번 치고 끝나는 명령에서만 돈다(감시 주기에서 부르지 않는다).
import fs from 'node:fs';
import {TARGETS} from './revive.mjs';
import {sessionOwner, assertSessionOwner} from './session-ownership.mjs';
import {isLifecycle, isSleepStop} from './lifecycle-tail.mjs';
import {launchStart} from './role-conversation.mjs';
import {launchIdentityOf} from './ai-identity.mjs';
import {runnerTemplate, rebuildResumeCommand, conversationStored} from './runner-table.mjs';
import {reopenSource} from './reopen.mjs';
import {assertAsRelaunchAllowed} from './start-as.mjs';
import {taskIdentity, taskConnectionError} from './task-identity.mjs';
import {pendingCardsFor} from './cli-start-support.mjs';
import {mailboxLetters, isAnswerWaiting} from './mailbox-state.mjs';
import {isDescendant} from './hierarchy.mjs';
import {readStatusLine} from './watch-status-line.mjs';
import {decisionGapFor, decisionGapText} from './decision-reader.mjs';

const SESSION_PREFIX = 'kadan-';
const RETRYABLE = new Set(['timeout', 'lookup-failed']);
const REASON_TEXT = {
  'no-start': '실행 명령이 있는 시작 기록 없음', 'not-ai-runner': '등록된 AI 실행기가 아님', unsupported: '실행기 설정에 대화 찾기 방식이 없거나 설정을 읽지 못함',
  'non-tmux': 'tmux 바닥이 아님', 'pane-changed': '창의 프로세스가 시작 기록과 다름', 'lookup-failed': '조회 실패', timeout: '조회 시간 초과',
  'no-executor': '실행기 본체 프로세스를 하나로 정하지 못함', undetermined: '연 대화를 하나로 정하지 못함', 'session-gone': '끌 때 세션이 이미 없었음',
  error: '조회 오류', 'file-missing': '대화 저장 파일이 없음', 'no-stop': '카단이 끈 기록 없이 사라진 세션', 'handover-ended': '인계로 끝난 역할',
  'not-recorded': '끌 때 대화 번호를 남기지 못함', 'other-generation': '적힌 대화가 마지막 시작 세대의 것이 아님',
};
const refusal = (code, message, forceable, details = {}) => ({code, message, forceable, details});
const stopHint = role => `다시 열 수 없어도 끄려면 kadan stop ${role}`;

// 1·2번 묶음. 반환: {kind: 'refused', refusal} | {kind: 'asleep', stop} | {kind: 'gone', last} | {kind: 'alive', owner}
// 세션이 살아 있는지는 floor.alive 한 번으로 본다. 못 읽으면 던진다(부르는 쪽이 실패로 돌려준다).
export function classifySleepTarget({role, session, floor, entries}) {
  if (TARGETS.includes(role)) {
    return {kind: 'refused', refusal: refusal('infrastructure', `기반 프로세스는 재울 수 없다: ${role}`, false)};
  }
  let owner;
  try { owner = sessionOwner(entries, session, role); }
  catch (error) { return {kind: 'refused', refusal: refusal('unknown-role', error.message, false)}; }
  if (!entries.some(entry => entry?.kind === 'start' && entry.session === session)) {
    return {kind: 'refused', refusal: refusal('unknown-role', `세션 없음: ${session}`, false)};
  }
  if (floor.name !== 'tmux') {
    return {kind: 'refused',
      refusal: refusal('non-tmux', '잠재우기는 tmux 바닥에서만 쓴다(다시 열기가 tmux만 지원한다)', false)};
  }
  const last = entries.findLast(entry => isLifecycle(entry) && entry.session === session);
  if (floor.alive(session)) return {kind: 'alive', owner};
  if (isSleepStop(last)) return {kind: 'asleep', stop: last};
  return {kind: 'gone', last};
}

// 직접 지정(--as) 값의 다시 띄우기 검사(깨우기와 같은 함수). 막혔으면 이유 글, 아니면 null.
function asProblem(settings, start, role) {
  try { assertAsRelaunchAllowed(settings, start, stopHint(role)); }
  catch (error) { return error?.message ?? String(error); }
  return null;
}

// 5번·5-2번 묶음: 이 대화 번호로 나중에 다시 열 수 있겠는가. reopen이 거절하는 것 가운데 지금 볼 수 있는 것을 본다.
// "없음이 확정"(ENOENT·폴더 아님·저장 파일 없음)만 확정 거절로, 그 밖의 오류는 "확인 필요"(wake-check-failed)로 가른다.
// 이 역할이 맡은 발령 가운데 카드 판독이 모호하거나 실패한 것(짧은 ID가 저장소 사이에서 겹침 등)의 ID.
// 공용 셈(handover-state.mjs openTaskIds·workEntries)이 빼거나 옮기지 않는 줄만 여기서 따로 본다:
//  - 같은 ID의 완료 표시가 뒤에 있어도 빼지 않는다. 그 완료 표시도 판독이 모호해 어느 카드의 것인지 모른다.
//  - 확정된 인계(phase: transferred)가 그 ID를 담았으면 후임도 맡은 것으로 센다(이어진 인계도 따라간다).
//    원래 역할에서도 뺄 수 없다 — 판독이 모호해 누구의 일인지 확정할 수 없으니 양쪽에서 센다(2026-12-04 검수 849e11a1-1).
function unreadableDispatches(projected, role) {
  // 원장 순서에 기대지 않는다(인계가 발령보다 먼저 적혀 있을 수 있다, 2026-12-04 검수 9a187939-1):
  // 먼저 판독 오류가 있는 발령을 모두 모으고, 그다음 확정 인계를 더할 것이 없을 때까지 따라간다.
  const holders = new Map(); // 발령 ID → 그 발령을 맡은(또는 인계받은) 역할들
  const transfers = [];
  for (const entry of projected) {
    if (entry?.kind === 'send' && entry.role && entry.taskId && taskConnectionError(entry)) {
      if (!holders.has(entry.taskId)) holders.set(entry.taskId, new Set());
      holders.get(entry.taskId).add(entry.role);
    } else if (entry?.kind === 'handover' && entry.phase === 'transferred' && Array.isArray(entry.taskIds)) {
      transfers.push(entry);
    }
  }
  for (let grew = holders.size > 0; grew;) {
    grew = false;
    for (const {from, to, taskIds} of transfers) {
      for (const id of taskIds) {
        const roles = holders.get(id);
        if (roles?.has(from) && !roles.has(to)) { roles.add(to); grew = true; }
      }
    }
  }
  return [...holders].filter(([, roles]) => roles.has(role)).map(([id]) => id).sort();
}

// 반환: {confirmed: [거절], unsure: [거절], warnings: [경고]}. conversation이 없으면 unsure·stored 확인은 건너뛴다.
// 잠재움 목록(dashboard-sleeping.mjs)도 이 함수로 "지금 깨울 수 있는가"를 본다(낱말만 깨우기 이름으로 옮긴다).
export function wakeChecks({role, start, conversation, settings, settingsError = null, deps}) {
  const confirmed = [], unsure = [], warnings = [];
  const identity = start ? launchIdentityOf(start.cmd) : {ok: false};
  const failed = (check, what, error) => unsure.push(refusal('wake-check-failed',
    `깨울 수 있는지 확인하지 못했다(${what}: ${error}) — 확인한 뒤 다시 시도하거나, ` +
    '대화 번호는 확보했으니 --force로 재울 수 있다', true, {check, error: String(error)}));
  if (!settings || !identity.ok) {
    // 실행 모델 설정을 읽지 못했거나 시작 명령의 실행기를 읽지 못하면 이어 열 수 있는지 모른다(2026-12-03 검수 dbf44dde-3).
    // 살아 있는 역할은 이 경우 대화 번호 조회가 먼저 걸리므로(no-conversation), 번호가 있을 때(꺼진 역할)만 알린다.
    if (conversation) {
      failed('runner', '실행 모델 설정 확인 오류',
        settingsError ?? (settings ? '시작 명령에서 등록 실행기를 읽지 못함' : '설정 없음'));
    }
  } else {
    let template = true;
    try { runnerTemplate(settings, identity.harness, 'resume'); }
    catch {
      template = false;
      confirmed.push(refusal('runner-no-resume',
        `실행기 ${identity.harness}의 설정에 이어 열기(resume) 명령이 없어 깨울 수 없다 — ${stopHint(role)}`,
        false, {runner: identity.harness}));
    }
    // 깨우기(reopen)는 시작 때의 모델이 지금 설정의 모델 목록에 있어야 연다(2026-12-03 검수 d18167ed-2).
    // 목록에 없음은 "깨울 수 없음이 확정"이라 이어 열기 틀 없음과 같은 코드에 이유 낱말만 더한다(--force 불가).
    // 목록을 읽다 난 오류는 "확인 필요"다.
    if (template) {
      let models = null;
      try { models = deps.modelChoices(settings, identity.harness); }
      catch (error) { if (conversation) failed('runner', '모델 목록 확인 오류', error?.message ?? error); }
      const asWhy = models?.has(identity.model) ? asProblem(settings, start, role) : null;
      if (models && !models.has(identity.model)) {
        confirmed.push(refusal('runner-no-resume',
          `모델 ${identity.model}이 지금 설정의 ${identity.harness} 모델 목록에 없어 깨울 수 없다 — ${stopHint(role)}`,
          false, {runner: identity.harness, reason: 'model-missing', model: identity.model}));
      } else if (asWhy) {
        // 직접 지정(`kadan start --as`)으로 띄운 역할은 깨우기가 그 값을 지금 설정으로 다시 검사한다(막은 모델·강도).
        // 같은 함수로 미리 본다(2026-12-03 맞물림 확인 exec-7b12184c). --as 세션이 아니면 아무것도 하지 않는 함수다.
        confirmed.push(refusal('runner-no-resume', `깨울 수 없다: ${asWhy}`,
          false, {runner: identity.harness, reason: 'as-not-allowed'}));
      } else if (models && conversation) {
        // 깨우기는 마지막 시작 명령에서 대화 인자만 바꿔 연다. 그 재구성을 깨우기가 쓰는 같은 함수로 미리 해 본다
        // (2026-12-03 재검수 43a1617b-2: `--continue`로 연 역할은 대화 번호를 알아도 깨우기가 거절한다).
        // 명령과 설정만 보는 함수라 던지면 "깨울 수 없음이 확정"이다.
        try { rebuildResumeCommand(settings, identity.harness, start.cmd, conversation); }
        catch (error) {
          confirmed.push(refusal('runner-no-resume',
            `시작 명령을 이어 열기 명령으로 다시 만들 수 없어 깨울 수 없다(${error?.message ?? error}) — ` +
            stopHint(role), false, {runner: identity.harness, reason: 'resume-unbuildable'}));
        }
      }
    }
  }
  if (start?.cwd) {
    try {
      if (!deps.statCwd(start.cwd).isDirectory()) throw Object.assign(new Error('폴더가 아님'), {code: 'ENOTDIR'});
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes(error?.code)) {
        confirmed.push(refusal('cwd-missing',
          `역할 작업 폴더가 없다: ${start.cwd} — 같은 폴더가 있어야 같은 대화를 이어 연다. ${stopHint(role)}`,
          false, {cwd: start.cwd}));
      } else if (conversation) failed('cwd', `작업 폴더 확인 오류 ${start.cwd}`, error?.code ?? error?.message ?? error);
    }
  }
  if (conversation && settings && identity.ok) {
    let stored = null, checked = true;
    try { stored = deps.stored(settings.runners?.[identity.harness]?.conversation, conversation); }
    catch (error) { checked = false; failed('stored', '대화 파일 확인 오류', error?.code ?? error?.message ?? error); }
    if (checked && stored === false) {
      // 확인할 수 있는 실행기인데 저장 파일이 없다 = 깨울 수 없음이 확정(2026-12-03 감독 수정-2: 새 코드를 만들지 않고 이유 낱말만 더한다).
      confirmed.push(refusal('no-conversation',
        `대화 ${String(conversation).slice(0, 8)}의 저장 파일이 없어 깨울 수 없다` +
        `(실행기의 보존 기간이 지났을 수 있다) — ${stopHint(role)}`, false, {reason: 'file-missing'}));
    } else if (checked && stored === null) {
      warnings.push({code: 'stored-unchecked',
        message: `대화 파일이 남아 있는지는 확인할 수 없는 실행기다(${identity.harness}) — 깨울 때 열어 봐야 안다`});
    }
  }
  return {confirmed, unsure, warnings};
}

// 5번 묶음 안에서의 순서: runner-no-resume → no-conversation → cwd-missing.
const ORDER5 = ['runner-no-resume', 'no-conversation', 'cwd-missing'];
export const sort5 = list => [...list].sort((a, b) => ORDER5.indexOf(a.code) - ORDER5.indexOf(b.code));

// 세션이 이미 없는 역할: 마지막 stop의 대화 번호로 다시 열 수 있으면 잠재움으로 기록만 할 수 있다.
// 판정은 reopen과 같은 함수(reopenSource)다 — 인계로 끝난 stop·다른 세대의 번호를 잠재움으로 옮겨 적지 않는다.
// 반환: {refusals, warnings, record: {last, conversation, conversationStart} | null}
export function checkGoneSleep({role, session, entries, last, settings, settingsError = null, deps}) {
  let source;
  try { source = reopenSource(entries, session, role); }
  catch (error) {
    const stop = last?.kind === 'stop' ? last : null;
    const reason = !stop ? 'no-stop' : stop.handoverId ? 'handover-ended'
      : !stop.conversation ? (stop.conversationMissing ?? 'not-recorded') : 'other-generation';
    return {warnings: [], record: null,
      refusals: [refusal('no-conversation', `세션이 이미 없고 다시 열 대화 번호도 없다 — 깨울 수 없다(${error.message})`, false, {reason})]};
  }
  const checks = wakeChecks({role, start: source.start, conversation: source.conversation, settings,
    settingsError, deps});
  return {refusals: [...sort5(checks.confirmed), ...checks.unsure], warnings: checks.warnings,
    record: {last: source.stop, conversation: source.conversation, conversationStart: source.stop.conversationStart}};
}

// 살아 있는 하위 한 줄. idle: true 입력 대기 · false 응답 생성 중이거나 사람이 입력 중 · null 판정 불가.
function childRow({child, session, entries, parents, floor, deps, prior}) {
  let idle = null;
  try { deps.confirmIdle(session, floor.read(session)); idle = true; }
  catch (error) { idle = /^(working|입력 중)/.test(String(error?.message ?? '')) ? false : null; }
  const start = entries.findLast(entry => entry?.kind === 'start' && entry.session === session);
  return {role: child, session, profile: start?.roleProfile ?? null, parent: parents.get(child) ?? null, idle,
    refused: prior.get(child) ?? null};
}

function liveChildrenRefusal({role, entries, parents, liveSessions, floor, deps, prior, callerRole}) {
  if (!parents) return null;
  // 이 명령을 부른 프로세스가 그 세션 안에 있는가. 부른 역할이 명령 인자에 없어도 하위일 수 있다(검수 dbf44dde-6).
  const callerIn = session => {
    try { return Boolean(deps.selfStop?.isSelf(floor.pid(session))); } catch { return false; }
  };
  const depth = name => {
    let n = 0;
    for (let at = name; parents.has(at) && at !== role; at = parents.get(at)) n++;
    return n;
  };
  const children = liveSessions.filter(name => name.startsWith(SESSION_PREFIX))
    .map(name => name.slice(SESSION_PREFIX.length))
    .filter(other => other !== role && isDescendant(other, role, parents))
    .sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0));
  if (!children.length) return null;
  const rows = children.map(child => childRow({child, session: `${SESSION_PREFIX}${child}`, entries, parents,
    floor, deps, prior}));
  const roles = [role, ...children], command = `kadan sleep ${roles.join(' ')}`;
  const only = '이 역할만 재우려면 --force';
  const stuck = rows.filter(row => row.refused && row.refused.forceable === false);
  const refused = rows.filter(row => row.refused);
  const callerIsChild = (callerRole && children.includes(callerRole)) ||
    (!callerRole && children.some(child => callerIn(`${SESSION_PREFIX}${child}`)));
  let message;
  if (callerIsChild) {
    message = `살아 있는 하위 ${children.length}개(${children.join(', ')}) — 부른 역할 자신이 하위다. 상위나 사람 셸에서 부르거나, ${only}`;
  } else if (stuck.length) {
    message = `재울 수 없는 하위 ${stuck.length}개(${stuck.map(row => `${row.role}: ${row.refused.code}`).join(', ')}) — ` +
      `${stuck.map(row => `kadan stop ${row.role}`).join(', ')} 로 끄거나, ${only}`;
  } else if (refused.length) {
    message = `살아 있는 하위 ${children.length}개(${children.join(', ')}) — 같은 명령에서 거절됨(` +
      `${refused.map(row => `${row.role}: ${row.refused.code}`).join(', ')}). ` +
      `끝난 뒤 다시 시도하거나, ${only}`;
  } else {
    message = `살아 있는 하위 ${children.length}개(${children.join(', ')}) — 함께 재우려면: ${command} · ${only}`;
  }
  return refusal('live-children', message, true,
    {children, liveChildren: rows, allIdle: rows.every(row => row.idle === true), roles, command});
}

// 6번 묶음(든 일, --force 가능): busy → pending-cards → owned-open-works → waiting-questions → live-children.
// 판정(checkLiveSleep)과 끄기 직전 재판정(commands/sleep.mjs)이 같은 함수를 쓴다 — 판정과 끄기 사이에 새 카드가
// 발령되는 것처럼 든 일이 생기면 끄지 않으려는 것이다(2026-12-04 검수 0cce9d72-1).
// 반환: {refusals, ownedWorks: [업무], waiting: [답 대기 우편]}
export function busyChecks({role, session, floor, entries, self = false, callerRole = null, prior = new Map(), deps}) {
  const refusals = [];
  if (!self) {
    let kind = null;
    try { kind = readStatusLine(floor.read(session)).kind; } catch { /* 화면을 못 읽으면 응답 중이라고 단정하지 않는다 */ }
    if (kind === 'working') refusals.push(refusal('busy', '화면이 응답 생성 중이다 — 끝난 뒤 다시 시도하거나 --force', true));
  }
  // 받았지만 끝내지 않은 카드. 공용 셈(pendingCardsFor)은 카드 판독이 모호하거나 실패한 발령을 뺀다(다른 곳은 그
  // 뜻으로 쓴다). 재우기는 실패 닫힘이라 그런 발령도 끝나지 않은 것으로 센다: 끝났는지 확인할 수 없기 때문이다
  // (2026-12-04 검수 02924b33-1 — 짧은 ID가 저장소 사이에서 겹친 일반 발령만 남은 역할이 --force 없이 재워졌다).
  const projected = taskIdentity(deps.cardSummaries()).project(entries);
  const ambiguous = unreadableDispatches(projected, role);
  const pending = [...new Set([...pendingCardsFor(projected, role), ...ambiguous])].sort();
  if (pending.length) {
    const unsure = ambiguous.length ? ` · 카드 판독이 모호해 끝났는지 확인하지 못한 것: ${ambiguous.join(', ')}` : '';
    refusals.push(refusal('pending-cards',
      `받았지만 끝내지 않은 카드 ${pending.length}건(${pending.join(', ')}) — 끝낸 뒤 다시 시도하거나 --force${unsure}`,
      true, {cards: pending, ...(ambiguous.length ? {ambiguous} : {})}));
  }
  const ownedWorks = deps.ownedWorks(role, entries);
  if (ownedWorks.length) {
    const keys = ownedWorks.map(work => work.key);
    refusals.push(refusal('owned-open-works',
      `이 역할이 owner인 열린 업무 ${keys.length}개(${keys.join(', ')}) — 넘기거나 --force(보류로 돌린다)`, true, {works: keys}));
  }
  // 답을 기다리는 질문(감시기·쉬는 역할 판정과 같은 조건 isAnswerWaiting: 기록용 알림·자동 생성 우편, 답 없이 닫힌 질문은 뺀다).
  // waiting-questions(답할 질문)와 asked-waiting(보낸 질문)이 이 목록 하나를 같이 쓴다.
  const waiting = mailboxLetters(entries, undefined, {view: 'waiting'}).filter(isAnswerWaiting);
  // 답할 질문의 셈은 감시기 알림·오늘 패널과 같은 조건이다(sleeping-questions.mjs). 다른 것은 하나뿐이다:
  // 답을 요청한 발령(taskId가 있는 우편)을 알림·패널은 빼지만 재우기는 센다. 재우기는 실패 닫힘이 우선이다 —
  // 발령의 짧은 ID가 저장소 사이에서 겹쳐 카드 판독이 모호하면 위 pending-cards가 그 카드를 세지 못하므로,
  // 여기서도 빼면 든 일이 있는 역할이 --force 없이 재워진다(2026-12-04 검수 1836ce39-1).
  const owes = waiting.filter(letter => letter.currentRecipient === role);
  if (owes.length) {
    refusals.push(refusal('waiting-questions',
      `이 역할이 답할 질문 ${owes.length}통이 열려 있다 — 답한 뒤 다시 시도하거나 --force`, true, {count: owes.length}));
  }
  // 관계표: 등록된 적이 없으면 하위 없음(null)이고, 등록된 파일을 못 읽으면 하위가 없다고 보지 않는다(검수 d18167ed-4).
  let parents = null, hierarchyError = null;
  try {
    const table = deps.hierarchy(entries);
    parents = table ? new Map(Object.entries(table)) : null;
  } catch (error) { hierarchyError = error; }
  if (hierarchyError) {
    refusals.push(refusal('hierarchy-unreadable',
      `관계표를 읽지 못해 살아 있는 하위가 있는지 확인하지 못했다(${hierarchyError?.message ?? hierarchyError}) — ` +
      '관계표를 확인한 뒤 다시 시도하거나, 이 역할만 재우려면 --force', true,
      {error: String(hierarchyError?.message ?? hierarchyError)}));
  } else {
    const children = liveChildrenRefusal({role, entries, parents, liveSessions: deps.liveSessions(), floor, deps,
      prior, callerRole});
    if (children) refusals.push(children);
  }
  return {refusals, ownedWorks, waiting};
}

// 살아 있는 역할의 4~7번 묶음.
// ctx: {home, role, session, floor, entries, owner, settings(못 읽었으면 null), settingsError,
//       self(자기 세션인가), callerRole, prior(Map 역할→{code, forceable}),
//       deps: {lookup, statCwd, stored, modelChoices, cardSummaries, ownedWorks, decisions, hierarchy,
//              liveSessions, confirmIdle, handoverOpen, selfStop}}
// 반환: {refusals, warnings, conversation: {conversation, conversationStart} | null, ownedWorks: [업무]}
export function checkLiveSleep({home, role, session, floor, entries, owner, settings, settingsError = null,
  self = false, callerRole = null, prior = new Map(), deps}) {
  const refusals = [], warnings = [];
  // 4 소유 확인
  try { assertSessionOwner(owner, floor.pid(session)); }
  catch (error) { refusals.push(refusal('pid-mismatch', error.message, false)); }
  let handover = false, handoverError = null;
  try { handover = deps.handoverOpen(home, role); } catch (error) { handoverError = error; }
  if (handover || handoverError) {
    refusals.push(refusal('handover-open', handoverError ? `인계 상태를 읽지 못해 재우지 않는다: ${handoverError.message}`
      : '이 역할이 낀 인계가 진행 중이다 — 인계가 끝난 뒤 다시 시도', false));
  }
  // 5 깨울 수 있는가: 끌 때와 같은 조회로 대화 번호를 찾는다(조회는 던지지 않는다. 감싸는 것은 예상 밖 오류용이다).
  let found;
  const readSettings = () => { if (!settings) throw new Error('설정 없음'); return settings; };
  try { found = deps.lookup({session, entries, floorName: floor.name, readSettings}); }
  catch { found = {conversationMissing: 'error'}; }
  const conversation = found?.conversation
    ? {conversation: found.conversation, conversationStart: found.conversationStart} : null;
  const five = [];
  if (!conversation) {
    // conversationMissingDetail: 번호는 찾았는데 저장 파일이 없어 못 정한 경우의 이유 낱말(commands/sleep.mjs sleepLookup).
    const reason = found?.conversationMissingDetail ?? found?.conversationMissing ?? 'error';
    const retryable = RETRYABLE.has(reason);
    five.push(refusal('no-conversation',
      `대화 번호를 확정하지 못해 재울 수 없다(${REASON_TEXT[reason] ?? reason}) — ${retryable ? '다시 시도하거나, ' : ''}${stopHint(role)}`,
      false, {reason, ...(retryable ? {retryable: true} : {})}));
  }
  const start = launchStart(entries.filter(entry => entry.session === session));
  const checks = wakeChecks({role, start, conversation: conversation?.conversation ?? null, settings,
    settingsError, deps});
  refusals.push(...sort5([...five, ...checks.confirmed]));
  // 5-1 못 읽은 결정: 이 역할이 물어 둔 것일 수 있으면 "열린 결정 없음"으로 보지 않는다. --force로도 못 넘는다(KDN-TODO-726).
  const read = deps.decisions(), {decisions: listed, gaps} = Array.isArray(read) ? {decisions: read, gaps: []} : read;
  const gap = decisionGapFor(gaps, role);
  if (gap) {
    refusals.push(refusal('decision-unreadable', `${decisionGapText(gap)} — 이 역할이 kyle에게 물어 둔 결정이 있는지 확인하지 못했다. ` +
      '결정 기록을 확인한 뒤 다시 시도', false, {lines: gap.lines}));
  }
  refusals.push(...checks.unsure);
  // 6 든 일
  const busy = busyChecks({role, session, floor, entries, self, callerRole, prior, deps});
  refusals.push(...busy.refusals);
  const {ownedWorks, waiting} = busy;
  // 7 경고
  const asked = waiting.filter(letter => letter.currentSender === role);
  if (asked.length) {
    warnings.push({code: 'asked-waiting',
      message: `이 역할이 보낸 질문 ${asked.length}통이 답을 기다린다 — 답은 보관되고 깨우면 전달된다`, count: asked.length});
  }
  const decisions = listed.filter(decision => decision?.status === 'open' && decision.requestedBy === role);
  if (decisions.length) {
    warnings.push({code: 'open-decision',
      message: `이 역할이 kyle에게 물어 둔 열린 결정 ${decisions.length}건 — 결정은 열린 채 남고, 답은 깨운 뒤 전달된다`,
      count: decisions.length});
  }
  const unread = mailboxLetters(entries, role, {unread: true, previousGenerations: 'exclude'})
    .filter(letter => letter.transport === 'mailbox');
  if (unread.length) {
    warnings.push({code: 'unread-mail', message: `안 읽은 보관 우편 ${unread.length}통 — 깨우면 전달된다`,
      count: unread.length});
  }
  warnings.push(...checks.warnings); // stored-unchecked는 경고 순서에서 unread-mail 뒤다
  return {refusals, warnings, conversation, ownedWorks};
}

export const defaultStatCwd = folder => fs.statSync(folder);
export const defaultStored = (spec, conversation) => conversationStored(spec, conversation);
