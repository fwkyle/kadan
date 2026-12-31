// kadan wake(옛 이름 reopen) — 꺼진 역할을 stop 기록의 대화 번호로 같은 대화·작업 폴더·실행기·모델로 다시 연다. 본체는 ../reopen.mjs.
// restart는 살아 있는 창의 프로그램만 다시 띄우고, restore는 끊어진 로티 탭을 다시 붙인다. reopen은 카단이 끈 역할을 다시 연다.
// kadan wake는 같은 명령의 별칭이다(잠든 역할을 깨운다는 말로 부른다).
// - 이름을 여러 개 받는다. 처리 순서는 적은 순서가 아니라 관계표의 상위 → 하위다(하위가 먼저 뜨면 그 경보·우편이
//   살아 있지 않은 상위를 건너 사용자에게 간다). 하나씩 차례로 열고, 한 역할의 거절·실패가 나머지를 막지 않는다.
// - `--json`이면 stdout은 `{"results":[…]}` 한 덩어리뿐이고(이름이 하나여도 배열) 사람용 줄은 모두 stderr로 간다.
// - 종료 코드: `--json`이면 실패 1 > 거절 2 > 성공 0. `--json`이 없으면 거절·실패가 하나라도 있으면 1
//   (tmux 바닥이 아님·창 설정 오류만 예전처럼 2). 보류 풀기가 저장 오류로 끝난 역할이 있으면 어느 쪽이든 1이다.
// - 이름 하나에 `--json`이 없으면 출력과 종료 코드는 예전 그대로다.
// 비용: 역할 하나에 reopen.mjs에 적은 원장 읽기. 이름이 둘 이상이면 순서를 정하려고 원장을 한 번 더 읽는다.
import { floor } from "../floor.mjs";
import { appendLedger, ledgerHome, readLedger, resolveLedgerBy } from "../ledger.mjs";
import { currentSocket } from "../floor-tmux.mjs";
import { readSettings, runnerChoices } from "../runner-settings.mjs";
import { registerRoleManually, registerStartedRole } from "../hierarchy-register.mjs";
import { SOLO_PROFILE, SOLO_UNREGISTERED } from "../solo-guard.mjs";
import { checkError, reopenRole } from "../reopen.mjs";
import { unholdWorksAfterWake } from "../sleep-hold.mjs";
import { legacySuperName, sessionOf } from "../session-ownership.mjs";
import { taskIdentity } from "../task-identity.mjs";
import { CardStore } from "../card-store.mjs";
import { canonicalRoleName, die, EMPTY_ROLE_NAME } from "../cli-basics.mjs";
import { assertWritable } from "../storage.mjs";
import { readActiveHierarchyStrict } from "../hierarchy-register.mjs";
import {
  requireWindowChoice, inspectWindowChoice, inspectHiddenStartPolicy, inspectRottieStartPreflight, openStartedWindow,
  unpinnedWindowWarning, inheritedWindowWarning, pendingCardsFor,
} from "../cli-start-support.mjs";

// kadan sleep의 짝이다.
export const WAKE_USAGE = "사용법: kadan wake <역할> [<역할>...] [--hidden] [--json] (옛 이름 kadan reopen)";
const NON_TMUX = "wake는 tmux 바닥에서만 쓴다";

// 깨어났는데 로티 탭 번호가 없는 이유. 번호가 있으면 null이다. 창 선택과 창을 연 결과를 같이 본다
// (여는 쪽의 반환만으로는 창 없음·연결 실패·만들기 실패가 모두 manual이라 구분되지 않는다).
export function tabReason(choice, opened, platform = process.platform) {
  if (opened?.rottieTerminalId) return null;
  if (platform !== "darwin" || !choice || choice.error || choice.kind === "none") return "window-none";
  if (choice.kind !== "rottie") return "not-rottie";
  return opened?.rottieConnect === "failed" ? "rottie-unreachable" : "open-failed";
}

