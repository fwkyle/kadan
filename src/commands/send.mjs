// kadan send (HW-3-impl: cli.mjs에서 옮김)
import { notifyUser } from "../watch-system.mjs";
import { WorkStore } from "../work-store.mjs";
// 업무 키를 알 때만 레포 포럼 글로 간다: --work, 없으면 --execution이 속한 업무. 못 찾으면 기본 채널.
const mailWork=flags=>{if(typeof flags.work==="string")return flags.work.replace(/^work:/,"");
  if(typeof flags.execution!=="string")return undefined;
  try{return new WorkStore(ledgerHome()).list().find(w=>w.executions.some(x=>x.key===flags.execution))?.key}catch{return undefined}};
// 편지에 레포 근거가 있을 때만(--execution 키 앞부분) 첫머리에 [레포]를 붙인다. 업무 키는 notifyUser가 알아서 쓴다.
const mailRepo=flags=>typeof flags.execution==="string"&&flags.execution.includes("/")?flags.execution.split("/")[0]:undefined;
import { isUserActor } from "../actors.mjs";
import { Mailbox, SECRETARY, watchPath } from "../mailbox.mjs";
import { CardStore } from "../card-store.mjs";
import { resolveWorkMail, inferDispatchTask, startReportBefore } from "../work-mail.mjs";
import { planTurnReturn, claimTurnReturn, turnReturnTail, turnReturnReceipt, revertTurnReturn } from "../mail-turn-return.mjs";
import { spawnSync } from "node:child_process";
import tty from "node:tty";
import { floor } from "../floor.mjs";
import { ledgerHome, readHandoverLedger, readRecoveryLedger, resolveLedgerBy } from "../ledger.mjs";
import { createSendSnapshot } from "../send-snapshot.mjs";
import { tmux, serverAbsent } from "../floor-tmux.mjs";
import { canonicalRoleName, die, isKnownRole, sessionName, lastStartFor, recordedPid } from "../cli-basics.mjs";
import { findDoneMarkers } from "../done-marker.mjs";
import { shellQuote } from "../mail-instructions.mjs";
import { isMailTransfer } from "../mail-routing.mjs";
import { createMailGenerations } from "../mail-generation.mjs";
import { guardedSend } from "../cli-guarded-send.mjs";
import { BRIEF_RECORD_RETRIES } from "../start-brief.mjs";
import { isBusy } from "../source-tail.mjs";
import { pendingCardsFor } from "../cli-start-support.mjs";
import { sleepStop } from "../lifecycle-tail.mjs";
import { readActiveHierarchy } from "../hierarchy-register.mjs";
import { isPeerSuperMail } from "../peer-mail.mjs";
import { humanIdleMsFor, isStorableMailHold, ROLE_LOCK_BUSY } from "../notification-guard.mjs";
import {sessionOwner} from '../session-ownership.mjs';
import {mailFailureExitCode} from '../mail-delivery-exit.mjs';
import {printConductorLoadHint} from '../conductor-load-hint.mjs';
import {canReopen} from '../reopen.mjs';
import {readStdinBody,stdinBodyConflict} from '../stdin-body.mjs';
import {assertNotSoloLinkedMail} from '../solo-guard.mjs';

export function cmdSend(argv, flags = {}) {
  return deliverMessage(argv, flags, 'send');
}

export function cmdMail(argv, flags = {}) {
  return deliverMessage(argv, flags, 'mail');
}

export function cmdDispatch(argv, flags = {}) {
  return deliverMessage(argv, flags, 'dispatch');
}

export const SEND_USAGE =
  '사용법: kadan send <역할> [--task <카드id>] [--work <업무키>] ' +
    '[--execution <실행키>] [--allow-old-runner <이유>] [--raw] ' +
    '[--expect-reply] [--reply-to <우편ID>] [--reply-final] [--keep-turn] <메시지...> (메시지 생략 시 표준 입력). ' +
    '기존 호환 명령입니다. --execution도 조건에 따라 발령으로 추론합니다. ' +
    '새 우편은 mail, 명시 발령은 dispatch --task를 사용하세요.';

