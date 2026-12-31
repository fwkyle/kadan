#!/usr/bin/env node
import { findDoneMarkers, diffDoneMarkers } from "./done-marker.mjs";
import { taskIdentity } from "./task-identity.mjs";
import { watchReportCommand } from "./watch-report.mjs";
import { storageCommand } from "./storage-migration.mjs";
import { assertWritable } from "./storage.mjs";
import { Mailbox, inboxCommand } from "./mailbox.mjs";
import { decisionCommand } from "./decisions.mjs";
import { autopilotCommand, autopilotOriginalText } from "./commands/autopilot.mjs";
import { autopilotGuard } from "./autopilot-guard.mjs";
import { seniorCommand, seniorEffortLabel, seniorEvictedLine, seniorKeptLine } from "./senior.mjs";
import { runnersCommand } from "./runners-command.mjs";
import { CardStore } from "./card-store.mjs";
import { cardCommand } from "./card-command.mjs";
import { hierarchyCommand } from "./hierarchy-prune.mjs";
import { workCommand } from "./work-command.mjs";
import { closeWorkRoles } from "./work-role-cleanup.mjs";
import { slotCommand } from "./review-slots.mjs";
import { mergeCheck, formatMergeCheck } from "./merge-check.mjs";
import { mergeGateCommand } from "./merge-gate.mjs";
import { reviewDismissCommand } from "./review-dismiss-command.mjs";
import { limitCommand } from "./heavy-limit.mjs";
import { memoryCommand } from "./commands/memory.mjs";
import { cmdStopped } from "./commands/stopped.mjs";
import fs from "node:fs";
import { floor } from "./floor.mjs";
import {
  appendLedger,
  ledgerBy,
  ledgerHome,
  ledgerPath,
  readLedger,
  resolveLedgerBy,
} from "./ledger.mjs";
import {
  SOCKET,
  buildOrcaCreateArgv,
  buildRottieCreateArgv,
  buildTmuxCreateArgv,
  capturePane,
  ensureTmuxConf,
  openWindow,
  parseRottieCreateResult,
  tmux,
  currentSocket,
  tmuxConfPath,
  tmuxConfText,
  hasSession,
} from "./floor-tmux.mjs";
import { createWallServer, renderWallHtml } from "./wall.mjs";
import {
  buildJudgeInput,
  parseJudgeVerdict,
  applyJudgeVerdict,
  judgeDue,
  assessRoles,
  assessResources,
  routeAlert,
  dedupAlerts,
  disconnectKind,
} from "./watch.mjs";
import { deliverResolution, formatAlertBody, runWatch } from "./watch-runner.mjs";
import { executeJudge } from "./watch-judge.mjs";
import { collectResources } from "./watch-resource.mjs";
import { assessSupervisorIdle, buildIdleNudge } from "./watch-supervisor.mjs";
import {
  sessionName,
  stripAnsi,
  recordedPid,
  normalizeFloorRead,
  parseFlags,
  rejectEqualsFlags,
} from "./cli-basics.mjs";
import { guardedSend } from "./cli-guarded-send.mjs";
import { cmdStart, START_USAGE } from "./commands/start.mjs";
import { cmdSuper, SUPER_USAGE } from "./commands/super.mjs";
import { cmdConductor, CONDUCTOR_USAGE } from "./commands/conductor.mjs";
import { cmdSolo, SOLO_USAGE, SOLO_MAIL_USAGE } from "./commands/solo.mjs";
import { BRIEF_RECORD_RETRIES } from "./start-brief.mjs";
import { cmdSend, cmdMail, cmdDispatch, SEND_USAGE } from "./commands/send.mjs";
import { cmdPlan, PLAN_USAGE } from "./commands/plan.mjs";
import { cmdDone, DONE_USAGE } from "./commands/done.mjs";
import { cmdWait, WAIT_USAGE } from "./commands/wait.mjs";
import { createWatchSenders, cmdWatch } from "./commands/watch.mjs";
import { createReadAhead } from "./read-ahead.mjs";
import { cmdStop, STOP_USAGE } from "./commands/stop.mjs";
import { stopRole } from "./role-stop.mjs";
import { cmdRestore, RESTORE_USAGE } from "./commands/restore.mjs";
import { cmdRestart, RESTART_USAGE, RESTART_BOOLEANS } from "./commands/restart.mjs";
import { cmdReopen, WAKE_USAGE } from "./commands/reopen.mjs";
import { cmdSleep, SLEEP_USAGE } from "./commands/sleep.mjs";
import { cmdIdleRoles } from "./commands/idle-roles.mjs";
import { cmdAgy, AGY_USAGE } from "./commands/agy-accounts.mjs";
import { cmdClaude } from "./commands/claude.mjs";
import { cmdWindow, WINDOW_USAGE } from "./commands/window.mjs";
import { cmdTrash, TRASH_USAGE } from "./commands/trash.mjs";
import { cmdNotify } from "./commands/notify.mjs";
import { cmdStopHook } from "./commands/stop-hook.mjs";
import { cmdSecrets } from "./commands/secrets.mjs";
import { cmdDiscord } from "./commands/discord.mjs";
import { adoptMachineWindow } from "./window-setting.mjs";
import { recoveryCommand } from "./recovery.mjs";
import { formatFullHelp, formatShortHelp } from "./command-help.mjs";
import { cmdStatus } from "./commands/status.mjs";
import { cmdTree, cmdWall } from "./commands/tree-wall.mjs";
import { cmdBoard } from "./commands/board.mjs";
import { cmdInit, cmdUp, cmdTake, cmdAutostart } from "./commands/quickstart.mjs";
import { cmdDoctor } from "./commands/doctor.mjs";
import { cmdRead, cmdLog, cmdAttach, ATTACH_USAGE } from "./commands/inspect.mjs";
import { cmdHandover } from "./commands/handover.mjs";
import { createRefreshCommand } from "./refresh-plan.mjs";

