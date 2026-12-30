// kadan init·up·take(옛 promote·adopt)·autostart (HW-3-impl: cli.mjs에서 옮김)
import { ADOPT_UNCHECKED_HARNESSES, ADOPT_USAGE, detectForAdopt, runAdopt } from "../adopt.mjs";
import { assertSoloTakeAllowed, assertSoloTakeChoice, resolveTake, takeNoticeRole } from "../take-plan.mjs";
import { planSuper } from "./super.mjs";
import { runInit, runUp, ensureWatch, ensureBridge, bridgeStatus, BRIDGE_ROLE } from "../quickstart.mjs";
import { loadSecret } from "../secrets.mjs";
import { loadChatConfig, watchLockInfo } from "../discord-chat.mjs";
import {conversationFile, readConversationPermissions} from '../adopt-permissions.mjs';
import {captureSource, sourceAgent, checkLaunchPermissions, findAgyConversation} from '../adopt-process.mjs';
import {prepareTransfer, acceptTransfer, transferStatus} from '../adopt-transfer.mjs';
import {notifyAdoption} from '../adopt-notice.mjs';
import {startAdoptMonitor} from '../adopt-monitor.mjs';
import {readSettings as readRunnerSettings} from '../runner-settings.mjs';
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { defaultProfilePath } from "../watch-profile.mjs";
import { readWatchProcesses } from "../watch-overview.mjs";
import { watchProcessName } from "../watch-system.mjs";
import { autostartCommand, AUTOSTART_USAGE, describeStale } from "../autostart.mjs";
import { floor } from "../floor.mjs";
import { notifyUser } from "../user-notify.mjs";
import { readBridgeExit } from "../discord-bridge-exit.mjs";
import { acquireReviveLock, lockWaitMs, reclaimLog, legacyLog, changedOutput, clearForUp, finishRevive, prepareRevive,
  readReviveState } from "../revive.mjs";
import { appendLedger, ledgerHome, readLedger, readSystemLedger, readSessionLatestLifecycle } from "../ledger.mjs";
import { readActiveHierarchy, readActiveHierarchyStrict } from "../hierarchy-register.mjs";
import { CardStore } from "../card-store.mjs";
import { WorkStore } from "../work-store.mjs";
import { runServerRestoreCycle } from "../server-restore-cycle.mjs";
import { claimIdleRolesGate, runIdleRolesGate } from "./idle-roles.mjs";
import { launchServerRole, sendRestoreNotice, systemBootTime } from "../server-restore-runtime.mjs";
import { tmux, paneState, captureTail, wrapNoTmux, wrapInfraEnv, setCleanInfraDashboard, paneSocketEnv } from "../floor-tmux.mjs";
import { die, sessionName } from "../cli-basics.mjs";
import { guardedSend } from "../cli-guarded-send.mjs";
import { briefRetryOptions, latestStartOf, promoteBriefSender } from "../start-brief.mjs";
import { requireWindowChoice } from "../cli-start-support.mjs";
import { SESSION_EXISTS, cmdStart, lateAutopilotFor } from "./start.mjs";
import { checkpointSecretary, resumeSecretary, withRecoveryLock, STOPPED_SECRETARY } from "../secretary-resume.mjs";
import { secretaryAutoRestoreGuard } from "../agy-login.mjs";
import { confirmIdleScreen, conversationLookup } from "./restart.mjs";
import { soloTakeOutsideRefusal } from "../solo-take.mjs";
import { SOLO_PROFILE } from "../solo-profile.mjs";
import { readSoloLast } from "../solo-last.mjs";
import { fixSoloSource, promoteInherit, promoteModel, promoteRequest, soloUnreadCount, stopPromotedSolo } from "../solo-promote.mjs";
import { freshSecretarySettings, secretarySettingsLine } from "../secretary-settings.mjs";
import { openSecretaryTab, attachHiddenSecretary, attachFailureLine } from "../secretary-tab.mjs";
import { dashboardBuild } from "../dashboard-static.mjs";

export function cmdInit(_argv, flags) {
  if (flags.help) {
    console.log("사용법: kadan init [--runner codex|claude] [--no-skills]  (환경 확인 · 스킬 링크 · 실행기 선택, 처음 한 번)");
    return;
  }
  runInit({
    home: ledgerHome(),
    repoRoot: fileURLToPath(new URL("../..", import.meta.url)),
    flags,
    floorName: floor.name,
  });
}