function usage(command) {
  if (command === 'mail') {
    return '사용법: kadan mail <역할> [--work <업무키>] [--execution <실행키>] ' +
      '[--expect-reply] [--reply-to <우편ID>] [--reply-final] [--keep-turn] [--raw] <메시지...> ' +
      '(메시지 생략 시 표준 입력). 우편 전용이며 --task는 금지, --execution으로 발령하지 않습니다. ' +
      '--expect-reply는 값이 없다. 긴 본문은 위치 인자 없이 `< 파일`로, 질문은 본문 첫 줄에. 위치 인자와 아직 읽지 않은 파일 표준 입력을 함께 주면 거절한다(파이프는 검출하지 못함). ' +
      '파일을 준 적 없이 거절되면 물려받은 표준 입력이다 — 끝에 `</dev/null`을 붙인다.';
  }
  if (command === 'dispatch') {
    return '사용법: kadan dispatch <역할> --task <카드ID> [--work <업무키>] ' +
      '[--execution <실행키>] [--allow-old-runner <이유>] [--raw] <지시...> ' +
      '(지시 생략 시 표준 입력). 카드 발령 전용이며 질문·답장·저장 우편은 mail을 사용하세요.';
  }
  return SEND_USAGE;
}

function deliverMessage(argv, flags, command) {
  if (flags.help) {
    console.log(usage(command));
    return;
  }
  const role = argv[0];
  if (!role) die(usage(command));
  // 의도 검사는 본문 읽기·우편 저장·전송보다 먼저 한다. 기존 send의 해석은 그대로 둔다.
  if (command === 'mail' && Object.hasOwn(flags, 'task')) {
    throw new Error('mail은 --task를 받지 않습니다. 작업 발령은 dispatch --task를 사용하세요');
  }
  if (command === 'dispatch') {
    if (typeof flags.task !== 'string' || !/^\S+$/.test(flags.task)) {
      throw new Error('dispatch는 --task <카드ID> 한 개가 필요합니다');
    }
    if (['expect-reply', 'reply-to', 'reply-final'].some(flag => Object.hasOwn(flags, flag))) {
      throw new Error('dispatch는 질문·답장을 받지 않습니다. mail을 사용하세요');
    }
  }
  const storeOnly=isStoreOnlyRecipient(role);
  if(storeOnly&&flags.task)throw new Error('저장 우편은 작업 발령이 아닙니다. --task를 사용하지 마세요');
  const flagWarning=mailboxFlagWarning(role,flags);
  if(flagWarning)console.error(flagWarning);
  const argText = argv.slice(1).join(" ");
  // 본문이 위치 인자와 파일 표준 입력에 함께 오면 파일 쪽이 조용히 버려진다. 아직 아무도 읽지 않은 파일(읽기 위치 0)만
  // 그 꼴로 본다. 부모가 이미 읽은 표준 입력을 물려받은 호출(heredoc으로 띄운 스크립트 안 등)은 본문 파일이 아니다.
  // 내용은 읽지 않는다. 파이프(FIFO)는 쓰는 쪽이 안 닫으면 읽기가 멈출 수 있어 검출하지 않는다(잡지 못함).
  const conflict = argText ? stdinBodyConflict() : null;
  if (conflict) {
    throw new Error('본문이 두 곳에 있다: 위치 인자와 표준 입력(파일' +
      (conflict === 'offset-unknown' ? ', 읽기 위치 확인 실패' : '') + '). ' +
      '질문을 본문 첫 줄에 쓰고 위치 인자 없이 `< 파일`로 보내거나, 위치 인자만 쓴다. ' +
      '파일을 준 적이 없다면 부모 프로세스의 표준 입력을 물려받은 것이다 — 명령 끝에 `</dev/null`을 붙여 다시 보낸다');
  }
  // 터미널에서 본문 없이 치면 입력을 기다리며 멈춘 것처럼 보인다. 읽지 않고 바로 알린다.
  if (!argText && tty.isatty(0)) die(`본문이 없습니다. 본문을 인자로 적거나 \`< 파일\`로 주세요.\n${usage(command)}`);
  const input = argText || readStdinBody();
  const startedAt = Date.now();
  const message = flags.raw || argText ? input : input.replace(/\n+$/, "");
  if (!message) die("보낼 메시지가 비어 있다");
  // 인계가 끝난 옛 이름 앞 새 우편은 후임에게 가지 않는다. 대신 넘기지 않고 거절해 지금 담당을 알린다(KDN-TODO-538).
  // 답장(--reply-to)은 원본을 확인한 뒤 지금 책임자로 이어지고, 발령(--task)은 카드 담당 검사가 따로 본다. 빈 값은 새 우편이다.
  const filled = value => typeof value === 'string' && value.trim() !== '';
  const freshMail = !filled(flags['reply-to']) && !filled(flags.task);
  const refuseHandedOver = rows => {
    const successor = freshMail ? successorOf(rows, role) : null;
    if (!successor) return;
    const error = new Error(handedOverMessage(role, successor, {argText, flags}));
    throw Object.assign(error, {delivery: 'not-sent', handedOver: true, exitCode: mailFailureExitCode({delivery: 'not-sent'})});
  };
  // 넣기 직전과 보관 잠금 안에서 다시 본다: 첫 확인 뒤에 인계가 확정될 수 있다. 원장 전체가 아니라 종류 색인으로 인계 줄만 읽고,
  // 이 이름이 넘긴 인계가 있을 때만 시작·종료 줄까지 읽는다.
  const recheckHandedOver = () => {
    if (!freshMail) return;
    const gave = row => isMailTransfer(row) && canonicalRoleName(row.from) === canonicalRoleName(role);
    if (readRecoveryLedger(ledgerHome(), ['handover']).some(gave)) {
      refuseHandedOver(readRecoveryLedger(ledgerHome(), ['handover', 'start', 'stop']));
    }
  };
  if(storeOnly){
    if (flags.raw) throw new Error('저장 우편함은 --raw 대상이 아닙니다. 원문은 항상 보존됩니다');
    const by=resolveLedgerBy({env:process.env});
    // 세션 확인은 저장 전에 한다(저장 뒤 실패로 보이면 다시 보내 중복 우편이 된다).
    // 사용자 앞은 세션이 없는 게 정상이라 확인하지 않는다.
    const state=role===SECRETARY?sessionState(floor,sessionName(role)):undefined;
    const home=ledgerHome();
    const receipt=new Mailbox(home,role).send({
      by,message,category:flags['mail-kind']||'report',replyTo:flags['reply-to'],workKey:flags.work,
      executionKey:flags.execution,expectReply:flags['expect-reply']===true,replyFinal:flags['reply-final']===true,
      sessionState:state
    },{beforeStore:role===SECRETARY?recheckHandedOver:null});
    // 사용자 우편함에 온 편지(대시보드 질문의 답 등)는 OS 알림으로도 알린다(2026-10-07 [kyle]). 알림 실패는 저장을 막지 않는다.
    // 시험은 KADAN_NOTIFY=off로 끈다(시험을 돌릴 때마다 진짜 알림이 뜨지 않게).
    if(isUserActor(role)&&!isUserActor(by)&&process.env.KADAN_NOTIFY!=='off')
      notifyUser(`카단 · ${by}의 ${flags['reply-final']?'답':'편지'}: ${message.split('\n').find(line=>line.trim())?.trim().slice(0,120)??''}`,spawnSync,{home,kind:'mail',work:mailWork(flags),tagRepo:mailRepo(flags),key:receipt?.mailId?`mail:${receipt.mailId}`:undefined});
    console.error(receipt.note);
    console.log(JSON.stringify(receipt));return;
  }

  // 전송 함수를 부르기 전에 난 실패는 위치상 안 간 것이다(KADAN_MAIL_DELIVERY_EXIT 종료 코드 판정용).
  const snapshot = createSendSnapshot(ledgerHome());
  let receipt, turnClaim = null, entries, startReportAt = null, sendCalled = false, dispatching = false, loadHint = () => {}, reopenHint = () => {};
  try {
    // 기존 send만 --execution의 발령 추론을 유지한다. mail은 연결 주소로만 사용하며,
    // dispatch는 앞에서 검증한 명시 --task로 기존 발령 검사를 거친다.
    // 원장·카드·업무를 한 번만 읽어 끝까지 넘긴다(발령 추론·우편 연결·차례 반환·전송·보관·완료 안내).
    // 전송 직전 소유·답장 수신자 판정은 guardedSend가 그 뒤에 붙은 줄을 확인한 값으로 한다(#311 F2: 준비와 전송 사이의 세대 교체).
    entries = snapshot.entries;
    refuseHandedOver(entries);
    // 자유 세션(solo) 앞 우편은 업무·실행에 연결하지 않는다(solo-guard.mjs). 연결 없는 단건 우편과 --expect-reply는 그대로 보낸다.
    // 보내는 쪽이 solo여도 같다(받은 쪽의 답장이 그 연결을 물려받아 거절되면 질문이 답 대기에 갇힌다).
    const by = resolveLedgerBy({env:process.env});
    assertNotSoloLinkedMail(entries, role, {work: flags.work, execution: flags.execution, by});
    let taskId=flags.task;
    if(command === 'send' && taskId==null){
      const inferred=inferDispatchTask(ledgerHome(),{executionKey:flags.execution,role,replyTo:flags['reply-to'],
        expectReply:flags['expect-reply']===true,entries,snapshot});
      if(inferred){
        taskId=inferred;new CardStore(ledgerHome()).checkSend(taskId,role,snapshot.cards,entries);
        startReportAt=startReportBefore(ledgerHome(),{executionKey:flags.execution,role,taskId,entries,snapshot});
        console.error(`실행 연결 ${flags.execution}은(는) ${role}의 발령 카드입니다 — taskId로 기록합니다. ` +
          '명시 발령은 --task <카드id>를 사용하세요');
      }
    }
    const mailContext=resolveWorkMail(ledgerHome(),{
      workKey:flags.work,executionKey:flags.execution,replyTo:flags['reply-to'],taskId,
      by:resolveLedgerBy({env:process.env}),role,expectReply:flags['expect-reply']===true,replyFinal:flags['reply-final']===true
    },snapshot);
    const recipient=mailContext.currentRecipient||role,session=sessionName(recipient);
    // 최종 수신자와 최종 연결 값으로 다시 본다: 답장(--reply-to)이 원래 우편에서 물려받은 업무·실행 연결도 solo에게 저장하지 않는다.
    // 카드 발령(taskId)은 전송 직전 문(cli-guarded-send.mjs)이 발령 문구로 거절한다.
    if (taskId == null) assertNotSoloLinkedMail(entries, recipient, {work: mailContext.workKey, execution: mailContext.executionKey, by});
    const owner = sessionOwner(entries, session, recipient);
    // 전송이 역할 잠금을 기다리는 사이 받는 역할이 잠들었을 수 있다: 전송이 멈추면 그때 확인한 원장으로 바꿔 안내한다.
    let hintEntries = entries;
    // 받는 역할이 꺼져 있고(현재 세대 시작 기록 없음) stop 기록에 다시 열 대화 번호가 있으면, 보관·실패 결과는 그대로 두고
    // 다시 여는 명령 한 줄만 stderr에 더한다. 이미 읽은 원장 배열만 보고, 살아 있는 수신자에게는 아무 계산도 하지 않는다.
    reopenHint = ({stored = false} = {}) => {
      try {
        const stopped = hintEntries === entries ? !owner.start : !sessionOwner(hintEntries, session, recipient).start;
        if (stopped && canReopen(hintEntries, session, recipient)) {
          // 잠든 역할(kadan sleep)은 깨우는 말로 알린다. 답을 기다리는 질문이 실제로 보관됐을 때만(stored) 감시기가
          // 사용자에게 한 번 알린다는 것도 붙인다. 전송이 실패해 질문이 남지 않았으면(발령·--raw) 붙이지 않는다.
          const asleep = sleepStop(hintEntries, session) !== null;
          const noticed = stored && flags['expect-reply'] === true ? ' · 답을 기다리는 질문은 kyle에게 한 번 알립니다' : '';
          console.error(asleep
            ? `받는 역할 ${recipient}은(는) 잠들어 있습니다 — 깨우기: kadan wake ${recipient}${noticed}`
            : `받는 역할 ${recipient}은(는) 꺼져 있습니다 — 같은 대화로 다시 열기: kadan wake ${recipient}`);
        }
      } catch { /* 안내는 선택이다 */ }
    };
    // 바로 넣을 수 없어 보관할 수 있는 우편: 발령(--task)·--raw는 보관하지 않는다.
    const storable = taskId == null && flags.raw !== true;
    // 슈퍼감독이 일반감독에게 새 일을 맡길 때만 받는 감독의 업무 수를 stderr 마지막 줄로 보인다(답장·발령·--raw 제외).
    // 영수증을 다 낸 뒤에 부른다. 조회 실패는 전송 결과·종료 코드를 바꾸지 않는다.
    loadHint = receiptProfile => printConductorLoadHint({home: ledgerHome(), entries, by, recipient, receiptProfile,
      newContext: storable && flags['reply-to'] === undefined && flags['reply-final'] !== true});
    // 슈퍼 간 우편만 감시기 알림과 같은 입력 보호를 붙인다(2026-10-13 [kyle]). 보관·실패 규칙은 모든 우편이 같다.
    // herdr에서는 이 보호(대기 화면 안정 검사 기본 30초·슈퍼감독 창 2분, 응답 중 거부)가 일반 우편(응답 중에도 입력 대기열에 넣음)보다 엄격하다.
    // 모두에게 붙이면 응답 중인 수신자 앞 즉시 전달이 사라져 '바로 넣기 vs 저장 우선'(kyle 미결정)을 바꾸므로 붙이지 않았다.
    const peer = taskId == null && isPeerSuperMail(entries, readActiveHierarchy(entries), by, recipient);
    if (peer && flags.raw) throw new Error('슈퍼 간 우편은 입력 보호를 거쳐 전달하거나 보관해 안전하게 알립니다. --raw 없이 보내세요');
    const store = (reason, heldReason) => {
      const state = sessionState(floor, session);
      // 보류 사유가 이미 '세션 없음'을 말하면 덧붙이지 않는다.
      const missingTail = state === 'missing' && !reason.includes('세션 없음') ? ' — 받는 역할 세션 없음' : '';
      const stored = new Mailbox(ledgerHome(), recipient).send({
        by, message, category:flags['mail-kind'] || 'report', ...mailContext, sessionState: state,
        heldReason, sendMs: {total: Math.max(0, Date.now() - startedAt)},
      }, {snapshot, beforeStore: recheckHandedOver});
      console.error(`바로 넣지 못해 보관했습니다: ${reason}${missingTail}`);
      const note = state === 'missing' || state === 'unknown' ? stored.note
        : `우편 보관됨. ${watchPath(recipient)} 저장은 착수·완료가 아닙니다.`;
      console.log(JSON.stringify({...stored, wake:'watch-required', note}));
      loadHint();
      reopenHint({stored: true});
    };
    const expectedPid=recordedPid(owner.start);
    // 일반 우편도 현재 세대의 시작 PID가 없으면 기존 보관·감시기 안내 경로를 쓴다.
    if (!expectedPid) {
      // 인계 전 주소로 온 슈퍼 답장도 확인된 현재 책임자에게 보관한다.
      if (peer) return store(`시작 PID 기록 없음: ${session}`, 'KADAN_PID_MISSING');
      if (recipient!==role) {
        const error=new Error(`답장 수신 책임자 ${recipient}의 시작 기록/PID가 없습니다`);
        error.delivery='not-sent';throw error;
      }
      if (storable) {
        if (isKnownRole(entries, readActiveHierarchy(entries), recipient)) return store(`시작 PID 기록 없음: ${session}`, 'KADAN_PID_MISSING');
        throw new Error(`알 수 없는 역할: ${recipient} — 시작 기록도 책임 관계도 없습니다. 역할 이름을 확인하세요`);
      }
    }
    // 위임받은 쪽이 업무 owner에게 보내는 결과 우편이면 보내기 전에 업무 잠금 안에서 판정·쓰기를 하고(놀고 있음 PR-3),
    // 쓰기가 성공했을 때만 실제 revision의 꼬리를 붙인다. 업무 잠금은 여기서 놓이고 우편은 그 뒤에 시작한다(잠금이 겹치지 않는다).
    const turnPlan = planTurnReturn(ledgerHome(), {sender: process.env.KADAN_ROLE, by, recipient, workKey: mailContext.workKey, taskId,
      raw: flags.raw === true, keepTurn: flags['keep-turn'] === true}, {readEntries: () => snapshot.entries});
    // 책임자 계산은 확정 인계만 본다. 이미 읽은 원장을 준비값으로 넘기고, 그 뒤 인계가 붙었으면 잠금 안에서 인계 줄만 새로 읽는다.
    turnClaim = turnPlan && claimTurnReturn(ledgerHome(), turnPlan,
      {readEntries: readHandoverLedger, initial: snapshot.initial(() => snapshot.entries)});
    const outgoing = turnClaim ? message + turnReturnTail(turnClaim) : message;
    try {
      sendCalled = true;
      dispatching = taskId != null;
      receipt = guardedSend({
        floor,
        session,
        role:recipient,
        message: outgoing,
        taskId,
        startReportAt,
        // 발령만: 화면에 들어간 뒤 원장이 잠겨 있으면 화면에는 다시 넣지 않고 기록만 다시 한다(KDN-TODO-429).
        ...(dispatching ? {recordRetries: BRIEF_RECORD_RETRIES} : {}),
        mailContext,
        raw:flags.raw===true,
        allowOldRunner:flags["allow-old-runner"],
        recordedPid: expectedPid,
        busyMail: true,
        snapshot,
        startedAt,
        targetCheck: recheckHandedOver,
        ...(peer ? {notificationGuard:{humanIdleMs:humanIdleMsFor(lastStartFor(session,entries))}} : {}),
      });
    } catch (error) {
      try {
        // 잠금을 못 얻은 전송은 원장을 다시 보기 전에 멈췄다. 기다리는 동안 잠든 기록을 여기서 본다(다른 실패는 전송이 이미 다시 봤다).
        if (error.code === ROLE_LOCK_BUSY) snapshot.refresh();
        hintEntries = snapshot.entries;
      } catch { /* 안내는 선택이다 */ }
      // 전달이 확인된 실패('sent': 기록만 실패)가 아니면 방금 쓴 차례를 되돌린다(best-effort).
      if (turnClaim && error.delivery !== 'sent') { revertTurnReturn(ledgerHome(), turnClaim); turnClaim = null; }
      // 붙여넣기 전에 멈춘 실패(입력 보호 보류·세션 없음·PID 변경)는 보관으로 돌린다(종료 0).
      // 전달이 됐거나 불명확하면(sent·unknown) 중복 방지를 위해, 수신자 변경·역할 지침 오류·발령·--raw는 보관할 수 없어 그대로 실패다.
      if (storable && isStorableMailHold(error)) return store(error.message, error.code);
      throw error;
    }
  } catch (error) {
    if (error.handedOver) throw error; // 문구와 종료 코드는 cli.mjs가 낸다. 옛 이름을 깨우라는 안내는 붙이지 않는다.
    reopenHint();
    // 종료 코드는 기본 error.exitCode || 1이다. KADAN_MAIL_DELIVERY_EXIT=1로 부른 쪽만 전달 상태별 코드(3·4·5)를 받는다.
    const lost = dispatching && isBusy(error)
      ? `화면에는 들어갔지만 기록 못 함 — 다시 보내지 말라(원장이 잠겨 발령 기록이 남지 않았다: ${error.message}). ` +
        `kadan read ${role}로 창을 먼저 확인하라`
      : `전달은 됐지만 기록 반영 실패: ${error.message}. 자동 재시도하지 마세요`;
    die(error.delivery==="sent"?lost:error.message, mailFailureExitCode(error, process.env, {beforeSend: !sendCalled}));
  }
  console.log(
    `${floor.name === "tmux" ? "키 전송됨" : "전달됨"}: ${receipt.session} (${receipt.bytes}B, 지문 ${receipt.digest}, 우편ID ${receipt.mailId})` +
    `${floor.name === "tmux" ? " — 입력 접수·AI 실행 미확인" : ""}${receipt.executionKey?` — 실행 ${receipt.executionKey}`:""}` +
    ` — 받는 쪽에 붙인 역할 지침 ${receipt.roleInstructions.status==='applied'?receipt.roleProfile:`적용 안 됨 (${receipt.roleInstructions.reason})`}`
  );
  if (turnClaim) console.log(JSON.stringify({turnReturn: turnReturnReceipt(turnClaim, receipt.mailId)}));
  // 보낸 쪽이 카단 역할이고 열린 카드가 있으면, 응답을 끝내기 직전 읽는 이 출력에 완료 표시 형식을 알린다.
  // 질문(--expect-reply)은 작업 중이므로 알리지 않는다. 조회 실패는 전송 결과를 바꾸지 않고 안내만 생략한다.
  const sender=process.env.KADAN_ROLE;
  if(sender&&sessionName(sender)!==receipt.session&&flags['expect-reply']!==true){
    let pending=[];
    try{pending=pendingCardsFor(entries,sender,snapshot.cards);}catch{}
    const hint=doneHintFor(pending);
    if(hint)console.log(hint);
  }
  loadHint(receipt.roleProfile);
}

