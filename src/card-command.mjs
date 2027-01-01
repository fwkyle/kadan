import fs from 'node:fs';
import {BriefStore} from './human-brief.mjs';
import { CardStore } from './card-store.mjs';
import { checkHoldStopped } from './hold-check.mjs';
import { normalizeSha } from './review-sha.mjs';
import { formatReport, loadChecks, runCardChecks } from './completion-checks.mjs';
import { effectiveCardRole } from './handover-state.mjs';
import { readRecoveryLedger } from './ledger.mjs';
import { ledgerStreams, taskSend, validateDomainEvent } from './ledger-domains.mjs';
import { buildCardCenter } from './card-center.mjs';
import { storageSnapshot, SYSTEM_ROWS } from './storage.mjs';
import { taskIdentity } from './task-identity.mjs';

// 문구는 2026-12-29에 정한 글자 그대로다.
const CHANGES_WITHOUT_SHA="경고: 커밋 SHA 없이 changes를 등록했다 — 이 업무의 PR 머지 판정이 '검수 SHA 없음'으로 막힐 수 있다. "
  +'이 등록에는 SHA를 덧붙일 수 없다: 같은 검수자가 새 검수 실행에서 --sha <40자리 커밋>을 붙인 pass를 등록해야 풀린다\n';
// exception은 구현 실행도 쓰는 판정이라, 검수가 아닌 카드에서도 참이 되게 "앞서 낸 pass가 있으면"으로 적는다.
const EXCEPTION_WITHOUT_SHA='경고: 커밋 SHA 없이 exception을 등록했다 — 같은 검수자가 앞서 낸 pass가 있으면 커밋과 상관없이 모두 세지 않아 '
  +'이 업무의 PR 머지 판정이 막힐 수 있다. 이 등록에는 SHA를 덧붙일 수 없다: 그 pass를 다시 세려면 '
  +'같은 검수자가 새 검수 실행에서 --sha <40자리 커밋>을 붙인 pass를 등록해야 한다\n';

