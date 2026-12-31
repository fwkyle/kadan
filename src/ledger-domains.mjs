// Why: 전달 사실과 작업 발령을 따로 보존하면서 기존 조회의 순서를 유지한다.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {appendStream,readStream,storageSnapshot,storageTransaction,transaction,prepareOutsideLock,
  assertWritable,SEND_MAIL_ROWS} from './storage.mjs';
import {isMailTransfer,createSeenCompletions,validTask,explicitTaskKey,COMPLETION_KINDS,
  countsForCompletion} from './mail-routing.mjs';
import {taskIdentity} from './task-identity.mjs';
import {storeWatchRequestContext} from './watch-request-context.mjs';

export const ledgerStreams = Object.freeze({tasks:'tasks/events.jsonl',mail:'mail/events.jsonl',system:'system/events.jsonl'});
const taskKinds = new Set(['plan','dispatch','done']);
const taskFields = ['t','role','taskId','rawTaskId','executionKey','workKey','board','by'];
const own = (value,key) => Object.hasOwn(value,key);
export const taskSend = value => value.kind === 'send' && value.taskId != null && value.transport !== 'mailbox' && !value.completion && !value.systemGenerated && !value.replyFinal;
// 감시AI 호출 기록의 관계표(parents)·경로표(routes)는 건당 약 2만 자라 시스템 영역의 2/3를 차지한다(2026-10-16 실측).
// 상태 판정은 쓰지 않으므로 읽기에서 뺀다. 원장 원본은 그대로이고, 필요한 곳은 readWatchRequest로 단건을 읽는다.
// 빼도 되는 필드의 허용 목록(이 밖의 필드는 어떤 경우에도 빼지 않는다). 검증기가 읽는 필드와 겹치면 시험이 실패한다.
export const SLIM_DROPPABLE = Object.freeze(['parents','routes','timing']);
export const slimWatchRequest = [{kind:'watch-ai-request',drop:['parents','routes']}];
// 작업·우편 영역 조회는 시스템 영역의 감시 사건(watch-*)을 출력하지 않으므로 큰 본문(관계표·경로표·순회 시간표)도 뺀다.
// 순번·연결 검증과 작업 주소 판정이 읽는 필드는 값과 자료형 그대로 남는다.
const slimWatchForDomain = [{prefix:'watch-',drop:[...SLIM_DROPPABLE]}];

export function ledgerDomain(kind) {
  if (taskKinds.has(kind)) return 'tasks';
  if (kind === 'send' || /^(mail-|reply(?:-|$)|cancel(?:-|$))/.test(kind)) return 'mail';
  return 'system';
}

// 통합 조회의 send에는 전달/발령 의미가 함께 있다. mailbox의 작업 연결은 발령이 아니다.
export function classifyLedgerEntry(entry) {
  if (!entry || typeof entry.kind !== 'string' || entry.broken) return {domains:[],dispatch:null};
  if (taskSend(entry)) return {domains:['tasks','mail'],dispatch:entry.dispatchId === entry.mailId && entry.mailId ? 'linked' : 'legacy'};
  return {domains:[ledgerDomain(entry.kind)],dispatch:entry.kind === 'dispatch' ? (entry.legacy ? 'legacy' : 'linked') : null};
}

export function validateDomainEvent(stream,value) {
  const domain = Object.keys(ledgerStreams).find(key => ledgerStreams[key] === stream);
  if (!domain) return;
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.kind !== 'string' || !value.kind || value.broken || ledgerDomain(value.kind) !== domain)
    throw new Error(`도메인 원장 종류 손상: ${stream}`);
  if (!Number.isSafeInteger(value._ledgerOrder) || value._ledgerOrder < 1)
    throw new Error(`도메인 원장 순번 손상: ${stream}`);
  if ((value.kind === 'send' || value.kind === 'dispatch') && (typeof value.mailId !== 'string' || !value.mailId))
    throw new Error(`도메인 원장 mailId 손상: ${stream}`);
  if ((taskSend(value) || value.kind === 'dispatch') && (typeof value.taskId !== 'string' || !value.taskId || value.dispatchId !== value.mailId))
    throw new Error(`도메인 원장 dispatch 연결 손상: ${stream}`);
}

