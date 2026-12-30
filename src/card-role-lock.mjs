// Why: 발령됐거나 결과가 있는 검수 카드의 담당만 바꾸면 그 카드가 막고 있던 머지나 정식 기각이 열렸다(KDN-TODO-1145).
// 읽는 곳을 하나씩 막지 않고 담당을 쓰는 한 곳(CardStore.update)에서 거절한다. 담당은 새 발령이나 확정 인계(kadan swap)로만 바뀐다.
// 이 데이터가 10배면? 담당이 실제로 바뀌는 요청에서만 부른다. 원장은 update가 이미 읽은 것을 받고, 더 읽는 것은 업무의 현재값 한 번과
// 맡긴 카드의 저장된 순서를 가릴 작업 영역 한 번이다.
import {taskIdentity} from './task-identity.mjs';
import {ledgerStreams,taskSend} from './ledger-domains.mjs';
import {shellQuote} from './mail-instructions.mjs';
import {isRoleName} from './role-name.mjs';
import {transaction} from './storage.mjs';
import {WorkStore} from './work-store.mjs';

// 실제 발령(보낸 지시) 또는 완료 기록. 일반 우편·판 계획·전송 실패·우편함 전송은 발령이 아니다.
export const issueRecord=e=>taskSend(e)||e.kind==='done'&&e.taskId!=null&&Boolean(e.role);
// 빈 글자와 null은 둘 다 담당 없음이다. 비교에만 쓰고 저장하는 값은 바꾸지 않는다.
const named=role=>typeof role==='string'&&role.trim()?role:null;
export const sameRole=(a,b)=>named(a)===named(b);
const isReview=row=>row?.rallyStep==='review';
// 대체(--supersedes)로 함께 닫을 수 없는 상태(card-command.mjs create와 같은 목록).
const ENDED=['done','cancelled','superseded','archived'];

// 원장에서 본 이 카드의 발령: 있었는지와 발령이 없었다고 말할 수 없는 이유(깨진 줄·짧은 ID 겹침).
function issuesOf(card,entries,identity){
  let found=false,doubt=null;
  for(const e of entries){
    if(e?.broken){doubt='원장 손상: 발령 확인 불가';continue;}
    if(!e||!issueRecord(e))continue;
    const target=identity.resolve(e.taskId,e.executionKey);
    if(target.key===card.key)found=true;
    else if(target.state==='ambiguous'&&target.candidates.includes(card.key)){
      doubt??=`발령 확인 불가: 짧은 카드 ID(${e.taskId})가 여러 저장소에 있어 발령 기록을 가릴 수 없다`;
    }
  }
  return {found,doubt};
}
// 이 카드의 이력 줄과 발령·완료 줄을 저장된 순서(rowid)와 함께 읽는다. 담당이 실제로 바뀌는 맡긴 카드에서만 부른다.
// 작업 영역의 dispatch는 보낸 지시(send)와 한 번에 저장되는 짝이라 발령을 여기서 본다.
function storedOrder(home,card,identity){
  return transaction(home,db=>{
    const history=db.prepare('SELECT rowid,source,payload FROM events WHERE stream=? ORDER BY seq')
      .all(`cards/${card.key}/events.jsonl`).map(row=>({...row,...JSON.parse(row.payload)}));
    const issues=db.prepare(`SELECT rowid,source,stream,payload FROM events WHERE stream IN (?,'ledger.jsonl')
      AND json_extract(payload,'$.kind') IN ('send','dispatch','done') AND instr(payload,?)>0`)
      .all(ledgerStreams.tasks,card.key.split('/')[1]).map(({payload,...row})=>({...row,entry:JSON.parse(payload)}))
      .filter(({entry:e})=>(e.kind==='dispatch'||issueRecord(e))
        &&identity.resolve(e.taskId,e.executionKey).key===card.key);
    return {history,issues};
  },{readOnly:true});
}
// 맡긴 때(발령 또는 결과 등록)의 단계와 그 뒤 이력에 검수가 있었는가. 단계를 먼저 바꾸고 담당을 바꾸는 두 걸음도 같은 검수다.
// 발령 때의 단계는 발령 바로 앞에 저장된 줄에 있다. 시계는 거꾸로 가거나 같은 값일 수 있어 저장된 순서로 가린다.
function reviewSinceIssue({history,issues}){
  const reported=history.findIndex(row=>row.result),starts=reported<0?[]:[reported];
  const times=history.map(row=>Date.parse(row.at)),steady=times.every((t,i)=>i?t>=times[i-1]:Number.isFinite(t));
  for(const {rowid,source,stream,entry} of issues){
    // 직접 저장한(출처 없는) 카드 줄이 발령 줄보다 뒤에 있으면 발령 뒤의 일이다. 나머지가 발령 앞에 있을 수 있는 줄이다.
    const before=history.filter(row=>row.source!==null||row.rowid<rowid);
    // 옛 원장이나 옮겨 온 줄은 저장된 순서가 실제 순서가 아니라 시각으로 가린다. 시각도 믿을 수 없으면 처음부터 본다.
    if(source===null&&stream!=='ledger.jsonl')starts.push(before.length-1);
    else starts.push(steady?before.findLastIndex(row=>Date.parse(row.at)<Date.parse(entry.t)):0);
  }
  // 발령은 있는데 저장된 줄을 찾지 못하면 처음부터 본다.
  return history.slice(starts.length?Math.max(0,Math.min(...starts)):0).some(isReview);
}

