// Why: 같은 역할 이름을 새 세션이 다시 쓰면, 이름만 보고 예전 세션 앞으로 쌓인 미확인 우편이 새 세션에게 넘어갔다.
// 우편은 지우거나 읽음으로 바꾸지 않고, 계산 단계에서 "받는 이름의 어느 세대 소속인가"만 가른다.
// 세대는 원장의 start 사건으로 시작한다. 같은 정체로 이어가는 start(복원·살아 있는 세션 재사용·--inherit-mail)는
// 새 세대가 아니다. 한 역할의 첫 start는 이전 세대가 없으므로 경계가 아니다(그 전에 쌓인 우편은 첫 세대 몫).
import {conversationOf} from './conversation-ref.mjs';
import {advanceStart, hasLaunchCmd, isLateStop, shownStart, startDigest} from './lifecycle-tail.mjs';
import {AI_HARNESS_NAMES, normalizeAiCommand} from './ai-identity.mjs';
const roleOf = e => e.role ?? String(e.session ?? '').replace(/^kadan-/, '');
const pidOf = e => e.panePid ?? e.rottiePid;
// 기록 필드가 없는 옛 start는 cmd 원문에 같은 파싱을 적용한다. 원장은 고치지 않는다.
export const conversationModeOf = e => e.conversationMode ?? conversationOf(e.cmd).conversationMode;

// 실행기 이름. 명령에서 정규화한 이름(env 앞붙임·경로·kadan- 래퍼를 벗김)이 먼저고, 명령을 읽을 수 없을 때만 기록된
// harness 칸을 같은 정규화로 읽는다 — 기록용 칸은 `env A=B codex …`에 'env', `kadan-codex …`에 'kadan-codex'를 적는다.
// 아는 AI 실행기만 인정한다. env·node 같은 껍데기 이름끼리 같다고 보지 않고, 모르면 비교하지 않는다(null).
const harnessOf = e => {
  const name = normalizeAiCommand(e?.cmd)?.harness ?? normalizeAiCommand(e?.harness)?.harness;
  return AI_HARNESS_NAMES.has(name) ? name : null;
};
// 명시된 대화 번호. fork의 번호는 부모 대화 것이라 그 세션 자신의 대화로 치지 않는다(부르는 쪽이 resume일 때만 쓴다).
const conversationRefOf = e => e.conversationRef ?? conversationOf(e.cmd).conversationRef ?? null;

