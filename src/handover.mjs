import {CardStore} from './card-store.mjs';
import {WorkStore} from './work-store.mjs';
import {taskIdentity} from './task-identity.mjs';
import {storagePath,assertWritable,preparedTransaction} from './storage.mjs';
import {readMailboxLedgerNarrow,resolveLedgerBy} from './ledger.mjs';
import {rowsAffect} from './ledger-delta.mjs';
import {Mailbox} from './mailbox.mjs';
import {isReplyWaiting,mailboxLetters} from './mailbox-state.mjs';
import {isNotificationHold} from './notification-guard.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { parseHierarchy } from './hierarchy.mjs';
import { effectiveWorkOwner, openTaskIds } from './handover-state.mjs';
import {startRoleProfile} from './role-instructions.mjs';
import { freshSessionCommand } from './fresh-session-command.mjs';
import { withHierarchyLock } from './hierarchy-lock.mjs';
import { launchStart } from './role-conversation.mjs';
import { stopOfFor, withoutLateStops } from './lifecycle-tail.mjs';
import { withRecoveryLock } from './secretary-resume.mjs';
import { isSupervisorActor } from './actors.mjs';
import { legacySuperName, sessionOf } from './session-ownership.mjs';
import { SOLO_PROFILE, soloSuccessorMessage } from './solo-guard.mjs';
import { isInPaneTree, readProcessTable } from './pane-tree.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const validRole = role => typeof role === 'string' && /^[\p{L}\p{N}_-]+$/u.test(role);
// 정규화하지 않은 이름은 옛 `kadan super`가 띄운 선임뿐이다(begin이 가른다). 그 세션은 정규화한 이름으로 떠 있다.
const session = role => (validRole(role) ? `kadan-${role}` : sessionOf(role));
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// 역할 이름은 아무 JSON 키나 된다(__proto__·constructor·toString도 관계표가 받는다). 그래서
// 줄을 읽을 때는 그 표의 자기 줄만 본다: `역할 in 표`·표[역할]은 물려받은 속성을 줄로 잘못 읽는다.
// 새 표는 [역할, 상위] 목록에서 만든다: next[역할] = 상위로 담으면 __proto__ 줄이 조용히 사라진다.
const parentOf = (table, role) => (Object.hasOwn(table, role) ? table[role] : undefined);

// 관계표는 모든 판이 함께 쓰는 파일이다. 인계는 자기 줄만 대조하고 바꾼다:
// 선임 줄, 준비 때 선임 아래 있던 하위 줄, 후임 줄. 다른 판이 붙이거나 정리한 줄은 보지도 고치지도 않는다.
// 준비 때 선임의 상위·하위는 준비 스냅샷(originalHierarchy)에서 읽는다. 옛 상태 파일에도 있는 칸이다.
function preparedRoutes(s) {
  const original = JSON.parse(s.originalHierarchy);
  return { fromParent: parentOf(original, s.from),
    children: Object.keys(original).filter(role => original[role] === s.from) };
}

// 쓰기 전 대조: 전환해도 되면 null, 안 되면 이유를 돌려준다.
// 선임의 하위가 정리로 빠진 것, 후임 자신의 줄(상위가 무엇이든), 후임 아래 새 하위는 막지 않는다.
export function routeBlock(table, s) {
  const { fromParent, children } = preparedRoutes(s);
  if (!Object.hasOwn(table, s.from)) return '선임 줄이 없음';
  const parent = parentOf(table, s.from);
  if (parent !== fromParent) return `선임 상위가 ${fromParent}에서 ${parent}(으)로 바뀜`;
  const prepared = new Set(children);
  for (const [role, parent] of Object.entries(table)) {
    if (prepared.has(role)) {
      if (parent !== s.from) return `선임 하위 ${role}의 상위가 ${parent}(으)로 바뀜`;
    } else if (parent === s.from && role !== s.to) return `준비 뒤 선임 아래 새 하위 ${role}`;
  }
  return null;
}

// 전환: 선임 줄 자리에 후임 줄 하나(상위 = 선임의 상위)를 두고, 선임을 상위로 둔 줄만 후임으로 바꾼다.
// 후임이 시작할 때 등록된 줄은 먼저 뺀다. 남기면 같은 이름이 두 번 나오고, 선임 아래 등록됐다면 자기 자신을 가리킨다.
// routes는 abort가 이 줄들만 되돌릴 때 쓰는 쓰기 직전 값이다.
export function transferRoutes(table, s) {
  const routes = { fromParent: parentOf(table, s.from), toBefore: parentOf(table, s.to) ?? null, children: [] };
  const rows = [];
  for (const [role, parent] of Object.entries(table)) {
    if (role === s.to) continue;
    if (role === s.from) { rows.push([s.to, routes.fromParent]); continue; }
    if (parent === s.from) routes.children.push(role);
    rows.push([role, parent === s.from ? s.to : parent]);
  }
  return { next: Object.fromEntries(rows), routes };
}

// 쓰기 뒤 대조: 이 인계의 줄이 전환된 그대로면 null, 누가 되돌렸거나 바꿨으면 이유를 돌려준다.
export function transferredBlock(table, s, routes) {
  if (Object.hasOwn(table, s.from)) return '선임 줄이 다시 생김';
  if (parentOf(table, s.to) !== routes.fromParent) return `후임 상위가 ${routes.fromParent}이(가) 아님`;
  const moved = routes.children.find(role => Object.hasOwn(table, role) && table[role] !== s.to);
  return moved ? `옮긴 하위 ${moved}의 상위가 바뀜` : null;
}

// 전환 뒤 선임을 `kadan start`로 다시 띄우면 시작 등록이 선임 줄을 다시 넣는다. 그 줄의 상위가 전환 직전 값과 같고 나머지 이 인계의 줄이
// 전환된 그대로면 그 줄만 뺀 표를, 아니면 받은 표를 그대로 돌려준다. abort --source-gone에서만 쓴다.
export function withoutReregistered(table, s, routes) {
  if (!Object.hasOwn(table, s.from) || table[s.from] !== routes.fromParent) return table;
  const { [s.from]: _, ...rest } = table;
  return transferredBlock(rest, s, routes) ? table : rest;
}

// 원복: 전환 때 바꾼 줄만 되돌린다. 전환 뒤 후임 아래 새로 생긴 줄과 다른 판의 줄은 그대로 둔다.
export function revertRoutes(table, s, routes) {
  const moved = new Set(routes.children), rows = [];
  for (const [role, parent] of Object.entries(table)) {
    if (role === s.to) {
      rows.push([s.from, routes.fromParent]);
      if (routes.toBefore != null) rows.push([s.to, routes.toBefore]);
    } else rows.push([role, moved.has(role) && parent === s.to ? s.from : parent]);
  }
  return Object.fromEntries(rows);
}

