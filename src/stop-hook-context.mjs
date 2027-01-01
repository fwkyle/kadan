// 압축 뒤 현재 카드 재안내 — Stop 훅 확장(2026-10-19 [kyle] 승인 5742b360 (A), 실측 exec-2ef4e2fc).
// 대화가 압축되면 현재 실행 주소가 대체 대화에서 빠져 작업자가 멈춘다. 압축 직후 첫 Stop에서 주소를 한 번만 다시 알려 준다.
// 이 코드는 모든 역할의 Stop마다 돈다: 어떤 실패·모호함도 null(재안내 없음)로 끝낸다(fail-open). 원장에는 쓰지 않는다.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {findDoneMarkers} from './done-marker.mjs';
import {spoolHome} from './stop-hook-spool.mjs';

// 압축 뒤 첫 응답이 끝날 때 경계는 끝에서 중앙값 1.5MB, 상위 10% 7.7MB 앞에 있다(2026-12-29 실측 175번).
// 끝에서 거꾸로 CHUNK_BYTES씩 읽어 처음 만난 경계에서 멈추고, SCAN_BYTES까지 없으면 이번 압축이 없는 것으로 본다.
// 대화가 10배여도 한 번에 SCAN_BYTES를 넘겨 읽지 않는다.
const CHUNK_BYTES = 1024 * 1024;
const SCAN_BYTES = 32 * CHUNK_BYTES;
const FRESH_MS = 30 * 60 * 1000; // 이보다 오래된 경계는 이미 지난 일이다(훅을 처음 켠 세션의 옛 압축 방지)
// 원장 조회 전체 상한. 넘기면 재안내 없이 통과한다(훅 제한시간은 10초). 카드는 1초를 제안했으나 실제 원장(원장 5.6만 줄)
// 조회가 부하 20에서 1.9~2.9초라 1초면 거의 항상 포기한다 → 3초로 두고 결과에 실측과 함께 보고한다.
const LOOKUP_MS = 3000;
// 시험용: 부하가 높은 맥에서 실제 훅 프로세스 시험이 시간 상한에 걸려 흔들리지 않게 상한을 키운다. 운영에서는 쓰지 않는다.
const capMs = fallback => Number(process.env.KADAN_HOOK_TIMEOUT_MS) || fallback;
const DB_WAIT_MS = '800'; // 원장 잠금 대기 상한. 기본 15초는 훅 제한시간을 넘긴다

const BOUNDARY_WORD = /compacted|compact_boundary/;
const jsonLine = line => { try { const row = JSON.parse(line); return row && typeof row === 'object' ? row : null; } catch { return null; } };

// 한 줄이 마지막 경계를 정하는가: 경계면 {id, at}, 모호하면 null(옛 경계로 대신하지 않는다), 상관없는 줄이면 undefined.
function boundaryOf(line) {
  if (!BOUNDARY_WORD.test(line)) return undefined;
  const row = jsonLine(line);
  if (!row) return null; // 읽을 수 없는 줄이 경계 낱말을 담았다
  const claude = row.type === 'system' && row.subtype === 'compact_boundary';
  if (!claude && row.type !== 'compacted') return undefined;
  const id = claude ? row.uuid : (row.window_id ?? row.payload?.window_id ?? row.timestamp);
  const at = Date.parse(row.timestamp ?? row.payload?.timestamp);
  return typeof id === 'string' && id && Number.isFinite(at) ? {id, at} : null;
}