// reopenRole이 쓰는 실제 의존성. 창 규칙은 kadan start와 같다(창 선택·로티 사전 점검·역할 프로필의 --hidden 금지).
// choice를 넘기면 창 선택을 다시 확인하지 않는다(확인하다 프로세스를 끝내지 않게 미리 본 값을 넘긴다).
export function reopenDeps(home, { env = process.env, hidden = false, windowDeps = {},
  choice = requireWindowChoice(env), platform = process.platform } = {}) {
  return {
    read: () => readLedger(home),
    record: entry => appendLedger(entry, home),
    modelChoices: (settings, runner) => runnerChoices(settings, runner),
    pendingCards: (entries, who) => pendingCardsFor(taskIdentity(new CardStore(home).listSummaries()).project(entries), who),
    windowPolicy: ({ roleProfile }) => {
      const preflight = inspectRottieStartPreflight({ env, floorName: floor.name, hidden });
      if (!preflight.ok) throw new Error(preflight.message);
      if (preflight.switched) console.error(`로티 경로 자동 교정: ${preflight.switched.from ?? "(없음)"} → ${preflight.switched.to} (켜진 로티 1개, 연결 확인)`);
      const policy = inspectHiddenStartPolicy({ env, floorName: floor.name, hidden, roleProfile, reusing: false });
      if (!policy.ok) throw new Error(policy.message);
      return preflight.switched ? { rottieBinSwitched: preflight.switched } : {};
    },
    openWindow: ({ session, role, cwd, panePid }) => {
      const opened = platform === "darwin"
        ? openStartedWindow(session, platform, { ...windowDeps, choice, role, cwd, panePid }) : { method: "manual" };
      return { ...opened, rottieTerminalIdReason: tabReason(choice, opened, platform) };
    },
    // 관계표: 이미 있으면 그대로 두고, 정리(prune)로 빠졌으면 start와 같은 규칙으로 다시 넣는다(슈퍼감독은 @user 직속).
    // 잠재울 때 보류로 돌린 업무만 다시 연다(sleep-hold.mjs). 던지지 않는다.
    unhold: input => unholdWorksAfterWake({ home, ...input }),
    // 자유 세션(solo)은 깨워도 관계표에 올리지 않는다.
    register: ({ role, cmd, roleProfile }) => roleProfile === SOLO_PROFILE ? { registered: false, reason: SOLO_UNREGISTERED }
      : roleProfile === "super"
      ? registerRoleManually({ role, parent: "@user", home })
      : registerStartedRole({ role, cmd, creator: resolveLedgerBy({ env }), home }),
  };
}

// 깨울 때 보류 풀기 결과를 사람용 줄로. 저장 오류로 못 푼 업무가 있으면 true(종료 코드 1 — 세션은 떴다).
export function describeUnhold(unhold, { out = console.log, err = console.error } = {}) {
  if (!unhold) return false;
  if (unhold.unheld.length) out(`보류 풂: ${unhold.unheld.join(", ")}`);
  const manual = item => `풀려면 kadan work update ${item.key} --revision ${item.revision ?? "<현재 revision>"} --status open --note '<이유>'`;
  for (const item of unhold.skipped) {
    if (item.reason === "not-held") out(`풀 것 없음: ${item.key} (${item.status === "open" ? "이미 열림" : `보류 아님: ${item.status ?? "?"}`})`);
    else if (item.reason === "missing") out(`풀 것 없음: ${item.key} (찾지 못함)`);
    else if (item.reason === "owner-changed") err(`보류 유지: ${item.key} (owner 바뀜)`);
    else if (item.reason === "changed") err(`보류 유지: ${item.key} (그 사이 바뀜, 지금 r${item.revision}) — ${manual(item)}`);
    else err(`보류 유지: ${item.key} (풀기 저장 오류) — ${manual(item)}`);
  }
  return unhold.skipped.some(item => item.reason === "error");
}

const refused = (role, code, message, details = {}) => ({ role, ok: false, result: "refused", code, message,
  forceable: false, details, also: [], warnings: [] });

