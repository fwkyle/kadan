import {lastLaunchStart} from './lifecycle-tail.mjs';
import {watchLedgerHandle, watchLedgerFold, watchEntries} from './watch-ledger-handle.mjs';
import { isNotificationHold } from './notification-guard.mjs';
import {taskIdentity} from './task-identity.mjs';
// 감시AI가 호출하는 보고 경계. 판단은 AI, 저장·중복 방지·상신은 이 명령의 책임이다.
import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {appendLedger, readLedger, readWatchRequest, classifyLedgerEntry} from './ledger.mjs';
import {assertWritable, databaseIdentity, storageVersion, transaction} from './storage.mjs';
import {CardStore} from './card-store.mjs';
import {WorkStore} from './work-store.mjs';
import {buildWatchScope,buildSupervisorScope} from './watch-scope.mjs';
import {listSessions} from './watch-roles.mjs';
import {waitingLetters} from './mailbox-queries.mjs';
import {isAnswerWaiting} from './mailbox-state.mjs';
import {effectiveCardRole,openTaskIds,workEntries,withEffectiveOwner} from './handover-state.mjs';
import {isDescendant, parseHierarchy} from './hierarchy.mjs';
import {explainAlertRoute,failureEscalation} from './watch.mjs';
import {autopilotWingmanSnapshot} from './autopilot.mjs';
import {applyWingmanRoute,WINGMAN_BASIS} from './autopilot-wingman.mjs';

export const WATCH_VERDICTS = ['진행중','입력대기','실행완료','응답장애','정체','죽음','모름','조정'];
export const WATCH_AI_TIMEOUT_MS = 300_000;
export const watchAILabel = source => source === 'supervisor-health' ? '감독 관찰AI' : ['worker','stall','progress'].includes(source) ? '작업 감시AI' : '감시AI';
export const normalWatchVerdict = verdict => ['진행중','입력대기','실행완료'].includes(verdict);
const normal = normalWatchVerdict;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// 원장이 10배여도 정상 수집에서는 세션의 지금 세대를 띄운 시작(접힌 상태 조회 한 번)과 현재 감시 대상만 본다.
// 다시 친 start의 시각은 넣지 않는다: 프로세스가 그대로인데 책임이 바뀐 것으로 읽혀 같은 경보가 다시 나갔다.
export function watchResponsibility(role, cards, entries, parents, source='stall', works=[]) {
  const session = `kadan-${role}`;
  const scope = source === 'supervisor-health' ? buildSupervisorScope(cards,entries,parents,works) : buildWatchScope(cards, entries, parents,works);
  if (!scope.sessions.has(session)) return null;
  const start = lastLaunchStart(entries, session);
  if (!start) return null;
  // 정렬 언어를 'en-US'로 못박는다. 기본 언어는 실행 환경(LANG)마다 달라, 요청을 만든 감시기와 보고를 받는 watch-report가
  // 같은 원장에서 다른 지문을 내 매번 responsibility-changed로 버려졌다(2026-12-10 실측). en-US는 감시기가 쓰던 순서 그대로다.
  const tasks = scope.entries.filter(e => {
    const owner = e.role || `${e.board}-감독`;
    return owner === role || isDescendant(owner, role, parents)
      || (!parents.has(owner) && owner.startsWith(role.replace(/-감독$/u,'')+'-'));
  }).map(e => [e.role || e.board,e.taskId,e.t ?? null]).sort((a,b) => JSON.stringify(a).localeCompare(JSON.stringify(b),'en-US'));
  return hash([start.t, start.panePid ?? start.rottiePid, tasks]);
}

// 재알림 묶음(2026-11-02): 작업 감시AI(progress)는 같은 실행의 '정체'와 '카드 미완인데 입력 대기'를 같은 비정상으로 본다.
// 둘이 번갈아 나와도 처음 한 번만 알린다. 등급·다른 비정상 종류·정상 복귀 뒤 재발·새 발령(key 변경)·답 대기 해제(감시 제외)에서만 다시 알린다.
// 다른 source(stall·supervisor-health)는 기존 규칙(판정·idleWithoutAsk가 바뀌면 알림) 그대로다.
export function bundleOf(report) {
  const idle=Boolean(report.idleWithoutAsk);
  if (report.source==='progress'&&(idle||report.verdict==='정체')) return '정체';
  return `${report.verdict}${idle?':idle':''}`;
}

