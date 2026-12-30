// Why: 감시기의 실제 연결(cmdWatch)에서 한 주기에 카드·업무의 끝 줄을 몇 번 훑는지 센다. 감시 본체는 돌리지 않는다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {registerHooks} from 'node:module';
import {DatabaseSync, StatementSync} from 'node:sqlite';

delete process.env.TMUX;delete process.env.TMUX_PANE;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-cycle-reads-'));
Object.assign(process.env, {KADAN_HOME:home, KADAN_NOTIFY:'off', KADAN_WINDOW:'none'});
registerHooks({load(url, context, next) {
  const loaded = next(url, context);
  return url.endsWith('/src/watch-runner.mjs')
    ? {...loaded, source:'export async function runWatch(options) { globalThis.__watchOptions = options; }'} : loaded;
}});
const {createDatabase, writeStorageMarker, storagePath} = await import('../../src/storage.mjs');
const {appendLedger} = await import('../../src/ledger.mjs');
const {CardStore} = await import('../../src/card-store.mjs');
const {WorkStore} = await import('../../src/work-store.mjs');
const {floor} = await import('../../src/floor.mjs');
const {cmdWatch} = await import('../../src/commands/watch.mjs');

createDatabase(home);writeStorageMarker(home, 'sqlite');
const cards = new CardStore(home), works = new WorkStore(home);
cards.create({repo:'repo', id:'a', repoPath:home, body:'# a'});
works.create({key:'repo/w', title:'업무', goal:'결과', scope:'범위', acceptance:'조건', owner:'시험-감독', repoPath:home});
appendLedger({kind:'start', role:'시험-감독', session:'kadan-시험-감독', panePid:1}, home);
floor.list = () => [];
const print = console.log;console.log = () => {};
await cmdWatch([], {});
console.log = print;

// 카드·업무의 끝 줄(heads)을 통째로 훑은 횟수.
const scans = {}, sqlOf = new WeakMap(), {prepare} = DatabaseSync.prototype, {iterate} = StatementSync.prototype;
DatabaseSync.prototype.prepare = function (sql) {
  const made = prepare.call(this, sql);
  sqlOf.set(made, sql);
  return made;
};
StatementSync.prototype.iterate = function (...args) {
  if (/FROM heads WHERE stream GLOB \?/.test(sqlOf.get(this) ?? '')) {
    const name = String(args[0]).split('/')[0];scans[name] = (scans[name] ?? 0) + 1;
  }
  return iterate.apply(this, args);
};
const {reads, readEntries, readCards, readWorks} = globalThis.__watchOptions;
const cycle = (between = () => {}) => {
  reads.begin();for (const name of Object.keys(scans)) delete scans[name];
  const result = {entries:Boolean(readEntries())};
  between();
  try {
    result.cards = readCards().map(card => `${card.key}:${card.status}`);
  } catch (error) { result.cardError = error.message; }
  result.works = readWorks().map(work => work.key);
  return {...result, scans:{...scans}, stats:reads.stats()};
};
const output = {quiet:cycle(), again:cycle()};
output.written = cycle(() => cards.update('repo/a', {status:'ready', scope:'범위'}, {revision:1, note:'사이에 바뀜'}));
// 끝 줄만 다른 값으로 바뀐 손상. 수집은 카드 없이 이어 가고, 카드를 읽는 자리가 오류를 낸다.
const db = new DatabaseSync(storagePath(home));
db.exec("UPDATE heads SET payload=json_set(payload,'$.status','done') WHERE stream='cards/repo/a/events.jsonl'");
db.close();
output.damaged = cycle();
print(JSON.stringify(output));
