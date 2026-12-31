import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {buildRallies,countedCards} from './rallies.mjs';
import {statusLabel} from './status-labels.mjs';
import {listFactsOf} from './card-list-facts.mjs';
import {changedSinceReport,roleReassignedSinceReport} from './handover-state.mjs';

const outcomes={implemented:'구현 결과 등록',pass:'통과',changes:'수정 필요',exception:'검수 중단',ok:'실행 완료',failed:'실행 실패'};
const ended=new Set(['cancelled','superseded']);
const date=value=>Date.parse(value)||0;
const lastSend=card=>Math.max(0,...(card.runs||[]).map(r=>date(r.sentAt)));

// 결과 판정과 실행 종료는 별개다. 새 발령 뒤에는 이전 결과를 현재 검수로 세지 않는다.
// 등록 뒤 담당만 달라졌으면, 이 실행의 확정 인계로 등록한 담당에서 지금 담당까지 이어질 때만 그 결과를 유지한다(12-25 F17).
// 예외: 인계 없이 담당만 바뀐 changes는 유지하고 reassigned로 알린다(머지 판정이 그 changes를 따로 세는 데 쓴다).
// reassigned는 취소·대체로 닫은 카드에도 남긴다: 닫힌 유일한 구현·수정 카드도 "재검수 필요"를 판단하는 데 쓴다.
export function stage(card){
 const result=card.result,latestSend=lastSend(card);
 const facts=listFactsOf(card);
 const since={registered:facts.registered,stored:card,role:card.role,runs:card.runs,reportedAt:result?.at};
 const changed=changedSinceReport(since);
 const reopened=facts.reopenMax!==null&&facts.reopenMax>date(result?.at);
 const stale=!!result&&(!date(result.at)||latestSend>date(result.at)||changed||reopened);
 const current=!!result&&!stale&&!ended.has(card.displayState);
 return {key:card.key,title:card.title,role:card.role,step:card.rallyStep,
  state:card.displayState,stateLabel:card.displayState?statusLabel(card.displayState):'상태 모름',
  recordedOutcome:result?.outcome||null,
  outcome:current?result.outcome:null,outcomeLabel:current?(outcomes[result.outcome]||'판정 모름'):result?'이전 판정 · '+(outcomes[result.outcome]||'모름'):'결과 미등록',
  resultAt:result?.at||null,resultBy:result?.by||null,hasResult:!!result,stale,
  reassigned:!!result&&!stale&&roleReassignedSinceReport(since)};
}

// 카드가 언제의 것인가: 결과 등록·발령 가운데 늦은 시각. 둘 다 없으면 처음 기록 시각이다. card.at은 메모만 달아도 올라가므로 쓰지 않는다.
// 대시보드 카드는 이력 없이 사실만 들어(card-list-facts.mjs) 거기 남긴 처음 기록 시각(firstAt)을 쓴다.
function cardTime(card){
 const time=Math.max(date(card.result?.at),lastSend(card));
 if(time)return time;
 const facts=listFactsOf(card);
 return date(card.history?.[0]?.at??facts.firstAt??facts.firstAssigned?.at??facts.boundary?.at);
}
// 검수자마다 가장 나중 카드 1장. 시각이 같으면 키가 뒤인 것이라 카드 배열 순서와 무관하다.
// 담당이 비었거나 인계 없이 담당만 바뀐 changes는 누구 판정인지 몰라 합치지 않고 카드마다 센다(merge-check.mjs와 같은 이유).
function latestReviews(reviews,cardOf){
 const latest=new Map();
 for(const s of reviews){
  const role=typeof s.role==='string'?s.role.trim():'';
  const reviewer=!role||(s.outcome==='changes'&&s.reassigned)?`card:${s.key}`:`role:${role}`;
  const item={s,time:cardTime(cardOf.get(s.key))},old=latest.get(reviewer);
  if(!old||item.time>old.time||(item.time===old.time&&s.key>old.s.key))latest.set(reviewer,item);
 }
 return [...latest.values()].map(item=>item.s);
}
// 최신 라운드의 단계. 여러 검수자·여러 작업 카드는 정상이고, 앞의 조건이 이긴다:
// 수정 필요 > 검수 중단 > 전원 통과(구현이 바뀌었거나 덜 끝났으면 통과가 아님) > 검수 진행.
function roundStage({number,work,review},cardOf){
 const reviewers=latestReviews(review,cardOf);
 const working=list=>number>1||list.some(c=>c.step==='fix')?'수정 진행 중':'구현 진행 중';
 if(reviewers.some(r=>r.outcome==='changes'))return ['changes','수정 필요'];
 // 등록한 pass는 실행이 failed로 끝나도 pass다.
 if(reviewers.some(r=>r.outcome==='exception'||(r.state==='failed'&&r.outcome!=='pass')))return ['exception','검수 중단'];
 const unreported=work.filter(c=>!c.outcome),waiting=reviewers.filter(r=>r.outcome!=='pass');
 if(reviewers.length&&!waiting.length){
  const changed=c=>c.stale||c.reassigned||reviewers.some(r=>date(c.resultAt)>date(r.resultAt));
  if(work.some(changed))return ['pending','구현 변경 뒤 재검수 필요'];
  // 결과 등록 없이 완료했거나 취소·대체·보류로 닫은 작업 카드는 통과를 막지 않는다.
  const open=unreported.filter(c=>c.state!=='done'&&c.state!=='archived'&&!ended.has(c.state));
  return open.length?['pending',working(open)]:['pass','최종 검수 통과'];
 }
 if(waiting.some(r=>r.state==='running'))return ['pending','검수 중'];
 if(waiting.length&&waiting.every(r=>r.outcome==='ok'||r.state==='done'))return ['pending','검수 판정 미기록'];
 // 뒤의 구현 결과가 아직 없으면 검수 대기가 아니라 진행 중이다.
 return ['pending',unreported.length?working(unreported):'검수 대기'];
}

