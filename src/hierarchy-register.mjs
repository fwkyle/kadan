// 새 역할을 만들면 만든 사람(감독)을 상위로 관계표에 적는다.
// 사람이 기억해서 한 줄 넣는 습관에 기대지 않기 위한 것이다 (2026-09-11 [kyle] 지시).
// 추가만 하고 기존 줄은 고치거나 지우지 않는다. 조금이라도 불확실하면 건너뛴다.
import fs from "node:fs";
import { ledgerHome, readLedger } from "./ledger.mjs";
import { parseHierarchy, USER_RECIPIENT } from "./hierarchy.mjs";
import { commandWords } from "./ai-identity.mjs";
import { canonicalRoleName } from "./cli-basics.mjs";
import { shellQuote } from "./mail-instructions.mjs";
import { withHierarchyLock } from './hierarchy-lock.mjs';
import { SOLO_PROFILE, isSoloRole, soloHierarchyRefusal, soloStartEntries } from './solo-guard.mjs';

// 감시기가 실제로 읽고 있는 관계표 경로. 원장의 마지막 hierarchy-loaded가 원본이다.
export function activeHierarchyPath(entries) {
  const loaded = entries
    .filter((entry) => entry?.kind === "hierarchy-loaded" && typeof entry.path === "string" && entry.path)
    .at(-1);
  return loaded?.path ?? null;
}

// 화면·표시용 읽기. 실패는 모름(null)이며 관계표를 고치지 않는다.
export function readActiveHierarchy(entries) {
  return readHierarchyAt(activeHierarchyPath(entries ?? []));
}

// 관계표 경로(마지막 hierarchy-loaded의 path)에서 표를 읽는다. 경로가 없거나 읽지 못하면 null.
// 대시보드 서버는 원장 배열 대신 상태표가 아는 경로로 이 함수를 부른다(dashboard-state-store.mjs).
export function readHierarchyAt(hierarchyPath) {
  if (!hierarchyPath) return null;
  try {
    return Object.fromEntries(parseHierarchy(JSON.parse(fs.readFileSync(hierarchyPath, "utf8"))));
  } catch {
    return null;
  }
}

// 판정용 읽기(`kadan sleep`의 살아 있는 하위 확인). 관계표가 한 번도 등록되지 않았으면 null이고,
// 등록된 파일을 읽지 못하면 던진다 — "하위 없음"과 "모름"을 가른다(2026-12-03 검수 d18167ed-4).
export function readActiveHierarchyStrict(entries) {
  const hierarchyPath = activeHierarchyPath(entries ?? []);
  if (!hierarchyPath) return null;
  return Object.fromEntries(parseHierarchy(JSON.parse(fs.readFileSync(hierarchyPath, "utf8"))));
}

function readTable(file) {
  const raw = fs.readFileSync(file, "utf8");
  const value = JSON.parse(raw);
  parseHierarchy(value);
  return value;
}

// 같은 순간 두 곳이 고치면 한쪽이 사라지므로 자기 잠금으로 막는다. 남의 잠금은 지우지 않는다.
// 감독이 작업자를 여러 개 동시에 띄우면 등록 잠금이 짧게 겹친다. 즉시 포기하면 그 역할은
// 다시 시작하기 전까지 관계표에 빠진 채로 남으므로, 잠깐 기다렸다가 다시 얻는다(2026-09-28).
// 정리처럼 오래 잡는 잠금이면 예산 안에 얻지 못하고 기존처럼 건너뛴다.
// 인계는 전환·취소 때 이 잠금을 읽고 쓰는 동안만 짧게 쥐므로(2026-11-13) 보통 이 예산 안에 풀린다.
const LOCK_WAIT_MS = 2000;
const LOCK_POLL_MS = 100;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// 시간 초과 결과에도 hierarchyPath를 넣는다. 빠지면 start·reopen이 "관계표 없음"으로 보고
// 경고 없이 역할을 관계표에서 빠뜨린다(2026-12-18). busy는 호출 쪽 결과 모양(registered/changed)이다.
function withLock({ hierarchyPath, file }, run, waitMs = LOCK_WAIT_MS, busy = { registered: false }) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try { return withHierarchyLock(file, run); }
    catch (error) {
      // 세션을 띄운 뒤에 부르는 start·wake가 죽지 않게, 잠금 파일을 못 만든 이유도 던지지 않고 돌려준다.
      if (error.lockFailed) return { ...busy, reason: error.message, hierarchyPath };
      if (error.code !== 'HIERARCHY_LOCKED') throw error;
      const left = deadline - Date.now();
      if (left <= 0) return { ...busy, reason: "다른 등록이 진행 중", hierarchyPath };
      sleepSync(Math.min(LOCK_POLL_MS, left));
    }
  }
}

