import {taskIdentity,taskEventKey} from './task-identity.mjs';
import {movedOnReasons} from './execution-moved-on.mjs';
import {ownerGenerations} from './owner-generation.mjs';
import {buildRallies} from './rallies.mjs';
import { workEntries, effectiveCardRole, cardHandovers } from './handover-state.mjs';
import {isEnded} from './status-labels.mjs';
import {currentRuns,listFactsOf} from './card-list-facts.mjs';
import {advanceStart,shownStart} from './lifecycle-tail.mjs';
import {startDisplay,startModel} from './cli-family.mjs';

// 실행 명령에서 추론 강도를 읽는다. 실행기마다 강도 플래그가 다르다: codex는 model_reasoning_effort, claude는 --effort, omo는 --thinking.
// 하나만 읽으면 다른 실행기의 강도가 화면에서 빈칸이 된다(2026-09-12 fable 발령에서 실제로 빔).
// 따옴표는 셸을 거치며 '"max"' 처럼 겹쳐 들어온다. 한 겹만 벗기면 강도가 빈칸이 된다(2026-09-12 kimi 발령에서 실제로 빔).
export const effortOfCmd=cmd=>typeof cmd==='string'?(cmd.match(/model_reasoning_effort\s*=\s*["']*([A-Za-z]+)["']*|--(?:effort|thinking)[=\s]+["']*([A-Za-z]+)["']*/)?.slice(1).find(Boolean)||''):'';

// 저장된 시작·대기 보고(card.activity)를 지금 담당의 보고로 인정하는 조건. 보고한 역할이 지금 담당 역할이고, 보고가 그 역할의
// 최신 발령 이후여야 한다(인계·재발령 뒤 옛 보고는 인정하지 않는다). alive:true면 세션이 살아 있다는 조건도 본다.
// 상태 메시지처럼 생존을 모르는 곳은 alive:false로 생존 조건만 뺀다. 인정하면 'running'|'waiting', 아니면 null.
export function reportedActivity(card,own,{now=Date.now(),alive=true}={}) {
  const activityAt=Date.parse(card.activityAt);
  if(!['running','waiting'].includes(card.activity)||!Number.isFinite(activityAt)||now<activityAt)return null;
  return own.some(r=>r.role===card.activityRole&&r.role===card.role&&r.state==='unconfirmed'&&(!alive||r.sessionState==='alive')&&activityAt>=reportFloor(r))?card.activity:null;
}
// 보고를 인정하기 시작하는 시각: 마지막 발령. 착수한 뒤 온 보충 글(startReportAt)은 발령 시각을 뒤로 밀지만 착수는 그대로라
// 그 보고 시각부터 인정한다(시작 보고 누락 판정 watch-start-report.mjs와 같은 기준. 진행 보고 human-brief.mjs도 이 값을 쓴다).
export function reportFloor(r){const at=Date.parse(r.sentAt)||0,known=Date.parse(r.startReportAt);return known<=at?known:at;}

// 살아 있는 세션 집합(kadan-<역할>)으로 buildCardCenter의 tree를 만든다. liveSessions가 null이면 생존을 모르는 것이라 tree도 비운다.
// 카드 담당 칸에 없는 살아 있는 역할도 싣는다: 인계 직후의 후임은 첫 보고 전까지 어느 카드에도 없어, 빼면 세션이 사라진 것으로 읽힌다.
// 이 데이터가 10배면? 카드 수 + 살아 있는 세션 수만큼 한 번 훑는다(원장과 무관).
export function liveSessionTree(cards,liveSessions) {
  if(liveSessions==null)return [];
  const live=[...liveSessions].filter(s=>typeof s==='string'&&s.startsWith('kadan-')).map(s=>s.slice(6));
  return [{roles:[...new Set([...cards.map(c=>c.role),...live].filter(Boolean))].map(role=>({
    role,life:{state:liveSessions.has(`kadan-${role}`)?'alive':'absent',pidState:'match'},
  }))}];
}

// 같은 카드·역할의 재발령은 sentAt(마지막 발령)을 덮지만, 첫 발령 시각은 처음 본 발령에서만 정해 다시 덮지 않는다(2026-11-20).
// 첫 발령에 유효한 시각이 없으면 null로 남는다 — 뒤 재발령의 시각으로 메우면 먼저·나중 순서를 지어내게 된다.
const firstSentAtOf=(old,e)=>old&&Object.hasOwn(old,'firstSentAt')?old.firstSentAt:Date.parse(e.t)?e.t:null;

// 완료(doneAt) 뒤에 상태·담당을 바꿨는가. 저장은 언제나 지금 담당을 함께 적으므로, 인계받은 후임이 끝낸 카드는 완료 뒤 첫 메모가
// 담당이 바뀐 줄이 된다. 그 줄이 완료 전에 확정된 이 실행의 인계(inheritedAt)를 뒤늦게 적은 것이면 그 줄이 없었을 때로 읽는다
// (card-turn.mjs turnBoundary와 같은 원리). 인계 시각을 모르거나 그 밖의 재배정이면 바뀐 것이다.
function changedAfterDone(facts,run,doneAt) {
  const change=facts.roleChange,owned=Date.parse(run.inheritedAt);
  const inherited=change&&change.role===run.role&&owned<=doneAt
    &&owned>=Date.parse(change.after)&&owned<=Date.parse(change.at);
  const changedAt=inherited?change.before:facts.changedAt;
  return changedAt!==null&&changedAt>doneAt;
}
// 착수한 실행에 온 보충 글이면 그 앞의 명시 발령 시각(explicit)을 이어 싣는다. 순서 판단(execution-moved-on.mjs)만 쓴다.
// sentAt은 지금처럼 마지막 전달 시각이다. 표시가 없는 발령(명시 재발령)과 끝난 실행에 온 발령은 새 기준이라 싣지 않는다.
const supplementOf=(old,e)=>e.startReportAt===undefined?{}:{startReportAt:e.startReportAt,...(old?.state==='unconfirmed'
  ?{explicit:old.explicit??{sentAt:old.sentAt,...(Object.hasOwn(old,'ownedAt')?{ownedAt:old.ownedAt}:{})}}:{})};

// 카드 한 장과 그 카드에 대한 여러 역할의 실행을 분리한다.
// generationsOf: 역할 이름의 세대 판정({isPreviousAt})을 주는 함수. 넘어간 실행 표시가 필요할 때만 부른다. entries에 시작·종료 기록이
// 없는 곳(감시 손잡이로 카드 사건만 읽은 곳)은 따로 넘긴다.
// identityCards: 짧은 ID 충돌 판정에 쓰는 주소표 카드. 일부 카드(cards)만 읽어 넘겨도 전체 카드 목록을 주면 해석이 달라지지 않는다.
export function buildCardCenter({cards,entries,tree,runtimeKnown=true,now=Date.now(),identityCards=cards,generationsOf=null}) {
  const ledger=entries; // 세대 계산은 받은 배열마다 한 번만 하고 기억한다(아래 해석한 배열은 부를 때마다 새것이다)
  if(entries.some(e=>e?.broken))throw new Error('원장 손상: 카드 실행 상태 모름');
  const identity=taskIdentity(identityCards);
  entries=identity.project(entries);
  const roles=new Map(tree.flatMap(b=>b.roles).map(r=>[r.role,r]));
  const plans=new Map(),runs=new Map();
  // 마지막 인계 시각(inheritedAt). 후임에게 추가 발령해도 이어 간다. ownedAt은 이어 가지 않는다:
  // 그 칸은 "지금 담당에게 붙은 시각"이라 추가 발령을 옛 시각으로 읽으면 넘어간 실행으로 숨는다(execution-moved-on).
  const inheritedAtOf=(old,e)=>Object.hasOwn(e,'ownedAt')?e.ownedAt:old?.inheritedAt;
  for(const e of workEntries(entries,identity)) {
    if(!e?.taskId)continue;
    if(e.kind==='plan') {
      if(!plans.has(e.taskId))plans.set(e.taskId,new Set());
      plans.get(e.taskId).add(e.board);continue;
    }
    if(!['send','done'].includes(e.kind)||!e.role)continue;
    const key=`${e.role}\0${taskEventKey(e)}`;
    const old=runs.get(key),inheritedAt=inheritedAtOf(old,e);
    if(e.kind==='send')runs.set(key,{...(inheritedAt?{inheritedAt}:{}),role:e.role,taskId:e.taskId,by:e.by??'모름',sentAt:e.t,firstSentAt:firstSentAtOf(old,e),...(Object.hasOwn(e,'ownedAt')?{ownedAt:e.ownedAt,inheritedFrom:e.inheritedFrom}:{}),...supplementOf(old,e),at:e.t,state:'unconfirmed',board:e.board??null,executionKey:e.executionKey,rawTaskId:e.rawTaskId,taskConnection:e.taskConnection});
    else runs.set(key,{...old,role:e.role,taskId:e.taskId,at:e.t,state:e.result==='ok'?'done':'failed',result:e.result,doneBy:e.by??'모름',executionKey:e.executionKey,rawTaskId:e.rawTaskId,taskConnection:e.taskConnection});
  }
  // 역할별 지금(끈 역할은 마지막) 세대를 띄운 기록의 실행기·모델. 다시 친 start는 그 세대의 모델을 지키고,
  // 모델을 모르는 새 세대는 앞 세대의 모델을 보이지 않는다. 원장이 10배여도 이 목록을 한 번만 훑는다.
  // 카단은 판단에 쓰지 않고 화면 답변용으로만 옮긴다(2026-09-06 결정).
  const models={},generations=new Map();
  for(const e of entries) {
    if(['start','stop'].includes(e?.kind)&&e.role)generations.set(e.role,advanceStart(generations.get(e.role),e));
  }
  for(const [role,state] of generations) {
    const e=shownStart(state),model=startModel(e);
    // 과거 기록의 따옴표 섞인 실행기 이름(`codex'`)은 kadan status와 같은 읽기로 바로잡는다. 빈 칸은 빈 글자 그대로다.
    if(model)models[role]={harness:e.harness?startDisplay(e).harness:'',model,at:e.t||'',effort:effortOfCmd(e.cmd)};
  }
  const classify=run=>{
    const role=roles.get(run.role);
    const life=!runtimeKnown?'unknown':role?.life?.state==='alive'?(role.life.pidState==='match'?'alive':'changed'):'absent';
    return {...run,sessionState:life,state:run.state==='unconfirmed'&&life==='absent'?'orphaned':run.state};
  };
  // 카드마다 원장·실행 전체를 훑지 않도록 한 번만 추려 둔다. 순서는 원래(원장·runs 삽입 순서) 그대로다.
  const handovers=entries.filter(e=>e?.kind==='handover'&&e.phase==='transferred');
  const runsByKey=new Map(),errorsByKey=new Map();
  const push=(map,key,v)=>{if(!map.has(key))map.set(key,[]);map.get(key).push(v);};
  for(const r of runs.values()) {
    if(r.taskConnection?.state==='resolved')push(runsByKey,r.executionKey,r);
    else if(r.taskConnection?.state==='ambiguous')for(const k of new Set(r.taskConnection.candidates))push(errorsByKey,k,r);
  }
  const result=cards.map(source=>{
    const card={...source,role:effectiveCardRole(source,handovers,identity)};
    // 인계받은 실행에는 처음 담당(inheritedFrom)부터 지금 담당까지의 확정 인계(handovers)를 싣는다: 카드가 닫혀 담당이 후임으로
    // 저장된 뒤에도 인계와 재배정을 가른다(changedSinceReport). 인계받은 실행에서만 인계 목록을 한 번 훑는다.
    const own=(runsByKey.get(card.key)??[]).map(classify).map(run=>run.inheritedFrom===undefined?run
      :{...run,handovers:cardHandovers({key:card.key,role:run.inheritedFrom,at:run.sentAt},handovers,identity)});
    const connectionErrors=(errorsByKey.get(card.key)??[]).map(r=>({taskId:r.rawTaskId,reason:r.taskConnection.reason}));
    const possible=plans.get(identity.taskIdFor(card));
    const board=card.board||(possible?.size===1?[...possible][0]:null);
    const lastEdit=Date.parse(card.at)||0;
    // 표시 상태는 지금 담당의 실행으로 정한다. 옛 담당의 결과는 이력(runs)에만 남는다.
    const current=currentRuns(card,own);
    const lastRun=Math.max(0,...current.map(r=>Date.parse(r.at)||0));
    let state=card.status;
    // 완료/보류 결정은 과거 발송으로 지우지 않는다. 이후 새 발령은 다시 표시한다.
    if(current.length&&state!=='superseded'
      &&(!['done','hold','cancelled','superseded','archived'].includes(state)||lastRun>lastEdit)) {
      state=current.every(r=>r.state==='done')?'done'
        :['failed','orphaned'].find(s=>current.some(r=>r.state===s))??'unconfirmed';
    }
    const facts=card.watchHistorySummary??listFactsOf(card).center;
    const transition=facts.transition;
    if(transition&&Date.parse(transition.at)>lastRun&&['ready','draft'].includes(card.status))state=card.status;
    if(transition&&Date.parse(transition.at)>lastRun&&card.status==='assigned'
      &&current.every(r=>r.state==='done'))state='assigned';
    if(state==='unconfirmed'&&reportedActivity(card,own,{now,alive:true}))state=card.activity;
    const question=facts.question;
    const answer=facts.answer;
    return {...card,board,runs:own,displayState:state,ambiguous:connectionErrors.length>0,connectionErrors,pendingQuestion:!!question&&(!answer||question.revision>answer.revision)};
  });
  const moved=movedOnReasons(result,generationsOf??(()=>ownerGenerations(ledger)));
  for(const c of result)if(moved.has(c.key))c.movedOn=moved.get(c.key);
  const order=['running','waiting','unconfirmed','orphaned','failed','ready','assigned','draft','hold','done','cancelled','superseded','archived'];
  result.sort((a,b)=>order.indexOf(a.displayState)-order.indexOf(b.displayState)||(Date.parse(b.at)-Date.parse(a.at))||a.key.localeCompare(b.key));
  const unregistered=[...runs.values()].filter(r=>r.taskConnection?.state!=='resolved').map(r=>({...classify(r),connectionLabel:r.taskConnection?.state==='unregistered'?'중앙 카드 미등록':'기록 연결 실패',connectionReason:r.taskConnection?.reason,board:plans.get(r.taskId)?.size===1?[...plans.get(r.taskId)][0]:null}));
  const boards=new Map();
  const ensure=name=>{if(!boards.has(name))boards.set(name,{name,cards:[],runs:[],state:'done'});return boards.get(name);};
  for(const c of result)if(c.board)ensure(c.board).cards.push(c);
  for(const r of unregistered)if(r.board)ensure(r.board).runs.push(r);
  // 보류(archived)는 시작 전 카드라 판을 끝난 것으로 만들지 않는다. 완료·취소·대체만 끝이다(2026-10-05 [kyle]).
  for(const b of boards.values()) {
    const states=[...b.cards.map(c=>c.displayState),...b.runs.map(r=>r.state)];
    b.state=states.includes('running')?'running':states.includes('waiting')&&!states.some(s=>['unconfirmed','orphaned','failed'].includes(s))?'waiting':states.every(isEnded)?'done':states.some(s=>['unconfirmed','orphaned','failed'].includes(s))?'needs-check':states.every(s=>isEnded(s)||s==='hold')?'hold':'planned';
  }
  // 실행은 ok로 확정됐는데 카드가 열린 채 남은 것. 카드 완료는 감독 판단이라 목록만 보인다(2026-09-24).
  // 실행이 여럿이면 가장 최근에 발령한 실행만 본다. 완료 확정 뒤 감독이 상태·담당을 바꿨으면 다시 연 것으로 보고 뺀다.
  const doneButOpen=result.filter(c=>['assigned','ready'].includes(c.status)).flatMap(c=>{
    const last=[...c.runs].sort((a,b)=>(Date.parse(a.sentAt??a.at)||0)-(Date.parse(b.sentAt??b.at)||0)).at(-1);
    if(last?.state!=='done')return [];
    const doneAt=Date.parse(last.at)||0;
    if(changedAfterDone(c.watchHistorySummary??listFactsOf(c).center,last,doneAt))return [];
    return [{key:c.key,title:c.title,status:c.status,role:last.role,doneAt:last.at,doneBy:last.doneBy??'모름',revision:c.revision}];
  });
  const execution=result.filter(c=>c.workType!=='coordination');
  const executionSummary={cards:execution.length,remaining:execution.filter(c=>!isEnded(c.displayState)).length,running:execution.filter(c=>c.displayState==='running').length,coordinationCards:result.length-execution.length};
  return {rallies:buildRallies(result),executionSummary,cards:result,doneButOpen,boards:[...boards.values()],unregistered,roles:[...roles.values()],runtimeKnown,models,
    summary:{cards:result.length,running:result.filter(c=>c.displayState==='running').length,ready:result.filter(c=>c.displayState==='ready').length,
      attention:result.filter(c=>['unconfirmed','orphaned','failed'].includes(c.displayState)).length,
      openBoards:[...boards.values()].filter(b=>b.state!=='done').length}};
}