export {findDoneMarkers,diffDoneMarkers} from './done-marker.mjs';
// kadan 코어 — 원장 + DONE 마커 감시. 바닥 호출은 floor 객체만 통한다.


export {
  recentSends,
  sessionName,
  stripAnsi,
  tailLines,
  digest,
  parseFlags,
} from "./cli-basics.mjs";
export { dutyHead, modelFamily, startDisplay, familyConflictAlerts } from "./cli-family.mjs";
export { cardRound, renderRound, buildTree, renderTree } from "./cli-tree.mjs";
export {
  guardedSend,
  extractCardPath,
  collectCardFiles,
  mailPreview,
} from "./cli-guarded-send.mjs";
export {
  waitSnapshotPath,
  formatWaitSnapshot,
  parsePlanCard,
  planCards,
  confirmDone,
  screenDoneResult,
  runWaitLoop,
  waitScreenDone,
} from "./cli-wait-done.mjs";
export {
  resolveWindowChoice,
  listRunningRottieBins,
  inspectHiddenStartPolicy,
  inspectRottieStartPreflight,
  describeStartCmd,
  buildStartLedgerEntry,
  pendingCardsFor,
  buildStopLedgerEntry,
  openStartedWindow,
  closeStartedWindow,
} from "./cli-start-support.mjs";
export { doneHintFor } from "./commands/send.mjs";
export {
  WATCH_ALERT_FOOTER,
  WATCH_MAIL_HUMAN_IDLE_MS,
  sendWatchMailReminder,
  sendWatchNudge,
  watchMailHold,
} from "./commands/watch.mjs";
export { renderLogEntry } from "./commands/inspect.mjs";
export { createHandoverRunner } from "./commands/handover.mjs";