export function cmdUp(_argv, flags) {
  if (flags.help) {
    console.log("사용법: kadan up [--cmd <실행기 명령>] [--port 8790] [--hidden] [--no-prompt] [--auto]  (비서 세션 + 대시보드 세션, 기본 감시 프로필이 있으면 감시기, 디코 비밀값이 있으면 다리)");
    console.log("  --auto는 server-sessions.json의 10분 이내 생존 감독만 복원한다. 관찰 이후 재부팅·기록 없음은 알림만, 60분 상한. server-restore.off로 끈다");
    console.log("  --auto: launchd가 1분마다 부르는 자동 실행. 사람이 kadan stop으로 끈 대상·1시간 3번 상한에 걸린 대상은 건너뛰고, 바뀐 것이 있을 때만 출력한다. --auto 없이 친 up은 그 멈춤을 모두 푼다");
    console.log("  --auto는 agy 비서를 로그 파일로 로그인이 확인될 때만 다시 띄운다. 아니면 띄우지 않고 한 번 알린 뒤 멈춘다(사람이 친 kadan up이 푼다)");
    return;
  }
  const home = ledgerHome();
  const auto = flags.auto === true;
  if (auto && floor.name !== "tmux") die("--auto는 tmux 바닥에서만 쓴다", 2);
  if (floor.name === "tmux") requireWindowChoice();
  // 자동 실행과 손으로 친 up이 겹치지 않게 한다. 자동은 이번 회차를 건너뛰고, 사람은 잠시 기다린다.
  const release = floor.name === "tmux" ? acquireReviveLock(home, { waitMs: auto ? 0 : lockWaitMs(), onReclaim: reclaimLog, onLegacy: auto ? undefined : legacyLog }) : () => {};
  if (!release) {
    if (auto) return;
    die("다른 kadan up이 돌고 있습니다(자동 실행일 수 있음). 잠시 뒤 다시 치세요", 1);
  }
  // 정리 후보 알림(한 시간에 한 번): 잠금 안에서는 차례만 잡고, 잠금을 푼 뒤에 돈다(몇 초 걸리는 조회·우편이 잠금을 붙들지 않게).
  let idleRolesTurn = false;
  try {
    // 서버 없음 신호는 기반 세션을 하나라도 만들기 전에, revive 잠금 안에서 딱 한 번 읽는다.
    if (!auto) return runUpOnce({home, flags, auto});
    runServerRestoreCycle({home,
      listSessions: () => tmux(['list-sessions', '-F', '#{session_name}'], undefined, {timeout: 5000}),
      runBase: ({deferNotices}) => runUpOnce({home, flags, auto, deferNotices}),
      read: () => readSystemLedger(home),
      hierarchy: readActiveHierarchy, bootTime: systemBootTime,
      projectsDir: path.join(os.homedir(), '.claude', 'projects')}, {
      startRole: (item, id) => launchServerRole({home, item, id}),
      send: (role, message) => sendRestoreNotice({home, role, message}),
      record: entry => appendLedger(entry, home), notify: reviveOps(home).notify,
    });
    idleRolesTurn = claimIdleRolesGate(home);
  } finally { release(); }
  if (idleRolesTurn) runIdleRolesGate(home);
}

