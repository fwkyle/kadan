// 조회 캐시를 건드리는 다른 프로세스 역할(tests/watch-ledger-query-busy.test.mjs).
//  churn <홈> <횟수>: 실제 여는 함수(openLedgerView)로 열고 쓰고 닫기를 정한 횟수만 되풀이한다.
//  hold <홈> <ms>: 배타 잠금을 잡고 'locked'를 알린 뒤 정한 시간이 지나면 스스로 푼다(부모는 동기 대기 중이라 신호를 못 준다).
import {DatabaseSync} from 'node:sqlite';
import {ledgerViewPath, metaSet, openLedgerView} from '../../src/ledger-view-store.mjs';

const [mode, home, amount] = process.argv.slice(2);
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

if (mode === 'churn') {
  process.stdout.write('ready\n');
  for (let n = 0; n < Number(amount); n++) {
    const db = openLedgerView(home);
    metaSet(db, 'fixture-churn', n);
    db.exec('COMMIT');
    db.close();
  }
} else if (mode === 'hold') {
  const db = new DatabaseSync(ledgerViewPath(home), {timeout: 5000});
  db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE');
  metaSet(db, 'fixture-hold', 1);
  process.stdout.write('locked\n');
  pause(Number(amount));
  db.exec('COMMIT');
  db.close();
} else throw new Error('모르는 방식: ' + mode);
