// 자식 프로세스 전용: 시험 표시 없이 한 장면을 돌리고, 기본 홈(<가짜 HOME>/.kadan)에 닿은 파일 접근을 모두 적어 부모에게 준다.
// 사용: node home-passing-child.mjs <장면> <home 인자 | -(인자 생략)>. 바닥은 모두 가짜다 — floor 장면만
// PATH의 가짜 tmux(인자만 적는 껍데기)를 부르고, 실제 tmux 서버에는 닿지 않는다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 진짜 사용자 폴더면 고치기 전 코드가 운영 홈에 실제로 쓴다. 어떤 모듈도 부르기 전에 멈춘다.
if (os.homedir() === os.userInfo().homedir) { console.error('가짜 HOME이 필요하다'); process.exit(99); }
const [scene, given] = process.argv.slice(2);
const home = given === '-' ? undefined : given;
if (home === undefined && !process.env.KADAN_HOME) { console.error('home을 생략하면 KADAN_HOME이 필요하다');
  process.exit(98); }
const at = home ?? process.env.KADAN_HOME;
const withHome = home === undefined ? {} : {home};

// 읽기·쓰기 모두 센다. 이 파일이 가장 먼저 감싸고, 제품 모듈은 아래에서 뒤에 부른다.
const live = path.join(os.homedir(), '.kadan'), touched = [], counts = {};
for (const name of ['openSync', 'readFileSync', 'existsSync', 'statSync', 'lstatSync', 'readdirSync',
  'mkdirSync', 'writeFileSync',
  'appendFileSync', 'renameSync']) {
  const original = fs[name];
  fs[name] = (file, ...rest) => {
    const text = String(file);
    if (text === live || text.startsWith(live + path.sep)) touched.push(`${name} ${path.relative(live, text) || '.'}`);
    if (text.startsWith(at + path.sep)) {
      const key = path.relative(at, text).replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/gu, '<uuid>');
      counts[key] = (counts[key] ?? 0) + 1;
    }
    return original(file, ...rest);
  };
}

const {runWatch} = await import('../../src/watch-runner.mjs');
const {appendLedger, readLedger} = await import('../../src/ledger.mjs');
const {MAIL_RULE} = await import('../../src/mail-rule.mjs');
const choiceScreens = await import('../fixtures/choice-dialog-screens.mjs');
const stopScreens = await import('../fixtures/auto-continue-screens.mjs');

const epoch = Date.parse('2026-12-24T00:00:00Z');
const stamp = minute => new Date(epoch + minute * 60_000).toISOString();
const IDLE = '⏺ 결과를 기다립니다.\n\n────────\n❯ \n────────\n  ⏵⏵ bypass permissions on';
const LIMIT = JSON.parse(fs.readFileSync(new URL('../fixtures/claude-limit-screens.json', import.meta.url),
  'utf8'))['pos-plain'];
const WORKER = 'qa-worker', BOSS = 'qa-boss', TOP = 'qa-top';
const parents = new Map([[WORKER, BOSS], [BOSS, TOP], [TOP, '@user']]);
const PROFILES = {[WORKER]: 'worker', [BOSS]: 'conductor', [TOP]: 'super'};
const starts = [WORKER, BOSS, TOP].map((role, i) => ({kind: 'start', role, session: `kadan-${role}`,
  panePid: i + 1, harness: 'claude', model: 'claude-opus-5-5',
  cmd: 'claude --model claude-opus-5-5 --effort high', roleProfile: PROFILES[role], t: stamp(0)}));
const card = {id: 'task', key: 'qa/task', role: WORKER, board: 'qa', status: 'assigned', workType: 'execution',
  activity: 'running', activityRole: WORKER, activityAt: stamp(0), at: stamp(0)};
const dispatch = {kind: 'send', role: WORKER, session: `kadan-${WORKER}`, taskId: 'task',
  executionKey: 'qa/task', by: BOSS, t: stamp(0)};