export function createMailGenerations(saved = null) {
  const {live, seen, bounds, resumes} = saved ?? {
    live:new Map(), seen:new Set(), bounds:new Map(), resumes:new Map(),
  };
  // 역할이 마지막으로 연 대화의 정체({harness, ref, alt?}). 아는 경우에만 든다: 번호를 적어 재개한 start, 끌 때 찾은 대화 번호(stop).
  // 새 대화(new·fork)를 열면 번호를 모르므로 지운다. 저장된 상태에 이 칸이 없으면(옛 저장본) 빈 채로 시작한다.
  const conversations = saved?.conversations ?? new Map();
  // 세션별 세대 상태(lifecycle-tail.mjs advanceStart). start 원문 대신 지문을 담는다: live의 줄은 실행기를 넘겨받아 원문과 다를 수 있다.
  const launches = saved?.launches ?? new Map(), sameDigest = digest => digest;
  // 이 재개 start가 이 역할의 앞선 대화와 명백히 다른 대화를 여는가(두 번호가 모두 명시된 경우에만 참).
  const otherConversation = (role, e) => {
    const known = conversations.get(role), ref = conversationRefOf(e), harness = harnessOf(e);
    if (!known?.ref || !ref) return false;
    return (known.ref !== ref && known.alt !== ref) || Boolean(known.harness && harness && known.harness !== harness);
  };
  const apply = (e, index) => {
    if (e?.kind === 'stop') {
      const launched = launches.get(e.session);
      if (isLateStop(e, [shownStart(launched)], sameDigest)) return;
      if (launched) launches.set(e.session, advanceStart(launched, e, null, sameDigest));
      // 끌 때 찾은 대화 번호가 있으면 그것이 이 역할의 가장 최근 대화다(reopen·wake가 이 번호로 다시 연다).
      // 시작할 때 적은 번호와 다를 수 있어(이름·짧은 표기, 세션 중 번호 바뀜) 적은 번호도 alt로 남긴다 —
      // 같은 명령을 다시 쳐도, 찾은 번호로 다시 열어도 같은 대화다.
      if (typeof e.conversation === 'string' && e.conversation) {
        const role = roleOf(e), known = conversations.get(role);
        const alt = known?.ref && known.ref !== e.conversation ? known.ref : known?.alt;
        conversations.set(role, {harness:harnessOf(live.get(e.session)) ?? known?.harness ?? null,
          ref:e.conversation, ...(alt ? {alt} : {})});
      }
      live.delete(e.session);
      return;
    }
    if (e?.kind !== 'start') return;
    launches.set(e.session, advanceStart(launches.get(e.session), e, startDigest(e), sameDigest));
    const role = roleOf(e), previous = live.get(e.session), pid = pidOf(e);
    // 같은 pane PID로 다시 기록된 명령 없는 start는 살아 있는 세션 재사용이다(watch-roles.mjs 세대 판정과 같은 기준).
    // 명령이 있으면 PID가 우연히 같아도 새로 띄운 세대다.
    const sameProcess = previous && !hasLaunchCmd(e) && pid != null && String(pid).trim() !== '' && String(pid) === String(pidOf(previous))
      && previous.role === e.role;
    // 다시 붙은 start에는 명령이 없다. 앞 기록의 실행기를 넘겨받아 둬야 뒤의 stop이 대화 번호와 함께 실행기를 남긴다.
    const carried = sameProcess && !harnessOf(e) ? harnessOf(previous) : null;
    live.set(e.session, carried ? {...e, harness:carried} : e);
    // resume은 바로 앞 세대를 이어가고, --inherit-mail은 바로 앞 세대 하나만 이어받는다(둘 다 경계를 새로 만들지 않는다).
    // 그 앞 세대의 경계는 그대로라 두 세대 이전 우편은 끊긴 채 남는다. new·fork는 새 대화라 경계다.
    // 재개(resume)는 같은 대화를 이어 열 때만 이어감이다. 앞선 대화와 이번 대화의 번호가 둘 다 명시돼 있는데 서로 다르거나
    // 실행기가 다르면 다른 대화를 연 것이라 새 세대다(2026-12-23: 같은 이름으로 다른 대화를 재개해도 앞 세션의 우편을 받았다).
    // 어느 한쪽 번호를 모르면 예전처럼 이어감으로 본다. 명시적 이어받기(--inherit-mail·복원·재시작)는 번호와 무관하게 이어간다.
    const mode = conversationModeOf(e), ref = mode === 'resume' ? conversationRefOf(e) : null, harness = harnessOf(e);
    const resumed = mode === 'resume' && !otherConversation(role, e);
    const explicit = e.inheritMail === true || e.restoredFrom || e.secretaryResumeSource || e.restartOf;
    const continues = sameProcess || explicit || resumed;
    // 살아 있는 세션에 다시 붙은 start(명령 없음)는 대화를 바꾸지 않으므로 기억을 건드리지 않는다.
    if (!sameProcess) {
      if (mode === 'resume') { if (ref) conversations.set(role, {harness, ref}); }
      else conversations.delete(role);
    }
    // 이어 연 start(압축된 대화를 다시 연 경우): 세대 경계는 아니지만 지침 전문을 새로 보내야 할 자리다.
    // sameProcess(살아 있는 세션 재사용)는 새 프로세스도 대화 재로드도 없으므로 뺀다.
    if (!sameProcess && (explicit || resumed)) resumes.set(role, Math.max(resumes.get(role) ?? -1, index));
    if (!continues && seen.has(role)) {
      const previous = bounds.get(role), time = Date.parse(e.t);
      bounds.set(role, {count:(previous?.count ?? 0) + 1, index:Math.max(previous?.index ?? -1, index),
        time:Number.isFinite(time) ? Math.max(previous?.time ?? -Infinity, time) : previous?.time ?? null});
    }
    seen.add(role);
  };
  // at 이후에 이 역할의 새 세대가 시작됐으면 그 편지는 이전 세대 소속이다.
  // 필요한 값은 마지막 경계와 개수다. 과거 경계 배열을 계속 보관하지 않는다.
  const isPrevious = (role, at) => bounds.get(role)?.index > at;
  // 책임(업무·카드 owner)은 원장 순번이 아니라 시각으로 붙는다. 같은 경계를 시각으로 비교한다(owner-generation.mjs).
  // 시각을 모르면(파싱 불가) 이전 세대로 단정하지 않는다.
  const isPreviousAt = (role, at) => {
    const ms = typeof at === 'number' ? at : Date.parse(at);
    const time = bounds.get(role)?.time;
    return Number.isFinite(ms) && time != null && time > ms;
  };
  return {apply, isPrevious, isPreviousAt, hasStarted: role => seen.has(role), otherConversation,
    resumedAfter:(role, at) => resumes.get(role) > at,
    generationOf:role => bounds.get(role)?.count ?? 0};
}

// 이름을 다시 쓰는 start 명령이 같은 대화를 이어 여는 재개인가. 시작 안내("이어감"/"넘겨받지 않았다")가 위 세대 판정과
// 같은 답을 내게 한다. entries는 부르는 쪽이 이미 읽은 원장이다(한 번 훑는다).
export function resumesSameConversation(entries, role, cmd) {
  if (conversationOf(cmd).conversationMode !== 'resume') return false;
  const generations = createMailGenerations();
  entries.forEach((e, index) => generations.apply(e, index));
  return !generations.otherConversation(role, {cmd});
}

// 이전 세대 미확인: 읽음 미확인이면서 기록용 알림이 아니고 새 세대가 시작되기 전의 편지.
export const isPreviousGenerationUnread = e => e.previousGeneration === true && e.read === false
  && !(e.notificationOnly === true || e.systemGenerated === 'task-completion');

// start 직전에 이 역할 앞으로 남은 미확인(기록용 알림 제외). 새 세대가 시작되면 이만큼이 이전 세대로 넘어가고,
// 이어가는 start면 current=true로 지금 세대 몫만 센다(이미 끊긴 예전 세대는 이어지지 않는다).
export function unreadForRole(letters, role, {current = false} = {}) {
  return letters.filter(e => e.currentRecipient === role && e.read === false && !(current && e.previousGeneration === true)
    && !(e.notificationOnly === true || e.systemGenerated === 'task-completion')).length;
}
