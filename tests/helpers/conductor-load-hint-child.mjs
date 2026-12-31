// 가짜 바닥·가짜 업무로 우편 한 통(cmdMail·cmdSend·cmdDispatch)을 실제 전송 경로로 보낸다. 자식 프로세스 전용 도구.
// 사용: node conductor-load-hint-child.mjs <저장소 절대경로> <경우 JSON>. stdout·stderr·종료 코드는 명령이 낸 그대로다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const [root, raw] = process.argv.slice(2);
const scenario = JSON.parse(raw);
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'load-hint-'));
process.env.KADAN_HOME = home;
process.env.KADAN_NOTIFY = 'off';
const src = rel => import(pathToFileURL(path.join(root, 'src', rel)).href);
const {floor} = await src('floor.mjs');
const {appendLedger} = await src('ledger.mjs');
const {createDatabase, writeStorageMarker, appendStream} = await src('storage.mjs');
const {WorkStore} = await src('work-store.mjs');
const send = await src('commands/send.mjs');
createDatabase(home); writeStorageMarker(home, 'sqlite');

floor.alive = () => true;
floor.pid = () => '11';
floor.send = () => {
  if (scenario.floorThrows) { const error = new Error('가짜 전송 실패'); error.delivery = scenario.floorThrows; throw error; }
  return {keyDelivery: 'sent'};
};
// 역할: [이름, 프로필 또는 null, PID 기록 여부(false면 보관 경로)]
for (const [role, profile, withPid = true] of scenario.roles) {
  appendLedger({kind: 'start', role, session: `kadan-${role}`, ...(withPid ? {panePid: '11'} : {}),
    ...(profile ? {roleProfile: profile} : {})}, home);
}
const store = new WorkStore(home);
for (const [key, owner, status = 'open'] of scenario.works ?? []) {
  const work = store.create({key, title: `제목 ${key}`, goal: 'g', scope: 's', acceptance: 'a', owner, repoPath: home, by: owner});
  if (status === 'hold') store.change(key, 'update', {status: 'hold'}, {revision: work.revision, by: owner, note: '보류'});
}
for (const entry of scenario.ledger ?? []) appendLedger(entry, home);
// 인계: [넘긴 역할, 받은 역할]. 시각은 업무를 다 만든 뒤 여기서 정한다(업무 생성보다 앞서면 인계가 적용되지 않는다).
for (const [from, to] of scenario.handovers ?? []) {
  appendLedger({kind: 'handover', phase: 'transferred', from, to, t: new Date().toISOString()}, home);
}
// 과거 우편: [받는 역할, 보낸 역할, 몇 시간 전, 덧붙일 필드]
for (const [role, by, hoursAgo, extra = {}] of scenario.mails ?? []) {
  appendLedger({kind: 'send', role, session: `kadan-${role}`, by, mailId: `old-${Math.random()}`,
    t: new Date(Date.now() - hoursAgo * 3600_000).toISOString(), ...extra}, home);
}
if (scenario.limitsFile !== undefined) fs.writeFileSync(path.join(home, 'resource-limits.json'), scenario.limitsFile);
// 업무 이력 손상: 순서가 맞지 않는 줄을 넣어 업무 목록 조회가 던지게 한다.
if (scenario.corruptWork) appendStream(home, 'works/r/bad/events.jsonl', {key: 'r/bad', revision: 7, executions: [], mailRefs: []});

process.env.KADAN_ROLE = scenario.sender ?? '';
if (scenario.deliveryExit) process.env.KADAN_MAIL_DELIVERY_EXIT = '1';
// 앞서 실제로 진행해 둘 인계: [넘긴 감독, 받은 감독]. 편지는 Handover가 만들고 commands/handover.mjs와 같은 전송으로 나간다.
// 시작 안내: commands/start.mjs가 쓰는 briefStartedRole로 보낸다.
if (scenario.realHandover || scenario.brief) {
  const {guardedSend} = await src('cli-guarded-send.mjs');
  const deliver = (role, message, extra) => guardedSend({floor, session: `kadan-${role}`, role, message, recordedPid: '11', ...extra});
  const log = console.log;
  console.log = () => {};
  try {
    if (scenario.brief) {
      floor.read = () => 'ready';
      const {briefStartedRole} = await src('start-brief.mjs');
      const outcome = briefStartedRole({role: scenario.brief, session: `kadan-${scenario.brief}`, roleProfile: 'conductor',
        reusing: false, cmd: 'codex --model fixture', noPrompt: false, floor, tries: 3, intervalMs: 1,
        send: ({role, message, roleProfile}) => deliver(role, message, {roleProfile})});
      if (outcome !== 'sent') throw new Error(`시작 안내 실패: ${outcome}`);
    }
    if (scenario.realHandover) {
      const {Handover} = await src('handover.mjs');
      const {readLedger} = await src('ledger.mjs');
      const [from, to] = scenario.realHandover, table = path.join(home, 'h.json'), context = path.join(home, 'ctx.md');
      fs.writeFileSync(table, JSON.stringify({[scenario.sender]: '@user', [from]: scenario.sender}));
      fs.writeFileSync(context, 'ctx');
      const up = new Set([from]);
      const op = new Handover({home, floor: {name: 'tmux', alive: s => up.has(s.replace(/^kadan-/, '')), pid: () => '11'},
        readEntries: () => readLedger(home), record: e => appendLedger({...e, by: scenario.sender}, home),
        start: role => { up.add(role); appendLedger({kind: 'start', role, session: `kadan-${role}`, panePid: '11', roleProfile: 'conductor'}, home); },
        send: (role, message) => deliver(role, message)});
      op.begin(from, {to, cmd: 'codex --model fixture', cwd: home, hierarchy: table, context, atBoundary: true});
    }
  } finally { console.log = log; }
}
// 앞서 실제 전송 경로로 보내 둘 우편: [argv, flags]. 그 출력은 버리고 마지막 우편의 출력만 남긴다.
if (scenario.before?.length) {
  const log = console.log, error = console.error;
  console.log = console.error = () => {};
  try { for (const [argv, flags = {}] of scenario.before) send.cmdMail(argv, flags); }
  finally { console.log = log; console.error = error; }
}
send[scenario.command ?? 'cmdMail'](scenario.argv, scenario.flags ?? {});