// 카단 자신의 감시기·대시보드 세션은 보고 관계의 역할이 아니다. 관계표에 넣으면 트리에 부하처럼 보이고,
// 만든 감독의 인계 때 "보고 대상 변경" 편지가 그 프로그램 창에 붙는다(2026-09-23 [kyle] 지시로 제외).
const TOOL_SUBCOMMANDS = new Set(["watch", "dashboard", "wall"]);
export function isKadanToolCommand(cmd) {
  const words = commandWords(cmd);
  if (!words) return false;
  let i = 0;
  if (words[i]?.split("/").pop() === "env") {
    for (i++; i < words.length; i++) {
      if (words[i] === "-u" || words[i] === "--unset") i++;
      else if (!words[i].startsWith("-") && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) break;
    }
  }
  while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i] ?? "")) i++;
  const base = value => value?.split("/").pop();
  if (["node", "nodejs", "bun"].includes(base(words[i])) && base(words[i + 1]) === "cli.mjs") i += 2;
  else if (base(words[i]) === "kadan") i += 1;
  else return false;
  return TOOL_SUBCOMMANDS.has(words[i]);
}

// 감시기가 실제로 읽는 관계표 경로를 찾는다. 모르면 등록 자체를 건너뛴다.
// hierarchyPath는 감시기가 기록한 경로(결과·안내용), file은 심볼릭 링크를 푼 실제 경로다. 잠금·읽기·쓰기는 모두 file로 한다:
// 링크 경로로 이름을 바꾸면 링크가 일반 파일로 바뀌어 원본과 갈라지고, 잠금 폴더도 인계·정리(실제 경로 기준)와 달라진다(2026-12-23).
// 깨진 링크·없는 파일은 풀지 않은 경로로 두고, 뒤의 읽기가 이유를 알린다.
function hierarchyPathFor(home, entries) {
  let hierarchyPath;
  try {
    hierarchyPath = activeHierarchyPath(entries ?? readLedger(home));
  } catch {
    return { error: "원장을 읽지 못함" };
  }
  if (!hierarchyPath) return { error: "감시기가 읽는 관계표를 모름" };
  let file = hierarchyPath;
  try { file = fs.realpathSync(hierarchyPath); } catch { /* 읽을 때 이유를 알린다 */ }
  return { hierarchyPath, file };
}

// 표에 한 줄을 더한다. 기존 줄은 고치거나 지우지 않는다(추가만).
function addLine(found, role, parent, waitMs) {
  const { hierarchyPath, file } = found;
  return withLock(found, () => {
    let table;
    try {
      table = readTable(file);
    } catch (error) {
      return { registered: false, reason: `관계표를 읽지 못함: ${error.message}`, hierarchyPath };
    }
    if (Object.hasOwn(table, role)) {
      return { registered: false, reason: "이미 등록됨", parent: table[role], hierarchyPath };
    }
    // 상위가 표에 없으면 위로 올라가는 길이 끊긴다. 그때는 사람이 정하게 둔다.
    if (parent !== USER_RECIPIENT && !Object.hasOwn(table, parent)) {
      return { registered: false, reason: `상위 ${parent}가 관계표에 없음`, hierarchyPath };
    }
    const next = { ...table, [role]: parent };
    try {
      parseHierarchy(next);
    } catch (error) {
      return { registered: false, reason: `추가하면 관계가 깨짐: ${error.message}`, hierarchyPath };
    }
    const temporaryPath = `${file}.register-${process.pid}`;
    try {
      fs.writeFileSync(temporaryPath, `${JSON.stringify(next, null, 2)}\n`);
      fs.renameSync(temporaryPath, file);
    } catch (error) {
      try { fs.unlinkSync(temporaryPath); } catch {}
      return { registered: false, reason: `관계표를 쓰지 못함: ${error.message}`, hierarchyPath };
    }
    return { registered: true, parent, hierarchyPath };
  }, waitMs);
}