// 관계표 잠금을 기다리는 횟수와 간격. 남의 등록은 수 ms만 쥐므로 잠깐이면 된다(등록 쪽도 2초를 기다린다).
const ROUTE_LOCK_TRIES = 20;
const ROUTE_LOCK_POLL_MS = 100;
// 상태 파일에 남기는 확인한 관계표 지문 수(전환 때 쓴 지문 포함). 밀려난 지문은 확인하지 않은 것이 되어 더 기다릴 뿐이다.
const ROUTE_HASH_LIMIT = 64;
// 감시기가 마지막으로 읽은 관계표 원문 하나(KDN-TODO-172). 늘 덮어쓰므로 크기는 관계표 한 장이다.
const hierarchySnapshotPath = home => path.join(home, 'watch-hierarchy-snapshot.json');
export function saveHierarchySnapshot(home, text) {
  const file = hierarchySnapshotPath(home), tmp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  try { fs.writeFileSync(tmp, text, { mode: 0o600 }); fs.renameSync(tmp, file); }
  catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* 만들지 못한 임시 파일 */ }
    throw error;
  }
}
// 책임(업무·카드)이 후임에게 넘어간 뒤의 단계. 여기서 멈춘 인계는 finish로 이어가거나, 후임 세션이 없으면 abort로 닫는다.
const HANDED_OVER = ['transferred', 'stopped', 'activation-pending'];
// 보내기 전에 적어 두는 값: 보내는 도중 끊기면 이 값이 남는다.
const SEND_UNKNOWN = '전송 결과 모름: 보내는 도중 끊김';

// 인계가 띄우는 후임의 난이도(KDN-TODO-426). 후임을 만드는 kadan start에는 인계 ID만 환경 값으로 넘기고,
// 난이도는 그 인계의 상태 파일에서 읽는다. 지금 후임을 띄우는 중이고(실패하지 않았고) 이름과 명령이 그 인계가 정한
// 그대로일 때만이다. rawCmd는 kadan start가 화면·훅 옵션을 붙이기 전의 --cmd 원문이다.
// 명령줄에서 --cmd와 --difficulty hard를 함께 쓰지 못하는 규칙은 그대로다.
export const HANDOVER_ID_ENV = 'KADAN_HANDOVER_ID';
export function successorDifficulty(home, id, role, rawCmd) {
  try {
    const s = new Handover({ home }).status(id);
    return s.phase === 'preparing' && !s.error && !s.newPid && s.to === role && !s.existing &&
      rawCmd === s.command.trim() && s.difficulty === 'hard' ? s.difficulty : null;
  } catch { return null; }
}