export {
  appendLedger,
  ledgerBy,
  ledgerHome,
  ledgerPath,
  readLedger,
  resolveLedgerBy,
  SOCKET,
  buildOrcaCreateArgv,
  buildRottieCreateArgv,
  buildTmuxCreateArgv,
  capturePane,
  ensureTmuxConf,
  openWindow,
  parseRottieCreateResult,
  tmux,
  tmuxConfPath,
  tmuxConfText,
  hasSession,
  createWallServer,
  renderWallHtml,
  buildJudgeInput,
  parseJudgeVerdict,
  applyJudgeVerdict,
  judgeDue,
  assessSupervisorIdle,
  buildIdleNudge,
  assessRoles,
  assessResources,
  routeAlert,
  dedupAlerts,
  disconnectKind,
  collectResources,
  runWatch,
  formatAlertBody,
  deliverResolution,
  executeJudge,
};


// 사람이 읽는 한 줄은 stderr에만 낸다. stdout은 JSON 그대로라 읽는 쪽이 깨지지 않는다.
function printWorkResult(args,result){
  if(args[0]==='create'&&Number.isInteger(result?.ownerOpenWorks))
    console.error(`책임 감독 ${result.owner}의 열린 업무 ${result.ownerOpenWorks}건 (이 업무 포함)`);
  if(args[0]==='create'&&result?.presetAuto)
    console.error(`기본 프리셋 ${result.preset}을(를) 이 업무에 고정했다 — 기본 프리셋을 바꿔도 이 업무는 ${result.preset} 기준이다(바꾸려면 kadan work update ${result.key} --revision ${result.revision} --preset <이름> --note <이유>)`);
  console.log(JSON.stringify(result,null,2));
}