// transcript 끝에서 마지막 압축 경계 하나. claude: system/compact_boundary(uuid), codex: compacted(window_id).
// 형식이 안정된 계약이 아니라서 못 읽거나 모호하면 null이다.
export function lastCompactBoundary(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !path.isAbsolute(transcriptPath)) return null;
  let fd;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    const size = fs.fstatSync(fd).size, floor = Math.max(0, size - SCAN_BYTES);
    let rest = Buffer.alloc(0), newest = true; // rest: 앞 조각에서 시작한 줄의 뒷부분(줄바꿈 바이트로 잘라 글자가 깨지지 않는다)
    for (let end = size; end > floor;) {
      const start = Math.max(floor, end - CHUNK_BYTES), chunk = Buffer.alloc(end - start);
      fs.readSync(fd, chunk, 0, chunk.length, start);
      const block = Buffer.concat([chunk, rest]), cut = start > 0 ? block.indexOf(10) + 1 : 0;
      end = start;
      rest = start > 0 && !cut ? block : block.subarray(0, cut);
      if (start > 0 && !cut) continue; // 아직 줄의 시작을 못 만났다
      const lines = block.subarray(cut).toString('utf8').split('\n');
      // 끝에 줄바꿈이 없으면 마지막 줄은 쓰는 중일 수 있다: 읽을 수 없으면 마지막 경계를 확정할 수 없다
      if (newest && lines.at(-1) && !jsonLine(lines.at(-1))) return null;
      newest = false;
      for (const line of lines.reverse()) {
        const found = boundaryOf(line);
        if (found !== undefined) return found;
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* 닫기 실패는 무시 */ }
  }
}

// 이 역할이 지금 맡은 미완료 실행 키 목록과 그 역할 pane의 PID(없으면 {keys: []}). 닫힌 업무·이전 세대·`waiting` 활동은 buildWatchScope가 이미 뺀다.
// 열린 질문(우편 답 대기)이 붙은 실행도 뺀다. 우편 상태를 못 읽으면 hasOpenQuestion이 true라 빠진다(재안내하지 않는 쪽).
// 열린 사용자 결정(감시기와 같은 DecisionStore 자료·같은 연결: 카드 또는 소속 업무)이 하나라도 있으면 통째로 비운다. 결정 저장소를 못 읽어도 비운다.
// 원장·업무 전체를 읽지 않는다(원장 890MB 가짜 홈에서 전체 읽기는 4.8~5.7초로 제한 3초를 넘었고 이 방식은 1.3~1.6초다, 2026-12-31 실측): 배정 카드로 이 역할의
// 실행 후보를 먼저 고르고, 후보가 있을 때만 이 역할(과 일을 넘겨준 앞 역할) 이름이 적힌 줄과 그 실행이 든 업무를 읽는다.
export async function currentExecutionsOf(home, role) {
  const [{readRoleLedger, readRecoveryLedger}, {CardStore}, {WorkStore}, scope, identity, handover, status, {DecisionStore}, {withoutLateStops}] = await Promise.all([
    import('./ledger.mjs'), import('./card-store.mjs'), import('./work-store.mjs'), import('./watch-scope.mjs'),
    import('./task-identity.mjs'), import('./handover-state.mjs'), import('./watch-status-line.mjs'), import('./decisions.mjs'),
    import('./lifecycle-tail.mjs')]);
  const cards = new CardStore(home).listSummaries(), moves = readRecoveryLedger(home, ['handover']);
  const addresses = identity.taskIdentity(cards);
  const mine = new Set(cards.filter(card => card.status === 'assigned'
    && handover.effectiveCardRole(card, moves, addresses) === role).map(card => card.key));
  if (!mine.size) return {keys: [], why: 'no-execution'};
  const names = new Set([role]);
  for (const name of names) for (const move of moves) if (move.to === name && move.from) names.add(move.from); // Set은 도는 중에 더한 이름도 돈다
  let entries = readRoleLedger(home, [...names]);
  if (entries.some(entry => entry?.broken)) return {keys: [], why: 'ledger-broken'};
  const launch = withoutLateStops(entries.filter(entry => entry?.role === role && (entry.kind === 'start' || entry.kind === 'stop'))).at(-1);
  const panePid = launch?.kind === 'start' && launch.floor === 'tmux' && Number.isInteger(Number(launch.panePid)) ? String(launch.panePid) : null;
  const workList = new WorkStore(home).listMatching(work => work.executions.some(x => mine.has(x.key)));
  const works = workList.map(work => handover.withEffectiveOwner(work, entries));
  entries = addresses.project(entries).filter(entry => !identity.taskConnectionError(entry));
  const keys = scope.buildWatchScope(cards, entries, new Map(), works).entries
    .filter(entry => entry.role === role && entry.executionKey && !status.hasOpenQuestion(entries, role, entry.t))
    .map(entry => entry.executionKey);
  if (!keys.length) return {keys, why: 'no-execution'};
  const open = new DecisionStore(home).list().filter(d => d?.status === 'open'); // 읽지 못하면 던져 자식이 실패로 끝난다(빈 결과)
  const waiting = key => open.some(d => d.card === key || d.card === key.split('/')[1]
    || (typeof d.work === 'string' && workList.some(work => work.key === d.work && (work.executions ?? []).some(x => x.key === key))));
  return keys.some(waiting) ? {keys: [], why: 'decision-open'} : {keys, panePid};
}

