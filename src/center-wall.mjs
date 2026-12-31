import {operationsFlowSummaries} from './operations-flow.mjs';
import {importPreset, exportPreset, parseExportText, MAX_UPLOAD_BYTES, EXPORT_FORMAT, EXPORT_VERSION} from './runner-export.mjs';
import {hydrateCardBody} from './dashboard-card-body.mjs';
import {hydrateHistory} from './dashboard-card-history.mjs';
import {WorkStore} from './work-store.mjs';
import {wallCache,nextTimeBoundary,TIME_DEPENDENT_MAX_AGE_MS} from './wall-snapshot-cache.mjs';
import {renderOperationsFlow,operationsFlowStyle,operationsFlowScript} from './operations-flow-view.mjs';
import {workDashboardModel,renderWorkDetail,renderWorkCreate,workDashboardStyle} from './work-dashboard.mjs';
import {uiFoundationStyle} from './ui-foundation.mjs';
import {activityGuide,activityGuideStyle} from './activity-guide.mjs';
import {watchOverviewStyle} from './watch-overview-wall.mjs';
import {buildHumanBrief} from './human-brief.mjs';
import {renderDashboardWorkspace,renderWorkspaceDetail} from './dashboard-workspace.mjs';
import {activeHierarchyPath,readActiveHierarchy,readHierarchyAt} from './hierarchy-register.mjs';
import {nearestSuper,superProfiles} from './super-role.mjs';
import {dashboardWorkspaceStyle,dashboardMobileStyle} from './dashboard-workspace-style.mjs';
import {dashboardWorkspaceScript} from './dashboard-workspace-client.mjs';
import {cardCloseQuery} from './work-card-close.mjs';
import {dashboardStyle} from './dashboard-home.mjs';
import {renderDashboardStatus,dashboardStatusStyle} from './dashboard-status.mjs';
import {statusPaletteCss} from './board-progress.mjs';
import {decisionCommand,DecisionStore,withoutAuditFields} from './decisions.mjs';
import {tokenEquals} from './remote-access.mjs';
import {mailboxLetters,countWaitingReplies} from './mailbox-state.mjs';
import {applyTheme,themeToggleHtml,themeToggleStyle,themeToggleScript} from './theme.mjs';
import {renderDecisions,renderActivity,decisionStyle,decisionScript} from './decision-wall.mjs';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { CardStore } from './card-store.mjs';
import {statusLabel} from './status-labels.mjs';
import {appendLedger,readRecoveryLedger} from './ledger.mjs';
import {effectiveTurnOwnership,effectiveWorkOwner} from './handover-state.mjs';
import {dashFact} from './dashboard-state-store.mjs';
import {previewAfterSettingsChange,settingsBefore} from './relaunch-preview.mjs';
import {addPreset,changedRunnerFields,editFallback,readSettings,removePreset,removeRunnerModel,renamePreset,seniorList,setActivePreset,setFallback,setFavorites,setRole,setSeniors,setRunner,setRunnerModel} from './runner-settings.mjs';
import {listRunnerModels} from './runner-model-list.mjs';
import {saveMachine} from './runner-machine.mjs';
import {slotHome} from './runner-slots.mjs';
import {compareState, setCompare} from './runner-compare.mjs';
import {setIdleHours} from './idle-roles-setting.mjs';
import {compareReport} from './compare-report.mjs';
import {refreshWorkStatusInBackground} from './work-status-refresh.mjs';
import {announceAnswerInBackground} from './decision-answer-notice.mjs';
import {renderRunnerSettings,runnerSettingsStyle} from './runner-settings-wall.mjs';
import {sessionName} from './cli-basics.mjs';
import {floor} from './floor.mjs';
import {autopilotState} from './autopilot.mjs';
import {listRepos, setRepoPolicy, AutopilotRepoPolicyError, autopilotRepoHttpMessage} from './autopilot-repo-policy.mjs';
import {createOriginReader} from './git-origins.mjs';
export const htmlEscape=x=>String(x??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;');
const e=htmlEscape;
// 상태 이름은 status-labels 한 곳에서 가져온다(2026-10-05 [kyle]).
const label=statusLabel;
const stamp=x=>x?new Date(x).toLocaleString('ko-KR',{timeZone:'Asia/Seoul',hour12:false}):'모름';
const pill=x=>`<span class="state ${e(x)}">${e(label(x))}</span>`;
// 업무 목록 계산은 원장 조회를 포함해 약 1초 걸린다(2026-09-25 실측). 같은 공통 수집으로 여러 번 그릴 때는 한 번만 계산하고,
// 수집이 바뀌면(새 객체) 새로 계산한다. 감시 서버는 미리 수집할 때 이것까지 해 둔다.
const worksBySnapshot=new WeakMap();
const registeredBySnapshot=new WeakMap();
export function registeredCenterWorks(snapshot){
 const hit=registeredBySnapshot.get(snapshot);if(hit)return hit;
 let works=snapshot.home?[]:null,workError=null;
 if(snapshot.home)try{
  if(snapshot.registeredWorkError)throw new Error(snapshot.registeredWorkError);
  works=snapshot.registeredWorks??new WorkStore(snapshot.home).list();
 }catch(error){works=null;workError=error.message;}
 const value={works,workError};registeredBySnapshot.set(snapshot,value);return value;
}
export function prepareCenterWall(snapshot){
 if(!snapshot||typeof snapshot!=='object')return {works:null,workError:null};
 const hit=worksBySnapshot.get(snapshot);if(hit)return hit;
 // 상태표 사실로 수집한 snapshot(ledger)이면 업무 우편을 연결 칸으로 고르고 원장 배열·원장 상태를 쓰지 않는다
 // (운영 흐름 재료는 수집 때 읽어 둔 snapshot.operationsInputs).
 const {centerError,entries=[],home,ledgerState,ledger=null}=snapshot,center=centerError?null:snapshot.center;
 let {works,workError}=registeredCenterWorks(snapshot);
 // 카드 상태 키(snapshot.centerKey)가 같으면 업무 목록 계산(약 2.3초)도 같다. 키가 없으면(저장소 없는 홈·시험) 매번 계산한다.
 let builtAt=0;
 const compute=()=>{builtAt=Date.now();if(snapshot.operationsInputsError)throw new Error(snapshot.operationsInputsError);
  return workDashboardModel(works,center,entries,
  operationsFlowSummaries(home,works,{ledgerState:ledgerState??undefined,cards:center?.cards,
   inputs:snapshot.operationsInputs}),ledger);};
 const modelKey = center && snapshot.centerKey ? snapshot.workModelKey ?? snapshot.centerKey : null;
 if(works)try{works=wallCache.memo('works-model',modelKey,compute,{maxAge:TIME_DEPENDENT_MAX_AGE_MS,boundary:()=>nextTimeBoundary(center?.cards,builtAt)})}catch(error){works=null;workError=error.message;}
 const value={works,workError};worksBySnapshot.set(snapshot,value);return value;
}
export function renderCenterWall(snapshot, {token='',url=new URL('http://localhost')}={}) {
 let {center,centerError,collectedAt,error,resources,decisions=[],decisionError=null,
  decisionWarning=null,entries=[],ledgerLines=0,home,runtime}=snapshot;
 if(centerError)center=null;
 const briefs=buildHumanBrief(center,home,snapshot.briefInputs);
 // 위 메뉴의 우편함 배지: 답을 기다리는 질문 수(모든 역할). 원장을 못 읽으면 0이 아니라 모름.
 let waitingQuestions=null;
 try{if(ledgerLines!==null)waitingQuestions=countWaitingReplies(mailboxLetters(entries));}catch{waitingQuestions=null;}
 const {works,workError}=prepareCenterWall(snapshot);
 const workDetail=w=>renderWorkDetail(w,{token,center,models:works||[],home,url});
 // 관계도에 쓰는 직속 상위. 읽기 실패는 모름(null)으로 두고 화면이 담당별 묶음으로 내려간다.
 const hierarchy=home?readActiveHierarchy(entries):null;
 const options=(values,current)=>values.map(([value,name])=>`<option value="${e(value)}"${current===value?' selected':''}>${e(name)}</option>`).join('');
 const hidden=c=>`<input type="hidden" name="token" value="${e(token)}"><input type="hidden" name="key" value="${e(c.key)}"><input type="hidden" name="revision" value="${c.revision}">`;
 const management=c=>`<form method="post" action="/cards/update" class="edit">${hidden(c)}<h3>기록 남기기</h3><label>기록 종류<select name="noteKind">${options([['decision','내부 판단'],['question','감독에게 질문'],['answer','내부 답변']], 'decision')}</select></label><label>현재 차례 변경 (바꿀 때만 입력)<input name="turnOwner" maxlength="160" placeholder="예: 제품-감독 · 검수자 · 사용자"><small>이 카드에서 다음에 행동할 사람입니다. 기록만 남기며 메시지를 보내지는 않습니다.</small></label><label>변경 이유 / 기록 내용 (상태를 바꿀 때는 이유를 적어주세요)<textarea name="note" required rows="3"></textarea></label>
 <details><summary>카드 구체화 · 상태 변경</summary><label>카드 종류<select name="workType">${options([['execution','실행 작업'],['coordination','관리·조율']],c.workType||'execution')}</select></label><label>티키타카 묶음 ID<input name="rallyId" value="${e(c.rallyId)}" placeholder="예: product-tags"></label><label>묶음 제목<input name="rallyTitle" value="${e(c.rallyTitle)}"></label><label>라운드 (조사는 0)<input name="rallyRound" type="number" min="0" max="999" value="${e(c.rallyRound)}"></label><label>연결 단계<select name="rallyStep">${options([['','미연결'],['implementation','구현'],['fix','수정'],['review','검수'],['research','관련 조사']],c.rallyStep||'')}</select></label><label>제목<input name="title" value="${e(c.title)}" required></label><label>상태<select name="status">${options(['draft','ready','archived','assigned','hold','done','cancelled','superseded'].map(s=>[s,label(s)]),c.status)}</select></label><label>대체된 후속 카드<input name="replacedBy" value="${e(c.replacedBy)}" placeholder="저장소/후속카드"></label><label>이어받은 업무·설명 (후속 카드가 하나가 아닐 때)<input name="replacedByText" value="${e(c.replacedByText)}" placeholder="예: 9월 개편(9/29 운영 반영)으로 끝남"></label><label>현재 상태 이유 (보완할 때 입력)<textarea name="statusReason" rows="2" placeholder="비워두면 상태 전환 때 적은 변경 이유를 사용합니다"></textarea></label><label>후속 담당<input name="resolutionOwner" value="${e(c.resolutionOwner)}" placeholder="예: 제품-감독"></label><label>다음 행동·해소 조건<textarea name="nextAction" rows="2">${e(c.nextAction)}</textarea></label><label>허용한 작업 범위<textarea name="scope" rows="3">${e(c.scope)}</textarea></label><label>판 이름<input name="board" value="${e(c.board)}"></label><label>담당 역할<input name="role" value="${e(c.role)}"></label></details><button>저장</button><p class="muted">저장은 기록만 남깁니다. 우편 발송이나 실행 재개는 하지 않습니다.</p></form>`;
 const detail=c=>{
  c=hydrateHistory(hydrateCardBody(c),home);
  const parent=works?.find(w=>w.executions.some(x=>x.key===c.key));
  const html=renderWorkspaceDetail(c,{brief:briefs?.get(c.key),center,decisions,decisionError,form:management(c),collectedAt,entries,home,url});
  return parent?html.replace('<header>',`<p class="bw-parent-link">업무 ${`<a data-card-key="${e(parent.key)}" href="?card=${encodeURIComponent(parent.key)}#detail">${e(parent.title)}</a>`} · 이 화면은 업무 안의 실행입니다.</p><header>`):html;
 };
 // 카드 상세만 요청하면(partial=detail) 페이지 나머지(현황·기록·우편함 등)를 그리지 않고 상세 article만 돌려준다.
 // 2026-09-24 UX 3차: 카드를 누를 때마다 2.5MB 페이지 전체를 받아 상세만 떼어 썼다. 화면 스크립트는 받은 뒤 처리가 같다.
 if(url.searchParams.get('partial')==='detail'){
  const key=url.searchParams.get('card')||'';
  const work=works?.find(w=>w.key===key||'work:'+w.key===key);
  const card=work?null:center?.cards.find(c=>c.key===key);
  return work?workDetail(work):card?detail(card):`<article id="detail" data-key=""><p role="alert">카드를 찾을 수 없습니다: ${e(key)}</p></article>`;
 }
 return applyTheme(`<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>카단 · 카드와 작업</title><style>
 *{box-sizing:border-box}body{margin:0}a{color:#176849;text-underline-offset:3px}a:hover{text-decoration-thickness:2px}input,select,textarea{border:1px solid #acb7af;border-radius:5px;padding:8px;background:white;color:#202824}textarea{resize:vertical;width:100%}:focus-visible{outline:3px solid #b07712;outline-offset:3px}header.top{background:#fff;border-bottom:1px solid #d8ded8;padding:22px 32px;display:flex;gap:16px;align-items:center;justify-content:space-between}h1{margin:0;font-size:23px}h2{font-size:18px;margin:0 0 15px}h3{font-size:15px;margin:22px 0 10px}p{margin:8px 0}.muted,small,dt{color:#5e6b62}nav{display:flex;gap:18px;flex-wrap:wrap}main{max-width:1480px;margin:24px auto;padding:0 28px}.stats{display:flex;gap:25px;flex-wrap:wrap;padding:16px 0 24px}.stats strong{font-size:24px;display:block}.panel,.card-detail{background:white;border:1px solid #d8ded8;border-radius:9px;padding:22px;margin-bottom:20px}.toolbar{display:flex;gap:12px;align-items:end;flex-wrap:wrap;margin-bottom:18px}label{display:flex;flex-direction:column;gap:5px}input[name=q]{min-width:230px}.scroll{overflow:auto}table{border-collapse:collapse;width:100%;text-align:left}th{color:#5e6b62;font-weight:500;font-size:12px;border-bottom:1px solid #bfc8c1;white-space:nowrap}th,td{padding:12px 10px;vertical-align:top}td{border-bottom:1px solid #e6eae5}td:first-child{min-width:220px}.state{display:inline-block;padding:2px 7px;border-radius:4px;background:#edf0ed;white-space:normal;overflow-wrap:anywhere;font-size:12px}.cols{display:grid;grid-template-columns:minmax(0,1.1fr) minmax(340px,1fr);gap:22px}.cols>*{min-width:0}details{margin:12px 0}summary{cursor:pointer;color:#245c44}pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:500px;overflow:auto;background:#f6f7f5;padding:16px;font-size:12px}dd{margin:0 0 9px;overflow-wrap:anywhere}.history{padding-left:22px}.history li{margin-bottom:18px}.history p{white-space:pre-wrap;overflow-wrap:anywhere}.history span{font-size:12px;color:#5e6b62}.edit{border-top:1px solid #d8ded8}.edit label{margin:10px 0}.error{background:#fff0d0;padding:18px;border:1px solid #b07712;border-radius:7px;margin-bottom:20px}.empty{padding:25px 0;color:#5e6b62}.row-title{font-weight:600;display:block}footer{color:#5e6b62;padding:12px 0 30px}@media(max-width:800px){header.top{padding:18px;display:block}nav{margin-top:12px}main{padding:0 14px;margin-top:14px}.panel,.card-detail{padding:16px}.cols{display:flex;flex-direction:column}.cols>.card-detail{order:-1}.toolbar label{flex:1;min-width:110px}.toolbar input{min-width:0;width:100%}.stats{gap:20px}.stats strong{font-size:21px}}@media(prefers-reduced-motion:reduce){*{scroll-behavior:auto}}

 [hidden]{display:none!important}.sidebar{position:fixed;inset:0 auto 0 0;width:218px;background:#fff;border-right:1px solid #d8ded8;padding:28px 18px;display:flex;flex-direction:column;z-index:5}.brand{font-size:27px;font-weight:750;text-decoration:none;color:#1b3025}.sidebar p{color:#667469;margin:0 0 30px}.sidebar nav{display:flex;flex-direction:column;gap:5px}.sidebar nav a{padding:11px 13px;border-radius:7px;color:#526359;text-decoration:none}.sidebar nav a.active{background:#e5f1e9;color:#155d42;font-weight:650}.sidebar small{margin-top:auto;padding:18px 12px;color:#6c7a70}.badge{background:#236e50;color:#fff;border-radius:10px;padding:0 6px;font-size:11px}.app-shell{margin-left:218px}.app-shell main{max-width:1440px}.board-progress{padding:22px 0;border-bottom:1px solid #e2e7e3}.board-progress:last-child{border-bottom:0}.board-heading{display:flex;align-items:baseline;gap:14px;flex-wrap:wrap;margin-bottom:12px}.board-heading strong{font-size:16px}.board-heading>span:last-child{margin-left:auto;font-size:12px}.progress-track{height:12px;border-radius:9px;overflow:hidden;display:flex;background:#edf0ed}.progress-track span{height:100%}.progress-legend{display:flex;gap:13px;flex-wrap:wrap;color:#5e6b62;font-size:12px;margin-top:9px}.progress-legend i{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:5px}#decisions form{display:grid;gap:12px;max-width:720px}#decisions article{padding:12px 0 24px}@media(max-width:800px){.sidebar{width:138px;padding:20px 9px}.sidebar .brand{font-size:22px}.sidebar nav a{padding:10px 8px;font-size:13px}.sidebar small{padding:8px}.app-shell{margin-left:138px}.board-heading>span:last-child{margin-left:0}.board-heading .muted{overflow-wrap:anywhere}.stats{gap:16px}.app-shell main{padding:0 10px}.panel,.card-detail{padding:12px}header.top{padding:16px 12px}h1{font-size:21px}.toolbar label{min-width:100%;}.scroll{max-width:100%}}
 .status-help{font-size:12px;margin:12px 0 0}.status-help summary{display:list-item;width:fit-content}.status-help[open]{background:#f6f8f5;border:1px solid #dce4dd;border-radius:6px;padding:12px}.status-help dl{margin:10px 0;display:grid;gap:7px}.status-help dl>div{display:grid;grid-template-columns:85px minmax(0,1fr);gap:8px}.status-help dt{font-weight:600}.status-help dd{margin:0}.status-help i{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:5px}.status-help p{color:#5e6b62}@media(max-width:600px){.status-help dl>div{grid-template-columns:1fr;gap:2px}}
 ${activityGuideStyle}
 .record-tabs{display:flex;gap:8px;margin-bottom:20px}
 ${watchOverviewStyle}
${statusPaletteCss}
${dashboardStyle}
 ${decisionStyle}
 ${themeToggleStyle}
 ${dashboardMobileStyle}
 ${dashboardStatusStyle}
${dashboardWorkspaceStyle}
 ${workDashboardStyle}
 ${uiFoundationStyle}
 ${runnerSettingsStyle}
 ${operationsFlowStyle}
 </style></head><body><div class="dw-shell"><header class="dw-top"><a class="dw-brand" href="#status">카단</a><span class="dw-sr" id="page-title">현황</span><nav aria-label="주 메뉴"><a href="#status" data-route="status">현황</a><a href="#dashboard" data-route="dashboard">작업</a><a href="#decisions" data-route="decisions">내 결정 <span class="dw-decision-count" aria-label="열린 사용자 결정 ${decisionError?'모름':decisions.filter(d=>d.status==='open').length+'건'}">${decisionError?'모름':decisions.filter(d=>d.status==='open').length}</span></a><a href="#mailbox" data-route="mailbox">우편함 <span class="dw-decision-count" aria-label="답을 기다리는 질문 ${waitingQuestions===null?'모름':waitingQuestions+'건'}" title="답을 기다리는 질문">${waitingQuestions===null?'모름':waitingQuestions}</span></a><a href="#ledger" data-route="ledger">기록</a></nav>${themeToggleHtml}<details class="dw-more"><summary>운영 메뉴</summary><nav aria-label="운영 메뉴">${[['sessions','담당자 세션'],['runner-settings','실행 모델'],['work-create','새 업무 만들기'],['create','별도 실행 등록']].map(([id,title])=>`<a href="#${id}" data-route="${id}">${title}</a>`).join('')}</nav></details></header><main>

 ${centerError||error?`<div class="error" role="alert">상태 모름: ${e(centerError||error)}</div>`:''}
 ${renderDashboardStatus({runtime,center,works,workError,decisions,decisionError,collectedAt,briefs,entries,ledgerLines})}
 ${renderDashboardWorkspace({center,briefs,centerError,url,detail,works,workError,workDetail,hierarchy})}
 ${renderDoneButOpen(center)}
 ${renderOperationsFlow()}
 ${renderWorkCreate(token)}
 ${renderDecisions(decisions,decisionError,token,url.searchParams.get('decisionAnswered'),decisionWarning)}
 ${renderRunnerSettings({home,entries,token,saved:url.searchParams.get('runnersSaved')})}
 <section class="panel" id="create" data-view="create"><h2>새 카드 만들기</h2><form method="post" action="/cards/create" class="edit"><input type="hidden" name="token" value="${e(token)}"><label>저장소 이름<input name="repo" required placeholder="my-repo"></label><label>저장소 절대경로<input name="repoPath" required></label><label>카드 ID<input name="id" required placeholder="card-product-search"></label><label>제목<input name="title" required></label><label>작업 내용<textarea name="body" rows="5" required></textarea></label><button>초안으로 저장</button></form></section>
 <section class="panel" id="sessions" data-view="sessions"><h2>담당자 세션</h2>${activityGuide('sessions')}${center&&!center.runtimeKnown?'<p role="alert">현재 세션 상태 모름</p>':''}<p class="muted">생존 여부와 카드 완료 여부는 별개입니다.</p><div class="scroll"><table><thead><tr><th>역할</th><th>생존</th><th>실행 도구 / 모델</th></tr></thead><tbody>${(center?.roles??[]).filter(r=>r.life.state==='alive').map(r=>`<tr><td>${e(r.role)}</td><td>${!center.runtimeKnown?'모름':r.life.pidState==='match'?'열려 있음':'PID 변경 — 확인 필요'}</td><td>${e([r.harness,r.model].filter(Boolean).join(' / ')||'모름')}</td></tr>`).join('')}</tbody></table></div></section>
 ${renderActivity({center,entries,ledgerLines,error,home},url)}
 <details class="panel" data-view="runs"><summary>중앙 카드에 연결되지 않은 실행 ${center?(center.unregistered??[]).length+'건':'모름'}</summary><p>등록 전의 과거 실행도 보존합니다. 같은 카드 ID가 여러 저장소에 있으면 자동 연결하지 않습니다.</p><div class="scroll"><table><thead><tr><th>카드 ID</th><th>역할</th><th>상태</th><th>기록 연결</th><th>판</th></tr></thead><tbody>${(center?.unregistered??[]).map(r=>`<tr><td>${e(r.taskId)}</td><td>${e(r.role)}</td><td>${pill(r.state)}</td><td title="${e(r.connectionReason||'')}">${e(r.connectionLabel||'중앙 카드 미등록')}</td><td>${e(r.board||'미분류')}</td></tr>`).join('')}</tbody></table></div></details>
 </main><footer><span>실행 코드 ${e(runtime?.commit||'모름')}${runtime?.dirty?' · 시작 시 미커밋 변경 있음':''} · 시작 ${e(stamp(runtime?.startedAt))}</span><strong class="dw-stale" id="dw-stale" hidden></strong><span id="dw-collected">수집 ${e(stamp(collectedAt))}</span><span id="dw-refresh-status" role="status">갱신 상태 확인 중</span><button type="button" data-refresh>새로 읽기</button></footer><script>
 ${dashboardWorkspaceScript}
 ${operationsFlowScript}
 ${decisionScript}
 ${themeToggleScript}
 </script></div></body></html>`);
}

// 실행 끝·카드 열림: 읽기 전용. 닫기는 감독이 명령으로 한다(한 카드에 실행이 여러 번 붙을 수 있어서).
export function renderDoneButOpen(center) {
 const rows=center?.doneButOpen;
 const command=c=>`kadan card update ${c.key} --revision ${c.revision} --status done --note "실행 완료 확정 뒤 카드 닫음"`;
 return `<details class="panel" id="done-but-open" data-view="dashboard"><summary>실행 끝·카드 열림 ${rows?rows.length+'장':'모름'}</summary><p class="muted">가장 최근 실행이 ok로 완료 확정됐는데 카드가 아직 작업대기·설계완료 상태입니다. 더 할 실행이 없으면 감독이 아래 명령으로 닫습니다. 다음에는 <code>kadan done &lt;역할&gt; &lt;카드id&gt; ok --close-card</code>로 한 번에 닫을 수 있습니다.</p><span class="copy-feedback muted" role="status"></span>${rows?rows.length?`<div class="scroll"><table><thead><tr><th>카드</th><th>역할</th><th>완료 확정</th><th>확정한 사람</th><th>닫는 명령</th></tr></thead><tbody>${rows.map(c=>`<tr><td><a data-card-key="${e(c.key)}" href="?card=${encodeURIComponent(c.key)}#detail">${e(c.key)}</a><small class="row-title">${e(c.title)} · ${e(label(c.status))}</small></td><td>${e(c.role)}</td><td>${e(stamp(c.doneAt))}</td><td>${e(c.doneBy)}</td><td><code>${e(command(c))}</code> <button type="button" class="copy-question" data-copy-label="명령" data-question="${e(command(c))}">복사</button></td></tr>`).join('')}</tbody></table></div>`:'<p class="empty">없음</p>':'<p role="alert">카드 상태 모름</p>'}</details>`;
}

// 대시보드의 '비서 켜기'(2026-10-06 [kyle]). 정해진 한 명령(kadan up --hidden)만 실행하고 요청에서 아무 값도 받지 않는다.
// 늘 창 없이(KADAN_WINDOW=none) 띄운다 — 로그인 자동 시작과 같은 방식이라 누가 띄운 대시보드든 결과가 같고, 로티를 앞으로
// 끌어오지 않는다. 카단의 숨김 금지는 로티 창 설정에서 감독이 무심코 숨기는 것을 막는 규칙이고, 이것은 사람이 누른 명시적 선택이다.
// 서버가 기다리는 동안 다른 화면을 계속 응답하도록 비동기로 실행하고, 화면 저장 대기(30초)보다 먼저 끝낸다.
// 사람이 누른 것이므로 대시보드 세션의 KADAN_ROLE을 비워 원장에 '사람'으로 남긴다.
export async function startSecretaryDefault({cli=fileURLToPath(new URL('./cli.mjs',import.meta.url)),env=process.env,run=promisify(execFile)}={}) {
 try {
  const {stdout}=await run(process.execPath,[cli,'up','--hidden'],{env:{...env,KADAN_ROLE:'',KADAN_WINDOW:'none',KADAN_WINDOW_FORCE:'1'},encoding:'utf8',timeout:28_000});
  return {output:String(stdout||'').trim().split('\n').slice(0,6).join('\n')};
 } catch(error) {
  throw new Error('비서를 켜지 못했다: '+String(error.stderr||error.message||'').trim().slice(-300));
 }
}

// 대시보드 '다시 띄우기'(2026-10-15 [kyle]). 화면은 restartRole을 프로세스 안에서 동기로 부르지 않고 CLI를 자식
// 프로세스로 불러 같은 검사(대화 확정·세대 대조·실행 중 보호)를 그대로 쓴다 — 동기 호출은 대시보드 응답을 멈춘다.
// --force는 화면에서 보내지 않는다 — 응답 중이라 끄지 않은 거절은 CLI 메시지 그대로 화면에 보이고, 강제는 터미널에서 사람이 한다(끝나지 않은 카드는 이제 거절 사유가 아니다).
// 사람이 누른 것이므로 KADAN_ROLE을 비워 원장에 '사람'으로 남긴다. 창 선택(KADAN_WINDOW)은 화면이 바꾸지 않고 기존 규칙을 따른다.
//
// 2라운드(2026-10-15 검수):
// - 화면 값(이유·세대 표시)은 인자가 아니라 환경변수로만 넘긴다. 인자로내면 이유가 '--force'·'--'일 때 공통 파서가
//   옵션으로 다시 읽어 보호가 풀렸다. parseFlags는 --이름=값 형태를 지원하지 않아(소스 확인) 환경변수를 택했다.
// - 화면 응답 상한(28초)과 자식 종료를 분리한다. 28초에 자식을 끊으면 stop만 남는 반쯤 끝난 상태가 실측됐다.
//   화면은 28초에 '진행 중'으로 답하고, 자식은 최종 상한 120초까지 돌게 한다. 120초 근거: 실측 왕복 1-2초의 60배
//   이상이고 검수가 주입한 60초 지연보다 길다. 이 상한은 영구 정지한 자식의 정리 장치이지 화면 응답이 아니다.
export async function restartRoleDefault({role,reason,expectPid,cli=fileURLToPath(new URL('./cli.mjs',import.meta.url)),env=process.env,run=promisify(execFile),responseTimeout=28_000}={}) {
 const settled=run(process.execPath,[cli,'restart',role],{env:{...env,KADAN_ROLE:'',KADAN_RESTART_REASON:reason,KADAN_RESTART_EXPECT_PID:String(expectPid),KADAN_RESTART_SCREEN_PID:String(process.pid)},encoding:'utf8',timeout:120_000}).then(
  ({stdout})=>({output:String(stdout||'').trim().split('\n').slice(0,6).join('\n')}),
  error=>{throw error.killed&&!error.stderr
   ?new Error('최종 상한 120초를 넘겨 자식을 중단했다 — 역할 상태와 회복 잠금을 확인하세요')
   // 거절 메시지는 CLI가 쓴 것을 그대로 보인다.
   :new Error(String(error.stderr||error.message||'').trim().slice(-300)||'다시 띄우지 못했다');});
 let timer;
 const limit=new Promise(resolve=>{timer=setTimeout(()=>resolve(true),responseTimeout);});
 let slow;
 // 먼저 끝나면(성공·거절) 상한 타이머를 끈다. 남으면 프로세스가 상한까지 끝나지 못한다.
 try{slow=await Promise.race([settled.then(()=>false),limit]);}finally{clearTimeout(timer);}
 if(slow){
  settled.catch(()=>{}); // 응답을 보낸 뒤의 성공·실패는 원장과 역할 상태로 확인한다(서버를 죽이지 않는다)
  return {pending:true,output:'아직 다시 띄우는 중입니다(28초를 넘겼습니다). 자식 프로세스는 계속 진행됩니다(최대 120초). 잠시 뒤 원장과 역할 상태를 확인하세요.'};
 }
 return settled;
}

// 대시보드 '슈퍼감독에게 묻기'(2026-10-07 [kyle]). 받는 사람은 서버가 관계표에서 정한다 — 유닛에서 직속 상위를 따라
// 올라가 처음 만나는 슈퍼감독(프로필 기준, super-role.mjs). 사슬이 없으면(관계표 밖) 비서. 요청이 받는 사람을 고르게 두면
// "아무 창에나 글을 붙이는" 통로가 되므로 받지 않는다. 관계표를 못 읽으면 추측하지 않고 거부한다.
export function askRecipient(unit, table, profiles = null) {
 if(!table)throw new Error('관계표를 읽을 수 없어 받는 사람을 확인하지 못했다');
 return nearestSuper(unit,table,profiles)??'비서';
}
// 받는 사람의 세션이 있는가: true·false·null(모름). 세션 목록 조회가 실패하면 모름이다 — 없다고 확인된 때만 질문을 막는다.
export function recipientAliveDefault(role) {
 try{return floor.list({strict:true}).some(s=>s.session===sessionName(role)&&s.alive!==false);}catch{return null;}
}
// 질문은 사용자 명의(KADAN_ROLE 비움)로 보낸다. 그래야 편지에 붙는 안내가 "사람 우편함으로 최종 답변" 명령을 적어 준다.
// --raw를 쓰지 않는다 — 그 안내가 답이 돌아오는 길이다.
export async function askDefault({to,message,cli=fileURLToPath(new URL('./cli.mjs',import.meta.url)),env=process.env,run=promisify(execFile)}={}) {
 try {
  const {stdout}=await run(process.execPath,[cli,'send',to,'--expect-reply',message],{env:{...env,KADAN_ROLE:''},encoding:'utf8',timeout:28_000});
  const out=String(stdout||'');
  return {to,mailId:out.match(/우편ID ([0-9a-f-]{8,})/)?.[1]??out.match(/"mailId":"([0-9a-f-]{8,})"/)?.[1]??null};
 } catch(error) {
  throw new Error('질문을 보내지 못했다: '+String(error.stderr||error.message||'').trim().slice(-300));
 }
}
export function askMessage({unit,text,context}) {
 return `[대시보드 질문 · ${unit}]\n${text}${context?`\n\n${context}`:''}\n\n이 편지는 사용자의 질문이다. 새 발령·승인이 아니다.`;
}

// 데이터가 10배면? 상태표의 관계표 경로 1건을 읽고 그 파일을 파싱한다(원장 크기와 무관, 상주 없음).
const activeHierarchy=home=>readHierarchyAt(dashFact(home,v=>v.lastHierarchyPath(),activeHierarchyPath));
// 저장 뒤 디스코드 업무 글을 맞추는 업무 동작. CLI(work-command.mjs STATUS_ACTIONS)와 같다.
const STATUS_ACTIONS=new Set(['update','execute','complete','cancel','reopen']);
const lastAutopilotOf=entries=>[...entries].reverse().find(e=>e?.kind==='autopilot')??null;

// 저장·실행을 받는 주소(POST). 서버(wall.mjs)가 없는 주소를 가를 때도 이 목록을 쓴다.
export const CENTER_POSTS=new Set([
 '/ask','/secretary/start','/roles/restart','/cards/update','/cards/create','/decisions/answer',
 '/runners/compare','/runners/set','/runners/preset-save','/runners/machine-save','/runners/preset',
 '/runners/fallback','/runners/favorite','/runners/preset-add','/runners/preset-rename','/runners/preset-remove',
 '/runners/preset-import','/runners/preset-export','/runners/runner','/runners/model-add','/runners/model-remove',
 '/runners/models-list','/runners/idle-hours','/api/autopilot/repos',
 ...['create','update','link','unlink','execute','mail','complete','cancel','reopen'].map(x=>'/works/'+x),
]);
export function createCenterHandler(home, {notify,startSecretary=startSecretaryDefault,ask=askDefault,restart=restartRoleDefault,hierarchy=()=>activeHierarchy(home),sessionAlive=recipientAliveDefault,
 refreshStatus=refreshWorkStatusInBackground,announceAnswer=announceAnswerInBackground,
 readOrigins=createOriginReader()}={}) {
 let listing=false;
 const token=randomBytes(24).toString('hex'),store=new CardStore(home),works=new WorkStore(home);
 return {token,async handle(req,res,url,cache={}) {
  if (req.method === 'GET' && ['/runners/compare', '/runners/compare-report'].includes(url.pathname)) {
   try {
    const result = url.pathname === '/runners/compare' ? compareState(home)
      : compareReport(home, {since: url.searchParams.get('since') ?? undefined,
        until: url.searchParams.get('until') ?? undefined});
    res.writeHead(200, {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store'});
    res.end(JSON.stringify(result));
   } catch (error) {
    res.writeHead(409, {'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store'});
    res.end(error.message);
   }
   return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/autopilot/repos') {
   try {
    // 업무에서는 주소와 저장소 경로만 쓴다. 고르는 업무가 없으므로 현재값만 훑는다(이력은 마지막 줄과 같은지만 본다).
    const list = [];
    works.listMatching(w => { list.push({key: w.key, repoPath: w.repoPath}); return false; });
    // git을 기다리는 동안 서버는 다른 요청에 답한다. 정책과 문서는 그 뒤에 읽는다: 먼저 읽으면, 기다리는 사이 저장한 정책이
    // 빠진 옛 목록이 응답 기억에 남는다. 업무는 먼저 읽을 수밖에 없어, 그 사이 만든 업무는 기억이 끝날 때까지(10초) 빠질 수 있다.
    const origins = await readOrigins(list.map(w => w.repoPath));
    const body = JSON.stringify(listRepos(home, list, {origin: p => origins.get(p) ?? null}));
    res.writeHead(200, {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store'});
    res.end(body);
    cache.remember?.(body, 'application/json; charset=utf-8'); // 오류(409)는 기억하지 않는다
   } catch (error) {
    res.writeHead(409, {'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store'});
    res.end(autopilotRepoHttpMessage(error));
   }
   return true;
  }
  if(req.method!=='POST'||!CENTER_POSTS.has(url.pathname))return false;
  const fail=(status,message)=>{res.writeHead(status,{'content-type':'text/plain; charset=utf-8','cache-control':'no-store'});res.end(message)};
  const saved=(location,result)=>{
   if(req.headers.accept?.includes('application/json')){res.writeHead(200,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});res.end(JSON.stringify({location,result}));}
   else {res.writeHead(303,{location,'cache-control':'no-store'});res.end();}
  };
  // 원격 요청은 wall.mjs가 /decisions/answer만 넘기고 https Origin도 이미 확인했다. 여기서 한 번 더 한 길로 좁힌다.
  if(req.kadanRemote===true&&url.pathname!=='/decisions/answer'){res.writeHead(405,{allow:'GET, HEAD'});res.end('원격은 조회만 지원합니다');return true;}
  if(req.kadanRemote!==true&&req.headers.origin&&req.headers.origin!==`http://${req.headers.host}`){fail(403,'다른 사이트에서 저장할 수 없습니다');return true;}
  if(req.headers['content-type']?.split(';')[0]!=='application/x-www-form-urlencoded'){fail(415,'폼 입력만 지원합니다');return true;}
  let bytes=0;const chunks=[];
  try {
   for await(const chunk of req){bytes+=chunk.length;if(bytes>1024*1024)throw new Error('입력이 너무 큽니다');chunks.push(chunk);}
   const f=Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')));
   // 원격은 결정 전용 token(없으면 null이라 항상 거부), 로컬은 쓰기 token. 서로의 token은 통하지 않는다.
   const expected=req.kadanRemote===true?req.kadanDecisionToken:token;
   if(!tokenEquals(f.token,expected)){fail(403,'화면을 새로 읽은 뒤 저장하세요');return true;}
   if(url.pathname==='/api/autopilot/repos'){
    // 이 경로의 오류 문구는 공통 catch로 넘기지 않고 여기서 정한다(error.message는 내보내지 않음).
    try{
     // Autopilot이 켜진 동안은 거절한다: 역할 세션이 curl로 대시보드를 거쳐 CLI 거절(autopilot-guard)을 우회하는 길을 막는다.
     // 데이터가 10배면? 상태표의 마지막 autopilot 1건만 읽는다(원장 크기와 무관). autopilotState는 마지막 autopilot만 본다.
     const lastAutopilot=dashFact(home,v=>v.lastAutopilot(),lastAutopilotOf);
     const autopilotNow=autopilotState(lastAutopilot?[lastAutopilot]:[],Date.now());
     if(autopilotNow.on)throw new AutopilotRepoPolicyError('Autopilot이 켜진 동안은 바꿀 수 없음');
     const saved_=setRepoPolicy(home,{repo:String(f.repo||''),deployBranch:String(f.deployBranch||''),nightMerge:String(f.nightMerge||''),by:'사람',record:entry=>appendLedger(entry,home)});
     saved('/',{repo:saved_.repo,deployBranch:saved_.deployBranch,nightMerge:saved_.nightMerge});
    }catch(error){fail(409,autopilotRepoHttpMessage(error))}
    return true;
   }
   if(url.pathname==='/secretary/start'){saved('/#status',await startSecretary());return true;}
   if(url.pathname==='/roles/restart'){
    const role=String(f.role||''),reason=String(f.reason||'').trim(),expectPid=String(f.expectPid||'').trim();
    if(!/^[\p{L}\p{N}_-]+$/u.test(role))throw new Error('다시 띄울 역할 이름이 올바르지 않다');
    if(!reason)throw new Error('다시 띄우는 이유를 적어 주세요');
    if(!/^\d+$/.test(expectPid))throw new Error('이 역할의 지금 세대 표시(pane PID 숫자)가 없다 — 화면을 새로 읽은 뒤 다시 시도하세요');
    // 감시기·대시보드는 화면에서 다시 띄우지 않는다: 대시보드가 자기 세션을 끄면 이 요청을 처리하던 프로세스도 같이 죽는다(2026-11-11 검수). 터미널의 `kadan restart <대상>`만 쓴다.
    if(role==='watch'||role==='대시보드')throw new Error(`화면에서는 감시기·대시보드를 다시 띄울 수 없습니다 — 대시보드가 자기 자신을 끄게 됩니다. 터미널에서 \`kadan restart ${role}\`를 치세요`);
    // 별칭('-역할'·'역할-' 등)은 같은 세션을 가리켜도 거절한다 — 최근 시작이 기록한 정확한 이름만 받는다(2026-10-15 2라운드).
    // 데이터가 10배면? 상태표의 그 세션 마지막 start 1건만 읽는다.
    const session=sessionName(role);
    const latest=dashFact(home,v=>v.sessionStart(session),
      entries=>entries.findLast(x=>x.kind==='start'&&x.session===session));
    if(!latest||latest.role!==role)throw new Error('역할 이름이 최근 시작 기록과 다르다 — 목록을 새로 읽고 정확한 이름으로 다시 시도하세요');
    saved('/#runner-settings',await restart({role,reason,expectPid}));return true;
   }
   if(url.pathname==='/ask'){
    const unit=String(f.unit||''),text=String(f.text||'').trim(),context=String(f.context||'').trim();
    if(!/^[\p{L}\p{N}_-]+$/u.test(unit))throw new Error('물을 유닛 이름이 올바르지 않다');
    if(!text)throw new Error('물어볼 내용을 적어 주세요');
    if(text.length>4000||context.length>2000)throw new Error('질문이 너무 길다(본문 4000자·유닛 정보 2000자 이하)');
    // 데이터가 10배면? 역할 수만큼의 start만 읽는다.
    let profiles=null;try{profiles=dashFact(home,v=>v.roleProfiles(),superProfiles);}catch{}
    const to=askRecipient(unit,hierarchy(),profiles);
    // 받을 세션이 없다고 확인되면 보내지 않는다 — 꺼진 역할의 우편함에 쌓이기만 하고 답이 오지 않는다(2026-11-26 [kyle]).
    // 세션 상태를 모르면(조회 실패) 막지 않는다. 기준은 고른 유닛이 아니라 실제 받는 사람이다.
    let alive=null;try{alive=sessionAlive(to);}catch{}
    if(alive===false)throw new Error(`꺼져 있음 — 받을 세션 없음: ${to}`);
    saved('/#strategy-map',await ask({to,message:askMessage({unit,text,context})}));return true;
   }
   if(url.pathname==='/decisions/answer') {
     const result=req.kadanRemote===true?new DecisionStore(home,{notify,announceAnswer}).answer(f.id,{revision:f.revision,text:f.text,choice:f.choice,remote:req.kadanAnswerAudit},'사람')
      :decisionCommand(['answer',f.id],{revision:f.revision,text:f.text,choice:f.choice},{home,by:'사람',notify,announceAnswer});
     // 답한 결정은 접힌 '이전 결정' 안으로 옮겨진다. 그 조각 주소로 가면 브라우저가 접힘을 펼치므로 결정 영역 맨 위로 보낸다.
     saved('/?decisionAnswered='+encodeURIComponent(f.id)+'#decisions',withoutAuditFields(result));return true;
   }
   if(url.pathname.startsWith('/runners/')){
    const meta={revision:f.revision,by:'사람',reason:f.reason,record:entry=>appendLedger(entry,home)};
    if (url.pathname === '/runners/compare') {
     if (!['on', 'off'].includes(f.mode)) throw new Error('비교 모드는 on 또는 off');
     const next = setCompare(home, {enabled: f.mode === 'on',
      presets: f.presets ? JSON.parse(f.presets) : undefined, ...meta});
     saved('/#runner-settings', {revision: next.revision});
     return true;
    }
    if(url.pathname==='/runners/models-list'){
     // 실행기가 주는 모델 목록 불러오기: 설정·원장에 쓰지 않으므로 revision·이유가 없다. 토큰을 통과한 POST만 명령을 돌리고, 동시에 하나만 돈다.
     if(listing)throw new Error('이미 목록을 불러오는 중이다');
     listing=true;
     try{const result=await listRunnerModels(home,f.runner);res.writeHead(200,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});res.end(JSON.stringify({location:'',result}));}
     finally{listing=false;}
     return true;
    }
    if(url.pathname==='/runners/preset-export'){
     // 내려받기: 설정·원장은 읽기만 한다(revision·이유 없음). CLI export와 같은 exportPreset이라 금지 패턴 검사도 같다.
     const out=exportPreset(home,{name:f.preset});
     res.writeHead(200,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
     res.end(JSON.stringify({location:'',result:{filename:`kadan-preset-${out.preset.name.replaceAll('/','_')}.json`,text:JSON.stringify(out,null,2)+'\n'}}));
     return true;
    }
    const fallback=()=>{
     // 버튼 값은 add 또는 remove:N·up:N·down:N. 목록은 저장 직전 설정에서 읽고, revision 대조는 공통 경로가 한다.
     const [op,index]=String(f.op??'').split(':');
     if(op==='add'&&!f.model)throw new Error('추가할 모델을 고르세요');
     const current=readSettings(home);
     if(!current)throw new Error('실행 모델 설정이 없다 — kadan runners init 먼저');
     // 고칠 목록은 그 자리의 집에서 읽는다: machine 칸이 있으면 다섯 자리는 기계 공통 목록, 없으면 지금처럼 활성 프리셋(runner-slots.mjs).
     // 프리셋에 남은 옛 목록을 고쳐 machine에 쓰지 않게 한다. 저장도 같은 갈래로 간다(setSeniors·setFallback).
     const slot=slotHome(current,f.role);
     // 시니어는 폴백이 아니라 등록 목록(최대 2명)이다. 같은 추가·삭제·위로·아래로 조작을 쓰되 senior 칸에 저장한다.
     const items=editFallback(f.role==='senior'?seniorList(slot.roles.senior):slot.fallback[f.role]??[],{op,index,item:{runner:f.runner,model:f.model,effort:f.effort||undefined}});
     if(f.role==='senior')return setSeniors(home,{items,...meta});
     return setFallback(home,{role:f.role,items,...meta});
    };
    // 즐겨찾기도 폴백과 같은 한 번 조작(add·remove:N)이다. 목록은 저장 직전 설정에서 읽는다.
    const favorite=()=>{
     const [op,index]=String(f.op??'').split(':');
     if(!['add','remove'].includes(op))throw new Error(`알 수 없는 즐겨찾기 조작: ${f.op??''}`);
     if(op==='add'&&!f.model)throw new Error('즐겨찾기에 넣을 모델을 고르세요');
     const current=readSettings(home);
     if(!current)throw new Error('실행 모델 설정이 없다 — kadan runners init 먼저');
     let items;try{items=editFallback(current.favorites??[],{op,index,item:{runner:f.runner,model:f.model,effort:f.effort||undefined}});}catch(error){throw new Error(error.message.replace('폴백','즐겨찾기'));}
     return setFavorites(home,{items,...meta});
    };
    // newOnly=1은 '새 이름만'이다: 같은 이름이 이미 있으면 서버가 설정 잠금 안에서 거절한다. 칸이 없으면 기존처럼 강도 목록을 교체한다.
    const modelAdd=()=>{
     if(f.newOnly!==undefined&&f.newOnly!==''&&f.newOnly!=='1')throw new Error('새 이름만 값이 올바르지 않다');
     return setRunnerModel(home,{runner:f.runner,model:f.model,efforts:f.efforts,newOnly:f.newOnly==='1',...meta});
    };
    // 표 편집: 화면이 보낸 칸 중 지금 값과 같은 것은 버리고, 바뀐 칸만 공통 함수(setRunner)로 저장한다.
    // newOnly=1(새 실행기 추가)은 비교 없이 넘겨, 같은 값이어도 setRunner가 설정 잠금 안에서 이미 있는 이름을 거절하게 한다.
    const runnerEdit=()=>{
     if(f.newOnly!==undefined&&f.newOnly!==''&&f.newOnly!=='1')throw new Error('새 이름만 값이 올바르지 않다');
     const current=readSettings(home);
     if(!current)throw new Error('실행 모델 설정이 없다 — kadan runners init 먼저');
     let table;if(f.table){try{table=JSON.parse(f.table);}catch{throw new Error('--table은 JSON 글이어야 한다');}}
     if(f.newOnly==='1')return setRunner(home,{runner:f.runner,spawn:f.spawn,table,newOnly:true,...meta});
     const changed=changedRunnerFields(current.runners[f.runner],{spawn:f.spawn,table});
     if(!changed)throw new Error('바뀐 것이 없다');
     return setRunner(home,{runner:f.runner,...changed,...meta});
    };
    const presetSave = () => {
      let preset;
      try { preset = JSON.parse(f.value); } catch { throw new Error('프리셋은 JSON 글이어야 한다'); }
      // machine 칸이 있는 파일에 다섯 자리가 든 한 벌이 오면 거절한다(옛 화면이 보낸 것 — 조용히 버리면 고친 값을 잃는다).
      return importPreset(home, {
        data: {format: EXPORT_FORMAT, version: EXPORT_VERSION, preset: {...preset, name: f.preset}},
        replace: true, machineSlots: 'reject', ...meta,
      });
    };
    // 기계 공통 한 벌 저장(machine 칸이 있는 파일에서만): 다섯 자리와 그 대체 후보를 한 번에 받는다. 비교 잠금이 없다(runner-machine.mjs).
    const machineSave = () => {
      let value;
      try { value = JSON.parse(f.value); } catch { throw new Error('기계 공통 한 벌은 JSON 글이어야 한다'); }
      return saveMachine(home, {value, ...meta});
    };
    // 가져오기: 파일 글을 CLI import와 같은 importPreset에 넘긴다. 같은 이름은 replace='1'(명시)일 때만 교체한다.
    const presetImport = () => {
      const text = String(f.file ?? '');
      if (!text) throw new Error('가져올 파일을 고르세요');
      if (f.replace !== undefined && f.replace !== '' && f.replace !== '1') throw new Error('같은 이름 바꾸기 값이 올바르지 않다');
      return importPreset(home, {data: parseExportText(text, MAX_UPLOAD_BYTES), as: f.as?.trim() || undefined, replace: f.replace === '1', ...meta});
    };
    // 저장 뒤 "다시 띄워야 할 살아 있는 작업자·검수자"를 응답 데이터에 싣는다(CLI와 같은 계산, 화면 표시는 아직 없다).
    const settingsWas = settingsBefore(home);
    const next = url.pathname === '/runners/preset-save' ? presetSave()
      : url.pathname === '/runners/machine-save' ? machineSave()
      : url.pathname === '/runners/preset-add' ? addPreset(home, {name: f.preset, from: f.from || undefined, ...meta})
      : url.pathname === '/runners/preset-rename' ? renamePreset(home, {from: f.from, to: f.preset, ...meta})
      : url.pathname === '/runners/preset-remove' ? removePreset(home, {name: f.preset, ...meta})
      : url.pathname === '/runners/preset-import' ? presetImport()
      : url.pathname === '/runners/set' ? setRole(home, {
        role: f.role, runner: f.runner, model: f.model, effort: f.effort || undefined, ...meta,
      })
      : url.pathname === '/runners/fallback' ? fallback()
      : url.pathname === '/runners/favorite' ? favorite()
      : url.pathname === '/runners/runner' ? runnerEdit()
      : url.pathname === '/runners/idle-hours' ? setIdleHours(home, {hours: f.hours, ...meta})
      : url.pathname === '/runners/model-add' ? modelAdd()
      : url.pathname === '/runners/model-remove'
        ? removeRunnerModel(home, {runner: f.runner, model: f.model, ...meta})
        : setActivePreset(home, {preset: f.preset, ...meta});
    // 미리 보기 기본 판독기(start·stop·handover만 SQL로 좁게 읽음, 상주 없음)를 쓴다. 계산이 보는 종류가 같다.
    // 데이터가 10배면? 그 세 종류 사건 수에 비례(설정 저장 때만 1번).
    const relaunch = previewAfterSettingsChange(home, settingsWas, {floor});
    saved('/?runnersSaved='+next.revision+'#runner-settings',{
      revision: next.revision, warnings: next.warnings ?? [], ...(next.imported ? {imported: next.imported, next: next.next} : {}),
      // 가져오기가 걸러 낸 기계 공통 자리(machine 칸이 있는 파일에서만 실린다).
      ...(next.dropped ? {dropped: next.dropped} : {}),
      ...(relaunch ? {relaunchPreview: relaunch} : {}),
    });return true;
   }
   if(url.pathname.startsWith('/works/')){
    const action=url.pathname.slice(7);let work;
    if(action==='create')work=works.create({...f,by:'사람'});
    else {
     if(!f.key?.startsWith('work:'))throw new Error('업무 주소 확인 필요');
     const fields={};
     for(const field of ['title','goal','scope','acceptance','owner','board','progress','nextAction','turnOwner','status','execution','phase','round','body','mail','result'])if(f[field]!==undefined)fields[field]=f[field];
     // 폼은 책임 감독과 차례를 매번 다시 보낸다. 저장된 값이거나 인계로 이어받은 지금 값이면 명시 재지정이 아니다.
     // 저장할 때처럼 앞뒤 공백을 떼고 견준다(work-store.mjs change).
     if(action==='update'&&(fields.owner!==undefined||fields.turnOwner!==undefined)){
      const stored=works.get(f.key.slice(5));
      let read=null;const handovers=()=>read??=readRecoveryLedger(home,['handover']);
      for(const [field,current] of [['owner',()=>effectiveWorkOwner(stored,handovers())],
       ['turnOwner',()=>effectiveTurnOwnership(stored,handovers()).owner]]){
       if(fields[field]===undefined)continue;
       fields[field]=typeof fields[field]==='string'?fields[field].trim():fields[field];
       if(fields[field]===stored[field]||fields[field]===current())delete fields[field];
      }
     }
     work=works.change(f.key.slice(5),action,fields,{revision:f.revision,by:'사람',note:f.note});
    }
    // 마감·취소는 닫지 못한 실행 카드가 있어도 업무가 저장된 성공(200·303)이다. 응답에 닫은 수와 남은 카드·이유를 함께 싣는다.
    const close=work.cardClose;
    saved(`/?collection=work&card=${encodeURIComponent('work:'+work.key)}&detail=1${cardCloseQuery(close?.failed)}#detail`,
     {key:'work:'+work.key,revision:work.revision,...(close?{cardClose:{closed:close.closed.length,failed:close.failed}}:{}),
      ...(work.replyWaitClose?{replyWaitClose:{closed:work.replyWaitClose.closed.length,failed:work.replyWaitClose.failed}}:{}),
      ...(work.presetWarning?{presetWarning:work.presetWarning}:{})});
    // 응답을 끝낸 뒤 따로 띄운다. 여기서 난 오류는 이미 나간 저장 응답을 바꾸지 않는다.
    if(STATUS_ACTIONS.has(action)){
     try{refreshStatus(home,work.key);}
     catch(error){console.error(`업무 글 상태 갱신 실패(${work.key}): ${error.code??'시작 오류'}`);}
    }
    return true;
   }
   const card=url.pathname.endsWith('create')?store.create({...f,by:'사람'}):store.update(f.key,{...(f.turnOwner?.trim()?{turnOwner:f.turnOwner.trim()}:{}),...(f.status==='superseded'&&f.replacedBy?{replacedBy:f.replacedBy}:{}),...(f.status==='superseded'&&f.replacedByText?{replacedByText:f.replacedByText}:{}),...(f.rallyId!==undefined?{rallyId:f.rallyId,rallyTitle:f.rallyTitle,rallyRound:f.rallyRound,rallyStep:f.rallyStep}:{}),title:f.title,status:f.status,scope:f.scope,...(f.statusReason?{statusReason:f.statusReason}:{}),...(f.resolutionOwner!==undefined?{resolutionOwner:f.resolutionOwner||null}:{}),...(f.nextAction!==undefined?{nextAction:f.nextAction||null}:{}),...(f.workType?{workType:f.workType}:{}),board:f.board||null,role:f.role||null},{revision:f.revision,by:'사람',noteKind:f.noteKind,note:f.note});
   saved(`/?card=${encodeURIComponent(card.key)}#detail`,{key:card.key,revision:card.revision});
  }catch(error){fail(409,error.httpMessage??error.message)}
  return true;
 }};
}