export const COMMANDS = {
  help:(args,flags)=>console.log(flags.all?formatFullHelp():formatShortHelp()),
  hierarchy:(args,flags)=>console.log(JSON.stringify(hierarchyCommand(args,flags,{home:ledgerHome(),floor}),null,2)),
  work:async(args,flags)=>printWorkResult(args,await workCommand(args,flags,{
    home:ledgerHome(),by:resolveLedgerBy({env:process.env}),floor,
    closeRoles:input=>closeWorkRoles({...input,floor,callerRole:process.env.KADAN_ROLE||resolveLedgerBy({env:process.env}),warn:line=>console.error(line)}),
    send:({role,pid,message,taskId,workKey,executionKey,roleProfile,allowOldRunner,retryRecord,transmit})=>guardedSend({
      floor:{...floor,send:(name,text,options)=>transmit(()=>floor.send(name,text,options))},
      session:sessionName(role),role,message,taskId,roleProfile,recordedPid:pid,
      ...(allowOldRunner!==undefined?{allowOldRunner}:{}),
      ...(retryRecord?{recordRetries:BRIEF_RECORD_RETRIES}:{}),
      mailContext:{workKey,executionKey},
    }),
    observeDone:s=>{
      const observation=normalizeFloorRead(floor.read(sessionName(s.current.role)));
      if(observation.gap)throw new Error('완료 화면 출력 누락');
      const identity=taskIdentity(new CardStore(ledgerHome()).listSummaries());
      const markers=diffDoneMarkers(findDoneMarkers(stripAnsi(s.baseline)),findDoneMarkers(stripAnsi(observation.text)))
        .filter(m=>identity.resolve(m.taskId).key===s.current.key);
      if(new Set(markers.map(m=>m.result)).size>1)throw new Error('완료 마커 충돌');
      return markers[0]?.result||null;
    },
  })),
  'watch-report':(args,flags)=>{
    // 판정과 알림 전송이 같은 읽개를 쓴다: 원장 전체는 쓰기 잠금 밖에서 한 번만 읽고, 그 뒤로는 새로 붙은 줄만 읽는다.
    const home=ledgerHome(),readers=createReadAhead(home);
    const {sendAlert:send}=createWatchSenders(readers.readEntries,{home});
    console.log(JSON.stringify(watchReportCommand(args,flags,{home,floor,...readers,send}),null,2));
  },
  storage:(args,flags)=>console.log(JSON.stringify(storageCommand(args,flags,{home:ledgerHome()}),null,2)),
  inbox:(args,flags)=>console.log(JSON.stringify(inboxCommand(args,flags,{home:ledgerHome(),by:resolveLedgerBy({env:process.env})}),null,2)),
  decision: (argv,flags) => console.log(JSON.stringify(decisionCommand(argv,flags,{
    home:ledgerHome(),by:resolveLedgerBy({env:process.env}),warn:line=>console.error(line),
  }),null,2)),
  autopilot: (argv,flags) => {
    const result=autopilotCommand(argv,flags,{home:ledgerHome(),by:resolveLedgerBy({env:process.env})});
    // 기본 출력은 JSON 한 덩어리다(다른 명령처럼 스크립트·대시보드가 읽는다). 줄바꿈 그대로의 원문은 status --text에서만 낸다.
    console.log(argv[0]==='status'&&flags.text===true?autopilotOriginalText(result):(argv[0]==='note'||argv[0]==='repo'||argv[0]==='wingman'||(argv[0]==='picks'&&typeof result==='string')||(argv[0]==='summary'&&typeof result==='string'))?result:JSON.stringify(result,null,2));
    // 끄기는 끝 사건이 먼저 기록돼 꺼진 상태로 남는다. 요약·알림·우편이 실패했으면 그 사실을 종료 코드 1로도 드러낸다.
    if (Array.isArray(result?.warnings)&&result.warnings.length) process.exitCode=1;
  },
  senior: async (argv,flags) => {
    const result=await seniorCommand(argv,flags,{home:ledgerHome(),by:resolveLedgerBy({env:process.env})});
    if (typeof result==='string') { console.log(result); return; }
    // 모델별로 나눠 보인다: 영수증(JSON)에는 답을 빼고, 답은 칸마다 이어서 쓴다.
    const {answers,...rest}=result;
    console.log(JSON.stringify({...rest,answers:answers.map(({answer,...receipt})=>receipt)},null,2));
    // 대화형 호출의 세션은 끄지 않고 남긴다. 영수증 바로 아래에 몇 개가 남았고 어떻게 치우는지 알린다.
    if(rest.keptSessions)console.log(seniorKeptLine(rest.keptSessions));
    // 남긴 세션 상한을 넘겨 오래된 세션을 껐으면 무엇을 껐고 그 탭을 닫았는지도 알린다.
    if(rest.evicted?.length)console.log(seniorEvictedLine(rest.evicted));
    for(const a of answers)console.log(`\n--- 시니어 ${a.runner}/${a.model}/${seniorEffortLabel(a)} · ${a.status} ---\n${a.answer??'(답 없음 — 증거 폴더 참고)'}`);
  },
  runners: (argv,flags) => {
    const result = runnersCommand(argv,flags,{home:ledgerHome(),by:resolveLedgerBy({env:process.env}),floor,
      record:entry=>appendLedger({...entry,t:new Date().toISOString()})});
    console.log(argv[0] === 'report' && !flags.json ? result : JSON.stringify(result,null,2));
  },
  card: async (argv,flags) => console.log(JSON.stringify(await cardCommand(argv,flags,{home:ledgerHome(),by:resolveLedgerBy({env:process.env}),floor}),null,2)),
  swap: cmdHandover,
  refresh: createRefreshCommand({ commandName: "refresh" }),
  slot: async (argv,flags) => {
    const storeMail=({role,message})=>new Mailbox(ledgerHome(),role)
      .sendUnlinked({by:resolveLedgerBy({env:process.env}),message});
    console.log(JSON.stringify(await slotCommand(argv,flags,{home:ledgerHome(),floor,sessionName,storeMail}),null,2));
  },
  'merge-check': (argv,flags) => console.log(flags.help ? '사용: kadan merge-check <저장소/업무ID> --head <PR head 커밋>. 업무의 검수 중 PR head와 같은 커밋을 본 검수를 찾아 나란히 보입니다(같음·같음(기각 있음)·같은 커밋 검수 changes·다름·모호, 표시만, 머지를 막지 않음, GitHub 호출 없음). 입력 형식 오류만 종료 코드 2.' : formatMergeCheck(mergeCheck(argv[0],{head:flags.head},{home:ledgerHome()}))),
  'review-dismiss': (argv,flags) => console.log(reviewDismissCommand(argv,flags,
    {home:ledgerHome(),by:resolveLedgerBy({env:process.env})})),
  'merge-gate': (argv,flags) => {
    if (flags.help) { console.log('사용: <gh JSON> | kadan merge-gate <저장소/업무ID> [--json]. stdin에 {"pr":{url,number,state,isDraft,mergeable,mergeStateStatus,headRefOid,baseRefName,changedFiles},"files":<gh api --paginate --slurp repos/<소유자>/<이름>/pulls/N/files 응답(REST 페이지 배열)>,"requiredChecks":[{name,state,bucket}],"repo":<gh repo view <소유자/이름> --json mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed 결과>,"checkRuns":<gh api --paginate --slurp repos/<소유자>/<이름>/commits/<head>/check-runs 응답, requiredChecks가 비었을 때>} 한 개를 받아 Autopilot 중 자동 머지 관문을 판정합니다(GitHub 호출·머지 없음). requiredChecks가 비었고 저장소에 등록 검사(kadan autopilot repo --required-checks)가 있으면 checkRuns로 대신 판정합니다. 둘 다 없으면 엄격 저장소(kadan autopilot repo --merge-gate strict)는 거절하고, 그 밖의 저장소(기본 relaxed)는 checkRuns에 실패·진행 중인 검사가 없을 때 통과합니다(실행된 검사가 없으면 검사 없이 통과로 기록). 통과면 그대로 칠 머지 명령(머지 커밋→squash→rebase 중 저장소가 허용하는 첫 방식)을 냅니다. 통과 0, 거절 1, 사용 오류 2. Autopilot이 켜져 있으면 autopilot note gate를 남깁니다.'); return; }
    const {result,text} = mergeGateCommand(argv,flags,{home:ledgerHome(),by:resolveLedgerBy({env:process.env}),stdin:()=>fs.readFileSync(0,'utf8')});
    console.log(text);
    if (result.verdict === 'reject') process.exitCode = 1;
  },
  limit: async (argv,flags) => {
    const result = flags.help ? await limitCommand([],{home:ledgerHome()}) : await limitCommand(argv,{home:ledgerHome()});
    if (result != null) console.log(JSON.stringify(result,null,2));
  },
  memory: (argv,flags) => console.log(memoryCommand(argv,flags,{home:ledgerHome()})),
  plan: cmdPlan,
  init: cmdInit,
  up: cmdUp,
  take: (argv, flags) => cmdTake(argv, flags, {stopRole}),
  autostart: cmdAutostart,
  doctor: cmdDoctor,
  start: cmdStart,
  super: cmdSuper,
  conductor: cmdConductor,
  solo: cmdSolo,
  send: cmdSend,
  mail: cmdMail,
  dispatch: cmdDispatch,
  done: cmdDone,
  wait: cmdWait,
  watch: cmdWatch,
  stopped: (argv, flags) => console.log(cmdStopped(argv, flags, {home: ledgerHome()})),
  stop: cmdStop,
  status: cmdStatus,
  tree: cmdTree,
  dashboard: cmdWall,
  board: cmdBoard,
  read: cmdRead,
  log: cmdLog,
  attach: cmdAttach,
  restore: cmdRestore,
  restart: cmdRestart,
  wake: cmdReopen,
  sleep: cmdSleep,
  'idle-roles': cmdIdleRoles,
  agy: cmdAgy,
  claude: cmdClaude,
  window: cmdWindow,
  trash: cmdTrash,
  notify: cmdNotify,
  "stop-hook": cmdStopHook,
  secrets: cmdSecrets,
  discord: cmdDiscord,
  recovery: recoveryCommand,
};

