// kadan sleep — 역할을 "끄되 같은 대화로 되살릴 수 있게" 재운다(2026-12-03). 깨우기는 kadan wake(= kadan reopen).
// Why: 안 쓰는 슈퍼감독·감독 탭이 쌓인다. `kadan stop`으로 끄면 완전 종료와 구분되지 않고 24시간 뒤 관계표에서 지워진다.
// 재우기는 stop 사건에 sleep: true를 남겨 관계표에 무기한 남기고, 깨울 수 없으면(대화 번호·작업 폴더·이어 열기 설정) 끄지 않는다.
// 여기는 인자·순서·출력·종료 코드만 맡는다. 판정은 ../sleep-check.mjs, 끄기·기록은 ../role-stop.mjs(stopRole의 sleep), 업무 보류는 ../sleep-hold.mjs.
// - 이름을 여러 개 받는다. 처리 순서는 적은 순서가 아니라 관계표의 하위 → 상위다(하위가 먼저 잠들어야 상위가 "살아 있는 하위"에 걸리지 않는다).
//   부르는 역할 자신이 목록에 있으면 맨 마지막이다(끄는 순간 이 명령도 끝난다). 한 역할의 거절·실패가 나머지를 막지 않는다.
// - 판정은 역할마다 자기 차례에, 그때 다시 읽은 원장·세션 목록으로 한다.
// - 종료 코드: 실패가 하나라도 있으면 1(탭 정리 미완료·보류 저장 오류 포함 — 그 역할은 잠들었다), 없고 거절이 있으면 2, 아니면 0.
// - `--json`이면 stdout은 JSON 한 덩어리뿐이고 사람용 줄은 모두 stderr로 간다.
// - Autopilot이 켜진 동안 역할 세션(KADAN_ROLE)의 `--force`는 명령 전체를 거절한다. 가드 표(autopilot-guard.mjs)가 아니라 여기서 낸다:
//   가드는 명령 본체 앞에서 던져 `--json`의 JSON 한 덩어리 약속을 지킬 수 없다.
// 비용: 역할 하나에 원장 읽기 1번(판정) + stopRole의 읽기 2번, 그리고 sleep-check.mjs·sleep-hold.mjs에 적은 읽기. 원장이 10배면 읽기가 10배다.
// - `kadan sleep --list [--json]`은 잠든 역할 목록만 읽는다(아무도 재우지 않고 원장에 쓰지 않는다). 본문은
//   GET /api/dashboard/sleeping과 같은 함수가 만든다. 뜰 때마다 원장을 처음부터 읽으므로 한 번 확인하는 용도다(주기 조회 금지).
import { floor as defaultFloor } from "../floor.mjs";
import { ledgerHome, readLedger } from "../ledger.mjs";
import { assertWritable } from "../storage.mjs";
import { readSettings, runnerChoices } from "../runner-settings.mjs";
import { rebuildResumeCommand, existsWithGlobStrict } from "../runner-table.mjs";
import { CardStore } from "../card-store.mjs";
import { DecisionStore } from "../decisions.mjs";
import { readActiveHierarchyStrict } from "../hierarchy-register.mjs";
import { stopRole } from "../role-stop.mjs";
import { legacySuperName, sessionOf } from "../session-ownership.mjs";
import { createSelfStop, runSelfStopTail } from "../self-stop.mjs";
import { stopConversationFields, lookupDeps, launchStart } from "../role-conversation.mjs";
import { launchIdentityOf } from "../ai-identity.mjs";
import { asCarryCells, isAsStart } from "../start-as.mjs";
import { shellQuote } from "../mail-instructions.mjs";
import { confirmIdleScreen, paneInfo } from "./restart.mjs";
import { handoverInProgress } from "../idle-roles.mjs";
import {
  classifySleepTarget, checkLiveSleep, checkGoneSleep, busyChecks, defaultStatCwd, defaultStored,
} from "../sleep-check.mjs";
import { ownedOpenWorksOf, holdWorksForSleep, revertHolds } from "../sleep-hold.mjs";
import { repoRootOf } from "../today-project-scope.mjs";
import { autopilotState } from "../autopilot.mjs";
import { acquireRecoveryLock, recoveryLockPath } from "../secretary-resume.mjs";
import { createDashboardSleepingReader, sleepTabOf } from "../dashboard-sleeping.mjs";
import { strictSessions } from "../strict-sessions.mjs";
import fs from "node:fs";
import path from "node:path";

