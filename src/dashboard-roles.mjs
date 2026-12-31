// Why: 로티 2A '역할' 탭과 웹 대시보드가 174KB·5초 콜드인 /status(loadSnapshot) 없이
// 살아 있는 역할·계층·메모리·잠든 역할만 100ms 안에 ETag/304로 읽는다.
//
// 데이터가 10배면?
//  - 대시보드 서버 기본 경로(SQLite): 조회 캐시의 대시보드 상태표(dashboard-state-store.mjs)를 읽는다. 원장 배열을 들지 않는다.
//    요청마다 새 꼬리 행만 상태표에 적용하고, 세션 start·stop·관계표 등록·손상이 바뀌었을 때(rolesRev)만 세션 수만큼 start를
//    다시 읽는다(실사본 5,593세션 약 1초 → 10배 약 10초 [추정]). 감시 주기·우편 줄만 붙으면 다시 읽지 않는다.
//    다른 프로세스가 조회 캐시를 잠그고 있으면 기다리지 않고(busyMs 0) 앞 값 뒤에 붙은 원본 꼬리만 이어 읽는다
//    (source-tail.mjs, 새 꼬리 행 수에 비례·상한 5,000행). 정상 요청에 새 전체 읽기 0건, 새 원장 쓰기 0건이다.
//  - 옛 원장 배열 경로(readEntries 주입·저장소 없는 홈): 아래 설명대로 새로 붙은 줄만 훑는다.
//    원장 변동이 없으면 사건 번호 확인 + 기본키 지문 확인(끝 사건 1줄 + 원장 흐름 머리 줄)뿐, 0줄 스캔.
//    새 사건은 새로 붙은 줄만 훑으며 손상 줄(종류 없음·broken)도 그 줄만 본다. 증분 판독기가 새 원장 줄을 처음 반영할 때
//    배열을 concat으로 복사한다(원장 길이 비례). 처음·파일 교체·사건 번호 감소·지문 변화는 전체 훑기 1번, 손상이면 503.
//    지문은 표본이다(끝 줄과 머리 줄만 본다 — 중간 줄만 다른 제자리 복원은 잡지 못한다, 2584bffe-2 보류).
//  - OS 조회(세션 목록·프로세스): 비동기 로더면 병렬로 기다리고 이벤트 루프를 막지 않는다. 프로세스는 15초 캐시.
//    잠든 역할 조립(loadSleeping)이 세션 결과를 받는 함수면 그 결과를 넘겨 세션 목록을 다시 조회하지 않는다.
//  - 시작 기록 맵은 새 start·stop 줄이 붙은 조회에서만 한 번 복제한다(앞 요청이 붙잡은 맵을 고치지 않기 위해, 역할 수 비례).
//  - 세션 목록 조회 실패 시 live=null, 프로세스 실패 시 processesOk=false(0으로 위장 금지).
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {storageMode, storageSnapshot, databaseIdentity} from './storage.mjs';
import {readLedgerIncremental} from './ledger-incremental.mjs';
import {withDashState} from './dashboard-state-store.mjs';
import {isBusy, sourceAnchor, readSourceTail, retryWhileBusy, RETRY_MS} from './source-tail.mjs';
import {legacyCorrupt} from './ledger-domains.mjs';
import {LEDGER_STREAMS} from './dashboard-today.mjs';
import {launchIdentityOf} from './ai-identity.mjs';
import {launchOrigin, startDisplay} from './cli-family.mjs';
import {parseHierarchy} from './hierarchy.mjs';
import {advanceStart, shownStart} from './lifecycle-tail.mjs';

const SESSION_PREFIX = 'kadan-';
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isThenable = value => value != null && typeof value.then === 'function';

