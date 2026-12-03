// Why: 슈퍼감독·감시 AI·시니어·설명 AI·비서 다섯 자리를 프리셋 밖 "기계 공통"(설정 파일의 machine 칸)으로 옮기는 일은 운영 설정을
// 한 번 고치는 일이다. 읽기·쓰기·화면 코드가 machine 칸을 알게 된 뒤, 누가·왜 나눴는지 남는 명시 명령 하나로만 한다
// (2026-12-03 [kyle] 승인. 자동 이주는 누구의 명령도 아닌 쓰기가 되고 revision·이유 계약을 건너뛴다).
//
//   kadan runners migrate --dry-run                                   무엇이 어디로 가는지와 앞선 조건만 낸다(읽기)
//   kadan runners migrate --revision N --reason <이유> [--quote <원문>]        이주
//   kadan runners migrate --undo --revision N --reason <이유> [--quote <원문>] 되돌리기
//
// 규칙
// - 누가: 사람은 --reason만. 역할 세션은 Autopilot이 꺼져 있어도 --quote(kyle 원문)가 있어야 하고, 그 역할의 마지막 시작 기록
//   프로필이 super가 아니면 거절한다. 원문은 다른 runners 쓰기와 같은 칸(quote·viaChat)으로 사건에 남는다(runners-command.mjs).
// - 앞선 조건(하나라도 안 맞으면 저장 전에 거절): 비교 모드 꺼짐 / 지금 살아 있는 감시기가 machine을 읽는 코드로 떠 있음 /
//   살아 있는 대시보드가 machine 저장을 아는 코드로 떠 있음. 옛 코드로 떠 있는 감시기는 이주 뒤 감시 AI 모델을 말없이 바꾸고,
//   옛 화면은 다섯 자리를 저장하지 못한다. 꺼져 있는 것은 통과한다(옛 코드가 돌고 있지 않다).
// - 이주는 저장 한 번이다: 활성 프리셋의 다섯 자리와 대체 후보를 machine으로 옮기고 **모든 프리셋**에서 다섯 자리와 그 대체 후보를
//   지운다. 활성 프리셋 값을 쓰는 이유는 지금 실제로 쓰이는 값이 그것뿐이라 동작이 바뀌지 않기 때문이다.
// - 쓰기 전에 원본을 runner-settings.before-machine.r<N>.json(권한 600)으로 남긴다. 참고용이다 — 통째로 덮어쓰지 않는다
//   (이주 뒤 저장한 프리셋·모델 등록·즐겨찾기·revision이 함께 되돌아간다).
// - 되돌리기(--undo)는 **지금의** machine 값을 모든 프리셋에 다시 적고 machine을 지운다. 이주 뒤 기계 공통에서 고친 값이 실리고,
//   기계 공통에서 비운 자리는 프리셋에서도 비운다(있는 값만 덮으면 옛 값이 되살아난다). 되돌린 파일은 옛 코드도 읽으므로
//   감시기·대시보드 확인은 하지 않는다(코드는 옛것인데 파일에 machine이 남은 경우의 탈출구다).
// - 다시 치면: 이미 나뉘어 있으면 "바뀐 것 없음". 프리셋에 다섯 자리 값이 다시 생겼으면(옛 코드가 쓴 경우) 그것만 지운다.
//   파일은 바뀌었는데 원장 기록이 실패한 틈은 다시 실행으로 메운다: 빠진 사건을 채우고 revision은 그대로 둔다.
// 원장이 10배면: 조건 확인이 시스템 영역의 start·watch-cycle·runner-settings 사건을 한 번 읽는다(SQL이 종류로 거르지만 색인이
// 없어 시스템 영역 행 수에 비례). 사람이 드물게 치는 단발 명령이라 그대로 둔다.
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {isUserActor} from './actors.mjs';
import {runnersMigrateDryRun} from './autopilot-guard.mjs';
import {lastStartFor, sessionName} from './cli-basics.mjs';
import {COMPARE_OFF_HINT} from './compare-policy.mjs';
import {readRecoveryLedger} from './ledger.mjs';
import {DASHBOARD_ROLE, dashboardCommand} from './quickstart.mjs';
import {change, lockedSettings, readSettings, settingsPath} from './runner-settings.mjs';
import {
  MACHINE_FALLBACK_ROLES, MACHINE_ROLES, MIGRATE_DASHBOARD_LEVEL, MIGRATE_WATCH_LEVEL, assertMachineShape, hasMachine, slotsLevelOf,
} from './runner-slots.mjs';
import {cycleStatus} from './watch-cycle.mjs';
import {readWatchProcesses} from './watch-overview.mjs';
import {watchProcessName} from './watch-system.mjs';