export function dispatchFor(send) {
  // 발령 대상/작업 연결은 dispatch가 원본. 전달 내용/전송 영수증은 send가 원본이다.
  return {...Object.fromEntries(taskFields.filter(key => own(send,key)).map(key => [key,send[key]])),
    kind:'dispatch',mailId:send.mailId,dispatchId:send.mailId,_ledgerOrder:send._ledgerOrder};
}

// 원장 일부만 읽은 곳(readRoleLedger)이 names(역할 이름들) 앞 발령의 짝만 확인한다. 우편(send)과 발령(dispatch)이 같은 순번에
// 하나씩 있고 내용이 같아야 한다. 하나라도 어긋나면 전체 검증과 같은 오류로 멈춘다.
export function assertDispatchPairs(rows, names) {
  const pairs = new Map();
  for (const row of rows) {
    if (!names.includes(row.role) || !(row.kind === 'dispatch' || taskSend(row))) continue;
    pairs.set(row._ledgerOrder, [...(pairs.get(row._ledgerOrder) ?? []), row]);
  }
  for (const pair of pairs.values()) {
    const send = pair.find(row => row.kind === 'send'), dispatch = pair.find(row => row.kind === 'dispatch');
    if (pair.length !== 2 || !send || !dispatch
      || JSON.stringify(dispatchFor(send)) !== JSON.stringify(dispatchFor({...dispatch,kind:'send'})))
      throw new Error('도메인 원장 send/dispatch 연결 손상');
  }
}

// 검증 상태를 들고 있다가 새 사건 묶음(add)만 이어서 검증한다. 전체 읽기는 한 번의 add이고, 증분 읽기는 커서 뒤 묶음마다 add한다.
// add가 예외를 던지면 이 검증기는 중간 상태이므로 버려야 한다(재사용 금지).
export function createDomainValidator(legacy = [], saved = null) {
  const {mailIds, lastByStream, mails, completions, lookup} = saved ?? {
    mailIds:new Set(), lastByStream:new Map(), mails:new Map(),
    completions:new Map(), lookup:createCompletionIndex(),
  };
  let expected = saved?.expected ?? 1;
  const addLegacy = rows => {
    for (const row of rows) {
      lookup.add(row);
      if (row?.kind==='send' && row.mailId) {
        mailIds.add(row.mailId);mails.set(row.mailId,row);
      }
    }
  };
  addLegacy(legacy);
  return {addLegacy, get expected() {return expected;}, add(streams) {
    const groups = new Map();
    for (const [stream,rows] of streams) {
      let previous = lastByStream.get(stream) ?? 0;
      for (const value of rows) {
        validateDomainEvent(stream,value);
        if (value._ledgerOrder <= previous) throw new Error(`도메인 원장 순서 손상: ${stream}`);
        previous = value._ledgerOrder;
        const group = groups.get(previous) || [];
        group.push(value);groups.set(previous,group);
        if (value.kind === 'send') {
          if (mailIds.has(value.mailId)) throw new Error('도메인 원장 중복 mailId');
          mailIds.add(value.mailId);
        }
      }
      lastByStream.set(stream,previous);
    }
    const ordered = [...groups].sort(([a],[b]) => a-b);
    for (const [i,[order,rows]] of ordered.entries()) {
      if (order !== expected+i) throw new Error('도메인 원장 순번 누락');
      const send = rows.find(row => row.kind === 'send');
      const dispatch = rows.find(row => row.kind === 'dispatch');
      if (dispatch || taskSend(send || {})) {
        if (!send || !dispatch || rows.length !== 2 || !taskSend(send) ||
            JSON.stringify(dispatchFor(send)) !== JSON.stringify(dispatchFor({...dispatch,kind:'send'})))
          throw new Error('도메인 원장 send/dispatch 연결 손상');
      } else if (rows.length !== 1) throw new Error('도메인 원장 순번 중복');
    }
    expected += ordered.length;
    const result = ordered.flatMap(([,rows]) => rows);
    // 새 묶음의 우편까지 색인한 뒤에 새 done의 완료 우편을 검사한다(완료 우편은 done 바로 뒤 순번이라 같은 묶음에 든다).
    for (const row of result) {
      lookup.add(row);
      if (row?.kind==='send' && row.mailId) mails.set(row.mailId,row);
    }
    for (const done of result.filter(row=>row.kind==='done' && row.completionMailId)) {
      const mail=mails.get(done.completionMailId),request=mail && mails.get(mail.replyTo);
      if (!mail || mail.systemGenerated!=='task-completion' || !mail.completion || !mail.replyFinal || mail.transport!=='mailbox' || own(mail,'taskId') ||
          mail._ledgerOrder!==done._ledgerOrder+1 || mail.by!==done.role || mail.completionTaskId!==done.taskId || mail.result!==done.result ||
          !request || request!==completionRequest(done,lookup.before(done)) || request.by!==mail.role || !request.by || request.by==='모름')
        throw new Error('도메인 원장 완료 우편 연결 손상');
      if (completions.has(mail.mailId)) throw new Error('도메인 원장 완료 우편 중복');
      completions.set(mail.mailId,done);
    }
    for (const mail of result.filter(row=>row.systemGenerated==='task-completion')) {
      if (mail.kind!=='send' || !completions.has(mail.mailId)) throw new Error('도메인 원장 완료 사건 없는 우편');
    }
    return result;
  }};
}

