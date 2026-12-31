// kadan start (HW-3-impl: cli.mjs에서 옮김)
import { startRoleProfile } from "../role-instructions.mjs";
import { HANDOVER_ID_ENV, successorDifficulty } from "../handover.mjs";
import { reviewerLaunchAs } from "../reviewer-launch.mjs";
import { pickReviewerLaunch, releaseExtraReviewerPicks } from "../extra-reviewer-picks.mjs";
import { pickCompareLaunch } from "../runner-compare.mjs";
import { findAllBlocked, lacksEffort, launchFor, launchForFallback, launchForHard, readSettings, HARD_ROLE, PROFILE_ROLES } from "../runner-settings.mjs";
import { settingsCells, slotHome } from "../runner-slots.mjs";
import { AS_KIND, AS_PROFILES_MESSAGE, asCarryCells, asRestoreRefusalLine, assertAsRelaunchAllowed, isAsStart, launchAs, parseAsSpec, resumeAs, settingsFallbackHint } from "../start-as.mjs";
import { WorkStore } from "../work-store.mjs";
import { registerRoleManually, registerStartedRole, reparentStartedRole, isKadanToolCommand, readActiveHierarchyStrict } from "../hierarchy-register.mjs";
import { CardStore } from "../card-store.mjs";
import { SOLO_PROFILE, SOLO_UNREGISTERED, soloNameRefusal, soloNameReuseRefusal, soloParentMessage, soloCmdMessage } from "../solo-guard.mjs";
import { inspectStartCmdPolicy } from "../ai-identity.mjs";
import { describeCommand } from "../command-summary.mjs";
import { floor } from "../floor.mjs";
import { withInlineScreen } from "../inline-screen.mjs";
import { withStopHook } from "../stop-hook-settings.mjs";
import { appendLedger, ledgerHome, resolveLedgerBy, readLedger } from "../ledger.mjs";
import { mailboxLetters } from "../mailbox-state.mjs";
import { sleepStop } from "../lifecycle-tail.mjs";
import { resumesSameConversation, unreadForRole } from "../mail-generation.mjs";
import { roleNameWarning } from "../role-name.mjs";
import { tmux, currentSocket, sendTmuxTrustKey, readTrustScreen, createFailureReason } from "../floor-tmux.mjs";
import { autoAcceptTrust } from "../trust-accept.mjs";
import { normalizeAiCommand } from "../ai-identity.mjs";
import { startConversationCertainty } from "../conversation-ref.mjs";
import { die, sessionName, lastStartFor } from "../cli-basics.mjs";
import {sessionOwner} from '../session-ownership.mjs';
import { knownPid } from "../restart.mjs";
import { createReadAhead } from "../read-ahead.mjs";
import { guardedSend } from "../cli-guarded-send.mjs";
import { BRIEF_RECORD_RETRIES, briefStartedRole, briefRetryOptions, latestStartOf, sameGenerationCheck } from "../start-brief.mjs";
import { autopilotState } from "../autopilot.mjs";
import { lateMessage, receivedRoles, finishDelivery, failedResult } from "../autopilot-late.mjs";
import { reuseOfFor } from "../role-conversation.mjs";
import {
  requireWindowChoice,
  inspectHiddenStartPolicy,
  inspectRottieStartPreflight,
  buildStartLedgerEntry,
  serverRestoreStartFields,
  openStartedWindow,
  unpinnedWindowWarning,
  inheritedWindowWarning,
  workdirInsideHome,
  workdirInsideHomeMessage,
} from "../cli-start-support.mjs";