// 담당을 바꾸려는 카드의 사실. 발령도 결과도 의심도 없으면 null이고 업무는 읽지 않는다.
export function roleLockFacts(home,card,entries,cards){
  const identity=taskIdentity(cards),{found,doubt}=issuesOf(card,entries,identity),issued=Boolean(card.result)||found;
  if(!issued&&!doubt)return null;
  let work=null,workError=null;
  try{
    [work=null]=new WorkStore(home).listMatching(w=>w.executions.some(x=>x.key===card.key));
  }catch(error){workError=error.message;}
  const link=work?.executions.find(x=>x.key===card.key)??null;
  const review=link?.phase==='review'||['pass','changes'].includes(card.result?.outcome)
    ||issued&&reviewSinceIssue(storedOrder(home,card,identity));
  return {issued,doubt,work,link,workError,review,wasReview:card.history.some(isReview)};
}

// 다음에 칠 명령. 아는 값은 채우고, 모르는 값만 <>로 남긴다.
function reissue({work,link},card){
  if(!work){
    const old=ENDED.includes(card.status)?'':` --supersedes ${card.key}`;
    return `새 카드로 맡겨라: kadan card create ${card.repo}/<새ID> --repo-path ${shellQuote(card.repoPath)}`
      +` --source <파일>${old}`;
  }
  // 끝난 업무에는 새 실행을 만들 수 없고, 판이 없거나 판 이름이 틀린 업무에서는 배정할 수 없다. 앞 명령마다 revision이 하나 오른다.
  let revision=work.revision,first='';
  if(['done','cancelled'].includes(work.status))
    first+=`kadan work reopen ${work.key} --revision ${revision++} --note <이유> 다음에 `;
  if(!isRoleName(work.board))
    first+=`kadan work update ${work.key} --revision ${revision++} --board <판> --note <이유> 다음에 `;
  return `다른 검수자에게 맡기려면 새로 발령하고 이 카드는 대체로 닫아라: ${first}kadan work execute ${work.key}`
    +` --revision ${revision} --phase review --round ${link.round} --title <제목> --body-file <파일>`
    +' --assign <새 검수자> --dispatch <지시> --note <이유>';
}
// 담당 변경을 거절하는 이유(허용이면 null). card는 담당에 확정 인계를 얹은 지금 카드, next는 저장하려는 카드다.
export function roleLockRefusal(facts,card,next){
  if(!facts)return null;
  const {issued,doubt,review,wasReview,workError}=facts,reviewing=review||isReview(card)||isReview(next);
  // 확인하지 못한 것을 "이미 맡겼다"고 말하지 않는다. 업무를 못 읽으면 검수인지도, 안내할 명령도 정할 수 없다.
  if(workError)return `업무 연결 확인 불가: ${workError}`;
  // 보이는 이력으로는 검수가 아니어도, 가려진 발령이 검수였던 때의 것일 수 있으면 확인하지 못한 것이다.
  if(!reviewing)return wasReview?doubt:null;
  if(!issued)return doubt;
  if(next.status==='ready'){
    return `이미 맡겼거나 결과가 있는 검수라 설계완료로 되돌릴 수 없다 (${card.key}). `
      +'잠시 멈추려면 --status hold, 그만두려면 --status cancelled';
  }
  const holder=named(card.role);
  return `이미 맡겼거나 결과가 있는 검수라 담당을 바꿀 수 없다 (${card.key}, 담당 ${holder??'없음'}). ${reissue(facts,card)}`
    +(holder?` 담당 세션을 넘기려면 kadan swap ${holder} --to <후임> --at-boundary --hierarchy <관계표> --context <문서>`:'');
}