export const SLEEP_USAGE =
  "사용법: kadan sleep <역할> [<역할>...] [--force] [--json] · kadan sleep --list [--json]";
const AUTOPILOT_FORCE = "Autopilot이 켜져 있어 역할 세션에서는 kadan sleep --force를 쓸 수 없습니다 — --force를 빼거나 kyle이 직접";
// cli-basics.mjs sessionName과 같은 정규화다. 그 함수는 빈 이름에서 프로세스를 끝내 `--json` 약속을 깨므로 여기서는 값만 구한다.
const canonicalRole = role => String(role).trim()
  .replace(/[^\p{L}\p{N}\p{Extended_Pictographic}_-]+/gu, "-").replace(/^-+|-+$/g, "");

// 대화 번호 조회. stop과 같은 조회에 "번호는 찾았는데 저장 파일이 없어서 못 정했다"만 더 알아낸다(2026-12-03 검수 d18167ed-3).
// stop이 원장에 적는 칸(stopConversationFields의 반환)과 조회 자체는 그대로 두고, 조회가 부르는 저장 확인의 결과만 지켜본다.
export function sleepLookup(input, base = lookupDeps({ paneInfo })) {
  let storedMissing = false;
  const check = base.exists ?? existsWithGlobStrict;
  const exists = pattern => {
    let found;
    // 확인하다 난 오류(권한 없음 등)는 "없음"이 아니다. 번호는 찾은 것으로 두고, 저장 파일 판정은 뒤의 판정(wakeChecks)이
    // 같은 확인을 다시 해 "확인 필요"(wake-check-failed, check: stored)로 알린다(2026-12-04 검수 1f9d86d2-1).
    try { found = check(pattern); } catch { return true; }
    if (!found) storedMissing = true;
    return found;
  };
  const found = stopConversationFields({ ...input, deps: { ...base, exists } });
  return !found.conversation && storedMissing ? { ...found, conversationMissingDetail: "file-missing" } : found;
}

// stop 사건의 repoRoot: 작업 폴더가 속한 git 저장소 꼭대기의 실제 경로(worktree면 주 저장소 쪽).
// git 저장소가 아니면 값이 없다(2026-12-03 검수 dbf44dde-2 — 설계 3절 "못 구하면 칸을 싣지 않는다").
// 계산은 오늘 패널과 같은 함수(repoRootOf)다. 그 함수는 저장소 밖이면 폴더 자신을 돌려주므로 `.git`이 있는지를 먼저 본다.
// 폴더가 없거나 읽을 수 없으면 던진다(부르는 쪽이 칸을 싣지 않는다).
export function gitRepoRootOf(folder) {
  let dir = fs.realpathSync.native(folder);
  if (!fs.statSync(dir).isDirectory()) dir = path.dirname(dir);
  for (; ; dir = path.dirname(dir)) {
    const marker = path.join(dir, ".git"), stat = fs.statSync(marker, { throwIfNoEntry: false });
    // `.git`이 "gitdir: <경로>" 파일인데 그 관리 폴더가 지워졌으면 저장소가 아니다(2026-12-03 재검수 43a1617b-3).
    if (stat?.isFile()) {
      const gitDir = path.resolve(dir, fs.readFileSync(marker, "utf8").replace(/^gitdir:\s*/, "").trim());
      if (!fs.statSync(gitDir, { throwIfNoEntry: false })?.isDirectory()) return undefined;
    }
    if (stat) return repoRootOf(folder);
    if (path.dirname(dir) === dir) return undefined;
  }
}

