// 감독 교대 앞단(2026-12-11 [kyle] 글로벌 1차 발사): `kadan swap`이 매번 직접 적게 하던 선임·후임·관계표를 정해 주고,
// 사람이 확인해야 하는 두 가지(--at-boundary: 카드 경계에서 멈췄는가, --context: 이어받을 승인·기준 문서)는 절대 채우지 않는다.
// 둘 중 하나라도 빠지면 인계를 시작하지 않고 미리보기(정한 값·참고 문서 후보·바로 칠 명령 한 줄)만 보인다.
// 인계 본체(src/handover.mjs)는 고치지 않는다: 여기서 정한 값으로 그 begin을 부를 뿐이다.
// 명령 이름은 kyle 결정(ca85a4c9)으로 최상위 `kadan refresh`로 확정됐다(cli.mjs가 createRefreshCommand({commandName: 'refresh'})로 잇는다).
// 같은 대화를 유지하며 다시 켜는 `kadan claude refresh`와 다르다: 이 명령은 원장을 유지한 채 새 세션으로 교대한다.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isSupervisorActor } from './actors.mjs';
import { shellArg } from './adopt-permissions.mjs';
import { CardStore } from './card-store.mjs';
import { planSuper } from './commands/super.mjs';
import { parseHierarchy } from './hierarchy.mjs';
import { activeHierarchyPath } from './hierarchy-register.mjs';
import { launchStart } from './role-conversation.mjs';
import { startRoleProfile } from './role-instructions.mjs';
import { launchAs, parseAsSpec } from './start-as.mjs';
import { readWatchProcesses } from './watch-overview.mjs';
import { watchProcessName } from './watch-system.mjs';
import { WorkStore } from './work-store.mjs';
import { formatRefreshCompare } from './command-help.mjs';
import { floor } from './floor.mjs';
import { ledgerHome, readLedger } from './ledger.mjs';
import { readSettings } from './runner-settings.mjs';
import { effectiveWorkOwner, openTaskIds } from './handover-state.mjs';
import { taskIdentity } from './task-identity.mjs';
import { canonicalRoleName, sessionName } from './cli-basics.mjs';
import { legacySuperName, sessionOf as defaultSession } from './session-ownership.mjs';
import { commandWords, launchIdentityOf, normalizeAiCommand } from './ai-identity.mjs';
import { conversationDesignations, conversationOf, walkKnownOptions } from './conversation-ref.mjs';
import { describeCommand } from './command-summary.mjs';
import { cmdHandover, createHandoverRunner } from './commands/handover.mjs';

export const REFRESH_USAGE = 'KADAN_REFRESH_USAGE';
const fail = message => Object.assign(new Error(message), { code: REFRESH_USAGE, exitCode: 2 });
const SUBCOMMANDS = ['accept', 'finish', 'status', 'abort'];
const BEGIN_FLAGS = ['to', 'as', 'reason', 'at-boundary', 'context', 'source-ended', 'manual', 'wait-timeout',
  'notify'];
const CLOSED_CARD = new Set(['done', 'cancelled', 'superseded']);
const SUCCESSOR_LIMIT = 100;
export const CONTEXT_CANDIDATE_LIMIT = 5;

const roleOfStart = start => start.role ?? String(start.session).replace(/^kadan-/, '');
const pidAlive = pid => {
  if (!Number.isInteger(Number(pid)) || Number(pid) <= 0) return false; // 0·-1은 프로세스 묶음을 가리켜 살아 있다고 잘못 읽는다
  try { process.kill(Number(pid), 0); return true; } catch { return false; }
};
// 역할 이름은 세션 이름(kadan-<이름>)으로 바뀌어도 같은 글자여야 한다: `-` 하나는 비고, 앞뒤 하이픈은 다른 이름이 된다.
// 글자 집합은 인계 본체(handover.mjs validRole)와 같다: 이모지 등은 미리보기에서 통과해도 begin이 거절한다.
const canonicalRole = name => typeof name === 'string' && /^[\p{L}\p{N}_-]+$/u.test(name)
  && canonicalRoleName(name) === name;