// 이 이름의 일이 확정 인계로 넘어갔으면 지금 담당 이름, 아니면 null. 인계 뒤 새 대화로 다시 시작했거나 되돌려받은 이름은 옛 이름이 아니다.
// 새 대화인지는 우편 세대와 같은 기준으로 본다(mail-generation.mjs): 살아 있는 세션 재접속이나 같은 대화 resume은 새 세대가 아니다.
// 시각이 아니라 원장 순서로 보고, 같은 인계의 재등장은 한 번만 센다. 이미 읽은 원장을 한 번만 훑는다.
export function successorOf(entries, role) {
  const name = canonicalRoleName(role), same = other => canonicalRoleName(other) === name, seen = new Set();
  const generations = createMailGenerations();
  let holder = null, generation = 0;
  for (const [index, entry] of entries.entries()) {
    if ((entry?.kind === 'start' || entry?.kind === 'stop') && same(entry.role ?? String(entry.session ?? '').replace(/^kadan-/, ''))) {
      generations.apply(entry, index);
      const now = generations.generationOf(entry.role);
      if (entry.kind === 'start' && now !== generation) { generation = now; holder = null; }
    }
    if (!isMailTransfer(entry)) continue;
    const id = JSON.stringify([entry.handoverId, entry.from, entry.to]);
    if (seen.has(id)) continue;
    seen.add(id);
    if (holder === null ? same(entry.from) : entry.from === holder) holder = same(entry.to) ? null : entry.to;
  }
  return holder;
}