// 감시 순회를 until분까지 돌린다. screens: 역할 → (분) → 화면. 전송은 모두 가짜로 받아 모은다.
async function watch({screens = {}, until = 2, cards = [card], extra = [], ...options} = {}) {
  let minute = 0;
  const entries = [...starts, dispatch, ...extra], records = [], sent = [], calls = [];
  const controller = new AbortController();
  await runWatch({...withHome, signal: controller.signal, intervalMs: 60_000, stallN: 2, stallAfterMs: 300_000,
    parents, routes: new Map(), superRole: TOP, now: () => epoch + minute * 60_000,
    floor: {name: 'fake', alive: () => true, list: () => starts.map(s => ({session: s.session, pid: s.panePid})),
      read: session => (screens[session.slice('kadan-'.length)] ?? (() => IDLE))(minute)},
    readEntries: () => [...entries], readCards: () => cards, readWorks: () => [],
    sendAlert: (role, message) => sent.push(message), sendNudge: () => {},
    record: e => { records.push(e); entries.push({...e, t: stamp(minute)}); },
    spawn: () => ({status: 0, stdout: ''}), print: () => {},
    sleep: async () => { if (++minute >= until) controller.abort(); }, ...options, calls});
  return {sent, records, alerts: records.filter(e => e.kind === 'alert' && !e.resolved)
    .map(e => [e.alertKind, e.role ?? null, e.id])};
}

