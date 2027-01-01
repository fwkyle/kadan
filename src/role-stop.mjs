// Why: `kadan stop`의 본체. 실패해도 프로세스를 끝내지 않고 결과를 돌려준다 — 여러 세션을 차례로 꺼야 하는 호출자
// (업무 마감 때 함께 끄기)가 한 세션의 실패로 멈추지 않게 한다. `kadan stop`의 출력·종료 코드·순서는 예전과 같다:
// 소유 확인 → 대화 번호 찾기 → (복원 잠금 안에서) 멈춤 표시 → 소유 재확인 → 끄기 → 창 정리 → 원장 기록.
// 대화 번호 찾기는 끄기 앞에서 하고, 못 찾아도 끈다(role-conversation.mjs). 찾는 동안 pane이 바뀌면 끄기 직전 소유 재확인이 막는다.
// 자기 세션을 끄는 경우(selfStop이 참)만 끄기부터를 분리된 프로세스가 같은 `stopRole`로 처음부터 다시 한다(self-stop.mjs).
// 앞쪽은 아래 거절 확인까지만 하고 넘긴다. 순서·출력·기록은 같다.
// 비용: 살아 있는 세션을 끌 때 이 함수의 원장 읽기는 1번이다(소유 확인). 대화 찾기와 창 정리는 그 읽기를 다시 쓴다.
// (beforeStop으로 넘겨받은 확인이 따로 읽는 것 — 자유 세션 승격의 끄기 직전 재대조 등 — 은 여기에 넣지 않았다.)
import { taskIdentity } from "./task-identity.mjs";
import { CardStore } from "./card-store.mjs";
import { WorkStore } from "./work-store.mjs";
import { withEffectiveOwner } from "./handover-state.mjs";
import { floor as defaultFloor } from "./floor.mjs";
import { appendLedger, readLedger } from "./ledger.mjs";
import { storageTransaction, storageVersion } from "./storage.mjs";
import { currentRottieWindow } from "./restore.mjs";
import { readSettings } from "./runner-settings.mjs";
import { sessionOwner, assertSessionOwner } from "./session-ownership.mjs";
import { TARGETS, acquireReviveLock, lockWaitMs, reclaimLog, legacyLog, markStopped, unmarkStopped, readReviveState } from "./revive.mjs";
import { pendingCardsFor, buildStopLedgerEntry, closeStartedWindow } from "./cli-start-support.mjs";
import { stopConversationFields, lookupDeps, launchStart } from "./role-conversation.mjs";
import { serverAbsent as tmuxServerAbsent } from "./floor-tmux.mjs";
import { paneInfo } from "./commands/restart.mjs";
import { isIntendedStop, isLifecycle, isSleepStop, startDigest, stopOfFor, withoutLateStops } from "./lifecycle-tail.mjs";
import { withRecoveryLock } from "./secretary-resume.mjs";
import { Mailbox } from "./mailbox.mjs";
import { readActiveHierarchy } from "./hierarchy-register.mjs";
import { USER_RECIPIENT } from "./hierarchy.mjs";
import { isUserActor } from "./actors.mjs";
import { canonicalRoleName } from "./cli-basics.mjs";

const OWNED_WORKS_MAX = 20;
// 이 역할이 현재 owner인 열린 업무 키. 끄면 주인 없는 업무가 되므로 알린다(막지 않는다). 못 읽으면 알리지 않고 끈다.
function ownedOpenWorks(role, entries, readWorks) {
  try {
    return readWorks().map(w => withEffectiveOwner(w, entries)).filter(w => w.status === "open" && w.owner === role)
      .map(w => w.key).sort();
  } catch { return []; }
}

