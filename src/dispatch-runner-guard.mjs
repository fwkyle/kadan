// 옛 실행기·모델 세션에 카드를 발령하지 못하게 막는 경계 — 2026-09-29 [kyle] 승인.
// 작업자·검수자 기본값(runner-settings.json)이 바뀌어도 이미 떠 있던 옛 세션에 새 카드가 가는 일이 반복됐다
// (9/23 grok→opus, 9/29 opus→sonnet). 기억에 기댄 규칙은 놓치므로 발령 입구(guardedSend)에서 대조한다.
//
// 세션 쪽 값은 inspectCardSendIdentity가 고른 launch — 마지막 stop 이후, 지금 pane PID와 같은 start 기록 중
// 실제 실행 명령(cmd)이 있는 것 — 에서만 읽는다. 살아 있는 세션에 `kadan start`를 다시 부르면 같은 PID에
// cmd·model이 빈 새 start 기록이 붙으므로(cli.mjs cmdStart의 reusing 분기) "가장 최근 start"는 기준이 못 된다.
// 기본값 쪽은 발령 시점에 runner-settings.json을 새로 읽는다.
//
//   실행기 또는 모델 다름          → 거절(옛 세션)
//   대화 이어 열기 인자만 다름     → 같은 명령으로 본다(다시 연 세션. withoutResume)
//   강도·실행 인자만 다름          → 통과 + 경고 한 줄 (강도는 start 기록에 따로 없고 명령 안에 있다.
//                                   실행기별 어댑터를 만들지 않으려고 기본값 명령과 세션 명령의 문자열을 비교한다)
//   --allow-old-runner "<이유>"    → 거절을 예외 통과. 이유는 send 기록에 남긴다. 빈 이유는 예외가 아니라서
//                                   세션이 기본값과 같아도, 받는 역할이 무엇이든 항상 거절한다(규칙 하나)
//   설정 없음·역할 값 없음·작업자/검수자가 아닌 역할 → 적용하지 않는다(skip)
//   시작 기록 없음·모델 모름         → 경고(대조할 세션 값이 없다). 실제로는 여기 오기 전에
//                                   inspectCardSendIdentity가 더 엄하게 막는다 — 새 검사가 기존 경계를 약하게 만들지 않는다
// profile은 호출부가 --raw여도 같은 규칙으로 정해 넘긴다(role-instructions.mjs의 inferDispatchProfile).
//
// 카드 단계 대조 — 2026-10-02 [kyle] 승인. 10/1부터 검수 카드 18건이 `--profile worker`로 띄운 세션(작업자와 같은
// 소넷)에 갔다. 세션 시작 프로필만 보면 worker 기본값과 같아 통과했고, 작업자·검수자가 다른 모델이라는 전제가 조용히 깨졌다.
// phaseProfile은 발령 카드의 단계가 요구하는 프로필(review→reviewer, 그 외 작업 단계→worker, inferCardPhaseProfile)이다.
//   세션 프로필(worker/reviewer)과 카드 단계 프로필이 다름 → 거절(profile-phase-mismatch). --allow-old-runner 예외 규칙은 같다
//   같으면                                                 → 위 대조를 그대로(카드 단계 프로필 기본값과)
//   카드 단계를 모름·세션 프로필이 작업자/검수자가 아님      → 기존 동작 그대로
// 폴백 — 2026-10-02 [kyle]. 기본값과 실행기·모델이 달라도 지금 설정의 그 프로필 폴백 목록 중 하나와 같으면
// 통과 + 경고 한 줄(폴백 번호), send 기록에 fallbackIndex를 남긴다. 어느 것과도 다르면 기존처럼 거절.
//
// 추가 검수자 목록 — 2026-12-10 [kyle]. 검수자는 기본값·폴백 말고 설정의 추가 검수자 목록(extraReviewers) 항목과도 대조한다.
// `kadan start <판>-검수자-2 --profile reviewer --for <작업자>`가 목록에서 고른 세션을 옛 세션으로 거절하지 않게 한다.
// 시작 기록에 목록 번호(extraReviewerIndex)가 있는 검수자 세션만 이 갈래를 탄다(직접 지정 세션처럼 프리셋 값과 대조하지 않는다).
// 번호가 없는 검수자(프리셋 1순위·--fallback·--cmd·프리셋 전환 전 옛 검수자 1)는 목록과 절대 대조하지 않는다.
//   실행기·모델이 목록 항목과 같고 그 항목이 지금도 유효(등록·강도·차단)하며 명령을 다시 읽은 값도 같음 → 계열 대조로 간다
//   목록에서 빠졌거나 막혔거나 명령이 다르면 → 폴백으로 넘기지 않고 바로 거절(extra-reviewer-invalid)
//   작업자와 다른 계열인지 항상 다시 본다(프리셋 검수자 값이 이 모델과 같아졌어도 건너뛰지 않는다). 검수 대상(reviewFor) 기록이
//   없거나 계열이 같거나 모르면 거절(extra-reviewer-family)
//   강도·실행 인자만 다름 → 통과 + 경고 한 줄(effort-or-args), 명령까지 같으면 통과(code "extra-reviewer")
//   프리셋의 검수자 값이 비어 있어도 거절하지 않는다. 설정 파일이 없으면 거절(다시 검사할 수 없다)
// 프리셋 검수자 값이 비어 있고 고정 프리셋(업무·단독 지정)이며 그 프리셋에 검수자 대체 후보가 있으면, 검수자 값 없음으로 바로 거절하지 않고
// 대체 후보와 대조해 맞으면 통과 + 경고(fallback)로 낸다(번호 없이 --fallback으로 뜬 검수자가 거절되던 문제).
// 직접 지정(--as) 세션 — 2026-12-03 [kyle]. `kadan start … --as 실행기:모델[:강도]`로 띄운 세션(시작 기록 overrideKind: "as")은
// 프리셋 값과 대조하지 않는다: 그 일만 다른 모델을 쓰려고 띄운 것이다. 카드 단계 대조 뒤에 따로 본다.
//   (1) 시작 기록의 runnerChoice를 지금 설정으로 다시 검사(등록·강도·차단 — 자리 저장과 같은 checkChoice)
//   (2) 세션의 실제 시작 명령에서 읽은 실행기·모델이 runnerChoice와 같음
//   (3) 검수자면 검수 대상 작업자(reviewFor)의 **지금** 계열이 검수자 계열과 다름 — 작업자가 살아 있으면 지금 세대의 실제 명령에서 읽은 모델,
//       살아 있지 않으면 시작 때 기록한 계열. 같거나 모르면 거절(as-review-family): 띄운 뒤 작업자가 교대해 같은 계열이 된 경우를 막는다.
//       지금 작업자 값은 호출부가 reviewWorker(reviewFor) → {alive, model}로 넘긴다(발령은 이미 읽은 원장과 바닥으로 만든다).
//       업무에 묶인 발령이면 그 업무의 가장 최근 구현·수정 실행의 담당(currentWorker() → {role, alive, model})도 본다: 작업자를 새 이름으로
//       교대하면 검수 대상 기록은 꺼진 선임을 가리키므로, 지금 담당의 계열이 검수자와 같거나 모르면 같은 거절이다.
//   둘 다 맞음 → 통과 + 경고 한 줄(code "as-choice"). 프리셋에 그 역할 값이 없어도, 업무 고정 프리셋에 값이 없어도 같다
//   하나라도 안 맞음 → 거절(as-choice-invalid). --allow-old-runner 예외 규칙은 같다
//   설정 파일을 못 읽거나 없음 → 거절(다시 검사할 수 없다)
// 설정값 --for 검수자와 대체 후보 세션 — 띄운 뒤 작업자가 교대하거나 모델이 막힐 수 있어 발령 때 다시 본다(KDN-TODO-097·091).
//   막은 모델이면 거절(blocked-model), 검수자가 작업자와 같은 계열임이 확인되면 거절(reviewer-family). --allow-old-runner 예외 규칙은 같다.
//   작업자의 모델·계열을 알 수 없으면 거절하지 않는다: 검수 대상 기록이 없는 수동 --fallback 등 지금 되는 발령을 새로 막지 않는다.
// 프리셋 대조로 넘기지 않는 이유: 그 대조는 막은 모델인지 보지 않고, 프리셋에 역할 값이 없으면 검사 없이 건너뛴다.
import { readSettings, launchFor, launchForFallback, launchForHard, checkChoice, fillLaunchCommand, findBlocked, modelFamily, HARD_ROLE, PROFILE_ROLES } from "./runner-settings.mjs";
import { withoutInlineScreen } from "./inline-screen.mjs";
import { commandWords, launchIdentityOf } from "./ai-identity.mjs";
import { conversationDesignations, conversationOf } from "./conversation-ref.mjs";
import { shellQuote } from "./stop-hook-settings.mjs";
import { describeCommandDiff } from "./command-summary.mjs";