// 훅 안에서 원장 읽기에 시간 상한을 둔다: 동기 SQLite 호출은 중간에 끊을 수 없어 자식 프로세스로 돌려 제한시간에 죽인다.
// 시간 초과·실패·이상한 출력은 모두 빈 결과다(재안내 없음).
export function lookupExecutions(home, role, timeoutMs = capMs(LOOKUP_MS)) {
  const none = {keys: [], panePid: null, why: 'lookup-failed'}; // 시간 초과·오류·이상한 출력
  const run = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'lookup', role],
    {env: {...process.env, KADAN_HOME: home}, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1 << 20});
  if (run.status !== 0) return none;
  try {
    const found = JSON.parse(run.stdout);
    const keys = Array.isArray(found?.keys) ? found.keys.filter(k => typeof k === 'string') : [];
    return {keys, panePid: typeof found?.panePid === 'string' ? found.panePid : null, why: typeof found?.why === 'string' ? found.why : null};
  } catch { return none; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv[2] === 'lookup') {
  process.env.KADAN_BUSY_TIMEOUT_MS = DB_WAIT_MS;
  try { process.stdout.write(JSON.stringify(await currentExecutionsOf(spoolHome(), process.argv[3]))); process.exit(0); } catch { process.exit(1); }
}

// 이 훅을 부른 실행기가 그 역할의 실제 담당 세션인지(F1). 작업자가 띄운 시험용 codex·claude도 KADAN_ROLE을 물려받기 때문에
// 이름만으로는 가를 수 없다. 원장 start의 pane PID와 훅 프로세스의 부모 사슬을 비교한다.
// 사슬: 훅 node → (sh 감싸개) → 실행기 → pane. claude는 실행기가 곧 pane이고, codex는 실행기(vendor 바이너리)의 부모가 pane(node 실행 파일)이다.
// 자식 CLI는 실행기와 pane 사이에 도구 셸 등이 끼거나 pane이 아닌 실행기가 부모라서 걸러진다. 조회 실패·PID 없음은 거짓(통과)이다.
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'env']);
export function processTable(run = spawnSync) {
  const result = run('ps', ['-axo', 'pid=,ppid=,command='], {encoding: 'utf8', timeout: capMs(1000), maxBuffer: 16 << 20});
  if (result.status !== 0 || typeof result.stdout !== 'string') return null;
  const table = new Map();
  for (const line of result.stdout.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (m) table.set(m[1], {ppid: m[2], command: m[3]});
  }
  return table;
}
const commandName = command => (command.trim().split(/\s+/)[0] ?? '').split('/').pop();
export function ownsPane(table, panePid, hookPid = process.pid) {
  if (!table || !panePid) return false;
  let at = table.get(String(hookPid))?.ppid;
  for (let step = 0; at && step < 8; step += 1) { // 훅 감싸개(sh 등)를 건너뛴 첫 조상이 실행기다
    const row = table.get(at);
    if (!row) return false;
    if (!SHELLS.has(commandName(row.command))) {
      const launcher = table.get(panePid);
      return at === panePid || (row.ppid === panePid && !!launcher && commandName(launcher.command) === 'node');
    }
    at = row.ppid;
  }
  return false;
}

