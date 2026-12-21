// Why: 감시 소비자가 원장 배열을 훑지 않고 "이번 수집"의 작은 사실만 읽게 하는 손잡이다.
// PR 2a에서는 기존 배열에 WeakMap으로 붙는다. 손잡이가 없는 평범한 배열(CLI·단위 시험)은 예전 배열 계산을 그대로 쓴다.
// 손잡이는 한 번의 수집을 대표하는 불변 값이다: 뒤 수집이 접힌 상태를 전진시켜도 앞 손잡이가 내준 상태는 바뀌지 않는다.
// 이 데이터가 10배면? 손잡이가 드는 것은 세대·위치·새로 붙은 꼬리·접힌 상태(열쇠 수에 비례)뿐이다.
import {createHash} from 'node:crypto';

const attached = new WeakMap();   // 배열 → {length, handle}

export function attachWatchLedgerHandle(entries, handle) {
  if (Array.isArray(entries) && handle) attached.set(entries, {length: entries.length, handle});
}

// 배열 길이가 수집 뒤 바뀌면 기존 배열 판정으로 돌아간다.
export function watchLedgerHandle(entries) {
  const hit = Array.isArray(entries) ? attached.get(entries) : undefined;
  return hit && hit.length === entries.length ? hit.handle : null;
}

// 접힌 상태 하나. 손잡이가 없거나 그 조회(raw·projected)에 없는 상태면 null이고, 부르는 쪽은 배열 계산으로 간다.
export function watchLedgerFold(entries, name) {
  return watchLedgerHandle(entries)?.fold(name) ?? null;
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
    // 처음부터: 그 조회의 사건(종류 색인에서 읽은 것)을 위치순으로 받는다.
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
    // 정기 대조용 지문: 정의의 dump를 JSON으로 적은 값.
    digests(view, states) {
      return Object.fromEntries(ofView(view).map(def => [def.name,
        createHash('sha256').update(JSON.stringify(def.dump(states.get(def.name)))).digest('hex')]));
    },
  };
}

// 손잡이 하나. states는 그 조회의 접힌 상태 Map, query는 드문 조회용 SQL 함수 묶음(없으면 그 조회는 던진다).
export function createWatchLedgerHandle({view, generation, position, count, tail, states, facts = {}, query = null}) {
  const need = () => {
    if (!query) throw new Error('감시 수집 손잡이: 조회 함수 없음');
    return query;
  };
  return Object.freeze({
    view, generation, position, count, tail, facts,
    // 이 수집의 사건은 읽기 단계에서 손상 줄이 없음을 확인했다(손상 줄이면 읽기가 던진다).
    brokenChecked: true,
    fold: name => states.get(name) ?? null,
    // 종류(와 열쇠)의 마지막 사건 1건. 접힌 'last'에 있는 종류는 메모리에서, 아니면 종류 색인 조회 1번.
    lastOf(kind, key = null) {
      const last = states.get('last');
      if (last && key === null && last.kinds.has(kind)) return last.byKind.get(kind) ?? null;
      return need().lastOf(kind, key);
    },
    kind: (names, range = {}) => need().kind(names, range),
    since: after => need().since(after),
  });
}