export function validateDomainStreams(streams,legacy = []) {
  return createDomainValidator(legacy).add(streams);
}

// 'ledger.jsonl'은 파일이 아니라 SQLite 안의 옛 원장 사건 영역(스트림) 이름이다.
const legacyRows = home => readStream(home,'ledger.jsonl',{optional:true});

// slimWatch: 통합 조회에서도 감시 사건의 큰 본문을 뺀다(영역 조회와 같은 규칙). 줄 수·순서·검증은 그대로다.
export function readLedgerState(home,{domain=null,slimWatch=false}={}) {
  return storageSnapshot(home,() => {
    const legacy = legacyRows(home);
    const streams = new Map(Object.values(ledgerStreams).map(stream => [stream,readStream(home,stream,{optional:true,slim:stream!==ledgerStreams.system?null:(slimWatch||domain&&domain!=='system'?slimWatchForDomain:slimWatchRequest)})]));
    const ordered = validateDomainStreams(streams,legacy);
    return {legacy,streams,ordered};
  });
}

export const completionTaskShortId = value => validTask(value || {}) ? value.taskId.split('/').at(-1) : null;
// 완료마다 전체 감시·우편 이력을 다시 훑지 않는다. 같은 짧은 ID의 다른 정식 주소도 함께
// 보존해야 별칭 충돌을 판정할 수 있다. 인계는 다른 카드의 사건도 보존한다(중복 인계 ID).
// 조회마다 새로 만들고 완료 이전 행만 넘기므로 미래 주소나 인계가 과거 판정을 바꾸지 않는다.
// 완료와 결과 우편은 비어 있지 않은 문자열 ID로만 잇는다. ID가 없는 옛 완료와 옛 우편이 서로 '없음'으로 이어지면 안 된다.
export const linkedMailId = value => typeof value === 'string' && value !== '';
export function createCompletionIndex() {
  const positions=new Map(),tasks=new Map(),transfers=[],doneByMail=new Map();
  let count=0;
  return {positions,doneByMail,add(entry){
    const index=count++;
    if(!positions.has(entry))positions.set(entry,index);
    if(entry?.kind==='done'&&linkedMailId(entry.completionMailId)&&!doneByMail.has(entry.completionMailId))
      doneByMail.set(entry.completionMailId,entry);
    if(isMailTransfer(entry)&&Array.isArray(entry.taskIds))transfers.push({entry,index});
    else if(validTask(entry||{})){
      const id=entry.taskId.split('/').at(-1);
      if(!tasks.has(id))tasks.set(id,[]);
      tasks.get(id).push({entry,index});
    }
  },before(done){
    const end=positions.get(done),id=typeof done.taskId==='string'?done.taskId.split('/').at(-1):null;
    return [...(tasks.get(id)||[]),...transfers].filter(row=>row.index<end)
      .sort((a,b)=>a.index-b.index).map(row=>row.entry);
  }};
}
function completionHistory(history) {
  const index=createCompletionIndex();
  history.forEach(entry=>index.add(entry));
  return index;
}
export function completionRequest(done,rows) {
  const history=rows.filter(countsForCompletion);
  // 우편 책임과 달리 작업은 확정 인계의 taskIds에 적힌 실행만 옮긴다.
  // 원장 안의 정식 주소로 같은 taskIdentity 별칭 규칙을 적용하며 모호하면 통지하지 않는다.
  // 카드 주소로 투영한 인계 줄은 줄인 taskIds 대신 원래 적힌 주소(rawTaskIds)로 읽는다.
  const movedIds=row=>(row.rawTaskIds??row.taskIds).filter(id=>typeof id==='string');
  const keys=new Set([done,...history].flatMap(row=>[
    ...(validTask(row||{})&&explicitTaskKey(row)?[explicitTaskKey(row)]:[]),
    ...(isMailTransfer(row)&&Array.isArray(row.taskIds)?movedIds(row).filter(id=>id.includes('/')):[]),
  ]));
  const identity=taskIdentity([...keys].map(key=>({key,id:key.split('/').at(-1)})));
  const address=(taskId,executionKey)=>{
    const found=identity.resolve(taskId,executionKey);
    return found.state==='resolved'?found.key:found.state==='unregistered'?taskId:null;
  };
  const target=address(done.taskId,done.executionKey);
  if(!target)return null;
  const projected=[],transfers=new Set();
  for(const entry of history){
    if(isMailTransfer(entry)&&Array.isArray(entry.taskIds)){
      const id=entry.handoverId||JSON.stringify([entry.from,entry.to]);
      if(transfers.has(id))continue;
      transfers.add(id);
      const tasks=new Set(movedIds(entry).map(id=>address(id)));
      for(const item of projected)if(item.role===entry.from&&item.key&&tasks.has(item.key))item.role=entry.to;
    }else if((taskSend(entry||{})||entry?.kind==='done')&&validTask(entry)){
      projected.push({entry,role:entry.role,key:address(entry.taskId,entry.executionKey)});
    }
  }
  const matches=projected.filter(item=>item.role===done.role&&item.key===target);
  // 최초 완료만 인정한다. 인계 전에 이미 완료된 실행도 다시 결과 우편을 만들지 않는다.
  if(matches.some(item=>item.entry.kind==='done'))return null;
  return matches.filter(item=>taskSend(item.entry)).at(-1)?.entry||null;
}