const SUMMARY_PATH = '/api/dashboard/summary';
export const backupPath = (home, revision) => path.join(home, `runner-settings.before-machine.r${revision}.json`);

// 한 벌(source)에서 names 가운데 값이 있는 칸만. 목록 칸은 빈 목록을 값 없음으로 본다(nonEmpty).
const pick = (source, names, nonEmpty = false) => Object.fromEntries(names
  .filter(name => source?.[name] != null && !(nonEmpty && Array.isArray(source[name]) && !source[name].length))
  .map(name => [name, source[name]]));
// 이 프리셋에 든 기계 공통 자리의 값과 대체 후보(지울 것). 시니어·비서의 대체 후보 칸이 손으로 남아 있어도 함께 센다.
const fiveOf = preset => ({roles: pick(preset?.roles, MACHINE_ROLES), fallback: pick(preset?.fallback, MACHINE_ROLES)});
const hasAny = part => Object.keys(part.roles).length + Object.keys(part.fallback).length > 0;
// machine 칸이 될 한 벌: 다섯 자리의 값과, 대체 후보를 둘 수 있는 세 자리의 비지 않은 목록.
const machineSet = source => ({roles: pick(source?.roles, MACHINE_ROLES), fallback: pick(source?.fallback, MACHINE_FALLBACK_ROLES, true)});
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const removedOf = settings => Object.fromEntries(Object.entries(settings.presets).map(([name, preset]) => [name, fiveOf(preset)]).filter(([, part]) => hasAny(part)));

// 이주가 할 일(쓰지 않는 계산): machine이 될 값, 프리셋마다 지울 값, 활성 프리셋과 달라 파일에서 사라지는 값.
export function migratePlan(settings) {
  const active = settings.presets[settings.activePreset];
  const machine = machineSet(active);
  const removed = removedOf(settings);
  const differs = Object.entries(removed).filter(([name]) => name !== settings.activePreset).flatMap(([name, part]) => [
    ...Object.entries(part.roles).filter(([role, value]) => !same(value, active.roles?.[role])).map(([role, value]) => ({preset: name, slot: role, value})),
    ...Object.entries(part.fallback).filter(([role, list]) => !same(list, active.fallback?.[role] ?? [])).map(([role, value]) => ({preset: name, slot: `${role} 대체 후보`, value})),
  ]);
  return {from: {preset: settings.activePreset, revision: settings.revision}, machine, removed, differs};
}

// 대시보드 요약 응답을 127.0.0.1의 그 포트에서 읽는다. runners 명령은 결과를 바로 내는 동기 명령이라, 읽기는 자식 프로세스 하나가
// 하고 여기서 끝날 때까지 기다린다. 연결 실패·HTTP 오류·JSON이 아닌 응답은 던진다.
const SUMMARY_READER = `fetch('http://127.0.0.1:' + process.argv[1] + process.argv[2], {signal: AbortSignal.timeout(4000)})
  .then(async response => { if (!response.ok) throw new Error('HTTP ' + response.status); process.stdout.write(JSON.stringify(await response.json())); })
  .catch(error => { process.stderr.write(String(error?.cause?.code ?? error?.message ?? error)); process.exit(1); });`;
export function readDashboardSummary(port) {
  if (!/^\d+$/.test(String(port))) throw new Error(`대시보드 요약 응답을 읽지 못했다: 포트가 숫자가 아니다`);
  const result = spawnSync(process.execPath, ['-e', SUMMARY_READER, String(port), SUMMARY_PATH], {encoding: 'utf8', timeout: 8000, maxBuffer: 8 * 1024 * 1024});
  if (result.status !== 0 || result.error)
    throw new Error(`대시보드 요약 응답을 읽지 못했다(127.0.0.1:${port}${SUMMARY_PATH}): ${String(result.stderr ?? '').trim() || result.error?.message || '응답 없음'}`);
  return JSON.parse(result.stdout);
}

