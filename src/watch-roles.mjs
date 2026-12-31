// 감시 한 바퀴에서 역할 화면 읽기·전달된 화면 흡수 (HW-3-impl: watch-runner.mjs에서 옮김)
import { taskIdentity, taskConnectionError } from "./task-identity.mjs";
import { createHash } from "node:crypto";
import { doneEvidence } from "./done-evidence.mjs";
import {readSpool} from './stop-hook-spool.mjs';
import {ledgerHome} from './ledger.mjs';
import {watchRoleState} from './watch-role-facts.mjs';
import {reopenContinues} from './watch-role-state.mjs';
import {watchEntries} from './watch-ledger-handle.mjs';
import {executableNameOf, launchIdentityOf} from './ai-identity.mjs';
import {hasLaunchCmd, isLateStop} from './lifecycle-tail.mjs';
import {CONDUCTOR_NAME} from './actors.mjs';

export function shortDigest(text) {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

// 변화 판단(정체·시작보고누락·완료 유지) 전용 지문. 경과 시계·토큰 수 같은 숫자와 회전 표시만
// 바뀐 화면은 같은 화면으로 본다(2026-10-17 codex 0.163 `Reconnecting... (14h 04m 30s)` 14시간 방치 사고).
// DONE 마커·끊김 낱말·terminal429·AI에게 넘기는 화면·기록에는 원래 화면을 쓴다. 여기에 쓰지 않는다.
export function normalizeForChange(text) {
  return text.replace(/\d+/gu, "#").replace(/[\u2800-\u28ff◐◑◒◓]/gu, "*");
}

export function changeDigest(text) {
  return shortDigest(normalizeForChange(text));
}

export function readText(value) {
  if (typeof value === "string") return value;
  return typeof value?.text === "string" ? value.text : null;
}

function latestStarts(entries) {
  const starts = new Map();
  for (const entry of entries) {
    if (
      entry?.kind === "start" &&
      typeof entry.session === "string" &&
      entry.session.startsWith("kadan-")
    ) {
      starts.set(entry.session, entry);
    }
  }
  return starts;
}

// 세대를 띄운 기록의 실행기. 명령이 있으면 칸보다 명령을 믿는다(과거 칸에는 `claude'`처럼 따옴표가 남아 있다). 칸이 없으면
// 명령의 등록 실행기만 읽고, 그래도 모르면 null이다(추측하지 않는다). 이 값이 claude면 감시가 계정 창·이어 하기에 키를 넣으므로,
// 단일 명령으로 확실히 읽히지 않는 명령(셸 결합·확장·따옴표 미닫힘)은 칸이 claude여도 null이다. 다른 이름은 적힌 값을 둔다.
function harnessOf(start) {
  if (!hasLaunchCmd(start)) return start.harness || null;
  const name = executableNameOf(start.cmd);
  // 키를 넣는 쪽은 대소문자를 가리지 않고 비교한다. 정확한 이름이 아닌 CLAUDE·kadan-CLAUDE는 여기서 모름으로 둔다.
  if (/^(?:kadan-)?claude$/iu.test(name ?? '') && !['claude', 'kadan-claude'].includes(name)) return null;
  if (name) return start.harness || launchIdentityOf(start.cmd).reason !== 'not-ai' ? name : null;
  return !start.harness || /claude/iu.test(start.harness) ? null : start.harness;
}

function startTimeMs(entry) {
  const at = Date.parse(entry?.t);
  return Number.isFinite(at) ? at : 0;
}

// 감시용 세션 목록. 못 읽으면 던진다: 빈 목록으로 읽으면 살아 있는 역할이 모두 죽은 것이 된다.
// tmux 서버가 없다고 확인된 때만 세션 없음([])이다. 같은 결과로 판정하므로 tmux를 다시 부르지 않는다.
export function listSessions(selectedFloor, screenCache = null) {
  try { return selectedFloor.list({strict: true, ...(screenCache ? {observeOutput: true} : {})}); }
  catch (error) { if (error?.serverAbsent === true) return []; throw error; }
}

// 관계표로 정한 감독 세션 Set(buildSupervisorScope)이 있으면 그것만 보고, 받지 못한 호출만 이름으로 가린다.
const isSupervisor = (session, role, supervisorSessions) =>
  supervisorSessions ? supervisorSessions.has(session) : CONDUCTOR_NAME.test(role);

// 이번 순회에 화면을 못 읽었는가. 감독의 못 읽은 화면은 빈 글자라 screenMissed로 가린다.
export const missedScreen = (seen) => seen?.screen == null || seen.screenMissed === true;

// hookHome: Stop 훅 증거(spool) 폴더. 기본은 원장 홈이다(시험은 가짜 홈을 넘긴다).
// liveItems: 부르는 쪽이 이미 읽은 세션 목록(listSessions). 없으면 여기서 읽고, 못 읽으면 던진다.
// supervisorSessions: 관계표로 정한 감독 세션 Set(buildSupervisorScope). 있으면 이름은 보지 않는다.
export function collectRoles(selectedFloor, entries, monitoredSessions = null, cards = null,
  {hookHome = null, screenCache = null, liveItems = listSessions(selectedFloor, screenCache),
    supervisorSessions = null} = {}) {
  const liveBySession = new Map(
    liveItems
      .filter((item) => item.alive !== false)
      .map((item) => [item.session, item])
  );
  screenCache?.retain(new Set(liveBySession.keys()));
  const captured = watchRoleState(entries, cards);
  // 저장한 역할 상태가 없을 때만(카드 없이 부른 재확인·옛 자료) 원장을 읽는다. 손잡이는 호출 동안만 전부 읽고 놓는다.
  // 이 데이터가 10배면? 이 드문 길의 읽기 시간이 10배다. 정상 주기는 저장한 상태만 쓴다.
  const list = captured ? [] : watchEntries(entries, null);
  const starts = captured?.starts ?? latestStarts(list);
  const identity = taskIdentity(cards ?? []);
  const taskKey = (id, key) => {
    const found = identity.resolve(id, key);
    if (found.state === 'resolved') return found.key;
    if (cards == null) return key || id;
    return found.state === 'unregistered' ? id : null;
  };
  // 6줄 제한을 없애되, 현재 세대에 실제 발령한 카드와 발령 전 화면을 함께 대조한다.
  const dispatches = captured?.dispatches ?? new Map(), generations = captured?.generations ?? new Map();
  // 세션별 문자 그대로 마지막 start 사건(kadan- 세션만, stop이 지우지 않는다). 저장 상태의 start_position과 같은 값이다.
  // kadan reopen의 start가 바로 앞에 꺼진 세대를 가리키는지 대조하는 데만 쓴다(watch-role-state.mjs reopenContinues).
  const lastStarts = new Map();
  for (const entry of list) {
    if (entry?.kind === 'start') {
      const previous = generations.get(entry.session);
      const pid = entry.panePid ?? entry.rottiePid;
      // start는 살아 있는 세션을 다시 열 때도 기록된다. 창의 reused 값과 프로세스 세대는 별개다.
      // 명령 있는 start는 PID가 같아도 언제나 새로 띄운 세대다(lifecycle-tail.mjs의 공통 세대 규칙).
      const reused = previous && !hasLaunchCmd(entry) && pid != null && String(pid).trim() !== '' &&
        String(pid) === String(previous.panePid ?? previous.rottiePid) && previous.role === entry.role &&
        (previous.floor ?? 'tmux') === (entry.floor ?? 'tmux') &&
        (entry.floor !== 'rottie' || previous.rottieTerminalId === entry.rottieTerminalId);
      if (!reused) {
        // reopen(꺼진 역할을 같은 대화로 다시 연 새 프로세스)도 같은 정체다. 다만 stop 뒤에 오므로, 지금 세대가 없고
        // start의 reopenOf가 그 세션의 마지막 start 지문과 같을 때만 잇는다(reopenContinues). 다른 세대를 가리키면 비운다.
        const reopened = !previous && reopenContinues(entry, lastStarts.get(entry.session));
        generations.set(entry.session, entry);
        // restart(같은 대화를 다시 연 새 프로세스)는 같은 정체라 발령한 카드를 이어받는다. 그 밖의 새 세대는 비운다.
        if (!((entry.restartOf || reopened) && dispatches.has(entry.session))) dispatches.set(entry.session, new Map());
      }
      // 판정한 뒤에 갱신한다. 저장 상태처럼 재사용 start도 마지막 start를 덮고, kadan- 세션이 아니면 두지 않는다.
      if (typeof entry.session === 'string' && entry.session.startsWith('kadan-')) lastStarts.set(entry.session, entry);
      else lastStarts.delete(entry.session);
      continue;
    }
    if (entry?.kind === 'stop') {
      if (isLateStop(entry, [generations.get(entry.session), lastStarts.get(entry.session)])) continue;
      generations.delete(entry.session);
      // 종료된 선임도 확정 인계할 수 있다. 발령은 인계에만 남기고 다음 start에서는 비운다.
      continue;
    }
    // 확정된 결과와 같은 훅·화면 마커는 아래에서 뺀다. 옛 훅이 새 카드의 멈춤·정체를
    // 막지 않게 하되, 원장과 결과가 다른 마커는 감독이 확인할 완료후보로 남긴다.
    if (entry?.kind === 'done' && entry.role && !taskConnectionError(entry)) {
      const key = taskKey(entry.taskId, entry.executionKey);
      const pending = dispatches.get(`kadan-${entry.role}`), sent = pending?.get(key);
      if (sent && Date.parse(entry.t) >= Date.parse(sent.t)) {
        pending.set(key, {...sent, confirmedResult: entry.result});
      }
      continue;
    }
    if (entry?.kind === 'handover' && entry.phase === 'transferred') {
      const from = `kadan-${entry.from}`, to = `kadan-${entry.to}`;
      const source = dispatches.get(from), target = dispatches.get(to);
      if (from === to || !source || !target || !generations.has(to)) continue;
      for (const id of entry.taskIds ?? []) {
        if (typeof id !== 'string') continue;
        const key = taskKey(id), sent = source.get(key);
        if (!key || !sent) continue;
        target.set(key, {...sent, role:entry.to, session:to, handoverId:entry.handoverId, handoverAt:entry.t});
        source.delete(key);
      }
      continue;
    }
    if (entry?.kind !== 'send' || !entry.taskId || entry.transport === 'mailbox' || entry.notificationOnly || taskConnectionError(entry)) continue;
    const key = taskKey(entry.taskId, entry.executionKey);
    if (key && entry.role === generations.get(entry.session)?.role) dispatches.get(entry.session)?.set(key, entry);
  }
  const observations = new Map();
  const screenAlerts = [];
  // 같은 256KiB 꼬리를 과거 발령 수만큼 다시 파싱하지 않는다. 매 수집마다 새로 읽고
  // 그 수집 안에서만 공유한다. 다음 주기의 새 훅과 전송 직전 별도 관측은 그대로 확인한다.
  const hookRows = [...dispatches.values()].some(items => items.size)
    ? readSpool(hookHome ?? ledgerHome()) : [];
  for (const [session, start] of starts) {
    // 다시 친 start에는 실행기가 없고 시각도 다르다: 지금 세대를 띄운 기록에서 읽는다(세션마다 Map 조회 한 번, 원장 재읽기 없음).
    const generation = generations.get(session) ?? start;
    const monitored =
      monitoredSessions == null || monitoredSessions.has(session);
    const live = liveBySession.get(session);
    const role = start.role ?? session.slice("kadan-".length);
    const expectedPid = start.panePid ?? start.rottiePid ?? null;
    let screen = null;
    let screenError = null;
    // 카드가 없는 세션도 화면은 읽는다 — 큐에 쌓인 입력은 발령과 무관하게 생긴다.
    // 다만 화면 읽기 실패 경보의 표면은 그대로 두어 감시 대상에만 올린다.
    const supervisor = isSupervisor(session, role, supervisorSessions);
    let screenMissed = false;
    if (live) {
      try {
        const read = () => readText(selectedFloor.read(session));
        screen = screenCache ? screenCache.read(session, live, read) : read();
        // 감독의 못 읽은 화면(tmux 조회 실패)은 빈 화면으로 둔다: 1~2순회 봐주는 감독 점검의 유예가 빈 화면 기준이다.
        // 못 읽었다는 사실은 screenMissed로 남겨 놀고 있음 시간이 0으로 돌아가지 않게 한다(assessRoles).
        if (screen == null && supervisor) { screen = ""; screenMissed = true; }
        if (screen == null) throw new Error("빈 응답");
      } catch (error) {
        screenError = error.message;
        if (monitored && !supervisor) {
          screenAlerts.push({
            id: `screen-read:${session}`,
            kind: "모름",
            level: "AMBER",
            role,
            session,
            screenError,
          });
        }
      }
    }
    const completionDispatches = dispatches.get(session) ?? new Map();
    // 완료 증거(훅 우선 + 화면의 새 마커)는 시작보고 누락 경보와 같은 공용 판정을 쓴다.
    // 중앙 카드 조회를 쓰지 않는 기존 호출은 발령 없는 화면 후보도 보고한다.
    // 실제 CLI는 카드 목록(빈 목록 포함)을 넘기므로 등록 카드 감시는 발령 대조를 반드시 거친다.
    const { marker: doneMarker, source: doneSource } = doneEvidence({
      dispatches: completionDispatches, screen, home: hookHome, hookRows,
      role: session.slice("kadan-".length), taskKey, unscoped: cards == null,
    });
    observations.set(session, {
      role,
      alive: Boolean(live),
      pid: live?.pid ?? null,
      expectedPid,
      harness: harnessOf(generation),
      digest: screen == null ? null : changeDigest(screen),
      screen,
      screenError,
      ...(screenMissed ? { screenMissed } : {}),
      startedAt: generation.t ?? start.t,
      doneMarker: doneMarker ?? null,
      doneSource,
      completionDispatches,
    });
  }
  const liveSessions = new Set(
    [...starts.entries()]
      .sort((left, right) => startTimeMs(right[1]) - startTimeMs(left[1]))
      .filter(([session]) => liveBySession.has(session))
      .map(([session]) => session)
  );
  return { observations, liveSessions, screenAlerts };
}

// supervisorSessions: collectRoles와 같다.
export function absorbDeliveredScreens(floor, roleStates, deliveredRecipients, supervisorSessions = null) {
  const screenAlerts = [];
  for (const recipient of deliveredRecipients) {
    const session = `kadan-${recipient}`;
    const state = roleStates.get(session);
    if (state?.alive) {
      try {
        const screen = readText(floor.read(session));
        if (screen == null) throw new Error("빈 응답");
        roleStates.set(session, {
          ...state,
          digest: changeDigest(screen),
          screenError: null,
          screenMissed: false,
        });
      } catch (error) {
        roleStates.set(session, {
          ...state,
          digest: null,
          screenError: error.message,
        });
        if (!isSupervisor(session, state.role, supervisorSessions)) {
          screenAlerts.push({
            id: `screen-read:${session}`,
            kind: "모름",
            level: "AMBER",
            role: state.role,
            session,
            screenError: error.message,
          });
        }
      }
    }
  }
  return { states: roleStates, screenAlerts };
}