// 옛 명령 이름 → 정식 이름. main()이 맨 앞에서 한 번만 바꾸므로 그 뒤의 파서·창 안내·Autopilot 거절·도움말·
// 쓰기 검사는 정식 이름만 본다. 옛 이름은 떠 있는 세션·스크립트가 부르므로 지우지 않는다.
// 옛 `send`는 mail·dispatch로 갈라지는 처리기라 1:1 이름 바꾸기가 아니어서 COMMANDS에 남는다.
export const LEGACY_ALIASES = Object.freeze({adopt: 'take', promote: 'take', handover: 'swap', wall: 'dashboard', reopen: 'wake', advise: 'senior'});

// 창을 고르거나 여는 명령(start·super·conductor·solo·attach·restart·wake·restore·swap·refresh·take·up·init·senior의 로티 탭). 물려받은 none을 바꿨다는 안내는 여기서만 낸다.
// 환경을 기계 설정으로 채우는 일 자체는 모든 명령에서 한다(로티를 부르는 하위 경로가 같은 값을 읽는다). 손상 설정 경고도 모든 명령에서 낸다.
export const WINDOW_NOTICE_COMMANDS = ['start', 'super', 'conductor', 'solo', 'attach', 'restart', 'wake', 'restore', 'swap', 'refresh', 'take', 'up', 'init', 'senior'];
export function adoptWindowForCommand(command, env, home, {socket, warn} = {}) {
  const opts = {socket};
  if (warn) opts.warn = warn;
  if (!WINDOW_NOTICE_COMMANDS.includes(command)) opts.notice = () => {};
  return adoptMachineWindow(env, home, opts);
}

