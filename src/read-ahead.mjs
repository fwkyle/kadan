// Why: 감시 보고 저장과 업무 마감이 쓰기 잠금을 쥔 채 원장·카드·업무를 처음부터 읽었다(2026-12-29 실측: 한 번에 약 10 CPU초,
// 바쁠 때 47~53초). 쓰기 대기 한도는 15초라 그동안 다른 쓰기가 database is locked로 실패할 수 있다(TODO:KDN-TODO-259·484).
// 잠금을 잡기 전에 한 번 다 읽어 두고(readAhead), 잠금 안에서는 같은 읽개로 그 뒤에 붙은 줄만 이어 읽는다.
//
// 판정은 예전처럼 잠금 안에서 최신 값으로 한다. 읽어 둔 값만 보고 정하는 것은 없다.
// 미리 읽기는 실패해도 넘어간다: 잠금 안의 읽기가 예전처럼 처음부터 읽고 같은 오류를 낸다.
// 읽은 것은 이 객체만 들고 있다. 이어 읽기의 공용 자리(ledger-incremental.mjs)에 두면 대시보드처럼 오래 사는 프로세스가
// 업무 하나를 마감한 뒤로 원장 전체를 계속 들고 있게 된다.
// 이 데이터가 10배면? 잠금 밖의 첫 읽기가 10배다. 잠금 안의 읽기는 새로 붙은 줄 수와 카드·업무 수(현재값 한 줄씩)에 비례한다.
import {assertWritable} from './storage.mjs';
import {readLedgerIncremental} from './ledger-incremental.mjs';
import {createWatchStoreReaders} from './watch-store-cache.mjs';

export function createReadAhead(home) {
  const held = new Map(), stores = createWatchStoreReaders(home);
  const readers = {
    readEntries: () => readLedgerIncremental(home, {held}),
    readCards: stores.cards.read,
    readWorks: stores.works.read,
  };
  return {
    ...readers,
    readAhead(names = Object.keys(readers)) {
      try {
        assertWritable(home); // 쓸 수 없는 홈이면 읽지 않는다. 잠금 쪽이 바로 거절한다.
        for (const name of names) readers[name]();
      } catch { /* 잠금 안의 읽기가 같은 오류를 낸다 */ }
    },
  };
}