// 바깥 상태를 읽는 길(시험은 가짜를 넣는다). floor가 없으면 대시보드 세션을 알 수 없으므로 "모름"으로 거절한다 — 없음으로 치지 않는다.
function defaultDeps(home, floor) {
  return {
    now: Date.now(),
    watchProcesses: () => readWatchProcesses(spawnSync, watchProcessName(home)),
    dashboard: {
      alive: () => { if (!floor) throw new Error('세션 바닥을 받지 못했다'); return floor.alive(sessionName(DASHBOARD_ROLE)); },
      read: () => readDashboardSummary(dashboardCommand({home, cliPath: ''}).port),
    },
  };
}

const ok = reason => ({ok: true, reason});
const no = reason => ({ok: false, reason});

// 누가 치나. 역할 세션인지는 다른 runners 쓰기의 원문 규칙과 같은 기준(사람으로 인정하는 이름이 아닌 by)으로 본다.
function whoCheck({by, flags, entries, dryRun}) {
  if (isUserActor(by)) return ok('사람이 직접 친다 — 원문 없이 --reason만 필요하다');
  if (!dryRun && !(typeof flags.quote === 'string' && flags.quote.trim()))
    return no('역할 세션은 --quote "<kyle 원문>"이 있어야 이주·되돌리기를 친다(Autopilot이 꺼져 있어도)');
  const start = lastStartFor(sessionName(by), entries());
  if (!start) return no(`역할 ${by}의 시작 기록이 없다 — 이주·되돌리기는 사람이나 슈퍼감독만 친다`);
  if (start.roleProfile !== 'super')
    return no(`이주·되돌리기는 사람이나 슈퍼감독만 친다 — ${by}의 마지막 시작 기록 프로필은 ${start.roleProfile ?? '없음'}이다`);
  return ok(`슈퍼감독 역할 ${by}${dryRun ? ' — 실제로 칠 때는 --quote "<kyle 원문>"이 필요하다' : ''}`);
}

const compareCheck = settings => settings.compare?.enabled
  ? no(`비교 모드가 켜져 있어 프리셋의 값을 고칠 수 없다 — ${COMPARE_OFF_HINT}`) : ok('비교 모드 꺼짐');

// 지금 살아 있는 감시기(PID·시작 시각)의 주기 기록에 "machine을 읽는다" 표시가 있어야 한다. 다른 PID가 예전에 남긴 표시로는 통과하지 않는다.
function watchCheck({deps, entries}) {
  let processes;
  try { processes = deps.watchProcesses(); }
  catch (error) { return no(`감시기 프로세스를 확인하지 못했다(${error.message}) — 감시기 상태를 확인한 뒤 다시`); }
  if (!processes.length) return ok('감시기 없음 — 옛 코드로 떠 있는 감시기가 없다');
  if (processes.length > 1) return no(`감시기가 ${processes.length}개 떠 있다 — 하나만 남긴 뒤 다시`);
  const [worker] = processes;
  if (!Number.isFinite(Date.parse(worker.startedAt))) return no(`감시기(PID ${worker.pid})의 시작 시각을 읽지 못했다 — 어느 주기 기록이 이 감시기의 것인지 알 수 없다`);
  const status = cycleStatus(entries(), worker, deps.now);
  if (status.state === 'starting') return no(`감시기(PID ${worker.pid})가 방금 떴다(첫 주기 기록 대기) — 잠시 뒤 다시`);
  if (!status.settings) return no(`지금 살아 있는 감시기(PID ${worker.pid})의 주기 기록 없음 — ${status.reason ?? '옛 코드이거나 기록 실패'}. kadan restart watch 뒤 다시`);
  const level = slotsLevelOf(status.settings.runtime);
  if (level < MIGRATE_WATCH_LEVEL)
    return no(`감시기(PID ${worker.pid})가 기계 공통(machine)을 읽는 코드로 떠 있다는 표시가 없다 — 옛 코드다. kadan restart watch 뒤 다시`);
  return ok(`감시기 PID ${worker.pid} — 기계 공통 단계 ${level}`);
}

// 살아 있는 대시보드의 요약 응답(runtime.runnerSlots)이 이주에 필요한 단계 이상이어야 한다. "살아 있음"은 대시보드 세션의 유무다.
function dashboardCheck({deps}) {
  let alive;
  try { alive = deps.dashboard.alive(); }
  catch (error) { return no(`대시보드 세션을 확인하지 못했다(${error.message})`); }
  if (!alive) return ok('대시보드 꺼짐 — 옛 코드로 떠 있는 대시보드가 없다');
  let summary;
  try { summary = deps.dashboard.read(); }
  catch (error) { return no(`대시보드 요약 응답을 읽지 못했다 — ${error.message}`); }
  if (summary === null || typeof summary !== 'object') return no('대시보드 요약 응답을 읽지 못했다 — JSON 객체가 아니다');
  const level = slotsLevelOf(summary.runtime);
  if (level < MIGRATE_DASHBOARD_LEVEL)
    return no(`대시보드가 기계 공통 저장을 아는 코드로 떠 있지 않다(단계 ${level}, 필요한 단계 ${MIGRATE_DASHBOARD_LEVEL}) — 화면 빌드와 kadan restart 대시보드 뒤 다시`);
  return ok(`대시보드 기계 공통 단계 ${level}`);
}