export const GUARDED_PROFILES = ["worker", "reviewer"];

const shownValue = ({ runner, model, effort }) => [runner, model, effort ?? "강도 없음"].join(" · ");
const PHASE_CARD = { reviewer: "검수 카드(review)", worker: "작업 카드(구현·수정 등)" };
const PROFILE_SESSION = { reviewer: "검수자(reviewer)", worker: "작업자(worker)" };

// 같은 대화를 다시 연 세션(reopen·restart·복원)의 명령에서 대화 이어 열기 인자(`--resume <ID>`·`resume <ID>`)만 뺀다. 그 인자는 설정 명령에
// 없으므로 그대로 견주면 늘 "강도·인자 다름"이 된다. 대화 지정이 정확히 하나이고 ID가 있는 이어 열기일 때만 빼고, 갈라 열기(fork)·
// 가장 최근 대화(--continue)·읽을 수 없는 명령은 받은 그대로 돌려준다(예전처럼 경고).
function withoutResume(cmd) {
  const words = commandWords(cmd.trim()), { offset, items } = conversationDesignations(cmd);
  const { conversationMode, conversationRef } = conversationOf(cmd);
  if (!words || items.length !== 1 || conversationMode !== "resume" || !conversationRef) return cmd;
  words.splice(offset + items[0].at, items[0].length);
  const quoted = words.map(shellQuote);
  return quoted.includes(null) ? cmd : quoted.join(" ");
}
const sameLaunch = (a, b) => withoutInlineScreen(a.trim()) === withoutInlineScreen(b.trim());
// 설정 명령과 견줄 세션 명령. 이미 같으면 그대로 쓴다: 설정 명령 자체에 대화 번호가 있으면 세션 쪽만 지워 다른 명령이 되기 때문이다.
const comparableCmd = (cmd, expected) => (sameLaunch(cmd, expected) ? cmd : withoutResume(cmd));

