// 감시 주기 기록과 감시기 상태 한 줄 판정.
// 프로세스 생존만으로는 "감시가 되고 있다"를 말할 수 없어서(2026-09-12 사용자 지적), 감시기가
// 주기마다 원장에 남긴 watch-cycle 사건으로 마지막 주기·설정·공백을 계산한다.
export const CYCLE_RECORD_MS = 5 * 60_000;
// 이 간격보다 오래 기록이 없으면 주기 지연, 기록 사이 간격이 이보다 크면 공백으로 센다.
export const CYCLE_STALE_MS = CYCLE_RECORD_MS * 3;
export const PROFILE_FILE = 'watch-profile.json';

export function cycleRecordDue(lastRecordedAt, now) {
 return lastRecordedAt == null || now - lastRecordedAt >= CYCLE_RECORD_MS;
}

// 기록·응답에 싣는 차례 값 길이 상한(원문은 최대 12,000자라 주기 기록이 커진다). 판정에는 원문을 쓴다.
const TURN_VALUE_RECORD_CAP = 80;
export const capTurnValue = value => typeof value === 'string' && value.length > TURN_VALUE_RECORD_CAP ? `${value.slice(0, TURN_VALUE_RECORD_CAP)}…` : value;

export function buildCycleEntry({runtime = null,timing = null,pid, hierarchyPath = null, hierarchyHash = null, judge = false, profile = null, intervalMs = null, sessions = null, supervisorSessions = null, ok = true, routes = null, superRole = null, userTurnWaits = null, pruneOff = false}) {
 return {kind: 'watch-cycle', by: 'watch', pid,...(runtime?{runtime}:{}),...(timing?{timing}:{}), hierarchy: hierarchyPath, hierarchyHash, ...(pruneOff ? {hierarchyPrune: 'off'} : {}), judge: Boolean(judge), profile,
  intervalMs, sessions: sessions == null ? null : sessions.length, supervisorSessions: supervisorSessions == null ? null : supervisorSessions.length, ok,
  ...(routes && (routes instanceof Map ? routes.size : Object.keys(routes).length) ? {routes: routes instanceof Map ? Object.fromEntries(routes) : routes} : {}), ...(superRole ? {superRole} : {}), ...(userTurnWaits?.length ? {userTurnWaits: userTurnWaits.slice(0, 20).map(w => ({...w, ...(w.turnOwner === undefined ? {} : {turnOwner: capTurnValue(w.turnOwner)})}))} : {})};
}

// 순회 시간 분해(2026-09-30 계획 0단계). 주기 기록이 5분에 한 번이라 그 사이 주기는 합계·최대로 모은다.
const round1 = value => Math.round(value * 10) / 10;
export const roundAll = values => Object.fromEntries(Object.entries(values).map(([key, value]) => [key, round1(value)]));
export function ioCounter() {
 let count = 0, total = 0, max = 0;
 return {
  add(ms) { count++; total += ms; max = Math.max(max, ms); },
  reset() { count = 0; total = 0; max = 0; },
  stats: () => ({count, ms: round1(total), maxMs: round1(max)}),
 };
}
export const timedCall = (counter, fn, measure) => (...args) => {
 const at = measure();
 try { return fn(...args); } finally { counter.add(measure() - at); }
};
// 숫자는 {sum,max}로, maxMs는 최대값만 모은다. cycles는 모은 주기 수다.
export function accumulateTiming(window, sample) {
 const add = (target, values) => {
  for (const [key, value] of Object.entries(values)) {
   if (key === 'maxMs') target.maxMs = round1(Math.max(target.maxMs ?? 0, value));
   else if (typeof value === 'number') {
    const slot = target[key] ?? (target[key] = {sum: 0, max: 0});
    slot.sum = round1(slot.sum + value); slot.max = round1(Math.max(slot.max, value));
   } else if (value && typeof value === 'object') add(target[key] ?? (target[key] = {}), value);
  }
  return target;
 };
 const next = window ?? {cycles: 0};
 next.cycles++;
 return add(next, sample);
}

// 표본 배열 없이 마지막 값과 기록 구간의 최대·실패 횟수만 고정 크기로 보관한다.
export function accumulateMachineMemory(window, sample) {
 const next = window ?? {last: null, max: null, failures: 0};
 if (!sample.known) next.failures++; // 공간 축을 하나라도 못 읽은 관측만 센다.
 const last = Object.fromEntries(['segmentPct', 'pagePct', 'pressure', 'swapUsedMb']
  .map(key => [key, Number.isFinite(sample[key]) ? round1(sample[key]) : null]));
 next.last = Object.values(last).some(value => value !== null) ? last : null;
 if (!next.last) return next;
 next.max = Object.fromEntries(Object.entries(last).map(([key, value]) =>
  [key, value === null ? next.max?.[key] ?? null : Math.max(next.max?.[key] ?? value, value)]));
 return next;
}