const readable = {
  // 계정 창 자동 선택이 키를 보낸 뒤 남기는 화면 표본 파일.
  async choice() {
    const screen = choiceScreens.accountDialog();
    const r = await watch({screens: {[WORKER]: () => screen}, accountCopy: {sleep: async () => {},
      read: () => screen,
      paneLive: () => true, key: (role, name, pid, verify) => verify()}});
    return {copies: r.records.filter(e => e.kind === 'account-copy' && e.result).map(e => ({keys: e.keys.length,
      screenLog: e.screenLog ?? null}))};
  },
  // 자동 계속 멈춤 재개의 끄기 파일.
  async resume() {
    const sends = [];
    await watch({screens: {[WORKER]: () => stopScreens.WORKER_STOP},
      autoContinueResume: {hold: () => null, send: role => { sends.push(role); }}});
    return {sends};
  },
  // 작업자·감독 한도 경보의 교대 명령 한 줄(설정 파일).
  async limit() {
    const r = await watch({screens: {[WORKER]: minute => (minute ? LIMIT : IDLE),
      [BOSS]: minute => (minute ? LIMIT : IDLE)}, until: 4});
    return {limits: r.sent.filter(m => /한도/u.test(m) && !/해소/u.test(m))};
  },
  // 프로세스 경보 기준(설정 파일). 그 아래 node 13GB는 기본 기준(12GB)을 넘고, 홈 설정이 기준을 올리면 넘지 않는다.
  async process() {
    const ps = ['  100     1   2048  05:00:00 /usr/bin/tmux', '  200   100   4096  05:00:00 /bin/zsh',
      `  300   200 ${13 * 1024 * 1024} 01:00 /usr/bin/node`].join('\n');
    const r = await watch({processEveryMs: 0,
      spawn: command => ({status: 0, stdout: command === 'tmux' ? '100 s 200\n' : command === 'ps' ? ps : ''})});
    return {alerts: r.alerts.filter(([kind]) => kind === '프로세스').length};
  },
  // Stop 훅 신뢰 경보(훅 설정 파일이 있는 홈에서만).
  async hook() {
    const r = await watch();
    return {alerts: r.alerts.filter(([kind]) => kind === '훅신뢰').length};
  },
  // 훅 완료 증거(spool): 완료후보 판정과 시작보고누락 판정.
  async spool() {
    const done = await watch({completionGraceMs: 0, until: 3});
    const silent = await watch({until: 8, startReportGraceMs: 60_000, completionGraceMs: 60 * 60_000,
      stallAfterMs: 60_000,
      cards: [{...card, activity: null, activityAt: null, activityRole: null}]});
    return {done: done.alerts.filter(([kind]) => kind === '완료후보'),
      report: silent.alerts.filter(([kind]) => kind === '시작보고누락').length};
  },
  // 429 재개·입력 큐 재개가 보내기 직전에 역할을 다시 읽는 두 자리.
  async recheck() {
    const failure = '■ exceeded retry limit, last status: 429 Too Many Requests\n\n›\n kimi/k3[1m] max';
    const banner = '이전 출력\n\n  Press Enter to send queued messages now\n\n› \n';
    const resumed = [], enters = [];
    await watch({screens: {[WORKER]: minute => (minute ? failure : 'Working... 출력')}, until: 6,
      resume429: role => { resumed.push(role); }});
    await watch({screens: {[WORKER]: () => banner}, until: 4,
      sendQueueEnter: role => { enters.push(role); return {}; }});
    return {resumed: resumed.length > 0, enters: enters.length > 0};
  },
  // 미확인 우편 재알림·상위 알림의 첫 줄 글감(본문 파일).
  async mail() {
    const reminders = [], escalated = [];
    const letter = {kind: 'send', transport: 'mailbox', mailRule: MAIL_RULE, mailId: 'm-1', role: WORKER, by: BOSS,
      digest: 'feedfeed', bytes: 10, t: stamp(0)};
    await watch({until: 90, extra: [letter], mailUnreadGraceMs: 60_000,
      sendMailReminder: (role, message) => { (role === WORKER ? reminders : escalated).push(message); }});
    return {reminders, escalated};
  },
  // 감시기 전송 묶음과 직접 전송이 부르는 guardedSend의 원장·본문·지침 설정.
  async send() {
    const {createWatchSenders, sendWatchMessage} = await import('../../src/commands/watch.mjs');
    const {notifySession} = await import('../../src/commands/handover.mjs');
    const {guardedSend} = await import('../../src/cli-guarded-send.mjs');
    appendLedger(starts[0], at);
    const screens = [];
    const floor = {name: 'fake', alive: () => true, pid: () => 1, read: () => IDLE,
      send: (session, text) => { screens.push(text); return {keyDelivery: 'sent'}; }};
    const session = `kadan-${WORKER}`;
    const senders = createWatchSenders(() => readLedger(at), {...withHome, selectedFloor: floor});
    senders.sendAlert(WORKER, '묶음 전송');
    senders.sendNudge(WORKER, '놀고 있음 전송');
    senders.sendMailReminder(WORKER, '재알림 전송', 1);
    sendWatchMessage(WORKER, '직접 전송', {...withHome, selectedFloor: floor});
    guardedSend({...withHome, floor, session, role: WORKER, message: '지침 붙는 전송', roleProfile: 'worker',
      recordedPid: 1});
    // 인계 통지는 실제 바닥을 쓰므로 받은 인자만 본다.
    const passed = [];
    notifySession({role: WORKER, pid: 1}, '인계 통지', {...withHome, env: process.env,
      send: args => { passed.push(args.home); }});
    const rows = readLedger(at).filter(e => e.kind === 'send');
    const bodies = rows.filter(e => fs.existsSync(path.join(at, 'mail', `${e.digest}.txt`)));
    return {rows: rows.length, bodies: bodies.length,
      instructions: rows.at(-1)?.roleInstructions?.status, sent: screens.length, notified: passed};
  },
  // 계획·완료 확정·대기의 기록과 카드 조회.
  async wait() {
    const {planCards, confirmDone, runWaitLoop} = await import('../../src/cli-wait-done.mjs');
    appendLedger(starts[0], at);
    planCards({...withHome, board: 'qa', taskIds: ['task-1']});
    confirmDone({...withHome, entries: readLedger(at), role: WORKER, taskId: 'task-1', result: 'ok'});
    let now = 0, reads = 0;
    const floor = {name: 'fake', waitForChange: () => { now += 1000; },
      read: () => (reads++ ? 'KADAN:DONE task-2 ok\n' : '시작\n')};
    const base = {floor, session: `kadan-${WORKER}`, role: WORKER, intervalMs: 1, timeoutMs: 5000,
      quietMs: 60_000, now: () => now,
      ...(home === undefined ? {} : {snapshotHome: at})};
    const done = runWaitLoop(base);
    const quiet = runWaitLoop({...base, quietMs: 1000, snapshotAt: () => new Date(epoch),
      floor: {...floor, read: () => '그대로\n'}});
    return {rows: readLedger(at).map(e => e.kind), done: done.reason, quiet: quiet.reason,
      snapshots: fs.existsSync(path.join(at, 'out')) ? fs.readdirSync(path.join(at, 'out')).length : 0};
  },
  // env의 홈이 프로세스와 다를 때 기록이 가는 홈: 명시 home > env의 홈. 빈 home(null·'')은 생략과 같다.
  async priority() {
    const {planCards, confirmDone} = await import('../../src/cli-wait-done.mjs');
    const {guardedSend} = await import('../../src/cli-guarded-send.mjs');
    const floor = {name: 'fake', alive: () => true, pid: () => 1, read: () => IDLE,
      send: () => ({keyDelivery: 'sent'})};
    const kinds = {};
    for (const [name, extra] of Object.entries({explicit: {home: at}, omitted: {}, nullish: {home: null},
      empty: {home: ''}})) {
      const other = path.join(os.homedir(), `env-home-${name}`), target = extra.home ? at : other;
      const env = {...process.env, KADAN_HOME: other};
      appendLedger(starts[0], target);
      planCards({...extra, env, board: 'qa', taskIds: ['task-1']});
      confirmDone({...extra, env, entries: readLedger(target), role: WORKER, taskId: 'task-1', result: 'ok'});
      guardedSend({...extra, env, floor, session: `kadan-${WORKER}`, role: WORKER, message: '전송',
        roleProfile: 'worker', recordedPid: 1});
      const mails = fs.readdirSync(path.join(target, 'mail')).filter(file => file.endsWith('.txt')).length;
      kinds[name] = [...readLedger(target).map(e => e.kind), mails];
      if (extra.home) kinds.otherUntouched = !fs.existsSync(other);
    }
    return kinds;
  },
  // 실제 바닥의 create가 tmux에 넘기는 인자. home을 넘긴 것, 생략한 것, 원장 홈을 그대로 넘긴 것(운영 꼴).
  async floor() {
    const {tmuxFloor} = await import('../../src/floor-tmux.mjs');
    const {ledgerHome} = await import('../../src/ledger.mjs');
    const log = path.join(os.homedir(), 'tmux-argv.log');
    const opened = extra => {
      fs.writeFileSync(log, '');
      const made = tmuxFloor.create({session: 'kadan-qa-floor', role: 'qa-floor', cwd: os.tmpdir(),
        cmd: 'sleep 1', ...extra});
      return {pid: made.panePid, argv: fs.readFileSync(log, 'utf8').trim().split('\n')};
    };
    const mine = opened({home: at}), before = touched.length;
    // 시험 표시가 있으면 원장 홈을 풀 수 없다(assertTestHome). 그때는 home을 넘긴 것만 본다.
    if (process.env.KADAN_TEST_RUN) return {mine, before};
    return {mine, before, omitted: opened({}), same: opened({home: ledgerHome()})};
  },
  // 대시보드 역할 창구가 비동기로 부르는 tmux 인자. 서로 다른 홈의 판독기 둘을 겹쳐 불러도 결과를 나눠 쓰지 않는다.
  async wall() {
    const {createDashboardReaders, collectProcessesAsync} = await import('../../src/commands/tree-wall.mjs');
    const log = path.join(os.homedir(), 'tmux-argv.log'), other = path.join(os.homedir(), 'other-home');
    fs.mkdirSync(other, {recursive: true});
    fs.writeFileSync(path.join(other, 'tmux.conf'), '');
    const argvOf = async call => { fs.writeFileSync(log, ''); await call();
      return fs.readFileSync(log, 'utf8').trim().split('\n').sort(); };
    const mine = createDashboardReaders(at, {sessionWaitMs: 10_000}), theirs = createDashboardReaders(other, {sessionWaitMs: 10_000});
    const out = {mine: await argvOf(() => mine.loadRoles()), before: [...new Set(touched)],
      both: await argvOf(() => Promise.all([createDashboardReaders(at, {sessionWaitMs: 10_000}).loadRoles(), theirs.loadRoles()])), other};
    if (home === undefined) out.omitted = await argvOf(() => collectProcessesAsync());
    return out;
  },
  // 설정값으로 만드는 실행 명령이 붙이는 Stop 훅 설정 경로. home을 아는 호출부를 모두 부른다.
  async launch() {
    const runners = await import('../../src/runner-settings.mjs');
    const {runnersCommand} = await import('../../src/runners-command.mjs');
    const {runnersData} = await import('../../src/dashboard/settings.mjs');
    const {renderRunnerSettings} = await import('../../src/runner-settings-wall.mjs');
    const {pickCompareLaunch} = await import('../../src/runner-compare.mjs');
    const {inspectDispatchRunnerGuard} = await import('../../src/dispatch-runner-guard.mjs');
    const s = runners.readSettings(at), item = s.presets.main.roles.worker;
    const direct = {worker: runners.launchFor(s, 'worker', undefined, withHome).cmd,
      hard: runners.launchForHard(s, undefined, withHome).cmd, fallback: runners.launchForFallback(s, 'worker', 1, undefined, withHome).cmd,
      fill: runners.fillLaunchCommand(s, item, withHome), extra: runners.extraReviewerCommands(s, withHome)[0].cmd,
      list: runners.fallbackCommands(s, withHome).worker[0]};
    const solo = runners.fillLaunchCommand(s, item, {...withHome, roleProfile: 'solo'});
    const guard = (cmd, profile, launch = {}) => inspectDispatchRunnerGuard({home: at, role: WORKER, session: `kadan-${WORKER}`, profile,
      phaseProfile: profile, identity: {harness: 'claude', model: /--model (\S+)/.exec(cmd)[1], launch: {cmd, ...launch}}});
    const verdicts = [guard(direct.worker, 'worker'), guard(direct.hard, 'worker', {difficulty: 'hard'}), guard(direct.fallback, 'worker')];
    // 화면과 명령 글: 넘긴 홈의 경로만 나와야 한다.
    const shown = {show: runnersCommand(['show'], {}, {home: at, by: '사람', kadanRole: null}),
      data: runnersData({home: at}, new URL('http://127.0.0.1/'), {}), html: renderRunnerSettings({home: at}), pick: pickCompareLaunch(at, WORKER)};
    const paths = Object.fromEntries(Object.entries({direct, ...shown}).map(([name, value]) =>
      [name, [...new Set([...JSON.stringify(value).matchAll(/--settings (?:'|&#39;)?([^\s"'\\<&]+)/gu)].map(m => m[1]))]]));
    return {direct, solo, paths, verdicts: verdicts.map(v => v.code ?? v.result)};
  },
  // 계정 창 자동 선택의 화면 읽기·생존 확인·키 세 개가 tmux에 넘기는 인자. 실제 바닥 함수와 가짜 tmux를 쓴다.
  async account() {
    const {createWatchSenders} = await import('../../src/commands/watch.mjs');
    const {tmuxFloor} = await import('../../src/floor-tmux.mjs');
    const {ledgerHome} = await import('../../src/ledger.mjs');
    const log = path.join(os.homedir(), 'tmux-argv.log');
    const calls = extra => {
      fs.writeFileSync(log, '');
      const {accountCopy} = createWatchSenders(() => [], {...extra, selectedFloor: tmuxFloor}), seen = [];
      // 키 직전 확인이 불린 자리를 같은 기록에 남겨 순서까지 견준다.
      const verify = () => fs.appendFileSync(log, 'beforeKey\n');
      seen.push(accountCopy.read(WORKER), accountCopy.paneLive(WORKER, '4242'), accountCopy.paneLive(WORKER, '7'));
      for (const key of ['Up', 'Down', 'Enter']) seen.push(accountCopy.key(WORKER, key, '4242', verify).keyDelivery);
      for (const args of [['Escape', '4242', verify], ['Enter', '7', verify], ['Enter', '4242', undefined]])
        try { accountCopy.key(WORKER, ...args); seen.push('보냄'); } catch (error) { seen.push(error.message); }
      return {seen, argv: fs.readFileSync(log, 'utf8').trim().split('\n')};
    };
    const mine = calls({home: at}), before = [...new Set(touched)];
    return {mine, before, omitted: calls({}), same: calls({home: ledgerHome()})};
  },
  // 관계표 자동·수동 등록과 상위 바꾸기.
  async hierarchy() {
    const {registerStartedRole, reparentStartedRole} = await import('../../src/hierarchy-register.mjs');
    const {hierarchyCommand} = await import('../../src/hierarchy-prune.mjs');
    const table = path.join(at, 'table.json');
    fs.writeFileSync(table, JSON.stringify({[BOSS]: '@user', [TOP]: '@user'}));
    appendLedger({kind: 'hierarchy-loaded', path: table, by: 'watch'}, at);
    const results = [registerStartedRole({...withHome, role: 'qa-new', creator: BOSS, cmd: 'claude'}).registered,
      hierarchyCommand(['add', 'qa-hand', BOSS], {}, {home: at, floor: null}).registered,
      reparentStartedRole({...withHome, role: 'qa-new', parent: TOP}).changed];
    return {results, table: JSON.parse(fs.readFileSync(table, 'utf8'))};
  },
  // 아무 홈도 받지 않았을 때 두 모듈이 푸는 기본 홈. 값만 풀고 파일은 건드리지 않는다.
  async defaults() {
    const {ledgerHome} = await import('../../src/ledger.mjs');
    const {spoolHome} = await import('../../src/stop-hook-spool.mjs');
    return {ledger: ledgerHome(), spool: spoolHome()};
  },
  // Stop 훅 본체는 환경 값만 안다: 역할 세션이 물려받은 KADAN_HOME에 쓴다.
  async stophook() {
    const {handleStopHook} = await import('../../src/stop-hook.mjs');
    const wrote = handleStopHook(JSON.stringify({hook_event_name: 'Stop',
      last_assistant_message: 'KADAN:DONE task ok'}),
      {KADAN_ROLE: WORKER, KADAN_HOME: at});
    return {wrote, lines: fs.readFileSync(path.join(at, 'stop-hook-spool.jsonl'),
      'utf8').trim().split('\n').length};
  },
};

const result = await readable[scene]();
console.log(JSON.stringify({result, touched: [...new Set(touched)], counts}));