// 일반 답장의 연결 검사를 완화하지 않는다. 저장된 done과 원발령을 확인한 결과 우편만 예외다.
export function isTaskCompletionReply(entries,mail,request) {
  return createTaskCompletionChecker(entries)(mail,request);
}
// 카드로 해석한 완료(taskConnection)는 taskId·executionKey가 저장값과 다를 수 있고 완료 우편의 주소는 저장한 그대로다.
// 그때만 우편 주소를 해석한 정식 주소와도 견준다. 해석하지 않은 줄은 저장이 적은 그대로 같아야 한다.
function sameCompletionAddress(done,mail,request) {
  const key=done.taskConnection?.state==='resolved'?done.executionKey:null;
  const sameTask=done.taskId===mail.completionTaskId||
    key!==null&&[key,key.split('/').at(-1)].includes(mail.completionTaskId);
  // 완료·발령 모두 정식 주소 없이 저장됐으면 우편에도 없다. 해석이 완료에만 붙인 정식 주소를 다르다고 보지 않는다.
  // 저장(completionFor)은 문자열이 아닌 실행 주소를 우편에 적지 않는다. 여기서도 같은 값을 고른 뒤 없는 것으로 읽는다.
  const address=done.executionKey??request.executionKey;
  return sameTask&&(mail.executionKey===(typeof address==='string'?address:undefined)||
    key!==null&&mail.executionKey===undefined);
}
export function createTaskCompletionChecker(entries, saved = null) {
  let lookup = saved;
  return (mail,request)=>{
    if(!request||!taskSend(request)||mail.systemGenerated!=='task-completion'||mail.completion!==true||
      mail.replyFinal!==true||mail.transport!=='mailbox'||own(mail,'taskId')||!linkedMailId(mail.mailId)||
      mail.replyTo!==request.mailId)return false;
    lookup??=completionHistory(entries);
    const done=lookup.doneByMail.get(mail.mailId),mailIndex=lookup.positions.get(mail),doneIndex=lookup.positions.get(done);
    if(!done||mailIndex===undefined||doneIndex>=mailIndex)return false;
    return validTask(done)&&['ok','failed'].includes(done.result)&&done.role===mail.by&&
      sameCompletionAddress(done,mail,request)&&done.result===mail.result&&mail.role===request.by&&
      mail.workKey===request.workKey&&completionRequest(done,lookup.before(done))===request;
  };
}
function completionFor(done,state,home) {
  if (done.kind !== 'done' || !done.role || !validTask(done) || !['ok','failed'].includes(done.result)) return null;
  const history = [...state.legacy,...state.ordered];
  const request=completionRequest(done,history);
  if(!request)return null;
  if (request._ledgerOrder) {
    const dispatch=state.ordered.find(row=>row.kind==='dispatch' && row.mailId===request.mailId);
    if (!dispatch || JSON.stringify(dispatchFor(request))!==JSON.stringify(dispatchFor({...dispatch,kind:'send'}))) throw new Error('도메인 원장 send/dispatch 연결 손상');
  }
  if (!request.mailId || typeof request.by !== 'string' || !request.by.trim() || request.by === '모름') return null;
  const mailId = randomUUID();
  const refs = Object.fromEntries(['executionKey','workKey','originalCardPath','resultFile','resultPath'].flatMap(key => {
    const value = done[key] ?? request[key];
    return typeof value === 'string' && value ? [[key,value]] : [];
  }));
  const body = `${done.result}: ${refs.executionKey || done.taskId}` +
    [refs.originalCardPath,refs.resultFile,refs.resultPath].filter(Boolean).map(ref => `\n${ref}`).join('');
  const digest = createHash('sha256').update(body).digest('hex');
  const dir = path.join(home,'mail'),file = path.join(dir,`${digest}.txt`);
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  if (fs.existsSync(file)) {
    if (fs.readFileSync(file,'utf8') !== body) throw new Error('완료 우편 본문 지문 충돌');
  } else fs.writeFileSync(file,body,{flag:'wx',mode:0o600});
  done.completionMailId = mailId;
  return {t:done.t,kind:'send',mailId,transport:'mailbox',mailKind:'report',replyFinal:true,
    completion:true,systemGenerated:'task-completion',notificationOnly:true,role:request.by,by:done.role,replyTo:request.mailId,
    completionTaskId:done.taskId,...refs,result:done.result,digest,bytes:Buffer.byteLength(body),_ledgerOrder:done._ledgerOrder+1};
}