// 세션은 껐는데 잠재움 줄을 못 썼을 때 사람이 칠 명령: 같은 실행기·모델로 그 대화를 이어 여는 kadan start다.
// 명령을 다시 만들지 못하면(설정 없음 등) 자리 표시로 알린다.
const RECOVER_REASON = "잠재움 기록 실패 복구";
function recoverCommand({ role, start, settings, conversation }) {
  let command = null;
  try {
    const identity = launchIdentityOf(start.cmd);
    if (identity.ok) command = rebuildResumeCommand(settings, identity.harness, start.cmd, conversation);
  } catch { command = null; }
  const profile = start?.roleProfile ? ` --profile ${start.roleProfile}` : "";
  // `--as`로 고른 모델로 뜬 역할은 같은 --as 값으로 되돌린다. --cmd로 열면 직접 고른 표시가 사라져 다음 카드 발령이 막힌다(KDN-TODO-040).
  if (command && isAsStart(start) && Object.keys(asCarryCells(start, command)).length) {
    const { runner, model, effort } = start.runnerChoice;
    const spec = shellQuote([runner, model, ...(effort ? [effort] : [])].join(":"));
    return `kadan start ${role} --as ${spec}${profile} --resume ${conversation} --reason "${RECOVER_REASON}" --no-prompt`;
  }
  const shown = command ? command.replaceAll("'", "'\\''") : `<같은 실행 명령 + 대화 번호 ${conversation}>`;
  // resume 꼬리가 붙은 명령은 실행 모델 설정의 새 시작 명령과 달라, 프리셋이 있는 역할이면 start가 --reason을
  // 요구한다(2026-12-03 재검수 43a1617b-1). 이유를 같이 실어 그대로 치면 열리게 한다.
  return `kadan start ${role} --cmd '${shown}'${profile} --reason "${RECOVER_REASON}" --no-prompt`;
}

export function sleepDeps(home, floor = defaultFloor, { force = false } = {}) {
  return {
    readEntries: () => readLedger(home),
    settings: () => readSettings(home),
    modelChoices: (settings, runner) => runnerChoices(settings, runner),
    lookup: input => sleepLookup(input),
    statCwd: defaultStatCwd,
    stored: defaultStored,
    cardSummaries: () => new CardStore(home).listSummaries(),
    ownedWorks: (role, entries) => ownedOpenWorksOf({ home, role, entries }),
    decisions: () => new DecisionStore(home).readList({ gaps: true }),
    hierarchy: entries => readActiveHierarchyStrict(entries),
    liveSessions: () => floor.list({ strict: true }).filter(item => item.alive !== false).map(item => item.session),
    confirmIdle: (session, screen) => confirmIdleScreen(screen, session, floor),
    handoverOpen: handoverInProgress,
    // 역할별 잠금: kadan reopen·restart와 같은 잠금이다. 기다리지 않는다 — 못 잡으면 in-progress로 거절한다.
    lock: session => acquireRecoveryLock(home, session, { waitMs: 0 }),
    lockPath: session => recoveryLockPath(home, session),
    selfStop: createSelfStop(home, {}, { command: "sleep", extraArgs: force ? ["--force"] : [] }),
    stop: stopRole,
    repoRoot: cwd => gitRepoRootOf(cwd),
    hold: input => holdWorksForSleep({ home, ...input }),
    revert: input => revertHolds({ home, ...input }),
    autopilotOn: entries => autopilotState(entries, Date.now()).on === true,
  };
}

const refused = (role, [first, ...rest], warnings = []) => ({ role, ok: false, result: "refused",
  code: first.code, message: first.message, forceable: first.forceable, details: first.details ?? {},
  also: rest, warnings });
const failed = (role, code, message, details = {}) => ({ role, ok: false, result: "failed", code, message,
  forceable: false, details, also: [], warnings: [] });
// 응답의 tab: 그 역할에 기록된 로티 탭과 정리 결과. 탭 기록이 없던 역할이면 null(잠재움 목록의 leftoverTab과 같은 함수).
const tabOf = sleepTabOf;