// 열린 업무의 책임 역할이 꺼졌는데 끈 쪽이 직속 상위가 아니면 상위는 모른다. 그 상위의 우편함에 1통 남긴다(KDN-TODO-146).
// stop 기록을 실제로 쓴 뒤 그 기록마다 한 번만 부르므로 같은 종료로 두 통이 가지 않는다(넘긴 앞쪽·이미 꺼진 역할은 기록을 쓰지 않는다).
// 상위를 하나로 정할 수 없으면 보내지 않고 적는다. 우편 실패는 끈 결과를 바꾸지 않는다. 사용자에게는 보내지 않는다.
// 비용: 원장은 이미 읽은 것(entries)을 쓴다. 더 읽는 것은 관계표 파일 하나, 쓰는 것은 우편 한 건이다.
function tellParent({ role, home, entries, entry, log, warn }) {
  const works = entry.ownedOpenWorks ?? [];
  if (!works.length) return;
  const count = `${works.length}건${works.length < OWNED_WORKS_MAX ? "" : " 이상"}`; // 기록은 상한까지만 적는다
  const skip = why => warn(`상위에게 알리지 않았습니다(${why}) — 열린 업무 ${works.join(", ")}을(를) 이어갈 역할을 직접 정하세요`);
  const parents = readActiveHierarchy(entries);
  if (!parents) return skip("역할 관계표가 없거나 읽지 못함");
  const parent = Object.hasOwn(parents, role) ? parents[role] : null;
  if (!parent) return skip("관계표에 이 역할의 상위가 없음");
  if (parent === USER_RECIPIENT) { if (!isUserActor(entry.by)) skip("상위가 사용자임"); return; }
  if (canonicalRoleName(parent) === canonicalRoleName(entry.by)) return;
  try {
    new Mailbox(home, parent).sendUnlinked({ by: entry.by, message: [
      `역할이 꺼졌습니다: ${role} (끈 쪽: ${entry.by})`,
      `이 역할이 책임(owner)인 열린 업무 ${count}: ${works.join(", ")}`,
      `할 일: 다시 열려면 kadan wake ${role}, 다른 역할에 맡기려면 kadan work update <업무키> --revision <최신값> --owner <역할> --note <이유>`,
    ].join("\n") });
    log(`상위 ${parent}의 우편함에 이 종료를 알렸습니다(열린 업무 ${count})`);
  } catch (error) { skip(`우편 저장 실패: ${error.message}`); }
}