const FINISHED_HANDOVER = new Set(['complete', 'aborted']);

// 1. 선임: 위치 인자가 없으면 이 레포의 살아 있는 슈퍼감독(planSuper attach) 하나. 있으면 그 이름의 살아 있는 세션 + 마지막 start.
export function resolveFrom({ argv = [], sourceEnded = false, cwd, home, entries = [], alive = () => false,
  livePid = () => null, rootOf, sessionName = defaultSession }) {
  if (argv.length > 1) throw fail('선임 이름은 하나만 준다');
  let from = argv[0];
  if (from === undefined) {
    const plan = planSuper({ cwd, home, entries, alive, livePid, ...(rootOf ? { rootOf } : {}) });
    if (plan.action === 'inside-home') throw fail(plan.message);
    if (plan.action === 'start') throw fail(`이 레포(${plan.root})에 살아 있는 슈퍼감독이 없다 — 교대할 선임 이름을 직접 적어라`);
    if (plan.action === 'multiple')
      throw fail(`이 레포(${plan.root})의 슈퍼감독이 ${plan.matches.length}개 살아 있다(${plan.matches.map(roleOfStart).join(', ')}) — 선임 이름을 직접 적어라`);
    if (plan.action === 'conflict') throw fail(`같은 이름 ${plan.session}이 이 레포의 슈퍼감독으로 확인되지 않는다(${plan.reason}) — 선임 이름을 직접 적어라`);
    from = roleOfStart(plan.target);
  }
  // 옛 `kadan super`가 정규화하지 않은 이름으로 띄운 슈퍼감독은 원장에 적힌 그 이름으로 교대한다. 후임 이름은 늘 정규화한 이름이다.
  const legacy = legacySuperName(entries, from);
  if (legacy) from = legacy;
  else if (!canonicalRole(from)) throw fail(`쓸 수 없는 선임 이름: ${from} — 글자·숫자·_·-만 쓰고 -로 시작하거나 끝나지 않는다`);
  const fromAlive = alive(sessionName(from));
  if (!sourceEnded && !fromAlive) throw fail(`선임 ${from}이(가) 살아 있지 않다 — 이미 끝난 선임이면 --source-ended를 붙여라`);
  if (sourceEnded && fromAlive) throw fail(`선임 ${from}이(가) 아직 살아 있다 — --source-ended는 이미 끝난 선임에만 쓴다`);
  const previous = entries.filter(e => e?.kind === 'start' && e.role === from).at(-1);
  if (!previous) throw fail(`선임 ${from}의 start 기록이 없다`);
  // 프로필·명령은 선임 세대를 실제로 띄운 start에서 읽는다(인계 본체 begin과 같은 기준). 다시 친 kadan start의 기록에는 명령이 없어,
  // 그것만 보면 이어 연 선임의 대화 지정을 떼지 못한다.
  const launched = launchStart(entries.filter(e => (e?.kind === 'start' || e?.kind === 'stop')
    && (e.session ? e.session === sessionName(from) : e.role === from))) ?? previous;
  const roleProfile = startRoleProfile({ home, role: from, profile: launched.roleProfile ?? undefined });
  return { from, previous, previousCmd: launched.cmd, roleProfile };
}