// 발령 검사와 난이도 어긋남 경고가 같은 프리셋 우선순위를 본다:
// (1) 업무 지정 프리셋(work) → (2) 비교 모드 세션(compare) → (3) 업무 밖 단독 카드 + 지정 프리셋 세션(session) → (4) 활성 프리셋(null).
export function resolveGuardPreset({ settings, identity, workPreset = null, hasWork = false } = {}) {
  if (workPreset) return { preset: workPreset, pinnedKind: "work" };
  if (identity?.launch?.compareMode) return { preset: identity.launch.settingsPreset, pinnedKind: "compare" };
  if (!hasWork && identity?.launch?.presetSource && identity?.launch?.settingsPreset) {
    return { preset: identity.launch.settingsPreset, pinnedKind: "session" };
  }
  return { preset: settings?.activePreset ?? null, pinnedKind: null };
}

export function inspectDispatchRunnerGuard({ home, role, session, profile, phaseProfile, identity, allowOldRunner, workPreset = null, hasWork = false, readSettingsFn = readSettings, reviewWorker = null, currentWorker = null } = {}) {
  const exception = typeof allowOldRunner === "string" && allowOldRunner.trim() ? allowOldRunner.trim() : null;
  if (allowOldRunner !== undefined && !exception) {
    return { result: "reject", code: "blank-exception-reason", message: [
      "카드 발령 거절: --allow-old-runner에는 이유가 필요하다 — 빈 이유는 예외가 아니다",
      `조치: --allow-old-runner "<이유>"로 이유를 적거나, 예외가 필요 없으면 옵션을 빼라`,
    ].join("\n") };
  }
  if (!GUARDED_PROFILES.includes(profile)) return { result: "skip", reason: "not-worker-reviewer" };
  const have = `${identity.harness ?? "모름"} · ${identity.model ?? "모름"}`;
  const startInfo = identity.launch?.settingsRevision != null ? ` (시작 때 설정 revision ${identity.launch.settingsRevision})` : "";
  const stop = (code, lines, settingsRevision) => exception
    ? { result: "allowed", code, warning: `경고: ${session} 옛 세션 예외 통과(--allow-old-runner) — ${lines[0].replace(/^카드 발령 거절: /, "")} — 이유: ${exception}`,
        ledger: { result: "allowed", code, reason: exception, ...(settingsRevision != null ? { settingsRevision } : {}) } }
    : { result: "reject", code, message: lines.join("\n") };
  const mismatch = GUARDED_PROFILES.includes(phaseProfile) && phaseProfile !== profile;
  const target = mismatch ? phaseProfile : profile;
  // 어려운 일 세션(시작 기록 difficulty: hard)은 어려운 일 자리와 그 대체 후보 목록하고만 대조한다. 자리가 비면 작업자 값이다.
  const hardSession = identity.launch?.difficulty === "hard" && profile === "worker" && target === "worker";
  const { preset: resolvedPreset, pinnedKind } = resolveGuardPreset({ settings: null, identity, workPreset, hasWork });
  const pinnedPreset = pinnedKind === "work" || pinnedKind === "session";
  const command = `kadan stop ${role} 뒤 kadan start ${role} --profile ${target}${hardSession ? " --difficulty hard" : ""}${pinnedPreset && resolvedPreset ? ` --preset ${resolvedPreset}` : ""}로 새로 띄워 보내라`;
  const asSession = identity.launch?.overrideKind === "as";
  // 추가 검수자 목록에서 뜬 세션: 시작 기록의 목록 번호로만 알아본다(모델이 목록 항목과 같다는 것만으로는 아니다).
  const extraSession = !asSession && target === "reviewer" && Number.isInteger(identity.launch?.extraReviewerIndex);
  let expected, settings, expectedPreset = null, slotName = `${profile} 기본값`, missingRole = null;
  const unreadable = why => stop("settings-unreadable", [
    `카드 발령 거절: 실행 모델 설정을 읽을 수 없다 — ${why}`,
    `이 세션(${session}) 값 = ${have}${startInfo} — 기본값과 대조할 수 없다`,
    `조치: 설정 파일을 고친 뒤 다시 발령하거나, 의도한 예외면 --allow-old-runner "<이유>"`,
  ]);
  try {
    settings = readSettingsFn(home);
    if (!settings) {
      if (asSession) throw new Error("직접 지정(--as) 세션의 값을 다시 검사할 설정 파일 없음");
      if (extraSession) throw new Error("추가 검수자 세션의 값을 다시 검사할 설정 파일 없음");
      if (pinnedKind === "compare") throw new Error("비교 세션의 설정 파일 없음");
      if (pinnedKind === "work") throw new Error(`업무 지정 프리셋 ${resolvedPreset}의 설정 파일 없음`);
      if (pinnedKind === "session") throw new Error(`지정 프리셋 ${resolvedPreset}의 설정 파일 없음`);
      return { result: "skip", reason: "no-settings" };
    }
    expectedPreset = pinnedKind ? resolvedPreset : settings.activePreset;
    // 직접 지정·추가 검수자 세션은 프리셋 값과 대조하지 않는다. 프리셋 값은 아래 카드 단계 어긋남 글에만 쓰므로 못 읽어도 거절하지 않는다.
    if (asSession || extraSession) {
      try { expected = launchFor(settings, target, expectedPreset, { home }); } catch { expected = null; }
    } else {
      expected = hardSession ? launchForHard(settings, expectedPreset, { home }) : null;
      if (expected) slotName = "어려운 일 작업자 자리";
      else expected = launchFor(settings, target, expectedPreset, { home });
      if (pinnedKind && !expected) {
        const missing = pinnedKind === "compare" ? `비교 프리셋 ${expectedPreset}의 역할 값 없음` : `프리셋 ${expectedPreset}의 ${target} 역할 값 없음`;
        // 고정 프리셋의 검수자 값이 비어 있어도 그 프리셋에 검수자 대체 후보가 있으면 아래에서 대체 후보와 먼저 대조하고,
        // 맞는 것이 없을 때 이 이유로 거절한다.
        const hasFallback = target === "reviewer" && !identity.launch?.compareMode
          && settings.presets?.[expectedPreset]?.fallback?.reviewer?.length > 0;
        if (!hasFallback) throw new Error(missing);
        missingRole = missing;
      }
    }
  } catch (error) {
    return unreadable(error.message);
  }
  const presetTag = pinnedPreset ? `프리셋 ${expectedPreset} ` : "";
  if (mismatch) {
    const want = expected ? `지금 ${presetTag}기본값 ${shownValue(expected)}` : "기본값 없음";
    return stop("profile-phase-mismatch", [
      `카드 발령 거절: ${PHASE_CARD[target]}를 ${PROFILE_SESSION[profile]} 프로필 세션에 보낸다 — ${PHASE_CARD[target]}는 ${target} 프로필(${want})이어야 한다`,
      `이 세션(${session}) 값 = ${have}${startInfo} — 세션 프로필 ${profile}`,
      `조치: ${command} (의도한 예외면 --allow-old-runner "<이유>")`,
    ], expected?.revision);
  }
  if (asSession) return inspectAsChoice({ settings, identity, session, role, profile, have, startInfo, stop, reviewWorker, currentWorker });
  if (extraSession) return inspectExtraReviewer({ home, settings, identity, session, role, have, startInfo, stop, reviewWorker, currentWorker });
  // 설정값 --for 검수자·대체 후보로 뜬 세션을 받아 주기 전에 본다. 거절(또는 예외 통과)이면 그 결과, 문제가 없으면 null.
  const recheck = slot => {
    const blocked = findBlocked(settings, slot, identity.model);
    if (blocked) return stop("blocked-model", [
      `카드 발령 거절: 정책으로 막은 모델: ${identity.model} — ${blocked.reason}`,
      `이 세션(${session}) 값 = ${have}${startInfo}`,
      `조치: 설정값을 막지 않은 모델로 바꾼 뒤 ${command} (의도한 예외면 --allow-old-runner "<이유>")`,
    ], settings.revision);
    const problem = target === "reviewer" ? sameFamilyProblem({ settings, identity, reviewWorker, currentWorker }) : null;
    return problem && stop("reviewer-family", [
      `카드 발령 거절: 설정값·대체 후보로 뜬 검수자가 검수 대상 작업자와 다른 계열인지 확인하지 못했다 — ${problem}`,
      `이 세션(${session}) 값 = ${have}${startInfo}`,
      `조치: 작업자와 다른 계열의 검수자를 새로 띄워 보내라 — kadan start <새 검수자> --profile reviewer --for ${identity.launch.reviewFor?.role ?? "<작업자>"} (의도한 예외면 --allow-old-runner "<이유>")`,
    ], settings.revision);
  };
  // 대체 후보로 띄운 세션(시작 기록의 출처)과 --for 검수자는 그 모델이 1순위가 됐거나 1순위 값이 비었어도 다시 본다.
  // 처음부터 1순위 설정값으로 뜬 보통 세션은 보지 않는다.
  const fromFallback = identity.launch?.launchSource === "fallback" || Number.isInteger(identity.launch?.fallbackIndex);
  const recheckLaunched = () => fromFallback || (target === "reviewer" && identity.launch?.reviewFor?.role)
    ? recheck(slotName === "어려운 일 작업자 자리" ? HARD_ROLE : PROFILE_ROLES[target]) : null;
  if (!expected) {
    // 고정 프리셋의 검수자 값이 비었으면: 그 프리셋의 검수자 대체 후보와 맞는 세션은 경고로 통과, 아니면 지정 프리셋은 거절한다.
    // 활성 프리셋은 건너뛴다.
    if (missingRole) {
      const fallback = matchingFallback(settings, target, identity, expectedPreset, home);
      if (!fallback) return unreadable(missingRole);
      return recheck(PROFILE_ROLES[target]) ?? {
        result: "warn", code: "fallback",
        warning: `경고: ${session}은(는) ${presetTag}${target} 폴백 ${fallback.fallbackIndex}번(${shownValue(fallback)})으로 떠 있다 — 기본값 없음(프리셋 ${expectedPreset}의 ${target} 값이 비어 있다)`,
        ledger: { result: "warn", code: "fallback", fallbackIndex: fallback.fallbackIndex, settingsRevision: settings.revision },
      };
    }
    return recheckLaunched() ?? { result: "skip", reason: "no-role-value" };
  }

  const want = launchIdentityOf(expected.cmd);
  if (!want.ok) {
    return {
      result: "warn", code: "expected-unreadable",
      warning: `경고: ${presetTag}${slotName} 명령에서 실행기·모델을 읽지 못해 ${session}과(와) 대조하지 못했다(${shownValue(expected)}, 읽지 못한 이유: ${want.reason}) — 명령 원문은 표시하지 않는다`,
      ledger: { result: "warn", code: "expected-unreadable", settingsRevision: expected.revision },
    };
  }
  if (!identity.harness || !identity.model || typeof identity.launch?.cmd !== "string") {
    return {
      result: "warn", code: "session-unknown",
      warning: `경고: ${session}의 시작 기록·실행 모델을 몰라 ${presetTag}${slotName}과 대조하지 못했다`,
      ledger: { result: "warn", code: "session-unknown", settingsRevision: expected.revision },
    };
  }
  if (want.harness !== identity.harness || want.model !== identity.model) {
    // 어려운 일 세션은 어려운 일 자리가 채워져 있을 때만 그 자리의 대체 후보 목록과 대조한다(작업자 목록과 섞지 않는다).
    // 자리가 비어 기대값이 작업자 값이면 예전처럼 폴백 대조를 하지 않는다. 보통 세션은 작업자·검수자 목록만 본다.
    const hardSlot = hardSession && slotName === "어려운 일 작업자 자리";
    const fallback = !identity.launch?.compareMode && (!hardSession || hardSlot)
      && matchingFallback(settings, hardSlot ? HARD_ROLE : target, identity, pinnedPreset ? expectedPreset : null, home);
    if (fallback) {
      const label = hardSlot ? "어려운 일 작업자 자리 폴백" : `${target} 폴백`;
      return recheck(hardSlot ? HARD_ROLE : PROFILE_ROLES[target]) ?? {
        result: "warn", code: "fallback",
        warning: `경고: ${session}은(는) ${presetTag}${label} ${fallback.fallbackIndex}번(${shownValue(fallback)})으로 떠 있다 — ${hardSlot ? "어려운 일 작업자 자리 값" : "기본값"}(${shownValue(expected)})이 아니다`,
        ledger: { result: "warn", code: "fallback", fallbackIndex: fallback.fallbackIndex, settingsRevision: expected.revision },
      };
    }
    return stop("runner-or-model", [
      `카드 발령 거절: 옛 실행기·모델 세션이다 — 지금 ${presetTag}${slotName} = ${shownValue(expected)} (설정 revision ${expected.revision})`,
      `이 세션(${session}) 값 = ${have}${startInfo}`,
      `조치: ${command} (의도한 예외면 --allow-old-runner "<이유>")`,
    ], expected.revision);
  }
  const rejected = recheckLaunched();
  if (rejected) return rejected;
  // 카단이 붙이는 --no-alt-screen만 다른 옛 세션은 같은 명령으로 본다(inline-screen.mjs).
  const sessionCmd = comparableCmd(identity.launch.cmd, expected.cmd);
  if (!sameLaunch(sessionCmd, expected.cmd)) {
    if (identity.launch.compareMode) return stop('compare-choice-changed', [
      '카드 발령 거절: 비교 세션을 띄운 프리셋의 강도·실행 인자가 바뀌었다',
      `조치: ${command}`,
    ], expected.revision);
    return {
      result: "warn", code: "effort-or-args",
      warning: `경고: ${session}의 강도·실행 인자가 지금 ${presetTag}${slotName}${slotName.endsWith('자리') ? '와' : '과'} 다르다(기본값 강도 ${expected.effort ?? "없음"}) — 다른 점: ${describeCommandDiff(sessionCmd, expected.cmd)} (명령 원문은 표시하지 않는다)`,
      ledger: { result: "warn", code: "effort-or-args", settingsRevision: expected.revision },
    };
  }
  return { result: "pass" };
}