const ms = value => {const t = Date.parse(value); return Number.isFinite(t) ? t : null;};

// 현재 감시기(worker) 기준 마지막 주기와 최근 24시간 공백. 기록이 하나도 없으면 unknown이며 0으로 꾸미지 않는다.
export function cycleStatus(entries, worker, now, {windowMs = 24 * 60 * 60_000} = {}) {
 const known = Array.isArray(entries) && !entries.some(e => e?.broken);
 if (!known) return {state: 'unknown', reason: '원장을 읽을 수 없습니다', lastAt: null, settings: null, gaps: null, gapMinutes: null};
 const cycles = entries.filter(e => e?.kind === 'watch-cycle' && ms(e.t) != null && ms(e.t) <= now);
 const mine = worker ? cycles.filter(e => Number(e.pid) === worker.pid && ms(e.t) >= (ms(worker.startedAt) ?? 0)) : [];
 const last = mine.at(-1) ?? null;
 const settings = last ? {...(last.timing?{timing:last.timing}:{}),...(last.runtime?{runtime:last.runtime}:{}),hierarchy: last.hierarchy ?? null, judge: last.judge === true, profile: last.profile ?? null, intervalMs: last.intervalMs ?? null, ...(last.routes?{routes:last.routes}:{}), ...(last.superRole?{superRole:last.superRole}:{}), ...(last.userTurnWaits?.length?{userTurnWaits:last.userTurnWaits}:{})} : null;
 const gaps = [];
 const first = cycles[0];
 let gapMinutes = null;
 if (first) {
  const start = Math.max(now - windowMs, ms(first.t));
  const points = cycles.filter(e => ms(e.t) >= start).map(e => ms(e.t));
  let previous = start;
  for (const t of [...points, now]) {
   if (t - previous > CYCLE_STALE_MS) gaps.push({from: new Date(previous).toISOString(), to: new Date(t).toISOString(), minutes: Math.round((t - previous) / 60_000)});
   previous = Math.max(previous, t);
  }
  gapMinutes = gaps.reduce((sum, g) => sum + g.minutes, 0);
 }
 if (!worker) return {state: cycles.length ? 'absent' : 'unknown', reason: cycles.length ? '감시기 없음' : '감시 주기 기록 없음', lastAt: cycles.at(-1)?.t ?? null, settings: null, gaps: first ? gaps : null, gapMinutes};
 if (!last) {
  const startedAgo = now - (ms(worker.startedAt) ?? now);
  return {state: startedAgo < CYCLE_RECORD_MS ? 'starting' : 'unknown', reason: startedAgo < CYCLE_RECORD_MS ? '첫 주기 기록 대기' : '이 감시기의 주기 기록 없음 — 구버전이거나 기록 실패', lastAt: null, settings: null, gaps: first ? gaps : null, gapMinutes};
 }
 const age = now - ms(last.t);
 return {state: age > CYCLE_STALE_MS ? 'stale' : last.ok === false ? 'error' : 'ok', reason: age > CYCLE_STALE_MS ? '마지막 주기 기록이 오래됐습니다' : last.ok === false ? '마지막 주기에 관측 오류' : '주기 기록 정상', lastAt: last.t, ageMs: age, settings, gaps: first ? gaps : null, gapMinutes};
}