// 정확한 이름만 받는다(정규화 전후가 다르면 원장·세션·우편이 다른 이름을 본다). 문제가 없으면 null.
function nameProblem(role) {
  const canonical = canonicalRoleName(role);
  if (canonical === role) return null;
  const message = canonical
    ? `역할 이름이 정확하지 않다('${role}'는 정규화하면 '${canonical}') — 정확한 이름으로 다시 실행한다` : EMPTY_ROLE_NAME;
  return refused(role, "unknown-role", message, { reason: "not-canonical", canonical });
}

// 한 역할을 깨운다. 던지지 않는다: 거절·실패는 항목으로 돌려준다(코드는 reopen.mjs가 오류에 실은 칸에서만 읽는다).
// 반환: {item(--json 항목), raw(성공일 때 reopenRole의 반환 — 사람용 줄에 쓴다)}.
export function wakeOne({ home, role, floor: selectedFloor = floor, settings = null, settingsError = null, deps,
  hidden = false }) {
  // 옛 `kadan super`가 정규화하지 않은 이름으로 띄운 슈퍼감독만 그 이름으로 받는다(원장은 그런 이름일 때만 더 읽는다).
  const badName = nameProblem(role);
  if (badName && !legacySuperName(deps.read(), role)) return { item: badName };
  if (settingsError) {
    return { item: refused(role, "wake-check-failed", `실행 모델 설정을 읽지 못했다: ${settingsError?.message ?? settingsError}`,
      { check: "runner", error: checkError(settingsError) }) };
  }
  let raw;
  try {
    raw = reopenRole({ home, role, session: sessionOf(role), floor: selectedFloor, settings, deps, hidden });
  } catch (error) {
    // 정규화한 이름으로 불렀는데 원장에는 옛 이름의 슈퍼감독이면 적힌 이름으로 다시 한다(아직 아무것도 열지 않았다).
    const legacy = error?.wake?.details?.reason === "role-collision" ? legacySuperName(deps.read(), role) : null;
    if (legacy) return wakeOne({ home, role: legacy, floor: selectedFloor, settings, deps, hidden });
    const message = error?.message ?? String(error);
    const wake = error?.wake ?? { result: "failed", code: "internal", details: { error: message } };
    return { item: { ...refused(role, wake.code, message, wake.details ?? {}), result: wake.result } };
  }
  const skipped = raw.unhold?.skipped ?? [];
  return { raw, item: { role, ok: true, result: "woken", session: raw.session, runner: raw.harness, model: raw.model,
    panePid: raw.panePid, window: raw.window, rottieTerminalId: raw.rottieTerminalId ?? null,
    rottieTerminalIdReason: raw.rottieTerminalIdReason ?? null, storedChecked: raw.storedChecked,
    pendingCards: raw.pending, watchContinues: raw.watchContinues, unheld: raw.unhold?.unheld ?? [],
    // 풀지 않은 업무. 그 사이 바뀐 업무(changed)만 지금 revision을 같이 싣는다.
    unheldSkipped: skipped.map(({ key, reason, revision }) =>
      ({ key, reason, ...(reason === "changed" && revision != null ? { revision } : {}) })) } };
}

// 깨운 역할의 사람용 줄(예전 reopen 출력 그대로). 보류 풀기가 저장 오류로 끝난 업무가 있으면 true.
export function describeWoken(role, result, { out = console.log, err = console.error,
  attach = session => floor.attach(session) } = {}) {
  const session = result.session;
  out(`다시 열림: ${session} (${result.harness} ${result.model}, 대화 ${result.conversation}, pane PID ${result.panePid ?? "?"}, 창: ${result.window}${
    result.window === "manual" ? ` — 직접: ${attach(session)}` : ""})`);
  if (!result.storedChecked) err(`대화 파일이 남아 있는지는 확인하지 못했다(${result.harness} 설정에 stored 칸 없음) — 화면에서 같은 대화가 이어졌는지 확인하라: kadan read ${role}`);
  // 끄기 전에 받고 끝내지 않은 카드가 있으면 알린다(stderr). 발령은 이어받으므로 감시가 계속된다.
  if (result.pending.length) err(`미확정 카드 ${result.pending.length}건: ${result.pending.join(", ")} — ${result.watchContinues
    ? "감시가 이어진다. 이미 끝난 일이면"
    : "이 역할의 마지막 시작 기록으로는 같은 세대임을 확신할 수 없어 감시 발령은 이어지지 않는다. 이어서 시킬 일이면 다시 발령하고, 이미 끝난 일이면"} kadan done ${role} <카드id> <ok|failed>로 확정한다`);
  const registration = result.registration;
  if (registration?.registered) out(`감시 등록: ${role} → ${registration.parent}`);
  else if (registration?.hierarchyPath && registration.reason !== "이미 등록됨") err(`감시 등록 안 됨(${registration.reason}) — 알림 수신자를 직접 확인하라`);
  return describeUnhold(result.unhold, { out, err });
}

