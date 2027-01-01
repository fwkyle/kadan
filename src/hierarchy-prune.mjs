// Why: 끝난 역할만 관계표에서 빼고, 살아 있는 역할과 남은 책임의 보고 경로를 보존한다.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { parseHierarchy } from './hierarchy.mjs';
import { activeHierarchyPath, registerRoleManually } from './hierarchy-register.mjs';
import { withHierarchyLock } from './hierarchy-lock.mjs';
import { Handover } from './handover.mjs';
import { CardStore } from './card-store.mjs';
import { buildCardCenter } from './card-center.mjs';
import { WorkStore } from './work-store.mjs';
import { isSleepStop, withoutLateStops } from './lifecycle-tail.mjs';
import { readLedger } from './ledger.mjs';
import { storageSnapshot, storageTransaction, storageVersion } from './storage.mjs';
import { taskIdentity, taskConnectionError, taskEventKey } from './task-identity.mjs';
import { withEffectiveOwner, workEntries } from './handover-state.mjs';
import { isEnded } from './status-labels.mjs';

// 죽음 알림 처리 시간으로 입증된 값은 없다. 보수적인 기본 유예 시간이다.
export const PRUNE_GRACE_MS = 24 * 60 * 60_000;
// 보류(archived)는 화면에서 진행 전으로 세지만, 관계표 정리는 예전처럼 끝난 카드로 본다.
// 상태 이름 정리(2026-10-05 [kyle])는 화면 묶음만 바꾸고 역할 정리 판단은 바꾸지 않는다.
const closedForPrune = state => isEnded(state) || state === 'archived';
// 판정하는 사이 새 기록이 붙어 거절한 이유. 감시기의 자동 정리가 이 이유일 때만 1시간 뒤 다시 한다(watch-prune.mjs).
export const PRUNE_CHANGED = '판정 중 원장·카드 변경: 적용하지 않음';
const hash = text => createHash('sha256').update(text).digest('hex');
const pidOf = entry => entry?.panePid ?? entry?.rottiePid;

function checkedSessions(sessions) {
  if (!Array.isArray(sessions) || sessions.some(s => !s || typeof s.session !== 'string' ||
      (s.alive !== false && (s.pid == null || !String(s.pid).trim())) ||
      (s.alive === false && !['exited', 'closed'].includes(s.state)))) {
    throw new Error('생존 상태 모름: 정리하지 않음');
  }
  if (new Set(sessions.map(s => s.session)).size !== sessions.length) throw new Error('세션 중복: 생존 상태 모름');
  return new Map(sessions.map(s => [s.session, s]));
}

