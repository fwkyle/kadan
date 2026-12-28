// Why: 슈퍼감독·감시 AI·시니어·설명 AI·비서 다섯 자리를 프리셋 밖 "기계 공통"(설정 파일의 machine 칸)으로 옮기는 일은 운영 설정을
// 한 번 고치는 일이다. 읽기·쓰기·화면 코드가 machine 칸을 알게 된 뒤, 누가·왜 나눴는지 남는 명시 명령 하나로만 한다
// (2026-12-03 [kyle] 승인. 자동 이주는 누구의 명령도 아닌 쓰기가 되고 revision·이유 계약을 건너뛴다).
//
//   kadan runners migrate --dry-run                                   무엇이 어디로 가는지와 앞선 조건만 낸다(읽기)
//   kadan runners migrate --revision N --reason <이유> [--quote <원문>]        이주
//   kadan runners migrate --undo --revision N --reason <이유> [--quote <원문>] 되돌리기
//
// 규칙
// - 위치 인자는 받지 않는다. `migrate undo`처럼 치면 거절한다(되돌리기는 --undo로만 — 오타가 반대 방향의 이주가 되지 않게).
// - 누가: 카단 세션 밖(호출 프로세스에 KADAN_ROLE 없음)에서 치면 사람이고 --reason만 필요하다. 역할 세션은 Autopilot이 꺼져 있어도
//   --quote(kyle 원문)가 있어야 하고, 그 역할의 마지막 시작 기록 프로필이 super가 아니면 거절한다. 원장 행위자 이름으로 정하지 않는다
//   (사람 이름과 같은 이름의 역할이 확인을 건너뛰지 못하게). 원문은 다른 runners 쓰기와 같은 칸(quote·viaChat)으로 사건에 남는다.
// - 앞선 조건(하나라도 안 맞으면 저장 전에 거절): 비교 모드 꺼짐 / 지금 살아 있는 감시기가 machine을 읽는 코드로 떠 있음 /
//   떠 있는 대시보드가 machine 저장을 아는 코드로 떠 있음. 옛 코드로 떠 있는 감시기는 이주 뒤 감시 AI 모델을 말없이 바꾸고,
//   옛 화면은 다섯 자리를 저장하지 못한다. 대시보드는 카단 세션이 없어도 설정 포트를 한 번 읽는다(세션 밖에서 단독으로 띄운
//   대시보드도 보려고). 세션이 없고 그 포트가 연결을 거부할 때만 꺼진 것으로 본다.
// - 이주는 저장 한 번이다: 활성 프리셋의 다섯 자리와 대체 후보를 machine으로 옮기고 **모든 프리셋**에서 다섯 자리와 그 대체 후보를
//   지운다. 활성 프리셋 값을 쓰는 이유는 지금 실제로 쓰이는 값이 그것뿐이라 동작이 바뀌지 않기 때문이다.
// - 쓰기 전에 원본을 runner-settings.before-machine.r<N>.json(권한 600)으로 남긴다. 참고용이다 — 통째로 덮어쓰지 않는다
//   (이주 뒤 저장한 프리셋·모델 등록·즐겨찾기·revision이 함께 되돌아간다). 같은 이름의 파일이 이미 있으면 원본과 같은 바이트·
//   권한 600일 때만 그대로 쓰고, 아니면 저장 전에 거절한다(옛 값을 담지 않은 백업을 믿고 지우지 않는다).
// - 되돌리기(--undo)는 **지금의** machine 값을 모든 프리셋에 다시 적고 machine을 지운다. 이주 뒤 기계 공통에서 고친 값이 실리고,
//   기계 공통에서 비운 자리는 프리셋에서도 비운다(있는 값만 덮으면 옛 값이 되살아난다). 되돌린 파일은 옛 코드도 읽으므로
//   감시기·대시보드 확인은 하지 않는다(코드는 옛것인데 파일에 machine이 남은 경우의 탈출구다).
// - 다시 치면: 이미 나뉘어 있으면 "바뀐 것 없음". 프리셋에 다섯 자리 값이 다시 생겼으면(옛 코드가 쓴 경우) 그것만 지운다.
// - 설정 파일은 바뀌었는데 원장에 적지 못한 틈(원장 기록 실패·교체 직후 중단): 순서는 "남은 기록" 파일(runner-settings.migrate-pending.json,
//   권한 600)에 원장에 적을 사건 전체를 먼저 쓰기 → 설정 교체 → 원장 → 남은 기록 치우기다. 남은 기록을 쓰지 못하면 설정을 바꾸지
//   않는다. 다음 이주·되돌리기 명령은 저장 잠금 안에서 원장을 다시 읽어, 그 사건이 원장에 없으면 먼저 채운다(refilled 표시, revision
//   그대로). 정리로 지운 값·되돌리기 사건처럼 파일만 봐서는 알 수 없는 것도 이 파일에 있다. 남은 기록에는 교체 뒤 설정 파일 내용의
//   sha256을 함께 적고, 다시 칠 때 지금 설정 파일의 sha256이 그 값과 같고 그 revision의 설정 변경 사건이 원장에 하나도 없을 때만
//   그 기록으로 채운다. 지문이 다르면(교체 전에 끊겼다·그 뒤 다른 쓰기가 파일을 바꿨다) 그 기록은 지금 파일의 결과가 아니고,
//   그 revision에 이미 사건이 있으면(다른 명령이 같은 내용의 파일을 만들고 적혔다) 그 revision은 그 명령의 것이다 — 버리고 지금
//   파일 기준으로 간다.
//   남은 기록 파일이 없는데 machine.migratedFrom의 이주 사건이 원장에 없으면 검증된 백업에서 지운 값을 읽어 채우고, 백업이 없거나
//   검증에 실패하면 채우지 않고 거절한다(지운 값 없는 사건을 만들지 않는다).
// - 잠금 밖에서 본 조건은 저장 잠금 안에서 다시 본다: 비교 모드, 남은 기록, 지울 값.
// 원장이 10배면: 조건 확인과 틈 복구가 start·watch-cycle·runner-settings 사건을 읽는다(종류 색인 idx_events_system_kind로 골라
// 이 세 종류의 행 수에 비례. 명령 한 번에 최대 두 번). 사람이 드물게 치는 단발 명령이라 그대로 둔다.
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {runnersMigrateDryRun} from './autopilot-guard.mjs';
import {lastStartFor, sessionName} from './cli-basics.mjs';
import {COMPARE_OFF_HINT} from './compare-policy.mjs';
import {readRecoveryLedger} from './ledger.mjs';
import {DASHBOARD_ROLE, dashboardRequestPort} from './quickstart.mjs';
import {change, lockedSettings, readSettings, readSettingsFile, settingsPath} from './runner-settings.mjs';
import {
  MACHINE_FALLBACK_ROLES, MACHINE_ROLES, MIGRATE_DASHBOARD_LEVEL, MIGRATE_WATCH_LEVEL, assertMachineShape, hasMachine, slotsLevelOf,
} from './runner-slots.mjs';
import {cycleStatus} from './watch-cycle.mjs';
import {readWatchProcesses} from './watch-overview.mjs';
import {watchProcessName} from './watch-system.mjs';