// 제자리 복원(같은 파일·같은 끝 사건 번호로 다른 내용을 덮어씀)을 잡는 표본 지문: 끝 사건 1줄 + 원장 흐름마다 머리 줄.
// 모두 기본키 조회라 원장 길이와 무관하다. 끝 줄·머리 줄이 모두 같고 중간 줄만 바뀐 복원은 놓친다(위 10배 주석 참고).
// dashboard-sleeping.mjs ledgerPrint와 같은 식이다(그 파일은 origin/main 공용이라 내보내지 않고 옮겨 적었다).
function ledgerPrint(db, rowid) {
  const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const last = rowid ? db.prepare('SELECT stream,seq,payload FROM events WHERE rowid=?').get(rowid) : null;
  const head = db.prepare('SELECT seq,payload FROM heads WHERE stream=?');
  const heads = [...LEDGER_STREAMS].map(stream => {
    const row = head.get(stream);
    return row ? [stream, row.seq, row.payload] : [stream];
  });
  return {last: sha(last ? [last.stream, last.seq, last.payload] : null), heads: sha(heads)};
}
// 세션별 세대 상태(lifecycle-tail.mjs advanceStart)를 사건 하나만큼 전진시킨다. 세 길(상태표·잠금 중 꼬리·배열)이 같은
// 규칙을 쓴다. 데이터가 10배면? 새 사건마다 Map 조회 한 번이다(이력을 되짚지 않는다).
const isStartStop = e => (e.kind === 'start' || e.kind === 'stop') && typeof e.session === 'string' && Boolean(e.session);
function advanceSession(starts, e) {
  const next = advanceStart(starts.get(e.session), e);
  if (next) starts.set(e.session, next);
}
const samePrint = (a, b) => a?.last === b?.last && a?.heads === b?.heads;

function identityOfStart(start) {
  if (!start) return {harness: null, model: null, effort: null};
  // 과거 기록의 따옴표 섞인 실행기 이름(`codex'`)은 kadan status와 같은 읽기로 바로잡는다. 빈 칸은 아래에서 명령으로 채운다.
  let harness = typeof start.harness === 'string' && start.harness ? startDisplay(start).harness : null;
  let model = typeof start.model === 'string' && start.model ? start.model : null;
  const effort = typeof start.effort === 'string' && start.effort ? start.effort : null;
  if ((!harness || !model) && typeof start.cmd === 'string' && start.cmd) {
    const parsed = launchIdentityOf(start.cmd);
    if (parsed?.ok) {
      harness ??= parsed.harness ?? null;
      model ??= parsed.model ?? null;
    }
  }
  return {harness, model, effort};
}