// 한 역할. 던지지 않는다(예상 밖 오류는 failed·internal). tail: 자기 세션 잠재우기를 넘겨받은 분리된 프로세스다(판정을 처음부터 다시 한다).
// prior: 같은 명령에서 앞서 거절·실패한 역할 → {code, forceable}. callerRole: 이 명령을 부른 역할(목록에 있을 때만).
export function sleepOne({ home, role, floor, force = false, deps, prior = new Map(), callerRole = null,
  tail = false, beforeStop = null, log = console.log, warn = console.error }) {
  const session = sessionOf(role);
  let release = null;
  try {
    const entries = deps.readEntries();
    const target = classifySleepTarget({ role, session, floor, entries });
    if (target.kind === "refused") return refused(role, [target.refusal]);
    if (target.kind === "asleep") {
      const heldWorks = Array.isArray(target.stop.sleepHeldWorks) ? target.stop.sleepHeldWorks : [];
      return { role, ok: true, result: "already-asleep", sleptAt: target.stop.t ?? null,
        conversation: Boolean(target.stop.conversation), heldWorks, holdSkipped: [], warnings: [],
        windowIncomplete: false, tab: null };
    }
    release = deps.lock(session);
    if (!release) {
      return refused(role, [{ code: "in-progress", forceable: false, details: { retryAfterMs: 2000 },
        message: `이 역할을 지금 다른 요청이 재우거나 깨우거나 이 역할에 글을 보내는 중이다 — 잠시 뒤 다시 시도. 멈춘 잠금이면 확인 뒤 지운다: ${deps.lockPath(session)}` }]);
    }
    // 설정을 못 읽으면 살아 있는 역할은 대화 번호 조회가 unsupported로 걸리고, 꺼진 역할은 "확인 필요"로 걸린다.
    let settings = null, settingsError = null;
    try { settings = deps.settings(); } catch (error) { settingsError = error?.message ?? String(error); }
    const start = launchStart(entries.filter(entry => entry.session === session));
    let repoRoot;
    try { repoRoot = start?.cwd ? deps.repoRoot(start.cwd) : undefined; } catch { repoRoot = undefined; }
    const blocks = refusals => refusals.length > 0 && (!force || refusals.some(item => !item.forceable));

    if (target.kind === "gone") {
      const check = checkGoneSleep({ role, session, entries, last: target.last, settings, settingsError, deps });
      if (blocks(check.refusals)) return refused(role, check.refusals, check.warnings);
      const forced = check.refusals.map(item => item.code);
      const recorded = deps.stop({ role, session, home, floor, log: () => {}, warn, recordGone: true,
        sleep: { record: check.record, repoRoot, forced } });
      // 판정과 기록 사이에 다른 요청이 먼저 잠재움으로 적었다. 시각은 원장에 있다(여기서는 다시 읽지 않는다).
      if (recorded.alreadyAsleep) {
        return { role, ok: true, result: "already-asleep", sleptAt: null, conversation: true, heldWorks: [],
          holdSkipped: [], warnings: [], windowIncomplete: false, tab: null };
      }
      if (!recorded.ok) {
        return failed(role, "record-failed", recorded.message, { sessionStopped: false, heldWorks: [] });
      }
      // 앞 stop에서 옮겨 적은 보류 목록(재웠다가 종료로 바꾼 역할): 깨우면 풀릴 업무다. 이 명령이 새로 보류한 것은 없다.
      const carried = Array.isArray(recorded.entry?.sleepHeldWorks) ? recorded.entry.sleepHeldWorks : [];
      return { role, ok: true, result: "recorded", sleptAt: recorded.entry?.t ?? null, conversation: true,
        heldWorks: carried, holdSkipped: [], warnings: check.warnings, windowIncomplete: false, tab: null };
    }

    let self = tail;
    if (!self) { try { self = Boolean(deps.selfStop?.isSelf(floor.pid(session))); } catch { self = false; } }
    const check = checkLiveSleep({ home, role, session, floor, entries, owner: target.owner, settings, settingsError,
      self, callerRole, prior, deps });
    if (blocks(check.refusals)) return refused(role, check.refusals, check.warnings);
    const forced = check.refusals.map(item => item.code);
    // 끄기 직전 든 일 재판정: 판정(대화 번호 조회 포함)과 끄기 사이에 새 카드가 발령되는 것처럼 든 일이 생겼으면
    // 끄지 않는다. 원장을 다시 읽어 판정과 같은 함수(6번 묶음)를 돌린다. --force는 든 일을 넘기는 것이라 건너뛴다.
    // 남는 틈: 이 재판정이 끝난 뒤 세션을 끄기까지(소유 PID 대조 + tmux 끄기 호출 하나)의 짧은 사이.
    let late = null;
    const recheck = () => {
      if (beforeStop) beforeStop();
      if (force) return;
      const again = busyChecks({ role, session, floor, entries: deps.readEntries(), self, callerRole, prior, deps });
      if (again.refusals.length) { late = again.refusals; throw new Error(again.refusals[0].message); }
    };
    const stopped = deps.stop({ role, session, home, floor, log, warn, beforeStop: recheck,
      selfStop: tail ? null : deps.selfStop,
      sleep: { conversation: check.conversation, forced, repoRoot,
        hold: () => deps.hold({ role, works: check.ownedWorks, entries }),
        revert: held => deps.revert({ role, held }) } });
    if (stopped.handedOff) {
      // 끄기는 분리된 프로세스가 이어서 한다. 자기 세션을 끄기 전에 잠금을 놓아야 넘겨받은 쪽이 잡는다(finally).
      return { role, ok: true, result: "handed-off", sleptAt: null, conversation: true, pollAfterMs: 1000,
        logPath: stopped.logPath, heldWorks: null, holdSkipped: null, warnings: check.warnings,
        windowIncomplete: null, tab: null };
    }
    // 끄기 직전 재판정에서 든 일이 새로 걸렸다. 끄지 않았고 원장도 그대로다 — 처음 판정에서 걸린 것과 같은 거절이다.
    if (!stopped.ok && late) return refused(role, late, check.warnings);
    // 판정 뒤 그 이름의 세대가 바뀌었다(새 시작 기록·다른 pane PID). 끄지 않았다 — 처음부터 PID가 달랐던 것과 같은 거절이다.
    if (!stopped.ok && stopped.kind === "generation-changed") {
      const refusal = { code: "pid-mismatch", forceable: false, details: {}, message: stopped.message };
      return refused(role, [refusal], check.warnings);
    }
    if (!stopped.ok && stopped.stopped) {
      // 세션은 이미 없어 다시 치면 대화 번호를 찾을 수 없다. 찾아 둔 번호와 같은 대화로 여는 명령을 실패 결과에 남긴다.
      const conversation = check.conversation.conversation;
      const recover = recoverCommand({ role, start, settings, conversation });
      return failed(role, "record-failed",
        `세션은 꺼졌으나 기록 실패 — 잠든 것으로 보이지 않는다: ${stopped.message} · 대화 번호 ${conversation} — ` +
        `같은 대화로 다시 여는 명령(작업 폴더 ${start?.cwd ?? "?"}에서): ${recover}`,
        { sessionStopped: true, heldWorks: stopped.heldLeft ?? [], error: stopped.message, conversation,
          cwd: start?.cwd ?? null, recover });
    }
    if (!stopped.ok) {
      return stopped.kind === "handoff-failed" ? failed(role, "handoff-failed", stopped.message)
        : failed(role, "stop-failed", stopped.message, { error: stopped.message });
    }
    const held = stopped.held ?? [], holdSkipped = stopped.holdSkipped ?? [];
    const warnings = [...check.warnings];
    if (forced.includes("live-children") && held.length > 0) {
      const children = check.refusals.find(item => item.code === "live-children")?.details.children ?? [];
      warnings.push({ code: "held-with-live-children", works: held.map(item => item.key), children,
        message: `살아 있는 하위(${children.join(", ")})를 두고 업무 ${held.length}개를 보류했다 — ` +
          "하위가 일하는 업무가 보류로 보이고 그 업무의 우편 재알림이 멈춘다" });
    }
    const identity = start ? launchIdentityOf(start.cmd) : { ok: false };
    return { role, ok: true, result: "slept", sleptAt: stopped.entry?.t ?? null, conversation: true,
      heldWorks: held, holdSkipped, warnings, windowIncomplete: stopped.windowIncomplete === true,
      tab: tabOf(stopped.entry), forced, runner: identity.ok ? identity.harness : null,
      conversationId: check.conversation.conversation };
  } catch (error) {
    return failed(role, "internal", `예상하지 못한 오류로 재우지 못했다: ${error?.message ?? error}`);
  } finally {
    if (release) { try { release(); } catch { /* 잠금 폴더를 못 지워도 결과는 돌려준다 */ } }
  }
}