// 세션을 만든 뒤(창을 열기 전) 잠깐 기다렸다가 tmux #{alternate_on}(0/1)을 읽는다. 기다림은 KADAN_ALT_CHECK_MS(기본 2000, 0이면 건너뜀).
// 1이 보이면 바로 끝낸다. 읽지 못하면 null — 시작을 막지 않는다.
const altCheckMs = () => Number(process.env.KADAN_ALT_CHECK_MS ?? 2000);
// tmux #{alternate_on}을 한 번 읽는다. "1"·"0"·""(못 읽음) 중 하나.
function readAlternateOnce(session) {
  const result = tmux(["display-message", "-p", "-t", `=${session}:`, "#{alternate_on}"]);
  return result.status === 0 ? result.stdout.trim() : "";
}
function readAlternateOn(session) {
  const wait = altCheckMs();
  if (!(wait > 0)) return null;
  const until = Date.now() + wait;
  for (;;) {
    const value = readAlternateOnce(session);
    if (value === "1") return 1;
    if (Date.now() >= until) return value === "0" ? 0 : null;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
}

// 늦게 뜬 슈퍼감독 첫 안내에 Autopilot 켜짐 지시를 붙일지: 지금도 켜져 있고, 처음 본 그 켜짐 사건(lateOn.t)이며, 이 역할이 아직 받지 않았을 때만.
export function lateAutopilotWanted(entries, lateOn, role, now) {
  const state = autopilotState(entries, now);
  return state.on === true && state.start?.t === lateOn?.t && !receivedRoles(entries, lateOn).has(role);
}

// 슈퍼감독이 Autopilot이 켜진 동안 새로 뜨면(start·promote) 켜짐 우편 본문을 첫 안내에 붙이고, 나간 뒤 전달 사건을 남겨 status의 missing에서 뺀다(autopilot-late.mjs).
// 원장을 못 읽거나 꺼져 있으면 null(안내만 보낸다, 시작·승격은 막지 않는다).
// wanted: 보내기 직전·보류 재시도 직전에 원장을 다시 봐서 꺼짐·만료·새 켜짐·이미 받음이면 붙이지 않는다. onSent·onFailed: 실제 결과(보내기 오류의 delivery 포함)를 적는다.
export function lateAutopilotFor({ role, roleProfile, via = "start", home = ledgerHome(), env = process.env, read = readLedger,
  record = appendLedger, now = Date.now } = {}) {
  if (roleProfile !== "super") return null;
  let lateOn = null;
  try { const state = autopilotState(read(home), now()); if (state.on) lateOn = state.start; } catch { return null; }
  if (!lateOn) return null;
  const finish = result => finishDelivery({ on: lateOn, role, via, by: resolveLedgerBy({ env }), result, record: entry => record(entry, home) });
  return {
    autopilot: lateMessage(lateOn, role),
    wanted: () => lateAutopilotWanted(read(home), lateOn, role, now()),
    onSent: receipt => finish({ ok: true, mailId: receipt.mailId }),
    onFailed: error => finish(failedResult(error)),
  };
}

// 새로 만들기 전용(createOnly)으로 부른 쪽에 "이름이 이미 쓰인다"만 따로 알리는 오류. 다른 실패는 지금처럼 알리고 끝난다.
export const SESSION_EXISTS = "KADAN_SESSION_EXISTS";
const sessionExists = session =>
  Object.assign(new Error(`같은 이름의 세션이 이미 있다: ${session}`), { code: SESSION_EXISTS, exitCode: 2 });
// 바닥의 중복 세션 실패인가. tmux는 문구를 여기 다시 적지 않고 바닥이 만드는 사유 낱말과 맞추고(floor-tmux.mjs createFailureReason),
// herdr는 만들기 전에 스스로 거절한 확정 코드로 안다(floor-herdr.mjs create).
const DUPLICATE_REASON = createFailureReason({ stderr: "duplicate session" }).split("(")[0];
export const isDuplicateSessionFailure = error => error?.code === "KADAN_HERDR_EXISTING_ADDRESS"
  || String(error?.message ?? "").startsWith(`세션 생성 실패: ${DUPLICATE_REASON}(`);

// 거절 문구에 적을 고치는 명령의 프리셋 부분.
function presetFix(settings, preset) {
  const at = preset && preset !== settings.activePreset ? ` --preset ${preset}` : "";
  // 비교 중인 프리셋의 역할 값은 비교 모드를 꺼야 바뀐다(compare-policy.mjs). 폴백 목록은 비교 중에도 바꿀 수 있다.
  const comparing = settings.compare?.enabled && settings.compare.presets.includes(preset);
  return { at, compareOff: comparing ? "kadan runners compare off --revision N --reason <이유>로 비교 모드를 끈 뒤 " : "" };
}

// 실행기 틀에는 강도 자리({effort})가 있는데 고른 설정값·폴백에 강도가 없을 때의 거절 한 줄(아니면 null). 그대로 띄우면
// `--effort `처럼 값이 빈 명령이 된다. 막은 모델 거절과 같은 자리에서만 본다: 직접 준 --cmd에는 쓰지 않는다.
// 어려운 일 자리가 비어 작업자 값으로 내려갔으면 비어 있는 자리는 작업자다(launch.role).
function emptyEffortMessage(settings, { role, runner, model, effort, fallbackIndex, preset }) {
  if (!lacksEffort(settings, role, { runner, effort })) return null;
  const { at, compareOff } = presetFix(settings, preset), save = "--revision N --reason <이유>";
  const spec = settings.runners[runner];
  // 모델에 등록된 강도가 없으면 강도를 적어도 저장이 거절된다. 모델 목록 파일을 쓰는 실행기는 직접 등록하지 않는다.
  const unregistered = !spec.catalog && !spec.models?.find(item => item.model === model)?.efforts?.length;
  const register = unregistered ? `kadan runners model ${runner} ${model} --efforts <강도,…> ${save}로 모델의 강도를 등록한 뒤 ` : "";
  const fill = fallbackIndex
    ? `${register}kadan runners fallback ${role}${at} --set '실행기:모델:강도,…' ${save}로 목록에 강도를 채우거나 다른 번호를 골라라`
    : `${compareOff}${register}kadan runners set ${role}${at} --runner ${runner} --model ${model} --effort <강도> ${save}로 강도를 채워라`;
  return `강도가 비어 있다: ${role} ${fallbackIndex ? `폴백 ${fallbackIndex}번` : "설정값"}(${runner} · ${model}) — `
    + `${runner} 실행기 틀에 {effort} 자리가 있어 강도 없이 띄울 수 없다. ${fill}`;
}

// 설정값·폴백으로 고른 모델이 정책으로 막혔을 때의 거절 한 줄(막지 않았으면 null). 차단은 프리셋 값을 지우지 않으므로 설정이 막힌 모델을
// 계속 가리킬 수 있다. 사람이 직접 준 --cmd에는 쓰지 않는다. --as는 자기 검사(start-as.mjs)를 따로 지난다.
// 어려운 일은 그 자리가 비어 작업자 값으로 내려가도 어려운 일 자리의 차단으로 본다.
function blockedLaunchMessage(settings, launch, hard) {
  const { model, fallbackIndex, preset } = launch, role = hard ? HARD_ROLE : launch.role;
  const hits = findAllBlocked(settings, role, model);
  if (!hits.length) return null;
  const { at, compareOff } = presetFix(settings, preset), save = "--revision N --reason <이유>";
  const change = fallbackIndex
    ? `다른 번호를 고르거나, kadan runners fallback ${role}${at} --set '<실행기:모델[:강도],…>' ${save}로 목록을 바꾸거나`
    : `${compareOff}kadan runners set ${role}${at} --runner <실행기> --model <모델> [--effort <강도>] ${save}로 설정값을 바꾸거나`;
  // 이 자리를 막은 역할만 푼다. 어려운 일 자리는 worker 차단에도 막히므로 둘 다 풀어야 뜬다. 모든 역할 차단이면 --roles를 적지 않는다.
  // 같은 모델의 항목이 둘 이상이면(손으로 고친 설정) 걸리는 항목들의 역할을 합친다. 하나라도 모든 역할 차단이면 통째로 푼다.
  const held = hits.every(b => b.roles)
    && [...new Set(hits.flatMap(b => b.roles))].filter(name => name === role || (hard && name === "worker"));
  const unblock = `kadan runners unblock ${model}${held ? ` --roles ${held.join(",")}` : ""} ${save}`;
  // 검수자의 --as는 --for와 함께여야 하고, 어려운 일 자리의 --difficulty hard는 --as와 함께 쓸 수 없다.
  const as = role === "reviewer" ? "--for <작업자> --as" : role === HARD_ROLE ? "--difficulty hard 없이 --as" : "--as";
  return `정책으로 막은 모델: ${model} — ${hits[0].reason} (${role} ${fallbackIndex ? `폴백 ${fallbackIndex}번` : "설정값"}). `
    + `${change}, ${unblock}로 차단을 풀거나, ${as} 실행기:모델[:강도]로 다른 모델을 지정하라`;
}

// 시작 기록을 남기지 못한 세션을 닫고 결과 글을 돌려준다. 이름만 보고 끄지 않는다: 창을 여는 사이 방금 만든 프로세스가 사라지고
// 같은 이름에 다른 세션이 떴을 수 있다. 지금 pane PID가 이번에 만든 것과 같을 때만 끄고, 다르거나 모르면 두고 알린다(reopen.mjs와 같은 기준).
export function closeUnrecordedStart({ floor, session, evidence }) {
  const created = knownPid(evidence?.panePid ?? evidence?.rottiePid);
  let current = null;
  try { current = knownPid(floor.pid(session)); } catch { /* 모름으로 둔다 */ }
  if (!created || !current) return `방금 만든 ${session}인지 확인하지 못해 닫지 않았다(직접 확인: kadan read ${session.replace(/^kadan-/, "")})`;
  if (current !== created) return `${session}은 이번 호출이 만든 프로세스(pane PID ${created})가 아니라서(지금 ${current}) 닫지 않았다(직접 확인)`;
  try { floor.stop(session); return `방금 만든 ${session}을 닫았다`; }
  catch { return `방금 만든 ${session}을 닫지 못했다(직접 확인)`; }
}

export const START_USAGE =
  "사용법: kadan start <역할> [--hidden] [--cmd <명령> [--reason 이유] | --fallback N --reason 이유 | --as 실행기:모델[:강도] [--resume 대화ID] [--reason 이유]] [--profile secretary|super|conductor|worker|reviewer|solo (solo는 자유 세션: --cmd 필수, 관계표·지침·발령 없음)] [--preset 프리셋 | --work 업무키] [--difficulty normal|hard (hard도 --fallback N 가능: 어려운 일 작업자 자리의 대체 후보)] [--for 작업자역할] [--no-prompt]";

// 셋째 인자는 명령줄 옵션이 아니다. 이름이 이미 쓰이면 끝내지 않고 SESSION_EXISTS를 던져 부른 쪽이 정하게 한다
// (kadan solo는 다음 번호를 고르고, kadan conductor는 다시 치라고 알린다).
// - createOnly: 살아 있는 세션에 붙지 않는다. 정상으로 돌아오면 이번 호출이 새 세션을 만든 것이다.
// - unusedOnly: 시작 기록이 있는 이름도 쓰지 않는다. 자동 이름을 고른 뒤 남이 그 번호로 열고 잠재운 경우, 덮어쓰면 그 대화를
//   깨울 수 없다(검수 b001980e-2). 아래에서 이미 읽은 원장만 본다.
export function cmdStart(argv, flags, { createOnly = false, unusedOnly = false } = {}) {
  // 인계가 넘긴 값은 여기서 읽고 바로 지운다: 아래에서 부르는 다른 프로그램과 뜨는 세션의 환경에 새지 않게.
  const handoverId = process.env[HANDOVER_ID_ENV];
  delete process.env[HANDOVER_ID_ENV];
  const rawCmd = typeof flags.cmd === "string" ? flags.cmd.trim() : ""; // 화면·훅 옵션을 붙이기 전 원문
  const role = argv[0];
  if (!role) die(START_USAGE);
  const insideHome = workdirInsideHome(process.cwd(), ledgerHome());
  if (insideHome) die(workdirInsideHomeMessage(insideHome), 2);
  const windowChoice = floor.name === "tmux" ? requireWindowChoice() : null;
  if (floor.name === "tmux") {
    const inherited = inheritedWindowWarning({ home: ledgerHome(), socket: currentSocket() });
    if (inherited) console.error(inherited);
  }
  if (floor.name === "tmux" && !flags.hidden) {
    const warning = unpinnedWindowWarning();
    if (warning) console.error(warning);
  }
  const preflight = inspectRottieStartPreflight({
    floorName: floor.name,
    hidden: Boolean(flags.hidden),
  });
  if (!preflight.ok) die(preflight.message, 2);
  if (preflight.switched) console.error(`로티 경로 자동 교정: ${preflight.switched.from ?? "(없음)"} → ${preflight.switched.to} (켜진 로티 1개, 연결 확인)`);
  const session = sessionName(role);
  // 이 명령의 원장 읽개: 처음 한 번만 전체를 읽고 그 뒤에는 붙은 줄만 이어 읽는다(결과는 readLedger와 같다). 원장이 10배면 그 한 번만 10배다.
  const { readEntries } = createReadAhead(ledgerHome());
  let startEntries;
  try {
    // 이름 충돌과 이전 세대 안내는 같은 시작 전 원장으로 판단한다.
    startEntries = readEntries();
    sessionOwner(startEntries, session, role);
  }
  catch (error) { die(error.message, 2); }
  const reusing = floor.alive(session);
  if (createOnly && reusing) throw sessionExists(session);
  if (unusedOnly && startEntries.some(e => e.kind === "start" && e.role === role)) throw sessionExists(session);
  const roleProfile = startRoleProfile({home:ledgerHome(),role,profile:flags.profile,previous:reusing?lastStartFor(session,readEntries()):null,reusing});
  // 자유 세션(solo)의 경계는 세션을 만들기 전에 모두 거절로 끝낸다(종료 2). 관계표는 읽기만 하고 고치지 않는다(solo-guard.mjs).
  if (roleProfile === SOLO_PROFILE && flags.parent !== undefined) die(soloParentMessage, 2);
  if (roleProfile === SOLO_PROFILE && !reusing && !(typeof flags.cmd === "string" && flags.cmd.trim())) die(soloCmdMessage, 2);
  if (!reusing) {
    let refused = soloNameReuseRefusal({ role, entries: startEntries, profile: roleProfile });
    if (!refused && roleProfile === SOLO_PROFILE) {
      // 이름 검사 6번(일이 이미 배정된 이름)만 카드 요약·업무 목록을 한 번씩 읽는다. solo를 새로 띄울 때만이다.
      try {
        refused = soloNameRefusal({ role, entries: startEntries, hierarchy: readActiveHierarchyStrict(startEntries),
          cards: new CardStore(ledgerHome()).listSummaries(), works: new WorkStore(ledgerHome()).listLatest() });
      } catch (error) { die(`자유 세션(solo) 이름을 확인하지 못했다(${error.message}) — 관계표·카드·업무를 읽을 수 있을 때 다시 시작하라`, 2); }
    }
    if (refused) die(refused, 2);
  }
  const hiddenPolicy = inspectHiddenStartPolicy({ floorName: floor.name, hidden: Boolean(flags.hidden), roleProfile, reusing });
  if (!hiddenPolicy.ok) die(hiddenPolicy.message, 2);
  // --as 실행기:모델[:강도]: 설정값 대신 등록된 모델 하나를 골라 띄운다(start-as.mjs, 2026-12-03 [kyle]). 거절은 모두 세션을 만들기 전이다(종료 2).
  // 프리셋에서 읽을 값이 없는 길이라 프리셋·번호·명령을 고르는 다른 옵션과는 함께 쓰지 않는다. 검수자는 --for와 함께여야 한다:
  // 직접 지정 검수자는 발령 검사가 프리셋과 대조하지 않으므로, 작업자와 같은 계열인지는 띄울 때 --for가 막는 것이 유일한 자리다.
  // --resume <대화ID>: 직전에 같은 값의 --as로 뜬 역할을 그 대화로 다시 연다(resumeAs). 검수 대상은 직전 시작 기록에서 이으므로 --for를 받지 않는다.
  if (flags.resume !== undefined) {
    if (flags.as === undefined) die("--resume은 --as와 함께 쓴다 — 꺼진 역할을 같은 대화로 열려면 kadan wake <역할>을 쓴다", 2);
    if (typeof flags.resume !== "string" || !flags.resume.trim()) die("--resume에는 대화 ID 하나가 필요하다(빈 값·값 없음·두 번 적기는 받지 않는다)", 2);
    if (flags.for !== undefined) die("--resume은 --for와 함께 쓸 수 없다 — 검수 대상은 직전 시작 기록에서 잇는다", 2);
  }
  let asChoice = null;
  if (flags.as !== undefined) {
    for (const [name, given] of [["--cmd와", flags.cmd], ["--fallback과", flags.fallback], ["--preset과", flags.preset], ["--work와", flags.work]]) {
      if (given !== undefined) die(`--as는 ${name} 함께 쓸 수 없다`, 2);
    }
    if (flags.difficulty === "hard") die("--as는 --difficulty hard와 함께 쓸 수 없다 — 어려운 일 작업자 자리는 프리셋 값으로 띄운다", 2);
    // 프로필은 명령줄에 직접 적어야 한다: 역할 설정에 등록된 프로필로 조용히 정해지지 않게 한다
    // (kadan super --as·kadan conductor --as는 프로필을 넘긴다).
    if (typeof flags.profile !== "string" || !flags.profile.trim()) die("--as는 --profile <worker|reviewer|conductor|super>와 함께 쓴다(명령줄에 직접 적는다)", 2);
    if (!Object.hasOwn(PROFILE_ROLES, roleProfile ?? "")) die(AS_PROFILES_MESSAGE, 2);
    if (reusing) die("--as는 역할을 새로 띄울 때만 쓴다 — 살아 있는 세션은 바꾸지 않는다", 2);
    try { asChoice = parseAsSpec(flags.as); } catch (error) { die(error.message, 2); }
    if (process.env.KADAN_ROLE && !(typeof flags.reason === "string" && flags.reason.trim()))
      die("역할 세션이 --as를 쓰려면 --reason <이유>가 필요하다(사람이 직접 칠 때는 생략할 수 있다)", 2);
    if (roleProfile === "reviewer" && flags.for === undefined && flags.resume === undefined)
      die("검수자는 --for <작업자>와 함께 --as를 쓴다 — 작업자와 같은 계열인지 띄울 때 확인한다(예: --for <작업자> --as 실행기:모델[:강도])", 2);
  }
  // --difficulty hard: 어려운 일 작업자 자리(worker-hard)로 새 작업자를 띄운다. normal은 옵션이 없는 것과 같다.
  if (flags.difficulty !== undefined && !["normal", "hard"].includes(flags.difficulty))
    die("--difficulty에는 normal 또는 hard가 필요하다", 2);
  const hard = flags.difficulty === "hard";
  if (hard) {
    if (reusing) die("--difficulty hard는 작업자를 새로 띄울 때만 쓴다 — 살아 있는 세션은 바꾸지 않는다", 2);
    if (roleProfile !== "worker") die("--difficulty hard는 --profile worker에서만 쓴다", 2);
    if (flags.cmd !== undefined || flags.for !== undefined)
      die("--difficulty hard는 --cmd·--for와 함께 쓸 수 없다", 2);
  }
  // --preset / --work: 업무별 프리셋 지정. 세션 생성 전에 충돌·빈 값·존재 여부를 거절한다(종료 2).
  const hasPresetFlag = flags.preset !== undefined;
  const hasWorkFlag = flags.work !== undefined;
  if (hasPresetFlag && hasWorkFlag) die("--preset과 --work는 함께 쓸 수 없다", 2);
  let explicitPreset = null, presetSource = null, presetWorkKey = null;
  if (hasPresetFlag || hasWorkFlag) {
    const flagName = hasPresetFlag ? "--preset" : "--work";
    if (reusing) die(`${flagName}는 역할을 새로 띄울 때만 쓴다 — 살아 있는 세션은 바꾸지 않는다`, 2);
    if (flags.cmd !== undefined) die(`${flagName}는 --cmd와 함께 쓸 수 없다`, 2);
    if (!Object.hasOwn(PROFILE_ROLES, roleProfile ?? ""))
      die(`${flagName}는 --profile worker|reviewer|conductor|super에서만 쓴다`, 2);
    if (hasPresetFlag) {
      if (typeof flags.preset !== "string" || !flags.preset.trim()) die("--preset에는 프리셋 이름이 필요하다", 2);
      explicitPreset = flags.preset.trim();
      presetSource = "preset";
    } else {
      if (typeof flags.work !== "string" || !flags.work.trim()) die("--work에는 업무 주소(저장소/업무ID)가 필요하다", 2);
      let work;
      try { work = new WorkStore(ledgerHome()).get(flags.work.trim()); }
      catch (error) { die(`업무를 찾을 수 없다(${flags.work.trim()}): ${error.message}`, 2); }
      if (work.preset) {
        explicitPreset = work.preset;
        presetSource = "work";
        presetWorkKey = work.key;
      }
    }
    if (explicitPreset) {
      let settings;
      try { settings = readSettings(ledgerHome()); } catch (error) { die(error.message, 2); }
      if (!settings) die("실행 모델 설정이 없다 — kadan runners init 먼저", 2);
      if (!Object.hasOwn(settings.presets, explicitPreset)) die(`없는 프리셋: ${explicitPreset}`, 2);
      // 기계 공통 자리(machine 칸이 있는 파일의 슈퍼감독)는 프리셋을 보지 않는다. 지금 그렇게 띄우는 명령이 깨지지 않게 옵션은 받되
      // 값은 기계 공통에서 읽고 한 줄 알린다. 프리셋 출처 칸(presetSource·presetWorkKey)도 적지 않는다.
      if (slotHome(settings, PROFILE_ROLES[roleProfile], explicitPreset).scope === "machine") {
        console.error(`슈퍼감독 자리는 기계 공통이라 프리셋을 보지 않는다 — ${flagName}(${explicitPreset})는 받되 값은 기계 공통에서 읽는다`);
        explicitPreset = null; presetSource = null; presetWorkKey = null;
      }
    }
  }
  let reviewSelection = null, asLaunch = null;
  if (flags.for !== undefined) {
    if (typeof flags.for !== "string" || !flags.for.trim()) die("--for에는 작업자 역할이 필요하다", 2);
    if (roleProfile !== "reviewer") die("--for는 --profile reviewer에서만 쓴다", 2);
    if (flags.cmd !== undefined || flags.fallback !== undefined)
      die("--for는 --cmd·--fallback과 함께 쓸 수 없다", 2);
    if (reusing) die("--for는 검수자를 새로 띄울 때만 쓴다 — 살아 있는 검수자는 바꾸지 않는다", 2);
    const workerSession = sessionName(flags.for);
    if (!floor.alive(workerSession)) die(`작업자가 살아 있지 않다: ${flags.for}`, 2);
    try {
      const pickSettings = readSettings(ledgerHome());
      const picking = {settings: pickSettings, workerRole: flags.for, workerSession, currentPid: floor.pid(workerSession)};
      // --as와 함께면 프리셋의 검수자 후보를 훑지 않고 지정한 값 하나만 본다(프리셋에 검수자 값이 없어도 된다).
      if (asChoice) asLaunch = reviewerLaunchAs({...picking, entries: readEntries(), choice: asChoice});
      // --as가 없으면 검수자 1은 프리셋 후보, 둘째 이상(<판>-검수자-2…)은 추가 검수자 목록에서 고른다(extra-reviewer-picks.mjs).
      else reviewSelection = pickReviewerLaunch({...picking, home: ledgerHome(), role, floor, preset: explicitPreset, readEntries, seen: startEntries.length});
    } catch (error) { die(error.message, 2); }
  }
  // --as: 고른 값을 검사하고 명령을 만든다. 그 자리의 설정 명령이 있으면 기록에 함께 남긴다(무엇 대신 띄웠는지).
  let asSettingsCmd = null;
  if (asChoice) {
    try {
      const settings = readSettings(ledgerHome());
      asLaunch ??= launchAs(settings, roleProfile, asChoice);
      if (flags.resume !== undefined) {
        const resumed = resumeAs({settings, entries: startEntries, session, profile: roleProfile, choice: asChoice, conversation: flags.resume.trim()});
        asLaunch = {...asLaunch, resumedCells: resumed.cells,
          cmd: withStopHook(withInlineScreen(resumed.cmd), ledgerHome(), message => console.error(message), { roleProfile })};
      }
      // --resume은 직전 시작 기록의 칸만 잇는다. 지금 활성 프리셋의 명령을 섞지 않는다.
      if (flags.resume === undefined) {
        try { asSettingsCmd = launchFor(settings, roleProfile, asLaunch.settingsPreset ?? undefined)?.cmd ?? null; } catch { /* 설정 명령은 참고 칸이다 */ }
      }
    } catch (error) { die(error.message, 2); }
  }
  // 실행 모델 설정이 있으면 --cmd 없이도 역할 기본 명령을 채운다. 다른 명령은 이유를 남긴다(2026-09-23 [kyle] 승인 1단계).
  // --as로 띄울 때는 설정값을 고르지 않는다(비교 모드의 돌려 고르기도 타지 않는다 — --cmd와 같은 자리다).
  let launch = null, hardLaunch = null, launchSettings = null;
  if (!reusing && !asChoice && Object.hasOwn(PROFILE_ROLES, roleProfile ?? "")) {
    try {
      const settings = launchSettings = readSettings(ledgerHome());
      const targetPreset = explicitPreset ?? settings?.activePreset;
      if (hard) {
        hardLaunch = launchForHard(settings, targetPreset);
      }
      launch = reviewSelection ?? hardLaunch ?? (!explicitPreset && roleProfile === 'worker' && flags.cmd === undefined
        && flags.fallback === undefined ? pickCompareLaunch(ledgerHome(), role, {
          // 막은 모델이면 비교 예약을 남기기 전에 거절한다.
          refusal: (current, picked) => blockedLaunchMessage(current, picked, hard),
        })
          : launchFor(settings, roleProfile, targetPreset));
    }
    catch (error) { die(error.message, 2); }
    if (explicitPreset && !launch && flags.fallback === undefined) {
      die(`프리셋 ${explicitPreset}에 ${roleProfile} 역할 값이 없다`, 2);
    }
  }
  // --cmd가 왔는데 쓸 값 하나가 아니면(빈 변수·값 빠짐·두 번 적음) 설정값으로 조용히 내려가지 않는다. --cmd가 없는 것은 정상 사용법이다.
  if (flags.cmd !== undefined && !(typeof flags.cmd === "string" && flags.cmd.trim()))
    die("--cmd에는 실행 명령 하나가 필요하다(빈 값·값 없음·두 번 적기는 받지 않는다)", 2);
  // 사람이 직접 준 --cmd(adopt·handover 포함)도 대화형 codex면 인라인 화면 플래그를 붙인다. 설정값과의 비교도 같은 꼴로 한다.
  if (typeof flags.cmd === "string" && flags.cmd.trim()) flags.cmd = withStopHook(withInlineScreen(flags.cmd.trim()), ledgerHome(), message => console.error(message), { roleProfile });
  if (launch && typeof flags.cmd === "string" && flags.cmd.trim() && flags.cmd.trim() !== launch.cmd) {
    if (typeof flags.reason !== "string" || !flags.reason.trim())
      die(`실행 모델 설정과 다른 명령이다 — --reason <이유>를 함께 줘라. 설정값: ${describeCommand(launch.cmd)}`, 2);
  }
  // 폴백은 사람이나 감독이 번호로 고른다. 자동 전환은 없다(2026-09-23 [kyle] 승인 3단계).
  let fallback = null;
  if (flags.fallback !== undefined) {
    if (typeof flags.fallback !== "string" || !/^[1-9][0-9]*$/.test(flags.fallback)) die("--fallback에는 1부터 시작하는 번호가 필요하다", 2);
    if (typeof flags.reason !== "string" || !flags.reason.trim()) die("폴백 발령에는 --reason <이유>가 필요하다", 2);
    if (typeof flags.cmd === "string" || flags.cmd === true) die("--fallback과 --cmd는 함께 쓸 수 없다", 2);
    if (reusing) die(`이미 살아 있음: ${session} — 폴백은 새로 띄울 때만 쓴다`, 2);
    if (!Object.hasOwn(PROFILE_ROLES, roleProfile ?? "")) die("폴백 발령에는 --profile worker|reviewer|conductor|super가 필요하다", 2);
    // 어려운 일 작업자는 그 자리의 대체 후보 목록만 읽는다. 작업자 목록으로 내려가지 않는다.
    try {
      launchSettings = readSettings(ledgerHome());
      fallback = launchForFallback(launchSettings, hard ? HARD_ROLE : roleProfile, flags.fallback, explicitPreset ?? undefined);
    } catch (error) { die(error.message, 2); }
    flags.cmd = fallback.cmd;
  }
  const useSettings = !fallback && launch && !(typeof flags.cmd === "string" && flags.cmd.trim());
  const refusedMessage = fallback || useSettings
    ? blockedLaunchMessage(launchSettings, fallback ?? launch, hard) ?? emptyEffortMessage(launchSettings, fallback ?? launch) : null;
  if (refusedMessage) die(refusedMessage, 2);
  if (useSettings) flags.cmd = launch.cmd;
  if (asLaunch) flags.cmd = asLaunch.cmd;
  const launchRecord = fallback
    ? {
      launchSource:"fallback", fallbackIndex:fallback.fallbackIndex, fallbackReason:flags.reason.trim(),
      settingsRevision:fallback.revision, ...settingsCells(fallback), ...(launch ? {settingsCmd:launch.cmd} : {})
    }
    : !launch ? {} : useSettings || flags.cmd.trim() === launch.cmd
    ? {launchSource:"settings", settingsRevision:launch.revision, ...settingsCells(launch)}
    : {launchSource:"override", overrideReason:flags.reason.trim(), settingsRevision:launch.revision, settingsCmd:launch.cmd};
  // --as 기록: launchSource는 새 값을 만들지 않고 override를 쓰고, overrideKind로 --cmd와 가른다. runnerChoice가 남아 보고서 귀속이 된다.
  if (asLaunch) {
    Object.assign(launchRecord, {
      launchSource: "override", overrideKind: AS_KIND,
      runnerChoice: {runner: asLaunch.runner, model: asLaunch.model, ...(asLaunch.effort ? {effort: asLaunch.effort} : {})},
      settingsRevision: asLaunch.revision,
      ...(asSettingsCmd ? {settingsCmd: asSettingsCmd} : {}),
      ...(typeof flags.reason === "string" && flags.reason.trim() ? {overrideReason: flags.reason.trim()} : {}),
      // 검수자(--for --as): 검수 대상과, 작업자가 고정 프리셋·비교 프리셋으로 떴으면 그 프리셋 출처 칸.
      ...(asLaunch.reviewFor ? {reviewFor: asLaunch.reviewFor} : {}),
      ...(asLaunch.presetSource ? {presetSource: asLaunch.presetSource} : {}),
      ...(asLaunch.settingsPreset ? {settingsPreset: asLaunch.settingsPreset} : {}),
      ...(asLaunch.presetWorkKey ? {presetWorkKey: asLaunch.presetWorkKey} : {}),
      ...asLaunch.resumedCells, // --resume: 직전 시작 기록의 칸(처음 고른 이유·검수 대상 포함)을 잇는다
    });
    if (asLaunch.reviewFor) console.error(`검수자 선택: ${asLaunch.model} — ${asLaunch.reviewFor.reason}`);
  }
  // 서버 통째 손실 복원이 부른 start(환경 값 KADAN_SERVER_RESTORE_*): 직전 세대가 --as(직접 지정)였으면 그 값을 지금 설정으로 다시 검사하고
  // (막혔으면 세션을 만들기 전에 거절) 직접 지정 칸을 잇는다. 복원 명령의 실행기·모델이 직접 지정 값과 같을 때만이다(start-as.mjs).
  if (!reusing && serverRestoreStartFields(process.env, {cmd: flags.cmd}).serverRestoreId) {
    const previous = startEntries?.findLast(entry => entry?.kind === "start" && entry.session === session && typeof entry.cmd === "string" && entry.cmd.trim());
    if (isAsStart(previous)) {
      let settings = null;
      try { settings = readSettings(ledgerHome()); } catch { /* 못 읽으면 아래에서 거절한다 */ }
      try {
        assertAsRelaunchAllowed(settings, previous, () => settingsFallbackHint(settings, previous,
          `막힌 모델로는 복원하지 않는다. kadan start ${role} --profile ${roleProfile ?? "<프로필>"}로 설정값으로 새로 띄우세요`));
      }
      catch (error) {
        // 부모(복원 실행부)가 이 거절을 "모델 막힘"으로 분류할 수 있게 기계가 읽는 한 줄을 먼저 낸다(start-as.mjs).
        console.error(asRestoreRefusalLine(error.message));
        die(error.message, 2);
      }
      const cells = asCarryCells(previous, flags.cmd);
      if (Object.keys(cells).length) {
        delete launchRecord.settingsPreset;
        delete launchRecord.settingsScope;
        Object.assign(launchRecord, cells);
      }
    }
  }
  if (reviewSelection) {
    launchRecord.reviewFor = reviewSelection.reviewFor;
    launchRecord.launchSource = 'review-for';
    if (reviewSelection.extraReviewerIndex) launchRecord.extraReviewerIndex = reviewSelection.extraReviewerIndex;
    if (reviewSelection.fallbackIndex) {
      launchRecord.fallbackIndex = reviewSelection.fallbackIndex;
      launchRecord.fallbackReason = reviewSelection.reviewFor.reason;
    }
    console.error(`검수자 선택: ${reviewSelection.model} — ${reviewSelection.reviewFor.reason}`);
  }
  const effectivePresetSource = presetSource ?? reviewSelection?.presetSource ?? null;
  const effectivePresetWorkKey = presetWorkKey ?? (presetSource ? null : reviewSelection?.presetWorkKey ?? null);
  if (effectivePresetSource && (fallback || useSettings)) {
    launchRecord.presetSource = effectivePresetSource;
    if (effectivePresetWorkKey) launchRecord.presetWorkKey = effectivePresetWorkKey;
  }
  if (hard && (fallback || (useSettings && hardLaunch))) launchRecord.difficulty = "hard";
  // 인계가 띄운 후임이면 선임의 난이도를 잇는다. 모델이나 난이도를 따로 고른 시작에는 잇지 않는다.
  const inherited = !reusing && !asChoice && !fallback && flags.difficulty === undefined && roleProfile === "worker"
    && handoverId && rawCmd ? successorDifficulty(ledgerHome(), handoverId, role, rawCmd) : null;
  if (inherited) launchRecord.difficulty = inherited;
  if (useSettings && launch.compareMode) {
    launchRecord.compareMode = true;
    launchRecord.pickId = launch.pickId;
  }
  const selected = fallback ?? (useSettings ? launch : null);
  if (selected) launchRecord.runnerChoice = {
    runner: selected.runner, model: selected.model, ...(selected.effort ? {effort: selected.effort} : {}),
  };
  // 프로필을 단 새 pane은 실행 명령 없이 만들 수 없다 — 빈 셸에 카드 지시가 붙는 사고 차단.
  const cmdPolicy = inspectStartCmdPolicy({ roleProfile, cmd: flags.cmd, reusing });
  if (!cmdPolicy.ok) die(cmdPolicy.message, 2);
  // 거절될 시작에 "띄운다"고 먼저 말하지 않게 거절 검사가 끝난 여기서 알린다. --fallback은 빈 자리면 위에서 거절된다.
  if (hard && !hardLaunch && !fallback) console.error("어려운 일 작업자 자리가 비어 있어 보통 작업자로 띄운다");
  // 새 세션을 만들 때만 이름을 본다. 과거에 쓴 이름이면 이전 세대 우편을 넘겨받지 않았다고 알리고,
  // 처음 쓰는 이름이면 이름 규칙을 안내한다. 둘 다 거절하지 않는다(mail-generation.mjs·role-name.mjs).
  let nameCheck = null;
  // 잠든 이름으로 새로 시작하면 막지 않고 알린다: 새 start가 잠재움을 끝내므로 옛 대화로는 kadan wake로 깨울 수 없게 된다.
  // 잠재울 때 보류로 돌린 업무는 풀지 않는다(풀기는 깨울 때만 한다).
  if (!reusing) {
    const asleep = sleepStop(startEntries, session);
    if (asleep) {
      const held = (Array.isArray(asleep.sleepHeldWorks) ? asleep.sleepHeldWorks : []).map(item => item?.key).filter(Boolean);
      console.error(`${role}는 잠든 역할이다 — 새 대화로 시작하면 옛 대화로 깨울 수 없다. 깨우려면 kadan wake ${role}` +
        (held.length ? ` · 잠재울 때 보류한 업무는 풀리지 않는다: ${held.join(", ")}` : ""));
    }
  }
  if (!reusing) {
    let previous = null, previousUnread = null;
    try {
      const entries = startEntries;
      previous = entries.findLast(e => e.kind === "start" && (e.role ?? e.session?.replace(/^kadan-/, "")) === role) ?? null;
      if (previous) previousUnread = unreadForRole(mailboxLetters(entries), role);
    } catch { /* 원장을 못 읽으면 판단하지 않는다 */ }
    if (previous) {
      // 같은 대화를 resume으로 다시 열거나 --inherit-mail이면 바로 앞 세대를 이어간다. new·fork는 새 대화라 끊는다.
      // 다른 대화 번호·다른 실행기로 재개하면 이어감이 아니다(우편 세대 판정과 같은 답: mail-generation.mjs).
      const resumed = resumesSameConversation(startEntries, role, flags.cmd);
      const inherited = flags["inherit-mail"] === true || resumed;
      const kept = inherited ? unreadForRole(mailboxLetters(readEntries()), role, { current: true }) : null;
      nameCheck = { nameReuse: { previousStartAt: previous.t ?? null, previousUnread: inherited ? kept : previousUnread, inherited } };
      console.error(`이름 재사용: '${role}'은 ${previous.t ?? "예전"}에 쓴 이름이다. ${inherited
        ? `이전 세대 ${kept ?? "?"}건 이어감(${resumed ? "같은 대화 resume" : "--inherit-mail, 바로 앞 세대만"}).`
        : `이전 세대 미확인 ${previousUnread ?? "?"}건은 넘겨받지 않았다(원장에는 그대로 있고 inbox --previous-generations로 본다). 바로 앞 세대를 이어받으려면 --inherit-mail.`}`);
    } else {
      // 이름 규칙 안내의 예시(…-감독·…-작업자)는 자유 세션(solo)이 쓸 수 없는 이름이라 solo에는 내지 않는다.
      const warning = roleProfile === SOLO_PROFILE ? null : roleNameWarning({ role, profile: roleProfile, cwd: process.cwd() });
      if (warning) { nameCheck = { nameWarning: warning }; console.error(warning); }
    }
  }
  let evidence;
  let startedCmd;
  if (reusing) {
    console.log(`이미 살아 있음: ${session}`);
    const existingPid = floor.pid(session);
    evidence =
      floor.name === "herdr" ? { ...lastStartFor(session, readEntries()), panePid: existingPid }
      : { panePid: existingPid };
  } else {
    try {
      startedCmd = flags.cmd || undefined;
      evidence = floor.create({
        session,
        role,
        cwd: process.cwd(),
        cmd: startedCmd,
        ...(roleProfile ? { roleProfile } : {}),
      });
    } catch (error) {
      if (createOnly && isDuplicateSessionFailure(error)) throw sessionExists(session);
      die(error.message);
    }
  }

  const pid = evidence.panePid;
  // 살아 있는 세션을 다시 연 기록에는 그 세대를 띄운 start의 지문을 적는다(없으면 적지 않는다). 위에서 읽은 원장을 쓴다.
  const reuseOf = reusing ? reuseOfFor(startEntries, session, pid) : null;
  let method = floor.name === "herdr" ? "manual" : "hidden";
  let rottieTerminalId;
  let orcaTerminalHandle;
  let reused;
  let rottieConnection = {};
  // 풀스크린(alternate screen)으로 떴는지 한 번 읽어 적는다. 1이면 DONE 마커·마지막 줄 보존이 약해진다.
  // 창(로티 탭)을 열기 전에 읽는다: 로티는 탭을 만들자마자 kadan tree를 부르므로, 최대 2초 기다림이 탭과 시작 기록·
  // 관계표 등록 사이에 끼면 그동안 새 역할이 원장·관계표에 없어 세션바에 늦게 붙는다(2026-12-11 세션바 지연).
  // 10배 데이터: 이 기다림은 tmux 한 칸 읽기 반복이라 원장·관계표 크기와 무관하다(시간·메모리 그대로).
  let alternateOn = !reusing && floor.name === "tmux" && startedCmd ? readAlternateOn(session) : null;
  const alternateWarning = () => console.error(`경고: ${session}이 풀스크린(alternate screen)으로 떴다`
    + " — 스크롤백·출력 기록이 약하다. 실행 명령의 화면 옵션을 확인하라.");
  if (!flags.hidden && floor.name === "tmux") {
    if (process.platform === "darwin") {
      const window = openStartedWindow(session, process.platform, {
        choice: windowChoice,
        role,
        panePid: pid,
      });
      if (window && typeof window === "object") {
        method = window.method;
        rottieTerminalId = window.rottieTerminalId;
        orcaTerminalHandle = window.orcaTerminalHandle;
        reused = window.reused;
        const { rottieBundleId, rottieConnect, rottieConnectError } = window;
        rottieConnection = { rottieBundleId, rottieConnect, rottieConnectError };
      } else {
        method = "manual";
      }
    } else {
      method = "manual";
    }
  }
  // 창(탭)이 붙은 뒤에야 풀스크린으로 바꾸는 실행기가 있다. 창을 실제로 열었으면 기다림 없이 한 번만 더 읽는다
  // (2026-12-11 검수 d2789567-1: 탭 연결 뒤 전환하면 실제 1인데 0으로 적혔다). 경고는 기록 직전에 한 번만 낸다.
  const windowOpened = method !== "manual" && method !== "hidden";
  if (!reusing && floor.name === "tmux" && startedCmd && windowOpened && alternateOn !== 1 && altCheckMs() > 0
    && readAlternateOnce(session) === "1") alternateOn = 1;
  if (alternateOn === 1) alternateWarning();

  try {
    appendLedger({ ...buildStartLedgerEntry({
      floorName: floor.name,
      role,
      session,
      evidence,
      window: method,
      rottieTerminalId,
      orcaTerminalHandle,
      reused,
      cmd: startedCmd,
      cwd: process.cwd(),
    }), ...(reuseOf ? { reuseOf } : {}), ...(alternateOn === null ? {} : { alternateOn }), ...rottieConnection, ...(roleProfile?{roleProfile}: {}), ...(nameCheck?.nameReuse && flags["inherit-mail"] === true ? { inheritMail: true, inheritedUnread: nameCheck.nameReuse.previousUnread } : {}), ...launchRecord, ...(flags.startExtra && typeof flags.startExtra === "object" ? flags.startExtra : {}), ...(preflight.switched ? { rottieBinSwitched: preflight.switched } : {}) });
  } catch (error) {
    // 시작 기록이 없는 세션은 다음 start에서 재사용으로 읽혀 막히고 감시에도 잡히지 않는다(2026-10-08).
    // 방금 만든 세션만 닫는다. 재사용한 세션은 남의 세대라 건드리지 않는다.
    if (reusing) throw error;
    die(`시작 기록 실패 — ${closeUnrecordedStart({ floor, session, evidence })}: ${error.message}`);
  }
  // 시작 기록이 원장에 남았으니 추가 검수자 예약은 더 필요 없다(실패로 끝나면 프로세스 종료 때 지운다).
  releaseExtraReviewerPicks();
  console.log(
    `시작됨: ${session} (pane PID ${pid ?? "?"}, 창: ${method}${
      method === "manual" ? ` — 직접: ${floor.attach(session)}` : ""
    })`
  );
  // 감시 알림이 갈 곳을 사람이 따로 적지 않아도 되게 한다. 실패는 알리기만 하고 시작을 막지 않는다.
  // --parent가 있으면 만든 역할 대신 그 상위로 적는다(대화 옮기기: 비서가 대신 실행해도 상위는 사용자).
  // --profile super는 --parent가 없으면 만든 쪽이 아니라 @user가 상위다(슈퍼감독은 사용자 직속 동료, 2026-10-14).
  const explicitParent = typeof flags.parent === "string" ? flags.parent : roleProfile === "super" ? "@user" : null;
  const creator = resolveLedgerBy({ env: process.env });
  // 자유 세션(solo)은 관계표에 올리지 않는다(역할 세션 안에서 띄워도, 살아 있는 solo에 다시 붙어도).
  const registration = roleProfile === SOLO_PROFILE ? { registered: false, reason: SOLO_UNREGISTERED }
    : explicitParent !== null ? registerRoleManually({ role, parent: explicitParent, home: ledgerHome() }) : registerStartedRole({
    role,
    cmd: startedCmd,
    creator,
    home: ledgerHome(),
  });
  // 같은 이름을 새 대화가 다시 쓰는 start(세대 경계: 이어가기가 아닌 이름 재사용)면 옛 상위 줄을 물려받지 않는다.
  // 이미 표에 있는 이름이거나 만든 쪽을 몰라 등록이 건너뛴 경우만 다룬다(A2, 2026-10-14).
  if (nameCheck?.nameReuse && !nameCheck.nameReuse.inherited && !isKadanToolCommand(startedCmd)
    && ["이미 등록됨", "만든 사람의 역할을 모름"].includes(registration.reason)) {
    const known = creator && creator !== "사람" && creator !== "watch" && creator !== role;
    const moved = reparentStartedRole({
      role,
      parent: explicitParent ?? (known ? creator : null),
      home: ledgerHome(),
      isAlive: child => floor.alive(sessionName(child)),
    });
    if (moved.changed) {
      console.error(`관계표 상위 변경: ${role}: ${moved.from} → ${moved.to} (같은 이름을 새 대화가 다시 써서 옛 상위 줄을 물려받지 않는다)`);
    } else if (moved.reason === "만든 쪽을 모름") {
      console.error(`관계표 상위 ${moved.from}를 그대로 둔다 — 만든 쪽을 몰라 바꾸지 않았다. 바꾸려면 --parent를 주고 다시 시작한다.`);
    } else if (!moved.same && moved.reason && moved.reason !== "관계표에 없음") {
      console.error(`관계표 상위를 바꾸지 못했다(${moved.reason}) — 옛 상위 ${moved.from ?? "?"}가 남아 있다`);
    }
    if (moved.children > 0 && (moved.changed || moved.reason === "만든 쪽을 모름")) {
      console.error(`옛 하위 ${moved.children}개(살아 있는 것 ${moved.aliveChildren}개)가 이 이름을 상위로 가리킨다. 끝난 역할은 \`kadan hierarchy prune\`.`);
    }
  }
  if (registration.registered) {
    console.log(`감시 등록: ${role} → ${registration.parent}`);
  } else if (registration.hierarchyPath && registration.reason !== "이미 등록됨") {
    // 관계표를 찾았는데도 못 적은 경우만 알린다. 관계표가 없는 환경은 정상이다.
    console.error(`감시 등록 안 됨(${registration.reason}) — 알림 수신자를 직접 확인하라`);
  }
  // 이번 start가 새로 만든 tmux claude·agy 세션의 폴더 신뢰 창만, 조건이 모두 맞을 때 통과한다(조건·한계: docs/architecture.md).
  // 재사용·restart·reopen(이 함수를 거치지 않음)·이어 연 대화·herdr·codex·omo는 지금처럼 멈춘다. 결과는 start 기록 뒤에 별도 trust 사건으로 남긴다.
  const trustHarness = startedCmd ? normalizeAiCommand(startedCmd)?.harness : null;
  if (!reusing && floor.name === "tmux" && (trustHarness === "claude" || trustHarness === "agy")
    && startConversationCertainty(startedCmd) === "new" && pid != null) {
    const trust = autoAcceptTrust({
      harness: trustHarness, workdir: process.cwd(), home: ledgerHome(),
      read: () => readTrustScreen(session),
      key: name => sendTmuxTrustKey(session, name, { expectedPid: pid }),
      paneLive: () => {
        const state = tmux(["display-message", "-p", "-t", `=${session}:`, "#{pane_pid}|#{pane_dead}"]);
        return state.status === 0 && state.stdout.trim() === `${pid}|0`;
      },
      tries: Number(process.env.KADAN_TRUST_TRIES) || undefined, intervalMs: Number(process.env.KADAN_TRUST_INTERVAL_MS) || undefined,
    });
    if (trust) {
      try {
        appendLedger({ kind: "trust", role, session, by: resolveLedgerBy({ env: process.env }), cwd: process.cwd(),
          result: trust.result, reason: trust.reason, keys: trust.keys, ...(trust.path ? { screenPath: trust.path } : {}) });
      } catch (error) { console.error(`폴더 신뢰 기록 실패: ${error.message}`); }
      console.log(trust.result === "accepted" ? `폴더 신뢰 확인 후 통과: ${session} (${trust.path})`
        : `폴더 신뢰 창 자동 통과 안 함(${trust.result}: ${trust.reason}) — 창에서 경로를 확인하고 직접 고른다`);
    }
  }
  // 새로 만든 AI 세션이면 프로필 지침이 붙은 첫 안내를 한 번 보낸다. 못 보내도 start는 성공이다(start-brief.mjs).
  // 이번 start가 만든 세대(PID·로티 터미널)를 대기 전에 고정하고, 보내기 직전 현재 세대와 비교한다.
  const env = process.env;
  const pinnedPid = pid == null ? null : String(pid), pinnedTerminal = rottieTerminalId ?? evidence.rottieTerminalId ?? null;
  briefStartedRole({
    role, session, roleProfile, reusing, cmd: startedCmd, noPrompt: flags["no-prompt"] === true, floor,
    ...(lateAutopilotFor({ role, roleProfile, read: () => readEntries() }) ?? {}),
    tries: Number(env.KADAN_START_BRIEF_TRIES) || undefined, intervalMs: Number(env.KADAN_START_BRIEF_INTERVAL_MS) || undefined,
    // 사람 최근 입력 보류면 보호 시간 뒤 같은 세대에만 제한 재시도한다(start-brief.mjs sendBriefWithHoldRetry).
    ...briefRetryOptions(env),
    isCurrent: sameGenerationCheck({ floor, session, pinnedPid, pinnedTerminal, lastStart: latestStartOf }),
    send: ({ role: to, session: target, message, roleProfile: profile }) =>
      guardedSend({ floor, session: target, role: to, message, roleProfile: profile, recordedPid: pinnedPid,
        recordRetries: BRIEF_RECORD_RETRIES }),
  });
  return nameCheck;
}