export function buildReviewFlows(cards=[]){
 return buildRallies(cards).map(group=>{
  const rounds=group.rounds.map(number=>{
   const own=group.cards.filter(c=>Number(c.rallyRound)===number);
   return {number,work:own.filter(c=>['implementation','fix'].includes(c.rallyStep)).map(stage),review:own.filter(c=>c.rallyStep==='review').map(stage)};
  });
  // 표(rounds)와 횟수는 닫은 옛 카드까지 그대로 두고, 연결 경고와 최신 판정만 셀 카드로 본다.
  const count=stages=>countedCards(stages,s=>s.state);
  const counted=rounds.map(r=>({number:r.number,work:count(r.work),review:count(r.review)}));
  const warnings=[];
  if(new Set(group.cards.map(c=>c.rallyTitle)).size>1)warnings.push('같은 묶음의 제목이 서로 다릅니다.');
  if(rounds.some((r,i)=>r.number!==i+1))warnings.push('중간 라운드 연결이 빠져 있습니다.');
  for(const round of counted){
   if(!round.work.length)warnings.push(`${round.number}라운드의 구현·수정 카드가 연결되지 않았습니다.`);
   if(!round.review.length&&round.number<group.round)warnings.push(`${round.number}라운드의 검수 카드가 연결되지 않았습니다.`);
  }
  const reviews=rounds.flatMap(r=>r.review),work=rounds.flatMap(r=>r.work);
  const reviewCount=reviews.filter(c=>['pass','changes'].includes(c.recordedOutcome)).length;
  const fixCount=rounds.flatMap(r=>r.work.filter(c=>(c.step==='fix'||r.number>1)&&c.recordedOutcome==='implemented')).length;
  const latest=counted.at(-1);
  let [verdict,label]=latest?roundStage(latest,new Map(group.cards.map(c=>[c.key,c]))):['unconfirmed','검수 연결 전'];
  if(warnings.length){verdict='unconfirmed';label='연결 확인 필요';}
  const summary=`검수 ${reviewCount}회 · 수정 ${fixCount}회 · ${label}`;
  return {id:group.key,title:group.title||group.id,cardKeys:group.cards.map(c=>c.key),reviewCount,fixCount,verdict,label,summary,rounds,warnings,
   pendingResults:[...work,...reviews].filter(c=>c.hasResult&&c.stale).length};
 });
}

// 경로는 요청값을 받지 않는다. 등록 당시 지문과 일치하는 결과만 원문으로 보여준다.
export function readReviewResult(card){
 const result=card.result;
 if(!result)return {error:'등록된 결과가 없습니다.'};
 try{
  const stat=fs.lstatSync(result.path);
  if(!stat.isFile()||stat.size>1024*1024)return {error:'결과 파일을 표시할 수 없습니다 (일반 파일·1MB 이하만 지원).'};
  const bytes=fs.readFileSync(result.path);
  if(bytes.length!==result.bytes||createHash('sha256').update(bytes).digest('hex')!==result.sha256)return {error:'등록 뒤 결과 파일이 바뀌었습니다. 현재 파일을 당시 검수 근거로 표시하지 않습니다.'};
  return {body:bytes.toString('utf8'),outcome:result.outcome,outcomeLabel:outcomes[result.outcome]||'판정 모름',at:result.at,by:result.by};
 }catch{return {error:'등록된 결과 파일을 읽을 수 없습니다.'};}
}
