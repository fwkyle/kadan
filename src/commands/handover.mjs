// kadan swap(옛 이름 handover)과 인계 실행기 (HW-3-impl: cli.mjs에서 옮김)
import { notifyUser } from "../watch-system.mjs";
import { SecretaryMailbox } from "../secretary-mailbox.mjs";
import { Mailbox } from "../mailbox.mjs";
import { isNotificationHold } from "../notification-guard.mjs";
import { Handover, HANDOVER_ID_ENV } from "../handover.mjs";
import { HandoverRunner } from "../handover-runner.mjs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { floor } from "../floor.mjs";
import { appendLedger, ledgerHome, readLedger, resolveLedgerBy } from "../ledger.mjs";
import { sessionName, lastStartFor, recordedPid } from "../cli-basics.mjs";
import { guardedSend } from "../cli-guarded-send.mjs";
import { closeStartedWindow } from "../cli-start-support.mjs";
import { windowSettingBlock } from "../window-setting.mjs";
import { readSettings } from "../runner-settings.mjs";
import { stopConversationFields, lookupDeps } from "../role-conversation.mjs";
import { paneInfo } from "./restart.mjs";

// 후임을 띄우는 kadan start 인자. asSpec이 없으면 선임 실행 명령을 그대로 쓴다(옛 동작과 글자까지 같다).
// asSpec이 있으면 --cmd 대신 `--as 실행기:모델[:강도]`로 띄워 원장 시작 기록에 overrideKind 'as'·runnerChoice·overrideReason이 남는다
// (start는 --as와 --cmd를 함께 받지 않고, --as에는 --profile이 꼭 필요하다).
export function handoverStartArgs({ role, command, roleProfile, asSpec, reason }) {
  const profile = roleProfile ? ['--profile', roleProfile] : [];
  if (asSpec === undefined) return ['start', role, '--cmd', command, ...profile, '--reason', '인계: 선임 실행 명령 유지'];
  return ['start', role, '--as', asSpec, ...profile, '--reason', reason];
}

// 후임을 띄우는 kadan start의 환경. 인계 ID는 후임 시작 기록에 선임의 난이도를 잇게 한다(handover.mjs successorDifficulty).
// --as 후임은 어려운 일 자리로 뜨지 않아 넘기지 않는다. 바깥에서 물려받은 값도 뺀다(undefined는 자식에게 가지 않는다).
export const handoverStartEnv = ({ env = process.env, window, asSpec, id }) =>
  ({ ...env, KADAN_WINDOW: window, [HANDOVER_ID_ENV]: asSpec === undefined ? id : undefined });

// asSpec·reason: 후임을 그날만 다른 등록 모델로 띄우기(교대 앞단 refresh-plan.mjs가 검사한 값). 없으면 기존 동작 그대로다.
export function createHandoverRunner({ asSpec, reason } = {}) {
  const filled = value => typeof value === 'string' && value.trim() !== '';
  if (asSpec !== undefined && (!filled(asSpec) || !filled(reason)))
    throw new Error('후임을 --as로 띄우려면 실행기:모델[:강도]와 --reason <이유>가 함께 필요하다');
  const operation = new Handover({ home: ledgerHome(), floor, readEntries: readLedger,
    record: entry => appendLedger({ ...entry, by: resolveLedgerBy({env:operation.env}) }),
    start: (role, command, cwd, roleProfile, id) => {
      // 아래에서 창을 추정해 하위 start에 명시로 넘기므로, 손상 설정은 여기서 먼저 막는다.
      const blocked = windowSettingBlock();
      if (blocked) throw new Error(blocked);
      let window = process.env.KADAN_WINDOW;
      if (!window) window = process.env.KADAN_ROTTIE_BIN ? "rottie" : "none";
      const result = spawnSync(process.execPath, [
        fileURLToPath(new URL("../cli.mjs", import.meta.url)),
        ...handoverStartArgs({role, command, roleProfile, asSpec, reason})
      ],
        {cwd, env:handoverStartEnv({window, asSpec, id}), encoding:"utf8"});
      if (result.status !== 0) throw new Error(`후임 생성 실패: ${result.stderr || result.stdout}`);
    },
    send: (role,message,expectedPid) => guardedSend({floor,session:sessionName(role),role,message,env:operation.env,
      recordedPid:expectedPid ?? recordedPid(lastStartFor(sessionName(role)))}),
    closeWindow: lastStart => closeStartedWindow(lastStart,{print:console.error}),
    // 선임을 끄기 직전: kadan stop과 같은 방법으로 대화 번호를 찾아 stop 사건에 남긴다(role-conversation.mjs).
    stopFields: role => stopConversationFields({session:sessionName(role), entries:readLedger(), floorName:floor.name,
      readSettings:() => readSettings(ledgerHome()), deps:lookupDeps({paneInfo})}),
  });
  return new HandoverRunner(operation, {notify:(target,message) => {
    if (target.transport === "mailbox") return new SecretaryMailbox(ledgerHome()).send({
      by:resolveLedgerBy({env:operation.env}), message, category:"report"});
    if (target.transport === "user") {
      if (notifyUser(message,spawnSync,{home:ledgerHome(),kind:"handover"}).error) {
        const error = new Error("사용자 알림 실패"); error.delivery = "not-sent"; throw error;
      }
      return {status:"sent"};
    }
    return notifySession(target,message,{env:operation.env});
  }});
}