// 감시AI 기록 종류(모두 종류 색인에 있다). 손잡이는 이 종류만 호출 동안 읽는다.
const AI_KINDS = ['watch-ai-request', 'watch-ai-report', 'watch-ai-retired', 'watch-ai-call', 'watch-ai-delivery'];
// 보류 재확인이 직접 읽는 종류. 살아 있는 보고는 latestWatchReports가 따로 읽는다.
const HELD_KINDS = ['watch-ai-request', 'watch-ai-report', 'watch-ai-delivery'];
// 보류 보고 하나를 확인하는 동안 원장이 바뀌면 다시 확인하는 횟수(처음 포함). 다 쓰면 보류로 두고 다음 순회가 다시 본다.
const HELD_CLAIM_TRIES = 3;
// 그 카드를 가리키는 사건과 확정 인계만 추린 목록. 평범한 배열은 그대로다.
// 이 데이터가 10배면? 손잡이는 그 카드의 사건 수와 인계 건수만큼만 읽는다.
const cardEntries = (entries, addresses) => {
  const handle = watchLedgerHandle(entries);
  return handle ? handle.refs(addresses.filter(Boolean), ['handover']) : entries;
};

// 원장이 10배여도 감시 수집 손잡이는 접어 둔 "살아 있는 보고" 표를 그대로 읽는다.
export function latestWatchReports(entries) {
  const folded = watchLedgerFold(entries, 'reports');
  if (folded) return [...folded.values()];
  const states = new Map();
  for (const e of watchEntries(entries, ['watch-ai-report', 'watch-ai-retired'])) {
    if (e.kind === 'watch-ai-report' && e.accepted) states.set(e.key,e);
    if (e.kind === 'watch-ai-retired') states.delete(e.key);
  }
  return [...states.values()];
}

// 현재 실행을 맡은 사람이 실제로 답을 기다리는 질문만 정상 대기의 근거다.
export function waitingWithoutAsking(entries, {role, taskId}, cards = []) {
  if (!role || !taskId) return false;
  const identity = taskIdentity(cards);
  const address = identity.resolve(taskId);
  const projected = identity.project(cardEntries(entries, [taskId, address.key, address.taskId]));
  const task = address.key || address.taskId;
  const execution = e => {
    const found = identity.resolve(e.taskId, e.executionKey);
    return ['resolved','unregistered'].includes(found.state) ? found.key || e.executionKey || found.taskId : null;
  };
  const inherited = workEntries(projected);
  const index = inherited.findLastIndex(e => e.kind === 'send' && e.role === role && e.taskId
    && execution(e) === task && classifyLedgerEntry(e).dispatch);
  if (index < 0) return false;
  const afterDispatch = new Set(projected.slice(index + 1).filter(e => e.kind === 'send' && e.mailId).map(e => e.mailId));
  const questions = waitingLetters(entries, role);
  return !questions.some(e => isAnswerWaiting(e) && execution(e) === task
    && afterDispatch.has(e.mailId));
}

function currentRequest(request,cards,entries,parents,works=[]) {
  if(watchResponsibility(request.role,cards,entries,parents,request.source,works)!==request.responsibility)return false;
  if(request.source!=='progress')return true;
  const identity=taskIdentity(cards),address=identity.resolve(request.taskId);
  entries=identity.project(cardEntries(entries,[request.taskId,address.key,address.taskId]));
  return cards.some(card=>identity.resolve(request.taskId).key===card.key&&card.status==='assigned'&&card.activity==='running'
    &&card.workType!=='coordination'&&effectiveCardRole(card,entries,identity)===request.role)
    &&openTaskIds(entries,request.role).includes(identity.resolve(request.taskId).taskId);
}

