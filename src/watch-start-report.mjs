import {watchScopeFacts} from './watch-scope-facts.mjs';
import {watchCardEntries, watchLedgerFold, watchLedgerHandle} from './watch-ledger-handle.mjs';
import {startReportSettled} from './watch-cycle-folds.mjs';
import {doneEvidence} from './done-evidence.mjs';
import {taskIdentity,taskConnectionError} from './task-identity.mjs';
import {workEntries,effectiveCardRole} from './handover-state.mjs';
// 같은 발령(카드·담당·전달 시각)의 시작보고누락 경보가 한 번 울리고 해소(또는 감시제외)됐으면 다시 만들지 않는다.
// 아직 해소되지 않은 경보는 seedAlertState가 복원하므로 여기서 막지 않는다(막으면 즉시 해소 편지가 나간다).
// 감시기를 다시 띄울 때마다 며칠 지난 발령으로 같은 경보를 또 보내던 잡음(2026-09-12 실측)을 막는다.
// 원장이 10배여도 감시는 시작 보고 경보와 배정 카드에 해당하는 상태만 읽는다.
export function alertedStartReports(entries){
 const saved = watchLedgerFold(entries, 'startAlerts');
 if (saved) return new Set([...saved].filter(([, resolved]) => resolved).map(([id]) => id));
 const latest=new Map();
 for(const e of watchLedgerHandle(entries)?.kind(['alert'])??entries??[])if(e?.kind==='alert'&&typeof e.id==='string'&&e.id.startsWith('start-report:'))latest.set(e.id,e);
 return new Set([...latest.values()].filter(startReportSettled).map(e=>e.id));
}
// states: 감시기가 이번 실행에서 관찰한 세션 상태(unchangedMs). 새 경보는 화면이 유예 시간만큼 멈춰 있을 때만 만든다.
// active: 이미 울려서 살아 있는 경보 id. 재시작 뒤 복원된 경보는 화면 관찰이 다시 쌓이기 전이라도 조건이 남아 있으면 유지한다.
// 발령 후 경과 시간만으로는 알리지 않는다 — 검수자가 한창 작업 중인데 시작 보고가 없다고 알리던 오경보(2026-09-12)를 막는다.
export function assessMissingStartReports(cards,entries,observations,now,graceMs,{states=null,alerted=null,active=null,hookHome=null}={}){
 const identity = taskIdentity(cards);
 const facts = watchLedgerHandle(entries)?.facts.mailboxTask ? null : watchScopeFacts(entries, cards);
 const pending = new Map();
 if (!facts) {
   // 저장한 사실을 못 쓰는 경우(우편 방식 발령 기록이 있는 원장): 배정된 카드를 가리키는 사건과 인계만 읽는다.
   // 원장이 10배면 인계 건수와 그 카드들의 사건 수만큼 는다(전체 순회가 아니다).
   entries = identity.project(watchCardEntries(entries, cards.filter(card => card.status === 'assigned')));
   for (const e of workEntries(entries)) {
     if (!e.role || !e.taskId || taskConnectionError(e)) continue;
     const key = e.role + '\0' + e.taskId;
     if (e.kind === 'send') pending.set(key, e);
     if (e.kind === 'done') pending.delete(key);
   }
 }
 const alerts=[];
 for(const card of cards){
  if (card.status !== 'assigned') continue;
  const fact = facts?.cards.get(card);
  const c = {...card, role:fact ? fact.role : effectiveCardRole(card, entries, identity)};
  if(!c.role)continue;
  const sent = fact ? fact.sent : pending.get(c.role+'\0'+identity.taskIdFor(c));
  const at = Date.parse(sent?.t);
  // 인계된 카드는 후임이 이어받은 시각부터 센다. 인계 시각을 모르면(null) 발령 시각부터 센다.
  const owned = Date.parse(sent?.ownedAt), since = owned >= at ? owned : at;
  if (!Number.isFinite(at) || now-since < graceMs) continue;
  // 발령 뒤 착수 보고: 지금 담당의 것이거나, 인계 전에 남긴 선임의 것이다(이어받은 일은 이미 시작됐다).
  // 착수한 뒤 온 보충 글(startReportAt)은 발령 시각을 뒤로 밀지만 착수는 그대로다. 그 보고 시각부터 인정한다.
  const known = Date.parse(sent.startReportAt), base = known <= at ? known : at;
  const reported = Date.parse(c.activityAt);
  if (['running','waiting'].includes(c.activity) && reported >= base && reported <= now
    && (c.activityRole === c.role || reported <= owned)) continue;
  const seen=observations.get('kadan-'+c.role);
  if(!seen?.alive||seen.expectedPid!=null&&String(seen.pid)!==String(seen.expectedPid))continue;
  // 완료 증거는 감시기 완료 판정과 같은 함수로 본다(그 발령 이후·그 카드, 훅 우선 + 화면의 새 마커).
  // 관찰에 발령 목록이 없는 옛 호출은 이 발령(send)을 기준으로 삼는다.
  const dispatch=seen.completionDispatches?seen.completionDispatches.get(c.key):sent;
  if(dispatch&&doneEvidence({dispatches:new Map([[c.key,dispatch]]),screen:seen.screen,home:hookHome,
   role:c.role,taskKey:id=>identity.resolve(id).key}).marker)continue;
  const id=`start-report:${c.key}:${c.role}:${sent.t}`;
  // 화면을 못 읽은 순회에는 새로 열지 않고, 이미 연 경보는 그대로 둔다(닫으면 alerted에 걸려 다시 열리지 않는다).
  if(!active?.has(id)){
   if(seen.digest==null||seen.screenMissed)continue;
   if(states&&(states.get('kadan-'+c.role)?.unchangedMs??0)<graceMs)continue;
   if(alerted?.has(id))continue;
  }
  alerts.push({id,kind:'시작보고누락',role:c.role,session:'kadan-'+c.role,taskId:identity.taskIdFor(c),level:'AMBER',sentAt:sent.t,waitMinutes:Math.floor((now-since)/60000)});
 }
 return alerts;
}
