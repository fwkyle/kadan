// 우편 한 통(cmdMail)이 원장 전체 읽기(readLedgerState)를 몇 번, 어디서 하는지 센다. 자식 프로세스 전용 도구.
// 사용: node send-ledger-reads-child.mjs <저장소 절대경로> <경우>. 결과는 표준 출력의 JSON 한 줄이다.
// 세기: 읽기 함수 이름이 아니라 모든 읽기가 지나는 readLedgerState 입구에 계수기를 끼운다(직접 readLedger() 호출까지 센다).
// 우편함 명령의 좁은 읽기(src/ledger.mjs readNarrow)는 readLedgerState를 지나지 않으므로 그 입구에도 같은 계수기를 끼운다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {registerHooks} from 'node:module';
import {pathToFileURL} from 'node:url';

const [root, scenario] = process.argv.slice(2);
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'send-reads-'));
process.env.KADAN_HOME = home;
process.env.KADAN_NOTIFY = 'off';
process.env.KADAN_ROLE = 'sender';
const calls = [];
globalThis.kadanCountRead = domain => {
  const frames = new Error().stack.split('\n').slice(3).map(line => line.trim())
    .filter(line => line.includes(root) && !/src\/ledger(-domains)?\.mjs/.test(line));
  calls.push({domain: domain ?? 'full', site: frames[0]?.match(/src\/[^:]+:\d+/)?.[0] ?? '?', via: frames[1]?.match(/src\/[^:]+:\d+/)?.[0] ?? '?'});
};
registerHooks({load(url, context, nextLoad) {
  const result = nextLoad(url, context);
  let source = String(result.source);
  if (url.endsWith('/src/ledger-domains.mjs')) {
    // 인자 모양이 바뀌어도 입구를 찾는다. 못 찾으면 0번으로 세지 않고 멈춘다.
    const entry = /export function readLedgerState\(home,\{domain=null[^)]*\}=\{\}\) \{/;
    if (!entry.test(source)) throw new Error('readLedgerState 입구를 찾지 못함');
    source = source.replace(entry, found => `${found} globalThis.kadanCountRead(domain);`);
  }
  if (url.endsWith('/src/ledger.mjs') && source.includes('readNarrow')) {
    const entry = /function readNarrow\(home, domain, plan\) \{/;
    if (!entry.test(source)) throw new Error('readNarrow 입구를 찾지 못함');
    source = source.replace(entry, found => `${found} globalThis.kadanCountRead(domain ?? 'send');`);
  }
  // 준비 단계와 guardedSend 사이에 일을 끼워 넣는 시험용 자리. 코드 모양이 바뀌어 못 찾으면 조용히 넘기지 않고 멈춘다.
  if (url.endsWith('/src/commands/send.mjs')) {
    if (!source.includes('receipt = guardedSend({')) throw new Error('guardedSend 호출 자리를 찾지 못함');
    source = source.replace('receipt = guardedSend({', 'globalThis.kadanBeforeGuardedSend?.(); receipt = guardedSend({');
    const claim = 'turnClaim = turnPlan && claimTurnReturn(';
    if (!source.includes(claim)) throw new Error('차례 반환 호출 자리를 찾지 못함');
    source = source.replace(claim, `globalThis.kadanBeforeClaim?.(turnPlan); ${claim}`);
  }
  return {...result, source};
}});
const src = rel => import(pathToFileURL(path.join(root, 'src', rel)).href);
const {floor} = await src('floor.mjs');
const {appendLedger, readLedger} = await src('ledger.mjs');
const {cmdMail} = await src('commands/send.mjs');
const {CardStore} = await src('card-store.mjs');
const {WorkStore} = await src('work-store.mjs');
// 카드 요약·업무 목록 전체 읽기 횟수.
const lists = {cards: 0, works: 0};
for (const [Store, method, name] of [[CardStore, 'listSummaries', 'cards'], [WorkStore, 'listLatest', 'works']]) {
  const original = Store.prototype[method];
  Store.prototype[method] = function (...args) { lists[name]++; return original.apply(this, args); };
}
const sends = [];
floor.alive = () => true;
floor.pid = () => '11';
floor.send = (_session, message) => { sends.push(message); return {keyDelivery: 'sent'}; };
const start = (role, extra = {}) => ({kind: 'start', role, session: `kadan-${role}`, panePid: '11', ...extra});
appendLedger(start('receiver'), home);
appendLedger(start('sender'), home);
const flags = {};
let argv = ['receiver', '본문'];
if (scenario === 'store') {
  appendLedger({kind: 'start', role: 'nopid', session: 'kadan-nopid'}, home);
  argv = ['nopid', '본문'];
}
if (scenario === 'peer') {
  for (const role of ['슈퍼A', '슈퍼B']) appendLedger(start(role, {roleProfile: 'super'}), home);
  process.env.KADAN_ROLE = '슈퍼A';
  argv = ['슈퍼B', '본문'];
}
if (scenario === 'storework') {
  // 업무에 연결한 우편을 보관하는 경우: 우편함 저장이 연결을 확인하려고 같은 우편함 조회를 한 번 더 읽지 않는다.
  appendLedger({kind: 'start', role: 'nopid', session: 'kadan-nopid'}, home);
  argv = ['nopid', '본문'];
}
if (scenario === 'work' || scenario === 'storework') {
  new WorkStore(home).create({key: 'r/w1', title: 't', goal: 'g', scope: 's', acceptance: 'a', owner: 'sender', repoPath: home, by: 'sender'});
  flags.work = 'r/w1';
}
if (scenario === 'reply') {
  process.env.KADAN_ROLE = 'receiver';
  cmdMail(['sender', '질문'], {'expect-reply': true});
  flags['reply-to'] = readLedger(home).findLast(e => e.kind === 'send' && e.role === 'sender').mailId;
  process.env.KADAN_ROLE = 'sender';
  sends.length = 0;
}
if (scenario === 'generation') {
  // 준비 단계가 원장을 읽은 뒤 전송 직전에 수신자가 새 PID로 다시 시작된 경우.
  globalThis.kadanBeforeGuardedSend = () => appendLedger(start('receiver', {panePid: '22'}), home);
}
if (scenario.startsWith('turn') || scenario === 'hold') {
  // 보내는 쪽이 차례를 쥔 업무의 결과를 책임 감독(receiver)에게 보낸다: 차례가 돌아가고 업무에 한 줄이 붙는다.
  const store = new WorkStore(home);
  store.create({key: 'r/w1', title: 't', goal: 'g', scope: 's', acceptance: 'a', owner: 'receiver', repoPath: home, by: 'receiver'});
  store.change('r/w1', 'update', {turnOwner: 'sender'}, {revision: 1, by: 'receiver', note: '맡김'});
  flags.work = 'r/w1';
}
if (scenario === 'turn-handover') {
  // 첫 읽기와 차례 반환 사이에 책임 감독이 바뀐 경우: 옛 책임자에게 차례를 넘기면 안 된다.
  appendLedger(start('heir'), home);
  globalThis.kadanBeforeClaim = plan => {
    if (!plan) throw new Error('차례 반환 대상이 아니다');
    appendLedger({kind: 'handover', phase: 'transferred', from: 'receiver', to: 'heir', taskIds: [], handoverId: 'h1'}, home);
  };
}
if (scenario === 'turn-noise') {
  const noise = () => appendLedger({kind: 'watch-cycle', by: 'watch'}, home);
  globalThis.kadanBeforeClaim = noise; globalThis.kadanBeforeGuardedSend = noise;
}
if (scenario === 'hold') {
  // 창 입력 보호로 못 넣은 경우: send-failed가 남고 차례가 되돌아간 뒤 보관한다.
  floor.send = () => { throw Object.assign(new Error('입력 보호'), {code: 'KADAN_HUMAN_ACTIVE', delivery: 'not-sent'}); };
}
if (scenario === 'final') {
  process.env.KADAN_ROLE = 'receiver';
  cmdMail(['sender', '질문'], {'expect-reply': true});
  flags['reply-to'] = readLedger(home).findLast(e => e.kind === 'send' && e.role === 'sender').mailId;
  flags['reply-final'] = true;
  process.env.KADAN_ROLE = 'sender';
  sends.length = 0;
}
const logs = [];
const log = console.log, error = console.error;
console.log = console.error = (...args) => logs.push(args.join(' '));
calls.length = 0; lists.cards = lists.works = 0;
let outcome = 'ok';
try { cmdMail(argv, flags); } catch (e) { outcome = `error: ${e.message}`; }
console.log = log; console.error = error;
// 아래의 확인용 읽기가 횟수에 섞이지 않게 먼저 떠 둔다.
const counted = {calls: [...calls], lists: {...lists}};
const work = flags.work ? new WorkStore(home).get(flags.work) : null;
console.log(JSON.stringify({scenario, outcome, ...counted, floorSends: sends.length, logs,
  turnOwner: work?.turnOwner ?? null, last: readLedger(home).findLast(e => e.kind === 'send')}));