const SUMMARY_PATH = '/api/dashboard/summary';
export const backupPath = (home, revision) => path.join(home, `runner-settings.before-machine.r${revision}.json`);
// 남은 기록: 설정 파일은 바꿨는데 아직 원장에 적지 못한 이주 계열 사건 하나. 사건의 칸들에 settingsSha256(교체 뒤 설정 파일 내용의
// sha256) 한 칸을 더해 적는다. 그 칸은 원장 사건에는 싣지 않는다.
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const pendingPath = home => path.join(home, 'runner-settings.migrate-pending.json');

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
// 하고 여기서 끝날 때까지 기다린다. 연결 실패·HTTP 오류·시간 초과·JSON이 아닌 응답은 던진다. 그 포트에 듣는 것이 없어 연결이
// 거부된 경우만 오류에 code: 'ECONNREFUSED'를 붙인다(부르는 쪽이 "꺼짐"과 "모름"을 가른다).
const SUMMARY_READER = `fetch('http://127.0.0.1:' + process.argv[1] + process.argv[2], {signal: AbortSignal.timeout(Number(process.argv[3]))})
  .then(async response => { if (!response.ok) throw new Error('HTTP ' + response.status); process.stdout.write(JSON.stringify(await response.json())); })
  .catch(error => { process.stderr.write(String(error?.cause?.code ?? error?.cause?.errors?.[0]?.code ?? error?.message ?? error)); process.exit(1); });`;