// 2. 후임 이름: 명시 --to가 먼저. 없으면 선임 끝의 -N(2 이상)을 뗀 이름에 -2, -3 … 을 붙여 아무도 안 쓴 첫 이름.
// "안 씀" = 선임과 다르고, 살아 있지 않고, 원장 start 기록·활성 관계표 줄·인계 상태 파일의 from/to 어디에도 없다.
// 슈퍼감독 자리는 이름 꼴(…슈퍼감독, …슈퍼감독-N)로 판정하는 곳이 있어 후임도 그 꼴이어야 한다.
export function pickUnusedSuccessorRole({ from, to, roleProfile, entries = [], table = {}, handovers = [],
  alive = () => false, sessionName = defaultSession }) {
  const needsSuperName = roleProfile === 'super' || isSupervisorActor(from);
  const started = new Set(entries.filter(e => e?.kind === 'start' && typeof e.role === 'string').map(e => e.role));
  if (to !== undefined) {
    if (!canonicalRole(to))
      throw fail(`--to에는 쓸 수 있는 역할 이름이 필요하다(글자·숫자·_·-, 앞뒤 - 없이): ${to}`);
    if (needsSuperName && !isSupervisorActor(to)) throw fail(`슈퍼감독 자리의 후임 이름은 …슈퍼감독 또는 …슈퍼감독-숫자 꼴이어야 한다: ${to}`);
    // 인계 본체가 시작 단계에서 거절할 이름은 미리보기 전에 멈춘다(실행할 수 없는 명령 줄을 안내하지 않는다).
    if (to === from) throw fail('--to가 선임과 같다 — 다른 후임 이름을 적어라');
    if (alive(sessionName(to))) throw fail(`후임 ${to}이(가) 이미 살아 있다 — 새 이름을 적어라`);
    if (started.has(to)) throw fail(`후임 ${to}은(는) 원장에 start 기록이 있는 이름이다 — 새 이름을 적어라`);
    if (Object.hasOwn(table, to)) throw fail(`후임 ${to}은(는) 이미 관계표에 있다 — 새 이름을 적어라`);
    const busy = handovers.find(h => (h?.from === to || h?.to === to) && !FINISHED_HANDOVER.has(h?.phase));
    if (busy) throw fail(`후임 ${to}이(가) 진행 중인 인계(${busy.from} → ${busy.to}, ${busy.phase ?? '단계 모름'})에 있다`);
    return to;
  }
  const base = canonicalRoleName(from).replace(/-(\d+)$/, (whole, n) => (Number(n) >= 2 ? '' : whole));
  const inHandover = new Set(handovers.flatMap(h => [h?.from, h?.to]).filter(Boolean));
  for (let n = 2; n <= SUCCESSOR_LIMIT; n++) {
    const candidate = `${base}-${n}`;
    if (!canonicalRole(candidate)) break;
    if (candidate === from || alive(sessionName(candidate)) || started.has(candidate)) continue;
    if (Object.hasOwn(table, candidate) || inHandover.has(candidate)) continue;
    if (needsSuperName && !isSupervisorActor(candidate)) break;
    return candidate;
  }
  throw fail(`${from}의 후임 이름을 자동으로 정하지 못했다 — --to <후임>으로 직접 적어라`);
}

// 3. 관계표: 지금 살아 있는 감시기가 실제로 읽고 있는 표(마지막 hierarchy-loaded의 경로·pid). 하나라도 확인되지 않으면 멈춘다.
export function resolveLiveWatchHierarchy({ entries = [], from, watchAlive = pidAlive, watchPids = () => [],
  readFile = file => fs.readFileSync(file, 'utf8') }) {
  const loaded = entries.filter(e => e?.kind === 'hierarchy-loaded' && typeof e.path === 'string' && e.path).at(-1);
  if (!loaded || loaded.path !== activeHierarchyPath(entries)) throw fail('감시기가 읽은 관계표 기록(hierarchy-loaded)이 없다 — kadan watch가 도는지 확인하라');
  if (!path.isAbsolute(loaded.path)) throw fail(`관계표 경로가 절대경로가 아니다: ${loaded.path}`);
  if (loaded.pid == null || !watchAlive(loaded.pid)) throw fail(`그 관계표를 읽은 감시기(pid ${loaded.pid ?? '없음'})가 살아 있지 않다 — 감시기를 다시 띄운 뒤 쳐라`);
  let pids;
  try { pids = watchPids(); } catch (error) { throw fail(`감시기 프로세스를 확인하지 못했다(${error.message})`); }
  if (!pids.map(String).includes(String(loaded.pid))) throw fail(`pid ${loaded.pid}이(가) 이 홈의 감시기 프로세스가 아니다`);
  let table;
  try { table = JSON.parse(readFile(loaded.path)); parseHierarchy(table); }
  catch (error) { throw fail(`관계표를 읽지 못했다(${loaded.path}: ${error.message})`); }
  if (!Object.hasOwn(table, from)) throw fail(`관계표(${loaded.path})에 선임 ${from} 줄이 없다`);
  return { path: loaded.path, pid: loaded.pid, table };
}