// 되살리기 보조: 어떤 세션이 어떤 상태인지 묻고, 죽은 창을 치우고, 원장·알림을 남긴다.
export function reviveOps(home) {
  const sessionOf = (target) => sessionName(target);
  return {
    sessionOf,
    exists: (session) => floor.alive(session),
    paneState: (session) => paneState(session),
    capture: (session, lines) => captureTail(session, lines),
    kill: (session) => floor.stop(session),
    applicable: (target) => {
      if (target === "watch") return fs.existsSync(defaultProfilePath(home));
      if (target === BRIDGE_ROLE) return bridgeDeps(home).configured() === "ok";
      return true;
    },
    // 살아 있는 창인데 일을 못 하는 진짜 막힘이면 이유, 아니면 null. 이런 창은 건드리지 않는다.
    stuck: (target) => {
      if (target === "watch") return readWatchProcesses(spawnSync, watchProcessName(home)).length ? null : "감시 프로세스가 없습니다";
      if (target === BRIDGE_ROLE) {
        const status = readBridgeStatus(home);
        return /^(blocked|locked): /.test(status) ? status.replace(/^\w+: /, "") : null;
      }
      return null;
    },
    // 반환 {via, reason}. 조용한 알림(ring false)은 디코로만 보내고 맥 알림으로 대신하지 않는다. 울림(ring)은 놓치면 안 되므로 대신 보낸다.
    notify: (message, { ring = false, key } = {}) => {
      const result = notifyUser(message, spawnSync, { home, kind: "revive", ring, ...(ring ? {} : { systemFallback: false }), ...(key ? { key, dedupWindowMs: 60 * 60 * 1000 } : {}) });
      if (result.error) console.error(`알림 실패: ${result.error}`);
      return { via: result.via, error: result.error,
        reason: result.discord?.reason ?? (result.via === "none" ? "디코 알림 설정 없음 또는 실패" : "") };
    },
    record: (entry) => { // 다리가 오류로 멈춘 적이 있으면 그 마지막 이유(시각·오류 코드)를 사건에 같이 남긴다.
      const exit = entry.target === BRIDGE_ROLE ? readBridgeExit(home) : null;
      try { appendLedger({ ...entry, ...(exit ? { lastExit: { at: exit.at, kind: exit.kind, status: exit.status, code: exit.code } } : {}), t: entry.t ?? new Date().toISOString() }, home); } catch (error) { console.error(`원장 기록 실패: ${error.message}`); } },
  };
}

// 결과 문자열을 되살리기 결과로 옮긴다. blocked/locked 접두어는 막힘, 그 밖에 시작하지 않은 것은 실패로 본다.
const reviveResult = (value) => value === "started" || value === "restored" ? "started" : value === "reused" ? "reused" : /^(blocked|locked)/.test(value ?? "") || value === "blocked" ? "blocked" : "failed";