// 추가 검수자 목록(extraReviewers)에서 뜬 검수자 세션(시작 기록에 목록 번호가 있음)의 발령 검사. 머리말의 "추가 검수자 목록" 그대로다.
function inspectExtraReviewer({ home, settings, identity, session, role, have, startInfo, stop, reviewWorker, currentWorker }) {
  const forRole = identity.launch.reviewFor?.role ?? "<작업자>";
  const start = `kadan start ${role} --profile reviewer --for ${forRole}`;
  const match = matchingExtraReviewer(settings, identity, home);
  if (!match) return stop("extra-reviewer-invalid", [
    `카드 발령 거절: 추가 검수자 목록에서 뜬 검수자인데 지금 목록의 유효한 항목이 아니다 — 목록에서 빠졌거나 막은 모델·등록 해제·명령 불일치다`,
    `이 세션(${session}) 값 = ${have}${startInfo}`,
    `조치: kadan stop ${role} 뒤 ${start}로 새로 띄워 보내라 (의도한 예외면 --allow-old-runner "<이유>")`,
  ], settings.revision);
  // 작업자와 다른 계열인지는 항상 다시 본다 — 검수 대상 기록이 없어도, 프리셋 검수자 값이 이 모델과 같아졌어도 건너뛰지 않는다.
  const problem = reviewFamilyProblem({ settings, identity, reviewWorker, currentWorker });
  if (problem) return stop("extra-reviewer-family", [
    `카드 발령 거절: 추가 검수자 목록에서 뜬 검수자가 검수 대상 작업자와 다른 계열인지 확인하지 못했다 — ${problem}`,
    `이 세션(${session}) 값 = ${have}${startInfo}`,
    `조치: 작업자와 다른 계열의 검수자를 새로 띄워 보내라 — ${start} (의도한 예외면 --allow-old-runner "<이유>")`,
  ], settings.revision);
  const sessionCmd = comparableCmd(identity.launch.cmd, match.cmd);
  if (!sameLaunch(sessionCmd, match.cmd)) {
    return {
      result: "warn", code: "effort-or-args",
      warning: `경고: ${session}의 강도·실행 인자가 지금 추가 검수자 ${match.index}번과 다르다 — 다른 점: ${describeCommandDiff(sessionCmd, match.cmd)} (명령 원문은 표시하지 않는다)`,
      ledger: { result: "warn", code: "effort-or-args", extraReviewerIndex: match.index, settingsRevision: settings.revision },
    };
  }
  return { result: "pass", ledger: { result: "pass", code: "extra-reviewer", extraReviewerIndex: match.index, settingsRevision: settings.revision } };
}