export class Handover {
  // stopFields(역할): 선임을 끄기 직전에 stop 사건에 더할 칸(대화 번호 등)을 돌려준다. 던지지 않아야 한다.
  // store(역할, 본문): 창이 보류라 못 넣은 안내를 그 역할의 우편함에 보관한다.
  // readWorks(): 열린·보류 업무. 후임 없이 닫을 때만 읽는다.
  constructor({ home, floor, readEntries, record, start, send, closeWindow = () => ({}), stopFields = () => ({}),
    store = (role, message) => new Mailbox(home, role)
      .send({ by: resolveLedgerBy({ env: this.env }), message, category: 'report' }),
    readWorks = () => new WorkStore(home).listMatching(w => ['open', 'hold'].includes(w.status)),
    env = process.env, now = Date.now, sleep = pause, watchAlive = pid => { try { process.kill(Number(pid), 0); return true; } catch { return false; } },
    readTable = readProcessTable }) {
    Object.assign(this, { home, floor, readEntries, record, start, send, closeWindow, stopFields, store, readWorks,
      env, now, sleep, watchAlive, readTable });
    this.dir = path.join(home, 'handovers');
  }
  entries() {
    const rows = this.readEntries();
    if (rows.some(e => e?.broken)) throw new Error('원장 손상: 인계 중단');
    return taskIdentity(new CardStore(this.home).list()).project(rows);
  }
  file(id) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('잘못된 인계 ID');
    return path.join(this.dir, `${id}.json`);
  }
  save(state) {
    const tmp = `${this.file(state.id)}.${randomUUID()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file(state.id));
  }
  status(id) { return JSON.parse(fs.readFileSync(this.file(id), 'utf8')); }
  locked(fn) {
    assertWritable(this.home);
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const lock = path.join(this.dir, '.lock');
    try { fs.mkdirSync(lock); } catch (cause) {
      if (cause.code !== 'EEXIST') throw cause;
      const error = new Error('인계 잠금 중: 다른 호출 또는 남은 잠금을 확인하라');
      error.code = 'HANDOVER_LOCKED'; throw error;
    }
    try { return fn(); }
    finally {
      // 이름을 바꾸는 순간 풀린다. 남은 빈 폴더는 지우고, 못 지워도 해제는 성공이다(안에 뭔가 있으면 그대로 남는다).
      // stale lock 자동 회수는 없다.
      const released = path.join(this.dir, `.released-${randomUUID()}`);
      fs.renameSync(lock, released);
      try { fs.rmdirSync(released); } catch { /* 빈 폴더가 남을 뿐이다 */ }
    }
  }
  identity(role, expected) {
    if (!this.floor.alive(session(role)) || String(this.floor.pid(session(role))) !== String(expected))
      throw new Error(`역할 생존/PID 불일치: ${role}`);
  }
  // 떠 있는 세션이 카단이 띄운 세대로 확인되면 그 PID, 아니면 null. 원장의 마지막 수명 기록이 이 바닥에서 띄운 start이고
  // 그 PID가 지금 pane PID일 때만이다(자유 세션은 아니다).
  recordedLivePid(role) {
    const events = this.lifecycle(role), last = events.at(-1), pid = last?.panePid ?? last?.rottiePid;
    if (last?.kind !== 'start' || (last.floor ?? 'tmux') !== this.floor.name || pid == null ||
        String(pid) !== String(this.floor.pid(session(role))) ||
        [last, launchStart(events)].some(e => e?.roleProfile === SOLO_PROFILE)) return null;
    return String(pid);
  }
  // 책임을 넘긴 뒤 후임이 카단으로 다시 떴으면(재시작·재개) 지금 세대를 후임으로 적는다.
  // 확인되지 않으면 그대로 두어 identity가 거절한다.
  followSuccessor(s) {
    const name = session(s.to);
    if (!this.floor.alive(name) || String(this.floor.pid(name)) === String(s.newPid)) return;
    const pid = this.recordedLivePid(s.to);
    if (pid == null) return;
    s.newPid = pid; this.save(s);
  }
  // 사람이 옵션으로 확인한 사실의 근거: 누가 언제. 상태 파일과 원장 사건에 같은 값을 남긴다.
  confirmation() { return { by: resolveLedgerBy({ env: this.env }), at: new Date(this.now()).toISOString() }; }
  // abort --source-gone: 인계를 시작한 선임 세대가 끝났다는 사람의 확인을 바닥·원장으로 다시 본다.
  // 그 세대가 그대로 살아 있거나, 선임 이름의 세션이 원장으로 확인되지 않으면 거절한다. 카단으로 다시 뜬 선임은 그대로 둔다.
  sourceGone(s) {
    const name = session(s.from), restarted = this.floor.alive(name);
    if (restarted && !s.sourceEnded && String(this.floor.pid(name)) === String(s.oldPid))
      throw new Error(`선임이 살아 있음(${s.from}): --source-gone을 쓰지 않는다. 옵션 없이 abort로 되돌려라`);
    if (restarted && this.recordedLivePid(s.from) == null)
      throw new Error(`선임 이름으로 원장으로 확인되지 않는 세션이 떠 있음(${name}): 닫지 않는다. 그 세션을 확인해 끝낸 뒤 다시 실행하라`);
    return { ...this.confirmation(), restarted };
  }
  sourceIdentity(s) {
    if (!s.sourceEnded) return this.identity(s.from, s.oldPid);
    if (this.floor.alive(session(s.from))) throw new Error('종료된 선임이 다시 나타남: 인계 중단');
    const start = this.lastStart(s.from);
    if (String(start?.panePid ?? start?.rottiePid) !== String(s.oldPid)) throw new Error('선임 시작 기록 변경');
  }
  // entries: 이미 읽은 원장. 여러 값을 같은 시점의 기록으로 봐야 할 때 준다(안 주면 새로 읽는다).
  lastStart(role, entries = this.entries()) {
    return entries.filter(e => e.kind === 'start' && e.role === role).at(-1);
  }
  // 이 역할 세션의 start·stop 사건(순서 그대로). launchStart에 넘긴다.
  lifecycle(role, entries = this.entries()) {
    return withoutLateStops(entries.filter(e => (e.kind === 'start' || e.kind === 'stop') &&
      (e.session ? e.session === session(role) : e.role === role)));
  }
  // --existing: 이미 떠 있는 세션을 후임으로 받는다. 그 세대를 실제로 띄운 start 기록과 지금 pane이 같은 것일 때만 받는다.
  // 하나라도 확인되지 않으면 거절한다(추측해서 넘기지 않는다). 돌려주는 값은 그 세대를 띄운 start다.
  existingSuccessor(to, entries) {
    const name = session(to);
    const refuse = why => { throw new Error(`--existing 후임 확인 실패(${why}): ${to}; 선임·후임·관계표는 그대로`); };
    if (!this.floor.alive(name)) refuse('세션이 살아 있지 않음');
    const events = this.lifecycle(to, entries);
    // 마지막 수명 사건이 stop이면 원장상 꺼진 세대라, 지금 pane이 어느 세대인지 모른다.
    if (events.at(-1)?.kind === 'stop') refuse('마지막 기록이 stop');
    const start = launchStart(events);
    // 명령 없이 다시 연 기록(kadan start <역할>만 친 것)으로는 그 세대의 실행 명령·폴더를 알 수 없다.
    if (!start) refuse('이 세대를 띄운 start 기록 없음 — 실행 명령이 기록된 세션만 후임이 될 수 있다: ' +
      'kadan take 또는 kadan start --cmd로 띄운 세션');
    const pid = start.panePid ?? start.rottiePid;
    if (pid == null || String(pid) !== String(this.floor.pid(name)))
      refuse('start 기록의 PID가 지금 pane PID와 다름');
    if ((start.floor ?? 'tmux') !== this.floor.name) refuse('실행 바닥 불일치');
    return start;
  }
  graph(file) {
    const text = fs.readFileSync(file, 'utf8');
    const value = JSON.parse(text); parseHierarchy(value);
    return { text, value, hash: hash(text) };
  }
  // 전환 때 남긴 쓰기 직전 값. 이 칸이 없는 옛 routes-pending 상태는 준비 스냅샷에서 이끈다
  // (옛 코드는 후임 줄이 있으면 전환을 쓰지 못했으므로 그때 후임 줄은 없었다).
  routes(s) { return s.routes ?? { ...preparedRoutes(s), toBefore: null }; }
  // 관계표 읽기·대조·쓰기는 등록·정리와 같은 잠금(hierarchy-register.lock) 안에서만 한다. 잠금은 그 동안만 쥔다.
  // 경로는 실제 경로로 푼다: 링크 경로로 이름을 바꾸면 링크 자체가 파일로 바뀌고, 잠금 폴더도 달라질 수 있다.
  hierarchyLocked(s, run) {
    const file = fs.realpathSync(s.hierarchy);
    for (let attempt = 1; ; attempt++) {
      try { return withHierarchyLock(file, () => run(file)); }
      catch (cause) {
        if (cause.code !== 'HIERARCHY_LOCKED') throw cause;
        if (attempt >= ROUTE_LOCK_TRIES) {
          const error = new Error('관계표 쓰기 잠금을 얻지 못함: 관계표는 그대로, 선임 보존. ' +
            '남은 hierarchy-register.lock을 확인하고 같은 명령으로 다시 시도', { cause });
          error.code = 'HIERARCHY_LOCKED'; throw error;
        }
        this.sleep(ROUTE_LOCK_POLL_MS);
      }
    }
  }
  // existing: 후임을 새로 띄우지 않고 이미 떠 있는 세션을 후임으로 받는다. 그 뒤 순서(인수 준비 → accept → finish)는 같다.
  // 그 세션은 사람이 쓰던 대화일 수 있으므로 이 인계의 어떤 실패·중단에서도 끄지 않는다(이 클래스는 선임만 끈다).
  begin(from, { to, cmd, cwd, hierarchy, context, atBoundary = false, sourceEnded = false, existing = false }) {
    return this.locked(() => {
      if (!atBoundary) throw new Error('--at-boundary 필요: 선임의 새 발령을 멈춘 카드 경계에서만 시작');
      // 시작 전 판정은 한 번 읽은 원장으로 한다. 원장과 카드 전체를 읽으므로 값마다 다시 읽지 않는다.
      // 역할이 지금 살아 있는지와 PID는 아래에서 바닥에 직접 묻는다.
      const entries = this.entries();
      const known = validRole(from) || (typeof from === 'string' && legacySuperName(entries, from) === from);
      if (!known || !validRole(to) || from === to) throw new Error('서로 다른 유효 역할명이 필요하다');
      if (existing && (cmd != null || cwd != null))
        throw new Error('--existing은 --cmd·--cwd와 함께 쓸 수 없다: 이미 떠 있는 후임의 실행 명령·폴더는 그 start 기록 값이다');
      const previous = this.lastStart(from, entries);
      if (!previous) throw new Error('선임 start 기록 없음');
      // 명령·폴더·프로필은 선임 세대를 실제로 띄운 start에서 읽는다(살아 있는 선임에 kadan start를 다시 친 기록에는 명령이 없다).
      // PID·바닥 대조는 마지막 기록(previous)으로 한다. 띄운 기록이 없는 세대는 마지막 기록 그대로라 --cmd가 필요하다.
      const launched = launchStart(this.lifecycle(from, entries)) ?? previous;
      const roleProfile = startRoleProfile({home:this.home,role:from,profile:launched.roleProfile??undefined});
      const oldPid = previous.panePid ?? previous.rottiePid;
      if (oldPid == null) throw new Error('선임 PID 기록 없음');
      this.sourceIdentity({from, oldPid, sourceEnded});
      if (!existing && (this.floor.alive(session(to)) || this.lastStart(to, entries)))
        throw new Error('후임 이름이 사용 중이거나 과거 사용됨');
      if (previous.floor && previous.floor !== this.floor.name) throw new Error('실행 바닥 불일치');
      const successor = existing ? this.existingSuccessor(to, entries) : null;
      // 자유 세션(solo)을 후임으로 받아 조직에 넣는 우회를 막는다(solo-guard.mjs).
      if (successor?.roleProfile === SOLO_PROFILE) throw new Error(soloSuccessorMessage(to));
      // 슈퍼감독 자리는 프로필과 이름 꼴로 판정하는 곳이 있다(결정 요청 권한 등). 둘 중 하나라도 아니면 넘기지 않는다.
      if (successor && roleProfile === 'super' && (successor.roleProfile !== 'super' || !isSupervisorActor(to)))
        throw new Error(`--existing 후임이 슈퍼감독 자리를 받을 수 없음(프로필 ${successor.roleProfile ?? '없음'}, 이름 ${to}): ` +
          '후임을 kadan start <이름> --profile super --cmd <명령> --reason <이유>로 띄우고, ' +
          '이름은 …슈퍼감독 또는 …슈퍼감독-숫자 꼴로 한다. 새 세션으로 넘기려면 --existing 없이 kadan refresh를 쓴다. ' +
          '이 레포에 살아 있는 슈퍼감독이 없을 때만 kadan take <이름> --profile super도 된다');
      // 기존 세션 후임의 명령·폴더는 그 세션 자신의 start 값이다. 선임 값이나 옵션으로 덮지 않는다.
      // 선임 명령을 이어받을 때만 대화 지정을 뗀다(kadan refresh와 같은 함수). 떼지 못하면 여기서 던진다: 아직 아무것도 쓰지 않았다.
      const command = successor ? successor.cmd : cmd ?? freshSessionCommand(launched.cmd)?.cmd ?? launched.cmd;
      const directory = successor ? successor.cwd : cwd ?? launched.cwd;
      if (!command || typeof command !== 'string') throw new Error('--cmd 필요: 실행 명령을 추측하지 않는다');
      if (!successor && (!directory || !path.isAbsolute(directory) || !fs.statSync(directory).isDirectory()))
        throw new Error('--cwd에 실제 절대경로가 필요하다');
      if (!hierarchy || !path.isAbsolute(hierarchy)) throw new Error('--hierarchy 절대경로 필요');
      if (!context || !path.isAbsolute(context) || !fs.statSync(context).isFile())
        throw new Error('--context에 현재 승인/작업 기준 파일 절대경로 필요');
      const graph = this.graph(hierarchy);
      if (!Object.hasOwn(graph.value, from) || (!existing && Object.hasOwn(graph.value, to)))
        throw new Error('선임 관계가 없거나 후임 관계가 이미 있음');
      if (existing) {
        // 후임이 이미 가진 줄은 받는다(전환 때 빼고 원복 때 toBefore로 돌려놓는다).
        // 후임이 선임의 상위이거나 하위를 두고 있으면 거절한다.
        const seen = new Set();
        for (let up = parentOf(graph.value, from); up != null && !seen.has(up); up = parentOf(graph.value, up)) {
          if (up === to) throw new Error(`--existing 후임이 선임의 상위(순환): ${to}; 선임 보존`);
          seen.add(up);
        }
        const child = Object.keys(graph.value).find(role => graph.value[role] === to);
        if (child !== undefined) throw new Error(`--existing 후임 아래에 하위 역할이 있음(${child}): 선임 보존`);
      }
      for (const name of fs.readdirSync(this.dir).filter(n => n.endsWith('.json'))) {
        const other = JSON.parse(fs.readFileSync(path.join(this.dir, name), 'utf8'));
        if (!['complete', 'aborted'].includes(other.phase) && [other.from, other.to].some(r => [from, to].includes(r)))
          throw new Error(`겹치는 인계가 있다: ${other.id}`);
      }
      const id = randomUUID();
      const state = { id, sourceEnded, phase: 'preparing', from, to, oldPid: String(oldPid), command, cwd: directory,
        ...(roleProfile?{roleProfile}:{}), ...(existing ? { existing: true } : {}),
        // 어려운 일 작업자의 새 후임도 어려운 일 작업자다. 이미 떠 있는 후임의 시작 기록은 건드리지 않는다.
        ...(!existing && roleProfile === 'worker' && launched.difficulty ? { difficulty: launched.difficulty } : {}),
        hierarchy, originalHierarchy: graph.text, originalHash: graph.hash,
        context, contextHash: hash(fs.readFileSync(context)), taskIds: openTaskIds(entries, from),
        createdAt: new Date(this.now()).toISOString() };
      this.save(state);
      const packet = path.join(this.dir, `${id}.md`);
      fs.writeFileSync(packet, `# 인수 확인 ${id}\n\n선임: ${from}\n후임: ${to}\n작업공간: ${directory ?? '기록 없음'}\n` +
        `원장: ${storagePath(this.home)}\n현재 승인/기준: ${context}\n` +
        `인계할 미완료 카드: ${JSON.stringify(state.taskIds)}\n관계표: ${hierarchy}\n\n` +
        '카드·결과·원장을 읽고 다음 행동을 확인하라. 이 문서는 새 구현/배포 승인이 아니다.\n' +
        '열린 업무: `kadan work list --open`\n' +
        `답하지 못한 우편: \`kadan inbox to-reply --role ${from}\` (전환 뒤에는 \`--role ${to}\`)\n` +
        '답을 기다리는 결정: `kadan decision list --status open`\n' +
        '독립적으로 확인한 근거 파일 경로와 다음 행동을 JSON에 적어라: {"taskIds":[],"evidencePaths":[],"nextAction":"..."}.\n' +
        `KADAN_ROLE=${to} kadan swap accept ${id} --receipt <절대경로> 로 인수를 확인한 뒤 응답을 끝내라.\n` +
        '전환 완료 편지 전에는 카드 발령·구현·관계 변경·선임 종료를 하지 않는다.\n', { mode: 0o600 });
      try {
      if (successor) state.newPid = String(successor.panePid ?? successor.rottiePid);
      else {
        this.start(to, command, directory, roleProfile, id);
        const started = this.lastStart(to);
        state.newPid = String(started?.panePid ?? started?.rottiePid ?? '');
      }
      this.identity(to, state.newPid);
      state.phase = 'prepared'; state.packet = packet; this.save(state);
      this.record({ kind: 'handover', phase: 'prepared', handoverId: id, from, to, taskIds: state.taskIds });
      this.send(to, `인수 준비: ${packet} 를 읽고 accept 후 입력 대기. 전환 완료 전 새 작업 금지.`, state.newPid);
      return state;
      } catch (error) {
        state.error = error.message; this.save(state);
        throw new Error(`인계 ${id} 중단, 선임 보존: ${error.message}`);
      }
    });
  }
  accept(id, receipt) {
    return this.locked(() => {
      const s = this.status(id);
      if (this.env.KADAN_ROLE !== s.to) throw new Error('인수 확인은 지정 후임 역할에서 실행');
      this.identity(s.to, s.newPid);
      if (s.phase === 'accepted') return s;
      if (s.phase !== 'prepared') throw new Error(`인수 확인 불가: ${s.phase}`);
      if (!receipt || !path.isAbsolute(receipt)) throw new Error('인수 근거 절대경로 필요');
      const bytes = fs.readFileSync(receipt); const data = JSON.parse(bytes);
      if (!Array.isArray(data.taskIds) || JSON.stringify([...data.taskIds].sort()) !== JSON.stringify(s.taskIds) ||
          !Array.isArray(data.evidencePaths) || !data.evidencePaths.length ||
          typeof data.nextAction !== 'string' || !data.nextAction.trim()) throw new Error('미완료 카드·읽은 근거·다음 행동을 확인해야 한다');
      for (const file of data.evidencePaths) if (typeof file !== 'string' || !path.isAbsolute(file) || !fs.statSync(file).isFile())
        throw new Error('읽은 근거 파일이 없음');
      s.receipt = receipt; s.receiptHash = hash(bytes); s.phase = 'accepted'; this.save(s);
      this.record({ kind: 'handover', phase: 'accepted', handoverId: id, from: s.from, to: s.to, receipt });
      return s;
    });
  }
  // 책임 이전은 원장이 기준이다. 원장에는 적었는데 상태 파일을 저장하지 못해 routes-pending에 남았으면 단계를 원장에 맞춘다:
  // finish는 거기서 이어가고, abort는 책임 이전 뒤의 규칙을 따른다(관계표를 되돌리거나 중단을 알리지 않는다).
  syncTransferred(s) {
    if ([...HANDED_OVER, 'complete'].includes(s.phase)) return;
    if (!this.entries().some(e => e.kind === 'handover' && e.phase === 'transferred' && e.handoverId === s.id &&
      e.from === s.from && e.to === s.to)) return;
    if (s.phase !== 'routes-pending')
      throw new Error(`원장에는 책임이 이미 ${s.to}에게 넘어갔는데 인계 상태는 ${s.phase}이다: 되돌리지 않는다. 원장과 상태 파일을 확인하라`);
    s.phase = 'transferred'; this.save(s);
  }
  // 선임 세션 안에서 finish를 치면 선임을 끄는 순간 이 명령도 죽어 전환이 중간에 멈춘다. KADAN_ROLE이 아니라 실제 프로세스 조상으로 본다.
  // 선임 세션이 이미 없으면 그 안에서 칠 수 없으므로 통과한다.
  assertOutsideSource(s) {
    const name = session(s.from);
    if (!this.floor.alive(name)) return;
    const table = this.readTable();
    if (!table) throw new Error('프로세스 목록을 읽지 못해 선임 세션 안에서 부른 명령인지 확인할 수 없음: 잠시 뒤 finish 다시 실행');
    if (isInPaneTree(this.floor.pid(name), { table })) throw new Error('선임 자기 종료 금지: 외부 지휘자가 finish 실행');
  }
  // activationConfirmed: 전환 완료 편지가 갔는지 모르는 인계를, 사람이 후임 화면에서 도착을 확인하고 닫는다. 편지는 다시 보내지 않는다.
  finish(id, { timeout = 90, activationConfirmed = false } = {}) {
    if (!Number.isFinite(timeout) || timeout < 0 || timeout > 300) throw new Error('timeout은 0~300초');
    return this.locked(() => {
      const s = this.status(id);
      if (s.phase === 'complete' && !activationConfirmed) return s;
      this.assertOutsideSource(s);
      if (activationConfirmed) {
        if (s.phase !== 'activation-pending')
          throw new Error(`--activation-confirmed는 activation-pending에서만 쓴다(지금 ${s.phase})`);
        this.identity(s.to, s.newPid);
        s.activationConfirmed = this.confirmation();
        return this.complete(s);
      }
      if (s.phase === 'activation-pending') throw new Error('전환 완료 편지가 갔는지 모름(activation-pending): 다시 보내지 않는다. ' +
        `후임 ${s.to} 화면을 확인하라. 편지가 도착해 있으면 finish --activation-confirmed로, 후임 세션이 없으면 abort로 닫는다`);
      if (!['accepted', 'routes-pending', 'transferred', 'stopped'].includes(s.phase)) throw new Error(`후임 인수 확인 전 종료 불가: ${s.phase}`);
      if (s.phase === 'routes-pending') this.syncTransferred(s);
      if (HANDED_OVER.includes(s.phase)) this.followSuccessor(s);
      this.identity(s.to, s.newPid);
      if (!HANDED_OVER.includes(s.phase)) {
        this.sourceIdentity(s);
        if (hash(fs.readFileSync(s.context)) !== s.contextHash || hash(fs.readFileSync(s.receipt)) !== s.receiptHash)
          throw new Error('승인/인수 근거 변경: 선임 보존, 재확인 필요');
        const entries = this.entries();
        if (JSON.stringify(openTaskIds(entries, s.from)) !== JSON.stringify(s.taskIds))
          throw new Error('선임 미완료 카드 변경: 선임 보존, 재인계 필요');
        // 전환을 쓰기 전까지의 관계표 읽기 사건 수. 그 뒤의 사건만 감시기 사본으로 확인할 수 있다. 아래에서 단계와 함께 저장한다.
        if (s.phase === 'accepted') s.routesPendingLoaded = entries.filter(e => e.kind === 'hierarchy-loaded').length;
      }
      if (s.phase === 'accepted') {
        // 잠금 안에서 지금 파일을 다시 읽어 이 인계의 줄만 대조하고 바꾼다. 준비 뒤 다른 판이 붙인 줄은 그대로 남는다.
        // 잠금을 못 얻으면 routes-pending을 저장하기 전에 실패한다.
        this.hierarchyLocked(s, file => {
          const g = this.graph(file);
          const block = routeBlock(g.value, s);
          if (block) throw new Error(`관계표가 준비 후 변경됨(${block}): 선임 보존`);
          const { next, routes } = transferRoutes(g.value, s);
          parseHierarchy(next);
          const text = JSON.stringify(next, null, 2) + '\n';
          s.routes = routes; s.routesHash = hash(text); s.routeHashes = [s.routesHash];
          s.phase = 'routes-pending'; this.save(s);
          const tmp = `${file}.${id}.tmp`;
          fs.writeFileSync(tmp, text, { mode: 0o600 }); fs.renameSync(tmp, file);
        });
      }
      if (s.phase === 'routes-pending') {
        const file = fs.realpathSync(s.hierarchy), routes = this.routes(s);
        // 감시기 사건에는 경로·지문·PID만 있다. 그래서 "인계가 직접 읽어 이 인계의 줄이 전환된 상태임을 확인한 내용"의
        // 지문을 모아 두고(routeHashes), 살아 있는 감시기가 같은 파일에서 마지막으로 읽은 것이 그중 하나여야 넘어간다.
        // 전환 뒤 다른 판이 줄을 붙이면 감시기는 새 지문을 적으므로, 기다리는 동안 파일을 다시 읽어 지문을 더한다.
        // 다시 부른 finish가 이어가도록 상태 파일에 남긴다: 전환 지문이 맨 앞, 나머지는 최근에 확인한 순서다.
        const keepHash = seen => {
          const others = (s.routeHashes ?? []).filter(h => h !== s.routesHash && h !== seen);
          if (seen !== s.routesHash) others.push(seen);
          const next = [s.routesHash, ...others.slice(1 - ROUTE_HASH_LIMIT)];
          if (JSON.stringify(next) === JSON.stringify(s.routeHashes)) return;
          s.routeHashes = next; this.save(s);
        };
        keepHash(s.routesHash); // 상한 없이 쌓인 옛 상태도 여기서 줄인다
        let current = null, currentHash = null;
        const confirm = () => {
          const text = fs.readFileSync(file, 'utf8'), seen = hash(text);
          if (seen === currentHash) return;
          const value = JSON.parse(text); parseHierarchy(value);
          const block = transferredBlock(value, s, routes);
          if (block) throw new Error(`인계 관계표 변경(${block}): 선임 보존`);
          current = value; currentHash = seen; keepHash(seen);
        };
        // 감시기가 적는 경로와 인계 상태의 경로는 링크 때문에 글자가 다를 수 있다. 실제 경로로 같은 파일인지 본다.
        const same = new Map();
        const sameFile = recorded => {
          if (!same.has(recorded)) {
            let real = null;
            try { real = fs.realpathSync(recorded); } catch { /* 없는 경로는 같은 파일이 아니다 */ }
            same.set(recorded, real === file);
          }
          return same.get(recorded);
        };
        // 인계가 보기 전에 파일이 또 바뀌었으면 감시기가 남긴 원문으로 그 내용을 확인한다. 지문이 원문과 같고 이 인계의 줄이
        // 전환된 그대로이며, 지금 표에 있는 옮긴 하위가 원문에도 모두 있을 때만이다. 아니면 던지지 않고 전처럼 기다린다.
        const snapshotConfirms = seen => {
          try {
            const text = fs.readFileSync(hierarchySnapshotPath(this.home), 'utf8');
            if (hash(text) !== seen) return false;
            const value = JSON.parse(text); parseHierarchy(value);
            return transferredBlock(value, s, routes) === null &&
              routes.children.every(role => Object.hasOwn(value, role) || !Object.hasOwn(current, role));
          } catch { return false; }
        };
        // 이 파일을 읽은 마지막 사건 하나로만 판정한다. 앞선 사건은 감시기가 그 뒤 다른 표로 바꿔 읽었다는 뜻이다.
        // 원문은 전환을 쓴 뒤의 사건에만 쓴다. 기준 수가 없는 옛 상태는 직접 확인한 지문으로만 넘어간다.
        const loaded = (entries = this.entries()) => {
          const events = entries.filter(e => e.kind === 'hierarchy-loaded');
          const at = events.findLastIndex(e => typeof e.path === 'string' && sameFile(e.path));
          if (at < 0) return false;
          const { hash: seen, pid } = events[at];
          const afterTransfer = typeof s.routesPendingLoaded === 'number' && at >= s.routesPendingLoaded;
          return (s.routeHashes.includes(seen) || (afterTransfer && snapshotConfirms(seen))) && this.watchAlive(pid);
        };
        const started = this.now();
        for (;;) {
          confirm();
          if (loaded()) break;
          if (this.now() - started >= timeout * 1000) return { ...s, waiting: 'watch 관계표 반영 확인 대기; 선임 유지' };
          this.sleep(200);
        }
        this.identity(s.to, s.newPid); this.sourceIdentity(s);
        confirm();
        if (hash(fs.readFileSync(s.context)) !== s.contextHash || hash(fs.readFileSync(s.receipt)) !== s.receiptHash)
          throw new Error('대기 중 승인/근거 변경: 선임 보존');
        const finalEntries = this.entries();
        if (JSON.stringify(openTaskIds(finalEntries, s.from)) !== JSON.stringify(s.taskIds))
          throw new Error('대기 중 카드 변경: 선임 보존');
        if (!loaded(finalEntries)) return { ...s, waiting: 'watch 관계표 반영 확인 대기; 선임 유지' };
        this.record({ kind: 'handover', phase: 'transferred', handoverId: id, from: s.from, to: s.to, taskIds: s.taskIds });
        s.phase = 'transferred'; this.save(s);
      }
      if (s.phase === 'transferred') {
        // 끄기 직전에 선임의 대화 번호를 찾아 stop 사건에 남긴다(못 찾아도 끈다). 이미 꺼져 있으면 찾을 수 없다.
        let found = { conversationMissing: 'session-gone' };
        const running = this.floor.alive(session(s.from));
        if (running) {
          this.sourceIdentity(s);
          try { found = this.stopFields(s.from); } catch { found = { conversationMissing: 'error' }; }
        }
        // 끄기 직전부터 stop 기록까지 선임의 복원 잠금을 쥔다(kadan stop·restart와 같다): 감시기가 그 사이를 죽음으로 읽지 않는다.
        // 순서는 handovers/.lock → 복원 잠금이다. 못 잡으면 선임을 끄지 않고 transferred에 남아 같은 finish로 이어간다.
        withRecoveryLock(this.home, session(s.from), () => {
          const stopOf = stopOfFor(this.entries(), session(s.from)); // 끄기 전 원장의 세대. 바로 아래 신원 대조가 그 뒤의 교체를 잡는다
          if (running) {
            this.sourceIdentity(s);
            this.floor.stop(session(s.from));
          }
          if (this.floor.alive(session(s.from))) throw new Error('선임 종료 미확인: 후임 활성화 보류');
          this.record({ kind: 'stop', role: s.from, session: session(s.from), ...stopOf, handoverId: id, ...found,
            ...this.closeWindow(this.lastStart(s.from)) });
          s.phase = 'stopped'; this.save(s);
        });
      }
      this.closeMergedQuestions(s);
      // 전송 실패/불확실 이후 finish 재호출로 같은 활성화를 중복 전송하지 않는다.
      s.phase = 'activation-pending'; this.save(s);
      try {
        this.send(s.to, `인계 전환 완료: ${id}. 선임 ${s.from} 종료·미완료 카드 ${JSON.stringify(s.taskIds)} 인수. ${s.context} 승인 범위에서 이어가라.`, s.newPid);
      } catch (error) {
        // 붙이기 전에 멈췄으면(입력 보호·PID 다름·세션 없음 등) 편지가 확실히 안 갔다. stopped로 되돌려 같은 finish로 이어가게 한다.
        // 결과 불명·전송 뒤 기록 실패·전송 도중 끊김은 되돌리지 않는다: activation-pending은 늘 "갔는지 모름"이다.
        if (error?.delivery === 'not-sent') { s.phase = 'stopped'; this.save(s); }
        throw error;
      }
      return this.complete(s);
    });
  }
  // 책임이 넘어간 뒤 한 번, 답할 사람이 없어진 질문을 닫는다(KDN-TODO-117). 실패해도 질문이 그대로 남을 뿐 인계는 이어간다.
  // 닫은 것도 실패도 없으면 상태에 아무것도 남기지 않는다.
  closeMergedQuestions(s) {
    if (s.replyWaitClose) return;
    try {
      const closed = this.closeSelfQuestions(s);
      if (!closed.length) return;
      s.replyWaitClose = { closed, failed: [] };
    } catch (error) { s.replyWaitClose = { closed: [], failed: [{ mailId: null, reason: error.message }] }; }
    this.save(s);
  }
  // 원장에서 이 인계의 확정 바로 앞까지 선임과 후임이 서로 묻고 답을 기다리던 질문 가운데, 지금도 답 대기이고 양쪽 담당이
  // 모두 후임인 것만 닫는다. 전부터 양쪽이 같던 질문은 확정 앞에서 이미 같으므로 빠진다. 그사이 온 답·취소는 그대로 둔다.
  // 비용: 인계 한 번에 우편 원장 한 번 읽기와 투영 한 번(닫을 후보가 있을 때만 두 번), 쓰기 잠금 밖이다. 원장이 10배면 10배다.
  closeSelfQuestions(s) {
    const between = m => [s.from, s.to].includes(m.currentSender) && [s.from, s.to].includes(m.currentRecipient) &&
      m.currentSender !== m.currentRecipient;
    return preparedTransaction(this.home, () => {
      const entries = readMailboxLedgerNarrow(this.home);
      if (!entries.some(e => e?.kind === 'send' && e.expectReply === true)) return [];
      const cut = entries.findIndex(e => e?.kind === 'handover' && e.phase === 'transferred' && e.handoverId === s.id);
      if (cut < 0) throw new Error('원장에서 이 인계의 책임 이전 기록을 찾지 못함');
      const now = mailboxLetters(entries).filter(m => m.mailId && isReplyWaiting(m) &&
        m.currentSender === s.to && m.currentRecipient === s.to);
      if (!now.length) return [];
      const before = new Set(mailboxLetters(entries.slice(0, cut))
        .filter(m => isReplyWaiting(m) && between(m)).map(m => m.mailId));
      return now.filter(m => before.has(m.mailId));
    }, letters => letters.map(({ mailId }) => {
      this.record({ kind: 'mail-resolve', role: s.to, mailId, mode: 'handover', handoverId: s.id,
        reason: '인계로 같은 담당이 됨' });
      return mailId;
    }), { affects: (rows, context) => rowsAffect(rows, context,
      { mails: context.value.flatMap(m => [m.mailId, m.digest]) }) });
  }
  // 전환 완료 편지 뒤의 마무리: 하위 안내와 complete 기록.
  complete(s) {
    // 직접 보고하는 하위도 새 수신자를 알아야 한다. 기존 카드의 승인 범위는 바꾸지 않는다.
    // 보내기 전에 "모름"으로 적어 둔다: 도중에 끊긴 인계를 --activation-confirmed로 닫을 때 같은 하위에게 두 번 보내지 않는다.
    s.childNotices ??= [];
    const noticed = new Set(s.childNotices.map(notice => notice.role));
    for (const [child, parent] of Object.entries(JSON.parse(s.originalHierarchy))) {
      // 후임 자신이 선임 아래 줄이었으면(기존 세션 후임) 자기에게 "상위가 자기로 바뀜"을 보내지 않는다.
      if (parent !== s.from || child === s.to || noticed.has(child) || !this.floor.alive(session(child))) continue;
      const notice = { role: child, sent: false, error: SEND_UNKNOWN };
      s.childNotices.push(notice); this.save(s);
      const message = `직속 감독 인계: ${s.from} → ${s.to}, 인계 ${s.id}. ` +
        `앞으로 질문·완료 통지는 ${s.to}에게 보내라. 기존 카드·승인 범위 유지.`;
      try {
        this.send(child, message);
        notice.sent = true; delete notice.error;
      } catch (error) {
        notice.error = error.message;
        // 창이 보류라 확실히 안 갔을 때만 우편함에 보관해 감시기의 미확인 우편 안내에 맡긴다(종결 통지 notifySession과 같은 기준).
        if (isNotificationHold(error)) try {
          const { mailId } = this.store(child, message);
          Object.assign(notice, { status: 'stored', mailId }); delete notice.error;
        } catch (storeError) { notice.error += ` — 우편함 보관도 실패: ${storeError.message}`; }
      }
    }
    s.phase = 'complete'; this.save(s);
    this.record({ kind: 'handover', phase: 'complete', handoverId: s.id, from: s.from, to: s.to, taskIds: s.taskIds,
      ...(s.activationConfirmed ? { activationConfirmed: s.activationConfirmed } : {}) });
    return s;
  }
  // 책임을 넘기기 전에 닫은 인계를 후임에게 한 번 알린다(KDN-TODO-540). 준비할 때의 그 후임이 살아 있을 때만이다.
  // 못 알려도 중단은 이미 끝났다. 이유를 상태에 남기고, 보관하거나 다시 보내지 않는다. 돌려주는 값은 경고에 붙일 한 문장이다.
  noticeAborted(s, reached) {
    const notice = s.successorNotice = { role: s.to, sent: false, error: SEND_UNKNOWN };
    this.save(s);
    try {
      if (reached === 'preparing') throw new Error('후임 준비가 끝나기 전에 멈춘 인계');
      if (!this.floor.alive(session(s.to))) throw new Error('후임 세션 없음');
      this.identity(s.to, s.newPid);
      this.send(s.to, `인계 중단: ${s.id}. 선임 ${s.from}의 책임은 넘어오지 않았다. ` +
        '이 인계의 accept·카드 발령·구현을 하지 말고 입력 대기로 돌아가라.', s.newPid);
      notice.sent = true; delete notice.error;
    } catch (error) { notice.error = error.message; }
    this.save(s);
    return notice.sent ? `후임 ${s.to}에게 중단을 알렸다. `
      : `후임 ${s.to}에게 중단을 알리지 못했다(${notice.error}). 살아 있으면 직접 알려라. `;
  }
  // sourceGone: 책임을 넘기기 전에 선임 세션이 끝난(또는 다시 뜬) 인계를 사람이 확인하고 닫는다. 되돌리는 일은 보통 abort와 같다.
  abort(id, { sourceGone = false } = {}) {
    return this.locked(() => {
      const s = this.status(id);
      if (s.phase === 'aborted') return s;
      this.syncTransferred(s);
      if (sourceGone && [...HANDED_OVER, 'complete'].includes(s.phase))
        throw new Error(`--source-gone은 책임 이전 전에만 쓴다(지금 ${s.phase})`);
      if (HANDED_OVER.includes(s.phase)) return this.closeWithoutSuccessor(s);
      if (s.phase === 'complete') throw new Error('책임 이전 후 abort 불가: 현재 후임으로 복구');
      let gone = null;
      if (sourceGone) gone = this.sourceGone(s);
      else try { this.sourceIdentity(s); } catch (error) {
        error.message += '. 선임 세션이 끝난 것을 확인했으면 abort --source-gone으로 닫는다';
        throw error;
      }
      // 전환을 쓰기 전(routes-pending 앞)이면 인계가 관계표를 고친 적이 없다. 다른 판이 줄을 붙였어도 건드리지 않는다.
      if (s.phase === 'routes-pending') this.hierarchyLocked(s, file => {
        const g = this.graph(file), routes = this.routes(s);
        const table = gone ? withoutReregistered(g.value, s, routes) : g.value;
        const changed = transferredBlock(table, s, routes);
        if (!changed) {
          // 전환 때 바꾼 줄만 되돌린다. 되돌린 표가 깨지면(예: 줄이 없던 후임 아래 새 하위) 쓰지 않는다.
          const next = revertRoutes(table, s, routes);
          try { parseHierarchy(next); }
          catch (cause) { throw new Error(`관계표 충돌(${cause.message}): 자동 원복 금지`, { cause }); }
          const tmp = `${file}.${id}.abort`;
          fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 }); fs.renameSync(tmp, file);
        } else if (routeBlock(g.value, s)) throw new Error(`관계표 충돌(${changed}): 자동 원복 금지`);
        // 선임·하위 줄이 준비 때 그대로여도 후임 줄이 전환 직전 값과 다르면 누가 손댄 것이다.
        else if ((parentOf(g.value, s.to) ?? null) !== routes.toBefore)
          throw new Error(`관계표 충돌(후임 줄이 전환 직전 값 ${routes.toBefore ?? '없음'}이(가) 아님): 자동 원복 금지`);
        // 그 밖은 이 인계의 줄이 모두 쓰기 직전 그대로다: 전환을 쓰기 전에 멈춘 것이라 되돌릴 것이 없다.
      });
      if (gone) s.sourceGone = gone;
      const reached = s.phase;
      s.phase = 'aborted'; this.save(s);
      this.record({ kind: 'handover', phase:'aborted', handoverId:id, from:s.from,to:s.to, ...(gone ? { sourceGone: gone } : {}) });
      const told = this.noticeAborted(s, reached);
      const ended = !gone ? '' : `선임 세션이 끝난 인계를 닫음: 책임은 ${s.from}에게 그대로 남는다. ` + (gone.restarted
        ? `다시 떠 있는 선임 ${s.from}은 그대로 둔다. `
        : `이어받게 하려면 kadan swap ${s.from} --source-ended --to <새 후임>. `);
      return {...s, warning: ended + told + (s.existing
        ? '후임은 이미 떠 있던 세션이라 끄지 않고 그대로 둔다. watch 원복 확인 뒤 선임 재개'
        : '후임은 자동 삭제하지 않음. watch 원복 확인 뒤 선임 재개; 후임의 역할/작업 상태를 확인해 따로 정리')};
    });
  }
  // 후임 세션이 없다고 확인될 때만 지나간다. alive의 false에는 바닥 조회 실패도 섞이므로 세션 목록을 엄격하게 읽어 가른다.
  // 목록을 못 읽으면 그 오류로 거절한다. tmux 서버가 없다고 확인된 실패(serverAbsent)만 세션 없음이다.
  assertSuccessorGone(s) {
    const name = session(s.to);
    let alive = this.floor.alive(name);
    if (!alive && this.floor.list) {
      try { alive = this.floor.list({ strict: true }).some(item => item.session === name && item.alive !== false); }
      catch (error) { if (error.serverAbsent !== true) throw error; }
    }
    if (alive) throw new Error(`책임 이전 후 abort 불가: 후임이 살아 있어 닫지 않는다(${s.to}). ` +
      (s.phase === 'activation-pending'
        ? '편지가 갔는지 모르니 후임 화면을 확인하고, 도착해 있으면 finish --activation-confirmed로 닫아라' : 'finish로 이어가라'));
  }
  // 책임을 넘긴 뒤 후임 세션이 없어진 인계를 "후임 없이 닫음"으로 끝낸다. 책임은 원장대로 후임 이름에 남는다.
  // 선임을 끄지도 되살리지도 않고, 관계표를 고치거나 편지를 보내지도 않는다. 남은 자리는 상태 파일과 경고로 알린다.
  closeWithoutSuccessor(s) {
    this.assertSuccessorGone(s);
    const sourceAlive = this.floor.alive(session(s.from));
    let hierarchy = null, ownerlessWorks = null;
    // 읽지 못해도 닫는다. 모르는 것은 null로 남기고 모른다고 알린다.
    try {
      const { value } = this.graph(s.hierarchy);
      hierarchy = { successorParent: parentOf(value, s.to) ?? null,
        children: Object.keys(value).filter(role => value[role] === s.to), sourceListed: Object.hasOwn(value, s.from) };
    } catch { /* 모름 */ }
    try {
      // 열린·보류 업무 수 × 확정 인계 수만큼이다. 사람이 abort를 부를 때 한 번 읽는다.
      const entries = this.entries(), gone = sourceAlive ? [s.to] : [s.to, s.from];
      ownerlessWorks = this.readWorks().filter(w => gone.includes(effectiveWorkOwner(w, entries)))
        .map(w => w.key).sort();
    } catch { /* 모름 */ }
    // 위에서 관계표·원장·업무를 읽는 사이 후임이 떴을 수 있다. 저장 직전에 한 번 더 본다.
    this.assertSuccessorGone(s);
    s.closedWithoutSuccessor = { sourceAlive, hierarchy, ownerlessWorks };
    s.phase = 'aborted'; this.save(s);
    this.record({ kind: 'handover', phase: 'aborted', handoverId: s.id, from: s.from, to: s.to,
      withoutSuccessor: true });
    const table = !hierarchy ? '관계표를 읽지 못함: 직접 확인'
      : `관계표는 그대로: 후임 ${s.to}의 상위 ${hierarchy.successorParent ?? '(줄 없음)'}, ` +
        `하위 ${hierarchy.children.join(', ') || '없음'}, 선임 줄 ${hierarchy.sourceListed ? '있음' : '없음'}`;
    const owned = !ownerlessWorks ? '업무 목록을 읽지 못함: 책임자 없는 업무를 직접 확인'
      : ownerlessWorks.length ? `책임자가 살아 있지 않은 업무 ${ownerlessWorks.length}건: ${ownerlessWorks.join(', ')}`
        : '책임자가 살아 있지 않은 업무 없음';
    return { ...s, warning: `후임 없이 닫음: 책임은 ${s.to}에게 넘어갔지만 세션이 없다. ` +
      `선임 ${s.from}은 ${sourceAlive ? '아직 살아 있음(끄지 않음)' : '꺼진 채 되살리지 않음'}. ${table}. ${owned}. ` +
      `이어받게 하려면 kadan swap ${s.to} --source-ended --to <새 후임>` };
  }
}