// 같은 우편 ID의 send가 이미 있는가. 우편 ID 색인 단건 조회다(색인이 없으면 우편 전체를 훑지만 답은 같다).
// before: 새 영역에서 이 순번 앞의 줄만 본다(과거 원문은 늘 앞이다).
// ID는 JSON 글자로 넘겨 저장값과 같은 길(json_extract)로 푼다. 그대로 넘기면 짝 없는 서로게이트(\uD800 등)가
// U+FFFD로 바뀌어 저장값과 어긋난다.
export function mailIdExists(db, mailId, before = null) {
  if (typeof mailId !== 'string') return false;
  const earlier = before === null ? '' : " AND (stream='ledger.jsonl' OR seq<?)";
  const find = db.prepare(`SELECT 1 FROM events WHERE ${SEND_MAIL_ROWS}
    AND json_extract(payload,'$.mailId')=json_extract(?,'$')${earlier} LIMIT 1`);
  return find.get(JSON.stringify(mailId), ...(before === null ? [] : [before])) !== undefined;
}

// 완료의 원발령을 찾는 데 쓸 줄: 같은 작업 주소 후보와 확정 인계만 읽는다(countsForCompletion과 같은 줄).
// 후임 완료는 선임 발령도 함께 확인한다.
// SQLite의 substr은 널 문자에서 글자를 끊어 뒤의 짧은 ID를 놓친다. 널 문자(JSON 글자 \u0000)가 든 줄은 모두 후보로 넘기고 JS가 가린다.
// after: 이 저장 번호(rowid) 뒤에 붙은 줄만 본다. 새 줄 수만큼만 읽는다.
function completionCandidates(db,value,after=null) {
  const address=value.executionKey || value.taskId,shortId=value.taskId.split('/').at(-1);
  return db.prepare(`SELECT stream,seq,payload FROM events ${after===null?'WHERE':'NOT INDEXED WHERE rowid>? AND'} (
    (stream IN ('ledger.jsonl','system/events.jsonl') AND json_extract(payload,'$.kind')='handover' AND json_extract(payload,'$.phase')='transferred')
    OR (stream IN ('ledger.jsonl','tasks/events.jsonl','mail/events.jsonl')
      AND json_extract(payload,'$.kind') IN (${COMPLETION_KINDS.map(kind=>`'${kind}'`).join(',')})
      AND (json_extract(payload,'$.taskId') IN (?,?,?) OR json_extract(payload,'$.executionKey')=?
        OR substr(json_extract(payload,'$.taskId'),-length(?)-1)='/'||?
        OR instr(payload,'\\u0000')>0))) ORDER BY stream,seq`)
    .all(...(after===null?[]:[after]),value.taskId,address,shortId,address,shortId,shortId);
}
// 후보 줄은 작업·우편 영역 전체를 훑어 찾으므로 쓰기 잠금을 잡기 전에 찾아 둔다. 원장 줄은 고치거나 지울 수 없어,
// 잠금 안에서는 그 뒤에 붙은 줄에서만 후보를 더 찾아 같은 순서(stream·seq)로 합친다. 처음부터 찾은 것과 같다.
// 이어 볼 수 없거나(DB 교체·번호 역전·너무 많은 새 줄) 옛 원장(ledger.jsonl)에 줄이 붙었으면 잠금 안에서 처음부터 다시 찾는다.
// 원장이 10배면 잠금 밖의 찾기가 10배고, 잠금 안은 그 사이 붙은 줄 수에 비례한다.
// 이미 연 쓰기 거래 안에서 완료를 저장할 쪽은 거래를 열기 전에 이것을 불러 appendDomainLedger에 넘긴다(automatic-review.mjs).
export function prepareCandidates(entry,home) {
  if (entry?.kind !== 'done') return null;
  const value=JSON.parse(JSON.stringify({...entry}));
  if (!value.role || !validTask(value)) return null;
  let added=[];
  const find=prepareOutsideLock(home,()=>transaction(home,db=>completionCandidates(db,value),{readOnly:true}),
    {affects:(rows,{db,version})=>{
      if(rows.some(row=>row.stream==='ledger.jsonl'))return true;
      added=completionCandidates(db,value,version);
      return false;
    }});
  const read=()=>{
    added=[];
    const early=find();
    if(!added.length)return early;
    // 번호를 읽고 후보를 찾는 사이에 붙은 줄은 양쪽에 다 있다. 한 번만 센다.
    const rows=new Map([...early,...added].map(row=>[`${row.stream} ${row.seq}`,row]));
    return [...rows.values()].sort((a,b)=>a.stream===b.stream?a.seq-b.seq:a.stream<b.stream?-1:1);
  };
  return {read,taskId:value.taskId,executionKey:value.executionKey};
}

