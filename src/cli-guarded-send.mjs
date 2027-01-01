// 보내기 직전 점검(guardedSend)과 편지 카드 첨부·미리보기 (HW-3-impl: cli.mjs에서 옮김)
import { hasLegacyCorrupt } from './ledger-domains.mjs';
import { findDoneMarkers } from "./done-marker.mjs";
import { taskIdentity } from "./task-identity.mjs";
import { assertWritable, databaseIdentity, eventsSince, storageTransaction, storageVersion } from "./storage.mjs";
import { isBusy } from "./source-tail.mjs";
import {
  composeRoleInstructions,
  inferCardPhaseProfile,
  inferDispatchProfile,
} from "./role-instructions.mjs";
import { composeMailInstructions } from "./mail-instructions.mjs";
import { mailHeaderLine } from "./mail-header.mjs";
import { CardStore } from "./card-store.mjs";
import { WorkStore } from "./work-store.mjs";
import { resolveWorkMail, startReportBefore } from "./work-mail.mjs";
import { resendRefusal, reviewLockFacts } from "./card-role-lock.mjs";
import { createReadAhead } from "./read-ahead.mjs";
import { inspectCardSendIdentity, launchIdentityOf } from "./ai-identity.mjs";
import { effectiveCardRole } from "./handover-state.mjs";
import { inspectDispatchRunnerGuard, resolveGuardPreset } from "./dispatch-runner-guard.mjs";
import { readSettings } from "./runner-settings.mjs";
import { assertNotSoloDispatch, assertNotSoloLinkedMail } from "./solo-guard.mjs";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { floor } from "./floor.mjs";
import {
  appendLedger,
  saveMailBody,
  readMailBody,
  ledgerHome,
  readLedger,
  resolveLedgerBy,
} from "./ledger.mjs";
import { stripAnsi, digest, recordedPid } from "./cli-basics.mjs";
import { mailRuleField } from "./mail-rule.mjs";
import { humanIdleMsFor, ROLE_LOCK_BUSY } from "./notification-guard.mjs";
import { acquireSendLock, recoveryLockPath } from "./secretary-resume.mjs";
import { familyConflictAlerts } from "./cli-family.mjs";
import {sessionOwner, assertSessionOwner, assertSessionPid} from './session-ownership.mjs';

// 받는 역할의 잠금을 기다리는 시간. 감시기는 한 역할 때문에 순회가 묶이지 않게 기다리지 않고 다음 순회에 다시 보낸다.
const SEND_LOCK_WAIT_MS = 2000;

// 모든 전송(send·mail·dispatch·work execute --dispatch·자동 왕복·감시 알림)이 지나는 문. 받는 역할의 잠금(재우기·깨우기·재시작·끄기와 같은
// 잠금)을 먼저 얻고, 그 안에서 원장을 읽어 상태를 확인하고 넣고 기록한다(KDN-TODO-015). 원장 쓰기 잠금은 늘 이 안에서 잡는다.
// 못 얻으면 아무것도 넣지 않고 알린다. 남는 틈: kadan start는 이 잠금을 쥐지 않는다.
export function guardedSend({lockWaitMs, acquireLock = acquireSendLock, ...options}) {
  const {session, role, source, env = process.env} = options;
  const home = options.home||env.KADAN_HOME||env.KADAN_LITE_HOME||ledgerHome();
  assertWritable(home);
  const waitMs = lockWaitMs ?? (source === "watch" ? 0 : SEND_LOCK_WAIT_MS);
  let release, blocked = '';
  const onBlocked = why => { blocked = ` (끊긴 작업이 남긴 잠금을 치우지 못함: ${why})`; };
  try { release = acquireLock(home, session, {waitMs, onBlocked}); }
  catch (error) { error.delivery ??= "not-sent"; throw error; }
  if (!release) {
    const lockPath = recoveryLockPath(home, session);
    throw Object.assign(new Error(`전송 보류: 받는 역할 ${role}을(를) 다른 작업이 쓰는 중입니다(재우기·깨우기·재시작·끄기나 다른 전송, ` +
      `${waitMs / 1000}초 기다림). 계속되면 kadan doctor로 이 잠금을 확인하세요: ${lockPath}${blocked}`),
    {code: ROLE_LOCK_BUSY, delivery: "not-sent", lockPath});
  }
  try { return sendLocked({...options, home}); }
  finally {
    // 이미 끝난 전송의 결과를 잠금을 못 푼 오류로 바꾸지 않는다.
    try { release(); } catch (error) { console.error(`역할 잠금을 풀지 못함: ${error.message}`); }
  }
}