export function registerStartedRole({ role, creator, cmd, home = ledgerHome(), entries = null, lockWaitMs } = {}) {
  if (!role) return { registered: false, reason: "역할 없음" };
  if (isKadanToolCommand(cmd)) return { registered: false, reason: "카단 운영 도구 세션" };
  if (!creator || creator === "사람" || creator === "watch") {
    return { registered: false, reason: "만든 사람의 역할을 모름" };
  }
  if (creator === role) return { registered: false, reason: "자기 자신은 상위가 될 수 없음" };
  // 자유 세션(solo) 창 안에서 띄운 역할을 그 solo 아래로 적지 않는다(solo는 관계표의 상위 자리에도 오르지 않는다).
  if (isSoloRole(entries ?? soloStartEntries(home), creator)) return { registered: false, reason: soloHierarchyRefusal(creator) };
  const found = hierarchyPathFor(home, entries);
  if (found.error) return { registered: false, reason: found.error };
  return addLine(found, role, creator, lockWaitMs);
}

// 사람이 상위 없이 띄워 관계표에 오르지 않은 역할이면 알릴 한 줄, 아니면 null(KDN-TODO-1129). 등록 규칙은 바꾸지 않는다.
// 보고 관계에 넣지 않는 세션(자유 세션·비서·카단 도구)과 관계표를 모르거나 읽지 못하는 환경에서는 조용하다.
// entries는 부르는 쪽이 이미 읽은 원장이다(추가 읽기 없음). 관계표 파일만 한 번 읽는다.
export function unregisteredStartNotice({ role, creator, cmd, roleProfile, entries }) {
  if (creator !== "사람" || [SOLO_PROFILE, "secretary"].includes(roleProfile) || isKadanToolCommand(cmd)) return null;
  const table = readActiveHierarchy(entries);
  // 공백 있는 이름과 예약 이름 @user는 관계표에 올릴 수 없어 안내할 명령도 없다(registerRoleManually와 같은 기준).
  if (!table || Object.hasOwn(table, role) || role === USER_RECIPIENT || /\s/.test(role)) return null;
  // 셸이 달리 읽을 글자가 든 이름은 따옴표로 감싸, 안내를 그대로 복사해 칠 수 있게 한다.
  const shown = canonicalRoleName(role) === role ? role : shellQuote(role);
  return `관계표에 올리지 않았습니다. 올리려면 kadan hierarchy add ${shown} ${USER_RECIPIENT}`
    + ` (상위 역할이 있으면 ${USER_RECIPIENT} 대신 그 이름)`;
}