// 세션과 실행기·모델이 같은 목록 항목(번호 1부터). 항목은 지금도 유효해야 하고(등록·강도·차단 — 자리 저장과 같은 checkChoice),
// 그 항목으로 만든 명령을 다시 읽은 실행기·모델도 세션과 같아야 한다. 맞는 것이 없으면 null.
function matchingExtraReviewer(settings, identity, home) {
  for (const [i, item] of (settings.extraReviewers ?? []).entries()) {
    if (item.runner !== identity.harness || item.model !== identity.model) continue;
    try {
      checkChoice(settings, "reviewer", item);
      const cmd = fillLaunchCommand(settings, item, { home });
      const got = launchIdentityOf(cmd);
      if (got.ok && got.harness === identity.harness && got.model === identity.model) return { item, index: i + 1, cmd };
    } catch { /* 읽지 못하는 항목은 건너뛴다 — 맞는 항목이 없으면 기존처럼 거절이다 */ }
  }
  return null;
}

// 직접 지정(--as) 세션의 발령 검사. 머리말의 "직접 지정(--as) 세션" 표 그대로다.
function inspectAsChoice({ settings, identity, session, role, profile, have, startInfo, stop, reviewWorker, currentWorker }) {
  const choice = identity.launch.runnerChoice;
  const reject = why => stop("as-choice-invalid", [
    `카드 발령 거절: 직접 지정(--as) 세션의 값을 지금 설정으로 확인하지 못했다 — ${why}`,
    `이 세션(${session}) 값 = ${have}${startInfo}${choice ? ` · 직접 지정 값 ${shownValue(choice)}` : ""}`,
    `조치: kadan stop ${role} 뒤 kadan start ${role} --profile ${profile}${profile === "reviewer" ? " --for <작업자>" : ""} --as <실행기:모델[:강도]>로 새로 띄워 보내라 (의도한 예외면 --allow-old-runner "<이유>")`,
  ], settings.revision);
  if (!choice || typeof choice.runner !== "string" || typeof choice.model !== "string") {
    return reject("직접 지정 값(runnerChoice)이 시작 기록에 없다");
  }
  try { checkChoice(settings, PROFILE_ROLES[profile], choice); }
  catch (error) { return reject(error.message); }
  if (identity.harness !== choice.runner || identity.model !== choice.model) {
    return reject(`시작 명령에서 읽은 값(${have})이 직접 지정 값(${shownValue(choice)})과 다르다`);
  }
  if (profile === "reviewer") {
    const problem = reviewFamilyProblem({ settings, identity, reviewWorker, currentWorker });
    if (problem) return stop("as-review-family", [
      `카드 발령 거절: 직접 지정(--as) 검수자가 검수 대상 작업자와 다른 계열인지 확인하지 못했다 — ${problem}`,
      `이 세션(${session}) 값 = ${have}${startInfo}`,
      `조치: 작업자와 다른 계열의 검수자를 새로 띄워 보내라 — kadan start <새 검수자> --profile reviewer --for ${identity.launch.reviewFor?.role ?? "<작업자>"} --as <실행기:모델[:강도]> (의도한 예외면 --allow-old-runner "<이유>")`,
    ], settings.revision);
  }
  return {
    result: "warn", code: "as-choice",
    warning: `경고: ${session}은(는) 직접 지정(--as) ${shownValue(choice)}(으)로 떠 있다 — 프리셋 값과 대조하지 않는다`,
    ledger: { result: "warn", code: "as-choice", settingsRevision: settings.revision },
  };
}