// prepared: 같은 작업 주소의 완료로 미리 찾아 둔 후보(prepareCandidates). 주소가 다르면 쓰지 않는다.
export function appendDomainLedger(entry,home,prepared=null) {
  assertWritable(home);
  fs.mkdirSync(home,{recursive:true,mode:0o700});
  const same=prepared&&prepared.taskId===entry.taskId&&prepared.executionKey===entry.executionKey;
  const candidates=same?prepared:prepareCandidates(entry,home);
  const write = db => {
    // 일반 사건 추가는 heads 세 행만 읽는다. 전체 이력 검증은 read/verify에 둔다.
    const state = {legacy:[],ordered:[]};
    const lastOrder = Math.max(0,...db.prepare("SELECT stream,payload FROM heads WHERE stream IN (?,?,?)").all(...Object.values(ledgerStreams)).map(row => {
      const value=JSON.parse(row.payload);validateDomainEvent(row.stream,value);return value._ledgerOrder;
    }));
    const value = JSON.parse(JSON.stringify({t:new Date().toISOString(),...entry}));
    if (own(value,'completionMailId') || value.systemGenerated === 'task-completion') throw new Error('완료 우편 연결은 done 저장이 생성합니다');
    if (own(value,'_ledgerOrder')) throw new Error('원장 저장 순번은 호출자가 지정할 수 없습니다');
    if (value.kind === 'dispatch') throw new Error('dispatch 직접 기록 금지: taskId가 있는 send로 기록하세요');
    value._ledgerOrder = lastOrder+1;
    if (value.kind === 'send') {
      value.mailId ??= randomUUID();
      if (mailIdExists(db,value.mailId))
        throw new Error('도메인 원장 중복 mailId');
      if (taskSend(value)) value.dispatchId = value.mailId;
    }
    if (value.kind === 'done' && value.role && validTask(value)) {
      const rows=candidates.read();
      state.legacy=rows.filter(row=>row.stream==='ledger.jsonl').map(row=>JSON.parse(row.payload));
      state.ordered=rows.filter(row=>row.stream!=='ledger.jsonl').map(row=>JSON.parse(row.payload)).sort((a,b)=>a._ledgerOrder-b._ledgerOrder);
    }
    const completion = completionFor(value,state,home);
    const stream = ledgerStreams[ledgerDomain(value.kind)];
    validateDomainEvent(stream,value);
    const dispatch = taskSend(value) ? dispatchFor(value) : null;
    if (dispatch) validateDomainEvent(ledgerStreams.tasks,dispatch);
    appendStream(home,stream,storeWatchRequestContext(db,value));
    if (dispatch) appendStream(home,ledgerStreams.tasks,dispatch);
    if (completion) { validateDomainEvent(ledgerStreams.mail,completion);appendStream(home,ledgerStreams.mail,completion); }
    return JSON.stringify(publicEvent(value));
  };
  return storageTransaction(home,write);
}