export function readDashboardSummary(port, {timeoutMs = 4000} = {}) {
  if (!/^\d+$/.test(String(port))) throw new Error(`대시보드 요약 응답을 읽지 못했다: 포트가 숫자가 아니다`);
  const result = spawnSync(process.execPath, ['-e', SUMMARY_READER, String(port), SUMMARY_PATH, String(timeoutMs)],
    {encoding: 'utf8', timeout: timeoutMs + 4000, maxBuffer: 8 * 1024 * 1024});
  if (result.status !== 0 || result.error) {
    const why = String(result.stderr ?? '').trim() || result.error?.message || '응답 없음';
    const error = new Error(`대시보드 요약 응답을 읽지 못했다(127.0.0.1:${port}${SUMMARY_PATH}): ${why}`);
    if (result.status === 1 && why === 'ECONNREFUSED') error.code = 'ECONNREFUSED';
    throw error;
  }
  try { return JSON.parse(result.stdout); }
  catch { throw new Error(`대시보드 요약 응답을 읽지 못했다(127.0.0.1:${port}${SUMMARY_PATH}): JSON이 아니다`); }
}

// 바깥 상태를 읽는 길(시험은 가짜를 넣는다). floor가 없으면 대시보드 세션을 알 수 없으므로 "모름"으로 거절한다 — 없음으로 치지 않는다.
// 대시보드 포트는 요청하는 쪽의 포트 풀기(quickstart.mjs의 dashboardRequestPort)로 푼다: 이 홈의 설정(quickstart.json의 port),
// 없으면 기본 포트. 시험 실행 중 포트를 정하지 않은 격리 홈이면 그 함수가 던져, 대시보드 확인이 요청 전에 거절로 끝난다
// (기본 포트는 운영 대시보드다).
function defaultDeps(home, floor) {
  return {
    now: Date.now(),
    watchProcesses: () => readWatchProcesses(spawnSync, watchProcessName(home)),
    dashboard: {
      alive: () => { if (!floor) throw new Error('세션 바닥을 받지 못했다'); return floor.alive(sessionName(DASHBOARD_ROLE)); },
      read: () => readDashboardSummary(dashboardRequestPort({home})),
    },
  };
}

const ok = reason => ({ok: true, reason});
const no = reason => ({ok: false, reason});