function runUpOnce({ home, flags, auto, deferNotices }) {
  if (auto) setCleanInfraDashboard(true);   // 자동 되살리기가 만드는 대시보드만 자식 쪽 환경 고정(사람이 친 up은 그대로)
  const tmuxFloor = floor.name === "tmux";
  const baseOps = tmuxFloor ? reviveOps(home) : null;
  const ops = deferNotices ? deferNotices(baseOps) : baseOps;
  if (tmuxFloor && !auto) clearForUp(home);
  const prepared = tmuxFloor ? prepareRevive({ home, auto, ops }) : { skip: new Set(), pending: new Map(), lines: [] };
  const lines = [...prepared.lines];
  // 비서 탭 줄은 주기 전체 출력(감시기 안내 등)과 따로 "같으면 한 번"을 판정한다: 다른 줄이 끼는 주기에 같은 비서 줄이 다시 나오지 않게.
  const secretaryLines = [];
  // 자동 실행은 매분 같은 안내(접속 주소·창 안내·이미 살아 있음)를 쓰지 않는다. 바뀐 것만 남긴다.
  const log = auto ? (line) => { if (line && !/이미 살아 있음|^대시보드: http|^비서 창:|^끄기:/.test(line)) lines.push(line); } : console.log;
  const result = runUp({
    home,
    flags,
    floor,
    sessionName,
    cliPath: fileURLToPath(new URL("../cli.mjs", import.meta.url)),
    start: (argv, startFlags) => cmdStart(argv, startFlags),
    skip: prepared.skip,
    log,
    secretarySettings: freshSecretarySettings(home),
    // 1분마다 도는 자동 실행은 바뀐 것이 있을 때만 출력한다. 화면 빌드 경고는 사람이 친 up에만 낸다.
    ...(auto ? {} : { dashboardBuild }),
    ...(tmuxFloor ? {
      // 실행 모델 설정의 비서 자리 값을 입힌 결과를 한 줄로 남긴다(자동 실행은 autostart.log, 사람이 친 up은 화면).
      // 사람이 없는 자동 실행만 띄우기 직전 가드를 건다(agy 비서는 로그인 확인 뒤에만). 사람이 친 up은 가드 없이 연다.
      restoreSecretary: startNew => resumeSecretary({home, floor, startNew,
        ...(auto ? { beforeLaunch: secretaryAutoRestoreGuard } : {}),
        // 사람이 직접 친 up만 `kadan stop 비서`로 끈 비서를 같은 대화로 다시 연다. 역할 창에서 친 up과 --auto는 거절한다.
        resumeStopped: !auto && !process.env.KADAN_ROLE,
        // 첫 재개에서 탭을 못 연 이유. 자동 주기는 아래 붙이기 재시도와 같은 줄 묶음이라 같은 이유가 한 번만 남는다.
        onTab: tab => {
          const line = attachFailureLine(tab);
          if (line && auto) secretaryLines.push(line);
          else if (line) console.log(line);
        },
        openTab: tab => openSecretaryTab({home, auto, ...tab}),
        onSettings: result => {
          const line = secretarySettingsLine(result);
          if (line) log(line);
          else if (result.applied?.changed) log(`비서 실행 모델 설정 반영: ${result.applied.model} · ${result.applied.effort ?? "강도 그대로"}`);
        }}),
      startWatch: () => startWatchSession(home),
      startBridge: () => startBridgeSession(home),
    } : {}),
  });
  if (auto && prepared.pending.size) {
    lines.push(...finishRevive({ home, pending: prepared.pending, ops,
      holds: result.secretaryHold ? { 비서: result.secretaryHold } : {}, results: {
      비서: reviveResult(result.secretary), 대시보드: reviveResult(result.dashboard),
      watch: reviveResult(result.watch), 디코: reviveResult(result.bridge) } }));
  }
  if (result.secretaryError && !auto) process.exitCode = 1;
  // 사람이 끈 표시로 건너뛴 비서: 되살리는 명령을 한 번 알린다(같은 줄은 아래 changedOutput이 막는다). 손으로 다시 띄워 둔 비서면 조용하다.
  if (auto && tmuxFloor && result.secretary === "skipped" && readReviveState(home).targets?.비서?.state === "stopped"
    && !floor.alive(sessionName("비서"))) secretaryLines.push(`비서: ${STOPPED_SECRETARY}`);
  // 로티 없이 숨김으로 뜬 비서에 로티가 뜬 뒤 탭을 한 번 붙인다(자동 주기만). 실패는 기록·출력하지 않는다.
  if (auto && tmuxFloor && result.secretary === "reused") {
    try {
      const sessionOfSecretary = sessionName("비서");
      const attached = withRecoveryLock(home, "kadan-비서", () => attachHiddenSecretary({
        home, floor, session: sessionOfSecretary,
        readFastEntries: () => readSessionLatestLifecycle(home, sessionOfSecretary),
        readEntries: () => readSystemLedger(home),
        record: entry => appendLedger(entry, home) }));
      if (attached.attached) {
        secretaryLines.push(`비서 로티 탭 붙임: ${attached.rottieTerminalId}${attached.restoredFrom
          ? ` (옛 탭 ${String(attached.restoredFrom).slice(0, 8)} ${attached.oldState}를 바꿈)` : ""}`);
      }
      else { const failure = attachFailureLine(attached); if (failure) secretaryLines.push(failure); } // 같은 줄은 changedOutput이 한 번만 남긴다
    } catch { /* 복원이 진행 중이면 다음 주기에 다시 본다 */ }
  }
  // 자동 실행은 비서를 새로 띄우거나 복원했을 때만 대화 복원 정보를 갱신한다(매분 프로세스 조회를 하지 않는다).
  const refresh = auto ? ["started", "restored"].includes(result.secretary) : result.secretary !== "blocked" && result.secretary !== "skipped";
  if (tmuxFloor && refresh) {
    try {
      withRecoveryLock(home, 'kadan-비서', () => {
        for (let attempt = 0; ; attempt++) {
          try { return checkpointSecretary({home, floor, lookup: conversationLookup()}); }
          catch (error) {
            if (attempt >= 7) throw error;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
          }
        }
      });
    } catch (error) {
      // codex가 아닌 비서를 방금 새로 띄웠으면 대화가 아직 디스크에 없는 것이 정상이다(첫 입력 전 — 실행기 표의 대화 찾기가 "아직 없음"으로 거절).
      // 오류로 올리지 않고 사람에게만 한 줄 알린다. 대화가 여럿이라 못 정한 것 같은 다른 거절, 복원·재사용한 비서와 codex 비서의 실패는
      // 지금처럼 그 이유를 적어 확인 필요로 남긴다(사람이 친 up은 종료 코드 1).
      if (result.secretary === "started" && error?.conversationAbsent === true) {
        if (!auto) console.log("비서 대화 복원 정보는 첫 대화 뒤에 저장된다(대화가 아직 없다) — 첫 대화 뒤 kadan up을 한 번 더 친다");
      } else {
        lines.push(`비서 대화 복원 정보 저장 확인 필요: ${error.message}`);
        if (!auto) { console.error(`비서 대화 복원 정보 저장 확인 필요: ${error.message}`); process.exitCode = 1; }
      }
    }
  }
  // 손상 상태는 prepareRevive가 이미 한 번 알렸다. 출력 중복 기록으로 손상 파일에 쓰지 않는다.
  if (auto) {
    const shown = prepared.corrupt ? [...lines, ...secretaryLines]
      : [...changedOutput(home, lines), ...changedOutput(home, secretaryLines, "lastSecretaryOutput")];
    for (const line of shown) console.log(`[${new Date().toISOString()}] ${line}`);
  }
}