// 역할이 아직 들고 있는 일: 미완료 카드(담당·해결 담당) → 미완료 업무(책임 감독·다음 담당) → done 없는 발령(끝난 카드 것은 뺀다)
// 순서로 첫 이유만 남긴다.
// 관계표 정리(아래 planHierarchyPrune)와 대시보드 지도(dashboard/status.mjs의 held)가 이 함수 하나를 같이 쓴다 —
// 지도에서 "든 일 없음"으로 뺀 최상위 역할을 정리가 다른 기준으로 붙잡지 않게 하기 위해서다(2026-11-26).
// displayed는 buildCardCenter가 만든 카드(status·displayState·role·resolutionOwner·key)다. 파일·프로세스 조회는 없다.
// 비용: 카드·업무 목록 한 번 + 원장 사건 한 번 훑기(workEntries). 돌려주는 값: 역할 → 이유.
export function heldRoles({ displayed, works, entries, identity }) {
  const required = new Map(), pending = new Map();
  const keep = (role, reason) => { if (role && !required.has(role)) required.set(role, reason); };
  // 이미 마감된 업무(done·cancelled)에 속한 옛 카드·발령은 역할을 붙잡지 않는다(감시 범위 inactive와 같은 기준).
  const closedWorkCards = new Set(works.filter(w => ['done', 'cancelled'].includes(w.status))
    .flatMap(w => (w.executions ?? []).map(e => e.key)));
  // 저장 상태와 화면 상태가 모두 끝난 카드. 그 카드의 발령은 done이 없어도 역할을 붙잡지 않는다(KDN-TODO-491): 완료 뒤 다시 보낸
  // 발령은 첫 완료만 인정돼 짝이 영영 없다. 카드를 닫은 뒤의 새 발령으로 화면 상태가 미완료가 되면 여기 들지 않는다.
  // 대체(superseded) 카드는 새 발령이 와도 화면 상태가 대체로 남아(card-center.mjs) 계속 여기 든다.
  const closedCards = new Set();
  for (const card of displayed) {
    if (closedWorkCards.has(card.key)) continue;
    if (closedForPrune(card.status) && closedForPrune(card.displayState)) { closedCards.add(card.key); continue; }
    keep(card.role, '미완료 카드');
    keep(card.resolutionOwner, '미완료 카드');
  }
  for (const work of works) if (!['done', 'cancelled'].includes(work.status)) {
    const current = withEffectiveOwner(work, entries);
    keep(current.owner, '미완료 업무');
    keep(current.turnOwner, '미완료 업무');
  }
  for (const entry of workEntries(entries, identity)) {
    if (!['send', 'done'].includes(entry.kind) || !entry.role || !entry.taskId || entry.transport === 'mailbox') continue;
    if (taskConnectionError(entry)) { keep(entry.role, '카드 연결 모름'); continue; }
    const key = `${entry.role}\0${taskEventKey(entry)}`;
    // 카드를 찾지 못한 발령은 주소(key)가 없어 두 목록에 걸리지 않고 계속 붙잡는다.
    const card = identity.resolve(entry.taskId, entry.executionKey).key;
    if (closedWorkCards.has(card) || closedCards.has(card)) continue;
    if (entry.kind === 'send') pending.set(key, entry.role);
    else pending.delete(key);
  }
  for (const role of pending.values()) keep(role, '미완료 발령');
  return required;
}

