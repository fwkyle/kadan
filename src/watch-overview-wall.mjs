const e=x=>String(x??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;');
const recipient=x=>x==='@user'?'사용자 · OS 알림':x||'모름';
const time=x=>x?new Date(x).toLocaleString('ko-KR',{timeZone:'Asia/Seoul',hour12:false}):'모름';
const ROUTE_BASIS_TEXT={
  hierarchy:'명시한 직속 관계','board-route':'판별 지정 경로','role-name':'역할 이름 규칙',supervisor:'최상위 감독',
  explicit:'지정 수신자','hierarchy-unreadable':'관계 파일 오류 · 사용자','super-first':'슈퍼 먼저',
  'super-handoff':'슈퍼가 15분 안에 못 풀어 사용자로 넘김','super-gone':'슈퍼 세션이 없어 사용자로 넘김',none:'수신자 없음',
};
// 슈퍼 15분 넘김의 skipped는 먼저 받은 슈퍼다(watch-runner.mjs). 나머지 근거의 skipped는 세션이 없어 건너뛴 곳이다.
const skippedLabel=r=>r.basis==='super-handoff'?'먼저 받은 슈퍼':'생존 세션 없어 건너뜀';
const routeText=r=>!r?'경로 근거 모름':(ROUTE_BASIS_TEXT[r.basis]||'근거 모름')
  +(r.skipped?.length?` · ${skippedLabel(r)}: `+r.skipped.join(' → '):'');
const timingText=t=>!t?'소요 시간 기록 없음':`순회 ${Math.round(t.totalMs)}ms · 원장 ${Math.round(t.ledgerMs)}ms · 준비 ${Math.round(t.prepareMs)}ms · 화면 ${Math.round(t.screenMs)}ms · 후속 ${Math.round(t.otherMs)}ms · 화면 조회 대상 ${t.observedSessions}개`;
const cycleLabel=c=>!c?'모름':({ok:'정상',stale:'지연',error:'마지막 주기 관측 오류',starting:'첫 주기 대기',absent:'감시기 없음',unknown:'기록 없음'})[c.state]||c.state;
// 감시기는 기계당 하나다. 전역 상태 한 줄은 이 함수로 한 번만 그리고, 판 안에는 그 판의 대상·경로만 둔다.
// 감시기와 대시보드가 다른 코드로 돌면 새 코드가 감시에 반영되지 않았다는 뜻이다(2026-09-24: 번호가 서로 달라 헷갈렸다).
function codeDrift(m,runtime){
 const watchCommit=m?.cycle?.settings?.runtime?.commit,dashboard=runtime?.commit;
 if(!watchCommit||!dashboard||watchCommit===dashboard)return '';
 return `<p class="watch-hint watch-drift">감시기(${e(watchCommit.slice(0,7))})는 대시보드(${e(dashboard.slice(0,7))})와 다른 코드로 돌고 있습니다. 새 코드를 감시에 반영하려면 감시를 다시 켜세요.</p>`;
}
export function renderWatchVerdict(center,{runtime}={}){
 const m=center?.monitoring;
 if(!m)return '<aside class="watch-overview watch-unknown"><div class="watch-summary"><strong>감시 정보 미수집</strong><span>감시가 없다는 뜻은 아닙니다. 같은 시점의 조회 근거가 필요합니다.</span></div></aside>';
 const v=m.verdict||{level:'unknown',text:'감시 상태 모름',hints:[]},c=m.cycle||{};
 const s=c.settings;
 return `<aside class="watch-overview watch-${e(v.level)}" data-watch-level="${e(v.level)}"><div class="watch-summary"><strong class="watch-headline">${e(v.text)}</strong></div>${(v.hints||[]).map(h=>`<p class="watch-hint"><code>${e(h)}</code></p>`).join('')}${codeDrift(m,runtime)}
 <details><summary>감시기 상세</summary><dl><dt>확인 시각</dt><dd>${e(time(m.checkedAt))}</dd><dt>감시기</dt><dd>${m.process.instances.map(p=>`PID ${p.pid} · 시작 ${e(time(p.startedAt))}`).join('<br>')||e(m.process.error||'확인된 프로세스 없음')}</dd><dt>마지막 주기</dt><dd>${e(cycleLabel(c))}${c.lastAt?' · '+e(time(c.lastAt)):''}${c.reason?' · '+e(c.reason):''}</dd><dt>마지막 기록 순회 시간</dt><dd>${e(timingText(s?.timing))}</dd><dt>감시기 설정</dt><dd>${s?`관계 파일 ${s.hierarchy?e(s.hierarchy):'없음'} · AI 판정 ${s.judge?'켜짐':'꺼짐'}${s.profile?' · 프로필 '+e(s.profile):''}`:'주기 기록이 없어 모름'}</dd><dt>관계 파일 반영</dt><dd>${e(m.configuration.path||'현재 감시기와 연결된 기록 없음')} · ${e(m.configuration.reason)}${m.configuration.loadedAt?' · '+e(time(m.configuration.loadedAt)):''}</dd><dt>최근 24시간 공백</dt><dd>${c.gaps===null||c.gaps===undefined?'주기 기록이 없어 계산하지 않음':c.gaps.length?c.gaps.map(g=>`${e(time(g.from))} ~ ${e(time(g.to))} (${g.minutes}분)`).join('<br>'):'없음'}</dd><dt>관계표 자동 정리</dt><dd>${e(m.hierarchyPrune?.text??'모름')}</dd>${m.profilePath?`<dt>정식 프로필</dt><dd><code>kadan watch --profile ${e(m.profilePath)}</code></dd>`:''}</dl><p class="muted">같은 근거: <code>kadan tree</code>의 <code>monitoring</code> · <code>/api/cards</code>의 <code>center.monitoring</code>. 주기 기록은 감시기가 5분마다 남기는 <code>watch-cycle</code> 원장입니다.</p></details></aside>`;
}
// 판 안의 두 줄: 이 판의 감시 대상과 상신 경로. 전역 프로세스 상태는 renderWatchVerdict가 맡는다.
export function renderWatchOverview(center,board){
 const m=center?.monitoring,b=board.monitoring||m?.boards?.find(x=>x.name===board.name);
 if(!m||!b)return '<aside class="watch-board"><span>이 판의 감시 대상 모름 · 조회 근거 없음</span></aside>';
 if(b.state==='not-required')return '<aside class="watch-board"><span>이 판의 미완료 카드에 감시 대상 없음</span></aside>';
 const workers=b.roles.filter(r=>r.scope!=='supervisor-health'),supervisors=b.roles.filter(r=>r.scope==='supervisor-health');
 const targetLine=b.totalRoles==null?'이 판의 감시 대상 모름 · '+({absent:'감시기 없음',duplicate:'감시기 중복',unknown:'설정 반영 미확인'}[b.state]||'조회 실패'):`이 판의 감시 대상 ${b.totalRoles}명 · 작업자 ${workers.length} · 감독 ${supervisors.length}${b.missingRoles.length?` · 직속 관계 미등록 ${b.missingRoles.length}`:''}`;
 const routeLine=b.totalRoles==null?'상신 경로 모름':b.roles.length?'상신 경로: '+b.roles.slice(0,4).map(r=>`${r.role} → ${r.recipientKnown?recipient(r.recipient):r.registered===false?'미등록':'모름'}`).join(' · ')+(b.roles.length>4?` 외 ${b.roles.length-4}`:''):'상신 경로 없음';
 return `<details class="watch-board ${b.state==='configured'?'watch-configured':'watch-attention'}"><summary><span>${e(targetLine)}</span><span class="muted">${e(routeLine)}</span></summary>
 <h3>작업 감시와 감독 관찰</h3><p>현재 판 담당의 최근 24시간 기록입니다. 보고 완료에는 최종 답변 없이 정상 접수된 호출도 포함됩니다.</p>
 <div class="scroll"><table><thead><tr><th>구분</th><th>호출 요청</th><th>보고 완료</th><th>시간 초과</th><th>기타 호출 오류</th><th>인터넷 없음·잠자기</th></tr></thead><tbody>${(b.aiActivity??[]).map(a=>`<tr><td>${e(a.label)}</td>${['requests','reported','timeouts','failed','offline'].map(k=>`<td>${a[k]??'모름'}</td>`).join('')}</tr>`).join('')||'<tr><td colspan="6">호출 기록 모름</td></tr>'}</tbody></table></div>
 ${b.missingRoles.length?'<p>미등록 역할은 기존 이름·route 설정으로 처리될 수 있으므로 감시 없음으로 단정하지 않습니다.</p>':''}
 <p>상위 감독 → 소속 역할 순서입니다. 같은 상위 안에서는 이름순, 관계 미확인은 마지막에 표시합니다.</p>
 <div class="scroll"><table><thead><tr><th>감시 대상</th><th>직속 상위</th><th>현재 상신 대상</th></tr></thead><tbody>${b.roles.map(r=>`<tr data-hierarchy-depth="${r.hierarchyDepth??0}"><td><span class="watch-role" style="padding-left:${Math.min(r.hierarchyDepth??0,6)*18}px">${r.hierarchyDepth?'<span aria-hidden="true">↳ </span>':''}${e(r.role)}</span>${r.scope==='supervisor-health'?`<small title="연결 오류가 5분 지속되면 먼저 확인합니다. 마지막 AI 관찰: ${e(time(r.lastCheckedAt))}"> · 감독 관찰AI · 1시간</small>`:'<small> · 작업 감시AI</small>'}</td><td>${r.registered?e(recipient(r.parent)):r.registered===false?'미등록 · 기존 경로 확인':'설정 모름'}</td><td>${r.recipientKnown?e(recipient(r.recipient)):'모름'}<small> · ${e(routeText(r.route))}</small></td></tr>`).join('')}</tbody></table></div>
 <p>상위가 없으면 같은 책임 사슬의 다음 상위로 올라갑니다. ‘현재 상신 대상’은 조회 시점의 예상 경로이며 실제 전송·처리 완료가 아닙니다.</p>
 <h3>최근 관련 감시 기록</h3>${b.recentAlerts===null?'<p>원장 읽기 모름</p>':b.recentAlerts.length?`<ul>${b.recentAlerts.map(a=>`<li>${e(time(a.at))} · ${e(a.role||'공통')} · ${e(a.kind)}${a.resolved?' · 해소 기록':''} → ${e(recipient(a.recipient))} · ${e(routeText(a.route))} · ${a.delivered===true?'전송 성공 기록':a.delivered===false?'전송 실패 기록':'전송 여부 모름'}</li>`).join('')}</ul>`:'<p>관련 경보 기록 없음 · 정상 동작 증명은 아닙니다.</p>'}</details>`;
}
export const watchOverviewStyle=`.watch-overview{margin:16px 0;padding:12px 14px;border:1px solid #d9e2dc;border-left:4px solid #759486;border-radius:6px;background:#f7faf8;font-size:12px}.watch-overview p{margin:6px 0;color:#596b60}.watch-summary{display:flex;align-items:baseline;gap:14px;flex-wrap:wrap}.watch-summary strong{font-size:14px}.watch-headline::before{content:"";display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:8px;background:#759486;vertical-align:middle}.watch-ok{border-left-color:#158064;background:#f2faf5}.watch-ok .watch-headline::before{background:#158064}.watch-warn,.watch-attention{border-left-color:#b68625;background:#fffaf0}.watch-warn .watch-headline::before{background:#b68625}.watch-bad{border-left-color:#bc3737;background:#fff3f2}.watch-bad .watch-headline::before{background:#bc3737}.watch-unknown .watch-headline::before{background:#9aa5a0}.watch-hint code{background:#fff;border:1px solid #dfe6e0;border-radius:4px;padding:2px 6px;overflow-wrap:anywhere}.watch-overview details{margin-bottom:0}.watch-overview dl{margin:12px 0}.watch-overview dd{overflow-wrap:anywhere}.watch-overview li{overflow-wrap:anywhere}.watch-overview h3{font-size:13px}.watch-overview code{overflow-wrap:anywhere}.watch-board{margin:10px 0 14px;padding:8px 12px;border:1px solid #d9e2dc;border-left:3px solid #759486;border-radius:6px;background:#fbfcfb;font-size:12px}.watch-board>summary{display:flex;flex-direction:column;gap:2px;cursor:pointer}.watch-board>summary>span:first-child{font-weight:650;color:#202724}.watch-board.watch-attention{border-left-color:#b68625}.watch-board h3{font-size:13px}.watch-board p{margin:6px 0;color:#596b60}.watch-board:not([open])>summary>span:last-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}`;
