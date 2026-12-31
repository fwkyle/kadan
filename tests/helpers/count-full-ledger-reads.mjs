// 자식 CLI에 `--import`로 얹어 원장을 처음부터 읽은 횟수를 센다(이어 읽기는 `seq>?`가 붙어 세지 않는다). 끝날 때 KADAN_TEST_READS 파일에 적는다.
import fs from 'node:fs';
import {StatementSync} from 'node:sqlite';

let full = 0;
const iterate = StatementSync.prototype.iterate;
StatementSync.prototype.iterate = function (...args) {
  if (/FROM events WHERE stream=\? ORDER BY seq/u.test(this.sourceSQL) && args.at(-1) === 'ledger.jsonl') full++;
  return iterate.apply(this, args);
};
process.on('exit', () => fs.writeFileSync(process.env.KADAN_TEST_READS, String(full)));
