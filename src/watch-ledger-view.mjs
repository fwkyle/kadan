// Why: SQL에서 검증한 사건을 감시기 RAM에 원장 배열로 다시 보관하지 않는다.
// 이 판독은 새로 붙은 위치만 읽어 받는 쪽(접힌 상태·꼬리 창)에 조각으로 흘려 주고, 자기는 세대·위치·건수와
// 정기 대조용 구간 지문(수십 바이트)만 든다. 이 데이터가 10배면? 처음 읽는 시간만 10배고 상주는 그대로다.
import {createHash} from 'node:crypto';
import {beginWatchReplay} from './watch-replay-metrics.mjs';
import {domainProjector} from './ledger-domains.mjs';
import {sourceViewValues} from './ledger-view.mjs';

// 감시 판정이 읽지 않는 것만 줄인다(실측 2026-10-25 운영 사본: 이 둘이 사건 JSON 52MiB 중 약 27MiB).
//  - 종류 watch-cycle·watch-scope: 감시기가 기록만 하고 소비자가 없다. 그러나 사건의 개수·순서를 쓰는 곳이 있다
//    (ExplainAI의 마지막 5,000건 창, 독립검수 F3). 그래서 항목을 빼지 않고 **작은 자리표(kind·by·t·순번)**로 바꿔
//    개수·순서·위치를 원문 그대로 둔다. 자리표에는 나머지 필드(약 1.3KB)가 없다.
//  - send의 roleInstructions: 받는 쪽 지침 적용 기록(약 630B). 감시 소비자가 읽지 않는다.
// 원문(SQL)과 우편 조회는 그대로다. 다른 필드·종류·순서는 바꾸지 않는다.
export const WATCH_ARRAY_STUB_KINDS = new Set(['watch-cycle', 'watch-scope']);
const stubOf = entry => {
  const stub = {kind: entry.kind, by: entry.by, t: entry.t};
  if (Object.hasOwn(entry, '_ledgerOrder')) stub._ledgerOrder = entry._ledgerOrder;
  return stub;
};
const slimEntry = entry => {
  if (WATCH_ARRAY_STUB_KINDS.has(entry.kind)) return stubOf(entry);
  if (entry.kind !== 'send' || !Object.hasOwn(entry, 'roleInstructions')) return entry;
  const {roleInstructions, ...rest} = entry;
  return rest;
};

// 조회 행(위치·stream·seq)을 감시 사건 규칙(자리표·필드 슬림)으로 읽는다. 손상 줄이면 던진다.
export function loadWatchRows(source, projector, rows) {
  const values = sourceViewValues(source, rows);
  return rows.map((row, index) => {
    const entry = (row.stream === 'ledger.jsonl' ? projector.legacy([values[index]])
      : projector.rows([values[index]]))[0];
    if (entry == null || entry.broken) throw new Error('원장 손상: 감시 사건 조회 불가');
    return slimEntry(entry);
  });
}

// 원문 행 (after, upTo]를 감시 사건 규칙으로 읽는다. 증분 읽기·정기 대조·호출 시점 조회가 같은 규칙을 쓴다.
// domain ''은 통합 조회, 'watch'는 감시 투영(주소 해석 뒤 남는 위치)이다. 원장이 10배면 처음부터 읽는 시간만 10배다.
export function readWatchRows(store, projector, after, upTo, limit = 256, domain = '') {
  const query = store.prepare(`SELECT v.position,r.stream,r.seq FROM views v
    JOIN source_rows r USING(position) WHERE v.domain=? AND v.position>? AND v.position<=?
    ORDER BY v.position LIMIT ?`);
  const rows = query.all(domain, after, upTo, limit);
  const entries = rows.length ? loadWatchRows(store.source, projector, rows) : [];
  return {entries, positions: rows.map(row => row.position), skipped: 0, rows: rows.length,
    last: rows.length ? rows.at(-1).position : after};
}

const digestInto = (hash, entries) => {
  for (const entry of entries) hash.update(JSON.stringify(entry)).update('\n');
};
const openSegment = from => ({from, count: 0, hash: createHash('sha256')});
const extendSegment = (segment, entries) => {
  if (!segment || !entries.length) return segment;
  const hash = segment.hash.copy();
  digestInto(hash, entries);
  return {from: segment.from, count: segment.count + entries.length, hash};
};

