// Why: 감시 소비자가 원장 배열을 훑지 않고 "이번 수집"의 작은 사실만 읽게 하는 손잡이다.
// 감시 판독기는 배열 없이 이 손잡이만 내준다(PR 2b). 평범한 배열(CLI·단위 시험)은 예전 배열 계산을 그대로 쓴다.
// 손잡이는 한 번의 수집을 대표하는 불변 값이다: 뒤 수집이 접힌 상태를 전진시켜도 앞 손잡이가 내준 상태는 바뀌지 않는다.
// 이 데이터가 10배면? 손잡이가 드는 것은 세대·위치·새로 붙은 꼬리·고정 길이 꼬리 창·접힌 상태(열쇠 수에 비례)뿐이다.
// 종류·범위·카드 조회는 호출 동안만 읽기 전용으로 읽고 버린다(watch-ledger-query.mjs).
import {createHash} from 'node:crypto';
import {WATCH_KINDS} from './watch-kinds.mjs';

const attached = new WeakMap();   // 배열 → {length, handle} (시험·주입 배열용)
const handles = new WeakSet();

export function attachWatchLedgerHandle(entries, handle) {
  if (Array.isArray(entries) && handle) attached.set(entries, {length: entries.length, handle});
}

export const isWatchLedgerHandle = value => handles.has(value);

// 손잡이 자체면 그대로, 손잡이가 붙은 배열이면 그 손잡이. 배열 길이가 수집 뒤 바뀌면 기존 배열 판정으로 돌아간다.
export function watchLedgerHandle(entries) {
  if (entries && typeof entries === 'object' && handles.has(entries)) return entries;
  const hit = Array.isArray(entries) ? attached.get(entries) : undefined;
  return hit && hit.length === entries.length ? hit.handle : null;
}

// 접힌 상태 하나. 손잡이가 없거나 그 조회(raw·projected)에 없는 상태면 null이고, 부르는 쪽은 배열 계산으로 간다.
export function watchLedgerFold(entries, name) {
  return watchLedgerHandle(entries)?.fold(name) ?? null;
}

// 배열 판정 함수에 넘길 사건 목록. 평범한 배열은 그대로, 손잡이는 그 종류만 호출 시점에 읽은 임시 배열이다(위치순).
// 부르는 쪽은 그 종류만 읽는 판정에만 쓰고, 함수가 끝나면 놓는다(어디에도 보관하지 않는다).
// 이 데이터가 10배면? 색인에 있는 종류는 그 종류 건수만큼, 없는 종류(send·plan 등)는 한 번 흘려 읽는 시간이 10배다.
export function watchEntries(entries, kinds) {
  const handle = entries && typeof entries === 'object' && handles.has(entries) ? entries : null;
  return handle ? handle.scan(kinds) : entries;
}

// 카드 판정(card-center·발령 상태)에 넘길 사건 목록. 평범한 배열은 그대로, 손잡이는 그 카드들을 가리키는 사건
// (정식 주소·짧은 ID)과 extra 종류(기본: 확정 인계가 든 handover)만 호출 동안 읽은 임시 배열이다(위치순).
// 카드별 판정은 그 카드를 가리키는 발령·완료·계획과 인계만 읽으므로 전체 배열로 계산한 것과 같다.
// 이 데이터가 10배면? 그 카드들의 사건 수와 extra 종류 건수만큼만 읽는다.
export function watchCardEntries(entries, cards, extra = ['handover']) {
  const handle = entries && typeof entries === 'object' && handles.has(entries) ? entries : null;
  if (!handle) return entries;
  const addresses = new Set();
  for (const card of cards ?? []) {
    if (typeof card === 'string') addresses.add(card);
    else for (const value of [card?.key, card?.id]) if (typeof value === 'string' && value) addresses.add(value);
  }
  return handle.refs([...addresses], extra);
}