// 누가 치나. 역할 세션인지는 호출 프로세스가 카단 세션 안인지(role = 그 프로세스의 KADAN_ROLE)로 정한다. 원장에 적히는 행위자
// 이름(by)은 스스로 밝힌 이름이라 판정에 쓰지 않는다.
function whoCheck({role, flags, entries, dryRun}) {
  if (!role) return ok('사람이 직접 친다(카단 세션 밖) — 원문 없이 --reason만 필요하다');
  if (!dryRun && !(typeof flags.quote === 'string' && flags.quote.trim()))
    return no('역할 세션은 --quote "<kyle 원문>"이 있어야 이주·되돌리기를 친다(Autopilot이 꺼져 있어도)');
  const start = lastStartFor(sessionName(role), entries());
  if (!start) return no(`역할 ${role}의 시작 기록이 없다 — 이주·되돌리기는 사람이나 슈퍼감독만 친다`);
  if (start.roleProfile !== 'super')
    return no(`이주·되돌리기는 사람이나 슈퍼감독만 친다 — ${role}의 마지막 시작 기록 프로필은 ${start.roleProfile ?? '없음'}이다`);
  return ok(`슈퍼감독 역할 ${role}${dryRun ? ' — 실제로 칠 때는 --quote "<kyle 원문>"이 필요하다' : ''}`);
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

// 떠 있는 대시보드의 요약 응답(runtime.runnerSlots)이 이주에 필요한 단계 이상이어야 한다. 카단의 대시보드 세션이 있든 없든 설정
// 포트를 한 번 읽는다 — 대시보드는 세션 밖에서 단독으로도 뜬다. 세션이 없고 그 포트가 연결을 거부할 때만 "꺼짐"이다. 세션이
// 살아 있는데 연결이 안 되거나, 시간 초과·해석 실패처럼 꺼졌다고 볼 수 없는 경우는 거절한다.
function dashboardCheck({deps}) {
  let alive;
  try { alive = deps.dashboard.alive(); }
  catch (error) { return no(`대시보드 세션을 확인하지 못했다(${error.message})`); }
  let summary;
  try { summary = deps.dashboard.read(); }
  catch (error) {
    if (!alive && error?.code === 'ECONNREFUSED') return ok('대시보드 꺼짐 — 카단 세션이 없고 설정 포트에 듣는 것이 없다(연결 거부)');
    return no(`대시보드 요약 응답을 읽지 못했다 — ${error.message}${alive ? '' : ' (카단 세션은 없지만 연결 거부가 아니라 꺼졌다고 볼 수 없다)'}`);
  }
  if (summary === null || typeof summary !== 'object') return no('대시보드 요약 응답을 읽지 못했다 — JSON 객체가 아니다');
  const level = slotsLevelOf(summary.runtime);
  const where = alive ? '' : '(카단 세션 밖에서 떠 있다) ';
  if (level < MIGRATE_DASHBOARD_LEVEL)
    return no(`대시보드 ${where}— 기계 공통 저장을 아는 코드로 떠 있지 않다(단계 ${level}, 필요한 단계 ${MIGRATE_DASHBOARD_LEVEL}). 화면 빌드와 kadan restart 대시보드 뒤 다시`);
  return ok(`대시보드 ${where}기계 공통 단계 ${level}`);
}

const SKIPPED = ok('되돌리기는 확인하지 않는다 — 되돌린 파일은 옛 코드도 읽는다');
const NOTHING = '바뀐 것 없음';

// 원본을 백업 파일로 남긴다(원본 바이트 그대로, 권한 600). 같은 revision의 백업이 이미 있으면 원본과 같은 바이트·권한 600인지
// 확인하고 그대로 쓴다. 아니면 저장 전에 거절한다 — 덮어쓰지 않고, 옛 값을 담지 않은 파일을 백업으로 믿지도 않는다.
function writeBackup(home, revision) {
  const file = backupPath(home, revision), original = fs.readFileSync(settingsPath(home));
  try {
    fs.writeFileSync(file, original, {mode: 0o600, flag: 'wx'});
    fs.chmodSync(file, 0o600);
    return file;
  } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const refuse = why => new Error(`백업 파일 ${path.basename(file)}이 이미 있는데 ${why} — 저장하지 않았다. ${file}을 확인하고 다른 곳으로 옮긴 뒤 다시(덮어쓰지 않는다)`);
  const stat = fs.lstatSync(file);
  if (!stat.isFile()) throw refuse('보통 파일이 아니다');
  if ((stat.mode & 0o777) !== 0o600) throw refuse(`권한이 600이 아니다(${(stat.mode & 0o777).toString(8)})`);
  if (!fs.readFileSync(file).equals(original)) throw refuse('지금 설정 파일과 내용이 다르다');
  return file;
}

// 이주 직전의 설정을 담은 백업인지 검증하고 그 이주 계획(지운 값·달랐던 값)을 다시 만든다: 권한 600, JSON으로 읽힘, revision과
// 활성 프리셋이 출처(migratedFrom)와 같음, machine 칸 없음. 하나라도 어긋나면 거절한다.
function planFromBackup(home, from) {
  const file = backupPath(home, from.revision);
  const refuse = why => new Error(`빠진 이주 사건을 채우지 못했다 — 백업 파일 ${path.basename(file)}${why}. 지운 값을 모르는 채로 채우지 않는다: ${file}을 확인한 뒤 다시`);
  let stat;
  try { stat = fs.lstatSync(file); } catch { throw refuse('이 없다'); }
  if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) throw refuse('의 권한이 600이 아니다');
  // 설정 읽기와 같은 함수로 읽는다: 옛 이름(advisor)·옛 모양(한 명짜리 시니어)을 정상 이주가 읽는 것과 같게 정규화해야 사건 값이 같다.
  let value;
  try { value = readSettingsFile(file); } catch { throw refuse('을 설정으로 읽지 못했다(JSON이 아니거나 설정 모양이 아니다)'); }
  const active = value?.presets?.[from.preset];
  if (value?.revision !== from.revision || value.activePreset !== from.preset || hasMachine(value) || !active?.roles)
    throw refuse('이 이주 직전의 설정이 아니다(revision·활성 프리셋·machine 칸 대조)');
  return migratePlan(value);
}