export class WatchReports {
  constructor({home, floor, send, now=Date.now, readEntries, readCards, readWorks, record, readRequest, readAutopilotWingman,
    projectEntries=null, alertHold=null, readAhead=null}) {
    Object.assign(this,{home:path.resolve(home),floor,send,now});
    // 감시기 안에서는 수집 손잡이의 주소 해석 뒤 조회를 받아 책임 범위를 저장한 사실로 계산한다(원장을 다시 훑지 않는다).
    // 없으면(watch-report 명령·시험) 받은 원장 그대로 예전처럼 계산한다. 두 길의 책임 지문은 같다.
    this.scopeEntries = (entries, cards) => projectEntries && watchLedgerHandle(entries) ? projectEntries(entries, cards) : entries;
    this.readEntries = readEntries ?? (() => readLedger(this.home));
    // 일반 읽기는 호출 기록의 큰 필드(parents·routes)를 뺀다. 읽기를 주입해도 원본 단건 조회는 항상 저장소에서 한다. 저장소에 없으면 받은 기록을 그대로 쓴다.
    // 호출 기록은 한 번 적히면 바뀌지 않는데, 한 건을 찾는 조회가 events 표 전체를 훑는다. 마지막에 찾은 한 건을 기억해
    // 호출ID 확인·저장·재전송이 같은 줄을 다시 찾지 않고, 쓰기 잠금 안에서는 훑지 않게 한다. 못 찾은 것은 기억하지 않는다.
    const findRequest = readRequest ?? (id => readWatchRequest(this.home,id));
    let last = null;
    this.readRequest = id => {
      if (last?.id === id) return last.found;
      const found = findRequest(id);
      if (found) last = {id,found};
      return found;
    };
    this.readCards = readCards ?? (() => new CardStore(this.home).listWatch());
    this.readWorks = readWorks ?? (() => new WorkStore(this.home).list());
    // 잠금을 잡기 전에 원장·카드·업무를 읽어 두는 일(read-ahead.mjs). watch-report 명령만 준다. 위 읽개들과 한 벌이어야 뜻이 있다.
    this.readAhead = readAhead;
    this.alertHold = alertHold; // role → {code} 또는 null(commands/watch.mjs watchAlertHold). 감시기만 준다.
    this.heldRetries = new Map(); // 같은 사유로 이어지는 보류: requestId → {recipient, code, count}. 메모리에만 둔다.
    this.record = record ?? (e => appendLedger(e,this.home));
    // Autopilot Wingman 경로용 상태 읽기. 실제 전달은 `kadan watch-report` 프로세스에서 일어나므로 기본값을 여기에 둔다.
    this.readAutopilotWingman = readAutopilotWingman ?? (({entries,now}) => autopilotWingmanSnapshot(entries,now));
  }
  // 감시기(watch-runner)와 같은 책임 해시를 쓰도록 인계된 업무의 현재 책임 감독을 얹은 업무 목록.
  readEffectiveWorks(entries) {
    return this.readWorks().map(w=>withEffectiveOwner(w,entries));
  }
  fullRequest(request) {
    return request&&!Array.isArray(request.routes)&&this.readRequest?(this.readRequest(request.requestId)??request):request;
  }
  entries() {
    const entries=this.readEntries();
    if (!watchLedgerHandle(entries)?.brokenChecked && entries.some(e=>e.broken)) throw new Error('감시 보고 원장 읽기 실패');
    return entries;
  }
  locked(fn) {
    assertWritable(this.home);
    return transaction(this.home,fn);
  }
  request({source,role,taskId=null,parents=new Map(),routes=new Map(),superRole=null,hierarchyPath=null,userNotify=false,timeoutMs=WATCH_AI_TIMEOUT_MS,observationDigest=null,evidenceDigest=null}) {
    const entries=this.entries();
    const works=this.readEffectiveWorks(entries);
    const cards=this.readCards();
    const responsibility=watchResponsibility(role,cards,this.scopeEntries(entries,cards),parents,source,works);
    if (!responsibility) return null;
    const requestId=randomUUID(),at=this.now();
    const dir=path.join(this.home,'watch-ai',requestId);
    fs.mkdirSync(dir,{recursive:true,mode:0o700});
    const request={kind:'watch-ai-request',by:'watch',protocol:2,requestId,source,role,session:`kadan-${role}`,taskId,observationDigest,evidenceDigest,
      responsibility,key:`${source}:${role}:${taskId||''}:${responsibility}`,expiresAt:at+timeoutMs,
      parents:[...parents],routes:routes instanceof Map?[...routes]:Object.entries(routes),superRole,hierarchyPath,userNotify,
      evidencePath:dir,t:new Date(at).toISOString()};
    this.record(request);
    return request;
  }
  receipt(requestId) {
    const entries=watchEntries(this.entries(),['watch-ai-report','watch-ai-delivery']);
    const report=entries.find(e=>e.kind==='watch-ai-report'&&e.requestId===requestId);
    if (!report) return null;
    const delivery=entries.findLast(e=>e.kind==='watch-ai-delivery'&&e.requestId===requestId);
    return {report,delivery,complete:!report.notify||Boolean(delivery)};
  }
  // complete: 호출자가 방금 읽은 목록·직접 기록한 사건으로 이미 알면 넘긴다(원장 전체를 다시 읽지 않는다). 없으면 영수증을 읽어 대조한다.
  completed(request,result,complete=this.receipt(request.requestId)?.complete) {
    // 신호 파일은 원장이 아니다. 호출자는 실제 보고·전달 기록을 대조한 뒤 종료한다.
    if(complete)
      fs.writeFileSync(path.join(request.evidencePath,'report-complete'),request.requestId,{mode:0o600});
    return result;
  }
  submit(requestId, verdict, reason, meta={}) {
    if (!WATCH_VERDICTS.includes(verdict)) throw new Error(`판정은 ${WATCH_VERDICTS.join(', ')} 중 하나`);
    if (typeof reason!=='string'||!reason.trim()||reason.length>500) throw new Error('판단 이유는 1~500자로 입력하세요');
    reason=reason.replace(/[\x00-\x1f\x7f]/g,' ').trim();
    let request,parents,report,duplicate=false,complete=false;
    this.readAhead?.();
    this.readRequest(requestId); // 아래 fullRequest가 잠금 안에서 표를 훑지 않게 먼저 찾아 둔다.
    this.locked(()=>{
      const entries=this.entries(),ai=watchEntries(entries,AI_KINDS);
      request=ai.find(e=>e.kind==='watch-ai-request'&&e.requestId===requestId);
      if (!request) throw new Error('감시AI 호출 기록 없음');
      request=this.fullRequest(request);
      if (request.protocol === 2 && verdict === '죽음') throw new Error('새 감시AI 보고는 죽음을 쓰지 않습니다. 완료 후 대기는 실행완료, 연결·압축 실패는 응답장애, 근거 부족은 모름으로 보고하세요.');
      const old=ai.find(e=>e.kind==='watch-ai-report'&&e.requestId===requestId);
      if (old) {
        duplicate=true; report=old;
        complete=!old.notify||Boolean(ai.findLast(e=>e.kind==='watch-ai-delivery'&&e.requestId===requestId));
        return;
      }
      parents=request.hierarchyPath ? parseHierarchy(JSON.parse(fs.readFileSync(request.hierarchyPath,'utf8'))) : new Map(request.parents);
      const cards=this.readCards(),identity=taskIdentity(cards);
      const current=currentRequest(request,cards,this.scopeEntries(entries,cards),parents,this.readEffectiveWorks(entries));
      // 거절 원인은 첫 번째로 맞는 고정 코드 하나만 남긴다(진단용).
      const staleReason=this.now()>request.expiresAt?'expired'
        :ai.some(e=>e.kind==='watch-ai-call'&&e.requestId===requestId)?'call-recorded'
        :!current?'responsibility-changed'
        :ai.findLast(e=>e.kind==='watch-ai-request'&&e.key===request.key)?.requestId!==requestId
          ?'superseded-request':null;
      const stale=staleReason!==null;
      const previous=latestWatchReports(entries).find(e=>e.key===request.key);
      const consecutive=verdict==='조정'?(previous?.verdict==='조정'?previous.consecutive:0)+1:0;
      const level=verdict==='죽음'||consecutive>=2?'RED':'AMBER';
      // 진행 중인 카드를 맡은 작업자가 아무것도 묻지 않은 채 입력 대기면 멈춘 것으로 보고 감독에게 알린다.
      const idleWithoutAsk=!stale&&verdict==='입력대기'&&request.source==='progress'
        &&waitingWithoutAsking(entries,{role:request.role,taskId:identity.resolve(request.taskId).taskId},cards);
      const notify=!stale&&(!normal(verdict)||idleWithoutAsk)
        &&(!previous||bundleOf(previous)!==bundleOf({source:request.source,verdict,idleWithoutAsk})||previous.level!==level);
      const reasonPath=path.join(request.evidencePath,'reason.txt');
      fs.writeFileSync(reasonPath,reason,{mode:0o600});
      report={kind:'watch-ai-report',by:'watch-ai',requestId,key:request.key,source:request.source,
        role:request.role,session:request.session,taskId:request.taskId,responsibility:request.responsibility,observationDigest:request.observationDigest,
        verdict,level,consecutive,accepted:!stale,...(stale?{staleReason}:{}),
        notify,reasonPath,...(idleWithoutAsk?{idleWithoutAsk:true}:{}),...meta,t:new Date(this.now()).toISOString()};
      // 먼저 기록해 같은 명령/문제의 재전송을 막는다. 외부 발송은 저장 잠금 밖에서 한다.
      this.record(report);
      if (!stale&&normal(verdict)&&!idleWithoutAsk&&previous&&(!normal(previous.verdict)||previous.idleWithoutAsk)) this.record({kind:'alert',by:'watch',source:'watch-ai',
        requestId,role:request.role,session:request.session,taskId:request.taskId,alertKind:previous.verdict,
        level:previous.level,resolved:true,delivered:false,recipient:null,resolution:'ai-normal'});
    });
    // 알림이 없으면 방금 기록한 보고가 곧 완료다. 영수증을 다시 읽지 않는다.
    if (duplicate) {
      // 잠금 안에서 전달 기록이 없었어도, 첫 호출이 잠금 반환 뒤 기록했을 수 있다. 알림 대상 보고만 신호 직전에 다시 읽어 확인한다(main과 같다).
      return this.completed(request,{...report,duplicate},complete||(report.notify?undefined:true));
    }
    if (!report.notify) return this.completed(request,{...report,duplicate},true);
    const label=report.idleWithoutAsk?'카드 미완인데 입력 대기'
      :{'정체':'작업 정체 확인 필요','죽음':'세션 종료 의심','응답장애':'응답 장애 의심','모름':'상태 판단 근거 부족','조정':'진행 조정 필요'}[verdict];
    const message=`[${watchAILabel(request.source)}] ${label} · ${request.role}${request.taskId?` / ${request.taskId}`:''}: ${reason}${report.consecutive>=2?' 반복 조정 판정입니다. 상위 감독과 범위·담당 조정을 검토하세요.':''} 감독이 확인 후 후속 조치를 결정하세요.`;
    return this.deliver(request,report,message,parents,true);
  }
  routeAmong(request,live,parents) {
    const alert={id:request.key,role:request.role};
    return explainAlertRoute(alert,new Map(request.routes),live,request.superRole,parents);
  }
  firstRoute(request,report,live,parents) {
    const route=this.routeAmong(request,live,parents);
    // Autopilot Wingman 경로: 사용자로 갈 '정체' 보고만 Wingman으로 돌린다(조정·죽음·응답장애·모름·입력 대기는 그대로). 상태를 못 읽으면 사용자 유지.
    if (route.recipient!=='@user'||report.verdict!=='정체'||report.idleWithoutAsk) return route;
    let autopilot=null;
    try { autopilot=this.readAutopilotWingman({entries:this.entries(),now:this.now()}); } catch { autopilot=null; }
    return applyWingmanRoute({route,alert:{kind:'정체',role:request.role},autopilot,liveSessions:live});
  }
  // 받을 사람이 선택 창에 멈춰 있을 때의 다음 상위. 갈 곳이 없거나 같은 사람이면 null. live에서 멈춘 세션을 뺀다.
  routePastDialog(request,recipient,live,parents) {
    live.delete(`kadan-${recipient}`);
    const next=this.routeAmong(request,live,parents);
    if (!next.recipient||next.recipient===recipient) return null;
    return {...next,skipped:[...(next.skipped??[]),`${recipient}(선택 창)`]};
  }
  // deliver와 같은 길을 붙여넣기 없이 따라가 막힌 수신자와 사유를 돌려준다. 보낼 수 있으면 null.
  // seen: 한 순회 안에서 다시 쓰는 세션 목록과 수신자별 확인 결과. 실제로 보낸 뒤에는 부르는 쪽이 비운다.
  heldNow(request,report,parents,seen) {
    if (!this.alertHold) return null;
    seen.live??=this.liveSessions();
    const live=new Set(seen.live);
    let {recipient}=this.firstRoute(request,report,live,parents);
    for (let hop=0;recipient&&recipient!=='@user';hop++) {
      if (!seen.holds.has(recipient)) seen.holds.set(recipient,this.alertHold(recipient));
      const held=seen.holds.get(recipient);
      if (!held) return null;
      const next=held.code==='KADAN_CHOICE_DIALOG'&&hop<8?this.routePastDialog(request,recipient,live,parents):null;
      if (!next) return {recipient,code:held.code};
      recipient=next.recipient;
    }
    return null;
  }
  // 못 읽으면 던진다(listSessions): 빈 목록으로 읽으면 살아 있는 상위를 건너뛰고 그 위나 사용자에게 간다.
  liveSessions() { return new Set(listSessions(this.floor).filter(x=>x.alive!==false).map(x=>x.session)); }
  // reported: 호출자가 보고를 방금 기록했음을 아는 경우. 전달 기록은 아래에서 직접 남기므로 완료 확인용 원장 읽기를 건너뛴다.
  deliver(request,report,message,parents,reported=false) {
    const {requestId} = request, {verdict} = report;
    // 누가 살아 있는지 모르면 아무에게도 보내지 않고 보류로 남긴다. 목록이 읽히는 순회의 retryHeld가 보낸다.
    let live=null;
    try { live=this.liveSessions(); } catch { /* 모름 */ }
    const routes=new Map(request.routes);
    let route=live&&this.firstRoute(request,report,live,parents);
    let recipient=route?.recipient??null;
    let delivery=live?'no-recipient':'not-sent',escalation=null,held=!live;
    // 받을 감독의 창이 사람 선택 창에 멈춰 있으면(전송 쪽이 KADAN_CHOICE_DIALOG로 보내기 전에 거절) 그 창에 넣지 않고, 살아 있지 않은
    // 수신자처럼 건너뛰어 다음 상위(끝은 사용자)로 넘긴다 — 일반 순회 경보와 같다. 같은 수신자가 다시 나오거나 8번을 넘으면 보류로 남긴다.
    for (let hop=0;recipient;hop++) {
      try { recipient==='@user'?this.send(recipient,message,{targetRoles:[request.role]}):this.send(recipient,message); delivery='sent'; }
      catch(error) {
        if (error.code==='KADAN_CHOICE_DIALOG'&&recipient!=='@user'&&hop<8) {
          const next=this.routePastDialog(request,recipient,live,parents);
          if (next) { route=next;recipient=next.recipient;continue; }
        }
        delivery=error.delivery??'unknown';
        held=isNotificationHold(error);
        if (held) this.heldRetries.set(requestId,{recipient,code:error.code??null,count:0});
        // Wingman 전달이 확실히 실패하면 원래 수신자(사용자)에게 올린다.
        const upper=route.basis===WINGMAN_BASIS?'@user':failureEscalation(recipient,routes,live,request.superRole,parents);
        if (!held&&delivery==='not-sent'&&upper&&upper!==recipient&&recipient!=='@user') {
          try { this.send(upper,`[${watchAILabel(request.source)}] 보고 전달 실패 · ${recipient}에게 전달하지 못했습니다. ${message}`,...(upper==='@user'?[{targetRoles:[request.role]}]:[])); escalation={recipient:upper,delivery:'sent'}; }
          catch(e) { escalation={recipient:upper,delivery:e.delivery??'unknown'}; }
        }
      }
      break;
    }
    let userNotification=null;
    if(!held&&request.userNotify&&report.level==='RED'&&recipient!=='@user'&&escalation?.recipient!=='@user') {
      try { this.send('@user',message,{overlap:true}); userNotification='sent'; } catch { userNotification='failed'; }
    }
    if(held)fs.writeFileSync(path.join(request.evidencePath,'notification.txt'),message,{mode:0o600});
    this.record({kind:'watch-ai-delivery',by:'watch-ai',requestId,source:request.source,
      role:request.role,recipient,route,delivery,escalation,userNotification,
      ...(held?{held:true}: {})});
    this.record({kind:'alert',by:'watch',source:'watch-ai',requestId,role:request.role,session:request.session,
      taskId:request.taskId,alertKind:verdict,level:report.level,recipient,route,delivered:delivery==='sent'});
    if(escalation) this.record({kind:'alert',by:'watch',source:'watch-ai',requestId,role:request.role,session:request.session,
      taskId:request.taskId,alertKind:'전달실패',level:report.level,recipient:escalation.recipient,delivered:escalation.delivery==='sent'});
    return this.completed(request,{...report,recipient,delivery,escalation},reported?true:undefined);
  }
  // 보류된 보고를 지금 보낼 자격이 있는지(읽기만). 이미 보류가 아니면 null.
  heldState(pending,parents,suppressedSupervisorSessions) {
    const fresh=this.entries(),ai=watchEntries(fresh,HELD_KINDS);
    if(!ai.findLast(e=>e.kind==='watch-ai-delivery'&&e.requestId===pending.requestId)?.held)return null;
    const request=this.fullRequest(ai.find(e=>e.kind==='watch-ai-request'&&e.requestId===pending.requestId));
    const report=ai.find(e=>e.kind==='watch-ai-report'&&e.requestId===pending.requestId);
    const current=report&&latestWatchReports(fresh).find(e=>e.key===report.key);
    // 회복 뒤 재발한 새 알림이 옛 보류 알림을 대체한다. 같은 문제의 notify:false 재확인은 제외한다.
    const latestNotification=report&&ai.findLast(e=>e.kind==='watch-ai-report'
      &&e.accepted&&e.notify&&e.key===report.key);
    // 대상 감독이 이미 한도·선택 창 억제 상태면 보류된 과거 감독 관찰 보고는 재발송하지 않고 취소한다.
    const suppressed=request?.source==='supervisor-health'&&Boolean(suppressedSupervisorSessions?.has(request.session));
    // 같은 묶음(bundleOf)으로 바뀐 판정·같은 문제 재확인(notify:false)은 같은 활성 알림 묶음이다. 정상 대기로 바뀌었거나 새 알림이 대체하면 false다.
    const sameActiveBundle=Boolean(current&&report&&current.level===report.level
      &&latestNotification?.requestId===report.requestId
      &&bundleOf(current)===bundleOf(report));
    const freshCards=this.readCards();
    const valid=!suppressed&&request&&sameActiveBundle
      &&currentRequest(request,freshCards,this.scopeEntries(fresh,freshCards),parents,this.readEffectiveWorks(fresh));
    return {request,report,suppressed,sameActiveBundle,valid};
  }
  // 같은 사람·같은 사유로 또 밀리는 재시도면 원장에 쓰지 않고 횟수만 센다(순회마다 3줄씩 쌓이던 것).
  // 원장에는 사유가 없어, 처음 본 사유(재시작 직후 포함)는 받는 사람만 대조하고 받아들인다.
  stillHeld(pending,parents,suppressedSupervisorSessions,seen) {
    if(!this.alertHold)return false;
    const state=this.heldState(pending,parents,suppressedSupervisorSessions);
    if(!state?.valid)return false;
    const held=this.heldNow(state.request,state.report,parents,seen);
    if(!held)return false;
    const known=this.heldRetries.get(pending.requestId)??{recipient:pending.recipient,code:held.code,count:0};
    if(known.recipient!==held.recipient||known.code!==held.code)return false;
    this.heldRetries.set(pending.requestId,{...held,count:known.count+1});
    return true;
  }
  // 원장의 지금 위치. 확인하는 읽기보다 먼저 얻어야 그 사이 붙은 사건이 잠금 안에서 어긋남으로 보인다.
  ledgerMark() { return `${databaseIdentity(this.home)}|${storageVersion(this.home)}`; }
  // 보류 보고 하나를 이번 순회가 맡는다(전송 전 예약 또는 취소 기록). 확인은 원장 쓰기 잠금 밖에서 한다: 조회 캐시를 읽으므로 잠금 안에서
  // 하면 캐시 잠금을 기다리는 동안 다른 프로세스의 원장 쓰기도 멈춘다. 잠금 안에서는 확인한 뒤 원장이 그대로인지만 보고 기록한다.
  // 그 사이 무엇이든 붙었으면(회복·대체 보고, 질문 종료, 다른 감시기의 예약) 기록하지 않고 처음부터 다시 확인한다.
  // 돌려주는 값: {state}(맡음. 이미 보류가 아니면 state는 null), 끝까지 못 맡았으면 null이고 보류는 그대로 남는다.
  // 이 데이터가 10배면? 확인 한 번의 비용은 예전과 같고 횟수만 최대 HELD_CLAIM_TRIES배다. 잠금 안의 일은 원장 크기와 무관하다.
  claimHeld(pending,parents,suppressedSupervisorSessions) {
    assertWritable(this.home);
    for(let tries=0;tries<HELD_CLAIM_TRIES;tries++) {
      const mark=this.ledgerMark();
      const state=this.heldState(pending,parents,suppressedSupervisorSessions);
      if(!state)return {state};
      const claimed=this.locked(()=>{
        if(this.ledgerMark()!==mark)return false;
        this.recordClaim(pending,state);
        return true;
      });
      if(claimed)return {state};
    }
    return null;
  }
  recordClaim(pending,{valid,suppressed,sameActiveBundle,report}) {
    const nowIso=new Date(this.now()).toISOString();
    // 전송 전 예약: 여기서 중단되면 전달 불명확이며 다음 순회에 자동 재전송하지 않는다.
    this.record({...pending,by:'watch',held:false,delivery:valid?'unknown':'cancelled',t:nowIso});
    // 한도·선택 창 억제로 보류 보고를 취소할 때 같은 활성 묶음(중간에 notify:false 재확인이 끼어도 포함)이면 퇴역시켜,
    // 한도가 풀린 뒤 새 응답장애 보고가 전달된 적 없는 옛 보고와 중복 판정(notify:false)으로 누락되지 않게 한다.
    if(suppressed&&report&&sameActiveBundle) {
      this.record({kind:'watch-ai-retired',by:'watch',key:report.key,requestId:report.requestId,
        source:report.source,role:report.role,reason:'suppressed-by-limit',t:nowIso});
      if(!normal(report.verdict)) this.record({kind:'alert',by:'watch',source:'watch-ai',requestId:report.requestId,
        role:report.role,session:report.session,taskId:report.taskId,alertKind:report.verdict,level:report.level,
        resolved:true,delivered:false,recipient:null,resolution:'suppressed-by-limit',t:nowIso});
    }
  }
  retryHeld(entries,parents,{suppressedSupervisorSessions=null}={}) {
    // 손잡이면 요청별 마지막 전달 기록을 접어 둔 표를 읽는다(보류가 아닌 요청은 빈 칸). 원장이 10배여도 주기마다 훑지 않는다.
    const folded=watchLedgerFold(entries,'deliveries');
    const deliveries=folded??new Map(watchEntries(entries,['watch-ai-delivery']).filter(e=>e.kind==='watch-ai-delivery').map(e=>[e.requestId,e]));
    let seen={live:null,holds:new Map()};
    for(const pending of deliveries.values()) {
      if(!pending?.held)continue;
      // 세션 목록을 못 읽은 순회는 보류를 그대로 둔다(예약도 기록도 없다). 보류가 있는 순회에만 목록을 읽는다.
      try { seen.live??=this.liveSessions(); } catch { return; }
      if(this.stillHeld(pending,parents,suppressedSupervisorSessions,seen))continue;
      const claim=this.claimHeld(pending,parents,suppressedSupervisorSessions);
      if(!claim)continue;
      this.heldRetries.delete(pending.requestId);
      if(claim.state?.valid){
        const {request,report}=claim.state;
        const message=fs.readFileSync(path.join(request.evidencePath,'notification.txt'),'utf8');
        this.deliver(request,report,message,parents);
        seen={live:null,holds:new Map()};
      }
    }
    for(const id of this.heldRetries.keys()) if(!deliveries.get(id)?.held)this.heldRetries.delete(id);
  }
  retire(entries,cards,parents,works=this.readEffectiveWorks(entries)) {
    for (const report of latestWatchReports(entries)) {
      if (currentRequest(report,cards,entries,parents,works)) continue;
      this.record({kind:'watch-ai-retired',by:'watch',key:report.key,requestId:report.requestId,source:report.source,role:report.role,reason:'responsibility-changed'});
      if (!normal(report.verdict)) this.record({kind:'alert',by:'watch',source:'watch-ai',requestId:report.requestId,
        role:report.role,session:report.session,taskId:report.taskId,alertKind:report.verdict,level:report.level,
        resolved:true,delivered:false,recipient:null,resolution:'scope-exit'});
    }
  }
}