// 4. --as 실행기:모델[:강도] + --reason. --reason만 주면 거절, --as면 --reason 필수(사람이 쳐도). 등록·차단 검사는 start --as와 같은 함수.
export function resolveRefreshAs({ flags = {}, roleProfile, readSettings = () => null }) {
  if (flags.as === undefined) {
    if (flags.reason !== undefined) throw fail('--reason은 --as와 함께만 쓴다');
    return null;
  }
  // 후임은 `kadan start <후임> --as … --profile <선임 프로필>`로 뜬다. 검수자는 --for <작업자>가 있어야 떠서 인계 중간에 멈춘다.
  if (roleProfile !== 'super' && roleProfile !== 'conductor')
    throw fail(`--as 교대는 감독·슈퍼감독만 된다(선임 프로필 ${roleProfile ?? '없음'}). 검수자는 `
      + '`kadan start <새 검수자> --profile reviewer --for <작업자> --as <실행기:모델> --reason <이유>`로 새로 띄운다');
  if (typeof flags.reason !== 'string' || !flags.reason.trim()) throw fail('--as에는 --reason <이유>가 꼭 필요하다(사람이 칠 때도)');
  let choice, launch;
  try {
    choice = parseAsSpec(flags.as);
    launch = launchAs(readSettings(), roleProfile, choice);
  } catch (error) { throw fail(`--as 거절: ${error.message}`); }
  return { asSpec: flags.as.trim(), reason: flags.reason.trim(), choice, launch };
}

// 5. 참고 문서 후보: 선임이 책임진 열린 업무의 미완료 카드와 선임에게 간 미완료 카드(card.md)를 읽기 전용으로 최대 5건. 고르지 않는다.
// 책임 감독은 업무의 owner 원문이 아니라 확정된 인계를 따라간 현재 책임자다(이미 한 번 교대받은 선임의 업무도 잡는다).
export function collectCandidateContextDocs({ from, works = [], cards = [], entries = [], limit = CONTEXT_CANDIDATE_LIMIT }) {
  const byKey = new Map(cards.map(card => [card.key, card]));
  const docs = [];
  const add = (card, why) => {
    if (!card?.path || CLOSED_CARD.has(card.status) || docs.length >= limit) return;
    if (docs.some(doc => doc.key === card.key)) return;
    docs.push({ key: card.key, title: card.title ?? '', status: card.status, path: card.path, why });
  };
  for (const work of works) {
    if (!work || work.status !== 'open' || effectiveWorkOwner(work, entries) !== from) continue;
    for (const run of work.executions ?? []) add(byKey.get(run?.key), `업무 ${work.key}`);
  }
  for (const card of cards) if (card?.role === from) add(card, '선임에게 간 카드');
  return docs;
}

// 사용자가 이미 준 진행 방식(--manual·--notify·--wait-timeout)과 확인한 --context는 그대로 다시 적는다.
export function refreshCommandLine(commandName, plan, { atBoundary = true, context = plan.context } = {}) {
  const run = plan.run ?? {};
  return [`kadan ${commandName}`, shellArg(plan.from), '--to', shellArg(plan.to),
    ...(plan.as ? ['--as', shellArg(plan.as.asSpec), '--reason', shellArg(plan.as.reason)] : []),
    ...(plan.sourceEnded ? ['--source-ended'] : []),
    ...(run.manual ? ['--manual'] : []),
    ...(run.waitTimeout !== undefined ? ['--wait-timeout', shellArg(run.waitTimeout)] : []),
    ...(run.notify !== undefined ? ['--notify', shellArg(run.notify)] : []),
    ...(atBoundary ? ['--at-boundary'] : []),
    '--context', context ? shellArg(context) : '<확인한 승인·기준 문서 절대경로>'].join(' ');
}