// 처리 순서: 관계표에서 깊은 역할부터. 깊이가 같으면 적은 순서, 관계표에 없는 이름은 맨 앞(잎으로 본다), 부르는 역할 자신은 맨 마지막.
export function sleepOrder(roles, parents, callerRole = null) {
  const depth = role => {
    if (!parents?.has(role)) return Infinity;
    let n = 0;
    for (let at = role; parents.has(at); at = parents.get(at)) n++;
    return n;
  };
  const unique = [...new Set(roles)];
  return unique.map((role, index) => ({ role, index, depth: depth(role) }))
    .sort((a, b) => (a.role === callerRole) - (b.role === callerRole) || b.depth - a.depth || a.index - b.index)
    .map(item => item.role);
}

// 사람용 줄. out은 결과 줄, err는 실패 줄이다.
export function describeResult(item, { out, err }) {
  const session = sessionOf(item.role);
  if (item.result === "refused") {
    // 못 읽은 결정은 코드만으로 어디를 볼지 알 수 없어 줄 번호를 붙인다.
    const named = ({ code, details }) => code === "decision-unreadable" && details?.lines
      ? `${code}(${details.lines.join("·")}번째 줄)` : code;
    const also = item.also.length ? ` (함께: ${item.also.map(named).join(", ")})` : "";
    out(`거절(${item.code}): ${item.role} — ${item.message}${also}`);
    return;
  }
  if (item.result === "failed") { err(`실패(${item.code}): ${item.role} — ${item.message}`); return; }
  if (item.result === "already-asleep") out(`이미 잠들어 있음: ${item.role}`);
  else if (item.result === "recorded") {
    out(`잠재움으로 기록: ${item.role} (세션은 이미 없음)`);
    if (item.heldWorks.length) {
      out(`보류로 남아 있음: ${item.heldWorks.map(work => work.key).join(", ")} (깨우면 다시 열린다)`);
    }
  }
  else if (item.result === "slept") {
    const conversation = String(item.conversationId ?? "").slice(0, 8);
    out(`잠재움: ${session} (${item.runner ?? "실행기 모름"}, 대화 ${conversation}, 깨우기: kadan wake ${item.role})`);
    if (item.heldWorks.length) out(`보류로 돌림: ${item.heldWorks.map(work => work.key).join(", ")} (깨우면 다시 열린다)`);
    for (const skipped of item.holdSkipped) {
      out(skipped.reason === "user-turn" ? `보류하지 않음: ${skipped.key} (kyle 차례)`
        : `보류하지 못함: ${skipped.key} (${skipped.reason === "changed" ? "그 사이 바뀜" : "저장 오류"})`);
    }
  }
  // handed-off는 stopRole이 "분리된 프로세스로 넘김" 줄을 이미 냈다.
  for (const warning of item.warnings ?? []) out(`경고(${warning.code}): ${warning.message}`);
}