const REQUEST_ID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_ID=/^[A-Za-z0-9-]{8,64}$/;
const real=file=>{try{return fs.realpathSync(file);}catch{return path.resolve(file);}};
// 원장에 남기는 불일치 값: ID 모양이면 그대로, 그 밖의 값은 원문 없이 길이와 짧은 지문만(비밀값·자유 글·줄바꿈 방지).
const idFields=(name,value)=>{
  const text=String(value);
  return SAFE_ID.test(text)?{[`${name}Id`]:text}
    :{[`${name}Length`]:text.length,[`${name}Digest`]:createHash('sha256').update(text).digest('hex').slice(0,12)};
};
// AI가 긴 ID를 옮겨 치다 틀리므로 하네스가 정한 값(환경 → 점검 폴더)을 읽는다.
// 넘긴 인자가 원장에 있는 요청이면 그 인자를 쓰고(실제로 다른 요청을 지목한 것), 없는 값(오타)이면 하네스 값으로 복구한다.
// 환경과 점검 폴더가 서로 다르면 어느 쪽이 맞는지 알 수 없으므로 기록하지 않는다.
export function resolveReportRequest(given,{env=process.env,cwd=process.cwd(),home,reports}) {
  const fromEnv=typeof env.KADAN_JUDGE_REQUEST==='string'&&env.KADAN_JUDGE_REQUEST?env.KADAN_JUDGE_REQUEST:null;
  let fromCwd=null;
  const root=path.join(real(home),'watch-ai'),here=real(cwd),folder=path.basename(here);
  if (path.dirname(here)===root&&REQUEST_ID.test(folder)&&reports.readRequest(folder)) fromCwd=folder;
  const harness=fromEnv?{id:fromEnv,source:'env'}:fromCwd?{id:fromCwd,source:'cwd'}:null;
  if (given&&reports.readRequest(given)) {
    return {requestId:given,source:'arg',...(harness&&harness.id!==given?{mismatch:idFields('harnessRequest',harness.id)}:{})};
  }
  if (fromEnv&&fromCwd&&fromEnv!==fromCwd) throw new Error('환경의 호출ID와 점검 폴더의 호출ID가 달라 어느 쪽인지 알 수 없습니다: 기록하지 않음');
  if (!harness) {
    if (!given) throw new Error('호출ID를 알 수 없습니다: 감시AI 점검 폴더에서 실행하거나 호출ID를 넘기세요');
    return {requestId:given,source:'arg'};
  }
  return {requestId:harness.id,source:harness.source,...(given?{mismatch:idFields('givenRequest',given)}:{})};
}

export function watchReportCommand(args,flags,options) {
  const usage='kadan watch-report [호출ID] --verdict 진행중|입력대기|실행완료|응답장애|정체|모름|조정 --reason 판단이유 (호출ID는 생략하면 자동으로 읽음)';
  if (flags.help||!args.length&&flags.verdict===undefined&&flags.reason===undefined) return usage;
  if (args.length>1||Object.keys(flags).some(k=>!['verdict','reason'].includes(k))) throw new Error('watch-report는 호출ID(생략 가능), --verdict, --reason만 사용합니다');
  const reports=new WatchReports(options);
  const found=resolveReportRequest(args[0],{env:options.env,cwd:options.cwd,home:reports.home,reports});
  const meta={requestIdSource:found.source,...(found.mismatch?{idMismatch:true,...found.mismatch}:{})};
  return {...reports.submit(found.requestId,flags.verdict,flags.reason,meta)};
}