const HELP_ONLY={agy:AGY_USAGE,super:SUPER_USAGE,conductor:CONDUCTOR_USAGE,solo:SOLO_USAGE,window:WINDOW_USAGE,trash:TRASH_USAGE,stop:STOP_USAGE,restart:RESTART_USAGE,wake:WAKE_USAGE,sleep:SLEEP_USAGE,
  start:START_USAGE,done:DONE_USAGE,plan:PLAN_USAGE,wait:WAIT_USAGE,
  send:SEND_USAGE,restore:RESTORE_USAGE,attach:ATTACH_USAGE};

// 값 없이 쓰는데 공용 해석기의 불리언 목록에 없는 옵션(cli-basics.mjs parseFlags의 switches). 바로 뒤의 -h를 값으로 삼키지 않게 한다.
// autopilot의 --clear는 wingman에서만 값이 없다(repo --clear는 지울 칸 이름을 받는다). discord의 --to-mail은 값을 생략할 수 있다.
const HELP_SWITCHES={runners:['clear','remove','replace','undo','json'],swap:['existing','source-gone','activation-confirmed'],
  refresh:['source-gone','activation-confirmed'],
  claude:['nudge','switch'],slot:['no-wait','temporary'],init:['no-skills'],agy:['close-seniors'],doctor:['json'],
  recovery:['batch'],discord:['to-mail']};
const switchesOf=(command,[sub])=>command==='autopilot'&&sub==='wingman'?['clear']:HELP_SWITCHES[command]??[];