// 같은 옵션·같은 본문으로 후임에게 다시 보내는 명령. 발령이 아닌 새 우편이므로 늘 mail이다.
// 표준 입력 본문은 되살릴 수 없고, 완성된 완료 표시가 든 본문은 보낸 쪽 화면에서 완료로 읽힐 수 있어 자리만 남긴다.
function handedOverMessage(role, successor, {argText, flags}) {
  const options = ['work', 'execution', 'mail-kind', 'expect-reply', 'keep-turn', 'raw'].flatMap(name =>
    flags[name] === true ? [`--${name}`] : typeof flags[name] === 'string' ? [`--${name} ${shellQuote(flags[name])}`] : []);
  const inline = argText && !argText.startsWith('--') && findDoneMarkers(argText).length === 0;
  const body = inline ? shellQuote(argText) : '< 본문파일';
  return `${role}은(는) 인계가 끝난 옛 이름입니다. 지금 담당은 ${successor}입니다. 보내지도 저장하지도 않았습니다. 다시 보내기:\n` +
    ['kadan mail', shellQuote(successor), ...options, body].join(' ');
}

// 받는 역할의 세션을 바닥에서 한 번만 본다: 'present'(같은 이름이 있음) | 'missing' | 'unknown'(조회 실패·시간 초과).
// herdr의 목록은 원장 전체를 다시 읽으므로 확인하지 않는다(undefined). 시간 상한은 응답 없는 tmux가 저장을 붙잡지 않게 한다.
const SESSION_PROBE_MS = 3_000;
const probeTmux = args => tmux(args, undefined, {timeout: SESSION_PROBE_MS});
export function sessionState(target, session, {run = probeTmux} = {}) {
  if (target.name !== 'tmux') return undefined;
  let answer = null;
  const once = args => (answer = run(args));
  try {
    const found = target.list({strict: true, run: once})
      .some(item => item.session === session && item.alive !== false);
    return found ? 'present' : 'missing';
  } catch {
    // 서버 없음은 같은 답에서 가린다(재조회하지 않는다). 시간 초과·실행 실패는 그 문구가 없어 'unknown'이다.
    return answer && serverAbsent(() => answer) ? 'missing' : 'unknown';
  }
}