const publicItem = ({ forced, runner, conversationId, logPath, ...item }) => item;
export function sleepExitCode(results) {
  if (results.some(item => item.result === "failed" || item.windowIncomplete === true ||
    (item.holdSkipped ?? []).some(skipped => skipped.reason === "error"))) return 1;
  return results.some(item => item.result === "refused") ? 2 : 0;
}

// 여러 역할. 반환: {results, exitCode}. 출력은 out(결과 줄)·err(실패·경고성 줄)로만 한다.
export function sleepRoles({ home, roles, floor = defaultFloor, force = false, env = process.env,
  deps = sleepDeps(home, floor, { force }), out = console.log, err = console.error }) {
  const entries = deps.readEntries();
  // 옛 `kadan super`가 정규화하지 않은 이름으로 띄운 슈퍼감독은 원장에 적힌 그 이름으로 다룬다(legacySuperName).
  const names = [...new Set(roles.map(role => legacySuperName(entries, role) ?? role))];
  // 0 명령 전체 거절: Autopilot 중 역할 세션의 --force. 어떤 이름도 판정하지 않는다.
  if (force && String(env.KADAN_ROLE ?? "").trim() && deps.autopilotOn(entries)) {
    const refusal = { code: "autopilot-force", message: AUTOPILOT_FORCE, forceable: false, details: {} };
    const results = names.map(role => refused(role, [refusal]));
    for (const item of results) describeResult(item, { out, err });
    return { results, exitCode: 2 };
  }
  const bad = names.filter(role => canonicalRole(role) !== role && !legacySuperName(entries, role));
  // 부르는 역할 자신: 프로세스 조상으로 본다(KADAN_ROLE은 넘겨받은 프로세스도 물려받아 판정에 쓰지 않는다).
  let callerRole = null;
  for (const role of names) {
    if (bad.includes(role)) continue;
    const session = sessionOf(role);
    try {
      if (floor.alive(session) && deps.selfStop?.isSelf(floor.pid(session))) { callerRole = role; break; }
    }
    catch { /* 판정하지 못하면 자기 세션이 아닌 것으로 본다 */ }
  }
  let parents = null;
  try {
    const table = deps.hierarchy(entries);
    parents = table ? new Map(Object.entries(table)) : null;
  } catch { parents = null; }
  const results = [], prior = new Map();
  for (const role of sleepOrder(names, parents, callerRole)) {
    const item = bad.includes(role)
      ? refused(role, [{ code: "unknown-role", forceable: false, details: {},
        message: `역할 이름이 정확하지 않다('${role}'는 정규화하면 '${canonicalRole(role)}') — 정확한 이름으로 다시 실행한다` }])
      : sleepOne({ home, role, floor, force, deps, prior, callerRole, log: out, warn: err });
    if (!item.ok) prior.set(role, { code: item.code, forceable: item.forceable });
    describeResult(item, { out, err });
    results.push(item);
  }
  return { results, exitCode: sleepExitCode(results) };
}