// 직접 지정 검수자와 검수 대상 작업자의 계열 대조. 문제가 없으면 null, 있으면 이유 글(두 계열을 적는다).
function reviewFamilyProblem({ settings, identity, reviewWorker, currentWorker }) {
  const reviewFor = identity.launch.reviewFor;
  if (!reviewFor?.role) return "검수 대상(reviewFor)이 시작 기록에 없어 작업자와 다른 계열인지 확인할 수 없다";
  const mine = modelFamily(identity.model, settings.families);
  if (!mine) return `검수자 ${identity.model}의 계열을 모른다`;
  let now = null;
  // 작업자의 지금 상태를 확인하다 실패하면 기록한 계열로 넘어가지 않고 거절한다(확인하지 못한 것을 통과시키지 않는다).
  try { now = typeof reviewWorker === "function" ? reviewWorker(reviewFor) : null; }
  catch (error) { return `작업자 ${reviewFor.role}의 지금 상태를 확인하지 못했다(${error?.message ?? error})`; }
  let family, shown;
  if (now?.alive) {
    if (!now.model) return `작업자 ${reviewFor.role}의 지금 실행 모델을 읽지 못했다`;
    family = modelFamily(now.model, settings.families);
    if (!family) return `작업자 ${reviewFor.role}의 지금 모델 ${now.model}의 계열을 모른다`;
    shown = `${now.model}(${family})`;
  } else {
    family = reviewFor.family;
    if (!family) return `작업자 ${reviewFor.role}의 계열을 모른다(시작 때 기록한 계열이 없다)`;
    shown = `${reviewFor.model ?? "모델 모름"}(${family}, 시작 때 기록)`;
  }
  if (family === mine) return `작업자 ${reviewFor.role} ${shown}와 검수자 ${identity.model}(${mine})가 같은 계열이다 — 자기 검수가 된다`;
  // 업무의 지금 작업자(그 업무의 가장 최근 구현·수정 실행의 담당)가 검수 대상으로 기록된 역할과 다르면 — 새 이름으로 교대한 경우 —
  // 그 역할의 계열도 대조한다. 호출부가 currentWorker() → {role, alive, model} | null로 넘긴다. null은 후임이 없음을 **확인한** 경우뿐이다
  // (업무 연결 없음·구현·수정 실행 없음). 확인하지 못한 경우(업무 조회 실패·이중 연결·카드 못 읽음)는 호출부가 던지고, 여기서 거절한다.
  let current = null;
  try { current = typeof currentWorker === "function" ? currentWorker() : null; }
  catch (error) { return `업무의 지금 작업자를 확인하지 못했다(${error?.message ?? error})`; }
  if (!current?.role || current.role === reviewFor.role) return null;
  if (!current.model) return `업무의 지금 작업자 ${current.role}의 실행 모델을 읽지 못했다(검수 대상으로 기록된 ${reviewFor.role}에서 교대됨)`;
  const currentFamily = modelFamily(current.model, settings.families);
  if (!currentFamily) return `업무의 지금 작업자 ${current.role}의 모델 ${current.model}의 계열을 모른다(검수 대상으로 기록된 ${reviewFor.role}에서 교대됨)`;
  return currentFamily === mine
    ? `업무의 지금 작업자 ${current.role} ${current.model}(${currentFamily})와 검수자 ${identity.model}(${mine})가 같은 계열이다 — 자기 검수가 된다(검수 대상으로 기록된 ${reviewFor.role}에서 교대됨)`
    : null;
}