// 파일·프로세스 조회 없이 주어진 한 시점의 자료로만 판정한다.
export function planHierarchyPrune({ table, entries, cards, works, sessions, now = Date.now() }) {
  const parents = parseHierarchy(table), live = checkedSessions(sessions);
  if (!Array.isArray(entries) || entries.some(e => !e || e.broken) ||
      !Array.isArray(cards) || !Array.isArray(works) || !Number.isFinite(now)) {
    throw new Error('카드·업무·원장 정보 모름: 정리하지 않음');
  }
  const identity = taskIdentity(cards);
  const displayed = buildCardCenter({cards:cards.map(c => ({...c, history:c.history ?? []})), entries,
    tree:[], runtimeKnown:false, now}).cards;
  const required = heldRoles({displayed, works, entries, identity});
  const starts = new Map(), deaths = new Map();
  for (const entry of withoutLateStops(entries)) {
    if (!entry.role) continue;
    if (entry.kind === 'start') {
      starts.set(entry.role, entry); deaths.delete(entry.role);
    } else if (entry.kind === 'stop' || (entry.kind === 'alert' && entry.alertKind === '죽음')) {
      // 재시작 전의 종료와 해소된 경보는 지금 세대의 사망 근거가 아니다.
      // 잠재운 뒤의 죽음 경보와 그 해소는 잠재움을 끝내지 않는다. 끝내는 것은 새 start나 다른 stop(sleepEnded)이다.
      if (entry.kind === 'alert' && isSleepStop(deaths.get(entry.role))) continue;
      if (entry.resolved) deaths.delete(entry.role);
      else deaths.set(entry.role, entry);
    } else if (['send', 'done'].includes(entry.kind)) {
      // 우편함 보관(transport=mailbox)은 받는 쪽이 꺼져 있어도 쌓인다. 다시 활동한 흔적이 아니다.
      // 2026-11-26 실측: 정상 종료 사흘 뒤 사람이 보낸 보관 우편 한 통이 종료 근거를 지워 역할이 관계표에 계속 남았다.
      if (entry.kind === 'send' && entry.transport === 'mailbox') continue;
      // 잠재운 뒤 늦게 확정된 완료도 깨어난 흔적이 아니다(깨우면 새 start가 남는다).
      if (entry.kind === 'done' && isSleepStop(deaths.get(entry.role))) continue;
      // 이전 죽음 관측 뒤 다시 활동한 흔적(세션에 실제로 들어간 전달·완료 확정)이 있으면 새 종료 관측을 기다린다.
      deaths.delete(entry.role);
    }
  }
  const hasChildren = new Set(parents.values()), remove = [], retain = [];
  for (const [role, parent] of parents) {
    const session = live.get(`kadan-${role}`), start = starts.get(role), death = deaths.get(role);
    const startedAt = Date.parse(start?.t), diedAt = Date.parse(death?.t);
    let reason;
    if (session && session.alive !== false) {
      reason = pidOf(start) != null && String(pidOf(start)) === String(session.pid) ? '살아 있음' : 'PID 또는 시작 기록 모름';
    } else if (!start || pidOf(start) == null || !Number.isFinite(startedAt) || startedAt > now) reason = '시작 기록 모름';
    // 잠재움(kadan sleep이 남긴 stop의 sleep: true)은 유예 없이 무기한 남긴다. 깨울 수 있는지는 여기서 보지 않는다(파일 조회 없음).
    // `kadan stop <잠든 역할>`이 종료로 바꾸면(sleepEnded) 그 시각부터 아래 24시간 규칙을 탄다. 추가 읽기는 없다(이미 고른 종료 사건의 칸 하나).
    // 미완료 업무·카드 이유보다 먼저 본다: 잠재울 때 보류한 업무가 남은 역할도 미리보기에서 잠재움으로 센다(검수 d18167ed-8).
    else if (isSleepStop(death) && Number.isFinite(diedAt) && diedAt >= startedAt && diedAt <= now) reason = '잠재움';
    else if (required.has(role)) reason = required.get(role);
    else if (!Number.isFinite(diedAt) || diedAt < startedAt || diedAt > now) reason = '종료 시각 모름';
    else if (now - diedAt < PRUNE_GRACE_MS) reason = '종료 후 24시간 미경과';
    // 이번 표에서 자식이 있는 역할은 남긴다. 다음 실행 때 잎부터 다시 판정한다.
    else if (hasChildren.has(role)) reason = '하위 역할 있음';
    const row = {role, parent, ...(death ? {observedDeadAt:death.t} : {})};
    if (reason) retain.push({...row, reason}); else remove.push(row);
  }
  const removed = new Set(remove.map(r => r.role));
  const next = Object.fromEntries([...parents].filter(([role]) => !removed.has(role)));
  parseHierarchy(next);
  const reasons = {};
  for (const row of retain) reasons[row.reason] = (reasons[row.reason] || 0) + 1;
  return {total:parents.size, removeCount:remove.length, retainCount:retain.length, reasons, remove, retain, next};
}

export function readPruneSnapshot(home, onFullRead = null) {
  return storageSnapshot(home, () => {
    onFullRead?.();
    return {entries:readLedger(home), cards:new CardStore(home).listSummaries(),
      works:new WorkStore(home).list(), version:storageVersion(home)};
  });
}

// 정리 전 사본의 자리와 이름. 휴지통은 사람이 비우는 곳이라 날마다 쌓이는 복구용 사본은 홈의 전용 폴더에 둔다(KDN-TODO-018).
// 이름의 지문은 관계표의 실제 경로에서 만든다: 파일 이름만 같은 다른 관계표(`--file` 복사본 등)의 사본과 섞이지 않는다.
const BACKUP_KEEP = 30;
const backupTableId = file => hash(file).slice(0, 12);