// 잠든 역할 목록 본문({collectedAt, sleeping}). 대시보드 서버를 거치지 않고 원장을 직접 한 번 읽는다.
// 원장을 읽지 못하거나 손상된 줄이 있으면 던진다(빈 목록을 내지 않는다).
export function sleepingListBody(home, options = {}) {
  return createDashboardSleepingReader(home, { readEntries: () => readLedger(home), listSessions: strictSessions,
    ...options })();
}

const pad = value => String(value).padStart(2, "0");
function localStamp(value) {
  const date = new Date(value);
  if (value == null || Number.isNaN(date.getTime())) return "시각 모름";
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
// 사람용 줄. 글자는 바뀔 수 있다(기계는 --json을 쓴다). 수가 모름(null)이면 ?로 적고, 0이면 그 칸을 적지 않는다.
export function describeSleeping(body) {
  if (!body.sleeping.length) return ["잠든 역할 없음"];
  const count = (label, value) => (value === 0 ? [] : [`${label} ${value ?? "?"}`]);
  const lines = [`잠든 역할 ${body.sleeping.length}개`];
  for (const item of body.sleeping) {
    const wake = item.wakeable === true ? "가능" : item.wakeable === false ? `불가(${item.wakeBlock.code})` : "확인 필요";
    lines.push([`  ${item.role}`, localStamp(item.sleptAt), item.runner ?? "실행기 모름", `깨우기 ${wake}`,
      ...count("안 읽은 우편", item.unreadMail), ...count("답할 질문", item.waitingQuestions),
      ...count("보류 업무", item.heldWorks.length),
      ...(item.leftoverTab ? [`남은 탭 ${item.leftoverTab.rottieTerminalId}`] : [])].join(" · "));
  }
  lines.push("깨우기: kadan wake <역할>");
  return lines;
}

export function cmdSleep(argv, flags = {}) {
  const json = flags.json === true, force = flags.force === true;
  // --json이면 사람용 줄은 모두 stderr로 간다(stdout은 JSON 한 덩어리).
  const out = json ? line => console.error(line) : line => console.log(line);
  const single = (code, message) => {
    if (json) {
      process.stdout.write(`${JSON.stringify({ ok: false, result: "failed", code, message, forceable: false })}\n`);
    }
    else console.error(code === "usage" ? message : `오류: ${message}`);
    process.exitCode = 1;
  };
  const roles = argv.filter(arg => typeof arg === "string" && arg.trim() !== "");
  // --list: 읽기 전용. 쓰기 가능 확인·Autopilot 판정·역할 잠금을 거치지 않는다. 이름이나 --force를 같이 주면 아무도 재우지 않고 거절한다.
  if (flags.list !== undefined) {
    if (flags.list !== true || roles.length || flags.force !== undefined) return single("usage", SLEEP_USAGE);
    try {
      const body = sleepingListBody(ledgerHome());
      if (json) process.stdout.write(`${JSON.stringify(body)}\n`);
      else for (const line of describeSleeping(body)) console.log(line);
    } catch (error) { single("internal", error?.message ?? String(error)); }
    return;
  }
  if (!roles.length) return single("usage", SLEEP_USAGE);
  try {
    const home = ledgerHome();
    // 쓰기 가능 확인을 cli.mjs의 목록이 아니라 여기서 한다: 거기서 던지면 `--json`의 JSON 한 덩어리 약속을 지킬 수 없다.
    assertWritable(home);
    // 내부용: 자기 세션 잠재우기를 넘겨받은 분리된 프로세스. 일반 `kadan sleep`보다 힘이 세지 않다 — 판정을 처음부터 다시 하고
    // (자기 세션이라 응답 중 여부만 보지 않는다), Autopilot 중 역할 세션의 --force도 같이 거절한다. 결과는 기록 파일에 남는다.
    if (flags["self-stop-tail"] !== undefined) {
      let body;
      try { body = JSON.parse(flags["self-stop-tail"]); } catch { return single("usage", SLEEP_USAGE); }
      const role = roles[0], session = sessionOf(role);
      // 세션 이름과 기록 파일 경로를 이 이름으로 만든다. 정규화가 바꾸는 이름(슬래시·`..` 등)은 여기서 거절한다
      // (2026-12-03 검수 dbf44dde-5: 검사 없이 넘기면 KADAN_HOME 밖에 기록 파일을 쓴다). 옛 이름의 슈퍼감독만 받으며,
      // 그때도 경로는 정규화한 세션 이름(sessionOf)으로만 만든다.
      if (canonicalRole(role) !== role && !legacySuperName(readLedger(home), role)) {
        return single("usage", `역할 이름이 정확하지 않다('${role}') — 끄지 않았다`);
      }
      const deps = sleepDeps(home, defaultFloor, { force });
      const result = runSelfStopTail(body, { role, session, home }, { stop: ({ floor, log, warn, beforeStop }) => {
        if (force && String(process.env.KADAN_ROLE ?? "").trim() && deps.autopilotOn(deps.readEntries())) {
          return { ok: false, message: AUTOPILOT_FORCE };
        }
        const item = sleepOne({ home, role, floor, force, deps, tail: true, beforeStop, log, warn });
        describeResult(item, { out: log, err: warn });
        return { ok: item.ok && sleepExitCode([item]) === 0, windowIncomplete: item.windowIncomplete === true,
          message: item.ok ? item.result : `${item.code}: ${item.message}` };
      } });
      if (!result.ok || result.windowIncomplete) process.exitCode = 1;
      return;
    }
    const { results, exitCode } = sleepRoles({ home, roles, force, out, err: line => console.error(line) });
    if (json) process.stdout.write(`${JSON.stringify({ results: results.map(publicItem) })}\n`);
    if (exitCode) process.exitCode = exitCode;
  } catch (error) { single("internal", error?.message ?? String(error)); }
}