// 비서와 사람 앞 우편은 지금처럼 저장 전용이다(바로 넣기를 하지 않는다).
export const isStoreOnlyRecipient = role => role === '비서' || isUserActor(role);

// 예전 --mailbox(보내는 쪽이 고르는 저장)는 더 이상 쓰지 않는다. 거절하면 옛 지침을 가진 에이전트의 보내기가 깨지므로
// 받되 무시하고 알린다: 바로 넣기를 시도하고, 막히면 자동으로 보관한다. 비서·사람 앞은 원래 저장 전용이라 알리지 않는다.
export function mailboxFlagWarning(role, flags) {
  if (flags.mailbox === undefined || isStoreOnlyRecipient(role)) return null;
  return '--mailbox는 더 이상 쓰지 않습니다 — 바로 넣기를 시도하고, 막히면 자동으로 보관합니다';
}

// 원본은 cli-basics.mjs. 결정(decisions.mjs)이 여기서 불러오면 우편함·알림이 바닥까지 끌고 온다.
export { isKnownRole } from "../cli-basics.mjs";

// 완료 통지를 보낸 작업자가 화면 DONE을 빠뜨리는 일이 잦다(2026-09-23 밤 작업자 10명 중 5명, 2026-09-24 kimi 검수자).
// 완성된 마커는 쓰지 않는다 — 보낸 쪽 화면에 찍혀 입력 에코처럼 완료로 오판된다(잠긴 규칙 6).
export function doneHintFor(pending) {
  if (!pending?.length) return null;
  return `이 작업을 끝냈다면 응답 마지막 줄에 완료 표시를 출력하라 — 형식 KADAN:DONE <카드id> <ok|failed>, 열린 카드 id: ${pending.join(", ")}`;
}