export function main(argv, { aliases = LEGACY_ALIASES } = {}) {
  const [typed, ...rest] = argv;
  const command = Object.hasOwn(aliases, typed) ? aliases[typed] : typed;
  const fn = COMMANDS[command];
  if (!command || command === "--help" || command === "-h") {
    console.log(formatShortHelp());
    process.exit(0);
  }
  if (!fn) {
    console.error(`모르는 명령: ${typed}\n\n${formatShortHelp()}`);
    process.exit(1);
  }
  rejectEqualsFlags(command, rest);
  const { flags, rest: args } = parseFlags(rest, {switches: switchesOf(command, rest), ...(command === 'discord' && rest[0] === 'send' ? {booleans: ['quiet']} : command === 'autopilot' ? {booleans: ['text','json']} : command === 'merge-gate' || command === 'memory' || command === 'stopped' ? {booleans: ['json']} : command === 'claude' ? {booleans: ['json','no-accounts','yes']} : command === 'decision' ? {booleans: ['chat', 'not-prohibited']} : command === 'restart' ? {booleans: RESTART_BOOLEANS} : command === 'work' ? {booleans: ['keep-roles','open']} : command === 'sleep' ? {booleans: ['json', 'list']} : command === 'wake' || command === 'solo' ? {booleans: ['json']} : undefined)});
  try {
    // 환경변수에 없는 창 선택·로티 경로는 기계 설정으로 채운다. window 명령은 둘을 따로 보여 주려고, 도움말은 홈을 읽을 이유가 없어 건너뛴다.
    // 일괄 우편(solo mail)은 solo의 하위 명령이지만 창을 열지 않는다. 창 안내를 내지 않고, 미리보기(--dry-run)는 쓰기 검사도 하지 않는다.
    const soloMail = command === 'solo' && args[0] === 'mail';
    // 고를 수 있는 목록(solo options)은 읽기 전용이다. 창 설정도 저장소도 건드리지 않는다.
    const soloOptions = command === 'solo' && args[0] === 'options';
    // stopped도 감시기가 써 둔 파일 하나만 읽으므로 창 설정을 읽지 않는다.
    if (command !== 'window' && command !== 'help' && command !== 'stopped' && !flags.help && !soloOptions) adoptWindowForCommand(soloMail ? 'solo mail' : command, process.env, ledgerHome(), {socket: currentSocket()});
    // 거절 검사는 --help와 상관없이 먼저 한다(명령 함수가 --help를 무시하고 실행하는 길이 새지 않게).
    autopilotGuard({command,args,flags});
    // 쓰기·종료 명령은 --help(-h도 같다)면 사용법만 보이고 아무것도 실행하지 않는다.
    if(flags.help&&HELP_ONLY[command]){console.log(soloMail?SOLO_MAIL_USAGE:HELP_ONLY[command]);return;}
    // --help는 명령 함수가 사용법만 내므로 저장소를 만들거나 쓰기 제한에 걸리지 않게 건너뛴다.
    if(!flags.help&&(
      ['init','up','start','super','conductor','send','mail','dispatch','stop','done','plan','restore','restart'].includes(command)||
      command==='solo'&&!soloOptions&&!(soloMail&&flags['dry-run']===true)||
      // swap은 읽기만 하는 status만 통과한다. 그 밖의 첫 낱말은 accept·finish·abort이거나 선임 이름(새 인계 시작)이다.
      command==='swap'&&args[0]!=='status'||
      // refresh는 실제로 쓰는 호출(인계 시작·accept·finish·abort)만 막는다. status·확인 미리보기는 읽기만 한다.
      command==='refresh'&&(['accept','finish','abort'].includes(args[0])||
        flags['at-boundary']===true&&typeof flags.context==='string'&&Boolean(flags.context.trim()))||
      command==='card'&&!['list','show'].includes(args[0])||
      command==='decision'&&!['list','show'].includes(args[0])||
      command==='claude'&&flags.yes===true||
      command==='watch-report'||
      command==='autopilot'&&(['on','off','deliver'].includes(args[0])||args[0]==='repo'&&![undefined,'list','show'].includes(args[1])||args[0]==='wingman'&&(args[1]!==undefined||flags.clear!==undefined)))
    )assertWritable(ledgerHome());
    const result=fn(args, flags);
    if(result?.catch)return result.catch(error=>{
      console.error(`오류: ${error.message}`);
      process.exitCode=error.exitCode||1;
    });
  } catch (error) {
    console.error(`오류: ${error.message}`);
    process.exit(error.exitCode || 1);
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url));
if (isMain) main(process.argv.slice(2));
