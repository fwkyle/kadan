// Why: 대시보드 요약은 원장에서 마지막 autopilot 사건 하나와 "비서 생존 판정에 예외가 있는가"만 쓴다.
// 그 둘을 얻으려고 원장 전체(2026-12-18 사본 21.6만 건)를 JS 객체로 올려 프로세스 끝까지 들고 있지 않는다.
// SQL 안에서 거른 행만 읽고, 영역별 커서 뒤 새 행만 본다. 보관하는 것은 커서·지문·사건 하나·예외 표시뿐이다.
// 10배 이력: 첫 호출(또는 어긋남 뒤)만 흐름 전체를 SQL 안에서 훑는다(JS 객체는 걸린 행만). 이후 비용은 새 행 수에 비례한다.
//
// 비서 판정(buildTree와 같게): 역할 트리의 칸은 세션 이름(없으면 kadan-<역할>)이 열쇠이고, 그 칸의 역할은 처음 본 사건의 역할이다.
// 원장 사건의 역할이 세션 이름에서 나온 역할(roleFromSession)과 늘 같으면, 살아 있는 세션 S의 칸 역할은 roleFromSession(S)다
// (인계가 다시 쓰는 send·done도 세션과 역할을 같이 바꿔 어긋나지 않는다). 어긋난 사건이 비서에 걸리면(역할이 비서인데 세션이
// kadan-비서가 아님, 또는 세션이 kadan-비서·비서인데 역할이 다름) 그때만 exception을 켠다. 부르는 쪽은 옛 경로(원장 전체 +
// buildTree)로 정확히 판정한다. 2026-12-18 사본에는 어긋난 사건이 6건이고 비서에 걸린 것은 0건이다.
import {createHash} from 'node:crypto';
import {databaseIdentity, storageMode, transaction} from './storage.mjs';
import {ledgerStreams} from './ledger-domains.mjs';

const LEGACY = 'ledger.jsonl';
const STREAMS = [LEGACY, ...Object.values(ledgerStreams)];
const SECRETARY = '비서';
const SECRETARY_SESSIONS = ['kadan-비서', '비서'];
const sha = text => createHash('sha256').update(text).digest('hex');
const roleFromSession = s => typeof s === 'string' && s.startsWith('kadan-') ? s.slice('kadan-'.length) : s;

// 비서에 걸린 어긋난 사건인가(보수적으로 판정: 우편 투영에서 빠지는 사건도 센다 — 예외면 정확한 옛 경로로 갈 뿐이다).
export function touchesSecretary(entry) {
  if (!entry || !entry.role || !entry.session) return false;
  if (entry.role === roleFromSession(entry.session)) return false;
  return entry.role === SECRETARY || SECRETARY_SESSIONS.includes(entry.session);
}

const AUTOPILOT_STREAMS = [LEGACY, ledgerStreams.system];
const AUTOPILOT_SQL = `SELECT seq, payload FROM events WHERE stream=? AND seq>? AND json_valid(payload)
  AND json_extract(payload,'$.kind')='autopilot' ORDER BY seq DESC LIMIT 1`;
const SECRETARY_SQL = `SELECT payload FROM events WHERE stream=? AND seq>? AND json_valid(payload)
  AND (json_extract(payload,'$.role')=? OR json_extract(payload,'$.session') IN (?,?))`;

// 대시보드 요약 한 벌이 쓰는 판독기. 상태는 이 판독기 안에만 둔다(모듈 전역 아님).
// read(): 저장소가 없으면 null(부르는 쪽이 옛 경로로 읽는다). 있으면 {autopilot, exception}.
// 순번 감소·커서 행 지문 다름·DB 파일 교체는 처음부터 다시 훑는다(조용히 이어 붙이지 않는다).
export function createSummaryLedgerReader(home) {
  let state = null;
  const stats = {full: 0, incremental: 0, unchanged: 0};
  const fresh = identity => ({identity, cursors: new Map(), prints: new Map(),
    autopilot: null, autopilotRank: null, exception: false});

  function drifted(db, st, heads) {
    for (const stream of STREAMS) {
      const had = st.cursors.get(stream) ?? 0, head = heads.get(stream), seq = head?.seq ?? 0;
      if (seq < had) return true;
      if (!had) continue;
      const payload = seq === had ? head.payload
        : db.prepare('SELECT payload FROM events WHERE stream=? AND seq=?').get(stream, had)?.payload;
      if (payload == null || sha(payload) !== st.prints.get(stream)) return true;
    }
    return false;
  }

  function advance(db, st, heads) {
    let changed = false;
    for (const stream of STREAMS) {
      const had = st.cursors.get(stream) ?? 0, head = heads.get(stream), seq = head?.seq ?? 0;
      if (seq === had) continue;
      changed = true;
      // 원장 투영 순서: 옛 원문(ledger.jsonl)이 먼저, 새 영역 사건이 뒤. 영역 안에서는 순번 순서다.
      // autopilot은 시스템 영역 사건이다(작업·우편 영역에는 쓰기 검증이 막는다). 옛 원문까지 함께 본다.
      const last = AUTOPILOT_STREAMS.includes(stream) ? db.prepare(AUTOPILOT_SQL).get(stream, had) : null;
      if (last) {
        const rank = [stream === LEGACY ? 0 : 1, last.seq];
        const better = !st.autopilotRank || rank[0] > st.autopilotRank[0] ||
          (rank[0] === st.autopilotRank[0] && rank[1] > st.autopilotRank[1]);
        if (better) {
          const value = JSON.parse(last.payload);
          // 원장 투영(publicEvent)과 같게 저장 순번 필드는 뺀다. 옛 원문 행은 그대로 둔다.
          if (stream !== LEGACY) delete value._ledgerOrder;
          st.autopilot = Object.freeze(value);
          st.autopilotRank = rank;
        }
      }
      if (!st.exception) {
        for (const row of db.prepare(SECRETARY_SQL).iterate(stream, had, SECRETARY, ...SECRETARY_SESSIONS)) {
          if (touchesSecretary(JSON.parse(row.payload))) { st.exception = true; break; }
        }
      }
      st.cursors.set(stream, seq);
      st.prints.set(stream, sha(head.payload));
    }
    return changed;
  }

  function read() {
    if (storageMode(home) === 'none') return null;
    // 이미 열린 읽기 스냅숏이 있으면 그 연결을 같이 쓴다(storage.mjs transaction).
    return transaction(home, db => {
      const identity = databaseIdentity(home);
      const marks = STREAMS.map(() => '?').join(',');
      const heads = new Map(db.prepare(`SELECT stream,seq,payload FROM heads WHERE stream IN (${marks})`)
        .all(...STREAMS).map(r => [r.stream, {seq: r.seq, payload: r.payload}]));
      try {
        if (!state || state.identity !== identity || drifted(db, state, heads)) {
          const st = fresh(identity);
          advance(db, st, heads);
          state = st; stats.full++;
        } else if (advance(db, state, heads)) stats.incremental++;
        else stats.unchanged++;
      } catch (error) {
        // 일부 영역만 커서가 나아간 상태를 남기지 않는다. 다음 호출은 처음부터 다시 훑는다.
        state = null;
        throw error;
      }
      return {autopilot: state.autopilot, exception: state.exception};
    }, {readOnly: true});
  }
  return {read, info: () => ({...stats})};
}