// 사람이 직접 띄웠거나 자동 등록이 빠진 역할을 표에 더한다(kadan hierarchy add).
// 자동 등록과 같은 검증·잠금을 거치며, 기존 줄은 덮어쓰지 않는다.
export function registerRoleManually({ role, parent, home = ledgerHome(), entries = null, lockWaitMs } = {}) {
  if (typeof role !== "string" || !role || /\s/.test(role) || role === USER_RECIPIENT) {
    return { registered: false, reason: "역할 이름이 올바르지 않음" };
  }
  if (typeof parent !== "string" || !parent || /\s/.test(parent)) {
    return { registered: false, reason: "상위 이름이 올바르지 않음" };
  }
  // 자유 세션(solo)은 역할 자리에도 상위 자리에도 올리지 않는다(start·wake의 자동 등록과 같은 규칙). 표는 고치지 않는다.
  // 받은 원장이 있으면 그것을, 없으면 시작 기록만 좁게 한 번 읽는다.
  const starts = entries ?? soloStartEntries(home);
  const solo = [role, parent].find(name => isSoloRole(starts, name));
  if (solo) return { registered: false, reason: soloHierarchyRefusal(solo) };
  const found = hierarchyPathFor(home, entries);
  if (found.error) return { registered: false, reason: found.error };
  return addLine(found, role, parent, lockWaitMs);
}

// 같은 이름을 새 대화가 다시 쓰는 start(세대 경계)에서 그 역할 자신의 상위 줄만 이번 start의 상위로 바꾼다.
// 이전에는 이미 있는 이름이면 옛 상위 줄을 그대로 물려받았다(2026-10-14). 이 이름을 상위로 가리키는 하위 줄은 건드리지 않고
// 개수만 알린다(끝난 역할은 `kadan hierarchy prune`). 검증·잠금·원자적 쓰기는 addLine과 같다. 표에 없는 이름은 건드리지 않는다.
// parent가 null이면(만든 쪽을 모름) 바꾸지 않는다. isAlive(role)는 하위 중 살아 있는 수를 세는 데만 쓴다.
export function reparentStartedRole({ role, parent, home = ledgerHome(), entries = null, isAlive = () => false, lockWaitMs } = {}) {
  if (!role) return { changed: false, reason: "역할 없음" };
  // 새 상위가 자유 세션(solo)이면 바꾸지 않는다(등록과 같은 규칙).
  if (parent != null && isSoloRole(entries ?? soloStartEntries(home), parent)) return { changed: false, reason: soloHierarchyRefusal(parent) };
  const found = hierarchyPathFor(home, entries);
  if (found.error) return { changed: false, reason: found.error };
  const { hierarchyPath, file } = found;
  return withLock(found, () => {
    let table;
    try { table = readTable(file); }
    catch (error) { return { changed: false, reason: `관계표를 읽지 못함: ${error.message}`, hierarchyPath }; }
    if (!Object.hasOwn(table, role)) return { changed: false, reason: "관계표에 없음", hierarchyPath };
    const from = table[role];
    const children = Object.entries(table).filter(([, value]) => value === role).map(([child]) => child);
    const kids = { children: children.length, aliveChildren: children.filter(child => isAlive(child)).length };
    if (parent == null) return { changed: false, reason: "만든 쪽을 모름", from, ...kids, hierarchyPath };
    if (from === parent) return { changed: false, same: true, from, hierarchyPath };
    if (parent === role) return { changed: false, reason: "자기 자신은 상위가 될 수 없음", from, hierarchyPath };
    if (parent !== USER_RECIPIENT && !Object.hasOwn(table, parent)) {
      return { changed: false, reason: `상위 ${parent}가 관계표에 없음`, from, ...kids, hierarchyPath };
    }
    const next = { ...table, [role]: parent };
    try { parseHierarchy(next); }
    catch (error) { return { changed: false, reason: `바꾸면 관계가 깨짐: ${error.message}`, from, ...kids, hierarchyPath }; }
    const temporaryPath = `${file}.register-${process.pid}`;
    try {
      fs.writeFileSync(temporaryPath, `${JSON.stringify(next, null, 2)}\n`);
      fs.renameSync(temporaryPath, file);
    } catch (error) {
      try { fs.unlinkSync(temporaryPath); } catch {}
      return { changed: false, reason: `관계표를 쓰지 못함: ${error.message}`, from, ...kids, hierarchyPath };
    }
    return { changed: true, from, to: parent, ...kids, hierarchyPath };
  }, lockWaitMs, { changed: false });
}