function sendLocked({
  floor: selectedFloor,
  session,
  role,
  message,
  taskId,
  mailContext,
  roleProfile,
  raw = false,
  omitInstructions = false,
  notificationOnly = false,
  notificationGuard,
  busyMail = false,
  source,
  allowOldRunner,
  env = process.env,
  // 원장·우편 본문·역할 지침 설정이 있는 홈. guardedSend가 비어 있으면 풀어서 준다. 아래 세 기본값도 이 홈을 쓴다(따로 풀면 기본 홈에 적힌다).
  home,
  recordedPid: expectedPid,
  record = entry => appendLedger(entry, home),
  readEntries = () => readLedger(home),
  snapshot = null,
  saveBody = (bodyDigest, body) => saveMailBody(bodyDigest, body, home),
  // 묶음 전송(kadan solo mail)만 준다. 주지 않으면 원장 줄·판정·출력이 예전과 같다.
  // batchId: 같은 묶음의 send 줄에 적는 선택 칸. targetCheck(entries, owner): 이 함수가 읽은 원장으로 받는 세대를 다시 맞춰 보고,
  // 달라졌으면 던진다(바닥 PID 대조 바로 앞).
  batchId,
  targetCheck,
  // 이미 착수한 실행에 보낸 보충 글이면 그 착수 보고 시각(work-mail.mjs startReportBefore). 발령 줄에만 적고 감시기가 시작 보고 기준으로 쓴다.
  // 준비하는 사이 다시 맡겼을 수 있어, 적을 값은 저장할 때 최신 상태로 다시 구한다(아래 currentStartReport).
  startReportAt = null,
  // 원장이 잠겼을 때(SQLITE_BUSY) 다시 해 보는 횟수. 주면 화면에 붙이기 전에 쓸 수 있는지 먼저 확인하고, 붙인 뒤에는 저장만 다시 한다.
  // 앞뒤가 횟수를 나눠 써 대기는 한 통에 최대 (횟수+2)번 × 15초다. 화면에는 다시 붙이지 않는다.
  // 첫 안내와 사람·감독이 친 발령(send·dispatch --task, work execute --dispatch)만 준다(start-brief.mjs BRIEF_RECORD_RETRIES, KDN-TODO-429).
  // 저장 한 번이 잠금을 최대 15초 기다리므로 감시기 전송과 자동 왕복에는 켜지 않는다.
  recordRetries = 0,
  // 부르는 쪽이 일을 시작한 시각(now와 같은 시계). kadan send·mail·dispatch만 주고, 그때만 send 줄에 단계별 소요 시간(sendMs)을 적는다(KDN-TODO-396).
  startedAt = null,
  now = () => Date.now(),
  recordRetrySleep = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200),
}) {
  const marks = [startedAt];
  const mark = () => marks.push(now());
  if (typeof notificationOnly !== 'boolean') throw new Error('notificationOnly는 boolean이어야 합니다');
  if (taskId != null && (typeof taskId !== "string" || !/^\S+$/.test(taskId))) {
    throw new Error("taskId는 공백 없는 한 덩어리여야 한다");
  }
  if(raw&&mailContext?.expectReply)throw new Error('--raw는 원문 보존 옵션이므로 --expect-reply와 함께 사용할 수 없습니다');
  if(taskId!=null&&mailContext?.replyFinal)throw new Error('최종 답변은 --task 발령과 함께 사용할 수 없습니다');
  const by=resolveLedgerBy({source,env});
  // 이번 시도의 읽기 결과만 공유한다. 전송 직전 생존·답장 수신자 확인은 따로 한다.
  // snapshot(send-snapshot.mjs): 부르는 쪽이 이미 읽은 값. 그 뒤에 붙은 줄을 여기서 확인해, 세대 교체·인계·우편 상태 변경이
  // 끼었으면 전체를 다시 읽는다(#311 F2). 주지 않으면 예전처럼 새로 읽는다.
  // 잠금을 기다린 뒤 "그 사이 붙은 줄"만 보려고, 원장을 읽기 전의 자리를 적어 둔다(재시도를 켠 발령만).
  // 식별값을 먼저 읽는다: 그 뒤에 파일이 교체되면 어긋나 전체를 다시 확인한다(storage.mjs prepareOutsideLock과 같은 순서).
  let readFrom = null;
  if (recordRetries > 0 && taskId != null) {
    try { readFrom = {identity: databaseIdentity(home), version: storageVersion(home)}; } catch { /* 모르면 아래에서 다시 확인한다 */ }
  }
  let entries;
  let readFailed = false;
  snapshot?.refresh();
  try { entries = snapshot ? snapshot.entries : readEntries(); }
  catch (error) { readFailed = true; entries = [{broken:`원장 읽기 실패: ${error.message}`}]; }
  let cards;
  const readCards=()=>snapshot?snapshot.cards:new CardStore(home).listSummaries();
  const readWorks=()=>snapshot?snapshot.works:new WorkStore(home).listLatest();
  const resolveReplyContext=(read)=>{
    const resolved=resolveWorkMail(home,{...mailContext,taskId,by,role},read);
    if (resolved.currentRecipient && resolved.currentRecipient !== role) {
      const error=new Error(`답장 수신 책임자가 ${role}에서 ${resolved.currentRecipient}(으)로 변경되었습니다. inbox read로 현재 주소를 확인하세요`);
      error.code='KADAN_MAIL_RECIPIENT_CHANGED';error.delivery='not-sent';
      throw error;
    }
    return resolved;
  };
  if(mailContext?.replyTo||mailContext?.replyFinal||mailContext?.expectReply){
    cards=readCards();
    // 읽기에 실패했으면 snapshot이 비어 있다. 넘기면 같은 원장을 한 번 더 훑으므로 이미 얻은 값을 준다.
    mailContext=resolveReplyContext(snapshot&&!readFailed?snapshot:{cards,entries});
  }
  const mailId=randomUUID();
  const originalTaskId=taskId;
  // 두 번째 문: 배정 입구가 먼저 막지만, 배정과 전송 사이에 받는 이름이 자유 세션(solo)으로 바뀌었으면 여기서 보내지 않는다.
  // 이미 읽은 원장만 본다(추가 읽기 없음). 일반 우편(taskId 없음)은 거치지 않는다.
  if (taskId != null) assertNotSoloDispatch(entries, role);
  // 발령이 아닌 우편도 최종 연결 값으로 본다: 답장(--reply-to)이 물려받은 업무·실행 연결, 자동 전달의 감독 통지처럼
  // 부르는 쪽이 실어 준 연결이 solo에게 가지 않게 한다. 같은 원장 배열만 본다(추가 읽기 없음).
  // 보내는 쪽(by)이 solo인 연결 우편도 같은 자리에서 거절한다.
  else assertNotSoloLinkedMail(entries, role, {work: mailContext?.workKey, execution: mailContext?.executionKey, by});
  // 발령 검사 뒤에 등록된 검수 결과로 다시 보는 거절 이유(없으면 null). 중앙 카드 발령에서만 채운다.
  let resendWhy = () => null;
  // 원장 잠금을 기다린 뒤 발령 조건(상태·담당·완료·결과)을 다시 본다. 재시도를 켠 중앙 카드 발령에서만 부른다.
  let recheckDispatch = () => {};
  if (taskId != null) {
    const store=new CardStore(home);cards??=readCards();
    let card;
    try { card = store.checkSend(mailContext?.executionKey||taskId,role,cards,entries); }
    catch (error) { error.delivery ??= 'not-sent'; throw error; }
    if (card) {
      // 새로 등록된 결과가 없으면 그 카드만 읽고 끝난다(전부터 있던 결과는 checkSend가 이미 봤다). 있으면 원장은 readers가 들고 있다가 그 뒤에 붙은 줄만 이어 읽는다.
      const readers = createReadAhead(home);
      resendWhy = () => {
        try {
          const fresh = store.get(card.key,{body:false});
          if (!fresh.result || fresh.result.at === card.result?.at) return null;
          return resendRefusal(reviewLockFacts(home,fresh,readers.readEntries(),store.listAddresses()),fresh,role);
        } catch (error) { return `발령 카드 확인 불가 (${card.key}): ${error.message}`; }
      };
      // 처음 읽은 뒤 붙은 줄만 본다. 이 카드의 줄, 완료 확정, 확정된 인계가 있거나 새 줄을 가릴 수 없을 때만 원장을 다시 읽어
      // 처음과 같은 검사를 한다. 원장이 10배여도 바뀐 것이 없으면 드는 일은 새로 붙은 줄 수만큼이다.
      const stream = `cards/${card.key}/events.jsonl`;
      const matters = row => {
        if (row.stream === stream) return true;
        const event = JSON.parse(row.payload);
        return event?.kind === 'done' || event?.kind === 'handover' && event.phase === 'transferred';
      };
      recheckDispatch = () => {
        const added = readFrom && eventsSince(home,readFrom);
        if (added && !added.rows.some(matters)) return;
        store.checkSend(card.key,role,store.listAddresses(),readers.readEntries());
      };
      if (taskId!==card.id&&taskId!==card.key) throw new Error('발령 대상과 실행 연결이 다릅니다');
      mailContext={...mailContext,executionKey:card.key};
      taskId=taskIdentity(cards).taskIdFor(card);
    }
  }
  const sourceCwd = entries.filter(e=>e.kind==='start'&&e.role===role&&e.cwd).at(-1)?.cwd ?? null;
  const originalCardPath = extractCardPath(message,sourceCwd);
  // omitInstructions는 감시기 알림용이다: 역할 지침만 뺀다. 원장에 지침 기록(instructions)이 남지 않아
  // 다음 일반 전송의 전문·요약 판정(decideInstructionsMode)이 이 알림 때문에 달라지지 않는다.
  mark();
  const composed = omitInstructions
    ? {message,instructions:null,metadata:{status:'not-applied',reason:'watch-notice'}}
    : composeRoleInstructions({home,
      role,message,profile:roleProfile,raw,taskId,mailContext,entries,cards,snapshot,slim:true});
  message = composed.message;
  // 머리말은 사용자 본문 앞 한 줄이다. preview·bytes는 머리말을 뺀 본문 기준으로 둬 목록에서 본문 앞부분이 밀리지 않게 한다.
  const previewSource = message;
  const header = raw ? "" : mailHeaderLine({by,role,workKey:mailContext?.workKey});
  message = header + message;
  if (!raw) {
    const instructions=composeMailInstructions({mailId,recipient:role,notificationOnly,dispatch:taskId!=null,expectReply:mailContext?.expectReply===true,sender:by,env});
    if (instructions) message+=`\n\n${instructions}`;
  }
  mark();
  const conflicts = familyConflictAlerts({role,session,entries,source,env});
  for (const conflict of conflicts) {
    console.error(conflict.warning);
    try { record(conflict.alert); }
    catch (error) { console.error(`원장 기록 실패: ${error.message}`); }
  }
  if (!selectedFloor.alive(session)) {
    const error = new Error(`세션 없음: ${session} — 먼저 kadan start ${role}`);
    error.code = "KADAN_SESSION_MISSING";
    error.delivery = "not-sent";
    throw error;
  }
  const currentPid = selectedFloor.pid(session);
  const owner = sessionOwner(entries, session, role);
  targetCheck?.(entries, owner);
  const ownedPid = assertSessionOwner(owner, currentPid);
  if (expectedPid != null) assertSessionPid(expectedPid, currentPid, session);
  // 카드 연결 전송은 현재 세대의 AI 신원(등록 실행기+모델)이 확인될 때만 전달한다.
  // 일반 우편·질문·답장은 taskId가 없으므로 이 경계를 거치지 않는다.
  let cardIdentity, runnerGuard, cardDifficulty = null, difficultyMismatch = false;
  if (taskId != null) {
    const identity = inspectCardSendIdentity({ entries, session, currentPid });
    if (!identity.ok) {
      const error = new Error(identity.message);
      error.code = "KADAN_AI_IDENTITY_UNVERIFIED";
      error.delivery = "not-sent";
      throw error;
    }
    cardIdentity = {...identity, currentPid};
    // 작업자·검수자 기본값이 바뀐 뒤에도 떠 있는 옛 실행기·모델 세션에는 카드를 보내지 않는다(2026-09-29 [kyle]).
    // --raw는 역할 지침만 뺀다 — 지침 없이도 프로필은 같은 규칙으로 정해, 프로필이 빈 옛 시작 기록이 raw로 검사를 피하지 못하게 한다.
    const guardProfile = identity.launch.roleProfile ?? roleProfile ?? composed.metadata.profile
      ?? (raw ? inferDispatchProfile({ home, role, taskId, mailContext, entries, cards, snapshot }).profile
        : undefined);
    // 카드 단계가 요구하는 프로필도 함께 넘긴다 — 작업자로 띄운 세션에 검수 카드를 보내지 못하게(2026-10-02 [kyle]).
    const phase = inferCardPhaseProfile({ home, role, taskId, mailContext, entries, cards, snapshot });
    const phaseProfile = phase?.source === "execution-phase" ? phase.profile : undefined;
    // 발령 기록의 난이도: 발령 순간의 카드 값을 고정한다. 받는 쪽이 작업자 프로필일 때만 적고, 카드를 못 찾았으면 적지 않는다.
    // 카드는 위 카드 단계 대조가 이미 찾은 것이다(새 조회 없음).
    if (phase?.cardDifficulty === "hard" && guardProfile === "worker") cardDifficulty = "hard";
    // 연결된 업무가 지정한 프리셋을 구한다. workKey가 있으면 해당 업무 1건만 읽고(O(1)), executionKey만 있으면 연결 업무를 찾는다.
    let workPreset = null, hasWork = false, linkedWork = null, workUnknown = null;
    const multiLinked = linked => `실행 ${mailContext.executionKey}이(가) 업무 ${linked.length}개에 묶여 있다(${linked.map(w => w.key).join(", ")})`;
    try {
      const works = new WorkStore(home);
      let work = null;
      if (mailContext?.workKey) {
        work = works.get(mailContext.workKey);
      } else if (mailContext?.executionKey) {
        const linked = readWorks().filter(w => w.executions.some(e => e.key === mailContext.executionKey));
        if (linked.length === 1) work = linked[0];
        else if (linked.length > 1) workUnknown = multiLinked(linked);
      }
      if (work) {
        hasWork = true;
        linkedWork = work;
        if (work.preset) workPreset = work.preset;
      }
    } catch (error) {
      // 업무를 못 읽으면 미연결로 두고 기존 검사를 따른다. 다만 "업무가 없음"을 확인한 것은 아니므로 이유를 남겨 둔다(아래 currentWorker).
      workUnknown = `업무 저장소를 읽지 못했다(${error?.message ?? error})`;
    }
    // 직접 지정(--as) 검수자: 검수 대상 작업자의 지금 세대를 이미 읽은 원장과 바닥으로 확인해 넘긴다(원장을 새로 읽지 않는다).
    const reviewWorker = reviewFor => {
      const workerSession = typeof reviewFor?.session === "string" && reviewFor.session ? reviewFor.session : `kadan-${reviewFor?.role}`;
      if (!selectedFloor.alive(workerSession)) return { alive: false };
      const worker = inspectCardSendIdentity({ entries, session: workerSession, currentPid: selectedFloor.pid(workerSession) });
      return { alive: true, model: worker.ok ? worker.model : null };
    };
    // 업무의 지금 작업자: 그 업무의 가장 최근 구현·수정 실행(초안·취소·대체 제외)의 담당(인계 반영). 새 이름으로 교대한 후임을 잡는다.
    // 이미 읽은 업무·카드 요약·원장만 쓴다(새 조회 없음). 살아 있으면 지금 세대의 명령, 꺼졌으면 마지막 시작 기록의 명령에서 모델을 읽는다.
    // "후임이 없음을 확인"한 것(null)과 "확인하지 못함"(던진다 → 검사 함수가 거절)을 가른다. 확인하지 못함: 업무 저장소 조회 실패,
    // 실행이 업무 둘 이상에 묶임, 묶인 구현·수정 실행의 카드를 목록에서 못 읽음. 없음 확인: 업무 연결 없음, 구현·수정 실행 없음,
    // 담당 없이 준비만 된 카드(건너뛰고 직전 유효 담당을 본다).
    const currentWorker = () => {
      if (workUnknown) throw new Error(workUnknown);
      if (!linkedWork) return null;
      // 업무 주소를 함께 받아 온 발령은 위에서 그 업무 1건만 읽었다. 그 실행이 다른 업무에도 묶여 있지 않은지는 여기서만 한 번 확인한다
      // (직접 지정 검수자 발령 때만 업무 목록을 읽는다 — 그 밖의 발령은 지금처럼 1건만 읽는다).
      if (mailContext?.workKey && mailContext?.executionKey) {
        let linked;
        try { linked = readWorks().filter(w => w.executions.some(e => e.key === mailContext.executionKey)); }
        catch (error) { throw new Error(`업무 저장소를 읽지 못했다(${error?.message ?? error})`); }
        if (linked.length > 1) throw new Error(multiLinked(linked));
      }
      if (!Array.isArray(cards)) throw new Error("카드 목록을 읽지 못했다");
      const byKey = new Map(cards.map(card => [card.key, card]));
      for (const link of [...(linkedWork.executions ?? [])].reverse()) {
        if (link.phase !== "implementation" && link.phase !== "fix") continue;
        const card = byKey.get(link.key);
        if (!card) throw new Error(`구현·수정 실행 ${link.key}의 카드를 읽지 못했다`);
        if (!card.role || ["draft", "cancelled", "superseded"].includes(card.status)) continue;
        const workerRole = effectiveCardRole(card, entries, cards);
        const workerSession = `kadan-${workerRole}`;
        if (selectedFloor.alive(workerSession)) {
          const worker = inspectCardSendIdentity({ entries, session: workerSession, currentPid: selectedFloor.pid(workerSession) });
          return { role: workerRole, alive: true, model: worker.ok ? worker.model : null };
        }
        const last = entries.findLast(entry => entry?.kind === "start" && entry.session === workerSession && typeof entry.cmd === "string" && entry.cmd.trim());
        const read = last ? launchIdentityOf(last.cmd) : null;
        return { role: workerRole, alive: false, model: read?.ok ? read.model : null };
      }
      return null;
    };
    runnerGuard = inspectDispatchRunnerGuard({ home, role, session, identity, profile: guardProfile, phaseProfile, allowOldRunner, workPreset, hasWork, reviewWorker, currentWorker });
    if (runnerGuard.result === "reject") {
      const error = new Error(runnerGuard.message);
      error.code = "KADAN_STALE_RUNNER";
      error.delivery = "not-sent";
      throw error;
    }
    if (runnerGuard.warning) console.error(runnerGuard.warning);
    // 어려움 카드를 어려운 일 세션이 아닌 작업자에게 보낸다: 막지 않고 경고와 기록만 남긴다. 어려운 일 자리를 안 쓰면(비어 있으면) 정상이라 조용하다.
    // 이 경로(어려움 카드 + 보통 세션)에서만 설정 파일 하나를 읽는다. 발령 검사의 판정·문구는 건드리지 않는다.
    if (cardDifficulty === "hard" && identity.launch.difficulty !== "hard") {
      let slotFilled = false, presetFlag = "";
      try {
        const settings = readSettings(home);
        const { preset, pinnedKind } = resolveGuardPreset({ settings, identity, workPreset, hasWork });
        slotFilled = Boolean(preset && settings?.presets?.[preset]?.roles?.["worker-hard"]);
        if ((pinnedKind === "work" || pinnedKind === "session") && preset) presetFlag = ` --preset ${preset}`;
      } catch { /* 설정을 못 읽으면 경고하지 않는다 */ }
      if (slotFilled) {
        difficultyMismatch = true;
        console.error(`경고: 어려움 카드(${taskId})를 어려운 일 작업자가 아닌 ${session}에 보낸다 — 조치: kadan start <새 역할> --profile worker --difficulty hard${presetFlag}로 새 작업자를 띄워 보내라 (발령은 그대로 간다)`);
      }
    }
  }
  // 위에서 읽은 원장은 여기까지만 쓴다. 답장 수신자 재확인이 우편 영역을 새로 읽으므로, 그 전에 놓아 두 읽기가 함께 남지 않게 한다.
  // snapshot이 있으면 그 사이 붙은 줄만 확인하고, 관련된 줄이 있을 때만 새로 읽는다.
  // 과거 원문이 손상됐으면 넘겨받은 값을 쓰지 않는다. 우편 영역 새 읽기가 예전처럼 거절한다.
  const recheckReply = () => {
    snapshot?.refresh();
    return resolveReplyContext(snapshot && !hasLegacyCorrupt(snapshot.entries) ? snapshot : undefined);
  };
  let busyLeft = recordRetries;
  const retryBusy = run => {
    for (;;) {
      try { return run(); }
      catch (error) { if (busyLeft <= 0 || !isBusy(error)) throw error; }
      busyLeft--;
      recordRetrySleep();
    }
  };
  // 이미 잠긴 원장이면 화면에 붙이지 않는다. 붙인 뒤 저장이 밀리면 수신자의 읽음 확인이 먼저 와 '우편 없음'이 된다(KDN-TODO-785).
  // 붙이는 동안에는 잠금을 쥐지 않는다(느린 화면 입출력이 다른 쓰기를 막는다). 오래 기다릴 수 있어 아래 전송 직전 확인들보다 먼저 한다.
  if (recordRetries > 0) {
    try { retryBusy(() => storageTransaction(home, () => {})); }
    catch (error) {
      error.message = `원장에 쓸 수 없어 보내지 않음(${error.message})`;
      error.delivery = 'not-sent';
      throw error;
    }
    // 기다리는 사이 취소·보류·재배정·완료·인계된 실행은 보내지 않는다.
    try { recheckDispatch(); }
    catch (error) { error.delivery = 'not-sent'; throw error; }
  }
  if (mailContext?.replyTo) { entries = null; recheckReply(); }

  // 검사하는 사이 결과가 등록됐으면 보내지 않는다.
  const late = resendWhy();
  if (late) throw Object.assign(new Error(late), {delivery: 'not-sent'});
  // 새 우편은 전송 바로 앞에서 업무·실행 연결을 다시 본다: 지침 조립이 확인한 뒤 PID를 확인하는 사이 끊길 수 있다. 읽지 못해도 보내지 않는다.
  // 발령은 지침 조립의 검사를 거치지 않는 --raw만 여기서 본다. 발령이 아닌 답장은 질문 시점의 옛 연결을 잇는다(resolveWorkMail과 같은 규칙).
  if (mailContext?.workKey && mailContext.executionKey && (taskId != null ? raw : !mailContext.replyTo)) {
    const refuse = why => Object.assign(new Error(why), {delivery: 'not-sent'});
    let linked;
    try {
      const card = new CardStore(home).get(mailContext.executionKey);
      linked = new WorkStore(home).get(mailContext.workKey).executions.some(e => e.key === card.key);
    } catch (error) { throw refuse(`업무와 실행 연결 확인 불가: ${error.message}`); }
    if (!linked) throw refuse('업무와 실행 연결 불일치');
  }

  mark();
  let receipt;
  try {
    // 카드·일반 우편의 사람 입력 보호 시간은 받는 역할의 시작 프로필로 고른다(슈퍼감독 2분). 알림은 호출자가 notificationGuard에 담는다.
    const humanIdleMs = humanIdleMsFor(owner.start);
    receipt = selectedFloor.send(session, message,
      {cardIdentity, expectedPid:ownedPid, notificationGuard, busyMail, humanIdleMs}) || {};
  } catch (error) {
    if (!["not-sent", "unknown"].includes(error.delivery)) error.delivery = "unknown";
    // 실제 바닥은 전송 실패를 영수증이 아니라 예외로 던진다. 전문 시도가 실패했다는 사실만 별도 kind로 남겨
    // 다음 판정이 delivery-unclear를 보게 한다. send가 아니므로 발령·우편함·재안내·중복 방지가 전달로 보지 않는다.
    // 기록 실패는 원래 오류를 가리지 않는다. 자동 재전송은 없다.
    const attempted = composed.metadata.status === "applied" && composed.metadata.instructionsMode === "full";
    if (attempted) {
      try {
        // 보류 이유는 구조화된 오류 코드만 남긴다(원인 집계용, 2026-12-11). 자유 문장(message)은 넣지 않는다.
        const reason = typeof error?.code === "string" && error.code ? {reason: error.code} : {};
        // 사람 입력 보류의 출처(floor-tmux.mjs checkHumanIdle). 정해진 두 낱말만 적는다.
        if (["client", "relay"].includes(error?.humanSource)) reason.humanSource = error.humanSource;
        record({kind: "send-failed", role, session, by, keyDelivery: error.delivery, ...reason, floor: selectedFloor.name,
          instructions: {mode: "full", reason: composed.metadata.instructionsReason, profile: composed.metadata.profile,
            templateDigest: composed.metadata.templateDigest, generation: composed.metadata.generation}});
      } catch { /* 원래 오류를 던진다 */ }
    }
    throw error;
  }
  mark();
  // 고정 다섯 칸(정수 ms): prepare 원장·카드 읽기 · instructions 지침 생성 · alive 생존·PID·연결 확인 · push 창에 밀어넣기(입력 보호 대기 포함).
  // 원장 시각(t)과 같은 시계로 잰다. 재는 사이 맥 시계가 뒤로 맞춰지면 음수 대신 0을 적는다.
  const spent = (from, to) => Math.max(0, Math.round(marks[to] - marks[from]));
  const sendMs = startedAt == null ? null
    : {prepare: spent(0, 1), instructions: spent(1, 2), alive: spent(2, 3), push: spent(3, 4), total: spent(0, 4)};
  // --raw는 우편 ID·ack 안내를 붙이지 않고 본문 전체를 창에 넣는다. 창 전달이 성공했으면 수신자 직접 ack와
  // 구분되는 전달 읽음으로 남겨 감시기 재알림 대상에서 뺀다(2026-09-27 [kyle]). 전달 불명확은 안 읽음 그대로다.
  const deliveredRead = raw && !notificationOnly && receipt.keyDelivery === "sent";
  const entry = {
    kind: "send",
    mailId,
    ...(batchId != null ? {batchId} : {}),
    ...mailRuleField(),
    ...(sendMs ? {sendMs} : {}),
    ...(notificationOnly?{notificationOnly:true}:{}),
    ...(deliveredRead?{deliveredRead:true}:{}),
    ...(header?{header:true}:{}),
    ...(mailContext?.expectReply?{expectReply:true}:{}),
    ...(mailContext?.replyFinal?{replyFinal:true}:{}),
    ...(mailContext?.workKey?{workKey:mailContext.workKey}:{}),
    ...(mailContext?.executionKey?{executionKey:mailContext.executionKey}:{}),
    ...(mailContext?.replyTo?{replyTo:mailContext.replyTo}:{}),
    floor: selectedFloor.name,
    ...(receipt.copyModeReleased ? {copyModeReleased:true} : {}),
    ...(receipt.keyDelivery ? {keyDelivery:receipt.keyDelivery, inputAcceptance:receipt.inputAcceptance} : {}),
    role,
    session,
    roleInstructions: composed.metadata,
    ...(composed.metadata.status==='applied'?{instructions:{mode:composed.metadata.instructionsMode,reason:composed.metadata.instructionsReason,
      profile:composed.metadata.profile,templateDigest:composed.metadata.templateDigest,generation:composed.metadata.generation}}:{}),
    originalCardPath,
    ...(composed.metadata.profile ? {roleProfile:composed.metadata.profile} : {}),
    ...(runnerGuard?.ledger ? {runnerGuard:runnerGuard.ledger} : {}),
    by: resolveLedgerBy({ source, env }),
    ...(taskId != null ? { taskId } : {}),
    ...(cardIdentity ? {
      settingsPreset: cardIdentity.launch.settingsPreset ?? null,
      compareMode: cardIdentity.launch.compareMode === true,
      pickId: cardIdentity.launch.pickId ?? null,
      runnerChoice: cardIdentity.launch.runnerChoice ?? {
        runner: cardIdentity.harness, model: cardIdentity.model,
      },
      launchSource: cardIdentity.launch.launchSource ?? null,
      ...(cardDifficulty ? {difficulty: cardDifficulty} : {}),
      ...(difficultyMismatch ? {difficultyMismatch: true} : {}),
      ...(cardIdentity.launch.reviewFor ? {reviewFor: cardIdentity.launch.reviewFor} : {}),
    } : {}),
    ...(originalTaskId!==taskId?{rawTaskId:originalTaskId}:{}),
    bytes: Buffer.byteLength(message) - Buffer.byteLength(header),
    digest: digest(message),
    ...(mailPreview(previewSource) ? { preview: mailPreview(previewSource) } : {}),
    ...(receipt.sequence != null ? { sequence: receipt.sequence } : {}),
    ...(receipt.enterSequence != null
      ? { enterSequence: receipt.enterSequence }
      : {}),
    ...(receipt.bodySha256 ? { bodySha256: receipt.bodySha256 } : {}),
    ...(receipt.outputCursor ? { outputCursor: receipt.outputCursor } : {}),
    ...(receipt.deliveryId ? { deliveryId: receipt.deliveryId } : {}),
    ...(receipt.terminalId ? { rottieTerminalId: receipt.terminalId } : {}),
    ...(receipt.baselineText != null
      ? {
          baselineMarkers: findDoneMarkers(stripAnsi(receipt.baselineText)),
        }
      : {}),
  };
  // 본문은 원장이 아니라 옆 파일에 둔다. 저장이 실패해도 전달은 이미 끝났으므로 막지 않는다.
  try {
    saveBody(digest(message), message);
  } catch (error) {
    console.error(`편지 본문 저장 실패(전달은 됨): ${error.message}`);
  }
  // 준비한 뒤 낀 명시 재발령·새 라운드·새 세대·다시 배정이 있으면 null이다. 확인하지 못해도 null이다(경보를 살리는 쪽).
  // snapshot이 그대로면 앞서 구한 값을 쓴다. 저장 잠금 안에서는 그 사이 붙은 줄만 확인한다.
  let reportSeen = null;
  const currentStartReport = () => {
    if (!startReportAt || taskId == null) return null;
    try {
      snapshot?.refresh();
      const rows = snapshot ? snapshot.entries : readEntries(), list = readCards();
      if (reportSeen?.rows !== rows || reportSeen.list !== list) {
        reportSeen = {rows, list, at: startReportBefore(home,
          {executionKey: mailContext?.executionKey, role, taskId, entries: rows, snapshot: {cards: list}})};
      }
      return reportSeen.at;
    } catch { return null; }
  };
  try {
    // 보내는 도중 결과가 등록됐는지는 쓰기 잠금 안에서 정한다. 여기서는 그때 읽을 원장을 잠금 밖에서 미리 읽어 둘 뿐이다.
    resendWhy();
    currentStartReport();
    const write=()=>storageTransaction(home,()=>{
      const why=resendWhy();
      if(why){
        // 발령으로 적으면 방금 등록된 판정이 낡아 머지가 열린다. 발령 표시만 빼고 전달한 사실은 남긴다.
        const {taskId:_task,rawTaskId:_raw,...plain}=entry;
        record(plain);
        return new Error(why);
      }
      if(entry.replyFinal){
        try { recheckReply(); }
        catch(error){
          // 화면 전달 뒤 경쟁에서 밀려도 그 전달 사실은 남긴다. 최종 답변으로는 인정하지 않는다.
          record({...entry,replyFinal:false,replyFinalRejected:true});
          return error;
        }
      }
      const reportAt=currentStartReport();
      if(reportAt)entry.startReportAt=reportAt;else delete entry.startReportAt;
      record(entry);
      return null;
    });
    // 묶음 전송은 방금 쓴 줄의 행 번호를 스냅샷에 적어 다음 수신자가 원장을 처음부터 다시 읽지 않게 한다(send-snapshot.mjs own).
    const save=()=>batchId!=null&&snapshot?snapshot.own(write):write();
    // 잠금 실패는 묶음이 통째로 되돌려진 것이라 같은 줄(같은 우편 ID)을 다시 써도 두 줄이 되지 않는다.
    const rejection=retryBusy(save);
    if(rejection)throw rejection;
  } catch (error) {
    error.delivery = "sent";
    throw error;
  }
  return entry;
}