// 처리 순서: 관계표에서 얕은 역할부터(상위 → 하위). 깊이가 같으면 적은 순서, 관계표에 없는 이름은 맨 뒤(잎으로 본다).
// 같은 이름은 한 번만 처리한다. 재우기(sleepOrder)의 거울이다.
export function wakeOrder(roles, parents) {
  const depth = role => {
    if (!parents?.has(role)) return Infinity;
    let n = 0;
    // 순환하는 표가 넘어와도 끝나게 표의 크기에서 멈춘다(관계표 검증이 허용하는 깊이는 그대로 센다).
    for (let at = role; parents.has(at) && n <= parents.size; at = parents.get(at)) n++;
    return n;
  };
  return [...new Set(roles)].map((role, index) => ({ role, index, depth: depth(role) }))
    .sort((a, b) => a.depth - b.depth || a.index - b.index).map(item => item.role);
}

// 종료 코드. --json: 실패 1 > 거절 2 > 성공 0. --json 없음: 거절·실패가 하나라도 있으면 1.
// 깨운 역할의 보류 풀기가 저장 오류로 끝났으면 어느 쪽이든 1이다(세션은 떴다).
export function wakeExitCode(results, { json = false } = {}) {
  const unholdError = item => (item.unheldSkipped ?? []).some(skipped => skipped.reason === "error");
  if (results.some(item => item.result === "failed" || unholdError(item))) return 1;
  if (!results.some(item => item.result === "refused")) return 0;
  return json ? 2 : 1;
}

// 여러 역할을 차례로 깨운다. 반환: {results, exitCode}. 출력은 out(결과 줄)·err(경고·거절 줄)로만 한다.
// onRefused: 거절·실패 항목을 사람에게 알리는 방법(이름 하나에 --json이 없으면 예전처럼 그 문장으로 끝낸다).
export function wakeRoles({ home, roles, floor: selectedFloor = floor, hidden = false, json = false, deps,
  settings = () => readSettings(home), hierarchy = entries => readActiveHierarchyStrict(entries),
  out = console.log, err = console.error, onRefused = null }) {
  let names = [...new Set(roles)];
  let loaded = null, settingsError = null;
  try { loaded = settings(); } catch (error) { settingsError = error ?? new Error(String(error)); }
  let order = names;
  if (names.length > 1) {
    // 순서는 최적화일 뿐이다. 관계표를 읽지 못해도 깨우기를 막지 않고 적은 순서로 한다.
    try {
      const entries = deps.read();
      // 옛 이름 슈퍼감독을 정규화한 이름으로 불렀으면 원장 이름으로 먼저 푼다. 나중에 풀면 관계표에서 못 찾아 맨 뒤로 가고,
      // 두 이름을 함께 주면 같은 세션을 두 번 처리한다(sleepRoles와 같은 순서).
      order = names = [...new Set(names.map(role => legacySuperName(entries, role) ?? role))];
      const table = hierarchy(entries);
      order = wakeOrder(names, table ? new Map(Object.entries(table)) : null);
    } catch (error) { err(`관계표를 읽지 못해 적은 순서로 깨운다(${error?.message ?? error})`); }
  }
  const results = [];
  for (const role of order) {
    const { item, raw } = wakeOne({ home, role, floor: selectedFloor, settings: loaded, settingsError, deps, hidden });
    if (item.ok) describeWoken(item.role, raw, { out, err, attach: session => selectedFloor.attach(session) });
    else if (onRefused) onRefused(item);
    else err(`깨우지 못함: ${role} — ${item.message}`);
    results.push(item);
  }
  if (names.length > 1) {
    const count = kind => results.filter(item => item.result === kind).length;
    out(`깨움 ${count("woken")} · 거절 ${count("refused")} · 실패 ${count("failed")}`);
  }
  return { results, exitCode: wakeExitCode(results, { json }) };
}