const ownsCurrentSession = panePid => ownsPane(processTable(), panePid); // ps는 안내할 실행이 있을 때만 한 번

export const reminderText = keys => {
  const list = keys.map(key => `\`${key}\``).join(', ');
  const show = keys.map(key => `\`kadan card show ${key}\``).join(', ');
  return `대화가 압축됐다. 현재 맡은 실행은 ${list}다. ${show}로 최신 범위·보류·결과 경로를 다시 읽고 이어 하라. 새 작업을 만들지 말고, 이미 완료했거나 답 대기이면 그 상태를 확인하라.`;
};

// 재안내할 글을 돌려준다(없으면 null). 순서: 역할 → 훅 재호출 아님 → 압축 경계 → 경계당 1회 선점(결과와 무관) → 마커 없음 → 신선함 → 현재 실행(답 대기 제외) → 담당 세션.
// 새 경계를 처음 본 Stop에서 결과와 상관없이 기회를 소모한다(감독 결정): 마커·답 대기·대상 없음이어도 같은 압축에 두 번째 기회는 없다.
// 값싼 확인을 먼저 하고 원장 읽기는 압축 직후에만 한다. lookup은 시험용 주입 자리다.
export async function compactReminder(raw, env = process.env, {lookup = lookupExecutions, now = () => Date.now(), owns = ownsCurrentSession} = {}) {
  try {
    const role = env.KADAN_ROLE;
    if (!role) return null;
    // 자유 세션(solo)은 맡은 실행이 없다. 압축 경계 읽기·선점 파일·원장 조회보다 앞에서 끝낸다(원장 읽기 0건).
    if (env.KADAN_ROLE_PROFILE === 'solo') return null;
    const input = JSON.parse(raw);
    if (!input || input.hook_event_name !== 'Stop' || input.stop_hook_active === true) return null;
    const boundary = lastCompactBoundary(input.transcript_path);
    if (!boundary) return null;
    const home = spoolHome(env);
    const dir = path.join(home, 'stop-hook', 'compact-reminders');
    const name = crypto.createHash('sha256').update(`${role}\0${input.session_id ?? ''}\0${boundary.id}`).digest('hex').slice(0, 40);
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    const file = path.join(dir, `${name}.json`);
    const note = {role, boundary: boundary.id, at: new Date(now()).toISOString()};
    try { fs.writeFileSync(file, JSON.stringify(note), {flag: 'wx', mode: 0o600}); }
    catch { return null; } // 이미 안내했거나 다른 훅이 먼저 선점했다
    // 선점한 쪽만 이 파일에 안내하지 않은 이유(outcome)를 덧붙인다. 원장 쓰기 없이 '왜 재안내가 안 났나'에 답하려는 진단이다. 실패해도 판정은 그대로다.
    const finish = (outcome, value) => {
      try { fs.writeFileSync(file, JSON.stringify({...note, outcome}), {mode: 0o600}); } catch { /* 진단 기록 실패는 무시 */ }
      return value;
    };
    const message = typeof input.last_assistant_message === 'string' ? input.last_assistant_message : '';
    if (findDoneMarkers(message).length) return finish('marker', null); // 완료를 낸 응답이다
    if (now() - boundary.at > FRESH_MS || boundary.at - now() > 60 * 1000) return finish('stale-boundary', null); // 훅을 처음 켠 세션의 옛 압축
    const {keys, panePid, why} = (await lookup(home, role)) ?? {};
    if (!Array.isArray(keys) || !keys.length) return finish(typeof why === 'string' ? why : 'no-execution', null);
    // 담당 세션임을 확인하지 못하면(자식 CLI·herdr·PID 없음·조회 실패·앱 서버 daemon 사슬) 통과
    return owns(panePid) ? finish('reminded', reminderText(keys)) : finish('chain-unmatched', null);
  } catch {
    return null;
  }
}