// 설정값 --for 검수자·대체 후보 검수자용: 검수 대상(reviewFor)이나 업무의 지금 작업자가 검수자와 같은 계열임이 **확인될 때만** 이유 글을 낸다.
// 확인하지 못한 것(기록 없음·조회 실패·모르는 모델)은 null이다. 위 reviewFamilyProblem은 확인 못 한 것도 문제로 본다(--as·추가 검수자).
function sameFamilyProblem({ settings, identity, reviewWorker, currentWorker }) {
  const familyOf = model => (model ? modelFamily(model, settings.families) : null);
  const mine = familyOf(identity.model), reviewFor = identity.launch.reviewFor;
  if (!mine) return null;
  const ask = (fn, ...args) => { try { return typeof fn === "function" ? fn(...args) : null; } catch { return undefined; } };
  const same = (who, model, family) => family === mine
    ? `${who} ${model ?? "모델 모름"}(${family})와 검수자 ${identity.model}(${mine})가 같은 계열이다 — 자기 검수가 된다` : null;
  if (reviewFor?.role) {
    const now = ask(reviewWorker, reviewFor);
    // 조회에 실패했으면(undefined) 시작 때 기록한 계열로 단정하지 않는다.
    const problem = now?.alive ? same(`작업자 ${reviewFor.role}`, now.model, familyOf(now.model))
      : now === undefined ? null : same(`작업자 ${reviewFor.role}`, reviewFor.model, reviewFor.family);
    if (problem) return problem;
  }
  const current = ask(currentWorker);
  return current?.role && current.role !== reviewFor?.role
    ? same(`업무의 지금 작업자 ${current.role}`, current.model, familyOf(current.model)) : null;
}