// 카드 id는 `card-65` 또는 `card-65:사람이 읽는 제목` 형태를 받는다. 제목과 판 설명(about)은
// 화면에서 "mp가 도대체 뭐느냐"를 없애려고 넣는다 (2026-09-06 [kyle]). 안 적으면 예전처럼 id만 남는다.
// 우편함에서 "무슨 편지였나"가 한 줄로 보이게 앞머리만 원장에 남긴다. 전문은 옆 파일에 있다.
// 편지 본문에 적힌 카드 파일 경로를 읽어 화면에서 펼친다 (2026-09-06 [kyle]).
// 아무 파일이나 읽지 않는다: 절대경로 .md, 실재하는 파일, 60KB 상한. 셋 다 맞아야 읽는다.
export function extractCardPath(text, cwd = null) {
  if (typeof text !== "string") return null;
  // 절대경로는 줄머리나 공백·따옴표 뒤에서 시작할 때만 인정한다. 그러지 않으면
  // "tasks/card.md"의 뒷부분을 "/card.md"로 잘못 문다 (2026-09-06 시험이 잡았다).
  const absolute = text.match(/(?:^|[\s"'(])(\/[^\s"']+\.md)/u)?.[1];
  if (absolute) return absolute;
  // 레포마다 카드 폴더 규칙이 다르고 상대경로로 보내기도 한다 (2026-09-06 [kyle]).
  // 그때는 그 역할이 일하던 폴더(start 원장의 cwd)를 기준으로 푼다. cwd를 모르면 포기한다.
  const relative = text.match(/(?:^|[\s"'(])([\w.@~-][\w./@~-]*\.md)/u)?.[1];
  if (!relative || !cwd) return null;
  return path.resolve(cwd, relative.replace(/^~(?=\/)/u, process.env.HOME ?? "~"));
}

const CARD_FILE_LIMIT = 60_000;

export function collectCardFiles(entries, deps = {}) {
  const readFile = deps.readFile ?? ((file) => fs.readFileSync(file, "utf8"));
  const readBody = deps.readBody ?? readMailBody;
  const files = {};
  const cwdByRole = new Map();
  for (const entry of entries ?? []) {
    if (entry?.kind === "start" && entry.role && entry.cwd) cwdByRole.set(entry.role, entry.cwd);
  }
  for (const entry of entries ?? []) {
    if (entry?.kind !== "send" || !entry.taskId || files[entry.taskId]) continue;
    // 새 영수증의 null은 원문에 경로가 없었다는 뜻이다. 첨부를 대신 카드로 읽지 않는다.
    let file;
    if (Object.hasOwn(entry,'originalCardPath')) {
      file = typeof entry.originalCardPath==='string'&&path.isAbsolute(entry.originalCardPath)&&entry.originalCardPath.endsWith('.md') ? entry.originalCardPath : null;
    } else {
      const source = (entry.digest ? readBody(entry.digest) : null) ?? entry.preview ?? "";
      file = extractCardPath(source, cwdByRole.get(entry.role) ?? null);
    }
    if (!file) continue;
    try {
      const text = readFile(file);
      files[entry.taskId] = text.length > CARD_FILE_LIMIT
        ? { path: file, text: `${text.slice(0, CARD_FILE_LIMIT)}\n… (너무 길어 잘랐다)` }
        : { path: file, text };
    } catch (error) {
      files[entry.taskId] = { path: file, error: error.code === "ENOENT" ? "파일 없음" : "못 읽음" };
    }
  }
  return files;
}

// 자동 첨부된 역할 지침 블록은 미리보기에서 뺀다. 대시보드 우편 미리보기가 마크업으로 시작해 본문이 안 보였다(2026-10-05).
const RECEIVER_INSTRUCTIONS_BLOCK = /<!--\s*kadan:receiver-instructions\s*-->[\s\S]*?(?:<!--\s*\/kadan:receiver-instructions\s*-->|$)/gu;
export function mailPreview(message, limit = 100) {
  if (typeof message !== "string") return "";
  const flat = message.replace(RECEIVER_INSTRUCTIONS_BLOCK, " ").replace(/\s+/gu, " ").trim();
  return flat.length <= limit ? flat : `${flat.slice(0, limit)}…`;
}