// 관계표 자동 정리(watch-prune.mjs)의 마지막 결과 한 줄. doctor와 감시 판정(대시보드)이 이 함수 하나를 같이 쓴다.
// 성공 뒤 끊기지 않은 실패가 48시간을 넘으면 주의다. 같은 날의 재시도 실패 3번은 하루치라 주의가 아니다.
export const PRUNE_WARN_MS = 48 * 60 * 60_000;
const PRUNE_DAY_MS = 24 * 60 * 60_000;
// 두 실패 사이가 이보다 길면 감시기가 멈췄거나 정리를 꺼 둔 것으로 보고 새로 센다: 정상 간격 24시간 + 절전 여유 12시간.
export const PRUNE_STREAK_GAP_MS = 36 * 60 * 60_000;
// 앞 실패(previous, ms)와 이번 실패(t, ms)가 이어진 것인가. 시각이 거꾸로 갔으면 앞 시각을 믿지 않고 새로 센다.
export const samePruneStreak = (previous, t) => previous != null && t >= previous && t - previous <= PRUNE_STREAK_GAP_MS;
// 기록에서 남기는 것은 마지막 기록(last)과, 지금 이어지는 실패의 처음·끝(firstFailure·lastFailure)뿐이다.
// 시각을 못 읽는 실패는 last만 바꾼다: 구간의 처음이 되면 뒤의 실패를 다음 성공까지 가린다.
// 대시보드 상태표(dashboard-state-store.mjs)는 같은 규칙으로 이 세 기록만 골라 둔다. 사이의 실패가 빠진 목록이라
// 간격을 다시 잴 수 없으므로, 골라 온 끝 기록에는 이어졌다는 표시(sameStreak, 원장에는 없다)를 붙여 넘긴다.
export function advancePruneFacts(facts, entry) {
 if (entry.error == null) return {last: entry, firstFailure: null, lastFailure: null};
 const t = ms(entry.t);
 if (t == null) return {firstFailure: null, lastFailure: null, ...facts, last: entry};
 const same = entry.sameStreak || samePruneStreak(ms(facts?.lastFailure?.t), t);
 return {last: entry, firstFailure: (same && facts?.firstFailure) || entry, lastFailure: entry};
}
// 설정을 읽을 마지막 순회. 시각이 깨진 순회는 근거로 쓰지 않는다. 상태표가 원문을 들고 있는 순회(w:cycle:<pid>)와 같은 조건이다.
export const lastPruneCycle = entries => entries.findLast(e => e.kind === 'watch-cycle' && ms(e.t) != null
 && Number.isFinite(Number(e.pid))) ?? null;