// 기본값과 다른 세션이 지금 설정의 폴백 목록 중 하나와 실행기·모델이 같으면 그 폴백(번호 포함)을 돌려준다.
// `kadan start --profile <p> --fallback N`으로 정식으로 띄운 세션을 옛 세션으로 거절하지 않게 한다(2026-10-02 [kyle]).
// 읽지 못하는 폴백 항목은 건너뛴다 — 맞는 항목이 없으면 기존처럼 거절이다.
// profile에는 작업자·검수자 프로필 또는 HARD_ROLE(어려운 일 작업자 자리의 목록)을 준다.
function matchingFallback(settings, profile, identity, explicitPreset = null, home = undefined) {
  // 지정 프리셋(업무·단독 세션)이면 그 프리셋의 폴백 목록을 본다.
  // 그 밖은 1순위 기대값과 같은 활성 프리셋의 목록을 본다.
  // 예외 하나: 비교 모드가 지금 켜져 있을 때 `start --for`로 뜬 검수자(지정 프리셋 아님)는 compareMode 표시 없이 그 비교 프리셋이 시작 기록에 남으므로 그 프리셋 목록을 본다.
  // 손으로 고른 대체 후보(--fallback)의 settingsPreset은 보고용이라 여기 들지 않는다.
  const sessionPreset = identity.launch?.settingsPreset, source = identity.launch?.launchSource;
  const compareReviewer = !explicitPreset && !identity.launch?.presetSource && profile === "reviewer"
    && (source === "review-for" || (source !== "fallback" && Boolean(identity.launch?.reviewFor?.role)))
    && settings.compare?.enabled === true && settings.compare.presets?.includes(sessionPreset);
  const preset = explicitPreset ?? (compareReviewer ? sessionPreset : settings.activePreset);
  const count = settings.presets[preset]?.fallback?.[profile === HARD_ROLE ? HARD_ROLE : PROFILE_ROLES[profile]]?.length ?? 0;
  for (let index = 1; index <= count; index++) {
    let fallback;
    try { fallback = launchForFallback(settings, profile, index, preset, { home }); } catch { continue; }
    const got = launchIdentityOf(fallback.cmd);
    if (got.ok && got.harness === identity.harness && got.model === identity.model) return fallback;
  }
  return null;
}