// 세션이 이미 없는 역할(재부팅·창 닫힘으로 사라진 세션)의 꺼짐 기록만 남긴다(2026-11-26). 끄는 것이 없으니 PID 대조·대화 번호 조회·
// 창 정리는 건너뛴다. 이 기록이 있어야 대시보드 지도가 "세션 사라짐"(빨강) 대신 꺼진 역할로 읽고 관계표 정리가 종료 시각을 안다.
// 막는 경우: 그 세션의 start 기록 없음(오타 — 예전과 같은 "세션 없음" 문구), 세션 목록을 못 읽음(없다고 확인된 때만 기록),
// 이미 꺼짐으로 기록됨(중복 없이 안내만).
// "이미 꺼짐"은 감시와 같은 판정(마지막 수명 사건이 restart 아닌 stop)이다. 마지막이 restart stop이면 기록한다(재시작 도중 사라진 세션).
// 겹친 호출·그 사이의 재시작(검수 exec-61aef215 발견 4): 관측(원장 읽기 → 세션 목록)과 쓰기 사이에 다른 stop이나 새 start가 끼어들 수 있다.
// 쓰기는 원장 쓰기 잠금(storageTransaction) 안에서 하고, 그 안에서 이 세션의 마지막 수명 사건이 관측 때와 같은지 다시 본다.
// 다른 호출이 이미 꺼짐을 적었으면 중복 없이 안내만 하고, 새 start가 들어왔으면 기록하지 않는다(새 세대를 정상 종료로 적지 않는다).
// 쓰기 잠금 안에서는 원장을 읽지 않는다 — 원장 버전(마지막 사건 번호)만 관측 때와 비교한다. 같으면 그 사이 붙은 사건이 없으니 그대로 쓰고,
// 다르면 빈손으로 잠금을 놓고 잠금 밖에서 다시 읽어 이 세션의 수명 사건을 비교한 뒤 다시 들어간다(최대 RECHECKS번).
// 이유: 쓰기 잠금을 쥔 채 원장 전체를 읽으면 다른 쓰기(감시 포함)가 그동안 기다린다(storage.mjs prepareOutsideLock의 2026-09-24 실측).
// 비용: 잠금 밖 원장 읽기 1번 + 그 사이 다른 사건이 붙은 횟수만큼(최대 RECHECKS - 1번) 더. 원장이 10배면 읽기 한 번이 10배다.
// 잠재움(2026-12-03)과의 두 전환도 이 길로 쓴다(세션은 이미 없다, 원장 버전 재확인은 같다):
// - 잠재움 → 종료(`kadan stop <잠든 역할>`): sleep 없는 stop을 덧붙이고 앞 stop의 대화 번호·sleepHeldWorks를 옮겨 적는다.
//   reopen은 마지막 stop의 번호로 열므로, 옮겨 적지 않으면 종료로 바꾼 순간 다시 열 수 없게 된다. 이때부터 24시간 뒤 관계표 정리 대상이다.
// - 꺼짐 → 잠재움(`kadan sleep <꺼진 역할>`, sleep.record): 판정(sleep-check.mjs)이 다시 열 수 있다고 본 마지막 stop의 번호를 옮겨 적는다.
//   판정이 본 stop(sleep.record.last)이 지금도 마지막 수명 사건일 때만 쓴다. 그 stop에 sleepHeldWorks가 있으면
//   (잠재움 → 종료로 옮겨 적힌 것) 새 잠재움 줄로 다시 옮겨 적는다 — 안 그러면 깨울 때 그 업무를 풀지 못한다.
// - 두 전환은 tmux 서버가 없어 세션 목록을 못 읽어도 된다(2026-12-03 검수 d18167ed-5): 마지막 역할을 끄면
//   서버도 끝난다. 서버가 없다고 적극 확인된 때(serverAbsent)만 "세션 없음"으로 보고, 그 밖의 목록 실패와
//   잠재움과 무관한 꺼짐 기록은 예전 그대로 거절한다.
const RECHECKS = 3;
const lifecycleOf = (entries, session) =>
  withoutLateStops(entries.filter(e => isLifecycle(e) && e.session === session));