function readPending(home) {
  const file = pendingPath(home);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  let value = null;
  try { value = JSON.parse(text); } catch { /* 아래에서 거절 */ }
  if (!value || !['migrate', 'migrate-undo'].includes(value.action) || !Number.isInteger(value.revision))
    throw new Error(`남은 기록 파일 ${file}을 읽지 못했다 — 원장에 적지 못한 이주 계열 사건이 들어 있어야 한다. 파일을 확인한 뒤 다시`);
  return value;
}
// 남은 기록을 쓴다(늘 권한 600). 임시 이름에 남아 있던 파일은 치우고 새로 만들어(wx) 내용이 넓은 권한의 파일에 잠깐도 쓰이지 않게
// 하고, 이름을 바꿔 최종 파일을 통째로 갈아 끼운다. 쓰지 못하면 던진다 — 부르는 쪽(설정 교체 직전)이 설정을 바꾸지 않는다.
function writePending(home, entry) {
  const file = pendingPath(home), tmp = `${file}.${process.pid}.tmp`;
  try {
    try { fs.unlinkSync(tmp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    fs.writeFileSync(tmp, JSON.stringify(entry, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (error) {
    throw new Error(`남은 기록 파일 ${file}을 쓰지 못했다(${error.code ?? error.message}) — 설정을 바꾸지 않았다. 원장에 적지 못할 때를 대비한 기록 없이는 바꾸지 않는다`);
  }
}
const clearPending = home => { try { fs.unlinkSync(pendingPath(home)); } catch (error) { if (error.code !== 'ENOENT') throw error; } };
// 원장에 적은 뒤의 치우기: 못 치워도 명령을 실패로 만들지 않는다(다음 실행이 원장에서 그 사건을 보고 치운다).
const tidyPending = home => { try { clearPending(home); } catch { /* 다음 실행이 치운다 */ } };

// 원장에 빠진 이주 계열 사건을 채운다(설정 파일은 건드리지 않는다, revision 그대로). 저장 잠금 안에서 원장을 다시 읽어 정하므로
// 같은 누락을 본 두 호출이 함께 와도 한 번만 채운다. 채웠으면 그 사건의 action·revision을, 채울 것이 없으면 null을 돌려준다.
// (1) 남은 기록 파일이 있고 그 기록의 지문(교체 뒤 설정 파일 내용의 sha256)이 지금 설정 파일과 같고, 그 revision의 설정 변경 사건이
//     원장에 하나도 없으면 채운다(되돌리기·정리 사건과 지운 값이 여기에 있다). 지문이 다르거나 없으면, 또는 그 revision에 이미
//     사건이 있으면 버린다.
// (2) 남은 기록 파일이 없는 이주 재실행: machine.migratedFrom의 이주 사건이 원장에 없으면 검증된 백업에서 지운 값을 읽어 채운다.
//     백업이 없거나 검증에 실패하면 거절한다. 되돌리기에서는 이 추정을 하지 않는다(백업이 상해도 되돌리기는 막지 않는다).
function recoverGap(home, {undo, by, reason, record, readEntries}) {
  return lockedSettings(home, () => {
    const current = readSettings(home);
    if (!current) return null;
    const pending = readPending(home);
    let events;
    const recorded = match => (events ??= readEntries().filter(entry => entry?.kind === 'runner-settings')).some(match);
    let event = null;
    if (pending) {
      // 남은 기록은 설정 교체 전에 쓰고, 교체 뒤 설정 파일 내용의 지문을 함께 적는다. 이 기록으로 채우는 조건은 둘 다다:
      // (가) 지금 파일의 지문이 그 값과 같다 — 다르면(교체 전에 끊겼다·그 뒤 다른 쓰기가 파일을 바꿨다·지문 없는 옛 기록) 이 기록은
      //      지금 파일의 결과가 아니다. revision 번호만으로는 같은 번호를 가져간 다른 쓰기와 가리지 못한다.
      // (나) 그 revision의 설정 변경 사건이 원장에 하나도 없다(종류 불문) — 지문은 내용이 같은지만 보므로, 다른 명령이 바이트까지
      //      같은 파일을 만들고 원장에 적혔으면 그 revision은 이미 그 명령의 것이다. 같은 사건이 이미 적힌 경우(중복)도 여기서 걸린다.
      // 하나라도 어긋나면 버리고(치우고) 지금 파일 기준으로 간다.
      const {settingsSha256, ...kept} = pending;
      const mine = typeof settingsSha256 === 'string' && settingsSha256 === sha256(fs.readFileSync(settingsPath(home)));
      if (mine && !recorded(entry => entry.revision === kept.revision)) event = kept;
      else clearPending(home);
    }
    if (!event && !undo && hasMachine(current)) {
      const from = current.machine.migratedFrom;
      const missing = from && Number.isInteger(from.revision)
        && !recorded(entry => entry.action === 'migrate' && !entry.cleanup && entry.revision === from.revision + 1);
      if (missing) {
        const plan = planFromBackup(home, from);
        event = {kind: 'runner-settings', action: 'migrate', revision: from.revision + 1, scope: 'machine', from: {preset: from.preset, revision: from.revision},
          before: plan.machine, after: plan.machine, removed: plan.removed, differs: plan.differs, backup: path.basename(backupPath(home, from.revision))};
      }
    }
    if (!event) return null;
    if (!reason?.trim()) throw new Error('이유가 필요하다 (--reason)');
    record({...event, by, reason: reason.trim(), refilled: true});
    tidyPending(home);
    return {action: event.action, revision: event.revision};
  });
}

export function runMigrate(home, {args = [], flags = {}, by, role = null, record, floor, deps} = {}) {
  if (args.length)
    throw new Error(`kadan runners migrate는 위치 인자를 받지 않는다(받은 것: ${args.join(' ')}) — 되돌리기는 --undo, 미리 보기는 --dry-run(값 없이)`);
  if (flags['dry-run'] !== undefined && flags['dry-run'] !== true) throw new Error('--dry-run은 값 없이 쓴다');
  if (flags.undo !== undefined && flags.undo !== true) throw new Error('--undo는 값 없이 쓴다');
  const dryRun = runnersMigrateDryRun(flags), undo = flags.undo === true;
  const settings = readSettings(home);
  if (!settings) throw new Error('실행 모델 설정이 없다 — kadan runners init 먼저');
  const base = defaultDeps(home, floor);
  const outer = {...base, ...deps, dashboard: {...base.dashboard, ...deps?.dashboard}};
  const readEntries = () => deps?.entries ? deps.entries() : readRecoveryLedger(home, ['start', 'watch-cycle', 'runner-settings']);
  // 잠금 밖의 조건 확인(누가·감시기)은 한 번 읽은 원장을 같이 쓴다. 틈 복구는 잠금 안에서 다시 읽는다(recoverGap).
  let read;
  const entries = () => read ??= readEntries();
  const checks = {who: whoCheck({role, flags, entries, dryRun}), compare: compareCheck(settings),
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

  // 먼저 원장의 틈을 메운다(잠금 안에서 판단). 그다음 지금 파일에 할 일이 남았는지 본다.
  const recovered = recoverGap(home, {undo, by, reason: flags.reason, record, readEntries});
  const filled = recovered ? {refilled: true} : {};
  const current = readSettings(home);
  const nothing = undo ? `${NOTHING} — 이 설정에는 machine 칸이 없다(되돌릴 것이 없다)` : `${NOTHING} — 이미 기계 공통 자리로 나뉘어 있다`;
  const todo = undo ? hasMachine(current) : !hasMachine(current) || Object.keys(removedOf(current)).length > 0;
  if (!todo) {
    if (recovered) return {refilled: true, revision: current.revision};
    throw new Error(nothing);
  }
  // 실패한 명령을 그대로(옛 revision으로) 다시 친 경우: 채우기는 끝났고 남은 일은 지금 revision으로 다시 쳐야 한다. 오류로 끝내지 않는다.
  if (recovered && Number(flags.revision) !== current.revision)
    return {refilled: true, revision: current.revision,
      next: `빠진 사건은 채웠다. 남은 ${undo ? '되돌리기' : '프리셋 정리'}는 kadan runners migrate${undo ? ' --undo' : ''} --revision ${current.revision} --reason <이유>로 다시 친다`};

  // 순서: 남은 기록(원장에 적을 사건 전체) 쓰기 → 설정 교체 → 원장 → 남은 기록 치우기. 남은 기록을 쓰지 못하면 설정을 바꾸지 않는다
  // (change의 beforeWrite가 던지면 교체가 일어나지 않는다). 교체 직후 끊기거나 원장 기록이 실패해도 다음 실행이 이 기록으로 채운다.
  const meta = {revision: flags.revision, by, reason: flags.reason,
    beforeWrite: (entry, {text}) => writePending(home, {...entry, settingsSha256: sha256(text)}),
    record: entry => { record(entry); tidyPending(home); }};
  // 잠금 밖에서 본 조건을 저장 잠금 안에서 다시 본다.
  const recheck = draft => {
    if (draft.compare?.enabled) throw new Error(compareCheck(draft).reason);
    if (fs.existsSync(pendingPath(home))) throw new Error('원장에 적지 못한 이주 계열 사건이 남아 있다 — 같은 명령을 다시 치면 먼저 채운다');
  };
  const settled = run => {
    try { return run(); }
    catch (error) {
      if (recovered && String(error?.message).startsWith(NOTHING)) return {refilled: true, revision: readSettings(home).revision};
      throw error;
    }
  };

  if (undo) return settled(() => {
    const next = change(home, {...meta, action: 'migrate-undo'}, draft => {
      recheck(draft);
      if (!hasMachine(draft)) throw new Error(nothing);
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
    return {undone: true, revision: next.revision, presets: Object.keys(next.presets), ...filled};
  });

  return settled(() => {
    let backup = null, removedFrom = [];
    const next = change(home, {...meta, action: 'migrate'}, draft => {
      recheck(draft);
      const removed = removedOf(draft);
      removedFrom = Object.keys(removed);
      const strip = () => {
        for (const preset of Object.values(draft.presets)) {
          for (const role of MACHINE_ROLES) { delete preset.roles[role]; if (preset.fallback) delete preset.fallback[role]; }
        }
      };
      if (hasMachine(draft)) {
        // 다시 치기: machine 값은 건드리지 않고 프리셋에 다시 생긴 다섯 자리 값만 지운다.
        assertMachineShape(draft.machine);
        if (!removedFrom.length) throw new Error(nothing);
        strip();
        const five = {roles: draft.machine.roles, fallback: draft.machine.fallback ?? {}};
        return {scope: 'machine', before: five, after: five, removed, cleanup: true};
      }
      const plan = migratePlan(draft);
      // 백업은 잠금 안의 확인(비교 모드·남은 기록) 뒤에 쓴다. 이미 있는 백업이 원본과 다르면 여기서 거절한다(저장 전).
      backup = writeBackup(home, draft.revision);
      strip();
      draft.machine = {...plan.machine, migratedFrom: {...plan.from, at: new Date(outer.now).toISOString()}};
      return {scope: 'machine', from: plan.from, before: plan.machine, after: plan.machine, removed: plan.removed, differs: plan.differs,
        backup: path.basename(backup)};
    });
    return {migrated: true, revision: next.revision, machine: {roles: next.machine.roles, fallback: next.machine.fallback ?? {}},
      removedFrom, ...(backup ? {backup} : {}), ...filled};
  });
}