// 카드의 지금 담당: 저장된 담당에 확정된 인계를 얹어 읽는다(카드 기록은 고치지 않는다).
// addresses: 주소표용 카드 목록({key,id})을 주는 함수. 확정된 인계가 하나도 없으면 부르지 않는다.
// 원장을 읽지 못해도 카드 조회는 막지 않는다. 저장된 담당을 보이고 그 사실을 알린다.
// 종류 색인으로 인계 줄만 읽는다. 원장이 10배여도 인계 줄 수에만 비례하고, 카드가 몇 장이든 한 번 읽는다.
function currentRoles(home,addresses) {
  let entries;
  try{entries=readRecoveryLedger(home,['handover']);}
  catch(error){process.stderr.write(`경고: 원장을 읽지 못해 인계를 반영하지 못했습니다. 저장된 담당을 보입니다 — ${error.message}\n`);return card=>card.role;}
  if(!entries.some(e=>e?.kind==='handover'&&e.phase==='transferred'))return card=>card.role;
  const identity=taskIdentity(addresses());
  return card=>effectiveCardRole(card,entries,identity);
}
// card list용: 발령·완료·인계 줄만 저장된 순서로 한 번에 읽는다. 발령(dispatch)과 완료(done)는 작업 영역에, 인계는 시스템 영역에 있고
// 과거 영역에는 셋이 섞여 있다. 인계는 앞선 발령의 담당을 옮기므로 두 영역을 저장 순번으로 합친다(시각으로 정렬하지 않는다).
// 원장이 10배면: 읽기는 카드 수와 상관없이 한 번이고, 작업 영역 줄 수와 과거·시스템 영역의 해당 종류 줄 수(종류 색인)에 비례한다.
// 감시·우편 줄은 읽지 않는다. 그래서 원장 전체의 손상(빠진 순번·연결)은 여기서 알리지 않는다.
// 다만 합치는 데 쓰는 순번이 없거나 겹치거나 거꾸로면 앞뒤를 알 수 없으므로 전체 조회처럼 던진다. 읽지 않은 줄 때문에 생긴 간격은 정상이다.
function inOrder(stream,rows) {
  let previous=0;
  for(const row of rows){
    validateDomainEvent(stream,row);
    if(row._ledgerOrder<=previous)throw new Error(`도메인 원장 순서 손상: ${stream}`);
    previous=row._ledgerOrder;
  }
  return rows;
}
function readRunEntries(home) {
  return storageSnapshot(home,db=>{
    if(!db)return [];
    const rows=(sql,...values)=>db.prepare(sql).all(...values).map(row=>JSON.parse(row.payload));
    const ofKind=`SELECT seq,payload FROM events WHERE ${SYSTEM_ROWS} AND stream=? AND json_extract(payload,'$.kind')=?`;
    const legacy=rows(`${ofKind} UNION ALL ${ofKind} UNION ALL ${ofKind} ORDER BY seq`,
      ...['send','done','handover'].flatMap(kind=>['ledger.jsonl',kind]));
    const {tasks,system}=ledgerStreams;
    const later=[...inOrder(tasks,rows('SELECT payload FROM events WHERE stream=? ORDER BY seq',tasks)),
      ...inOrder(system,rows(`${ofKind} ORDER BY seq`,system,'handover'))].sort((a,b)=>a._ledgerOrder-b._ledgerOrder);
    if(later.some((e,i)=>i>0&&e._ledgerOrder===later[i-1]._ledgerOrder))throw new Error('도메인 원장 순번 중복');
    return [...legacy.filter(e=>e.kind!=='send'||taskSend(e)),...later.map(e=>e.kind==='dispatch'?{...e,kind:'send'}:e)];
  });
}
const canBeDone=card=>['assigned','ready'].includes(card.status);
// 목록의 계산 칸. effectiveStatus는 저장된 상태와 같고, 마지막 실행이 ok로 확정됐는데 카드가 열린 채면 'done'이다.
// 판정은 대시보드 '실행 끝·카드 열림'(card-center doneButOpen)을 그대로 쓴다: 실패·재발령·다시 연 카드는 끝난 것이 아니다.
// 입력은 발령·완료·인계 줄뿐이다. 완료 뒤에 온 작업 ID 달린 우편함 우편을 대시보드는 새 실행으로 세지만 여기서는 세지 않는다.
// 원장을 읽지 못하면 목록은 막지 않는다. 담당은 저장된 값이고, 열린 카드의 완료 여부는 모름(null)이다.
function listState(home,cards,shown) {
  try{
    const entries=readRunEntries(home),identity=taskIdentity(cards);
    const {doneButOpen}=buildCardCenter({cards:shown.filter(canBeDone),identityCards:cards,
      entries,tree:[],runtimeKnown:false});
    const doneAt=new Map(doneButOpen.map(c=>[c.key,c.doneAt]));
    return card=>({role:effectiveCardRole(card,entries,identity),
      effectiveStatus:doneAt.has(card.key)?'done':card.status,...(doneAt.has(card.key)?{doneAt:doneAt.get(card.key)}:{})});
  }catch(error){
    process.stderr.write(`경고: 원장을 읽지 못해 인계와 완료를 반영하지 못했습니다. 저장된 담당을 보이고 완료 여부는 모름(null)입니다 — ${error.message}\n`);
    return card=>({role:card.role,effectiveStatus:canBeDone(card)?null:card.status});
  }
}
export function cardCommand(args,flags,{home,by,floor}) {
  const store=new CardStore(home),[command,key]=args;
  if(flags.help||!command)return 'kadan card list | show <저장소/ID> | create <저장소/ID> --repo-path <절대경로> --source <파일> [--title 제목] [--work-type execution|coordination] [--difficulty hard] [--supersedes <저장소/옛카드> [--note 이유]] | update <키> --revision N --status draft|ready|assigned|hold|done|cancelled|superseded|archived --scope <승인범위> --board <판> --role <역할> --note <이유> [--status-reason <상태이유>] [--resolution-owner <후속담당>] [--next-action <다음행동>] [--rally-id 묶음 --rally-title 제목 --rally-round N --rally-step implementation|fix|review|research] [--rally-from 저장소/앞카드 --rally-round N --rally-step 단계] [--replaced-by 저장소/후속카드 | --replaced-by-text "이어받은 업무 키 또는 짧은 설명"] [--turn-owner 현재차례] [--difficulty hard|normal (작업자 단계 실행 카드만. normal은 칸을 지운다)] | note <키> --revision N --kind decision|question|answer|progress --note <내용> [--turn-owner 현재차례] | brief <키> --revision N --title <쉬운제목> --workstream <작업묶음> [--stage 구현|검수|통합|프리뷰 확인|조율|조사|기타] [--goal 목표] [--summary 설명] [--next 다음일] [--blocker 막힌이유] | report <키> --revision N --outcome implemented|pass|changes|exception|ok|failed [--result-file 기존절대경로] [--sha 검수한커밋(7~40자리, 검수자 권장)] | check <키>(카드 「## 완료 검사」 줄(발령 때 저장한 것)을 다시 돌려 보이고 카드 메모에 남김. 막지 않음) | link <키> | refresh <키>(발령 전 초안의 원본 파일을 다시 읽음). 실행 카드를 assigned로 바꿀 때는 티키타카 묶음(--rally-*)이 필수다(작은 작업은 1라운드 구현 턴). --supersedes는 같은 일을 새 카드로 다시 발령할 때 옛 카드를 대체로 함께 정리한다(옛 카드가 첫 화면 오래된 미확정에 남지 않게). 완료=이 카드로 해냄, 대체=다른 카드나 업무가 이어받아 끝냄(후속 카드가 하나가 아니면 --replaced-by-text), 취소=안 하기로 함.';
  if(command==='brief')return new BriefStore(home).write(key,flags,by);
  if(command==='list'){
    // 다시 연 카드인지는 이력의 상태·담당 변경 시각으로 가리므로 열린 카드의 이력까지 읽는다(이것도 SQL 한 번).
    const cards=store.listWatch(),shown=cards.filter(c=>(!flags.status||c.status===flags.status)&&(!flags.repo||c.repo===flags.repo));
    const stateOf=listState(home,cards,shown);
    return shown.map(c=>{
      const {role,...state}=stateOf(c);
      return {key:c.key,title:c.title,status:c.status,board:c.board,role,workType:c.workType||'execution',
        ...(c.difficulty?{difficulty:c.difficulty}:{}),revision:c.revision,at:c.at,...(c.activityAt?{activityAt:c.activityAt}:{}),...state};
    });
  }
  if(command==='show'){
    const card=store.get(key);
    return card.role?{...card,role:currentRoles(home,()=>store.listAddresses())(card)}:card;
  }
  if(command==='report') {
    let sha;
    if(flags.sha!==undefined){
      sha=normalizeSha(flags.sha);
      if(!sha)process.stderr.write(`경고: --sha는 7~40자리 16진 커밋이어야 해서 기록하지 않았습니다 (${String(flags.sha).slice(0,60)})\n`);
    }
    const reported=store.report(key,{revision:flags.revision,resultFile:flags['result-file'],outcome:flags.outcome,sha,by});
    // 등록은 막지 않는다(반대 의견이 기록에서 빠지면 안 된다). 머지가 막힌다는 것만 알린다.
    const unsigned=reported?.result&&!reported.result.reviewedSha?reported.result.outcome:null;
    if(unsigned==='changes')process.stderr.write(CHANGES_WITHOUT_SHA);
    if(unsigned==='exception')process.stderr.write(EXCEPTION_WITHOUT_SHA);
    return reported;
  }
  if(command==='check')return checkCard(store,key,{home,by});
  if(command==='link')return store.link(key);
  if(command==='refresh')return store.refresh(key,{by});
  if(command==='create') {
    store.dir(key);const [repo,id]=key.split('/');
    const old=flags.supersedes;
    if(old!==undefined){
      if(typeof old!=='string'||!old.includes('/'))throw new Error('--supersedes에는 저장소/옛카드 키가 필요하다');
      if(old===key)throw new Error('자기 자신을 대체할 수 없다');
      const previous=store.get(old);
      if(['done','cancelled','superseded','archived'].includes(previous.status))throw new Error(`옛 카드가 이미 종료 상태다: ${previous.status}`);
    }
    const created=store.create({repo,id,repoPath:flags['repo-path'],sourcePath:flags.source,title:flags.title,workType:flags['work-type'],difficulty:flags.difficulty,body:flags['body-file']?fs.readFileSync(flags['body-file'],'utf8'):undefined,by});
    if(old===undefined)return created;
    const previous=store.get(old);
    const superseded=store.update(old,{status:'superseded',replacedBy:key},{revision:previous.revision,by,noteKind:'decision',note:flags.note||`후속 카드 ${key} 생성으로 대체`});
    return {...created,superseded:{key:old,revision:superseded.revision,status:superseded.status}};
  }
  if(['update','note','progress'].includes(command)) {
    const patch=command==='progress'?{activity:flags.activity}:{};
    // 자유 세션(solo)은 카드 담당이 될 수 없다. 거절은 저장소(card-store.mjs update)가 쓰기 전에 한다(대시보드 폼과 같은 문).
    if(command==='update')for(const k of ['title','status','scope','board','role'])if(flags[k]!==undefined)patch[k]=flags[k];
    if(command==='update'&&flags['work-type']!==undefined)patch.workType=flags['work-type'];
    if(command==='update'&&flags.difficulty!==undefined)patch.difficulty=flags.difficulty;
    for(const [flag,field] of [['turn-owner','turnOwner'],['status-reason','statusReason'],['resolution-owner','resolutionOwner'],['next-action','nextAction'],['rally-id','rallyId'],['rally-title','rallyTitle'],['rally-round','rallyRound'],['rally-step','rallyStep'],['replaced-by','replacedBy'],['replaced-by-text','replacedByText']])if(flags[flag]!==undefined)patch[field]=flags[flag];
    if(flags['rally-from']!==undefined){
      if(command!=='update')throw new Error('--rally-from은 card update에서 사용하세요');
      if(flags['rally-id']!==undefined||flags['rally-title']!==undefined)throw new Error('--rally-from과 묶음 ID·제목을 함께 지정하지 마세요');
      if(flags['rally-round']===undefined||flags['rally-step']===undefined)throw new Error('--rally-from에는 이번 --rally-round와 --rally-step을 함께 적으세요');
      const source=store.get(flags['rally-from'],{body:false}),target=store.get(key,{body:false});
      if(!source.rallyId||source.workType==='coordination'||target.workType==='coordination')throw new Error('티키타카가 등록된 실행 카드를 연결 기준으로 지정하세요');
      if(source.repo!==target.repo||(patch.board??target.board??source.board)!==source.board)throw new Error('같은 저장소·판의 티키타카만 이어받을 수 있습니다');
      patch.rallyId=source.rallyId;patch.rallyTitle=source.rallyTitle;patch.board=source.board;
    }
    // 일시정지(hold)로 바꿀 때 그 역할 화면을 한 번 읽어 실제로 멈췄는지 본다. 읽기만 하고 hold는 막지 않는다.
    // 결과는 같은 변경의 메모에 붙여 한 번에 저장한다(리비전이 늘지 않는다). 업무 단위 hold(work update)는 읽지 않는다.
    let note=flags.note,holdCheck=null;
    if(command==='update'&&patch.status==='hold'&&floor&&note?.trim()){
      const current=store.get(key,{body:false});
      if(current.status!=='hold'&&current.workType!=='coordination'&&current.role){
        // 인계된 카드는 떠난 선임이 아니라 지금 담당의 창을 본다. --role을 함께 줘도 바꾸기 전 담당이 멈췄는지 본다.
        holdCheck=checkHoldStopped(floor,currentRoles(home,()=>store.listAddresses())(current));
        note=`${note} · 화면 확인: ${holdCheck}`;
      }
    }
    const updated=store.update(key,patch,{revision:flags.revision,by,noteKind:command==='progress'?'progress':flags.kind??'decision',note,manual:true});
    return holdCheck?{...updated,holdCheck}:updated;
  }
  throw new Error('알 수 없는 card 명령');
}
// Why: 한 번 발령으로 끝나는 카드는 실행 완료 확정 뒤 card update를 한 번 더 치다가 자주 빠뜨린다(2026-09-24 열린 카드 10장).
// 실행 완료는 이미 저장된 뒤라 여기서 실패해도 되돌리지 않는다. 카드 변경은 card update와 같은 경로로 한다.
export const CLOSE_CARD_NOTE='실행 완료 확정과 함께 카드 닫음';
export function closeCardAfterDone(key,{home,by,note}) {
  if(!key)throw new Error('중앙 카드에 연결되지 않은 실행이라 닫을 카드가 없다');
  const card=new CardStore(home).get(key,{body:false});
  if(card.status==='done')return {state:'already',key,revision:card.revision};
  if(!['draft','ready','assigned'].includes(card.status))throw new Error(`${card.status} 상태 카드는 닫지 않는다 — 감독이 카드 상태를 먼저 판단한다`);
  const closed=cardCommand(['update',key],{revision:card.revision,status:'done',note:note||CLOSE_CARD_NOTE},{home,by});
  return {state:'closed',key,revision:closed.revision};
}

// 읽기·실행만 한다(카드 상태는 안 바꾸고 메모만 같은 방식으로 남김). 검사 절이 없으면 없다고만 답한다.
async function checkCard(store,key,{home,by}) {
  store.get(key,{body:false});
  if(!loadChecks(home,key))return {key,checks:0,message:'카드 본문에 ## 완료 검사 절이 없다'};
  const report=await runCardChecks(home,key,{by});
  return {key,source:report.source,summary:report.summary,recorded:report.recorded??null,recordError:report.recordError,text:formatReport(report),results:report.results};
}