// 1. 기본 교대(--as 없음)의 후임 명령. 선임이 대화를 이어 열거나 복제한 명령(take로 옮긴 세션)이면 그 대화 지정 낱말만 떼고
// 나머지(모델·강도·권한 모드·샌드박스 등)는 그대로 둔다 — 실행기 표의 틀로 바꾸면 권한이 넓어질 수 있어 쓰지 않는다.
// 떼고 나서 대화 지정이 없고, 남은 낱말이 그대로이고, 실행기·모델이 같은지 다시 확인한다. 하나라도 확인 못 하면 멈춘다.
// 돌려주는 값: null(대화 지정 없음 → 선임 명령 그대로) | {cmd, dropped}(새 세션 명령).
const CONVERSATION_WORD =
  /(^|[\s'"])(--resume|--conversation|--fork|--fork-session|--continue|-r|-c|resume|fork)([\s'"=]|$)/;
const SAFE_WORD = /^[\w@%+=:,./-]+$/;
const quoteWord = word => {
  if (SAFE_WORD.test(word)) return word;
  const assign = word.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s); // 앞쪽 VAR=값은 값만 감싸야 셸이 환경 변수로 읽는다
  return assign ? `${assign[1]}=${shellArg(assign[2])}` : shellArg(word);
};
const omoDesignations = (words, offset) => {
  const items = [];
  for (let i = offset; i < words.length; i++) {
    const word = words[i], name = word.split('=')[0];
    if (name !== '--fork' && name !== '--resume') continue;
    if (word.includes('=')) {
      if (!word.slice(word.indexOf('=') + 1)) return null; // `--fork=`처럼 값이 빈 꼴도 값 없는 꼴과 같다
      items.push({ at: i, length: 1 });
    }
    else if (words[i + 1] && !words[i + 1].startsWith('-')) { items.push({ at: i, length: 2 }); i++; }
    else return null; // 값 없는 --fork/--resume은 뜻을 모른다
  }
  return items;
};
const freshStop = (why) => fail(`선임 실행 명령의 대화 지정을 떼지 못했다(${why}) — 후임이 선임 대화를 이어 열 수 있어 멈춘다. `
  + '`--as <실행기:모델[:강도]> --reason <이유>`로 새 명령을 정하거나 `kadan swap --cmd <명령>`을 써라');
export function freshSessionCommand(previousCmd) {
  if (typeof previousCmd !== 'string' || !previousCmd.trim()) return null;
  const words = commandWords(previousCmd.trim());
  if (!words) {
    if (CONVERSATION_WORD.test(previousCmd)) throw freshStop('셸 연산이 섞인 명령');
    return null;
  }
  const normalized = normalizeAiCommand(previousCmd);
  if (!normalized) return null;
  const offset = words.length - normalized.args.length;
  let items;
  if (normalized.harness === 'omo') {
    items = omoDesignations(words, offset);
    if (!items) throw freshStop('값 없는 omo --fork/--resume');
  } else {
    const found = conversationDesignations(previousCmd);
    items = found.items.map(item => ({ at: found.offset + item.at, length: item.length }));
    if (!items.length && conversationOf(previousCmd).conversationMode !== 'new') throw freshStop('대화 지정 자리를 모름');
    // codex 해석기는 모르는 꼴(-cfoo=bar 같은 붙여쓰기)에서 읽기를 멈춰 0건을 돌려준다. 그 뒤의 fork·resume은 추측하지 않는다.
    const dash = normalized.args.indexOf('--');
    const head = dash >= 0 ? normalized.args.slice(0, dash) : normalized.args;
    if (normalized.harness === 'codex' && !items.length && head.some(word => word === 'fork' || word === 'resume'))
      throw freshStop('codex 대화 지정 위치를 안전하게 확인할 수 없음');
  }
  if (!items.length) return null;
  const drop = new Set(items.flatMap(item => Array.from({ length: item.length }, (_, k) => item.at + k)));
  const kept = words.filter((_, i) => !drop.has(i));
  const cmd = kept.map(quoteWord).join(' ');
  const reread = commandWords(cmd);
  if (!reread || reread.length !== kept.length || reread.some((word, i) => word !== kept[i]))
    throw freshStop('인자가 달라짐');
  const left = normalized.harness === 'omo' ? omoDesignations(reread, offset) : conversationDesignations(cmd).items;
  if (conversationOf(cmd).conversationMode !== 'new' || !left || left.length) throw freshStop('떼고도 대화 지정이 남음');
  // codex resume·fork의 하위 옵션(--last·--all 등)이 최상위에 남으면 실행이 실패한다: 남은 낱말이 모두 아는 최상위 옵션이어야 한다.
  if (normalized.harness === 'codex' && !walkKnownOptions(cmd).ok) throw freshStop('codex 대화 하위 옵션이 남음');
  const before = launchIdentityOf(previousCmd);
  const after = launchIdentityOf(cmd);
  if (before.ok && (!after.ok || after.harness !== before.harness || after.model !== before.model))
    throw freshStop('실행기·모델이 달라짐');
  return { cmd, dropped: [...drop].sort((a, b) => a - b).map(i => words[i]) };
}

export function formatRefreshPreview(commandName, { missing, plan }) {
  const choice = plan.as?.choice;
  const model = choice
    ? `${choice.runner} · ${choice.model}${choice.effort ? ` · ${choice.effort}` : ''} (--as, 이유: ${plan.as.reason})`
    : plan.freshCmd
      // 대화 ID·환경 변수·프롬프트가 든 원문은 보이지 않는다(요약만). 원문은 begin에만 넘긴다.
      ? `선임 실행 명령에서 대화 지정을 떼고 새 세션으로 (${describeCommand(plan.freshCmd)})`
      : '선임 실행 명령 그대로';
  const lines = [
    `교대 준비만 했다(인계 시작 안 함) — 빠진 것: ${missing.join(', ')}`,
    `  선임: ${plan.from}${plan.roleProfile ? ` (프로필 ${plan.roleProfile})` : ''}`,
    `  후임: ${plan.to}`,
    `  관계표: ${plan.hierarchy.path} (감시기 pid ${plan.hierarchy.pid})`,
    `  모델: ${model}`,
    `  미완료 카드: ${plan.openTasks ?? '모름'}건`,
    plan.candidates.length ? '  참고 문서 후보(자동으로 고르지 않는다 — 읽고 직접 정한다):' : '  참고 문서 후보: 없음',
    ...plan.candidates.map(doc => `    - ${doc.path} (${doc.key}, ${doc.status}, ${doc.why})`),
    '선임이 새 발령을 멈춘 카드 경계인지 확인하고, 이어받을 승인·기준 문서를 정한 뒤 이 줄을 친다:',
    `  ${refreshCommandLine(commandName, plan)}`,
  ];
  return lines.join('\n');
}

// 위 다섯 단계를 잇는다. 사람 확인 두 가지가 빠지면 {ready:false, missing, plan, preview}, 다 있으면 {ready:true, plan}.
export function planRefresh({ argv = [], flags = {}, commandName = 'swap', deps = {} }) {
  const { cwd = process.cwd(), home, entries = [], alive = () => false, livePid = () => null, rootOf,
    sessionName = defaultSession, readSettings = () => null, watchAlive, watchPids, readFile,
    handovers = () => [], works = () => [], cards = () => [], openTasks = () => null, fileExists = isFile } = deps;
  const unknown = Object.keys(flags).filter(name => !BEGIN_FLAGS.includes(name));
  if (unknown.length) throw fail(`${commandName}에서 쓸 수 없는 옵션: ${unknown.map(name => `--${name}`).join(', ')}`);
  if (flags['at-boundary'] !== undefined && flags['at-boundary'] !== true)
    throw fail('--at-boundary는 값 없는 옵션이다(선임이 새 발령을 멈춘 카드 경계임을 사람이 확인했다는 표시)');
  if (flags['source-ended'] !== undefined && flags['source-ended'] !== true) throw fail('--source-ended는 값 없는 옵션이다');
  const sourceEnded = flags['source-ended'] === true;
  if (flags.context !== undefined && (typeof flags.context !== 'string' || !flags.context.trim()))
    throw fail('--context에는 문서 절대경로 하나가 필요하다(값을 빠뜨리거나 두 번 적지 않는다)');
  if (flags.manual !== undefined && flags.manual !== true) throw fail('--manual은 값 없는 옵션이다');
  if (flags.notify !== undefined && (typeof flags.notify !== 'string' || !flags.notify.trim()))
    throw fail('--notify에는 수신자 하나가 필요하다');
  const wait = flags['wait-timeout'];
  const waitOk = typeof wait === 'string' && /^\d+(\.\d+)?$/.test(wait.trim()) && Number.isFinite(Number(wait))
    && Number(wait) > 0; // 인계 실행기(prepare)도 0 이하는 거절한다
  if (wait !== undefined && !waitOk)
    throw fail('--wait-timeout에는 0보다 큰 초(숫자)가 필요하다');
  if (flags.manual === true && (wait !== undefined || flags.notify !== undefined))
    throw fail('--manual은 --wait-timeout/--notify와 함께 사용할 수 없음');
  const run = { ...(flags.manual === true ? { manual: true } : {}),
    ...(wait !== undefined ? { waitTimeout: wait.trim() } : {}),
    ...(flags.notify !== undefined ? { notify: flags.notify.trim() } : {}) };
  const { from, previousCmd, roleProfile } = resolveFrom({ argv, sourceEnded, cwd, home, entries, alive, livePid, rootOf,
    sessionName });
  const as = resolveRefreshAs({ flags, roleProfile, readSettings });
  const fresh = as ? null : freshSessionCommand(previousCmd);
  const hierarchy = resolveLiveWatchHierarchy({ entries, from, ...(watchAlive ? { watchAlive } : {}),
    ...(watchPids ? { watchPids } : {}), ...(readFile ? { readFile } : {}) });
  const to = pickUnusedSuccessorRole({ from, to: flags.to, roleProfile, entries, table: hierarchy.table,
    handovers: handovers(), alive, sessionName });
  let candidates;
  try { candidates = collectCandidateContextDocs({ from, works: works(), cards: cards(), entries }); }
  catch (error) { throw fail(`참고 문서 후보를 읽지 못했다(${error.message})`); }
  const plan = { from, to, roleProfile, previousCmd, sourceEnded, as, run,
    ...(fresh ? { freshCmd: fresh.cmd } : {}),
    hierarchy: { path: hierarchy.path, pid: hierarchy.pid }, candidates, openTasks: openTasks(from) };
  const missing = [];
  if (flags['at-boundary'] !== true) missing.push('--at-boundary');
  const context = typeof flags.context === 'string' ? flags.context.trim() : '';
  if (!context) missing.push('--context');
  else if (!path.isAbsolute(context) || !fileExists(context)) throw fail(`--context에는 있는 파일의 절대경로가 필요하다: ${context}`);
  if (context) plan.context = context;
  if (missing.length)
    return { ready: false, missing, plan, preview: formatRefreshPreview(commandName, { missing, plan }) };
  return { ready: true, plan };
}

function isFile(file) { try { return fs.statSync(file).isFile(); } catch { return false; } }

function readHandoverPairs(home) {
  const dir = path.join(home, 'handovers');
  let names;
  try { names = fs.readdirSync(dir).filter(name => name.endsWith('.json')); } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw fail(`인계 기록 폴더를 읽지 못했다(${error.message})`);
  }
  return names.map(name => {
    try {
      const state = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      return { from: state.from, to: state.to, phase: state.phase };
    }
    catch (error) { throw fail(`인계 기록을 읽지 못했다(${name}: ${error.message}) — 후임 이름이 겹치는지 확인할 수 없다`); }
  });
}