function publicEvent(value) {
  if (!value || typeof value !== 'object') return value;
  const {_ledgerOrder,...entry} = value;
  return entry;
}

// 완료 사건의 첫 줄만 인정하는 거르개. 호출마다 새로 만들어 쓴다(증분 투영은 영역마다 하나씩 들고 이어 쓴다).
// 확정 인계를 지나면 넘긴 역할의 그 실행은 다시 첫 완료부터 센다(규칙은 mail-routing.mjs createTransferReleases).
// 인계 줄이 없는 영역(작업 원장)은 푸는 일이 없다. 조회 캐시(ledger-view.mjs done_seen)도 영역마다 같은 규칙이다.
export function createUniqueDone() {
  const seen = createSeenCompletions();
  return entry => {
    seen.observe(entry);
    if (entry?.kind !== 'done' || !entry.role || !entry.taskId) return true;
    return seen.add(entry,JSON.stringify([entry.role,entry.taskId,entry.executionKey || '']));
  };
}
export function uniqueDone(rows) {
  return rows.filter(createUniqueDone());
}

// 영역(domain)별 투영 규칙. legacy(과거 원문)와 ordered(새 저장 순서)를 따로 받아 uniqueDone 앞 단계까지 만든다.
export function domainProjector(domain) {
  // 'mailbox'는 우편 영역에 세대 판정 근거(start·stop)를 원래 순서로 더한 조회다. 우편함 계산용이고 영역 표시는 'mail' 그대로다.
  const inDomain=kind => domain === 'mailbox' ? ledgerDomain(kind) === 'mail' || kind === 'start' || kind === 'stop' : ledgerDomain(kind) === domain;
  const mailDomain = domain === 'mail' || domain === 'mailbox';
  // 완료 우편이 없는 done도 넣는다. 원발령 판정(completionRequest)은 다른 역할·다른 저장소의 완료까지 세어 짧은 주소를 해석한다.
  // 빼면 전체 읽기에서 답이 온 질문이 우편함에서만 답 대기로 남는다(2026-12-24).
  const mailEvidence=value=>isMailTransfer(value)||value?.kind==='done';
  // 우편함 조회는 '알림이 실제로 들어간' 감시 사건(sent)의 최소 정보만 더한다. 감시기와 같은 넣은 시각(deliveredAt)·세대 판정을 하려는 것이다.
  const reminderSent=value=>domain==='mailbox'&&value?.kind==='watch-mail-reminder'&&value.action==='result'&&value.delivery==='sent'&&value.held!==true&&value.stage!=='escalate'&&value.mailId&&value.role;
  const slimReminder=({kind,t,mailId,role,action,delivery})=>({kind,t,mailId,role,action,delivery});
  return {
    legacy:rows => rows.flatMap(value => {
      if (!domain) return [value];
      if (domain === 'tasks' && taskSend(value || {})) {
        return [{...value,kind:'dispatch',legacy:true}];
      }
      return reminderSent(value) ? [slimReminder(value)] : inDomain(value?.kind) || mailDomain && mailEvidence(value) ? [value] : [];
    }),
    // 인계와 완료는 자기 영역에 한 번만 저장한다. 우편 조회에는 판정 근거를 원래 순서로 포함한다.
    rows:rows => rows.filter(value => domain ? inDomain(value.kind) || mailDomain && mailEvidence(value) || reminderSent(value) : value.kind !== 'dispatch')
      .map(value => reminderSent(value) ? slimReminder(value) : publicEvent(value)),
  };
}

export const legacyCorrupt = legacy => legacy.some(row=>!row || typeof row.kind!=='string' || row.broken);
// 과거 원문을 거르거나 중복 완료를 접은 조회 결과에서는 손상 줄이 사라져 legacyCorrupt로 알 수 없다.
// 읽을 때 원본에서 한 번 판정해 결과 배열에 붙여 두고, 우편함과 같은 거절이 필요한 곳이 배열을 훑지 않고 묻는다.
const legacyFlags = new WeakMap();
export const markLegacy = (entries,corrupt) => { legacyFlags.set(entries,corrupt); return entries; };
export function hasLegacyCorrupt(entries) {
  // 표지가 없는 배열(부르는 쪽이 직접 준 원장)은 배열 자체를 본다.
  if (!legacyFlags.has(entries)) legacyFlags.set(entries,legacyCorrupt(entries));
  return legacyFlags.get(entries);
}

export function projectLedger(state,domain) {
  if (domain && legacyCorrupt(state.legacy)) throw new Error('과거 원장 손상: 도메인 조회 불가');
  const project = domainProjector(domain);
  return uniqueDone([...project.legacy(state.legacy),...project.rows(state.ordered)]);
}
