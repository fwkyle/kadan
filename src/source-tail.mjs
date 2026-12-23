// Why: 다른 프로세스가 조회 캐시(ledger-view-v2.sqlite) 쓰기 잠금을 쥐고 있어도 대시보드의 역할·잠재움 창구가 기다리지
// 않게 한다. 2026-12-23 실측: 잠금 15초 동안 동기 대기가 이벤트 루프를 막아 같은 서버의 모든 창구가 같이 멈췄다.
// 잠겨 있으면 앞 조회의 기준점(anchor) 뒤에 붙은 원본 행만 읽어 앞 값을 이어 간다. WAL이라 읽기는 쓰기 잠금과 무관하다.
//
// 읽기만 한다(storageSnapshot). 원장·조회 캐시에 아무것도 쓰지 않는다.
// 데이터가 10배면? 새 꼬리 행 수(상한 TAIL_LIMIT)에만 비례한다. 기준점 확인은 기본키 조회 몇 번이라 원장 길이와 무관하고,
// 정상(잠기지 않은) 요청에 새 전체 읽기·새 원장 쓰기는 없다.
import {createHash} from 'node:crypto';
import {storageSnapshot, databaseIdentity} from './storage.mjs';
import {domainProjector, legacyCorrupt, ledgerStreams, validateDomainEvent} from './ledger-domains.mjs';

const LEGACY = 'ledger.jsonl';
const STREAMS = [LEGACY, ...Object.values(ledgerStreams)];
const projector = domainProjector(null);
const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
// 이보다 많이 붙었으면 이어 가지 않는다(동기 훑기가 이벤트 루프를 오래 잡지 않게).
export const TAIL_LIMIT = 5000;

// SQLite 잠금(SQLITE_BUSY)만 참이다. 손상·입출력 오류를 잠금으로 읽지 않는다. 확장 코드(BUSY_SNAPSHOT 등)는 아래 8비트가 5다.
export function isBusy(error) {
  if (Number.isInteger(error?.errcode)) return (error.errcode & 0xff) === 5;
  return /\bdatabase is locked\b|\bSQLITE_BUSY\b/.test(String(error?.message ?? ''));
}

// 앞 값이 어느 원본 상태에서 나왔는지: 파일 식별값, 마지막 rowid와 그 행의 지문, 원장 흐름마다 머리 순번과 지문.
export function sourceAnchor(home, db) {
  const rowid = db.prepare('SELECT max(rowid) AS v FROM events').get().v ?? 0;
  const head = db.prepare('SELECT seq,payload FROM heads WHERE stream=?');
  const heads = STREAMS.map(stream => {
    const row = head.get(stream);
    return row ? {stream, seq: row.seq, print: sha(row.payload)} : {stream, seq: 0, print: null};
  });
  return {identity: databaseIdentity(home), rowid, last: rowPrint(db, rowid), heads};
}
function rowPrint(db, rowid) {
  const row = rowid ? db.prepare('SELECT stream,seq,payload FROM events WHERE rowid=?').get(rowid) : null;
  return row ? sha([row.stream, row.seq, row.payload]) : null;
}

// 기준점이 가리킨 끝 행과 흐름별 머리 행이 지금도 그 자리에 같은 내용으로 있는가. 제자리 복원 뒤 줄이 더 붙은 경우도 잡는다.
// 끝 행·머리 행이 모두 같고 중간 행만 바뀐 복원은 놓친다(ledgerPrint·sourceMark와 같은 한계).
function sameBase(db, anchor, next) {
  if (rowPrint(db, anchor.rowid) !== anchor.last) return false;
  const event = db.prepare('SELECT payload FROM events WHERE stream=? AND seq=?');
  return anchor.heads.every((old, i) => {
    const now = next.heads[i];
    if (now.seq === old.seq) return now.print === old.print;
    if (now.seq < old.seq) return false;
    if (!old.seq) return true;
    const row = event.get(old.stream, old.seq);
    return Boolean(row) && sha(row.payload) === old.print;
  });
}

// 원문 한 줄 → 전체 읽기와 같은 모양의 사건. 상태표(dashboard-state-store.mjs applyRow)와 같은 투영·손상 판정이고,
// 새 영역 줄은 조회 캐시가 적용할 때와 같은 종류 검증을 거친다. 전체 읽기에서 빠지는 줄(dispatch)은 null이다.
function projectRow(row) {
  try {
    const value = JSON.parse(row.payload);
    if (row.stream !== LEGACY) validateDomainEvent(row.stream, value);
    const out = row.stream === LEGACY ? projector.legacy([value]) : projector.rows([value]);
    if (!out.length) return {entry: null, corrupt: false};
    return {entry: out[0], corrupt: legacyCorrupt(out)};
  } catch { return {entry: null, corrupt: true}; }
}

// 기준점 뒤에 붙은 원장 사건 {next, entries, corrupt}. next는 다음 조회의 기준점이다.
// 이어 붙은 것이 아니면(파일 교체·번호 감소·제자리 복원) 또는 limit을 넘으면 null: 부르는 쪽은 앞 값을 쓰지 않는다.
export function readSourceTail(home, anchor, {limit = TAIL_LIMIT} = {}) {
  return storageSnapshot(home, db => {
    if (!db) return null;
    const next = sourceAnchor(home, db);
    if (next.identity !== anchor.identity || next.rowid < anchor.rowid) return null;
    if (next.rowid - anchor.rowid > limit || !sameBase(db, anchor, next)) return null;
    const seqs = new Map(anchor.heads.map(head => [head.stream, head.seq]));
    const entries = [];
    let corrupt = false;
    // NOT INDEXED: rowid 범위로만 찾아 새 행 수만큼만 읽는다.
    for (const row of db.prepare(`SELECT stream,seq,payload FROM events NOT INDEXED
      WHERE rowid>? ORDER BY rowid`).iterate(anchor.rowid)) {
      if (!seqs.has(row.stream)) continue; // 카드·업무 사건
      if (row.seq !== seqs.get(row.stream) + 1) return null; // 앞 순번을 다시 쓴 줄
      seqs.set(row.stream, row.seq);
      const got = projectRow(row);
      if (got.corrupt) corrupt = true;
      else if (got.entry) entries.push(got.entry);
    }
    if (next.heads.some(head => seqs.get(head.stream) !== head.seq)) return null;
    if (databaseIdentity(home) !== next.identity) return null;
    return {next, entries, corrupt};
  });
}

// 쓸 앞 값이 없는데 잠겨 있을 때: 이벤트 루프에 양보하며 짧게 다시 해 본다. 끝내 잠겨 있으면 503으로 던진다.
export async function retryWhileBusy(attempt, {everyMs = 50, totalMs = 700} = {}) {
  const end = performance.now() + totalMs;
  for (;;) {
    await new Promise(resolve => { setTimeout(resolve, everyMs).unref(); });
    try { return attempt(); }
    catch (error) {
      if (!isBusy(error)) throw error;
      if (performance.now() + everyMs > end) {
        throw Object.assign(new Error('조회 캐시를 다른 프로세스가 쓰는 중입니다(잠시 뒤 다시 조회)', {cause: error}),
          {status: 503});
      }
    }
  }
}