// 증분 판독 하나. view(store, info, {restart, start, step})는 새 조각마다 step(acc, entries, positions)을 불러 받는 쪽 상태(acc)를
// 전진시키고, 끝까지 성공했을 때만 자기 위치와 acc를 함께 바꾼다(읽다 던지면 둘 다 그대로다).
//  - start(previous): 이어 읽을 때는 앞 수집의 acc를, 처음부터 읽을 때는 null을 받아 이번 읽기의 acc를 돌려준다.
//  - restart: 받는 쪽 사정으로 처음부터 다시 읽어야 할 때의 계측 원인(없으면 null).
// 결과: {generation, position, count, skipped, from, continued, extra}. from은 이번에 읽기 시작한 위치다.
export function createWatchLedgerView(metrics = null) {
  let state = null, resetPending = false;
  const projector = domainProjector(null);
  const view = (store, info, {restart = null, start = previous => previous, step = acc => acc} = {}) => {
    if (store && store.viewDomain !== '') throw new Error('감시 사건은 원문 조회 영역이 필요합니다');
    const counts = store?.prepare("SELECT value FROM meta WHERE key='counts'").get()?.value;
    const total = counts ? JSON.parse(counts)['']?.total ?? 0 : 0;
    const previous = !restart && state?.generation === info.generation && state.position <= info.position ? state : null;
    if (previous?.position === info.position && previous.count + previous.skipped === total) {
      return {...view.peek(), from: previous.position, continued: true, changed: false};
    }
    // 원인은 실제로 일어난 것 하나만 센다: 세대 교체·위치 후퇴가 먼저고, 받는 쪽 사정(restart)은 그 둘이 아닐 때다.
    const cause = !state ? resetPending ? 'reset' : 'initial'
      : state.generation !== info.generation ? 'generation'
        : state.position > info.position ? 'retreat' : restart ?? 'retreat';
    const finishReplay = !previous ? beginWatchReplay(metrics, 'raw', cause) : null;
    try {
      const from = previous?.position ?? 0;
      let position = from, count = previous?.count ?? 0, skipped = previous?.skipped ?? 0;
      // 구간 지문: 직전 정기 대조 뒤로 이 판독이 받는 쪽에 넘긴 사건의 누적 해시. 대조가 진행 중이면 다음 구간도 함께 쌓는다.
      let segment = previous?.segment ?? openSegment(0), pending = previous?.pending ?? null;
      let extra = start(previous ? previous.extra : null);
      if (store) {
        while (true) {
          const chunk = readWatchRows(store, projector, position, info.position);
          if (!chunk.rows) break;
          segment = extendSegment(segment, chunk.entries);pending = extendSegment(pending, chunk.entries);
          extra = step(extra, chunk.entries, chunk.positions);
          count += chunk.entries.length;skipped += chunk.skipped;position = chunk.last;
        }
      }
      if (count + skipped !== total) throw new Error('감시 사건 조회 개수 불일치');
      // 바깥 commit이 실패해도 이 상태는 검증된 원본 prefix다. 다음 조회의 세대/끝 위치를 다시 확인한다.
      state = {generation: info.generation, position: info.position, count, skipped, segment, pending, extra};
      resetPending = false;
      return {...view.peek(), from, continued: Boolean(previous), changed: true};
    } finally { finishReplay?.(); }
  };
  // 정기 대조용: 지금 증분 상태(세대·위치·건수·받는 쪽 상태). 사건 배열은 없다.
  view.peek = () => state && {generation: state.generation, position: state.position, count: state.count,
    skipped: state.skipped, segmentFrom: state.segment.from, extra: state.extra};
  // 전체 대조 시작: 지금까지의 구간 (from, position] 지문을 고정해 내주고, 그 뒤 사건을 다음 구간으로 따로 쌓기 시작한다.
  view.segment = () => {
    if (!state) return null;
    state = {...state, pending: openSegment(state.position)};
    return {generation: state.generation, from: state.segment.from, position: state.position,
      count: state.segment.count, digest: state.segment.hash.copy().digest('hex'), skipped: state.skipped};
  };
  // 대조가 일치했다: 구간 시작을 그 위치로 옮긴다. 그 사이 세대가 바뀌었거나 다시 읽었으면 아무것도 하지 않는다.
  view.confirmSegment = mark => {
    if (!state || state.generation !== mark.generation || state.segment.from !== mark.from ||
        state.pending?.from !== mark.position) return false;
    state = {...state, segment: state.pending, pending: null};
    return true;
  };
  // reset 원인은 여기서 보관하고, 실제 다음 전체 읽기를 시작할 때 한 번 센다. 받는 쪽 상태도 함께 놓는다.
  view.reset = () => { state = null; resetPending = true; };
  view.projector = projector;
  return view;
}
