// Why: kyle이 자유 세션(solo)에서 이야기하다 일이 커지면, 대화를 잃지 않고 감독·슈퍼감독으로 올린다(kadan take / take --from).
// 원칙은 하나다: 무엇이든 다르거나 확인하지 못하면 원본 solo를 남긴다. 이 파일은 그 확인 세 묶음을 둔다.
//   1) 원본 고정: 승격을 시작할 때 원본의 다섯 값(역할·세션, 시작 기록 지문, pane PID, 프로필 solo, 대화)을 구한다.
//   2) 끄기 직전 재대조: 새 감독이 인수를 기록한 뒤, 끄기 함수(role-stop.mjs stopRole)의 beforeStop 안에서 다섯 가지를 다시 본다.
//   3) 결과 셋: 원본 꺼짐 / 원본 남김(이유) / 세션은 꺼졌고 정리 미완료.
// 이름·상위·복제·첫 안내·인수 기록은 지금의 take(take-plan.mjs·adopt.mjs·adopt-transfer.mjs) 그대로다. 새 규칙은 위 셋뿐이다.
// 끄기 함수(stopRole)·쉬는지 확인(confirmIdleScreen)·프로세스 조회 묶음(conversationLookup)은 부르는 쪽(commands/quickstart.mjs)이
// 넘긴다. 이 파일이 commands/restart.mjs·role-stop.mjs를 직접 불러오면 import 순환(quickstart ↔ commands/restart)에 들어간다.
// 이 데이터가 10배면? 원본 고정은 take가 이미 읽은 원장 배열만 본다(추가 읽기 0). 끄기 직전 재대조는 인수 확인 한 번에
// 원장의 start·stop만 한 번 더 읽는다(색인으로 고른 그 두 종류의 줄 수에 비례하고, 우편·감시 기록이 늘어도 그대로다).
// 이 좁은 읽기는 원장 손상(순번·연결)을 보고하지 않는다. 손상은 끄기 함수(stopRole)가 재대조 전에 하는 전체 읽기에서 걸려 끄지 않는다.
// 감시기·대시보드 같은 상주 경로에는 읽기·쓰기를 더하지 않는다.
import fs from 'node:fs';
import {ADOPT_USAGE} from './adopt.mjs';
import {conversationFile, readConversationPermissions} from './adopt-permissions.mjs';
import {checkLaunchPermissions} from './adopt-process.mjs';
import {commandWords, identityOfWords, matchesAiProcess, normalizeAiCommand} from './ai-identity.mjs';
import {canonicalRoleName} from './cli-basics.mjs';
import {readRecoveryLedger} from './ledger.mjs';
import {unreadForRole} from './mail-generation.mjs';
import {mailboxLetters} from './mailbox-state.mjs';
import {composerIndex} from './ghost-text.mjs';
import {executorChain} from './process-tree.mjs';
import {confirmPaneConversation, launchStart, paneConversationTrace} from './role-conversation.mjs';
import {PROFILE_ROLES, checkChoice, findBlocked, readSettings as readRunnerSettings, runnerChoices} from './runner-settings.mjs';
import {startDigest, withoutLateStops} from './lifecycle-tail.mjs';
import {SOLO_PROFILE, isSoloRole} from './solo-guard.mjs';
import {backgroundMarker, lastInputLine} from './watch-status-line.mjs';

// 1차 자동 승격은 대화를 복제할 수 있는 실행기만이다. agy는 복제가 없어 "실패해도 원래 창이 남는다"를 지킬 수 없다.
export const PROMOTE_HARNESSES = ['claude', 'codex'];
const usage = message => Object.assign(new Error(message), {code: ADOPT_USAGE});
const envConversation = (env, harness) => harness === 'claude' ? env.CLAUDE_CODE_SESSION_ID : env.CODEX_THREAD_ID;

// 이 세션의 지금 세대를 실제로 띄운 start. 마지막 start 뒤에 stop이 적혀 있으면 원장상 꺼진 세대라 null이다.
function liveLaunchStart(entries, session) {
  const own = withoutLateStops(entries.filter(entry => entry.session === session));
  if (own.slice(own.findLastIndex(entry => entry.kind === 'start') + 1).some(entry => entry.kind === 'stop')) return null;
  return launchStart(own);
}