// 접힌 상태 정의: {name, view:'raw'|'projected'|'both', kinds, init(), clone(state), apply(state, entry), dump(state)}
// apply는 정의의 kinds에 든 사건만 순서대로 받는다. clone은 상태만 얕게 복사한다(사건 객체는 공유).
export function createWatchFoldSet(defs) {
  const names = new Set();
  for (const def of defs) {
    if (names.has(def.name)) throw new Error(`접힌 상태 이름 중복: ${def.name}`);
    names.add(def.name);
  }
  const ofView = view => defs.filter(def => def.view === view || def.view === 'both');
  const byKind = view => {
    const map = new Map();
    for (const def of ofView(view)) for (const kind of def.kinds) map.set(kind, [...(map.get(kind) ?? []), def]);
    return map;
  };
  const kindMaps = {raw: byKind('raw'), projected: byKind('projected')};
  return {
    defs,
    kinds: view => [...kindMaps[view].keys()],
    // 처음부터: 그 조회의 사건을 위치순으로 받는다.
    seed(view, entries) {
      const states = new Map(ofView(view).map(def => [def.name, def.init()]));
      const map = kindMaps[view];
      for (const entry of entries) for (const def of map.get(entry?.kind) ?? []) def.apply(states.get(def.name), entry);
      return states;
    },
    // 꼬리만큼 전진. 바뀌는 상태만 복사해 새 Map을 만든다(앞 손잡이가 든 상태는 그대로다).
    advance(states, view, tail) {
      const map = kindMaps[view];
      let next = states;
      const copied = new Set();
      for (const entry of tail) {
        for (const def of map.get(entry?.kind) ?? []) {
          if (!copied.has(def.name)) {
            if (next === states) next = new Map(states);
            next.set(def.name, def.clone(states.get(def.name)));copied.add(def.name);
          }
          def.apply(next.get(def.name), entry);
        }
      }
      return next;
    },
    // 처음 읽기 전용: 아직 어느 손잡이에도 내주지 않은 상태를 제자리에서 전진한다(조각마다 복사하지 않는다).
    absorb(states, view, entries) {
      const map = kindMaps[view];
      for (const entry of entries) for (const def of map.get(entry?.kind) ?? []) def.apply(states.get(def.name), entry);
      return states;
    },
    // 정기 대조용 지문: 정의의 dump를 JSON으로 적은 값.
    digests(view, states) {
      return Object.fromEntries(ofView(view).map(def => [def.name,
        createHash('sha256').update(JSON.stringify(def.dump(states.get(def.name)))).digest('hex')]));
    },
  };
}

const indexed = names => {
  for (const name of names) {
    if (!WATCH_KINDS.has(name)) throw new Error(`감시 수집 손잡이: 색인에 없는 종류 조회(${name})`);
  }
  return names;
};

// 손잡이 하나. states는 그 조회의 접힌 상태 Map, query는 호출 시점 읽기 묶음(없으면 그 조회는 던진다).
//  - tail: 직전 수집 뒤에 붙은 사건(그 조회 기준). from은 그 직전 수집의 위치이고, 처음 읽은 수집은 from=null·tail=[]다
//    (과거 전체를 꼬리로 내주지 않는다. 처음 읽은 내용은 접힌 상태와 꼬리 창으로만 남는다).
//  - window: 그 조회의 마지막 사건 최대 WATCH_WINDOW건(고정 길이, 읽기 전용).
export function createWatchLedgerHandle({view, generation, position, count, from = null, tail = [], window = [],
  states, facts = {}, query = null}) {
  const need = () => {
    if (!query) throw new Error('감시 수집 손잡이: 조회 함수 없음');
    return query;
  };
  const handle = Object.freeze({
    view, generation, position, count, from, tail, window, facts,
    // 이 수집의 사건은 읽기 단계에서 손상 줄이 없음을 확인했다(손상 줄이면 읽기가 던진다).
    brokenChecked: true,
    fold: name => states.get(name) ?? null,
    // 종류(와 열쇠)의 마지막 사건 1건. 접힌 'last'에 있는 종류는 메모리에서, 아니면 종류 색인 조회 1번.
    lastOf(kind, key = null) {
      const last = states.get('last');
      if (last && key === null && last.kinds.has(kind)) return last.byKind.get(kind) ?? null;
      indexed([kind]);
      return need().lastOf(kind, key);
    },
    // 색인된 종류의 사건(위치순). 색인에 없는 종류는 조용히 비지 않고 던진다(scan을 쓴다).
    kind: (names, range = {}) => need().kind(indexed([...new Set(typeof names === 'string' ? [names] : names)]), range),
    // 이 위치 뒤에 붙은 사건 전부(위치순). 방금 기록한 요청 뒤처럼 짧은 구간에만 쓴다.
    since: after => need().since(after),
    // 그 종류만 읽은 임시 배열. 색인에 없는 종류가 섞이면 조회 전체를 한 번 흘려 읽는다. kinds가 없으면 전부다.
    scan: (kinds = null) => need().scan(kinds ? [...new Set(kinds)] : null),
    // 카드 주소(정식 주소·짧은 ID)를 가리키는 사건과 extra 종류(색인된 것)의 사건을 위치순으로.
    refs: (cards, extra = []) => need().refs(cards, indexed([...new Set(extra)])),
  });
  handles.add(handle);
  return handle;
}
