// Why: 발령됐거나 결과가 있는 검수 카드의 담당만 바꾸면 그 카드가 막고 있던 머지나 정식 기각이 열렸다(KDN-TODO-1145).
// 읽는 곳을 하나씩 막지 않고 담당을 쓰는 한 곳(CardStore.update)에서 거절한다. 담당은 새 발령이나 확정 인계(kadan swap)로만 바뀐다.
// 이 데이터가 10배면? 담당이 실제로 바뀌는 요청에서만 부른다. 원장은 update가 이미 읽은 것을 받고, 더 읽는 것은 업무의 현재값 한 번이다.
import {taskIdentity} from './task-identity.mjs';
import {taskSend} from './ledger-domains.mjs';
import {shellQuote} from './mail-instructions.mjs';
import {WorkStore} from './work-store.mjs';

// 실제 발령(보낸 지시) 또는 완료 기록. 일반 우편·판 계획·전송 실패·우편함 전송은 발령이 아니다.
export const issueRecord=e=>taskSend(e)||e.kind==='done'&&e.taskId!=null&&Boolean(e.role);
// 빈 글자와 null은 둘 다 담당 없음이다. 비교에만 쓰고 저장하는 값은 바꾸지 않는다.
const named=role=>typeof role==='string'&&role.trim()?role:null;
export const sameRole=(a,b)=>named(a)===named(b);
const isReview=row=>row?.rallyStep==='review';
// 대체(--supersedes)로 함께 닫을 수 없는 상태(card-command.mjs create와 같은 목록).
const ENDED=['done','cancelled','superseded','archived'];

// 원장에서 본 이 카드의 발령: 첫 발령 시각과, 발령이 없었다고 말할 수 없는 이유(깨진 줄·짧은 ID 겹침).
function issuesOf(card,entries,cards){
  const identity=taskIdentity(cards),times=[];
  let doubt=null;
  for(const e of entries){
    if(e?.broken){doubt='원장 손상: 발령 확인 불가';continue;}
    if(!e||!issueRecord(e))continue;
    const found=identity.resolve(e.taskId,e.executionKey);
    if(found.key===card.key)times.push(Date.parse(e.t));
    else if(found.state==='ambiguous'&&found.candidates.includes(card.key)){
      doubt??=`발령 확인 불가: 짧은 카드 ID(${e.taskId})가 여러 저장소에 있어 발령 기록을 가릴 수 없다`;
    }
  }
  return {times,doubt};
}
// 맡긴 때(첫 발령 또는 결과 등록)의 단계와 그 뒤 이력에 검수가 있었는가. 단계를 먼저 바꾸고 담당을 바꾸는 두 걸음도 같은 검수다.
// 발령 때의 단계는 발령보다 먼저 적힌 줄에 있으므로 그 줄부터 본다. 발령 시각을 모르면 처음부터 본다.
function reviewSinceIssue(history,times){
  const reported=history.findIndex(row=>row.result),starts=reported<0?[]:[reported];
  for(const t of times)starts.push(Number.isFinite(t)?history.findLastIndex(row=>Date.parse(row.at)<t):0);
  return starts.length>0&&history.slice(Math.max(0,Math.min(...starts))).some(isReview);
}

// 담당을 바꾸려는 카드의 사실. 발령도 결과도 의심도 없으면 null이고 업무는 읽지 않는다.
export function roleLockFacts(home,card,entries,cards){
  const {times,doubt}=issuesOf(card,entries,cards),issued=Boolean(card.result)||times.length>0;
  if(!issued&&!doubt)return null;
  let work=null,workError=null;
  try{
    [work=null]=new WorkStore(home).listMatching(w=>w.executions.some(x=>x.key===card.key));
  }catch(error){workError=error.message;}
  const link=work?.executions.find(x=>x.key===card.key)??null;
  const review=link?.phase==='review'||['pass','changes'].includes(card.result?.outcome)
    ||reviewSinceIssue(card.history,times);
  return {issued,doubt,work,link,workError,review,wasReview:card.history.some(isReview)};
}

// 다음에 칠 명령. 아는 값은 채우고, 모르는 값만 <>로 남긴다.
function reissue({work,link},card){
  if(!work){
    const old=ENDED.includes(card.status)?'':` --supersedes ${card.key}`;
    return `새 카드로 맡겨라: kadan card create ${card.repo}/<새ID> --repo-path ${shellQuote(card.repoPath)}`
      +` --source <파일>${old}`;
  }
  // 끝난 업무에는 새 실행을 만들 수 없다. 다시 열면 업무 revision이 하나 오른다.
  const closed=['done','cancelled'].includes(work.status);
  const reopen=closed?`kadan work reopen ${work.key} --revision ${work.revision} --note <이유> 다음에 `:'';
  return `다른 검수자에게 맡기려면 새로 발령하고 이 카드는 대체로 닫아라: ${reopen}kadan work execute ${work.key}`
    +` --revision ${work.revision+(closed?1:0)} --phase review --round ${link.round} --title <제목> --body-file <파일>`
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