function writeBackup(home, file, text, at) {
  // 링크를 따라가 홈 밖에 쓰거나 지우지 않게 한 단계씩 만들고 확인한다. 한꺼번에 만들면 위 폴더가 링크일 때 밖에 생긴다.
  let dir = home;
  for (const step of ['backups', 'hierarchy-prune']) {
    dir = path.join(dir, step);
    try { fs.mkdirSync(dir, {mode: 0o700}); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (!fs.lstatSync(dir).isDirectory()) throw new Error(`정리 전 사본을 둘 자리가 폴더가 아니다: ${dir}`);
    fs.chmodSync(dir, 0o700);
  }
  const stamp = new Date(at).toISOString().replace(/[:.]/g, '-');
  const backup = path.join(dir, `${path.basename(file)}.before-prune-${stamp}-${backupTableId(file)}-${randomUUID()}`);
  fs.writeFileSync(backup, text, {flag: 'wx', mode: 0o600});
  return backup;
}

// 같은 관계표의 사본을 최근 것부터 30개(방금 만든 것 포함)만 남긴다. 순서는 이름에 적힌 시각이다.
// 이 기능이 만든 이름과 정확히 맞는 보통 파일만 지우고 링크·폴더·다른 이름은 그대로 둔다.
// 지우지 못해도 정리를 막지 않는다: 나머지는 계속 지우고, 남은 것은 다음 정리 때 다시 본다.
// 관계표가 10배면 사본 하나가 10배일 뿐 개수는 그대로다. 정리를 적용할 때만(하루 한 번) 폴더 목록을 한 번 읽는다.
function trimBackups(file, latest) {
  const dir = path.dirname(latest), head = `${path.basename(file)}.before-prune-`;
  const tail = new RegExp(`^\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z-${backupTableId(file)}`
    + '-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$');
  const attempt = work => { try { return work(); } catch { return null; } };
  attempt(() => {
    const old = fs.readdirSync(dir)
      .filter(name => name.startsWith(head) && tail.test(name.slice(head.length)) && name !== path.basename(latest))
      .map(name => path.join(dir, name))
      .filter(target => attempt(() => fs.lstatSync(target).isFile()))
      .sort();
    for (const target of old.slice(0, Math.max(0, old.length - (BACKUP_KEEP - 1)))) attempt(() => fs.unlinkSync(target));
  });
}

function assertNoOpenHandover(home, file) {
  const dir = path.join(home, 'handovers');
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir).filter(n => n.endsWith('.json'))) {
    const state = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    // 인수 근거(receipt) 파일도 같은 폴더에 .json으로 놓인다. id·phase가 모두 없으면 인계 상태가 아니다.
    if (!('id' in state) && !('phase' in state)) continue;
    if (['complete', 'aborted'].includes(state.phase)) continue;
    if (typeof state.hierarchy !== 'string') throw new Error('인계 관계표 모름: 정리하지 않음');
    if (fs.realpathSync(state.hierarchy) === file) throw new Error(`열린 인계가 있어 정리 불가: ${state.id}`);
  }
}