const SKIPPED = ok('되돌리기는 확인하지 않는다 — 되돌린 파일은 옛 코드도 읽는다');
const NOTHING = '바뀐 것 없음';
const migrateEvents = entries => entries.filter(entry => entry?.kind === 'runner-settings' && (entry.action === 'migrate' || entry.action === 'migrate-undo'));

// 원본을 백업 파일로 남긴다(원본 바이트 그대로, 권한 600). 같은 revision의 백업이 이미 있으면 덮어쓰지 않는다.
function writeBackup(home, revision) {
  const file = backupPath(home, revision);
  try { fs.writeFileSync(file, fs.readFileSync(settingsPath(home)), {mode: 0o600, flag: 'wx'}); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  return file;
}

export function runMigrate(home, {flags = {}, by, record, floor, deps} = {}) {
  if (flags['dry-run'] !== undefined && flags['dry-run'] !== true) throw new Error('--dry-run은 값 없이 쓴다');
  if (flags.undo !== undefined && flags.undo !== true) throw new Error('--undo는 값 없이 쓴다');
  const dryRun = runnersMigrateDryRun(flags), undo = flags.undo === true;
  const settings = readSettings(home);
  if (!settings) throw new Error('실행 모델 설정이 없다 — kadan runners init 먼저');
  const base = defaultDeps(home, floor);
  const outer = {...base, ...deps, dashboard: {...base.dashboard, ...deps?.dashboard}};
  let read;
  const entries = () => read ??= (deps?.entries ? deps.entries() : readRecoveryLedger(home, ['start', 'watch-cycle', 'runner-settings']));
  const checks = {who: whoCheck({by, flags, entries, dryRun}), compare: compareCheck(settings),
    watch: undo ? SKIPPED : watchCheck({deps: outer, entries}), dashboard: undo ? SKIPPED : dashboardCheck({deps: outer})};
  const ready = Object.values(checks).every(check => check.ok);
  const machineNow = hasMachine(settings) ? {roles: settings.machine.roles, fallback: settings.machine.fallback ?? {}} : null;

  if (dryRun) {
    const plan = undo
      ? (machineNow ? {machine: machineNow, presets: Object.keys(settings.presets)} : {note: `${NOTHING} — 이 설정에는 machine 칸이 없다`})
      : machineNow ? {machine: machineNow, removed: removedOf(settings), note: Object.keys(removedOf(settings)).length
        ? '이미 나뉘어 있다 — 프리셋에 다시 생긴 기계 공통 자리 값만 지운다' : `${NOTHING} — 이미 기계 공통 자리로 나뉘어 있다`}
        : migratePlan(settings);
    return {dryRun: true, undo, revision: settings.revision, activePreset: settings.activePreset, plan, checks, ready};
  }
  const failed = Object.values(checks).find(check => !check.ok);
  if (failed) throw new Error(failed.reason);
  const meta = {revision: flags.revision, by, reason: flags.reason, record};
  // 사건이 빠진 틈을 메운다: 설정은 건드리지 않고(revision 그대로) 사건만 남긴다. 다시 만든 사건임을 refilled로 표시한다.
  const refill = build => lockedSettings(home, () => {
    if (!flags.reason?.trim()) throw new Error('이유가 필요하다 (--reason)');
    const current = readSettings(home);
    record({kind: 'runner-settings', by, reason: flags.reason.trim(), scope: 'machine', refilled: true, ...build(current)});
    return {refilled: true, revision: current.revision};
  });

  if (undo) {
    if (!machineNow) {
      // 되돌린 흔적은 파일에 남지 않는다. 원장의 마지막 이주 계열 사건이 이주(migrate)인데 파일에 machine이 없으면 되돌리기 사건이 빠진 것이다.
      if (migrateEvents(entries()).at(-1)?.action === 'migrate') {
        return refill(current => {
          const five = machineSet(current.presets[current.activePreset]);
          return {action: 'migrate-undo', revision: current.revision, before: five, after: five, presets: Object.keys(current.presets)};
        });
      }
      throw new Error(`${NOTHING} — 이 설정에는 machine 칸이 없다(되돌릴 것이 없다)`);
    }
    const next = change(home, {...meta, action: 'migrate-undo'}, draft => {
      if (!hasMachine(draft)) throw new Error(`${NOTHING} — 이 설정에는 machine 칸이 없다(되돌릴 것이 없다)`);
      assertMachineShape(draft.machine);
      const five = {roles: draft.machine.roles, fallback: draft.machine.fallback ?? {}};
      for (const preset of Object.values(draft.presets)) {
        // 기계 공통에 값이 있으면 그 값을, 비어 있으면 비운다(프리셋에 남아 있던 옛 값이 되살아나지 않게).
        for (const role of MACHINE_ROLES) {
          if (five.roles[role] != null) preset.roles[role] = structuredClone(five.roles[role]); else delete preset.roles[role];
          if (preset.fallback) delete preset.fallback[role];
        }
        for (const role of MACHINE_FALLBACK_ROLES)
          if (five.fallback[role]?.length) preset.fallback = {...preset.fallback, [role]: structuredClone(five.fallback[role])};
      }
      const from = draft.machine.migratedFrom ?? null;
      delete draft.machine;
      return {scope: 'machine', before: five, after: five, presets: Object.keys(draft.presets), ...(from ? {from} : {})};
    });
    return {undone: true, revision: next.revision, presets: Object.keys(next.presets)};
  }

  if (machineNow && !Object.keys(removedOf(settings)).length) {
    // 이미 나뉘어 있다. 이주로 만든 machine인데(migratedFrom) 그 이주 사건이 원장에 없으면 채운다.
    const from = settings.machine.migratedFrom;
    const recorded = from && migrateEvents(entries()).some(entry => entry.action === 'migrate' && entry.revision === from.revision + 1);
    if (from && Number.isInteger(from.revision) && !recorded) {
      return refill(current => {
        // 지운 값은 백업 파일에서 다시 만든다. 백업을 못 읽으면 지운 값 없이 남긴다(removed: null).
        let plan = null;
        try { plan = migratePlan(JSON.parse(fs.readFileSync(backupPath(home, from.revision), 'utf8'))); } catch { /* 백업 없음 */ }
        const five = {roles: current.machine.roles, fallback: current.machine.fallback ?? {}};
        return {action: 'migrate', revision: from.revision + 1, from: {preset: from.preset, revision: from.revision},
          before: plan?.machine ?? five, after: plan?.machine ?? five, removed: plan?.removed ?? null, differs: plan?.differs ?? null,
          ...(plan ? {backup: path.basename(backupPath(home, from.revision))} : {})};
      });
    }
    throw new Error(`${NOTHING} — 이미 기계 공통 자리로 나뉘어 있다`);
  }

  let backup = null;
  const next = change(home, {...meta, action: 'migrate'}, draft => {
    const removed = removedOf(draft);
    const strip = () => {
      for (const preset of Object.values(draft.presets)) {
        for (const role of MACHINE_ROLES) { delete preset.roles[role]; if (preset.fallback) delete preset.fallback[role]; }
      }
    };
    if (hasMachine(draft)) {
      // 다시 치기: machine 값은 건드리지 않고 프리셋에 다시 생긴 다섯 자리 값만 지운다.
      assertMachineShape(draft.machine);
      if (!Object.keys(removed).length) throw new Error(`${NOTHING} — 이미 기계 공통 자리로 나뉘어 있다`);
      strip();
      const five = {roles: draft.machine.roles, fallback: draft.machine.fallback ?? {}};
      return {scope: 'machine', before: five, after: five, removed, cleanup: true};
    }
    const plan = migratePlan(draft);
    backup = writeBackup(home, draft.revision);
    strip();
    draft.machine = {...plan.machine, migratedFrom: {...plan.from, at: new Date(outer.now).toISOString()}};
    return {scope: 'machine', from: plan.from, before: plan.machine, after: plan.machine, removed: plan.removed, differs: plan.differs,
      backup: path.basename(backup)};
  });
  return {migrated: true, revision: next.revision, machine: {roles: next.machine.roles, fallback: next.machine.fallback ?? {}},
    removedFrom: Object.keys(removedOf(settings)), ...(backup ? {backup} : {})};
}