// 관계표 파일 지문(장치·inode·크기·수정·변경 시각)이 같으면 앞서 해석한 표를 쓴다. renameSync 교체도 inode로 잡는다.
// 읽기·해석 실패는 기억하지 않는다(다음 요청이 다시 읽는다).
function readHierarchyCached(cache, filePath) {
  if (!filePath) return null;
  try {
    const stat = fs.statSync(filePath);
    const signature = [filePath, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
    if (cache.signature === signature) return cache.map;
    cache.signature = null;
    cache.map = null;
    const map = Object.fromEntries(parseHierarchy(JSON.parse(fs.readFileSync(filePath, 'utf8'))));
    cache.signature = signature;
    cache.map = map;
    return map;
  } catch {
    cache.signature = null;
    cache.map = null;
    return null;
  }
}

function sleepingRows(res) {
  if (!Array.isArray(res?.sleeping)) return null;
  return res.sleeping.map(item => ({
    role: item.role,
    session: item.session,
    profile: item.profile ?? null,
    parent: item.parent ?? null,
    sleptAt: item.sleptAt ?? null,
    runner: item.runner ?? null,
    model: item.model ?? null,
    wakeable: item.wakeable ?? null,
    blockMessage: item.wakeBlock?.message ?? null,
    waitingQuestions: item.waitingQuestions ?? null,
  }));
}

// listSessions·readProcesses·loadSleeping은 동기 값이나 Promise를 돌려줄 수 있다.
// 모두 동기면 응답 객체를, 하나라도 Promise면 셋을 병렬로 기다리는 Promise를 돌려준다.
// budgetMs: 한 요청이 잠금 재시도와 세션 목록에 같이 쓰는 시간. 이미 쓴 시간은 listSessions(spentMs)로, 남은 시간은
// loadSleeping(sessions, {retryMs})로 넘겨 대기가 차례로 더해지지 않게 한다(받는 쪽 2초 제한).
export function createDashboardRolesReader(home, {
  // 주입하지 않으면(대시보드 서버 기본) 저장소가 SQLite일 때 원장 배열 대신 조회 캐시의 대시보드 상태표를 읽는다.
  readEntries = null,
  listSessions = () => { throw new Error('세션 목록 조회 없음'); },
  readProcesses = null,
  loadSleeping = null,
  budgetMs = 1500,
  now = Date.now,
} = {}) {
  let base = null;
  let scan = null;
  let dash = null;
  const entriesOf = readEntries ?? (() => readLedgerIncremental(home));
  // 상태표 경로: 세션별 세대 상태와 마지막 관계표 경로만 읽는다. 세션 start·stop·관계표·손상이 그대로면(rolesRev 같음)
  // 앞 값을 쓴다. 데이터가 10배면? 감시 주기·우편 줄 뒤에는 새 꼬리 적용뿐이고, rolesRev가 바뀐 조회만 세션 수 비례.
  function dashScan() {
    try {
      return withDashState(home, (view, {source}) => {
        const anchor = sourceAnchor(home, source);
        if (dash && dash.rolesRev === view.rolesRev) return dash = {...dash, anchor};
        stats.dashStarts++;
        dash = {rolesRev: view.rolesRev, corrupt: view.corrupt, anchor,
          starts: view.corrupt ? new Map() : view.sessionLaunches(), hierarchyPath: view.lastHierarchyPath()};
        return dash;
      }, {busyMs: 0});
    } catch (error) {
      if (!isBusy(error) || !dash) throw error;
      dash = followTail(dash);
      if (!dash) throw error;
      return dash;
    }
  }
  // 잠겨 있을 때: 앞 값 뒤에 붙은 start·stop·관계표 등록·손상만 이어 적용한다. 이어 갈 수 없으면 null(앞 값을 버린다).
  // 하나라도 적용하면 rolesRev를 비워, 잠금이 풀린 조회가 상태표에서 다시 읽게 한다.
  function followTail(prev) {
    stats.tails++;
    const tail = readSourceTail(home, prev.anchor);
    if (!tail) return null;
    const next = {...prev, anchor: tail.next};
    if (tail.corrupt) Object.assign(next, {corrupt: true, rolesRev: null});
    for (const e of tail.entries) {
      if (isStartStop(e)) {
        // 앞 요청이 붙잡은 맵은 고치지 않는다.
        if (next.starts === prev.starts) next.starts = new Map(prev.starts);
        advanceSession(next.starts, e);
        next.rolesRev = null;
      } else if (e.kind === 'hierarchy-loaded' && typeof e.path === 'string' && e.path) {
        Object.assign(next, {hierarchyPath: e.path, rolesRev: null});
      }
    }
    return next;
  }
  const hierarchyCache = {signature: null, map: null};
  // dashStarts: 상태표에서 세션별 start를 다시 읽은 횟수(감시 주기 뒤 0이어야 한다). tails: 잠겨 있어 원본 꼬리로 답한 횟수.
  const stats = {full: 0, scanned: 0, dashStarts: 0, tails: 0};

  function sync() {
    const full = (identity, rowid, print = null) => {
      stats.full++;
      return {next: {identity, rowid, print, entries: entriesOf()}, reset: true};
    };
    if (storageMode(home) === 'none') return full('none', 0);
    return storageSnapshot(home, db => {
      const identity = databaseIdentity(home);
      const rowid = db.prepare('SELECT max(rowid) AS v FROM events').get().v ?? 0;
      const print = ledgerPrint(db, rowid);
      const rewritten = base && rowid === base.rowid && !samePrint(print, base.print);
      let out;
      if (!base || base.identity !== identity || rowid < base.rowid || rewritten) {
        out = full(identity, rowid, print);
      } else if (rowid === base.rowid) {
        out = {next: base, reset: false};
      } else {
        let touched = false;
        for (const row of db.prepare('SELECT stream FROM events WHERE rowid>?').iterate(base.rowid)) {
          if (LEDGER_STREAMS.has(row.stream)) touched = true;
        }
        // 원장 흐름 사건이 안 붙었는데 머리 줄이 바뀌었으면 제자리 덮어쓰기다: 원장 판독기가 어긋남을 확인하게 읽는다.
        if (print.heads !== base.print?.heads) touched = true;
        out = {next: {...base, rowid, print}, reset: false};
        if (touched) out.next.entries = entriesOf();
      }
      if (databaseIdentity(home) !== identity) throw new Error('조회 중 저장소 파일 교체: 다시 읽어야 합니다');
      return out;
    });
  }

  // 원장 배열에 이어 붙은 줄만 훑는다. 이어 붙은 것이 아니면(교체·복구·전체 읽기) 처음부터 다시 훑는다.
  function advance(entries, reset) {
    const appended = !reset && scan && entries.length >= scan.index
      && (!scan.index || entries[scan.index - 1] === scan.last);
    if (!appended) {
      scan = {index: 0, last: undefined, corrupt: false, starts: new Map(), hierarchyPath: null};
    }
    // 앞 요청이 비동기 OS 조회를 기다리며 붙잡은 시작 기록 맵은 고치지 않는다: 이어 붙이는 조회에서 start·stop을 처음 만나면
    // 그때 한 번만 복제한다(copy-on-write). 새로 만든 맵·start·stop 없는 조회는 복제하지 않는다.
    let ownStarts = !appended;
    for (let i = scan.index; i < entries.length; i++) {
      stats.scanned++;
      const e = entries[i];
      // 손상 판정은 도메인 조회와 같은 기준(ledger-domains.mjs legacyCorrupt): 종류(kind) 없는 줄·broken 줄.
      if (legacyCorrupt([e])) {
        scan.corrupt = true;
        continue;
      }
      if (isStartStop(e)) {
        if (!ownStarts) {
          scan.starts = new Map(scan.starts);
          ownStarts = true;
        }
        advanceSession(scan.starts, e);
      } else if (e.kind === 'hierarchy-loaded' && typeof e.path === 'string' && e.path) {
        scan.hierarchyPath = e.path;
      }
    }
    scan.index = entries.length;
    scan.last = entries.at(-1);
    return scan;
  }

  function assemble(starts, hierarchy, sessionsResult, procsResult, sleepingResult) {
    const sessionsOk = sessionsResult.ok;
    const sessions = sessionsResult.value;
    const procs = procsResult.ok ? procsResult.value : null;
    const procBySession = new Map();
    if (procs?.ok && Array.isArray(procs.sessions)) {
      for (const s of procs.sessions) {
        if (s?.session) procBySession.set(s.session, s);
      }
    }

    let live = null;
    if (sessionsOk && Array.isArray(sessions)) {
      live = sessions
        .filter(item => item && item.alive !== false && typeof item.session === 'string'
          && item.session.startsWith(SESSION_PREFIX))
        .map(item => {
          // 지금 세대를 띄운 기록. 다시 친 start와는 PID가 같으므로 pid·pidState도 이 기록으로 본다.
          const start = shownStart(starts.get(item.session));
          const role = (typeof start?.role === 'string' && start.role)
            ? start.role : item.session.slice(SESSION_PREFIX.length);
          const {harness, model, effort} = identityOfStart(start);
          const recordedPid = start?.panePid != null ? String(start.panePid) : null;
          const livePid = item.pid != null ? String(item.pid) : null;
          const pidState = !recordedPid || !livePid ? 'unknown' : recordedPid === livePid ? 'match' : 'mismatch';
          const proc = procBySession.get(item.session) ?? null;
          return {
            role,
            session: item.session,
            profile: typeof start?.roleProfile === 'string' ? start.roleProfile : null,
            parent: hierarchy && Object.hasOwn(hierarchy, role) ? hierarchy[role] : null,
            harness,
            model,
            effort,
            // 떠 있는 방식. 현황(status)의 live와 같은 계산이라 실행 모델 설정 화면이 이 창구만 읽고 '값의 출처'를 센다.
            // 이미 든 시작 기록에서 고르기만 한다(세션마다 한 번). 시작 기록이 없으면 null이다.
            launch: launchOrigin(start),
            pid: recordedPid ?? livePid,
            livePid,
            pidState,
            startedAt: typeof start?.t === 'string' ? start.t : null,
            cwd: typeof start?.cwd === 'string' ? start.cwd : null,
            rssMb: proc ? proc.rssMb : null,
            processCount: proc ? proc.count : null,
          };
        })
        .sort((a, b) => byText(a.role, b.role));
    }

    let sleeping = null;
    if (sleepingResult.ok) {
      try {
        sleeping = sleepingRows(sleepingResult.value);
      } catch {
        sleeping = null;
      }
    }

    return {
      collectedAt: new Date(now()).toISOString(),
      sessionsOk,
      processesOk: procs?.ok === true,
      totals: {
        live: live ? live.length : null,
        sleeping: sleeping ? sleeping.length : null,
        rssMb: procs?.ok ? procs.rssMb : null,
        processCount: procs?.ok ? procs.count : null,
      },
      live,
      sleeping,
      // 잠겨 있는 동안 우편·수명 줄이 붙어 잠든 역할 부분만 앞 값일 때. 평소에는 칸이 없다.
      ...(sleeping && sleepingResult.value.stale === true ? {sleepingStale: true} : {}),
    };
  }

  // 호출 하나를 시작만 한다. 동기 던짐은 실패 값(원래 오류 보존), Promise면 그대로 둔다(아래에서 병렬로 기다린다).
  const start = (fn, ...args) => {
    if (typeof fn !== 'function') return {ok: false, value: null, error: null};
    try {
      const value = fn(...args);
      return isThenable(value) ? value : {ok: true, value};
    } catch (error) {
      return {ok: false, value: null, error};
    }
  };
  const settle = pending => (isThenable(pending)
    ? Promise.resolve(pending).then(value => ({ok: true, value}), error => ({ok: false, value: null, error}))
    : pending);

  function currentState() {
    try {
      if (!readEntries && storageMode(home) !== 'none') return dashScan();
      const {next, reset} = sync();
      base = next;
      return advance(base.entries, reset);
    } catch (error) {
      base = null;
      scan = null;
      dash = null;
      throw error;
    }
  }

  // 쓸 앞 값이 없는데 조회 캐시가 잠겨 있을 때만 Promise로 짧게 다시 해 본다(이벤트 루프를 막지 않음). 그 밖은 그대로다.
  function read() {
    const from = performance.now(), spent = () => performance.now() - from;
    let state;
    try { state = currentState(); }
    catch (error) {
      if (!isBusy(error)) throw error;
      return retryWhileBusy(currentState).then(found => respond(found, spent));
    }
    return respond(state, spent);
  }

  function tailIntact(anchor) {
    try { return readSourceTail(home, anchor)?.corrupt === false; } catch { return false; }
  }

  function respond(state, spent) {
    // 손상 줄은 다음 전체 읽기 전까지 기억한다(변화 없는 재조회도 503). OS 조회보다 먼저 판정한다.
    if (state.corrupt) {
      const error = new Error('원장 손상 줄이 있어 역할 목록을 확인할 수 없습니다');
      error.status = 503;
      throw error;
    }
    const hierarchy = readHierarchyCached(hierarchyCache, state.hierarchyPath);

    // 비동기 대기 중 다른 요청이 맵을 바꿔도(복제) 이 요청은 붙잡은 맵으로 조립한다.
    const starts = state.starts;
    const finish = (sessions, procs, sleeping) => {
      // 기다리는 동안 생긴 원장 손상을 잠재움 판독기가 먼저 봤다: 일반 실패(sleeping: null)로 삼키지 않고 503이다.
      // 앞 값도 버려 다음 조회가 처음부터 다시 판정하게 한다.
      let failure = sleeping.error?.ledgerCorrupt ? sleeping.error : null;
      // 잠재움 판독기에 앞 값이 없으면 잠금 오류만 낸다: 이 요청의 기준점으로 그사이 붙은 줄을 한 번 확인한다.
      const locked = isBusy(sleeping.error) || isBusy(sleeping.error?.cause);
      if (!failure && locked && state.anchor && !tailIntact(state.anchor)) {
        failure = Object.assign(new Error('원장 손상 또는 이어 읽기 실패로 역할 목록을 확인할 수 없습니다'), {status: 503});
      }
      if (failure) {
        base = null;scan = null;dash = null;
        throw failure;
      }
      return assemble(starts, hierarchy, sessions, procs, sleeping);
    };
    const sessionsNow = () => start(listSessions, spent());

    // 잠든 역할 조립이 세션 결과를 받으면(인자 1개 이상) 세션·프로세스를 먼저 병렬로 받고 그 세션 결과를 넘긴다.
    // 인자 없는 기존 로더는 셋을 함께 시작한다(직렬 대기 금지).
    if (typeof loadSleeping === 'function' && loadSleeping.length > 0) {
      const first = [sessionsNow(), start(readProcesses)];
      const withSleeping = ([sessions, procs]) => {
        const sleeping = start(loadSleeping, sessions, {retryMs: Math.min(RETRY_MS, budgetMs - spent())});
        return isThenable(sleeping) ? settle(sleeping).then(done => finish(sessions, procs, done))
          : finish(sessions, procs, sleeping);
      };
      if (!first.some(isThenable)) return withSleeping(first);
      return Promise.all(first.map(settle)).then(withSleeping);
    }
    const pending = [sessionsNow(), start(readProcesses), start(loadSleeping)];
    if (!pending.some(isThenable)) return finish(...pending);
    return Promise.all(pending.map(settle)).then(results => finish(...results));
  }

  return Object.assign(read, {stats});
}
