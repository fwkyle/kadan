// Why: 로티 2A '역할' 탭과 웹 대시보드가 174KB·5초 콜드인 /status(loadSnapshot) 없이
// 살아 있는 역할·계층·메모리·잠든 역할만 100ms 안에 ETag/304로 읽는다.
//
// 데이터가 10배면?
//  - 원장 변동 없음: SQLite 사건 번호 확인 1번으로 0줄 스캔, 이전 start 맵·관계표 캐시 재사용.
//  - 새 사건 추가: 새로 붙은 줄만 증분 스캔(start/stop/hierarchy 외 사건은 O(1) 건너뜀).
//  - 프로세스 메모리: 15초 캐시(cachedProcesses) 재사용, 실패 시 processesOk=false(0으로 위장 금지).
//  - 세션 목록 조회 실패 시 live=null(0명으로 위장 금지).
import fs from 'node:fs';
import {storageMode, storageSnapshot, databaseIdentity} from './storage.mjs';
import {readLedgerIncremental} from './ledger-incremental.mjs';
import {legacyCorrupt} from './ledger-domains.mjs';
import {DERIVED_MAX_AGE_MS} from './wall-snapshot-cache.mjs';
import {LEDGER_STREAMS} from './dashboard-today.mjs';
import {launchIdentityOf} from './ai-identity.mjs';
import {parseHierarchy} from './hierarchy.mjs';

const SESSION_PREFIX = 'kadan-';
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function identityOfStart(start) {
  if (!start) return {harness: null, model: null, effort: null};
  let harness = typeof start.harness === 'string' && start.harness ? start.harness : null;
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

function readHierarchyCached(cache, filePath) {
  if (!filePath) return null;
  try {
    const stat = fs.statSync(filePath);
    if (cache.path === filePath && cache.mtimeMs === stat.mtimeMs && cache.size === stat.size) {
      return cache.map;
    }
    const map = Object.fromEntries(parseHierarchy(JSON.parse(fs.readFileSync(filePath, 'utf8'))));
    cache.path = filePath;
    cache.mtimeMs = stat.mtimeMs;
    cache.size = stat.size;
    cache.map = map;
    return map;
  } catch {
    return null;
  }
}

export function createDashboardRolesReader(home, {
  readEntries = () => readLedgerIncremental(home),
  listSessions = () => { throw new Error('세션 목록 조회 없음'); },
  readProcesses = null,
  loadSleeping = null,
  now = Date.now,
} = {}) {
  let base = null;
  let scan = null;
  const hierarchyCache = {path: null, mtimeMs: -1, size: -1, map: null};
  const stats = {full: 0, scanned: 0};

  function sync() {
    const full = (identity, rowid) => {
      stats.full++;
      return {next: {identity, rowid, fullAt: now(), entries: readEntries()}, reset: true};
    };
    if (storageMode(home) === 'none') return full('none', 0);
    return storageSnapshot(home, db => {
      const identity = databaseIdentity(home);
      const rowid = db.prepare('SELECT max(rowid) AS v FROM events').get().v ?? 0;
      const age = base ? now() - base.fullAt : 0;
      let out;
      if (!base || base.identity !== identity || rowid < base.rowid || age < 0 || age >= DERIVED_MAX_AGE_MS) {
        out = full(identity, rowid);
      } else if (rowid === base.rowid) {
        out = {next: base, reset: false};
      } else {
        let touched = false;
        for (const row of db.prepare('SELECT stream FROM events WHERE rowid>?').iterate(base.rowid)) {
          if (LEDGER_STREAMS.has(row.stream)) touched = true;
        }
        out = {next: {...base, rowid}, reset: false};
        if (touched) out.next.entries = readEntries();
      }
      if (databaseIdentity(home) !== identity) throw new Error('조회 중 저장소 파일 교체: 다시 읽어야 합니다');
      return out;
    });
  }

  function advance(entries, reset) {
    if (reset || !scan || entries.length < scan.index) {
      scan = {index: 0, starts: new Map(), hierarchyPath: null};
    }
    for (let i = scan.index; i < entries.length; i++) {
      stats.scanned++;
      const e = entries[i];
      if (!e || typeof e !== 'object') continue;
      if (e.kind === 'start' && typeof e.session === 'string' && e.session) {
        scan.starts.set(e.session, e);
      } else if (e.kind === 'hierarchy' && typeof e.path === 'string' && e.path) {
        scan.hierarchyPath = e.path;
      }
    }
    scan.index = entries.length;
    return scan;
  }

  function read() {
    const {next, reset} = sync();
    base = next;
    if (base.entries.some(e => e?.broken) || legacyCorrupt(base.entries)) {
      const error = new Error('원장 손상 줄이 있어 역할 목록을 확인할 수 없습니다');
      error.status = 503;
      throw error;
    }
    const state = advance(base.entries, reset);
    const hierarchy = readHierarchyCached(hierarchyCache, state.hierarchyPath);

    let sessions = null;
    let sessionsOk = true;
    try {
      sessions = listSessions();
    } catch {
      sessionsOk = false;
    }

    let procs = null;
    if (typeof readProcesses === 'function') {
      try {
        procs = readProcesses();
      } catch {
        procs = null;
      }
    }
    const procBySession = new Map();
    if (procs?.ok && Array.isArray(procs.sessions)) {
      for (const s of procs.sessions) {
        if (s?.session) procBySession.set(s.session, s);
      }
    }

    let live = null;
    if (sessionsOk && Array.isArray(sessions)) {
      live = sessions
        .filter(item => item && item.alive !== false && typeof item.session === 'string' && item.session.startsWith(SESSION_PREFIX))
        .map(item => {
          const start = state.starts.get(item.session) ?? null;
          const role = (typeof start?.role === 'string' && start.role) ? start.role : item.session.slice(SESSION_PREFIX.length);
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
    if (typeof loadSleeping === 'function') {
      try {
        const res = loadSleeping();
        if (Array.isArray(res?.sleeping)) {
          sleeping = res.sleeping.map(item => ({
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
    };
  }

  return Object.assign(read, {stats});
}