// 이번 take가 자유 세션 승격인가. 승격이면 {role, inside}, 아니면 null(평소의 take). 원본을 두 가지로 가리키면 거절한다.
// caller: 부른 쪽 역할(KADAN_ROLE). entries: take가 이미 읽은 원장.
export function promoteRequest({flags = {}, caller, entries}) {
  const inside = Boolean(caller) && isSoloRole(entries, caller);
  if (flags.from === undefined && !inside) return null;
  const pointed = ['resume', 'harness'].filter(name => flags[name] !== undefined).map(name => `--${name}`);
  if (inside) {
    if (flags.from !== undefined && flags.from !== caller)
      throw usage(`자유 세션(solo) ${caller} 안에서는 자기 자신만 승격한다 — --from ${String(flags.from)}은(는) 받지 않는다. --from 없이 kadan take를 쳐라`);
    if (pointed.length)
      throw usage(`자유 세션(solo) ${caller} 안의 kadan take는 이 창의 대화를 승격한다 — ${pointed.join('·')}로 다른 대화를 함께 가리킬 수 없다`);
    return {role: caller, inside: true};
  }
  if (typeof flags.from !== 'string' || !flags.from.trim() || canonicalRoleName(flags.from) !== flags.from)
    throw usage('--from에는 승격할 자유 세션(solo) 역할 이름 하나가 필요하다(예: kadan take --from 내레포-solo-1)');
  if (pointed.length)
    throw usage(`--from과 ${pointed.join('·')}를 같이 줄 수 없다 — 원본을 두 가지로 가리키면 어느 대화인지 갈린다. --from <solo역할>만 줘라`);
  return {role: flags.from, inside: false};
}