// 감시기·다리 세션은 프로세스가 죽어도 마지막 화면이 남게 한다(2026-10-16). `up`이 그 화면을 저장하고 치운 뒤 다시 띄운다.
const KEEP_DEAD_PANE = (session) => [";", "set-option", "-t", `=${session}:`, "remain-on-exit", "on"];

// 감시기는 역할이 아니라 원장 기록 없이 tmux 세션 kadan-watch에서 돈다(사람이 띄우던 방식 그대로).
export function startWatchSession(home) {
  const session = sessionName("watch");
  const node = process.execPath, cli = fileURLToPath(new URL("../cli.mjs", import.meta.url));
  const env = ["-e", `KADAN_HOME=${home}`, "-e", paneSocketEnv(), ...(process.env.KADAN_SOCKET ? ["-e", `KADAN_SOCKET=${process.env.KADAN_SOCKET}`] : [])];
  return ensureWatch({
    profileExists: () => fs.existsSync(defaultProfilePath(home)),
    running: () => readWatchProcesses(spawnSync, watchProcessName(home)),
    alive: () => floor.alive(session),
    create: () => {
      const result = tmux(["new-session", "-d", "-s", session, "-c", fileURLToPath(new URL("../..", import.meta.url)), ...env, wrapInfraEnv(`'${node}' '${cli}' watch`), ...KEEP_DEAD_PANE(session)]);
      if (result.status !== 0) throw new Error((result.stderr || "tmux new-session 실패").trim());
    },
  });
}

// 디코 다리도 감시기처럼 원장 start 기록 없이 tmux 세션 kadan-디코에서 돈다. 환경은 경로·시험용 값만 넘긴다(비밀값은 파일에서 읽는다).
const BRIDGE_ENV = ["KADAN_SOCKET", "KADAN_NOTIFY", "KADAN_DISCORD_API_BASE", "KADAN_SECRET_DISCORD_FILE", "KADAN_SECRET_DISCORD_BOT_FILE"];
function bridgeDeps(home) {
  const session = sessionName(BRIDGE_ROLE);
  return {
    configured: () => {
      const bot = loadSecret(process.env, home, "discord-bot");
      if (!bot.values && bot.source !== "broken" && !bot.error) return "no-secret";
      try { loadChatConfig(process.env, home); return "ok"; } catch (error) { return `bad-config: ${error.message}`; }
    },
    lockInfo: () => watchLockInfo(home),
    owned: (pid) => {
      const pane = floor.list().find((item) => item.session === session)?.pid;
      if (pane == null) return false;
      // 잠금 주인이 세션의 pane 프로세스이거나 그 자손인지(셸이 node를 exec하면 같고, 아니면 자손)
      let cur = pid;
      for (let depth = 0; depth < 8 && cur > 1; depth++) {
        if (String(cur) === String(pane)) return true;
        const r = spawnSync("ps", ["-o", "ppid=", "-p", String(cur)], { encoding: "utf8" });
        cur = Number(String(r.stdout).trim());
      }
      return false;
    },
    alive: () => floor.alive(session),
  };
}

// 감시 순회용 읽기 전용 확인. 세션을 만들지 않는다.
export function readBridgeStatus(home) { return bridgeStatus(bridgeDeps(home)); }

function startBridgeSession(home) {
  const session = sessionName(BRIDGE_ROLE);
  const node = process.execPath, cli = fileURLToPath(new URL("../cli.mjs", import.meta.url));
  const env = ["-e", `KADAN_HOME=${home}`, "-e", paneSocketEnv(), ...BRIDGE_ENV.filter((k) => process.env[k]).flatMap((k) => ["-e", `${k}=${process.env[k]}`])];
  return ensureBridge({
    ...bridgeDeps(home),
    create: () => {
      const result = tmux(["new-session", "-d", "-s", session, "-c", fileURLToPath(new URL("../..", import.meta.url)), ...env,
        wrapNoTmux(`'${node}' '${cli}' discord watch --to-mail`), ...KEEP_DEAD_PANE(session)]);
      if (result.status !== 0) throw new Error((result.stderr || "tmux new-session 실패").trim());
    },
  });
}

