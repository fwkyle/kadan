// Why: 감시 보고 저장과 업무 마감이 쓰기 잠금을 쥔 채 원장·카드·업무를 처음부터 읽었다(2026-12-29 실측: 한 번에 약 10 CPU초,
// 바쁠 때 47~53초). 쓰기 대기 한도는 15초라 그동안 다른 쓰기가 database is locked로 실패할 수 있다(TODO:KDN-TODO-259·484).
// 잠금을 잡기 전에 한 번 다 읽어 두고(readAhead), 잠금 안에서는 같은 읽개로 그 뒤에 붙은 줄만 이어 읽는다.
//
// 판정은 예전처럼 잠금 안에서 최신 값으로 한다. 읽어 둔 값만 보고 정하는 것은 없다.
// 미리 읽기는 실패해도 넘어간다: 잠금 안의 읽기가 예전처럼 처음부터 읽고 같은 오류를 낸다.
// 읽은 것은 이 객체만 들고 있다. 이어 읽기의 공용 자리(ledger-incremental.mjs)에 두면 대시보드처럼 오래 사는 프로세스가
// 업무 하나를 마감한 뒤로 원장 전체를 계속 들고 있게 된다.
// 이 데이터가 10배면? 잠금 밖의 첫 읽기가 10배다. 잠금 안의 읽기는 새로 붙은 줄 수와 카드·업무 수(현재값 한 줄씩)에 비례한다.
import {assertWritable,databaseIdentity,storageMode,transaction} from './storage.mjs';
import {readLedger} from './ledger.mjs';
import {ledgerStreams} from './ledger-domains.mjs';
import {readLedgerIncremental} from './ledger-incremental.mjs';
import {createWatchStoreReaders} from './watch-store-cache.mjs';

// 이어 읽기는 현재값(heads)의 순번으로 새 줄이 있는지 안다. 현재값이 이력(events)보다 뒤처진 손상에서는 새 줄을 놓치므로,
// checkHeads를 켠 쪽은 읽을 때마다 그런 스트림이 있는지 본다. first는 처음 한 번(카드·업무 수만큼), next는 그 뒤 붙은 줄만 본다.
// 원장은 처음에 이력을 통째로 읽어 first가 필요 없다. 카드·업무의 현재값 없는 이력은 예전 목록도 세지 않는다.
const LEDGER = ['ledger.jsonl', ...Object.values(ledgerStreams)].map(name => `'${name}'`).join(',');
const behindIn = kind => ({
  first: `SELECT 1 FROM heads h WHERE h.stream>='${kind}/' AND h.stream<'${kind}0'
    AND EXISTS (SELECT 1 FROM events e WHERE e.stream=h.stream AND e.seq>h.seq) LIMIT 1`,
  next: `SELECT 1 FROM events e NOT INDEXED CROSS JOIN heads h ON h.stream=e.stream
    WHERE e.rowid>? AND e.stream>='${kind}/' AND e.stream<'${kind}0' AND e.seq>h.seq LIMIT 1`,
});
const BEHIND = {
  readEntries: {next: `SELECT 1 FROM events e NOT INDEXED LEFT JOIN heads h ON h.stream=e.stream
    WHERE e.rowid>? AND e.stream IN (${LEDGER}) AND e.seq>coalesce(h.seq,0) LIMIT 1`},
  readCards: behindIn('cards'), readWorks: behindIn('works'),
};

// checkHeads: 카드·업무 읽기의 거절을 예전 목록 읽기로 되돌려 받는 쪽만 켠다(decisions.mjs, automatic-review.mjs).
export function createReadAhead(home, {checkHeads = false} = {}) {
  const held = new Map(), stores = createWatchStoreReaders(home), checked = new Map();
  const damaged = message => () => { throw new Error(message); };
  // behind: 현재값이 뒤처졌을 때 대신 하는 일. 원장은 이력을 처음부터 읽고, 카드·업무는 손상으로 거절한다.
  const guarded = (name, read, behind) => () => {
    if (!checkHeads || storageMode(home) === 'none') return read();
    const identity = databaseIdentity(home), had = checked.get(name), {first, next} = BEHIND[name];
    const now = transaction(home, db => {
      const {version} = db.prepare('SELECT coalesce(max(rowid),0) AS version FROM events').get();
      const known = had?.identity === identity && had.version <= version;
      const found = known ? db.prepare(next).get(had.version) : first && db.prepare(first).get();
      return found ? null : {identity, version};
    }, {readOnly: true});
    if (!now) return behind(); // 확인한 자리를 옮기지 않는다: 다음 읽기도 같은 손상을 본다
    const value = read();
    checked.set(name, now);
    return value;
  };
  const readers = {
    readEntries: guarded('readEntries', () => readLedgerIncremental(home, {held}), () => readLedger(home)),
    readCards: guarded('readCards', stores.cards.read, damaged('카드 이력 손상')),
    readWorks: guarded('readWorks', stores.works.read, damaged('업무 이력 손상')),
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