// 원본 명령에 적힌 생각 강도(claude `--effort x`, codex `-c model_reasoning_effort=x`). 없거나 읽지 못하면 undefined.
function effortOfCommand(cmd) {
  const words = commandWords(cmd) ?? [];
  let effort;
  for (let i = 0; i < words.length; i++) {
    const inline = words[i].match(/^(?:--effort=|(?:-c|--config)=?model_reasoning_effort=)(.+)$/)?.[1];
    const next = words[i] === '--effort' ? words[i + 1]
      : ['-c', '--config'].includes(words[i]) ? words[i + 1]?.match(/^model_reasoning_effort=(.+)$/)?.[1] : undefined;
    const value = (inline ?? next)?.replace(/^["']|["']$/g, '');
    if (value && /^[a-z]+$/.test(value)) effort = value;
  }
  return effort;
}

// 원본 명령의 모델. 실행기 판독(normalizeAiCommand)과 같은 정규화 결과에서 읽는다 — `env A=B`·`env -u X A=B`·`A=B` 앞붙임이 있어도
// 실행기와 모델이 갈리지 않는다. 그 실행기의 명령이 아니거나 모델이 없으면 undefined.
function commandModel(cmd, harness) {
  const normalized = normalizeAiCommand(cmd);
  const identity = normalized ? identityOfWords([normalized.harness, ...normalized.args]) : null;
  return identity?.ok && identity.harness === harness ? identity.model : undefined;
}

// 좁은 창에서 여러 줄로 접힌 백그라운드 작업 표시. 줄 단위 판독(backgroundMarker)은 접힌 표시를 놓치므로, 입력 줄 위의 글에서
// 빈칸·줄바꿈을 모두 뺀 뒤 표시의 고정 글자만 찾는다(tmux가 낱말 중간에서 접어도, 실행기가 낱말 단위로 접어도 같다).
// 답 본문에 같은 글이 있어도 걸린다 — 끄는 쪽이 아니라 남기는 쪽으로만 틀린다.
const FOLDED_BACKGROUND = /\d+backgroundterminals?running|\d+shells?stillrunning/iu;
const folded = lines => lines.join('').replace(/\s+/gu, '');
const foldedBackground = lines => FOLDED_BACKGROUND.test(folded(lines));
// 같은 방식으로 접힌 작업 중 표시(2026-12-23 검수 2aa851d9-1). 줄 단위 판독(readStatusLine)은 한 줄에 `esc to interrupt`나
// `…(`까지 있어야 작업 중으로 읽어서, 32칸 같은 좁은 창에서 접히면 쉬는 화면으로 읽힌다. 빈칸을 뺀 꼴은 차례로
// codex `• Working (… • esc to interrupt)`·`• Waiting for background terminal (… • esc to interrupt)`,
// claude 회전 줄 `✢ Grooving… (12s · …)`, 도구 실행 줄 `⎿  Running… (4s)`이다. 답 본문에 같은 글이 있어도 걸린다(남기는 쪽).
const FOLDED_WORKING = /esctointerrupt|[✻✶✳✢✽·*⏺][^()]{1,40}?(?:…|\.\.\.)\(|⎿Running(?:…|\.\.\.)\(/iu;
const foldedWorking = lines => FOLDED_WORKING.test(folded(lines));

// 맨 아래 입력칸이 "빈 입력칸 모양"인가(2026-12-23 검수 2aa851d9-2). 화면의 입력 기호로 구조를 고른다(감독 결정):
// `›`면 codex 구조, `❯`면 claude 구조이고, 단독 `>`는 어느 쪽에서도 빈 입력칸으로 보지 않는다(줄넘김으로 떨어진 초안 꼬리일 수 있다).
// 구조는 추천 문구 판독이 쓰는 composerIndex 그대로다 — codex: 기호 줄 바로 아래가 빈 줄이고 그 아래는 상태 줄(+단축키 줄)뿐,
// claude: 첫 칸의 `❯` 바로 위아래가 가로줄이고 그 아래는 바닥글뿐. 그래서 기호 아래 줄에 적힌 초안(`›\n  draft`, `❯\n  draft`)은 걸러진다.
// 여기서 더 보는 것은 둘이다: 기호 줄 자체가 비었는가, codex 기호 줄 바로 위가 빈 줄인가(윗줄 초안에 이어진 `›` 줄을 거른다).
// 기호는 두 실행기 모두 화면 첫 칸의 것만 본다(2026-12-23 검수 6b4d1116-1): 여러 줄 초안은 이어지는 줄을 들여 쓰므로, 빈 줄 다음의
// 들여쓴 `  ›`·`  › Ask Codex to do anything`는 입력칸이 아니라 초안 안의 글자다(src/senior-screen.mjs의 입력칸 기준과 같다).
// 모양을 확인하지 못하면(바닥글이 접힌 좁은 창 포함) 빈 입력칸이 아닌 것으로 본다 — 남기는 쪽으로만 틀린다.
const EMPTY_CODEX_COMPOSER = /^›\s*(?:Ask Codex to do anything)?\s*$/u;
const EMPTY_CLAUDE_COMPOSER = /^❯\s*$/u;
function emptyComposer(screen) {
  const lines = screen.split('\n');
  const index = composerIndex(lines);
  if (index < 0) return false;
  if (EMPTY_CLAUDE_COMPOSER.test(lines[index])) return true;
  return EMPTY_CODEX_COMPOSER.test(lines[index]) && (lines[index - 1] ?? '').trim() === '';
}

// 1단계 원본 고정. 하나라도 다르거나 확인하지 못하면 시작 전에 거절한다(ADOPT_USAGE: 종료 2, 아무것도 바뀌지 않는다).
// 돌려주는 값: {soloSource(요청 기록에 적을 다섯 값), executorPid?(claude만: 권한 옵션 검사용 본체 PID), model?, effort?(원본 명령의 값)}
// lookup: commands/restart.mjs conversationLookup()의 조회 묶음. realpath: 기준 폴더 대조용(시험 주입).
export function fixSoloSource({role, inside = false, entries, floor, sessionName, readSettings, lookup,
  cwd = process.cwd(), env = process.env, realpath = fs.realpathSync}) {
  const session = sessionName(role);
  const hadStart = entries.some(entry => entry.kind === 'start' && entry.session === session);
  if (!hadStart) throw usage(`${role}은(는) 카단이 띄운 역할이 아니다 — --from에는 살아 있는 자유 세션(solo) 이름을 준다`);
  const notSolo = () => usage(`${role}은(는) 자유 세션(solo)이 아니다 — 승격은 자유 세션만 받는다. 감독 교대는 kadan refresh·kadan swap을 쓰세요`);
  // 살아 있는지보다 먼저 본다: 꺼진 감독·작업자를 "깨운 뒤 다시 쳐라"로 안내하지 않는다(깨워도 자유 세션이 아니라 거절된다).
  if (!isSoloRole(entries, role)) throw notSolo();
  if (!floor.alive(session)) throw usage(`자유 세션 ${role}이(가) 살아 있지 않다(${session}) — 꺼진 창은 승격하지 않는다. kadan wake ${role}로 깨운 뒤 다시 쳐라`);
  const start = liveLaunchStart(entries, session);
  if (!start) throw usage(`${role}의 지금 세대를 띄운 시작 기록을 확인하지 못했다 — 승격하지 않는다`);
  if (start.roleProfile !== SOLO_PROFILE) throw notSolo();
  if (floor.name !== 'tmux') throw usage('자유 세션 승격은 tmux 바닥에서만 된다(원본 창이 연 대화를 확인할 길이 없다)');
  const panePid = String(floor.pid(session));
  if (start.panePid == null || panePid !== String(start.panePid))
    throw usage(`${role}의 pane PID가 시작 기록과 다르다 — 어느 세대인지 확인할 수 없어 승격하지 않는다`);
  const harness = normalizeAiCommand(start.cmd)?.harness;
  if (harness === 'agy')
    throw usage(`자유 세션 ${role}의 실행기는 agy다 — agy는 대화 복제가 없어 실패하면 원래 창을 지킬 수 없으므로 자동 승격하지 않는다. `
      + `손으로 옮기려면 그 창의 일을 멈춘 뒤 kadan stop ${role}로 끄고, 대화를 시작한 폴더에서 kadan take --resume <대화ID> --harness agy를 쳐라`);
  if (!PROMOTE_HARNESSES.includes(harness))
    throw usage(`자유 세션 ${role}의 실행기(${harness ?? '확인 못 함'})는 자동 승격을 지원하지 않는다 — claude·codex만 된다`);
  // 기준 폴더: 부른 폴더가 원본을 띄운 폴더와 실제 경로로 같아야 한다(상위 결정·대화 기록 위치·새 세션 폴더가 모두 여기서 정해진다).
  let same = false;
  try { same = typeof start.cwd === 'string' && realpath(start.cwd) === realpath(cwd); } catch { same = false; }
  if (!same) throw usage(`부른 폴더가 자유 세션 ${role}을(를) 띄운 폴더와 다르거나 확인할 수 없다 — ${start.cwd ?? '(기록 없음)'} 에서 다시 쳐라`);
  let spec;
  try { spec = readSettings()?.runners?.[harness]?.conversation; }
  catch (error) { throw usage(`실행 모델 설정을 읽지 못해 ${role}의 대화를 확인할 수 없다(${error.message})`); }
  const model = commandModel(start.cmd, harness);
  // 대화가 하나로 확정되기 전에는 승격하지 않는다(--from으로 와도 같다).
  const trace = paneConversationTrace({session, start, harness, model, spec, deps: lookup});
  if (trace.state !== 'confirmed')
    throw usage(`자유 세션 ${role}이(가) 연 대화를 하나로 확정하지 못했다(${trace.state === 'undetermined' ? '대화 기록이 아직 없거나 흔적이 여럿' : trace.reason}) — `
      + '확정되기 전에는 승격하지 않는다. 그 창에서 한 번 대화한 뒤 다시 쳐라');
  const own = inside ? envConversation(env, harness) : undefined;
  if (own && own !== trace.id)
    throw usage(`이 창이 밝힌 대화(${own})와 ${role}의 pane이 연 대화(${trace.id})가 다르다 — 어느 대화인지 확인할 수 없어 승격하지 않는다`);
  // 실행 권한 옵션 검사(adopt-process.mjs checkLaunchPermissions)에 넘길 본체 프로세스. 그 검사는 claude에만 있으므로 claude일 때만
  // 찾는다(codex는 프로세스 조회를 한 번 더 하지 않는다). 못 정하면 통과가 아니라 거절이다.
  let executorPid;
  if (harness === 'claude') {
    const chain = executorChain(lookup.processTree(start.panePid), args => matchesAiProcess(args, harness, model));
    if (!chain) throw usage(`자유 세션 ${role}의 실행기 프로세스를 하나로 정하지 못했다 — 실행 권한 옵션을 확인할 수 없어 승격하지 않는다`);
    executorPid = String(chain.root);
  }
  const effort = effortOfCommand(start.cmd);
  return {
    soloSource: {role, session, startDigest: startDigest(start), panePid, roleProfile: SOLO_PROFILE,
      conversation: {harness, id: trace.id}},
    ...(executorPid ? {executorPid} : {}), ...(model ? {model} : {}), ...(effort ? {effort} : {}),
  };
}

// 도착 역할(conductor·super)의 차단 확인. 승격(promoteModel)과 kadan take --model(take-plan.mjs takeModel)이 같은 검사·같은 문구를 쓴다.
// 설정이 없으면(null) 확인할 표가 없어 지나가고, 읽다 실패하면 거절한다.
export function readArrivalSettings(readSettings) {
  try { return readSettings?.(); } catch (error) {
    throw usage(`실행 모델 설정을 읽지 못했다(${error.message}) — 도착 역할의 차단을 확인할 수 없어 승격하지 않는다`);
  }
}
const ARRIVAL_HINT = '--model <모델>로 도착 역할에서 쓸 수 있는 모델을 직접 적어라';
export function assertArrivalModel(settings, profile, model) {
  const blocked = settings && findBlocked(settings, PROFILE_ROLES[profile], model);
  if (blocked) throw usage(`${profile} 자리에서 막힌 모델이다: ${model}(${blocked.reason}) — ${ARRIVAL_HINT}`);
}

// 도착 자리의 모델: --model이 없으면 원본 명령의 모델·강도를 기본으로 한다(원본에 없으면 fallback = 실행 모델 설정 기본값).
// 실행 모델 설정이 있으면 도착 역할(conductor·super)의 차단·등록·강도를 검사한다. 강도를 모르면 차단·등록만 본다.
export function promoteModel({flags = {}, source, profile, readSettings, fallback, choiceOptions}) {
  const harness = source.soloSource.conversation.harness;
  let chosen;
  if (flags.model !== undefined) chosen = {model: flags.model, effort: flags.effort};
  else if (source.model) chosen = {model: source.model, effort: flags.effort ?? source.effort};
  else chosen = {...fallback(), ...(flags.effort !== undefined ? {effort: flags.effort} : {})};
  const settings = readArrivalSettings(readSettings);
  if (!settings) return chosen;
  assertArrivalModel(settings, profile, chosen.model);
  try {
    if (chosen.effort !== undefined) checkChoice(settings, PROFILE_ROLES[profile], {runner: harness, ...chosen}, choiceOptions);
    else if (!runnerChoices(settings, harness, choiceOptions).has(chosen.model)) {
      throw new Error(`${harness}에서 고를 수 없는 모델: ${chosen.model}`);
    }
  } catch (error) { throw usage(`${profile} 자리에 쓸 수 없는 모델·강도다(${error.message}) — ${ARRIVAL_HINT}`); }
  return chosen;
}

// 승격의 권한 물려받기(runAdopt의 inherit). 권한은 원본 대화 기록에서 읽고, claude의 실행 권한 옵션은 고정한 pane의 본체 프로세스로
// 검사한다(사람이 --cmd에 --settings·--disallowed-tools 등을 직접 넣은 solo는 평소의 take처럼 거절). 로티 탭 직접 닫기(source)는
// 쓰지 않는다 — 원본 정리는 인수 확인 뒤 끄기 함수가 한다. 실패는 세션을 만들기 전이라 사용법 거절(ADOPT_USAGE)이다.
export function promoteInherit({conversation, source, cwd = process.cwd(), locate = conversationFile,
  readPermissions = readConversationPermissions, checkLaunch = checkLaunchPermissions}) {
  try {
    const file = locate({...conversation, cwd});
    const permissions = readPermissions(file, conversation.harness);
    if (conversation.harness === 'claude' && permissions.sessionId !== conversation.id)
      throw new Error('원본 대화의 현재 권한 기록을 확인하지 못했습니다.');
    if (conversation.harness === 'claude') {
      if (!source.executorPid) throw new Error('원본 실행 권한 옵션을 확인하지 못했습니다.');
      checkLaunch({pid: source.executorPid});
    }
    return {conversation: {...conversation, cwd, file}, permissions, source: null, soloSource: source.soloSource};
  } catch (error) { throw Object.assign(error, {code: ADOPT_USAGE}); }
}

// 옛 solo 이름 앞에 남은 미확인 우편 건수. 새 감독으로 옮기지 않고 건수만 알린다. 읽지 못하면 0(안내만 빠진다).
// 지금 세대 몫만 센다: 안내하는 `kadan inbox --role <solo>`의 기본 목록이 같은 이름의 이전 세대 우편을 빼기 때문이다.
export function soloUnreadCount(entries, role) {
  try { return unreadForRole(mailboxLetters(entries), role, {current: true}); } catch { return 0; }
}

// 7단계 끄기 직전 재대조(stopRole의 beforeStop). 요청 때 적어 둔 다섯 값과 지금을 맞춰 보고, 하나라도 다르거나
// 확인하지 못하면 던진다(끄지 않는다). read는 지금의 원장을 다시 읽는다 — 요청과 인수 사이에 세대가 바뀌었는지 보려는 것이다.
// confirmIdle: commands/restart.mjs confirmIdleScreen(화면, 세션, 바닥) — 입력 대기 화면이고 사람이 최근 입력하지 않았을 때만 지나간다.
export function soloSourceRecheck({soloSource, floor, read, readSettings, lookup, confirmIdle}) {
  return () => {
    const {session, conversation} = soloSource;
    const start = liveLaunchStart(read(), session);
    // (1) 세대: 그 이름을 띄운 시작 기록의 지문이 요청 때와 같은가  (2) 프로필이 여전히 solo인가
    if (!start || startDigest(start) !== soloSource.startDigest) throw new Error('요청 때와 다른 세대(시작 기록이 바뀜)');
    if (start.roleProfile !== SOLO_PROFILE) throw new Error('프로필이 자유 세션(solo)이 아님');
    // (3) pane PID가 요청 때와 같은가
    if (String(floor.pid(session)) !== String(soloSource.panePid)) throw new Error('pane PID가 요청 때와 다름');
    // (4) 그 pane이 연 대화가 요청 때와 같은가
    const model = commandModel(start.cmd, conversation.harness);
    let current;
    try {
      current = confirmPaneConversation({session, start, harness: conversation.harness, model,
        spec: readSettings()?.runners?.[conversation.harness]?.conversation, deps: lookup});
    } catch { throw new Error('연 대화를 확인하지 못함'); }
    if (current !== conversation.id) throw new Error('연 대화가 요청 때와 다름');
    // (5) 쉬고 있다고 확인됐는가: 화면을 한 번만 읽어 입력 대기·사람 입력 없음을 본 뒤, 같은 화면의 백그라운드 작업 표시를 본다.
    // 순서가 중요하다: 백그라운드 표시 판독은 입력 줄이 없어도 "표시 없음"을 돌려주므로, 입력 대기 화면임을 먼저 확정한다.
    const screen = floor.read(session);
    confirmIdle(screen, session, floor);
    // 감시·재시작의 판독은 "끝 14줄 어딘가에 빈 입력 줄이 있다"까지만 본다. 끄는 길은 더 좁게 본다: 가장 아래 입력 기호 줄이
    // 빈 입력창이어야 한다(그 줄에 초안·선택지가 있으면, 위쪽 본문의 빈 `>` 인용 줄이 있어도 남긴다).
    const input = lastInputLine(screen);
    if (!input?.empty) throw new Error('판정 불가: 맨 아래 입력칸이 비어 있지 않음(초안·선택지)');
    if (backgroundMarker(screen) !== null || foldedBackground(input.above)) throw new Error('백그라운드 작업 표시가 있음');
    // 좁은 창에서 접힌 작업 중 표시는 위 판독이 쉬는 화면으로 읽는다. 입력 줄 위에서 빈칸을 걷고 한 번 더 본다.
    if (foldedWorking(input.above)) throw new Error('working: 응답 생성 중');
    // 그 줄 하나만 비어 있어도 초안일 수 있다(기호 아래 줄의 초안, 줄넘김으로 떨어진 `>`). 실행기의 빈 입력칸 모양까지 맞아야 한다.
    if (!emptyComposer(screen)) throw new Error('판정 불가: 맨 아래 입력칸이 빈 입력칸 모양이 아님(여러 줄 초안·접힌 화면)');
  };
}

const SOLO_MESSAGES = {
  stopped: role => `감독 ${role}이 이어받았고 원래 창은 닫았습니다`,
  retained: (role, solo, reason) => `감독 ${role}이 이어받았습니다. 원래 창 ${solo}은 그대로 두었습니다(${reason}). 확인한 뒤 직접 끄세요`,
  incomplete: (role, solo, detail) => `감독 ${role}이 이어받았고 원래 창 ${solo}의 세션은 꺼졌습니다. 정리 미완료: ${detail}`,
};

// 인수를 기록한 뒤 원본 solo를 정리한다. 던지지 않는다 — 인수는 되돌리지 않고, 못 끄면 남긴 이유를 돌려준다(자동 재시도 없음).
// 돌려주는 값은 인수 결과(result.json)에 그대로 합쳐진다: source가 solo-stopped · solo-retained · solo-window-incomplete 중 하나.
// stop: role-stop.mjs stopRole. 넘겨받지 못했거나 확인 함수가 빠졌으면 끄지 않고 남긴다.
export function stopPromotedSolo({home, request, floor, stop, confirmIdle, lookup,
  read = () => readRecoveryLedger(home, ['start', 'stop']),
  readSettings = () => readRunnerSettings(home)}) {
  const soloSource = request.soloSource, solo = soloSource.role, role = request.role;
  const retained = reason => ({source: 'solo-retained', soloRole: solo, reason,
    message: SOLO_MESSAGES.retained(role, solo, reason)});
  if (typeof stop !== 'function' || typeof confirmIdle !== 'function' || !lookup) return retained('원본을 끄는 확인 절차가 연결되지 않음');
  const quiet = () => {};   // 끄기 함수의 안내 줄은 인수 결과(JSON 출력)에 섞지 않는다
  let result;
  try {
    result = stop({role: solo, session: soloSource.session, home, floor, log: quiet, warn: quiet,
      beforeStop: soloSourceRecheck({soloSource, floor, read, readSettings, lookup, confirmIdle})});
  } catch (error) { return retained(error?.message ?? String(error)); }
  if (result?.ok && result.handedOff !== true && result.windowIncomplete === false)
    return {source: 'solo-stopped', soloRole: solo, message: SOLO_MESSAGES.stopped(role)};
  if (result?.ok && result.handedOff !== true) {
    const entry = result.entry ?? {};
    const detail = `로티 탭 ${entry.rottieTerminalId ?? '?'} — ${entry.rottieWindowError ?? entry.rottieRemoveError ?? '원인 미확인'}`;
    return {source: 'solo-window-incomplete', soloRole: solo, rottieTerminalId: entry.rottieTerminalId ?? null,
      message: SOLO_MESSAGES.incomplete(role, solo, detail)};
  }
  // 세션은 이미 꺼졌는데 종료 기록을 남기지 못한 경우: "그대로 두었다"고 말하지 않는다.
  if (result?.stopped === true)
    return {source: 'solo-window-incomplete', soloRole: solo, rottieTerminalId: null,
      message: SOLO_MESSAGES.incomplete(role, solo, `종료 기록 실패 — ${result.message ?? '원인 미확인'}`)};
  return retained(result?.message ?? '끄기 결과를 확인하지 못함');
}
