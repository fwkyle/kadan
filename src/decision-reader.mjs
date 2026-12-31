// 결정 기록(decisions/events.jsonl)의 줄을 읽어 결정마다 마지막 상태를 고르는 판독기. 쓰기는 decisions.mjs가 한다.
// 따로 둔 이유: decisions.mjs는 카드·업무 모듈을 거쳐 human-brief.mjs를 부른다. 카드 설명 쪽이 decisions.mjs를
// 다시 부르면 순환 참조로 CLI가 시작하지 못한다. 여기에는 저장소·대시보드 기억·이름 규칙 말고는 부르지 않는다.
import {readStream} from './storage.mjs';
import {isSupervisorActor} from './actors.mjs';
import {dashboardDecisionRows} from './dashboard-decisions.mjs';
import {isRoleName} from './role-name.mjs';

// 요청자 검사: 슈퍼감독 이름이거나, 요청 때 프로필 super로 인정받아 requestedProfile이 남은 행만 맞다. 그 밖은 손상이다.
// requestedProfile·cancelledProfile은 값이 'super'이고 짝이 되는 이름(requestedBy·cancelledBy)이 비지 않은 문자열일 때만 맞다.
const namedBy=v=>typeof v==='string'&&v.length>0;
const badStamp=(stamp,by)=>stamp!==undefined&&(stamp!=='super'||!namedBy(by));
const badRequester=e=>badStamp(e.requestedProfile,e.requestedBy)||badStamp(e.cancelledProfile,e.cancelledBy)
  ||!(isSupervisorActor(e.requestedBy)||e.requestedProfile==='super');
// 선택 칸: 없어도 되지만, 있으면 names의 칸이 모두 문자열인 객체여야 한다.
const badNote=(v,names)=>v!==undefined&&(!v||!names.every(name=>typeof v[name]==='string'));
const badAnswer=e=>(e.status==='answered'&&typeof e.answer?.text!=='string')
  ||(e.answer?.source!==undefined&&e.answer.source!=='discord')
  ||(e.answer?.messageId!==undefined&&typeof e.answer.messageId!=='string');
const badTarget=e=>(e.chat!==undefined&&e.chat!==true)
  ||(e.chat===true?(e.card!==null||typeof e.work!=='string'):typeof e.card!=='string')
  ||(e.work!==undefined&&typeof e.work!=='string');
const badShape=e=>!Array.isArray(e.options)||e.options.length<2||!e.options.every(x=>typeof x==='string')
  ||typeof e.question!=='string'||typeof e.reason!=='string'||badTarget(e)
  ||(e.reversible!==undefined&&(typeof e.reversible!=='string'||!e.reversible.trim()))
  ||badNote(e.notProhibited,['by','at'])||badNote(e.proceeded,['by','at','recommendation','reversible'])
  ||badAnswer(e)||!e.id||e.to!=='@user'||!['open','answered','cancelled'].includes(e.status);