function recordGoneStop({ role, session, home, floor, log, warn, announce, sleep = null, serverAbsent = () => false }) {
  const refuse = (message) => ({ ok: false, code: 1, message, ...(sleep ? { kind: "refused" } : {}) });
  const already = (last) => {
    log(`이미 꺼짐으로 기록됨: ${session}${last.t ? ` (${last.t})` : ""} — 다시 기록하지 않습니다`);
    return { ok: true, session, windowIncomplete: false, alreadyRecorded: true };
  };
  // 버전을 원장 읽기보다 먼저 적는다: 그 뒤에 붙은 사건은 무엇이든 버전을 올린다.
  let version = storageVersion(home);
  const entries = readLedger(home);
  try { sessionOwner(entries, session, role); } catch (error) { return refuse(error.message); }
  // 시작 기록이 없는 이름은 예전과 똑같이 거절한다(출력·종료 코드 불변).
  if (!entries.some(e => e?.kind === "start" && e.session === session)) return refuse(`세션 없음: ${session}`);
  const seen = lifecycleOf(entries, session), last = seen.at(-1);
  try {
    if (floor.list({ strict: true }).some(s => s.session === session && s.alive !== false)) {
      return refuse(`세션 상태가 엇갈립니다: ${session} — 꺼짐으로 기록하지 않았습니다. 잠시 뒤 다시 치세요`);
    }
  } catch (error) {
    let absent = false;
    if (sleep || isSleepStop(last)) { try { absent = serverAbsent() === true; } catch { absent = false; } }
    if (!absent) return refuse(`세션 상태를 확인하지 못해 꺼짐으로 기록하지 않았습니다: ${error.message}`);
  }
  // 이미 그 상태인가: stop은 "잠재움이 아닌 일부러 끈 stop", sleep은 "잠재움 stop"이 마지막일 때다.
  const settled = e => (sleep ? isSleepStop(e) : isIntendedStop(e) && !isSleepStop(e));
  const done = e => (sleep ? { ok: true, session, windowIncomplete: false, alreadyAsleep: true } : already(e));
  if (settled(last)) return done(last);
  let entry, message, extra;
  const stopOf = stopOfFor(entries, session);
  if (sleep) {
    if (JSON.stringify(last) !== JSON.stringify(sleep.record.last)) {
      return refuse(`확인하는 사이 ${session}의 시작·종료 기록이 바뀌었습니다 — 잠재움으로 기록하지 않았습니다. 상태를 확인한 뒤 다시 치세요`);
    }
    // 시각을 여기서 정한다: 응답의 sleptAt과 원장의 t가 같은 값이어야 한다(원장 쓰기는 넘긴 t를 그대로 쓴다).
    const carried = Array.isArray(last?.sleepHeldWorks) ? last.sleepHeldWorks : [];
    entry = { t: new Date().toISOString(), ...buildStopLedgerEntry({ role, session }), ...stopOf, sessionGone: true, sleep: true,
      conversation: sleep.record.conversation, conversationStart: sleep.record.conversationStart,
      ...(sleep.repoRoot ? { repoRoot: sleep.repoRoot } : {}),
      ...(sleep.forced?.length ? { sleepForced: sleep.forced } : {}),
      ...(carried.length > 0 ? { sleepHeldWorks: carried } : {}) };
    message = null;
    extra = { sleepRecorded: true };
  } else if (isSleepStop(last)) {
    const heldWorks = Array.isArray(last.sleepHeldWorks) ? last.sleepHeldWorks : [];
    entry = { ...buildStopLedgerEntry({ role, session }), ...stopOf, sessionGone: true, sleepEnded: true,
      ...(last.conversation ? { conversation: last.conversation, conversationStart: last.conversationStart } : {}),
      ...(heldWorks.length > 0 ? { sleepHeldWorks: heldWorks } : {}) };
    message = `잠재움을 끝냄: ${session} — 24시간 뒤 관계표 정리 대상${heldWorks.length > 0 ? ` · 보류로 남는 업무 ${heldWorks.length}개` : ""}`;
    extra = { sleepEnded: true };
  } else {
    const owned = announce(entries);
    entry = { ...buildStopLedgerEntry({ role, session }), ...stopOf, sessionGone: true, conversationMissing: "session-gone",
      ...(owned.length > 0 ? { ownedOpenWorks: owned.slice(0, OWNED_WORKS_MAX) } : {}) };
    message = `꺼짐으로 기록함: ${session} — 세션은 이미 없었습니다`;
    extra = {};
  }
  for (let attempt = 0; attempt < RECHECKS; attempt++) {
    const written = storageTransaction(home, () => {
      if (storageVersion(home) !== version) return false;
      appendLedger(entry, home);
      return true;
    });
    if (written) {
      if (message) log(message);
      if (!sleep) tellParent({ role, home, entries, entry, log, warn });
      return { ok: true, session, windowIncomplete: false, entry, recordOnly: true, ...extra };
    }
    // 그 사이 원장에 무언가 붙었다. 잠금 밖에서 다시 읽어 이 세션의 수명 사건이 그대로인지 본다.
    version = storageVersion(home);
    const now = lifecycleOf(readLedger(home), session), lastNow = now.at(-1);
    if (settled(lastNow)) return done(lastNow);
    // 수명 사건 수와 마지막 사건이 모두 같아야 같은 세대다(시각만 비교하지 않는다 — 같은 밀리초의 사건이 있을 수 있다).
    if (now.length !== seen.length || JSON.stringify(lastNow) !== JSON.stringify(last)) {
      return refuse(`확인하는 사이 ${session}의 시작·종료 기록이 바뀌었습니다 — 꺼짐으로 기록하지 않았습니다. 상태를 확인한 뒤 다시 치세요`);
    }
  }
  return refuse(`원장에 다른 기록이 계속 붙어 확인을 마치지 못했습니다: ${session} — 꺼짐으로 기록하지 않았습니다. 잠시 뒤 다시 치세요`);
}

