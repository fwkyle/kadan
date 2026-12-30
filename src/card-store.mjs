import {taskIdentity} from './task-identity.mjs';
import {assertWritable,storageMode,storageVersion,transaction,readStream,appendStream,listStreams,prepareOutsideLock} from './storage.mjs';
import {ledgerStreams} from './ledger-domains.mjs';
import {rowsAffect} from './ledger-delta.mjs';
import {isEnded} from './status-labels.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { readLedger, readLinkedLedger } from './ledger.mjs';
import { doneConfirmed, effectiveCardRole } from './handover-state.mjs';
import { leaseShaFor } from './review-sha.mjs';
import { assertNotSoloAssignee, isSoloRole, soloStartEntries } from './solo-guard.mjs';
import { issueRecord, lockedChange, resendRefusal, reviewLockFacts, sameRole, sameScope, updateRefusal }
  from './card-role-lock.mjs';
// 카드 센터가 이력으로 판정을 바꾸는 상태: 전환 시각(ready·draft·assigned)과 완료 뒤 변경(assigned·ready).
const HISTORY_STATUSES = new Set(['assigned','ready','draft']);
// 난이도 변경을 막는 닫힌 상태. 보류(archived)는 닫힌 것이 아니라 되살릴 수 있는 상태라 뺀다(docs/card-center.md).
const CLOSED_STATUSES=['done','cancelled','superseded'];
export const DIFFICULTY_COORDINATION='조율(coordination) 카드에는 난이도를 둘 수 없다 — 작업자 단계 실행 카드에만 뜻이 있다';
// 난이도 값 검사. 돌려주는 값은 'hard' 또는 null(보통). undefined·null·normal은 칸이 없는 것과 같다.
export function checkDifficulty(value){
  if(value===undefined||value===null||value==='normal')return null;
  if(value==='hard')return 'hard';
  throw new Error(`난이도는 normal 또는 hard: ${String(value).slice(0,40)}`);
}
const slug = value => typeof value === 'string' && /^[\p{L}\p{N}_-]+$/u.test(value);
// closeDone만 쓰는 update의 안쪽 칸: 담당을 이미 계산한 호출이 원장을 다시 읽지 않게 한다. 이 파일 밖에서는 줄 수 없다.
const KNOWN_ROLE=Symbol('known-role');
// closeDone이 원장 버전이 어긋날 때 새 줄을 읽고 다시 들어가는 횟수(카드 한 장 기준).
const CLOSE_RECHECKS=20;
// 'ledger.jsonl'은 옛 원장 사건 영역이다(ledger-domains.mjs). 카드·업무 이력 영역은 원장이 아니라 뺀다.
const LEDGER_STREAMS=['ledger.jsonl',...Object.values(ledgerStreams)];
const shortId=key=>String(key).split('/').at(-1);
// 보류(archived)는 시작 전 카드를 미뤄 두는 상태다. 발령한 카드를 보류로 바꾸면 끝난 판이 진행 전으로 돌아가 보여 거절한다.
// 문구는 [kyle]이 정한 글자 그대로다(2026-12-29).
// 맡긴 검수인지 가려야 하는 변경의 칸(card-role-lock.mjs lockedChange가 보는 것). 이 칸이 없는 저장은 담당만 구하면 된다.
const LOCKABLE=['status','role','rallyStep','scope','workType'];
const ARCHIVE_ISSUED='발령한 카드는 보류(archived)로 바꿀 수 없다 — 잠시 멈추려면 --status hold, 그만두려면 --status cancelled를 써라';
// 이 카드를 보류로 바꾸지 못하는 이유(없으면 null). 배정만 하고 보내지 않은 카드·일반 우편·전송 실패는 발령이 아니다.
// 깨진 줄이 있으면 발령이 없었다고 말할 수 없어 거절한다.
function archiveRefusal(key,entries,cards){
  const identity=taskIdentity(cards);
  if(entries.some(e=>e&&!e.broken&&issueRecord(e)&&identity.resolve(e.taskId,e.executionKey).key===key))return ARCHIVE_ISSUED;
  return entries.some(e=>e?.broken)?'원장 손상: 발령 확인 불가':null;
}
// 카드 본문 '읽고 시작할 것'에 적힌 절대경로. 양식의 예시 문구(<>·…)는 세지 않는다.
export function readFirstPaths(body) {
  const lines=String(body??'').split('\n');
  const start=lines.findIndex(line=>/^#{1,6}\s*읽고 시작할 것\s*$/.test(line.trim()));
  if(start===-1)return [];
  const found=[];
  for(const line of lines.slice(start+1)) {
    if(/^#{1,6}\s/.test(line))break;
    if(/[<>…]/.test(line))continue;
    for(const match of line.matchAll(/(?:^|\s)(\/[^\s`'"]+)/g)) {
      const candidate=match[1].replace(/[.,;:]+$/,'');
      if(candidate.split('/').filter(Boolean).length>=2)found.push(candidate);
    }
  }
  return [...new Set(found)];
}
// 카드 본문 `## 완료 검사` 절의 줄. 절이 없으면 빈 배열이다. 발령 때 이 줄을 이력에 저장한다(completionChecks).
export const COMPLETION_CHECK_STORE_MAX=21,COMPLETION_CHECK_LINE_MAX=500;
// 본문 첫 줄부터 코드 펜스 상태를 추적한다(``` 와 ~~~, 닫는 줄은 같은 글자에 같거나 긴 길이). 펜스 안의 제목·줄은 무시한다.
// lines는 저장 상한까지, total은 상한과 상관없이 센 전체 검사 줄 수다.
export function scanChecks(body) {
  const found=[];
  let total=0,open=null,inSection=false;
  for(const line of String(body??'').split('\n')) {
    if(open) {
      const close=/^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
      if(close&&close[1][0]===open.char&&close[1].length>=open.len)open=null;
      continue;
    }
    const fence=/^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if(fence&&!(fence[1][0]==='`'&&fence[2].includes('`'))){open={char:fence[1][0],len:fence[1].length};continue;}
    if(!inSection){if(/^#{1,6}\s*완료 검사\s*$/.test(line.trim()))inSection=true;continue;}
    if(/^#{1,6}\s/.test(line))break;
    const text=line.trim().replace(/^[-*]\s+/,'').replace(/^`([^`]*)`$/,'$1').trim();
    if(!text||text.startsWith('<!--'))continue;
    total+=1;
    if(found.length<COMPLETION_CHECK_STORE_MAX)found.push(text.slice(0,COMPLETION_CHECK_LINE_MAX));
  }
  return {lines:found,total};
}
export const checkLines=body=>scanChecks(body).lines;
export class CardStore {
  // readers: 부르는 쪽이 이어 읽는 원장·카드 읽개(read-ahead.mjs). 없으면 담당을 구할 때마다 처음부터 읽는다.
  constructor(home,{readers=null}={}) { this.home=home; this.root=path.join(home,'cards'); this.readers=readers; }
  dir(key) {
    const parts=String(key).split('/');
    if(parts.length!==2||!parts.every(slug))throw new Error('카드 주소는 저장소/카드ID');
    return path.join(this.root,...parts);
  }
  get(key,{body=true}={}) {
    const dir=this.dir(key);
    const history=readStream(this.home,`cards/${key}/events.jsonl`);
    if(!history.length||history.some((e,i)=>e.revision!==i+1||e.key!==key))throw new Error('카드 이력 손상');
    const latest=history.at(-1);
    return {...latest,history,...(body?{body:fs.readFileSync(path.join(dir,'card.md'),'utf8')}: {}),path:path.join(dir,'card.md'),
      ...(latest.artifactLayout==='card-v1'?{resultPath:path.resolve(dir,'result.md'),evidenceDir:path.resolve(dir,'evidence')}: {})};
  }
  list() {
    if(storageMode(this.home)==='none')return [];
    return transaction(this.home,()=>listStreams(this.home,'cards/').filter(s=>s.endsWith('/events.jsonl')).map(s=>this.get(s.slice(6,-13))),{readOnly:true});
  }
  // 모든 카드의 주소만 낸다(본문·이력·현재값을 읽지 않는다). 카드 몇 장만 읽을 때 짧은 ID가 겹치는지 가리는 주소표다.
  // 대상 이름은 list()와 같다(cards/로 시작하고 /events.jsonl로 끝남). 카드 주소가 아닌 이름도 골라 dir()로 거절한다.
  // 'cards/*/events.jsonl' 하나로 고르면 cards/events.jsonl을 건너뛴다(KDN-TODO-840).
  // 카드가 10배면 주소 줄 수만 10배다(스트림 이름은 heads의 기본키라 그 색인만 훑는다).
  listAddresses() {
    if(storageMode(this.home)==='none')return [];
    return transaction(this.home,db=>db.prepare(
      `SELECT stream FROM heads WHERE stream>='cards/' AND stream<'cards0' AND stream GLOB '*/events.jsonl'
       ORDER BY stream`).all()
      .map(({stream})=>{const key=stream.slice(6,-13);this.dir(key);return {key,id:shortId(key)};}),{readOnly:true});
  }
  // 목록/주소 확인에는 본문이 필요 없다. SQLite는 이력의 주소·순번을 SQL로 검증한다.
  listSummaries() {
    if(storageMode(this.home)==='none')return [];
    return transaction(this.home,db=>db.prepare(`
      SELECT h.stream,h.seq,h.payload,COUNT(e.seq) AS count,MAX(e.seq) AS lastSeq,
        MAX(CASE WHEN e.seq=h.seq THEN e.payload END) AS lastPayload,
        SUM(CASE WHEN json_type(e.payload,'$.revision')='integer'
          AND json_extract(e.payload,'$.revision')=e.seq
          AND json_extract(e.payload,'$.key')=substr(h.stream,7,length(h.stream)-19)
          THEN 0 ELSE 1 END) AS invalid
      FROM heads h LEFT JOIN events e ON e.stream=h.stream
      WHERE h.stream GLOB 'cards/*/*/events.jsonl' GROUP BY h.stream ORDER BY h.stream
    `).all().map(row=>{
      const key=row.stream.slice(6,-13),dir=this.dir(key),latest=JSON.parse(row.payload);
      if(row.invalid||row.count!==row.seq||row.lastSeq!==row.seq||row.lastPayload!==row.payload||latest.key!==key||latest.revision!==row.seq)throw new Error('카드 이력 손상');
      return {...latest,path:path.join(dir,'card.md'),...(latest.artifactLayout==='card-v1'?{resultPath:path.resolve(dir,'result.md'),evidenceDir:path.resolve(dir,'evidence')}: {})};
    }),{readOnly:true});
  }
  // 감시기용: 본문 없이 요약을 읽고, 카드 센터가 판정에 쓰는 열린 카드(HISTORY_STATUSES)에만 이력을 붙인다.
  // 이력은 SQL 한 번으로 묶어 읽는다(카드마다 읽으면 열린 카드 수만큼 문장이 는다). 닫힌 카드는 history가 없다.
  // 요약과 이력은 읽기 트랜잭션 하나에서 읽는다(옛 list()가 지키던 한 스냅샷). 중첩 transaction은 같은 db를 재사용한다.
  listWatch() {
    if(storageMode(this.home)==='none')return [];
    return transaction(this.home,()=>this.#listWatchSnapshot(),{readOnly:true});
  }
  #listWatchSnapshot() {
    const cards=this.listSummaries();
    const want=new Set(cards.filter(c=>HISTORY_STATUSES.has(c.status)).map(c=>`cards/${c.key}/events.jsonl`));
    const byStream=new Map();
    transaction(this.home,db=>{
      for(const r of db.prepare(`SELECT e.stream AS stream,e.payload AS payload FROM events e JOIN heads h ON h.stream=e.stream
        WHERE h.stream GLOB 'cards/*/*/events.jsonl' AND json_extract(h.payload,'$.status') IN (${[...HISTORY_STATUSES].map(s=>`'${s}'`).join(',')})
        ORDER BY e.stream,e.seq`).iterate()){
        if(!want.has(r.stream))continue;
        if(!byStream.has(r.stream))byStream.set(r.stream,[]);
        byStream.get(r.stream).push(JSON.parse(r.payload));
      }
    },{readOnly:true});
    // 같은 스냅샷이라 어긋날 일이 없다. 방어용으로 어긋나면 같은 트랜잭션 안에서 그 카드만 다시 읽는다.
    return cards.map(c=>{
      if(!HISTORY_STATUSES.has(c.status))return c;
      const history=byStream.get(`cards/${c.key}/events.jsonl`);
      return history?.length===c.revision&&history.at(-1).revision===c.revision?{...c,history}:this.get(c.key,{body:false});
    });
  }
  locked(fn) {
    assertWritable(this.home);
    return transaction(this.home,fn);
  }
  create({repo,id,repoPath,sourcePath,title,body,workType='execution',difficulty,by='사람'}) {
    return this.locked(()=>{
      if(!['execution','coordination'].includes(workType))throw new Error('잘못된 카드 종류');
      const level=checkDifficulty(difficulty);
      if(level&&workType==='coordination')throw new Error(DIFFICULTY_COORDINATION);
      const key=`${repo}/${id}`,target=this.dir(key),dir=path.join(this.root,`.creating-${randomUUID()}`);
      if(fs.existsSync(target))throw new Error(`카드가 이미 있음: ${key}`);
      if(!path.isAbsolute(repoPath)||!fs.statSync(repoPath).isDirectory())throw new Error('저장소 절대경로 필요');
      if(sourcePath&&(!path.isAbsolute(sourcePath)||!fs.statSync(sourcePath).isFile()))throw new Error('원본 파일 절대경로 필요');
      const text=sourcePath?fs.readFileSync(sourcePath,'utf8'):body;
      if(typeof text!=='string'||!text.trim())throw new Error('카드 내용 필요');
      fs.mkdirSync(dir,{recursive:true,mode:0o700});
      fs.writeFileSync(path.join(dir,'card.md'),text,{flag:'wx',mode:0o600});
      fs.mkdirSync(path.join(dir,'evidence'),{mode:0o700});
      const entry={key,repo,id,repoPath,sourcePath:sourcePath??null,title:title||text.match(/^#\s+(.+)$/m)?.[1]||id,
        status:'draft',workType,artifactLayout:'card-v1',scope:'',board:null,role:null,...(level?{difficulty:level}:{}),revision:1,by,at:new Date().toISOString(),note:'중앙 등록',noteKind:'decision'};
      fs.mkdirSync(path.dirname(target),{recursive:true});fs.renameSync(dir,target);
      try{appendStream(this.home,`cards/${key}/events.jsonl`,entry);}
      catch(error){
        // 이력이 남지 않았으니 방금 만든 폴더도 임시 이름으로 되돌린다. 그대로 두면 같은 ID로 다시 만들 수 없다. 지우지는 않는다.
        try{fs.renameSync(target,dir);}
        catch(restore){error.message+=` — 이력 없는 카드 폴더를 되돌리지 못해 남았다: ${target} (${restore.message})`;}
        throw error;
      }
      return this.get(key);
    });
  }
  // 담당 역할 계산(원장 전체 + 카드 목록)은 쓰기 잠금 밖에서 먼저 한다. 키·ID만 쓰므로 본문 없는 요약 목록이면 된다
  // (2026-09-24 실측: 잠금 안에서 모든 카드 본문까지 읽어 카드 기록이 잠금을 0.7~1초 쥐었다).
  // 원장은 완료 사건과 자동 결과 우편의 연결까지 검사하는 읽기만 쓴다(#roleLedger).
  // 그 사이 붙은 줄 가운데 확정 인계·이 카드의 이력·새 카드 등록만 담당을 바꾼다. 그 밖의 줄에는 다시 읽지 않는다.
  // 담당은 확정 인계 줄만으로 정해진다. 발령·완료 줄까지 볼 일(issues)이 없으면 원장 전체를 같은 기준으로 검사하되 인계 줄만
  // 본문째 받는다. 원장이 10배면 둘 다 시간은 10배지만, 이쪽은 줄마다 짧은 칸만 받아 메모리가 훨씬 적다.
  #roleLedger(issues){
    if(this.readers)return this.readers.readEntries();
    if(issues)return readLedger(this.home);
    const {legacy,kept}=readLinkedLedger(this.home,entry=>entry.kind==='handover');
    return [...legacy,...kept.map(({entry})=>entry)];
  }
  #roleOf(key){const prepared=this.#prepare(key);return ()=>prepared().role;}
  // archiving(보류로 바꾸는 요청)이면 같은 원장 읽기로 보류를 거절할 이유도 구한다. 그때는 그 사이 붙은 발령·완료 줄도 다시 계산할 이유다.
  // 이미 보류인 카드의 저장도 이 길을 지나므로 여기서 던지지 않고 이유만 돌려준다.
  // patch가 맡긴 검수에서 막는 칸(담당·단계·범위·상태·종류)을 실제로 바꾸면 맡긴 검수인지 가릴 사실(lock)도 구한다.
  // 그때는 그 사이 붙은 발령·완료·업무 줄도 다시 계산할 이유다.
  // lock이 undefined면 그런 변경이 없어 구하지 않은 것이고, null이면 맡긴 적이 없는 카드다.
  #prepare(key,{archiving=false,patch={}}={}){
    const issued=({stream,payload})=>LEDGER_STREAMS.includes(stream)&&['send','dispatch','done'].includes(JSON.parse(payload).kind);
    const affects=(rows,context)=>{
      const locking=context.value.lock!==undefined;
      return (archiving||locking)&&rows.some(issued)||locking&&rows.some(({stream})=>stream.startsWith('works/'))
        ||rowsAffect(rows,context,{cards:[key],newCards:true,ignore:['start','stop']});
    };
    return prepareOutsideLock(this.home,()=>{
      const card=this.get(key),whole=archiving||LOCKABLE.some(field=>Object.hasOwn(patch,field));
      let entries=this.#roleLedger(whole);
      const cards=this.readers?this.readers.readCards():this.listSummaries();
      const role=effectiveCardRole(card,entries,cards);
      card.role=role;
      const locking=lockedChange(card,{...card,...patch});
      // 담당이 남은 옛 설계완료 카드는 메모만 남겨도 담당이 비워진다. 맡긴 검수인지는 발령 줄까지 봐야 안다.
      if(locking&&!whole&&!this.readers)entries=readLedger(this.home);
      return {role,refusal:archiving?archiveRefusal(key,entries,cards):null,
        lock:locking?reviewLockFacts(this.home,card,entries,cards):undefined};
    },{affects});
  }
  // 진행 보고(activity)와 결과 등록은 뒤에 붙는 사건이라 revision 자체보다 "발령 조건"이 그대로인지가 중요하다.
  // 감독이 메모 한 줄만 남겨도 작업자의 시작 기록이 막히던 것(2026-10-05 점검)을 풀되, 범위·담당·상태·묶음이
  // 바뀐 뒤의 옛 보고는 지금처럼 거절한다(옛 범위의 결과가 지문까지 고정돼 붙는 것을 막는다).
  #dispatchFingerprint(e){return JSON.stringify(['status','scope','board','role','workType','rallyId','rallyRound','rallyStep'].map(k=>e?.[k]??null));}
  #assertRevision(current,revision,{appendOnly=false}={}){
    if(Number(revision)===current.revision)return;
    const seen=appendOnly?current.history.find(e=>e.revision===Number(revision)):null;
    if(seen&&this.#dispatchFingerprint(seen)===this.#dispatchFingerprint(current))return;
    throw new Error(seen?'카드가 변경됨: 범위·담당·상태·묶음이 바뀌었다. 새로 읽고 다시 저장':'카드가 변경됨: 새로 읽고 다시 저장');
  }
  update(key,patch,{revision,by='사람',noteKind='decision',note,manual=false,[KNOWN_ROLE]:knownRole}={}) {
    const prepared=knownRole?()=>({role:knownRole(),refusal:null})
      :this.#prepare(key,{archiving:patch.status==='archived',patch});
    return this.locked(()=>{
      const current=this.get(key),{role,refusal,lock}=prepared();
      current.role=role;
      // 맡긴 검수에서 막는 칸을 바꾸는 저장이면 거절한다. 그대로면 아무것도 더 읽지 않는다.
      // 잠금 밖에서 구하지 않은 드문 길(닫힌 카드를 다시 열며 solo 담당을 비움)만 여기서 읽는다.
      const assertUnlocked=next=>{
        if(!lockedChange(current,next))return;
        const facts=lock!==undefined?lock:reviewLockFacts(this.home,current,readLedger(this.home),this.listSummaries());
        const why=updateRefusal(facts,current,next);
        if(why)throw new Error(why);
      };
      // 결과가 등록된 카드도 발령한 카드다. 잠금 안의 최신 카드로 보고, 그 사이 결과가 등록돼 revision이 어긋나도 이 이유를 먼저 알린다.
      if(patch.status==='archived'&&current.status!=='archived'&&current.result)throw new Error(ARCHIVE_ISSUED);
      const activityOnly=Object.keys(patch).length===1&&Object.hasOwn(patch,'activity');
      this.#assertRevision(current,revision,{appendOnly:activityOnly});
      if(!note?.trim())throw new Error('변경 이유/질문/답변을 적어야 한다');
      if(!['decision','question','answer','progress'].includes(noteKind))throw new Error('잘못된 기록 종류');
      const allowed=new Set(['title','status','scope','board','role','activity','workType','resolutionOwner','nextAction','statusReason','rallyId','rallyTitle','rallyRound','rallyStep','replacedBy','replacedByText','turnOwner','difficulty']);
      for(const k of Object.keys(patch))if(!allowed.has(k)||!(typeof patch[k]==='string'||patch[k]===null))throw new Error('잘못된 수정 항목');
      const {history,body,path:bodyPath,resultPath,evidenceDir,...previous}=current;
      const next={...previous,...patch,revision:current.revision+1,by,at:new Date().toISOString(),noteKind,note};
      // 담당 없음을 다른 글자(null·빈 글자·공백)로 다시 적은 것은 저장된 글자를 지킨다. 글자가 달라지면 등록한 결과가 낡은 것으로 읽힌다.
      if(sameRole(next.role,current.role))next.role=current.role;
      // 화면이 줄바꿈 꼴이나 앞뒤 공백만 바꿔 다시 보낸 범위도 같은 이유로 저장된 글자를 지킨다.
      if(Object.hasOwn(patch,'scope')&&sameScope(next.scope,current.scope))next.scope=current.scope;
      if(next.status!==current.status||(patch.activity!==undefined&&patch.activity!==current.activity)){
        next.statusReason=patch.statusReason?.trim()||note;next.resolutionOwner=patch.resolutionOwner??null;next.nextAction=patch.nextAction??null;
      }
      if(['rallyId','rallyTitle','rallyRound','rallyStep'].some(k=>Object.hasOwn(patch,k))){
        if(['rallyId','rallyTitle','rallyRound','rallyStep'].every(k=>Object.hasOwn(patch,k)&&!patch[k])){for(const k of ['rallyId','rallyTitle','rallyRound','rallyStep'])next[k]=null;}
        else if(!slug(next.rallyId)||!next.rallyTitle?.trim()||next.rallyTitle.length>160||!['implementation','fix','review','research'].includes(next.rallyStep)||!/^([1-9]\d*|0)$/.test(next.rallyRound??'')||Number(next.rallyRound)>999||((next.rallyStep==='research')!==(next.rallyRound==='0')))throw new Error('묶음 ID·제목·라운드·단계를 함께 확인하세요. 조사는 0라운드입니다.');
      }
      // 대체는 후속 카드 하나(replacedBy) 또는 이어받은 업무·설명(replacedByText)으로 남긴다. 여러 카드·PR이 함께 끝낸
      // 옛 카드를 취소로 적던 것을 바로잡는다(2026-10-05 [kyle] 대체 넓히기).
      if(next.replacedByText!=null){next.replacedByText=next.replacedByText.trim()||null;if(next.replacedByText?.length>300)throw new Error('이어받은 일 설명은 300자 이내');}
      if(next.status==='superseded'){
        if(!next.replacedBy&&!next.replacedByText)throw new Error('대체할 후속 카드(--replaced-by) 또는 이어받은 업무·설명(--replaced-by-text)이 필요합니다');
        if(next.replacedBy===key)throw new Error('대체할 후속 카드는 자기 자신일 수 없습니다');
        const seen=new Set([key]);let target=next.replacedBy;
        while(target){if(seen.has(target))throw new Error('대체 카드 순환 연결');seen.add(target);target=this.get(target).replacedBy;}
      }else if(next.replacedBy||next.replacedByText){if(patch.replacedBy||patch.replacedByText)throw new Error('후속 연결은 대체 상태에서만 가능합니다');next.replacedBy=null;next.replacedByText=null;}
      if(next.workType!==undefined&&!['execution','coordination'].includes(next.workType))throw new Error('잘못된 카드 종류');
      // 난이도 칸(2026-11-10 [kyle]): hard일 때만 저장한다. 값을 바꾸는 patch는 닫힌 카드에 못 쓰고, 어느 순서로 만나도 같은 결과가 되도록
      // 최종 카드(next)로 조율·검수 단계를 검사한다.
      if(Object.hasOwn(patch,'difficulty')){
        const level=checkDifficulty(patch.difficulty);
        if(CLOSED_STATUSES.includes(current.status))throw new Error(`닫힌 카드의 난이도는 바꿀 수 없다: ${current.status}`);
        if(level)next.difficulty=level;else delete next.difficulty;
      }
      if(next.difficulty){
        if(next.workType==='coordination')throw new Error(DIFFICULTY_COORDINATION);
        if(next.rallyStep==='review')throw new Error('검수 단계 카드에는 난이도 hard를 둘 수 없다 — 작업자 단계(구현·수정·조사)에만 뜻이 있다. 검수 단계로 바꾸려면 먼저 --difficulty normal');
      }
      if(!['draft','ready','assigned','hold','done','cancelled','superseded','archived'].includes(next.status))throw new Error('잘못된 카드 상태');
      // 이미 보류인 옛 카드의 메모·칸 저장은 그대로 받는다. 보류로 새로 바꾸는 것만 막는다.
      if(next.status==='archived'&&current.status!=='archived'&&refusal)throw new Error(refusal);
      // 맡긴 검수의 담당·단계·범위·상태·종류를 바꾸면 막던 머지나 기각이 열린다(KDN-TODO-1145·1147).
      assertUnlocked(next);
      if(['ready','assigned'].includes(next.status)&&!next.scope?.trim())throw new Error('발령 가능한 범위를 먼저 적어야 한다');
      if(next.status==='assigned'&&(!slug(next.board)||!slug(next.role)))throw new Error('판과 담당 역할이 필요하다');
      // 자유 세션(solo)은 카드 담당·차례 주인이 될 수 없다. 명령과 대시보드 폼이 모두 이 저장소를 지나므로 여기서 한 번 막는다.
      // 담당을 적거나(어느 상태든), 배정 상태로 들어가거나(닫힌 카드를 --role 없이 되살리는 길 포함), 차례를 넘길 때만 시작 기록을 한 번 좁게 읽는다.
      // 진행 보고·메모·닫기(done·cancelled·superseded)는 읽지 않고 막지도 않는다.
      const assigning=next.status==='assigned'&&current.status!=='assigned';
      if((Object.hasOwn(patch,'role')&&patch.role)||assigning||(Object.hasOwn(patch,'turnOwner')&&patch.turnOwner)){
        const starts=soloStartEntries(this.home);
        if((Object.hasOwn(patch,'role')&&patch.role)||assigning)assertNotSoloAssignee({role:next.role,entries:starts,what:'카드를 배정할'});
        if(Object.hasOwn(patch,'turnOwner')&&patch.turnOwner)assertNotSoloAssignee({role:next.turnOwner,entries:starts,what:'카드 차례(turnOwner)를 넘길'});
      }
      if(next.status==='assigned'&&current.status!=='assigned'&&next.workType==='execution'&&!next.rallyId)throw new Error('실행 카드 수동 발령에는 티키타카 묶음 정보가 필요하다. --rally-id --rally-title --rally-round --rally-step을 함께 적어라(작은 작업은 1라운드 구현 턴: --rally-round 1 --rally-step implementation). 업무 안의 실행은 work execute·자동 전달 경로를 쓴다.');
      // worktree 작업자는 상위 폴더 지침이 자동으로 걸리지 않는다. 읽을 문서를 카드가 직접 알려주게 한다.
      if(manual&&next.status==='assigned'&&current.status!=='assigned'&&next.workType==='execution'&&readFirstPaths(body).length===0)throw new Error("실행 카드 수동 발령에는 카드 본문 '읽고 시작할 것'에 읽을 문서를 절대경로로 최소 1개 적어야 한다. worktree는 저장소 루트 밑이 아닌 경우가 많아 작업자가 위로 올라가며 찾는 지침이 하나도 안 걸린다. 예: '## 읽고 시작할 것' 아래에 '- /절대경로/저장소/AGENTS.md — 저장소 공통 규칙'. 양식의 예시 문구(<>·…)는 적힌 것으로 보지 않는다.");
      if(patch.activity!==undefined){
        if(!['running','waiting','unknown'].includes(patch.activity)||next.status!=='assigned'||by!==next.role)throw new Error('진행 보고는 배정된 역할에서만 가능');
        next.activityAt=next.at;next.activityRole=by;
      }
      // 발령 때 완료 검사 줄을 이력에 고정한다. 이후 card.md를 고쳐도 실행 내용은 바뀌지 않는다.
      if(next.status==='assigned'&&current.status!=='assigned'){
        const scanned=scanChecks(body);
        if(scanned.lines.length){next.completionChecks=scanned.lines;next.completionChecksTotal=scanned.total;}
        else{delete next.completionChecks;delete next.completionChecksTotal;}
      }
      if(next.status==='ready'){next.board=null;next.role=null;}
      // 닫힌 카드를 초안·보류(hold)·보관(archived)으로 바꾸면 이전 solo 담당만 비운다: 남기면 끝나지 않은 카드의 담당자로 읽혀 그 이름의 solo를 다시 띄우지 못한다.
      if(['draft','hold','archived'].includes(next.status)&&CLOSED_STATUSES.includes(current.status)&&!Object.hasOwn(patch,'role')&&next.role
        &&isSoloRole(soloStartEntries(this.home),next.role)){assertUnlocked({...next,role:null});next.role=null;}
      // 담당을 실제로 바꾼 줄의 번호. current.role은 인계를 반영한 담당이라, 후임에서 선임으로 되돌려 앞 줄과 이름이 같은 줄도 남고
      // 인계를 뒤늦게 적은 메모는 남지 않는다(card-history-facts).
      if(next.role!==current.role)next.roleRevision=next.revision;
      if(Object.hasOwn(patch,'turnOwner')){
        const owner=patch.turnOwner?.trim()||null;
        if(owner&&(!slug(owner)||owner.length>160))throw new Error('현재 차례는 역할 이름 또는 사람 이름으로 적어주세요');
        next.turnOwner=owner;next.turnAt=next.at;next.turnBy=by;next.turnRevision=next.revision;
      }else if(next.status!==current.status||next.role!==current.role||patch.activity!==undefined){
        next.turnOwner=null;next.turnAt=null;next.turnBy=null;next.turnRevision=null;
      }
      appendStream(this.home,`cards/${key}/events.jsonl`,next);
      return this.get(key);
    });
  }
  // version 뒤에 원장 영역에 붙은 줄만 읽어, ids 가운데 어느 줄에든 글자로 들어 있는 것을 돌려준다. 원장 전체는 읽지 않아
  // 비용은 새 줄 수에 비례한다. 돌려주는 version은 같은 읽기 스냅샷의 마지막 사건 번호라 다음 확인은 거기서 잇는다.
  mentionedAfter(version,ids) {
    return transaction(this.home,db=>{
      const last=db.prepare('SELECT max(rowid) AS v FROM events').get().v??0,found=new Set();
      // NOT INDEXED: 영역 색인을 타면 원장 영역 전체를 훑는다. rowid 범위로만 새 줄을 찾는다.
      const rows=db.prepare(`SELECT payload FROM events NOT INDEXED WHERE rowid>? AND stream IN (${LEDGER_STREAMS.map(()=>'?').join(',')})`);
      for(const {payload} of rows.iterate(version,...LEDGER_STREAMS))for(const id of ids)if(payload.includes(id))found.add(id);
      return {version:last,ids:found};
    },{readOnly:true});
  }
  // 업무 마감 전용: 여러 장을 done으로 닫는다. update를 장마다 부르면 담당 확인용 원장 전체 읽기가 장수만큼 든다.
  // items [{key,revision,role,note}]의 role은 호출자가 닫을 카드를 정할 때 읽은 원장으로 계산한 담당(인계 반영)이고,
  // version은 그 판정을 저장한 트랜잭션 안에서 적은 storageVersion이다. 그 뒤에 붙은 원장 줄에 카드의 짧은 ID가 있으면
  // (새 발령·완료·인계 등) 닫지 않는다. 넓게 잡으므로 틀리면 카드가 열린 채 남는 쪽이다. version이 없으면 아무것도 닫지 않는다.
  // 쓰기 잠금 안에서는 원장 버전만 비교한다. 다르면 아무것도 쓰지 않고 잠금을 놓은 뒤 새 줄만 읽고 다시 들어간다(7b7865de와 같은 방식).
  // 카드마다 따로 저장해 한 장의 실패가 다른 장을 되돌리지 않는다. 저장하는 기록은 update와 같은 코드가 만든다. 던지지 않는다.
  // guard(key)는 카드마다 쓰기 직전, 같은 쓰기 잠금 안에서 부른다. 던지면 그 이유로 닫지 않는다. 원장처럼 큰 것은 읽지 않는다.
  closeDone(items,{version,by='사람',guard}={}) {
    const out={closed:[],failed:[]},ids=items.map(item=>shortId(item.key)),mentioned=new Set();
    let seen=version;
    for(const {key,revision,role,note} of items) {
      try {
        if(!Number.isInteger(seen))throw new Error('마감 판정 시점의 원장 버전이 없어 닫지 않음');
        let written=null;
        for(let attempt=0;!written;attempt++) {
          written=this.locked(()=>{
            if(storageVersion(this.home)!==seen)return null;
            const current=this.get(key,{body:false});
            if(isEnded(current.status))return {closed:false,version:seen};
            guard?.(key);
            // 손으로 고친 카드는 update의 revision 거절이 먼저다.
            if(current.revision===revision&&mentioned.has(shortId(key)))
              throw new Error('마감 판정 뒤 이 카드의 새 원장 기록(발령·완료·인계·우편 등)이 생겨 닫지 않음');
            this.update(key,{status:'done'},{revision,by,note,[KNOWN_ROLE]:()=>role});
            return {closed:true,version:storageVersion(this.home)};
          });
          if(written)break;
          if(attempt>=CLOSE_RECHECKS)throw new Error('원장에 새 기록이 계속 붙어 확인을 마치지 못해 닫지 않음');
          const later=this.mentionedAfter(seen,ids);
          seen=later.version;
          for(const id of later.ids)mentioned.add(id);
        }
        seen=written.version;
        if(written.closed)out.closed.push(key);
      } catch(error) { out.failed.push({key,reason:error.message}); }
    }
    return out;
  }
  link(key) {
    return this.locked(()=>{
      const card=this.get(key),source=card.sourcePath;
      if(!source)throw new Error('연결할 기존 경로 없음');
      if(fs.realpathSync(source)===fs.realpathSync(card.path))return card;
      if(fs.readFileSync(source,'utf8')!==card.body)throw new Error('가져온 뒤 원본 변경: 연결 중단');
      const backup=path.join(this.dir(key),`original-${randomUUID()}.md`);
      fs.renameSync(source,backup);
      try{fs.symlinkSync(card.path,source)}catch(error){fs.renameSync(backup,source);throw error;}
      return card;
    });
  }
  // Why: 감독이 등록 뒤 원본 카드 파일을 고쳤을 때(예: '읽고 시작할 것' 보완) 아직 발령 전(draft·담당 없음)이면
  // 중앙 사본만 다시 읽는다. link는 원본을 심볼릭 링크로 바꿔 문서 저장소를 더럽히므로 여기서는 쓰지 않는다.
  refresh(key,{by='사람'}={}) {
    const role=this.#roleOf(key);
    return this.locked(()=>{
      const card=this.get(key),source=card.sourcePath;
      card.role=role();
      if(!source)throw new Error('다시 읽을 원본 경로 없음');
      if(card.status!=='draft'||card.role)throw new Error(`발령 전 초안만 다시 읽을 수 있다: ${card.status}, 담당 ${card.role??'없음'}`);
      const text=fs.readFileSync(source,'utf8');
      if(!text.trim())throw new Error('카드 내용 필요');
      if(text===card.body)return card;
      fs.writeFileSync(card.path,text,{mode:0o600});
      const {history,body,path:bodyPath,resultPath,evidenceDir,...previous}=card;
      appendStream(this.home,`cards/${key}/events.jsonl`,{...previous,revision:card.revision+1,by,at:new Date().toISOString(),noteKind:'decision',note:'원본 카드 파일 다시 읽음(발령 전)'});
      return this.get(key);
    });
  }
  findTask(id) {return this.list().filter(c=>id.includes('/')?c.key===id:c.id===id);}
  resultLocation(key,resultFile) {
    const card=this.get(key),file=resultFile===undefined?card.resultPath:resultFile;
    if(typeof file!=='string'||!path.isAbsolute(file))throw new Error('결과 파일 절대경로 필요: 기존 카드는 지정 경로를 유지하세요');
    if(card.resultPath&&path.resolve(file)!==card.resultPath)throw new Error(`새 실행의 결과 파일은 card show의 resultPath를 사용하세요: ${card.resultPath}`);
    return path.resolve(file);
  }
  report(key,{revision,resultFile,outcome,sha,by='사람'}={}) {
    const role=this.#roleOf(key);
    return this.locked(()=>{
      const card=this.get(key);
      card.role=role();
      this.#assertRevision(card,revision,{appendOnly:true});
      if(!['implemented','pass','changes','exception','ok','failed'].includes(outcome))throw new Error('결과 판정은 implemented|pass|changes|exception|ok|failed');
      const file=this.resultLocation(key,resultFile);
      if(!(card.resultPath?fs.lstatSync(file):fs.statSync(file)).isFile())throw new Error('결과 경로는 일반 파일이어야 합니다');
      const bytes=fs.readFileSync(file);
      if(!bytes.length)throw new Error('빈 결과 파일은 등록할 수 없습니다');
      // 검수한 커밋은 표시용 기록이다(필수 아님). sha: undefined=옵션 안 줌, null=준 값이 형식 오류, 문자열=유효. 유효하면 given, 안 줬을 때만 이 카드 이름으로 빌린 검수 자리 임차 기록(slot), 둘 다 없으면 null.
      const slotSha=sha===undefined?leaseShaFor(this.home,card):null;
      const result={path:file,sha256:createHash('sha256').update(bytes).digest('hex'),bytes:bytes.length,outcome};
      const reviewedSha=sha||slotSha||null,reviewedShaSource=sha?'given':slotSha?'slot':null;
      if(card.result){
        if(['path','sha256','bytes','outcome'].every(k=>card.result[k]===result[k]))return card;
        throw new Error('이미 등록한 결과와 다릅니다. 기존 근거를 보존하고 수정·재검수는 새 실행으로 연결하세요');
      }
      const {history,body,path:bodyPath,resultPath,evidenceDir,...previous}=card;
      const at=new Date().toISOString();
      appendStream(this.home,`cards/${key}/events.jsonl`,{...previous,result:{...result,reviewedSha,reviewedShaSource,at,by},revision:card.revision+1,at,by,noteKind:'progress',note:'실행 결과 파일과 지문 등록 (완료 확정과 별개)'});
      return this.get(key);
    });
  }
  checkSend(id,role,cards=this.listSummaries(),entries=readLedger(this.home)) {
    const identity=taskIdentity(cards),found=identity.resolve(id);
    const {taskId}=identity.write(id);
    // 완료 확정은 역할·카드마다 한 번뿐이라, 다시 발령하면 두 번째 완료를 확정할 길이 없다. 미등록 짧은 ID도 같다.
    const assertNotDone=()=>{if(doneConfirmed(entries,role,taskId,identity))throw new Error(`이미 완료 확정된 실행은 다시 발령할 수 없다: 역할=${role} 카드=${id} — 새 실행 ID로 발령하라(업무 안의 일은 kadan work execute, 연락만 할 때는 kadan mail)`);};
    if(!found.card){assertNotDone();return null;}
    if(entries.some(e=>e.broken))throw new Error('원장 손상: 발령 확인 불가');
    const c=this.get(found.card.key);c.role=effectiveCardRole(c,entries,identity);
    if(c.status!=='assigned'||c.role!==role||!c.scope.trim())throw new Error(`중앙 카드 발령 불가: ${c.key} (${c.status}, 담당 ${c.role??'미배정'})`);
    assertNotDone();
    // 결과가 있는 검수를 다시 발령하면 등록된 판정이 낡아 머지나 기각이 열린다. 결과가 없으면 더 읽지 않는다.
    const why=c.result&&resendRefusal(reviewLockFacts(this.home,c,entries,cards),c,role);
    if(why)throw new Error(why);
    return c;
  }
}