// 줄 하나를 읽지 못하는 이유. 맞으면 null이다. 화면·경보에 그대로 나가므로 고정 낱말만 쓴다(결정 본문을 싣지 않는다).
function rowProblem(e,old){
 if(!e||typeof e!=='object')return '줄 형식 아님';
 if(badRequester(e))return '모르는 요청자 꼴';
 if(badShape(e))return '모르는 칸 꼴';
 return e.revision===(old?.revision??0)+1?null:'순번 어긋남';
}
// 저장된 줄에서 결정마다 마지막 상태를 고른다. 못 읽는 줄이 있는 결정은 통째로 뺀다: 앞 상태를 돌려주면 답한 결정이
// 열린 것처럼 보이고, 뒷줄만 살리면 무엇이 빠졌는지 모른다. 뺀 줄은 skipped에 짧은 정보로만 남긴다.
function readRows(rows){
 const latest=new Map(),bad=new Set(),skipped=[];
 rows.forEach((e,index)=>{
  const id=e?.id,reason=bad.has(id)?'앞 줄을 못 읽은 결정':rowProblem(e,latest.get(id));
  if(reason===null){latest.set(id,e);return;}
  if(id){bad.add(id);latest.delete(id);}
  // 128은 단건 조회가 받는 ID 길이(today-details.mjs DECISION_ID)와 같아야 건너뛴 결정을 알아본다.
  skipped.push(Object.freeze({index,id:typeof id==='string'?id.slice(0,128):null,
   revision:Number.isInteger(e?.revision)?e.revision:null,reason}));
 });
 return {decisions:[...latest.values()],skipped};
}
// 건너뛴 줄이 있을 때 화면에 보일 한 줄. 없으면 null.
export function decisionSkipWarning(skipped){
 if(!skipped?.length)return null;
 const why=[...new Set(skipped.map(s=>s.reason))].join('·');
 return `결정 기록 ${skipped.length}줄을 읽지 못해 건너뜀(${why}) — 나머지 결정만 보입니다`;
}
// 못 읽은 결정이 누구의 것이고 어느 업무·카드에 걸렸는지(KDN-TODO-726). 결정 하나(같은 ID)마다 한 묶음이고, ID를 모르는 줄은 줄마다 한 묶음이다.
// 깨진 줄에서 안 읽히는 칸은 같은 결정의 다른 줄에서 찾는다. 끝내 못 찾으면 roles·links가 null(모름)이고, 부르는 쪽은 "없음"으로 보지 않는다.
// lines는 사람이 세는 줄 번호(1부터)다. 화면에 나가므로 결정 본문은 싣지 않는다.
// 데이터가 10배면? 못 읽은 줄이 없으면 아무것도 하지 않는다. 있으면 이미 읽은 줄을 한 번 더 훑는다.
function decisionGaps(rows,skipped){
 if(!skipped.length)return [];
 const groups=new Map();
 for(const item of skipped){
  const id=rows[item.index]?.id,key=id?JSON.stringify(id):`#${item.index}`;
  if(!groups.has(key))groups.set(key,{skipped:[],rows:id?[]:[rows[item.index]]});
  groups.get(key).skipped.push(item);
 }
 for(const row of rows)if(row?.id)groups.get(JSON.stringify(row.id))?.rows.push(row);
 return [...groups.values()].map(group=>{
  const roles=new Set(group.rows.map(row=>row?.requestedBy).filter(isRoleName)),links={works:new Set(),cards:new Set()};
  let linked=false;
  for(const row of group.rows){
   if(namedBy(row?.work)){links.works.add(row.work);linked=true;}
   if(namedBy(row?.card)){links.cards.add(row.card);linked=true;}
   if(row?.chat===true&&row.card===null&&row.work==='')linked=true; // 업무·카드 없이 물은 채팅 결정
  }
  return {lines:group.skipped.map(item=>item.index+1),skipped:group.skipped,roles:roles.size?roles:null,links:linked?links:null};
 });
}
// 한 역할이 물었을 수 있는 못 읽은 결정: {lines, unknown} 또는 null. unknown은 누구 것인지 모르는 줄이 있다는 뜻이다.
export function decisionGapFor(gaps,role){
 const mine=gaps.filter(gap=>!gap.roles||gap.roles.has(role));
 return mine.length?{lines:mine.flatMap(gap=>gap.lines).sort((a,b)=>a-b),unknown:mine.some(gap=>!gap.roles)}:null;
}
export const decisionGapText=({lines,unknown})=>`결정 기록 ${lines.join('·')}번째 줄을 읽지 못함${unknown?' — 어느 역할의 결정인지 모름':''}`;
// 업무에 걸렸을 수 있는 못 읽은 줄의 안내 한 줄(decisionSkipWarning과 같은 문구). 없으면 null.
export function workGapWarning(gaps,work){
 return decisionSkipWarning(gaps.filter(({links})=>!links||links.works.has(work.key)||work.executions.some(c=>links.cards.has(c.key)))
  .flatMap(gap=>gap.skipped));
}
// 대시보드 읽기 전용 목록({dashboard:true}). 결정 기록이 바뀌지 않았으면 DB를 다시 읽지 않고 직전 결과(같은 배열, 얼려 있음)를 돌려준다.
const dashboardLists=new WeakMap();
function dashboardDecisionList(rows){
 let read=dashboardLists.get(rows);
 if(!read){
  read=readRows(rows);
  Object.freeze(read.decisions);Object.freeze(read.skipped);
  dashboardLists.set(rows,Object.freeze(read));
 }
 return read;
}
// 못 읽는 줄이 있는 결정만 빼고 {decisions, skipped}로 돌려준다(DecisionStore.readList의 본체).
// gaps:true면 못 읽은 결정의 임자(decisionGaps)를 같은 줄에서 함께 구해 {decisions, skipped, gaps}로 준다.
export function readDecisionList(home,{dashboard=false,gaps=false}={}){
 const rows=dashboard?dashboardDecisionRows(home):readStream(home,'decisions/events.jsonl',{optional:true});
 const read=dashboard?dashboardDecisionList(rows):readRows(rows);
 return gaps?{...read,gaps:decisionGaps(rows,read.skipped)}:read;
}