// 인계 종결 통지를 받는 역할 창에 넣는다. 붙이기 전에 입력 보호·창 보류로 멈추면 일반 우편처럼 우편함에 보관해
// 감시기의 미확인 우편 안내에 맡긴다. 세션 없음·PID 변경(세대 교체)·전달 불명확은 보관으로 우회하지 않는다.
export function notifySession(target, message, {env, home = ledgerHome(), send = guardedSend}) {
  try {
    send({floor,session:sessionName(target.role),role:target.role,message,recordedPid:target.pid,env,home});
    return {status:"sent"};
  } catch (error) {
    if (!isNotificationHold(error)) throw error;
    try {
      return new Mailbox(home,target.role).send({by:resolveLedgerBy({env}),message,category:"report"});
    } catch (storeError) {
      // 보관하지 못했으면 원래 보류(not-sent)를 그대로 알리고 보관 실패 사유만 덧붙인다.
      error.message += ` — 우편함 보관도 실패: ${storeError.message}`;
      throw error;
    }
  }
}

export function cmdHandover(argv, flags) {
  const usage = "kadan swap <선임> --to <후임> --at-boundary --hierarchy <절대JSON> --context <절대문서> [--source-ended] [--existing | [--cmd 명령] [--cwd 절대경로]] " +
    "[--manual | --wait-timeout 1800 --notify 수신자] | accept <id> --receipt <절대JSON> | finish <id> [--timeout 90] [--activation-confirmed] | status <id> | abort <id> [--source-gone]";
  // 공용 옵션 해석기는 건드리지 않고 --manual의 위치만 여기서 처리한다.
  if (typeof flags.manual === "string") { argv = [flags.manual,...argv]; flags = {...flags,manual:true}; }
  const help = "새 세션 토스 (swap): 기억은 비우고 문서·카드만 새 세션에. 옛 이름 `kadan handover`도 같다.\n" + usage +
    "\n  finish --activation-confirmed: 전환 완료 편지가 갔는지 모르는 인계(activation-pending)에서, 후임 화면에 편지가 도착한 것을 사람이 확인했을 때만. 다시 보내지 않고 닫는다." +
    "\n  abort --source-gone: 책임 이전 전에 선임 세션이 끝났거나 다시 뜬 것을 사람이 확인했을 때만. 관계표를 되돌리고 닫는다.";
  if (flags.help) { console.log(help); return; }
  // 값 없는 옵션은 true 하나일 때만 받는다. 공용 해석기는 반복을 배열로, 뒤에 온 낱말을 값으로 만든다.
  // --existing을 그대로 두면 "기존 세션 후임이 아님"으로 읽혀 새 세션 인계로 흘러 없는 후임을 띄운다(검수 exec-5a2e4b67). 아무것도 하기 전에 거절한다.
  for (const [name, topic] of [["existing", "은"], ["source-gone", "은"], ["activation-confirmed", "는"]]) {
    if (!Object.hasOwn(flags, name) || flags[name] === true) continue;
    throw Object.assign(new Error(`--${name}${topic} 값 없는 옵션이다: 한 번만 적고 뒤에 값을 붙이지 않는다` +
      "(바로 뒤에는 다른 옵션이 오거나 맨 끝에 둔다). 사용법: " + usage), {exitCode: 2});
  }
  if (!argv.length) { console.log(help); return; }
  const [first,id] = argv;
  const subcommands = {accept:["receipt"],finish:["timeout","activation-confirmed"],status:[],abort:["source-gone"]};
  const allowed = new Set(Object.hasOwn(subcommands,first) ? subcommands[first] : ["to","at-boundary","source-ended","existing","hierarchy","context","cmd","cwd","manual","wait-timeout","notify"]);
  for (const key of Object.keys(flags)) if (!allowed.has(key)) throw new Error(`swap ${first}에서 사용할 수 없는 옵션: ${key}; 자동 대기는 --wait-timeout, finish 대기는 --timeout`);
  const runner = createHandoverRunner(), operation = runner.h;
  let result;
  if (["accept","finish","status","abort"].includes(first)) {
    if (!id || argv.length !== 2) throw new Error(usage);
    if (first === "finish" && flags.timeout != null && typeof flags.timeout !== "string") throw new Error("--timeout 초 필요");
    if (first === "accept") operation.accept(id,flags.receipt);
    else if (first === "finish") result = operation.finish(id,{timeout:flags.timeout==null?90:Number(flags.timeout),
      activationConfirmed:flags["activation-confirmed"]===true});
    else if (first === "abort") result = operation.abort(id,{sourceGone:flags["source-gone"]===true});
    result = {...runner.status(id), ...(result?.waiting ? {waiting:result.waiting} : {}), ...(result?.warning ? {warning:result.warning} : {})};
  } else {
    if (argv.length !== 1) throw new Error(usage);
    if (flags.manual && (flags["wait-timeout"] != null || flags.notify != null)) throw new Error("--manual은 --wait-timeout/--notify와 함께 사용할 수 없음");
    if (flags["wait-timeout"] != null && typeof flags["wait-timeout"] !== "string") throw new Error("--wait-timeout 초 필요");
    const config = flags.manual ? null : runner.prepare(first,{waitTimeout:flags["wait-timeout"]==null?1800:Number(flags["wait-timeout"]), notify:flags.notify});
    const state = operation.begin(first,{to:flags.to,cmd:flags.cmd,cwd:flags.cwd,hierarchy:flags.hierarchy,
      context:flags.context,atBoundary:flags["at-boundary"]===true,sourceEnded:flags["source-ended"]===true,existing:flags.existing===true});
    result = config ? runner.start(state.id,config) : runner.status(state.id);
  }
  console.log(JSON.stringify(result,null,2));
}