// 실제 환경 값. 시험은 planRefresh에 deps를 직접 넘긴다.
export function liveRefreshDeps(home) {
  const entries = readLedger(home);
  let cardList = null;
  const cardsOnce = () => (cardList ??= new CardStore(home).listSummaries());
  return { home, entries, alive: name => floor.alive(name), livePid: name => floor.pid(name), sessionName,
    readSettings: () => readSettings(home),
    watchPids: () => readWatchProcesses(spawnSync, watchProcessName(home)).map(item => item.pid),
    handovers: () => readHandoverPairs(home),
    // 인계(owner 이동)를 따라가려면 업무 이력이 필요하다: listLatest는 history를 떼어 인계 뒤 갱신된 업무를 놓친다.
    works: () => new WorkStore(home).list(), cards: cardsOnce,
    openTasks: role => {
      try { return openTaskIds(taskIdentity(cardsOnce()).project(entries), role).length; } catch { return null; }
    } };
}

// 교대 명령 하나. accept·finish·status·abort는 swap에 그대로 맡긴다. 이름은 cli.mjs가 넘긴다(결정 ca85a4c9: refresh).
export function createRefreshCommand({ commandName, deps = liveRefreshDeps, handover = cmdHandover,
  createRunner = createHandoverRunner, log = console.log } = {}) {
  if (typeof commandName !== 'string' || !commandName) throw new Error('교대 명령 이름이 필요하다');
  return (argv, flags) => {
    if (SUBCOMMANDS.includes(argv[0])) return handover(argv, flags);
    // 공용 옵션 해석기는 `--manual 선임`을 값으로 읽는다. swap과 같이 위치 인자로 되돌린다.
    if (typeof flags.manual === 'string') { argv = [flags.manual, ...argv]; flags = { ...flags, manual: true }; }
    if (flags.help) {
      log(`kadan ${commandName} [선임] [--to <후임>] [--as 실행기:모델[:강도] --reason <이유>] --at-boundary --context <절대문서> `
        + '[--source-ended] [--manual | --wait-timeout 1800 --notify 수신자] | '
        + 'accept <id> | finish <id> [--activation-confirmed] | status <id> | abort <id> [--source-gone]');
      log(formatRefreshCompare());
      return;
    }
    const result = planRefresh({ argv, flags, commandName, deps: deps(ledgerHome()) });
    if (!result.ready) { log(result.preview); process.exitCode = 2; return; }
    const { plan } = result;
    const runner = createRunner(plan.as ? { asSpec: plan.as.asSpec, reason: plan.as.reason } : {});
    const operation = runner.h;
    const config = plan.run.manual ? null
      : runner.prepare(plan.from, {
        waitTimeout: plan.run.waitTimeout === undefined ? 1800 : Number(plan.run.waitTimeout),
        notify: plan.run.notify });
    // --as면 그 명령을 begin에 넘긴다: 인계 상태의 command가 새 명령으로 남고, 실행 명령 기록이 없는 선임도 교대할 수 있다
    // (후임은 createHandoverRunner가 `kadan start --as`로 띄운다).
    const state = operation.begin(plan.from, { to: plan.to, hierarchy: plan.hierarchy.path, context: plan.context,
      atBoundary: true, sourceEnded: plan.sourceEnded,
      ...(plan.as ? { cmd: plan.as.launch.cmd } : plan.freshCmd ? { cmd: plan.freshCmd } : {}) });
    log(JSON.stringify(config ? runner.start(state.id, config) : runner.status(state.id), null, 2));
  };
}