const stampText = iso => {
 if (ms(iso) == null) return '시각 모름';
 const parts = new Intl.DateTimeFormat('en-US', {timeZone: 'Asia/Seoul', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).formatToParts(new Date(iso));
 const of = type => parts.find(p => p.type === type).value;
 return `${of('month')}/${of('day')} ${of('hour')}:${of('minute')}`;
};
const oneLine = text => { const line = String(text).replace(/\s+/g, ' ').trim(); return line.length > 100 ? `${line.slice(0, 100)}…` : line; };
// cycle: lastPruneCycle이 고른 순회(감시기 설정의 근거). 없으면 설정을 모르는 것이라 기록만으로 답한다.
export function pruneStatus({facts = null, cycle = null}, now) {
 if (cycle && !cycle.hierarchy) return {level: 'na', text: '안 함(감시기에 --hierarchy가 없음)'};
 if (cycle?.hierarchyPrune === 'off') return {level: 'na', text: '꺼 둠(--hierarchy-prune off)'};
 const last = facts?.last;
 if (!last) return {level: 'na', text: '아직 기록 없음'};
 const at = stampText(last.t);
 if (last.error == null) return {level: 'ok', text: `${at} 성공(${last.removeCount ? `지움 ${last.removeCount}` : '지울 역할 없음'}, 남김 ${last.retainCount ?? '모름'})`};
 const failed = `${at} 실패(${oneLine(last.error)})`;
 // 실패 하나는 다음 차례(24시간)까지만 센다. 감시기가 꺼져 시도하지 않은 날을 실패가 이어진 날로 세지 않는다.
 const first = ms(facts.firstFailure?.t), latest = ms(facts.lastFailure?.t);
 const lasted = first == null || latest == null ? 0 : Math.min(now, latest + PRUNE_DAY_MS) - first;
 return lasted > PRUNE_WARN_MS
  ? {level: 'warn', text: `${failed}, ${Math.floor(lasted / PRUNE_DAY_MS)}일 넘게 계속 실패`}
  : {level: 'ok', text: `${failed}, 다음 차례에 다시 시도`};
}

const fmtAgo = agoMs => {const m = Math.round(agoMs / 60_000); return m < 1 ? '방금' : m < 60 ? m + '분 전' : Math.floor(m / 60) + '시간 ' + (m % 60) + '분 전';};
const fmtMinutes = m => m < 60 ? m + '분' : Math.floor(m / 60) + '시간 ' + (m % 60) + '분';
const clock = iso => new Date(iso).toLocaleTimeString('ko-KR', {timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', hour12: false});

// 사람이 첫 화면에서 읽을 한 줄. level: ok | warn | bad | unknown
export function watchVerdict({process: proc, configuration, cycle, profilePath = null, routeNames = [], hierarchyPrune = null}, now = Date.now()) {
 const parts = [], hints = [];
 let level = 'unknown', headline = '감시기 생존 모름';
 const gap = cycle?.gapMinutes >= Math.round(CYCLE_STALE_MS / 60_000) && cycle.gaps?.length
  ? `최근 24시간 공백 ${fmtMinutes(cycle.gapMinutes)} (${cycle.gaps.map(g => clock(g.from) + '~' + clock(g.to)).join(', ')})` : null;
 if (proc.state === 'absent') {
  level = 'bad'; headline = '감시기 없음';
  if (cycle?.lastAt) parts.push(`마지막 주기 ${clock(cycle.lastAt)} (${fmtAgo(now - Date.parse(cycle.lastAt))})`);
  if (profilePath) hints.push(`다시 띄우기: kadan watch --profile ${profilePath}`);
 } else if (proc.state === 'duplicate') {
  level = 'bad'; headline = `감시기 중복 실행 ${proc.instances.length}개`; parts.push('하나만 남기고 종료해야 합니다');
 } else if (proc.state === 'running') {
  const s = cycle?.settings;
  const missing = s ? [...(s.hierarchy ? [] : ['관계 파일 없음']), ...(s.judge ? [] : ['AI 판정 꺼짐'])] : [];
  if (missing.length) {
   level = 'warn'; headline = '감시 설정 빠짐'; parts.push(...missing);
   hints.push(profilePath ? `정식 명령: kadan watch --profile ${profilePath}` : '정식 명령에 --hierarchy와 --judge-cmd를 붙여 다시 띄우세요');
  } else if (cycle?.state === 'stale') {
   level = 'warn'; headline = '감시 주기 지연'; parts.push(`마지막 주기 ${fmtAgo(cycle.ageMs)} · 프로세스는 살아 있음`);
  } else if (cycle?.state === 'error') {
   level = 'warn'; headline = '감시 관측 오류'; parts.push('마지막 주기에 관측 오류', `마지막 주기 ${fmtAgo(cycle.ageMs)}`);
  } else if (configuration.state === 'changed') {
   level = 'warn'; headline = '관계 파일 변경 후 반영 확인 전'; parts.push('보통 1초 안에 다시 읽고, 못 읽었으면 다음 주기에 다시 확인합니다');
  } else if (configuration.state === 'matched' && s?.judge && cycle.state === 'ok') {
   level = 'ok'; headline = '감시 정상'; parts.push('관계 파일 반영', 'AI 판정 켜짐', `마지막 주기 ${fmtAgo(cycle.ageMs)}`);
  } else if (!s && (cycle?.state === 'starting')) {
   level = 'warn'; headline = '감시기 시작 직후'; parts.push('첫 주기 기록 대기');
  } else if (!s) {
   level = 'warn'; headline = '감시기 설정 확인 불가'; parts.push('주기 기록 없음 — 구버전 감시기이거나 기록 실패', configuration.reason || '');
   if (profilePath) hints.push(`정식 명령: kadan watch --profile ${profilePath}`);
  } else {
   level = 'warn'; headline = '감시 설정 확인 필요'; parts.push(configuration.reason || '관계 파일 반영 미확인');
  }
 } else {
  parts.push(proc.error || '프로세스 목록 조회 실패');
 }
 if (gap) parts.push(gap);
 if (routeNames?.length) {
  if (level === 'ok') { level = 'warn'; headline = '알림 수신자 이름 확인 필요'; }
  parts.push(...routeNames);
 }
 if (hierarchyPrune) {
  if (hierarchyPrune.level === 'warn') {
   if (level === 'ok') { level = 'warn'; headline = '관계표 자동 정리 계속 실패'; }
   hints.push('이유 미리 보기: kadan hierarchy prune');
  }
  parts.push(`관계표 자동 정리 ${hierarchyPrune.text}`);
 }
 const runtime=cycle?.settings?.runtime;
 // 40자리 대신 7자리로. 대시보드 코드와 다른지는 화면 쪽(renderWatchVerdict)이 비교해 알린다.
 parts.push(`감시기 코드 ${runtime?.commit?.slice(0,7)||'모름'}${runtime?.dirty?' · 시작 시 미커밋 변경 있음':''}`);
 const text = [headline, ...parts.filter(Boolean)].join(' · ');
 return {level, headline, text, hints};
}