// 반환: {ok: false, message, code} — 끄지 않았다. {ok: true, session, windowIncomplete, entry} — 껐고 기록했다.
// recordGone(`kadan stop`만 켠다): 세션이 이미 없으면 꺼짐 기록만 남긴다 → {ok: true, recordOnly: true, entry} 또는 {ok: true, alreadyRecorded: true}.
// {ok: false, stopped: true, error} — 세션은 껐지만 창 정리·기록에서 예외가 났다(호출자가 다시 던지거나 보고한다).
// {ok: true, session, handedOff: true, logPath} — 자기 세션이라 끄기부터를 분리된 프로세스에 넘겼다(selfStop 때만).
// log는 stdout, warn은 stderr 줄이다. lookup은 시험에서 가짜 조회를 넣는 자리다.
// sleep일 때만 거절에 kind가 붙는다(stop의 반환 모양은 그대로다): refused(끄기 전 확인) · handoff-failed · stop-failed(끄기 직전 확인·끄기 실패)
//   · generation-changed(판정이 본 세대가 아니다 — 시작 기록의 지문이나 pane PID가 그 사이 바뀌었다. 끄지 않는다).
// serverAbsent: tmux 서버가 없음을 적극 확인하는 함수(시험 주입). 잠재움 ↔ 꺼짐 전환에서만 쓴다(recordGoneStop).
// sleep(`kadan sleep`만 넘긴다, 본체는 commands/sleep.mjs): 잠재움으로 끈다. 거절 판정은 부르는 쪽이 끝내고 온다(sleep-check.mjs).
//   {conversation: {conversation, conversationStart} 판정이 찾은 대화 번호(다시 찾지 않는다), forced: [넘긴 거절 코드], repoRoot,
//    hold(): 세션을 끈 뒤 업무 보류 → {held, skipped}, revert(held): 기록 실패 때 되돌리기 → 못 되돌린 것,
//    record: 세션이 이미 없는 역할을 잠재움으로 기록만 할 때의 {last, conversation, conversationStart}}
//   대화 번호가 없으면 끄지 않는다. 안내 두 줄(미확정 카드·owner 업무)과 "종료됨" 줄은 내지 않는다(출력은 부르는 쪽이 낸다).
//   반환에 held·holdSkipped가 더해진다. 기록 실패({stopped: true})에는 heldLeft(못 되돌린 보류)가 붙는다.
export function stopRole({ role, session, home, floor = defaultFloor, log = console.log, warn = console.error, beforeStop = null,
  selfStop = null, recordGone = false, sleep = null, serverAbsent = tmuxServerAbsent,
  readWorks = () => new WorkStore(home).listWatch(),
  lookup = input => stopConversationFields({ ...input, deps: lookupDeps({ paneInfo }) }) }) {
  const infrastructure = TARGETS.includes(role);
  // 기반 프로세스 4개의 stop은 `kadan up --auto`와 같은 잠금 아래에서 돈다. 안 그러면 끄는 도중 자동 실행이 세션이 없는 것을 보고 되살린다.
  // 잠금을 못 잡으면 끄지 않고 안내한다(사람 명령을 조용히 무시하지 않는다).
  const release = infrastructure ? acquireReviveLock(home, { waitMs: lockWaitMs(), onReclaim: reclaimLog, onLegacy: legacyLog }) : () => {};
  if (!release) return { ok: false, code: 1, message: `자동 되살리기(kadan up --auto)가 실행 중이라 끄지 않았습니다. 잠시 뒤 다시 kadan stop ${role}를 치세요` };
  const refuse = (message, kind = "refused") => { release(); return { ok: false, code: 1, message, ...(sleep ? { kind } : {}) }; };
  // 미확정 카드·열린 업무 안내 두 줄. 세션을 끄는 길과 꺼짐만 기록하는 길이 같이 쓴다. 돌려주는 값은 owner인 열린 업무 키다.
  const announce = (entries) => {
    // 잠재우기는 이 둘을 거절 판정으로 이미 보았다. 문구("종료하면 화면이 사라진다")도 맞지 않아 안내하지 않고 owner 업무 키만 구한다.
    if (sleep) return infrastructure ? [] : ownedOpenWorks(role, entries, readWorks);
    const pending = pendingCardsFor(taskIdentity(new CardStore(home).listSummaries()).project(entries), role);
    if (pending.length > 0) {
      log(`미확정 카드 ${pending.length}건: ${pending.join(", ")} — 종료하면 화면이 사라진다. 확인했으면 kadan done ${role} <카드id> <ok|failed>`);
    }
    const owned = infrastructure ? [] : ownedOpenWorks(role, entries, readWorks);
    if (owned.length > 0) {
      log(`이 역할이 owner인 열린 업무 ${owned.length}건: ${owned.slice(0, OWNED_WORKS_MAX).join(", ")}${owned.length > OWNED_WORKS_MAX ? " 외" : ""} — 끄면 주인 없는 업무가 된다`);
    }
    return owned;
  };
  if (!floor.alive(session)) {
    // 기반 프로세스는 꺼짐 기록을 만들지 않는다: stop 기록이 생기면 `kadan up --auto`가 되살리기를 건너뛴다(잠긴 규칙 3).
    if (!recordGone || infrastructure) return refuse(`세션 없음: ${session}`);
    if (sleep && !sleep.record) return refuse(`세션 없음: ${session}`, "stop-failed");
    const record = () => recordGoneStop({ role, session, home, floor, log, warn, announce, sleep,
      serverAbsent: () => floor.name === "tmux" && serverAbsent() === true });
    // 다른 stop이 방금 끄고 아직 기록 전일 수 있다. 같은 복원 잠금에서 그 기록을 기다린 뒤 원장을 읽어야 같은 종료를 두 번 적고 두 번 알리지 않는다.
    // sleep은 부르는 쪽(commands/sleep.mjs)이 이미 쥐고 있어 다시 잡지 않는다. 기반 프로세스는 위에서 돌아가 revive.lock2와 겹치지 않는다.
    if (sleep) return record();
    let gone = null;
    try { withRecoveryLock(home, session, () => { gone = record(); }); }
    catch (error) {
      if (!gone) return refuse(error.message);
      warn(error.message); // 기록은 끝났고 잠금만 풀지 못했다(아래 끄기와 같다)
    }
    return gone;
  }
  const entries = readLedger(home);
  let owner;
  try { owner = sessionOwner(entries, session, role); }
  catch (error) { return refuse(error.message); }
  // pane PID가 시작 기록과 다르면 판정이 본 세대가 아니다. 끄기 직전 대조(아래)와 같은 종류로 알린다
  // (2026-12-03 재검수 54c77c4b-1). kind는 sleep일 때만 붙으므로 stop의 반환은 그대로다.
  let pid;
  try { pid = floor.pid(session); assertSessionOwner(owner, pid, { infrastructure }); }
  catch (error) { return refuse(error.message, "generation-changed"); }
  const owned = announce(entries);
  // 자기 세션이면 끄는 순간 이 프로세스도 죽는다. 표시·대화 조회·끄기는 pane 밖의 분리된 프로세스가 처음부터 다시 한다.
  // 자기 세션 판정은 프로세스 조상으로 한다. PID는 방금 소유를 확인한 값을 쓴다(다시 읽다 비면 남의 세션으로 본다).
  // 넘기지 못하면 아무것도 바꾸지 않고 거절한다(표시 저장 전이다).
  let self = false;
  try { self = Boolean(selfStop?.isSelf(pid)); } catch { self = false; }
  if (self) {
    let handed;
    try { handed = selfStop.handoff({ role, session, home }); }
    catch (error) { return refuse(`자기 세션 ${sleep ? "잠재우기" : "종료"}를 넘기지 못했습니다: ${error.message} — 끄지 않았습니다`, "handoff-failed"); }
    release();
    log(`자기 세션 ${sleep ? "잠재우기" : "종료"}를 분리된 프로세스로 넘김(기록: ${handed.logPath} — 문제없이 끝나면 지워집니다)`);
    return { ok: true, session, handedOff: true, logPath: handed.logPath };
  }
  // 끄기 앞에서 대화 번호를 찾는다. 조회는 던지지 않게 만들어져 있지만, 끄기가 조회 때문에 막히지 않도록 한 번 더 감싼다.
  let conversation;
  if (sleep) {
    // 깨울 수 없으면 재우지 않는다. 판정이 찾은 번호를 그대로 쓴다(끄기 직전 소유 재확인이 그 사이 pane 변화를 막는다).
    conversation = sleep.conversation;
    if (!conversation?.conversation) return refuse(`대화 번호가 없어 재우지 않았습니다: ${session}`, "stop-failed");
    // 판정이 번호를 찾은 세대가 지금 읽은 원장의 세대와 같은가(2026-12-03 검수 d18167ed-1). 판정 뒤 같은 이름의
    // 새 프로세스가 떴으면 소유 확인은 새 시작 기록과 새 PID로 통과해 버린다. 지문이 다르면 끄지 않는다.
    const launched = launchStart(entries.filter(e => e.session === session));
    if (!launched || startDigest(launched) !== conversation.conversationStart) {
      return refuse(`확인하는 사이 ${session}의 시작 기록이 바뀌었습니다 — 재우지 않았습니다. 상태를 확인한 뒤 다시 치세요`,
        "generation-changed");
    }
  } else {
    try { conversation = lookup({ session, entries, floorName: floor.name, infrastructure, readSettings: () => readSettings(home) }); }
    catch { conversation = { conversationMissing: "error" }; }
  }
  const stopAndRecord = () => {
    // 순서: 멈춤 표시를 먼저 저장하고 그다음 세션을 끈다. 끄기가 실패하면 표시를 이전 상태로 되돌린다
    // (세션이 그대로 살아 있으니 "끈 것"이 아니다. 오류는 사람이 본다).
    let marked = null;
    try {
      marked = markStopped(home, role);
      // 마지막 안전장치: 저장한 표시를 다시 읽어 이 대상이 실제로 stopped인지 확인한다. 아니면 끄지 않는다(끈 것이 되살아나는 일을 막는다).
      if (marked && readReviveState(home).targets?.[role]?.state !== "stopped") throw new Error("표시가 저장되지 않았다");
    } catch (error) { return refuse(`자동 되살리기 멈춤 표시 실패: ${error.message} — 끄지 않았습니다`, "stop-failed"); }
    try {
      // 선택: 끄기 직전 확인(업무 마감의 끄기만 넘긴다). 대화 번호 조회가 끝난 뒤라 그 사이의 변화를 잡는다. 던지면 끄지 않는다.
      if (beforeStop) beforeStop();
      const livePid = floor.pid(session);
      try { assertSessionOwner(owner, livePid, { infrastructure }); }
      catch (error) { throw Object.assign(error, { stopKind: "generation-changed" }); }
      floor.stop(session);
    } catch (error) {
      if (marked) { try { unmarkStopped(home, role, marked); } catch { /* 표시를 못 되돌려도 오류는 알린다 */ } }
      return refuse(error.message, error?.stopKind ?? "stop-failed");
    }
    // 잠재우기: 세션을 끈 뒤에 업무를 보류한다(끄기 전에 보류하면 끄기가 실패했을 때 되돌릴 것이 생긴다). hold는 던지지 않는다.
    let hold = { held: [], skipped: [] };
    try {
      if (sleep?.hold) hold = sleep.hold() ?? hold;
      // 로티 탭은 끄기 전에 세대를 확인한 원장(entries)에서 찾는다. 끈 직후 원장을 다시 읽으면, 그 사이 같은 이름으로 뜬 새 세대의
      // 탭을 닫을 수 있다(2026-12-23 검수 8d076e4e-4).
      const windowFields = floor.name === "tmux" ? closeStartedWindow(currentRottieWindow(entries, session), { print: warn }) : {};
      // stopOf도 끄기 전에 세대를 확인한 원장(entries)으로 적는다: 그 사이 뜬 새 세대를 끈 것으로 읽히지 않게(KDN-TODO-853).
      const entry = { ...buildStopLedgerEntry({ role, session }), ...stopOfFor(entries, session),
        // 잠재움 줄은 시각을 여기서 정한다: 응답의 sleptAt과 원장의 t가 같은 값이어야 한다(원장 쓰기는 넘긴 t를 그대로 쓴다).
        ...(sleep ? { t: new Date().toISOString(), sleep: true, ...(sleep.repoRoot ? { repoRoot: sleep.repoRoot } : {}),
          ...(sleep.forced?.length ? { sleepForced: sleep.forced } : {}),
          ...(hold.held.length > 0 ? { sleepHeldWorks: hold.held } : {}),
          ...(hold.skipped.length > 0 ? { sleepHoldSkipped: hold.skipped } : {}) } : {}),
        ...conversation, ...windowFields,
        ...(owned.length > 0 ? { ownedOpenWorks: owned.slice(0, OWNED_WORKS_MAX) } : {}) };
      appendLedger(entry, home);
      const held = sleep ? { held: hold.held, holdSkipped: hold.skipped } : {};
      if (windowFields.rottieWindowClosed === false || windowFields.rottieWindowRemoved === false) {
        warn(`세션은 ${sleep ? "잠듦" : "종료됨"}: ${session} · 로티 탭 정리 미완료: ${windowFields.rottieTerminalId} — ${windowFields.rottieWindowError ?? windowFields.rottieRemoveError}`);
        return { ok: true, session, windowIncomplete: true, entry, ...held };
      }
      if (!sleep) log(`종료됨: ${session}`);
      return { ok: true, session, windowIncomplete: false, entry, ...held };
    } catch (error) {
      // 세션은 이미 꺼졌다. 잠재움 기록을 못 남겼으면 방금 건 보류를 되돌려 본다(잠든 것으로 보이지 않는 역할의 업무가 보류로 남지 않게).
      let heldLeft = [];
      if (sleep?.revert && hold.held.length > 0) { try { heldLeft = sleep.revert(hold.held) ?? []; } catch { heldLeft = hold.held; } }
      return { ok: false, stopped: true, error, code: 1, message: error.message, ...(sleep ? { heldLeft } : {}) };
    } finally { release(); }
  };
  // 끄기 직전부터 원장 stop 기록까지 역할별 복원 잠금을 쥔다(kadan restart·kadan wake와 같은 잠금). 감시기는 이 잠금을 보고
  // 끈 직후 기록 전의 순회를 죽음으로 읽지 않는다. sleep은 부르는 쪽(commands/sleep.mjs)이 이미 쥐고 있어 다시 잡지 않는다.
  // 잠금 순서는 revive.lock2 → 복원 잠금이다(kadan up과 같다). 못 잡으면 멈춤 표시도 남기지 않고 끄지 않는다.
  if (sleep) return stopAndRecord();
  let result = null;
  try { withRecoveryLock(home, session, () => { result = stopAndRecord(); }); }
  catch (error) {
    if (!result) return refuse(error.message);
    // 끄기와 기록은 끝났고 잠금만 풀지 못했다. 끝난 결과를 실패로 바꾸지 않고 알리기만 한다.
    warn(error.message);
  }
  if (result.entry) tellParent({ role, home, entries, entry: result.entry, log, warn });
  return result;
}