export function cmdReopen(argv, flags = {}) {
  const json = flags.json === true, hidden = flags.hidden === true;
  // --json이면 사람용 줄은 모두 stderr로 간다(stdout은 JSON 한 덩어리).
  const err = line => console.error(line), out = json ? err : line => console.log(line);
  const emit = (body, exitCode) => {
    process.stdout.write(`${JSON.stringify(body)}\n`);
    if (exitCode) process.exitCode = exitCode;
  };
  // --json이 없으면 예전 순서 그대로다: 쓰기 가능 확인 → 사용법 → 바닥 → 이름 → 창 설정.
  if (!json) assertWritable(ledgerHome());
  // 공백뿐인 이름은 버리지 않는다: 그 자리의 부적합한 이름으로 답한다(빈 글자만 예전처럼 이름이 아니다).
  const roles = argv.filter(arg => typeof arg === "string" && arg !== "");
  if (!roles.length) {
    if (!json) die(WAKE_USAGE);
    return emit({ ok: false, result: "failed", code: "usage", message: WAKE_USAGE, forceable: false }, 1);
  }
  const names = [...new Set(roles)];
  // 명령 전체의 거절: 적은 이름마다 같은 항목이 온다. --json이 없으면 예전처럼 그 문장과 종료 코드 2로 끝낸다.
  const refuseAll = (code, message, details = {}) => {
    if (!json) die(message, 2);
    emit({ results: names.map(role => refused(role, code, message, details)) }, 2);
  };
  if (floor.name !== "tmux") return refuseAll("non-tmux", NON_TMUX);
  if (!json && names.length === 1 && nameProblem(names[0]) && !legacySuperName(readLedger(ledgerHome()), names[0]))
    die(nameProblem(names[0]).message);
  // 창 설정이 막혔거나 값이 틀리면 깨우지 않는다(죽지 않는 확인으로 먼저 본다 — --json의 약속을 지킨다).
  const window = inspectWindowChoice(process.env);
  if (!window.ok) return refuseAll("window-refused", window.message, { reason: "window-setting" });
  try {
    const home = ledgerHome();
    // 쓰기 가능 확인을 cli.mjs의 목록이 아니라 여기서 한다: 거기서 던지면 --json의 JSON 한 덩어리 약속을 지킬 수 없다.
    if (json) assertWritable(home);
    const inherited = inheritedWindowWarning({ home, socket: currentSocket() });
    if (inherited) console.error(inherited);
    if (!hidden) {
      const warning = unpinnedWindowWarning();
      if (warning) console.error(warning);
    }
    // --json이면 창을 여는 쪽의 안내 줄도 stderr로 돌린다.
    const deps = reopenDeps(home, { hidden, choice: window.choice, windowDeps: json ? { print: err } : {} });
    // 이름 하나에 --json이 없으면 거절·실패는 예전처럼 그 문장으로 끝난다(종료 코드 1).
    const onRefused = !json && names.length === 1 ? item => die(item.message) : null;
    const { results, exitCode } = wakeRoles({ home, roles: names, hidden, json, deps, out, err, onRefused });
    if (json) emit({ results }, exitCode);
    else if (exitCode) process.exitCode = exitCode;
  } catch (error) {
    if (!json) throw error;
    const message = error?.message ?? String(error);
    emit({ ok: false, result: "failed", code: "internal", message, forceable: false }, 1);
  }
}