export function pruneHierarchy({home, floor, file, apply = false, now = Date.now,
  onFullRead = null, readSnapshot = () => readPruneSnapshot(home, onFullRead),
  readCurrentSnapshot = null}) {
  // 감시기는 파일을 이미 안다. 잠금 안에서 최신 목록을 얻는 길만 사전 전체 읽기를 생략한다.
  // CLI·미리보기·파일 미지정의 기본 읽기와 판정은 그대로 둔다.
  const useCurrent = Boolean(apply && file && readCurrentSnapshot);
  const currentRead = useCurrent ? readCurrentSnapshot : readSnapshot;
  const initial = useCurrent ? null : readSnapshot();
  const target = file ?? activeHierarchyPath(initial.entries);
  if (typeof target !== 'string' || !path.isAbsolute(target)) throw new Error('관계표 절대경로를 확인할 수 없음');
  const resolved = fs.realpathSync(target);
  const inspect = snapshot => {
    const original = fs.readFileSync(resolved, 'utf8');
    const plan = planHierarchyPrune({...snapshot, table:JSON.parse(original), sessions:floor.list({strict:true}), now:now()});
    return {snapshot, original, plan};
  };
  const result = ({plan, original}, applied, backup = null) => {
    const {next, ...report} = plan;
    return {file:resolved, applied, backup, sourceHash:hash(original), graceHours:24, ...report};
  };
  if (!apply) return result(inspect(initial), false);
  // 인계는 이미 이 잠금으로 begin/finish/abort 전체를 보호한다. 그 안에서 등록 잠금을 잡는다.
  // 따라서 열린 인계를 확인한 직후 새 인계가 끼어들거나, 동시에 등록한 줄이 사라지지 않는다.
  return new Handover({home}).locked(() => withHierarchyLock(resolved, () => {
    assertNoOpenHandover(home, resolved);
    const current = inspect(currentRead());
    if (useCurrent &&
        (!Number.isSafeInteger(current.snapshot.version) || current.snapshot.version < 0)) {
      throw new Error('정리 목록의 원장 버전을 확인할 수 없음: 적용하지 않음');
    }
    if (!file && fs.realpathSync(activeHierarchyPath(current.snapshot.entries)) !== resolved) throw new Error('활성 관계표 변경: 새로 미리 보세요');
    if (!current.plan.removeCount) return result(current, false);
    // 백업은 사본이다(원본을 남긴다). 못 쓰면 적용하지 않는다.
    const backup = writeBackup(home, resolved, current.original, now());
    trimBackups(resolved, backup);
    // SQLite는 마지막 확인과 파일 교체 동안 새 발령·카드 변경이 끼어들지 못하게 한다.
    // version==null은 저장소 없는 홈이다. 그때는 저장소를 다시 읽어 달라졌으면 중단한다.
    return storageTransaction(home, () => {
      if (current.snapshot.version != null) {
        if (storageVersion(home) !== current.snapshot.version) throw new Error(PRUNE_CHANGED);
      } else if (JSON.stringify(readSnapshot()) !== JSON.stringify(current.snapshot)) {
        throw new Error(PRUNE_CHANGED);
      }
      const live = checkedSessions(floor.list({strict:true}));
      if (current.plan.remove.some(r => live.get(`kadan-${r.role}`)?.alive !== false && live.has(`kadan-${r.role}`))) {
        throw new Error('정리 대상 역할이 다시 살아남: 적용하지 않음');
      }
      if (fs.readFileSync(resolved, 'utf8') !== current.original) throw new Error('관계표 변경: 적용하지 않음');
      parseHierarchy(current.plan.next);
      const temporary = `${resolved}.prune-${randomUUID()}`;
      fs.writeFileSync(temporary, `${JSON.stringify(current.plan.next, null, 2)}\n`, {flag:'wx', mode:0o600});
      fs.renameSync(temporary, resolved);
      return result(current, true, backup);
    });
  }));
}

export function hierarchyCommand(args, flags, {home, floor}) {
  if (flags.help) return {usage:'kadan hierarchy prune [--file /절대경로/관계표.json] [--apply] | kadan hierarchy add <역할> <상위|@user> — prune 기본은 미리 보기'};
  // 사람이 직접 띄워 자동 등록이 빠진 역할을 표에 더한다. 기존 줄은 덮어쓰지 않는다.
  if (args[0] === 'add') {
    if (args.length !== 3 || Object.keys(flags).length) {
      throw new Error('사용법: kadan hierarchy add <역할> <상위|@user>');
    }
    return registerRoleManually({ role: args[1], parent: args[2], home });
  }
  if (args.length !== 1 || args[0] !== 'prune' || Object.keys(flags).some(k => !['file', 'apply'].includes(k)) ||
      (flags.apply !== undefined && flags.apply !== true) || (flags.file !== undefined && typeof flags.file !== 'string')) {
    throw new Error('사용법: kadan hierarchy prune [--file /절대경로/관계표.json] [--apply] | kadan hierarchy add <역할> <상위|@user>');
  }
  return pruneHierarchy({home, floor, file:flags.file, apply:flags.apply === true});
}