// 앱·터미널에서 이야기하던 AI 대화를 복제해 카단 감독 세션으로 이어 연다(2026-10-06 [kyle]).
// kadan take(옛 이름 promote·adopt): 이름·프로필·상위·모델을 take-plan.mjs가 정한 뒤 같은 옮기기 본체(runAdopt)를 부른다(2026-12-11).
// --profile solo: 카단 밖 대화를 자유 세션으로 들인다(take-plan.mjs resolveSoloTake). 슈퍼감독 조회·상위·승격 판정을 타지 않는다.
// 이 데이터가 10배면? 원장은 지금 take처럼 한 번 읽고(크기에 비례), solo일 때만 카드 요약·업무 목록을 한 번씩 더 읽는다. 상주 경로에는 더하지 않는다.
// stopRole(role-stop.mjs): 자유 세션(solo) 승격의 인수 확인이 원본을 끌 때 쓴다. cli.mjs가 넘긴다 — 이 파일이 role-stop.mjs를 직접
// 불러오면 import 순환(이 파일 ↔ commands/restart.mjs)에 들어간다. 넘겨받지 못하면 원본을 끄지 않고 남긴다.
export function cmdTake(argv, flags, {stopRole = null} = {}) {
  if (flags.help) {
    console.log('카단으로 승격 (take): 하던 대화를 기억째 카단으로 이어가기. 옛 이름 `kadan promote`·`kadan adopt`도 같다.');
    console.log('kadan take [이름] [--model <모델>] [--profile conductor|super|solo] [--parent @user|<역할>] [--resume <대화ID> --harness claude|codex|agy|omo]');
    console.log('  이 레포 슈퍼감독이 없으면 <레포>-슈퍼감독으로, 하나 있으면 그 아래 <레포>-감독으로 옮긴다. --model을 빼면 실행 모델 설정의 기본값(같은 실행기일 때만)');
    console.log('kadan take [이름] --from <solo역할>   자유 세션(solo)을 감독·슈퍼감독으로 승격한다(claude·codex). 그 자유 세션 창 안에서는 --from 없이 kadan take');
    console.log('  대화를 복제해 새 이름의 창을 열고, 새 감독이 인수를 확인하고 원래 창이 쉬고 있음이 확인될 때에만 원래 창을 끈다. 아니면 그대로 두고 이유를 알린다');
    console.log('kadan take [이름] --profile solo   카단 밖 대화를 자유 세션(solo)으로 옮긴다(claude·codex). 이름은 <레포>-solo-N 자동, 상위·조직 규칙 없음');
    console.log('  --model을 빼면 kadan solo로 같은 실행기에서 마지막에 고른 모델. 새 창이 인수를 확인하고 원래 탭을 로티에서 찾았을 때만 그 탭을 닫는다. 못 찾으면 그대로 둔다');
    console.log('kadan take accept <인수ID> --summary <이어받은 목표·승인 범위와 다음 행동>');
    console.log('kadan take status <인수ID>');
    return;
  }
  const home = ledgerHome();
  // 비서가 자유 세션을 새 감독으로 읽지 않게 프로필을 함께 넘긴다. accept는 새 창 안에서 부르므로 그 창의 프로필 환경값을 본다.
  const noticeProfile = argv[0] === 'accept' ? process.env.KADAN_ROLE_PROFILE : flags.profile;
  const notice = details => {
    try {
      const receipt = notifyAdoption(home, {profile: noticeProfile, ...details});
      console.log(`비서 우편함에 확인 요청 저장: ${receipt.mailId}`);
    } catch { console.error('비서 확인 요청 저장 실패. 원본 탭을 보존하고 직접 상태를 확인하세요.'); }
  };
  let role = argv[0];
  try {
    if (argv[0] === 'status') {
      console.log(JSON.stringify(transferStatus(home, argv[1]), null, 2));
      return;
    }
    if (argv[0] === 'accept') {
      const result = acceptTransfer({home, id: argv[1], flags, floor,
        stopSolo: options => stopPromotedSolo({...options, stop: stopRole, confirmIdle: confirmIdleScreen, lookup: conversationLookup()})});
      console.log(JSON.stringify(result, null, 2));
      if (['close-failed', 'remove-failed', 'solo-window-incomplete'].includes(result.source)) process.exitCode = 1;
      return;
    }
    // 창 설정 확인은 이름·모델을 정하기 전에 한다(origin/main과 같은 자리): 손상 설정은 다른 오류보다 먼저 WINDOW_SETTING_CORRUPT로 멈춘다.
    // 값이 붙은 잘못된 --hidden(뒤에서 사용법 오류)은 숨김으로 보지 않아 이 확인을 건너뛰지 않는다.
    if (floor.name === "tmux" && flags.hidden !== true) requireWindowChoice();
    const detect = (env, harness) => detectForAdopt(env, harness, findAgyConversation);
    const readSettingsOnce = () => readRunnerSettings(home);
    let entries;
    try { entries = readLedger(home); }
    catch (error) { throw Object.assign(new Error(`원장을 읽지 못했다: ${error.message}`), {code: ADOPT_USAGE}); }
    // 자유 세션(solo) 승격인가: 그 solo 창 안에서 부른 kadan take, 또는 밖에서 --from <solo역할>(take accept·status는 위에서 이미 돌아갔다).
    // 승격이면 원본의 다섯 값을 먼저 고정하고(solo-promote.mjs), 하나라도 다르거나 확인하지 못하면 세션을 만들기 전에 사용법 거절로 끝낸다.
    // --profile solo는 승격이 아니다: 카단 역할 안·--from·--parent를 승격 판정보다 먼저 거절하고, 슈퍼감독 조회도 하지 않는다.
    const solo = flags.profile === SOLO_PROFILE;
    if (solo) assertSoloTakeAllowed({flags, caller: process.env.KADAN_ROLE, entries});
    const promoting = solo ? null : promoteRequest({flags, caller: process.env.KADAN_ROLE, entries});
    const alive = name => floor.alive(name);
    const plan = solo ? null : planSuper({cwd: process.cwd(), home, entries, alive, livePid: name => floor.pid(name)});
    const resolved = resolveTake({argv, flags, plan, entries, alive, sessionName, env: process.env, detect, readSettings: readSettingsOnce,
      solo: solo ? {cwd: process.cwd(), home, readLast: () => readSoloLast(home),
        records: () => ({hierarchy: readActiveHierarchyStrict(entries),
          cards: new CardStore(home).listSummaries(), works: new WorkStore(home).listLatest()})} : null,
      promote: promoting && {
        fix: () => fixSoloSource({...promoting, entries, floor, sessionName, readSettings: readSettingsOnce, lookup: conversationLookup()}),
        model: options => promoteModel({flags, readSettings: readSettingsOnce, ...options}),
      }});
    role = resolved.role;
    // --from은 원본을 고르는 값이라 옮기기 본체에는 넘기지 않는다.
    const {from: _from, ...takeFlags} = resolved.flags;
    flags = takeFlags;
    const promoted = resolved.source ?? null;
    // 밖에서 대화 번호로 가리킨 대화가 살아 있는 solo의 것이면 들이지 않는다(solo-take.mjs). 세션을 만들기 전이다.
    // 승격은 원본 solo를 이미 고정했으므로 이 대조를 하지 않는다(자기 대화를 스스로 거절하게 된다).
    const outside = promoted ? null : soloTakeOutsideRefusal({entries, conversation: resolved.conversation, alive, sessionName,
      floorName: floor.name, readSettings: readSettingsOnce, lookup: conversationLookup()});
    if (outside) throw Object.assign(new Error(outside), {code: ADOPT_USAGE});
    const brief = promoteBriefSender({floor, sendGuarded: guardedSend, lastStart: session => latestStartOf(session),
      retry: briefRetryOptions(), lateAutopilot: ({role, roleProfile}) => lateAutopilotFor({role, roleProfile, via: 'promote'})});
    // 자유 세션은 늘 새 세션이다: 만들기 바로 앞에서 모델을 지금 설정으로 다시 검사하고, 그사이 이름이 쓰이기 시작했으면 남의 창에 붙지 않고 멈춘다.
    const startSolo = (startArgv, startFlags) => {
      const {harness, effort} = resolved.conversation;
      assertSoloTakeChoice({runner: harness, model: flags.model, effort: flags.effort ?? effort, readSettings: readSettingsOnce});
      try { return cmdStart(startArgv, startFlags, {createOnly: true, unusedOnly: resolved.autoNamed}); }
      catch (error) {
        if (error?.code !== SESSION_EXISTS) throw error;
        throw Object.assign(new Error(`${role}은(는) 방금 다른 곳에서 쓰기 시작한 이름이다 — 다시 쳐라`), {code: ADOPT_USAGE});
      }
    };
    runAdopt({
      role, flags, floor, sessionName,
      // 대화는 resolveTake가 이미 정했다. 같은 대화를 다시 감지하지 않고 그대로 넘긴다.
      detect: () => resolved.conversation,
      readRunnerSettings: readSettingsOnce,
      ...(promoted ? {promotion: {role: promoted.soloSource.role, unread: soloUnreadCount(entries, promoted.soloSource.role)}} : {}),
      inherit: conversation => {
        const cwd = process.cwd();
        // 자유 세션 승격: 권한 물려받기와 실행 권한 옵션 검사는 solo-promote.mjs promoteInherit이 한다(로티 탭 직접 닫기는 쓰지 않는다).
        if (promoted) return promoteInherit({conversation, source: promoted, cwd});
        // agy·omo는 새 창의 대화 ID·권한을 확인할 길이 없어 권한은 기본값으로 열고 원본 탭은 닫지 않는다.
        if (ADOPT_UNCHECKED_HARNESSES.includes(conversation.harness)) {
          const opened = conversation.harness === 'agy' ? '' : ' 기본 권한으로 열고';
          return {permissions: {args: []}, unsupported: `${conversation.harness}는 권한·원본 탭을 확인할 수 없어${opened} 원본 탭은 닫지 않습니다. 원본 탭은 직접 닫으세요.`};
        }
        const file = conversationFile({...conversation, cwd});
        const sourceConversation = {...conversation, cwd, file};
        const permissions = readConversationPermissions(file, conversation.harness);
        if (conversation.harness === 'claude' && permissions.sessionId !== conversation.id) {
          throw new Error('원본 대화의 현재 권한 기록을 확인하지 못했습니다.');
        }
        if (conversation.harness === 'claude') checkLaunchPermissions(sourceAgent({conversation: sourceConversation}));
        let source = null, sourceWarning;
        try { source = captureSource({conversation: sourceConversation}); }
        catch (error) { sourceWarning = error.message; }
        return {conversation: {...conversation, cwd, file}, permissions, source, sourceWarning};
      },
      prepare: options => (ADOPT_UNCHECKED_HARNESSES.includes(options.conversation.harness) ? null : prepareTransfer({home, floor, ...options})),
      notice,
      monitor: id => startAdoptMonitor(home, id),
      // 첫 안내는 cmdStart 직후 고정한 세대에만 보내고, 사람 최근 입력 보류면 보호 시간 뒤 제한 재시도한다(start-brief.mjs).
      start: brief.startWith(cmdStart, sessionName),
      send: brief.send,
      ...(solo ? {start: brief.startWith(startSolo, sessionName)} : {}),
    });
  } catch (error) {
    if (argv[0] !== 'status' && error.code !== ADOPT_USAGE) notice({id: error.adoptionId || (argv[0] === 'accept' ? argv[1] : undefined),
      role: takeNoticeRole({sub: argv[0], role, caller: process.env.KADAN_ROLE}), reason: error.message});
    die(error.message, 2);
  }
}

// 로그인 때와 60초마다 `kadan up --hidden --auto`를 창 없이 실행하는 macOS LaunchAgent(2026-10-06 [kyle], 주기는 2026-10-16). KeepAlive는 쓰지 않는다.
export function cmdAutostart(argv, flags = {}) {
  if (flags.help) return console.log(AUTOSTART_USAGE);
  if (process.platform !== "darwin") die("autostart는 macOS LaunchAgent용이다");
  try {
    const result = autostartCommand(argv[0], { home: ledgerHome(), cli: fileURLToPath(new URL("../cli.mjs", import.meta.url)) });
    if (argv[0] === "show") { console.log(`# ${result.file} (${result.installed ? "설치돼 있음" : "아직 없음"})`); console.log(result.content); return; }
    console.log(JSON.stringify(result, null, 2));
    if (argv[0] === "status" && result.stale?.length) {
      console.error(`경고: 자동 시작 설정이 낡았다 — 쓸 수 없는 경로: ${result.stale.map(describeStale).join(", ")}. 다시 만들기: ${result.fix}`);
      process.exitCode = 1;
    }
  } catch (error) { die(error.message, 2); }
}
